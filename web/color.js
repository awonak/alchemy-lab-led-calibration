/**
 * color.js — Color space conversions, formatting, white-point/gamma seeding,
 * and starter palette for Alchemy Lab LED Calibration.
 */

export const MAX_COLORS = 32;

export const DEFAULT_WHITE_POINT = { r: 255, g: 255, b: 255 };
export const DEFAULT_GAMMA = 2.2;
export const DEFAULT_BRIGHTNESS = 0.30;

export const STARTER_PALETTE = [
  { name: 'White',   target: { r: 0xFF, g: 0xFF, b: 0xFF }, led: { r: 0xFF, g: 0xFF, b: 0xFF } },
  { name: 'Red',     target: { r: 0xFF, g: 0x20, b: 0x20 }, led: { r: 0xFF, g: 0x00, b: 0x00 } },
  { name: 'Amber',   target: { r: 0xFF, g: 0x95, b: 0x00 }, led: { r: 0xFF, g: 0x80, b: 0x00 } },
  { name: 'Yellow',  target: { r: 0xFF, g: 0xE6, b: 0x00 }, led: { r: 0xFF, g: 0xE0, b: 0x00 } },
  { name: 'Green',   target: { r: 0x00, g: 0xE6, b: 0x5A }, led: { r: 0x00, g: 0xFF, b: 0x40 } },
  { name: 'Cyan',    target: { r: 0x00, g: 0xD2, b: 0xFF }, led: { r: 0x00, g: 0xC8, b: 0xFF } },
  { name: 'Blue',    target: { r: 0x3B, g: 0x82, b: 0xF6 }, led: { r: 0x20, g: 0x60, b: 0xFF } },
  { name: 'Magenta', target: { r: 0xFF, g: 0x2A, b: 0xD4 }, led: { r: 0xFF, g: 0x00, b: 0xC0 } },
];

export function clampByte(v) {
  const n = Math.round(Number(v) || 0);
  return n < 0 ? 0 : (n > 255 ? 255 : n);
}

export function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return n < lo ? lo : (n > hi ? hi : n);
}

export function rgbToHex({ r, g, b }) {
  const hex = (x) => clampByte(x).toString(16).toUpperCase().padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function rgbToCppLiteral({ r, g, b }) {
  const hex = (x) => '0x' + clampByte(x).toString(16).toUpperCase().padStart(2, '0');
  return `{${hex(r)}, ${hex(g)}, ${hex(b)}}`;
}

export function hexToRgb(str) {
  if (typeof str !== 'string') return null;
  const cleaned = str.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    return {
      r: parseInt(cleaned[0] + cleaned[0], 16),
      g: parseInt(cleaned[1] + cleaned[1], 16),
      b: parseInt(cleaned[2] + cleaned[2], 16),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    return {
      r: parseInt(cleaned.slice(0, 2), 16),
      g: parseInt(cleaned.slice(2, 4), 16),
      b: parseInt(cleaned.slice(4, 6), 16),
    };
  }
  return null;
}

/** Convert 0..255 RGB to HSV ({ h: 0..360, s: 0..100, v: 0..100 }). */
export function rgbToHsv({ r, g, b }, fallbackHue = 0) {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;

  let h = fallbackHue;
  if (d > 1e-6) {
    if (max === rn)      h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else                 h = 60 * ((rn - gn) / d + 4);
    if (h < 0) h += 360;
  }

  const s = max > 1e-6 ? (d / max) * 100 : 0;
  const v = max * 100;
  return { h: Math.round(h), s: Math.round(s), v: Math.round(v) };
}

/** Convert HSV ({ h: 0..360, s: 0..100, v: 0..100 }) to 0..255 RGB. */
export function hsvToRgb({ h, s, v }) {
  const hh = (((Number(h) || 0) % 360) + 360) % 360;
  const sn = clamp(s, 0, 100) / 100;
  const vn = clamp(v, 0, 100) / 100;

  const c = vn * sn;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vn - c;

  let r = 0, g = 0, b = 0;
  if      (hh < 60)  { r = c; g = x; b = 0; }
  else if (hh < 120) { r = x; g = c; b = 0; }
  else if (hh < 180) { r = 0; g = c; b = x; }
  else if (hh < 240) { r = 0; g = x; b = c; }
  else if (hh < 300) { r = x; g = 0; b = c; }
  else               { r = c; g = 0; b = x; }

  return {
    r: clampByte((r + m) * 255),
    g: clampByte((g + m) * 255),
    b: clampByte((b + m) * 255),
  };
}

/**
 * Predict an initial calibrated LED RGB from a screen sRGB target color
 * using the calibrated panel white-point and linear-PWM gamma exponent:
 *   led_c = round(whitePoint_c * (target_c / 255)^gamma)
 */
export function predictLedFromTarget(target, whitePoint = DEFAULT_WHITE_POINT, gamma = DEFAULT_GAMMA) {
  const g = clamp(gamma, 1.0, 3.5);
  const map = (tc, wc) => {
    const norm = clampByte(tc) / 255;
    if (norm <= 0) return 0;
    const val = clampByte(wc) * Math.pow(norm, g);
    // Keep non-zero screen channels from collapsing to 0 unless tiny
    return clampByte(val);
  };
  return {
    r: map(target.r, whitePoint.r),
    g: map(target.g, whitePoint.g),
    b: map(target.b, whitePoint.b),
  };
}

/** Relative luminance for accessible text contrast on top of swatches. */
export function contrastInk({ r, g, b }) {
  const lin = (c) => {
    const s = clampByte(c) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return L > 0.36 ? '#0a0a0c' : '#f4f4f6';
}

/** Sanitize a swatch display name into a valid C++ kPascalCase identifier. */
export function toCppConstName(name, fallbackIdx = 0) {
  const words = String(name || '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return `kColor${fallbackIdx + 1}`;
  const pascal = words
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join('');
  return `k${pascal}`;
}

/** Sanitize a namespace string into a valid C++ identifier. */
export function toCppIdentifier(name, fallback = 'palette') {
  const cleaned = String(name || '')
    .trim()
    .replace(/[^a-zA-Z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .replace(/^([0-9])/, '_$1');
  return cleaned || fallback;
}
