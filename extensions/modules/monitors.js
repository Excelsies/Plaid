// Per-monitor tiling groups. A group is (workspace, monitor): each one tiles
// its own windows with its own layout. Monitors are named by connector
// ("DP-2"), which survives hotplug and a primary change; display indices do
// not. The group of the monitor that was primary when the state was keyed
// (_keyedPrimary) keeps the single-monitor keys (the workspace index in the
// per-index maps, the workspace object in the trees), so it reads and
// persists exactly as before. Other groups key by "index@connector" and by a
// per-group key object.
//
// A window changes group only through moveWindowToGroup (monitor change, drop,
// grab end, hotplug, resume, movewindow) or swapAcrossGroups; both write the record
// through setWindowGroup. Naming an index stand-in ("#0" -> "DP-1") renames
// the record in place (syncKeyedPrimary).

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { PlaidSubsystem } from './subsystem.js';
import { carriedBack, mergedOrder, prunedTree, same, withoutAuto } from './arrangement.js';
import { isBspLayout } from './helpers.js';
import { sessionState } from './session-state.js';

// A burst of monitor changes is handled once: SETTLE_MS after its last event,
// at most SETTLE_CAP_MS after its first; a partial connector map waits
// SETTLE_MS more, SETTLE_RETRIES times, before the stand-ins are used.
const SETTLE_MS = 300;
const SETTLE_CAP_MS = 2000;
const SETTLE_RETRIES = 10;

// A frame the configure ticks sent counts as theirs this long (a late commit).
const TICK_SETTLE_MS = 2000;

// A waiting workspace is held for this long at most (holdWorkspace).
const HOLD_MS = 7 * 24 * 60 * 60 * 1000;

// Runs are told apart by number: the window keeps no reference to its run's
// state (a landing diagnostic serializes the tree, windows included).
let lastRun = 0;

export class Monitors extends PlaidSubsystem {
    constructor(core) {
        super(core);
    }

    // A key of a per-index map: a number (the keyed primary's group) or
    // "index@connector", optionally followed by a tail.
    static parseGroupKey(key) {
        if (typeof key === 'number') return { idx: key, conn: null, tail: '' };
        const m = /^(\d+)(?:@([^:]+))?(.*)$/.exec(String(key));
        if (!m) return null;
        return { idx: parseInt(m[1], 10), conn: m[2] ?? null, tail: m[3] };
    }

    // conn null: the keyed primary's group.
    static formatGroupKey(idx, conn, tail = '') {
        if (conn === null || conn === undefined) return tail ? `${idx}${tail}` : idx;
        return `${idx}@${conn}${tail}`;
    }

    // "CONNECTOR:rest" entries of the monitor-* settings keys.
    static splitMonitorEntry(entry) {
        const sep = entry.indexOf(':');
        if (sep <= 0) return null;
        const conn = entry.substring(0, sep);
        if (!Monitors.savedConn(conn)) return null;
        return { conn, rest: entry.substring(sep + 1) };
    }

    // A connector worth saving: a real name. An index stand-in ("#N", "#-1")
    // would name another monitor, or none, in the next session.
    static savedConn(conn) {
        return !!conn && !/[@\s#]/.test(conn);
    }

    connectSignals() {
        // mutter moves the windows in its own monitors-changed-internal
        // handler, connected before ours: a window it takes back to a returned
        // monitor would count as moved by the user. monitors-changing comes
        // before both.
        const mm = global.backend.get_monitor_manager();
        for (const name of ['monitors-changing', 'monitors-changed-internal']) {
            this.connectObject(mm, name, () => {
                this.invalidate();
                this.armSettle();
            });
        }
        this.connectObject(global.display, 'window-entered-monitor',
            (_d, mon, win) => this.onWindowEnteredMonitor(win, mon));
        // Which monitors tile (tiledMonitors).
        if (this.core._mutterSettings) {
            this.connectObject(this.core._mutterSettings, 'changed::workspaces-only-on-primary', () => {
                this.invalidate();
                this.core.layouts.retileAll();
            });
        }
    }

    nMonitors() {
        return global.display.get_n_monitors();
    }

    // Display index -> connector, rebuilt after any monitor change. A monitor
    // without one keys its windows by index ("#N"); the first full lookup
    // after that (on the next monitor change) regroups them under the
    // connector.
    connectors() {
        if (this.core._monitorConnCache) return this.core._monitorConnCache;
        const conns = [];
        for (const lm of global.backend.get_monitor_manager().get_logical_monitors()) {
            const conn = lm.get_monitors()[0]?.get_connector();
            if (conn) conns[lm.get_number()] = conn;
        }
        const n = this.nMonitors();
        let full = conns.length >= n;
        for (let i = 0; i < n && full; i++) full = !!conns[i];
        this.core._monitorConnCache = conns;
        if (!full) {
            this.core._monitorConnPartial = true;
        } else if (this.core._monitorConnPartial) {
            this.core._monitorConnPartial = false;
            this.scheduleRegroup();
        }
        return conns;
    }

    // Without a connector the index stands in: a layout still works, only its
    // persistence follows the index instead of the monitor.
    monConn(mon) {
        return this.connectors()[mon] ?? `#${mon}`;
    }

    // The connector of mon's group; null names the primary's.
    groupConn(mon) {
        return mon === undefined || mon === null ? this.keyedPrimaryConn() : this.monConn(mon);
    }

    // -1: that monitor is not connected.
    connMon(conn) {
        if (!conn) return -1;
        const conns = this.connectors();
        const i = conns.indexOf(conn);
        if (i >= 0) return i;
        const m = /^#(\d+)$/.exec(conn);
        if (!m) return -1;
        const n = parseInt(m[1], 10);
        return n < this.nMonitors() && !conns[n] ? n : -1;
    }

    primaryMon() {
        return global.display.get_primary_monitor();
    }

    keyedPrimaryConn() {
        if (this.core._keyedPrimary === undefined || this.core._keyedPrimary === null)
            this.core._keyedPrimary = this.monConn(this.primaryMon());
        return this.core._keyedPrimary;
    }

    // The group's key in the per-index maps (layouts, ratios, saved rules).
    // No monitor: the keyed primary's group.
    groupKey(ws, mon) {
        const idx = typeof ws === 'number' ? ws : this.core.geometry.wsIndex(ws);
        if (mon === undefined || mon === null) return this.evacKey(idx, this.keyedPrimaryConn()) ?? idx;
        return this.groupKeyFor(idx, this.monConn(mon));
    }

    // The temporary key ("e@N") of a group that holds an unplugged display's
    // windows, or null. What they are arranged by is kept under it, so the
    // workspace's own layout and ratios stay as they were. Never saved.
    evacKey(idx, conn) {
        if (!this.core._evacGroups?.size) return null;
        const rec = this.core._evacGroups.get(global.workspace_manager.get_workspace_by_index(idx));
        return rec && rec.conn === conn ? rec.key : null;
    }

    groupKeyFor(idx, conn) {
        if (conn !== null && conn !== undefined && conn !== this.keyedPrimaryConn() && this.fixedConn(conn))
            return `m@${conn}`;
        return this.evacKey(idx, conn ?? this.keyedPrimaryConn()) ?? this.slotKeyFor(idx, conn);
    }

    // The per-workspace key of a slot, fixed groups or not: what the
    // workspace-* and monitor-workspace-* settings store. Both arrangements
    // are kept while the setting is toggled.
    slotKeyFor(idx, conn) {
        if (conn === null || conn === undefined || conn === this.keyedPrimaryConn()) return idx;
        return `${idx}@${conn}`;
    }

    // The group's key in the workspace-object maps (trees, leaf signatures).
    groupObj(ws, mon) {
        if (mon === undefined || mon === null) return ws;
        return this.groupObjFor(ws, this.monConn(mon));
    }

    groupObjFor(ws, conn) {
        if (conn === null || conn === undefined || conn === this.keyedPrimaryConn()) return ws;
        if (this.fixedConn(conn)) return this.fixedGroupObj(conn);
        if (!ws) return ws;
        if (!this.core._groupObjs) this.core._groupObjs = new Map();
        let byConn = this.core._groupObjs.get(ws);
        if (!byConn) {
            byConn = new Map();
            this.core._groupObjs.set(ws, byConn);
        }
        let g = byConn.get(conn);
        if (!g) {
            g = { plaidGroup: true, ws, conn };
            byConn.set(conn, g);
        }
        return g;
    }

    // A fixed group's one object, whatever the workspace.
    fixedGroupObj(conn) {
        if (!this.core._fixedGroupObjs) this.core._fixedGroupObjs = new Map();
        let g = this.core._fixedGroupObjs.get(conn);
        if (!g) {
            g = { plaidGroup: true, fixed: true, ws: null, conn };
            this.core._fixedGroupObjs.set(conn, g);
        }
        return g;
    }

    // Workspaces on the primary only: mutter shows every other monitor's
    // windows on every workspace, so each such monitor tiles them as one
    // group of its own, a fixed group, that no workspace switch changes. Its
    // keys are "m@CONNECTOR". Never true while the setting is off.
    onlyPrimary() {
        if (this.core._onlyPrimaryCache === null || this.core._onlyPrimaryCache === undefined)
            this.core._onlyPrimaryCache = !!this.core._mutterSettings?.get_boolean('workspaces-only-on-primary');
        return this.core._onlyPrimaryCache;
    }

    fixedConn(conn) {
        return !!conn && this.onlyPrimary() && conn !== this.monConn(this.primaryMon());
    }

    fixedMon(mon) {
        return mon !== undefined && mon !== null && mon >= 0 && this.fixedConn(this.monConn(mon));
    }

    // A fixed group is laid out from the active workspace's pass only: once
    // per cycle, not once per workspace.
    laidOutIn(ws, mon) {
        return !this.fixedMon(mon) || ws === global.workspace_manager?.get_active_workspace();
    }

    // A removed workspace takes its groups' trees and signatures with it.
    forgetWorkspaceGroups(ws) {
        const objs = [ws, ...(this.core._groupObjs?.get(ws)?.values() ?? [])];
        for (const map of [this.core._bspTrees, this.core._dwindleLeafSigs, this.core._bspLaidOutAs]) {
            for (const k of objs) map?.delete(k);
        }
        this.core._groupObjs?.delete(ws);
        if (this.core._evacGroups?.has(ws)) this.closeEvacGroup(ws);
    }

    windowConn(win) {
        return this.core._windowMonitors?.get(win) ?? this.keyedPrimaryConn();
    }

    // The display index of the window's group; -1 while that monitor is gone.
    windowMon(win) {
        const conn = this.core._windowMonitors?.get(win);
        if (conn === undefined) return this.primaryMon();
        return this.connMon(conn);
    }

    // Monitors or their settings changed: the cached views are stale.
    invalidate() {
        this.core._monitorConnCache = null;
        this.core._tiledMonitorsCache = null;
        this.core._onlyPrimaryCache = null;
    }

    // Every monitor, primary first. With workspaces on the primary only the
    // others tile as fixed groups (fixedConn).
    tiledMonitors() {
        if (this.core._tiledMonitorsCache) return this.core._tiledMonitorsCache;
        const primary = this.primaryMon();
        const n = this.nMonitors();
        const out = [primary];
        for (let i = 0; i < n; i++) {
            if (i !== primary) out.push(i);
        }
        this.core._tiledMonitorsCache = out;
        return out;
    }

    monitorTiled(mon) {
        return mon >= 0 && this.tiledMonitors().includes(mon);
    }

    // The one answer to "does this group place its windows": its monitor
    // tiles and its layout is not floating. The retile, and every site that
    // lays windows out, computes a slot or edits a split from user input, asks
    // here; runs already under way finish at the targets they started with.
    groupPlaces(ws, mon) {
        return this.monitorTiled(mon) && this.core.windows.getWorkspaceLayout(ws, mon) !== 'floating';
    }

    monitorAt(px, py) {
        const n = this.nMonitors();
        for (let i = 0; i < n; i++) {
            const g = global.display.get_monitor_geometry(i);
            if (g && px >= g.x && px < g.x + g.width && py >= g.y && py < g.y + g.height)
                return i;
        }
        return -1;
    }

    // The monitor next to `mon` in direction 'left'|'right'|'up'|'down', as
    // GNOME's move-to-monitor finds it; -1: none.
    neighbor(mon, dir) {
        const d = { left: Meta.DisplayDirection.LEFT, right: Meta.DisplayDirection.RIGHT,
            up: Meta.DisplayDirection.UP, down: Meta.DisplayDirection.DOWN }[dir];
        if (mon < 0 || d === undefined) return -1;
        return global.display.get_monitor_neighbor_index(mon, d);
    }

    // GNOME's move-to-monitor: mutter's move_to_monitor_internal with the
    // user-action flag, which spares a monitor-sized frame the constraints
    // that keep a plain move_to_monitor on its monitor. The frame keeps its
    // size and its relative place in the work area, or its centre's when it
    // does not fit (move_rect_between_rects: every product and sum rounded
    // to float, as mutter's C). A fullscreen or
    // maximized window is fitted to the new monitor by mutter itself.
    moveToMonitor(win, to) {
        if (win.is_fullscreen() || win.get_maximize_flags() !== 0) {
            win.move_to_monitor(to);
            return;
        }
        const r = win.get_frame_rect();
        const o = win.get_work_area_for_monitor(win.get_monitor());
        const n = win.get_work_area_for_monitor(to);
        const f = Math.fround;
        let x, y;
        if (r.x >= o.x && r.y >= o.y && r.x + r.width <= o.x + o.width && r.y + r.height <= o.y + o.height &&
            o.width > r.width && o.height > r.height && n.width >= r.width && n.height >= r.height) {
            x = Math.trunc(f(n.x + f(f((r.x - o.x) / (o.width - r.width)) * (n.width - r.width))));
            y = Math.trunc(f(n.y + f(f((r.y - o.y) / (o.height - r.height)) * (n.height - r.height))));
        } else {
            const eps = 2 ** -23;
            const rel = (v, len) => Math.min(Math.max(f(v / len), eps), 1 - eps);
            const hw = Math.trunc(r.width / 2), hh = Math.trunc(r.height / 2);
            x = Math.trunc(f(n.x - hw + f(rel(r.x - o.x + hw, o.width) * n.width)));
            y = Math.trunc(f(n.y - hh + f(rel(r.y - o.y + hh, o.height) * n.height)));
        }
        win.move_resize_frame(true, x, y, r.width, r.height);
    }

    monitorWorkArea(ws, mon) {
        if (mon === undefined || mon === null) mon = this.primaryMon();
        if (!ws || mon < 0) return null;
        return ws.get_work_area_for_monitor(mon);
    }

    // Every monitor's windows are getWindowsForWorkspace; a layout takes its
    // group's. A fixed group's are every tracked window on its monitor:
    // mutter reports such a window on the active workspace, whichever
    // workspace's order holds it.
    getWindowsForGroup(ws, mon) {
        const conn = this.groupConn(mon);
        if (this.fixedConn(conn)) {
            return [...(this.core._windowMonitors ?? [])]
                .filter(([w, c]) => c === conn && this.core.windows.tileCandidate(w))
                .map(([w]) => w);
        }
        return this.core.windows.getWindowsForWorkspace(ws).filter(w => this.windowConn(w) === conn);
    }

    // The primary changed: its group takes over the single-monitor keys, the
    // former primary's group moves to its connector's keys.
    syncKeyedPrimary() {
        if (this.restorePending()) return false;
        const cur = this.monConn(this.primaryMon());
        const old = this.core._keyedPrimary;
        if (old === undefined || old === null) {
            this.core._keyedPrimary = cur;
            return false;
        }
        if (old === cur) return false;
        // The same monitor, named now: its group keeps the keys, and what was
        // loaded or kept for the name ("i@cur") joins them where the session
        // has nothing of its own.
        const stand = /^#(\d+)$/.exec(old);
        if (stand && this.connectors()[parseInt(stand[1], 10)] === cur) {
            for (const map of this.groupIndexMaps()) {
                for (const [k, v] of [...(map ?? [])]) {
                    const p = Monitors.parseGroupKey(k);
                    if (p?.conn !== cur) continue;
                    map.delete(k);
                    const to = Monitors.formatGroupKey(p.idx, null, p.tail);
                    if (!map.has(to)) map.set(to, v);
                }
            }
            for (const [ws, byConn] of [...(this.core._groupObjs ?? [])]) {
                const g = byConn.get(cur);
                if (!g) continue;
                byConn.delete(cur);
                for (const map of [this.core._bspTrees, this.core._dwindleLeafSigs, this.core._bspLaidOutAs]) {
                    if (!map?.has(g)) continue;
                    if (!map.get(ws)) map.set(ws, map.get(g));
                    map.delete(g);
                }
            }
            this.core._keyedPrimary = cur;
            for (const [win, conn] of this.core._windowMonitors ?? []) {
                if (conn === old) this.core._windowMonitors.set(win, cur);
            }
            for (const rec of this.core._evacGroups?.values() ?? []) {
                if (rec.conn === old) rec.conn = cur;
            }
            this.core.debugLog(`monitors: primary group ${old} is ${cur}`);
            return true;
        }
        this.keepExPrimary(old);
        // Windows waiting in the old primary's group join a fixed group. Laid
        // out by theirs again when that ends.
        for (const rec of this.core._evacGroups?.values() ?? []) {
            if (rec.conn === old && this.onlyPrimary()) rec.displaced = true;
        }
        const rekey = (k) => {
            const p = Monitors.parseGroupKey(k);
            if (!p) return k;
            const conn = p.conn ?? old;
            return Monitors.formatGroupKey(p.idx, conn === cur ? null : conn, p.tail);
        };
        for (const map of this.groupIndexMaps()) {
            if (!map) continue;
            const entries = [...map];
            map.clear();
            for (const [k, v] of entries) map.set(rekey(k), v);
        }
        const objEntries = [];
        for (const map of [this.core._bspTrees, this.core._dwindleLeafSigs, this.core._bspLaidOutAs]) {
            if (!map) continue;
            objEntries.push([map, [...map]]);
            map.clear();
        }
        this.core._keyedPrimary = cur;
        for (const [map, entries] of objEntries) {
            for (const [k, v] of entries) {
                if (k?.fixed) {
                    map.set(k, v);
                    continue;
                }
                const ws = k?.plaidGroup ? k.ws : k;
                const conn = k?.plaidGroup ? k.conn : old;
                map.set(this.groupObjFor(ws, conn), v);
            }
        }
        this.core.debugLog(`monitors: primary group ${old} -> ${cur}`);
        return true;
    }

    // Every per-index map whose keys name a group.
    groupIndexMaps() {
        const c = this.core;
        return [c._workspaceLayouts, c._masterRatios, c._stackRatios,
            c._persistedLayoutByIndex, c._persistedMasterByIndex, c._persistedStackByIndex,
            c._persistedDwindleByIndex, c._persistedDwindleRaw, c._pinnedAdjustCounts];
    }

    // mutter moved the window to another monitor (move-to-monitor, its
    // placement, a drag ended elsewhere): it joins that monitor's group.
    onWindowEnteredMonitor(win, mon) {
        if (!this.core._settings || this.core._shuttingDown || !this.core._windowMonitors?.has(win)) return;
        // Mid-hotplug the indices may already be the new configuration's.
        this.invalidate();
        // A burst of monitor changes is settling: its pass regroups every
        // window from where mutter finally put it.
        if (this.core._monitorsSettling) return;
        // A drag keeps its group until the grab ends (regroupAfterGrab).
        if (win === this.core._grabbedWindow) return;
        // Our own animation crossing a monitor on its way to its slot there.
        if (this.ownMoveInFlight(win)) return;
        if (mon < 0) return;
        // Its monitor was removed: the monitors-changed regroup takes it, once
        // the removed monitor's shapes are saved.
        if (this.connMon(this.windowConn(win)) < 0) {
            this.scheduleRegroup();
            return;
        }
        this.moveWindowToGroup(win, this.monConn(mon), 'monitor');
    }

    // Before each configure tick (placement.tickConfigure): crossing a monitor,
    // the move emits window-entered-monitor before it returns. Only positions
    // this run's ticks sent: a frame a lagging client still shows may be the
    // run's start, where a user move can land too.
    // With the size (w, h): also the rect sent and the frames the ticks saw or
    // sent while it is in flight (tickSentPending).
    recordTick(win, x, y, run, w = null, h = null) {
        if (!run._plaidRun) run._plaidRun = ++lastRun;
        const sent = win._plaidTickSent;
        const inFlight = !!sent && sent.run === run._plaidRun && Date.now() - sent.at < TICK_SETTLE_MS;
        const sentAt = inFlight ? sent.sentAt : [];
        sentAt.push(`${x},${y}`);
        if (sentAt.length > 16) sentAt.splice(0, sentAt.length - 16);
        let seen = null;
        if (w !== null) {
            const f = win.get_frame_rect();
            seen = this.tickSentPending(win, f) ? sent.seen : [];
            seen.push(`${f.x},${f.y},${f.width},${f.height}`, `${x},${y},${w},${h}`);
            if (seen.length > 32) seen.splice(0, seen.length - 32);
        }
        win._plaidTickSent = { at: Date.now(), run: run._plaidRun, sentAt,
            end: [run.targetX, run.targetY, run.targetW, run.targetH], x, y, w, h, seen };
    }

    // The last configure tick is still in flight: recent, not landed, and the
    // frame is one the ticks saw or sent (else something else moved it).
    tickSentPending(win, f) {
        const sent = win._plaidTickSent;
        return !!sent?.seen && Date.now() - sent.at < TICK_SETTLE_MS &&
            sent.seen.includes(`${f.x},${f.y},${f.width},${f.height}`);
    }

    // The frame is at a position the configure ticks sent (mutter may clamp
    // its size to the monitor it is over) and their run ends on the window's
    // group monitor: an animation (or its late commit) passing over other
    // monitors, not a move. Anything else moved it.
    ownMoveInFlight(win) {
        const sent = win._plaidTickSent;
        if (!sent || Date.now() - sent.at >= TICK_SETTLE_MS) return false;
        const f = win.get_frame_rect();
        if (!sent.sentAt.includes(`${f.x},${f.y}`)) return false;
        const [x, y, w, h] = sent.end;
        return this.monitorAt(x + w / 2, y + h / 2) === this.windowMon(win);
    }

    // What a resume compares (core.resumeRetilesAll): each monitor's connector
    // and work area (a new primary moves the top bar, so its work area).
    signature() {
        const ws = global.workspace_manager.get_active_workspace();
        const parts = [];
        for (let i = 0; i < this.nMonitors(); i++) {
            const a = ws?.get_work_area_for_monitor(i);
            parts.push(`${this.monConn(i)}:${a ? `${a.x},${a.y},${a.width},${a.height}` : '-'}`);
        }
        return parts.join(' ');
    }

    // A stash waits for restoreTilingState: its maps are keyed for the stashed
    // primary. Re-keying the new core's maps first would swap them between
    // monitors; the restore re-keys and regroups. (A regroup before it finds
    // no windows: they are added after the restore.)
    restorePending() {
        return sessionState.stashedTiling !== null;
    }

    // Monitor changes come in bursts (a hotplug, a scale or a primary change is
    // several events, and mutter moves windows in between): one settled pass
    // handles the burst. Until it runs, retiles wait (layouts) and
    // window-entered-monitor is ignored.
    armSettle() {
        if (!this.core._settings || this.core._shuttingDown) return;
        const now = GLib.get_monotonic_time() / 1000;
        if (!this.core._monitorsSettling) {
            this.core._monitorsSettling = true;
            this.core._monitorSettleFirst = now;
        }
        const wait = Math.max(0, Math.min(SETTLE_MS, this.core._monitorSettleFirst + SETTLE_CAP_MS - now));
        this.clearSettleTimer();
        this.core._monitorSettleId = this.core.signals.addTimeout(Math.round(wait), () => {
            this.core._monitorSettleId = 0;
            this.settledPass();
            return GLib.SOURCE_REMOVE;
        });
        this.core.debugLog(`monitors: settle armed (${Math.round(wait)} ms)`);
    }

    clearSettleTimer() {
        if (!this.core._monitorSettleId) return;
        this.core.signals.removeSource(this.core._monitorSettleId);
        this.core._monitorSettleId = 0;
    }

    // The burst is over: every window joins the group of the monitor mutter put
    // it on, the primary is re-keyed if it changed, and every workspace is
    // retiled once (work areas change even when no window moved).
    settledPass() {
        // First, so that nothing below can leave every retile waiting.
        this.core._monitorsSettling = false;
        this.core._monitorSettleFirst = 0;
        if (!this.core._settings || this.core._shuttingDown) return;
        this.invalidate();
        this.connectors();
        this.core.debugLog(`monitors: settled pass begin partial=${!!this.core._monitorConnPartial} ` +
            `retries=${this.core._monitorSettleRetries}`);
        if (this.core._monitorConnPartial && this.core._monitorSettleRetries < SETTLE_RETRIES) {
            this.core._monitorSettleRetries++;
            this.armSettle();
            return;
        }
        this.core._monitorSettleRetries = 0;
        this.syncKeyedPrimary();
        this.regroupWindows('hotplug');
        this.core.layouts.retileAll();
        // X11 frame and buffer offsets can be stale after a reconfiguration
        // even for a window that did not resize.
        this.core.signals.addTimeout(150, () => {
            if (this.core._settings) this.core.borders.updateBorders();
            return GLib.SOURCE_REMOVE;
        });
        this.logSettleShapes();
        this.core.debugLog('monitors: settled pass done');
    }

    // Debug only: each workspace's dwindle and Spiral shapes per monitor after a
    // settled pass, so a shuffle after a monitor event leaves a trail.
    logSettleShapes() {
        if (!this.core._settings.get_boolean('debug')) return;
        const parts = [];
        for (let i = 1; i < global.workspace_manager.get_n_workspaces(); i++) {
            const ws = global.workspace_manager.get_workspace_by_index(i);
            if (!ws) continue;
            const groups = [];
            for (const mon of this.tiledMonitors()) {
                const tree = this.core.bsp.bspGetTree(ws, mon);
                if (tree?.type !== 'split') continue;
                groups.push(`${this.monConn(mon)}:${this.core.bsp.dwindleShapeToString(tree)}`);
            }
            if (groups.length) parts.push(`${i}:[${groups.join(' ')}]`);
        }
        this.core.debugLog(`settle shapes: ${parts.join(' ') || 'none'}`);
    }

    // One idle for every monitor change of a hotplug.
    scheduleRegroup() {
        if (this.core._regroupId || !this.core._settings || this.core._shuttingDown) return;
        this.core._regroupId = this.core.signals.addIdle(() => {
            this.core._regroupId = 0;
            if (!this.core._settings || this.core._shuttingDown) return false;
            // The settled pass regroups.
            if (this.core._monitorsSettling) return false;
            this.invalidate();
            this.syncKeyedPrimary();
            this.regroupWindows('hotplug');
            return false;
        });
    }

    // Every window whose monitor is not its group's joins its monitor's
    // group. A removed monitor's groups keep their layout and saved shape for
    // its return. Its windows move off the remaining display's workspaces: one
    // unused workspace per (monitor, source workspace), so no existing
    // workspace reflows; when mutter brings one back to the returning monitor
    // it goes back to its source workspace (if it is still where it was sent).
    regroupWindows(cause) {
        if (!this.core._settings || this.core._shuttingDown || !this.core._windowMonitors) return;
        const evacuated = this.evacuated();
        const moves = [];
        for (const [win, conn] of [...this.core._windowMonitors]) {
            // Only managed windows have a group to evacuate, count or return.
            // Every writer of _windowMonitors keeps it to managed windows; this
            // keeps the pass correct if one ever does not.
            if (!this.core._windowWorkspaces.has(win) || win === this.core._backgroundAppWin) continue;
            // A drag regroups at its end.
            if (win === this.core._grabbedWindow) continue;
            const mon = win.get_monitor();
            if (mon < 0) continue;
            const to = this.monConn(mon);
            if (to === conn) {
                this.keepWaiting(win);
                continue;
            }
            // Our own animation is passing over.
            if (this.ownMoveInFlight(win)) continue;
            moves.push({ win, conn, to, gone: this.connMon(conn) < 0 });
        }
        // The display it left is back as the one it is on goes (a laptop docked
        // with its lid closed): it goes home, not to another workspace.
        const targets = this.evacuationTargets(moves.filter(m => m.gone && !this.recordFor(m.win, m.to)));
        const saved = new Set();
        const homes = [], opened = [];
        const parts = new Map(), returns = new Map(), reopened = new Map();
        // As the waiting windows were arranged (noteShown), whatever became of
        // their workspace since.
        for (const { rec } of evacuated.values()) {
            if (!rec) continue;
            parts.set(rec, rec.now && { now: rec.now, shown: rec.shown });
            if (this.connMon(rec.home.conn) >= 0) rec.home.back = true;
        }
        const lost = new Set(), sentTo = new Set(), back = new Set();
        let sent = 0, returned = 0;
        for (const { win, conn, to, gone } of moves) {
            if (!saved.has(conn) && gone) {
                saved.add(conn);
                this.saveGroupShapes(conn);
            }
            const target = targets.get(win);
            if (target) {
                // Change workspace while still in the old group: the order and
                // the old tree follow the move, then the window joins `to` there.
                const source = this.core._windowWorkspaces.get(win) ?? win.get_workspace();
                const home = this.homeArrangement(conn, source, homes);
                // Already waiting for another display: that one comes next.
                const last = evacuated.get(win);
                const leg = { home, part: last?.rec?.conn === conn ? parts.get(last.rec) : null };
                const e = { conn, source, target, home, rec: null, legs: [], prev: this.withLeg(last, leg) };
                evacuated.set(win, e);
                if (this.openEvacGroup(target, to, home)) opened.push(target);
                const rec = this.core._evacGroups.get(target);
                if (rec?.conn === to) e.rec = rec;
                this.core.debugLog(`evacuate: ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ${conn} ` +
                    `ws=${this.core.geometry.wsIndex(source)} -> ws=${this.core.geometry.wsIndex(target)}`);
                if (win.get_workspace() !== target) win.change_workspace(target);
                this.followMove(win);
                sent++;
                lost.add(conn);
                sentTo.add(target);
            } else {
                const e = this.recordFor(win, to);
                if (e) {
                    const last = evacuated.get(win);
                    evacuated.delete(win);
                    const home = this.restoreEvacuated(win, e, last.target);
                    this.moveWindowToGroup(win, to, cause);
                    if (home) {
                        returned++;
                        back.add(to);
                        // Shown on every workspace now: back in its home order.
                        if (this.fixedConn(to)) this.adoptIntoWorkspace(win, e.source);
                    }
                    this.noteReturn(returns, win, to, e, last.rec?.conn === conn ? last.rec : null, parts);
                    const prev = this.stillAway(e.prev);
                    if (prev) {
                        // Back where it waited for a display still away.
                        const ws = this.core._windowWorkspaces.get(win);
                        const r = { ...prev, target: ws, rec: null, legs: prev.legs.slice(0, prev.legs.findIndex(l => l.home === e.home)) };
                        evacuated.set(win, r);
                        if (!reopened.has(ws)) reopened.set(ws, { conn: to, home: prev.home, from: e.home, records: new Map() });
                        reopened.get(ws).records.set(win, r);
                    }
                    continue;
                }
            }
            this.keepWaiting(win);
            this.moveWindowToGroup(win, to, cause);
        }
        for (const target of opened) {
            const rec = this.core._evacGroups.get(target);
            if (rec) this.placeArrangement(target, rec.conn, rec.home);
        }
        for (const [ws, { conn, home, from, records }] of reopened) {
            // Windows that joined them there and came back with them, too.
            const known = returns.get(this.groupObjFor(ws, conn))?.homes.get(from)?.wins;
            if (!this.openEvacGroup(ws, conn, home, known)) continue;
            const rec = this.core._evacGroups.get(ws);
            for (const r of records.values()) r.rec = rec;
        }
        for (const r of returns.values()) this.placeReturned(r);
        for (const [ws, { from }] of reopened) {
            const rec = this.core._evacGroups.get(ws);
            if (!rec) continue;
            rec.now = this.readArrangement(ws, rec.conn);
            // What they left with was that display's own (fixed): the start.
            rec.shown = from.shown ?? this.readArrangement(ws, rec.conn);
        }
        this.pruneEvacGroups();
        this.placeDisplaced();
        this.core._exPrimaries = null;
        this.cleanupEvacuation();
        this.monitorChangeNotice(lost, sent, sentTo, back, returned);
    }

    evacuated() {
        if (!this.core._evacuated) this.core._evacuated = new Map();
        return this.core._evacuated;
    }

    // Why the window waits where it is: { conn, source, target, home, rec,
    // legs, prev } for its display `conn`. prev: it was waiting for another
    // display already when it left `conn`. legs: the displays it waited on and
    // had to leave since, oldest first, each with the home read there and how
    // they were arranged ({ now, shown } of its rec).
    recordFor(win, conn) {
        for (let e = this.evacuated().get(win); e; e = e.prev) {
            if (e.conn === conn) return e;
        }
        return null;
    }

    // The record without the displays that are connected; null: none is away.
    stillAway(e) {
        if (!e) return null;
        const prev = this.stillAway(e.prev);
        if (this.connMon(e.conn) >= 0) return prev;
        return prev === e.prev ? e : { ...e, prev };
    }

    // A display the window waits for is back without it: nothing to restore.
    awaitOnlyAway(win) {
        const e = this.evacuated().get(win);
        const r = this.stillAway(e);
        if (e && !r) this.evacuated().delete(win);
        else if (r !== (e ?? null)) this.evacuated().set(win, { ...r, target: e.target, rec: e.rec });
    }

    // The user moved the window: it stays there, also when its display returns.
    endWait(win) {
        if (this.core._evacuated?.delete(win)) this.pruneEvacGroups();
    }

    withLeg(e, leg) {
        return e && { ...e, legs: [...e.legs, leg], prev: this.withLeg(e.prev, leg) };
    }

    // The workspaces windows wait on, also while they are shown on every one.
    waitingWorkspaces() {
        return new Set([...this.evacuated().values()].map(e => e.target));
    }

    // The workspaces windows are to go back to, for any display away.
    awaitedWorkspaces() {
        const out = new Set();
        for (const first of this.core._evacuated?.values() ?? []) {
            for (let e = first; e; e = e.prev) out.add(e.source);
        }
        return out;
    }

    // Workspaces on the primary only: as the displays change, mutter shows a
    // waiting window on every workspace or puts it on the active one. The
    // settled pass, still to come, decides. At any other time the user did it.
    changedByMutter(win) {
        return !!this.core._monitorsSettling && !!this.core._evacuated?.has(win) && this.onlyPrimary();
    }

    // The same window in that pass: back to its waiting workspace. It stays
    // where mutter put it if it no longer waits, or if that workspace is gone:
    // it then waits there, without the arrangement until its display returns.
    keepWaiting(win) {
        if (!this.evacuated().has(win)) return;
        this.awaitOnlyAway(win);
        if (win.is_on_all_workspaces()) return;
        const e = this.core._evacuated.get(win);
        if (e && this.core.geometry.wsIndex(e.target) < 0) e.target = win.get_workspace();
        else if (e && (win.get_workspace() !== e.target || this.core._windowWorkspaces.get(win) !== e.target)) {
            if (win.get_workspace() !== e.target) win.change_workspace(e.target);
            const rec = this.core._evacGroups?.get(e.target);
            if (rec) rec.displaced = true;
        }
        this.followMove(win);
    }

    // The shell removes a workspace without windows of its own (dynamic
    // workspaces), and one whose windows are shown on every workspace counts
    // as such: a waiting workspace is held until its windows have left.
    holdWorkspace(ws, hold) {
        if (this.core.geometry.wsIndex(ws) >= 0) Main.wm.keepWorkspaceAlive?.(ws, hold ? HOLD_MS : 1);
    }

    // Temporary arrangements whose windows were moved by mutter or the shell,
    // not the user (rec.displaced): laid out as before.
    placeDisplaced() {
        for (const [ws, rec] of this.core._evacGroups ?? []) {
            if (!rec.displaced || this.fixedConn(rec.conn)) continue;
            rec.displaced = false;
            this.placeArrangement(ws, rec.conn, rec.now ?? rec.home, { keepAuto: true });
        }
    }

    // The shell inserts a workspace at `pos`: its windows and all after move up
    // one workspace, and so does what waits there or is to go back there. It
    // moves them one by one, right after this: then placeDisplaced.
    workspaceInserted(pos) {
        const wm = global.workspace_manager;
        const up = new Map();
        for (let i = pos; i < wm.get_n_workspaces() - 1; i++) up.set(wm.get_workspace_by_index(i), wm.get_workspace_by_index(i + 1));
        const moved = ws => up.get(ws) ?? ws;
        const homes = new Set();
        for (const [win, first] of this.evacuated()) {
            for (let e = first; e; e = e.prev) {
                e.source = moved(e.source);
                e.target = moved(e.target);
                homes.add(e.home);
            }
            // The shell leaves out a window shown on every workspace.
            if (win.is_on_all_workspaces()) this.adoptIntoWorkspace(win, first.target);
        }
        for (const home of homes) home.source = moved(home.source);
        const c = this.core;
        if (c._evacGroups) {
            for (const ws of c._evacGroups.keys()) this.holdWorkspace(ws, false);
            c._evacGroups = new Map([...c._evacGroups].map(([ws, rec]) => [moved(ws), rec]));
            for (const [ws, rec] of c._evacGroups) {
                this.holdWorkspace(ws, true);
                rec.displaced = true;
            }
        }
        if (c._evacTargets) {
            c._evacTargets = new Map([...c._evacTargets].map(([key, ws]) => {
                const at = key.lastIndexOf('|') + 1, i = Number(key.slice(at));
                return [i >= pos ? `${key.slice(0, at)}${i + 1}` : key, moved(ws)];
            }));
        }
        if (c._createdEvacTargets) c._createdEvacTargets = new Set([...c._createdEvacTargets].map(moved));
    }

    // The saved shapes of temporary arrangements, which no setting holds: for
    // a map read from the settings anew.
    temporaryShapes() {
        return [...(this.core._persistedDwindleByIndex ?? [])].filter(([k]) => String(k).startsWith('e@'));
    }

    // The arrangement of group (ws, conn) now.
    readArrangement(ws, conn) {
        const c = this.core;
        const key = this.groupKeyFor(c.geometry.wsIndex(ws), conn);
        const stack = c._stackRatios.get(key) ?? c._persistedStackByIndex?.get(key);
        return {
            layout: c.windows.layoutForKey(key),
            master: c._masterRatios.get(key) ?? c._persistedMasterByIndex?.get(key) ?? null,
            stack: stack ? new Map(stack) : null,
            tree: c.bsp.bspClone(c._bspTrees.get(this.groupObjFor(ws, conn)) ?? null),
            order: this.groupOrder(ws, conn),
        };
    }

    // The same, also for the primary of before this pass (keepExPrimary).
    arrangementOf(ws, conn) {
        return this.core._exPrimaries?.get(conn)?.get(ws) ?? this.readArrangement(ws, conn);
    }

    // The primary is about to change: its groups as they are now. Under the
    // new primary its workspaces' groups can be one fixed group, whose key and
    // tree would stand for all of them. Until the pass that regroups.
    keepExPrimary(conn) {
        const wm = global.workspace_manager;
        if (!this.core._exPrimaries) this.core._exPrimaries = new Map();
        if (!wm || this.core._exPrimaries.has(conn)) return;
        const groups = new Map();
        for (let i = 0; i < wm.get_n_workspaces(); i++) {
            const ws = wm.get_workspace_by_index(i);
            if (ws && this.groupOrder(ws, conn).length > 0) groups.set(ws, this.readArrangement(ws, conn));
        }
        this.core._exPrimaries.set(conn, groups);
    }

    // The group's windows in layout order, floating ones too.
    groupOrder(ws, conn) {
        // As in groupKeyFor: until it is keyed anew, a former primary has a
        // group per workspace.
        if (conn !== this.keyedPrimaryConn() && this.fixedConn(conn)) return [...(this.core._windowMonitors ?? [])].filter(([, c]) => c === conn).map(([w]) => w);
        return (this.core._workspaceOrders.get(ws) ?? []).filter(w => this.windowConn(w) === conn);
    }

    // What a gone display's windows go back to: its arrangement on `source`
    // before the first one left. A fixed display has one for all its windows.
    // Windows of it that are away already have it, unless it was back since.
    // homes: this pass's. temporary: they waited on it for another display, by
    // that one's arrangement (shown: as noteShown); not the workspace's own.
    homeArrangement(conn, source, homes) {
        const known = [...homes, ...[...(this.core._evacGroups?.values() ?? [])].map(r => r.home)]
            .find(h => h.conn === conn && !h.back && (h.source === null || h.source === source));
        if (known) return known;
        const from = this.core._evacGroups?.get(source);
        const one = this.fixedConn(conn) && !this.core._exPrimaries?.has(conn);
        const temporary = !one && from?.conn === conn;
        const home = { conn, source: one ? null : source, temporary, shown: temporary ? from.shown : null,
            ...this.arrangementOf(source, conn) };
        homes.push(home);
        return home;
    }

    // Group (target, conn) is about to take a gone display's windows: it lays
    // them out as they were (placeArrangement, once they are there). Not a
    // group with windows of its own (other than `known`), nor a fixed one.
    // true: opened now.
    openEvacGroup(target, conn, home, known = new Set()) {
        if (!this.core._evacGroups) this.core._evacGroups = new Map();
        const groups = this.core._evacGroups;
        if (groups.has(target) || this.fixedConn(conn) || this.groupOrder(target, conn).some(w => !known.has(w))) return false;
        const used = new Set([...groups.values()].map(r => r.key));
        let n = 1;
        while (used.has(`e@${n}`)) n++;
        groups.set(target, { key: `e@${n}`, conn, home, shown: null, now: null, displaced: false });
        this.holdWorkspace(target, true);
        this.core.debugLog(`evacuate: arrangement of ${home.conn} -> ws=${this.core.geometry.wsIndex(target)} key=e@${n} ` +
            `layout=${home.layout} shape=${this.core.bsp.dwindleShapeToString(home.tree)}`);
        return true;
    }

    // The group's own rules again, for any window left in it.
    closeEvacGroup(ws) {
        const { key } = this.core._evacGroups.get(ws);
        this.core._evacGroups.delete(ws);
        this.holdWorkspace(ws, false);
        for (const map of this.groupIndexMaps()) {
            for (const k of [...(map?.keys() ?? [])]) {
                if (k === key || String(k).startsWith(`${key}:`)) map.delete(k);
            }
        }
        this.core.debugLog(`evacuate: arrangement ${key} done`);
        this.core.layouts.retileWorkspace(ws);
    }

    // A temporary arrangement ends with the last unplugged display's window in
    // its group (returned, closed, moved away).
    pruneEvacGroups() {
        for (const [ws, rec] of [...(this.core._evacGroups ?? [])]) {
            const held = [...this.evacuated()].some(([w, e]) => e.target === ws && this.windowConn(w) === rec.conn);
            if (!held) this.closeEvacGroup(ws);
        }
    }

    // Group (ws, mon) was laid out. A temporary arrangement is kept with its
    // windows (rec.now), not read when their display returns: by then the
    // shell can have removed the workspace, and mutter moved the windows. The
    // first layout is rec.shown: what this display made of it (minimum sizes,
    // Spiral's orientation) is no change by the user.
    noteShown(ws, mon) {
        const rec = this.core._evacGroups?.get(ws);
        if (!rec || rec.conn !== this.monConn(mon) || this.fixedConn(rec.conn)) return;
        if (this.core._monitorsSettling || this.core._regroupId || rec.displaced) return;
        rec.now = this.readArrangement(ws, rec.conn);
        rec.shown ??= this.readArrangement(ws, rec.conn);
    }

    // Call before Plaid itself changes the group's master or stack ratios (a
    // minimum size); the function it returns, after. Those changes are none by
    // the user either.
    autoAdjusts(ws, mon) {
        const rec = this.core._evacGroups?.size ? this.core._evacGroups.get(ws) : null;
        if (!rec?.shown || rec.conn !== this.monConn(mon) || this.fixedConn(rec.conn)) return () => {};
        const names = ['master', 'stack'];
        const before = this.readArrangement(ws, rec.conn);
        const untouched = names.filter(n => same(before[n], rec.shown[n]));
        return () => {
            const after = this.readArrangement(ws, rec.conn);
            for (const n of untouched) rec.shown[n] = after[n];
        };
    }

    // Lay group (ws, conn) out by an arrangement: the windows of it that are in
    // the group take their places, one that is gone closes up, one it does not
    // know is added at the next retile. exact: keep Spiral's directions too, not
    // the ones this display's shape would give. keepAuto: what minimum sizes
    // did to the ratios stays marked as such (noteAutoRatio).
    placeArrangement(ws, conn, arr, { exact = false, keepAuto = false } = {}) {
        const c = this.core;
        const mon = this.connMon(conn);
        const key = this.groupKeyFor(c.geometry.wsIndex(ws), conn);
        if (c.windows.layoutForKey(key) !== arr.layout) c._workspaceLayouts.set(key, arr.layout);
        if (arr.master !== null) c._masterRatios.set(key, arr.master);
        if (arr.stack) c._stackRatios.set(key, new Map(arr.stack));
        const wins = this.groupOrder(ws, conn);
        const known = new Set(arr.order);
        const next = mergedOrder(wins, arr.order.concat(wins.filter(w => !known.has(w))));
        if (this.fixedConn(conn)) {
            // Its order is the record's.
            for (const w of next) {
                c._windowMonitors.delete(w);
                c._windowMonitors.set(w, conn);
            }
        } else {
            const order = c.windows.getWorkspaceOrder(ws);
            order.splice(0, order.length, ...mergedOrder(order, next));
        }
        const here = new Set(wins);
        const tree = this.groupPlaces(ws, mon) && isBspLayout(arr.layout) ? prunedTree(arr.tree, w => here.has(w)) : null;
        if (!keepAuto) withoutAuto(tree);
        if (tree) {
            const obj = this.groupObjFor(ws, conn);
            c._bspTrees.set(obj, tree);
            c._bspLaidOutAs?.set(obj, arr.layout);
            // These ratios, not the saved shape's, and saved as the shape.
            c._dwindleLeafSigs?.set(obj, this.getWindowsForGroup(ws, mon)
                .filter(w => !c.windows.isFloating(w)).map(w => w.get_id()).join(','));
            c.layouts.refreshSavedShape(ws, tree, mon);
            const workArea = exact ? this.monitorWorkArea(ws, mon) : null;
            const area = workArea && c.geometry.outsideArea(workArea);
            if (area) c.bsp.keepOrientation(tree, area);
        }
        c.layouts.retileWorkspace(ws);
    }

    // A window is back in its display's group: the group's windows by the
    // arrangement they left with, and the temporary ones (rec) they were in
    // meanwhile.
    noteReturn(returns, win, conn, e, rec, parts) {
        if (!e.home) return;
        const ws = this.core._windowWorkspaces.get(win);
        const obj = this.groupObjFor(ws, conn);
        if (!returns.has(obj)) returns.set(obj, { ws, conn, homes: new Map() });
        const homes = returns.get(obj).homes;
        if (!homes.has(e.home)) homes.set(e.home, { wins: new Set(), parts: new Map() });
        const h = homes.get(e.home);
        h.wins.add(win);
        const part = parts.get(rec);
        if (part) h.parts.set(rec, { ...part, legs: e.legs });
    }

    // The display's group as it was left, or (undock-keep-changes) as its
    // windows were rearranged meanwhile. Two arrangements in one group (it is
    // fixed now and was not): the one with most windows.
    placeReturned({ ws, conn, homes }) {
        const [home, { parts }] = [...homes].sort((a, b) => b[1].wins.size - a[1].wins.size)[0];
        if (parts.size > 0 && this.core._settings.get_boolean('undock-keep-changes')) {
            const members = new Set(this.groupOrder(ws, conn));
            for (const { legs } of parts.values()) {
                for (const { part } of legs) if (part) Object.assign(home, carriedBack(home, [part], members));
            }
            Object.assign(home, carriedBack(home, [...parts.values()], members));
        }
        // Without the windows it was for, the workspace has its own rules.
        if (home.temporary && !this.evacKey(this.core.geometry.wsIndex(ws), conn)) return;
        this.core.debugLog(`evacuate: arrangement of ${conn} back on ws=${this.core.geometry.wsIndex(ws)} ` +
            `layout=${home.layout} shape=${this.core.bsp.dwindleShapeToString(home.tree)}`);
        this.placeArrangement(ws, conn, home, { exact: true });
        this.core.persistence.scheduleSaveLayouts();
    }

    // A workspace no window of its own is on (windows shown on every
    // workspace, such as a fixed monitor's, do not count).
    wsEmpty(ws) {
        return !ws.list_windows().some(w => !w.is_on_all_workspaces?.());
    }

    // An unused workspace for each (monitor, source workspace) group of
    // windows whose monitor is gone, in source order: an empty one that is not
    // shown, else the shown one if empty, else a new one. Never slot 0 or the
    // Background App's parking. Map window -> target.
    evacuationTargets(detached) {
        const out = new Map();
        const wm = global.workspace_manager;
        if (!detached.length || !wm) return out;
        if (!this.core._evacTargets) this.core._evacTargets = new Map();
        if (!this.core._createdEvacTargets) this.core._createdEvacTargets = new Set();
        const geo = this.core.geometry;
        const groups = new Map();
        for (const d of detached) {
            const src = this.core._windowWorkspaces.get(d.win) ?? d.win.get_workspace();
            const key = `${d.conn}|${src ? geo.wsIndex(src) : -1}`;
            if (!groups.has(key)) groups.set(key, { idx: src ? geo.wsIndex(src) : -1, src, wins: [] });
            groups.get(key).wins.push(d.win);
        }
        // A source stays as it was, for the windows' return.
        const used = new Set([...this.awaitedWorkspaces(), ...[...groups.values()].map(g => g.src)]);
        const usable = (ws) => ws && geo.wsIndex(ws) >= 1 && ws !== this.core._backgroundAppParkingWs && !used.has(ws);
        const taken = this.waitingWorkspaces();
        const sorted = [...groups].sort((a, b) => a[1].idx - b[1].idx || (a[0] < b[0] ? -1 : 1));
        for (const [key, g] of sorted) {
            let target = this.core._evacTargets.get(key);
            if (!usable(target)) {
                target = null;
                const active = wm.get_active_workspace();
                let shown = null;
                for (let i = 1; i < wm.get_n_workspaces() && !target; i++) {
                    const ws = wm.get_workspace_by_index(i);
                    if (!usable(ws) || taken.has(ws) || !this.wsEmpty(ws)) continue;
                    if (ws === active) shown ??= ws;
                    else target = ws;
                }
                target ??= shown;
                if (!target) {
                    target = wm.append_new_workspace(false, this.core.currentTime());
                    if (target) this.core._createdEvacTargets.add(target);
                }
                if (!target) {
                    this.core.debugLog(`evacuate: no workspace for ${key} (${g.wins.map(w => w.get_id()).join(',')}): staying put`);
                    continue;
                }
                this.core._evacTargets.set(key, target);
            }
            used.add(target);
            for (const w of g.wins) out.set(w, target);
        }
        return out;
    }

    // An evacuated window mutter brought back to its monitor goes to its
    // source workspace, or stays on the waiting one (`target`) if the source is
    // gone. (Moved by hand meanwhile, it has no record: windows.js drops it.) A
    // fixed monitor's window is shown on every workspace: the caller puts it in
    // its home order.
    restoreEvacuated(win, e, target) {
        const srcIdx = e.source ? this.core.geometry.wsIndex(e.source) : -1;
        if (srcIdx < 1 || global.workspace_manager.get_workspace_by_index(srcIdx) !== e.source) {
            // Not where mutter put it (changedByMutter), with windows from
            // other workspaces.
            if (!this.fixedConn(e.conn) && this.core.geometry.wsIndex(target) >= 0 && win.get_workspace() !== target) win.change_workspace(target);
            return false;
        }
        this.core.debugLog(`evacuate: restore ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ` +
            `ws=${this.core.geometry.wsIndex(e.target)} -> ws=${srcIdx}`);
        if (!this.fixedConn(e.conn)) {
            if (win.get_workspace() !== e.source) win.change_workspace(e.source);
            this.followMove(win);
        }
        return true;
    }

    // Our order follows a change_workspace even when the window's signals
    // are not connected (the resume pass of a lock cycle runs before them).
    followMove(win) {
        if (this.core._windowWorkspaces.get(win) !== win.get_workspace()) this.core.windows.followWorkspace(win);
    }

    // Workspaces made for an evacuation go once empty and not shown; a
    // returned monitor's reuse keys go.
    cleanupEvacuation() {
        const wm = global.workspace_manager;
        if (!wm || (!this.core._evacTargets?.size && !this.core._createdEvacTargets?.size)) return;
        for (const key of [...(this.core._evacTargets?.keys() ?? [])]) {
            if (this.connMon(key.slice(0, key.lastIndexOf('|'))) >= 0) this.core._evacTargets.delete(key);
        }
        const active = wm.get_active_workspace();
        const awaited = this.awaitedWorkspaces();
        for (const ws of [...(this.core._createdEvacTargets ?? [])]) {
            const idx = this.core.geometry.wsIndex(ws);
            if (idx < 1 || wm.get_workspace_by_index(idx) !== ws) {
                this.core._createdEvacTargets.delete(ws);
                continue;
            }
            // A fixed display's windows show on every workspace; this can be
            // the one they belong to.
            if (ws === active || !this.wsEmpty(ws) || awaited.has(ws) || [...this.core._windowWorkspaces.values()].includes(ws)) continue;
            this.core.debugLog(`evacuate: removed ws=${idx}`);
            this.core._createdEvacTargets.delete(ws);
            wm.remove_workspace(ws, this.core.currentTime());
        }
    }

    formatWorkspaces(list) {
        const n = [...new Set(list)].filter(i => i >= 1).sort((a, b) => a - b);
        if (n.length === 0) return 'an unused workspace';
        if (n.length === 1) return `Workspace ${n[0]}`;
        return n.every((v, i) => i === 0 || v === n[i - 1] + 1)
            ? `Workspaces ${n[0]}\u2013${n[n.length - 1]}`
            : `Workspaces ${n.join(', ')}`;
    }

    // One popup per pass that moved windows away or back, on the pointer's
    // monitor.
    monitorChangeNotice(lost, sent, sentTo, back, returned) {
        if (!this.core.workspaces || (sent === 0 && returned === 0)) return;
        const name = (set, what) => set.size === 1
            ? `${Monitors.savedConn([...set][0]) ? [...set][0] : 'Display'} ${what}`
            : `${set.size} displays ${what}`;
        const plural = (k) => `${k} window${k === 1 ? '' : 's'}`;
        const geo = this.core.geometry;
        const [title, subtitle] = sent > 0
            ? [name(lost, 'disconnected'),
                `${plural(sent)} moved to ${this.formatWorkspaces([...sentTo].map(ws => geo.displayNumber(ws)))}`]
            : [name(back, 'connected'), `${plural(returned)} returned to their workspaces`];
        this.core.signals.addTimeout(250, () => {
            if (this.core._settings) this.core.workspaces.showPopup(title, subtitle, 3000, null, global.display.get_current_monitor());
            return GLib.SOURCE_REMOVE;
        });
    }

    // The monitor's arrangements as saved shapes, before its windows leave.
    saveGroupShapes(conn) {
        const wm = global.workspace_manager;
        let saved = 0;
        // A fixed group's key and tree are the same at every index.
        for (let i = 1; i < wm.get_n_workspaces(); i++) {
            const ws = wm.get_workspace_by_index(i);
            const group = this.groupKeyFor(i, conn);
            const layout = this.core.windows.layoutForKey(group);
            const tree = ws && this.core._bspTrees.get(this.groupObjFor(ws, conn));
            if (!tree || tree.type !== 'split' || !isBspLayout(layout)) continue;
            const key = this.core.persistence.shapeKey(group, layout);
            const shape = this.core.bsp.dwindleShapeToString(tree);
            this.core._persistedDwindleRaw?.set(key, shape);
            this.core._persistedDwindleByIndex?.set(key, this.core.bsp.savedShape(tree));
            saved++;
        }
        this.core.debugLog(`group: monitor ${conn} removed, ${saved} arrangements kept`);
        if (saved > 0) this.core.persistence.scheduleSaveLayouts();
    }

    // The one way a window changes group (monitor change, drop, grab end,
    // hotplug, movewindow): it leaves the old group's tree, goes last in the
    // order, joins the new tree (at the pointer only for a drag, which ended
    // there; a drop then places it; at `at` for movewindow) and the workspace
    // retiles. A window is in exactly one group.
    moveWindowToGroup(win, conn, cause, at = null) {
        if (!this.core._windowMonitors?.has(win)) return false;
        const from = this.windowConn(win);
        if (from === conn) return false;
        // Its display gone: mutter moved it, during a drag.
        if (cause !== 'hotplug' && cause !== 'resume' && this.connMon(from) >= 0) this.endWait(win);
        // Out of a fixed group into a workspace's: the workspace it shows on.
        if (this.fixedConn(from) && !this.fixedConn(conn)) this.adoptIntoWorkspace(win, win.get_workspace());
        const ws = this.core._windowWorkspaces.get(win) ?? win.get_workspace();
        this.setWindowGroup(win, conn, cause);
        if (!ws) return true;
        this.removeFromGroupTree(win, ws, from);
        const order = this.core.windows.getWorkspaceOrder(ws);
        const i = order.indexOf(win);
        if (i !== -1) {
            order.splice(i, 1);
            order.push(win);
        }
        const mon = this.connMon(conn);
        if (this.groupPlaces(ws, mon) && !this.core.windows.isFloating(win) &&
            isBspLayout(this.core.windows.getWorkspaceLayout(ws, mon)))
            this.core.bsp.bspInsertForWorkspace(ws, win, mon, cause === 'drop' || cause === 'grab-end', at);
        this.core.layouts.retileWorkspace(ws);
        return true;
    }

    // The group record itself (moveWindowToGroup, swapAcrossGroups): a run in
    // flight would pull the window back to its old slot.
    setWindowGroup(win, conn, cause) {
        const from = this.windowConn(win);
        this.core._windowMonitors.set(win, conn);
        const ws = this.core._windowWorkspaces.get(win) ?? win.get_workspace();
        this.core.debugLog(`group: ${win.get_wm_class_instance() || '?'} ws=${this.core.geometry.wsIndex(ws)} ${from} -> ${conn} (${cause})`);
        for (const s of this.core._animStates ?? []) {
            if (s.win === win) s.regrouped = true;
        }
        win._plaidTickSent = null;
        this.core.transforms.release(win);
        this.pruneEvacGroups();
    }

    // a and b trade places across two monitors: each takes the other's leaf,
    // order position and group.
    swapAcrossGroups(ws, a, b) {
        const ca = this.windowConn(a);
        const cb = this.windowConn(b);
        // A fixed group's window taking a workspace group's place joins ws.
        if (this.fixedConn(ca) && !this.fixedConn(cb)) this.adoptIntoWorkspace(a, ws);
        if (this.fixedConn(cb) && !this.fixedConn(ca)) this.adoptIntoWorkspace(b, ws);
        for (const conn of [ca, cb]) {
            const tree = this.core._bspTrees.get(this.groupObjFor(ws, conn));
            if (tree) this.core.bsp.bspSwapWindows(tree, a, b);
        }
        const order = this.core.windows.getWorkspaceOrder(ws);
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        if (ia !== -1 && ib !== -1) {
            order[ia] = b;
            order[ib] = a;
        }
        this.setWindowGroup(a, cb, 'swap');
        this.setWindowGroup(b, ca, 'swap');
        this.endWait(a);
        this.endWait(b);
    }

    // A fixed group's window stays in the order of the workspace it came
    // from (its home); joining a workspace's group it moves to that
    // workspace's order.
    adoptIntoWorkspace(win, ws) {
        const home = this.core._windowWorkspaces.get(win);
        if (!ws || home === ws) return;
        if (home) {
            const order = this.core.windows.getWorkspaceOrder(home);
            const i = order.indexOf(win);
            if (i !== -1) order.splice(i, 1);
        }
        const order = this.core.windows.getWorkspaceOrder(ws);
        if (!order.includes(win)) order.push(win);
        this.core._windowWorkspaces.set(win, ws);
        this.core._windowWSIndices.set(win, this.core.geometry.wsIndex(ws));
    }

    // Leave the group's tree now: while a grab defers the retile, the stale
    // leaf would keep its slot for good.
    removeFromGroupTree(win, ws, conn) {
        const key = this.groupObjFor(ws, conn);
        const tree = this.core._bspTrees.get(key);
        if (tree) this.core._bspTrees.set(key, this.core.bsp.bspRemove(tree, win));
    }

    // Any grab, tracked or not (mouse-resize off, floats): mutter moves the
    // window, its group follows at the end (regroupAfterGrab).
    grabBegan(win) {
        this.core._grabbedWindow = win;
        this.core._grabDropped = false;
    }

    // A drop (windows.repositionWindow) chose the pointer's monitor; the grab
    // end keeps it.
    grabDropped(win) {
        if (win && win === this.core._grabbedWindow) this.core._grabDropped = true;
    }

    // The grab is over: a window it left on another monitor joins that
    // monitor's group (a float, a click or cancel, mouse-resize off); one
    // whose monitor went away mid-drag joins the monitor it is on. A drop
    // already chose the pointer's monitor: kept.
    regroupAfterGrab(win) {
        if (!win || win !== this.core._grabbedWindow) return;
        this.core._grabbedWindow = null;
        const dropped = this.core._grabDropped;
        this.core._grabDropped = false;
        if (!this.core._settings || this.core._shuttingDown || !this.core._windowMonitors?.has(win)) return;
        // Put on another workspace by mutter during the drag (changedByMutter):
        // it stays where the user let it go. Its display can be back by now.
        const e = this.core._evacuated?.get(win);
        if (e) {
            if (!win.is_on_all_workspaces()) {
                this.followMove(win);
                if (win.get_workspace() !== e.target) this.endWait(win);
            }
            this.awaitOnlyAway(win);
            this.pruneEvacGroups();
        }
        if (dropped && this.windowMon(win) >= 0) return;
        const mon = win.get_monitor();
        if (mon >= 0)
            this.moveWindowToGroup(win, this.monConn(mon), 'grab-end');
        else if (this.windowMon(win) < 0)
            this.scheduleRegroup();
    }

    // The focused window's tiled monitor, else the pointer's, else the
    // primary.
    activeMonitor(ws) {
        const focus = global.display.focus_window;
        if (focus && focus.get_workspace() === ws && this.core._windowMonitors?.has(focus)) {
            const mon = this.windowMon(focus);
            if (this.monitorTiled(mon)) return mon;
        }
        const cur = global.display.get_current_monitor();
        return this.monitorTiled(cur) ? cur : this.primaryMon();
    }

    destroy() {
        this.clearSettleTimer();
        // A lock keeps them; without Plaid nothing would let them go.
        if (!Main.sessionMode.isLocked) {
            for (const ws of this.core._evacGroups?.keys() ?? []) this.holdWorkspace(ws, false);
        }
        this.core._monitorsSettling = false;
        this.core._monitorSettleFirst = 0;
        this.core._monitorSettleRetries = 0;
        this.core._regroupId = 0;
        this.core._grabbedWindow = null;
        this.core._grabDropped = false;
        this.core._monitorConnCache = null;
        this.core._monitorConnPartial = false;
        this.core._tiledMonitorsCache = null;
        super.destroy();
    }
}
