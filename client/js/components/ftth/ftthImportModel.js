// FTTH phase 2B-3c: pure helpers for the CSV import dialog (no DOM, no
// network; tested in test/ftth-db/ui-2b3c.test.mjs). The server decides what
// is valid; the texts here only describe it.

// In the order a new network is filled: each kind refers to the ones above it.
export const IMPORT_KINDS = [
    { kind: 'otb', one: 'OTB', many: 'OTBs', required: ['code', 'name'], hint: 'No other records needed.' },
    { kind: 'odc', one: 'ODC', many: 'ODCs', required: ['code', 'name'], hint: 'OTBs named in otb_code must exist.' },
    { kind: 'odp', one: 'ODP', many: 'ODPs', required: ['area', 'name'], hint: 'Areas (Topology page) and ODCs named in odc_code must exist.' },
    { kind: 'customer', one: 'customer', many: 'customers', required: ['customer_code', 'name'], hint: 'ODPs (odp_area + odp_name) and ONUs (onu_index) must exist.' },
];

export const MAX_BYTES = 2 * 1024 * 1024;

const meta = (kind) => IMPORT_KINDS.find(k => k.kind === kind);
export const countText = (kind, n) => `${n} ${n === 1 ? meta(kind).one : meta(kind).many}`;

const base = (oltId) => `/api/ftth/olts/${encodeURIComponent(oltId)}/import`;
export const templateUrl = (oltId, kind) => `${base(oltId)}/template?kind=${encodeURIComponent(kind)}`;
export const previewUrl = (oltId, kind, fileName) => `${base(oltId)}/preview?kind=${encodeURIComponent(kind)}&file=${encodeURIComponent(String(fileName || '').slice(0, 120))}`;
export const commitUrl = (oltId) => `${base(oltId)}/commit`;
export const discardUrl = (oltId) => `${base(oltId)}/discard`;

// Checked in the browser only to save a pointless upload.
export function fileProblem(file) {
    if (!file) return 'Choose a CSV file first.';
    if (file.size === 0) return 'The file is empty.';
    if (file.size > MAX_BYTES) return 'The file is larger than 2 MB. Split it into smaller files.';
    if (/\.xlsx?$/i.test(file.name)) return 'This is an Excel workbook. Save the sheet as “CSV UTF-8” first.';
    return null;
}

// What the result screen says about a preview answer.
export function previewVerdict(p) {
    const { rows, invalid } = p.summary;
    if (!invalid) return { ok: true, title: `All ${rows} row${rows === 1 ? '' : 's'} can be imported`, text: 'Nothing has been saved yet.' };
    return {
        ok: false,
        title: `${invalid} of ${rows} row${rows === 1 ? '' : 's'} ${invalid === 1 ? 'has' : 'have'} a problem`,
        text: 'Nothing has been saved. An import is all or nothing: correct the file and check it again.',
    };
}

export const listedNote = (shown, total, what) => (total > shown ? `Showing the first ${shown} of ${total} ${what}.` : '');
