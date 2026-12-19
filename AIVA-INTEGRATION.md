# NOC Desk ↔ AIVA Service Desk integration

Goal: one GUI. The NOC technician works only in NOC Desk; AIVA Service Desk alarms
flow in through the local backend. AIVA itself is never modified.

## Architecture

```
┌───────────────────── Browser (single GUI) ─────────────────────┐
│  NOC queue · ticket detail · SLA · notify team · AIVA panel     │
└───────────────────────────┬────────────────────────────────────┘
                            │ http://localhost:8787 (REST)
┌───────────────────────────▼────────────────────────────────────┐
│  PowerShell backend (server/server.ps1)                        │
│  · serves the GUI            · holds the AIVA token (server-side)│
│  · maps alarms to tickets    · keeps the last sync snapshot      │
└───────────────────────────┬────────────────────────────────────┘
                            │ HTTPS + Authorization
┌───────────────────────────▼────────────────────────────────────┐
│  AIVA REST gateway (gateway.aivacloud.net)  – read-only         │
└────────────────────────────────────────────────────────────────┘
```

- Tickets stay in the browser (`localStorage`, `nocdesk.v1`).
- AIVA settings, token and the latest alarm snapshot live in `server/data/`.
- There is no embedded AIVA window and no second login in the GUI.

## The AIVA API (as inspected)

- Gateway: `https://gateway.aivacloud.net`
- Active alarms:

  ```
  GET /api/realtimeread/alarms?page=1&page_size=200&sort=-triggered_at
      &client_id=<client>&site_id=676113d6dda5c31fed4b0470
      &active=true&filter={"is_cleared":false}
  ```

  with `Authorization: <session token>`. The token belongs to the signed-in AIVA
  session and is short-lived.
- Response: `{ alarm_counts, filtered_alarm_counts, data: [ ... ] }`.
- Alarm fields used: `priority` (Urgent/Critical/Warning/Event), `priority_num`,
  `device_name`, `device_type`, `description`, `site_id`, `site_name`,
  `client_name`, `triggered_at`, `duration`, `is_cleared`.
- The service-desk gateway's CORS policy targets the AIVA web origin, which is why
  the NOC Desk backend performs the call instead of the browser.
- The tasks API (`/api/tasks/api/tasks/user/<user-id>`) is separate; the current
  user's task list was empty during inspection.

## Alarm mapping

| AIVA alarm | NOC Desk |
| --- | --- |
| `priority` Urgent / Critical / Warning / Event | P1 / P2 / P3 / P4 |
| `device_name` + `description` | title + affected system |
| `site_name` / `site_id` | data centre |
| `triggered_at` | detected / created time |
| `is_cleared: true` | status Resolved |
| `duration`, `client_name` | description / impacted services |
| device and description keywords | category (Power, Cooling, Environmental, Network, Server, Storage, Security) |

External ID: `AIVA-ALM-<site>-<device>-<description>-<day>` (slugified). Re-syncs of
the same active alarm update the same NOC ticket instead of creating duplicates.

Status rule: a sync never downgrades local work. If a technician acknowledged,
started or resolved a ticket, an incoming "New" alarm state does not move it
backwards. A cleared AIVA alarm does move it forward to Resolved.

## Setup

1. Start the app:

   ```powershell
   powershell -ExecutionPolicy Bypass -File start.ps1
   ```

   This starts the backend and opens `http://localhost:8787`.

2. In the GUI, open **AIVA** (top bar).
3. Paste the token into **API token**, keep the gateway/site defaults, press
   **Save settings**, then **Sync now**.
4. Alarms are imported into the queue. With **Auto-sync** enabled the backend polls
   every 120 seconds; the GUI picks up new snapshots automatically.
5. To try without a token: **Import AIVA JSON** with
   [`examples/aiva-alarms.sample.json`](examples/aiva-alarms.sample.json).

## Getting the token

- Preferred: an **API key or service account** issued by the AIVA owners.
- Short-term: the bearer token from a signed-in AIVA browser session. It expires,
  so it is fine for testing but not for an unattended NOC deployment.
- The token is only ever sent to the local backend. Use **Clear token** to remove it.

## Security

- The backend listens on `localhost` only.
- The token is stored in `server/data/aiva-config.json` on this machine and is
  never returned by the API, rendered in the GUI, or included in ticket exports.
- NOC Desk is read-only towards AIVA: no alarm is acknowledged, silenced or changed.
- Use a scoped, revocable token; do not reuse a personal admin session long-term.

## What works where

| Capability | Status |
| --- | --- |
| One GUI, no AIVA login inside NOC Desk | ✅ |
| Token kept server-side | ✅ |
| AIVA alarm sync into NOC tickets | ✅ with a valid token |
| Alarm mapping, de-duplication, status protection | ✅ |
| Auto-sync in the background | ✅ with a valid token |
| Read AIVA without any credential | ⛔ impossible – AIVA requires auth |
| Write/acknowledge alarms in AIVA | ⛔ intentionally not implemented |
