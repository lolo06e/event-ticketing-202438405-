const express = require('express');
const { pool } = require('../db');
const {
  sha256, newToken, hashPassword, verifyPassword, DUMMY_HASH,
  createSession, destroySession, rateLimit,
} = require('../auth');
const { baseUrl, enqueueEmail } = require('../mail');
const { EMAIL_RE, cleanEmail, cleanText, passwordProblem } = require('../validate');

const router = express.Router();

const loginLimit = rateLimit({ windowMs: 15 * 60_000, max: 10, key: req => `login:${req.ip}:${cleanEmail(req.body.email)}` });
const signupLimit = rateLimit({ windowMs: 60 * 60_000, max: 5, key: req => 'signup:' + req.ip });
const forgotLimit = rateLimit({ windowMs: 15 * 60_000, max: 5, key: req => 'forgot:' + req.ip });

// Who is logged in on this browser (or null).
router.get('/me', (req, res) => {
  const a = req.account;
  res.json({ account: a ? { id: a.id, role: a.role, name: a.name, email: a.email } : null });
});

// An organization asks to join. It can't log in until an admin approves it.
router.post('/org/register', signupLimit, async (req, res) => {
  const name = cleanText(req.body.name, 100);
  const email = cleanEmail(req.body.email);
  const problem = passwordProblem(req.body.password);
  if (!name) return res.status(400).json({ error: 'Organization name is required' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'A valid email is required' });
  if (problem) return res.status(400).json({ error: problem });

  try {
    await pool.query(
      `INSERT INTO accounts (role, name, email, password_hash) VALUES ('org', $1, $2, $3)`,
      [name, email, await hashPassword(req.body.password)]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'An account with this email already exists' });
    throw err;
  }

  const admins = await pool.query(`SELECT email FROM accounts WHERE role = 'admin' AND status = 'approved'`);
  if (admins.rowCount) {
    await enqueueEmail('new_org', { to: admins.rows.map(r => r.email), org: { name, email }, base: baseUrl(req) });
  }
  res.status(201).json({ message: 'Request sent. An admin will review it and you will get an email when it is approved.' });
});

router.post('/login', loginLimit, async (req, res) => {
  const email = cleanEmail(req.body.email);
  const role = req.body.role === 'admin' ? 'admin' : 'org';
  const { rows } = await pool.query('SELECT * FROM accounts WHERE email = $1 AND role = $2', [email, role]);
  const acct = rows[0];
  const ok = await verifyPassword(req.body.password || '', acct ? acct.password_hash : await DUMMY_HASH);
  if (!acct || !ok) return res.status(401).json({ error: 'Wrong email or password' });

  // Status is only revealed to someone who knows the password.
  const blocked = {
    pending: 'Your organization is waiting for admin approval. You will get an email once it is approved.',
    denied: 'Your organization request was not approved.',
    suspended: 'This account has been suspended. Contact the admins.',
  }[acct.status];
  if (blocked) return res.status(403).json({ error: blocked });

  // Correct password: forget the earlier attempts, so the limit only counts failures in a row.
  await pool.query('DELETE FROM rate_hits WHERE key = $1', [req.rateKey]);
  await createSession(req, res, acct.id);
  res.json({ account: { id: acct.id, role: acct.role, name: acct.name, email: acct.email } });
});

router.post('/logout', async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
});

// Forgot password: email a one-time link. Same reply whether or not the email exists.
router.post('/forgot', forgotLimit, async (req, res) => {
  const email = cleanEmail(req.body.email);
  const reply = { message: 'If an account uses that email, we sent a reset link. It works for 1 hour.' };
  if (!EMAIL_RE.test(email)) return res.json(reply);

  const { rows } = await pool.query(`SELECT id, email FROM accounts WHERE email = $1 AND status <> 'denied'`, [email]);
  if (rows.length) {
    const token = newToken();
    await pool.query(
      `INSERT INTO password_resets (token_hash, account_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
      [sha256(token), rows[0].id]);
    const link = `${baseUrl(req)}/reset.html?token=${encodeURIComponent(token)}`;
    await enqueueEmail('reset', { to: rows[0].email, link });
  }
  res.json(reply);
});

router.post('/reset', async (req, res) => {
  const problem = passwordProblem(req.body.password);
  if (problem) return res.status(400).json({ error: problem });

  // Marks the link used in the same statement that checks it, so it works only once.
  const { rows } = await pool.query(`
    UPDATE password_resets SET used_at = now()
    WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
    RETURNING account_id`, [sha256(String(req.body.token || ''))]);
  if (!rows.length) return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' });

  const id = rows[0].account_id;
  await pool.query('UPDATE accounts SET password_hash = $1 WHERE id = $2', [await hashPassword(req.body.password), id]);
  await pool.query('DELETE FROM sessions WHERE account_id = $1', [id]); // log out everywhere
  const { rows: acct } = await pool.query('SELECT role FROM accounts WHERE id = $1', [id]);
  res.json({ message: 'Password changed. You can log in now.', role: acct[0].role });
});

// Change password while logged in.
router.post('/password', async (req, res) => {
  if (!req.account) return res.status(401).json({ error: 'Please log in' });
  const problem = passwordProblem(req.body.new_password);
  if (problem) return res.status(400).json({ error: problem });
  const { rows } = await pool.query('SELECT password_hash FROM accounts WHERE id = $1', [req.account.id]);
  if (!(await verifyPassword(req.body.current_password || '', rows[0].password_hash))) {
    return res.status(400).json({ error: 'Current password is wrong' });
  }
  await pool.query('UPDATE accounts SET password_hash = $1 WHERE id = $2', [await hashPassword(req.body.new_password), req.account.id]);
  // Sign out every other device, keep this one.
  await pool.query('DELETE FROM sessions WHERE account_id = $1 AND token_hash <> $2', [req.account.id, req.sessionHash]);
  res.json({ message: 'Password changed.' });
});

module.exports = router;
