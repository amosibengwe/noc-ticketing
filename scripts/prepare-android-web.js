import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';

const root = path.dirname(fileURLToPath(import.meta.url));
const serverUrl = process.env.NOC_SERVER_URL;

if (!serverUrl) throw new Error('Set NOC_SERVER_URL to the production HTTPS address before preparing Android assets');

const parsedServerUrl = new URL(serverUrl);
if (parsedServerUrl.protocol !== 'https:' || parsedServerUrl.username || parsedServerUrl.password) {
  throw new Error('NOC_SERVER_URL must be an HTTPS URL without embedded credentials');
}

const mobileWebDir = path.join(root, '..', 'android-web');
fs.mkdirSync(mobileWebDir, { recursive: true });

for (const filename of ['index.html', 'styles.css', 'app.js', 'theme-init.js', 'logo-globe.png']) {
  fs.copyFileSync(path.join(root, '..', filename), path.join(mobileWebDir, filename));
}

fs.writeFileSync(
  path.join(mobileWebDir, 'mobile-config.js'),
  `'use strict';\nwindow.NOC_API_BASE_URL = ${JSON.stringify(parsedServerUrl.origin)};\n`
);
