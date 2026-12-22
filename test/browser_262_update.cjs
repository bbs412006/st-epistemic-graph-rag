// Real memory panel and navigation, isolated local responses shaped like TauriTavern.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shell, css, hostCss, modules, bootstrap, version, opts } = require('./browser_170.cjs');

async function exercise(browser, width) {
    const touch = width < 600;
    const page = await browser.newPage({ viewport:{width,height:820}, isMobile:touch, hasTouch:touch });
    const errors = [], requests = [];
    let visits = 0;
    page.setDefaultTimeout(7000);
    page.on('pageerror', e => errors.push(e.message));
    try {
        await page.route('**/*', route => {
            if (route.request().isNavigationRequest()) {
                visits++;
                return route.fulfill({ contentType:'text/html', body:shell });
            }
            return route.abort();
        });
        await page.goto('https://haro.invalid/');
        if (hostCss) await page.addStyleTag({ content:hostCss });
        await page.addStyleTag({ content:css });
        const global = !touch;
        await page.evaluate(bootstrap, { sources:modules, nativeStorage:true,
            extensionTypes:{ 'third-party/st-epistemic-graph-rag': global ? 'global' : 'local' } });
        await page.exposeFunction('track', (url, body) => requests.push({ url, body }));
        await page.evaluate(async light => {
            window.runtime = await import('haro/runtime_state.js');
            document.body.insertAdjacentHTML('beforeend', '<textarea id="send_textarea"></textarea>');
            window.fetch = async (url, options) => {
                await window.track(url, JSON.parse(options.body));
                if (url.endsWith('/version')) {
                    if (window.unmanaged) return Response.json({ currentCommitHash:'', currentBranchName:'', remoteUrl:'', isUpToDate:true });
                    return Response.json({ currentCommitHash:'1234567', currentBranchName:'dev',
                        remoteUrl:'https://secret@repo.invalid', isUpToDate: !window.available });
                }
                if (window.fail) return new Response('https://secret@repo.invalid', { status:403 });
                return new Promise(resolve => {
                    window.finishUpdate = () => resolve(Response.json({ shortCommitHash:'2345678', isUpToDate:false }));
                });
            };
            story.ctx.extensionSettings['st-epistemic-graph-rag'].uiTheme = light ? 'paper-light' : 'haro-blue';
            story.ui.openMemoryCenter();
        }, width === 390);
        const badge = page.locator('.egm-version');
        const notice = page.locator('[data-state=notice]');
        const state = name => page.locator('.egm-version[data-update="' + name + '"]').waitFor();
        const click = () => touch ? badge.tap() : badge.press('Enter');
        const pulls = () => requests.filter(r => r.url === '/api/extensions/update').length;
        await state('current');
        assert.match(await badge.getAttribute('aria-label'), /已是最新/);
        await page.evaluate(() => {
            story.ui.refreshMemoryPanel();
            document.querySelector('.egm-close').click();
            story.ui.openMemoryCenter();
            window.unmanaged = true;
        });
        await state('current');
        assert.equal(requests.length, 1);
        await click();
        await state('unmanaged');
        assert.match(await notice.textContent(), /手动更新/);
        await page.evaluate(() => { window.unmanaged = false; window.available = true; });
        await click();
        await state('available');
        assert.equal(await badge.textContent(), 'v' + version + '有更新');
        assert.equal(pulls(), 0);
        const fits = await badge.evaluate(el => {
            const box = el.getBoundingClientRect();
            return box.right <= el.parentElement.getBoundingClientRect().right &&
                box.right < document.querySelector('.egm-quick-tools').getBoundingClientRect().left &&
                el.querySelector('span').getBoundingClientRect().right <= box.right &&
                el.querySelector('span').getBoundingClientRect().bottom <= box.bottom;
        });
        assert.ok(fits, 'uncropped update label at ' + width);
        if (opts.screenshots) await page.locator('.egm-header').screenshot({ path:path.join(opts.screenshots,'update-'+width+'.png') });
        await page.evaluate(() => { runtime.jobState.foregroundChat = story.ctx.chatId; });
        await click();
        assert.match(await notice.textContent(), /正在生成/);
        await page.evaluate(() => { runtime.jobState.foregroundChat = ''; runtime.storeState.graphWrites.add('saving'); });
        await click();
        assert.match(await notice.textContent(), /记忆或联动任务/);
        await page.evaluate(() => {
            runtime.storeState.graphWrites.clear();
            const input = document.querySelector('[data-api="summary"] [data-field="model"]');
            input.value = 'pending';
            input.dispatchEvent(new Event('input', {bubbles:true}));
        });
        await click();
        assert.match(await notice.textContent(), /保存接口/);
        assert.equal(pulls(), 0);
        await page.evaluate(() => {
            document.querySelector('.egm-close').click();
            story.ui.openMemoryCenter();
            window.fail = true;
        });
        await click();
        await state('error');
        assert.match(await notice.textContent(), /权限/);
        assert.doesNotMatch(await notice.textContent(), /secret/);
        assert.equal(visits, 1);
        await page.evaluate(() => { window.fail = false; });
        await click();
        await state('available');
        assert.equal(pulls(), 1);
        await click();
        await state('installing');
        assert.ok(await badge.isDisabled());
        await page.waitForFunction(() => typeof finishUpdate === 'function');
        await badge.evaluate(el => { el.click(); el.click(); });
        assert.equal(pulls(), 2);
        assert.equal(visits, 1);
        if (width === 320) {
            await page.evaluate(() => {
                document.querySelector('#send_textarea').value = '未发送的内容';
                finishUpdate();
            });
            await state('ready');
            assert.match(await notice.textContent(), /未发送/);
            assert.equal(visits, 1);
            await page.evaluate(() => { document.querySelector('#send_textarea').value = ''; });
        }
        await Promise.all([
            page.waitForEvent('load'),
            width === 320 ? click() : page.evaluate(() => finishUpdate()),
        ]);
        assert.equal(visits, 2);
        assert.equal(pulls(), 2);
        for (const req of requests) assert.deepEqual(req.body, { extensionName:'st-epistemic-graph-rag', global });
        assert.deepEqual(errors, []);
        console.log('PASS update, retry, pending edits, busy tasks, single reload at ' + width + 'px');
    } finally { await page.close(); }
}

(async () => {
    if (opts.screenshots) fs.mkdirSync(opts.screenshots, { recursive:true });
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({executablePath});
    try {
        for (const width of opts.widths.split(',').map(Number)) await exercise(browser, width);
    } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
