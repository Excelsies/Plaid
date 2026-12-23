// An unplugged display's windows keep their arrangement on the workspace they
// wait on, and get it back when the display returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { makeSelf, fakeWin, leaf, split } from '../helpers.mjs';
import { sessionState } from '../../extensions/modules/session-state.js';
import { carriedBack, mergedOrder, noteAutoRatio, prunedTree } from '../../extensions/modules/arrangement.js';

const shape = (n) => !n || n.type === 'empty' ? '-' : n.type === 'leaf' ? n.window._title
  : `${n.pinned ? n.direction.toUpperCase() : n.direction}${+n.ratio.toFixed(3)}(${shape(n.first)},${shape(n.second)})`;
const titles = (list) => (list ?? []).map(w => w._title).join('');

// windows: { title: [workspace index, connector] }. Every display is 1000x500.
function desk({ displays = ['DP-1', 'DP-2'], primary = 'DP-1', windows, settings = {}, onlyPrimary = false, nws = 4, dynamic = false }) {
  const wins = [];
  const newWs = () => {
    const ws = {
      get_work_area_for_monitor: (m) => ({ x: m * 1000, y: 0, width: 1000, height: 500 }),
      list_windows: () => wins.filter(w => w._ws === ws),
    };
    return ws;
  };
  const wss = Array.from({ length: nws }, newWs);
  let conns = displays;
  const d = { wss, wins, active: wss[1] };
  Main.wm.keepWorkspaceAlive = (ws, ms) => { ws._keep = ms > 1000; };
  globalThis.global = {
    get_pointer: () => [0, 0, 0],
    get_current_time: () => 0,
    display: {
      focus_window: null,
      get_primary_monitor: () => conns.indexOf(primary),
      get_n_monitors: () => conns.length,
      get_current_monitor: () => 0,
      get_monitor_geometry: (i) => ({ x: i * 1000, y: 0, width: 1000, height: 500 }),
      get_monitor_index_for_rect: (r) => Math.floor((r.x + r.width / 2) / 1000),
    },
    backend: { get_monitor_manager: () => ({
      get_logical_monitors: () => conns.map((c, i) => ({ get_number: () => i, get_monitors: () => [{ get_connector: () => c }] })),
    }) },
    workspace_manager: {
      get_n_workspaces: () => wss.length,
      get_workspace_by_index: (i) => wss[i] ?? null,
      get_active_workspace: () => d.active,
      append_new_workspace: () => { const ws = newWs(); wss.push(ws); return ws; },
      remove_workspace: (ws) => d.removeWs(ws),
    },
  };
  const v = { 'inside-gap': 0, layout: 'dwindle', enabled: true, 'dwindle-ratio': 0.5, ...settings };
  const make = () => {
    const self = makeSelf(v, {
      _retileWorkspace: () => {}, _scheduleRetile: () => {}, _scheduleSaveLayouts: () => {}, _scheduleBorders: () => {},
      ...(onlyPrimary ? { _mutterSettings: { get_boolean: (k) => k === 'workspaces-only-on-primary' } } : {}),
    });
    self._settings = {
      get_int: (k) => v[k] ?? 0, get_double: (k) => v[k] ?? 0.5, get_boolean: (k) => v[k] ?? false,
      get_string: (k) => v[k] ?? '', get_strv: (k) => v[k] ?? [],
      set_strv: (k, x) => { v[k] = [...x]; }, set_string: (k, x) => { v[k] = x; },
    };
    for (const k of ['_persistedLayoutByIndex', '_persistedMasterByIndex', '_persistedStackByIndex',
      '_persistedDwindleByIndex', '_persistedDwindleRaw']) self[k] = new Map();
    self.borders.startBorderAnimation = () => {};
    self.borders.removeBorder = () => {};
    self.signals.addTimeout = () => 0;
    return self;
  };
  d.v = v;
  d.self = make();
  let id = 0;
  d.open = (title, wsIdx, conn) => {
    const w = fakeWin({ instance: title, title });
    const n = ++id;
    Object.assign(w, {
      _title: title, _ws: wss[wsIdx], _mon: conns.indexOf(conn), _plaidSignalsConnected: true,
      get_id: () => n, get_stable_sequence: () => n,
      get_frame_rect: () => ({ x: w._mon * 1000, y: 0, width: 1000, height: 500 }),
      // As mutter: shown on every workspace, it reports the active one.
      _st: onlyPrimary && conn !== primary,
      get_monitor: () => w._mon, get_workspace: () => (w._st ? d.active : w._ws),
      is_on_all_workspaces: () => w._st,
      change_workspace: (ws) => { w._ws = ws; d.self.windows.onWorkspaceChanged(w); },
      get_compositor_private: () => ({}),
    });
    wins.push(w);
    d[title] = w;
    const s = d.self;
    s._windowWorkspaces.set(w, wss[wsIdx]);
    s._windowWSIndices.set(w, wsIdx);
    s._windowMonitors.set(w, conn);
    if (!s._workspaceOrders.has(wss[wsIdx])) s._workspaceOrders.set(wss[wsIdx], []);
    s._workspaceOrders.get(wss[wsIdx]).push(w);
    return w;
  };
  d.removeWs = (ws) => {
    const i = wss.indexOf(ws);
    wss.splice(i, 1);
    if (!d.self) return;
    d.self.persistence.shiftWorkspaceIndexKeys(i, -1);
    d.self._workspaceOrders.delete(ws);
    d.self.monitors.forgetWorkspaceGroups(ws);
  };
  // The shell's _checkWorkspaces (windowManager.js, 50.1): empty workspaces go,
  // a window shown on every workspace does not count. Slot 0 is Plaid's.
  d.checkWorkspaces = () => {
    if (!dynamic) return;
    const empty = wss.map((ws, i) => i > 0 && !ws._keep && !wins.some(w => !w._st && w._ws === ws));
    if (!empty.at(-1)) { wss.push(newWs()); empty.push(true); }
    const lastEmpty = empty.lastIndexOf(false) + 1;
    empty[wss.indexOf(d.active)] = false;
    for (let i = wss.length - 1; i > 0 && wss.length > 2; i--) if (empty[i] && i !== lastEmpty) d.removeWs(wss[i]);
  };
  // Every layout pass that is due (unless d.quiet).
  d.laidOut = () => {
    if (d.quiet) return;
    for (const [ws, rec] of d.self._evacGroups ?? []) {
      const mon = conns.indexOf(rec.conn);
      if (mon >= 0) d.self.monitors.noteShown(ws, mon);
    }
  };
  // As mutter (50.x meta_window_update_monitor): the monitor, then shown on
  // every workspace or put on the active one, then window-entered-monitor.
  const mutterMoves = (w, from, mon) => {
    w._mon = mon;
    const st = onlyPrimary && conns[mon] !== primary;
    if (st !== w._st) {
      w._st = st;
      w._ws = d.active;
      d.self?.windows.onWorkspaceChanged(w);
    }
    if (conns[mon] !== from) d.self?.monitors.onWindowEnteredMonitor(w, mon);
  };
  // The user moves a window to a display (GNOME's keys), with `ws` shown.
  d.keyMove = (w, to, ws = d.active) => {
    d.active = ws;
    mutterMoves(w, conns[w._mon], conns.indexOf(to));
    d.laidOut();
  };
  // The user drags it there.
  d.drag = (w, to, ws = d.active) => {
    d.self.monitors.grabBegan(w);
    d.active = ws;
    mutterMoves(w, conns[w._mon], conns.indexOf(to));
    global.get_pointer = () => [w._mon * 1000 + 500, 250, 0];
    d.self.windows.repositionWindow(w, w.get_workspace());
    d.self.monitors.regroupAfterGrab(w);
    d.laidOut();
  };
  // The shell's insertWorkspace: a drop between two overview thumbnails.
  d.insert = (pos) => {
    d.self.bgApp.scheduleBackgroundAppParkingFix = () => {};
    const wm = { insertWorkspace: (at) => {
      const was = new Map(wins.map(w => [w, wss.indexOf(w._ws)]));
      global.workspace_manager.append_new_workspace();
      d.self.signals.onWorkspaceAdded(wss.length - 1);
      for (const w of wins) if (!w._st && was.get(w) >= at) { w.change_workspace(wss[was.get(w) + 1]); d.laidOut(); }
    } };
    d.self.signals._injections = { overrideMethod: (o, n, f) => { o[n] = f(o[n]); } };
    d.self.signals.hookInsertWorkspace(wm);
    wm.insertWorkspace(pos);
    d.laidOut();
  };
  // The displays are now `list`; mutter has put each window where moved says
  // ({ title: connector }); then the settled pass.
  d.displays = (list, prim, moved = {}, pass = true) => {
    if (d.self && !d.self._monitorsSettling) d.laidOut();
    const before = conns;
    conns = list;
    primary = prim;
    const conn = d.self ?? d.locked;
    // monitors-changing (connectSignals), then mutter's own handler moves the
    // windows.
    if (d.self) d.self._monitorsSettling = true;
    d.self?.monitors.invalidate();
    for (const w of wins) mutterMoves(w, before[w._mon], Math.max(0, conns.indexOf(moved[w._title] ?? conn._windowMonitors.get(w))));
    d.checkWorkspaces();
    if (!d.self) return;
    d.self._monitorsSettling = !pass;
    if (!pass) return;
    d.self.monitors.syncKeyedPrimary();
    d.self.monitors.regroupWindows('hotplug');
    d.checkWorkspaces();
    d.laidOut();
  };
  d.tree = (ws, conn, t) => {
    const key = d.self.monitors.groupObjFor(ws, conn);
    if (t) d.self._bspTrees.set(key, t);
    return d.self._bspTrees.get(key);
  };
  d.layoutOf = (ws, conn) => d.self.windows.layoutForKey(d.self.monitors.groupKeyFor(wss.indexOf(ws), conn));
  d.key = (ws, conn) => d.self.monitors.groupKeyFor(wss.indexOf(ws), conn);
  d.tempKeys = () => d.self.monitors.groupIndexMaps().flatMap(m => [...(m?.keys() ?? [])]).filter(k => String(k).startsWith('e@'));
  // meanwhile: display changes with Plaid disabled. A lock, or (toggle) Plaid
  // switched off and on.
  d.toggle = (meanwhile) => d.relock(meanwhile, false);
  d.relock = (meanwhile, lock = true) => {
    sessionState.stashedTiling = null;
    d.laidOut();
    d.self.stashTilingState();
    d.locked = d.self;
    d.self = null;
    meanwhile?.();
    d.self = make();
    sessionState.lockCycle = lock;
    try { d.self.restoreTilingState(); } finally { sessionState.stashedTiling = null; sessionState.lockCycle = false; }
  };
  for (const [t, [w, c]] of Object.entries(windows)) d.open(t, w, c);
  d.self.monitors.keyedPrimaryConn();
  return d;
}

// Workspace 1: a on DP-1. Workspace 2: e on DP-1; b, c, d on DP-2, c on 70%.
function twoDisplays(opts = {}) {
  const t = desk({ windows: { a: [1, 'DP-1'], e: [2, 'DP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'], d: [2, 'DP-2'] }, ...opts });
  t.tree(t.wss[2], 'DP-2', split('h', 0.7, leaf(t.c), split('v', 0.3, leaf(t.b), leaf(t.d))));
  t.unplug = () => t.displays(['DP-1'], 'DP-1');
  t.replug = () => t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', d: 'DP-2' });
  return t;
}
const DESK = 'h0.7(c,v0.3(b,d))';

test('undock: the windows keep layout, tree, ratios and order; the workspace keeps its own', () => {
  const t = twoDisplays();
  const ws2 = t.wss[2], ws3 = t.wss[3];
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  t.self._masterRatios.set('2@DP-2', 0.62);
  t.self._stackRatios.set('2@DP-2', new Map([[0, 2]]));
  t.self._workspaceLayouts.set(3, 'master-stack');
  t.self._masterRatios.set(3, 0.4);
  t.self._workspaceOrders.set(ws2, [t.e, t.d, t.c, t.b]);
  t.unplug();
  assert.deepEqual([t.b, t.c, t.d].map(w => t.wss.indexOf(w._ws)), [3, 3, 3]);
  assert.equal(shape(t.tree(ws3, 'DP-1')), DESK);
  assert.equal(titles(t.self._workspaceOrders.get(ws3)), 'dcb');
  assert.equal(t.key(ws3, 'DP-1'), 'e@1');
  assert.equal(t.self.monitors.groupKey(ws3, null), 'e@1', 'no monitor named: the primary\'s group, the same one');
  assert.equal(t.layoutOf(ws3, 'DP-1'), 'spiral');
  assert.equal(t.self.layouts.getMasterRatio(ws3, 0), 0.62);
  assert.deepEqual([...t.self.layouts.getStackRatios(ws3, 0)], [[0, 2]]);
  assert.deepEqual([t.self._workspaceLayouts.get(3), t.self._masterRatios.get(3)], ['master-stack', 0.4]);
  t.replug();
  assert.deepEqual([t.key(ws3, 'DP-1'), t.layoutOf(ws3, 'DP-1'), t.self.layouts.getMasterRatio(ws3, 0)], [3, 'master-stack', 0.4]);
  assert.deepEqual(t.tempKeys(), []);
});

test('undock: the copy shares nothing with the display\'s own arrangement', () => {
  const t = twoDisplays();
  const own = t.tree(t.wss[2], 'DP-2');
  t.unplug();
  const copy = t.tree(t.wss[3], 'DP-1');
  assert.notEqual(copy, own);
  copy.ratio = 0.2;
  assert.equal(t.self._evacuated.get(t.b).home.tree.ratio, 0.7);
});

for (const [keep, want, order] of [[false, DESK, 'bcd'], [true, 'h0.4(b,v0.3(c,d))', 'dcb']]) {
  test(`redock, undock-keep-changes ${keep}: ${keep ? 'the changes made meanwhile stay' : 'the display is as it was'}`, () => {
    const t = twoDisplays({ settings: { 'undock-keep-changes': keep } });
    const [, , ws2, ws3] = t.wss;
    t.unplug();
    t.self.monitors.noteShown(ws3, 0);
    // Resize the first split, swap b and c, reorder.
    const now = t.tree(ws3, 'DP-1');
    now.ratio = 0.4;
    t.self.bsp.bspSwapWindows(now, t.b, t.c);
    t.self._workspaceOrders.set(ws3, [t.d, t.c, t.b]);
    t.replug();
    assert.deepEqual([t.b, t.c, t.d].map(w => w._ws), [ws2, ws2, ws2]);
    assert.equal(shape(t.tree(ws2, 'DP-2')), want);
    assert.equal(titles(t.self._workspaceOrders.get(ws2)), `e${order}`);
    assert.equal(t.self._evacGroups.size, 0);
    // The saved shape agrees, so the next retile restores nothing older.
    assert.equal(t.self._persistedDwindleByIndex.get('2@DP-2').ratio, keep ? 0.4 : 0.7);
  });
}

test('redock: a layout switched meanwhile comes back only with undock-keep-changes', () => {
  for (const keep of [false, true]) {
    const t = twoDisplays({ settings: { 'undock-keep-changes': keep } });
    const [, , ws2, ws3] = t.wss;
    t.unplug();
    t.self.monitors.noteShown(ws3, 0);
    global.workspace_manager.get_active_workspace = () => ws3;
    t.self.workspaces.showPopup = () => {};
    t.self.monitors.activeMonitor = () => 0;
    t.self.actions.cycleLayout();
    assert.equal(t.layoutOf(ws3, 'DP-1'), 'spiral');
    assert.equal(t.self._workspaceLayouts.has(3), false, 'not the workspace\'s own');
    t.replug();
    assert.equal(t.layoutOf(ws2, 'DP-2'), keep ? 'spiral' : 'dwindle');
    assert.equal(t.layoutOf(ws3, 'DP-1'), 'dwindle');
  }
});

test('undock-keep-changes: what the smaller display itself changed is not carried back', () => {
  const t = twoDisplays({ settings: { 'undock-keep-changes': true } });
  const [, , ws2, ws3] = t.wss;
  t.self._workspaceLayouts.set('2@DP-2', 'dwindle');
  t.unplug();
  const now = t.tree(ws3, 'DP-1');
  // d needs 450 px of 1000: the clamp narrows c. Twice, as two retiles would.
  t.self._observedMinSizes.set(t.d, { w: 450, h: 0 });
  for (const h of [500, 480]) {
    t.self.bsp.treeMinSizes(now, 0, ws3, 0);
    t.self.bsp.clampTreeToMinSizes(now, 1000, h, 0);
  }
  assert.ok(now.ratio < 0.56, `clamped: ${now.ratio}`);
  t.self.monitors.noteShown(ws3, 0);
  // A direction the user turned is a change.
  now.second.direction = 'h';
  t.replug();
  assert.equal(shape(t.tree(ws2, 'DP-2')), 'h0.7(c,h0.3(b,d))');
});

test('undock-keep-changes: a split Plaid widened to a window\'s frame goes back as it was, and one clamped at home stays so', () => {
  const t = twoDisplays({ settings: { 'undock-keep-changes': true } });
  const [, , ws2, ws3] = t.wss;
  const own = t.tree(ws2, 'DP-2');
  noteAutoRatio(own, 0.8);
  t.unplug();
  const now = t.tree(ws3, 'DP-1');
  t.self.bsp.bspTagGeometry(now, 0, 0, 1000, 500, 0);
  // c's frame is 1000 wide on its 700.
  assert.equal(t.self.bsp.adjustForConstraints(now, null, true, 0, 0, 1000, 500, 0, 0), true);
  assert.equal(now.ratio, 0.95);
  t.replug();
  assert.equal(t.tree(ws2, 'DP-2').ratio, 0.7);
});

test('undock-keep-changes: Spiral\'s orientation on the other display is no change; a later turn by the user is', () => {
  for (const user of [false, true]) {
    const t = twoDisplays({ settings: { 'undock-keep-changes': true } });
    const [, , ws2, ws3] = t.wss;
    t.quiet = true;
    t.unplug();
    const now = t.tree(ws3, 'DP-1');
    now.second.direction = 'h';
    // The retile that shows it.
    t.self.layouts.retileDwindle = () => {};
    t.self.placement.animRetile(ws3, [{ mon: 0, tiled: [t.b, t.c, t.d], layout: 'dwindle', places: true }]);
    if (user) now.direction = 'v';
    t.quiet = false;
    t.replug();
    assert.equal(shape(t.tree(ws2, 'DP-2')), user ? 'v0.7(c,v0.3(b,d))' : DESK);
  }
});

test('undock-keep-changes: a new structure comes back whole', () => {
  const t = twoDisplays({ settings: { 'undock-keep-changes': true } });
  const [, , ws2, ws3] = t.wss;
  t.unplug();
  t.self.monitors.noteShown(ws3, 0);
  t.tree(ws3, 'DP-1', split('v', 0.6, split('h', 0.2, leaf(t.b), leaf(t.c)), leaf(t.d)));
  t.replug();
  assert.equal(shape(t.tree(ws2, 'DP-2')), 'v0.6(h0.2(b,c),d)');
});

test('the first retile on the other display lays the arrangement out, whatever layout that workspace had shown', () => {
  const t = twoDisplays();
  const ws3 = t.wss[3];
  t.self._bspLaidOutAs.set(ws3, 'spiral');
  t.tree(t.wss[2], 'DP-2').ratio = 0.70004;
  t.unplug();
  t.self.bsp.bspLayout = () => {};
  t.self.layouts.retileDwindle(ws3, [t.b, t.c, t.d], 0);
  assert.equal(shape(t.tree(ws3, 'DP-1')), DESK);
  assert.equal(t.tree(ws3, 'DP-1').ratio, 0.70004, 'as it was, not as rounded in the saved shape');
});

test('mutter spreads the windows over two displays: the first keeps the arrangement, all return to theirs', () => {
  const t = desk({ displays: ['DP-1', 'DP-2', 'DP-3'], windows: { a: [1, 'DP-1'], b: [2, 'DP-3'], c: [2, 'DP-3'], d: [2, 'DP-3'] } });
  t.tree(t.wss[2], 'DP-3', split('h', 0.7, leaf(t.c), split('v', 0.3, leaf(t.b), leaf(t.d))));
  t.quiet = true;
  t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-1', c: 'DP-2', d: 'DP-1' });
  const ws3 = t.wss[3];
  assert.deepEqual([t.self._evacGroups.size, t.self._evacGroups.get(ws3).conn], [1, 'DP-1']);
  assert.equal(shape(t.tree(ws3, 'DP-1')), 'v0.3(b,d)');
  assert.deepEqual([t.key(ws3, 'DP-1'), t.key(ws3, 'DP-2')], ['e@1', '3@DP-2']);
  t.self.monitors.noteShown(ws3, 1);
  assert.equal(t.self._evacGroups.get(ws3).shown, null, 'the other display\'s layout is not it');
  t.displays(['DP-1', 'DP-2', 'DP-3'], 'DP-1', { b: 'DP-3', c: 'DP-3', d: 'DP-3' });
  assert.equal(shape(t.tree(t.wss[2], 'DP-3')), DESK);
});

test('undock-keep-changes: a master ratio Plaid clamped goes back as it was, one the user set stays', () => {
  for (const user of [false, true]) {
    const t = twoDisplays({ settings: { 'undock-keep-changes': true } });
    const [, , , ws3] = t.wss;
    t.self._workspaceLayouts.set('2@DP-2', 'master-stack');
    t.self._masterRatios.set('2@DP-2', 0.7);
    t.self._stackRatios.set('2@DP-2', new Map([[0, 2], [1, 1]]));
    t.unplug();
    t.self.monitors.noteShown(ws3, 0);
    // b's frame is still the display's width: the master is widened to it.
    if (!user) t.self.placement.adjustPinnedTree(t.b, ws3);
    if (!user) assert.equal(t.self._masterRatios.get('e@1'), 0.95);
    if (user) t.self._masterRatios.set('e@1', 0.6);
    // A minimum size found after the first layout.
    t.self._observedMinSizes.set(t.d, { w: 450, h: 0 });
    t.self.layouts.clampMasterStackRatios(ws3, [t.b, t.c, t.d], 1000, 0, false, 0);
    assert.equal(+t.self._masterRatios.get('e@1').toFixed(2), 0.55);
    t.replug();
    assert.equal(+t.self._masterRatios.get('2@DP-2').toFixed(2), user ? 0.55 : 0.7);
    assert.deepEqual([...t.self._stackRatios.get('2@DP-2')], [[0, 2], [1, 1]]);
  }
});

test('redock after GNOME removed the emptied workspace: layout and arrangement come back on the renumbered one', () => {
  const t = desk({ windows: { a: [1, 'DP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'], d: [2, 'DP-2'] } });
  t.self._workspaceLayouts.set('2@DP-2', 'master-stack');
  t.self._masterRatios.set('2@DP-2', 0.7);
  t.self._workspaceLayouts.set(3, 'spiral');
  const [, , ws2, ws3] = t.wss;
  t.displays(['DP-1'], 'DP-1');
  t.removeWs(ws2);
  assert.equal(t.wss.indexOf(ws3), 2);
  assert.deepEqual([t.layoutOf(ws3, 'DP-1'), t.self.layouts.getMasterRatio(ws3, 0)], ['master-stack', 0.7], 'still while away');
  t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', d: 'DP-2' });
  assert.deepEqual([t.layoutOf(ws3, 'DP-2'), t.self.layouts.getMasterRatio(ws3, 1)], ['master-stack', 0.7]);
  assert.equal(t.layoutOf(ws3, 'DP-1'), 'spiral', 'its own layout moved with it');
});

for (const own of ['master-stack', 'dwindle']) test(`a save while undocked writes each workspace's own layout (${own}) and no temporary key`, () => {
  const t = twoDisplays();
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  t.self._workspaceLayouts.set(3, own);
  t.self._masterRatios.set('2@DP-2', 0.62);
  t.self._persistedDwindleRaw.set(3, 'h0.2500(l,l)');
  t.unplug();
  t.self.layouts.refreshSavedShape(t.wss[3], t.tree(t.wss[3], 'DP-1'), 0);
  t.self.persistence.savePersistedLayouts();
  assert.deepEqual(t.v['workspace-layouts'], ['1:dwindle', '2:dwindle', `3:${own}`]);
  assert.deepEqual(t.v['workspace-dwindle-trees'].filter(s => s.startsWith('3:')), ['3:h0.2500(l,l)'], 'its saved shape is kept');
  assert.deepEqual(t.v['monitor-workspace-dwindle-trees'], ['DP-2:2:spiral:h0.7000(l,v0.3000(l,l))']);
  assert.equal(JSON.stringify(t.v).includes('e@'), false);
});

test('a save and an unplug where the windows wait on a display that is not the primary', () => {
  const t = desk({ displays: ['DP-1', 'DP-2', 'DP-3'], windows: { a: [1, 'DP-1'], b: [2, 'DP-3'], c: [2, 'DP-3'] } });
  t.tree(t.wss[2], 'DP-3', split('h', 0.7, leaf(t.c), leaf(t.b)));
  t.self._workspaceLayouts.set('2@DP-3', 'dwindle');
  t.self._workspaceLayouts.set('3@DP-2', 'spiral');
  t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2' });
  const ws3 = t.wss[3];
  assert.equal(t.key(ws3, 'DP-2'), 'e@1');
  assert.equal(t.key(ws3, 'DP-1'), 3, 'only the group they are in');
  t.self.persistence.savePersistedLayouts();
  assert.ok(t.v['monitor-workspace-layouts'].includes('DP-2:3:spiral'));
  assert.equal(t.v['monitor-workspace-dwindle-trees'].some(s => s.startsWith('DP-2:')), false);
  // DP-2 goes too: its own saved shapes get no temporary one, and the windows keep theirs again.
  t.displays(['DP-1'], 'DP-1');
  assert.equal([...t.self._persistedDwindleRaw.keys()].some(k => String(k).startsWith('e@')), false);
  assert.notEqual(t.b._ws, ws3);
  assert.equal(shape(t.tree(t.b._ws, 'DP-1')), 'h0.7(c,b)');
  assert.equal(t.self._evacGroups.size, 1, 'the first one ended with its windows');
});

test('the temporary arrangement ends with its last window; the workspace\'s own windows stay by its own rules', () => {
  const t = twoDisplays();
  const [, ws1, ws2, ws3] = t.wss;
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  t.unplug();
  const x = t.open('x', 3, 'DP-1');
  t.self.windows.removeWindow(t.b);
  assert.equal(t.self._evacGroups.size, 1);
  t.c.change_workspace(ws1);
  assert.equal(t.layoutOf(ws3, 'DP-1'), 'spiral', 'd still waits there');
  t.replug();
  assert.equal(t.self._evacGroups.size, 0);
  assert.deepEqual([x._ws, t.layoutOf(ws3, 'DP-1')], [ws3, 'dwindle']);
  assert.deepEqual(t.tempKeys(), []);
  assert.equal(t.c._ws, ws1, 'moved by hand: stays');
  // Alone on the display: no gap where b and c were.
  assert.equal(shape(t.tree(ws2, 'DP-2')), 'd');
});

test('the last window closed, or moved to another workspace or display, ends it at once', () => {
  const leave = {
    closed: (t) => t.self.windows.removeWindow(t.b),
    workspace: (t) => t.b.change_workspace(t.wss[1]),
    display: (t) => t.self.monitors.moveWindowToGroup(t.b, 'DP-2', 'monitor'),
    'workspace removed': (t) => t.removeWs(t.wss[3]),
  };
  for (const [name, f] of Object.entries(leave)) {
    const t = desk({ displays: ['DP-1', 'DP-2', 'DP-3'], windows: { a: [1, 'DP-1'], b: [2, 'DP-3'] } });
    t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-1' });
    assert.equal(t.self._evacGroups.size, 1, name);
    f(t);
    assert.equal(t.self._evacGroups.size, 0, name);
    assert.deepEqual(t.tempKeys(), [], name);
  }
});

test('a window mutter moves later joins the waiting ones and takes its own place on the return', () => {
  for (const keep of [false, true]) {
    const t = twoDisplays({ settings: { 'undock-keep-changes': keep } });
    const [, , ws2, ws3] = t.wss;
    t.self._grabbedWindow = t.d;
    t.unplug();
    assert.equal(shape(t.tree(ws3, 'DP-1')), 'h0.7(c,b)');
    const home = t.self._evacuated.get(t.b).home;
    t.self.monitors.noteShown(ws3, 0);
    t.tree(ws3, 'DP-1').ratio = 0.4;
    t.self._grabbedWindow = null;
    t.self.monitors.regroupWindows('hotplug');
    assert.equal(t.self._evacuated.get(t.d).home, home);
    assert.equal(t.tree(ws3, 'DP-1').ratio, 0.4, 'what is there is not laid out anew');
    // They return in two passes: d is being dragged in the first.
    t.self._grabbedWindow = t.d;
    t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2' });
    t.self._grabbedWindow = null;
    t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', d: 'DP-2' });
    assert.equal(titles(t.self.monitors.getWindowsForGroup(ws2, 1)), 'bcd');
    if (!keep) assert.equal(shape(t.tree(ws2, 'DP-2')), DESK);
    else assert.equal(t.tree(ws2, 'DP-2').first.window, t.c);
  }
});

test('a workspace that has windows of its own keeps its arrangement', () => {
  const t = twoDisplays();
  const ws3 = t.wss[3];
  const x = t.open('x', 3, 'DP-1');
  t.tree(ws3, 'DP-1', leaf(x));
  // A target remembered from an earlier pass is used even when not empty.
  t.self._evacTargets = new Map([['DP-2|2', ws3]]);
  t.unplug();
  assert.equal(t.self._evacGroups.size, 0);
  assert.equal(t.tree(ws3, 'DP-1').first.window, x);
  t.replug();
  assert.equal(shape(t.tree(t.wss[2], 'DP-2')), DESK, 'the display\'s own is still there');
});

test('a lock cycle while undocked changes nothing', () => {
  const t = twoDisplays({ settings: { 'undock-keep-changes': true } });
  const [, , ws2, ws3] = t.wss;
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  t.unplug();
  t.self.monitors.noteShown(ws3, 0);
  t.tree(ws3, 'DP-1').ratio = 0.4;
  t.relock();
  assert.deepEqual([t.key(ws3, 'DP-1'), t.layoutOf(ws3, 'DP-1')], ['e@1', 'spiral']);
  t.replug();
  assert.equal(shape(t.tree(ws2, 'DP-2')), 'h0.4(c,v0.3(b,d))');
  assert.equal(t.layoutOf(ws3, 'DP-1'), 'dwindle');
});

for (const onlyPrimary of [false, true]) {
  test(`the unplugged display was the primary (workspaces on the primary only: ${onlyPrimary}): each workspace keeps its own arrangement`, () => {
    for (const locked of [false, true]) {
      const t = desk({ displays: ['eDP-1', 'DP-1'], primary: 'DP-1', onlyPrimary, nws: 3, settings: { 'undock-keep-changes': true },
        windows: { b: [1, 'DP-1'], c: [1, 'DP-1'], f: [2, 'DP-1'], g: [2, 'DP-1'] } });
      const [, ws1, ws2] = t.wss;
      t.tree(ws1, 'DP-1', split('h', 0.7, leaf(t.b), leaf(t.c)));
      t.tree(ws2, 'DP-1', split('v', 0.2, leaf(t.g), leaf(t.f)));
      t.self._workspaceLayouts.set(2, 'spiral');
      const all = (c) => ({ b: c, c, f: c, g: c });
      if (locked) {
        // The save at the lock re-keys the primary before the pass runs.
        t.displays(['eDP-1'], 'eDP-1', all('eDP-1'), false);
        t.self.monitors.syncKeyedPrimary();
        t.relock();
      } else {
        t.displays(['eDP-1'], 'eDP-1', all('eDP-1'));
      }
      const [x, y] = [t.b._ws, t.f._ws];
      assert.notEqual(x, y);
      assert.deepEqual([shape(t.tree(x, 'eDP-1')), shape(t.tree(y, 'eDP-1'))], ['h0.7(b,c)', 'v0.2(g,f)']);
      assert.deepEqual([t.layoutOf(x, 'eDP-1'), t.layoutOf(y, 'eDP-1')], ['dwindle', 'spiral']);
      assert.equal(t.self._exPrimaries, null);
      // Changed while undocked, then the primary changes again on the return.
      for (const ws of [x, y]) t.self.monitors.noteShown(ws, 0);
      t.tree(x, 'eDP-1').ratio = 0.6;
      t.tree(y, 'eDP-1').ratio = 0.3;
      t.displays(['eDP-1', 'DP-1'], 'DP-1', all('DP-1'));
      assert.deepEqual([t.b._ws, t.f._ws], [ws1, ws2]);
      assert.deepEqual([shape(t.tree(ws1, 'DP-1')), shape(t.tree(ws2, 'DP-1'))], ['h0.6(b,c)', 'v0.3(g,f)']);
      assert.deepEqual([t.layoutOf(ws1, 'DP-1'), t.layoutOf(ws2, 'DP-1')], ['dwindle', 'spiral']);
    }
  });
}

for (const onlyPrimary of [false, true]) for (const keep of [false, true]) {
  test(`the unplugged primary's window order (workspaces on the primary only: ${onlyPrimary}, keep: ${keep})`, () => {
    const t = desk({ displays: ['eDP-1', 'DP-1'], primary: 'DP-1', onlyPrimary, nws: 3,
      settings: { layout: 'master-stack', 'undock-keep-changes': keep },
      windows: { x: [2, 'DP-1'], b: [1, 'DP-1'], c: [1, 'DP-1'], d: [1, 'DP-1'] } });
    const ws1 = t.wss[1];
    t.self._workspaceOrders.set(ws1, [t.d, t.b, t.c]);
    const all = (c) => ({ x: c, b: c, c, d: c });
    t.displays(['eDP-1'], 'eDP-1', all('eDP-1'));
    assert.equal(titles(t.self._workspaceOrders.get(t.b._ws)), 'dbc');
    t.self.monitors.noteShown(t.b._ws, 0);
    t.self._workspaceOrders.set(t.b._ws, [t.c, t.d, t.b]);
    t.displays(['eDP-1', 'DP-1'], 'DP-1', all('DP-1'));
    assert.equal(titles(t.self._workspaceOrders.get(ws1)), keep ? 'cdb' : 'dbc');
  });
}

// eDP-1 with DP-1 (primary) and DP-2; b, c, d on DP-2. Both externals go at
// once and return one after the other: DP-1 first.
for (const user of [false, true]) {
  test(`undock-keep-changes: displays that return one after the other (changed by the user: ${user})`, () => {
    const t = desk({ displays: ['eDP-1', 'DP-1', 'DP-2'], primary: 'DP-1', onlyPrimary: true, nws: 3, settings: { 'undock-keep-changes': true },
      windows: { a: [1, 'DP-1'], b: [1, 'DP-2'], c: [1, 'DP-2'], d: [1, 'DP-2'], z: [1, 'eDP-1'] } });
    const ws1 = t.wss[1];
    t.tree(ws1, 'DP-2', split('h', 0.7, leaf(t.c), split('v', 0.3, leaf(t.b), leaf(t.d))));
    t.self._workspaceLayouts.set('m@DP-2', 'spiral');
    const e = { a: 'eDP-1', b: 'eDP-1', c: 'eDP-1', d: 'eDP-1', z: 'eDP-1' };
    t.displays(['eDP-1'], 'eDP-1', e);
    const wait = t.b._ws;
    t.self.monitors.noteShown(wait, 0);
    if (user) t.tree(wait, 'eDP-1').ratio = 0.4;
    t.displays(['eDP-1', 'DP-1'], 'DP-1', { ...e, a: 'DP-1' });
    assert.ok(t.wss.includes(wait), 'the workspace the waiting windows belong to is not removed');
    t.displays(['eDP-1', 'DP-1', 'DP-2'], 'DP-1', { ...e, a: 'DP-1', b: 'DP-2', c: 'DP-2', d: 'DP-2' });
    assert.equal(shape(t.tree(ws1, 'DP-2')), user ? 'h0.4(c,v0.3(b,d))' : DESK);
    assert.equal(t.layoutOf(ws1, 'DP-2'), 'spiral');
    assert.equal(t.wss.includes(wait), false, 'made for them: gone with the last one');
  });
}

test('the waiting windows\' display stops being the primary and is it again: they are laid out as before', () => {
  const t = desk({ displays: ['eDP-1', 'DP-1', 'DP-2'], primary: 'eDP-1', onlyPrimary: true, nws: 3,
    windows: { b: [1, 'DP-2'], c: [1, 'DP-2'] } });
  t.tree(t.wss[1], 'DP-2', split('h', 0.7, leaf(t.c), leaf(t.b)));
  const e = { b: 'eDP-1', c: 'eDP-1' };
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', e);
  const wait = t.b._ws;
  t.tree(wait, 'eDP-1').ratio = 0.6;
  t.displays(['eDP-1', 'DP-1'], 'DP-1', e);
  const { now } = t.self._evacGroups.get(wait);
  t.self.monitors.noteShown(wait, 0);
  assert.equal(t.self._evacGroups.get(wait).now, now, 'one group with that display\'s own now');
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', e);
  assert.equal(shape(t.tree(wait, 'eDP-1')), 'h0.6(c,b)');
  assert.equal(t.self._evacGroups.get(wait).displaced, false);
});

// b, c, d wait on DP-1 for DP-2 when DP-1 goes as well.
function twice(keep, first, shownAs) {
  const t = desk({ displays: ['eDP-1', 'DP-1', 'DP-2'], primary: 'eDP-1', settings: { 'undock-keep-changes': keep },
    windows: { b: [2, 'DP-2'], c: [2, 'DP-2'], d: [2, 'DP-2'] } });
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  t.self._workspaceLayouts.set('3@DP-1', 'master-stack');
  t.tree(t.wss[2], 'DP-2', split('h', 0.7, leaf(t.c), split('v', 0.3, leaf(t.b), leaf(t.d))));
  t.on = (c) => ({ b: c, c, d: c });
  t.quiet = true;
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', t.on('DP-1'));
  t.w1 = t.b._ws;
  if (shownAs) shownAs(t);
  t.self.monitors.noteShown(t.w1, 1);
  t.quiet = false;
  if (first) first(t);
  t.displays(['eDP-1'], 'eDP-1', t.on('eDP-1'));
  t.w2 = t.b._ws;
  t.self.monitors.noteShown(t.w2, 0);
  return t;
}

for (const keep of [false, true]) {
  test(`two displays unplugged one after the other: the windows go back to the first one (keep: ${keep})`, () => {
    const change = (t) => { t.tree(t.w1, 'DP-1').second.ratio = 0.8; t.self._workspaceLayouts.set('e@1', 'dwindle'); };
    // Both at once; the first one first; the second one first.
    for (const way of ['both', 'DP-2 first', 'DP-1 first']) {
      const t = twice(keep, change);
      const all = ['eDP-1', 'DP-1', 'DP-2'];
      assert.equal(shape(t.tree(t.w2, 'eDP-1')), 'h0.7(c,v0.8(b,d))', 'as they were on DP-1');
      t.tree(t.w2, 'eDP-1').ratio = 0.4;
      if (way === 'DP-2 first') t.displays(['eDP-1', 'DP-2'], 'eDP-1', t.on('DP-2'));
      if (way === 'DP-1 first') {
        t.displays(['eDP-1', 'DP-1'], 'eDP-1', t.on('DP-1'));
        assert.deepEqual([t.b._ws, t.key(t.w1, 'DP-1')], [t.w1, 'e@1'], 'waiting again, by its temporary key');
        assert.equal(shape(t.tree(t.w1, 'DP-1')), keep ? 'h0.4(c,v0.8(b,d))' : 'h0.7(c,v0.8(b,d))');
      }
      t.displays(all, 'eDP-1', t.on('DP-2'));
      assert.equal(t.b._ws, t.wss[2], way);
      assert.equal(shape(t.tree(t.wss[2], 'DP-2')), keep ? 'h0.4(c,v0.8(b,d))' : DESK, way);
      assert.equal(t.layoutOf(t.wss[2], 'DP-2'), keep ? 'dwindle' : 'spiral', way);
      assert.equal(t.layoutOf(t.w1, 'DP-1'), 'master-stack', 'its own again');
      assert.deepEqual([t.self._evacuated.size, t.self._evacGroups.size, t.tempKeys()], [0, 0, []], way);
    }
  });
}

test('two displays unplugged one after the other, the second back without the windows: they still wait for the first', () => {
  const t = twice(false);
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', t.on('eDP-1'));
  assert.deepEqual([t.self._evacuated.get(t.b).conn, t.b._ws], ['DP-2', t.w2]);
  assert.equal(shape(t.tree(t.w2, 'eDP-1')), DESK);
  t.displays(['eDP-1', 'DP-1', 'DP-2'], 'eDP-1', t.on('DP-2'));
  assert.deepEqual([t.b._ws, shape(t.tree(t.wss[2], 'DP-2'))], [t.wss[2], DESK]);
});

test('a workspace inserted before the waiting one moves the arrangement and the way back with it', () => {
  const t = twoDisplays();
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  t.unplug();
  const [, ws1, ws2, ws3] = t.wss;
  // The shell's insertWorkspace(1): append, then every window from there on up.
  t.self.signals._pendingInsert = { pos: 1, before: 4 };
  const ws4 = global.workspace_manager.append_new_workspace();
  t.self.bgApp.scheduleBackgroundAppParkingFix = () => {};
  t.self.signals.onWorkspaceAdded(4);
  for (const w of t.wins) w.change_workspace(t.wss[t.wss.indexOf(w._ws) + 1]);
  assert.deepEqual([t.b._ws, t.key(ws4, 'DP-1'), t.key(ws3, 'DP-1'), t.layoutOf(ws4, 'DP-1')], [ws4, 'e@1', 3, 'spiral']);
  assert.deepEqual([t.a._ws, t.e._ws], [ws2, ws3]);
  t.replug();
  assert.deepEqual([t.b, t.c, t.d].map(w => w._ws), [ws3, ws3, ws3], 'with e, as before');
  assert.equal(shape(t.tree(ws3, 'DP-2')), DESK);
  assert.equal(t.layoutOf(ws3, 'DP-2'), 'spiral');
  assert.equal(ws1.list_windows().length, 0);
});

test('a workspace inserted while a window is still to follow: it joins the others, and the workspace made for them goes in the end', () => {
  const t = desk({ nws: 3, windows: { a: [1, 'DP-1'], e: [2, 'DP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'] } });
  t.self._grabbedWindow = t.c;
  t.displays(['DP-1'], 'DP-1');
  assert.deepEqual([t.b._ws, t.c._ws], [t.wss[3], t.wss[2]]);
  t.self._grabbedWindow = null;
  t.self.signals._pendingInsert = { pos: 1, before: 4 };
  const ws4 = global.workspace_manager.append_new_workspace();
  t.self.bgApp.scheduleBackgroundAppParkingFix = () => {};
  t.self.signals.onWorkspaceAdded(4);
  for (const w of t.wins) w.change_workspace(t.wss[t.wss.indexOf(w._ws) + 1]);
  t.displays(['DP-1'], 'DP-1');
  assert.deepEqual([t.b._ws, t.c._ws, t.wss.length], [ws4, ws4, 5]);
  assert.equal(t.self._evacuated.get(t.c).home, t.self._evacuated.get(t.b).home);
  t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2' });
  assert.deepEqual([t.b._ws, t.c._ws], [t.e._ws, t.e._ws]);
  assert.equal(t.wss.includes(ws4), false);
});

test('undock-keep-changes: what the first of two displays made of the arrangement is no change, also after waiting there again', () => {
  const t = twice(true, null, (t) => { t.tree(t.w1, 'DP-1').second.direction = 'h'; });
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', t.on('DP-1'));
  assert.equal(shape(t.tree(t.w1, 'DP-1')), 'h0.7(c,h0.3(b,d))');
  t.displays(['eDP-1', 'DP-1', 'DP-2'], 'eDP-1', t.on('DP-2'));
  assert.equal(shape(t.tree(t.wss[2], 'DP-2')), DESK);
});

test('an index stand-in named while windows wait there: the arrangement stays theirs', () => {
  const t = desk({ displays: ['#0', 'DP-2'], primary: '#0', windows: { b: [2, 'DP-2'], c: [2, 'DP-2'] } });
  t.displays(['#0'], '#0');
  const wait = t.b._ws;
  t.displays(['DP-1'], 'DP-1');
  assert.deepEqual([t.self._evacGroups.get(wait)?.conn, t.key(wait, 'DP-1')], ['DP-1', 'e@1']);
});

test('two arrangements in one group (fixed now, not when unplugged): the one with most windows', () => {
  const t = desk({ windows: { b: [1, 'DP-2'], c: [2, 'DP-2'], d: [2, 'DP-2'] } });
  t.self._workspaceLayouts.set('1@DP-2', 'master-stack');
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  t.displays(['DP-1'], 'DP-1');
  t.self._mutterSettings = { get_boolean: (k) => k === 'workspaces-only-on-primary' };
  t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', d: 'DP-2' });
  assert.equal(t.layoutOf(t.wss[1], 'DP-2'), 'spiral');
});

test('both workspaces are laid out anew on each trip, and the return is saved', () => {
  const t = twoDisplays();
  const [, , ws2, ws3] = t.wss;
  let seen = [], saves = 0;
  // Laid out by which key (the temporary one, then the workspace's own) and trees.
  t.self.layouts.retileWorkspace = (ws) => { seen.push([t.wss.indexOf(ws), t.key(ws, 'DP-1'), ...['DP-1', 'DP-2'].map(c => shape(t.tree(ws, c)))].join(' ')); };
  t.self.persistence.scheduleSaveLayouts = () => { saves++; };
  t.unplug();
  assert.equal(seen.at(-1), `3 e@1 ${DESK} -`);
  seen = []; saves = 0;
  t.replug();
  assert.equal(seen.filter(s => s.startsWith('2')).at(-1), `2 2 - ${DESK}`);
  assert.equal(seen.filter(s => s.startsWith('3')).at(-1), '3 3 - -');
  assert.ok(saves > 0);
  assert.deepEqual([t.b._ws, ws3.list_windows().length], [ws2, 0]);
});

// eDP-1, DP-1 (primary) and DP-2; b, c wait on DP-1's workspace 3 for DP-2, and
// x is opened beside them. Then DP-1 goes as well.
function joined(back) {
  const t = desk({ displays: ['eDP-1', 'DP-1', 'DP-2'], primary: 'DP-1', nws: 6, windows: { b: [2, 'DP-2'], c: [2, 'DP-2'] } });
  t.self._workspaceLayouts.set('2@DP-2', 'master-stack');
  t.self._masterRatios.set('2@DP-2', 0.7);
  for (const i of [1, 3, 4, 5]) { t.self._workspaceLayouts.set(i, 'spiral'); t.self._masterRatios.set(i, 0.5); }
  t.displays(['eDP-1', 'DP-1'], 'DP-1', { b: 'DP-1', c: 'DP-1' });
  t.wait = t.b._ws;
  t.open('x', t.wss.indexOf(t.wait), 'DP-1');
  t.displays(['eDP-1'], 'eDP-1', { b: 'eDP-1', c: 'eDP-1', x: 'eDP-1' });
  t.displays(['eDP-1', 'DP-1'], 'DP-1', { b: back, c: back, x: 'DP-1' });
  return t;
}

test('a window opened beside the waiting ones goes back to a workspace with its own layout', () => {
  for (const back of ['eDP-1', 'DP-1']) {
    const t = joined(back);
    assert.equal(t.x._ws, t.wait);
    // With the others: by their arrangement again. Alone: by the workspace's.
    assert.equal(t.key(t.wait, 'DP-1'), back === 'DP-1' ? 'e@1' : 3);
    assert.equal(t.layoutOf(t.wait, 'DP-1'), back === 'DP-1' ? 'master-stack' : 'spiral');
    t.displays(['eDP-1', 'DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', x: 'DP-1' });
    assert.deepEqual([t.layoutOf(t.wait, 'DP-1'), t.self._masterRatios.get(3)], ['spiral', 0.5], back);
    assert.deepEqual([t.b._ws, t.layoutOf(t.wss[2], 'DP-2')], [t.wss[2], 'master-stack'], back);
    t.self.persistence.savePersistedLayouts();
    assert.ok(t.v['workspace-layouts'].includes('3:spiral'));
  }
});

test('both displays back at once and the windows put on the second: they wait for none', () => {
  const t = twice(false);
  t.displays(['eDP-1', 'DP-1', 'DP-2'], 'eDP-1', t.on('DP-1'));
  assert.deepEqual([t.self._evacuated.size, t.self._evacGroups.size, t.key(t.w1, 'DP-1')], [0, 0, '3@DP-1']);
});

test('undock-keep-changes: what was changed on the first display counts, whichever window comes first', () => {
  for (const windows of [{ x: [1, 'DP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'] }, { b: [2, 'DP-2'], c: [2, 'DP-2'], x: [1, 'DP-1'] }]) {
    const t = desk({ displays: ['eDP-1', 'DP-1', 'DP-2'], primary: 'DP-1', nws: 6, settings: { 'undock-keep-changes': true }, windows });
    t.displays(['eDP-1', 'DP-1'], 'DP-1', { b: 'DP-1', c: 'DP-1' });
    const w = t.b._ws;
    t.self.monitors.noteShown(w, 1);
    t.x.change_workspace(w);
    t.self._workspaceLayouts.set('e@1', 'master-stack');
    t.displays(['eDP-1'], 'eDP-1', { b: 'eDP-1', c: 'eDP-1', x: 'eDP-1' });
    t.self.monitors.noteShown(t.b._ws, 0);
    t.displays(['eDP-1', 'DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', x: 'DP-1' });
    assert.equal(t.layoutOf(t.b._ws, 'DP-2'), 'master-stack', Object.keys(windows).join(''));
  }
});

// Workspaces on the primary only; b, c wait on eDP-1 for DP-2 (the primary).
// A projector comes as the primary and goes again.
function projector(between = () => {}, nws = 6) {
  const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'DP-2', onlyPrimary: true, nws, windows: { a: [1, 'eDP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'] } });
  t.self._workspaceLayouts.set(2, 'spiral');
  t.tree(t.wss[2], 'DP-2', split('h', 0.7, leaf(t.c), leaf(t.b)));
  t.self._workspaceOrders.set(t.wss[2], [t.c, t.b]);
  const e = { a: 'eDP-1', b: 'eDP-1', c: 'eDP-1' };
  t.displays(['eDP-1'], 'eDP-1', e);
  t.wait = t.b._ws;
  t.settle = () => t.displays(['eDP-1', 'HDMI'], 'HDMI', e);
  t.settle();
  between(t);
  t.displays(['eDP-1'], 'eDP-1', e);
  return t;
}

test('a projector comes and goes: the waiting windows go back to their waiting workspace, then home', () => {
  const t = projector();
  assert.notEqual(t.wait, t.active);
  assert.deepEqual([t.b._ws, t.c._ws, t.self._evacuated.size, t.key(t.wait, 'eDP-1')], [t.wait, t.wait, 2, 'e@1']);
  assert.equal(shape(t.tree(t.wait, 'eDP-1')), 'h0.7(c,b)');
  assert.equal(titles(t.self._workspaceOrders.get(t.wait)), 'cb');
  t.displays(['eDP-1', 'DP-2'], 'DP-2', { a: 'eDP-1', b: 'DP-2', c: 'DP-2' });
  assert.deepEqual([t.b._ws, t.layoutOf(t.wss[2], 'DP-2'), shape(t.tree(t.wss[2], 'DP-2'))], [t.wss[2], 'spiral', 'h0.7(c,b)']);
});

test('a workspace inserted while a projector is the primary: windows and arrangement stay together', () => {
  const t = projector((t) => {
    t.self.signals._pendingInsert = { pos: 1, before: t.wss.length };
    global.workspace_manager.append_new_workspace();
    t.self.bgApp.scheduleBackgroundAppParkingFix = () => {};
    t.self.signals.onWorkspaceAdded(t.wss.length - 1);
    // A later pass does not take the workspace, made for them, for unused.
    t.settle();
  }, 3);
  const at = t.wss[t.wss.indexOf(t.wait) + 1];
  assert.deepEqual([t.b._ws, t.self._windowWorkspaces.get(t.b), t.key(at, 'eDP-1')], [at, at, 'e@1']);
  assert.equal(shape(t.tree(at, 'eDP-1')), 'h0.7(c,b)');
  assert.deepEqual([at._keep, t.wait._keep], [true, false], 'the one held');
});

test('a projector comes and goes while the waiting workspace is the active one', () => {
  const t = projector((t) => { t.active = t.wait; for (const w of t.wins) if (!w._st) w._ws = t.wait; });
  assert.deepEqual([t.b._ws, t.layoutOf(t.wait, 'eDP-1'), shape(t.tree(t.wait, 'eDP-1')), titles(t.self._workspaceOrders.get(t.wait))], [t.wait, 'spiral', 'h0.7(c,b)', 'cba'], 'a, put there by mutter too, comes after them');
});

test('a second pass while the projector is the primary leaves that display\'s own group alone', () => {
  projector((t) => {
    t.self._workspaceLayouts.set('m@eDP-1', 'master-stack');
    t.settle();
    assert.equal(t.layoutOf(t.active, 'eDP-1'), 'master-stack');
  });
});

test('a projector that came and went while locked: the waiting windows are put back as they were', () => {
  const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'DP-2', onlyPrimary: true, nws: 6, windows: { a: [1, 'eDP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'] } });
  t.tree(t.wss[2], 'DP-2', split('h', 0.7, leaf(t.c), leaf(t.b)));
  t.self._workspaceOrders.set(t.wss[2], [t.c, t.b]);
  const e = { a: 'eDP-1', b: 'eDP-1', c: 'eDP-1' };
  t.displays(['eDP-1'], 'eDP-1', e);
  const wait = t.b._ws;
  t.relock(() => {
    t.displays(['eDP-1', 'HDMI'], 'HDMI', e);
    t.displays(['eDP-1'], 'eDP-1', e);
    assert.notEqual(t.b._ws, wait);
  });
  assert.deepEqual([t.b._ws, t.c._ws, shape(t.tree(wait, 'eDP-1')), titles(t.self._workspaceOrders.get(wait))], [wait, wait, 'h0.7(c,b)', 'cb']);
});

test('a display that flickers (back and gone within the settling time) moves nothing', () => {
  for (const back of ['DP-2', 'eDP-1']) {
    // DP-2 back as the second display, or as the primary.
    const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'eDP-1', onlyPrimary: true, dynamic: true, nws: 6, windows: { a: [1, 'eDP-1'], z: [4, 'eDP-1'], b: [1, 'DP-2'], c: [1, 'DP-2'] } });
    t.tree(t.active, 'DP-2', split('h', 0.7, leaf(t.c), leaf(t.b)));
    const e = { a: 'eDP-1', z: 'eDP-1', b: 'eDP-1', c: 'eDP-1' }, home = { ...e, b: 'DP-2', c: 'DP-2' };
    t.displays(['eDP-1'], 'eDP-1', e);
    const wait = t.b._ws;
    assert.notEqual(wait, t.active);
    t.displays(['eDP-1', 'DP-2'], back, home, false);
    t.displays(['eDP-1'], 'eDP-1', e);
    assert.deepEqual([t.b._ws, t.self._windowWorkspaces.get(t.b), t.key(wait, 'eDP-1'), shape(t.tree(wait, 'eDP-1'))], [wait, wait, 'e@1', 'h0.7(c,b)'], back);
    t.displays(['eDP-1', 'DP-2'], 'eDP-1', home);
    assert.equal(shape(t.tree(t.active, 'DP-2')), 'h0.7(c,b)');
  }
});

test('a flicker of their display as a projector comes: the waiting windows keep their waiting workspace', () => {
  const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'eDP-1', onlyPrimary: true, nws: 3, windows: { a: [1, 'eDP-1'], z: [2, 'eDP-1'], b: [1, 'DP-2'], c: [1, 'DP-2'] } });
  const e = { a: 'eDP-1', z: 'eDP-1', b: 'eDP-1', c: 'eDP-1' };
  t.displays(['eDP-1'], 'eDP-1', e);
  const wait = t.b._ws;
  assert.ok(t.self._createdEvacTargets.has(wait));
  t.displays(['eDP-1', 'DP-2'], 'eDP-1', { ...e, b: 'DP-2', c: 'DP-2' }, false);
  t.displays(['eDP-1', 'HDMI'], 'HDMI', e);
  assert.deepEqual([t.self._windowWorkspaces.get(t.b), t.wss.includes(wait)], [wait, true]);
  t.displays(['eDP-1'], 'eDP-1', e);
  assert.deepEqual([t.b._ws, t.key(wait, 'eDP-1')], [wait, 'e@1']);
});

test('undock-keep-changes: ratios minimum sizes changed on the waiting workspace do not come along with the user\'s changes', () => {
  for (const hdmi of [false, true]) {
    const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'DP-2', onlyPrimary: true, nws: 6, settings: { 'undock-keep-changes': true }, windows: { a: [1, 'eDP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'], d: [2, 'DP-2'] } });
    const own = t.tree(t.wss[2], 'DP-2', split('h', 0.6, leaf(t.c), split('v', 0.3, leaf(t.b), leaf(t.d))));
    // Widened at home: that is what home looked like.
    own.ratio = 0.7;
    noteAutoRatio(own, 0.6);
    const e = { a: 'eDP-1', b: 'eDP-1', c: 'eDP-1', d: 'eDP-1' };
    t.displays(['eDP-1'], 'eDP-1', e);
    const wait = t.b._ws, now = t.tree(wait, 'eDP-1');
    now.ratio = 0.9;
    noteAutoRatio(now, 0.7);
    if (hdmi) {
      t.displays(['eDP-1', 'HDMI'], 'HDMI', e);
      t.displays(['eDP-1'], 'eDP-1', e);
      assert.equal(t.tree(wait, 'eDP-1').ratio, 0.9);
    }
    t.tree(wait, 'eDP-1').second.ratio = 0.8;
    t.displays(['eDP-1', 'DP-2'], 'DP-2', { ...e, b: 'DP-2', c: 'DP-2', d: 'DP-2' });
    assert.equal(shape(t.tree(t.wss[2], 'DP-2')), 'h0.7(c,v0.8(b,d))', `projector: ${hdmi}`);
  }
});

test('undock-keep-changes: two displays return before the next layout: nothing is lost', () => {
  const t = twice(true);
  t.tree(t.w2, 'eDP-1').ratio = 0.4;
  t.laidOut();
  t.quiet = true;
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', t.on('DP-1'));
  t.displays(['eDP-1', 'DP-1', 'DP-2'], 'eDP-1', t.on('DP-2'));
  assert.equal(t.tree(t.wss[2], 'DP-2').ratio, 0.4);
});

test('Plaid switched on again holds the waiting workspace again', () => {
  const t = twoDisplays();
  t.unplug();
  t.b._ws._keep = false;
  t.relock();
  assert.equal(t.b._ws._keep, true);
});

test('a projector is replaced by the display they wait for, their workspace gone: they stay on the one they waited on', () => {
  const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'DP-2', onlyPrimary: true, nws: 6, windows: { a: [1, 'eDP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'] } });
  const e = { a: 'eDP-1', b: 'eDP-1', c: 'eDP-1' };
  t.displays(['eDP-1'], 'eDP-1', e);
  const wait = t.b._ws;
  t.tree(wait, 'eDP-1', split('v', 0.3, leaf(t.c), leaf(t.b)));
  t.displays(['eDP-1', 'HDMI'], 'HDMI', e);
  t.removeWs(t.wss[2]);
  t.displays(['eDP-1', 'DP-2'], 'DP-2', { a: 'eDP-1', b: 'DP-2', c: 'DP-2' });
  assert.deepEqual([t.b._ws, t.self._windowWorkspaces.get(t.b)], [wait, wait]);
  assert.deepEqual(['b', 'c'].map(w => t.self._workspaceOrders.get(wait).includes(t[w])), [true, true]);
});

test('a waiting display that turned fixed goes and returns: its own arrangement, the waiting windows in it', () => {
  const t = desk({ displays: ['DP-1', 'DP-2'], primary: 'DP-1', onlyPrimary: true, nws: 6, windows: { b: [2, 'DP-2'], c: [2, 'DP-2'], y: [1, 'DP-1'] } });
  t.displays(['DP-1'], 'DP-1');
  const on = (c) => ({ b: c, c, y: c });
  t.displays(['DP-1', 'HDMI'], 'HDMI', on('DP-1'));
  t.tree(t.active, 'DP-1', split('v', 0.6, leaf(t.y), split('h', 0.2, leaf(t.c), leaf(t.b))));
  t.displays(['HDMI'], 'HDMI', on('HDMI'));
  t.displays(['DP-1', 'HDMI'], 'HDMI', on('DP-1'));
  assert.equal(shape(t.tree(t.active, 'DP-1')), 'v0.6(y,h0.2(c,b))');
});

test('undock-keep-changes: a change taken back on the first display, after waiting there again, is none', () => {
  const t = twice(true, (t) => { t.self._workspaceLayouts.set('e@1', 'dwindle'); });
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', t.on('DP-1'));
  assert.equal(t.layoutOf(t.w1, 'DP-1'), 'dwindle');
  t.self._workspaceLayouts.set('e@1', 'spiral');
  t.displays(['eDP-1', 'DP-1', 'DP-2'], 'eDP-1', t.on('DP-2'));
  assert.equal(t.layoutOf(t.wss[2], 'DP-2'), 'spiral');
});

test('a window the user moves or shows on every workspace on the primary itself is followed as ever', () => {
  const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'DP-2', onlyPrimary: true, nws: 6, windows: { b: [2, 'DP-2'], c: [2, 'DP-2'] } });
  t.displays(['eDP-1'], 'eDP-1', { b: 'eDP-1', c: 'eDP-1' });
  t.b.change_workspace(t.wss[4]);
  assert.deepEqual([t.self._evacuated.has(t.b), t.self._windowWorkspaces.get(t.b)], [false, t.wss[4]]);
  t.c._st = true;
  t.self.windows.onWorkspaceChanged(t.c);
  assert.equal(t.self._windowWorkspaces.get(t.c), t.active);
});

test('undock-keep-changes: switched to workspaces on the primary only while windows wait: that display\'s own arrangement is no change', () => {
  const t = desk({ displays: ['DP-1', 'DP-2', 'DP-3'], windows: { b: [2, 'DP-3'], c: [2, 'DP-3'] }, settings: { 'undock-keep-changes': true } });
  t.tree(t.wss[2], 'DP-3', split('h', 0.7, leaf(t.b), leaf(t.c)));
  t.self._workspaceLayouts.set('2@DP-3', 'spiral');
  t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2' });
  t.self.monitors.noteShown(t.b._ws, 1);
  t.self._mutterSettings = { get_boolean: (k) => k === 'workspaces-only-on-primary' };
  t.self.monitors.invalidate();
  // Laid out there with that display's own layout.
  t.self._workspaceLayouts.set('m@DP-2', 'master-stack');
  assert.equal(t.layoutOf(t.b._ws, 'DP-2'), 'master-stack');
  t.self.monitors.noteShown(t.b._ws, 1);
  t.displays(['DP-1', 'DP-2', 'DP-3'], 'DP-1', { b: 'DP-3', c: 'DP-3' });
  assert.deepEqual([t.layoutOf(t.wss[2], 'DP-3'), shape(t.tree(t.wss[2], 'DP-3'))], ['spiral', 'h0.7(b,c)']);
});

test('a workspace windows are to go back to is neither removed nor used for others', () => {
  const t = desk({ displays: ['eDP-1', 'DP-1', 'DP-2'], primary: 'eDP-1', nws: 3, windows: { a: [1, 'eDP-1'], b: [2, 'DP-2'], x: [1, 'DP-1'] } });
  // b waits on a workspace made for it, for DP-2; then DP-1, where it waits, goes.
  t.displays(['eDP-1', 'DP-1'], 'eDP-1', { b: 'DP-1' });
  const made = t.b._ws;
  assert.ok(t.self._createdEvacTargets.has(made) || t.wss.indexOf(made) >= 1);
  t.displays(['eDP-1'], 'eDP-1', { b: 'eDP-1', x: 'eDP-1' });
  assert.equal(t.wss.includes(made), true);
  assert.notEqual(t.b._ws, t.x._ws);
  assert.equal([t.b, t.x].some(w => [made, t.wss[2]].includes(w._ws)), false);
  t.displays(['eDP-1', 'DP-1', 'DP-2'], 'eDP-1', { b: 'DP-2', x: 'DP-1' });
  assert.deepEqual([t.b._ws, t.x._ws, t.wss.length], [t.wss[2], t.wss[1], 3]);
});

test('Spiral keeps its directions when its display only changes place', () => {
  const t = twoDisplays();
  const tree = t.tree(t.wss[2], 'DP-2');
  assert.equal(t.self.bsp.orientSignature(tree, { x: 0, y: 0, w: 10, h: 5 }), t.self.bsp.orientSignature(tree, { x: 1000, y: 7, w: 10, h: 5 }));
  assert.notEqual(t.self.bsp.orientSignature(tree, { x: 0, y: 0, w: 10, h: 5 }), t.self.bsp.orientSignature(tree, { x: 0, y: 0, w: 5, h: 10 }));
});

// GNOME's defaults: dynamic workspaces, workspaces on the primary only. alive:
// the shell's keepWorkspaceAlive holds the waiting workspace (without it the
// arrangement survives all the same).
for (const alive of [true, false]) {
  const defaults = (opts) => {
    const t = desk({ onlyPrimary: true, dynamic: true, ...opts });
    if (!alive) Main.wm.keepWorkspaceAlive = () => {};
    return t;
  };

  for (const locked of [false, true]) for (const keep of [false, true]) {
    test(`GNOME's defaults: the arrangement comes back (kept alive: ${alive}, redocked at the lock screen: ${locked}, keep: ${keep})`, () => {
      for (const change of [false, true]) {
        // DP-2's windows are from two workspaces and wait on two; z is on a later one.
        const t = defaults({ nws: 5, settings: { 'undock-keep-changes': keep },
          windows: { a: [1, 'DP-1'], z: [4, 'DP-1'], b: [1, 'DP-2'], c: [1, 'DP-2'], d: [2, 'DP-2'], g: [2, 'DP-2'], y: [2, 'DP-1'] } });
        t.self._workspaceLayouts.set('m@DP-2', 'master-stack');
        t.self._masterRatios.set('m@DP-2', 0.7);
        t.displays(['DP-1'], 'DP-1');
        const wait = t.d._ws;
        assert.deepEqual([t.d._ws === t.g._ws, t.b._ws === t.c._ws, t.b._ws === wait], [true, true, false]);
        if (change) {
          t.self._masterRatios.set(t.key(wait, 'DP-1'), 0.4);
          t.self._workspaceOrders.get(wait).reverse();
        }
        const back = () => t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', d: 'DP-2', g: 'DP-2' });
        if (locked) t.relock(back); else back();
        const ws = t.active;
        assert.equal(t.layoutOf(ws, 'DP-2'), 'master-stack');
        assert.equal(t.self._masterRatios.get('m@DP-2'), keep && change ? 0.4 : 0.7);
        const order = titles(t.self.monitors.groupOrder(ws, 'DP-2'));
        assert.equal(order, keep && change ? 'bcgd' : 'bcdg');
        assert.deepEqual([t.self._evacuated.size, t.self._evacGroups.size, t.tempKeys()], [0, 0, []]);
        assert.equal(t.wss.some((w, i) => i > 0 && w._keep), false, 'no workspace held for longer');
      }
    });
  }

  for (const how of ['plain', 'locked meanwhile', 'dragged', 'animated']) {
    test(`GNOME's defaults: a projector comes and goes while windows wait (kept alive: ${alive}, ${how})`, () => {
      const t = defaults({ displays: ['eDP-1', 'DP-2'], primary: 'DP-2', nws: 5, windows: { a: [1, 'DP-2'], z: [4, 'DP-2'], b: [2, 'DP-2'], c: [2, 'DP-2'] } });
      t.self._workspaceLayouts.set(2, 'spiral');
      t.tree(t.wss[2], 'DP-2', split('h', 0.7, leaf(t.c), leaf(t.b)));
      t.self._workspaceOrders.set(t.wss[2], [t.c, t.b]);
      const e = { a: 'eDP-1', z: 'eDP-1', b: 'eDP-1', c: 'eDP-1' };
      t.displays(['eDP-1'], 'eDP-1', e);
      const wait = t.b._ws;
      t.displays(['eDP-1', 'HDMI'], 'HDMI', e);
      if (how === 'locked meanwhile') t.relock();
      if (how === 'dragged') t.self.monitors.grabBegan(t.b);
      if (how === 'animated') t.b._plaidTickSent = { at: Date.now(), run: 1, sentAt: ['0,0'], end: [0, 0, 500, 500] };
      t.displays(['eDP-1'], 'eDP-1', e);
      if (how === 'dragged') t.self.monitors.regroupAfterGrab(t.b);
      for (const w of [t.b, t.c]) {
        assert.equal(t.self._windowWorkspaces.get(w), w._ws, `${w._title}: one workspace for mutter and Plaid`);
        assert.ok(t.wss.includes(w._ws), 'and one that exists');
      }
      if (how === 'dragged') return;
      if (alive) {
        assert.deepEqual([t.b._ws, t.c._ws, t.layoutOf(wait, 'eDP-1'), shape(t.tree(wait, 'eDP-1'))], [wait, wait, 'spiral', 'h0.7(c,b)']);
        assert.equal(titles(t.self._workspaceOrders.get(wait)), 'cb');
      }
      t.b._plaidTickSent = null;
      t.displays(['eDP-1', 'DP-2'], 'DP-2', { a: 'DP-2', z: 'DP-2', b: 'DP-2', c: 'DP-2' });
      const ws = t.b._ws;
      assert.equal(t.c._ws, ws);
      if (alive) assert.deepEqual([t.layoutOf(ws, 'DP-2'), shape(t.tree(ws, 'DP-2'))], ['spiral', 'h0.7(c,b)']);
      assert.deepEqual([t.self._evacuated.size, t.self._evacGroups.size, t.tempKeys()], [0, 0, []]);
    });
  }

  for (const first of [false, true]) {
    test(`GNOME's defaults: one display replaced by another in one pass (kept alive: ${alive}, the returning window older: ${first})`, () => {
      const windows = first ? { a: [1, 'eDP-1'], v: [1, 'HOME'], q: [1, 'OFFICE'], p: [1, 'OFFICE'] } : { a: [1, 'eDP-1'], q: [1, 'OFFICE'], p: [1, 'OFFICE'], v: [1, 'HOME'] };
      const t = defaults({ displays: ['eDP-1', 'HOME', 'OFFICE'], primary: 'eDP-1', nws: 3, windows });
      t.self._workspaceLayouts.set('m@HOME', 'master-stack');
      t.self._workspaceLayouts.set('m@OFFICE', 'spiral');
      t.tree(t.active, 'OFFICE', split('v', 0.7, leaf(t.q), leaf(t.p)));
      t.displays(['eDP-1', 'OFFICE'], 'eDP-1', { v: 'eDP-1' });
      t.displays(['eDP-1', 'HOME'], 'eDP-1', { v: 'HOME', q: 'eDP-1', p: 'eDP-1' });
      const wait = t.q._ws;
      assert.deepEqual([t.layoutOf(wait, 'eDP-1'), shape(t.tree(wait, 'eDP-1'))], ['spiral', 'v0.7(q,p)']);
      assert.equal(t.layoutOf(t.active, 'HOME'), 'master-stack');
      t.displays(['eDP-1', 'OFFICE'], 'eDP-1', { v: 'eDP-1', q: 'OFFICE', p: 'OFFICE' });
      assert.deepEqual([t.layoutOf(t.active, 'OFFICE'), shape(t.tree(t.active, 'OFFICE'))], ['spiral', 'v0.7(q,p)']);
    });
  }
}

test('undock-keep-changes: waiting in another display\'s fixed group on the way is no change', () => {
  // b, c wait on DP-1 for DP-2; HDMI makes DP-1's group a fixed one; DP-1 goes
  // and returns as the primary; DP-2 returns.
  const t = desk({ displays: ['DP-1', 'DP-2'], primary: 'DP-1', onlyPrimary: true, nws: 6, settings: { 'undock-keep-changes': true },
    windows: { b: [2, 'DP-2'], c: [2, 'DP-2'], y: [1, 'DP-1'] } });
  t.tree(t.wss[1], 'DP-2', split('v', 0.24, leaf(t.c), leaf(t.b)));
  const on = (c) => ({ b: c, c, y: c });
  t.displays(['DP-1'], 'DP-1');
  t.displays(['DP-1', 'HDMI'], 'HDMI', on('DP-1'));
  t.tree(t.active, 'DP-1', split('h', 0.5, leaf(t.y), split('h', 0.5, leaf(t.b), leaf(t.c))));
  t.displays(['HDMI'], 'HDMI', on('HDMI'));
  t.displays(['DP-1'], 'DP-1', on('DP-1'));
  t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', y: 'DP-1' });
  assert.equal(shape(t.tree(t.wss[1], 'DP-2')), 'v0.24(c,b)');
});

test('locked while a projector is the primary: the waiting windows keep their waiting workspace', () => {
  const t = projector((t) => {
    t.relock();
    assert.deepEqual([t.self._windowWorkspaces.get(t.b), t.self._windowWSIndices.get(t.b)], [t.wait, t.wss.indexOf(t.wait)]);
  });
  assert.equal(shape(t.tree(t.wait, 'eDP-1')), 'h0.7(c,b)');
});

test('the arrangement is not read while the displays change', () => {
  const t = twoDisplays();
  t.unplug();
  const rec = [...t.self._evacGroups.values()][0], ws = t.b._ws;
  for (const flag of ['_monitorsSettling', '_regroupId']) {
    const { now } = rec;
    t.self[flag] = 1;
    t.self.monitors.noteShown(ws, 0);
    assert.equal(rec.now, now, flag);
    t.self[flag] = 0;
    t.self.monitors.noteShown(ws, 0);
    assert.notEqual(rec.now, now);
  }
});

test('Plaid switched off releases the waiting workspace; a lock does not', () => {
  for (const locked of [false, true]) {
    const t = twoDisplays();
    t.unplug();
    const wait = t.b._ws;
    assert.equal(wait._keep, true);
    Main.sessionMode.isLocked = locked;
    try { t.self.monitors.destroy(); } finally { Main.sessionMode.isLocked = false; }
    assert.equal(wait._keep, locked);
  }
});

test('a drag across the replug: the next unplug takes the arrangement of then, not the first one', () => {
  const t = twoDisplays();
  t.unplug();
  t.self._grabbedWindow = t.d;
  t.replug();
  t.tree(t.wss[2], 'DP-2').ratio = 0.35;
  t.unplug();
  assert.equal(t.self._evacuated.get(t.b).home.tree.ratio, 0.35);
});

test('the waiting group\'s saved shape outlives a save\'s re-read and a lock', () => {
  const t = twoDisplays();
  t.unplug();
  const saved = () => t.self._persistedDwindleByIndex.get('e@1')?.ratio;
  assert.equal(saved(), 0.7);
  const src = readFileSync(new URL('../../extensions/modules/signals.js', import.meta.url), 'utf8');
  const body = /changed::\$\{key\}`, \(\) => \{([\s\S]*?)\n {12}\}\);/.exec(src)[1];
  new Function(body).call({ core: t.self });
  assert.equal(saved(), 0.7);
  t.relock();
  assert.equal(saved(), 0.7);
});

test('the last waiting window closed leaves no leaf behind', () => {
  const t = desk({ windows: { b: [2, 'DP-2'] } });
  t.self._workspaceLayouts.set(3, 'master-stack');
  t.displays(['DP-1'], 'DP-1');
  assert.equal(shape(t.tree(t.wss[3], 'DP-1')), 'b');
  t.self.windows.removeWindow(t.b);
  assert.equal(shape(t.tree(t.wss[3], 'DP-1')), '-');
});

test('docked with the lid closed: the laptop\'s display goes as the other returns, and the windows go home', () => {
  const t = desk({ displays: ['DP-1'], windows: { b: [1, 'DP-1'], c: [1, 'DP-1'] }, nws: 3 });
  const ws1 = t.wss[1];
  t.tree(ws1, 'DP-1', split('h', 0.7, leaf(t.b), leaf(t.c)));
  t.displays(['eDP-1'], 'eDP-1', { b: 'eDP-1', c: 'eDP-1' });
  assert.notEqual(t.b._ws, ws1);
  t.displays(['DP-1'], 'DP-1', { b: 'DP-1', c: 'DP-1' });
  assert.deepEqual([t.b._ws, t.c._ws], [ws1, ws1]);
  assert.equal(shape(t.tree(ws1, 'DP-1')), 'h0.7(b,c)');
  assert.deepEqual([t.self._evacuated.size, t.self._evacGroups.size], [0, 0]);
});

for (const keep of [false, true]) {
  test(`a fixed display's windows wait on one workspace per home workspace and make one arrangement again (keep: ${keep})`, () => {
    const t = desk({ onlyPrimary: true, settings: { 'undock-keep-changes': keep }, nws: 5,
      windows: { a: [1, 'DP-1'], b: [1, 'DP-2'], c: [2, 'DP-2'], d: [1, 'DP-2'], g: [2, 'DP-2'] } });
    const [, ws1, ws2, ws3, ws4] = t.wss;
    t.tree(ws1, 'DP-2', split('h', 0.7, split('v', 0.6, leaf(t.b), leaf(t.c)), split('v', 0.3, leaf(t.d), leaf(t.g))));
    t.self._workspaceLayouts.set('m@DP-2', 'spiral');
    t.displays(['DP-1'], 'DP-1');
    assert.deepEqual([shape(t.tree(ws3, 'DP-1')), shape(t.tree(ws4, 'DP-1'))], ['h0.7(b,d)', 'h0.7(c,g)']);
    assert.deepEqual([t.key(ws3, 'DP-1'), t.key(ws4, 'DP-1')], ['e@1', 'e@2']);
    assert.deepEqual([t.layoutOf(ws3, 'DP-1'), t.layoutOf(ws4, 'DP-1')], ['spiral', 'spiral']);
    for (const ws of [ws3, ws4]) t.self.monitors.noteShown(ws, 0);
    t.tree(ws3, 'DP-1').ratio = 0.4;
    t.self.bsp.bspSwapWindows(t.tree(ws4, 'DP-1'), t.c, t.g);
    t.self._workspaceOrders.set(ws4, [t.g, t.c]);
    t.displays(['DP-1', 'DP-2'], 'DP-1', { b: 'DP-2', c: 'DP-2', d: 'DP-2', g: 'DP-2' });
    const back = shape(t.tree(ws1, 'DP-2'));
    if (keep) assert.match(back, /^h0\.[47]\(v0\.6\(b,g\),v0\.3\(d,c\)\)$/);
    else assert.equal(back, 'h0.7(v0.6(b,c),v0.3(d,g))');
    assert.deepEqual([t.b, t.c, t.d, t.g].map(w => t.self._windowWorkspaces.get(w)), [ws1, ws2, ws1, ws2], 'home orders');
    assert.equal(titles(t.self.monitors.groupOrder(ws1, 'DP-2')), keep ? 'bgdc' : 'bcdg');
  });
}

test('Spiral: the display comes back with the directions it had, not re-oriented', () => {
  const t = twoDisplays();
  const ws2 = t.wss[2];
  t.self._workspaceLayouts.set('2@DP-2', 'spiral');
  // c's side is 300 wide and 500 high: a fresh orientation would stack it.
  t.tree(ws2, 'DP-2', split('h', 0.3, split('h', 0.5, leaf(t.c), leaf(t.b)), leaf(t.d)));
  t.unplug();
  t.replug();
  const tree = t.tree(ws2, 'DP-2');
  t.self.bsp.orientLive(tree, t.self.geometry.outsideArea(ws2.get_work_area_for_monitor(1)), 0, ws2, 1);
  assert.equal(shape(tree), 'h0.3(h0.5(c,b),d)');
});

test('the next retile of the returned group restores no older saved ratios', () => {
  const t = twoDisplays({ settings: { 'undock-keep-changes': true } });
  const [, , ws2, ws3] = t.wss;
  t.unplug();
  t.self.monitors.noteShown(ws3, 0);
  t.tree(ws3, 'DP-1').ratio = 0.4;
  t.replug();
  t.self.bsp.bspLayout = () => {};
  t.self._persistedDwindleByIndex.set('2@DP-2', { type: 'split', direction: 'h', ratio: 0.9, first: { type: 'leaf' },
    second: { type: 'split', direction: 'v', ratio: 0.3, first: { type: 'leaf' }, second: { type: 'leaf' } } });
  t.self.layouts.retileDwindle(ws2, [t.b, t.c, t.d], 1);
  assert.equal(shape(t.tree(ws2, 'DP-2')), 'h0.4(c,v0.3(b,d))');
});

// --- arrangement.js ---
const P = (title, id) => ({ _title: title, get_id: () => id });
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((n, i) => P(n, i + 1));

test('prunedTree: a gone window closes up without its parent\'s pin; the original is untouched', () => {
  const t = split('h', 0.7, leaf(A), { ...split('v', 0.3, leaf(B), split('h', 0.6, leaf(C), leaf(D))), pinned: true });
  t.second.second.pinned = true;
  assert.equal(shape(prunedTree(t, w => w !== B)), 'h0.7(a,h0.6(c,d))');
  assert.equal(shape(prunedTree(t, w => w !== D)), 'h0.7(a,V0.3(b,c))');
  assert.equal(prunedTree(t, () => false), null);
  assert.equal(shape(t), 'h0.7(a,V0.3(b,H0.6(c,d)))');
});

test('mergedOrder: the moved windows trade the places they held; strangers are ignored', () => {
  assert.equal(titles(mergedOrder([A, B, C, D], [D, P('x', 9), B])), 'adcb');
  assert.equal(titles(mergedOrder([A, B], [])), 'ab');
});

const homeOf = (tree, order, layout = 'dwindle') => ({ layout, master: null, stack: null, tree, order });

test('carriedBack: some windows still away: the rest are written into the display\'s tree, rearranged ones in reading order', () => {
  const home = homeOf(split('h', 0.7, split('v', 0.6, leaf(A), leaf(B)), split('v', 0.3, leaf(C), leaf(D))), [A, B, C, D]);
  // a, b and d are back; b and d were put together: the splits no longer divide them alike.
  const now = homeOf(split('h', 0.2, leaf(A), split('v', 0.9, leaf(D), leaf(B))), [A, D, B]);
  const r = carriedBack(home, [{ now, shown: null }], new Set([A, B, C, D]));
  assert.equal(shape(r.tree), 'h0.7(v0.6(a,d),v0.3(c,b))');
  assert.equal(titles(r.order), 'adcb');
  assert.equal(shape(home.tree), 'h0.7(v0.6(a,b),v0.3(c,d))', 'home itself is not written');
});

test('carriedBack: a window closed meanwhile does not hold up a new structure', () => {
  const home = homeOf(split('h', 0.7, split('v', 0.6, leaf(A), leaf(B)), split('v', 0.3, leaf(C), leaf(D))), [A, B, C, D]);
  const now = homeOf(split('v', 0.5, split('h', 0.2, leaf(A), leaf(C)), leaf(B)), [A, B, C]);
  assert.equal(shape(carriedBack(home, [{ now, shown: null }], new Set([A, B, C])).tree), 'v0.5(h0.2(a,c),b)');
});

test('carriedBack: windows opened there meanwhile are left out; a changed value beats an unchanged one', () => {
  const X = P('x', 9);
  const home = homeOf(split('h', 0.7, leaf(A), leaf(B)), [A, B]);
  const now = homeOf(split('h', 0.7, leaf(A), split('v', 0.5, leaf(B), leaf(X))), [A, B, X]);
  assert.equal(shape(carriedBack(home, [{ now, shown: null }], new Set([A, B])).tree), 'h0.7(a,b)');
  const weights = (m) => ({ now: { ...homeOf(null, [A]), stack: new Map(m) }, shown: { ...homeOf(null, [A]), stack: new Map([[0, 1]]) } });
  const own = { ...home, stack: new Map([[0, 3]]) };
  assert.deepEqual([...carriedBack(own, [weights([[0, 2]])], new Set([A])).stack], [[0, 2]]);
  assert.deepEqual([...carriedBack(own, [weights([[0, 1]])], new Set([A])).stack], [[0, 3]]);
  const pinned = homeOf({ ...split('h', 0.7, leaf(A), leaf(B)), pinned: true }, [A, B]);
  assert.equal(shape(carriedBack(home, [{ now: pinned, shown: null }], new Set([A, B])).tree), 'H0.7(a,b)', 'a pin is a change');
  const wide = { now: { ...homeOf(null, [A]), master: 0.5 }, shown: { ...homeOf(null, [A]), master: 0.5 } };
  const user = { now: { ...homeOf(null, [B]), master: 0.6 }, shown: { ...homeOf(null, [B]), master: 0.5 } };
  assert.equal(carriedBack({ ...home, master: 0.55 }, [wide, user], new Set([A, B])).master, 0.6);
  assert.equal(carriedBack({ ...home, master: 0.55 }, [wide], new Set([A, B])).master, 0.55);
});

test('noteAutoRatio: a chain of clamps remembers the first ratio; a change by the user in between starts anew', () => {
  const home = homeOf(split('h', 0.7, leaf(A), leaf(B)), [A, B]);
  const back = (t) => carriedBack(home, [{ now: homeOf(t, [A, B]), shown: null }], new Set([A, B])).tree.ratio;
  const set = (t, r) => { const b = t.ratio; t.ratio = r; noteAutoRatio(t, b); };
  const t = split('h', 0.7, leaf(A), leaf(B));
  set(t, 0.6);
  set(t, 0.5);
  assert.equal(back(t), 0.7);
  t.ratio = 0.4;
  set(t, 0.45);
  assert.equal(back(t), 0.4, 'what the user chose, not what fitted');
});

test('undock-keep-changes is off by default and has its switch', () => {
  const read = (p) => readFileSync(new URL(`../../extensions/${p}`, import.meta.url), 'utf8');
  assert.match(read('schemas/org.gnome.shell.extensions.plaid.gschema.xml'), /<key name="undock-keep-changes" type="b">\s*<default>false<\/default>/);
  assert.match(read('prefs.js'), /_addSwitchRow\(group, settings, 'undock-keep-changes'/);
});

// The user moves a waiting window: it stays where it is put.
const three = (opts = {}) => {
  const t = desk({ displays: ['DP-1', 'HDMI', 'DP-2'], onlyPrimary: true, dynamic: true, windows: { a: [1, 'DP-1'], z: [2, 'DP-1'], b: [1, 'DP-2'], c: [1, 'DP-2'], d: [1, 'DP-2'] }, ...opts });
  t.tree(t.wss[1], 'DP-2', split('h', 0.7, leaf(t.c), split('v', 0.3, leaf(t.b), leaf(t.d))));
  t.two = ['DP-1', 'HDMI'];
  t.displays(t.two, 'DP-1', { b: 'DP-1', c: 'DP-1', d: 'DP-1' });
  t.wait = t.b._ws;
  return t;
};
for (const how of ['keyMove', 'drag']) for (const then of ['displays', 'relock', 'toggle']) for (const onlyPrimary of [true, false]) {
  test(`moved by the user to another display and back (${how}), then ${then}, primary only ${onlyPrimary}: it stays`, () => {
    const t = three({ onlyPrimary });
    const to = t.wss[1];
    t[how](t.b, 'HDMI', t.wait);
    assert.ok(!t.self._evacuated.has(t.b), 'it no longer waits');
    if (!onlyPrimary) t.b.change_workspace(to);
    t[how](t.b, 'DP-1', to);
    if (then === 'displays') t.displays(t.two, 'DP-1'); else t[then]();
    assert.deepEqual([t.b._ws, t.self._windowWorkspaces.get(t.b)], [to, to]);
    assert.deepEqual([t.c._ws, t.d._ws, t.self._evacuated.size], [t.wait, t.wait, 2], 'the others wait on');
    // Their display returns: b stays, they go home as they were.
    t.displays(['DP-1', 'HDMI', 'DP-2'], 'DP-1', { c: 'DP-2', d: 'DP-2' });
    assert.equal(t.self.monitors.windowConn(t.b), 'DP-1');
    assert.equal(shape(t.tree(t.wss[1], 'DP-2')), 'h0.7(c,d)');
    assert.deepEqual([t.self._evacuated.size, t.self._evacGroups.size, t.tempKeys()], [0, 0, []]);
  });
}

test('moved by the user onto the projector that is the primary: it stays there', () => {
  const t = desk({ displays: ['eDP-1', 'DP-2'], primary: 'eDP-1', onlyPrimary: true, dynamic: true, windows: { a: [1, 'eDP-1'], z: [2, 'eDP-1'], b: [1, 'DP-2'], c: [1, 'DP-2'] } });
  const e = { a: 'eDP-1', z: 'eDP-1', b: 'eDP-1', c: 'eDP-1' };
  t.displays(['eDP-1'], 'eDP-1', e);
  t.displays(['eDP-1', 'HDMI'], 'HDMI', e);
  t.keyMove(t.b, 'HDMI');
  const at = t.b._ws;
  assert.ok(!t.self._evacuated.has(t.b));
  t.relock();
  t.displays(['eDP-1', 'HDMI'], 'HDMI', { ...e, b: 'HDMI' });
  assert.deepEqual([t.b._ws, t.self._windowWorkspaces.get(t.b), t.self._evacuated.has(t.c)], [at, at, true]);
});

test('two windows swapped across displays: the waiting one no longer waits', () => {
  for (const first of [true, false]) {
    const t = three({ onlyPrimary: false });
    const g = t.open('g', t.wss.indexOf(t.wait), 'HDMI') ?? t.g;
    t.self.monitors.swapAcrossGroups(t.wait, ...(first ? [t.b, g] : [g, t.b]));
    assert.deepEqual([t.self._evacuated.has(t.b), t.self._evacuated.has(t.c)], [false, true]);
  }
});

test('dragged while the display it waits on goes: it still waits', () => {
  const t = desk({ displays: ['L', 'X', 'Y'], primary: 'X', nws: 6, windows: { a: [1, 'X'], b: [2, 'Y'], c: [2, 'Y'] } });
  t.displays(['L', 'X'], 'X', { b: 'X', c: 'X' });
  t.self.monitors.grabBegan(t.b);
  t.displays(['L'], 'L', { a: 'L', b: 'L', c: 'L' });
  t.self.monitors.regroupAfterGrab(t.b);
  assert.ok(t.self._evacuated.has(t.b));
  assert.ok([...t.self._evacGroups.values()].every(r => r.conn === 'L'), 'nothing waits on X');
  t.displays(['L', 'X', 'Y'], 'X', { a: 'X', b: 'Y', c: 'Y' });
  assert.deepEqual([t.b._ws, t.self.monitors.windowConn(t.b)], [t.wss[2], 'Y']);
});

test('Plaid switched off and on: a waiting window moved meanwhile stays, one not moved waits on', () => {
  for (const how of ['workspace', 'display', 'displays changed too']) {
    const t = desk({ displays: ['DP-1', 'HDMI', 'DP-2'], windows: { a: [1, 'DP-1'], b: [2, 'DP-2'], c: [2, 'DP-2'], e: [2, 'DP-1'] } });
    t.displays(['DP-1', 'HDMI'], 'DP-1', { b: 'DP-1', c: 'DP-1' });
    const wait = t.b._ws;
    t.toggle(() => {
      if (how === 'display') t.b._mon = 1; else t.b._ws = t.wss[1];
      if (how === 'displays changed too') t.displays(['DP-1'], 'DP-1');
    });
    assert.equal(t.self._evacuated.has(t.c), true, how);
    assert.equal(t.self._evacuated.has(t.b), how === 'displays changed too', how);
    assert.equal(t.b._ws, how === 'workspace' ? t.wss[1] : wait, how);
  }
});

test('two displays return at once: no record of the one the window does not come from is left', () => {
  const t = desk({ displays: ['L', 'X', 'Y'], primary: 'X', nws: 8, windows: { a: [1, 'X'], c: [2, 'Y'], d: [2, 'Y'] } });
  const on = (x) => ({ c: x, d: x });
  t.displays(['L', 'X'], 'X', on('X'));
  t.c.change_workspace(t.wss[5]);
  t.displays(['L'], 'L', { a: 'L', ...on('L') });
  t.displays(['L', 'X', 'Y'], 'X', { a: 'X', ...on('Y') });
  const at = t.c._ws;
  assert.equal(t.self._evacuated.size, 0);
  t.displays(['L', 'X'], 'X', { a: 'X', ...on('X') });
  t.displays(['L', 'X', 'Y'], 'X', { a: 'X', ...on('Y') });
  assert.equal(t.c._ws, at);
});

test('a workspace inserted before the waiting one is no change by the user', () => {
  for (const keep of [false, true]) {
    const t = twoDisplays({ settings: { 'undock-keep-changes': keep } });
    t.unplug();
    t.insert(1);
    const wait = t.b._ws;
    assert.equal(t.wss.indexOf(wait), 4);
    assert.equal(shape(t.tree(wait, 'DP-1')), DESK, 'the waiting workspace looks the same');
    if (keep) { t.tree(wait, 'DP-1').ratio = 0.4; t.laidOut(); }
    t.replug();
    assert.equal(shape(t.tree(t.b._ws, 'DP-2')), keep ? 'h0.4(c,v0.3(b,d))' : DESK);
  }
});

test('locked while their display goes and returns with another primary: waiting windows are back at once', () => {
  // f, h wait for B on A's workspace 2; mutter puts all on C, the new primary.
  const t = desk({ displays: ['A', 'B', 'C'], primary: 'A', onlyPrimary: true, nws: 6, windows: { a: [1, 'A'], f: [1, 'B'], h: [1, 'B'] } });
  t.displays(['A', 'C'], 'A', { f: 'A', h: 'A' });
  const wait = t.f._ws, on = { a: 'C', f: 'C', h: 'C' };
  t.relock(() => { t.displays(['C'], 'C', on); t.displays(['A', 'C'], 'C', on); });
  assert.deepEqual([t.f, t.h].map(w => [w._ws, t.self._windowWorkspaces.get(w)]), [[wait, wait], [wait, wait]]);
  t.displays(['A', 'C'], 'C', on);
  assert.deepEqual([t.f._ws, t.h._ws], [wait, wait]);
});

test('dragged as the displays change: no finished record is left, and it stays where it was let go', () => {
  const t = three();
  t.self.monitors.grabBegan(t.b);
  t.displays(['DP-1', 'HDMI', 'DP-2'], 'DP-1', { c: 'DP-2', d: 'DP-2', b: 'DP-1' });
  t.self.monitors.regroupAfterGrab(t.b);
  assert.equal(t.self._evacuated.has(t.b), false);
  assert.deepEqual([t.self._evacGroups.size, t.tempKeys()], [0, []]);
  // On a fixed display that goes: mutter puts it on the shown workspace.
  const u = desk({ displays: ['A', 'B', 'C'], primary: 'A', onlyPrimary: true, nws: 6, windows: { a: [1, 'A'], f: [2, 'A'], g: [2, 'A'] } });
  u.displays(['B', 'C'], 'B', { a: 'C', f: 'C', g: 'C' });
  assert.ok(u.self._evacuated.has(u.f));
  u.active = u.wss[1];
  u.self.monitors.grabBegan(u.f);
  u.displays(['B'], 'B', { a: 'B', f: 'B', g: 'B' });
  u.self.monitors.regroupAfterGrab(u.f);
  const at = u.f._ws;
  u.displays(['B'], 'B');
  assert.deepEqual([u.f._ws, u.self._windowWorkspaces.get(u.f)], [at, at]);
});

test('locked while the waiting windows change display and are put on the shown workspace: they wait on', () => {
  const t = desk({ displays: ['A', 'B', 'C'], primary: 'A', onlyPrimary: true, nws: 6, windows: { a: [1, 'A'], f: [2, 'B'], h: [2, 'B'] } });
  t.displays(['A', 'C'], 'A', { f: 'A', h: 'A' });
  const wait = t.f._ws, on = { a: 'C', f: 'C', h: 'C' };
  t.active = t.wss[1];
  t.relock(() => {
    t.displays(['C'], 'C', on);
    t.displays(['A', 'C'], 'A', on);
    t.displays(['A', 'C'], 'C', on);
  });
  assert.deepEqual([t.f, t.h].map(w => [w._ws, t.self._windowWorkspaces.get(w), t.self._evacuated.has(w)]), [[wait, wait, true], [wait, wait, true]]);
});

test('workspaces on all displays: moved to another workspace before the settled pass, it no longer waits', () => {
  const t = three({ onlyPrimary: false });
  t.self._monitorsSettling = true;
  t.b.change_workspace(t.wss[1]);
  assert.equal(t.self._evacuated.has(t.b), false);
});

test('Plaid switched off and on: windows waiting on a fixed display wait on, whatever workspace is shown', () => {
  const t = desk({ displays: ['A', 'B', 'C'], primary: 'A', onlyPrimary: true, nws: 6, windows: { a: [1, 'A'], f: [2, 'B'], h: [2, 'B'] } });
  t.displays(['A', 'C'], 'C', { f: 'A', h: 'A' });
  assert.ok(t.self._evacuated.has(t.f) && t.f._st);
  t.toggle(() => { t.active = t.wss[4]; for (const w of [t.f, t.h]) w._ws = t.active; });
  assert.deepEqual([t.self._evacuated.has(t.f), t.self._evacuated.has(t.h)], [true, true]);
});

test('its display returns without it as the one it waits on goes: it waits for that one only', () => {
  const t = desk({ displays: ['L', 'X', 'Y'], primary: 'X', nws: 8, windows: { a: [1, 'X'], c: [2, 'Y'], d: [2, 'Y'] } });
  t.displays(['L', 'X'], 'X', { c: 'X', d: 'X' });
  t.displays(['L', 'Y'], 'L', { a: 'L', c: 'L', d: 'L' });
  const e = t.self._evacuated.get(t.c);
  assert.deepEqual([e.conn, e.prev], ['X', null]);
});

test('clicked or dragged within the fixed display it waits on: it waits on, whatever workspace is shown', () => {
  const t = desk({ displays: ['A', 'B', 'C'], primary: 'A', onlyPrimary: true, nws: 6, windows: { a: [1, 'A'], f: [2, 'B'], h: [2, 'B'] } });
  t.displays(['A', 'C'], 'C', { f: 'A', h: 'A' });
  assert.ok(t.f._st && t.self._evacuated.has(t.f));
  t.active = t.wss[4];
  for (const w of [t.f, t.h]) w._ws = t.active;
  t.self.monitors.grabBegan(t.f);
  t.self.monitors.regroupAfterGrab(t.f);
  assert.equal(t.self._evacuated.has(t.f), true);
});
