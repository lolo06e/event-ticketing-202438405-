const express = require('express');
const { pool } = require('../db');
const { requireRole } = require('../auth');
const { cleanText, parseDate } = require('../validate');

const router = express.Router();
router.use(requireRole('org'));

// Every query below is scoped to the logged-in organization's own events.
async function ownEvent(req, res) {
  const { rows } = await pool.query(
    `SELECT *, (now() >= registration_deadline) AS closed FROM events WHERE id = $1 AND org_id = $2`,
    [Number(req.params.id), req.account.id]);
  if (!rows.length) res.status(404).json({ error: 'Event not found' });
  return rows[0];
}

router.get('/events', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT e.*, (now() >= e.registration_deadline) AS closed, (e.starts_at < now() - interval '12 hours') AS past,
           COUNT(t.id) FILTER (WHERE t.status <> 'cancelled')::int AS registered,
           COUNT(t.id) FILTER (WHERE t.status = 'checked_in')::int AS checked_in
    FROM events e LEFT JOIN tickets t ON t.event_id = e.id
    WHERE e.org_id = $1
    GROUP BY e.id
    ORDER BY (e.starts_at < now() - interval '12 hours'), e.starts_at -- soonest first, finished last
    `, [req.account.id]);
  res.json(rows);
});

router.post('/events', async (req, res) => {
  const title = cleanText(req.body.title, 120);
  const description = cleanText(req.body.description, 1000);
  const location = cleanText(req.body.location, 120);
  const startsAt = parseDate(req.body.starts_at);
  const deadline = parseDate(req.body.registration_deadline);
  const capacity = Number(req.body.capacity);

  if (!title) return res.status(400).json({ error: 'Title is required' });
  if (!startsAt) return res.status(400).json({ error: 'Start time is required' });
  if (!deadline) return res.status(400).json({ error: 'Registration deadline is required' });
  if (deadline > startsAt) return res.status(400).json({ error: 'The registration deadline must be before the event starts' });
  if (deadline <= new Date()) return res.status(400).json({ error: 'The registration deadline must be in the future' });
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100000) {
    return res.status(400).json({ error: 'Capacity must be a whole number of at least 1' });
  }

  const { rows } = await pool.query(`
    INSERT INTO events (org_id, title, description, location, starts_at, registration_deadline, capacity)
    VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [req.account.id, title, description, location, startsAt, deadline, capacity]);
  res.status(201).json(rows[0]);
});

// Close registration right now, before the deadline.
router.post('/events/:id/close', async (req, res) => {
  const ev = await ownEvent(req, res);
  if (!ev) return;
  await pool.query('UPDATE events SET registration_deadline = now() WHERE id = $1 AND registration_deadline > now()', [ev.id]);
  res.json({ ok: true });
});

router.delete('/events/:id', async (req, res) => {
  const ev = await ownEvent(req, res);
  if (!ev) return;
  await pool.query('DELETE FROM events WHERE id = $1', [ev.id]);
  res.json({ ok: true });
});

router.get('/events/:id/stats', async (req, res) => {
  const ev = await ownEvent(req, res);
  if (!ev) return;
  const [counts, scans, attendees] = await Promise.all([
    pool.query(`SELECT
        COUNT(*) FILTER (WHERE status <> 'cancelled')::int AS registered,
        COUNT(*) FILTER (WHERE status = 'checked_in')::int AS checked_in
      FROM tickets WHERE event_id = $1`, [ev.id]),
    pool.query('SELECT result, COUNT(*)::int AS n FROM scan_log WHERE event_id = $1 GROUP BY result', [ev.id]),
    pool.query(`SELECT attendee_name, attendee_email, status, created_at, checked_in_at
      FROM tickets WHERE event_id = $1
      ORDER BY checked_in_at DESC NULLS LAST, created_at DESC LIMIT 1000`, [ev.id]),
  ]);
  res.json({
    event: ev,
    ...counts.rows[0],
    scans: Object.fromEntries(scans.rows.map(r => [r.result, r.n])),
    attendees: attendees.rows,
  });
});

// Check in: one atomic UPDATE, so two scanners can't both admit the same ticket.
router.post('/checkin', async (req, res) => {
  const token = String(req.body.token || '').trim();
  const eventId = Number(req.body.event_id);
  const own = await pool.query('SELECT id FROM events WHERE id = $1 AND org_id = $2', [eventId, req.account.id]);
  if (!own.rowCount) return res.status(404).json({ error: 'Choose one of your events first' });

  const upd = await pool.query(`
    UPDATE tickets SET status = 'checked_in', checked_in_at = now()
    WHERE token = $1 AND event_id = $2 AND status = 'issued'
    RETURNING id, attendee_name, checked_in_at`, [token, eventId]);

  let result;
  let ticket = null;
  if (upd.rowCount) {
    result = 'ok';
    ticket = upd.rows[0];
  } else {
    const t = await pool.query('SELECT id, event_id, status, attendee_name, checked_in_at FROM tickets WHERE token = $1', [token]);
    if (!t.rowCount) result = 'invalid';
    else {
      ticket = t.rows[0];
      if (ticket.event_id !== eventId) result = 'wrong_event';
      else if (ticket.status === 'checked_in') result = 'already_used';
      else result = 'cancelled';
    }
  }
  await pool.query('INSERT INTO scan_log (event_id, ticket_id, result, scanned_by) VALUES ($1, $2, $3, $4)',
    [eventId, ticket ? ticket.id : null, result, req.account.id]);

  // Don't reveal who holds a ticket for a different event.
  const show = ticket && result !== 'wrong_event';
  res.json({
    result,
    attendee_name: show ? ticket.attendee_name : null,
    checked_in_at: show ? ticket.checked_in_at : null,
  });
});

module.exports = router;
