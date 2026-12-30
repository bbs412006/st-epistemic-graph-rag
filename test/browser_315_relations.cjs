// Local Chromium E2E test for Stage 3 Relation Chart, Info-Gap Linkage, Matrix Filter Jump,
// Kind/Polarity Editor, and Smart NPC-Island Main-Plot Promotion.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { shell, css, modules, bootstrap, opts } = require('./browser_170.cjs');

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
    page.setDefaultTimeout(8000);

    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        await page.evaluate(bootstrap, { sources: modules });

        // 1. Seed rich relational graph with lorebook + story relations, keyFacts, and asymmetric secrets
        await page.evaluate(async () => {
            const { ctx, handlers, g, ui } = window.story;
            Object.assign(ctx, {
                chatId: 'rel-refactor-e2e',
                name1: '萧既白',
                name2: '昆仑旧梦',
                chatMetadata: {},
                chat: [
                    { is_user: true, name: '萧既白', mes: '带我去昆仑吧。', extra: {} },
                    { is_user: false, name: '昆仑旧梦', swipe_id: 0, extra: {}, mes: '洛玉衡带着萧既白进入昆仑内殿。' },
                    { is_user: true, name: '萧既白', mes: '这暖玉扳指怎么在你柜子里？', extra: {} },
                    { is_user: false, name: '昆仑旧梦', swipe_id: 0, extra: {}, mes: '洛玉衡神色微僵，血玲珑在殿外冷眼旁观。' }
                ]
            });
            await handlers.get('CHAT_CHANGED')();
            g.bindPersona({ name1: '萧既白', user_avatar: 'xiao.png', chat: ctx.chat });
            g.registerNpc('洛玉衡');
            g.registerNpc('血玲珑');

            await g.ingestEvent({
                event: { id: 'ev1', messageId: 1, participants: ['萧既白', '洛玉衡'] },
                facts: [
                    { id: 'f_ring', shortId: 'f1', category: 'reveal', content: '洛玉衡紫檀柜中藏着萧既白半年前遗失的暖玉扳指。', entities: ['洛玉衡', '萧既白'] },
                    { id: 'f_luo_sec', shortId: 'f2', category: 'reveal', isSecret: true, content: '洛玉衡暗中收集了萧既白两条旧发带。', entities: ['洛玉衡'] },
                    { id: 'f_xiao_sec', shortId: 'f3', category: 'state', isSecret: true, content: '萧既白暗中已恢复两成剑意。', entities: ['萧既白'] }
                ],
                epistemicGrants: [
                    { npcId: '萧既白', factId: 'f_ring', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '洛玉衡', factId: 'f_ring', sourceType: 'ACTOR', learnedAtMsg: 1 },
                    { npcId: '洛玉衡', factId: 'f_luo_sec', sourceType: 'ACTOR', learnedAtMsg: 1 },
                    { npcId: '萧既白', factId: 'f_xiao_sec', sourceType: 'ACTOR', learnedAtMsg: 1 }
                ]
            });
            g._writeRelation('洛玉衡', '萧既白', {
                kind: '旧主',
                stance: '口硬心软',
                polarity: 'tense',
                trust: '中等',
                note: '嘴上嫌弃却一直珍藏旧物',
                keyFactIds: ['f_ring']
            }, { floor: 1, source: 'story' });
            g._writeRelation('血玲珑', '洛玉衡', {
                kind: '情敌',
                stance: '针锋相对',
                polarity: 'hostile',
                note: '正邪两道素来不和'
            }, { floor: 0, source: 'lorebook' });

            ui.openMemoryCenter('matrix');
        });

        const root = page.locator('#eg-memory-panel');
        const graphBox = root.locator('[data-state="relationGraph"]');
        await root.locator('[data-action="showRelations"]').click();
        await graphBox.locator('.egm-rc-record[data-from="洛玉衡"][data-to="萧既白"]').waitFor({ state: 'visible' });

        // Verify kind badge, polarity attribute, straight line, kind-first inline label, surname seals, and pair linkage card
        const recLuoXiao = graphBox.locator('.egm-rc-record[data-from="洛玉衡"][data-to="萧既白"]');
        assert.equal(await recLuoXiao.getAttribute('data-polarity'), 'tense');
        assert.equal(await recLuoXiao.locator('.egm-rc-kind').textContent(), '旧主');
        const arcLuoXiao = graphBox.locator('.egm-rc-arc[data-from="洛玉衡"][data-to="萧既白"]');
        assert.equal(await arcLuoXiao.getAttribute('data-polarity'), 'tense');
        assert.match(await arcLuoXiao.locator('.egm-rc-wire').getAttribute('d') || '', /^M-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?L-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/, 'edge wire must be a pure straight line');
        assert.equal(await arcLuoXiao.locator('.egm-rc-callout').textContent(), '旧主', 'inline line label prioritizes kind');
        assert.equal(await graphBox.locator('.egm-rc-node[data-id="萧既白"] .egm-rc-surname').textContent(), '萧');
        assert.equal(await graphBox.locator('.egm-rc-node[data-id="洛玉衡"] .egm-rc-surname').textContent(), '洛');
        assert.equal(await graphBox.locator('.egm-rc-node[data-id="血玲珑"] .egm-rc-surname').textContent(), '血');

        // Verify collapsible 9-polarity legend (collapsed by default) + polarity filter
        const legendPanel = graphBox.locator('.egm-rc-legend-panel');
        assert.equal(await legendPanel.isHidden(), true, 'polarity legend must be collapsed by default');
        await graphBox.locator('[data-rc="legend"]').click();
        await legendPanel.waitFor({ state: 'visible' });
        assert.equal(await legendPanel.locator('[data-rc="polarity-filter"]').count(), 9, 'all 9 polarity chips render when expanded');
        await legendPanel.locator('[data-rc="polarity-filter"][data-polarity="hostile"]').click();
        assert.equal(await graphBox.locator('.egm-rc-arc[data-from="血玲珑"][data-to="洛玉衡"]').evaluate(el => el.classList.contains('is-pol-match')), true);
        assert.equal(await arcLuoXiao.evaluate(el => el.classList.contains('is-pol-dim')), true);
        // Collapse legend while filter stays active -> active badge stays visible & clearable
        await graphBox.locator('[data-rc="legend"]').click();
        assert.equal(await legendPanel.isHidden(), true);
        await graphBox.locator('.egm-rc-active-pol').waitFor({ state: 'visible' });
        await graphBox.locator('.egm-rc-active-pol [data-rc="polarity-clear"]').click();
        assert.equal(await arcLuoXiao.evaluate(el => el.classList.contains('is-pol-dim')), false);

        // Verify zoom controls (+ / readout / reset) transform the SVG viewport cleanly
        assert.equal((await graphBox.locator('[data-rc="zoom-reset"]').textContent()).trim(), '100%');
        await graphBox.locator('[data-rc="zoom-in"]').click();
        assert.equal((await graphBox.locator('[data-rc="zoom-reset"]').textContent()).trim(), '122%');
        assert.match(await graphBox.locator('.egm-rc-viewport').getAttribute('transform') || '', /scale\(1\.22/);
        await graphBox.locator('[data-rc="zoom-fit"]').click();
        assert.equal((await graphBox.locator('[data-rc="zoom-reset"]').textContent()).trim(), '100%');
        assert.equal(await graphBox.locator('.egm-rc-viewport').getAttribute('transform'), null);

        const linkage = graphBox.locator('.egm-rc-linkage');
        await linkage.waitFor({ state: 'visible' });
        const linkageText = await linkage.innerText();
        assert.match(linkageText, /记忆联动与信息差/);
        assert.match(linkageText, /共知 1 条/);
        assert.match(linkageText, /独知 1 条（1秘密）/);
        assert.match(linkageText, /暖玉扳指/);

        // Verify zero horizontal overflow in dark theme and paper-light theme
        const checkNoOverflow = async (label) => {
            const ok = await graphBox.evaluate(el => el.scrollWidth <= el.clientWidth + 2);
            assert.equal(ok, true, `${width}px ${label}: relation chart must not overflow horizontally`);
        };
        await checkNoOverflow('dark');
        await root.locator('.egm-header [data-action="toggleQuickTheme"]').click();
        await root.locator('[data-state="quickThemeMenu"] [data-action="setUiTheme"][data-ui-theme="paper-light"]').click();
        await checkNoOverflow('paper-light');
        await root.locator('.egm-header [data-action="toggleQuickTheme"]').click();
        await root.locator('[data-state="quickThemeMenu"] [data-action="setUiTheme"][data-ui-theme="auto"]').click();

        // 2. Click 1-click Matrix Filter Jump and confirm both characters are filtered in Knowledge Matrix
        await linkage.locator('[data-rc="filterMatrix"]').click();
        await root.locator('[data-state="knowledgeWorkspace"]').waitFor({ state: 'visible' });
        assert.equal(await graphBox.isHidden(), true, 'relation graph should hide after jumping to matrix');
        const matrixText = await root.locator('[data-state="matrixTable"]').innerText();
        assert.match(matrixText, /暖玉扳指/);
        const activeFilterCount = await root.locator('[data-action="matrixToggleNpc"].is-active').count();
        assert.equal(activeFilterCount, 2, 'both characters must be selected in matrix NPC filter');
        const filterNames = await root.locator('[data-state="matrixNames"]').innerText();
        assert.match(filterNames, /萧既白/);
        assert.match(filterNames, /洛玉衡/);

        // 3. Return to Relation Chart and edit 萧既白 -> 洛玉衡 with free-form kind + 9-way polarity
        await root.locator('[data-action="showRelations"]').click();
        await graphBox.locator('.egm-rc-record[data-from="洛玉衡"][data-to="萧既白"]').waitFor({ state: 'visible' });
        await graphBox.locator('[data-rc="edit"][data-from="萧既白"][data-to="洛玉衡"]').click();
        const editor = root.locator('[data-state="relationEditor"]');
        await editor.waitFor({ state: 'visible' });
        assert.equal(await editor.locator('[data-rel="kindPicker"]').count(), 0, 'preset kind picker should be removed');
        const polOptions = await editor.locator('[data-rel-field="polarity"] option').evaluateAll(els => els.map(e => e.value));
        assert.deepEqual(polOptions, ['', 'intimate', 'positive', 'reverent', 'neutral', 'ambivalent', 'estranged', 'tense', 'fearful', 'hostile']);
        await editor.locator('[data-rel-field="kind"]').fill('故人·暗恋');
        await editor.locator('[data-rel-field="polarity"]').selectOption('intimate');
        await editor.locator('[data-rel-field="stance"]').fill('暗自回护');
        await editor.locator('[data-rel-field="note"]').fill('念及昔日情分');
        await editor.locator('[data-action="saveNpcRelation"]').click();
        await editor.waitFor({ state: 'hidden' });

        const recXiaoLuo = graphBox.locator('.egm-rc-record[data-from="萧既白"][data-to="洛玉衡"]');
        assert.equal(await recXiaoLuo.getAttribute('data-polarity'), 'intimate');
        assert.equal(await recXiaoLuo.locator('.egm-rc-kind').textContent(), '故人·暗恋');
        assert.equal(await recXiaoLuo.locator('.egm-rc-pol').textContent(), '爱慕亲密');
        assert.match(await recXiaoLuo.innerText(), /暗自回护/);
        assert.equal(await graphBox.locator('.egm-rc-arc[data-from="萧既白"][data-to="洛玉衡"] .egm-rc-callout').textContent(), '故人·暗恋');

        // Also check lorebook source label on 血玲珑 -> 洛玉衡
        await graphBox.locator('.egm-rc-node[data-id="血玲珑"]').click();
        const recXueLuo = graphBox.locator('.egm-rc-record[data-from="血玲珑"][data-to="洛玉衡"]');
        assert.equal(await recXueLuo.getAttribute('data-polarity'), 'hostile');
        assert.match(await recXueLuo.innerText(), /世界书/);

        // 4. Smart Main-Plot Promotion: when protagonist has 0 edges, largest NPC cluster is promoted to main plot
        await page.evaluate(async () => {
            const { ctx, handlers, g, ui } = window.story;
            Object.assign(ctx, {
                chatId: 'rel-promote-e2e',
                name1: '林舟',
                name2: '雾港群像',
                chatMetadata: {},
                chat: [
                    { is_user: true, name: '林舟', mes: '观察四周。', extra: {} },
                    { is_user: false, name: '雾港群像', swipe_id: 0, extra: {}, mes: '沈星与陆离密谈，苏晴在一旁警戒。' }
                ]
            });
            await handlers.get('CHAT_CHANGED')();
            g.bindPersona({ name1: '林舟', user_avatar: 'lin.png', chat: ctx.chat });
            g.registerNpc('沈星');
            g.registerNpc('陆离');
            g.registerNpc('苏晴');
            g._writeRelation('沈星', '陆离', { kind: '盟友', stance: '互信', polarity: 'positive' }, { floor: 1, source: 'story' });
            g._writeRelation('陆离', '沈星', { kind: '盟友', stance: '信赖', polarity: 'positive' }, { floor: 1, source: 'story' });
            g._writeRelation('沈星', '苏晴', { kind: '上司', stance: '倚重', polarity: 'positive' }, { floor: 1, source: 'story' });
            ui.openMemoryCenter('matrix');
        });
        await root.locator('[data-action="showRelations"]').click();
        await graphBox.locator('.egm-rc-node[data-id="沈星"]').waitFor({ state: 'visible' });
        assert.equal(await graphBox.locator('.egm-rc-node').count(), 3, 'NPC cluster of 3 must be promoted into main SVG plot');
        assert.equal(await graphBox.locator('.egm-rc-arc').count(), 3, 'all 3 NPC edges must appear in main SVG plot');
        assert.match(await graphBox.locator('.egm-rc-count').innerText(), /核心 沈星/);
        assert.equal(await graphBox.locator('.egm-rc-islands [data-id="林舟"]').count(), 1, 'detached protagonist stays accessible in islands band');

        assert.deepEqual(errors, [], `unexpected browser errors: ${errors.join('; ')}`);
        console.log(`PASS ${width}px relations refactor E2E (polarity, kind, linkage card, matrix jump, editor, smart promotion)`);
    } finally {
        await page.close();
    }
}

(async () => {
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {})
    });
    try {
        for (const w of opts.widths.split(',').map(Number)) {
            await verify(browser, w);
        }
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
