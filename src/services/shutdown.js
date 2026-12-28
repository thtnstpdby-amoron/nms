// Runs last-minute work (flushing the metric buffers) before the process
// stops. systemd stops the service with SIGTERM, which ends Node at once
// unless somebody listens for it.
const logger = require('../utils/logger.js');

const TIMEOUT_MS = 8000;    // well inside systemd's default 90 s
const hooks = [];
let running = false;

function onShutdown(name, fn) {
    hooks.push({ name, fn });
}

async function runHooks() {
    const work = Promise.allSettled(hooks.map(async ({ name, fn }) => {
        try { await fn(); }
        catch (err) { logger.error('SHUTDOWN', `${name} failed: ${err.message}`); }
    }));
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, TIMEOUT_MS); });
    await Promise.race([work, timeout]);
    clearTimeout(timer);
}

function install() {
    const stop = async (signal) => {
        if (running) return;
        running = true;
        logger.info('SHUTDOWN', `${signal} received, saving buffered data...`);
        await runHooks();
        process.exit(0);
    };
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
}

module.exports = { onShutdown, runHooks, install };
