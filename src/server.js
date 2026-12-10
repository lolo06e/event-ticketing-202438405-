const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { pool, migrate } = require('./db');
const { loadSession, bootstrapAdmin } = require('./auth');
const { INSTANCE_ID, startHeartbeat, stopHeartbeat, servedBy } = require('./instance');
const { startEmailWorker, stopEmailWorker } = require('./mail');

const app = express();
app.set('trust proxy', 1); // behind nginx (or Azure's ingress): req.ip and req.secure come from it
app.use(express.json({ limit: '20kb' }));
app.use(cookieParser());
app.use(servedBy);

// Health check: Docker and the load balancer use it to decide whether this container
// should get traffic. It fails if the database is unreachable or we are shutting down.
let shuttingDown = false;
app.get('/healthz', async (_req, res) => {
  if (shuttingDown) return res.status(503).json({ status: 'shutting_down', instance: INSTANCE_ID });
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', instance: INSTANCE_ID });
  } catch {
    res.status(503).json({ status: 'db_unavailable', instance: INSTANCE_ID });
  }
});

// Which container answered. The page footer shows it, so refreshing shows load balancing.
app.get('/api/instance', (_req, res) => res.json({ id: INSTANCE_ID }));

app.use('/api', loadSession);
app.use('/api', require('./routes/public'));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/org', require('./routes/org'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));

app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

// Express 5 forwards async errors here.
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

const PORT = Number(process.env.PORT || 3000);
let server;

(async () => {
  try {
    await migrate();
    await bootstrapAdmin();
    await startHeartbeat();
  } catch (err) {
    console.error('Startup failed:', err.message);
    process.exit(1);
  }
  startEmailWorker();
  // Clear out expired sessions, reset links, old rate-limit hits and old sent emails hourly.
  setInterval(() => {
    pool.query(`DELETE FROM sessions WHERE expires_at < now()`).catch(() => {});
    pool.query(`DELETE FROM password_resets WHERE expires_at < now() - interval '1 day'`).catch(() => {});
    pool.query(`DELETE FROM rate_hits WHERE at < now() - interval '1 day'`).catch(() => {});
    pool.query(`DELETE FROM email_outbox WHERE status = 'sent' AND sent_at < now() - interval '30 days'`).catch(() => {});
  }, 3600_000).unref();
  server = app.listen(PORT, () => console.log(`[${INSTANCE_ID}] Event Ticketing running on http://localhost:${PORT}`));
})();

// Graceful shutdown: Docker sends SIGTERM on "docker compose down" or when scaling down.
// Stop taking new work, let in-flight requests finish, then close the database pool.
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[${INSTANCE_ID}] ${signal} received, shutting down gracefully`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  stopEmailWorker();
  await stopHeartbeat();
  if (server) {
    await new Promise(resolve => {
      server.close(resolve);
      server.closeIdleConnections(); // nginx keeps idle connections open; let them go now
    });
  }
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
