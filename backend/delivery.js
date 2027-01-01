/* ============================================================
   NOC Desk backend - external message delivery
   Email via SMTP and WhatsApp via the official Meta Cloud API.
   ============================================================ */
'use strict';

const { db, now } = require('./db');
const nodemailer = require('nodemailer');

const SEV_LABELS = { P1: 'Critical', P2: 'Urgent', P3: 'Warning', P4: 'Event' };

function isEmail(value) {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function isWhatsappNumber(value) {
  return typeof value === 'string' && /^\+\d{7,15}$/.test(value.trim());
}

// Reuse one pooled SMTP transport so every email does not pay the full
// TCP + STARTTLS + Gmail AUTH handshake. The pool keeps warm connections and
// opens up to maxConnections in parallel for multi-recipient ticket delivery.
let smtpTransport = null;

function smtpSettings() {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || user;
  const secureSetting = process.env.SMTP_SECURE;
  return { host, port, user, pass, from, secureSetting };
}

function getSmtpTransport(cfg) {
  if (smtpTransport) return smtpTransport;
  smtpTransport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secureSetting ? cfg.secureSetting.toLowerCase() === 'true' : cfg.port === 465,
    auth: { user: cfg.user, pass: cfg.pass },
    pool: true,
    maxConnections: 3,
    maxMessages: 200,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  // A pooled connection can go stale after an idle period; let nodemailer recycle it.
  smtpTransport.on('error', (err) => {
    console.error('[smtp] transport error:', err && err.message ? err.message : err);
  });
  return smtpTransport;
}

async function sendEmail(recipient, subject, text, options = {}) {
  const cfg = smtpSettings();

  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    return { ok: false, error: 'SMTP_PORT must be a valid port number' };
  }
  if (cfg.secureSetting && !['true', 'false'].includes(cfg.secureSetting.toLowerCase())) {
    return { ok: false, error: 'SMTP_SECURE must be true or false' };
  }
  if (!cfg.host || !cfg.user || !cfg.pass || !cfg.from) {
    return {
      ok: false,
      error: 'Email is not configured (set SMTP_HOST, SMTP_USER and SMTP_PASS; SMTP_FROM is optional)',
    };
  }

  try {
    const transport = getSmtpTransport(cfg);
    const message = { from: cfg.from, to: recipient, subject, text };
    if (options.html) message.html = options.html;
    if (Array.isArray(options.attachments) && options.attachments.length) message.attachments = options.attachments;
    const info = await transport.sendMail(message);
    return { ok: true, messageId: info.messageId || null };
  } catch (err) {
    return { ok: false, error: `SMTP email request failed: ${err.message || String(err)}` };
  }
}

async function sendWhatsApp(number, parameterValues) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME;
  const language = process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US';
  const version = process.env.WHATSAPP_API_VERSION || 'v22.0';
  if (!token || !phoneNumberId || !templateName) {
    return {
      ok: false,
      error: 'WhatsApp is not configured (set WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_TEMPLATE_NAME)',
    };
  }
  if (!/^v\d+\.\d+$/.test(version)) {
    return { ok: false, error: 'WHATSAPP_API_VERSION must use the Meta version format, e.g. v22.0' };
  }
  try {
    const res = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: number.replace(/^\+/, ''),
        type: 'template',
        template: {
          name: templateName,
          language: { code: language },
          components: [{
            type: 'body',
            parameters: parameterValues.map((value) => ({ type: 'text', text: String(value) })),
          }],
        },
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, error: `WhatsApp service returned HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `WhatsApp request failed: ${err.message || String(err)}` };
  }
}

function claimDelivery(ticketId, channel, recipient, eventKey) {
  const result = db.prepare(
    `INSERT OR IGNORE INTO external_message_deliveries (ticket_id, channel, recipient, event_key, status, created_at)
     VALUES (?, ?, ?, ?, 'pending', ?)`
  ).run(ticketId, channel, recipient, eventKey, now());
  return result.changes ? Number(result.lastInsertRowid) : null;
}

function finishDelivery(deliveryId, result) {
  db.prepare(
    `UPDATE external_message_deliveries SET status = ?, error = ?, created_at = ? WHERE id = ?`
  ).run(result.ok ? 'ok' : 'failed', result.ok ? null : result.error, now(), deliveryId);
}

function descriptionToPlainText(value) {
  const raw = String(value || '');
  if (!/<[a-z][\s\S]*>/i.test(raw)) return raw;
  return raw
    .replace(/<img\b[^>]*>/gi, '[pasted image]')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function buildTicketMessage(ticket, status) {
  const description = descriptionToPlainText(ticket.description) || '(none)';
  return [
    `Ticket: ${ticket.number}`,
    `Title: ${ticket.title}`,
    `Description: ${description}`,
    `Severity: ${ticket.severity} (${SEV_LABELS[ticket.severity] || ticket.severity})`,
    `Site: ${ticket.dataCentreName || '(none)'}`,
    `Created by: ${ticket.createdByName || '(unknown)'}`,
    `Assigned: ${ticket.assigneeNames.length ? ticket.assigneeNames.join(', ') : '(unassigned)'}`,
    `Date/Time: ${ticket.dateTime || now()}`,
    `Current status: ${status || ticket.status || 'Open'}`,
  ].join('\n');
}

function ticketOutboundContext(ticketId) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) return null;
  const assigneeRows = db.prepare(
    'SELECT u.name FROM ticket_assignees ta JOIN users u ON u.id = ta.user_id WHERE ta.ticket_id = ?'
  ).all(ticketId);
  const dcRow = ticket.data_centre_id
    ? db.prepare('SELECT name FROM data_centres WHERE id = ?').get(ticket.data_centre_id)
    : null;
  const creatorRow = ticket.created_by
    ? db.prepare('SELECT name FROM users WHERE id = ?').get(ticket.created_by)
    : null;
  return {
    number: ticket.number,
    title: ticket.title,
    description: descriptionToPlainText(ticket.description) || '',
    severity: ticket.severity,
    status: ticket.status,
    dataCentreName: dcRow ? dcRow.name : null,
    createdByName: creatorRow ? creatorRow.name : null,
    assigneeNames: assigneeRows.map((row) => row.name),
    dateTime: ticket.created_at,
    emailRecipients: ticket.email_recipients ? JSON.parse(ticket.email_recipients) : [],
    whatsappNumbers: ticket.whatsapp_recipients
      ? JSON.parse(ticket.whatsapp_recipients)
      : (ticket.whatsapp_number ? [ticket.whatsapp_number] : []),
  };
}

function whatsappTemplateParameterValues(ticket, status) {
  return [
    ticket.number,
    ticket.title,
    descriptionToPlainText(ticket.description) || '(none)',
    `${ticket.severity} (${SEV_LABELS[ticket.severity] || ticket.severity})`,
    ticket.dataCentreName || '(none)',
    ticket.createdByName || '(unknown)',
    ticket.assigneeNames.length ? ticket.assigneeNames.join(', ') : '(unassigned)',
    ticket.dateTime || now(),
    status || ticket.status || 'Open',
  ];
}

function lastDelivery(ticketId, eventKey, channel, recipient) {
  return db.prepare(
    `SELECT id, status FROM external_message_deliveries
     WHERE ticket_id = ? AND event_key = ? AND channel = ? AND recipient = ?
     ORDER BY id DESC LIMIT 1`
  ).get(ticketId, eventKey, channel, recipient);
}

async function deliverTicketOutbound(ticketId, { eventKey = 'created', status, retryFailedOnly = false } = {}) {
  const ticket = ticketOutboundContext(ticketId);
  if (!ticket) return { emails: [], whatsapp: null, eventKey };

  const results = { emails: [], whatsapp: null, eventKey };
  const emailRecipients = [...new Map(
    ticket.emailRecipients.filter(isEmail).map((address) => [address.toLowerCase(), address])
  ).values()];
  const message = buildTicketMessage(ticket, status);
  // Claim every recipient up front (synchronous DB writes), then send in
  // parallel through the pooled transport instead of one slow handshake at a time.
  const emailJobs = [];
  for (const recipient of emailRecipients) {
    const previous = lastDelivery(ticketId, eventKey, 'email', recipient);
    if (previous && (!retryFailedOnly || previous.status !== 'failed')) continue;
    if (retryFailedOnly && !previous) continue;
    const deliveryId = claimDelivery(ticketId, 'email', recipient, eventKey);
    if (deliveryId) emailJobs.push({ recipient, deliveryId });
  }
  await Promise.all(emailJobs.map(async ({ recipient, deliveryId }) => {
    const result = await sendEmail(recipient, `NOC Desk - Ticket ${ticket.number}`, message);
    finishDelivery(deliveryId, result);
    results.emails.push({ recipient, ok: result.ok, error: result.ok ? null : result.error });
  }));

  for (const number of [...new Set(ticket.whatsappNumbers.filter(isWhatsappNumber))]) {
    const previous = lastDelivery(ticketId, eventKey, 'whatsapp', number);
    if (previous && (!retryFailedOnly || previous.status !== 'failed')) continue;
    if (retryFailedOnly && !previous) continue;
    const deliveryId = claimDelivery(ticketId, 'whatsapp', number, eventKey);
    if (deliveryId) {
      const result = await sendWhatsApp(number, whatsappTemplateParameterValues(ticket, status));
      finishDelivery(deliveryId, result);
      if (!results.whatsapp) results.whatsapp = [];
      results.whatsapp.push({
        number,
        ok: result.ok,
        error: result.ok ? null : result.error,
      });
    }
  }
  return results;
}

module.exports = {
  isEmail,
  isWhatsappNumber,
  sendEmail,
  sendWhatsApp,
  buildTicketMessage,
  deliverTicketOutbound,
};
