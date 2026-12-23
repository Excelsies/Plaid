// Border widgets — the per-window border and its teardown: a solid St
// border; a static gradient in four cairo strips; a rotating gradient as the
// ring of border-ring.js (the strips when its pipeline fails). The gradient
// geometry + rotation math lives in border-math.js.
//
// Methods live on this subsystem class.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import cairo from 'gi://cairo';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { blurViewScale } from './blur.js';
import { buildRingTemplate } from './border-ring.js';
import { PlaidSubsystem } from './subsystem.js';

export class Borders extends PlaidSubsystem {
    constructor(core) {
        super(core);
        this._ringTemplate = null;
        this._ringFailed = false;
    }

    ensureWindowBorder(win, actor, frame, isFocused, settings = this.core._settings) {
        const flair = this.core.windows.flairFor(win, settings);
        if (!flair.border) {
            this.removeWidgetBorder(win);
            return false;
        }
        if (!frame || frame.width === 0 || frame.height === 0) return false;
        const activeWidth = settings.get_int('active-border-width');
        const activeColor = (settings.get_strv('active-border-color') || [])[0] || '#bd93f9';
        const activeColor2 = (settings.get_strv('active-border-color-2') || [])[0] || '#50fa7b';
        const inactiveWidth = settings.get_int('inactive-border-width');
        const inactiveColor = (settings.get_strv('inactive-border-color') || [])[0] || '#1e1f29';
        const inactiveColor2 = (settings.get_strv('inactive-border-color-2') || [])[0] || '#282a36';
        // With rounded corners the stroke's inner edge hugs the masked corner
        // (mask.js): the path runs half a stroke outside it.
        const cornerRadius = settings.get_int('border-radius');
        const rounded = flair.corners;
        const gradient = settings.get_boolean('gradient-borders');
        const gradientDir = settings.get_string('gradient-direction');

        let borderWidth = isFocused ? activeWidth : inactiveWidth;
        const borderRadius = rounded ? cornerRadius + borderWidth / 2 : cornerRadius;
        const outerRadius = rounded ? cornerRadius + borderWidth : cornerRadius;
        let color1 = isFocused ? activeColor : inactiveColor;
        let color2 = isFocused ? activeColor2 : inactiveColor2;

        if (borderWidth === 0) {
            // Border-only teardown (never touches the mask) so a 0 width actually
            // removes the widget border. The scratch ring shares this lifecycle by
            // design.
            this.removeWidgetBorder(win);
            return false;
        }

        // Border on the window ACTOR (frame-level): appended last, it always paints
        // above the frame and the client surface. The client child is replaced on
        // workspace round-trips for some clients (Steam), so attaching there nested
        // and sank borders. With rounded corners its path follows the masked
        // corner (mask.js).
        const [borderX, borderY, borderW, borderH] = this.borderBox(win, frame, win.get_buffer_rect(), borderWidth);

        const old = this.core._windowBorders.get(win);
        // A rotating gradient is the ring's: its turn is a uniform. A static
        // one is the strips' (the ring's paint runs in JS on every frame its
        // window paints, the strips' only when redrawn), and so is a rotating
        // one whose ring pipeline failed.
        const rotating = this.core.borderMath.borderRotationMs(settings.get_int('border-animation-speed')) > 0;
        const ring = gradient && rotating ? this.ringTemplate() : null;
        const kind = !gradient ? 'solid' : ring ? 'ring' : 'strips';
        // Scratch membership is part of the style: the outer ring lives on
        // the create path, so entering/leaving the scratchpad rebuilds. So is
        // the renderer, and whether the gradient rotates: starting or
        // stopping it swaps the ring and the strips.
        const scratch = !!(this.core._scratchpadWindows && this.core._scratchpadWindows.has(win));
        const style = [borderWidth, borderRadius, kind, gradientDir, color1, color2,
            scratch ? 1 : 0, rotating ? 1 : 0].join('|');
        if (old) {
            // The window's actor can be REPLACED (X11 surface round-trips)
            // while the style stays identical — the border would linger on the
            // dead actor (invisible). The parent check forces a recreate on
            // the current actor.
            const alive = old.get_parent() === actor;
            const g = old._plaidGeom;
            const reshaped = !g || g[0] !== borderX || g[1] !== borderY || g[2] !== borderW || g[3] !== borderH;
            // Moved, resized or recoloured in place: a rebuild reallocates the
            // widget (a focus change recolours two). A scratch ring is laid
            // out on the create path only.
            if (alive && old._plaidStyle === style && !(scratch && reshaped)) {
                this.placeBorder(old, borderX, borderY, borderW, borderH);
                this.keepBorderOnTop(actor, old, win);
                return true;
            }
            if (alive && !scratch && !old._plaidScratch && this.borderKind(old) === kind) {
                this.restyleBorder(old, style, borderWidth, borderRadius, gradientDir, color1, color2, outerRadius);
                this.placeBorder(old, borderX, borderY, borderW, borderH, true);
                this.keepBorderOnTop(actor, old, win);
                return true;
            }
            this.destroyBorderWidget(old);
            this.core._windowBorders.delete(win);
        }

        let border;
        if (kind === 'ring') {
            // One actor drawn by a fragment snippet: a look or an angle is a
            // uniform. Its edge is one framebuffer pixel wide, so it follows
            // the scale of the views it is on.
            border = new ring.cls(ring, e => this.ringFailed(e), { reactive: false, visible: true });
            border._plaidGradient = true;
            border._plaidTokens = [this.connectObject(border, 'stage-views-changed', () => border.setScale(blurViewScale(border)))];
            border.setScale(blurViewScale(border));
        } else if (kind === 'strips') {
            // Four edge strips under a plain container: a window-sized cairo
            // surface was reallocated and uploaded on every size change, for
            // a stroke a few pixels wide. Each strip draws the same path,
            // translated and clipped to itself.
            border = new St.Widget({ reactive: false, visible: true });
            border._plaidStrips = [];
            border._plaidTokens = [];
            for (let i = 0; i < 4; i++) {
                const strip = new St.DrawingArea({ reactive: false });
                border._plaidTokens.push(this.connectObject(strip, 'repaint', () => this.repaintBorder(border, strip)));
                border.add_child(strip);
                border._plaidStrips.push(strip);
            }
        } else {
            border = new St.Widget({ name: 'tiling-border', reactive: false, visible: true });
        }
        // Plaid's own child of the window actor, never the client surface
        // (mask.js surfaceActor).
        border._plaidOwned = true;
        this.restyleBorder(border, style, borderWidth, borderRadius, gradientDir, color1, color2, outerRadius);
        border._plaidScratch = scratch;
        this.placeBorder(border, borderX, borderY, borderW, borderH, true);
        actor.add_child(border);
        this.core._windowBorders.set(win, border);

        // Scratchpad windows get a Hyprland-style outer yellow ring: the
        // normal border stays, plus a flat ring outside it whose width
        // follows the user's active-border-width setting.
        if (this.core._scratchpadWindows && this.core._scratchpadWindows.has(win)) {
            // Ring creation is best-effort; a failure must not break the border.
            {
                const ringWidth = Math.max(2, activeWidth);
                const scratchColor =
                    (settings.get_strv('scratchpad-border-color') || [])[0] || '#f5c211';
                const [ringX, ringY, ringW, ringH] = this.borderBox(win, frame, win.get_buffer_rect(), borderWidth + ringWidth);
                const ring = new St.Widget({
                    name: 'tiling-border',
                    x: ringX,
                    y: ringY,
                    width: ringW,
                    height: ringH,
                    style: `border: ${ringWidth}px solid ${scratchColor}; ` +
                        `border-radius: ${cornerRadius + borderWidth + ringWidth}px; box-sizing: border-box;`,
                    reactive: false,
                    visible: true,
                });
                actor.add_child(ring);
                ring._plaidRing = true;
                ring._plaidOwned = true;
                const old = this.core._scratchpadRings.get(win);
                if (old)
                    old.destroy();
                this.core._scratchpadRings.set(win, ring);
            }
        }
        return true;
    }

    // The border paints above the client surface only as a later child: an
    // X11 client's surface child can be replaced (appended after it), and a
    // border kept in place would then sit under it. Rebuilds re-append.
    keepBorderOnTop(actor, border, win) {
        for (let c = actor.get_last_child(); c && c !== border; c = c.get_previous_sibling()) {
            if (c._plaidOwned) continue;
            actor.set_child_above_sibling(border, null);
            const ring = this.core._scratchpadRings?.get(win);
            if (ring && ring.get_parent() === actor) actor.set_child_above_sibling(ring, null);
            return;
        }
    }

    // A border's renderer: the ring, the strips, or a solid St border.
    borderKind(border) {
        if (border._plaidGradient) return 'ring';
        return border._plaidStrips ? 'strips' : 'solid';
    }

    // A border widget and the handlers it holds.
    destroyBorderWidget(border) {
        for (const token of border._plaidTokens ?? []) this.disconnectToken(token);
        border._plaidTokens = null;
        border.destroy();
    }

    // A border's look: the gradient's colours, stroke and direction (radius:
    // the stroke's path), or a solid border's style (outerRadius: its CSS box).
    // The caller lays it out again (placeBorder), which sends a ring its look.
    restyleBorder(border, style, width, radius, direction, color1, color2, outerRadius = radius) {
        border._plaidStyle = style;
        border._plaidWidth = width;
        if (this.borderKind(border) === 'solid') {
            border.set_style(`border: ${width}px solid ${color1}; border-radius: ${outerRadius}px; box-sizing: border-box;`);
            return;
        }
        const c1 = this.core.borderMath.hexToRgb(color1);
        const c2 = this.core.borderMath.hexToRgb(color2);
        border._plaidBorder = {
            color1: c1,
            color2: c2,
            width,
            radius,
            direction,
            thetaStep: this.core.borderMath.gradientThetaStep(c1, c2),
        };
    }

    // The border's box in the window actor: `width` around the frame. An X11
    // window actor repaints only its surface and shadow (mutter's paint volume
    // leaves Plaid's children out), so on X11 the box stays inside the buffer:
    // past its edge (a frameless window with no shadow) the border would leave
    // trails as the window moves.
    borderBox(win, frame, buffer, width) {
        let x = frame.x - buffer.x - width, y = frame.y - buffer.y - width;
        let x2 = x + frame.width + width * 2, y2 = y + frame.height + width * 2;
        if (win.get_client_type() === Meta.WindowClientType.X11) {
            x = Math.max(0, x);
            y = Math.max(0, y);
            x2 = Math.min(buffer.width, x2);
            y2 = Math.min(buffer.height, y2);
        }
        return [x, y, x2 - x, y2 - y];
    }

    // Moves and sizes a border to its window; a border already there is left
    // alone (the grab loop calls this for every border on every frame). A
    // ring gets its shape and look, and a gradient's strips are laid out,
    // when the size changes or on `force` (a new look); a move only moves
    // either. Each strip is drawn once: St redraws a resized DrawingArea at
    // the next frame by itself, and queue_repaint draws at once, every call.
    placeBorder(border, x, y, w, h, force = false) {
        const g = border._plaidGeom;
        const resized = force || !g || g[2] !== w || g[3] !== h;
        if (!resized && g[0] === x && g[1] === y) return false;
        border._plaidGeom = [x, y, w, h];
        border.set_position(x, y);
        if (!resized) return true;
        border.set_size(w, h);
        if (border._plaidGradient) this.syncRing(border, w, h);
        else if (border._plaidStrips) {
            border._plaidPaintTheta = this.borderAngle()[1];
            const rects = this.core.borderMath.borderStripRects(border._plaidBorder, w, h);
            for (const [i, strip] of border._plaidStrips.entries()) {
                const r = rects[i];
                // Against the size last drawn, not the one last asked for: a
                // size changed and changed back before a layout is no change to St.
                const d = strip._plaidDrawn;
                const own = !d || d[0] !== r.w || d[1] !== r.h;
                strip._plaidOrigin = [r.x, r.y];
                strip.set_position(r.x, r.y);
                strip.set_size(r.w, r.h);
                strip.visible = r.w > 0 && r.h > 0;
                // Same size, new content (the gradient spans the whole border).
                // A hidden strip is empty, a size never drawn.
                if (!own) strip.queue_repaint();
            }
        }
        return true;
    }

    // A ring's strips and uniforms for a w x h box, at the gradient's angle
    // now. A stroke that fills the box draws nothing.
    syncRing(border, w, h) {
        const info = border._plaidBorder;
        const u = this.core.borderMath.ringUniforms(info, w, h);
        border.setShape(u ? this.core.borderMath.borderStripRects(info, w, h) : [], w, h);
        border.setUniforms({ ...u, theta: this.ringTheta(border) });
    }

    // The ring's angle uniform: the gradient's angle now, recorded for the
    // tick's staleness check.
    ringTheta(border) {
        border._plaidTheta = this.borderAngle()[1];
        return [border._plaidTheta];
    }

    // The ring's pipeline, built once; null once it failed (rotating
    // gradients are then drawn in strips).
    ringTemplate() {
        if (this._ringFailed) return null;
        if (this._ringTemplate) return this._ringTemplate;
        try {
            this._ringTemplate = buildRingTemplate(this.core.masks.coglContext());
        } catch (e) {
            this._ringFailed = true;
            this.core.debugLog(`border ring: pipeline unavailable (${e.message}), gradients drawn in strips`);
            return null;
        }
        return this._ringTemplate;
    }

    // A ring's paint threw: it paints nothing more, and the next pass draws
    // every gradient in strips.
    ringFailed(e) {
        if (this._ringFailed) return;
        this._ringFailed = true;
        this._ringTemplate = null;
        this.core.debugLog(`border ring: paint failed (${e.message}), gradients drawn in strips`);
        this.updateBorders();
    }

    // Whether the gradient rotates, and its angle now. Rotation speed comes
    // from border-animation-speed alone; slow_down_factor is an accessibility
    // lever for placement, not rotation. The period is read once per setting
    // change (forgetRotation).
    borderAngle() {
        this._rotationMs ??= this.core.borderMath.borderRotationMs(this.core._settings.get_int('border-animation-speed'));
        const period = this._rotationMs;
        return period > 0 ? [true, ((Date.now() / period) % 1) * Math.PI * 2] : [false, 0];
    }

    forgetRotation() {
        this._rotationMs = undefined;
    }

    // Where a window's frame sits in its buffer, and their sizes: all a
    // border, mask or blur sibling is laid out from (relative to the actor).
    passGeom(win) {
        const f = win.get_frame_rect(), b = win.get_buffer_rect();
        return `${f.x - b.x},${f.y - b.y},${f.width},${f.height},${b.width},${b.height}`;
    }

    forgetPass(win) {
        win._plaidPassGeom = undefined;
    }

    // Whether the live resize tick lays out this window's border: an existing,
    // non-scratch border on the window's actor, on the grabbed window's
    // monitor, not fullscreen (and tiling on: the tick places none without).
    // Anything else still gets its pass.
    tickPlaces(win) {
        const border = this.core._windowBorders?.get(win);
        const grabbed = this.core._grabWindow;
        return !!border && !!grabbed && !border._plaidScratch && !win.is_fullscreen() &&
            border.get_parent() === win.get_compositor_private() && win.get_monitor() === grabbed.get_monitor();
    }

    // What this pass laid the window out from (noteGeometry). A window still
    // waiting for its warp is left unrecorded: its blur waits for a later pass.
    notePass(win) {
        if (!this.core._pendingWarp?.has(win)) win._plaidPassGeom = this.passGeom(win);
    }

    // A window moved or was resized (position-changed, size-changed). No pass
    // when it would change nothing: a move that keeps the window where the
    // last pass saw it inside its buffer (everything it lays out moves with
    // the actor), or a change while a live resize lays out the window's
    // border (tickPlaces) and no mask or blur needs a pass (the grab end runs
    // one).
    noteGeometry(win) {
        if (!this.core._settings) return;
        if (this.core.grab.resizeLoopRunning() && this.core._settings.get_boolean('enabled') && this.tickPlaces(win) &&
            !this.core._settings.get_boolean('window-blur') &&
            !(this.core._settings.get_boolean('rounded-corners') && this.core._settings.get_int('border-radius') > 0))
            return;
        if (win._plaidPassGeom === this.passGeom(win)) return;
        this.updateBorders();
    }

    // Turns a gradient to its angle now: a ring by a uniform and a redraw of
    // its band, strips by a redraw of each (at one angle). A solid border has
    // nothing to redraw.
    queueBorderRepaint(border) {
        if (border._plaidGradient) {
            border.setUniforms({ theta: this.ringTheta(border) });
            return;
        }
        border._plaidPaintTheta = this.borderAngle()[1];
        for (const strip of border._plaidStrips ?? []) {
            if (strip.visible) strip.queue_repaint();
        }
    }

    applyDropdownEffects(win) {
        if (!this.core._settings || !win) return;
        // The DDT is held hidden until it has been moved to the drop rect.
        // Attaching blur/border at the centered spawn geometry paints a visible
        // clone there even though the terminal actor itself is hidden.
        if (win === this.core._dropdownWin && !win._plaidDdtRevealed) return;
        const actor = win.get_compositor_private();
        if (!actor) return;
        const frame = win.get_frame_rect();
        if (frame.width === 0 || frame.height === 0) return;
        const borderRadius = this.core._settings.get_int('border-radius');
        const roundedCorners = this.core._settings.get_boolean('rounded-corners');
        const blurEnabled = this.core._settings.get_boolean('window-blur');
        const bordersEnabled = this.core._settings.get_boolean('borders-enabled');

        this.removeBorder(win);

        if (blurEnabled)
            this.core.blur.ensureWindowBlur(win, actor);

        if (roundedCorners && borderRadius > 0) {
            this.core.masks.ensureWindowMask(win, actor, borderRadius);
        } else {
            this.core.masks.removeMask(win);
        }

        if (!blurEnabled)
            this.core.blur.removeBlur(win);

        if (bordersEnabled && !this.ensureWindowBorder(win, actor, frame, true))
            // Border-only: this follows a fresh _ensureWindowMask — the old
            // _removeBorder here also destroyed the mask it just attached
            // (and killed the DDT's rounded corners when the border gate
            // declined the widget).
            this.removeWidgetBorder(win);
    }

    // Draws a gradient border, or the part of it in one strip, translated to
    // the strip. A static gradient is linear along its direction: one stroke
    // of the rounded rect with a cairo gradient. A rotating one is drawn in
    // runs of segments, limited to those whose stroke can reach the strip.
    repaintBorder(border, strip = null) {
        try {
            const info = border._plaidBorder;
            const area = strip ?? border;
            if (!info || !area.get_context) return;
            const [w, h] = border._plaidGeom ? border._plaidGeom.slice(2) : [border.width, border.height];
            if (w <= 0 || h <= 0) return;
            const path = this.core.borderMath.borderPath(info, w, h);
            if (!path) return;
            const [ox, oy] = strip?._plaidOrigin ?? [0, 0];

            const bw = info.width;
            // The angle queued with the repaint: the four strips draw one.
            const [animated, now] = this.borderAngle();
            const theta = animated ? (border._plaidPaintTheta ?? now) : 0;
            border._plaidTheta = theta;

            const cr = area.get_context();
            // The surface this draw fills: during a pending allocation the
            // old one, which is what St compares a new allocation against.
            area._plaidDrawn = area.get_surface_size ? area.get_surface_size() : [area.width, area.height];
            cr.translate(-ox, -oy);
            cr.setLineWidth(bw);
            cr.setLineCap(cairo.LineCap.ROUND);
            // One path per run of same-colour segments (a stroke each is hundreds of
            // GI calls per repaint); round joins match separate round caps.
            cr.setLineJoin(cairo.LineJoin.ROUND);

            if (!animated) {
                const [gx0, gy0, gx1, gy1] = this.core.borderMath.borderGradientLine(w, h, info.direction);
                const pattern = new cairo.LinearGradient(gx0, gy0, gx1, gy1);
                pattern.addColorStopRGB(0, info.color1.r, info.color1.g, info.color1.b);
                pattern.addColorStopRGB(1, info.color2.r, info.color2.g, info.color2.b);
                cr.setSource(pattern);
                const { x, y, pw, ph, r } = path;
                cr.moveTo(x + r, y);
                cr.lineTo(x + pw - r, y);
                cr.arc(x + pw - r, y + r, r, -Math.PI / 2, 0);
                cr.lineTo(x + pw, y + ph - r);
                cr.arc(x + pw - r, y + ph - r, r, 0, Math.PI / 2);
                cr.lineTo(x + r, y + ph);
                cr.arc(x + r, y + ph - r, r, Math.PI / 2, Math.PI);
                cr.lineTo(x, y + r);
                cr.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
                cr.closePath();
                cr.stroke();
                cr.$dispose();
                return;
            }

            const segs = this.core.borderMath.buildBorderSegments(border, w, h);
            if (segs.length === 0) return;
            const reach = info.width / 2 + 1;
            const x0 = ox - reach, y0 = oy - reach;
            const x1 = ox + area.width + reach, y1 = oy + area.height + reach;

            // Every strip of one repaint shares the runs (same segments, look
            // and angle).
            let runs = border._plaidRuns;
            if (!runs || runs.segs !== segs || runs.info !== info || runs.theta !== theta) {
                runs = { segs, info, theta,
                    list: this.core.borderMath.borderRuns(segs, w, h, info, animated, theta) };
                border._plaidRuns = runs;
            }
            // The segments whose stroke can reach this strip, found once per
            // shape (the strips follow the segments' size).
            const reachKey = `${x0},${y0},${x1},${y1}`;
            let reached = runs.reach?.get(reachKey);
            if (!reached) {
                reached = [];
                for (const [i, seg] of segs.entries()) {
                    if (Math.max(seg.x0, seg.x1) >= x0 && Math.min(seg.x0, seg.x1) <= x1 &&
                        Math.max(seg.y0, seg.y1) >= y0 && Math.min(seg.y0, seg.y1) <= y1)
                        reached.push(i);
                }
                (runs.reach ??= new Map()).set(reachKey, reached);
            }
            let runKey = -1;
            let endX = 0, endY = 0, dirX = 0, dirY = 0;
            let prev = -2;
            for (const i of reached) {
                const seg = segs[i];
                // A gap (segments outside the strip) ends the run: their
                // stroke draws nothing here, so the cut changes no pixel.
                if (i !== prev + 1 && runKey >= 0) {
                    cr.lineTo(endX, endY);
                    cr.stroke();
                    runKey = -1;
                }
                prev = i;
                const { key, c } = runs.list[i];
                const sx = seg.x1 - seg.x0;
                const sy = seg.y1 - seg.y0;
                if (key !== runKey) {
                    if (runKey >= 0) {
                        cr.lineTo(endX, endY);
                        cr.stroke();
                    }
                    runKey = key;
                    cr.setSourceRGB(c.r, c.g, c.b);
                    cr.moveTo(seg.x0, seg.y0);
                    dirX = sx;
                    dirY = sy;
                } else if (Math.abs(sx * dirY - sy * dirX) > 1e-6 * (sx * sx + sy * sy) ||
                           sx * dirX + sy * dirY <= 0) {
                    cr.lineTo(endX, endY);
                    dirX = sx;
                    dirY = sy;
                }
                endX = seg.x1;
                endY = seg.y1;
            }
            if (runKey >= 0) {
                cr.lineTo(endX, endY);
                cr.stroke();
            }
            cr.$dispose();
        } catch (e) {
            this.core.debugLog(`repaint FAILED: ${e.message}`);
        }
    }

    startBorderAnimation() {
        if (this.core._borderAnimId || this.core._shuttingDown) return;

        if (!this.core._settings.get_boolean('gradient-borders')) return;
        if (this.core._settings.get_int('border-animation-speed') <= 0) return;

        this.core.debugLog(`border animation: start (borders=${this.core._windowBorders.size})`);
        this.core._borderAnimId = this.core.signals.addTimeout(33, () => {
            if (!this.core._settings ||
                !this.core._settings.get_boolean('gradient-borders') ||
                this.core._settings.get_int('border-animation-speed') <= 0) {
                this.core.debugLog('border animation: stop (settings)');
                this.stopBorderAnimation();
                return GLib.SOURCE_REMOVE;
            }
            if (this.core._grabOp) {
                return GLib.SOURCE_CONTINUE;
            }
            if (!this.borderAnimationNeeded()) {
                this.core.debugLog(`border animation: stop (idle) (borders=${this.core._windowBorders.size})`);
                this.stopBorderAnimation();
                return GLib.SOURCE_REMOVE;
            }

            // Rotation follows border-animation-speed alone (borderAngle).
            const period = this.core.borderMath.borderRotationMs(this.core._settings.get_int('border-animation-speed'));
            const theta = period > 0 ? ((Date.now() / period) % 1) * Math.PI * 2 : 0;
            // Re-render only while visible (mapped or in the overview) and once the
            // colour moved a level (gradientThetaStep).
            const math = this.core.borderMath;
            const overview = Main.overview.visible;
            for (const border of this.core._windowBorders.values()) {
                const info = border._plaidBorder;
                if (!info || !(overview || border.mapped)) continue;
                if (!math.gradientStale(border._plaidTheta, theta, info.thetaStep)) continue;
                // A ring turns by a uniform; St.DrawingArea only runs the
                // cairo handler on ITS queue_repaint (Clutter's queue_redraw
                // repaints the cached texture). A solid border (no
                // _plaidBorder) has nothing to turn.
                border._plaidTheta = theta;
                this.queueBorderRepaint(border);
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    // A gradient whose rotation is visible: a two-colour ring or strips.
    borderAnimationNeeded() {
        for (const border of this.core._windowBorders.values()) {
            if (border._plaidBorder && border._plaidBorder.thetaStep < Infinity) return true;
        }
        return false;
    }

    stopBorderAnimation() {
        if (this.core._borderAnimId) {
            this.core.signals.removeSource(this.core._borderAnimId);
            this.core._borderAnimId = 0;
        }
    }

    syncBorderAnimation() {
        if (!this.core._settings) return;
        const wantAnim = this.core._settings.get_boolean('gradient-borders') &&
            this.core._settings.get_int('border-animation-speed') > 0 &&
            this.borderAnimationNeeded();
        if (wantAnim)
            this.startBorderAnimation();
        else
            this.stopBorderAnimation();
    }

    // Memo of the settings for one borders pass (it runs after every commit and
    // re-reads ~12 keys per window). Keys cannot change mid-pass. It also
    // keeps each window's Flair answer for the pass (windows.flairFor).
    settingsMemo() {
        const settings = this.core._settings;
        const memo = new Map();
        const read = (getter, key) => {
            const k = `${getter}:${key}`;
            if (!memo.has(k)) memo.set(k, settings[getter](key));
            return memo.get(k);
        };
        return {
            get_boolean: key => read('get_boolean', key),
            get_int: key => read('get_int', key),
            get_string: key => read('get_string', key),
            get_strv: key => read('get_strv', key),
            flairPass: new Map(),
        };
    }

    // Every border follows its window through a grab, at the stroke it was
    // drawn with (the borders pass restyles a focus change). Only a border
    // whose rect changed is touched (placeBorder).
    updateBordersDuringGrab() {
        if (!this.core._settings || !this.core._settings.get_boolean('enabled')) return;
        for (const [win, border] of this.core._windowBorders.entries()) {
            const actor = win.get_compositor_private();
            // The window's actor can be replaced mid-session; a border on
            // the dead actor must not be poked (and is invisible anyway).
            if (!actor || border.get_parent() !== actor) {
                this.removeBorder(win);
                continue;
            }
            const frame = win.get_frame_rect();
            if (frame.width === 0 || frame.height === 0) continue;
            const buffer = win.get_buffer_rect();
            // A scratch border is laid out with its ring, on the pass after.
            if (border._plaidScratch) continue;
            this.placeBorder(border, ...this.borderBox(win, frame, buffer, border._plaidWidth ?? 0));
        }
    }

    removeAllBorders() {
        for (const border of this.core._windowBorders.values()) {
            this.destroyBorderWidget(border);
        }
        this.core._windowBorders.clear();
        if (this.core._scratchpadRings) {
            for (const ring of this.core._scratchpadRings.values()) {
                ring.destroy();
            }
            this.core._scratchpadRings.clear();
        }
    }

    removeWidgetBorder(win) {
        // Border-only teardown (widget + scratch ring), without touching the mask —
        // unlike _removeBorder, which also drops the mask (fullscreen, clear).
        if (this.core._windowBorders.has(win)) {
            this.destroyBorderWidget(this.core._windowBorders.get(win));
            this.core._windowBorders.delete(win);
        }
        if (this.core._scratchpadRings && this.core._scratchpadRings.has(win)) {
            this.core._scratchpadRings.get(win).destroy();
            this.core._scratchpadRings.delete(win);
        }
    }

    removeBorder(win) {
        const border = this.core._windowBorders.get(win);
        if (border) {
            this.destroyBorderWidget(border);
            this.core._windowBorders.delete(win);
        }
        if (this.core._scratchpadRings) {
            const ring = this.core._scratchpadRings.get(win);
            if (ring) {
                ring.destroy();
                this.core._scratchpadRings.delete(win);
            }
        }
        this.core.masks.removeMask(win);
    }

    updateBorders() {
        if (!this.core._settings) return;
        this.core.signals.scheduleBorders();
    }

    // A window toggled by a key keeps that only while it is open: one that
    // has closed is forgotten (a window Plaid does not manage has no
    // removeWindow to do it).
    forgetClosedFlairToggles() {
        const toggled = this.core._flairOverrides;
        if (!toggled || toggled.size === 0) return;
        for (const win of [...toggled.keys()]) {
            if (!win.get_compositor_private()) toggled.delete(win);
        }
    }

    // A change to a class list reaches every window at once: the pass visits
    // the active workspace only, so an effect a list now denies would stay
    // on a window elsewhere until its workspace is shown. What a list now
    // allows comes back with the pass, as any window's Flair does.
    applyFlairLists() {
        if (!this.core._settings) return;
        const settings = this.settingsMemo();
        const denied = (win, effect) => !this.core.windows.flairFor(win, settings)[effect];
        for (const win of [...(this.core._windowBorders?.keys() ?? [])])
            if (denied(win, 'border')) this.removeWidgetBorder(win);
        for (const win of [...(this.core._windowMasks?.keys() ?? [])])
            if (denied(win, 'corners')) this.core.masks.removeMask(win);
        for (const win of [...(this.core._windowBlurs?.keys() ?? [])])
            if (denied(win, 'blur')) this.core.blur.removeBlur(win);
        this.updateBorders();
    }

    doUpdateBorders() {
        if (!this.core._settings) return;
        this.forgetClosedFlairToggles();

        // Flair (borders, rounded corners, blur) renders from its own
        // settings and stays even when tiling is toggled off.

        const focusWindow = global.display.focus_window;

        const settings = this.settingsMemo();
        const borderRadius = settings.get_int('border-radius');
        const roundedCorners = settings.get_boolean('rounded-corners');
        const bordersEnabled = settings.get_boolean('borders-enabled');
        const blurEnabled = settings.get_boolean('window-blur');

        // No Flair: skip the per-window walk, which runs after every commit.
        if (!bordersEnabled && !(roundedCorners && borderRadius > 0) && !blurEnabled) {
            this.removeAllBorders();
            this.core.masks.removeAllMasks();
            this.core.blur.removeAllBlurs();
            if (this.core._dropdownWin)
                this.applyDropdownEffects(this.core._dropdownWin);
            this.syncBorderAnimation();
            return;
        }

        // Only sweep ALL borders when the feature turned off — otherwise
        // _ensureWindowBorder's per-window style gate skips unchanged
        // windows (destroy/recreate churn on every focus change is the
        // biggest steady-state cost under hover-focus).
        if (!bordersEnabled)
            this.removeAllBorders();

        const ws = global.workspace_manager.get_active_workspace();
        if (!ws) return;

        // Fixed groups' windows too, whichever workspace's order holds them.
        const windows = this.core.windows.getVisibleWindows(ws);
        for (const win of windows) {
            // Recorded again only once this pass lays the window out
            // (notePass): one stripped or skipped here is not.
            this.forgetPass(win);
            if (win.is_fullscreen()) {
                this.core.masks.removeMask(win);
                this.core.blur.removeBlur(win);
                this.removeBorder(win);
                continue;
            }
            // The grab skip must compare against the GRABBED window — the focus
            // window can differ mid-grab (hover-focus during a drag). Its
            // border follows the grab loop, its mask its texture's size.
            if (this.core._grabOp && this.core._grabWindow && win === this.core._grabWindow) continue;
            const actor = win.get_compositor_private();
            if (!actor) continue;
            const frame = win.get_frame_rect();
            if (frame.width === 0 || frame.height === 0) continue;
            this.notePass(win);

            if (blurEnabled && !(this.core._pendingWarp && this.core._pendingWarp.has(win)))
                this.core.blur.ensureWindowBlur(win, actor, settings);

            const isFocused = win === focusWindow;
            if (bordersEnabled) this.ensureWindowBorder(win, actor, frame, isFocused, settings);
            if (roundedCorners && borderRadius > 0)
                this.core.masks.ensureWindowMask(win, actor, borderRadius, settings);
        }

        // Floating windows are not in _windowWSIndices (they skip _addWindow),
        // so the tiled loop above misses them. Apply Flair directly.
        for (const win of ws.list_windows()) {
            if (win.get_window_type() !== Meta.WindowType.NORMAL) continue;
            if (!this.core.windows.isFloating(win)) continue;
            this.forgetPass(win);
            // The tiled fullscreen branch drops border+mask+blur; the float branch
            // missed the WIDGET border (and scratch ring) — a floating
            // window entering fullscreen kept its colored frame + ring
            // rendered on top of the fullscreen content (X11 floats; the
            // mask is gone there so the widget is unclipped).
            if (win.is_fullscreen()) { this.core.masks.removeMask(win); this.core.blur.removeBlur(win); this.removeBorder(win); continue; }
            const actor = win.get_compositor_private();
            if (!actor) continue;
            const frame = win.get_frame_rect();
            if (frame.width === 0 || frame.height === 0) continue;
            this.notePass(win);
            if (blurEnabled) this.core.blur.ensureWindowBlur(win, actor, settings);
            const isFocused = win === focusWindow;
            if (bordersEnabled) this.ensureWindowBorder(win, actor, frame, isFocused, settings);
            if (roundedCorners && borderRadius > 0)
                this.core.masks.ensureWindowMask(win, actor, borderRadius, settings);
        }

        // The border animation is armed by _syncBorderAnimation() below with the
        // full condition (gradient + speed + live borders/masks). A standalone
        // start here (without the maps check) armed the tick on every pass
        // even with empty maps — start log → sync stops it → next pass:
        // a per-pass `border animation: start` log pair.

        if (!roundedCorners || borderRadius <= 0)
            this.core.masks.removeAllMasks();

        if (!blurEnabled)
            this.core.blur.removeAllBlurs();

        if (this.core._dropdownWin)
            this.applyDropdownEffects(this.core._dropdownWin);

        this.syncBorderAnimation();
    }

    destroy() {
        this.stopBorderAnimation();
        this.removeAllBorders();
        this._ringTemplate = null;
        super.destroy();
    }
}
