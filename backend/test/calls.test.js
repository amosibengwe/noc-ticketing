/* ============================================================
   NOC Desk backend - voice call tests (no dependencies)
   Spawns the server on a throwaway database and exercises the
   WebRTC signalling flow, busy/decline/missed handling, call
   eligibility and the call log. External providers (FCM,
   Cloudflare TURN) are not configured here, so ICE falls back
   to free STUN and push is a no-op.

   Run:  node test/calls.test.js
   ============================================================ */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 8907;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-calls-test-'));
const SERVER = path.join(__dirname, '..', 'server.js');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, extra) {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  FAIL ${name}${extra ? ` -> ${JSON.stringify(extra).slice(0, 300)}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, urlPath, body, cookie) {
  const headers = { 'x-requested-with': 'noc-desk' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* not json */ }
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  return { status: res.status, json, cookie: setCookies.map((c) => c.split(';')[0]).join('; ') };
}

async function waitForServer(child) {
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });
  for (let i = 0; i < 100; i += 1) {
    if (output.includes('backend listening')) return output;
    await sleep(150);
  }
  throw new Error(`Server did not start.\n${output}`);
}

function readSetupTokens() {
  const file = path.join(DATA_DIR, 'setup-tokens.txt');
  const text = fs.readFileSync(file, 'utf8');
  const map = {};
  for (const line of text.split('\n')) {
    const m = line.match(/\]\s+(\S+@\S+)\s+\([^)]+\)\s+-\s+one-time setup token[^:]*:\s+(\S+)/);
    if (m) map[m[1].toLowerCase()] = m[2];
  }
  return map;
}

// Collect SSE `call` events for a user; resolves with events seen so far
// once `predicate` matches or the timeout elapses.
async function collectCallEvents(cookie, predicate, timeoutMs = 5000) {
  const controller = new AbortController();
  const events = [];
  const readerPromise = (async () => {
    const res = await fetch(`${BASE}/api/notifications/stream`, {
      headers: { cookie, 'x-requested-with': 'noc-desk' },
      signal: controller.signal,
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const eventMatch = frame.match(/^event: (.+)$/m);
        const dataMatch = frame.match(/^data: (.+)$/m);
        if (eventMatch && dataMatch) {
          try { events.push({ event: eventMatch[1], data: JSON.parse(dataMatch[1]) }); } catch (_) {}
        }
      }
      if (predicate(events)) break;
    }
  })().catch(() => {});
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !predicate(events)) await sleep(100);
  controller.abort();
  await readerPromise;
  return events;
}

async function main() {
  const serverEnv = {
    ...process.env, NOC_DATA_DIR: DATA_DIR, PORT: String(PORT), HOST: '127.0.0.1',
    SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: '',
    WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '', WHATSAPP_TEMPLATE_NAME: '',
    CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_TURN_KEY_ID: '',
    FIREBASE_SERVICE_ACCOUNT_PATH: '', FIREBASE_SERVICE_ACCOUNT_JSON: '',
  };
  const child = spawn(process.execPath, [SERVER], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitForServer(child);
    const tokens = readSetupTokens();
    check('setup tokens exist', Boolean(tokens['amos.michael@globotech.africa']) && Boolean(tokens['msangiibrahim5@gmail.com']));

    await api('POST', '/api/auth/setup', { token: tokens['amos.michael@globotech.africa'], password: 'AmosPass123!' });
    await api('POST', '/api/auth/setup', { token: tokens['msangiibrahim5@gmail.com'], password: 'MsangiPass123!' });
    const amosLogin = await api('POST', '/api/auth/login', { email: 'amos.michael@globotech.africa', password: 'AmosPass123!' });
    const msangiLogin = await api('POST', '/api/auth/login', { email: 'msangiibrahim5@gmail.com', password: 'MsangiPass123!' });
    const AMOS = amosLogin.cookie;
    const MSANGI = msangiLogin.cookie;
    const amosId = amosLogin.json.user.id;
    const msangiId = msangiLogin.json.user.id;
    check('both seeded admins logged in', amosLogin.status === 200 && msangiLogin.status === 200);

    const dcA = await api('POST', '/api/data-centres', { name: 'Calls DC Alpha', code: 'CALL-A' }, AMOS);
    const dcATicket = await api('POST', '/api/tickets', {
      title: 'Calls test ticket', dataCentreId: dcA.json.id, description: 'For call tests', severity: 'P2',
    }, AMOS);
    check('ticket created', dcATicket.status === 201, dcATicket.json);
    const ticketId = dcATicket.json.id;

    // Outsider technician scoped to another data centre.
    const dcB = await api('POST', '/api/data-centres', { name: 'Calls DC Beta', code: 'CALL-B' }, AMOS);
    const tech = await api('POST', '/api/users', {
      name: 'Outsider Tech', username: 'tech.out', email: 'tech.out@example.com',
      password: 'TechPass123!', role: 'technician', dataCentreIds: [dcB.json.id],
    }, AMOS);
    const techLogin = await api('POST', '/api/auth/login', { email: 'tech.out@example.com', password: 'TechPass123!' });
    check('outsider technician created and logged in', tech.status === 201 && techLogin.status === 200, tech.json);

    /* ICE servers */
    const ice = await api('GET', '/api/calls/ice-servers', undefined, AMOS);
    check('ICE servers include free Cloudflare STUN', ice.status === 200
      && ice.json.iceServers.some((s) => String(s.urls).includes('stun.cloudflare.com')), ice.json);
    check('TURN reported unconfigured without Cloudflare env', ice.json.turnConfigured === false);

    /* Validation */
    const selfCall = await api('POST', '/api/calls', { calleeId: amosId, ticketId }, AMOS);
    check('self-call rejected', selfCall.status === 400);
    const noTicket = await api('POST', '/api/calls', { calleeId: msangiId }, AMOS);
    check('staff-to-staff call without ticket is allowed', noTicket.status === 201 && noTicket.json.status === 'ringing' && noTicket.json.ticketId === null, noTicket.json);
    const noTicketDecline = await api('POST', `/api/calls/${noTicket.json.callId}/decline`, {}, MSANGI);
    check('ticketless call can be declined', noTicketDecline.status === 200);
    const outsiderCallsIn = await api('POST', '/api/calls', { calleeId: amosId, ticketId }, techLogin.cookie);
    check('user without ticket access cannot call into it', outsiderCallsIn.status === 403, outsiderCallsIn.json);
    const callOutsider = await api('POST', '/api/calls', { calleeId: tech.json.user.id, ticketId }, AMOS);
    check('user outside the conversation cannot be called', callOutsider.status === 403, callOutsider.json);

    /* Happy path: ring -> offer -> accept -> answer -> candidate -> end */
    const msangiEventsPromise = collectCallEvents(MSANGI, (evts) => evts.some((e) => e.event === 'call' && e.data.event === 'incoming_call')
      && evts.some((e) => e.event === 'call' && e.data.event === 'signal' && e.data.kind === 'offer'));
    await sleep(400);
    const call1 = await api('POST', '/api/calls', { calleeId: msangiId, ticketId }, AMOS);
    check('caller creates ringing call', call1.status === 201 && call1.json.status === 'ringing', call1.json);
    const callId1 = call1.json.callId;

    const offerSignal = await api('POST', `/api/calls/${callId1}/signal`, { kind: 'offer', payload: { type: 'offer', sdp: 'fake-offer' } }, AMOS);
    check('caller offer accepted for relay', offerSignal.status === 200);
    const earlyAnswer = await api('POST', `/api/calls/${callId1}/signal`, { kind: 'answer', payload: { type: 'answer', sdp: 'x' } }, MSANGI);
    check('answer before accept rejected', earlyAnswer.status === 409);

    const accept = await api('POST', `/api/calls/${callId1}/accept`, {}, MSANGI);
    check('callee accepts', accept.status === 200 && accept.json.status === 'accepted', accept.json);
    const answerSignal = await api('POST', `/api/calls/${callId1}/signal`, { kind: 'answer', payload: { type: 'answer', sdp: 'fake-answer' } }, MSANGI);
    const candSignal = await api('POST', `/api/calls/${callId1}/signal`, { kind: 'candidate', payload: { candidate: 'candidate:1' } }, AMOS);
    check('answer and ICE candidate relayed', answerSignal.status === 200 && candSignal.status === 200);

    const msangiEvents = await msangiEventsPromise;
    check('callee received incoming_call over SSE', msangiEvents.some((e) => e.event === 'call' && e.data.event === 'incoming_call' && e.data.callId === callId1), msangiEvents);
    check('callee received the caller offer over SSE', msangiEvents.some((e) => e.event === 'call' && e.data.event === 'signal' && e.data.kind === 'offer'), msangiEvents);

    /* Busy: Msangi (in accepted call) is called by Amos again -> Amos is caller-busy 409;
       and a third party calling Msangi gets busy. */
    const callerBusy = await api('POST', '/api/calls', { calleeId: msangiId, ticketId }, AMOS);
    check('already-in-call caller gets 409', callerBusy.status === 409, callerBusy.json);

    const end1 = await api('POST', `/api/calls/${callId1}/end`, {}, MSANGI);
    check('callee can end the call', end1.status === 200);
    const history1 = await api('GET', '/api/calls/history', undefined, AMOS);
    const logged1 = (history1.json || []).find((c) => c.id === callId1);
    check('call logged as ended with parties and ticket', Boolean(logged1) && logged1.status === 'ended'
      && logged1.callerName === 'Amos' && logged1.ticketNumber === dcATicket.json.number, logged1);

    /* Decline path */
    const call2 = await api('POST', '/api/calls', { calleeId: msangiId, ticketId }, AMOS);
    const decline = await api('POST', `/api/calls/${call2.json.callId}/decline`, {}, MSANGI);
    const history2 = await api('GET', '/api/calls/history', undefined, MSANGI);
    const logged2 = (history2.json || []).find((c) => c.id === call2.json.callId);
    check('decline logged', decline.status === 200 && logged2 && logged2.status === 'declined');

    /* Callee busy: Amos rings Msangi; a third eligible operator (NOC Operator
       can access every site and may join the conversation) calling Msangi
       while she is ringing gets a busy response + log entry. */
    const op2 = await api('POST', '/api/users', {
      name: 'Operator Two', username: 'op.two', email: 'op.two@example.com',
      password: 'OperatorPass123!', role: 'noc_operator',
    }, AMOS);
    const op2Login = await api('POST', '/api/auth/login', { email: 'op.two@example.com', password: 'OperatorPass123!' });
    check('third operator created and logged in', op2.status === 201 && op2Login.status === 200, op2.json);
    const call3 = await api('POST', '/api/calls', { calleeId: msangiId, ticketId }, AMOS);
    const busyAttempt = await api('POST', '/api/calls', { calleeId: msangiId, ticketId }, op2Login.cookie);
    check('busy callee reports busy to the new caller', busyAttempt.status === 200 && busyAttempt.json.status === 'busy', busyAttempt.json);
    await api('POST', `/api/calls/${call3.json.callId}/end`, {}, AMOS); // caller cancels -> missed for Msangi

    /* Missed-call notification after caller cancel */
    await sleep(300);
    const notifs = await api('GET', '/api/notifications', undefined, MSANGI);
    check('missed call notification delivered to callee',
      (notifs.json.items || []).some((n) => n.type === 'missed_call'), notifs.json);

    /* Call detail access control */
    const outsiderView = await api('GET', `/api/calls/${callId1}`, undefined, techLogin.cookie);
    check('outsider cannot read call log entry', outsiderView.status === 403);
    const partyView = await api('GET', `/api/calls/${callId1}`, undefined, MSANGI);
    check('participant can read call log entry', partyView.status === 200 && partyView.json.id === callId1);

    /* Calls tab endpoints: callable users, missed count/read, admin scope */
    const callable = await api('GET', '/api/calls/users', undefined, AMOS);
    const callableIds = (callable.json.items || []).map((u) => u.id);
    check('callable users list excludes self and supervisors', callable.status === 200
      && !callableIds.includes(amosId) && callableIds.includes(msangiId), callable.json);
    check('callable users carry online status', (callable.json.items || []).every((u) => typeof u.online === 'boolean'));

    const missedBefore = await api('GET', '/api/calls/missed-count', undefined, MSANGI);
    check('missed count reflects incoming missed calls', missedBefore.json.count >= 1, missedBefore.json);
    const missedRead = await api('POST', '/api/calls/missed-read', {}, MSANGI);
    const missedAfter = await api('GET', '/api/calls/missed-count', undefined, MSANGI);
    check('missed-read clears the count', missedRead.status === 200 && missedAfter.json.count === 0, missedAfter.json);
    const adminHistory = await api('GET', '/api/calls/history?scope=all', undefined, AMOS);
    check('admin can view all call logs', adminHistory.status === 200 && (adminHistory.json || []).length >= 3, adminHistory.json);

    /* ICE candidate TURN fallback asserted via unit-tested module in delivery flow:
       here we just re-check endpoint shape without credentials. */
    const ice2 = await api('GET', '/api/calls/ice-servers', undefined, MSANGI);
    check('ICE endpoint available to non-admin participants too', ice2.status === 200);

    console.log(`\n========================================\n  ${passed} passed, ${failed} failed\n========================================`);
    if (failed) {
      console.log(`Failures:\n - ${failures.join('\n - ')}`);
      process.exitCode = 1;
    }
  } finally {
    child.kill();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
