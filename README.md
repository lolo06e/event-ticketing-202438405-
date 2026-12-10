# Event Ticketing with QR Check-in

A cloud-native ticketing platform for student events. Organizations sign up and get approved
by admins, create events with a capacity and a registration deadline, and scan QR tickets at the
door from a phone. Students register in seconds and get their ticket on screen and by email.

**Stack:** Node.js (Express) · PostgreSQL · plain HTML/JS frontend · Docker
**Cloud target:** Microsoft Azure (free with Azure for Students, no credit card)

## Who does what

| Role | How they get in | What they can do |
|---|---|---|
| **Student** | No account needed | Browse events, register, get a QR ticket (shown + emailed), get tickets re-sent from **My tickets** |
| **Organization** | Registers, then waits for admin approval | Log in → create events, close registration early, delete events, watch live stats, scan tickets |
| **Admin** | Created on the server only (a few selected people) | Approve / deny new organizations, suspend or reinstate them |

Everything is reached from the 3-line menu (top right): Events, My tickets, Scanner, Organizer, Admin login.
Scanner and Organizer always ask you to log in first, then take you to the action.

## Architecture

```
            browser / phone
                  |
                  v  http://localhost:3000
        +-------------------+
        |  nginx            |  load balancer (round robin, skips dead containers)
        +-------------------+
          |       |       |
          v       v       v
      +-----+ +-----+ +-----+
      | app | | app | | app |   3 identical Node.js containers (stateless)
      +-----+ +-----+ +-----+   each also runs an email worker
          \       |       /
           v      v      v
        +-------------------+      +-----------+
        |  PostgreSQL       |      |  Mailpit  |  test inbox, :8025
        |  data + sessions  |      +-----------+
        |  + email queue    |            ^
        +-------------------+            | SMTP from the workers
           volume: pgdata
```

Everything that must be shared lives in Postgres (accounts, login sessions, tickets, rate-limit
counts, the email queue), so any container can answer any request, and containers can be added,
removed or crash without anyone being logged out.

## Run it locally

```bash
docker compose up --build
```

| Address | What |
|---|---|
| http://localhost:3000 | The app, through the load balancer |
| http://localhost:8025 | **Test inbox** (Mailpit). Every email the app sends lands here |

**First steps:**
1. Menu → **Admin login**: `admin@example.com` / `admin-change-me` (change it in `.env`, see below)
2. Open a private window → Menu → **Organizer** → *Register an organization*
3. Back as admin → **Approve** it. The approval email appears in the test inbox.
4. Log in as the organization → **+ New event**
5. Register for the event on the Events page. Your ticket email appears in the test inbox.
6. Organizer → **Scan**. Paste the ticket code, or use the camera (camera needs HTTPS, see below).

**Passwords and settings:** copy `.env.example` to `.env` and edit it. Docker Compose reads it
automatically, and `.env` is git-ignored so passwords never reach GitHub.

To start over with an empty database: `docker compose down -v`, then `docker compose up --build`.

**Add another admin:**
```bash
docker compose exec app node scripts/create-admin.js someone@example.com "Their Name" "a-long-password"
```

**Camera scanner on a phone before deploying:** `cloudflared tunnel --url http://localhost:3000`
(install with `brew install cloudflared`) and open the `https://….trycloudflare.com` address it prints.

### Scaling, self-healing and monitoring (demo commands)

| Show | Command or page |
|---|---|
| Which container answered | Footer of every page ("Served by app container …"); refresh to see it change |
| Load spread evenly | Admin → **System status** → *Send 30 requests* (10 / 10 / 10) |
| Containers and their health | `docker compose ps` |
| Scale up or down live | `docker compose up -d --scale app=5` (nginx picks new ones up within 5 s) |
| Crash + automatic restart | Admin → System status → **Simulate a crash**, then `docker compose ps` |
| Live CPU / memory per container | `docker stats` |
| Which container served each request | `docker compose logs -f nginx` |
| App logs from every container | `docker compose logs -f app` |
| Data survives removing containers | `docker compose down`, then `docker compose up`: everything is still there |

### Automated tests

With the app running:
```bash
npm test                  # smoke test (25 checks) + load test
EXPECT_INSTANCES=3 node scripts/smoke-test.js   # also require 3 containers to answer
```
On GitHub, `.github/workflows/ci.yml` runs on every push: builds the images, starts the whole
system, runs the smoke test, the load test and a crash-and-restart test, then tears it down.

### Sending real emails (Gmail, free)

1. Turn on 2-Step Verification for the Gmail account, then create an **app password** at
   https://myaccount.google.com/apppasswords
2. In `.env` set `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_USER`, `SMTP_PASS` and `MAIL_FROM`
   (see `.env.example`), then `docker compose up -d`.

Gmail allows about 500 emails a day, which is plenty for student events.

## How the main problems are solved (talk about these in the presentation)

**"I registered days ago and lost my ticket."** The ticket is emailed at sign-up with the QR code
inside, so it works at the door even with no internet. If the email is lost, **My tickets** re-sends
every upcoming ticket for that address. The tickets go to the inbox and are never shown on screen,
so typing someone else's email reveals nothing. Tickets opened on a phone are also remembered on
that phone.

**No overselling under load.** Registration locks the event row (`SELECT … FOR UPDATE`) inside a
transaction, so simultaneous sign-ups can't go over capacity. `npm run test:oversell` fires 200
simultaneous requests at a 20-seat event: exactly 20 tickets are issued, 180 are told it's full,
0 errors (under 1 second locally).

**Deadlines.** Each event has a registration deadline that must be before the event starts.
Sign-ups are refused after it even if seats are left. The check uses the database clock, so every
server agrees on what time it is. Organizers can also close registration early.

**Emails are never lost.** Sending is done through a queue table (the "transactional outbox"
pattern). The ticket and its email row are saved in the same database transaction. Every container
runs a worker that claims emails with `FOR UPDATE SKIP LOCKED` (so two workers never take the same
one), sends them, and retries failures after 30 s, 60 s, 90 s… up to 5 attempts. If a container
crashes mid-send, another one picks the email up after 2 minutes.

**Safe parallel startup.** All replicas start at once. The schema migration runs under a Postgres
advisory lock, and the first-admin insert uses `ON CONFLICT DO NOTHING`, so they never collide.

**No double entry.** Check-in is one atomic `UPDATE … WHERE status = 'issued'`, so two door scanners
scanning the same ticket at the same moment can't both admit it.

**Accounts and security**
- Passwords hashed with salted scrypt (built into Node), never stored in plain text.
- Login sessions stored in Postgres, not server memory, so the app can run as many containers on
  Azure and users stay logged in. Only a SHA-256 hash of each session cookie is stored. Cookies are
  `HttpOnly`, `SameSite=Lax`, and `Secure` over HTTPS.
- Password reset links are single-use, expire after 1 hour, and log the account out everywhere.
  "Forgot password" gives the same answer whether or not the email exists.
- Login, sign-up, forgot-password and ticket re-send are rate-limited against brute force. The counts
  live in Postgres, so 3 containers share one limit (10 failed logins in 15 minutes, not 30).
- Organizations only see and scan their own events. Suspending an org logs it out immediately
  and hides its events.
- Tickets are 144-bit random tokens, not guessable ticket numbers.
- Every scan attempt (valid or not) is recorded in `scan_log`.

## Database schema

```
accounts        (id, role org|admin, name, email UNIQUE, password_hash,
                 status pending|approved|denied|suspended, created_at, reviewed_at, reviewed_by)
sessions        (token_hash PK, account_id, created_at, expires_at)
password_resets (token_hash PK, account_id, expires_at, used_at)
events          (id, org_id → accounts, title, description, location,
                 starts_at, registration_deadline, capacity, created_at)
tickets         (id, event_id → events, attendee_name, attendee_email, token UNIQUE,
                 status issued|checked_in|cancelled, created_at, checked_in_at,
                 UNIQUE(event_id, attendee_email))
scan_log        (id, event_id, ticket_id, result, scanned_by → accounts, scanned_at)
instances       (id = container hostname, started_at, last_seen)       heartbeat every 5 s
rate_hits       (key, at)                                               shared rate limiting
email_outbox    (id, kind, payload, status pending|sending|sent|failed, attempts,
                 last_error, next_attempt_at, locked_by, sent_by, …)    email queue
```

## API

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/api/events` | anyone | Upcoming events from approved orgs |
| POST | `/api/events/:id/register` | anyone | `{name, email}` → ticket (also emailed) |
| GET | `/api/tickets/:token` | anyone with the link | Ticket + QR |
| POST | `/api/tickets/resend` | anyone | `{email}` → re-email upcoming tickets |
| POST | `/api/auth/org/register` | anyone | Ask to join as an organization |
| POST | `/api/auth/login` | anyone | `{email, password, role}` |
| POST | `/api/auth/logout` | logged in | |
| GET | `/api/auth/me` | anyone | Current account or null |
| POST | `/api/auth/forgot` / `/api/auth/reset` | anyone | Email a reset link / use it |
| POST | `/api/auth/password` | logged in | Change password |
| GET, POST | `/api/org/events` | org | List / create own events |
| POST | `/api/org/events/:id/close` | org | Close registration now |
| DELETE | `/api/org/events/:id` | org | Delete event |
| GET | `/api/org/events/:id/stats` | org | Live numbers + attendee list |
| POST | `/api/org/checkin` | org | `{token, event_id}` → ok / already_used / invalid / wrong_event / cancelled |
| GET | `/api/admin/orgs` | admin | All organizations |
| POST | `/api/admin/orgs/:id/status` | admin | approved / denied / suspended |
| GET | `/api/admin/system` | admin | Containers, email queue, totals |
| POST | `/api/admin/chaos/crash` | admin | Crash the answering container (only if `CHAOS_ENABLED=true`) |
| GET | `/api/instance` | – | Which container answered |
| GET | `/healthz` | – | Health check (includes database) |

## Deploy to Azure

One script creates everything on your Azure for Students subscription:

| Local (Docker Compose) | On Azure |
|---|---|
| nginx load balancer | Azure Container Apps ingress (HTTPS, load balancing built in) |
| 3 `app` replicas | Container Apps, **autoscaling 0 to 5 replicas** on concurrent requests |
| Postgres container + volume | Azure Database for PostgreSQL Flexible Server (B1ms, managed backups) |
| Built on your Mac | Image pushed to Azure Container Registry |
| Mailpit | Gmail SMTP if set in `.env`, otherwise emails go to the app logs |
| `docker compose logs` | Log Analytics (`bash deploy/azure-manage.sh logs`) |

```bash
brew install azure-cli          # once
az login                        # once, with your school account
open -a Docker                  # Docker must be running
bash deploy/azure-deploy.sh     # about 10-15 minutes the first time
```

It prints the public `https://…azurecontainerapps.io` address and an admin password (the demo
password is never used on the internet). Run the same command again after changing code to deploy
the new version.

| Do | Command |
|---|---|
| URL, replicas, database state | `bash deploy/azure-manage.sh status` |
| Live logs from every replica | `bash deploy/azure-manage.sh logs` |
| Force 4 replicas (demo) / back to autoscaling | `bash deploy/azure-manage.sh scale 4` / `scale auto` |
| Stop paying for compute between demos | `bash deploy/azure-manage.sh pause` / `resume` |
| Delete everything after grading | `bash deploy/azure-manage.sh delete` |

**Cost: designed to be free.** Azure for Students needs no credit card, and the script stays inside
its free services: PostgreSQL B1ms (750 hours/month for 12 months, i.e. one server all month), one
Standard Container Registry (12 months), and Container Apps' 180,000 vCPU-seconds/month. To stay
inside that last one, the app **scales to zero when nobody is using it** and wakes on the next visit
(10-20 seconds). For a demo, keep 3 replicas warm with `scale 3`, then `scale auto` afterwards. Small
extras such as log storage come out of the $100 credit. Check *Cost Management* in the Azure portal.

**If it fails on the region:** Azure for Students only allows a few regions per account. The script
reads yours and prefers Korea or Japan. To choose: `LOCATION=japaneast bash deploy/azure-deploy.sh`.

## Roadmap

- [x] **Phase 1:** working app with real database, QR tickets, scanner, dashboard, Docker
- [x] **Phase 1.5:** org accounts with admin approval, password reset, ticket emails, My tickets,
      registration deadlines, login-first organizer flow, 3-line menu
- [x] **Phase 2a:** nginx load balancer + 3 replicas, restart policies, health checks, graceful
      shutdown, shared rate limiting, email queue with retries, System status page, crash
      simulation, smoke test, GitHub Actions CI
- [x] **Phase 2b:** deploy scripts for Azure Container Apps + Azure Database for PostgreSQL
- [ ] **Phase 3:** autoscaling rules on Azure, HTTPS on a custom domain, alerting
