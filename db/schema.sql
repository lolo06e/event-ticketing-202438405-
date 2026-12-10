-- Event Ticketing schema (PostgreSQL). Runs on every startup; safe to run more than once.

-- Organizations and admins share one accounts table, told apart by role.
CREATE TABLE IF NOT EXISTS accounts (
  id            SERIAL PRIMARY KEY,
  role          TEXT        NOT NULL CHECK (role IN ('org', 'admin')),
  name          TEXT        NOT NULL,                       -- organization name / admin name
  email         TEXT        NOT NULL UNIQUE,                -- stored lowercase, used to log in
  password_hash TEXT        NOT NULL,                       -- scrypt, never the plain password
  status        TEXT        NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'denied', 'suspended')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_at   TIMESTAMPTZ,
  reviewed_by   INTEGER REFERENCES accounts(id) ON DELETE SET NULL
);

-- Login sessions live in the database (not in server memory), so any number of
-- app containers can serve the same logged-in user. Only a hash of the cookie is stored.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  account_id  INTEGER     NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);

-- One-time password reset links (valid 1 hour).
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash  TEXT PRIMARY KEY,
  account_id  INTEGER     NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS events (
  id                    SERIAL PRIMARY KEY,
  org_id                INTEGER     REFERENCES accounts(id) ON DELETE CASCADE,
  title                 TEXT        NOT NULL,
  description           TEXT        NOT NULL DEFAULT '',
  location              TEXT        NOT NULL DEFAULT '',
  starts_at             TIMESTAMPTZ NOT NULL,
  registration_deadline TIMESTAMPTZ,
  capacity              INTEGER     NOT NULL CHECK (capacity > 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Upgrades a database created by Phase 1.
ALTER TABLE events ADD COLUMN IF NOT EXISTS org_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE;
ALTER TABLE events ADD COLUMN IF NOT EXISTS registration_deadline TIMESTAMPTZ;
UPDATE events SET registration_deadline = starts_at WHERE registration_deadline IS NULL;
ALTER TABLE events ALTER COLUMN registration_deadline SET NOT NULL;
CREATE INDEX IF NOT EXISTS events_org_idx ON events (org_id);

CREATE TABLE IF NOT EXISTS tickets (
  id             SERIAL PRIMARY KEY,
  event_id       INTEGER     NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  attendee_name  TEXT        NOT NULL,
  attendee_email TEXT        NOT NULL,
  token          TEXT        NOT NULL UNIQUE,          -- what the QR code encodes
  status         TEXT        NOT NULL DEFAULT 'issued'
                 CHECK (status IN ('issued', 'checked_in', 'cancelled')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  checked_in_at  TIMESTAMPTZ,
  UNIQUE (event_id, attendee_email)                    -- one ticket per email per event
);
CREATE INDEX IF NOT EXISTS tickets_event_status_idx ON tickets (event_id, status);
CREATE INDEX IF NOT EXISTS tickets_email_idx ON tickets (attendee_email);

-- Every scan attempt is logged (valid or not) for the dashboard and for auditing.
CREATE TABLE IF NOT EXISTS scan_log (
  id          SERIAL PRIMARY KEY,
  event_id    INTEGER REFERENCES events(id) ON DELETE CASCADE,
  ticket_id   INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
  result      TEXT        NOT NULL,   -- ok | already_used | invalid | wrong_event | cancelled
  scanned_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE scan_log ADD COLUMN IF NOT EXISTS scanned_by INTEGER REFERENCES accounts(id) ON DELETE SET NULL;

-- ---------- Running multiple app containers ----------

-- Each app container writes a heartbeat here every 5 seconds. The admin
-- System page lists the containers seen recently, so you can watch one die and come back.
CREATE TABLE IF NOT EXISTS instances (
  id          TEXT PRIMARY KEY,                  -- the container's hostname
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Rate limiting lives in the database so every container shares the same count.
-- (In memory, 3 containers would each allow the limit = 3x the attempts.)
CREATE TABLE IF NOT EXISTS rate_hits (
  key  TEXT        NOT NULL,
  at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rate_hits_key_at_idx ON rate_hits (key, at);

-- Email queue ("transactional outbox"). A request only inserts a row, often inside the
-- same transaction as the ticket, so a ticket is never created without its email.
-- Every container runs a worker that claims rows with FOR UPDATE SKIP LOCKED
-- (competing consumers), sends them, and retries failures with a growing delay.
CREATE TABLE IF NOT EXISTS email_outbox (
  id              BIGSERIAL PRIMARY KEY,
  kind            TEXT        NOT NULL,          -- ticket | reset | new_org | org_decision
  payload         JSONB       NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts        INTEGER     NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by       TEXT,
  locked_at       TIMESTAMPTZ,
  sent_at         TIMESTAMPTZ,
  sent_by         TEXT
);
CREATE INDEX IF NOT EXISTS email_outbox_ready_idx ON email_outbox (status, next_attempt_at);
