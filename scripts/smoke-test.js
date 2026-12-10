// End-to-end test of the main features, through the load balancer, against a running app.
//   npm test                                     (local, after docker compose up)
//   node scripts/smoke-test.js http://localhost:3000
// Set EXPECT_INSTANCES=3 to also require that 3 different containers answered.
// Creates its own test organization and events and cleans them up afterwards.
const BASE = process.argv[2] || 'http://localhost:3000';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-change-me';
const EXPECT_INSTANCES = Number(process.env.EXPECT_INSTANCES || 0);

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}${detail ? ' (' + detail + ')' : ''}`); }
}

async function call(path, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  return {
    status: res.status,
    data: await res.json().catch(() => ({})),
    cookie: setCookie && setCookie.split(';')[0],
    servedBy: res.headers.get('x-served-by'),
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const stamp = Date.now();
  const inOneDay = new Date(Date.now() + 864e5).toISOString();
  const inTwoDays = new Date(Date.now() + 2 * 864e5).toISOString();
  console.log(`Smoke test against ${BASE}\n`);

  console.log('Infrastructure');
  const health = await call('/healthz');
  check('health check reports ok', health.status === 200 && health.data.status === 'ok');
  const seen = new Set();
  for (let i = 0; i < 30; i++) seen.add((await call('/api/instance')).data.id);
  check(`load balancer spreads requests (${seen.size} container${seen.size === 1 ? '' : 's'} answered)`,
    EXPECT_INSTANCES ? seen.size >= EXPECT_INSTANCES : seen.size >= 1, `expected ${EXPECT_INSTANCES}`);

  console.log('\nAccounts');
  const orgEmail = `smoke-${stamp}@test.local`;
  const reg = await call('/api/auth/org/register', { method: 'POST', body: { name: `Smoke test ${stamp}`, email: orgEmail, password: 'smoke-pass-1' } });
  check('organization can register', reg.status === 201);
  const pending = await call('/api/auth/login', { method: 'POST', body: { email: orgEmail, password: 'smoke-pass-1' } });
  check('pending organization cannot log in yet', pending.status === 403);
  const admin = await call('/api/auth/login', { method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, role: 'admin' } });
  check('admin can log in', admin.status === 200);
  const org = (await call('/api/admin/orgs', { cookie: admin.cookie })).data.find(o => o.email === orgEmail);
  const approve = await call(`/api/admin/orgs/${org.id}/status`, { method: 'POST', cookie: admin.cookie, body: { status: 'approved' } });
  check('admin can approve the organization', approve.status === 200);
  const login = await call('/api/auth/login', { method: 'POST', body: { email: orgEmail, password: 'smoke-pass-1' } });
  check('approved organization can log in', login.status === 200);
  const wrong = await call('/api/auth/login', { method: 'POST', body: { email: orgEmail, password: 'wrong-password' } });
  check('wrong password is rejected', wrong.status === 401);
  const anon = await call('/api/org/events');
  check('organizer pages need a login', anon.status === 401);
  const notAdmin = await call('/api/admin/orgs', { cookie: login.cookie });
  check('an organization cannot use admin pages', notAdmin.status === 403);

  // A session made by one container must work on all of them (sessions live in Postgres).
  const sessionOn = new Set();
  let sessionOk = true;
  for (let i = 0; i < 9; i++) {
    const r = await call('/api/auth/me', { cookie: login.cookie });
    sessionOn.add(r.servedBy);
    if (!r.data.account) sessionOk = false;
  }
  check(`login works on every container (${sessionOn.size} checked)`, sessionOk);

  console.log('\nEvents and tickets');
  const ev = await call('/api/org/events', {
    method: 'POST', cookie: login.cookie,
    body: { title: `Smoke event ${stamp}`, starts_at: inTwoDays, registration_deadline: inOneDay, capacity: 2 },
  });
  check('organization can create an event', ev.status === 201);
  const badDeadline = await call('/api/org/events', {
    method: 'POST', cookie: login.cookie,
    body: { title: 'Bad', starts_at: inOneDay, registration_deadline: inTwoDays, capacity: 2 },
  });
  check('deadline after the event start is rejected', badDeadline.status === 400);
  const listed = (await call('/api/events')).data.some(e => e.id === ev.data.id);
  check('event appears on the public list', listed);

  const a = await call(`/api/events/${ev.data.id}/register`, { method: 'POST', body: { name: 'Student A', email: `a-${stamp}@test.local` } });
  check('student can register', a.status === 201 && a.data.token);
  const dup = await call(`/api/events/${ev.data.id}/register`, { method: 'POST', body: { name: 'Student A', email: `A-${stamp}@test.local` } });
  check('same email cannot register twice', dup.status === 409);
  await call(`/api/events/${ev.data.id}/register`, { method: 'POST', body: { name: 'Student B', email: `b-${stamp}@test.local` } });
  const full = await call(`/api/events/${ev.data.id}/register`, { method: 'POST', body: { name: 'Student C', email: `c-${stamp}@test.local` } });
  check('registration stops at capacity', full.status === 409);
  const ticket = await call(`/api/tickets/${a.data.token}`);
  check('ticket page has a QR code', ticket.status === 200 && String(ticket.data.qr).startsWith('data:image/png'));

  console.log('\nDoor check-in');
  const scan = body => call('/api/org/checkin', { method: 'POST', cookie: login.cookie, body });
  check('valid ticket is admitted', (await scan({ token: a.data.token, event_id: ev.data.id })).data.result === 'ok');
  check('same ticket is refused the second time', (await scan({ token: a.data.token, event_id: ev.data.id })).data.result === 'already_used');
  check('made-up ticket is refused', (await scan({ token: 'not-a-ticket', event_id: ev.data.id })).data.result === 'invalid');
  const stats = (await call(`/api/org/events/${ev.data.id}/stats`, { cookie: login.cookie })).data;
  check('dashboard counts are right (2 registered, 1 in)', stats.registered === 2 && stats.checked_in === 1);

  console.log('\nDeadline');
  const ev2 = await call('/api/org/events', {
    method: 'POST', cookie: login.cookie,
    body: { title: `Smoke deadline ${stamp}`, starts_at: inTwoDays, registration_deadline: inOneDay, capacity: 50 },
  });
  await call(`/api/org/events/${ev2.data.id}/close`, { method: 'POST', cookie: login.cookie });
  const late = await call(`/api/events/${ev2.data.id}/register`, { method: 'POST', body: { name: 'Late', email: `late-${stamp}@test.local` } });
  check('registration is refused after it closes', late.status === 409);

  console.log('\nEmail queue');
  let sys;
  for (let i = 0; i < 15; i++) {
    sys = (await call('/api/admin/system', { cookie: admin.cookie })).data;
    if (!sys.outbox.pending && !sys.outbox.sending) break;
    await sleep(1000);
  }
  check('queued emails were all sent', (sys.outbox.sent || 0) > 0 && !sys.outbox.pending && !sys.outbox.sending,
    JSON.stringify(sys.outbox));
  check('system page sees the running containers', sys.instances.filter(i => i.alive).length >= Math.max(1, EXPECT_INSTANCES));

  // Clean up the test data.
  await call(`/api/org/events/${ev.data.id}`, { method: 'DELETE', cookie: login.cookie });
  await call(`/api/org/events/${ev2.data.id}`, { method: 'DELETE', cookie: login.cookie });
  await call(`/api/admin/orgs/${org.id}/status`, { method: 'POST', cookie: admin.cookie, body: { status: 'suspended' } });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('Smoke test crashed:', err.message); process.exit(1); });
