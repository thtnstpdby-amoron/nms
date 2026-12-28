// "FTTH Map" in the main menu (#/map). Each map belongs to one OLT, so this
// page forwards to the map of the OLT last worked on, else of the first one;
// the map has its own OLT picker. Without any OLT it explains what is needed.

import { store } from '../core/store.js';
import { activeOltId } from '../core/shell.js';
import { hasAdminPrivileges } from '../utils/roles.js';
import { openAddOltWindow } from '../components/oltCards.js';
import { icon, emptyState } from '../utils/ui.js';

export function renderMapEntryPage({ appView }) {
    const canAdd = hasAdminPrivileges(store.currentUser);
    appView.innerHTML = `
        <div class="page"><section class="card">${emptyState({
            iconName: 'mapPin', title: 'No map yet',
            desc: canAdd ? 'Each FTTH map belongs to an OLT. Add your first OLT and its map opens here.'
                : 'Each FTTH map belongs to an OLT. No OLTs are assigned to your areas.',
            actions: canAdd ? `<button type="button" class="btn btn-primary" id="map-add-olt">${icon('plus')}Add OLT</button>` : ''
        })}</section></div>`;
    appView.querySelector('#map-add-olt')?.addEventListener('click', openAddOltWindow);

    // The OLT list may arrive after the page opens.
    let left = false;
    const forward = () => {
        const id = activeOltId() ?? store.olts?.[0]?.id;
        if (left || !id) return;
        left = true;
        window.location.replace(`#/olt/${encodeURIComponent(id)}/map`);
    };
    store.subscribe(forward);
    forward();
    return () => { left = true; store.unsubscribe(forward); };
}
