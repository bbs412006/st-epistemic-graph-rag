// Local Chromium E2E test for Step A+B Auto-Judge & Epic Recall Feedback UI:
// - Role workbench red leak alert banner (revoke / dismiss)
// - Per-memory feedback badges (hit / noise / stale / learnedTriggers / avoidTerms) & reset button
// - Logs tab autoJudgeMode selector, learned stats pills, tuning tips, learned alias chips
// - Log detail Before/After recall compare diff box
// - Responsive layout check across 320px / 390px / 1024px in dark & paper-light themes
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
            const seededLogs = [0, 1, 2].map(i => ({
                id: `rec_e2e_${i}`,
                ts: Date.now() - i * 1000,
                chatId: 'epic-fb-e2e',
                kind: 'recall',
                traceVersion: 2,
                deliveryStatus: 'sent',
                triggerType: 'normal',
                floor: i + 1,
                retrievalMsgId: 1,
                isSceneMode: false,
                speaker: '沈星',
                sceneNpcs: [],
                presentNpcs: ['沈星'],
                queryText: '那个小玩意儿怎么用？',
                recalledCount: 2,
                emittedCount: 2,
                items: [
                    { factId: 'f_noise', shortId: 'f2', npcId: '沈星', sharedNpcs: [], messageId: 0, effectiveText: '沈星喜欢晴天去码头看海鸥。', status: 'sent', emitted: true, score: 0.5 },
                    { factId: 'f_hit', shortId: 'f1', npcId: '沈星', sharedNpcs: [], messageId: 0, effectiveText: '沈星把银怀表贴身收在左胸口袋。', status: 'sent', emitted: true, score: 0.45 }
                ],
                historicalItems: [],
                runnerUpCandidates: [
                    { factId: 'f_miss', shortId: 'f4', npcId: '沈星', sharedNpcs: [], messageId: 0, effectiveText: '沈星曾用银怀表暗扣打开书房机关。', score: 0.4, retroProbed: true }
                ],
                aiEval: {
                    status: 'done',
                    overallScore: 3,
                    verdict: 'ok',
                    dimensions: { relevance: 3, completeness: 2, conciseness: 3, boundary: 5 },
                    diagnosis: '漏召回书房机关',
                    suggestion: '补充触发词',
                    itemMarks: { f_noise: 'noise', f_hit: 'hit' },
                    itemVerdicts: {
                        f_noise: { mark: 'noise', reason: '冗余', avoidTerms: ['今天天气'] },
                        f_hit: { mark: 'hit', reason: '准确' }
                    },
                    missedCandidates: [{ factId: 'f_miss', shortId: 'f4', npcId: '沈星', messageId: 0, effectiveText: '沈星曾用银怀表暗扣打开书房机关。', reason: '应召回', retroProbed: true, triggers: ['小玩意儿'] }],
                    aliasHints: [{ term: '小玩意儿', canonical: '银怀表' }],
                    model: 'mock-judge',
                    evaluatedAt: Date.now()
                }
            }));
            localStorage.setItem('eg_memory_logs_v1:epic-fb-e2e', JSON.stringify(seededLogs));
            Object.assign(ctx, {
                chatId: 'epic-fb-e2e',
                name1: '林舟',
                name2: '雾港夜话',
                chatMetadata: {},
                chat: [
                    { is_user: true, name: '林舟', mes: '那个小玩意儿还在吗？', extra: {} },
                    { is_user: false, name: '沈星', swipe_id: 0, extra: {}, mes: '沈星摸了摸口袋里的银怀表。' }
                ]
            });
            await handlers.get('CHAT_CHANGED')();
            Object.assign(host.extension_settings['st-epistemic-graph-rag'], { topK: 8, autoJudgeRecall: true, autoJudgeMode: 'always' });
            g.registerNpc('沈星');
            await g.ingestEvent({
                event: { id: 'ev1', messageId: 0, participants: ['沈星'] },
                facts: [
                    { id: 'f_hit', shortId: 'f1', content: '沈星把银怀表贴身收在左胸口袋。', entities: ['沈星', '银怀表'] },
                    { id: 'f_noise', shortId: 'f2', content: '沈星喜欢晴天去码头看海鸥。', entities: ['沈星', '码头'] },
                    { id: 'f_leak', shortId: 'f3', content: '沈星听说地窖藏有密道地图。', entities: ['沈星', '地窖'] },
                    { id: 'f_miss', shortId: 'f4', content: '沈星曾用银怀表暗扣打开书房机关。', entities: ['沈星', '书房机关'] }
                ],
                epistemicGrants: ['f_hit', 'f_noise', 'f_leak', 'f_miss'].map(fid => ({
                    npcId: '沈星', factId: fid, sourceType: 'ACTOR', learnedAtMsg: 0
                }))
            });
            g.applyJudgeFeedback({
                queryText: '今天天气如何，那个小玩意儿怎么用？',
                floor: 1,
                speaker: '沈星',
                itemMarks: { f_hit: 'hit', f_noise: 'noise', f_leak: 'leak' },
                itemVerdicts: {
                    f_hit: { mark: 'hit', triggers: ['传家表'] },
                    f_noise: { mark: 'noise', avoidTerms: ['今天天气'] },
                    f_leak: { mark: 'leak', reason: '裁判怀疑跨视角泄露' }
                },
                missedCandidates: [{ factId: 'f_miss', npcId: '沈星', triggers: ['小玩意儿'] }],
                aliasHints: [{ term: '小玩意儿', canonical: '银怀表' }]
            });
            ui.openMemoryCenter('memories');
        });

        const root = page.locator('#eg-memory-panel');
        // 1. Role workbench: verify red leak alert banner + per-card feedback badges
        const leakBanner = root.locator('[data-wb="roleLeakAlerts"]');
        await leakBanner.waitFor({ state: 'visible' });
        assert.match(await leakBanner.innerText(), /检测到 1 条疑似越界记忆/);
        assert.match(await leakBanner.innerText(), /裁判怀疑跨视角泄露/);

        const hitCard = root.locator('[data-fact-card="f_hit"]');
        await hitCard.waitFor({ state: 'visible' });
        assert.match(await hitCard.innerText(), /命中 ×1/);
        assert.match(await hitCard.innerText(), /触发词：传家表/);

        const noiseCard = root.locator('[data-fact-card="f_noise"]');
        assert.match(await noiseCard.innerText(), /噪声 ×1/);
        assert.match(await noiseCard.innerText(), /避雷：今天天气/);

        // Click "误报，解除标记" and confirm red banner hides cleanly
        await leakBanner.locator('[data-action="dismissLeakFlag"]').click();
        await leakBanner.waitFor({ state: 'hidden' });

        // Click "重置反馈" on f_hit and confirm feedback row disappears
        await hitCard.locator('[data-action="clearEdgeFeedback"]').click();
        await hitCard.locator('.egm-feedback-row').waitFor({ state: 'detached' });

        // Check no horizontal overflow on Memories tab
        const memOverflow = await root.locator('[data-tabpanel="memories"]').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
        assert.equal(memOverflow, true, `${width}px memories tab must not overflow horizontally`);

        // 2. Switch to Logs tab and verify autoJudgeMode, aliases, tuning tips, and compareLogRecall
        await root.locator('[data-tab="logs"]').click();

        // Open AI 评分 fold in Logs tab
        const gradingFold = root.locator('.egm-logs-grading');
        await gradingFold.locator('summary').first().click();

        // Change autoJudgeMode to 'smart' and verify persisted
        const modeSelect = gradingFold.locator('[data-config-field="autoJudgeMode"]');
        await modeSelect.selectOption('smart');
        const savedMode = await page.evaluate(() => host.extension_settings['st-epistemic-graph-rag'].autoJudgeMode);
        assert.equal(savedMode, 'smart');

        // Verify learned alias chip & tuning tip exist
        const aliasBox = gradingFold.locator('[data-state="logsLearnedAliases"]');
        await aliasBox.waitFor({ state: 'visible' });
        assert.match(await aliasBox.innerText(), /小玩意儿 → 银怀表/);

        const tipsBox = gradingFold.locator('[data-state="logsTuningTips"]');
        await tipsBox.waitFor({ state: 'visible' });
        assert.ok((await tipsBox.locator('[data-action="applyTuningTip"]').count()) >= 1);

        // Remove learned alias chip via × button
        await aliasBox.locator('[data-action="removeLearnedAlias"]').click();
        await aliasBox.waitFor({ state: 'hidden' });

        // Click "反哺对比" on the first recall log and confirm compare box opens with promoted diff
        const compareBtn = root.locator('[data-action="compareLogRecall"]').first();
        await compareBtn.waitFor({ state: 'visible' });
        await compareBtn.click();
        const compareBox = root.locator('.egm-log-compare-box').first();
        await compareBox.waitFor({ state: 'visible' });
        assert.match(await compareBox.innerText(), /反哺后本地重演对比/);

        // Verify zero horizontal overflow in both dark and paper-light themes on Logs tab
        const checkLogsOverflow = async (themeLabel) => {
            const ok = await root.locator('[data-tabpanel="logs"]').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
            assert.equal(ok, true, `${width}px ${themeLabel}: logs tab must not overflow horizontally`);
        };
        await checkLogsOverflow('dark');
        await root.locator('.egm-header [data-action="toggleQuickTheme"]').click();
        await root.locator('[data-state="quickThemeMenu"] [data-action="setUiTheme"][data-ui-theme="paper-light"]').click();
        await checkLogsOverflow('paper-light');

        assert.deepEqual(errors, [], `unexpected browser errors: ${errors.join('; ')}`);
        console.log(`PASS ${width}px epic judge & feedback UI E2E`);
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
