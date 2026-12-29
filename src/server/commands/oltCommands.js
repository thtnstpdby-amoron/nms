const oltStore = require('../../olt/oltStore.js');
const topologyService = require('../../services/topologyService.js');
const oltSsh = require('../../olt/ssh/oltSshManager.js');
const removedOnus = require('../../olt/removedOnus.js');
const { sendToClient } = require('../broadcast.js');
const logger = require('../../utils/logger.js');
const { logActivity } = require('../../services/activityLogger.js');
const servicePlans = require('../../services/servicePlanService.js');
const { canSeeCustomers } = require('../../utils/roles.js');
const { RETRY_CODES } = require('../dbConflicts.js');

async function handleAddOlt(cmd, ctx) {
    const data = { ...cmd.data };
    for (const key of ['sshUsername', 'sshPassword', 'enablePassword', 'sshPort']) {
        if (data[key] === '' || data[key] === null || data[key] === undefined) delete data[key];
    }

    const newOlt = await oltStore.addOlt(data);
    ctx.connectToOlt(newOlt);
}

// Delete an OLT only when nothing is left behind:
//  1. in one database transaction: lock the OLT, refuse if FTTH assets (OTB,
//     ODC, customers) are attached, delete its topology rows, remove it from
//     oltlist.json, COMMIT;
//  2. only then stop polling and close its SSH session.
// Refusals and failures are answered with the existing {type:'error'}
// message, extended with action/id/code (and the asset list); success with
// {type:'olt-deleted'}. Older clients ignore both and keep working.
const DEPENDENTS_SHOWN = 50;

function deleteOltError(ctx, id, code, error, extra = {}) {
    sendToClient(ctx.ws, { type: 'error', action: 'delete-olt', id, code, error, ...extra });
}

async function handleDeleteOlt(cmd, ctx) {
    const id = cmd.id;
    const olt = oltStore.findOlt(id);
    if (!olt) {
        deleteOltError(ctx, id, 'OLT_NOT_FOUND', 'This OLT no longer exists. The list has been refreshed.');
        return;
    }

    let removed = false;
    try {
        await topologyService.deleteOltWithTopology(id, {
            removeOlt: () => { oltStore.deleteOlt(id); removed = true; },
        });
    } catch (err) {
        if (removed && !oltStore.findOlt(id)) {
            // COMMIT failed after the file was written: put the OLT back.
            try { oltStore.saveOlts([...oltStore.getOlts(), olt]); } catch (restoreErr) {
                logger.error('OLT', `Could not restore OLT ${id} after a failed delete: ${restoreErr.message}`);
            }
        }
        if (err instanceof topologyService.OltHasFtthAssetsError) {
            const d = err.dependents;
            const parts = [d.otb.length && `${d.otb.length} OTB`, d.odc.length && `${d.odc.length} ODC`, d.customer.length && `${d.customer.length} customer(s)`].filter(Boolean);
            // The audit row is written (awaited) BEFORE the refusal is sent, so
            // a client that receives the refusal finds it in the activity log.
            const logged = await logActivity({
                category: 'OLT', action: 'delete-olt', status: 'FAILED',
                actorId: ctx.session?.id ?? null, actorUsername: ctx.session?.username ?? null, actorRole: ctx.session?.role ?? null,
                targetType: 'olt', targetId: id,
                detail: { reason: 'OLT_HAS_FTTH_ASSETS', otb: d.otb.length, odc: d.odc.length, customers: d.customer.length },
            });
            if (!logged) {
                // The refusal itself stands (nothing was deleted); only its
                // audit row is missing. Say so in the server log.
                logger.error('OLT', `Delete of OLT ${id} was refused (OLT_HAS_FTTH_ASSETS) but the refusal could not be written to the activity log.`);
            }
            deleteOltError(ctx, id, 'OLT_HAS_FTTH_ASSETS',
                `“${olt.name}” can't be deleted: it still has ${parts.join(', ')}. Move or remove them first. Nothing was deleted.`,
                { dependents: { total: d.total, otb: d.otb.slice(0, DEPENDENTS_SHOWN), odc: d.odc.slice(0, DEPENDENTS_SHOWN), customer: d.customer.slice(0, DEPENDENTS_SHOWN) } });
            return;
        }
        logger.error('OLT', `Delete of OLT ${id} failed, nothing was deleted: ${err.message}`);
        if (RETRY_CODES.has(err.code)) {
            deleteOltError(ctx, id, 'RETRY', 'Another change to this OLT was being saved at the same moment. Nothing was deleted. Please try again.', { retryable: true });
        } else {
            deleteOltError(ctx, id, 'OLT_DELETE_FAILED', `“${olt.name}” could not be deleted because its topology could not be cleaned up. Nothing was deleted.`);
        }
        return;
    }

    ctx.disconnectOlt(id);
    oltSsh.closeOlt(id);
    sendToClient(ctx.ws, { type: 'olt-deleted', id });
}

async function handleEditOlt(cmd, ctx) {
    // Blank secret fields mean "keep the stored value".
    const data = { ...cmd.data };
    for (const key of ['community', 'sshUsername', 'sshPassword', 'enablePassword', 'sshPort']) {
        if (data[key] === '' || data[key] === null || data[key] === undefined) delete data[key];
    }

    const updated = await oltStore.updateOlt(cmd.id, data);
    if (!updated) return;

    oltSsh.closeOlt(cmd.id);
    ctx.disconnectOlt(cmd.id);
    ctx.connectToOlt(updated);
}

function handleGetOltCredentials(cmd, ctx) {
    const olt = oltStore.findOlt(cmd.id);
    if (!olt) return;

    sendToClient(ctx.ws, {
        type: 'olt-credentials',
        id: cmd.id,
        data: {
            id: olt.id,
            name: olt.name,
            ip: olt.ip,
            port: olt.port,
            snmpVersion: olt.snmpVersion,
            area: olt.area ?? null,
            vendorProfile: olt.vendorProfile ?? null,
            sshUsername: olt.sshUsername ?? null,
            sshPort: olt.sshPort ?? null,
            // Secrets are never sent back to the browser, only whether they exist.
            hasCommunity: !!olt.community,
            hasSshPassword: !!olt.sshPassword,
            hasEnablePassword: !!olt.enablePassword,
        },
    });
}

function handleConnectOlt(cmd, ctx) {
    const target = oltStore.findOlt(cmd.id);
    if (target) ctx.connectToOlt(target);
}

function handleDisconnectOlt(cmd, ctx) {
    ctx.disconnectOlt(cmd.id);
}

async function handleGetOltDetail(cmd, ctx) {
    const olt = oltStore.findOlt(cmd.id);
    if (!olt) return;

    const conn = ctx.activeOltConnections[cmd.id];
    // Without ONUs this NMS has just removed (the poll may still list them).
    const rawOnus = conn ? removedOnus.filter(cmd.id, conn.onus) : [];

    const onus = await topologyService.attachTopologyToOnus(cmd.id, rawOnus);

    // The client and the plan are not for every role (utils/roles.js).
    if (canSeeCustomers(ctx.session?.role)) {
        try {
            const clients = await servicePlans.clientsOfOlt(cmd.id);
            onus.forEach((o, i) => { onus[i] = { ...o, servicePlan: null, customer: null, ...clients.get(String(o.index)) }; });
        } catch (err) {
            logger.error('BILLING', `Failed to read the clients of OLT ${cmd.id}: ${err.message}`);
        }
    }

    sendToClient(ctx.ws, {
        type: 'olt-detail',
        id: cmd.id,
        data: {
            onus
        }
    });
}

module.exports = {
    'add-olt': handleAddOlt,
    'delete-olt': handleDeleteOlt,
    'edit-olt': handleEditOlt,
    'get-olt-credentials': handleGetOltCredentials,
    'connect-olt': handleConnectOlt,
    'disconnect-olt': handleDisconnectOlt,
    'get-olt-detail': handleGetOltDetail
};
