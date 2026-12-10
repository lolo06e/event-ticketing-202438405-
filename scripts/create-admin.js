// Adds another admin. Only people with server access can run this, which is
// what keeps admins to "a few selected people".
//   docker compose exec app node scripts/create-admin.js you@example.com "Your Name" "a-strong-password"
const { pool } = require('../src/db');
const { hashPassword } = require('../src/auth');
const { passwordProblem } = require('../src/validate');

(async () => {
  const [email, name, password] = process.argv.slice(2);
  if (!email || !name || !password) {
    console.log('Usage: node scripts/create-admin.js <email> "<name>" "<password>"');
    process.exit(1);
  }
  const problem = passwordProblem(password);
  if (problem) { console.log(problem); process.exit(1); }
  try {
    await pool.query(
      `INSERT INTO accounts (role, name, email, password_hash, status) VALUES ('admin', $1, $2, $3, 'approved')`,
      [name, email.trim().toLowerCase(), await hashPassword(password)]);
    console.log(`Admin ${email} created.`);
  } catch (err) {
    console.log(err.code === '23505' ? 'An account with that email already exists.' : err.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
