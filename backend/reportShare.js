/* ============================================================
   Unified "Share on WhatsApp" report links
   - One reusable backend for every report (Activity, SLA,
     Daily Shift, Hourly Inspection).
   - Issues an unguessable, expiring, read-only public token.
   - Saves the recipient WhatsApp number with the report.
   - Serves a self-contained mobile-friendly HTML report at /share/:token
   ============================================================ */

'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { db, now } = require('./db');
const { requireAuth, requireRole } = require('./auth');
const { SHIFT_REPORT_SCHEMA, fieldKey, unitKey } = require('./shiftReportSchema');

const router = express.Router();

const DEFAULT_TTL_DAYS = Number(process.env.REPORT_SHARE_TTL_DAYS || 30);
const SHARE_ROLES = ['noc_operator', 'technician', 'admin', 'super_admin'];
const DAILY_SHIFT_VIEW_ROLES = ['admin', 'super_admin', 'noc_operator'];
let activityReportBuilder = null;
let slaReportBuilder = null;

function setReportBuilders(builders = {}) {
  activityReportBuilder = builders.activity || null;
  slaReportBuilder = builders.sla || null;
}

function publicReportBase() {
  const raw = String(process.env.PUBLIC_REPORT_BASE_URL || '').trim();
  if (!raw) throw new Error('Public report sharing is not configured (PUBLIC_REPORT_BASE_URL is missing)');
  let url;
  try { url = new URL(raw); } catch (_) {
    throw new Error('PUBLIC_REPORT_BASE_URL must be a valid HTTPS URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('PUBLIC_REPORT_BASE_URL must be an HTTPS URL without credentials, query, or fragment');
  }
  if (url.hostname.toLowerCase() === 'localhost' || url.hostname.toLowerCase().endsWith('.localhost')) {
    throw new Error('PUBLIC_REPORT_BASE_URL must use a public host, not localhost');
  }
  return url.href.replace(/\/+$/, '');
}

/* ---------- shared number rules (mirrored in app.js) ---------- */

function normalizeWaNumber(input) {
  const raw = String(input || '').trim();
  let digits = raw.replace(/\D/g, '');
  if (!digits) return raw ? { ok: false, error: 'Enter digits or leave the number blank' } : { ok: true, digits: '' };
  if (digits.startsWith('0')) {
    if (digits.length !== 10) return { ok: false, error: 'Tanzania local number must be 10 digits, e.g. 0712 345 678' };
    digits = `255${digits.slice(1)}`;
  }
  if (digits.startsWith('255')) {
    if (!/^255[67]\d{8}$/.test(digits)) return { ok: false, error: 'Invalid Tanzania WhatsApp number' };
  } else if (digits.length < 10 || digits.length > 15) {
    return { ok: false, error: 'Invalid phone number (include country code, e.g. +255…)' };
  }
  return { ok: true, digits };
}

/* ---------- view-model builders ---------- */

const toneColor = { bad: '#b91c1c', warn: '#b45309', ok: '#15803d', '': '#16283a' };

function cell(text, tone = '') { return { text: text == null || text === '' ? '—' : String(text), tone }; }

function buildDailyShiftView(row) {
  const data = (() => { try { return JSON.parse(row.data_json || '{}'); } catch (_) { return {}; } })();
  const sections = [];
  for (const sec of SHIFT_REPORT_SCHEMA.sections) {
    if (sec.kind === 'fields') {
      sections.push({
        heading: sec.title,
        type: 'kv',
        items: sec.fields.map((f) => {
          const v = data[fieldKey(sec.id, f.k)];
          const text = v === undefined || v === '' ? '—' : `${v}${f.unit ? ` ${f.unit}` : ''}`;
          let tone = '';
          if (f.type === 'select') {
            const opt = (f.options || []).find((o) => o.v === v);
            tone = opt?.t || '';
          }
          return { label: f.label, value: text, tone };
        }),
      });
    } else if (sec.kind === 'units') {
      sections.push({
        heading: sec.title,
        type: 'table',
        columns: ['Unit', ...sec.columns.map((c) => c.label)],
        rows: sec.units.map((unit, ui) => sec.columns.map((c, ci) => {
          if (ci === 0) return cell(unit, '');
          const v = data[unitKey(sec.id, ui, c.k)];
          let tone = '';
          if (c.type === 'select') tone = (c.options || []).find((o) => o.v === v)?.t || '';
          return cell(v === undefined || v === '' ? '—' : v, tone);
        })),
      });
    }
  }
  return {
    title: 'Daily Shift Report',
    reference: `DSR-${row.report_date}-${row.shift}`,
    date: row.report_date,
    chips: [
      { label: 'Shift', value: row.shift },
      { label: 'Technician', value: row.technician_name },
      { label: 'Data centre', value: row.data_centre_name || '—' },
      { label: 'Faults', value: row.fault_count ?? 0, tone: row.fault_count ? 'bad' : 'ok' },
      { label: 'Alarms', value: row.alarm_count ?? 0, tone: row.alarm_count ? 'bad' : 'ok' },
      { label: 'Status', value: row.status === 'submitted' ? 'Submitted' : 'Draft' },
    ],
    sections,
  };
}

function buildInspectionView(row) {
  const hours = db.prepare('SELECT * FROM inspection_hour_results WHERE report_id = ? ORDER BY hour_index').all(row.id);
  const hourRows = hours.map((h) => {
    let r = {}; try { r = JSON.parse(h.results_json || '{}'); } catch (_) {}
    const entries = Object.values(r);
    const notOk = entries.filter((x) => x?.s === 'notok');
    const okCount = entries.filter((x) => x?.s === 'ok').length;
    const remarks = notOk.map((x) => x.r).filter(Boolean).join('; ');
    return [
      cell(h.hour_label),
      cell(`${okCount} OK`, 'ok'),
      cell(`${notOk.length} NOT OK`, notOk.length ? 'bad' : 'ok'),
      cell(remarks || '—', notOk.length ? 'bad' : ''),
    ];
  });
  return {
    title: 'Hourly Data Centre Inspection Checklist',
    reference: `INS-${row.inspection_date}-${row.shift}`,
    date: row.inspection_date,
    chips: [
      { label: 'Shift', value: row.shift },
      { label: 'Site', value: row.site_name },
      { label: 'Site ID', value: row.site_code || '—' },
      { label: 'Technician', value: row.technician_names },
      { label: 'Hours', value: `${row.hours_completed}/24` },
      { label: 'NOT OK', value: row.failure_count, tone: row.failure_count ? 'bad' : 'ok' },
    ],
    sections: [{
      heading: 'Hourly results (07:00 → 06:00)',
      type: 'table',
      columns: ['Hour', 'OK checks', 'NOT OK', 'Remarks'],
      rows: hourRows,
    }],
  };
}

function buildActivityView(report) {
  const s = report.summary || {};
  const chips = [
    ['Opened', s.opened], ['Open now', s.openNow], ['Closed', s.closed],
    ['P1', s.bySeverity?.P1], ['P2', s.bySeverity?.P2], ['P3', s.bySeverity?.P3], ['P4', s.bySeverity?.P4],
    ['SLA breached', s.slaBreached, s.slaBreached ? 'bad' : 'ok'],
    ['SLA %', s.slaPct == null ? '—' : `${s.slaPct}%`],
    ['Hours', `${s.hoursTotal ?? 0}h`],
  ].map(([label, value, tone]) => ({ label, value: value ?? '—', tone: tone || '' }));
  const rows = (report.tickets || []).map((t) => [
    cell(t.number, ''),
    cell(String(t.createdAt || '').slice(5, 16).replace('T', ' ')),
    cell(t.severity, t.severity === 'P1' ? 'bad' : t.severity === 'P2' ? 'warn' : ''),
    cell(`${t.title || ''}${t.system ? ` — ${t.system}` : ''}`),
    cell(t.dataCentreName || '—'),
    cell(t.status),
    cell((t.assignees || []).map((a) => a.name).filter(Boolean).join(', ') || t.assigneeName || 'Unassigned'),
    cell(t.hoursOpen != null ? `${t.hoursOpen}h` : '—'),
  ]);
  return {
    title: 'NOC Shift Activity Report',
    reference: `NOC-ACT-${report.range?.from || ''}_${report.range?.to || ''}`,
    date: `${report.range?.from || ''} → ${report.range?.to || ''}`,
    chips,
    sections: [{
      heading: 'Tickets',
      type: 'table',
      columns: ['Ticket', 'Opened', 'Sev', 'Alert / System', 'Data centre', 'Status', 'Assigned', 'Hours'],
      rows,
    }],
  };
}

function buildSlaView(snap) {
  const s = snap.summary || {};
  const chips = [
    ['Resolved', s.resolvedTotal], ['Met SLA', s.met, 'ok'],
    ['Compliance', s.compliancePct == null ? '—' : `${s.compliancePct}%`, s.compliancePct >= 90 ? 'ok' : 'warn'],
    ['MTTR', s.mttrMinutes == null ? '—' : `${s.mttrMinutes}m`],
  ].map(([label, value, tone]) => ({ label, value: value ?? '—', tone: tone || '' }));
  const rows = (snap.tickets || []).map((t) => [
    cell(t.number), cell(t.title), cell(t.dataCentreName || '—'), cell(t.severity),
    cell(t.durationMinutes != null ? `${t.durationMinutes}m` : '—'),
    cell(t.targetMinutes != null ? `${t.targetMinutes}m` : '—'),
    cell(t.withinSla ? 'Met' : 'Breached', t.withinSla ? 'ok' : 'bad'),
  ]);
  return {
    title: 'SLA Performance Report',
    reference: `SLA-${new Date().toISOString().slice(0, 10)}`,
    date: new Date().toISOString().slice(0, 10),
    chips,
    sections: [{ heading: 'Resolved tickets', type: 'table', columns: ['Ticket', 'Title', 'Site', 'Sev', 'Duration', 'Target', 'Result'], rows }],
  };
}

function buildView(reportType, { reportId, snapshot }) {
  if (reportType === 'daily_shift') {
    const row = db.prepare('SELECT * FROM daily_shift_reports WHERE id = ?').get(reportId);
    if (!row) throw new Error('Daily shift report not found');
    return { view: buildDailyShiftView(row), row };
  }
  if (reportType === 'inspection') {
    const row = db.prepare('SELECT * FROM inspection_reports WHERE id = ?').get(reportId);
    if (!row) throw new Error('Inspection report not found');
    return { view: buildInspectionView(row), row };
  }
  if (reportType === 'activity') {
    if (!snapshot) throw new Error('Activity report data is required');
    return { view: buildActivityView(snapshot), row: null };
  }
  if (reportType === 'sla') {
    if (!snapshot) throw new Error('SLA data is required');
    return { view: buildSlaView(snapshot), row: null };
  }
  throw new Error('Unsupported report type');
}

function buildWhatsAppSummary(view) {
  const lines = [];
  const clean = (value) => String(value ?? '—').replace(/\s+/g, ' ').trim().slice(0, 120);

  for (const chip of view.chips || []) {
    lines.push(`${clean(chip.label)}: ${clean(chip.value)}`);
  }
  for (const section of view.sections || []) {
    lines.push('', clean(section.heading));
    if (section.type === 'kv') {
      for (const item of section.items || []) {
        lines.push(`${clean(item.label)}: ${clean(item.value)}`);
      }
      continue;
    }

    const rows = section.rows || [];
    for (const row of rows.slice(0, 5)) {
      lines.push((section.columns || []).map((column, index) => {
        const value = row[index]?.text ?? row[index] ?? '—';
        return `${clean(column)}: ${clean(value)}`;
      }).join(' · '));
    }
    if (rows.length > 5) lines.push(`+ ${rows.length - 5} more rows`);
  }

  const summary = lines.join('\n').trim();
  const maxLength = 900;
  if (summary.length <= maxLength) return summary;
  const suffix = '\n… Full details are in the report link.';
  return `${summary.slice(0, maxLength - suffix.length).trimEnd()}${suffix}`;
}

function insertShare({ reportType, reportId, view, whatsappNumber, user }) {
  const base = publicReportBase();
  const token = crypto.randomBytes(32).toString('base64url');
  const requestedTtl = Number(process.env.REPORT_SHARE_TTL_DAYS || DEFAULT_TTL_DAYS);
  const ttlDays = Math.min(Math.max(Number.isFinite(requestedTtl) ? Math.floor(requestedTtl) : 30, 1), 90);
  const ts = now();
  const expiresAt = new Date(Date.now() + ttlDays * 864e5).toISOString();
  db.prepare(`INSERT INTO report_shares
    (token, report_type, report_id, reference, title, report_date, whatsapp_number, view_json, created_by, created_by_name, created_at, expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(token, reportType, reportId || null, view.reference, view.title, view.date,
      whatsappNumber, JSON.stringify(view), user.id, user.name || '', ts, expiresAt);
  return {
    token,
    url: `${base}/share/${token}`,
    reference: view.reference,
    title: view.title,
    date: view.date,
    messageSummary: buildWhatsAppSummary(view),
    whatsappNumber,
    expiresAt,
  };
}

function buildAuthorizedView(req, body) {
  const reportType = String(body.reportType || '');
  const reportId = body.reportId ? String(body.reportId) : null;

  if (reportType === 'daily_shift') {
    const row = db.prepare('SELECT * FROM daily_shift_reports WHERE id = ?').get(reportId);
    if (!row) throw new Error('Daily shift report not found');
    const canView = (req.user.role === 'technician' && row.technician_id === req.user.id)
      || DAILY_SHIFT_VIEW_ROLES.includes(req.user.role);
    if (!canView) {
      const error = new Error('No access to this report');
      error.status = 403;
      throw error;
    }
    return { reportType, reportId, view: buildDailyShiftView(row), row };
  }

  if (reportType === 'inspection') {
    const row = db.prepare('SELECT * FROM inspection_reports WHERE id = ?').get(reportId);
    if (!row) throw new Error('Inspection report not found');
    if (row.created_by !== req.user.id && !['admin', 'super_admin'].includes(req.user.role)) {
      const error = new Error('No access to this inspection');
      error.status = 403;
      throw error;
    }
    return { reportType, reportId, view: buildInspectionView(row), row };
  }

  if (reportType === 'activity') {
    if (!activityReportBuilder) throw new Error('Activity report sharing is not configured');
    const snapshot = activityReportBuilder(req.user, {
      from: body.from,
      to: body.to,
      label: body.label,
    });
    return { reportType, reportId: null, view: buildActivityView(snapshot), row: null };
  }

  if (reportType === 'sla') {
    if (!slaReportBuilder) throw new Error('SLA report sharing is not configured');
    const snapshot = slaReportBuilder(req.user);
    return { reportType, reportId: null, view: buildSlaView(snapshot), row: null };
  }

  throw new Error('Invalid report type');
}

/* ---------- create and update share token ---------- */

router.post('/api/report-shares', requireAuth, requireRole(...SHARE_ROLES), (req, res) => {
  const body = req.body || {};
  const reportType = String(body.reportType || '');
  const numberCheck = normalizeWaNumber(body.whatsappNumber);
  if (!numberCheck.ok) return res.status(400).json({ error: numberCheck.error });

  try { publicReportBase(); } catch (e) { return res.status(503).json({ error: e.message }); }

  let built;
  try {
    built = buildAuthorizedView(req, body);
  } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }

  // Persist the chosen WhatsApp number on the source report where a column exists.
  if (numberCheck.digits && built.reportType === 'daily_shift' && built.row) {
    db.prepare('UPDATE daily_shift_reports SET whatsapp_number = ? WHERE id = ?').run(numberCheck.digits, built.row.id);
  } else if (numberCheck.digits && built.reportType === 'inspection' && built.row) {
    db.prepare('UPDATE inspection_reports SET whatsapp_number = ? WHERE id = ?').run(numberCheck.digits, built.row.id);
  }

  try {
    const share = insertShare({
      reportType: built.reportType,
      reportId: built.reportId,
      view: built.view,
      whatsappNumber: numberCheck.digits,
      user: req.user,
    });
    res.status(201).json({ ok: true, ...share });
  } catch (e) {
    if (e.message.includes('PUBLIC_REPORT_BASE_URL')) return res.status(503).json({ error: e.message });
    throw e;
  }
});

router.put('/api/report-shares/:token/recipient', requireAuth, requireRole(...SHARE_ROLES), (req, res) => {
  const numberCheck = normalizeWaNumber((req.body || {}).whatsappNumber);
  if (!numberCheck.ok || !numberCheck.digits) {
    return res.status(400).json({ error: numberCheck.error || 'Enter a WhatsApp number' });
  }
  const share = db.prepare('SELECT * FROM report_shares WHERE token = ?').get(String(req.params.token || ''));
  if (!share) return res.status(404).json({ error: 'Report link not found' });
  if (share.created_by !== req.user.id && !['admin', 'super_admin'].includes(req.user.role)) {
    return res.status(403).json({ error: 'No access to this report link' });
  }
  if (new Date(share.expires_at).getTime() < Date.now()) {
    return res.status(410).json({ error: 'This report link has expired' });
  }
  db.prepare('UPDATE report_shares SET whatsapp_number = ? WHERE token = ?')
    .run(numberCheck.digits, share.token);
  if (share.report_type === 'daily_shift' && share.report_id) {
    db.prepare('UPDATE daily_shift_reports SET whatsapp_number = ? WHERE id = ?')
      .run(numberCheck.digits, share.report_id);
  } else if (share.report_type === 'inspection' && share.report_id) {
    db.prepare('UPDATE inspection_reports SET whatsapp_number = ? WHERE id = ?')
      .run(numberCheck.digits, share.report_id);
  }
  res.json({ ok: true, whatsappNumber: numberCheck.digits });
});

/* ---------- public read-only HTML page ---------- */

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderHtml(share) {
  const v = JSON.parse(share.view_json || '{}');
  const chips = (v.chips || []).map((c) => `
    <div class="chip"><span class="cv ${c.tone ? 't-' + c.tone : ''}">${esc(c.value)}</span><span class="cl">${esc(c.label)}</span></div>`).join('');

  const sections = (v.sections || []).map((sec) => {
    if (sec.type === 'kv') {
      return `<section><h2>${esc(sec.heading)}</h2><div class="kv">${sec.items.map((it) => `
        <div class="kv-item"><span class="k">${esc(it.label)}</span><span class="v ${it.tone ? 't-' + it.tone : ''}">${esc(it.value)}</span></div>`).join('')}</div></section>`;
    }
    const head = `<tr>${sec.columns.map((c) => `<th>${esc(c)}</th>`).join('')}</tr>`;
    const rows = sec.rows.map((r) => `<tr>${r.map((cell) => `<td class="${cell.tone ? 't-' + cell.tone : ''}">${esc(cell.text)}</td>`).join('')}</tr>`).join('');
    return `<section><h2>${esc(sec.heading)}</h2><div class="table-wrap"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div></section>`;
  }).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(v.title || 'NOC Report')} · ${esc(v.reference || '')}</title>
<style>
:root{--navy:#0f2740;--line:#dbe4ee;--mut:#5b7186;--bad:#b91c1c;--warn:#b45309;--ok:#15803d}
*{box-sizing:border-box} body{margin:0;background:#eef3f8;color:#16283a;font-family:Segoe UI,Roboto,Arial,sans-serif;font-size:14px;line-height:1.45}
.wrap{max-width:1080px;margin:0 auto;padding:22px 16px 60px}
.hero{background:linear-gradient(135deg,#0f2740,#16436b);color:#fff;border-radius:16px;padding:22px 24px}
.hero .org{font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:#9fc3e2;font-weight:700}
.hero h1{margin:6px 0 4px;font-size:24px}.hero .ref{color:#cfe2f5;font-size:13px}
.chips{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px;margin:16px 0}
.chip{background:#fff;border:1px solid var(--line);border-radius:12px;padding:11px 13px;display:flex;flex-direction:column;gap:3px}
.cv{font-size:19px;font-weight:800}.cl{font-size:10.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--mut);font-weight:700}
section{background:#fff;border:1px solid var(--line);border-radius:14px;padding:16px 18px;margin-top:14px}
h2{font-size:15px;margin:0 0 12px;color:var(--navy)}
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:8px 18px}
.kv-item{display:flex;justify-content:space-between;gap:12px;border-bottom:1px dashed #e6edf4;padding:6px 0}
.k{color:var(--mut);font-size:12.5px}.v{font-weight:700;text-align:right}
.table-wrap{overflow-x:auto} table{border-collapse:collapse;width:100%;font-size:12.5px}
th{background:var(--navy);color:#fff;text-align:left;padding:8px 10px;font-size:11px;text-transform:uppercase;letter-spacing:.03em;white-space:nowrap}
td{padding:8px 10px;border-bottom:1px solid #edf2f7;vertical-align:top}
tbody tr:nth-child(even){background:#f8fbfe}
.t-bad{color:var(--bad);font-weight:800}.t-warn{color:var(--warn);font-weight:800}.t-ok{color:var(--ok);font-weight:800}
.foot{margin-top:22px;text-align:center;color:var(--mut);font-size:11.5px}
@media(max-width:640px){.hero h1{font-size:20px}.kv{grid-template-columns:1fr}.kv-item{flex-direction:column;gap:2px}.v{text-align:left}}
</style></head><body><div class="wrap">
<div class="hero"><div class="org">NOC Desk · Globotech</div><h1>${esc(v.title || 'NOC Report')}</h1>
<div class="ref">${esc(v.reference || '')} · ${esc(v.date || share.report_date || '')}</div></div>
<div class="chips">${chips}</div>
${sections}
<div class="foot">Read-only report shared via NOC Desk · Link expires ${esc(String(share.expires_at).slice(0, 10))} · Reference ${esc(share.reference)}</div>
</div></body></html>`;
}

router.get('/share/:token', (req, res) => {
  const token = String(req.params.token || '');
  const share = db.prepare('SELECT * FROM report_shares WHERE token = ?').get(token);
  if (!share) {
    return res.status(404).send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:Segoe UI,Arial;text-align:center;padding:60px;color:#334155"><h2>Report link not found</h2><p>This report link is invalid or was removed.</p></body>');
  }
  if (new Date(share.expires_at).getTime() < Date.now()) {
    return res.status(410).send('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:Segoe UI,Arial;text-align:center;padding:60px;color:#334155"><h2>Link expired</h2><p>This shared report link has expired. Ask the NOC team to share it again.</p></body>');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.send(renderHtml(share));
});

module.exports = router;
module.exports.normalizeWaNumber = normalizeWaNumber;
module.exports.setReportBuilders = setReportBuilders;
