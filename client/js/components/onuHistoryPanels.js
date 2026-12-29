// Inline history panels for the ONU detail "Device info" tab:
//   - Optical History: ONU RX (downstream, what the ONU receives) and OLT RX
//     (upstream, what the OLT receives from this ONU) as two separate series.
//   - Status History: status changes, newest first, with polling gaps shown
//     as "no data".
//
// Source: GET /api/topology/olts/:oltId/onus/:onuIndex/history (read-only,
// unchanged). It reads olt_onu_metrics (every stored poll, kept 24 h) and
// olt_onu_metrics_hourly (hourly averages, kept 90 days). Nothing here polls
// the OLT. OLT RX is not polled by this system: the endpoint says so in
// rxAtOlt.available, and the panel shows "Not polled" instead of a line.
// Times are shown in WIB (Asia/Jakarta) whatever the browser's timezone.

import { icon, esc, emptyState, onuStatusBadge, onuStatusMeta, fmtRelative, RX_WEAK_DBM, RX_WARN_DBM } from '../utils/ui.js';
import { fetchOnuHistory, findOnu } from './onuActions.js';

const RANGES = [['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days']];
const rangeLabel = (k, l) => `<span class="l-long">${l}</span><span class="l-short">${k}</span>`;
const CACHE_TTL_MS = 20000;
const STATUS_PAGE = 10;

/* ---------------------------------------------------------------- shared */

// Both panels ask for 24 h on open; one request serves both.
const cache = new Map();
function loadHistory(oltId, onuIndex, range, { force = false } = {}) {
    const key = `${oltId}|${onuIndex}|${range}`;
    const hit = cache.get(key);
    if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise;
    const promise = fetchOnuHistory(oltId, onuIndex, range);
    cache.set(key, { at: Date.now(), promise });
    promise.catch(() => cache.delete(key));
    if (cache.size > 40) cache.delete(cache.keys().next().value);
    return promise;
}

const WIB_FULL = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const WIB_HM = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const WIB_DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short' });
const WIB_DAYHM = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const fmtWib = (t) => `${WIB_FULL.format(new Date(t)).replace(',', '')} WIB`;

const fmtDbmNum = (v) => (v == null || Number.isNaN(v) ? '—' : v.toFixed(2));
const rxTone = (v) => (v == null ? 'na' : v < RX_WEAK_DBM ? 'bad' : v < RX_WARN_DBM ? 'warn' : 'good');

function fmtDur(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${s % 60}s`;
    return `${s}s`;
}

const failBox = (title, msg) => `<div class="alert alert-danger">${icon('xCircle', { size: 18 })}<div class="alert-body"><div class="alert-title">${esc(title)}</div><div class="alert-text">${esc(msg)}</div></div></div>`;
const loading = (text) => `<div class="loading-inline">${icon('refresh', { size: 14, cls: 'spin' })}${esc(text)}</div>`;

/* -------------------------------------------------------- Optical History */

function stats(points, hasMinMax) {
    if (!points.length) return null;
    if (hasMinMax) {
        const n = points.reduce((s, p) => s + p.samples, 0);
        return {
            min: Math.min(...points.map(p => p.min)),
            max: Math.max(...points.map(p => p.max)),
            avg: points.reduce((s, p) => s + p.avg * p.samples, 0) / n
        };
    }
    return {
        min: Math.min(...points.map(p => p.avg)),
        max: Math.max(...points.map(p => p.avg)),
        avg: points.reduce((s, p) => s + p.avg, 0) / points.length
    };
}

// Two-series SVG line chart over the whole selected period. A line breaks
// where buckets are missing (ONU offline, or the OLT not polled).
function chartSvg(series, { t0, t1, bucketMs, width }) {
    const W = Math.max(300, Math.round(width)), H = width < 520 ? 210 : 250;
    const L = 44, R = 12, T = 22, B = 26;
    const vals = series.flatMap(s => s.points.map(p => p.v));
    let lo = Math.min(...vals, RX_WEAK_DBM), hi = Math.max(...vals, RX_WARN_DBM);
    lo = Math.floor(lo - 1); hi = Math.ceil(hi + 1);
    const x = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
    const y = (v) => T + ((hi - v) / Math.max(1, hi - lo)) * (H - T - B);

    const paths = series.map(s => {
        const segs = [];
        let cur = [];
        s.points.forEach((p, i) => {
            if (i && p.t - s.points[i - 1].t > bucketMs * 1.5) { segs.push(cur); cur = []; }
            cur.push(p);
        });
        segs.push(cur);
        const d = segs.filter(g => g.length > 1).map(g => g.map((p, k) => `${k ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')).join('');
        const lone = segs.filter(g => g.length === 1).map(g => `<circle cx="${x(g[0].t).toFixed(1)}" cy="${y(g[0].v).toFixed(1)}" r="2.5" class="oh-dot ${s.cls}"/>`).join('');
        return `${d ? `<path d="${d}" class="oh-line ${s.cls}"/>` : ''}${lone}`;
    }).join('');

    const ticksY = [];
    const stepY = Math.max(1, Math.round((hi - lo) / 5));
    for (let v = hi; v >= lo; v -= stepY) ticksY.push(v);
    const span = t1 - t0;
    const fmtX = (t) => (span > 36 * 3600e3 ? WIB_DAY : span > 20 * 3600e3 ? WIB_DAYHM : WIB_HM).format(new Date(t));
    const nX = W < 520 ? 3 : 5;
    const ticksX = Array.from({ length: nX }, (_, i) => t0 + (i / (nX - 1)) * span);

    return {
        geo: { W, H, L, R, T, B, x, y },
        svg: `<svg class="oh-chart" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="ONU RX and OLT RX power over time, dBm">
            ${ticksY.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="axis" text-anchor="end">${v}</text>`).join('')}
            <text x="${L - 6}" y="11" class="axis axis-unit" text-anchor="end">dBm</text>
            ${ticksX.map((t, i) => `<text x="${x(t)}" y="${H - 7}" class="axis" text-anchor="${i === 0 ? 'start' : i === ticksX.length - 1 ? 'end' : 'middle'}">${fmtX(t)}</text>`).join('')}
            <line x1="${L}" x2="${W - R}" y1="${y(RX_WARN_DBM)}" y2="${y(RX_WARN_DBM)}" class="thr thr-warn"/>
            <line x1="${L}" x2="${W - R}" y1="${y(RX_WEAK_DBM)}" y2="${y(RX_WEAK_DBM)}" class="thr thr-bad"/>
            ${paths}
            <line class="oh-hover-line" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/>
            ${series.map(s => `<circle class="oh-hover-dot ${s.cls}" r="4" cx="0" cy="0" visibility="hidden"/>`).join('')}
        </svg>`
    };
}

/** fetcher(range) and live() replace the ONU of the OLT pages, for pages without OLT access. */
export function mountOpticalHistory(el, { oltId, onuIndex, fetcher = null, live: liveOf = () => findOnu(oltId, onuIndex) }) {
    let alive = true;
    let range = '24h';
    let seq = 0;
    let last = null;    // { h, range } of the last good load, for re-render on resize

    el.classList.add('oh-card');
    el.innerHTML = `
        <div class="card-header oh-head">
            <div class="card-header-title">${icon('signal')}<h3>Optical History</h3><span class="badge badge-neutral badge-sm oh-hourly" hidden>Hourly average</span></div>
            <div class="oh-tools">
                <div class="segmented" role="tablist" aria-label="Period">${RANGES.map(([k, l]) => `<button type="button" class="seg-btn${k === range ? ' is-active' : ''}" data-range="${k}" role="tab" aria-selected="${k === range}" aria-label="${l}">${rangeLabel(k, l)}</button>`).join('')}</div>
                <button type="button" class="icon-btn" data-role="reload" data-tip="Reload history" aria-label="Reload optical history">${icon('refresh', { size: 16 })}</button>
            </div>
        </div>
        <div class="card-body" data-role="out">${loading('Loading optical history…')}</div>`;
    const out = el.querySelector('[data-role="out"]');

    function statBlock(title, cls, cells, note) {
        return `<div class="oh-series">
            <div class="oh-series-title"><i class="oh-swatch ${cls}"></i>${title}${note ? `<span class="oh-series-note">${note}</span>` : ''}</div>
            <div class="oh-stats">${cells}</div>
        </div>`;
    }
    const cell = (label, v, sub = '') => `<div class="oh-stat"><span class="oh-stat-label">${label}</span><span class="oh-stat-value pm-rx rx-${rxTone(v)}">${fmtDbmNum(v)}${v == null ? '' : '<small> dBm</small>'}</span>${sub ? `<span class="oh-stat-sub">${sub}</span>` : ''}</div>`;

    // Current = the live SNMP value from the store, not a history row.
    function curCell() {
        const live = liveOf();
        const v = live?.status === 'online' && live.rxPowerDbm != null ? live.rxPowerDbm : null;
        return cell('Current', v, v == null ? (live ? 'ONU not online' : 'waiting for live data') : 'latest poll');
    }
    function updateLive() {
        const c = out.querySelector('[data-role="cur"]');
        if (c) { const html = curCell(); if (c._v !== html) { c._v = html; c.innerHTML = html; } }
    }

    function draw() {
        if (!last) return;
        const { h } = last;
        const hourly = !h.rx.hasMinMax;
        el.querySelector('.oh-hourly').hidden = !hourly;
        const bucketMs = h.rx.bucketSeconds * 1000;
        const t1 = Date.parse(h.generatedAt);
        const spanMs = { '1h': 3600e3, '6h': 6 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 }[last.range];
        const t0 = t1 - spanMs;

        const onuPts = h.rx.points.map(p => ({ t: Date.parse(p.t), v: p.avg, min: p.min, max: p.max, samples: p.samples }));
        // OLT RX: drawn only if the backend ever returns real points for it.
        const oltAvail = !!h.rxAtOlt?.available && Array.isArray(h.rxAtOlt.points);
        const oltPts = oltAvail ? h.rxAtOlt.points.map(p => ({ t: Date.parse(p.t), v: p.avg, min: p.min ?? null, max: p.max ?? null, samples: p.samples ?? null })) : [];
        const oltReason = h.rxAtOlt?.reason || 'Upstream RX at the OLT is not polled by this system.';

        const s1 = stats(h.rx.points, h.rx.hasMinMax);
        const s2 = oltAvail ? stats(h.rxAtOlt.points, false) : null;
        const ofHourly = hourly ? 'of hourly averages' : '';

        const statsHtml = `<div class="oh-stats-wrap">
            ${statBlock('ONU RX <small>downstream, received by the ONU</small>', 'oh-onu',
                `<div data-role="cur">${curCell()}</div>`
                + cell('Minimum', s1?.min ?? null, ofHourly) + cell('Maximum', s1?.max ?? null, ofHourly) + cell('Average', s1?.avg ?? null, hourly ? 'hourly averages' : ''))}
            ${oltAvail
                ? statBlock('OLT RX <small>upstream, received by the OLT</small>', 'oh-olt', cell('Current', oltPts.length ? oltPts[oltPts.length - 1].v : null) + cell('Minimum', s2?.min ?? null) + cell('Maximum', s2?.max ?? null) + cell('Average', s2?.avg ?? null))
                : `<div class="oh-series is-na">
                    <div class="oh-series-title"><i class="oh-swatch oh-olt is-na"></i>OLT RX <small>upstream, received by the OLT</small><span class="oh-series-note"><span class="q-badge q-na">Not polled</span></span></div>
                    <p class="oh-na-text">${esc(oltReason)} No current, minimum, maximum or average and no history are available for it.</p>
                </div>`}
        </div>`;

        const series = [{ key: 'onu', label: 'ONU RX', cls: 'oh-onu', points: onuPts }];
        if (oltAvail) series.push({ key: 'olt', label: 'OLT RX', cls: 'oh-olt', points: oltPts });

        const legend = `<div class="oh-legend">
            <span><i class="oh-swatch oh-onu"></i>ONU RX${hourly ? ' (hourly average)' : h.rx.bucketSeconds >= 60 ? ` (${h.rx.bucketSeconds / 60}-min average)` : ''}</span>
            <span class="${oltAvail ? '' : 'is-na'}"><i class="oh-swatch oh-olt"></i>OLT RX${oltAvail ? '' : ': not polled'}</span>
            <span><i class="lg lg-warn"></i>${RX_WARN_DBM} dBm</span><span><i class="lg lg-bad"></i>${RX_WEAK_DBM} dBm</span>
        </div>`;

        const anyPts = onuPts.length || oltPts.length;
        const foot = `<p class="text-xs text-tertiary mt-2">${hourly
            ? `<strong>7 and 30 days show hourly averages</strong> (the system keeps per-poll values for ${Math.round(h.retention.rawMs / 3600e3)} hours only). An hourly average includes every poll in that hour, also while the ONU was offline.`
            : `${h.rx.bucketSeconds / 60}-minute averages of the stored polls, only while the ONU was online. A break in the line means no online reading (ONU offline, or the OLT was not polled).`}
            Times in WIB.</p>`;

        if (!anyPts) {
            out.innerHTML = `${statsHtml}${emptyState({ iconName: 'signal', title: 'No optical history for this period', desc: hourly ? 'No hourly averages are stored for this ONU in this period yet.' : 'No online readings were stored for this ONU in this period (it may have been offline, or the OLT was not being polled).' })}${foot}`;
            return;
        }

        out.innerHTML = `${statsHtml}<div class="oh-chart-box">${legend}<div class="oh-chart-wrap" data-role="chart"></div></div>${foot}`;
        const wrap = out.querySelector('[data-role="chart"]');
        const { svg, geo } = chartSvg(series, { t0, t1, bucketMs, width: wrap.clientWidth || 640 });
        wrap.innerHTML = `${svg}<div class="oh-tip" hidden></div>`;
        bindHover(wrap, series, geo, { t0, t1, bucketMs, hourly });
    }

    function bindHover(wrap, series, geo, { t0, t1, bucketMs, hourly }) {
        const svg = wrap.querySelector('svg');
        const tip = wrap.querySelector('.oh-tip');
        const hl = svg.querySelector('.oh-hover-line');
        const dots = [...svg.querySelectorAll('.oh-hover-dot')];
        const nearest = (pts, t) => {
            let best = null;
            for (const p of pts) if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
            return best && Math.abs(best.t - t) <= bucketMs * 0.75 ? best : null;
        };
        const hide = () => { tip.hidden = true; hl.setAttribute('visibility', 'hidden'); dots.forEach(d => d.setAttribute('visibility', 'hidden')); };
        const show = (e) => {
            const r = svg.getBoundingClientRect();
            const px = (e.clientX - r.left) * (geo.W / r.width);
            if (px < geo.L || px > geo.W - geo.R) { hide(); return; }
            const t = t0 + ((px - geo.L) / (geo.W - geo.L - geo.R)) * (t1 - t0);
            const hits = series.map(s => nearest(s.points, t));
            const ref = hits.find(Boolean);
            if (!ref) { hide(); return; }
            const xx = geo.x(ref.t);
            hl.setAttribute('x1', xx); hl.setAttribute('x2', xx); hl.setAttribute('visibility', 'visible');
            hits.forEach((p, i) => {
                if (p) { dots[i].setAttribute('cx', geo.x(p.t)); dots[i].setAttribute('cy', geo.y(p.v)); dots[i].setAttribute('visibility', 'visible'); }
                else dots[i].setAttribute('visibility', 'hidden');
            });
            const rows = series.map((s, i) => {
                const p = hits[i];
                const extra = p && p.min != null && p.max != null ? `<span class="oh-tip-sub">min ${fmtDbmNum(p.min)} · max ${fmtDbmNum(p.max)}${p.samples ? ` · ${p.samples} polls` : ''}</span>` : '';
                return `<div class="oh-tip-row"><i class="oh-swatch ${s.cls}"></i>${s.label}<strong class="pm-rx rx-${rxTone(p?.v)}">${p ? `${fmtDbmNum(p.v)} dBm` : 'no data'}</strong></div>${extra}`;
            }).join('');
            const oltRow = series.some(s => s.key === 'olt') ? '' : '<div class="oh-tip-row is-na"><i class="oh-swatch oh-olt"></i>OLT RX<strong>Not polled</strong></div>';
            tip.innerHTML = `<div class="oh-tip-time">${esc(fmtWib(ref.t))}${hourly ? ' · hourly avg.' : ''}</div>${rows}${oltRow}`;
            tip.hidden = false;
            const wr = wrap.getBoundingClientRect();
            const left = (xx / geo.W) * r.width + (r.left - wr.left);
            const tw = tip.offsetWidth;
            tip.style.left = `${Math.min(Math.max(4, left + 12 + tw > wr.width ? left - tw - 12 : left + 12), Math.max(4, wr.width - tw - 4))}px`;
            tip.style.top = '8px';
        };
        svg.addEventListener('pointermove', show);
        svg.addEventListener('pointerdown', show);
        svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hide(); });
        wrap._hide = hide;
    }

    async function load({ force = false } = {}) {
        const my = ++seq;
        el.querySelectorAll('[data-range]').forEach(b => { b.classList.toggle('is-active', b.dataset.range === range); b.setAttribute('aria-selected', String(b.dataset.range === range)); });
        if (!last || last.range !== range) out.innerHTML = loading('Loading optical history…');
        try {
            const h = await (fetcher ? fetcher(range) : loadHistory(oltId, onuIndex, range, { force }));
            if (!alive || my !== seq) return;
            last = { h, range };
            draw();
        } catch (err) {
            if (alive && my === seq) { last = null; out.innerHTML = failBox('Could not load optical history', err.message); }
        }
    }

    el.querySelector('.segmented').addEventListener('click', (e) => {
        const b = e.target.closest('[data-range]');
        if (b && b.dataset.range !== range) { range = b.dataset.range; load(); }
    });
    el.querySelector('[data-role="reload"]').addEventListener('click', () => load({ force: true }));
    const onDocDown = (e) => { const w = out.querySelector('[data-role="chart"]'); if (w && !w.contains(e.target)) w._hide?.(); };
    document.addEventListener('pointerdown', onDocDown, true);

    let rw = 0;
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
        const w = out.clientWidth;
        if (Math.abs(w - rw) > 8) { rw = w; draw(); }
    }) : null;
    ro?.observe(out);

    load();
    return {
        reload: (opts) => load(opts),
        updateLive,
        destroy() { alive = false; ro?.disconnect(); document.removeEventListener('pointerdown', onDocDown, true); }
    };
}

/* --------------------------------------------------------- Status History */

const TONE_CLS = { success: 'tone-success', danger: 'tone-danger', los: 'tone-danger', warning: 'tone-warning', info: 'tone-info', neutral: '' };

function eventKind(e) {
    if (e.first) return 'State at start of period';
    if (e.gapBefore) return e.previous === e.status ? 'Polling resumed' : 'Changed during a polling gap';
    if (e.status === 'online') return 'Came online';
    if (e.previous === 'online') return 'Went offline';
    return 'Status changed';
}

export function mountStatusHistory(el, { oltId, onuIndex }) {
    let alive = true;
    let seq = 0;
    let shown = STATUS_PAGE;
    let items = [];
    let meta = null;

    el.classList.add('sh-card');
    el.innerHTML = `
        <div class="card-header">
            <div class="card-header-title">${icon('history')}<h3>Status History</h3></div>
            <div class="card-header-actions"><button type="button" class="icon-btn" data-role="reload" data-tip="Reload history" aria-label="Reload status history">${icon('refresh', { size: 16 })}</button></div>
        </div>
        <div class="card-body" data-role="out">${loading('Loading status history…')}</div>`;
    const out = el.querySelector('[data-role="out"]');

    function draw() {
        if (!meta) return;
        if (!items.length) {
            out.innerHTML = emptyState({ iconName: 'history', title: 'No status data', desc: `No polls were stored for this ONU in the last ${meta.hours} hours.` });
            return;
        }
        const list = items.slice(0, shown).map(it => {
            if (it.gap) {
                return `<li class="sh-item sh-gap">
                    <span class="sh-dot"></span>
                    <div class="sh-body">
                        <div class="sh-title"><span class="badge badge-neutral badge-sm">No data</span><span class="text-sm">OLT not polled for ${esc(fmtDur(it.to - it.from))}</span></div>
                        <div class="sh-meta">${esc(fmtWib(it.from))} → ${esc(fmtWib(it.to))} · state unknown in this window</div>
                    </div>
                </li>`;
            }
            const e = it.e;
            const tone = onuStatusMeta(e.status).tone;
            const showPrev = e.previous && !e.first && e.previous !== e.status;
            return `<li class="sh-item">
                <span class="sh-dot ${TONE_CLS[tone] ?? ''}"></span>
                <div class="sh-body">
                    <div class="sh-title">${showPrev ? `${onuStatusBadge(e.previous, { small: true })}<span class="sh-arrow" aria-label="to">→</span>` : ''}${onuStatusBadge(e.status, { small: true })}
                        <span class="sh-kind">${esc(eventKind(e))}</span></div>
                    <div class="sh-meta"><span class="sh-time" title="${esc(fmtRelative(e.at))}">${esc(fmtWib(e.at))}</span>
                        ${it.dur ? `<span>· ${esc(it.dur)}</span>` : ''}
                        ${e.reason ? `<span>· reason: ${esc(e.reason)}</span>` : ''}
                        <span class="sh-src" data-tip="From the ONU status stored at every OLT SNMP poll">POLL</span></div>
                </div>
            </li>`;
        }).join('');
        const changes = items.filter(it => !it.gap && !it.e.first && it.e.previous !== it.e.status).length;
        const drops = items.filter(it => !it.gap && !it.e.first && it.e.status !== 'online' && it.e.previous === 'online').length;
        out.innerHTML = `
            <div class="sh-summary text-sm">${changes ? `${changes} change${changes === 1 ? '' : 's'}` : 'No status changes'}${drops ? `, <strong>${drops}</strong> × online → not online` : ''} in the last ${meta.hours} hours.</div>
            <ul class="sh-list">${list}</ul>
            <div class="sh-foot">
                <span class="text-xs text-tertiary">Showing ${Math.min(shown, items.length)} of ${items.length}</span>
                ${shown < items.length ? `<button type="button" class="btn btn-sm" data-role="more">Show ${Math.min(STATUS_PAGE, items.length - shown)} more</button>` : ''}
            </div>
            <p class="text-xs text-tertiary mt-2">Built from the status stored at every OLT poll; changes shorter than one poll are not visible. Status is kept for ${meta.hours} hours${meta.truncated ? ' (only the latest 500 changes)' : ''}. Times in WIB.</p>`;
    }

    async function load({ force = false } = {}) {
        const my = ++seq;
        try {
            const h = await loadHistory(oltId, onuIndex, '24h', { force });
            if (!alive || my !== seq) return;
            const ev = h.status.events;
            const lastSample = h.status.lastSample;
            const built = [];
            ev.forEach((e, i) => {
                const next = ev[i + 1];
                let dur = '';
                if (next && !next.gapBefore) dur = fmtDur(Date.parse(next.at) - Date.parse(e.at));
                else if (next?.gapBefore) dur = `≥ ${fmtDur(Date.parse(next.gapBefore.from) - Date.parse(e.at))}`;
                else if (lastSample) dur = `${fmtDur(Date.parse(lastSample.at) - Date.parse(e.at))}, ongoing`;
                // chronological: the polling gap comes before the event that ends it
                if (e.gapBefore) built.push({ gap: true, from: Date.parse(e.gapBefore.from), to: Date.parse(e.gapBefore.to) });
                built.push({ e, dur });
            });
            items = built.reverse();   // newest first
            meta = { hours: Math.round(h.status.coverageMs / 3600e3), truncated: h.status.truncated };
            draw();
        } catch (err) {
            if (alive && my === seq) out.innerHTML = failBox('Could not load status history', err.message);
        }
    }

    out.addEventListener('click', (e) => {
        if (e.target.closest('[data-role="more"]')) { shown += STATUS_PAGE; draw(); }
    });
    el.querySelector('[data-role="reload"]').addEventListener('click', () => load({ force: true }));

    load();
    return {
        reload: (opts) => load(opts),
        destroy() { alive = false; }
    };
}
