// Local Chromium E2E test for v3.1.9:
// - Quarantined leak alert card (with review reason & restore button)
// - Auto-revoked leak correction card (with cascade count & one-click undo restoring fact to memory list)
// - Per-NPC & floor scoped learned alias chips + legacy unscoped disabled badge + scoped single-NPC delete
// - Responsive layout & zero overflow across 320px / 390px / 1024px in dark & paper-light themes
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

        await page.evaluate(async () => {
            const { ctx, handlers, g, ui } = window.story;
            const chat = [
                { is_user: true, name: '林舟', mes: '说说情况。', extra: {} },
                { is_user: false, name: '沈星', swipe_id: 0, extra: {}, mes: '<ta_zh>沈星在码头吹风。</ta_zh>' },
                { is_user: false, name: '沈星', swipe_id: 0, extra: {}, mes: '<ta_zh>沈星独自在书房摊开密道地图。顾远当时早已离开，毫不知情，没有看见密道地图。</ta_zh>' }
            ];
            Object.assign(ctx, {
                chatId: 'v319-e2e',
                name1: '林舟',
                name2: '雾港夜话',
                chatMetadata: {},
                chat
            });
            await handlers.get('CHAT_CHANGED')();
            g.registerNpc('沈星');
            g.registerNpc('顾远');
            g.registerNpc('陆离');

            await g.ingestEvent({
                event: { id: 'ev1', messageId: 1, participants: ['沈星', '顾远'] },
                facts: [
                    { id: 'f_watch', shortId: 'f1', content: '桌面上放着一只刻有雾港徽记的银怀表。', entities: ['银怀表'] },
                    { id: 'f_ambig', shortId: 'f2', content: '酒窖地下藏有密道地图。', entities: ['酒窖', '密道地图'] }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_watch', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '顾远', factId: 'f_watch', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '沈星', factId: 'f_ambig', sourceType: 'WITNESS', learnedAtMsg: 1 }
                ]
            });

            await g.ingestEvent({
                event: { id: 'ev2', messageId: 2, participants: ['沈星'] },
                facts: [
                    { id: 'f_wrong', shortId: 'f3', content: '沈星在书房摊开北港密道地图。', entities: ['沈星', '北港密道地图'], isSecret: true }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_wrong', sourceType: 'ACTOR', learnedAtMsg: 2, verifiedSource: '沈星独自在书房摊开密道地图。' }
                ]
            });
            g.knowledgeEdges.get('顾远').set('f_wrong', {
                factId: 'f_wrong', sourceType: 'WITNESS', sourceNpc: null, learnedAtMsg: 2, confidence: 0.9, distortedContent: null
            });
            g.grantKnowledge({ npcId: '陆离', factId: 'f_wrong', sourceType: 'HEARSAY', sourceNpc: '顾远', learnedAtMsg: 2 });

            // 触发自动原文复核：沈星 f_ambig 保持隔离；顾远 f_wrong 确认越界自动撤销并级联陆离
            g.knowledgeEdges.get('沈星').get('f_ambig').leakFlag = { floor: 3, status: 'quarantined', reason: '裁判怀疑跨视角泄露' };
            g.knowledgeEdges.get('顾远').get('f_wrong').leakFlag = { floor: 3, status: 'quarantined', reason: '顾远当时不在场' };
            g.reviewFlaggedLeaks([
                { npcId: '沈星', factId: 'f_ambig' },
                { npcId: '顾远', factId: 'f_wrong' }
            ], { chat, storyFilter: { includeTags: 'ta_zh' } });

            // 两个角色各自学习不同楼层的代称，外加一条旧档未归属停用代称
            g.applyJudgeFeedback({ floor: 20, speaker: '沈星', aliasHints: [{ term: '小玩意儿', canonical: '银怀表' }] });
            g.applyJudgeFeedback({ floor: 22, speaker: '顾远', aliasHints: [{ term: '旧表', canonical: '银怀表' }] });
            g.learnedAliases.set('旧档黑话', { npcId: '', term: '旧档黑话', canonical: '银怀表', count: 1, floor: 1, legacyUnscoped: true });

            ui.openMemoryCenter('memories');
        });

        const root = page.locator('#eg-memory-panel');

        // 1. 沈星页面：应显示隔离横幅（含复核原因）与卡片「越界已隔离」徽章
        const leakBox = root.locator('[data-wb="roleLeakAlerts"]');
        await leakBox.waitFor({ state: 'visible' });
        const leakText = await leakBox.innerText();
        assert.match(leakText, /检测到 1 条疑似越界记忆/);
        assert.match(leakText, /已自动隔离退出召回/);
        assert.match(leakText, /复核：/);
        const ambigCard = root.locator('[data-fact-card="f_ambig"]');
        assert.match(await ambigCard.innerText(), /越界已隔离/);

        // 点击「误报，恢复召回」解除隔离
        await leakBox.locator('[data-action="dismissLeakFlag"]').click();
        await leakBox.waitFor({ state: 'hidden' });

        // 2. 切到顾远页面：应显示「已自动纠正 1 条确认越界授权」与联动 1 条，并支持「撤销自动纠正」一键还原
        await root.locator('[data-action="selectNpc"][data-npc-id="顾远"]').click();
        await leakBox.waitFor({ state: 'visible' });
        const autoText = await leakBox.innerText();
        assert.match(autoText, /已自动纠正 1 条确认越界授权/);
        assert.match(autoText, /联动 1 条/);
        assert.equal(await root.locator('[data-fact-card="f_wrong"]').count(), 0);

        // 点击「撤销自动纠正」，f_wrong 立即恢复到顾远记忆列表中，且联动清理的陆离同步恢复
        await leakBox.locator('[data-action="undoAutoLeak"]').click();
        await root.locator('[data-fact-card="f_wrong"]').waitFor({ state: 'visible' });
        const restoredLu = await page.evaluate(() => window.story.g.knowledgeEdges.get('陆离').has('f_wrong'));
        assert.equal(restoredLu, true, '撤销自动越界纠正必须同步还原级联清理的衍生授权');

        // 检查角色页零水平溢出
        const memOk = await root.locator('[data-tabpanel="memories"]').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
        assert.equal(memOk, true, `${width}px memories tab overflow`);

        // 3. 切到日志页：检验角色级代称标签（含角色名与楼层）、旧档停用标签及按角色单独删除
        await root.locator('[data-tab="logs"]').click();
        const gradingFold = root.locator('.egm-logs-grading');
        await gradingFold.locator('summary').first().click();
        const aliasBox = gradingFold.locator('[data-state="logsLearnedAliases"]');
        await aliasBox.waitFor({ state: 'visible' });
        const aliasText = await aliasBox.innerText();
        assert.match(aliasText, /沈星 · #20楼 · 小玩意儿 → 银怀表/);
        assert.match(aliasText, /顾远 · #22楼 · 旧表 → 银怀表/);
        assert.match(aliasText, /旧档未归属\(已停用\) · 旧档黑话 → 银怀表/);

        // 只删除沈星的「小玩意儿」，顾远的「旧表」必须完好保留
        await aliasBox.locator('[data-action="removeLearnedAlias"][data-alias-npc="沈星"]').click();
        const afterDelText = await aliasBox.innerText();
        assert.doesNotMatch(afterDelText, /小玩意儿/);
        assert.match(afterDelText, /顾远 · #22楼 · 旧表 → 银怀表/);

        // 深浅主题零水平溢出检查
        const checkLogs = async label => {
            const ok = await root.locator('[data-tabpanel="logs"]').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
            assert.equal(ok, true, `${width}px ${label}: logs tab overflow`);
        };
        await checkLogs('dark');
        await root.locator('.egm-header [data-action="toggleQuickTheme"]').click();
        await root.locator('[data-state="quickThemeMenu"] [data-action="setUiTheme"][data-ui-theme="paper-light"]').click();
        await checkLogs('paper-light');

        assert.deepEqual(errors, [], `unexpected browser errors: ${errors.join('; ')}`);
        console.log(`PASS ${width}px v3.1.9 quarantine, auto-heal & scoped alias UI E2E`);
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
        for (const width of opts.widths.split(',').map(Number).filter(Boolean)) {
            await verify(browser, width);
        }
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exit(1);
});
