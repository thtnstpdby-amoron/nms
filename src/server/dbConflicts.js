// Turns database refusals (FTTH 2B rev1 triggers, foreign keys, lock
// conflicts) into answers an operator can act on.
//
// Response body, always the same shape:
//   { error: <sentence for the operator>, code: <STABLE_CODE>,
//     retryable?: true, details?: { ...facts used in the sentence } }
// `error` stays the first field so existing clients that only read
// body.error keep working. Nothing from the database error itself (message,
// detail, SQL, constraint or table names, stack) is ever copied into the
// response: sentences are built from our own templates and from values we
// read back ourselves.
'use strict';

const topologyService = require('../services/topologyService.js');

const RETRY_CODES = new Set(['40P01', '40001', '55P03']);   // deadlock, serialization failure, lock not available

const q = (s) => `“${s}”`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function retry() {
    return {
        status: 503,
        headers: { 'Retry-After': '1' },
        body: {
            error: 'Another change to the same ODP was being saved at the same moment, so this one was stopped. Nothing was changed. Please try again.',
            code: 'RETRY',
            retryable: true,
        },
    };
}

async function odpFacts(odpId) {
    if (odpId == null) return null;
    const u = await topologyService.getOdpUsage(odpId).catch(() => null);
    return u ? { odpId: u.id, odpName: u.name, splitterPorts: u.splitter_ports, usedPorts: u.used_ports } : null;
}

// ctx.op: 'assign' | 'bulk-assign' | 'splitter' | 'delete-odp' | 'delete-area' | 'unbind'
async function describeDbError(err, ctx = {}) {
    if (!err || typeof err !== 'object') return null;
    if (RETRY_CODES.has(err.code)) return retry();

    const c = err.constraint || '';

    if (c === 'ftth_odp_capacity') {
        const f = await odpFacts(ctx.odpId);
        const where = f ? `ODP ${q(f.odpName)}` : 'This ODP';
        const usage = f && f.splitterPorts != null ? ` (${f.usedPorts} of ${f.splitterPorts} ports in use, counting customers and ONUs)` : '';
        if (ctx.op === 'unbind') {
            return {
                status: 409,
                body: {
                    error: `The ONU can't be unbound: ${where} is full${usage}. After unbinding, the customer and the ONU would each need a port. `
                        + 'First remove the ONU from this ODP in Topology, or free another port, then unbind again. Nothing was changed.',
                    code: 'UNBIND_EXCEEDS_CAPACITY',
                    details: f,
                },
            };
        }
        const extra = ctx.op === 'bulk-assign' && ctx.count ? ` None of the ${plural(ctx.count, 'ONU')} were assigned.` : ' Nothing was changed.';
        return {
            status: 409,
            body: {
                error: `${where} is full${usage}. Remove an ONU or a customer from it, or choose another ODP.${extra}`,
                code: 'ODP_FULL',
                details: f,
            },
        };
    }

    if (c === 'uq_ftth_customers_odp_port') {
        return { status: 409, body: { error: 'That port on the ODP is already used by another customer. Choose a free port. Nothing was changed.', code: 'PORT_TAKEN' } };
    }
    if (c === 'ftth_customers_port_in_range') {
        const f = await odpFacts(ctx.odpId);
        const size = f?.splitterPorts != null ? ` (1:${f.splitterPorts})` : '';
        return { status: 409, body: { error: `That port number does not exist on this ODP's splitter${size}. Choose a port within the splitter size. Nothing was changed.`, code: 'PORT_OUT_OF_RANGE', details: f } };
    }

    if (c === 'ftth_customer_onu_odp_conflict') {
        const bindings = await topologyService.listOnuBindings(ctx.oltId, ctx.onuIndexes || []).catch(() => []);
        const target = ctx.odpId != null ? await odpFacts(ctx.odpId) : null;
        const clash = bindings.filter(b => b.odpId != null && String(b.odpId) !== String(ctx.odpId));
        const first = clash[0];
        const sentence = first
            ? `ONU ${first.onuIndex} is bound to customer ${first.code} (${first.name}) on ODP ${q(first.odpName)}, so it can't be linked to ${target ? `ODP ${q(target.odpName)}` : 'another ODP'}.`
            : 'An ONU here is bound to a customer on a different ODP, so it can\'t be linked to this one.';
        return {
            status: 409,
            body: {
                error: `${sentence} Move the customer to the new ODP first, or keep the ONU on the customer's ODP.`
                    + (ctx.op === 'bulk-assign' ? ' None of the selected ONUs were assigned.' : ' Nothing was changed.'),
                code: 'ODP_CONFLICT',
                details: { conflicts: clash.map(b => ({ onuIndex: b.onuIndex, customerCode: b.code, customerName: b.name, customerOdpId: b.odpId, customerOdpName: b.odpName })), targetOdp: target },
            },
        };
    }

    if (c === 'odps_splitter_below_used') {
        const f = await odpFacts(ctx.odpId);
        return {
            status: 409,
            body: {
                error: `Can't set the splitter to 1:${ctx.requestedSplitter}: ${f ? f.usedPorts : 'more'} ports are in use on this ODP (customers and ONUs). Move some off first. Nothing was changed.`,
                code: 'SPLITTER_BELOW_USED',
                details: f && { ...f, requestedSplitter: ctx.requestedSplitter },
            },
        };
    }
    if (c === 'odps_splitter_port_out_of_range') {
        const top = await topologyService.getHighestCustomerPort(ctx.odpId).catch(() => null);
        return {
            status: 409,
            body: {
                error: top
                    ? `Can't set the splitter to 1:${ctx.requestedSplitter}: customer ${top.code} (${top.name}) is on port ${top.port}. Move that customer to port ${ctx.requestedSplitter} or lower first. Nothing was changed.`
                    : `Can't set the splitter to 1:${ctx.requestedSplitter}: a customer is on a higher port. Move that customer first. Nothing was changed.`,
                code: 'SPLITTER_BELOW_CUSTOMER_PORT',
                details: { requestedSplitter: ctx.requestedSplitter, customer: top },
            },
        };
    }

    if (err.code === '23503' && c === 'ftth_customers_odp_id_fkey') {
        const scope = ctx.op === 'delete-area' ? { areaId: ctx.areaId } : { odpId: ctx.odpId };
        const list = await topologyService.listCustomersBlocking(scope).catch(() => ({ total: 0, customers: [] }));
        const what = ctx.op === 'delete-area' ? 'This area has ODPs that still have' : 'This ODP still has';
        return {
            status: 409,
            body: {
                error: `${what} ${plural(list.total || 1, 'customer')}. Move the customers to another ODP or remove them first. Nothing was deleted.`,
                code: 'HAS_CUSTOMERS',
                details: list,
            },
        };
    }
    if (err.code === '23503') {
        return { status: 409, body: { error: 'Other records still depend on this item. Unlink them first. Nothing was changed.', code: 'HAS_DEPENDENTS' } };
    }

    if (c === 'ftth_customers_odp_same_olt' || c === 'odps_odc_same_olt') {
        return { status: 409, body: { error: 'The ODP and the linked equipment or customers belong to different OLTs. Nothing was changed.', code: 'WRONG_OLT' } };
    }

    return null;    // unknown: the caller answers 500 with its own generic message
}

// Send a described error; returns false when the error is not one we know.
async function sendDbError(res, err, ctx) {
    const mapped = await describeDbError(err, ctx);
    if (!mapped) return false;
    if (mapped.headers) res.set(mapped.headers);
    res.status(mapped.status).json(mapped.body);
    return true;
}

module.exports = { describeDbError, sendDbError, RETRY_CODES };
