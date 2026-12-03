// Light Match calibration panel. Plain web component, no build step.
// Talks to the integration over the websocket API (light_match/*).

const LEVELS = [1, 5, 20, 50, 100];

// CIE lightness L* (0-100) of a relative luminance (0-1).
function lightness(Y) {
  Y = Math.max(0, Math.min(1, Y));
  return Y > 216 / 24389 ? 116 * Math.cbrt(Y) - 16 : (24389 / 27) * Y;
}

// How bright the screen shows a relative output: the sRGB-encoded value of the
// strongest channel. A lit lamp never looks black, even at 1 %, so the scale
// starts at a floor (default half brightness) and rises with perceived lightness.
function screenLevel(output, floor = 0.5) {
  const f = Math.max(0, Math.min(1, floor));
  return f + ((1 - f) * lightness(output)) / 100;
}

const SCREEN_FLOOR_DEFAULT = 50;

function screenFloor() {
  const raw = storageGet("light_match_screen_floor");
  const v = Number(raw);
  return raw !== "" && v >= 0 && v <= 90 ? v : SCREEN_FLOOR_DEFAULT;
}

const decodeSrgb = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

// CIE xy + relative output -> CSS colour on an sRGB screen (see screenLevel).
// The strongest channel is scaled to the screen level, so the hue is kept.
function xyToCss(xy, output = 1, floor = 0.5) {
  if (!(xy[1] > 0)) return "rgb(0,0,0)";
  const lin = xyToLinear(xy);
  const k = decodeSrgb(screenLevel(output, floor)) / (Math.max(...lin) || 1);
  const [r, g, b] = lin.map((c) => linearToSrgb8(c * k));
  return `rgb(${r}, ${g}, ${b})`;
}

function storageGet(key) {
  try {
    return localStorage.getItem(key) || "";
  } catch (e) {
    return "";
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (e) {
    /* private mode: nothing remembered */
  }
}

function slug(value) {
  return String(value || "").replace(/[^A-Za-z0-9.-]+/g, "_").replace(/^[_.]+|[_.]+$/g, "");
}

// <make>_<model>_<YYYY-MM-DD>_<random>, like the integration names exports.
function autoName(make, model, day = new Date()) {
  const parts = [slug(make), slug(model)].filter(Boolean);
  if (!parts.length) parts.push("profile");
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let token = "";
  for (const b of crypto.getRandomValues(new Uint8Array(5))) token += chars[b % chars.length];
  return [...parts, date, token].join("_").slice(0, 120);
}

// ---- Noise killer (pure functions; tested in tests/js) ---------------------
// Ranges are typed as "1-8, 40-45"; a single value is a range of its own.
// Returns { ranges, error }: ranges is [[from, to], ...] or null on error.
const AVOID_LIMITS = { brightness: [0, 100], kelvin: [1000, 12000], hue: [0, 360] };
function parseRanges(text, kind) {
  const [lo, hi] = AVOID_LIMITS[kind];
  const ranges = [];
  for (const part of String(text || "").split(/[,;]/)) {
    const t = part.trim();
    if (!t) continue;
    const m = t.match(/^(\d+(?:\.\d+)?)\s*(?:(?:-|–|to)\s*(\d+(?:\.\d+)?))?$/);
    if (!m) return { ranges: null, error: `"${t}" is not a range like 10-20` };
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (a < lo || a > hi || b < lo || b > hi) return { ranges: null, error: `${t}: use ${lo}-${hi}` };
    // a hue range may wrap through red (350-10); others are put in order
    ranges.push(kind === "hue" ? [a, b] : [Math.min(a, b), Math.max(a, b)]);
  }
  if (ranges.length > 10) return { ranges: null, error: "at most 10 ranges" };
  return { ranges, error: null };
}

function formatRanges(ranges) {
  return (ranges || []).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

// Add a value marked as noisy to a range text: joins the last range when it
// ends within one step, else starts a new single-value range.
function markNoisy(text, value, step, kind = "brightness") {
  const { ranges } = parseRanges(text, kind);
  const list = ranges || [];
  const last = list[list.length - 1];
  const gap = kind === "hue" ? Math.abs(((value - last?.[1] + 540) % 360) - 180) : Math.abs(value - last?.[1]);
  if (last && gap <= step + 1e-9) last[1] = value;
  else list.push([value, value]);
  return formatRanges(list);
}

// ---- Rough camera calibration (pure functions; tested in tests/js) --------
// The camera is treated as an sRGB-ish sensor: pixels are decoded to linear
// RGB, optionally corrected by a 3x3 matrix, and turned into CIE xy and a
// relative luminance. Good enough to steer a lamp toward a target, not a
// colorimeter.

const CAM_CLIP = 250; // a pixel with any channel at or above this is clipped
const CAM_XY_TOL = 0.006; // stop when the chromaticity is this close...
const CAM_Y_TOL = 0.06; // ...and the brightness within 6 %
const CAM_MAX_STEPS = 10;
const SRGB_TO_XYZ = [
  [0.4124, 0.3576, 0.1805],
  [0.2126, 0.7152, 0.0722],
  [0.0193, 0.1192, 0.9505],
];
const XYZ_TO_SRGB = [
  [3.2406, -1.5372, -0.4986],
  [-0.9689, 1.8758, 0.0415],
  [0.0557, -0.204, 1.057],
];

function srgbToLinear(v8) {
  return decodeSrgb(Math.max(0, Math.min(255, v8)) / 255);
}

function linearToSrgb8(c) {
  c = Math.max(0, Math.min(1, c));
  return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
}

function mat3mul(m, v) {
  return [0, 1, 2].map((i) => m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2]);
}

// Average linear RGB of a rectangle of RGBA pixels (canvas ImageData),
// leaving out clipped pixels. rect = {x, y, w, h} in pixels.
function regionStats(data, width, rect, clip = CAM_CLIP) {
  const sum = [0, 0, 0];
  let n = 0, clipped = 0, total = 0;
  const x0 = Math.max(0, Math.floor(rect.x)), y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.floor(rect.x + rect.w));
  const y1 = Math.min(Math.floor(data.length / 4 / width), Math.floor(rect.y + rect.h));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      total++;
      if (data[i] >= clip || data[i + 1] >= clip || data[i + 2] >= clip) {
        clipped++;
        continue;
      }
      sum[0] += srgbToLinear(data[i]);
      sum[1] += srgbToLinear(data[i + 1]);
      sum[2] += srgbToLinear(data[i + 2]);
      n++;
    }
  }
  return { rgb: n ? sum.map((s) => s / n) : [0, 0, 0], n, clipped, total, clipFraction: total ? clipped / total : 0 };
}

// Linear camera RGB -> {x, y, Y}; `matrix` corrects camera RGB to linear sRGB.
function camToXyY(rgb, matrix = null) {
  const lin = matrix ? mat3mul(matrix, rgb) : rgb;
  const [X, Y, Z] = mat3mul(SRGB_TO_XYZ, lin);
  const s = X + Y + Z;
  return s > 0 ? { x: X / s, y: Y / s, Y } : { x: 0.3127, y: 0.329, Y: 0 };
}

// xy (+ luminance) -> linear sRGB, negative parts clipped.
function xyToLinear(xy, Y = 1) {
  const [x, y] = xy;
  if (!(y > 0)) return [0, 0, 0];
  const X = (x / y) * Y, Z = ((1 - x - y) / y) * Y;
  return mat3mul(XYZ_TO_SRGB, [X, Y, Z]).map((c) => Math.max(0, c));
}

// McCamy's correlated colour temperature of an xy point.
function cctOf(xy) {
  const n = (xy[0] - 0.332) / (0.1858 - xy[1]);
  return 449 * n ** 3 + 3525 * n ** 2 + 6823.3 * n + 5520.33;
}

function rgbToHs(rgb) {
  const [r, g, b] = rgb;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (max <= 0) return [0, 0];
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return [(h * 60 + 360) % 360, (d / max) * 100];
}

// hs -> xy as an sRGB display would show it (a rough model of an hs lamp).
function hsToXy(hs) {
  const [h, s] = [((hs[0] % 360) + 360) % 360, Math.max(0, Math.min(100, hs[1])) / 100];
  const f = (n) => {
    const k = (n + h / 60) % 6;
    return 1 - s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  const { x, y } = camToXyY([f(5), f(3), f(1)].map((c) => decodeSrgb(c)));
  return [x, y];
}

// How far a measurement is from its target: chromaticity distance and the
// brightness ratio (both measured in the same units).
function cameraError(meas, target) {
  const dxy = Math.hypot(meas.x - target.x, meas.y - target.y);
  const ratio = meas.Y > 0 && target.Y > 0 ? meas.Y / target.Y : meas.Y > 0 ? Infinity : 0;
  return { dxy, ratio, ok: dxy <= CAM_XY_TOL && Math.abs(Math.log(ratio || 1e-9)) <= Math.log(1 + CAM_Y_TOL) };
}

const _clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// One damped step of a lamp command toward the target, in the command's own
// form (channels, hue/saturation, xy or colour temperature, plus brightness).
function cameraStep(command, meas, target, opts = {}) {
  const gain = opts.gain ?? 0.6;
  const out = structuredCloneSafe(command);
  const err = cameraError(meas, target);
  if (err.dxy > CAM_XY_TOL / 2) {
    if (Array.isArray(out.xy_color)) {
      out.xy_color = [
        _clamp(out.xy_color[0] + gain * (target.x - meas.x), 0, 0.8),
        _clamp(out.xy_color[1] + gain * (target.y - meas.y), 0, 0.85),
      ].map((v) => Math.round(v * 10000) / 10000);
    } else if (Array.isArray(out.hs_color)) {
      const [th, ts] = rgbToHs(xyToLinear([target.x, target.y]));
      const [mh, ms] = rgbToHs(xyToLinear([meas.x, meas.y]));
      let dh = th - mh;
      if (dh > 180) dh -= 360;
      if (dh < -180) dh += 360;
      out.hs_color = [
        Math.round((((out.hs_color[0] + gain * dh) % 360) + 360) % 360 * 10) / 10,
        Math.round(_clamp(out.hs_color[1] + gain * (ts - ms), 0, 100) * 10) / 10,
      ];
    } else if (typeof out.color_temp_kelvin === "number") {
      const lo = opts.minKelvin || 1000, hi = opts.maxKelvin || 10000;
      out.color_temp_kelvin = Math.round(_clamp(out.color_temp_kelvin + gain * (cctOf([target.x, target.y]) - cctOf([meas.x, meas.y])), lo, hi));
    } else {
      const key = ["rgbww_color", "rgbw_color", "rgb_color"].find((k) => Array.isArray(out[k]));
      if (key) {
        const t = xyToLinear([target.x, target.y]);
        const m = xyToLinear([meas.x, meas.y]);
        const ch = out[key];
        const top = Math.max(ch[0], ch[1], ch[2]) || 255;
        const lin = [0, 1, 2].map((i) => {
          const c = Math.max(srgbToLinear(ch[i]), srgbToLinear(1)); // an off channel can still come on
          const r = m[i] > 1e-6 ? t[i] / m[i] : t[i] > 0 ? 4 : 0.25;
          return c * Math.pow(_clamp(r, 0.25, 4), gain);
        });
        const peak = Math.max(...lin) || 1;
        const enc = lin.map((c) => _clamp(Math.round((linearToSrgb8(c / peak) * top) / 255), 0, 255));
        out[key] = [...enc, ...ch.slice(3)];
      }
    }
  }
  if (typeof out.brightness === "number" && Number.isFinite(err.ratio) && err.ratio > 0) {
    const g = opts.brightnessGain ?? 0.5;
    out.brightness = Math.round(_clamp(out.brightness * Math.pow(1 / err.ratio, g), 1, 255));
  } else if (typeof out.brightness === "number" && err.ratio === 0) {
    out.brightness = Math.min(255, out.brightness * 2);
  } else if (typeof out.brightness === "number" && err.ratio === Infinity) {
    out.brightness = Math.max(1, Math.round(out.brightness / 2));
  }
  return out;
}

function structuredCloneSafe(v) {
  return JSON.parse(JSON.stringify(v));
}

// The closed loop: send, measure, step, until close enough or out of steps.
// send(command) and measure() -> {meas, target} are async callbacks.
async function runCameraLoop({ command, send, measure, maxSteps = CAM_MAX_STEPS, stop = () => false, onStep = () => {}, opts = {} }) {
  let cmd = structuredCloneSafe(command);
  let last = null;
  for (let step = 1; step <= maxSteps; step++) {
    if (stop()) return { command: cmd, steps: step - 1, converged: false, stopped: true, error: last };
    await send(cmd);
    const { meas, target } = await measure();
    last = cameraError(meas, target);
    onStep({ step, command: cmd, meas, target, error: last });
    if (last.ok) return { command: cmd, steps: step, converged: true, error: last };
    const next = cameraStep(cmd, meas, target, opts);
    if (JSON.stringify(next) === JSON.stringify(cmd)) return { command: cmd, steps: step, converged: false, stuck: true, error: last };
    cmd = next;
  }
  return { command: cmd, steps: maxSteps, converged: false, error: last };
}

// Light reaching the sensor scales with exposure time x ISO.
function exposureFactor(from, to) {
  const a = (from.exposureTime || 1) * (from.iso || 1);
  const b = (to.exposureTime || 1) * (to.iso || 1);
  return a / b;
}

// Absolute mode: a luminance measured at `exposure` relative to the 100 % anchor.
function relativeToAnchor(Y, anchor, exposure = null) {
  if (!anchor || !(anchor.Y > 0)) return 0;
  const k = exposure && anchor.exposure ? exposureFactor(anchor.exposure, exposure) : 1;
  return (Y * k) / anchor.Y;
}

// Should exposure change before measuring? Halve on clipping, double when
// both regions are too dark to measure; null when fine or at the limit.
function nextExposure(regions, settings, range = {}) {
  const t = settings.exposureTime;
  if (!(t > 0)) return null;
  const lo = range.min ?? 0, hi = range.max ?? Infinity;
  if (regions.some((r) => r.clipFraction > 0.05)) return t / 2 >= lo ? t / 2 : null;
  if (regions.every((r) => Math.max(...r.rgb) < 0.02)) return t * 2 <= hi ? t * 2 : null;
  return null;
}

function _closest(range, want) {
  if (!range || typeof range.min !== "number") return want;
  const step = range.step || 1;
  const v = _clamp(want, range.min, range.max);
  return Math.round((v - range.min) / step) * step + range.min;
}

// What to lock from track.getCapabilities() and the current settings (taken
// while automatic: a sensible starting exposure). Returns the constraints and
// what can be locked.
function lockPlan(caps = {}, settings = {}) {
  const advanced = [];
  const has = (k, v) => Array.isArray(caps[k]) && caps[k].includes(v);
  const wb = has("whiteBalanceMode", "manual");
  const exposure = has("exposureMode", "manual") && !!caps.exposureTime;
  if (wb) advanced.push({ whiteBalanceMode: "manual", ...(caps.colorTemperature ? { colorTemperature: _closest(caps.colorTemperature, 5000) } : {}) });
  if (exposure) {
    advanced.push({
      exposureMode: "manual",
      exposureTime: _closest(caps.exposureTime, settings.exposureTime || 100),
      ...(caps.iso ? { iso: _closest(caps.iso, settings.iso || 100) } : {}),
    });
  }
  const focus = has("focusMode", "manual");
  if (focus) advanced.push({ focusMode: "manual" });
  if (caps.torch) advanced.push({ torch: false });
  return { advanced, wb, exposure, focus };
}

// Least-squares 3x3 matrix M with M * camera ~ expected (linear RGB pairs),
// from screen patches (red, green, blue, white).
function fitMatrix(pairs) {
  const C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const E = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const [cam, exp] of pairs) {
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        C[i][j] += cam[i] * cam[j];
        E[i][j] += exp[i] * cam[j];
      }
    }
  }
  const inv = invert3(C);
  if (!inv) return null;
  return [0, 1, 2].map((i) => [0, 1, 2].map((j) => E[i][0] * inv[0][j] + E[i][1] * inv[1][j] + E[i][2] * inv[2][j]));
}

function invert3(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

const CAM_PATCHES = [
  { name: "red", css: "rgb(255, 0, 0)", rgb: [1, 0, 0] },
  { name: "green", css: "rgb(0, 255, 0)", rgb: [0, 1, 0] },
  { name: "blue", css: "rgb(0, 0, 255)", rgb: [0, 0, 1] },
  { name: "white", css: "rgb(255, 255, 255)", rgb: [1, 1, 1] },
];

const NOTES_MAX = 500;
const CAL_METHODS = { by_eye: "by eye", lux_meter: "lux meter", colorimeter: "colorimeter", camera: "camera (rough)" };

// A guess at the phone or computer in use, to prefill "screen used" (editable,
// stored only when the user saves the calibration details).
function guessDevice(ua = "", hint = null) {
  if (hint && hint.model) return hint.model;
  let m = /Android [\d.]+; (?:[a-z]{2}[-_][a-z]{2}; )?([^;)]+?)(?: Build[^;)]*)?[;)]/i.exec(ua);
  if (m && !/^K$/.test(m[1])) return m[1].trim();
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (hint && hint.platform) return hint.platform;
  m = /\((Windows|Macintosh|X11; Linux|Linux)/.exec(ua);
  return m ? m[1].replace("X11; ", "") : "";
}

function formatOf(profile) {
  const v = profile && profile.format_version;
  return Number.isInteger(v) && v > 0 ? v : 1;
}

function fileName(name) {
  return `${slug(name) || "profile"}.light-match.json`;
}

function download(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const SOURCE_LABEL = { user: "calibrated", model: "from the model profile", default: "default", inferred: "inferred" };
const METHOD_LABEL = { spec: "spec-based", by_eye: "calibrated by eye", lux_meter: "lux meter", colorimeter: "colorimeter", camera: "camera (rough)", imported: "imported (partly calibrated, unverified)" };
const CHANNEL_NAMES = {
  rgb: ["Red", "Green", "Blue"],
  rgbw: ["Red", "Green", "Blue", "White"],
  rgbww: ["Red", "Green", "Blue", "Cold white", "Warm white"],
};
const MODE_ATTR = {
  rgb: "rgb_color",
  rgbw: "rgbw_color",
  rgbww: "rgbww_color",
  hs: "hs_color",
  color_temp: "color_temp_kelvin",
  brightness: null,
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

class LightMatchPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._entries = [];
    this._entryId = null;
    this._reference = "";
    this._profile = null;
    this._index = 0;
    this._command = null;
    this._autoShow = true;
    this._message = "";
    this._previewTimer = null;
    this._loaded = false;
    this._quick = storageGet("light_match_quick") === "1";
    this._screenFloor = screenFloor();
    this._targets = new Set();
    this._browse = null;
    this._groups = null;
    this._filter = "";
    this._applyResults = null;
    this._github = null;
    this._ghCode = null;
    this._readOnly = null;
    this._uaHint = null;
    try {
      if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
        navigator.userAgentData
          .getHighEntropyValues(["model", "platform"])
          .then((v) => (this._uaHint = v))
          .catch(() => {});
      }
    } catch (err) {
      // not available
    }
  }

  _order() {
    const cells = this._profile ? this._profile.cells : [];
    if (this._quick && this._profile && this._profile.quick && this._profile.quick.length) {
      return this._profile.quick.map((k) => cells.findIndex((c) => c.key === k)).filter((i) => i >= 0);
    }
    return cells.map((_, i) => i);
  }

  _step(delta) {
    const order = this._order();
    const pos = order.indexOf(this._index);
    if (pos < 0) return this._goto(order[delta > 0 ? 0 : order.length - 1] ?? 0);
    const next = order[pos + delta];
    if (next === undefined) {
      if (delta > 0 && this._quick) this._flash("Quick calibration done: the other cells are inferred from these.");
      return this._goto(this._index);
    }
    return this._goto(next);
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._init();
  }

  get hass() {
    return this._hass;
  }

  set narrow(value) {
    this._narrow = value;
    const btn = this.shadowRoot.querySelector("ha-menu-button");
    if (btn) btn.narrow = value;
  }

  async _ws(type, data = {}) {
    return this._hass.callWS({ type: `light_match/${type}`, ...data });
  }

  async _init() {
    try {
      const res = await this._ws("entries");
      this._entries = res.entries;
      try {
        this._settings = await this._ws("settings");
      } catch (err) {
        this._settings = null;
      }
      await this._loadLibrary();
      if (this._entries.length) {
        await this._selectEntry(this._entries[0].entry_id);
      }
    } catch (err) {
      this._message = `Could not load: ${err.message || err}`;
    }
    this._loaded = true;
    this._render();
  }

  get _entry() {
    return this._entries.find((e) => e.entry_id === this._entryId);
  }

  get _cell() {
    return this._profile ? this._profile.cells[this._index] : null;
  }

  _defaultReference(entry) {
    if (entry.reference_entity) return entry.reference_entity;
    const ref = this._entries.find((e) => e.behaviour === "reference" && e.entry_id !== entry.entry_id);
    return ref && ref.entity_id ? ref.entity_id : "";
  }

  async _selectEntry(entryId) {
    const previous = this._entryId;
    this._entryId = entryId;
    this._jsonText = "";
    const entry = this._entry;
    this._make = entry.make || "";
    this._model = entry.model || "";
    this._name = autoName(this._make, this._model);
    this._nameEdited = false;
    this._cal = { ...(entry.calibration || {}) };
    this._notes = entry.notes || "";
    this._avoidLoad(entry);
    this._sweepStop();
    this._sweepValue = undefined;
    this._readOnly = null;
    if (this._targets.size === 0 || (this._targets.size === 1 && this._targets.has(previous))) this._targets = new Set([entryId]);
    this._reference = this._defaultReference(entry);
    // Drop the previous lamp's cells first: if loading fails, Save must not
    // write them to this lamp.
    this._profile = null;
    this._command = null;
    await this._loadProfile();
    const order = this._order();
    const firstOpen = order.find((i) => !this._profile.cells[i].calibrated);
    this._index = firstOpen ?? order[0] ?? 0;
    this._loadCell();
  }

  async _loadProfile() {
    this._profile = await this._ws("profile", { entry_id: this._entryId });
    const summary = this._entries.find((e) => e.entry_id === this._entryId);
    if (summary) Object.assign(summary, { calibrated: this._profile.calibrated, total: this._profile.total });
  }

  async _goto(index, show = this._autoShow) {
    if (!this._profile) return;
    const count = this._profile.cells.length;
    this._index = ((index % count) + count) % count;
    this._loadCell();
    this._message = "";
    this._render();
    if (show) {
      await this._showTarget();
      await this._preview(true);
    }
  }

  // The cell's command and the mode it is edited in (a white can use the colour LEDs).
  _loadCell() {
    const cell = this._cell;
    this._mode = cell ? cell.mode : null;
    this._command = cell ? structuredClone(cell.command) : null;
  }

  // The colour mode a white cell can switch to, if it has one.
  _colourMode(cell) {
    return cell && cell.kind === "white" && cell.modes && cell.modes.length > 1
      ? cell.modes.find((m) => m !== "color_temp") || null
      : null;
  }

  _setColourMode(on) {
    const cell = this._cell;
    const colour = this._colourMode(cell);
    if (!colour) return;
    this._mode = on ? colour : "color_temp";
    this._command = structuredClone(cell.commands[this._mode]);
    this._render();
    this._preview(true);
  }

  _colourToggle(cell) {
    const colour = this._colourMode(cell);
    if (!colour) return "";
    const choice = this._entry && this._entry.white_color;
    const preset =
      cell.default_mode === colour
        ? choice === "always"
          ? "preset: colour LEDs for every white (lamp option)"
          : "preset: colour LEDs below the brightness floor (lamp option)"
        : "preset: colour temperature (lamp option)";
    return `<label class="toggle"><input type="checkbox" id="colourmode" ${this._mode === colour ? "checked" : ""}>
      Calibrate in colour mode <span class="hint">(${esc(colour)} channels, can go dimmer than the floor; ${esc(preset)})</span></label>`;
  }

  async _showTarget() {
    if (!this._reference || !this._cell) return;
    try {
      await this._ws("show_target", { entity_id: this._reference, key: this._cell.key });
    } catch (err) {
      this._flash(`Reference: ${err.message || err}`);
    }
  }

  _schedulePreview() {
    clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(() => this._preview(), 150);
  }

  async _preview(now = false) {
    if (now) clearTimeout(this._previewTimer);
    if (!this._command) return;
    try {
      await this._ws("preview", { entry_id: this._entryId, command: this._command });
    } catch (err) {
      this._flash(`Preview: ${err.message || err}`);
    }
  }

  async _save() {
    const cell = this._cell;
    try {
      const mode = this._colourMode(cell) ? { mode: this._mode } : {};
      await this._ws("cell/set", { entry_id: this._entryId, key: cell.key, command: this._command, ...mode });
      if (this._camUsed === cell.key) {
        this._camUsed = null;
        await this._recordCamera();
      }
      await this._loadProfile();
      this._flash(`Saved ${this._label(cell)}.`);
      await this._step(1);
    } catch (err) {
      this._flash(`Not saved: ${err.message || err}`);
    }
  }

  async _copyModel(key) {
    try {
      const res = await this._ws("cell/copy_model", { entry_id: this._entryId, key });
      await this._loadProfile();
      await this._goto(this._index, false);
      this._flash(`Copied ${res.copied} cell${res.copied === 1 ? "" : "s"} from the model profile.`);
    } catch (err) {
      this._flash(`Not copied: ${err.message || err}`);
    }
  }

  async _reset(all = false) {
    if (all && !confirm("Forget every calibrated cell of this lamp?")) return;
    const key = all ? "*" : this._cell.key;
    try {
      await this._ws("cell/reset", { entry_id: this._entryId, key });
      await this._loadProfile();
      await this._goto(this._index);
      this._flash(all ? "All cells reset." : "Cell reset to its default.");
    } catch (err) {
      this._flash(`Not reset: ${err.message || err}`);
    }
  }

  // Phone browsers and the companion app ignore blob downloads: sign the HTTP
  // path and follow it (as Home Assistant does for backups); blob as fallback.
  async _downloadSigned(path, filename, getData) {
    let signed = null;
    try {
      signed = (await this._hass.callWS({ type: "auth/sign_path", path, expires: 60 })).path;
    } catch (err) {
      signed = null;
    }
    if (signed) {
      const a = document.createElement("a");
      a.href = signed;
      a.download = filename;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    download(filename, await getData());
  }

  // Library, browser sections and groups; absent until Home Assistant has
  // loaded a version with them (the panel still works without).
  async _loadLibrary() {
    try {
      this._browse = await this._ws("profiles/browse");
    } catch (err) {
      this._browse = null;
    }
    try {
      this._groups = await this._ws("groups");
    } catch (err) {
      this._groups = null;
    }
    try {
      this._github = await this._ws("github/status");
    } catch (err) {
      this._github = null;
    }
  }

  _exportArgs() {
    const out = {};
    for (const key of ["make", "model", "name"]) {
      const v = String(this[`_${key}`] || "").trim();
      if (v) out[key] = v;
    }
    return out;
  }

  async _export() {
    const args = this._exportArgs();
    const query = new URLSearchParams(args).toString();
    try {
      await this._downloadSigned(`/api/light_match/export/${this._entryId}${query ? `?${query}` : ""}`, fileName(args.name), async () =>
        (await this._ws("profile/export", { entry_id: this._entryId, ...args })).profile
      );
    } catch (err) {
      this._flash(`Export failed: ${err.message || err}`);
    }
  }

  async _showJson(profile) {
    const text = JSON.stringify(profile, null, 2) + "\n";
    try {
      await navigator.clipboard.writeText(text);
      this._jsonText = "";
      this._render();
      this._flash("Profile JSON copied to the clipboard.");
      return;
    } catch (err) {
      // no clipboard (plain http, some WebViews): show it to copy by hand
    }
    this._jsonText = text;
    this._render();
    const area = this.shadowRoot.querySelector("#jsonout");
    if (area) {
      area.focus();
      area.select();
    }
    this._flash("Copy the JSON below (the clipboard is not available here).");
  }

  async _copyJson() {
    try {
      const res = await this._ws("profile/export", { entry_id: this._entryId, ...this._exportArgs() });
      await this._showJson(res.profile);
    } catch (err) {
      this._flash(`Copy failed: ${err.message || err}`);
    }
  }

  async _saveToLibrary() {
    try {
      const res = await this._ws("library/save", { entry_id: this._entryId, ...this._exportArgs() });
      await this._loadLibrary();
      this._name = autoName(this._make, this._model);
      this._nameEdited = false;
      this._render();
      this._flash(`Saved to My calibrations as ${res.profile.name}.`);
    } catch (err) {
      this._flash(`Not saved: ${err.message || err}`);
    }
  }

  _targetIds() {
    return [...this._targets].filter((id) => this._entries.some((e) => e.entry_id === id));
  }

  _title(entryId) {
    const e = this._entries.find((x) => x.entry_id === entryId);
    return e ? e.title : entryId;
  }

  // Apply a profile (source: {profile} | {from_entry_id} | {library_id} | {db_id})
  // to every chosen lamp, each converted for its own capabilities.
  async _apply(source, label) {
    const ids = this._targetIds();
    if (!ids.length) {
      this._flash("Choose at least one lamp to apply to.");
      return false;
    }
    const merge = Boolean(this._merge);
    if (!merge && !confirm(`Replace every calibrated cell of ${ids.map((id) => this._title(id)).join(", ")} with ${label}?`)) return false;
    try {
      const res = await this._ws("profile/apply", { entry_ids: ids, merge, ...source });
      this._applyResults = { label, results: res.results };
      await this._reload();
      await this._goto(this._index, false);
      const ok = res.results.filter((r) => !r.error).length;
      this._flash(`Applied to ${ok} of ${res.results.length} lamp${res.results.length === 1 ? "" : "s"}.`);
      return true;
    } catch (err) {
      this._flash(`Not applied: ${err.message || err}`);
      return false;
    }
  }

  async _copyFrom() {
    const from = this._copyFromId;
    if (!this._entries.some((e) => e.entry_id === from)) return;
    await this._apply({ from_entry_id: from }, `the calibration of ${this._title(from)}`);
  }

  _targetPicker() {
    const box = (id, label, checked, extra = "") =>
      `<label class="check"><input type="checkbox" ${extra} ${checked ? "checked" : ""}> ${esc(label)}</label>`;
    const lamps = this._entries
      .map((e) => box(e.entry_id, e.title, this._targets.has(e.entry_id), `data-target="${esc(e.entry_id)}"`))
      .join("");
    const groups = this._groups ? [...this._groups.auto, ...this._groups.manual] : [];
    const groupBoxes = groups
      .map((g) => {
        const ids = g.entry_ids.filter((id) => this._entries.some((e) => e.entry_id === id));
        if (!ids.length) return "";
        const all = ids.every((id) => this._targets.has(id));
        return box(g.id, `${g.name} (${ids.length}${g.auto ? ", same make and model" : ""})`, all, `data-group="${esc(g.id)}"`);
      })
      .join("");
    return `<div class="targets">
        <p class="meta">Apply to</p>
        <div class="checks">${lamps}</div>
        ${groupBoxes ? `<p class="meta">Groups</p><div class="checks">${groupBoxes}</div>` : ""}
        <label class="check"><input type="checkbox" id="merge" ${this._merge ? "checked" : ""}> merge with the lamps' existing cells (otherwise replace them)</label>
      </div>`;
  }

  _readOnlyBox() {
    const p = this._readOnly;
    if (!p) return "";
    const cells = p.cells && typeof p.cells === "object" ? Object.keys(p.cells).length : 0;
    return `<div class="readonly">
      <p><b>${esc(p.name || "Profile")}</b> <span class="meta">${esc([p.make, p.model].filter(Boolean).join(" "))} · ${cells} cells · format ${formatOf(p)}${p.app_version ? ` · written by Light Match ${esc(p.app_version)}` : ""}</span></p>
      ${typeof p.notes === "string" && p.notes ? `<p class="note">${esc(p.notes)}</p>` : ""}
      <p class="bad">Made by a newer Light Match: update Light Match to use this profile. It is shown here but not applied.</p>
      <a href="#" id="readonlyclose">Close</a>
    </div>`;
  }

  _applyResultsList() {
    const r = this._applyResults;
    if (!r) return "";
    return `<p class="meta">Applied ${esc(r.label)}:</p><ul class="results">${r.results
      .map((x) => `<li>${esc(x.title || x.entry_id)}: ${x.error ? `<span class="bad">not changed (${esc(x.error)})</span>` : `${x.imported} cells, ${x.skipped} skipped`}</li>`)
      .join("")}</ul>`;
  }

  _filesCard() {
    const lamps = this._entries;
    if (!lamps.some((e) => e.entry_id === this._copyFromId)) {
      const other = lamps.find((e) => e.entry_id !== this._entryId);
      this._copyFromId = other ? other.entry_id : null;
    }
    const lib = Boolean(this._browse);
    return `<div class="card files">
      <h2>Export and save</h2>
      <div class="pickers">
        <label>Make<input id="make" value="${esc(this._make || "")}" maxlength="100" placeholder="manufacturer"></label>
        <label>Model<input id="model" value="${esc(this._model || "")}" maxlength="100" placeholder="model"></label>
      </div>
      <label>Profile name<input id="pname" value="${esc(this._name || "")}" maxlength="120"></label>
      <div class="links">
        <a href="#" id="export">Export profile</a> ·
        <a href="#" id="copyjson">Copy JSON</a> ·
        <a href="#" id="share">Share profile</a>${lib ? ` · <a href="#" id="savelib">Save to my library</a>` : ""}
      </div>
      ${this._jsonText ? `<textarea id="jsonout" readonly rows="8">${esc(this._jsonText)}</textarea>` : ""}
      <h2 class="sub">Import and copy</h2>
      ${lib ? this._targetPicker() : `<p class="meta">Applies to this lamp. Restart Home Assistant to apply to several lamps.</p><label class="check"><input type="checkbox" id="merge" ${this._merge ? "checked" : ""}> merge with existing cells</label>`}
      <div class="links">
        <label class="file">Import profile file <input type="file" id="import" accept=".json,application/json"></label> ·
        <a href="#" id="pastetoggle">Paste JSON</a>
        ${lib ? `<label class="check"><input type="checkbox" id="keeplib" ${this._keepLib ? "checked" : ""}> also save imported profiles to my library</label>` : ""}
      </div>
      ${
        this._pasteOpen
          ? `<textarea id="jsonin" rows="8" placeholder="Paste an exported Light Match profile here">${esc(this._pasteText || "")}</textarea>
        <div class="buttons"><button id="pastego" class="primary">Import</button></div>`
          : ""
      }
      ${
        lib && lamps.length > 1
          ? `<div class="copyfrom">
        <label>Copy calibration from<select id="copyfrom">${lamps
          .map((e) => `<option value="${esc(e.entry_id)}" ${e.entry_id === this._copyFromId ? "selected" : ""}>${esc(e.title)}</option>`)
          .join("")}</select></label>
        <button id="copygo">Copy</button>
      </div>`
          : ""
      }
      ${this._readOnlyBox()}
      ${this._applyResultsList()}
      <p class="message">${esc(this._message)}</p>
    </div>`;
  }

  _matches(item) {
    const q = this._filter.trim().toLowerCase();
    if (!q) return true;
    const hay = [item.name, item.make, item.model, ...(item.models || []), item.id].filter(Boolean).join(" ").toLowerCase();
    return q.split(/\s+/).every((w) => hay.includes(w));
  }

  _section(title, hint, items, row) {
    const shown = items.filter((i) => this._matches(i));
    const LIMIT = 30;
    return `<h3>${esc(title)} <small>${shown.length}${shown.length !== items.length ? ` of ${items.length}` : ""}</small></h3>
      <p class="hint">${hint}</p>
      ${shown.length ? `<ul class="plist">${shown.slice(0, LIMIT).map(row).join("")}</ul>` : `<p class="meta">None${items.length ? " match the filter" : ""}.</p>`}
      ${shown.length > LIMIT ? `<p class="meta">${shown.length - LIMIT} more: type in the filter to narrow.</p>` : ""}`;
  }

  _libraryCard() {
    const b = this._browse;
    const what = (i) => [i.make, i.model].filter(Boolean).join(" ");
    const badges = (i) =>
      `${i.good_practice ? ` <span class="badge">good practice</span>` : ""}${i.read_only ? ` <span class="badge old">newer format, read-only</span>` : ""}`;
    const note = (i) => (typeof i.notes === "string" && i.notes ? `<span class="note">${esc(i.notes)}</span>` : "");
    const mine = (i) => `<li><b>${esc(i.name)}</b>${badges(i)} <span class="meta">${esc(what(i))}${what(i) ? " · " : ""}${i.cells} cells · ${esc(i.date || "")}${i.source ? ` · from ${esc(i.source)}` : ""}${i.format_version ? ` · format ${Number(i.format_version)}` : ""}</span>${note(i)}
        <span class="acts">${i.read_only ? `<span class="bad">Update Light Match to use this profile.</span> · ` : `<a href="#" data-lib-apply="${esc(i.id)}">Apply to chosen lamps</a> · `}<a href="#" data-lib-export="${esc(i.id)}">Export</a> · <a href="#" data-lib-json="${esc(i.id)}">Copy JSON</a> · <a href="#" data-lib-rename="${esc(i.id)}">Rename</a> · <a href="#" data-lib-delete="${esc(i.id)}">Delete</a>${i.convertible ? ` · <a href="#" data-lib-convert="${esc(i.id)}">Convert to the current format</a>` : ""}</span></li>`;
    const gh = this._github && this._github.enabled && this._github.signed_in;
    const rate = (i) =>
      gh && i.discussion && !i.read_only
        ? ` · <a href="#" data-rate-up="${esc(i.id)}" title="Thumbs up on GitHub">&#128077;</a> <a href="#" data-rate-down="${esc(i.id)}" title="Thumbs down on GitHub">&#128078;</a>`
        : "";
    const db = (i) => `<li><b>${esc(i.name)}</b>${badges(i)} <span class="meta">${esc(i.make || "")} ${esc((i.models || []).join(", "))} · ${i.cells} cells · ${esc(METHOD_LABEL[i.method] || i.method || "")}${i.verified ? ", verified" : ""}${i.origin === "online" ? ", online" : ""}</span>${note(i)}
        <span class="acts">${i.read_only ? `<span class="bad">Update Light Match to use this profile.</span>` : i.cells ? `<a href="#" data-db-apply="${esc(i.id)}">Apply to chosen lamps</a>` : ""}${rate(i)}${i.discussion ? ` · <a href="${esc(i.discussion)}" target="_blank" rel="noopener">Discussion</a>` : ""}</span></li>`;
    return `<div class="card">
      <h2>Profiles</h2>
      <label>Filter by make or model<input id="filter" value="${esc(this._filter)}" placeholder="e.g. wiz, hue, ESP01"></label>
      ${this._section("My calibrations", "Your own saved calibrations, kept on this Home Assistant.", b.mine, mine)}
      ${this._section("Built-in", "Calibrated profiles shipped with Light Match.", b.builtin, db)}
      ${this._section("Community", "Imported public lamp data and profiles from the online database.", b.community, db)}
      <p class="message">${esc(this._message)}</p>
    </div>`;
  }

  _groupsCard() {
    const g = this._groups;
    const names = (ids) => ids.map((id) => this._title(id)).join(", ") || "no lamps";
    const manual = g.manual
      .map((x) => `<li><b>${esc(x.name)}</b> <span class="meta">${esc(names(x.entry_ids))}</span>
        <span class="acts"><a href="#" data-grp-set="${esc(x.id)}">Set to the chosen lamps</a> · <a href="#" data-grp-rename="${esc(x.id)}">Rename</a> · <a href="#" data-grp-delete="${esc(x.id)}">Delete</a></span></li>`)
      .join("");
    const auto = g.auto.map((x) => `<li><b>${esc(x.name)}</b> <span class="meta">${esc(names(x.entry_ids))}</span></li>`).join("");
    return `<div class="card">
      <h2>Lamp groups</h2>
      <p class="hint">Groups pick several lamps at once under "Apply to". Lamps of the same make and model are grouped automatically, from the device registry, and the groups update by themselves.</p>
      ${auto ? `<h3>Same make and model</h3><ul class="plist">${auto}</ul>` : ""}
      <h3>My groups</h3>
      ${manual ? `<ul class="plist">${manual}</ul>` : `<p class="meta">None yet.</p>`}
      <div class="copyfrom">
        <label>New group from the chosen lamps<input id="grpname" maxlength="60" placeholder="group name"></label>
        <button id="grpadd">Create</button>
      </div>
    </div>`;
  }

  async _libAction(kind, id) {
    try {
      if (kind === "apply") {
        const item = this._browse.mine.find((i) => i.id === id);
        await this._apply({ library_id: id }, `the saved profile ${item ? item.name : id}`);
      } else if (kind === "db") {
        const item = [...this._browse.builtin, ...this._browse.community].find((i) => i.id === id);
        await this._apply({ db_id: id }, `the profile ${item ? item.name : id}`);
      } else if (kind === "export") {
        const item = this._browse.mine.find((i) => i.id === id);
        await this._downloadSigned(`/api/light_match/library/${id}`, fileName(item && item.name), async () =>
          (await this._ws("library/get", { item_id: id })).profile
        );
      } else if (kind === "json") {
        await this._showJson((await this._ws("library/get", { item_id: id })).profile);
      } else if (kind === "rename") {
        const item = this._browse.mine.find((i) => i.id === id);
        const name = prompt("New name:", item ? item.name : "");
        if (!name || !name.trim()) return;
        await this._ws("library/rename", { item_id: id, name: name.trim() });
        await this._loadLibrary();
        this._render();
      } else if (kind === "convert") {
        const res = await this._ws("library/convert", { item_id: id });
        await this._loadLibrary();
        this._render();
        this._flash(`${res.profile.name} now uses format ${res.profile.format_version}.`);
      } else if (kind === "up" || kind === "down") {
        await this._ws("github/react", { profile_id: id, up: kind === "up" });
        this._flash(`Your ${kind === "up" ? "thumbs up" : "thumbs down"} was added on GitHub. The rating shown here updates with the next index.`);
      } else if (kind === "delete") {
        const item = this._browse.mine.find((i) => i.id === id);
        if (!confirm(`Delete ${item ? item.name : "this profile"} from My calibrations? Lamps keep their cells.`)) return;
        await this._ws("library/delete", { item_id: id });
        await this._loadLibrary();
        this._render();
      }
    } catch (err) {
      this._flash(`Not done: ${err.message || err}`);
    }
  }

  async _groupAction(kind, id) {
    try {
      const group = this._groups.manual.find((x) => x.id === id);
      if (kind === "add") {
        const name = String(this.shadowRoot.querySelector("#grpname")?.value || "").trim();
        if (!name) return this._flash("Give the group a name.");
        this._groups = await this._ws("groups/set", { name, entry_ids: this._targetIds() });
      } else if (kind === "set" && group) {
        this._groups = await this._ws("groups/set", { group_id: id, name: group.name, entry_ids: this._targetIds() });
      } else if (kind === "rename" && group) {
        const name = prompt("New group name:", group.name);
        if (!name || !name.trim()) return;
        this._groups = await this._ws("groups/set", { group_id: id, name: name.trim(), entry_ids: group.entry_ids });
      } else if (kind === "delete" && group) {
        if (!confirm(`Delete the group ${group.name}? The lamps stay as they are.`)) return;
        this._groups = await this._ws("groups/delete", { group_id: id });
      }
      this._render();
    } catch (err) {
      this._flash(`Not done: ${err.message || err}`);
    }
  }

  _shareCard() {
    const nick = esc(storageGet("light_match_nickname"));
    const gh = esc(storageGet("light_match_github"));
    const r = this._shareResult;
    let result = "";
    if (r) {
      const where = r.target === "lm-ref-1"
        ? "Calibrated against a reference lamp (Hue gamut C), so it can go into the shared database."
        : "<b>Calibrated against a lamp of your own (target \"house\")</b>: it works in your home, but the database only takes profiles matched to a reference lamp (a Hue colour lamp with gamut C). Choose such a lamp as the reference and calibrate again to share it.";
      result = `<p class="meta">${r.cells} cells · ${where}</p>
        <p class="meta">${r.json_in_url ? "The profile is filled into the issue." : `The profile is too long for the link: attach the downloaded file ${esc(r.filename)} to the issue.`}</p>
        <div class="buttons"><a class="button primary" href="${esc(r.url)}" target="_blank" rel="noopener">Open the GitHub issue</a></div>`;
    }
    return `<div class="card">
      <h2>Share this profile</h2>
      <p class="hint">Creates the profile file with your own cells and the lamp's make and model, and opens a prefilled GitHub issue to add it to the lamp database. Nothing is sent until you submit the issue on GitHub yourself.</p>
      <div class="pickers">
        <label>Nickname (optional, <b>public</b>)<input id="nick" value="${nick}" maxlength="40" placeholder="how to credit you"></label>
        <label>GitHub name (optional, public)<input id="gh" value="${gh}" maxlength="39"></label>
      </div>
      <label>Notes (optional, public)<input id="notes" maxlength="300" placeholder="e.g. bulb bought 2024, compared in daylight"></label>
      <p class="meta">Your nickname is stored in the file and shown with the profile. Do not use your real name or email unless you want them public. Profiles are shared under CC BY 4.0: submitting one means you agree to that licence.</p>
      <div class="buttons"><button id="sharego" class="primary">Create profile</button><button id="shareclose">Close</button></div>
      ${result}
    </div>`;
  }

  async _share() {
    const $ = (sel) => this.shadowRoot.querySelector(sel);
    const nickname = $("#nick").value.trim();
    const github = $("#gh").value.trim();
    const notes = $("#notes").value.trim();
    storageSet("light_match_nickname", nickname);
    storageSet("light_match_github", github);
    try {
      const res = await this._ws("profile/share", {
        entry_id: this._entryId,
        nickname,
        github,
        notes,
        reference: this._reference || null,
      });
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries({ nickname, github, notes, reference: this._reference || "" })) {
        if (value) query.set(key, value);
      }
      const qs = query.toString();
      await this._downloadSigned(`/api/light_match/share/${this._entryId}${qs ? `?${qs}` : ""}`, res.filename, async () => res.profile);
      this._shareResult = res;
      this._render();
    } catch (err) {
      this._flash(`Share failed: ${err.message || err}`);
    }
  }

  async _import(file, merge) {
    let text;
    try {
      text = await file.text();
    } catch (err) {
      this._flash(`Import failed: ${err.message || err}`);
      return;
    }
    await this._importText(text, merge);
  }

  async _importText(text, merge) {
    let profile;
    try {
      profile = JSON.parse(text);
    } catch (err) {
      this._flash(`Import failed: not JSON (${err.message || err})`);
      return;
    }
    const supported = this._entry && this._entry.format_version;
    if (supported && formatOf(profile) > supported) {
      this._readOnly = profile;
      try {
        if (this._keepLib && this._browse) {
          await this._ws("library/save", { profile });
          await this._loadLibrary();
        }
      } catch (err) {
        // shown anyway
      }
      this._render();
      this._flash("This profile is from a newer Light Match: shown, not applied.");
      return;
    }
    try {
      if (this._keepLib && this._browse) {
        await this._ws("library/save", { profile });
        await this._loadLibrary();
      }
      let done;
      if (this._browse) {
        done = await this._apply({ profile }, `the imported profile${profile && profile.name ? ` ${profile.name}` : ""}`);
      } else {
        const res = await this._ws("profile/import", { entry_id: this._entryId, profile, merge });
        await this._loadProfile();
        await this._goto(this._index, false);
        this._flash(`Imported ${res.imported} cells, skipped ${res.skipped}.`);
        done = true;
      }
      if (done) {
        this._pasteText = "";
        this._pasteOpen = false;
        this._render();
      }
    } catch (err) {
      this._flash(`Import failed: ${err.message || err}`);
    }
  }

  _flash(text) {
    this._message = text;
    this.shadowRoot.querySelectorAll(".message").forEach((el) => (el.textContent = text));
  }

  _label(cell) {
    const name = cell.kind === "white" ? `White ${cell.kelvin} K` : cell.name[0].toUpperCase() + cell.name.slice(1);
    return `${name} at ${cell.brightness} %`;
  }

  _targetCss(cell) {
    if (cell.target && cell.target.xy) return xyToCss(cell.target.xy, cell.target.relative_output ?? 1, this._screenFloor / 100);
    return this._swatch(cell);
  }

  _fullScreen() {
    const cell = this._cell;
    if (!cell) return;
    this._overlay(this._targetCss(cell), `${this._label(cell)} · tap or go back to close`);
  }

  // A full-screen colour patch. Back (Android, browser), Esc, leaving full
  // screen and a tap all close it; it adds one history entry so Back closes
  // the patch instead of leaving the panel. onClose(tapped) runs once.
  // Returns the patch element; _render puts it back after a re-render.
  _overlay(background, text, onClose) {
    if (this._closeOverlay) this._closeOverlay("replaced");
    const div = document.createElement("div");
    div.className = "fullscreen";
    div.style.background = background;
    div.innerHTML = `<span>${esc(text)}</span>`;
    let closed = false;
    let pushed = false;
    const close = (how) => {
      if (closed) return;
      closed = true;
      this._closeOverlay = null;
      this._overlayEl = null;
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("fullscreenchange", onFullscreen);
      document.removeEventListener("keydown", onKey);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      div.remove();
      if (pushed && how !== "back" && history.state && history.state.lightMatchOverlay) history.back();
      if (onClose) onClose(how === "tap");
    };
    const onPop = () => close("back");
    const onFullscreen = () => {
      if (!document.fullscreenElement) close("fullscreen");
    };
    const onKey = (e) => {
      if (e.key === "Escape") close("escape");
    };
    try {
      history.pushState({ ...(history.state || {}), lightMatchOverlay: true }, "");
      pushed = true;
    } catch (err) {
      // no history (embedded view): tap and Esc still close
    }
    window.addEventListener("popstate", onPop);
    document.addEventListener("keydown", onKey);
    div.addEventListener("click", () => close("tap"));
    this._closeOverlay = close;
    this._overlayEl = div;
    this.shadowRoot.appendChild(div);
    if (div.requestFullscreen) {
      div
        .requestFullscreen()
        .then(() => {
          // closed before full screen came on: removing the patch already left it
          if (!closed) document.addEventListener("fullscreenchange", onFullscreen);
        })
        .catch(() => {});
    }
    return div;
  }

  // The neutral white at 100 % the screen is matched to.
  _matchCell() {
    const cells = (this._profile && this._profile.cells) || [];
    const whites = cells.filter((c) => c.kind === "white" && c.brightness === 100).sort((a, b) => b.kelvin - a.kelvin);
    return whites.find((c) => c.kelvin === 6500) || whites[0] || cells.find((c) => c.brightness === 100) || null;
  }

  async _matchScreen() {
    const cell = this._matchCell();
    try {
      if (cell && this._reference) await this._ws("show_target", { entity_id: this._reference, key: cell.key });
      else if (cell) await this._ws("preview", { entry_id: this._entryId, command: cell.command });
    } catch (err) {
      this._flash(`The lamp did not answer: ${err.message || err}`);
    }
    const lamp = this._reference ? "the reference lamp" : "the lamp";
    this._overlay(
      "rgb(255, 255, 255)",
      `Set the screen brightness so this white matches ${lamp} at 100 % (auto-brightness off), then tap. Keep it there while you calibrate.`,
      (tapped) => {
        if (!tapped) return;
        this._cal = { ...(this._cal || {}), screen_matched: true };
        this._saveCalibration("Screen matched to the lamp. Keep the screen brightness there for this session.");
      }
    );
  }

  // ---- Noise killer ----------------------------------------------------------

  _avoidLoad(entry) {
    const a = entry.avoid || {};
    this._avoidDraft = {
      brightness: formatRanges(a.brightness),
      kelvin: formatRanges(a.kelvin),
      hue: formatRanges(a.hue),
      min_sat: a.min_sat ? String(a.min_sat) : "",
    };
    this._avoidError = "";
  }

  _noiseCard() {
    const entry = this._entry;
    if (!entry || !("avoid" in entry)) return "";
    const d = this._avoidDraft || {};
    const a = entry.avoid || {};
    const count = ["brightness", "kelvin", "hue"].reduce((n, k) => n + (a[k] ? a[k].length : 0), 0);
    const sw = this._sweepCfg || (this._sweepCfg = { kind: "brightness", from: 1, to: 20, step: 1, at: 50, secs: 1.5 });
    const running = Boolean(this._sweepTimer);
    const field = (id, label, value, placeholder) =>
      `<label>${esc(label)}<input id="${id}" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`;
    const num = (id, label, value, min, max, step) =>
      `<label>${esc(label)}<input type="number" id="${id}" value="${value}" min="${min}" max="${max}" step="${step}"></label>`;
    return `<details class="noise" ${this._noiseOpen ? "open" : ""}>
        <summary>Noise killer${count ? ` <span class="badge">${count} range${count > 1 ? "s" : ""}</span>` : ""}</summary>
        <p class="hint">Some lamps buzz or whine at certain brightness levels or colours. List the ranges to keep this lamp out of: a command that would land inside one is moved to the nearest value just outside it (brightness never goes to off; a range from 1 % moves up). The ranges apply to what is sent to the real lamp after calibration; the twin still shows what was asked for. Fades are done by the lamp itself and can pass through a range. Calibration previews here are not changed.</p>
        <div class="pickers">
          ${field("avbright", "Brightness of the lamp (%)", d.brightness, "e.g. 1-8, 40-45")}
          ${entry.modes.white === "color_temp" ? field("avkelvin", "Colour temperature (K)", d.kelvin, "e.g. 2700-2900") : ""}
          ${entry.modes.color ? field("avhue", "Hue (degrees)", d.hue, "e.g. 350-10, 200-220") : ""}
          ${entry.modes.color ? field("avsat", "Hue ranges only from saturation (%)", d.min_sat, "0") : ""}
        </div>
        <div class="buttons left"><button id="avsave">Save ranges</button>${this._avoidError ? `<span class="bad">${esc(this._avoidError)}</span>` : ""}</div>
        <h3>Find the noisy spots <small>sends raw values straight to the real lamp, ranges not applied</small></h3>
        <div class="pickers">
          <label>Sweep<select id="swkind">${[["brightness", "Brightness (%)"], ...(entry.modes.white === "color_temp" ? [["kelvin", "Colour temperature (K)"]] : []), ...(entry.modes.color ? [["hue", "Hue (degrees)"]] : [])]
            .map(([k, v]) => `<option value="${k}" ${sw.kind === k ? "selected" : ""}>${esc(v)}</option>`)
            .join("")}</select></label>
          ${num("swfrom", "From", sw.from, 0, 12000, "any")}
          ${num("swto", "To", sw.to, 0, 12000, "any")}
          ${num("swstep", "Step", sw.step, 0.1, 1000, "any")}
          ${sw.kind !== "brightness" ? num("swat", "At brightness (%)", sw.at, 1, 100, 1) : ""}
          ${num("swsecs", "Seconds per step", sw.secs, 0.3, 30, 0.1)}
        </div>
        <div class="buttons left">
          <button id="swstart" ${running ? "disabled" : ""}>Start</button>
          <button id="swstop" ${running ? "" : "disabled"}>Stop</button>
          <button id="swmark" ${this._sweepValue === undefined ? "disabled" : ""}>Noisy here</button>
          <span class="meta" id="swnow">${this._sweepValue === undefined ? "" : esc(this._sweepLabel())}</span>
        </div>
        <p class="hint">Listen while it steps; press Noisy here to add the current value to the ranges above (next steps join the same range), then Save ranges.</p>
      </details>`;
  }

  _avoidRead() {
    const $ = (sel) => this.shadowRoot.querySelector(sel);
    for (const [id, key] of [["#avbright", "brightness"], ["#avkelvin", "kelvin"], ["#avhue", "hue"], ["#avsat", "min_sat"]]) {
      if ($(id)) this._avoidDraft[key] = $(id).value;
    }
  }

  async _avoidSave() {
    this._avoidRead();
    const d = this._avoidDraft;
    const avoid = {};
    for (const kind of ["brightness", "kelvin", "hue"]) {
      const { ranges, error } = parseRanges(d[kind], kind);
      if (error) {
        this._avoidError = `${kind}: ${error}`;
        this._render();
        return;
      }
      if (ranges.length) avoid[kind] = ranges;
    }
    const sat = Number(d.min_sat || 0);
    if (Number.isNaN(sat) || sat < 0 || sat > 100) {
      this._avoidError = "saturation: use 0-100";
      this._render();
      return;
    }
    if (avoid.hue && sat) avoid.min_sat = sat;
    try {
      const res = await this._ws("avoid/set", { entry_id: this._entryId, avoid });
      const entry = this._entry;
      if (entry) entry.avoid = res.avoid;
      this._avoidLoad({ avoid: res.avoid });
      this._render();
      this._flash("Noise killer ranges saved.");
    } catch (err) {
      this._avoidError = err.message || String(err);
      this._render();
    }
  }

  _sweepRead() {
    const $ = (sel) => this.shadowRoot.querySelector(sel);
    const cfg = this._sweepCfg;
    const n = (id, fallback) => {
      const v = $(id) ? Number($(id).value) : NaN;
      return Number.isFinite(v) ? v : fallback;
    };
    if ($("#swkind")) cfg.kind = $("#swkind").value;
    cfg.from = n("#swfrom", cfg.from);
    cfg.to = n("#swto", cfg.to);
    cfg.step = Math.max(0.1, n("#swstep", cfg.step));
    cfg.at = Math.max(1, Math.min(100, n("#swat", cfg.at)));
    cfg.secs = Math.max(0.3, n("#swsecs", cfg.secs));
  }

  _sweepLabel() {
    const unit = { brightness: " %", kelvin: " K", hue: "°" }[this._sweepKind] || "";
    return `now: ${this._sweepValue}${unit}`;
  }

  // The raw command for one sweep value: brightness alone, or a white / colour at a brightness.
  _sweepCommand(kind, value, at) {
    const pct = (p) => Math.max(1, Math.min(255, Math.round((p * 255) / 100)));
    if (kind === "brightness") return { brightness: pct(value) };
    if (kind === "kelvin") return { brightness: pct(at), color_temp_kelvin: Math.round(value) };
    return { brightness: pct(at), hs_color: [((value % 360) + 360) % 360, 100] };
  }

  _sweepStart() {
    this._avoidRead();
    this._sweepRead();
    this._sweepStop();
    const cfg = { ...this._sweepCfg };
    const [lo, hi] = AVOID_LIMITS[cfg.kind];
    let to = cfg.to;
    if (cfg.kind === "hue" && to < cfg.from) to += 360; // wrap through red
    const values = [];
    for (let v = cfg.from; v <= to + 1e-9 && values.length < 2000; v += cfg.step) {
      const value = Math.round(v * 10) / 10;
      values.push(cfg.kind === "hue" ? value % 360 : Math.max(lo, Math.min(hi, value)));
    }
    if (!values.length) return this._flash("Nothing to sweep: From must be below To.");
    this._sweepKind = cfg.kind;
    this._sweepStepSize = cfg.step;
    let i = 0;
    const tick = async () => {
      if (i >= values.length) return this._sweepStop(true);
      this._sweepValue = values[i++];
      const now = this.shadowRoot.querySelector("#swnow");
      if (now) now.textContent = this._sweepLabel();
      try {
        await this._ws("preview", { entry_id: this._entryId, command: this._sweepCommand(cfg.kind, this._sweepValue, cfg.at), transition: 0 });
      } catch (err) {
        this._flash(`Sweep stopped: ${err.message || err}`);
        return this._sweepStop(true);
      }
    };
    this._sweepTimer = setInterval(tick, cfg.secs * 1000);
    tick();
    this._render();
  }

  _sweepStop(render = false) {
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._sweepTimer = null;
    if (render) this._render();
  }

  _sweepMark() {
    if (this._sweepValue === undefined) return;
    this._avoidRead();
    const key = this._sweepKind;
    this._avoidDraft[key] = markNoisy(this._avoidDraft[key], this._sweepValue, this._sweepStepSize || 1, key);
    const input = this.shadowRoot.querySelector({ brightness: "#avbright", kelvin: "#avkelvin", hue: "#avhue" }[key]);
    if (input) input.value = this._avoidDraft[key];
  }

  _conditionsCard() {
    const entry = this._entry;
    if (!entry || !("calibration" in entry)) return "";
    const cal = this._cal || {};
    const notes = this._notes || "";
    const device = cal.reference_device ?? guessDevice(typeof navigator !== "undefined" ? navigator.userAgent : "", this._uaHint);
    return `<details class="conditions" ${this._condOpen ? "open" : ""}>
        <summary>Screen and calibration details${cal.screen_conditions_confirmed ? ` <span class="badge">good practice</span>` : ""}</summary>
        <p class="hint">For a fair screen swatch use a screen with good colour rendering, preferably AMOLED, with colour mode Natural or sRGB (not Vivid), night mode and blue-light filter off, enhanced contrast, adaptive colour, True Tone and eye comfort off, and HDR boost off. Then match the screen brightness to the lamp at 100 % with auto-brightness off, and keep it there for the whole session.</p>
        <div class="buttons left"><button id="matchscreen">Match screen to lamp</button>${cal.screen_matched ? `<span class="meta">matched</span>` : ""}</div>
        <label class="check"><input type="checkbox" id="calscreen" ${cal.screen_conditions_confirmed ? "checked" : ""}> I calibrated under these conditions (screen brightness matched to the lamp at 100 %, auto-brightness off)</label>
        <div class="pickers">
          <label>Screen used<input id="caldevice" maxlength="80" value="${esc(device)}" placeholder="e.g. Pixel 8 (AMOLED)"></label>
          <label>Instrument<input id="calinstrument" maxlength="80" value="${esc(cal.instrument || "")}" placeholder="lux meter or colorimeter model"></label>
          <label>Method<select id="calmethod">${Object.entries(CAL_METHODS)
            .map(([k, v]) => `<option value="${k}" ${(cal.method || "by_eye") === k ? "selected" : ""}>${esc(v)}</option>`)
            .join("")}</select></label>
        </div>
        <label>Notes<textarea id="calnotes" rows="3" maxlength="${NOTES_MAX}" placeholder="diffuser, room, anything unusual">${esc(notes)}</textarea></label>
        <p class="meta" id="notecount">${notes.length}/${NOTES_MAX}</p>
        <p class="hint">Saved with this lamp's calibration and in its exports and shares. Nothing is sent anywhere by itself.</p>
      </details>`;
  }

  // ---- Rough camera calibration -------------------------------------------

  _camMatrix() {
    try {
      const m = JSON.parse(storageGet("light_match_camera_matrix") || "null");
      return Array.isArray(m) && m.length === 3 && m.every((r) => Array.isArray(r) && r.length === 3 && r.every(Number.isFinite)) ? m : null;
    } catch (err) {
      return null;
    }
  }

  _camWhy() {
    return `<ul class="why">
        <li>Only Chrome on Android lets a web page switch off the camera's automatic white balance and automatic exposure.</li>
        <li>With those on, the camera keeps "correcting" the picture: a warm lamp gets shifted toward white and a dim lamp gets brightened. That hides exactly the differences being measured, and the lamp gets adjusted to the wrong colour.</li>
        <li>On iPhone every browser uses Safari's engine, which has no such controls. Firefox does not offer them either.</li>
      </ul>`;
  }

  _cameraCard() {
    const entry = this._entry;
    if (!entry || !this._profile) return "";
    const cam = this._cam;
    const mode = this._camMode || (this._reference ? "lamp" : "absolute");
    const head = `<details class="camera" ${this._camOpen ? "open" : ""}>
      <summary>Camera calibration (rough)</summary>
      <p class="hint">The phone camera measures the lamps and adjusts the lamp under test step by step. It is rough: a phone camera is not a colour meter, so check the result by eye and save only what looks right. It needs Chrome on an Android phone to lock the camera (see below).</p>`;
    if (this._camError) {
      return `${head}<div class="recommend"><p><b>${esc(this._camError.title)}</b></p>${this._camError.html || ""}</div>
        <div class="buttons left"><button id="camstart">Try again</button></div></details>`;
    }
    if (!cam) {
      return `${head}
        <label class="check"><input type="radio" name="cammode" value="lamp" ${mode === "lamp" ? "checked" : ""} ${this._reference ? "" : "disabled"}> Against the reference lamp: both lamps in the same picture${this._reference ? "" : " (choose a reference lamp first)"}</label>
        <label class="check"><input type="radio" name="cammode" value="absolute" ${mode === "absolute" ? "checked" : ""}> Without a reference lamp: the lamp is matched to the lm-ref-1 values directly (rougher; best with the camera correction below)</label>
        <div class="buttons left"><button id="camstart">Start camera</button></div></details>`;
    }
    const lockLine = [
      `white balance ${cam.plan.wb ? "locked" : "<b>not locked</b>"}`,
      `exposure ${cam.plan.exposure ? "locked" : "<b>not locked</b>"}`,
      `focus ${cam.plan.focus ? "locked" : "not locked"}`,
    ].join(" · ");
    if (!(cam.plan.wb && cam.plan.exposure) && !cam.accepted) {
      return `${head}<div class="recommend">
          <p class="big">Use Chrome on an Android phone for camera calibration.</p>
          ${this._camWhy()}
          <p>This device: ${lockLine}.</p>
          <div class="buttons left"><button id="camaccept">Continue anyway (very rough)</button><a href="#" id="camstop">Stop camera</a></div>
        </div></details>`;
    }
    const matrix = this._camMatrix();
    const regions = cam.regions || {};
    const pick = mode === "lamp" ? (!regions.ref ? "ref" : !regions.test ? "test" : null) : !regions.test ? "test" : null;
    const tip = pick === "ref"
      ? "Tap the reference lamp (or the white paper it lights) in the picture."
      : pick === "test"
        ? "Tap the lamp under test (or the white paper it lights) in the picture."
        : `Regions set. <a href="#" id="camrepick">Pick again</a>`;
    const anchor = mode === "absolute"
      ? `<p class="meta">${cam.anchor ? "100 % anchor measured." : "First measure the 100 % anchor: it sets the lamp's full white as output 1.0."} <a href="#" id="camanchor">${cam.anchor ? "Measure again" : "Measure 100 % anchor"}</a></p>`
      : "";
    const patch = CAM_PATCHES[cam.patches ? cam.patches.length : 0];
    const correction = `<details class="camfix"><summary>Camera correction (optional, recommended without a reference lamp)${matrix ? " · in use" : ""}</summary>
        <p class="hint">Open this panel on a second screen (computer or tablet), match that screen to the lamp at 100 % and set it up as described above, then press <b>Show patches</b> there. Fill the middle of this camera picture with each patch in turn and measure it here. The correction is kept in this browser.</p>
        <div class="buttons left"><button id="campatch">Measure ${patch.name}</button>${cam.patches ? `<span class="meta">${cam.patches.length}/4</span>` : ""}${matrix ? `<a href="#" id="camforget">Forget the correction</a>` : ""}</div>
      </details>`;
    const busy = !!cam.running;
    const log = (cam.log || []).slice(-4).map((l) => `<li>${esc(l)}</li>`).join("");
    const results = this._camResults && Object.keys(this._camResults).length
      ? `<div class="camresults"><p>Auto-run results (not saved yet):</p><ul>${Object.values(this._camResults)
          .map((r) => `<li>${esc(r.label)}: ${r.converged ? "matched" : "not matched"} in ${r.steps} steps (Δxy ${r.error ? r.error.dxy.toFixed(3) : "?"})</li>`)
          .join("")}</ul><div class="buttons left"><button id="camsaveall" ${busy ? "disabled" : ""}>Save the ${Object.values(this._camResults).filter((r) => r.converged).length} matched cells</button><a href="#" id="camdiscard">Discard</a></div></div>`
      : "";
    return `${head}
      <p class="meta">${lockLine}${cam.accepted && !(cam.plan.wb && cam.plan.exposure) ? " · camera not locked: very rough" : ""}${matrix ? " · corrected" : ""} · ${mode === "lamp" ? "against the reference lamp" : "without a reference lamp"}</p>
      <div id="camslot"></div>
      <p class="hint">${tip}</p>
      ${anchor}
      <div class="buttons left">
        <button id="camcell" ${busy || pick ? "disabled" : ""}>Auto-match this cell</button>
        <button id="camall" ${busy || pick ? "disabled" : ""}>Auto-run all cells</button>
        ${busy ? `<button id="camhalt">Stop</button>` : ""}
        <a href="#" id="camstop">Stop camera</a>
      </div>
      ${log ? `<ul class="camlog">${log}</ul>` : ""}
      ${results}
      ${correction}
      <p class="hint">Show patches (on the second screen): <a href="#" id="camshow">Show patches</a></p>
    </details>`;
  }

  // One start at a time: a second tap while the permission prompt is open
  // would open a second stream that is never stopped.
  async _camStart() {
    if (this._camStarting || this._cam) return;
    this._camStarting = true;
    try {
      await this._camOpenStream();
    } finally {
      this._camStarting = false;
    }
  }

  async _camOpenStream() {
    this._camError = null;
    const mode = this._camMode || (this._reference ? "lamp" : "absolute");
    this._camMode = mode;
    if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
      this._camError = { title: "This browser gives no camera to the page.", html: "<p>Open Home Assistant over HTTPS in Chrome on an Android phone.</p>" };
      this._render();
      return;
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (err) {
      const name = err && err.name;
      this._camError = name === "NotAllowedError" || name === "SecurityError"
        ? {
            title: "The camera was not allowed. The Home Assistant app often does not pass the camera to pages: open this page in Chrome on an Android phone instead.",
            html: `<p>Why Chrome on Android:</p>${this._camWhy()}`,
          }
        : name === "NotFoundError" || name === "OverconstrainedError"
          ? { title: "No camera found on this device." }
          : { title: `The camera did not start: ${err.message || name || err}` };
      this._render();
      return;
    }
    const track = stream.getVideoTracks()[0];
    let caps = {}, settings = {};
    try {
      caps = track.getCapabilities ? track.getCapabilities() : {};
      settings = track.getSettings ? track.getSettings() : {};
    } catch (err) {
      caps = {};
    }
    // let automatic exposure settle on the scene before freezing it
    await new Promise((r) => setTimeout(r, 800));
    try {
      settings = track.getSettings ? track.getSettings() : settings;
    } catch (err) {
      // keep the first settings
    }
    const plan = lockPlan(caps, settings);
    if (plan.advanced.length) {
      try {
        await track.applyConstraints({ advanced: plan.advanced });
      } catch (err) {
        plan.wb = plan.exposure = plan.focus = false;
      }
    }
    // read back what really took
    try {
      const now = track.getSettings();
      if (plan.wb && now.whiteBalanceMode && now.whiteBalanceMode !== "manual") plan.wb = false;
      if (plan.exposure && now.exposureMode && now.exposureMode !== "manual") plan.exposure = false;
      settings = now;
    } catch (err) {
      // trust the plan
    }
    const video = document.createElement("video");
    video.setAttribute("playsinline", "");
    video.muted = true;
    video.srcObject = stream;
    const wrap = document.createElement("div");
    wrap.className = "camwrap";
    wrap.appendChild(video);
    for (const name of ["ref", "test"]) {
      const m = document.createElement("div");
      m.className = `cammark ${name}`;
      m.textContent = name === "ref" ? "reference" : "under test";
      m.hidden = true;
      wrap.appendChild(m);
    }
    wrap.addEventListener("click", (e) => this._camTap(e));
    try {
      await video.play();
    } catch (err) {
      // autoplay of a muted inline video is allowed; ignore
    }
    if (this.isConnected === false) {
      // the panel was left while the camera started: do not keep it running
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this._cam = {
      stream, track, video, wrap, caps, plan, accepted: false, regions: {}, log: [],
      exposure: { exposureTime: settings.exposureTime, iso: settings.iso },
      canvas: document.createElement("canvas"),
    };
    this._camOpen = true;
    this._render();
  }

  _camStop() {
    const cam = this._cam;
    if (cam) {
      cam.halt = true;
      try {
        cam.stream.getTracks().forEach((t) => t.stop());
      } catch (err) {
        // already stopped
      }
    }
    this._cam = null;
    this._render();
  }

  disconnectedCallback() {
    this._sweepStop();
    if (this._cam) {
      try {
        this._cam.stream.getTracks().forEach((t) => t.stop());
      } catch (err) {
        // already stopped
      }
      this._cam = null;
    }
  }

  _camTap(e) {
    const cam = this._cam;
    if (!cam || cam.running) return;
    const rect = cam.video.getBoundingClientRect();
    const pos = { x: (e.clientX - rect.left) / rect.width, y: (e.clientY - rect.top) / rect.height };
    if (pos.x < 0 || pos.x > 1 || pos.y < 0 || pos.y > 1) return;
    const lamp = this._camMode === "lamp";
    if (lamp && !cam.regions.ref) cam.regions.ref = pos;
    else if (!cam.regions.test) cam.regions.test = pos;
    else return;
    this._render();
  }

  _camAttach() {
    const cam = this._cam;
    const slot = this.shadowRoot.querySelector("#camslot");
    if (!cam || !slot) return;
    slot.appendChild(cam.wrap);
    for (const name of ["ref", "test"]) {
      const m = cam.wrap.querySelector(`.cammark.${name}`);
      const p = cam.regions[name];
      m.hidden = !p;
      if (p) {
        m.style.left = `${p.x * 100}%`;
        m.style.top = `${p.y * 100}%`;
      }
    }
  }

  _camRect(pos, size = 0.08) {
    const v = this._cam.video;
    const w = v.videoWidth, h = v.videoHeight, side = Math.max(4, Math.min(w, h, Math.round(w * size)));
    const clamp = (c, max) => Math.max(0, Math.min(max - side, c));
    return { x: clamp(Math.round(pos.x * w - side / 2), w), y: clamp(Math.round(pos.y * h - side / 2), h), w: side, h: side };
  }

  // Linear RGB stats of the given regions, averaged over a few frames.
  async _camGrab(positions, size) {
    const cam = this._cam;
    const v = cam.video;
    if (!v.videoWidth) throw new Error("the camera shows no picture yet");
    const c = cam.canvas;
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    const g = c.getContext("2d", { willReadFrequently: true });
    const sums = positions.map(() => ({ rgb: [0, 0, 0], n: 0, clipped: 0, total: 0 }));
    for (let f = 0; f < 3; f++) {
      if (f) await new Promise((r) => setTimeout(r, 90));
      g.drawImage(v, 0, 0, c.width, c.height);
      positions.forEach((p, i) => {
        const r = this._camRect(p, size);
        const img = g.getImageData(r.x, r.y, r.w, r.h);
        const s = regionStats(img.data, img.width, { x: 0, y: 0, w: img.width, h: img.height });
        for (let k = 0; k < 3; k++) sums[i].rgb[k] += s.rgb[k] * s.n;
        sums[i].n += s.n;
        sums[i].clipped += s.clipped;
        sums[i].total += s.total;
      });
    }
    return sums.map((s) => ({ rgb: s.n ? s.rgb.map((v) => v / s.n) : [0, 0, 0], n: s.n, clipped: s.clipped, total: s.total, clipFraction: s.total ? s.clipped / s.total : 0 }));
  }

  // Measure, changing the locked exposure (up to four times) if a region clips or is too dark.
  async _camMeasure(positions, size) {
    const cam = this._cam;
    let stats = await this._camGrab(positions, size);
    for (let i = 0; i < 4 && cam.plan.exposure; i++) {
      const next = nextExposure(stats, cam.exposure, cam.caps.exposureTime || {});
      if (next == null) break;
      try {
        await cam.track.applyConstraints({ advanced: [{ exposureMode: "manual", exposureTime: next }] });
        cam.exposure = { ...cam.exposure, exposureTime: next };
      } catch (err) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
      stats = await this._camGrab(positions, size);
    }
    return stats;
  }

  _camLog(line) {
    if (!this._cam) return;
    this._cam.log.push(line);
    this._render();
  }

  async _camAnchor() {
    const cam = this._cam;
    const cell = this._matchCell();
    if (!cam || !cam.regions.test || !cell) return;
    try {
      await this._ws("preview", { entry_id: this._entryId, command: cell.command });
      await new Promise((r) => setTimeout(r, 1200));
      const [s] = await this._camMeasure([cam.regions.test]);
      const m = camToXyY(s.rgb, this._camMatrix());
      if (!(m.Y > 0)) throw new Error("the lamp is too dark or clipped in the picture");
      cam.anchor = { Y: m.Y, exposure: { ...cam.exposure } };
      this._camLog(`100 % anchor: ${this._label(cell)} measured.`);
    } catch (err) {
      this._flash(`Anchor not measured: ${err.message || err}`);
    }
  }

  // Run the closed loop on one cell; returns the loop's result (nothing saved).
  async _camCell(cell) {
    const cam = this._cam;
    const lamp = this._camMode === "lamp";
    const matrix = this._camMatrix();
    if (lamp) await this._ws("show_target", { entity_id: this._reference, key: cell.key });
    const positions = lamp ? [cam.regions.ref, cam.regions.test] : [cam.regions.test];
    const opts = { minKelvin: this._profile.min_kelvin, maxKelvin: this._profile.max_kelvin };
    return runCameraLoop({
      command: this._command,
      opts,
      stop: () => !this._cam || cam.halt,
      send: async (command) => {
        await this._ws("preview", { entry_id: this._entryId, command, transition: 0 });
        await new Promise((r) => setTimeout(r, 900));
      },
      measure: async () => {
        const stats = await this._camMeasure(positions);
        if (lamp) return { meas: camToXyY(stats[1].rgb, matrix), target: camToXyY(stats[0].rgb, matrix) };
        const m = camToXyY(stats[0].rgb, matrix);
        const t = cell.target || {};
        return {
          meas: { ...m, Y: relativeToAnchor(m.Y, cam.anchor, cam.exposure) },
          target: { x: t.xy[0], y: t.xy[1], Y: t.relative_output },
        };
      },
      onStep: ({ step, error }) =>
        this._camLog(`${this._label(cell)} step ${step}: Δxy ${error.dxy.toFixed(3)}, brightness ${Number.isFinite(error.ratio) ? Math.round(error.ratio * 100) : "?"} %`),
    });
  }

  _camReady() {
    const cam = this._cam;
    if (!cam) return false;
    if (this._camMode === "absolute" && !cam.anchor) {
      this._flash("Measure the 100 % anchor first.");
      return false;
    }
    if (this._camMode === "absolute" && !(this._cell && this._cell.target && this._cell.target.xy)) {
      this._flash("This cell has no lm-ref-1 target.");
      return false;
    }
    return true;
  }

  async _camRunCell() {
    if (!this._camReady()) return;
    const cam = this._cam;
    const cell = this._cell;
    cam.running = true;
    cam.halt = false;
    this._render();
    try {
      const res = await this._camCell(cell);
      this._command = res.command;
      this._camUsed = cell.key;
      this._flash(
        res.converged
          ? `Matched in ${res.steps} steps. Check it by eye, then press Save to keep it.`
          : `${res.stopped ? "Stopped" : "Not matched"} after ${res.steps} steps (Δxy ${res.error ? res.error.dxy.toFixed(3) : "?"}). Adjust by hand or try again; nothing is saved until you press Save.`
      );
    } catch (err) {
      this._flash(`Camera calibration stopped: ${err.message || err}`);
    } finally {
      if (this._cam) this._cam.running = false;
      this._render();
    }
  }

  async _camRunAll() {
    if (!this._camReady()) return;
    const cam = this._cam;
    cam.running = true;
    cam.halt = false;
    this._camResults = {};
    const order = this._order();
    try {
      for (const i of order) {
        if (!this._cam || cam.halt) break;
        this._index = i;
        this._loadCell();
        const cell = this._cell;
        if (this._camMode === "absolute" && !(cell.target && cell.target.xy)) continue;
        this._render();
        const res = await this._camCell(cell);
        if (res.stopped) break;
        this._camResults[cell.key] = { key: cell.key, label: this._label(cell), command: res.command, mode: this._mode, colour: !!this._colourMode(cell), ...res };
        this._render();
        await new Promise((r) => setTimeout(r, 1500));
      }
    } catch (err) {
      this._flash(`Camera calibration stopped: ${err.message || err}`);
    } finally {
      if (this._cam) this._cam.running = false;
      this._render();
    }
  }

  async _camSaveAll() {
    const done = Object.values(this._camResults || {}).filter((r) => r.converged);
    try {
      for (const r of done) {
        await this._ws("cell/set", { entry_id: this._entryId, key: r.key, command: r.command, ...(r.colour ? { mode: r.mode } : {}) });
      }
      if (done.length) await this._recordCamera();
      this._camResults = null;
      await this._loadProfile();
      this._loadCell();
      this._render();
      this._flash(`Saved ${done.length} cells matched by the camera.`);
    } catch (err) {
      this._flash(`Not saved: ${err.message || err}`);
    }
  }

  // Record the camera method with the lamp's calibration details (the roughest of the session wins).
  async _recordCamera() {
    const cam = this._cam;
    const cal = { ...(this._cal || {}) };
    const before = cal.method === "camera";
    const locked = { wb: !!(cam && cam.plan.wb), exposure: !!(cam && cam.plan.exposure) };
    cal.method = "camera";
    cal.camera_locked = before && cal.camera_locked ? { wb: cal.camera_locked.wb && locked.wb, exposure: cal.camera_locked.exposure && locked.exposure } : locked;
    const ref = this._camMode === "absolute" ? "absolute" : "lamp";
    cal.camera_reference = before && cal.camera_reference === "absolute" ? "absolute" : ref;
    const corrected = !!this._camMatrix();
    cal.camera_corrected = before && cal.camera_corrected === false ? false : corrected;
    try {
      const res = await this._ws("calibration/set", { entry_id: this._entryId, calibration: cal, notes: this._notes || null });
      this._cal = res.calibration;
      const entry = this._entry;
      if (entry) entry.calibration = res.calibration;
    } catch (err) {
      this._flash(`Calibration method not recorded: ${err.message || err}`);
    }
  }

  async _camPatch() {
    const cam = this._cam;
    if (!cam) return;
    cam.patches = cam.patches || [];
    const patch = CAM_PATCHES[cam.patches.length];
    try {
      const [s] = await this._camMeasure([{ x: 0.5, y: 0.5 }], 0.3);
      if (!s.n) throw new Error("the patch is clipped or not in the picture");
      const k = cam.patchExposure ? exposureFactor(cam.patchExposure, cam.exposure) : 1;
      if (!cam.patchExposure) cam.patchExposure = { ...cam.exposure };
      cam.patches.push([s.rgb.map((v) => v * k), patch.rgb]);
      if (cam.patches.length === CAM_PATCHES.length) {
        const m = fitMatrix(cam.patches);
        cam.patches = null;
        cam.patchExposure = null;
        if (!m) throw new Error("the patches could not be told apart; try again");
        storageSet("light_match_camera_matrix", JSON.stringify(m));
        this._flash("Camera correction saved in this browser.");
      } else {
        this._flash(`${patch.name} measured. Next: ${CAM_PATCHES[cam.patches.length].name}.`);
      }
    } catch (err) {
      this._flash(`Patch not measured: ${err.message || err}`);
    }
    this._render();
  }

  // Full-screen red, green, blue and white patches for the camera correction: one overlay, a tap shows the next.
  _camShowPatches() {
    const text = (i) => `Patch ${i + 1}/4: ${CAM_PATCHES[i].name}. Measure it with the camera, then tap for the next. Back closes.`;
    const div = this._overlay(CAM_PATCHES[0].css, text(0));
    let i = 0;
    div.addEventListener(
      "click",
      (e) => {
        if (i >= CAM_PATCHES.length - 1) return; // the last tap closes
        e.stopImmediatePropagation();
        i += 1;
        div.style.background = CAM_PATCHES[i].css;
        div.querySelector("span").textContent = text(i);
      },
      true
    );
  }

  async _saveCalibration(done) {
    const $ = (sel) => this.shadowRoot.querySelector(sel);
    const cal = { ...(this._cal || {}) };
    if ($("#calscreen")) cal.screen_conditions_confirmed = $("#calscreen").checked;
    if ($("#caldevice")) cal.reference_device = $("#caldevice").value.trim();
    if ($("#calinstrument")) cal.instrument = $("#calinstrument").value.trim();
    if ($("#calmethod")) cal.method = $("#calmethod").value;
    if ($("#calnotes")) this._notes = $("#calnotes").value.slice(0, NOTES_MAX);
    try {
      const res = await this._ws("calibration/set", { entry_id: this._entryId, calibration: cal, notes: this._notes || null });
      this._cal = res.calibration;
      this._notes = res.notes || "";
      const entry = this._entry;
      if (entry) {
        entry.calibration = res.calibration;
        entry.notes = res.notes;
      }
      this._render();
      this._flash(done || "Calibration details saved.");
    } catch (err) {
      this._flash(`Not saved: ${err.message || err}`);
    }
  }

  _swatch(cell) {
    if (cell.kind === "white") {
      const k = cell.kelvin;
      const warm = Math.max(0, Math.min(1, (6500 - k) / 4300));
      return `rgb(255, ${Math.round(255 - 70 * warm)}, ${Math.round(255 - 150 * warm)})`;
    }
    return `hsl(${cell.hue}, 100%, 50%)`;
  }

  _sliders() {
    const cell = this._cell;
    const cmd = this._command;
    const rows = [];
    const row = (id, label, min, max, value, step = 1) =>
      `<label class="row"><span>${esc(label)}</span>
        <input type="range" data-id="${id}" min="${min}" max="${max}" step="${step}" value="${value}">
        <input type="number" data-id="${id}" min="${min}" max="${max}" step="${step}" value="${value}"></label>`;
    rows.push(row("brightness", "Brightness", 1, 255, cmd.brightness));
    const mode = this._mode || cell.mode;
    if (CHANNEL_NAMES[mode]) {
      CHANNEL_NAMES[mode].forEach((n, i) => rows.push(row(`ch${i}`, n, 0, 255, cmd[MODE_ATTR[mode]][i])));
    } else if (mode === "hs") {
      rows.push(row("hue", "Hue", 0, 360, Math.round(cmd.hs_color[0])));
      rows.push(row("sat", "Saturation", 0, 100, Math.round(cmd.hs_color[1])));
    } else if (mode === "color_temp") {
      const p = this._profile;
      rows.push(row("kelvin", "Colour temperature (K)", p.min_kelvin, p.max_kelvin, cmd.color_temp_kelvin, 10));
    }
    return rows.join("");
  }

  _applyInput(id, value) {
    const cmd = this._command;
    const mode = this._mode || this._cell.mode;
    const v = Number(value);
    if (Number.isNaN(v)) return;
    if (id === "brightness") cmd.brightness = Math.max(1, Math.min(255, Math.round(v)));
    else if (id.startsWith("ch")) cmd[MODE_ATTR[mode]][Number(id.slice(2))] = Math.max(0, Math.min(255, Math.round(v)));
    else if (id === "hue") cmd.hs_color[0] = v % 360;
    else if (id === "sat") cmd.hs_color[1] = Math.max(0, Math.min(100, v));
    else if (id === "kelvin") cmd.color_temp_kelvin = Math.round(v);
    this.shadowRoot.querySelectorAll(`input[data-id="${id}"]`).forEach((el) => {
      if (Number(el.value) !== v) el.value = v;
    });
    this.shadowRoot.querySelector(".cmd").textContent = JSON.stringify(cmd);
    this._schedulePreview();
  }

  _grid() {
    const p = this._profile;
    const rows = new Map();
    p.cells.forEach((cell, i) => {
      const rowKey = cell.kind === "white" ? `${cell.kelvin} K` : cell.name;
      if (!rows.has(rowKey)) rows.set(rowKey, { cell, items: [] });
      rows.get(rowKey).items.push({ cell, i });
    });
    let html = `<table class="grid"><tr><th></th>${LEVELS.map((l) => `<th>${l} %</th>`).join("")}</tr>`;
    for (const [name, { cell, items }] of rows) {
      html += `<tr><th><span class="dot" style="background:${this._swatch(cell)}"></span>${esc(name)}</th>`;
      for (const { cell: c, i } of items) {
        const quick = this._quick && (p.quick || []).includes(c.key);
        const leds = c.kind === "white" && c.mode && c.mode !== p.modes.white;
        const cls = [c.calibrated ? "done" : "", c.source === "model" ? "model" : "", quick ? "quick" : "", leds ? "leds" : "", i === this._index ? "current" : ""].join(" ");
        const mark = c.calibrated ? "&#10003;" : c.source === "model" ? "M" : c.source === "inferred" ? "~" : "";
        html += `<td><button class="cell ${cls}" data-index="${i}" title="${esc(this._label(c))} (${esc(SOURCE_LABEL[c.source] || c.source)}${leds ? ", colour LEDs" : ""})">${mark}</button></td>`;
      }
      html += "</tr>";
    }
    html += "</table>";
    if (p.cells.some((c) => c.kind === "white" && c.mode && c.mode !== p.modes.white)) {
      html += `<p class="hint"><span class="legend leds"></span> whites shown with the colour LEDs</p>`;
    }
    return html;
  }

  _referenceOptions() {
    const entry = this._entry;
    const twins = this._entries.filter((e) => e.entity_id && e.entry_id !== entry.entry_id);
    const twinIds = new Set(this._entries.map((e) => e.entity_id));
    const lights = Object.keys(this._hass.states)
      .filter((id) => id.startsWith("light.") && !twinIds.has(id) && id !== entry.source)
      .sort();
    const opt = (id, label) =>
      `<option value="${esc(id)}" ${id === this._reference ? "selected" : ""}>${esc(label)}</option>`;
    const name = (id) => this._hass.states[id]?.attributes?.friendly_name || id;
    return (
      `<option value="" ${this._reference ? "" : "selected"}>No reference (compare by eye)</option>` +
      (twins.length ? `<optgroup label="Calibrated lights">${twins.map((e) => opt(e.entity_id, e.title)).join("")}</optgroup>` : "") +
      `<optgroup label="Other lights">${lights.map((id) => opt(id, name(id))).join("")}</optgroup>`
    );
  }

  _modelLine(entry) {
    const m = entry.model_profile;
    const dev = entry.device || {};
    const lamp = [dev.manufacturer, dev.model, dev.model_id].filter(Boolean).join(" ") || "unknown lamp";
    if (!m) return `<p class="meta">${esc(lamp)} · no model profile${entry.profile_choice === "none" ? " (turned off)" : ""}</p>`;
    const how = METHOD_LABEL[m.method] || m.method;
    const rating = m.rating || { up: 0, down: 0 };
    const who = (m.contributors || []).map((c) => c.nickname).filter(Boolean);
    return `<p class="meta">${esc(lamp)} · model profile <b>${esc(m.name)}</b> (${esc(how)}, ${m.verified ? "verified" : "unverified"}${m.cells ? `, ${m.cells} cells` : ""}${m.origin === "online" ? ", online" : ""})</p>
      <p class="meta">&#128077; ${Number(rating.up) || 0} &#128078; ${Number(rating.down) || 0} · ${Number(m.downloads) || 0} downloads${who.length ? ` · by ${esc(who.join(", "))}` : ""}${m.updated ? ` · updated ${esc(m.updated)}` : ""}
      ${m.rate_url ? ` · <a href="${esc(m.rate_url)}" target="_blank" rel="noopener">Rate / report</a>` : ""}${
        this._github && this._github.enabled && this._github.signed_in && m.discussion
          ? ` · <a href="#" data-rate-up="${esc(m.id)}" title="Thumbs up on GitHub">&#128077;</a> <a href="#" data-rate-down="${esc(m.id)}" title="Thumbs down on GitHub">&#128078;</a>`
          : ""
      }${m.good_practice ? ` · <span class="badge">good practice</span>` : ""}</p>${typeof m.notes === "string" && m.notes ? `<p class="note">${esc(m.notes)}</p>` : ""}${this._importsLine(m)}`;
  }

  _importsLine(m) {
    const seen = new Map();
    for (const i of m.imports || []) {
      const key = i.source + "|" + i.licence;
      const q = seen.get(key) || { src: i, quality: new Set() };
      q.quality.add(i.quality);
      seen.set(key, q);
    }
    if (!seen.size) return "";
    const parts = [...seen.values()].map(({ src, quality }) =>
      `<a href="${esc(src.source_url)}" target="_blank" rel="noopener">${esc(src.source)}</a> (${esc(src.licence)}; ${esc([...quality].join(", "))})`);
    return `<p class="meta">Data from ${parts.join(", ")}. Capabilities and an estimated brightness curve only; calibrate to refine.</p>`;
  }

  _onlineCard() {
    const st = this._settings;
    const res = st.last_result;
    let last = st.checked ? `Last checked ${esc(st.checked.slice(0, 16).replace("T", " "))} UTC` : "Not checked yet";
    if (res && res.error) last += ` · ${esc(res.error)}`;
    else if (res && res.enabled) last += ` · ${res.downloaded.length} downloaded, ${res.rejected.length} rejected`;
    return `<div class="card">
      <label><input type="checkbox" id="online" ${st.online_update ? "checked" : ""}> Get newer lamp profiles from the online database</label>
      <p class="hint">Off by default. When on, Light Match downloads the profile index and newer profiles from GitHub once a day. Nothing about your lamps or your home is sent; your own cells are never changed.</p>
      ${st.online_update ? `<p class="meta">${last} · ${st.online_profiles.length} online profiles · <a href="#" id="checknow">Check now</a></p>` : ""}
      ${this._githubLine()}
    </div>`;
  }

  _githubLine() {
    const g = this._github;
    if (!g || !g.enabled) return "";
    if (g.signed_in) return `<p class="meta">Rating from here as GitHub user ${esc(g.login || "?")} · <a href="#" id="ghlogout">Sign out of GitHub</a></p>`;
    if (this._ghCode) {
      return `<p class="meta">Enter the code <b>${esc(this._ghCode.user_code)}</b> at <a href="${esc(this._ghCode.verification_uri)}" target="_blank" rel="noopener">${esc(this._ghCode.verification_uri)}</a>. Waiting for GitHub… · <a href="#" id="ghcancel">Cancel</a></p>`;
    }
    return `<p class="meta">Rate profiles with a thumbs up or down from here: <a href="#" id="ghlogin">Sign in to GitHub</a>. The sign-in is kept on your Home Assistant; reactions go to the profile's GitHub Discussion.</p>`;
  }

  async _githubLogin() {
    try {
      const code = await this._ws("github/login");
      this._ghCode = code;
      this._render();
      const started = Date.now();
      let wait = (code.interval || 5) * 1000;
      const tick = async () => {
        if (this._ghCode !== code) return; // cancelled, or a newer sign-in polls
        if (Date.now() - started > (code.expires_in || 900) * 1000) {
          this._ghCode = null;
          this._render();
          return;
        }
        let res;
        try {
          res = await this._ws("github/poll");
        } catch (err) {
          if (this._ghCode !== code) return; // cancelled meanwhile: leave a newer sign-in alone
          this._ghCode = null;
          this._flash(`GitHub sign-in failed: ${err.message || err}`);
          this._render();
          return;
        }
        if (this._ghCode !== code) return;
        if (res.status === "pending" || res.status === "slow_down") {
          if (res.interval) wait = res.interval * 1000;
          setTimeout(tick, wait);
          return;
        }
        this._ghCode = null;
        try {
          this._github = await this._ws("github/status");
        } catch (err) {
          // keep the old status; the message below still tells what happened
        }
        this._render();
        this._flash(res.status === "done" ? `Signed in to GitHub as ${res.login || "?"}.` : "GitHub sign-in not completed.");
      };
      setTimeout(tick, wait);
    } catch (err) {
      this._ghCode = null;
      this._flash(`GitHub sign-in failed: ${err.message || err}`);
    }
  }

  async _setOnline(on) {
    try {
      this._settings = await this._ws("settings/set", { online_update: on });
      if (on) await this._checkNow();
      else await this._reload();
    } catch (err) {
      this._render();
      this._flash(`Not changed: ${err.message || err}`);
    }
  }

  async _checkNow() {
    try {
      this._settings = await this._ws("profiles/update");
      await this._reload();
    } catch (err) {
      this._flash(`Not checked: ${err.message || err}`);
    }
  }

  async _reload() {
    const res = await this._ws("entries");
    this._entries = res.entries;
    await this._loadLibrary();
    if (this._entryId) await this._loadProfile();
    this._render();
  }

  _render() {
    const root = this.shadowRoot;
    const entry = this._entry;
    let body;
    if (!this._loaded) {
      body = `<p>Loading…</p>`;
    } else if (!entry) {
      body = `<div class="card"><p>No calibrated lights yet. Add one under Settings → Devices &amp; services → Add integration → Light Match.</p>
        <p class="message">${esc(this._message)}</p></div>`;
    } else {
      const cell = this._cell;
      const order = this._order();
      const pct = entry.total ? Math.round((100 * entry.calibrated) / entry.total) : 0;
      body = `
      <div class="card">
        <div class="pickers">
          <label>Lamp to calibrate
            <select id="entry">${this._entries
              .map((e) => `<option value="${esc(e.entry_id)}" ${e.entry_id === entry.entry_id ? "selected" : ""}>${esc(e.title)}</option>`)
              .join("")}</select></label>
          <label>Reference lamp (shows the target look)
            <select id="reference">${this._referenceOptions()}</select></label>
        </div>
        <div class="progress"><div style="width:${pct}%"></div></div>
        ${this._modelLine(entry)}
        <p class="meta">${entry.calibrated} of ${entry.total} cells calibrated · commanded in ${esc(entry.modes.color || "-")} / ${esc(entry.modes.white || "-")} · floor ${entry.floor}${entry.behaviour === "reference" ? " · <b>this lamp is set as the reference; its cells are not used</b>" : ""}</p>
      </div>
      ${
        cell
          ? `<div class="card">
        <h2><span class="dot big" style="background:${this._swatch(cell)}"></span>${esc(this._label(cell))}
          <small>${esc(SOURCE_LABEL[cell.source] || cell.source)} · ${order.indexOf(this._index) + 1}/${order.length}${this._quick ? " quick" : ""}</small></h2>
        <p class="meta">Target in lm-ref-1: xy ${cell.target ? cell.target.xy.join(", ") : "-"} · ${cell.target ? (cell.target.relative_output * 100).toPrecision(2) : "-"} % of full output</p>
        <div class="target">
          <button class="swatch" id="swatch" title="Show full screen" style="background:${this._targetCss(cell)}"></button>
          <div>
            <p class="hint">Target colour and brightness as your screen can show it: full output is screen white, and the scale follows perceived lightness from the screen floor up, since a lit lamp never looks black, even at 1 %. A rough guide only: trust the reference lamp first. For a fair swatch match the screen to the lamp first (Screen and calibration details below). Tap the circle for full screen; Back closes it.</p>
            <label class="row floor"><span>Screen floor</span><input type="range" id="screenfloor" min="0" max="90" step="5" value="${this._screenFloor}"><span>${this._screenFloor} %</span></label>
          </div>
        </div>
        <p class="hint">Make the lamp under test look like the reference, then Save. Changes are sent to the lamp live.</p>
        ${this._colourToggle(cell)}
        ${this._sliders()}
        <p class="cmd">${esc(JSON.stringify(this._command))}</p>
        <div class="buttons">
          <button id="prev">Previous</button>
          <button id="show" ${this._reference ? "" : "disabled"}>Show target again</button>
          <button id="skip">Skip</button>
          <button id="save" class="primary">Save</button>
        </div>
        <div class="links">
          <label><input type="checkbox" id="auto" ${this._autoShow ? "checked" : ""}> Show target and preview on every step</label>
          <label><input type="checkbox" id="quick" ${this._quick ? "checked" : ""}> Quick calibration (5 cells, the rest inferred)</label>
          <a href="#" id="reset">Reset this cell</a> · <a href="#" id="default">Load default</a>${cell.model_command && cell.source !== "model" ? ` · <a href="#" id="copymodel">Copy from model profile</a>` : ""}
        </div>
        ${this._conditionsCard()}
        ${this._noiseCard()}
        ${this._cameraCard()}
        <p class="message">${esc(this._message)}</p>
      </div>`
          : ""
      }
      ${this._shareOpen ? this._shareCard() : ""}
      <div class="card">${!this._profile ? "<p>The cells of this lamp are not loaded.</p>" : this._profile.cells.length ? this._grid() : "<p>This lamp has nothing to calibrate.</p>"}</div>
      ${this._filesCard()}
      ${this._browse ? this._libraryCard() : ""}
      ${this._groups && this._browse ? this._groupsCard() : ""}
      <div class="card links">
        <a href="#" id="resetall">Reset all cells</a>${entry.model_profile && entry.model_profile.cells ? ` · <a href="#" id="copymodelall">Copy all model profile cells</a>` : ""}
      </div>
      ${this._settings ? this._onlineCard() : ""}`;
    }
    root.innerHTML = `
      <style>
        :host { display:block; background: var(--primary-background-color); color: var(--primary-text-color); min-height:100vh; font-family: var(--paper-font-body1_-_font-family, Roboto, sans-serif); }
        .toolbar { display:flex; align-items:center; height:56px; padding:0 12px; background: var(--app-header-background-color, var(--primary-color)); color: var(--app-header-text-color, #fff); font-size:20px; }
        .content { max-width: 860px; margin: 0 auto; padding: 16px; box-sizing:border-box; }
        .card { background: var(--card-background-color, #fff); border-radius: var(--ha-card-border-radius, 12px); box-shadow: var(--ha-card-box-shadow, none); border: 1px solid var(--divider-color, #ddd); padding: 16px; margin-bottom: 16px; }
        .pickers { display:grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
        label { display:block; font-size: 14px; }
        select { width:100%; margin-top:4px; padding:6px; font-size:14px; background: var(--card-background-color); color: var(--primary-text-color); border:1px solid var(--divider-color); border-radius:6px; }
        .progress { height:6px; background: var(--divider-color, #ddd); border-radius:3px; margin-top:16px; overflow:hidden; }
        .progress div { height:100%; background: var(--primary-color); }
        .meta, .hint { color: var(--secondary-text-color); font-size: 13px; }
        h2 { display:flex; align-items:center; gap:8px; font-size: 20px; margin: 0 0 4px; flex-wrap: wrap; }
        h2 small { font-size: 13px; color: var(--secondary-text-color); font-weight: normal; }
        .row { display:grid; grid-template-columns: 150px 1fr 70px; gap: 8px; align-items:center; margin: 8px 0; }
        .row input[type=number] { width: 64px; padding: 4px; background: var(--card-background-color); color: var(--primary-text-color); border:1px solid var(--divider-color); border-radius:4px; }
        .cmd { font-family: monospace; font-size: 12px; color: var(--secondary-text-color); word-break: break-all; }
        .buttons { display:flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
        button { padding: 8px 14px; border-radius: 6px; border: 1px solid var(--divider-color); background: var(--card-background-color); color: var(--primary-text-color); cursor:pointer; font-size:14px; }
        button.primary { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: var(--primary-color); }
        button:disabled { opacity: .5; cursor: default; }
        .links { font-size: 13px; margin-top: 12px; display:flex; gap: 8px; flex-wrap: wrap; align-items: center; }
        .links label { display:inline; }
        a { color: var(--primary-color); }
        a.button { display:inline-block; padding: 8px 14px; border-radius: 6px; text-decoration: none; }
        a.button.primary { background: var(--primary-color); color: var(--text-primary-color, #fff); }
        input:not([type]) { display:block; width:100%; box-sizing:border-box; margin-top:4px; padding:6px; font-size:14px; background: var(--card-background-color); color: var(--primary-text-color); border:1px solid var(--divider-color); border-radius:6px; }
        .file input { display:none; }
        textarea { display:block; width:100%; box-sizing:border-box; margin-top:8px; padding:6px; font-family: monospace; font-size:12px; background: var(--card-background-color); color: var(--primary-text-color); border:1px solid var(--divider-color); border-radius:6px; }
        .copyfrom { display:flex; gap: 8px; align-items:flex-end; margin-top: 12px; }
        .copyfrom label { flex: 1; }
        h2.sub { font-size: 16px; margin-top: 16px; }
        h3 { font-size: 15px; margin: 16px 0 2px; }
        h3 small { font-size: 12px; color: var(--secondary-text-color); font-weight: normal; }
        .checks { display:flex; flex-wrap: wrap; gap: 4px 16px; }
        label.check { display:inline-flex; align-items:center; gap: 4px; font-size: 14px; margin: 2px 0; }
        .targets { margin: 8px 0; }
        .plist { list-style: none; padding: 0; margin: 4px 0; }
        .plist li { padding: 6px 0; border-bottom: 1px solid var(--divider-color); font-size: 14px; }
        .plist .acts { display:block; font-size: 13px; margin-top: 2px; }
        .results { margin: 4px 0; padding-left: 18px; font-size: 13px; }
        .bad { color: var(--error-color, #db4437); }
        .badge { display:inline-block; font-size: 11px; padding: 0 6px; border-radius: 8px; background: var(--success-color, #43a047); color: #fff; vertical-align: middle; }
        .badge.old { background: var(--warning-color, #ffa600); }
        .note { display:block; font-size: 13px; font-style: italic; white-space: pre-wrap; overflow-wrap: anywhere; }
        details.conditions, details.noise { margin: 12px 0; }
        details.noise summary { cursor: pointer; font-weight: 500; }
        details.noise input[type=number] { display:block; width:100%; box-sizing:border-box; margin-top:4px; padding:6px; font-size:14px; background: var(--card-background-color); color: var(--primary-text-color); border:1px solid var(--divider-color); border-radius:6px; }
        details.conditions summary { cursor: pointer; font-weight: 500; }
        .buttons.left { justify-content: flex-start; align-items: center; gap: 8px; }
        .recommend { border: 2px solid var(--warning-color, #ffa600); border-radius: 8px; padding: 8px 12px; margin: 8px 0; }
        .recommend .big { font-size: 1.15em; font-weight: 600; margin: 4px 0; }
        .why { margin: 4px 0; padding-left: 20px; }
        details.camera, details.camfix { margin: 12px 0; }
        details.camera summary, details.camfix summary { cursor: pointer; font-weight: 500; }
        .camwrap { position: relative; display: inline-block; max-width: 100%; touch-action: manipulation; }
        .camwrap video { display: block; max-width: 100%; max-height: 50vh; }
        .cammark { position: absolute; transform: translate(-50%, -50%); width: 8%; aspect-ratio: 1; border: 2px solid #fff; box-shadow: 0 0 0 1px #000; font-size: 10px; color: #fff; text-shadow: 0 0 2px #000; display: flex; align-items: flex-end; justify-content: center; pointer-events: none; }
        .cammark.ref { border-color: #4fc3f7; }
        .cammark.test { border-color: #ffb74d; }
        .camlog { font-size: 12px; margin: 4px 0; padding-left: 18px; }
        .readonly { border: 1px dashed var(--divider-color); padding: 8px; margin: 8px 0; }
        .row.floor { grid-template-columns: 110px 1fr 50px; }
        .file { color: var(--primary-color); text-decoration: underline; cursor: pointer; }
        .message { min-height: 1em; color: var(--primary-color); font-size: 13px; }
        .dot { display:inline-block; width: 12px; height: 12px; border-radius: 50%; margin-right: 6px; border: 1px solid var(--divider-color); vertical-align: middle; }
        .dot.big { width: 20px; height: 20px; }
        .target { display:flex; gap: 16px; align-items:center; margin: 12px 0; }
        .swatch { flex: 0 0 auto; width: 160px; height: 160px; border-radius: 50%; padding: 0; border: 2px solid var(--divider-color); }
        .fullscreen { position: fixed; inset: 0; z-index: 9999; display:flex; align-items:flex-end; justify-content:center; cursor: pointer; }
        .fullscreen span { margin-bottom: 24px; padding: 4px 10px; border-radius: 12px; background: rgba(0,0,0,.35); color: rgba(255,255,255,.6); font-size: 12px; }
        @media (max-width: 600px) { .target { flex-direction: column; } .swatch { width: 200px; height: 200px; } }
        .grid { border-collapse: collapse; width: 100%; font-size: 13px; }
        .grid th { text-align:left; font-weight: normal; color: var(--secondary-text-color); padding: 2px 4px; white-space: nowrap; }
        .grid td { padding: 2px; text-align:center; }
        .cell { width: 100%; min-width: 28px; height: 26px; padding: 0; font-size: 13px; }
        .cell.model { background: var(--secondary-background-color); color: var(--secondary-text-color); font-size: 11px; }
        .cell.done { background: var(--success-color, #43a047); color: #fff; border-color: transparent; }
        .cell.quick { border: 2px dashed var(--primary-color); }
        .cell.current { outline: 2px solid var(--primary-color); outline-offset: 1px; }
        .cell.leds, .legend.leds { background-image: linear-gradient(90deg, #e53935, #43a047, #1e88e5); background-size: 100% 4px; background-repeat: no-repeat; background-position: bottom; }
        .legend { display:inline-block; width: 28px; height: 14px; border: 1px solid var(--divider-color); border-radius: 3px; vertical-align: middle; }
        .toggle { margin: 8px 0; }
        @media (max-width: 600px) { .row { grid-template-columns: 90px 1fr 64px; } .content { padding: 8px 16px; } }
      </style>
      <div class="toolbar"><ha-menu-button></ha-menu-button><span>Light Match</span></div>
      <div class="content">${body}</div>`;
    const menu = root.querySelector("ha-menu-button");
    if (menu) {
      menu.hass = this._hass;
      menu.narrow = this._narrow;
    }
    // innerHTML dropped an open full-screen patch; put it back on top
    if (this._overlayEl) root.appendChild(this._overlayEl);
    this._bind();
    this._camAttach();
  }

  _bind() {
    const $ = (sel) => this.shadowRoot.querySelector(sel);
    const on = (sel, ev, fn) => {
      const el = $(sel);
      if (el) el.addEventListener(ev, fn);
    };
    const link = (sel, fn) =>
      on(sel, "click", (e) => {
        e.preventDefault();
        fn();
      });
    on("#entry", "change", async (e) => {
      try {
        await this._selectEntry(e.target.value);
      } catch (err) {
        this._message = `Could not load: ${err.message || err}`;
      }
      this._render();
    });
    on("#reference", "change", (e) => {
      this._reference = e.target.value;
      this._render();
      if (this._autoShow) this._showTarget();
    });
    this.shadowRoot.querySelectorAll("input[data-id]").forEach((el) =>
      el.addEventListener("input", (e) => this._applyInput(e.target.dataset.id, e.target.value))
    );
    on("#prev", "click", () => this._step(-1));
    on("#skip", "click", () => this._step(1));
    on("#quick", "change", (e) => {
      this._quick = e.target.checked;
      storageSet("light_match_quick", this._quick ? "1" : "");
      const order = this._order();
      if (this._quick && !order.includes(this._index)) {
        const open = order.find((i) => !this._profile.cells[i].calibrated);
        this._goto(open ?? order[0] ?? 0);
      } else this._render();
    });
    link("#copymodel", () => this._copyModel(this._cell.key));
    link("#copymodelall", () => this._copyModel("*"));
    on("#save", "click", () => this._save());
    on("#show", "click", () => this._showTarget());
    on("#swatch", "click", () => this._fullScreen());
    on("#auto", "change", (e) => (this._autoShow = e.target.checked));
    link("#reset", () => this._reset(false));
    link("#resetall", () => this._reset(true));
    on("#online", "change", (e) => this._setOnline(e.target.checked));
    link("#checknow", () => this._checkNow());
    on("#colourmode", "change", (e) => this._setColourMode(e.target.checked));
    link("#default", () => {
      const cell = this._cell;
      this._command = structuredClone((cell.defaults && cell.defaults[this._mode]) || cell.default);
      this._render();
      this._preview(true);
    });
    link("#export", () => this._export());
    link("#copyjson", () => this._copyJson());
    const renameAuto = () => {
      if (this._nameEdited) return;
      this._name = autoName(this._make, this._model);
      const el = $("#pname");
      if (el) el.value = this._name;
    };
    on("#make", "input", (e) => {
      this._make = e.target.value;
      renameAuto();
    });
    on("#model", "input", (e) => {
      this._model = e.target.value;
      renameAuto();
    });
    on("#pname", "input", (e) => {
      this._name = e.target.value;
      this._nameEdited = true;
    });
    link("#savelib", () => this._saveToLibrary());
    on("#merge", "change", (e) => (this._merge = e.target.checked));
    on("#keeplib", "change", (e) => (this._keepLib = e.target.checked));
    on("#screenfloor", "input", (e) => {
      this._screenFloor = Number(e.target.value);
      storageSet("light_match_screen_floor", String(this._screenFloor));
      const label = e.target.nextElementSibling;
      if (label) label.textContent = `${this._screenFloor} %`;
      const sw = $("#swatch");
      if (sw && this._cell) sw.style.background = this._targetCss(this._cell);
    });
    on("#filter", "input", (e) => {
      this._filter = e.target.value;
      const pos = e.target.selectionStart;
      this._render();
      const el = $("#filter");
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
    this.shadowRoot.querySelectorAll("input[data-target]").forEach((el) =>
      el.addEventListener("change", () => {
        if (el.checked) this._targets.add(el.dataset.target);
        else this._targets.delete(el.dataset.target);
        this._render();
      })
    );
    this.shadowRoot.querySelectorAll("input[data-group]").forEach((el) =>
      el.addEventListener("change", () => {
        const g = [...this._groups.auto, ...this._groups.manual].find((x) => x.id === el.dataset.group);
        if (!g) return;
        for (const id of g.entry_ids) {
          if (el.checked) this._targets.add(id);
          else this._targets.delete(id);
        }
        this._render();
      })
    );
    for (const kind of ["apply", "export", "json", "rename", "delete", "convert"]) {
      this.shadowRoot.querySelectorAll(`[data-lib-${kind}]`).forEach((el) =>
        el.addEventListener("click", (e) => {
          e.preventDefault();
          this._libAction(kind, el.getAttribute(`data-lib-${kind}`));
        })
      );
    }
    this.shadowRoot.querySelectorAll("[data-db-apply]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.preventDefault();
        this._libAction("db", el.dataset.dbApply);
      })
    );
    for (const kind of ["set", "rename", "delete"]) {
      this.shadowRoot.querySelectorAll(`[data-grp-${kind}]`).forEach((el) =>
        el.addEventListener("click", (e) => {
          e.preventDefault();
          this._groupAction(kind, el.getAttribute(`data-grp-${kind}`));
        })
      );
    }
    on("#grpadd", "click", () => this._groupAction("add"));
    on("#matchscreen", "click", () => this._matchScreen());
    on("#camstart", "click", () => this._camStart());
    on("#camaccept", "click", () => {
      if (this._cam) this._cam.accepted = true;
      this._render();
    });
    link("#camstop", () => this._camStop());
    link("#camrepick", () => {
      if (this._cam) this._cam.regions = {};
      this._render();
    });
    link("#camanchor", () => this._camAnchor());
    on("#camcell", "click", () => this._camRunCell());
    on("#camall", "click", () => this._camRunAll());
    on("#camhalt", "click", () => {
      if (this._cam) this._cam.halt = true;
    });
    on("#camsaveall", "click", () => this._camSaveAll());
    link("#camdiscard", () => {
      this._camResults = null;
      this._render();
    });
    on("#campatch", "click", () => this._camPatch());
    link("#camforget", () => {
      storageSet("light_match_camera_matrix", "");
      this._render();
    });
    link("#camshow", () => this._camShowPatches());
    this.shadowRoot.querySelectorAll('input[name="cammode"]').forEach((el) =>
      el.addEventListener("change", () => {
        this._camMode = el.value;
        this._render();
      })
    );
    const camDetails = $("details.camera");
    if (camDetails) camDetails.addEventListener("toggle", () => (this._camOpen = camDetails.open));
    for (const sel of ["#calscreen", "#caldevice", "#calinstrument", "#calmethod", "#calnotes"]) on(sel, "change", () => this._saveCalibration());
    on("#calnotes", "input", (e) => {
      const n = $("#notecount");
      if (n) n.textContent = `${e.target.value.length}/${NOTES_MAX}`;
    });
    const noise = $("details.noise");
    if (noise) noise.addEventListener("toggle", () => (this._noiseOpen = noise.open));
    on("#avsave", "click", () => this._avoidSave());
    for (const sel of ["#avbright", "#avkelvin", "#avhue", "#avsat"]) on(sel, "input", () => this._avoidRead());
    for (const sel of ["#swfrom", "#swto", "#swstep", "#swat", "#swsecs"]) on(sel, "change", () => this._sweepRead());
    on("#swkind", "change", () => {
      this._avoidRead();
      this._sweepRead();
      const defaults = { brightness: [1, 20, 1], kelvin: [this._entry.min_kelvin, this._entry.max_kelvin, 50], hue: [0, 359, 5] }[this._sweepCfg.kind];
      [this._sweepCfg.from, this._sweepCfg.to, this._sweepCfg.step] = defaults;
      this._render();
    });
    on("#swstart", "click", () => this._sweepStart());
    on("#swstop", "click", () => this._sweepStop(true));
    on("#swmark", "click", () => this._sweepMark());
    const details = $("details.conditions");
    if (details) details.addEventListener("toggle", () => (this._condOpen = details.open));
    link("#readonlyclose", () => {
      this._readOnly = null;
      this._render();
    });
    link("#ghlogin", () => this._githubLogin());
    link("#ghcancel", () => {
      this._ghCode = null;
      this._render();
    });
    link("#ghlogout", async () => {
      try {
        this._github = await this._ws("github/logout");
      } catch (err) {
        this._flash(`Not signed out: ${err.message || err}`);
      }
      this._render();
    });
    this.shadowRoot.querySelectorAll("[data-rate-up],[data-rate-down]").forEach((el) =>
      el.addEventListener("click", (e) => {
        e.preventDefault();
        const up = el.hasAttribute("data-rate-up");
        this._libAction(up ? "up" : "down", el.getAttribute(up ? "data-rate-up" : "data-rate-down"));
      })
    );
    link("#pastetoggle", () => {
      this._pasteOpen = !this._pasteOpen;
      this._render();
    });
    on("#jsonin", "input", (e) => (this._pasteText = e.target.value));
    on("#pastego", "click", () => this._importText(this._pasteText || "", Boolean(this._merge)));
    on("#copyfrom", "change", (e) => (this._copyFromId = e.target.value));
    on("#copygo", "click", () => this._copyFrom());
    link("#share", () => {
      this._shareOpen = true;
      this._shareResult = null;
      this._render();
    });
    on("#sharego", "click", () => this._share());
    on("#shareclose", "click", () => {
      this._shareOpen = false;
      this._render();
    });
    on("#import", "change", (e) => {
      const file = e.target.files[0];
      if (file) this._import(file, Boolean(this._merge));
    });
    this.shadowRoot.querySelectorAll("button.cell").forEach((el) =>
      el.addEventListener("click", () => this._goto(Number(el.dataset.index)))
    );
  }
}

if (!customElements.get("light-match-panel")) {
  customElements.define("light-match-panel", LightMatchPanel);
}
