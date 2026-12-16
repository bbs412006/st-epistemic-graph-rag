import { icon } from './ui_art.js';

const requests = new WeakMap();

// Keep a pending action bound to the popup that requested it. The caller
// verifies the selected chat and graph revision again on acceptance.
export function dismissConfirmation(root) {
    requests.get(root)?.(false);
}

export function askConfirmation(root, title, description, label, { quote = '', danger = true } = {}) {
    if (!root?.isConnected || requests.has(root)) return Promise.resolve(false);
    const dialog = root.ownerDocument.createElement('dialog');
    dialog.className = 'egm-confirm';
    dialog.setAttribute('role', 'alertdialog');
    dialog.setAttribute('aria-labelledby', 'egm-confirm-title');
    dialog.setAttribute('aria-describedby', 'egm-confirm-message');
    dialog.innerHTML = `<div class="egm-confirm-head">${icon(danger ? 'warning' : 'compass')}
        <strong id="egm-confirm-title"></strong></div>
      <div class="egm-confirm-quote" hidden></div>
      <p id="egm-confirm-message"></p>
      <div class="egm-confirm-actions">
        <button type="button" class="menu_button" data-action="confirmCancel" autofocus>取消</button>
        <button type="button" class="menu_button ${danger ? 'egm-btn-danger' : 'egm-btn-primary'}" data-action="confirmAccept"></button>
      </div>`;
    dialog.querySelector('strong').textContent = title;
    if (quote) {
        const preview = dialog.querySelector('.egm-confirm-quote');
        preview.hidden = false;
        preview.textContent = quote;
    }
    dialog.querySelector('p').textContent = description;
    dialog.querySelector('[data-action="confirmAccept"]').textContent = label;
    const previous = root.ownerDocument.activeElement;
    return new Promise(resolve => {
        const finish = yes => {
            if (requests.get(root) !== finish) return;
            requests.delete(root);
            if (dialog.open) dialog.close();
            dialog.remove();
            if (previous?.isConnected) previous.focus?.({ preventScroll:true });
            resolve(yes);
        };
        requests.set(root, finish);
        dialog.addEventListener('click', event => {
            event.stopPropagation();
            const btn = event.target.closest('button');
            if (btn) finish(btn.dataset.action === 'confirmAccept');
            else if (event.target === dialog) {
                const rect = dialog.getBoundingClientRect();
                if (event.clientX < rect.left || event.clientX > rect.right ||
                    event.clientY < rect.top || event.clientY > rect.bottom) finish(false);
            }
        });
        dialog.addEventListener('cancel', event => {
            event.preventDefault();
            event.stopPropagation();
            finish(false);
        });
        dialog.addEventListener('close', () => finish(false));
        dialog.addEventListener('keydown', event => { if (event.key === 'Escape') event.stopPropagation(); });
        root.append(dialog);
        try { dialog.showModal(); }
        catch { finish(false); }
    });
}
