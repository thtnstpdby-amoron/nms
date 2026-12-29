// FTTH phase 2B-3c: CSV import dialog. Three steps: choose a file, read the
// preview (the server checks it and saves nothing), confirm. The import
// button exists only after a preview without errors, and the server accepts
// only the token of that preview.
import { icon, esc, toast, openDialog } from '../../utils/ui.js';
import { IMPORT_KINDS, templateUrl, previewUrl, commitUrl, discardUrl, fileProblem, previewVerdict, listedNote, countText } from './ftthImportModel.js';

async function request(url, options) {
    let res;
    try { res = await fetch(url, { credentials: 'same-origin', ...options }); }
    catch { return { ok: false, offline: true, status: 0, body: { error: 'The server could not be reached.' } }; }
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: res.ok ? body : { ...body, error: body.error || `The server answered ${res.status}.` } };
}

const note = (tone, iconName, html) => `<div class="ftth-note is-${tone}" role="status">${icon(iconName, { size: 15 })}<span>${html}</span></div>`;

function problemTable(items, total, what) {
    if (!items?.length) return '';
    const more = listedNote(items.length, total, what);
    return `
        <div class="ftth-import-scroll" tabindex="0">
            <table class="data-table ftth-import-table">
                <thead><tr><th>Line</th><th>Column</th><th>${what === 'warnings' ? 'Note' : 'Problem'}</th></tr></thead>
                <tbody>${items.map(e => `<tr><td>${e.line}</td><td>${e.column ? `<code>${esc(e.column)}</code>` : '—'}</td><td class="is-wide">${esc(e.message)}</td></tr>`).join('')}</tbody>
            </table>
        </div>${more ? `<div class="ftth-menu-desc">${esc(more)}</div>` : ''}`;
}

// onImported(kind, count) runs after a successful import.
export function openImportDialog({ oltId, oltName, onImported, kinds = IMPORT_KINDS.map(k => k.kind) }) {
    const offered = IMPORT_KINDS.filter(k => kinds.includes(k.kind));
    let kind = kinds[0];
    let file = null;
    let preview = null;
    let busy = false;
    let open = true;

    const dlg = openDialog({
        title: 'Import CSV', description: `Adds new records to ${esc(oltName)}. Existing records are never changed.`,
        iconName: 'upload', width: 860, body: '<div data-role="step"></div>', footer: '<span></span>',
        onClose: () => { open = false; if (!busy) discard(); },
    });
    dlg.el.classList.add('ftth-import');
    const stepEl = dlg.el.querySelector('[data-role="step"]');
    const meta = () => IMPORT_KINDS.find(k => k.kind === kind);

    function setFooter(html) { dlg.footer.innerHTML = html; }
    function setBusy(on, label) {
        busy = on;
        dlg.el.querySelectorAll('.modal-footer .btn, [data-role="step"] select, [data-role="step"] input').forEach(x => { x.disabled = on; });
        const main = dlg.footer.querySelector('.btn-primary');
        if (on && main && label) main.textContent = label;
    }

    /* ---------------------------------------------------------------- step 1: file */
    function renderChoose(problem = '') {
        preview = null;
        stepEl.innerHTML = `
            ${problem}
            <label class="ftth-import-field"><span>What does the file contain?</span>
                <select class="input-field" data-role="kind">${offered.map((k, i) => `<option value="${k.kind}"${k.kind === kind ? ' selected' : ''}>${offered.length > 1 ? `${i + 1}. ` : ''}${k.many[0].toUpperCase()}${k.many.slice(1)}</option>`).join('')}</select>
            </label>
            <div class="ftth-import-help" data-role="help"></div>
            <label class="ftth-import-field"><span>CSV file (UTF-8, up to 5,000 rows)</span>
                <input type="file" class="input-field" data-role="file" accept=".csv,text/csv">
            </label>`;
        setFooter(`<button type="button" class="btn" data-act="close">Cancel</button>
            <button type="button" class="btn btn-primary" data-act="check">Check file</button>`);
        renderHelp();
    }
    function renderHelp() {
        stepEl.querySelector('[data-role="help"]').innerHTML = `
            Required columns: ${meta().required.map(x => `<code>${x}</code>`).join(', ')}. ${esc(meta().hint)}
            The columns are the same as in the CSV export.
            <a href="${esc(templateUrl(oltId, kind))}" download>${icon('download', { size: 13 })} Empty template</a>`;
    }

    async function check() {
        const problem = fileProblem(file);
        if (problem) { renderChoose(note('danger', 'alertCircle', esc(problem))); file = null; return; }
        // A message about the previous file must not look like this one's result.
        stepEl.querySelectorAll('.ftth-note, .ftth-import-scroll').forEach(x => x.remove());
        setBusy(true, 'Checking…');
        const r = await request(previewUrl(oltId, kind, file.name), { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: file });
        busy = false;
        if (!open) return;
        // The file input is redrawn, so the file must be chosen again (it has
        // usually just been corrected, and browsers refuse a changed file).
        file = null;
        if (!r.ok) { renderChoose(note('danger', 'alertCircle', `${esc(r.body.error)} Nothing was saved.`)); return; }
        preview = r.body;
        renderPreview();
    }

    /* ---------------------------------------------------------------- step 2: preview */
    function renderPreview() {
        const p = preview;
        const v = previewVerdict(p);
        const rowsNote = listedNote(p.rows.length, p.summary.rows, 'rows');
        stepEl.innerHTML = `
            ${note(v.ok ? 'success' : 'danger', v.ok ? 'check' : 'alertCircle', `<strong>${esc(v.title)}.</strong> ${esc(v.text)}`)}
            <div class="ftth-menu-desc">${esc(p.file)}${p.ignoredColumns.length ? ` · Not imported (worked out by the server): ${p.ignoredColumns.map(x => `<code>${esc(x)}</code>`).join(', ')}` : ''}</div>
            ${problemTable(p.errors, p.errorCount, 'problems')}
            ${problemTable(p.warnings, p.warningCount, 'warnings')}
            <div class="ftth-import-scroll" tabindex="0">
                <table class="data-table ftth-import-table">
                    <thead><tr><th>Line</th>${p.columns.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
                    <tbody>${p.rows.map(r => `<tr class="${r.ok ? '' : 'is-bad'}"><td>${r.ok ? '' : icon('alertCircle', { size: 13 })} ${r.line}</td>${p.columns.map(c => `<td title="${esc(r.cells[c] ?? '')}">${esc(r.cells[c] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>
                </table>
            </div>${rowsNote ? `<div class="ftth-menu-desc">${esc(rowsNote)}</div>` : ''}`;
        setFooter(`<button type="button" class="btn" data-act="back">Choose another file</button>
            ${p.token ? `<button type="button" class="btn btn-primary" data-act="confirm">Import ${esc(countText(p.kind, p.summary.rows))}…</button>` : ''}`);
    }

    /* ---------------------------------------------------------------- step 3: confirm and commit */
    function renderConfirm() {
        stepEl.innerHTML = `
            ${note('warning', 'alert', `<strong>Add ${esc(countText(preview.kind, preview.summary.rows))} to ${esc(oltName)}?</strong>
                There is no bulk undo: records added by mistake have to be deleted one by one.`)}
            <div class="ftth-menu-desc">Every row is checked again while saving. If one row is refused, nothing is saved. The import is recorded in the activity log.</div>`;
        setFooter(`<button type="button" class="btn" data-act="preview">Back to preview</button>
            <button type="button" class="btn btn-primary" data-act="commit">Import ${esc(countText(preview.kind, preview.summary.rows))}</button>`);
    }

    // The server forgets the previewed rows at once instead of after ten minutes.
    function discard() {
        if (preview?.token) request(discardUrl(oltId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: preview.token }) });
    }

    async function commit() {
        const what = preview.kind;
        setBusy(true, 'Importing…');
        const r = await request(commitUrl(oltId), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: preview.token }) });
        busy = false;
        if (r.ok) {
            toast({ title: 'Import finished', message: `${countText(what, r.body.created)} added`, tone: 'success' });
            if (open) dlg.close(true);
            onImported?.(what, r.body.created);
            return;
        }
        // No answer: the import may have been saved. Reload to show the truth.
        const text = r.offline ? 'The connection was lost before the server answered. The import may or may not have been saved: check the map before importing the file again.' : r.body.error;
        if (r.offline) onImported?.(what, 0);
        if (!open) { toast({ title: 'Import failed', message: text, tone: 'danger' }); return; }
        if (r.body.retryable) {
            renderConfirm();
            stepEl.insertAdjacentHTML('afterbegin', note('danger', 'alertCircle', esc(text)));
            return;
        }
        renderChoose(note('danger', 'alertCircle', esc(text)) + problemTable(r.body.details?.errors, r.body.details?.errorCount, 'problems'));
    }

    dlg.el.addEventListener('change', (e) => {
        const role = e.target.dataset?.role;
        if (role === 'kind') { kind = e.target.value; renderHelp(); }
        if (role === 'file') file = e.target.files[0] ?? null;
    });
    dlg.el.addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (!act || busy) return;
        if (act === 'close') dlg.close(false);
        else if (act === 'check') check();
        else if (act === 'back') { discard(); renderChoose(); }
        else if (act === 'confirm') renderConfirm();
        else if (act === 'preview') renderPreview();
        else if (act === 'commit') commit();
    });

    renderChoose();
    return dlg;
}
