/* ============================================================
   NOC Desk backend - authentication, sessions and RBAC
   ============================================================ */

'use strict';

const crypto = require('node:crypto');
const { db, now, hashToken, verifyPassword } = require('./db');

const SESSION_COOKIE = 'noc_session';
const SESSION_DAYS = 7;
const REMEMBER_SESSION_DAYS = 3650;
const ADMIN_ROLES = ['admin', 'super_admin'];
// Roles that can read every data centre's tickets but cannot change them.
const READ_ONLY_ROLES = ['management'];
// Roles with no ticket access at all (permissions still to be defined).
const NO_ACCESS_ROLES = ['customer', 'client'];

/* ---------- sessions ---------- */

function createSession(user, req, remember = false) {
  const token = crypto.randomBytes(32).toString('base64url');
  const days = remember ? REMEMBER_SESSION_DAYS : SESSION_DAYS;
  const expires = new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
  db.prepare(
    `INSERT INTO sessions (id, user_id, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(hashToken(token), user.id, now(), expires, req.ip || '', String(req.headers['user-agent'] || '').slice(0, 300));
  return { token, expires, days };
}

function cookieOptions(req, days = SESSION_DAYS) {
  const secure = req.secure || String(req.headers['x-forwarded-proto'] || '') === 'https';
  const nativeAppOrigin = ['https://localhost', 'capacitor://localhost'].includes(req.headers.origin);
  const sameSite = nativeAppOrigin ? 'None' : 'Lax';
  return `Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${days * 24 * 3600}${secure ? '; Secure' : ''}`;
}

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > -1) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function sessionUser(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return null;
  const row = db.prepare(
    `SELECT s.id AS session_id, s.expires_at, u.id, u.name, u.email, u.role, u.active, u.account_status, u.availability
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ?`
  ).get(hashToken(token));
  if (!row) return null;
  if (row.expires_at < now()) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    return null;
  }
  if (!row.active || row.account_status !== 'Active' || row.role === 'supervisor') return null;
  return row;
}

function destroySession(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE id = ?').run(hashToken(token));
}

/* ---------- rate limiting (in-memory, per IP + email) ---------- */

const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;
let lastRateLimitCleanupAt = 0;

function rateLimitKey(req, email) {
  return crypto.createHash('sha256')
    .update(`${req.ip || 'unknown'}|${String(email || '').toLowerCase()}`)
    .digest('hex');
}

function isRateLimited(req, email) {
  const timestamp = Date.now();
  if (timestamp - lastRateLimitCleanupAt >= WINDOW_MS) {
    db.prepare('DELETE FROM login_attempts WHERE window_started_at <= ?').run(timestamp - WINDOW_MS);
    lastRateLimitCleanupAt = timestamp;
  }
  const key = rateLimitKey(req, email);
  const entry = db.prepare('SELECT window_started_at, attempt_count FROM login_attempts WHERE rate_key = ?').get(key);
  if (!entry) return false;
  if (timestamp - entry.window_started_at >= WINDOW_MS) {
    db.prepare('DELETE FROM login_attempts WHERE rate_key = ?').run(key);
    return false;
  }
  return entry.attempt_count >= MAX_ATTEMPTS;
}

function recordFailure(req, email) {
  const timestamp = Date.now();
  db.prepare(
    `INSERT INTO login_attempts (rate_key, window_started_at, attempt_count)
     VALUES (?, ?, 1)
     ON CONFLICT(rate_key) DO UPDATE SET
       attempt_count = CASE
         WHEN excluded.window_started_at - login_attempts.window_started_at >= ? THEN 1
         ELSE login_attempts.attempt_count + 1
       END,
       window_started_at = CASE
         WHEN excluded.window_started_at - login_attempts.window_started_at >= ? THEN excluded.window_started_at
         ELSE login_attempts.window_started_at
       END`
  ).run(rateLimitKey(req, email), timestamp, WINDOW_MS, WINDOW_MS);
}

function clearFailures(req, email) {
  db.prepare('DELETE FROM login_attempts WHERE rate_key = ?').run(rateLimitKey(req, email));
}

/* ---------- express middleware ---------- */

function attachUser(req, _res, next) {
  req.user = sessionUser(req);
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const flat = roles.flat();
    if (!flat.includes(req.user.role)) {
      return res.status(403).json({ error: 'You do not have permission to do that' });
    }
    next();
  };
}

const isAdmin = (user) => Boolean(user && ADMIN_ROLES.includes(user.role));

/* ---------- data-centre scoping ---------- */

function userDataCentreIds(userId) {
  return db.prepare('SELECT data_centre_id FROM user_data_centres WHERE user_id = ?')
    .all(userId).map((r) => r.data_centre_id);
}

function accessibleDataCentreIds(user) {
  if (!user) return [];
  // Admins, NOC Operators and Management are authorized across every site.
  if (isAdmin(user) || user.role === 'noc_operator' || READ_ONLY_ROLES.includes(user.role)) {
    return db.prepare('SELECT id FROM data_centres').all().map((r) => r.id);
  }
  if (NO_ACCESS_ROLES.includes(user.role)) return [];
  return userDataCentreIds(user.id);
}

function canAccessDataCentre(user, dcId) {
  if (!user || !dcId) return false;
  if (isAdmin(user) || user.role === 'noc_operator' || READ_ONLY_ROLES.includes(user.role)) {
    return Boolean(db.prepare('SELECT 1 FROM data_centres WHERE id = ?').get(dcId));
  }
  if (NO_ACCESS_ROLES.includes(user.role)) return false;
  return userDataCentreIds(user.id).includes(dcId);
}

function canSeeTicket(user, ticket) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (user.role === 'noc_operator') return canAccessDataCentre(user, ticket.data_centre_id);
  if (READ_ONLY_ROLES.includes(user.role)) return true;
  if (user.role === 'technician') {
    return ticket.assignee_id === user.id || Boolean(
      db.prepare('SELECT 1 FROM ticket_assignees WHERE ticket_id = ? AND user_id = ?').get(ticket.id, user.id)
    );
  }
  return false;
}

function canWorkOnTicket(user, ticket) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (user.role === 'noc_operator') return canAccessDataCentre(user, ticket.data_centre_id);
  if (user.role === 'technician') {
    return ticket.assignee_id === user.id || Boolean(
      db.prepare('SELECT 1 FROM ticket_assignees WHERE ticket_id = ? AND user_id = ?').get(ticket.id, user.id)
    );
  }
  return false;
}

/* ---------- password policy ---------- */

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 10) {
    return 'Password must be at least 10 characters long';
  }
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must contain letters and at least one number';
  }
  return null;
}

module.exports = {
  SESSION_COOKIE,
  REMEMBER_SESSION_DAYS,
  ADMIN_ROLES,
  READ_ONLY_ROLES,
  NO_ACCESS_ROLES,
  createSession,
  cookieOptions,
  sessionUser,
  destroySession,
  attachUser,
  requireAuth,
  requireRole,
  isAdmin,
  accessibleDataCentreIds,
  canAccessDataCentre,
  canSeeTicket,
  canWorkOnTicket,
  validatePassword,
  verifyPassword,
  isRateLimited,
  recordFailure,
  clearFailures,
};
