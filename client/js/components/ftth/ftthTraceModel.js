// FTTH phase 2B-3a: pure helpers for the customer trace and the CSV export
// menu (no DOM, no network; tested in test/ftth-db/ui-2b3a.test.mjs).
//
// The trace comes from GET /api/ftth/customers/:id/trace. This module only
// formats it. Lines on the map are LOGICAL links between recorded records,
// drawn as straight dashed lines: they are not cable routes.

export const HOP_LABEL = { customer: 'Customer', onu: 'ONU', odp: 'ODP', odc: 'ODC', otb: 'OTB', olt: 'OLT' };
export const HOP_ICON = { customer: 'user', onu: 'onu', odp: 'pin', odc: 'archive', otb: 'server', olt: 'olt' };

// editorOnly: the server refuses it (403) unless the user may edit the
// topology (admin, SA(HAL), lead-technician); the menu only mirrors that.
export const EXPORT_KINDS = [
    { kind: 'customer', label: 'Customers', needs2b: true, editorOnly: true },
    { kind: 'odp', label: 'ODPs', needs2b: false },
    { kind: 'odc', label: 'ODCs', needs2b: true },
    { kind: 'otb', label: 'OTBs', needs2b: true },
];

// Menu state of one export kind: { disabled, note }.
export function exportItemState(k, { installed, canEdit }) {
    if (k.needs2b && !installed) return { disabled: true, note: 'Not enabled on this server' };
    if (k.editorOnly && !canEdit) return { disabled: true, note: 'Admin, SA(HAL) or lead-technician only' };
    return { disabled: false, note: 'CSV (UTF-8)' };
}

export function exportUrl(oltId, kind) {
    return `/api/ftth/olts/${encodeURIComponent(oltId)}/export?kind=${encodeURIComponent(kind)}`;
}

// File name from a Content-Disposition header; a safe fallback otherwise.
export function downloadName(disposition, fallback) {
    const m = /filename="([^"]+)"/.exec(disposition || '');
    const name = m ? m[1] : fallback;
    return String(name).replace(/[^A-Za-z0-9._-]+/g, '_');
}

// Main line of a hop.
export function hopTitle(h) {
    if (h.state !== 'linked') return 'Not linked';
    switch (h.kind) {
        case 'customer': return h.code;
        case 'onu': return h.name ? `${h.onuIndex} · ${h.name}` : h.onuIndex;
        case 'odp': return h.name;
        case 'odc':
        case 'otb': return h.code;
        case 'olt': return h.name;
        default: return '';
    }
}

// Second line of a hop (plain text).
export function hopSub(h) {
    if (h.state !== 'linked') return h.reason || 'This link is not recorded.';
    switch (h.kind) {
        case 'customer': return h.name;
        case 'onu': return serialText(h);
        case 'odp': {
            const port = h.source === 'onu' ? 'via ONU link (no port recorded)' : h.port != null ? `port ${h.port}` : 'no port recorded';
            const cap = h.splitterPorts != null ? `${h.usedPorts}/${h.splitterPorts} used` : `${h.usedPorts} used · size unknown`;
            return `${h.areaName} · ${port} · ${cap}`;
        }
        case 'odc':
        case 'otb': return h.name;
        case 'olt': return ponText(h.pon);
        default: return '';
    }
}

export function serialText(h) {
    switch (h.serialCheck) {
        case 'match': return `Serial ${h.serial} (same as when bound)`;
        case 'changed': return `Serial now ${h.serial}, was ${h.serialSnapshot}`;
        case 'no_snapshot': return h.serial ? `Serial ${h.serial} (no serial recorded when bound)` : 'No serial recorded when bound';
        case 'not_reported': return 'Serial not reported by the last poll';
        case 'not_in_poll': return 'Not in the current poll: serial and status not available';
        default: return '';
    }
}

export function ponText(pon) {
    if (!pon) return 'PON not available';
    switch (pon.state) {
        case 'polled': return `PON ${pon.label}${pon.onuId != null ? ` · ONU ID ${pon.onuId}` : ''}${pon.fresh ? '' : ' (last known)'}`;
        case 'not_in_poll': return 'PON not available: the ONU is not in the current poll';
        case 'not_reported': return 'PON not reported by the last poll';
        case 'no_onu': return 'PON unknown: no ONU is bound';
        default: return 'PON not available';
    }
}

// Logical lines between consecutive LOCATED hops of the chain. A linked hop
// without a recorded position is passed over. A "not linked" ODP, ODC or OTB
// breaks the chain, so no line ever suggests a link that is not recorded.
// The ONU is the exception: it is not between the customer and the ODP in
// the records (the customer holds its own odp_id; an ODP reached through the
// ONU means the ONU is linked), so a missing ONU does not break the line.
export function traceSegments(trace) {
    const segs = [];
    let prev = null;
    for (const [i, h] of (trace?.hops ?? []).entries()) {
        if (h.state !== 'linked') { if (h.kind !== 'onu') prev = null; continue; }
        if (!h.hasLocation) continue;
        if (prev) segs.push({ from: prev.i, to: i, latlngs: [[prev.h.latitude, prev.h.longitude], [h.latitude, h.longitude]] });
        prev = { h, i };
    }
    return segs;
}

export function locatedHops(trace) {
    return (trace?.hops ?? []).map((h, i) => ({ h, i })).filter(x => x.h.state === 'linked' && x.h.hasLocation);
}

export function traceSummary(trace) {
    const n = trace?.hops?.length ?? 0;
    const linked = (trace?.hops ?? []).filter(h => h.state === 'linked').length;
    return trace?.complete ? `Complete chain (${linked}/${n})` : `${linked} of ${n} links recorded`;
}
