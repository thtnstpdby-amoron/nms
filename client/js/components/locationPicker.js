// A small map in a form: tap or drag the pin to choose a place. Map or
// satellite picture, search by name, own position, or typed coordinates.

import { api } from '../utils/api.js';
import { icon } from '../utils/ui.js';
import { baseLayer, followMe } from './ftth/tiles.js';

const START = { lat: -6.2088, lng: 106.8456, zoom: 12 };
const BASEMAP_KEY = 'ftth.basemap.v1';
let lastView = null;            // where the last picker was, for the next new place

export function createLocationPicker({ latitude = null, longitude = null, near = null, onChange = () => {}, height = 280 } = {}) {
    let place = latitude != null && longitude != null ? { lat: Number(latitude), lng: Number(longitude) } : null;
    let L = null, map = null, pin = null, layer = null, config = null, base = null, me = null, alive = true;

    const root = document.createElement('div');
    root.className = 'location-picker';
    root.innerHTML = `
        <div class="lp-row"><input type="text" class="input-field lp-search" placeholder="Search a place…" aria-label="Search a place"><button type="button" class="btn lp-search-btn">Find</button></div>
        <div class="lp-map" style="height:${height}px"></div>
        <div class="lp-row">
            <button type="button" class="btn btn-sm lp-base">${icon('globe', { size: 14 })}<span>Satellite</span></button>
            <button type="button" class="btn btn-sm lp-me">${icon('pin', { size: 14 })}My position</button>
            <button type="button" class="btn btn-sm btn-ghost lp-clear">Clear</button>
        </div>
        <div class="lp-row"><input type="text" inputmode="decimal" class="input-field lp-lat" placeholder="Latitude" aria-label="Latitude"><input type="text" inputmode="decimal" class="input-field lp-lng" placeholder="Longitude" aria-label="Longitude"></div>
        <div class="field-hint lp-hint">Tap the map to put the pin, or drag it.</div>`;
    const $ = (cls) => root.querySelector(`.${cls}`);
    const hint = (text) => { $('lp-hint').textContent = text; };

    function draw() {
        $('lp-lat').value = place ? place.lat.toFixed(6) : '';
        $('lp-lng').value = place ? place.lng.toFixed(6) : '';
        if (!map) return;
        if (!place) { pin?.remove(); pin = null; return; }
        if (!pin) {
            pin = L.marker(place, { draggable: true, keyboard: false, icon: L.divIcon({ html: '<div class="lp-pin"></div>', className: 'ftth-marker-wrap', iconSize: [26, 34], iconAnchor: [13, 34] }) }).addTo(map);
            pin.on('dragend', () => set(pin.getLatLng()));
        }
        pin.setLatLng(place);
    }
    function set(at, { center = false } = {}) {
        place = at ? { lat: at.lat, lng: L && Math.abs(at.lng) > 180 ? L.Util.wrapNum(at.lng, [-180, 180], true) : at.lng } : null;
        draw();
        if (place && center) map?.setView(place, Math.max(map.getZoom(), 17));
        onChange(place?.lat ?? null, place?.lng ?? null);
    }
    function setBase(id) {
        base = config.basemaps.find(b => b.id === id) ?? config.basemaps[0];
        layer?.remove();
        layer = baseLayer(L, base).addTo(map);
        map.setMaxZoom(base.maxZoom);
        const next = config.basemaps[(config.basemaps.indexOf(base) + 1) % config.basemaps.length];
        $('lp-base').querySelector('span').textContent = next.label;
        $('lp-base').hidden = config.basemaps.length < 2;
    }

    (async () => {
        try {
            const [{ loadLeaflet }, cfg] = await Promise.all([import('./ftth/leaflet.js'), api('/api/ftth/map-config')]);
            L = await loadLeaflet();
            config = cfg;
            if (!alive) return;
            const from = place ?? near ?? lastView ?? START;
            map = L.map($('lp-map'), { zoomControl: true, maxZoom: 22 }).setView([from.lat, from.lng], place || near ? 17 : from.zoom ?? 15);
            setBase(localStorage.getItem(BASEMAP_KEY));
            map.on('click', (e) => set(e.latlng));
            map.on('moveend', () => { const c = map.getCenter(); lastView = { lat: c.lat, lng: c.lng, zoom: map.getZoom() }; });
            new ResizeObserver(() => map?.invalidateSize()).observe($('lp-map'));
            draw();
        } catch { hint('The map could not be loaded. You can still type the coordinates.'); }
    })();

    $('lp-base').onclick = () => { if (map) setBase(config.basemaps[(config.basemaps.indexOf(base) + 1) % config.basemaps.length].id); };
    $('lp-clear').onclick = () => set(null);
    $('lp-me').onclick = () => {
        if (!map) return;
        if (me?.center()) return;
        me?.stop();
        hint('Looking for your position…');
        me = followMe(L, map, { onError: hint, onFirst: () => { hint('The blue dot is you. Tap the map to put the pin.'); me.center(); } });
    };
    const typed = () => {
        const read = (v) => v.trim() === '' ? NaN : Number(v.replace(',', '.'));
        const lat = read($('lp-lat').value), lng = read($('lp-lng').value);
        if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) set({ lat, lng }, { center: true });
        else if (!$('lp-lat').value.trim() && !$('lp-lng').value.trim()) set(null);
    };
    $('lp-lat').onchange = typed;
    $('lp-lng').onchange = typed;

    async function find() {
        const q = $('lp-search').value.trim();
        if (!q || !map) return;
        try {
            const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
            const [hit] = await res.json();
            if (!hit) return hint('This place was not found.');
            map.setView([Number(hit.lat), Number(hit.lon)], 16);
            hint('Tap the map to put the pin, or drag it.');
        } catch { hint('The search is not available now.'); }
    }
    $('lp-search-btn').onclick = find;
    $('lp-search').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); find(); } };

    draw();
    return {
        element: root,
        getValue: () => ({ latitude: place?.lat ?? null, longitude: place?.lng ?? null }),
        destroy() { alive = false; me?.stop(); map?.remove(); map = null; }
    };
}
