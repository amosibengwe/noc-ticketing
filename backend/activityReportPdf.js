/* ============================================================
   PDF renderer for the NOC Shift Activity Report
   (the date-range operator report built by activityReportForUser).
   ============================================================ */

'use strict';

const PDFDocument = require('pdfkit');

function buildActivityReportPdf(report) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30, autoFirstPage: true });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const W = doc.page.width - 60;
      const NAVY = '#0f2740';
      const LINE = '#c4d2e0';
      const MUTED = '#5b7186';
      const s = report.summary || {};
      const range = report.range || {};

      // Header
      doc.rect(30, 24, W, 56).fill(NAVY);
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(17)
        .text('NOC SHIFT ACTIVITY REPORT', 44, 35, { width: W - 280 });
      doc.fillColor('#b9d2e8').font('Helvetica').fontSize(9)
        .text(`Period ${range.from || ''} to ${range.to || ''}`, 44, 57, { width: W - 280 });
      doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8.5)
        .text(`Generated ${String(report.generatedAt || '').replace('T', ' ').slice(0, 16)}`, 0, 36, { width: W - 44, align: 'right' });
      if (report.generatedByName) {
        doc.fillColor('#b9d2e8').font('Helvetica').fontSize(8)
          .text(`By ${report.generatedByName}`, 0, 52, { width: W - 44, align: 'right' });
      }

      // Summary chips
      const chips = [
        ['Opened', s.opened ?? 0], ['Open now', s.openNow ?? 0], ['Pending close', s.pendingClose ?? 0],
        ['Closed', s.closed ?? 0], ['P1 Critical', s.bySeverity?.P1 ?? 0], ['P2 Urgent', s.bySeverity?.P2 ?? 0],
        ['P3 Warning', s.bySeverity?.P3 ?? 0], ['P4 Event', s.bySeverity?.P4 ?? 0],
        ['SLA met', s.slaMet ?? 0], ['SLA breached', s.slaBreached ?? 0],
        ['SLA compliance', s.slaPct == null ? '–' : `${s.slaPct}%`],
        ['Total hours', `${s.hoursTotal ?? 0}h`], ['Avg hours', `${s.avgHours ?? 0}h`],
      ];
      const chipW = W / chips.length;
      const chipY = 92;
      chips.forEach(([label, value], i) => {
        const x = 30 + i * chipW;
        doc.rect(x + 2, chipY, chipW - 4, 40).lineWidth(0.8).strokeColor(LINE).fillColor('#f7fafd').fillAndStroke();
        doc.fillColor('#0f2740').font('Helvetica-Bold').fontSize(13).text(String(value), x + 4, chipY + 6, { width: chipW - 12, align: 'center' });
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(6.2).text(label.toUpperCase(), x + 4, chipY + 24, { width: chipW - 12, align: 'center' });
      });

      // Operator breakdown
      let y = chipY + 50;
      if (Array.isArray(s.byCreator) && s.byCreator.length) {
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(7.5)
          .text('CREATED BY OPERATOR', 30, y);
        y += 11;
        const line = s.byCreator.map((c) => `${c.name}: ${c.opened} (${c.hours}h)`).join('    •    ');
        doc.fillColor('#16283a').font('Helvetica').fontSize(8).text(line, 30, y, { width: W });
        y += 16;
      }

      // Tickets table
      const cols = [
        { key: 'number', label: 'TICKET', w: 78 },
        { key: 'created', label: 'OPENED', w: 78 },
        { key: 'sev', label: 'SEV', w: 46 },
        { key: 'title', label: 'ALERT / SYSTEM', w: 210 },
        { key: 'dc', label: 'DATA CENTRE', w: 130 },
        { key: 'status', label: 'STATUS', w: 78 },
        { key: 'assignee', label: 'ASSIGNED', w: 110 },
        { key: 'hours', label: 'HOURS', w: 52, align: 'right' },
        { key: 'sla', label: 'SLA', w: 64 },
      ];
      const totalW = cols.reduce((a, c) => a + c.w, 0);
      const tableX = 30;
      const headH = 20;

      const drawHead = (top) => {
        doc.rect(tableX, top, totalW, headH).fill(NAVY);
        let x = tableX;
        cols.forEach((c) => {
          doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(6.8)
            .text(c.label, x + 4, top + 7, { width: c.w - 8, align: c.align || 'left' });
          x += c.w;
        });
      };

      y += 4;
      drawHead(y);
      y += headH;

      const sevColor = { P1: '#b91c1c', P2: '#c2410c', P3: '#a16207', P4: '#475569' };
      const tickets = report.tickets || [];

      if (!tickets.length) {
        doc.rect(tableX, y, totalW, 34).lineWidth(0.5).strokeColor(LINE);
        doc.fillColor(MUTED).font('Helvetica').fontSize(9)
          .text('No tickets in this period.', tableX, y + 11, { width: totalW, align: 'center' });
        y += 34;
      }

      tickets.forEach((t) => {
        const assignee = (t.assignees || []).map((a) => a.name).filter(Boolean).join(', ') || t.assigneeName || 'Unassigned';
        const slaState = t.reportSla?.state;
        const slaText = slaState === 'met' ? 'Met' : slaState === 'on-track' ? 'On track' : slaState === 'breached' ? 'Breached' : '–';
        const slaColor = slaState === 'breached' ? '#b91c1c' : slaState === 'met' ? '#15803d' : '#0369a1';
        const values = {
          number: t.number,
          created: String(t.createdAt || '').replace('T', ' ').slice(5, 16),
          sev: t.severity,
          title: `${t.title || ''}${t.system ? `\n${t.system}` : ''}`,
          dc: t.dataCentreName || '–',
          status: t.status,
          assignee,
          hours: t.hoursOpen != null ? `${t.hoursOpen}h` : '–',
          sla: slaText,
        };

        // Row height from wrapped title / assignee.
        doc.font('Helvetica').fontSize(7.2);
        const titleH = doc.heightOfString(values.title, { width: cols[3].w - 8 });
        const assigneeH = doc.heightOfString(assignee, { width: cols[6].w - 8 });
        const rowH = Math.max(20, Math.ceil(Math.max(titleH, assigneeH)) + 9);

        if (y + rowH > doc.page.height - 40) {
          doc.addPage();
          y = 34;
          drawHead(y);
          y += headH;
        }

        doc.rect(tableX, y, totalW, rowH).lineWidth(0.4).strokeColor(LINE);
        let x = tableX;
        cols.forEach((c) => {
          const txt = String(values[c.key] ?? '');
          let color = '#16283a';
          let font = 'Helvetica';
          if (c.key === 'sev') { color = sevColor[txt] || '#16283a'; font = 'Helvetica-Bold'; }
          if (c.key === 'sla') { color = slaColor; font = 'Helvetica-Bold'; }
          if (c.key === 'number') font = 'Helvetica-Bold';
          doc.fillColor(color).font(font).fontSize(7.2)
            .text(txt, x + 4, y + 5, { width: c.w - 8, align: c.align || 'left' });
          x += c.w;
        });
        y += rowH;
      });

      // Footer note
      if (y < doc.page.height - 60) y += 12;
      doc.fillColor(MUTED).font('Helvetica').fontSize(7.4)
        .text('Hours = creation to resolution/closure (or current time for open tickets). SLA uses the configured resolve target. Generated by NOC Desk.', 30, Math.min(y, doc.page.height - 40), { width: W });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = { buildActivityReportPdf };
