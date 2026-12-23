import { test } from 'node:test';
import assert from 'node:assert/strict';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { makeSelf, fakeWin } from '../helpers.mjs';

// Preferences' "Pick Window to Float": the click after pick-mode goes on picks
// the window under it; hovering picks nothing.

const press = (x, y, button = 1) => ({ type: () => Clutter.EventType.BUTTON_PRESS, get_button: () => button, get_coords: () => [x, y] });
const key = (sym) => ({ type: () => Clutter.EventType.KEY_PRESS, get_key_symbol: () => sym });

function world() {
  const old = { wm: global.workspace_manager, display: global.display, Widget: St.Widget };
  let events = null;
  St.Widget = class {
    add_constraint() {}
    connectObject(_sig, cb) { events = cb; }
    disconnectObject() { events = null; }
    destroy() { this.destroyed = true; }
  };
  let windows = [];
  const ws = { list_windows: () => windows };
  global.workspace_manager = { get_active_workspace: () => ws };
  // Later in `windows` is higher.
  global.display = { ...(old.display ?? {}), sort_windows_by_stacking: l => [...l].sort((a, b) => windows.indexOf(a) - windows.indexOf(b)) };
  const store = {};
  const self = makeSelf({ 'pick-mode': true });
  const s = self._settings;
  const order = [];
  s.set_string = (k, v) => { store[k] = v; order.push(k); };
  s.set_boolean = (k, v) => { store[k] = v; order.push(k); };
  Main.pushed.length = 0;
  Main.popped.length = 0;
  Main.layoutManager.modalDialogGroup.kids.length = 0;
  const win = (title, x, w, opts = {}) => {
    const o = fakeWin({ title, instance: title, ...opts });
    o.get_frame_rect = () => ({ x, y: 0, width: w, height: 100 });
    return o;
  };
  return {
    self, store, order, win, a: self.actions,
    show: (...l) => { windows = l; },
    send: (e) => events(null, e),
    listening: () => events !== null,
    overlay: () => Main.layoutManager.modalDialogGroup.kids.at(-1),
    restore() { global.workspace_manager = old.wm; global.display = old.display; St.Widget = old.Widget; },
  };
}

test('pick mode: the clicked window is picked, its names set before the mode goes off', () => {
  const w = world();
  try {
    w.show(w.win('left', 0, 100), w.win('right', 100, 100));
    w.a.startPickMode();
    assert.equal(Main.pushed.length, 1);
    assert.equal(w.send(press(150, 50)), Clutter.EVENT_STOP);
    assert.equal(w.store['pick-mode-class'], 'right');
    assert.equal(w.store['pick-mode-title'], 'right');
    assert.equal(w.store['pick-mode'], false);
    assert.equal(w.order.at(-1), 'pick-mode', 'preferences read the names when it goes off');
    assert.deepEqual(Main.popped, [Main.pushed[0]], 'the grab is released');
    assert.equal(w.overlay().destroyed, true);
    assert.equal(w.listening(), false);
  } finally { w.restore(); }
});

test('pick mode: hovering, other keys and other buttons pick nothing', () => {
  const w = world();
  try {
    w.show(w.win('left', 0, 100));
    w.a.startPickMode();
    assert.equal(w.send({ type: () => 3 }), Clutter.EVENT_PROPAGATE);
    assert.equal(w.send(key(97)), Clutter.EVENT_PROPAGATE);
    assert.equal(w.send(press(50, 50, 3)), Clutter.EVENT_STOP, 'swallowed: it must not reach the shell');
    assert.deepEqual(w.order, []);
    assert.equal(w.listening(), true, 'still waiting');
  } finally { w.restore(); }
});

test('pick mode: Escape and a click on no window end it with nothing picked', () => {
  for (const e of [key(Clutter.KEY_Escape), press(500, 50)]) {
    const w = world();
    try {
      w.show(w.win('left', 0, 100));
      w.a.startPickMode();
      assert.equal(w.send(e), Clutter.EVENT_STOP);
      assert.equal(w.store['pick-mode-class'], '');
      assert.equal(w.store['pick-mode-title'], '');
      assert.equal(w.store['pick-mode'], false);
      assert.equal(Main.popped.length, 1);
    } finally { w.restore(); }
  }
});

test('pickWindowAt: the top window; not minimized, desktop, dock or the Background App', () => {
  const w = world();
  try {
    const low = w.win('low', 0, 100), high = w.win('high', 0, 100);
    w.show(low, high);
    assert.equal(w.a.pickWindowAt(50, 50), high);
    const bg = w.win('bg', 0, 100);
    w.self._backgroundAppWin = bg;
    w.show(low, bg, w.win('min', 0, 100, { minimized: true }),
      w.win('desk', 0, 100, { type: Meta.WindowType.DESKTOP }), w.win('dock', 0, 100, { type: Meta.WindowType.DOCK }));
    assert.equal(w.a.pickWindowAt(50, 50), low);
    assert.equal(w.a.pickWindowAt(0, 0), low, 'the top left pixel is in');
    assert.equal(w.a.pickWindowAt(100, 50), null, 'one past the right edge is not');
    assert.equal(w.a.pickWindowAt(50, 100), null, 'one past the bottom edge is not');
  } finally { w.restore(); }
});

test('pick mode: turned off or restarted, it leaves one grab at most', () => {
  const w = world();
  try {
    w.a.startPickMode();
    w.a.startPickMode();
    assert.deepEqual([Main.pushed.length, Main.popped.length], [2, 1], 'a restart drops the first grab');
    w.a.endPickMode();
    w.a.endPickMode();
    assert.equal(Main.popped.length, 2);
    assert.deepEqual(w.order, [], 'preferences turned it off: nothing is written back');
    w.a.startPickMode();
    w.a.destroy();
    assert.equal(Main.popped.length, 3, 'disable releases it');
  } finally { w.restore(); }
});
