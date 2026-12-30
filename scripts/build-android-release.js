import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

const root = path.dirname(fileURLToPath(import.meta.url));
const publishToServer = process.env.NOC_ANDROID_SKIP_PUBLISH !== '1';
const required = [
  'NOC_SERVER_URL',
  'NOC_ANDROID_KEYSTORE',
  'NOC_ANDROID_KEYSTORE_PASSWORD',
  'NOC_ANDROID_KEY_ALIAS',
  'NOC_ANDROID_KEY_PASSWORD',
];
if (publishToServer) required.push('NOC_RELEASE_EMAIL', 'NOC_RELEASE_PASSWORD');
const missing = required.filter((name) => !process.env[name]);
if (missing.length) throw new Error(`Missing release configuration: ${missing.join(', ')}`);
if (typeof fetch !== 'function' || typeof FormData !== 'function' || typeof Blob !== 'function') {
  throw new Error('Use Node.js 22 or later to build and publish Android releases');
}

const serverUrl = new URL(process.env.NOC_SERVER_URL);
if (serverUrl.protocol !== 'https:' || serverUrl.username || serverUrl.password) {
  throw new Error('NOC_SERVER_URL must be an HTTPS URL without embedded credentials');
}
const apiBase = serverUrl.origin;
const keyStore = path.resolve(root, '..', process.env.NOC_ANDROID_KEYSTORE);
if (!fs.existsSync(keyStore)) throw new Error('Configured Android keystore file does not exist');
const googleServices = path.join(root, '..', 'android', 'app', 'google-services.json');
if (!fs.existsSync(googleServices)) throw new Error('Add the Firebase Android google-services.json before building');

async function requestJson(pathname, options) {
  const response = await fetch(new URL(pathname, `${apiBase}/`), options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error((data && data.error) || `Release server request failed (${response.status})`);
  }
  return { data, response };
}

let authHeaders = {};
let latestCode = 0;
if (publishToServer) {
  const login = await requestJson('/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'noc-desk',
      Origin: apiBase,
    },
    body: JSON.stringify({
      email: process.env.NOC_RELEASE_EMAIL,
      password: process.env.NOC_RELEASE_PASSWORD,
    }),
  });
  const cookieHeader = login.response.headers.get('set-cookie') || '';
  const sessionCookie = cookieHeader.split(';', 1)[0];
  if (!sessionCookie.startsWith('noc_session=')) throw new Error('Release server did not create an authenticated session');

  authHeaders = { Cookie: sessionCookie };
  const { data: currentRelease } = await requestJson('/api/app/android/latest', { headers: authHeaders });
  latestCode = currentRelease.available ? Number(currentRelease.versionCode) : 0;
}
const requestedCode = Number(process.env.ANDROID_VERSION_CODE || 2);
const versionCode = Math.max(requestedCode, latestCode + 1);
if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2147483647) {
  throw new Error('ANDROID_VERSION_CODE must be a positive Android version code');
}
if (process.env.ANDROID_VERSION_CODE && requestedCode <= latestCode) {
  throw new Error(`ANDROID_VERSION_CODE must be greater than the published version code ${latestCode}`);
}
const versionName = process.env.ANDROID_VERSION_NAME || `1.0.${versionCode}`;
if (!/^[0-9A-Za-z.+_-]{1,40}$/.test(versionName)) throw new Error('ANDROID_VERSION_NAME contains unsupported characters');

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const buildEnv = {
  ...process.env,
  ANDROID_VERSION_CODE: String(versionCode),
  ANDROID_VERSION_NAME: versionName,
  NOC_ANDROID_KEYSTORE: keyStore,
};
const npmResult = spawnSync(npm, ['run', 'mobile:sync'], {
  cwd: path.join(root, '..'),
  env: buildEnv,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (npmResult.status !== 0) process.exit(npmResult.status || 1);

const gradle = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
const buildResult = spawnSync(gradle, ['assembleRelease'], {
  cwd: path.join(root, '..', 'android'),
  env: buildEnv,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (buildResult.status !== 0) process.exit(buildResult.status || 1);

const apkPath = path.join(root, '..', 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
if (!fs.existsSync(apkPath)) throw new Error('Gradle completed without producing the release APK');
if (!publishToServer) {
  console.log(`Built NOC Desk ${versionName} (version code ${versionCode}).`);
  console.log(`APK: ${apkPath}`);
  process.exit(0);
}
const apk = fs.readFileSync(apkPath);
const form = new FormData();
form.append('versionCode', String(versionCode));
form.append('versionName', versionName);
form.append('apk', new Blob([apk], { type: 'application/vnd.android.package-archive' }), `noc-desk-${versionCode}.apk`);

const { data: published } = await requestJson('/api/admin/android-release', {
  method: 'POST',
  headers: {
    ...authHeaders,
    'X-Requested-With': 'noc-desk',
    Origin: apiBase,
  },
  body: form,
});

console.log(`Published NOC Desk ${published.versionName} (version code ${published.versionCode}).`);
console.log(`APK: ${apkPath}`);
