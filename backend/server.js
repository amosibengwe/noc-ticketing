/* ============================================================
   NOC Desk backend - REST API + static GUI server
   Centralized multi-user NOC ticketing with RBAC, audit log,
   data-centre scoping and the AIVA integration.
   ============================================================ */

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const {
  db, now, newId, tx, audit, getSetting, setSetting,
  hashPassword, verifyPassword, createSetupToken, hashToken, DATA_DIR,
} = require('./db');
const {
  createSession, cookieOptions, destroySession, attachUser, requireAuth, requireRole,
  isAdmin, ADMIN_ROLES, accessibleDataCentreIds, canAccessDataCentre, canSeeTicket,
  canWorkOnTicket, validatePassword, isRateLimited, recordFailure, clearFailures,
} = require('./auth');
const aiva = require('./aiva');
const delivery = require('./delivery');
const push = require('./push');
const callsModule = require('./calls');
const reportShareRouter = require('./reportShare');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.join(__dirname, '..');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8mb' }));

const mobileApiUrl = process.env.NOC_SERVER_URL ? new URL(process.env.NOC_SERVER_URL) : null;
if (mobileApiUrl && (mobileApiUrl.protocol !== 'https:' || mobileApiUrl.username || mobileApiUrl.password)) {
  throw new Error('NOC_SERVER_URL must be an HTTPS URL without embedded credentials');
}
const connectSources = ["'self'", ...(mobileApiUrl ? [mobileApiUrl.origin] : [])].join(' ');

const nativeAppOrigins = new Set(
  (process.env.NOC_CORS_ORIGINS || 'https://localhost,capacitor://localhost')
    .split(',').map((origin) => origin.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  if (origin && nativeAppOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With, Idempotency-Key');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') return res.status(204).end();
  }
  next();
});

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src ${connectSources}; frame-ancestors 'none'`
  );
  next();
});

app.use(attachUser);

// CSRF: state-changing requests require the app header; cross-origin app
// requests can send it only after the allowlisted CORS preflight above.
app.use((req, res, next) => {
  // Meta WhatsApp webhook calls back without the app's CSRF header.
  const isWhatsAppWebhook = req.path === '/api/whatsapp/webhook';
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isWhatsAppWebhook) {
    if (req.headers['x-requested-with'] !== 'noc-desk') {
      return res.status(403).json({ error: 'Missing CSRF header' });
    }
  }
  next();
});

const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const USER_ROLES = ['super_admin', 'admin', 'noc_operator', 'technician', 'management', 'customer', 'client', 'supervisor'];
const STATUSES = ['Open', 'Pending close', 'Pending reminder', 'Closed'];
const SEVERITY_LABELS = { P1: 'Critical', P2: 'Urgent', P3: 'Warning', P4: 'Event' };

/* ---------- attachment storage ---------- */

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_FILES = 5;
const MAX_BATCH_BYTES = 25 * 1024 * 1024;
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_ATTACHMENT_BYTES, files: MAX_BATCH_FILES } });
const ANDROID_RELEASE_DIR = path.join(DATA_DIR, 'android-releases');
const ANDROID_RELEASE_METADATA = path.join(ANDROID_RELEASE_DIR, 'latest.json');
const MAX_ANDROID_APK_BYTES = 100 * 1024 * 1024;
fs.mkdirSync(ANDROID_RELEASE_DIR, { recursive: true });
const androidReleaseUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ANDROID_APK_BYTES, files: 1 },
});

function readAndroidRelease() {
  try {
    return JSON.parse(fs.readFileSync(ANDROID_RELEASE_METADATA, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const ATTACHMENT_MIMES = {
  '.pdf': new Set(['application/pdf']),
  '.doc': new Set(['application/msword', 'application/octet-stream']),
  '.docx': new Set(['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip']),
  '.xls': new Set(['application/vnd.ms-excel', 'application/octet-stream']),
  '.xlsx': new Set(['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip']),
  '.txt': new Set(['text/plain']),
  '.jpg': new Set(['image/jpeg']),
  '.jpeg': new Set(['image/jpeg']),
  '.png': new Set(['image/png']),
  '.webp': new Set(['image/webp']),
  '.gif': new Set(['image/gif']),
};

function safeExtension(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

function validateAttachment(file) {
  const ext = safeExtension(file.originalname);
  const mime = String(file.mimetype || '').toLowerCase();
  if (!ATTACHMENT_MIMES[ext] || !ATTACHMENT_MIMES[ext].has(mime)) return 'File extension and MIME type are not supported';
  const data = file.buffer;
  if (['.jpg', '.jpeg'].includes(ext) && !(data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)) return 'File content does not match its image type';
  if (ext === '.png' && !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'File content does not match its image type';
  if (ext === '.webp' && !(data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP')) return 'File content does not match its image type';
  if (ext === '.gif' && !['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'File content does not match its image type';
  if (ext === '.pdf' && !data.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'File content does not match its document type';
  if (['.doc', '.xls'].includes(ext) && !data.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return 'File content does not match its document type';
  if (['.docx', '.xlsx'].includes(ext) && !(data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && [0x03, 0x05, 0x07].includes(data[2]) && [0x04, 0x06, 0x08].includes(data[3]))) return 'File content does not match its document type';
  if (ext === '.txt') {
    try {
      if (data.includes(0)) return 'Text files cannot contain binary data';
      new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch (_) { return 'Text file must use UTF-8 encoding'; }
  }
  return null;
}

/* ============================================================
   serializers
   ============================================================ */

function dcRow(row) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    location: row.location || '',
    description: row.description || '',
    status: row.status,
    aivaSiteId: row.aiva_site_id || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function userRow(row) {
  if (!row) return null;
  const accountStatus = row.account_status || (row.active ? 'Active' : 'Inactive');
  return {
    id: row.id,
    name: row.name,
    username: row.username || '',
    email: row.email,
    role: row.role,
    active: Boolean(row.active) && accountStatus === 'Active',
    accountStatus,
    availability: row.availability === 'onsite' ? 'ONSITE' : 'OFFSITE',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at,
    lastShiftStartedAt: row.last_shift_started_at || null,
    lastShiftEndedAt: row.last_shift_ended_at || null,
    mustSetup: row.role !== 'supervisor' && !row.password_hash,
    mustChangePassword: Boolean(row.must_change_password),
    whatsapp: row.whatsapp || null,
    dataCentreIds: db.prepare('SELECT data_centre_id FROM user_data_centres WHERE user_id = ?')
      .all(row.id).map((r) => r.data_centre_id),
  };
}

function actorRef(user) {
  return { id: user.id, name: user.name };
}

const sseClients = new Map();

function publishNotification(row) {
  if (!row) return;
  const payload = JSON.stringify({
    id: row.id, ticketId: row.ticket_id, activityId: row.activity_id || null,
    type: row.type, title: row.title, body: row.body, readAt: row.read_at, ts: row.created_at,
  });
  for (const res of sseClients.get(row.user_id) || []) {
    try { res.write(`event: notification\ndata: ${payload}\n\n`); } catch (_) { /* client disconnected */ }
  }
}

function ticketConversationParticipants(ticketId, senderId) {
  const ticket = db.prepare('SELECT created_by, assignee_id FROM tickets WHERE id = ?').get(ticketId);
  const assignees = db.prepare('SELECT user_id FROM ticket_assignees WHERE ticket_id = ?').all(ticketId)
    .map((row) => row.user_id);
  const messageAuthors = db.prepare(
    `SELECT DISTINCT actor_id AS user_id FROM ticket_activity
     WHERE ticket_id = ? AND actor_id IS NOT NULL AND type IN ('note', 'attachment')`
  ).all(ticketId).map((row) => row.user_id);
  const subscribers = db.prepare('SELECT user_id FROM ticket_subscriptions WHERE ticket_id = ?').all(ticketId)
    .map((row) => row.user_id);
  return [...new Set([
    ticket?.created_by,
    ticket?.assignee_id,
    ...assignees,
    ...messageAuthors,
    ...subscribers,
  ].filter((userId) => userId && userId !== senderId))];
}

function addActivity(ticketId, actor, type, text, message, {
  excludeNotificationUserIds = [], replyToActivityId = null, idempotencyKey = null, conversationMessage = false,
} = {}) {
  if (idempotencyKey) {
    const existing = db.prepare(
      'SELECT id FROM ticket_activity WHERE ticket_id = ? AND idempotency_key = ?'
    ).get(ticketId, idempotencyKey);
    if (existing) return Number(existing.id);
  }
  const result = db.prepare(
    `INSERT INTO ticket_activity (ticket_id, actor_id, actor_name, type, text, message, reply_to_activity_id, idempotency_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(ticketId, actor ? actor.id : null, actor ? actor.name : 'system', type, text, message || null,
    replyToActivityId, idempotencyKey, now());
  const activityId = Number(result.lastInsertRowid);

  const ticket = db.prepare('SELECT number, title FROM tickets WHERE id = ?').get(ticketId);
  if (conversationMessage && (type === 'note' || type === 'attachment')) {
    const mentionedUsers = findMentionedUsers([text, message].filter(Boolean).join('\n'))
      .filter((u) => !actor || u.id !== actor.id);
    const mentionedIds = new Set(mentionedUsers.map((u) => u.id));
    if (mentionedUsers.length) {
      const excerpt = String(message || text).trim();
      notify(mentionedUsers.map((u) => u.id), ticketId, 'mention',
        `You were mentioned in ${ticket ? ticket.number : `ticket ${ticketId}`}`,
        `${actor ? actor.name : 'System'} mentioned you in ${ticket ? ticket.number : `ticket ${ticketId}`}: ${excerpt}`,
        activityId, null, idempotencyKey);
    }

    const recipients = ticketConversationParticipants(ticketId, actor ? actor.id : null)
      .filter((userId) => !mentionedIds.has(userId));
    if (recipients.length) {
      const preview = String(message || text).trim().slice(0, 160);
      notify(recipients, ticketId, 'reply',
        `${actor ? actor.name : 'System'} sent a message in ${ticket ? ticket.number : `ticket ${ticketId}`}`,
        `${preview}${preview.length === 160 ? '…' : ''}`, activityId, null, idempotencyKey);
    }
  } else {
    // Live updates for subscribers and recognized mentions on non-message activity.
    const mentionedUsers = findMentionedUsers([text, message].filter(Boolean).join('\n'))
      .filter((u) => !actor || u.id !== actor.id);
    const mentionIds = mentionedUsers.map((u) => u.id);
    const excluded = new Set([actor ? actor.id : '', ...excludeNotificationUserIds, ...mentionIds]);
    const subscribers = db.prepare('SELECT user_id FROM ticket_subscriptions WHERE ticket_id = ?').all(ticketId)
      .map((s) => s.user_id).filter((id) => !excluded.has(id));
    if (subscribers.length) {
      notify(subscribers, ticketId, 'ticket_activity',
        `Update: ${ticket ? ticket.number : ticketId}`,
        `${actor ? actor.name : 'System'}: ${text}`, activityId);
    }
    if (mentionedUsers.length) {
      const excerpt = String(message || text).trim();
      notify(mentionIds, ticketId, 'mention', `You were mentioned in ${ticket ? ticket.number : `ticket ${ticketId}`}`,
        `${actor ? actor.name : 'System'} mentioned you in ${ticket ? ticket.number : `ticket ${ticketId}`}: ${excerpt}`, activityId);
    }
  }
  return activityId;
}

function userExists(userId) {
  return Boolean(userId && db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId));
}

// The person who created/assigned the ticket is its reviewer. New tickets store
// tickets.created_by, while older or imported rows may only carry the actor in
// their creation/assignment activity. Resolve both so every creator/technician
// pair follows the same closure workflow.
function ticketCreatorId(ticketOrId) {
  const ticket = typeof ticketOrId === 'object' && ticketOrId
    ? ticketOrId
    : db.prepare('SELECT id, created_by FROM tickets WHERE id = ?').get(ticketOrId);
  if (!ticket) return null;
  if (ticket.created_by && userExists(ticket.created_by)) return ticket.created_by;

  const actor = db.prepare(
    `SELECT actor_id FROM ticket_activity
     WHERE ticket_id = ? AND actor_id IS NOT NULL AND actor_id != ''
     ORDER BY CASE
       WHEN type = 'create' THEN 0
       WHEN type = 'status' AND text LIKE 'Assigned to %' THEN 1
       WHEN type = 'status' AND text LIKE 'State changed %' THEN 2
       ELSE 3
     END, id ASC
     LIMIT 1`
  ).get(ticket.id);
  return actor?.actor_id && userExists(actor.actor_id) ? actor.actor_id : null;
}

function promoteClosureRequestOnReviewOpen(user, ticketId) {
  const ticket = db.prepare(
    `SELECT id, number, status, created_by, close_requested_at FROM tickets WHERE id = ?`
  ).get(ticketId);
  if (!ticket || ticketCreatorId(ticket) !== user.id || ticket.status !== 'Open' || !ticket.close_requested_at) return false;

  const timestamp = now();
  db.prepare(
    `UPDATE tickets SET status = 'Pending close', resolved_at = COALESCE(resolved_at, ?),
       close_requested_at = NULL, close_requested_by = NULL, pending_until = NULL, updated_at = ? WHERE id = ?`
  ).run(timestamp, timestamp, ticketId);
  addActivity(ticketId, user, 'status', 'State changed Open → Pending close after creator opened closure review');
  audit(actorRef(user), 'ticket.close_review.open', 'ticket', ticketId, { number: ticket.number }, null);
  return true;
}

function notify(userIds, ticketId, type, title, body, activityId = null, extraIdempotencyKey = null, legacyIdempotencyKey = null) {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO notifications (user_id, ticket_id, activity_id, type, title, body, idempotency_key, read_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`
  );
  const key = legacyIdempotencyKey || extraIdempotencyKey;
  for (const userId of [...new Set(userIds.filter(Boolean))]) {
    const changes = stmt.run(userId, ticketId == null ? null : ticketId, activityId,
      type, title, body || null, key, now()).changes;
    if (changes) {
      const row = activityId
        ? db.prepare('SELECT * FROM notifications WHERE user_id = ? AND activity_id = ?').get(userId, activityId)
        : db.prepare('SELECT * FROM notifications WHERE user_id = ? AND type = ? ORDER BY id DESC LIMIT 1').get(userId, type);
      publishNotification(row);
      if (row) {
        push.sendNotification(db, row).catch((error) => {
          console.error(`[push] Notification processing failed for notification ${row.id}: ${error.code || 'unknown error'}`);
        });
      }
    }
  }
}

function assigneesOf(ticketId) {
  return db.prepare(
    `SELECT u.id, u.name, u.email, u.availability, u.role
     FROM ticket_assignees ta JOIN users u ON u.id = ta.user_id
     WHERE ta.ticket_id = ? ORDER BY u.name`
  ).all(ticketId);
}

function setAssignees(ticketId, userIds) {
  db.prepare('DELETE FROM ticket_assignees WHERE ticket_id = ?').run(ticketId);
  const ins = db.prepare('INSERT OR IGNORE INTO ticket_assignees (ticket_id, user_id) VALUES (?, ?)');
  for (const id of [...new Set(userIds)]) ins.run(ticketId, id);
  db.prepare('UPDATE tickets SET assignee_id = ? WHERE id = ?').run(userIds[0] || null, ticketId);
}

function parseEmailRecipients(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function ticketHasOutboundRecipients(ticketId) {
  const row = db.prepare('SELECT email_recipients, whatsapp_number, whatsapp_recipients FROM tickets WHERE id = ?').get(ticketId);
  if (!row) return false;
  const emails = row.email_recipients ? JSON.parse(row.email_recipients) : [];
  const whatsapp = row.whatsapp_recipients ? JSON.parse(row.whatsapp_recipients) : [];
  return emails.length > 0 || whatsapp.length > 0 || Boolean(row.whatsapp_number);
}

function ticketDeliverySummary(ticketId, eventKey) {
  const rows = db.prepare(
    `SELECT d.channel, d.recipient, d.status, d.error
     FROM external_message_deliveries d
     WHERE d.ticket_id = ? AND d.event_key = ?
       AND d.id = (
         SELECT MAX(latest.id) FROM external_message_deliveries latest
         WHERE latest.ticket_id = d.ticket_id AND latest.event_key = d.event_key
           AND latest.channel = d.channel AND latest.recipient = d.recipient
       )`
  ).all(ticketId, eventKey).filter((row) => row.status !== 'pending');
  return {
    eventKey,
    emails: rows.filter((row) => row.channel === 'email').map((row) => ({
      recipient: row.recipient, ok: row.status === 'ok', error: row.error,
    })),
    whatsapp: rows.filter((row) => row.channel === 'whatsapp').map((row) => ({
      number: row.recipient, ok: row.status === 'ok', error: row.error,
    })),
  };
}

function ticketPublic(row, { withActivity = false } = {}) {
  const creatorId = row.created_by || ticketCreatorId(row);
  const creatorName = row.created_by_name
    || (creatorId ? db.prepare('SELECT name FROM users WHERE id = ?').get(creatorId)?.name : null)
    || null;
  const t = {
    id: row.id,
    number: row.number,
    title: row.title,
    description: row.description,
    system: row.system,
    category: row.category,
    location: row.location,
    impact: row.impact,
    severity: row.severity,
    status: row.status,
    closeRequestPending: Boolean(row.close_requested_at),
    pendingUntil: row.pending_until || null,
    source: row.source,
    team: row.team,
    dataCentreId: row.data_centre_id,
    dataCentreName: row.data_centre_name || null,
    dataCentreCode: row.data_centre_code || null,
    createdBy: creatorId,
    createdByName: creatorName,
    assigneeId: row.assignee_id,
    assigneeName: row.assignee_name || null,
    aivaAlarmId: row.aiva_alarm_id || null,
    detectedAt: row.detected_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    acknowledgedAt: row.acknowledged_at,
    resolvedAt: row.resolved_at,
    closedAt: row.closed_at,
    resolutionNotes: row.resolution_notes || '',
    emailRecipients: parseEmailRecipients(row.email_recipients),
    whatsappNumber: row.whatsapp_number || null,
    whatsappNumbers: row.whatsapp_recipients ? JSON.parse(row.whatsapp_recipients) : (row.whatsapp_number ? [row.whatsapp_number] : []),
    supervisorId: row.supervisor_id || null,
    assignees: assigneesOf(row.id),
    taggedUsers: db.prepare(
      `SELECT u.id, u.name, u.role FROM ticket_user_tags tt JOIN users u ON u.id = tt.user_id
       WHERE tt.ticket_id = ? ORDER BY u.name`
    ).all(row.id),
  };
  if (withActivity) {
    const attachments = db.prepare('SELECT * FROM attachments WHERE ticket_id = ?').all(row.id);
    t.activity = db.prepare(
      `SELECT ta.*, u.role AS actor_role
       FROM ticket_activity ta LEFT JOIN users u ON u.id = ta.actor_id
       WHERE ta.ticket_id = ? ORDER BY ta.id`
    ).all(row.id).map((a) => ({
      id: a.id, actorId: a.actor_id, actor: a.actor_name, role: a.actor_role || 'system',
      type: a.type, text: a.text, message: a.message, replyToActivityId: a.reply_to_activity_id || null, ts: a.created_at,
      attachments: attachments.filter((x) => x.activity_id === a.id)
        .map((x) => ({ id: x.id, filename: x.filename, mime: x.mime, size: x.size, uploadedBy: x.uploaded_by })),
    }));
  }
  return t;
}

const TICKET_SELECT = `
  SELECT t.*, dc.name AS data_centre_name, dc.code AS data_centre_code,
         cu.name AS created_by_name, au.name AS assignee_name
  FROM tickets t
  LEFT JOIN data_centres dc ON dc.id = t.data_centre_id
  LEFT JOIN users cu ON cu.id = t.created_by
  LEFT JOIN users au ON au.id = t.assignee_id
`;

function getTicketRow(id) {
  return db.prepare(`${TICKET_SELECT} WHERE t.id = ?`).get(id);
}

function nextTicketNumber() {
  const prefix = `NOC-${new Date().getFullYear()}-`;
  const row = db.prepare('SELECT number FROM tickets WHERE number LIKE ? ORDER BY number DESC LIMIT 1').get(`${prefix}%`);
  const seq = row ? Number(row.number.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(seq).padStart(4, '0')}`;
}

function ticketScopeClause(user, alias = 't') {
  if (isAdmin(user)) return { sql: '1=1', params: [] };
  if (user.role === 'noc_operator' || user.role === 'management') {
    const ids = accessibleDataCentreIds(user);
    if (!ids.length) return { sql: '1=0', params: [] };
    return { sql: `${alias}.data_centre_id IN (${ids.map(() => '?').join(',')})`, params: ids };
  }
  if (user.role === 'technician') {
    return { sql: `(${alias}.assignee_id = ? OR EXISTS (SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id = ${alias}.id AND ta.user_id = ?))`, params: [user.id, user.id] };
  }
  // Customer / Client: no ticket access yet.
  return { sql: '1=0', params: [] };
}

function slaPerformanceForUser(user) {
  const scope = ticketScopeClause(user, 't');
  const rows = db.prepare(
    `SELECT t.id, t.number, t.title, t.severity, t.status, t.created_at, t.resolved_at, dc.name AS data_centre_name
     FROM tickets t LEFT JOIN data_centres dc ON dc.id = t.data_centre_id
     WHERE (${scope.sql}) AND t.resolved_at IS NOT NULL ORDER BY t.resolved_at DESC`
  ).all(...scope.params);
  const policy = getSetting('sla', {});
  const tickets = rows.map((row) => {
    const elapsedMs = Math.max(0, new Date(row.resolved_at).getTime() - new Date(row.created_at).getTime());
    const durationMinutes = Math.round(elapsedMs / 60000);
    const resolveMinutes = Number(policy[row.severity]?.resolve);
    const withinSla = Number.isFinite(resolveMinutes) && durationMinutes <= resolveMinutes;
    return {
      id: row.id, number: row.number, title: row.title, severity: row.severity, status: row.status,
      dataCentreName: row.data_centre_name || '–', createdAt: row.created_at, resolvedAt: row.resolved_at,
      durationMinutes, targetMinutes: Number.isFinite(resolveMinutes) ? resolveMinutes : null, withinSla,
    };
  });
  const met = tickets.filter((ticket) => ticket.withinSla).length;
  const durationTotalMs = rows.reduce((sum, row) => sum + Math.max(0, new Date(row.resolved_at).getTime() - new Date(row.created_at).getTime()), 0);
  const bySeverity = ['P1', 'P2', 'P3', 'P4'].map((severity) => {
    const items = tickets.filter((ticket) => ticket.severity === severity);
    const countMet = items.filter((ticket) => ticket.withinSla).length;
    return {
      severity, label: SEVERITY_LABELS[severity], resolved: items.length, met: countMet,
      compliancePct: items.length ? Math.round((countMet / items.length) * 100) : null,
      targetMinutes: Number(policy[severity]?.resolve) || null,
    };
  });
  return {
    summary: {
      resolvedTotal: tickets.length, met,
      compliancePct: tickets.length ? Math.round((met / tickets.length) * 100) : null,
      mttrMinutes: tickets.length ? Math.round(durationTotalMs / tickets.length / 60000) : null,
    },
    bySeverity,
    tickets: tickets.slice(0, 200),
    policy,
  };
}

/* ============================================================
   Activity report (operator report + email to supervisors/PM)
   ============================================================ */

function parseReportBoundary(value, endOfDay = false) {
  const raw = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return new Date(`${raw}T${endOfDay ? '23:59:59.999' : '00:00:00'}`);
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function reportDateBoundaries(from, to) {
  const today = new Date().toISOString().slice(0, 10);
  let start = parseReportBoundary(from, false);
  let end = parseReportBoundary(to, true);
  if (!start && !end) {
    start = new Date(`${today}T00:00:00`);
    end = new Date(`${today}T23:59:59.999`);
  } else if (!start) {
    start = new Date(end);
    start.setHours(0, 0, 0, 0);
  } else if (!end) {
    end = new Date(start);
    end.setHours(23, 59, 59, 999);
  }
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start.getTime() >= end.getTime()) {
    const err = new Error('Invalid report period (check date and shift start/end times)');
    err.status = 400;
    throw err;
  }
  return { start: start.toISOString(), end: end.toISOString() };
}

function activityReportForUser(user, { from, to, label } = {}) {
  const boundaries = reportDateBoundaries(from, to);
  const dayOf = (value, iso) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? String(value) : String(iso).slice(0, 10));
  const fromDay = dayOf(from, boundaries.start);
  const toDay = dayOf(to, boundaries.end);
  const range = {
    from: fromDay,
    to: toDay,
    start: boundaries.start,
    end: boundaries.end,
    fromIso: boundaries.start,
    toIso: boundaries.end,
    label: String(label || '').trim().slice(0, 160) || `${fromDay} to ${toDay}`,
  };
  const scope = ticketScopeClause(user, 't');
  const rows = db.prepare(
    `${TICKET_SELECT} WHERE (${scope.sql}) AND t.created_at >= ? AND t.created_at <= ? ORDER BY t.created_at DESC`
  ).all(...scope.params, boundaries.start, boundaries.end);

  const policy = getSetting('sla', {}) || {};
  const nowMs = Date.now();
  const tickets = rows.map((row) => {
    const t = ticketPublic(row);
    const endIso = t.resolvedAt || t.closedAt || new Date(nowMs).toISOString();
    const createdMs = new Date(t.createdAt).getTime();
    const endMs = new Date(endIso).getTime();
    const hoursOpen = Math.max(0, (endMs - createdMs) / 3600000);
    const targetMinutes = Number(policy[t.severity]?.resolve) || null;
    const elapsedMinutes = Math.max(0, (endMs - createdMs) / 60000);
    let slaState = 'none';
    if (targetMinutes) {
      if (t.resolvedAt || t.closedAt) slaState = elapsedMinutes <= targetMinutes ? 'met' : 'breached';
      else slaState = elapsedMinutes <= targetMinutes ? 'on-track' : 'breached';
    }
    t.hoursOpen = Math.round(hoursOpen * 10) / 10;
    t.reportSla = { targetMinutes, elapsedMinutes: Math.round(elapsedMinutes), state: slaState };
    return t;
  });

  const bySeverity = { P1: 0, P2: 0, P3: 0, P4: 0 };
  const creatorMap = new Map();
  let openNow = 0;
  let pendingClose = 0;
  let closed = 0;
  let slaMet = 0;
  let slaBreached = 0;
  let slaOnTrack = 0;
  let hoursTotal = 0;
  for (const t of tickets) {
    bySeverity[t.severity] = (bySeverity[t.severity] || 0) + 1;
    if (t.status === 'Closed') closed += 1;
    else if (t.status === 'Pending close') pendingClose += 1;
    else openNow += 1;
    if (t.reportSla.state === 'met') slaMet += 1;
    else if (t.reportSla.state === 'on-track') slaOnTrack += 1;
    else if (t.reportSla.state === 'breached') slaBreached += 1;
    hoursTotal += t.hoursOpen;

    const creatorName = t.createdByName || 'Unknown operator';
    const creator = creatorMap.get(creatorName) || { name: creatorName, opened: 0, closed: 0, hours: 0 };
    creator.opened += 1;
    if (t.status === 'Closed') creator.closed += 1;
    creator.hours += t.hoursOpen;
    creatorMap.set(creatorName, creator);
  }
  const byCreator = [...creatorMap.values()]
    .map((c) => ({ ...c, hours: Math.round(c.hours * 10) / 10 }))
    .sort((a, b) => b.opened - a.opened || a.name.localeCompare(b.name));
  const slaDecided = slaMet + slaBreached;
  return {
    kind: 'activity',
    generatedAt: now(),
    generatedByName: user.name || '',
    range,
    summary: {
      opened: tickets.length,
      openNow,
      pendingClose,
      closed,
      bySeverity,
      slaMet,
      slaBreached,
      slaOnTrack,
      slaPct: slaDecided ? Math.round((slaMet / slaDecided) * 100) : null,
      hoursTotal: Math.round(hoursTotal * 10) / 10,
      avgHours: tickets.length ? Math.round((hoursTotal / tickets.length) * 10) / 10 : 0,
      byCreator,
    },
    tickets,
  };
}

function reportEsc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function reportSlaText(t) {
  const state = t.reportSla?.state;
  if (state === 'met') return 'Met';
  if (state === 'on-track') return 'On track';
  if (state === 'breached') return 'Breached';
  return '–';
}

function reportAssigneeText(t) {
  const names = (t.assignees || []).map((a) => a.name).filter(Boolean);
  if (names.length) return names.join(', ');
  return t.assigneeName || 'Unassigned';
}

function activityReportText(report, { note = '' } = {}) {
  const s = report.summary;
  const period = report.range.label || `${report.range.from} → ${report.range.to}`;
  const lines = [
    `NOC SHIFT ACTIVITY REPORT (${period})`,
    `Generated: ${report.generatedAt}${report.generatedByName ? ` by ${report.generatedByName}` : ''}`,
    '',
    `Opened: ${s.opened} | Open: ${s.openNow} | Pending close: ${s.pendingClose} | Closed: ${s.closed}`,
    `Severity - P1 Critical: ${s.bySeverity.P1}, P2 Urgent: ${s.bySeverity.P2}, P3 Warning: ${s.bySeverity.P3}, P4 Event: ${s.bySeverity.P4}`,
    `SLA met: ${s.slaMet} | Breached: ${s.slaBreached} | On track: ${s.slaOnTrack}${s.slaPct != null ? ` | Compliance: ${s.slaPct}%` : ''}`,
    `Total open hours: ${s.hoursTotal}h | Average: ${s.avgHours}h`,
  ];
  if (Array.isArray(s.byCreator) && s.byCreator.length) {
    lines.push('', 'BY OPERATOR (created)');
    for (const c of s.byCreator) {
      lines.push(`- ${c.name}: ${c.opened} ticket${c.opened === 1 ? '' : 's'} (${c.closed} closed, ${c.hours}h total)`);
    }
  }
  if (note && note.trim()) lines.push('', `Note: ${note.trim()}`);
  lines.push('', 'TICKETS', '-------');
  if (!report.tickets.length) lines.push('No tickets opened in this period.');
  for (const t of report.tickets) {
    lines.push(
      [
        t.number,
        `By:${t.createdByName || 'Unknown'}`,
        `[${t.severity}]`,
        t.status,
        `${t.hoursOpen}h`,
        `SLA:${reportSlaText(t)}`,
        t.dataCentreName || '–',
        `Assigned:${reportAssigneeText(t)}`,
        t.title,
      ].join(' | ')
    );
  }
  return lines.join('\n');
}

function activityReportHtml(report, { note = '' } = {}) {
  const s = report.summary;
  const cell = 'padding:8px 10px;border-bottom:1px solid #e2e8f0;font-size:12px;vertical-align:top;';
  const headCell = 'padding:9px 10px;background:#0f2740;color:#e6f1fb;font-size:11px;text-transform:uppercase;letter-spacing:.03em;text-align:left;';
  const cardValues = [
    ['Opened', s.opened], ['Open now', s.openNow], ['Pending close', s.pendingClose], ['Closed', s.closed],
    ['P1 Critical', s.bySeverity.P1], ['P2 Urgent', s.bySeverity.P2], ['P3 Warning', s.bySeverity.P3], ['P4 Event', s.bySeverity.P4],
    ['SLA met', s.slaMet], ['Breached', s.slaBreached], ['On track', s.slaOnTrack],
    ['SLA compliance', s.slaPct == null ? '–' : `${s.slaPct}%`],
    ['Total hours', `${s.hoursTotal}h`], ['Avg hours/ticket', `${s.avgHours}h`],
  ];
  const cardCells = cardValues.map(([label, value]) => `
    <td class="summary-cell" style="padding:6px;width:14.285%;vertical-align:top;">
      <div class="summary-card" style="border:1px solid #dbe4ee;border-radius:10px;padding:10px 12px;background:#f7fafd;box-sizing:border-box;">
        <div class="summary-value" style="font-size:20px;font-weight:700;color:#0f2740;">${reportEsc(value)}</div>
        <div class="summary-label" style="font-size:11px;color:#5b7186;margin-top:2px;">${reportEsc(label)}</div>
      </div>
    </td>`);
  const cardRows = Array.from({ length: Math.ceil(cardValues.length / 7) }, (_, rowIndex) => {
    const start = rowIndex * 7;
    return `<tr>${cardCells.slice(start, start + 7).join('')}</tr>`;
  }).join('');

  const creatorChips = (s.byCreator || []).length ? `
    <div class="creator-panel" style="background:#fff;border-left:1px solid #dbe4ee;border-right:1px solid #dbe4ee;padding:12px 18px 4px;">
      <div style="font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#5b7186;margin-bottom:7px;">Tickets created by operator</div>
      <div>${s.byCreator.map((c) => `
        <span style="display:inline-block;border:1px solid #dbe4ee;background:#f1f7fc;border-radius:999px;padding:5px 12px;margin:0 6px 6px 0;font-size:12px;color:#0f2740;">
          <strong>${reportEsc(c.name)}</strong> · ${c.opened} ticket${c.opened === 1 ? '' : 's'} · ${c.hours}h
        </span>`).join('')}
      </div>
    </div>` : '';

  const rows = report.tickets.length ? report.tickets.map((t) => {
    const slaColor = t.reportSla?.state === 'breached' ? '#b91c1c'
      : t.reportSla?.state === 'met' ? '#15803d'
      : t.reportSla?.state === 'on-track' ? '#0369a1' : '#5b7186';
    return `<tr>
      <td class="ticket-cell" style="${cell}white-space:nowrap;"><span class="mobile-label">Ticket / Opened</span><strong>${reportEsc(t.number)}</strong><br><span style="color:#7a8ca0;font-size:11px;">${reportEsc((t.createdAt || '').replace('T', ' ').slice(0, 16))}</span></td>
      <td class="ticket-cell" style="${cell}white-space:nowrap;"><span class="mobile-label">Created by</span>${reportEsc(t.createdByName || 'Unknown')}</td>
      <td class="ticket-cell" style="${cell}"><span class="mobile-label">Alert / System</span><strong>${reportEsc(t.title)}</strong><br><span style="color:#5b7186;font-size:11px;">${reportEsc(t.system || '')}${t.category ? ` · ${reportEsc(t.category)}` : ''}</span></td>
      <td class="ticket-cell" style="${cell}white-space:nowrap;"><span class="mobile-label">Severity</span>${reportEsc(t.severity)} ${reportEsc(SEVERITY_LABELS[t.severity] || '')}</td>
      <td class="ticket-cell" style="${cell}"><span class="mobile-label">Data centre</span>${reportEsc(t.dataCentreName || '–')}</td>
      <td class="ticket-cell" style="${cell}white-space:nowrap;"><span class="mobile-label">Status</span>${reportEsc(t.status)}</td>
      <td class="ticket-cell" style="${cell}"><span class="mobile-label">Assigned</span>${reportEsc(reportAssigneeText(t))}</td>
      <td class="ticket-cell" style="${cell}text-align:right;white-space:nowrap;"><span class="mobile-label">Hours</span>${reportEsc(t.hoursOpen)}h</td>
      <td class="ticket-cell" style="${cell}white-space:nowrap;color:${slaColor};font-weight:600;"><span class="mobile-label">SLA</span>${reportSlaText(t)}</td>
    </tr>`;
  }).join('') : `<tr><td colspan="9" style="${cell}text-align:center;color:#5b7186;padding:24px;">No tickets opened in this period.</td></tr>`;

  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
    .mobile-label{display:none;mso-hide:all}
    @media only screen and (max-width:600px){
      .report-shell{width:100%!important;max-width:100%!important;padding:8px!important}
      .report-header{padding:16px!important;border-radius:10px 10px 0 0!important}
      .report-header h1{font-size:18px!important}
      .report-range{font-size:14px!important;overflow-wrap:anywhere!important}
      .summary-panel{padding:10px!important}
      .summary-cards,.summary-cards tbody{display:block!important;width:100%!important}
      .summary-cards tr{display:block!important;width:100%!important}
      .summary-cards td.summary-cell{display:inline-block!important;width:50%!important;max-width:50%!important;padding:4px!important;vertical-align:top!important}
      .summary-card{min-width:0!important;padding:8px!important}
      .summary-value{font-size:18px!important;line-height:1.2!important}
      .summary-label{font-size:10px!important}
      .creator-panel{padding:10px!important}
      .ticket-table,.ticket-table tbody{display:block!important;width:100%!important}
      .ticket-table thead{display:none!important}
      .ticket-table tr{display:block!important;width:100%!important;margin:0 0 10px!important;border:1px solid #dbe4ee!important;border-radius:10px!important;overflow:hidden!important;background:#fff!important}
      .ticket-table td{display:block!important;width:100%!important}
      .ticket-table td.ticket-cell{padding:7px 10px!important;text-align:left!important;white-space:normal!important;overflow-wrap:anywhere!important}
      .ticket-table .mobile-label{display:block!important;margin-bottom:2px!important;color:#5b7186!important;font-size:10px!important;font-weight:700!important;letter-spacing:.03em!important;text-transform:uppercase!important}
      .report-footer{font-size:10px!important;line-height:1.4!important}
    }
  </style></head><body style="margin:0;background:#eef3f8;font-family:Segoe UI,Arial,sans-serif;color:#16283a;">
  <div class="report-shell" style="width:100%;max-width:1180px;margin:0 auto;padding:24px;box-sizing:border-box;">
    <div class="report-header" style="background:#0f2740;color:#fff;border-radius:14px 14px 0 0;padding:20px 24px;">
      <h1 style="margin:0;font-size:20px;">NOC Shift Activity Report</h1>
      <p class="report-range" style="margin:9px 0 0;color:#ffffff;font-size:15.5px;font-weight:800;line-height:1.35;">🕒 ${reportEsc(report.range.label || `${report.range.from} → ${report.range.to}`)}</p>
      <p style="margin:5px 0 0;color:#cfe2f5;font-size:12px;font-weight:600;">Generated ${reportEsc((report.generatedAt || '').replace('T', ' ').slice(0, 16))}${report.generatedByName ? ` by ${reportEsc(report.generatedByName)}` : ''}</p>
    </div>
    <div class="summary-panel" style="background:#fff;padding:16px 18px;border:1px solid #dbe4ee;border-top:none;">
      <table class="summary-cards" style="border-collapse:collapse;table-layout:fixed;width:100%;"><tbody>${cardRows}</tbody></table>
      ${note && note.trim() ? `<p style="background:#f1f7fc;border-left:3px solid #0ea5e9;padding:10px 12px;font-size:13px;margin:12px 0 4px;">${reportEsc(note.trim())}</p>` : ''}
    </div>
    ${creatorChips}
    <div class="ticket-table-wrap" style="background:#fff;border:1px solid #dbe4ee;border-top:none;border-radius:0 0 14px 14px;overflow:hidden;">
      <table class="ticket-table" style="border-collapse:collapse;width:100%;">
        <thead><tr>
          <th style="${headCell}">Ticket / Opened</th><th style="${headCell}">Created by</th><th style="${headCell}">Alert / System</th><th style="${headCell}">Severity</th>
          <th style="${headCell}">Data centre</th><th style="${headCell}">Status</th><th style="${headCell}">Assigned</th>
          <th style="${headCell}text-align:right;">Hours</th><th style="${headCell}">SLA</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="report-footer" style="color:#7a8ca0;font-size:11px;margin-top:14px;">Hours = time from ticket creation to resolution/closure (or current time for open tickets). SLA uses the configured resolve target.</p>
  </div></body></html>`;
}

function mePayload(user) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  const centres = db.prepare('SELECT * FROM data_centres ORDER BY name').all()
    .filter((dc) => isAdmin(user) || accessibleDataCentreIds(user).includes(dc.id))
    .map(dcRow);
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL').get(user.id).c;
  return {
    user: userRow(row),
    dataCentres: centres,
    permissions: {
      isAdmin: isAdmin(user),
      isSuperAdmin: user.role === 'super_admin',
      isOperator: user.role === 'noc_operator',
      isEngineer: user.role === 'noc_operator' || isAdmin(user),
      isTechnician: user.role === 'technician',
      isManagement: user.role === 'management',
      hasNoTicketAccess: user.role === 'customer' || user.role === 'client',
      canCreateTickets: user.role === 'noc_operator' || isAdmin(user),
      canGenerateReports: user.role === 'noc_operator' || user.role === 'technician' || isAdmin(user),
      canModifyTickets: user.role === 'noc_operator' || isAdmin(user) || user.role === 'technician',
      canComment: user.role === 'management' || user.role === 'noc_operator' || isAdmin(user),
      canManageUsers: isAdmin(user),
      canManageDataCentres: isAdmin(user),
      canManageAiva: isAdmin(user),
      canViewAudit: isAdmin(user),
    },
    unreadNotifications: unread,
  };
}

function clientIp(req) {
  return req.ip || '';
}

/* ============================================================
   auth
   ============================================================ */

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
  if (isRateLimited(req, email)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim());
  if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
    recordFailure(req, email);
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  if (!user.active || (user.account_status || 'Active') !== 'Active') {
    return res.status(403).json({ error: 'This account is not active. Contact an administrator.' });
  }

  clearFailures(req, email);
  const rememberSession = Boolean(req.body?.rememberMe) && nativeAppOrigins.has(req.headers.origin);
  const { token, days } = createSession(user, req, rememberSession);
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), user.id);
  audit(actorRef(user), 'auth.login', 'user', user.id, null, clientIp(req));
  res.setHeader('Set-Cookie', `noc_session=${encodeURIComponent(token)}; ${cookieOptions(req, days)}`);
  res.json(mePayload(user));
});

app.get('/api/app/android/latest', requireAuth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const release = readAndroidRelease();
  if (!release) return res.json({ available: false });
  res.json({
    available: true,
    versionCode: release.versionCode,
    versionName: release.versionName,
    sha256: release.sha256,
  });
});

app.get('/api/app/android/download', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const release = readAndroidRelease();
  if (!release || !/^noc-desk-\d+\.apk$/.test(release.filename || '')) {
    return res.status(404).json({ error: 'No Android release is available' });
  }
  const apkPath = path.join(ANDROID_RELEASE_DIR, release.filename);
  if (!fs.existsSync(apkPath)) return res.status(404).json({ error: 'Android release file is missing' });
  res.download(apkPath, `noc-desk-${release.versionName}.apk`);
});

app.post(
  '/api/admin/android-release',
  requireAuth,
  requireRole(...ADMIN_ROLES),
  androidReleaseUpload.single('apk'),
  (req, res) => {
    const versionCode = Number(req.body.versionCode);
    const versionName = String(req.body.versionName || '').trim();
    const apk = req.file;
    if (!Number.isSafeInteger(versionCode) || versionCode < 1 || !/^[0-9A-Za-z.+_-]{1,40}$/.test(versionName)) {
      return res.status(400).json({ error: 'A valid Android version code and name are required' });
    }
    if (!apk || apk.buffer.length < 4 || apk.buffer[0] !== 0x50 || apk.buffer[1] !== 0x4b) {
      return res.status(400).json({ error: 'A valid APK archive is required' });
    }

    const current = readAndroidRelease();
    if (current && versionCode <= current.versionCode) {
      return res.status(409).json({ error: 'Android version code must be greater than the current release' });
    }

    const filename = `noc-desk-${versionCode}.apk`;
    const apkPath = path.join(ANDROID_RELEASE_DIR, filename);
    const sha256 = crypto.createHash('sha256').update(apk.buffer).digest('hex');
    const metadata = { versionCode, versionName, filename, sha256, publishedAt: now() };
    const metadataTemp = `${ANDROID_RELEASE_METADATA}.${process.pid}.tmp`;
    fs.writeFileSync(apkPath, apk.buffer, { flag: 'wx', mode: 0o600 });
    try {
      fs.writeFileSync(metadataTemp, JSON.stringify(metadata), { mode: 0o600 });
      fs.renameSync(metadataTemp, ANDROID_RELEASE_METADATA);
    } catch (error) {
      try { fs.rmSync(apkPath, { force: true }); } catch (_) { /* preserve the publishing error */ }
      try { fs.rmSync(metadataTemp, { force: true }); } catch (_) { /* preserve the publishing error */ }
      throw error;
    }
    audit(actorRef(req.user), 'android.release.publish', 'android_release', versionCode, { versionName, sha256 });
    res.status(201).json({ versionCode, versionName, sha256 });
  }
);

app.post('/api/auth/logout', (req, res) => {
  if (req.user) audit(actorRef(req.user), 'auth.logout', 'user', req.user.id, null, clientIp(req));
  destroySession(req);
  res.setHeader('Set-Cookie', 'noc_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json(mePayload(req.user));
});

app.get('/api/auth/setup/:token', (req, res) => {
  const row = db.prepare(
    `SELECT st.*, u.name, u.email FROM setup_tokens st JOIN users u ON u.id = st.user_id
     WHERE st.token_hash = ? AND st.used_at IS NULL AND st.expires_at > ?`
  ).get(hashToken(req.params.token), now());
  if (!row) return res.json({ valid: false });
  res.json({ valid: true, name: row.name, email: row.email, purpose: row.purpose });
});

app.post('/api/auth/setup', (req, res) => {
  const { token, password } = req.body || {};
  if (!token || !password) return res.status(400).json({ error: 'Token and new password are required' });
  const policyError = validatePassword(password);
  if (policyError) return res.status(400).json({ error: policyError });

  const row = db.prepare(
    `SELECT st.*, u.name, u.email FROM setup_tokens st JOIN users u ON u.id = st.user_id
     WHERE st.token_hash = ? AND st.used_at IS NULL AND st.expires_at > ?`
  ).get(hashToken(token), now());
  if (!row) return res.status(400).json({ error: 'This setup link is invalid or has expired. Ask an administrator for a new one.' });

  tx(() => {
    db.prepare("UPDATE users SET password_hash = ?, active = 1, account_status = 'Active', must_change_password = 0, updated_at = ? WHERE id = ?")
      .run(hashPassword(password), now(), row.user_id);
    db.prepare('UPDATE setup_tokens SET used_at = ? WHERE id = ?').run(now(), row.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.user_id);
  });
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  audit(actorRef(user), 'auth.password.setup', 'user', row.user_id, { purpose: row.purpose }, clientIp(req));
  res.json({ ok: true, email: row.email });
});

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(currentPassword || '', row.password_hash)) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }
  const policyError = validatePassword(newPassword);
  if (policyError) return res.status(400).json({ error: policyError });

  db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(newPassword), now(), req.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?')
    .run(req.user.id, hashToken((req.headers.cookie || '').match(/noc_session=([^;]+)/)?.[1] || ''));
  audit(actorRef(req.user), 'auth.password.change', 'user', req.user.id, null, clientIp(req));
  res.json({ ok: true });
});

/* ============================================================
   users (admin)
   ============================================================ */

const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACCOUNT_STATUSES = ['Active', 'Inactive', 'Disabled'];

const accountStatusOf = (row) => row.account_status || (row.active ? 'Active' : 'Inactive');

function activeAdminCount(excludeId) {
  return db.prepare(
    `SELECT COUNT(*) AS c FROM users
      WHERE role IN ('admin','super_admin') AND active = 1 AND account_status = 'Active' AND id != ?`
  ).get(excludeId || '').c;
}

function forceOffShift(userId) {
  const ts = now();
  db.prepare("UPDATE users SET availability = 'offsite', last_shift_ended_at = ?, updated_at = ? WHERE id = ?")
    .run(ts, ts, userId);
}

function userDcIds(userId) {
  return db.prepare('SELECT data_centre_id FROM user_data_centres WHERE user_id = ?')
    .all(userId).map((r) => r.data_centre_id);
}

app.get('/api/users', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const { role, dataCentreId, search, active, accountStatus, page, pageSize } = req.query;
  let rows = db.prepare('SELECT * FROM users ORDER BY name').all();
  if (role) rows = rows.filter((u) => u.role === role);
  if (accountStatus) rows = rows.filter((u) => (u.account_status || 'Active') === accountStatus);
  if (active !== undefined && active !== '') rows = rows.filter((u) => Boolean(u.active) === (active === 'true'));
  if (search) {
    const q = String(search).toLowerCase();
    rows = rows.filter((u) => [u.name, u.email, u.username]
      .filter(Boolean)
      .some((v) => String(v).toLowerCase().includes(q)));
  }
  let users = rows.map(userRow);
  if (dataCentreId) users = users.filter((u) => u.dataCentreIds.includes(dataCentreId));

  if (page !== undefined) {
    const p = Math.max(1, Number(page) || 1);
    const size = Math.min(100, Math.max(1, Number(pageSize) || 10));
    return res.json({
      users: users.slice((p - 1) * size, p * size),
      total: users.length,
      page: p,
      pageSize: size,
    });
  }
  res.json(users);
});

app.get('/api/users/technicians', requireAuth, requireRole(['noc_operator', 'admin', 'super_admin', 'technician']), (req, res) => {
  const { dataCentreId } = req.query;
  if (!dataCentreId) return res.status(400).json({ error: 'dataCentreId is required' });
  if (!canAccessDataCentre(req.user, dataCentreId)) return res.status(403).json({ error: 'No access to that data centre' });

  const rows = db.prepare(
    `SELECT u.* FROM users u
     JOIN user_data_centres udc ON udc.user_id = u.id
     WHERE udc.data_centre_id = ? AND u.role = 'technician' AND u.active = 1 AND u.account_status = 'Active'
     ORDER BY CASE WHEN u.availability = 'onsite' THEN 0 ELSE 1 END, u.name`
  ).all(dataCentreId);

  const workload = db.prepare(
    `SELECT COUNT(*) AS c FROM tickets WHERE assignee_id = ? AND status != 'Closed'`
  );
  res.json(rows.map((u) => ({
    ...userRow(u),
    activeTickets: workload.get(u.id).c,
    eligible: u.availability === 'onsite',
  })));
});

app.get('/api/supervisors', requireAuth, (req, res) => {
  const rows = db.prepare("SELECT * FROM users WHERE role = 'supervisor' ORDER BY name").all();
  res.json({ items: rows.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email || null,
    whatsapp: u.whatsapp || null,
  })) });
});

app.post('/api/users', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const username = String(body.username || '').trim();
  const email = String(body.email || '').trim();
  const whatsapp = String(body.whatsapp || '').trim();
  const role = body.role || 'technician';
  const accountStatus = role === 'supervisor' ? 'Disabled' : (body.accountStatus || 'Active');
  const password = body.password;
  let dcIds = Array.isArray(body.dataCentreIds) ? [...new Set(body.dataCentreIds)] : [];

  if (!name) {
    return res.status(400).json({ error: 'Full name is required' });
  }
  if (role !== 'supervisor') {
    if (!username || !email) {
      return res.status(400).json({ error: 'Full name, username and email are required' });
    }
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-32 characters: letters, numbers, dot, underscore or dash' });
    }
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  } else {
    if (password !== undefined && String(password) !== '') {
      return res.status(400).json({ error: 'Supervisors cannot have passwords or login accounts' });
    }
    if (!email && !whatsapp) {
      return res.status(400).json({ error: 'A supervisor needs an email and/or WhatsApp number' });
    }
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    if (whatsapp && !/^\+\d{7,15}$/.test(whatsapp)) return res.status(400).json({ error: 'WhatsApp number must be international format with country code, e.g. +254712345678' });
  }
  if (!USER_ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  if (!ACCOUNT_STATUSES.includes(accountStatus)) return res.status(400).json({ error: 'Invalid account status' });
  if ((role === 'admin' || role === 'super_admin') && req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only a Super Administrator can create administrator accounts' });
  }
  if (email && db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    return res.status(409).json({ error: 'A user with that email already exists' });
  }
  if (username && db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
    return res.status(409).json({ error: 'A user with that username already exists' });
  }

  if (role === 'technician') {
    if (dcIds.length !== 1) {
      return res.status(400).json({ error: 'A technician must be assigned to exactly one data centre' });
    }
    if (!db.prepare('SELECT 1 FROM data_centres WHERE id = ?').get(dcIds[0])) {
      return res.status(400).json({ error: 'Unknown data centre' });
    }
  } else {
    // NOC Engineers, Admins and Super Admins are not scoped to one site.
    dcIds = [];
  }

  let passwordHash = null;
  if (password !== undefined && password !== null && String(password) !== '') {
    const policyError = validatePassword(password);
    if (policyError) return res.status(400).json({ error: policyError });
    passwordHash = hashPassword(password);
  }

  const active = accountStatus === 'Active' ? 1 : 0;

  const result = tx(() => {
    const id = newId('usr');
    db.prepare(
      `INSERT INTO users (id, name, username, email, password_hash, role, active, account_status,
                          availability, whatsapp, must_change_password, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'offsite', ?, 0, ?, ?)`
    ).run(id, name, username || null, email || null, passwordHash, role, active, accountStatus, whatsapp || null, now(), now());
    const insDc = db.prepare('INSERT INTO user_data_centres (user_id, data_centre_id) VALUES (?, ?)');
    for (const dcId of dcIds) insDc.run(id, dcId);
    // New accounts always start OFF SHIFT; a setup link is only needed without a password.
    // Supervisors never get a password, login or account activation.
    const setup = (passwordHash || role === 'supervisor') ? null : createSetupToken(id, 'initial', req.user.id);
    return { id, setup };
  });

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.id);
  audit(actorRef(req.user), 'user.create', 'user', result.id, {
    name, username, email, role, dataCentreIds: dcIds, accountStatus,
  }, clientIp(req));

  res.status(201).json({
    user: userRow(user),
    ...(result.setup ? {
      setupToken: result.setup.token,
      setupExpiresAt: result.setup.expiresAt,
      setupLink: `/setup?token=${encodeURIComponent(result.setup.token)}`,
    } : {}),
  });
});

app.patch('/api/users/:id', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.role === 'super_admin' && req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only a Super Administrator can modify a Super Administrator' });
  }

  const body = req.body || {};
  if (target.role === 'supervisor') {
    const forbidden = ['username', 'role', 'password', 'forcePasswordChange', 'active', 'accountStatus', 'availability', 'dataCentreIds'];
    if (forbidden.some((field) => Object.prototype.hasOwnProperty.call(body, field))) {
      return res.status(400).json({ error: 'Supervisors cannot have login, activation, password or site settings' });
    }
    const name = body.name === undefined ? target.name : String(body.name).trim();
    const email = body.email === undefined ? (target.email || '') : String(body.email).trim();
    const whatsapp = body.whatsapp === undefined ? (target.whatsapp || '') : String(body.whatsapp).trim();
    if (!name) return res.status(400).json({ error: 'Name cannot be empty' });
    if (!email && !whatsapp) return res.status(400).json({ error: 'A supervisor needs an email and/or WhatsApp number' });
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    if (whatsapp && !delivery.isWhatsappNumber(whatsapp)) {
      return res.status(400).json({ error: 'WhatsApp number must be international format with country code, e.g. +254712345678' });
    }
    if (email && db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, target.id)) {
      return res.status(409).json({ error: 'Another user already has that email' });
    }
    db.prepare('UPDATE users SET name = ?, email = ?, whatsapp = ?, updated_at = ? WHERE id = ?')
      .run(name, email || null, whatsapp || null, now(), target.id);
    audit(actorRef(req.user), 'user.update', 'user', target.id, { name, email, whatsapp }, clientIp(req));
    return res.json(userRow(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id)));
  }
  if (body.role === 'supervisor') {
    return res.status(400).json({ error: 'Create a supervisor as a separate contact instead of changing an account role' });
  }
  const fields = [];
  const params = [];
  const changes = {};
  const finalRole = body.role !== undefined ? body.role : target.role;

  if (body.availability !== undefined) {
    return res.status(400).json({ error: 'Shift availability can only be changed by the user from their own account' });
  }

  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) return res.status(400).json({ error: 'Name cannot be empty' });
    fields.push('name = ?'); params.push(name); changes.name = name;
  }

  if (body.username !== undefined) {
    const username = String(body.username).trim();
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-32 characters: letters, numbers, dot, underscore or dash' });
    }
    if (db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username, target.id)) {
      return res.status(409).json({ error: 'Another user already has that username' });
    }
    fields.push('username = ?'); params.push(username); changes.username = username;
  }

  if (body.email !== undefined) {
    const email = String(body.email).trim();
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
    if (db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(email, target.id)) {
      return res.status(409).json({ error: 'Another user already has that email' });
    }
    fields.push('email = ?'); params.push(email); changes.email = email;
  }

  if (body.role !== undefined) {
    if (!USER_ROLES.includes(body.role)) return res.status(400).json({ error: 'Invalid role' });
    if ((body.role === 'admin' || body.role === 'super_admin') && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only a Super Administrator can grant administrator roles' });
    }
    if (target.id === req.user.id && body.role !== target.role) {
      return res.status(400).json({ error: 'You cannot change your own role' });
    }
    if (ADMIN_ROLES.includes(target.role) && !ADMIN_ROLES.includes(body.role) && activeAdminCount(target.id) === 0) {
      return res.status(400).json({ error: 'Cannot demote the last active administrator' });
    }
    fields.push('role = ?'); params.push(body.role); changes.role = body.role;
  }

  // Role-driven data-centre assignment.
  let dcIds = null;
  if (Array.isArray(body.dataCentreIds) || body.role !== undefined) {
    dcIds = Array.isArray(body.dataCentreIds) ? [...new Set(body.dataCentreIds)] : userDcIds(target.id);
    if (finalRole === 'technician') {
      if (dcIds.length !== 1) {
        return res.status(400).json({ error: 'A technician must be assigned to exactly one data centre' });
      }
      if (!db.prepare('SELECT 1 FROM data_centres WHERE id = ?').get(dcIds[0])) {
        return res.status(400).json({ error: 'Unknown data centre' });
      }
    } else {
      dcIds = [];
    }
    changes.dataCentreIds = dcIds;
  }

  // Account status (Active / Inactive / Disabled) - admin only.
  let nextStatus = accountStatusOf(target);
  let statusChanged = false;
  if (body.accountStatus !== undefined || body.active !== undefined) {
    nextStatus = body.accountStatus !== undefined
      ? body.accountStatus
      : (body.active ? 'Active' : 'Inactive');
    if (!ACCOUNT_STATUSES.includes(nextStatus)) return res.status(400).json({ error: 'Invalid account status' });
    if (target.id === req.user.id && nextStatus !== 'Active') {
      return res.status(400).json({ error: 'You cannot deactivate your own account' });
    }
    if (nextStatus !== 'Active' && ADMIN_ROLES.includes(target.role) && activeAdminCount(target.id) === 0) {
      return res.status(400).json({ error: 'Cannot deactivate the last active administrator' });
    }
    statusChanged = nextStatus !== accountStatusOf(target);
    fields.push('account_status = ?', 'active = ?');
    params.push(nextStatus, nextStatus === 'Active' ? 1 : 0);
    changes.accountStatus = nextStatus;
  }

  // Admin-initiated password reset (optional force-change on next login).
  let passwordReset = false;
  if (body.password !== undefined && String(body.password) !== '') {
    const policyError = validatePassword(body.password);
    if (policyError) return res.status(400).json({ error: policyError });
    fields.push('password_hash = ?', 'must_change_password = ?');
    params.push(hashPassword(body.password), body.forcePasswordChange ? 1 : 0);
    changes.passwordReset = true;
    passwordReset = true;
  }

  if (!fields.length && dcIds === null) return res.json(userRow(target));

  tx(() => {
    if (fields.length) {
      db.prepare(`UPDATE users SET ${fields.join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...params, now(), target.id);
    }
    if (dcIds !== null) {
      db.prepare('DELETE FROM user_data_centres WHERE user_id = ?').run(target.id);
      const ins = db.prepare('INSERT INTO user_data_centres (user_id, data_centre_id) VALUES (?, ?)');
      for (const dcId of dcIds) ins.run(target.id, dcId);
    }
    if (statusChanged && nextStatus !== 'Active') {
      forceOffShift(target.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    }
    if (passwordReset) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  });

  audit(actorRef(req.user), 'user.update', 'user', target.id, changes, clientIp(req));
  res.json(userRow(db.prepare('SELECT * FROM users WHERE id = ?').get(target.id)));
});

app.post('/api/users/:id/reset-access', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.role === 'supervisor') return res.status(400).json({ error: 'Supervisors do not have login accounts' });
  if (target.role === 'super_admin' && req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only a Super Administrator can reset a Super Administrator' });
  }
  const setup = createSetupToken(target.id, 'reset', req.user.id);
  db.prepare('UPDATE users SET password_hash = NULL, must_change_password = 0, updated_at = ? WHERE id = ?').run(now(), target.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
  forceOffShift(target.id);
  audit(actorRef(req.user), 'user.reset_access', 'user', target.id, null, clientIp(req));
  res.json({
    setupToken: setup.token,
    setupExpiresAt: setup.expiresAt,
    setupLink: `/setup?token=${encodeURIComponent(setup.token)}`,
  });
});

app.delete('/api/users/:id', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === req.user.id) return res.status(400).json({ error: 'You cannot remove your own account' });
  if (target.role === 'super_admin' && req.user.role !== 'super_admin') {
    return res.status(403).json({ error: 'Only a Super Administrator can remove a Super Administrator' });
  }
  if (ADMIN_ROLES.includes(target.role) && activeAdminCount(target.id) === 0) {
    return res.status(400).json({ error: 'Cannot remove the last active administrator' });
  }

  const referenced =
    db.prepare('SELECT COUNT(*) AS c FROM tickets WHERE created_by = ? OR assignee_id = ?').get(target.id, target.id).c +
    db.prepare('SELECT COUNT(*) AS c FROM ticket_activity WHERE actor_id = ?').get(target.id).c +
    db.prepare('SELECT COUNT(*) AS c FROM ticket_assignees WHERE user_id = ?').get(target.id).c;

  if (referenced > 0) {
    db.prepare("UPDATE users SET active = 0, account_status = 'Disabled', updated_at = ? WHERE id = ?").run(now(), target.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    forceOffShift(target.id);
    audit(actorRef(req.user), 'user.deactivate', 'user', target.id, { reason: 'referenced by tickets' }, clientIp(req));
    return res.json({ ok: true, deactivated: true });
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(target.id);
  audit(actorRef(req.user), 'user.delete', 'user', target.id, { email: target.email }, clientIp(req));
  res.json({ ok: true, deleted: true });
});

function setShift(req, res, shift) {
  if (!['ONSITE', 'OFFSITE'].includes(shift)) {
    return res.status(400).json({ error: 'Status must be ONSITE or OFFSITE' });
  }
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!row) return res.status(404).json({ error: 'User not found' });
  if (!row.active || accountStatusOf(row) !== 'Active') {
    return res.status(403).json({ error: 'Your account is not active' });
  }
  if (row.role !== 'technician') {
    return res.status(403).json({ error: 'Only technicians have an onsite status' });
  }

  const ts = now();
  const switchingOnsite = shift === 'ONSITE' && row.availability !== 'onsite';
  if (shift === 'ONSITE') {
    db.prepare("UPDATE users SET availability = 'onsite', last_shift_started_at = ?, updated_at = ? WHERE id = ?")
      .run(ts, ts, req.user.id);
  } else {
    db.prepare("UPDATE users SET availability = 'offsite', last_shift_ended_at = ?, updated_at = ? WHERE id = ?")
      .run(ts, ts, req.user.id);
  }
  let assignmentReminders = 0;
  if (switchingOnsite) {
    const unreadAssignments = db.prepare(
      `SELECT n.* FROM notifications n
       JOIN ticket_assignees ta ON ta.ticket_id = n.ticket_id AND ta.user_id = n.user_id
       WHERE n.user_id = ? AND n.type = 'assignment' AND n.read_at IS NULL
       ORDER BY n.id`
    ).all(req.user.id);
    for (const notification of unreadAssignments) {
      publishNotification(notification);
      assignmentReminders += 1;
    }
  }
  audit(actorRef(req.user), 'user.shift', 'user', req.user.id, { shift }, clientIp(req));
  res.json({ ok: true, availability: shift, assignmentReminders });
}

app.post('/api/users/me/shift', requireAuth, (req, res) => {
  setShift(req, res, (req.body || {}).shift);
});

// Legacy alias used by older clients (online/offline and ON_SHIFT/OFF_SHIFT).
app.post('/api/users/me/availability', requireAuth, (req, res) => {
  const value = (req.body || {}).availability;
  const shift = ['onsite', 'online', 'ON_SHIFT', 'ONSITE'].includes(value)
    ? 'ONSITE'
    : ['offsite', 'offline', 'OFF_SHIFT', 'OFFSITE'].includes(value) ? 'OFFSITE' : value;
  setShift(req, res, shift);
});

app.post('/api/push/devices', requireAuth, (req, res) => {
  const body = req.body || {};
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (token.length < 32 || token.length > 8192 || /\s/.test(token)) {
    return res.status(400).json({ error: 'A valid push registration token is required' });
  }
  if (body.platform !== 'android') {
    return res.status(400).json({ error: 'Only Android push devices are supported' });
  }
  const timestamp = now();
  db.prepare(
    `INSERT INTO push_devices (user_id, token, platform, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform, updated_at = excluded.updated_at`
  ).run(req.user.id, token, body.platform, timestamp, timestamp);
  res.status(204).end();
});

app.delete('/api/push/devices', requireAuth, (req, res) => {
  const token = typeof (req.body || {}).token === 'string' ? req.body.token.trim() : '';
  if (!token || token.length > 8192) return res.status(400).json({ error: 'Push registration token is required' });
  db.prepare('DELETE FROM push_devices WHERE user_id = ? AND token = ?').run(req.user.id, token);
  res.json({ ok: true });
});

/* ============================================================
   data centres
   ============================================================ */

function dcWithCounts(row, user) {
  // NOC Operators are not scoped to a site, so every DC shows the full pool.
  const engineers = db.prepare(
    "SELECT COUNT(*) AS c FROM users WHERE role = 'noc_operator' AND active = 1 AND account_status = 'Active'"
  ).get().c;
  const technicians = db.prepare(
    `SELECT COUNT(*) AS c FROM user_data_centres udc JOIN users u ON u.id = udc.user_id
     WHERE udc.data_centre_id = ? AND u.role = 'technician' AND u.active = 1 AND u.account_status = 'Active'`
  ).get(row.id).c;
  const techniciansOnline = db.prepare(
    `SELECT COUNT(*) AS c FROM user_data_centres udc JOIN users u ON u.id = udc.user_id
     WHERE udc.data_centre_id = ? AND u.role = 'technician' AND u.active = 1
       AND u.account_status = 'Active' AND u.availability = 'onsite'`
  ).get(row.id).c;
  const openTickets = db.prepare(
    "SELECT COUNT(*) AS c FROM tickets WHERE data_centre_id = ? AND status != 'Closed'"
  ).get(row.id).c;
  const activeAlarms = db.prepare('SELECT COUNT(*) AS c FROM alarms WHERE data_centre_id = ? AND is_cleared = 0').get(row.id).c;
  const aivaCfg = aiva.getAivaConfig();
  const sync = (aivaCfg.lastByDc || {})[row.id] || null;
  return {
    ...dcRow(row),
    engineers,
    technicians,
    techniciansOnline,
    openTickets,
    activeAlarms,
    aivaMapped: Boolean(row.aiva_site_id),
    aivaSync: sync,
  };
}

app.get('/api/data-centres', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM data_centres ORDER BY name').all();
  const visible = rows.filter((dc) => isAdmin(req.user) || accessibleDataCentreIds(req.user).includes(dc.id));
  res.json(visible.map((dc) => dcWithCounts(dc, req.user)));
});

app.post('/api/data-centres', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const { name, code, location = '', description = '', status = 'active', aivaSiteId = '' } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Data centre name is required' });
  if (db.prepare('SELECT 1 FROM data_centres WHERE name = ?').get(String(name).trim())) {
    return res.status(409).json({ error: 'A data centre with that name already exists' });
  }
  let finalCode = String(code || '').trim().toUpperCase();
  if (!finalCode) {
    const count = db.prepare('SELECT COUNT(*) AS c FROM data_centres').get().c;
    finalCode = `DC-${String(count + 1).padStart(3, '0')}`;
    while (db.prepare('SELECT 1 FROM data_centres WHERE code = ?').get(finalCode)) {
      finalCode = `DC-${String(Number(finalCode.slice(3)) + 1).padStart(3, '0')}`;
    }
  }
  if (db.prepare('SELECT 1 FROM data_centres WHERE code = ?').get(finalCode)) {
    return res.status(409).json({ error: 'A data centre with that code already exists' });
  }
  const id = newId('dc');
  db.prepare(
    `INSERT INTO data_centres (id, code, name, location, description, status, aiva_site_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, finalCode, String(name).trim(), location, description, status === 'inactive' ? 'inactive' : 'active', aivaSiteId, now(), now());
  audit(actorRef(req.user), 'data_centre.create', 'data_centre', id, { name, code: finalCode }, clientIp(req));
  res.status(201).json(dcWithCounts(db.prepare('SELECT * FROM data_centres WHERE id = ?').get(id), req.user));
});

app.patch('/api/data-centres/:id', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const dc = db.prepare('SELECT * FROM data_centres WHERE id = ?').get(req.params.id);
  if (!dc) return res.status(404).json({ error: 'Data centre not found' });
  const body = req.body || {};
  const fields = [];
  const params = [];
  const changes = {};
  for (const [key, column] of [['name', 'name'], ['code', 'code'], ['location', 'location'], ['description', 'description'], ['aivaSiteId', 'aiva_site_id']]) {
    if (body[key] !== undefined) {
      let value = body[key];
      if (key === 'name') value = String(value).trim();
      if (key === 'code') value = String(value).trim().toUpperCase();
      if (['name', 'code'].includes(key)) {
        const clash = db.prepare(`SELECT id FROM data_centres WHERE ${column} = ? AND id != ?`).get(value, dc.id);
        if (clash) return res.status(409).json({ error: `Another data centre already uses that ${key}` });
      }
      fields.push(`${column} = ?`); params.push(value); changes[key] = value;
    }
  }
  if (body.status !== undefined) {
    if (!['active', 'inactive'].includes(body.status)) return res.status(400).json({ error: 'Invalid status' });
    fields.push('status = ?'); params.push(body.status); changes.status = body.status;
  }
  if (!fields.length) return res.json(dcWithCounts(dc, req.user));
  db.prepare(`UPDATE data_centres SET ${fields.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, now(), dc.id);
  audit(actorRef(req.user), 'data_centre.update', 'data_centre', dc.id, changes, clientIp(req));
  res.json(dcWithCounts(db.prepare('SELECT * FROM data_centres WHERE id = ?').get(dc.id), req.user));
});

app.delete('/api/data-centres/:id', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const dc = db.prepare('SELECT * FROM data_centres WHERE id = ?').get(req.params.id);
  if (!dc) return res.status(404).json({ error: 'Data centre not found' });
  const ticketCount = db.prepare('SELECT COUNT(*) AS c FROM tickets WHERE data_centre_id = ?').get(dc.id).c;
  const userCount = db.prepare('SELECT COUNT(*) AS c FROM user_data_centres WHERE data_centre_id = ?').get(dc.id).c;
  if (ticketCount || userCount) {
    return res.status(409).json({
      error: `This data centre still has ${ticketCount} ticket(s) and ${userCount} assigned user(s). Set its status to inactive instead.`,
    });
  }
  db.prepare('DELETE FROM alarms WHERE data_centre_id = ?').run(dc.id);
  db.prepare('DELETE FROM data_centres WHERE id = ?').run(dc.id);
  audit(actorRef(req.user), 'data_centre.delete', 'data_centre', dc.id, { name: dc.name }, clientIp(req));
  res.json({ ok: true });
});

/* ============================================================
   Technician hourly inspection checklist (separate module)
   ============================================================ */

app.use('/api/inspections', require('./inspection'));
app.use('/api/daily-shift-reports', require('./shiftReport'));
const whatsappReportsRouter = require('./whatsappReports');
whatsappReportsRouter.setActivityReportBuilder((user, opts) => activityReportForUser(user, opts));
app.use('/api/whatsapp', whatsappReportsRouter);
reportShareRouter.setReportBuilders({
  activity: (user, opts) => activityReportForUser(user, opts),
  sla: (user) => slaPerformanceForUser(user),
});
app.use(reportShareRouter);

/* ============================================================
   tickets
   ============================================================ */

app.get('/api/tickets', requireAuth, (req, res) => {
  const { status, severity, dataCentreId, assigneeId, search, resolved, excludeClosed, unassigned, limit } = req.query;
  const scope = ticketScopeClause(req.user, 't');
  const where = [scope.sql];
  const params = [...scope.params];

  if (status) {
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
    where.push('t.status = ?');
    params.push(status);
  }
  if (resolved === '1' || resolved === 'true') where.push("t.status IN ('Pending close','Closed')");
  if (excludeClosed === '1' || excludeClosed === 'true') where.push("t.status != 'Closed'");
  if (unassigned === '1' || unassigned === 'true') where.push('t.assignee_id IS NULL');
  if (severity) {
    const severities = String(severity).split(',').filter(Boolean);
    if (!severities.length || severities.some((value) => !['P1', 'P2', 'P3', 'P4'].includes(value))) {
      return res.status(400).json({ error: 'Invalid severity' });
    }
    where.push(`t.severity IN (${severities.map(() => '?').join(',')})`);
    params.push(...severities);
  }
  if (dataCentreId) { where.push('t.data_centre_id = ?'); params.push(dataCentreId); }
  if (assigneeId) { where.push(`(t.assignee_id = ? OR EXISTS (SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id = t.id AND ta.user_id = ?))`); params.push(assigneeId, assigneeId); }
  if (search) {
    where.push(`(t.number LIKE ? OR t.title LIKE ? OR t.system LIKE ? OR t.location LIKE ? OR t.description LIKE ?)`);
    const q = `%${search}%`;
    params.push(q, q, q, q, q);
  }
  const sqlLimit = limit === undefined ? '' : ' LIMIT ?';
  if (limit !== undefined) params.push(Math.min(Number(limit) || 300, 1000));
  const rows = db.prepare(`${TICKET_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC${sqlLimit}`)
    .all(...params);
  res.json(rows.map((r) => ticketPublic(r)));
});

app.get('/api/tickets/:id', requireAuth, (req, res) => {
  const row = getTicketRow(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Ticket not found' });
  if (!canSeeTicket(req.user, row)) return res.status(403).json({ error: 'No access to this ticket' });
  const ticket = ticketPublic(row, { withActivity: true });
  ticket.subscribed = Boolean(
    db.prepare('SELECT 1 FROM ticket_subscriptions WHERE ticket_id = ? AND user_id = ?').get(row.id, req.user.id)
  );
  ticket.subscriberCount = db.prepare('SELECT COUNT(*) AS c FROM ticket_subscriptions WHERE ticket_id = ?').get(row.id).c;
  res.json(ticket);
});

app.post('/api/tickets/:id/resend-outbound', requireAuth, asyncH(async (req, res) => {
  const row = getTicketRow(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Ticket not found' });
  if (!canSeeTicket(req.user, row) || !canWorkOnTicket(req.user, row)) return res.status(403).json({ error: 'No access to this ticket' });
  const requestedEvent = String((req.body || {}).eventKey || '');
  const failedEvents = requestedEvent
    ? [requestedEvent]
    : db.prepare(
      `SELECT DISTINCT d.event_key AS eventKey, MAX(d.id) AS latestId
       FROM external_message_deliveries d
       WHERE d.ticket_id = ? AND d.status = 'failed'
         AND d.id = (
           SELECT MAX(latest.id) FROM external_message_deliveries latest
           WHERE latest.ticket_id = d.ticket_id AND latest.event_key = d.event_key
             AND latest.channel = d.channel AND latest.recipient = d.recipient
         )
       GROUP BY d.event_key ORDER BY latestId DESC`
    ).all(row.id).map((item) => item.eventKey);
  const events = [];
  for (const eventKey of failedEvents) {
    events.push(await delivery.deliverTicketOutbound(row.id, { eventKey, retryFailedOnly: true }));
  }
  res.json({
    events,
    emails: events.flatMap((item) => item.emails),
    whatsapp: events.flatMap((item) => item.whatsapp || []),
  });
}));

app.get('/api/tickets/:id/deliveries', requireAuth, (req, res) => {
  const row = getTicketRow(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Ticket not found' });
  if (!canSeeTicket(req.user, row)) return res.status(403).json({ error: 'No access to this ticket' });
  const items = db.prepare(
    `SELECT id, channel, recipient, event_key AS eventKey, status, error, created_at AS createdAt
     FROM external_message_deliveries WHERE ticket_id = ? ORDER BY id`
  ).all(row.id);
  res.json(items);
});

app.post('/api/tickets/:id/subscribe', requireAuth, (req, res) => {
  const row = getTicketRow(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Ticket not found' });
  if (!canSeeTicket(req.user, row)) return res.status(403).json({ error: 'No access to this ticket' });
  db.prepare('INSERT OR IGNORE INTO ticket_subscriptions (ticket_id, user_id, created_at) VALUES (?, ?, ?)')
    .run(row.id, req.user.id, now());
  res.json({ subscribed: true });
});

app.delete('/api/tickets/:id/subscribe', requireAuth, (req, res) => {
  const row = getTicketRow(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Ticket not found' });
  if (!canSeeTicket(req.user, row)) return res.status(403).json({ error: 'No access to this ticket' });
  db.prepare('DELETE FROM ticket_subscriptions WHERE ticket_id = ? AND user_id = ?').run(row.id, req.user.id);
  res.json({ subscribed: false });
});

/* ---------- user tags ---------- */

const TAGGABLE_ROLES = ['super_admin', 'admin', 'noc_operator', 'management', 'technician'];

function findMentionedUsers(text) {
  const value = String(text || '');
  if (!value.includes('@')) return [];
  const users = db.prepare(
    `SELECT id, name, username FROM users
     WHERE active = 1 AND account_status = 'Active'
       AND role IN (${TAGGABLE_ROLES.map(() => '?').join(',')})`
  ).all(...TAGGABLE_ROLES);
  return users.filter((user) => [user.username, user.name].filter(Boolean).some((label) => {
    const escaped = String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\w])@${escaped}(?![\\w])`, 'i').test(value);
  }));
}

app.get('/api/users/taggable', requireAuth, (req, res) => {
  const rows = db.prepare(
    `SELECT id, name, role FROM users
     WHERE active = 1 AND account_status = 'Active'
       AND role IN (${TAGGABLE_ROLES.map(() => '?').join(',')})
     ORDER BY name`
  ).all(...TAGGABLE_ROLES);
  res.json(rows);
});

app.post('/api/tickets/:id/tags', requireAuth, (req, res) => {
  const row = getTicketRow(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Ticket not found' });
  const mayTag = canWorkOnTicket(req.user, row) || req.user.role === 'management';
  if (!mayTag) return res.status(403).json({ error: 'No access to tag this ticket' });

  const userId = String((req.body || {}).userId || '');
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!target || !target.active || (target.account_status || 'Active') !== 'Active' || !TAGGABLE_ROLES.includes(target.role)) {
    return res.status(400).json({ error: 'That user cannot be tagged' });
  }
  const inserted = db.prepare('INSERT OR IGNORE INTO ticket_user_tags (ticket_id, user_id, tagged_by, created_at) VALUES (?, ?, ?, ?)')
    .run(row.id, userId, req.user.id, now());
  if (inserted.changes) {
    const activityId = addActivity(row.id, req.user, 'tag', `Tagged ${target.name} (${target.role})`, null,
      { excludeNotificationUserIds: [target.id] });
    const text = `Tagged ${target.name} (${target.role})`;
    notify([target.id], row.id, 'mention', `You were tagged in ${row.number}`,
      `${req.user.name} tagged you in ${row.number}: ${text}`, activityId);
  }
  res.json(ticketPublic(getTicketRow(row.id), { withActivity: true }));
});

app.delete('/api/tickets/:id/tags/:userId', requireAuth, (req, res) => {
  const row = getTicketRow(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Ticket not found' });
  const mayTag = canWorkOnTicket(req.user, row) || req.user.role === 'management';
  if (!mayTag) return res.status(403).json({ error: 'No access to tag this ticket' });

  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.userId);
  db.prepare('DELETE FROM ticket_user_tags WHERE ticket_id = ? AND user_id = ?').run(row.id, req.params.userId);
  if (target) addActivity(row.id, req.user, 'tag', `Removed tag for ${target.name}`);
  res.json(ticketPublic(getTicketRow(row.id), { withActivity: true }));
});

function validateAssignees(actor, dcId, userIds) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  const users = ids.map((id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  if (users.some((u) => !u || !u.active || (u.account_status || 'Active') !== 'Active')) {
    return { error: 'One of the selected users does not exist or is not active' };
  }
  for (const u of users) {
    if (u.role !== 'technician') return { error: 'Incidents can only be assigned to technicians' };
    if (u.role === 'technician') {
      const inDc = db.prepare('SELECT 1 FROM user_data_centres WHERE user_id = ? AND data_centre_id = ?').get(u.id, dcId);
      if (!inDc) return { error: `${u.name} is not assigned to this data centre` };
    }
  }
  return { users };
}

app.post('/api/tickets', requireAuth, requireRole(['noc_operator', 'admin', 'super_admin']), asyncH(async (req, res) => {
  const body = req.body || {};
  const creationKey = String(body.requestId || req.headers['idempotency-key'] || '').trim();
  if (creationKey && (creationKey.length < 8 || creationKey.length > 128)) {
    return res.status(400).json({ error: 'requestId must be between 8 and 128 characters' });
  }
  if (creationKey) {
    const existing = db.prepare('SELECT * FROM tickets WHERE creation_key = ?').get(creationKey);
    if (existing) {
      if (existing.created_by !== req.user.id) return res.status(409).json({ error: 'That requestId is already in use' });
      return res.json({
        ...ticketPublic(getTicketRow(existing.id), { withActivity: true }),
        externalDeliveries: ticketDeliverySummary(existing.id, 'created'),
        idempotentReplay: true,
      });
    }
  }
  const { title, dataCentreId, description = '' } = body;
  const system = String(body.system || title || 'General').trim();
  if (!title || !dataCentreId) return res.status(400).json({ error: 'Title and data centre are required' });
  if (!canAccessDataCentre(req.user, dataCentreId)) return res.status(403).json({ error: 'No access to that data centre' });

  const severity = ['P1', 'P2', 'P3', 'P4'].includes(body.severity) ? body.severity : 'P3';
  const assigneeIds = Array.isArray(body.assigneeIds) ? body.assigneeIds : body.assigneeId ? [body.assigneeId] : [];
  const check = validateAssignees(req.user, dataCentreId, assigneeIds);
  if (check.error) return res.status(400).json({ error: check.error });

  let emailRecipients = null;
  if (body.emailRecipients !== undefined) {
    if (!Array.isArray(body.emailRecipients) || !body.emailRecipients.every((r) => typeof r === 'string' && EMAIL_RE.test(r.trim()))) {
      return res.status(400).json({ error: 'emailRecipients must be an array of valid email addresses' });
    }
    emailRecipients = [...new Set(body.emailRecipients.map((r) => r.trim()).filter(Boolean))];
  }
  let whatsappNumber = null;
  if (body.whatsappNumber !== undefined && body.whatsappNumber !== null && String(body.whatsappNumber).trim() !== '') {
    whatsappNumber = String(body.whatsappNumber).trim();
    if (!/^\+\d{7,15}$/.test(whatsappNumber)) return res.status(400).json({ error: 'WhatsApp number must be international format with country code, e.g. +254712345678' });
  }
  const supervisor = body.supervisorId
    ? db.prepare("SELECT id, name, email, whatsapp FROM users WHERE id = ? AND role = 'supervisor'").get(String(body.supervisorId))
    : null;
  if (body.supervisorId && !supervisor) return res.status(400).json({ error: 'Selected supervisor was not found' });
  const emailSet = new Map((emailRecipients || []).map((address) => [address.toLowerCase(), address]));
  if (supervisor && supervisor.email) emailSet.set(supervisor.email.toLowerCase(), supervisor.email);
  const outboundEmails = [...emailSet.values()];
  const whatsappSet = new Set(whatsappNumber ? [whatsappNumber] : []);
  if (supervisor && supervisor.whatsapp) whatsappSet.add(supervisor.whatsapp);

  const id = tx(() => {
    const number = nextTicketNumber();
    const result = db.prepare(
      `INSERT INTO tickets (number, title, description, system, category, location, impact, severity, status, source, team,
                            data_centre_id, created_by, assignee_id, aiva_alarm_id, detected_at, created_at, updated_at,
                            email_recipients, whatsapp_number, whatsapp_recipients, supervisor_id, creation_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      number, String(title).trim(), String(description), String(system).trim(),
      body.category || 'Other', body.location || '', body.impact || '',
      severity, body.source || 'Manual', body.team || 'NOC Team', dataCentreId,
      req.user.id, assigneeIds[0] || null,
      body.detectedAt || now(), now(), now(),
      JSON.stringify(outboundEmails),
      whatsappNumber || '',
      JSON.stringify([...whatsappSet]),
      supervisor ? supervisor.id : null,
      creationKey || null,
    );
    const ticketId = Number(result.lastInsertRowid);
    setAssignees(ticketId, assigneeIds);
    addActivity(ticketId, req.user, 'create', `Ticket created from ${String(body.source || 'manual entry').toLowerCase()}`);
    if (assigneeIds.length) {
      notify(assigneeIds, ticketId, 'assignment', `Assigned: ${number}`, `${title} - assigned by ${req.user.name}`);
    }
    return ticketId;
  });

  audit(actorRef(req.user), 'ticket.create', 'ticket', id, { severity, dataCentreId }, clientIp(req));
  let deliveryResults = null;
  if (outboundEmails.length || whatsappSet.size) {
    try {
      deliveryResults = await delivery.deliverTicketOutbound(id);
    } catch (err) {
      console.error(`[delivery] Ticket ${id} delivery/logging failed:`, err.message || err);
    }
  }
  const payload = ticketPublic(getTicketRow(id), { withActivity: true });
  if (deliveryResults) payload.externalDeliveries = deliveryResults;
  else if (outboundEmails.length || whatsappSet.size) payload.externalDeliveryError = 'Delivery could not be completed or logged; use Retry failed messages.';
  res.status(201).json(payload);
}));

app.post('/api/tickets/from-alarms', requireAuth, requireRole(['noc_operator', 'admin', 'super_admin']), (req, res) => {
  const { dataCentreId, alarmIds = [], technicianIds = [] } = req.body || {};
  if (!dataCentreId) return res.status(400).json({ error: 'dataCentreId is required' });
  if (!Array.isArray(alarmIds) || alarmIds.length === 0) return res.status(400).json({ error: 'Select at least one alarm' });
  if (!canAccessDataCentre(req.user, dataCentreId)) return res.status(403).json({ error: 'No access to that data centre' });

  const check = validateAssignees(req.user, dataCentreId, technicianIds);
  if (check.error) return res.status(400).json({ error: check.error });
  const technicians = check.users.filter((u) => u.role === 'technician');
  if (technicianIds.length && technicians.length !== technicianIds.length) {
    return res.status(400).json({ error: 'Incidents can only be assigned to technicians' });
  }

  const created = [];
  const skipped = [];
  tx(() => {
    for (const alarmId of alarmIds) {
      const alarm = db.prepare('SELECT * FROM alarms WHERE id = ?').get(alarmId);
      if (!alarm || alarm.data_centre_id !== dataCentreId) { skipped.push({ id: alarmId, reason: 'Unknown alarm for this data centre' }); continue; }
      if (alarm.ticket_id) {
        const t = db.prepare('SELECT number FROM tickets WHERE id = ?').get(alarm.ticket_id);
        skipped.push({ id: alarmId, reason: `Already tracked as ${t ? t.number : 'an existing ticket'}` });
        continue;
      }
      if (alarm.is_cleared) { skipped.push({ id: alarmId, reason: 'Alarm is already cleared' }); continue; }

      const number = nextTicketNumber();
      const title = `${alarm.device_name || 'AIVA device'} - ${alarm.description || 'Alarm'}`;
      const description = [
        alarm.description || 'Alarm',
        `Device: ${alarm.device_name || '-'}`,
        `Site: ${alarm.site_name || '-'}`,
        `Severity: ${SEVERITY_LABELS[alarm.severity] || 'Warning'}${alarm.duration ? ` / active ${alarm.duration}` : ''}`,
        `Triggered: ${alarm.triggered_at || '-'}`,
      ].join('\n');

      const result = db.prepare(
        `INSERT INTO tickets (number, title, description, system, category, location, impact, severity, status, source, team,
                              data_centre_id, created_by, assignee_id, aiva_alarm_id, detected_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, 'Open', 'AIVA monitoring', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        number, title, description, alarm.device_name || 'AIVA device', alarm.category || 'Other',
        alarm.site_name || '', alarm.severity || 'P3', alarm.team || 'NOC Team', dataCentreId,
        req.user.id, technicians[0]?.id || null, alarm.id,
        alarm.triggered_at || now(), now(), now()
      );
      const ticketId = Number(result.lastInsertRowid);
      setAssignees(ticketId, technicians.map((t) => t.id));
      db.prepare('UPDATE alarms SET ticket_id = ? WHERE id = ?').run(ticketId, alarm.id);
      addActivity(ticketId, req.user, 'create', `Ticket created from AIVA alarm ${alarm.id}`);
      if (technicians.length) {
        notify(technicians.map((t) => t.id), ticketId, 'assignment', `Assigned: ${number}`, `${title} - assigned by ${req.user.name}`);
      }
      created.push({ id: ticketId, number });
    }
  });

  audit(actorRef(req.user), 'ticket.create_from_alarms', 'ticket', null, {
    dataCentreId, created: created.map((c) => c.number), skipped,
  }, clientIp(req));
  res.status(201).json({ created, skipped });
});

app.patch('/api/tickets/:id', requireAuth, asyncH(async (req, res) => {
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'Ticket not found' });
  if (!canWorkOnTicket(req.user, t)) return res.status(403).json({ error: 'No access to this ticket' });

  const body = req.body || {};
  const changes = {};
  const activity = [];
  const admin = isAdmin(req.user);
  const technician = req.user.role === 'technician';
  const creatorId = ticketCreatorId(t);

  // assignees
  let newAssigneeIds = null;
  if (body.assigneeIds !== undefined || body.assigneeId !== undefined) {
    newAssigneeIds = Array.isArray(body.assigneeIds) ? body.assigneeIds : body.assigneeId ? [body.assigneeId] : [];
    const check = validateAssignees(req.user, t.data_centre_id, newAssigneeIds);
    if (check.error) return res.status(400).json({ error: check.error });
  }

  // status and the technician's separate closure request
  if (body.status !== undefined && body.status !== t.status) {
    if (!STATUSES.includes(body.status)) return res.status(400).json({ error: 'Invalid state' });
    if (body.status === 'Closed' && t.status !== 'Pending close') {
      return res.status(409).json({ error: 'The assigned technician must submit Pending close and the creator must review it before closure' });
    }
    if (body.status === 'Closed' && creatorId !== req.user.id) {
      return res.status(403).json({ error: 'Only the ticket creator can approve and close a Pending close ticket' });
    }
    if (body.status === 'Closed' && t.close_requested_at) {
      return res.status(409).json({ error: 'Wait for the ticket creator to review the closure request before closing' });
    }
    if (body.status === 'Pending close' && !technician) {
      return res.status(409).json({ error: "Pending close is set when the ticket creator opens the technician's closure review" });
    }
    if (technician && body.status !== 'Closed') {
      if (t.close_requested_at) {
        return res.status(409).json({ error: 'Wait for the ticket creator to review the pending closure request' });
      }
      const allowed = {
        Open: ['Pending close', 'Pending reminder'],
        'Pending close': ['Open'],
        'Pending reminder': ['Open'],
      };
      if (!(allowed[t.status] || []).includes(body.status)) {
        return res.status(403).json({ error: `Technicians cannot move a ticket from ${t.status} to ${body.status}` });
      }
    }
    if (body.status === 'Pending close' && technician) {
      if (!creatorId) return res.status(409).json({ error: 'This ticket has no creator who can review the closure request' });
      changes.closeRequest = true;
      activity.push(['status', `${req.user.name} requested closure review`]);
    } else {
      changes.status = body.status;
      if (body.status === 'Pending reminder') {
        const until = body.pendingUntil ? new Date(body.pendingUntil) : new Date(Date.now() + 3600 * 1000);
        if (Number.isNaN(until.getTime())) return res.status(400).json({ error: 'Invalid reminder time' });
        changes.pendingUntil = until.toISOString();
      }
      activity.push(['status', `State changed ${t.status} → ${body.status}`]);
    }
  }

  // Reminder time can also be changed on its own while in Pending reminder.
  if (body.pendingUntil !== undefined && body.status === undefined) {
    const until = body.pendingUntil ? new Date(body.pendingUntil) : null;
    if (until && Number.isNaN(until.getTime())) return res.status(400).json({ error: 'Invalid reminder time' });
    changes.pendingUntil = until ? until.toISOString() : null;
    activity.push(['status', until ? 'Reminder time updated' : 'Reminder cleared']);
  }

  // simple editable fields
  for (const [key, column] of [
    ['title', 'title'], ['description', 'description'], ['category', 'category'],
    ['location', 'location'], ['impact', 'impact'], ['team', 'team'], ['resolutionNotes', 'resolution_notes'],
  ]) {
    if (body[key] !== undefined && body[key] !== t[column]) {
      changes[key] = body[key];
      if (key === 'resolutionNotes') activity.push(['note', 'Resolution details recorded']);
    }
  }

  if (body.severity !== undefined && body.severity !== t.severity) {
    if (!admin && req.user.role !== 'noc_operator') return res.status(403).json({ error: 'Only NOC Operators or administrators can change priority' });
    if (!['P1', 'P2', 'P3', 'P4'].includes(body.severity)) return res.status(400).json({ error: 'Invalid severity' });
    changes.severity = body.severity;
    activity.push(['status', `Severity changed ${SEVERITY_LABELS[t.severity]} → ${SEVERITY_LABELS[body.severity]}`]);
  }

  if (body.dataCentreId !== undefined && body.dataCentreId !== t.data_centre_id) {
    if (!admin) return res.status(403).json({ error: 'Only administrators can move a ticket to another data centre' });
    if (!db.prepare('SELECT 1 FROM data_centres WHERE id = ?').get(body.dataCentreId)) {
      return res.status(400).json({ error: 'Unknown data centre' });
    }
    changes.dataCentreId = body.dataCentreId;
    activity.push(['status', 'Ticket moved to another data centre']);
  }

  if (!Object.keys(changes).length && newAssigneeIds === null) {
    return res.json(ticketPublic(getTicketRow(t.id), { withActivity: true }));
  }

  tx(() => {
    if (changes.closeRequest) {
      db.prepare('UPDATE tickets SET close_requested_at = ?, close_requested_by = ?, updated_at = ? WHERE id = ?')
        .run(now(), req.user.id, now(), t.id);
    }
    if (changes.status !== undefined) {
      const status = changes.status;
      db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), t.id);
      if (!t.acknowledged_at) db.prepare('UPDATE tickets SET acknowledged_at = ? WHERE id = ?').run(now(), t.id);
      if (status === 'Pending close' || status === 'Closed') {
        if (!t.resolved_at) db.prepare('UPDATE tickets SET resolved_at = ? WHERE id = ?').run(now(), t.id);
      } else {
        db.prepare('UPDATE tickets SET resolved_at = NULL, closed_at = NULL WHERE id = ?').run(t.id);
      }
      if (status === 'Closed') db.prepare('UPDATE tickets SET closed_at = ? WHERE id = ?').run(now(), t.id);
      db.prepare('UPDATE tickets SET close_requested_at = NULL, close_requested_by = NULL WHERE id = ?').run(t.id);
      db.prepare('UPDATE tickets SET pending_until = ? WHERE id = ?')
        .run(status === 'Pending reminder' ? (changes.pendingUntil || null) : null, t.id);
    }
    if (changes.pendingUntil !== undefined && changes.status === undefined) {
      db.prepare('UPDATE tickets SET pending_until = ?, updated_at = ? WHERE id = ?').run(changes.pendingUntil, now(), t.id);
    }
    for (const [key, value] of Object.entries(changes)) {
      if (key === 'status' || key === 'pendingUntil' || key === 'closeRequest') continue;
      const column = {
        title: 'title', description: 'description', category: 'category', location: 'location',
        impact: 'impact', team: 'team', resolutionNotes: 'resolution_notes', severity: 'severity', dataCentreId: 'data_centre_id',
      }[key];
      db.prepare(`UPDATE tickets SET ${column} = ?, updated_at = ? WHERE id = ?`).run(value, now(), t.id);
    }
    if (newAssigneeIds !== null) {
      const before = assigneesOf(t.id).map((a) => a.id);
      setAssignees(t.id, newAssigneeIds);
      const added = newAssigneeIds.filter((id) => !before.includes(id));
      const removed = before.filter((id) => !newAssigneeIds.includes(id));
      const names = (ids) => ids.map((id) => db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || id).join(', ');
      if (added.length) activity.push(['status', `Assigned to ${names(added)}`]);
      if (removed.length) activity.push(['status', `Unassigned from ${names(removed)}`]);
      if (added.length) {
        notify(added, t.id, 'assignment', `Assigned: ${t.number}`, `${t.title} - assigned by ${req.user.name}`);
      }
    }
    let statusActivityId = null;
    let closeRequestActivityId = null;
    for (const [type, text] of activity) {
      const activityId = addActivity(t.id, req.user, type, text);
      if (type === 'status' && text.startsWith('State changed ')) statusActivityId = activityId;
      if (type === 'status' && text.endsWith('requested closure review')) closeRequestActivityId = activityId;
    }

    if (changes.closeRequest && creatorId && creatorId !== req.user.id) {
      notify([creatorId], t.id, 'ticket_review', `Closure review needed: ${t.number}`,
        `${req.user.name} submitted ${t.number} for closure. Open this notification to review the request; then set Closed to approve or Open to decline.`, closeRequestActivityId);
    }
    if (changes.status === 'Closed') {
      const assignedTechnicians = db.prepare(
        `SELECT DISTINCT u.id FROM users u
         WHERE u.role = 'technician' AND (
           u.id = ? OR EXISTS (SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id = ? AND ta.user_id = u.id)
         )`
      ).all(t.assignee_id, t.id).map((row) => row.id).filter((id) => id !== req.user.id);
      if (assignedTechnicians.length) {
        notify(assignedTechnicians, t.id, 'ticket_closed', `Ticket closed: ${t.number}`,
          `${t.number} has been reviewed and closed by ${req.user.name}.`, statusActivityId);
      }
    }
  });

  audit(actorRef(req.user), 'ticket.update', 'ticket', t.id, changes, clientIp(req));
  let externalDeliveries = null;
  let externalDeliveryError = null;
  if (changes.status !== undefined && ticketHasOutboundRecipients(t.id)) {
    try {
      const current = getTicketRow(t.id);
      externalDeliveries = await delivery.deliverTicketOutbound(t.id, {
        eventKey: `status:${current.updated_at}:${newId('evt')}`,
        status: current.status,
      });
    } catch (err) {
      console.error(`[delivery] Ticket ${t.id} status notification failed:`, err.message || err);
      externalDeliveryError = 'Status notification could not be completed or logged.';
    }
  }
  const payload = ticketPublic(getTicketRow(t.id), { withActivity: true });
  if (externalDeliveries) payload.externalDeliveries = externalDeliveries;
  if (externalDeliveryError) payload.externalDeliveryError = externalDeliveryError;
  res.json(payload);
}));

app.post('/api/tickets/:id/notes', requireAuth, (req, res) => {
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'Ticket not found' });
  // Management may comment on any ticket they can read; everyone else must be able to work on it.
  const mayComment = canWorkOnTicket(req.user, t) || (req.user.role === 'management' && canSeeTicket(req.user, t));
  if (!mayComment) return res.status(403).json({ error: 'No access to this ticket' });
  const body = req.body || {};
  const text = String(body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Note text is required' });
  const replyToActivityId = body.replyToActivityId ? Number(body.replyToActivityId) : null;
  const idempotencyKey = String(body.idempotencyKey || req.headers['idempotency-key'] || '').slice(0, 128) || null;
  addActivity(t.id, req.user, 'note', text, null, {
    replyToActivityId,
    idempotencyKey,
    conversationMessage: true,
  });
  db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(now(), t.id);
  res.json(ticketPublic(getTicketRow(t.id), { withActivity: true }));
});

/* ---------- attachments (private data-volume storage; 10 MB/file) ---------- */

function uploadPermission(req, res, next) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(Number(req.params.id));
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
  const mayReply = canWorkOnTicket(req.user, ticket) || (req.user.role === 'management' && canSeeTicket(req.user, ticket));
  if (!mayReply) return res.status(403).json({ error: 'No access to this ticket' });
  req.uploadTicket = ticket;
  next();
}

function parseUpload(field, multiple = false) {
  return (req, res, next) => {
    const parser = multiple ? upload.array(field, MAX_BATCH_FILES) : upload.single(field);
    parser(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'File is larger than the 10 MB limit' });
        if (err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: `No more than ${MAX_BATCH_FILES} files may be uploaded at once` });
        return res.status(400).json({ error: err.message || 'Upload failed' });
      }
      next();
    });
  };
}

function saveTicketAttachments(ticket, user, files, req, res) {
  if (!files.length) return res.status(400).json({ error: 'No file received' });
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BATCH_BYTES) {
    return res.status(400).json({ error: 'Combined upload size cannot exceed 25 MB' });
  }
  for (const file of files) {
    const error = validateAttachment(file);
    if (error) return res.status(400).json({ error: `${file.originalname}: ${error}` });
  }

  const storedFiles = files.map((file) => ({
    file,
    id: newId('att'),
    storedName: newId('file') + safeExtension(file.originalname),
  }));
  try {
    for (const item of storedFiles) fs.writeFileSync(path.join(UPLOAD_DIR, item.storedName), item.file.buffer, { flag: 'wx', mode: 0o600 });
    tx(() => {
      const names = storedFiles.map((item) => item.file.originalname);
      const replyToActivityId = req.body?.replyToActivityId ? Number(req.body.replyToActivityId) : null;
      const idempotencyKey = String(req.body?.idempotencyKey || req.headers['idempotency-key'] || '').slice(0, 128) || null;
      const activityId = addActivity(ticket.id, user, 'attachment', `Attached evidence: ${names.join(', ')}`, null, {
        replyToActivityId,
        idempotencyKey,
        conversationMessage: true,
      });
      const insert = db.prepare(
        `INSERT INTO attachments (id, ticket_id, activity_id, filename, mime, size, stored_name, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const item of storedFiles) {
        insert.run(item.id, ticket.id, activityId, item.file.originalname, item.file.mimetype,
          item.file.size, item.storedName, user.id, now());
      }
      db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(now(), ticket.id);
    });
  } catch (error) {
    for (const item of storedFiles) {
      try { fs.unlinkSync(path.join(UPLOAD_DIR, item.storedName)); } catch (_) { /* file may not have been written */ }
    }
    throw error;
  }

  audit(actorRef(user), 'ticket.attachment', 'ticket', ticket.id,
    { filenames: storedFiles.map((item) => item.file.originalname), size: storedFiles.reduce((sum, item) => sum + item.file.size, 0) }, clientIp(req));
  return res.status(201).json(ticketPublic(getTicketRow(ticket.id), { withActivity: true }));
}

app.post('/api/tickets/:id/attachments', requireAuth, uploadPermission, parseUpload('file'), (req, res) => {
  return saveTicketAttachments(req.uploadTicket, req.user, req.file ? [req.file] : [], req, res);
});

app.post('/api/tickets/:id/attachments/batch', requireAuth, uploadPermission, parseUpload('files', true), (req, res) => {
  return saveTicketAttachments(req.uploadTicket, req.user, req.files || [], req, res);
});

app.get('/api/attachments/:id', requireAuth, (req, res) => {
  const att = db.prepare('SELECT * FROM attachments WHERE id = ?').get(req.params.id);
  if (!att) return res.status(404).json({ error: 'Attachment not found' });
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(att.ticket_id);
  if (!ticket || !canSeeTicket(req.user, ticket)) return res.status(403).json({ error: 'No access to this attachment' });

  const filePath = path.join(UPLOAD_DIR, att.stored_name);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File is missing on the server' });

  const inline = INLINE_IMAGE_TYPES.has(att.mime) || att.mime === 'application/pdf';
  res.setHeader('Content-Type', inline ? att.mime : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.filename)}`);
  fs.createReadStream(filePath).pipe(res);
});

app.delete('/api/attachments/:id', requireAuth, (req, res) => {
  const attachment = db.prepare('SELECT * FROM attachments WHERE id = ?').get(req.params.id);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found' });
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(attachment.ticket_id);
  if (!ticket || !canSeeTicket(req.user, ticket)) return res.status(403).json({ error: 'No access to this attachment' });
  if (!isAdmin(req.user) && attachment.uploaded_by !== req.user.id) {
    return res.status(403).json({ error: 'Only the uploader or an administrator can delete this attachment' });
  }

  const filePath = path.join(UPLOAD_DIR, attachment.stored_name);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  db.prepare('DELETE FROM attachments WHERE id = ?').run(attachment.id);
  if (attachment.activity_id) {
    const activity = db.prepare('SELECT type FROM ticket_activity WHERE id = ?').get(attachment.activity_id);
    if (activity?.type === 'attachment') {
      const remainingNames = db.prepare('SELECT filename FROM attachments WHERE activity_id = ? ORDER BY id')
        .all(attachment.activity_id).map((row) => row.filename);
      db.prepare('UPDATE ticket_activity SET text = ? WHERE id = ?')
        .run(remainingNames.length ? `Attached evidence: ${remainingNames.join(', ')}` : 'Attachment removed', attachment.activity_id);
    }
  }
  db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(now(), ticket.id);
  audit(actorRef(req.user), 'ticket.attachment.delete', 'ticket', ticket.id,
    { attachmentId: attachment.id, filename: attachment.filename }, clientIp(req));
  res.json(ticketPublic(getTicketRow(ticket.id), { withActivity: true }));
});

app.post('/api/tickets/:id/notify', requireAuth, (req, res) => {
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(Number(req.params.id));
  if (!t) return res.status(404).json({ error: 'Ticket not found' });
  if (!canWorkOnTicket(req.user, t)) return res.status(403).json({ error: 'No access to this ticket' });
  const { channels = [], team, message } = req.body || {};
  if (!Array.isArray(channels) || channels.length === 0) return res.status(400).json({ error: 'Select at least one channel' });
  if (!message || !String(message).trim()) return res.status(400).json({ error: 'The notification message is empty' });

  addActivity(t.id, req.user, 'notify', `Notified ${team || t.team} via ${channels.join(', ')}`, String(message));
  const assigneeIds = assigneesOf(t.id).map((a) => a.id);
  notify(assigneeIds, t.id, 'notify', `Notification: ${t.number}`, `${team || t.team} notified via ${channels.join(', ')} by ${req.user.name}`);
  audit(actorRef(req.user), 'ticket.notify', 'ticket', t.id, { channels, team }, clientIp(req));
  res.json({ ok: true, delivered: { inApp: assigneeIds.length, external: 0 } });
});

/* ---------- legacy localStorage migration (admin) ---------- */

app.post('/api/tickets/import', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const { tickets = [], fallbackDataCentreId } = req.body || {};
  if (!Array.isArray(tickets)) return res.status(400).json({ error: 'tickets must be an array' });

  const centres = db.prepare('SELECT * FROM data_centres').all();
  const byName = new Map(centres.map((c) => [String(c.name).toLowerCase(), c.id]));
  const usersByName = new Map(db.prepare('SELECT id, name FROM users').all().map((u) => [String(u.name).toLowerCase(), u.id]));
  const validDate = (v) => {
    if (!v) return false;
    const d = new Date(v);
    return !Number.isNaN(d.getTime());
  };

  let created = 0;
  let skipped = 0;
  tx(() => {
    for (const legacy of tickets) {
      const title = String(legacy.title || 'Imported ticket').slice(0, 200);
      const createdAt = validDate(legacy.createdAt) ? legacy.createdAt : now();
      if (db.prepare('SELECT 1 FROM tickets WHERE title = ? AND created_at = ?').get(title, createdAt)) {
        skipped += 1;
        continue;
      }
      const dcId = byName.get(String(legacy.site || '').toLowerCase()) || fallbackDataCentreId || centres[0]?.id;
      if (!dcId) { skipped += 1; continue; }

      const status = STATUSES.includes(legacy.status) ? legacy.status : 'Open';
      const severity = ['P1', 'P2', 'P3', 'P4'].includes(legacy.severity) ? legacy.severity : 'P3';
      const assigneeId = legacy.assignee ? usersByName.get(String(legacy.assignee).toLowerCase()) || null : null;
      const number = nextTicketNumber();
      const result = db.prepare(
        `INSERT INTO tickets (number, title, description, system, category, location, impact, severity, status, source, team,
                              data_centre_id, created_by, assignee_id, aiva_alarm_id, detected_at, created_at, updated_at,
                              acknowledged_at, resolved_at, closed_at, resolution_notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, '')`
      ).run(
        number, title, String(legacy.description || ''), String(legacy.system || 'Legacy system'),
        String(legacy.category || 'Other'), String(legacy.location || ''), String(legacy.impact || ''),
        severity, status, String(legacy.source || 'Import'), String(legacy.team || 'NOC Team'),
        dcId, req.user.id, assigneeId,
        validDate(legacy.detectedAt) ? legacy.detectedAt : createdAt, createdAt, now(),
        validDate(legacy.acknowledgedAt) ? legacy.acknowledgedAt : null,
        validDate(legacy.resolvedAt) ? legacy.resolvedAt : null,
        status === 'Closed' ? (validDate(legacy.resolvedAt) ? legacy.resolvedAt : now()) : null
      );
      const id = Number(result.lastInsertRowid);
      if (assigneeId) setAssignees(id, [assigneeId]);
      addActivity(id, req.user, 'create', `Imported from the previous local version (${legacy.id || 'ticket'})`);
      if (legacy.assignee && !assigneeId) {
        addActivity(id, req.user, 'status', `Original assignee "${legacy.assignee}" has no matching user - left unassigned`);
      }
      if (status !== 'Open') addActivity(id, req.user, 'status', `Original status preserved: ${status}`);
      created += 1;
    }
  });

  audit(actorRef(req.user), 'ticket.import_legacy', 'ticket', null, { created, skipped }, clientIp(req));
  res.json({ created, skipped });
});

/* ============================================================
   alarms + AIVA
   ============================================================ */

function alarmPublic(row) {
  return {
    id: row.id,
    dataCentreId: row.data_centre_id,
    dataCentreName: row.dc_name || null,
    siteId: row.site_id,
    siteName: row.site_name,
    deviceName: row.device_name,
    deviceType: row.device_type,
    description: row.description,
    priority: row.priority,
    priorityNum: row.priority_num,
    severity: row.severity,
    category: row.category || null,
    triggeredAt: row.triggered_at,
    duration: row.duration,
    isCleared: Boolean(row.is_cleared),
    ticketId: row.ticket_id,
    ticketNumber: row.ticket_number || null,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

app.get('/api/alarms', requireAuth, requireRole(['noc_operator', 'admin', 'super_admin']), (req, res) => {
  const { dataCentreId, includeCleared } = req.query;
  const dcIds = accessibleDataCentreIds(req.user);
  if (!dcIds.length) return res.json([]);
  if (dataCentreId && !dcIds.includes(dataCentreId)) return res.status(403).json({ error: 'No access to that data centre' });

  const ids = dataCentreId ? [dataCentreId] : dcIds;
  const rows = db.prepare(
    `SELECT a.*, dc.name AS dc_name, t.number AS ticket_number
     FROM alarms a
     LEFT JOIN data_centres dc ON dc.id = a.data_centre_id
     LEFT JOIN tickets t ON t.id = a.ticket_id
     WHERE a.data_centre_id IN (${ids.map(() => '?').join(',')})
       ${includeCleared === 'true' ? '' : 'AND a.is_cleared = 0'}
     ORDER BY a.triggered_at DESC `
  ).all(...ids);
  res.json(rows.map(alarmPublic));
});

app.post('/api/alarms/sync', requireAuth, requireRole(['noc_operator', 'admin', 'super_admin']), asyncH(async (req, res) => {
  const result = await aiva.syncAll(actorRef(req.user), clientIp(req));
  if (!isAdmin(req.user)) {
    const allowed = new Set(accessibleDataCentreIds(req.user));
    result.results = (result.results || []).filter((r) => allowed.has(r.dataCentreId));
  }
  res.json(result);
}));

app.post('/api/alarms/import', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const { payload, dataCentreId } = req.body || {};
  try {
    const result = aiva.importAlarmPayload(payload, dataCentreId || null, actorRef(req.user), clientIp(req));
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/aiva/status', requireAuth, requireRole(['noc_operator', 'admin', 'super_admin']), (req, res) => {
  const cfg = aiva.publicAivaConfig();
  const dcIds = accessibleDataCentreIds(req.user);
  if (!isAdmin(req.user)) {
    const byDc = {};
    for (const [id, value] of Object.entries(cfg.lastByDc || {})) if (dcIds.includes(id)) byDc[id] = value;
    cfg.lastByDc = byDc;
    delete cfg.gatewayUrl;
    delete cfg.clientId;
  }
  res.json(cfg);
});

app.get('/api/aiva/settings', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  res.json(aiva.publicAivaConfig());
});

app.put('/api/aiva/settings', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  res.json(aiva.updateAivaSettings(req.body || {}, actorRef(req.user), clientIp(req)));
});

/* ============================================================
   dashboard
   ============================================================ */

app.get('/api/dashboard', requireAuth, (req, res) => {
  const user = req.user;
  const recentActivity = db.prepare(
    `SELECT ta.*, t.number FROM ticket_activity ta JOIN tickets t ON t.id = ta.ticket_id
     ORDER BY ta.id DESC LIMIT 10`
  ).all().map((a) => ({ id: a.id, ticketNumber: a.number, actor: a.actor_name, text: a.text, ts: a.created_at }));

  if (isAdmin(user)) {
    const open = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE status = 'Open'").get().c;
    const total = db.prepare('SELECT COUNT(*) AS c FROM tickets').get().c;
    const critical = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE severity IN ('P1','P2') AND status != 'Closed'").get().c;
    const resolved = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE status IN ('Pending close','Closed')").get().c;
    const users = db.prepare("SELECT COUNT(*) AS c FROM users WHERE active = 1 AND account_status = 'Active' AND role IN ('admin','super_admin','noc_operator','technician','management')").get().c;
    const techTotal = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'technician' AND active = 1 AND account_status = 'Active'").get().c;
    const techOnline = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'technician' AND active = 1 AND account_status = 'Active' AND availability = 'onsite'").get().c;
    const alarmsActive = db.prepare('SELECT COUNT(*) AS c FROM alarms WHERE is_cleared = 0').get().c;
    const byDc = db.prepare(
      `SELECT dc.id, dc.name, dc.code,
        (SELECT COUNT(*) FROM tickets t WHERE t.data_centre_id = dc.id) AS total,
        (SELECT COUNT(*) FROM tickets t WHERE t.data_centre_id = dc.id AND t.status != 'Closed') AS open,
        (SELECT COUNT(*) FROM alarms a WHERE a.data_centre_id = dc.id AND a.is_cleared = 0) AS alarms
       FROM data_centres dc ORDER BY dc.name`
    ).all();
    const resolvedRows = db.prepare("SELECT created_at, resolved_at, severity FROM tickets WHERE resolved_at IS NOT NULL").all();
    const sla = getSetting('sla', {});
    let met = 0;
    let mttrMs = 0;
    for (const row of resolvedRows) {
      const policy = sla[row.severity];
      if (!policy) continue;
      const due = new Date(row.created_at).getTime() + policy.resolve * 60000;
      if (new Date(row.resolved_at).getTime() <= due) met += 1;
      mttrMs += new Date(row.resolved_at).getTime() - new Date(row.created_at).getTime();
    }
    return res.json({
      role: user.role,
      totals: { tickets: total, open, critical, resolved, users, techniciansOnline: techOnline, techniciansTotal: techTotal, alarmsActive },
      ticketsByDc: byDc,
      sla: {
        resolvedTotal: resolvedRows.length,
        met,
        compliancePct: resolvedRows.length ? Math.round((met / resolvedRows.length) * 100) : null,
        mttrMinutes: resolvedRows.length ? Math.round(mttrMs / resolvedRows.length / 60000) : null,
      },
      recentActivity,
    });
  }

  if (user.role === 'management') {
    const total = db.prepare('SELECT COUNT(*) AS c FROM tickets').get().c;
    const open = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE status = 'Open'").get().c;
    const critical = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE severity IN ('P1','P2') AND status != 'Closed'").get().c;
    const resolved = db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE status IN ('Pending close','Closed')").get().c;
    const alarmsActive = db.prepare('SELECT COUNT(*) AS c FROM alarms WHERE is_cleared = 0').get().c;
    const byDc = db.prepare(
      `SELECT dc.id, dc.name, dc.code,
        (SELECT COUNT(*) FROM tickets t WHERE t.data_centre_id = dc.id) AS total,
        (SELECT COUNT(*) FROM tickets t WHERE t.data_centre_id = dc.id AND t.status != 'Closed') AS open,
        (SELECT COUNT(*) FROM alarms a WHERE a.data_centre_id = dc.id AND a.is_cleared = 0) AS alarms
       FROM data_centres dc ORDER BY dc.name`
    ).all();
    return res.json({
      role: user.role,
      totals: { tickets: total, open, critical, resolved, alarmsActive },
      ticketsByDc: byDc,
      recentActivity,
    });
  }

  if (user.role === 'customer' || user.role === 'client') {
    return res.json({ role: user.role, totals: {}, ticketsByDc: [], recentActivity: [], limited: true });
  }

  if (user.role === 'noc_operator') {
    const dcIds = accessibleDataCentreIds(user);
    const dcs = db.prepare('SELECT * FROM data_centres WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(dcIds));
    const perDc = dcIds.map((dcId) => {
      const dc = dcs.find((d) => d.id === dcId) || { id: dcId, name: dcId };
      return {
        id: dcId,
        name: dc.name,
        alarms: db.prepare('SELECT COUNT(*) AS c FROM alarms WHERE data_centre_id = ? AND is_cleared = 0').get(dcId).c,
        openTickets: db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE data_centre_id = ? AND status = 'Open'").get(dcId).c,
        availableTechnicians: db.prepare(
          `SELECT COUNT(*) AS c FROM user_data_centres udc JOIN users u ON u.id = udc.user_id
           WHERE udc.data_centre_id = ? AND u.role = 'technician' AND u.active = 1
             AND u.account_status = 'Active' AND u.availability = 'onsite'`
        ).get(dcId).c,
        technicians: db.prepare(
          `SELECT COUNT(*) AS c FROM user_data_centres udc JOIN users u ON u.id = udc.user_id
           WHERE udc.data_centre_id = ? AND u.role = 'technician' AND u.active = 1 AND u.account_status = 'Active'`
        ).get(dcId).c,
      };
    });
    const scope = dcIds.length ? `data_centre_id IN (${dcIds.map(() => '?').join(',')})` : '1=0';
    return res.json({
      role: user.role,
      totals: {
        dataCentres: dcIds.length,
        openTickets: db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE ${scope} AND status = 'Open'`).get(...dcIds).c,
        unassigned: db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE ${scope} AND assignee_id IS NULL AND status = 'Open'`).get(...dcIds).c,
        critical: db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE ${scope} AND severity IN ('P1','P2') AND status != 'Closed'`).get(...dcIds).c,
        alarmsActive: db.prepare(`SELECT COUNT(*) AS c FROM alarms WHERE ${scope.replace(/data_centre_id/g, 'data_centre_id')} AND is_cleared = 0`).get(...dcIds).c,
        availableTechnicians: perDc.reduce((s, d) => s + d.availableTechnicians, 0),
      },
      dataCentres: perDc,
      recentActivity,
    });
  }

  // technician
  const mine = "assignee_id = ? OR EXISTS (SELECT 1 FROM ticket_assignees ta WHERE ta.ticket_id = tickets.id AND ta.user_id = ?)";
  const count = (extra) => db.prepare(`SELECT COUNT(*) AS c FROM tickets WHERE (${mine}) ${extra || ''}`).get(user.id, user.id).c;
  const dcs = db.prepare(
    'SELECT dc.* FROM data_centres dc JOIN user_data_centres udc ON udc.data_centre_id = dc.id WHERE udc.user_id = ? ORDER BY dc.name'
  ).all(user.id);
  res.json({
    role: user.role,
    availability: db.prepare('SELECT availability FROM users WHERE id = ?').get(user.id).availability === 'onsite' ? 'ONSITE' : 'OFFSITE',
    totals: {
      assigned: count(),
      open: count("AND status = 'Open'"),
      pendingClose: count("AND status = 'Pending close'"),
      pendingReminder: count("AND status = 'Pending reminder'"),
      closed: count("AND status = 'Closed'"),
      resolved: count("AND status IN ('Pending close','Closed')"),
      critical: count("AND severity IN ('P1','P2') AND status != 'Closed'"),
    },
    dataCentres: dcs.map(dcRow),
    recentActivity: recentActivity.filter((a) => {
      const ticket = db.prepare(`SELECT 1 FROM tickets WHERE number = ? AND (${mine})`).get(a.ticketNumber, user.id, user.id);
      return Boolean(ticket);
    }).slice(0, 5),
  });
});

/* ============================================================
   audit log, notifications, settings
   ============================================================ */

app.get('/api/audit', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const { entity, actor, action, limit = 200 } = req.query;
  const where = [];
  const params = [];
  if (entity) { where.push('entity = ?'); params.push(entity); }
  if (actor) { where.push('actor_name = ?'); params.push(actor); }
  if (action) { where.push('action LIKE ?'); params.push(`%${action}%`); }
  const rows = db.prepare(
    `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY id DESC LIMIT ?`
  ).all(...params, Math.min(Number(limit) || 200, 1000));
  res.json(rows.map((r) => ({
    id: r.id, actorId: r.actor_id, actor: r.actor_name, action: r.action,
    entity: r.entity, entityId: r.entity_id, details: r.details, ip: r.ip, ts: r.created_at,
  })));
});

app.get('/api/notifications/stream', requireAuth, (req, res) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const set = sseClients.get(req.user.id) || new Set();
  set.add(res);
  sseClients.set(req.user.id, set);

  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch (_) { /* disconnected */ }
  }, 25000);
  req.on('close', () => {
    clearInterval(heartbeat);
    set.delete(res);
    if (!set.size) sseClients.delete(req.user.id);
  });
});

/* ---------- voice calls (WebRTC signalling over the SSE channel) ---------- */

const activeCalls = new Map(); // callId -> session
const activeCallByUser = new Map(); // userId -> callId
const RING_TIMEOUT_MS = 45000;

function publishCallEvent(userId, event, payload) {
  const data = JSON.stringify({ event, ...payload });
  for (const res of sseClients.get(userId) || []) {
    try { res.write(`event: call\ndata: ${data}\n\n`); } catch (_) { /* client disconnected */ }
  }
}

function callSessionPublic(session) {
  return {
    id: session.id,
    callId: session.id,
    callerId: session.callerId,
    callerName: session.callerName,
    calleeId: session.calleeId,
    calleeName: session.calleeName,
    ticketId: session.ticketId,
    ticketNumber: session.ticketNumber,
    status: session.status,
    startedAt: session.startedAt,
    answeredAt: session.answeredAt || null,
  };
}

function finishCall(session, status) {
  if (!session || session.finished) return;
  session.finished = true;
  session.status = status;
  if (session.ringTimer) clearTimeout(session.ringTimer);
  activeCalls.delete(session.id);
  if (activeCallByUser.get(session.callerId) === session.id) activeCallByUser.delete(session.callerId);
  if (activeCallByUser.get(session.calleeId) === session.id) activeCallByUser.delete(session.calleeId);

  const endedAt = now();
  const durationSec = session.answeredAt
    ? Math.max(0, Math.floor((new Date(endedAt) - new Date(session.answeredAt)) / 1000))
    : 0;
  db.prepare('UPDATE voice_calls SET status = ?, ended_at = ?, duration_sec = ? WHERE id = ?')
    .run(status, endedAt, durationSec, session.id);

  const eventName = status === 'declined' ? 'declined' : 'ended';
  const payload = { callId: session.id, status, durationSec };
  publishCallEvent(session.callerId, eventName, payload);
  publishCallEvent(session.calleeId, eventName, payload);
  push.sendCallUpdate(db, session.callerId, session, status).catch(() => {});
  push.sendCallUpdate(db, session.calleeId, session, status).catch(() => {});

  if (status === 'missed' || status === 'cancelled') {
    notify([session.calleeId], session.ticketId, 'missed_call',
      `Missed call from ${session.callerName}`,
      session.ticketNumber ? `Call about ${session.ticketNumber} was not answered.` : 'Your call was not answered.');
  }
  audit(actorRef({ id: session.callerId, name: session.callerName }), 'call.end', 'voice_call', session.id, { status, durationSec }, null);
}

function getCallSession(id) {
  return activeCalls.get(id) || null;
}

function callParty(session, user) {
  return session && (session.callerId === user.id || session.calleeId === user.id);
}

const STAFF_ROLES = ['super_admin', 'admin', 'noc_operator', 'technician', 'management'];

function ticketParticipantIds(ticketId) {
  return new Set([
    ...ticketConversationParticipants(ticketId, null),
    ...db.prepare('SELECT user_id FROM ticket_user_tags WHERE ticket_id = ?').all(ticketId).map((r) => r.user_id),
  ]);
}

function sharesTicketWith(aId, bId) {
  const ticketIds = db.prepare('SELECT id FROM tickets WHERE created_by = ? OR assignee_id = ?').all(aId, aId)
    .map((r) => r.id);
  const extra = db.prepare(
    `SELECT DISTINCT ticket_id AS id FROM (
       SELECT ticket_id FROM ticket_assignees WHERE user_id = ?
       UNION SELECT ticket_id FROM ticket_user_tags WHERE user_id = ?
       UNION SELECT ticket_id FROM ticket_subscriptions WHERE user_id = ?
       UNION SELECT ticket_id FROM ticket_activity WHERE actor_id = ? AND type IN ('note', 'attachment')
     )`
  ).all(aId, aId, aId, aId).map((r) => r.id);
  for (const ticketId of [...new Set([...ticketIds, ...extra])]) {
    if (ticketParticipantIds(ticketId).has(bId)) return true;
  }
  return false;
}

// Server-side call permission: staff may call each other freely; customers
// and clients may only call (and be called by) people on their own tickets.
// Supervisors have no account and can never take part.
function canCallUser(caller, callee) {
  if (!callee || callee.role === 'supervisor') return false;
  if (STAFF_ROLES.includes(caller.role) && STAFF_ROLES.includes(callee.role)) return true;
  return sharesTicketWith(caller.id, callee.id);
}

function isUserOnline(userId) {
  const set = sseClients.get(userId);
  return Boolean(set && set.size > 0);
}

app.get('/api/calls/ice-servers', requireAuth, asyncH(async (req, res) => {
  const { iceServers, turnConfigured } = await callsModule.getIceServers();
  res.json({ iceServers, turnConfigured });
}));

app.get('/api/calls/users', requireAuth, (req, res) => {
  const rows = db.prepare(
    `SELECT id, name, role, availability FROM users
     WHERE active = 1 AND account_status = 'Active' AND role != 'supervisor' AND id != ?
     ORDER BY name`
  ).all(req.user.id);
  const items = rows
    .filter((u) => canCallUser(req.user, u))
    .map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role,
      availability: u.availability || null,
      online: isUserOnline(u.id),
    }));
  res.json({ items });
});

app.get('/api/calls/missed-count', requireAuth, (req, res) => {
  const row = db.prepare(
    `SELECT COUNT(*) AS c FROM voice_calls
     WHERE callee_id = ? AND status IN ('missed', 'cancelled') AND receiver_seen_at IS NULL`
  ).get(req.user.id);
  res.json({ count: row.c });
});

app.post('/api/calls/missed-read', requireAuth, (req, res) => {
  db.prepare(
    `UPDATE voice_calls SET receiver_seen_at = ?
     WHERE callee_id = ? AND status IN ('missed', 'cancelled') AND receiver_seen_at IS NULL`
  ).run(now(), req.user.id);
  res.json({ ok: true });
});

app.get('/api/calls/history', requireAuth, (req, res) => {
  const seeAll = isAdmin(req.user) && req.query.scope === 'all';
  const rows = seeAll
    ? db.prepare(
      `SELECT vc.*, cu.name AS caller_name, ce.name AS callee_name, t.number AS ticket_number
       FROM voice_calls vc
       JOIN users cu ON cu.id = vc.caller_id
       JOIN users ce ON ce.id = vc.callee_id
       LEFT JOIN tickets t ON t.id = vc.ticket_id
       ORDER BY vc.started_at DESC LIMIT 200`
    ).all()
    : db.prepare(
      `SELECT vc.*, cu.name AS caller_name, ce.name AS callee_name, t.number AS ticket_number
       FROM voice_calls vc
       JOIN users cu ON cu.id = vc.caller_id
       JOIN users ce ON ce.id = vc.callee_id
       LEFT JOIN tickets t ON t.id = vc.ticket_id
       WHERE vc.caller_id = ? OR vc.callee_id = ?
       ORDER BY vc.started_at DESC LIMIT 50`
    ).all(req.user.id, req.user.id);
  res.json(rows.map((r) => ({
    id: r.id, callerId: r.caller_id, callerName: r.caller_name,
    calleeId: r.callee_id, calleeName: r.callee_name,
    ticketId: r.ticket_id, ticketNumber: r.ticket_number,
    status: r.status, startedAt: r.started_at, answeredAt: r.answered_at,
    endedAt: r.ended_at, durationSec: r.duration_sec,
    direction: r.caller_id === req.user.id ? 'outgoing' : 'incoming',
    otherPartyName: r.caller_id === req.user.id ? r.callee_name : r.caller_name,
  })));
});

app.post('/api/calls', requireAuth, asyncH(async (req, res) => {
  const body = req.body || {};
  const calleeId = String(body.calleeId || '');
  const ticketId = body.ticketId == null || body.ticketId === '' ? null : Number(body.ticketId);
  if (!calleeId) return res.status(400).json({ error: 'calleeId is required' });
  if (calleeId === req.user.id) return res.status(400).json({ error: 'You cannot call yourself' });

  const callee = db.prepare('SELECT * FROM users WHERE id = ?').get(calleeId);
  if (!callee || !callee.active || (callee.account_status || 'Active') !== 'Active' || callee.role === 'supervisor') {
    return res.status(400).json({ error: 'That user cannot receive calls' });
  }

  let ticket = null;
  if (ticketId) {
    ticket = getTicketRow(ticketId);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    const participants = ticketParticipantIds(ticketId);
    const callerInTicket = canSeeTicket(req.user, ticket) || participants.has(req.user.id);
    if (!callerInTicket) return res.status(403).json({ error: 'No access to this ticket' });
    const calleeEligible = participants.has(calleeId) || (
      canSeeTicket(callee, ticket) && (isAdmin(callee) || callee.role === 'noc_operator')
    );
    if (!calleeEligible) return res.status(403).json({ error: 'That user is not part of this conversation' });
  } else if (!canCallUser(req.user, callee)) {
    return res.status(403).json({ error: 'You can only call people on your own tickets' });
  }

  if (activeCallByUser.has(req.user.id)) {
    return res.status(409).json({ error: 'You are already in a call' });
  }

  const startedAt = now();
  if (activeCallByUser.has(calleeId)) {
    const busyId = newId('call');
    db.prepare(
      `INSERT INTO voice_calls (id, caller_id, callee_id, ticket_id, status, started_at, ended_at, duration_sec)
       VALUES (?, ?, ?, ?, 'busy', ?, ?, 0)`
    ).run(busyId, req.user.id, calleeId, ticketId, startedAt, startedAt);
    publishCallEvent(req.user.id, 'busy', { callId: busyId, calleeId });
    return res.json({ status: 'busy', callId: busyId });
  }

  const id = newId('call');
  const session = {
    id,
    callerId: req.user.id,
    callerName: req.user.name,
    calleeId,
    calleeName: callee.name,
    ticketId,
    ticketNumber: ticket ? ticket.number : '',
    status: 'ringing',
    startedAt,
    answeredAt: null,
    finished: false,
    ringTimer: null,
  };
  db.prepare(
    `INSERT INTO voice_calls (id, caller_id, callee_id, ticket_id, status, started_at)
     VALUES (?, ?, ?, ?, 'ringing', ?)`
  ).run(id, req.user.id, calleeId, ticketId, startedAt);
  activeCalls.set(id, session);
  activeCallByUser.set(req.user.id, id);
  activeCallByUser.set(calleeId, id);
  session.ringTimer = setTimeout(() => finishCall(session, 'missed'), RING_TIMEOUT_MS);
  session.ringTimer.unref?.();

  publishCallEvent(calleeId, 'incoming_call', callSessionPublic(session));
  push.sendIncomingCall(db, calleeId, session).catch(() => {});
  audit(actorRef(req.user), 'call.start', 'voice_call', id, { calleeId, ticketId }, clientIp(req));
  res.status(201).json({ status: 'ringing', callId: id, calleeOnline: isUserOnline(calleeId), ...callSessionPublic(session) });
}));

app.post('/api/calls/:id/signal', requireAuth, (req, res) => {
  const session = getCallSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Call not found' });
  if (!callParty(session, req.user)) return res.status(403).json({ error: 'Not part of this call' });
  if (session.finished) return res.status(410).json({ error: 'Call has ended' });
  const { kind, payload } = req.body || {};
  if (!['offer', 'answer', 'candidate'].includes(kind)) return res.status(400).json({ error: 'Invalid signal kind' });
  if (kind === 'offer' && req.user.id !== session.callerId && !(req.user.id === session.calleeId && session.status === 'accepted')) {
    return res.status(403).json({ error: 'Only the caller sends offers' });
  }
  if (kind === 'answer' && req.user.id !== session.calleeId) return res.status(403).json({ error: 'Only the callee sends answers' });
  if (kind === 'answer' && session.status !== 'accepted') return res.status(409).json({ error: 'Call is not accepted yet' });
  const otherId = req.user.id === session.callerId ? session.calleeId : session.callerId;
  publishCallEvent(otherId, 'signal', { callId: session.id, kind, payload, from: req.user.id });
  res.json({ ok: true });
});

app.post('/api/calls/:id/accept', requireAuth, (req, res) => {
  const session = getCallSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Call not found' });
  if (session.calleeId !== req.user.id) return res.status(403).json({ error: 'Only the callee can accept' });
  if (session.status !== 'ringing') return res.status(409).json({ error: 'Call is no longer ringing' });
  session.status = 'accepted';
  session.answeredAt = now();
  if (session.ringTimer) clearTimeout(session.ringTimer);
  db.prepare("UPDATE voice_calls SET status = 'accepted', answered_at = ? WHERE id = ?")
    .run(session.answeredAt, session.id);
  publishCallEvent(session.callerId, 'accepted', { callId: session.id });
  push.sendCallUpdate(db, session.callerId, session, 'accepted').catch(() => {});
  res.json(callSessionPublic(session));
});

app.post('/api/calls/:id/decline', requireAuth, (req, res) => {
  const session = getCallSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Call not found' });
  if (session.calleeId !== req.user.id) return res.status(403).json({ error: 'Only the callee can decline' });
  if (session.status !== 'ringing') return res.status(409).json({ error: 'Call is no longer ringing' });
  finishCall(session, 'declined');
  res.json({ ok: true });
});

app.post('/api/calls/:id/end', requireAuth, (req, res) => {
  const session = getCallSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'Call not found' });
  if (!callParty(session, req.user)) return res.status(403).json({ error: 'Not part of this call' });
  if (session.status === 'ringing') {
    finishCall(session, req.user.id === session.callerId ? 'cancelled' : 'declined');
  } else {
    finishCall(session, 'ended');
  }
  res.json({ ok: true });
});

app.get('/api/calls/:id', requireAuth, (req, res) => {
  const row = db.prepare(
    `SELECT vc.*, cu.name AS caller_name, ce.name AS callee_name, t.number AS ticket_number
     FROM voice_calls vc
     JOIN users cu ON cu.id = vc.caller_id
     JOIN users ce ON ce.id = vc.callee_id
     LEFT JOIN tickets t ON t.id = vc.ticket_id
     WHERE vc.id = ?`
  ).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Call not found' });
  if (row.caller_id !== req.user.id && row.callee_id !== req.user.id) {
    return res.status(403).json({ error: 'Not part of this call' });
  }
  res.json({
    id: row.id, callerId: row.caller_id, callerName: row.caller_name,
    calleeId: row.callee_id, calleeName: row.callee_name,
    ticketId: row.ticket_id, ticketNumber: row.ticket_number,
    status: row.status, startedAt: row.started_at, answeredAt: row.answered_at,
    endedAt: row.ended_at, durationSec: row.duration_sec,
  });
});

app.get('/api/notifications', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(req.user.id);
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL').get(req.user.id).c;
  res.json({
    unread,
    items: rows.map((n) => ({
      id: n.id, ticketId: n.ticket_id, activityId: n.activity_id || null, type: n.type, title: n.title, body: n.body, readAt: n.read_at, ts: n.created_at,
    })),
  });
});

app.post('/api/notifications/read', requireAuth, (req, res) => {
  const { ids, all } = req.body || {};
  const readAt = now();
  let openedIds = [];
  if (all) {
    const unreadRows = db.prepare('SELECT id FROM notifications WHERE user_id = ? AND read_at IS NULL').all(req.user.id);
    openedIds = unreadRows.map((row) => row.id);
    db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL').run(readAt, req.user.id);
  } else if (Array.isArray(ids) && ids.length) {
    const uniqueIds = [...new Set(ids.map(Number).filter(Number.isInteger))];
    const select = db.prepare('SELECT id, read_at FROM notifications WHERE id = ? AND user_id = ?');
    const update = db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL');
    for (const id of uniqueIds) {
      const row = select.get(id, req.user.id);
      if (!row) continue;
      if (!row.read_at) {
        update.run(readAt, id, req.user.id);
        openedIds.push(id);
      }
    }
  }
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL').get(req.user.id).c;
  res.json({ ok: true, openedIds, readAt, unread });
});

app.post('/api/notifications/read-conversation', requireAuth, (req, res) => {
  const ticketId = Number((req.body || {}).ticketId);
  if (!Number.isInteger(ticketId) || ticketId <= 0) return res.status(400).json({ error: 'A valid ticketId is required' });
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
  if (!canSeeTicket(req.user, ticket)) return res.status(403).json({ error: 'No access to this ticket' });

  const readAt = now();
  const openedIds = db.prepare(
    `SELECT id FROM notifications WHERE user_id = ? AND ticket_id = ? AND read_at IS NULL`
  ).all(req.user.id, ticketId).map((row) => row.id);
  if (openedIds.length) {
    const update = db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL');
    for (const id of openedIds) update.run(readAt, id, req.user.id);
  }
  const reviewed = req.user.id === ticketCreatorId(ticket)
    ? promoteClosureRequestOnReviewOpen(req.user, ticketId)
    : false;
  const unread = db.prepare('SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND read_at IS NULL').get(req.user.id).c;
  res.json({ ok: true, openedIds, readAt, unread, closureReviewPromoted: reviewed });
});

app.get('/api/settings', requireAuth, (req, res) => {
  res.json({ sla: getSetting('sla', {}), org: getSetting('org', {}) });
});

app.get('/api/sla-performance', requireAuth, (req, res) => {
  res.json(slaPerformanceForUser(req.user));
});

/* ---------- Activity reports ---------- */

const reportRoles = requireRole('noc_operator', 'technician', ...ADMIN_ROLES);

app.get('/api/reports/activity', requireAuth, reportRoles, (req, res) => {
  try {
    res.json(activityReportForUser(req.user, {
      from: req.query.from,
      to: req.query.to,
      label: req.query.label,
    }));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || 'Could not build report' });
  }
});

app.get('/api/reports/recipients', requireAuth, reportRoles, (req, res) => {
  const rows = db.prepare(
    `SELECT id, name, email, role FROM users
     WHERE active = 1 AND email IS NOT NULL AND TRIM(email) != ''
       AND role IN ('supervisor','management','admin','super_admin')
     ORDER BY CASE role WHEN 'supervisor' THEN 0 WHEN 'management' THEN 1 ELSE 2 END, name`
  ).all();
  res.json({ items: rows });
});

app.post('/api/reports/activity/email', requireAuth, reportRoles, asyncH(async (req, res) => {
  const body = req.body || {};
  const report = activityReportForUser(req.user, { from: body.from, to: body.to, label: body.label });

  const ids = Array.isArray(body.recipientIds) ? body.recipientIds.map(String) : [];
  const addresses = [];
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(
      `SELECT email FROM users
       WHERE active = 1 AND email IS NOT NULL AND TRIM(email) != '' AND id IN (${placeholders})`
    ).all(...ids);
    addresses.push(...rows.map((r) => r.email));
  }

  const extraRaw = Array.isArray(body.extraEmails) ? body.extraEmails.join(',') : String(body.extraEmails || '');
  for (const address of extraRaw.split(/[,;\s]+/).map((value) => value.trim()).filter(Boolean)) {
    if (!delivery.isEmail(address)) return res.status(400).json({ error: `Invalid email address: ${address}` });
    addresses.push(address);
  }

  const recipients = [...new Map(addresses.map((address) => [address.toLowerCase(), address])).values()];
  if (!recipients.length) {
    return res.status(400).json({ error: 'Select at least one recipient or enter a valid email address' });
  }

  const note = String(body.note || '').slice(0, 4000);
  const subject = String(body.subject || '').trim().slice(0, 200)
    || `NOC Shift Report — ${report.range.label || report.range.from}`;
  const html = activityReportHtml(report, { note });
  const text = activityReportText(report, { note });

  const auditActor = actorRef(req.user);
  const auditIp = clientIp(req);
  const auditBase = {
    from: report.range.from,
    to: report.range.to,
    tickets: report.summary.opened,
    recipients,
  };

  // Respond immediately: the SMTP handshake/send runs in the background so the
  // operator does not wait on Gmail. The final outcome is recorded in audit log.
  res.json({ ok: true, queued: true, recipients, tickets: report.summary.opened });

  delivery.sendEmail(recipients.join(', '), subject, text, { html })
    .then((result) => {
      audit(
        auditActor,
        'report.activity_email',
        'report',
        null,
        { ...auditBase, ok: Boolean(result.ok), error: result.error || null },
        auditIp
      );
      if (!result.ok) console.error('[report-email]', result.error);
    })
    .catch((err) => {
      const message = err && err.message ? err.message : String(err);
      console.error('[report-email] background send failed:', message);
      try {
        audit(auditActor, 'report.activity_email', 'report', null, { ...auditBase, ok: false, error: message }, auditIp);
      } catch (_) { /* audit is best-effort */ }
    });
}));

app.put('/api/settings/sla', requireAuth, requireRole(ADMIN_ROLES), (req, res) => {
  const body = req.body || {};
  const sla = {};
  for (const sev of ['P1', 'P2', 'P3', 'P4']) {
    const item = body[sev];
    if (!item) return res.status(400).json({ error: `Missing SLA for ${sev}` });
    const response = Number(item.response);
    const resolve = Number(item.resolve);
    if (!Number.isFinite(response) || response <= 0 || !Number.isFinite(resolve) || resolve <= 0) {
      return res.status(400).json({ error: `SLA for ${sev} must be positive numbers (minutes)` });
    }
    if (resolve < response) return res.status(400).json({ error: `Resolve time for ${sev} cannot be shorter than response time` });
    sla[sev] = { response, resolve };
  }
  setSetting('sla', sla);
  audit(actorRef(req.user), 'settings.sla.update', 'settings', 'sla', sla, clientIp(req));
  res.json({ sla });
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, app: 'NOC Desk', version: '3.0', time: now() });
});

/* ============================================================
   static GUI
   ============================================================ */

// Serve only the frontend bundle. A broad static root would also expose backend
// files and private uploaded data beneath backend/data to unauthenticated users.
for (const asset of ['app.js', 'styles.css', 'theme-init.js', 'mobile-config.js', 'logo-globe.png']) {
  app.get(`/${asset}`, (_req, res) => res.sendFile(path.join(ROOT, asset)));
}
app.get('/', (_req, res) => res.sendFile(path.join(ROOT, 'index.html')));
app.get('/setup', (_req, res) => res.sendFile(path.join(ROOT, 'index.html')));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: `No route for ${req.method} ${req.path}` });
  res.status(404).send('Not found');
});

app.use((err, req, res, _next) => {
  console.error('[HTTP]', err.message);
  if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'Internal server error' });
  res.status(500).send('Internal server error');
});

/* ============================================================
   start
   ============================================================ */

// Pending reminders: when the reminder time is reached the ticket reopens and
// the assigned technicians are notified.
function checkPendingReminders() {
  const due = db.prepare(
    "SELECT * FROM tickets WHERE status = 'Pending reminder' AND pending_until IS NOT NULL AND pending_until <= ?"
  ).all(now());
  for (const t of due) {
    db.prepare("UPDATE tickets SET status = 'Open', pending_until = NULL, updated_at = ? WHERE id = ?").run(now(), t.id);
    addActivity(t.id, null, 'status', 'Pending reminder reached - ticket reopened');
    notify(assigneesOf(t.id).map((a) => a.id), t.id, 'reminder', `Reminder: ${t.number}`, `${t.title} - the reminder time was reached, the ticket is Open again.`);
  }
}
setInterval(checkPendingReminders, 60000).unref();

const server = app.listen(PORT, HOST, () => {
  console.log(`NOC Desk backend listening on http://${HOST}:${PORT}`);
  aiva.startAutoSync(console);
});

module.exports = { app, server };

