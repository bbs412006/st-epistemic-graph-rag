// Real Chromium performance, zero-jump GPU pan/zoom, and 80-character stress test
// for the Relation Chart (relation_chart.js / relation_chart.css / persona_link.js).
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { shell, css, modules, bootstrap } = require('./browser_170.cjs');

async function verify(browser, width) {
    const page = await browser.newPage({
        offline: true,
        viewport: { width, height: 850 },
        hasTouch: true,
        isMobile: width < 600
    });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => {
        if (msg.type() === 'error') errors.push(msg.text());
    });
    page.setDefaultTimeout(10000);

    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        await page.evaluate(bootstrap, { sources: modules });

        // 1. 3-character scenario (reproduces the user's exact 3-node drag lag report)
        await page.evaluate(async () => {
            const { ctx, handlers, g, ui } = window.story;
            Object.assign(ctx, {
                chatId: 'rel-perf-3node',
                name1: '萧既白',
                name2: '昆仑旧梦',
                chatMetadata: {},
                chat: [
                    { is_user: true, name: '萧既白', mes: '带我去昆仑吧。', extra: {} },
                    { is_user: false, name: '昆仑旧梦', swipe_id: 0, extra: {}, mes: '洛玉衡与血玲珑均在殿内。' }
                ]
            });
            await handlers.get('CHAT_CHANGED')();
            g.bindPersona({ name1: '萧既白', user_avatar: 'xiao.png', chat: ctx.chat });
            g.registerNpc('洛玉衡');
            g.registerNpc('血玲珑');
            g._writeRelation('洛玉衡', '萧既白', { kind: '旧主', stance: '口硬心软', polarity: 'tense', note: '暗中关切' }, { floor: 1, source: 'story' });
            g._writeRelation('萧既白', '洛玉衡', { kind: '故友', stance: '信任', polarity: 'positive', note: '托付后背' }, { floor: 1, source: 'story' });
            g._writeRelation('血玲珑', '洛玉衡', { kind: '宿敌', stance: '敌视', polarity: 'hostile', note: '针锋相对' }, { floor: 1, source: 'story' });
            ui.openMemoryCenter('matrix');
        });

        const root = page.locator('#eg-memory-panel');
        const graphBox = root.locator('[data-state="relationGraph"]');
        await root.locator('[data-action="showRelations"]').click();
        await graphBox.locator('.egm-rc-node[data-id="萧既白"]').waitFor({ state: 'visible' });
        await page.waitForTimeout(450);

        // 0. Verify real nebula WebP & starfield decoded locally and all continuous chart
        //    animations run 100% on GPU compositor (0 LayoutCount & 0 RecalcStyleCount over 400ms).
        const skyState = await graphBox.evaluate(box => {
            const neb = box.querySelector('.egm-rc-nebula-img');
            const dust = box.querySelector('.egm-rc-sky-dust');
            const cam = box.querySelector('.egm-rc-sky-cam');
            const anims = box.getAnimations({ subtree: true })
                .filter(a => a.playState === 'running' && a.effect?.getTiming().iterations === Infinity)
                .map(a => a.animationName);
            return {
                nebLoaded: Boolean(neb?.complete && neb.naturalWidth === 768 && neb.naturalHeight === 768),
                dustLoaded: Boolean(dust?.complete && dust.naturalWidth > 0),
                camTransform: cam?.style.transform || '',
                anims
            };
        });
        assert.equal(skyState.nebLoaded, true, `${width}px: 768x768 real nebula WebP decoded`);
        assert.equal(skyState.dustLoaded, true, `${width}px: parallax starfield decoded`);
        for (const animName of ['egm-rc-nebula-spin', 'egm-rc-nebula-breathe', 'egm-rc-dust-spin', 'egm-rc-breathe', 'egm-rc-orbit', 'egm-rc-travel']) {
            assert.ok(skyState.anims.includes(animName), `${width}px: GPU anim ${animName} running`);
        }

        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Performance.enable');
        const perfBefore = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
        await page.waitForTimeout(400);
        const perfAfter = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
        const idleLayouts = perfAfter.LayoutCount - perfBefore.LayoutCount;
        const idleRecalcs = perfAfter.RecalcStyleCount - perfBefore.RecalcStyleCount;
        assert.equal(idleLayouts, 0, `${width}px idle GPU nebula+chart anims: 0 Layouts over 400ms (got ${idleLayouts})`);
        assert.equal(idleRecalcs, 0, `${width}px idle GPU nebula+chart anims: 0 RecalcStyles over 400ms (got ${idleRecalcs})`);

        // Verify zoom reactively scales & rotates .egm-rc-sky-cam
        const camBeforeZoom = await graphBox.locator('.egm-rc-sky-cam').evaluate(el => el.style.transform);
        await graphBox.locator('[data-rc="zoom-in"]').click();
        const camAfterZoom = await graphBox.locator('.egm-rc-sky-cam').evaluate(el => el.style.transform);
        assert.notEqual(camAfterZoom, camBeforeZoom, `${width}px: skyCam reacts to zoom`);
        assert.match(camAfterZoom, /scale3d\(1\.0[78]\d*,/, `${width}px: skyCam depth-scales on zoom`);
        assert.match(camAfterZoom, /rotate\(-?\d+\.\d+deg\)/, `${width}px: skyCam swirls on zoom`);
        await graphBox.locator('[data-rc="zoom-fit"]').click();
        await page.waitForTimeout(320);

        // Helper: run an instrumented drag inside the browser and measure reflows,
        // SVG attribute writes, panning state, and exact preview -> commit pixel jump.
        const runDragCheck = async (label, dx, dy, steps = 30) => {
            return graphBox.evaluate(async (box, { dx, dy, steps }) => {
                const plot = box.querySelector('.egm-rc-plot');
                const stage = box.querySelector('.egm-rc-stage');
                const svg = stage.querySelector('svg');
                const viewport = svg.querySelector('.egm-rc-viewport');
                const centerNode = svg.querySelector('.egm-rc-node[data-id="萧既白"]');
                const rect = svg.getBoundingClientRect();
                const startX = rect.left + rect.width * 0.5;
                const startY = rect.top + rect.height * 0.5;

                const origGetRect = Element.prototype.getBoundingClientRect;
                const origSetAttr = Element.prototype.setAttribute;
                let rectsDuringMove = 0;
                let viewportWritesDuringMove = 0;
                let inMovePhase = false;

                Element.prototype.getBoundingClientRect = function (...args) {
                    if (inMovePhase) rectsDuringMove++;
                    return origGetRect.apply(this, args);
                };
                Element.prototype.setAttribute = function (name, val) {
                    if (inMovePhase && this === viewport && name === 'transform') {
                        viewportWritesDuringMove++;
                    }
                    return origSetAttr.apply(this, arguments);
                };

                try {
                    const t0 = performance.now();
                    svg.dispatchEvent(new PointerEvent('pointerdown', {
                        bubbles: true, pointerId: 11, pointerType: 'mouse', button: 0,
                        clientX: startX, clientY: startY
                    }));
                    inMovePhase = true;
                    for (let i = 1; i <= steps; i++) {
                        window.dispatchEvent(new PointerEvent('pointermove', {
                            bubbles: true, pointerId: 11, pointerType: 'mouse', button: 0,
                            clientX: startX + (dx * i) / steps,
                            clientY: startY + (dy * i) / steps
                        }));
                    }
                    // Wait one rAF so GPU preview transform flushes before sampling.
                    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                    inMovePhase = false;
                    const moveElapsedMs = performance.now() - t0;

                    const panningActive = plot.classList.contains('is-panning');
                    const previewStageTransform = stage.style.transform;
                    const previewBox = origGetRect.call(centerNode);

                    window.dispatchEvent(new PointerEvent('pointerup', {
                        bubbles: true, pointerId: 11, pointerType: 'mouse', button: 0,
                        clientX: startX + dx, clientY: startY + dy
                    }));
                    const committedBox = origGetRect.call(centerNode);
                    const panningCleared = !plot.classList.contains('is-panning') && !stage.style.transform;
                    const committedViewportTransform = viewport.getAttribute('transform');

                    return {
                        rectsDuringMove,
                        viewportWritesDuringMove,
                        moveElapsedMs,
                        panningActive,
                        previewStageTransform,
                        panningCleared,
                        committedViewportTransform,
                        jumpX: Math.abs(committedBox.left - previewBox.left),
                        jumpY: Math.abs(committedBox.top - previewBox.top)
                    };
                } finally {
                    Element.prototype.getBoundingClientRect = origGetRect;
                    Element.prototype.setAttribute = origSetAttr;
                }
            }, { dx, dy, steps });
        };

        // 1a. Pure pan at 100% zoom
        const pan100 = await runDragCheck('100%', 85, -42, 30);
        assert.equal(pan100.rectsDuringMove, 0, `${width}px pan@100%: 0 getBoundingClientRect calls during pointermove`);
        assert.equal(pan100.viewportWritesDuringMove, 0, `${width}px pan@100%: 0 SVG viewport transform writes during pointermove`);
        assert.equal(pan100.panningActive, true, `${width}px pan@100%: .is-panning active during drag`);
        assert.match(pan100.previewStageTransform, /^translate3d\(/, `${width}px pan@100%: GPU translate3d preview active`);
        assert.equal(pan100.panningCleared, true, `${width}px pan@100%: preview cleared cleanly on pointerup`);
        assert.ok(pan100.committedViewportTransform, `${width}px pan@100%: committed SVG transform written`);
        assert.ok(pan100.jumpX < 0.75 && pan100.jumpY < 0.75,
            `${width}px pan@100%: preview->commit jump must be <0.75px (got dx=${pan100.jumpX.toFixed(3)}, dy=${pan100.jumpY.toFixed(3)})`);

        // 1b. Pan while zoomed in (149% zoom -> non-identity committedZoom + non-zero offset)
        await graphBox.locator('[data-rc="zoom-in"]').click();
        await graphBox.locator('[data-rc="zoom-in"]').click();
        const pan149 = await runDragCheck('149%', -64, 38, 30);
        assert.equal(pan149.rectsDuringMove, 0, `${width}px pan@149%: 0 getBoundingClientRect calls during pointermove`);
        assert.equal(pan149.viewportWritesDuringMove, 0, `${width}px pan@149%: 0 SVG viewport transform writes during pointermove`);
        assert.ok(pan149.jumpX < 0.75 && pan149.jumpY < 0.75,
            `${width}px pan@149%: preview->commit jump must be <0.75px (got dx=${pan149.jumpX.toFixed(3)}, dy=${pan149.jumpY.toFixed(3)})`);

        // 1c. Wheel zoom burst: 0 reflows after 1st wheel, GPU preview -> crisp commit with <0.75px jump
        const wheelRes = await graphBox.evaluate(async (box) => {
            const stage = box.querySelector('.egm-rc-stage');
            const svg = stage.querySelector('svg');
            const viewport = svg.querySelector('.egm-rc-viewport');
            const centerNode = svg.querySelector('.egm-rc-node[data-id="萧既白"]');
            const rect = svg.getBoundingClientRect();
            const cx = rect.left + rect.width * 0.62;
            const cy = rect.top + rect.height * 0.44;

            const origGetRect = Element.prototype.getBoundingClientRect;
            let rectCalls = 0;
            Element.prototype.getBoundingClientRect = function (...args) {
                rectCalls++;
                return origGetRect.apply(this, args);
            };
            try {
                for (let i = 0; i < 8; i++) {
                    svg.dispatchEvent(new WheelEvent('wheel', {
                        bubbles: true, cancelable: true, deltaY: -100, clientX: cx, clientY: cy
                    }));
                }
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                const previewTransform = stage.style.transform;
                const previewBox = origGetRect.call(centerNode);
                const callsDuringBurst = rectCalls;
                await new Promise(r => setTimeout(r, 220));
                const committedBox = origGetRect.call(centerNode);
                const cleared = !stage.style.transform && !box.querySelector('.egm-rc-plot').classList.contains('is-panning');
                return {
                    callsDuringBurst,
                    previewTransform,
                    cleared,
                    viewportTransform: viewport.getAttribute('transform'),
                    jumpX: Math.abs(committedBox.left - previewBox.left),
                    jumpY: Math.abs(committedBox.top - previewBox.top)
                };
            } finally {
                Element.prototype.getBoundingClientRect = origGetRect;
            }
        });
        assert.equal(wheelRes.callsDuringBurst, 1, `${width}px wheel burst: only 1 initial getBoundingClientRect across 8 wheel events`);
        assert.match(wheelRes.previewTransform, /scale\(/, `${width}px wheel burst: GPU scale preview active`);
        assert.equal(wheelRes.cleared, true, `${width}px wheel burst: auto-committed cleanly after settle`);
        assert.ok(wheelRes.jumpX < 0.75 && wheelRes.jumpY < 0.75,
            `${width}px wheel burst: preview->commit jump must be <0.75px (got dx=${wheelRes.jumpX.toFixed(3)}, dy=${wheelRes.jumpY.toFixed(3)})`);

        // 1d. 2-finger pinch + 2->1 finger pan handoff
        const pinchRes = await graphBox.evaluate(async (box) => {
            const stage = box.querySelector('.egm-rc-stage');
            const svg = stage.querySelector('svg');
            const centerNode = svg.querySelector('.egm-rc-node[data-id="萧既白"]');
            const rect = svg.getBoundingClientRect();
            const mx = rect.left + rect.width * 0.5;
            const my = rect.top + rect.height * 0.5;

            const origGetRect = Element.prototype.getBoundingClientRect;
            let moveRectCalls = 0;
            let counting = false;
            Element.prototype.getBoundingClientRect = function (...args) {
                if (counting) moveRectCalls++;
                return origGetRect.apply(this, args);
            };
            try {
                svg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 21, pointerType: 'touch', clientX: mx - 35, clientY: my }));
                svg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 22, pointerType: 'touch', clientX: mx + 35, clientY: my }));
                counting = true;
                for (let i = 1; i <= 10; i++) {
                    const spread = 35 + i * 5;
                    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 21, pointerType: 'touch', clientX: mx - spread, clientY: my }));
                    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 22, pointerType: 'touch', clientX: mx + spread, clientY: my }));
                }
                // Lift finger 22 -> transition smoothly into 1-finger pan with finger 21
                window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 22, pointerType: 'touch', clientX: mx + 85, clientY: my }));
                for (let i = 1; i <= 5; i++) {
                    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 21, pointerType: 'touch', clientX: mx - 85 + i * 8, clientY: my + i * 4 }));
                }
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                counting = false;
                const previewBox = origGetRect.call(centerNode);
                window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 21, pointerType: 'touch', clientX: mx - 45, clientY: my + 20 }));
                const committedBox = origGetRect.call(centerNode);
                return {
                    moveRectCalls,
                    jumpX: Math.abs(committedBox.left - previewBox.left),
                    jumpY: Math.abs(committedBox.top - previewBox.top)
                };
            } finally {
                Element.prototype.getBoundingClientRect = origGetRect;
            }
        });
        assert.equal(pinchRes.moveRectCalls, 0, `${width}px pinch+handoff: 0 getBoundingClientRect during moves`);
        assert.ok(pinchRes.jumpX < 0.75 && pinchRes.jumpY < 0.75,
            `${width}px pinch+handoff: preview->commit jump <0.75px (got dx=${pinchRes.jumpX.toFixed(3)}, dy=${pinchRes.jumpY.toFixed(3)})`);

        // 1e. Reset zoom & verify normal node clicks still work after dragging
        await graphBox.locator('[data-rc="zoom-fit"]').click();
        await graphBox.locator('.egm-rc-node[data-id="血玲珑"]').click();
        await graphBox.locator('.egm-rc-record[data-from="血玲珑"][data-to="洛玉衡"]').waitFor({ state: 'visible' });

        // 2. 80-character, 150-edge, 400-fact stress test
        const stress = await page.evaluate(async () => {
            const { ctx, handlers, g, ui } = window.story;
            Object.assign(ctx, {
                chatId: 'rel-perf-80npc',
                name1: '林舟',
                name2: '群像长篇',
                chatMetadata: {},
                chat: Array.from({ length: 20 }, (_, i) => ({
                    is_user: i % 2 === 0,
                    name: i % 2 === 0 ? '林舟' : '群像长篇',
                    swipe_id: 0,
                    extra: {},
                    mes: `第 ${i} 楼剧情推进。`
                }))
            });
            await handlers.get('CHAT_CHANGED')();
            g.bindPersona({ name1: '林舟', user_avatar: 'lin.png', chat: ctx.chat });

            const surnames = ['沈','陆','唐','苏','顾','叶','白','程','周','秦','温','谢','傅','许','江','宋'];
            const polarities = ['intimate','positive','reverent','neutral','ambivalent','estranged','tense','fearful','hostile'];
            const names = [];
            for (let i = 0; i < 80; i++) {
                const name = `${surnames[i % surnames.length]}角色${String(i + 1).padStart(2, '0')}`;
                names.push(name);
                g.registerNpc(name);
            }
            // Connect first 30 into a rich 150-edge network; leave 50 as disconnected islands
            for (let i = 0; i < 30; i++) {
                g._writeRelation(names[i], '林舟', {
                    kind: '同门', stance: '熟识', polarity: polarities[i % polarities.length], note: `人物 ${i} 看法`
                }, { floor: 1 + (i % 15), source: 'story' });
                if (i < 15) {
                    g._writeRelation('林舟', names[i], {
                        kind: '同伴', stance: '信赖', polarity: 'positive', note: `对 ${names[i]} 评价`
                    }, { floor: 2 + (i % 12), source: 'story' });
                }
                for (let k = 1; k <= 3; k++) {
                    const target = names[(i + k) % 30];
                    g._writeRelation(names[i], target, {
                        kind: '同僚', stance: '往来', polarity: polarities[(i + k) % polarities.length], note: '互相照应'
                    }, { floor: 3 + (i % 10), source: 'story' });
                }
            }
            // Seed 400 facts with epistemic grants to exercise inspectRelationPair Top-K path
            const facts = [];
            const grants = [];
            for (let f = 0; f < 400; f++) {
                const fid = `f_stress_${f}`;
                facts.push({
                    id: fid,
                    shortId: `f${f + 1}`,
                    category: f % 5 === 0 ? 'reveal' : 'event',
                    isSecret: f % 7 === 0,
                    content: f % 10 === 0 ? `林舟与${names[0]}共同商议第${f}号密档。` : `第${f}条江湖传闻记录。`,
                    entities: [names[0], '林舟']
                });
                if (f % 3 !== 0) grants.push({ npcId: names[0], factId: fid, sourceType: 'WITNESS', learnedAtMsg: 1 + (f % 18) });
                if (f % 2 === 0) grants.push({ npcId: '林舟', factId: fid, sourceType: 'ACTOR', learnedAtMsg: 1 + (f % 18) });
            }
            await g.ingestEvent({
                event: { id: 'ev_stress', messageId: 18, participants: ['林舟', names[0], names[1]] },
                facts,
                epistemicGrants: grants
            });

            ui.openMemoryCenter('matrix');
            const showRelBtn = document.querySelector('#eg-memory-panel [data-action="showRelations"]');
            const tOpen0 = performance.now();
            showRelBtn.click();
            const openMs = performance.now() - tOpen0;

            const tRefresh0 = performance.now();
            for (let r = 0; r < 10; r++) ui.refreshMemoryPanel();
            const unchangedRefreshAvgMs = (performance.now() - tRefresh0) / 10;

            const panel = document.querySelector('#eg-memory-panel [data-state="relationGraph"]');
            const initialIslandButtons = panel.querySelectorAll('.egm-rc-people [data-rc="person"]').length;
            const hasExpandBtn = Boolean(panel.querySelector('[data-rc="expand-islands"]'));

            return { openMs, unchangedRefreshAvgMs, initialIslandButtons, hasExpandBtn };
        });

        assert.equal(stress.initialIslandButtons, 24, `${width}px 80-NPC: islands band capped to 24 initially`);
        assert.equal(stress.hasExpandBtn, true, `${width}px 80-NPC: expand-islands button rendered for remaining 26 islands`);

        // Click expand -> all 50 disconnected characters appear; click collapse -> back to 24
        await graphBox.locator('[data-rc="expand-islands"]').click();
        assert.equal(await graphBox.locator('.egm-rc-people [data-rc="person"]').count(), 50, `${width}px 80-NPC: expand reveals all 50 islands`);
        await graphBox.locator('[data-rc="collapse-islands"]').click();
        assert.equal(await graphBox.locator('.egm-rc-people [data-rc="person"]').count(), 24, `${width}px 80-NPC: collapse restores 24 cap`);

        // Stress drag on the 80-NPC chart (40 move events)
        const stressDrag = await graphBox.evaluate(async (box) => {
            const stage = box.querySelector('.egm-rc-stage');
            const svg = stage.querySelector('svg');
            const rect = svg.getBoundingClientRect();
            const sx = rect.left + rect.width * 0.5;
            const sy = rect.top + rect.height * 0.5;
            const origGetRect = Element.prototype.getBoundingClientRect;
            let moveRects = 0;
            let inMove = false;
            Element.prototype.getBoundingClientRect = function (...args) {
                if (inMove) moveRects++;
                return origGetRect.apply(this, args);
            };
            try {
                const t0 = performance.now();
                svg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 31, pointerType: 'mouse', button: 0, clientX: sx, clientY: sy }));
                inMove = true;
                for (let i = 1; i <= 40; i++) {
                    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 31, pointerType: 'mouse', button: 0, clientX: sx + i * 2, clientY: sy - i }));
                }
                const moveSyncMs = performance.now() - t0;
                inMove = false;
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 31, pointerType: 'mouse', button: 0, clientX: sx + 80, clientY: sy - 40 }));
                return { moveRects, moveSyncMs };
            } finally {
                Element.prototype.getBoundingClientRect = origGetRect;
            }
        });
        assert.equal(stressDrag.moveRects, 0, `${width}px 80-NPC drag: 0 getBoundingClientRect during 40 moves`);
        assert.ok(stressDrag.moveSyncMs < 80, `${width}px 80-NPC drag: 40 pointermoves processed in ${stressDrag.moveSyncMs.toFixed(2)}ms (<80ms)`);

        assert.deepEqual(errors, [], `${width}px: zero runtime errors`);
        console.log(
            `Relation perf & 80-NPC stress passed at ${width}px | ` +
            `pan@100% jump=(${pan100.jumpX.toFixed(2)},${pan100.jumpY.toFixed(2)})px, ` +
            `pan@149% jump=(${pan149.jumpX.toFixed(2)},${pan149.jumpY.toFixed(2)})px, ` +
            `wheel jump=(${wheelRes.jumpX.toFixed(2)},${wheelRes.jumpY.toFixed(2)})px, ` +
            `80-NPC open=${stress.openMs.toFixed(1)}ms, noop-refresh=${stress.unchangedRefreshAvgMs.toFixed(2)}ms, ` +
            `40-move-sync=${stressDrag.moveSyncMs.toFixed(2)}ms`
        );
    } finally {
        await page.close();
    }
}

(async () => {
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
        for (const width of [1280, 390]) {
            await verify(browser, width);
        }
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
