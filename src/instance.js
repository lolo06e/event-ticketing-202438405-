const os = require('os');
const { pool } = require('./db');

// A unique name for this copy of the app:
//   Docker Compose: the hostname is the container's short ID, different for every replica.
//   Azure Container Apps: every replica's hostname is the same ("adc-sandbox"), but Azure sets
//   CONTAINER_APP_REPLICA_NAME (e.g. "event-ticketing--0000004-6b9f7c8d4-x2kqp"). The app's own
//   name is cut off the front so it reads "0000004-6b9f7c8d4-x2kqp" (revision number + replica).
//   If Azure doesn't provide that name, each copy picks a random ID when it starts instead.
const INSTANCE_ID = process.env.INSTANCE_ID
  || (process.env.CONTAINER_APP_REPLICA_NAME || '').replace(/^.*?--/, '')
  || (os.hostname() === 'adc-sandbox' || process.env.CONTAINER_APP_NAME
        ? 'replica-' + require('crypto').randomBytes(3).toString('hex')
        : os.hostname());
const HEARTBEAT_MS = 5000;

let timer;

async function beat(first = false) {
  await pool.query(`
    INSERT INTO instances (id, started_at, last_seen) VALUES ($1, now(), now())
    ON CONFLICT (id) DO UPDATE SET last_seen = now()
      ${first ? ', started_at = now()' : ''}`, [INSTANCE_ID]);
}

async function startHeartbeat() {
  await beat(true);
  timer = setInterval(() => beat().catch(err => console.error('Heartbeat failed:', err.message)), HEARTBEAT_MS);
  timer.unref();
}

// Called on a clean shutdown so the System page drops this container right away.
// After a crash the row simply stops updating and ages out.
async function stopHeartbeat() {
  clearInterval(timer);
  await pool.query('DELETE FROM instances WHERE id = $1', [INSTANCE_ID]).catch(() => {});
}

// Every response says which container produced it (visible in browser dev tools).
function servedBy(_req, res, next) {
  res.set('X-Served-By', INSTANCE_ID);
  next();
}

module.exports = { INSTANCE_ID, HEARTBEAT_MS, startHeartbeat, stopHeartbeat, servedBy };
