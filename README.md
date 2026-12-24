# NOC Desk â€“ Data Centre Incident & Ticket Management

A centralized, multi-user NOC ticketing platform: log an alert found in a system
(especially a data centre), assign it to a technician, track its SLA and notify the
team. AIVA Service Desk alarms flow in through the backend so everything is used
from one GUI.

The GUI is a browser app served by the Node.js backend, with a SQLite database for
tickets, users, data centres, alarms and audit history.

## Quick start

### Docker (recommended)

```bash
docker compose up --build
# open http://localhost:8080
```

The database lives on the `noc-data` Docker volume, so it survives rebuilds.
Without Compose:

```bash
docker build -t noc-desk .
docker run --rm -p 8080:8080 -v noc-data:/data noc-desk
```

### Windows (development)

```powershell
cd backend
npm install
node server.js
# open http://localhost:8787
```

The legacy PowerShell backend (`start.ps1` / `server/server.ps1`) is still in the
repo for reference but no longer runs the application.

## First run â€“ initial administrators

On first start the system creates two Super Administrator accounts as **pending**:

- Amos â€“ `amos.michael@globotech.africa`
- Msangi â€“ `msangiibrahim5@gmail.com`

Nobody gets admin access just by using one of those emails. Each account is
activated with a **one-time setup token** generated at first start:

- printed once in the server console, and
- saved on the server at `<data dir>/setup-tokens.txt` (inside the volume, e.g. `/data` in Docker).

To activate: open **`/setup`**, paste the token and choose a password (min. 10
characters, letters and numbers). The token is single-use and expires after 7 days.
If both tokens expire before use, ask an existing Super Administrator to issue a
reset link, or remove the data volume to re-seed a fresh install (this deletes data).

## Roles

| Role | What they can do |
| --- | --- |
| **Super Administrator** | Everything, across every data centre. Can create other administrators. |
| **Administrator** | Full system management: users, data centres, tickets, SLA, AIVA settings, audit log. |
| **NOC Operator** | Works across every data centre: alarm console, creates tickets from alarms, assigns ONSITE technicians, manages tickets. |
| **Technician** | Scoped to one data centre and their assigned tickets: acknowledges, updates progress, adds notes, records resolution, and toggles their own ONSITE / OFFSITE status. Cannot create tickets. |
| **Management** | Read-only across all tickets: can view tickets and comment on them. Cannot create, edit, assign, close or delete tickets. |
| **Supervisor** | Contact-only role. Receives email/WhatsApp notifications for tickets on which they are selected; cannot sign in. Only administrators can create or edit supervisor contacts. |
| **Customer / Client** | No ticket access yet - permissions are still to be defined. |

All restrictions are enforced by the backend API, not just hidden in the UI.
Administrators manage NOC users under **NOC users**: create users, assign roles and
data centres, activate/deactivate, and issue one-time access reset links.

### User-management API

```
GET    /api/users?search=&role=&dataCentreId=&accountStatus=&page=&pageSize=
POST   /api/users                       create (name, username, email, role, dataCentreIds, password?)
                                         supervisors: name plus email and/or whatsapp only
PATCH  /api/users/:id                    edit role, data centre, account status, password
POST   /api/users/:id/reset-access       one-time setup link
DELETE /api/users/:id                    remove or deactivate
POST   /api/users/me/shift               { shift: "ON_SHIFT" | "OFF_SHIFT" }
```

Usernames and emails are unique. Account status (Active / Inactive / Disabled) is
separate from shift availability; new technicians start OFF SHIFT and only
Active + ON SHIFT technicians can be assigned tickets. Schema migration:
`backend/migrations/002_user_management.up.sql`, rollback in `.down.sql`.

### External ticket notifications

The New Alert Ticket form accepts comma-, semicolon-, or whitespace-separated
email recipients and an optional WhatsApp number in international
`+<country-code><number>` format. Selecting a supervisor fills their saved contacts; those
contacts are included even if additional recipients are entered. Delivery errors
are recorded per recipient, do not roll back ticket creation, and can be retried
from the ticket's **Retry failed messages** action. Status changes notify the
same saved recipients.

Email is sent through SMTP; configure these server environment variables:

- `SMTP_HOST` (defaults to `smtp.gmail.com`)
- `SMTP_PORT` (defaults to `587`)
- `SMTP_SECURE` (`false` for STARTTLS on port 587; `true` for implicit TLS, commonly port 465)
- `SMTP_USER`
- `SMTP_PASS`
- `SMTP_FROM` (optional; defaults to `SMTP_USER`)

For Gmail, use your full Gmail address as `SMTP_USER`, enable 2-Step Verification,
and generate a Google App Password for `SMTP_PASS` (not your regular account
password). Keep the App Password in the untracked `.env` file or hosting secrets,
never in source control. Gmail enforces sending limits and may restrict automated
traffic; for production volume, use an SMTP provider suited to transactional mail.

WhatsApp uses the official Meta WhatsApp Business Platform Cloud API and a
pre-approved **utility** message template; configure:

- `WHATSAPP_ACCESS_TOKEN` (a server-side system-user token with `whatsapp_business_messaging`)
- `WHATSAPP_PHONE_NUMBER_ID` (the sending business phone-number ID)
- `WHATSAPP_TEMPLATE_NAME`
- `WHATSAPP_TEMPLATE_LANGUAGE` (optional; defaults to `en_US`)
- `WHATSAPP_API_VERSION` (optional; defaults to `v22.0`)

Submit an approved template whose body includes these nine text placeholders in
order: ticket number, title, description, severity, data centre/site, creator,
assigned technician(s), creation date/time, and current status. Keep the template
short enough for WhatsApp's limits. The template name and language configured on
the server must exactly match Meta's approved template. Recipients must have
consented to WhatsApp notifications. Configure credentials in the hosting
environment or an untracked local environment file; never commit them.

For Docker Compose, export the variables in the shell or provide them through a
local, untracked `.env` file. Live email testing requires valid SMTP credentials
and a sender address accepted by the SMTP provider. WhatsApp testing requires test
recipients, an enabled Meta WhatsApp Business account/number, and the approved
template.

## Data centres

Each data centre has a name, unique code, location, description, status and an
optional **AIVA site ID**. Technicians are assigned to exactly one data centre;
NOC Operators cover all sites. Alarms, tickets and staff are scoped per data centre.

## AIVA integration

The backend owns the AIVA connection; the token is encrypted at rest and never sent
to the browser.

- Gateway: `https://gateway.aivacloud.net`
- Active alarms: `GET /api/realtimeread/alarms` filtered by `site_id`, with
  `Authorization: <session token>`.
- Each data centre's AIVA `site_id` is set in **Data centres â†’ Edit**.
- Background sync runs every `intervalSeconds` (default 120 s) when auto-sync is on.
- The token is configured in **Settings â†’ AIVA integration**. A token is required;
  AIVA cannot be read without auth. Prefer an API key / service account issued by
  the AIVA owners over a short-lived browser session token.
- Alarms are matched to data centres by AIVA `site_id`, never by approximate names.
- Re-syncs never duplicate tickets: each alarm has a stable external ID and an alarm
  already linked to a ticket is skipped.
- Without a token, the alarm console shows a clear connection status instead of
  fake data. See [`AIVA-INTEGRATION.md`](AIVA-INTEGRATION.md) for mapping details.
- Agents: the **Alarm console** opens with a built-in guide covering the daily
  workflow (check connection, pick site, refresh, critical-first, assign an
  ONSITE technician of that site), who may use it, the one-time admin AIVA
  setup, and troubleshooting.

## Ticket workflow

1. Alarm arrives from AIVA (or is logged manually).
2. NOC Operator selects the data centre, reviews the filtered alarms, bulk-selects
   them and assigns them to available technicians â€“ one traceable ticket per alarm.
3. Technician acknowledges â†’ in progress â†’ records resolution â†’ resolved.
4. NOC Operator closes it. Every change is recorded in the ticket activity history.

Statuses: **New â†’ Acknowledged â†’ In Progress â†’ Resolved â†’ Closed**.

## SLA policy

| Severity | Response | Resolve |
| -------- | -------- | ------- |
| P1 â€“ Critical | 15 min | 4 h |
| P2 â€“ High | 30 min | 8 h |
| P3 â€“ Medium | 2 h | 24 h |
| P4 â€“ Low | 8 h | 72 h |

Configurable by administrators in **Settings â†’ SLA policy**. The response clock
stops at acknowledgement; the resolve clock runs to resolution.

## Security

- Passwords hashed with scrypt; sessions are HttpOnly, SameSite cookies stored as
  hashes server-side.
- Login rate limiting, RBAC on every endpoint, CSRF header check, CSP and security
  headers.
- Complete audit log of administrative and user actions (admin-only view).
- AIVA credentials encrypted at rest (AES-256-GCM) with the server key in the data dir.

## Data & backup

- SQLite database + secret key in the data dir (`/data` in Docker, `backend/data` locally).
- Back up the whole volume/directory: `docker run --rm -v noc-ticketing_noc-data:/data -v "%cd%":/backup alpine tar czf /backup/noc-backup.tgz /data`
- Tickets from the old localStorage version can be migrated by an administrator:
  **Tickets â†’ Import** reads the previous export/`nocdesk.v1` state in the browser.

## Tests

```bash
cd backend
node test/api.test.js
node test/delivery.test.js
```

The suite starts a throwaway server and covers authentication, RBAC, data-centre
scoping, technician workflow, alarms, duplicate prevention, legacy migration and
audit logging. Delivery tests mock SMTP and Meta requests and never send external
messages.

## Files

```
index.html              GUI shell
styles.css              dark NOC theme
app.js                  frontend: views, queue, SLA, alarm console
backend/server.js       REST API + static server
backend/db.js           SQLite schema, seeding, password hashing, encryption
backend/auth.js         sessions, RBAC, data-centre scoping
backend/aiva.js         AIVA connector and background sync
backend/test/           end-to-end API tests
server/server.ps1       legacy PowerShell backend (reference only)
Dockerfile              Node.js production image
docker-compose.yml      one-command Docker run with persistent volume
.github/workflows/docker.yml  CI: build the Docker image
```

