/* ============================================================
   NOC Desk backend - database layer
   SQLite (node:sqlite) with schema, secure seeding and helpers.
   ============================================================ */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

// Load local .env (repo root or backend/) for variables not already set in the
// environment. Docker Compose injects these directly; this covers running
// `node backend/server.js` by hand. Explicit empty values are left untouched.
try {
  for (const envFile of [path.join(__dirname, '..', '.env'), path.join(__dirname, '.env')]) {
    if (!fs.existsSync(envFile)) continue;
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
} catch (_) { /* .env is optional; real environment variables always win */ }

const DATA_DIR = process.env.NOC_DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = process.env.NOC_DB_PATH || path.join(DATA_DIR, 'noc-desk.db');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);

/* ---------- small helpers ---------- */

const now = () => new Date().toISOString();

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(9).toString('hex')}`;
}

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  }
}

/* ---------- secret key + encryption (AIVA token at rest) ---------- */

const KEY_PATH = path.join(DATA_DIR, 'secret.key');

function loadSecretKey() {
  if (process.env.NOC_SECRET) {
    return crypto.createHash('sha256').update(process.env.NOC_SECRET).digest();
  }
  if (fs.existsSync(KEY_PATH)) {
    return Buffer.from(fs.readFileSync(KEY_PATH, 'utf8').trim(), 'hex');
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_PATH, key.toString('hex'), { mode: 0o600 });
  return key;
}

const SECRET_KEY = loadSecretKey();

function encryptText(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SECRET_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join('.');
}

function decryptText(payload) {
  if (!payload) return '';
  try {
    const [ivB64, tagB64, dataB64] = String(payload).split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', SECRET_KEY, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  } catch (_) {
    return '';
  }
}

/* ---------- password hashing (scrypt) ---------- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  return crypto.timingSafeEqual(expected, actual);
}

/* ---------- one-time setup / reset tokens ---------- */

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createSetupToken(userId, purpose, createdBy, ttlDays = 7) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 3600 * 1000).toISOString();
  db.prepare(
    `INSERT INTO setup_tokens (id, user_id, token_hash, purpose, expires_at, used_at, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
  ).run(newId('st'), userId, hashToken(token), purpose, expiresAt, now(), createdBy || null);
  return { token, expiresAt };
}

/* ---------- settings ---------- */

function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch (_) { return row.value; }
}

function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, JSON.stringify(value));
}

/* ---------- audit log ---------- */

function audit(actor, action, entity, entityId, details, ip) {
  db.prepare(
    `INSERT INTO audit_log (actor_id, actor_name, action, entity, entity_id, details, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    actor ? actor.id : null,
    actor ? actor.name : 'system',
    action,
    entity || null,
    entityId == null ? null : String(entityId),
    details ? JSON.stringify(details) : null,
    ip || null,
    now()
  );
}

/* ---------- schema ---------- */

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    username      TEXT,
    email         TEXT UNIQUE COLLATE NOCASE,
    password_hash TEXT,
    role          TEXT NOT NULL CHECK (role IN ('super_admin','admin','noc_operator','technician','management','customer','client','supervisor')),
    active        INTEGER NOT NULL DEFAULT 1,
    account_status TEXT NOT NULL DEFAULT 'Active',
    availability  TEXT NOT NULL DEFAULT 'offsite' CHECK (availability IN ('onsite','offsite')),
    whatsapp      TEXT,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    last_shift_started_at TEXT,
    last_shift_ended_at   TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE IF NOT EXISTS data_centres (
    id          TEXT PRIMARY KEY,
    code        TEXT NOT NULL UNIQUE,
    name        TEXT NOT NULL UNIQUE,
    location    TEXT DEFAULT '',
    description TEXT DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
    aiva_site_id TEXT DEFAULT '',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_data_centres (
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    data_centre_id TEXT NOT NULL REFERENCES data_centres(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, data_centre_id)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    ip         TEXT,
    user_agent TEXT
  );

  CREATE TABLE IF NOT EXISTS login_attempts (
    rate_key          TEXT PRIMARY KEY,
    window_started_at INTEGER NOT NULL,
    attempt_count     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS setup_tokens (
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    purpose    TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at    TEXT,
    created_at TEXT NOT NULL,
    created_by TEXT
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    number          TEXT NOT NULL UNIQUE,
    title           TEXT NOT NULL,
    description     TEXT NOT NULL DEFAULT '',
    system          TEXT NOT NULL DEFAULT '',
    category        TEXT NOT NULL DEFAULT 'Other',
    location        TEXT NOT NULL DEFAULT '',
    impact          TEXT NOT NULL DEFAULT '',
    severity        TEXT NOT NULL DEFAULT 'P3' CHECK (severity IN ('P1','P2','P3','P4')),
    status          TEXT NOT NULL DEFAULT 'Open'
                    CHECK (status IN ('Open','Pending close','Pending reminder','Closed')),
    pending_until   TEXT,
    source          TEXT NOT NULL DEFAULT 'Manual',
    team            TEXT NOT NULL DEFAULT 'NOC Team',
    data_centre_id  TEXT REFERENCES data_centres(id) ON DELETE SET NULL,
    created_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
    assignee_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
    aiva_alarm_id   TEXT,
    detected_at     TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    acknowledged_at TEXT,
    resolved_at     TEXT,
    closed_at       TEXT,
    resolution_notes TEXT NOT NULL DEFAULT '',
    email_recipients TEXT NOT NULL DEFAULT '',
    whatsapp_number  TEXT NOT NULL DEFAULT '',
    whatsapp_recipients TEXT NOT NULL DEFAULT '[]',
    supervisor_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
    creation_key     TEXT
  );

  CREATE TABLE IF NOT EXISTS ticket_assignees (
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (ticket_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS ticket_user_tags (
    ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tagged_by  TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (ticket_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS attachments (
    id          TEXT PRIMARY KEY,
    ticket_id   INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    activity_id INTEGER,
    filename    TEXT NOT NULL,
    mime        TEXT,
    size        INTEGER NOT NULL DEFAULT 0,
    stored_name TEXT NOT NULL,
    uploaded_by TEXT,
    created_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS alarms (
    id             TEXT PRIMARY KEY,
    data_centre_id TEXT,
    site_id        TEXT,
    site_name      TEXT,
    device_name    TEXT,
    device_type    TEXT,
    description    TEXT,
    priority       TEXT,
    priority_num   INTEGER,
    severity       TEXT,
    category       TEXT,
    team           TEXT,
    triggered_at   TEXT,
    duration       TEXT,
    is_cleared     INTEGER NOT NULL DEFAULT 0,
    ticket_id      INTEGER,
    first_seen_at  TEXT NOT NULL,
    last_seen_at   TEXT NOT NULL,
    raw            TEXT
  );

  CREATE TABLE IF NOT EXISTS ticket_activity (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    actor_id   TEXT,
    actor_name TEXT NOT NULL,
    type       TEXT NOT NULL,
    text       TEXT NOT NULL,
    message    TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ticket_subscriptions (
    ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    PRIMARY KEY (ticket_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ticket_id  INTEGER,
    activity_id INTEGER,
    type       TEXT NOT NULL,
    title      TEXT NOT NULL,
    body       TEXT,
    read_at    TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS push_devices (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token      TEXT NOT NULL UNIQUE,
    platform   TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS external_message_deliveries (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id  INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    channel    TEXT NOT NULL,
    recipient  TEXT,
    event_key  TEXT NOT NULL DEFAULT 'created',
    status     TEXT NOT NULL,
    error      TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS voice_calls (
    id           TEXT PRIMARY KEY,
    caller_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    callee_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ticket_id    INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    status       TEXT NOT NULL,
    started_at   TEXT NOT NULL,
    answered_at  TEXT,
    ended_at     TEXT,
    duration_sec INTEGER NOT NULL DEFAULT 0,
    receiver_seen_at TEXT
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id   TEXT,
    actor_name TEXT,
    action     TEXT NOT NULL,
    entity     TEXT,
    entity_id  TEXT,
    details    TEXT,
    ip         TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_tickets_dc        ON tickets(data_centre_id);
  CREATE INDEX IF NOT EXISTS idx_tickets_assignee  ON tickets(assignee_id);
  CREATE INDEX IF NOT EXISTS idx_tickets_status    ON tickets(status);
  CREATE INDEX IF NOT EXISTS idx_alarms_dc        ON alarms(data_centre_id);
  CREATE INDEX IF NOT EXISTS idx_alarms_ticket    ON alarms(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_activity_ticket  ON ticket_activity(ticket_id);
  CREATE INDEX IF NOT EXISTS idx_ticket_assignees ON ticket_assignees(user_id);
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);
  CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices(user_id);
  CREATE INDEX IF NOT EXISTS idx_audit_created    ON audit_log(created_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_user    ON sessions(user_id);

  -- Technician-only hourly data centre inspection checklist (07:00 -> 06:00)
  CREATE TABLE IF NOT EXISTS inspection_reports (
    id                TEXT PRIMARY KEY,
    site_name         TEXT NOT NULL,
    site_code         TEXT NOT NULL DEFAULT '',
    inspection_date   TEXT NOT NULL,
    shift             TEXT NOT NULL,
    technician_names  TEXT NOT NULL DEFAULT '',
    supervisor_email  TEXT NOT NULL DEFAULT '',
    created_by        TEXT NOT NULL,
    created_by_name   TEXT NOT NULL DEFAULT '',
    status            TEXT NOT NULL DEFAULT 'draft',
    hours_completed   INTEGER NOT NULL DEFAULT 0,
    failure_count     INTEGER NOT NULL DEFAULT 0,
    pdf_stored_name   TEXT,
    email_status      TEXT NOT NULL DEFAULT 'pending',
    email_error       TEXT,
    email_sent_at     TEXT,
    submitted_at      TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    UNIQUE(site_name, inspection_date, shift, created_by)
  );

  CREATE TABLE IF NOT EXISTS inspection_hour_results (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    report_id     TEXT NOT NULL REFERENCES inspection_reports(id) ON DELETE CASCADE,
    hour_index    INTEGER NOT NULL,
    hour_label    TEXT NOT NULL,
    results_json  TEXT NOT NULL DEFAULT '{}',
    failure_count INTEGER NOT NULL DEFAULT 0,
    saved_by      TEXT,
    saved_by_name TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL,
    UNIQUE(report_id, hour_index)
  );

  CREATE INDEX IF NOT EXISTS idx_inspection_reports_creator ON inspection_reports(created_by, inspection_date);
  CREATE INDEX IF NOT EXISTS idx_inspection_hours_report   ON inspection_hour_results(report_id);

  -- Technician-only Daily Shift Report (equipment / operations log)
  CREATE TABLE IF NOT EXISTS daily_shift_reports (
    id                TEXT PRIMARY KEY,
    technician_id     TEXT NOT NULL,
    technician_name   TEXT NOT NULL DEFAULT '',
    data_centre_id    TEXT,
    data_centre_name  TEXT NOT NULL DEFAULT '',
    report_date       TEXT NOT NULL,
    shift             TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'draft',
    data_json         TEXT NOT NULL DEFAULT '{}',
    fault_count       INTEGER NOT NULL DEFAULT 0,
    alarm_count       INTEGER NOT NULL DEFAULT 0,
    pdf_stored_name   TEXT,
    submitted_at      TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    UNIQUE(technician_id, report_date, shift)
  );

  CREATE INDEX IF NOT EXISTS idx_daily_shift_tech   ON daily_shift_reports(technician_id, report_date);
  CREATE INDEX IF NOT EXISTS idx_daily_shift_filter ON daily_shift_reports(report_date, shift, status);

  -- WhatsApp report delivery: saved recipient numbers and per-message history/status
  CREATE TABLE IF NOT EXISTS whatsapp_recipients (
    id              TEXT PRIMARY KEY,
    phone           TEXT NOT NULL UNIQUE,
    name            TEXT NOT NULL DEFAULT '',
    created_by      TEXT,
    created_by_name TEXT NOT NULL DEFAULT '',
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS whatsapp_messages (
    id               TEXT PRIMARY KEY,
    report_type      TEXT NOT NULL,
    report_id        TEXT,
    report_label     TEXT NOT NULL DEFAULT '',
    recipient_phone  TEXT NOT NULL,
    recipient_name   TEXT NOT NULL DEFAULT '',
    sender_number    TEXT NOT NULL DEFAULT '',
    message_text     TEXT NOT NULL DEFAULT '',
    pdf_file_name    TEXT NOT NULL DEFAULT '',
    wa_message_id    TEXT,
    status           TEXT NOT NULL DEFAULT 'queued',
    error            TEXT,
    sent_by          TEXT,
    sent_by_name     TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    sent_at          TEXT,
    delivered_at     TEXT,
    read_at          TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_wa_messages_phone ON whatsapp_messages(recipient_phone, created_at);
  CREATE INDEX IF NOT EXISTS idx_wa_messages_status ON whatsapp_messages(status);
  CREATE INDEX IF NOT EXISTS idx_wa_messages_wamid ON whatsapp_messages(wa_message_id);
`);

/* ---------- migrations (idempotent, additive) ---------- */

function migrateUserManagement() {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  const add = (name, ddl) => {
    if (!cols.includes(name)) {
      db.exec(`ALTER TABLE users ADD COLUMN ${ddl}`);
      cols.push(name);
    }
  };

  add('username', 'username TEXT');
  add('account_status', "account_status TEXT NOT NULL DEFAULT 'Active'");
  add('must_change_password', 'must_change_password INTEGER NOT NULL DEFAULT 0');
  add('last_shift_started_at', 'last_shift_started_at TEXT');
  add('last_shift_ended_at', 'last_shift_ended_at TEXT');

  // Legacy active flag -> account_status.
  db.exec(`
    UPDATE users
       SET account_status = CASE WHEN active = 1 THEN 'Active' ELSE 'Inactive' END
     WHERE account_status IS NULL OR account_status = ''
  `);

  // Unique usernames derived from email local-parts for existing users.
  const missing = db.prepare("SELECT id, email FROM users WHERE role != 'supervisor' AND (username IS NULL OR username = '')").all();
  if (missing.length) {
    const taken = new Set(
      db.prepare("SELECT username FROM users WHERE username IS NOT NULL AND username != ''").all()
        .map((r) => String(r.username).toLowerCase())
    );
    for (const u of missing) {
      const base = String(u.email).split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'user';
      let candidate = base;
      let i = 1;
      while (taken.has(candidate)) { candidate = `${base}${i}`; i += 1; }
      taken.add(candidate);
      db.prepare('UPDATE users SET username = ? WHERE id = ?').run(candidate, u.id);
    }
  }

  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE)');
}

migrateUserManagement();

// v3.1 - new role set (NOC Operator, Management, Customer, Client) and the
// technician Onsite/Offsite status. SQLite cannot alter CHECK constraints, so
// the users table is rebuilt in place, preserving every row and id.
function migrateRolesAndAvailability() {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get()?.sql || '';
  const needsRebuild = sql.includes("'noc_engineer'") || sql.includes("'online'") || !sql.includes("'supervisor'");
  if (!needsRebuild) return;

  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE users_new (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        username      TEXT,
        email         TEXT UNIQUE COLLATE NOCASE,
        password_hash TEXT,
        role          TEXT NOT NULL CHECK (role IN ('super_admin','admin','noc_operator','technician','management','customer','client','supervisor')),
        active        INTEGER NOT NULL DEFAULT 1,
        account_status TEXT NOT NULL DEFAULT 'Active',
        availability  TEXT NOT NULL DEFAULT 'offsite' CHECK (availability IN ('onsite','offsite')),
        whatsapp      TEXT,
        must_change_password INTEGER NOT NULL DEFAULT 0,
        last_shift_started_at TEXT,
        last_shift_ended_at   TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        last_login_at TEXT
      );
      INSERT INTO users_new (id, name, username, email, password_hash, role, active, account_status,
                             availability, whatsapp, must_change_password, last_shift_started_at, last_shift_ended_at,
                             created_at, updated_at, last_login_at)
      SELECT id, name, username, email, password_hash,
             CASE role WHEN 'noc_engineer' THEN 'noc_operator' ELSE role END,
             active, account_status,
             CASE availability WHEN 'online' THEN 'onsite' WHEN 'offline' THEN 'offsite' ELSE availability END,
             NULL,
             must_change_password, last_shift_started_at, last_shift_ended_at,
             created_at, updated_at, last_login_at
      FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE);
    `);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    db.exec('PRAGMA foreign_keys = ON');
    throw err;
  }
  db.exec('PRAGMA foreign_keys = ON');
}

migrateRolesAndAvailability();

// Shared WhatsApp report links: expiring unguessable read-only tokens + saved WA number.
function migrateReportSharing() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_shares (
      token            TEXT PRIMARY KEY,
      report_type      TEXT NOT NULL,
      report_id        TEXT,
      reference        TEXT NOT NULL DEFAULT '',
      title            TEXT NOT NULL DEFAULT '',
      report_date      TEXT NOT NULL DEFAULT '',
      whatsapp_number  TEXT NOT NULL DEFAULT '',
      view_json        TEXT NOT NULL DEFAULT '{}',
      created_by       TEXT,
      created_by_name  TEXT NOT NULL DEFAULT '',
      created_at       TEXT NOT NULL,
      expires_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_report_shares_report ON report_shares(report_type, report_id);
  `);
  const addColumnIfMissing = (table, column, ddl) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };
  addColumnIfMissing('daily_shift_reports', 'whatsapp_number', "whatsapp_number TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('inspection_reports', 'whatsapp_number', "whatsapp_number TEXT NOT NULL DEFAULT ''");
}
migrateReportSharing();

// v3.2 - ticket lifecycle states (Open / Pending close / Pending reminder / Closed)
// plus the pending-reminder time. Existing states are mapped forward; timestamps
// (acknowledged/resolved/closed) are preserved.
function migrateTicketStates() {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'tickets'").get()?.sql || '';
  const needsRebuild = sql.includes("'New'") || sql.includes("'In Progress'");

  if (needsRebuild) {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE tickets_new (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          number          TEXT NOT NULL UNIQUE,
          title           TEXT NOT NULL,
          description     TEXT NOT NULL DEFAULT '',
          system          TEXT NOT NULL DEFAULT '',
          category        TEXT NOT NULL DEFAULT 'Other',
          location        TEXT NOT NULL DEFAULT '',
          impact          TEXT NOT NULL DEFAULT '',
          severity        TEXT NOT NULL DEFAULT 'P3' CHECK (severity IN ('P1','P2','P3','P4')),
          status          TEXT NOT NULL DEFAULT 'Open'
                          CHECK (status IN ('Open','Pending close','Pending reminder','Closed')),
          pending_until   TEXT,
          source          TEXT NOT NULL DEFAULT 'Manual',
          team            TEXT NOT NULL DEFAULT 'NOC Team',
          data_centre_id  TEXT REFERENCES data_centres(id) ON DELETE SET NULL,
          created_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
          assignee_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
          aiva_alarm_id   TEXT,
          detected_at     TEXT,
          created_at      TEXT NOT NULL,
          updated_at      TEXT NOT NULL,
          acknowledged_at TEXT,
          resolved_at     TEXT,
          closed_at       TEXT,
          resolution_notes TEXT NOT NULL DEFAULT ''
        );
        INSERT INTO tickets_new (id, number, title, description, system, category, location, impact,
                                 severity, status, pending_until, source, team, data_centre_id,
                                 created_by, assignee_id, aiva_alarm_id, detected_at, created_at,
                                 updated_at, acknowledged_at, resolved_at, closed_at, resolution_notes)
        SELECT id, number, title, description, system, category, location, impact, severity,
               CASE status
                 WHEN 'New' THEN 'Open'
                 WHEN 'Acknowledged' THEN 'Open'
                 WHEN 'In Progress' THEN 'Open'
                 WHEN 'Resolved' THEN 'Pending close'
                 WHEN 'Closed' THEN 'Closed'
                 ELSE 'Open'
               END,
               NULL, source, team, data_centre_id, created_by, assignee_id, aiva_alarm_id,
               detected_at, created_at, updated_at, acknowledged_at, resolved_at, closed_at, resolution_notes
        FROM tickets;
        DROP TABLE tickets;
        ALTER TABLE tickets_new RENAME TO tickets;
        CREATE INDEX IF NOT EXISTS idx_tickets_dc       ON tickets(data_centre_id);
        CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets(assignee_id);
        CREATE INDEX IF NOT EXISTS idx_tickets_status   ON tickets(status);
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      db.exec('PRAGMA foreign_keys = ON');
      throw err;
    }
    db.exec('PRAGMA foreign_keys = ON');
  }

  const cols = db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name);
  if (!cols.includes('pending_until')) db.exec('ALTER TABLE tickets ADD COLUMN pending_until TEXT');
  if (!cols.includes('close_requested_at')) db.exec('ALTER TABLE tickets ADD COLUMN close_requested_at TEXT');
  if (!cols.includes('close_requested_by')) db.exec('ALTER TABLE tickets ADD COLUMN close_requested_by TEXT REFERENCES users(id) ON DELETE SET NULL');
  if (!cols.includes('email_recipients')) db.exec("ALTER TABLE tickets ADD COLUMN email_recipients TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('whatsapp_number')) db.exec("ALTER TABLE tickets ADD COLUMN whatsapp_number TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('whatsapp_recipients')) db.exec("ALTER TABLE tickets ADD COLUMN whatsapp_recipients TEXT NOT NULL DEFAULT '[]'");
  if (!cols.includes('supervisor_id')) db.exec('ALTER TABLE tickets ADD COLUMN supervisor_id TEXT REFERENCES users(id) ON DELETE SET NULL');
  if (!cols.includes('creation_key')) db.exec('ALTER TABLE tickets ADD COLUMN creation_key TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_creation_key ON tickets(creation_key) WHERE creation_key IS NOT NULL');
}

migrateTicketStates();

function migrateVoiceCalls() {
  const cols = db.prepare('PRAGMA table_info(voice_calls)').all().map((c) => c.name);
  if (!cols.includes('receiver_seen_at')) db.exec('ALTER TABLE voice_calls ADD COLUMN receiver_seen_at TEXT');
}

migrateVoiceCalls();

function migrateExternalMessageDeliveries() {
  const cols = db.prepare('PRAGMA table_info(external_message_deliveries)').all().map((c) => c.name);
  if (!cols.includes('event_key')) {
    db.exec("ALTER TABLE external_message_deliveries ADD COLUMN event_key TEXT NOT NULL DEFAULT 'created'");
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_external_deliveries_ticket_event ON external_message_deliveries(ticket_id, event_key, id)');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_external_deliveries_pending
           ON external_message_deliveries(ticket_id, event_key, channel, recipient) WHERE status = 'pending'`);
}

migrateExternalMessageDeliveries();

// v3.4 - link notifications to the activity that triggered them. The additive
// column preserves existing notifications; the partial unique index prevents
// duplicate delivery to a user for one activity event.
function migrateNotificationActivity() {
  const notificationCols = db.prepare('PRAGMA table_info(notifications)').all().map((c) => c.name);
  if (!notificationCols.includes('activity_id')) db.exec('ALTER TABLE notifications ADD COLUMN activity_id INTEGER');
  if (!notificationCols.includes('idempotency_key')) db.exec('ALTER TABLE notifications ADD COLUMN idempotency_key TEXT');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_activity_recipient
           ON notifications(user_id, activity_id) WHERE activity_id IS NOT NULL`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_idempotency_recipient
           ON notifications(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);

  const activityCols = db.prepare('PRAGMA table_info(ticket_activity)').all().map((c) => c.name);
  if (!activityCols.includes('reply_to_activity_id')) db.exec('ALTER TABLE ticket_activity ADD COLUMN reply_to_activity_id INTEGER');
  if (!activityCols.includes('idempotency_key')) db.exec('ALTER TABLE ticket_activity ADD COLUMN idempotency_key TEXT');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ticket_activity_idempotency
           ON ticket_activity(ticket_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);
}

migrateNotificationActivity();

/* ---------- seeding ---------- */

const DEFAULT_SLA = {
  P1: { response: 15, resolve: 240 },
  P2: { response: 30, resolve: 480 },
  P3: { response: 120, resolve: 1440 },
  P4: { response: 480, resolve: 4320 },
};

const DEFAULT_AIVA = {
  gatewayUrl: 'https://gateway.aivacloud.net',
  clientId: '60ee9eddb91ec763d32cf766',
  tokenEnc: '',
  autoSync: true,
  intervalSeconds: 120,
  lastSyncAt: null,
  lastError: null,
  lastResult: null,
};

// Existing site names from the current GUI (app.js SITES) - preserved as
// starting data centres so the existing dropdown content keeps working.
const EXISTING_SITES = [
  'Primary Data Centre',
  'CRDB Tanzania',
  'Temeke TCO A',
  'Temeke TCO B',
  'Salasala C',
  'Tigo - Salasala',
  'Tigo - Salasala PH2',
  'Centenary Masaka 01',
];

// The AIVA site id already configured in the existing backend (server.ps1).
const KNOWN_AIVA_SITE_ID = '676113d6dda5c31fed4b0470';

const INITIAL_ADMINS = [
  { name: 'Amos', email: 'amos.michael@globotech.africa' },
  { name: 'Msangi', email: 'noc.globotech@gmail.com' },
];

function writeSetupTokenFile(entries) {
  const file = path.join(DATA_DIR, 'setup-tokens.txt');
  const lines = entries.map(
    (e) => `[${now()}] ${e.email} (${e.role}) - one-time setup token (valid ${e.days} days): ${e.token}`
  );
  fs.appendFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  return file;
}

function seed() {
  const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;

  if (userCount === 0) {
    const created = [];
    tx(() => {
      for (const admin of INITIAL_ADMINS) {
        const id = newId('usr');
        db.prepare(
          `INSERT INTO users (id, name, email, password_hash, role, active, availability, created_at, updated_at)
           VALUES (?, ?, ?, NULL, 'super_admin', 1, 'offsite', ?, ?)`
        ).run(id, admin.name, admin.email, now(), now());
        const { token } = createSetupToken(id, 'initial', null, 7);
        created.push({ email: admin.email, role: 'super_admin', token, days: 7 });
      }
    });
    const file = writeSetupTokenFile(created);
    console.log('');
    console.log('==================================================================');
    console.log('  FIRST START - initial Super Administrator accounts created.');
    console.log('  No one is granted admin access by email alone: each account');
    console.log('  must be activated with its one-time setup token and password.');
    console.log('');
    for (const c of created) {
      console.log(`  ${c.email}`);
      console.log(`    setup token: ${c.token}`);
    }
    console.log('');
    console.log(`  Tokens are also saved to: ${file}`);
    console.log('  Open /setup in the browser, paste the token, set a password.');
    console.log('==================================================================');
    console.log('');
  }

  const dcCount = db.prepare('SELECT COUNT(*) AS c FROM data_centres').get().c;
  if (dcCount === 0) {
    tx(() => {
      EXISTING_SITES.forEach((name, i) => {
        db.prepare(
          `INSERT INTO data_centres (id, code, name, location, description, status, aiva_site_id, created_at, updated_at)
           VALUES (?, ?, ?, '', '', 'active', ?, ?, ?)`
        ).run(
          newId('dc'),
          `DC-${String(i + 1).padStart(3, '0')}`,
          name,
          name === 'Primary Data Centre' ? KNOWN_AIVA_SITE_ID : '',
          now(),
          now()
        );
      });
    });
  }

  if (!getSetting('sla')) setSetting('sla', DEFAULT_SLA);
  if (!getSetting('aiva')) setSetting('aiva', DEFAULT_AIVA);
  if (!getSetting('org')) setSetting('org', { name: 'NOC Desk', subtitle: 'Data Centre Incident & Ticket Management' });
}

seed();

module.exports = {
  db,
  now,
  newId,
  tx,
  audit,
  getSetting,
  setSetting,
  encryptText,
  decryptText,
  hashPassword,
  verifyPassword,
  hashToken,
  createSetupToken,
  DATA_DIR,
  DB_PATH,
};
