/* ============================================================
   NOC Desk backend - end-to-end API tests (no dependencies)
   Spawns the server on a throwaway database, then exercises
   authentication, RBAC, data-centre scoping, alarms, tickets,
   availability, notifications, audit and persistence.

   Run:  node test/api.test.js
   ============================================================ */

'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'noc-test-'));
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function main() {
  const serverEnv = {
    ...process.env, NOC_DATA_DIR: DATA_DIR, PORT: String(PORT), HOST: '127.0.0.1',
    SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: '', WHATSAPP_ACCESS_TOKEN: '',
    WHATSAPP_PHONE_NUMBER_ID: '', WHATSAPP_TEMPLATE_NAME: '',
    NOC_SERVER_URL: 'https://noc.example.test',
  };
  let child = spawn(process.execPath, [SERVER], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(child);

    console.log('\n[1] Health & initial administrators');
    const health = await api('GET', '/api/health');
    check('health endpoint responds', health.status === 200 && health.json.ok === true);
    const appResponse = await fetch(BASE + '/');
    check('mobile API origin is allowed by the app content security policy',
      appResponse.headers.get('content-security-policy').includes("connect-src 'self' https://noc.example.test"));
    const mobileConfigResponse = await fetch(BASE + '/mobile-config.js');
    check('mobile API configuration is served as a frontend asset', mobileConfigResponse.status === 200);
    const nativePreflight = await fetch(`${BASE}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://localhost',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-requested-with',
      },
    });
    check('native app CORS preflight allows the packaged HTTPS origin',
      nativePreflight.status === 204 && nativePreflight.headers.get('access-control-allow-origin') === 'https://localhost'
      && nativePreflight.headers.get('access-control-allow-credentials') === 'true');
    const blockedPreflight = await fetch(`${BASE}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://untrusted.example',
        'access-control-request-method': 'POST',
      },
    });
    check('native app CORS rejects unlisted origins',
      !blockedPreflight.headers.get('access-control-allow-origin'));

    let failedLoginCount = 0;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if ((await api('POST', '/api/auth/login', {
        email: 'rate-limit@test.local', password: 'not-the-password',
      })).status === 401) failedLoginCount += 1;
    }
    check('login allows ten attempts before applying the rate limit', failedLoginCount === 10);
    const stopped = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await stopped;
    child = spawn(process.execPath, [SERVER], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForServer(child);
    const limitedAfterRestart = await api('POST', '/api/auth/login', {
      email: 'rate-limit@test.local', password: 'not-the-password',
    });
    check('login rate limits persist across backend restarts', limitedAfterRestart.status === 429);

    const tokens = readSetupTokens();
    check('setup tokens exist for Amos', Boolean(tokens['amos.michael@globotech.africa']));
    check('setup tokens exist for Msangi', Boolean(tokens['msangiibrahim5@gmail.com']));

    const amosSetup = await api('GET', `/api/auth/setup/${encodeURIComponent(tokens['amos.michael@globotech.africa'])}`);
    check('Amos setup token is valid', amosSetup.status === 200 && amosSetup.json.valid === true);
    const badSetup = await api('GET', '/api/auth/setup/not-a-real-token');
    check('invalid setup token is rejected', badSetup.json.valid === false);
    const weakPw = await api('POST', '/api/auth/setup', { token: tokens['amos.michael@globotech.africa'], password: 'short' });
    check('weak password is rejected during setup', weakPw.status === 400);

    const setPw = async (email, password) => {
      const r = await api('POST', '/api/auth/setup', { token: tokens[email], password });
      return r;
    };

    check('Amos sets his password', (await setPw('amos.michael@globotech.africa', 'AmosPass123!')).status === 200);
    check('Msangi sets her password', (await setPw('msangiibrahim5@gmail.com', 'MsangiPass123!')).status === 200);
    check('setup token cannot be reused',
      (await api('POST', '/api/auth/setup', { token: tokens['amos.michael@globotech.africa'], password: 'Another123!' })).status === 400);

    const amosLogin = await api('POST', '/api/auth/login', { email: 'amos.michael@globotech.africa', password: 'AmosPass123!' });
    check('Amos can log in', amosLogin.status === 200 && amosLogin.json.user.name === 'Amos');
    check('Amos is Super Administrator', amosLogin.json.user.role === 'super_admin');
    const nativeLogin = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'noc-desk',
        origin: 'https://localhost',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ email: 'amos.michael@globotech.africa', password: 'AmosPass123!', rememberMe: true }),
    });
    const nativeSetCookie = nativeLogin.headers.get('set-cookie') || '';
    check('native cross-origin session cookie is Secure and SameSite=None',
      nativeLogin.status === 200 && /SameSite=None/i.test(nativeSetCookie) && /;\s*Secure/i.test(nativeSetCookie));
    check('native app sessions remain valid for ten years',
      /Max-Age=315360000/i.test(nativeSetCookie));
    const ignoredRememberMe = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'noc-desk',
        origin: 'https://untrusted.example',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ email: 'amos.michael@globotech.africa', password: 'AmosPass123!', rememberMe: true }),
    });
    check('persistent sessions are not enabled for non-native origins',
      ignoredRememberMe.status === 200 && !/Max-Age=315360000/i.test(ignoredRememberMe.headers.get('set-cookie') || ''));
    const amos = amosLogin.cookie;

    const msangiLogin = await api('POST', '/api/auth/login', { email: 'msangiibrahim5@gmail.com', password: 'MsangiPass123!' });
    check('Msangi can log in as Super Administrator', msangiLogin.status === 200 && msangiLogin.json.user.role === 'super_admin');
    const msangi = msangiLogin.cookie;

    console.log('\n[1b] Authenticated Android release updates');
    const unauthenticatedRelease = await api('GET', '/api/app/android/latest');
    check('Android update metadata requires sign-in', unauthenticatedRelease.status === 401);
    const noRelease = await api('GET', '/api/app/android/latest', undefined, amos);
    check('no release is reported before publishing', noRelease.status === 200 && noRelease.json.available === false);
    const releaseForm = new FormData();
    releaseForm.append('versionCode', '2');
    releaseForm.append('versionName', '1.0.2');
    releaseForm.append('apk', new Blob([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01])]), 'test.apk');
    const releaseResponse = await fetch(`${BASE}/api/admin/android-release`, {
      method: 'POST',
      headers: { cookie: amos, 'x-requested-with': 'noc-desk' },
      body: releaseForm,
    });
    const releaseData = await releaseResponse.json();
    check('administrator can publish a higher Android version',
      releaseResponse.status === 201 && releaseData.versionCode === 2 && /^[a-f0-9]{64}$/.test(releaseData.sha256));
    const publishedRelease = await api('GET', '/api/app/android/latest', undefined, amos);
    check('signed-in users can read the latest Android version metadata',
      publishedRelease.status === 200 && publishedRelease.json.versionCode === 2);
    const releaseDownload = await fetch(`${BASE}/api/app/android/download`, { headers: { cookie: amos } });
    const downloadedApk = Buffer.from(await releaseDownload.arrayBuffer());
    check('signed-in users can download the published APK',
      releaseDownload.status === 200 && downloadedApk.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01])));
    const duplicateRelease = new FormData();
    duplicateRelease.append('versionCode', '2');
    duplicateRelease.append('versionName', '1.0.2');
    duplicateRelease.append('apk', new Blob([Buffer.from([0x50, 0x4b, 0x03, 0x04])]), 'duplicate.apk');
    const duplicateResponse = await fetch(`${BASE}/api/admin/android-release`, {
      method: 'POST',
      headers: { cookie: amos, 'x-requested-with': 'noc-desk' },
      body: duplicateRelease,
    });
    check('Android releases reject duplicate or decreasing version codes', duplicateResponse.status === 409);
    const newerRelease = new FormData();
    newerRelease.append('versionCode', '3');
    newerRelease.append('versionName', '1.0.3');
    newerRelease.append('apk', new Blob([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x02])]), 'newer.apk');
    const newerResponse = await fetch(`${BASE}/api/admin/android-release`, {
      method: 'POST',
      headers: { cookie: amos, 'x-requested-with': 'noc-desk' },
      body: newerRelease,
    });
    const latestAndroidRelease = await api('GET', '/api/app/android/latest', undefined, amos);
    check('publishing a newer release atomically advances the authenticated update metadata',
      newerResponse.status === 201 && latestAndroidRelease.json.versionCode === 3);

    check('wrong password is rejected',
      (await api('POST', '/api/auth/login', { email: 'amos.michael@globotech.africa', password: 'nope' })).status === 401);

    console.log('\n[2] Data centres');
    const dcAlpha = await api('POST', '/api/data-centres', { name: 'Test DC Alpha', code: 'TEST-A', location: 'Dar es Salaam', aivaSiteId: 'site-alpha' }, amos);
    check('Amos creates data centre Alpha', dcAlpha.status === 201);
    const dcBeta = await api('POST', '/api/data-centres', { name: 'Test DC Beta', code: 'TEST-B', aivaSiteId: 'site-beta' }, amos);
    check('Amos creates data centre Beta', dcBeta.status === 201);
    const alphaId = dcAlpha.json.id;
    const betaId = dcBeta.json.id;
    check('duplicate data centre name rejected',
      (await api('POST', '/api/data-centres', { name: 'Test DC Alpha' }, amos)).status === 409);

    console.log('\n[3] User management (NOC Engineer + Technicians)');
    const engCreate = await api('POST', '/api/users', {
      name: 'Eve Engineer', username: 'eve.engineer', email: 'eve@test.local', role: 'noc_operator',
    }, amos);
    check('Amos creates a NOC Engineer without a data centre',
      engCreate.status === 201 && Boolean(engCreate.json.setupToken) && engCreate.json.user.dataCentreIds.length === 0);
    await api('POST', '/api/auth/setup', { token: engCreate.json.setupToken, password: 'Engineer123!' });
    const engLogin = await api('POST', '/api/auth/login', { email: 'eve@test.local', password: 'Engineer123!' });
    check('NOC Engineer can log in', engLogin.status === 200 && engLogin.json.user.role === 'noc_operator');
    const eng = engLogin.cookie;
    const restrictedRelease = new FormData();
    restrictedRelease.append('versionCode', '4');
    restrictedRelease.append('versionName', '1.0.4');
    restrictedRelease.append('apk', new Blob([Buffer.from([0x50, 0x4b, 0x03, 0x04])]), 'restricted.apk');
    const restrictedReleaseResponse = await fetch(`${BASE}/api/admin/android-release`, {
      method: 'POST',
      headers: { cookie: eng, 'x-requested-with': 'noc-desk' },
      body: restrictedRelease,
    });
    check('only administrators can publish Android releases', restrictedReleaseResponse.status === 403);

    check('duplicate username is rejected',
      (await api('POST', '/api/users', { name: 'Other', username: 'eve.engineer', email: 'other@test.local', role: 'noc_operator' }, amos)).status === 409);

    const supervisorCreate = await api('POST', '/api/users', {
      name: 'Sam Supervisor', email: 'sam.supervisor@test.local', whatsapp: '+15555550123', role: 'supervisor',
    }, amos);
    check('admin creates a contact-only supervisor without a login or setup link',
      supervisorCreate.status === 201 && !supervisorCreate.json.setupToken
      && !supervisorCreate.json.user.active && !supervisorCreate.json.user.mustSetup
      && supervisorCreate.json.user.accountStatus === 'Disabled');
    check('supervisor requires at least one notification contact',
      (await api('POST', '/api/users', { name: 'No Contact', role: 'supervisor' }, amos)).status === 400);
    check('only administrators can add supervisors',
      (await api('POST', '/api/users', {
        name: 'Unauthorized Supervisor', email: 'blocked@test.local', role: 'supervisor',
      }, eng)).status === 403);
    const supervisorId = supervisorCreate.json.user.id;
    check('supervisor cannot log in', (await api('POST', '/api/auth/login', {
      email: 'sam.supervisor@test.local', password: 'anything',
    })).status === 401);
    check('supervisor contacts can be edited by an admin',
      (await api('PATCH', `/api/users/${supervisorId}`, { whatsapp: '+15555550124' }, amos)).status === 200);
    check('supervisor cannot be activated or given a password',
      (await api('PATCH', `/api/users/${supervisorId}`, { active: true }, amos)).status === 400
      && (await api('POST', `/api/users/${supervisorId}/reset-access`, {}, amos)).status === 400);
    check('supervisor contacts are available for ticket selection',
      (await api('GET', '/api/supervisors', undefined, eng)).json.items.some((item) => item.id === supervisorId));

    const tech1Create = await api('POST', '/api/users', {
      name: 'Tom Technician', username: 'tom.tech', email: 'tom@test.local', role: 'technician',
      dataCentreIds: [alphaId], availability: 'ONSITE',
    }, amos);
    check('Amos creates Technician 1 (Alpha)', tech1Create.status === 201);
    check('new technician starts OFF SHIFT even when ON SHIFT is requested',
      tech1Create.json.user.availability === 'OFFSITE');
    await api('POST', '/api/auth/setup', { token: tech1Create.json.setupToken, password: 'TechPass123!' });
    const tech1Login = await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechPass123!' });
    check('Technician 1 can log in', tech1Login.status === 200);
    const tech1 = tech1Login.cookie;
    const tech1Id = tech1Login.json.user.id;

    const tech2Create = await api('POST', '/api/users', { name: 'Tina Technician', username: 'tina.tech', email: 'tina@test.local', role: 'technician', dataCentreIds: [betaId] }, amos);
    await api('POST', '/api/auth/setup', { token: tech2Create.json.setupToken, password: 'TechPass456!' });
    const tech2Login = await api('POST', '/api/auth/login', { email: 'tina@test.local', password: 'TechPass456!' });
    const tech2 = tech2Login.cookie;
    const tech2Id = tech2Login.json.user.id;
    check('Technician 2 can log in (Beta)', tech2Login.status === 200);

    const tech3Create = await api('POST', '/api/users', {
      name: 'Oli Offline Technician', username: 'oli.offline', email: 'oli@test.local',
      role: 'technician', dataCentreIds: [alphaId],
    }, amos);
    await api('POST', '/api/auth/setup', { token: tech3Create.json.setupToken, password: 'TechPass789!' });
    const tech3Login = await api('POST', '/api/auth/login', { email: 'oli@test.local', password: 'TechPass789!' });
    const tech3 = tech3Login.cookie;
    const tech3Id = tech3Login.json.user.id;
    check('offline technician can sign in and receive persisted assignments', tech3Login.status === 200);

    check('technician without a data centre is rejected',
      (await api('POST', '/api/users', { name: 'No DC', username: 'no.dc', email: 'nodc@test.local', role: 'technician' }, amos)).status === 400);
    check('technician with an unknown data centre is rejected',
      (await api('POST', '/api/users', { name: 'Bad DC', username: 'bad.dc', email: 'baddc@test.local', role: 'technician', dataCentreIds: ['dc_missing'] }, amos)).status === 400);

    const toTechNoDc = await api('PATCH', `/api/users/${engCreate.json.user.id}`, { role: 'technician' }, amos);
    check('NOC Engineer to Technician requires a data centre', toTechNoDc.status === 400);
    const toTech = await api('PATCH', `/api/users/${engCreate.json.user.id}`, { role: 'technician', dataCentreIds: [alphaId] }, amos);
    check('NOC Engineer to Technician with a data centre succeeds',
      toTech.status === 200 && toTech.json.dataCentreIds[0] === alphaId);
    const backToEng = await api('PATCH', `/api/users/${engCreate.json.user.id}`, { role: 'noc_operator' }, amos);
    check('Technician to NOC Engineer clears the data centre',
      backToEng.status === 200 && backToEng.json.dataCentreIds.length === 0);

    const pwUser = await api('POST', '/api/users', {
      name: 'Pat Password', username: 'pat.pw', email: 'pat@test.local', role: 'noc_operator', password: 'PatPass123!',
    }, amos);
    check('admin can set an initial password (no setup link)',
      pwUser.status === 201 && !pwUser.json.setupToken && !pwUser.json.user.passwordHash);
    check('user created with an initial password can log in',
      (await api('POST', '/api/auth/login', { email: 'pat@test.local', password: 'PatPass123!' })).status === 200);

    console.log('\n[4] RBAC enforcement (backend, not just buttons)');
    check('technician cannot list users', (await api('GET', '/api/users', undefined, tech1)).status === 403);
    check('technician cannot read audit log', (await api('GET', '/api/audit', undefined, tech1)).status === 403);
    check('push device registration rejects short tokens',
      (await api('POST', '/api/push/devices', { token: 'short', platform: 'android' }, tech1)).status === 400);
    const pushToken = 'test-fcm-registration-token-' + 'x'.repeat(32);
    check('authenticated technician can register an Android push device',
      (await api('POST', '/api/push/devices', { token: pushToken, platform: 'android' }, tech1)).status === 204);
    check('push registration token is not transferable by another account',
      (await api('DELETE', '/api/push/devices', { token: pushToken }, tech3)).json.ok === true
      && (await api('DELETE', '/api/push/devices', { token: pushToken }, tech1)).json.ok === true);
    check('technician cannot create official tickets',
      (await api('POST', '/api/tickets', { title: 'X', dataCentreId: alphaId, description: 'x' }, tech1)).status === 403);
    check('technician cannot create users', (await api('POST', '/api/users', { name: 'X', email: 'x@x.local', role: 'admin' }, tech1)).status === 403);
    check('engineer cannot create users', (await api('POST', '/api/users', { name: 'X', email: 'x2@x.local', role: 'technician', dataCentreIds: [alphaId] }, eng)).status === 403);
    check('engineer cannot read audit log', (await api('GET', '/api/audit', undefined, eng)).status === 403);
    check('engineer cannot change AIVA settings', (await api('PUT', '/api/aiva/settings', { token: 'x' }, eng)).status === 403);
    check('engineer cannot create data centres', (await api('POST', '/api/data-centres', { name: 'X DC' }, eng)).status === 403);
    check('anonymous requests are rejected', (await api('GET', '/api/tickets')).status === 401);
    check('state-changing request without CSRF header is rejected',
      (await fetch(`${BASE}/api/auth/logout`, { method: 'POST' })).status === 403);

    console.log('\n[5] Data-centre scoping');
    const engDcs = await api('GET', '/api/data-centres', undefined, eng);
    check('NOC Engineer can access all data centres',
      engDcs.status === 200 && engDcs.json.length >= 2
      && engDcs.json.some((d) => d.id === alphaId) && engDcs.json.some((d) => d.id === betaId));
    const techDcs = await api('GET', '/api/data-centres', undefined, tech1);
    check('technician only sees their data centre',
      techDcs.json.length === 1 && techDcs.json[0].id === alphaId);
    check('NOC Engineer can list technicians of another DC',
      (await api('GET', `/api/users/technicians?dataCentreId=${betaId}`, undefined, eng)).status === 200);

    console.log('\n[6] Technician shift');
    const shiftOn = await api('POST', '/api/users/me/shift', { shift: 'ONSITE' }, tech1);
    check('technician goes ON SHIFT from their own account',
      shiftOn.status === 200 && shiftOn.json.availability === 'ONSITE');
    const techList = await api('GET', `/api/users/technicians?dataCentreId=${alphaId}`, undefined, eng);
    check('NOC Engineer sees the technician Active / ON SHIFT',
      techList.status === 200 && techList.json.length === 2
      && techList.json[0].name === 'Tom Technician'
      && techList.json[0].availability === 'ONSITE'
      && techList.json[0].accountStatus === 'Active'
      && techList.json[0].eligible === true
      && typeof techList.json[0].activeTickets === 'number'
      && techList.json[1].id === tech3Id
      && techList.json[1].availability === 'OFFSITE');
    check('technician can list technicians only in their assigned data centre',
      (await api('GET', `/api/users/technicians?dataCentreId=${alphaId}`, undefined, tech1)).status === 200
      && (await api('GET', `/api/users/technicians?dataCentreId=${betaId}`, undefined, tech1)).status === 403);
    check('a technician cannot toggle someone else\'s shift',
      (await api('PATCH', `/api/users/${tech1Id}`, { availability: 'ONSITE' }, tech1)).status === 403);
    check('admins cannot set shift availability for a user',
      (await api('PATCH', `/api/users/${tech1Id}`, { availability: 'ONSITE' }, amos)).status === 400);

    console.log('\n[7] Ticket creation and access');
    const ticket1 = await api('POST', '/api/tickets', {
      title: 'UPS on bypass', system: 'UPS-04', dataCentreId: alphaId,
      severity: 'P1', description: 'UPS-04 running on bypass, loss of redundancy', assigneeIds: [tech1Id],
      emailRecipients: ['ops@example.test'], whatsappNumber: '+15555550125',
      supervisorId, requestId: 'ticket-create-test-0001',
    }, eng);
    check('engineer creates a ticket in their DC', ticket1.status === 201);
    check('ticket has a unique number', /^NOC-\d{4}-\d{4}$/.test(ticket1.json.number));
    const ticket1Id = ticket1.json.id;
    check('ticket is assigned to the technician', ticket1.json.assigneeName === 'Tom Technician');
    check('ticket saves supervisor and direct delivery recipients',
      ticket1.json.supervisorId === supervisorId && ticket1.json.emailRecipients.length === 2
      && ticket1.json.whatsappNumbers.includes('+15555550124'));
    const technicianReassign = await api('PATCH', `/api/tickets/${ticket1Id}`, {
      assigneeIds: [tech1Id, tech3Id],
    }, tech1);
    check('assigned technician can also assign an OFFSITE technician',
      technicianReassign.status === 200
      && technicianReassign.json.assignees.some((assignee) => assignee.id === tech3Id));
    const offlineAssignments = await api('GET', '/api/notifications', undefined, tech3);
    check('OFFSITE technician receives the assignment in their persistent inbox',
      offlineAssignments.status === 200
      && offlineAssignments.json.items.some((item) => item.type === 'assignment' && item.ticketId === ticket1Id && !item.readAt));
    const assignmentReminder = await api('POST', '/api/users/me/shift', { shift: 'ONSITE' }, tech3);
    const offlineAssignmentsAfterShift = await api('GET', '/api/notifications', undefined, tech3);
    check('switching ONSITE republishes unopened assignment without creating a duplicate notification',
      assignmentReminder.status === 200 && assignmentReminder.json.assignmentReminders === 1
      && offlineAssignmentsAfterShift.json.items.filter((item) => item.type === 'assignment' && item.ticketId === ticket1Id).length === 1);
    check('unconfigured email and WhatsApp failures do not block ticket creation',
      ticket1.json.externalDeliveries?.emails.length === 2
      && ticket1.json.externalDeliveries.emails.every((item) => !item.ok)
      && ticket1.json.externalDeliveries.whatsapp.length === 2
      && ticket1.json.externalDeliveries.whatsapp.every((item) => !item.ok));
    const deliveryCountBeforeDuplicate = (await api('GET', `/api/tickets/${ticket1.json.id}/deliveries`, undefined, eng)).json.length;
    const duplicateTicket = await api('POST', '/api/tickets', {
      title: 'UPS on bypass', system: 'UPS-04', dataCentreId: alphaId,
      severity: 'P1', description: 'UPS-04 running on bypass, loss of redundancy', assigneeIds: [tech1Id],
      emailRecipients: ['ops@example.test'], whatsappNumber: '+15555550125',
      supervisorId, requestId: 'ticket-create-test-0001',
    }, eng);
    check('repeated Create Ticket request returns the existing ticket without duplication',
      duplicateTicket.status === 200 && duplicateTicket.json.id === ticket1.json.id && duplicateTicket.json.idempotentReplay);
    check('repeated Create Ticket request does not create duplicate outbound messages',
      (await api('GET', `/api/tickets/${ticket1.json.id}/deliveries`, undefined, eng)).json.length === deliveryCountBeforeDuplicate);
    const resend = await api('POST', `/api/tickets/${ticket1.json.id}/resend-outbound`, {}, eng);
    check('failed external messages can be retried without blocking or duplicating the ticket',
      resend.status === 200 && resend.json.emails.length === 2 && resend.json.whatsapp.length === 2);

    const engTickets = await api('GET', '/api/tickets', undefined, eng);
    check('engineer sees tickets of their DC', engTickets.json.length === 1);
    const tech1Tickets = await api('GET', '/api/tickets', undefined, tech1);
    check('technician sees their assigned ticket', tech1Tickets.json.length === 1 && tech1Tickets.json[0].id === ticket1Id);
    const tech2Tickets = await api('GET', '/api/tickets', undefined, tech2);
    check('other technician does not see it', tech2Tickets.json.length === 0);
    check('other technician cannot open it directly', (await api('GET', `/api/tickets/${ticket1Id}`, undefined, tech2)).status === 403);

    console.log('\n[8] Technician ticket workflow and conversation notifications');
    check('creator cannot set Pending close directly without a technician request',
      (await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Pending close' }, eng)).status === 409);
    const closeRequest = await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Pending close' }, tech1);
    check('technician requests Pending close from the ticket page without a hidden resolution field',
      closeRequest.status === 200 && closeRequest.json.status === 'Open' && closeRequest.json.closeRequestPending && !closeRequest.json.resolvedAt);
    check('technician cannot close before creator review',
      (await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Closed' }, tech1)).status === 409);
    check('creator cannot skip the technician Pending close request',
      (await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Closed' }, eng)).status === 409);
    const creatorNotifications = await api('GET', '/api/notifications', undefined, eng);
    const firstReview = creatorNotifications.json.items.find((n) => n.ticketId === ticket1Id && n.type === 'ticket_review');
    check('creator receives a closure-review notification', Boolean(firstReview && !firstReview.readAt));
    const readAll = await api('POST', '/api/notifications/read', { all: true }, eng);
    const afterReadAll = await api('GET', `/api/tickets/${ticket1Id}`, undefined, eng);
    check('marking all notifications read does not promote a closure review without viewing the ticket',
      readAll.status === 200 && afterReadAll.json.status === 'Open' && afterReadAll.json.closeRequestPending);
    const reviewOpened = await api('POST', '/api/notifications/read', { ids: [firstReview.id] }, eng);
    const reviewViewed = await api('POST', '/api/notifications/read-conversation', { ticketId: ticket1Id }, eng);
    const promoted = await api('GET', `/api/tickets/${ticket1Id}`, undefined, eng);
    check('opening the review notification and viewing the ticket promotes the request to Pending close',
      reviewOpened.status === 200 && reviewViewed.status === 200 && reviewViewed.json.closureReviewPromoted === true
      && promoted.json.status === 'Pending close' && !promoted.json.closeRequestPending);
    check('a different administrator cannot approve the creator\'s closure review',
      (await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Closed' }, amos)).status === 403);
    check('technician can reopen a reviewed Pending close ticket',
      (await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Open' }, tech1)).json.status === 'Open');

    const note = await api('POST', `/api/tickets/${ticket1Id}/notes`, { text: 'Checked battery strings, all healthy' }, tech1);
    const creatorAfterTechMessage = await api('GET', '/api/notifications', undefined, eng);
    check('technician message notifies the other conversation participant',
      note.status === 200 && creatorAfterTechMessage.json.items.some((n) => n.ticketId === ticket1Id && n.type === 'reply' && !n.readAt));
    const techStream = await fetch(`${BASE}/api/notifications/stream`, { headers: { cookie: tech1 } });
    const techStreamReader = techStream.body.getReader();
    const streamDecoder = new TextDecoder();
    const connectedFrame = streamDecoder.decode((await techStreamReader.read()).value || new Uint8Array());
    const creatorMessage = await api('POST', `/api/tickets/${ticket1Id}/notes`, { text: 'Thanks, verified the UPS is stable.' }, eng);
    const liveFrame = await Promise.race([
      techStreamReader.read(), sleep(2000).then(() => null),
    ]);
    const liveText = liveFrame?.value ? streamDecoder.decode(liveFrame.value) : '';
    await techStreamReader.cancel();
    const techAfterCreatorMessage = await api('GET', '/api/notifications', undefined, tech1);
    const creatorAfterOwnMessage = await api('GET', '/api/notifications', undefined, eng);
    const creatorMessageActivity = creatorMessage.json.activity.filter((a) => a.type === 'note').at(-1);
    check('SSE stream connects for the technician', connectedFrame.includes('event: connected'));
    check('creator message pushes a real-time notification to the other user',
      liveText.includes('event: notification') && liveText.includes('"type":"reply"') && liveText.includes(String(ticket1Id)));
    check('creator reply notifies the technician',
      creatorMessage.status === 200 && techAfterCreatorMessage.json.items.some((n) => n.ticketId === ticket1Id && n.type === 'reply' && !n.readAt));
    check('message sender is excluded from their own notification',
      creatorMessageActivity && !creatorAfterOwnMessage.json.items.some((n) => n.activityId === creatorMessageActivity.id));
    const creatorOpenedConversation = await api('POST', '/api/notifications/read-conversation', { ticketId: ticket1Id }, eng);
    const techOpenedConversation = await api('POST', '/api/notifications/read-conversation', { ticketId: ticket1Id }, tech1);
    const creatorConversationNotifs = await api('GET', '/api/notifications', undefined, eng);
    check('viewing a conversation marks every ticket notification Opened for that user',
      creatorOpenedConversation.status === 200 && techOpenedConversation.status === 200
      && creatorConversationNotifs.json.items.filter((n) => n.ticketId === ticket1Id).every((n) => Boolean(n.readAt)));

    const reminder = await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Pending reminder' }, eng);
    check('Pending reminder stores a reminder time',
      reminder.json.status === 'Pending reminder' && Boolean(reminder.json.pendingUntil));
    const statusDeliveries = await api('GET', `/api/tickets/${ticket1Id}/deliveries`, undefined, eng);
    const reminderEventKey = reminder.json.externalDeliveries?.eventKey;
    check('status changes send and log messages for the selected supervisor and other recipients',
      statusDeliveries.status === 200 && statusDeliveries.json.filter((item) => item.eventKey === reminderEventKey).length === 4);
    const reminderEdit = await api('PATCH', `/api/tickets/${ticket1Id}`, { pendingUntil: '2030-01-01T10:00:00.000Z' }, eng);
    check('the reminder time can be updated on its own', reminderEdit.json.pendingUntil === '2030-01-01T10:00:00.000Z');
    check('creator cannot skip the technician request by moving Pending reminder to Pending close',
      (await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Pending close' }, eng)).status === 409);
    check('technician can return Pending reminder to Open unchanged',
      (await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Open' }, tech1)).json.status === 'Open');

    const finalRequest = await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Pending close' }, tech1);
    const finalReviewList = await api('GET', '/api/notifications', undefined, eng);
    const finalReview = finalReviewList.json.items.find((n) => n.ticketId === ticket1Id && n.type === 'ticket_review' && !n.readAt);
    const finalReviewOpened = await api('POST', '/api/notifications/read', { ids: [finalReview.id] }, eng);
    const finalReviewViewed = await api('POST', '/api/notifications/read-conversation', { ticketId: ticket1Id }, eng);
    const finalPendingClose = await api('GET', `/api/tickets/${ticket1Id}`, undefined, eng);
    check('creator review opens a second closure request after Pending reminder',
      finalRequest.json.closeRequestPending && finalReviewOpened.status === 200
      && finalReviewViewed.json.closureReviewPromoted === true && finalPendingClose.json.status === 'Pending close');
    const engClose = await api('PATCH', `/api/tickets/${ticket1Id}`, { status: 'Closed' }, eng);
    const closedNotice = await api('GET', '/api/notifications', undefined, tech1);
    check('ticket creator closes after review and notifies the assigned technician',
      engClose.json.status === 'Closed' && closedNotice.json.items.some((n) => n.ticketId === ticket1Id && n.type === 'ticket_closed' && !n.readAt));

    // Existing/migrated tickets can lack tickets.created_by; the actor on their
    // creation/assignment activity is still the reviewer. Also cover a pair where
    // a different administrator assigns the technician, and a second technician.
    await api('POST', '/api/users/me/shift', { shift: 'ONSITE' }, tech2);
    const legacyOwnerTicket = await api('POST', '/api/tickets', {
      title: 'Migrated ticket with activity-only owner', system: 'GEN-02', dataCentreId: betaId,
      severity: 'P2', description: 'Existing row without created_by', assigneeIds: [tech2Id],
    }, msangi);
    const legacyTicketId = legacyOwnerTicket.json.id;
    const testDb = new DatabaseSync(path.join(DATA_DIR, 'noc-desk.db'));
    testDb.prepare('UPDATE tickets SET created_by = NULL WHERE id = ?').run(legacyTicketId);
    testDb.close();
    const legacyRequest = await api('PATCH', `/api/tickets/${legacyTicketId}`, { status: 'Pending close' }, tech2);
    const legacyReviewList = await api('GET', '/api/notifications', undefined, msangi);
    const legacyReview = legacyReviewList.json.items.find((n) => n.ticketId === legacyTicketId && n.type === 'ticket_review' && !n.readAt);
    check('ticket with null created_by resolves its creator from activity and notifies the creator',
      legacyRequest.json.closeRequestPending && Boolean(legacyReview));
    const legacyDetail = await api('GET', `/api/tickets/${legacyTicketId}`, undefined, msangi);
    check('ticket detail exposes the resolved creator for UI ownership',
      legacyDetail.json.createdBy === msangiLogin.json.user.id && legacyDetail.json.createdByName === 'Msangi');
    await api('POST', '/api/notifications/read', { ids: [legacyReview.id] }, msangi);
    const legacyViewed = await api('POST', '/api/notifications/read-conversation', { ticketId: legacyTicketId }, msangi);
    const legacyPending = await api('GET', `/api/tickets/${legacyTicketId}`, undefined, msangi);
    check('creator reviewing the migrated ticket promotes it to Pending close',
      legacyViewed.json.closureReviewPromoted === true && legacyPending.json.status === 'Pending close');
    const legacyClose = await api('PATCH', `/api/tickets/${legacyTicketId}`, { status: 'Closed' }, msangi);
    const legacyClosedNotifs = await api('GET', '/api/notifications', undefined, tech2);
    check('closing notifies the assigned technician for the migrated ticket pair',
      legacyClose.json.status === 'Closed'
      && legacyClosedNotifs.json.items.some((n) => n.ticketId === legacyTicketId && n.type === 'ticket_closed' && !n.readAt));

    const reassignedTicket = await api('POST', '/api/tickets', {
      title: 'Creator remains reviewer after another admin assigns', system: 'GEN-03', dataCentreId: betaId,
      severity: 'P3', description: 'Assigned later by a different administrator',
    }, msangi);
    const reassignedId = reassignedTicket.json.id;
    const reassigned = await api('PATCH', `/api/tickets/${reassignedId}`, { assigneeIds: [tech2Id] }, amos);
    check('a different administrator can assign a technician to the creator ticket',
      reassigned.status === 200 && reassigned.json.assigneeId === tech2Id);
    const reassignedRequest = await api('PATCH', `/api/tickets/${reassignedId}`, { status: 'Pending close' }, tech2);
    const creatorReviewNotifs = await api('GET', '/api/notifications', undefined, msangi);
    const assignerReviewNotifs = await api('GET', '/api/notifications', undefined, amos);
    check('closure review goes to the ticket creator, not a different assigning administrator',
      reassignedRequest.json.closeRequestPending
      && creatorReviewNotifs.json.items.some((n) => n.ticketId === reassignedId && n.type === 'ticket_review' && !n.readAt)
      && !assignerReviewNotifs.json.items.some((n) => n.ticketId === reassignedId && n.type === 'ticket_review'));
    check('a different administrator cannot close the reassigned ticket directly',
      (await api('PATCH', `/api/tickets/${reassignedId}`, { status: 'Closed' }, amos)).status === 409);
    await api('POST', '/api/notifications/read-conversation', { ticketId: reassignedId }, msangi);
    const reassignedPromoted = await api('GET', `/api/tickets/${reassignedId}`, undefined, msangi);
    check('creator viewing the reassigned ticket promotes it and only the creator can close',
      reassignedPromoted.json.status === 'Pending close'
      && (await api('PATCH', `/api/tickets/${reassignedId}`, { status: 'Closed' }, amos)).status === 403
      && (await api('PATCH', `/api/tickets/${reassignedId}`, { status: 'Closed' }, msangi)).json.status === 'Closed');

    const techAll = await api('GET', '/api/tickets', undefined, tech1);
    check('technician All statuses means no status filter', techAll.status === 200 && techAll.json.some((t) => t.id === ticket1Id));
    for (const status of ['Open', 'Pending close', 'Pending reminder', 'Closed']) {
      const filtered = await api('GET', `/api/tickets?status=${encodeURIComponent(status)}`, undefined, tech1);
      const expected = status === 'Closed' ? 1 : 0;
      check(`technician ${status} filter is assigned-ticket scoped`,
        filtered.status === 200 && filtered.json.length === expected && filtered.json.every((t) => t.assignees?.some((a) => a.id === tech1Id)));
    }
    const resolvedTickets = await api('GET', '/api/tickets?resolved=1', undefined, tech1);
    check('resolved ticket shortcut includes Pending close and Closed assigned tickets',
      resolvedTickets.status === 200 && resolvedTickets.json.length === 1 && resolvedTickets.json[0].status === 'Closed');
    const criticalActive = await api('GET', '/api/tickets?severity=P1,P2&excludeClosed=1', undefined, tech1);
    check('critical shortcut filters P1/P2 and excludes Closed', criticalActive.status === 200 && criticalActive.json.length === 0);
    check('unknown ticket status filters are rejected',
      (await api('GET', '/api/tickets?status=NotAStatus', undefined, tech1)).status === 400);

    const history = await api('GET', `/api/tickets/${ticket1Id}`, undefined, amos);
    check('full activity history is recorded',
      history.json.activity.length >= 5
      && ['create', 'status', 'note'].every((type) => history.json.activity.some((a) => a.type === type)));

    console.log('\n[9] AIVA alarms (import + filtering + ticket creation)');
    const samplePayload = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'examples', 'aiva-alarms.sample.json'), 'utf8'));
    const importAlpha = await api('POST', '/api/alarms/import', {
      payload: { data: [{
        alarm_id: 'alpha-1', triggered_at: '2026-12-18T10:00:00+00:00', site_id: 'site-alpha', site_name: 'Test DC Alpha',
        device_name: 'CRAC-1', description: 'High temperature', priority: 'Critical', priority_num: 3, duration: '1 hour', is_cleared: false,
      }] },
    }, amos);
    check('admin imports an AIVA alarm for Alpha', importAlpha.status === 200 && importAlpha.json.summary[0].stored === 1);

    const importBeta = await api('POST', '/api/alarms/import', {
      payload: { data: [{
        alarm_id: 'beta-1', triggered_at: '2026-12-18T09:00:00+00:00', site_id: 'site-beta', site_name: 'Test DC Beta',
        device_name: 'PDU-2', description: 'Breaker trip', priority: 'Warning', priority_num: 1, is_cleared: false,
      }] },
    }, amos);
    check('admin imports an AIVA alarm for Beta', importBeta.status === 200);

    const alarmsAlpha = await api('GET', `/api/alarms?dataCentreId=${alphaId}`, undefined, eng);
    check('engineer sees Alpha alarms with the mapped Critical severity stored as P1',
      alarmsAlpha.json.length === 1 && alarmsAlpha.json[0].siteId === 'site-alpha' && alarmsAlpha.json[0].severity === 'P1');
    check('NOC Engineer can request Beta alarms too',
      (await api('GET', `/api/alarms?dataCentreId=${betaId}`, undefined, eng)).status === 200);
    const alarmsBeta = await api('GET', `/api/alarms?dataCentreId=${betaId}`, undefined, tech2);
    check('technician cannot use the alarm console', alarmsBeta.status === 403);

    const alarmId = alarmsAlpha.json[0].id;
    const fromAlarms = await api('POST', '/api/tickets/from-alarms', { dataCentreId: alphaId, alarmIds: [alarmId], technicianIds: [tech1Id] }, eng);
    check('engineer creates a ticket from the alarm', fromAlarms.status === 201 && fromAlarms.json.created.length === 1);
    const duplicate = await api('POST', '/api/tickets/from-alarms', { dataCentreId: alphaId, alarmIds: [alarmId], technicianIds: [tech1Id] }, eng);
    check('duplicate ticket for the same alarm is prevented',
      duplicate.json.created.length === 0 && /Already tracked/.test(duplicate.json.skipped[0].reason));
    const linked = await api('GET', `/api/alarms?dataCentreId=${alphaId}`, undefined, eng);
    check('alarm is now linked to a ticket', Boolean(linked.json[0].ticketNumber));

    const syncNoToken = await api('POST', '/api/alarms/sync', {}, eng);
    check('sync without AIVA token reports a clear error',
      syncNoToken.status === 200 && /AIVA token/.test(syncNoToken.json.error));

    console.log('\n[10] Notifications & persistence');
    const notif = await api('GET', '/api/notifications', undefined, tech1);
    check('technician received assignment notifications', notif.json.items.length >= 1 && notif.json.unread >= 1);
    await api('POST', '/api/notifications/read', { all: true }, tech1);
    check('notifications can be marked read', (await api('GET', '/api/notifications', undefined, tech1)).json.unread === 0);

    await api('POST', '/api/auth/logout', {}, tech1);
    const relogin = await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechPass123!' });
    const after = await api('GET', '/api/tickets', undefined, relogin.cookie);
    check('tickets persist after logout/login', after.json.some((t) => t.id === ticket1Id));

    console.log('\n[11] Access reset');
    const reset = await api('POST', `/api/users/${tech1Id}/reset-access`, {}, amos);
    check('admin generates a reset token', reset.status === 200 && Boolean(reset.json.setupToken));
    check('old session is revoked',
      (await api('GET', '/api/tickets', undefined, relogin.cookie)).status === 401);
    check('old password stopped working',
      (await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechPass123!' })).status === 401);
    await api('POST', '/api/auth/setup', { token: reset.json.setupToken, password: 'TechNewPass123!' });
    check('technician logs in with the new password',
      (await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechNewPass123!' })).status === 200);

    console.log('\n[12] Dashboards & audit');
    for (const [who, cookie, role] of [['admin', amos, 'super_admin'], ['engineer', eng, 'noc_operator'], ['technician', tech2, 'technician']]) {
      const dash = await api('GET', '/api/dashboard', undefined, cookie);
      check(`${who} dashboard responds with role ${role}`, dash.status === 200 && dash.json.role === role);
    }
    const adminDash = await api('GET', '/api/dashboard', undefined, amos);
    const techSlaLogin = await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechNewPass123!' });
    const techSla = await api('GET', '/api/sla-performance', undefined, techSlaLogin.cookie);
    const engineerSla = await api('GET', '/api/sla-performance', undefined, eng);
    const betaTechSla = await api('GET', '/api/sla-performance', undefined, tech2);
    check('SLA details include resolved tickets within the technician scope',
      techSla.status === 200 && techSla.json.tickets.some((t) => t.id === ticket1Id));
    check('NOC engineer can view SLA details in their scope',
      engineerSla.status === 200 && engineerSla.json.tickets.some((t) => t.id === ticket1Id));
    check('SLA details exclude tickets outside technician data-centre assignment',
      betaTechSla.status === 200 && !betaTechSla.json.tickets.some((t) => t.id === ticket1Id)
      && betaTechSla.json.tickets.every((t) => [legacyTicketId, reassignedId].includes(t.id)));
    const allTickets = await api('GET', '/api/tickets', undefined, amos);
    const openTickets = await api('GET', '/api/tickets?status=Open', undefined, amos);
    const resolvedList = await api('GET', '/api/tickets?resolved=1', undefined, amos);
    const criticalList = await api('GET', '/api/tickets?severity=P1,P2&excludeClosed=1', undefined, amos);
    check('dashboard ticket totals match the corresponding filtered lists',
      adminDash.json.totals.tickets === allTickets.json.length
      && adminDash.json.totals.open === openTickets.json.length
      && adminDash.json.totals.resolved === resolvedList.json.length
      && adminDash.json.totals.critical === criticalList.json.length);
    const activeNocUsers = (await api('GET', '/api/users', undefined, amos)).json
      .filter((u) => u.active && ['admin', 'super_admin', 'noc_operator', 'technician', 'management'].includes(u.role));
    check('active NOC user dashboard count matches the active NOC user list', adminDash.json.totals.users === activeNocUsers.length);
    const activeAlarms = await api('GET', '/api/alarms', undefined, amos);
    check('active alarm dashboard count matches the accessible active alarm list', adminDash.json.totals.alarmsActive === activeAlarms.json.length);

    const auditLog = await api('GET', '/api/audit?limit=100', undefined, amos);
    const actions = new Set(auditLog.json.map((a) => a.action));
    check('audit log records logins, user and ticket actions',
      actions.has('auth.login') && actions.has('user.create') && actions.has('ticket.create'));
    check('audit log is admin-only', (await api('GET', '/api/audit', undefined, eng)).status === 403);

    console.log('\n[13] SLA settings');
    const sla = await api('PUT', '/api/settings/sla', { P1: { response: 10, resolve: 200 }, P2: { response: 30, resolve: 480 }, P3: { response: 120, resolve: 1440 }, P4: { response: 480, resolve: 4320 } }, amos);
    check('admin updates SLA policy', sla.status === 200 && sla.json.sla.P1.response === 10);
    check('engineer cannot update SLA policy', (await api('PUT', '/api/settings/sla', sla.json.sla, eng)).status === 403);

    console.log('\n[14] Legacy local-ticket import path');
    const manual = await api('POST', '/api/tickets', {
      title: 'Legacy imported ticket', system: 'Old system', dataCentreId: alphaId,
      severity: 'P3', description: 'Imported from the old localStorage export', source: 'Import',
    }, amos);
    check('admin can import/manual-create tickets without an assignee', manual.status === 201 && manual.json.assigneeId === null);

    const legacyPayload = {
      tickets: [{
        id: 'NOC-2025-0007', title: 'Legacy UPS alarm', system: 'UPS-01', site: 'Test DC Alpha',
        severity: 'P2', status: 'Pending close', assignee: 'Tom Technician', category: 'Power',
        createdAt: '2025-11-01T10:00:00.000Z', acknowledgedAt: '2025-11-01T10:05:00.000Z',
        description: 'Old ticket from localStorage',
      }],
      fallbackDataCentreId: alphaId,
    };
    const legacy = await api('POST', '/api/tickets/import', legacyPayload, amos);
    check('legacy local tickets are migrated', legacy.status === 200 && legacy.json.created === 1);
    const legacyAgain = await api('POST', '/api/tickets/import', legacyPayload, amos);
    check('legacy migration is idempotent (no duplicates)', legacyAgain.json.created === 0 && legacyAgain.json.skipped === 1);
    const legacyRows = await api('GET', '/api/tickets?search=Legacy%20UPS', undefined, amos);
    check('migrated ticket keeps its status and assignee',
      legacyRows.json.length === 1 && legacyRows.json[0].status === 'Pending close' && legacyRows.json[0].assigneeName === 'Tom Technician');
    check('engineers cannot run the legacy import', (await api('POST', '/api/tickets/import', legacyPayload, eng)).status === 403);

    const gui = await api('GET', '/');
    check('the GUI is served by the backend', gui.status === 200);

    console.log('\n[15] Super administrator protection');
    const lastSuper = await api('DELETE', `/api/users/${amosLogin.json.user.id}`, undefined, amos);
    check('cannot remove yourself', lastSuper.status === 400);
    check('cannot disable yourself',
      (await api('PATCH', `/api/users/${amosLogin.json.user.id}`, { accountStatus: 'Disabled' }, amos)).status === 400);
    check('cannot demote yourself',
      (await api('PATCH', `/api/users/${amosLogin.json.user.id}`, { role: 'technician', dataCentreIds: [alphaId] }, amos)).status === 400);
    const msangiId = msangiLogin.json.user.id;
    check('cannot deactivate another super admin to zero',
      (await api('PATCH', `/api/users/${msangiId}`, { active: false }, amos)).status === 200
      && (await api('PATCH', `/api/users/${msangiId}`, { active: true }, amos)).status === 200);

    console.log('\n[16] Account status, sessions and password reset');
    const disable = await api('PATCH', `/api/users/${tech2Id}`, { accountStatus: 'Disabled' }, amos);
    check('admin disables an account',
      disable.status === 200 && disable.json.accountStatus === 'Disabled'
      && disable.json.active === false && disable.json.availability === 'OFFSITE');
    check('disabled user session is revoked',
      (await api('GET', '/api/tickets', undefined, tech2)).status === 401);
    check('disabled user cannot log in',
      (await api('POST', '/api/auth/login', { email: 'tina@test.local', password: 'TechPass456!' })).status === 403);
    const reactivate = await api('PATCH', `/api/users/${tech2Id}`, { accountStatus: 'Active' }, amos);
    check('admin reactivates the account', reactivate.status === 200 && reactivate.json.active === true);
    const pwReset = await api('PATCH', `/api/users/${tech2Id}`, { password: 'ResetPass123!', forcePasswordChange: true }, amos);
    check('admin resets a password and can force a change',
      pwReset.status === 200 && pwReset.json.mustChangePassword === true);
    check('new password works',
      (await api('POST', '/api/auth/login', { email: 'tina@test.local', password: 'ResetPass123!' })).status === 200);
    check('old password stopped working',
      (await api('POST', '/api/auth/login', { email: 'tina@test.local', password: 'TechPass456!' })).status === 401);

    console.log('\n[17] Roles: Management, Customer, Client');
    const mgmtCreate = await api('POST', '/api/users', { name: 'Mona Management', username: 'mona.mgmt', email: 'mona@test.local', role: 'management', password: 'MgmtPass123!' }, amos);
    check('admin creates a Management user', mgmtCreate.status === 201 && mgmtCreate.json.user.role === 'management');
    const mgmtLogin = await api('POST', '/api/auth/login', { email: 'mona@test.local', password: 'MgmtPass123!' });
    const mgmt = mgmtLogin.cookie;
    const mgmtTickets = await api('GET', '/api/tickets', undefined, mgmt);
    check('management can view tickets', mgmtTickets.status === 200 && mgmtTickets.json.length >= 2);
    const viewTicket = mgmtTickets.json[0];
    check('management can comment on a ticket',
      (await api('POST', `/api/tickets/${viewTicket.id}/notes`, { text: 'Noted by management' }, mgmt)).status === 200);
    check('management cannot edit a ticket', (await api('PATCH', `/api/tickets/${viewTicket.id}`, { status: 'Closed' }, mgmt)).status === 403);
    check('management cannot assign a ticket', (await api('PATCH', `/api/tickets/${viewTicket.id}`, { assigneeIds: [] }, mgmt)).status === 403);
    check('management cannot create a ticket', (await api('POST', '/api/tickets', { title: 'x', system: 'y', dataCentreId: alphaId }, mgmt)).status === 403);
    check('management cannot create from alarms', (await api('POST', '/api/tickets/from-alarms', { dataCentreId: alphaId, alarmIds: ['x'] }, mgmt)).status === 403);
    check('management cannot notify', (await api('POST', `/api/tickets/${viewTicket.id}/notify`, { channels: ['Email'], message: 'x' }, mgmt)).status === 403);
    check('management cannot access user admin', (await api('GET', '/api/users', undefined, mgmt)).status === 403);
    check('management cannot access the audit log', (await api('GET', '/api/audit', undefined, mgmt)).status === 403);
    check('management cannot access the alarm console', (await api('GET', '/api/alarms', undefined, mgmt)).status === 403);

    const custCreate = await api('POST', '/api/users', { name: 'Cara Customer', username: 'cara.cust', email: 'cara@test.local', role: 'customer', password: 'CustPass123!' }, amos);
    check('admin creates a Customer user', custCreate.status === 201 && custCreate.json.user.role === 'customer');
    const custLogin = await api('POST', '/api/auth/login', { email: 'cara@test.local', password: 'CustPass123!' });
    const cust = custLogin.cookie;
    check('customer sees no tickets', (await api('GET', '/api/tickets', undefined, cust)).json.length === 0);
    check('customer cannot open a ticket directly', (await api('GET', `/api/tickets/${viewTicket.id}`, undefined, cust)).status === 403);
    check('customer cannot comment', (await api('POST', `/api/tickets/${viewTicket.id}/notes`, { text: 'hi' }, cust)).status === 403);
    check('customer cannot access the alarm console', (await api('GET', '/api/alarms', undefined, cust)).status === 403);
    check('customer cannot access admin sections', (await api('GET', '/api/users', undefined, cust)).status === 403);

    const clientCreate = await api('POST', '/api/users', { name: 'Clive Client', username: 'clive.client', email: 'clive@test.local', role: 'client', password: 'ClientPass123!' }, amos);
    check('admin creates a Client user', clientCreate.status === 201 && clientCreate.json.user.role === 'client');
    const clientLogin = await api('POST', '/api/auth/login', { email: 'clive@test.local', password: 'ClientPass123!' });
    check('client sees no tickets', (await api('GET', '/api/tickets', undefined, clientLogin.cookie)).json.length === 0);

    console.log('\n[18] Technician restrictions and Onsite persistence');
    // The earlier access reset revoked the old session - use a fresh login.
    const techFresh = (await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechNewPass123!' })).cookie;
    check('technician cannot create a ticket',
      (await api('POST', '/api/tickets', { title: 'x', system: 'y', dataCentreId: alphaId }, techFresh)).status === 403);
    check('technician cannot create tickets from alarms',
      (await api('POST', '/api/tickets/from-alarms', { dataCentreId: alphaId, alarmIds: ['x'] }, techFresh)).status === 403);
    const onsite = await api('POST', '/api/users/me/shift', { shift: 'ONSITE' }, techFresh);
    check('technician sets Onsite', onsite.status === 200 && onsite.json.availability === 'ONSITE');
    await api('POST', '/api/auth/logout', {}, techFresh);
    const techRelogin = await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechNewPass123!' });
    check('Onsite status persists after logout/login', techRelogin.json.user.availability === 'ONSITE');
    const offsite = await api('POST', '/api/users/me/shift', { shift: 'OFFSITE' }, techRelogin.cookie);
    check('technician can switch to Offsite', offsite.status === 200 && offsite.json.availability === 'OFFSITE');

    console.log('\n[19] Ticket conversation & subscriptions');
    const techCookie = techRelogin.cookie;
    check('technician subscribes to their ticket',
      (await api('POST', `/api/tickets/${ticket1Id}/subscribe`, {}, techCookie)).json.subscribed === true);
    const detail = await api('GET', `/api/tickets/${ticket1Id}`, undefined, techCookie);
    check('ticket detail reports subscription',
      detail.json.subscribed === true && detail.json.subscriberCount >= 1);
    check('activity entries carry the actor role',
      detail.json.activity.some((a) => a.role === 'technician'));
    await api('POST', `/api/tickets/${ticket1Id}/notes`, { text: 'Ping from the engineer' }, eng);
    const subscriberNotifs = await api('GET', '/api/notifications', undefined, techCookie);
    check('subscriber receives the plain reply as a direct unread reply notification',
      subscriberNotifs.json.items.some((n) => n.type === 'reply' && !n.readAt));

    const targetMessage = detail.json.activity.find((a) => a.type === 'note' || a.type === 'attachment');
    const directReply = await api('POST', `/api/tickets/${ticket1Id}/notes`, {
      text: 'Direct follow-up for this technician', replyToActivityId: targetMessage?.id,
      idempotencyKey: 'direct-reply-verification-1',
    }, eng);
    const directRecipientNotifs = await api('GET', '/api/notifications', undefined, techCookie);
    check('explicit reply creates an unread reply notification for the direct recipient',
      directReply.status === 200 && directRecipientNotifs.json.items.some((n) =>
        n.type === 'reply' && n.activityId && n.ticketId === ticket1Id && n.body.includes('Direct follow-up'))
        && directRecipientNotifs.json.items.some((n) => n.type === 'reply' && !n.readAt));
    const directSenderNotifs = await api('GET', '/api/notifications', undefined, eng);
    check('reply sender does not receive their own direct-reply notification',
      !directSenderNotifs.json.items.some((n) => n.type === 'reply' && n.body?.includes('Direct follow-up')));
    const otherTechnicianNotifs = await api('GET', '/api/notifications', undefined, tech2);
    check('other conversation participant does not receive an unrelated direct reply',
      !(otherTechnicianNotifs.json?.items || []).some((n) => n.type === 'reply' && n.body?.includes('Direct follow-up')));
    const repeatDirectReply = await api('POST', `/api/tickets/${ticket1Id}/notes`, {
      text: 'Direct follow-up for this technician', replyToActivityId: targetMessage?.id,
      idempotencyKey: 'direct-reply-verification-1',
    }, eng);
    const repeatedNotifs = await api('GET', '/api/notifications', undefined, techCookie);
    check('repeated direct replies are deduplicated by idempotency key',
      repeatDirectReply.status === 200 && repeatedNotifs.json.items.filter((n) =>
        n.type === 'reply' && n.body?.includes('Direct follow-up')).length === 1);

    const reverseTarget = directReply.json.activity.find((a) => a.type === 'note' && a.text === 'Direct follow-up for this technician');
    const reverseReply = await api('POST', `/api/tickets/${ticket1Id}/notes`, {
      text: 'Technician reply back to the engineer', replyToActivityId: reverseTarget?.id,
      idempotencyKey: 'reverse-direct-reply-verification-1',
    }, techCookie);
    const reverseRecipientNotifs = await api('GET', '/api/notifications', undefined, eng);
    check('reply in the reverse direction creates an unread notification for the original sender',
      reverseReply.status === 200 && reverseRecipientNotifs.json.items.some((n) =>
        n.type === 'reply' && n.ticketId === ticket1Id && n.activityId
        && n.body.includes('Technician reply back') && !n.readAt));
    const reverseSenderNotifs = await api('GET', '/api/notifications', undefined, techCookie);
    check('technician does not receive a notification for their own reverse reply',
      !(reverseSenderNotifs.json?.items || []).some((n) =>
        n.type === 'reply' && n.body?.includes('Technician reply back')));

    const adminChatMessage = 'Admin group conversation update';
    const adminChat = await api('POST', `/api/tickets/${ticket1Id}/notes`, { text: adminChatMessage }, amos);
    const adminChatTechNotifs = await api('GET', '/api/notifications', undefined, techCookie);
    const adminChatEngineerNotifs = await api('GET', '/api/notifications', undefined, eng);
    const adminChatSenderNotifs = await api('GET', '/api/notifications', undefined, amos);
    const adminChatUnrelatedNotifs = await api('GET', '/api/notifications', undefined, tech2);
    check('admin chat message notifies other ticket participants with unread popup-compatible replies',
      adminChat.status === 200
        && [adminChatTechNotifs, adminChatEngineerNotifs].every((response) => response.json.items.some((n) =>
          n.type === 'reply' && n.ticketId === ticket1Id && n.body?.includes(adminChatMessage) && !n.readAt)));
    check('admin chat message excludes sender and unrelated ticket users',
      !(adminChatSenderNotifs.json?.items || []).some((n) => n.type === 'reply' && n.body?.includes(adminChatMessage))
        && !(adminChatUnrelatedNotifs.json?.items || []).some((n) => n.type === 'reply' && n.body?.includes(adminChatMessage)));

    check('technician unsubscribes',
      (await api('DELETE', `/api/tickets/${ticket1Id}/subscribe`, undefined, techCookie)).json.subscribed === false);
    check('customer cannot subscribe to a ticket',
      (await api('POST', `/api/tickets/${ticket1Id}/subscribe`, {}, cust)).status === 403);
    check('customer cannot reply to a ticket',
      (await api('POST', `/api/tickets/${ticket1Id}/notes`, { text: 'hi' }, cust)).status === 403);

    console.log('\n[20] User tags on tickets');
    const tagRecipient = (await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechNewPass123!' })).cookie;
    const unrelatedRecipient = (await api('POST', '/api/auth/login', { email: 'tina@test.local', password: 'ResetPass123!' })).cookie;
    const tagRes = await api('POST', `/api/tickets/${ticket1Id}/tags`, { userId: tech1Id }, eng);
    check('engineer tags a user on the ticket',
      tagRes.status === 200 && (tagRes.json.taggedUsers || []).some((u) => u.id === tech1Id));
    const tagNotifications = await api('GET', '/api/notifications', undefined, tagRecipient);
    check('only the tagged user receives a notification identifying the tagger and ticket',
      tagNotifications.json.items.some((n) => n.type === 'mention' && n.ticketId === ticket1Id
        && /Eve Engineer tagged you in NOC-/.test(n.body || '')));
    const repeatTag = await api('POST', `/api/tickets/${ticket1Id}/tags`, { userId: tech1Id }, eng);
    const afterRepeatTag = await api('GET', '/api/notifications', undefined, tagRecipient);
    check('repeating the same tag does not create a duplicate notification',
      repeatTag.status === 200 && afterRepeatTag.json.items.filter((n) => n.type === 'mention' && n.ticketId === ticket1Id).length
        === tagNotifications.json.items.filter((n) => n.type === 'mention' && n.ticketId === ticket1Id).length);
    const unrelatedNotifications = await api('GET', '/api/notifications', undefined, unrelatedRecipient);
    check('unmentioned users do not receive the tag notification',
      !unrelatedNotifications.json.items.some((n) => n.type === 'mention' && n.ticketId === ticket1Id));
    const mentionedNote = await api('POST', `/api/tickets/${ticket1Id}/notes`, { text: '@tom.tech please verify the rack' }, eng);
    const afterMention = await api('GET', '/api/notifications', undefined, tagRecipient);
    check('comment mentions notify the matching user and include the comment/activity link',
      mentionedNote.status === 200 && afterMention.json.items.some((n) => n.type === 'mention'
        && n.activityId && n.ticketId === ticket1Id && (n.body || '').includes('@tom.tech please verify the rack')));
    const taggable = await api('GET', '/api/users/taggable', undefined, eng);
    check('taggable users list includes supervisors, management and technicians',
      taggable.status === 200 && taggable.json.some((u) => u.role === 'super_admin')
      && taggable.json.some((u) => u.role === 'management') && taggable.json.some((u) => u.role === 'technician'));
    check('tag can be removed',
      (await api('DELETE', `/api/tickets/${ticket1Id}/tags/${tech1Id}`, undefined, eng)).json.taggedUsers.length === 0);
    check('customer cannot tag users',
      (await api('POST', `/api/tickets/${ticket1Id}/tags`, { userId: tech1Id }, cust)).status === 403);

    console.log('\n[21] Attachments');
    async function uploadFile(cookie, ticketId, name, content, mime) {
      const form = new FormData();
      form.append('file', new Blob([content], { type: mime || 'text/plain' }), name);
      const res = await fetch(`${BASE}/api/tickets/${ticketId}/attachments`, {
        method: 'POST', headers: { 'x-requested-with': 'noc-desk', cookie }, body: form,
      });
      let json = null;
      try { json = await res.json(); } catch (_) { /* ignore */ }
      return { status: res.status, json };
    }

    const uploadCookie = (await api('POST', '/api/auth/login', { email: 'tom@test.local', password: 'TechNewPass123!' })).cookie;
    const upload = await uploadFile(uploadCookie, ticket1Id, 'site-photo.txt', 'rack temperature normal');
    check('technician uploads an attachment to their ticket', upload.status === 201);
    const invalidMime = await uploadFile(uploadCookie, ticket1Id, 'evidence.pdf', 'not a pdf', 'text/plain');
    check('attachments reject mismatched extensions and MIME types', invalidMime.status === 400);
    const batchForm = new FormData();
    batchForm.append('files', new Blob(['%PDF-1.4\n'], { type: 'application/pdf' }), 'evidence.pdf');
    batchForm.append('files', new Blob([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' }), 'photo.png');
    const batchRes = await fetch(`${BASE}/api/tickets/${ticket1Id}/attachments/batch`, {
      method: 'POST', headers: { 'x-requested-with': 'noc-desk', cookie: uploadCookie }, body: batchForm,
    });
    const batchJson = await batchRes.json();
    const batchActivity = (batchJson.activity || []).find((a) => a.type === 'attachment' && a.attachments.length === 2);
    check('multiple documents and photos attach to the same ticket activity',
      batchRes.status === 201 && Boolean(batchActivity)
        && batchActivity.attachments.some((f) => f.filename === 'evidence.pdf')
        && batchActivity.attachments.some((f) => f.filename === 'photo.png'));
    const attEntry = (upload.json.activity || []).find((a) => a.type === 'attachment');
    check('attachment is linked to a conversation entry',
      Boolean(attEntry) && attEntry.attachments.length === 1 && attEntry.attachments[0].filename === 'site-photo.txt');
    const attId = attEntry.attachments[0].id;

    const download = await fetch(`${BASE}/api/attachments/${attId}`, { headers: { cookie: uploadCookie } });
    check('the uploader can download the attachment',
      download.status === 200 && (await download.text()) === 'rack temperature normal');
    const tech2Fresh = (await api('POST', '/api/auth/login', { email: 'tina@test.local', password: 'ResetPass123!' })).cookie;
    check('other users without access cannot download it',
      (await fetch(`${BASE}/api/attachments/${attId}`, { headers: { cookie: tech2Fresh } })).status === 403);
    check('another ticket operator cannot delete someone else’s attachment',
      (await api('DELETE', `/api/attachments/${attId}`, undefined, eng)).status === 403);
    const deleteOwnAttachment = await api('DELETE', `/api/attachments/${attId}`, undefined, uploadCookie);
    check('uploader can permanently delete their attachment for everyone',
      deleteOwnAttachment.status === 200
        && !deleteOwnAttachment.json.activity.some((a) => (a.attachments || []).some((f) => f.id === attId))
        && (await fetch(`${BASE}/api/attachments/${attId}`, { headers: { cookie: uploadCookie } })).status === 404);
    const pdfId = batchActivity.attachments.find((f) => f.filename === 'evidence.pdf')?.id;
    const adminDelete = await api('DELETE', `/api/attachments/${pdfId}`, undefined, amos);
    check('administrator can permanently delete another user’s document',
      Boolean(pdfId) && adminDelete.status === 200
        && (await fetch(`${BASE}/api/attachments/${pdfId}`, { headers: { cookie: amos } })).status === 404);
    check('customers cannot upload attachments',
      (await uploadFile(cust, ticket1Id, 'x.txt', 'nope')).status === 403);

    const big = Buffer.alloc(11 * 1024 * 1024, 'a');
    const tooBig = await uploadFile(uploadCookie, ticket1Id, 'big.bin', big, 'application/octet-stream');
    check('files over 10 MB are rejected', tooBig.status === 400 && /10 MB/.test(tooBig.json.error || ''));
  } finally {
    child.kill();
  }

  console.log(`\n========================================`);
  console.log(`  ${passed} passed, ${failed} failed`);
  if (failed) console.log(`  Failed: ${failures.join(', ')}`);
  console.log(`========================================`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error('Test run crashed:', err);
  process.exitCode = 1;
});
