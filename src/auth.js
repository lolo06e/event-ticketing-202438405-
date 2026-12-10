const crypto = require('crypto');
const { promisify } = require('util');
const { pool } = require('./db');

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'sid';
const SESSION_DAYS = 7;

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const newToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

// ---------- Passwords (scrypt, built into Node, salted per user) ----------

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

async function verifyPassword(password, stored) {
  const [alg, saltHex, keyHex] = String(stored).split('$');
  if (alg !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = await scrypt(String(password), Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(keyHex, 'hex');
  return expected.length === key.length && crypto.timingSafeEqual(key, expected);
}

// Used when an email doesn't exist, so a wrong email takes as long as a wrong password.
const DUMMY_HASH = hashPassword('not-a-real-password');

// ---------- Sessions (stored in Postgres, cookie holds a random token) ----------

async function createSession(req, res, accountId) {
  const token = newToken();
  await pool.query(
    `INSERT INTO sessions (token_hash, account_id, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [sha256(token), accountId, SESSION_DAYS]);
  res.cookie(COOKIE, token, {
    httpOnly: true,           // not readable by page JavaScript
    sameSite: 'lax',          // not sent on cross-site form posts
    secure: req.secure,       // HTTPS-only when served over HTTPS (Azure)
    maxAge: SESSION_DAYS * 864e5,
    path: '/',
  });
}

async function destroySession(req, res) {
  const token = req.cookies?.[COOKIE];
  if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  res.clearCookie(COOKIE, { path: '/' });
}

// Attaches req.account for every API request that has a valid session.
async function loadSession(req, _res, next) {
  const token = req.cookies?.[COOKIE];
  if (token) {
    const { rows } = await pool.query(`
      SELECT a.id, a.role, a.name, a.email, a.status
      FROM sessions s JOIN accounts a ON a.id = s.account_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha256(token)]);
    // A suspended org is logged out immediately, even mid-session.
    if (rows.length && rows[0].status === 'approved') {
      req.account = rows[0];
      req.sessionHash = sha256(token);
    }
  }
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.account) return res.status(401).json({ error: 'Please log in' });
    if (req.account.role !== role) return res.status(403).json({ error: 'You do not have access to this' });
    next();
  };
}

// ---------- Rate limiter shared by every container ----------
// Attempts are counted in Postgres, not in one container's memory, so behind the
// load balancer 3 containers still allow 10 login attempts in total, not 30.
function rateLimit({ windowMs, max, key }) {
  return async (req, res, next) => {
    req.rateKey = key(req); // lets a route clear the count, e.g. after a successful login
    // The INSERT and the COUNT run in one statement; the count sees only earlier attempts.
    const { rows } = await pool.query(`
      WITH hit AS (INSERT INTO rate_hits (key) VALUES ($1))
      SELECT COUNT(*)::int AS n FROM rate_hits
      WHERE key = $1 AND at > now() - make_interval(secs => $2)`,
      [req.rateKey, windowMs / 1000]);
    if (rows[0].n >= max) {
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    next();
  };
}

// ---------- First admin account from environment variables ----------
async function bootstrapAdmin() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return;
  // Every replica runs this at startup at the same moment. ON CONFLICT makes it safe:
  // exactly one container creates the admin, the others see it exists and do nothing.
  // An existing account's password is never overwritten.
  const { rowCount } = await pool.query(
    `INSERT INTO accounts (role, name, email, password_hash, status) VALUES ('admin', $1, $2, $3, 'approved')
     ON CONFLICT (email) DO NOTHING`,
    [process.env.ADMIN_NAME || 'Admin', email, await hashPassword(password)]);
  if (rowCount) console.log(`Created admin account ${email}`);
}

module.exports = {
  sha256, newToken, hashPassword, verifyPassword, DUMMY_HASH,
  createSession, destroySession, loadSession, requireRole, rateLimit, bootstrapAdmin,
};
