const BASE = process.env.GATEWAY_URL ?? 'http://localhost:8080';

const ADMIN_PASSWORD = process.env.DEMO_ADMIN_PASSWORD ?? 'Admin@2026';

async function waitForHealth(url) {
  for (let i = 0; i < 60; i++) {
    try {
      const [r1, r2, r3] = await Promise.all([
        fetch(`${url}/api/system/clock`),
        fetch(`${url}/api/centres`),
        fetch(`${url}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId: 'seed-admin', password: ADMIN_PASSWORD, role: 'admin' }),
        }),
      ]);
      if (r1.ok && r2.ok && r3.ok) return;
    } catch {
      // wait for all upstream services behind gateway
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('Gateway and services did not become healthy in time');
}

async function seed() {
  await waitForHealth(BASE);
  const { token } = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: 'seed-admin', password: ADMIN_PASSWORD, role: 'admin' }),
  }).then((r) => r.json());

  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

  // Seed 450 centres across 30 districts (15 centres per district) x 3 shifts
  const centres = [];
  const shifts = ['SHIFT-1', 'SHIFT-2', 'SHIFT-3'];
  for (let d = 1; d <= 30; d++) {
    const dist = `DIST-${String(d).padStart(2, '0')}`;
    for (let c = 1; c <= 15; c++) {
      const idx = (d - 1) * 15 + c;
      const centreId = `CTR-${String(idx).padStart(3, '0')}`;
      for (const shiftId of shifts) {
        centres.push({
          centreId,
          shiftId,
          centreName: `Govt Model School ${idx} (${dist})`,
          districtId: dist,
          totalCapacity: 400,
          groundFloorCapacity: 80,
          scribeCapacity: 20,
        });
      }
    }
  }
  await fetch(`${BASE}/api/centres/seed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ centres }),
  });

  // Seed 40 departments (3,200 posts total)
  const departments = [];
  for (let i = 1; i <= 40; i++) {
    const deptId = `DEPT-${String(i).padStart(2, '0')}`;
    departments.push({
      departmentId: deptId,
      departmentName: `Saptagiri Department ${i}`,
      postsCount: 80,
      webhookUrl: `http://simulators:3010/sim/departments/${deptId}/webhook`,
    });
  }
  await fetch(`${BASE}/api/departments/seed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ departments }),
  });

  // Seed demo candidates CAND-001..CAND-010 (idempotent if already exist)
  for (let i = 1; i <= 10; i++) {
    const cid = `CAND-${String(i).padStart(3, '0')}`;
    await fetch(`${BASE}/api/applications`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        candidateId: cid,
        name: i === 1 ? 'Aarav Sharma' : i === 2 ? 'Diya Nair' : `Candidate ${i}`,
        dob: `199${i % 9}-0${(i % 9) + 1}-15`,
        phone: `90000000${String(i).padStart(2, '0')}`,
        email: `${cid.toLowerCase()}@example.com`,
        districtPrefs: ['DIST-01', 'DIST-02', 'DIST-03'],
        needsGroundFloor: i === 2,
        needsScribe: i === 2,
        feeWaived: true,
      }),
    });
  }

  // Run initial allocation and admit card generation if CAND-001 is not yet allocated
  const existingAlloc = await fetch(`${BASE}/api/allocations/CAND-001`, { headers });
  if (existingAlloc.status === 404) {
    await new Promise((r) => setTimeout(r, 800));
    await fetch(`${BASE}/api/allocations/run`, { method: 'POST', headers });
    for (let i = 0; i < 20; i++) {
      const chk = await fetch(`${BASE}/api/allocations/CAND-001`, { headers });
      if (chk.ok) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    await fetch(`${BASE}/api/admit-cards/generate-bulk`, { method: 'POST', headers });
  }

  console.log('Seeded 450 centres (x3 shifts), 40 departments, and 10 demo candidates.');
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
