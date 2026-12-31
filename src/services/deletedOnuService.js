// An ONU was deleted from its OLT with this system: its client stays, but
// without a device, and gets an alert until there is a new one.
'use strict';

const { pool } = require('../db/pool.js');
const oltStore = require('../olt/oltStore.js');
const assets = require('./ftthAssetService.js');
const notificationService = require('./notificationService.js');
const logger = require('../utils/logger.js');

const holder = async (oltId, onuIndex) => (await pool.query('SELECT id, name, customer_code FROM ftth_customers WHERE olt_id = $1 AND onu_index = $2', [oltId, onuIndex])).rows[0] ?? null;

/** What the preview says about the client of the ONU; null when it has none. */
async function warning(olt, onuIndex) {
    const c = await holder(olt.id, onuIndex);
    return c && `This is the ONU of client '${c.name}' (${c.customer_code}). The client stays, without an ONU, and is put in the alerts.`;
}

/** After the OLT has confirmed it. Never throws: the ONU is gone already. Returns a problem to show, or null. */
async function onuDeleted(olt, onuIndex, session) {
    let client;
    try {
        ({ result: client } = await assets.withOltWrite(olt.id, { oltExists: (id) => !!oltStore.findOlt(id) }, async (db, tx) => {
            const { rows: [c] } = await db.query(
                `UPDATE ftth_customers SET onu_index = NULL, updated_at = now() WHERE olt_id = $1 AND onu_index = $2
                 RETURNING id, name, customer_code, service_status, onu_serial_snapshot`, [olt.id, onuIndex]);
            // What was known about this ONU does not belong to the next one with this number.
            await db.query('DELETE FROM onus WHERE olt_id = $1 AND onu_index = $2', [olt.id, onuIndex]);
            if (c) await tx.audit({ session, action: 'UNBIND_CUSTOMER_ONU', targetType: 'customer', targetId: c.id, detail: { oltId: olt.id, code: c.customer_code, onuIndex, onuSerialSnapshot: c.onu_serial_snapshot, reason: 'ONU_DELETED' } });
            return c;
        }));
    } catch (err) {
        logger.error('OLT-SSH', `ONU ${onuIndex} was deleted from ${olt.name}, but its client was not updated: ${err.message}`);
        return 'The ONU was deleted, but its client could not be updated. Take the device off that client on the Clients page.';
    }
    try {
        const device = `${olt.id}:${onuIndex}`;
        for (const category of ['ONU_OFFLINE', 'ONU_WEAK_SIGNAL']) while (await notificationService.resolveNotification({ deviceType: 'olt', deviceId: device, category, downtimeMs: null }));
        // Somebody who stopped the service needs no new ONU.
        if (client && client.service_status !== 'terminated') await notificationService.createNotification({
            deviceType: 'olt', deviceId: device, deviceName: olt.name, category: notificationService.ONU_DELETED, customerId: client.id,
            message: `The ONU of client '${client.name}' (${client.customer_code}) was deleted from OLT '${olt.name}'${session?.username ? ` by ${session.username}` : ''}. The client has no ONU now.`,
            pushTag: `client-no-onu-${client.id}`, area: olt.area ?? null
        });
    } catch (err) {
        logger.error('OLT-SSH', `Alert for the deleted ONU ${onuIndex} on ${olt.name}: ${err.message}`);
    }
    return null;
}

module.exports = { warning, onuDeleted };
