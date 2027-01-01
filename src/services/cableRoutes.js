// The way of a cable on the map: which ways are possible between two places,
// and putting a drawn line on the poles it passes. Pure: no database.
//
// A path is a list of [latitude, longitude] or [latitude, longitude, pole id].
'use strict';

const { haversineMeters } = require('../utils/geo.js');

const SPAN = 120;           // farther than this between two poles needs a look
const SNAP = 10;            // a pole this close to a line carries the cable
const AT_BOX = 8;           // the pole a box hangs on is the box
const MAX_NODES = 800;

const metres = (a, b) => haversineMeters({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });
const pathLength = (path) => path.reduce((s, p, i) => (i ? s + metres(path[i - 1], p) : 0), 0);

/** Flat metres around a place: good enough for some kilometres, and quick. */
function flat(at) {
    const k = Math.cos((at[0] * Math.PI) / 180);
    return (p) => [(p[1] - at[1]) * 111195 * k, (p[0] - at[0]) * 111195];
}

/** Distance from p to the piece a-b (flat points), and where on it (0..1). */
function toPiece(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return { d: Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy), t };
}

/** Metres from a place to a path. */
function distanceTo(path, at) {
    const f = flat(at), line = path.map(f);
    let best = line.length === 1 ? Math.hypot(...line[0]) : Infinity;
    for (let i = 1; i < line.length; i++) best = Math.min(best, toPiece([0, 0], line[i - 1], line[i]).d);
    return best;
}

/**
 * The same line, on the poles it passes. poles: [{ id, at: [lat, lng] }].
 * fixed: [start, end], true when that end is at a box and stays there.
 */
function snap(path, poles, { within = SNAP, fixed = [true, true] } = {}) {
    if (path.length < 2 || !poles.length) return path;
    const f = flat(path[0]);
    const lats = path.map(p => p[0]), lngs = path.map(p => p[1]), pad = 0.0003;
    const box = [Math.min(...lats) - pad, Math.max(...lats) + pad, Math.min(...lngs) - pad, Math.max(...lngs) + pad];
    const on = new Set(path.map(p => p[2]).filter(Boolean));
    const line = path.map(f), last = path.length - 1;
    const moved = new Map();        // index of a point -> { pole, d }
    const added = [];               // { i, t, pole }: between point i-1 and i
    for (const pole of poles) {
        const [lat, lng] = pole.at;
        if (on.has(pole.id) || lat < box[0] || lat > box[1] || lng < box[2] || lng > box[3]) continue;
        const p = f(pole.at);
        if ([0, last].some((i, n) => fixed[n] && Math.hypot(p[0] - line[i][0], p[1] - line[i][1]) <= within)) continue;
        let best = { d: Infinity };
        for (let i = 1; i <= last; i++) { const h = toPiece(p, line[i - 1], line[i]); if (h.d < best.d) best = { ...h, i }; }
        if (best.d > within) continue;
        // A turning point that stands for the pole becomes the pole.
        const near = [best.i - 1, best.i].map(i => ({ i, d: Math.hypot(p[0] - line[i][0], p[1] - line[i][1]) }))
            .filter(n => n.d <= within && !path[n.i][2] && !(n.i === 0 && fixed[0]) && !(n.i === last && fixed[1])).sort((a, b) => a.d - b.d)[0];
        if (near && !(moved.get(near.i)?.d <= near.d)) {
            const old = moved.get(near.i);
            moved.set(near.i, { pole, d: near.d });
            if (old) added.push({ i: best.i, t: best.t, pole: old.pole });
        } else added.push({ i: best.i, t: best.t, pole });
    }
    added.sort((a, b) => a.i - b.i || a.t - b.t);
    const out = [];
    path.forEach((p, i) => {
        for (const a of added) if (a.i === i) out.push([...a.pole.at, a.pole.id]);
        const m = moved.get(i);
        out.push(m ? [...m.pole.at, m.pole.id] : p);
    });
    return out;
}

/**
 * Up to three ways from one place to another, the best first. It likes places
 * where a cable hangs already, then poles, and crosses what is left in a
 * straight line. cables: paths.
 * Returns [{ path, lengthM, poles, along, gaps }]: along = metres beside other
 * cables, gaps = pieces longer than SPAN without one.
 */
function suggest({ from, to, poles, cables = [], max = 3 }) {
    const direct = metres(from, to);
    const f = flat(from), target = f(to);
    const pad = Math.max(300, direct / 2);
    const inside = (p) => { const [x, y] = f(p); return x > Math.min(0, target[0]) - pad && x < Math.max(0, target[0]) + pad && y > Math.min(0, target[1]) - pad && y < Math.max(0, target[1]) + pad; };
    const nodes = [from, to];
    const byPole = new Map();
    const usable = poles.filter(p => inside(p.at) && metres(p.at, from) > AT_BOX && metres(p.at, to) > AT_BOX)
        .map(p => ({ p, d: metres(p.at, from) + metres(p.at, to) })).sort((a, b) => a.d - b.d).slice(0, MAX_NODES);
    for (const { p } of usable) { byPole.set(p.id, nodes.length); nodes.push([...p.at, p.id]); }
    const firstBend = nodes.length;
    const beside = new Map();       // "a|b" -> true: a cable runs there
    const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
    for (const path of cables) {
        let before = null;
        for (const p of path) {
            let n = null;
            if (metres(p, from) <= AT_BOX) n = 0;
            else if (metres(p, to) <= AT_BOX) n = 1;
            else if (p[2] && byPole.has(p[2])) n = byPole.get(p[2]);
            else if (inside(p) && nodes.length < MAX_NODES + 500) { n = nodes.length; nodes.push([p[0], p[1]]); }
            if (n !== null && before !== null && n !== before) beside.set(key(n, before), true);
            before = n;
        }
    }
    const xy = nodes.map(f);
    const links = nodes.map(() => []);
    for (const k of beside.keys()) { const [a, b] = k.split('|').map(Number); links[a].push(b); links[b].push(a); }
    const used = new Map();
    function cost(a, b) {
        const d = Math.hypot(xy[a][0] - xy[b][0], xy[a][1] - xy[b][1]);
        const along = beside.has(key(a, b));
        // Short spans are cheaper, so that it goes from pole to pole; what is
        // over the limit costs double.
        const c = along ? d * 0.6 : Math.min(d, SPAN) * (1 + Math.min(d, SPAN) / SPAN * 0.6) + Math.max(0, d - SPAN) * 2.2;
        return (c + 2) * (used.get(key(a, b)) ?? 1);
    }
    function search() {
        const n = nodes.length, dist = new Float64Array(n).fill(Infinity), prev = new Int32Array(n).fill(-1), done = new Uint8Array(n);
        dist[0] = 0;
        for (;;) {
            let u = -1;
            for (let i = 0; i < n; i++) if (!done[i] && dist[i] < Infinity && (u < 0 || dist[i] < dist[u])) u = i;
            if (u < 0 || u === 1) break;
            done[u] = 1;
            const step = (v) => { if (done[v]) return; const c = dist[u] + cost(u, v); if (c < dist[v]) { dist[v] = c; prev[v] = u; } };
            // A bend of another cable leads on along that cable only.
            if (u < firstBend) for (let v = 0; v < firstBend; v++) step(v);
            for (const v of links[u]) step(v);
        }
        const way = [];
        for (let v = 1; v >= 0; v = prev[v]) way.unshift(v);
        return way;
    }
    const out = [], seen = new Set();
    const add = (way) => {
        const id = way.join();
        if (seen.has(id)) return;
        seen.add(id);
        const pieces = way.slice(1).map((n, i) => ({ d: metres(nodes[way[i]], nodes[n]), along: beside.has(key(way[i], n)) }));
        const path = snap(way.map(i => nodes[i]), usable.map(u => u.p));
        if (out.some(r => r.path.length === path.length && r.path.every((p, i) => p[0] === path[i][0] && p[1] === path[i][1]))) return;
        out.push({
            path, lengthM: Math.round(pathLength(path)), poles: path.filter(p => p[2]).length,
            along: Math.round(pieces.reduce((s, p) => s + (p.along ? p.d : 0), 0)), gaps: pieces.filter(p => p.d > SPAN && !p.along).length
        });
    };
    for (let i = 0; i < 6 && out.length < max; i++) {
        const way = search();
        add(way);
        for (let j = 1; j < way.length; j++) { const k = key(way[j - 1], way[j]); used.set(k, (used.get(k) ?? 1) * 1.7); }
    }
    // No detour that is much longer than the best way, and the straight line
    // as the last resort.
    const good = out.filter((r, i) => i === 0 || r.lengthM <= Math.max(out[0].lengthM * 2, out[0].lengthM + 150));
    if (!seen.has('0,1') && good.length === max) good.pop();
    out.length = 0; out.push(...good);
    add([0, 1]);
    return out.slice(0, max);
}

module.exports = { SPAN, SNAP, metres, pathLength, distanceTo, snap, suggest };
