// Large ONU detail modal, opened from the ONU list (Eye button, name, double
// click, "Open ONU" context item). It mounts the same view as the full-page
// route (pages/onu-details.js, variant 'modal') over the list, without
// changing the URL, so the list keeps its filters, search, sort, page and
// scroll position.
//
// Closing: X button, Esc, or a click on the dark overlay. Esc and overlay
// clicks are ignored while a dialog or menu opened from the modal is on top,
// and the overlay click is ignored while an operation for this ONU runs.
// Any navigation (hashchange, e.g. the Configuration button) closes it.

import { mountOnuDetail } from '../pages/onu-details.js';
import { closeOnuMenu } from './onuActions.js';
import { toast } from '../utils/ui.js';

let current = null;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

// Something stacked above the modal: a confirm/preview dialog, a history
// window, or the actions menu. Esc and outside clicks belong to it.
const layerAbove = () => !!document.querySelector('.modal-overlay, .onu-menu');

export const isOnuDetailModalOpen = () => !!current;

export function closeOnuDetailModal() {
    if (!current) return;
    const c = current;
    current = null;
    closeOnuMenu();
    c.view.destroy();
    document.removeEventListener('keydown', c.onKey, true);
    window.removeEventListener('hashchange', c.onHash);
    c.overlay.remove();
    document.documentElement.classList.remove('onu-modal-open');
    if (c.opener && document.contains(c.opener)) c.opener.focus({ preventScroll: true });
    // The list was never re-rendered; this only guards against the browser
    // having moved the page while it was locked.
    if (window.scrollX !== c.scrollX || window.scrollY !== c.scrollY) window.scrollTo(c.scrollX, c.scrollY);
}

export function openOnuDetailModal(oltId, onuIndex, { opener = null } = {}) {
    if (!oltId || !onuIndex) return;
    if (current) {
        if (current.oltId === oltId && String(current.onuIndex) === String(onuIndex)) return;
        closeOnuDetailModal();
    }

    const scrollX = window.scrollX, scrollY = window.scrollY;
    const overlay = document.createElement('div');
    overlay.className = 'onu-modal-overlay';
    overlay.innerHTML = '<div class="onu-modal" role="dialog" aria-modal="true" aria-labelledby="onu-name" tabindex="-1"></div>';
    const box = overlay.firstElementChild;
    document.body.appendChild(overlay);
    document.documentElement.classList.add('onu-modal-open');

    const close = () => closeOnuDetailModal();
    const view = mountOnuDetail(box, { oltId, onuIndex, variant: 'modal', onClose: close });

    // Overlay: only a press that starts and ends on the overlay itself closes.
    // pointerdown runs before the menu's own mousedown handler removes it, so
    // a click that only dismisses the menu does not also close the modal.
    let downOnOverlay = false;
    overlay.addEventListener('pointerdown', (e) => { downOnOverlay = e.target === overlay && !layerAbove(); });
    overlay.addEventListener('click', (e) => {
        const ok = downOnOverlay && e.target === overlay;
        downOnOverlay = false;
        if (!ok || layerAbove()) return;
        if (view.isBusy()) {
            toast({ title: 'Operation in progress', message: 'Wait for it to finish, or use the close button.' });
            return;
        }
        close();
    });

    // Capture phase, so this runs before the dialog/menu handlers and can
    // see that one of them is open (they handle their own Esc).
    const onKey = (e) => {
        if (!current || current.overlay !== overlay) return;
        if (e.key === 'Escape') {
            if (layerAbove()) return;
            e.preventDefault();
            close();
            return;
        }
        if (e.key === 'Tab' && !layerAbove()) {
            const items = [...box.querySelectorAll(FOCUSABLE)].filter(el => el.offsetParent !== null);
            if (!items.length) return;
            const first = items[0], last = items[items.length - 1];
            if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
            else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
    };
    const onHash = () => close();
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('hashchange', onHash);

    current = { oltId, onuIndex, overlay, view, onKey, onHash, opener: opener || document.activeElement, scrollX, scrollY };
    box.focus({ preventScroll: true });
}
