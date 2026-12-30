// FTTH Map marker HTML (used inside L.divIcon). Plain strings, no DOM.
import { esc } from '../../utils/ui.js';

// Distribution-box glyph for an ODP.
const ODP_GLYPH = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 4v4M15 4v4M8 13h8M8 16.5h8"/></svg>`;

// ODP marker. The body is always neutral (an ODP is passive). The small
// badge shows the worst state of the ONUs linked to it (derived), with the
// number of ONUs that are down when there are any.
export function odpMarkerHtml(odp, { selected = false } = {}) {
    const badge = odp.derived === 'empty'
        ? ''
        : `<span class="ftth-badge is-${odp.derived}">${odp.counts.down > 0 ? odp.counts.down : ''}</span>`;
    return `
        <div class="ftth-marker is-odp${selected ? ' is-selected' : ''}" data-odp="${odp.id}">
            <span class="ftth-marker-body">${ODP_GLYPH}</span>
            ${badge}
            <span class="ftth-marker-label">${esc(odp.name)}</span>
        </div>`;
}

// Cluster bubble: count of ODPs, ringed with the worst derived state inside.
export function clusterHtml(count, worst) {
    return `<div class="ftth-cluster is-${worst}"><span>${count}</span></div>`;
}

export const HEALTH_DOT = (health) => `<span class="ftth-dot is-${esc(health)}"></span>`;

// ---------------------------------------------------------------- phase 2B-2
// OTB (fibre termination rack), ODC (street cabinet) and customer markers.
// Shapes differ from the ODP square so the kinds can be told apart without
// colour; their colour is the record's status, never a live state.
const OTB_GLYPH = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h10M7 17h6"/></svg>`;
const ODC_GLYPH = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12v18H6z"/><path d="M12 7v10M9 10l3-3 3 3"/></svg>`;
const HOME_GLYPH = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11l8-7 8 7"/><path d="M6 10v10h12V10"/></svg>`;

const assetMarker = (kind, glyph, item, label, { selected = false, tone = '' } = {}) => `
    <div class="ftth-marker is-${kind}${selected ? ' is-selected' : ''}${tone ? ` tone-${esc(tone)}` : ''}" data-${kind.split(' ')[0]}="${esc(item.id)}">
        <span class="ftth-marker-body">${glyph}</span>
        <span class="ftth-marker-label">${esc(label)}</span>
    </div>`;

export const otbMarkerHtml = (otb, opts = {}) => assetMarker('otb', OTB_GLYPH, otb, otb.code, { ...opts, tone: otb.status });
export const odcMarkerHtml = (odc, opts = {}) => assetMarker('odc', ODC_GLYPH, odc, odc.code, { ...opts, tone: odc.status });
export const customerMarkerHtml = (c, opts = {}) => assetMarker('customer', HOME_GLYPH, c, c.customerCode, { ...opts, tone: c.serviceStatus });

// Closure, server, pole, cable slack, other.
const g = (body, size = 13) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const POINT_GLYPHS = {
    closure: g('<rect x="7" y="4" width="10" height="16" rx="5"/><path d="M7 12h10"/>'),
    pop: g('<rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="16" height="7" rx="1.5"/><path d="M8 7.5h.01M8 16.5h.01"/>'),
    slack: g('<path d="M4 12a5 5 0 1 1 8 4 5 5 0 1 1 8-4"/>', 10),
    other: g('<path d="M12 4l8 8-8 8-8-8z"/>'),
    pole: ''
};
export const pointMarkerHtml = (p, opts = {}) => assetMarker(`point is-${esc(p.kind)}`, POINT_GLYPHS[p.kind] ?? '', p, p.name, opts);

// Nearest-ODP candidate ring (drawn over the ODP marker while searching).
export const candidateMarkerHtml = (c, { chosen = false } = {}) => `
    <div class="ftth-candidate is-${esc(c.capacity)}${chosen ? ' is-chosen' : ''}"><span>${esc(c.rank)}</span></div>`;
