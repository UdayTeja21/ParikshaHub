/**
 * Scaled-down load test for Result Lookups (Scenario 12 & Result Day Peak).
 * Steps through increasing concurrency levels and measures throughput (RPS),
 * p50/p95/p99 latency, and error rate to find where the system starts to struggle.
 */

const BASE = process.env.GATEWAY_URL ?? 'http://localhost:8080';

async function runStage(concurrency: number, totalRequests: number, token: string, candidateId: string) {
  const latencies: number[] = [];
  let errors = 0;
  let completed = 0;
  const startAll = performance.now();

  async function worker() {
    while (true) {
      const idx = completed++;
      if (idx >= totalRequests) return;
      const t0 = performance.now();
      try {
        const res = await fetch(`${BASE}/api/results/${candidateId}`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (!res.ok && res.status !== 403 && res.status !== 404) {
          errors += 1;
        }
      } catch {
        errors += 1;
      }
      latencies.push(performance.now() - t0);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - startAll) / 1000;
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
  const p99 = latencies[Math.floor(latencies.length * 0.99)] ?? 0;
  const rps = totalRequests / elapsedSec;

  console.log(
    `Concurrency=${String(concurrency).padStart(3)} | Requests=${totalRequests} | RPS=${rps.toFixed(1)} | p50=${p50.toFixed(1)}ms | p95=${p95.toFixed(1)}ms | p99=${p99.toFixed(1)}ms | Errors=${errors}`,
  );
}

async function main() {
  const candidateId = process.env.LOAD_CANDIDATE_ID ?? 'CAND-001';
  const password = process.env.DEMO_CANDIDATE_PASSWORD ?? 'Cand@2026';
  const loginRes = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: candidateId, password, role: 'candidate' }),
  }).then((r) => r.json() as Promise<{ token: string }>);

  console.log(`\n=== ParikshaHub Scaled-Down Result Lookup Load Test (${BASE}) ===`);
  for (const [conc, total] of [
    [10, 200],
    [50, 500],
    [150, 1500],
    [300, 2000],
  ] as const) {
    await runStage(conc, total, loginRes.token, candidateId);
  }
}

main().catch((err) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
