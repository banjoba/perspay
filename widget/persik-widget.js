// PERSIK_WIDGET v6 — Interactive Scriptable 1.8+ widget for the shared Persik feeding diary.
// Shows a 3-stage threshold progress bar (сытый → можно → пора → срочно) and an in-place
// «Покормить» button powered by iOS App Intents (no app launch needed on Scriptable 1.8+).

const LEGACY_SYNC_BASE = "https://185-173-144-167.sslip.io/persik/";
const DEFAULT_APP_URL = "https://banjoba.github.io/perspay/";
const REFRESH_MINUTES = 5;

const rawToken = (typeof TOKEN !== "undefined" && TOKEN) || args.widgetParameter || "";
const appBase = (typeof APP_URL !== "undefined" && APP_URL)
  ? (APP_URL.endsWith("/") ? APP_URL : `${APP_URL}/`)
  : DEFAULT_APP_URL;
const apiBase = (typeof API_URL !== "undefined" && API_URL)
  ? API_URL
  : (rawToken ? `${LEGACY_SYNC_BASE}${rawToken}` : "");

const isModernApi = apiBase.endsWith("/api") || apiBase.endsWith("/api/");
const cleanApi = apiBase.replace(/\/+$/, "");
const STATE_URL = !cleanApi ? "" : (isModernApi ? `${cleanApi}/state` : cleanApi);
const FEED_URL = !cleanApi ? "" : `${cleanApi}/feed`;
const STICKER_BASE = `${appBase}stickerpack/persik-`;

const shortcutName = typeof OPEN_SHORTCUT === "undefined" ? "" : OPEN_SHORTCUT;
const OPEN_URL = shortcutName
  ? `shortcuts://run-shortcut?name=${encodeURIComponent(shortcutName)}`
  : appBase;

const fm = FileManager.local();
const family = config.widgetFamily || "medium";
const cacheKey = cleanApi ? cleanApi.replace(/[^a-z0-9]/gi, "").slice(-16) : "shared";
const stateCachePath = fm.joinPath(fm.cacheDirectory(), `persik-state-v6-${cacheKey}.json`);

const COLORS = {
  bg: Color.dynamic(new Color("#FBF4EA"), new Color("#221B17")),
  card: Color.dynamic(new Color("#F2E6D6"), new Color("#332923")),
  track: Color.dynamic(new Color("#EADBC8"), new Color("#3D312A")),
  text: Color.dynamic(new Color("#4A3A2F"), new Color("#F3E9DE")),
  muted: Color.dynamic(new Color("#8C7A6B"), new Color("#BEAC9C")),
  faint: Color.dynamic(new Color("#B5A596"), new Color("#857566")),
  btnEarlyBg: Color.dynamic(new Color("#EDE0CF"), new Color("#382E27")),
  btnEarlyText: Color.dynamic(new Color("#7D6B5D"), new Color("#B9A696")),
  white: new Color("#FFFFFF"),
  sage: new Color("#6FA276"),
  peach: new Color("#E58A5F"),
  amber: new Color("#D1941B"),
  coral: new Color("#D95B45"),
  plum: new Color("#8E6FAE"),
};

const PHASES = [
  { id: "fresh", label: "Сытый", short: "Сытый", tone: "sage", sticker: "fed" },
  { id: "full", label: "Сытый", short: "Сытый", tone: "sage", sticker: "full" },
  { id: "ok", label: "Можно кормить", short: "Можно", tone: "peach", sticker: "ok" },
  { id: "due", label: "Пора кормить!", short: "Пора!", tone: "amber", sticker: "due" },
  { id: "urgent", label: "Срочно!", short: "Срочно!", tone: "coral", sticker: "urgent" },
  { id: "critical", label: "Голодает!", short: "Протест!", tone: "coral", sticker: "critical" },
  { id: "shock", label: "Шок!", short: "Шок!", tone: "coral", sticker: "shocked" },
];

function phaseFor(minutes, s) {
  if (minutes < 30) return PHASES[0];
  if (minutes < s.minGapMin) return PHASES[1];
  if (minutes < s.dueGapMin) return PHASES[2];
  if (minutes < s.urgentGapMin) return PHASES[3];
  if (minutes < s.urgentGapMin + 60) return PHASES[4];
  if (minutes < s.urgentGapMin + 120) return PHASES[5];
  return PHASES[6];
}

function isQuiet(date, s) {
  if (!s.quietEnabled || s.quietStartHour === s.quietEndHour) return false;
  const h = date.getHours();
  return s.quietStartHour > s.quietEndHour
    ? h >= s.quietStartHour || h < s.quietEndHour
    : h >= s.quietStartHour && h < s.quietEndHour;
}

function clock(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function duration(minutes) {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h && m) return `${h} ч ${m} м`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

function hoursLabel(minutes) {
  const h = minutes / 60;
  return `${Number.isInteger(h) ? h : h.toFixed(1).replace(".", ",")}ч`;
}

function saveCachedState(data) {
  if (data && Array.isArray(data.feedings)) {
    fm.writeString(stateCachePath, JSON.stringify(data));
  }
}

function readCachedState() {
  if (!fm.fileExists(stateCachePath)) return null;
  try {
    return JSON.parse(fm.readString(stateCachePath));
  } catch (e) {
    return null;
  }
}

async function loadState() {
  if (!STATE_URL) return { data: null, reason: "noconfig" };
  try {
    const req = new Request(STATE_URL);
    req.timeoutInterval = 8;
    const data = await req.loadJSON();
    const status = req.response ? req.response.statusCode : 200;
    if (status === 404 || !data || !Array.isArray(data.feedings)) {
      return { data: { feedings: [], settings: {} }, offline: false };
    }
    saveCachedState(data);
    return { data, offline: false };
  } catch (e) {
    const cached = readCachedState();
    if (cached) return { data: cached, offline: true };
    return { data: null, reason: "offline" };
  }
}

async function loadSticker(id) {
  const path = fm.joinPath(fm.cacheDirectory(), `persik-sticker-${id}.png`);
  if (fm.fileExists(path)) return fm.readImage(path);
  try {
    const req = new Request(`${STICKER_BASE}${id}.png`);
    req.timeoutInterval = 8;
    const img = await req.loadImage();
    fm.writeImage(path, img);
    return img;
  } catch (e) {
    return null;
  }
}

async function feedNow() {
  if (!FEED_URL) return { ok: false, message: "Виджет не настроен" };
  const req = new Request(FEED_URL);
  req.method = "POST";
  req.headers = { "Content-Type": "application/json" };
  req.body = JSON.stringify({ note: "с виджета" });
  req.timeoutInterval = 8;
  try {
    const res = await req.loadJSON();
    if (res && res.state) saveCachedState(res.state);
    return res || { ok: false, message: "Пустой ответ сервера" };
  } catch (e) {
    return { ok: false, networkError: true, message: "Нет связи с сервером" };
  }
}

function describe(data, now, flash) {
  const s = Object.assign(
    { minGapMin: 120, dueGapMin: 180, urgentGapMin: 240, quietEnabled: true, quietStartHour: 0, quietEndHour: 7 },
    (data && data.settings) || {},
  );
  const list = (data && Array.isArray(data.feedings)) ? data.feedings : [];
  const past = list.filter((f) => f && typeof f.at === "number" && f.at <= now.getTime() + 60000);
  const todayCount = past.filter((f) => new Date(f.at).toDateString() === now.toDateString()).length;

  if (!past.length) {
    return {
      label: flash ? flash.title : "Нет записей",
      shortLabel: flash ? flash.title : "Пусто",
      tone: flash ? flash.tone : "peach",
      sticker: flash ? flash.sticker : "detective",
      detail: flash ? flash.text : "Нажми «Покормить» для старта",
      last: null,
      minutes: null,
      canFeed: true,
      allowClock: "",
      todayCount: 0,
      settings: s,
    };
  }

  const last = past.reduce((a, b) => (a.at > b.at ? a : b));
  const minutes = Math.max(0, Math.floor((now.getTime() - last.at) / 60000));
  const phase = phaseFor(minutes, s);
  const quiet = isQuiet(now, s);
  const canFeed = minutes >= s.minGapMin;
  const at = (gap) => clock(last.at + gap * 60000);
  const allowClock = at(s.minGapMin);

  let detail;
  if (minutes < s.minGapMin) detail = `Можно с ${allowClock} · ещё ${duration(s.minGapMin - minutes)}`;
  else if (minutes < s.dueGapMin) detail = `Пора к ${at(s.dueGapMin)}`;
  else if (minutes < s.urgentGapMin) detail = `Срочно к ${at(s.urgentGapMin)}`;
  else detail = `Ждёт уже ${duration(minutes)}!`;

  return {
    label: flash ? flash.title : (quiet && !canFeed ? "Спит" : phase.label),
    shortLabel: flash ? flash.title : (quiet && !canFeed ? "Спит" : phase.short),
    tone: flash ? flash.tone : (quiet && !canFeed ? "plum" : phase.tone),
    sticker: flash ? flash.sticker : (quiet && !canFeed ? "night" : phase.sticker),
    detail: flash ? flash.text : detail,
    last,
    minutes,
    canFeed,
    allowClock,
    todayCount,
    settings: s,
  };
}

function addLabel(stack, text, size, color, bold) {
  const t = stack.addText(text);
  t.font = bold ? Font.boldRoundedSystemFont(size) : Font.mediumRoundedSystemFont(size);
  t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.65;
  return t;
}

function addTimer(stack, last, size, color) {
  const t = last ? stack.addDate(new Date(last.at)) : stack.addText("—");
  if (last) t.applyTimerStyle();
  t.font = Font.boldRoundedSystemFont(size);
  t.textColor = color || COLORS.text;
  t.minimumScaleFactor = 0.65;
  t.lineLimit = 1;
  return t;
}

/* 3-zone threshold bar: [0..minGap] [minGap..dueGap] [dueGap..urgentGap] */
function addThresholdBar(parent, info, totalWidth, barHeight, showLegend) {
  const s = info.settings;
  const mins = info.minutes;
  const gap = 4;
  const usable = totalWidth - gap * 2;
  const span1 = Math.max(1, s.minGapMin);
  const span2 = Math.max(1, s.dueGapMin - s.minGapMin);
  const span3 = Math.max(1, s.urgentGapMin - s.dueGapMin);
  const totalSpan = span1 + span2 + span3;

  const w1 = Math.max(18, Math.round((usable * span1) / totalSpan));
  const w2 = Math.max(18, Math.round((usable * span2) / totalSpan));
  const w3 = Math.max(18, usable - w1 - w2);

  const barColor = COLORS[info.tone] || COLORS.peach;
  const segments = [
    { from: 0, to: s.minGapMin, width: w1 },
    { from: s.minGapMin, to: s.dueGapMin, width: w2 },
    { from: s.dueGapMin, to: s.urgentGapMin, width: w3 },
  ];

  const row = parent.addStack();
  row.layoutHorizontally();
  row.spacing = gap;

  const radius = Math.floor(barHeight / 2);
  for (const seg of segments) {
    const track = row.addStack();
    track.layoutHorizontally();
    track.spacing = 0;
    track.size = new Size(seg.width, barHeight);
    track.cornerRadius = radius;
    track.backgroundColor = COLORS.track;

    const frac = mins == null
      ? 0
      : Math.max(0, Math.min(1, (mins - seg.from) / Math.max(1, seg.to - seg.from)));

    if (frac > 0) {
      const fillW = frac >= 0.98 ? seg.width : Math.max(barHeight, Math.round(seg.width * frac));
      const fill = track.addStack();
      fill.size = new Size(Math.min(seg.width, fillW), barHeight);
      fill.cornerRadius = radius;
      fill.backgroundColor = barColor;
      if (fillW < seg.width) track.addSpacer();
    }
  }

  if (showLegend) {
    parent.addSpacer(3);
    const leg = parent.addStack();
    leg.layoutHorizontally();
    const c1 = mins != null && mins >= s.minGapMin ? COLORS.peach : COLORS.faint;
    const c2 = mins != null && mins >= s.dueGapMin ? COLORS.amber : COLORS.faint;
    const c3 = mins != null && mins >= s.urgentGapMin ? COLORS.coral : COLORS.faint;
    addLabel(leg, `${hoursLabel(s.minGapMin)} можно`, 9.5, c1, mins != null && mins >= s.minGapMin);
    leg.addSpacer();
    addLabel(leg, `${hoursLabel(s.dueGapMin)} пора`, 9.5, c2, mins != null && mins >= s.dueGapMin);
    leg.addSpacer();
    addLabel(leg, `${hoursLabel(s.urgentGapMin)} срочно`, 9.5, c3, mins != null && mins >= s.urgentGapMin);
  }
}

function attachAction(stack, title, actionId, fallbackWidget) {
  if (typeof stack.setAction === "function") {
    stack.setAction(title, { id: actionId });
    return true;
  }
  if (fallbackWidget && typeof fallbackWidget.addButton === "function") {
    fallbackWidget.addButton(title, { id: actionId });
    return true;
  }
  return false;
}

async function buildSmall(info, offline) {
  const w = new ListWidget();
  w.backgroundColor = COLORS.bg;
  w.setPadding(12, 12, 11, 12);

  const toneColor = COLORS[info.tone] || COLORS.peach;
  const sticker = await loadSticker(info.sticker);

  const top = w.addStack();
  top.layoutHorizontally();
  top.centerAlignContent();
  if (sticker) {
    const img = top.addImage(sticker);
    img.imageSize = new Size(44, 44);
    top.addSpacer(7);
  }
  const head = top.addStack();
  head.layoutVertically();
  addLabel(head, info.shortLabel.toUpperCase(), 13, toneColor, true);
  addTimer(head, info.last, 20, COLORS.text);

  w.addSpacer(6);
  addThresholdBar(w, info, 128, 8, false);
  w.addSpacer(4);
  addLabel(w, offline ? "офлайн · кэш" : info.detail, 10, COLORS.muted, false);

  w.addSpacer();

  const btnText = info.canFeed ? "🐾 Покормить" : `🐾 С ${info.allowClock}`;
  const btn = w.addStack();
  btn.layoutHorizontally();
  btn.centerAlignContent();
  btn.cornerRadius = 10;
  btn.setPadding(6, 8, 6, 8);
  btn.backgroundColor = info.canFeed ? (info.tone === "coral" ? COLORS.coral : COLORS.peach) : COLORS.btnEarlyBg;
  btn.addSpacer();
  addLabel(btn, btnText, 12, info.canFeed ? COLORS.white : COLORS.btnEarlyText, true);
  btn.addSpacer();
  attachAction(btn, "Покормить Персика", "feed", null);

  return w;
}

async function buildMediumOrLarge(info, offline) {
  const w = new ListWidget();
  w.backgroundColor = COLORS.bg;
  w.setPadding(13, 14, 12, 14);

  const toneColor = COLORS[info.tone] || COLORS.peach;
  const sticker = await loadSticker(info.sticker);

  const main = w.addStack();
  main.layoutHorizontally();
  main.centerAlignContent();

  // Left column: Persik sticker + today counter (tapping opens diary)
  const left = main.addStack();
  left.layoutVertically();
  left.centerAlignContent();
  left.url = OPEN_URL;
  if (sticker) {
    const img = left.addImage(sticker);
    img.imageSize = new Size(82, 82);
  }
  left.addSpacer(3);
  addLabel(left, offline ? "офлайн" : `Сегодня: ${info.todayCount}`, 10, COLORS.muted, true);

  main.addSpacer(12);

  // Right column: status + timer, subtitle, 3-zone bar, interactive button
  const right = main.addStack();
  right.layoutVertically();

  const header = right.addStack();
  header.layoutHorizontally();
  header.centerAlignContent();
  header.url = OPEN_URL;
  addLabel(header, info.label.toUpperCase(), 15, toneColor, true);
  header.addSpacer(6);
  const timer = addTimer(header, info.last, 18, COLORS.text);
  timer.rightAlignText();

  right.addSpacer(2);
  const sub = info.last ? `Ел в ${clock(info.last.at)} · ${info.detail}` : info.detail;
  addLabel(right, sub, 11, COLORS.muted, false);

  right.addSpacer(7);
  addThresholdBar(right, info, 198, 9, true);

  right.addSpacer();

  const actions = right.addStack();
  actions.layoutHorizontally();
  actions.centerAlignContent();

  const btnText = info.canFeed ? "🐾 Покормить Персика" : `🐾 Сытый · можно с ${info.allowClock}`;
  const btn = actions.addStack();
  btn.layoutHorizontally();
  btn.centerAlignContent();
  btn.cornerRadius = 10;
  btn.setPadding(7, 12, 7, 12);
  btn.backgroundColor = info.canFeed ? (info.tone === "coral" ? COLORS.coral : COLORS.peach) : COLORS.btnEarlyBg;
  btn.addSpacer();
  addLabel(btn, btnText, 12.5, info.canFeed ? COLORS.white : COLORS.btnEarlyText, true);
  btn.addSpacer();
  attachAction(btn, "Покормить Персика", "feed", null);

  if (typeof btn.setAction === "function") {
    actions.addSpacer(6);
    const ref = actions.addStack();
    ref.layoutHorizontally();
    ref.centerAlignContent();
    ref.cornerRadius = 10;
    ref.setPadding(7, 10, 7, 10);
    ref.backgroundColor = COLORS.card;
    addLabel(ref, "↻", 13, COLORS.text, true);
    ref.setAction("Обновить", { id: "refresh" });
  }

  return w;
}

function buildAccessory(info) {
  const w = new ListWidget();
  if (family === "accessoryCircular") {
    w.addAccessoryWidgetBackground = true;
    const st = w.addStack();
    st.layoutVertically();
    st.centerAlignContent();
    addLabel(st, "🐾", 14, COLORS.text, true);
    addLabel(st, info.shortLabel, 10, COLORS.text, true);
    return w;
  }
  const st = w.addStack();
  st.layoutVertically();
  addLabel(st, `Персик · ${info.shortLabel}`, 13, COLORS.text, true);
  const frac = info.minutes == null ? 0 : Math.min(1, info.minutes / Math.max(1, info.settings.urgentGapMin));
  const filled = Math.round(frac * 6);
  const bar = "▰".repeat(filled) + "▱".repeat(6 - filled);
  addLabel(st, `${bar} ${info.last ? duration(info.minutes) : "пусто"}`, 11, COLORS.text, false);
  addLabel(st, info.detail, 10, COLORS.text, false);
  return w;
}

function buildMessage(title, text) {
  const w = new ListWidget();
  w.backgroundColor = COLORS.bg;
  w.setPadding(14, 14, 14, 14);
  addLabel(w, "Персик", 12, COLORS.muted, true);
  addLabel(w, title, 15, COLORS.text, true);
  w.addSpacer(4);
  const t = w.addText(text);
  t.font = Font.mediumRoundedSystemFont(12);
  t.textColor = COLORS.muted;
  return w;
}

async function runInApp() {
  if (!FEED_URL) {
    const alert = new Alert();
    alert.title = "Виджет не настроен";
    alert.message = "Скопируй свежий скрипт из приложения: вкладка «Персик» → «Интерактивный виджет на экран».";
    alert.addAction("ОК");
    await alert.presentAlert();
    return;
  }
  const result = await feedNow();
  const done = new Alert();
  done.title = result.ok ? "Ням!" : "Рано";
  done.message = result.message || "";
  done.addAction("Готово");
  done.addAction("Открыть дневник");
  if ((await done.presentAlert()) === 1) Safari.open(OPEN_URL);
}

async function main() {
  if (config.runsInApp) {
    await runInApp();
    Script.complete();
    return;
  }

  let flash = null;
  let preloaded = null;
  const actionId = args.widgetAction && args.widgetAction.id ? args.widgetAction.id : null;

  if (actionId === "feed") {
    const res = await feedNow();
    if (res && res.state) preloaded = { data: res.state, offline: false };
    if (res && res.ok) {
      flash = { title: "Ням!", tone: "sage", sticker: "eating", text: res.message || "Покормлен!" };
    } else if (res && res.early) {
      flash = { title: "Рано!", tone: "peach", sticker: "sly", text: res.message || "Ещё рано кормить" };
    } else {
      flash = { title: "Ошибка", tone: "coral", sticker: "detective", text: (res && res.message) || "Нет связи" };
    }
  }

  let widget;
  if (!STATE_URL) {
    widget = buildMessage("Нет адреса", "Скопируй скрипт из приложения: Персик → Интерактивный виджет");
  } else {
    const { data, offline, reason } = preloaded || (await loadState());
    if (!data && reason === "offline") {
      widget = buildMessage("Нет связи", "Проверь интернет — виджет обновится сам");
    } else {
      const info = describe(data || { feedings: [], settings: {} }, new Date(), flash);
      if (family.startsWith("accessory")) {
        widget = buildAccessory(info);
      } else if (family === "small") {
        widget = await buildSmall(info, offline);
      } else {
        widget = await buildMediumOrLarge(info, offline);
      }
    }
  }

  const nextRefreshMs = flash && flash.title !== "Ням!" ? 25000 : REFRESH_MINUTES * 60000;
  widget.refreshAfterDate = new Date(Date.now() + nextRefreshMs);
  Script.setWidget(widget);
  Script.complete();
}

await main();
