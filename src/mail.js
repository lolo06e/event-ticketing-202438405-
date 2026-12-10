const nodemailer = require('nodemailer');
const QRCode = require('qrcode');
const { pool } = require('./db');
const { INSTANCE_ID } = require('./instance');

// SMTP settings come from environment variables:
//   Local Docker:  Mailpit (fake inbox at http://localhost:8025), set in docker-compose.yml
//   Real email:    Gmail with an app password, or any SMTP provider
// With no SMTP_HOST at all, emails are printed to the server log instead.
const transport = process.env.SMTP_HOST
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_PORT === '465',
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    })
  : null;

const FROM = process.env.MAIL_FROM || 'Event Tickets <no-reply@event-tickets.local>';
const TZ = process.env.EVENT_TZ || 'Asia/Seoul';
const MAX_ATTEMPTS = 5;

async function sendMail(msg) {
  if (!transport) {
    console.log(`\n--- EMAIL (not sent: SMTP_HOST is not set) ---\nTo: ${msg.to}\nSubject: ${msg.subject}\n\n${msg.text}\n----------------------------------------------\n`);
    return;
  }
  await transport.sendMail({ from: FROM, ...msg });
}

// Links in emails. In production set APP_URL so links can't be pointed at another
// site by a forged Host header.
function baseUrl(req) {
  return (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = d => new Date(d).toLocaleString('en-US', {
  timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function layout(inner) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;background:#f6f3ee;padding:24px;color:#1d1b19">
    <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:14px;padding:24px">
      <div style="font-weight:700;margin-bottom:16px">Event Tickets</div>${inner}
    </div></div>`;
}
const button = (href, label) =>
  `<a href="${esc(href)}" style="display:inline-block;background:#2f5d50;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:700">${esc(label)}</a>`;

// ---------- Email templates (built when the worker sends, from the queued payload) ----------

async function ticketEmail({ tokens, base, resend = false }) {
  // Read the tickets fresh at send time, so the email shows current details.
  const { rows: tickets } = await pool.query(`
    SELECT t.token, t.attendee_name, t.attendee_email, e.title, e.location, e.starts_at, a.name AS org_name
    FROM tickets t JOIN events e ON e.id = t.event_id JOIN accounts a ON a.id = e.org_id
    WHERE t.token = ANY($1) AND t.status <> 'cancelled'
    ORDER BY e.starts_at`, [tokens]);
  if (!tickets.length) return null; // event deleted meanwhile: nothing to send

  const attachments = [];
  const blocks = [];
  const lines = [];
  for (const [i, t] of tickets.entries()) {
    const cid = `qr${i}@event-tickets`;
    attachments.push({ filename: `ticket-${i + 1}.png`, content: await QRCode.toBuffer(t.token, { width: 320, margin: 1 }), cid });
    const link = `${base}/ticket.html?t=${encodeURIComponent(t.token)}`;
    blocks.push(`<div style="border:1px solid #e2ddd4;border-radius:12px;padding:20px;margin:16px 0;text-align:center">
      <div style="font-size:13px;color:#6b665f">${esc(t.org_name)}</div>
      <div style="font-size:20px;font-weight:700;margin:4px 0">${esc(t.title)}</div>
      <div style="color:#6b665f">${esc(fmt(t.starts_at))}${t.location ? ' · ' + esc(t.location) : ''}</div>
      <img src="cid:${cid}" width="220" height="220" alt="Ticket QR code" style="display:block;margin:16px auto">
      <div style="margin-bottom:12px">${esc(t.attendee_name)}</div>
      ${button(link, 'Open ticket')}
    </div>`);
    lines.push(`${t.title} (${fmt(t.starts_at)})\n${link}`);
  }
  const intro = resend ? 'Here are your upcoming tickets.' : "You're registered! Show this QR code at the entrance.";
  return {
    to: tickets[0].attendee_email,
    subject: resend ? 'Your event tickets' : `Your ticket: ${tickets[0].title}`,
    text: `${intro}\n\n${lines.join('\n\n')}`,
    html: layout(`<p>${intro}</p>${blocks.join('')}<p style="font-size:13px;color:#6b665f">Lost this email? Use “My tickets” on the website to get it again.</p>`),
    attachments,
  };
}

function resetEmail({ to, link }) {
  return {
    to,
    subject: 'Reset your password',
    text: `Someone asked to reset the password for this account.\n\nReset it here (link works for 1 hour):\n${link}\n\nIf it wasn't you, ignore this email.`,
    html: layout(`<p>Someone asked to reset the password for this account.</p><p>${button(link, 'Reset password')}</p>
      <p style="font-size:13px;color:#6b665f">This link works for 1 hour. If it wasn't you, ignore this email.</p>`),
  };
}

function newOrgEmail({ to, org, base }) {
  return {
    to: to.join(', '),
    subject: `New organization waiting for approval: ${org.name}`,
    text: `${org.name} (${org.email}) asked to join.\n\nReview it: ${base}/admin/`,
    html: layout(`<p><strong>${esc(org.name)}</strong> (${esc(org.email)}) asked to join.</p><p>${button(base + '/admin/', 'Review request')}</p>`),
  };
}

function orgDecisionEmail({ org, status, base }) {
  const text = {
    approved: `Your organization “${org.name}” has been approved. You can now log in and create events.`,
    denied: `Your request to register “${org.name}” was not approved.`,
    suspended: `Your organization account “${org.name}” has been suspended. Contact the admins if you think this is a mistake.`,
  }[status];
  return {
    to: org.email,
    subject: `Organization account ${status}`,
    text: status === 'approved' ? `${text}\n\nLog in: ${base}/org/login.html` : text,
    html: layout(`<p>${esc(text)}</p>${status === 'approved' ? `<p>${button(base + '/org/login.html', 'Log in')}</p>` : ''}`),
  };
}

const BUILDERS = { ticket: ticketEmail, reset: resetEmail, new_org: newOrgEmail, org_decision: orgDecisionEmail };

// ---------- The queue ----------

// Add an email to the queue. Pass the transaction's client to make the email part of
// that transaction: if the transaction rolls back, the email is never queued.
async function enqueueEmail(kind, payload, db = pool) {
  if (!BUILDERS[kind]) throw new Error(`Unknown email kind: ${kind}`);
  await db.query('INSERT INTO email_outbox (kind, payload) VALUES ($1, $2)', [kind, payload]);
  setImmediate(pollSoon);
}

let polling = false;
let pollTimer;
let stopped = false;

// One pass: claim up to 10 ready emails, send them, record the result.
// FOR UPDATE SKIP LOCKED lets every container run this at once without two of them
// taking the same email. A row stuck in "sending" for 2 minutes (its container crashed
// mid-send) is picked up again.
async function processBatch() {
  const { rows } = await pool.query(`
    UPDATE email_outbox
    SET status = 'sending', attempts = attempts + 1, locked_by = $1, locked_at = now()
    WHERE id IN (
      SELECT id FROM email_outbox
      WHERE (status = 'pending' AND next_attempt_at <= now())
         OR (status = 'sending' AND locked_at < now() - interval '2 minutes')
      ORDER BY id
      LIMIT 10
      FOR UPDATE SKIP LOCKED)
    RETURNING id, kind, payload, attempts`, [INSTANCE_ID]);

  for (const job of rows) {
    try {
      const msg = await BUILDERS[job.kind](job.payload);
      if (msg) await sendMail(msg);
      await pool.query(
        `UPDATE email_outbox SET status = 'sent', sent_at = now(), sent_by = $2, last_error = NULL WHERE id = $1`,
        [job.id, INSTANCE_ID]);
      console.log(`[${INSTANCE_ID}] sent email #${job.id} (${job.kind})`);
    } catch (err) {
      const failed = job.attempts >= MAX_ATTEMPTS;
      // Retry later with a growing delay: 30 s, 60 s, 90 s, ...
      await pool.query(`
        UPDATE email_outbox
        SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(secs => 30 * attempts)
        WHERE id = $1`, [job.id, failed ? 'failed' : 'pending', String(err.message).slice(0, 500)]);
      console.error(`[${INSTANCE_ID}] email #${job.id} failed (attempt ${job.attempts}${failed ? ', giving up' : ', will retry'}): ${err.message}`);
    }
  }
  return rows.length;
}

async function pollSoon() {
  if (polling || stopped) return;
  polling = true;
  try {
    while (!stopped && (await processBatch()) > 0) { /* keep going while there is work */ }
  } catch (err) {
    console.error('Email worker error:', err.message);
  } finally {
    polling = false;
  }
}

function startEmailWorker() {
  stopped = false;
  pollTimer = setInterval(pollSoon, 2000);
  pollTimer.unref();
  pollSoon();
}

function stopEmailWorker() {
  stopped = true;
  clearInterval(pollTimer);
}

module.exports = { sendMail, baseUrl, enqueueEmail, startEmailWorker, stopEmailWorker, ticketEmail };
