// Import of a map file (.kmz / .kml) from Google Earth. The server reads the
// file and tells what it found; nothing is saved before the last button. The
// file itself is sent once, later steps use the token of the preview.
import { icon, esc, toast, openDialog } from '../../utils/ui.js';
import { POINT_KINDS } from './ftthAssetModel.js';

const URL = '/api/ftth/import-map';
const KIND_LABEL = {
    odp: 'ODP', odc: 'ODC', odpd: 'ODPD', otb: 'OTB',
    ...Object.fromEntries(Object.entries(POINT_KINDS).map(([k, m]) => [k, m.label])), cable: 'Cable'
};

async function request(path, options = {}) {
    let res;
    try { res = await fetch(URL + path, { method: 'POST', credentials: 'same-origin', ...options }); }
    catch { return { ok: false, error: 'The server could not be reached. Nothing was saved.' }; }
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body, error: body.error || `The server answered ${res.status}. Nothing was saved.` };
}
const send = (path, body) => request(path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const note = (tone, iconName, html) => `<div class="ftth-note is-${tone}" role="status">${icon(iconName, { size: 15 })}<span>${html}</span></div>`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** pops: the POP areas this user can choose. */
export function openMapFileDialog({ onImported, pops = [], mustChoose = false }) {
    let preview = null;
    let options = null;
    let busy = false;
    let seq = 0;
    const dlg = openDialog({
        title: 'Import map file', description: 'KMZ or KML from Google Earth. New boxes get no OLT: the clients you put on them decide that.',
        iconName: 'upload', width: 820, body: '<div data-role="step"></div>', footer: '<span></span>',
        onClose: () => { if (preview && !busy) send('/discard', { token: preview.token }); }
    });
    const step = dlg.body.querySelector('[data-role="step"]');

    function setBusy(on, label) {
        busy = on;
        dlg.el.querySelectorAll('.modal-footer .btn').forEach(b => { b.disabled = on; });
        if (on && label) dlg.footer.querySelector('.btn-primary').textContent = label;
    }

    /* ------------------------------------------------------------ file */
    function chooseStep(problem = '') {
        preview = null;
        step.innerHTML = `
            ${problem ? note('danger', 'alertCircle', esc(problem)) : ''}
            <label class="ftth-import-field"><span>File (.kmz or .kml, up to 20 MB)</span>
                <input type="file" class="input-field" data-role="file" accept=".kmz,.kml,application/vnd.google-earth.kmz,application/vnd.google-earth.kml+xml"></label>
            <p class="text-small text-muted">You see what is in the file first. Nothing is saved before you confirm.</p>`;
        dlg.footer.innerHTML = `<button type="button" class="btn" data-act="close">Cancel</button><button type="button" class="btn btn-primary" data-act="check">Check file</button>`;
    }

    async function check() {
        const file = step.querySelector('[data-role="file"]').files[0];
        if (!file) return chooseStep('Choose a file first.');
        if (file.size > 20 * 1024 * 1024) return chooseStep('The file is larger than 20 MB.');
        setBusy(true, 'Reading…');
        const r = await request(`/preview?file=${encodeURIComponent(file.name)}`, { headers: { 'Content-Type': 'application/vnd.google-earth.kmz' }, body: file });
        setBusy(false);
        if (!r.ok) return chooseStep(r.error);
        preview = r.body;
        options = { ...preview.defaults, kinds: {}, types: {} };
        // The list of guessed types stays as it was found, also when a type is changed.
        preview.guessed = preview.rows.filter(x => x.guessed && !x.line);
        confirmStep();
    }

    /* ------------------------------------------------------------ what is in it */
    const total = () => Object.values(preview.kinds).reduce((s, k) => s + k.create + k.update, 0);

    function summaryHtml() {
        const rows = Object.entries(preview.kinds).filter(([, k]) => k.found);
        const c = preview.cables;
        const l = preview.links;
        return `
            <table class="data-table mapfile-table">
                <thead><tr><th>Import</th><th class="num">In the file</th><th class="num">New</th><th class="num">Already here</th></tr></thead>
                <tbody>${rows.map(([k, n]) => `<tr><td><label><input type="checkbox" data-kind="${k}" ${options.kinds[k] === false ? '' : 'checked'}> ${esc(KIND_LABEL[k])}</label></td>
                    <td class="num">${n.found}</td><td class="num">${n.create}</td><td class="num">${n.exists + n.update}</td></tr>`).join('')}</tbody>
            </table>
            <ul class="text-small">
                <li>${preview.areas.length ? `${plural(preview.areas.length, 'area')}: ${esc(preview.areas.map(a => a.name).join(', '))}.` : 'No areas are written in the file.'} ${preview.newAreas.length ? `${preview.newAreas.length} will be created.` : ''}</li>
                ${c.total ? `<li>Cables: both ends known for ${c.both} of ${c.total}, one end for ${c.one}, none for ${c.none}. An end is the box within 15 m of the line. Cables are put on the poles they pass.</li>` : ''}
                ${options.connect ? `<li>Connections found: ${plural(l.odp, 'ODP')} to an ODC, ${plural(l.odc, 'ODC')} to an ODPD or OTB. The others are not clear from where the cables start and end; choose them later in “Edit ODP”.</li>
                <li>Splitter sizes, ports and core colours are not in the file. Enter them later.</li>` : ''}
                ${preview.renamed.length ? `<li>Names used twice get a number: ${esc(preview.renamed.map(x => x.to).join(', '))}.</li>` : ''}
            </ul>`;
    }

    function confirmStep() {
        const guessed = preview.guessed;
        step.innerHTML = `
            <div data-role="summary">${summaryHtml()}</div>
            <div class="mapfile-options">
                ${preview.newAreas.length && pops.length > 1 || (preview.newAreas.length && pops.length && !mustChoose) ? `<label>POP area of the new areas <select class="input-field" data-option="popAreaId"><option value="">${mustChoose ? 'Choose…' : 'Not yet (only SA(HAL) sees them)'}</option>${pops.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>` : ''}
                <label><input type="checkbox" data-option="connect" checked> <span>Connect ODP, ODC and ODPD where a cable starts at one and ends at the other</span></label>
                <label><input type="checkbox" data-option="updateExisting"> <span>Move boxes that are already here to the position in the file</span></label>
            </div>
            ${guessed.length ? `
                <div class="ftth-section-title">Type not written in the file <span class="ftth-count">${guessed.length}</span></div>
                <p class="text-small text-muted">Guessed from the name. Please check these.</p>
                <div class="mapfile-guessed"><table class="data-table mapfile-table"><tbody>${guessed.map(r => `
                    <tr><td>${esc(r.name)}</td><td class="text-muted">${esc(r.area ?? '')}</td><td><select class="input-field" data-type="${r.id}" aria-label="Type of ${esc(r.name)}">
                        ${Object.entries(KIND_LABEL).filter(([k]) => k !== 'cable').map(([k, label]) => `<option value="${k}"${k === r.kind ? ' selected' : ''}>${esc(label)}</option>`).join('')}
                        <option value="skip"${r.kind === 'skip' ? ' selected' : ''}>Do not import</option></select></td></tr>`).join('')}</tbody></table></div>` : ''}
            <div data-role="problem"></div>`;
        dlg.footer.innerHTML = '<button type="button" class="btn" data-act="back">Other file</button><button type="button" class="btn btn-primary" data-act="import"></button>';
        showTotal();
    }
    function showTotal() {
        const b = dlg.footer.querySelector('[data-act="import"]');
        b.textContent = total() ? `Import ${plural(total(), 'object')}` : 'Nothing to import';
        b.disabled = !total();
    }
    const problem = (text) => { step.querySelector('[data-role="problem"]').innerHTML = text ? note('danger', 'alertCircle', esc(text)) : ''; };

    async function replan() {
        const my = ++seq;
        dlg.footer.querySelector('[data-act="import"]').disabled = true;
        const r = await send('/plan', { token: preview.token, options });
        if (my !== seq || !preview) return;
        // Two quick changes: the older request still holds the preview.
        if (r.status === 409) { setTimeout(() => { if (my === seq && preview) replan(); }, 200); return; }
        if (r.status === 410) return chooseStep(r.error);
        if (!r.ok) return problem(r.error);
        Object.assign(preview, r.body, { guessed: preview.guessed });
        step.querySelector('[data-role="summary"]').innerHTML = summaryHtml();
        problem('');
        showTotal();
    }

    async function save() {
        if (mustChoose && preview.newAreas.length && pops.length > 1 && !options.popAreaId) return problem('Choose the POP area of the new areas.');
        setBusy(true, 'Importing…');
        const r = await send('/commit', { token: preview.token, options });
        busy = false;
        if (!r.ok) {
            if (r.status === 410) return chooseStep(r.error);
            setBusy(false);
            showTotal();
            return problem(r.error);
        }
        preview = null;
        const n = Object.values(r.body.created).reduce((s, x) => s + x, 0);
        toast({ title: 'Map file imported', message: `${plural(n, 'object')} · ${plural(r.body.links, 'connection')}`, tone: 'success' });
        dlg.close();
        onImported?.();
    }

    dlg.el.addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (!act || busy) return;
        if (act === 'close') dlg.close();
        else if (act === 'check') check();
        else if (act === 'back') { send('/discard', { token: preview.token }); chooseStep(); }
        else if (act === 'import') save();
    });
    step.addEventListener('change', (e) => {
        const d = e.target.dataset;
        if (!preview) return;
        if (d.kind) options.kinds[d.kind] = e.target.checked;
        else if (d.type) options.types[d.type] = e.target.value;
        else if (d.option) options[d.option] = e.target.type === 'checkbox' ? e.target.checked : Number(e.target.value) || null;
        else return;
        replan();
    });
    chooseStep();
}
