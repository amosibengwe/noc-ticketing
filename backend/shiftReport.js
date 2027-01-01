/* ============================================================
   Technician Daily Shift Report (equipment / operations log)
   - Creation/submission strictly Technician-only.
   - Technicians view their own; NOC Operators/Admins view all.
   - Schema-driven storage (data_json) + server-side PDF export.
   ============================================================ */

'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const PDFDocument = require('pdfkit');
const { db, now, audit, DATA_DIR } = require('./db');
const { requireAuth, requireRole } = require('./auth');
const { SHIFT_REPORT_SCHEMA, fieldKey, unitKey, findOption, scanSeverity, defaultShift } = require('./shiftReportSchema');
const { normalizeWaNumber } = require('./reportShare');

const router = express.Router();
const PDF_DIR = path.join(DATA_DIR, 'daily-shift-reports');
fs.mkdirSync(PDF_DIR, { recursive: true });

const VIEW_ROLES = ['admin', 'super_admin', 'noc_operator'];

function getRow(id) {
  return db.prepare('SELECT * FROM daily_shift_reports WHERE id = ?').get(String(id));
}

function resolveDataCentre(userId) {
  const row = db.prepare(`
    SELECT dc.id AS id, dc.name AS name
    FROM user_data_centres udc JOIN data_centres dc ON dc.id = udc.data_centre_id
    WHERE udc.user_id = ? LIMIT 1`).get(userId);
  return row || { id: null, name: '' };
}

function listItem(r) {
  return {
    id: r.id,
    technicianId: r.technician_id,
    technicianName: r.technician_name,
    dataCentreId: r.data_centre_id,
    dataCentreName: r.data_centre_name,
    reportDate: r.report_date,
    shift: r.shift,
    status: r.status,
    faultCount: r.fault_count,
    alarmCount: r.alarm_count,
    pdfStoredName: r.pdf_stored_name,
    submittedAt: r.submitted_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    whatsappNumber: r.whatsapp_number || '',
  };
}

function detail(r) {
  let data = {};
  try { data = JSON.parse(r.data_json || '{}'); } catch (_) { data = {}; }
  return { ...listItem(r), data };
}

function canView(user, row) {
  if (user.role === 'technician') return row.technician_id === user.id;
  return VIEW_ROLES.includes(user.role);
}

function sanitizeFilePart(value) {
  return String(value || 'tech').replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'tech';
}

function pdfFileName(r) {
  return `Daily-Shift-Report_${r.report_date}_${r.shift}_${sanitizeFilePart(r.technician_name)}.pdf`;
}

/* ---------------- PDF ---------------- */

const TONE_COLOR = { ok: '#15803d', warn: '#b45309', bad: '#b91c1c' };

function buildShiftPdf(report, data) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 34, autoFirstPage: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const W = doc.page.width - 68;
      const NAVY = '#0f2740';
      const LINE = '#c4d2e0';
      const MUTED = '#5b7186';

      // Header
      doc.rect(34, 28, W, 54).fill(NAVY);
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(16)
        .text('DAILY SHIFT REPORT', 48, 38, { width: W - 260 });
      doc.fillColor('#b9d2e8').font('Helvetica').fontSize(8.5)
        .text('Data Centre Operations & Equipment Log', 48, 58, { width: W - 260 });
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8.5)
        .text(report.id, 0, 38, { width: W - 48, align: 'right' });
      doc.fillColor('#b9d2e8').font('Helvetica').fontSize(7.5)
        .text(`Generated ${now().replace('T', ' ').slice(0, 16)} UTC`, 0, 52, { width: W - 48, align: 'right' });

      // Meta grid
      const meta = [
        ['Technician', report.technician_name],
        ['Data centre', report.data_centre_name || '-'],
        ['Date', report.report_date],
        ['Shift', `${report.shift} (${SHIFT_REPORT_SCHEMA.shiftWindows[report.shift] || ''})`],
        ['Submitted', report.submitted_at ? report.submitted_at.replace('T', ' ').slice(0, 16) : 'Draft'],
        ['Faults / Alarms', `${report.fault_count} / ${report.alarm_count}`],
      ];
      const boxW = W / 3;
      const boxH = 30;
      const metaY = 92;
      meta.forEach(([label, value], i) => {
        const col = i % 3;
        const row = Math.floor(i / 3);
        const x = 34 + col * boxW;
        const y = metaY + row * (boxH + 5);
        doc.rect(x + 2, y, boxW - 4, boxH).lineWidth(0.8).strokeColor(LINE).fillColor('#f7fafd').fillAndStroke();
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(6.4).text(label.toUpperCase(), x + 9, y + 4, { width: boxW - 18 });
        doc.fillColor('#16283a').font('Helvetica-Bold').fontSize(8.6).text(String(value || '-'), x + 9, y + 14, { width: boxW - 18, height: 14, ellipsis: true });
      });

      let y = metaY + 2 * (boxH + 5) + 10;

      const ensureSpace = (needed) => {
        if (y + needed > doc.page.height - 44) { doc.addPage(); y = 40; }
      };

      const drawSectionTitle = (title) => {
        ensureSpace(34);
        doc.rect(34, y, W, 20).fill(NAVY);
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9.5).text(title, 44, y + 6, { width: W - 20 });
        y += 24;
      };

      const displayValue = (v, unit) => {
        if (v === undefined || v === null || String(v).trim() === '') return '-';
        return unit ? `${v} ${unit}` : String(v);
      };

      for (const section of SHIFT_REPORT_SCHEMA.sections) {
        drawSectionTitle(section.title);

        if (section.kind === 'fields') {
          const labelW = 168;
          const valueW = W - labelW;
          for (const f of section.fields) {
            const raw = data[fieldKey(section.id, f.k)];
            const value = displayValue(raw, f.unit);
            const isLong = f.type === 'textarea' || String(value).length > 60;
            doc.font('Helvetica').fontSize(8.2);
            const textH = doc.heightOfString(value, { width: valueW - 14 });
            const rowH = Math.max(22, Math.ceil(textH) + 12);
            ensureSpace(rowH + 2);
            doc.rect(34, y, labelW, rowH).fillColor('#eef4fa').fill();
            doc.rect(34, y, W, rowH).lineWidth(0.6).strokeColor(LINE);
            doc.fillColor('#33475b').font('Helvetica-Bold').fontSize(7.6)
              .text(f.label, 42, y + 6, { width: labelW - 14 });
            let color = '#16283a';
            if (f.type === 'select') {
              const opt = findOption(f, raw);
              if (opt?.t) color = TONE_COLOR[opt.t] || color;
            }
            if (f.tone === 'bad' && String(raw || '').trim()) color = TONE_COLOR.bad;
            if (f.tone === 'warn' && String(raw || '').trim()) color = TONE_COLOR.warn;
            doc.fillColor(color).font(isLong ? 'Helvetica' : 'Helvetica-Bold').fontSize(8.2)
              .text(value, 34 + labelW + 7, y + 6, { width: valueW - 14 });
            y += rowH;
          }
          y += 8;
        } else {
          // units table
          const unitW = 118;
          const colW = (W - unitW) / section.columns.length;
          const headH = 24;
          const drawHead = () => {
            doc.rect(34, y, W, headH).fill('#1b3a57');
            doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(6.8)
              .text('UNIT', 40, y + 8, { width: unitW - 10 });
            section.columns.forEach((c, ci) => {
              doc.text(c.label.toUpperCase(), 34 + unitW + ci * colW + 4, y + 5, { width: colW - 8 });
            });
            y += headH;
          };
          drawHead();

          section.units.forEach((unit, ui) => {
            // Compute row height from wrapped cell text.
            doc.font('Helvetica').fontSize(7.6);
            let maxH = 16;
            const cellTexts = section.columns.map((c) => {
              const raw = data[unitKey(section.id, ui, c.k)];
              return { c, raw, text: displayValue(raw, c.unit) };
            });
            for (const cell of cellTexts) {
              const h = doc.heightOfString(cell.text, { width: colW - 10 });
              if (h > maxH) maxH = h;
            }
            const rowH = Math.max(22, Math.ceil(maxH) + 10);
            if (y + rowH > doc.page.height - 44) { doc.addPage(); y = 40; drawHead(); }

            doc.rect(34, y, W, rowH).lineWidth(0.5).strokeColor(LINE);
            doc.fillColor('#f4f8fc').rect(34, y, unitW, rowH).fill();
            doc.rect(34, y, unitW, rowH).lineWidth(0.5).strokeColor(LINE);
            doc.fillColor('#0f2740').font('Helvetica-Bold').fontSize(7.6)
              .text(unit, 40, y + 6, { width: unitW - 10 });

            cellTexts.forEach((cell, ci) => {
              const x = 34 + unitW + ci * colW;
              doc.rect(x, y, colW, rowH).lineWidth(0.4).strokeColor(LINE);
              let color = '#16283a';
              if (cell.c.type === 'select') {
                const opt = findOption(cell.c, cell.raw);
                if (opt?.t) color = TONE_COLOR[opt.t] || color;
              }
              doc.fillColor(color).font(cell.c.type === 'select' ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.6)
                .text(cell.text, x + 5, y + 5, { width: colW - 10 });
            });
            y += rowH;
          });
          y += 9;
        }
      }

      // Sign-off
      y += 6;
      ensureSpace(70);
      doc.moveTo(34, y).lineTo(34 + W, y).lineWidth(0.8).strokeColor(LINE);
      y += 14;
      doc.fillColor('#16283a').font('Helvetica-Bold').fontSize(9)
        .text('Technician signature: ______________________________', 34, y, { width: W / 2 });
      doc.text('Supervisor review: ____________________', 34 + W / 2, y, { width: W / 2 });
      y += 24;
      doc.fillColor(MUTED).font('Helvetica').fontSize(7.6)
        .text(`NOC Desk Daily Shift Report · ${report.technician_name} · ${report.report_date} ${report.shift}`, 34, y);

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/* ---------------- routes ---------------- */

router.get('/schema', requireAuth, (_req, res) => {
  res.json({ schema: SHIFT_REPORT_SCHEMA, defaultShift: defaultShift() });
});

router.get('/', requireAuth, (req, res) => {
  const isTech = req.user.role === 'technician';
  const canAll = VIEW_ROLES.includes(req.user.role);
  if (!isTech && !canAll) return res.status(403).json({ error: 'No access to daily shift reports' });

  const where = [];
  const params = [];
  if (isTech) { where.push('technician_id = ?'); params.push(req.user.id); }
  if (req.query.date) { where.push('report_date = ?'); params.push(String(req.query.date)); }
  if (req.query.shift) { where.push('shift = ?'); params.push(String(req.query.shift)); }
  const sql = `SELECT * FROM daily_shift_reports ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY report_date DESC, shift DESC, updated_at DESC LIMIT 300`;
  const rows = db.prepare(sql).all(...params);
  res.json({ items: rows.map(listItem) });
});

router.get('/:id', requireAuth, (req, res) => {
  const row = getRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'Report not found' });
  if (!canView(req.user, row)) return res.status(403).json({ error: 'No access to this report' });
  res.json({ report: detail(row) });
});

// Technician-only create (draft or submitted). Drafts upsert to allow continue.
router.post('/', requireAuth, requireRole('technician'), async (req, res) => {
  const body = req.body || {};
  const reportDate = String(body.reportDate || '').trim();
  const shift = String(body.shift || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate)) return res.status(400).json({ error: 'Report date is required' });
  if (!SHIFT_REPORT_SCHEMA.shifts.includes(shift)) return res.status(400).json({ error: 'Shift must be Day or Night' });
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const status = body.status === 'submitted' ? 'submitted' : 'draft';
  const phoneCheck = normalizeWaNumber(body.whatsappNumber);
  if (!phoneCheck.ok) return res.status(400).json({ error: phoneCheck.error });

  const dc = resolveDataCentre(req.user.id);
  const existing = db.prepare('SELECT * FROM daily_shift_reports WHERE technician_id = ? AND report_date = ? AND shift = ?')
    .get(req.user.id, reportDate, shift);

  if (existing && existing.status === 'submitted') {
    return res.status(409).json({ error: 'This shift report was already submitted and is locked.', reportId: existing.id });
  }

  const { faultCount, alarmCount } = scanSeverity(data);
  const ts = now();

  if (existing) {
    db.prepare(`UPDATE daily_shift_reports
       SET data_json = ?, status = ?, fault_count = ?, alarm_count = ?,
           data_centre_id = ?, data_centre_name = ?, whatsapp_number = ?, submitted_at = ?, updated_at = ?
       WHERE id = ?`)
      .run(JSON.stringify(data), status, faultCount, alarmCount, dc.id, dc.name,
        phoneCheck.digits, status === 'submitted' ? ts : null, ts, existing.id);
    const row = getRow(existing.id);
    if (status === 'submitted') {
      try {
        const pdf = await buildShiftPdf(row, data);
        const name = pdfFileName(row);
        fs.writeFileSync(path.join(PDF_DIR, name), pdf);
        db.prepare('UPDATE daily_shift_reports SET pdf_stored_name = ? WHERE id = ?').run(name, row.id);
      } catch (err) { console.error('[shift-report] PDF save failed:', err.message); }
      audit({ id: req.user.id, name: req.user.name }, 'shift_report.submit', 'shift_report', row.id,
        { date: reportDate, shift, faults: faultCount, alarms: alarmCount }, req.ip);
    }
    return res.json({ report: detail(getRow(existing.id)), resumed: true });
  }

  const id = `dsr_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  db.prepare(`INSERT INTO daily_shift_reports
    (id, technician_id, technician_name, data_centre_id, data_centre_name, report_date, shift, whatsapp_number,
     status, data_json, fault_count, alarm_count, submitted_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, req.user.id, req.user.name || 'Technician', dc.id, dc.name, reportDate, shift,
      phoneCheck.digits, status, JSON.stringify(data), faultCount, alarmCount, status === 'submitted' ? ts : null, ts, ts);

  if (status === 'submitted') {
    const row = getRow(id);
    try {
      const pdf = await buildShiftPdf(row, data);
      const name = pdfFileName(row);
      fs.writeFileSync(path.join(PDF_DIR, name), pdf);
      db.prepare('UPDATE daily_shift_reports SET pdf_stored_name = ? WHERE id = ?').run(name, id);
    } catch (err) { console.error('[shift-report] PDF save failed:', err.message); }
    audit({ id: req.user.id, name: req.user.name }, 'shift_report.submit', 'shift_report', id,
      { date: reportDate, shift, faults: faultCount, alarms: alarmCount }, req.ip);
  } else {
    audit({ id: req.user.id, name: req.user.name }, 'shift_report.draft', 'shift_report', id,
      { date: reportDate, shift }, req.ip);
  }

  res.status(201).json({ report: detail(getRow(id)), resumed: false });
});

// Technician-only update of own report (draft editing / submit).
router.put('/:id', requireAuth, requireRole('technician'), async (req, res) => {
  const row = getRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'Report not found' });
  if (row.technician_id !== req.user.id) return res.status(403).json({ error: 'Only the author can edit this report' });
  if (row.status === 'submitted') return res.status(409).json({ error: 'Submitted reports are locked' });

  const body = req.body || {};
  const phoneCheck = normalizeWaNumber(body.whatsappNumber);
  if (!phoneCheck.ok) return res.status(400).json({ error: phoneCheck.error });
  const data = body.data && typeof body.data === 'object' ? body.data : JSON.parse(row.data_json || '{}');
  const status = body.status === 'submitted' ? 'submitted' : 'draft';
  const { faultCount, alarmCount } = scanSeverity(data);
  const ts = now();

  db.prepare(`UPDATE daily_shift_reports SET data_json = ?, status = ?, fault_count = ?, alarm_count = ?, whatsapp_number = ?,
      submitted_at = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(data), status, faultCount, alarmCount, phoneCheck.digits, status === 'submitted' ? ts : null, ts, row.id);

  const updated = getRow(row.id);
  if (status === 'submitted') {
    try {
      const pdf = await buildShiftPdf(updated, data);
      const name = pdfFileName(updated);
      fs.writeFileSync(path.join(PDF_DIR, name), pdf);
      db.prepare('UPDATE daily_shift_reports SET pdf_stored_name = ? WHERE id = ?').run(name, row.id);
    } catch (err) { console.error('[shift-report] PDF save failed:', err.message); }
    audit({ id: req.user.id, name: req.user.name }, 'shift_report.submit', 'shift_report', row.id,
      { date: row.report_date, shift: row.shift, faults: faultCount, alarms: alarmCount }, req.ip);
  }
  res.json({ report: detail(getRow(row.id)) });
});

router.get('/:id/pdf', requireAuth, async (req, res) => {
  const row = getRow(req.params.id);
  if (!row) return res.status(404).json({ error: 'Report not found' });
  if (!canView(req.user, row)) return res.status(403).json({ error: 'No access to this PDF' });

  const fileName = row.pdf_stored_name || pdfFileName(row);
  const filePath = path.join(PDF_DIR, fileName);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/"/g, '')}"`);
  if (fs.existsSync(filePath)) return fs.createReadStream(filePath).pipe(res);

  let data = {};
  try { data = JSON.parse(row.data_json || '{}'); } catch (_) {}
  try {
    const buffer = await buildShiftPdf(row, data);
    res.end(buffer);
  } catch (err) {
    console.error('[shift-report] PDF failed:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Could not build PDF' });
  }
});

module.exports = router;
