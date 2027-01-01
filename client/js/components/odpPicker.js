// Choose the ODP of a client on the map. It opens at the place of the client,
// else at the user's own position, else where the ODPs are.

import { api } from '../utils/api.js';
import { icon, esc, openDialog, toast } from '../utils/ui.js';
import { baseLayer, followMe } from './ftth/tiles.js';
import { distanceMeters } from './ftth/ftthModel.js';
import { formatDistance } from './ftth/ftthAssetModel.js';
import { odpLabel } from './clients.js';

const BASEMAP_KEY = 'ftth.basemap.v1';
const NEAR = 6;
const free = (o) => (o.splitterPorts == null ? null : Math.max(0, o.splitterPorts - o.usedPorts));
const placed = (o) => o.latitude != null && o.longitude != null;

/** The free port numbers of an ODP. `keep`: the port this client has there now. */
export function freePorts(odp, keep = null) {
    const taken = new Set((odp?.takenPorts ?? []).filter(p => p !== keep));
    return odp ? Array.from({ length: odp.splitterPorts ?? 64 }, (_, i) => i + 1).filter(p => !taken.has(p)) : [];
}

/**
 * client: { name, latitude, longitude, odpId, odpPort }. odps: those of
 * /api/customers/options. onSave({ odpId, odpPort }) may throw: the message is
 * shown and the dialog stays. Resolves with the choice, or null.
 */
export function openOdpPicker({ client, odps, onSave = null, saveLabel = 'Use this ODP' }) {
    return new Promise((resolve) => {
        const home = placed(client) ? { lat: Number(client.latitude), lng: Number(client.longitude) } : null;
        const onMap = odps.filter(placed);
        let chosen = odps.find(o => o.id === client.odpId) ?? null;
        let from = home, L = null, map = null, layer = null, config = null, base = null, me = null, alive = true;
        const markers = new Map();
        const own = (o) => o.id === client.odpId;
        const full = (o) => free(o) === 0 && !own(o);

        const dlg = openDialog({
            title: `ODP of ${esc(client.name || 'the new client')}`, width: 860,
            description: 'Tap an ODP on the map or in the list.',
            body: `<div class="odp-picker">
                <div class="odp-picker-map"><div class="lp-map" data-role="map"></div>
                    <div class="lp-row"><button type="button" class="btn btn-sm" data-act="base">${icon('globe', { size: 14 })}<span>Satellite</span></button>
                    <button type="button" class="btn btn-sm" data-act="me">${icon('pin', { size: 14 })}My position</button>
                    ${home ? `<button type="button" class="btn btn-sm" data-act="home">${icon('user', { size: 14 })}Client</button>` : ''}</div>
                    <div class="field-hint" data-role="hint">${home ? '' : 'This client has no place on the map yet.'}</div></div>
                <div class="odp-picker-side"><input type="search" class="input-field w-fill" data-role="search" placeholder="Search ODP or area…" aria-label="Search ODP">
                    <div class="pick-list" data-role="list"></div></div>
            </div>
            <div class="odp-picker-choice" data-role="choice"></div><div class="form-error" role="alert"></div>`,
            footer: `<button type="button" class="btn" data-role="cancel">Cancel</button><button type="button" class="btn btn-primary" data-role="ok">${esc(saveLabel)}</button>`,
            onClose: (r) => { alive = false; me?.stop(); map?.remove(); map = null; resolve(r || null); }
        });
        const $ = (role) => dlg.el.querySelector(`[data-role="${role}"]`);
        const hint = (t) => { $('hint').textContent = t; };
        const error = (t) => { dlg.body.querySelector('.form-error').textContent = t; };
        const away = (o) => (from && placed(o) ? distanceMeters(from, { lat: o.latitude, lng: o.longitude }) : null);
        const freeText = (o) => (free(o) == null ? `${o.usedPorts} used` : full(o) ? 'Full' : `${free(o)} of ${o.splitterPorts} free`);

        function list() {
            const q = $('search').value.trim().toLowerCase();
            const hits = odps.filter(o => !q || `${o.name} ${o.area}`.toLowerCase().includes(q)).map(o => ({ o, m: away(o) }))
                .sort((a, b) => (a.m ?? Infinity) - (b.m ?? Infinity) || a.o.name.localeCompare(b.o.name, undefined, { numeric: true }));
            $('list').innerHTML = hits.slice(0, q ? 50 : from ? NEAR : 50).map(({ o, m }) => `
                <button type="button" class="pick-item${o === chosen ? ' is-chosen' : ''}" data-odp="${o.id}" ${full(o) ? 'disabled' : ''}>
                    <span class="grow"><strong>${esc(o.name)}</strong><span class="text-xs text-muted"> ${esc([o.area, m == null ? (placed(o) ? null : 'not on the map') : formatDistance(m)].filter(Boolean).join(' · '))}</span></span>
                    <span class="text-xs ${full(o) ? 'text-danger' : 'text-muted'}">${freeText(o)}</span></button>`).join('')
                || `<div class="text-sm text-muted p-2">${odps.length ? 'No ODP matches.' : 'There is no ODP yet. Add one on the map.'}</div>`;
        }
        function choice() {
            $('ok').disabled = !chosen;
            $('choice').innerHTML = !chosen ? '<span class="text-muted">No ODP chosen.</span>'
                : `<span class="grow"><strong>${esc(odpLabel(chosen.name))}</strong> <span class="text-xs text-muted">${esc([chosen.area, freeText(chosen), away(chosen) == null ? null : `${formatDistance(away(chosen))} straight line`].filter(Boolean).join(' · '))}</span></span>
                   <label>Port <select class="input-field input-sm" data-role="port"><option value="">Not chosen</option>${freePorts(chosen, own(chosen) ? client.odpPort : null).map(p => `<option value="${p}" ${own(chosen) && p === client.odpPort ? 'selected' : ''}>${p}</option>`).join('')}</select></label>`;
        }
        const pin = (o) => L.divIcon({ className: 'ftth-marker-wrap', iconSize: [30, 30], iconAnchor: [15, 15],
            html: `<div class="odp-pin${full(o) ? ' is-full' : ''}${o === chosen ? ' is-chosen' : ''}"><span>${free(o) ?? '?'}</span></div>` });
        function choose(o, { move = false } = {}) {
            if (full(o)) return hint(`${odpLabel(o.name)} is full.`);
            const old = chosen;
            chosen = o;
            error('');
            for (const x of [old, o]) if (x && markers.has(x.id)) markers.get(x.id).setIcon(pin(x));
            list(); choice();
            if (move && map && placed(o)) map.setView([o.latitude, o.longitude], Math.max(map.getZoom(), 17));
        }
        function setBase(id) {
            base = config.basemaps.find(b => b.id === id) ?? config.basemaps[0];
            layer?.remove();
            layer = baseLayer(L, base).addTo(map);
            map.setMaxZoom(base.maxZoom);
            const next = config.basemaps[(config.basemaps.indexOf(base) + 1) % config.basemaps.length];
            const b = dlg.body.querySelector('[data-act="base"]');
            b.querySelector('span').textContent = next.label;
            b.hidden = config.basemaps.length < 2;
        }
        function showMe(center) {
            me?.stop();
            if (center) hint('Looking for your position…');
            me = followMe(L, map, { onError: (t) => { if (center || !home) hint(t); }, onFirst: (at) => {
                if (center) me.center();
                hint(home ? '' : 'The blue dot is you. The nearest ODPs are in the list.');
                if (!home) { from = { lat: at[0], lng: at[1] }; list(); choice(); }
            } });
        }

        list(); choice();
        (async () => {
            try {
                const [{ loadLeaflet }, cfg] = await Promise.all([import('./ftth/leaflet.js'), api('/api/ftth/map-config')]);
                L = await loadLeaflet();
                config = cfg;
                if (!alive) return;
                map = L.map($('map'), { zoomControl: true, maxZoom: 22 }).setView(home ? [home.lat, home.lng] : [-2.5, 118], home ? 17 : 5);
                setBase(localStorage.getItem(BASEMAP_KEY));
                for (const o of onMap) markers.set(o.id, L.marker([o.latitude, o.longitude], { icon: pin(o), title: o.name }).bindTooltip(`<strong>${esc(o.name)}</strong><br>${esc(freeText(o))}`, { direction: 'top', offset: [0, -14] }).on('click', () => choose(o)).addTo(map));
                if (home) L.marker([home.lat, home.lng], { interactive: false, keyboard: false, icon: L.divIcon({ html: '<div class="lp-pin"></div>', className: 'ftth-marker-wrap', iconSize: [26, 34], iconAnchor: [13, 34] }) }).addTo(map);
                else {
                    if (chosen && placed(chosen)) map.setView([chosen.latitude, chosen.longitude], 17);
                    else if (onMap.length) map.fitBounds(L.latLngBounds(onMap.map(o => [o.latitude, o.longitude])), { padding: [30, 30], maxZoom: 17 });
                    showMe(true);
                }
                new ResizeObserver(() => map?.invalidateSize()).observe($('map'));
            } catch { if (alive) hint('The map could not be loaded. Choose the ODP in the list.'); }
        })();

        $('search').oninput = list;
        dlg.body.addEventListener('click', (e) => {
            const row = e.target.closest('[data-odp]');
            if (row) return choose(odps.find(o => String(o.id) === row.dataset.odp), { move: true });
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (!act || !map) return;
            if (act === 'base') setBase(config.basemaps[(config.basemaps.indexOf(base) + 1) % config.basemaps.length].id);
            if (act === 'me' && !me?.center()) showMe(true);
            if (act === 'home') map.setView([home.lat, home.lng], Math.max(map.getZoom(), 17));
        });
        $('cancel').onclick = () => dlg.close(null);
        $('ok').onclick = async () => {
            const result = { odpId: chosen.id, odpPort: Number($('port').value) || null };
            $('ok').disabled = true;
            try { await onSave?.(result); dlg.close(result); } catch (err) { error(err.message); $('ok').disabled = false; }
        };
    });
}

export const saveOdp = (ids, odpId, odpPort = null) => api('/api/customers/odp', { method: 'POST', body: { ids, odpId, odpPort } });

/** The drop core can be drawn: both the client and its ODP have a place. */
export const canRoute = (c) => !!c.can?.route && c.odpId && c.latitude != null && c.way?.odpLatitude != null;

/** Asks for the ODP and port of one client and saves it. Resolves true when saved. */
export async function assignClientOdp(client) {
    let odps;
    try { ({ odps } = await api(`/api/customers/${client.id}/odps`)); } catch (err) { toast({ title: 'Could not load the ODPs', message: err.message, tone: 'danger' }); return false; }
    const done = await openOdpPicker({ client, odps, saveLabel: 'Save', onSave: (r) => api(`/api/customers/${client.id}/odp`, { method: 'PUT', body: r }) });
    if (done) toast({ title: 'ODP saved', message: `${client.name}: ${odpLabel(odps.find(o => o.id === done.odpId).name)}`, tone: 'success' });
    return !!done;
}
