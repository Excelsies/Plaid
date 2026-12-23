import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { makeSelf, fakeWin, leaf, split, frameClock } from '../helpers.mjs';
import { Monitors } from '../../extensions/modules/monitors.js';
import { sessionState } from '../../extensions/modules/session-state.js';

// Monitors side by side: 0 = "DP-1" (primary) at x 0, 1 = "DP-2" at x 1000 (and
// 2 = "DP-3" at x 1800 when three are stubbed).
const GEOM = [{ x: 0, y: 0, width: 1000, height: 500 }, { x: 1000, y: 0, width: 800, height: 500 },
  { x: 1800, y: 0, width: 800, height: 500 }];
const CONN = ['DP-1', 'DP-2', 'DP-3'];

// Every W() window, for a workspace's list_windows.
let _wins = [];
function fakeWs() {
  const ws = {
    get_work_area_for_monitor: (m) => ({ ...GEOM[m] }),
    list_windows: () => _wins.filter(w => w._ws === ws),
  };
  return ws;
}

// Workspaces 0 (the parking slot), 1 and 2; returns them.
function stubGlobal({ conns = ['DP-1', 'DP-2'], primary = 0, focus = null, pointer = [0, 0], nws = 3 } = {}) {
  const geom = conns.map((_c, i) => GEOM[i]);
  const wss = Array.from({ length: nws }, () => fakeWs());
  globalThis.global = {
    get_pointer: () => [...pointer, 0],
    get_current_time: () => 0,
    display: {
      focus_window: focus,
      get_primary_monitor: () => primary,
      get_n_monitors: () => conns.length,
      get_current_monitor: () => 0,
      get_monitor_geometry: (i) => geom[i],
      get_monitor_index_for_rect: (r) => {
        const cx = r.x + r.width / 2;
        return geom.findIndex(g => cx >= g.x && cx < g.x + g.width);
      },
    },
    backend: {
      get_monitor_manager: () => ({
        get_logical_monitors: () => conns.map((c, i) => ({
          get_number: () => i,
          get_monitors: () => [{ get_connector: () => c }],
        })),
      }),
    },
    workspace_manager: {
      get_n_workspaces: () => wss.length,
      get_workspace_by_index: (i) => wss[i] ?? null,
      get_active_workspace: () => wss[1],
      append_new_workspace: () => { const ws = fakeWs(); wss.push(ws); return ws; },
      remove_workspace: (ws) => { const i = wss.indexOf(ws); if (i >= 0) wss.splice(i, 1); },
    },
  };
  _wins = [];
  return wss;
}

let _id = 0;
// A window with a mutable frame, monitor and workspace.
function W(title, ws, mon, frame = null) {
  const w = fakeWin({ instance: title, title });
  const id = ++_id;
  Object.assign(w, {
    _title: title, _mon: mon, _frame: frame ?? { ...GEOM[mon] }, _ws: ws,
    get_id: () => id,
    get_frame_rect: () => ({ ...w._frame }),
    get_buffer_rect: () => ({ ...w._frame }),
    get_monitor: () => w._mon,
    get_workspace: () => w._ws,
    is_on_all_workspaces: () => false,
    // mutter emits workspace-changed from inside change_workspace.
    change_workspace: (ws) => { w._ws = ws; w._wsChanged?.(); },
    get_compositor_private: () => null,
    get_stable_sequence: () => id,
    unmaximize: () => {},
    raise: () => {},
    move_resize_frame: (_u, x, y, width, height) => { w._frame = { x, y, width, height }; },
  });
  _wins.push(w);
  return w;
}

const byTitle = (a, b) => (a._title < b._title ? -1 : 1);

// A self with the group state of a live session: windows registered on `ws`
// with their monitor's connector.
function groupSelf(ws, wins, extra = {}) {
  const retiles = [];
  const idx = global.workspace_manager.get_workspace_by_index(1) === ws ? 1 : 2;
  const self = makeSelf({ 'inside-gap': 0, 'dwindle-ratio': 0.5, layout: 'dwindle', enabled: true }, {
    _retileWorkspace: (w) => retiles.push(w),
    _scheduleRetile: (w) => retiles.push(w),
    _scheduleSaveLayouts: () => {},
    _scheduleBorders: () => {},
    ...extra,
  });
  for (const w of wins) {
    self._windowWorkspaces.set(w, ws);
    self._windowWSIndices.set(w, idx);
    self._windowMonitors.set(w, CONN[w._mon]);
  }
  self._workspaceOrders.set(ws, [...wins]);
  for (const k of ['_persistedLayoutByIndex', '_persistedMasterByIndex', '_persistedStackByIndex',
    '_persistedDwindleByIndex', '_persistedDwindleRaw'])
    self[k] = new Map();
  self.borders.startBorderAnimation = () => {};
  self.borders.removeBorder = () => {};
  return { self, retiles };
}

// Our real workspace-changed handler on each window, so its change_workspace
// moves the order and tree as in the shell. Its other signals are dropped.
function wireWs(self, wins) {
  for (const w of wins) {
    const h = {};
    const own = w.connectObject;
    const connected = w._plaidSignalsConnected;
    w.connectObject = (name, cb) => { h[name] = cb; return 1; };
    w._plaidSignalsConnected = false;
    const actor = w.get_compositor_private;
    w.get_compositor_private = () => null;
    self.windows.connectWindowSignals(w);
    w.get_compositor_private = actor;
    w.connectObject = own;
    w._plaidSignalsConnected = connected;
    self._windowSignals?.delete(w);
    w._wsChanged = h['workspace-changed'];
  }
}

const treeWins = (self, ws, mon) => self.bsp.bspCollectWindows(self.bsp.bspGetTree(ws, mon));

test('group keys: the primary keeps the index, others add their connector; codec round-trips', () => {
  const [, ws] = stubGlobal({ nws: 3 });
  const self = makeSelf();
  const ws2 = global.workspace_manager.get_workspace_by_index(2);
  assert.equal(self.monitors.groupKey(ws2, 0), 2);
  assert.equal(self.monitors.groupKey(ws2, 1), '2@DP-2');
  assert.equal(self.monitors.groupKey(ws2, null), 2);
  assert.equal(self.monitors.groupObj(ws, 0), ws);
  const g = self.monitors.groupObj(ws, 1);
  assert.equal(g, self.monitors.groupObj(ws, 1), 'one key object per group');
  assert.deepEqual([g.ws, g.conn], [ws, 'DP-2']);
  for (const k of [3, '3@DP-2', '3@DP-2:x']) {
    const p = Monitors.parseGroupKey(k);
    assert.equal(Monitors.formatGroupKey(p.idx, p.conn, p.tail), k);
  }
  assert.deepEqual(Monitors.splitMonitorEntry('DP-2:1:dwindle'), { conn: 'DP-2', rest: '1:dwindle' });
  assert.equal(Monitors.splitMonitorEntry(':1:dwindle'), null);
  assert.equal(Monitors.splitMonitorEntry('a@b:1:dwindle'), null);
});

// A lock cycle: the stash outlives the core, the next core restores it and
// re-adds every window as a resume.
function lockCycle(self, wins, { wire = false } = {}) {
  sessionState.stashedTiling = null;
  self.stashTilingState();
  const next = groupSelf(wins[0]._ws, []).self;
  if (wire) wireWs(next, wins);
  next._windowWorkspaces = new Map();
  try {
    next.restoreTilingState();
    for (const w of wins) next.windows.addWindow(w, true);
  } finally {
    sessionState.stashedTiling = null;
  }
  return next;
}

function liveWin(title, ws, mon) {
  const w = W(title, ws, mon);
  w.get_compositor_private = () => ({});
  w._plaidSignalsConnected = true;
  return w;
}

test('lock cycle: each window keeps its monitor group, and each group its tree', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1), c = liveWin('c', ws, 1);
  const { self } = groupSelf(ws, [a, b, c]);
  self.bsp.bspSetTree(ws, 0, leaf(a));
  self.bsp.bspSetTree(ws, 1, split('v', 0.4, leaf(b), leaf(c)));
  const record = self._windowMonitors;
  const next = lockCycle(self, [a, b, c]);
  assert.equal(next._windowMonitors, record, 'the stashed record, not one rebuilt from get_monitor()');
  assert.deepEqual([a, b, c].map(w => next.monitors.windowMon(w)), [0, 1, 1]);
  assert.deepEqual(next.monitors.getWindowsForGroup(ws, 1), [b, c]);
  assert.deepEqual(treeWins(next, ws, 0), [a]);
  assert.deepEqual(treeWins(next, ws, 1), [b, c]);
  assert.equal(next.bsp.bspGetTree(ws, 1).ratio, 0.4);
});

test('lock cycle: a window closed and a workspace removed meanwhile are dropped from the groups', () => {
  const [, ws, ws2] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1), gone = liveWin('gone', ws, 1);
  const d = liveWin('d', ws2, 1);
  const { self } = groupSelf(ws, [a, b, gone]);
  self._windowWorkspaces.set(d, ws2);
  self._windowMonitors.set(d, 'DP-2');
  self.bsp.bspSetTree(ws, 1, split('v', 0.5, leaf(b), leaf(gone)));
  self.bsp.bspSetTree(ws2, 1, leaf(d));
  const deadGroup = self.monitors.groupObj(ws2, 1);
  gone.get_compositor_private = () => null;
  global.workspace_manager.get_n_workspaces = () => 2;
  d._ws = ws;
  const next = lockCycle(self, [a, b]);
  assert.equal(next._windowMonitors.has(gone), false);
  assert.deepEqual(treeWins(next, ws, 1), [b]);
  assert.equal(next._groupObjs.has(ws2), false);
  assert.equal(next._bspTrees.has(deadGroup), false);
});

test('lock cycle: a stash without monitor groups takes the monitor each window is on', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  sessionState.stashedTiling = null;
  self.stashTilingState();
  delete sessionState.stashedTiling.windowMonitors;
  delete sessionState.stashedTiling.groupObjs;
  const next = groupSelf(ws, []).self;
  try {
    next.restoreTilingState();
    next.windows.addWindow(a, true);
    next.windows.addWindow(b, true);
  } finally {
    sessionState.stashedTiling = null;
  }
  assert.deepEqual([a, b].map(w => next.monitors.windowMon(w)), [0, 1]);
});

test('lock cycle: maps keyed for another primary move to the current one', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 0, leaf(a));
  self.bsp.bspSetTree(ws, 1, leaf(b));
  self._workspaceLayouts.set(1, 'spiral');
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  assert.equal(self.monitors.keyedPrimaryConn(), 'DP-1');
  global.display.get_primary_monitor = () => 1;
  const next = lockCycle(self, [a, b]);
  assert.equal(next.monitors.keyedPrimaryConn(), 'DP-2');
  assert.equal(next.windows.getWorkspaceLayout(ws, 0), 'spiral');
  assert.equal(next.windows.getWorkspaceLayout(ws, 1), 'master-stack');
  assert.deepEqual(treeWins(next, ws, 0), [a]);
  assert.deepEqual(treeWins(next, ws, 1), [b]);
});

function unplugSecond(primaryAfter = 0) {
  global.display.get_n_monitors = () => 1;
  global.display.get_primary_monitor = () => primaryAfter;
  global.backend.get_monitor_manager = () => ({
    get_logical_monitors: () => [{ get_number: () => 0, get_monitors: () => [{ get_connector: () => 'eDP-1' }] }],
  });
}

test('lock cycle: an undock while disabled moves the removed monitor\'s windows into a live group on an unused workspace', () => {
  const [, ws] = stubGlobal({ conns: ['eDP-1', 'DP-2'], primary: 1 });
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1), c = liveWin('c', ws, 1);
  const { self } = groupSelf(ws, []);
  for (const w of [a, b, c]) {
    self._windowWorkspaces.set(w, ws);
    self._windowWSIndices.set(w, 1);
  }
  self._windowMonitors.set(a, 'eDP-1');
  self._windowMonitors.set(b, 'DP-2');
  self._windowMonitors.set(c, 'DP-2');
  self._workspaceOrders.set(ws, [a, b, c]);
  assert.equal(self.monitors.keyedPrimaryConn(), 'DP-2');
  self.bsp.bspSetTree(ws, 0, leaf(a));
  self.bsp.bspSetTree(ws, 1, split('v', 0.5, leaf(b), leaf(c)));
  // While locked: DP-2 is unplugged, mutter moves its windows onto eDP-1.
  unplugSecond(0);
  b._mon = 0;
  c._mon = 0;
  // The resume pass runs before the windows' signals are connected again.
  const next = lockCycle(self, [a, b, c]);
  assert.deepEqual([a, b, c].map(w => next.monitors.windowMon(w)), [0, 0, 0]);
  const ws2 = global.workspace_manager.get_workspace_by_index(2);
  assert.deepEqual(treeWins(next, ws, 0), [a]);
  assert.deepEqual(new Set(treeWins(next, ws2, 0)), new Set([b, c]), 'moved together to the unused workspace 2');
  assert.deepEqual([b, c].map(w => next._windowWorkspaces.get(w)), [ws2, ws2], 'our order follows without the signal');
  assert.deepEqual(next._workspaceOrders.get(ws), [a]);
  assert.equal(next._evacuated.get(b).conn, 'DP-2');
  assert.ok([...next._persistedDwindleRaw.keys()].some(k => String(k).includes('DP-2')),
    'the removed monitor\'s arrangement is kept for its return');
});

test('lock cycle: a window moved to another monitor while disabled joins that monitor\'s group', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 0), c = liveWin('c', ws, 1);
  const { self } = groupSelf(ws, [a, b, c]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, leaf(c));
  a._mon = 1;
  a._frame = { ...GEOM[1] };
  const next = lockCycle(self, [a, b, c]);
  assert.equal(next.monitors.windowMon(a), 1);
  assert.deepEqual(treeWins(next, ws, 0), [b]);
  assert.deepEqual(new Set(treeWins(next, ws, 1)), new Set([a, c]));
});

test('lock cycle: a monitor change before the restore leaves the stash to it', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 0, leaf(a));
  self.bsp.bspSetTree(ws, 1, leaf(b));
  self._workspaceLayouts.set(1, 'spiral');
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  assert.equal(self.monitors.keyedPrimaryConn(), 'DP-1');
  sessionState.stashedTiling = null;
  self.stashTilingState();
  global.display.get_primary_monitor = () => 1;
  const next = groupSelf(ws, []).self;
  next._windowWorkspaces = new Map();
  next._keyedPrimary = next.resumeKeyedPrimary(true);
  try {
    // The monitors-changed handler, before the restore idle: it stands down.
    assert.equal(next.monitors.restorePending(), true);
    assert.equal(next.monitors.syncKeyedPrimary(), false);
    next.monitors.regroupWindows('hotplug');
    assert.equal(next._keyedPrimary, 'DP-1');
    next.restoreTilingState();
    assert.equal(next.monitors.restorePending(), false);
    for (const w of [a, b]) next.windows.addWindow(w, true);
  } finally {
    sessionState.stashedTiling = null;
  }
  assert.equal(next.windows.getWorkspaceLayout(ws, 0), 'spiral');
  assert.equal(next.windows.getWorkspaceLayout(ws, 1), 'master-stack');
  assert.deepEqual(treeWins(next, ws, 0), [a]);
  assert.deepEqual(treeWins(next, ws, 1), [b]);
});

test('lock cycle: the restore re-keys the stash for its own primary, whatever was read first', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  self._workspaceLayouts.set(1, 'spiral');
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  assert.equal(self.monitors.keyedPrimaryConn(), 'DP-1');
  sessionState.stashedTiling = null;
  self.stashTilingState();
  global.display.get_primary_monitor = () => 1;
  const next = groupSelf(ws, []).self;
  next._windowWorkspaces = new Map();
  try {
    assert.equal(next.monitors.keyedPrimaryConn(), 'DP-2', 'read before the restore');
    next.restoreTilingState();
    for (const w of [a, b]) next.windows.addWindow(w, true);
  } finally {
    sessionState.stashedTiling = null;
  }
  assert.equal(next.windows.getWorkspaceLayout(ws, 0), 'spiral');
  assert.equal(next.windows.getWorkspaceLayout(ws, 1), 'master-stack');
});

test('lock cycle: a layout switch after the restore resets the splits, as without a lock', () => {
  const [, ws, ws2] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 0), d = liveWin('d', ws2, 1), e = liveWin('e', ws2, 1);
  const { self } = groupSelf(ws, [a, b]);
  const tiles = (s) => {
    s.windows.isFloating = () => false;
    s.windows.isFullscreenTile = () => false;
    s.grab.safeMove = () => {};
  };
  tiles(self);
  self.bsp.bspSetTree(ws, 0, split('h', 0.7, leaf(a), leaf(b)));
  self.layouts.retileDwindle(ws, [a, b], 0);
  self.bsp.bspSetTree(ws2, 1, split('v', 0.5, leaf(d), leaf(e)));
  self.layouts.retileDwindle(ws2, [d, e], 1);
  const g2 = self.monitors.groupObj(ws2, 1);
  assert.deepEqual([self._bspLaidOutAs.get(ws), self._bspLaidOutAs.get(g2)], ['dwindle', 'dwindle']);
  const sig = self._dwindleLeafSigs.get(ws);
  global.workspace_manager.get_n_workspaces = () => 2;
  const next = lockCycle(self, [a, b]);
  assert.equal(next._dwindleLeafSigs.get(ws), sig, 'the leaf signature is the stashed one');
  assert.equal(next._bspLaidOutAs.has(g2), false, 'a removed workspace takes its group with it');
  assert.equal(next._dwindleLeafSigs.has(g2), false);
  tiles(next);
  next._workspaceLayouts.set(1, 'spiral');
  next.layouts.retileDwindle(ws, [a, b], 0);
  assert.equal(next.bsp.bspGetTree(ws, 0).ratio, 0.5, 'reset to the Spiral ratio');
  assert.equal(next._bspLaidOutAs.get(ws), 'spiral');
});

test('lock cycle: natural and float-maximize rects survive for live windows', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), f = liveWin('f', ws, 0), gone = liveWin('gone', ws, 0);
  const { self } = groupSelf(ws, [a]);
  const natural = { x: 10, y: 20, w: 300, h: 200 };
  const before = { x: 40, y: 50, w: 400, h: 300 };
  for (const w of [a, gone])
    self._savedRects.set(w, natural);
  for (const w of [f, gone]) {
    self._floatMaxRects.set(w, before);
    self._gappedMaxSet.add(w);
  }
  gone.get_compositor_private = () => null;
  const next = lockCycle(self, [a]);
  assert.deepEqual(next._savedRects.get(a), natural, 'the natural rect from before the lock');
  assert.deepEqual(next._floatMaxRects.get(f), before);
  assert.equal(next._gappedMaxSet.has(f), true, 'a gapped float still restores on maximize');
  for (const m of [next._savedRects, next._floatMaxRects, next._gappedMaxSet])
    assert.equal(m.has(gone), false);
});

// A float with maximize state and signal hooks that record their handlers.
function floatWin(title, ws, mon) {
  const w = liveWin(title, ws, mon);
  const hooks = [];
  const emitter = (o) => Object.assign(o, {
    connectObject(...a) { const tok = a.pop(); for (let i = 0; i + 1 < a.length; i += 2) hooks.push([o, a[i], a[i + 1], tok]); },
    disconnectObject(tok) { for (let i = hooks.length - 1; i >= 0; i--) if (hooks[i][3] === tok) hooks.splice(i, 1); },
  });
  const actor = emitter({});
  emitter(w);
  Object.assign(w, {
    _max: false, _unmax: 0, hooks, actor,
    _plaidSignalsConnected: false,
    get_compositor_private: () => actor,
    is_maximized: () => w._max,
    is_fullscreen: () => false,
    unmaximize: () => { w._unmax++; w._max = false; },
    fire: (o, sig) => { for (const [e, s, fn] of [...hooks]) if (e === o && s === sig) fn(o); },
  });
  return w;
}

test('resume: a float maximized natively while Plaid was off stays maximized', () => {
  const [, ws] = stubGlobal();
  const f = floatWin('f', ws, 0);
  const { self } = groupSelf(ws, []);
  // Gap-maximized before the disable.
  self._floatMaxRects.set(f, { x: 40, y: 50, w: 400, h: 300 });
  self._gappedMaxSet.add(f);
  const next = lockCycle(self, [f]);
  next.windows.isFloating = () => true;
  next.windows.moveWindow = (w, x, y, width, height) => { w._frame = { x, y, width, height }; };
  f._max = true;
  next.windows.adoptFloat(f, true);
  assert.equal(f.is_maximized(), true, 'not restored to the rect from before the disable');
  assert.equal(f._unmax, 0);
  assert.equal(next._gappedMaxSet.has(f), false);
  assert.equal(next._floatMaxRects.has(f), false);
});

test('resume: a float moved while Plaid was off keeps its new rect; a gapped one keeps its old', () => {
  const [, ws] = stubGlobal();
  const f = floatWin('f', ws, 0), g = floatWin('g', ws, 0);
  const { self } = groupSelf(ws, []);
  self._floatMaxRects.set(f, { x: 40, y: 50, w: 400, h: 300 });
  self._floatMaxRects.set(g, { x: 40, y: 50, w: 400, h: 300 });
  self._gappedMaxSet.add(g);
  const next = lockCycle(self, [f, g]);
  next.windows.isFloating = () => true;
  f._frame = { x: 200, y: 100, width: 500, height: 350 };
  next.windows.adoptFloat(f, false);
  next.windows.adoptFloat(g, false);
  assert.deepEqual(next._floatMaxRects.get(f), { x: 200, y: 100, w: 500, h: 350 });
  assert.deepEqual(next._floatMaxRects.get(g), { x: 40, y: 50, w: 400, h: 300 });
});

test('resume: a restored window the pass does not add gets its signals back, and its close removes it', () => {
  const [, ws] = stubGlobal();
  const a = floatWin('a', ws, 0), x = floatWin('x', ws, 0);
  const { self } = groupSelf(ws, [a, x]);
  sessionState.stashedTiling = null;
  self.stashTilingState();
  const next = groupSelf(ws, []).self;
  next._windowWorkspaces = new Map();
  try {
    next.restoreTilingState();
    // a is managed (added by the pass); x, a late float, is not.
    next.windows.addWindow(a, true);
  } finally {
    sessionState.stashedTiling = null;
  }
  assert.equal(next._windowSignals?.has(x) ?? false, false, 'the pass alone leaves x deaf');
  next.windows.reconnectRestored();
  assert.equal(next._windowSignals.has(x), true);
  const hooked = a.hooks.length;
  next.windows.reconnectRestored();
  assert.equal(a.hooks.length, hooked, 'a window already connected is not connected twice');
  x.fire(x.actor, 'destroy');
  assert.equal(next._windowWorkspaces.has(x), false);
  assert.equal(next._windowMonitors.has(x), false);
  assert.equal(next._workspaceOrders.get(ws).includes(x), false);
});

function plugSecond() {
  global.display.get_n_monitors = () => 2;
  global.display.get_primary_monitor = () => 1;
  global.display.get_monitor_geometry = (i) => GEOM[i];
  global.backend.get_monitor_manager = () => ({
    get_logical_monitors: () => ['eDP-1', 'DP-2'].map((c, i) => ({
      get_number: () => i, get_monitors: () => [{ get_connector: () => c }] })),
  });
}

test('lock resume: retiles everything after a dock, an undock or a moved work area, not otherwise', () => {
  const cycle = (before, during) => {
    const [, ws] = before();
    const a = liveWin('a', ws, 0);
    const { self } = groupSelf(ws, [a]);
    sessionState.stashedTiling = null;
    self.stashTilingState();
    during(ws);
    const next = groupSelf(ws, []).self;
    try {
      next.restoreTilingState();
    } finally {
      sessionState.stashedTiling = null;
    }
    const lock = next.resumeRetilesAll(true);
    assert.equal(next.resumeRetilesAll(true), false, 'read once');
    return [lock, next.resumeRetilesAll(false)];
  };
  const one = () => stubGlobal({ conns: ['eDP-1'] });
  const two = () => stubGlobal({ conns: ['eDP-1', 'DP-2'], primary: 1 });
  assert.deepEqual(cycle(one, () => {}), [false, true], 'nothing changed: a lock resume keeps the layout');
  assert.deepEqual(cycle(one, () => plugSecond()), [true, true], 'docked while locked');
  assert.deepEqual(cycle(two, () => unplugSecond(0)), [true, true], 'undocked while locked');
  assert.deepEqual(cycle(two, (ws) => {
    ws.get_work_area_for_monitor = (m) => ({ ...GEOM[m], y: 32, height: GEOM[m].height - 32 });
  }), [true, true], 'the top bar moved');
});

test('resumeKeyedPrimary: the stashed primary on a resume, so the saved rules load against it', () => {
  const [, ws] = stubGlobal();
  const a = liveWin('a', ws, 0), b = liveWin('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  self._workspaceLayouts.set(1, 'spiral');
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  assert.equal(self.monitors.keyedPrimaryConn(), 'DP-1');
  sessionState.stashedTiling = null;
  assert.equal(self.resumeKeyedPrimary(true), null, 'nothing stashed');
  self.stashTilingState();
  const lock = sessionState.lockCycle;
  try {
    sessionState.lockCycle = false;
    assert.equal(self.resumeKeyedPrimary(false), null, 'not a resume');
    sessionState.lockCycle = true;
    assert.equal(self.resumeKeyedPrimary(false), 'DP-1', 'a lock cycle');
    sessionState.lockCycle = false;
    assert.equal(self.resumeKeyedPrimary(true), 'DP-1', 'a manual toggle');
    global.display.get_primary_monitor = () => 1;
    const next = groupSelf(ws, []).self;
    next._windowWorkspaces = new Map();
    next._keyedPrimary = next.resumeKeyedPrimary(true);
    // loadPersistedLayoutRules: a saved monitor-* rule for workspace 2 on DP-2.
    const ws2 = global.workspace_manager.get_workspace_by_index(2);
    next._persistedLayoutByIndex.set(next.monitors.groupKeyFor(2, 'DP-2'), 'master-stack');
    next.restoreTilingState();
    for (const w of [a, b]) next.windows.addWindow(w, true);
    assert.equal(next.windows.getWorkspaceLayout(ws, 0), 'spiral');
    assert.equal(next.windows.getWorkspaceLayout(ws, 1), 'master-stack');
    assert.equal(next.windows.getWorkspaceLayout(ws2, 1), 'master-stack', 'the saved rule stays on DP-2');
    assert.equal(next.windows.getWorkspaceLayout(ws2, 0), 'dwindle', 'and does not move to DP-1');
  } finally {
    sessionState.lockCycle = lock;
    sessionState.stashedTiling = null;
  }
});

test('connectors: a monitor without one is keyed by its index', () => {
  stubGlobal({ conns: ['DP-1', ''] });
  const self = makeSelf();
  assert.equal(self.monitors.monConn(1), '#1');
  assert.equal(self.monitors.connMon('#1'), 1);
  assert.equal(self.monitors.connMon('HDMI-1'), -1);
  stubGlobal();
  assert.equal(makeSelf().monitors.connMon('#1'), -1, 'an index key no longer matches once the monitor has a connector');
  // No monitor has a connector: every monitor by index, still tiled.
  stubGlobal({ conns: ['', ''] });
  const unnamed = makeSelf();
  assert.equal(unnamed.monitors.monConn(0), '#0');
  assert.deepEqual(unnamed.monitors.tiledMonitors(), [0, 1]);
  // No logical monitors listed at all: the same.
  stubGlobal({ conns: ['DP-1', 'DP-2'] });
  global.backend = { get_monitor_manager: () => ({ get_logical_monitors: () => [] }) };
  const unlisted = makeSelf();
  assert.deepEqual([unlisted.monitors.monConn(0), unlisted.monitors.monConn(1)], ['#0', '#1']);
  assert.deepEqual(unlisted.monitors.tiledMonitors(), [0, 1]);
});

test('getWindowsForGroup: each monitor gets only its own windows', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 1), c = W('c', ws, 0);
  const { self } = groupSelf(ws, [a, b, c]);
  assert.deepEqual(self.monitors.getWindowsForGroup(ws, 0), [a, c]);
  assert.deepEqual(self.monitors.getWindowsForGroup(ws, 1), [b]);
  assert.deepEqual(self.monitors.getWindowsForGroup(ws, null), [a, c], 'no monitor: the primary group');
  assert.deepEqual(self.windows.getWindowsForWorkspace(ws), [a, b, c]);
});

test('per-group trees and slots: a window is laid out on its own monitor', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0), c = W('c', ws, 1), d = W('d', ws, 1);
  const { self } = groupSelf(ws, [a, b, c, d]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, split('v', 0.5, leaf(c), leaf(d)));
  for (const mon of [0, 1]) {
    const area = self.geometry.outsideArea(GEOM[mon]);
    self.bsp.bspTagGeometry(self.bsp.bspGetTree(ws, mon), area.x, area.y, area.w, area.h, 0);
  }
  assert.deepEqual(self.grab.windowSlotRect(a, ws, 'dwindle', GEOM[0], 0), { x: 0, y: 0, w: 500, h: 500 });
  assert.deepEqual(self.grab.windowSlotRect(d, ws, 'dwindle', GEOM[1], 0), { x: 1000, y: 250, w: 800, h: 250 });
  assert.equal(self._bspTrees.get(ws).first.window, a, 'the primary group keeps the workspace key');
  // Master-stack slots count the group only: c is the master of monitor 1.
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  assert.deepEqual(self.grab.windowSlotRect(c, ws, 'master-stack', GEOM[1], 0), { x: 1000, y: 0, w: 400, h: 500 });
  self._masterRatios.set('1@DP-2', 0.75);
  assert.deepEqual(self.grab.windowSlotRect(c, ws, 'master-stack', GEOM[1], 0), { x: 1000, y: 0, w: 600, h: 500 });
});

test('windowSlotRect: workspaces on the primary only, a secondary tiles as its fixed group', () => {
  const [, ws] = stubGlobal();
  const c = W('c', ws, 1);
  const { self } = groupSelf(ws, [c], { _mutterSettings: { get_boolean: () => true } });
  assert.deepEqual(self.monitors.tiledMonitors(), [0, 1]);
  self.bsp.bspSetTree(ws, 1, leaf(c));
  self.bsp.bspTagGeometry(self.bsp.bspGetTree(ws, 1), GEOM[1].x, GEOM[1].y, GEOM[1].width, GEOM[1].height, 0);
  assert.deepEqual(self.grab.windowSlotRect(c, ws, 'dwindle', GEOM[1], 0), { x: 1000, y: 0, w: 800, h: 500 });
});

test('moveWindowToGroup: leaves the old tree, joins the new one, goes last, the workspace retiles', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0), c = W('c', ws, 1);
  const { self, retiles } = groupSelf(ws, [a, b, c]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, leaf(c));
  a._mon = 1;
  assert.equal(self.monitors.moveWindowToGroup(a, 'DP-2', 'monitor'), true);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  assert.deepEqual(treeWins(self, ws, 0), [b]);
  assert.deepEqual(treeWins(self, ws, 1).sort(byTitle), [a, c]);
  assert.deepEqual(self._workspaceOrders.get(ws), [b, c, a]);
  assert.deepEqual(retiles, [ws]);
  assert.equal(self.monitors.moveWindowToGroup(a, 'DP-2', 'monitor'), false, 'same group: nothing to do');
  assert.deepEqual(retiles, [ws]);
  // Workspaces on the primary only: b joins the secondary's fixed group,
  // whose tree is not the workspace group's.
  self.monitors.invalidate();
  self._mutterSettings = { get_boolean: () => true };
  b._mon = 1;
  self.monitors.moveWindowToGroup(b, 'DP-2', 'monitor');
  assert.equal(self.monitors.groupObj(ws, 1).fixed, true);
  assert.deepEqual(treeWins(self, ws, 1), [b]);
});

test('onWindowEnteredMonitor: regroups, except mid-drag, in transit, or off a removed monitor', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  let regroups = 0;
  const { self } = groupSelf(ws, [a, b], { _scheduleRegroup: () => regroups++ });
  a._mon = 1;
  // Any grab (mouse-resize off: Plaid does not track it, _grabOp stays null).
  self._grabbedWindow = a;
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-1', 'the grab end decides');
  self._grabbedWindow = null;
  self.monitors.onWindowEnteredMonitor(a, -1);
  assert.equal(self.monitors.windowConn(a), 'DP-1', 'in transit');
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  // b's monitor goes away: mutter moves it before monitors-changed.
  self._windowMonitors.set(b, 'HDMI-9');
  self.monitors.onWindowEnteredMonitor(b, 0);
  assert.equal(self.monitors.windowConn(b), 'HDMI-9');
  assert.equal(regroups, 1);
  // Not ours (never managed), or shutting down: nothing.
  const x = W('x', ws, 0);
  self.monitors.onWindowEnteredMonitor(x, 1);
  assert.equal(self._windowMonitors.has(x), false);
  self._shuttingDown = true;
  self.monitors.onWindowEnteredMonitor(a, 0);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
});

test('hotplug: a removed monitor\'s windows move to an unused workspace on their new monitor, its arrangement and layout stay', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0), c = W('c', ws, 0);
  const { self, retiles } = groupSelf(ws, [a, b, c]);
  wireWs(self, [a, b, c]);
  let saves = 0;
  self.persistence.scheduleSaveLayouts = () => saves++;
  // b and c were on HDMI-9 (now unplugged); mutter put them on DP-1.
  self._windowMonitors.set(b, 'HDMI-9');
  self._windowMonitors.set(c, 'HDMI-9');
  self._bspTrees.set(self.monitors.groupObjFor(ws, 'HDMI-9'), split('h', 0.7, leaf(b), leaf(c)));
  self.bsp.bspSetTree(ws, 0, leaf(a));
  self._workspaceLayouts.set('1@HDMI-9', 'dwindle');
  self._workspaceLayouts.set('2@HDMI-9', 'master-stack');
  const ws2 = global.workspace_manager.get_workspace_by_index(2);
  self._bspTrees.set(self.monitors.groupObjFor(ws2, 'HDMI-9'), split('v', 0.4, leaf({}), leaf({})));
  self.monitors.regroupWindows('hotplug');
  assert.equal(self.monitors.windowConn(b), 'DP-1');
  assert.equal(self.monitors.windowConn(c), 'DP-1');
  assert.deepEqual(treeWins(self, ws, 0), [a], 'workspace 1 does not reflow');
  assert.deepEqual([b, c].map(w => w.get_workspace()), [ws2, ws2], 'the empty workspace 2');
  assert.deepEqual(treeWins(self, ws2, 0), [b, c]);
  assert.deepEqual(self._workspaceOrders.get(ws2), [b, c]);
  assert.deepEqual(self._workspaceOrders.get(ws), [a]);
  const { home, conn, source, target } = self._evacuated.get(b);
  assert.deepEqual({ conn, source, target }, { conn: 'HDMI-9', source: ws, target: ws2 });
  assert.equal(home, self._evacuated.get(c).home, 'one arrangement for both');
  assert.equal(self._persistedDwindleRaw.get('1@HDMI-9'), 'h0.7000(l,l)');
  assert.equal(self._persistedDwindleByIndex.get('1@HDMI-9').ratio, 0.7);
  assert.equal(self._workspaceLayouts.get('2@HDMI-9'), 'master-stack', 'kept for its return');
  assert.equal(self._persistedDwindleRaw.has('2@HDMI-9'), false, 'a master-stack group has no dwindle shape');
  assert.equal(saves, 1);
  assert.ok(retiles.length > 0);
});

// The monitors: DP-1 alone (`false`) or DP-1 and DP-2 again (`true`).
function setSecond(on) {
  const conns = on ? ['DP-1', 'DP-2'] : ['DP-1'];
  global.display.get_n_monitors = () => conns.length;
  global.backend.get_monitor_manager = () => ({
    get_logical_monitors: () => conns.map((c, i) => ({ get_number: () => i, get_monitors: () => [{ get_connector: () => c }] })),
  });
}

// Workspace 1: a (DP-1), b (DP-2); workspace 2: e (DP-1), c (DP-2);
// workspace 3 empty. Popups are recorded.
function evacSelf() {
  const wss = stubGlobal({ nws: 4 });
  const [, ws1, ws2, ws3] = wss;
  const a = W('a', ws1, 0), b = W('b', ws1, 1), e = W('e', ws2, 0), c = W('c', ws2, 1);
  for (const w of [a, b, e, c]) w.get_compositor_private = () => ({});
  const { self } = groupSelf(ws1, [a, b]);
  self._workspaceOrders.set(ws2, [e, c]);
  for (const w of [e, c]) {
    self._windowWorkspaces.set(w, ws2);
    self._windowWSIndices.set(w, 2);
    self._windowMonitors.set(w, CONN[w._mon]);
  }
  self._backgroundAppParkingWs = wss[0];
  self.bsp.bspSetTree(ws1, 0, leaf(a));
  self.bsp.bspSetTree(ws1, 1, leaf(b));
  self.bsp.bspSetTree(ws2, 0, leaf(e));
  self.bsp.bspSetTree(ws2, 1, leaf(c));
  wireWs(self, [a, b, e, c]);
  const popups = [];
  self.signals.addTimeout = (_ms, cb) => cb();
  self.workspaces.showPopup = (title, sub) => popups.push([title, sub]);
  const unplug = () => {
    setSecond(false);
    for (const w of [b, c]) w._mon = 0;
    self.monitors.invalidate();
    self.monitors.regroupWindows('hotplug');
  };
  const replug = () => {
    setSecond(true);
    for (const w of [b, c]) w._mon = 1;
    self.monitors.invalidate();
    self.monitors.regroupWindows('hotplug');
  };
  return { self, wss, ws1, ws2, ws3, a, b, c, e, popups, unplug, replug };
}

test('evacuation: one unused workspace per source workspace, an empty one first, then a new one; one popup', () => {
  const t = evacSelf();
  t.unplug();
  const ws4 = global.workspace_manager.get_workspace_by_index(4);
  assert.deepEqual([t.b.get_workspace(), t.c.get_workspace()], [t.ws3, ws4]);
  assert.deepEqual([t.a, t.e].map(w => w.get_workspace()), [t.ws1, t.ws2], 'the rest stay');
  assert.deepEqual(treeWins(t.self, t.ws1, 0), [t.a]);
  assert.deepEqual(treeWins(t.self, t.ws3, 0), [t.b]);
  assert.deepEqual(t.self._workspaceOrders.get(ws4), [t.c]);
  assert.deepEqual([...t.self._createdEvacTargets], [ws4], 'only the appended one is ours to remove');
  assert.deepEqual(t.popups, [['DP-2 disconnected', '2 windows moved to Workspaces 3\u20134']]);
  t.self.monitors.regroupWindows('hotplug');
  assert.equal(t.popups.length, 1, 'a later pass does not repeat it');
});

test('evacuation: only managed windows are moved or counted; an unmanaged entry and the Background App are left alone', () => {
  const t = evacSelf();
  // Entries the pass must skip, each on the display that goes: u has a
  // monitor record but no managed workspace; bg is managed-looking but is the
  // Background App.
  const u = W('u', t.ws1, 1), bg = W('bg', t.ws1, 1);
  for (const w of [u, bg]) w.get_compositor_private = () => ({});
  t.self._windowMonitors.set(u, 'DP-2');
  t.self._windowMonitors.set(bg, 'DP-2');
  t.self._windowWorkspaces.set(bg, t.ws1);
  t.self._backgroundAppWin = bg;
  u._mon = 0; bg._mon = 0;
  t.unplug();
  assert.deepEqual([u.get_workspace(), bg.get_workspace()], [t.ws1, t.ws1], 'neither is moved');
  assert.equal(t.self._evacuated.has(u), false);
  assert.equal(t.self._evacuated.has(bg), false);
  assert.deepEqual([u, bg].map(w => t.self._windowMonitors.get(w)), ['DP-2', 'DP-2'], 'nor regrouped');
  assert.deepEqual(t.popups, [['DP-2 disconnected', '2 windows moved to Workspaces 3\u20134']], 'nor counted');
});

test('evacuation: on the replug each window goes back to its source workspace and group, and a made workspace goes', () => {
  const t = evacSelf();
  t.unplug();
  const ws4 = global.workspace_manager.get_workspace_by_index(4);
  t.replug();
  assert.deepEqual([t.b.get_workspace(), t.c.get_workspace()], [t.ws1, t.ws2]);
  assert.deepEqual([t.b, t.c].map(w => t.self.monitors.windowConn(w)), ['DP-2', 'DP-2']);
  assert.deepEqual(treeWins(t.self, t.ws1, 1), [t.b]);
  assert.deepEqual(treeWins(t.self, t.ws2, 1), [t.c]);
  assert.deepEqual(t.self._workspaceOrders.get(t.ws3), []);
  assert.equal(global.workspace_manager.get_n_workspaces(), 4, 'workspace 4 (made for c) removed');
  assert.ok(!global.workspace_manager.get_workspace_by_index(4) && t.ws3 === global.workspace_manager.get_workspace_by_index(3),
    'workspace 3 (already there) kept');
  assert.equal(ws4.list_windows().length, 0);
  assert.equal(t.self._evacuated.size, 0);
  assert.deepEqual(t.popups[1], ['DP-2 connected', '2 windows returned to their workspaces']);
});

test('evacuation: the return follows in our order with no workspace-changed (a resume pass)', () => {
  const t = evacSelf();
  t.unplug();
  for (const w of [t.b, t.c]) w._wsChanged = null;
  t.replug();
  assert.deepEqual([t.b, t.c].map(w => t.self._windowWorkspaces.get(w)), [t.ws1, t.ws2]);
  assert.deepEqual(t.self._workspaceOrders.get(t.ws1), [t.a, t.b]);
  assert.deepEqual(treeWins(t.self, t.ws3, 0), []);
  assert.deepEqual(treeWins(t.self, t.ws1, 1), [t.b]);
});

test('evacuation: a window moved off its evacuation workspace stays where it was put; a gone source keeps it too', () => {
  const t = evacSelf();
  t.unplug();
  t.b.change_workspace(t.ws2);
  // c's source (workspace 2) is removed meanwhile.
  const wm = global.workspace_manager;
  const ws4 = wm.get_workspace_by_index(4);
  t.self._evacuated.get(t.c).source = { gone: true };
  t.replug();
  assert.equal(t.b.get_workspace(), t.ws2, 'moved by hand: stays');
  assert.equal(t.c.get_workspace(), ws4, 'no source to go back to');
  assert.equal(wm.get_workspace_by_index(4), ws4, 'still has c: kept');
  assert.equal(t.self._evacuated.size, 0, 'both records dropped');
  assert.equal(t.popups.length, 1, 'nothing returned: no second popup');
});

test('evacuation: never slot 0, the parking, a non-empty or a source workspace; an empty shown one before a new one', () => {
  const t = evacSelf();
  const wm = global.workspace_manager;
  // Workspace 3 is shown and empty; a window shown on every workspace does not count.
  wm.get_active_workspace = () => t.ws3;
  const sticky = W('sticky', t.ws3, 0);
  sticky.is_on_all_workspaces = () => true;
  const n = wm.get_n_workspaces();
  t.unplug();
  assert.equal(t.b.get_workspace(), t.ws3, 'the shown empty workspace, as nothing else is free');
  assert.equal(wm.get_n_workspaces(), n + 1, 'c needs a new one');
  for (const ws of [t.wss[0], t.ws1, t.ws2]) assert.ok(![t.b, t.c].some(w => w.get_workspace() === ws));
  // A made workspace that is shown is not removed until it is not.
  const made = wm.get_workspace_by_index(4);
  wm.get_active_workspace = () => made;
  t.replug();
  assert.equal(wm.get_workspace_by_index(4), made, 'shown: kept');
  wm.get_active_workspace = () => t.ws1;
  t.self.monitors.cleanupEvacuation();
  assert.equal(wm.get_workspace_by_index(4), null, 'removed once not shown');
});

test('evacuation: a closed window leaves no record; the records survive a lock cycle', () => {
  const t = evacSelf();
  for (const w of [t.a, t.b, t.c, t.e]) w._plaidSignalsConnected = true;
  t.unplug();
  const rec = t.self._evacuated.get(t.c);
  t.self.windows.removeWindow(t.b);
  assert.equal(t.self._evacuated.has(t.b), false);
  const next = lockCycle(t.self, [t.a, t.c, t.e], { wire: true });
  assert.equal(next._evacuated.get(t.c), rec);
  assert.deepEqual([...next._createdEvacTargets], [...t.self._createdEvacTargets]);
});

test('evacuation: an empty workspace not shown before the shown one; a remembered target at slot 0 or the parking is not reused', () => {
  const t = evacSelf();
  const wm = global.workspace_manager;
  const ws4 = wm.append_new_workspace();
  wm.get_active_workspace = () => t.ws3;
  t.self._backgroundAppParkingWs = ws4;
  t.self._evacTargets = new Map([['DP-2|1', t.wss[0]], ['DP-2|2', ws4]]);
  t.unplug();
  const ws5 = wm.get_workspace_by_index(5);
  assert.deepEqual([t.b.get_workspace(), t.c.get_workspace()], [t.ws3, ws5],
    'b: slot 0 is no target, the shown empty workspace 3 is all there is; c: workspace 4 is the parking, so a new one');
  const u = evacSelf();
  const ws4b = global.workspace_manager.append_new_workspace();
  global.workspace_manager.get_active_workspace = () => u.ws3;
  u.unplug();
  assert.deepEqual([u.b.get_workspace(), u.c.get_workspace()], [ws4b, u.ws3], 'the hidden empty workspace 4 first');
});

test('evacuation: a window mutter leaves on the remaining monitor at the replug is no longer restored later', () => {
  const t = evacSelf();
  t.unplug();
  setSecond(true);
  t.c._mon = 1;
  t.self.monitors.invalidate();
  t.self.monitors.regroupWindows('hotplug');
  assert.equal(t.self._evacuated.has(t.b), false, 'b stayed on DP-1: its record goes');
  // Later moved to DP-2 by hand, from where it was: it stays there.
  t.b._mon = 1;
  t.self.monitors.regroupWindows('hotplug');
  assert.equal(t.b.get_workspace(), t.ws3);
});

test('evacuation: after a replug the next unplug picks afresh, not the workspace it used before', () => {
  const t = evacSelf();
  t.unplug();
  t.replug();
  W('busy', t.ws3, 0);
  t.unplug();
  assert.notEqual(t.b.get_workspace(), t.ws3, 'workspace 3 has a window of its own now');
});

test('evacuation: a window that moves to another display than the one it left is not restored', () => {
  const t = evacSelf();
  t.unplug();
  // A different display arrives as the second; b is moved onto it.
  global.display.get_n_monitors = () => 2;
  global.backend.get_monitor_manager = () => ({
    get_logical_monitors: () => ['DP-1', 'HDMI-1'].map((c, i) => ({ get_number: () => i, get_monitors: () => [{ get_connector: () => c }] })),
  });
  t.b._mon = 1;
  t.self.monitors.invalidate();
  t.self.monitors.regroupWindows('hotplug');
  assert.equal(t.self.monitors.windowConn(t.b), 'HDMI-1');
  assert.equal(t.b.get_workspace(), t.ws3, 'not DP-2: stays on its evacuation workspace');
  assert.equal(t.self._evacuated.has(t.b), true, 'kept for DP-2\'s return');
});

test('formatWorkspaces: one, a run, a list, none', () => {
  const [, ws] = stubGlobal();
  const { self } = groupSelf(ws, []);
  const f = (l) => self.monitors.formatWorkspaces(l);
  assert.equal(f([3]), 'Workspace 3');
  assert.equal(f([4, 3, 3, 5]), 'Workspaces 3\u20135');
  assert.equal(f([2, 5]), 'Workspaces 2, 5');
  assert.equal(f([0]), 'an unused workspace');
});

test('drop on another monitor: onto a window it splits that leaf, onto an empty monitor it fills it', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0, { x: 0, y: 0, width: 500, height: 500 });
  const b = W('b', ws, 0, { x: 500, y: 0, width: 500, height: 500 });
  const c = W('c', ws, 1, { x: 1000, y: 0, width: 400, height: 500 });
  const d = W('d', ws, 1, { x: 1400, y: 0, width: 400, height: 500 });
  const { self, retiles } = groupSelf(ws, [a, b, c, d]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, split('h', 0.6, leaf(c), leaf(d)));
  // The preview is where b lands, as within a monitor.
  const plan = self.dragPreview.crossDropPlan(b, ws, 1, 1200, 250);
  assert.deepEqual(plan.rect, { x: 1000, y: 300, w: 480, h: 200 });
  assert.equal(treeWins(self, ws, 1).length, 2, 'the plan changes nothing');
  self.windows.dropOnGroup(b, ws, 1, 1200, 250);
  assert.equal(self.monitors.windowConn(b), 'DP-2');
  const t1 = self.bsp.bspGetTree(ws, 1);
  // c (480x500) splits stacked, b below it, at the target's own ratio.
  assert.deepEqual(self.bsp.bspCollectWindows(t1.first), [c, b]);
  assert.equal(t1.first.direction, 'v');
  assert.equal(t1.first.ratio, 0.6);
  assert.equal(t1.second.window, d);
  assert.deepEqual(treeWins(self, ws, 0), [a]);
  assert.deepEqual(retiles, [ws]);
  // Monitor 1 emptied, then a dropped onto it.
  for (const w of [b, c, d]) {
    self.monitors.removeFromGroupTree(w, ws, 'DP-2');
    self._windowMonitors.set(w, 'DP-1');
  }
  assert.equal(self.dragPreview.crossDropPlan(a, ws, 1, 500, 100), null, 'the pointer is not on monitor 1');
  assert.deepEqual(self.dragPreview.crossDropPlan(a, ws, 1, 1100, 100), { rect: { x: 1000, y: 0, w: 800, h: 500 } });
  self.windows.dropOnGroup(a, ws, 1, 1100, 100);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  assert.equal(self.bsp.bspGetTree(ws, 1).window, a);
});

test('swapAcrossGroups: the two windows trade leaves, order slots and monitors', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0), c = W('c', ws, 1), d = W('d', ws, 1);
  const { self } = groupSelf(ws, [a, b, c, d]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(c), leaf(d)));
  const st = { win: b };
  self._animStates = [st];
  b._plaidTickSent = { at: Date.now(), sentAt: [], end: [0, 0, 1, 1] };
  self.monitors.swapAcrossGroups(ws, b, c);
  assert.deepEqual(treeWins(self, ws, 0), [a, c]);
  assert.deepEqual(treeWins(self, ws, 1), [b, d]);
  assert.deepEqual([self.monitors.windowConn(b), self.monitors.windowConn(c)], ['DP-2', 'DP-1']);
  assert.deepEqual(self._workspaceOrders.get(ws), [a, c, b, d]);
  assert.equal(st.regrouped, true, 'the swap goes through the same group record');
  assert.equal(b._plaidTickSent, null);
});

function edgeSelf(extra = {}) {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0, { x: 0, y: 0, width: 500, height: 500 });
  const b = W('b', ws, 0, { x: 500, y: 0, width: 500, height: 500 });
  const c = W('c', ws, 1, { x: 1000, y: 0, width: 800, height: 500 });
  global.display.focus_window = b;
  let activated = null;
  for (const w of [a, b, c]) w.activate = () => { activated = w; };
  GLib.idle_add = () => 0;
  const r = groupSelf(ws, [a, b, c], { _cursorWarpDeferred: () => {}, ...extra });
  r.self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  r.self.bsp.bspSetTree(ws, 1, leaf(c));
  return { ...r, ws, a, b, c, activated: () => activated };
}

test('focus and swap cross the monitor edge', () => {
  const { self, retiles, ws, a, b, c, activated } = edgeSelf();
  self.actions.moveFocus('right');
  assert.equal(activated(), c);
  self.actions.swapWindow('right');
  assert.deepEqual(treeWins(self, ws, 0), [a, c]);
  assert.equal(self.bsp.bspGetTree(ws, 1).window, b);
  assert.deepEqual([self.monitors.windowConn(b), self.monitors.windowConn(c)], ['DP-2', 'DP-1']);
  assert.deepEqual(retiles, [ws]);
});

// Above b (DP-1): `up` in b's own group, 100 px away, and `across`, a DP-2
// window whose frame reaches over the seam, 10 px away.
test('directional focus prefers the focused window\'s monitor, then crosses the seam', () => {
  const [, ws] = stubGlobal();
  const b = W('b', ws, 0, { x: 600, y: 600, width: 400, height: 400 });
  const up = W('up', ws, 0, { x: 0, y: 0, width: 700, height: 500 });
  const across = W('across', ws, 1, { x: 600, y: 0, width: 400, height: 590 });
  const { self } = groupSelf(ws, [b, up, across]);
  assert.equal(self.bsp.findDirectionalTarget(b, 'up', [b, up, across]), up,
    'a neighbour on the same monitor beats a nearer one on the other');
  self._windowMonitors.set(up, CONN[1]);
  assert.equal(self.bsp.findDirectionalTarget(b, 'up', [b, up, across]), across,
    'with none on its own monitor it takes the nearest across');
});

test('swap: not into a monitor with the floating layout', () => {
  const floating = edgeSelf();
  floating.self._workspaceLayouts.set('1@DP-2', 'floating');
  floating.self.actions.swapWindow('right');
  assert.deepEqual([floating.self.monitors.windowConn(floating.b), floating.self.monitors.windowConn(floating.c)], ['DP-1', 'DP-2']);
  assert.deepEqual(floating.retiles, []);
});

test('swap and resize of a window in a floating group on another monitor: as a float', () => {
  const { self, retiles, b, c } = edgeSelf();
  self._workspaceLayouts.set('1@DP-2', 'floating');
  global.display.focus_window = c;
  const moved = [];
  self.actions.moveFloating = (w, d) => moved.push([w, d]);
  self.actions.resizeFloating = (w, axis) => moved.push([w, axis]);
  self.actions.swapWindow('left');
  self.actions.resizeWindow('grow', 'width');
  assert.deepEqual(moved, [[c, 'left'], [c, 'width']]);
  assert.deepEqual([self.monitors.windowConn(b), self.monitors.windowConn(c)], ['DP-1', 'DP-2']);
  assert.deepEqual(retiles, []);
  // Tiled again there: no tree takes it.
  self.bsp.bspSetTree(self._windowWorkspaces.get(c), 1, null);
  self._toggleFloatWindows.add(c);
  self.actions.toggleFloat();
  assert.equal(self.bsp.bspGetTree(self._windowWorkspaces.get(c), 1), null);
});

test('cycleLayout: only the focused monitor\'s layout changes, its popup on that monitor', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), c = W('c', ws, 1);
  global.display.focus_window = c;
  const shown = [];
  const { self, retiles } = groupSelf(ws, [a, c], { _showPopup: (...args) => shown.push(args) });
  self.actions.cycleLayout();
  assert.equal(self.windows.getWorkspaceLayout(ws, 1), 'spiral');
  assert.equal(self.windows.getWorkspaceLayout(ws, 0), 'dwindle');
  assert.deepEqual([...self._workspaceLayouts], [['1@DP-2', 'spiral']]);
  assert.equal(shown[0][4], 1);
  global.display.focus_window = a;
  self.actions.cycleLayout();
  assert.deepEqual([...self._workspaceLayouts].sort(), [[1, 'spiral'], ['1@DP-2', 'spiral']]);
  assert.equal(shown[1][4], 0);
  assert.equal(retiles.length, 2);
  // No focus: the pointer's monitor.
  global.display.focus_window = null;
  global.display.get_current_monitor = () => 1;
  self.actions.cycleLayout();
  assert.equal(self.windows.getWorkspaceLayout(ws, 1), 'master-stack');
});

test('maybeReassertSlot: a window already on another monitor is not pulled back', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self, retiles } = groupSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspTagGeometry(self.bsp.bspGetTree(ws, 0), 0, 0, 1000, 500, 0);
  // mutter moved it (frame on DP-2) before window-entered-monitor.
  a._frame = { x: 1000, y: 0, width: 800, height: 500 };
  self.grab.maybeReassertSlot(a);
  assert.deepEqual(retiles, []);
  // Off its slot on its own monitor: re-asserted.
  a._frame = { x: 10, y: 0, width: 300, height: 500 };
  self._slotReassertTimes.clear();
  self.grab.maybeReassertSlot(a);
  assert.deepEqual(retiles, [ws]);
});

test('maybeReassertSlot: a window off a slot already accepted for it is not retiled', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self, retiles } = groupSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspTagGeometry(self.bsp.bspGetTree(ws, 0), 0, 0, 1000, 500, 0);
  const slot = self.grab.windowSlotRect(a, ws, self.windows.getWorkspaceLayout(ws, 0),
    self.monitors.monitorWorkArea(ws, 0), self._settings.get_int('inside-gap'));
  // The client keeps resizing itself after its slot was accepted.
  self.windows.showSpawnHidden = () => {};
  self.placement.acceptLanding(a, { targetX: slot.x, targetY: slot.y, targetW: slot.w, targetH: slot.h }, 'test');
  a._frame = { x: slot.x, y: slot.y, width: slot.w - 120, height: slot.h };
  self.grab.maybeReassertSlot(a);
  assert.deepEqual(retiles, []);
  // Another slot (the layout moved on): re-asserted as before.
  self.placement.landingSlotChanged(a);
  self._slotReassertTimes.clear();
  self.grab.maybeReassertSlot(a);
  assert.deepEqual(retiles, [ws]);
});

test('grab end: a window left on another monitor joins it (float, untracked grab); other grabs leave it', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0), f = W('f', ws, 0);
  let regroups = 0;
  const { self, retiles } = groupSelf(ws, [a, b, f], { _scheduleRegroup: () => regroups++ });
  self._toggleFloatWindows.add(f);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  // mouse-resize off: Plaid does not track the grab (_grabOp stays null).
  for (const w of [f, b]) {
    self.grab.onGrabOpBegin(w, 1);
    assert.equal(self._grabOp, null);
    w._mon = 1;
    self.monitors.onWindowEnteredMonitor(w, 1);
    assert.equal(self.monitors.windowConn(w), 'DP-1', 'not mid-grab');
    self.grab.onGrabOpEnd(w, 1);
    assert.equal(self.monitors.windowConn(w), 'DP-2');
    assert.equal(self._grabbedWindow, null);
  }
  assert.deepEqual(treeWins(self, ws, 0), [a]);
  assert.deepEqual(treeWins(self, ws, 1), [b], 'the tiled one joins the layout there');
  assert.equal(retiles.length, 2);
  // A grab of another window ends: nothing to do for a.
  self.grab.onGrabOpBegin(b, 1);
  self.monitors.regroupAfterGrab(a);
  assert.equal(self._grabbedWindow, b);
  // Its monitor went away mid-drag and it is nowhere yet: the regroup takes it.
  self._windowMonitors.set(a, 'HDMI-9');
  a._mon = -1;
  self.grab.onGrabOpBegin(a, 1);
  self.grab.onGrabOpEnd(a, 1);
  assert.equal(regroups, 1);
});

test('regroupWindows: a window being dragged waits for its grab end', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 1), b = W('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  self._windowMonitors.set(a, 'DP-1');
  self._windowMonitors.set(b, 'DP-1');
  self._grabbedWindow = a;
  self.monitors.regroupWindows('hotplug');
  assert.deepEqual([self.monitors.windowConn(a), self.monitors.windowConn(b)], ['DP-1', 'DP-2']);
});

test('own animation vs a real move: only positions the configure ticks sent are ignored', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  // A run moving a to a slot on DP-1 passes over DP-2 (late commit).
  const run = { targetX: 10, targetY: 0, targetW: 300, targetH: 500 };
  self.placement.tickConfigure(a, 1100, 0, 300, 500, run);
  self.placement.tickConfigure(a, 10, 0, 300, 500, run);
  a._frame = { x: 1100, y: 0, width: 300, height: 500 };
  a._mon = 1;
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-1');
  // mutter moves it (a position the ticks never sent) mid-run: it regroups
  // and the run leaves it alone.
  const st = { win: a };
  self._animStates = [st];
  a._frame = { x: 1200, y: 0, width: 300, height: 500 };
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  assert.equal(st.regrouped, true);
  assert.equal(a._plaidTickSent, null);
});

test('tick record: a window still serializes (the landing diagnostic prints its tree)', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  const st = { win: a, targetX: 0, targetY: 0, targetW: 500, targetH: 500 };
  self.placement.tickConfigure(a, 0, 0, 500, 500, st);
  assert.doesNotThrow(() => JSON.stringify(self.bsp.bspGetTree(ws, 0)));
});

test('own animation vs a real move: a move back to where the run started is the user\'s', () => {
  stubGlobal({ conns: ['DP-1', 'DP-2', 'DP-3'] });
  const ws = global.workspace_manager.get_workspace_by_index(1);
  const a = W('a', ws, 1), b = W('b', ws, 2);
  const { self } = groupSelf(ws, [a, b]);
  self.monitors.swapAcrossGroups(ws, a, b);
  assert.equal(self.monitors.windowConn(a), 'DP-3');
  const run = { targetX: 1800, targetY: 0, targetW: 800, targetH: 500 };
  for (const x of [1200, 1600, 1800]) self.placement.tickConfigure(a, x, 0, 800, 500, run);
  // Super+Shift+Left within the settle time: mutter keeps the work-area
  // offset, so the frame lands on the run's start.
  a._frame = { x: 1000, y: 0, width: 800, height: 500 };
  a._mon = 1;
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  // A fresh run: the positions of the run before it are not its own.
  self._windowMonitors.set(a, 'DP-3');
  for (const x of [1200, 1600, 1800]) self.placement.tickConfigure(a, x, 0, 800, 500, run);
  a._frame = { x: 1800, y: 0, width: 800, height: 500 };
  self.placement.tickConfigure(a, 1850, 0, 800, 500, { targetX: run.targetX, targetY: run.targetY, targetW: run.targetW, targetH: run.targetH });
  a._frame = { x: 1200, y: 0, width: 800, height: 500 };
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
});

test('three monitors: our own run crossing the middle monitor does not regroup', () => {
  stubGlobal({ conns: ['DP-1', 'DP-2', 'DP-3'] });
  const ws = global.workspace_manager.get_workspace_by_index(1);
  const a = W('a', ws, 2), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  const run = { targetX: 1900, targetY: 0, targetW: 600, targetH: 500 };
  // A swap sent it from DP-1 to a slot on DP-3; this tick lies over DP-2.
  a._frame = { x: 900, y: 0, width: 300, height: 500 };
  self.placement.tickConfigure(a, 1100, 0, 300, 500, run);
  a._mon = 1;
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-3', 'passing over DP-2');
  // mutter emits window-entered-monitor inside the configure itself, on the
  // run's first tick too (nothing recorded before it).
  a._plaidTickSent = null;
  a._frame = { x: 900, y: 0, width: 300, height: 500 };
  a.move_resize_frame = (_u, x, y, width, height) => {
    a._frame = { x, y, width, height };
    a._mon = 1;
    self.monitors.onWindowEnteredMonitor(a, 1);
  };
  const run2 = { targetX: run.targetX, targetY: run.targetY, targetW: run.targetW, targetH: run.targetH };
  self.placement.tickConfigure(a, 1100, 0, 300, 500, run2);
  assert.equal(self.monitors.windowConn(a), 'DP-3', 'first tick over DP-2');
  // mutter clamps the frame's height to the monitor it is over: still ours.
  a.move_resize_frame = (_u, x, y, width, height) => {
    a._frame = { x, y, width, height: Math.min(height, 400) };
    self.monitors.onWindowEnteredMonitor(a, 1);
  };
  self.placement.tickConfigure(a, 1150, 0, 300, 500, run2);
  assert.equal(self.monitors.windowConn(a), 'DP-3', 'size clamped by mutter');
  // A lagging client still at the run's start on the next tick: that frame
  // is not one the ticks sent, so a user move landing there is the user's.
  a.move_resize_frame = (_u, x, y, width, height) => { a._frame = { x, y, width, height }; };
  const run3 = { targetX: 1900, targetY: 0, targetW: 600, targetH: 500 };
  a._frame = { x: 900, y: 0, width: 300, height: 500 };
  self.placement.tickConfigure(a, 1100, 0, 300, 500, run3);
  a._frame = { x: 900, y: 0, width: 300, height: 500 };
  self.placement.tickConfigure(a, 1300, 0, 300, 500, run3);
  assert.deepEqual(a._plaidTickSent.sentAt, ['1100,0', '1300,0']);
  a._frame = { x: 900, y: 0, width: 300, height: 500 };
  self.monitors.onWindowEnteredMonitor(a, 0);
  assert.equal(self.monitors.windowConn(a), 'DP-1', 'the start frame is not ours');
  self._windowMonitors.set(a, 'DP-3');
  a.move_resize_frame = (_u, x, y, width, height) => { a._frame = { x, y, width, height }; };
  // A position the ticks never sent: mutter moved it.
  a._frame = { x: 1200, y: 40, width: 300, height: 400 };
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  // The ticks' frame, but their run does not end on its group's monitor:
  // something regrouped it since, so the frame is mutter's answer.
  self._windowMonitors.set(a, 'DP-3');
  self.placement.tickConfigure(a, 1100, 0, 300, 500, run2);
  self._windowMonitors.set(a, 'DP-1');
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  // A frame the ticks sent long ago: not a run in flight any more.
  self._windowMonitors.set(a, 'DP-3');
  self.placement.tickConfigure(a, 1100, 0, 300, 500, run2);
  a._plaidTickSent.at = 0;
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
});

test('a tick run leaves a window that changed monitor mid-run where mutter put it', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0, { x: 0, y: 0, width: 300, height: 500 });
  const b = W('b', ws, 0, { x: 300, y: 0, width: 700, height: 500 });
  for (const w of [a, b]) w.get_compositor_private = () => ({});
  let tick = null;
  const orig = GLib.timeout_add;
  GLib.timeout_add = (_p, _ms, fn) => { tick = fn; return 1; };
  try {
    const { self } = groupSelf(ws, [a, b], { _getAnimationTime: () => 0.1, _verifyAnimationLanding: () => {} });
    self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
    self.placement.animRetile(ws, [{ mon: 0, tiled: [a, b], layout: 'dwindle', places: true }]);
    assert.ok(tick, 'a tick run started');
    // Super+Shift+Right mid-run: mutter moves a, the group follows.
    a._frame = { x: 1100, y: 0, width: 300, height: 500 };
    a._mon = 1;
    self.monitors.onWindowEnteredMonitor(a, 1);
    assert.equal(self.monitors.windowConn(a), 'DP-2');
    self._animStartTime = 0; // the run is over: last tick
    tick();
    assert.deepEqual(a._frame, { x: 1100, y: 0, width: 300, height: 500 }, 'not pulled back');
    assert.deepEqual(b._frame, { x: 500, y: 0, width: 500, height: 500 });
  } finally {
    GLib.timeout_add = orig;
  }
});

test('animRetile: every group is laid out on its own monitor in one run', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), c = W('c', ws, 1), d = W('d', ws, 1);
  for (const w of [a, c, d]) w.get_compositor_private = () => ({});
  let tick = null;
  const orig = GLib.timeout_add;
  GLib.timeout_add = (_p, _ms, fn) => { tick = fn; return 1; };
  try {
    const { self } = groupSelf(ws, [a, c, d], { _getAnimationTime: () => 0.1, _verifyAnimationLanding: () => {} });
    self._workspaceLayouts.set('1@DP-2', 'master-stack');
    self.layouts.doRetileWorkspace(ws);
    self._animStartTime = 0;
    tick();
    assert.deepEqual(a._frame, { x: 0, y: 0, width: 1000, height: 500 });
    assert.deepEqual(c._frame, { x: 1000, y: 0, width: 400, height: 500 });
    assert.deepEqual(d._frame, { x: 1400, y: 0, width: 400, height: 500 });
    // Our own ticks: each window's record ends on its own monitor.
    assert.deepEqual(d._plaidTickSent.end, [1400, 0, 400, 500]);
  } finally {
    GLib.timeout_add = orig;
  }
});

test('retileDwindle and retile: each group keeps its own tree; a monitor whose work area is not ready waits', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0), c = W('c', ws, 1), d = W('d', ws, 1);
  const { self } = groupSelf(ws, [a, b, c, d]);
  self._animTargets = new Map();
  self.layouts.retileDwindle(ws, [a, b], 0);
  self.layouts.retileDwindle(ws, [c, d], 1);
  assert.deepEqual(treeWins(self, ws, 0), [a, b]);
  assert.deepEqual(treeWins(self, ws, 1), [c, d]);
  assert.deepEqual(self._animTargets.get(d), { x: 1400, y: 0, w: 400, h: 500 });
  // Monitor 1's work area mid-hotplug: only monitor 0 is laid out.
  self._animTargets = null;
  ws.get_work_area_for_monitor = (m) => (m === 1 ? { x: 1000, y: 0, width: 1, height: 1 } : { ...GEOM[m] });
  const runs = [];
  self.placement.animRetile = (_w, groups) => runs.push(groups.map(g => g.mon));
  self._getAnimationTime = () => 0.1;
  self.placement.getAnimationTime = () => 0.1;
  self.layouts.doRetileWorkspace(ws);
  assert.deepEqual(runs, [[0]]);
});

test('bspInsertForWorkspace: a new window on another monitor splits the leaf under the pointer there', () => {
  const [, ws] = stubGlobal({ pointer: [1200, 250] });
  const c = W('c', ws, 1), d = W('d', ws, 1), x = W('x', ws, 1);
  const { self } = groupSelf(ws, [c, d, x]);
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(c), leaf(d)));
  self.bsp.bspInsertForWorkspace(ws, x, 1);
  const t = self.bsp.bspGetTree(ws, 1);
  assert.deepEqual(self.bsp.bspCollectWindows(t.first), [c, x]);
  assert.equal(t.second.window, d);
});

test('addWindow: a window joins the group of the monitor it opens on (the primary while it has none)', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 1), b = W('b', ws, -1);
  const { self } = groupSelf(ws, []);
  for (const w of [a, b]) w.connectObject = () => 1;
  self.windows.addWindow(a, true);
  self.windows.addWindow(b, true);
  assert.deepEqual([self.monitors.windowConn(a), self.monitors.windowConn(b)], ['DP-2', 'DP-1']);
  assert.deepEqual(treeWins(self, ws, 1), [a]);
  assert.deepEqual(treeWins(self, ws, 0), [b]);
});

test('drop over a floating monitor: it goes there, nothing lays it out; over a fixed group it joins its tree', () => {
  const [, ws] = stubGlobal({ pointer: [1600, 250] });
  const a = W('a', ws, 0), b = W('b', ws, 0), d = W('d', ws, 1);
  const { self } = groupSelf(ws, [a, b, d]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, leaf(d));
  self._workspaceLayouts.set('1@DP-2', 'floating');
  assert.deepEqual(self.dragPreview.crossDropPlan(a, ws, 1, 1600, 250), {});
  self.windows.repositionWindow(a, ws);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  assert.deepEqual(treeWins(self, ws, 1), [d]);
  // Workspaces on the primary only: monitor 1 tiles as its fixed group.
  self._workspaceLayouts.delete('1@DP-2');
  self._mutterSettings = { get_boolean: () => true };
  self.monitors.invalidate();
  self.windows.repositionWindow(b, ws);
  assert.equal(self.monitors.windowConn(b), 'DP-2');
  assert.ok(treeWins(self, ws, 1).includes(b), 'b joins the fixed group\'s tree');
});

test('save: a primary change since the last save moves the single-monitor keys to the new primary', () => {
  const [, ws] = stubGlobal({ primary: 1 });
  const a = W('a', ws, 0), c = W('c', ws, 1);
  const { self } = groupSelf(ws, [a, c]);
  self._keyedPrimary = 'DP-1';
  self._settings = recSettings();
  self._workspaceLayouts = new Map([[1, 'floating'], ['1@DP-2', 'master-stack']]);
  self.persistence.savePersistedLayouts();
  const v = self._settings.v;
  assert.equal(v['monitor-primary-connector'], 'DP-2');
  assert.deepEqual(v['workspace-layouts'], ['1:master-stack', '2:dwindle']);
  assert.ok(v['monitor-workspace-layouts'].includes('DP-1:1:floating'));
});

test('connectors: a lookup missing a monitor holds until the next change; the full one regroups', () => {
  stubGlobal({ conns: ['DP-1', ''] });
  let regroups = 0, lookups = 0;
  const count = () => {
    const mm = global.backend.get_monitor_manager;
    global.backend.get_monitor_manager = () => { lookups++; return mm(); };
  };
  count();
  const self = makeSelf({}, { _scheduleRegroup: () => regroups++ });
  assert.equal(self.monitors.monConn(1), '#1');
  assert.equal(self.monitors.monConn(1), '#1');
  assert.equal(lookups, 1, 'not re-queried on every call');
  stubGlobal();
  count();
  assert.equal(self.monitors.monConn(1), '#1', 'until the monitors change');
  self.monitors.invalidate();
  assert.equal(self.monitors.monConn(1), 'DP-2');
  assert.equal(regroups, 1);
  self.monitors.invalidate();
  assert.equal(self.monitors.monConn(1), 'DP-2');
  assert.equal(regroups, 1);
  // Its "#1" windows are then off a missing monitor: the regroup moves them.
  assert.equal(self.monitors.connMon('#1'), -1);
});

test('syncKeyedPrimary: a primary keyed by index while unnamed keeps its keys once named', () => {
  const [, ws] = stubGlobal({ conns: ['', 'DP-2'] });
  const a = W('a', ws, 0);
  const { self } = groupSelf(ws, [a], { _scheduleRegroup: () => {} });
  assert.equal(self.monitors.keyedPrimaryConn(), '#0');
  self._windowMonitors.set(a, '#0');
  self._workspaceLayouts.set(1, 'master-stack');
  const tree = leaf(a);
  self._bspTrees.set(ws, tree);
  globalThis.global.backend = stubGlobalBackend(['DP-1', 'DP-2']);
  self.monitors.invalidate();
  assert.equal(self.monitors.syncKeyedPrimary(), true);
  assert.equal(self.monitors.keyedPrimaryConn(), 'DP-1');
  assert.deepEqual([...self._workspaceLayouts], [[1, 'master-stack']]);
  assert.equal(self.monitors.windowConn(a), 'DP-1');
  assert.equal(self.bsp.bspGetTree(ws, 0), tree);
});

function stubGlobalBackend(conns) {
  return {
    get_monitor_manager: () => ({
      get_logical_monitors: () => conns.map((c, i) => ({
        get_number: () => i,
        get_monitors: () => [{ get_connector: () => c }],
      })),
    }),
  };
}

// A drag (stubs for the drag state).
function dragSelf(ws, wins, extra = {}) {
  const shown = [];
  const r = groupSelf(ws, wins, {
    _showDropPreview: (x, y, w, h) => shown.push({ x, y, w, h }),
    _hideDropPreview: () => shown.push(null),
    ...extra,
  });
  r.self.grab.movedPastGrace = () => true;
  return { ...r, shown };
}

test('drag the only window of a monitor onto an empty monitor: preview and drop fill it', () => {
  const [, ws] = stubGlobal({ pointer: [1400, 250] });
  const a = W('a', ws, 0);
  const { self, shown } = dragSelf(ws, [a]);
  self.bsp.bspSetTree(ws, 0, leaf(a));
  self.dragPreview.updateMoveDragPreview(a);
  assert.deepEqual(shown.at(-1), { x: 1000, y: 0, w: 800, h: 500 });
  self.windows.repositionWindow(a, ws);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  assert.equal(self.bsp.bspGetTree(ws, 1).window, a);
});

test('drag preview over another monitor uses that monitor\'s tree', () => {
  const [, ws] = stubGlobal({ pointer: [200, 250] });
  const a = W('a', ws, 0, { x: 0, y: 0, width: 500, height: 500 });
  const b = W('b', ws, 0, { x: 500, y: 0, width: 500, height: 500 });
  const c = W('c', ws, 1, { x: 1000, y: 0, width: 400, height: 500 });
  const d = W('d', ws, 1, { x: 1400, y: 0, width: 400, height: 500 });
  const { self, shown } = dragSelf(ws, [a, b, c, d]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(c), leaf(d)));
  self.dragPreview.updateMoveDragPreview(b);
  // Where b lands: a alone, split side by side.
  assert.deepEqual(shown.at(-1), { x: 500, y: 0, w: 500, h: 500 }, 'b over a');
  global.get_pointer = () => [1600, 250, 0];
  self.dragPreview.updateMoveDragPreview(b);
  assert.deepEqual(shown.at(-1), { x: 1400, y: 250, w: 400, h: 250 }, 'b over d on monitor 1');
  // Over a monitor that does not tile: no preview (the drop moves it there untiled).
  self._mutterSettings = { get_boolean: () => true };
  self.monitors.invalidate();
  self.dragPreview.updateMoveDragPreview(b);
  assert.equal(shown.at(-1), null);
});

test('master-stack drop on another monitor lands before the window under the pointer', () => {
  for (const layout of ['master-stack', 'centered-master-stack']) {
    const [, ws] = stubGlobal();
    const a = W('a', ws, 0), c = W('c', ws, 1), d = W('d', ws, 1), e = W('e', ws, 1);
    const { self, shown } = dragSelf(ws, [a, c, d, e]);
    self._workspaceLayouts.set('1@DP-2', layout);
    // master c; flat stack d, e on the right / centered: d left, e right.
    const px = layout === 'master-stack' ? 1700 : 1050;
    global.get_pointer = () => [px, 100, 0];
    self.dragPreview.updateMoveDragPreview(a);
    assert.equal(shown.at(-1).x, layout === 'master-stack' ? 1400 : 1000, layout);
    self.windows.repositionWindow(a, ws);
    assert.equal(self.monitors.windowConn(a), 'DP-2', layout);
    assert.deepEqual(self.monitors.getWindowsForGroup(ws, 1), [c, a, d, e], layout);
  }
});

test('same-monitor master-stack drop counts only that monitor\'s windows', () => {
  const [, ws] = stubGlobal({ pointer: [750, 100] });
  const c = W('c', ws, 1), a = W('a', ws, 0), b = W('b', ws, 0), d = W('d', ws, 0);
  const { self } = dragSelf(ws, [c, a, b, d]);
  self._workspaceLayouts.set(1, 'master-stack');
  // d dropped on b's stack slot (index 1 of a, b, d).
  self.windows.repositionWindow(d, ws);
  assert.deepEqual(self.monitors.getWindowsForGroup(ws, 0), [a, d, b]);
  assert.deepEqual(self.monitors.getWindowsForGroup(ws, 1), [c]);
});

test('resize acts on the focused window\'s monitor only', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0), c = W('c', ws, 1);
  global.display.focus_window = a;
  const lone = groupSelf(ws, [a, c], { _cursorWarpDeferred: () => {} });
  lone.self._settings = { ...lone.self._settings, get_int: (k) => (k === 'resize-amount' ? 450 : 0), get_string: () => 'master-stack' };
  lone.self.actions.resizeWindow('grow', 'width');
  assert.equal(lone.self._masterRatios.size, 0, 'a lone window on its monitor: nothing to resize');
  assert.deepEqual(lone.retiles, [], 'nor to retile');
  const { self } = groupSelf(ws, [a, c, b]);
  self._workspaceLayouts.set(1, 'master-stack');
  self.layouts.resizeMasterStack(a, ws, 'width', 450, 0);
  // One stack window on monitor 0: the master may grow to 1000 - 100.
  assert.equal(self._masterRatios.get(1), 0.9);
  assert.equal(self._masterRatios.has('1@DP-2'), false);
});

test('workspace popup: the focused monitor\'s layout, on that monitor', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), c = W('c', ws, 1);
  global.display.focus_window = c;
  const shown = [];
  const { self } = groupSelf(ws, [a, c], { _showPopup: (...args) => shown.push(args) });
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  self.workspaces.showWorkspacePopup(ws);
  assert.equal(shown[0][1], 'Layout: Master-stack');
  assert.equal(shown[0][4], 1);
});

test('workspace popup: the number shown leaves out the hidden parking workspace', () => {
  const [ws0, ws] = stubGlobal();
  const a = W('a', ws, 0);
  const shown = [];
  const { self } = groupSelf(ws, [a], { _showPopup: (...args) => shown.push(args) });
  self._backgroundAppParkingWs = null;
  self.workspaces.showWorkspacePopup(ws);
  self._backgroundAppParkingWs = ws0;
  self.workspaces.showWorkspacePopup(ws);
  assert.deepEqual(shown.map(s => s[0]), ['Workspace 2', 'Workspace 1']);
});

test('grab end keeps the drop\'s monitor (the pointer\'s), whatever the frame overlaps most', () => {
  const [, ws] = stubGlobal({ pointer: [1050, 250] });
  const a = W('a', ws, 0, { x: 0, y: 0, width: 500, height: 500 });
  const b = W('b', ws, 0, { x: 500, y: 0, width: 500, height: 500 });
  const c = W('c', ws, 1);
  const { self } = dragSelf(ws, [a, b, c]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, leaf(c));
  // Dragged by the right end of its titlebar: frame 600..1100, mostly on DP-1.
  self.grab.onGrabOpBegin(a, 1);
  a._frame = { x: 600, y: 0, width: 500, height: 500 };
  self.windows.repositionWindow(a, ws);
  assert.equal(self.monitors.windowConn(a), 'DP-2', 'drop');
  self.monitors.regroupAfterGrab(a);
  assert.equal(self.monitors.windowConn(a), 'DP-2', 'the grab end does not undo the drop');
  assert.deepEqual(self.monitors.getWindowsForGroup(ws, 0), [b]);
  // The reverse: dropped on DP-1 (pointer) with the frame mostly over DP-2.
  global.get_pointer = () => [950, 250, 0];
  self.grab.onGrabOpBegin(b, 1);
  b._frame = { x: 900, y: 0, width: 500, height: 500 };
  b._mon = 1;
  self.windows.repositionWindow(b, ws);
  self.monitors.regroupAfterGrab(b);
  assert.equal(self.monitors.windowConn(b), 'DP-1');
  // No slot under the pointer there: it still joins that monitor.
  self.dragPreview.crossDropPlan = () => null;
  self.windows.dropOnGroup(b, ws, 1, 1400, 250);
  assert.equal(self.monitors.windowConn(b), 'DP-2');
  // Over a monitor that does not tile (workspaces only on the primary): it
  // goes there, untiled.
  self._mutterSettings = { get_boolean: () => true };
  self.monitors.invalidate();
  self.grab.onGrabOpBegin(c, 1);
  global.get_pointer = () => [1400, 250, 0];
  self._windowMonitors.set(c, 'DP-1');
  self.windows.repositionWindow(c, ws);
  self.monitors.regroupAfterGrab(c);
  assert.equal(self.monitors.windowConn(c), 'DP-2');
});

test('drag-scroll carry: the window lands in the group of the monitor it is dropped on', () => {
  const [, ws1, ws2] = stubGlobal({ pointer: [1400, 250] });
  const a = W('a', ws1, 1), b = W('b', ws1, 1), c = W('c', ws2, 0);
  const { self } = dragSelf(ws1, [a, b]);
  self._windowWorkspaces.set(c, ws2);
  self._windowWSIndices.set(c, 2);
  self._windowMonitors.set(c, 'DP-1');
  self._workspaceOrders.set(ws2, [c]);
  self.bsp.bspSetTree(ws1, 1, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws2, 0, leaf(c));
  // workspace-changed (the carry): a leaves ws1's DP-2 tree at once.
  const handlers = {};
  a.connectObject = (name, cb) => { handlers[name] = cb; return 1; };
  self.signals.connectObject = (emitter, name, cb) => { if (emitter === a) handlers[name] = cb; return 1; };
  self.windows.connectObject = (emitter, name, cb) => { if (emitter === a) handlers[name] = cb; return 1; };
  a._plaidSignalsConnected = false;
  self.windows.connectWindowSignals(a);
  self.grab.onGrabOpBegin(a, 1);
  a._ws = ws2;
  handlers['workspace-changed']();
  assert.deepEqual(treeWins(self, ws1, 1), [b]);
  assert.equal(self.monitors.windowConn(a), 'DP-2', 'the monitor stays');
  // Dropped with the pointer on DP-2: ws2's DP-2 group (empty) takes it.
  self.windows.repositionWindow(a, ws2);
  self.monitors.regroupAfterGrab(a);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  assert.deepEqual(self.monitors.getWindowsForGroup(ws2, 1), [a]);
  // Carried back and dropped over DP-1 there: it joins c's group.
  self.grab.onGrabOpBegin(a, 1);
  global.get_pointer = () => [200, 250, 0];
  self.windows.repositionWindow(a, ws2);
  self.monitors.regroupAfterGrab(a);
  assert.equal(self.monitors.windowConn(a), 'DP-1');
  assert.deepEqual(treeWins(self, ws2, 0).sort(byTitle), [a, c]);
});

test('removeWindow: a window closed mid-grab leaves no grab record, and leaves its group', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 1), b = W('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(a), leaf(b)));
  self.grab.onGrabOpBegin(a, 1);
  self.windows.removeWindow(a);
  assert.equal(self._grabbedWindow, null);
  assert.equal(self._windowMonitors.has(a), false);
  assert.equal(self.bsp.bspGetTree(ws, 1).window, b);
});

// Persistence: a settings stub that records writes and serves them back.
function recSettings(values = {}) {
  const v = { 'inside-gap': 0, layout: 'dwindle', ...values };
  return {
    v,
    get_int: (k) => v[k] ?? 0,
    get_double: (k) => v[k] ?? 0.5,
    get_boolean: (k) => v[k] ?? false,
    get_string: (k) => v[k] ?? '',
    get_strv: (k) => v[k] ?? [],
    set_strv: (k, x) => { v[k] = [...x]; },
    set_string: (k, x) => { v[k] = x; },
  };
}

test('persistence: the primary stays in the old keys, other monitors round-trip through the new ones', () => {
  const [, ws1] = stubGlobal();
  const a = W('a', ws1, 0), b = W('b', ws1, 0), c = W('c', ws1, 1), d = W('d', ws1, 1);
  const { self } = groupSelf(ws1, [a, b, c, d]);
  self._settings = recSettings();
  self._workspaceLayouts.set(2, 'master-stack');
  self._workspaceLayouts.set('1@DP-2', 'dwindle');
  self._workspaceLayouts.set('4@HDMI-9', 'floating'); // unplugged monitor: kept
  self._masterRatios.set('2@DP-2', 0.6);
  self._stackRatios.set('2@DP-2', new Map([[0, 1.0], [1, 0.8]]));
  self._persistedDwindleRaw.set('3@HDMI-9', 'h0.2500(l,l)');
  self.bsp.bspSetTree(ws1, 0, split('h', 0.6, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws1, 1, split('v', 0.3, leaf(c), leaf(d)));
  self.persistence.savePersistedLayouts();
  const v = self._settings.v;
  assert.deepEqual(v['workspace-layouts'], ['1:dwindle', '2:master-stack']);
  assert.deepEqual(v['workspace-dwindle-trees'], ['1:h0.6000(l,l)']);
  assert.equal(v['monitor-primary-connector'], 'DP-1');
  assert.deepEqual(v['monitor-workspace-layouts'], ['DP-2:1:dwindle', 'DP-2:2:dwindle', 'HDMI-9:4:floating']);
  assert.deepEqual(v['monitor-workspace-master-ratios'], ['DP-2:2:0.6']);
  assert.deepEqual(v['monitor-workspace-stack-ratios'], ['DP-2:2:0:1,1:0.8']);
  assert.deepEqual(v['monitor-workspace-dwindle-trees'], ['DP-2:1:v0.3000(l,l)', 'HDMI-9:3:h0.2500(l,l)']);
  // Nothing an older build could misread in the old keys.
  for (const k of ['workspace-layouts', 'workspace-master-ratios', 'workspace-stack-ratios', 'workspace-dwindle-trees'])
    assert.ok((v[k] ?? []).every(e => /^\d+:/.test(e) && !e.includes('@') && !/^\d+:\d+:[a-z]/.test(e)), k);
  assert.deepEqual([...self._persistedDwindleRaw].sort(), [[1, 'h0.6000(l,l)'], ['1@DP-2', 'v0.3000(l,l)'], ['3@HDMI-9', 'h0.2500(l,l)']].sort());

  const fresh = makeSelf({}, { _keyedPrimary: 'DP-1' });
  fresh._settings = recSettings(v);
  fresh.persistence.loadPersistedLayoutRules();
  assert.deepEqual([...fresh._persistedLayoutByIndex].sort(),
    [[1, 'dwindle'], [2, 'master-stack'], ['1@DP-2', 'dwindle'], ['2@DP-2', 'dwindle'], ['4@HDMI-9', 'floating']].sort());
  assert.equal(fresh._persistedMasterByIndex.get('2@DP-2'), 0.6);
  assert.deepEqual([...fresh._persistedStackByIndex.get('2@DP-2')], [[0, 1], [1, 0.8]]);
  assert.deepEqual([...fresh._persistedDwindleByIndex.keys()].sort(), [1, '1@DP-2', '3@HDMI-9'].sort());
  assert.equal(fresh._persistedDwindleByIndex.get('1@DP-2').ratio, 0.3);
});

test('persistence: each BSP layout keeps its own shape (":spiral" tail); other tags are carried verbatim', () => {
  const [, ws1] = stubGlobal();
  const a = W('a', ws1, 0), b = W('b', ws1, 0), c = W('c', ws1, 1), d = W('d', ws1, 1);
  const { self } = groupSelf(ws1, [a, b, c, d]);
  self._settings = recSettings();
  self._workspaceLayouts.set(1, 'spiral');
  // Dwindle's shape of ws 1, a layout this build does not know, and an
  // unplugged monitor's Spiral shape.
  self._persistedDwindleRaw.set(1, 'h0.6180(l,l)');
  self._persistedDwindleRaw.set('2:foo', 'h0.5000(l,l)');
  self._persistedDwindleRaw.set('4:bar', 'q7(x)');
  self._persistedDwindleRaw.set('3@HDMI-9:spiral', 'h0.2500(l,l)');
  self.bsp.bspSetTree(ws1, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws1, 1, split('v', 0.3, leaf(c), leaf(d)));
  self.persistence.savePersistedLayouts();
  const v = self._settings.v;
  assert.deepEqual(v['workspace-layouts'], ['1:spiral', '2:dwindle']);
  assert.deepEqual(v['workspace-dwindle-trees'], ['1:h0.6180(l,l)', '1:spiral:h0.5000(l,l)', '2:foo:h0.5000(l,l)', '4:bar:q7(x)']);
  assert.deepEqual(v['monitor-workspace-dwindle-trees'], ['DP-2:1:v0.3000(l,l)', 'HDMI-9:3:spiral:h0.2500(l,l)']);
  assert.deepEqual([...self._persistedDwindleRaw.keys()].map(String).sort(),
    ['1', '1:spiral', '1@DP-2', '2:foo', '3@HDMI-9:spiral', '4:bar']);

  const fresh = makeSelf({}, { _keyedPrimary: 'DP-1' });
  fresh._settings = recSettings(v);
  fresh.persistence.loadPersistedLayoutRules();
  assert.equal(fresh._persistedLayoutByIndex.get(1), 'spiral');
  assert.deepEqual([...fresh._persistedDwindleByIndex.keys()].map(String).sort(), ['1', '1:spiral', '1@DP-2', '3@HDMI-9:spiral']);
  assert.equal(fresh._persistedDwindleByIndex.get(1).ratio, 0.618);
  assert.equal(fresh._persistedDwindleByIndex.get('1:spiral').ratio, 0.5);
  assert.equal(fresh._persistedDwindleRaw.get('2:foo'), 'h0.5000(l,l)', 'kept, not applied');
});

test('persistence: the formats other builds write load ("index:dwindle:shape", the user\'s saved values)', () => {
  stubGlobal();
  const self = makeSelf({}, { _keyedPrimary: 'DP-1' });
  self._settings = recSettings({
    'workspace-dwindle-trees': ['1:spiral:h0.5000(l,v0.2724(l,l))', '2:dwindle:h0.7000(l,l)', '3:h0.6180(l,l)'],
    'monitor-workspace-dwindle-trees': ['DP-6:1:spiral:h0.5000(l,l)'],
    'workspace-layouts': ['1:spiral', '2:spiral', '3:spiral'],
    'monitor-workspace-layouts': ['DP-6:1:spiral'],
    layout: 'spiral',
  });
  self.persistence.loadPersistedLayoutRules();
  const m = self._persistedDwindleByIndex;
  assert.equal(m.get('1:spiral').second.ratio, 0.2724);
  assert.equal(m.get(2).ratio, 0.7);
  assert.equal(m.get(3).ratio, 0.618);
  assert.equal(m.get('1@DP-6:spiral').ratio, 0.5);
  assert.deepEqual([...self._persistedLayoutByIndex.values()], ['spiral', 'spiral', 'spiral', 'spiral']);
});

test('retileDwindle and refreshSavedShape: a tree reads and writes only its own layout\'s shape', () => {
  const [, ws1] = stubGlobal();
  const a = W('a', ws1, 0), b = W('b', ws1, 0);
  const { self } = groupSelf(ws1, [a, b]);
  self._workspaceLayouts.set(1, 'spiral');
  self._persistedDwindleByIndex.set(1, split('h', 0.7, leaf(null), leaf(null)));
  self._animTargets = new Map();
  self.bsp.bspSetTree(ws1, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.layouts.retileDwindle(ws1, [a, b], 0);
  assert.equal(self.bsp.bspGetTree(ws1, 0).ratio, 0.5, 'dwindle\'s shape is not Spiral\'s');
  self._persistedDwindleByIndex.set('1:spiral', split('h', 0.3, leaf(null), leaf(null)));
  self._dwindleLeafSigs.clear();
  self.layouts.retileDwindle(ws1, [a, b], 0);
  assert.equal(self.bsp.bspGetTree(ws1, 0).ratio, 0.3);
  self.bsp.bspGetTree(ws1, 0).ratio = 0.4;
  self.layouts.refreshSavedShape(ws1, self.bsp.bspGetTree(ws1, 0), 0);
  assert.equal(self._persistedDwindleByIndex.get('1:spiral').ratio, 0.4);
  assert.equal(self._persistedDwindleByIndex.get(1).ratio, 0.7);
});

test('saveGroupShapes and the index shift keep the layout tail', () => {
  const [, ws1] = stubGlobal();
  const c = W('c', ws1, 1), d = W('d', ws1, 1);
  const { self } = groupSelf(ws1, [c, d]);
  self._workspaceLayouts.set('1@DP-2', 'spiral');
  self.bsp.bspSetTree(ws1, 1, split('v', 0.5, leaf(c), leaf(d)));
  self.monitors.saveGroupShapes('DP-2');
  assert.equal(self._persistedDwindleRaw.get('1@DP-2:spiral'), 'v0.5000(l,l)');
  assert.equal(self._persistedDwindleRaw.has('1@DP-2'), false);
  self._persistedDwindleRaw.set('1:spiral', 'h0.5000(l,l)');
  self.persistence.shiftWorkspaceIndexKeys(1, 1);
  assert.deepEqual([...self._persistedDwindleRaw.keys()].sort(), ['2:spiral', '2@DP-2:spiral']);
});

test('persistence: older settings load for the primary, and follow the connector they were saved for', () => {
  stubGlobal();
  const older = { 'workspace-layouts': ['1:master-stack'], 'workspace-dwindle-trees': ['1:h0.7000(l,l)'] };
  const self = makeSelf({}, { _keyedPrimary: 'DP-1' });
  self._settings = recSettings(older);
  self.persistence.loadPersistedLayoutRules();
  assert.deepEqual([...self._persistedLayoutByIndex], [[1, 'master-stack']]);
  assert.deepEqual([...self._persistedDwindleByIndex.keys()], [1]);
  // Saved while DP-2 was primary: the old keys belong to DP-2, DP-1's own
  // entries come from the new key.
  const swapped = makeSelf({}, { _keyedPrimary: 'DP-1' });
  swapped._settings = recSettings({ ...older, 'monitor-primary-connector': 'DP-2',
    'monitor-workspace-layouts': ['DP-1:1:floating'] });
  swapped.persistence.loadPersistedLayoutRules();
  assert.deepEqual([...swapped._persistedLayoutByIndex].sort(), [[1, 'floating'], ['1@DP-2', 'master-stack']]);
  assert.deepEqual([...swapped._persistedDwindleByIndex.keys()], ['1@DP-2']);
  // Both name the same group: the single-monitor key wins (an older build
  // may have changed it since).
  const both = makeSelf({}, { _keyedPrimary: 'DP-1' });
  both._settings = recSettings({ ...older, 'monitor-workspace-layouts': ['DP-1:1:floating'] });
  both.persistence.loadPersistedLayoutRules();
  assert.deepEqual([...both._persistedLayoutByIndex], [[1, 'master-stack']]);
});

test('shiftWorkspaceIndexKeys: other monitors\' entries move with their workspace too', () => {
  const wss = stubGlobal({ nws: 5 });
  const self = makeSelf();
  self._workspaceLayouts = new Map([['3@DP-2', 'master-stack'], [3, 'floating'], ['2@DP-2', 'floating']]);
  self._stackRatios = new Map([['3@DP-2', new Map()]]);
  self._persistedLayoutByIndex = new Map([['5@DP-2', 'master-stack'], ['1@DP-2', 'dwindle']]);
  self._persistedDwindleByIndex = new Map([['3@DP-2', 's'], [3, 'd']]);
  self._persistedDwindleRaw = new Map([['3@DP-2', 'h0.5000(l,l)']]);
  self._pinnedAdjustCounts = new Map([['4@DP-2', { count: 1 }]]);
  self.persistence.scheduleSaveLayouts = () => {};
  wss.splice(2, 1);
  self.persistence.shiftWorkspaceIndexKeys(2, -1);
  assert.deepEqual([...self._workspaceLayouts].sort(), [[2, 'floating'], ['2@DP-2', 'master-stack']]);
  assert.deepEqual([...self._stackRatios.keys()], ['2@DP-2']);
  assert.deepEqual([...self._persistedLayoutByIndex].sort(), [['1@DP-2', 'dwindle'], ['4@DP-2', 'master-stack']]);
  assert.deepEqual([...self._persistedDwindleByIndex.keys()].sort(), [2, '2@DP-2'].sort());
  assert.deepEqual([...self._persistedDwindleRaw.keys()], ['2@DP-2']);
  assert.deepEqual([...self._pinnedAdjustCounts.keys()], ['3@DP-2']);
  self.persistence.shiftWorkspaceIndexKeys(1, +1);
  assert.deepEqual([...self._persistedLayoutByIndex].sort(), [['2@DP-2', 'dwindle'], ['5@DP-2', 'master-stack']]);
});

test('syncKeyedPrimary: a new primary takes over the single-monitor keys', () => {
  const [, ws] = stubGlobal({ primary: 1 });
  const a = W('a', ws, 0), c = W('c', ws, 1);
  const { self } = groupSelf(ws, [a, c]);
  self._keyedPrimary = 'DP-1';
  self._workspaceLayouts = new Map([[1, 'floating'], ['1@DP-2', 'master-stack']]);
  self._persistedDwindleRaw = new Map([[1, 'x'], ['1@DP-2', 'y']]);
  const ta = leaf(a), tc = leaf(c);
  self._bspTrees.set(ws, ta);
  self._bspTrees.set(self.monitors.groupObjFor(ws, 'DP-2'), tc);
  assert.equal(self.monitors.syncKeyedPrimary(), true);
  assert.deepEqual([...self._workspaceLayouts].sort(), [[1, 'master-stack'], ['1@DP-1', 'floating']]);
  assert.deepEqual([...self._persistedDwindleRaw].sort(), [[1, 'y'], ['1@DP-1', 'x']]);
  assert.equal(self.bsp.bspGetTree(ws, 1), tc, 'DP-2 (now primary) owns the workspace key');
  assert.equal(self._bspTrees.get(ws), tc);
  assert.equal(self.bsp.bspGetTree(ws, 0), ta);
  assert.equal(self.monitors.syncKeyedPrimary(), false);
});

test('forgetWorkspaceGroups: a removed workspace takes every monitor\'s tree with it', () => {
  const [, ws] = stubGlobal();
  const self = makeSelf();
  self.bsp.bspSetTree(ws, 0, leaf({}));
  self.bsp.bspSetTree(ws, 1, leaf({}));
  self._dwindleLeafSigs.set(self.monitors.groupObj(ws, 1), 'sig');
  self.monitors.forgetWorkspaceGroups(ws);
  assert.equal(self._bspTrees.size, 0);
  assert.equal(self._dwindleLeafSigs.size, 0);
  assert.equal(self._groupObjs.has(ws), false);
});

test('regroupWindows: a window in transit (no monitor yet) stays; moveWindowToGroup ignores windows it does not manage', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0);
  const { self, retiles } = groupSelf(ws, [a]);
  self._windowMonitors.set(a, 'DP-2');
  a._mon = -1;
  self.monitors.regroupWindows('hotplug');
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  const x = W('x', ws, 0);
  assert.equal(self.monitors.moveWindowToGroup(x, 'DP-2', 'drop'), false);
  assert.equal(self._windowMonitors.has(x), false);
  assert.deepEqual(retiles, []);
});

test('onWorkspaceRemoved: every monitor\'s tree of the removed workspace goes', () => {
  const wss = stubGlobal({ nws: 3 });
  const ws2 = wss[2];
  const self = makeSelf({}, { _retileWorkspace() {}, _scheduleBackgroundAppParkingFix() {}, _scheduleSaveLayouts() {} });
  self._workspaceOrders.set(ws2, []);
  self.bsp.bspSetTree(ws2, 0, leaf({}));
  self.bsp.bspSetTree(ws2, 1, leaf({}));
  self._dwindleLeafSigs.set(self.monitors.groupObj(ws2, 1), 'sig');
  wss.splice(2, 1);
  self.signals.onWorkspaceRemoved(2);
  assert.equal(self._bspTrees.size, 0);
  assert.equal(self._dwindleLeafSigs.size, 0);
});

test('syncKeyedPrimary: the laid-out marker moves with each group (no split reset on a primary change)', () => {
  const [, ws] = stubGlobal({ primary: 1 });
  const a = W('a', ws, 0), c = W('c', ws, 1), d = W('d', ws, 1);
  const { self } = groupSelf(ws, [a, c, d]);
  self._keyedPrimary = 'DP-1';
  self._workspaceLayouts = new Map([[1, 'spiral'], ['1@DP-2', 'dwindle']]);
  const g2 = self.monitors.groupObjFor(ws, 'DP-2');
  self._bspTrees.set(g2, split('h', 0.7, leaf(c), leaf(d)));
  self._bspLaidOutAs.set(ws, 'spiral');
  self._bspLaidOutAs.set(g2, 'dwindle');
  assert.equal(self.monitors.syncKeyedPrimary(), true);
  // DP-2 is primary now: the workspace key is its group's.
  assert.equal(self._bspLaidOutAs.get(ws), 'dwindle');
  assert.equal(self._bspLaidOutAs.get(self.monitors.groupObjFor(ws, 'DP-1')), 'spiral');
  self._animTargets = new Map();
  self.layouts.retileDwindle(ws, [c, d], 1);
  assert.equal(self.bsp.bspGetTree(ws, 1).ratio, 0.7, 'dwindle\'s split kept');
});

test('the laid-out marker: kept when the stand-in is named, forgotten with the workspace', () => {
  const [, ws] = stubGlobal({ conns: ['', 'DP-2'] });
  const a = W('a', ws, 0);
  const { self } = groupSelf(ws, [a], { _scheduleRegroup: () => {} });
  self._windowMonitors.set(a, '#0');
  self._bspLaidOutAs.set(self.monitors.groupObjFor(ws, 'DP-1'), 'spiral');
  globalThis.global.backend = stubGlobalBackend(['DP-1', 'DP-2']);
  self.monitors.invalidate();
  self.monitors.syncKeyedPrimary();
  assert.equal(self._bspLaidOutAs.get(ws), 'spiral');
  self._bspLaidOutAs.set(self.monitors.groupObjFor(ws, 'DP-2'), 'dwindle');
  self.monitors.forgetWorkspaceGroups(ws);
  assert.equal(self._bspLaidOutAs.size, 0);
});

test('syncKeyedPrimary: naming the stand-in brings back what was saved for the name', () => {
  const [, ws] = stubGlobal({ conns: ['', 'DP-2'] });
  const a = W('a', ws, 0);
  const { self } = groupSelf(ws, [a], { _scheduleRegroup: () => {} });
  assert.equal(self.monitors.keyedPrimaryConn(), '#0');
  self._windowMonitors.set(a, '#0');
  self._persistedLayoutByIndex = new Map([['1@DP-1', 'master-stack'], ['2@DP-1', 'floating']]);
  self._workspaceLayouts = new Map([[2, 'dwindle'], ['2@DP-1', 'floating']]);
  const saved = leaf(a);
  self._bspTrees.set(self.monitors.groupObjFor(ws, 'DP-1'), saved);
  globalThis.global.backend = stubGlobalBackend(['DP-1', 'DP-2']);
  self.monitors.invalidate();
  self._bspTrees.set(ws, null);
  self.monitors.syncKeyedPrimary();
  assert.deepEqual([...self._persistedLayoutByIndex].sort(), [[1, 'master-stack'], [2, 'floating']]);
  assert.deepEqual([...self._workspaceLayouts], [[2, 'dwindle']], 'the session\'s own wins');
  assert.equal(self.bsp.bspGetTree(ws, 0), saved);
});

test('save: a window whose monitor is gone leaves nothing under "#-1"', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0);
  const { self } = groupSelf(ws, [a]);
  self._settings = recSettings();
  self.layouts.getMasterRatio(ws, -1);
  self._workspaceLayouts.set('1@#-1', 'floating');
  self.persistence.savePersistedLayouts();
  assert.ok(!JSON.stringify(self._settings.v).includes('#-1'));
  assert.equal(Monitors.splitMonitorEntry('#-1:1:floating'), null);
});

test('regroupWindows: our own animation passing over a monitor is not regrouped', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  self.placement.tickConfigure(a, 1100, 0, 300, 500, { targetX: 10, targetY: 0, targetW: 300, targetH: 500 });
  a._mon = 1;
  self.monitors.regroupWindows('hotplug');
  assert.equal(self.monitors.windowConn(a), 'DP-1');
});

// The floating layout on the secondary: c and d sit there where mutter put
// them, a group that places nothing.
function untiledSelf(extra = {}) {
  const [, ws] = stubGlobal({ pointer: [1450, 300] });
  const a = W('a', ws, 0), c = W('c', ws, 1, { x: 1200, y: 100, width: 300, height: 200 });
  const d = W('d', ws, 1, { x: 1300, y: 250, width: 300, height: 200 });
  const r = dragSelf(ws, [a, c, d], extra);
  r.self._workspaceLayouts.set('1@DP-2', 'floating');
  const frames = () => [c, d].map(w => w.get_frame_rect());
  return { ...r, ws, a, c, d, frames, before: frames() };
}

test('a floating group on another monitor: a drag within it, the drop, the preview and a resize leave its windows alone', () => {
  const u = untiledSelf();
  assert.equal(u.self.monitors.groupPlaces(u.ws, 1), false);
  u.self.dragPreview.updateMoveDragPreview(u.d);
  assert.equal(u.shown.at(-1), null, 'no drop zone drawn there');
  u.self.windows.repositionWindow(u.d, u.ws);
  assert.deepEqual(u.frames(), u.before, 'the drop lays nothing out');
  assert.deepEqual(u.self._workspaceOrders.get(u.ws), [u.a, u.c, u.d]);
  u.self.grab.moveTiledExcept(u.c);
  assert.deepEqual(u.frames(), u.before, 'a resize tick lays nothing out');
  // The live-resize loop writes no ratio for that group.
  const clock = frameClock();
  try {
    u.self._grabOp = 1 | (2 << 12);
    u.self._grabWidthSign = 1;
    u.self._grabStartX = 1300;
    u.self.borders.updateBordersDuringGrab = () => {};
    // The loop ticks only while the window has an actor.
    let ticks = 0;
    u.c.get_compositor_private = () => ({});
    const orig = u.self.grab.resizeTick.bind(u.self.grab);
    u.self.grab.resizeTick = (w) => { ticks++; return orig(w); };
    u.self.grab.startGrabLoop(u.c, 'resize');
    clock.frame();
    assert.equal(ticks, 1);
  } finally {
    clock.restore();
  }
  assert.equal(u.self._masterRatios.size, 0);
  assert.deepEqual(u.frames(), u.before);
});

test('mouse-resizing the master on the second monitor changes that monitor\'s ratio only', () => {
  const [, ws] = stubGlobal({ pointer: [1480, 250] });
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const c = W('c', ws, 1, { x: 1000, y: 0, width: 400, height: 500 }), d = W('d', ws, 1, { x: 1400, y: 0, width: 400, height: 500 });
  const { self } = groupSelf(ws, [a, b, c, d]);
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  self._workspaceLayouts.set(1, 'master-stack');
  self.borders.updateBordersDuringGrab = () => {};
  const clock = frameClock();
  try {
    self._grabOp = 1 | (2 << 12);
    self._grabWidthSign = 1;
    self._grabStartX = 1400;
    self._grabInitialMasterRatio = 0.5;
    c.get_compositor_private = () => ({});
    self.grab.startGrabLoop(c, 'resize');
    clock.frame();
  } finally {
    clock.restore();
  }
  assert.equal(self._masterRatios.get('1@DP-2'), 0.6);
  assert.equal(self._masterRatios.has(1), false);
});

test('pinned adjust, slot re-assert and a late float on the second monitor use its own group', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const c = W('c', ws, 1, { x: 1000, y: 0, width: 600, height: 500 }), d = W('d', ws, 1, { x: 1600, y: 0, width: 200, height: 500 });
  const { self, retiles } = groupSelf(ws, [a, b, c, d]);
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  // c refuses to be narrower than 600: the master ratio of DP-2 bends.
  self.placement.adjustPinnedTree(c, ws);
  assert.ok(self._masterRatios.get('1@DP-2') > 0.7);
  assert.equal(self._masterRatios.has(1), false);
  assert.deepEqual([...self._pinnedAdjustCounts.keys()], ['1@DP-2']);
  // Its master-stack slot (the primary is dwindle, with no tree for c).
  self._masterRatios.set('1@DP-2', 0.5);
  self.grab.maybeReassertSlot(c);
  assert.deepEqual(retiles, [ws]);
  // d turns floating late (identity): it leaves DP-2's tree, not the primary's.
  self._workspaceLayouts.delete('1@DP-2');
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(c), leaf(d)));
  self._toggleFloatWindows.add(d);
  self.windows.onWindowIdentityChanged(d);
  assert.deepEqual(treeWins(self, ws, 1), [c]);
  assert.deepEqual(treeWins(self, ws, 0), [a, b]);
});

test('drop with the pointer between monitors: no monitor, the window keeps its group', () => {
  const [, ws] = stubGlobal({ pointer: [5000, 250] });
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = dragSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.windows.repositionWindow(a, ws);
  assert.equal(self.monitors.windowConn(a), 'DP-1');
  assert.ok(![...self._windowMonitors.values()].includes('#-1'));
});

test('addWindow on a secondary, workspaces on the primary only: its fixed group\'s tree takes it', () => {
  const [, ws] = stubGlobal();
  const c = W('c', ws, 1);
  const { self } = groupSelf(ws, [], { _mutterSettings: { get_boolean: () => true } });
  c.connectObject = () => 1;
  self.windows.addWindow(c, true);
  assert.equal(self.monitors.windowConn(c), 'DP-2');
  assert.equal(self.bsp.bspGetTree(ws, 1)?.window, c);
  assert.equal(self._bspTrees.get(self.monitors.groupObj(ws, 1)), self.bsp.bspGetTree(ws, 1));
  assert.equal(self._bspTrees.has(ws), false, 'not the workspace group');
});

test('checkWorkspaceLandings: a window off its slot on the second monitor re-tiles', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), c = W('c', ws, 1, { x: 1100, y: 50, width: 300, height: 300 }), d = W('d', ws, 1);
  const { self, retiles } = groupSelf(ws, [a, c, d]);
  self._workspaceLayouts.set('1@DP-2', 'master-stack');
  self.placement.checkWorkspaceLandings(ws);
  assert.deepEqual(retiles, [ws]);
});

test('monitors-changed: a new primary takes the single-monitor keys and an unplugged monitor\'s windows join theirs', () => {
  const [, ws] = stubGlobal({ primary: 1 });
  const a = W('a', ws, 0), c = W('c', ws, 1), h = W('h', ws, 1);
  const { self } = groupSelf(ws, [a, c, h]);
  self._keyedPrimary = 'DP-1';
  self._windowMonitors.set(h, 'HDMI-9');
  self._workspaceLayouts = new Map([[1, 'floating']]);
  const handlers = {};
  self.signals.connectObject = (_e, name, cb) => { handlers[name] = cb; };
  self.monitors.connectSignals = () => {};
  self.grab.connectGrabSignals = () => {};
  self.signals.hookInsertWorkspace = () => {};
  self.dragPreview.updateDropOverlaySize = () => {};
  self.bgApp.refillBackgroundApp = () => {};
  let retiled = 0;
  self.layouts.retileAll = () => retiled++;
  const OrigSettings = Gio.Settings;
  Gio.Settings = class {};
  try {
    self.signals.connectSignals();
  } finally {
    Gio.Settings = OrigSettings;
  }
  handlers['monitors-changed']();
  assert.equal(self._monitorsSettling, true, 'the handler only arms the settled pass');
  assert.deepEqual([...self._workspaceLayouts], [[1, 'floating']]);
  assert.equal(retiled, 0);
  self.monitors.settledPass();
  assert.deepEqual([...self._workspaceLayouts], [['1@DP-1', 'floating']]);
  let parsed = 0;
  self.persistence.parsePersistedDwindleShapes = () => { parsed++; return new Map(); };
  handlers['changed::monitor-workspace-dwindle-trees']();
  assert.equal(parsed, 1);
  assert.equal(self.monitors.windowConn(h), 'DP-2');
  assert.equal(retiled, 1);
});

// GLib functions the settle tests replace, put back after every test.
const GLIB_REAL = { get_monotonic_time: GLib.get_monotonic_time };
afterEach(() => Object.assign(GLib, GLIB_REAL));

// A self whose timers are recorded, not run: [delay, callback] per addTimeout.
function settleSelf() {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), c = W('c', ws, 1);
  const r = groupSelf(ws, [a, c]);
  const timers = [];
  const removed = [];
  let next = 0;
  r.self.signals.addTimeout = (ms, cb) => { timers.push({ id: ++next, ms, cb }); return next; };
  r.self.signals.removeSource = (id) => { removed.push(id); };
  let now = 0;
  GLib.get_monotonic_time = () => now * 1000;
  const calls = [];
  r.self.monitors.regroupWindows = (why) => calls.push(`regroup:${why}`);
  r.self.monitors.syncKeyedPrimary = () => calls.push('rekey');
  r.self.layouts.retileAll = () => calls.push('retileAll');
  r.self.borders.updateBorders = () => calls.push('borders');
  const fire = (id) => timers.find(t => t.id === id).cb();
  return { ...r, ws, a, c, timers, removed, calls, fire, at: (ms) => { now = ms; } };
}

test('settle: a burst of monitor changes gives one pass, 300 ms after its last event', () => {
  const s = settleSelf();
  s.self.monitors.armSettle();
  s.at(100);
  s.self.monitors.armSettle();
  s.at(250);
  s.self.monitors.armSettle();
  assert.deepEqual(s.timers.map(t => t.ms), [300, 300, 300]);
  assert.deepEqual(s.removed, [1, 2], 'each event re-arms: the earlier timers are removed');
  assert.equal(s.self._monitorsSettling, true);
  assert.deepEqual(s.calls, []);
  s.fire(3);
  assert.equal(s.self._monitorsSettling, false);
  assert.deepEqual(s.calls, ['rekey', 'regroup:hotplug', 'retileAll']);
  assert.equal(s.self._monitorSettleId, 0);
});

test('settle: a stream of events is cut off 2 s after its first', () => {
  const s = settleSelf();
  s.self.monitors.armSettle();
  s.at(1900);
  s.self.monitors.armSettle();
  assert.equal(s.timers.at(-1).ms, 100, 'only what is left of the cap');
  s.at(2100);
  s.self.monitors.armSettle();
  assert.equal(s.timers.at(-1).ms, 0);
});

test('settle: retiles and monitor moves wait while a burst settles', () => {
  const s = settleSelf();
  s.self._settings.get_boolean = (k) => k === 'enabled';
  let laid = 0;
  s.self.windows.getWindowsForWorkspace = () => { laid++; return []; };
  s.self.monitors.armSettle();
  s.self.layouts.doRetileWorkspace(s.ws);
  assert.equal(laid, 0, 'the retile is deferred');
  s.c._mon = 0;
  s.self.monitors.onWindowEnteredMonitor(s.c, 0);
  assert.equal(s.self.monitors.windowConn(s.c), 'DP-2', 'no regroup mid-burst');
  let idled = null;
  s.self.signals.addIdle = (cb) => { idled = cb; return 1; };
  s.self.monitors.scheduleRegroup();
  idled();
  assert.deepEqual(s.calls, [], 'the regroup idle stands down too');
});

test('settle: a partial connector map waits, at most 10 times, then the pass runs', () => {
  const s = settleSelf();
  const real = s.self.monitors.connectors.bind(s.self.monitors);
  s.self.monitors.connectors = () => { const c = real(); s.self._monitorConnPartial = true; return c; };
  s.self.monitors.armSettle();
  for (let i = 0; i < 10; i++) {
    s.timers.at(-1).cb();
    assert.deepEqual(s.calls, [], `retry ${i + 1} waits`);
    assert.equal(s.self._monitorsSettling, true);
  }
  s.timers.at(-1).cb();
  assert.deepEqual(s.calls, ['rekey', 'regroup:hotplug', 'retileAll']);
  assert.equal(s.self._monitorSettleRetries, 0);
});

test('settle: a pass that throws leaves retiles running, and destroy disarms', () => {
  const s = settleSelf();
  s.self.monitors.regroupWindows = () => { throw new Error('boom'); };
  s.self.monitors.armSettle();
  assert.throws(() => s.fire(1), /boom/);
  assert.equal(s.self._monitorsSettling, false, 'never stuck settling');
  s.self.monitors.armSettle();
  s.self.monitors.destroy();
  assert.deepEqual(s.removed, [2]);
  assert.equal(s.self._monitorsSettling, false);
  assert.equal(s.self._monitorSettleId, 0);
});

test('window-entered-monitor is connected with mutter\'s argument order (display, monitor, window)', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  const handlers = {};
  global.display.connectObject = (name, cb) => { handlers[name] = cb; };
  global.backend.get_monitor_manager = () => ({ connectObject() {}, get_logical_monitors: () =>
    ['DP-1', 'DP-2'].map((cn, i) => ({ get_number: () => i, get_monitors: () => [{ get_connector: () => cn }] })) });
  self.monitors.connectSignals();
  a._mon = 1;
  handlers['window-entered-monitor'](global.display, 1, a);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
});

test('scheduleRegroup: one idle for a burst; it regroups, and not after shutdown', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  const idles = [];
  const orig = GLib.idle_add;
  GLib.idle_add = (_p, fn) => { idles.push(fn); return idles.length; };
  try {
    a._mon = 1;
    self.monitors.scheduleRegroup();
    self.monitors.scheduleRegroup();
    assert.equal(idles.length, 1);
    idles[0]();
    assert.equal(self.monitors.windowConn(a), 'DP-2');
    assert.equal(self._regroupId, 0);
    b._mon = 1;
    self.monitors.scheduleRegroup();
    self._shuttingDown = true;
    idles[1]();
    assert.equal(self.monitors.windowConn(b), 'DP-1');
  } finally {
    GLib.idle_add = orig;
  }
});

test('hotplug: with no workspace to spare, three windows off a removed monitor keep its whole arrangement, and append where they land', () => {
  const [, ws, ws2] = stubGlobal({ pointer: [200, 250] });
  const a = W('a', ws, 0), e = W('e', ws, 0), b = W('b', ws, 0), c = W('c', ws, 0), d = W('d', ws, 0);
  W('busy', ws2, 0);
  global.workspace_manager.append_new_workspace = () => null;
  const { self } = groupSelf(ws, [a, e, b, c, d]);
  wireWs(self, [a, e, b, c, d]);
  for (const w of [b, c, d]) self._windowMonitors.set(w, 'HDMI-9');
  self._bspTrees.set(self.monitors.groupObjFor(ws, 'HDMI-9'), split('h', 0.7, leaf(b), split('v', 0.4, leaf(c), leaf(d))));
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(e)));
  self.monitors.regroupWindows('hotplug');
  assert.deepEqual([b, c, d].map(w => w.get_workspace()), [ws, ws, ws], 'nowhere to go: they stay');
  assert.equal(self._evacuated.size, 0);
  assert.equal(self._persistedDwindleRaw.get('1@HDMI-9'), 'h0.7000(l,v0.4000(l,l))');
  // Appended dwindle style: a, under the pointer, is not split.
  const t = self.bsp.bspGetTree(ws, 0);
  assert.equal(t.first.type, 'leaf');
  assert.equal(t.first.window, a);
  assert.equal(self.bsp.bspCollectWindows(t).length, 5);
});

test('grab end: a drop moves the window once (the drop first, then the grab-end rule)', () => {
  const [, ws] = stubGlobal({ pointer: [950, 250] });
  const a = W('a', ws, 0), b = W('b', ws, 0, { x: 900, y: 0, width: 500, height: 500 }), c = W('c', ws, 1);
  const { self } = dragSelf(ws, [a, b, c]);
  self.masks.kickMaskNow = () => {};
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  b._mon = 1; // frame mostly on DP-2, the pointer on DP-1
  const moves = [];
  const orig = self.monitors.moveWindowToGroup.bind(self.monitors);
  self.monitors.moveWindowToGroup = (w, conn, cause) => { moves.push(cause); return orig(w, conn, cause); };
  self.grab.onGrabOpBegin(b, 1);
  self._grabOp = 1;
  self.grab.onGrabOpEnd(b, 1);
  assert.equal(self.monitors.windowConn(b), 'DP-1');
  assert.deepEqual(moves, []);
});

test('save: a primary without a connector yet names no monitor, and no "#" key is kept', () => {
  const [, ws] = stubGlobal({ conns: ['', ''] });
  const a = W('a', ws, 0), c = W('c', ws, 1);
  const { self } = groupSelf(ws, [a, c]);
  self._windowMonitors.set(a, '#0');
  self._windowMonitors.set(c, '#1');
  self._settings = recSettings({ 'monitor-primary-connector': 'DP-1' });
  self._workspaceLayouts.set('1@#1', 'master-stack');
  self.persistence.savePersistedLayouts();
  const v = self._settings.v;
  assert.equal(v['monitor-primary-connector'], 'DP-1', 'the last real name stays');
  assert.ok(!JSON.stringify(v).includes('#'));
  assert.equal(Monitors.splitMonitorEntry('#1:1:dwindle'), null);
});

test('removeWindow and disable forget the tick record; the hotplug regroup stands down at shutdown', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 1);
  const { self } = groupSelf(ws, [a, b]);
  const run = { targetX: 0, targetY: 0, targetW: 10, targetH: 10 };
  self.placement.tickConfigure(a, 0, 0, 10, 10, run);
  self.placement.tickConfigure(b, 1000, 0, 10, 10, run);
  const released = [];
  const release = self.transforms.release.bind(self.transforms);
  self.transforms.release = (w) => { released.push(w); release(w); };
  self.windows.removeWindow(a);
  assert.equal(a._plaidTickSent, null);
  assert.deepEqual(released, [a], 'a transform run on it ends');
  self.windows.destroy();
  assert.equal(b._plaidTickSent, null);
  self._windowMonitors.set(b, 'DP-1');
  self._shuttingDown = true;
  self.monitors.regroupWindows('hotplug');
  assert.equal(self.monitors.windowConn(b), 'DP-1');
});

test('entered-monitor reads the monitors fresh: indices may already be the new configuration\'s', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  assert.equal(self.monitors.monConn(1), 'DP-2');
  globalThis.global.backend = stubGlobalBackend(['DP-1', 'HDMI-1']);
  a._mon = 1;
  self.monitors.onWindowEnteredMonitor(a, 1);
  assert.equal(self.monitors.windowConn(a), 'HDMI-1');
});

test('connectSignals: the monitor setting and mutter\'s own change drop the cached views', () => {
  stubGlobal();
  const self = makeSelf();
  const handlers = {};
  const mm = { connectObject: (name, cb) => { handlers[name] = cb; } };
  global.backend.get_monitor_manager = () => mm;
  global.display.connectObject = () => {};
  self._mutterSettings = { get_boolean: () => false, connectObject: (name, cb) => { handlers[name] = cb; } };
  self.layouts.retileAll = () => {};
  self.monitors.connectSignals();
  for (const name of ['monitors-changing', 'monitors-changed-internal', 'changed::workspaces-only-on-primary']) {
    self._monitorsSettling = false;
    self._monitorConnCache = ['X'];
    self._tiledMonitorsCache = [9];
    handlers[name]();
    assert.equal(self._monitorConnCache, null, name);
    assert.equal(self._tiledMonitorsCache, null, name);
    assert.equal(self._monitorsSettling, name.startsWith('monitors-'), `${name}: arms the settled pass or not`);
  }
});

test('a window mutter moves before its own monitors-changed handlers is left to the settled pass', () => {
  const [, ws] = stubGlobal();
  const b = W('b', ws, 0);
  const { self } = groupSelf(ws, [b]);
  const mm = global.backend.get_monitor_manager(), handlers = {};
  mm.connectObject = (name, cb) => { handlers[name] = cb; };
  global.backend.get_monitor_manager = () => mm;
  global.display.connectObject = () => {};
  self.monitors.connectSignals();
  handlers['monitors-changing']();
  b._mon = 1;
  self.monitors.onWindowEnteredMonitor(b, 1);
  assert.equal(self.monitors.windowConn(b), 'DP-1');
  self._monitorsSettling = false;
  self.monitors.onWindowEnteredMonitor(b, 1);
  assert.equal(self.monitors.windowConn(b), 'DP-2', 'any other time it is a move');
});

test('saveGroupShapes: a removed monitor\'s single window is no arrangement to keep', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  self._windowMonitors.set(b, 'HDMI-9');
  self._bspTrees.set(self.monitors.groupObjFor(ws, 'HDMI-9'), leaf(b));
  self.monitors.regroupWindows('hotplug');
  assert.equal(self._persistedDwindleRaw.has('1@HDMI-9'), false);
});

test('activeMonitor: a focused window on another workspace does not decide', () => {
  const [, ws, ws2] = stubGlobal();
  const a = W('a', ws, 0), c = W('c', ws2, 1);
  const { self } = groupSelf(ws, [a]);
  self._windowMonitors.set(c, 'DP-2');
  global.display.focus_window = c;
  assert.equal(self.monitors.activeMonitor(ws), 0);
});

test('maybeReassertSlot: a frame over no monitor at all is still pulled back', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self, retiles } = groupSelf(ws, [a, b]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspTagGeometry(self.bsp.bspGetTree(ws, 0), 0, 0, 1000, 500, 0);
  a._frame = { x: 5000, y: 0, width: 300, height: 500 };
  self.grab.maybeReassertSlot(a);
  assert.deepEqual(retiles, [ws]);
});

test('keys while the window\'s group monitor is gone: swap and resize do nothing', () => {
  const { self, b } = edgeSelf();
  self._windowMonitors.set(b, 'HDMI-9');
  const moved = [];
  self.actions.moveFloating = () => moved.push('move');
  self.actions.resizeFloating = () => moved.push('resize');
  self.actions.swapWindow('left');
  self.actions.resizeWindow('grow', 'width');
  assert.deepEqual(moved, []);
});

test('grab begin and end during shutdown record and regroup nothing', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  self.grab.onGrabOpBegin(a, 1);
  self._shuttingDown = true;
  a._mon = 1;
  self.monitors.regroupAfterGrab(a);
  assert.equal(self.monitors.windowConn(a), 'DP-1');
  self._grabbedWindow = null;
  self.grab.onGrabOpBegin(b, 1);
  assert.equal(self._grabbedWindow, null);
});

test('removeWindow: a window whose monitor is gone leaves that group\'s tree whatever the default layout', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 0);
  const { self } = groupSelf(ws, [a, b]);
  self._settings = recSettings({ layout: 'master-stack' });
  self._windowMonitors.set(a, 'HDMI-9');
  self._windowMonitors.set(b, 'HDMI-9');
  const key = self.monitors.groupObjFor(ws, 'HDMI-9');
  self._bspTrees.set(key, split('h', 0.5, leaf(a), leaf(b)));
  self.windows.removeWindow(a);
  assert.equal(self._bspTrees.get(key).window, b);
});

test('moveWindowToGroup and swapAcrossGroups: a window with no workspace, or not in the order, corrupt nothing', () => {
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0), b = W('b', ws, 1), x = W('x', null, 0);
  const { self } = groupSelf(ws, [a, b]);
  self._windowMonitors.set(x, 'DP-1');
  assert.equal(self.monitors.moveWindowToGroup(x, 'DP-2', 'monitor'), true);
  assert.equal(self._workspaceOrders.has(null), false);
  self._workspaceOrders.set(ws, [a]);
  self.monitors.swapAcrossGroups(ws, a, b);
  assert.deepEqual(self._workspaceOrders.get(ws), [a]);
});

test('grab end with no drop (mouse-resize off): the window joins the other monitor at the pointer', () => {
  const [, ws] = stubGlobal({ pointer: [1200, 250] });
  const a = W('a', ws, 0), b = W('b', ws, 0), c = W('c', ws, 1), d = W('d', ws, 1);
  const { self } = groupSelf(ws, [a, b, c, d]);
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(c), leaf(d)));
  self.grab.onGrabOpBegin(b, 1);
  b._mon = 1;
  self.grab.onGrabOpEnd(b, 1);
  const t = self.bsp.bspGetTree(ws, 1);
  assert.deepEqual(self.bsp.bspCollectWindows(t.first), [c, b], 'c, under the pointer, splits');
  assert.equal(t.second.window, d);
});

// One retile tick of every group of ws (the run is over at once).
function retileOnce(self, ws) {
  let tick = null;
  const orig = GLib.timeout_add;
  GLib.timeout_add = (_p, _ms, fn) => { tick = fn; return 1; };
  try {
    self._getAnimationTime = () => 0.1;
    self._verifyAnimationLanding = () => {};
    self.layouts.doRetileWorkspace(ws);
    self._animStartTime = 0;
    if (tick) tick();
  } finally {
    GLib.timeout_add = orig;
  }
}

test('retile: a floating group, on any monitor, is not laid out', () => {
  const u = untiledSelf();
  for (const w of [u.a, u.c, u.d]) w.get_compositor_private = () => ({});
  retileOnce(u.self, u.ws);
  assert.deepEqual(u.frames(), u.before, 'DP-2 floats: left alone');
  assert.deepEqual(u.a.get_frame_rect(), { x: 0, y: 0, width: 1000, height: 500 }, 'the primary is laid out');
  const [, ws] = stubGlobal();
  const a = W('a', ws, 0, { x: 10, y: 10, width: 200, height: 200 }), b = W('b', ws, 0, { x: 300, y: 50, width: 200, height: 200 });
  for (const w of [a, b]) w.get_compositor_private = () => ({});
  const { self } = groupSelf(ws, [a, b]);
  self._workspaceLayouts.set(1, 'floating');
  retileOnce(self, ws);
  assert.deepEqual([a, b].map(w => w.get_frame_rect()), [{ x: 10, y: 10, width: 200, height: 200 }, { x: 300, y: 50, width: 200, height: 200 }]);
});

test('retile: a new window in a floating group on another monitor fades in where mutter put it', () => {
  const u = untiledSelf();
  for (const w of [u.a, u.c, u.d]) w.get_compositor_private = () => ({ remove_all_transitions() {}, set_opacity() {} });
  u.self._newWindowSet.add(u.d);
  const runs = [];
  u.self.placement.deferNewWindowPlacement = (st) => runs.push([st.win, st.targetX, st.targetY]);
  retileOnce(u.self, u.ws);
  assert.deepEqual(runs, [[u.d, 1300, 250]]);
});

test('workspaces on the primary only: cycling a secondary\'s layout changes its fixed group', () => {
  const u = untiledSelf({ _mutterSettings: { get_boolean: () => true } });
  global.display.focus_window = u.c;
  global.workspace_manager.get_active_workspace = () => u.ws;
  const popups = [];
  u.self.workspaces.showPopup = (title, _sub, _ms, _cb, mon) => popups.push([title, mon]);
  u.self.persistence.scheduleSaveLayouts = () => {};
  u.self.actions.cycleLayout();
  assert.equal(popups.length, 1);
  assert.notEqual(popups[0][0], 'Display not tiled');
  assert.ok(u.self._workspaceLayouts.has('m@DP-2'), 'the fixed group keeps the layout');
  assert.equal(u.self._workspaceLayouts.get('1@DP-2'), 'floating', 'the per-workspace rule is untouched');
});

test('mouse resize over a stale dwindle tree in a floating group moves no split', () => {
  const u = untiledSelf();
  const stale = split('h', 0.5, leaf(u.c), leaf(u.d));
  u.self.bsp.bspSetTree(u.ws, 1, stale);
  u.c.get_buffer_rect = () => u.c.get_frame_rect();
  u.c.connectObject = () => 1;
  global.workspace_manager.get_active_workspace = () => u.ws;
  u.self.borders.updateBordersDuringGrab = () => {};
  const clock = frameClock();
  try {
    global.get_pointer = () => [1450, 300, 0];
    u.self.grab.handleGrabBegin(u.c, 1 | (2 << 12));
    assert.equal(u.self._grabResizeNodeW, null, 'no split picked');
    global.get_pointer = () => [1550, 300, 0];
    u.c.get_compositor_private = () => ({});
    clock.frame();
  } finally {
    clock.restore();
  }
  assert.equal(stale.ratio, 0.5);
  assert.equal(stale._w, undefined, 'the stale tree is not even tagged');
});

test('a held new window in a group that places nothing is revealed at the first settle tick', () => {
  const u = untiledSelf();
  const shown = [];
  const actor = { visible: false, remove_all_transitions() {}, set_opacity(o) { shown.push(o); }, ease() {} };
  u.d.get_compositor_private = () => actor;
  u.d.get_client_type = () => 1; // X11: the reveal is held until the settle poll
  const timers = [];
  const origT = GLib.timeout_add;
  GLib.timeout_add = (_p, ms, fn) => { timers.push([ms, fn]); return timers.length; };
  u.self.signals.addTimeout = (ms, fn) => { timers.push([ms, fn]); return timers.length; };
  try {
    const f = u.d.get_frame_rect();
    const st = { win: u.d, actor, isNew: true, targetX: f.x, targetY: f.y, targetW: f.width, targetH: f.height };
    u.self.placement.deferNewWindowPlacement(st, 100, () => {});
    timers.find(([ms]) => ms === 80)[1]();
    assert.equal(u.d._plaidHoldReveal, true, 'held for the settle');
    timers.find(([ms]) => ms === 400)[1]();
    assert.equal(u.d._plaidHoldReveal, false, 'revealed: nothing there would correct it');
  } finally {
    GLib.timeout_add = origT;
  }
});

// Every caller inside the extension names the group: a call that leaves the
// monitor out silently means "the primary" (kept only for outside callers).
const MIN_ARGS = { bspGetTree: 2, bspSetTree: 3, bspInsertForWorkspace: 3, getWorkspaceLayout: 2,
  getMasterRatio: 2, getStackRatios: 2, clampMasterStackRatios: 6, retileMasterStack: 4,
  retileCenteredMasterStack: 4, retileDwindle: 3, resizeMasterStack: 5, resizeDwindle: 5,
  computeMasterStackDropTarget: 4, dwindleDropPreview: 5, dwindleDropTree: 6, showMasterStackPreview: 3,
  masterStackPreviewRect: 3, refreshSavedShape: 3, getWindowsForGroup: 2, monitorWorkArea: 2,
  groupKey: 2, groupObj: 2, isFullscreenTile: 3, crossDropPlan: 5, dropOnGroup: 5, groupPlaces: 2 };

// The primary's group named on purpose: the single-monitor keys hold it.
const NULL_MON_OK = new Set(['persistence.js']);

// Comments and string literals blanked, offsets kept.
function codeOf(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, m => m.replace(/[^\n]/g, ' '))
    .replace(/'(?:[^'\\\n]|\\.)*'/g, m => `'${' '.repeat(m.length - 2)}'`);
}

// [file:line name (n of need args)] for each short call or a literal null/undefined
// monitor, and the call count per name.
function shortCalls(src, file) {
  const bad = [];
  const seen = {};
  const code = codeOf(src);
  const re = /\.([A-Za-z]+)\(/g;
  let m;
  while ((m = re.exec(code))) {
    const need = MIN_ARGS[m[1]];
    if (!need) continue;
    seen[m[1]] = (seen[m[1]] ?? 0) + 1;
    let depth = 0, commas = 0, any = false, i = re.lastIndex, start = i;
    const args = [];
    for (; i < code.length; i++) {
      const ch = code[i];
      if (ch === '`') { i = code.indexOf('`', i + 1); any = true; continue; }
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) { if (depth === 0) break; depth--; }
      else if (ch === ',' && depth === 0) { commas++; args.push(code.slice(start, i)); start = i + 1; }
      if (!/\s/.test(ch)) any = true;
    }
    args.push(code.slice(start, i));
    const n = any ? commas + 1 : 0;
    const line = code.slice(0, m.index).split('\n').length;
    if (n < need) bad.push(`${file}:${line} ${m[1]} (${n} of ${need} args)`);
    else if (/^\s*(null|undefined)\s*$/.test(args[need - 1]) && !NULL_MON_OK.has(file))
      bad.push(`${file}:${line} ${m[1]} (null monitor)`);
  }
  return { bad, seen };
}

// A group map keyed by a workspace or its index outside the key helpers names
// the primary's group whatever the window's monitor.
function bareGroupKeys(src, file) {
  if (file === 'monitors.js' || file === 'persistence.js') return [];
  const code = codeOf(src);
  const re = /\._(masterRatios|stackRatios|workspaceLayouts|pinnedAdjustCounts|persisted\w+|bspTrees|dwindleLeafSigs)\.(get|set|has|delete)\(\s*(this\.core\.geometry\.wsIndex\(|ws\b|workspace\b|wsNow\b|oldWs\b|newWs\b|mws\b|i\b)/g;
  const bad = [];
  let m;
  while ((m = re.exec(code)))
    bad.push(`${file}:${code.slice(0, m.index).split('\n').length} _${m[1]}.${m[2]}(${m[3]}`);
  return bad;
}

// Methods that lay windows out, compute a slot or edit a split must ask
// monitors.groupPlaces, or say here why their caller does.
const PLACES = /\.(animRetile|swapMasterStackWindows|retileMasterStack|retileCenteredMasterStack|retileDwindle|bspLayout|bspInsertForWorkspace|windowSlotRect|dwindleDropPreview|computeMasterStackDropTarget|showMasterStackPreview|masterStackPreviewRect|crossDropPlan|resizeMasterStack|resizeDwindle|moveTiledExcept|adjustForConstraints)\(|_masterRatios\.set\(|stackRatios\.set\(/;
const PLACES_CALLER_ASKS = {
  'bsp.js bspLayout': 'tree recursion; its callers ask',
  'bsp.js adjustForConstraints': 'tree recursion; adjustPinnedTree asks',
  'drag-preview.js showMasterStackPreview': 'updateMoveDragPreview asks',
  'grab.js enforceGrabBoundary': 'its slot is windowSlotRect, which asks',
  'windows.js currentSlotRect': 'its slot is windowSlotRect, which asks',
  'layouts.js getMasterRatio': 'getter (a default entry)',
  'layouts.js getStackRatios': 'getter (a default entry)',
  'layouts.js clampMasterStackRatios': 'part of a layout pass',
  'layouts.js retileCenteredMasterStack': 'layout pass; animRetile, moveTiledExcept and repositionWindow run it for a placing group',
  'layouts.js resizeMasterStack': 'actions.resizeWindow asks',
  'layouts.js retileDwindle': 'layout pass; animRetile runs it only for a group doRetileWorkspace found placing',
  'placement.js animRetile': 'each group carries doRetileWorkspace\'s groupPlaces answer (places); a group that does not place only anchors new windows',
  'windows.js dropOnGroup': 'repositionWindow calls it for a tiled monitor; crossDropPlan asks',
};
function unaskedPlacers(src, file) {
  const out = [];
  let name = null, body = [];
  for (const l of src.split('\n')) {
    const m = /^    (?:static )?(\w+)\(.*\) \{$/.exec(l);
    if (m) { name = m[1]; body = []; continue; }
    if (name && l === '    }') {
      const code = codeOf(body.join('\n'));
      if (PLACES.test(code) && !/groupPlaces\(/.test(code)) out.push(`${file} ${name}`);
      name = null;
      continue;
    }
    if (name) body.push(l);
  }
  return out;
}

test('static: group-aware calls pass their monitor', () => {
  // Calibration: a known short call is found, a full one is not.
  const cal = shortCalls('a.core.bsp.bspGetTree(ws);\nb.getWorkspaceLayout(ws, f(x, y));\n', 'cal');
  assert.deepEqual(cal.bad, ['cal:1 bspGetTree (1 of 2 args)']);
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, '..', '..', 'extensions', 'modules');
  const bad = [];
  const seen = {};
  for (const f of readdirSync(dir).filter(n => n.endsWith('.js'))) {
    const r = shortCalls(readFileSync(join(dir, f), 'utf8'), f);
    bad.push(...r.bad);
    for (const [k, v] of Object.entries(r.seen)) seen[k] = (seen[k] ?? 0) + v;
  }
  assert.deepEqual(bad, []);
  // Every name is still called somewhere: a rename would empty the check.
  assert.deepEqual(Object.keys(MIN_ARGS).filter(k => !seen[k]), []);
  assert.deepEqual(shortCalls('x.getWorkspaceLayout(ws, null);\n', 'cal').bad, ['cal:1 getWorkspaceLayout (null monitor)']);
});

test('static: the keys read through persistedEntries exist in the schema', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const ext = join(here, '..', '..', 'extensions');
  const schema = readFileSync(join(ext, 'schemas', 'org.gnome.shell.extensions.plaid.gschema.xml'), 'utf8');
  const keys = new Set([...schema.matchAll(/<key\s+name="([^"]+)"/g)].map(m => m[1]));
  const src = readFileSync(join(ext, 'modules', 'persistence.js'), 'utf8');
  const read = [...src.matchAll(/persistedEntries\('([^']+)', '([^']+)'\)/g)].flatMap(m => [m[1], m[2]]);
  assert.equal(read.length, 8);
  assert.deepEqual(read.filter(k => !keys.has(k)), []);
});

test('static: group maps are keyed through the helpers, not by a workspace', () => {
  assert.deepEqual(bareGroupKeys('a.core._masterRatios.set(this.core.geometry.wsIndex(ws), 1);\nb.core._bspTrees.get(ws);\nc.core._bspTrees.get(key);\n' +
    'const mr = this.core._masterRatios.get(i);\nconst tree = this.core._bspTrees.get(mws);\n', 'cal.js'),
    ['cal.js:1 _masterRatios.set(this.core.geometry.wsIndex(', 'cal.js:2 _bspTrees.get(ws', 'cal.js:4 _masterRatios.get(i', 'cal.js:5 _bspTrees.get(mws']);
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, '..', '..', 'extensions', 'modules');
  const bad = [];
  for (const f of readdirSync(dir).filter(n => n.endsWith('.js')))
    bad.push(...bareGroupKeys(readFileSync(join(dir, f), 'utf8'), f));
  assert.deepEqual(bad, []);
});

test('static: every method that places windows asks groupPlaces (or its caller does)', () => {
  assert.deepEqual(unaskedPlacers('class X {\n    foo(ws) {\n        this.core.layouts.retileDwindle(ws, [], 1);\n    }\n}\n', 'cal.js'), ['cal.js foo']);
  const here = dirname(fileURLToPath(import.meta.url));
  const dir = join(here, '..', '..', 'extensions', 'modules');
  const found = [];
  for (const f of readdirSync(dir).filter(n => n.endsWith('.js')))
    found.push(...unaskedPlacers(readFileSync(join(dir, f), 'utf8'), f));
  assert.deepEqual(found.filter(k => !PLACES_CALLER_ASKS[k]), [], 'a new placing method must ask groupPlaces');
  assert.deepEqual(Object.keys(PLACES_CALLER_ASKS).filter(k => !found.includes(k)), [], 'stale allow entry');
});

test('Spiral across monitors: the source re-flows without the window, the target\'s own ghost plans the drop', () => {
  const [, ws] = stubGlobal({ pointer: [1450, 250] });
  const a = W('a', ws, 0, { x: 0, y: 0, width: 500, height: 500 });
  const b = W('b', ws, 0, { x: 500, y: 0, width: 500, height: 500 });
  const c = W('c', ws, 1, { x: 1000, y: 0, width: 400, height: 500 });
  const d = W('d', ws, 1, { x: 1400, y: 0, width: 400, height: 500 });
  const { self, shown } = dragSelf(ws, [a, b, c, d]);
  self._workspaceLayouts.set(1, 'spiral');
  self._workspaceLayouts.set('1@DP-2', 'spiral');
  self.bsp.bspSetTree(ws, 0, split('h', 0.5, leaf(a), leaf(b)));
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(c), leaf(d)));
  self.spiral.shrinkDraggedWindow = () => {};
  self.placement.getAnimationTime = () => 0.1;
  self.dragPreview.updateMoveDragPreview(a);
  // Source: the ghost of monitor 0 without a, away from home.
  assert.equal(self._dragGhost.mon, 0);
  assert.equal(self._dragGhost.atHome, false);
  assert.deepEqual(self._dragGhost.rects.get(b), { x: 0, y: 0, w: 1000, h: 500 });
  // Target: d's left triangle on monitor 1's ghost.
  assert.equal(self._dropGhost.mon, 1);
  assert.deepEqual(shown.at(-1), { x: 1400, y: 0, w: 200, h: 500 });
  self.windows.repositionWindow(a, ws);
  assert.equal(self.monitors.windowConn(a), 'DP-2');
  const t = self.bsp.bspGetTree(ws, 1);
  assert.deepEqual(self.bsp.bspCollectWindows(t), [c, a, d]);
  assert.equal(t.second.direction, 'h');
  assert.equal(t.second.ratio, 0.5);
});

test('Spiral: a window moved to another monitor enters by the Spiral rule; a deferred retile drops the target ghost', () => {
  const [, ws] = stubGlobal({ pointer: [1700, 100] });
  const a = W('a', ws, 0);
  const c = W('c', ws, 1, { x: 1000, y: 0, width: 400, height: 500 });
  const d = W('d', ws, 1, { x: 1400, y: 0, width: 400, height: 500 });
  const { self } = groupSelf(ws, [a, c, d]);
  self._workspaceLayouts.set('1@DP-2', 'spiral');
  self.bsp.bspSetTree(ws, 1, split('h', 0.5, leaf(c), leaf(d)));
  self.monitors.moveWindowToGroup(a, 'DP-2', 'monitor');
  const t = self.bsp.bspGetTree(ws, 1);
  // d (400x500) splits stacked; a takes the pointer's (top) half.
  assert.equal(t.second.direction, 'v');
  assert.deepEqual([t.second.first.window, t.second.second.window], [a, d]);
  self._grabOp = 1;
  self._dropGhost = { ws };
  self.layouts.doRetileWorkspace(ws);
  assert.equal(self._dropGhost, null);
});

// Workspaces on the primary only: each other monitor tiles as one fixed group.
const ONLY_PRIMARY = { _mutterSettings: { get_boolean: (k) => k === 'workspaces-only-on-primary' } };

test('fixed groups: a secondary\'s key and object are one per connector, only with the setting on', () => {
  const [, ws1, ws2] = stubGlobal();
  const off = groupSelf(ws1, []).self;
  assert.equal(off.monitors.groupKey(ws1, 1), '1@DP-2');
  assert.notEqual(off.monitors.groupObj(ws1, 1), off.monitors.groupObj(ws2, 1));
  assert.equal(off.monitors.fixedMon(1), false);
  const { self } = groupSelf(ws1, [], ONLY_PRIMARY);
  assert.equal(self.monitors.groupKey(ws1, 1), 'm@DP-2');
  assert.equal(self.monitors.groupKey(ws2, 1), 'm@DP-2');
  assert.equal(self.monitors.groupObj(ws1, 1), self.monitors.groupObj(ws2, 1));
  assert.equal(self.monitors.groupObj(ws1, 1).fixed, true);
  assert.equal(self.monitors.groupKey(ws2, 0), 2, 'the primary keeps its per-workspace keys');
  assert.equal(self.monitors.groupObj(ws2, 0), ws2);
  assert.equal(self.monitors.fixedMon(0), false);
  // One monitor: nothing is fixed.
  stubGlobal({ conns: ['DP-1'] });
  self.monitors.invalidate();
  assert.equal(self.monitors.fixedMon(0), false);
});

test('fixed groups: the group holds the monitor\'s windows from every workspace\'s order', () => {
  const [, ws1, ws2] = stubGlobal();
  const a = W('a', ws1, 0), c = W('c', ws1, 1), d = W('d', ws2, 1);
  const { self } = groupSelf(ws1, [a, c], ONLY_PRIMARY);
  self._workspaceOrders.set(ws2, [d]);
  self._windowWorkspaces.set(d, ws2);
  self._windowMonitors.set(d, 'DP-2');
  // mutter reports a window shown on every workspace on the active one.
  for (const w of [c, d]) w._ws = ws1;
  assert.deepEqual(self.monitors.getWindowsForGroup(ws1, 1), [c, d]);
  assert.deepEqual(self.monitors.getWindowsForGroup(ws2, 1), [c, d]);
  assert.deepEqual(self.monitors.getWindowsForGroup(ws1, 0), [a]);
  c.minimized = true;
  assert.deepEqual(self.monitors.getWindowsForGroup(ws1, 1), [d], 'tile candidates only');
});

test('fixed groups: laid out from the active workspace\'s pass only', () => {
  const [, ws1, ws2] = stubGlobal();
  const a = W('a', ws1, 0, { x: 10, y: 10, width: 200, height: 200 });
  const c = W('c', ws1, 1, { x: 1200, y: 100, width: 300, height: 200 });
  const d = W('d', ws1, 1, { x: 1300, y: 250, width: 300, height: 200 });
  for (const w of [a, c, d]) w.get_compositor_private = () => ({});
  const { self } = groupSelf(ws1, [a, c, d], ONLY_PRIMARY);
  self.bsp.bspSetTree(ws1, 1, split('h', 0.5, leaf(c), leaf(d)));
  const frames = () => [c, d].map(w => w.get_frame_rect());
  const before = frames();
  retileOnce(self, ws2);
  assert.deepEqual(frames(), before, 'not from another workspace\'s pass');
  retileOnce(self, ws1);
  assert.deepEqual(frames(), [{ x: 1000, y: 0, width: 400, height: 500 }, { x: 1400, y: 0, width: 400, height: 500 }]);
});

test('fixed groups: a retile of another workspace also retiles the active one, only with the setting on', () => {
  const [, ws1, ws2] = stubGlobal();
  // The real retileWorkspace (groupSelf stubs it); scheduleRetile records.
  const retile = (self, ws) => Object.getPrototypeOf(self.layouts).retileWorkspace.call(self.layouts, ws);
  const on = groupSelf(ws1, [], ONLY_PRIMARY);
  retile(on.self, ws2);
  assert.deepEqual(on.retiles, [ws2, ws1]);
  on.retiles.length = 0;
  retile(on.self, ws1);
  assert.deepEqual(on.retiles, [ws1]);
  const off = groupSelf(ws1, []);
  retile(off.self, ws2);
  assert.deepEqual(off.retiles, [ws2]);
});

test('fixed groups: a primary change and a workspace removal leave m@ keys and fixed trees alone', () => {
  const [, ws1] = stubGlobal();
  const c = W('c', ws1, 1);
  const { self } = groupSelf(ws1, [c], ONLY_PRIMARY);
  self._workspaceLayouts.set('m@DP-2', 'master-stack');
  self._workspaceLayouts.set('2@DP-3', 'spiral');
  const g = self.monitors.groupObj(ws1, 1);
  self.bsp.bspSetTree(ws1, 1, leaf(c));
  self.persistence.shiftWorkspaceIndexKeys(1, -1);
  assert.equal(self._workspaceLayouts.get('m@DP-2'), 'master-stack');
  assert.equal(self._workspaceLayouts.get('1@DP-3'), 'spiral', 'per-workspace keys still shift');
  self._keyedPrimary = 'DP-1';
  global.display.get_primary_monitor = () => 1;
  self.monitors.invalidate();
  assert.equal(self.monitors.syncKeyedPrimary(), true);
  assert.equal(self._workspaceLayouts.get('m@DP-2'), 'master-stack');
  assert.equal(self._bspTrees.get(g)?.window, c);
});

test('fixed groups: the landing check looks at a fixed group from the active workspace only', () => {
  const [, ws1, ws2] = stubGlobal();
  const c = W('c', ws1, 1, { x: 1200, y: 100, width: 300, height: 200 });
  const { self, retiles } = groupSelf(ws1, [c], ONLY_PRIMARY);
  self.bsp.bspSetTree(ws1, 1, leaf(c));
  self.bsp.bspTagGeometry(self.bsp.bspGetTree(ws1, 1), 1000, 0, 800, 500, 0);
  self.placement.checkWorkspaceLandings(ws2);
  assert.deepEqual(retiles, [], 'another workspace\'s check does not see it');
  self.placement.checkWorkspaceLandings(ws1);
  assert.deepEqual(retiles, [ws1], 'c is off its slot');
});

test('fixed groups: an unplugged fixed monitor keeps its one arrangement', () => {
  const [, ws1] = stubGlobal();
  const c = W('c', ws1, 1), d = W('d', ws1, 1);
  const { self } = groupSelf(ws1, [c, d], ONLY_PRIMARY);
  self.bsp.bspSetTree(ws1, 1, split('v', 0.3, leaf(c), leaf(d)));
  self.monitors.saveGroupShapes('DP-2');
  assert.deepEqual([...self._persistedDwindleRaw.keys()], ['m@DP-2']);
  assert.equal(self._persistedDwindleByIndex.get('m@DP-2')?.ratio, 0.3);
});

test('fixed groups: persistence round-trips monitor-fixed-*, keeps the per-workspace rules and writes no m@ key elsewhere', () => {
  const [, ws1] = stubGlobal();
  const a = W('a', ws1, 0), c = W('c', ws1, 1), d = W('d', ws1, 1);
  const { self } = groupSelf(ws1, [a, c, d], ONLY_PRIMARY);
  self._settings = recSettings({
    'monitor-primary-connector': 'DP-1',
    // Saved while the setting was off: they stay for when it is off again.
    'monitor-workspace-layouts': ['DP-2:1:master-stack', 'DP-2:2:spiral'],
    'monitor-workspace-dwindle-trees': ['DP-2:3:h0.2500(l,l)'],
    // A fixed monitor that is unplugged now: kept for its return.
    'monitor-fixed-layouts': ['HDMI-9:floating', 'bad', '#1:dwindle', 'HDMI-8:nonsense'],
    'monitor-fixed-dwindle-trees': ['HDMI-9:spiral:H0.4000(l,l)'],
  });
  self.persistence.loadPersistedLayoutRules();
  assert.equal(self._persistedLayoutByIndex.get('1@DP-2'), 'master-stack', 'slot rules keep their slot keys');
  assert.equal(self._persistedDwindleRaw.get('3@DP-2'), 'h0.2500(l,l)');
  assert.equal(self._persistedLayoutByIndex.get('m@HDMI-9'), 'floating');
  assert.equal(self._persistedLayoutByIndex.has('m@HDMI-8'), false, 'an unknown layout is not loaded');
  assert.equal(self._persistedDwindleByIndex.get('m@HDMI-9:spiral')?.ratio, 0.4);
  // An index stand-in's shape and a lone leaf are never written.
  self._persistedDwindleRaw.set('m@#3', 'h0.5000(l,l)');
  self._persistedDwindleRaw.set('m@DP-3', 'l');
  self._workspaceLayouts.set('m@#4', 'spiral');
  self._masterRatios.set('m@DP-2', 0.7);
  self._stackRatios.set('m@DP-2', new Map([[0, 1], [1, 0.5]]));
  self.bsp.bspSetTree(ws1, 1, split('v', 0.3, leaf(c), leaf(d)));
  self.persistence.savePersistedLayouts();
  const v = self._settings.v;
  assert.deepEqual(v['monitor-fixed-layouts'], ['DP-2:dwindle', 'HDMI-9:floating']);
  assert.deepEqual(v['monitor-fixed-master-ratios'], ['DP-2:0.7']);
  assert.deepEqual(v['monitor-fixed-stack-ratios'], ['DP-2:0:1,1:0.5']);
  assert.deepEqual(v['monitor-fixed-dwindle-trees'], ['DP-2:v0.3000(l,l)', 'HDMI-9:spiral:H0.4000(l,l)'], 'a fixed Spiral shape keeps its pins');
  assert.deepEqual(v['monitor-workspace-layouts'], ['DP-2:1:master-stack', 'DP-2:2:spiral']);
  assert.deepEqual(v['monitor-workspace-dwindle-trees'], ['DP-2:3:h0.2500(l,l)']);
  for (const [k, entries] of Object.entries(v))
    if (Array.isArray(entries)) assert.ok(entries.every(e => !e.includes('m@') && !e.includes('NaN')), k);

  // A second save keeps the unplugged monitor's shape (the raw map is
  // re-synced to what was written), and a fresh session loads it all.
  self.persistence.savePersistedLayouts();
  assert.deepEqual(self._settings.v['monitor-fixed-dwindle-trees'], ['DP-2:v0.3000(l,l)', 'HDMI-9:spiral:H0.4000(l,l)']);
  const fresh = makeSelf({}, { _keyedPrimary: 'DP-1', ...ONLY_PRIMARY });
  fresh._settings = recSettings(self._settings.v);
  fresh.persistence.loadPersistedLayoutRules();
  assert.equal(fresh._persistedMasterByIndex.get('m@DP-2'), 0.7);
  assert.deepEqual([...fresh._persistedStackByIndex.get('m@DP-2')], [[0, 1], [1, 0.5]]);
  assert.equal(fresh._persistedDwindleByIndex.get('m@DP-2')?.ratio, 0.3);
  assert.equal(fresh._persistedLayoutByIndex.get('2@DP-2'), 'spiral');
});

// edgeSelf with c on the fixed secondary, its home order on workspace 2 (it
// was opened there): mutter shows it on the active workspace 1.
function fixedEdgeSelf() {
  const r = edgeSelf(ONLY_PRIMARY);
  const ws2 = global.workspace_manager.get_workspace_by_index(2);
  const order = r.self._workspaceOrders.get(r.ws);
  order.splice(order.indexOf(r.c), 1);
  r.self._workspaceOrders.set(ws2, [r.c]);
  r.self._windowWorkspaces.set(r.c, ws2);
  r.self._windowWSIndices.set(r.c, 2);
  return { ...r, ws2 };
}

test('fixed groups: keyboard focus crosses into and out of a fixed group whatever its home workspace', () => {
  const f = fixedEdgeSelf();
  f.self.actions.moveFocus('right');
  assert.equal(f.activated(), f.c);
  global.display.focus_window = f.c;
  f.self.actions.moveFocus('left');
  assert.equal(f.activated(), f.b);
  assert.deepEqual(f.self.windows.getVisibleWindows(f.ws2).map(w => w._title), [], 'not from an inactive workspace');
  const off = edgeSelf();
  assert.deepEqual(off.self.windows.getVisibleWindows(off.ws), off.self.windows.getWindowsForWorkspace(off.ws));
});

test('fixed groups: a swap across the edge trades places; the window leaving the fixed group joins the active workspace', () => {
  const f = fixedEdgeSelf();
  f.self.actions.swapWindow('right');
  assert.deepEqual([f.self.monitors.windowConn(f.b), f.self.monitors.windowConn(f.c)], ['DP-2', 'DP-1']);
  assert.deepEqual(treeWins(f.self, f.ws, 0), [f.a, f.c]);
  assert.equal(f.self.bsp.bspGetTree(f.ws, 1).window, f.b);
  assert.ok(f.self._workspaceOrders.get(f.ws).includes(f.c));
  assert.deepEqual(f.self._workspaceOrders.get(f.ws2), []);
  assert.equal(f.self._windowWorkspaces.get(f.c), f.ws);
  assert.deepEqual(f.self.monitors.getWindowsForGroup(f.ws, 0).sort(byTitle), [f.a, f.c]);
});

test('fixed groups: a window moved out of a fixed group joins the workspace it shows on', () => {
  const f = fixedEdgeSelf();
  f.c._mon = 0;
  f.self.monitors.moveWindowToGroup(f.c, 'DP-1', 'monitor');
  assert.equal(f.self._windowWorkspaces.get(f.c), f.ws);
  assert.deepEqual(f.self._workspaceOrders.get(f.ws2), []);
  assert.ok(treeWins(f.self, f.ws, 0).includes(f.c));
  assert.deepEqual(treeWins(f.self, f.ws, 1), [], 'the fixed tree lets it go');
});

test('fixed groups: a fixed window whose home is the active workspace is listed once', () => {
  const e = edgeSelf(ONLY_PRIMARY);
  assert.deepEqual(e.self.windows.getVisibleWindows(e.ws).map(w => w._title).sort(), ['a', 'b', 'c']);
});

test('fixed groups: swapping the focused fixed window onto the primary moves it to the active workspace', () => {
  const f = fixedEdgeSelf();
  global.display.focus_window = f.c;
  f.self.actions.swapWindow('left');
  assert.deepEqual([f.self.monitors.windowConn(f.b), f.self.monitors.windowConn(f.c)], ['DP-2', 'DP-1']);
  assert.equal(f.self._windowWorkspaces.get(f.c), f.ws);
  assert.deepEqual(f.self._workspaceOrders.get(f.ws2), []);
});

test('fixed groups: the Flair pass dresses a fixed window whatever its home workspace', () => {
  const f = fixedEdgeSelf();
  f.self._settings = recSettings({ 'borders-enabled': false, 'rounded-corners': false, 'window-blur': true, 'blur-exclude': [] });
  const blurred = [];
  f.self.blur.ensureWindowBlur = (w) => blurred.push(w._title);
  f.self.masks.removeMask = () => {};
  f.self.borders.syncBorderAnimation = () => {};
  for (const w of [f.a, f.b, f.c]) w.get_compositor_private = () => ({});
  f.ws.list_windows = () => [f.a, f.b, f.c];
  f.self.borders.doUpdateBorders();
  assert.deepEqual(blurred.sort(), ['a', 'b', 'c']);
});

test('fixed groups: an unplugged fixed monitor\'s windows move to one unused workspace per home workspace', () => {
  const f = fixedEdgeSelf();
  // c (home: workspace 2) and d (home: the active workspace 1) were on the
  // fixed HDMI-9, now unplugged: mutter put them on DP-1's active workspace.
  const d = W('d', f.ws, 0);
  f.self._workspaceOrders.get(f.ws).push(d);
  f.self._windowWorkspaces.set(d, f.ws);
  f.self._windowWSIndices.set(d, 1);
  wireWs(f.self, [f.a, f.b, f.c, d]);
  for (const w of [f.c, d]) {
    w._mon = 0;
    f.self._windowMonitors.set(w, 'HDMI-9');
  }
  f.self._bspTrees.set(f.self.monitors.groupObjFor(f.ws, 'HDMI-9'), split('h', 0.6, leaf(f.c), leaf(d)));
  f.self.monitors.regroupWindows('hotplug');
  const wm = global.workspace_manager;
  const [ws3, ws4] = [wm.get_workspace_by_index(3), wm.get_workspace_by_index(4)];
  assert.ok(ws3 && ws4, 'workspace 2 is c\'s home, so two new ones');
  assert.deepEqual([d.get_workspace(), f.c.get_workspace()], [ws3, ws4], 'in home order');
  assert.deepEqual([f.self._workspaceOrders.get(ws3), f.self._workspaceOrders.get(ws4)], [[d], [f.c]]);
  assert.deepEqual(f.self._workspaceOrders.get(f.ws2), [], 'c left its home order');
  assert.deepEqual([f.c, d].map(w => f.self.monitors.windowConn(w)), ['DP-1', 'DP-1']);
  assert.deepEqual([f.self._evacuated.get(f.c).source, f.self._evacuated.get(d).source], [f.ws2, f.ws]);
  assert.equal(f.self._persistedDwindleRaw.get('m@HDMI-9'), 'h0.6000(l,l)', 'the fixed arrangement is kept for its return');
});

test('fixed groups: an evacuated window back on its fixed display rejoins its arrangement and its home order', () => {
  const f = fixedEdgeSelf();
  for (const w of [f.a, f.b, f.c]) w.get_compositor_private = () => ({});
  wireWs(f.self, [f.a, f.b, f.c]);
  f.self._bspTrees.set(f.self.monitors.groupObjFor(f.ws, 'DP-2'), leaf(f.c));
  setSecond(false);
  f.c._mon = 0;
  f.self.monitors.invalidate();
  f.self.monitors.regroupWindows('hotplug');
  const ws3 = global.workspace_manager.get_workspace_by_index(3);
  assert.equal(f.c.get_workspace(), ws3, 'workspace 2 is its home, workspace 1 is not empty: a new one');
  // The replug: mutter shows c on every workspace again, reporting the
  // active one, which emits workspace-changed.
  setSecond(true);
  f.c._mon = 1;
  f.c.is_on_all_workspaces = () => true;
  const moves = [];
  f.c.change_workspace = (ws) => moves.push(ws);
  f.c._ws = f.ws;
  f.c._wsChanged();
  assert.equal(f.self._evacuated.has(f.c), true, 'shown everywhere is no move by hand');
  f.self.monitors.invalidate();
  f.self.monitors.regroupWindows('hotplug');
  assert.deepEqual(moves, [], 'mutter is not asked to move a window shown everywhere');
  assert.equal(f.self.monitors.windowConn(f.c), 'DP-2');
  assert.equal(f.self._windowWorkspaces.get(f.c), f.ws2);
  assert.deepEqual(f.self._workspaceOrders.get(f.ws2), [f.c]);
  assert.deepEqual(f.self._workspaceOrders.get(f.ws), [f.a, f.b]);
  assert.deepEqual(f.self.monitors.getWindowsForGroup(f.ws, 1), [f.c]);
  assert.equal(global.workspace_manager.get_workspace_by_index(3), null, 'the made workspace goes');
});

test('fixed groups: a workspace switch (mutter\'s workspace-changed on a window shown everywhere) keeps its home order', () => {
  const f = fixedEdgeSelf();
  const handlers = {};
  f.c.connectObject = (name, cb) => { handlers[name] = cb; return 1; };
  f.self.windows.connectWindowSignals(f.c);
  f.c._ws = f.ws;
  handlers['workspace-changed']();
  assert.equal(f.self._windowWorkspaces.get(f.c), f.ws2);
  assert.deepEqual(f.self._workspaceOrders.get(f.ws2), [f.c]);
  // A workspace group's window still follows its workspace.
  f.b.connectObject = (name, cb) => { handlers[name] = cb; return 1; };
  f.self.windows.connectWindowSignals(f.b);
  f.b._ws = f.ws2;
  handlers['workspace-changed']();
  assert.equal(f.self._windowWorkspaces.get(f.b), f.ws2);
});
