const logger = require('../utils/logger.js');
const oltStore = require('./oltStore.js');
const oltSsh = require('./ssh/oltSshManager.js');
const configStore = require('./oltConfigStore.js');
const cli = require('./ssh/zteCli.js');

// Reads PPPoE usernames from ZTE ONU configs over SSH and caches them in
// olt_onu_pppoe for the username-based ONU matching. Never while an admin uses
// the session.
//
// ONUs that were never read come first and may use up to FILL_BUDGET_MS of each
// minute, so the OLT rests two thirds of the time. As soon as the OLT answers
// slowly, and for the daily refresh, it is only a few ONUs per minute.

const CYCLE_MS = 60 * 1000;
const START_DELAY_MS = 90 * 1000;
const BATCH = 5;
const FILL_BATCH = 40;
const FILL_BUDGET_MS = 20 * 1000;
const SLOW_READ_MS = 4000;
const RETRY_MS = 60 * 60 * 1000;    // after an answer without a configuration, or an error

const attempts = new Map();         // `${oltId}|${index}` -> time of the last read
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

let running = false;

async function syncOlt(olt, conn) {
    if (oltSsh.isBusy(olt.id)) return;

    const ages = await configStore.listPppoeAges(olt.id);
    const now = Date.now();

    const all = (conn.onus || [])
        .filter(o => o.index && now - (ages.get(o.index) ?? 0) > MAX_AGE_MS && now - (attempts.get(`${olt.id}|${o.index}`) ?? 0) > RETRY_MS)
        .sort((a, b) => (ages.get(a.index) ?? 0) - (ages.get(b.index) ?? 0));
    const unread = all.filter(o => !ages.has(o.index)).length;
    const due = all.slice(0, Math.max(BATCH, Math.min(unread, FILL_BATCH)));
    let slow = false;

    for (const [i, onu] of due.entries()) {
        if (i >= BATCH && (slow || Date.now() - now > FILL_BUDGET_MS)) return;
        if (oltSsh.isBusy(olt.id) && onu !== due[0]) return;   // an admin started something: back off

        const startedAt = Date.now();
        attempts.set(`${olt.id}|${onu.index}`, startedAt);
        try {
            const { slot, pon, onuId } = cli.parseOnuIndex(onu.index);
            await oltSsh.getOnuPppoe(olt, slot, pon, onuId);
        } catch (err) {
            logger.warn('OLT-PPPOE-SYNC', `${olt.name} ${onu.index}: ${err.message}`);
            if (/connect failed|dropped|closed|timed out/i.test(err.message)) return;   // OLT unreachable: stop this round
        }
        if (Date.now() - startedAt > SLOW_READ_MS) slow = true;
    }
}

async function tick(activeOltConnections) {
    if (running) return;
    running = true;

    try {
        // Every OLT has its own SSH session, so they do not wait for each other.
        await Promise.all(oltStore.getOlts().map(async (olt) => {
            if (olt.vendorProfile !== 'zte300' || !olt.sshUsername || !olt.sshPassword) return;

            const conn = activeOltConnections[olt.id];
            if (!conn || !conn.onus?.length) return;

            try { await syncOlt(olt, conn); }
            catch (err) { logger.error('OLT-PPPOE-SYNC', `${olt.name}: ${err.message}`); }
        }));
    } catch (err) {
        logger.error('OLT-PPPOE-SYNC', err.message);
    } finally {
        running = false;
    }
}

function start(activeOltConnections) {
    if (process.env.OLT_PPPOE_SYNC === '0') return;

    setTimeout(() => {
        tick(activeOltConnections);
        setInterval(() => tick(activeOltConnections), CYCLE_MS).unref();
    }, START_DELAY_MS).unref();
}

module.exports = { start, tick };
