'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-report-share-test-'));
process.env.NOC_DATA_DIR = dataDir;
process.env.PUBLIC_REPORT_BASE_URL = 'https://reports.example.test';
process.env.REPORT_SHARE_TTL_DAYS = '30';

const { db } = require('../db');
const reportShareRouter = require('../reportShare');
const { normalizeWaNumber } = reportShareRouter;

const activityReport = {
  range: { from: '2026-03-01T08:00:00.000Z', to: '2026-03-01T20:00:00.000Z' },
  summary: { opened: 1, openNow: 1, closed: 0, bySeverity: { P1: 0, P2: 1, P3: 0, P4: 0 }, slaBreached: 0, slaPct: 100, hoursTotal: 2 },
  tickets: [{ number: 'NOC-1', title: 'Test alert', createdAt: '2026-03-01T09:00:00.000Z', severity: 'P2', status: 'Open' }],
};

assert.equal(normalizeWaNumber('0712 345 678').digits, '255712345678');
assert.equal(normalizeWaNumber('+255712345678').digits, '255712345678');
assert.equal(normalizeWaNumber('255712345678').digits, '255712345678');
assert.equal(normalizeWaNumber('123').ok, false);
assert.deepEqual(normalizeWaNumber(''), { ok: true, digits: '' });
assert.equal(normalizeWaNumber('+').ok, false);

async function main() {
  let userRole = 'noc_operator';
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 'report-share-test-user', name: 'Report Share Test', role: userRole };
    next();
  });
  reportShareRouter.setReportBuilders({ activity: () => activityReport });
  app.use(reportShareRouter);

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const badNumber = await fetch(`${base}/api/report-shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reportType: 'activity', whatsappNumber: '123' }),
    });
    assert.equal(badNumber.status, 400);

    userRole = 'customer';
    const denied = await fetch(`${base}/api/report-shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reportType: 'activity', whatsappNumber: '0712345678' }),
    });
    assert.equal(denied.status, 403);

    userRole = 'noc_operator';
    const createdResponse = await fetch(`${base}/api/report-shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        reportType: 'activity',
        from: '2026-03-01',
        to: '2026-03-02',
        whatsappNumber: '0712 345 678',
        snapshot: { title: 'Forged client snapshot' },
      }),
    });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();
    assert.match(created.url, /^https:\/\/reports\.example\.test\/share\/[A-Za-z0-9_-]{43}$/);
    assert.equal(created.whatsappNumber, '255712345678');
    assert.match(created.messageSummary, /Opened: 1/);
    assert.match(created.messageSummary, /NOC-1/);
    assert.doesNotMatch(created.messageSummary, /Forged client snapshot/);
    assert.equal(Date.parse(created.expiresAt) > Date.now(), true);

    const noNumberResponse = await fetch(`${base}/api/report-shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reportType: 'activity' }),
    });
    assert.equal(noNumberResponse.status, 201);
    const noNumberShare = await noNumberResponse.json();
    assert.equal(noNumberShare.whatsappNumber, '');
    assert.match(noNumberShare.url, /^https:\/\/reports\.example\.test\/share\//);

    reportShareRouter.setReportBuilders({
      activity: () => ({
        ...activityReport,
        tickets: Array.from({ length: 20 }, (_, i) => ({
          ...activityReport.tickets[0],
          number: `NOC-${i + 1}`,
          title: 'Long report detail '.repeat(20),
        })),
      }),
    });
    const longSummaryResponse = await fetch(`${base}/api/report-shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reportType: 'activity', whatsappNumber: '0712345678' }),
    });
    const longSummaryShare = await longSummaryResponse.json();
    assert.equal(longSummaryResponse.status, 201);
    assert.equal(longSummaryShare.messageSummary.length <= 900, true);
    assert.match(longSummaryShare.messageSummary, /Full details are in the report link/);

    const publicResponse = await fetch(`${base}/share/${created.token}`);
    assert.equal(publicResponse.status, 200);
    const publicHtml = await publicResponse.text();
    assert.match(publicHtml, /NOC-1/);
    assert.doesNotMatch(publicHtml, /Forged client snapshot/);
    assert.equal(publicResponse.headers.get('cache-control'), 'no-store');
    assert.equal((await fetch(`${base}/share/not-a-token`)).status, 404);
    assert.equal((await fetch(`${base}/api/report-shares/${created.token}/recipient`, { method: 'GET' })).status, 404);

    const changedNumber = await fetch(`${base}/api/report-shares/${created.token}/recipient`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ whatsappNumber: '+255712345678' }),
    });
    assert.equal(changedNumber.status, 200);
    assert.equal(db.prepare('SELECT whatsapp_number FROM report_shares WHERE token = ?').get(created.token).whatsapp_number, '255712345678');

    db.prepare('UPDATE report_shares SET expires_at = ? WHERE token = ?')
      .run(new Date(Date.now() - 1000).toISOString(), created.token);
    assert.equal((await fetch(`${base}/share/${created.token}`)).status, 410);

    const publicBase = process.env.PUBLIC_REPORT_BASE_URL;
    process.env.PUBLIC_REPORT_BASE_URL = '';
    const unconfigured = await fetch(`${base}/api/report-shares`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reportType: 'activity', whatsappNumber: '0712345678' }),
    });
    assert.equal(unconfigured.status, 503);
    process.env.PUBLIC_REPORT_BASE_URL = publicBase;

    console.log('Report-share validation, authorization, read-only view, and expiry tests passed.');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
