// Alerts for client devices with a weak signal. A value has to stay below the
// limit for some minutes, and has to become clearly better before the alert is
// closed, so a value that moves around the limit gives one alert and not many.
'use strict';

const { pool } = require('../db/pool.js');
const logger = require('../utils/logger.js');
const notificationService = require('../services/notificationService.js');
const { RX_WEAK_DBM } = require('../services/ftthLiveStatus.js');

const CATEGORY = 'ONU_WEAK_SIGNAL';
const RECOVERED_DBM = RX_WEAK_DBM + 1;
const WEAK_GRACE_MS = 5 * 60 * 1000;

const weakSince = new Map();    // "olt:onu" -> first time below the limit
let open = null;                // "olt:onu" with an open alert, also from before a restart

async function loadOpen() {
    const { rows } = await pool.query('SELECT device_id FROM system_alerts WHERE category = $1 AND resolved_at IS NULL', [CATEGORY]);
    open = new Set(rows.map(r => r.device_id));
}

async function check(olt, onus, now = Date.now()) {
    if (!onus?.length) return;
    try {
        if (!open) await loadOpen();
        const present = new Set();
        for (const onu of onus) {
            const key = `${olt.id}:${onu.index}`;
            present.add(key);
            const rx = onu.rxPowerDbm;
            if (onu.status !== 'online' || typeof rx !== 'number' || !Number.isFinite(rx)) { weakSince.delete(key); continue; }

            if (rx < RX_WEAK_DBM) {
                if (!weakSince.has(key)) weakSince.set(key, now);
                if (open.has(key) || now - weakSince.get(key) < WEAK_GRACE_MS) continue;
                open.add(key);
                const label = onu.name || onu.displaySerial || onu.serial || onu.index;
                try {
                    await notificationService.createNotification({
                        deviceType: 'olt', deviceId: key, deviceName: olt.name, category: CATEGORY,
                        message: `'${label}' on OLT '${olt.name}' has a weak signal (${rx.toFixed(1)} dBm).`,
                        pushTag: `onu-weak-${olt.id}-${onu.index}`, area: olt.area ?? null, occurredAt: weakSince.get(key)
                    });
                } catch (err) { open.delete(key); throw err; }
            } else if (rx >= RECOVERED_DBM) {
                await close(key, now);
            }
        }
        for (const key of [...open]) if (key.startsWith(`${olt.id}:`) && !present.has(key)) await close(key, now);
    } catch (err) {
        logger.error(`OLT: ${olt.name}`, `Weak signal check failed: ${err.message}`);
    }
}

async function close(key, now) {
    const since = weakSince.get(key);
    weakSince.delete(key);
    if (!open.has(key)) return;
    await notificationService.resolveNotification({ deviceType: 'olt', deviceId: key, category: CATEGORY, downtimeMs: since ? now - since : null });
    open.delete(key);
}

module.exports = { check, WEAK_GRACE_MS, reset: () => { weakSince.clear(); open = null; } };
