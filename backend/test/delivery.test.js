'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const nodemailer = require('nodemailer');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-delivery-test-'));
process.env.NOC_DATA_DIR = dataDir;
process.env.SMTP_HOST = 'smtp.example.test';
process.env.SMTP_PORT = '587';
process.env.SMTP_SECURE = 'false';
process.env.SMTP_USER = 'smtp-user@example.test';
process.env.SMTP_PASS = crypto.randomBytes(24).toString('hex');
process.env.SMTP_FROM = 'NOC Desk <alerts@example.test>';
process.env.WHATSAPP_ACCESS_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
process.env.WHATSAPP_TEMPLATE_NAME = 'noc_desk_ticket_update';

const { db } = require('../db');
const delivery = require('../delivery');
const originalFetch = global.fetch;
const originalCreateTransport = nodemailer.createTransport;
const requests = [];
const emailRequests = [];

async function main() {
  nodemailer.createTransport = (transportOptions) => ({
    sendMail: async (message) => {
      emailRequests.push({ transportOptions, message });
      return { messageId: 'mock-smtp-message-id' };
    },
    close() {},
  });
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200 };
  };

  assert.deepEqual(await delivery.sendEmail(
    'test-recipient@example.test',
    'NOC Desk - Ticket NOC-2026-0001',
    'Ticket: NOC-2026-0001'
  ), { ok: true });
  const emailRequest = emailRequests[0];
  assert.equal(emailRequest.transportOptions.host, 'smtp.example.test');
  assert.equal(emailRequest.transportOptions.port, 587);
  assert.equal(emailRequest.transportOptions.secure, false);
  assert.equal(emailRequest.transportOptions.auth.user, 'smtp-user@example.test');
  assert.equal(emailRequest.transportOptions.auth.pass, process.env.SMTP_PASS);
  assert.equal(emailRequest.message.from, 'NOC Desk <alerts@example.test>');
  assert.equal(emailRequest.message.to, 'test-recipient@example.test');
  assert.equal(emailRequest.message.subject, 'NOC Desk - Ticket NOC-2026-0001');
  assert.equal(emailRequest.message.text, 'Ticket: NOC-2026-0001');

  const configuredPass = process.env.SMTP_PASS;
  process.env.SMTP_PASS = '';
  assert.deepEqual(await delivery.sendEmail('test-recipient@example.test', 'Subject', 'Body'), {
    ok: false,
    error: 'Email is not configured (set SMTP_HOST, SMTP_USER and SMTP_PASS; SMTP_FROM is optional)',
  });
  process.env.SMTP_PASS = configuredPass;

  const parameters = ['NOC-2026-0001', 'Test title', 'Test details', 'P1 (Critical)', 'Test site',
    'Test creator', 'Test technician', '2026-12-24T08:00:00.000Z', 'Open'];
  assert.deepEqual(await delivery.sendWhatsApp('+15555550199', parameters), { ok: true });
  const whatsappRequest = requests[0];
  assert.equal(whatsappRequest.url, 'https://graph.facebook.com/v22.0/123456789/messages');
  const whatsappBody = JSON.parse(whatsappRequest.options.body);
  assert.equal(whatsappBody.to, '15555550199');
  assert.equal(whatsappBody.type, 'template');
  assert.equal(whatsappBody.template.name, 'noc_desk_ticket_update');
  assert.equal(whatsappBody.template.components[0].parameters.length, 9);
  assert.deepEqual(
    whatsappBody.template.components[0].parameters.map((parameter) => parameter.text),
    parameters
  );

  const message = delivery.buildTicketMessage({
    number: 'NOC-2026-0001', title: 'Test title', description: 'Test details', severity: 'P1',
    dataCentreName: 'Test site', createdByName: 'Test creator', assigneeNames: ['Test technician'],
    dateTime: '2026-12-24T08:00:00.000Z',
  }, 'Open');
  for (const detail of ['NOC-2026-0001', 'Test title', 'Test details', 'P1 (Critical)',
    'Test site', 'Test creator', 'Test technician', '2026-12-24T08:00:00.000Z', 'Open']) {
    assert.ok(message.includes(detail), `message includes ${detail}`);
  }
  console.log('Email and WhatsApp provider request tests passed (mocked; no external messages sent).');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => {
  global.fetch = originalFetch;
  nodemailer.createTransport = originalCreateTransport;
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
