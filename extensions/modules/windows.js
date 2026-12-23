// Window lifecycle: management policy, float rules, window signals, workspace
// ordering, spawn hide, and float layering. Methods live on this subsystem class.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { PlaidSubsystem } from './subsystem.js';
import { FLAIR_EFFECTS, FLAIR_EXCLUDE_KEY, isBspLayout, isSpiralLayout } from './helpers.js';

// The smallest minimum size (each side, client pixels) that makes a window of a
// popup-window-apps app a real window: Zoom's main, meeting and chat windows
// declare 932x400, 1000x750 and 870x800; its menus and toolbars none or 2x2.
const POPUP_APP_TILE_MIN = 200;

// Window types of an open client menu (every Wayland xdg_popup is a
// DROPDOWN_MENU window). Tooltips take no grab; MENU windows are torn-off
// toplevels that stay open.
const MENU_WINDOW_TYPES = new Set([
    Meta.WindowType.DROPDOWN_MENU, Meta.WindowType.POPUP_MENU, Meta.WindowType.COMBO,
]);

export class Windows extends PlaidSubsystem {
    constructor(core) {
        super(core);
    }

    isDesktopWindow(win) {
        if (!win) return false;
        if (win.get_window_type() === Meta.WindowType.DESKTOP) return true;
        // Desktop-icon providers such as DING expose their desktop surface as
        // a normal-looking window until the app id resolves. Keep it out of
        // the tiler, Flair and the blur pipeline.
        return this.core.winClassCandidates(win).includes('com.rastersoft.ding');
    }

    // Whether the focused window has a menu open on the active workspace.
    // Many toolkits close their menus when their window loses focus, and a
    // client opening a nested menu as one closes can lose its Wayland
    // connection (Zoom). Automatic focus changes are skipped while this holds.
    // Wayland tooltips are popups too: one holds hover focus until it hides.
    clientMenuOpen() {
        const focus = global.display.focus_window;
        if (!focus) return false;
        const menus = global.display.list_all_windows().filter(w =>
            MENU_WINDOW_TYPES.has(w.get_window_type()) && !w.minimized &&
            w.get_compositor_private() !== null && this.menuOwnedBy(w, focus));
        if (menus.length === 0) return false;
        const ws = global.workspace_manager.get_active_workspace();
        return ws !== null && menus.some(w => w.located_on_workspace(ws));
    }

    // Whether menu `w` belongs to `win`: it is `win` (a managed menu that took
    // focus), its parent chain reaches `win` (a Wayland popup, nested ones
    // included), or it is an X11 override-redirect menu of the same process.
    menuOwnedBy(w, win) {
        if (w === win) return true;
        let p = w.get_transient_for();
        if (!p) return w.is_override_redirect() && w.get_pid() > 0 && w.get_pid() === win.get_pid();
        for (let i = 0; p && i < 8; i++, p = p.get_transient_for())
            if (p === win) return true;
        return false;
    }

    shouldManage(win) {
        if (this.isDesktopWindow(win)) return false;
        if (this.core._dropdownWin === win ||
            (this.core._dropdownWaiters && this.core._dropdownWaiters.has(win))) return false;
        if (win._plaidDdt) return false;
        if (this.core._backgroundAppWin === win) return false;
        // The bg-app window must never be tiled — even mid-cycle when the new
        // instance hasn't claimed it yet (its skip_taskbar state does not
        // reliably survive a lock cycle). The PLAID_BGAPP env marker on the
        // process identifies it precisely — never the class/token, so user
        // windows of the same app (ghostty) are never excluded.
        if (this.core.bgApp.isBgAppProcessWindow(win))
            return false;
        const title = win.get_title();
        if (win.get_window_type() !== Meta.WindowType.NORMAL) return false;
        if (win.is_skip_taskbar()) return false;
        if (win.get_transient_for()) return false;
        // The GNOME Extensions app (and its Plaid prefs window) is a settings
        // dialog — keep it out of the tiler so opening prefs never re-arranges
        // the workspace. The process cmdline match works at add time (before
        // the wm-class/GTK app id resolve); the class/app-id checks and the
        // late-identity backstop cover the remaining cases.
        if (this.core.bgApp.isExtensionsAppWindow(win))
            return false;
        // Float-listed apps whose wm-class hasn't resolved yet (flatpaks
        // especially) must not be registered as tiled — the process cmdline
        // is available immediately (cached per PID).
        if (this.isFloatProcessWindow(win))
            return false;
        if (this.core.floatClassMatches(win)) return false;
        if (this.core.floatingTitleMatches(title)) return false;
        if (this.isFixedSizeWindow(win)) return false;
        if (this.isPopupAppWidget(win)) return false;
        return true;
    }

    // rect: where it is about to be (a frame not committed yet).
    moveCursorToWindow(win, rect = null) {
        const frame = rect ?? win.get_frame_rect();
        if (frame.width === 0 || frame.height === 0) return false;
        const centerX = frame.x + frame.width / 2;
        const centerY = frame.y + frame.height / 2;
        // mutter-51 removed Clutter.get_default_backend (the 51.β→.rc
        // window); the context-accessor route works on both 50 and 51.
        const backend = (typeof Clutter.get_default_backend === 'function')
            ? Clutter.get_default_backend()
            : global.stage.get_context().get_backend();
        const seat = backend.get_default_seat();
        seat.warp_pointer(centerX, centerY);
        return true;
    }

    cursorWarpDeferred(win) {
        if (!this.core._settings) return;
        let prevFrame = null;
        let retries = 0;
        const MAX_RETRIES = 6;
        const tryWarp = () => {
            if (!this.core._settings || retries >= MAX_RETRIES) return false;
            retries++;
            if (!win || !win.get_workspace()) return false;
            const frame = win.get_frame_rect();
            if (frame.width === 0 || frame.height === 0) return true;
            if (prevFrame && frame.x === prevFrame.x && frame.y === prevFrame.y &&
                frame.width === prevFrame.w && frame.height === prevFrame.h) {
                this.moveCursorToWindow(win);
                return false;
            }
            prevFrame = { x: frame.x, y: frame.y, w: frame.width, h: frame.height };
            return true;
        };
        if (tryWarp()) {
            this.core.signals.addTimeout(50, tryWarp);
        }
    }

    // Never given Flair (border, mask, blur): the Background App is a plain
    // desktop surface, and its parked clone paints its source actor. Checked
    // where each effect is attached, so no caller can add one.
    refusesFlair(win) {
        return !!win && win === this.core._backgroundAppWin;
    }

    // Whether one of the window's class names (WM_CLASS instance or class,
    // or app ID) is on a class list, in any case.
    // `names` is the window's class names where the caller already has them.
    classListed(win, list, names = null) {
        if (!list || list.length === 0) return false;
        const set = new Set(list.map(c => c.toLowerCase()));
        return (names ?? this.core.winClassCandidates(win)).some(c => set.has(c));
    }

    // The Flair effects that are on in the settings, whatever the window.
    flairGlobals(s = this.core._settings) {
        return {
            border: !!s && s.get_boolean('borders-enabled'),
            corners: !!s && s.get_boolean('rounded-corners') && s.get_int('border-radius') > 0,
            blur: !!s && s.get_boolean('window-blur'),
        };
    }

    // The Flair effects this window shows: {border, corners, blur}. The one
    // place that answers it; each effect asks here where it is attached.
    // An effect that is off in the settings is off. Otherwise a window
    // toggled since it opened (toggleWindowFlair) shows what its key last
    // set; one on flair-exclude shows none; one on border-exclude or
    // blur-exclude lacks that effect; any other window shows all.
    //
    // A borders pass asks several times per window (each effect, the blur's
    // corners, the mask's opacity): its settings memo (borders.settingsMemo)
    // keeps one answer per window for that pass, in which neither a list, a
    // key's state nor a window's class can change. A list is read only when
    // its answer is needed.
    flairFor(win, s = this.core._settings) {
        const pass = s?.flairPass instanceof Map ? s.flairPass : null;
        const known = pass?.get(win);
        if (known) return known;
        const out = { border: false, corners: false, blur: false };
        if (!win || !s || this.refusesFlair(win)) return out;
        const on = this.flairGlobals(s);
        if (on.border || on.corners || on.blur) {
            const forced = this.core._flairOverrides?.get(win);
            let names = null;
            const listed = key => {
                const list = s.get_strv(key);
                return list.length > 0 &&
                    this.classListed(win, list, names ??= this.core.winClassCandidates(win));
            };
            let none = null;
            for (const effect of FLAIR_EFFECTS) {
                if (!on[effect]) continue;
                const own = FLAIR_EXCLUDE_KEY[effect];
                out[effect] = forced?.[effect] ??
                    !((none ??= listed('flair-exclude')) || (!!own && listed(own)));
            }
        }
        pass?.set(win, out);
        return out;
    }

    // Excluded from tiling right now: floating, or fullscreen (nothing may
    // move, mask or border it). A fullscreen tile keeps its dwindle leaf
    // (isFullscreenTile).
    isFloating(win) {
        if (this.isDesktopWindow(win)) return false;
        return this.floatsWhenWindowed(win) || win.is_fullscreen();
    }

    // Floating by toggle, rule or type: what the window is when not fullscreen.
    floatsWhenWindowed(win) {
        if (this.core._toggleFloatWindows && this.core._toggleFloatWindows.has(win)) return true;
        if (this.core.floatClassMatches(win)) return true;
        if (this.core.bgApp.isExtensionsAppWindow(win)) return true;
        const title = win.get_title();
        if (this.core.floatingTitleMatches(title)) return true;
        // Process-based fallback: at window-created the wm-class may not be
        // resolved yet (flatpak apps especially), so a float-listed app would
        // be registered as tiled and churn the retile pipeline at launch.
        // The process cmdline is available immediately — and the verdict is
        // cached per PID (process-lifetime stable).
        if (this.isFloatProcessWindow(win)) return true;
        if (win.get_window_type() !== Meta.WindowType.NORMAL) return true;
        if (win.is_skip_taskbar()) return true;
        if (win.get_transient_for()) return true;
        if (this.isFixedSizeWindow(win)) return true;
        if (this.isPopupAppWidget(win)) return true;
        return false;
    }

    // Its leaf stays as a placeholder: pruned, nothing gives the window its
    // slot back when it leaves fullscreen. Only in its own group's tree (mon's):
    // elsewhere the leaf would hold a hole for good.
    isFullscreenTile(win, ws, mon) {
        return win.is_fullscreen() && !win.minimized && win.get_workspace() === ws &&
            !!this.core._windowWorkspaces && this.core._windowWorkspaces.has(win) &&
            !this.floatsWhenWindowed(win) &&
            this.core.monitors.windowConn(win) === this.core.monitors.groupConn(mon);
    }

    // float-windows entries that match this window's process command line.
    // Covers rules whose token is not the window class (Steam-style entries).
    matchingFloatTokens(win) {
        const pid = win ? win.get_pid() : 0;
        if (!pid) return [];
        const cmd = this.core.procInfo.procCmdlineCached(pid);
        if (!cmd) return [];
        const lower = cmd.toLowerCase();
        const out = new Set();
        for (const token of this.core._floatingClasses || []) {
            if (!token || token.length < 3) continue;
            if (lower.includes(token.toLowerCase())) out.add(token);
        }
        return [...out];
    }

    isFloatProcessWindow(win) {
        if (!win) return false;
        let pid = 0;
        { pid = win.get_pid(); }
        if (pid <= 0) return false;
        if (this.core._floatProcessCache) {
            const cached = this.core._floatProcessCache.get(pid);
            if (cached !== undefined) return cached;
        }
        const evaluate = (cmd) => {
            if (!this.core._settings) return;
            const lower = (cmd || '').toLowerCase();
            let verdict = false;
            for (const token of this.core._floatingClasses) {
                if (!token || token.length < 3) continue;
                if (lower.includes(token)) {
                    verdict = true;
                    break;
                }
            }
            if (!this.core._floatProcessCache) return;
            if (this.core._floatProcessCache.size >= 256)
                this.core._floatProcessCache.clear();
            this.core._floatProcessCache.set(pid, verdict);
            if (verdict && !win._plaidProcIdentityNotified) {
                win._plaidProcIdentityNotified = true;
                this.core.signals.addIdle(() => { this.onWindowIdentityChanged(win); return false; });
            }
        };
        const cachedCmd = this.core.procInfo.procCmdlineCached(pid);
        if (cachedCmd !== undefined) {
            evaluate(cachedCmd);
            return !!this.core._floatProcessCache && this.core._floatProcessCache.get(pid) === true;
        }
        // Unknown process: register as tiled and re-evaluate once the async
        // read lands (a flatpak float rule has class/app-id fallbacks too).
        this.core.procInfo.getProcCmdline(pid, evaluate);
        return false;
    }

    // A window of an app that opens its menus and toolbars as plain windows
    // (popup-window-apps: Zoom's "More" menu, its meeting toolbar): only the
    // app's windows that declare a real minimum size tile, the rest float.
    isPopupAppWidget(win) {
        if (!this.core._popupWindowApps?.size) return false;
        if (!this.core.winClassCandidates(win).some(c => this.core._popupWindowApps.has(c))) return false;
        const [ok, w, h] = this.core.bsp.unpackSizeHint(win.get_min_size());
        return !(ok && w >= POPUP_APP_TILE_MIN && h >= POPUP_APP_TILE_MIN);
    }

    isFixedSizeWindow(win) {
        // Non-resizable windows: Mutter refuses atomic move_resize_frame
        // placements, so tiling them only buys a ~2s retry dance before the
        // landing is given up. A min===max hint is the cheap, reliable signal —
        // float such windows up front instead. Raw client hints compare
        // equal (the frame delta cancels).
        const [minOk, mw, mh] = this.core.bsp.unpackSizeHint(win.get_min_size());
        const [maxOk, xw, xh] = this.core.bsp.unpackSizeHint(win.get_max_size());
        return minOk && maxOk && mw > 0 && xw > 0 && mw === xw && mh === xh;
    }

    getWorkspaceOrder(workspace) {
        if (!this.core._workspaceOrders.has(workspace))
            this.core._workspaceOrders.set(workspace, []);
        return this.core._workspaceOrders.get(workspace);
    }

    getWorkspaceLayout(workspace, mon) {
        // Live overrides, remembered slot rules, and the default all live in
        // the SAME index space — the lookup is deterministic per workspace
        // index, so a recreated workspace (dynamic-workspace churn) resolves
        // identically every time. Object-keyed live entries caused layout
        // flip-flops when workspaces were removed and recreated. Inserts and
        // removals shift these keys (shiftWorkspaceIndexKeys). Each monitor
        // has its own: a monitor without a rule uses the default.
        return this.layoutForKey(this.core.monitors.groupKey(workspace, mon));
    }

    // A group key's layout (monitors.groupKey), also for a monitor that is gone.
    layoutForKey(idx) {
        const live = this.core._workspaceLayouts.get(idx);
        if (live) return live;
        if (this.core._persistedLayoutByIndex && this.core._persistedLayoutByIndex.size > 0) {
            const rule = this.core._persistedLayoutByIndex.get(idx);
            if (rule) return rule;
        }
        return this.core._settings.get_string('layout');
    }

    markPendingWindowInvisible(win, actor) {
        if (!this.core._settings || !win || !actor) {
            this.core.debugLog(`hide skip: ${!this.core._settings ? 'disabled' : 'null actor'} class=${win ? (win.get_wm_class_instance() || '?') : '?'}`);
            return;
        }
        if (!this.core._settings || !this.core._settings.get_boolean('enabled')) {
            this.core.debugLog('hide skip: disabled');
            return;
        }
        if (this.isFloating(win)) {
            // A new float opens where its app put it; the cursor stays put
            // (popup-style windows of apps such as Zoom are plain new windows).
            // Size hints arrive with the first commit: a window hidden as a
            // tile may float now, and no retile places a float.
            if (this.core._newWindowSet?.has(win)) this.releaseSpawnHide(win);
            this.core.debugLog('hide skip: floating');
            return;
        }
        if (this.core.placement.getAnimationTime() <= 0) {
            this.core.debugLog('hide skip: anim-time 0');
            return;
        }
        if (!this.core._pendingWarp || !this.core._newWindowSet) {
            this.core.debugLog('hide skip: maps null');
            return;
        }
        if (!this.core._newWindowSet.has(win)) {
            this.core.debugLog('hide skip: not in newWindowSet');
            return;
        }
        // GNOME's async map effect re-shows the hidden actor at the spawn rect;
        // Plaid fades it in at its slot. Only before the map, or the skip eats
        // the next effect (close, maximize).
        if (!win._plaidMapEffectSkipped && !actor.mapped) {
            win._plaidMapEffectSkipped = true;
            Main.wm.skipNextEffect(actor);
        }
        {
            // An invisible actor is never painted, so this hide cannot be
            // bypassed by any effect; the opacity is belt-and-suspenders.
            actor.visible = false;
            actor.set_opacity(0);
            this.core._pendingWarp.add(win);
            this.core.debugLog(`hide applied: ${win.get_wm_class_instance() || '?'}`);
        }
        this.armRevealBackstop(win);
    }

    // Last-resort reveal for a spawn-hidden window whose placement never
    // completed; re-armed on every hide.
    armRevealBackstop(win) {
        if (win._plaidInvisibleTimer) return;
        win._plaidInvisibleTimer = this.core.signals.addTimeout(2500, () => {
            win._plaidInvisibleTimer = 0;
            if (!this.core._settings || this.core._shuttingDown) return GLib.SOURCE_REMOVE;
            const pending = !!this.core._newWindowSet?.has(win);
            // Nothing is painted while the overview is up: revealing now would
            // only expose the window at the spawn rect when it closes.
            if (pending && Main.overview.visible) {
                this.armRevealBackstop(win);
                return GLib.SOURCE_REMOVE;
            }
            const fr = win.get_frame_rect();
            this.core.debugLog(`backstop reveal: ${win.get_wm_class_instance() || '?'} ws=${this.core.geometry.wsIndex(win.get_workspace())} tiled=${this.core._windowWorkspaces.has(win)} ` +
                `frame=(${Math.round(fr.x)},${Math.round(fr.y)},${Math.round(fr.width)},${Math.round(fr.height)})`);
            if (this.core._pendingWarp) this.core._pendingWarp.delete(win);
            // Place first, or it appears at the spawn rect over the tiles.
            if (pending && this.core._windowWorkspaces.has(win) && !this.isFloating(win)) {
                this.core._newWindowSet.delete(win);
                const slot = this.currentSlotRect(win);
                if (slot) win.move_resize_frame(true, slot.x, slot.y, slot.w, slot.h);
                const ws = win.get_workspace();
                if (ws) this.core.layouts.retileWorkspace(ws);
            }
            // A float is not placed: out of the choreography too.
            this.core._newWindowSet?.delete(win);
            this.showSpawnHidden(win);
            // The blur/flair skipped during the pending-warp window must
            // attach once the reveal fires.
            this.core.signals.scheduleBorders();
            this.core.borders.updateBorders();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Hidden by the new-window choreography and not shown since: pending
    // placement, the reveal backstop armed, or held by the settle poll.
    isSpawnHidden(win) {
        return !!(this.core._newWindowSet?.has(win) || this.core._pendingWarp?.has(win) ||
            win._plaidInvisibleTimer || win._plaidHoldReveal);
    }

    // A spawn-hidden window that will not be placed (it floats, or leaves the
    // tiler alive): out of the new-window choreography and shown where it is.
    // Nothing for a window Plaid does not hide.
    releaseSpawnHide(win) {
        if (!this.isSpawnHidden(win)) return;
        this.core._newWindowSet?.delete(win);
        if (this.core._pendingWarp) this.core._pendingWarp.delete(win);
        if (win._plaidInvisibleTimer) {
            this.core.signals.removeSource(win._plaidInvisibleTimer);
            win._plaidInvisibleTimer = 0;
        }
        win._plaidHoldReveal = false;
        this.showSpawnHidden(win);
        this.core.signals.scheduleBorders();
    }

    // The map effect was skipped, so nothing else restores the opacity. A
    // minimized window, or one on another workspace, is shown by mutter.
    showSpawnHidden(win) {
        const a = win.get_compositor_private();
        if (a) {
            if (!win.minimized && !win.is_hidden()) a.visible = true;
            a.set_opacity(255);
        }
    }

    // The window's slot in its group, or null (no group, no slot).
    currentSlotRect(win) {
        const ws = win.get_workspace();
        const mon = this.core.monitors.windowMon(win);
        if (!ws || mon < 0) return null;
        return this.core.grab.windowSlotRect(win, ws, this.getWorkspaceLayout(ws, mon),
            this.core.monitors.monitorWorkArea(ws, mon), this.core._settings.get_int('inside-gap'));
    }

    // Configure a new window to its slot before its first commit, so a slow
    // client never draws the spawn rect. Also runs from the identity notify
    // (the Wayland app id arrives after window-created).
    prePlaceNewWindow(win) {
        if (this.core._shuttingDown || win._plaidPrePlaced || !this.core._newWindowSet?.has(win)) return;
        if (!this.core._windowWorkspaces.has(win) || this.isFloating(win)) return;
        // Placement guard: a window whose identity is still
        // unresolved (no wm-class, no GTK app id) may be float-listed
        // — the class resolves AFTER window-created for flatpaks and
        // for native apps whose /usr/bin/name misses the float-list
        // token (e.g. org.gnome.nautilus vs /usr/bin/nautilus), so
        // _shouldManage registered it as tiled. Pre-mapping it at
        // the single-window full-area slot makes mutter AUTO-MAXIMIZE
        // it on map (placement area > 80% of the work area —
        // MAX_UNMAXIMIZED_WINDOW_AREA in core/place.c), and the later
        // float flip cannot restore the remembered size (the restore
        // refuses maximized windows). Unresolved windows are placed
        // by the first-frame retile, after identity resolution —
        // float-listed ones are then never touched by the tiler and
        // open at their own remembered geometry.
        const idKnown = !!(win.get_wm_class_instance() ||
            win.get_gtk_application_id());
        const ws = win.get_workspace();
        const mon = this.core.monitors.windowMon(win);
        if (!idKnown || !ws || mon < 0 || !win.get_compositor_private()) return;
        // Not for a lone window: mutter auto-maximizes it, and that effect
        // consumes the map-effect skip.
        if (this.core.monitors.getWindowsForGroup(ws, mon).filter(w => !this.isFloating(w)).length < 2) return;
        const slot = this.currentSlotRect(win);
        if (!slot) return;
        win._plaidPrePlaced = true;
        this.core.debugLog(`preplace: ${win.get_wm_class_instance() || '?'} slot=(${slot.x},${slot.y},${slot.w},${slot.h})`);
        win.move_resize_frame(true, slot.x, slot.y, slot.w, slot.h);
    }

    // Not placed yet (-1): the primary; window-entered-monitor follows
    // mutter's placement.
    recordWindowMonitor(win) {
        const winMon = win.get_monitor();
        const mon = winMon >= 0 ? winMon : this.core.monitors.primaryMon();
        this.core._windowMonitors.set(win, this.core.monitors.monConn(mon));
        return mon;
    }

    addWindow(win, resume = false) {
        if (!this.core._settings) return;
        if (this.isDesktopWindow(win)) return;
        if (this.core._windowWorkspaces.has(win)) {
            // Belt-and-braces: if the maps survived a disable/enable but the
            // window signals did not (stale flag from a previous instance),
            // re-arm them instead of leaving the window deaf.
            if (!win._plaidSignalsConnected) this.connectWindowSignals(win);
            // A stash without its monitor groups: the monitor it is on.
            if (!this.core._windowMonitors.has(win)) this.recordWindowMonitor(win);
            return;
        }
        this.core.debugLog(`ADD_WINDOW: ${this.core.winClassCandidates(win)[0] || '?'} title=${win.get_title() || '?'} ` +
            `skipTaskbar=${win.is_skip_taskbar()} ws=${this.core.geometry.wsIndex(win.get_workspace())} type=${win.get_window_type()}`);
        // Session-restored windows can map onto the hidden BGAPP parking slot
        // before the delayed evacuation catches them. Move them (and any earlier
        // strays) to the real workspace BEFORE the new-window hide/place logic
        // builds tree state for the parking slot.
        if (this.core._backgroundAppParkingWs && win.get_workspace() === this.core._backgroundAppParkingWs) {
            this.core.bgApp.evacuateParkingWorkspace();
        }
        // Lock-cycle resumes register windows that are already on screen and
        // tiled — the new-window fade-in (opacity 0 → landing check → fade
        // back) would make every window vanish and reappear at unlock and
        // break focus. Only real new windows go through it.
        // Tiling toggled off: still REGISTER the window (so flair — borders,
        // mask, blur — keeps rendering via _workspaceOrders) but skip the
        // new-window hide/place choreography entirely. Otherwise a window
        // opened while tiling was off was force-placed at the full work-area
        // slot (and its mask opacity driven to 0 with no retile to reveal it,
        // since every retile path bails on !enabled).
        const tilingEnabled = this.core._settings.get_boolean('enabled');
        if (!resume && tilingEnabled) {
            this.core._newWindowSet.add(win);
            this.markPendingWindowInvisible(win, win.get_compositor_private());
        }
        const ws = win.get_workspace();
        this.core._windowWorkspaces.set(win, ws);
        this.core._windowWSIndices.set(win, this.core.geometry.wsIndex(ws));
        const mon = this.recordWindowMonitor(win);
        this.capturePosition(win);
        this.connectWindowSignals(win);
        if (ws) {
            const order = this.getWorkspaceOrder(ws);
            if (!order.includes(win)) {
                order.push(win);
            }
            if (!this.isFloating(win) && this.core.monitors.groupPlaces(ws, mon)) {
                const layout = this.getWorkspaceLayout(ws, mon);
                if (isBspLayout(layout))
                    this.core.bsp.bspInsertForWorkspace(ws, win, mon);
            }
        }
        if (!resume && tilingEnabled) {
            // The new window must be invisible AND at its slot before the
            // compositor paints its first frame — otherwise it flashes at
            // GNOME's center spawn point. Two synchronous guarantees:
            // 1) the actor is hidden (markPendingWindowInvisible);
            // 2) place the window at its slot now that it is registered in
            //    the order (the retile later finds it already landed).
            this.prePlaceNewWindow(win);
        }
    }

    removeWindow(win) {
        const ws = this.core._windowWorkspaces.get(win) || win.get_workspace();
        const conn = this.core.monitors.windowConn(win);
        const wmClass = win.get_wm_class_instance() || '?';
        this.core.debugLog(`REMOVE_WINDOW: ${wmClass} ws=${this.core.geometry.wsIndex(ws)}`);
        this.core._windowWorkspaces.delete(win);
        this.core._windowWSIndices.delete(win);
        this.core._windowMonitors?.delete(win);
        this.core._evacuated?.delete(win);
        this.core._flairOverrides?.delete(win);
        if (this.core._grabbedWindow === win) this.core._grabbedWindow = null;
        win._plaidTickSent = null;
        win._plaidOpenBox = null;
        this.core._deferredReassertWins?.delete(win);
        this.core.transforms.release(win);
        this.core._toggleFloatWindows.delete(win);
        this.core._observedMinSizes.delete(win);
        win._plaidFloatAnim = false;
        // Prune the landing/choreography maps so dead windows (and the
        // actors they hold) don't linger until disable.
        this.core.placement.releaseLanding(win);
        if (this.core._slotReassertTimes) this.core._slotReassertTimes.delete(win);
        if (this.core._pendingWarp) this.core._pendingWarp.delete(win);
        if (this.core._newWindowSet) this.core._newWindowSet.delete(win);
        if (win._plaidInvisibleTimer) {
            this.core.signals.removeSource(win._plaidInvisibleTimer);
            win._plaidInvisibleTimer = 0;
        }
        if (win._plaidSettlePollId) {
            // The poll self-stops next tick via the _windowWorkspaces guard,
            // but remove it eagerly so no source id outlives the window.
            this.core.signals.removeSource(win._plaidSettlePollId);
            win._plaidSettlePollId = 0;
        }
        win._plaidSettleUntil = 0;
        win._plaidSurfaceStrikes = 0;
        win._plaidHoldReveal = false;
        this.core._savedRects.delete(win);
        this.core._scratchpadWindows.delete(win);
        this.core._gappedMaxSet.delete(win);
        this.core._floatMaxRects.delete(win);
        this.disconnectWindowSignals(win);
        this.core.borders.removeBorder(win);
        for (const [workspace, lastWin] of this.core._lastFocusedPerWorkspace) {
            if (lastWin === win) this.core._lastFocusedPerWorkspace.delete(workspace);
        }
        if (ws) {
            const order = this.getWorkspaceOrder(ws);
            const idx = order.indexOf(win);
            if (idx !== -1) order.splice(idx, 1);
            const mon = this.core.monitors.connMon(conn);
            if (mon < 0 || isBspLayout(this.getWorkspaceLayout(ws, mon)))
                this.core.monitors.removeFromGroupTree(win, ws, conn);
            this.core.layouts.retileWorkspace(ws);
        }
        this.core.monitors.pruneEvacGroups();
        this.core.actions.noteClosed(win);
    }

    // The window is on another workspace than its order's: it leaves that
    // order and tree and joins the new workspace's (workspace-changed, and
    // monitors.regroupWindows' moves while the signals are not connected).
    followWorkspace(win) {
        const oldWs = this.core._windowWorkspaces.get(win);
        const newWs = win.get_workspace();
        // Moved off the workspace an unplugged display's window was sent
        // to: it stays where it is put. (Shown on every workspace: its
        // display came back, not a move.)
        const ev = this.core._evacuated?.get(win);
        if (ev && newWs && newWs !== ev.target && !win.is_on_all_workspaces()) this.core.monitors.endWait(win);
        if (oldWs) {
            const order = this.getWorkspaceOrder(oldWs);
            const idx = order.indexOf(win);
            if (idx !== -1) order.splice(idx, 1);
            // Leave the old tree now: a grab defers this retile to its
            // end, and until then the old slot stays a drop target
            // (drag-scroll carries a window off mid-grab). The monitor
            // stays: it joins the same monitor's group there.
            if (oldWs !== newWs)
                this.core.monitors.removeFromGroupTree(win, oldWs, this.core.monitors.windowConn(win));
            this.core.layouts.retileWorkspace(oldWs);
        }
        if (newWs) {
            const order = this.getWorkspaceOrder(newWs);
            if (!order.includes(win)) order.push(win);
            this.core._windowWorkspaces.set(win, newWs);
            this.core._windowWSIndices.set(win, this.core.geometry.wsIndex(newWs));
            this.core.layouts.retileWorkspace(newWs);
        }
    }

    onWorkspaceChanged(win) {
        // A fixed group's window is shown on every workspace: mutter reports
        // each workspace switch as a change. Its order stays with the
        // workspace it came from.
        const monitors = this.core.monitors;
        if (monitors.fixedConn(monitors.windowConn(win)) || monitors.changedByMutter(win)) return;
        this.followWorkspace(win);
    }

    connectWindowSignals(win) {
        if (win._plaidSignalsConnected) return;
        win._plaidSignalsConnected = true;
        if (!this.core._windowSignals)
            this.core._windowSignals = new Map();
        const sigIds = [];
        sigIds.push({ emitter: win, id: this.connectObject(win, 'position-changed', () => {
            this.core.borders.noteGeometry(win);
            this.convertMaximizedToGaps(win);
            this.releaseSideTile(win);
            this.trackFloatGeometry(win);
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'size-changed', () => {
            this.core.borders.noteGeometry(win);
            this.convertMaximizedToGaps(win);
            this.releaseSideTile(win);
            this.trackFloatGeometry(win);
            // Settle window (event-driven client-resize correction): a
            // freshly placed window can be re-sized by the client itself
            // (Firefox's session restore) — correct it the INSTANT the
            // size-changed fires, with the tight tolerance + direct
            // re-place. After the window settles, the normal (16px/retile)
            // path takes over so user resizes are free.
            if (win._plaidSettleUntil && win._plaidSettleUntil > Date.now()) {
                this.core.debugLog(`settle event: ${win.get_wm_class_instance() || '?'} remaining=${Math.round((win._plaidSettleUntil - Date.now()) / 1000)}s`);
                this.core.grab.maybeReassertSlot(win, 4, 'direct');
            } else {
                this.core.grab.maybeReassertSlot(win);
            }
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'notify::wm-class', () => {
            this.onWindowIdentityChanged(win);
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'notify::gtk-application-id', () => {
            this.onWindowIdentityChanged(win);
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'notify::title', () => {
            this.onWindowIdentityChanged(win);
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'notify::workspace', () => {
            if (!this.core._settings || !this.core._backgroundAppParkingWs) return;
            if (win.get_workspace() === this.core._backgroundAppParkingWs)
                this.core.bgApp.evacuateParkingWorkspace();
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'notify::window-type', () => {
            this.onWindowIdentityChanged(win);
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'unmanaging', () => this.core.actions.noteClosing(win)) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'unmanaged', () => this.removeWindow(win)) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'workspace-changed', () => {
            this.onWorkspaceChanged(win);
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'notify::minimized', () => {
            // Scratch members are float-class but stay in _windowWorkspaces
            // (scratch-add never un-manages them), so their minimize /
            // unminimize from the scratchpad choreography fired a workspace
            // retile here on EVERY toggle — the animated path moved the
            // blurred tiled windows around the reveal, and their
            // constraint-bound blur siblings lagged a frame → transient blur
            // smears at the trailing (right/bottom) edges of the windows
            // ("2 blur glitch areas" when revealing the
            // scratchpad). A float's minimized state never changes the tiled
            // layout — skip the retile. _scratchpadRemove still retiles
            // explicitly, so the intentional path is unaffected. A
            // fullscreen tile does retile: its kept leaf would leave a hole.
            if (this.floatsWhenWindowed(win)) return;
            const ws = win.get_workspace();
            if (ws) this.core.layouts.retileWorkspace(ws);
        }) });
        sigIds.push({ emitter: win, id: this.connectObject(win, 'notify::fullscreen', () => {
            // Leaving fullscreen, mutter restores the frame saved on entry,
            // stale if the layout changed since. Each toggle starts a fresh
            // landing record: misses do not pile up across toggles.
            if (!this.core._settings) return;
            this.core.placement.releaseLanding(win);
            if (win.is_fullscreen() || this.floatsWhenWindowed(win)) return;
            const ws = win.get_workspace();
            if (ws) this.core.layouts.retileWorkspace(ws);
        }) });
        const actor = win.get_compositor_private();
        if (actor)
            sigIds.push({ emitter: actor, id: this.connectObject(actor, 'destroy', () => this.removeWindow(win)) });
        this.core._windowSignals.set(win, sigIds);
    }

    disconnectWindowSignals(win) {
        if (!this.core._windowSignals) return;
        const sigIds = this.core._windowSignals.get(win);
        if (sigIds) {
            for (const { id } of sigIds) {
                this.disconnectToken(id);
            }
            this.core._windowSignals.delete(win);
        }
        win._plaidSignalsConnected = false;
    }

    // A float found at enable. A native maximize made while Plaid was off
    // replaces its gapped state, and its rect is the one it has now.
    adoptFloat(win, convert) {
        if (win.is_maximized()) {
            this.core._gappedMaxSet.delete(win);
            this.core._floatMaxRects.delete(win);
        }
        this.trackFloatGeometry(win);
        if (convert) this.convertMaximizedToGaps(win);
        this.connectFloatHooks(win);
    }

    // A restored window the resume pass did not add (a float kept in the
    // maps by a late float rule) gets its signals back, so its close still
    // removes it.
    reconnectRestored() {
        for (const win of this.core._windowWorkspaces.keys()) {
            if (win.get_compositor_private()) this.connectWindowSignals(win);
        }
    }

    connectFloatHooks(win) {
        if (!this.core._settings || !this.core._floatHooks || this.core._floatHooks.has(win)) return;
        const ids = [
            this.connectObject(win, 'position-changed', () => {
                this.core.borders.noteGeometry(win);
                this.convertMaximizedToGaps(win);
                this.trackFloatGeometry(win);
            }),
            this.connectObject(win, 'size-changed', () => {
                this.core.borders.noteGeometry(win);
                this.convertMaximizedToGaps(win);
                this.trackFloatGeometry(win);
            }),
        ];
        ids.push(this.connectObject(win, 'unmanaged', () => {
            this.disconnectFloatHooks(win);
            // Floats never pass through _removeWindow — prune the per-window
            // state their flair created, or every closed float/popup leaks a
            // widget, an effect, and map entries for the session (and the
            // stale border map keeps the gradient animation tick alive with
            // no live windows).
            this.core.borders.removeBorder(win); // border + ring + mask
            this.core._floatMaxRects.delete(win);
            this.core._gappedMaxSet.delete(win);
            this.core._scratchpadWindows.delete(win);
            this.core._toggleFloatWindows.delete(win);
            this.core._savedRects.delete(win);
        }));
        this.core._floatHooks.set(win, ids);
    }

    disconnectFloatHooks(win) {
        if (!this.core._floatHooks) return;
        const ids = this.core._floatHooks.get(win);
        if (!ids) return;
        for (const id of ids) {
            this.disconnectToken(id);
        }
        this.core._floatHooks.delete(win);
    }

    refreshWorkspaceIndices() {
        for (const win of this.core._windowWorkspaces.keys()) {
            const ws = win.get_workspace();
            if (ws)
                this.core._windowWSIndices.set(win, this.core.geometry.wsIndex(ws));
            else
                this.core._windowWSIndices.delete(win);
        }
    }

    // Every monitor's; a layout takes its group's (monitors.getWindowsForGroup).
    // A window a layout can hold: a normal, visible, taskbar window that is
    // not the Background App.
    tileCandidate(w) {
        if (w.get_window_type() !== Meta.WindowType.NORMAL) return false;
        if (w.is_skip_taskbar() || w.minimized) return false;
        return w !== this.core._backgroundAppWin;
    }

    // The windows on screen with `workspace`: its own and, while it is the
    // active one, every fixed group's (monitors.fixedConn), whichever
    // workspace's order holds them.
    getVisibleWindows(workspace) {
        const monitors = this.core.monitors;
        const own = this.getWindowsForWorkspace(workspace);
        if (!monitors.onlyPrimary() || workspace !== global.workspace_manager.get_active_workspace())
            return own;
        const out = own.filter(w => !monitors.fixedConn(monitors.windowConn(w)));
        for (const mon of monitors.tiledMonitors()) {
            if (monitors.fixedMon(mon)) out.push(...monitors.getWindowsForGroup(workspace, mon));
        }
        return out;
    }

    getWindowsForWorkspace(workspace) {
        const order = this.getWorkspaceOrder(workspace);
        const targetIndex = this.core.geometry.wsIndex(workspace);
        return order.filter(w => {
            if (!this.tileCandidate(w)) return false;
            // Membership by LIVE workspace object. The stored index goes stale
            // when the shell's dynamic-workspace check removes the empty BGAPP
            // parking while Plaid is disabled — every workspace then shifts
            // down, and an index comparison silently filters out every tiled
            // window (no Flair, no retile). Floats bypass this and kept working,
            // which was the tell.
            const live = w.get_workspace();
            if (live)
                return live === workspace;
            return this.core._windowWSIndices.get(w) === targetIndex;
        });
    }

    reassertFloatingTransients() {
        if (!this.core._settings || !this.core._settings.get_boolean('enabled'))
            return false;
        let moved = false;
        const index = (w) => {
            const a = w.get_compositor_private();
            // get_child_index() does not exist on Clutter.Actor in
            // GNOME 50/51 — the helper threw on every call (swallowed
            // by the outer catch) and this whole routine was dead.
            // get_children() returns a fresh array, so indexOf tracks
            // live order — required because raises inside this routine
            // mutate the child order (a prebuilt map would go stale).
            return a && a.get_parent() === global.window_group
                ? global.window_group.get_children().indexOf(a) : -1;
        };
        // ACTIVE WORKSPACE ONLY: raising/reordering windows on inactive
        // (hidden) workspaces mutates window_group child order →
        // ::children-changed → a full stage queue_redraw → every
        // blur re-renders — a visible flash on the
        // workspace being switched TO, even though the reordered actors
        // are on the leaving workspace (the "unfocused float → redraw
        // jank" case: an unfocused float sits below the top tile, so
        // every switch re-raised it and repainted the whole stage).
        // Inactive-workspace floats are re-asserted when their
        // workspace activates (ws-changed + restacked + the 50ms
        // settle poll), so scoping to the active workspace loses
        // nothing.
        const activeWs = global.workspace_manager.get_active_workspace();
        if (activeWs) {
            const order = activeWs.list_windows();
            // The tiled stack = windows Plaid actually manages AND that
            // are not floating. Everything else — float-listed windows,
            // transients, and UNMANAGED windows (non-NORMAL types like
            // Steam's "Update News" child that the tiler never claims)
            // — is naturally floating and must be re-raised above the
            // tiles on restacks/workspace changes. The old "not
            // _isFloating" bucket lumped the unmanaged windows into the
            // tiles, so they sank below them.
            const tiled = order.filter(w => this.core._windowWorkspaces.has(w) && !this.isFloating(w));
            // Floats: reposition each float's actor above the topmost
            // tiled actor — pure compositor layering, no meta above state.
            // Transients are included: a floating transient of a TILED
            // parent (e.g. a floating Steam child window) would otherwise
            // sink below the tiles on restacks/workspace changes (loop 2
            // only covers transients of floating parents).
            for (const win of order) {
                if (tiled.includes(win) || win === this.core._backgroundAppWin) continue;
                const a = win.get_compositor_private();
                if (!a || a.get_parent() !== global.window_group) continue;
                // Pre-stage raises even for HIDDEN floats (minimized DDT/scratch,
                // a not-yet-committed XWayland window): reordering a
                // hidden actor changes no pixels, and at ws-switch time
                // we're inside mutter's switch animation (repaints are
                // masked there) — so raising BEFORE the show is free,
                // while raising AFTER it (the old `!a.visible` skip
                // forced a post-show raise) caused a visible stage
                // repaint — the "X11 float arrival flash". The float
                // then shows already above the tiles: no pop, no
                // correction repaint. The sibling-overlap risk this
                // skip used to guard is owned by the visibility sync in
                // _syncBlurStackingNow (a hidden source keeps its
                // sibling hidden). The active-workspace-only scope above
                // already excludes hidden floats on other workspaces.
                let topTiledIdx = -1;
                let topTiledActor = null;
                for (const t of tiled) {
                    const ti = index(t);
                    if (ti > topTiledIdx) {
                        topTiledIdx = ti;
                        topTiledActor = t.get_compositor_private();
                    }
                }
                if (topTiledActor && index(win) < topTiledIdx) {
                    // win.raise() (mutter-native) instead of a Clutter
                    // set_child_above_sibling: a Clutter reorder emits
                    // ::children-changed → full-stage queue_redraw —
                    // the whole screen re-renders (every blur/mask
                    // offscreen re-captures) as an extra frame at a
                    // quiet moment = the "switch arrival flash". A
                    // mutter raise carries REGIONAL damage (smooth, like
                    // a focus click) and — crucially — updates MUTTER'S
                    // OWN internal z, so the reveal choreography can't
                    // undo it (the Clutter-only reorder fought mutter's
                    // z on every restack — the root of the float-sink
                    // tug-of-war). raise() is one-shot, unlike
                    // make_above (the persistent above-state that broke
                    // Qt popups historically).
                    win.raise();
                    moved = true;
                }
            }
            // Transients above their floating parents.
            for (const win of order) {
                const parent = win.get_transient_for();
                if (!parent || !this.isFloating(parent)) continue;
                const a = win.get_compositor_private();
                const pa = parent.get_compositor_private();
                if (!a || !pa || a.get_parent() !== global.window_group) continue;
                // Same pre-stage + mutter-native rationale as loop 1: raise() puts
                // the transient at the top of the stack (above its
                // parent too) with regional damage and a persistent
                // mutter z.
                if (index(win) >= 0 && index(win) < index(parent)) {
                    if (this.core._stackDiagnostics && !this.core._stackDiagnostics.has(win.get_id())) {
                        this.core._stackDiagnostics.add(win.get_id());
                        this.core.debugLog(`stack reassert: transient ${win.get_id()} re-positioned above ${parent.get_wm_class_instance() || '?'}`);
                    }
                    win.raise();
                    moved = true;
                }
            }
        }
        return moved;
    }

    moveWindow(win, x, y, w, h) {
        if (!win || win.is_fullscreen()) return;
        if (!win.get_workspace()) return;
        const rect = win.get_frame_rect();
        if (rect.width === 0 || rect.height === 0) return;
        if (win.is_maximized()) {
            { win.unmaximize(); }
        }
        if (this.core._animTargets) {
            this.core._animTargets.set(win, { x, y, w, h });
            return;
        }
        const actor = win.get_compositor_private();
        if (actor) actor.remove_all_transitions();
        win.move_resize_frame(true, x, y, w, h);
    }

    convertMaximizedToGaps(win) {
        if (!this.core._settings || !win) return;
        if (!this.core._settings || !this.core._settings.get_boolean('enabled')) return;
        if (this.core._dropdownWin === win) return;
        if (win.is_fullscreen() || !win.is_maximized()) return;
        if (this.isFloating(win)) {
            this.handleFloatMaximize(win);
            return;
        }
        const ws = win.get_workspace();
        if (!ws) return;
        let workArea = null;
        {
            workArea = ws.get_work_area_for_monitor(win.get_monitor());
        }
        if (!workArea) return;
        const rect = this.core.geometry.singleWindowRect(workArea);
        if (!rect) return;
        this.core.debugLog(`maximize: converting to gapped rect=(${rect.x},${rect.y},${rect.w},${rect.h})`);
        { win.unmaximize(); }
        this.moveWindow(win, rect.x, rect.y, rect.w, rect.h);
    }

    // A tiled window that mutter tiled to a screen half (maximized on one
    // axis: an edge drop, Super+Left/Right) goes back to its slot, in every
    // tiling layout, as a Hyprland tile never leaves its layout. GNOME's own
    // edge-tiling setting is left alone. Not during a grab: the size-changed
    // of a tile made at the release comes after it.
    releaseSideTile(win) {
        if (!this.core._settings || this.core._shuttingDown || !win) return false;
        if (!this.core._settings.get_boolean('enabled') || this.core._grabOp) return false;
        if (!win.get_maximize_flags || win.get_maximize_flags() === 0 || win.is_maximized()) return false;
        if (win.is_fullscreen() || this.isFloating(win) || !this.core._windowWorkspaces.has(win)) return false;
        const ws = win.get_workspace();
        const mon = this.core.monitors.windowMon(win);
        if (!ws || mon < 0 || !this.core.monitors.groupPlaces(ws, mon))
            return false;
        this.core.debugLog(`side tile: released ${win.get_wm_class_instance() || '?'} id=${win.get_id()} ` +
            `ws=${this.core.geometry.wsIndex(ws)} flags=${win.get_maximize_flags()}`);
        win.unmaximize();
        this.core.layouts.retileWorkspace(ws);
        return true;
    }

    handleFloatMaximize(win) {
        if (this.core._gappedMaxSet.has(win)) {
            const saved = this.core._floatMaxRects.get(win);
            { win.unmaximize(); }
            if (saved && saved.w > 0) {
                this.core.debugLog(`float maximize: restoring (${saved.x},${saved.y},${saved.w},${saved.h})`);
                this.applyFloatRect(win, saved.x, saved.y, saved.w, saved.h, (success) => {
                    if (success) this.core._gappedMaxSet.delete(win);
                });
            } else {
                this.core._gappedMaxSet.delete(win);
            }
            return;
        }
        if (!this.core._floatMaxRects.has(win)) {
            this.core.debugLog('float maximize: no saved rect, leaving window normally maximized');
            return;
        }
        const ws = win.get_workspace();
        if (!ws) return;
        let workArea = null;
        {
            workArea = ws.get_work_area_for_monitor(win.get_monitor());
        }
        if (!workArea) return;
        const rect = this.core.geometry.singleWindowRect(workArea);
        if (!rect) return;
        this.core.debugLog(`float maximize: gapped rect=(${rect.x},${rect.y},${rect.w},${rect.h})`);
        this.core._gappedMaxSet.add(win);
        this.applyFloatRect(win, rect.x, rect.y, rect.w, rect.h);
    }

    applyFloatRect(win, x, y, w, h, onDone) {
        let retries = 0;
        const apply = () => {
            if (!this.core._settings) return false;
            if (!win.get_workspace()) return false;
            {
                if (win.is_maximized()) win.unmaximize();
            }
            this.moveWindow(win, x, y, w, h);
            const f = win.get_frame_rect();
            if (f.x === x && f.y === y && f.width === w && f.height === h) {
                if (onDone) { { onDone(true); } }
                return false;
            }
            retries++;
            if (retries >= 15) {
                if (onDone) { { onDone(false); } }
                return false;
            }
            return true;
        };
        const retry = () => {
            if (!this.core._settings) return GLib.SOURCE_REMOVE;
            return apply() ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        };
        if (apply())
            this.core.signals.addTimeout(100, retry);
    }

    trackFloatGeometry(win) {
        if (!this.core._floatMaxRects || !win) return;
        if (!this.isFloating(win) || win.is_maximized()) return;
        if (this.core._gappedMaxSet.has(win)) return;
        const f = win.get_frame_rect();
        if (f.width > 0 && f.height > 0)
            this.core._floatMaxRects.set(win, { x: f.x, y: f.y, w: f.width, h: f.height });
    }

    onWindowIdentityChanged(win) {
        if (!this.core._settings || !win) return;
        this.core.debugLog(`identity: ${this.core.winClassCandidates(win).join('/') || '?'} appId=${win.get_gtk_application_id() || '?'} ` +
            `ws=${this.core.geometry.wsIndex(win.get_workspace())} managed=${this.core._windowWorkspaces.has(win)}`);
        // Desktop-icon providers can look like a normal window at map time and
        // only resolve to DESKTOP / com.rastersoft.ding later. Never let one
        // stay in the tiler or keep Flair attached: it is a full-screen tile
        // that poisons every target.
        if (this.isDesktopWindow(win)) {
            if (this.core._windowWorkspaces.has(win)) {
                this.core.debugLog('desktop window: un-tiling after late identity');
                this.removeWindow(win);
            }
            this.core.borders.removeBorder(win);
            this.core.masks.removeMask(win);
            this.core.blur.removeBlur(win);
            // It may have been hidden by the new-window choreography before
            // its identity resolved; the desktop surface must stay visible.
            const actor = win.get_compositor_private();
            if (actor) {
                actor.visible = true;
                actor.set_opacity(255);
            }
            return;
        }
        // Backstop for the Extensions app / prefs window: its wm-class and GTK
        // app id can resolve AFTER the window was already added to the tiler.
        // If it identifies as the Extensions app now, un-tile it and restore
        // the layout so opening prefs never leaves the workspace rearranged.
        if (this.core.bgApp.isExtensionsAppWindow(win)) {
            if (this.core._windowWorkspaces.has(win)) {
                this.core.debugLog('extensions app: un-tiling settings window (late identity)');
                const ws = win.get_workspace();
                // Nothing places it now: show it before its state goes.
                this.releaseSpawnHide(win);
                this.removeWindow(win);
                if (ws) this.core.layouts.retileWorkspace(ws);
            }
            return;
        }
        if (!this.isFloating(win)) {
            this.prePlaceNewWindow(win);
            return;
        }
        const ws = win.get_workspace();
        // A fullscreen tile keeps its leaf (video players retitle constantly).
        const mon = this.core.monitors.windowMon(win);
        if (ws && !this.isFullscreenTile(win, ws, mon)) {
            const key = this.core.monitors.groupObjFor(ws, this.core.monitors.windowConn(win));
            const tree = this.core._bspTrees.get(key);
            if (tree && this.core.bsp.bspCollectWindows(tree).includes(win)) {
                this.core._bspTrees.set(key, this.core.bsp.bspRemove(tree, win));
                this.core.layouts.retileWorkspace(ws);
            }
        }
        // The window may be in the maximized state from mutter's map-time
        // auto-maximize (a pre-map full-area slot > 80% of the work area) —
        // _restoreFloatNaturalRect refuses maximized windows, so undo the
        // state first, then restore the spawn rect captured at _addWindow.
        if (win.is_maximized()) {
            { win.unmaximize(); }
        }
        // A pre-placed window is tile-sized: restore it too, but only while it
        // is being placed, or a floated one snaps back on every title change.
        this.restoreFloatNaturalRect(win, !!win._plaidPrePlaced && !!this.core._newWindowSet?.has(win));
        // Reveal: the window can be pending-hidden from the tiled
        // choreography (actor.visible=false, opacity 0) when its
        // identity resolved late to floating — nothing else reveals it, so
        // it would sit invisible until the 2.5s safety timer. Reveal now.
        // GUARD: a DELIBERATELY minimized window (the scratch layer, or the
        // user's own minimize) must never be force-shown by an identity /
        // title notify — GTK re-applies titles on state changes, so this
        // reveal un-minimized scratch windows within milliseconds of the
        // scratch-add's minimize (the "add does nothing" bug: hide →
        // instant re-show → net zero on screen).
        if (win.minimized) {
            this.core.debugLog(`float reveal skipped (minimized): ${win.get_wm_class_instance() || '?'}`);
            return;
        }
        // Only a window Plaid hides: any other float is left as it is.
        if (this.isSpawnHidden(win)) this.core.debugLog(`float reveal: ${win.get_wm_class_instance() || '?'}`);
        this.releaseSpawnHide(win);
    }

    restoreFloatNaturalRect(win, force = false) {
        if (!this.core._savedRects || !this.core._savedRects.has(win)) return;
        if (win.is_fullscreen() || win.is_maximized()) return;
        const saved = this.core._savedRects.get(win);
        if (!saved || saved.w === 0) return;
        const frame = win.get_frame_rect();
        if (frame.width === 0) return;
        const ws = win.get_workspace();
        if (!ws) return;
        let workArea = null;
        {
            workArea = ws.get_work_area_for_monitor(win.get_monitor());
        }
        if (!this.core.geometry.isValidWorkArea(workArea)) return;
        if (!force && (frame.width < workArea.width - 20 || frame.height < workArea.height - 20)) return;
        this.core.debugLog(`float: restoring natural rect (${saved.x},${saved.y},${saved.w},${saved.h})`);
        this.moveWindow(win, saved.x, saved.y, saved.w, saved.h);
    }

    reapplyFloatRules() {
        if (!this.core._settings) return;
        for (let i = 0; i < global.workspace_manager.get_n_workspaces(); i++) {
            const ws = global.workspace_manager.get_workspace_by_index(i);
            for (const win of ws.list_windows()) {
                if (this.isFloating(win)) {
                    this.restoreFloatNaturalRect(win);
                }
            }
        }
        this.core.borders.updateBorders();
    }

    capturePosition(win) {
        if (!this.core._savedRects || this.core._savedRects.has(win)) return;
        {
            const frame = win.get_frame_rect();
            if (frame.width > 0 && frame.height > 0)
                this.core._savedRects.set(win, { x: frame.x, y: frame.y, w: frame.width, h: frame.height });
        }
    }

    restoreSavedPositions() {
        if (!this.core._savedRects) return;
        for (const [win, rect] of this.core._savedRects) {
            {
                if (!win.get_compositor_private() || win.is_fullscreen()) continue;
                win.move_resize_frame(true, rect.x, rect.y, rect.w, rect.h);
            }
        }
        this.core._savedRects.clear();
    }

    repositionWindow(window, ws) {
        if (!window || !ws || !this.core._settings) return;
        const [px, py] = global.get_pointer();
        const monitors = this.core.monitors;
        const mon = monitors.windowMon(window);
        const ptrMon = monitors.monitorAt(px, py);
        // The drop's monitor is the pointer's: the grab end keeps it.
        monitors.grabDropped(window);
        if (ptrMon >= 0 && ptrMon !== mon) {
            if (monitors.monitorTiled(ptrMon))
                this.dropOnGroup(window, ws, ptrMon, px, py);
            else
                monitors.moveWindowToGroup(window, monitors.monConn(ptrMon), 'drop');
            return;
        }
        if (!monitors.groupPlaces(ws, mon)) return;
        const tiled = monitors.getWindowsForGroup(ws, mon).filter(w => !this.isFloating(w));
        if (tiled.length <= 1) return;

        const layout = this.getWorkspaceLayout(ws, mon);
        if (isSpiralLayout(layout)) {
            if (!this.core.spiral.drop(window, ws, mon, px, py)) return;
        } else if (isBspLayout(layout)) {
            const tree = this.core.bsp.bspGetTree(ws, mon);
            const workArea = monitors.monitorWorkArea(ws, mon);
            if (!tree || !this.core.geometry.isValidWorkArea(workArea)) return;
            // The slot under the clamped pointer, else the closest: a drop in a
            // gap or over the top bar is not lost (the preview showed it).
            const target = this.core.geometry.dropTargetAt(
                this.core.bsp.bspSlotRects(this.core.bsp.bspClone(tree), workArea, ws, mon), workArea, px, py, mon);
            // Dropping the dragged window on its OWN leaf (or on a leaf the
            // removal merges away) must leave the tree untouched: the old
            // code removed the window and never re-inserted it, so the
            // follow-up retile re-added it as the "newest" leaf — a silent
            // arrangement reshuffle (and the reshuffled shape got persisted).
            if (!target || target === window) return;
            const newTree = this.core.dragPreview.dwindleDropTree(this.core.bsp.bspClone(tree), window, target, workArea, ws, mon);
            if (newTree) this.core.bsp.bspSetTree(ws, mon, newTree);
        } else {
            const targetIdx = this.core.layouts.computeMasterStackDropTarget(ws, px, py, mon);
            if (targetIdx < 0) return;

            const order = this.getWorkspaceOrder(ws);
            // The drop target is expressed in TILED-only index space
            // (master=0, stack=1..N-1) while the order interleaves
            // toggle-floated windows — comparing/splicing across the two
            // spaces placed the window at the wrong relative position
            // whenever a float was interleaved. Map
            // both sides to the tiled space, then back to the order. The
            // order holds every monitor's windows: count this group's only.
            const tiledIdx = tiled.indexOf(window);
            if (tiledIdx === -1) return;
            const currentIdx = order.indexOf(window);
            if (currentIdx === -1 || tiledIdx === targetIdx) return;

            order.splice(currentIdx, 1);
            const adjustedTarget = targetIdx > tiledIdx ? targetIdx - 1 : targetIdx;
            const conn = monitors.windowConn(window);
            const inGroup = w => !this.isFloating(w) && !w.minimized && !w.is_skip_taskbar() &&
                w.get_window_type() === Meta.WindowType.NORMAL && monitors.windowConn(w) === conn;
            let insertIdx = order.length;
            let tiledSeen = 0;
            for (let i = 0; i < order.length; i++) {
                const w = order[i];
                if (!inGroup(w)) continue;
                if (tiledSeen === adjustedTarget) {
                    insertIdx = i;
                    break;
                }
                tiledSeen++;
            }
            order.splice(insertIdx, 0, window);
            const tiledOnly = order.filter(inGroup);
            if (layout === 'centered-master-stack')
                this.core.layouts.retileCenteredMasterStack(ws, tiledOnly, null, mon);
            else
                this.core.layouts.retileMasterStack(ws, tiledOnly, null, mon);
        }
        // A drop-swap restructured the tree/order directly (not every path
        // here goes through _doRetileWorkspace) — persist the new
        // arrangement (debounced) so it survives a login.
        this.core.persistence.scheduleSaveLayouts();
    }

    // The ratio of the split nearest the drop target, for the split the
    // drop makes there.
    dwindleDropRatio(tree, targetWin) {
        const path = [];
        this.core.bsp.bspFindPath(tree, targetWin, path);
        for (let i = path.length - 1; i >= 0; i--) {
            if (path[i].type === 'split' && path[i].ratio > 0 && path[i].ratio < 1)
                return path[i].ratio;
        }
        return null;
    }

    // A drop on another monitor: the window leaves its group for the one
    // under the pointer, at the slot the preview showed
    // (dragPreview.crossDropPlan).
    dropOnGroup(win, ws, mon, px, py) {
        // No slot under the pointer: it still joins that monitor's layout.
        const plan = this.core.dragPreview.crossDropPlan(win, ws, mon, px, py) ?? {};
        const tree = plan.tree ? plan.tree() : null;
        if (!this.core.monitors.moveWindowToGroup(win, this.core.monitors.monConn(mon), 'drop')) return;
        if (tree) this.core.bsp.bspSetTree(ws, mon, tree);
        if (plan.before) {
            const order = this.getWorkspaceOrder(ws);
            const at = order.indexOf(win);
            if (at !== -1) order.splice(at, 1);
            const before = order.indexOf(plan.before);
            order.splice(before === -1 ? order.length : before, 0, win);
        }
        this.core.persistence.scheduleSaveLayouts();
    }

    destroy() {
        if (this.core._floatHooks) {
            for (const win of [...this.core._floatHooks.keys()])
                this.disconnectFloatHooks(win);
        }
        if (this.core._windowWorkspaces) {
            for (const win of [...this.core._windowWorkspaces.keys()]) {
                this.disconnectWindowSignals(win);
                win._plaidTickSent = null;
                win._plaidOpenBox = null;
                // Nothing reveals it once Plaid is off.
                if (!this.core._shuttingDown && this.isSpawnHidden(win))
                    this.showSpawnHidden(win);
                if (win._plaidInvisibleTimer) {
                    this.core.signals.removeSource(win._plaidInvisibleTimer);
                    win._plaidInvisibleTimer = 0;
                }
                if (win._plaidSettlePollId) {
                    this.core.signals.removeSource(win._plaidSettlePollId);
                    win._plaidSettlePollId = 0;
                }
            }
        }
        super.destroy();
    }
}
