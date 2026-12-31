// A new installation: the team of the job registers the ONU at the client's
// place. The team only chooses the serial number; everything else comes from
// what SA(HAL) prepared: the client, the plan and its registration profile.
// Only ZTE OLTs need this, the others register an ONU by themselves.
'use strict';

const { pool } = require('../db/pool.js');
const vendors = require('../olt/vendors/index.js');
const oltSsh = require('../olt/ssh/oltSshManager.js');
const cli = require('../olt/ssh/zteCli.js');
const { TEMPLATES, templateForSerial } = require('../olt/ssh/onuRegisterTemplates.js');
const { decrypt } = require('../utils/crypto.js');
const profiles = require('./registrationProfileService.js');
const assets = require('./ftthAssetService.js');
const { settleClientAlerts } = require('./notificationService.js');
const logger = require('../utils/logger.js');

class Refusal extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** What the OLT accepts as a name: no spaces and no special letters. */
const plain = (text) => String(text ?? '').normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
const onuName = (c) => plain(c.name).trim().replace(/[^A-Za-z0-9_.@#-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || c.customer_code.replace(/[^A-Za-z0-9_.@#-]+/g, '-').slice(0, 32);
const onuDescription = (c) => `${plain(c.customer_code)} ${plain(c.name)}`.replace(/[^A-Za-z0-9_.,@#:/() -]+/g, ' ').replace(/ +/g, ' ').trim().slice(0, 64).trim();

function createInstallationService({ oltStore }) {
    const oltExists = (id) => !!oltStore.findOlt(id);

    async function load(customerId) {
        const { rows } = await pool.query(
            `SELECT c.*, p.registration_profile_id FROM ftth_customers c LEFT JOIN service_plans p ON p.id = c.service_plan_id WHERE c.id = $1`, [customerId]);
        const c = rows[0];
        const olt = c && oltStore.findOlt(c.olt_id);
        return olt ? { c, olt } : null;
    }

    /**
     * What the job page shows. `automatic`: this OLT registers ONUs by itself.
     * `missing`: what SA(HAL) has to add before the ONU can be registered.
     */
    async function status(customerId) {
        const found = customerId ? await load(customerId) : null;
        if (!found) return null;
        const { c, olt } = found;
        const missing = [];
        if (c.service_plan_id == null) missing.push('plan');
        else if (c.registration_profile_id == null) missing.push('profile');
        if (!c.pppoe_login || !c.pppoe_secret) missing.push('pppoe');
        return { automatic: !vendors[olt.vendorProfile]?.cli, hasDevice: c.onu_index != null, missing };
    }

    async function ready(customerId) {
        const found = customerId ? await load(customerId) : null;
        if (!found) throw new Refusal(404, 'NO_CLIENT', 'The client of this job no longer exists.');
        const { c, olt } = found;
        if (!vendors[olt.vendorProfile]?.cli) throw new Refusal(409, 'AUTOMATIC', 'The OLT of this client registers an ONU by itself.');
        if (c.onu_index != null) throw new Refusal(409, 'HAS_DEVICE', 'This client already has an ONU.');
        if (c.service_plan_id == null) throw new Refusal(409, 'NO_PLAN', 'This client has no service plan yet. Ask SA(HAL) to choose one.');
        if (c.registration_profile_id == null) throw new Refusal(409, 'NO_PROFILE', 'The plan of this client has no registration profile yet. Ask SA(HAL) to choose one.');
        return { ...found, profile: await profiles.get(c.registration_profile_id) };
    }

    /** Asks the OLT. Its own words can hold commands and addresses: they are for the log only. */
    async function ask(olt, what, fn) {
        try { return await fn(); } catch (err) {
            logger.warn('INSTALL', `${what} failed for ${olt.name}: ${err.message}`);
            throw new Refusal(502, 'OLT', 'The OLT did not answer. Try again in a moment, or tell SA(HAL).');
        }
    }

    async function unregistered(olt) {
        const { onus, raw } = await ask(olt, 'Reading the new ONUs', () => oltSsh.getUncfg(olt));
        if (raw) throw new Refusal(502, 'OLT', 'The answer of the OLT was not understood. Tell SA(HAL).');
        return onus;
    }

    /** The ONUs that wait for registration; those on the PON port of the client's ODP first. */
    async function search(customerId) {
        const { c, olt } = await ready(customerId);
        const onus = await unregistered(olt);
        const { rows } = c.odp_id == null ? { rows: [] }
            : await pool.query('SELECT onu_index FROM onus WHERE olt_id = $1 AND odp_id = $2', [olt.id, c.odp_id]);
        const pons = new Set();
        for (const r of rows) try { const at = cli.parseOnuIndex(r.onu_index); pons.add(`${at.slot}/${at.pon}`); } catch { /* not a ZTE index */ }
        return onus
            .map(o => ({ serial: o.serial.toUpperCase(), vendor: TEMPLATES[templateForSerial(o.serial)]?.vendor ?? null, likely: pons.has(`${o.slot}/${o.pon}`) }))
            .sort((a, b) => b.likely - a.likely || a.serial.localeCompare(b.serial));
    }

    // One registration at a time per OLT: two teams must not get the same free number.
    const queue = new Map();
    function inTurn(oltId, fn) {
        const run = (queue.get(oltId) ?? Promise.resolve()).then(fn);
        const settled = run.catch(() => {});
        queue.set(oltId, settled);
        settled.then(() => { if (queue.get(oltId) === settled) queue.delete(oltId); });
        return run;
    }

    /** Registers the ONU `serial` for the client of the job and links it to them. */
    async function register(job, serial, session) {
        const first = await ready(job.customerId);
        return inTurn(first.olt.id, async () => {
            const { c, olt, profile } = await ready(job.customerId);
            const at = (await unregistered(olt)).find(o => o.serial.toUpperCase() === serial);
            if (!at) throw new Refusal(409, 'NOT_FOUND', 'The OLT does not see this ONU any more. Check the cable and search again.');

            const template = templateForSerial(serial) ?? 'pppoe-manual';
            const byOlt = TEMPLATES[template].capabilities.pppoe;       // the OLT gives the ONU its login
            if (byOlt && (!c.pppoe_login || !c.pppoe_secret)) throw new Refusal(409, 'NO_PPPOE', 'The PPPoE login of this client is missing. Ask SA(HAL) to add it.');
            if (byOlt && !profile.vlanProfile) throw new Refusal(409, 'NO_VLAN_PROFILE', 'The registration profile has no VLAN profile, which a ZTE ONU needs. Tell SA(HAL).');

            const port = await ask(olt, 'Reading the PON port', () => oltSsh.getPonOnus(olt, at.slot, at.pon));
            if (port.raw) throw new Refusal(502, 'OLT', 'The answer of the OLT was not understood. Tell SA(HAL).');
            // A number that another client record still points at is not free either.
            const { rows } = await pool.query('SELECT onu_index FROM ftth_customers WHERE olt_id = $1 AND onu_index IS NOT NULL', [olt.id]);
            const kept = new Set(rows.map(r => String(r.onu_index)));
            const used = new Set(port.usedIds);
            let onuId = 1;
            while (onuId <= 128 && (used.has(onuId) || kept.has(cli.onuIndexOf(at.slot, at.pon, onuId)))) onuId++;
            if (onuId > 128) throw new Refusal(409, 'PON_FULL', 'The PON port has no free place for another ONU. Tell SA(HAL).');

            const form = {
                slot: at.slot, pon: at.pon, onuId, serial, template, name: onuName(c), description: onuDescription(c),
                onuType: profile.onuType, tcontProfile: profile.tcontProfile, downProfile: profile.downProfile, vlan: profile.vlan,
                ...(byOlt ? { pppoeUsername: c.pppoe_login, pppoePassword: decrypt(c.pppoe_secret), vlanProfile: profile.vlanProfile } : { lanPort: profile.lanPort })
            };
            const done = await ask(olt, 'Registering an ONU', () => oltSsh.registerOnuTemplate(olt, form, { dryRun: false, actor: session.username, trustedReplay: true }));
            if (!['success', 'applied_unsaved'].includes(done.result?.status)) {
                const why = done.preflight?.errors?.join('; ') || done.validation?.message || done.result?.failure?.error || 'unknown reason';
                logger.warn('INSTALL', `ONU ${serial} was not registered on ${olt.name}: ${why}`);
                const refused = new Refusal(409, 'REFUSED', done.result?.status === 'rollback_failed'
                    ? 'The OLT stopped in the middle of the registration. Do not try again: tell SA(HAL).'
                    : 'The OLT did not accept the registration. Nothing was changed. Tell SA(HAL).');
                refused.reason = why;
                throw refused;
            }

            const onuIndex = done.onuIndex;
            let linked = true;
            try {
                await assets.withOltWrite(olt.id, { oltExists }, async (db, tx) => {
                    // What an older ONU left under this number does not belong to the new one.
                    await db.query('DELETE FROM onus WHERE olt_id = $1 AND onu_index = $2', [olt.id, onuIndex]);
                    await db.query('INSERT INTO onus (olt_id, onu_index) VALUES ($1, $2)', [olt.id, onuIndex]);
                    await db.query(
                        `UPDATE ftth_customers SET onu_index = $2, onu_serial_snapshot = $3, onu_bound_at = now(), installed_on = COALESCE(installed_on, CURRENT_DATE), installation_status = 'active',
                                service_status = CASE WHEN service_status = 'not_started' THEN 'active' ELSE service_status END, updated_at = now() WHERE id = $1`, [c.id, onuIndex, serial]);
                    await tx.audit({ session, action: 'BIND_CUSTOMER_ONU', targetType: 'customer', targetId: c.id, detail: { oltId: olt.id, code: c.customer_code, onuIndex, serial, jobId: job.id } });
                });
                await settleClientAlerts();
            } catch (err) {
                linked = false;
                logger.error('INSTALL', `ONU ${serial} (${onuIndex}) is registered on ${olt.name} but was not linked to client ${c.customer_code}: ${err.message}`);
            }
            await pool.query('UPDATE jobs SET onu_serial = $2, onu_registered_at = now(), onu_registered_by = $3, updated_at = now() WHERE id = $1', [job.id, serial, session.username])
                .catch(err => logger.error('INSTALL', `Job ${job.id}: ${err.message}`));
            return { serial, linked, manualLogin: !byOlt, oltName: olt.name, onuIndex };
        });
    }

    return { status, search, register };
}

module.exports = { createInstallationService, onuName, onuDescription };
