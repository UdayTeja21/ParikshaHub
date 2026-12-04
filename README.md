# ParikshaHub — Saptagiri State Recruitment Board Platform

An event-driven, fault-tolerant exam lifecycle platform built with **Node.js, Express, TypeScript, React + Vite, PostgreSQL, Redis, RabbitMQ, and MinIO S3** for the **Algohire Full Stack Software Engineer Take-Home Assessment**.

---

## Architecture Overview

- **5 Isolated Domain Services** (separate PostgreSQL databases, zero cross-DB reads, Transactional Outbox):
  - `application-service` (`:3001`) — Registration, photo uploads, idempotent ₹500 fee & ₹100 objection payments, single-refund ledger
  - `allocation-service` (`:3002`) — 450 centres across 30 districts (3 shifts), deterministic seat allocation, centre cancellations, priority admit cards
  - `scoring-service` (`:3003`) — Resumable chunked OMR scan batches, offline attendance reconciliation, review queue, versioned answer keys, scoring & normalisation
  - `results-service` (`:3004`) — Redis-cached CQRS read models, clock-gated publication, numbered revisions & marks diffs, event-sourced merit rebuild, HMAC-signed department webhooks
  - `notification-service` (`:3005`) — Channel-deduplicated notification ledger & delivery stats
- **5 Independent Worker Pools**: `allocation-worker`, `admit-card-worker` (priority 1–10 queue, generates A4 PDFs with scannable ISO-18004 QR codes stored in MinIO), `scan-ingestion-worker`, `scoring-worker`, `notification-worker` (100/s Redis SMS rate limiter + silent-drop WhatsApp fallback)
- **Fault-Injectable Simulators** (`:3010`): Payment Gateway, SMS Vendor, WhatsApp Vendor, Department Webhook Receivers (`DEPT-01`..`DEPT-40`)
- **Responsive React + Vite UI & Nginx Gateway** (`:8080`): Mobile-first portal with Candidate Portal, Controller/Admin Console (interactive OMR bubble grid & Answer Key Builder), OMR & Objection Reviewer Panel, Live Camera/Image QR Verifier, and Simulator Fault Lab.

---

## Quick Start (One Command from Fresh Clone)

**Prerequisite**: Only a container runtime (Docker + Docker Compose) is required.

```bash
docker compose up --build -d
```

Once healthy (~30–60s on first build), open:
- **Web UI & API Gateway**: `http://localhost:8080`
- **RabbitMQ Management UI**: `http://localhost:15672` (`pariksha` / `pariksha_secret`)
- **MinIO S3 Console**: `http://localhost:9001` (`minioadmin` / `minioadmin`)

The `seed` container automatically populates **450 centres (× 3 shifts across 30 districts)**, **40 recruiting departments (3,200 posts)**, and **10 demo candidates (`CAND-001`..`CAND-010`)** with initial seat allocations and scannable admit card PDFs.

To stop and wipe all volumes cleanly:
```bash
docker compose down -v
```

---

## Service Ports & Endpoints

| Component | Port | Health / URL |
|---|---|---|
| Nginx Gateway + React UI | `8080` | `http://localhost:8080` |
| `application-service` | `3001` | `http://localhost:3001/health` |
| `allocation-service` | `3002` | `http://localhost:3002/health` |
| `scoring-service` | `3003` | `http://localhost:3003/health` |
| `results-service` | `3004` | `http://localhost:3004/health` |
| `notification-service` | `3005` | `http://localhost:3005/health` |
| `simulators` | `3010` | `http://localhost:3010/health` |
| PostgreSQL 16 | `5432` | Internal DBs (`pariksha_*`) |
| Redis 7 | `6379` | Cache, clock & SMS rate limit |
| RabbitMQ 3.13 | `5672` / `15672` | AMQP + Management UI |
| MinIO S3 (`cgr.dev/chainguard/minio`) | `9000` / `9001` | S3 API + Console |

---

## Demo Logins (UI & API)

Select any role directly from the **Active Account** dropdown in the header (switching tabs also syncs the demo role automatically), or call `POST /api/auth/login`:

| Role | User ID | Purpose |
|---|---|---|
| `candidate` | `CAND-001`..`CAND-010` | Apply/register, pay fee, download E-Admit Card PDF, update photo, file objections, view result |
| `candidate` | `CAND-002` | Accessibility candidate (requires ground-floor seat & scribe) |
| `admin` | `admin-1` | Controller of Examinations (clock control, allocation, cancel centres, OMR hub, answer keys, publish, rebuild merit) |
| `reviewer` | `reviewer-1` | Subject expert / OMR reviewer (resolve `NEEDS_REVIEW` sheets & uphold/reject objections) |
| `department` | `DEPT-01` | Recruiting department read-only view |

---

## Run Commands

### 1. Inside Docker (Zero Host Dependencies Needed)

```bash
# Unit & 200-trial random-sequence property tests (Invariants 2, 3, 4, 5, 8)
docker compose run --rm --no-deps seed npm --workspace=tests run test:unit

# Seeded end-to-end Scenario Runner (all 18 scenarios against live stack)
docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run scenario -- --seed=42 --scenario=all

# Run specific scenarios (e.g., Minimum tier 1,2,4,7,10)
docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run scenario -- --seed=42 --scenario=1,2,4,7,10

# Full Vitest suite (Unit + Property + Live E2E Scenarios 1-18)
docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 -e RUN_E2E=true seed npm --workspace=tests run test

# Scaled-down Result Lookup Load Test
docker compose run --rm --no-deps -e GATEWAY_URL=http://gateway:80 seed npm --workspace=tests run loadtest
```

### 2. Local Host Commands (Node 22+)

*(Note: on Windows PowerShell, use `npm.cmd` instead of `npm` if `npm` is shadowed.)*

```bash
# Install dependencies & build all TypeScript + Vite workspaces
npm install
npm run build --workspace=@parikshahub/shared
npm run build

# Run unit & property tests
npm run test:unit

# Run full Vitest suite including live E2E scenarios against localhost:8080
RUN_E2E=true npm --workspace=tests run test          # Linux / macOS
$env:RUN_E2E="true"; npm.cmd --workspace=tests run test   # Windows PowerShell

# Run seeded Scenario Runner directly
npm --workspace=tests run scenario -- --seed=42 --scenario=all

# Run scaled-down load test directly
npm --workspace=tests run loadtest

# Re-run demo seeder manually
docker compose up seed
```

### 3. Rebuild Specific Containers After Edits

```bash
docker compose up --build -d frontend
docker compose up --build -d allocation-service admit-card-worker
docker compose up --build -d results-service scoring-service
```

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
- **[docs/operations.md](docs/operations.md)** — Production topology, admit card & result-day capacity calculations, measured load-test numbers, bottleneck analysis, monitoring/alerts & monthly cost estimate

---

## Submission Links

- **GitHub Repository**: `https://github.com/UdayTeja21/ParikshaHub`
- **Live Public URL**: *(Add deployed URL before submission)*
- **Walkthrough Video (≤ 3 min)**: *(Add Google Drive / Loom view link before submission)*
