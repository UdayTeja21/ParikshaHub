# ParikshaHub — Operations & Capacity Runbook

## 1. Deployed & Local Topology

The platform runs as 5 stateless Node.js/Express API services, 5 horizontally scalable worker pools, an Nginx API gateway, React static frontend, PostgreSQL (5 isolated logical DBs), Redis 7, RabbitMQ 3.13, and MinIO S3-compatible object storage.

---

## 2. Admit Card Release Traffic Profile (9 Lakh Downloads / 48 Hours)

- **Volume**: 900,000 admit card PDFs (~35 KB each = **31.5 GB** total object storage).
- **Generation Throughput**:
  - Pure-TS PDF generation + MinIO PUT takes ~4 ms/card on 1 core (~250 cards/s per worker).
  - Running `admit-card-worker` at **10 replicas** (`prefetch=10`) generates all **9 lakh cards in ~6 minutes**.
  - Urgent reissues (photo updates, cancelled centre) publish with `priority=10` and jump straight to the front of `q.admit_card.generation`.
- **Download Traffic**:
  - 900,000 downloads over 48h averages **5.2 req/s**, with an expected release-hour spike of **~150–250 req/s** (~50–85 Mbps egress).
  - In production, Nginx / CDN caches `GET /api/admit-cards/:id/download` or issues short-lived S3 presigned URLs directly to MinIO/S3 so Node workers do not proxy 31.5 GB of PDF bytes.

---

## 3. Result Day Traffic Profile (20 Lakh Lookups/Hour & 9 Lakh Notifications/30 Min)

### 3.1 Result Lookups (20 Lakh / First Hour)
- **Average RPS**: `2,000,000 / 3,600 = 556 req/s`.
- **Burst Peak (first 5 minutes after announced minute)**: typically **4x–5x average = ~2,500–3,000 req/s**.
- **What Scales**:
  - `results-service` is stateless and reads exclusively from **Redis** (`result:cand:<id>:rev:<n>`) with PostgreSQL read-replica fallback.
  - At 900,000 candidates × ~1 KB JSON = **~900 MB** of Redis memory -> fits easily in a 2 GB Redis instance (`allkeys-lru`).
  - `scoring-service` and `allocation-service` can be completely stopped on result day with **zero impact** on lookups.
- **Measured Scaled-Down Load Test (`tests/load/result-lookups.ts` against single `results-service` + Nginx gateway)**:
  - `Concurrency= 10 | Requests= 200 | RPS=400.6 | p50= 23.3ms | p95= 32.8ms | p99= 46.7ms | Errors=0`
  - `Concurrency= 50 | Requests= 500 | RPS=512.9 | p50= 92.0ms | p95=117.6ms | p99=148.2ms | Errors=0`
  - `Concurrency=150 | Requests=1500 | RPS=487.4 | p50=277.5ms | p95=419.8ms | p99=436.5ms | Errors=0`
  - `Concurrency=300 | Requests=2000 | RPS=566.0 | p50=503.5ms | p95=617.8ms | p99=734.9ms | Errors=0`
  - **Observed Saturation Point**: A single `results-service` container plateaus around **~510–566 RPS**; above `50` concurrent clients, CPU/event-loop queuing drives `p95` from `117.6ms` to `419.8ms` (`150` conc) and `617.8ms` (`300` conc) with `0` errors. Scaling `results-service` horizontally to 5–6 replicas behind Nginx covers the `2,500–3,000 req/s` result-day burst peak.
- **What Breaks First**:
  - **First bottleneck**: Single `results-service` Node.js event loop (~510–566 RPS) as measured above.
  - **Second bottleneck**: Cold-cache PostgreSQL `candidate_result_revisions` queries if Redis starts empty at T=0. Mitigation: pre-warm Redis keys (or serve static pre-built CDN JSON blobs per candidate hash) 5 minutes before `published_at` while keeping the `SystemClock` gate in `results-service` / edge middleware.

### 3.2 Notification Drain (9 Lakh Notifications / 30 Minutes)
- **Vendor Constraint**: SMS vendor accepts **100 msg/s** and silently drops **~2%** (~18,000 messages).
- **Queue Drain Math**:
  - `900,000 / 100 msg/s = 9,000 seconds = 150 minutes` on a single SMS vendor pipe!
  - **Critical finding**: A single `100 msg/s` SMS pipe *cannot* physically drain 9 lakh SMS in 30 minutes (`30 min × 60s × 100/s = 180,000 SMS max`).
  - To meet the 30-minute SLA (`500 msg/s` required) in production, either:
    1. Negotiate 5 parallel vendor pipes (`5 × 100 = 500 msg/s`), **or**
    2. Split high-priority/selected candidates (3,200 + top merit) to SMS+WhatsApp immediately within 1 minute while draining the remaining 8.9 lakh over 150 min (or bursting overflow directly to WhatsApp).
  - Our Redis distributed rate limiter (`sms:rl:<epochSec>`) protects the vendor from `429` storms and drains safely via RabbitMQ back-pressure (`prefetch=30`) without dropping messages.
  - The ~18,000 silent SMS drops (2%) are detected by the receipt reconciler and routed to WhatsApp (`~18,000 × ₹0.35 = ₹6,300` fallback cost vs `₹3,15,000` if sent to all 9 lakh on WhatsApp).

---

## 4. How Marks & Money Stay Correct Under Failure

1. **Money**: `payment_orders` unique index `(purpose, reference_id)` + `SELECT ... FOR UPDATE` + `refund_ledger` primary key on `objection_id`. Crash between DB commit and broker publish cannot lose a refund/payment because the **Transactional Outbox** commits atomically with the ledger row.
2. **Marks**: `answer_sheets` tracks `scored_key_version` and status (`FLAGGED_ABSENT`, `CORRUPT`, `NEEDS_REVIEW`, `SCORED`). Worker crashes resume from un-updated rows (`scored_key_version < target`) and duplicate deliveries are dropped by `processed_events(event_id, consumer_name)`.

---

## 5. Monitoring & Alerts

| Signal | Threshold / Alert | Action |
|---|---|---|
| `q.dlq.parking` depth | `> 0` messages | Page on-call; inspect `x-last-error` header and replay after fix |
| `outbox_events` unpublished lag | `oldest unpublished > 10s` | Check RabbitMQ health / outbox relay logs |
| `operator_alerts (CORRUPT_SHEET)` | Any insert | District hub notified to re-scan physical OMR sheet |
| `department_webhook_deliveries` | `attempts >= 5` | Alert department nodal IT contact; delivery auto-retries |
| `results-service` p99 latency / 5xx | `p99 > 200ms` or `5xx > 0.5%` | Scale `results-service` replicas & verify Redis hit ratio |
| `notification_jobs` unreached | `SMS_DROPPED` without `WA` > 1 min | Check WhatsApp simulator/vendor & reconciler loop |

---

## 6. Rough Monthly Cost Estimate (Cloud Deployment)

For 1 exam cycle/year (burst-scaled during exam/result week, minimal baseline rest of year):

| Component | Baseline (Off-peak, 26 days) | Exam / Result Burst (4 days) | Monthly Est. (USD) |
|---|---|---|---|
| Compute (App/Workers, 2→12 vCPU) | ~$60 | ~$90 | ~$150 |
| Managed PostgreSQL (4 vCPU, 16 GB, 100 GB SSD) | ~$120 | ~$40 (read replica) | ~$160 |
| Managed Redis (2 GB HA) | ~$35 | ~$15 | ~$50 |
| RabbitMQ (2-node cluster) | ~$45 | - | ~$45 |
| Object Storage S3/MinIO (50 GB + egress) | ~$2 | ~$15 | ~$17 |
| SMS (882k @ ₹0.12) + WhatsApp (18k @ ₹0.35) | - | ~₹1,12,000 (~$1,320 one-time exam month) | ~$1,320 (exam month) |
| **Total Infrastructure (excl. messaging)** | | | **~$422 / month** |
