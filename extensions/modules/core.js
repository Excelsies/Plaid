// PlaidCore — owns the extension state and composes the subsystem classes.
// The extension entry point only creates this object and asks it to enable
// or destroy itself.

import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { sessionState } from './session-state.js';
import { Geometry } from './geometry.js';
import { Bsp } from './bsp.js';
import { BorderMath } from './border-math.js';
import { Blur } from './blur.js';
import { BackgroundApp } from './background-app.js';
import { Masks } from './mask.js';
import { Borders } from './borders.js';
import { Keybindings } from './keybindings.js';
import { Scratchpad } from './scratchpad.js';
import { DropdownTerminal } from './dropdown-terminal.js';
import { PointerFocus } from './pointer-focus.js';
import { WorkspacePill } from './workspace-pill.js';
import { Workspaces } from './workspaces.js';
import { Placement } from './placement.js';
import { Grab } from './grab.js';
import { Windows } from './windows.js';
import { Layouts } from './layouts.js';
import { Persistence } from './persistence.js';
import { ProcInfo } from './proc-info.js';
import { Signals } from './signals.js';
import { Actions } from './actions.js';
import { DragPreview } from './drag-preview.js';
import { Updater } from './updater.js';
import { DragScroll } from './drag-scroll.js';
import { Monitors } from './monitors.js';
import { Transforms } from './transforms.js';
import { Spiral } from './spiral.js';

export class PlaidCore {
    constructor(ext) {
        this.ext = ext;

        this.geometry = new Geometry(this);
        this.bsp = new Bsp(this);
        this.borderMath = new BorderMath(this);
        this.blur = new Blur(this);
        this.bgApp = new BackgroundApp(this);
        this.masks = new Masks(this);
        this.borders = new Borders(this);
        this.keybindings = new Keybindings(this);
        this.scratchpad = new Scratchpad(this);
        this.dropdown = new DropdownTerminal(this);
        this.pointerFocus = new PointerFocus(this);
        this.workspacePill = new WorkspacePill(this);
        this.workspaces = new Workspaces(this);
        this.placement = new Placement(this);
        this.grab = new Grab(this);
        this.windows = new Windows(this);
        this.layouts = new Layouts(this);
        this.persistence = new Persistence(this);
        this.procInfo = new ProcInfo(this);
        this.signals = new Signals(this);
        this.actions = new Actions(this);
        this.dragPreview = new DragPreview(this);
        this.updater = new Updater(this);
        this.dragScroll = new DragScroll(this);
        this.monitors = new Monitors(this);
        this.transforms = new Transforms(this);
        this.spiral = new Spiral(this);
    }

    compileTitlePatterns(titles) {
        const patterns = [];
        for (const t of titles || []) {
            if (t.includes('*'))
                patterns.push(new RegExp('^' + t.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'));
        }
        return patterns;
    }

    floatingTitleMatches(title) {
        if (!title) return false;
        if (this._floatingTitles && this._floatingTitles.has(title)) return true;
        const patterns = this._floatingTitlePatterns;
        if (!patterns) return false;
        for (const re of patterns) {
            if (re.test(title)) return true;
        }
        return false;
    }

    winClassCandidates(win) {
        const out = [];
        const inst = win.get_wm_class_instance();
        if (inst) out.push(inst.toLowerCase());
        const cls = win.get_wm_class();
        if (cls) out.push(cls.toLowerCase());
        const app = win.get_gtk_application_id();
        if (app) out.push(app.toLowerCase());
        return out;
    }

    floatClassMatches(win) {
        if (!this._floatingClasses) return false;
        for (const c of this.winClassCandidates(win)) {
            if (this._floatingClasses.has(c)) return true;
        }
        return false;
    }

    debugLog(...args) {
        if (!this._settings) return;
        if (!this._settings.get_boolean('debug')) return;
        // console.debug is dropped by GNOME Shell's console bridge and never
        // reaches the journal; console.log is both EGO-safe (console.*, not
        // the shell's log()) and visible in journalctl behind the debug gate.
        console.log(`[plaid] ${args.join(' ')}`);
    }

    currentTime() {
        return global.get_current_time();
    }

    enable() {
        const wasEnabled = sessionState.enabledThisShell;
        sessionState.enabledThisShell = true;

        this._settings = this.ext.getSettings();
        this._floatingClasses = new Set(this._settings.get_strv('float-windows'));
        this._popupWindowApps = new Set(this._settings.get_strv('popup-window-apps'));
        this._floatingTitles = new Set(this._settings.get_strv('float-titles'));
        this._floatingTitlePatterns = this.compileTitlePatterns(this._floatingTitles);
        this._floatProcessCache = new Map();
        this._minSizeOverrides = this.bsp.parseMinSizeOverrides(this._settings.get_strv('min-window-sizes'));
        if (this._minSizeOverrides.size > 0)
            this.debugLog(`min-sizes: ${[...this._minSizeOverrides.entries()].map(([k, v]) => `${k}=${v.w}x${v.h}`).join(', ')} (override loaded)`);
        this._windowBorders = new Map();
        this._scratchpadRings = new Map();
        this._windowMasks = new Map();
        this._windowBlurs = new Map();
        this._sourceIds = new Set();
        this.signals.addIdle(() => {
            this.blur.purgeOrphanBlurs();
            return false;
        });
        this._workspaceOrders = new Map();
        this._windowWorkspaces = new Map();
        this._windowWSIndices = new Map();
        // Each window's group monitor (connector); changes only through
        // monitors.moveWindowToGroup / swapAcrossGroups (and the rename of an
        // index stand-in in syncKeyedPrimary).
        this._windowMonitors = new Map();
        this._groupObjs = new Map();
        // Fixed groups (monitors.fixedConn), one object per connector.
        this._fixedGroupObjs = new Map();
        // Windows of a removed monitor moved to an unused workspace
        // (monitors.regroupWindows): window -> monitors.recordFor;
        // the target per "conn|source index"; the workspaces made for it; the
        // groups laid out as on the removed monitor: workspace -> {key, conn,
        // home, shown, now, displaced}; a former primary's groups until the next regroup.
        this._evacuated = new Map();
        this._evacTargets = new Map();
        this._createdEvacTargets = new Set();
        this._evacGroups = new Map();
        this._exPrimaries = null;
        this._monitorConnCache = null;
        this._monitorConnPartial = false;
        // A burst of monitor changes waiting for its settled pass (Monitors).
        this._monitorsSettling = false;
        this._monitorSettleId = 0;
        this._monitorSettleFirst = 0;
        this._monitorSettleRetries = 0;
        this._tiledMonitorsCache = null;
        this._keyedPrimary = this.resumeKeyedPrimary(wasEnabled);
        this._resumeMonitorsMoved = false;
        this._regroupId = 0;
        this._grabbedWindow = null;
        this._grabDropped = false;
        this._slotReassertTimes = new Map();
        this._workspaceLayouts = new Map();
        this._lastRetileTimes = new Map();
        this._masterRatios = new Map();
        this._stackRatios = new Map();
        this._bspTrees = new Map();
        this._dwindleLeafSigs = new Map();
        this._bspLaidOutAs = new Map();
        this._lastFocusedPerWorkspace = new Map();
        this._savedRects = new Map();
        this._workspaceLayoutsSaveId = 0;
        this._saveDirtySince = 0;
        this._layoutSaveClosed = false;
        this._stackSettleId = 0;
        this._conflictScanId = 0;
        this._keybindChangeIds = [];
        this._gnomeKeysHooked = false;
        this._backgroundAppCloneWatchId = 0;
        this._backgroundAppSpawnRetries = 0;
        this.persistence.loadPersistedLayoutRules();
        this._pendingRetileIds = new Map();
        this._pendingBorderId = 0;
        this._queuedAnimWorkspaces = new Set();
        this._deferredReassertWins = new Set();
        this._animStartedAt = 0;
        this._animProgressAt = 0;
        this._animGen = 0;
        this._animWorkspace = null;
        this._animTransformRun = false;
        this._animTickLeft = 0;
        this._transformStates = new Map();
        this._transformTimeline = null;
        this._liveSent = null;
        this._liveStretched = null;
        this._dragGhost = null;
        this._dropGhost = null;
        this._dwindleDropCache = null;
        this._dragShrunk = null;
        this._landings = new Map();
        this._observedMinSizes = new Map();
        this._pendingWarp = new Set();
        this._retileAfterGrab = new Set();
        this._pinnedAdjustCounts = new Map();
        this._stackDiagnostics = new Set();
        this._toggleFloatWindows = new Set();
        // Flair a key turned on or off for one window while it is open:
        // window -> {border, corners, blur}, each set or absent.
        this._flairOverrides = new Map();
        this._keyboardFocusChange = false;
        this._grabOp = null;
        this._grabWindow = null;
        this._grabStartX = 0;
        this._grabStartY = 0;
        this._grabStartFrame = null;
        this._grabCarried = null;
        this._grabWidthSign = 0;
        this._grabHeightSign = 0;
        this._grabCornerAxis = null;
        this._grabResizeNodeW = null;
        this._grabResizeNodeH = null;
        this._grabInnerW = null;
        this._grabClampedW = false;
        this._grabClampedH = false;
        this._grabLowered = false;
        this._grabInnerH = null;
        this._grabFollowW = 1;
        this._grabFollowH = 1;
        this._grabInitialRatioW = 0;
        this._grabInitialRatioH = 0;
        this._grabInitialMasterRatio = 0;
        this._grabInitialStackRatios = null;
        this._liveResizeId = 0;
        this._grabSizeChangedId = 0;
        this._grabPositionChangedId = 0;
        this._layoutPopup = null;
        this._layoutPopupHideId = 0;
        this._warningPopup = null;
        this._pendingWarning = null;
        this._pendingWarningOverviewId = 0;
        this._origWorkspaceSwitcherDisplay = null;
        this._dropdownWin = null;
        this._dropdownUnmanagedId = 0;
        this._dropdownPending = false;
        this._dropdownPendingId = 0;
        this._dropdownWaiters = new Map();
        this._markerPidCache = null;
        this._dropdownSettingsChangedId = 0;
        this._dropdownHeightChangedId = 0;
        this._dropdownGeometryIds = null;
        this._backgroundAppWin = null;
        this._backgroundAppWaiter = null;
        this._backgroundAppReleaseId = 0;
        this._backgroundAppPending = false;
        this._backgroundAppSpawnRetries = 0;
        this._backgroundAppFailureNotified = false;
        this._markerSweepPending = false;
        this._bgAppRecheckPending = false;
        this._bgAppRecheckId = 0;
        this._markerSweepGen = 0;
        this._backgroundAppPendingId = 0;
        this._backgroundAppUnmanagedId = 0;
        this._backgroundAppSettingsChangedId = 0;
        this._backgroundAppEnabledChangedId = 0;
        this._backgroundAppRestartId = 0;
        this._pointerFocusId = 0;
        this._pointerFocusLastX = -1;
        this._pointerFocusLastY = -1;
        this._pointerFocusHover = null;
        this._pointerFocusCandSig = '';
        this._chromiumProcessCache = new Map();
        this._backgroundAppProc = null;
        this._backgroundAppFirstFrameId = 0;
        this._backgroundAppClone = null;
        this._backgroundAppGroupAddedId = 0;
        this._backgroundAppCloneWatchId = 0;
        this._backgroundAppParkIds = null;
        this._backgroundAppParkWatchTimeoutId = 0;
        this._backgroundAppParkCoalesceId = 0;
        this._backgroundAppParkCount = 0;
        this._backgroundAppParkingWs = null;
        this._backgroundAppHiding = null;
        this._backgroundAppParkingFixId = 0;
        this._dynamicWsWarned = false;
        this._lastRealFocusedWindow = null;
        this._floatMaxRects = new Map();
        this._gappedMaxSet = new Set();
        this._borderAnimId = 0;
        this._scratchpadWindows = new Map();
        this._scratchpadVisible = false;
        this._dropPreview = null;
        this._dropPreviewTarget = null;
        this._dropOverlay = null;
        this._shuttingDown = false;
        this._animating = false;
        this._animTargets = null;
        this._animStates = null;
        this._animWindows = null;
        this._animStartTime = 0;
        this._animTickId = 0;
        this._newWindowSet = new Set();
        this._closeFocus = new Map();
        this._floatHooks = new Map();

        const ctx = global.backend.get_context();
        if (!ctx.get_wayland_compositor()) {
            this.workspaces.notifyCritical('Plaid', 'Plaid requires Wayland — the extension is disabled on X11.');
            console.error('[plaid] disabled: Wayland-only (X11 session detected)');
            return;
        }

        Main.sessionMode.connectObject('updated', (sm) => {
            if (sm.currentMode === 'lock' || sm.currentMode === 'unlock-dialog')
                sessionState.lockCycle = true;
            this.debugLog(`session mode: ${sm.currentMode} lockCycle=${sessionState.lockCycle}`);
        }, this);

        this.keybindings.migrateKeybindingDefaults();
        this._mutterSettings = new Gio.Settings({ schema_id: 'org.gnome.mutter' });
        this.dragPreview.init();
        this.signals.connectSignals();
        this.keybindings.registerKeybindings();
        this.keybindings.hookGnomeKeybindings();
        this.workspaces.suppressWorkspaceSwitcherPopup();
        this.dropdown.initDropdownTerminal();
        this._workspacePill = null;
        this._workspacePillIndicators = null;
        this._workspacePillNumbers = null;
        this._workspacePillIcon = null;
        this._workspacePillTitle = null;
        this._workspacePillFocusedWin = null;
        this._workspacePillTitleId = 0;
        this._workspacePillUnmanagedId = 0;
        this._workspacePillUpdateId = 0;
        this.workspacePill.initWorkspacePill();
        this.bgApp.initBackgroundApp();
        this.pointerFocus.initPointerFocus();
        // Auto-update check (GitHub build only). Deferred so login stays fast;
        // Updater.checkForUpdates() itself skips system-wide installs and is a
        // no-op when the setting is off.
        this.signals.addTimeout(15000, () => {
            this.updater.checkForUpdates();
            return false;
        });
        this.signals.addIdle(() => {
            this.dragPreview.updateDropOverlaySize();
            const resumeLockCycle = sessionState.lockCycle;
            const resumeLike = sessionState.lockCycle || wasEnabled;
            if (resumeLike && sessionState.stashedTiling)
                this.restoreTilingState();
            const bgCommand = this._settings.get_string('background-app');
            for (let i = 0; i < global.workspace_manager.get_n_workspaces(); i++) {
                const ws = global.workspace_manager.get_workspace_by_index(i);
                for (const win of ws.list_windows()) {
                    if (this.windows.shouldManage(win)) {
                        this.windows.addWindow(win, resumeLike);
                        if (!resumeLockCycle) {
                            this.windows.convertMaximizedToGaps(win);
                            this.windows.releaseSideTile(win);
                        }
                    } else if (this.windows.isFloating(win)) {
                        this.windows.adoptFloat(win, !resumeLockCycle);
                    } else if (bgCommand && !this._backgroundAppWin &&
                        this.bgApp.isMarkerProcess(win, 'PLAID_BGAPP=1', bgCommand)) {
                        this.debugLog('background app: idle-pass re-claim of surviving window');
                        this.bgApp.adoptFoundWindow(win);
                    }
                }
            }
            this.windows.reconnectRestored();
            if (this.resumeRetilesAll(resumeLockCycle))
                this.layouts.retileAll();
            this.bgApp.checkDynamicWorkspaces();
            // retileAll() is intentionally skipped on a lock-cycle resume, and
            // nothing else schedules the first Flair pass. Without this, the
            // new core's border/mask/blur maps stay empty until a focus or
            // restack signal fires. updateBorders() is debounced, so the
            // delayed pass coalesces with any signal-triggered pass.
            this.borders.updateBorders();
            this.signals.addTimeout(300, () => {
                if (!this._settings) return false;
                this.borders.updateBorders();
                return false;
            });
            sessionState.lockCycle = false;
            return false;
        });
    }

    // A resume restores maps keyed for the stashed primary: the saved rules
    // load against it too, and restoreTilingState moves them all to the
    // current one. Until then nothing re-keys or regroups (monitors.restorePending).
    resumeKeyedPrimary(wasEnabled) {
        const stash = sessionState.stashedTiling;
        if (!stash || !(sessionState.lockCycle || wasEnabled)) return null;
        return stash.keyedPrimary ?? null;
    }

    // A lock resume keeps the layout as it is drawn, unless the monitors or
    // their work areas (the top bar follows the primary) changed meanwhile.
    resumeRetilesAll(resumeLockCycle) {
        const moved = this._resumeMonitorsMoved;
        this._resumeMonitorsMoved = false;
        return !resumeLockCycle || moved;
    }

    // Kept for the next core: a lock cycle or a manual toggle resumes it.
    stashTilingState() {
        if (!sessionState.stashedTiling) {
            sessionState.stashedTiling = {
                bspTrees: this._bspTrees,
                workspaceLayouts: this._workspaceLayouts,
                masterRatios: this._masterRatios,
                stackRatios: this._stackRatios,
                workspaceOrders: this._workspaceOrders,
                windowWorkspaces: this._windowWorkspaces,
                windowWSIndices: this._windowWSIndices,
                lastFocusedPerWorkspace: this._lastFocusedPerWorkspace,
                lastRealFocusedWindow: this._lastRealFocusedWindow,
                scratchpadWindows: this._scratchpadWindows,
                toggleFloatWindows: this._toggleFloatWindows,
                flairOverrides: this._flairOverrides,
                scratchpadVisible: this._scratchpadVisible,
                observedMinSizes: this._observedMinSizes,
                savedRects: this._savedRects,
                floatMaxRects: this._floatMaxRects,
                gappedMaxSet: this._gappedMaxSet,
                dwindleLeafSigs: this._dwindleLeafSigs,
                bspLaidOutAs: this._bspLaidOutAs,
                windowMonitors: this._windowMonitors,
                groupObjs: this._groupObjs,
                fixedGroupObjs: this._fixedGroupObjs,
                evacuated: this._evacuated,
                evacTargets: this._evacTargets,
                createdEvacTargets: this._createdEvacTargets,
                evacGroups: this._evacGroups,
                exPrimaries: this._exPrimaries,
                evacShapes: this.monitors.temporaryShapes(),
                keyedPrimary: this._keyedPrimary,
                monitorSig: this.monitors.signature(),
            };
            this.debugLog(`disable: tiling state stashed (trees=${this._bspTrees ? this._bspTrees.size : 0})`);
        }
    }

    restoreTilingState() {
        const s = sessionState.stashedTiling;
        sessionState.stashedTiling = null;
        if (!s) return;

        const alive = (win) => !!(win && win.get_compositor_private());
        // Re-derive per-window slots from the LIVE workspace. While Plaid is
        // disabled the shell's dynamic-workspace check can remove the empty
        // BGAPP parking, shifting every workspace index down; the stashed
        // indices then no longer match and the tiled paths (Flair, retile)
        // silently skip every window.
        const liveWorkspaces = new Set();
        const wm = global.workspace_manager;
        if (wm) {
            for (let i = 0; i < wm.get_n_workspaces(); i++)
                liveWorkspaces.add(wm.get_workspace_by_index(i));
        }

        for (const win of [...s.windowWorkspaces.keys()]) {
            if (!alive(win)) {
                s.windowWorkspaces.delete(win);
                s.windowWSIndices.delete(win);
                continue;
            }
            const ws = win.get_workspace();
            if (!ws) {
                s.windowWorkspaces.delete(win);
                s.windowWSIndices.delete(win);
                continue;
            }
            const oldWs = s.windowWorkspaces.get(win);
            // One that waits for an unplugged display stays with its waiting
            // workspace while it is shown on every one.
            const waits = s.evacuated?.has(win) && win.is_on_all_workspaces() && liveWorkspaces.has(oldWs);
            if (oldWs !== ws && !waits) {
                const oldOrder = s.workspaceOrders.get(oldWs);
                if (oldOrder) {
                    const i = oldOrder.indexOf(win);
                    if (i !== -1) oldOrder.splice(i, 1);
                }
                let order = s.workspaceOrders.get(ws);
                if (!order) {
                    order = [];
                    s.workspaceOrders.set(ws, order);
                }
                if (!order.includes(win)) order.push(win);
                s.windowWorkspaces.set(win, ws);
            }
            s.windowWSIndices.set(win, this.geometry.wsIndex(waits ? oldWs : ws));
        }
        for (const win of [...s.windowWSIndices.keys()]) {
            if (!s.windowWorkspaces.has(win))
                s.windowWSIndices.delete(win);
        }
        for (const ws of [...s.workspaceOrders.keys()]) {
            if (!liveWorkspaces.has(ws)) {
                s.workspaceOrders.delete(ws);
                s.bspTrees.delete(ws);
                continue;
            }
            const order = s.workspaceOrders.get(ws);
            if (order) s.workspaceOrders.set(ws, order.filter(alive));
        }
        // The other monitors' groups: each window's monitor, and the objects
        // that key those groups' trees.
        if (s.windowMonitors) {
            for (const win of [...s.windowMonitors.keys()]) {
                if (!s.windowWorkspaces.has(win))
                    s.windowMonitors.delete(win);
            }
        }
        if (s.groupObjs) {
            for (const [ws, byConn] of [...s.groupObjs]) {
                if (liveWorkspaces.has(ws)) continue;
                for (const g of byConn.values()) s.bspTrees.delete(g);
                s.groupObjs.delete(ws);
            }
        }
        // Signatures and laid-out layouts go with their trees.
        for (const map of [s.dwindleLeafSigs, s.bspLaidOutAs]) {
            if (!map) continue;
            for (const k of [...map.keys()]) {
                if (!s.bspTrees.has(k)) map.delete(k);
            }
        }
        for (const [ws, tree] of s.bspTrees) {
            if (!tree) continue;
            let t = tree;
            for (const w of this.bsp.bspCollectWindows(tree)) {
                if (!alive(w))
                    t = this.bsp.bspRemove(t, w);
            }
            s.bspTrees.set(ws, t);
        }
        this._bspTrees = s.bspTrees;
        this._workspaceLayouts = s.workspaceLayouts;
        this._masterRatios = s.masterRatios;
        this._stackRatios = s.stackRatios;
        this._workspaceOrders = s.workspaceOrders;
        this._windowWorkspaces = s.windowWorkspaces;
        this._windowWSIndices = s.windowWSIndices;
        this._lastFocusedPerWorkspace = s.lastFocusedPerWorkspace;
        if (s.dwindleLeafSigs) this._dwindleLeafSigs = s.dwindleLeafSigs;
        if (s.bspLaidOutAs) this._bspLaidOutAs = s.bspLaidOutAs;
        // Per-window rects and the float-maximize set, for live windows.
        const liveOnly = (m) => {
            for (const w of [...m.keys()]) {
                if (!alive(w)) m.delete(w);
            }
            return m;
        };
        if (s.savedRects) this._savedRects = liveOnly(s.savedRects);
        if (s.floatMaxRects) this._floatMaxRects = liveOnly(s.floatMaxRects);
        if (s.gappedMaxSet) this._gappedMaxSet = liveOnly(s.gappedMaxSet);
        if (s.windowMonitors) this._windowMonitors = s.windowMonitors;
        if (s.groupObjs) this._groupObjs = s.groupObjs;
        if (s.fixedGroupObjs) this._fixedGroupObjs = s.fixedGroupObjs;
        // An undock while locked still returns its windows on the redock.
        if (s.evacuated) this._evacuated = liveOnly(s.evacuated);
        if (s.evacTargets) this._evacTargets = s.evacTargets;
        if (s.createdEvacTargets) this._createdEvacTargets = s.createdEvacTargets;
        if (s.evacGroups) this._evacGroups = s.evacGroups;
        for (const ws of this._evacGroups?.keys() ?? []) this.monitors.holdWorkspace(ws, true);
        if (s.exPrimaries) this._exPrimaries = s.exPrimaries;
        for (const [key, shape] of s.evacShapes ?? []) this._persistedDwindleByIndex?.set(key, shape);
        if (s.lastRealFocusedWindow && alive(s.lastRealFocusedWindow))
            this._lastRealFocusedWindow = s.lastRealFocusedWindow;
        if (s.scratchpadWindows) {
            for (const [win] of s.scratchpadWindows) {
                if (!alive(win))
                    s.scratchpadWindows.delete(win);
            }
            this._scratchpadWindows = s.scratchpadWindows;
        }
        if (s.toggleFloatWindows) {
            for (const win of s.toggleFloatWindows) {
                if (!alive(win))
                    s.toggleFloatWindows.delete(win);
            }
            this._toggleFloatWindows = s.toggleFloatWindows;
        }
        if (s.flairOverrides) this._flairOverrides = liveOnly(s.flairOverrides);
        if (s.scratchpadVisible !== undefined)
            this._scratchpadVisible = !!s.scratchpadVisible;
        if (s.observedMinSizes) {
            for (const [w] of s.observedMinSizes) {
                if (!alive(w))
                    s.observedMinSizes.delete(w);
            }
            this._observedMinSizes = s.observedMinSizes;
        }
        // The restored maps are keyed for the stashed primary (enable() loads
        // the saved rules against it too): move them all to the current one.
        if (s.keyedPrimary) {
            this._keyedPrimary = s.keyedPrimary;
            this.monitors.syncKeyedPrimary();
        }
        this._resumeMonitorsMoved = !!s.monitorSig && s.monitorSig !== this.monitors.signature();
        // Switched off and on, the displays as they were: the user moved a
        // waiting window that is not where it waits.
        if (!sessionState.lockCycle && !this._resumeMonitorsMoved) {
            for (const [win, e] of [...this.monitors.evacuated()]) {
                if (win.is_on_all_workspaces()) continue;
                if (win.get_workspace() !== e.target || this.monitors.monConn(win.get_monitor()) !== this.monitors.windowConn(win))
                    this.monitors.endWait(win);
            }
        }
        // Monitors removed, renamed or changed while disabled, and windows
        // moved between them: every window joins the monitor it is on.
        this.monitors.regroupWindows('resume');
        this.debugLog(`tiling state restored (windows=${this._windowWorkspaces.size} trees=${this._bspTrees.size})`);
    }

    destroy() {
        const isLocked = Main.sessionMode.isLocked;
        if (isLocked)
            sessionState.lockCycle = true;
        if (this._shuttingDown) {
            this.bgApp.cancelMarkerSweep();
            // The shell is exiting. Touching Wayland windows, GL effects, or
            // restorable shell state here can block the main loop past
            // systemd's stop timeout, which is the old logout hang. Only
            // sources and signal handlers need to go before the process dies.
            this.signals.destroy();
            this.procInfo.destroy();
            this.updater.destroy();
            Main.sessionMode.disconnectObject(this);
            this._settings = null;
            this._mutterSettings = null;
            return;
        }

        this.persistence.destroy();
        this._saveDirtySince = 0;

        this.stashTilingState();

        Main.sessionMode.disconnectObject(this);

        this.pointerFocus.destroy();
        this.workspacePill.destroy();
        this.dropdown.destroy();
        this.bgApp.destroy();
        this.workspaces.destroy();
        this.spiral.destroy();
        this.placement.destroy();
        this.transforms.destroy();
        this.dragScroll.destroy();
        this.grab.destroy();
        this.keybindings.destroy();
        this.actions.destroy();
        this.scratchpad.destroy();
        this.dragPreview.destroy();
        this.updater.destroy();
        this.borders.destroy();
        this.masks.destroy();
        this.blur.destroy();
        this.windows.destroy();
        this.monitors.destroy();
        this.signals.destroy();
        this.procInfo.destroy();

        this._settings = null;
        this._mutterSettings = null;
        this._floatingClasses = null;
        this._popupWindowApps = null;
        this._floatingTitles = null;
        this._floatingTitlePatterns = null;
        this._floatProcessCache = null;
        this._minSizeOverrides = null;
        this._toggleFloatWindows = null;
        this._flairOverrides = null;
        this._floatMaxRects = null;
        this._gappedMaxSet = null;
        this._windowBorders = null;
        this._scratchpadRings = null;
        this._windowMasks = null;
        this._windowBlurs = null;
        this._sourceIds = null;
        this._slotReassertTimes = null;
        this._workspaceOrders = null;
        this._windowWorkspaces = null;
        this._windowWSIndices = null;
        this._windowMonitors = null;
        this._groupObjs = null;
        this._fixedGroupObjs = null;
        this._evacuated = null;
        this._evacTargets = null;
        this._createdEvacTargets = null;
        this._evacGroups = null;
        this._exPrimaries = null;
        this._keyedPrimary = null;
        this._workspaceLayouts = null;
        this._masterRatios = null;
        this._stackRatios = null;
        this._bspTrees = null;
        this._dwindleLeafSigs = null;
        this._bspLaidOutAs = null;
        this._lastRetileTimes = null;
        this._lastFocusedPerWorkspace = null;
        this._lastRealFocusedWindow = null;
        this._savedRects = null;
        this._grabInitialMasterRatio = 0;
        this._grabInitialStackRatios = null;
        this._animTargets = null;
        this._animWindows = null;
        this._floatHooks = null;
        this._newWindowSet = null;
        this._closeFocus = null;
        this._queuedAnimWorkspaces = null;
        this._deferredReassertWins = null;
        this._animStartedAt = 0;
        this._animProgressAt = 0;
        this._animWorkspace = null;
        this._transformStates = null;
        this._landings = null;
        this._observedMinSizes = null;
        this._pendingWarp = null;
        this._retileAfterGrab = null;
        this._pinnedAdjustCounts = null;
        this._stackDiagnostics = null;
        this._scratchpadWindows = null;
        this._scratchpadVisible = false;
    }
}
