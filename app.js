/* ============================================================
   NOC Desk - Data Centre Incident & Ticket Management
   Frontend SPA: talks to the NOC Desk backend API.
   The existing look and ticket workflow are preserved.
   ============================================================ */

'use strict';

/* ---------- Domain constants (kept from the original app) ---------- */

const MINUTE = 60 * 1000;

const STATUSES = ['Open', 'Pending close', 'Pending reminder', 'Closed'];
const STATUS_RANK = { Open: 0, 'Pending close': 1, 'Pending reminder': 2, Closed: 3 };

const ROLE_LABELS = {
  super_admin: 'Super Administrator',
  admin: 'Administrator',
  noc_operator: 'NOC Operator',
  technician: 'Technician',
  management: 'Management',
  supervisor: 'Supervisor',
  customer: 'Customer',
  client: 'Client',
};

const TEAMS = {
  'NOC Team': { email: 'noc-team@example.com', desc: '24×7 NOC bridge' },
  'Data Centre Operations': { email: 'dc-ops@example.com', desc: 'On-site data centre technicians' },
  'Network Engineering': { email: 'neteng@example.com', desc: 'Network on-call' },
  'Server & Storage': { email: 'srv-storage@example.com', desc: 'Compute & storage on-call' },
  'Facilities & Power': { email: 'facilities@example.com', desc: 'Power & cooling on-call' },
};

const SYSTEMS = [
  'UPS-04', 'PDU-A14', 'CRAC-3', 'Chiller-2', 'Generator-1',
  'Leaf-sw-12', 'Spine-sw-04', 'Core-Router-01', 'Firewall-PAIR',
  'ESXi-Cluster-A', 'Storage-Array-2', 'Environmental-Sensor-7',
];

/* ---------- App state ---------- */

const S = {
  me: null,
  user: null,
  permissions: {},
  dcs: [],
  users: [],
  tickets: [],
  ticket: null,
  viewingAttachment: null,
  conversationReadKey: '',
  alarms: [],
  alarmDcId: '',
  alarmSelection: new Set(),
  pendingFiles: [],
  newTicketFiles: [],
  newTicketPreviewUrls: [],
  newTicketCreatedId: null,
  newTicketRequestId: null,
  newTicketSubmitting: false,
  cameraTarget: 'reply',
  aiva: null,
  settings: { sla: {}, org: {} },
  dashboard: null,
  slaPerformance: null,
  audit: [],
  notifications: { unread: 0, items: [] },
  filters: { search: '', status: '', severity: '', site: '', assignee: '', resolved: '', excludeClosed: '', unassigned: '' },
  sort: { key: 'created', dir: 'desc' },
  userFilters: { search: '', role: '', dc: '', status: '', availability: '', page: 1, pageSize: 8 },
  auditFilters: { search: '', entity: '' },
  alarmAllDataCentres: false,
  view: 'dashboard',
  pollTimer: null,
  notificationEventSource: null,
  seenNotificationIds: new Set(),
  notificationPopupQueue: [],
  androidUpdate: null,
  replyTargetActivityId: null,
  replyTargetName: '',
  modalTechs: [],
  notifyTicket: null,
};

/* ---------- Small utilities (kept) ---------- */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtDateTime(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  return d.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

function timeAgo(iso) {
  if (!iso) return '–';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 45 * 1000) return 'just now';
  const mins = Math.round(diff / MINUTE);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function fmtDur(ms) {
  const mins = Math.max(0, Math.round(ms / MINUTE));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hours < 24) return rem ? `${hours}h ${rem}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return remH ? `${days}d ${remH}h` : `${days}d`;
}

const fmtPolicy = (mins) => (mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}m`);

function toLocalInput(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * MINUTE);
  return local.toISOString().slice(0, 16);
}

function initials(name) {
  return String(name || '?').trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
}

const isOnsite = (value) => ['onsite', 'ONSITE', 'ON_SHIFT', 'online'].includes(value);
const availClass = (value) => (isOnsite(value) ? 'onsite' : 'offsite');
const availLabel = (value) => (isOnsite(value) ? 'ONSITE' : 'OFFSITE');

function debounce(fn, ms = 250) {
  let timer = null;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}

const SEV_CLASS = { P1: 'sev-p1', P2: 'sev-p2', P3: 'sev-p3', P4: 'sev-p4' };
const SEV_LABEL = { P1: 'Critical', P2: 'Urgent', P3: 'Warning', P4: 'Event' };
const STATUS_CLASS = {
  Open: 'st-open',
  'Pending close': 'st-pending-close',
  'Pending reminder': 'st-pending-reminder',
  Closed: 'st-closed',
};
const sevClass = (s) => SEV_CLASS[s] || 'sev-p3';
const sevLabel = (s) => SEV_LABEL[s] || 'Warning';
const statusClass = (s) => STATUS_CLASS[s] || 'st-new';

/* ---------- SLA (computed client-side from the server SLA policy) ---------- */

function slaInfo(ticket) {
  const policy = (S.settings.sla || {})[ticket.severity] || { response: 120, resolve: 1440 };
  const created = new Date(ticket.createdAt).getTime();

  if (ticket.status === 'Closed') {
    return { label: 'SLA', cls: 'sla-closed', text: 'Closed', overdue: false, met: true };
  }

  if (ticket.resolvedAt) {
    const due = created + policy.resolve * MINUTE;
    const resolved = new Date(ticket.resolvedAt).getTime();
    const met = resolved <= due;
    return {
      label: met ? 'SLA met' : 'SLA breached',
      cls: met ? 'sla-met' : 'sla-late',
      text: met ? `Resolved in ${fmtDur(resolved - created)}` : `${fmtDur(resolved - due)} late`,
      overdue: !met, met, due,
      total: policy.resolve * MINUTE,
      elapsed: Math.min(resolved - created, policy.resolve * MINUTE),
    };
  }

  const acknowledged = Boolean(ticket.acknowledgedAt);
  const total = (acknowledged ? policy.resolve : policy.response) * MINUTE;
  const due = created + total;
  const diff = due - Date.now();
  const elapsed = Date.now() - created;

  return {
    label: acknowledged ? 'Resolve SLA' : 'Response SLA',
    cls: diff < 0 ? 'sla-late' : diff < 15 * MINUTE ? 'sla-warn' : 'sla-ok',
    text: diff < 0 ? `${fmtDur(-diff)} overdue` : `${fmtDur(diff)} left`,
    overdue: diff < 0, met: false, due, total, elapsed,
    pct: Math.min(100, Math.max(0, (elapsed / total) * 100)),
  };
}

/* ---------- API layer ---------- */

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function apiUrl(path) {
  const base = String(window.NOC_API_BASE_URL || '').trim();
  return base ? new URL(path, base.endsWith('/') ? base : `${base}/`).toString() : path;
}

function setConnectionStatus(connected) {
  const banner = $('#connectionBanner');
  if (banner) banner.classList.toggle('hidden', connected);
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(apiUrl(path), {
      method,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'noc-desk',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    setConnectionStatus(false);
    throw error;
  }
  setConnectionStatus(true);

  let data = null;
  try { data = await res.json(); } catch (_) { /* no body */ }

  if (res.status === 401 && !path.startsWith('/api/auth/login')) {
    showAuth();
    throw new ApiError(401, 'Your session expired. Sign in again.');
  }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Request failed (${res.status})`);
  return data;
}

async function apiMultipart(path, formData) {
  let res;
  try {
    res = await fetch(apiUrl(path), {
      method: 'POST', credentials: 'include',
      headers: { 'X-Requested-With': 'noc-desk' }, body: formData,
    });
  } catch (error) {
    setConnectionStatus(false);
    throw error;
  }
  setConnectionStatus(true);
  let data = null;
  try { data = await res.json(); } catch (_) { /* no body */ }
  if (res.status === 401) {
    showAuth();
    throw new ApiError(401, 'Your session expired. Sign in again.');
  }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Request failed (${res.status})`);
  return data;
}

/* ---------- Toast & modals (kept from the original UI) ---------- */

let toastTimer = null;
let androidUpdateTimer = null;
let nativePushReady = false;
let nativePushListenersReady = false;
let nativePushToken = '';
function toast(message, duration = 3600) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
}

async function setupNativePush() {
  const capacitor = window.Capacitor;
  const push = capacitor?.Plugins?.PushNotifications;
  if (!capacitor?.isNativePlatform?.() || !push || nativePushReady) return;
  if (!nativePushListenersReady) {
    await push.addListener('registration', async (registration) => {
      nativePushToken = registration.value;
      try { localStorage.setItem('noc-push-token', nativePushToken); } catch (_) { /* storage may be disabled */ }
      try {
        await api('POST', '/api/push/devices', { token: nativePushToken, platform: 'android' });
      } catch (error) {
        console.error(`[push] Device registration failed: ${error.status || 'network error'}`);
      }
    });
    await push.addListener('registrationError', (error) => {
      console.error(`[push] Native registration failed: ${error.code || 'unknown error'}`);
    });
    await push.addListener('pushNotificationReceived', (notification) => {
      const text = [notification.title, notification.body].filter(Boolean).join(' — ');
      if (text) toast(text, 8000);
    });
    await push.addListener('pushNotificationActionPerformed', (action) => {
      window.__nocSkipBrandIntro?.(); // opened from a notification: go straight there
      const ticketId = Number(action.notification?.data?.ticketId);
      if (ticketId > 0) navigate('ticket', { id: ticketId });
      else navigate('notifications');
    });
    nativePushListenersReady = true;
  }

  nativePushReady = true;
  await push.createChannel?.({
    id: 'noc-desk-alerts',
    name: 'NOC Desk alerts',
    description: 'Ticket assignments and activity',
    importance: 5,
    visibility: 1,
  });
  const permission = await push.checkPermissions();
  const result = permission.receive === 'granted'
    ? permission
    : await push.requestPermissions();
  if (result.receive === 'granted') await push.register();
}

async function removeNativePushDevice() {
  let token = nativePushToken;
  try { token = token || localStorage.getItem('noc-push-token') || ''; } catch (_) { /* storage may be disabled */ }
  if (!token) return;
  await api('DELETE', '/api/push/devices', { token });
  nativePushToken = '';
  try { localStorage.removeItem('noc-push-token'); } catch (_) { /* storage may be disabled */ }
}

async function checkAndroidUpdate() {
  const capacitor = window.Capacitor;
  const updater = capacitor?.Plugins?.NocAppUpdater;
  if (!capacitor?.isNativePlatform?.() || !updater) return;
  try {
    const [installed, release] = await Promise.all([
      updater.getAppVersion(),
      api('GET', '/api/app/android/latest'),
    ]);
    if (!release.available || Number(release.versionCode) <= Number(installed.versionCode)) {
      S.androidUpdate = null;
      $('#androidUpdateBanner').classList.add('hidden');
      return;
    }
    S.androidUpdate = release;
    $('#androidUpdateVersion').textContent = `Version ${release.versionName} is available.`;
    $('#androidUpdateBanner').classList.remove('hidden');
  } catch (error) {
    if (error.status !== 404) console.warn('[update] Could not check for Android updates');
  }
}

async function installAndroidUpdate() {
  if (!S.androidUpdate) return;
  const updater = window.Capacitor?.Plugins?.NocAppUpdater;
  if (!updater) return toast('The in-app updater is unavailable');
  const button = $('#btnInstallAndroidUpdate');
  button.disabled = true;
  try {
    const result = await updater.downloadAndInstall({
      url: apiUrl('/api/app/android/download'),
      sha256: S.androidUpdate.sha256,
    });
    if (result.needsPermission) {
      toast('Allow NOC Desk to install apps, then tap Update again.', 8000);
    }
  } catch (error) {
    toast(error.message || 'The update could not be installed', 8000);
  } finally {
    button.disabled = false;
  }
}

async function retryConnection(showMessage = true) {
  const button = $('#connectionRetry');
  button.disabled = true;
  try {
    const me = await api('GET', '/api/auth/me');
    if (!S.user) await enterApp(me);
    else await renderRouteFromLocation();
    setConnectionStatus(true);
    if (showMessage) toast('Connection restored');
  } catch (error) {
    if (error.status === 401) {
      setConnectionStatus(true);
      if (showMessage) toast('Connected. Sign in to continue.');
    } else {
      setConnectionStatus(false);
      if (showMessage) toast('Still unable to connect. Try again when the server is reachable.');
    }
  } finally {
    button.disabled = false;
  }
}

function applyOpenedNotifications(result, fallbackIds = []) {
  const ids = new Set((result.openedIds || fallbackIds).map(Number));
  const readAt = result.readAt || new Date().toISOString();
  for (const notification of S.notifications.items || []) {
    if (ids.has(Number(notification.id))) notification.readAt = readAt;
  }
  if (Number.isFinite(result.unread)) {
    S.notifications.unread = result.unread;
    if (S.me) S.me.unreadNotifications = result.unread;
  }
  renderTopbar();
  if (S.view === 'notifications') renderNotificationList();
}

async function markNotificationsOpened(ids) {
  const result = await api('POST', '/api/notifications/read', { ids });
  applyOpenedNotifications(result, ids);
  return result;
}

async function markConversationNotificationsOpened(ticket) {
  if (!ticket || S.view !== 'ticket') return;
  const messages = (ticket.activity || []).filter((activity) => ['note', 'attachment'].includes(activity.type));
  const latestMessageId = messages.length ? messages[messages.length - 1].id : '';
  const key = `${S.user?.id || ''}:${ticket.id}:${ticket.updatedAt}:${latestMessageId}`;
  if (key === S.conversationReadKey) return;
  S.conversationReadKey = key;
  try {
    const result = await api('POST', '/api/notifications/read-conversation', { ticketId: ticket.id });
    applyOpenedNotifications(result);
    if (result.closureReviewPromoted && S.ticket?.id === ticket.id) {
      S.ticket = await api('GET', `/api/tickets/${ticket.id}`);
      renderTicketView();
      await loadTickets();
    }
  } catch (_) {
    if (S.conversationReadKey === key) S.conversationReadKey = '';
  }
}

async function openNotificationFromPopup(notification) {
  if (!notification) return;
  if (notification.type === 'missed_call') {
    await navigate('calls');
    return;
  }
  if (!notification.readAt) {
    try { await markNotificationsOpened([notification.id]); } catch (_) { /* keep notification available */ }
  }
  if (notification.ticketId) {
    await selectTicket(notification.ticketId);
    if (!notification.activityId) return;
    requestAnimationFrame(() => {
      const target = document.querySelector(`[data-msg-id="${notification.activityId}"], [data-activity-id="${notification.activityId}"]`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('activity-target');
        setTimeout(() => target.classList.remove('activity-target'), 2400);
      }
    });
  }
}

function showReplyNotificationPopup(notification) {
  const host = $('#replyNotificationPopups');
  if (!host || !notification) return;
  const el = document.createElement('div');
  el.className = 'reply-notification-popup';
  el.dataset.notificationId = String(notification.id);
  el.innerHTML = `
    <div><strong>${esc(notification.title)}</strong><p>${esc(notification.body || '')}</p></div>
    <button type="button" class="popup-dismiss" aria-label="Dismiss notification">×</button>
    <button type="button" class="btn ghost small popup-open" data-open-popup="${notification.id}">Open</button>`;
  host.appendChild(el);
  el.querySelector('.popup-dismiss').addEventListener('click', () => el.remove());
  el.querySelector('[data-open-popup]').addEventListener('click', () => {
    el.remove();
    openNotificationFromPopup(notification);
  });
  setTimeout(() => el.remove(), 8000);
}

function syncIncomingNotifications(data, showPopups) {
  const items = data.items || [];
  S.notifications = data;
  S.me.unreadNotifications = data.unread;
  renderTopbar();
  if (S.view === 'notifications') renderNotificationList();

  if (showPopups) {
    const popupTypes = new Set(['reply', 'mention', 'ticket_review', 'ticket_closed', 'missed_call']);
    for (const item of items) {
      if (!S.seenNotificationIds.has(item.id) && !item.readAt && popupTypes.has(item.type)) {
        showReplyNotificationPopup(item);
      }
    }
  }
  for (const item of items) S.seenNotificationIds.add(item.id);
}

function startReplyNotifications() {
  if (S.notificationEventSource) S.notificationEventSource.close();
  api('GET', '/api/notifications').then((data) => {
    syncIncomingNotifications(data, true);
  }).catch(() => {});

  const events = new EventSource(apiUrl('/api/notifications/stream'), { withCredentials: true });
  S.notificationEventSource = events;
  events.addEventListener('notification', (event) => {
    try {
      const notification = JSON.parse(event.data);
      if (S.seenNotificationIds.has(notification.id)) return;
      S.seenNotificationIds.add(notification.id);
      // Another operator may have created a ticket or added a reply: refresh shared views.
      scheduleBoardSync();
      const existing = (S.notifications.items || []).filter((n) => n.id !== notification.id);
      S.notifications.items = [notification, ...existing].slice(0, 50);
      S.notifications.unread = (S.notifications.unread || 0) + (notification.readAt ? 0 : 1);
      S.me.unreadNotifications = S.notifications.unread;
      renderTopbar();
      if (S.view === 'notifications') renderNotificationList();
      if (!notification.readAt && ['reply', 'mention', 'ticket_review', 'ticket_closed', 'missed_call'].includes(notification.type)) {
        showReplyNotificationPopup(notification);
      }
    } catch (_) { /* ignore malformed event */ }
  });
  events.addEventListener('call', (event) => {
    try {
      const payload = JSON.parse(event.data);
      CallManager.handleEvent(payload.event, payload);
    } catch (_) { /* ignore malformed event */ }
  });
  events.onerror = () => { /* browser reconnects automatically */ };
  startBoardSync();
  if (window.__nocPendingCallAction) {
    window.__nocSkipBrandIntro?.(); // opened from an incoming call: go straight to it
    const pending = window.__nocPendingCallAction;
    window.__nocPendingCallAction = null;
    CallManager.handleExternalAction(pending.action, pending.callId);
  }
}

function stopReplyNotifications() {
  if (S.notificationEventSource) {
    S.notificationEventSource.close();
    S.notificationEventSource = null;
  }
  stopBoardSync();
}

/* ============================================================
   Shared board live sync
   Every NOC operator shares the same ticket pool. Polling plus
   SSE-triggered refresh keeps the queue and open conversation
   current so operators see tickets/replies from colleagues
   without a manual reload.
   ============================================================ */

const BOARD_SYNC_INTERVAL = 15000;
let boardSyncTimer = null;
let boardSyncDebounce = null;
let boardSyncInFlight = false;
let boardVisibilityBound = false;
let lastBoardSyncAt = 0;

function scheduleBoardSync(delay = 1200) {
  if (!S.user) return;
  clearTimeout(boardSyncDebounce);
  boardSyncDebounce = setTimeout(() => { syncBoardSilently().catch(() => {}); }, delay);
}

// Refreshes the shared ticket queue. The open conversation already has its
// own 10s poller (startTicketPoll), so this only updates the board list.
async function syncBoardSilently() {
  if (!S.user || document.hidden || boardSyncInFlight) return;
  if (S.view !== 'tickets') return;
  boardSyncInFlight = true;
  try {
    await loadTickets();
    lastBoardSyncAt = Date.now();
  } catch (_) { /* transient network error; next tick retries */ }
  finally { boardSyncInFlight = false; }
}

function startBoardSync() {
  if (boardSyncTimer) clearInterval(boardSyncTimer);
  boardSyncTimer = setInterval(() => { syncBoardSilently().catch(() => {}); }, BOARD_SYNC_INTERVAL);
  if (!boardVisibilityBound) {
    boardVisibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && S.user && Date.now() - lastBoardSyncAt > 5000) {
        syncBoardSilently().catch(() => {});
      }
    });
  }
}

function stopBoardSync() {
  if (boardSyncTimer) { clearInterval(boardSyncTimer); boardSyncTimer = null; }
  clearTimeout(boardSyncDebounce);
}

function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove('hidden');
  document.body.classList.add('modal-open');
  const focusable = modal.querySelector('input:not([type="hidden"]), select, textarea, button');
  if (focusable) setTimeout(() => focusable.focus(), 0);
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.add('hidden');
  if (id === 'modalCamera') closeCamera();
  if (id === 'modalAttachmentViewer') {
    S.viewingAttachment = null;
    $('#attachmentViewerContent').innerHTML = '';
    $('#btnDownloadViewedAttachment').removeAttribute('href');
  }
  if (!$('.modal-backdrop:not(.hidden)')) document.body.classList.remove('modal-open');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { ok = false; }
    area.remove();
    return ok;
  }
}

/* ============================================================
   Authentication
   ============================================================ */

function showAuth() {
  $('#authView').classList.remove('hidden');
  $('#appView').classList.add('hidden');
  if (S.pollTimer) { clearInterval(S.pollTimer); S.pollTimer = null; }
  stopReplyNotifications();
  S.me = null;
  S.user = null;
}

function showLogin() {
  $('#loginForm').classList.remove('hidden');
  $('#setupForm').classList.add('hidden');
}

async function openSetup(token) {
  $('#loginForm').classList.add('hidden');
  $('#setupForm').classList.remove('hidden');
  $('#setupToken').value = token || '';
  const err = $('#setupError');
  err.classList.add('hidden');
  if (!token) return;
  try {
    const info = await api('GET', `/api/auth/setup/${encodeURIComponent(token)}`);
    if (info.valid) {
      $('#setupWho').textContent = `Activating ${info.name} (${info.email}). Choose a password to finish.`;
    } else {
      err.textContent = 'This setup link is invalid or has expired. Ask an administrator for a new one.';
      err.classList.remove('hidden');
    }
  } catch (_) { /* the form will report it on submit */ }
}

async function boot() {
  const params = new URLSearchParams(location.search);
  const setupToken = params.get('token');

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#loginError');
    err.classList.add('hidden');
    $('#loginSubmit').disabled = true;
    try {
      const me = await api('POST', '/api/auth/login', {
        email: $('#loginEmail').value.trim(),
        password: $('#loginPassword').value,
        rememberMe: Boolean(window.Capacitor?.isNativePlatform?.()),
      });
      $('#loginPassword').value = '';
      await enterApp(me);
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    } finally {
      $('#loginSubmit').disabled = false;
    }
  });

  $('#backToLogin').addEventListener('click', (e) => {
    e.preventDefault();
    history.replaceState(null, '', location.pathname === '/setup' ? '/' : location.pathname);
    showLogin();
  });

  // Show / hide the password while typing it (eye toggle).
  $('#toggleLoginPw').addEventListener('click', () => {
    const input = $('#loginPassword');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    const btn = $('#toggleLoginPw');
    btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    btn.title = show ? 'Hide password' : 'Show password';
    $('#pwEyeOpen').classList.toggle('hidden', show);
    $('#pwEyeOff').classList.toggle('hidden', !show);
    input.focus();
  });

  $('#setupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#setupError');
    err.classList.add('hidden');
    const password = $('#setupPassword').value;
    if (password !== $('#setupPassword2').value) {
      err.textContent = 'The passwords do not match';
      err.classList.remove('hidden');
      return;
    }
    try {
      await api('POST', '/api/auth/setup', { token: $('#setupToken').value.trim(), password });
      toast('Account activated. Sign in with your new password.');
      history.replaceState(null, '', '/');
      $('#loginEmail').value = '';
      showLogin();
    } catch (ex) {
      err.textContent = ex.message;
      err.classList.remove('hidden');
    }
  });

  try {
    const me = await api('GET', '/api/auth/me');
    await enterApp(me);
  } catch (_) {
    showAuth();
    if (setupToken) openSetup(setupToken);
    else showLogin();
  }
}

async function enterApp(me) {
  S.me = me;
  S.user = me.user;
  S.permissions = me.permissions;
  S.dcs = me.dataCentres;

  $('#authView').classList.add('hidden');
  $('#appView').classList.remove('hidden');

  renderTopbar();
  renderNav();

  // Role-based actions: creation buttons exist only for roles that may use them.
  $('#btnNewTicket').classList.toggle('hidden', !S.permissions.canCreateTickets);
  // Shift activity reports are for NOC operators, technicians and admins.
  $$('.js-open-report').forEach((btn) => btn.classList.toggle('hidden', !S.permissions.canGenerateReports));
  // Hourly inspection checklist and Daily Shift Report are Technician-only creation.
  $('#btnOpenInspection')?.classList.toggle('hidden', S.user?.role !== 'technician');
  $('#btnOpenDailyShift')?.classList.toggle('hidden', S.user?.role !== 'technician');
  // WhatsApp report sending is for NOC operators, technicians and administrators.
  $('#btnOpenWhatsApp')?.classList.toggle('hidden', !['admin', 'super_admin', 'noc_operator', 'technician'].includes(S.user?.role));
  $('#btnImport')?.classList.toggle('hidden', !S.permissions.isAdmin);

  applyTheme(document.documentElement.dataset.theme || 'dark', false);
  // Reopened after being swiped away from Recents: replay the opening
  // transition (native onTaskRemoved flag), unless this launch came from
  // a notification/call or the intro already played for this launch.
  if (!window.__nocPendingCallAction) {
    try {
      const launchState = await window.Capacitor?.Plugins?.NocAppUpdater?.getLaunchState?.();
      if (launchState?.taskRemoved) window.__nocPlayBrandIntro?.();
    } catch (_) { /* not a native launch */ }
  }
  await Promise.all([loadSettings(), loadUsersIfAllowed()]);
  if (!location.hash) history.replaceState({ view: 'dashboard' }, '', routeHash('dashboard'));
  await renderRouteFromLocation();
  startPolling();
  refreshMissedCallCount();
  initPullToRefresh();
  startReplyNotifications();
  checkAndroidUpdate();
  if (window.Capacitor?.isNativePlatform?.() && !androidUpdateTimer) {
    androidUpdateTimer = setInterval(checkAndroidUpdate, 60 * MINUTE);
  }
  setupNativePush().catch((error) => {
    console.error(`[push] Setup failed: ${error.status || 'native push unavailable'}`);
    nativePushReady = false;
  });
}

async function logout() {
  try {
    await removeNativePushDevice();
  } catch (_) {
    const push = window.Capacitor?.Plugins?.PushNotifications;
    try { await push?.unregister?.(); } catch (_) { /* local token removal is best-effort while offline */ }
    nativePushToken = '';
    try { localStorage.removeItem('noc-push-token'); } catch (_) { /* storage may be disabled */ }
  }
  try { await api('POST', '/api/auth/logout', {}); } catch (_) { /* ignore */ }
  try { await window.Capacitor?.Plugins?.NocAppUpdater?.clearSessionCookies?.(); } catch (_) { /* logout remains local if native cookies cannot be cleared */ }
  nativePushReady = false;
  S.me = null; S.user = null; S.permissions = {};
  S.androidUpdate = null;
  $('#androidUpdateBanner').classList.add('hidden');
  if (androidUpdateTimer) { clearInterval(androidUpdateTimer); androidUpdateTimer = null; }
  $('#loginEmail').value = '';
  showAuth();
  showLogin();
}

/* ---------- Shell rendering ---------- */

function renderThemePicker() {
  const host = $('#themeOptions');
  if (!host) return;
  const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const preference = document.documentElement.dataset.themePreference === 'system' ? 'system' : current;
  host.querySelectorAll('[data-theme-choice]').forEach((button) => {
    const selected = button.dataset.themeChoice === preference;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', selected ? 'true' : 'false');
    const marker = button.querySelector('.theme-current');
    if (marker) marker.textContent = selected ? 'Current' : '';
  });
}

function applyTheme(theme, persist = true) {
  const root = document.documentElement;
  const preference = theme === 'system' ? 'system' : 'user';
  const next = theme === 'system' ? systemTheme() : theme === 'light' ? 'light' : 'dark';
  root.dataset.theme = next;
  if (persist) {
    root.dataset.themePreference = preference;
    try {
      localStorage.setItem('noc-desk-theme-mode', preference === 'system' ? 'system' : next);
      localStorage.removeItem('noc-desk-theme');
    } catch (_) { /* storage may be disabled */ }
  }
  const icon = $('#themeIcon');
  const toggle = $('#btnTheme');
  if (icon) icon.textContent = next === 'light' ? '☀' : '☾';
  if (toggle) {
    const target = next === 'light' ? 'dark' : 'light';
    toggle.title = `Switch to ${target} theme`;
    toggle.setAttribute('aria-label', `Switch to ${target} theme`);
  }
  renderThemePicker();
}

try {
  const systemThemeQuery = window.matchMedia('(prefers-color-scheme: light)');
  const updateSystemTheme = (event) => {
    if (document.documentElement.dataset.themePreference === 'system') {
      applyTheme(event.matches ? 'light' : 'dark', false);
    }
  };
  if (systemThemeQuery.addEventListener) systemThemeQuery.addEventListener('change', updateSystemTheme);
  else systemThemeQuery.addListener(updateSystemTheme);
} catch (_) { /* system appearance is unavailable */ }

function renderTopbar() {
  const u = S.user;
  applyTheme(document.documentElement.dataset.theme || 'dark', false);
  $('#userChip').innerHTML = `
    <span class="user-avatar" aria-hidden="true">${esc(initials(u.name))}</span>
    <span><strong>${esc(u.name)}</strong> · ${esc(ROLE_LABELS[u.role] || u.role)}</span>`;
  $('#accountAvatar').textContent = initials(u.name);
  $('#accountName').textContent = u.name;
  $('#accountRole').textContent = ROLE_LABELS[u.role] || u.role;
  $('#quickUserName').textContent = u.name;
  $('#quickUserRole').textContent = ROLE_LABELS[u.role] || u.role;

  const avail = $('#btnAvailability');
  if (u.role === 'technician') {
    const onsite = isOnsite(u.availability);
    avail.classList.remove('hidden');
    avail.textContent = onsite ? 'ONSITE' : 'OFFSITE';
    avail.classList.toggle('avail-onsite', onsite);
    avail.classList.toggle('avail-offsite', !onsite);
    avail.setAttribute('aria-pressed', onsite ? 'true' : 'false');
    avail.title = `Currently ${onsite ? 'ONSITE' : 'OFFSITE'} · click to switch`;
  } else {
    avail.classList.add('hidden');
  }

  const count = S.me.unreadNotifications || 0;
  $('#notifCount').textContent = count;
  $('#notifCount').classList.toggle('hidden', count === 0);
  $('#quickNotifCount').textContent = count;
  $('#quickNotifCount').classList.toggle('hidden', count === 0);
  $('#quickThemeIcon').textContent = document.documentElement.dataset.theme === 'light' ? '☀' : '☾';
}

const NAV_ITEMS = () => {
  const isAdmin = S.permissions.isAdmin;
  const noTicketAccess = S.permissions.hasNoTicketAccess;
  const items = [
    { section: 'Operations' },
    { view: 'dashboard', label: 'Dashboard', icon: '▦' },
    ...(noTicketAccess ? [] : [{ view: 'tickets', label: 'Tickets', icon: '▤' }]),
    ...(isAdmin ? [
      { section: 'Administration' },
      { view: 'users', label: 'NOC users', icon: '☰' },
      { view: 'data-centres', label: 'Data centres', icon: '◫' },
      { view: 'audit', label: 'Audit log', icon: '◷' },
      { view: 'settings', label: 'Settings', icon: '⚙' },
      { view: 'calls', label: 'Calls', icon: '📞', badge: S.missedCallCount || 0 },
    ] : [{ section: 'You' }, { view: 'settings', label: 'Account', icon: '⚙' }, { view: 'calls', label: 'Calls', icon: '📞', badge: S.missedCallCount || 0 }]),
    { view: 'notifications', label: 'Notifications', icon: '✉', badge: S.notifications.unread },
  ];
  return items;
};

function renderNav() {
  const nav = $('#sideNav');
  nav.innerHTML = NAV_ITEMS().map((item) => {
    if (item.section) return `<div class="nav-section">${esc(item.section)}</div>`;
    const active = S.view === item.view || (S.view === 'ticket' && item.view === 'tickets');
    return `<button type="button" class="nav-item ${active ? 'active' : ''}" data-view="${item.view}">
      <span class="nav-icon" aria-hidden="true">${item.icon}</span>${esc(item.label)}
      ${item.badge ? `<span class="nav-badge">${item.badge}</span>` : ''}
    </button>`;
  }).join('');
}

/* ---------- Router ---------- */

const ROUTE_VIEWS = new Set(['dashboard', 'tickets', 'ticket', 'sla', 'users', 'technicians', 'my-data-centres', 'data-centres', 'audit', 'settings', 'notifications', 'calls']);

function routeFromLocation() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, query = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean);
  const first = parts[0] || 'dashboard';
  const view = ROUTE_VIEWS.has(first) ? first : 'dashboard';
  return { view, id: view === 'ticket' ? Number(parts[1]) : null, params: new URLSearchParams(query) };
}

function routeHash(view, { id, params } = {}) {
  const query = params && params.toString();
  return `#/${view}${view === 'ticket' && id ? `/${encodeURIComponent(id)}` : ''}${query ? `?${query}` : ''}`;
}

function routeParamsFor(view) {
  const params = new URLSearchParams();
  if (view === 'tickets' || view === 'ticket') {
    for (const [key, value] of Object.entries({ ...S.filters, sort: S.sort.key, dir: S.sort.dir })) {
      if (value) params.set(key, value);
    }
  } else if (view === 'users') {
    for (const [key, value] of Object.entries({ search: S.userFilters.search, role: S.userFilters.role, dc: S.userFilters.dc, status: S.userFilters.status, availability: S.userFilters.availability })) {
      if (value) params.set(key, value);
    }
    if (S.userFilters.page > 1) params.set('page', S.userFilters.page);
  } else if (view === 'audit') {
    if (S.auditFilters.search) params.set('search', S.auditFilters.search);
    if (S.auditFilters.entity) params.set('entity', S.auditFilters.entity);
  } else if (view === 'alarms' && S.alarmAllDataCentres) {
    params.set('all', '1');
  } else if (view === 'alarms' && S.alarmDcId) {
    params.set('dc', S.alarmDcId);
  }
  return params;
}

function applyRouteParams(route) {
  if (route.view === 'tickets' || route.view === 'ticket') {
    const p = route.params;
    S.filters = {
      search: p.get('search') || '', status: p.get('status') || '', severity: p.get('severity') || '',
      site: p.get('site') || '', assignee: p.get('assignee') || '', resolved: p.get('resolved') || '',
      excludeClosed: p.get('excludeClosed') || '', unassigned: p.get('unassigned') || '',
    };
    S.sort = { key: p.get('sort') || 'created', dir: p.get('dir') === 'asc' ? 'asc' : 'desc' };
  } else if (route.view === 'users') {
    const p = route.params;
    S.userFilters = {
      ...S.userFilters,
      search: p.get('search') || '', role: p.get('role') || '', dc: p.get('dc') || '',
      status: p.get('status') || '', availability: p.get('availability') || '',
      page: Math.max(1, Number(p.get('page')) || 1),
    };
  } else if (route.view === 'audit') {
    S.auditFilters = { search: route.params.get('search') || '', entity: route.params.get('entity') || '' };
  } else if (route.view === 'alarms') {
    S.alarmAllDataCentres = route.params.get('all') === '1';
    S.alarmDcId = route.params.get('dc') || '';
  }
}

function persistCurrentRoute() {
  const route = routeFromLocation();
  const id = route.view === 'ticket' ? route.id : null;
  history.replaceState({ view: route.view }, '', routeHash(route.view, { id, params: routeParamsFor(route.view) }));
}

async function renderRouteFromLocation() {
  if (!S.user) return;
  const route = routeFromLocation();
  applyRouteParams(route);
  let view = route.view;
  if (S.permissions.hasNoTicketAccess && ['tickets', 'ticket'].includes(view)) view = 'dashboard';
  if (view === 'users' && !S.permissions.canManageUsers) view = 'dashboard';
  if (view === 'technicians' && !(S.permissions.isOperator || S.permissions.isAdmin)) view = 'dashboard';
  if (view === 'my-data-centres' && !(S.permissions.isOperator || S.permissions.isAdmin)) view = 'dashboard';
  if (view !== route.view) {
    toast('You do not have access to that section');
    history.replaceState({ view }, '', routeHash(view));
  }

  if (view !== 'ticket') stopTicketPoll();
  S.view = view;
  $$('.view').forEach((el) => el.classList.add('hidden'));
  const target = document.getElementById(`view-${view}`);
  if (target) target.classList.remove('hidden');
  renderNav();
  try {
    if (view === 'dashboard') await renderDashboard();
    else if (view === 'tickets') await openTicketsView();
    else if (view === 'ticket') {
      if (!route.id || !Number.isInteger(route.id)) throw new Error('Invalid ticket link');
      S.ticket = await api('GET', `/api/tickets/${route.id}`);
      renderTicketView();
      startTicketPoll();
    } else if (view === 'sla') await renderSlaPerformanceView();
    else if (view === 'users') await renderUsersView();
    else if (view === 'technicians') await renderTechniciansView();
    else if (view === 'my-data-centres') await renderMyDataCentresView();
    else if (view === 'data-centres') await renderDcsView();
    else if (view === 'audit') await renderAuditView();
    else if (view === 'settings') await renderSettingsView();
    else if (view === 'notifications') await renderNotificationsView();
    else if (view === 'calls') await renderCallsView();
  } catch (ex) {
    if (ex.status === 403) {
      toast('You do not have access to that section');
      if (view !== 'dashboard') await navigate('dashboard', { replace: true });
    } else toast(ex.message);
  }
}

async function navigate(view, options = {}) {
  if (!ROUTE_VIEWS.has(view)) return;
  if (options.ticketFilters) S.filters = { ...S.filters, ...options.ticketFilters };
  if (options.userFilters) S.userFilters = { ...S.userFilters, ...options.userFilters };
  if (options.allDataCentres !== undefined) S.alarmAllDataCentres = options.allDataCentres;
  if (options.dataCentreId !== undefined) S.alarmDcId = options.dataCentreId;
  const params = routeParamsFor(view);
  const hash = routeHash(view, { id: options.id, params });
  if (options.replace) history.replaceState({ view }, '', hash);
  else history.pushState({ view }, '', hash);
  await renderRouteFromLocation();
}

/* ---------- Polling (notifications + alarms) ---------- */

function startPolling() {
  if (S.pollTimer) clearInterval(S.pollTimer);
  S.pollTimer = setInterval(async () => {
    if (!S.user) return;
    try {
      const n = await api('GET', '/api/notifications');
      syncIncomingNotifications(n, true);
      if (S.view === 'alarms') await loadAlarms({ silent: true });
      await refreshMissedCallCount();
    } catch (_) { /* keep polling quiet */ }
  }, 3000);
}

/* ---------- Pull / scroll-up to refresh ---------- */
/* Touch: pull down while at the top of the page. Mouse wheel: scroll up
   while already at the very top. Runs in the browser, the Android WebView
   shell and the Capacitor APK (android-web is generated from these files). */

let pullRefreshIndicator = null;
let pullRefreshBusy = false;
let pullRefreshLastAt = 0;

function pullRefreshAvailable() {
  if (!S.user || pullRefreshBusy) return false;
  if (window.CallManager && window.CallManager.current) return false; // never refresh mid-call
  if (Date.now() - pullRefreshLastAt < 3000) return false;
  const appView = $('#appView');
  if (!appView || appView.classList.contains('hidden')) return false;
  if (document.querySelector('.modal-backdrop:not(.hidden)')) return false;
  return true;
}

function pullRefreshIndicatorEl() {
  if (!pullRefreshIndicator) {
    pullRefreshIndicator = document.createElement('div');
    pullRefreshIndicator.className = 'pull-refresh-indicator';
    pullRefreshIndicator.innerHTML = '<span class="pull-refresh-arrow"></span><span class="pull-refresh-label">Pull to refresh</span>';
    document.body.appendChild(pullRefreshIndicator);
  }
  return pullRefreshIndicator;
}

function setPullRefreshIndicator(distance, armed) {
  const el = pullRefreshIndicatorEl();
  const shown = Math.min(Math.max(distance, 0), 80);
  el.style.transform = `translate(-50%, ${shown - 56}px)`;
  el.classList.toggle('visible', shown > 8);
  el.classList.toggle('armed', Boolean(armed));
  el.querySelector('.pull-refresh-label').textContent = armed ? 'Release to refresh' : 'Pull to refresh';
}

function hidePullRefreshIndicator() {
  if (pullRefreshIndicator) pullRefreshIndicator.classList.remove('visible', 'armed', 'spinning');
}

async function refreshCurrentView() {
  if (!pullRefreshAvailable()) return false;
  pullRefreshBusy = true;
  pullRefreshLastAt = Date.now();
  const el = pullRefreshIndicatorEl();
  el.classList.add('visible', 'spinning');
  el.style.transform = 'translate(-50%, 12px)';
  el.querySelector('.pull-refresh-label').textContent = 'Refreshing…';
  // Reload the current page in place (same page, with the reveal transition).
  try { sessionStorage.setItem('noc-desk-page-reveal-once', '1'); } catch (_) {}
  window.location.reload();
  return true;
}

function initPullToRefresh() {
  if (window.__pullToRefreshInit) return;
  window.__pullToRefreshInit = true;
  const THRESHOLD = 72; // px of pull needed to arm a refresh
  let startY = null;
  let pulling = false;

  document.addEventListener('touchstart', (event) => {
    pulling = false;
    startY = null;
    if (!pullRefreshAvailable()) return;
    if (window.scrollY > 0) return;
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    startY = touch.clientY;
  }, { passive: true });

  document.addEventListener('touchmove', (event) => {
    if (startY === null || pullRefreshBusy) return;
    const touch = event.touches && event.touches[0];
    if (!touch) return;
    const distance = touch.clientY - startY;
    if (distance <= 0 || window.scrollY > 0) { setPullRefreshIndicator(0, false); return; }
    pulling = true;
    setPullRefreshIndicator(distance * 0.6, distance >= THRESHOLD);
  }, { passive: true });

  document.addEventListener('touchend', () => {
    const wasPulling = pulling;
    const armed = pullRefreshIndicator && pullRefreshIndicator.classList.contains('armed');
    pulling = false;
    startY = null;
    if (!wasPulling) return;
    if (armed) refreshCurrentView();
    else hidePullRefreshIndicator();
  }, { passive: true });
  document.addEventListener('touchcancel', () => {
    pulling = false;
    startY = null;
    hidePullRefreshIndicator();
  }, { passive: true });

  // Desktop: repeated scroll-up at the very top (mouse wheel) refreshes.
  let wheelAccum = 0;
  let wheelWindowAt = 0;
  document.addEventListener('wheel', (event) => {
    if (!pullRefreshAvailable()) { wheelAccum = 0; return; }
    if (window.scrollY > 0 || event.deltaY >= 0) { wheelAccum = 0; return; }
    const now = Date.now();
    if (now - wheelWindowAt > 1000) { wheelAccum = 0; wheelWindowAt = now; }
    wheelAccum += -event.deltaY;
    setPullRefreshIndicator(Math.min(wheelAccum / 4, 80), wheelAccum >= 350);
    if (wheelAccum >= 350) {
      wheelAccum = 0;
      refreshCurrentView();
    }
  }, { passive: true });
}

/* ---------- Voice calls (WebRTC audio, signalling over SSE) ---------- */
/* One-to-one calls between users who can see the same ticket conversation.
   Media is peer-to-peer WebRTC (STUN/TURN from /api/calls/ice-servers);
   the server only relays SDP/ICE signalling and logs call metadata.
   Audio is never recorded. */

const CallManager = {
  current: null, // { callId, role, otherId, otherName, ticketId, ticketNumber, pc, localStream, startedAt, answeredAt, timerId, pendingSignals, pendingCandidates, remoteSet, muted, cleaned }
  ringAudioCtx: null,
  ringInterval: null,

  ensureUi() {
    if ($('#callOverlay')) return $('#callOverlay');
    const wrap = document.createElement('div');
    wrap.id = 'callOverlay';
    wrap.className = 'call-overlay hidden';
    wrap.innerHTML = `
      <audio id="callRemoteAudio" autoplay playsinline></audio>
      <div class="call-card">
        <div class="user-avatar call-avatar" id="callAvatar">?</div>
        <div class="call-name" id="callName">Call</div>
        <div class="call-sub" id="callSub"></div>
        <div class="call-status" id="callStatus">Calling…</div>
        <div class="call-timer hidden" id="callTimer">00:00</div>
        <div class="call-actions" id="callActions">
          <button type="button" class="btn call-btn danger hidden" id="callDeclineBtn">Decline</button>
          <button type="button" class="btn call-btn primary hidden" id="callAcceptBtn">Accept</button>
          <button type="button" class="btn call-btn ghost hidden" id="callMuteBtn">Mute</button>
          <button type="button" class="btn call-btn ghost hidden" id="callSpeakerBtn">Speaker</button>
          <button type="button" class="btn call-btn danger hidden" id="callEndBtn">End call</button>
        </div>
        <div class="call-note" id="callNote">Microphone is only requested when you start or accept a call.</div>
      </div>`;
    document.body.appendChild(wrap);
    $('#callAcceptBtn').addEventListener('click', () => CallManager.acceptIncoming());
    $('#callDeclineBtn').addEventListener('click', () => CallManager.declineIncoming());
    $('#callEndBtn').addEventListener('click', () => CallManager.endCall('local'));
    $('#callMuteBtn').addEventListener('click', () => CallManager.toggleMute());
    $('#callSpeakerBtn').addEventListener('click', () => CallManager.cycleSpeaker());
    return wrap;
  },

  setStatus(text, subText) {
    const el = $('#callStatus');
    if (el) el.textContent = text;
    if (subText !== undefined) { const s = $('#callSub'); if (s) s.textContent = subText; }
  },

  showButtons({ accept = false, decline = false, mute = false, speaker = false, end = false } = {}) {
    const toggle = (sel, on) => { const el = $(sel); if (el) el.classList.toggle('hidden', !on); };
    toggle('#callAcceptBtn', accept);
    toggle('#callDeclineBtn', decline);
    toggle('#callMuteBtn', mute);
    toggle('#callSpeakerBtn', speaker);
    toggle('#callEndBtn', end);
  },

  showOverlay() { this.ensureUi().classList.remove('hidden'); },
  hideOverlay() { const el = $('#callOverlay'); if (el) el.classList.add('hidden'); },

  startRingTone() {
    try {
      if (navigator.vibrate) navigator.vibrate([400, 200, 400, 1000]);
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.stopRingTone();
      this.ringAudioCtx = new Ctx();
      const beep = () => {
        if (!this.ringAudioCtx) return;
        const t = this.ringAudioCtx.currentTime;
        [0, 0.35].forEach((offset) => {
          const osc = this.ringAudioCtx.createOscillator();
          const gain = this.ringAudioCtx.createGain();
          osc.frequency.value = 440;
          gain.gain.setValueAtTime(0.0001, t + offset);
          gain.gain.exponentialRampToValueAtTime(0.08, t + offset + 0.03);
          gain.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.28);
          osc.connect(gain).connect(this.ringAudioCtx.destination);
          osc.start(t + offset);
          osc.stop(t + offset + 0.3);
        });
      };
      beep();
      this.ringInterval = setInterval(beep, 2000);
    } catch (_) { /* ringtone is best-effort */ }
  },

  stopRingTone() {
    if (this.ringInterval) clearInterval(this.ringInterval);
    this.ringInterval = null;
    if (this.ringAudioCtx) {
      this.ringAudioCtx.close().catch(() => {});
      this.ringAudioCtx = null;
    }
    if (navigator.vibrate) navigator.vibrate(0);
  },

  async getIceServers() {
    try {
      const data = await api('GET', '/api/calls/ice-servers');
      return (data && data.iceServers) || [];
    } catch (_) {
      return [{ urls: 'stun:stun.cloudflare.com:3478' }];
    }
  },

  async getLocalAudio() {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  },

  setupPeerConnection(call) {
    const audioEl = $('#callRemoteAudio');
    call.pc = new RTCPeerConnection({ iceServers: call.iceServers, bundlePolicy: 'max-bundle' });
    if (call.localStream) {
      call.localStream.getTracks().forEach((track) => call.pc.addTrack(track, call.localStream));
    }
    call.pc.ontrack = (event) => {
      if (audioEl && event.streams && event.streams[0]) audioEl.srcObject = event.streams[0];
      this.applySpeaker(call);
    };
    call.pc.onicecandidate = (event) => {
      if (event.candidate && call.callId) {
        this.signal(call.callId, 'candidate', event.candidate.toJSON());
      }
    };
    call.pc.oniceconnectionstatechange = () => {
      if (!this.current || this.current !== call) return;
      const state = call.pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') {
        this.setStatus(this.formatDuration(call));
        $('#callTimer')?.classList.remove('hidden');
        if (!call.answeredAt) call.answeredAt = Date.now();
        this.startTimer(call);
      } else if (state === 'disconnected') {
        this.setStatus('Reconnecting…');
      } else if (state === 'failed' && call.callId) {
        this.setStatus('Reconnecting…');
        this.restartIce(call).catch(() => {});
      }
    };
    return call.pc;
  },

  async restartIce(call) {
    if (!call.pc || call.cleaned) return;
    const offer = await call.pc.createOffer({ iceRestart: true });
    await call.pc.setLocalDescription(offer);
    await this.signal(call.callId, 'offer', call.pc.localDescription);
  },

  formatDuration(call) {
    const secs = call.answeredAt ? Math.floor((Date.now() - call.answeredAt) / 1000) : 0;
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    return `${mm}:${ss}`;
  },

  startTimer(call) {
    if (call.timerId) return;
    call.timerId = setInterval(() => {
      if (this.current !== call) return;
      const el = $('#callTimer');
      if (el) el.textContent = this.formatDuration(call);
      const status = $('#callStatus');
      if (status && !status.textContent.startsWith('Reconnecting')) status.textContent = this.formatDuration(call);
    }, 500);
  },

  signal(callId, kind, payload) {
    return api('POST', `/api/calls/${encodeURIComponent(callId)}/signal`, { kind, payload }).catch(() => {});
  },

  cleanup(call, { notifyServer = false } = {}) {
    if (!call || call.cleaned) return;
    call.cleaned = true;
    this.stopRingTone();
    if (call.timerId) clearInterval(call.timerId);
    if (call.ringUiTimer) clearTimeout(call.ringUiTimer);
    if (call.localStream) call.localStream.getTracks().forEach((t) => t.stop());
    if (call.pc) { try { call.pc.onicecandidate = null; call.pc.ontrack = null; call.pc.close(); } catch (_) {} }
    const audioEl = $('#callRemoteAudio');
    if (audioEl) { audioEl.srcObject = null; }
    if (this.current === call) this.current = null;
    this.hideOverlay();
    if (notifyServer && call.callId) {
      api('POST', `/api/calls/${encodeURIComponent(call.callId)}/end`, {}).catch(() => {});
    }
  },

  setOther(call, name, ticketNumber) {
    const avatar = $('#callAvatar');
    if (avatar) avatar.textContent = initials(name || '?');
    const nameEl = $('#callName');
    if (nameEl) nameEl.textContent = name || 'Call';
    const sub = $('#callSub');
    if (sub) sub.textContent = ticketNumber ? `Re: ${ticketNumber}` : '';
  },

  async startOutgoing({ userId, name, ticketId, ticketNumber }) {
    if (this.current) { toast('You are already in a call'); return; }
    if (!window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
      toast('Voice calls are not supported in this browser');
      return;
    }
    let localStream;
    try {
      localStream = await this.getLocalAudio();
    } catch (_) {
      toast('Microphone permission is needed to start a voice call');
      return;
    }
    const call = {
      callId: null, role: 'caller', otherId: userId, otherName: name,
      ticketId, ticketNumber, localStream, pc: null,
      answeredAt: null, timerId: null, pendingSignals: [], pendingCandidates: [], remoteSet: false,
      muted: false, cleaned: false, speakerIndex: 0, audioOutputs: [],
    };
    this.current = call;
    this.ensureUi();
    this.setOther(call, name, ticketNumber);
    this.setStatus('Calling…');
    $('#callTimer')?.classList.add('hidden');
    this.showButtons({ mute: true, speaker: true, end: true });
    this.showOverlay();
    if (navigator.vibrate) navigator.vibrate(200);
    try {
      call.iceServers = await this.getIceServers();
      this.setupPeerConnection(call);
      const created = await api('POST', '/api/calls', { calleeId: userId, ticketId });
      if (created.status === 'busy') {
        this.setStatus('Busy');
        toast(`${name} is busy`);
        setTimeout(() => this.cleanup(call), 1200);
        return;
      }
      call.callId = created.callId;
      if (created.calleeOnline === false) this.setStatus('Calling… (user appears offline)');
      const offer = await call.pc.createOffer();
      await call.pc.setLocalDescription(offer);
      await this.signal(call.callId, 'offer', call.pc.localDescription);
      call.ringUiTimer = setTimeout(() => {
        if (this.current === call && !call.answeredAt) {
          this.setStatus('No answer');
          toast('No answer');
          setTimeout(() => this.cleanup(call, { notifyServer: true }), 1000);
        }
      }, 46000);
    } catch (ex) {
      toast(ex.message || 'Could not start the call');
      this.cleanup(call);
    }
  },

  handleIncoming(payload) {
    if (this.current) return; // server reports busy to the caller
    this.ensureUi();
    const call = {
      callId: payload.callId, role: 'callee', otherId: payload.callerId, otherName: payload.callerName,
      ticketId: payload.ticketId, ticketNumber: payload.ticketNumber,
      localStream: null, pc: null, answeredAt: null, timerId: null,
      pendingSignals: [], pendingCandidates: [], remoteSet: false,
      muted: false, cleaned: false, speakerIndex: 0, audioOutputs: [],
    };
    this.current = call;
    this.setOther(call, payload.callerName, payload.ticketNumber);
    this.setStatus('Incoming call…');
    $('#callTimer')?.classList.add('hidden');
    this.showButtons({ accept: true, decline: true });
    this.showOverlay();
    this.startRingTone();
    call.ringUiTimer = setTimeout(() => {
      if (this.current === call) {
        this.setStatus('Missed call');
        setTimeout(() => this.cleanup(call), 1000);
      }
    }, 46000);
  },

  async acceptIncoming() {
    const call = this.current;
    if (!call || call.role !== 'callee' || call.cleaned) return;
    this.stopRingTone();
    let localStream;
    try {
      localStream = await this.getLocalAudio();
    } catch (_) {
      toast('Microphone permission is needed to answer the call');
      return;
    }
    call.localStream = localStream;
    try {
      await api('POST', `/api/calls/${encodeURIComponent(call.callId)}/accept`, {});
    } catch (ex) {
      toast(ex.message || 'Could not accept the call');
      this.cleanup(call);
      return;
    }
    this.setStatus('Connecting…');
    this.showButtons({ mute: true, speaker: true, end: true });
    try {
      call.iceServers = await this.getIceServers();
      this.setupPeerConnection(call);
      if (navigator.vibrate) navigator.vibrate(150);
      await this.flushPendingSignals(call);
    } catch (ex) {
      toast(ex.message || 'Could not connect the call');
      this.cleanup(call, { notifyServer: true });
    }
  },

  async declineIncoming() {
    const call = this.current;
    if (!call || call.role !== 'callee') return;
    this.stopRingTone();
    try { await api('POST', `/api/calls/${encodeURIComponent(call.callId)}/decline`, {}); } catch (_) {}
    this.cleanup(call);
    toast('Call declined');
  },

  endCall(reason) {
    const call = this.current;
    if (!call) return;
    this.cleanup(call, { notifyServer: true });
  },

  async flushPendingSignals(call) {
    const queued = call.pendingSignals.splice(0, call.pendingSignals.length);
    for (const item of queued) {
      await this.applySignal(call, item.kind, item.payload); // eslint-disable-line no-await-in-loop
    }
  },

  async applySignal(call, kind, payload) {
    if (!call.pc) { call.pendingSignals.push({ kind, payload }); return; }
    try {
      if (kind === 'offer') {
        await call.pc.setRemoteDescription(payload);
        call.remoteSet = true;
        await this.flushCandidates(call);
        if (call.role === 'callee') {
          const answer = await call.pc.createAnswer();
          await call.pc.setLocalDescription(answer);
          await this.signal(call.callId, 'answer', call.pc.localDescription);
        }
      } else if (kind === 'answer') {
        await call.pc.setRemoteDescription(payload);
        call.remoteSet = true;
        await this.flushCandidates(call);
      } else if (kind === 'candidate') {
        if (call.remoteSet) await call.pc.addIceCandidate(payload);
        else call.pendingCandidates.push(payload);
      }
    } catch (_) { /* signalling races are tolerated; ICE restart recovers */ }
  },

  async flushCandidates(call) {
    const queued = call.pendingCandidates.splice(0, call.pendingCandidates.length);
    for (const candidate of queued) {
      try { await call.pc.addIceCandidate(candidate); } catch (_) {} // eslint-disable-line no-await-in-loop
    }
  },

  handleSignalEvent(payload) {
    const call = this.current;
    if (!call || payload.callId !== call.callId) return;
    if (!call.pc || (payload.kind === 'offer' && call.role === 'callee' && !call.localStream)) {
      call.pendingSignals.push({ kind: payload.kind, payload: payload.payload });
      return;
    }
    this.applySignal(call, payload.kind, payload.payload);
  },

  handleEvent(event, payload) {
    if (event === 'incoming_call') { this.handleIncoming(payload); return; }
    if (event === 'signal') { this.handleSignalEvent(payload); return; }
    const call = this.current;
    if (!call || payload.callId !== call.callId) return;
    if (event === 'accepted') {
      this.setStatus('Connecting…');
      return;
    }
    if (event === 'declined') {
      this.setStatus('Declined');
      toast(`${call.otherName} declined the call`);
      setTimeout(() => this.cleanup(call), 1200);
      return;
    }
    if (event === 'busy') {
      this.setStatus('Busy');
      toast(`${call.otherName} is busy`);
      setTimeout(() => this.cleanup(call), 1200);
      return;
    }
    if (event === 'ended') {
      const wasRinging = !call.answeredAt;
      if (payload.status === 'cancelled' || payload.status === 'missed') {
        this.setStatus('Missed call');
      } else if (wasRinging) {
        this.setStatus('Call ended');
      } else {
        this.setStatus('Call ended');
      }
      setTimeout(() => this.cleanup(call), 1200);
    }
  },

  toggleMute() {
    const call = this.current;
    if (!call || !call.localStream) return;
    call.muted = !call.muted;
    call.localStream.getTracks().forEach((track) => { track.enabled = !call.muted; });
    const btn = $('#callMuteBtn');
    if (btn) btn.textContent = call.muted ? 'Unmute' : 'Mute';
    btn?.classList.toggle('off', call.muted);
  },

  async cycleSpeaker() {
    const call = this.current;
    if (!call) return;
    const audioEl = $('#callRemoteAudio');
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
      call.audioOutputs = devices;
      if (!devices.length || !audioEl || typeof audioEl.setSinkId !== 'function') {
        toast('Speaker selection is not available on this device');
        return;
      }
      call.speakerIndex = (call.speakerIndex + 1) % (devices.length + 1);
      const device = devices[call.speakerIndex - 1] || null;
      await audioEl.setSinkId(device ? device.deviceId : '');
      const btn = $('#callSpeakerBtn');
      if (btn) btn.textContent = device ? `Speaker: ${(device.label || 'Device').slice(0, 18)}` : 'Speaker: Default';
      toast(device ? `Audio: ${device.label || 'output device'}` : 'Audio: default speaker');
    } catch (_) {
      toast('Could not change the audio output');
    }
  },

  async applySpeaker(call) {
    const audioEl = $('#callRemoteAudio');
    if (!audioEl || typeof audioEl.setSinkId !== 'function') return;
    const device = call.audioOutputs && call.audioOutputs[call.speakerIndex - 1];
    if (device && device.deviceId) {
      try { await audioEl.setSinkId(device.deviceId); } catch (_) {}
    }
  },

  // Called from native Android (incoming-call screen Accept/Decline buttons).
  async handleExternalAction(action, callId) {
    if (!action || !callId) return;
    const call = this.current;
    if (call && call.callId === callId && call.role === 'callee') {
      if (action === 'accept') return this.acceptIncoming();
      if (action === 'decline') return this.declineIncoming();
      return undefined;
    }
    try {
      const details = await api('GET', `/api/calls/${encodeURIComponent(callId)}`);
      if (details.status !== 'ringing') return;
      this.handleIncoming({
        callId: details.id, callerId: details.callerId, callerName: details.callerName,
        ticketId: details.ticketId, ticketNumber: details.ticketNumber,
      });
      if (action === 'accept') return this.acceptIncoming();
      if (action === 'decline') return this.declineIncoming();
    } catch (_) { /* call already ended */ }
    return undefined;
  },
};

function startOutgoingCall(userId, name) {
  const ticket = S.ticket;
  if (!ticket) return;
  CallManager.startOutgoing({ userId, name, ticketId: ticket.id, ticketNumber: ticket.number });
}

window.CallManager = CallManager;

window.__nocHandleNativeCallAction = (detail) => {
  try {
    window.__nocSkipBrandIntro?.();
    const data = detail && detail.callId ? detail : window.__nocPendingCallAction;
    if (data) CallManager.handleExternalAction(data.action, data.callId);
  } catch (_) {}
};

/* ============================================================
   Data loaders
   ============================================================ */

async function loadSettings() {
  S.settings = await api('GET', '/api/settings');
}

async function loadUsersIfAllowed() {
  if (!S.permissions.canManageUsers) return;
  S.users = await api('GET', '/api/users');
}

async function refreshDcs() {
  S.dcs = await api('GET', '/api/data-centres');
  populateDcSelects();
}

/* ============================================================
   Dashboard
   ============================================================ */

function ticketsByDcCard(rows) {
  return `
    <section class="dash-card wide-3">
      <div class="dash-card-head"><h2>Tickets by data centre</h2><span class="muted">${rows.length} sites</span></div>
      <div class="dash-card-body">
        <table class="mini-table">
          <thead><tr><th>Data centre</th><th class="num">Open</th><th class="num">Total</th></tr></thead>
          <tbody>${rows.map((dc) => `
            <tr><td>${esc(dc.name)} <span class="small-note">${esc(dc.code)}</span></td>
            <td class="num">${dc.open}</td><td class="num">${dc.total}</td></tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>`;
}

async function renderDashboard() {
  const data = await api('GET', '/api/dashboard');
  const slaPerformance = await api('GET', '/api/sla-performance');
  S.dashboard = data;
  S.slaPerformance = slaPerformance;
  const isAdmin = S.permissions.isAdmin;
  const isTech = S.permissions.isTechnician;

  $('#dashTitle').textContent = `Welcome, ${S.user.name.split(' ')[0]}`;
  $('#dashSub').textContent = isAdmin
    ? 'System-wide overview across all data centres.'
    : S.permissions.isManagement
      ? 'Read-only view of tickets across all data centres.'
      : S.permissions.hasNoTicketAccess
        ? 'Your access has not been configured yet.'
        : isTech
          ? 'Your assigned tickets and status.'
          : 'Your data centres and tickets.';

  const stat = (label, icon, value, hint, tone = '', action = null) => `
    <article class="stat ${tone} ${action ? 'clickable' : ''}" ${action ? `role="button" tabindex="0" data-dashboard-action="${esc(JSON.stringify(action))}" aria-label="${esc(`${label}: ${value}. Open matching list`)}"` : ''}>
      <div class="stat-top"><span>${esc(label)}</span><span class="stat-icon" aria-hidden="true">${icon}</span></div>
      <div class="stat-value">${value}</div>
      <div class="stat-hint">${esc(hint)}</div>
    </article>`;
  const allTicketFilters = { search: '', status: '', severity: '', site: '', assignee: '', resolved: '', excludeClosed: '', unassigned: '' };
  const ticketsAction = (ticketFilters) => ({ view: 'tickets', ticketFilters: { ...allTicketFilters, ...ticketFilters } });
  const usersAction = (userFilters) => ({ view: 'users', userFilters });
  const slaStat = () => {
    const pct = slaPerformance.summary.compliancePct;
    return stat('SLA Performance', '◷', pct == null ? '–' : `${pct}%`,
      `${slaPerformance.summary.met} of ${slaPerformance.summary.resolvedTotal} resolved within SLA`,
      pct != null && pct >= 90 ? 'ok' : '', { view: 'sla' });
  };

  let cards = '';
  let extras = '';

  if (isAdmin) {
    const t = data.totals;
    cards = [
      stat('Total tickets', '▤', t.tickets, `${t.open} open`, '', ticketsAction(allTicketFilters)),
      stat('Open tickets', '▣', t.open, 'Status: Open', '', ticketsAction({ status: 'Open' })),
      stat('Critical / Urgent', '⚠', t.critical, t.critical ? 'High-severity active' : 'No high-severity active', t.critical ? 'warn' : 'ok', ticketsAction({ severity: 'P1,P2', excludeClosed: '1' })),
      stat('Resolved tickets', '✓', t.resolved, 'Pending close or closed', 'ok', ticketsAction({ resolved: '1' })),
      stat('Active NOC users', '☰', t.users, 'Active NOC accounts', '', usersAction({ search: '', role: 'noc', dc: '', status: 'Active', availability: '', page: 1 })),
      stat('Technicians online', '◉', `${t.techniciansOnline}/${t.techniciansTotal}`, 'Available for assignment', '', usersAction({ search: '', role: 'technician', dc: '', status: 'Active', availability: 'ONSITE', page: 1 })),
      slaStat(),
    ].join('');

    extras = `
      <div class="dash-grid">
        ${ticketsByDcCard(data.ticketsByDc)}
        <section class="dash-card wide">
          <div class="dash-card-head"><h2>Recent activity</h2></div>
          <div class="dash-card-body">${activityFeed(data.recentActivity)}</div>
        </section>
      </div>`;
  } else if (S.permissions.isManagement) {
    const t = data.totals;
    cards = [
      stat('Total tickets', '▤', t.tickets, 'Read-only overview', '', ticketsAction(allTicketFilters)),
      stat('Open tickets', '▣', t.open, 'Status: Open', '', ticketsAction({ status: 'Open' })),
      stat('Critical / Urgent', '⚠', t.critical, 'Active high severity', t.critical ? 'warn' : 'ok', ticketsAction({ severity: 'P1,P2', excludeClosed: '1' })),
      stat('Resolved', '✓', t.resolved, 'Pending close or closed', 'ok', ticketsAction({ resolved: '1' })),
      slaStat(),
    ].join('');
    extras = `
      <div class="dash-grid">
        ${ticketsByDcCard(data.ticketsByDc)}
        <section class="dash-card wide">
          <div class="dash-card-head"><h2>Recent activity</h2></div>
          <div class="dash-card-body">${activityFeed(data.recentActivity)}</div>
        </section>
      </div>`;
  } else if (S.permissions.hasNoTicketAccess) {
    cards = '';
    extras = `
      <section class="dash-card">
        <div class="dash-card-head"><h2>Access not configured</h2></div>
        <div class="dash-card-body">
          <p class="muted">Your ${esc(ROLE_LABELS[S.user.role] || S.user.role)} account has no ticket access yet.
          An administrator must configure what your role can see.</p>
        </div>
      </section>`;
  } else if (S.permissions.isOperator) {
    const t = data.totals;
    cards = [
      stat('My data centres', '◫', t.dataCentres, 'Authorised sites', '', { view: 'my-data-centres' }),
      stat('Open tickets', '▣', t.openTickets, 'Status: Open at my data centres', '', ticketsAction({ status: 'Open' })),
      stat('Awaiting assignment', '◷', t.unassigned, t.unassigned ? 'Needs a technician' : 'All assigned', t.unassigned ? 'warn' : 'ok', ticketsAction({ status: 'Open', unassigned: '1' })),
      stat('Critical / Urgent', '⚠', t.critical, 'Active high severity', t.critical ? 'warn' : 'ok', ticketsAction({ severity: 'P1,P2', excludeClosed: '1' })),
      slaStat(),
      stat('Technicians available', '◉', t.availableTechnicians, 'Marked ONSITE', '', { view: 'technicians' }),
    ].join('');

    extras = `
      <div class="dash-grid">
        <section class="dash-card wide-3">
          <div class="dash-card-head"><h2>My data centres</h2></div>
          <div class="dash-card-body">
            <table class="mini-table">
              <thead><tr><th>Data centre</th><th class="num">Open</th><th class="num">Techs onsite</th></tr></thead>
              <tbody>${data.dataCentres.map((dc) => `
                <tr><td>${esc(dc.name)}</td>
                <td class="num">${dc.openTickets}</td><td class="num">${dc.availableTechnicians}/${dc.technicians}</td></tr>`).join('')
                || '<tr><td colspan="3" class="muted">No data centres assigned yet. Ask an administrator.</td></tr>'}
              </tbody>
            </table>
          </div>
        </section>

        <section class="dash-card wide">
          <div class="dash-card-head"><h2>Recent activity</h2></div>
          <div class="dash-card-body">${activityFeed(data.recentActivity)}</div>
        </section>
      </div>`;
  } else {
    const t = data.totals;
    cards = [
      stat('My tickets', '▤', t.assigned, 'Assigned to me', '', ticketsAction(allTicketFilters)),
      stat('Open', '◷', t.open, 'Needs work', t.open ? 'warn' : '', ticketsAction({ status: 'Open' })),
      stat('Pending close', '◔', t.pendingClose, 'Awaiting closure', '', ticketsAction({ status: 'Pending close' })),
      stat('Pending reminder', '◑', t.pendingReminder, 'Parked with a reminder', '', ticketsAction({ status: 'Pending reminder' })),
      stat('Resolved', '✓', t.resolved, 'Pending close or closed', 'ok', ticketsAction({ resolved: '1' })),
      stat('Critical', '⚠', t.critical, 'Critical or Urgent assigned to me', t.critical ? 'warn' : '', ticketsAction({ severity: 'P1,P2', excludeClosed: '1' })),
    ].join('');

    extras = `
      <div class="dash-grid">
        <section class="dash-card">
          <div class="dash-card-head"><h2>My status</h2></div>
          <div class="dash-card-body">
            <div class="aiva-status-line">
              <span class="status-dot ${availClass(data.availability)}">${esc(availLabel(data.availability))}</span>
              <span class="small-note">Set yourself ONSITE when you are at the data centre and can take new assignments.</span>
            </div>
          </div>
        </section>
        <section class="dash-card wide">
          <div class="dash-card-head"><h2>My data centres</h2></div>
          <div class="dash-card-body">
            ${data.dataCentres.length
              ? `<div class="check-grid">${data.dataCentres.map((dc) => `<span class="chip">${esc(dc.name)}</span>`).join('')}</div>`
              : '<p class="muted">No data centre assigned yet. Ask an administrator.</p>'}
          </div>
        </section>
      </div>`;
  }

  $('#dashContent').innerHTML = `<section class="stats">${cards}</section>${extras}`;
}

async function renderSlaPerformanceView() {
  const data = await api('GET', '/api/sla-performance');
  S.slaPerformance = data;
  const summary = data.summary;
  $('#slaPerformanceSummary').innerHTML = `
    <div class="sla-summary-stats">
      <div><span>Compliance</span><strong>${summary.compliancePct == null ? '–' : `${summary.compliancePct}%`}</strong></div>
      <div><span>Within target</span><strong>${summary.met} / ${summary.resolvedTotal}</strong></div>
      <div><span>Average resolution</span><strong>${summary.mttrMinutes == null ? '–' : fmtDur(summary.mttrMinutes * MINUTE)}</strong></div>
    </div>`;
  $('#slaSeverityRows').innerHTML = data.bySeverity.map((row) => `
    <tr><td><span class="sev ${sevClass(row.severity)}">${esc(row.label)}</span></td>
      <td class="center">${row.resolved}</td><td class="center">${row.met}</td>
      <td class="center">${row.compliancePct == null ? '–' : `${row.compliancePct}%`}</td>
      <td class="center">${row.targetMinutes == null ? '–' : fmtDur(row.targetMinutes * MINUTE)}</td></tr>`).join('');
  $('#slaTicketRows').innerHTML = data.tickets.length ? data.tickets.map((ticket) => `
    <tr data-sla-ticket="${ticket.id}" tabindex="0" role="link">
      <td class="tid">${esc(ticket.number)}</td><td>${esc(ticket.title)}</td><td>${esc(ticket.dataCentreName)}</td>
      <td><span class="sev ${sevClass(ticket.severity)}">${esc(sevLabel(ticket.severity))}</span></td>
      <td class="center">${fmtDur(ticket.durationMinutes * MINUTE)}</td>
      <td class="center">${ticket.targetMinutes == null ? '–' : fmtDur(ticket.targetMinutes * MINUTE)}</td>
      <td class="center"><span class="chip ${ticket.withinSla ? 'chip-role-technician' : 'chip-inactive'}">${ticket.withinSla ? 'Met' : ticket.targetMinutes == null ? 'No target' : 'Missed'}</span></td>
    </tr>`).join('') : '<tr><td colspan="7" class="muted">No resolved tickets in your accessible scope.</td></tr>';
  $('#slaTicketCount').textContent = `${data.tickets.length}${data.tickets.length === 200 ? '+' : ''} ticket${data.tickets.length === 1 ? '' : 's'}`;
}

function activityFeed(rows) {
  if (!rows || !rows.length) return '<p class="muted">No activity yet.</p>';
  return `<ul class="activity-feed">${rows.map((a) => `
    <li><span class="af-actor">${esc(a.actor)}</span>
      <span>${esc(a.ticketNumber ? `${a.ticketNumber} · ` : '')}${esc(a.text)}</span>
      <span class="af-time" title="${esc(fmtDateTime(a.ts))}">${esc(timeAgo(a.ts))}</span></li>`).join('')}</ul>`;
}

/* ============================================================
   Tickets view (existing queue + detail, now API-backed)
   ============================================================ */

async function openTicketsView() {
  populateDcSelects();
  $('#searchInput').value = S.filters.search;
  $('#filterStatus').value = S.filters.status;
  $('#filterSeverity').value = S.filters.severity;
  $('#filterSite').value = S.filters.site;
  await loadTickets();
}

async function loadTickets() {
  const params = new URLSearchParams();
  if (S.filters.status) params.set('status', S.filters.status);
  if (S.filters.severity) params.set('severity', S.filters.severity);
  if (S.filters.site) params.set('dataCentreId', S.filters.site);
  if (S.filters.assignee) params.set('assigneeId', S.filters.assignee);
  if (S.filters.search) params.set('search', S.filters.search);
  if (S.filters.resolved) params.set('resolved', S.filters.resolved);
  if (S.filters.excludeClosed) params.set('excludeClosed', S.filters.excludeClosed);
  if (S.filters.unassigned) params.set('unassigned', S.filters.unassigned);
  S.tickets = await api('GET', `/api/tickets?${params}`);
  renderTicketTable();
}

const SEV_RANK = { P1: 0, P2: 1, P3: 2, P4: 3 };

function sortedTickets(rows) {
  const { key, dir } = S.sort;
  const mul = dir === 'asc' ? 1 : -1;
  const value = (t) => {
    switch (key) {
      case 'number': return t.number;
      case 'sev': return SEV_RANK[t.severity] ?? 9;
      case 'title': return (t.title || '').toLowerCase();
      case 'dc': return (t.dataCentreName || '').toLowerCase();
      case 'status': return STATUS_RANK[t.status] ?? 9;
      case 'assignee': return (t.assigneeName || 'zzzz').toLowerCase();
      case 'sla': {
        const s = slaInfo(t);
        return s.due ?? (t.resolvedAt ? new Date(t.resolvedAt).getTime() : Number.MAX_SAFE_INTEGER);
      }
      default: return new Date(t.createdAt).getTime();
    }
  };
  return [...rows].sort((a, b) => {
    const va = value(a), vb = value(b);
    if (va < vb) return -1 * mul;
    if (va > vb) return 1 * mul;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });
}

function renderTicketTable() {
  document.querySelectorAll('.ticket-table thead [data-sort]').forEach((th) => {
    const active = th.dataset.sort === S.sort.key;
    th.classList.toggle('sort-active', active);
    const ind = th.querySelector('.sort-ind');
    if (ind) ind.textContent = active ? (S.sort.dir === 'asc' ? '▲' : '▼') : '';
  });

  const rows = sortedTickets(S.tickets);
  const breached = rows.filter((t) => slaInfo(t).overdue).length;
  $('#queueCount').textContent = `${rows.length} ticket${rows.length === 1 ? '' : 's'}${breached ? ` · ${breached} breached` : ''}`;

  $('#ticketRows').innerHTML = rows.map((t) => {
    const sla = slaInfo(t);
    return `
      <tr data-id="${t.id}" class="${S.ticket && S.ticket.id === t.id ? 'selected' : ''}">
        <td>
          <span class="tid">${esc(t.number)}</span>
          <span class="tsub" title="${esc(fmtDateTime(t.createdAt))}">${esc(timeAgo(t.createdAt))}</span>
        </td>
        <td><span class="sev ${sevClass(t.severity)}">${esc(sevLabel(t.severity))}</span></td>
        <td>
          <div class="t-title" title="${esc(t.title)}">${esc(t.title)}</div>
          <div class="t-system">${esc(t.system)} · ${esc(t.category)}</div>
        </td>
        <td class="dc-cell">
          <strong>${esc(t.dataCentreName || '–')}</strong>${esc(t.dataCentreCode || '')}
          ${t.location ? `<br>${esc(t.location)}` : ''}
        </td>
        <td><span class="status ${statusClass(t.status)}">${esc(t.status)}</span></td>
        <td class="assignee ${t.assigneeName ? '' : 'unassigned'}">${t.assigneeName ? esc(t.assigneeName) : 'Unassigned'}</td>
        <td><span class="sla ${sla.cls}">${esc(sla.text)}<small>${esc(sla.label)}</small></span></td>
      </tr>`;
  }).join('');

  const isEmpty = rows.length === 0;
  $('#emptyState').classList.toggle('hidden', !isEmpty);
  $('.table-scroll').classList.toggle('hidden', isEmpty);
  if (isEmpty) {
    $('#emptyState p').textContent = 'No tickets match the current filters.';
  }

  // assignee filter options from loaded tickets
  const sel = $('#filterAssignee');
  const current = sel.value;
  const assignees = new Map();
  rows.forEach((t) => (t.assignees || []).forEach((a) => assignees.set(a.id, a.name)));
  if (!assignees.size && rows.some((t) => t.assigneeId && t.assigneeName)) {
    rows.forEach((t) => { if (t.assigneeId && t.assigneeName) assignees.set(t.assigneeId, t.assigneeName); });
  }
  sel.innerHTML = '<option value="">All assignees</option>' +
    [...assignees.entries()].sort((a, b) => a[1].localeCompare(b[1]))
      .map(([id, name]) => `<option value="${esc(id)}">${esc(name)}</option>`).join('');
  sel.value = assignees.has(current) ? current : '';
}

let ticketPollTimer = null;

async function selectTicket(id) {
  await navigate('ticket', { id });
}

function replyDraftKey(ticketId) {
  return S.user ? `noc-reply-draft:${S.user.id}:${ticketId}` : '';
}

function readReplyDraft(ticketId) {
  const key = replyDraftKey(ticketId);
  if (!key) return '';
  try { return localStorage.getItem(key) || ''; } catch (_) { return ''; }
}

function writeReplyDraft(ticketId, text) {
  const key = replyDraftKey(ticketId);
  if (!key) return;
  try {
    const requestKey = `${key}:request`;
    const previous = localStorage.getItem(key) || '';
    if (previous !== text) localStorage.removeItem(requestKey);
    if (text) localStorage.setItem(key, text);
    else {
      localStorage.removeItem(key);
      localStorage.removeItem(requestKey);
    }
  } catch (_) { /* draft persistence is best-effort when storage is disabled */ }
}

function replyDraftRequestId(ticketId) {
  const draftKey = replyDraftKey(ticketId);
  if (!draftKey) return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  const key = `${draftKey}:request`;
  try {
    let requestId = localStorage.getItem(key);
    if (!requestId) {
      requestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
      localStorage.setItem(key, requestId);
    }
    return requestId;
  } catch (_) {
    return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  }
}

function stopTicketPoll() {
  if (ticketPollTimer) { clearInterval(ticketPollTimer); ticketPollTimer = null; }
}

// Keeps the open ticket fresh: new replies and status changes appear without a
// manual page refresh. The composer text is preserved across re-renders.
function startTicketPoll() {
  stopTicketPoll();
  ticketPollTimer = setInterval(async () => {
    if (S.view !== 'ticket' || !S.ticket) return;
    try {
      const fresh = await api('GET', `/api/tickets/${S.ticket.id}`);
      const changed =
        (fresh.activity || []).length !== (S.ticket.activity || []).length ||
        fresh.status !== S.ticket.status ||
        fresh.severity !== S.ticket.severity ||
        (fresh.assignees || []).length !== (S.ticket.assignees || []).length ||
        fresh.subscribed !== S.ticket.subscribed;
      if (changed) { S.ticket = fresh; renderTicketView(); }
    } catch (_) { /* keep the current view on transient errors */ }
  }, 10000);
}

const roleLabel = (role) => ROLE_LABELS[role] || (role === 'system' ? 'System' : role || 'System');

function renderTicketView() {
  const t = S.ticket;
  if (!t) return;
  const composer = $('#replyText');
  const composerValue = composer?.dataset.ticketId === String(t.id)
    ? composer.value
    : readReplyDraft(t.id);

  $('#tvTitle').textContent = t.title;
  $('#tvMeta').innerHTML = `Ticket <span class="tid">${esc(t.number)}</span> · created ${esc(timeAgo(t.createdAt))} · updated ${esc(timeAgo(t.updatedAt))}`;
  $('#tvBadges').innerHTML = `
    <span class="sev ${sevClass(t.severity)}">${esc(sevLabel(t.severity))}</span>
    <span class="status ${statusClass(t.status)}">${esc(t.status)}</span>
    ${t.aivaAlarmId ? `<span class="aiva-ref">${esc(t.aivaAlarmId)}</span>` : ''}`;

  renderTicketDetails(t);
  renderConversation(t);
  renderTicketSide(t);

  const canReply = Boolean(S.permissions.canComment || S.permissions.canModifyTickets);
  $('#composer').classList.toggle('hidden', !canReply);
  $('#composerBlocked').classList.toggle('hidden', canReply);
  if (canReply) {
    composer.value = composerValue;
    composer.dataset.ticketId = String(t.id);
    $('#composerHint').textContent = `Replying as ${S.user.name} · ${roleLabel(S.user.role)}`;
    renderPendingFiles();
  }
  markConversationNotificationsOpened(t);
}

function renderTicketDetails(t) {
  const sla = slaInfo(t);
  const assignees = t.assignees || [];
  $('#tvDetails').innerHTML = `
    <dl class="td-grid">
      <div><dt>Ticket number</dt><dd class="mono">${esc(t.number)}</dd></div>
      <div><dt>Status</dt><dd><span class="status ${statusClass(t.status)}">${esc(t.status)}</span></dd></div>
      <div><dt>Severity</dt><dd><span class="sev ${sevClass(t.severity)}">${esc(sevLabel(t.severity))}</span></dd></div>
      <div><dt>Created by</dt><dd>${esc(t.createdByName || '–')}</dd></div>
      <div><dt>Assigned technician</dt><dd>${assignees.length ? assignees.map((a) => esc(a.name)).join(', ') : '<span class="muted">Unassigned</span>'}</dd></div>
      <div><dt>Created</dt><dd>${esc(fmtDateTime(t.createdAt))}</dd></div>
      <div><dt>Data centre</dt><dd>${esc(t.dataCentreName || '–')}${t.location ? ` · ${esc(t.location)}` : ''}</dd></div>
      <div><dt>SLA</dt><dd class="${sla.cls}">${esc(sla.text)} <small>${esc(sla.label)}</small></dd></div>
    </dl>
    <h3 class="fault-title">Fault details</h3>
    <div class="td-desc fault-details">${esc(t.description)}</div>
  `;
}

function renderConversation(t) {
  const meId = S.user.id;
  // Only real messages are shown: replies and attachments. System events
  // (state changes, assignments, tags...) are kept in the database and the
  // live activity panel but are never displayed in the conversation.
  const messages = (t.activity || []).filter((a) => a.type === 'note' || (a.type === 'attachment' && (a.attachments || []).length));
  $('#conversation').innerHTML = messages.length
    ? messages.map((a) => {
      const mine = a.actorId === meId;
      const files = a.attachments || [];
      return `
        <div class="msg ${mine ? 'right' : 'left'}" data-msg-id="${a.id}">
          <span class="user-avatar" aria-hidden="true">${esc(initials(a.actor))}</span>
          <div class="msg-body">
            <div class="msg-head">
              <strong>${esc(a.actor)}</strong>
              <span class="chip chip-role-${esc(a.role)}">${esc(roleLabel(a.role))}</span>
              <span class="msg-time" title="${esc(fmtDateTime(a.ts))}">${esc(timeAgo(a.ts))}</span>
            </div>
            ${a.type === 'note' ? `<div class="msg-bubble">${esc(a.text)}</div>` : ''}
            ${files.map((f) => renderAttachment(f)).join('')}
            ${!mine ? `<button type="button" class="reply-action" data-reply-to="${a.id}" data-reply-name="${esc(a.actor)}">Reply</button>` : ''}
          </div>
        </div>`;
    }).join('')
    : '<p class="muted">No messages yet. Start the conversation below.</p>';
}

function fmtFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function renderAttachment(f) {
  const isImage = /^image\/(png|jpeg|gif|webp)$/.test(f.mime || '');
  const id = esc(f.id);
  if (isImage) {
    return `<button class="msg-attachment image" type="button" data-view-attachment="${id}" aria-label="Open image ${esc(f.filename)}">
      <img src="${esc(apiUrl(`/api/attachments/${encodeURIComponent(f.id)}`))}" alt="${esc(f.filename)}" loading="lazy" />
      <span class="ma-name">${esc(f.filename)}</span></button>`;
  }
  const icon = /^image\//.test(f.mime || '') ? '▣' : /pdf/.test(f.mime || '') ? '◫' : '▤';
  return `<button class="msg-attachment doc" type="button" data-view-attachment="${id}" aria-label="Open document ${esc(f.filename)}">
    <span class="ma-icon" aria-hidden="true">${icon}</span>
    <span class="ma-main">
      <span class="ma-name">${esc(f.filename)}</span>
      <span class="ma-size">${fmtFileSize(f.size)}</span>
    </span>
    <span class="ma-dl">Open</span></button>`;
}

function canDeleteAttachment(file) {
  return Boolean(file && S.user && (
    file.uploadedBy === S.user.id || ['admin', 'super_admin'].includes(S.user.role)
  ));
}

function openAttachmentViewer(attachmentId) {
  const file = (S.ticket?.activity || []).flatMap((activity) => activity.attachments || [])
    .find((attachment) => String(attachment.id) === String(attachmentId));
  if (!file) return toast('This attachment is no longer available');

  S.viewingAttachment = file;
  const url = apiUrl(`/api/attachments/${encodeURIComponent(file.id)}`);
  const isImage = /^image\/(png|jpeg|gif|webp)$/.test(file.mime || '');
  const isPdf = file.mime === 'application/pdf';
  $('#attachmentViewerTitle').textContent = file.filename;
  $('#btnDownloadViewedAttachment').href = url;
  $('#btnDownloadViewedAttachment').download = file.filename;
  $('#btnDeleteViewedAttachment').classList.toggle('hidden', !canDeleteAttachment(file));

  if (isImage) {
    $('#attachmentViewerContent').innerHTML = `<img src="${url}" alt="${esc(file.filename)}" />`;
  } else if (isPdf) {
    $('#attachmentViewerContent').innerHTML = `<iframe src="${url}" title="${esc(file.filename)}"></iframe>`;
  } else {
    const icon = /^image\//.test(file.mime || '') ? '▣' : '▤';
    $('#attachmentViewerContent').innerHTML = `<div class="attachment-viewer-file">
      <span class="ma-icon" aria-hidden="true">${icon}</span>
      <strong>${esc(file.filename)}</strong>
      <p>${fmtFileSize(file.size)} · Preview is not available for this file type. Use Download to open it.</p>
    </div>`;
  }
  openModal('modalAttachmentViewer');
}

async function deleteViewedAttachment() {
  const file = S.viewingAttachment;
  if (!file || !canDeleteAttachment(file)) return toast('Only the uploader or an administrator can delete this file');
  if (!confirm(`Permanently delete "${file.filename}"? It will be removed for everyone on this ticket.`)) return;
  try {
    const updated = await api('DELETE', `/api/attachments/${encodeURIComponent(file.id)}`);
    S.ticket = updated;
    renderTicketView();
    closeModal('modalAttachmentViewer');
    toast('Attachment permanently deleted');
  } catch (error) {
    toast(error.message || 'Could not delete the attachment');
  }
}

function renderPendingFiles() {
  const box = $('#pendingFiles');
  if (!box) return;
  box.classList.toggle('hidden', S.pendingFiles.length === 0);
  box.innerHTML = S.pendingFiles.map((f, i) => `
    <span class="pending-file">
      <span class="pf-icon" aria-hidden="true">${/^image\//.test(f.type) ? '▣' : '▤'}</span>
      <span class="pf-name" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="pf-size">${fmtFileSize(f.size)}</span>
      <button type="button" data-remove-file="${i}" aria-label="Remove ${esc(f.name)}">×</button>
    </span>`).join('');
}

const ALLOWED_FILE_MIMES = {
  pdf: ['application/pdf'], doc: ['application/msword', 'application/octet-stream'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip'],
  xls: ['application/vnd.ms-excel', 'application/octet-stream'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip'],
  txt: ['text/plain'], jpg: ['image/jpeg'], jpeg: ['image/jpeg'], png: ['image/png'], webp: ['image/webp'], gif: ['image/gif'],
};

function renderNewTicketFiles() {
  const box = $('#newTicketFiles');
  if (!box) return;
  S.newTicketPreviewUrls.forEach((url) => URL.revokeObjectURL(url));
  S.newTicketPreviewUrls = [];
  box.classList.toggle('hidden', S.newTicketFiles.length === 0);
  $('#newTicketEvidencePanel')?.classList.toggle('hidden', S.newTicketFiles.length === 0);
  box.innerHTML = S.newTicketFiles.map((file, i) => {
    const ext = file.name.split('.').pop().toLowerCase();
    const image = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext);
    const preview = image ? URL.createObjectURL(file) : '';
    if (preview) S.newTicketPreviewUrls.push(preview);
    return `<div class="evidence-file">
      ${preview ? `<img class="evidence-thumb" src="${preview}" alt="Preview of ${esc(file.name)}" />` : '<span class="evidence-doc" aria-hidden="true">▤</span>'}
      <span class="evidence-name" title="${esc(file.name)}"><strong>${esc(file.name)}</strong><small>${esc(ext.toUpperCase())} · ${fmtFileSize(file.size)}</small></span>
      <button type="button" class="btn ghost small" data-remove-new-file="${i}" aria-label="Remove ${esc(file.name)}">Remove</button>
    </div>`;
  }).join('');
}

function addNewTicketFiles(files) {
  const MAX_FILE = 10 * 1024 * 1024;
  const MAX_TOTAL = 25 * 1024 * 1024;
  for (const file of files) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (!ALLOWED_FILE_MIMES[ext] || !ALLOWED_FILE_MIMES[ext].includes(file.type.toLowerCase())) {
      toast(`${file.name}: file type or MIME type is not supported`);
      continue;
    }
    if (file.size > MAX_FILE) { toast(`${file.name} is larger than 10 MB`); continue; }
    if (S.newTicketFiles.length >= 5) { toast('You can attach up to 5 files'); break; }
    if (S.newTicketFiles.reduce((sum, item) => sum + item.size, file.size) > MAX_TOTAL) {
      toast('Combined upload size cannot exceed 25 MB');
      continue;
    }
    S.newTicketFiles.push(file);
  }
  renderNewTicketFiles();
}

function lockNewTicketFields(locked) {
  ['#fTitle', '#fSite', '#fSource', '#fDetectedAt', '#fReportedBy', '#fAssignee', '#fDescription', '#fEmailRecipients', '#fWhatsApp', '#fSupervisor', '#fSeverity']
    .forEach((selector) => { const el = $(selector); if (el) el.disabled = locked; });
}

/* ---------- camera capture ---------- */

let cameraStream = null;

async function openCamera(target = 'reply') {
  S.cameraTarget = target;
  $('#attachMenu').classList.add('hidden');
  $('#cameraError').classList.add('hidden');
  $('#btnCapture').disabled = true;
  openModal('modalCamera');

  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('Camera access is not supported in this browser');
    }
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false,
    });
    $('#cameraVideo').srcObject = cameraStream;
    $('#btnCapture').disabled = false;
  } catch (err) {
    $('#cameraError').textContent = `Cannot open the camera: ${err.message}`;
    $('#cameraError').classList.remove('hidden');
  }
}

function closeCamera() {
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = null;
  }
  const video = $('#cameraVideo');
  if (video) video.srcObject = null;
}

function capturePhoto() {
  const video = $('#cameraVideo');
  if (!video || !video.videoWidth) return toast('The camera is not ready yet');
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  canvas.toBlob((blob) => {
    if (!blob) return toast('Could not capture the photo');
    if (blob.size > 10 * 1024 * 1024) return toast('The photo is larger than 10 MB');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const photo = new File([blob], `camera-${stamp}.png`, { type: 'image/png' });
    if (S.cameraTarget === 'new-ticket') {
      addNewTicketFiles([photo]);
    } else {
      S.pendingFiles.push(photo);
      renderPendingFiles();
    }
    closeModal('modalCamera');
    toast(S.cameraTarget === 'new-ticket' ? 'Photo added as alert evidence' : 'Photo added to your reply');
  }, 'image/png');
}

function renderTicketSide(t) {
  const canModify = S.permissions.canModifyTickets;
  const canAssign = S.permissions.isAdmin || S.permissions.isOperator;
  const canAssignTechnicians = canAssign || S.user?.role === 'technician';
  const isCreator = Boolean(t.createdBy && S.user && t.createdBy === S.user.id);
  const assignees = t.assignees || [];
  const hasOutboundRecipients = Boolean(
    (t.emailRecipients || []).length || (t.whatsappNumbers || []).length || t.whatsappNumber
  );
  let allowedStatuses = [];
  if (canModify && canAssign) {
    if (t.status === 'Pending close') {
      allowedStatuses = isCreator ? ['Pending close', 'Open', 'Closed'] : ['Pending close', 'Open'];
    } else if (t.status === 'Closed') {
      allowedStatuses = ['Closed', 'Open'];
    } else if (t.status === 'Open') {
      allowedStatuses = ['Open', 'Pending reminder'];
    } else {
      allowedStatuses = ['Pending reminder', 'Open'];
    }
  } else if (canModify) {
    allowedStatuses = t.closeRequestPending
      ? ['Open']
      : [t.status, ...({
        Open: ['Pending close', 'Pending reminder'],
        'Pending close': ['Open'],
        'Pending reminder': ['Open'],
      }[t.status] || [])];
  }
  const statusOptions = allowedStatuses.map((s) => `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('');
  const recent = (t.activity || [])
    .filter((a) => !['note', 'attachment'].includes(a.type))
    .slice(-6)
    .reverse();

  const callParticipants = [];
  const seenCallParticipants = new Set();
  const addCallParticipant = (id, name) => {
    if (id && name && S.user && id !== S.user.id && !seenCallParticipants.has(id)) {
      seenCallParticipants.add(id);
      callParticipants.push({ id, name });
    }
  };
  addCallParticipant(t.createdBy, t.createdByName);
  assignees.forEach((a) => addCallParticipant(a.id, a.name));
  (t.taggedUsers || []).forEach((u) => addCallParticipant(u.id, u.name));

  $('#tvSide').innerHTML = `
    <div class="side-group">
      <h3>Owner / creator</h3>
      <div class="side-value">${esc(t.createdByName || '–')}</div>
    </div>

    ${callParticipants.length ? `<div class="side-group">
      <h3>Voice call</h3>
      <select id="callParticipantSelect" aria-label="Who to call">${callParticipants.map((p) => `<option value="${esc(p.id)}" data-name="${esc(p.name)}">${esc(p.name)}</option>`).join('')}</select>
      <button type="button" class="btn small primary" data-action="start-call" style="margin-top:8px">📞 Call</button>
    </div>` : ''}

    <div class="side-group">
      <h3>State</h3>
      ${canModify
        ? `<select data-field="status" aria-label="Change status">${statusOptions}</select>`
        : `<div class="side-value"><span class="status ${statusClass(t.status)}">${esc(t.status)}</span></div>`}
      ${t.closeRequestPending ? '<p class="small-note closure-request-note">Closure requested · awaiting creator review</p>' : ''}
      ${t.status === 'Pending reminder' && canModify ? `
        <label class="small-note" for="pendingUntilInput">Remind at</label>
        <input type="datetime-local" id="pendingUntilInput" class="side-input"
               value="${t.pendingUntil ? toLocalInput(new Date(t.pendingUntil)) : ''}" />
        <button class="btn small ghost" data-action="save-reminder" type="button">Update reminder</button>` : ''}
    </div>

    ${hasOutboundRecipients && canModify ? `<div class="side-group">
      <h3>External notifications</h3>
      <button class="btn small ghost" data-action="resend-outbound" type="button">Retry failed messages</button>
    </div>` : ''}

    <div class="side-group">
      <h3>Priority</h3>
      ${canAssign
        ? `<select data-field="severity" aria-label="Change severity">${['P1', 'P2', 'P3', 'P4'].map((s) => `<option value="${s}" ${s === t.severity ? 'selected' : ''}>${sevLabel(s)}</option>`).join('')}</select>`
        : `<div class="side-value"><span class="sev ${sevClass(t.severity)}">${esc(sevLabel(t.severity))}</span></div>`}
    </div>

    <div class="side-group">
      <h3>Assigned technicians</h3>
      <div class="assignee-chips">
        ${assignees.map((a) => `<span class="assignee-chip">${esc(a.name)} ${canAssignTechnicians ? `<button type="button" class="assignee-tick" data-remove-assignee="${esc(a.id)}" title="Remove ${esc(a.name)}" aria-label="Remove ${esc(a.name)}">✓</button>` : ''}</span>`).join('')}
        ${assignees.length ? '' : '<span class="small-note">No technician assigned.</span>'}
      </div>
      ${canAssignTechnicians ? `<select id="addAssigneeSelect" data-field="add-assignee" aria-label="Add technician"><option value="">Add technician…</option></select>` : ''}
    </div>

    <div class="side-group">
      <h4 class="live-activity-title">Live activity</h4>
      <ul class="live-activity">
        ${recent.map((a) => `
          <li data-activity-id="${a.id}">
            <span class="la-dot ${esc(a.type)}" aria-hidden="true"></span>
            <span class="la-text"><strong>${esc(a.actor)}</strong> ${esc(a.text)}</span>
            <span class="la-time" title="${esc(fmtDateTime(a.ts))}">${esc(timeAgo(a.ts))}</span>
          </li>`).join('') || '<li class="muted">No activity yet.</li>'}
      </ul>
    </div>
  `;

  if (canAssignTechnicians && $('#addAssigneeSelect')) {
    api('GET', `/api/users/technicians?dataCentreId=${encodeURIComponent(t.dataCentreId)}`)
      .then((techs) => {
        const sel = $('#addAssigneeSelect');
        if (!sel) return;
        const assigned = new Set(assignees.map((a) => a.id));
        sel.innerHTML = '<option value="">Add technician…</option>' +
          techs.filter((tech) => !assigned.has(tech.id))
            .map((tech) => `<option value="${esc(tech.id)}">${esc(tech.name)} · ${tech.availability === 'ONSITE' ? 'ONSITE · available' : 'OFFSITE · will be notified'} · ${tech.activeTickets} active</option>`).join('');
      }).catch(() => { /* no access - nothing to list */ });
  }

  if (mayTag() && $('#addTagSelect')) {
    api('GET', '/api/users/taggable')
      .then((users) => {
        const sel = $('#addTagSelect');
        if (!sel) return;
        const tagged = new Set((t.taggedUsers || []).map((u) => u.id));
        sel.innerHTML = '<option value="">Tag a user…</option>' +
          users.filter((u) => !tagged.has(u.id))
            .map((u) => `<option value="${esc(u.id)}">${esc(u.name)} · ${esc(roleLabel(u.role))}</option>`).join('');
      }).catch(() => { /* nothing to list */ });
  }
}

function mayTag() {
  return Boolean(S.permissions.canModifyTickets || S.permissions.isManagement);
}

async function sendReply() {
  if (!S.ticket) return;
  const text = $('#replyText').value.trim();
  const files = [...S.pendingFiles];
  if (!text && !files.length) return toast('Write a reply or attach a file first');
  try {
    const replyToActivityId = S.replyTargetActivityId;
    if (text) {
      S.ticket = await api('POST', `/api/tickets/${S.ticket.id}/notes`, {
        text,
        replyToActivityId,
        idempotencyKey: replyDraftRequestId(S.ticket.id).slice(0, 128),
      });
    }
    for (const file of files) {
      const form = new FormData();
      form.append('file', file);
      if (!text && replyToActivityId) {
        form.append('replyToActivityId', String(replyToActivityId));
        form.append('directReply', 'true');
      }
      form.append('idempotencyKey', (globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`).slice(0, 128));
      const res = await fetch(apiUrl(`/api/tickets/${S.ticket.id}/attachments`), {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Requested-With': 'noc-desk' },
        body: form,
      }).catch((error) => {
        setConnectionStatus(false);
        throw error;
      });
      setConnectionStatus(true);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && data.error) || `Upload failed (${res.status})`);
      S.ticket = data;
    }
    S.pendingFiles = [];
    S.replyTargetActivityId = null;
    S.replyTargetName = '';
    $('#replyTargetBar')?.classList.add('hidden');
    $('#replyText').value = '';
    writeReplyDraft(S.ticket.id, '');
    renderTicketView();
    toast(files.length ? 'Reply sent with attachment(s)' : 'Reply sent');
  } catch (ex) {
    toast(ex.message);
  }
}

async function patchTicket(payload) {
  if (!S.ticket) return;
  try {
    S.ticket = await api('PATCH', `/api/tickets/${S.ticket.id}`, payload);
    renderTicketView();
    await loadTickets();
    const statusFailure = payload.status ? failedDeliveryRecipients(S.ticket.externalDeliveries) : [];
    toast(statusFailure.length
      ? `${S.ticket.number} updated; message failed for ${statusFailure.join(', ')}. Use Retry failed messages.`
      : (S.ticket.externalDeliveryError
        ? `${S.ticket.number} updated; ${S.ticket.externalDeliveryError}`
        : payload.status === 'Pending close' && S.ticket.closeRequestPending
          ? `${S.ticket.number} submitted for creator review`
          : `${S.ticket.number} updated`));
  } catch (ex) {
    renderTicketView();
    toast(ex.message);
  }
}

/* ============================================================
   Alarm console
   ============================================================ */

const ALARM_AGENT_PROMPT = `You are a NOC agent working in NOC Desk (Alarm Console), integrated with AIVA Service Desk.

GOAL
Turn live AIVA alarms into traceable NOC tickets, critical first, assigned to the right ONSITE technician of the correct data centre. Never duplicate a ticket for an alarm that already has one.

WHO CAN DO WHAT
- NOC Operator, Administrator, Super Administrator: use Alarm Console, refresh/sync alarms, create tickets from alarms, assign technicians.
- Technician: no Alarm Console access. A technician is assignable only after signing in, setting ONSITE, and only for their own data centre.
- Management, Customer, Client: no Alarm Console access.
The backend enforces these rules; never try to bypass them through direct API calls.

EVERY AGENT - WORKFLOW
1. Open Alarm Console. Check the connection pill: green = AIVA connected (safe to work); amber/red = stop and escalate to an administrator. Do not work from stale data.
2. Select the data centre. Only authorized sites appear. Use "Open ... in AIVA" to verify the alarm in AIVA.
3. Press Refresh alarms for the latest AIVA data (auto-sync also refreshes in the background).
4. Work critical first. Order is Urgent (P1), then Critical (P2), Warning (P3), Event (P4). Start with the critical/urgent count.
5. Tick the alarm(s), press "Create tickets from selection", then assign technicians from that same data centre. ONSITE technicians are listed first; OFFSITE technicians can also be assigned and receive the ticket when they reconnect. Switching to ONSITE republishes any unopened assignment reminder.
6. Confirm and report: data centre, alarm device + description, priority/severity, ticket number(s) created, technician assigned.
7. Follow the ticket under Tickets until closed. If an alarm already shows a ticket number, open that ticket instead of creating a duplicate.

ADMIN ONLY - ONE-TIME AIVA INTEGRATION
1. Sign in as Administrator, then Settings, then AIVA integration.
2. Gateway URL: https://gateway.aivacloud.net
3. Enter the Client ID and API token issued by the AIVA owners. Prefer an API key or service account; short-lived browser session tokens expire.
4. Sync interval at least 30 seconds, enable automatic background synchronisation, Save, then Sync now. The pill must turn green.
5. Map every site: Data centres, Edit, AIVA site ID = the ID in the AIVA page URL .../#/site/<SITE_ID> (Salasala C: 698ddae9d22c891da6bfee9e; Primary Data Centre: 676113d6dda5c31fed4b0470). Alarms are matched by site_id and never mixed between sites.
6. Verify in Alarm Console: Last sync keeps updating and alarms appear for that site.
Manual fallback (admin): Settings, Import AIVA JSON, with a {"data":[...]} alarm payload.

TROUBLESHOOTING
- No alarms: press Refresh; confirm the pill is green and this site has synced. Alarms cleared in AIVA disappear automatically.
- "This site has not synced yet" / "No AIVA site ID mapped": an administrator sets the AIVA site ID in Data centres, Edit, then refreshes.
- 401 / connection error: the stored AIVA token is invalid or expired; an administrator replaces it in Settings, AIVA integration.
- No technician can be selected: nobody from that data centre is ONSITE. Ask a technician to sign in and set ONSITE, then assign.

SAFETY RULES
- The AIVA token is encrypted on the server. Never show it, copy it into chat, commit it to git, or share it.
- This integration is read-only: never acknowledge, silence, escalate or change anything inside AIVA from NOC Desk unless explicitly authorized.
- Never invent alarms, sites, technicians or ticket numbers. Use only what the console shows.

START LIKE THIS
Report: (1) connection status, (2) selected data centre, (3) critical/urgent count, (4) the top critical alarm, (5) whether an ONSITE technician is available. Proceed only if the data is live.`;

async function openAlarmsView() {
  const sel = $('#alarmDcSelect');
  const options = S.dcs.filter((dc) => dc.status === 'active')
    .map((dc) => `<option value="${esc(dc.id)}">${esc(dc.name)} (${esc(dc.code)})</option>`).join('');
  sel.innerHTML = '<option value="">All accessible data centres</option>' + options;
  if (!S.alarmAllDataCentres && (!S.alarmDcId || !S.dcs.some((dc) => dc.id === S.alarmDcId))) {
    S.alarmDcId = S.dcs.find((dc) => dc.status === 'active')?.id || '';
  }
  sel.value = S.alarmAllDataCentres ? '' : S.alarmDcId;
  S.alarmSelection.clear();
  await loadAlarms();
  await loadAivaStatus();
}

async function loadAlarms({ silent = false } = {}) {
  if (!silent) $('#alarmRows').innerHTML = '<tr><td colspan="8" class="muted">Loading alarms…</td></tr>';
  try {
    const dcQuery = S.alarmDcId ? `?dataCentreId=${encodeURIComponent(S.alarmDcId)}` : '';
    S.alarms = await api('GET', `/api/alarms${dcQuery}`);
    const ids = new Set(S.alarms.map((a) => a.id));
    for (const id of [...S.alarmSelection]) if (!ids.has(id)) S.alarmSelection.delete(id);
    renderAlarms();
  } catch (ex) {
    if (!silent) {
      $('#alarmRows').innerHTML = `<tr><td colspan="8" class="muted">${esc(ex.message)}</td></tr>`;
      $('#alarmEmpty').classList.add('hidden');
    }
  }
}

function renderAlarms() {
  const PRIORITY_RANK = { P1: 0, P2: 1, P3: 2, P4: 3 };
  const rows = [...S.alarms].sort((a, b) => {
    const pa = PRIORITY_RANK[a.severity] ?? 9;
    const pb = PRIORITY_RANK[b.severity] ?? 9;
    if (pa !== pb) return pa - pb;
    return new Date(b.triggeredAt) - new Date(a.triggeredAt);
  });
  const criticalCount = rows.filter((a) => ['P1', 'P2'].includes(a.severity)).length;

  $('#alarmCount').textContent = `${rows.length} active alarm${rows.length === 1 ? '' : 's'}${criticalCount ? ` · ${criticalCount} critical/urgent` : ''}`;
  $('#alarmRows').innerHTML = rows.map((a) => {
    const tracked = Boolean(a.ticketNumber);
    const selected = S.alarmSelection.has(a.id);
    return `
      <tr data-alarm-id="${esc(a.id)}" class="${tracked ? 'tracked' : ''}">
        <td class="col-check"><input type="checkbox" class="alarm-check" ${tracked ? 'disabled' : ''} ${selected ? 'checked' : ''} aria-label="Select alarm"></td>
        <td><span class="sev ${sevClass(a.severity)}">${esc(sevLabel(a.severity))}</span></td>
        <td>
          <div class="t-title">${esc(a.description)}</div>
          <div class="alarm-desc">${esc(a.deviceName)} · ${esc(a.category || 'Other')} · ${esc(sevLabel(a.severity))}</div>
        </td>
        <td class="dc-cell"><strong>${esc(a.dataCentreName || a.siteName || '–')}</strong>${esc(a.siteId || '')}</td>
        <td><span class="status ${a.isCleared ? 'st-closed' : 'st-new'}">${a.isCleared ? 'Cleared' : 'Active'}</span></td>
        <td class="time-cell" title="${esc(fmtDateTime(a.triggeredAt))}">${esc(fmtDateTime(a.triggeredAt))}</td>
        <td class="time-cell" title="${esc(fmtDateTime(a.lastSeenAt))}">${esc(timeAgo(a.lastSeenAt))}</td>
        <td>${tracked ? `<span class="tid">${esc(a.ticketNumber)}</span>` : '<span class="small-note">–</span>'}</td>
      </tr>`;
  }).join('');

  $('#alarmEmpty').classList.toggle('hidden', rows.length !== 0);
  $('.alarm-table') && $('.alarm-table').closest('.table-scroll').classList.toggle('hidden', rows.length === 0);
  updateAlarmSelectionBar();
}

function updateAlarmSelectionBar() {
  const count = S.alarmSelection.size;
  $('#alarmSelectionBar').classList.toggle('hidden', count === 0);
  $('#alarmSelectionText').textContent = `${count} alarm${count === 1 ? '' : 's'} selected`;
  $('#btnAlarmCreate').disabled = count === 0;
}

async function loadAivaStatus() {
  try {
    S.aiva = await api('GET', '/api/aiva/status');
    renderAivaStatus();
  } catch (_) { /* engineers only */ }
}

function renderAivaStatus() {
  const a = S.aiva;
  const box = $('#alarmSyncStatus');
  if (!a) { box.innerHTML = ''; return; }
  const sync = S.alarmDcId ? (a.lastByDc || {})[S.alarmDcId] : null;
  const last = sync && sync.at ? sync.at : a.lastSyncAt;
  const dc = S.dcs.find((d) => d.id === S.alarmDcId);
  const siteHref = dc && dc.aivaSiteId
    ? `https://www.aivacloud.net/#/site/${encodeURIComponent(dc.aivaSiteId)}`
    : '';
  box.innerHTML = `
    <span class="sync-pill ${a.hasToken ? (a.lastError ? 'bad' : 'ok') : 'idle'}">
      ${a.hasToken ? (a.lastError ? '● AIVA connection error' : '● AIVA connected') : '● AIVA token not configured'}
    </span>
    <span>Last sync: ${last ? `${esc(fmtDateTime(last))} (${esc(timeAgo(last))})` : 'never'}</span>
    <span>Auto-sync: ${a.autoSync ? `every ${a.intervalSeconds}s` : 'off'}</span>
    ${siteHref ? `<a class="aiva-site-link" href="${esc(siteHref)}" target="_blank" rel="noopener">Open ${esc(dc.name)} in AIVA ↗</a>` : ''}
    ${sync && sync.error ? `<span class="sync-pill bad" title="${esc(sync.error)}">${esc(sync.error.slice(0, 90))}</span>` : ''}
    ${!sync || !sync.at ? `<span class="sync-pill idle">This site has not synced yet</span>` : ''}`;
}

async function alarmSync() {
  const btn = $('#btnAlarmRefresh');
  btn.disabled = true;
  btn.textContent = '↻ Syncing…';
  try {
    const result = await api('POST', '/api/alarms/sync', {});
    await loadAlarms();
    await loadAivaStatus();
    if (result.ok) toast(`Sync complete · ${result.total} alarm(s) from AIVA`);
    else toast(`Sync: ${result.error || 'failed'}`);
  } catch (ex) {
    toast(ex.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '↻ Refresh alarms';
  }
}

async function openAssignModal() {
  const ids = [...S.alarmSelection];
  const alarms = S.alarms.filter((a) => ids.includes(a.id));
  $('#assignSub').textContent = `${alarms.length} alarm(s) at ${S.dcs.find((d) => d.id === S.alarmDcId)?.name || 'the selected data centre'}.`;

  $('#assignAlarmList').innerHTML = alarms.map((a) => `
    <div class="assign-alarm">
      <span class="sev ${sevClass(a.severity)}">${esc(sevLabel(a.severity))}</span>
      <div class="aa-main">
        <div class="aa-title">${esc(a.description)}</div>
        <div class="aa-meta">${esc(a.deviceName)} · first detected ${esc(fmtDateTime(a.triggeredAt))}</div>
      </div>
    </div>`).join('');

  $('#assignTechList').innerHTML = '<div class="assign-empty">Loading technicians…</div>';
  openModal('modalAssign');

  try {
    const techs = await api('GET', `/api/users/technicians?dataCentreId=${encodeURIComponent(S.alarmDcId)}`);
    S.modalTechs = techs;
    $('#assignTechList').innerHTML = techs.length
      ? techs.map((tech) => {
        const offline = !isOnsite(tech.availability);
        return `
          <label class="assign-tech ${offline ? 'offline' : ''}">
            <input type="checkbox" class="assign-tech-check" value="${esc(tech.id)}" />
            <span class="user-avatar" aria-hidden="true">${esc(initials(tech.name))}</span>
            <span class="at-main">
              <span class="at-name">${esc(tech.name)}</span>
              <span class="at-meta">${esc(tech.email)} · <span class="status-dot ${availClass(tech.availability)}">${esc(availLabel(tech.availability))}</span>${offline ? ' · assignment will appear when they reconnect' : ''}</span>
            </span>
            <span class="at-load">${tech.activeTickets} active ticket(s)</span>
          </label>`;
      }).join('')
      : '<div class="assign-empty">No technicians are assigned to this data centre yet.</div>';
  } catch (ex) {
    $('#assignTechList').innerHTML = `<div class="assign-empty">${esc(ex.message)}</div>`;
  }
}

async function confirmAssign() {
  const technicianIds = $$('.assign-tech-check:checked').map((c) => c.value);
  if (!technicianIds.length) return toast('Select at least one technician');
  const btn = $('#btnAssignConfirm');
  btn.disabled = true;
  try {
    const result = await api('POST', '/api/tickets/from-alarms', {
      dataCentreId: S.alarmDcId,
      alarmIds: [...S.alarmSelection],
      technicianIds,
    });
    closeModal('modalAssign');
    S.alarmSelection.clear();
    await loadAlarms();
    await loadTickets().catch(() => {});
    const skipped = result.skipped.length ? ` · ${result.skipped.length} skipped` : '';
    toast(`${result.created.length} ticket(s) created${skipped}`);
  } catch (ex) {
    toast(ex.message);
  } finally {
    btn.disabled = false;
  }
}

/* ============================================================
   Users administration
   ============================================================ */

async function renderUsersView() {
  populateDcSelects();
  $('#userSearch').value = S.userFilters.search;
  $('#userRoleFilter').value = S.userFilters.role;
  $('#userDcFilter').value = S.userFilters.dc;
  $('#userStatusFilter').value = S.userFilters.status;
  $('#userAvailabilityFilter').value = S.userFilters.availability;
  S.users = await api('GET', '/api/users');
  renderUsersTable();
}

async function renderAlarmSummaryView() {
  const data = await api('GET', '/api/dashboard');
  const rows = data.ticketsByDc || [];
  const total = rows.reduce((sum, dc) => sum + Number(dc.alarms || 0), 0);
  $('#alarmSummaryCount').textContent = `${total} active alarm${total === 1 ? '' : 's'}`;
  $('#alarmSummaryRows').innerHTML = rows.map((dc) => `
    <article class="dash-card">
      <div class="dash-card-head"><h2>${esc(dc.name)}</h2><span class="chip">${esc(dc.code)}</span></div>
      <div class="dash-card-body"><strong>${dc.alarms} active alarm${dc.alarms === 1 ? '' : 's'}</strong></div>
    </article>`).join('') || '<p class="muted">No data centres are available.</p>';
}

async function renderMyDataCentresView() {
  await refreshDcs();
  $('#myDataCentreCount').textContent = `${S.dcs.length} site${S.dcs.length === 1 ? '' : 's'}`;
  $('#myDataCentres').innerHTML = S.dcs.map((dc) => `
    <article class="dash-card">
      <div class="dash-card-head"><h2>${esc(dc.name)}</h2><span class="chip">${esc(dc.code)}</span></div>
      <div class="dash-card-body">
        <p>${esc(dc.location || 'Location not set')}</p>
        <p class="small-note">${dc.openTickets} open ticket${dc.openTickets === 1 ? '' : 's'}</p>
      </div>
    </article>`).join('') || '<p class="muted">No data centres are assigned to your account.</p>';
}

async function renderTechniciansView() {
  const perDc = await Promise.all(S.dcs.map(async (dc) => {
    const rows = await api('GET', `/api/users/technicians?dataCentreId=${encodeURIComponent(dc.id)}`);
    return rows.filter((u) => u.active && isOnsite(u.availability)).map((u) => ({ ...u, dataCentreName: dc.name }));
  }));
  const technicians = [...new Map(perDc.flat().map((u) => [u.id, u])).values()]
    .sort((a, b) => a.name.localeCompare(b.name));
  $('#technicianCount').textContent = `${technicians.length} online`;
  $('#technicianRows').innerHTML = technicians.map((u) => `
    <tr>
      <td><strong>${esc(u.name)}</strong></td>
      <td>${esc(u.email)}</td>
      <td>${esc(u.dataCentreName)}</td>
      <td><span class="status-dot onsite">ONSITE</span></td>
      <td>${u.activeTickets}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="muted" style="padding:20px">No technicians are currently onsite.</td></tr>';
}

const NOC_USER_ROLES = new Set(['admin', 'super_admin', 'noc_operator', 'technician', 'management']);

function roleChip(role) {
  return `<span class="chip chip-role-${esc(role)}">${esc(ROLE_LABELS[role] || role)}</span>`;
}

function renderUsersTable() {
  const f = S.userFilters;
  const rows = S.users.filter((u) => {
    if (f.role === 'noc' && (!NOC_USER_ROLES.has(u.role) || !u.active)) return false;
    if (f.role && f.role !== 'noc' && u.role !== f.role) return false;
    if (f.dc && !u.dataCentreIds.includes(f.dc)) return false;
    if (f.status && u.accountStatus !== f.status) return false;
    if (f.status === 'Active' && !u.active) return false;
    if (f.availability && (u.role !== 'technician' || availLabel(u.availability) !== f.availability)) return false;
    if (f.search) {
      const q = f.search.toLowerCase();
      if (!`${u.name} ${u.email} ${u.username}`.toLowerCase().includes(q)) return false;
    }
    return true;
  });

  const pageSize = f.pageSize || 8;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  f.page = Math.min(Math.max(1, f.page), pages);
  const pageRows = rows.slice((f.page - 1) * pageSize, f.page * pageSize);

  $('#userCount').textContent = `${rows.length} user${rows.length === 1 ? '' : 's'}`;
  $('#userRows').innerHTML = pageRows.map((u) => {
    const dcs = u.dataCentreIds.map((id) => S.dcs.find((d) => d.id === id)?.name || id);
    const shiftCell = u.role === 'technician'
      ? `<span class="status-dot ${availClass(u.availability)}">${esc(availLabel(u.availability))}</span>
         ${u.lastShiftStartedAt ? `<div class="small-note">started ${esc(timeAgo(u.lastShiftStartedAt))}</div>` : ''}`
      : '<span class="small-note">n/a</span>';

    return `
      <tr data-user-id="${esc(u.id)}">
        <td>
          <div style="display:flex;align-items:center;gap:9px">
            <span class="user-avatar" aria-hidden="true">${esc(initials(u.name))}</span>
            <div>
              <strong>${esc(u.name)}</strong>
              <div class="small-note">@${esc(u.username || '–')}</div>
            </div>
          </div>
        </td>
        <td class="mono" style="font-size:11.5px">${esc(u.email || u.whatsapp || '–')}</td>
        <td>${roleChip(u.role)}</td>
        <td>${dcs.length ? dcs.map((d) => `<span class="chip">${esc(d)}</span>`).join('') : '<span class="small-note">–</span>'}</td>
        <td>${shiftCell}</td>
        <td>
          <span class="chip ${u.role !== 'supervisor' && u.accountStatus === 'Active' ? 'chip-role-technician' : 'chip-inactive'}">${u.role === 'supervisor' ? 'Contact only' : esc(u.accountStatus)}</span>
          ${u.mustSetup ? '<span class="chip">Setup pending</span>' : ''}
        </td>
        <td class="small-note">${esc(u.lastLoginAt ? timeAgo(u.lastLoginAt) : 'never')}</td>
        <td>
          <div class="row-actions">
            <button class="btn small ghost" data-user-action="edit" type="button">Edit</button>
            ${u.role === 'supervisor' ? '' : `<button class="btn small ghost" data-user-action="reset" type="button">Reset access</button>
            <button class="btn small ghost" data-user-action="${u.active ? 'deactivate' : 'activate'}" type="button">${u.active ? 'Deactivate' : 'Activate'}</button>`}
            <button class="btn small ghost" data-user-action="remove" type="button">Remove</button>
          </div>
        </td>
      </tr>`;
  }).join('') || '<tr><td colspan="8" class="muted" style="padding:20px">No users match.</td></tr>';

  $('#userPager').innerHTML = pages > 1 ? `
    <button class="btn small ghost" data-page="${f.page - 1}" ${f.page <= 1 ? 'disabled' : ''} type="button">Prev</button>
    <span class="small-note">Page ${f.page} of ${pages}</span>
    <button class="btn small ghost" data-page="${f.page + 1}" ${f.page >= pages ? 'disabled' : ''} type="button">Next</button>
  ` : '';
}

function syncUserRoleFields() {
  const isTech = $('#uRole').value === 'technician';
  const isSupervisor = $('#uRole').value === 'supervisor';
  $('#uDcField').classList.toggle('hidden', !isTech);
  ['#uUsernameField', '#uAccountStatusField', '#uAvailabilityField', '#uPasswordField', '#uConfirmField']
    .forEach((selector) => $(selector).classList.toggle('hidden', isSupervisor));
  $('#uWhatsAppField').classList.toggle('hidden', !isSupervisor);
  $('#uUsernameRequired').classList.toggle('hidden', isSupervisor);
  $('#uEmailRequired').classList.toggle('hidden', isSupervisor);
  $('#uEmailField').firstChild.textContent = isSupervisor ? 'Email (optional) ' : 'Email ';
  const existingUser = $('#uId').value ? S.users.find((u) => u.id === $('#uId').value) : null;
  $('#uRole').disabled = Boolean(existingUser && existingUser.role === 'supervisor');
  const supervisorOption = $('#uRole option[value="supervisor"]');
  if (supervisorOption) supervisorOption.disabled = Boolean(existingUser && existingUser.role !== 'supervisor');
  if (!isTech) $('#uDc').value = '';
}

function openUserModal(user) {
  $('#formUser').reset();
  $('#uId').value = user ? user.id : '';
  $('#userModalTitle').textContent = user ? `Edit ${user.name}` : 'Add user';
  $('#uName').value = user ? user.name : '';
  $('#uUsername').value = user ? user.username : '';
  $('#uEmail').value = user ? user.email : '';
  $('#uWhatsApp').value = user ? (user.whatsapp || '') : '';
  $('#uRole').value = user ? user.role : 'technician';
  $('#uAccountStatus').value = user ? user.accountStatus : 'Active';
  $('#uPassword').value = '';
  $('#uConfirm').value = '';
  $('#uAvailability').value = user
    ? (String(user.availability || '').toUpperCase() === 'ONSITE' ? 'onsite' : 'offsite')
    : 'offsite';
  $$('#uRole .admin-only-option').forEach((opt) => { opt.disabled = !S.permissions.isSuperAdmin; });

  $('#uDc').innerHTML = S.dcs.map((dc) => `<option value="${esc(dc.id)}">${esc(dc.name)}</option>`).join('')
    || '<option value="">No data centres</option>';
  if (user && user.dataCentreIds.length) $('#uDc').value = user.dataCentreIds[0];

  syncUserRoleFields();
  $('#uSubmit').textContent = user ? 'Save changes' : 'Create user';
  openModal('modalUser');
}

async function submitUserForm(e) {
  e.preventDefault();
  const id = $('#uId').value;
  const role = $('#uRole').value;
  const password = $('#uPassword').value;
  const confirm = $('#uConfirm').value;

  if (role !== 'supervisor' && password !== confirm) return toast('Passwords do not match');
  if (role !== 'supervisor' && password && password.length < 10) return toast('Password must be at least 10 characters');
  if (role === 'technician' && !$('#uDc').value) return toast('Select a data centre for the technician');

  const payload = {
    name: $('#uName').value.trim(),
    email: $('#uEmail').value.trim(),
    role,
  };
  if (role === 'supervisor') {
    payload.whatsapp = $('#uWhatsApp').value.trim();
    if (id) delete payload.role;
    if (payload.email && !EMAIL_RE.test(payload.email)) return toast('Enter a valid email address');
    if (payload.whatsapp && !/^\+\d{7,15}$/.test(payload.whatsapp)) {
      return toast('WhatsApp number must be international format with country code, e.g. +254712345678');
    }
    if (!payload.email && !payload.whatsapp) return toast('A supervisor needs an email and/or WhatsApp number');
  } else {
    payload.username = $('#uUsername').value.trim();
    payload.accountStatus = $('#uAccountStatus').value;
    payload.dataCentreIds = role === 'technician' ? [$('#uDc').value] : [];
    if (password) payload.password = password;
  }
  if (!payload.name || (role !== 'supervisor' && (!payload.username || !payload.email))) {
    return toast('Full name, username and email are required');
  }

  try {
    if (id) {
      const updated = await api('PATCH', `/api/users/${id}`, payload);
      S.users = S.users.map((u) => (u.id === updated.id ? updated : u));
      closeModal('modalUser');
      renderUsersTable();
      toast(`${updated.name} updated`);
    } else {
      const result = await api('POST', '/api/users', payload);
      S.users.push(result.user);
      closeModal('modalUser');
      renderUsersTable();
      if (result.setupLink) showTokenModal(result.user, result.setupLink);
      else toast(`${result.user.name} created`);
    }
  } catch (ex) {
    toast(ex.message);
  }
}

function showTokenModal(user, setupLink) {
  $('#tokenTarget').innerHTML = `
    <div class="ns-title">${esc(user.name)} · ${roleChip(user.role)}</div>
    <div>${esc(user.email)}</div>
    <div class="small-note" style="margin-top:4px">Send this link privately. The user sets their own password.</div>`;
  $('#tokenLink').value = `${location.origin}${setupLink}`;
  openModal('modalToken');
}

async function userRowAction(userId, action) {
  const user = S.users.find((u) => u.id === userId);
  if (!user) return;

  if (action === 'edit') return openUserModal(user);

  if (action === 'reset') {
    if (!confirm(`Reset access for ${user.name}? Their current password and sessions will stop working.`)) return;
    try {
      const result = await api('POST', `/api/users/${userId}/reset-access`, {});
      showTokenModal(user, result.setupLink);
      S.users = await api('GET', '/api/users');
      renderUsersTable();
    } catch (ex) { toast(ex.message); }
    return;
  }

  if (action === 'deactivate' || action === 'activate') {
    try {
      const updated = await api('PATCH', `/api/users/${userId}`, { active: action === 'activate' });
      S.users = S.users.map((u) => (u.id === updated.id ? updated : u));
      renderUsersTable();
      toast(`${updated.name} ${updated.active ? 'activated' : 'deactivated'}`);
    } catch (ex) { toast(ex.message); }
    return;
  }

  if (action === 'remove') {
    if (!confirm(`Remove ${user.name}? If they have ticket history they will be deactivated instead.`)) return;
    try {
      const result = await api('DELETE', `/api/users/${userId}`);
      S.users = await api('GET', '/api/users');
      renderUsersTable();
      toast(result.deleted ? `${user.name} removed` : `${user.name} deactivated (has ticket history)`);
    } catch (ex) { toast(ex.message); }
  }
}

/* ============================================================
   Data centre administration
   ============================================================ */

async function renderDcsView() {
  await refreshDcs();
  $('#dcCount').textContent = `${S.dcs.length} site${S.dcs.length === 1 ? '' : 's'}`;
  $('#dcRows').innerHTML = S.dcs.map((dc) => `
    <tr data-dc-id="${esc(dc.id)}">
      <td class="tid">${esc(dc.code)}</td>
      <td><strong>${esc(dc.name)}</strong></td>
      <td class="dc-cell">${esc(dc.location || '–')}</td>
      <td class="center">${dc.techniciansOnline}/${dc.technicians} <span class="small-note">online</span></td>
      <td class="center">${dc.openTickets}</td>
      <td class="center">${dc.status === 'active' ? '<span class="chip chip-role-technician">Active</span>' : '<span class="chip chip-inactive">Inactive</span>'}</td>
      <td>
        <div class="row-actions">
          <button class="btn small ghost" data-dc-action="edit" type="button">Edit</button>
          <button class="btn small ghost" data-dc-action="delete" type="button">Delete</button>
        </div>
      </td>
    </tr>`).join('');
}

function openDcModal(dc) {
  $('#formDc').reset();
  $('#dcId').value = dc ? dc.id : '';
  $('#dcModalTitle').textContent = dc ? `Edit ${dc.name}` : 'Add data centre';
  $('#dcName').value = dc ? dc.name : '';
  $('#dcCode').value = dc ? dc.code : '';
  $('#dcLocation').value = dc ? dc.location : '';
  $('#dcDescription').value = dc ? dc.description : '';
  $('#dcStatus').value = dc ? dc.status : 'active';
  openModal('modalDc');
}

async function submitDcForm(e) {
  e.preventDefault();
  const id = $('#dcId').value;
  const payload = {
    name: $('#dcName').value.trim(),
    code: $('#dcCode').value.trim(),
    location: $('#dcLocation').value.trim(),
    description: $('#dcDescription').value.trim(),
    status: $('#dcStatus').value,
  };
  if (!payload.name) return toast('A name is required');
  try {
    if (id) await api('PATCH', `/api/data-centres/${id}`, payload);
    else await api('POST', '/api/data-centres', payload);
    closeModal('modalDc');
    await renderDcsView();
    toast(`Data centre ${id ? 'updated' : 'created'}`);
  } catch (ex) {
    toast(ex.message);
  }
}

async function dcRowAction(dcId, action) {
  const dc = S.dcs.find((d) => d.id === dcId);
  if (!dc) return;
  if (action === 'edit') return openDcModal(dc);
  if (action === 'delete') {
    if (!confirm(`Delete ${dc.name}? This is only possible when nothing references it.`)) return;
    try {
      await api('DELETE', `/api/data-centres/${dcId}`);
      await renderDcsView();
      toast(`${dc.name} deleted`);
    } catch (ex) { toast(ex.message); }
  }
}

/* ============================================================
   Audit log
   ============================================================ */

async function renderAuditView() {
  $('#auditSearch').value = S.auditFilters.search;
  $('#auditEntityFilter').value = S.auditFilters.entity;
  const params = new URLSearchParams();
  const q = S.auditFilters.search.trim();
  const entity = S.auditFilters.entity;
  if (q) params.set('action', q);
  if (entity) params.set('entity', entity);
  S.audit = await api('GET', `/api/audit?${params}`);
  $('#auditCount').textContent = `${S.audit.length} entries`;
  $('#auditRows').innerHTML = S.audit.map((a) => `
    <tr>
      <td class="mono" style="font-size:11px;white-space:nowrap">${esc(fmtDateTime(a.ts))}</td>
      <td>${esc(a.actor || '–')}</td>
      <td><span class="chip">${esc(a.action)}</span></td>
      <td>${esc(a.entity || '–')}${a.entityId ? ` <span class="small-note">${esc(a.entityId)}</span>` : ''}</td>
      <td class="small-note" style="max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(a.details || '')}">${esc(a.details || '–')}</td>
      <td class="mono small-note">${esc(a.ip || '–')}</td>
    </tr>`).join('') || '<tr><td colspan="6" class="muted" style="padding:20px">No entries.</td></tr>';
}

/* ============================================================
   Settings
   ============================================================ */

async function renderSettingsView() {
  const isAdmin = S.permissions.isAdmin;
  $$('.settings-card').forEach((card) => {
    const adminOnly = card.dataset.adminOnly === 'true';
    if (adminOnly) card.classList.toggle('hidden', !isAdmin);
  });
  $('#accountSummary').textContent = `${S.user.name} · ${S.user.email} · ${ROLE_LABELS[S.user.role]}`;
  renderThemePicker();

  await loadSettings();

  if (isAdmin) renderSlaEditor();
}

async function loadAivaSettings() {
  try {
    const a = await api('GET', '/api/aiva/settings');
    S.aiva = a;
    $('#aivaGateway').value = a.gatewayUrl || '';
    $('#aivaClientId').value = a.clientId || '';
    $('#aivaInterval').value = a.intervalSeconds || 120;
    $('#aivaAutoSync').checked = Boolean(a.autoSync);
    $('#aivaToken').value = '';
    $('#aivaTokenState').textContent = a.hasToken ? '(token configured)' : '(no token yet)';
    renderAivaSettingsStatus();
  } catch (ex) { toast(ex.message); }
}

function renderAivaSettingsStatus() {
  const a = S.aiva;
  if (!a) return;
  $('#aivaStatusBox').innerHTML = `
    <div class="aiva-status-line">
      <span class="sync-pill ${a.hasToken ? (a.lastError ? 'bad' : 'ok') : 'idle'}">
        ${a.hasToken ? (a.lastError ? '● connection error' : '● configured') : '● no token'}
      </span>
      <span>Last sync: ${a.lastSyncAt ? `${esc(fmtDateTime(a.lastSyncAt))} (${esc(timeAgo(a.lastSyncAt))})` : 'never'}</span>
      <span>Auto-sync: ${a.autoSync ? `every ${a.intervalSeconds}s` : 'off'}</span>
    </div>
    ${a.lastError ? `<div class="aiva-status-line"><span class="bad">${esc(a.lastError)}</span></div>` : ''}`;
}

function renderSlaEditor() {
  const sla = S.settings.sla || {};
  $('#slaEditor').innerHTML = `
    <table class="sla-table">
      <thead><tr><th>Severity</th><th>Response (min)</th><th>Resolve (min)</th></tr></thead>
      <tbody>
        ${['P1', 'P2', 'P3', 'P4'].map((sev) => `
          <tr>
            <td><span class="sev ${sevClass(sev)}">${sevLabel(sev)}</span></td>
            <td><input type="number" min="1" id="sla-${sev}-response" value="${sla[sev]?.response ?? ''}" /></td>
            <td><input type="number" min="1" id="sla-${sev}-resolve" value="${sla[sev]?.resolve ?? ''}" /></td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

async function saveSla() {
  const sla = {};
  for (const sev of ['P1', 'P2', 'P3', 'P4']) {
    sla[sev] = {
      response: Number($(`#sla-${sev}-response`).value),
      resolve: Number($(`#sla-${sev}-resolve`).value),
    };
  }
  try {
    const result = await api('PUT', '/api/settings/sla', sla);
    S.settings.sla = result.sla;
    toast('SLA policy saved');
  } catch (ex) { toast(ex.message); }
}

async function saveAivaSettings() {
  const payload = {
    gatewayUrl: $('#aivaGateway').value.trim(),
    clientId: $('#aivaClientId').value.trim(),
    intervalSeconds: Number($('#aivaInterval').value) || 120,
    autoSync: $('#aivaAutoSync').checked,
  };
  const token = $('#aivaToken').value.trim();
  if (token) payload.token = token;
  if ($('#aivaClearToken') && $('#aivaClearToken').checked) payload.clearToken = true;
  try {
    S.aiva = await api('PUT', '/api/aiva/settings', payload);
    $('#aivaToken').value = '';
    if ($('#aivaClearToken')) $('#aivaClearToken').checked = false;
    $('#aivaTokenState').textContent = S.aiva.hasToken ? '(token configured)' : '(no token yet)';
    renderAivaSettingsStatus();
    toast('AIVA settings saved');
  } catch (ex) { toast(ex.message); }
}

async function aivaSyncNow() {
  try {
    const result = await api('POST', '/api/alarms/sync', {});
    await loadAivaSettings();
    toast(result.ok ? `AIVA sync complete · ${result.total} alarm(s)` : `AIVA sync: ${result.error || 'failed'}`);
  } catch (ex) { toast(ex.message); }
}

async function importAivaJson(file) {
  try {
    const payload = JSON.parse(await file.text());
    const dc = S.dcs.find((d) => d.id === S.alarmDcId);
    const result = await api('POST', '/api/alarms/import', { payload, dataCentreId: dc ? dc.id : undefined });
    toast(`Imported ${result.imported} alarm(s) from JSON`);
  } catch (ex) {
    toast(`Import failed: ${ex.message}`);
  }
}

/* ---------- Legacy local ticket import ---------- */

const LEGACY_KEY = 'nocdesk.v1';

function legacyState() {
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.tickets)) return parsed;
  } catch (_) { /* ignore */ }
  return null;
}

function openLegacyImport() {
  const legacy = legacyState();
  if (!legacy || !legacy.tickets.length) {
    toast('No tickets from the old version were found in this browser');
    return;
  }
  $('#legacySummary').innerHTML = `
    <div class="ns-title">${legacy.tickets.length} ticket(s) found in this browser</div>
    <div>Saved under <span class="mono">${LEGACY_KEY}</span>. They will be imported with their status, timestamps and assignee names where possible.</div>`;
  $('#legacyDc').innerHTML = S.dcs.map((dc) => `<option value="${esc(dc.id)}">${esc(dc.name)}</option>`).join('');
  openModal('modalLegacy');
}

async function confirmLegacyImport() {
  const legacy = legacyState();
  if (!legacy) return;
  try {
    const result = await api('POST', '/api/tickets/import', {
      tickets: legacy.tickets,
      fallbackDataCentreId: $('#legacyDc').value,
    });
    closeModal('modalLegacy');
    toast(`${result.created} ticket(s) imported${result.skipped ? `, ${result.skipped} skipped` : ''}`);
    await loadTickets().catch(() => {});
  } catch (ex) { toast(ex.message); }
}

/* ============================================================
   Notifications
   ============================================================ */

async function renderNotificationsView() {
  const data = await api('GET', '/api/notifications');
  S.notifications = data;
  S.me.unreadNotifications = data.unread;
  renderTopbar();
  renderNotificationList();
}

/* ============================================================
   Calls
   ============================================================ */

function fmtCallDuration(seconds) {
  const s = Number(seconds) || 0;
  if (!s) return '—';
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function updateCallsBadge() {
  const badge = $('#callsMissedBadge');
  const count = S.missedCallCount || 0;
  if (badge) {
    badge.textContent = count;
    badge.classList.toggle('hidden', !count);
  }
}

async function refreshMissedCallCount() {
  try {
    const data = await api('GET', '/api/calls/missed-count');
    const count = data.count || 0;
    if (count !== (S.missedCallCount || 0)) {
      S.missedCallCount = count;
      updateCallsBadge();
      renderNav();
    }
  } catch (_) { /* calls tab badge is best-effort */ }
}

let callsViewState = { users: [], logs: [], filter: 'all', adminAll: false };

function renderCallUserList() {
  const host = $('#callUserList');
  if (!host) return;
  const query = ($('#callUserSearch')?.value || '').toLowerCase();
  const users = callsViewState.users.filter((u) => !query || u.name.toLowerCase().includes(query));
  host.innerHTML = users.length ? users.map((u) => `
    <div class="call-user-row">
      <span class="user-avatar" aria-hidden="true">${esc(initials(u.name))}</span>
      <span class="call-user-main">
        <strong>${esc(u.name)}</strong>
        <small>${esc(roleLabel(u.role))} · ${u.online ? 'Online' : 'Offline'}${u.availability ? ` · ${esc(availLabel(u.availability))}` : ''}</small>
      </span>
      <span class="online-dot ${u.online ? 'on' : 'off'}" aria-hidden="true"></span>
      <button type="button" class="btn small primary" data-call-to="${esc(u.id)}" data-call-name="${esc(u.name)}">📞 Call</button>
    </div>`).join('')
    : '<p class="muted" style="padding:16px">No one matches. Staff can call any team member; customers and clients only see people on their tickets.</p>';
}

function renderCallLogList() {
  const host = $('#callLogList');
  if (!host) return;
  const missedOnly = callsViewState.filter === 'missed';
  const logs = callsViewState.logs.filter((c) => !missedOnly || ['missed', 'cancelled'].includes(c.status));
  const statusLabel = { ended: 'Completed', ringing: 'Ringing…', accepted: 'Talking', declined: 'Declined', missed: 'Missed', cancelled: 'Missed', busy: 'Busy' };
  host.innerHTML = logs.length ? logs.map((c) => {
    const party = callsViewState.adminAll
      ? `${esc(c.callerName)} → ${esc(c.calleeName)}`
      : `${c.direction === 'incoming' ? '↙' : '↗'} ${esc(c.otherPartyName)}`;
    const otherId = c.direction === 'outgoing' ? c.calleeId : c.callerId;
    const otherName = c.direction === 'outgoing' ? c.calleeName : c.callerName;
    return `
    <div class="call-user-row">
      <span class="call-user-main">
        <strong>${party}</strong>
        <small>${esc(fmtDateTime(c.startedAt))} · ${esc(statusLabel[c.status] || c.status)}${c.ticketNumber ? ` · ${esc(c.ticketNumber)}` : ''}</small>
      </span>
      <span class="muted">${fmtCallDuration(c.durationSec)}</span>
      <button type="button" class="btn small ghost" data-call-back="${esc(otherId)}" data-call-back-name="${esc(otherName)}" data-call-back-ticket="${c.ticketId || ''}" data-call-back-number="${esc(c.ticketNumber || '')}">Call back</button>
    </div>`;
  }).join('')
    : `<p class="muted" style="padding:16px">${missedOnly ? 'No missed calls.' : 'No calls yet.'}</p>`;
  $('#callLogFilterAll')?.classList.toggle('primary', !missedOnly);
  $('#callLogFilterAll')?.classList.toggle('ghost', missedOnly);
  $('#callLogFilterMissed')?.classList.toggle('primary', missedOnly);
  $('#callLogFilterMissed')?.classList.toggle('ghost', !missedOnly);
}

async function renderCallsView() {
  const adminAll = Boolean(S.permissions.isAdmin);
  const [usersRes, logs] = await Promise.all([
    api('GET', '/api/calls/users').catch(() => ({ items: [] })),
    api('GET', `/api/calls/history${adminAll ? '?scope=all' : ''}`).catch(() => []),
  ]);
  callsViewState = { users: usersRes.items || [], logs: logs || [], filter: callsViewState.filter || 'all', adminAll };
  renderCallUserList();
  renderCallLogList();

  const userList = $('#callUserList');
  if (userList) {
    userList.onclick = (e) => {
      const btn = e.target.closest('[data-call-to]');
      if (!btn) return;
      CallManager.startOutgoing({ userId: btn.dataset.callTo, name: btn.dataset.callName, ticketId: null, ticketNumber: '' });
    };
  }
  const logList = $('#callLogList');
  if (logList) {
    logList.onclick = (e) => {
      const btn = e.target.closest('[data-call-back]');
      if (!btn) return;
      CallManager.startOutgoing({
        userId: btn.dataset.callBack,
        name: btn.dataset.callBackName,
        ticketId: btn.dataset.callBackTicket ? Number(btn.dataset.callBackTicket) : null,
        ticketNumber: btn.dataset.callBackNumber || '',
      });
    };
  }
  const search = $('#callUserSearch');
  if (search && !search.dataset.bound) {
    search.dataset.bound = '1';
    search.addEventListener('input', () => renderCallUserList());
  }
  const btnAll = $('#callLogFilterAll');
  const btnMissed = $('#callLogFilterMissed');
  if (btnAll) btnAll.onclick = () => { callsViewState.filter = 'all'; renderCallLogList(); };
  if (btnMissed) btnMissed.onclick = () => { callsViewState.filter = 'missed'; renderCallLogList(); };

  // Viewing the Calls tab clears the missed-call badge.
  try { await api('POST', '/api/calls/missed-read', {}); } catch (_) {}
  S.missedCallCount = 0;
  updateCallsBadge();
  renderNav();
}

function renderNotificationList() {
  const items = S.notifications.items || [];
  if (!items.length) {
    $('#notificationList').innerHTML = '<div class="notification-empty">You have no notifications yet. Assignments and updates will appear here.</div>';
    return;
  }

  const fresh = items.filter((n) => !n.readAt);
  const opened = items.filter((n) => n.readAt);

  const itemHtml = (n) => `
    <div class="notification-item ${n.readAt ? 'opened' : 'unread'}" data-notif-id="${n.id}" role="button" tabindex="0">
      <span class="ni-icon" aria-hidden="true">${n.type === 'assignment' ? '◈' : n.type === 'notify' ? '✉' : n.type === 'reminder' ? '◷' : ['mention', 'tag'].includes(n.type) ? '@' : '●'}</span>
      <div class="ni-main">
        <div class="ni-title">${esc(n.title)}
          <span class="notif-state ${n.readAt ? 'opened' : 'new'}">${n.readAt ? 'OPENED' : 'NEW'}</span>
        </div>
        <div class="ni-body">${esc(n.body || '')}</div>
      </div>
      <time class="ni-time" datetime="${esc(n.ts)}" title="${esc(fmtDateTime(n.ts))}">${esc(fmtDateTime(n.ts))}</time>
    </div>`;

  $('#notificationList').innerHTML = `
    ${fresh.length ? `<h3 class="notif-section">New <span class="notif-count-pill">${fresh.length}</span></h3>${fresh.map(itemHtml).join('')}` : ''}
    ${opened.length ? `<h3 class="notif-section opened">Opened <span class="notif-count-pill">${opened.length}</span></h3>${opened.map(itemHtml).join('')}` : ''}
  `;
}

/* ============================================================
   New ticket modal (existing form, API-backed)
   ============================================================ */

function populateDcSelects() {
  const options = S.dcs.map((dc) => `<option value="${esc(dc.id)}">${esc(dc.name)} (${esc(dc.code)})</option>`).join('');

  const fSite = $('#fSite');
  if (fSite) { const v = fSite.value; fSite.innerHTML = '<option value="">Select data centre…</option>' + options; fSite.value = v; }

  const filterSite = $('#filterSite');
  if (filterSite) { const v = filterSite.value; filterSite.innerHTML = '<option value="">All data centres</option>' + options; filterSite.value = v; }

  const userDcFilter = $('#userDcFilter');
  if (userDcFilter) { const v = userDcFilter.value; userDcFilter.innerHTML = '<option value="">All data centres</option>' + options; userDcFilter.value = v; }
}

async function refreshFormAssignees() {
  const dcId = $('#fSite').value;
  const sel = $('#fAssignee');
  sel.innerHTML = '<option value="">Unassigned</option>';
  if (!dcId) return;
  try {
    const techs = await api('GET', `/api/users/technicians?dataCentreId=${encodeURIComponent(dcId)}`);
    sel.innerHTML += techs.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} · ${esc(availLabel(t.availability))} · ${t.activeTickets} active</option>`).join('');
  } catch (_) { /* no access - engineer can't create outside his DCs anyway */ }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function failedDeliveryRecipients(result) {
  return [
    ...(result?.emails || []).filter((item) => !item.ok).map((item) => `email ${item.recipient}`),
    ...(result?.whatsapp || []).filter((item) => !item.ok).map((item) => `WhatsApp ${item.number}`),
  ];
}

function parseEmailList(value) {
  const parts = String(value || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return [];
  for (const p of parts) if (!EMAIL_RE.test(p)) return null;
  return [...new Map(parts.map((address) => [address.toLowerCase(), address])).values()];
}

function populateSupervisorSelect() {
  const sel = $('#fSupervisor');
  if (!sel) return Promise.resolve([]);
  return api('GET', '/api/supervisors').then((data) => {
    const items = data.items || data || [];
    S.supervisors = items;
    sel.innerHTML = '<option value="">None</option>' + items.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    return items;
  }).catch((err) => {
    sel.innerHTML = '<option value="">None</option>';
    toast(`Could not load supervisors: ${err.message}`);
    return [];
  });
}

$('#fSupervisor').addEventListener('change', () => {
  const sel = $('#fSupervisor');
  if (!sel) return;
  const id = sel.value;
  if (!id) { $('#fEmailRecipients').value = ''; $('#fWhatsApp').value = ''; return; }
  const supervisor = (S.supervisors || []).find((item) => item.id === id);
  if (supervisor) {
    $('#fEmailRecipients').value = supervisor.email || '';
    $('#fWhatsApp').value = supervisor.whatsapp || '';
  }
});

function resetNewForm() {
  S.newTicketPreviewUrls.forEach((url) => URL.revokeObjectURL(url));
  S.newTicketPreviewUrls = [];
  S.newTicketFiles = [];
  S.newTicketCreatedId = null;
  S.newTicketRequestId = crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  $('#formNew').reset();
  $('#fDetectedAt').value = toLocalInput(new Date());
  $('#fReportedBy').value = S.user ? S.user.name : '';
  $('#fReportedBy').readOnly = true;
  $('#fAssignee').innerHTML = '<option value="">Unassigned</option>';
  $('#newTicketFileInput').value = '';
  $('#newTicketEvidencePanel').classList.add('hidden');
  $('#newTicketAttachMenu').classList.add('hidden');
  $('#btnNewFileUpload').setAttribute('aria-expanded', 'false');
  renderNewTicketFiles();
  lockNewTicketFields(false);
  $$('#formNew .invalid').forEach((el) => el.classList.remove('invalid'));
}

function markInvalid(selector) {
  const el = $(selector);
  if (el) el.classList.add('invalid');
}

async function submitNewTicket(event) {
  event.preventDefault();
  if (S.newTicketSubmitting) return;
  S.newTicketSubmitting = true;
  const submitButton = $('#formNew button[type="submit"]');
  submitButton.disabled = true;
  let ticket = null;
  let outboundDeliveries = null;
  let outboundDeliveryError = null;
  try {
    if (S.newTicketCreatedId) {
      ticket = { id: S.newTicketCreatedId };
    } else {
      const title = $('#fTitle').value.trim();
      const dataCentreId = $('#fSite').value;
      const description = $('#fDescription').value.trim();
      const severity = $('#fSeverity') ? $('#fSeverity').value : '';
      if (!title || !dataCentreId || !description || !severity) {
        if (!title) markInvalid('#fTitle');
        if (!dataCentreId) markInvalid('#fSite');
        if (!description) markInvalid('#fDescription');
        if (!severity) markInvalid('#fSeverity');
        toast('Fill in the required fields (title, data centre, details, severity)');
        return;
      }
      const emailRecipients = parseEmailList($('#fEmailRecipients') ? $('#fEmailRecipients').value : '');
      if (emailRecipients === null) {
        toast('Enter valid email addresses (one or more, comma separated)');
        markInvalid('#fEmailRecipients');
        return;
      }
      const whatsappNumber = ($('#fWhatsApp') ? $('#fWhatsApp').value : '').trim() || null;
      if (whatsappNumber && !/^\+\d{7,15}$/.test(whatsappNumber)) {
        toast('WhatsApp number must be international format with country code, e.g. +254712345678');
        markInvalid('#fWhatsApp');
        return;
      }
      const detectedValue = $('#fDetectedAt').value;
      ticket = await api('POST', '/api/tickets', {
        title,
        system: title,
        dataCentreId,
        description,
        severity,
        source: $('#fSource').value,
        assigneeIds: $('#fAssignee').value ? [$('#fAssignee').value] : [],
        detectedAt: detectedValue ? new Date(detectedValue).toISOString() : undefined,
        emailRecipients,
        whatsappNumber,
        supervisorId: $('#fSupervisor').value || null,
        requestId: S.newTicketRequestId,
      });
      outboundDeliveries = ticket.externalDeliveries || null;
      outboundDeliveryError = ticket.externalDeliveryError || null;
      S.newTicketCreatedId = ticket.id;
      lockNewTicketFields(true);
    }

    if (S.newTicketFiles.length) {
      const files = new FormData();
      S.newTicketFiles.forEach((file) => files.append('files', file, file.name));
      ticket = await apiMultipart(`/api/tickets/${ticket.id}/attachments/batch`, files);
    }

    const number = ticket.number || `#${ticket.id}`;
    resetNewForm();
    closeModal('modalNew');
    await loadTickets();
    const failures = failedDeliveryRecipients(outboundDeliveries);
    const deliveryWarning = failures.length
      ? ` Message failed for ${failures.join(', ')}; use Retry failed messages.`
      : (outboundDeliveryError ? ` ${outboundDeliveryError}` : '');
    toast(`Ticket ${number} created${ticket.activity?.some((a) => a.type === 'attachment') ? ' with evidence' : ''}.${deliveryWarning}`);
  } catch (ex) {
    if (S.newTicketCreatedId) {
      toast(`Ticket created, but evidence upload did not finish: ${ex.message}. Retry Create Ticket to try again.`);
    } else {
      toast(ex.message);
    }
  } finally {
    S.newTicketSubmitting = false;
    if (submitButton.isConnected) submitButton.disabled = false;
  }
}

/* ---------- Notify modal (kept) ---------- */

function buildNotifyMessage(t) {
  const site = (t.dataCentreName || '').replace(' · ', ' – ');
  return [
    `[${sevLabel(t.severity)}] ${t.title}`,
    '',
    `Ticket:      ${t.number}`,
    `Site:        ${site}${t.location ? ` · ${t.location}` : ''}`,
    `System:      ${t.system} (${t.category})`,
    `Detected:    ${fmtDateTime(t.detectedAt || t.createdAt)}`,
    `Created by:  ${t.createdByName || S.user.name}`,
    '',
    'Details:',
    t.description,
    '',
    'Please acknowledge in NOC Desk and take ownership.',
  ].join('\n');
}

function openNotify(ticketId) {
  const t = S.ticket && S.ticket.id === ticketId ? S.ticket : S.tickets.find((x) => x.id === ticketId);
  if (!t) return;
  S.notifyTicket = t;
  $('#nMessage').value = buildNotifyMessage(t);
  $('#notifySummary').innerHTML = `
    <div class="ns-title">${esc(t.number)} · <span class="sev ${sevClass(t.severity)}">${esc(sevLabel(t.severity))}</span> ${esc(t.title)}</div>
    <div>${esc(t.dataCentreName || '')}${t.location ? ` · ${esc(t.location)}` : ''}</div>
    <div>Team: <strong>${esc(t.team)}</strong> · ${esc(TEAMS[t.team]?.desc || '')}</div>`;
  openModal('modalNotify');
}

async function sendNotify() {
  const t = S.notifyTicket;
  if (!t) return;
  const channels = $$('.nChannel:checked').map((c) => c.value);
  if (!channels.length) return toast('Select at least one channel');
  const message = $('#nMessage').value.trim();
  if (!message) return toast('The notification message is empty');
  try {
    await api('POST', `/api/tickets/${t.id}/notify`, { channels, team: t.team, message });
    closeModal('modalNotify');
    toast(`Notification recorded for ${t.team} via ${channels.join(', ')}`);
    if (S.ticket && S.ticket.id === t.id) {
      S.ticket = await api('GET', `/api/tickets/${t.id}`);
      renderTicketView();
    }
  } catch (ex) { toast(ex.message); }
}

/* ============================================================
   Export
   ============================================================ */

async function exportData() {
  try {
    const tickets = await api('GET', '/api/tickets?limit=1000');
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), tickets }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `noc-desk-export-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast('Tickets exported');
  } catch (ex) { toast(ex.message); }
}

/* ============================================================
   Activity report (generate / print / email)
   ============================================================ */

let reportData = null;
let reportRecipients = [];
let reportRange = null;
let activityReportShare = null;

function localDateInputValue(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function reportShiftRange() {
  const date = $('#reportDate').value;
  const startT = $('#reportStart').value || '08:00';
  const endT = $('#reportEnd').value || '20:00';
  if (!date) throw new Error('Choose the shift date');
  const norm = (v) => (v.length === 5 ? `${v}:00` : v);
  const start = new Date(`${date}T${norm(startT)}`);
  let end = new Date(`${date}T${norm(endT)}`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('Invalid shift start/end time');
  const crossesMidnight = end.getTime() <= start.getTime();
  if (crossesMidnight) end = new Date(end.getTime() + 24 * 3600 * 1000);
  const shift = $('#reportShift').value;
  const shiftName = shift === 'day' ? 'Day shift' : shift === 'night' ? 'Night shift' : 'Custom shift';
  const fmt = (d) => `${localDateInputValue(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return {
    from: start.toISOString(),
    to: end.toISOString(),
    label: `${shiftName} · ${fmt(start)} → ${fmt(end)}`,
    crossesMidnight,
  };
}

function updateReportShiftHint() {
  const hint = $('#reportShiftHint');
  if (!hint) return;
  try {
    const r = reportShiftRange();
    hint.textContent = r.crossesMidnight
      ? `Window crosses midnight: ${r.label} (local time).`
      : `Window: ${r.label} (local time).`;
    hint.classList.remove('is-error');
  } catch (e) {
    hint.textContent = e.message;
    hint.classList.add('is-error');
  }
}

function applyReportShiftPreset() {
  const preset = $('#reportShift').value;
  if (preset === 'day') { $('#reportStart').value = '08:00'; $('#reportEnd').value = '20:00'; }
  else if (preset === 'night') { $('#reportStart').value = '20:00'; $('#reportEnd').value = '08:00'; }
  updateReportShiftHint();
}

function ticketHoursOpen(t) {
  const end = t.resolvedAt || t.closedAt || new Date().toISOString();
  const ms = new Date(end).getTime() - new Date(t.createdAt).getTime();
  return Math.max(0, Math.round((ms / 3600000) * 10) / 10);
}

function reportAssigneeNames(t) {
  const names = (t.assignees || []).map((a) => a.name).filter(Boolean);
  if (names.length) return names.join(', ');
  return t.assigneeName || 'Unassigned';
}

function currentShiftDefault() {
  const now = new Date();
  const hour = now.getHours();
  if (hour >= 8 && hour < 20) {
    return { date: localDateInputValue(now), shift: 'day', start: '08:00', end: '20:00' };
  }
  // 20:00-24:00 -> night shift starts today; 00:00-08:00 -> it started yesterday.
  const startDate = hour >= 20 ? now : new Date(now.getTime() - 24 * 3600 * 1000);
  return { date: localDateInputValue(startDate), shift: 'night', start: '20:00', end: '08:00' };
}

function openReportModal() {
  if (S.permissions && S.permissions.canGenerateReports === false) {
    return toast('Shift reports are available to the NOC team.');
  }
  const shiftDefault = currentShiftDefault();
  $('#reportDate').value = shiftDefault.date;
  $('#reportShift').value = shiftDefault.shift;
  $('#reportStart').value = shiftDefault.start;
  $('#reportEnd').value = shiftDefault.end;
  $('#reportExtraEmails').value = '';
  const waExtra0 = $('#reportWaExtra'); if (waExtra0) waExtra0.value = '';
  $('#reportWaNumber').value = '';
  $('#btnReportWaShare')?.classList.add('hidden');
  if ($('#btnReportWaShare')) $('#btnReportWaShare').disabled = true;
  $('#btnActivityShareView')?.classList.add('hidden');
  if ($('#btnActivityShareView')) $('#btnActivityShareView').disabled = true;
  activityReportShare = null;
  $('#reportNote').value = '';
  $('#reportEmailStatus').textContent = '';
  reportData = null;
  reportRange = null;
  $('#btnPrintReport').disabled = true;
  const sendAllBtn0 = $('#btnSendReportAll'); if (sendAllBtn0) sendAllBtn0.disabled = true;
  $('#reportSummary').innerHTML = '';
  $('#reportCreators').innerHTML = '';
  const banner0 = $('#reportPeriodBanner');
  if (banner0) { banner0.classList.add('hidden'); banner0.innerHTML = ''; }
  $('#reportRows').innerHTML = `<tr><td colspan="9" class="muted" style="padding:22px;text-align:center;">Generating the current shift report&hellip;</td></tr>`;
  openModal('modalReport');
  updateReportShiftHint();
  loadReportRecipients();
  loadReportWaRecipients();
  generateActivityReport();
}

async function loadReportRecipients() {
  const box = $('#reportRecipients');
  try {
    const data = await api('GET', '/api/reports/recipients');
    reportRecipients = data.items || [];
    if (!reportRecipients.length) {
      box.innerHTML = '<span class="muted">No supervisor/management users with email found. Add addresses below.</span>';
      return;
    }
    box.innerHTML = reportRecipients.map((u) => `
      <label class="report-recipient">
        <input type="checkbox" value="${esc(u.id)}" checked />
        <span>
          <strong>${esc(u.name)}</strong>
          <small>${esc(roleLabel(u.role))} &middot; ${esc(u.email)}</small>
        </span>
      </label>`).join('');
  } catch (_) {
    box.innerHTML = '<span class="muted">Could not load recipients. Add addresses below.</span>';
  }
}

async function generateActivityReport() {
  let range;
  try {
    range = reportShiftRange();
  } catch (e) {
    return toast(e.message);
  }
  reportRange = range;
  updateReportShiftHint();
  const btn = $('#btnGenerateReport');
  btn.disabled = true;
  $('#reportRows').innerHTML = `<tr><td colspan="9" class="muted" style="padding:22px;text-align:center;">Fetching tickets for this shift&hellip;</td></tr>`;
  try {
    const qs = new URLSearchParams({ from: range.from, to: range.to, label: range.label }).toString();
    reportData = await api('GET', `/api/reports/activity?${qs}`);
    renderActivityReport();
    $('#btnPrintReport').disabled = false;
    $('#btnActivityShareView')?.classList.remove('hidden');
    if ($('#btnActivityShareView')) $('#btnActivityShareView').disabled = false;
    const sendAllBtn1 = $('#btnSendReportAll'); if (sendAllBtn1) sendAllBtn1.disabled = false;
  } catch (ex) {
    reportData = null;
    $('#reportSummary').innerHTML = '';
    $('#reportCreators').innerHTML = '';
    const bannerErr = $('#reportPeriodBanner');
    if (bannerErr) { bannerErr.classList.add('hidden'); bannerErr.innerHTML = ''; }
    $('#reportRows').innerHTML = `<tr><td colspan="9" class="muted" style="padding:22px;text-align:center;">${esc(ex.message || 'Could not generate report')}</td></tr>`;
    toast(ex.message || 'Could not generate report');
  } finally {
    btn.disabled = false;
  }
}

function reportStatCard(label, value, tone = '') {
  return `<div class="report-stat ${tone}"><strong>${esc(value)}</strong><span>${esc(label)}</span></div>`;
}

function renderActivityReport() {
  if (!reportData) return;
  const s = reportData.summary;
  const banner = $('#reportPeriodBanner');
  if (banner) {
    const period = reportData.range.label || `${reportData.range.from} → ${reportData.range.to}`;
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <span class="rpb-shift">🕒 ${esc(period)}</span>
      <span class="rpb-meta">Generated ${esc(fmtDateTime(reportData.generatedAt))}${reportData.generatedByName ? ` · by ${esc(reportData.generatedByName)}` : ''}</span>`;
  }
  $('#reportSummary').innerHTML = [
    reportStatCard('Opened', s.opened),
    reportStatCard('Open now', s.openNow, s.openNow ? 'is-warn' : 'is-good'),
    reportStatCard('Pending close', s.pendingClose),
    reportStatCard('Closed', s.closed, 'is-good'),
    reportStatCard('P1 Critical', s.bySeverity.P1, s.bySeverity.P1 ? 'is-bad' : ''),
    reportStatCard('P2 Urgent', s.bySeverity.P2, s.bySeverity.P2 ? 'is-warn' : ''),
    reportStatCard('SLA breached', s.slaBreached, s.slaBreached ? 'is-bad' : 'is-good'),
    reportStatCard('SLA compliance', s.slaPct == null ? '–' : `${s.slaPct}%`),
    reportStatCard('Total hours', `${s.hoursTotal}h`),
    reportStatCard('Avg hours', `${s.avgHours}h`),
  ].join('');

  const creators = Array.isArray(s.byCreator) ? s.byCreator : [];
  $('#reportCreators').innerHTML = creators.length
    ? `<span class="report-creators-label">Created by operator:</span>` + creators.map((c) => `
        <span class="creator-chip" title="${esc(c.name)} opened ${c.opened} ticket(s), ${c.closed} closed, ${c.hours}h total">
          <strong>${esc(c.name)}</strong> · ${c.opened} · ${c.hours}h
        </span>`).join('')
    : '';

  const rows = reportData.tickets || [];
  if (!rows.length) {
    $('#reportRows').innerHTML = `<tr><td colspan="9" class="muted" style="padding:22px;text-align:center;">No tickets opened in this shift.</td></tr>`;
    return;
  }
  $('#reportRows').innerHTML = rows.map((t) => {
    const sla = slaInfo(t);
    const hours = t.hoursOpen != null ? t.hoursOpen : ticketHoursOpen(t);
    return `<tr>
      <td>
        <span class="tid">${esc(t.number)}</span>
        <span class="tsub" title="${esc(fmtDateTime(t.createdAt))}">${esc(fmtDateTime(t.createdAt))}</span>
      </td>
      <td class="report-creator-cell">${esc(t.createdByName || 'Unknown')}</td>
      <td>
        <div class="t-title" title="${esc(t.title)}">${esc(t.title)}</div>
        <div class="t-system">${esc(t.system || '')}${t.category ? ` · ${esc(t.category)}` : ''}</div>
      </td>
      <td><span class="sev ${sevClass(t.severity)}">${esc(sevLabel(t.severity))}</span></td>
      <td class="dc-cell"><strong>${esc(t.dataCentreName || '–')}</strong></td>
      <td><span class="status ${statusClass(t.status)}">${esc(t.status)}</span></td>
      <td class="assignee ${reportAssigneeNames(t) === 'Unassigned' ? 'unassigned' : ''}">${esc(reportAssigneeNames(t))}</td>
      <td class="report-hours">${esc(hours)}h</td>
      <td><span class="sla ${sla.cls}">${esc(sla.text)}<small>${esc(sla.label)}</small></span></td>
    </tr>`;
  }).join('');
}

function reportPrintDocumentHtml() {
  const s = reportData.summary;
  const cards = [
    ['Opened', s.opened], ['Open now', s.openNow], ['Pending close', s.pendingClose], ['Closed', s.closed],
    ['P1 Critical', s.bySeverity.P1], ['P2 Urgent', s.bySeverity.P2], ['P3 Warning', s.bySeverity.P3], ['P4 Event', s.bySeverity.P4],
    ['SLA met', s.slaMet], ['Breached', s.slaBreached], ['On track', s.slaOnTrack],
    ['SLA compliance', s.slaPct == null ? '–' : `${s.slaPct}%`],
    ['Total hours', `${s.hoursTotal}h`], ['Avg hours', `${s.avgHours}h`],
  ].map(([label, value]) => `<div class="card"><b>${esc(value)}</b><span>${esc(label)}</span></div>`).join('');

  const creators = Array.isArray(s.byCreator) ? s.byCreator : [];
  const creatorsHtml = creators.length
    ? `<div class="creators"><strong>Created by operator:</strong> ${creators.map((c) => `${esc(c.name)} (${c.opened}${c.closed ? `, ${c.closed} closed` : ''}, ${c.hours}h)`).join(' · ')}</div>`
    : '';

  const rows = (reportData.tickets || []).map((t) => {
    const sla = slaInfo(t);
    const hours = t.hoursOpen != null ? t.hoursOpen : ticketHoursOpen(t);
    return `<tr>
      <td><strong>${esc(t.number)}</strong><br><small>${esc(fmtDateTime(t.createdAt))}</small></td>
      <td>${esc(t.createdByName || 'Unknown')}</td>
      <td>${esc(t.title)}<br><small>${esc(t.system || '')}${t.category ? ` · ${esc(t.category)}` : ''}</small></td>
      <td>${esc(t.severity)} ${esc(sevLabel(t.severity))}</td>
      <td>${esc(t.dataCentreName || '–')}</td>
      <td>${esc(t.status)}</td>
      <td>${esc(reportAssigneeNames(t))}</td>
      <td class="num">${esc(hours)}h</td>
      <td>${esc(sla.text)} ${esc(sla.label || '')}</td>
    </tr>`;
  }).join('');

  const periodLabel = reportData.range.label || `${reportData.range.from} → ${reportData.range.to}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>NOC Shift Report ${esc(periodLabel)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: Segoe UI, Arial, sans-serif; color: #16283a; margin: 0; padding: 24px; }
    h1 { margin: 0 0 4px; font-size: 22px; }
    .meta { color: #33475b; font-size: 12.5px; font-weight: 600; margin-bottom: 14px; }
    .meta .period { display: block; font-size: 15px; font-weight: 800; color: #0f2740; margin-bottom: 3px; }
    .cards { display: grid; grid-template-columns: repeat(7, 1fr); gap: 8px; margin-bottom: 12px; }
    .card { border: 1px solid #dbe4ee; border-radius: 10px; padding: 9px 11px; }
    .card b { display: block; font-size: 18px; }
    .card span { font-size: 10.5px; color: #5b7186; }
    .creators { font-size: 11.5px; color: #33475b; margin: 0 0 12px; padding: 8px 11px; background: #f1f7fc; border: 1px solid #dbe4ee; border-radius: 9px; }
    table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
    th { background: #0f2740; color: #e6f1fb; text-align: left; padding: 7px 8px; }
    td { padding: 7px 8px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }
    td.num, th.num { text-align: right; white-space: nowrap; }
    small { color: #7a8ca0; }
    .foot { margin-top: 12px; color: #7a8ca0; font-size: 10.5px; }
    @media print { body { padding: 8mm; } .card, table { page-break-inside: avoid; } }
  </style></head><body>
  <h1>NOC shift activity report</h1>
  <div class="meta"><span class="period">🕒 ${esc(periodLabel)}</span>Generated ${esc(fmtDateTime(reportData.generatedAt))}${reportData.generatedByName ? ` by <strong>${esc(reportData.generatedByName)}</strong>` : ''}</div>
  <div class="cards">${cards}</div>
  ${creatorsHtml}
  <table>
    <thead><tr><th>Ticket / Opened</th><th>Created by</th><th>Alert / System</th><th>Severity</th><th>Data centre</th><th>Status</th><th>Assigned</th><th class="num">Hours</th><th>SLA</th></tr></thead>
    <tbody>${rows || `<tr><td colspan="9" style="text-align:center;color:#5b7186;padding:20px;">No tickets opened in this shift.</td></tr>`}</tbody>
  </table>
  <div class="foot">Hours = creation to resolution/closure (or current time for open tickets). SLA uses the configured resolve target.</div>
  <script>window.addEventListener('load', function(){ setTimeout(function(){ window.print(); }, 300); });<\/script>
  </body></html>`;
}

function printActivityReport() {
  if (!reportData) return;
  const win = window.open('', '_blank');
  if (!win) return toast('Allow pop-ups to print or save the report as PDF');
  win.document.open();
  win.document.write(reportPrintDocumentHtml());
  win.document.close();
}

function activityEmailPayload() {
  return {
    from: reportRange.from,
    to: reportRange.to,
    label: reportRange.label,
    recipientIds: $$('#reportRecipients input[type="checkbox"]:checked').map((c) => c.value),
    extraEmails: $('#reportExtraEmails').value.trim(),
    note: $('#reportNote').value,
  };
}

async function postActivityReportEmail() {
  const payload = activityEmailPayload();
  if (!payload.recipientIds.length && !payload.extraEmails) return { skipped: true };
  const result = await api('POST', '/api/reports/activity/email', payload);
  let reportShare = null;
  let shareError = '';
  const whatsappNumber = $('#reportWaNumber')?.value.trim() || '';
  if (whatsappNumber) {
    try {
      reportShare = await api('POST', '/api/report-shares', {
        reportType: 'activity',
        from: reportRange.from,
        to: reportRange.to,
        label: reportRange.label,
        whatsappNumber,
      });
    } catch (ex) {
      shareError = ex.message || 'Could not save the WhatsApp recipient';
    }
  }
  return { ok: true, result, reportShare, shareError };
}

async function postActivityReportWhatsApp() {
  const phones = [...new Set([
    ...$$('#reportWaRecipients input[type="checkbox"]:checked').map((c) => c.value),
    ...($('#reportWaExtra')?.value || '').split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean),
  ])];
  if (!phones.length) return { skipped: true };
  const note = ($('#reportNote')?.value || '').trim();
  const result = await api('POST', '/api/whatsapp/send', {
    reportType: 'activity',
    from: reportRange.from,
    to: reportRange.to,
    label: reportRange.label,
    recipients: phones,
    message: note || `NOC Shift Activity Report ${reportRange.from} to ${reportRange.to}`,
  });
  return { ok: true, result, count: phones.length };
}

async function loadReportWaRecipients() {
  const box = $('#reportWaRecipients');
  if (!box) return;
  try {
    const { items } = await api('GET', '/api/whatsapp/recipients');
    if (!items.length) { box.innerHTML = '<span class="muted">No saved numbers — add one below.</span>'; return; }
    box.innerHTML = items.map((r) => `
      <label class="wa-rcp">
        <input type="checkbox" value="${esc(r.phone)}" checked />
        <span class="wa-rcp-phone">${esc(r.phone)}</span>
        ${r.name ? `<small>${esc(r.name)}</small>` : ''}
      </label>`).join('');
  } catch (ex) {
    box.innerHTML = `<span class="muted">${esc(ex.message)}</span>`;
  }
}

// One action sends the generated report through both Email and WhatsApp.
async function sendActivityReportAll() {
  if (!reportData || !reportRange) return toast('Generate the report first');
  const hasEmail = $$('#reportRecipients input:checked').length || ($('#reportExtraEmails')?.value || '').trim();
  const hasWa = $$('#reportWaRecipients input:checked').length || ($('#reportWaExtra')?.value || '').trim();
  if (!hasEmail && !hasWa) return toast('Add an email or WhatsApp recipient');

  const btn = $('#btnSendReportAll');
  const status = $('#reportEmailStatus');
  btn.disabled = true;
  status.textContent = 'Sending report…';

  const [emailR, waR] = await Promise.allSettled([postActivityReportEmail(), postActivityReportWhatsApp()]);
  const parts = [];
  let failed = false;

  if (emailR.status === 'fulfilled' && emailR.value && !emailR.value.skipped) {
    const n = emailR.value.result.recipients?.length || 0;
    parts.push(`📧 Email queued to ${n}`);
    if (emailR.value.shareError) {
      failed = true;
      parts.push(`💬 Share link unavailable: ${emailR.value.shareError}`);
    }
  } else if (emailR.status === 'rejected') {
    failed = true;
    parts.push(`📧 Email failed: ${emailR.reason?.message || 'error'}`);
  }

  if (waR.status === 'fulfilled' && waR.value && !waR.value.skipped) {
    const r = waR.value.result;
    const sent = r.results?.filter((x) => x.status === 'sent').length || 0;
    const total = r.results?.length || waR.value.count;
    if (r.ok) parts.push(`💬 WhatsApp sent to ${sent}/${total}`);
    else { failed = true; parts.push(`💬 WhatsApp failed: ${r.results?.[0]?.error || 'not sent'}`); }
  } else if (waR.status === 'rejected') {
    failed = true;
    parts.push(`💬 WhatsApp failed: ${waR.reason?.message || 'error'}`);
  }

  activityReportShare = emailR.status === 'fulfilled' ? emailR.value?.reportShare || null : null;
  const shareSucceeded = (emailR.status === 'fulfilled' && emailR.value && !emailR.value.skipped)
    || Boolean(activityReportShare)
    || (waR.status === 'fulfilled' && waR.value && !waR.value.skipped && waR.value.result?.ok);
  if (shareSucceeded) {
    const shareButton = $('#btnReportWaShare');
    shareButton?.classList.remove('hidden');
    if (shareButton) shareButton.disabled = false;
  }
  status.textContent = parts.join('   ·   ');
  toast(failed ? 'Report delivery completed with some failures' : 'Report delivery completed');
  btn.disabled = false;
  if (!failed && !shareSucceeded) setTimeout(() => closeModal('modalReport'), 1600);
}

function reportShareButton(reportType, reportId, label = 'Share on WhatsApp') {
  const attr = reportType === 'daily_shift' ? 'data-ds-wa' : 'data-insp-wa';
  return `<button class="btn wa-btn small" type="button" ${attr}="${esc(reportId || '')}">${esc(label)}</button>`;
}

function openActivityWaShare() {
  if (!reportData || !reportRange) return toast('Generate the report first');
  openWaShare({
    reportType: 'activity',
    from: reportRange.from,
    to: reportRange.to,
    label: reportRange.label,
    activity: reportData,
    title: 'NOC Shift Activity Report',
    date: reportRange.label,
    reference: activityReportShare?.reference || '',
    share: activityReportShare,
    savedNumber: activityReportShare?.whatsappNumber || $('#reportWaNumber').value.trim(),
  });
}
/* ============================================================
   Technician Hourly Inspection Checklist
   ============================================================ */

const INSP_TOTAL_HOURS = 24;
const INSP_HOURS = Array.from({ length: INSP_TOTAL_HOURS }, (_, i) => {
  const h = (7 + i) % 24;
  return { index: i, label: `${String(h).padStart(2, '0')}:00` };
});
const INSP_ACTIVITIES = [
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
].map((label, i) => ({ key: `a${i + 1}`, label }));

const inspState = { report: null, hoursByIndex: {}, draft: {}, currentHour: 0 };

function inspDefaultShift() {
  const h = new Date().getHours();
  if (h >= 6 && h < 14) return 'Morning';
  if (h >= 14 && h < 22) return 'Evening';
  return 'Night';
}

function populateInspDatalists() {
  const sites = S.dcs || [];
  const siteList = $('#inspSiteList');
  const codeList = $('#inspSiteCodeList');
  const supList = $('#inspSupervisorList');
  if (siteList) siteList.innerHTML = sites.map((d) => `<option value="${esc(d.name)}"></option>`).join('');
  if (codeList) codeList.innerHTML = sites.map((d) => `<option value="${esc(d.code || '')}"></option>`).join('');
  if (supList) {
    const sups = (S.supervisors || []).filter((s) => s.email);
    supList.innerHTML = sups.map((s) => `<option value="${esc(s.email)}">${esc(s.name)}</option>`).join('');
  }
}

function setInspStatus(text) {
  const el = $('#inspSaveStatus');
  if (el) el.textContent = text || '';
}

function openInspectionModal() {
  inspState.report = null;
  inspState.hoursByIndex = {};
  inspState.draft = {};
  inspState.currentHour = 0;
  $('#inspSiteName').value = '';
  $('#inspSiteCode').value = '';
  $('#inspDate').value = localDateInputValue();
  $('#inspShift').value = inspDefaultShift();
  $('#inspTechs').value = S.user?.name || '';
  $('#inspSupervisorEmail').value = '';
  $('#inspWhatsappNumber').value = '';
  $('#inspWorkspace').classList.add('hidden');
  $('#inspProgressBar').style.width = '0%';
  $('#inspProgressText').textContent = `0/${INSP_TOTAL_HOURS} hours saved`;
  $('#inspFailurePill').classList.add('hidden');
  $('#inspHours').innerHTML = '';
  $('#inspActivities').innerHTML = '';
  $('#inspCurrentHourTitle').textContent = 'Hour 07:00';
  $('#btnInspGenerate').disabled = true;
  $('#btnInspGenerate').textContent = 'Generate report & email PDF';
  $('#btnInspDownload').classList.add('hidden');
  $('#btnInspDownload').removeAttribute('href');
  $('#btnInspShare').classList.add('hidden');
  setInspStatus('');
  populateInspDatalists();
  try {
    const p = populateSupervisorSelect();
    if (p && typeof p.then === 'function') p.then(populateInspDatalists).catch(() => {});
  } catch (_) { /* supervisors optional */ }
  openModal('modalInspection');
  loadInspHistoryList().catch(() => {});
}

function fillInspHeader(r) {
  $('#inspSiteName').value = r.siteName || '';
  $('#inspSiteCode').value = r.siteCode || '';
  $('#inspDate').value = r.inspectionDate || localDateInputValue();
  $('#inspShift').value = r.shift || 'Morning';
  $('#inspTechs').value = r.technicianNames || '';
  $('#inspSupervisorEmail').value = r.supervisorEmail || '';
  $('#inspWhatsappNumber').value = r.whatsappNumber || '';
}

function hydrateInspection(report) {
  inspState.report = report;
  inspState.hoursByIndex = {};
  inspState.draft = {};
  (report.hours || []).forEach((h) => {
    inspState.hoursByIndex[h.hourIndex] = h;
    inspState.draft[h.hourIndex] = JSON.parse(JSON.stringify(h.results || {}));
  });
  $('#inspWorkspace').classList.remove('hidden');
  const submitted = report.status === 'completed' && report.emailStatus === 'sent';
  const gen = $('#btnInspGenerate');
  gen.disabled = submitted || (report.hoursCompleted || 0) < INSP_TOTAL_HOURS;
  gen.textContent = submitted ? '✓ Submitted & emailed' : 'Generate report & email PDF';
  const dl = $('#btnInspDownload');
  if (report.pdfStoredName) {
    dl.classList.remove('hidden');
    dl.href = `/api/inspections/${report.id}/pdf`;
  } else {
    dl.classList.add('hidden');
  }
  $('#btnInspShare').classList.remove('hidden');
  renderInspHours();
  const firstIncomplete = INSP_HOURS.find((h) => !inspState.hoursByIndex[h.index])?.index ?? 0;
  selectInspHour(firstIncomplete);
  updateInspProgress(report.hoursCompleted || 0, report.failureCount || 0);
}

async function startInspection() {
  const payload = {
    siteName: $('#inspSiteName').value.trim(),
    siteCode: $('#inspSiteCode').value.trim(),
    inspectionDate: $('#inspDate').value,
    shift: $('#inspShift').value,
    technicianNames: $('#inspTechs').value.trim(),
    supervisorEmail: $('#inspSupervisorEmail').value.trim(),
    whatsappNumber: $('#inspWhatsappNumber').value.trim(),
  };
  if (!payload.siteName) return toast('Site name is required');
  if (!payload.inspectionDate) return toast('Inspection date is required');
  if (!payload.technicianNames) return toast('Technician name(s) required');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.supervisorEmail)) return toast('Valid supervisor email required');

  const btn = $('#btnInspStart');
  btn.disabled = true;
  setInspStatus('Starting checklist…');
  try {
    const created = await api('POST', '/api/inspections', payload);
    const { report } = await api('GET', `/api/inspections/${created.report.id}`);
    fillInspHeader(report);
    hydrateInspection(report);
    setInspStatus(created.resumed ? 'Resumed saved checklist' : 'Checklist started — select an hour');
  } catch (ex) {
    setInspStatus('');
    toast(ex.message || 'Could not start checklist');
  } finally {
    btn.disabled = false;
  }
}

function renderInspHours() {
  const box = $('#inspHours');
  if (!box) return;
  box.innerHTML = INSP_HOURS.map((h) => {
    const saved = inspState.hoursByIndex[h.index];
    const active = h.index === inspState.currentHour;
    const bad = (saved?.failureCount || 0) > 0;
    const cls = ['insp-hour', active ? 'active' : '', saved ? 'done' : '', bad ? 'has-bad' : ''].filter(Boolean).join(' ');
    const mark = bad ? '<i class="insp-hour-dot" title="Has NOT OK items"></i>'
      : saved ? '<i class="insp-hour-check">✓</i>' : '';
    return `<button type="button" role="tab" data-insp-hour="${h.index}" class="${cls}" title="${h.label}${bad ? ' · NOT OK items' : saved ? ' · saved' : ''}">${h.label}${mark}</button>`;
  }).join('');
}

function selectInspHour(index) {
  inspState.currentHour = index;
  if (!inspState.draft[index]) inspState.draft[index] = {};
  $('#inspCurrentHourTitle').textContent = `Hour ${INSP_HOURS[index].label} · ${index + 1}/${INSP_TOTAL_HOURS}`;
  renderInspHours();
  renderInspActivities();
}

function renderInspActivities() {
  const box = $('#inspActivities');
  if (!box) return;
  const idx = inspState.currentHour;
  const results = inspState.draft[idx] || {};
  box.innerHTML = INSP_ACTIVITIES.map((a, i) => {
    const item = results[a.key] || {};
    const bad = item.s === 'notok';
    return `<div class="insp-activity ${bad ? 'is-bad' : ''}" data-act-row="${a.key}">
      <div class="insp-act-main">
        <span class="insp-act-label"><b>${i + 1}.</b> ${esc(a.label)}</span>
        <div class="insp-choices">
          <button type="button" class="insp-choice ok ${item.s === 'ok' ? 'selected' : ''}" data-insp-choice="ok" data-act="${a.key}">✓ OK</button>
          <button type="button" class="insp-choice bad ${bad ? 'selected' : ''}" data-insp-choice="notok" data-act="${a.key}">✕ NOT OK</button>
        </div>
      </div>
      <div class="insp-remark-wrap ${bad ? '' : 'hidden'}">
        <input type="text" data-insp-remark="${a.key}" maxlength="1000"
          placeholder="Remark / observed issue (required for NOT OK)" value="${esc(item.r || '')}" />
      </div>
    </div>`;
  }).join('');
}

function updateInspProgress(completed, failures) {
  const pct = Math.round((completed / INSP_TOTAL_HOURS) * 100);
  $('#inspProgressBar').style.width = `${pct}%`;
  $('#inspProgressText').textContent = `${completed}/${INSP_TOTAL_HOURS} hours saved`;
  const pill = $('#inspFailurePill');
  if (failures > 0) {
    pill.classList.remove('hidden');
    pill.textContent = `${failures} NOT OK item${failures === 1 ? '' : 's'}`;
  } else {
    pill.classList.add('hidden');
  }
  const gen = $('#btnInspGenerate');
  const submitted = inspState.report?.status === 'completed' && inspState.report?.emailStatus === 'sent';
  if (gen && !submitted) gen.disabled = completed < INSP_TOTAL_HOURS;
}

async function saveInspHour(advance) {
  if (!inspState.report) return toast('Start the checklist first');
  const idx = inspState.currentHour;
  const results = inspState.draft[idx] || {};
  for (const a of INSP_ACTIVITIES) {
    const item = results[a.key];
    if (!item || (item.s !== 'ok' && item.s !== 'notok')) {
      return toast(`Mark "${a.label}" as OK or NOT OK for ${INSP_HOURS[idx].label}`);
    }
    if (item.s === 'notok' && !(item.r || '').trim()) {
      return toast(`Remark required for NOT OK: ${a.label}`);
    }
  }
  setInspStatus('Saving…');
  try {
    const r = await api('PUT', `/api/inspections/${inspState.report.id}/hours/${idx}`, { results });
    inspState.hoursByIndex[idx] = {
      hourIndex: idx, hourLabel: INSP_HOURS[idx].label, results, failureCount: r.hour.failureCount,
    };
    updateInspProgress(r.hoursCompleted, r.failureCount);
    renderInspHours();
    setInspStatus(`Saved ${INSP_HOURS[idx].label} ✓`);
    if (advance && idx < INSP_TOTAL_HOURS - 1) selectInspHour(idx + 1);
    else renderInspActivities();
  } catch (ex) {
    setInspStatus('');
    toast(ex.message || 'Could not save this hour');
  }
}

async function generateInspection() {
  if (!inspState.report) return;
  if (!window.confirm('Generate the final PDF and email it to the supervisor? This marks the checklist as submitted and prevents duplicate submissions.')) return;
  const btn = $('#btnInspGenerate');
  btn.disabled = true;
  setInspStatus('Generating PDF and emailing…');
  try {
    const r = await api('POST', `/api/inspections/${inspState.report.id}/generate`, {});
    inspState.report.status = 'completed';
    inspState.report.emailStatus = 'sent';
    inspState.report.pdfStoredName = r.fileName;
    btn.textContent = '✓ Submitted & emailed';
    const dl = $('#btnInspDownload');
    dl.classList.remove('hidden');
    dl.href = `/api/inspections/${r.reportId}/pdf`;
    $('#btnInspShare').classList.remove('hidden');
    setInspStatus('PDF generated and emailed to supervisor ✓');
    toast('Inspection report emailed with PDF');
    loadInspHistoryList().catch(() => {});
  } catch (ex) {
    btn.disabled = false;
    setInspStatus('');
    toast(ex.message || 'Could not generate/email the report');
  }
}

async function loadInspHistoryList() {
  const box = $('#inspHistoryRows');
  if (!box) return;
  try {
    const { items } = await api('GET', '/api/inspections');
    if (!items.length) {
      box.innerHTML = `<tr><td colspan="8" class="muted" style="padding:18px;text-align:center;">No inspection reports yet.</td></tr>`;
      return;
    }
    box.innerHTML = items.map((r) => {
      const fail = r.failureCount > 0
        ? `<span class="insp-bad-pill">${r.failureCount} NOT OK</span>`
        : '<span class="insp-ok-pill">All OK</span>';
      const email = r.emailStatus === 'sent'
        ? '<span class="insp-ok-pill">Emailed</span>'
        : r.emailStatus === 'failed'
          ? '<span class="insp-bad-pill">Failed</span>'
          : '<span class="muted">Draft</span>';
      return `<tr>
        <td class="nowrap">${esc(r.inspectionDate)}</td>
        <td>${esc(r.shift)}</td>
        <td><strong>${esc(r.siteName)}</strong>${r.siteCode ? `<br><small class="muted">${esc(r.siteCode)}</small>` : ''}</td>
        <td>${esc(r.technicianNames)}</td>
        <td class="center">${r.hoursCompleted}/${INSP_TOTAL_HOURS}</td>
        <td>${fail}</td>
        <td>${email}</td>
        <td class="insp-hist-actions">
          <a class="btn ghost small" href="/api/inspections/${r.id}/pdf" target="_blank" rel="noopener">PDF</a>
          <button class="btn ghost small" type="button" data-insp-resume="${esc(r.id)}">Open</button>
          ${reportShareButton('inspection', r.id)}
        </td>
      </tr>`;
    }).join('');
  } catch (ex) {
    box.innerHTML = `<tr><td colspan="8" class="muted" style="padding:18px;text-align:center;">${esc(ex.message || 'Could not load history')}</td></tr>`;
  }
}

async function openInspHistory() {
  openModal('modalInspectionHistory');
  await loadInspHistoryList();
}

async function resumeInspection(id) {
  closeModal('modalInspectionHistory');
  openInspectionModal();
  try {
    const { report } = await api('GET', `/api/inspections/${id}`);
    fillInspHeader(report);
    hydrateInspection(report);
  } catch (ex) {
    toast(ex.message || 'Could not open this report');
  }
}

/* ============================================================
   Technician Daily Shift Report (schema-driven equipment log)
   ============================================================ */

const dsState = { schema: null, reportId: null, data: {}, reportDate: '', shift: 'Day', dcName: '', whatsappNumber: '', viewReport: null };

function dsDefaultShift() {
  const h = new Date().getHours();
  return h >= 6 && h < 18 ? 'Day' : 'Night';
}

async function dsEnsureSchema() {
  if (dsState.schema) return dsState.schema;
  const res = await api('GET', '/api/daily-shift-reports/schema');
  dsState.schema = res.schema;
  return dsState.schema;
}

function dsKey(section, field) {
  return `${section.id}::${field.k}`;
}
function dsUnitKey(section, ui, col) {
  return `${section.id}::${ui}::${col.k}`;
}
function dsOptionTone(fieldOrCol, value) {
  const opt = (fieldOrCol.options || []).find((o) => o.v === value);
  return opt?.t || '';
}

function dsMetaHtml() {
  const tech = esc(S.user?.name || 'Technician');
  const dc = esc(dsState.dcName || (S.dcs?.[0]?.name) || 'Not assigned');
  return `
    <span class="ds-meta-item">Technician <strong>${tech}</strong></span>
    <span class="ds-meta-item">Data centre <strong>${dc}</strong></span>
    <label class="ds-meta-item ds-meta-input">Date
      <input type="date" id="dsDate" value="${esc(dsState.reportDate)}" ${dsState.reportId ? 'disabled' : ''} />
    </label>
    <label class="ds-meta-item ds-meta-input">Shift
      <select id="dsShift" ${dsState.reportId ? 'disabled' : ''}>
        <option ${dsState.shift === 'Day' ? 'selected' : ''}>Day</option>
        <option ${dsState.shift === 'Night' ? 'selected' : ''}>Night</option>
      </select>
    </label>`;
}

function dsRenderField(section, f, data, readOnly) {
  const key = dsKey(section, f);
  const value = data[key] ?? '';
  const tone = f.type === 'select' ? dsOptionTone(f, value) : (f.tone && String(value).trim() ? f.tone : '');
  const span = f.span === 2 || f.type === 'textarea' ? ' ds-span-2' : '';
  const toneCls = tone ? ` ds-tone-${tone}` : '';
  if (readOnly) {
    return `<div class="ds-field ro${span}${toneCls}">
      <span class="ds-label">${esc(f.label)}</span>
      <span class="ds-ro-value">${value === '' || value == null ? '—' : esc(String(value))}${f.unit && value !== '' ? ` ${esc(f.unit)}` : ''}</span>
    </div>`;
  }
  let control;
  if (f.type === 'textarea') {
    control = `<textarea data-ds-key="${esc(key)}" rows="3" placeholder="${esc(f.placeholder || '')}">${esc(value)}</textarea>`;
  } else if (f.type === 'select') {
    control = `<select data-ds-key="${esc(key)}">
      <option value="">—</option>
      ${(f.options || []).map((o) => `<option value="${esc(o.v)}" data-tone="${esc(o.t || '')}" ${o.v === value ? 'selected' : ''}>${esc(o.v)}</option>`).join('')}
    </select>`;
  } else {
    control = `<input type="${f.type === 'number' ? 'number' : 'text'}" step="${f.step || 'any'}" data-ds-key="${esc(key)}"
      value="${esc(value)}" placeholder="${esc(f.placeholder || '')}" ${f.unit ? `data-unit="${esc(f.unit)}"` : ''} />`;
  }
  return `<label class="ds-field${span}${toneCls}">
    <span class="ds-label">${esc(f.label)}${f.unit ? ` <em>${esc(f.unit)}</em>` : ''}</span>
    ${control}
  </label>`;
}

function dsRenderUnitCard(section, unit, ui, data, readOnly) {
  const cells = section.columns.map((c) => {
    const key = dsUnitKey(section, ui, c);
    const value = data[key] ?? '';
    const tone = c.type === 'select' ? dsOptionTone(c, value) : '';
    if (readOnly) {
      return `<div class="ds-unit-cell${tone ? ` ds-tone-${tone}` : ''}">
        <span class="ds-label">${esc(c.label)}</span>
        <span class="ds-ro-value">${value === '' ? '—' : esc(String(value))}</span>
      </div>`;
    }
    let input;
    if (c.type === 'select') {
      input = `<select data-ds-key="${esc(key)}">
        <option value="">—</option>
        ${(c.options || []).map((o) => `<option value="${esc(o.v)}" data-tone="${esc(o.t || '')}" ${o.v === value ? 'selected' : ''}>${esc(o.v)}</option>`).join('')}
      </select>`;
    } else {
      input = `<input type="${c.type === 'number' ? 'number' : 'text'}" step="any" data-ds-key="${esc(key)}" value="${esc(value)}" placeholder="${esc(c.placeholder || '')}" />`;
    }
    return `<label class="ds-unit-cell${tone ? ` ds-tone-${tone}` : ''}">
      <span class="ds-label">${esc(c.label)}</span>${input}
    </label>`;
  }).join('');
  const bad = section.columns.some((c) => c.type === 'select' && dsOptionTone(c, data[dsUnitKey(section, ui, c)]) === 'bad');
  return `<div class="ds-unit ${bad ? 'ds-unit-bad' : ''}">
    <div class="ds-unit-head"><span>${esc(unit)}</span>${bad ? '<i class="ds-sev-dot" title="Fault / alarm"></i>' : ''}</div>
    <div class="ds-unit-grid">${cells}</div>
  </div>`;
}

function dsRenderSections(data, readOnly) {
  return dsState.schema.sections.map((section) => {
    if (section.kind === 'fields') {
      return `<section class="ds-section">
        <h3 class="ds-section-title">${esc(section.title)}</h3>
        <div class="ds-fields">${section.fields.map((f) => dsRenderField(section, f, data, readOnly)).join('')}</div>
      </section>`;
    }
    return `<section class="ds-section">
      <h3 class="ds-section-title">${esc(section.title)}</h3>
      <div class="ds-units">${section.units.map((u, ui) => dsRenderUnitCard(section, u, ui, data, readOnly)).join('')}</div>
    </section>`;
  }).join('');
}

function dsSyncMetaInputs() {
  const d = $('#dsDate');
  const s = $('#dsShift');
  if (d) d.addEventListener('change', () => { dsState.reportDate = d.value; });
  if (s) s.addEventListener('change', () => { dsState.shift = s.value; });
}

async function openDailyShift() {
  try { await dsEnsureSchema(); } catch (ex) { return toast(ex.message || 'Could not load report form'); }
  dsState.reportId = null;
  dsState.data = {};
  dsState.reportDate = localDateInputValue();
  dsState.shift = dsDefaultShift();
  dsState.dcName = S.dcs?.[0]?.name || '';
  dsState.whatsappNumber = '';
  dsState.viewReport = null;
  $('#dsShareNumber').value = '';
  $('#btnDsShareCurrent').classList.add('hidden');
  $('#dsMeta').innerHTML = dsMetaHtml();
  $('#dsForm').innerHTML = dsRenderSections(dsState.data, false);
  dsSyncMetaInputs();
  openModal('modalDailyShift');
}

async function resumeDailyShift(id) {
  closeModal('modalDsHistory');
  try {
    await dsEnsureSchema();
    const { report } = await api('GET', `/api/daily-shift-reports/${id}`);
    dsState.reportId = report.id;
    dsState.data = report.data || {};
    dsState.reportDate = report.reportDate;
    dsState.shift = report.shift;
    dsState.dcName = report.dataCentreName || S.dcs?.[0]?.name || '';
    dsState.whatsappNumber = report.whatsappNumber || '';
    $('#dsShareNumber').value = dsState.whatsappNumber;
    $('#btnDsShareCurrent').classList.remove('hidden');
    $('#dsMeta').innerHTML = dsMetaHtml();
    $('#dsForm').innerHTML = dsRenderSections(dsState.data, false);
    dsSyncMetaInputs();
    openModal('modalDailyShift');
    toast(report.status === 'draft' ? 'Draft loaded — continue and save' : 'Report loaded');
  } catch (ex) { toast(ex.message || 'Could not open report'); }
}

async function saveDailyShift(submit) {
  if (!dsState.reportDate) return toast('Report date is required');
  if (!['Day', 'Night'].includes(dsState.shift)) return toast('Select Day or Night shift');
  const btn = submit ? $('#btnDsSubmit') : $('#btnDsDraft');
  btn.disabled = true;
  try {
    const payload = {
      reportDate: dsState.reportDate,
      shift: dsState.shift,
      data: dsState.data,
      status: submit ? 'submitted' : 'draft',
      whatsappNumber: $('#dsShareNumber').value.trim(),
    };
    let result;
    if (dsState.reportId) {
      result = await api('PUT', `/api/daily-shift-reports/${dsState.reportId}`, payload);
    } else {
      result = await api('POST', '/api/daily-shift-reports', payload);
    }
    dsState.reportId = result.report.id;
    dsState.whatsappNumber = result.report.whatsappNumber || '';
    $('#btnDsShareCurrent').classList.remove('hidden');
    if (submit) {
      toast('Daily Shift Report submitted and PDF saved');
      setTimeout(() => closeModal('modalDailyShift'), 800);
      loadDsHistory().catch(() => {});
    } else {
      toast('Draft saved');
      const d = $('#dsDate'); const s = $('#dsShift');
      if (d) d.disabled = true;
      if (s) s.disabled = true;
    }
  } catch (ex) {
    toast(ex.message || 'Could not save report');
  } finally {
    btn.disabled = false;
  }
}

async function openDsHistory() {
  $('#dsHistDate').value = '';
  $('#dsHistShift').value = '';
  openModal('modalDsHistory');
  await loadDsHistory();
}

async function loadDsHistory() {
  const box = $('#dsHistoryRows');
  if (!box) return;
  const date = $('#dsHistDate')?.value || '';
  const shift = $('#dsHistShift')?.value || '';
  const qs = new URLSearchParams();
  if (date) qs.set('date', date);
  if (shift) qs.set('shift', shift);
  try {
    const { items } = await api('GET', `/api/daily-shift-reports?${qs.toString()}`);
    if (!items.length) {
      box.innerHTML = `<tr><td colspan="8" class="muted" style="padding:18px;text-align:center;">No reports match these filters.</td></tr>`;
      return;
    }
    box.innerHTML = items.map((r) => {
      const status = r.status === 'submitted'
        ? '<span class="insp-ok-pill">Submitted</span>'
        : '<span class="insp-bad-pill" style="background:color-mix(in srgb,#b45309 14%,transparent);color:#b45309;">Draft</span>';
      const faults = r.alarmCount > 0
        ? `<span class="insp-bad-pill">${r.faultCount} · 🔥${r.alarmCount}</span>`
        : r.faultCount > 0 ? `<span class="insp-bad-pill">${r.faultCount}</span>` : '<span class="insp-ok-pill">Normal</span>';
      const canResume = r.status === 'draft';
      return `<tr>
        <td class="nowrap">${esc(r.reportDate)}</td>
        <td>${esc(r.shift)}</td>
        <td>${esc(r.technicianName)}</td>
        <td>${esc(r.dataCentreName || '–')}</td>
        <td>${status}</td>
        <td class="center">${faults}</td>
        <td class="nowrap">${r.submittedAt ? esc(fmtDateTime(r.submittedAt)) : '–'}</td>
        <td class="insp-hist-actions">
          <button class="btn ghost small" type="button" data-ds-view="${esc(r.id)}">View</button>
          ${canResume ? `<button class="btn ghost small" type="button" data-ds-resume="${esc(r.id)}">Continue</button>` : ''}
          <a class="btn ghost small" href="/api/daily-shift-reports/${r.id}/pdf" target="_blank" rel="noopener">PDF</a>
          ${reportShareButton('daily_shift', r.id)}
        </td>
      </tr>`;
    }).join('');
  } catch (ex) {
    box.innerHTML = `<tr><td colspan="8" class="muted" style="padding:18px;text-align:center;">${esc(ex.message || 'Could not load history')}</td></tr>`;
  }
}

async function viewDsReport(id) {
  try {
    await dsEnsureSchema();
    const { report } = await api('GET', `/api/daily-shift-reports/${id}`);
    $('#dsViewTitle').textContent = `Daily Shift Report · ${report.reportDate} ${report.shift}`;
    $('#dsViewSub').textContent = `${report.technicianName} · ${report.dataCentreName || 'No data centre'} · ${report.status === 'submitted' ? 'Submitted' : 'Draft'}`;
    $('#dsViewBody').innerHTML = dsRenderSections(report.data || {}, true);
    $('#dsViewPdf').href = `/api/daily-shift-reports/${report.id}/pdf`;
    dsState.viewReport = report;
    openModal('modalDsView');
  } catch (ex) { toast(ex.message || 'Could not open report'); }
}

/* ============================================================
   WhatsApp report delivery
   ============================================================ */

const waState = { config: null, recipients: [], presetType: null, presetId: null, reportItems: [] };

function waDefaultMessage(label) {
  return `Hello,\n\nPlease find attached the NOC report PDF: ${label}.\n\nRegards,\nNOC Desk`;
}

async function openWhatsApp(preset = {}) {
  waState.presetType = preset.reportType || null;
  waState.presetId = preset.reportId || null;
  waState.activityRange = preset.activityRange || null;
  $('#waSendResults').innerHTML = '';
  $('#waSendStatus').textContent = '';
  $('#waExtraNumbers').value = '';
  const typeSel = $('#waReportType');
  if (typeSel) typeSel.value = waState.presetType || 'daily_shift';
  const label = waState.activityRange?.label
    || (waState.presetType === 'activity' ? 'NOC Shift Activity Report' : 'the selected report');
  $('#waMessage').value = waDefaultMessage(label);
  openModal('modalWhatsApp');
  await Promise.all([waLoadConfig(), waLoadRecipients(), waLoadHistory(), waLoadReports()]);
}

async function waLoadConfig() {
  try {
    waState.config = await api('GET', '/api/whatsapp/config');
    const banner = $('#waConfigBanner');
    if (waState.config.configured) {
      banner.className = 'wa-config-banner ok';
      banner.textContent = `WhatsApp Business API connected · Sender ${waState.config.senderNumber || ''} · Messages are sent as PDF documents.`;
    } else {
      banner.className = 'wa-config-banner warn';
      banner.textContent = 'WhatsApp API credentials are not configured yet. Add WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID in the server .env, then restart. Recipients and history still work.';
    }
    const isAdmin = ['admin', 'super_admin'].includes(S.user?.role);
    $('#waAdminBox').classList.toggle('hidden', !isAdmin);
    $('#waSaveWrap').classList.toggle('hidden', !isAdmin);
  } catch (_) { /* banner optional */ }
}

async function waLoadRecipients() {
  const box = $('#waRecipientList');
  try {
    const { items } = await api('GET', '/api/whatsapp/recipients');
    waState.recipients = items;
    if (!items.length) { box.innerHTML = '<span class="muted">No saved numbers yet — add one below.</span>'; return; }
    const isAdmin = ['admin', 'super_admin'].includes(S.user?.role);
    box.innerHTML = items.map((r) => `
      <label class="wa-rcp">
        <input type="checkbox" value="${esc(r.phone)}" checked />
        <span class="wa-rcp-phone">${esc(r.phone)}</span>
        ${r.name ? `<small>${esc(r.name)}</small>` : ''}
        ${isAdmin ? `<button type="button" class="wa-rcp-del" data-wa-del="${esc(r.id)}" title="Remove ${esc(r.phone)}">×</button>` : ''}
      </label>`).join('');
  } catch (ex) {
    box.innerHTML = `<span class="muted">${esc(ex.message)}</span>`;
  }
}

async function waLoadReports() {
  const type = $('#waReportType').value || 'daily_shift';
  const sel = $('#waReportId');
  if (type === 'activity') {
    const range = waState.activityRange;
    sel.innerHTML = `<option value="activity-current">${range?.label ? esc(range.label) : 'NOC Shift Activity Report (current period)'}</option>`;
    sel.value = 'activity-current';
    return;
  }
  sel.innerHTML = '<option value="latest">Latest generated report</option>';
  try {
    if (type === 'daily_shift') {
      const { items } = await api('GET', '/api/daily-shift-reports');
      const ready = items.filter((r) => r.status === 'submitted');
      waState.reportItems = ready;
      sel.innerHTML += ready.map((r) => `<option value="${esc(r.id)}">${esc(r.reportDate)} · ${esc(r.shift)} · ${esc(r.technicianName)}${r.faultCount ? ` · ${r.faultCount} fault(s)` : ''}</option>`).join('');
    } else {
      const { items } = await api('GET', '/api/inspections');
      const ready = items.filter((r) => r.status === 'completed');
      waState.reportItems = ready;
      sel.innerHTML += ready.map((r) => `<option value="${esc(r.id)}">${esc(r.inspectionDate)} · ${esc(r.shift)} · ${esc(r.siteName)}</option>`).join('');
    }
  } catch (_) { /* keep latest option */ }
  if (waState.presetType === type && waState.presetId) sel.value = waState.presetId;
}

function waStatusBadge(status) {
  const map = {
    sent: ['Sent', 'wa-st-sent'], delivered: ['Delivered', 'wa-st-delivered'],
    read: ['Read', 'wa-st-read'], failed: ['Failed', 'wa-st-failed'], queued: ['Queued', 'wa-st-queued'],
  };
  const [label, cls] = map[status] || [status, 'wa-st-queued'];
  return `<span class="wa-status ${cls}">${label}</span>`;
}

async function waLoadHistory() {
  const box = $('#waHistoryRows');
  try {
    const { items } = await api('GET', '/api/whatsapp/messages?limit=80');
    if (!items.length) { box.innerHTML = '<tr><td colspan="5" class="muted" style="padding:14px;text-align:center;">No WhatsApp sends yet.</td></tr>'; return; }
    box.innerHTML = items.map((m) => `<tr>
      <td class="nowrap"><small>${esc(fmtDateTime(m.createdAt))}</small></td>
      <td><small>${esc(m.reportLabel || m.reportType)}</small></td>
      <td class="nowrap">${esc(m.recipientPhone)}</td>
      <td>${waStatusBadge(m.status)}${m.error ? `<div class="wa-err" title="${esc(m.error)}">${esc(String(m.error).slice(0, 60))}</div>` : ''}</td>
      <td>${m.reportId && ['daily_shift', 'inspection'].includes(m.reportType)
        ? reportShareButton(m.reportType, m.reportId) : '<span class="muted">—</span>'}</td>
    </tr>`).join('');
  } catch (ex) {
    box.innerHTML = `<tr><td colspan="5" class="muted">${esc(ex.message)}</td></tr>`;
  }
}

async function waAddRecipient() {
  const phone = $('#waRcpPhone').value.trim();
  const name = $('#waRcpName').value.trim();
  if (!phone) return toast('Enter a WhatsApp number');
  try {
    await api('POST', '/api/whatsapp/recipients', { phone, name });
    $('#waRcpPhone').value = ''; $('#waRcpName').value = '';
    toast('Recipient added');
    waLoadRecipients();
  } catch (ex) { toast(ex.message); }
}

async function waSend() {
  const reportType = $('#waReportType').value;
  const reportId = $('#waReportId').value;
  const message = $('#waMessage').value.trim();
  const checked = [...document.querySelectorAll('#waRecipientList input[type=checkbox]:checked')].map((c) => c.value);
  const extra = $('#waExtraNumbers').value.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  const recipients = [...new Set([...checked, ...extra])];
  if (!recipients.length) return toast('Select or enter at least one WhatsApp number');
  const btn = $('#btnWaSend');
  btn.disabled = true;
  $('#waSendStatus').textContent = 'Sending PDF…';
  $('#waSendResults').innerHTML = '';
  try {
    const payload = {
      reportType, reportId, recipients, message,
      saveRecipients: $('#waSaveNumbers')?.checked || false,
    };
    if (reportType === 'activity' && waState.activityRange) {
      payload.from = waState.activityRange.from;
      payload.to = waState.activityRange.to;
      payload.label = waState.activityRange.label;
    }
    const result = await api('POST', '/api/whatsapp/send', payload);
    const ok = result.results.filter((r) => r.status === 'sent').length;
    const fail = result.results.length - ok;
    $('#waSendStatus').textContent = `Sent to ${ok}${fail ? ` · failed ${fail}` : ''}`;
    $('#waSendResults').innerHTML = result.results.map((r) => `
      <div class="wa-result ${r.status === 'sent' ? 'ok' : 'fail'}">
        <strong>${esc(r.phone)}</strong> ${r.status === 'sent' ? '✓ accepted by WhatsApp' : `✕ ${esc(r.error || 'failed')}`}
      </div>`).join('');
    toast(fail ? `Sent ${ok}, failed ${fail}` : 'Report sent via WhatsApp');
    $('#waExtraNumbers').value = '';
    waLoadHistory();
    waLoadRecipients();
  } catch (ex) {
    $('#waSendStatus').textContent = '';
    $('#waSendResults').innerHTML = `<div class="wa-result fail">${esc(ex.message)}</div>`;
    toast(ex.message || 'Send failed');
  } finally {
    btn.disabled = false;
  }
}

/* ============================================================
   Reusable "Share on WhatsApp" (official wa.me click-to-chat)
   One component used by every report page/view/list.
   ============================================================ */

let waShareCtx = null;

// Same rules as backend normalizeWaNumber.
function normalizeWaNumber(input) {
  const raw = String(input || '').trim();
  let d = raw.replace(/\D/g, '');
  if (!d) return raw ? { ok: false, error: 'Enter digits or leave the number blank' } : { ok: true, digits: '' };
  if (d.startsWith('0')) {
    if (d.length !== 10) return { ok: false, error: 'Use 10 digits, e.g. 0712 345 678' };
    d = `255${d.slice(1)}`;
  }
  if (d.startsWith('255')) {
    if (!/^255[67]\d{8}$/.test(d)) return { ok: false, error: 'Invalid Tanzania number, e.g. +255 712 345 678' };
  } else if (d.length < 10 || d.length > 15) {
    return { ok: false, error: 'Invalid number — include the country code' };
  }
  return { ok: true, digits: d };
}

function buildWaShareText({ title, date, reference, summary, url }) {
  const lines = [`*${title || 'NOC Report'}*`];
  if (date) lines.push(`Date: ${date}`);
  if (reference) lines.push(`Ref: ${reference}`);
  if (summary) lines.push('', summary);
  lines.push('', `View full report: ${url}`, '', 'NOC Desk · Globotech');
  return lines.join('\n');
}

function openWaShare(ctx) {
  waShareCtx = ctx || {};
  const ref = $('#waShareRef');
  if (ref) {
    ref.innerHTML = `<strong>${esc(ctx.title || 'Report')}</strong>`
      + `${ctx.reference ? ` · <span class="mono">${esc(ctx.reference)}</span>` : ''}`
      + `${ctx.date ? ` · ${esc(ctx.date)}` : ''}`;
  }
  const num = ctx.savedNumber || ctx.number || '';
  const input = $('#waShareNumber');
  if (input) { input.value = num; input.classList.remove('invalid'); }
  const err = $('#waShareError'); if (err) err.textContent = '';
  const fb = $('#waShareFallback'); if (fb) { fb.classList.add('hidden'); fb.removeAttribute('href'); }
  const msg = $('#waShareMessage');
  if (msg) msg.value = buildWaShareText({
    title: ctx.title,
    date: ctx.date,
    reference: ctx.reference,
    summary: 'Report details will be added to the message after the secure link is created.',
    url: 'Secure report link will be generated…',
  });
  openModal('modalWaShare');
  setTimeout(() => input?.focus(), 80);
}

async function confirmWaShare() {
  const ctx = waShareCtx;
  if (!ctx) return;
  const input = $('#waShareNumber');
  const err = $('#waShareError');
  const n = normalizeWaNumber(input?.value);
  if (!n.ok) {
    if (err) err.textContent = n.error;
    input?.classList.add('invalid');
    input?.focus();
    return;
  }
  input?.classList.remove('invalid');
  if (err) err.textContent = '';

  const btn = $('#btnWaShareConfirm');
  btn.disabled = true;
  // Open the tab from within the click gesture so popup blockers allow it.
  let win = null;
  try { win = window.open('about:blank', '_blank'); } catch (_) { win = null; }

  try {
    let share = ctx.share || null;
    if (share) {
      if (n.digits) {
        await api('PUT', `/api/report-shares/${encodeURIComponent(share.token)}/recipient`, {
          whatsappNumber: n.digits,
        });
        share = { ...share, whatsappNumber: n.digits };
      }
    } else {
      const payload = { reportType: ctx.reportType, whatsappNumber: n.digits };
      if (ctx.reportId) payload.reportId = ctx.reportId;
      if (ctx.reportType === 'activity') {
        payload.from = ctx.from || reportRange?.from;
        payload.to = ctx.to || reportRange?.to;
        payload.label = ctx.label || reportRange?.label;
      }
      share = await api('POST', '/api/report-shares', payload);
    }
    const text = buildWaShareText({
      title: share.title || ctx.title,
      date: share.date || ctx.date,
      reference: share.reference || ctx.reference,
      summary: share.messageSummary,
      url: share.url,
    });
    const waUrl = `https://wa.me/${n.digits ? `${n.digits}?` : '?'}text=${encodeURIComponent(text)}`;
    const msg = $('#waShareMessage'); if (msg) msg.value = text;
    const fb = $('#waShareFallback');
    if (fb) { fb.href = waUrl; fb.classList.remove('hidden'); }
    if (win) {
      win.location.href = waUrl;
      btn.textContent = 'Opened in WhatsApp';
      if (err) err.textContent = n.digits
        ? 'Opened in WhatsApp. Tap Send there to share the report.'
        : 'Choose a contact in WhatsApp, then tap Send to share the report.';
      toast('Opened in WhatsApp');
    } else {
      btn.textContent = 'Open WhatsApp';
      if (err) err.textContent = n.digits
        ? 'The message is ready. Tap Open WhatsApp to continue.'
        : 'Choose a contact in WhatsApp after it opens, then tap Send.';
    }
    if (n.digits) ctx.savedNumber = n.digits;
    ctx.share = share;
    if (ctx.reportType === 'activity') {
      activityReportShare = share;
      if (n.digits) $('#reportWaNumber').value = n.digits;
    }
  } catch (ex) {
    if (win) { try { win.close(); } catch (_) {} }
    if (err) err.textContent = ex.message || 'Could not create the report link';
    toast(ex.message || 'Could not create the report link');
  } finally {
    btn.disabled = false;
  }
}

/* ============================================================
   Wiring
   ============================================================ */

function initEvents() {
  // Navigation
  $('#sideNav').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-view]');
    if (btn) navigate(btn.dataset.view);
  });
  window.addEventListener('popstate', () => renderRouteFromLocation());

  const runDashboardAction = (card) => {
    if (!card) return;
    try {
      const action = JSON.parse(card.dataset.dashboardAction);
      navigate(action.view, action);
    } catch (_) { toast('That dashboard shortcut could not be opened'); }
  };
  $('#connectionRetry').addEventListener('click', () => retryConnection());
  $('#btnInstallAndroidUpdate').addEventListener('click', installAndroidUpdate);
  window.addEventListener('offline', () => setConnectionStatus(false));
  window.addEventListener('online', () => retryConnection(false));
  $('#dashContent').addEventListener('click', (e) => runDashboardAction(e.target.closest('[data-dashboard-action]')));
  $('#dashContent').addEventListener('keydown', (e) => {
    const card = e.target.closest('[data-dashboard-action]');
    if (card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); runDashboardAction(card); }
  });
  $('#btnSlaDashboard').addEventListener('click', () => navigate('dashboard'));
  $('#slaTicketRows').addEventListener('click', (e) => {
    const row = e.target.closest('[data-sla-ticket]');
    if (row) selectTicket(Number(row.dataset.slaTicket));
  });
  $('#slaTicketRows').addEventListener('keydown', (e) => {
    const row = e.target.closest('[data-sla-ticket]');
    if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); selectTicket(Number(row.dataset.slaTicket)); }
  });

  // Logo refreshes the app and returns to the dashboard.
  const brand = $('#brandHome');
  if (brand) {
    brand.addEventListener('click', () => {
      if (!S.user) return;
      history.replaceState({ view: 'dashboard' }, '', routeHash('dashboard'));
      window.location.reload();
    });
  }

  // Topbar
  $('#btnLogout').addEventListener('click', logout);
  $('#btnQuickLogout').addEventListener('click', logout);
  $('#btnNotifications').addEventListener('click', () => navigate('notifications'));
  $('#btnQuickNotifications').addEventListener('click', () => {
    $('#quickMenu').classList.add('hidden');
    $('#btnMenuToggle').setAttribute('aria-expanded', 'false');
    navigate('notifications');
  });
  $('#btnTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next);
  });
  $('#themeOptions').addEventListener('click', (e) => {
    const button = e.target.closest('[data-theme-choice]');
    if (button) applyTheme(button.dataset.themeChoice);
  });
  $('#btnQuickTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next);
    renderTopbar();
  });
  $('#btnAccount').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#quickMenu').classList.add('hidden');
    $('#btnMenuToggle').setAttribute('aria-expanded', 'false');
    const menu = $('#accountMenu');
    menu.classList.toggle('hidden');
    $('#btnAccount').setAttribute('aria-expanded', menu.classList.contains('hidden') ? 'false' : 'true');
  });
  const openAccount = () => {
    $('#quickMenu').classList.add('hidden');
    $('#btnMenuToggle').setAttribute('aria-expanded', 'false');
    navigate('settings');
  };
  $('#btnAccountSettings').addEventListener('click', openAccount);
  $('#btnQuickAccount').addEventListener('click', openAccount);
  $('#btnMenuToggle').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#accountMenu').classList.add('hidden');
    $('#btnAccount').setAttribute('aria-expanded', 'false');
    const menu = $('#quickMenu');
    menu.classList.toggle('hidden');
    $('#btnMenuToggle').setAttribute('aria-expanded', menu.classList.contains('hidden') ? 'false' : 'true');
  });
  const closeTopbarMenus = () => {
    $('#accountMenu').classList.add('hidden');
    $('#quickMenu').classList.add('hidden');
    $('#btnAccount').setAttribute('aria-expanded', 'false');
    $('#btnMenuToggle').setAttribute('aria-expanded', 'false');
  };

  // Use capture so another control cannot swallow the click before menus close.
  document.addEventListener('pointerdown', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || (!target.closest('.account-wrap') && !target.closest('#btnMenuToggle') && !target.closest('#quickMenu'))) {
      closeTopbarMenus();
    }
  }, true);

  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target || (!target.closest('.account-wrap'))) {
      $('#accountMenu').classList.add('hidden');
      $('#btnAccount').setAttribute('aria-expanded', 'false');
    }
    if (!target || (!target.closest('#btnMenuToggle') && !target.closest('#quickMenu'))) {
      $('#quickMenu').classList.add('hidden');
      $('#btnMenuToggle').setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    $('#accountMenu').classList.add('hidden');
    $('#quickMenu').classList.add('hidden');
    $('#btnAccount').setAttribute('aria-expanded', 'false');
    $('#btnMenuToggle').setAttribute('aria-expanded', 'false');
  });

  const closeTopbarMenusOnDesktop = window.matchMedia('(min-width: 721px)');
  const handleTopbarBreakpoint = (event) => {
    if (!event.matches) return;
    $('#accountMenu').classList.add('hidden');
    $('#quickMenu').classList.add('hidden');
    $('#btnAccount').setAttribute('aria-expanded', 'false');
    $('#btnMenuToggle').setAttribute('aria-expanded', 'false');
  };
  if (closeTopbarMenusOnDesktop.addEventListener) {
    closeTopbarMenusOnDesktop.addEventListener('change', handleTopbarBreakpoint);
  } else {
    closeTopbarMenusOnDesktop.addListener(handleTopbarBreakpoint);
  }
  window.addEventListener('resize', () => {
    if (window.innerWidth > 720) closeTopbarMenus();
  });
  handleTopbarBreakpoint(closeTopbarMenusOnDesktop);
  $('#btnAvailability').addEventListener('click', async () => {
    const next = isOnsite(S.user.availability) ? 'OFFSITE' : 'ONSITE';
    try {
      await api('POST', '/api/users/me/shift', { shift: next });
      S.user.availability = next;
      renderTopbar();
      toast(`Status set to ${next === 'ONSITE' ? 'Onsite' : 'Offsite'}`);
      if (S.view === 'dashboard') renderDashboard();
    } catch (ex) { toast(ex.message); }
  });

  // Tickets filters
  $('#searchInput').addEventListener('input', debounce((e) => { S.filters.search = e.target.value; S.filters.resolved = ''; S.filters.excludeClosed = ''; S.filters.unassigned = ''; persistCurrentRoute(); loadTickets(); }));
  $('#filterStatus').addEventListener('change', (e) => { S.filters.status = e.target.value; S.filters.resolved = ''; persistCurrentRoute(); loadTickets(); });
  $('#filterSeverity').addEventListener('change', (e) => { S.filters.severity = e.target.value; S.filters.excludeClosed = ''; persistCurrentRoute(); loadTickets(); });
  $('#filterSite').addEventListener('change', (e) => { S.filters.site = e.target.value; persistCurrentRoute(); loadTickets(); });
  $('#filterAssignee').addEventListener('change', (e) => { S.filters.assignee = e.target.value; persistCurrentRoute(); loadTickets(); });
  $('#btnClearFilters').addEventListener('click', () => {
    S.filters = { search: '', status: '', severity: '', site: '', assignee: '', resolved: '', excludeClosed: '', unassigned: '' };
    $('#searchInput').value = '';
    $('#filterStatus').value = '';
    $('#filterSeverity').value = '';
    $('#filterSite').value = '';
    $('#filterAssignee').value = '';
    persistCurrentRoute();
    loadTickets();
  });
  $('#btnClearEmpty').addEventListener('click', () => $('#btnClearFilters').click());

  // Ticket table + detail
  document.querySelectorAll('.ticket-table thead [data-sort]').forEach((th) => {
    th.setAttribute('role', 'button');
    th.setAttribute('tabindex', '0');
    const toggleSort = () => {
      const key = th.dataset.sort;
      if (S.sort.key === key) S.sort.dir = S.sort.dir === 'asc' ? 'desc' : 'asc';
      else S.sort = { key, dir: 'asc' };
      persistCurrentRoute();
      renderTicketTable();
    };
    th.addEventListener('click', toggleSort);
    th.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleSort(); }
    });
  });

  $('#ticketRows').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-id]');
    if (row) selectTicket(Number(row.dataset.id));
  });

  // Ticket page: conversation, composer, side panel
  $('#conversation').addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-view-attachment]');
    if (trigger) openAttachmentViewer(trigger.dataset.viewAttachment);
  });
  $('#btnDeleteViewedAttachment').addEventListener('click', deleteViewedAttachment);
  $('#btnBackToQueue').addEventListener('click', () => { stopTicketPoll(); navigate('tickets'); });
  $('#btnSendReply').addEventListener('click', sendReply);
  $('#replyText').addEventListener('input', (e) => {
    const ticketId = Number(e.target.dataset.ticketId);
    if (ticketId > 0) writeReplyDraft(ticketId, e.target.value);
  });
  $('#btnAttach').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#attachMenu').classList.toggle('hidden');
  });
  $('#menuUpload').addEventListener('click', () => {
    $('#attachMenu').classList.add('hidden');
    $('#attachInput').click();
  });
  $('#menuCamera').addEventListener('click', () => openCamera('reply'));
  $('#btnCapture').addEventListener('click', capturePhoto);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.reply-box')) $('#attachMenu').classList.add('hidden');
  });
  $('#attachInput').addEventListener('change', (e) => {
    for (const file of e.target.files) {
      const ext = file.name.split('.').pop().toLowerCase();
      if (!ALLOWED_FILE_MIMES[ext] || !ALLOWED_FILE_MIMES[ext].includes(file.type.toLowerCase())) {
        toast(`${file.name}: file type or MIME type is not supported`);
        continue;
      }
      if (file.size > 10 * 1024 * 1024) { toast(`${file.name} is larger than 10 MB and was skipped`); continue; }
      S.pendingFiles.push(file);
    }
    e.target.value = '';
    renderPendingFiles();
  });
  $('#pendingFiles').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-file]');
    if (!btn) return;
    S.pendingFiles.splice(Number(btn.dataset.removeFile), 1);
    renderPendingFiles();
  });
  $('#replyText').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendReply(); }
  });
  $('#conversation').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-reply-to]');
    if (!btn) return;
    S.replyTargetActivityId = Number(btn.dataset.replyTo);
    S.replyTargetName = btn.dataset.replyName || 'participant';
    $('#replyTargetText').textContent = `Replying to ${S.replyTargetName}`;
    $('#replyTargetBar').classList.remove('hidden');
    $('#replyText').focus();
  });
  $('#btnClearReplyTarget').addEventListener('click', () => {
    S.replyTargetActivityId = null;
    S.replyTargetName = '';
    $('#replyTargetBar').classList.add('hidden');
  });

  $('#view-ticket').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action], [data-remove-assignee], [data-remove-tag], [data-call-user]');
    if (!btn || !S.ticket) return;
    if (btn.dataset.callUser) {
      startOutgoingCall(btn.dataset.callUser, btn.dataset.callName || 'User');
      return;
    }
    if (btn.dataset.action === 'start-call') {
      const sel = $('#callParticipantSelect');
      const opt = sel && sel.options[sel.selectedIndex];
      if (sel && sel.value) startOutgoingCall(sel.value, opt ? opt.dataset.name || '' : '');
      return;
    }
    if (btn.dataset.removeAssignee) {
      const ids = (S.ticket.assignees || []).map((a) => a.id).filter((id) => id !== btn.dataset.removeAssignee);
      return patchTicket({ assigneeIds: ids });
    }
    if (btn.dataset.removeTag) {
      try {
        S.ticket = await api('DELETE', `/api/tickets/${S.ticket.id}/tags/${btn.dataset.removeTag}`);
        renderTicketView();
        toast('Tag removed');
      } catch (ex) { toast(ex.message); }
      return;
    }
    if (btn.dataset.action === 'notify') openNotify(S.ticket.id);
    else if (btn.dataset.action === 'resend-outbound') {
      btn.disabled = true;
      try {
        const result = await api('POST', `/api/tickets/${S.ticket.id}/resend-outbound`, {});
        const failures = [
          ...(result.emails || []).filter((item) => !item.ok).map((item) => `email ${item.recipient}`),
          ...(result.whatsapp || []).filter((item) => !item.ok).map((item) => `WhatsApp ${item.number}`),
        ];
        toast(failures.length
          ? `Message delivery still failed for ${failures.join(', ')}`
          : (result.emails?.length || result.whatsapp?.length)
            ? 'Failed messages resent successfully'
            : 'There are no failed messages to resend');
      } catch (ex) {
        toast(`Could not resend failed messages: ${ex.message}`);
      } finally {
        btn.disabled = false;
      }
    }
    else if (btn.dataset.action === 'save-resolution') patchTicket({ resolutionNotes: $('#resolutionNotes').value.trim() });
    else if (btn.dataset.action === 'save-reminder') {
      const value = $('#pendingUntilInput') ? $('#pendingUntilInput').value : '';
      patchTicket({ pendingUntil: value ? new Date(value).toISOString() : null });
    }
  });

  $('#view-ticket').addEventListener('change', async (e) => {
    const el = e.target.closest('[data-field]');
    if (!el || !S.ticket) return;
    if (el.dataset.field === 'status') {
      const payload = { status: el.value };
      if (el.value === 'Pending reminder' && $('#pendingUntilInput') && $('#pendingUntilInput').value) {
        payload.pendingUntil = new Date($('#pendingUntilInput').value).toISOString();
      }
      patchTicket(payload);
    } else if (el.dataset.field === 'severity') patchTicket({ severity: el.value });
    else if (el.dataset.field === 'add-assignee' && el.value) {
      const ids = (S.ticket.assignees || []).map((a) => a.id);
      patchTicket({ assigneeIds: [...ids, el.value] });
    } else if (el.dataset.field === 'add-tag' && el.value) {
      try {
        S.ticket = await api('POST', `/api/tickets/${S.ticket.id}/tags`, { userId: el.value });
        renderTicketView();
        toast('User tagged');
      } catch (ex) { toast(ex.message); }
    }
  });

  // New alert ticket and private evidence uploads
  $('#btnNewTicket').addEventListener('click', () => { resetNewForm(); populateDcSelects(); populateSupervisorSelect(); openModal('modalNew'); });
  $('#formNew').addEventListener('submit', submitNewTicket);
  $('#fSite').addEventListener('change', refreshFormAssignees);
  $('#formNew').addEventListener('input', (e) => {
    const t = e.target;
    const invalidEl = t.classList?.contains('invalid') ? t : t.closest?.('.invalid');
    if (invalidEl) invalidEl.classList.remove('invalid');
  });
  $('#btnNewFileUpload').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#newTicketAttachMenu');
    menu.classList.toggle('hidden');
    $('#btnNewFileUpload').setAttribute('aria-expanded', menu.classList.contains('hidden') ? 'false' : 'true');
  });
  $('#btnNewChooseFiles').addEventListener('click', () => {
    $('#newTicketAttachMenu').classList.add('hidden');
    $('#btnNewFileUpload').setAttribute('aria-expanded', 'false');
    $('#newTicketFileInput').click();
  });
  $('#btnNewCamera').addEventListener('click', () => {
    $('#newTicketAttachMenu').classList.add('hidden');
    $('#btnNewFileUpload').setAttribute('aria-expanded', 'false');
    openCamera('new-ticket');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.alert-details-composer')) {
      $('#newTicketAttachMenu').classList.add('hidden');
      $('#btnNewFileUpload').setAttribute('aria-expanded', 'false');
    }
  });
  $('#newTicketFileInput').addEventListener('change', (e) => {
    addNewTicketFiles(e.target.files);
    e.target.value = '';
  });
  $('#fDescription').addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItems = items.filter((item) => item.kind === 'file' && /^image\//i.test(item.type));
    if (!imageItems.length) return; // allow normal text paste
    const files = imageItems.map((item, i) => {
      const file = item.getAsFile();
      if (!file) return null;
      const type = (file.type || 'image/png').toLowerCase();
      const extByType = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
      const ext = extByType[type];
      if (!ext) return null;
      const name = `pasted-image-${Date.now()}-${i + 1}.${ext}`;
      return new File([file], name, { type, lastModified: Date.now() });
    }).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    addNewTicketFiles(files);
  });
  $('#newTicketFiles').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-new-file]');
    if (!btn) return;
    S.newTicketFiles.splice(Number(btn.dataset.removeNewFile), 1);
    renderNewTicketFiles();
  });

  // Notify modal
  $('#btnSendNotify').addEventListener('click', sendNotify);
  $('#btnCopyNotify').addEventListener('click', async () => {
    const ok = await copyText($('#nMessage').value);
    toast(ok ? 'Message copied to clipboard' : 'Could not copy – select the text manually');
  });
  $('#btnEmailNotify').addEventListener('click', () => {
    const t = S.notifyTicket;
    if (!t) return;
    const address = TEAMS[t.team]?.email || '';
    const subject = `[${sevLabel(t.severity)}] ${t.number} · ${t.title}`;
    window.location.href = `mailto:${address}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent($('#nMessage').value)}`;
  });

  // Export / legacy import (toolbar buttons removed; bindings kept optional)
  $('#btnExport')?.addEventListener('click', exportData);
  $$('.js-open-report').forEach((btn) => btn.addEventListener('click', openReportModal));
  $('#btnGenerateReport').addEventListener('click', generateActivityReport);
  $('#btnPrintReport').addEventListener('click', printActivityReport);
  $('#btnActivityShareView')?.addEventListener('click', openActivityWaShare);
  $('#btnSendReportAll')?.addEventListener('click', sendActivityReportAll);
  $('#btnReportWaShare')?.addEventListener('click', openActivityWaShare);
  $('#reportShift').addEventListener('change', applyReportShiftPreset);
  $('#reportDate').addEventListener('change', updateReportShiftHint);
  ['#reportStart', '#reportEnd'].forEach((selector) => {
    $(selector).addEventListener('change', () => {
      $('#reportShift').value = 'custom';
      updateReportShiftHint();
    });
  });

  // Technician hourly inspection checklist
  $('#btnOpenInspection')?.addEventListener('click', openInspectionModal);
  $('#btnInspStart')?.addEventListener('click', startInspection);
  $('#btnInspHistory')?.addEventListener('click', openInspHistory);
  $('#btnInspSave')?.addEventListener('click', () => saveInspHour(false));
  $('#btnInspSaveNext')?.addEventListener('click', () => saveInspHour(true));
  $('#btnInspGenerate')?.addEventListener('click', generateInspection);
  $('#btnInspShare')?.addEventListener('click', () => {
    const report = inspState.report;
    if (!report) return toast('Open a saved inspection report first');
    openWaShare({
      reportType: 'inspection',
      reportId: report.id,
      title: 'Hourly Data Centre Inspection Checklist',
      reference: `INS-${report.inspectionDate}-${report.shift}`,
      date: report.inspectionDate,
      savedNumber: report.whatsappNumber || $('#inspWhatsappNumber').value.trim(),
    });
  });
  $('#inspHours')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-insp-hour]');
    if (chip) selectInspHour(Number(chip.dataset.inspHour));
  });
  $('#inspActivities')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-insp-choice]');
    if (!btn) return;
    const act = btn.dataset.act;
    const val = btn.dataset.inspChoice;
    const idx = inspState.currentHour;
    inspState.draft[idx] = inspState.draft[idx] || {};
    const prev = inspState.draft[idx][act] || {};
    inspState.draft[idx][act] = { s: val, r: prev.r || '' };
    renderInspActivities();
    renderInspHours();
  });
  $('#inspActivities')?.addEventListener('input', (e) => {
    const input = e.target.closest('[data-insp-remark]');
    if (!input) return;
    const act = input.dataset.inspRemark;
    const idx = inspState.currentHour;
    inspState.draft[idx] = inspState.draft[idx] || {};
    const current = inspState.draft[idx][act] || { s: 'notok', r: '' };
    inspState.draft[idx][act] = { ...current, s: current.s === 'ok' ? 'notok' : current.s, r: input.value };
  });
  $('#inspHistoryRows')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-insp-resume]');
    if (btn) resumeInspection(btn.dataset.inspResume);
  });
  $('#inspSiteName')?.addEventListener('change', () => {
    const match = (S.dcs || []).find((d) => d.name.toLowerCase() === $('#inspSiteName').value.trim().toLowerCase());
    if (match?.code && !$('#inspSiteCode').value.trim()) $('#inspSiteCode').value = match.code;
  });

  // Technician Daily Shift Report
  $('#btnOpenDailyShift')?.addEventListener('click', openDailyShift);
  $('#btnDsDraft')?.addEventListener('click', () => saveDailyShift(false));
  $('#btnDsSubmit')?.addEventListener('click', () => saveDailyShift(true));
  $('#btnDsShareCurrent')?.addEventListener('click', () => {
    if (!dsState.reportId) return toast('Save the report before sharing it');
    openWaShare({
      reportType: 'daily_shift',
      reportId: dsState.reportId,
      title: 'Daily Shift Report',
      reference: `DSR-${dsState.reportDate}-${dsState.shift}`,
      date: dsState.reportDate,
      savedNumber: $('#dsShareNumber').value.trim() || dsState.whatsappNumber,
    });
  });
  $('#btnDsHistory')?.addEventListener('click', openDsHistory);
  $('#btnDsHistFilter')?.addEventListener('click', loadDsHistory);
  $('#btnDsHistClear')?.addEventListener('click', () => { $('#dsHistDate').value = ''; $('#dsHistShift').value = ''; loadDsHistory(); });
  $('#dsHistoryRows')?.addEventListener('click', (e) => {
    const resume = e.target.closest('[data-ds-resume]');
    const view = e.target.closest('[data-ds-view]');
    if (resume) resumeDailyShift(resume.dataset.dsResume);
    else if (view) viewDsReport(view.dataset.dsView);
  });

  // WhatsApp report delivery
  $('#btnOpenWhatsApp')?.addEventListener('click', () => openWhatsApp());
  $('#btnWaSend')?.addEventListener('click', waSend);
  $('#btnWaShareSelected')?.addEventListener('click', () => {
    const reportType = $('#waReportType').value;
    const reportId = $('#waReportId').value;
    if (reportType === 'activity') {
      const range = waState.activityRange || reportRange;
      if (!range) return toast('Generate an activity report first');
      return openWaShare({
        reportType, from: range.from, to: range.to, label: range.label,
        activity: reportData,
        title: 'NOC Shift Activity Report', date: range.label,
        reference: activityReportShare?.reference || '',
        savedNumber: activityReportShare?.whatsappNumber || '',
        share: activityReportShare,
      });
    }
    const selected = reportId === 'latest'
      ? waState.reportItems[0]
      : waState.reportItems.find((item) => item.id === reportId);
    if (!selected) return toast('Choose a saved report first');
    openWaShare({
      reportType,
      reportId: selected.id,
      title: reportType === 'daily_shift' ? 'Daily Shift Report' : 'Hourly Data Centre Inspection Checklist',
      reference: reportType === 'daily_shift'
        ? `DSR-${selected.reportDate}-${selected.shift}`
        : `INS-${selected.inspectionDate}-${selected.shift}`,
      date: selected.reportDate || selected.inspectionDate,
      savedNumber: selected.whatsappNumber || '',
    });
  });
  $('#btnWaRefresh')?.addEventListener('click', waLoadHistory);
  $('#btnWaAddRcp')?.addEventListener('click', waAddRecipient);
  $('#waReportType')?.addEventListener('change', waLoadReports);
  $('#waReportId')?.addEventListener('change', () => {
    const button = $('#btnWaShareSelected');
    if (button) button.disabled = !$('#waReportId').value;
  });
  $('#waRecipientList')?.addEventListener('click', (e) => {
    const del = e.target.closest('[data-wa-del]');
    if (!del) return;
    e.preventDefault();
    e.stopPropagation();
    api('DELETE', `/api/whatsapp/recipients/${del.dataset.waDel}`)
      .then(() => { toast('Recipient removed'); waLoadRecipients(); })
      .catch((ex) => toast(ex.message));
  });
  $('#dsViewWhatsApp')?.addEventListener('click', async () => {
    const id = $('#dsViewPdf')?.getAttribute('href')?.split('/').pop();
    if (!id) return;
    try {
      const { report } = await api('GET', `/api/daily-shift-reports/${id}`);
      closeModal('modalDsView');
      openWaShare({
        reportType: 'daily_shift', reportId: id,
        title: 'Daily Shift Report', date: report.reportDate,
        reference: `DSR-${report.reportDate}-${report.shift}`,
        savedNumber: report.whatsappNumber,
      });
    } catch (e) { toast(e.message); }
  });

  // Reusable WhatsApp share confirm + entry points on list rows / SLA / inspection
  $('#btnWaShareConfirm')?.addEventListener('click', confirmWaShare);
  document.addEventListener('click', async (e) => {
    const dsBtn = e.target.closest('[data-ds-wa]');
    if (dsBtn) {
      const id = dsBtn.dataset.dsWa;
      try {
        const { report } = await api('GET', `/api/daily-shift-reports/${id}`);
        openWaShare({ reportType: 'daily_shift', reportId: id, title: 'Daily Shift Report', date: report.reportDate, reference: `DSR-${report.reportDate}-${report.shift}`, savedNumber: report.whatsappNumber });
      } catch (err) { toast(err.message); }
      return;
    }
    const inspBtn = e.target.closest('[data-insp-wa]');
    if (inspBtn) {
      const id = inspBtn.dataset.inspWa;
      try {
        const { report } = await api('GET', `/api/inspections/${id}`);
        openWaShare({ reportType: 'inspection', reportId: id, title: 'Hourly Inspection Checklist', date: report.inspectionDate, reference: `INS-${report.inspectionDate}-${report.shift}`, savedNumber: report.whatsappNumber });
      } catch (err) { toast(err.message); }
      return;
    }
  });
  $('#btnSlaWa')?.addEventListener('click', async () => {
    try {
      const data = await api('GET', '/api/sla-performance');
      const today = new Date().toISOString().slice(0, 10);
      openWaShare({ reportType: 'sla', sla: data, title: 'SLA Performance Report', date: today, reference: `SLA-${today}` });
    } catch (err) { toast(err.message); }
  });
  $('#dsForm')?.addEventListener('input', (e) => {
    const input = e.target.closest('[data-ds-key]');
    if (!input) return;
    dsState.data[input.dataset.dsKey] = input.value;
  });
  $('#dsForm')?.addEventListener('change', (e) => {
    const input = e.target.closest('[data-ds-key]');
    if (!input) return;
    dsState.data[input.dataset.dsKey] = input.value;
    const field = input.closest('.ds-field, .ds-unit-cell');
    if (field && input.tagName === 'SELECT') {
      const opt = input.selectedOptions?.[0];
      const tone = opt?.dataset?.tone || '';
      field.classList.remove('ds-tone-ok', 'ds-tone-warn', 'ds-tone-bad');
      if (tone) field.classList.add(`ds-tone-${tone}`);
      const unit = input.closest('.ds-unit');
      if (unit) {
        const bad = unit.querySelector('.ds-unit-cell.ds-tone-bad');
        unit.classList.toggle('ds-unit-bad', Boolean(bad));
      }
    }
  });
  $('#btnImport')?.addEventListener('click', openLegacyImport);
  $('#btnLegacyConfirm').addEventListener('click', confirmLegacyImport);
  $('#btnLegacyImport').addEventListener('click', openLegacyImport);

  // Users
  $('#btnAddUser').addEventListener('click', () => openUserModal(null));
  $('#formUser').addEventListener('submit', submitUserForm);
  $('#userRows').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-user-action]');
    if (!btn) return;
    const row = e.target.closest('tr[data-user-id]');
    userRowAction(row.dataset.userId, btn.dataset.userAction);
  });
  const updateUserFilters = () => { S.userFilters.page = 1; persistCurrentRoute(); renderUsersTable(); };
  $('#userSearch').addEventListener('input', debounce((e) => { S.userFilters.search = e.target.value; updateUserFilters(); }));
  $('#userRoleFilter').addEventListener('change', (e) => { S.userFilters.role = e.target.value; updateUserFilters(); });
  $('#userDcFilter').addEventListener('change', (e) => { S.userFilters.dc = e.target.value; updateUserFilters(); });
  $('#userStatusFilter').addEventListener('change', (e) => { S.userFilters.status = e.target.value; updateUserFilters(); });
  $('#userAvailabilityFilter').addEventListener('change', (e) => { S.userFilters.availability = e.target.value; updateUserFilters(); });
  $('#userPager').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page]');
    if (!btn || btn.disabled) return;
    S.userFilters.page = Number(btn.dataset.page);
    persistCurrentRoute();
    renderUsersTable();
  });
  $('#uRole').addEventListener('change', syncUserRoleFields);

  // Data centres
  $('#btnAddDc').addEventListener('click', () => openDcModal(null));
  $('#formDc').addEventListener('submit', submitDcForm);
  $('#dcRows').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dc-action]');
    if (!btn) return;
    const row = e.target.closest('tr[data-dc-id]');
    dcRowAction(row.dataset.dcId, btn.dataset.dcAction);
  });

  // Audit
  $('#auditSearch').addEventListener('input', debounce((e) => { S.auditFilters.search = e.target.value; persistCurrentRoute(); renderAuditView(); }));
  $('#auditEntityFilter').addEventListener('change', (e) => { S.auditFilters.entity = e.target.value; persistCurrentRoute(); renderAuditView(); });
  $('#btnAuditRefresh').addEventListener('click', () => renderAuditView());

  // Alarms
  $('#alarmDcSelect').addEventListener('change', (e) => {
    S.alarmDcId = e.target.value;
    S.alarmAllDataCentres = !S.alarmDcId;
    S.alarmSelection.clear();
    persistCurrentRoute();
    loadAlarms();
    renderAivaStatus();
  });
  $('#btnAlarmRefresh').addEventListener('click', alarmSync);
  $('#btnCopyAlarmPrompt').addEventListener('click', async () => {
    const ok = await copyText(ALARM_AGENT_PROMPT);
    toast(ok ? 'Agent prompt copied to clipboard' : 'Could not copy - select the guide text manually');
  });
  $('#btnAlarmCreate').addEventListener('click', openAssignModal);
  $('#btnAlarmClearSelection').addEventListener('click', () => {
    S.alarmSelection.clear();
    $$('.alarm-check').forEach((c) => { c.checked = false; });
    $('#alarmSelectAll').checked = false;
    updateAlarmSelectionBar();
  });
  $('#alarmSelectAll').addEventListener('change', (e) => {
    const on = e.target.checked;
    S.alarmSelection.clear();
    $$('.alarm-check:not(:disabled)').forEach((c) => {
      c.checked = on;
      if (on) S.alarmSelection.add(c.closest('tr').dataset.alarmId);
    });
    updateAlarmSelectionBar();
  });
  $('#alarmRows').addEventListener('change', (e) => {
    if (!e.target.classList.contains('alarm-check')) return;
    const id = e.target.closest('tr').dataset.alarmId;
    if (e.target.checked) S.alarmSelection.add(id); else S.alarmSelection.delete(id);
    updateAlarmSelectionBar();
  });
  $('#btnAssignConfirm').addEventListener('click', confirmAssign);

  // Settings
  $('#btnAivaSave').addEventListener('click', saveAivaSettings);
  $('#btnAivaSync').addEventListener('click', aivaSyncNow);
  $('#btnAivaImport').addEventListener('click', () => $('#aivaImportFile').click());
  $('#aivaImportFile').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) importAivaJson(file);
    e.target.value = '';
  });
  $('#btnSlaSave').addEventListener('click', saveSla);
  $('#btnChangePassword').addEventListener('click', () => { $('#formPassword').reset(); openModal('modalPassword'); });
  $('#formPassword').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('#pNew').value !== $('#pNew2').value) return toast('The new passwords do not match');
    try {
      await api('POST', '/api/auth/change-password', {
        currentPassword: $('#pCurrent').value,
        newPassword: $('#pNew').value,
      });
      closeModal('modalPassword');
      toast('Password changed');
    } catch (ex) { toast(ex.message); }
  });

  // Notifications
  $('#btnReadAll').addEventListener('click', async () => {
    try {
      await api('POST', '/api/notifications/read', { all: true });
      await renderNotificationsView();
      toast('All notifications marked read');
    } catch (ex) { toast(ex.message); }
  });
  $('#notificationList').addEventListener('keydown', (e) => {
    const item = e.target.closest('[data-notif-id]');
    if (item && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); item.click(); }
  });
  $('#notificationList').addEventListener('click', async (e) => {
    const item = e.target.closest('[data-notif-id]');
    if (!item) return;
    const id = Number(item.dataset.notifId);
    const notif = S.notifications.items.find((n) => n.id === id);
    if (notif && !notif.readAt) {
      try { await markNotificationsOpened([id]); } catch (ex) { return toast(ex.message); }
    }
    if (notif && notif.type === 'missed_call') {
      await navigate('calls');
      return;
    }
    if (notif && notif.ticketId) {
      await selectTicket(notif.ticketId);
      if (notif.activityId) {
        const target = document.querySelector(`[data-msg-id="${notif.activityId}"], [data-activity-id="${notif.activityId}"]`);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.classList.add('activity-target');
          setTimeout(() => target.classList.remove('activity-target'), 2400);
        }
      }
    }
  });

  // Token modal
  $('#btnCopyToken').addEventListener('click', async () => {
    const ok = await copyText($('#tokenLink').value);
    toast(ok ? 'Setup link copied' : 'Could not copy – copy it manually');
  });

  // Modal close buttons & backdrops
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-close]');
    if (btn) closeModal(btn.dataset.close);
  });
  $$('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) closeModal(backdrop.id); });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const open = $$('.modal-backdrop:not(.hidden)').pop();
    if (open) closeModal(open.id);
  });
}

function init() {
  $('#userSuggestions').innerHTML = '';
  initEvents();
  boot();
}

init();
