// Local Chromium E2E test for v3.2.0–v3.5.0 roadmap features:
// - Direction 1: Dynamic continuity details (当前所在, 当下情绪, 穿戴, 职务) inside character profile drawer
// - Direction 2: Multi-kind auto-healing banner (过时替代 / 冗余合并) with one-click undo restoring live state
// - Direction 4: Compacted low-value memory card badge & one-click 「恢复常规召回」
// - Responsive layout & zero horizontal overflow across 320px / 390px / 1024px in dark & paper-light themes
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
            const chat = Array.from({ length: 24 }, (_, idx) => ({
                is_user: idx % 2 === 0,
                name: idx % 2 === 0 ? '林舟' : '沈星',
                swipe_id: 0,
                extra: {},
                mes: idx === 1 ? '<ta_zh>沈星在雾港茶馆饮茶。</ta_zh>' : '<ta_zh>暮色渐深。</ta_zh>'
            }));
            Object.assign(ctx, {
                chatId: 'v350-e2e',
                name1: '林舟',
                name2: '雾港夜话',
                chatMetadata: {},
                chat
            });
            await handlers.get('CHAT_CHANGED')();
            g.registerNpc('沈星');
            g.updateNpcProfile('沈星', {
                appearance: '天生银发、灰瞳',
                role: '船匠'
            }, { source: 'lorebook', floor: 0, recordRevision: true });
            g.updateNpcProfile('沈星', {
                appearance: '白衬衫、黑色长裙',
                role: '船厂主任'
            }, {
                source: 'story',
                floor: 2,
                recordRevision: true,
                proofs: {
                    appearance: { quote: '沈星换上了白衬衫、黑色长裙。' },
                    role: { quote: '沈星正式接任船厂主任。' }
                }
            });
            g.updateNpcProfile('沈星', {
                status: '紧张戒备'
            }, {
                source: 'story',
                floor: 20,
                recordRevision: true,
                proofs: {
                    status: { quote: '沈星当下情绪紧张戒备。' }
                }
            });

            await g.ingestEvent({
                event: { id: 'ev1', messageId: 1, location: '北港船厂', participants: ['沈星'] },
                facts: [
                    { id: 'f_old', shortId: 'f1', content: '北闸大门目前处于上锁封锁状态。', entities: ['北闸大门'] },
                    { id: 'f_dup1', shortId: 'f2', content: '码头东侧堆着三箱旧缆绳。', entities: ['码头', '旧缆绳'] },
                    { id: 'f_dup2', shortId: 'f3', content: '码头东侧堆着三箱旧缆绳，箱底印着北港船厂编号。', entities: ['码头', '旧缆绳', '北港船厂'] },
                    { id: 'f_fluff', shortId: 'f4', content: '微风吹过走廊，茶水微凉。', entities: [], importance: 1 }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_old', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '沈星', factId: 'f_dup1', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '沈星', factId: 'f_dup2', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '沈星', factId: 'f_fluff', sourceType: 'WITNESS', learnedAtMsg: 1 }
                ]
            });

            await g.ingestEvent({
                event: { id: 'ev20', messageId: 20, location: '雾港茶馆', participants: ['沈星'] },
                facts: [
                    { id: 'f_new', shortId: 'f5', content: '北闸大门已经解除上锁封锁状态，改由铜钥匙彻底打开。', entities: ['北闸大门', '铜钥匙'] }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_new', sourceType: 'ACTOR', learnedAtMsg: 20 }
                ]
            });

            // Trigger Direction 2 stale_link + noise_merge auto-heal and Direction 4 compaction
            g.autoHealStaleMemories([{ npcId: '沈星', factId: 'f_old', reason: '旧锁状态已过期' }], { flagFloor: 21 });
            g.autoHealNoiseDuplicates([{ npcId: '沈星', factId: 'f_dup1', reason: '重复记录' }], { flagFloor: 21 });
            g.compactTransientMemories({ currentFloor: 22, minAgeFloors: 18, force: true });

            ui.openMemoryCenter('memories');
        });

        const root = page.locator('#eg-memory-panel');
        await root.locator('[data-action="selectNpc"][data-npc-id="沈星"]').click();

        // 1) Direction 1: Open profile drawer and verify continuity details (所在 + 情绪) in unified showcase
        await root.locator('[data-action="toggleNpcManage"]').click();
        const showcaseBox = root.locator('[data-wb="profileContinuity"]');
        await showcaseBox.waitFor({ state: 'visible' });
        const detailsText = await showcaseBox.innerText();
        assert.match(detailsText, /所在[\s\S]*雾港茶馆/);
        assert.match(detailsText, /情绪[\s\S]*紧张戒备/);

        // 2) Direction 2: Multi-kind auto-heal banner renders 过时替代 & 冗余合并 and supports one-click undo
        const leakBox = root.locator('[data-wb="roleLeakAlerts"]');
        await leakBox.waitFor({ state: 'visible' });
        const healText = await leakBox.innerText();
        assert.match(healText, /已自动自愈 2 条记忆问题/);
        assert.match(healText, /过时替代/);
        assert.match(healText, /冗余合并/);

        await leakBox.locator('[data-action="undoAutoLeak"][data-fact-id="f_old"]').click();
        const unlinked = await page.evaluate(() => window.story.g.facts.get('f_old').supersededBy === undefined);
        assert.equal(unlinked, true, '撤销过时替代后应解除 supersededBy 链');

        await leakBox.locator('[data-action="undoAutoLeak"][data-fact-id="f_dup1"]').click();
        await leakBox.waitFor({ state: 'hidden' });
        const unmerged = await page.evaluate(() => window.story.g.knowledgeEdges.get('沈星').get('f_dup1').mergedInto === undefined);
        assert.equal(unmerged, true, '撤销冗余合并后应清除 mergedInto');

        // 3) Direction 4: Compacted memory card displays dormancy badge & one-click restore button
        const fluffCard = root.locator('[data-fact-card="f_fluff"]');
        await fluffCard.waitFor({ state: 'visible' });
        assert.match(await fluffCard.innerText(), /已精简休眠/);
        await fluffCard.locator('[data-action="restoreCompactedFact"]').click();
        const restored = await page.evaluate(() => !window.story.g.facts.get('f_fluff').compacted);
        assert.equal(restored, true, '点击恢复常规召回后应解除 compacted 标记');

        // 4) Zero horizontal overflow in dark & paper-light themes
        const checkOverflow = async label => {
            const ok = await root.locator('[data-tabpanel="memories"]').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
            assert.equal(ok, true, `${width}px ${label}: memories tab overflow`);
        };
        await checkOverflow('dark');
        await root.locator('.egm-header [data-action="toggleQuickTheme"]').click();
        await root.locator('[data-state="quickThemeMenu"] [data-action="setUiTheme"][data-ui-theme="paper-light"]').click();
        await checkOverflow('paper-light');

        assert.deepEqual(errors, [], `unexpected browser errors: ${errors.join('; ')}`);
        console.log(`PASS ${width}px v3.2.0-v3.5.0 full roadmap UI E2E`);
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
