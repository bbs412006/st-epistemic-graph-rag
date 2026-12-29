// Offline Chromium. node test/browser_motion.cjs [--widths 320,390,1024] [--host-css path/to/ST/public]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { shell, css, hostCss, modules, bootstrap, opts } = require('./browser_170.cjs');

async function exercise(page, reduced) {
    const panel = page.locator('#eg-memory-panel');
    const tab = name => '[data-tab="' + name + '"]';
    const role = name => name === '林舟' ? '[data-action="selectPersona"]' :
        '[data-action="selectNpc"][data-npc-id="' + name + '"]';
    const settle = () => panel.evaluate(el => Promise.allSettled(el.getAnimations({subtree:true})
        .filter(a => a.playState === 'running' && a.effect.getComputedTiming().endTime < 600)
        .map(a => a.finished)));

    // Sample in the input frame. Multiple selectors model rapid switches before paint.
    const press = (...selectors) => panel.evaluate((el, selectors) => {
        if (!selectors.length) window.story.ui.refreshMemoryPanel();
        for (const selector of selectors) el.querySelector(selector).click();
        const effects = el.getAnimations({subtree:true});
        return {
            pages: effects.filter(a => a.animationName === 'egm-page-in').map(a => a.effect.target.dataset.tabpanel),
            roles: effects.filter(a => a.id === 'egm-role-in').length,
            sliding: el.querySelector('.egm-tabs').getAnimations({subtree:true})
                .some(a => a.transitionProperty === 'transform')
        };
    }, selectors);
    const idle = {pages:[], roles:0, sliding:false};
    const checkTrack = async (selector, selected) => {
        await settle();
        const track = panel.locator(selector);
        assert.equal(await track.locator('> .is-active').count(), 1, selector);
        assert.equal(await track.locator('> ' + selected + '.is-active').isVisible(), true, selected);
        const offset = await track.evaluate(el => {
            const style = getComputedStyle(el, '::before');
            if (style.content === 'none' || style.backgroundImage === 'none') return null;
            const first = el.firstElementChild.getBoundingClientRect();
            const active = el.querySelector('.is-active').getBoundingClientRect();
            const dx = new DOMMatrixReadOnly(style.transform).m41;
            return Math.max(Math.abs(first.x + dx - active.x), Math.abs(parseFloat(style.width) - active.width));
        });
        if (reduced) assert.equal(offset, null, selector);
        else assert.ok(offset !== null && offset < 1, selector + ' indicator offset: ' + offset);
    };

    await settle();
    for (const name of ['settings', 'overview', 'data', 'logs', 'backfill', 'matrix', 'memories']) {
        const target = tab(name);
        assert.deepEqual(await press(target), reduced ? idle : {pages:[name], roles:0, sliding:true}, name);
        await checkTrack('.egm-tabs', target + '[aria-selected="true"]');
        assert.equal(await panel.locator('[role="tabpanel"]:visible').getAttribute('data-tabpanel'), name);
        assert.deepEqual(await press(), idle, 'refresh on ' + name);
        if (name === 'logs') {
            const filter = reduced ? '[data-log-filter="recall"]' : '[data-log-filter="op"]';
            await press(filter);
            await checkTrack('.egm-logs-controls .egm-filter-pills', filter);
        }
        if (name === 'matrix') {
            const view = reduced ? '[data-matrix-view="cards"]' : '[data-matrix-view="table"]';
            await press(view);
            await checkTrack('.egm-mx-view-switch', view);
            for (const action of ['showRelations','showKnowledge']) {
                const toggle = '[data-action="' + action + '"]';
                await press(toggle);
                await checkTrack('.egm-mx-sections', toggle);
            }
        }
    }
    // The last selection wins. Repeated switches should never accumulate per-row effects.
    for (const names of [['林舟'], ['陆离'], ['沈星','陆离','沈星']]) {
        const name = names.at(-1);
        assert.deepEqual(await press(...names.map(role)), {...idle, roles:reduced ? 0 : 2}, name);
        await settle();
        assert.equal(await panel.locator('.egm-persona-name:visible,.egm-npc-compact-name:visible').innerText(), name);
        assert.equal(await panel.locator(role(name)).getAttribute('aria-pressed'), 'true');
        assert.deepEqual(await press(), idle, 'refresh on ' + name);
        assert.deepEqual(await press(role(name)), idle, 'same role ' + name);
    }
    const list = panel.locator('[data-wb="npcCommitmentsList"]');
    if (!await list.isVisible()) await press('[data-action="openFollowups"]');
    const resolve = status => list.locator('[data-action="resolveCommitment"][data-status="' + status + '"]');
    const stamp = list.locator('.egm-follow-stamp');
    await resolve('fulfilled').click();
    await stamp.waitFor();
    assert.equal(await stamp.innerText(), '已兑现');
    await settle();
    await press();
    await resolve('open').click();
    await resolve('fulfilled').waitFor();
    assert.equal(await stamp.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.stamps.splice(0)), reduced ? [] : ['已兑现']);
}

async function scenario(browser, width) {
    const page = await browser.newPage({offline:true, viewport:{width, height:850}, isMobile:width < 720,
        hasTouch:width < 720, reducedMotion:'no-preference'});
    const errors = [];
    page.on('pageerror', e => errors.push(e.stack));
    page.setDefaultTimeout(6000);
    try {
        await page.setContent(shell);
        if (hostCss) await page.addStyleTag({content:hostCss + '\n#extensionsMenu {display:block!important; inset:0 auto auto 0!important}'});
        await page.addStyleTag({content:css});
        await page.evaluate(bootstrap, {sources:modules});
        // Record the actual asynchronous stamp, even if it finishes before the next Playwright command.
        await page.evaluate(() => {
            window.stamps = [];
            const animate = Element.prototype.animate;
            Element.prototype.animate = function(...args) {
                const animation = animate.apply(this, args);
                if (animation.id === 'egm-stamp-in') window.stamps.push(this.textContent);
                return animation;
            };
        });
        await page.locator('#eg-memory-wand-entry').click();
        await page.evaluate(() => document.fonts.ready);
        await exercise(page, false);
        await page.emulateMedia({reducedMotion:'reduce'});
        await exercise(page, true);
        assert.deepEqual(errors, []);
        console.log('Panel motion, live reduced motion and commitment state passed at ' + width + 'px');
    } finally { await page.close(); }
}

(async () => {
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({executablePath, headless:true});
    try {
        for (const width of opts.widths.split(',').map(Number)) await scenario(browser, width);
    } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
