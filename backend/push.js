'use strict';

const fs = require('node:fs');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

let messaging = null;
const credentialsPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
const credentialsJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

if (credentialsPath || credentialsJson) {
  try {
    const rawCredentials = credentialsPath
      ? fs.readFileSync(credentialsPath, 'utf8')
      : credentialsJson;
    const credentials = JSON.parse(rawCredentials);
    const app = getApps()[0] || initializeApp({ credential: cert(credentials) });
    messaging = getMessaging(app);
  } catch (error) {
    const reason = error.code || error.name || 'unknown error';
    console.error(`[push] Firebase Admin initialization failed (${reason}); check service-account configuration`);
  }
}

async function sendNotification(db, notification) {
  if (!messaging) return;

  const devices = db.prepare('SELECT id, token FROM push_devices WHERE user_id = ?')
    .all(notification.user_id);
  if (!devices.length) return;

  try {
    const response = await messaging.sendEachForMulticast({
      tokens: devices.map((device) => device.token),
      notification: {
        title: notification.title,
        body: notification.body || notification.title,
      },
      data: {
        notificationId: String(notification.id),
        ticketId: notification.ticket_id == null ? '' : String(notification.ticket_id),
        type: notification.type,
      },
      android: {
        priority: 'high',
        ttl: 28 * 24 * 60 * 60 * 1000,
        notification: { channelId: 'noc-desk-alerts' },
      },
    });

    const removeToken = db.prepare('DELETE FROM push_devices WHERE id = ?');
    response.responses.forEach((result, index) => {
      if (result.success) return;
      const code = result.error && result.error.code;
      if (code === 'messaging/invalid-registration-token'
        || code === 'messaging/registration-token-not-registered') {
        removeToken.run(devices[index].id);
      }
      console.error(`[push] FCM delivery failed for notification ${notification.id}: ${code || 'unknown error'}`);
    });
  } catch (error) {
    console.error(`[push] FCM delivery failed for notification ${notification.id}: ${error.code || 'unknown error'}`);
  }
}

async function sendDataToUser(db, userId, data) {
  if (!messaging) return { sent: 0 };
  const devices = db.prepare('SELECT id, token FROM push_devices WHERE user_id = ?').all(userId);
  if (!devices.length) return { sent: 0 };
  try {
    const response = await messaging.sendEachForMulticast({
      tokens: devices.map((device) => device.token),
      data,
      android: { priority: 'high', ttl: 45000 },
    });
    const removeToken = db.prepare('DELETE FROM push_devices WHERE id = ?');
    let sent = 0;
    response.responses.forEach((result, index) => {
      if (result.success) { sent += 1; return; }
      const code = result.error && result.error.code;
      if (code === 'messaging/invalid-registration-token'
        || code === 'messaging/registration-token-not-registered') {
        removeToken.run(devices[index].id);
      }
    });
    return { sent };
  } catch (error) {
    console.error(`[push] FCM data message failed for user ${userId}: ${error.code || 'unknown error'}`);
    return { sent: 0 };
  }
}

// Ring a user whose app may be closed/backgrounded. The Android app handles
// this data message natively (full-screen incoming-call screen); the web app
// also receives the same call over SSE when it is open.
function sendIncomingCall(db, calleeId, call) {
  return sendDataToUser(db, calleeId, {
    type: 'incoming_call',
    callId: String(call.id),
    callerId: String(call.callerId || ''),
    callerName: String(call.callerName || 'NOC Desk user'),
    ticketId: call.ticketId == null ? '' : String(call.ticketId),
    ticketNumber: String(call.ticketNumber || ''),
  });
}

// Tell the callee's device to dismiss the incoming-call screen/notification.
function sendCallUpdate(db, userId, call, event) {
  return sendDataToUser(db, userId, {
    type: 'call_update',
    callId: String(call.id),
    callerId: String(call.callerId || ''),
    callerName: String(call.callerName || ''),
    ticketId: call.ticketId == null ? '' : String(call.ticketId),
    ticketNumber: String(call.ticketNumber || ''),
    event: String(event || ''),
  });
}

module.exports = { sendNotification, sendIncomingCall, sendCallUpdate, sendDataToUser };
