/**
 * app.js — Alchemy Lab LED Calibration Web App Controller.
 *
 * Manages palette state, localStorage persistence, bidirectional HostLink
 * WebSerial synchronization, white-point/gamma auto-seeding, Lights-Out
 * edge comparison, and lossless `palette.h` export/import.
 */

import {
  MAX_COLORS,
  DEFAULT_WHITE_POINT,
  DEFAULT_GAMMA,
  DEFAULT_BRIGHTNESS,
  STARTER_PALETTE,
  clamp,
  clampByte,
  rgbToHex,
  rgbToCppLiteral,
  hexToRgb,
  rgbToHsv,
  hsvToRgb,
  predictLedFromTarget,
  contrastInk,
  toCppConstName,
  toCppIdentifier,
} from './color.js';

import {
  HostLinkClient,
  CAL_STATE_SIZE,
  encodeCalState,
  decodeCalState,
} from './hostlink.js';

import {
  generatePaletteHeader,
  parseImportedPalette,
} from './palette_io.js';

const STORAGE_KEY = 'alchemy_led_cal_v1';
const POLL_INTERVAL_MS = 45;

const PREVIEW_DESCRIPTIONS = [
  'All 6 rings and button LEDs glow solid with the active calibrated color (zero stray color contamination).',
  'Left rings (K1/K3/K5) show channel levels + pot-catch pips; Right rings show 100% solid (K2), dim-test (K4), and a 100%→8% brightness ramp (K6).',
  'Displays a bank of 6 palette colors simultaneously across the 6 rings (selected swatch fills all 16 LEDs).',
];

/* ── State ─────────────────────────────────────────────────────────────── */

function cloneStarter() {
  return STARTER_PALETTE.map((c) => ({
    name: c.name,
    target: { ...c.target },
    led: { ...c.led },
  }));
}

function loadState() {
  const defaults = {
    namespace: 'palette',
    theme: 'studio',      // 'studio' | 'hermetic'
    dock: 'left',
    swatchSize: 320,
    showHud: true,
    colorMode: 'rgb',     // 'rgb' | 'hsv'
    previewMode: 0,       // 0 | 1 | 2
    brightness: DEFAULT_BRIGHTNESS,
    dimTest: 1.0,
    whitePoint: { ...DEFAULT_WHITE_POINT },
    gamma: DEFAULT_GAMMA,
    autoSeed: true,
    activeIdx: 0,
    colors: cloneStarter(),
    hwRev: 0,
  };

  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const saved = JSON.parse(raw);
    if (!Array.isArray(saved.colors) || saved.colors.length === 0) return defaults;
    const colors = saved.colors.slice(0, MAX_COLORS).map((c, i) => ({
      name: String(c.name || `Color ${i + 1}`),
      target: {
        r: clampByte(c.target?.r ?? 255),
        g: clampByte(c.target?.g ?? 255),
        b: clampByte(c.target?.b ?? 255),
      },
      led: {
        r: clampByte(c.led?.r ?? 255),
        g: clampByte(c.led?.g ?? 255),
        b: clampByte(c.led?.b ?? 255),
      },
    }));

    return {
      ...defaults,
      namespace: toCppIdentifier(saved.namespace || 'palette'),
      theme: saved.theme === 'hermetic' ? 'hermetic' : 'studio',
      dock: ['left', 'right', 'top', 'bottom'].includes(saved.dock) ? saved.dock : 'left',
      swatchSize: clamp(saved.swatchSize ?? 320, 180, 620),
      showHud: saved.showHud !== false,
      colorMode: saved.colorMode === 'hsv' ? 'hsv' : 'rgb',
      previewMode: clamp(Math.round(saved.previewMode ?? 0), 0, 2),
      brightness: clamp(saved.brightness ?? DEFAULT_BRIGHTNESS, 0.05, 1.0),
      dimTest: clamp(saved.dimTest ?? 1.0, 0.05, 1.0),
      whitePoint: {
        r: clampByte(saved.whitePoint?.r ?? 255),
        g: clampByte(saved.whitePoint?.g ?? 255),
        b: clampByte(saved.whitePoint?.b ?? 255),
      },
      gamma: clamp(saved.gamma ?? DEFAULT_GAMMA, 1.0, 3.2),
      autoSeed: saved.autoSeed !== false,
      activeIdx: clamp(Math.round(saved.activeIdx ?? 0), 0, colors.length - 1),
      colors,
      hwRev: 0,
    };
  } catch {
    return defaults;
  }
}

const state = loadState();
let lastHue = 0; // preserved when a color becomes achromatic in HSV mode

function saveState() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      namespace: state.namespace,
      theme: state.theme,
      dock: state.dock,
      swatchSize: state.swatchSize,
      showHud: state.showHud,
      colorMode: state.colorMode,
      previewMode: state.previewMode,
      brightness: state.brightness,
      dimTest: state.dimTest,
      whitePoint: state.whitePoint,
      gamma: state.gamma,
      autoSeed: state.autoSeed,
      activeIdx: state.activeIdx,
      colors: state.colors,
    }));
  } catch { /* ignore storage quota errors */ }
}

function activeSwatch() {
  state.activeIdx = clamp(state.activeIdx, 0, state.colors.length - 1);
  return state.colors[state.activeIdx];
}

/* ── DOM References ────────────────────────────────────────────────────── */

const $ = (id) => document.getElementById(id);

const els = {
  swatchStage: $('swatchStage'),
  swatchDimBand: $('swatchDimBand'),
  swatchHud: $('swatchHud'),
  hudIndex: $('hudIndex'),
  hudName: $('hudName'),
  hudTargetHex: $('hudTargetHex'),
  hudLedHex: $('hudLedHex'),
  hudBrightness: $('hudBrightness'),
  brandDot: $('brandDot'),

  focusPrevBtn: $('focusPrevBtn'),
  focusNextBtn: $('focusNextBtn'),
  focusExitBtn: $('focusExitBtn'),
  focusName: $('focusName'),
  focusLedCpp: $('focusLedCpp'),

  connPill: $('connPill'),
  connLabel: $('connLabel'),
  connectBtn: $('connectBtn'),
  themeBtn: $('themeBtn'),
  serialNotice: $('serialNotice'),
  lightsOutBtn: $('lightsOutBtn'),
  whitePointBtn: $('whitePointBtn'),
  importBtn: $('importBtn'),
  exportBtn: $('exportBtn'),

  swatchSizeSlider: $('swatchSizeSlider'),
  swatchSizeVal: $('swatchSizeVal'),
  showHudCheck: $('showHudCheck'),

  targetColorPicker: $('targetColorPicker'),
  targetWellPreview: $('targetWellPreview'),
  swatchNameInput: $('swatchNameInput'),
  cppIdPreview: $('cppIdPreview'),
  targetHexInput: $('targetHexInput'),
  targetRgbReadout: $('targetRgbReadout'),

  ledWellPreview: $('ledWellPreview'),
  ledHexInput: $('ledHexInput'),
  ledCppLiteral: $('ledCppLiteral'),
  copyCppBtn: $('copyCppBtn'),
  seedActiveBtn: $('seedActiveBtn'),
  matchRawBtn: $('matchRawBtn'),

  modeRgbBtn: $('modeRgbBtn'),
  modeHsvBtn: $('modeHsvBtn'),
  chLabels: [$('chLabel0'), $('chLabel1'), $('chLabel2')],
  chSliders: [$('chSlider0'), $('chSlider1'), $('chSlider2')],
  chNums: [$('chNum0'), $('chNum1'), $('chNum2')],
  deltaReadout: $('deltaReadout'),
  wpInlineReadout: $('wpInlineReadout'),

  brightnessSlider: $('brightnessSlider'),
  brightnessVal: $('brightnessVal'),
  dimTestSlider: $('dimTestSlider'),
  dimTestVal: $('dimTestVal'),
  previewModeDesc: $('previewModeDesc'),

  paletteCountBadge: $('paletteCountBadge'),
  paletteGrid: $('paletteGrid'),
  pullModuleBtn: $('pullModuleBtn'),
  moveLeftBtn: $('moveLeftBtn'),
  moveRightBtn: $('moveRightBtn'),
  dupSwatchBtn: $('dupSwatchBtn'),
  delSwatchBtn: $('delSwatchBtn'),
  addSwatchBtn: $('addSwatchBtn'),
  rebootDfuBtn: $('rebootDfuBtn'),
  resetStarterBtn: $('resetStarterBtn'),

  whitePointDialog: $('whitePointDialog'),
  wpCaptureActiveBtn: $('wpCaptureActiveBtn'),
  wpResetBtn: $('wpResetBtn'),
  wpR: $('wpR'),
  wpG: $('wpG'),
  wpB: $('wpB'),
  wpGamma: $('wpGamma'),
  wpRVal: $('wpRVal'),
  wpGVal: $('wpGVal'),
  wpBVal: $('wpBVal'),
  wpGammaVal: $('wpGammaVal'),
  autoSeedCheck: $('autoSeedCheck'),
  reseedAllBtn: $('reseedAllBtn'),

  exportDialog: $('exportDialog'),
  namespaceInput: $('namespaceInput'),
  exportCodePreview: $('exportCodePreview'),
  exportToast: $('exportToast'),
  copyHeaderBtn: $('copyHeaderBtn'),
  downloadHeaderBtn: $('downloadHeaderBtn'),

  importDialog: $('importDialog'),
  importFileInput: $('importFileInput'),
  importTextarea: $('importTextarea'),
  importStatus: $('importStatus'),
  confirmImportBtn: $('confirmImportBtn'),

  appToast: $('appToast'),
};

/* ── Toast Helper ──────────────────────────────────────────────────────── */

let toastTimer = null;
function showToast(msg) {
  els.appToast.textContent = msg;
  els.appToast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.appToast.hidden = true;
  }, 2400);
}

/* ── Range Slider CSS Custom Property Sync (Modern Web Guidance) ──────── */

function syncSliderVars(slider) {
  slider.style.setProperty('--attr-min', slider.min || 0);
  slider.style.setProperty('--attr-max', slider.max || 100);
  slider.style.setProperty('--control-value', slider.value);
}

/* ── HostLink Live Sync Loop ───────────────────────────────────────────── */

const hostlink = new HostLinkClient();
let pollTimer = null;
let syncBusy = false;
let pushQueued = false;
let lastKnownHwRev = -1;

function setConnectionStatus(status, label) {
  els.connPill.dataset.state = status;
  els.connLabel.textContent = label;
  const isConn = status === 'connected' || status === 'syncing';
  els.connectBtn.textContent = isConn ? 'Disconnect' : 'Connect Module';
  els.pullModuleBtn.hidden = !isConn;
  els.rebootDfuBtn.hidden = !isConn;
}

function schedulePushToModule() {
  if (!hostlink.connected) return;
  pushQueued = true;
  if (!syncBusy) {
    void runSyncCycle();
  }
}

async function runSyncCycle() {
  if (!hostlink.connected || syncBusy) return;
  syncBusy = true;

  try {
    if (pushQueued) {
      pushQueued = false;
      const payload = encodeCalState(state);
      await hostlink.setLive(payload);
    } else {
      const liveBytes = await hostlink.getLive();
      if (liveBytes.length >= CAL_STATE_SIZE) {
        const dev = decodeCalState(liveBytes);
        if (lastKnownHwRev === -1) {
          lastKnownHwRev = dev.hwRev;
        } else if (dev.hwRev !== lastKnownHwRev && !pushQueued) {
          // Physical hardware changed! Adopt hardware changes cleanly.
          lastKnownHwRev = dev.hwRev;
          state.hwRev = dev.hwRev;
          state.activeIdx = clamp(dev.activeIdx, 0, state.colors.length - 1);
          state.colorMode = dev.colorMode;
          state.previewMode = dev.previewMode;
          state.brightness = Number(dev.brightness.toFixed(2));
          state.dimTest = Number(dev.dimTest.toFixed(2));
          for (let i = 0; i < state.colors.length; i++) {
            state.colors[i].led = { ...dev.rgb[i] };
          }
          saveState();
          renderAll();
        }
      }
    }
  } catch (err) {
    if (!hostlink.connected) {
      setConnectionStatus('offline', 'Offline (Demo)');
    } else {
      console.warn('HostLink sync warning:', err);
    }
  } finally {
    syncBusy = false;
    if (pushQueued && hostlink.connected) {
      void runSyncCycle();
    }
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (hostlink.connected && !syncBusy) {
      void runSyncCycle();
    }
  }, POLL_INTERVAL_MS);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

hostlink.onDisconnect(() => {
  stopPolling();
  lastKnownHwRev = -1;
  pushQueued = false;
  setConnectionStatus('offline', 'Offline (Demo)');
  showToast('Module disconnected');
});

async function toggleConnection() {
  if (hostlink.connected) {
    await hostlink.disconnect();
    return;
  }

  try {
    setConnectionStatus('syncing', 'Connecting…');
    const info = await hostlink.connect();
    if (info.moduleId !== 'led_calibration') {
      await hostlink.disconnect();
      setConnectionStatus('error', `Wrong firmware (${info.moduleId})`);
      showToast(`Connected module is "${info.moduleName}", not LED Calibration`);
      return;
    }

    // Read current hwRev once before pushing browser palette
    const liveBytes = await hostlink.getLive();
    const dev = decodeCalState(liveBytes);
    lastKnownHwRev = dev.hwRev;
    state.hwRev = dev.hwRev;

    // Push browser palette immediately so hardware mirrors the screen
    await hostlink.setLive(encodeCalState(state));

    setConnectionStatus('connected', `Alchemy Lab ${info.board} · v${info.fwVersion}`);
    showToast('Connected via HostLink — palette synced to module');
    startPolling();
  } catch (err) {
    if (err?.name === 'NotFoundError') {
      // User cancelled port picker
      setConnectionStatus('offline', 'Offline (Demo)');
      return;
    }
    setConnectionStatus('error', 'Connection failed');
    showToast(err?.message || 'Could not connect via WebSerial');
  }
}

async function pullFromModule() {
  if (!hostlink.connected) return;
  try {
    const liveBytes = await hostlink.getLive();
    const dev = decodeCalState(liveBytes);
    lastKnownHwRev = dev.hwRev;
    state.hwRev = dev.hwRev;
    state.colorMode = dev.colorMode;
    state.previewMode = dev.previewMode;
    state.brightness = Number(dev.brightness.toFixed(2));
    state.dimTest = Number(dev.dimTest.toFixed(2));

    while (state.colors.length < dev.count) {
      const idx = state.colors.length;
      const c = dev.rgb[idx] || { r: 128, g: 128, b: 128 };
      state.colors.push({ name: `Color ${idx + 1}`, target: { ...c }, led: { ...c } });
    }
    for (let i = 0; i < state.colors.length; i++) {
      state.colors[i].led = { ...dev.rgb[i] };
    }
    state.activeIdx = clamp(dev.activeIdx, 0, state.colors.length - 1);
    saveState();
    renderAll();
    showToast('Pulled live LED colors from module');
  } catch (err) {
    showToast(`Pull failed: ${err.message}`);
  }
}

/* ── Rendering ─────────────────────────────────────────────────────────── */

function renderLayout() {
  document.body.dataset.dock = state.dock;
  document.documentElement.dataset.theme = state.theme;
  const isHermetic = state.theme === 'hermetic';
  const label = isHermetic
    ? 'Theme: Hermetic Modular — click for Default Studio'
    : 'Theme: Default Studio — click for Hermetic Modular';
  els.themeBtn.title = label;
  els.themeBtn.setAttribute('aria-label', label);
  els.themeBtn.setAttribute('aria-pressed', String(isHermetic));
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', isHermetic ? '#0a0a0a' : '#0b0c0e');
  document.documentElement.style.setProperty('--swatch-size', `${state.swatchSize}px`);

  document.querySelectorAll('[data-dock-choice]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.dockChoice === state.dock));
  });

  els.swatchSizeSlider.value = String(state.swatchSize);
  syncSliderVars(els.swatchSizeSlider);
  els.swatchSizeVal.textContent = `${state.swatchSize} px`;

  els.showHudCheck.checked = state.showHud;
  els.swatchHud.hidden = !state.showHud;
}

function renderActiveSwatch() {
  const sw = activeSwatch();
  const targetHex = rgbToHex(sw.target);
  const ledHex = rgbToHex(sw.led);
  const ledCpp = rgbToCppLiteral(sw.led);

  // Stage swatch
  document.documentElement.style.setProperty('--swatch-color', targetHex);
  document.documentElement.style.setProperty('--swatch-ink', contrastInk(sw.target));

  // Optional subtle dimmed reference band when dimTest < 1.0
  if (state.dimTest < 0.99) {
    const dimRgb = {
      r: clampByte(sw.target.r * state.dimTest),
      g: clampByte(sw.target.g * state.dimTest),
      b: clampByte(sw.target.b * state.dimTest),
    };
    els.swatchDimBand.style.backgroundColor = rgbToHex(dimRgb);
    els.swatchDimBand.hidden = false;
  } else {
    els.swatchDimBand.hidden = true;
  }

  // HUD & focus bar
  els.hudIndex.textContent = `${state.activeIdx + 1} / ${state.colors.length}`;
  els.hudName.textContent = sw.name;
  els.hudTargetHex.textContent = targetHex;
  els.hudLedHex.textContent = ledHex;
  els.hudBrightness.textContent = `${Math.round(state.brightness * 100)}%`;

  els.focusName.textContent = `${state.activeIdx + 1}/${state.colors.length} ${sw.name}`;
  els.focusLedCpp.textContent = ledCpp;

  // Target card
  els.targetColorPicker.value = targetHex.toLowerCase();
  els.targetWellPreview.style.backgroundColor = targetHex;
  if (document.activeElement !== els.swatchNameInput) {
    els.swatchNameInput.value = sw.name;
  }
  els.cppIdPreview.textContent = `${state.namespace}::${toCppConstName(sw.name, state.activeIdx)}`;
  if (document.activeElement !== els.targetHexInput) {
    els.targetHexInput.value = targetHex;
  }
  els.targetRgbReadout.textContent = `${sw.target.r}, ${sw.target.g}, ${sw.target.b}`;

  // Calibrated LED card
  els.ledWellPreview.style.backgroundColor = ledHex;
  if (document.activeElement !== els.ledHexInput) {
    els.ledHexInput.value = ledHex;
  }
  els.ledCppLiteral.textContent = ledCpp;

  // Channel sliders (RGB vs HSV)
  const isRgb = state.colorMode === 'rgb';
  els.modeRgbBtn.setAttribute('aria-pressed', String(isRgb));
  els.modeHsvBtn.setAttribute('aria-pressed', String(!isRgb));

  const hsv = rgbToHsv(sw.led, lastHue);
  if (hsv.s > 0 && hsv.v > 0) lastHue = hsv.h;

  const chSpec = isRgb
    ? [
        { label: 'Red',   tint: 'r', min: 0, max: 255, val: sw.led.r },
        { label: 'Green', tint: 'g', min: 0, max: 255, val: sw.led.g },
        { label: 'Blue',  tint: 'b', min: 0, max: 255, val: sw.led.b },
      ]
    : [
        { label: 'Hue °', tint: 'h', min: 0, max: 359, val: hsv.h },
        { label: 'Sat %', tint: 's', min: 0, max: 100, val: hsv.s },
        { label: 'Val %', tint: 'v', min: 0, max: 100, val: hsv.v },
      ];

  chSpec.forEach((spec, idx) => {
    els.chLabels[idx].textContent = spec.label;
    const slider = els.chSliders[idx];
    const num = els.chNums[idx];
    slider.min = String(spec.min);
    slider.max = String(spec.max);
    slider.value = String(spec.val);
    slider.dataset.tint = spec.tint;
    syncSliderVars(slider);

    num.min = String(spec.min);
    num.max = String(spec.max);
    if (document.activeElement !== num) {
      num.value = String(spec.val);
    }
  });

  // Delta readout & white-point inline summary
  const dr = sw.led.r - sw.target.r;
  const dg = sw.led.g - sw.target.g;
  const db = sw.led.b - sw.target.b;
  const fmtD = (n) => (n > 0 ? `+${n}` : `${n}`);
  els.deltaReadout.textContent = `ΔR ${fmtD(dr)} · ΔG ${fmtD(dg)} · ΔB ${fmtD(db)}`;
  els.wpInlineReadout.textContent = `${rgbToHex(state.whitePoint)} (γ ${state.gamma.toFixed(2)})`;

  // Brightness, Dim-Test, Preview Mode
  els.brightnessSlider.value = state.brightness.toFixed(2);
  syncSliderVars(els.brightnessSlider);
  els.brightnessVal.textContent = state.brightness.toFixed(2);

  els.dimTestSlider.value = state.dimTest.toFixed(2);
  syncSliderVars(els.dimTestSlider);
  els.dimTestVal.textContent = `${Math.round(state.dimTest * 100)}%`;

  document.querySelectorAll('[data-preview]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.preview) === state.previewMode));
  });
  els.previewModeDesc.textContent = PREVIEW_DESCRIPTIONS[state.previewMode] || '';
}

function renderPaletteGrid() {
  els.paletteCountBadge.textContent = `${state.colors.length} / ${MAX_COLORS}`;
  els.addSwatchBtn.disabled = state.colors.length >= MAX_COLORS;
  els.dupSwatchBtn.disabled = state.colors.length >= MAX_COLORS;
  els.delSwatchBtn.disabled = state.colors.length <= 1;
  els.moveLeftBtn.disabled = state.activeIdx <= 0;
  els.moveRightBtn.disabled = state.activeIdx >= state.colors.length - 1;

  const frag = document.createDocumentFragment();
  state.colors.forEach((c, idx) => {
    const tHex = rgbToHex(c.target);
    const lHex = rgbToHex(c.led);

    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'palette-card';
    card.setAttribute('role', 'option');
    card.setAttribute('aria-selected', String(idx === state.activeIdx));
    card.dataset.idx = String(idx);

    const chips = document.createElement('div');
    chips.className = 'palette-card-chips';

    const chipTarget = document.createElement('div');
    chipTarget.className = 'chip-target';
    chipTarget.style.backgroundColor = tHex;

    const indexTag = document.createElement('span');
    indexTag.className = 'chip-index';
    indexTag.textContent = String(idx + 1);
    chipTarget.appendChild(indexTag);

    const chipLed = document.createElement('div');
    chipLed.className = 'chip-led';
    chipLed.style.backgroundColor = lHex;

    chips.append(chipTarget, chipLed);

    const body = document.createElement('div');
    body.className = 'palette-card-body';

    const nameEl = document.createElement('div');
    nameEl.className = 'palette-card-name';
    nameEl.textContent = c.name;

    const codes = document.createElement('div');
    codes.className = 'palette-card-codes';
    codes.innerHTML = `<span>${tHex}</span><span>${lHex}</span>`;

    body.append(nameEl, codes);
    card.append(chips, body);
    frag.appendChild(card);
  });

  els.paletteGrid.replaceChildren(frag);
}

function renderWhitePointDialog() {
  els.wpR.value = String(state.whitePoint.r);
  els.wpG.value = String(state.whitePoint.g);
  els.wpB.value = String(state.whitePoint.b);
  els.wpGamma.value = state.gamma.toFixed(2);
  [els.wpR, els.wpG, els.wpB, els.wpGamma].forEach(syncSliderVars);

  els.wpRVal.textContent = String(state.whitePoint.r);
  els.wpGVal.textContent = String(state.whitePoint.g);
  els.wpBVal.textContent = String(state.whitePoint.b);
  els.wpGammaVal.textContent = state.gamma.toFixed(2);
  els.autoSeedCheck.checked = state.autoSeed;
}

function renderExportDialog() {
  els.namespaceInput.value = state.namespace;
  els.exportCodePreview.textContent = generatePaletteHeader({
    namespace: state.namespace,
    brightness: state.brightness,
    whitePoint: state.whitePoint,
    gamma: state.gamma,
    colors: state.colors,
  });
}

function renderAll() {
  renderLayout();
  renderActiveSwatch();
  renderPaletteGrid();
}

/* ── Mutations ─────────────────────────────────────────────────────────── */

function commitChange({ push = true, rebuildGrid = true } = {}) {
  saveState();
  renderActiveSwatch();
  if (rebuildGrid) renderPaletteGrid();
  if (push) schedulePushToModule();
}

function selectSwatch(idx) {
  state.activeIdx = clamp(idx, 0, state.colors.length - 1);
  commitChange({ push: true, rebuildGrid: true });
}

function stepSwatch(delta) {
  const n = state.colors.length;
  if (n <= 1) return;
  selectSwatch((state.activeIdx + delta + n) % n);
}

function setActiveChannel(ch, val) {
  const sw = activeSwatch();
  if (state.colorMode === 'rgb') {
    const key = ['r', 'g', 'b'][ch];
    sw.led[key] = clampByte(val);
  } else {
    const hsv = rgbToHsv(sw.led, lastHue);
    if (ch === 0) {
      hsv.h = ((Math.round(val) % 360) + 360) % 360;
      lastHue = hsv.h;
    } else if (ch === 1) {
      hsv.s = clamp(Math.round(val), 0, 100);
    } else {
      hsv.v = clamp(Math.round(val), 0, 100);
    }
    sw.led = hsvToRgb(hsv);
  }
  commitChange({ push: true, rebuildGrid: true });
}

function nudgeChannel(ch, delta) {
  const current = Number(els.chSliders[ch].value) || 0;
  const min = Number(els.chSliders[ch].min);
  const max = Number(els.chSliders[ch].max);
  const next = state.colorMode === 'hsv' && ch === 0
    ? ((current + delta) % 360 + 360) % 360
    : clamp(current + delta, min, max);
  setActiveChannel(ch, next);
}

function setActiveTarget(rgb, { autoSeedIfEnabled = true } = {}) {
  const sw = activeSwatch();
  sw.target = { r: clampByte(rgb.r), g: clampByte(rgb.g), b: clampByte(rgb.b) };
  if (autoSeedIfEnabled && state.autoSeed) {
    sw.led = predictLedFromTarget(sw.target, state.whitePoint, state.gamma);
  }
  commitChange({ push: true, rebuildGrid: true });
}

function toggleLightsOut(force) {
  const next = typeof force === 'boolean' ? force : !document.body.classList.contains('lights-out');
  document.body.classList.toggle('lights-out', next);
  els.lightsOutBtn.setAttribute('aria-pressed', String(next));
}

/* ── Dialog Light-Dismiss Fallback (Modern Web Guidance) ───────────────── */

function setupDialog(dialog) {
  dialog.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => dialog.close());
  });

  // Mandatory fallback for browsers without native closedby="any" support
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside = (
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width
      );
      if (!inside) dialog.close();
    });
  }
}

[els.whitePointDialog, els.exportDialog, els.importDialog].forEach(setupDialog);

/* ── Event Wiring ──────────────────────────────────────────────────────── */

// WebSerial availability banner
if (!HostLinkClient.isSupported()) {
  els.serialNotice.hidden = false;
  els.connectBtn.disabled = true;
  els.connectBtn.title = 'Requires WebSerial (Chrome or Edge)';
}

els.connectBtn.addEventListener('click', () => void toggleConnection());
els.pullModuleBtn.addEventListener('click', () => void pullFromModule());
els.rebootDfuBtn.addEventListener('click', async () => {
  if (!hostlink.connected) return;
  try {
    await hostlink.rebootToBootloader();
    showToast('Module rebooted into DFU bootloader');
  } catch (err) {
    showToast(`DFU reboot failed: ${err.message}`);
  }
});

// Theme toggle (Hermetic Modular ↔ Default Studio)
els.themeBtn.addEventListener('click', () => {
  state.theme = state.theme === 'hermetic' ? 'studio' : 'hermetic';
  saveState();
  renderLayout();
  showToast(state.theme === 'hermetic' ? 'Theme: Hermetic Modular' : 'Theme: Default Studio');
});

// Lights-Out focus mode
els.lightsOutBtn.addEventListener('click', () => toggleLightsOut());
els.focusExitBtn.addEventListener('click', () => toggleLightsOut(false));
els.focusPrevBtn.addEventListener('click', () => stepSwatch(-1));
els.focusNextBtn.addEventListener('click', () => stepSwatch(+1));

// Edge dock controls
document.querySelectorAll('[data-dock-choice]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.dock = btn.dataset.dockChoice;
    saveState();
    renderLayout();
  });
});

els.swatchSizeSlider.addEventListener('input', () => {
  state.swatchSize = clamp(Number(els.swatchSizeSlider.value), 180, 620);
  saveState();
  renderLayout();
});

els.showHudCheck.addEventListener('change', () => {
  state.showHud = els.showHudCheck.checked;
  saveState();
  renderLayout();
});

// Target screen color inputs
els.targetColorPicker.addEventListener('input', () => {
  const rgb = hexToRgb(els.targetColorPicker.value);
  if (rgb) setActiveTarget(rgb);
});

els.targetHexInput.addEventListener('change', () => {
  const rgb = hexToRgb(els.targetHexInput.value);
  if (rgb) {
    setActiveTarget(rgb);
  } else {
    renderActiveSwatch();
  }
});

els.swatchNameInput.addEventListener('input', () => {
  activeSwatch().name = els.swatchNameInput.value || `Color ${state.activeIdx + 1}`;
  commitChange({ push: false, rebuildGrid: true });
});

// Calibrated LED direct hex input + quick buttons
els.ledHexInput.addEventListener('change', () => {
  const rgb = hexToRgb(els.ledHexInput.value);
  if (rgb) {
    activeSwatch().led = rgb;
    commitChange({ push: true, rebuildGrid: true });
  } else {
    renderActiveSwatch();
  }
});

els.copyCppBtn.addEventListener('click', async () => {
  const lit = rgbToCppLiteral(activeSwatch().led);
  try {
    await navigator.clipboard.writeText(lit);
    showToast(`Copied ${lit}`);
  } catch {
    showToast(lit);
  }
});

els.seedActiveBtn.addEventListener('click', () => {
  const sw = activeSwatch();
  sw.led = predictLedFromTarget(sw.target, state.whitePoint, state.gamma);
  commitChange({ push: true, rebuildGrid: true });
  showToast('Seeded LED RGB from white-point profile');
});

els.matchRawBtn.addEventListener('click', () => {
  const sw = activeSwatch();
  sw.led = { ...sw.target };
  commitChange({ push: true, rebuildGrid: true });
});

// RGB / HSV toggle
els.modeRgbBtn.addEventListener('click', () => {
  state.colorMode = 'rgb';
  commitChange({ push: true, rebuildGrid: false });
});

els.modeHsvBtn.addEventListener('click', () => {
  state.colorMode = 'hsv';
  commitChange({ push: true, rebuildGrid: false });
});

// Channel sliders, numeric inputs, and fine nudge buttons
els.chSliders.forEach((slider, idx) => {
  slider.addEventListener('input', () => {
    setActiveChannel(idx, Number(slider.value));
  });
});

els.chNums.forEach((num, idx) => {
  num.addEventListener('input', () => {
    const v = Number(num.value);
    if (Number.isFinite(v)) setActiveChannel(idx, v);
  });
});

document.querySelectorAll('.nudge-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    nudgeChannel(Number(btn.dataset.ch), Number(btn.dataset.delta));
  });
});

// Brightness (K2), Dim-Test (K4), Preview Mode (B3)
els.brightnessSlider.addEventListener('input', () => {
  state.brightness = clamp(Number(els.brightnessSlider.value), 0.05, 1.0);
  commitChange({ push: true, rebuildGrid: false });
});

document.querySelectorAll('[data-bright]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.brightness = clamp(Number(btn.dataset.bright), 0.05, 1.0);
    commitChange({ push: true, rebuildGrid: false });
  });
});

els.dimTestSlider.addEventListener('input', () => {
  state.dimTest = clamp(Number(els.dimTestSlider.value), 0.05, 1.0);
  commitChange({ push: true, rebuildGrid: false });
});

document.querySelectorAll('[data-dim]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.dimTest = clamp(Number(btn.dataset.dim), 0.05, 1.0);
    commitChange({ push: true, rebuildGrid: false });
  });
});

document.querySelectorAll('[data-preview]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.previewMode = clamp(Number(btn.dataset.preview), 0, 2);
    commitChange({ push: true, rebuildGrid: false });
  });
});

// Palette strip actions
els.paletteGrid.addEventListener('click', (e) => {
  const card = e.target.closest('.palette-card');
  if (!card) return;
  selectSwatch(Number(card.dataset.idx));
});

els.addSwatchBtn.addEventListener('click', () => {
  if (state.colors.length >= MAX_COLORS) return;
  // Pick a fresh distinct hue spaced by golden angle
  const hue = (state.colors.length * 137.5) % 360;
  const target = hsvToRgb({ h: hue, s: 82, v: 98 });
  const led = state.autoSeed
    ? predictLedFromTarget(target, state.whitePoint, state.gamma)
    : { ...target };
  state.colors.push({
    name: `Color ${state.colors.length + 1}`,
    target,
    led,
  });
  state.activeIdx = state.colors.length - 1;
  commitChange({ push: true, rebuildGrid: true });
});

els.dupSwatchBtn.addEventListener('click', () => {
  if (state.colors.length >= MAX_COLORS) return;
  const sw = activeSwatch();
  const copy = {
    name: `${sw.name} 2`,
    target: { ...sw.target },
    led: { ...sw.led },
  };
  state.colors.splice(state.activeIdx + 1, 0, copy);
  state.activeIdx += 1;
  commitChange({ push: true, rebuildGrid: true });
});

els.delSwatchBtn.addEventListener('click', () => {
  if (state.colors.length <= 1) return;
  state.colors.splice(state.activeIdx, 1);
  state.activeIdx = clamp(state.activeIdx, 0, state.colors.length - 1);
  commitChange({ push: true, rebuildGrid: true });
});

els.moveLeftBtn.addEventListener('click', () => {
  if (state.activeIdx <= 0) return;
  const i = state.activeIdx;
  [state.colors[i - 1], state.colors[i]] = [state.colors[i], state.colors[i - 1]];
  state.activeIdx = i - 1;
  commitChange({ push: true, rebuildGrid: true });
});

els.moveRightBtn.addEventListener('click', () => {
  if (state.activeIdx >= state.colors.length - 1) return;
  const i = state.activeIdx;
  [state.colors[i], state.colors[i + 1]] = [state.colors[i + 1], state.colors[i]];
  state.activeIdx = i + 1;
  commitChange({ push: true, rebuildGrid: true });
});

els.resetStarterBtn.addEventListener('click', () => {
  state.colors = cloneStarter();
  state.activeIdx = 0;
  commitChange({ push: true, rebuildGrid: true });
  showToast('Restored starter palette');
});

// White-Point Dialog
els.whitePointBtn.addEventListener('click', () => {
  renderWhitePointDialog();
  els.whitePointDialog.showModal();
});

els.wpCaptureActiveBtn.addEventListener('click', () => {
  const sw = activeSwatch();
  state.whitePoint = { ...sw.led };
  saveState();
  renderWhitePointDialog();
  renderActiveSwatch();
  showToast(`Captured white-point ${rgbToHex(state.whitePoint)}`);
});

els.wpResetBtn.addEventListener('click', () => {
  state.whitePoint = { ...DEFAULT_WHITE_POINT };
  state.gamma = DEFAULT_GAMMA;
  saveState();
  renderWhitePointDialog();
  renderActiveSwatch();
});

[
  [els.wpR, 'r'],
  [els.wpG, 'g'],
  [els.wpB, 'b'],
].forEach(([slider, key]) => {
  slider.addEventListener('input', () => {
    state.whitePoint[key] = clampByte(slider.value);
    saveState();
    renderWhitePointDialog();
    renderActiveSwatch();
  });
});

els.wpGamma.addEventListener('input', () => {
  state.gamma = clamp(Number(els.wpGamma.value), 1.0, 3.2);
  saveState();
  renderWhitePointDialog();
  renderActiveSwatch();
});

els.autoSeedCheck.addEventListener('change', () => {
  state.autoSeed = els.autoSeedCheck.checked;
  saveState();
});

els.reseedAllBtn.addEventListener('click', () => {
  state.colors.forEach((c) => {
    c.led = predictLedFromTarget(c.target, state.whitePoint, state.gamma);
  });
  commitChange({ push: true, rebuildGrid: true });
  els.whitePointDialog.close();
  showToast(`Re-seeded all ${state.colors.length} swatches from white-point`);
});

// Export palette.h Dialog
els.exportBtn.addEventListener('click', () => {
  els.exportToast.textContent = '';
  renderExportDialog();
  els.exportDialog.showModal();
});

els.namespaceInput.addEventListener('input', () => {
  state.namespace = toCppIdentifier(els.namespaceInput.value, 'palette');
  saveState();
  renderExportDialog();
  renderActiveSwatch();
});

els.copyHeaderBtn.addEventListener('click', async () => {
  const code = els.exportCodePreview.textContent;
  try {
    await navigator.clipboard.writeText(code);
    els.exportToast.textContent = 'Copied to clipboard!';
  } catch {
    els.exportToast.textContent = 'Select and copy the header above.';
  }
});

els.downloadHeaderBtn.addEventListener('click', () => {
  const code = els.exportCodePreview.textContent;
  const filename = `${toCppIdentifier(state.namespace, 'palette')}.h`;
  const blob = new Blob([code], { type: 'text/x-c++hdr;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  els.exportToast.textContent = `Downloaded ${filename}`;
});

// Import Dialog
function previewImportText() {
  const txt = els.importTextarea.value.trim();
  if (!txt) {
    els.importStatus.textContent = '';
    els.importStatus.className = 'import-status';
    return null;
  }
  try {
    const parsed = parseImportedPalette(txt, state.whitePoint, state.gamma);
    els.importStatus.textContent = `Detected ${parsed.format} — ${parsed.colors.length} color${parsed.colors.length === 1 ? '' : 's'} ready to import.`;
    els.importStatus.className = 'import-status is-ok';
    return parsed;
  } catch (err) {
    els.importStatus.textContent = err.message;
    els.importStatus.className = 'import-status is-error';
    return null;
  }
}

els.importBtn.addEventListener('click', () => {
  els.importTextarea.value = '';
  els.importFileInput.value = '';
  els.importStatus.textContent = '';
  els.importStatus.className = 'import-status';
  els.importDialog.showModal();
});

els.importFileInput.addEventListener('change', async () => {
  const file = els.importFileInput.files?.[0];
  if (!file) return;
  els.importTextarea.value = await file.text();
  previewImportText();
});

els.importTextarea.addEventListener('input', () => {
  previewImportText();
});

els.confirmImportBtn.addEventListener('click', () => {
  const parsed = previewImportText();
  if (!parsed) return;
  state.colors = parsed.colors;
  state.activeIdx = 0;
  if (parsed.meta.namespace) state.namespace = parsed.meta.namespace;
  if (parsed.meta.brightness !== null) state.brightness = parsed.meta.brightness;
  if (parsed.meta.whitePoint) state.whitePoint = parsed.meta.whitePoint;
  if (parsed.meta.gamma !== null) state.gamma = parsed.meta.gamma;
  commitChange({ push: true, rebuildGrid: true });
  els.importDialog.close();
  showToast(`Imported ${parsed.colors.length} colors (${parsed.format})`);
});

// Global keyboard shortcuts (when not typing in a text/number input or open dialog)
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.key === '[' || e.key === 'ArrowLeft') {
    e.preventDefault();
    stepSwatch(-1);
  } else if (e.key === ']' || e.key === 'ArrowRight') {
    e.preventDefault();
    stepSwatch(+1);
  } else if (e.key === 'f' || e.key === 'F') {
    e.preventDefault();
    toggleLightsOut();
  } else if (e.key === 'h' || e.key === 'H') {
    e.preventDefault();
    state.colorMode = state.colorMode === 'rgb' ? 'hsv' : 'rgb';
    commitChange({ push: true, rebuildGrid: false });
  } else if (e.key === 'm' || e.key === 'M') {
    e.preventDefault();
    state.previewMode = (state.previewMode + 1) % 3;
    commitChange({ push: true, rebuildGrid: false });
  }
});

/* ── Initial Render ────────────────────────────────────────────────────── */

renderAll();
