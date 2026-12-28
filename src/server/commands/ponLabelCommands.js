const oltStore = require('../../olt/oltStore.js');
const ponLabelService = require('../../services/ponLabelService.js');
const logger = require('../../utils/logger.js');
const { sendToClient } = require('../broadcast.js');

// PON labels (2026-12-23): WebSocket actions of the PON Monitoring page.
// Database only: no SSH, no SNMP, nothing is sent to the OLT.
//
//   olt-pon-label-list    { oltId }                                   -> { labels: [...] }
//   olt-pon-label-create  { oltId, frame, slot, pon, lineName, location, note } -> label
//   olt-pon-label-update  { oltId, frame, slot, pon, lineName, location, note } -> label
//   olt-pon-label-delete  { oltId, frame, slot, pon }                 -> { deleted: true, ... }
//
// Replies use the existing 'olt-ssh' reply channel (as vlanCommands.js does),
// so the page can use the existing oltSsh() helper. A validation problem is a
// successful reply whose data is { ok:false, validation:{ field, message } }.
//
// Administrator only. wsController.js gates these actions too; the check here
// keeps them closed even if that list is ever restored without them.
// Area access is checked by wsController (cmd.oltId) before this runs.

function isAdmin(session) {
    return session?.role === 'admin' || session?.role === 'SA(HAL)';
}

function reply(ctx, cmd, op, payload) {
    sendToClient(ctx.ws, { type: 'olt-ssh', op, oltId: cmd.oltId, reqId: cmd.reqId ?? null, ...payload });
}

async function run(op, cmd, ctx, fn) {
    if (!isAdmin(ctx.session)) {
        reply(ctx, cmd, op, { ok: false, error: 'Administrator permission is required.' });
        return;
    }
    try {
        if (typeof cmd.oltId !== 'string' || !oltStore.findOlt(cmd.oltId)) {
            throw new ponLabelService.PonLabelError('Unknown OLT', 'oltId');
        }
        const data = await fn();
        reply(ctx, cmd, op, { ok: true, data });
    } catch (err) {
        if (err instanceof ponLabelService.PonLabelError) {
            reply(ctx, cmd, op, { ok: true, data: { ok: false, validation: { field: err.field, message: err.message } } });
            return;
        }
        logger.warn('PON-LABEL', `${op} failed: ${err.message}`);
        reply(ctx, cmd, op, { ok: false, error: 'The label could not be saved or read (database error).' });
    }
}

const input = (cmd) => ({
    frame: cmd.frame, slot: cmd.slot, pon: cmd.pon,
    lineName: cmd.lineName, location: cmd.location, note: cmd.note
});

module.exports = {
    'olt-pon-label-list': (cmd, ctx) =>
        run('pon-label-list', cmd, ctx, async () => ({ labels: await ponLabelService.listLabels(cmd.oltId) })),

    'olt-pon-label-create': (cmd, ctx) =>
        run('pon-label-create', cmd, ctx, () => ponLabelService.createLabel(cmd.oltId, input(cmd), ctx.session?.username)),

    'olt-pon-label-update': (cmd, ctx) =>
        run('pon-label-update', cmd, ctx, () => ponLabelService.updateLabel(cmd.oltId, input(cmd), ctx.session?.username)),

    'olt-pon-label-delete': (cmd, ctx) =>
        run('pon-label-delete', cmd, ctx, () => ponLabelService.deleteLabel(cmd.oltId, input(cmd)))
};
