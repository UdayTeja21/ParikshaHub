# ParikshaHub — Solution & Architecture Document

## 1. Derived Requirements

From the brief, stakeholder statements, facts, and invariants, we derived the following hard system requirements:

1. **Financial & Payment Safety (Invariant 1)**
   - Exam fees (₹500, or waived) and objection fees (₹100/question) must never double-charge or double-refund under gateway timeouts, duplicate callbacks, late callbacks (1+ hour), or callback vs status-query disagreements.
   - Enforced via idempotency keys, `SELECT ... FOR UPDATE` order state locks, unique `(purpose, reference_id)` indexes, cross-checking gateway status queries, and a `refund_ledger` primary-keyed by `objection_id`.

2. **Deterministic, Capacity-Safe Seat Allocation (Invariants 2 & 3)**
   - 9 lakh applicants across 450 centres (200–1,200 seats each), 30 districts, 3 shifts over 2 days.
   - Every candidate holds at most one seat; no `(centre, shift)` ever exceeds total, ground-floor, or scribe capacity.
   - Re-running allocation on identical inputs produces the exact same assignments (sorted deterministically by accessibility priority, `submitted_at`, `application_id`).
   - Centre cancellations move **only** affected candidates without disturbing anyone else.

3. **Priority Admit Cards & Instant QR Invalidation (Invariant 8)**
   - Admit card PDFs live in S3-compatible object storage (MinIO), never in PostgreSQL.
   - Photo updates and cancelled-centre reallocations enqueue with `priority = 10` on RabbitMQ (`x-max-priority: 10`) so urgent reissues jump ahead of bulk runs.
   - Replaced/withdrawn admit cards and selections are marked `INVALID` in the read model and immediately fail verification at `GET /api/qr/verify` and `GET /api/selections/verify/:candidateId`.

4. **Resumable Scan Ingestion, Attendance Reconciliation & Versioned Scoring (Invariants 4, 5, 6, 7)**
   - 30 district hubs upload over unreliable links: chunked uploads support resuming without re-sending completed chunks and deduplicate duplicate batches by `batch_id` and `sheet_checksum`.
   - Corrupt sheet images are quarantined (`CORRUPT`), raise an operator alert, and never block valid sheets behind them.
   - Unreadable sheets enter a human review queue (`NEEDS_REVIEW`). Machine scoring proceeds immediately on readable sheets; **final result publication** is gated until `NEEDS_REVIEW = 0` and all valid sheets are scored against the `FINAL` key.
   - Late/out-of-order offline attendance retroactively flags sheets as `FLAGGED_ABSENT` and excludes them from scoring.
   - Answer keys and normalisation parameters are versioned data (`answer_keys`, `normalisation_runs`). Every mark traces back to `sheet_id`, `sheet_object_key`, `key_version`, and `normalisation_version`, with per-question marks diff explanations (`marks_diff`).

5. **Synchronised Publication & Peak Result Lookups (Invariants 6 & 10)**
   - Results are gated by an injectable `SystemClock` (`published_at <= clock.now()`) so zero results leak before the announced minute and all candidates see results simultaneously.
   - Lookups are served from a dedicated CQRS read model (`results-service` + Redis) completely decoupled from scoring/allocation services.
   - Strict candidate isolation (`assertCandidateAccess`) prevents viewing another candidate's details, photo, answer sheet, or result.

6. **Reliable Multi-Channel Notifications & Department Webhooks (Invariant 9)**
   - SMS dispatch is rate-limited via Redis (100 msg/s max) to protect the vendor.
   - Silent ~2% SMS drops are detected via delivery receipt reconciliation and routed to WhatsApp fallback, while a DB primary key `(candidate_id, event_type, revision, channel)` guarantees zero duplicate messages on the same channel.
   - Recruiting departments receive HMAC-SHA256 signed webhooks with exponential-backoff retries when endpoints are down.

---

## 2. Stakeholder Conflicts & Open Questions Resolved

| Conflict / Open Question | Tension | Our Decision & Rationale |
|---|---|---|
| **Payment callback vs status query disagreement** (Finance vs Gateway) | A timed-out or failed callback may conflict with a `SUCCESS` status query (or vice versa). | Treat payment orders with a strict monotonic state machine (`INITIATED / RECONCILING -> PAID`). On callback or reconciliation, cross-query the gateway; settle `PAID` once either authoritative signal confirms `SUCCESS`, protected by `FOR UPDATE` + unique `(purpose, reference_id)` so duplicate callbacks are no-ops. |
| **Unreadable sheets vs fast scoring** (Scanning agency vs Board chairman, Scenario 8 vs Invariant 6) | 3,000 unreadable sheets shouldn't stall scoring for 8.97 lakh readable sheets, yet Invariant 6 forbids publishing before *every* sheet is scored against the final key. | **Split the gate**: `scoring-worker` scores all machine-readable sheets immediately without waiting for `NEEDS_REVIEW`. Only **final result publication** (`POST /api/results/publish`) enforces `NEEDS_REVIEW = 0`. |
| **Accessibility seats vs application-time ordering** (Controller) | Late applicants needing ground-floor or scribe seats would fail if earlier non-disabled applicants consumed all ground-floor seats. | Sort accessibility-needed applicants before general applicants during deterministic allocation (while sorting by `submitted_at ASC, application_id ASC` within each tier). Every accessibility need is guaranteed if total ground-floor/scribe capacity exists, and re-runs remain 100% deterministic. |
| **SMS vendor 100/s limit & 2% silent drops vs 30-min SLA & WhatsApp cost** (IT Cell) | Sending everything via WhatsApp is expensive; SMS alone silently loses ~18,000 candidates; exceeding 100/s causes 429s/drops. | Send primary via rate-limited SMS (`100/s` Redis token window); run an async receipt reconciler that detects silent drops and falls back to WhatsApp **only** for dropped candidates (~2% cost), enforced by `PRIMARY KEY (candidate_id, event_type, revision, channel)`. |
| **Peak 20 lakh lookups/hr vs complex scoring/revisions** (IT Cell vs Chairman) | Result lookups cannot hit scoring DBs or recompute rankings on read. | CQRS projection in `results-service` + Redis caching serves pre-ranked revision snapshots in O(1), surviving `scoring-service` or `allocation-service` shutdown. |

---

## 3. Architecture Diagram

```mermaid
flowchart LR
  UI["React + Vite Frontend"] --> GW["Nginx API Gateway (:8080)"]
  SIM["Simulators (Pay / SMS / WA / Dept)"]

  GW --> APP["application-service (:3001)"]
  GW --> ALLOC["allocation-service (:3002)"]
  GW --> SCORE["scoring-service (:3003)"]
  GW --> RES["results-service (:3004)"]
  GW --> NOTIF["notification-service (:3005)"]

  APP <--> DB1[("pariksha_applications")]
  ALLOC <--> DB2[("pariksha_allocation")]
  SCORE <--> DB3[("pariksha_scoring")]
  RES <--> DB4[("pariksha_results")]
  NOTIF <--> DB5[("pariksha_notifications")]

  APP & ALLOC & SCORE & RES -->|Transactional Outbox| RMQ["RabbitMQ (Topic + Priority + DLX)"]
  RMQ --> W1["allocation-worker"]
  RMQ --> W2["admit-card-worker (Priority 1..10)"]
  RMQ --> W3["scan-ingestion-worker"]
  RMQ --> W4["scoring-worker"]
  RMQ --> W5["notification-worker"]

  W1 & W2 <--> DB2
  W3 & W4 <--> DB3
  W5 <--> DB5
  W2 & W3 & APP <--> S3[("MinIO S3")]
  RES & NOTIF & W5 <--> REDIS[("Redis Cache / Clock / Rate Limit")]
  W5 --> SIM
  RES -->|Signed Webhooks| SIM
```

---

## 4. Service & Worker Boundaries

1. **`application-service` (`pariksha_applications`)**: Owns candidate applications, photo metadata, fee orders, objections, and refund ledger. Separated so financial idempotency and personal data isolation stay tightly encapsulated.
2. **`allocation-service` + `allocation-worker` + `admit-card-worker` (`pariksha_allocation`)**: Owns centres, seat capacities, deterministic allocations, and admit card lifecycle. Separated so bulk allocation/PDF CPU work scales independently of intake and result traffic.
3. **`scoring-service` + `scan-ingestion-worker` + `scoring-worker` (`pariksha_scoring`)**: Owns resumable scan batches, offline attendance, OMR review queue, versioned answer keys, raw scoring, and normalisation. Separated so heavy OMR ingestion and 3-lakh re-scoring runs can scale horizontally and even go offline without affecting result lookups.
4. **`results-service` (`pariksha_results`)**: Dedicated CQRS read-model & publication authority owning QR verification, publication-time gating, numbered result revisions, event-sourced merit list rebuilding, and signed department webhook delivery.
5. **`notification-service` + `notification-worker` (`pariksha_notifications`)**: Owns channel deduplication ledger and rate-limited multi-channel dispatch/fallback.

---

## 5. Key Architecture Decision Records (ADRs)

- **ADR-1: RabbitMQ + PostgreSQL Transactional Outbox**
  - *Choice*: RabbitMQ (AMQP topic exchange `pariksha.events` + DLX `pariksha.dlx`) paired with `outbox_events` + `processed_events` in each service's PostgreSQL DB.
  - *Why*: Native queue priorities (`x-max-priority: 10`), topic routing (`*.v1` / `*.v2`), consumer prefetch back-pressure, and DLQ parking without needing ZooKeeper/KRaft overhead. Transactional Outbox guarantees DB state and emitted events never disagree on crash.
- **ADR-2: Drizzle ORM + Explicit SQL Migrations**
  - *Choice*: `pg` + Drizzle schema definitions + idempotent SQL migration runner (`_migrations` table).
  - *Why*: Zero native binary issues across Alpine containers, predictable locking (`FOR UPDATE SKIP LOCKED`), and fast bulk queries.
- **ADR-3: Redis-backed Injectable `SystemClock`**
  - *Choice*: `SystemClock` checks Redis key `pariksha:system_clock_override_iso`, falling back to wall clock.
  - *Why*: Lets tests and reviewers verify future result publication minutes and 1-hour-late callbacks deterministically without sleeping.
- **ADR-4: Pure-TS PDF Generator + MinIO S3**
  - *Choice*: Self-contained PDF 1.4 generator streaming directly to MinIO.
  - *Why*: Avoids headless Chrome / font binary dependencies, generates valid downloadable PDFs in <1ms per card, and keeps binaries out of PostgreSQL.

---

## 6. Scenario Coverage Table

| # | Scenario | Status | Verification |
|---|---|---|---|
| 1 | Fee payment timeout + duplicate callback 1hr late | PASS | `tests/scenarios/runner.ts` |
| 2 | Deterministic allocation + accessibility constraints | PASS | `runner.ts` + 200-trial property test |
| 3 | Cancelled centre minimal reallocation + card invalidation | PASS | `runner.ts` + property test |
| 4 | Bulk admit card generation resilience (no gaps/dups) | PASS | `runner.ts` (worker kill/restart verified) |
| 5 | Photo update urgent reissue + old QR invalidation | PASS | `runner.ts` |
| 6 | Concurrent admit card status downloads during bulk run | PASS | `runner.ts` |
| 7 | Broken chunked scan upload resume + duplicate batch | PASS | `runner.ts` |
| 8 | Review queue non-blocking scoring + publication gate | PASS | `runner.ts` |
| 9 | Objections paid & upheld refunded exactly once | PASS | `runner.ts` |
| 10 | Revised key re-score + normalisation + marks diff | PASS | `runner.ts` + unit test |
| 11 | Resumable re-scoring after worker crash | PASS | `runner.ts` |
| 12 | Clock-gated publication + read-model peak lookups | PASS | `runner.ts` + `tests/load/result-lookups.ts` |
| 13 | Rate-limited SMS + silent 2% drop -> WhatsApp fallback | PASS | `runner.ts` |
| 14 | Corrected normalisation revision + down dept retry | PASS | `runner.ts` |
| 15 | Late/out-of-order attendance flags absent sheet | PASS | `runner.ts` |
| 16 | Corrupt sheet alert without blocking queue | PASS | `runner.ts` |
| 17 | Event shape v1/v2 side-by-side compatibility | PASS | `runner.ts` + unit test |
| 18 | Merit list deleted & rebuilt identically from history | PASS | `runner.ts` |

---

## 7. Known Limitations & AI Usage Disclosure

- **Known Limitations**:
  - `notification-worker` polls SMS statuses from the simulator every 350ms; at 9 lakh scale, partitioning receipt polling by batch cursor or webhook push from the vendor is recommended (documented in `docs/operations.md`).
  - Demo auth issues HMAC-signed JWTs directly from `POST /api/auth/login` without a password/OTP provider so reviewers and automated scenarios can switch roles cleanly.
  - Seeded dataset seeds 450 centres and 40 departments + 10 demo candidates by default (rather than pre-loading 9 lakh rows on container boot) so `docker compose up` finishes in seconds; scale behavior is tested via the load test and documented in `docs/operations.md`.
- **AI Usage & Verification**:
  - AI tooling was used to scaffold workspace boilerplate, TypeScript service endpoints, and documentation.
  - Every generated algorithm (deterministic allocation, minimal-disruption reallocation, scoring/dropped-question/normalisation math, HMAC signatures, and event upcasting) was verified by running `vitest` unit & 200-trial random-sequence property tests, TypeScript strict compilation (`tsc`), and the end-to-end scenario suite.
