// Load test: fires many registrations at once at a small event and checks that
// exactly `capacity` succeed. Run while the app is up:
//   npm run test:oversell                       (local)
//   node scripts/oversell-test.js https://your-app.azurecontainerapps.io 20 200
// It logs in as the admin (ADMIN_EMAIL / ADMIN_PASSWORD), creates and approves a
// throwaway test organization, and creates a test event under it.
const BASE = process.argv[2] || 'http://localhost:3000';
const CAPACITY = Number(process.argv[3] || 20);
const REQUESTS = Number(process.argv[4] || 200);
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-change-me';

async function call(path, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, data: await res.json().catch(() => ({})), cookie: setCookie && setCookie.split(';')[0] };
}

(async () => {
  const stamp = Date.now();
  const admin = await call('/api/auth/login', { method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, role: 'admin' } });
  if (admin.status !== 200) throw new Error('Admin login failed: ' + admin.data.error);

  const orgEmail = `loadtest-${stamp}@test.local`;
  await call('/api/auth/org/register', { method: 'POST', body: { name: `Load test ${stamp}`, email: orgEmail, password: 'loadtest-pass' } });
  const org = (await call('/api/admin/orgs', { cookie: admin.cookie })).data.find(o => o.email === orgEmail);
  await call(`/api/admin/orgs/${org.id}/status`, { method: 'POST', cookie: admin.cookie, body: { status: 'approved' } });
  const orgLogin = await call('/api/auth/login', { method: 'POST', body: { email: orgEmail, password: 'loadtest-pass' } });

  const inOneDay = new Date(Date.now() + 864e5).toISOString();
  const ev = (await call('/api/org/events', {
    method: 'POST', cookie: orgLogin.cookie,
    body: { title: `Oversell test ${stamp}`, starts_at: inOneDay, registration_deadline: inOneDay, capacity: CAPACITY },
  })).data;

  const t0 = Date.now();
  const codes = await Promise.all(Array.from({ length: REQUESTS }, (_, i) =>
    call(`/api/events/${ev.id}/register`, { method: 'POST', body: { name: `Student ${i}`, email: `student${i}-${stamp}@test.local` } })
      .then(r => r.status)));
  const ms = Date.now() - t0;

  const ok = codes.filter(c => c === 201).length;
  const full = codes.filter(c => c === 409).length;
  const other = REQUESTS - ok - full;
  console.log(`${REQUESTS} simultaneous requests in ${ms} ms`);
  console.log(`  tickets issued: ${ok} (capacity ${CAPACITY})`);
  console.log(`  event full:     ${full}`);
  console.log(`  errors:         ${other}`);

  // Clean up: deleting the test event removes its tickets too.
  await call(`/api/org/events/${ev.id}`, { method: 'DELETE', cookie: orgLogin.cookie });
  await call(`/api/admin/orgs/${org.id}/status`, { method: 'POST', cookie: admin.cookie, body: { status: 'suspended' } });

  const pass = ok === CAPACITY && other === 0;
  console.log(pass ? 'PASS: no overselling' : 'FAIL');
  process.exit(pass ? 0 : 1);
})().catch(err => { console.error(err.message); process.exit(1); });
