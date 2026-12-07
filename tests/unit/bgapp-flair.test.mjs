import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { makeSelf, oneMonitor } from '../helpers.mjs';

// The Background App never gets Flair (border, mask, blur). Each of the three
// functions that attach an effect refuses it and removes what it has, so no
// caller (the Flair pass, a re-ensure, the dropdown path) can add one.

function win(t) {
  const f = { x: 0, y: 0, width: 400, height: 300 };
  return {
    t, minimized: false,
    is_fullscreen: () => false, get_compositor_private: () => ({}),
    get_frame_rect: () => ({ ...f }), get_buffer_rect: () => ({ ...f }),
    get_window_type: () => 0, get_wm_class_instance: () => 'mpv',
  };
}

function withBgApp(fn) {
  const self = makeSelf({ 'window-blur': true, 'blur-exclude': [], 'rounded-corners': true, 'border-radius': 12 });
  const bg = win('bg'), other = win('other');
  self._backgroundAppWin = bg;
  return fn(self, bg, other);
}

test('refusesFlair: only the Background App, and nothing while there is none', () => {
  withBgApp((self, bg, other) => {
    assert.equal(self.windows.refusesFlair(bg), true);
    assert.equal(self.windows.refusesFlair(other), false);
    assert.equal(self.windows.refusesFlair(null), false);
    self._backgroundAppWin = null;
    assert.equal(self.windows.refusesFlair(bg), false);
    assert.equal(self.windows.refusesFlair(null), false);
  });
});

test('ensureWindowBorder: refuses the Background App and drops its border widget', () => {
  withBgApp((self, bg, other) => {
    const destroyed = [];
    self.borders.destroyBorderWidget = (b) => destroyed.push(b);
    self._windowBorders.set(bg, 'bg-border');
    self._windowBorders.set(other, 'other-border');
    // Building a border starts by reading the border settings: a refused
    // window reads none. The reader stops the build right there.
    const reads = [];
    const settings = new Proxy({}, { get: (_, k) => (...a) => { reads.push(a[0]); throw new Error('read'); } });
    const frame = { x: 0, y: 0, width: 400, height: 300 };
    assert.equal(self.borders.ensureWindowBorder(bg, {}, frame, false, settings), false);
    assert.deepEqual(reads, []);
    assert.deepEqual(destroyed, ['bg-border']);
    assert.equal(self._windowBorders.has(bg), false);
    // Another window passes the check and goes on to build (the witness that
    // the reader above is reached), and its border is not dropped.
    assert.throws(() => self.borders.ensureWindowBorder(other, {}, frame, false, settings), /read/);
    assert.ok(reads.length > 0);
    assert.deepEqual(destroyed, ['bg-border']);
    assert.equal(self._windowBorders.get(other), 'other-border');
  });
});

test('ensureWindowMask: refuses the Background App and tears down its mask', () => {
  withBgApp((self, bg, other) => {
    const torn = [];
    self.masks.teardown = (rec) => torn.push(rec.id);
    self._windowMasks.set(bg, { id: 'bg-mask' });
    self._windowMasks.set(other, { id: 'other-mask' });
    self.masks.ensureWindowMask(bg, {}, 12);
    assert.deepEqual(torn, ['bg-mask']);
    assert.equal(self._windowMasks.has(bg), false);
    // Another window passes the check: an actor with no texture returns early
    // further on, and its mask is left alone.
    self.masks.ensureWindowMask(other, {}, 12);
    assert.deepEqual(torn, ['bg-mask']);
    assert.equal(self._windowMasks.get(other).id, 'other-mask');
  });
});

test('ensureWindowBlur: refuses the Background App and removes its blur', () => {
  withBgApp((self, bg, other) => {
    const removed = [];
    const realRemove = self.blur.removeBlur.bind(self.blur);
    self.blur.removeBlur = (w) => { removed.push(w.t); };
    const added = [];
    const actor = { add_effect_with_name: () => added.push('effect') };
    self.blur.ensureWindowBlur(bg, actor);
    assert.deepEqual(removed, ['bg']);
    assert.deepEqual(added, []);
    // Another window passes the check: an actor that cannot take an effect
    // returns early further on, with no removal.
    self.blur.ensureWindowBlur(other, {});
    assert.deepEqual(removed, ['bg']);
    self.blur.removeBlur = realRemove;
  });
});

test('Flair pass: a floating Background App gets no Flair, a normal float still does', () => {
  const self = makeSelf({ 'borders-enabled': true, 'rounded-corners': true, 'border-radius': 12,
    'window-blur': true, 'blur-exclude': [] });
  const tiled = win('tiled'), float = win('float'), bg = win('bg');
  self._backgroundAppWin = bg;
  // The probe that motivated this: a float rule matching the Background App's
  // app (mpv) makes it a float, which the pass's float loop walks.
  self.windows.getWindowsForWorkspace = () => [tiled];
  self.windows.isFloating = (w) => w === float || w === bg;
  self.borders.syncBorderAnimation = () => {};
  // The real functions run. A refusal is seen by its removal; a window that
  // passes the check is seen entering the function. (With rounded corners on,
  // the border function also drops a normal window's widget border, so only
  // the Background App's removals are compared; the border test above tells
  // a refusal from that.)
  const attached = [];
  const refused = [];
  const spy = (obj, name, removeName, tag) => {
    const real = obj[name].bind(obj);
    obj[name] = (w, ...a) => { attached.push(`${tag}:${w.t}`); return real(w, ...a); };
    obj[removeName] = (w) => { refused.push(`${tag}:${w.t}`); };
  };
  spy(self.borders, 'ensureWindowBorder', 'removeWidgetBorder', 'border');
  spy(self.masks, 'ensureWindowMask', 'removeMask', 'mask');
  spy(self.blur, 'ensureWindowBlur', 'removeBlur', 'blur');
  const ws = { list_windows: () => [tiled, float, bg] };
  const old = globalThis.global;
  globalThis.global = { ...old, display: { ...oneMonitor(), focus_window: null },
    workspace_manager: { get_active_workspace: () => ws } };
  try {
    self.borders.doUpdateBorders();
  } finally {
    globalThis.global = old;
  }
  assert.deepEqual([...new Set(refused.filter(r => r.endsWith(':bg')))].sort(),
    ['blur:bg', 'border:bg', 'mask:bg']);
  assert.ok(!refused.some(r => r === 'mask:tiled' || r === 'mask:float' ||
    r === 'blur:tiled' || r === 'blur:float'), `no mask or blur removed from a normal window: ${refused}`);
  for (const t of ['tiled', 'float', 'bg'])
    for (const k of ['blur', 'border', 'mask'])
      assert.ok(attached.includes(`${k}:${t}`), `${k} reached ${t}`);
  assert.equal(self._windowBorders.has(bg), false);
  assert.equal(self._windowMasks.has(bg), false);
  assert.equal(self._windowBlurs.has(bg), false);
});

// Every place that attaches a Flair effect must sit inside the function that
// checks refusesFlair, so a new caller cannot add one past it.
const ATTACH = [
  { re: /\.add_effect_with_name\(/, sink: 'ensureWindowBlur', file: 'blur.js' },
  { re: /_windowBlurs\.set\(/, sink: 'ensureWindowBlur', file: 'blur.js' },
  { re: /\.set_mask_texture\((?!this\.clearMask\(\))/, sink: 'ensureWindowMask', file: 'mask.js' },
  { re: /_windowMasks\.set\(/, sink: 'ensureWindowMask', file: 'mask.js' },
  { re: /_windowBorders\.set\(/, sink: 'ensureWindowBorder', file: 'borders.js' },
  { re: /_scratchpadRings\.set\(/, sink: 'ensureWindowBorder', file: 'borders.js' },
];

function jsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...jsFiles(p));
    else if (name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('every Flair attach site is inside its checking function', () => {
  const root = new URL('../../extensions/', import.meta.url).pathname;
  const hits = ATTACH.map(() => []);
  for (const file of jsFiles(root)) {
    let method = null;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const m = line.match(/^ {4}(?:async )?(\w+)\(.*\) \{$/);
      if (m) method = m[1];
      if (/^\s*\/\//.test(line)) return;
      ATTACH.forEach((a, k) => {
        if (a.re.test(line)) hits[k].push({ file: file.slice(root.length), line: i + 1, method });
      });
    });
  }
  ATTACH.forEach((a, k) => {
    // A pattern that matches nothing checks nothing: refuse it.
    assert.ok(hits[k].length > 0, `pattern ${a.re} found no site`);
    for (const h of hits[k]) {
      assert.equal(h.file, `modules/${a.file}`, `${a.re} at ${h.file}:${h.line}`);
      assert.equal(h.method, a.sink, `${a.re} at ${h.file}:${h.line} is in ${h.method}`);
    }
  });
});
