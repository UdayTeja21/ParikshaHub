# ParikshaHub — Saptagiri State Recruitment Board Platform

An event-driven, fault-tolerant exam lifecycle platform built for the **Algohire Full Stack Software Engineer Take-Home Assessment**.

---

## Quick Start (One Command from Fresh Clone)

**Prerequisite**: Only a container runtime (Docker + Docker Compose) is required.

```bash
docker compose up --build -d
```

Once healthy (approx. 30–60s on first build), open:
- **Web UI & API Gateway**: `http://localhost:8080`
- **RabbitMQ Management UI**: `http://localhost:15672` (`pariksha` / `pariksha_secret`)
- **MinIO Console**: `http://localhost:9001` (`minioadmin` / `minioadmin`)

The `seed` container automatically seeds **450 centres (× 3 shifts across 30 districts)**, **40 recruiting departments (3,200 posts)**, and **10 demo candidates** (`CAND-001`..`CAND-010`).

---

## Demo Logins (UI & API)

Select any role directly from the **Demo Login** dropdown in the UI, or call `POST /api/auth/login`:

| Role | User ID | Purpose |
|---|---|---|
| `candidate` | `CAND-001` | Standard candidate (apply, fee, admit card, photo update, objections, result) |
| `candidate` | `CAND-002` | Candidate requiring ground-floor seat & scribe |
| `admin` | `admin-1` | Controller of Examinations (clock control, allocation, cancel centre, keys, publish, rebuild merit) |
| `reviewer` | `reviewer-1` | Subject expert / OMR reviewer (resolve `NEEDS_REVIEW` sheets & uphold/reject objections) |
| `department` | `DEPT-01` | Recruiting department view |

---

## Running Tests, Scenario Runner & Load Test

All commands run via `docker compose` (or locally with Node 22+):

```bash
# 1. Unit & 200-trial random-sequence property tests (Invariants 2, 3, 4, 5, 8)
docker compose run --rm --no-deps seed npm --workspace=tests run test:unit

# 2. Seeded end-to-end Scenario Runner (all 18 scenarios against live stack)
docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run scenario -- --seed=42 --scenario=all

# Run specific scenarios (e.g., Minimum tier 1,2,4,7,10):
docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run scenario -- --seed=42 --scenario=1,2,4,7,10

# 3. Scaled-down Result Lookup Load Test
docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run loadtest
```

*(If running locally outside Docker against `http://localhost:8080`: `npm --workspace=tests run test:unit`, `npm --workspace=tests run scenario -- --seed=42 --scenario=all`, `npm --workspace=tests run loadtest`.)*

---

## Scaling & Fault Resilience Demo

Scale any worker pool independently without downtime:
```bash
docker compose up -d --scale scoring-worker=4 --scale admit-card-worker=3
```

Kill a worker mid-run and observe zero gaps or duplicate work:
```bash
docker compose kill admit-card-worker
docker compose up -d admit-card-worker
```

---

## Documentation Index

- **[docs/solution.md](docs/solution.md)** — Derived requirements, stakeholder conflict resolutions, architecture diagram, service/worker boundaries, ADRs, scenario table, limitations & AI disclosure
- **[docs/openapi.yaml](docs/openapi.yaml)** — OpenAPI 3.0 specification for public, candidate, admin, reviewer, and department endpoints
- **[docs/events.md](docs/events.md)** — Event & queue catalogue (shapes, v1/v2 versioning, producers, consumers, retries, DLQ, and department webhook HMAC verification)
- **[docs/operations.md](docs/operations.md)** — Production topology, admit card & result-day capacity calculations, bottleneck analysis, monitoring/alerts & monthly cost estimate

---

## Submission Links

- **Live Public URL**: *(Add deployed URL before submission)*
- **Walkthrough Video (≤ 3 min)**: *(Add Google Drive / Loom view link before submission)*
