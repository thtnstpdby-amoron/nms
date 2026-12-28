// Great-circle distance (Haversine) and coordinate checks for the FTTH
// module. Same earth radius and formula as client/js/components/ftth/
// ftthModel.js distanceMeters(); test/ftth-db/geo.test.js checks both agree.
'use strict';

const EARTH_RADIUS_M = 6371008.8;   // mean earth radius (IUGG)

function haversineMeters(a, b) {
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.lat - a.lat);
    const dLng = rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Same rule as the map (coordState in routes/ftth.js) and the database
// CHECK constraints: a finite pair, in range, and not the (0,0) placeholder.
function validPair(lat, lng) {
    return Number.isFinite(lat) && Number.isFinite(lng)
        && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
        && !(lat === 0 && lng === 0);
}

// A box that certainly contains every point within `meters` of the centre
// (used only to narrow the SQL query; the exact filter is Haversine).
function boundingBox({ lat, lng }, meters) {
    const dLat = (meters / EARTH_RADIUS_M) * (180 / Math.PI);
    const cos = Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
    const dLng = dLat / cos;
    return { minLat: lat - dLat, maxLat: lat + dLat, minLng: lng - dLng, maxLng: lng + dLng };
}

module.exports = { EARTH_RADIUS_M, haversineMeters, validPair, boundingBox };
