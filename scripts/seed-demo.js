// Fills the app with realistic demo data through the real API (as an organizer and
// students would): one organization, 4 events, registrations and some check-ins.
// Safe to run more than once: events that already exist are skipped.
//
// With the app running (docker compose up), from the project folder:
//   docker compose exec -T app node - http://nginx < scripts/seed-demo.js
const BASE = process.argv[2] || 'http://localhost:3000';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@example.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin-change-me';
const ORG = { name: 'Mongolian Students Union', email: 'msu@demo.example', password: 'msu-demo-2026' };

async function call(path, { method = 'GET', body, cookie } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, data: await res.json().catch(() => ({})), cookie: setCookie && setCookie.split(';')[0] };
}

// A date N days from now at a given Korea time (UTC+9).
function kst(days, hour, minute = 0) {
  const d = new Date(Date.now() + days * 864e5);
  const ymd = new Date(d.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  return new Date(`${ymd}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+09:00`).toISOString();
}

const STUDENTS = [
  'Bat-Erdene Ganbold', 'Saruul Tsend', 'Temuulen Bold', 'Anujin Erdene', 'Enkhjin Batbayar',
  'Munkhbat Dorj', 'Nomin Altangerel', 'Dulguun Purev', 'Khulan Ochir', 'Tuguldur Sukh',
  'Oyunaa Baatar', 'Ganzorig Naran', 'Kim Minji', 'Park Jisoo', 'Lee Dohyun',
];
const emailOf = name => name.toLowerCase().replace(/[^a-z]+/g, '.') + '@student.example';

const EVENTS = [
  {
    title: 'MSU Student Day 2026',
    description: 'Games, Mongolian food, music and performances. Open to all students.',
    location: 'Main Hall, Student Center', starts: kst(8, 13), deadline: kst(7, 23, 59),
    capacity: 120, students: 9, checkIn: 3,
  },
  {
    title: 'Cloud Computing Study Session',
    description: 'Docker, load balancing and Azure, hands-on. Bring your laptop.',
    location: 'Engineering Building, Room 302', starts: kst(5, 18), deadline: kst(4, 18),
    capacity: 6, students: 6, checkIn: 2,                       // full
  },
  {
    title: 'MSU CUP 2026: Futsal Tournament',
    description: 'Teams of 5, register individually and we will form teams.',
    location: 'University Gymnasium', starts: kst(16, 10), deadline: kst(13, 23, 59),
    capacity: 40, students: 7, checkIn: 0,
  },
  {
    title: 'Korean Language Exchange Night',
    description: 'Practice Korean and Mongolian with native speakers. Snacks provided.',
    location: 'Global Lounge, 2F', starts: kst(11, 19), deadline: kst(10, 12),
    capacity: 25, students: 5, checkIn: 0, closeEarly: true,     // registration closed
  },
];

(async () => {
  console.log(`Seeding demo data at ${BASE}\n`);

  // 1. The organization: register it (if new), approve it as admin, log in.
  await call('/api/auth/org/register', { method: 'POST', body: ORG });
  const admin = await call('/api/auth/login', { method: 'POST', body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, role: 'admin' } });
  if (admin.status !== 200) throw new Error('Admin login failed: ' + admin.data.error);
  const org = (await call('/api/admin/orgs', { cookie: admin.cookie })).data.find(o => o.email === ORG.email);
  if (org.status !== 'approved') {
    await call(`/api/admin/orgs/${org.id}/status`, { method: 'POST', cookie: admin.cookie, body: { status: 'approved' } });
  }
  const login = await call('/api/auth/login', { method: 'POST', body: { email: ORG.email, password: ORG.password } });
  if (login.status !== 200) throw new Error('Organization login failed: ' + login.data.error);
  console.log(`Organization: ${ORG.name} (approved)`);

  const existing = new Set((await call('/api/org/events', { cookie: login.cookie })).data.map(e => e.title));
  let offset = 0;

  // 2. Events, registrations and check-ins.
  for (const e of EVENTS) {
    if (existing.has(e.title)) { console.log(`  skip (already exists): ${e.title}`); continue; }
    const ev = await call('/api/org/events', {
      method: 'POST', cookie: login.cookie,
      body: { title: e.title, description: e.description, location: e.location,
              starts_at: e.starts, registration_deadline: e.deadline, capacity: e.capacity },
    });
    if (ev.status !== 201) throw new Error(`Could not create ${e.title}: ${ev.data.error}`);

    const tokens = [];
    for (let i = 0; i < e.students; i++) {
      const name = STUDENTS[(offset + i) % STUDENTS.length];
      const r = await call(`/api/events/${ev.data.id}/register`, { method: 'POST', body: { name, email: emailOf(name) } });
      if (r.status === 201) tokens.push(r.data.token);
    }
    offset += e.students;
    for (const token of tokens.slice(0, e.checkIn)) {
      await call('/api/org/checkin', { method: 'POST', cookie: login.cookie, body: { token, event_id: ev.data.id } });
    }
    if (e.closeEarly) await call(`/api/org/events/${ev.data.id}/close`, { method: 'POST', cookie: login.cookie });

    const note = e.closeEarly ? ', registration closed' : tokens.length >= e.capacity ? ', FULL' : '';
    console.log(`  created: ${e.title}  (${tokens.length}/${e.capacity} registered, ${Math.min(e.checkIn, tokens.length)} checked in${note})`);
  }

  console.log(`\nDone. Log in as the organizer to see them:\n  ${ORG.email} / ${ORG.password}`);
})().catch(err => { console.error('Seeding failed:', err.message); process.exit(1); });
