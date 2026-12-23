// The arrangement of a display's windows on one workspace, kept while the
// display is unplugged (monitors.js): { layout, master, stack, tree, order }.
// Trees here are copies: they never share a node with a live tree.

import { isBspLayout } from './helpers.js';

export function treeWindows(node, out = []) {
    if (node?.type === 'leaf') out.push(node.window);
    if (node?.type === 'split') {
        treeWindows(node.first, out);
        treeWindows(node.second, out);
    }
    return out;
}

// A copy with only the windows keep() accepts, or null. A split left with one
// side becomes that side, without its pin, as when a window closes
// (bsp.bspRemove).
export function prunedTree(node, keep) {
    if (node?.type === 'leaf') return keep(node.window) ? { ...node } : null;
    if (node?.type !== 'split') return null;
    const first = prunedTree(node.first, keep);
    const second = prunedTree(node.second, keep);
    if (first && second) {
        const copy = { ...node, first, second };
        delete copy._orientSig;
        return copy;
    }
    const one = first ?? second;
    if (one?.type === 'split') delete one.pinned;
    return one;
}

// Each split by the windows on its two sides.
function splitsByWindows(node, out = new Map()) {
    if (node?.type !== 'split') return out;
    const ids = side => treeWindows(side).map(w => w.get_id()).sort((a, b) => a - b).join(',');
    out.set(`${ids(node.first)}|${ids(node.second)}`, node);
    splitsByWindows(node.first, out);
    splitsByWindows(node.second, out);
    return out;
}

// {from, to} on a split; a symbol, so that a copy keeps it and no saved or
// logged tree shows it.
const AUTO = Symbol('auto');

// A minimum size moved the split from `before`: no change by the user, and the
// ratio another display would lay out.
export function noteAutoRatio(node, before) {
    if (node.ratio === before) return;
    node[AUTO] = { from: node[AUTO]?.to === before ? node[AUTO].from : before, to: node.ratio };
}

const wantedRatio = node => (node[AUTO]?.to === node.ratio ? node[AUTO].from : node.ratio);

// The ratios as they are, whatever led to them.
export function withoutAuto(node) {
    if (node?.type !== 'split') return node;
    delete node[AUTO];
    withoutAuto(node.first);
    withoutAuto(node.second);
    return node;
}

function copySplit(to, from) {
    to.direction = from.direction;
    if (from.pinned) to.pinned = true;
    else delete to.pinned;
}

// The tree as it is now, for the display it came from: without what the other
// display's minimum sizes did to the ratios, and a direction nobody changed
// since it was first laid out there (`shown`, after Spiral's orientation) is
// home's.
function forHome(home, now, shown) {
    const tree = prunedTree(now, () => true);
    const here = new Set(treeWindows(tree));
    const was = splitsByWindows(prunedTree(home, w => here.has(w)));
    const first = splitsByWindows(prunedTree(shown, w => here.has(w)));
    for (const [key, node] of splitsByWindows(tree)) {
        node.ratio = wantedRatio(node);
        delete node[AUTO];
        const h = was.get(key);
        if (!h) continue;
        const s = first.get(key) ?? h;
        if (node.direction === s.direction && !!node.pinned === !!s.pinned) copySplit(node, h);
    }
    return tree;
}

// Write `part`, some of the tree's windows arranged anew, into `tree`: a split
// that divides them as before takes the part's ratio and direction; where they
// were rearranged they take their places in reading order.
function overlay(tree, part) {
    const own = new Set(treeWindows(tree));
    const from = prunedTree(part, w => own.has(w));
    if (!from) return;
    const moved = new Set(treeWindows(from));
    const count = node => treeWindows(node).filter(w => moved.has(w)).length;
    const leaves = (node, out = []) => {
        if (node.type === 'leaf' && moved.has(node.window)) out.push(node);
        if (node.type === 'split') {
            leaves(node.first, out);
            leaves(node.second, out);
        }
        return out;
    };
    const walk = (node, p) => {
        if (node.type === 'leaf') {
            node.window = p.window;
            return;
        }
        const [a, b] = [count(node.first), count(node.second)];
        if (!a || !b) {
            walk(a ? node.first : node.second, p);
        } else if (treeWindows(p.first).length === a) {
            node.ratio = p.ratio;
            delete node[AUTO];
            copySplit(node, p);
            walk(node.first, p.first);
            walk(node.second, p.second);
        } else {
            const wins = treeWindows(p);
            leaves(node).forEach((leaf, i) => { leaf.window = wins[i]; });
        }
    };
    walk(tree, from);
}

// `order` with the windows of `now` in now's order, in the places they held;
// the others keep theirs.
export function mergedOrder(order, now) {
    const own = new Set(order);
    const next = now.filter(w => own.has(w));
    const moved = new Set(next);
    return order.map(w => (moved.has(w) ? next.shift() : w));
}

export const same = (a, b) => (a instanceof Map && b instanceof Map
    ? JSON.stringify([...a]) === JSON.stringify([...b]) : a === b);

// Nobody changed the tree between a and b (what minimum sizes did aside).
function sameTree(a, b) {
    if (a?.type !== 'split' || b?.type !== 'split') return a?.type === b?.type && a?.window === b?.window;
    return a.direction === b.direction && !!a.pinned === !!b.pinned && Math.abs(wantedRatio(a) - wantedRatio(b)) < 1e-6
        && sameTree(a.first, b.first) && sameTree(a.second, b.second);
}

// home as changed while its windows were on other workspaces. parts: one
// { now, shown } per workspace they were on; members: the windows that are
// back. More than one part (a fixed display's windows wait on a workspace per
// home workspace), or windows still away: each part is written into home's
// tree. A value changed in several parts comes from the one with most windows.
export function carriedBack(home, parts, members) {
    const own = new Set(home.order);
    const sorted = parts.map(p => ({ ...p, wins: p.now.order.filter(w => own.has(w)) }))
        .sort((a, b) => b.wins.length - a.wins.length);
    const value = name => {
        const changed = sorted.find(p => !same(p.now[name], (p.shown ?? home)[name]));
        return changed ? changed.now[name] : home[name];
    };
    const out = { layout: value('layout'), master: value('master'), stack: value('stack'), tree: home.tree, order: home.order };
    for (const p of sorted) out.order = mergedOrder(out.order, p.wins);
    if (!isBspLayout(out.layout)) return out;
    const trees = sorted.filter(p => isBspLayout(p.now.layout) && !(p.shown && sameTree(p.now.tree, p.shown.tree)))
        .map(p => forHome(home.tree, prunedTree(p.now.tree, w => own.has(w)), p.shown?.tree ?? home.tree))
        .filter(Boolean);
    if (trees.length === 0) return out;
    const covered = new Set(treeWindows(trees[0]));
    if (!home.tree || (trees.length === 1 && treeWindows(home.tree).every(w => covered.has(w) || !members.has(w)))) {
        out.tree = trees[0];
        return out;
    }
    out.tree = prunedTree(home.tree, () => true);
    for (const t of trees) overlay(out.tree, t);
    return out;
}
