/* ============================================================
   NOC Desk – Data Centre Alert Ticketing
   Front-end demo app: state is persisted in localStorage.
   ============================================================ */

'use strict';

/* ---------- Domain constants ---------- */

const MINUTE = 60 * 1000;

const SLA = {
  P1: { response: 15, resolve: 4 * 60 },
  P2: { response: 30, resolve: 8 * 60 },
  P3: { response: 2 * 60, resolve: 24 * 60 },
  P4: { response: 8 * 60, resolve: 72 * 60 },
};

const STATUSES = ['New', 'Acknowledged', 'In Progress', 'Resolved', 'Closed'];
const STATUS_RANK = { New: 0, Acknowledged: 1, 'In Progress': 2, Resolved: 3, Closed: 4 };

const SITES = [
  'Primary Data Centre',
  'CRDB Tanzania',
  'Temeke TCO A',
  'Temeke TCO B',
  'Salasala C',
  'Tigo - Salasala',
  'Tigo - Salasala PH2',
  'Centenary Masaka 01',
];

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

const CATEGORY_TEAM = {
  Power: 'Facilities & Power',
  Cooling: 'Facilities & Power',
  Environmental: 'Data Centre Operations',
  Network: 'Network Engineering',
  Server: 'Server & Storage',
  Storage: 'Server & Storage',
  Security: 'NOC Team',
  Other: 'NOC Team',
};

const STORE_KEY = 'nocdesk.v1';

/* ---------- Small utilities ---------- */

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

const nowIso = () => new Date().toISOString();

function getTicket(id) {
  return state.tickets.find((t) => t.id === id) || null;
}

function fmtDateTime(iso) {
  return new Date(iso).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  });
}

function timeAgo(iso) {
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

function fmtPolicy(mins) {
  return mins >= 60 ? `${Math.round(mins / 60)}h` : `${mins}m`;
}

function toLocalInput(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * MINUTE);
  return local.toISOString().slice(0, 16);
}

function splitSite(site) {
  const [code, city] = site.split(' · ');
  return { code: code || site, city: city || '' };
}

function allSites() {
  const known = state && Array.isArray(state.tickets) ? state.tickets.map((t) => t.site) : [];
  return [...new Set([...SITES, ...known])].filter(Boolean).sort();
}

function currentTech() {
  const user = state.users.find((u) => u.id === state.currentUserId);
  return user ? user.name : 'NOC Desk';
}

function act(ts, actor, type, text, message) {
  const entry = { ts, actor, type, text };
  if (message) entry.message = message;
  return entry;
}

/* ---------- SLA ---------- */

function slaInfo(ticket) {
  const policy = SLA[ticket.severity] || SLA.P3;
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
      overdue: !met,
      met,
      due,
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
    overdue: diff < 0,
    met: false,
    due,
    total,
    elapsed,
    pct: Math.min(100, Math.max(0, (elapsed / total) * 100)),
  };
}

/* ---------- State ---------- */

let state = loadState();
let selectedId = null;
let notifyTicketId = null;

const filters = { search: '', status: '', severity: '', site: '', assignee: '' };

function saveState() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('Could not persist NOC Desk state', err);
  }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 1 && Array.isArray(parsed.tickets)) {
        return ensureStateDefaults(parsed);
      }
    }
  } catch (err) {
    console.warn('Could not read stored NOC Desk state', err);
  }
  const initial = ensureStateDefaults(emptyState());
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(initial));
  } catch (err) {
    console.warn('Could not persist initial state', err);
  }
  return initial;
}

function emptyState() {
  return { version: 1, seq: 0, tickets: [], settings: {}, users: [], currentUserId: null };
}

function ensureStateDefaults(s) {
  s.tickets = (s.tickets || []).map((t) => ({ aivaRef: '', aivaTicketId: null, ...t }));
  s.users = Array.isArray(s.users) ? s.users : [];
  s.currentUserId = s.currentUserId || null;
  return s;
}

/* ---------- Lookup helpers ---------- */

const SEV_CLASS = { P1: 'sev-p1', P2: 'sev-p2', P3: 'sev-p3', P4: 'sev-p4' };
const STATUS_CLASS = {
  New: 'st-new',
  Acknowledged: 'st-ack',
  'In Progress': 'st-prog',
  Resolved: 'st-res',
  Closed: 'st-closed',
};

const sevClass = (s) => SEV_CLASS[s] || 'sev-p3';
const statusClass = (s) => STATUS_CLASS[s] || 'st-new';

/* ---------- Rendering ---------- */

function renderAll() {
  renderUserOptions();
  renderStats();
  renderTable();
  renderDetail();
}

function renderStats() {
  const open = state.tickets.filter((t) => !['Resolved', 'Closed'].includes(t.status));
  const unacknowledged = open.filter((t) => t.status === 'New').length;
  const p12 = open.filter((t) => t.severity === 'P1' || t.severity === 'P2').length;
  const breached = open.filter((t) => slaInfo(t).overdue).length;

  const weekAgo = Date.now() - 7 * 24 * 60 * MINUTE;
  const resolved7 = state.tickets.filter((t) => t.resolvedAt && new Date(t.resolvedAt).getTime() >= weekAgo);
  const mttr = resolved7.length
    ? resolved7.reduce((sum, t) => sum + (new Date(t.resolvedAt) - new Date(t.createdAt)), 0) / resolved7.length
    : null;

  const cards = [
    {
      label: 'Open tickets',
      icon: '▣',
      value: open.length,
      hint: `${unacknowledged} awaiting acknowledgement`,
      tone: '',
    },
    {
      label: 'Active P1 / P2',
      icon: '⚠',
      value: p12,
      hint: p12 ? 'High-severity in queue' : 'No high-severity alerts',
      tone: p12 ? 'warn' : 'ok',
    },
    {
      label: 'SLA breached',
      icon: '◷',
      value: breached,
      hint: breached ? 'Response or resolve overdue' : 'All SLAs on track',
      tone: breached ? 'danger' : 'ok',
    },
    {
      label: 'Resolved · 7 days',
      icon: '✓',
      value: resolved7.length,
      hint: mttr ? `Avg MTTR ${fmtDur(mttr)}` : 'No resolutions yet',
      tone: 'ok',
    },
  ];

  $('#stats').innerHTML = cards.map((c) => `
    <article class="stat ${c.tone}">
      <div class="stat-top"><span>${esc(c.label)}</span><span class="stat-icon" aria-hidden="true">${c.icon}</span></div>
      <div class="stat-value">${c.value}</div>
      <div class="stat-hint">${esc(c.hint)}</div>
    </article>
  `).join('');
}

function visibleTickets() {
  const query = filters.search.trim().toLowerCase();

  return state.tickets
    .filter((t) => {
      if (filters.status && t.status !== filters.status) return false;
      if (filters.severity && t.severity !== filters.severity) return false;
      if (filters.site && t.site !== filters.site) return false;

      if (filters.assignee === '__none') {
        if (t.assignee) return false;
      } else if (filters.assignee && t.assignee !== filters.assignee) {
        return false;
      }

      if (query) {
        const haystack = [
          t.id, t.title, t.system, t.site, t.location, t.assignee, t.reportedBy,
          t.description, t.team, t.category, t.impact,
        ].join(' ').toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function renderTable() {
  const rows = visibleTickets();
  const breached = rows.filter((t) => slaInfo(t).overdue).length;

  $('#queueCount').textContent = `${rows.length} ticket${rows.length === 1 ? '' : 's'}${breached ? ` · ${breached} breached` : ''}`;

  $('#ticketRows').innerHTML = rows.map((t) => {
    const sla = slaInfo(t);
    const { code, city } = splitSite(t.site);
    return `
      <tr data-id="${esc(t.id)}" class="${t.id === selectedId ? 'selected' : ''}">
        <td>
          <span class="tid">${esc(t.id)}</span>
          <span class="tsub" title="${esc(fmtDateTime(t.createdAt))}">${esc(timeAgo(t.createdAt))}</span>
        </td>
        <td><span class="sev ${sevClass(t.severity)}">${esc(t.severity)}</span></td>
        <td>
          <div class="t-title" title="${esc(t.title)}">${esc(t.title)}</div>
          <div class="t-system">${esc(t.system)} · ${esc(t.category)}</div>
        </td>
        <td class="dc-cell">
          <strong>${esc(code)}</strong>${esc(city)}
          ${t.location ? `<br>${esc(t.location)}` : ''}
        </td>
        <td><span class="status ${statusClass(t.status)}">${esc(t.status)}</span></td>
        <td class="assignee ${t.assignee ? '' : 'unassigned'}">${t.assignee ? esc(t.assignee) : 'Unassigned'}</td>
        <td><span class="sla ${sla.cls}">${esc(sla.text)}<small>${esc(sla.label)}</small></span></td>
      </tr>
    `;
  }).join('');

  const isEmpty = rows.length === 0;
  $('#emptyState').classList.toggle('hidden', !isEmpty);
  $('.table-scroll').classList.toggle('hidden', isEmpty);
  if (isEmpty) {
    $('#emptyState p').textContent = state.tickets.length
      ? 'No tickets match the current filters.'
      : 'No tickets yet. Create one or sync alarms from AIVA.';
    $('#btnClearEmpty').classList.toggle('hidden', state.tickets.length === 0);
  }
}

function renderDetail() {
  const panel = $('#detailPanel');
  const t = getTicket(selectedId);

  if (!t) {
    panel.classList.add('hidden');
    panel.innerHTML = '';
    return;
  }

  panel.classList.remove('hidden');

  const sla = slaInfo(t);
  const policy = SLA[t.severity] || SLA.P3;
  const pct = sla.pct ?? (sla.total ? Math.min(100, (sla.elapsed / sla.total) * 100) : 0);
  const barClass = sla.overdue ? 'late' : pct > 75 ? 'warn' : '';

  const statusOptions = STATUSES.map((s) => `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('');
  const assigneeOptions = [
    '<option value="">Unassigned</option>',
    ...state.users.map((user) => `<option ${user.name === t.assignee ? 'selected' : ''}>${esc(user.name)}</option>`),
  ].join('');

  const ageMs = (t.resolvedAt ? new Date(t.resolvedAt) : new Date()) - new Date(t.createdAt);

  const timeline = [...t.activity].reverse().map((a) => `
    <li class="${esc(a.type)}">
      <span class="tl-actor">${esc(a.actor)}</span>
      <span class="tl-time" title="${esc(fmtDateTime(a.ts))}">${esc(timeAgo(a.ts))}</span>
      <span class="tl-text">${esc(a.text)}</span>
      ${a.message ? `<span class="tl-msg">${esc(a.message)}</span>` : ''}
    </li>
  `).join('');

  panel.innerHTML = `
    <div class="detail-head">
      <div class="detail-idbox">
        <span class="sev ${sevClass(t.severity)}">${esc(t.severity)}</span>
        <span class="tid">${esc(t.id)}</span>
        <span class="status ${statusClass(t.status)}">${esc(t.status)}</span>
      </div>
      <button class="icon-btn" data-action="close-detail" aria-label="Close details" type="button">×</button>
    </div>

    <h2>${esc(t.title)}</h2>
    <div class="detail-site">${esc(t.site)}${t.location ? ` · ${esc(t.location)}` : ''}</div>

    <div class="detail-actions">
      <select data-field="status" aria-label="Change status">${statusOptions}</select>
      <select data-field="assignee" aria-label="Change assignee">${assigneeOptions}</select>
      <button class="btn primary" data-action="notify" type="button">Notify team</button>
    </div>

    <div class="sla-card">
      <div class="sla-card-row">
        <span>${esc(sla.label)}</span>
        <strong class="${sla.cls}">${esc(sla.text)}</strong>
      </div>
      ${sla.due ? `
        <div class="sla-bar"><span class="${barClass}" style="width:${pct.toFixed(0)}%"></span></div>
        <div class="sla-card-row">
          <span>Target · ${esc(t.severity)} response ${fmtPolicy(policy.response)} / resolve ${fmtPolicy(policy.resolve)}</span>
          <span>Due ${esc(fmtDateTime(new Date(sla.due).toISOString()))}</span>
        </div>` : ''}
    </div>

    <dl class="meta-grid">
      <div><dt>System</dt><dd>${esc(t.system)}</dd></div>
      <div><dt>Category</dt><dd>${esc(t.category)}</dd></div>
      <div><dt>Source</dt><dd>${esc(t.source)}</dd></div>
      <div><dt>Team</dt><dd>${esc(t.team)}</dd></div>
      <div><dt>Reported by</dt><dd>${esc(t.reportedBy)}</dd></div>
      <div><dt>Assignee</dt><dd>${t.assignee ? esc(t.assignee) : 'Unassigned'}</dd></div>
      <div><dt>Detected</dt><dd>${esc(fmtDateTime(t.detectedAt || t.createdAt))}</dd></div>
      <div><dt>${t.resolvedAt ? 'Time to resolve' : 'Ticket age'}</dt><dd>${esc(fmtDur(ageMs))}</dd></div>
      ${t.impact ? `<div style="grid-column:1/-1"><dt>Impacted services</dt><dd>${esc(t.impact)}</dd></div>` : ''}
    </dl>

    <div class="desc-block">${esc(t.description)}</div>

    <h3>Add note</h3>
    <div class="note-box">
      <textarea id="noteText" placeholder="Progress update, checks performed, vendor reference…"></textarea>
      <button class="btn small" data-action="add-note" type="button">Add note</button>
    </div>

    <h3>Activity</h3>
    <ul class="timeline">${timeline || '<li>No activity yet.</li>'}</ul>
  `;
}

/* ---------- Ticket mutations ---------- */

function selectTicket(id) {
  selectedId = id;
  renderTable();
  renderDetail();
}

function changeStatus(ticket, status) {
  if (ticket.status === status) return;
  const previous = ticket.status;
  ticket.status = status;
  ticket.updatedAt = nowIso();

  if (status === 'Acknowledged' && !ticket.acknowledgedAt) ticket.acknowledgedAt = nowIso();
  if (status === 'Resolved' || status === 'Closed') {
    if (!ticket.resolvedAt) ticket.resolvedAt = nowIso();
  } else {
    ticket.resolvedAt = null;
  }

  ticket.activity.push(act(nowIso(), currentTech(), 'status', `Status changed ${previous} → ${status}`));
  saveState();
  renderAll();
  toast(`${ticket.id} → ${status}`);
}

function changeAssignee(ticket, name) {
  const previous = ticket.assignee;
  if (previous === (name || null)) return;
  ticket.assignee = name || null;
  ticket.updatedAt = nowIso();
  ticket.activity.push(act(
    nowIso(),
    currentTech(),
    'status',
    name ? `Assigned to ${name}` : 'Unassigned'
  ));
  saveState();
  renderAll();
  toast(name ? `${ticket.id} assigned to ${name}` : `${ticket.id} unassigned`);
}

function addNote(ticket, text) {
  ticket.activity.push(act(nowIso(), currentTech(), 'note', text));
  ticket.updatedAt = nowIso();
  saveState();
  renderAll();
  toast('Note added');
}

/* ---------- New ticket ---------- */

function initFormOptions() {
  $('#fTeam').innerHTML = Object.keys(TEAMS).map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');

  $('#systemSuggestions').innerHTML = SYSTEMS.map((s) => `<option value="${esc(s)}"></option>`).join('');
}

function resetNewForm() {
  $('#formNew').reset();
  $('#fDetectedAt').value = toLocalInput(new Date());
  const onShift = state.users.find((u) => u.id === state.currentUserId);
  $('#fReportedBy').value = onShift ? onShift.name : '';
  $('#fAssignee').value = '';
  $('#fTeam').value = 'NOC Team';
  $$('#formNew .invalid').forEach((el) => el.classList.remove('invalid'));
}

function markInvalid(selector) {
  const el = $(selector);
  if (el) el.classList.add('invalid');
}

function submitNewTicket(event) {
  event.preventDefault();

  const title = $('#fTitle').value.trim();
  const system = $('#fSystem').value.trim();
  const site = $('#fSite').value;
  const description = $('#fDescription').value.trim();

  if (!title || !system || !site || !description) {
    if (!title) markInvalid('#fTitle');
    if (!system) markInvalid('#fSystem');
    if (!site) markInvalid('#fSite');
    if (!description) markInvalid('#fDescription');
    toast('Fill in the required fields (title, system, site, details)');
    return;
  }

  const detectedValue = $('#fDetectedAt').value;
  const detected = detectedValue ? new Date(detectedValue) : new Date();
  const createdAt = detected.toISOString();
  const reportedBy = $('#fReportedBy').value.trim() || currentTech();

  state.seq += 1;
  const id = `NOC-${new Date().getFullYear()}-${String(state.seq).padStart(4, '0')}`;
  const severity = document.querySelector('input[name="severity"]:checked')?.value || 'P1';
  const notify = $('#fNotify').checked;

  const ticket = {
    id,
    title,
    system,
    category: $('#fCategory').value,
    site,
    location: $('#fLocation').value.trim(),
    severity,
    source: $('#fSource').value,
    description,
    impact: $('#fImpact').value.trim(),
    reportedBy,
    team: $('#fTeam').value,
    assignee: $('#fAssignee').value || null,
    status: 'New',
    createdAt,
    detectedAt: createdAt,
    updatedAt: nowIso(),
    acknowledgedAt: null,
    resolvedAt: null,
    activity: [act(nowIso(), reportedBy, 'create', `Ticket created from ${$('#fSource').value.toLowerCase()}`)],
    notifications: [],
  };

  state.tickets.push(ticket);
  saveState();

  resetNewForm();
  closeModal('modalNew');
  renderAll();

  selectTicket(id);
  if (notify) {
    openNotify(id);
  } else {
    toast(`Ticket ${id} created`);
  }
}

/* ---------- Notify team ---------- */

function buildNotifyMessage(t) {
  const site = t.site.replace(' · ', ' – ');
  return [
    `[${t.severity}] ${t.title}`,
    '',
    `Ticket:      ${t.id}`,
    `Site:        ${site}${t.location ? ` · ${t.location}` : ''}`,
    `System:      ${t.system} (${t.category})`,
    `Detected:    ${fmtDateTime(t.detectedAt || t.createdAt)}`,
    `Reported by: ${t.reportedBy}`,
    `Impact:      ${t.impact || 'Under assessment'}`,
    '',
    'Details:',
    t.description,
    '',
    'Please acknowledge in NOC Desk and take ownership.',
  ].join('\n');
}

function openNotify(id) {
  const t = getTicket(id);
  if (!t) return;

  notifyTicketId = id;
  $('#nMessage').value = buildNotifyMessage(t);
  $('#notifySummary').innerHTML = `
    <div class="ns-title">${esc(t.id)} · <span class="sev ${sevClass(t.severity)}">${esc(t.severity)}</span> ${esc(t.title)}</div>
    <div>${esc(t.site)}${t.location ? ` · ${esc(t.location)}` : ''}</div>
    <div>Team: <strong>${esc(t.team)}</strong> · ${esc(TEAMS[t.team]?.desc || '')}</div>
  `;
  openModal('modalNotify');
}

function sendNotify() {
  const t = getTicket(notifyTicketId);
  if (!t) return;

  const channels = $$('.nChannel:checked').map((c) => c.value);
  if (!channels.length) return toast('Select at least one channel');

  const message = $('#nMessage').value.trim();
  if (!message) return toast('The notification message is empty');

  t.notifications.push({ ts: nowIso(), channels, team: t.team, message });
  t.activity.push(act(nowIso(), currentTech(), 'notify', `Notified ${t.team} via ${channels.join(', ')}`, message));
  t.updatedAt = nowIso();
  saveState();

  closeModal('modalNotify');
  renderAll();
  toast(`Notification queued to ${t.team} via ${channels.join(', ')}`);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    area.remove();
    return ok;
  }
}

/* ---------- Modals & toast ---------- */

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
  if (!$('.modal-backdrop:not(.hidden)')) document.body.classList.remove('modal-open');
}

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3400);
}

/* ---------- Import / export ---------- */

function exportData() {
  const snapshot = JSON.parse(JSON.stringify(state));
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `noc-desk-export-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast('Tickets exported');
}

function importData(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      if (!data || !Array.isArray(data.tickets)) throw new Error('Not a NOC Desk export file');
      state = ensureStateDefaults({
        version: 1,
        tickets: data.tickets,
        seq: Number(data.seq) || data.tickets.length,
        settings: data.settings || {},
      });
      selectedId = null;
      saveState();
      renderAll();
      toast('Tickets imported');
    } catch (err) {
      toast(`Import failed: ${err.message}`);
    }
  };
  reader.readAsText(file);
}

/* ---------- Team members ---------- */

function renderUserOptions() {
  const onShift = state.users.find((u) => u.id === state.currentUserId);
  const shiftEl = $('#onShiftName');
  if (shiftEl) shiftEl.textContent = onShift ? onShift.name : 'No one on shift';

  const filter = $('#filterAssignee');
  if (filter) {
    const value = filter.value;
    filter.innerHTML = '<option value="">All assignees</option>' +
      state.users.map((u) => `<option value="${esc(u.name)}">${esc(u.name)}</option>`).join('') +
      '<option value="__none">Unassigned</option>';
    filter.value = value;
  }

  const assignee = $('#fAssignee');
  if (assignee) {
    const value = assignee.value;
    assignee.innerHTML = '<option value="">Unassigned</option>' +
      state.users.map((u) => `<option value="${esc(u.name)}">${esc(u.name)}</option>`).join('');
    assignee.value = value;
  }

  const suggestions = $('#userSuggestions');
  if (suggestions) {
    suggestions.innerHTML = state.users.map((u) => `<option value="${esc(u.name)}"></option>`).join('');
  }
}

function openUsers() {
  renderUsersModal();
  openModal('modalUsers');
}

function renderUsersModal() {
  const list = $('#userList');
  if (!list) return;

  list.innerHTML = state.users.length
    ? state.users.map((u) => `
        <li class="user-item">
          <div class="user-avatar" aria-hidden="true">${esc(u.name.slice(0, 1).toUpperCase())}</div>
          <div class="user-main">
            <div class="user-name">${esc(u.name)}${u.id === state.currentUserId ? ' <span class="shift-badge">On shift</span>' : ''}</div>
            <div class="user-role">${esc(u.role || 'Team member')}</div>
          </div>
          ${u.id === state.currentUserId ? '' : `<button class="btn small" data-shift-user="${esc(u.id)}" type="button">Set on shift</button>`}
          <button class="icon-btn" data-remove-user="${esc(u.id)}" type="button" aria-label="Remove ${esc(u.name)}">×</button>
        </li>
      `).join('')
    : '<li class="user-empty">No team members yet. Add the first one below.</li>';
}

function addUser() {
  const name = $('#newUserName').value.trim();
  const role = $('#newUserRole').value.trim();
  if (!name) return toast('Enter a name');

  if (state.users.some((u) => u.name.toLowerCase() === name.toLowerCase())) {
    return toast('That team member already exists');
  }

  const id = `usr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  state.users.push({ id, name, role });
  if (!state.currentUserId) state.currentUserId = id;

  $('#newUserName').value = '';
  $('#newUserRole').value = '';
  saveState();
  renderAll();
  renderUsersModal();
  toast(`${name} added to the team`);
}

function removeUser(id) {
  const user = state.users.find((u) => u.id === id);
  if (!user) return;

  state.users = state.users.filter((u) => u.id !== id);
  if (state.currentUserId === id) state.currentUserId = state.users[0]?.id || null;
  state.tickets.forEach((t) => { if (t.assignee === user.name) t.assignee = null; });

  saveState();
  renderAll();
  renderUsersModal();
  toast(`${user.name} removed${state.users.length ? '' : ' – no team members left'}`);
}

function setOnShift(id) {
  if (!state.users.some((u) => u.id === id)) return;
  state.currentUserId = id;
  saveState();
  renderAll();
  renderUsersModal();
  toast(`On shift: ${currentTech()}`);
}

/* ---------- Wiring ---------- */

function initFilters() {
  populateSiteSelects();
}

function populateSiteSelects() {
  const sites = allSites();
  const filterValue = $('#filterSite').value;
  const formValue = $('#fSite').value;

  $('#filterSite').innerHTML = '<option value="">All data centres</option>' +
    sites.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  $('#filterSite').value = filterValue;

  $('#fSite').innerHTML = '<option value="">Select data centre…</option>' +
    sites.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  $('#fSite').value = formValue;
}

function clearFilters() {
  filters.search = '';
  filters.status = '';
  filters.severity = '';
  filters.site = '';
  filters.assignee = '';
  $('#searchInput').value = '';
  $('#filterStatus').value = '';
  $('#filterSeverity').value = '';
  $('#filterSite').value = '';
  $('#filterAssignee').value = '';
  renderTable();
}

function initEvents() {
  // Filters
  $('#searchInput').addEventListener('input', (e) => {
    filters.search = e.target.value;
    renderTable();
  });
  $('#filterStatus').addEventListener('change', (e) => { filters.status = e.target.value; renderTable(); });
  $('#filterSeverity').addEventListener('change', (e) => { filters.severity = e.target.value; renderTable(); });
  $('#filterSite').addEventListener('change', (e) => { filters.site = e.target.value; renderTable(); });
  $('#filterAssignee').addEventListener('change', (e) => { filters.assignee = e.target.value; renderTable(); });
  $('#btnClearFilters').addEventListener('click', clearFilters);
  $('#btnClearEmpty').addEventListener('click', clearFilters);

  // Table selection
  $('#ticketRows').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-id]');
    if (row) selectTicket(row.dataset.id);
  });

  // Detail panel actions
  $('#detailPanel').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const ticket = getTicket(selectedId);
    if (!ticket) return;

    if (btn.dataset.action === 'close-detail') {
      selectedId = null;
      renderTable();
      renderDetail();
    } else if (btn.dataset.action === 'notify') {
      openNotify(ticket.id);
    } else if (btn.dataset.action === 'add-note') {
      const text = $('#noteText').value.trim();
      if (!text) return toast('Write a note first');
      addNote(ticket, text);
    }
  });

  $('#detailPanel').addEventListener('change', (e) => {
    const select = e.target.closest('[data-field]');
    if (!select) return;
    const ticket = getTicket(selectedId);
    if (!ticket) return;
    if (select.dataset.field === 'status') changeStatus(ticket, select.value);
    if (select.dataset.field === 'assignee') changeAssignee(ticket, select.value);
  });

  // New ticket
  $('#btnNewTicket').addEventListener('click', () => {
    resetNewForm();
    openModal('modalNew');
  });
  $('#formNew').addEventListener('submit', submitNewTicket);

  $('#fCategory').addEventListener('change', (e) => {
    const team = CATEGORY_TEAM[e.target.value] || 'NOC Team';
    $('#fTeam').value = team;
  });

  $('#formNew').addEventListener('input', (e) => {
    if (e.target.classList.contains('invalid')) e.target.classList.remove('invalid');
  });

  // Notify modal
  $('#btnSendNotify').addEventListener('click', sendNotify);
  $('#btnCopyNotify').addEventListener('click', async () => {
    const ok = await copyText($('#nMessage').value);
    toast(ok ? 'Message copied to clipboard' : 'Could not copy – select the text manually');
  });
  $('#btnEmailNotify').addEventListener('click', () => {
    const t = getTicket(notifyTicketId);
    if (!t) return;
    const address = TEAMS[t.team]?.email || '';
    const subject = `[${t.severity}] ${t.id} · ${t.title}`;
    const body = $('#nMessage').value;
    window.location.href = `mailto:${address}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  });

  // Import / export
  $('#btnExport').addEventListener('click', exportData);
  $('#btnImport').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) importData(file);
    e.target.value = '';
  });

  // Team members
  $('#btnUsers').addEventListener('click', openUsers);
  $('#btnAddUser').addEventListener('click', addUser);
  $('#newUserName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addUser(); }
  });
  $('#userList').addEventListener('click', (e) => {
    const shift = e.target.closest('[data-shift-user]');
    if (shift) return setOnShift(shift.dataset.shiftUser);
    const remove = e.target.closest('[data-remove-user]');
    if (remove) removeUser(remove.dataset.removeUser);
  });

  // Modal close buttons & backdrops
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-close]');
    if (btn) closeModal(btn.dataset.close);
  });
  $$('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) closeModal(backdrop.id);
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const open = $$('.modal-backdrop:not(.hidden)').pop();
    if (open) closeModal(open.id);
  });
}

function init() {
  initFilters();
  initFormOptions();
  initEvents();
  resetNewForm();
  renderAll();
}

init();
