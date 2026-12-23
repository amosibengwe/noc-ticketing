/* ============================================================
   NOC Desk backend - AIVA Service Desk integration
   Port of the existing server.ps1 connector:
   GET {gateway}/api/realtimeread/alarms
     ?page=1&page_size=200&sort=-triggered_at
     &client_id=<clientId>&site_id=<siteId>&active=true
     &filter={"is_cleared":false}
   Authorization: <session token>
   The token stays on the server (encrypted at rest).
   ============================================================ */

'use strict';

const { db, now, getSetting, setSetting, encryptText, decryptText, audit } = require('./db');

const FETCH_TIMEOUT_MS = 30000;

/* ---------- config ---------- */

function getAivaConfig() {
  const cfg = getSetting('aiva', {});
  return {
    gatewayUrl: 'https://gateway.aivacloud.net',
    clientId: '',
    tokenEnc: '',
    autoSync: true,
    intervalSeconds: 120,
    lastSyncAt: null,
    lastError: null,
    lastResult: null,
    lastByDc: {},
    ...cfg,
  };
}

function saveAivaConfig(cfg) {
  setSetting('aiva', cfg);
}

function aivaToken() {
  return decryptText(getAivaConfig().tokenEnc);
}

function publicAivaConfig() {
  const cfg = getAivaConfig();
  return {
    gatewayUrl: cfg.gatewayUrl,
    clientId: cfg.clientId,
    hasToken: Boolean(cfg.tokenEnc),
    autoSync: cfg.autoSync,
    intervalSeconds: cfg.intervalSeconds,
    lastSyncAt: cfg.lastSyncAt,
    lastError: cfg.lastError,
    lastResult: cfg.lastResult,
    lastByDc: cfg.lastByDc || {},
  };
}

function updateAivaSettings(patch, actor, ip) {
  const cfg = getAivaConfig();
  if (patch.gatewayUrl) cfg.gatewayUrl = String(patch.gatewayUrl).trim().replace(/\/+$/, '');
  if (patch.clientId !== undefined) cfg.clientId = String(patch.clientId).trim();
  if (patch.intervalSeconds) cfg.intervalSeconds = Math.max(30, Number(patch.intervalSeconds) || 120);
  if (patch.autoSync !== undefined) cfg.autoSync = Boolean(patch.autoSync);
  if (patch.clearToken) cfg.tokenEnc = '';
  if (patch.token) cfg.tokenEnc = encryptText(String(patch.token).trim());
  saveAivaConfig(cfg);
  audit(actor, 'aiva.settings.update', 'aiva', null, {
    gatewayUrl: cfg.gatewayUrl,
    clientId: cfg.clientId,
    autoSync: cfg.autoSync,
    intervalSeconds: cfg.intervalSeconds,
    tokenChanged: Boolean(patch.token || patch.clearToken),
  }, ip);
  return publicAivaConfig();
}

/* ---------- alarm mapping (same rules as the existing integration) ---------- */

function alarmCategory(text) {
  const v = String(text || '').toLowerCase();
  if (/hvac|crac|crah|chiller|temperature|humidity|hot aisle|cold aisle|cooling|condenser/.test(v)) return 'Cooling';
  if (/ups|pdu|power|generator|fuel|ats|battery|breaker|mains|bypass/.test(v)) return 'Power';
  if (/sensor|environment/.test(v)) return 'Environmental';
  if (/switch|router|firewall|network|uplink|port /.test(v)) return 'Network';
  if (/server|esxi|virtual machine/.test(v)) return 'Server';
  if (/storage|disk|raid|san/.test(v)) return 'Storage';
  if (/door|access|fire|security/.test(v)) return 'Security';
  return 'Other';
}

function categoryTeam(category) {
  switch (category) {
    case 'Power':
    case 'Cooling':
      return 'Facilities & Power';
    case 'Environmental':
      return 'Data Centre Operations';
    case 'Network':
      return 'Network Engineering';
    case 'Server':
    case 'Storage':
      return 'Server & Storage';
    default:
      return 'NOC Team';
  }
}

function severityOf(priority) {
  switch (String(priority || '').trim().toLowerCase()) {
    case 'critical':
    case 'p1': return 'P1';
    case 'urgent':
    case 'p2': return 'P2';
    case 'warning':
    case 'p3': return 'P3';
    case 'event':
    case 'p4': return 'P4';
    default: return 'P3';
  }
}

function slugify(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Prefer a real AIVA alarm identifier; fall back to the same deterministic
// slug the existing integration uses so re-syncs never duplicate tickets.
function externalAlarmId(alarm) {
  const real = alarm.alarm_id || alarm.id || (alarm.alarm_log_id ? `log${alarm.alarm_log_id}` : null);
  if (real) return `AIVA-${real}`;

  const device = String(alarm.device_name || 'aiva-device');
  const text = String(alarm.description || 'alarm');
  let stamp = String(alarm.triggered_at || '').replace(/[^0-9]/g, '');
  if (stamp.length > 14) stamp = stamp.slice(0, 14);
  let base = slugify(`${device}-${text}`).slice(0, 60);
  return `AIVA-ALM-${base}-${stamp}`;
}

function normaliseAlarm(alarm, dataCentreId) {
  const id = externalAlarmId(alarm);
  const device = alarm.device_name || 'AIVA device';
  const description = alarm.description || 'Alarm';
  const category = alarmCategory(`${device} ${description}`);
  return {
    id,
    dataCentreId,
    siteId: alarm.site_id || '',
    siteName: alarm.site_name || '',
    deviceName: device,
    deviceType: alarm.device_type == null ? '' : String(alarm.device_type),
    description,
    priority: alarm.priority || '',
    priorityNum: Number(alarm.priority_num || 0),
    severity: severityOf(alarm.priority),
    triggeredAt: alarm.triggered_at || now(),
    duration: alarm.duration || '',
    isCleared: alarm.is_cleared ? 1 : 0,
    category,
    team: categoryTeam(category),
    raw: JSON.stringify(alarm),
  };
}

/* ---------- persistence ---------- */

const upsertAlarm = db.prepare(`
  INSERT INTO alarms (id, data_centre_id, site_id, site_name, device_name, device_type, description,
                      priority, priority_num, severity, category, team, triggered_at, duration, is_cleared, ticket_id,
                      first_seen_at, last_seen_at, raw)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    data_centre_id = excluded.data_centre_id,
    site_id        = excluded.site_id,
    site_name      = excluded.site_name,
    device_name    = excluded.device_name,
    device_type    = excluded.device_type,
    description    = excluded.description,
    priority       = excluded.priority,
    priority_num   = excluded.priority_num,
    severity       = excluded.severity,
    category       = excluded.category,
    team           = excluded.team,
    triggered_at   = excluded.triggered_at,
    duration       = excluded.duration,
    is_cleared     = excluded.is_cleared,
    last_seen_at   = excluded.last_seen_at,
    raw            = excluded.raw
`);

function storeAlarms(dataCentreId, alarms) {
  const ts = now();
  const seenIds = new Set();
  let stored = 0;
  for (const alarm of alarms) {
    const a = normaliseAlarm(alarm, dataCentreId);
    if (seenIds.has(a.id)) continue;
    seenIds.add(a.id);
    upsertAlarm.run(a.id, a.dataCentreId, a.siteId, a.siteName, a.deviceName, a.deviceType, a.description,
      a.priority, a.priorityNum, a.severity, a.category, a.team, a.triggeredAt, a.duration, a.isCleared, ts, ts, a.raw);
    stored += 1;
  }
  // Alarms for this site that were not in the latest active list are cleared.
  const existing = db.prepare(
    'SELECT id FROM alarms WHERE data_centre_id = ? AND is_cleared = 0'
  ).all(dataCentreId);
  const markCleared = db.prepare('UPDATE alarms SET is_cleared = 1, last_seen_at = ? WHERE id = ?');
  let cleared = 0;
  for (const row of existing) {
    if (!seenIds.has(row.id)) {
      markCleared.run(ts, row.id);
      cleared += 1;
    }
  }
  return { stored, cleared };
}

/* ---------- fetching ---------- */

function buildAlarmUrl(cfg, siteId) {
  const filter = encodeURIComponent('{"is_cleared":false}');
  const params = [
    'page=1', 'page_size=200', 'sort=-triggered_at',
    `client_id=${encodeURIComponent(cfg.clientId)}`,
    `site_id=${encodeURIComponent(siteId)}`,
    'active=true',
    `filter=${filter}`,
  ].join('&');
  return `${cfg.gatewayUrl.replace(/\/+$/, '')}/api/realtimeread/alarms?${params}`;
}

async function fetchAivaAlarms(siteId) {
  const cfg = getAivaConfig();
  const token = decryptText(cfg.tokenEnc);
  if (!token) throw new Error('No AIVA token configured. An administrator must add it in Settings → AIVA integration.');
  if (!cfg.clientId) throw new Error('No AIVA client ID configured.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(buildAlarmUrl(cfg, siteId), {
      headers: { Authorization: token, Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (err) {
    throw new Error(err.name === 'AbortError'
      ? 'AIVA gateway did not respond within 30 seconds'
      : `Cannot reach AIVA gateway: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`AIVA gateway returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  const payload = await response.json();
  return { alarms: Array.isArray(payload.data) ? payload.data : [], counts: payload.alarm_counts || null };
}

/* ---------- sync ---------- */

let syncInFlight = null;

async function syncDataCentre(dc) {
  const cfg = getAivaConfig();
  if (!dc.aiva_site_id) {
    return { dataCentreId: dc.id, name: dc.name, ok: false, error: 'No AIVA site ID mapped to this data centre', count: 0 };
  }
  const { alarms, counts } = await fetchAivaAlarms(dc.aiva_site_id);
  const { stored, cleared } = storeAlarms(dc.id, alarms);

  const fresh = getAivaConfig();
  fresh.lastByDc = fresh.lastByDc || {};
  fresh.lastByDc[dc.id] = { at: now(), error: null, count: stored, cleared, alarmCounts: counts };
  saveAivaConfig(fresh);

  return { dataCentreId: dc.id, name: dc.name, ok: true, count: stored, cleared, alarmCounts: counts };
}

async function syncAll(actor, ip) {
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    const cfg = getAivaConfig();
    if (!cfg.tokenEnc) {
      const result = { ok: false, error: 'No AIVA token configured. An administrator must add it in Settings → AIVA integration.', results: [] };
      freshSyncState(result);
      return result;
    }

    const centres = db.prepare("SELECT * FROM data_centres WHERE status = 'active' ORDER BY name").all();
    const results = [];
    for (const dc of centres) {
      try {
        results.push(await syncDataCentre(dc));
      } catch (err) {
        const fresh = getAivaConfig();
        fresh.lastByDc = fresh.lastByDc || {};
        fresh.lastByDc[dc.id] = { at: now(), error: err.message, count: 0 };
        saveAivaConfig(fresh);
        results.push({ dataCentreId: dc.id, name: dc.name, ok: false, error: err.message, count: 0 });
      }
    }

    const okAny = results.some((r) => r.ok);
    const errors = results.filter((r) => !r.ok && r.error && !/No AIVA site ID/.test(r.error));
    const total = results.reduce((sum, r) => sum + (r.count || 0), 0);
    const result = {
      ok: okAny,
      total,
      results,
      error: errors.length ? errors.map((e) => `${e.name}: ${e.error}`).join(' | ') : (okAny ? null : 'No data centre has an AIVA site ID mapped yet'),
    };
    freshSyncState(result);
    if (actor) audit(actor, 'aiva.sync', 'aiva', null, { total, ok: okAny }, ip);
    return result;
  })().finally(() => { syncInFlight = null; });

  return syncInFlight;
}

function freshSyncState(result) {
  const cfg = getAivaConfig();
  if (result.ok) {
    cfg.lastSyncAt = now();
    cfg.lastError = null;
    cfg.lastResult = { total: result.total };
  } else {
    cfg.lastError = result.error || 'Sync failed';
  }
  saveAivaConfig(cfg);
}

/* ---------- manual import (kept from the existing feature set) ---------- */

function importAlarmPayload(payload, fallbackDcId, actor, ip) {
  const items = Array.isArray(payload) ? payload : Array.isArray(payload && payload.data) ? payload.data : null;
  if (!items) throw new Error('Expected an AIVA alarm payload: { "data": [ ... ] } or an array of alarms');

  const centres = db.prepare('SELECT * FROM data_centres').all();
  const bySiteId = new Map(centres.filter((c) => c.aiva_site_id).map((c) => [c.aiva_site_id, c.id]));
  const fallback = fallbackDcId ? centres.find((c) => c.id === fallbackDcId) : null;

  const perDc = new Map();
  for (const alarm of items) {
    const dcId = bySiteId.get(alarm.site_id) || (fallback ? fallback.id : null);
    if (!dcId) continue;
    if (!perDc.has(dcId)) perDc.set(dcId, []);
    perDc.get(dcId).push(alarm);
  }

  const summary = [];
  for (const [dcId, alarms] of perDc) {
    const { stored, cleared } = storeAlarms(dcId, alarms);
    summary.push({ dataCentreId: dcId, stored, cleared });
  }
  audit(actor, 'aiva.import', 'aiva', null, { alarms: items.length, summary }, ip);
  return { imported: items.length, summary };
}

/* ---------- background auto-sync ---------- */

let nextSyncAt = Date.now();
let autoTimer = null;

function startAutoSync(logger = console) {
  if (autoTimer) return;
  autoTimer = setInterval(async () => {
    const cfg = getAivaConfig();
    if (!cfg.autoSync || !cfg.tokenEnc) return;
    if (Date.now() < nextSyncAt) return;
    nextSyncAt = Date.now() + cfg.intervalSeconds * 1000;
    try {
      const result = await syncAll();
      if (result.ok) logger.log(`[AIVA] background sync: ${result.total} alarms at ${now()}`);
      else logger.log(`[AIVA] background sync failed: ${result.error}`);
    } catch (err) {
      logger.log(`[AIVA] background sync error: ${err.message}`);
    }
  }, 15000);
  autoTimer.unref();
}

module.exports = {
  getAivaConfig,
  publicAivaConfig,
  updateAivaSettings,
  aivaToken,
  syncAll,
  importAlarmPayload,
  startAutoSync,
  externalAlarmId,
  severityOf,
  alarmCategory,
};
