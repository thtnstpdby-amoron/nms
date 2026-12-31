const oltStore = require('../../olt/oltStore.js');
const oltSsh = require('../../olt/ssh/oltSshManager.js');
const configStore = require('../../olt/oltConfigStore.js');
const cli = require('../../olt/ssh/zteCli.js');
const onuTemplates = require('../../olt/ssh/onuRegisterTemplates.js');
const logger = require('../../utils/logger.js');
const { sendToClient } = require('../broadcast.js');
const removedOnus = require('../../olt/removedOnus.js');
const deletedOnus = require('../../services/deletedOnuService.js');
const { summarize } = require('../../olt/oltStatsProcessor.js');

// SSH/CLI operations against an OLT. All are admin-only (ADMIN_ONLY_ACTIONS in
// wsController) and area-checked through cmd.oltId. Writes are validated and
// checked on the backend first and applied only if that passes; dryRun=true
// returns the command preview without applying anything.

function reply(ctx, cmd, op, payload) {
    sendToClient(ctx.ws, { type: 'olt-ssh', op, oltId: cmd.oltId, reqId: cmd.reqId ?? null, ...payload });
}

async function run(op, cmd, ctx, fn) {
    const olt = oltStore.findOlt(cmd.oltId);

    if (!olt) {
        return reply(ctx, cmd, op, { ok: false, error: 'OLT not found' });
    }

    try {
        const data = await fn(olt);
        reply(ctx, cmd, op, { ok: true, data });
    } catch (err) {
        logger.warn('OLT-SSH', `${op} failed for ${olt.name}: ${err.message}`);
        reply(ctx, cmd, op, { ok: false, error: err.message });
    }
}

const toInt = (v) => (v === undefined || v === null || v === '' ? undefined : Number(v));
const actorOf = (ctx) => ctx.ws?.session?.username ?? null;

// After a confirmed removal the OLT summary (total / online / offline counts)
// is recomputed from the cached list without the removed ONU, so the counts
// change with the list. The cached poll list itself is left to the poller.
function refreshSummaryAfterRemove(oltId, ctx) {
    const conn = ctx.activeOltConnections?.[oltId];
    if (!conn || !Array.isArray(conn.onus)) return;
    try {
        conn.summary = summarize(removedOnus.filter(oltId, conn.onus));
    } catch (err) {
        logger.warn('OLT-SSH', `Could not refresh the ONU summary after removal: ${err.message}`);
    }
}

// Reads: onuIndex wins when given, otherwise slot/pon/onuId.
function locate(cmd) {
    if (cmd.onuIndex) return cli.parseOnuIndex(cmd.onuIndex);
    return { slot: toInt(cmd.slot), pon: toInt(cmd.pon), onuId: toInt(cmd.onuId) };
}

module.exports = {
    'olt-ssh-test': (cmd, ctx) =>
        run('test', cmd, ctx, (olt) => oltSsh.testConnection(olt)),

    'olt-get-cards': (cmd, ctx) =>
        run('cards', cmd, ctx, (olt) => oltSsh.getCards(olt)),

    'olt-get-uncfg': (cmd, ctx) =>
        run('uncfg', cmd, ctx, (olt) => oltSsh.getUncfg(olt, toInt(cmd.slot), toInt(cmd.pon))),

    'olt-get-pon-onus': (cmd, ctx) =>
        run('pon-onus', cmd, ctx, (olt) => oltSsh.getPonOnus(olt, toInt(cmd.slot), toInt(cmd.pon))),

    'olt-get-onu-config': (cmd, ctx) =>
        run('onu-config', cmd, ctx, (olt) => {
            const { slot, pon, onuId } = locate(cmd);
            return oltSsh.getOnuConfig(olt, slot, pon, onuId);
        }),

    // PPPoE as stored on the OLT. No password.
    'olt-get-onu-pppoe': (cmd, ctx) =>
        run('onu-pppoe', cmd, ctx, (olt) => {
            const { slot, pon, onuId } = locate(cmd);
            return oltSsh.getOnuPppoe(olt, slot, pon, onuId);
        }),

    // Same, with the password. Separate action so it is always audited.
    'olt-reveal-onu-pppoe': (cmd, ctx) =>
        run('onu-pppoe-reveal', cmd, ctx, (olt) => {
            const { slot, pon, onuId } = locate(cmd);
            return oltSsh.getOnuPppoe(olt, slot, pon, onuId, { reveal: true });
        }),

    'olt-register-onu': (cmd, ctx) =>
        run('register', cmd, ctx, (olt) =>
            oltSsh.registerOnu(olt, cmd.form ?? {}, { dryRun: cmd.dryRun === true, actor: actorOf(ctx) })),

    // Template-based registration (simplified form). dryRun returns the masked
    // preview + planToken; apply needs that planToken (exact reviewed commands).
    'olt-register-onu-template': (cmd, ctx) =>
        run('register-template', cmd, ctx, (olt) =>
            oltSsh.registerOnuTemplate(olt, cmd.form ?? {}, {
                dryRun: cmd.dryRun === true, actor: actorOf(ctx),
                planToken: typeof cmd.planToken === 'string' ? cmd.planToken : null
            })),

    // Template list for the form (static, does not contact the OLT).
    'olt-get-register-templates': (cmd, ctx) =>
        run('register-templates', cmd, ctx, () => onuTemplates.describeTemplates()),

    // Gets all profiles for the UI dropdowns
    'olt-get-profiles': (cmd, ctx) =>
        run('get-profiles', cmd, ctx, (olt) => oltSsh.getRegistrationProfiles(olt)),

    // UI payload example: { action: 'olt-add-profile', oltId: 1, target: 'tcont', data: { name: 'UP-1G', type: 4, bw: 1000000 } }
    'olt-add-profile': (cmd, ctx) =>
        run('add-profile', cmd, ctx, (olt) => 
            oltSsh.addProfile(olt, { target: cmd.target, data: cmd.data }, { dryRun: cmd.dryRun === true, actor: actorOf(ctx) })),

    // UI payload example: { action: 'olt-remove-profile', oltId: 1, target: 'tcont', nameOrId: 'UP-1G' }
    'olt-remove-profile': (cmd, ctx) =>
        run('remove-profile', cmd, ctx, (olt) => 
            oltSsh.removeProfile(olt, { target: cmd.target, nameOrId: cmd.nameOrId }, { dryRun: cmd.dryRun === true, actor: actorOf(ctx) })),

    // Writes validate and preflight on the backend and then apply in one go.
    // dryRun is only used when a caller explicitly asks for it.
    'olt-edit-onu': (cmd, ctx) =>
        run('edit', cmd, ctx, (olt) =>
            oltSsh.editOnu(olt, { onuIndex: cmd.onuIndex, form: cmd.form ?? {}, save: cmd.save === true },
                { dryRun: cmd.dryRun === true, actor: actorOf(ctx) })),

    'olt-remove-onu': (cmd, ctx) =>
        run('remove', cmd, ctx, async (olt) => {
            const res = await oltSsh.removeOnu(olt, { onuIndex: cmd.onuIndex, save: cmd.save === true },
                { dryRun: cmd.dryRun === true, actor: actorOf(ctx) });
            if (cmd.dryRun === true) {
                const warning = await deletedOnus.warning(olt, res.onuIndex);
                if (warning) res.preflight.warnings.push(warning);
            } else if (['success', 'applied_unsaved'].includes(res.result?.status)) {
                refreshSummaryAfterRemove(olt.id, ctx);
                res.notice = await deletedOnus.onuDeleted(olt, res.onuIndex, ctx.ws?.session);
            }
            return res;
        }),

    // Remove the ONU's PPPoE WAN: `pon-onu-mng <if>` + `no wan-ip 1`
    // (oltSshManager.removeWanIp). dryRun returns the masked preview and a
    // planToken; apply needs that token. Target only from onuIndex; no CLI
    // text is taken from the browser. Never writes to flash.
    'olt-remove-wan-ip': (cmd, ctx) =>
        run('remove-wan-ip', cmd, ctx, (olt) =>
            oltSsh.removeWanIp(olt, { onuIndex: cmd.onuIndex }, {
                dryRun: cmd.dryRun === true, actor: actorOf(ctx),
                planToken: typeof cmd.planToken === 'string' ? cmd.planToken : null
            })),

    'olt-get-config-jobs': (cmd, ctx) =>
        run('config-jobs', cmd, ctx, () => configStore.listJobs(cmd.oltId, { onuIndex: cmd.onuIndex ?? null, limit: cmd.limit })),

    'olt-get-unsaved': (cmd, ctx) =>
        run('get-unsaved', cmd, ctx, () => configStore.listUnsavedChanges(cmd.oltId)),

    'olt-write-flash': (cmd, ctx) =>
        run('write-flash', cmd, ctx, (olt) =>
            oltSsh.writeToFlash(olt, { actor: actorOf(ctx) })),

    // Re-applies the unsaved-changes ledger after a detected reboot. See the
    // comment on oltSshManager.recoverUnsaved for why this wasn't working.
    'olt-recover-unsaved': (cmd, ctx) =>
        run('recover-unsaved', cmd, ctx, (olt) => oltSsh.recoverUnsaved(olt, actorOf(ctx))),

    // LAN port monitoring (spec section 6.4) -- capability-detected, see the
    // comment on oltSshManager.getOnuLanPorts for why this may legitimately
    // come back as unsupported.
    'olt-get-onu-lan': (cmd, ctx) =>
        run('onu-lan', cmd, ctx, (olt) => {
            const { slot, pon, onuId } = locate(cmd);
            return oltSsh.getOnuLanPorts(olt, slot, pon, onuId);
        }),

    // Remote ONU reboot: `pon-onu-mng <if>` + `reboot` + the OLT's
    // confirmation question (oltSshManager.rebootOnu / onuReboot.js). dryRun
    // previews the commands without sending them. The target comes only from
    // onuIndex (or slot/pon/onuId numbers); no CLI text is taken from the
    // browser. While it runs, stage updates go to the requesting socket only,
    // tagged with the caller's progressId (reqId stays null so they are never
    // mistaken for the final reply).
    'olt-reboot-onu': (cmd, ctx) =>
        run('reboot-onu', cmd, ctx, (olt) => {
            const { slot, pon, onuId } = locate(cmd);
            const progressId = typeof cmd.progressId === 'string' && /^[\w-]{1,64}$/.test(cmd.progressId) ? cmd.progressId : null;
            const onProgress = progressId
                ? (progress) => sendToClient(ctx.ws, { type: 'olt-ssh', op: 'reboot-onu-progress', oltId: cmd.oltId, reqId: null, progressId, progress })
                : null;
            return oltSsh.rebootOnu(olt, { slot, pon, onuId, reason: cmd.reason ?? null },
                { dryRun: cmd.dryRun === true, actor: actorOf(ctx), onProgress });
        })
};