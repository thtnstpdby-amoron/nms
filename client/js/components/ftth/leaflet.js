// Leaflet bundled by Vite (D4: no CDN at runtime). Only loaded with the FTTH
// Map page chunk, so the rest of the app does not pay for it.
import Leaflet from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';

// leaflet.markercluster's UMD build extends the global `L`, so it must exist
// before that module runs. loadLeaflet() imports it afterwards on purpose.
window.L = Leaflet;

let ready = null;
export function loadLeaflet() {
    if (!ready) ready = import('leaflet.markercluster').then(() => window.L);
    return ready;
}
