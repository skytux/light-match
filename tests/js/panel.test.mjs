// Panel helpers, run with `node --test tests/js` (no browser: the custom
// element class is defined against stubs and the module-level helpers are read
// from the script's context).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../../custom_components/light_match/frontend/light-match-panel.js", import.meta.url), "utf8");
const store = new Map();
const ctx = vm.createContext({
  HTMLElement: class {},
  customElements: { get: () => undefined, define: () => {} },
  localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) },
  crypto: globalThis.crypto,
  Math,
  Date,
});
vm.runInContext(source, ctx);
const { screenLevel, xyToCss, autoName, fileName, screenFloor, lightness, guessDevice, formatOf } = ctx;

const D65 = [0.3127, 0.329];
const maxChannel = (css) => Math.max(...css.match(/\d+/g).map(Number));

test("lightness follows CIE L*", () => {
  assert.equal(lightness(0), 0);
  assert.ok(Math.abs(lightness(1) - 100) < 1e-9);
  assert.ok(Math.abs(lightness(0.18) - 49.5) < 0.1);
});

test("a lit lamp never looks black: 1 % starts near the floor, 100 % is screen white", () => {
  const low = screenLevel(0.01);
  assert.ok(low > 0.54 && low < 0.56, String(low));
  assert.equal(screenLevel(1), 1);
  assert.equal(screenLevel(0.01, 0), lightness(0.01) / 100);
  // monotonic
  let last = 0;
  for (const out of [0.001, 0.01, 0.05, 0.2, 0.5, 1]) {
    const v = screenLevel(out);
    assert.ok(v > last);
    last = v;
  }
});

test("the swatch's strongest channel is the screen level", () => {
  assert.equal(xyToCss(D65, 1), "rgb(255, 255, 255)");
  const low = maxChannel(xyToCss(D65, 0.01));
  assert.ok(Math.abs(low - Math.round(255 * screenLevel(0.01))) <= 1, String(low));
  assert.ok(maxChannel(xyToCss(D65, 0.01, 0)) < 30);
  // a saturated red keeps its hue at low output
  const [r, g, b] = xyToCss([0.68, 0.31], 0.05).match(/\d+/g).map(Number);
  assert.ok(r > 150 && g < r / 2 && b < r / 2);
});

test("the screen floor is remembered, with a default", () => {
  assert.equal(screenFloor(), 50);
  store.set("light_match_screen_floor", "30");
  assert.equal(screenFloor(), 30);
  store.set("light_match_screen_floor", "nonsense");
  assert.equal(screenFloor(), 50);
});

test("auto names: make_model_date_random", () => {
  const name = autoName("WiZ", "ESP01 SHRGB/03", new Date(2026, 10, 22));
  assert.match(name, /^WiZ_ESP01_SHRGB_03_2026-11-22_[a-z0-9]{5}$/);
  assert.match(autoName("", "", new Date(2026, 0, 2)), /^profile_2026-01-02_[a-z0-9]{5}$/);
  assert.notEqual(autoName("A", "B"), autoName("A", "B"));
  assert.equal(fileName("My lamp"), "My_lamp.light-match.json");
  assert.equal(fileName(""), "profile.light-match.json");
});

test("device guess and format version", () => {
  assert.equal(guessDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP1A) AppleWebKit"), "Pixel 8");
  assert.equal(guessDevice("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit", { platform: "Android" }), "Android");
  assert.equal(guessDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)"), "iPhone");
  assert.equal(guessDevice("x", { model: "SM-S911B" }), "SM-S911B");
  assert.equal(guessDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "Windows");
  assert.equal(formatOf({}), 1);
  assert.equal(formatOf({ format_version: 3 }), 3);
  assert.equal(formatOf({ format_version: "3" }), 1);
});

function loadPanel(extra = {}) {
  let Panel;
  const shadow = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
  const ctx2 = vm.createContext({
    HTMLElement: class {
      attachShadow() {
        this.shadowRoot = shadow;
        return shadow;
      }
    },
    customElements: { get: () => undefined, define: (_n, cls) => (Panel = cls) },
    localStorage: { getItem: () => null, setItem: () => {} },
    crypto: globalThis.crypto,
    structuredClone: globalThis.structuredClone,
    ...extra,
  });
  vm.runInContext(source, ctx2);
  return { Panel, shadow };
}

test("the panel renders the export, profile and group cards", async () => {
  const { Panel, shadow } = loadPanel();
  const entry = (id, title) => ({
    entry_id: id, title, entity_id: `light.${id}`, make: "Acme", model: "Glow 9", modes: { color: "hs", white: "color_temp" },
    floor: 0, calibrated: 1, total: 2, behaviour: "smart", device: {}, model_profile: null,
  });
  const replies = {
    "light_match/entries": { entries: [entry("a", "Desk"), entry("b", "Hall")] },
    "light_match/settings": { online_update: false, online_profiles: [] },
    "light_match/profiles/browse": {
      mine: [{ id: "m1", name: "Acme_Glow_9_2026-11-22_ab12c", make: "Acme", model: "Glow 9", cells: 3, date: "2026-11-22" }],
      builtin: [{ id: "wiz/x", name: "WiZ X", make: "WiZ", models: ["X"], cells: 5, method: "by_eye" }],
      community: [{ id: "imported/y", name: "Y", make: "Y", models: ["Y1"], cells: 0, method: "imported" }],
    },
    "light_match/groups": { auto: [{ id: "auto:acme:glow9", name: "Acme Glow 9", entry_ids: ["a", "b"], auto: true }], manual: [] },
    "light_match/profile": {
      calibrated: 1, total: 1, quick: [], min_kelvin: 2200, max_kelvin: 6500, modes: { color: "hs", white: "color_temp" },
      cells: [{ key: "color:red:1", kind: "color", name: "red", hue: 0, brightness: 1, source: "user", calibrated: true, mode: "hs",
        command: { brightness: 3, hs_color: [0, 100] }, target: { xy: [0.68, 0.31], relative_output: 0.01 } }],
    },
  };
  const panel = new Panel();
  panel._hass = { callWS: async (msg) => structuredClone(replies[msg.type]), states: {} };
  await panel._init();
  const html = shadow.innerHTML;
  for (const text of ["My calibrations", "Built-in", "Community", "Lamp groups", "Apply to", "Acme Glow 9 (2, same make and model)", "Save to my library", "Screen floor"]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /id="pname" value="Acme_Glow_9_\d{4}-\d\d-\d\d_[a-z0-9]{5}"/);
  assert.ok(html.includes('data-target="a"') && html.includes('data-target="b"'));
  // the current lamp is the default target; the uncalibrated community profile has no apply link
  assert.match(html, /checked> Desk/);
  assert.ok(!html.includes('data-db-apply="imported/y"') && html.includes('data-db-apply="wiz/x"'));
});

test("calibration details, badges, read-only profiles and GitHub rating render (escaped)", async () => {
  const { Panel, shadow } = loadPanel();
  const entry = {
    entry_id: "a", title: "Desk", entity_id: "light.a", make: "Acme", model: "Glow 9", modes: { color: "hs", white: "color_temp" },
    floor: 0, calibrated: 1, total: 1, behaviour: "smart", device: {}, model_profile: null, format_version: 2,
    calibration: { method: "lux_meter", screen_conditions_confirmed: true, screen_matched: true, reference_device: "Pixel <8>" },
    notes: "Frosted <b>globe</b>",
  };
  const replies = {
    "light_match/entries": { entries: [entry] },
    "light_match/settings": { online_update: true, online_profiles: [], last_check: null },
    "light_match/profiles/browse": {
      mine: [
        { id: "m1", name: "Old", cells: 3, date: "2026-11-22", format_version: 1, convertible: true },
        { id: "m2", name: "Future", cells: 3, date: "2026-11-22", format_version: 3, read_only: true },
      ],
      builtin: [{ id: "wiz/x", name: "WiZ X", make: "WiZ", models: ["X"], cells: 5, method: "by_eye", good_practice: true,
        notes: "<script>x</script>", discussion: "https://github.com/acme/p/discussions/1" }],
      community: [{ id: "on/new", name: "New", make: "Y", models: ["Y1"], cells: 4, method: "by_eye", read_only: true }],
    },
    "light_match/groups": { auto: [], manual: [] },
    "light_match/github/status": { enabled: true, signed_in: true, login: "octo" },
    "light_match/profile": {
      calibrated: 1, total: 1, quick: [], min_kelvin: 2200, max_kelvin: 6500, modes: { color: "hs", white: "color_temp" },
      cells: [{ key: "white:6500:100", kind: "white", kelvin: 6500, brightness: 100, source: "user", calibrated: true, mode: "color_temp",
        command: { brightness: 255, color_temp_kelvin: 6500 }, target: { xy: [0.3127, 0.329], relative_output: 1 } }],
    },
  };
  const panel = new Panel();
  panel._hass = { callWS: async (msg) => structuredClone(replies[msg.type]), states: {} };
  await panel._init();
  const html = shadow.innerHTML;
  for (const text of ["Match screen to lamp", "I calibrated under these conditions", "auto-brightness off", "Natural or sRGB",
    "good practice", "newer format, read-only", "Update Light Match to use this profile", "Convert to the current format",
    'data-rate-up="wiz/x"', "Sign out of GitHub", "octo", "Frosted &lt;b&gt;globe&lt;/b&gt;", "Pixel &lt;8&gt;", "&lt;script&gt;",
    `id="calscreen" checked`, "/500", 'value="lux_meter" selected']) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes("<script>x") && !html.includes("<b>globe"));
  assert.ok(!html.includes('data-lib-apply="m2"') && html.includes('data-lib-apply="m1"'));
  assert.ok(!html.includes('data-db-apply="on/new"'));
  assert.ok(!/turn the screen down/i.test(html));
  assert.equal(panel._matchCell().key, "white:6500:100");
});

test("camera card: start, the Chrome-on-Android box when nothing locks, and the HA-app camera refusal", async () => {
  const refused = Object.assign(new Error("denied"), { name: "NotAllowedError" });
  const { Panel, shadow } = loadPanel({
    navigator: { mediaDevices: { getUserMedia: async () => Promise.reject(refused) } },
    setTimeout,
  });
  const entry = {
    entry_id: "a", title: "Desk", entity_id: "light.a", make: "Acme", model: "Glow 9", modes: { color: "hs", white: "color_temp" },
    floor: 0, calibrated: 0, total: 1, behaviour: "smart", device: {}, model_profile: null, format_version: 2, calibration: {},
  };
  const replies = {
    "light_match/entries": { entries: [entry] },
    "light_match/settings": { online_update: false, online_profiles: [] },
    "light_match/profiles/browse": { mine: [], builtin: [], community: [] },
    "light_match/groups": { auto: [], manual: [] },
    "light_match/profile": {
      calibrated: 0, total: 1, quick: [], min_kelvin: 2200, max_kelvin: 6500, modes: { color: "hs", white: "color_temp" },
      cells: [{ key: "white:6500:100", kind: "white", kelvin: 6500, brightness: 100, source: "default", calibrated: false, mode: "color_temp",
        command: { brightness: 255, color_temp_kelvin: 6500 }, target: { xy: [0.3127, 0.329], relative_output: 1 } }],
    },
  };
  const panel = new Panel();
  panel._hass = { callWS: async (msg) => structuredClone(replies[msg.type]), states: {} };
  await panel._init();
  let html = shadow.innerHTML;
  for (const text of ["Camera calibration (rough)", "Start camera", "Without a reference lamp", "not a colour meter"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(html.includes("camera (rough)"));

  // a device that locked nothing: the recommendation comes first
  panel._cam = { plan: { wb: false, exposure: false, focus: true }, accepted: false, regions: {}, log: [], wrap: null };
  panel._render();
  html = shadow.innerHTML;
  for (const text of ["Use Chrome on an Android phone for camera calibration.", "automatic white balance and automatic exposure",
    "Safari's engine", "Firefox", "white balance <b>not locked</b>", "exposure <b>not locked</b>", "focus locked",
    "Continue anyway (very rough)", "Stop camera"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(!html.includes("Auto-match this cell"));
  panel._cam.accepted = true;
  panel._render();
  html = shadow.innerHTML;
  assert.ok(html.includes("Auto-match this cell") && html.includes("very rough") && html.includes("Measure 100 % anchor"));
  panel._cam = null;

  // the Home Assistant app refuses the camera
  await panel._camStart();
  html = shadow.innerHTML;
  assert.ok(html.includes("open this page in Chrome on an Android phone"));
  assert.ok(html.includes("Safari's engine") && html.includes("Try again"));
});

test("noise killer: range text is parsed, formatted and marked", () => {
  const { parseRanges, formatRanges, markNoisy } = ctx;
  assert.deepEqual(JSON.parse(JSON.stringify(parseRanges("1-8, 40 – 45; 60", "brightness"))), { ranges: [[1, 8], [40, 45], [60, 60]], error: null });
  assert.deepEqual(JSON.parse(JSON.stringify(parseRanges("9-3", "brightness").ranges)), [[3, 9]]);
  assert.deepEqual(JSON.parse(JSON.stringify(parseRanges("350-10", "hue").ranges)), [[350, 10]]);
  assert.deepEqual(JSON.parse(JSON.stringify(parseRanges("", "kelvin").ranges)), []);
  assert.ok(parseRanges("5-200", "brightness").error);
  assert.ok(parseRanges("abc", "kelvin").error);
  assert.equal(formatRanges([[1, 8], [60, 60]]), "1-8, 60");
  // consecutive sweep steps join one range; a gap starts a new one
  let text = markNoisy("", 3, 1);
  text = markNoisy(text, 4, 1);
  text = markNoisy(text, 9, 1);
  assert.equal(text, "3-4, 9");
  assert.equal(markNoisy("2700", 2750, 50, "kelvin"), "2700-2750");
  assert.equal(markNoisy("355", 0, 5, "hue"), "355-0");
});

test("noise killer card renders the saved ranges and the sweep", async () => {
  const { Panel, shadow } = loadPanel();
  const entry = {
    entry_id: "a", title: "Desk", entity_id: "light.a", make: "Acme", model: "Glow 9", modes: { color: "hs", white: "color_temp" },
    floor: 0, calibrated: 0, total: 1, behaviour: "smart", device: {}, model_profile: null, min_kelvin: 2200, max_kelvin: 6500,
    avoid: { brightness: [[1, 8]], hue: [[350, 10]], min_sat: 30 },
  };
  const sent = [];
  const replies = {
    "light_match/entries": { entries: [entry] },
    "light_match/settings": null,
    "light_match/profiles/browse": { mine: [], builtin: [], community: [] },
    "light_match/groups": { auto: [], manual: [] },
    "light_match/avoid/set": { avoid: { kelvin: [[2700, 2900]] } },
    "light_match/profile": {
      calibrated: 0, total: 1, quick: [], min_kelvin: 2200, max_kelvin: 6500, modes: { color: "hs", white: "color_temp" },
      cells: [{ key: "white:6500:100", kind: "white", kelvin: 6500, brightness: 100, source: "default", calibrated: false, mode: "color_temp",
        command: { brightness: 255, color_temp_kelvin: 6500 }, target: { xy: [0.3127, 0.329], relative_output: 1 } }],
    },
  };
  const panel = new Panel();
  panel._hass = { callWS: async (msg) => { sent.push(msg); return structuredClone(replies[msg.type]); }, states: {} };
  await panel._init();
  let html = shadow.innerHTML;
  for (const text of ["Noise killer", "2 ranges", 'id="avbright" value="1-8"', 'id="avhue" value="350-10"', 'id="avsat" value="30"', "Find the noisy spots", "Seconds per step"]) {
    assert.ok(html.includes(text), text);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(panel._sweepCommand("brightness", 8, 50))), { brightness: 20 });
  assert.deepEqual(JSON.parse(JSON.stringify(panel._sweepCommand("kelvin", 2700, 50))), { brightness: 128, color_temp_kelvin: 2700 });
  assert.deepEqual(JSON.parse(JSON.stringify(panel._sweepCommand("hue", 370, 10))), { brightness: 26, hs_color: [10, 100] });
  // saving sends the parsed ranges and shows what the integration kept
  panel._avoidDraft = { brightness: "", kelvin: "2700-2900", hue: "", min_sat: "" };
  await panel._avoidSave();
  const save = sent.find((m) => m.type === "light_match/avoid/set");
  assert.deepEqual(JSON.parse(JSON.stringify(save.avoid)), { kelvin: [[2700, 2900]] });
  html = shadow.innerHTML;
  assert.ok(html.includes('id="avkelvin" value="2700-2900"') && html.includes("1 range<"));
  // a bad range is refused before anything is sent
  panel._avoidDraft.brightness = "5-500";
  const before = sent.length;
  await panel._avoidSave();
  assert.equal(sent.length, before);
  assert.ok(shadow.innerHTML.includes("brightness: 5-500: use 0-100"));
});

test("a lamp whose cells fail to load keeps no stale cells; reset errors and a second camera start are handled", async () => {
  let cameraCalls = 0;
  let refuse;
  const { Panel, shadow } = loadPanel({
    navigator: { mediaDevices: { getUserMedia: () => { cameraCalls++; return new Promise((_, reject) => (refuse = reject)); } } },
  });
  const entry = (id, title) => ({
    entry_id: id, title, entity_id: `light.${id}`, make: "Acme", model: "Glow 9", modes: { color: "hs", white: "color_temp" },
    floor: 0, calibrated: 0, total: 1, behaviour: "smart", device: {}, model_profile: null,
  });
  const replies = {
    "light_match/entries": { entries: [entry("a", "Desk"), entry("b", "Hall")] },
    "light_match/settings": null,
    "light_match/profiles/browse": { mine: [], builtin: [], community: [] },
    "light_match/groups": { auto: [], manual: [] },
    "light_match/profile": {
      calibrated: 0, total: 1, quick: ["white:6500:100"], min_kelvin: 2200, max_kelvin: 6500, modes: { color: "hs", white: "color_temp" },
      cells: [{ key: "white:6500:100", kind: "white", kelvin: 6500, brightness: 100, source: "default", calibrated: false, mode: "color_temp",
        command: { brightness: 255, color_temp_kelvin: 6500 }, target: { xy: [0.3127, 0.329], relative_output: 1 } }],
    },
  };
  const panel = new Panel();
  panel._hass = {
    callWS: async (msg) => {
      if (msg.type === "light_match/cell/reset") throw new Error("busy");
      if (msg.type === "light_match/profile" && msg.entry_id === "b") throw new Error("gone");
      return structuredClone(replies[msg.type]);
    },
    states: {},
  };
  await panel._init();
  assert.equal(panel._cell.key, "white:6500:100");

  // a failed reset is reported, not thrown
  await panel._reset(false);
  assert.equal(panel._message, "Not reset: busy");

  // switching to a lamp whose cells do not load leaves no cells of the old lamp to save
  await assert.rejects(panel._selectEntry("b"));
  assert.equal(panel._profile, null);
  assert.equal(panel._cell, null);
  panel._quick = true;
  assert.equal(panel._order().length, 0);
  panel._render();
  assert.ok(shadow.innerHTML.includes("The cells of this lamp are not loaded."));
  assert.ok(!shadow.innerHTML.includes('id="save"'));

  // a second tap on Start camera while the first waits opens no second stream
  const first = panel._camStart();
  await panel._camStart();
  refuse(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
  await first;
  assert.equal(cameraCalls, 1);
  assert.ok(panel._camError);
});
