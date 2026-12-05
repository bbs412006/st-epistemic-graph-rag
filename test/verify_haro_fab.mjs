import assert from 'node:assert/strict';
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';
import {
    HARO_FAB_SIZE,
    HARO_EDGE_MARGIN,
    HARO_DEFAULT_BOTTOM,
    clampFabCoords,
    computeSnapState,
    resolveCoordsFromDockState,
    resolveHaroVisualState,
    createHaroFab
} from '../haro_fab.js';

// 1. Both Haro assets are valid non-empty PNG data URLs and distinct
{
    assert.match(HARO_CLOSED_DATA_URL, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
    assert.match(HARO_OPEN_DATA_URL, /^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
    assert.notEqual(HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL);
}

// 2. computeSnapState left/right half snapping and topRatio clamping
{
    const vw = 1280;
    const vh = 800;

    // Left half -> snaps to left: 10
    const leftSnap = computeSnapState(200, 100, vw, vh);
    assert.equal(leftSnap.side, 'left');
    assert.equal(leftSnap.left, HARO_EDGE_MARGIN);
    assert.equal(leftSnap.top, 100);
    assert.ok(leftSnap.topRatio > 0 && leftSnap.topRatio < 1);

    // Exactly at center-left boundary (x + 26 = 639 < 640) -> left
    const midLeft = computeSnapState(613, 400, vw, vh);
    assert.equal(midLeft.side, 'left');

    // Center-right (x + 26 = 640 >= 640) -> right
    const midRight = computeSnapState(614, 400, vw, vh);
    assert.equal(midRight.side, 'right');
    assert.equal(midRight.left, vw - HARO_FAB_SIZE - HARO_EDGE_MARGIN);

    // Out of bounds clamping
    const topClamp = computeSnapState(-50, -30, vw, vh);
    assert.equal(topClamp.left, HARO_EDGE_MARGIN);
    assert.equal(topClamp.top, HARO_EDGE_MARGIN);
    assert.equal(topClamp.topRatio, 0);

    const botClamp = computeSnapState(5000, 5000, vw, vh);
    assert.equal(botClamp.side, 'right');
    assert.equal(botClamp.left, vw - HARO_FAB_SIZE - HARO_EDGE_MARGIN);
    assert.equal(botClamp.top, vh - HARO_FAB_SIZE - HARO_EDGE_MARGIN);
    assert.equal(botClamp.topRatio, 1);

    // clampFabCoords directly
    assert.deepEqual(clampFabCoords(-100, 9999, 390, 844), {
        left: HARO_EDGE_MARGIN,
        top: 844 - HARO_FAB_SIZE - HARO_EDGE_MARGIN
    });
}

// 3. resolveCoordsFromDockState default avoidance (bottom: 162) & responsive resize
{
    const def = resolveCoordsFromDockState(null, 1280, 800);
    assert.equal(def.side, 'right');
    assert.equal(def.left, 1280 - HARO_FAB_SIZE - HARO_EDGE_MARGIN);
    assert.equal(def.top, 800 - HARO_FAB_SIZE - HARO_DEFAULT_BOTTOM);
    assert.notEqual(def.top, 800 - 48 - 96, 'must avoid TRANS-AM FAB default bottom: 96');

    // Mobile portrait (390x844) and landscape (844x390) keep docked edge & stay in bounds
    const saved = { side: 'left', topRatio: 0.75 };
    const portrait = resolveCoordsFromDockState(saved, 390, 844);
    assert.equal(portrait.side, 'left');
    assert.equal(portrait.left, HARO_EDGE_MARGIN);
    assert.ok(portrait.top >= HARO_EDGE_MARGIN && portrait.top <= 844 - HARO_FAB_SIZE - HARO_EDGE_MARGIN);

    const landscape = resolveCoordsFromDockState(saved, 844, 390);
    assert.equal(landscape.side, 'left');
    assert.equal(landscape.left, HARO_EDGE_MARGIN);
    assert.ok(landscape.top >= HARO_EDGE_MARGIN && landscape.top <= 390 - HARO_FAB_SIZE - HARO_EDGE_MARGIN);
}

// 4. resolveHaroVisualState covers all state combinations
{
    assert.deepEqual(
        resolveHaroVisualState({ enabled: false, running: false, panelOpen: false, hovered: false, dragging: false, idleDocked: true, side: 'right' }),
        { state: 'off', ears: 'closed', docked: 'right' }
    );
    assert.deepEqual(
        resolveHaroVisualState({ enabled: true, running: true, panelOpen: false, hovered: false, dragging: false, idleDocked: true, side: 'right' }),
        { state: 'running', ears: 'open', docked: 'none' }
    );
    assert.deepEqual(
        resolveHaroVisualState({ enabled: true, running: false, panelOpen: true, hovered: false, dragging: false, idleDocked: true, side: 'left' }),
        { state: 'on', ears: 'open', docked: 'none' }
    );
    assert.deepEqual(
        resolveHaroVisualState({ enabled: true, running: false, panelOpen: false, hovered: true, dragging: false, idleDocked: true, side: 'left' }),
        { state: 'on', ears: 'open', docked: 'none' }
    );
    assert.deepEqual(
        resolveHaroVisualState({ enabled: true, running: false, panelOpen: false, hovered: false, dragging: true, idleDocked: true, side: 'left' }),
        { state: 'on', ears: 'closed', docked: 'none' }
    );
    assert.deepEqual(
        resolveHaroVisualState({ enabled: true, running: false, panelOpen: false, hovered: false, dragging: false, idleDocked: true, side: 'left' }),
        { state: 'on', ears: 'closed', docked: 'left' }
    );
}

// 5. createHaroFab click compatibility, double-toggle guard, drag-click guard, and unmount cleanup
{
    const listeners = new Map();
    const removed = [];
    const fakeButton = {
        id: '',
        type: '',
        className: '',
        style: {},
        dataset: {},
        hidden: false,
        title: '',
        innerHTML: '',
        isConnected: true,
        setAttribute() {},
        setPointerCapture() {},
        releasePointerCapture() {},
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
            removed.push(type);
            listeners.get(type)?.delete(fn);
        },
        remove() { this.isConnected = false; },
        dispatch(type, ev = {}) {
            for (const fn of [...(listeners.get(type) || [])]) fn(ev);
        }
    };
    const origDocument = globalThis.document;
    const origWindow = globalThis.window;
    const origLocalStorage = globalThis.localStorage;
    const store = new Map();
    globalThis.localStorage = {
        getItem: k => store.has(k) ? store.get(k) : null,
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: k => store.delete(k)
    };
    globalThis.window = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {}
    };
    globalThis.document = {
        body: { appendChild() {} },
        documentElement: { clientWidth: 1280, clientHeight: 800 },
        getElementById: () => null,
        createElement: () => fakeButton
    };

    try {
        let toggles = 0;
        const fab = createHaroFab({
            onToggle: () => { toggles++; },
            idleDelayMs: 60000
        });
        assert.equal(fab.mount(), true);

        // 5a. Programmatic .click() triggers onToggle exactly once
        fakeButton.dispatch('click', {});
        assert.equal(toggles, 1, 'programmatic click must trigger onToggle once');

        // 5b. Real pointerdown + pointerup + synthetic click triggers onToggle exactly once (not twice!)
        fakeButton.dispatch('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, clientX: 500, clientY: 500 });
        fakeButton.dispatch('pointerup', { pointerId: 1, clientX: 501, clientY: 501 });
        fakeButton.dispatch('click', {});
        assert.equal(toggles, 2, 'pointerdown+pointerup+click must trigger onToggle only once');

        // 5c. Drag (pointerdown + pointermove > threshold + pointerup) + synthetic click triggers onToggle 0 times
        fakeButton.dispatch('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 2, clientX: 500, clientY: 500 });
        fakeButton.dispatch('pointermove', { pointerId: 2, clientX: 200, clientY: 300, cancelable: true, preventDefault() {} });
        fakeButton.dispatch('pointerup', { pointerId: 2, clientX: 200, clientY: 300 });
        fakeButton.dispatch('click', {});
        assert.equal(toggles, 2, 'drag release followed by synthetic click must trigger onToggle 0 times');

        // 5d. unmount() removes click listener (and subsequent click does nothing)
        fab.unmount();
        assert.ok(removed.includes('click'), 'unmount must remove click listener');
        fakeButton.dispatch('click', {});
        assert.equal(toggles, 2, 'click after unmount must not trigger onToggle');
    } finally {
        globalThis.document = origDocument;
        globalThis.window = origWindow;
        globalThis.localStorage = origLocalStorage;
    }
}

console.log('verify_haro_fab: ok');
