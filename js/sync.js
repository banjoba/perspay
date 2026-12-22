import {
  getState, onMutation, applyServerState, mergeFeedings, addFeeding, removeFeeding,
} from './store.js';

export const LEGACY_SYNC_BASE = 'https://185-173-144-167.sslip.io/persik/';
export const IS_HOSTED_SERVER = location.hostname !== 'banjoba.github.io';

const API_BASE = IS_HOSTED_SERVER ? new URL('api/', location.href).href : null;
const WIDGET_SOURCE = new URL('widget/persik-widget.js', location.href).href;

const LEGACY_META_KEY = 'perspay.sync';
const OUTBOX_KEY = 'perspay.outbox.v1';
const MIGRATED_KEY = 'perspay.migrated.v9';
const PULL_THROTTLE_MS = 10000;

const listeners = new Set();
let lastPullAt = 0;
let flushing = false;
let eventSource = null;
let reconnectTimer = null;

const status = {
  online: navigator.onLine !== false,
  live: false,
  lastSyncAt: 0,
  lastError: '',
  pendingCount: 0,
};

function loadOutbox() {
  try {
    const parsed = JSON.parse(localStorage.getItem(OUTBOX_KEY));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

let outbox = loadOutbox();
status.pendingCount = outbox.length;

function saveOutbox() {
  status.pendingCount = outbox.length;
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
  } catch {
    /* ignore */
  }
  notify();
}

function notify() {
  listeners.forEach((fn) => fn({ ...status }));
}

export function getSyncStatus() {
  return { ...status };
}

export function onSyncChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

async function apiRequest(path, { method = 'GET', body = null, keepalive = false } = {}) {
  const opts = { method, cache: 'no-store', keepalive, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const response = await fetch(API_BASE + path, opts);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(String(response.status));
  return data;
}

function markSynced(remoteState) {
  status.online = true;
  status.lastSyncAt = Date.now();
  status.lastError = '';
  if (remoteState) applyServerState(remoteState, { pendingOps: outbox });
  notify();
}

function markOffline(message = 'Нет связи, изменения сохранены на телефоне') {
  status.lastError = message;
  notify();
}

/* ---------- Hosted shared server mode ---------- */

function enqueue(op) {
  if (op.type === 'settings') {
    outbox = outbox.filter((item) => item.type !== 'settings');
  } else if (op.type === 'delete') {
    const hadPendingAdd = outbox.some((item) => item.type === 'add' && item.feeding?.id === op.id);
    outbox = outbox.filter((item) => !((item.type === 'add' && item.feeding?.id === op.id) || (item.type === 'update' && item.id === op.id)));
    if (hadPendingAdd) {
      saveOutbox();
      return;
    }
  } else if (op.type === 'reset') {
    outbox = [];
  }
  outbox.push(op);
  saveOutbox();
  flushOutbox();
}

export async function flushOutbox({ keepalive = false } = {}) {
  if (!IS_HOSTED_SERVER || flushing || !outbox.length) return;
  flushing = true;
  try {
    while (outbox.length) {
      const op = outbox[0];
      let res = null;
      if (op.type === 'add') {
        res = await apiRequest('feedings', { method: 'POST', body: op.feeding, keepalive });
      } else if (op.type === 'update') {
        res = await apiRequest(`feedings/${encodeURIComponent(op.id)}`, { method: 'PUT', body: op.patch, keepalive });
      } else if (op.type === 'delete') {
        res = await apiRequest(`feedings/${encodeURIComponent(op.id)}`, { method: 'DELETE', keepalive });
      } else if (op.type === 'settings') {
        res = await apiRequest('settings', { method: 'PUT', body: op.settings, keepalive });
      } else if (op.type === 'reset') {
        res = await apiRequest('reset', { method: 'POST', body: {}, keepalive });
      } else if (op.type === 'replace') {
        res = await apiRequest('merge', {
          method: 'POST',
          body: { feedings: op.state?.feedings || [], settings: op.state?.settings, replace: false },
          keepalive,
        });
      }
      outbox.shift();
      saveOutbox();
      if (res?.state) markSynced(res.state);
    }
  } catch {
    markOffline();
  } finally {
    flushing = false;
  }
}

export async function feedPersikNow({ onRemoteEarly } = {}) {
  const at = Date.now();
  const optimistic = addFeeding(at, '', { sync: false });
  let activeId = optimistic.id;

  if (!IS_HOSTED_SERVER) {
    legacyPush().catch(() => {});
    return { undo: () => removeFeeding(activeId) };
  }

  apiRequest('feed', { method: 'POST', body: { note: '' } })
    .then((res) => {
      if (res.ok && res.feeding) {
        removeFeeding(optimistic.id, { sync: false });
        activeId = res.feeding.id;
        markSynced(res.state);
        return;
      }
      if (res.early) {
        removeFeeding(optimistic.id, { sync: false });
        markSynced(res.state);
        if (onRemoteEarly) onRemoteEarly(res);
      }
    })
    .catch(() => {
      enqueue({ type: 'add', feeding: optimistic });
    });

  return {
    undo: () => removeFeeding(activeId),
  };
}

export async function importBackup(parsed) {
  if (!IS_HOSTED_SERVER) {
    const added = mergeFeedings(parsed.feedings || []);
    legacyPush().catch(() => {});
    return { added, total: getState().feedings.length };
  }
  const res = await apiRequest('merge', {
    method: 'POST',
    body: { feedings: parsed.feedings || [], replace: false },
  });
  markSynced(res.state);
  return { added: res.added || 0, total: res.state?.feedings?.length || 0 };
}

async function rescueLocalHistoryOnce() {
  if (!IS_HOSTED_SERVER) return;
  let migrated = false;
  try {
    migrated = localStorage.getItem(MIGRATED_KEY) === '1';
  } catch {
    migrated = false;
  }
  if (migrated) return;
  const existing = getState().feedings;
  try {
    if (existing.length) {
      const res = await apiRequest('merge', { method: 'POST', body: { feedings: existing } });
      markSynced(res.state);
    }
    localStorage.setItem(MIGRATED_KEY, '1');
  } catch {
    /* retry next time */
  }
}

export async function pullNow() {
  if (!IS_HOSTED_SERVER) return legacyPull();
  await flushOutbox();
  try {
    const state = await apiRequest('state');
    lastPullAt = Date.now();
    markSynced(state);
    return { ok: true, count: state.feedings?.length || 0 };
  } catch {
    markOffline();
    return { ok: false };
  }
}

export function pullIfDue() {
  if (Date.now() - lastPullAt < PULL_THROTTLE_MS) return;
  lastPullAt = Date.now();
  pullNow().catch(() => {});
}

function connectLiveStream() {
  if (!IS_HOSTED_SERVER || typeof EventSource === 'undefined') return;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  clearTimeout(reconnectTimer);
  const es = new EventSource(`${API_BASE}events`);
  eventSource = es;

  es.addEventListener('state', (e) => {
    try {
      const data = JSON.parse(e.data);
      status.live = true;
      markSynced(data);
    } catch {
      /* ignore malformed frame */
    }
  });

  es.onopen = () => {
    status.live = true;
    status.online = true;
    status.lastError = '';
    notify();
  };

  es.onerror = () => {
    status.live = false;
    notify();
    es.close();
    if (eventSource === es) eventSource = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      if (!document.hidden) connectLiveStream();
    }, 5000);
  };
}

/* ---------- Legacy GitHub Pages bridge ---------- */

function loadLegacyToken() {
  try {
    const meta = JSON.parse(localStorage.getItem(LEGACY_META_KEY)) || {};
    if (meta.token) return meta.token;
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const token = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(LEGACY_META_KEY, JSON.stringify({ token, enabled: true }));
    return token;
  } catch {
    return '';
  }
}

async function legacyPush({ keepalive = false } = {}) {
  const token = loadLegacyToken();
  if (!token) return false;
  try {
    const res = await fetch(LEGACY_SYNC_BASE + token, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(getState()),
      keepalive,
    });
    if (!res.ok) throw new Error(String(res.status));
    const payload = await res.json().catch(() => null);
    if (payload?.state) applyServerState(payload.state);
    status.lastSyncAt = Date.now();
    status.lastError = '';
    notify();
    return true;
  } catch {
    markOffline();
    return false;
  }
}

async function legacyPull() {
  const token = loadLegacyToken();
  if (!token) return { ok: false };
  try {
    const res = await fetch(LEGACY_SYNC_BASE + token, { cache: 'no-store' });
    if (res.status === 404) return { ok: true, count: 0 };
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (Array.isArray(data?.feedings)) {
      if (data.rev) applyServerState(data);
      else mergeFeedings(data.feedings);
    }
    status.lastSyncAt = Date.now();
    status.lastError = '';
    notify();
    return { ok: true, count: data.feedings?.length || 0 };
  } catch {
    markOffline();
    return { ok: false };
  }
}

/* ---------- Scriptable 1.8 interactive widget stub ---------- */

export function widgetStub() {
  const appUrl = new URL('./', location.href).href;
  const apiUrl = IS_HOSTED_SERVER ? API_BASE : `${LEGACY_SYNC_BASE}${loadLegacyToken()}`;
  return [
    '// Персик — интерактивный виджет кормления (Scriptable 1.8+).',
    '// Нажатие на кнопку «Покормить» работает прямо на экране без открытия приложения.',
    `const API_URL = "${apiUrl}";`,
    `const APP_URL = "${appUrl}";`,
    '// Имя команды в «Быстрых командах» для открытия иконки с экрана «Домой» (пусто = открыть ссылку напрямую).',
    'const OPEN_SHORTCUT = "";',
    `const SOURCE = "${WIDGET_SOURCE}";`,
    'const fm = FileManager.local();',
    'const cachePath = fm.joinPath(fm.cacheDirectory(), "persik-widget-v6.js");',
    'const stampPath = fm.joinPath(fm.cacheDirectory(), "persik-widget-v6.ts");',
    'const isAction = Boolean(args.widgetAction && args.widgetAction.id);',
    'let code = fm.fileExists(cachePath) ? fm.readString(cachePath) : null;',
    'const ageMs = fm.fileExists(stampPath) ? Date.now() - Number(fm.readString(stampPath) || 0) : 1e12;',
    'if (!code || (!isAction && ageMs > 900000)) {',
    '  try {',
    '    const req = new Request(SOURCE);',
    '    req.timeoutInterval = 8;',
    '    const fresh = await req.loadString();',
    '    if (fresh.includes("PERSIK_WIDGET")) {',
    '      code = fresh;',
    '      fm.writeString(cachePath, fresh);',
    '      fm.writeString(stampPath, String(Date.now()));',
    '    }',
    '  } catch (e) {}',
    '}',
    'try {',
    '  if (!code) throw new Error("нужен интернет при первом запуске");',
    '  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;',
    '  await new AsyncFunction("API_URL", "APP_URL", "OPEN_SHORTCUT", code)(API_URL, APP_URL, OPEN_SHORTCUT);',
    '} catch (e) {',
    '  const w = new ListWidget();',
    '  w.addText("Персик: " + e.message);',
    '  Script.setWidget(w);',
    '  Script.complete();',
    '}',
    '',
  ].join('\n');
}

export function initSync() {
  onMutation((op) => {
    if (IS_HOSTED_SERVER) enqueue(op);
    else legacyPush().catch(() => {});
  });

  window.addEventListener('online', () => {
    status.online = true;
    notify();
    pullNow().catch(() => {});
    if (!eventSource) connectLiveStream();
  });

  window.addEventListener('offline', () => {
    status.online = false;
    status.live = false;
    notify();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (IS_HOSTED_SERVER && outbox.length) flushOutbox({ keepalive: true });
    } else {
      pullIfDue();
      if (!eventSource) connectLiveStream();
    }
  });

  window.addEventListener('pageshow', () => {
    pullIfDue();
    if (!eventSource) connectLiveStream();
  });

  if (IS_HOSTED_SERVER) {
    rescueLocalHistoryOnce()
      .then(() => pullNow())
      .then(() => connectLiveStream());
  } else {
    legacyPush().then(() => legacyPull());
  }
}
