// PERSIK_WIDGET v7 — Animated interactive Scriptable 1.8+ widget for the Persik diary.
// Uses native SwiftUI ProgressView ring + bar (smooth WidgetKit sweep transitions),
// native addButton (iOS spring press feedback), live ticking timer, gradient mood shift,
// and Retina confetti/sparkle reactions around Persik on tap.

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
const stateCachePath = fm.joinPath(fm.cacheDirectory(), `persik-state-v7-${cacheKey}.json`);

const COLORS = {
  bgTop: Color.dynamic(new Color("#FFF9F1"), new Color("#28201B")),
  bgBot: Color.dynamic(new Color("#F6EBDC"), new Color("#1F1814")),
  celebrateTop: Color.dynamic(new Color("#F3FBF2"), new Color("#1F2F23")),
  celebrateBot: Color.dynamic(new Color("#FBF2E4"), new Color("#25201B")),
  earlyTop: Color.dynamic(new Color("#FFF3E8"), new Color("#33231C")),
  earlyBot: Color.dynamic(new Color("#F8E9D8"), new Color("#221B17")),
  urgentTop: Color.dynamic(new Color("#FFF0EC"), new Color("#35201D")),
  urgentBot: Color.dynamic(new Color("#F9E6DC"), new Color("#231A17")),
  card: Color.dynamic(new Color("#F2E6D6"), new Color("#332923")),
  track: Color.dynamic(new Color("#E7D7C3"), new Color("#3E322B")),
  text: Color.dynamic(new Color("#4A3A2F"), new Color("#F3E9DE")),
  muted: Color.dynamic(new Color("#8C7A6B"), new Color("#BEAC9C")),
  faint: Color.dynamic(new Color("#B5A596"), new Color("#857566")),
  white: new Color("#FFFFFF"),
  sage: new Color("#66A36F"),
  peach: new Color("#E58A5F"),
  amber: new Color("#D4951A"),
  coral: new Color("#DC5A44"),
  plum: new Color("#8E6FAE"),
};

const CONFETTI_PALETTE = [
  new Color("#F29C74"),
  new Color("#66A36F"),
  new Color("#F0B84B"),
  new Color("#EC7E95"),
  new Color("#9E7EC8"),
  new Color("#E56B55"),
];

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
      progressPct: 0,
      canFeed: true,
      allowClock: "",
      todayCount: 0,
      settings: s,
      flashKind: flash ? flash.kind : null,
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

  const rawPct = Math.round((minutes / Math.max(1, s.urgentGapMin)) * 100);
  const progressPct = Math.max(0, Math.min(100, rawPct));

  return {
    label: flash ? flash.title : (quiet && !canFeed ? "Спит" : phase.label),
    shortLabel: flash ? flash.title : (quiet && !canFeed ? "Спит" : phase.short),
    tone: flash ? flash.tone : (quiet && !canFeed ? "plum" : phase.tone),
    sticker: flash ? flash.sticker : (quiet && !canFeed ? "night" : phase.sticker),
    detail: flash ? flash.text : detail,
    last,
    minutes,
    progressPct,
    canFeed,
    allowClock,
    todayCount,
    settings: s,
    flashKind: flash ? flash.kind : null,
  };
}

function drawSparkle(dc, cx, cy, r, color) {
  const p = new Path();
  p.move(new Point(cx, cy - r));
  p.addQuadCurve(new Point(cx + r, cy), new Point(cx, cy));
  p.addQuadCurve(new Point(cx, cy + r), new Point(cx, cy));
  p.addQuadCurve(new Point(cx - r, cy), new Point(cx, cy));
  p.addQuadCurve(new Point(cx, cy - r), new Point(cx, cy));
  p.closeSubpath();
  dc.setFillColor(color);
  dc.addPath(p);
  dc.fillPath();
}

function composeStickerScene(stickerImg, flashKind, canvasPt) {
  if (!stickerImg || typeof DrawContext === "undefined") return stickerImg;
  if (!flashKind) return stickerImg;

  const dc = new DrawContext();
  dc.size = new Size(canvasPt, canvasPt);
  dc.opaque = false;
  dc.respectScreenScale = true;

  const s = canvasPt;
  if (flashKind === "eating") {
    // Soft celebratory aura + crisp 4-point sparkles & confetti dots around happy Persik
    dc.setFillColor(new Color("#9DC3A2", 0.22));
    dc.fillEllipse(new Rect(s * 0.1, s * 0.12, s * 0.8, s * 0.78));

    const pad = s * 0.09;
    dc.drawImageInRect(stickerImg, new Rect(pad, pad, s - pad * 2, s - pad * 2), -4);

    const sparks = [
      [0.14, 0.18, 0.085, 0],
      [0.86, 0.16, 0.095, 2],
      [0.90, 0.56, 0.075, 1],
      [0.11, 0.64, 0.070, 3],
      [0.78, 0.84, 0.075, 4],
      [0.24, 0.86, 0.065, 5],
    ];
    for (const [nx, ny, nr, ci] of sparks) {
      drawSparkle(dc, s * nx, s * ny, s * nr, CONFETTI_PALETTE[ci % CONFETTI_PALETTE.length]);
    }
    const dots = [
      [0.28, 0.10, 0.045, 2],
      [0.72, 0.09, 0.040, 3],
      [0.93, 0.36, 0.042, 0],
      [0.07, 0.40, 0.042, 4],
    ];
    for (const [nx, ny, nd, ci] of dots) {
      dc.setFillColor(CONFETTI_PALETTE[ci % CONFETTI_PALETTE.length]);
      dc.fillEllipse(new Rect(s * nx, s * ny, s * nd, s * nd));
    }
  } else if (flashKind === "sly") {
    // Playful tilted "Хитрец!" aura with amber sparks
    dc.setFillColor(new Color("#F2A07C", 0.22));
    dc.fillEllipse(new Rect(s * 0.1, s * 0.12, s * 0.8, s * 0.78));

    const pad = s * 0.09;
    dc.drawImageInRect(stickerImg, new Rect(pad, pad, s - pad * 2, s - pad * 2), 5);

    drawSparkle(dc, s * 0.86, s * 0.18, s * 0.085, COLORS.amber);
    drawSparkle(dc, s * 0.14, s * 0.22, s * 0.070, COLORS.peach);
  }

  return dc.getImage();
}

function applyMoodGradient(w, info) {
  if (typeof LinearGradient === "undefined") {
    w.backgroundColor = COLORS.bgTop;
    return;
  }
  const grad = new LinearGradient();
  grad.locations = [0, 1];
  grad.startPoint = new Point(0, 0);
  grad.endPoint = new Point(1, 1);
  if (info.flashKind === "eating") {
    grad.colors = [COLORS.celebrateTop, COLORS.celebrateBot];
  } else if (info.flashKind === "sly") {
    grad.colors = [COLORS.earlyTop, COLORS.earlyBot];
  } else if (info.tone === "coral") {
    grad.colors = [COLORS.urgentTop, COLORS.urgentBot];
  } else {
    grad.colors = [COLORS.bgTop, COLORS.bgBot];
  }
  w.backgroundGradient = grad;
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

/* Native SwiftUI circular ProgressView wrapping Persik's sticker (smooth arc sweep on update) */
function addAnimatedStickerRing(parent, heroImg, info, outerPt, imgPt, thickness) {
  const toneColor = COLORS[info.tone] || COLORS.peach;
  if (typeof parent.addProgress === "function") {
    const ringPct = info.flashKind === "eating" ? 100 : info.progressPct;
    const ringColor = info.flashKind === "eating" ? COLORS.sage : toneColor;
    const ring = parent.addProgress(ringPct, {
      style: "circular",
      progressColor: ringColor,
      trackColor: COLORS.track,
      thickness,
    });
    ring.size = new Size(outerPt, outerPt);
    ring.centerAlignContent();
    if (heroImg) {
      const img = ring.addImage(heroImg);
      img.imageSize = new Size(imgPt, imgPt);
    }
    return ring;
  }
  const box = parent.addStack();
  box.size = new Size(outerPt, outerPt);
  box.centerAlignContent();
  if (heroImg) {
    const img = box.addImage(heroImg);
    img.imageSize = new Size(outerPt, outerPt);
  }
  return box;
}

/* Native SwiftUI linear ProgressView + threshold legend (smooth bar sweep on update) */
function addAnimatedThresholdBar(parent, info, totalWidth, barHeight, showLegend) {
  const s = info.settings;
  const mins = info.minutes;
  const barColor = COLORS[info.tone] || COLORS.peach;

  if (typeof parent.addProgress === "function") {
    const bar = parent.addProgress(info.progressPct, {
      style: "linear",
      progressColor: barColor,
      trackColor: COLORS.track,
      thickness: barHeight,
    });
    bar.size = new Size(totalWidth, barHeight);
  } else {
    const track = parent.addStack();
    track.layoutHorizontally();
    track.spacing = 0;
    track.size = new Size(totalWidth, barHeight);
    track.cornerRadius = Math.floor(barHeight / 2);
    track.backgroundColor = COLORS.track;
    if (info.progressPct > 0) {
      const fillW = Math.max(barHeight, Math.round((totalWidth * info.progressPct) / 100));
      const fill = track.addStack();
      fill.size = new Size(Math.min(totalWidth, fillW), barHeight);
      fill.cornerRadius = Math.floor(barHeight / 2);
      fill.backgroundColor = barColor;
      if (fillW < totalWidth) track.addSpacer();
    }
  }

  if (showLegend) {
    parent.addSpacer(3);
    const leg = parent.addStack();
    leg.layoutHorizontally();
    const okReached = mins != null && mins >= s.minGapMin;
    const dueReached = mins != null && mins >= s.dueGapMin;
    const urgReached = mins != null && mins >= s.urgentGapMin;
    addLabel(leg, `${okReached ? "●" : "○"} ${hoursLabel(s.minGapMin)} можно`, 9.5, okReached ? COLORS.peach : COLORS.faint, okReached);
    leg.addSpacer();
    addLabel(leg, `${dueReached ? "●" : "○"} ${hoursLabel(s.dueGapMin)} пора`, 9.5, dueReached ? COLORS.amber : COLORS.faint, dueReached);
    leg.addSpacer();
    addLabel(leg, `${urgReached ? "●" : "○"} ${hoursLabel(s.urgentGapMin)}!`, 9.5, urgReached ? COLORS.coral : COLORS.faint, urgReached);
  }
}

/* Native iOS WidgetKit interactive button (real spring press & highlight animation) */
function addInteractiveFeedControls(parent, info, compact) {
  let btnTitle;
  if (info.flashKind === "eating") {
    btnTitle = compact ? "✨ Сытый!" : "✨ Ням! Записано";
  } else if (info.flashKind === "sly") {
    btnTitle = compact ? `🙈 С ${info.allowClock}` : `🙈 Рано · с ${info.allowClock}`;
  } else if (info.canFeed) {
    btnTitle = compact ? "🐾 Покормить" : "🐾 Покормить Персика";
  } else {
    btnTitle = compact ? `🐾 С ${info.allowClock}` : `🐾 Можно с ${info.allowClock}`;
  }

  const row = parent.addStack();
  row.layoutHorizontally();
  row.centerAlignContent();

  if (typeof row.addButton === "function") {
    row.addButton(btnTitle, { id: "feed" });
    if (!compact && typeof row.addRefreshButton === "function") {
      row.addSpacer(6);
      row.addRefreshButton("↻");
    }
    return;
  }

  const pill = row.addStack();
  pill.layoutHorizontally();
  pill.centerAlignContent();
  pill.cornerRadius = 10;
  pill.setPadding(6, 12, 6, 12);
  pill.backgroundColor = info.canFeed ? COLORS.peach : COLORS.card;
  addLabel(pill, btnTitle, 12, info.canFeed ? COLORS.white : COLORS.muted, true);
  if (typeof pill.setAction === "function") {
    pill.setAction("Покормить Персика", { id: "feed" });
  }
}

async function buildSmall(info, offline) {
  const w = new ListWidget();
  applyMoodGradient(w, info);
  w.setPadding(12, 12, 11, 12);

  const toneColor = COLORS[info.tone] || COLORS.peach;
  const rawSticker = await loadSticker(info.sticker);
  const heroImg = composeStickerScene(rawSticker, info.flashKind, 120);

  const top = w.addStack();
  top.layoutHorizontally();
  top.centerAlignContent();
  addAnimatedStickerRing(top, heroImg, info, 52, 40, 4.5);
  top.addSpacer(8);

  const head = top.addStack();
  head.layoutVertically();
  addLabel(head, info.shortLabel.toUpperCase(), 13, toneColor, true);
  addTimer(head, info.last, 19, COLORS.text);

  w.addSpacer(6);
  addAnimatedThresholdBar(w, info, 128, 7, false);
  w.addSpacer(3);
  addLabel(w, offline ? "офлайн · кэш" : info.detail, 10, COLORS.muted, Boolean(info.flashKind));

  w.addSpacer();
  addInteractiveFeedControls(w, info, true);
  return w;
}

async function buildMediumOrLarge(info, offline) {
  const w = new ListWidget();
  applyMoodGradient(w, info);
  w.setPadding(12, 14, 12, 14);

  const toneColor = COLORS[info.tone] || COLORS.peach;
  const rawSticker = await loadSticker(info.sticker);
  const heroImg = composeStickerScene(rawSticker, info.flashKind, 180);

  const main = w.addStack();
  main.layoutHorizontally();
  main.centerAlignContent();

  // Left column: animated circular ring around Persik + today count (tap opens diary)
  const left = main.addStack();
  left.layoutVertically();
  left.centerAlignContent();
  left.url = OPEN_URL;
  addAnimatedStickerRing(left, heroImg, info, 88, 68, 6);
  left.addSpacer(4);
  addLabel(left, offline ? "офлайн" : `Сегодня: ${info.todayCount}`, 10, COLORS.muted, true);

  main.addSpacer(12);

  // Right column: status + live timer, subtitle, animated bar + scale, native interactive button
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
  const sub = info.flashKind
    ? info.detail
    : (info.last ? `Ел в ${clock(info.last.at)} · ${info.detail}` : info.detail);
  addLabel(right, sub, 11, info.flashKind ? COLORS.text : COLORS.muted, Boolean(info.flashKind));

  right.addSpacer(7);
  addAnimatedThresholdBar(right, info, 196, 8, true);

  right.addSpacer();
  addInteractiveFeedControls(right, info, false);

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
  const filled = Math.round((info.progressPct / 100) * 6);
  const bar = "▰".repeat(filled) + "▱".repeat(6 - filled);
  addLabel(st, `${bar} ${info.last ? duration(info.minutes) : "пусто"}`, 11, COLORS.text, false);
  addLabel(st, info.detail, 10, COLORS.text, false);
  return w;
}

function buildMessage(title, text) {
  const w = new ListWidget();
  w.backgroundColor = COLORS.bgTop;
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
      flash = { kind: "eating", title: "🎉 Ням!", tone: "sage", sticker: "eating", text: res.message || "Миска полная!" };
    } else if (res && res.early) {
      flash = { kind: "sly", title: "Хитрец!", tone: "peach", sticker: "sly", text: res.message || "Ещё рано кормить" };
    } else {
      flash = { kind: "error", title: "Ошибка", tone: "coral", sticker: "detective", text: (res && res.message) || "Нет связи" };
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

  const nextRefreshMs = flash ? 20000 : REFRESH_MINUTES * 60000;
  widget.refreshAfterDate = new Date(Date.now() + nextRefreshMs);
  Script.setWidget(widget);
  Script.complete();
}

await main();
