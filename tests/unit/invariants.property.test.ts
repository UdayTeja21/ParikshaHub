import { describe, it, expect } from 'vitest';
import {
  allocateSeats,
  reallocateCancelledCentre,
  scoreSheet,
  explainScoreDiff,
  normaliseScores,
  rankMeritList,
  signQrToken,
  verifyQrToken,
  signDepartmentWebhook,
  verifyDepartmentWebhook,
  upcastScoringCompleted,
  type ApplicantForAllocation,
  type CentreShiftSlot,
  type QuestionKey,
} from '@parikshahub/shared';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Property-Based & Random-Sequence Invariant Tests (Invariants 2, 3, 4, 5, 8)', () => {
  it('Invariants 2 & 3 hold over 200 random sequences of applicants, capacities, and centre cancellations', () => {
    for (let trial = 1; trial <= 200; trial++) {
      const rand = mulberry32(trial * 7919);
      const districts = ['D1', 'D2', 'D3', 'D4', 'D5'];
      const shifts = ['S1', 'S2', 'S3'];

      const slots: CentreShiftSlot[] = [];
      for (let c = 1; c <= 6; c++) {
        const dist = districts[Math.floor(rand() * districts.length)];
        const cap = 5 + Math.floor(rand() * 20);
        const gf = Math.floor(rand() * (cap + 1));
        const sc = Math.floor(rand() * (gf + 1));
        for (const s of shifts) {
          slots.push({
            centreId: `C${c}`,
            centreName: `Centre ${c}`,
            districtId: dist,
            shiftId: s,
            totalCapacity: cap,
            groundFloorCapacity: gf,
            scribeCapacity: sc,
          });
        }
      }

      const numApps = 20 + Math.floor(rand() * 80);
      const applicants: ApplicantForAllocation[] = [];
      for (let i = 1; i <= numApps; i++) {
        const d1 = districts[Math.floor(rand() * districts.length)];
        const d2 = districts[Math.floor(rand() * districts.length)];
        const d3 = districts[Math.floor(rand() * districts.length)];
        const needsGroundFloor = rand() < 0.25;
        const needsScribe = needsGroundFloor && rand() < 0.4;
        applicants.push({
          applicationId: `APP-${i}`,
          candidateId: `CAND-${i}`,
          districtPrefs: [d1, d2, d3],
          needsGroundFloor,
          needsScribe,
          submittedAt: new Date(1700000000000 + Math.floor(rand() * 100000)).toISOString(),
        });
      }

      // Run twice with shuffled input order to prove determinism (Invariant 3)
      const shuffled = [...applicants].sort(() => rand() - 0.5);
      const run1 = allocateSeats(applicants, slots);
      const run2 = allocateSeats(shuffled, [...slots].reverse());

      expect(run1).toEqual(run2);

      // Invariant 3: Each candidate holds at most 1 seat (unique candidateId)
      const seenCands = new Set<string>();
      const occ = new Map<string, { total: number; gf: number; sc: number }>();
      const slotMap = new Map(slots.map((s) => [`${s.centreId}::${s.shiftId}`, s]));

      for (const a of run1.assignments) {
        expect(seenCands.has(a.candidateId)).toBe(false);
        seenCands.add(a.candidateId);

        const k = `${a.centreId}::${a.shiftId}`;
        const cur = occ.get(k) ?? { total: 0, gf: 0, sc: 0 };
        cur.total += 1;
        if (a.groundFloor) cur.gf += 1;
        if (a.scribeAssigned) cur.sc += 1;
        occ.set(k, cur);
      }

      // Invariant 2: No centre/shift ever exceeds capacity, groundFloorCapacity, or scribeCapacity
      for (const [k, counts] of occ.entries()) {
        const slot = slotMap.get(k)!;
        expect(counts.total).toBeLessThanOrEqual(slot.totalCapacity);
        expect(counts.gf).toBeLessThanOrEqual(slot.groundFloorCapacity);
        expect(counts.sc).toBeLessThanOrEqual(slot.scribeCapacity);
      }

      // Random centre cancellation reallocation preserves all unaffected seats and respects capacities
      const cancelCentre = `C${1 + Math.floor(rand() * 6)}`;
      const appMap = new Map(applicants.map((a) => [a.candidateId, a]));
      const realloc = reallocateCancelledCentre(cancelCentre, run1.assignments, appMap, slots);

      const expectedKept = run1.assignments.filter((a) => a.centreId !== cancelCentre);
      expect(realloc.kept).toEqual(expectedKept);

      const allAfter = [...realloc.kept, ...realloc.reallocated];
      const occAfter = new Map<string, number>();
      for (const a of allAfter) {
        expect(a.centreId).not.toBe(cancelCentre);
        const k = `${a.centreId}::${a.shiftId}`;
        occAfter.set(k, (occAfter.get(k) ?? 0) + 1);
      }
      for (const [k, cnt] of occAfter.entries()) {
        expect(cnt).toBeLessThanOrEqual(slotMap.get(k)!.totalCapacity);
      }
    }
  });

  it('Scoring, dropped questions, multi-correct answers, normalisation, and merit tiebreakers work accurately', () => {
    const keyV1: QuestionKey[] = [
      { questionNumber: 1, correctOptions: ['A'], dropped: false },
      { questionNumber: 2, correctOptions: ['B'], dropped: false },
      { questionNumber: 3, correctOptions: ['C'], dropped: false },
      { questionNumber: 4, correctOptions: ['D'], dropped: false },
    ];
    const keyV2: QuestionKey[] = [
      { questionNumber: 1, correctOptions: ['A', 'B'], dropped: false }, // multi-correct
      { questionNumber: 2, correctOptions: ['B'], dropped: true }, // dropped -> +1 all
      { questionNumber: 3, correctOptions: ['C'], dropped: false },
      { questionNumber: 4, correctOptions: ['A'], dropped: false }, // revised from D to A
    ];

    const responses = { '1': 'B', '2': '', '3': 'A', '4': 'D' };
    const s1 = scoreSheet(responses, keyV1);
    // Q1 wrong (-0.25), Q2 blank (0), Q3 wrong (-0.25), Q4 right (+1) => 0.5
    expect(s1.rawScore).toBe(0.5);
    expect(s1.wrongCount).toBe(2);

    const s2 = scoreSheet(responses, keyV2);
    // Q1 right (+1), Q2 dropped (+1), Q3 wrong (-0.25), Q4 wrong (-0.25) => 1.5
    expect(s2.rawScore).toBe(1.5);
    const diff = explainScoreDiff(responses, keyV1, keyV2);
    expect(diff.length).toBe(3);

    const norm = normaliseScores([
      { candidateId: 'C1', shiftId: 'S1', rawScore: 100, wrongCount: 2, dob: '1997-01-01' },
      { candidateId: 'C2', shiftId: 'S1', rawScore: 80, wrongCount: 4, dob: '1996-01-01' },
      { candidateId: 'C3', shiftId: 'S2', rawScore: 90, wrongCount: 1, dob: '1998-01-01' },
      { candidateId: 'C4', shiftId: 'S2', rawScore: 70, wrongCount: 3, dob: '1995-01-01' },
    ]);
    // Equal z-score positions across shifts map to equal normalised scores
    const c1 = norm.results.find((r) => r.candidateId === 'C1')!;
    const c3 = norm.results.find((r) => r.candidateId === 'C3')!;
    expect(c1.normalisedScore).toBe(c3.normalisedScore);

    // Tie-breaker: fewer wrong answers wins (C3 has 1 wrong vs C1's 2 wrong)
    const ranked = rankMeritList(norm.results);
    expect(ranked[0].candidateId).toBe('C3');
    expect(ranked[1].candidateId).toBe('C1');
  });

  it('QR tokens, department webhooks, and v1->v2 event upcasting behave safely', () => {
    const token = signQrToken(
      {
        candidateId: 'CAND-1',
        rollNumber: 'SRB26-000001',
        cardVersion: 1,
        centreId: 'CTR-001',
        shiftId: 'SHIFT-1',
        issuedAt: '2026-12-05T10:00:00.000Z',
      },
      'secret',
    );
    expect(verifyQrToken(token, 'secret')?.candidateId).toBe('CAND-1');
    expect(verifyQrToken(token + 'x', 'secret')).toBeNull();

    const sig = signDepartmentWebhook('{"ok":true}', '2026-12-05T10:00:00Z', 'DLV-1', 'dept-secret');
    expect(verifyDepartmentWebhook('{"ok":true}', '2026-12-05T10:00:00Z', 'DLV-1', sig, 'dept-secret')).toBe(true);
    expect(verifyDepartmentWebhook('{"ok":false}', '2026-12-05T10:00:00Z', 'DLV-1', sig, 'dept-secret')).toBe(false);

    const upcasted = upcastScoringCompleted({
      eventId: 'ev-1',
      eventType: 'scoring.completed',
      version: 1,
      occurredAt: '2026-12-05T10:00:00Z',
      correlationId: 'corr-1',
      producer: 'scoring-worker',
      payload: {
        sheetId: 'SH-1',
        candidateId: 'CAND-1',
        shiftId: 'SHIFT-1',
        sheetObjectKey: 'sheets/SHIFT-1/SH-1.json',
        keyVersion: 1,
        rawScore: 88,
        correctCount: 90,
        wrongCount: 8,
        blankCount: 52,
      },
    });
    expect(upcasted.scoringRunId).toBe('legacy-v1-1');
  });
});
