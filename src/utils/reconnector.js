// Retries lost device connections with a growing delay (base, x2, x2, ...
// up to max). One timer per device id. `connect(id)` starts an attempt; the
// caller reports the outcome with succeeded() or by calling schedule() again.
function createReconnector({ baseMs, maxMs, connect }) {
    const entries = new Map();      // id -> { attempt, timer }

    function schedule(id) {
        const key = String(id);
        const entry = entries.get(key) ?? { attempt: 0, timer: null };
        entries.set(key, entry);
        if (entry.timer) return null;

        const delay = Math.min(baseMs * 2 ** Math.min(entry.attempt, 16), maxMs);
        entry.attempt += 1;
        entry.timer = setTimeout(() => {
            entry.timer = null;
            connect(id);
        }, delay);
        entry.timer.unref?.();
        return delay;
    }

    // Connected again, or the user took over: forget the pending retry.
    function cancel(id) {
        const entry = entries.get(String(id));
        if (entry?.timer) clearTimeout(entry.timer);
        entries.delete(String(id));
    }

    return { schedule, cancel, succeeded: cancel, isRetrying: (id) => entries.has(String(id)) };
}

module.exports = { createReconnector };
