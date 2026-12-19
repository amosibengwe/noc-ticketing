# NOC Desk – Data Centre Alert Ticketing

A lightweight ticketing system for NOC technicians: log an alert found in a system
(especially a data centre), assign it, track its SLA, and notify the technician team.
AIVA Service Desk alarms flow in through a local backend, so everything is used from
one GUI.

The GUI is a browser app (tickets in `localStorage`); a small PowerShell backend
serves it and owns the AIVA connection.

## Quick start

### Docker (any OS)

```bash
docker compose up --build
# open http://localhost:8080
```

Or without Compose:

```bash
docker build -t noc-desk .
docker run --rm -p 8080:80 noc-desk
```

Docker Hub / registry: the GitHub Actions workflow builds the image on every change and publishes it to GitHub Container Registry on `main`:

```bash
docker pull ghcr.io/<github-owner>/noc-ticketing:latest
docker run --rm -p 8080:80 ghcr.io/<github-owner>/noc-ticketing:latest
```

### Windows backend

```powershell
powershell -ExecutionPolicy Bypass -File start.ps1
# opens the single GUI at http://localhost:8787
```

Or run the backend directly:

```powershell
powershell -ExecutionPolicy Bypass -File server\server.ps1
# then open http://localhost:8787
```

Opening `index.html` directly still works for ticketing, but AIVA sync needs the
backend.

## Sharing and collaboration

The project lives on GitHub (private):
**https://github.com/teamtcs48-ui/noc-desk**

- Add teammates in GitHub: **Settings → Collaborators → Add people**.
- Everyone works with branches and pull requests – see [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Requirements: a browser; Docker (any OS) or Windows PowerShell 5.1 for the backend. Nothing to install.
- Tickets are stored in the browser, not in the repo. To move them, use **Export** in the app and send the JSON (only if the ticket data is allowed to be shared).
- Never share the AIVA token. `server/data/` is git-ignored and must stay local.

## The workflow it supports

1. **Find an alert** (monitoring, sensor, walk-through, customer report).
2. **Create a ticket** – title, affected system, category, data centre/site,
   room/row/rack, severity, source, detected time, impacted services, details.
3. **Notify the technician team** – the app generates a ready-to-send alert summary
   and lets you pick channels (Email, Teams, Slack, SMS/PagerDuty).
4. **Acknowledge and own it** – status moves through New → Acknowledged →
   In Progress → Resolved → Closed, with an assignee and full activity timeline.
5. **Resolve against the SLA clock** – response and resolution targets are tracked
   per severity and shown as remaining time or overdue.

## SLA policy

| Severity | Response | Resolve |
| -------- | -------- | ------- |
| P1 – Critical | 15 min | 4 h |
| P2 – High | 30 min | 8 h |
| P3 – Medium | 2 h | 24 h |
| P4 – Low | 8 h | 72 h |

The response clock stops at acknowledgement; the resolve clock runs to resolution.
Breaches are highlighted in the queue and counted on the dashboard.

## Features

- Queue with search and filters (status, severity, data centre, assignee)
- Dashboard: open tickets, active P1/P2, SLA breaches, 7-day resolutions and MTTR
- Ticket detail: SLA progress, metadata, description, notes, activity timeline
- Team notification composer with per-channel selection, copy-to-clipboard and mailto
- AIVA-imported tickets keep their real site names and alarm IDs
- Team member management: add/remove technicians, set who is on shift, dynamic assignees
- Export / import tickets as JSON
- Responsive dark UI, keyboard-friendly dialogs (Esc closes)

## Data & persistence

- Tickets live in `localStorage` under `nocdesk.v1` (per browser origin).
- AIVA connection settings and the last sync snapshot live server-side in
  `server/data/` – the token is never returned to the browser.
- **Export** before clearing browser data if you want a copy.
- **Import** restores an export.
- To reset the demo: open the browser devtools console and run
  `localStorage.removeItem('nocdesk.v1')`, then reload.

## Notification delivery

The app records notifications on the ticket and prepares the message, but it has no
backend to actually deliver them. `Open email` uses your mail client via `mailto:`.
For real delivery, connect the Send action to a backend or webhook (SMTP, Microsoft
Teams incoming webhook, Slack webhook, PagerDuty Events API). The message text and
selected channels are available in `sendNotify()` in `app.js`.

## AIVA data

The queue and the data-centre list contain real AIVA alarms and sites imported from
the AIVA Service Desk. The AIVA settings panel has been removed from the GUI; the
local backend in `server/` remains the integration point if it is re-enabled.
See [`AIVA-INTEGRATION.md`](AIVA-INTEGRATION.md) for the backend connector details.

## Files

```
index.html              single GUI – markup and dialogs
styles.css              dark NOC theme
app.js                  queue, SLA logic, rendering, team management
server/server.ps1       backend: static server + AIVA gateway integration
start.ps1               starts the backend and opens the GUI
Dockerfile              nginx image serving the GUI
docker-compose.yml      one-command Docker run
CONTRIBUTING.md         branch / pull-request workflow
.github/workflows/docker.yml  CI: build the Docker image
AIVA-INTEGRATION.md     AIVA connection and mapping documentation
examples/aiva-tickets.sample.json   sample inbound AIVA payload
examples/aiva-alarms.sample.json    sample AIVA realtime alarm payload
```
