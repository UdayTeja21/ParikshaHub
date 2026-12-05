import { Redis } from 'ioredis';
import {
  assertProductionConfig,
  createDbPool,
  Logger,
  SystemClock,
  connectBroker,
  consumeQueue,
  startOutboxRelay,
  insertOutboxEvent,
  insertOutboxEventsBatch,
  claimEventIdempotent,
  allocateSeats,
  reallocateCancelledCentre,
  registerGracefulShutdown,
  QUEUES,
  type ApplicantForAllocation,
  type CentreShiftSlot,
  type SeatAssignment,
} from '@parikshahub/shared';

assertProductionConfig();

const logger = new Logger('allocation-worker');

const pool = createDbPool('pariksha_allocation');

const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
const clock = new SystemClock(redis);

interface AllocationJobPayload {
  allocationRunId: string;
  runType: 'FULL' | 'REALLOCATE';
  cancelledCentreId?: string;
  reason?: string;
}

async function processJob(payload: AllocationJobPayload, eventId: string): Promise<void> {
  const client = await pool.connect();
  const nowIso = await clock.nowIso();
  try {
    await client.query('BEGIN');
    const claimed = await claimEventIdempotent(client, eventId, 'allocation-worker');
    if (!claimed) {
      await client.query('COMMIT');
      return;
    }

    await client.query(`UPDATE allocation_runs SET status = 'RUNNING' WHERE id = $1`, [payload.allocationRunId]);

    const { rows: centreRows } = await client.query(`SELECT * FROM centres ORDER BY centre_id, shift_id`);
    const slots: CentreShiftSlot[] = centreRows.map((c) => ({
      centreId: c.centre_id,
      centreName: c.centre_name,
      districtId: c.district_id,
      shiftId: c.shift_id,
      totalCapacity: Number(c.total_capacity),
      groundFloorCapacity: Number(c.ground_floor_capacity),
      scribeCapacity: Number(c.scribe_capacity),
      isCancelled: Boolean(c.is_cancelled),
    }));

    const { rows: snapRows } = await client.query(
      `SELECT * FROM candidate_snapshots WHERE fee_settled = TRUE ORDER BY submitted_at ASC, application_id ASC`,
    );
    const applicants: ApplicantForAllocation[] = snapRows.map((s) => ({
      applicationId: s.application_id,
      candidateId: s.candidate_id,
      districtPrefs: s.district_prefs as [string, string, string],
      needsGroundFloor: Boolean(s.needs_ground_floor),
      needsScribe: Boolean(s.needs_scribe),
      submittedAt: new Date(s.submitted_at).toISOString(),
    }));
    const snapByCandidate = new Map(snapRows.map((s) => [s.candidate_id as string, s]));

    if (payload.runType === 'FULL') {
      const result = allocateSeats(applicants, slots);
      await client.query('DELETE FROM allocations');

      const CHUNK = 1000;
      for (let offset = 0; offset < result.assignments.length; offset += CHUNK) {
        const slice = result.assignments.slice(offset, offset + CHUNK);
        const rolls = slice.map((_, idx) => `SRB26-${String(offset + idx + 1).padStart(6, '0')}`);

        await client.query(
          `INSERT INTO allocations
            (candidate_id, application_id, roll_number, centre_id, centre_name, district_id, shift_id, ground_floor, scribe_assigned, seat_number, allocation_version, allocated_at)
           SELECT
             u.candidate_id, u.application_id, u.roll_number, u.centre_id, u.centre_name, u.district_id,
             u.shift_id, u.ground_floor, u.scribe_assigned, u.seat_number, 1, $1::timestamptz
           FROM UNNEST(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
             $8::text[], $9::boolean[], $10::boolean[], $11::int[]
           ) AS u(candidate_id, application_id, roll_number, centre_id, centre_name, district_id, shift_id, ground_floor, scribe_assigned, seat_number)`,
          [
            nowIso,
            slice.map((a) => a.candidateId),
            slice.map((a) => a.applicationId),
            rolls,
            slice.map((a) => a.centreId),
            slice.map((a) => a.centreName),
            slice.map((a) => a.districtId),
            slice.map((a) => a.shiftId),
            slice.map((a) => a.groundFloor),
            slice.map((a) => a.scribeAssigned),
            slice.map((a) => a.seatNumber),
          ],
        );

        await insertOutboxEventsBatch(
          client,
          slice.map((a, idx) => ({
            routingKey: 'allocation.seat_assigned.v1',
            eventType: 'allocation.seat_assigned',
            version: 1,
            producer: 'allocation-worker',
            occurredAt: nowIso,
            payload: {
              allocationRunId: payload.allocationRunId,
              candidateId: a.candidateId,
              applicationId: a.applicationId,
              rollNumber: rolls[idx],
              centreId: a.centreId,
              centreName: a.centreName,
              districtId: a.districtId,
              shiftId: a.shiftId,
              groundFloor: a.groundFloor,
              scribeAssigned: a.scribeAssigned,
              seatNumber: a.seatNumber,
              allocationVersion: 1,
              isReallocation: false,
            },
          })),
        );
      }

      await client.query(
        `UPDATE allocation_runs SET status = 'COMPLETED', processed_candidates = $1, completed_at = $2::timestamptz WHERE id = $3`,
        [result.assignments.length, nowIso, payload.allocationRunId],
      );
    } else if (payload.runType === 'REALLOCATE' && payload.cancelledCentreId) {
      const { rows: existingRows } = await client.query(`SELECT * FROM allocations ORDER BY roll_number ASC`);
      const existingAssignments: SeatAssignment[] = existingRows.map((r) => ({
        candidateId: r.candidate_id,
        applicationId: r.application_id,
        centreId: r.centre_id,
        centreName: r.centre_name,
        districtId: r.district_id,
        shiftId: r.shift_id,
        groundFloor: Boolean(r.ground_floor),
        scribeAssigned: Boolean(r.scribe_assigned),
        seatNumber: Number(r.seat_number),
      }));
      const existingRollMap = new Map(existingRows.map((r) => [r.candidate_id as string, r]));
      const appMap = new Map(applicants.map((a) => [a.candidateId, a]));

      const { reallocated } = reallocateCancelledCentre(
        payload.cancelledCentreId,
        existingAssignments,
        appMap,
        slots,
      );

      for (const a of reallocated) {
        const old = existingRollMap.get(a.candidateId)!;
        const nextAllocVersion = Number(old.allocation_version) + 1;
        await client.query(
          `UPDATE allocations
           SET centre_id = $1, centre_name = $2, district_id = $3, shift_id = $4, seat_number = $5, allocation_version = $6, allocated_at = $7::timestamptz
           WHERE candidate_id = $8`,
          [a.centreId, a.centreName, a.districtId, a.shiftId, a.seatNumber, nextAllocVersion, nowIso, a.candidateId],
        );

        // Invalidate existing admit cards for moved candidate
        const invalidated = await client.query(
          `UPDATE admit_cards SET status = 'INVALID', invalidation_reason = $1
           WHERE candidate_id = $2 AND status IN ('VALID', 'QUEUED')
           RETURNING card_version`,
          [payload.reason ?? 'Centre cancelled', a.candidateId],
        );
        for (const ic of invalidated.rows) {
          await insertOutboxEvent(client, {
            routingKey: 'admit_card.invalidated.v1',
            eventType: 'admit_card.invalidated',
            version: 1,
            producer: 'allocation-worker',
            priority: 10,
            occurredAt: nowIso,
            payload: {
              candidateId: a.candidateId,
              rollNumber: old.roll_number,
              cardVersion: ic.card_version,
              reason: payload.reason ?? 'Centre cancelled',
              invalidatedAt: nowIso,
            },
          });
        }

        const maxCardRes = await client.query(
          `SELECT COALESCE(MAX(card_version), 0)::int AS max_v FROM admit_cards WHERE candidate_id = $1`,
          [a.candidateId],
        );
        const nextCardVersion = Number(maxCardRes.rows[0].max_v) + 1;
        const snap = snapByCandidate.get(a.candidateId);
        const photoKey = snap?.photo_object_key ?? 'photos/default.svg';

        await client.query(
          `INSERT INTO admit_cards (candidate_id, card_version, roll_number, centre_id, centre_name, shift_id, photo_object_key, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'QUEUED')`,
          [a.candidateId, nextCardVersion, old.roll_number, a.centreId, a.centreName, a.shiftId, photoKey],
        );

        await insertOutboxEvent(client, {
          routingKey: 'admit_card.generate.urgent',
          eventType: 'admit_card.generate.requested',
          version: 1,
          producer: 'allocation-worker',
          priority: 10,
          occurredAt: nowIso,
          payload: {
            candidateId: a.candidateId,
            candidateName: snap?.name ?? a.candidateId,
            dob: snap?.dob ?? '',
            rollNumber: old.roll_number,
            cardVersion: nextCardVersion,
            centreId: a.centreId,
            centreName: a.centreName,
            districtId: a.districtId,
            shiftId: a.shiftId,
            seatNumber: a.seatNumber,
            groundFloor: a.groundFloor,
            scribeAssigned: a.scribeAssigned,
            photoObjectKey: photoKey,
            urgent: true,
            isReallocation: true,
          },
        });

        await insertOutboxEvent(client, {
          routingKey: 'allocation.seat_assigned.v1',
          eventType: 'allocation.seat_assigned',
          version: 1,
          producer: 'allocation-worker',
          priority: 10,
          occurredAt: nowIso,
          payload: {
            allocationRunId: payload.allocationRunId,
            candidateId: a.candidateId,
            applicationId: a.applicationId,
            rollNumber: old.roll_number,
            centreId: a.centreId,
            centreName: a.centreName,
            districtId: a.districtId,
            shiftId: a.shiftId,
            groundFloor: a.groundFloor,
            scribeAssigned: a.scribeAssigned,
            seatNumber: a.seatNumber,
            allocationVersion: nextAllocVersion,
            isReallocation: true,
          },
        });
      }

      await client.query(
        `UPDATE allocation_runs SET status = 'COMPLETED', processed_candidates = $1, completed_at = $2::timestamptz WHERE id = $3`,
        [reallocated.length, nowIso, payload.allocationRunId],
      );
    }

    await client.query('COMMIT');
    logger.info(`Completed allocation run ${payload.allocationRunId} (${payload.runType})`);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const broker = await connectBroker();
  const relay = startOutboxRelay(pool, broker.channel);
  await consumeQueue<AllocationJobPayload>(
    broker.channel,
    QUEUES.ALLOCATION_JOBS,
    async (env) => {
      await processJob(env.payload, env.eventId);
    },
    { prefetch: 1 },
  );
  logger.info('allocation-worker started');

  registerGracefulShutdown(logger, async () => {
    relay.stop();
    await broker.connection.close().catch(() => {});
    await pool.end();
    redis.disconnect();
  });
}

main().catch((err) => {
  logger.error('Fatal worker error', { error: (err as Error).message });
  process.exit(1);
});
