// Reads a map file of Google Earth: .kmz (a zip with a .kml inside) or .kml.
// Only what an import needs: the places and lines with their name, description,
// extra data and folders. No network links are followed, nothing is written.
'use strict';

const zlib = require('zlib');

const MAX_KML_BYTES = 60 * 1024 * 1024;
const MAX_PLACES = 20000;
const MAX_LINE_POINTS = 20000;

class MapFileError extends Error {}

/** The .kml inside a .kmz. The list of files stands at the end of a zip. */
function unzipKml(buf) {
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new MapFileError('This .kmz file is damaged or not complete.');
    const count = buf.readUInt16LE(end + 10);
    let at = buf.readUInt32LE(end + 16);
    let best = null;
    for (let i = 0; i < count; i++) {
        if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new MapFileError('This .kmz file is damaged or not complete.');
        const nameLen = buf.readUInt16LE(at + 28);
        const entry = {
            method: buf.readUInt16LE(at + 10), encrypted: (buf.readUInt16LE(at + 8) & 1) === 1,
            size: buf.readUInt32LE(at + 20), start: buf.readUInt32LE(at + 42), name: buf.toString('utf8', at + 46, at + 46 + nameLen)
        };
        // doc.kml is the main file; otherwise the first .kml counts.
        if (/\.kml$/i.test(entry.name) && (!best || (/^doc\.kml$/i.test(entry.name) && !/^doc\.kml$/i.test(best.name)))) best = entry;
        at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    }
    if (!best) throw new MapFileError('There is no .kml file inside this .kmz.');
    if (best.encrypted || ![0, 8].includes(best.method)) throw new MapFileError('This .kmz file is protected or packed in a way that cannot be read. Save it again from Google Earth.');
    if (best.start + 30 > buf.length || buf.readUInt32LE(best.start) !== 0x04034b50) throw new MapFileError('This .kmz file is damaged or not complete.');
    const from = best.start + 30 + buf.readUInt16LE(best.start + 26) + buf.readUInt16LE(best.start + 28);
    const packed = buf.subarray(from, from + best.size);
    if (best.method === 0) return packed;
    try {
        return zlib.inflateRawSync(packed, { maxOutputLength: MAX_KML_BYTES });
    } catch (err) {
        throw new MapFileError(err.code === 'ERR_BUFFER_TOO_LARGE' ? 'The map inside this file is too large.' : 'This .kmz file is damaged or not complete.');
    }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(#x?[0-9a-f]{1,8}|[a-z]{2,8});/gi, (all, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
});

/** Description as plain lines: Google Earth and My Maps write HTML in it. */
function plainText(s) {
    return decode(String(s).replace(/<br\s*\/?>|<\/(?:p|div|tr|li|h[1-6])>/gi, '\n').replace(/<[^<>]*>/g, ' '))
        .replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Calls open(name, attributes), close(name) and text(value) for the whole file.
function walkXml(xml, { open, close, text }) {
    let at = 0;
    while (at < xml.length) {
        const lt = xml.indexOf('<', at);
        if (lt < 0) break;
        if (lt > at) text(decode(xml.slice(at, lt)));
        const skip = xml.startsWith('<!--', lt) ? '-->' : xml.startsWith('<![CDATA[', lt) ? ']]>' : xml.startsWith('<?', lt) ? '?>' : '>';
        const gt = xml.indexOf(skip, lt + 1);
        if (gt < 0) throw new MapFileError('The map in this file is not complete.');
        if (skip === ']]>') text(xml.slice(lt + 9, gt));
        else if (skip === '>' && xml[lt + 1] === '/') close(xml.slice(lt + 2, gt).trim());
        else if (skip === '>' && xml[lt + 1] !== '!') {
            const self = xml[gt - 1] === '/';
            const body = xml.slice(lt + 1, self ? gt - 1 : gt);
            const m = /^[^\s/]+/.exec(body);
            if (m) { open(m[0], body.slice(m[0].length)); if (self) close(m[0]); }
        }
        at = gt + skip.length;
    }
}

const localName = (n) => n.slice(n.indexOf(':') + 1);

// "longitude,latitude[,height]" separated by spaces -> [[lat, lng], ...]
function coordinates(s) {
    const out = [];
    for (const part of s.trim().split(/\s+/)) {
        const [lng, lat] = part.split(',').map(Number);
        if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) out.push([lat, lng]);
    }
    return out;
}

/** -> { name, places: [{ name, description, data: {}, folders: [], points: [[lat,lng]], lines: [[[lat,lng]…]] }], skipped } */
function readKml(xml) {
    const places = [];
    const folders = [];
    const stack = [];
    let place = null;
    let buffer = null;          // text of the element being read
    let dataName = null;
    let skipped = 0;
    let title = null;
    const WANTED = new Set(['name', 'description', 'coordinates', 'value', 'SimpleData']);
    walkXml(xml, {
        open(raw, attrs) {
            const n = localName(raw);
            stack.push(n);
            if (n === 'Folder' || n === 'Document') folders.push('');
            else if (n === 'Placemark') {
                place = { name: '', description: '', data: {}, folders: folders.filter(Boolean), points: [], lines: [] };
            } else if (n === 'Data' || n === 'SimpleData') dataName = decode(/\bname\s*=\s*["']([^"']*)["']/.exec(attrs)?.[1] ?? '');
            if (WANTED.has(n)) buffer = '';
        },
        text(t) { if (buffer !== null) buffer += t; },
        close(raw) {
            const n = localName(raw);
            const at = stack.lastIndexOf(n);
            if (at < 0) return;
            stack.length = at;
            const parent = stack[at - 1];
            const value = buffer;
            if (WANTED.has(n)) buffer = null;
            if (n === 'name' && value !== null) {
                const s = value.replace(/\s+/g, ' ').trim();
                if (parent === 'Placemark' && place) place.name = s;
                else if ((parent === 'Folder' || parent === 'Document') && folders.length) {
                    // The outermost name is the file itself, not a folder.
                    if (folders.length === 1) title ??= s;
                    if (folders.length > 1 || parent === 'Folder') folders[folders.length - 1] = s;
                }
            } else if (n === 'description' && parent === 'Placemark' && place && value !== null) place.description = plainText(value);
            else if ((n === 'value' || n === 'SimpleData') && place && dataName && value !== null) place.data[dataName] = plainText(value);
            else if (n === 'coordinates' && place && value !== null) {
                const pts = coordinates(value);
                if (parent === 'Point' && pts.length) place.points.push(pts[0]);
                else if (parent === 'LineString' && pts.length > 1) {
                    if (pts.length > MAX_LINE_POINTS) throw new MapFileError(`The line “${place.name.slice(0, 60)}” has too many points.`);
                    place.lines.push(pts);
                }
            } else if (n === 'Folder' || n === 'Document') folders.pop();
            else if (n === 'Placemark' && place) {
                if (place.points.length || place.lines.length) places.push(place); else skipped++;
                if (places.length > MAX_PLACES) throw new MapFileError(`The file has more than ${MAX_PLACES} places. Split it into smaller files.`);
                place = null;
            }
        }
    });
    return { title, places, skipped };
}

function readMapFile(buf) {
    if (!buf?.length) throw new MapFileError('The file is empty.');
    const zipped = buf.length > 4 && buf.readUInt32LE(0) === 0x04034b50;
    const kml = zipped ? unzipKml(buf) : buf;
    if (kml.length > MAX_KML_BYTES) throw new MapFileError('The map inside this file is too large.');
    const xml = kml.toString('utf8').replace(/^\uFEFF/, '');
    if (!/<(?:\w+:)?kml[\s>]/i.test(xml.slice(0, 5000))) throw new MapFileError('This is not a map file. Choose a .kmz or .kml file from Google Earth.');
    return readKml(xml);
}

module.exports = { readMapFile, readKml, plainText, MapFileError };
