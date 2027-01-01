// The way of a cable on the map: choose one of the suggested ways, drag its
// points from pole to pole, add turning points, and save. Used on the map page
// and in a dialog (openRouteDialog) on the pages of a client and a job.
//
// A path is a list of [latitude, longitude] or [latitude, longitude, pole id].
// The server checks it again and puts it on the poles.

import { api } from '../../utils/api.js';
import { icon, esc, openDialog, confirmDialog, toast } from '../../utils/ui.js';
import { baseLayer } from './tiles.js';
import { distanceMeters } from './ftthModel.js';
import { formatDistance } from './ftthAssetModel.js';

const SNAP_PX = 18;             // a point dropped this close to a pole hangs on it
const TAP_PX = 14;
const BESIDE = 8;               // metres: this close to another cable it runs along it
const POLES_ZOOM = 15;
const BASEMAP_KEY = 'ftth.basemap.v1';

const metres = (a, b) => distanceMeters({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });
export const pathLength = (path) => path.reduce((s, p, i) => (i ? s + metres(path[i - 1], p) : 0), 0);
const same = (a, b) => a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1]);

/** How far p is from the piece a-b, in metres, and where on it (0..1). */
function toPiece(p, a, b) {
    const k = Math.cos((p[0] * Math.PI) / 180) * 111195;
    const ax = (a[1] - p[1]) * k, ay = (a[0] - p[0]) * 111195, dx = (b[1] - p[1]) * k - ax, dy = (b[0] - p[0]) * 111195 - ay, l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l)) : 0;
    return { d: Math.hypot(ax + t * dx, ay + t * dy), t };
}
/** The piece of a path that is nearest to p: { d, i }, between point i-1 and i. */
export function nearestPiece(path, p) {
    let best = { d: Infinity, i: 1 };
    for (let i = 1; i < path.length; i++) { const { d } = toPiece(p, path[i - 1], path[i]); if (d < best.d) best = { d, i }; }
    return best;
}
/** Long pieces without a pole, unless another cable hangs there already. */
export function openSpans(path, span, cables = []) {
    const beside = (p) => cables.some(c => nearestPiece(c, p).d <= BESIDE);
    return path.map((p, i) => i > 0 && metres(path[i - 1], p) > span
        && ![path[i - 1], [(p[0] + path[i - 1][0]) / 2, (p[1] + path[i - 1][1]) / 2], p].every(beside));
}

/**
 * o: { L, map, bar (element), title, routes: [{ path, lengthM, poles }], current: path|null,
 *      poles: [{ id, at }], cables: paths, span, from, to: { name, at }|null (an end
 *      without a box can be moved), addPole(latlng) -> { id, at } or null, saveLabel,
 *      onSave(path) may throw, onCancel() }
 * Returns { destroy(), path(), dirty() }.
 */
export function createRouteEditor(o) {
    const { L, map, bar } = o;
    const span = o.span ?? 120;
    const poles = [...o.poles ?? []];
    const choices = [...(o.current ? [{ path: o.current, label: 'Now' }] : []), ...(o.routes ?? []).map(r => ({ path: r.path }))]
        .filter((c, i, all) => all.findIndex(x => same(x.path, c.path)) === i);
    choices.filter(c => !c.label).forEach((c, i) => { c.label = `Way ${i + 1}`; });
    let path = choices[0].path.map(p => [...p]);
    let selected = null, undo = [], addingPole = false, busy = false, dead = false;

    const canvas = L.canvas({ padding: 0.3, pane: 'overlayPane' });
    const polesLayer = L.layerGroup().addTo(map), linesLayer = L.layerGroup().addTo(map), handles = L.layerGroup().addTo(map);
    const others = L.layerGroup().addTo(map);

    const free = (i) => (i === 0 ? !o.from?.at : i === path.length - 1 ? !o.to?.at : true);
    const keep = () => { undo.push(path.map(p => [...p])); if (undo.length > 50) undo.shift(); };
    const px = (p) => map.latLngToContainerPoint([p[0], p[1]]);
    function poleAt(latlng, within) {
        const at = map.latLngToContainerPoint(latlng);
        let best = null;
        for (const p of poles) {
            if (Math.abs(p.at[0] - latlng.lat) > 0.02 || Math.abs(p.at[1] - latlng.lng) > 0.02) continue;
            const d = at.distanceTo(px(p.at));
            if (d <= within && (!best || d < best.d)) best = { p, d };
        }
        return best?.p ?? null;
    }
    const pointFor = (latlng) => { const pole = poleAt(latlng, SNAP_PX); return pole ? [...pole.at, pole.id] : [latlng.lat, latlng.lng]; };
    const isNew = (p) => !path.some(q => q[0] === p[0] && q[1] === p[1]);

    function drawPoles() {
        polesLayer.clearLayers();
        if (map.getZoom() < POLES_ZOOM) return;
        const view = map.getBounds().pad(0.2);
        for (const p of poles) if (view.contains(p.at)) L.circleMarker(p.at, { renderer: canvas, radius: 5, weight: 2, color: '#fff', fillColor: '#57534E', fillOpacity: 1, interactive: false }).addTo(polesLayer);
    }
    function drawLines() {
        linesLayer.clearLayers();
        others.clearLayers();
        for (const c of choices) if (!same(c.path, path)) L.polyline(c.path, { className: 'route-line is-other', weight: 4, interactive: false }).addTo(others);
        const open = openSpans(path, span, o.cables);
        L.polyline(path, { className: 'route-line is-halo', weight: 9, interactive: false }).addTo(linesLayer);
        path.forEach((p, i) => { if (i) L.polyline([path[i - 1], p], { className: `route-line${open[i] ? ' is-open' : ''}`, weight: 4.5, interactive: false, ...(open[i] ? { dashArray: '9 8' } : {}) }).addTo(linesLayer); });
    }
    function drawHandles() {
        handles.clearLayers();
        const view = map.getBounds().pad(0.1), near = map.getZoom() >= POLES_ZOOM || path.length < 40;
        const mark = (p, html, size, opts = {}) => L.marker(p, { icon: L.divIcon({ html, className: 'ftth-marker-wrap', iconSize: [size, size], iconAnchor: [size / 2, size / 2] }), keyboard: false, zIndexOffset: 2000, ...opts }).addTo(handles);
        path.forEach((p, i) => {
            const end = i === 0 || i === path.length - 1;
            if (!end && (!near || !view.contains([p[0], p[1]]))) return;
            if (!free(i)) { mark([p[0], p[1]], '<div class="route-end"></div>', 16, { interactive: false }); return; }
            const m = mark([p[0], p[1]], `<div class="route-point${p[2] ? ' is-pole' : ''}${i === selected ? ' is-selected' : ''}" data-point="${i}"></div>`, 26, { draggable: !busy, title: p[2] ? 'On a pole. Drag it to another pole.' : 'Turning point. Drag it.' });
            m.on('click', () => { selected = selected === i || end ? null : i; drawHandles(); drawBar(); });
            m.on('contextmenu', () => { if (!end) removePoint(i); });
            drag(m, i, () => {});
        });
        if (!near) return;
        for (let i = 1; i < path.length; i++) {
            const mid = [(path[i - 1][0] + path[i][0]) / 2, (path[i - 1][1] + path[i][1]) / 2];
            if (!view.contains(mid) || px(path[i - 1]).distanceTo(px(path[i])) < 46) continue;
            const m = mark(mid, `<div class="route-mid" data-mid="${i}"></div>`, 24, { draggable: !busy, title: 'Drag to add a turning point', zIndexOffset: 1900 });
            drag(m, i, () => path.splice(i, 0, [...mid]));
        }
    }
    // The line follows while dragging; the handles are drawn again afterwards.
    function drag(marker, i, before) {
        marker.on('dragstart', () => { keep(); before(); selected = null; });
        marker.on('drag', () => { path[i] = pointFor(marker.getLatLng()); drawLines(); });
        marker.on('dragend', () => {
            path[i] = pointFor(marker.getLatLng());
            // Dropped on the pole next to it: one point is enough.
            path = path.filter((p, n) => n === 0 || n === path.length - 1 || p[0] !== path[n - 1][0] || p[1] !== path[n - 1][1]);
            draw();
        });
    }
    function removePoint(i) { if (i == null || i <= 0 || i >= path.length - 1) return; keep(); path.splice(i, 1); selected = null; draw(); }
    function addPoint(p) {
        if (!isNew(p)) return;
        keep();
        path.splice(nearestPiece(path, p).i, 0, p);
        selected = null;
        draw();
    }

    function drawBar(error = '') {
        const gaps = openSpans(path, span, o.cables).filter(Boolean).length;
        const b = (act, label, iconName, { cls = '', off = false } = {}) => `<button type="button" class="btn btn-sm ${cls}" data-route="${act}" ${off || busy ? 'disabled' : ''}>${iconName ? icon(iconName, { size: 14 }) : ''}${label}</button>`;
        bar.innerHTML = `
            <div class="route-head"><strong>${esc(o.title)}</strong>
                <span data-role="route-length">${esc(formatDistance(pathLength(path)))} · ${path.filter(p => p[2]).length} poles</span></div>
            ${choices.length > 1 ? `<div class="route-choices">${choices.map((c, i) => `<button type="button" class="ftth-filter${same(c.path, path) ? ' is-active' : ''}" data-choice="${i}" ${busy ? 'disabled' : ''}>${c.label} · ${esc(formatDistance(pathLength(c.path)))}</button>`).join('')}</div>` : ''}
            <div class="route-help">${addingPole ? 'Tap the map where the pole stands.' : 'Drag a point to another pole. Drag a small dot between two points, or tap a pole, to add a turning point.'}</div>
            ${gaps && !addingPole ? `<div class="route-gap"><span class="route-dash"></span>${gaps} piece${gaps === 1 ? ' is' : 's are'} longer than ${span} m without a pole. Check ${gaps === 1 ? 'it' : 'them'}.</div>` : ''}
            <div class="form-error" role="alert">${esc(error)}</div>
            <div class="route-actions">
                ${b('undo', 'Undo', 'rotate', { off: !undo.length })}
                ${b('remove', 'Remove point', 'trash', { off: selected === null })}
                ${o.addPole ? b('pole', addingPole ? 'Stop adding' : 'Add missing pole', addingPole ? 'x' : 'plus') : ''}
                <span class="grow"></span>
                ${b('cancel', 'Cancel')}
                ${b('save', esc(o.saveLabel ?? 'Save route'), '', { cls: 'btn-primary' })}
            </div>`;
    }
    function draw() { if (dead) return; drawLines(); drawHandles(); drawBar(); }

    async function onMapClick(e) {
        if (busy || dead) return;
        if (!addingPole) {
            const pole = poleAt(e.latlng, TAP_PX);
            if (pole) addPoint([...pole.at, pole.id]);
            else if (selected !== null) { selected = null; drawHandles(); drawBar(); }
            return;
        }
        addingPole = false; busy = true; drawBar();
        let error = '';
        try {
            const pole = await o.addPole(e.latlng);
            busy = false;
            if (dead) return;
            if (pole) {
                poles.push(pole);
                drawPoles();
                if (nearestPiece(path, pole.at).d <= 40) addPoint([...pole.at, pole.id]);
            }
        } catch (err) { error = err.message; }
        busy = false;
        if (!dead) { drawHandles(); drawBar(error); }
    }
    async function save() {
        busy = true; drawBar();
        try { await o.onSave(path); } catch (err) { busy = false; if (!dead) { drawHandles(); drawBar(err.message); } }
    }
    function onBar(e) {
        const choice = e.target.closest('[data-choice]');
        if (choice) { keep(); path = choices[choice.dataset.choice].path.map(p => [...p]); selected = null; draw(); return; }
        const act = e.target.closest('[data-route]')?.dataset.route;
        if (act === 'undo' && undo.length) { path = undo.pop(); selected = null; draw(); }
        else if (act === 'remove') removePoint(selected);
        else if (act === 'pole') { addingPole = !addingPole; drawBar(); }
        else if (act === 'cancel') o.onCancel();
        else if (act === 'save') save();
    }
    function onKey(e) {
        if ((e.key === 'Delete' || e.key === 'Backspace') && selected !== null && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) { e.preventDefault(); removePoint(selected); }
    }
    const onView = () => { drawPoles(); drawHandles(); };

    bar.addEventListener('click', onBar);
    document.addEventListener('keydown', onKey);
    map.on('click', onMapClick);
    map.on('moveend', onView);
    drawPoles();
    draw();

    return {
        path: () => path,
        dirty: () => undo.length > 0,
        destroy() {
            dead = true;
            bar.removeEventListener('click', onBar);
            document.removeEventListener('keydown', onKey);
            map.off('click', onMapClick);
            map.off('moveend', onView);
            for (const l of [polesLayer, others, linesLayer, handles, canvas]) l.remove();
            bar.innerHTML = '';
        }
    };
}

/**
 * The same in a dialog. data: the answer of /api/customers/:id/drop.
 * save(path) may throw. Resolves true when it was saved.
 */
export function openRouteDialog({ title, data, save, addPole }) {
    return new Promise((resolve) => {
        let editor = null, map = null, alive = true;
        const dlg = openDialog({
            title: esc(title), width: 900, description: 'Choose the way the cable really goes, or correct it.',
            body: '<div class="route-dialog"><div class="lp-map" data-role="map"></div><button type="button" class="btn btn-sm route-base" data-role="base" hidden></button></div><div class="route-bar is-inline" data-role="bar"><div class="loading-block"><span class="spinner"></span>Loading the map…</div></div>',
            onClose: (r) => { alive = false; editor?.destroy(); map?.remove(); resolve(r === true); }
        });
        const $ = (role) => dlg.body.querySelector(`[data-role="${role}"]`);
        (async () => {
            try {
                const [{ loadLeaflet }, config] = await Promise.all([import('./leaflet.js'), api('/api/ftth/map-config')]);
                const L = await loadLeaflet();
                if (!alive) return;
                map = L.map($('map'), { zoomControl: true, maxZoom: 22 });
                let base = null, layer = null;
                const setBase = (id) => {
                    base = config.basemaps.find(b => b.id === id) ?? config.basemaps[0];
                    layer?.remove();
                    layer = baseLayer(L, base).addTo(map);
                    map.setMaxZoom(base.maxZoom);
                    const next = config.basemaps[(config.basemaps.indexOf(base) + 1) % config.basemaps.length];
                    $('base').innerHTML = `${icon('globe', { size: 14 })}${esc(next.label)}`;
                    $('base').hidden = config.basemaps.length < 2;
                    $('base').onclick = () => setBase(next.id);
                };
                const first = data.current ?? data.routes[0].path;
                map.fitBounds(L.latLngBounds(first.map(p => [p[0], p[1]])), { padding: [40, 40], maxZoom: 18 });
                setBase(localStorage.getItem(BASEMAP_KEY));
                for (const [end, tone] of [[data.from, 'is-from'], [data.to, 'is-to']]) {
                    L.marker(end.at, { interactive: false, keyboard: false, icon: L.divIcon({ html: '', className: 'ftth-marker-wrap', iconSize: [1, 1] }) })
                        .bindTooltip(esc(end.name), { permanent: true, direction: 'top', offset: [0, -10], className: `route-name ${tone}` }).addTo(map);
                }
                editor = createRouteEditor({
                    L, map, bar: $('bar'), title, ...data, addPole,
                    onCancel: async () => { if (!editor.dirty() || await confirmDialog({ title: 'Leave without saving?', message: 'Your changes of the route are lost.', confirmLabel: 'Leave', cancelLabel: 'Back', tone: 'warning' })) dlg.close(); },
                    onSave: async (path) => { await save(path); dlg.close(true); }
                });
                new ResizeObserver(() => map?.getContainer().isConnected && map.invalidateSize()).observe($('map'));
            } catch (err) { if (alive) $('bar').innerHTML = `<div class="form-error" role="alert">${esc(err.message || 'The map could not be loaded.')}</div>`; }
        })();
    });
}

/** A pole that is missing on the map. Only for who may edit the network. */
export async function createPole(latlng) {
    const { point } = await api('/api/ftth/points', { method: 'POST', body: { kind: 'pole', name: 'Pole', latitude: Number(latlng.lat.toFixed(7)), longitude: Number(latlng.lng.toFixed(7)) } });
    return { id: point.id, at: [Number(point.latitude), Number(point.longitude)] };
}

/** The drop core of a client: asks for the possible ways and saves the chosen one. */
export async function openDropRoute(client, { canAddPole = false } = {}) {
    let data;
    try { data = await api(`/api/customers/${client.id}/drop`); } catch (err) { toast({ title: 'No route yet', message: err.message, tone: 'warning' }); return false; }
    const saved = await openRouteDialog({
        title: `Drop core of ${client.name}`, data, addPole: canAddPole ? createPole : undefined,
        save: (path) => api(`/api/customers/${client.id}/drop`, { method: 'PUT', body: { path } })
    });
    if (saved) toast({ title: 'Drop core saved', message: client.name, tone: 'success' });
    return saved;
}
