const oltStore = require('../../olt/oltStore.js');
const oltSsh = require('../../olt/ssh/oltSshManager.js');
const vlanService = require('../../services/vlanService.js');
const logger = require('../../utils/logger.js');
const { sendToClient } = require('../broadcast.js');

// VLAN Database module (spec section 8). See vlanService.js / schema.sql for
// why this is local metadata, not an attempt to provision VLANs over an
// unverified CLI path.

// Reuses the same 'olt-ssh' reply channel every other OLT command uses
// (client/js/core/store.js only dispatches the 'olt-ssh-result' event the
// client's oltSsh() helper listens for when type === 'olt-ssh') so the VLAN
// page can call the existing oltSsh() helper without new client plumbing.
function reply(ctx, cmd, op, payload) {
    sendToClient(ctx.ws, { type: 'olt-ssh', op, oltId: cmd.oltId, reqId: cmd.reqId ?? null, ...payload });
}

// Mirrors the two-layer ok/error convention the rest of this app's WS
// commands use (see oltSshCommands.js / planErrorResult): the outer `ok` is
// transport-level (did the request even run); a validation problem is a
// normal, successful response whose *data* says `ok:false` with a `validation`
// object, which is what the client's oltSsh() helper / forms actually read
// (`res.validation?.message`). Rejecting at the transport level instead would
// collapse the real message into a generic "Request failed."
async function run(op, cmd, ctx, fn) {
    try {
        const data = await fn();
        reply(ctx, cmd, op, { ok: true, data });
    } catch (err) {
        if (err instanceof vlanService.VlanError) {
            reply(ctx, cmd, op, { ok: true, data: { ok: false, validation: { field: err.field, message: err.message } } });
            return;
        }
        logger.warn('VLAN', `${op} failed: ${err.message}`);
        reply(ctx, cmd, op, { ok: false, error: err.message });
    }
}

module.exports = {
    'vlan-list': (cmd, ctx) =>
        run('list', cmd, ctx, async () => {
            const [documented, undocumented, live] = await Promise.all([
                vlanService.listVlans(cmd.oltId),
                vlanService.listUndocumentedVlanIds(cmd.oltId),
                // Best-effort: the live VLAN summary read over SSH. Not required for the
                // page to work (the metadata/usage data above comes from Postgres), but
                // lets the admin see which documented VLANs the OLT itself still reports.
                (async () => {
                    const olt = oltStore.findOlt(cmd.oltId);
                    if (!olt) return null;
                    try {
                        return (await oltSsh.getRegistrationProfiles(olt)).vlans;
                    } catch (err) {
                        logger.warn('VLAN', `Could not read live VLAN summary from OLT: ${err.message}`);
                        return null;
                    }
                })()
            ]);
            return { vlans: documented, undocumented, liveFromOlt: live };
        }),

    'vlan-create': (cmd, ctx) =>
        run('create', cmd, ctx, () =>
            vlanService.createVlan(cmd.oltId, { vlanId: cmd.vlanId, name: cmd.name, vlanType: cmd.vlanType, description: cmd.description })),

    'vlan-update': (cmd, ctx) =>
        run('update', cmd, ctx, () =>
            vlanService.updateVlan(cmd.oltId, cmd.vlanId, { name: cmd.name, vlanType: cmd.vlanType, description: cmd.description })),

    'vlan-delete': (cmd, ctx) =>
        run('delete', cmd, ctx, () => vlanService.deleteVlan(cmd.oltId, cmd.vlanId)),

    'vlan-members': (cmd, ctx) =>
        run('members', cmd, ctx, () => vlanService.listOnusOnVlan(cmd.oltId, cmd.vlanId))
};
