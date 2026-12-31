// Shared UI primitives for the redesigned frontend: Lucide-style icons,
// status badges, page headers, toasts, confirm dialogs, tooltips.
// No framework: every helper returns an HTML string or a DOM node.

/* ------------------------------------------------------------------ icons */
// Paths follow Lucide (ISC license) geometry: 24x24, 2px stroke, round caps.
const PATHS = {
    dashboard: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
    server: '<rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/>',
    olt: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01"/><path d="M6 14h12"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
    onu: '<rect x="3" y="11" width="18" height="8" rx="2"/><path d="M7 15h.01M11 15h.01"/><path d="M8.5 7.5a5 5 0 0 1 7 0"/><path d="M6 5a8.5 8.5 0 0 1 12 0"/>',
    radar: '<path d="M19.07 4.93A10 10 0 0 0 6.99 3.34"/><path d="M4 6h.01"/><path d="M2.29 9.62A10 10 0 1 0 21.31 8.35"/><path d="M16.24 7.76A6 6 0 1 0 8.23 16.67"/><path d="M12 18h.01"/><path d="M17.99 11.66A6 6 0 0 1 15.77 16.67"/><circle cx="12" cy="12" r="2"/><path d="m13.41 10.59 5.66-5.66"/>',
    plusCircle: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    topology: '<rect x="9" y="2" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="16" y="16" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
    router: '<rect x="2" y="14" width="20" height="8" rx="2"/><path d="M6.01 18H6"/><path d="M10.01 18H10"/><path d="M15 10v4"/><path d="M17.84 7.17a4 4 0 0 0-5.66 0"/><path d="M20.66 4.34a8 8 0 0 0-11.31 0"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
    mapPin: '<path d="M20 10c0 4.99-5.54 10.19-7.4 11.79a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>',
    activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
    archive: '<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
    menu: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/>',
    panelLeft: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="m16 15-3-3 3-3"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    chevronLeft: '<path d="m15 18-6-6 6-6"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    chevronsUpDown: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
    arrowLeft: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
    arrowUpRight: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    xCircle: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    alertCircle: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    more: '<circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/>',
    moreH: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    edit: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.38 2.63a2.12 2.12 0 1 1 3 3L12 15l-4 1 1-4Z"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
    eye: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/>',
    power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
    plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
    unplug: '<path d="m19 5 3-3"/><path d="m2 22 3-3"/><path d="M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z"/><path d="M7.5 13.5 10 11"/><path d="M10.5 16.5 13 14"/><path d="m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z"/>',
    rotate: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
    save: '<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7"/><path d="M7 3v4a1 1 0 0 0 1 1h7"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
    zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
    signal: '<path d="M2 20h.01"/><path d="M7 20v-4"/><path d="M12 20v-8"/><path d="M17 20V8"/><path d="M22 4v16"/>',
    wifiOff: '<path d="M12 20h.01"/><path d="M8.5 16.43a5 5 0 0 1 7 0"/><path d="M2 8.82a15 15 0 0 1 4.17-2.65"/><path d="M10.66 5c4.01-.36 8.14.9 11.34 3.76"/><path d="M16.85 11.25a10 10 0 0 1 2.22 1.68"/><path d="M5 13a10 10 0 0 1 5.24-2.76"/><path d="m2 2 20 20"/>',
    lightningOff: '<path d="M10.5 3.5 13 2v6h7l-2.5 3.5"/><path d="M14 14.5 11 22v-6H4l5.5-7.5"/><path d="m2 2 20 20"/>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>',
    memory: '<path d="M6 19v-3"/><path d="M10 19v-3"/><path d="M14 19v-3"/><path d="M18 19v-3"/><path d="M8 11V9"/><path d="M16 11V9"/><path d="M12 11V9"/><path d="M2 15h20"/><path d="M2 7a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v1.1a2 2 0 0 0 0 3.837V17a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5.1a2 2 0 0 0 0-3.837Z"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
    filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
    columns: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 3v18"/><path d="M15 3v18"/>',
    gauge: '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
    ruler: '<path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.41 2.41 0 0 1 0-3.4l2.6-2.6a2.41 2.41 0 0 1 3.4 0Z"/><path d="m14.5 12.5 2-2"/><path d="m11.5 9.5 2-2"/><path d="m8.5 6.5 2-2"/><path d="m17.5 15.5 2-2"/>',
    thermometer: '<path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z"/>',
    hash: '<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>',
    list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
    layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
    key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    unlock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 9.9-1"></path>',
    pin: '<line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/>',
    copy: '<rect x="8" y="8" width="14" height="14" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5V19A9 3 0 0 0 21 19V5"/><path d="M3 12A9 3 0 0 0 21 12"/>',
    network: '<rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    fileText: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
    tag: '<path d="M12.59 2.59A2 2 0 0 0 11.17 2H4a2 2 0 0 0-2 2v7.17a2 2 0 0 0 .59 1.41l8.7 8.7a2.43 2.43 0 0 0 3.42 0l6.58-6.58a2.43 2.43 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>',
    wifi: '<path d="M12 20h.01"/><path d="M2 8.82a15 15 0 0 1 20 0"/><path d="M5 12.86a10 10 0 0 1 14 0"/><path d="M8.5 16.43a5 5 0 0 1 7 0"/>',
    userX: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="17" y1="8" x2="22" y2="13"/><line x1="22" y1="8" x2="17" y2="13"/>',
    command: '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>'
};

export function icon(name, { size = 16, cls = '', strokeWidth = 2 } = {}) {
    const body = PATHS[name] || PATHS.info;
    return `<svg class="ic ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export const BRAND_MARK = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="12" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M12 7v10M12 9 5.6 17.3M12 9l6.4 8.3"/></svg>`;

/* --------------------------------------------------------------- escaping */
export function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ----------------------------------------------------------------- status */
// ONU status values come from the SNMP vendor profile (e.g. ZTE:
// logging, los, syncing, online, dying_gasp, auth_failed, offline, unknown).
const ONU_STATUS = {
    online: { label: 'Online', tone: 'success' },
    offline: { label: 'Offline', tone: 'danger' },
    los: { label: 'LOS', tone: 'los' },
    dying_gasp: { label: 'Dying gasp', tone: 'warning' },
    logging: { label: 'Logging in', tone: 'info' },
    syncing: { label: 'Syncing', tone: 'info' },
    auth_failed: { label: 'Auth failed', tone: 'danger' },
    unknown: { label: 'Unknown', tone: 'neutral' }
};

export function onuStatusMeta(status) {
    const key = String(status ?? 'unknown').toLowerCase();
    return ONU_STATUS[key] ?? { label: status ? String(status) : 'Unknown', tone: 'neutral' };
}

// Bucket used for dashboard health: online / los / offline / unknown.
export function onuHealthBucket(status) {
    const s = String(status ?? 'unknown').toLowerCase();
    if (s === 'online') return 'online';
    if (s === 'los') return 'los';
    if (s === 'unknown' || s === '') return 'unknown';
    return 'offline';
}

export function onuStatusBadge(status, { small = false } = {}) {
    const m = onuStatusMeta(status);
    return `<span class="badge badge-${m.tone}${small ? ' badge-sm' : ''}"><span class="dot"></span>${esc(m.label)}</span>`;
}

const DEVICE_STATUS = {
    connected: { label: 'Online', tone: 'success' },
    degraded: { label: 'Degraded', tone: 'warning' },
    connecting: { label: 'Connecting', tone: 'info' },
    authenticating: { label: 'Authenticating', tone: 'info' },
    disconnected: { label: 'Offline', tone: 'danger' },
    error: { label: 'Error', tone: 'danger' }
};

export function deviceStatusMeta(status) {
    return DEVICE_STATUS[status] ?? { label: status ? String(status) : 'Unknown', tone: 'neutral' };
}

export function deviceStatusBadge(status, { small = false } = {}) {
    const m = deviceStatusMeta(status);
    return `<span class="badge badge-${m.tone}${small ? ' badge-sm' : ''}"><span class="dot"></span>${esc(m.label)}</span>`;
}

export function isDeviceUp(status) {
    return status === 'connected' || status === 'degraded';
}

// The app's only grounded RX threshold is the backend's weak-signal rule
// (oltStatsProcessor.summarize: online && rx < -27 dBm). The -23 dBm warning
// band is the one the ONU details page already used before this redesign.
export const RX_WEAK_DBM = -27;
export const RX_WARN_DBM = -23;

// badge: render as an outlined pill (ONU list). Thresholds are unchanged.
export function opticalCell(dbm, status, { decimals = 2, kind = 'rx', badge = false } = {}) {
    if (dbm == null || Number.isNaN(Number(dbm))) {
        return `<span class="optical is-na${badge ? ' optical-badge is-empty' : ''}" data-tip="No reading reported by the OLT">—</span>`;
    }
    const v = Number(dbm);
    let cls = 'is-good';
    let note = kind === 'tx' ? 'ONU transmit optical power' : 'Within normal range';
    if (status !== 'online') {
        cls = 'is-na';
        note = 'Last reported value — ONU is not online';
    } else if (kind === 'rx') {
        if (v < RX_WEAK_DBM) { cls = 'is-bad'; note = `Weak signal (below ${RX_WEAK_DBM} dBm)`; }
        else if (v < RX_WARN_DBM) { cls = 'is-warn'; note = `Marginal (below ${RX_WARN_DBM} dBm)`; }
    }
    return `<span class="optical ${cls}${badge ? ' optical-badge' : ''}" data-tip="${esc(note)}">${v.toFixed(decimals)}<span class="optical-unit">dBm</span></span>`;
}

/* ---------------------------------------------------------------- formats */
export function fmtNumber(n) {
    if (n == null || Number.isNaN(Number(n))) return '—';
    return Number(n).toLocaleString();
}

export function fmtRelative(input) {
    if (!input) return '—';
    const t = input instanceof Date ? input.getTime() : new Date(input).getTime();
    if (Number.isNaN(t)) return String(input);
    const diff = Math.round((Date.now() - t) / 1000);
    if (diff < 5) return 'just now';
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    if (diff < 86400 * 7) return `${Math.floor(diff / 86400)}d ago`;
    return new Date(t).toLocaleDateString();
}

export function fmtDateTime(input) {
    if (!input) return '—';
    const d = new Date(input);
    return Number.isNaN(d.getTime()) ? String(input) : d.toLocaleString();
}

export function fmtTime(input) {
    if (!input) return '—';
    const d = new Date(input);
    return Number.isNaN(d.getTime()) ? String(input) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// OLT sysUpTime is in hundredths of a second.
export function fmtTicks(ticks) {
    if (ticks == null) return '—';
    const s = Math.floor(Number(ticks) / 100);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    return d ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`;
}

export function vendorLabel(v) {
    return ({ zte300: 'ZTE C300', cdata: 'C-Data', hsgq: 'HSGQ', hsairpo: 'HSAIRPO', hioso: 'HiOSO' })[v] ?? (v || '—');
}

/* ------------------------------------------------------------ page header */
export function pageHeader({ title, subtitle = '', backId = '', backLabel = 'Back', actions = '', meta = '', titleExtra = '' }) {
    return `
        <header class="page-header">
            <div class="page-header-main">
                ${backId ? `<button id="${backId}" type="button" class="btn btn-icon btn-sm page-back" aria-label="${esc(backLabel)}" data-tip="${esc(backLabel)}">${icon('arrowLeft')}</button>` : ''}
                <div class="page-title-block">
                    <h1 class="page-title"><span class="page-title-text">${title}</span>${titleExtra}</h1>
                    ${subtitle ? `<p class="page-subtitle">${subtitle}</p>` : ''}
                    ${meta ? `<div class="page-meta">${meta}</div>` : ''}
                </div>
            </div>
            ${actions ? `<div class="page-actions">${actions}</div>` : ''}
        </header>`;
}

export function emptyState({ iconName = 'inbox', title = 'Nothing here yet', desc = '', actions = '' } = {}) {
    return `
        <div class="empty-state-block">
            <div class="empty-icon">${icon(iconName, { size: 22 })}</div>
            <div class="empty-title">${esc(title)}</div>
            ${desc ? `<div class="empty-desc">${desc}</div>` : ''}
            ${actions ? `<div class="empty-actions">${actions}</div>` : ''}
        </div>`;
}

export function alertBox({ tone = 'info', title = '', text = '', actions = '', id = '', hidden = false }) {
    const ic = { info: 'info', success: 'checkCircle', warning: 'alert', danger: 'alertCircle', neutral: 'info' }[tone] ?? 'info';
    return `
        <div class="alert alert-${tone}" ${id ? `id="${id}"` : ''} ${hidden ? 'hidden' : ''} role="${tone === 'danger' ? 'alert' : 'status'}">
            ${icon(ic, { size: 18 })}
            <div class="alert-body">
                ${title ? `<div class="alert-title">${title}</div>` : ''}
                ${text ? `<div class="alert-text">${text}</div>` : ''}
            </div>
            ${actions ? `<div class="alert-actions">${actions}</div>` : ''}
        </div>`;
}

export function skeletonRows(cols, rows = 6) {
    return Array.from({ length: rows }, () =>
        `<tr class="skeleton-row">${Array.from({ length: cols }, (_, i) =>
            `<td><span class="skeleton" style="width:${40 + ((i * 37) % 50)}%"></span></td>`).join('')}</tr>`
    ).join('');
}

/* ----------------------------------------------------------------- toasts */
// position 'top-right' uses a second stack (ONU reboot); the default stays bottom-right.
function toastContainer(position = 'bottom-right') {
    const top = position === 'top-right';
    const id = top ? 'toast-container-top' : 'toast-container';
    let el = document.getElementById(id);
    if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.className = top ? 'toast-container toast-container-top' : 'toast-container';
        document.body.appendChild(el);
    }
    return el;
}

export function toast({ title = '', message = '', tone = 'info', timeout = 5000, iconHtml = '', position = 'bottom-right', onClick = null } = {}) {
    const ic = iconHtml || icon({ success: 'checkCircle', danger: 'alertCircle', warning: 'alert', info: 'info' }[tone] ?? 'info', { size: 18 });
    const el = document.createElement('div');
    el.className = `toast tone-${tone}`;
    el.setAttribute('role', tone === 'danger' ? 'alert' : 'status');
    el.innerHTML = `
        <span class="text-${tone === 'info' ? 'muted' : tone}" style="display:flex;margin-top:1px;">${ic}</span>
        <div class="toast-body">
            ${title ? `<div class="toast-title">${esc(title)}</div>` : ''}
            ${message ? `<div class="toast-msg">${esc(message)}</div>` : ''}
        </div>
        <button type="button" class="toast-close" aria-label="Dismiss">${icon('x', { size: 14 })}</button>`;
    const remove = () => {
        el.classList.add('is-leaving');
        setTimeout(() => el.remove(), 200);
    };
    el.querySelector('.toast-close').onclick = (e) => { e.stopPropagation(); remove(); };
    if (onClick) { el.style.cursor = 'pointer'; el.onclick = () => { remove(); onClick(); }; }
    toastContainer(position).appendChild(el);
    if (timeout) setTimeout(remove, timeout);
    return remove;
}

/* ---------------------------------------------------------------- dialogs */
// Generic modal. Returns { el, body, footer, close }.
export function openDialog({ title = '', description = '', iconName = '', tone = '', width = 480, body = '', footer = '', dismissible = true, onClose } = {}) {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
        <div class="modal ${tone ? `tone-${tone}` : ''}" role="dialog" aria-modal="true" style="max-width:${width}px">
            <div class="modal-header">
                ${iconName ? `<div class="modal-icon">${icon(iconName)}</div>` : ''}
                <div class="grow">
                    <div class="modal-title">${title}</div>
                    ${description ? `<div class="modal-desc">${description}</div>` : ''}
                </div>
                ${dismissible ? `<button type="button" class="icon-btn modal-close" aria-label="Close">${icon('x')}</button>` : ''}
            </div>
            <div class="modal-body">${body}</div>
            ${footer ? `<div class="modal-footer">${footer}</div>` : ''}
        </div>`;
    document.body.appendChild(overlay);

    const prevFocus = document.activeElement;
    let closed = false;
    const close = (result) => {
        if (closed) return;
        closed = true;
        document.removeEventListener('keydown', onKey);
        overlay.remove();
        prevFocus?.focus?.();
        onClose?.(result);
    };
    const onKey = (e) => { if (e.key === 'Escape' && dismissible) close(false); };
    document.addEventListener('keydown', onKey);
    if (dismissible) {
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(false); });
        overlay.querySelector('.modal-close')?.addEventListener('click', () => close(false));
    }
    setTimeout(() => overlay.querySelector('[autofocus], .modal-footer .btn-primary, .modal-footer .btn-danger, .modal-footer .btn')?.focus(), 30);

    return { el: overlay, body: overlay.querySelector('.modal-body'), footer: overlay.querySelector('.modal-footer'), close };
}

// Promise-based confirmation. `impacts` lists consequences; `confirmText`
// requires typing a phrase (for destructive bulk operations).
export function confirmDialog({
    title = 'Are you sure?',
    message = '',
    impacts = [],
    confirmLabel = 'Confirm',
    cancelLabel = 'Cancel',
    tone = 'primary',
    typeToConfirm = '',
    bodyHtml = '',
    width = 480,
    confirmDisabled = false
} = {}) {
    return new Promise((resolve) => {
        const iconName = tone === 'danger' ? 'alert' : tone === 'warning' ? 'alert' : 'info';
        const btnCls = tone === 'danger' ? 'btn-danger' : 'btn-primary';
        const dlg = openDialog({
            title: esc(title),
            description: message,
            iconName,
            tone: tone === 'primary' ? '' : tone,
            width,
            body: `
                ${bodyHtml}
                ${impacts.length ? `<ul class="impact-list">${impacts.map(t => `<li>${icon('chevronRight', { size: 14 })}<span>${t}</span></li>`).join('')}</ul>` : ''}
                ${typeToConfirm ? `
                    <label class="confirm-type">
                        <span>Type <code>${esc(typeToConfirm)}</code> to confirm</span>
                        <input class="input-field" data-role="type-confirm" autocomplete="off" autofocus>
                    </label>` : ''}`,
            footer: `
                <button type="button" class="btn" data-role="cancel">${esc(cancelLabel)}</button>
                <button type="button" class="btn ${btnCls}" data-role="ok" ${typeToConfirm || confirmDisabled ? 'disabled' : ''}>${esc(confirmLabel)}</button>`,
            onClose: (r) => resolve(r === true)
        });
        const ok = dlg.el.querySelector('[data-role="ok"]');
        dlg.el.querySelector('[data-role="cancel"]').onclick = () => dlg.close(false);
        ok.onclick = () => dlg.close(true);
        const typed = dlg.el.querySelector('[data-role="type-confirm"]');
        if (typed) {
            typed.addEventListener('input', () => { ok.disabled = confirmDisabled || typed.value.trim() !== typeToConfirm; });
            typed.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !ok.disabled) dlg.close(true); });
        }
        if (!impacts.length && !typeToConfirm && !bodyHtml) dlg.body.style.display = 'none';
    });
}

/* --------------------------------------------------------------- tooltips */
// Any element with data-tip gets a tooltip (desktop hover / keyboard focus).
let tipEl = null;
function showTip(target) {
    const text = target.getAttribute('data-tip');
    if (!text) return;
    hideTip();
    tipEl = document.createElement('div');
    tipEl.className = 'tooltip';
    tipEl.textContent = text;
    document.body.appendChild(tipEl);
    const r = target.getBoundingClientRect();
    const t = tipEl.getBoundingClientRect();
    const placeRight = target.closest('.sidebar') && document.querySelector('.app-shell.is-collapsed');
    let left, top;
    if (placeRight) {
        left = r.right + 8;
        top = r.top + r.height / 2 - t.height / 2;
    } else {
        left = Math.min(Math.max(8, r.left + r.width / 2 - t.width / 2), window.innerWidth - t.width - 8);
        top = r.top - t.height - 8;
        if (top < 8) top = r.bottom + 8;
    }
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${top}px`;
}
function hideTip() { tipEl?.remove(); tipEl = null; }

let tipsInstalled = false;
export function installTooltips() {
    if (tipsInstalled) return;
    tipsInstalled = true;
    const fine = window.matchMedia?.('(hover: hover)').matches;
    if (!fine) return;
    document.addEventListener('mouseover', (e) => {
        const t = e.target.closest?.('[data-tip]');
        if (t) {
            if (t.closest('.sidebar') && !document.querySelector('.app-shell.is-collapsed') && t.classList.contains('nav-item')) return;
            showTip(t);
        }
    });
    document.addEventListener('mouseout', (e) => { if (e.target.closest?.('[data-tip]')) hideTip(); });
    document.addEventListener('focusin', (e) => { const t = e.target.closest?.('[data-tip]'); if (t && t.matches(':focus-visible')) showTip(t); });
    document.addEventListener('focusout', hideTip);
    window.addEventListener('scroll', hideTip, true);
    window.addEventListener('hashchange', hideTip);
}

/* -------------------------------------------------------------- dropdowns */
// Lightweight dropdown: toggles `panel` under `trigger`, closes on outside click / Esc.
export function bindDropdown(trigger, panel, { onOpen } = {}) {
    const open = () => {
        panel.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        onOpen?.();
        setTimeout(() => {
            document.addEventListener('mousedown', outside);
            document.addEventListener('keydown', esc_);
        });
    };
    const close = () => {
        panel.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        document.removeEventListener('mousedown', outside);
        document.removeEventListener('keydown', esc_);
    };
    const outside = (e) => { if (!panel.contains(e.target) && !trigger.contains(e.target)) close(); };
    const esc_ = (e) => { if (e.key === 'Escape') { close(); trigger.focus(); } };
    trigger.addEventListener('click', (e) => { e.stopPropagation(); panel.hidden ? open() : close(); });
    return { open, close };
}

// Wraps a search <input> so the clear button and has-value state work.
export function bindSearchInput(wrapper, onInput) {
    const input = wrapper.querySelector('input');
    const clear = wrapper.querySelector('.search-clear');
    const sync = () => wrapper.classList.toggle('has-value', !!input.value);
    input.addEventListener('input', () => { sync(); onInput?.(input.value); });
    clear?.addEventListener('click', () => { input.value = ''; sync(); onInput?.(''); input.focus(); });
    sync();
    return input;
}

export function searchInputHtml({ id, placeholder = 'Search…', value = '' }) {
    return `
        <div class="search-input">
            ${icon('search')}
            <input id="${id}" type="search" class="input-field" placeholder="${esc(placeholder)}" value="${esc(value)}" autocomplete="off">
            <button type="button" class="search-clear" aria-label="Clear search">${icon('x', { size: 14 })}</button>
        </div>`;
}
