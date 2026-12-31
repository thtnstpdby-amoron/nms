// Server update from the web page or the app.
//
// This process may not change its own program or restart itself (see
// installer/systemd/nms.service). It only leaves the wanted version in a file.
// A root service of the machine ("nms web-update on") sees the file, checks the
// version against the official releases again, installs it, and goes back to the
// old version when the new one does not start. It reports in STATE_DIR, which
// this process can read but not write.
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const STATE_DIR = process.env.NMS_UPDATE_STATE_DIR || '/var/lib/nms-update';
const REQUEST_FILE = process.env.NMS_UPDATE_REQUEST_FILE || path.join(ROOT, '.update-request');
const TAG = /^v\d+\.\d+\.\d+$/;
const CACHE_MS = 5 * 60_000;
const NOT_TAKEN_MS = 60_000;          // the root service normally reacts within a second
const LOST_MS = 60 * 60_000;

class UpdateRefusal extends Error {
    constructor(status, code, message) { super(message); Object.assign(this, { status, code }); }
}

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const version = () => read(path.join(ROOT, 'VERSION'))?.trim() || 'unknown';
const enabled = () => fs.existsSync(path.join(STATE_DIR, 'repo'));

/** > 0 when a is newer than b. An unknown version is older than any. */
function compare(a, b) {
    const parts = (v) => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(v ?? '')?.slice(1) ?? [-1, 0, 0]).map(Number);
    const x = parts(a), y = parts(b);
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** The last or current run: { state: waiting | running | done | failed | rolled_back | broken, tag, step, message, … } or null. */
function run() {
    try {
        const asked = fs.statSync(REQUEST_FILE).mtimeMs;
        const late = Date.now() - asked > NOT_TAKEN_MS;
        return { state: late ? 'failed' : 'waiting', tag: read(REQUEST_FILE)?.trim() ?? null, step: null, startedAt: new Date(asked).toISOString(),
            message: late ? 'The update service of the server did not react. Nothing was changed. Run "nms web-update on" on the server.' : null };
    } catch { /* no request is waiting */ }
    let last;
    try { last = JSON.parse(read(path.join(STATE_DIR, 'status.json'))); } catch { return null; }
    if (last?.state === 'running' && Date.now() - Date.parse(last.startedAt) > LOST_MS) return { ...last, state: 'failed', message: 'The update stopped without an answer. Run "nms status" on the server.' };
    return last;
}

function status() {
    const last = run();
    const busy = last?.state === 'waiting' || last?.state === 'running';
    const troubled = ['failed', 'rolled_back', 'broken'].includes(last?.state);
    return { version: version(), enabled: enabled(), busy, run: last, log: troubled ? (read(path.join(STATE_DIR, 'update.log')) ?? '').split('\n').slice(-40).join('\n') : null };
}

let cache = null;
/** Released versions newer than this one, newest first. */
async function newer({ fresh = false } = {}) {
    if (fresh || !cache || Date.now() - cache.at > CACHE_MS) {
        const [owner, name] = (read(path.join(STATE_DIR, 'repo'))?.trim() || `${process.env.NMS_REPO_OWNER}/${process.env.NMS_REPO_NAME}`).split('/');
        if (!owner || owner === 'undefined' || !name) throw new UpdateRefusal(503, 'NO_REPO', 'The server does not know where its releases are (NMS_REPO_OWNER).');
        let res;
        try {
            res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/releases?per_page=30`,
                { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'nms-server' }, signal: AbortSignal.timeout(10_000) });
        } catch { throw new UpdateRefusal(503, 'NO_ANSWER', 'GitHub does not answer. Check the internet connection of the server.'); }
        if (!res.ok) throw new UpdateRefusal(503, 'NO_ANSWER', res.status === 404 ? 'The releases were not found. The repository may be private.' : `GitHub answered with an error (${res.status}). Try again later.`);
        cache = { at: Date.now(), list: (await res.json()).filter(r => !r.draft && !r.prerelease && TAG.test(r.tag_name) && r.assets?.some(a => a.name?.endsWith('.tar.gz')))
            .map(r => ({ tag: r.tag_name, publishedAt: r.published_at ?? null, notes: String(r.body ?? '').slice(0, 4000) })) };
    }
    return cache.list.filter(r => compare(r.tag, version()) > 0).sort((a, b) => compare(b.tag, a.tag));
}

async function start(tag) {
    if (!enabled()) throw new UpdateRefusal(409, 'NOT_ENABLED', 'Updating from here is not turned on. Run "nms web-update on" on the server once.');
    if (status().busy) throw new UpdateRefusal(409, 'BUSY', 'An update is already running.');
    if (typeof tag !== 'string' || !TAG.test(tag)) throw new UpdateRefusal(400, 'INVALID', 'Choose a version.');
    if (!(await newer()).some(r => r.tag === tag)) throw new UpdateRefusal(409, 'NOT_OFFERED', 'This version is not offered, or it is not newer than the one in use.');
    // Written beside it and renamed: the root service never sees half a file.
    const part = `${REQUEST_FILE}.part`;
    fs.writeFileSync(part, `${tag}\n`);
    fs.renameSync(part, REQUEST_FILE);
}

module.exports = { status, newer, start, compare, UpdateRefusal };
