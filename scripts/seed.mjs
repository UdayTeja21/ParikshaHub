const BASE = process.env.GATEWAY_URL ?? 'http://localhost:8080';

const ADMIN_PASSWORD = process.env.DEMO_ADMIN_PASSWORD ?? 'Admin@2026';

const DISTRICT_NAMES = [
  'Amaravati Central', 'Visakhapatnam Metro', 'Vijayawada Urban', 'Tirupati South', 'Guntur East',
  'Rajahmundry Coastal', 'Kakinada Port', 'Nellore North', 'Kurnool Fort', 'Anantapur Valley',
  'Kadapa Hills', 'Ongole Plains', 'Eluru Delta', 'Vizianagaram Town', 'Srikakulam Coast',
  'Chittoor Gate', 'Machilipatnam Bay', 'Bhimavaram Hub', 'Tenali Market', 'Nandyal Ridge',
  'Proddatur West', 'Adoni Junction', 'Madanapalle Plateau', 'Srikalahasti Temple', 'Tadepalligudem',
  'Narasaraopet', 'Gudivada', 'Kavali', 'Hindupur', 'Markapur',
];

const CAMPUS_NAMES = [
  'Govt Polytechnic Campus',
  'Sri Venkateswara Degree College',
  'Dr. B.R. Ambedkar Model School',
  'Visvesvaraya Inst. of Technology',
  'Kendriya Vidyalaya Block A',
  'Mahatma Gandhi Junior College',
  'Nehru Memorial High School',
  'Sarvepalli Radhakrishnan Bhavan',
  'Regional Science & Arts Academy',
  'District Engineering Wing',
  'Andhra University Nodal Hall',
  'State Institute of Public Admin',
  'Navodaya Residential Campus',
  'Subhash Chandra Bose Complex',
  'Vignan Collegiate Exam Block',
];

const DEPARTMENT_TITLES = [
  'Revenue & Land Administration',
  'Public Works & Highways (PWD)',
  'State Finance & Treasury',
  'School & Technical Education',
  'Health, Medical & Family Welfare',
  'Home & State Police Services',
  'Agriculture & Co-operation',
  'Rural Water Supply & Sanitation',
  'Commercial Taxes & Excise',
  'Transport & Motor Vehicles',
  'Irrigation & Command Area',
  'Energy & Power Transmission',
  'Municipal Admin & Urban Dev.',
  'Panchayat Raj & Rural Dev.',
  'Social & Tribal Welfare',
  'Industries, Commerce & Exports',
  'Forestry & Environment Board',
  'Mines, Geology & Quarrying',
  'Employment & Skill Training',
  'Information Technology & E-Gov',
  'Civil Supplies & Consumer Affairs',
  'Cooperative Audit & Accounts',
  'Registration & Stamps Dept.',
  'Labour, Factories & Boilers',
  'Fisheries & Coastal Dev.',
  'Animal Husbandry & Dairy',
  'Horticulture & Sericulture',
  'Women & Child Development',
  'Minorities Welfare Commission',
  'Backward Classes Welfare',
  'Housing & Town Planning',
  'Endowments & Heritage Admin.',
  'Youth Advancement & Sports',
  'Tourism & Culture Directorate',
  'Law, Courts & Prosecution',
  'Planning & Statistics Bureau',
  'Archives & Public Libraries',
  'Protocol & Secretariat Wing',
  'Disaster Response & Fire',
  'State Audit & Vigilance',
];

const SEED_CANDIDATES = [
  { id: 'CAND-001', name: 'Aarav Sharma', dob: '1997-02-14', phone: '9848011001', email: 'aarav.sharma@mail.in', prefs: ['DIST-01', 'DIST-02', 'DIST-03'], gf: false, scribe: false, waived: true },
  { id: 'CAND-002', name: 'Diya Nair', dob: '1998-06-22', phone: '9848011002', email: 'diya.nair@mail.in', prefs: ['DIST-01', 'DIST-04', 'DIST-05'], gf: true, scribe: true, waived: true },
  { id: 'CAND-003', name: 'Vivaan Reddy', dob: '1996-11-08', phone: '9848011003', email: 'vivaan.reddy@mail.in', prefs: ['DIST-02', 'DIST-01', 'DIST-06'], gf: false, scribe: false, waived: true },
  { id: 'CAND-004', name: 'Ananya Patel', dob: '1999-03-19', phone: '9848011004', email: 'ananya.patel@mail.in', prefs: ['DIST-03', 'DIST-01', 'DIST-05'], gf: false, scribe: false, waived: true },
  { id: 'CAND-005', name: 'Ishaan Verma', dob: '1995-09-27', phone: '9848011005', email: 'ishaan.verma@mail.in', prefs: ['DIST-04', 'DIST-02', 'DIST-01'], gf: false, scribe: false, waived: true },
  { id: 'CAND-006', name: 'Meera Krishnan', dob: '1998-12-03', phone: '9848011006', email: 'meera.krishnan@mail.in', prefs: ['DIST-05', 'DIST-03', 'DIST-01'], gf: true, scribe: false, waived: true },
  { id: 'CAND-007', name: 'Kabir Kulkarni', dob: '1997-07-15', phone: '9848011007', email: 'kabir.kulkarni@mail.in', prefs: ['DIST-06', 'DIST-02', 'DIST-03'], gf: false, scribe: false, waived: true },
  { id: 'CAND-008', name: 'Sneha Deshmukh', dob: '1999-01-29', phone: '9848011008', email: 'sneha.deshmukh@mail.in', prefs: ['DIST-07', 'DIST-01', 'DIST-04'], gf: false, scribe: false, waived: true },
  { id: 'CAND-009', name: 'Arjun Rao', dob: '1996-05-11', phone: '9848011009', email: 'arjun.rao@mail.in', prefs: ['DIST-08', 'DIST-02', 'DIST-05'], gf: false, scribe: false, waived: true },
  { id: 'CAND-010', name: 'Kavya Iyer', dob: '1998-08-24', phone: '9848011010', email: 'kavya.iyer@mail.in', prefs: ['DIST-01', 'DIST-03', 'DIST-07'], gf: false, scribe: false, waived: true },
];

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

  // Seed 450 centres across 30 realistic districts (15 centres per district) x 3 shifts
  const centres = [];
  const shifts = ['SHIFT-1', 'SHIFT-2', 'SHIFT-3'];
  for (let d = 1; d <= 30; d++) {
    const dist = `DIST-${String(d).padStart(2, '0')}`;
    const distName = DISTRICT_NAMES[d - 1] ?? dist;
    for (let c = 1; c <= 15; c++) {
      const idx = (d - 1) * 15 + c;
      const centreId = `CTR-${String(idx).padStart(3, '0')}`;
      const campus = CAMPUS_NAMES[(c - 1) % CAMPUS_NAMES.length];
      for (const shiftId of shifts) {
        centres.push({
          centreId,
          shiftId,
          centreName: `${campus}, ${distName}`,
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

  // Seed 40 real-named departments (3,200 posts total)
  const departments = [];
  for (let i = 1; i <= 40; i++) {
    const deptId = `DEPT-${String(i).padStart(2, '0')}`;
    departments.push({
      departmentId: deptId,
      departmentName: DEPARTMENT_TITLES[i - 1] ?? `State Department ${i}`,
      postsCount: 80,
      webhookUrl: `http://simulators:3010/sim/departments/${deptId}/webhook`,
    });
  }
  await fetch(`${BASE}/api/departments/seed`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ departments }),
  });

  // Seed initial realistic candidate records CAND-001..CAND-010
  for (const cand of SEED_CANDIDATES) {
    await fetch(`${BASE}/api/applications`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        candidateId: cand.id,
        name: cand.name,
        dob: cand.dob,
        phone: cand.phone,
        email: cand.email,
        districtPrefs: cand.prefs,
        needsGroundFloor: cand.gf,
        needsScribe: cand.scribe,
        feeWaived: cand.waived,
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

  console.log('Seeded 450 realistic centres (x3 shifts), 40 departments, and 10 initial candidates.');
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
