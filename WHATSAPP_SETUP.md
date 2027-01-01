# WhatsApp Report Delivery — Setup & Deployment

Send generated NOC PDF reports (Technician Daily Shift Report and Hourly Inspection Checklist)
to one or more WhatsApp numbers, with delivery/read status and full history.

- Sender number: configure `WHATSAPP_SENDER_NUMBER` in the local environment.
- Default recipients: optionally configure `WHATSAPP_DEFAULT_RECIPIENTS`.
- Provider: **Meta WhatsApp Business Cloud API** (already used by the NOC backend).

---

## 1. What was added

| Area | File |
|---|---|
| WhatsApp API + webhook + history/recipients | `backend/whatsappReports.js` |
| Database tables `whatsapp_recipients`, `whatsapp_messages` | `backend/db.js` |
| Route mount `/api/whatsapp` + webhook CSRF exemption | `backend/server.js` |
| Environment variables | `.env` and `docker-compose.yml` |
| Dashboard button, send modal, history, statuses | `index.html`, `app.js`, `styles.css` |

Existing ticketing, reports, PDF generation and WhatsApp template code were not changed in behaviour.

---

## 2. Meta WhatsApp Business API credentials (required to actually send)

Messages are sent by Meta from the business number tied to **`WHATSAPP_PHONE_NUMBER_ID`**.
`WHATSAPP_SENDER_NUMBER` is the human-readable sender; make sure it matches the number
registered in **WhatsApp Manager → API Setup**.

1. Go to <https://developers.facebook.com/apps> and open your WhatsApp-enabled app.
2. In **WhatsApp → API Setup**:
   - Copy the **Phone number ID** → `WHATSAPP_PHONE_NUMBER_ID`.
   - Create/copy a **System User permanent token** (or the temporary token for testing) → `WHATSAPP_ACCESS_TOKEN`.
3. Put the credentials in the local, untracked `.env` file:
   ```env
   WHATSAPP_SENDER_NUMBER=+<country-code><business-number>
   WHATSAPP_DEFAULT_RECIPIENTS=
   WHATSAPP_ACCESS_TOKEN=EAA...your_permanent_token
   WHATSAPP_PHONE_NUMBER_ID=123456789012345
   WHATSAPP_API_VERSION=v22.0
   WHATSAPP_VERIFY_TOKEN=<generate-a-long-random-secret>
   WHATSAPP_REPORT_TEMPLATE_NAME=
   ```

> Until the token and Phone Number ID are real, the app still saves recipients, queues messages,
> records history and shows **Failed — WhatsApp API is not configured…** instead of sending.

---

## 3. Approved template (for business-initiated reports)

Outside an open 24-hour customer-service window, Meta requires an approved template.

In **WhatsApp Manager → Message Templates**, create a template, e.g.:

- **Name:** `noc_report_pdf`
- **Category:** Utility / Marketing (Utility recommended)
- **Language:** English (`en_US`)
- **Header:** Document (the PDF)
- **Body:**
  ```
  Hello {{1}}, please find the NOC report PDF attached.
  ```
  (one body variable for the custom message)

Submit and wait for **Approved**, then set in `.env`:
```env
WHATSAPP_REPORT_TEMPLATE_NAME=noc_report_pdf
WHATSAPP_TEMPLATE_LANGUAGE=en_US
```
Leave `WHATSAPP_REPORT_TEMPLATE_NAME` empty to send a plain **document** message (works when the
recipient has an open service window with the business number).

---

## 4. Webhook for Delivered / Read status

The server already exposes the webhook and your Tailscale Funnel HTTPS address is public:

- **Callback URL:** `<PUBLIC_REPORT_BASE_URL>/api/whatsapp/webhook`
- **Verify token:** the same randomly generated value configured as `WHATSAPP_VERIFY_TOKEN` in `.env`

In **Meta App Dashboard → WhatsApp → Configuration → Webhook**:
1. Paste the Callback URL and Verify token; Meta will complete the challenge.
2. Subscribe to the **`messages`** field (includes `sent`, `delivered`, `read`, `failed` statuses).

Without the webhook, messages still send and show **Sent/Failed**, but Delivered/Read updates will not appear.

---

## 5. Deploy / restart

The database and generated PDFs live in the Docker data volume, so recreating the container keeps all data.

For a durable deployment that bakes in every new module and the PDF dependency:

```powershell
cd C:\Users\pc\Desktop\noc-ticketing
# ensure Docker Desktop is running, then:
docker compose up -d --build
```

If the PC is low on memory, close heavy apps first; the build typically takes a few minutes.

Compose reads deployment values from the local `.env` file. Keep credentials and recipient
numbers out of tracked files.

---

## 6. Using it in the app

1. Open the NOC Dashboard.
2. Click **💬 Send report via WhatsApp**.
3. Choose **Daily Shift Report** or **Hourly Inspection Checklist**, then pick a specific generated report
   (or **Latest**). Only reports whose PDF was generated can be sent.
4. Recipients are pre-checked from the saved list. Add extra numbers
   in the box (comma separated). Administrators can save/remove numbers in the **Manage saved numbers** area.
5. Edit the optional message, then **📤 Send PDF via WhatsApp**.
6. Per-number results appear immediately; the **Sending history** panel shows
   **Queued / Sent / Delivered / Read / Failed** with the error for failures.

A **💬 Send via WhatsApp** shortcut is also available in the Daily Shift Report view.

### Status meaning
- **Sent** — Meta accepted the message (one grey tick).
- **Delivered** — reached the phone (two grey ticks).
- **Read** — opened (two blue ticks).
- **Failed** — Meta rejected it; the reason is shown (bad number, template issue, token, etc.).
