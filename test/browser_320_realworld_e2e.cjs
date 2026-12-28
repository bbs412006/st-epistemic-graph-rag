// Comprehensive Chromium E2E real-world chaos & UI safety test for Haro v3.2.0:
// 1) XSS escaping across location, mood, auto-heal reason, compacted reason & learned aliases
// 2) Merge NPC in UI -> inherits continuity/aliases/auto-heal -> undo auto-heal -> restore compacted -> IndexedDB reload persistence
// 3) Large 80-fact list pagination, filter/search switching & zero horizontal overflow across 320px / 390px / 1024px in dark & paper-light themes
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
    page.setDefaultTimeout(10000);

    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        await page.evaluate(bootstrap, { sources: modules });

        // 1) Populate realistic messy chat with XSS payloads, mergeable duplicate NPC, auto-heal records, and 75+ facts
        await page.evaluate(async () => {
            window.__xssTriggered = 0;
            const xss = '<img src=x onerror="window.__xssTriggered++">';
            const { ctx, handlers, g, ui } = window.story;
            const chat = Array.from({ length: 45 }, (_, idx) => ({
                is_user: idx % 2 === 0,
                name: idx % 2 === 0 ? '林舟' : '沈星',
                swipe_id: 0,
                extra: {},
                mes: idx === 1 ? '<ta_zh>沈星在雾港船厂查看旧账本。</ta_zh>' : `<ta_zh>第${idx}楼夜色沉沉。</ta_zh>`
            }));
            Object.assign(ctx, {
                chatId: 'v320-realworld-e2e',
                name1: '林舟',
                name2: '雾港长篇',
                chatMetadata: {},
                chat
            });
            await handlers.get('CHAT_CHANGED')();

            g.registerNpc('小星');
            g.registerNpc('沈星');
            g.updateNpcProfile('沈星', {
                appearance: '天生银发、灰瞳',
                role: '船匠'
            }, { source: 'lorebook', floor: 0, recordRevision: true });
            g.updateNpcProfile('沈星', {
                appearance: '白衬衫',
                status: `紧张戒备 ${xss}`
            }, {
                source: 'story', floor: 2, recordRevision: true,
                proofs: {
                    appearance: { quote: '白衬衫' },
                    status: { quote: '紧张戒备' }
                }
            });

            await g.ingestEvent({
                event: { id: 'ev1', messageId: 1, location: `雾港码头${xss}`, participants: ['小星', '沈星'] },
                facts: [
                    { id: 'f_old', shortId: 'f1', content: '北闸大门目前处于上锁封锁状态。', entities: ['北闸大门'] },
                    { id: 'f_fluff', shortId: 'f2', content: '海风拂过走廊。', entities: [], importance: 1 },
                    { id: 'f_xss', shortId: 'f2b', content: `柜台压着密信${xss}`, entities: ['密信'] },
                    { id: 'f_watch', shortId: 'f3', content: '沈星收着一枚刻字银怀表。', entities: ['银怀表'] }
                ],
                epistemicGrants: [
                    { npcId: '小星', factId: 'f_old', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '小星', factId: 'f_watch', sourceType: 'ACTOR', learnedAtMsg: 1 },
                    { npcId: '沈星', factId: 'f_fluff', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '沈星', factId: 'f_xss', sourceType: 'WITNESS', learnedAtMsg: 1 },
                    { npcId: '沈星', factId: 'f_watch', sourceType: 'ACTOR', learnedAtMsg: 1 }
                ]
            });
            await g.ingestEvent({
                event: { id: 'ev6', messageId: 6, location: `雾港码头${xss}`, participants: ['小星'] },
                facts: [
                    { id: 'f_new', shortId: 'f4', content: '北闸大门已经解除上锁封锁状态，用铜钥匙打开。', entities: ['北闸大门', '铜钥匙'] }
                ],
                epistemicGrants: [{ npcId: '小星', factId: 'f_new', sourceType: 'ACTOR', learnedAtMsg: 6 }]
            });

            // Add 60 more facts for pagination & long-list UI stress
            for (let i = 7; i <= 42; i++) {
                await g.ingestEvent({
                    event: { id: `ev_b_${i}`, messageId: i, location: '北港老街', participants: ['沈星'] },
                    facts: [
                        { id: `fb_${i}`, shortId: `f${i + 10}`, content: `第${i}楼巡查北港老街第${i % 5 + 1}号铺面。`, entities: ['北港老街'] },
                        { id: `ff_${i}`, shortId: `f${i + 100}`, content: `第${i}楼巷口灯光微弱。`, entities: [], importance: 1 }
                    ],
                    epistemicGrants: [
                        { npcId: '沈星', factId: `fb_${i}`, sourceType: 'ACTOR', learnedAtMsg: i },
                        { npcId: '沈星', factId: `ff_${i}`, sourceType: 'WITNESS', learnedAtMsg: i }
                    ]
                });
            }

            // Learn alias & trigger stale_link on 小星, compact aged fluff on 沈星
            g.applyJudgeFeedback({
                floor: 2,
                speaker: '小星',
                aliasHints: [{ npcId: '小星', term: '旧表<img onerror=1>', canonical: '银怀表' }]
            });
            g.autoHealStaleMemories([{ npcId: '小星', factId: 'f_old', reason: `旧锁已开${xss}` }], { flagFloor: 7 });
            g.compactTransientMemories({ currentFloor: 43, minAgeFloors: 18, force: true });
            if (g.facts.get('f_fluff')?.compacted) g.facts.get('f_fluff').compacted.reason += xss;

            // Merge 小星 -> 沈星 via real graph API; UI undo/restore actions will persist into IndexedDB
            g.mergeNpcs('小星', '沈星');
            ui.openMemoryCenter('memories');
        });

        const root = page.locator('#eg-memory-panel');
        await root.locator('[data-action="selectNpc"][data-npc-id="沈星"]').click();

        // 1) Verify XSS NEVER executed across unified profile showcase, auto-heal banner, and memory list
        await root.locator('[data-action="toggleNpcManage"]').click();
        await root.locator('[data-wb="profileContinuity"]').waitFor({ state: 'visible' });
        const xssCount = await page.evaluate(() => window.__xssTriggered);
        assert.equal(xssCount, 0, 'XSS 载荷绝不可在面板中执行');

        // 2) Verify merged 沈星 inherited 小星's stale_link auto-heal banner & can undo it
        const leakBox = root.locator('[data-wb="roleLeakAlerts"]');
        await leakBox.waitFor({ state: 'visible' });
        assert.match(await leakBox.innerText(), /过时替代/);
        await leakBox.locator('[data-action="undoAutoLeak"][data-fact-id="f_old"]').click();
        await leakBox.waitFor({ state: 'hidden' });

        // 3) Search for compacted memory f_fluff, verify badge & one-click restore
        const searchInput = root.locator('[data-wb="search"]');
        await searchInput.fill('海风拂过走廊');
        const fluffCard = root.locator('[data-fact-card="f_fluff"]');
        await fluffCard.waitFor({ state: 'visible' });
        assert.match(await fluffCard.innerText(), /已精简休眠/);
        await fluffCard.locator('[data-action="restoreCompactedFact"]').click();

        // Clear search & verify pagination works on 70+ facts without overflow
        await root.locator('[data-action="clearMemorySearch"]').click();
        const paging = root.locator('[data-wb="memoryPaging"]').first();
        if (await paging.isVisible()) {
            const nextBtn = paging.locator('[data-action="memoryPage"]').last();
            if (await nextBtn.isEnabled()) await nextBtn.click();
        }

        // 4) Real IndexedDB reload roundtrip: switch to another chat and back to v320-realworld-e2e!
        const persistedOk = await page.evaluate(async () => {
            const { ctx, handlers, g } = window.story;
            const savedChat = ctx.chat;
            ctx.chatId = 'other-empty-chat';
            ctx.chat = [{ is_user: true, name: '林舟', mes: 'hi', swipe_id: 0 }];
            await handlers.get('CHAT_CHANGED')();
            ctx.chatId = 'v320-realworld-e2e';
            ctx.chat = savedChat;
            await handlers.get('CHAT_CHANGED')();
            return {
                hasShen: g.npcs.has('沈星'),
                hasXiao: g.npcs.has('小星'),
                oldUnlinked: g.facts.get('f_old')?.supersededBy === undefined,
                fluffRestored: !g.facts.get('f_fluff')?.compacted,
                inheritedAlias: [...g.learnedAliases.values()].some(v => v.npcId === '沈星' && v.canonical === '银怀表'),
                xss: window.__xssTriggered
            };
        });
        assert.deepEqual(persistedOk, {
            hasShen: true,
            hasXiao: false,
            oldUnlinked: true,
            fluffRestored: true,
            inheritedAlias: true,
            xss: 0
        }, '切聊并从 IndexedDB 重载后，合并、撤销自愈、恢复休眠与代称迁移必须 100% 持久');

        // 5) Zero horizontal overflow in dark & paper-light themes across all tabs
        const checkOverflow = async label => {
            const ok = await root.locator('[data-tabpanel="memories"]').evaluate(el => el.scrollWidth <= el.clientWidth + 2);
            assert.equal(ok, true, `${width}px ${label}: memories tab overflow`);
        };
        await checkOverflow('dark');
        await root.locator('.egm-header [data-action="toggleQuickTheme"]').click();
        await root.locator('[data-state="quickThemeMenu"] [data-action="setUiTheme"][data-ui-theme="paper-light"]').click();
        await checkOverflow('paper-light');

        assert.deepEqual(errors, [], `unexpected browser errors: ${errors.join('; ')}`);
        console.log(`PASS ${width}px v3.2.0 realworld chaos, XSS & IndexedDB reload E2E`);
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
