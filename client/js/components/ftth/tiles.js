// The background of every map, and the position of the user on it.
//
// Satellite pictures do not exist everywhere at every zoom level. Where the
// server has none, the picture of a lower level is enlarged, so the map never
// turns empty when zooming in.

const TILE = 256;
const MAX_UP = 8;

/** L: Leaflet. base: one basemap of /api/ftth/map-config. */
export function baseLayer(L, base) {
    const Layer = L.GridLayer.extend({
        createTile(coords, done) {
            const tile = document.createElement('div');
            tile.style.overflow = 'hidden';
            const img = document.createElement('img');
            img.alt = '';
            img.style.cssText = 'position:absolute;max-width:none;max-height:none;';
            tile.appendChild(img);
            let up = 0;
            const load = () => {
                const n = 2 ** up;
                img.style.width = img.style.height = `${TILE * n}px`;
                img.style.left = `${-(coords.x % n) * TILE}px`;
                img.style.top = `${-(coords.y % n) * TILE}px`;
                img.src = L.Util.template(base.url, { s: 'abc'[(coords.x + coords.y) % 3], r: '', x: Math.floor(coords.x / n), y: Math.floor(coords.y / n), z: coords.z - up });
            };
            img.onload = () => done(null, tile);
            img.onerror = () => {
                if (up < MAX_UP && coords.z - up > 0) { up++; load(); } else done(new Error('No picture'), tile);
            };
            load();
            return tile;
        }
    });
    return new Layer({ attribution: base.attribution, maxZoom: base.maxZoom, maxNativeZoom: base.maxNativeZoom ?? base.maxZoom, className: 'ftth-tiles' });
}

/**
 * Follows the device and draws the blue dot. The position stays in the browser.
 * onError(message) is called once when it is not available.
 */
export function followMe(L, map, { onError = () => {}, onFirst = () => {} } = {}) {
    if (!navigator.geolocation) { onError('Location is not available in this browser.'); return { stop() {}, center: () => false }; }
    let dot = null, ring = null, last = null;
    const id = navigator.geolocation.watchPosition((p) => {
        const at = [p.coords.latitude, p.coords.longitude];
        if (!dot) {
            ring = L.circle(at, { radius: p.coords.accuracy, className: 'ftth-me-ring', interactive: false }).addTo(map);
            dot = L.marker(at, { icon: L.divIcon({ html: '<div class="ftth-me"></div>', className: 'ftth-marker-wrap', iconSize: [18, 18], iconAnchor: [9, 9] }), zIndexOffset: 3000, title: 'You are here', interactive: false }).addTo(map);
        }
        dot.setLatLng(at);
        ring.setLatLng(at).setRadius(p.coords.accuracy);
        const first = !last;
        last = at;
        if (first) onFirst(at);
    }, (err) => {
        if (last) return;           // a short loss keeps the last position
        onError(err.code === 1 ? 'Allow this page to use your location, then reload it.' : 'Could not get your location.');
    }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
    return {
        stop() { navigator.geolocation.clearWatch(id); dot?.remove(); ring?.remove(); },
        center() { if (last) map.flyTo(last, Math.max(map.getZoom(), 17), { duration: 0.6 }); return !!last; }
    };
}
