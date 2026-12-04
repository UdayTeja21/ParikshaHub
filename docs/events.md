# Events, Queues & Webhook Catalogue

## 1. Broker Topology (RabbitMQ)

- **Topic Exchange**: `pariksha.events` (durable)
- **Dead Letter Exchange**: `pariksha.dlx` (fanout, durable) -> routed to `q.dlq.parking`
- **Retry Policy**: Failed consumer deliveries retry with exponential backoff (`250ms * 2^attempt`, up to 3 retries via `x-retry-count` header) before `nack(requeue=false)` parks them in `q.dlq.parking`.
- **Transactional Outbox**: Every service writes events to `outbox_events` in the same ACID PostgreSQL transaction as its state update. An outbox relay polls `FOR UPDATE SKIP LOCKED` and publishes to RabbitMQ. Consumers record `(event_id, consumer_name)` in `processed_events` inside their DB transaction for idempotency.

## 2. Queue Definitions

| Queue | Bound Routing Keys | Max Priority | Prefetch | Consumer |
|---|---|---|---|---|
| `q.allocation.candidate_sync` | `application.submitted.*`, `payment.fee_paid.*`, `application.photo_updated.*` | - | 25 | `allocation-service` |
| `q.allocation.jobs` | `allocation.run.*` | - | 1 | `allocation-worker` |
| `q.admit_card.generation` | `admit_card.generate.*` | **10** | 5 | `admit-card-worker` |
| `q.payment.events` | `objection.resolved.*` | - | 20 | `application-service` |
| `q.scoring.profile_sync` | `application.submitted.*`, `allocation.seat_assigned.*` | - | 25 | `scoring-service` |
| `q.scan.ingestion` | `scan.ingest.*` | - | 25 | `scan-ingestion-worker` |
| `q.scoring.jobs` | `scoring.job.*` | 10 | 20 | `scoring-worker` |
| `q.results.projection` | `allocation.seat_assigned.*`, `admit_card.generated.*`, `admit_card.invalidated.*`, `scoring.completed.*`, `normalisation.computed.*`, `result.published.*` | - | 30 | `results-service` |
| `q.notification.dispatch` | `notification.requested.*` | 10 | 30 | `notification-worker` |
| `q.dlq.parking` | *(all dead-lettered messages)* | - | - | Operator inspection |

## 3. Event Envelope & Catalogue

Every event uses a standard JSON envelope:
```json
{
  "eventId": "uuid",
  "eventType": "string",
  "version": 1,
  "occurredAt": "ISO-8601",
  "correlationId": "uuid",
  "producer": "service-name",
  "payload": {}
}
```

| Event Type | Version | Producer | Consumers | Key Payload Fields |
|---|---|---|---|---|
| `application.submitted` | v1 | `application-service` | `allocation-service`, `scoring-service` | `applicationId`, `candidateId`, `dob`, `districtPrefs[3]`, `needsGroundFloor`, `needsScribe`, `feeWaived`, `photoObjectKey` |
| `application.photo_updated` | v1 | `application-service` | `allocation-service` | `applicationId`, `candidateId`, `photoObjectKey`, `photoVersion` |
| `payment.fee_paid` | v1 | `application-service` | `allocation-service` | `applicationId`, `candidateId`, `paymentId`, `amountInr`, `paidAt` |
| `objection.filed` | v1 | `application-service` | *(audit)* | `objectionId`, `candidateId`, `shiftId`, `questionNumber`, `claimedAnswer`, `paymentId` |
| `objection.resolved` | v1 | `scoring-service` | `application-service` | `objectionId`, `candidateId`, `shiftId`, `questionNumber`, `status (UPHELD\|REJECTED)`, `paymentId`, `amountInr` |
| `objection.refunded` | v1 | `application-service` | *(audit)* | `objectionId`, `candidateId`, `amountInr`, `gatewayRefundId` |
| `allocation.run.requested` | v1 | `allocation-service` | `allocation-worker` | `allocationRunId`, `runType (FULL\|REALLOCATE)`, `cancelledCentreId?` |
| `allocation.seat_assigned` | v1 | `allocation-worker` | `scoring-service`, `results-service` | `candidateId`, `rollNumber`, `centreId`, `shiftId`, `seatNumber`, `groundFloor`, `scribeAssigned`, `isReallocation` |
| `admit_card.generate.requested` | v1 | `allocation-service`, `allocation-worker` | `admit-card-worker` | `candidateId`, `rollNumber`, `cardVersion`, `centreId`, `shiftId`, `photoObjectKey`, `urgent` (priority 10 if true) |
| `admit_card.generated` | v1 | `admit-card-worker` | `results-service` | `candidateId`, `rollNumber`, `cardVersion`, `pdfObjectKey`, `qrToken`, `status` |
| `admit_card.invalidated` | v1 | `allocation-service`, `allocation-worker` | `results-service` | `candidateId`, `rollNumber`, `cardVersion`, `reason`, `invalidatedAt` |
| `scan.ingest.requested` | v1 | `scoring-service` | `scan-ingestion-worker` | `sheetId`, `candidateId`, `shiftId`, `centreId`, `responses`, `unreadable`, `corrupt` |
| `sheet.corrupt` | v1 | `scan-ingestion-worker` | *(operator alerts)* | `sheetId`, `candidateId`, `shiftId`, `reason` |
| `sheet.flagged_absent` | v1 | `scan-ingestion-worker`, `scoring-service` | *(audit)* | `sheetId`, `candidateId`, `shiftId`, `centreId` |
| `scoring.job.requested` | v1 | `scoring-service` | `scoring-worker` | `scoringRunId`, `sheetId`, `candidateId`, `shiftId`, `keyVersion` |
| `scoring.completed` | **v1 & v2** | `scoring-worker` | `results-service` (upcasts v1 -> v2) | v1: `sheetId`, `candidateId`, `keyVersion`, `rawScore`, counts; v2 adds `scoringRunId`, `answerBreakdownHash`, `schemaTag` |
| `normalisation.computed` | v1 | `scoring-service` | `results-service` | `normalisationVersion`, `keyVersion`, `revisionNumber`, `reason`, `overallMean`, `overallStdDev`, `shiftStats`, `scores[]` |
| `result.published` | v1 | `scoring-service` | `results-service` | `publicationId`, `revisionNumber`, `reason`, `keyVersion`, `normalisationVersion`, `publishedAt` |
| `notification.requested` | v1 | `admit-card-worker`, `results-service` | `notification-worker` | `candidateId`, `eventType`, `revision`, `title`, `message` |

## 4. Department Webhook Verification

`results-service` signs every department notification using **HMAC-SHA256**:

- Headers sent:
  - `X-Pariksha-Timestamp`: ISO-8601 timestamp
  - `X-Pariksha-Delivery-Id`: Unique delivery ID
  - `X-Pariksha-Signature`: `sha256=<hex>`
- Canonical string to verify:
  ```
  canonical = "${X-Pariksha-Timestamp}.${X-Pariksha-Delivery-Id}.${rawRequestBodyJson}"
  expected  = "sha256=" + HMAC_SHA256(DEPT_WEBHOOK_SECRET, canonical).hex()
  ```
- Departments must compare `expected` and `X-Pariksha-Signature` using constant-time equality (`crypto.timingSafeEqual`) and deduplicate on `X-Pariksha-Delivery-Id` + `revisionNumber`.
