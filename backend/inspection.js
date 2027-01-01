/* ============================================================
   Hourly Data Centre Inspection Checklist (Technician-only)
   - 24 hourly columns: 07:00 -> 06:00 next day
   - 13 inspection activities, each OK / NOT OK with required remarks
   - Per-hour save, completion tracking, PDF generation and
     supervisor email delivery with attachment.
   Kept separate from the NOC shift activity report.
   ============================================================ */

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const PDFDocument = require('pdfkit');
const { db, now, audit, DATA_DIR } = require('./db');
const { requireAuth, requireRole } = require('./auth');
const delivery = require('./delivery');
const { normalizeWaNumber } = require('./reportShare');

const router = express.Router();

const PDF_DIR = path.join(DATA_DIR, 'inspection-reports');
fs.mkdirSync(PDF_DIR, { recursive: true });

const SHIFTS = ['Morning', 'Evening', 'Night'];

// 07:00, 08:00, ... 23:00, 00:00, ... 06:00 (24 slots)
const HOURS = Array.from({ length: 24 }, (_, i) => {
  const hour = (7 + i) % 24;
  return { index: i, label: `${String(hour).padStart(2, '0')}:00` };
});

const ACTIVITY_LABELS = [
  'General equipment status.',
  'Electrical system status - panels, breakers and indicators.',
  'Generator A status - controller, alarms and readiness.',
  'Generator B status - controller, alarms and readiness.',
  'Generator A fuel level and visible leaks.',
  'Generator B fuel level and visible leaks.',
  'TCO A status.',
  'TCO B status.',
  'UPS 1A-4A status, operating mode and alarms.',
  'UPS 1B-4B status, operating mode and alarms.',
  'Battery system status, charger and alarms.',
  'Transformer status, indicators, noise and leaks.',
  'HVAC/Cooling status - Data Hall CRAC operation, alarms and airflow.',
];
const ACTIVITIES = ACTIVITY_LABELS.map((label, i) => ({ key: `a${i + 1}`, label }));
const TOTAL_HOURS = HOURS.length;

/* ---------------- helpers ---------------- */

function publicReport(row, hours) {
  if (!row) return null;
  return {
    id: row.id,
    siteName: row.site_name,
    siteCode: row.site_code,
    inspectionDate: row.inspection_date,
    shift: row.shift,
    technicianNames: row.technician_names,
    supervisorEmail: row.supervisor_email,
    whatsappNumber: row.whatsapp_number || '',
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    status: row.status,
    hoursCompleted: row.hours_completed,
    totalHours: TOTAL_HOURS,
    failureCount: row.failure_count,
    pdfStoredName: row.pdf_stored_name,
    emailStatus: row.email_status,
    emailError: row.email_error,
    emailSentAt: row.email_sent_at,
    submittedAt: row.submitted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hours: hours || undefined,
  };
}

function getReportRow(id) {
  return db.prepare('SELECT * FROM inspection_reports WHERE id = ?').get(String(id));
}

function getHourRows(reportId) {
  return db.prepare('SELECT * FROM inspection_hour_results WHERE report_id = ? ORDER BY hour_index').all(reportId);
}

function parseHour(row) {
  let results = {};
  try { results = JSON.parse(row.results_json || '{}'); } catch (_) { results = {}; }
  return {
    hourIndex: row.hour_index,
    hourLabel: row.hour_label,
    failureCount: row.failure_count,
    savedByName: row.saved_by_name,
    updatedAt: row.updated_at,
    results,
  };
}

function validateHeader(body) {
  const siteName = String(body.siteName || '').trim().slice(0, 200);
  const siteCode = String(body.siteCode || '').trim().slice(0, 100);
  const inspectionDate = String(body.inspectionDate || '').trim();
  const shift = String(body.shift || '').trim();
  const technicianNames = String(body.technicianNames || '').trim().slice(0, 300);
  const supervisorEmail = String(body.supervisorEmail || '').trim().slice(0, 200);
  const phoneCheck = normalizeWaNumber(body.whatsappNumber);
  if (!siteName) return { error: 'Site name is required' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(inspectionDate)) return { error: 'Inspection date is required (YYYY-MM-DD)' };
  if (!SHIFTS.includes(shift)) return { error: 'Shift must be Morning, Evening or Night' };
  if (!technicianNames) return { error: 'Technician name(s) are required' };
  if (!delivery.isEmail(supervisorEmail)) return { error: 'A valid supervisor email is required' };
  if (!phoneCheck.ok) return { error: phoneCheck.error };
  return { value: { siteName, siteCode, inspectionDate, shift, technicianNames, supervisorEmail, whatsappNumber: phoneCheck.digits } };
}

function validateResults(results) {
  if (!results || typeof results !== 'object' || Array.isArray(results)) {
    return { error: 'Hourly results are required' };
  }
  const clean = {};
  for (const activity of ACTIVITIES) {
    const item = results[activity.key];
    if (!item || (item.s !== 'ok' && item.s !== 'notok')) {
      return { error: `Mark "${activity.label}" as OK or NOT OK for this hour` };
    }
    const remark = String(item.r || '').trim().slice(0, 1000);
    if (item.s === 'notok' && !remark) {
      return { error: `A remark is required when NOT OK: ${activity.label}` };
    }
    clean[activity.key] = { s: item.s, r: remark };
  }
  return { clean };
}

function recomputeProgress(reportId) {
  const rows = getHourRows(reportId);
  let completed = 0;
  let failures = 0;
  for (const row of rows) {
    let results = {};
    try { results = JSON.parse(row.results_json || '{}'); } catch (_) { results = {}; }
    const answered = ACTIVITIES.every((a) => results[a.key] && (results[a.key].s === 'ok' || results[a.key].s === 'notok'));
    if (answered) completed += 1;
    failures += Number(row.failure_count) || 0;
  }
  db.prepare('UPDATE inspection_reports SET hours_completed = ?, failure_count = ?, updated_at = ? WHERE id = ?')
    .run(completed, failures, now(), reportId);
  return { completed, failures };
}

function safeFilePart(value) {
  return String(value || 'site').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'site';
}

function pdfFileName(report) {
  return `Hourly-Inspection_${safeFilePart(report.site_code || report.site_name)}_${report.inspection_date}_${report.shift}.pdf`;
}

/* ---------------- PDF ---------------- */

function buildInspectionPdf(report, hourRows) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A3', layout: 'landscape', margin: 26, autoFirstPage: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const W = doc.page.width - 52;
      const NAVY = '#0f2740';
      const LINE = '#c4d2e0';
      const MUTED = '#5b7186';
      const OK_BG = '#e6f5ec';
      const OK_FG = '#15803d';
      const BAD_BG = '#fdecec';
      const BAD_FG = '#b91c1c';

      // Header band
      doc.rect(26, 26, W, 62).fill(NAVY);
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(17)
        .text('HOURLY DATA CENTRE INSPECTION CHECKLIST', 42, 38, { width: W - 320 });
      doc.fillColor('#b9d2e8').font('Helvetica').fontSize(9)
        .text('24-hour coverage: 07:00 to 06:00 the following day  |  13 inspection activities per hour', 42, 62, { width: W - 320 });
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9)
        .text(`Report ${report.id}`, 0, 40, { width: W - 40, align: 'right' });
      doc.fillColor('#b9d2e8').font('Helvetica').fontSize(8)
        .text(`Generated ${now().replace('T', ' ').slice(0, 16)} UTC`, 0, 56, { width: W - 40, align: 'right' });

      // Info grid
      const info = [
        ['Site name', report.site_name],
        ['Site ID / code', report.site_code || '-'],
        ['Inspection date', report.inspection_date],
        ['Shift', report.shift],
        ['Technician(s)', report.technician_names],
        ['Supervisor email', report.supervisor_email],
        ['Hours completed', `${report.hours_completed}/${TOTAL_HOURS}`],
        ['Status', report.status === 'completed' ? 'Submitted' : 'Draft'],
      ];
      const boxW = W / 4;
      const boxH = 33;
      const infoY = 100;
      info.forEach(([label, value], i) => {
        const col = i % 4;
        const row = Math.floor(i / 4);
        const x = 26 + col * boxW;
        const y = infoY + row * (boxH + 6);
        doc.rect(x + 2, y, boxW - 4, boxH).lineWidth(0.8).strokeColor(LINE).fillColor('#f7fafd').fillAndStroke();
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(6.8)
          .text(label.toUpperCase(), x + 9, y + 5, { width: boxW - 18 });
        doc.fillColor('#16283a').font('Helvetica-Bold').fontSize(9)
          .text(String(value || '-'), x + 9, y + 16, { width: boxW - 18, height: 15, ellipsis: true });
      });

      // Results lookup: cell[hourIndex][activityKey]
      const cell = {};
      const failures = [];
      for (const row of hourRows) {
        let results = {};
        try { results = JSON.parse(row.results_json || '{}'); } catch (_) { results = {}; }
        cell[row.hour_index] = results;
        for (const a of ACTIVITIES) {
          const item = results[a.key];
          if (item && item.s === 'notok') {
            failures.push({ hourIndex: row.hour_index, hourLabel: row.hour_label, activity: a, remark: item.r || '' });
          }
        }
      }

      // Main grid geometry
      const tableX = 26;
      const tableTop = infoY + 2 * (boxH + 6) + 8;
      const numW = 20;
      const actW = 262;
      const hourW = Math.floor((W - numW - actW) / TOTAL_HOURS);
      const gridW = numW + actW + hourW * TOTAL_HOURS;

      // Header row
      const headH = 28;
      doc.rect(tableX, tableTop, gridW, headH).fill(NAVY);
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7)
        .text('#', tableX, tableTop + 10, { width: numW, align: 'center' });
      doc.text('INSPECTION ACTIVITY', tableX + numW + 6, tableTop + 10, { width: actW - 10 });
      HOURS.forEach((h) => {
        doc.fontSize(6.4).text(h.label, tableX + numW + actW + h.index * hourW, tableTop + 10, { width: hourW, align: 'center' });
      });

      let y = tableTop + headH;
      ACTIVITIES.forEach((activity, ai) => {
        doc.font('Helvetica').fontSize(7.1);
        const labelH = doc.heightOfString(activity.label, { width: actW - 12 });
        const rowH = Math.max(25, Math.ceil(labelH) + 11);

        // Row background + border
        doc.rect(tableX, y, gridW, rowH).lineWidth(0.6).strokeColor(LINE);
        if (ai % 2 === 1) doc.rect(tableX, y, gridW, rowH).fillColor('#f8fbfe').fill();
        // re-stroke after fill
        doc.rect(tableX, y, gridW, rowH).lineWidth(0.6).strokeColor(LINE);

        // Number + activity label
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(7)
          .text(String(ai + 1), tableX, y + rowH / 2 - 4, { width: numW, align: 'center' });
        doc.fillColor('#16283a').font('Helvetica').fontSize(7.1)
          .text(activity.label, tableX + numW + 6, y + 5, { width: actW - 12 });

        // Hour cells
        HOURS.forEach((h) => {
          const cx = tableX + numW + actW + h.index * hourW;
          const item = cell[h.index] && cell[h.index][activity.key];
          if (item && item.s === 'ok') {
            doc.rect(cx + 1.5, y + 3.5, hourW - 3, rowH - 7).fill(OK_BG);
            doc.fillColor(OK_FG).font('Helvetica-Bold').fontSize(6.6)
              .text('OK', cx, y + rowH / 2 - 3.5, { width: hourW, align: 'center' });
          } else if (item && item.s === 'notok') {
            doc.rect(cx + 1.5, y + 3.5, hourW - 3, rowH - 7).fill(BAD_BG);
            doc.fillColor(BAD_FG).font('Helvetica-Bold').fontSize(9)
              .text('X', cx, y + rowH / 2 - 5, { width: hourW, align: 'center' });
          }
          doc.rect(cx, y, hourW, rowH).lineWidth(0.4).strokeColor(LINE);
        });
        // vertical separator after activity column
        doc.moveTo(tableX + numW + actW, y).lineTo(tableX + numW + actW, y + rowH).lineWidth(0.7).strokeColor(LINE);
        y += rowH;
      });

      // Legend
      y += 8;
      doc.font('Helvetica').fontSize(7.5).fillColor(MUTED)
        .text('OK = acceptable / normal    X = NOT OK (see remarks below). Blank = not inspected for that hour.', tableX, y, { width: W });
      y += 14;

      // Remarks section
      const ensureSpace = (needed) => {
        if (y + needed > doc.page.height - 60) { doc.addPage(); y = 40; }
      };
      ensureSpace(60);
      doc.fillColor(NAVY).font('Helvetica-Bold').fontSize(11)
        .text('NOT OK ITEMS & REQUIRED REMARKS / ACTIONS', tableX, y);
      y += 16;

      if (!failures.length) {
        doc.fillColor(OK_FG).font('Helvetica-Bold').fontSize(9)
          .text('All inspected activities were reported OK across all completed hours.', tableX, y);
        y += 18;
      } else {
        failures.forEach((f) => {
          doc.font('Helvetica-Bold').fontSize(8.2);
          const head = `${f.hourLabel}  |  Activity ${ACTIVITIES.indexOf(f.activity) + 1}: ${f.activity.label}`;
          const headH = doc.heightOfString(head, { width: W - 24 });
          doc.font('Helvetica').fontSize(8);
          const remarkH = doc.heightOfString(`Remarks: ${f.remark}`, { width: W - 24 });
          const blockH = headH + remarkH + 16;
          ensureSpace(blockH + 6);
          doc.rect(tableX, y, W, blockH).lineWidth(0.7).strokeColor('#e3b4b4').fillColor('#fff7f7').fillAndStroke();
          doc.fillColor(BAD_FG).font('Helvetica-Bold').fontSize(8.2)
            .text(head, tableX + 8, y + 6, { width: W - 16 });
          doc.fillColor('#3a2a2a').font('Helvetica').fontSize(8)
            .text(`Remarks: ${f.remark}`, tableX + 8, y + 6 + headH + 3, { width: W - 16 });
          y += blockH + 5;
        });
      }

      // Sign-off
      y += 14;
      ensureSpace(90);
      doc.moveTo(tableX, y).lineTo(tableX + W, y).lineWidth(0.8).strokeColor(LINE);
      y += 14;
      doc.fillColor('#16283a').font('Helvetica-Bold').fontSize(9)
        .text('Technician signature: ______________________________', tableX, y, { width: W / 2 });
      doc.text('Date: ____________________', tableX + W / 2, y, { width: W / 2 });
      y += 26;
      doc.font('Helvetica').fontSize(8.5).fillColor(MUTED)
        .text(`Supervisor report email: ${report.supervisor_email}`, tableX, y);
      doc.text(`Generated by NOC Desk · ${report.created_by_name || 'Technician'} · ${now().slice(0, 10)}`, tableX + W / 2, y, { width: W / 2, align: 'right' });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/* ---------------- routes ---------------- */

router.get('/meta', requireAuth, (_req, res) => {
  res.json({ shifts: SHIFTS, hours: HOURS, activities: ACTIVITIES, totalHours: TOTAL_HOURS });
});

// History list (technician: own; admin: all)
router.get('/', requireAuth, (req, res) => {
  const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
  const rows = isAdmin
    ? db.prepare('SELECT * FROM inspection_reports ORDER BY updated_at DESC LIMIT 200').all()
    : db.prepare('SELECT * FROM inspection_reports WHERE created_by = ? ORDER BY updated_at DESC LIMIT 200').all(req.user.id);
  res.json({ items: rows.map((r) => publicReport(r)) });
});

// Create or resume the technician's draft for site/date/shift
router.post('/', requireAuth, requireRole('technician'), (req, res) => {
  const check = validateHeader(req.body || {});
  if (check.error) return res.status(400).json({ error: check.error });
  const v = check.value;

  const existing = db.prepare(
    'SELECT * FROM inspection_reports WHERE site_name = ? AND inspection_date = ? AND shift = ? AND created_by = ?'
  ).get(v.siteName, v.inspectionDate, v.shift, req.user.id);

  if (existing) {
    if (existing.status === 'completed' && existing.email_status === 'sent') {
      return res.status(409).json({ error: 'This shift inspection was already submitted and emailed. Open it from History to download the PDF.', reportId: existing.id });
    }
    db.prepare(`UPDATE inspection_reports
       SET site_code = ?, technician_names = ?, supervisor_email = ?, whatsapp_number = ?, updated_at = ?
       WHERE id = ?`)
      .run(v.siteCode, v.technicianNames, v.supervisorEmail, v.whatsappNumber, now(), existing.id);
    const row = getReportRow(existing.id);
    return res.json({ report: publicReport(row, getHourRows(existing.id).map(parseHour)), resumed: true });
  }

  const id = `insp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const ts = now();
  db.prepare(`INSERT INTO inspection_reports
    (id, site_name, site_code, inspection_date, shift, technician_names, supervisor_email,
     whatsapp_number, created_by, created_by_name, status, hours_completed, failure_count, email_status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?, ?, 'draft', 0, 0, 'pending', ?, ?)`)
    .run(id, v.siteName, v.siteCode, v.inspectionDate, v.shift, v.technicianNames, v.supervisorEmail,
      v.whatsappNumber,
      req.user.id, req.user.name || 'Technician', ts, ts);

  audit({ id: req.user.id, name: req.user.name }, 'inspection.create', 'inspection', id,
    { site: v.siteName, date: v.inspectionDate, shift: v.shift }, req.ip);

  const row = getReportRow(id);
  res.status(201).json({ report: publicReport(row, []), resumed: false });
});

// Get one report with hours
router.get('/:id', requireAuth, (req, res) => {
  const row = getReportRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'Inspection report not found' });
  const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
  if (row.created_by !== req.user.id && !isAdmin) return res.status(403).json({ error: 'No access to this inspection' });
  res.json({ report: publicReport(row, getHourRows(row.id).map(parseHour)) });
});

// Save one hour independently
router.put('/:id/hours/:index', requireAuth, requireRole('technician'), (req, res) => {
  const row = getReportRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'Inspection report not found' });
  if (row.created_by !== req.user.id) return res.status(403).json({ error: 'Only the technician who started this checklist can save it' });
  if (row.status === 'completed' && row.email_status === 'sent') {
    return res.status(409).json({ error: 'This inspection was already submitted. Contact a supervisor to amend it.' });
  }
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0 || index >= TOTAL_HOURS) {
    return res.status(400).json({ error: 'Invalid inspection hour' });
  }
  const check = validateResults((req.body || {}).results);
  if (check.error) return res.status(400).json({ error: check.error });

  const hour = HOURS[index];
  const ts = now();
  const failureCount = ACTIVITIES.filter((a) => check.clean[a.key].s === 'notok').length;
  const existingHour = db.prepare('SELECT id FROM inspection_hour_results WHERE report_id = ? AND hour_index = ?').get(row.id, index);
  if (existingHour) {
    db.prepare(`UPDATE inspection_hour_results
       SET hour_label = ?, results_json = ?, failure_count = ?, saved_by = ?, saved_by_name = ?, updated_at = ?
       WHERE report_id = ? AND hour_index = ?`)
      .run(hour.label, JSON.stringify(check.clean), failureCount, req.user.id, req.user.name || 'Technician', ts, row.id, index);
  } else {
    db.prepare(`INSERT INTO inspection_hour_results
      (report_id, hour_index, hour_label, results_json, failure_count, saved_by, saved_by_name, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(row.id, index, hour.label, JSON.stringify(check.clean), failureCount, req.user.id, req.user.name || 'Technician', ts, ts);
  }

  const progress = recomputeProgress(row.id);
  res.json({
    ok: true,
    hour: { hourIndex: index, hourLabel: hour.label, results: check.clean, failureCount },
    hoursCompleted: progress.completed,
    totalHours: TOTAL_HOURS,
    failureCount: progress.failures,
  });
});

// Generate PDF + email to supervisor (duplicate-submission protected)
router.post('/:id/generate', requireAuth, requireRole('technician'), async (req, res) => {
  const row = getReportRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'Inspection report not found' });
  if (row.created_by !== req.user.id) return res.status(403).json({ error: 'Only the technician who started this checklist can submit it' });

  if (row.status === 'completed' && row.email_status === 'sent') {
    return res.status(409).json({ error: 'This inspection was already submitted and emailed.', reportId: row.id });
  }

  const hourRows = getHourRows(row.id);
  const completeHours = hourRows.filter((h) => {
    let r = {};
    try { r = JSON.parse(h.results_json || '{}'); } catch (_) { r = {}; }
    return ACTIVITIES.every((a) => r[a.key] && (r[a.key].s === 'ok' || r[a.key].s === 'notok'));
  });
  if (completeHours.length < TOTAL_HOURS) {
    return res.status(400).json({ error: `Complete all ${TOTAL_HOURS} hourly inspections before generating the report (${completeHours.length}/${TOTAL_HOURS} done).` });
  }

  let pdfBuffer;
  try {
    pdfBuffer = await buildInspectionPdf(row, hourRows);
  } catch (err) {
    console.error('[inspection] PDF generation failed:', err);
    return res.status(500).json({ error: 'Could not generate the PDF report' });
  }

  const fileName = pdfFileName(row);
  try {
    fs.writeFileSync(path.join(PDF_DIR, fileName), pdfBuffer);
  } catch (err) {
    console.error('[inspection] PDF save failed:', err.message);
  }

  const subject = `Hourly Inspection Checklist - ${row.site_name} - ${row.inspection_date} ${row.shift}`;
  const text = [
    `Hourly Data Centre Inspection Checklist`,
    `Site: ${row.site_name} (${row.site_code || '-'})`,
    `Date: ${row.inspection_date}  Shift: ${row.shift}`,
    `Technician(s): ${row.technician_names}`,
    `Hours completed: ${TOTAL_HOURS}/${TOTAL_HOURS}`,
    `NOT OK items: ${row.failure_count}`,
    '',
    'The completed checklist PDF is attached.',
  ].join('\n');

  let emailResult = { ok: false, error: 'Not attempted' };
  try {
    emailResult = await delivery.sendEmail(row.supervisor_email, subject, text, {
      attachments: [{ filename: fileName, content: pdfBuffer, contentType: 'application/pdf' }],
    });
  } catch (err) {
    emailResult = { ok: false, error: err.message || String(err) };
  }

  const ts = now();
  db.prepare(`UPDATE inspection_reports
     SET status = 'completed', hours_completed = ?, pdf_stored_name = ?,
         email_status = ?, email_error = ?, email_sent_at = ?, submitted_at = COALESCE(submitted_at, ?), updated_at = ?
     WHERE id = ?`)
    .run(TOTAL_HOURS, fileName, emailResult.ok ? 'sent' : 'failed',
      emailResult.ok ? null : String(emailResult.error || 'send failed').slice(0, 1000),
      emailResult.ok ? ts : null, ts, ts, row.id);

  audit({ id: req.user.id, name: req.user.name }, 'inspection.generate', 'inspection', row.id,
    { site: row.site_name, date: row.inspection_date, shift: row.shift, email: row.supervisor_email, emailOk: emailResult.ok }, req.ip);

  if (!emailResult.ok) {
    return res.status(502).json({ error: `Report saved as PDF but email failed: ${emailResult.error}`, reportId: row.id, emailStatus: 'failed' });
  }
  res.json({ ok: true, reportId: row.id, fileName, emailStatus: 'sent', recipients: [row.supervisor_email] });
});

// Download / view PDF (owner technician or admin)
router.get('/:id/pdf', requireAuth, (req, res) => {
  const row = getReportRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'Inspection report not found' });
  const isAdmin = req.user.role === 'admin' || req.user.role === 'super_admin';
  if (row.created_by !== req.user.id && !isAdmin) return res.status(403).json({ error: 'No access to this PDF' });

  const fileName = row.pdf_stored_name || pdfFileName(row);
  const filePath = path.join(PDF_DIR, fileName);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/"/g, '')}"`);
  if (fs.existsSync(filePath)) return fs.createReadStream(filePath).pipe(res);

  // Regenerate on demand if the stored file is missing.
  buildInspectionPdf(row, getHourRows(row.id))
    .then((buffer) => { res.end(buffer); })
    .catch((err) => {
      console.error('[inspection] PDF regen failed:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Could not build PDF' });
    });
});

module.exports = router;
