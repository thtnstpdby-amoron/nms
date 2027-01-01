// Explains refusals of FTTH asset writes (OTB, ODC, customer) to the
// operator. Same contract as dbConflicts.js:
//   { error: <sentence>, code: <STABLE_CODE>, retryable?, details? }
// Sentences come from our own templates and from values read back from the
// database; nothing of the database error itself is copied into a response.
// Errors that are not specific to assets (capacity, retry, splitter, port
// range, ...) are passed on to describeDbError().
'use strict';

const { pool } = require('../db/pool.js');
const { describeDbError } = require('./dbConflicts.js');
const { FtthRefusal, listOdcsOfOtb, listOdpsOfOdc } = require('../services/ftthAssetService.js');

const q = (s) => `“${s}”`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const one = async (sql, params) => (await pool.query(sql, params).catch(() => ({ rows: [] }))).rows[0] ?? null;

// ctx: { kind: 'otb'|'odc'|'customer', op: 'create'|'update'|'delete'|'unbind'|'customer',
//        id, code, oltId, odpId, onuIndex, onuOdpId, port, customerCode }
async function describeFtthError(err, ctx = {}) {
    if (err instanceof FtthRefusal) {
        return { status: err.status, body: { error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) } };
    }
    if (!err || typeof err !== 'object') return null;
    const c = err.constraint || '';

    // ---- unique codes
    if (err.code === '23505') {
        if (c === 'ftth_otbs_olt_code_key') return { status: 409, body: { error: `An OTB with code ${q(ctx.code)} already exists on this OLT. Use another code. Nothing was saved.`, code: 'CODE_TAKEN' } };
        if (c === 'ftth_odcs_olt_code_key') return { status: 409, body: { error: `An ODC with code ${q(ctx.code)} already exists on this OLT. Use another code. Nothing was saved.`, code: 'CODE_TAKEN' } };
        if (c === 'uq_ftth_otbs_free_code' || c === 'uq_ftth_odcs_free_code') return { status: 409, body: { error: `${c.includes('otbs') ? 'An OTB' : 'An ODC'} with code ${q(ctx.code)} and without an OLT already exists. Use another code. Nothing was saved.`, code: 'CODE_TAKEN' } };
        if (c === 'ftth_customers_code_key') return { status: 409, body: { error: `Customer code ${q(ctx.customerCode)} is already in use. Customer codes are unique across all OLTs. Nothing was saved.`, code: 'CODE_TAKEN' } };
        if (c === 'uq_ftth_customers_odp_port') {
            const holder = await one(
                `SELECT c.customer_code, c.name, d.name AS odp_name FROM ftth_customers c JOIN odps d ON d.id = c.odp_id WHERE c.odp_id = $1 AND c.odp_port = $2`,
                [ctx.odpId, ctx.port]);
            return {
                status: 409,
                body: {
                    error: holder
                        ? `Port ${ctx.port} on ODP ${q(holder.odp_name)} is already used by customer ${holder.customer_code} (${holder.name}). Choose a free port. Nothing was saved.`
                        : 'That port on the ODP is already used by another customer. Choose a free port. Nothing was saved.',
                    code: 'PORT_TAKEN',
                    details: holder ? { odpId: ctx.odpId, port: ctx.port, customerCode: holder.customer_code, customerName: holder.name } : undefined,
                },
            };
        }
        if (c === 'uq_ftth_customers_onu') {
            const holder = await one(`SELECT customer_code, name FROM ftth_customers WHERE olt_id = $1 AND onu_index = $2`, [ctx.oltId, ctx.onuIndex]);
            return {
                status: 409,
                body: {
                    error: holder
                        ? `ONU ${ctx.onuIndex} is already bound to customer ${holder.customer_code} (${holder.name}). Unbind it there first, or choose another ONU. Nothing was saved.`
                        : `ONU ${ctx.onuIndex} is already bound to another customer. Nothing was saved.`,
                    code: 'ONU_TAKEN',
                    details: holder ? { onuIndex: ctx.onuIndex, customerCode: holder.customer_code, customerName: holder.name } : undefined,
                },
            };
        }
    }

    // ---- cables and cores
    const says = {
        uq_ftth_cores_port: ['PORT_TAKEN', 'That port is used by another core already. Choose a free port. Nothing was saved.'],
        uq_odps_odc_port: ['PORT_TAKEN', 'That port of the ODC is used by another ODP. Choose a free port. Nothing was saved.'],
        uq_odps_parent_port: ['PORT_TAKEN', 'That port is used by another ODP. Choose a free port. Nothing was saved.'],
        ftth_feed_port_taken: ['PORT_TAKEN', 'That port is used by a client. Choose a free port. Nothing was saved.'],
        uq_ftth_cores_to: ['CORE_IN_USE', 'Another core goes there already. Take that one off first. Nothing was saved.'],
        uq_ftth_cores_joint: ['CORE_IN_USE', 'That core is joined to another one already. Nothing was saved.'],
        ftth_cores_number_key: ['NUMBER_TAKEN', 'This cable has a core with that number already. Nothing was saved.'],
        ftth_cores_in_use: ['CORES_IN_USE', 'More cores of this cable are in use than that. Free some cores first. Nothing was saved.'],
        ftth_odp_loop: ['LOOP', 'This ODP would get its light from itself. Choose another ODP or ODC. Nothing was saved.'],
    }[c];
    if (says) return { status: 409, body: { error: says[1], code: says[0] } };

    // ---- deletes refused by RESTRICT, or a parent that vanished
    if (['23503', '23001'].includes(err.code)) {
        if (c === 'ftth_odcs_otb_fkey' && ctx.op === 'delete') {
            const list = await listOdcsOfOtb(ctx.id).catch(() => ({ total: 0, odcs: [] }));
            return {
                status: 409,
                body: {
                    error: `This OTB still has ${plural(list.total || 1, 'ODC')} linked to it. Link the ODCs to another OTB, or remove the link, first. Nothing was deleted.`,
                    code: 'HAS_ODCS',
                    details: list,
                },
            };
        }
        if (c === 'ftth_odcs_otb_fkey') return { status: 400, body: { error: 'The selected OTB does not exist. Nothing was saved.', code: 'OTB_NOT_FOUND', details: { field: 'otbId' } } };
        if (c === 'odps_odc_id_fkey' && ctx.op === 'delete') {
            const list = await listOdpsOfOdc(ctx.id).catch(() => ({ total: 0, odps: [] }));
            return {
                status: 409,
                body: {
                    error: `This ODC still has ${plural(list.total || 1, 'ODP')} linked to it. Link the ODPs to another ODC, or remove the link in the ODP, first. Nothing was deleted.`,
                    code: 'HAS_ODPS',
                    details: list,
                },
            };
        }
        if (c === 'odps_odc_id_fkey') return { status: 400, body: { error: 'The selected ODC does not exist. Nothing was saved.', code: 'ODC_NOT_FOUND', details: { field: 'odcId' } } };
        if (c.endsWith('_area_id_fkey')) return { status: 400, body: { error: 'The selected area does not exist. Nothing was saved.', code: 'AREA_NOT_FOUND', details: { field: 'areaId' } } };
        if (c === 'ftth_customers_onu_fkey') return { status: 400, body: { error: `ONU ${ctx.onuIndex} is not in the ONU list of this OLT. Choose an ONU from the list. Nothing was saved.`, code: 'ONU_NOT_FOUND', details: { field: 'onuIndex' } } };
        if (c === 'ftth_customers_odp_id_fkey') return { status: 400, body: { error: 'The selected ODP does not exist. Nothing was saved.', code: 'ODP_NOT_FOUND', details: { field: 'odpId' } } };
    }

    // ---- customer and its ONU on different ODPs (from the customer side)
    // ---- value checks the form should have caught
    if (c === 'ftth_otbs_cores_le_capacity') return { status: 400, body: { error: 'Cores used cannot be more than the core capacity. Nothing was saved.', code: 'INVALID', details: { field: 'coresUsed' } } };
    if (err.code === '23514' && /_coord_(pair|valid)$/.test(c)) return { status: 400, body: { error: 'The location is not valid. Enter both latitude and longitude, or leave both empty. Nothing was saved.', code: 'INVALID', details: { field: 'latitude' } } };
    if (c === 'ftth_customers_port_needs_odp') return { status: 400, body: { error: 'Choose an ODP before choosing a port. Nothing was saved.', code: 'INVALID', details: { field: 'odpId' } } };

    // ---- shared: capacity (ODP_FULL / UNBIND_EXCEEDS_CAPACITY), port range, retry, wrong OLT
    const shared = await describeDbError(err, { op: ctx.op === 'unbind' ? 'unbind' : 'assign', odpId: ctx.odpId, oltId: ctx.oltId, onuIndexes: ctx.onuIndex ? [ctx.onuIndex] : [] });
    if (shared) {
        if (shared.body.code === 'ODP_FULL' && ctx.kind === 'customer') {
            shared.body.error = shared.body.error.replace('Remove an ONU or a customer from it, or choose another ODP.', 'Choose another ODP, or free a port on this one first.');
        }
        return shared;
    }
    if (err.code === '23514') return { status: 400, body: { error: 'Some values are not valid. Check the form and try again. Nothing was saved.', code: 'INVALID' } };
    return null;
}

async function sendFtthError(res, err, ctx) {
    const mapped = await describeFtthError(err, ctx);
    if (!mapped) return null;
    if (mapped.headers) res.set(mapped.headers);
    if (mapped.body.details === undefined) delete mapped.body.details;
    res.status(mapped.status).json(mapped.body);
    return mapped;
}

module.exports = { describeFtthError, sendFtthError };
