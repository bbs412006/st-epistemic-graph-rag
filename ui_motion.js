// Only deliberate user actions get these two accents. Rebuilding the same
// content after a background write must not replay a role change or stamp.
// Role pills survive rerenders. Cancel the previous target in each panel,
// including when quick taps select different DOM nodes in the same frame.
const headings = new WeakMap();
const pills = new WeakMap();
const stamps = new WeakMap();

function play(active, owner, node, id, keyframes, duration) {
    active.get(owner)?.cancel();
    active.delete(owner);
    if (!node?.animate) return;
    const effect = node.animate(keyframes, {id, duration, easing:'cubic-bezier(.2,.75,.24,1)'});
    active.set(owner, effect);
    effect.onfinish = effect.oncancel = () => {
        if (active.get(owner) === effect) active.delete(owner);
    };
}

export function playPanelMotion(root, kind) {
    const doc = root?.ownerDocument;
    if (!doc || doc.hidden || !root.isConnected || root.closest('[hidden]') ||
        !doc.defaultView?.matchMedia?.('(prefers-reduced-motion: no-preference)').matches) return;
    if (kind === 'role') {
        const heading = root.querySelector(
            '[data-wb="npcWorkspace"]:not([hidden]) .egm-npc-compact-info, ' +
            '[data-wb="personaWorkspace"]:not([hidden]) .egm-persona-name'
        );
        play(headings, root, heading, 'egm-role-in', [
            {opacity:.68, transform:'translateX(-5px)'},
            {opacity:1, transform:'translateX(0)'}
        ], 175);
        play(pills, root, root.querySelector('.egm-npc-pill.is-active'), 'egm-role-in', [
            {transform:'scale(.946)'}, {transform:'scale(1)'}
        ], 205);
    } else if (kind === 'stamp') {
        play(stamps, root, root.querySelector('.egm-follow-stamp'), 'egm-stamp-in', [
            {opacity:.5, transform:'rotate(3deg) scale(1.25)'},
            {opacity:1, transform:'rotate(13deg) scale(.94)', offset:.51},
            {opacity:1, transform:'rotate(11deg) scale(1)'}
        ], 290);
    }
}
