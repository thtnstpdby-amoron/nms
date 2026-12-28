const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger.js');
const { encrypt, decrypt, isEncrypted } = require('../utils/crypto.js');
const { DEFAULT_SNMP_PORT, DEFAULT_SNMP_VERSION } = require('./oltConstants.js');
const areaService = require('../services/areaService.js');
const DB_FILE = path.join(__dirname, '../data/oltlist.json');
const ENCRYPTED_FIELDS = ['ip', 'port', 'community', 'snmpVersion', 'sshUsername', 'sshPassword', 'enablePassword', 'sshPort'];

function ensureStoreExists() {
    if (!fs.existsSync(DB_FILE)) {
        fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });     // a new installation has no data folder
        fs.writeFileSync(DB_FILE, JSON.stringify([]));
    }
}
ensureStoreExists();

function withDecryptedFields(olt) {
    if (!olt) return olt;

    try {
        const result = { ...olt };
        for (const field of ENCRYPTED_FIELDS) {
            if (result[field] === undefined) continue;
            result[field] = decrypt(result[field]);
        }
        if (result.port !== undefined && result.port !== null) {
            result.port = Number(result.port);
        }
        if (result.sshPort !== undefined && result.sshPort !== null && result.sshPort !== '') {
            result.sshPort = Number(result.sshPort);
        }
        return result;
    } catch (err) {
        logger.error('OLT-STORE', `Failed to decrypt OLT "${olt.name}" (${olt.id}): ${err.message}`);
        return { ...olt, ip: null, port: null, community: null, snmpVersion: null, _decryptionFailed: true };
    }
}

function withEncryptedFields(olt) {
    if (!olt) return olt;

    const result = { ...olt };
    for (const field of ENCRYPTED_FIELDS) {
        if (result[field] === undefined) continue;
        if (isEncrypted(result[field])) continue;
        result[field] = encrypt(result[field]);
    }
    return result;
}

// The decrypted list is needed on every broadcast tick and every command, so
// it is kept in memory. Writes here drop it; the file's identity (mtime, size,
// inode) is checked on each read so a change made outside this module, such as
// a backup restore, is picked up too.
let cache = null;   // { key, olts }

function fileKey() {
    const s = fs.statSync(DB_FILE);
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
}

function writeList(olts) {
    cache = null;
    fs.writeFileSync(DB_FILE, JSON.stringify(olts, null, 2));
}

function readList() {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    return raw && raw.trim() ? JSON.parse(raw) : [];
}

function getOlts() {
    try {
        const key = fileKey();
        if (cache?.key !== key) cache = { key, olts: readList().map(withDecryptedFields) };
        return cache.olts.map(o => ({ ...o }));   // callers may change their copy
    } catch (err) {
        logger.error('OLT-STORE', 'Error reading oltlist.json, resetting to empty list.', err.message);
        return [];
    }
}

function saveOlts(olts) {
    writeList(olts.map(withEncryptedFields));
}

// Repoints every OLT tagged with `oldName` over to `newName` (pass '' to
// clear the field, e.g. when the area itself was deleted). Returns how
// many OLTs were touched, for a confirmation message. Devices reference
// an area by name rather than id (see schema.sql), so this is how that
// cross-storage reference is kept in sync with the areas table.
function renameArea(oldName, newName) {
    const olts = getOlts();
    let changed = 0;
    const next = olts.map(o => {
        if (o.area !== oldName) return o;
        changed++;
        return { ...o, area: newName };
    });
    if (changed) saveOlts(next);
    return changed;
}

// add / update: everything that waits is done first. Read, change and write
// then run without a pause, so two concurrent changes cannot overwrite each other.
async function addOlt(olt) {
    if (olt.area) await areaService.ensureArea(olt.area);

    const olts = readList();

    const newOlt = withEncryptedFields({
        port: DEFAULT_SNMP_PORT,
        snmpVersion: DEFAULT_SNMP_VERSION,
        ...olt,
        id: Date.now().toString(),
    });
    olts.push(newOlt);
    writeList(olts);

    return withDecryptedFields(newOlt);
}

function deleteOlt(id) {
    writeList(readList().filter(o => o.id !== id));
}

async function updateOlt(id, updates) {
    if (!findOlt(id)) return null;
    if (updates.area) await areaService.ensureArea(updates.area);

    const olts = readList();
    const index = olts.findIndex(o => o.id === id);
    if (index === -1) return null;

    // Merged onto the stored (encrypted) values: a field that cannot be
    // decrypted right now is kept as it is instead of being replaced by null.
    const merged = withEncryptedFields({ ...olts[index], ...updates, id });

    olts[index] = merged;
    writeList(olts);

    return withDecryptedFields(merged);
}

function findOlt(id) {
    return getOlts().find(o => o.id === id);
}

module.exports = { getOlts, saveOlts, addOlt, deleteOlt, updateOlt, findOlt, renameArea };
