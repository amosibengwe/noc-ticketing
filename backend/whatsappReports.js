/* ============================================================
   WhatsApp report delivery (Meta Cloud API)
   - Admin-managed recipient numbers (+ env defaults)
   - Sends existing generated report PDFs (Daily Shift / Inspection)
   - Per-recipient history with queued/sent/delivered/read/failed
   - Meta status webhook updates delivery & read receipts
   Credentials live in .env; no secrets are hard-coded.
   ============================================================ */

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const { db, now, audit, DATA_DIR } = require('./db');
const { requireAuth, requireRole } = require('./auth');
const { buildActivityReportPdf } = require('./activityReportPdf');

// Injected by server.js to reuse the exact NOC activity-report builder.
let activityReportBuilder = null;
function setActivityReportBuilder(fn) { activityReportBuilder = fn; }

const router = express.Router();

const API_VERSION = process.env.WHATSAPP_API_VERSION || 'v22.0';
const GRAPH_BASE = `https://graph.facebook.com/${API_VERSION}`;
const ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN || '';
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const TEMPLATE_NAME = process.env.WHATSAPP_REPORT_TEMPLATE_NAME || process.env.WHATSAPP_TEMPLATE_NAME || '';
const TEMPLATE_LANG = process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US';
const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN || '';
const SENDER_NUMBER = process.env.WHATSAPP_SENDER_NUMBER || '';
const DEFAULT_RECIPIENTS = (process.env.WHATSAPP_DEFAULT_RECIPIENTS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const SEND_ROLES = ['technician', 'noc_operator', 'admin', 'super_admin'];
const ADMIN_ROLES = ['admin', 'super_admin'];

/* ---------- helpers ---------- */

function normalizePhone(input) {
  let digits = String(input || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (!digits.startsWith('+')) digits = `+${digits}`;
  // Meta expects digits without leading '+'.
  return digits;
}
function metaPhone(phone) {
  return normalizePhone(phone).replace(/^\+/, '');
}
function isConfigured() {
  return Boolean(ACCESS_TOKEN && PHONE_NUMBER_ID && !/your_/i.test(ACCESS_TOKEN) && !/your_/i.test(PHONE_NUMBER_ID));
}

function seedDefaultRecipients() {
  const insert = db.prepare(`INSERT OR IGNORE INTO whatsapp_recipients (id, phone, name, created_by_name, created_at, updated_at)
    VALUES (?, ?, ?, 'System default', ?, ?)`);
  const ts = now();
  DEFAULT_RECIPIENTS.forEach((phone, i) => {
    insert.run(`wa_rcp_default_${i + 1}`, normalizePhone(phone), `Default ${i + 1}`, ts, ts);
  });
}
try { seedDefaultRecipients(); } catch (err) { console.error('[whatsapp] seed recipients failed:', err.message); }

function listRecipients() {
  return db.prepare('SELECT * FROM whatsapp_recipients ORDER BY name, phone').all()
    .map((r) => ({ id: r.id, phone: r.phone, name: r.name, createdAt: r.created_at }));
}

function resolveReportPdf(reportType, reportId) {
  if (reportType === 'daily_shift') {
    const row = reportId && reportId !== 'latest'
      ? db.prepare('SELECT * FROM daily_shift_reports WHERE id = ?').get(reportId)
      : db.prepare("SELECT * FROM daily_shift_reports WHERE pdf_stored_name != '' ORDER BY submitted_at DESC, updated_at DESC LIMIT 1").get();
    if (!row) throw new Error('No Daily Shift Report found. Submit a shift report first.');
    if (!row.pdf_stored_name) throw new Error('That Daily Shift Report has no PDF yet. Submit it to generate the PDF.');
    const file = path.join(DATA_DIR, 'daily-shift-reports', row.pdf_stored_name);
    if (!fs.existsSync(file)) throw new Error('Report PDF file is missing on the server.');
    return {
      filePath: file, fileName: row.pdf_stored_name,
      label: `Daily Shift ${row.report_date} ${row.shift} · ${row.technician_name}`,
      reportId: row.id,
    };
  }
  if (reportType === 'inspection') {
    const row = reportId && reportId !== 'latest'
      ? db.prepare('SELECT * FROM inspection_reports WHERE id = ?').get(reportId)
      : db.prepare("SELECT * FROM inspection_reports WHERE pdf_stored_name != '' ORDER BY submitted_at DESC, updated_at DESC LIMIT 1").get();
    if (!row) throw new Error('No Hourly Inspection report found. Complete and generate one first.');
    if (!row.pdf_stored_name) throw new Error('That Inspection report has no PDF yet. Generate it first.');
    const file = path.join(DATA_DIR, 'inspection-reports', row.pdf_stored_name);
    if (!fs.existsSync(file)) throw new Error('Inspection PDF file is missing on the server.');
    return {
      filePath: file, fileName: row.pdf_stored_name,
      label: `Inspection ${row.site_name} ${row.inspection_date} ${row.shift}`,
      reportId: row.id,
    };
  }
  throw new Error('Unsupported report type');
}

function createMessageRow({ reportType, reportId, label, phone, name, text, fileName, user }) {
  const id = `wamsg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const ts = now();
  db.prepare(`INSERT INTO whatsapp_messages
    (id, report_type, report_id, report_label, recipient_phone, recipient_name, sender_number,
     message_text, pdf_file_name, status, sent_by, sent_by_name, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?, 'queued', ?, ?, ?, ?)`)
    .run(id, reportType, reportId || null, label, phone, name || '', SENDER_NUMBER,
      text, fileName, user.id, user.name || '', ts, ts);
  return id;
}
function updateMessage(id, patch) {
  const fields = [];
  const values = [];
  for (const [k, v] of Object.entries(patch)) { fields.push(`${k} = ?`); values.push(v); }
  fields.push('updated_at = ?'); values.push(now());
  values.push(id);
  db.prepare(`UPDATE whatsapp_messages SET ${fields.join(', ')} WHERE id = ?`).run(...values);
}

/* ---------- Meta Cloud API ---------- */

async function uploadPdfMedia(pdfPath, fileName) {
  const buffer = fs.readFileSync(pdfPath);
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'application/pdf');
  form.append('file', new Blob([buffer], { type: 'application/pdf' }), fileName);
  const res = await fetch(`${GRAPH_BASE}/${PHONE_NUMBER_ID}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw new Error(data.error?.message || `Media upload failed (${res.status})`);
  return data.id;
}

async function sendDocumentMessage(toDigits, mediaId, fileName, caption) {
  const url = `${GRAPH_BASE}/${PHONE_NUMBER_ID}/messages`;
  let payload;
  if (TEMPLATE_NAME && !/your_/i.test(TEMPLATE_NAME)) {
    // Approved template with a DOCUMENT header and one body text parameter.
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toDigits,
      type: 'template',
      template: {
        name: TEMPLATE_NAME,
        language: { code: TEMPLATE_LANG },
        components: [
          { type: 'header', parameters: [{ type: 'document', document: { id: mediaId, filename: fileName } }] },
          { type: 'body', parameters: [{ type: 'text', text: caption.slice(0, 900) }] },
        ],
      },
    };
  } else {
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toDigits,
      type: 'document',
      document: { id: mediaId, filename: fileName, caption: caption.slice(0, 1024) },
    };
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.messages?.[0]?.id) {
    throw new Error(data.error?.message || `WhatsApp send failed (${res.status})`);
  }
  return data.messages[0].id;
}

/* ---------- webhook (public, no CSRF) ---------- */

router.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (VERIFY_TOKEN && mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

router.post('/webhook', (req, res) => {
  // Acknowledge immediately; process statuses.
  res.sendStatus(200);
  try {
    const entries = req.body?.entry || [];
    for (const entry of entries) {
      for (const change of entry.changes || []) {
        const statuses = change.value?.statuses || [];
        for (const st of statuses) {
          const wamid = st.id;
          const status = String(st.status || '').toLowerCase();
          if (!wamid) continue;
          const row = db.prepare('SELECT * FROM whatsapp_messages WHERE wa_message_id = ?').get(wamid);
          if (!row) continue;
          const patch = { status };
          const ts = now();
          if (status === 'sent' && !row.sent_at) patch.sent_at = ts;
          if (status === 'delivered') patch.delivered_at = ts;
          if (status === 'read') patch.read_at = ts;
          if (status === 'failed') patch.error = st.errors?.[0]?.message || 'Delivery failed';
          updateMessage(row.id, patch);
        }
      }
    }
  } catch (err) {
    console.error('[whatsapp] webhook processing error:', err.message);
  }
});

/* ---------- authenticated API ---------- */

router.use(requireAuth);

router.get('/config', (_req, res) => {
  res.json({
    configured: isConfigured(),
    senderNumber: SENDER_NUMBER,
    phoneNumberId: PHONE_NUMBER_ID ? `${PHONE_NUMBER_ID.slice(0, 4)}…${PHONE_NUMBER_ID.slice(-4)}` : '',
    defaultRecipients: DEFAULT_RECIPIENTS,
    templateName: TEMPLATE_NAME && !/your_/i.test(TEMPLATE_NAME) ? TEMPLATE_NAME : '',
    webhookPath: '/api/whatsapp/webhook',
  });
});

router.get('/recipients', (_req, res) => res.json({ items: listRecipients() }));

router.post('/recipients', requireRole(...ADMIN_ROLES), (req, res) => {
  const phone = normalizePhone(req.body?.phone);
  const name = String(req.body?.name || '').trim().slice(0, 120);
  if (!phone || phone.replace(/\D/g, '').length < 9) return res.status(400).json({ error: 'Enter a valid WhatsApp number with country code (e.g. +2557XXXXXXXX)' });
  const id = `wa_rcp_${crypto.randomBytes(6).toString('hex')}`;
  const ts = now();
  try {
    db.prepare(`INSERT INTO whatsapp_recipients (id, phone, name, created_by, created_by_name, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, phone, name, req.user.id, req.user.name || '', ts, ts);
  } catch (_) {
    const existing = db.prepare('SELECT * FROM whatsapp_recipients WHERE phone = ?').get(phone);
    if (existing) return res.status(409).json({ error: 'That number already exists', recipient: existing });
    throw _;
  }
  audit({ id: req.user.id, name: req.user.name }, 'whatsapp.recipient_add', 'whatsapp_recipient', id, { phone, name }, req.ip);
  res.status(201).json({ recipient: { id, phone, name } });
});

router.delete('/recipients/:id', requireRole(...ADMIN_ROLES), (req, res) => {
  db.prepare('DELETE FROM whatsapp_recipients WHERE id = ?').run(req.params.id);
  audit({ id: req.user.id, name: req.user.name }, 'whatsapp.recipient_delete', 'whatsapp_recipient', req.params.id, {}, req.ip);
  res.json({ ok: true });
});

router.get('/messages', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 300);
  const rows = db.prepare('SELECT * FROM whatsapp_messages ORDER BY created_at DESC LIMIT ?').all(limit);
  res.json({
    items: rows.map((m) => ({
      id: m.id, reportType: m.report_type, reportId: m.report_id, reportLabel: m.report_label,
      recipientPhone: m.recipient_phone, recipientName: m.recipient_name,
      senderNumber: m.sender_number, message: m.message_text, pdfFileName: m.pdf_file_name,
      waMessageId: m.wa_message_id, status: m.status, error: m.error,
      sentByName: m.sent_by_name, createdAt: m.created_at, sentAt: m.sent_at,
      deliveredAt: m.delivered_at, readAt: m.read_at,
    })),
  });
});

router.post('/send', requireRole(...SEND_ROLES), async (req, res) => {
  const body = req.body || {};
  const reportType = String(body.reportType || '');
  const reportId = body.reportId ? String(body.reportId) : 'latest';
  const customMessage = String(body.message || '').trim().slice(0, 1000);
  let recipients = Array.isArray(body.recipients) ? body.recipients : [];
  recipients = [...new Set(recipients.map(normalizePhone).filter(Boolean))];
  if (!recipients.length) return res.status(400).json({ error: 'Add at least one recipient WhatsApp number' });
  if (!isConfigured()) {
    return res.status(503).json({ error: 'Meta WhatsApp Business Platform is not configured. Use Share on WhatsApp to open the official WhatsApp app.' });
  }

  let pdf;
  try {
    if (reportType === 'activity') {
      if (typeof activityReportBuilder !== 'function') {
        return res.status(500).json({ error: 'Activity report builder is not available' });
      }
      const report = activityReportBuilder(req.user, { from: body.from, to: body.to });
      const buffer = await buildActivityReportPdf(report);
      const dir = path.join(DATA_DIR, 'activity-reports');
      fs.mkdirSync(dir, { recursive: true });
      const fileName = `NOC-Activity-Report_${report.range.from}_${report.range.to}_${Date.now()}.pdf`;
      fs.writeFileSync(path.join(dir, fileName), buffer);
      pdf = {
        filePath: path.join(dir, fileName),
        fileName,
        label: `NOC Shift Activity Report ${report.range.from} to ${report.range.to}`,
        reportId: null,
      };
    } else {
      pdf = resolveReportPdf(reportType, reportId);
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  // Optionally persist brand-new numbers (admin only).
  if (body.saveRecipients && ADMIN_ROLES.includes(req.user.role)) {
    const ts = now();
    for (const phone of recipients) {
      const exists = db.prepare('SELECT id FROM whatsapp_recipients WHERE phone = ?').get(phone);
      if (!exists) {
        db.prepare(`INSERT INTO whatsapp_recipients (id, phone, name, created_by, created_by_name, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?)`).run(`wa_rcp_${crypto.randomBytes(6).toString('hex')}`, phone, '', req.user.id, req.user.name || '', ts, ts);
      }
    }
  }

  const caption = customMessage ||
    `NOC Report: ${pdf.label}\nPlease find the attached PDF report.\n\nSent from NOC Desk by ${req.user.name || 'NOC team'}.`;

  const results = [];
  let mediaId = null;
  let mediaError = null;

  if (isConfigured()) {
    try {
      mediaId = await uploadPdfMedia(pdf.filePath, pdf.fileName);
    } catch (err) {
      mediaError = err.message;
    }
  }

  for (const phone of recipients) {
    const nameRow = db.prepare('SELECT name FROM whatsapp_recipients WHERE phone = ?').get(phone);
    const messageId = createMessageRow({
      reportType, reportId: pdf.reportId, label: pdf.label, phone,
      name: nameRow?.name || '', text: caption, fileName: pdf.fileName, user: req.user,
    });

    if (mediaError) {
      updateMessage(messageId, { status: 'failed', error: mediaError });
      results.push({ phone, status: 'failed', error: mediaError, messageId });
      continue;
    }
    try {
      const wamid = await sendDocumentMessage(metaPhone(phone), mediaId, pdf.fileName, caption);
      updateMessage(messageId, { status: 'sent', wa_message_id: wamid, sent_at: now() });
      results.push({ phone, status: 'sent', waMessageId: wamid, messageId });
    } catch (err) {
      updateMessage(messageId, { status: 'failed', error: err.message });
      results.push({ phone, status: 'failed', error: err.message, messageId });
    }
  }

  audit({ id: req.user.id, name: req.user.name }, 'whatsapp.report_send', 'whatsapp_message', null,
    { reportType, reportId: pdf.reportId, recipients, ok: results.filter((r) => r.status === 'sent').length }, req.ip);

  const anySent = results.some((r) => r.status === 'sent');
  res.status(anySent ? 200 : 502).json({ ok: anySent, reportLabel: pdf.label, results });
});

module.exports = router;
module.exports.setActivityReportBuilder = setActivityReportBuilder;
