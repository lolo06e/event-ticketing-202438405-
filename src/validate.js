const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const cleanEmail = v => String(v || '').trim().toLowerCase().slice(0, 200);
const cleanText = (v, max = 200) => String(v || '').trim().slice(0, max);

function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'Password must be at least 8 characters';
  if (pw.length > 200) return 'Password is too long';
  return null;
}

function parseDate(v) {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

module.exports = { EMAIL_RE, cleanEmail, cleanText, passwordProblem, parseDate };
