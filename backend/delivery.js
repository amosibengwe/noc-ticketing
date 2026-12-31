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

async function sendEmail(recipient, subject, text, options = {}) {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || user;
  const secureSetting = process.env.SMTP_SECURE;

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'SMTP_PORT must be a valid port number' };
  }
  if (secureSetting && !['true', 'false'].includes(secureSetting.toLowerCase())) {
    return { ok: false, error: 'SMTP_SECURE must be true or false' };
  }
  if (!host || !user || !pass || !from) {
    return {
      ok: false,
      error: 'Email is not configured (set SMTP_HOST, SMTP_USER and SMTP_PASS; SMTP_FROM is optional)',
    };
  }

  let transport;
  try {
    transport = nodemailer.createTransport({
      host,
      port,
      secure: secureSetting ? secureSetting.toLowerCase() === 'true' : port === 465,
      auth: { user, pass },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
    const message = { from, to: recipient, subject, text };
    if (options.html) message.html = options.html;
    if (Array.isArray(options.attachments) && options.attachments.length) message.attachments = options.attachments;
    await transport.sendMail(message);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `SMTP email request failed: ${err.message || String(err)}` };
  } finally {
    if (transport) transport.close();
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
  for (const recipient of emailRecipients) {
    const previous = lastDelivery(ticketId, eventKey, 'email', recipient);
    if (previous && (!retryFailedOnly || previous.status !== 'failed')) continue;
    if (retryFailedOnly && !previous) continue;
    const deliveryId = claimDelivery(ticketId, 'email', recipient, eventKey);
    if (!deliveryId) continue;
    const result = await sendEmail(recipient, `NOC Desk - Ticket ${ticket.number}`, message);
    finishDelivery(deliveryId, result);
    results.emails.push({ recipient, ok: result.ok, error: result.ok ? null : result.error });
  }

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
