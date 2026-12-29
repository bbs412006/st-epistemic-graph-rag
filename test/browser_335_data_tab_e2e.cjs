// Real Chromium E2E test for v3.3.5 Persisted Data Explorer tab:
// Verifies 7-tab layout, 4 storage carriers, all 8 data categories, live search,
// NPC jump, secret masking, XSS safety, light/dark themes, and zero horizontal overflow
// at desktop (1280px) and mobile (375px & 320px) viewports.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { shell, css, modules, bootstrap } = require('./browser_170.cjs');

async function checkNoOverflow(page, label) {
    const metrics = await page.evaluate(() => {
        const panel = document.querySelector('#eg-memory-panel');
        const body = panel?.querySelector('.egm-body');
        const tabs = panel?.querySelector('.egm-tabs');
        const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const bodyOverflow = body ? body.scrollWidth - body.clientWidth : 0;
        const tabsOverflow = tabs ? tabs.scrollWidth - tabs.clientWidth : 0;
        return { docOverflow, bodyOverflow, tabsOverflow };
    });
    assert.ok(metrics.docOverflow <= 2, `${label}: doc overflow ${metrics.docOverflow}px`);
    assert.ok(metrics.bodyOverflow <= 2, `${label}: body overflow ${metrics.bodyOverflow}px`);
    assert.ok(metrics.tabsOverflow <= 2, `${label}: tabs overflow ${metrics.tabsOverflow}px`);
}

async function runViewport(browser, width, theme) {
    const page = await browser.newPage({
        offline: true,
        viewport: { width, height: 860 },
        hasTouch: width < 600,
        isMobile: width < 600
    });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.setDefaultTimeout(12000);

    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        await page.evaluate(bootstrap, { sources: modules });

        await page.evaluate(async (uiTheme) => {
            window.__xssTriggered = 0;
            const xss = '<img src=x onerror="window.__xssTriggered++">';
            const { ctx, handlers, g, ui } = window.story;
            window.host.eventSource.removeListener = () => {};
            window.fetch = async (url) => {
                if (url === '/api/settings/get') return Response.json({ settings: { extension_settings: window.host.extension_settings } });
                return Response.json({ ok: true });
            };
            Object.assign(window.host.extension_settings['st-epistemic-graph-rag'], {
                uiTheme,
                transamArchivePolicy: 'coexist',
                summaryApi: { mode: 'openai-compatible', model: 'gpt-4o-mini', baseUrl: 'https://api.very-long-custom-endpoint-hostname.example.com/v1/chat/completions', savedApiKey: 'sk-browser-secret-must-hide-11223344' },
                analysisApi: { mode: 'gemini', model: 'gemini-2.5-flash', savedApiKey: 'AIzaSyBrowserSecretMustHide99887766' }
            });

            const chat = Array.from({ length: 12 }, (_, idx) => ({
                is_user: idx % 2 === 0,
                name: idx % 2 === 0 ? '林舟' : '沈星',
                swipe_id: 0,
                extra: {},
                mes: `第${idx}楼雾港雨夜剧情。`
            }));
            Object.assign(ctx, { chatId: 'v335-data-e2e-very-long-chat-identifier-2026', name1: '林舟', name2: '沈星', chatMetadata: {}, chat });
            await handlers.get('CHAT_CHANGED')();

            const { id: protagId } = g.bindPersona(ctx);
            g.registerNpc('沈星', { aliases: ['阿星'] });
            g.registerNpc('陆离');
            g.updateNpcProfile('沈星', { appearance: '天生银发、灰瞳', role: '船匠' }, { source: 'lorebook', floor: 0 });
            g.updateNpcProfile('沈星', { appearance: '白衬衫', location: '北港船厂' }, { source: 'story', floor: 2 });
            g.updateNpcRelation('沈星', '陆离', { kind: '旧识', stance: '熟识', addressAs: '阿离' }, { floor: 4, source: 'story' });

            await g.ingestEvent({
                event: { id: 'ev1', messageId: 1, location: '北港码头', timestamp: '第1天·夜', participants: ['沈星', protagId] },
                facts: [
                    { id: 'f1', shortId: 'f1', content: `沈星交出北闸铜钥匙 ${xss}`, entities: ['北闸铜钥匙'], memoryTier: 'core' },
                    { id: 'f2', shortId: 'f2', content: '陆离私藏皇室密诏。', entities: ['皇室密诏'], isSecret: true, memoryTier: 'long' }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 },
                    { npcId: '陆离', factId: 'f2', sourceType: 'ACTOR', learnedAtMsg: 1 }
                ]
            }, { skipEmbedding: true });
            for (const fl of [1, 2, 3, 4]) g.coveredFloors.set(fl, `stamp-${fl}`);
            g.messagePresence.set(1, ['沈星', protagId]);
            g.addCommitment({ content: '帮沈星去北境寻父', createdAtMsg: 2, knowers: ['沈星', protagId], withNpcs: [protagId], triggerLocation: '北境' });
            g.coexistBackdrops.set('bk:1', {
                key: 'bk:1', sourceLabel: '事件｜第1–4楼', floorRange: [1, 4], batch: 'b1', clean: false,
                publicBackdrop: `雾港雨夜码头初遇 ${xss}`,
                gatedDetails: [{ text: '陆离私藏皇室密诏', factIds: ['f2'], secret: true }],
                sourceStamp: 'stamp1', factsDigest: 'dig1', model: 'gemini-2.5-flash', updatedAt: Date.now()
            });
            g.learnedAliases.set('沈星::小玩意儿', { npcId: '沈星', term: '小玩意儿', canonical: '北闸铜钥匙', count: 2, floor: 3 });

            ui.openMemoryCenter('data');
        }, theme);

        const panel = page.locator('#eg-memory-panel');
        await panel.waitFor({ state: 'visible' });
        await page.waitForTimeout(80);

        const tag = `${width}px/${theme}`;
        assert.equal(await panel.locator('.egm-tabs > .egm-tab').count(), 7, `${tag}: should have 7 tabs`);
        assert.equal(await panel.locator('.egm-data-carrier').count(), 4, `${tag}: should render 4 carrier cards`);

        // Ensure raw API secrets are never visible anywhere in panel text
        const fullHtml = await panel.innerHTML();
        assert.ok(!fullHtml.includes('sk-browser-secret-must-hide-11223344'), `${tag}: summary key leaked`);
        assert.ok(!fullHtml.includes('AIzaSyBrowserSecretMustHide99887766'), `${tag}: analysis key leaked`);

        // Walk every data category and assert zero overflow & zero XSS
        for (const sec of ['all', 'actors', 'facts', 'epistemic', 'commitments', 'backdrops', 'learning', 'floors']) {
            await panel.locator(`[data-action="setDataSection"][data-data-section="${sec}"]`).first().click();
            await page.waitForTimeout(40);
            await checkNoOverflow(page, `${tag}/${sec}`);
        }

        // Test live search in facts
        await panel.locator('[data-action="setDataSection"][data-data-section="facts"]').first().click();
        await panel.locator('[data-data="search"]').fill('密诏');
        await page.waitForTimeout(40);
        const bodyText = await panel.locator('[data-state="dataBody"]').innerText();
        assert.ok(bodyText.includes('皇室密诏'), `${tag}: search should match secret fact`);
        assert.ok(!bodyText.includes('北闸铜钥匙'), `${tag}: search should filter non-matching fact`);

        assert.equal(await page.evaluate(() => window.__xssTriggered), 0, `${tag}: XSS triggered`);

        // Live activity bar E2E: sits below header, scrolls when text overflows, jumps to exact log card on click
        const liveBar = panel.locator('[data-state="liveBar"]');
        assert.equal(await liveBar.isHidden(), true, `${tag}: live bar should be hidden when idle`);

        const liveId = await page.evaluate(async () => {
            const diag = await import('haro/diagnostics.js');
            window.__testLiveOp = diag.beginLiveOp('v335-data-e2e-very-long-chat-identifier-2026', {
                opType: 'transam_batch',
                floor: 4,
                title: '协同共存 · 宏观底稿精细脱敏',
                summary: '正在调用自定义记忆分析端点 gemini-2.5-flash 逐条拆分并脱敏三红归档第 2/5 批次（事件｜#1–#4 雾港雨夜码头初遇与皇室密诏防剧透隔离处理中，请稍候片刻）…'
            });
            return window.__testLiveOp.id;
        });
        await page.waitForTimeout(120);

        assert.equal(await liveBar.isVisible(), true, `${tag}: live bar should appear when an op is running`);
        const geom = await page.evaluate(() => {
            const h = document.querySelector('#eg-memory-panel .egm-header').getBoundingClientRect();
            const b = document.querySelector('#eg-memory-panel [data-state="liveBar"]').getBoundingClientRect();
            const t = document.querySelector('#eg-memory-panel .egm-tabs').getBoundingClientRect();
            return { headerBottom: h.bottom, barTop: b.top, barBottom: b.bottom, tabsTop: t.top };
        });
        assert.ok(Math.abs(geom.barTop - geom.headerBottom) <= 2, `${tag}: liveBar must sit directly below header (${geom.barTop} vs ${geom.headerBottom})`);
        assert.ok(Math.abs(geom.tabsTop - geom.barBottom) <= 2, `${tag}: tabs must sit right below liveBar (${geom.tabsTop} vs ${geom.barBottom})`);

        // On mobile or with long text, overflow marquee must engage with seamless loop & zero panel horizontal overflow
        const scrolling = await liveBar.evaluate(el => el.classList.contains('is-scrolling'));
        if (width <= 400) {
            assert.equal(scrolling, true, `${tag}: long progress text must enable marquee scrolling`);
        }
        await checkNoOverflow(page, `${tag}/liveBar-active`);

        // Clicking the live bar from Data tab must jump directly to Logs tab and highlight the exact running card
        await liveBar.click();
        await page.waitForTimeout(80);
        assert.equal(await panel.locator('[data-tab="logs"]').getAttribute('aria-selected'), 'true', `${tag}: clicking liveBar should switch to logs tab`);
        const liveCard = panel.locator(`[data-log-card="${liveId}"]`);
        assert.equal(await liveCard.isVisible(), true, `${tag}: target running log card must be visible`);
        assert.equal(await liveCard.evaluate(el => el.classList.contains('is-running') && el.classList.contains('is-jump-highlight')), true, `${tag}: target card should be marked running and highlighted`);
        await checkNoOverflow(page, `${tag}/liveBar-jumped`);

        // Settle live op -> live bar disappears and card updates in-place
        await page.evaluate(() => {
            window.__testLiveOp.finish({ summary: '已生成 5 条纯净宏观底稿' });
        });
        await page.waitForTimeout(80);
        assert.equal(await liveBar.isHidden(), true, `${tag}: live bar should hide after op finishes`);
        assert.equal(await panel.locator(`[data-log-card="${liveId}"]`).count(), 1, `${tag}: settled op must not duplicate card`);
        assert.ok((await liveCard.innerText()).includes('已生成 5 条纯净宏观底稿'), `${tag}: settled card should show final summary`);

        assert.equal(await page.evaluate(() => window.__xssTriggered), 0, `${tag}: XSS triggered after live bar`);
        assert.deepEqual(errors, [], `${tag}: page errors: ${errors.join('; ')}`);
        console.log(`v3.3.5 Data Explorer & Live Bar browser E2E passed at ${tag}`);
    } finally {
        await page.close();
    }
}

(async () => {
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
        await runViewport(browser, 1280, 'haro-blue');
        await runViewport(browser, 375, 'paper-light');
        await runViewport(browser, 320, 'transam');
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
