const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

// DATABASE_URL works for local Postgres and for Azure Database for PostgreSQL.
// On Azure, set PGSSL=true (Azure requires SSL connections).
const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres@localhost:5432/tickets',
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
  max: Number(process.env.PG_POOL_MAX || 10),
});

// Several app containers start at the same moment and each runs the schema.
// A Postgres advisory lock makes them take turns, so two containers never
// create the same table at once (which Postgres rejects with an error).
async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'db', 'schema.sql'), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(7310001)');
    await client.query(sql);
  } finally {
    await client.query('SELECT pg_advisory_unlock(7310001)').catch(() => {});
    client.release();
  }
}

module.exports = { pool, migrate };
