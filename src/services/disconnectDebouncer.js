const { DISCONNECT_GRACE_MS, SYSTEM_ALERTS_RETENTION_MS } = require('../config/constants.js');

// A device that never comes back would stay in `confirmed` forever. Its alert is
// purged after SYSTEM_ALERTS_RETENTION_MS, so there is nothing to resolve later.
const SWEEP_MS = 60 * 60 * 1000;

function createDebouncer(graceMs = DISCONNECT_GRACE_MS) {
    const pending = new Map();
    const confirmed = new Map();

    setInterval(() => {
        const cutoff = Date.now() - SYSTEM_ALERTS_RETENTION_MS;
        for (const [key, missingSince] of confirmed) {
            if (missingSince < cutoff) confirmed.delete(key);
        }
    }, SWEEP_MS).unref();

    // Returns true when this is the first report, false when already tracked.
    function markMissing(key, onConfirmed) {
        if (pending.has(key) || confirmed.has(key)) return false;

        const missingSince = Date.now();

        const timer = setTimeout(() => {
            pending.delete(key);
            confirmed.set(key, missingSince);
            onConfirmed(missingSince);
        }, graceMs);

        pending.set(key, timer);
        return true;
    }

    function markPresent(key, onReconnectAfterConfirmed) {
        if (pending.has(key)) {
            clearTimeout(pending.get(key));
            pending.delete(key);
            return;
        }

        if (confirmed.has(key)) {
            const missingSince = confirmed.get(key);
            confirmed.delete(key);
            if (onReconnectAfterConfirmed) onReconnectAfterConfirmed(missingSince);
        }
    }

    function clear(key) {
        if (pending.has(key)) {
            clearTimeout(pending.get(key));
            pending.delete(key);
        }
        confirmed.delete(key);
    }

    return { markMissing, markPresent, clear };
}

module.exports = { createDebouncer };
