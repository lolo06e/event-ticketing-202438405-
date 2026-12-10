const express = require('express');
const QRCode = require('qrcode');
const { pool } = require('../db');
const { newToken, rateLimit } = require('../auth');
const { baseUrl, enqueueEmail } = require('../mail');
const { EMAIL_RE, cleanEmail, cleanText } = require('../validate');

const router = express.Router();

// Upcoming events from approved organizations.
router.get('/events', async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT e.id, e.title, e.description, e.location, e.starts_at, e.capacity,
           e.registration_deadline, a.name AS org_name,
           COUNT(t.id) FILTER (WHERE t.status <> 'cancelled')::int AS registered,
           (now() >= e.registration_deadline) AS closed
    FROM events e
    JOIN accounts a ON a.id = e.org_id AND a.status = 'approved'
    LEFT JOIN tickets t ON t.event_id = e.id
    WHERE e.starts_at > now() - interval '12 hours'
    GROUP BY e.id, a.name
    ORDER BY e.starts_at`);
  res.json(rows);
});

// Register: oversell-safe and deadline-checked.
router.post('/events/:id/register', async (req, res) => {
  const eventId = Number(req.params.id);
  const name = cleanText(req.body.name, 100);
  const email = cleanEmail(req.body.email);
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'A valid email is required' });

  const client = await pool.connect();
  let ticket;
  try {
    await client.query('BEGIN');
    // Lock the event row: concurrent registrations for one event queue up here,
    // so the capacity check below can never be raced. The deadline is compared
    // with the database clock, so every app container agrees on "now".
    const ev = await client.query(`
      SELECT e.id, e.title, e.location, e.starts_at, e.capacity, a.name AS org_name,
             (now() >= e.registration_deadline) AS closed
      FROM events e JOIN accounts a ON a.id = e.org_id AND a.status = 'approved'
      WHERE e.id = $1
      FOR UPDATE OF e`, [eventId]);
    if (!ev.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Event not found' });
    }
    const event = ev.rows[0];
    if (event.closed) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Registration for this event has closed' });
    }
    const taken = await client.query(
      `SELECT COUNT(*)::int AS n FROM tickets WHERE event_id = $1 AND status <> 'cancelled'`, [eventId]);
    if (taken.rows[0].n >= event.capacity) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Sorry, this event is full' });
    }
    const { rows } = await client.query(`
      INSERT INTO tickets (event_id, attendee_name, attendee_email, token)
      VALUES ($1, $2, $3, $4) RETURNING token, attendee_name, attendee_email`,
      [eventId, name, email, newToken(18)]);
    // The ticket email is queued in the SAME transaction: either both are saved or neither.
    await enqueueEmail('ticket', { tokens: [rows[0].token], base: baseUrl(req) }, client);
    await client.query('COMMIT');
    ticket = { ...event, ...rows[0] };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      return res.status(409).json({ error: 'This email already has a ticket for this event. Use “My tickets” to get it emailed again.' });
    }
    throw err;
  } finally {
    client.release();
  }

  res.status(201).json({ token: ticket.token, emailed_to: ticket.attendee_email });
});

// View one ticket and its QR code. The token itself is the secret.
router.get('/tickets/:token', async (req, res) => {
  const { rows } = await pool.query(`
    SELECT t.token, t.attendee_name, t.attendee_email, t.status, t.checked_in_at,
           e.id AS event_id, e.title, e.location, e.starts_at, a.name AS org_name
    FROM tickets t
    JOIN events e ON e.id = t.event_id
    JOIN accounts a ON a.id = e.org_id
    WHERE t.token = $1`, [req.params.token]);
  if (!rows.length) return res.status(404).json({ error: 'Ticket not found' });
  const qr = await QRCode.toDataURL(rows[0].token, { width: 320, margin: 1 });
  res.json({ ...rows[0], qr });
});

// Lost your ticket? We email every upcoming ticket for that address. The tickets
// are never shown on screen here, so typing someone else's email reveals nothing.
const resendLimit = rateLimit({ windowMs: 15 * 60_000, max: 5, key: req => 'resend:' + req.ip });
router.post('/tickets/resend', resendLimit, async (req, res) => {
  const email = cleanEmail(req.body.email);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
  const { rows } = await pool.query(`
    SELECT t.token, t.attendee_name, t.attendee_email, e.title, e.location, e.starts_at, a.name AS org_name
    FROM tickets t
    JOIN events e ON e.id = t.event_id
    JOIN accounts a ON a.id = e.org_id
    WHERE t.attendee_email = $1 AND t.status <> 'cancelled' AND e.starts_at > now() - interval '12 hours'
    ORDER BY e.starts_at`, [email]);
  if (rows.length) await enqueueEmail('ticket', { tokens: rows.map(r => r.token), base: baseUrl(req), resend: true });
  res.json({ message: 'If that email has upcoming tickets, we just sent them there. Check your inbox and spam folder.' });
});

module.exports = router;
