const express = require('express');
const { pool } = require('../db');
const { requireRole } = require('../auth');
const { baseUrl, enqueueEmail } = require('../mail');
const { INSTANCE_ID, HEARTBEAT_MS } = require('../instance');

const router = express.Router();
router.use(requireRole('admin'));

// Off unless CHAOS_ENABLED=true. On in docker-compose.yml for the demo; off in production.
const CHAOS_ENABLED = process.env.CHAOS_ENABLED === 'true';

router.get('/orgs', async (_req, res) => {
  const { rows } = await pool.query(`
    SELECT a.id, a.name, a.email, a.status, a.created_at, a.reviewed_at,
           r.name AS reviewed_by_name, COUNT(e.id)::int AS events
    FROM accounts a
    LEFT JOIN accounts r ON r.id = a.reviewed_by
    LEFT JOIN events e ON e.org_id = a.id
    WHERE a.role = 'org'
    GROUP BY a.id, r.name
    ORDER BY a.created_at DESC`);
  res.json(rows);
});

// approve / deny a request, suspend an approved org, or reinstate a suspended one.
router.post('/orgs/:id/status', async (req, res) => {
  const status = req.body.status;
  if (!['approved', 'denied', 'suspended'].includes(status)) return res.status(400).json({ error: 'Unknown status' });

  const { rows } = await pool.query(`
    UPDATE accounts SET status = $1, reviewed_at = now(), reviewed_by = $2
    WHERE id = $3 AND role = 'org' RETURNING id, name, email, status`,
    [status, req.account.id, Number(req.params.id)]);
  if (!rows.length) return res.status(404).json({ error: 'Organization not found' });

  if (status !== 'approved') await pool.query('DELETE FROM sessions WHERE account_id = $1', [rows[0].id]);
  await enqueueEmail('org_decision', { org: { name: rows[0].name, email: rows[0].email }, status, base: baseUrl(req) });
  res.json(rows[0]);
});

// ---------- Monitoring ----------

// Live view of the system: which containers are alive, the email queue, and totals.
router.get('/system', async (_req, res) => {
  const t0 = Date.now();
  const [instances, outbox, failures, totals] = await Promise.all([
    pool.query(`
      SELECT id, started_at, last_seen,
             EXTRACT(EPOCH FROM now() - started_at)::int AS uptime_s,
             EXTRACT(EPOCH FROM now() - last_seen)::int AS seen_s_ago
      FROM instances
      WHERE last_seen > now() - interval '10 minutes'
      ORDER BY id`),
    pool.query(`SELECT status, COUNT(*)::int AS n FROM email_outbox GROUP BY status`),
    pool.query(`SELECT id, kind, attempts, last_error, created_at FROM email_outbox
                WHERE status = 'failed' OR (status = 'pending' AND attempts > 0)
                ORDER BY id DESC LIMIT 5`),
    pool.query(`SELECT
        (SELECT COUNT(*) FROM accounts WHERE role = 'org' AND status = 'approved')::int AS orgs,
        (SELECT COUNT(*) FROM events)::int AS events,
        (SELECT COUNT(*) FROM tickets)::int AS tickets,
        (SELECT COUNT(*) FROM tickets WHERE status = 'checked_in')::int AS checked_in,
        (SELECT COUNT(*) FROM sessions WHERE expires_at > now())::int AS sessions,
        (SELECT pg_database_size(current_database()))::bigint AS db_bytes`),
  ]);
  // A container that missed 3 heartbeats in a row counts as down.
  const aliveWithin = Math.round((HEARTBEAT_MS * 3) / 1000);
  res.json({
    served_by: INSTANCE_ID,
    chaos_enabled: CHAOS_ENABLED,
    db: { ok: true, query_ms: Date.now() - t0, size_bytes: Number(totals.rows[0].db_bytes) },
    alive_within_s: aliveWithin,
    instances: instances.rows.map(r => ({ ...r, alive: r.seen_s_ago <= aliveWithin })),
    outbox: Object.fromEntries(outbox.rows.map(r => [r.status, r.n])),
    email_problems: failures.rows,
    totals: totals.rows[0],
    memory_mb: Math.round(process.memoryUsage().rss / 1048576),
  });
});

// ---------- Failure demo ----------

// Crashes the container that handles this request, exactly like a real bug would.
// Docker's restart policy brings it back, and nginx sends traffic to the others meanwhile.
router.post('/chaos/crash', (_req, res) => {
  if (!CHAOS_ENABLED) return res.status(403).json({ error: 'Crash simulation is turned off (CHAOS_ENABLED is not true)' });
  console.error(`[${INSTANCE_ID}] Simulated crash requested by an admin. Exiting with code 1.`);
  res.json({ crashed: INSTANCE_ID });
  setTimeout(() => process.exit(1), 200);
});

module.exports = router;
