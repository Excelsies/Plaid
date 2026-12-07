import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import St from 'gi://St';
import { makeSelf, fakeWin } from '../helpers.mjs';
import { sessionState } from '../../extensions/modules/session-state.js';

// Per-window Flair. The exclude lists say how a window starts, a key turns
// its border or all of its Flair on or off while it is open, and the settings'
// own switches stay the master. One function answers it (windows.flairFor)
// and each effect asks it where it is attached.

const ALL_ON = { 'borders-enabled': true, 'rounded-corners': true, 'border-radius': 12, 'window-blur': true };
const MODULES = new URL('../../extensions/modules/', import.meta.url).pathname;

function flairSelf(settings = {}) {
  const values = { ...ALL_ON, 'active-border-width': 4, 'inactive-border-width': 4,
    'active-border-color': ['#ff0000'], ...settings };
  const self = makeSelf(values);
  self._settingsValues = values;
  self.borders.updateBorders = () => { self._passes = (self._passes ?? 0) + 1; };
  self._popups = [];
  self.workspaces.showPopup = (title, subtitle) => self._popups.push([title, subtitle]);
  return self;
}

function app(instance = 'tidalviz', opts = {}) {
  const w = fakeWin({ instance, actor: {}, ...opts });
  w.get_id = () => w._testId;
  w.get_workspace = () => null;
  return w;
}
const flair = (self, win) => self.windows.flairFor(win);
const shown = (f) => ['border', 'corners', 'blur'].filter(e => f[e]).join('+') || 'none';

test('flairFor: every window shows all Flair by default; the lists are empty in the schema', () => {
  const xml = readFileSync(new URL('../../extensions/schemas/org.gnome.shell.extensions.plaid.gschema.xml', import.meta.url), 'utf8');
  for (const key of ['blur-exclude', 'border-exclude', 'flair-exclude'])
    assert.match(xml, new RegExp(`<key name="${key}" type="as">\\s*<default>\\[\\]</default>`), key);
  assert.equal(shown(flair(flairSelf(), app())), 'border+corners+blur');
});

// [settings, key state for the window, what shows]
const TABLE = [
  ['no list, no key', {}, null, 'border+corners+blur'],
  ['border-exclude', { 'border-exclude': ['tidalviz'] }, null, 'corners+blur'],
  ['blur-exclude', { 'blur-exclude': ['tidalviz'] }, null, 'border+corners'],
  ['flair-exclude', { 'flair-exclude': ['tidalviz'] }, null, 'none'],
  ['flair-exclude wins over the others', { 'flair-exclude': ['tidalviz'], 'border-exclude': ['other'], 'blur-exclude': ['other'] }, null, 'none'],
  ['another app listed', { 'flair-exclude': ['other'], 'border-exclude': ['other'], 'blur-exclude': ['other'] }, null, 'border+corners+blur'],
  ['a key turns a border-excluded border on', { 'border-exclude': ['tidalviz'] }, { border: true }, 'border+corners+blur'],
  ['a key turns a flair-excluded border on, alone', { 'flair-exclude': ['tidalviz'] }, { border: true }, 'border'],
  ['a key turns all of a flair-excluded window on', { 'flair-exclude': ['tidalviz'] }, { border: true, corners: true, blur: true }, 'border+corners+blur'],
  ['a key turns an unlisted border off', {}, { border: false }, 'corners+blur'],
  ['a key turns all Flair off', {}, { border: false, corners: false, blur: false }, 'none'],
  ['a key turns a blur-excluded blur on', { 'blur-exclude': ['tidalviz'] }, { blur: true }, 'border+corners+blur'],
  ['borders off in the settings: a key cannot turn one on', { 'borders-enabled': false }, { border: true }, 'corners+blur'],
  ['rounded corners off in the settings', { 'rounded-corners': false }, { corners: true }, 'border+blur'],
  ['radius 0 is corners off', { 'border-radius': 0 }, { corners: true }, 'border+blur'],
  ['blur off in the settings', { 'window-blur': false }, { blur: true }, 'border+corners'],
  ['all off in the settings', { 'borders-enabled': false, 'rounded-corners': false, 'window-blur': false }, { border: true, corners: true, blur: true }, 'none'],
];

for (const [name, settings, forced, want] of TABLE) {
  test(`flairFor: ${name} -> ${want}`, () => {
    const self = flairSelf(settings);
    const win = app();
    if (forced) self._flairOverrides.set(win, forced);
    assert.equal(shown(flair(self, win)), want);
  });
}

test('flairFor: a list matches the WM_CLASS instance, the class or the app ID, in any case', () => {
  for (const key of ['border-exclude', 'flair-exclude', 'blur-exclude']) {
    const self = flairSelf({ [key]: ['TidalViz'] });
    const effect = key === 'blur-exclude' ? 'blur' : 'border';
    for (const opts of [{ instance: 'tidalviz' }, { wmClass: 'Tidalviz' }, { appId: 'TIDALVIZ' }])
      assert.equal(flair(self, fakeWin(opts))[effect], false, `${key} ${JSON.stringify(opts)}`);
    assert.equal(flair(self, fakeWin({ instance: 'tidal' }))[effect], true, `${key}: a prefix is not a match`);
    assert.equal(flair(self, fakeWin({}))[effect], true, `${key}: a window with no class`);
  }
});

test('flairFor: the Background App shows nothing, whatever a key set; no settings, nothing', () => {
  const self = flairSelf();
  const bg = app('mpv');
  self._backgroundAppWin = bg;
  self._flairOverrides.set(bg, { border: true, corners: true, blur: true });
  assert.equal(shown(flair(self, bg)), 'none');
  assert.equal(shown(self.windows.flairFor(app(), null)), 'none');
  assert.equal(shown(self.windows.flairFor(null)), 'none');
});

// A stub actor tree, enough for a widget border.
class A {
  constructor(p = {}) { Object.assign(this, { x: 0, y: 0, width: 0, height: 0, visible: true }, p); this.children = []; this.parent = null; }
  add_child(c) { this.children.push(c); c.parent = this; }
  remove_child(c) { this.children = this.children.filter(x => x !== c); c.parent = null; }
  get_parent() { return this.parent; }
  get_last_child() { return this.children.at(-1) ?? null; }
  get_previous_sibling() { return null; }
  set_position(x, y) { this.x = x; this.y = y; }
  set_size(w, h) { this.width = w; this.height = h; }
  set_style(s) { this.style = s; }
  destroy() { this.parent?.remove_child(this); this.destroyed = true; }
  connectObject() {}
  disconnectObject() {}
  queue_repaint() {}
}

function withWidgets(fn) {
  const old = { W: St.Widget, D: St.DrawingArea };
  St.Widget = A; St.DrawingArea = A;
  try { return fn(); } finally { St.Widget = old.W; St.DrawingArea = old.D; }
}

function bordered(self, instance = 'tidalviz') {
  const actor = new A();
  const frame = { x: 0, y: 0, width: 400, height: 300 };
  const win = fakeWin({ instance, frame, actor });
  const ensure = () => self.borders.ensureWindowBorder(win, actor, frame, true);
  return { win, actor, frame, ensure };
}

test('border: a window whose border is off gets none, and one it has is removed, with its scratchpad ring', () => {
  withWidgets(() => {
    for (const [name, off] of [
      ['border-exclude', (self) => self._settings.set_strv('border-exclude', ['tidalviz'])],
      ['flair-exclude', (self) => self._settings.set_strv('flair-exclude', ['tidalviz'])],
      ['a key', (self, win) => self._flairOverrides.set(win, { border: false })],
    ]) {
      const self = flairSelf({ 'gradient-borders': false, 'border-exclude': [], 'flair-exclude': [] });
      const t = bordered(self);
      self._scratchpadWindows = new Set([t.win]);
      self._scratchpadRings = new Map();
      t.ensure();
      assert.ok(self._windowBorders.has(t.win), `${name}: a border to start with`);
      assert.ok(self._scratchpadRings.has(t.win), `${name}: and a ring`);
      off(self, t.win);
      assert.equal(t.ensure(), false, name);
      assert.equal(self._windowBorders.has(t.win), false, `${name}: border removed`);
      assert.equal(self._scratchpadRings.has(t.win), false, `${name}: ring removed`);
      const other = bordered(self, 'kitty');
      other.ensure();
      assert.ok(self._windowBorders.has(other.win), `${name}: another window keeps its border`);
    }
  });
});

test('border: it follows its own window\'s corners, as it does the setting', () => {
  withWidgets(() => {
    const self = flairSelf({ 'gradient-borders': false, 'border-radius': 15 });
    const round = bordered(self, 'kitty'), plain = bordered(self);
    self._flairOverrides.set(plain.win, { corners: false });
    round.ensure();
    plain.ensure();
    assert.match(self._windowBorders.get(round.win).style, /border-radius: 19px/, 'hugging the masked corner');
    assert.match(self._windowBorders.get(plain.win).style, /border-radius: 15px/, 'as with Rounded Corners off');
  });
});

test('mask: a window whose corners are off gets no mask, and one it has is torn down', () => {
  for (const [name, off] of [
    ['flair-exclude', (self) => self._settings.set_strv('flair-exclude', ['tidalviz'])],
    ['a key', (self, win) => self._flairOverrides.set(win, { corners: false })],
  ]) {
    const self = flairSelf({ 'flair-exclude': [] });
    const win = app(), other = app('kitty');
    const torn = [];
    self.masks.teardown = (rec) => torn.push(rec.id);
    self._windowMasks.set(win, { id: 'mine' });
    self._windowMasks.set(other, { id: 'other' });
    off(self, win);
    self.masks.ensureWindowMask(win, {}, 12);
    self.masks.ensureWindowMask(other, {}, 12);
    assert.deepEqual(torn, ['mine'], name);
    assert.equal(self._windowMasks.has(win), false, name);
    assert.equal(self._windowMasks.get(other).id, 'other', name);
  }
});

test('blur: a window whose blur is off gets none and loses the one it has; its blur is square where its corners are off', () => {
  for (const [name, off] of [
    ['blur-exclude', (self) => self._settings.set_strv('blur-exclude', ['tidalviz'])],
    ['flair-exclude', (self) => self._settings.set_strv('flair-exclude', ['tidalviz'])],
    ['a key', (self, win) => self._flairOverrides.set(win, { blur: false })],
  ]) {
    const self = flairSelf({ 'blur-exclude': [], 'flair-exclude': [] });
    self._windowBlurs = new Map();
    const win = app(), other = app('kitty');
    const actor = { add_effect_with_name() {} };
    const record = () => ({ _sibling: null, get_actor: () => actor });
    self._windowBlurs.set(win, record());
    self._windowBlurs.set(other, record());
    assert.equal(self.blur.blurs(win), true, name);
    off(self, win);
    assert.equal(self.blur.blurs(win), false, name);
    assert.equal(self.blur.blurs(other), true, name);
    self.blur.ensureWindowBlur(win, actor);
    assert.deepEqual([...self._windowBlurs.keys()], [other], `${name}: its blur is gone, the other window's stays`);
  }
  const self = flairSelf({ 'border-radius': 15 });
  const win = app(), other = app('kitty');
  self._flairOverrides.set(win, { corners: false });
  assert.equal(self.blur.blurCornerRadius(win), 0);
  assert.equal(self.blur.blurCornerRadius(other), 15);
  // In a pass the radius comes from the pass's settings, as the rest does.
  const pass = self.borders.settingsMemo();
  assert.equal(self.blur.blurCornerRadius(other, pass), 15);
  self._settingsValues['border-radius'] = 9;
  assert.equal(self.blur.blurCornerRadius(other, pass), 15, 'the pass keeps the radius it read');
  assert.equal(self.blur.blurCornerRadius(other), 9);
  assert.equal(self.blur.blurCornerRadius(win, pass), 0);
});

test('a borders pass decides once per window: each list is read once, and the next pass decides again', () => {
  const self = flairSelf({ 'border-exclude': ['kitty'], 'flair-exclude': ['mpv'], 'blur-exclude': ['foot'] });
  const reads = {};
  const live = self._settings.get_strv.bind(self._settings);
  self._settings.get_strv = (key) => { reads[key] = (reads[key] ?? 0) + 1; return live(key); };
  const wins = [app(), app('kitty'), app('mpv'), app('foot')];
  const want = ['border+corners+blur', 'corners+blur', 'none', 'border+corners'];
  const pass = self.borders.settingsMemo();
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(wins.map(w => shown(self.windows.flairFor(w, pass))), want);
    for (const w of wins) { self.blur.blurs(w, pass); self.blur.blurCornerRadius(w, pass); self.masks.maskedOpacity(w, pass); }
  }
  assert.deepEqual(reads, { 'flair-exclude': 1, 'border-exclude': 1, 'blur-exclude': 1 });
  // Nothing carries over: a key pressed after that pass shows in the next one, and at once
  // for a caller outside a pass.
  self._flairOverrides.set(wins[0], { border: false });
  assert.equal(shown(self.windows.flairFor(wins[0], pass)), 'border+corners+blur', 'the finished pass keeps its answer');
  assert.equal(shown(self.windows.flairFor(wins[0], self.borders.settingsMemo())), 'corners+blur');
  assert.equal(shown(self.windows.flairFor(wins[0])), 'corners+blur');
  self._flairOverrides.set(wins[0], { border: true });
  assert.equal(shown(self.windows.flairFor(wins[0])), 'border+corners+blur', 'outside a pass nothing is kept');
});

test('a list is read only when its answer is needed', () => {
  const self = flairSelf({ 'borders-enabled': false });
  const reads = [];
  const live = self._settings.get_strv.bind(self._settings);
  self._settings.get_strv = (key) => { reads.push(key); return live(key); };
  let names = 0;
  const classes = self.winClassCandidates.bind(self);
  self.winClassCandidates = (w) => { names++; return classes(w); };
  const win = app();
  self.windows.flairFor(win);
  assert.deepEqual(reads.sort(), ['blur-exclude', 'flair-exclude'], 'borders are off: border-exclude is not read');
  assert.equal(names, 0, 'empty lists: the window\'s class is not looked up');
  reads.length = 0;
  self._flairOverrides.set(win, { border: true, corners: true, blur: true });
  self.windows.flairFor(win);
  assert.deepEqual(reads, [], 'a window whose key set every effect asks no list');
});

test('a list change reaches every window that has the effect, not only the active workspace', () => {
  for (const [key, effect, map] of [
    ['border-exclude', 'border', '_windowBorders'],
    ['flair-exclude', 'corners', '_windowMasks'],
    ['blur-exclude', 'blur', '_windowBlurs'],
    ['flair-exclude', 'blur', '_windowBlurs'],
    ['flair-exclude', 'border', '_windowBorders'],
  ]) {
    const self = flairSelf();
    for (const m of ['_windowBorders', '_windowMasks', '_windowBlurs']) self[m] = new Map();
    const listed = app(), kept = app('kitty'), keyed = app();
    self._flairOverrides.set(keyed, { [effect]: true });
    for (const w of [listed, kept, keyed]) self[map].set(w, {});
    const drop = (w) => self[map].delete(w);
    self.borders.removeWidgetBorder = drop;
    self.masks.removeMask = drop;
    self.blur.removeBlur = drop;
    self.borders.applyFlairLists();
    assert.equal(self[map].size, 3, `${key}/${effect}: an empty list takes nothing off`);
    assert.equal(self._passes, 1);
    self._settings.set_strv(key, ['tidalviz']);
    self.borders.applyFlairLists();
    assert.deepEqual([...self[map].keys()], [kept, keyed], `${key}/${effect}: off the listed window, kept on the others and on the one a key turned on`);
    assert.equal(self._passes, 2, 'and a pass follows');
  }
});

function focus(win) { globalThis.global.display.focus_window = win; }

test('border key: flips the focused window\'s border only, and asks for a pass', () => {
  const self = flairSelf();
  const win = app('tidalviz', { wmClass: 'Tidalviz' }), other = app('kitty');
  focus(win);
  self.actions.toggleWindowFlair(false);
  assert.equal(shown(flair(self, win)), 'corners+blur');
  assert.equal(shown(flair(self, other)), 'border+corners+blur', 'one window, not its app or the rest');
  assert.equal(self._passes, 1);
  assert.deepEqual(self._popups.at(-1), ['Border Off', 'Tidalviz']);
  self.actions.toggleWindowFlair(false);
  assert.equal(shown(flair(self, win)), 'border+corners+blur');
  assert.deepEqual(self._popups.at(-1)[0], 'Border On');
  // What the Flair key set for the corners and the blur stays as it was.
  self.actions.toggleWindowFlair(true);
  self.actions.toggleWindowFlair(false);
  assert.equal(shown(flair(self, win)), 'border');
});

test('Flair key: all off while any of it shows, all on once none does, from every start', () => {
  for (const start of [{}, { border: false }, { corners: false, blur: false }, { border: false, corners: false, blur: true }]) {
    const self = flairSelf();
    const win = app();
    self._flairOverrides.set(win, start);
    focus(win);
    self.actions.toggleWindowFlair(true);
    assert.equal(shown(flair(self, win)), 'none', JSON.stringify(start));
    self.actions.toggleWindowFlair(true);
    assert.equal(shown(flair(self, win)), 'border+corners+blur', JSON.stringify(start));
  }
  const self = flairSelf();
  const win = app();
  self._flairOverrides.set(win, { border: false, corners: false, blur: false });
  focus(win);
  self.actions.toggleWindowFlair(true);
  assert.equal(shown(flair(self, win)), 'border+corners+blur', 'none showing: on');
});

test('keys on a listed window turn its Flair on and leave the lists as they were', () => {
  const lists = { 'flair-exclude': ['tidalviz'], 'border-exclude': ['tidalviz'], 'blur-exclude': ['tidalviz'] };
  const self = flairSelf(lists);
  self._settings.set_strv = () => assert.fail('a key never writes a setting');
  const win = app();
  focus(win);
  self.actions.toggleWindowFlair(false);
  assert.equal(shown(flair(self, win)), 'border');
  self.actions.toggleWindowFlair(true);
  assert.equal(shown(flair(self, win)), 'none');
  self.actions.toggleWindowFlair(true);
  assert.equal(shown(flair(self, win)), 'border+corners+blur');
  for (const [key, list] of Object.entries(lists)) assert.deepEqual(self._settings.get_strv(key), list);
  assert.equal(shown(flair(self, app())), 'none', 'another window of the app still starts from the lists');
});

test('keys: an effect that is off in the settings stays off and says so; nothing to toggle does nothing', () => {
  const self = flairSelf({ 'borders-enabled': false });
  const win = app();
  focus(win);
  self.actions.toggleWindowFlair(false);
  assert.equal(self._flairOverrides.has(win), false);
  assert.equal(self._popups.at(-1)[0], 'Border Disabled');
  assert.equal(self._passes ?? 0, 0);
  // The Flair key still has corners and blur to turn off.
  self.actions.toggleWindowFlair(true);
  assert.equal(shown(flair(self, win)), 'none');
  const none = flairSelf({ 'borders-enabled': false, 'rounded-corners': false, 'window-blur': false });
  focus(win);
  none.actions.toggleWindowFlair(true);
  assert.equal(none._popups.at(-1)[0], 'Flair Disabled');
  assert.equal(none._flairOverrides.size, 0);
  // No focused window, a window that is not a normal one, and the windows that never show
  // Flair: one that is fullscreen, the desktop icons.
  for (const w of [null, app('menu', { type: 3 }), app('mpv', { fullscreen: true }), app('com.rastersoft.ding')]) {
    for (const all of [false, true]) {
      const s = flairSelf();
      focus(w);
      s.actions.toggleWindowFlair(all);
      assert.equal(s._flairOverrides.size, 0);
      assert.equal(s._popups.length, 0);
      assert.equal(s._passes ?? 0, 0);
    }
  }
  const s = flairSelf();
  s._backgroundAppWin = win;
  focus(win);
  s.actions.toggleWindowFlair(true);
  assert.equal(s._flairOverrides.size, 0);
  focus(null);
});

test('a toggle lasts while the window is open: closing forgets it, managed or not; a lock cycle keeps it', () => {
  const self = flairSelf();
  const managed = app(), float = app('kitty'), open = app('mpv');
  for (const w of [managed, float, open]) self._flairOverrides.set(w, { border: false });
  // A managed window's close.
  self.windows.removeWindow(managed);
  assert.equal(self._flairOverrides.has(managed), false);
  // One Plaid does not manage: the next pass finds it gone.
  float.get_compositor_private = () => null;
  self.borders.forgetClosedFlairToggles();
  assert.equal(self._flairOverrides.has(float), false);
  assert.equal(self._flairOverrides.has(open), true, 'an open window keeps its toggle');
  // The Flair pass is what does it, whether or not any Flair is on.
  const later = app('later');
  self._flairOverrides.set(later, { border: false });
  later.get_compositor_private = () => null;
  for (const k of ['borders-enabled', 'rounded-corners', 'window-blur']) self._settingsValues[k] = false;
  self.borders.syncBorderAnimation = () => {};
  self.borders.doUpdateBorders();
  assert.equal(self._flairOverrides.has(later), false);
  assert.equal(self._flairOverrides.has(open), true);
  // The lock stash carries the map; one that closed while locked is dropped.
  const closed = app('gone');
  self._flairOverrides.set(closed, { blur: false });
  sessionState.stashedTiling = null;
  self.monitors.signature = () => '';
  self.stashTilingState();
  assert.equal(sessionState.stashedTiling.flairOverrides, self._flairOverrides);
  closed.get_compositor_private = () => null;
  const next = flairSelf();
  next.restoreTilingState();
  assert.deepEqual([...next._flairOverrides.keys()], [open]);
  assert.equal(shown(flair(next, open)), 'corners+blur');
  sessionState.stashedTiling = null;
});

test('keybindings.js binds the two keys to the action and lists them among Plaid\'s keys (source check)', () => {
  const src = readFileSync(join(MODULES, 'keybindings.js'), 'utf8');
  assert.match(src, /key: 'toggle-window-border', fn: \(\) => this\.core\.actions\.toggleWindowFlair\(false\)/);
  assert.match(src, /key: 'toggle-window-flair', fn: \(\) => this\.core\.actions\.toggleWindowFlair\(true\)/);
  const keys = src.slice(src.indexOf('const PLAID_KEYBIND_KEYS'), src.indexOf('];', src.indexOf('const PLAID_KEYBIND_KEYS')));
  for (const k of ['toggle-window-border', 'toggle-window-flair']) assert.ok(keys.includes(`'${k}'`), k);
});

test('only windows.flairFor reads the exclude lists; a change to any of them is applied to every window (source check)', () => {
  // A list's name as a string in code (comments aside; 'changed::<name>' is the signal, not a read).
  const NAME = /['"`](blur|border|flair)-exclude['"`]/g;
  const code = (f) => readFileSync(join(MODULES, f), 'utf8').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  const named = {}, imports = [];
  for (const f of readdirSync(MODULES).filter(n => n.endsWith('.js'))) {
    const src = code(f);
    const n = (src.match(NAME) ?? []).length;
    if (n) named[f] = n;
    if (/import \{[^}]*\bFLAIR_EXCLUDE_KEY\b[^}]*\}/.test(src)) imports.push(f);
  }
  // helpers.js holds the two per-effect names (FLAIR_EXCLUDE_KEY); windows.js names flair-exclude.
  assert.deepEqual(named, { 'helpers.js': 2, 'windows.js': 1 });
  assert.deepEqual(imports, ['windows.js'], 'only windows.js takes the per-effect names');
  const windows = code('windows.js');
  const start = windows.indexOf('    flairFor(win');
  const body = windows.slice(start, windows.indexOf('\n    }\n', start));
  assert.equal((body.match(NAME) ?? []).length, 1, 'inside flairFor');
  assert.equal((body.match(/FLAIR_EXCLUDE_KEY/g) ?? []).length, 1, 'inside flairFor');
  assert.equal((windows.match(/FLAIR_EXCLUDE_KEY/g) ?? []).length, 2, 'the import and flairFor, nowhere else');
  const signals = readFileSync(join(MODULES, 'signals.js'), 'utf8');
  for (const key of ['blur-exclude', 'border-exclude', 'flair-exclude'])
    assert.match(signals, new RegExp(`'changed::${key}', \\(\\) => this\\.core\\.borders\\.applyFlairLists\\(\\)`), key);
});

test('teardown leaves the stashed key states alone: the map is dropped, never emptied (source check)', () => {
  let cleared = 0;
  for (const f of readdirSync(MODULES).filter(n => n.endsWith('.js')))
    cleared += (readFileSync(join(MODULES, f), 'utf8').match(/_flairOverrides\??\.clear\(/g) ?? []).length;
  assert.equal(cleared, 0);
  assert.match(readFileSync(join(MODULES, 'core.js'), 'utf8'), /this\._flairOverrides = null;/);
});
