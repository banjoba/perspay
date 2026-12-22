const STORAGE_KEY = 'perspay.v1';

export const DEFAULT_SETTINGS = {
  minGapMin: 120,
  dueGapMin: 180,
  urgentGapMin: 240,
  quietEnabled: true,
  quietStartHour: 0,
  quietEndHour: 7,
};

const listeners = new Set();
const mutationListeners = new Set();
let state = load();

function emptyState() {
  return { feedings: [], settings: { ...DEFAULT_SETTINGS } };
}

function normalize(raw) {
  const feedings = Array.isArray(raw?.feedings)
    ? raw.feedings.filter((f) => f && Number.isFinite(f.at)).map((f) => ({ id: f.id || makeId(), at: f.at, note: f.note || '' }))
    : [];
  return {
    feedings: feedings.sort((a, b) => a.at - b.at),
    settings: { ...DEFAULT_SETTINGS, ...(raw?.settings || {}) },
  };
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? normalize(JSON.parse(raw)) : emptyState();
  } catch {
    return emptyState();
  }
}

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* private mode or quota: keep working in memory */
  }
  listeners.forEach((fn) => fn(state));
}

function emitMutation(op) {
  mutationListeners.forEach((fn) => fn(op));
}

export function makeId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function getState() {
  return state;
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function onMutation(fn) {
  mutationListeners.add(fn);
  return () => mutationListeners.delete(fn);
}

export function addFeeding(at = Date.now(), note = '', { id = makeId(), sync = true } = {}) {
  const feeding = { id, at, note };
  state.feedings = [...state.feedings.filter((f) => f.id !== id), feeding].sort((a, b) => a.at - b.at);
  persist();
  if (sync) emitMutation({ type: 'add', feeding });
  return feeding;
}

export function updateFeeding(id, patch, { sync = true } = {}) {
  let updated = null;
  state.feedings = state.feedings
    .map((f) => {
      if (f.id !== id) return f;
      updated = { ...f, ...patch };
      return updated;
    })
    .sort((a, b) => a.at - b.at);
  persist();
  if (sync && updated) emitMutation({ type: 'update', id, patch: { at: updated.at, note: updated.note } });
}

export function removeFeeding(id, { sync = true } = {}) {
  const existed = state.feedings.some((f) => f.id === id);
  state.feedings = state.feedings.filter((f) => f.id !== id);
  persist();
  if (sync && existed) emitMutation({ type: 'delete', id });
}

export function updateSettings(patch, { sync = true } = {}) {
  state.settings = { ...state.settings, ...patch };
  persist();
  if (sync) emitMutation({ type: 'settings', settings: { ...state.settings } });
}

export function applyServerState(remote, { pendingOps = [] } = {}) {
  if (!remote || !Array.isArray(remote.feedings)) return;
  let next = normalize(remote);
  for (const op of pendingOps) {
    if (op.type === 'add' && op.feeding) {
      next.feedings = [...next.feedings.filter((f) => f.id !== op.feeding.id), op.feeding];
    } else if (op.type === 'update' && op.id && op.patch) {
      next.feedings = next.feedings.map((f) => (f.id === op.id ? { ...f, ...op.patch } : f));
    } else if (op.type === 'delete' && op.id) {
      next.feedings = next.feedings.filter((f) => f.id !== op.id);
    } else if (op.type === 'settings' && op.settings) {
      next.settings = { ...next.settings, ...op.settings };
    }
  }
  next.feedings.sort((a, b) => a.at - b.at);
  const prevSnap = JSON.stringify(state);
  const nextSnap = JSON.stringify(next);
  if (prevSnap === nextSnap) return;
  state = next;
  persist();
}

export function mergeFeedings(incoming) {
  const knownIds = new Set(state.feedings.map((f) => f.id));
  const knownMinutes = new Set(state.feedings.map((f) => Math.round(f.at / 60000)));
  let added = 0;
  for (const f of incoming) {
    if (!f || !Number.isFinite(f.at)) continue;
    const minute = Math.round(f.at / 60000);
    if (knownIds.has(f.id) || knownMinutes.has(minute)) continue;
    state.feedings.push({ id: f.id || makeId(), at: f.at, note: f.note || '' });
    knownMinutes.add(minute);
    added += 1;
  }
  if (added) {
    state.feedings.sort((a, b) => a.at - b.at);
    persist();
  }
  return added;
}

export function replaceState(raw, { sync = true } = {}) {
  state = normalize(raw);
  persist();
  if (sync) emitMutation({ type: 'replace', state });
}

export function resetState({ sync = true } = {}) {
  state = emptyState();
  persist();
  if (sync) emitMutation({ type: 'reset' });
}

export function exportJson() {
  return JSON.stringify({ app: 'perspay', version: 1, exportedAt: new Date().toISOString(), ...state }, null, 2);
}
