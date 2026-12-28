// Download page of the Android app. The file is part of the release (client/public/app).

import { icon, esc, pageHeader, emptyState, toast } from '../utils/ui.js';

export function renderAndroidAppPage({ appView }) {
    let alive = true;
    const url = `${window.location.origin}/app/nms.apk`;
    appView.innerHTML = `
        <div class="page">
            ${pageHeader({ title: 'Android App', subtitle: 'NMS on your phone, with alerts in the background. Android 8 or newer.' })}
            <section class="card"><div class="card-body" id="app-body">${emptyState({ iconName: 'clock', title: 'Loading…' })}</div></section>
        </div>`;
    const body = appView.querySelector('#app-body');

    fetch('/app/version.json', { cache: 'no-store' }).then(r => { if (!r.ok) throw new Error(); return r.json(); }).then(v => {
        if (!alive) return;
        body.innerHTML = `
            <a class="btn btn-primary btn-lg" href="/app/nms.apk" download="nms-${esc(v.version)}.apk">${icon('download')}Download NMS ${esc(v.version)} (${(v.size / 1048576).toFixed(1)} MB)</a>
            <p class="text-sm text-muted mt-3">On a computer? Open this address in the browser of your phone:</p>
            <div class="flex-row gap-3 flex-wrap mt-2"><code>${esc(url)}</code><button type="button" class="btn btn-sm" id="app-copy">${icon('copy', { size: 14 })}Copy</button></div>
            <h3 class="mt-4">Install</h3>
            <ol class="mt-2" style="padding-left:20px; line-height:1.8">
                <li>Open the downloaded file on the phone.</li>
                <li>If Android asks, allow your browser to install apps.</li>
                <li>Open <strong>NMS</strong> and enter the address <code>${esc(window.location.host)}</code> with your usual username and password.</li>
            </ol>
            <p class="text-sm text-muted mt-3">Android says “App not installed”? An older test version is still on the phone. Uninstall it first, then try again.</p>
            <p class="text-xs text-tertiary mt-3" style="overflow-wrap:anywhere">SHA-256 of the file: ${esc(v.sha256)}</p>`;
        body.querySelector('#app-copy').onclick = () => navigator.clipboard.writeText(url).then(() => toast({ title: 'Address copied', tone: 'success' }), () => toast({ title: 'Could not copy', message: 'Select the address and copy it.', tone: 'warning' }));
    }).catch(() => {
        if (alive) body.innerHTML = emptyState({ iconName: 'alertCircle', title: 'The app is not on this server', desc: 'This release was built without the Android app.' });
    });
    return () => { alive = false; };
}
