// Real Chromium E2E test for Haro v4.0 Native Per-Floor Chronicles:
// Verifies across desktop (1280px midnight-indigo dark & paper-light), mobile (375px), and narrow mobile (320px):
// 1. Settings UI (`[data-state="nativeChronicleCard"]`):
//    - Toggle `ncEnabled`, switch `ncWriteMode` (`combined` <-> `relay`), set `ncKeepRecentRawFloors`
//      (min 2 + clamp + 5), set `ncRecallMaxCount` (max 20 + clamp), adjust `ncRecallMaxChars`,
//      `ncTargetMinChars`, `ncAutoRetryMissing`, verify `recentWindowSize` min 2,
//      verify `[data-prompt-editor="floorChronicle"]` default, edit/save & reset, verify persistence.
// 2. No-Hiding + Unified Recall + Zero-Spoiler + Dedup (`epistemicGraphInterceptor`):
//    - Realistic 12-floor alternating SillyTavern chat with valid floor summaries (public + private segments + XSS + facts).
//    - Verify `rawChat` messages NEVER have `is_system === true` even when `autoHideCoveredFloors: true`.
//    - Verify older floors beyond `keepRecentRawFloors = 5` are trimmed from outgoing `chat` (zero orphaned user turns)
//      while recent 5 raw floors stay intact.
//    - Verify recalled `<haro_chronicles>` lists older chronicles chronologically, hides private segment from
//      unknowing NPC, reveals private segment to knowing NPC, and dedups ordinary public facts on expanded floors
//      while preserving core/milestone facts and secrets.
// 3. Persisted Data Explorer (`data` -> `chronicles`):
//    - Section tab count badge, live search (`codeIndex` / `overview` / segment `text`), card expansion showing
//      public/private badges & knowers/factIds, inline edit + save (`manualEdited` badge & persistence),
//      `regenerateFloorChronicle` (mocked custom endpoint fetch), `backfillMissingChronicles` (fills missing floor
//      without overwriting manual edit), `exportChroniclesWorldbook` (public-only, read-only, zero graph mutation),
//      and `deleteFloorChronicle`.
// 4. Zero XSS (`window.__xssTriggered === 0`), zero console/page errors, zero horizontal overflow (`<= 2px`).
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

async function setNumberConfigField(panel, field, value) {
    const input = panel.locator(`[data-config-field="${field}"]`);
    await input.waitFor({ state: 'visible' });
    await input.fill(String(value));
    await input.dispatchEvent('change');
    await panel.page().waitForTimeout(60);
}

async function selectCustomChoice(page, panel, field, optionText) {
    const trigger = panel.locator(`[data-choice="${field}"]`);
    await trigger.waitFor({ state: 'visible' });
    await trigger.click();
    const opt = page.locator('[role="listbox"] [role="option"]', { hasText: optionText }).first();
    await opt.waitFor({ state: 'visible' });
    await opt.click();
    await page.waitForTimeout(70);
}

async function runViewport(browser, width, theme) {
    // Do NOT pass offline: true on browser.newPage
    const page = await browser.newPage({
        viewport: { width, height: 880 },
        hasTouch: width < 600,
        isMobile: width < 600
    });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.setDefaultTimeout(12000);

    const tag = `${width}px/${theme}`;

    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        await page.evaluate(bootstrap, { sources: modules });

        // Seed 12-floor realistic alternating SillyTavern chat + chronicles + facts + mocked custom endpoint
        await page.evaluate(async ({ uiTheme, vpWidth }) => {
            window.__xssTriggered = 0;
            window.__chronicleFetchCalls = [];
            window.__exportedWorldbook = null;
            const xss = '<img src=x onerror="window.__xssTriggered++">';
            const { ctx, handlers, g, ui } = window.story;
            const { floorStamp } = await import('haro/floor_source.js');
            const { normalizeFloorChronicle } = await import('haro/floor_chronicles.js');

            window.host.eventSource.removeListener = () => {};
            window.fetch = async (url, init = {}) => {
                const u = String(url || '');
                if (u === '/api/settings/get') {
                    return Response.json({ settings: { extension_settings: window.host.extension_settings } });
                }
                if (u.includes('mock-chronicle.invalid')) {
                    const body = init.body ? JSON.parse(init.body) : {};
                    const userPrompt = String(body?.messages?.find(m => m.role === 'user')?.content || '');
                    const flMatch = userPrompt.match(/FLOOR:\s*#(\d+)/);
                    const targetFl = flMatch ? Number(flMatch[1]) : -1;
                    window.__chronicleFetchCalls.push({ url: u, floor: targetFl });
                    const xml = [
                        '<haro_chronicle>',
                        `overview: 第${targetFl}楼接口生成纪要`,
                        '---public---',
                        `第${targetFl}楼通过自定义副接口生成的详尽公开纪要正文：沈星与林舟在北港码头核验货轮航次并记录时间线，同时确认后续联络暗号 ${xss}。`,
                        '</haro_chronicle>'
                    ].join('\n');
                    return Response.json({
                        choices: [{
                            message: { role: 'assistant', content: xml },
                            finish_reason: 'stop'
                        }]
                    });
                }
                return Response.json({ ok: true });
            };

            Object.assign(window.host.extension_settings['st-epistemic-graph-rag'], {
                uiTheme,
                enabled: true,
                speakerMode: 'manual',
                activeSpeaker: '林晚',
                recentWindowSize: 16,
                autoHideCoveredFloors: true,
                autoSeedProfileFromLore: false,
                autoJudgeRecall: false,
                vectorApi: { mode: 'disabled' },
                analysisApi: { mode: 'inherit' },
                summaryApi: {
                    mode: 'openai-compatible',
                    baseUrl: 'https://mock-chronicle.invalid/v1',
                    model: 'mock-chronicle-model',
                    stream: false
                }
            });

            // 12-floor realistic alternating SillyTavern chat (0=assistant greeting ... 11=latest user input)
            const chat = [
                { is_user: false, is_system: false, name: '沈星', swipe_id: 0, extra: {}, mes: '第0楼开场：雾港雨夜，钟楼铁钟敲响三声，沈星在码头灯塔下等待来客。' },
                { is_user: true,  is_system: false, name: '林舟', swipe_id: 0, extra: {}, mes: '第1楼玩家：我冒雨走上栈桥，询问北港码头今晚的货船安排。' },
                { is_user: false, is_system: false, name: '沈星', swipe_id: 0, extra: {}, mes: '第2楼剧情：沈星在北港码头与林舟清点并签署了公开货单，随后转身暗中将黄金虎符藏入钟楼暗格。' },
                { is_user: true,  is_system: false, name: '林舟', swipe_id: 0, extra: {}, mes: '第3楼玩家：我把签署好的货单折好收起，约定明早再去船厂验船。' },
                { is_user: false, is_system: false, name: '沈星', swipe_id: 0, extra: {}, mes: '第4楼剧情：次日清晨，众人在北港旧船厂检查龙骨修补记录并记录进港登记簿。' },
                { is_user: true,  is_system: false, name: '林舟', swipe_id: 0, extra: {}, mes: '第5楼玩家：我翻看进港登记簿，核对上月沉船打捞清单。' },
                { is_user: false, is_system: false, name: '沈星', swipe_id: 0, extra: {}, mes: '第6楼剧情：午后茶馆议事，沈星宣布北闸夜间封锁令并分发巡逻口令。' },
                { is_user: true,  is_system: false, name: '林舟', swipe_id: 0, extra: {}, mes: '第7楼玩家（近5楼内）：我接过巡逻口令牌，准备前往东岸瞭望台。' },
                { is_user: false, is_system: false, name: '沈星', swipe_id: 0, extra: {}, mes: '第8楼剧情（近5楼内）：东岸瞭望台大雾弥漫，沈星校准信号灯并记录潮汐时刻。' },
                { is_user: true,  is_system: false, name: '林舟', swipe_id: 0, extra: {}, mes: '第9楼玩家（近5楼内）：我询问今晚雾势会不会影响货轮靠岸。' },
                { is_user: false, is_system: false, name: '沈星', swipe_id: 0, extra: {}, mes: '第10楼剧情（近5楼内·缺失纪要待补齐）：沈星与林晚约定明晚去旧档案馆核对《雾港航志》残卷。' },
                { is_user: true,  is_system: false, name: '林舟', swipe_id: 0, extra: {}, mes: '第11楼玩家（最新）：你还记得北港码头公开货单、钟楼暗格以及之前各楼的经过吗？' }
            ];

            Object.assign(ctx, {
                chatId: `v400-chronicles-e2e-${vpWidth}-${uiTheme}`,
                name1: '林舟',
                name2: '沈星',
                characterId: 0,
                characters: [{ name: '沈星', data: {} }],
                chatMetadata: {},
                chat,
                async saveWorldInfo(bookName, worldbook) {
                    window.__exportedWorldbook = { bookName, worldbook };
                }
            });
            await handlers.get('CHAT_CHANGED')();

            const { id: protagId } = g.bindPersona(ctx);
            g.registerNpc('沈星');
            g.registerNpc('林晚');

            // Ingest facts on Floor 2 (ordinary public fact + core milestone fact + secret fact) and Floor 10
            await g.ingestEvent({
                event: { id: 'ev_f2', messageId: 2, location: '北港码头', timestamp: '10月14日 20:00', participants: ['沈星', '林晚', protagId] },
                facts: [
                    {
                        id: 'f_pub_2',
                        shortId: 'f1',
                        content: '沈星与林舟在北港码头清点并签署了公开货单。',
                        entities: ['沈星', '林舟', '北港码头', '公开货单'],
                        keywords: ['北港码头', '公开货单'],
                        isSecret: false
                    },
                    {
                        id: 'f_core_2',
                        shortId: 'f2',
                        content: '沈星正式接任北港守夜人一职。',
                        entities: ['沈星', '北港守夜人'],
                        keywords: ['北港守夜人'],
                        importance: 'milestone',
                        memoryTier: 'core',
                        isSecret: false
                    },
                    {
                        id: 'f_priv_2',
                        shortId: 'f3',
                        content: '沈星将黄金虎符藏进了钟楼暗格。',
                        entities: ['沈星', '黄金虎符', '钟楼暗格'],
                        keywords: ['黄金虎符', '钟楼暗格'],
                        isSecret: true
                    }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_pub_2', sourceType: 'ACTOR', learnedAtMsg: 2 },
                    { npcId: '林晚', factId: 'f_pub_2', sourceType: 'WITNESS', learnedAtMsg: 2 },
                    { npcId: '沈星', factId: 'f_core_2', sourceType: 'ACTOR', learnedAtMsg: 2 },
                    { npcId: '林晚', factId: 'f_core_2', sourceType: 'WITNESS', learnedAtMsg: 2 },
                    { npcId: '沈星', factId: 'f_priv_2', sourceType: 'ACTOR', learnedAtMsg: 2 }
                ]
            }, { skipEmbedding: true });

            await g.ingestEvent({
                event: { id: 'ev_f10', messageId: 10, location: '东岸瞭望台', timestamp: '10月15日 21:00', participants: ['沈星', '林晚'] },
                facts: [
                    {
                        id: 'f_pub_10',
                        shortId: 'f4',
                        content: '沈星与林晚约定明晚去旧档案馆核对《雾港航志》残卷。',
                        entities: ['沈星', '林晚', '旧档案馆'],
                        keywords: ['旧档案馆', '雾港航志'],
                        isSecret: false
                    }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_pub_10', sourceType: 'ACTOR', learnedAtMsg: 10 },
                    { npcId: '林晚', factId: 'f_pub_10', sourceType: 'ACTOR', learnedAtMsg: 10 }
                ]
            }, { skipEmbedding: true });

            // Seed valid floor chronicles on assistant floors 0, 2, 4, 6 (older) and 8 (inside keepRecentRaw=5).
            // Intentionally omit Floor 10 so backfillMissingChronicles fills it later.
            const seedChronicles = [
                {
                    floor: 0,
                    storyTime: '10月14日 19:30',
                    location: `码头灯塔 ${xss}`,
                    overview: `雾港雨夜灯塔初遇 ${xss}`,
                    segments: [{
                        id: 'seg_1',
                        visibility: 'public',
                        participants: [],
                        factIds: [],
                        text: `10月14日 19:30，雾港大雨倾盆，钟楼敲响三声铁钟，沈星独自伫立码头灯塔下静候来客 ${xss}。`
                    }]
                },
                {
                    floor: 2,
                    storyTime: '10月14日 20:00',
                    location: '北港码头',
                    overview: '北港码头公开交接货单',
                    segments: [
                        {
                            id: 'seg_1',
                            visibility: 'public',
                            participants: [],
                            factIds: ['f_pub_2'],
                            text: `10月14日 20:00，林舟冒雨走上栈桥询问货船安排。沈星与林舟在北港码头清点并签署了公开货单。双方确认三箱海图归档流程 ${xss}。`
                        },
                        {
                            id: 'seg_2',
                            visibility: 'private',
                            participants: ['沈星'],
                            factIds: ['f_priv_2'],
                            text: `私密密谋：沈星支开旁人后独自检查钟楼铁窗，将真正的黄金虎符藏入钟楼暗格，未向林晚透露半字 ${xss}。`
                        }
                    ]
                },
                {
                    floor: 4,
                    storyTime: '10月15日 08:00',
                    location: '北港旧船厂',
                    overview: '旧船厂查验龙骨与登记簿',
                    segments: [{
                        id: 'seg_1',
                        visibility: 'public',
                        participants: [],
                        factIds: [],
                        text: '10月15日清晨，沈星与林舟前往北港旧船厂查验龙骨修补记录，逐页比对进港登记簿上的货船编号。'
                    }]
                },
                {
                    floor: 6,
                    storyTime: '10月15日 14:00',
                    location: '码头茶馆',
                    overview: '茶馆宣布北闸夜间封锁令',
                    segments: [{
                        id: 'seg_1',
                        visibility: 'public',
                        participants: [],
                        factIds: [],
                        text: '10月15日午后，沈星在码头茶馆宣布北闸夜间封锁令，并当场向值守人员分发铜制巡逻口令牌。'
                    }]
                },
                {
                    floor: 8,
                    storyTime: '10月15日 19:00',
                    location: '东岸瞭望台',
                    overview: '东岸瞭望台校准信号灯',
                    segments: [{
                        id: 'seg_1',
                        visibility: 'public',
                        participants: [],
                        factIds: [],
                        text: '10月15日晚间，东岸瞭望台大雾弥漫，沈星校准信号灯并记录潮汐涨落时刻。'
                    }]
                }
            ];

            for (const rec of seedChronicles) {
                g.setFloorSummary(rec.floor, normalizeFloorChronicle({
                    ...rec,
                    sourceStamp: floorStamp(chat[rec.floor]),
                    swipeId: 0,
                    source: 'combined'
                }));
            }
            // Mark older floors covered as well to ensure autoHideCoveredFloors would have fired if not disabled for chronicles
            for (let fl = 0; fl <= 6; fl++) {
                g.coveredFloors.set(fl, floorStamp(chat[fl]));
            }

            ui.openMemoryCenter('settings');
        }, { uiTheme: theme, vpWidth: width });

        const panel = page.locator('#eg-memory-panel');
        await panel.waitFor({ state: 'visible' });
        await page.waitForTimeout(100);

        // =========================================================================
        // 1. Settings UI (`[data-state="nativeChronicleCard"]` + `floorChronicle` prompt)
        // =========================================================================
        const ncCard = panel.locator('[data-state="nativeChronicleCard"]');
        await ncCard.waitFor({ state: 'visible' });
        await checkNoOverflow(page, `${tag}/settings-initial`);

        // Verify Settings has NO Trans-AM big-summary controls and NO duplicate floorChronicle editor
        assert.equal(await panel.locator('.egm-tabs > .egm-tab').count(), 7, `${tag}: should have 7 top-level tabs`);
        assert.equal(await panel.locator('.egm-tab[data-tab="chronicles"]').count(), 1, `${tag}: Chronicles must be a dedicated top-level tab`);
        assert.equal(await panel.locator('.egm-tab[data-tab="data"]').count(), 0, `${tag}: Data must be moved inside Settings`);
        assert.equal(await panel.locator('[data-action="syncTransam"], [data-action="inspectTransam"], [data-config-field="transamArchivePolicy"], [data-config-field="transamWindowOwner"]').count(), 0, `${tag}: Trans-AM big-summary controls must be completely removed`);

        // Toggle ncEnabled OFF -> dependent rows hidden & persisted
        const ncEnabledBox = ncCard.locator('[data-config-field="ncEnabled"]');
        assert.equal(await ncEnabledBox.isChecked(), true, `${tag}: ncEnabled should be checked by default`);
        await ncEnabledBox.uncheck();
        await page.waitForTimeout(70);
        assert.equal(await ncCard.locator('[data-config="ncWriteMode"]').isHidden(), true, `${tag}: ncWriteMode row must hide when ncEnabled=false`);
        assert.equal(await ncCard.locator('[data-config="ncKeepRecentRawFloors"]').isHidden(), true, `${tag}: ncKeepRecentRawFloors row must hide when ncEnabled=false`);
        assert.equal(await ncCard.locator('[data-config="ncRecentBridgeCount"]').isHidden(), true, `${tag}: ncRecentBridgeCount row must hide when ncEnabled=false`);
        assert.equal(await ncCard.locator('[data-config="ncLlmRerank"]').isHidden(), true, `${tag}: ncLlmRerank row must hide when ncEnabled=false`);
        let persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.enabled, false, `${tag}: ncEnabled=false must persist`);

        // Toggle ncEnabled back ON
        await ncEnabledBox.check();
        await page.waitForTimeout(70);
        assert.equal(await ncCard.locator('[data-config="ncWriteMode"]').isVisible(), true, `${tag}: ncWriteMode row must reappear when ncEnabled=true`);
        assert.equal(await ncCard.locator('[data-config="ncRecentBridgeCount"]').isVisible(), true, `${tag}: ncRecentBridgeCount row must reappear when ncEnabled=true`);
        assert.equal(await ncCard.locator('[data-config="ncLlmRerank"]').isVisible(), true, `${tag}: ncLlmRerank row must reappear when ncEnabled=true`);

        // Switch ncWriteMode: combined -> relay -> combined via real custom choice trigger
        await selectCustomChoice(page, panel, 'ncWriteMode', '建图后接力');
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.writeMode, 'relay', `${tag}: ncWriteMode=relay must persist`);
        await selectCustomChoice(page, panel, 'ncWriteMode', '合体单次');
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.writeMode, 'combined', `${tag}: ncWriteMode=combined must persist`);

        // Set ncKeepRecentRawFloors: verify min 2 works (and clamp below 2 -> 2), then set to 5
        await setNumberConfigField(panel, 'ncKeepRecentRawFloors', 1);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.keepRecentRawFloors, 2, `${tag}: ncKeepRecentRawFloors must clamp min to 2`);
        await setNumberConfigField(panel, 'ncKeepRecentRawFloors', 2);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.keepRecentRawFloors, 2, `${tag}: ncKeepRecentRawFloors=2 must work and persist`);
        await setNumberConfigField(panel, 'ncKeepRecentRawFloors', 5);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.keepRecentRawFloors, 5, `${tag}: ncKeepRecentRawFloors=5 must persist`);

        // Set ncRecallMaxCount: verify max 30 works (and clamp above 30 -> 30)
        await setNumberConfigField(panel, 'ncRecallMaxCount', 35);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.recallMaxCount, 30, `${tag}: ncRecallMaxCount must clamp max to 30`);
        await setNumberConfigField(panel, 'ncRecallMaxCount', 30);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.recallMaxCount, 30, `${tag}: ncRecallMaxCount=30 must work and persist`);

        // Set ncRecentBridgeCount: verify clamp above 5 -> 5, 0 works, and 2 persists
        await setNumberConfigField(panel, 'ncRecentBridgeCount', 9);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.recentBridgeCount, 5, `${tag}: ncRecentBridgeCount must clamp max to 5`);
        await setNumberConfigField(panel, 'ncRecentBridgeCount', 0);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.recentBridgeCount, 0, `${tag}: ncRecentBridgeCount=0 must work and persist`);
        await setNumberConfigField(panel, 'ncRecentBridgeCount', 2);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.recentBridgeCount, 2, `${tag}: ncRecentBridgeCount=2 must persist`);

        // Adjust ncRecallMaxChars, ncTargetMinChars, ncLlmRerank, ncAutoRetryMissing
        await setNumberConfigField(panel, 'ncRecallMaxChars', 18500);
        await setNumberConfigField(panel, 'ncTargetMinChars', 600);
        const ncLlmRerankBox = ncCard.locator('[data-config-field="ncLlmRerank"]');
        await ncLlmRerankBox.check();
        await page.waitForTimeout(70);
        const autoRetryBox = ncCard.locator('[data-config-field="ncAutoRetryMissing"]');
        await autoRetryBox.uncheck();
        await page.waitForTimeout(70);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.recallMaxChars, 18500, `${tag}: ncRecallMaxChars=18500 must persist`);
        assert.equal(persistedNc.targetMinChars, 600, `${tag}: ncTargetMinChars=600 must persist`);
        assert.equal(persistedNc.llmRerank, true, `${tag}: ncLlmRerank=true must persist`);
        assert.equal(persistedNc.autoRetryMissing, false, `${tag}: ncAutoRetryMissing=false must persist`);
        await autoRetryBox.check();
        await page.waitForTimeout(70);

        // Verify settings persistence across full panel close + reopen
        await panel.locator('.egm-close').click();
        await panel.waitFor({ state: 'hidden' });
        await page.evaluate(() => window.story.ui.openMemoryCenter('settings'));
        await panel.waitFor({ state: 'visible' });
        await page.waitForTimeout(80);
        assert.equal(await panel.locator('[data-config-field="ncKeepRecentRawFloors"]').inputValue(), '5', `${tag}: ncKeepRecentRawFloors=5 must persist across reopen`);
        assert.equal(await panel.locator('[data-config-field="ncRecallMaxCount"]').inputValue(), '30', `${tag}: ncRecallMaxCount=30 must persist across reopen`);
        assert.equal(await panel.locator('[data-config-field="ncRecentBridgeCount"]').inputValue(), '2', `${tag}: ncRecentBridgeCount=2 must persist across reopen`);
        assert.equal(await panel.locator('[data-config-field="ncRecallMaxChars"]').inputValue(), '18500', `${tag}: ncRecallMaxChars=18500 must persist across reopen`);
        assert.equal(await panel.locator('[data-config-field="ncTargetMinChars"]').inputValue(), '600', `${tag}: ncTargetMinChars=600 must persist across reopen`);
        assert.equal(await panel.locator('[data-config-field="ncLlmRerank"]').isChecked(), true, `${tag}: ncLlmRerank=true must persist across reopen`);
        assert.equal(await panel.locator('[data-config-field="ncAutoRetryMissing"]').isChecked(), true, `${tag}: ncAutoRetryMissing=true must persist across reopen`);
        // Turn ncLlmRerank back off before interceptor pass so local-only E2E stays deterministic
        await panel.locator('[data-config-field="ncLlmRerank"]').uncheck();
        await page.waitForTimeout(70);
        persistedNc = await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].nativeChronicle);
        assert.equal(persistedNc.llmRerank, false, `${tag}: ncLlmRerank=false must persist`);
        await checkNoOverflow(page, `${tag}/settings-reopened`);

        // =========================================================================
        // 2. No-Hiding + Unified Recall + Zero-Spoiler + Dedup (`epistemicGraphInterceptor`)
        // =========================================================================
        const interceptorResult = await page.evaluate(async () => {
            const { ctx, prompts } = window.story;
            const cfg = window.host.extension_settings['st-epistemic-graph-rag'];

            // Pass A: unknowing NPC 林晚
            cfg.speakerMode = 'manual';
            cfg.activeSpeaker = '林晚';
            const outboundUnknowing = structuredClone(ctx.chat);
            await window.epistemicGraphInterceptor(outboundUnknowing, 8192, () => {}, 'normal');
            const promptUnknowing = prompts.get('epistemic_graph_rag') || '';
            const rawHiddenAfterUnknowing = ctx.chat.filter(m => m.is_system === true).length;

            // Pass B: knowing NPC 沈星
            cfg.activeSpeaker = '沈星';
            const outboundKnowing = structuredClone(ctx.chat);
            await window.epistemicGraphInterceptor(outboundKnowing, 8192, () => {}, 'normal');
            const promptKnowing = prompts.get('epistemic_graph_rag') || '';
            const rawHiddenAfterKnowing = ctx.chat.filter(m => m.is_system === true).length;

            return {
                rawHiddenAfterUnknowing,
                rawHiddenAfterKnowing,
                outboundUnknowingLen: outboundUnknowing.length,
                outboundUnknowingMes: outboundUnknowing.map(m => m.mes),
                outboundKnowingLen: outboundKnowing.length,
                promptUnknowing,
                promptKnowing
            };
        });

        // Zero hiding on rawChat (even with autoHideCoveredFloors: true!)
        assert.equal(interceptorResult.rawHiddenAfterUnknowing, 0, `${tag}: rawChat MUST NEVER set is_system=true (unknowing)`);
        assert.equal(interceptorResult.rawHiddenAfterKnowing, 0, `${tag}: rawChat MUST NEVER set is_system=true (knowing)`);

        // Older floors 0..6 trimmed while recent 5 raw floors (7..11) stay intact
        assert.equal(interceptorResult.outboundUnknowingLen, 5, `${tag}: outgoing chat must keep exactly keepRecentRawFloors=5 raw floors (got ${interceptorResult.outboundUnknowingLen}: ${interceptorResult.outboundUnknowingMes.join(' | ')})`);
        assert.equal(interceptorResult.outboundKnowingLen, 5, `${tag}: knowing outgoing chat must keep 5 raw floors`);
        for (const recentTag of ['第7楼', '第8楼', '第9楼', '第10楼', '第11楼']) {
            assert.ok(
                interceptorResult.outboundUnknowingMes.some(m => m.includes(recentTag)),
                `${tag}: recent raw floor ${recentTag} must remain intact in outgoing chat`
            );
        }

        // Chronological <haro_chronicles> block for unknowing NPC 林晚
        const pUnk = interceptorResult.promptUnknowing;
        assert.ok(pUnk.includes('<haro_chronicles'), `${tag}: unknowing NPC prompt must contain <haro_chronicles>`);
        const idx0 = pUnk.indexOf('[H0000] #0');
        const idx2 = pUnk.indexOf('[H0002] #2');
        const idx4 = pUnk.indexOf('[H0004] #4');
        const idx6 = pUnk.indexOf('[H0006] #6');
        assert.ok(idx0 > 0 && idx2 > idx0 && idx4 > idx2 && idx6 > idx4, `${tag}: chronicles must be injected in chronological ascending order`);
        assert.ok(!pUnk.includes('[H0008] #8'), `${tag}: recent raw floor #8 inside keepRecentRawFloors=5 must NOT be duplicated in <haro_chronicles>`);

        // Zero-spoiler: unknowing NPC 林晚 sees public segment, NEVER private segment
        assert.ok(pUnk.includes('清点并签署了公开货单'), `${tag}: unknowing NPC must receive public chronicle of floor 2`);
        assert.ok(!pUnk.includes('黄金虎符'), `${tag}: ZERO-SPOILER VIOLATION — unknowing NPC saw 黄金虎符`);
        assert.ok(!pUnk.includes('钟楼暗格'), `${tag}: ZERO-SPOILER VIOLATION — unknowing NPC saw 钟楼暗格`);

        // Core/milestone fact f_core_2 on expanded floor #2 must stay intact in atomic facts
        const atomicSection = pUnk.split('</haro_chronicles>')[1] || '';
        assert.ok(atomicSection.includes('沈星正式接任北港守夜人一职'), `${tag}: core/milestone fact f_core_2 on expanded floor #2 must NOT be suppressed`);

        // Knowing NPC 沈星: sees public + private segment + secret fact
        const pKnow = interceptorResult.promptKnowing;
        assert.ok(pKnow.includes('<haro_chronicles'), `${tag}: knowing NPC prompt must contain <haro_chronicles>`);
        assert.ok(pKnow.includes('清点并签署了公开货单'), `${tag}: knowing NPC must see public segment`);
        assert.ok(pKnow.includes('黄金虎符') && pKnow.includes('钟楼暗格'), `${tag}: knowing NPC 沈星 must see private chronicle segment`);
        assert.ok(pKnow.includes('沈星将黄金虎符藏进了钟楼暗格'), `${tag}: secret fact f_priv_2 must stay intact for knowing NPC 沈星`);

        // =========================================================================
        // 3. Dedicated Top-Level Chronicles Tab (`[data-tab="chronicles"]`)
        // =========================================================================
        await panel.locator('[data-state="nativeChronicleCard"] [data-action="gotoChronicles"]').click();
        await page.waitForTimeout(100);
        const chronPanel = panel.locator('[data-tabpanel="chronicles"]');
        await chronPanel.waitFor({ state: 'visible' });
        assert.equal(await panel.locator('.egm-tab[data-tab="chronicles"]').getAttribute('aria-selected'), 'true', `${tag}: gotoChronicles must select Chronicles tab`);
        await checkNoOverflow(page, `${tag}/chronicles-initial`);

        // Prompt editor lives nearby inside the Chronicles tab
        const promptFold = chronPanel.locator('[data-prompt-group="chronicle"]');
        await promptFold.locator('summary').click();
        await page.waitForTimeout(60);
        const promptEditor = chronPanel.locator('[data-prompt-editor="floorChronicle"]');
        await promptEditor.waitFor({ state: 'visible' });
        const defaultPromptText = await promptEditor.inputValue();
        assert.ok(defaultPromptText.includes('<haro_chronicle>'), `${tag}: default floorChronicle prompt must include <haro_chronicle>`);
        assert.ok(defaultPromptText.includes('{{targetMinChars}}'), `${tag}: default floorChronicle prompt must include {{targetMinChars}}`);
        await checkNoOverflow(page, `${tag}/chronicles-prompt-open`);

        const customPromptText = '自定义每楼纪要规范（{{targetMinChars}}字） <img src=x onerror="window.__xssTriggered++">\n<haro_chronicle>\noverview: 概览\n---public---\n正文\n</haro_chronicle>';
        await promptEditor.fill(customPromptText);
        await promptEditor.dispatchEvent('input');
        await chronPanel.locator('[data-action="savePrompt"][data-prompt-key="floorChronicle"]').click();
        await page.waitForTimeout(80);
        assert.equal(
            await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].customPrompts?.floorChronicle),
            customPromptText,
            `${tag}: custom floorChronicle prompt must persist`
        );
        assert.equal(
            (await chronPanel.locator('[data-prompt-status="floorChronicle"]').first().textContent()).trim(),
            '已自定义',
            `${tag}: floorChronicle status pill must show 已自定义`
        );
        await chronPanel.locator('[data-action="resetPrompt"][data-prompt-key="floorChronicle"]').click();
        await page.waitForTimeout(80);
        assert.equal(await promptEditor.inputValue(), defaultPromptText, `${tag}: resetPrompt must restore default floorChronicle template`);
        assert.equal(
            await page.evaluate(() => window.host.extension_settings['st-epistemic-graph-rag'].customPrompts?.floorChronicle ?? null),
            null,
            `${tag}: resetPrompt must clear customPrompts.floorChronicle`
        );
        await promptFold.locator('summary').click();
        await page.waitForTimeout(50);

        // Summary pills & initial 5 cards
        const summaryText = await chronPanel.locator('[data-state="chroniclesSummary"]').innerText();
        assert.ok(summaryText.includes('已沉淀 5 楼'), `${tag}: summary must show 5 chronicles`);
        assert.ok(summaryText.includes('待补 1 楼'), `${tag}: summary must show 1 missing floor`);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').count(), 5, `${tag}: should render 5 chronicle cards initially`);

        // Filter pills: private -> 1 card, missing -> Floor 10 preview card, all -> 5 cards
        await chronPanel.locator('[data-action="setChronicleFilter"][data-chronicle-filter="private"]').click();
        await page.waitForTimeout(60);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').count(), 1, `${tag}: private filter must show only Floor 2`);
        await chronPanel.locator('[data-action="setChronicleFilter"][data-chronicle-filter="missing"]').click();
        await page.waitForTimeout(60);
        assert.equal(await chronPanel.locator('[data-chronicle-missing-floor="10"]').count(), 1, `${tag}: missing filter must list Floor 10`);
        await checkNoOverflow(page, `${tag}/chronicles-missing`);
        await chronPanel.locator('[data-action="setChronicleFilter"][data-chronicle-filter="all"]').click();
        await page.waitForTimeout(60);

        // Sort toggle (asc -> desc -> asc)
        await chronPanel.locator('[data-action="toggleChronicleSort"]').click();
        await page.waitForTimeout(50);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').first().getAttribute('data-chronicle-floor'), '8', `${tag}: desc sort must show Floor 8 first`);
        await chronPanel.locator('[data-action="toggleChronicleSort"]').click();
        await page.waitForTimeout(50);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').first().getAttribute('data-chronicle-floor'), '0', `${tag}: asc sort must show Floor 0 first`);

        // Search by codeIndex (`H0002`), overview (`封锁令`), and segment text (`黄金虎符`)
        const searchInput = chronPanel.locator('[data-chronicles="search"]');
        await searchInput.fill('H0002');
        await page.waitForTimeout(60);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').count(), 1, `${tag}: search by codeIndex H0002 should match 1 card`);
        assert.equal(await chronPanel.locator('[data-chronicle-floor="2"]').count(), 1, `${tag}: search H0002 must match floor 2`);

        await searchInput.fill('封锁令');
        await page.waitForTimeout(60);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').count(), 1, `${tag}: search by overview 封锁令 should match 1 card`);
        assert.equal(await chronPanel.locator('[data-chronicle-floor="6"]').count(), 1, `${tag}: search 封锁令 must match floor 6`);

        await searchInput.fill('黄金虎符');
        await page.waitForTimeout(60);
        assert.equal(await chronPanel.locator('[data-chronicle-floor="2"]').count(), 1, `${tag}: search by private text 黄金虎符 must match floor 2`);

        await searchInput.fill('');
        await page.waitForTimeout(60);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').count(), 5, `${tag}: clearing search must restore all 5 cards`);

        // Reading-first Floor 2 card shows public/private segments directly
        const card2 = chronPanel.locator('[data-chronicle-floor="2"]');
        await card2.locator('.egm-chron-seg.is-public').waitFor({ state: 'visible' });
        await card2.locator('.egm-chron-seg.is-private').waitFor({ state: 'visible' });
        const card2Text = await card2.innerText();
        assert.ok(card2Text.includes('公开纪要'), `${tag}: card must display 公开纪要 badge`);
        assert.ok(card2Text.includes('私密段'), `${tag}: card must display 私密段 badge`);
        assert.ok(card2Text.includes('知情：') && card2Text.includes('沈星'), `${tag}: card must display private segment knower 沈星`);
        assert.ok(card2Text.includes('f_priv_2'), `${tag}: card must display private segment factId`);
        await checkNoOverflow(page, `${tag}/chronicles-reading`);

        // Inline edit Floor 2 + save -> sets manualEdited badge & persists
        await card2.locator('[data-action="toggleChronicleEdit"][data-floor="2"]').click();
        await page.waitForTimeout(80);
        const editor2 = chronPanel.locator('[data-chronicle-editor="2"]');
        await editor2.waitFor({ state: 'visible' });
        await checkNoOverflow(page, `${tag}/chronicles-editor`);

        await editor2.locator('[data-chronicle-edit="overview"]').fill('人工修订：码头货单交接');
        await editor2.locator('[data-chronicle-edit="location"]').fill('北港一号栈桥');
        await editor2.locator('[data-chronicle-seg-vis="public"] [data-chronicle-edit="text"]').fill(
            '人工修订正文：林舟与沈星在一号栈桥逐箱核对海图与货单并签字留档 <img src=x onerror="window.__xssTriggered++">。'
        );
        await editor2.locator('[data-action="saveFloorChronicle"][data-floor="2"]').click();
        await page.waitForTimeout(100);

        const updatedCard2Text = await chronPanel.locator('[data-chronicle-floor="2"]').innerText();
        assert.ok(updatedCard2Text.includes('人工锁定'), `${tag}: saving inline edit must show 人工锁定 badge`);
        assert.ok(updatedCard2Text.includes('人工修订：码头货单交接'), `${tag}: updated overview must render`);
        assert.ok(updatedCard2Text.includes('北港一号栈桥'), `${tag}: updated location must render`);
        assert.ok(updatedCard2Text.includes('逐箱核对海图与货单'), `${tag}: updated public text must render`);
        const savedFloor2 = await page.evaluate(() => window.story.g.getFloorSummary(2));
        assert.equal(savedFloor2?.manualEdited, true, `${tag}: g.getFloorSummary(2).manualEdited must persist as true`);
        assert.equal(savedFloor2?.overview, '人工修订：码头货单交接', `${tag}: edited overview must persist in graph`);
        await checkNoOverflow(page, `${tag}/chronicles-after-save`);

        // Click regenerateFloorChronicle on Floor 4 (with mocked custom endpoint fetch)
        const card4 = chronPanel.locator('[data-chronicle-floor="4"]');
        await card4.locator('[data-action="regenerateFloorChronicle"][data-floor="4"]').click();
        await page.waitForFunction(() => window.__chronicleFetchCalls.some(c => c.floor === 4), { timeout: 6000 });
        await page.waitForTimeout(120);
        const regenCard4Text = await chronPanel.locator('[data-chronicle-floor="4"]').innerText();
        assert.ok(regenCard4Text.includes('第4楼接口生成纪要'), `${tag}: regenerated Floor 4 overview must update in UI`);
        assert.ok(regenCard4Text.includes('通过自定义副接口生成的详尽公开纪要正文'), `${tag}: regenerated Floor 4 body must update in UI`);

        // Click backfillMissingChronicles -> fills missing assistant Floor 10, preserves manual Floor 2
        await chronPanel.locator('[data-state="chroniclesBackfillBtn"]').click();
        await page.waitForFunction(() => window.story.g.getFloorSummary(10) != null, { timeout: 6000 });
        await page.waitForTimeout(150);
        assert.equal(await chronPanel.locator('[data-chronicle-floor="10"]').count(), 1, `${tag}: backfill must generate missing Floor 10 card`);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').count(), 6, `${tag}: total chronicle cards must increase from 5 to 6`);
        assert.ok((await chronPanel.locator('[data-state="chroniclesSummary"]').innerText()).includes('已沉淀 6 楼'), `${tag}: summary must update to 6 after backfill`);
        const floor2AfterBackfill = await page.evaluate(() => window.story.g.getFloorSummary(2));
        assert.equal(floor2AfterBackfill?.overview, '人工修订：码头货单交接', `${tag}: backfill must never overwrite manualEdited Floor 2`);
        await checkNoOverflow(page, `${tag}/chronicles-after-backfill`);

        // Click exportChroniclesWorldbook -> public-only, read-only, ZERO graph mutation!
        const beforeExportSnap = await page.evaluate(() => ({
            version: window.story.g.graphVersion,
            count: window.story.g.floorSummaries.size,
            serialized: JSON.stringify(window.story.g.serialize({ includeEmbeddings: false }))
        }));
        await chronPanel.locator('[data-state="chroniclesExportBtn"]').click();
        await page.waitForFunction(() => window.__exportedWorldbook !== null, { timeout: 5000 });
        await page.waitForTimeout(80);
        const afterExport = await page.evaluate(() => ({
            version: window.story.g.graphVersion,
            count: window.story.g.floorSummaries.size,
            serialized: JSON.stringify(window.story.g.serialize({ includeEmbeddings: false })),
            exported: window.__exportedWorldbook
        }));
        assert.equal(afterExport.version, beforeExportSnap.version, `${tag}: exportChroniclesWorldbook must NOT bump graphVersion`);
        assert.equal(afterExport.count, beforeExportSnap.count, `${tag}: exportChroniclesWorldbook must NOT mutate floorSummaries count`);
        assert.equal(afterExport.serialized, beforeExportSnap.serialized, `${tag}: exportChroniclesWorldbook must cause ZERO graph mutation`);
        const exportedJsonStr = JSON.stringify(afterExport.exported?.worldbook || {});
        assert.ok(exportedJsonStr.includes('逐箱核对海图与货单'), `${tag}: exported worldbook must include public chronicle content`);
        assert.ok(!exportedJsonStr.includes('黄金虎符'), `${tag}: exported worldbook MUST strip private segment 黄金虎符`);
        assert.ok(!exportedJsonStr.includes('钟楼暗格'), `${tag}: exported worldbook MUST strip private segment 钟楼暗格`);

        // Click deleteFloorChronicle on Floor 6 (confirm destructive deletion modal)
        const card6 = chronPanel.locator('[data-chronicle-floor="6"]');
        await card6.locator('[data-action="deleteFloorChronicle"][data-floor="6"]').click();
        const confirmAccept = panel.locator('dialog.egm-confirm [data-action="confirmAccept"]');
        await confirmAccept.waitFor({ state: 'visible' });
        await confirmAccept.click();
        await page.waitForTimeout(120);
        assert.equal(await chronPanel.locator('[data-chronicle-floor="6"]').count(), 0, `${tag}: Floor 6 card must be removed after delete`);
        assert.equal(await page.evaluate(() => window.story.g.getFloorSummary(6)), null, `${tag}: Floor 6 must be deleted from graph`);
        assert.equal(await chronPanel.locator('[data-chronicle-floor]').count(), 5, `${tag}: card count must decrement to 5 after delete`);
        assert.ok((await chronPanel.locator('[data-state="chroniclesSummary"]').innerText()).includes('已沉淀 5 楼'), `${tag}: summary must decrement to 5 after delete`);
        await checkNoOverflow(page, `${tag}/chronicles-after-delete`);

        // =========================================================================
        // 3.5. Logs Tab: Chronicle Recall Display, Filter, Jump, opTypeMeta & Sandbox
        // =========================================================================
        await panel.locator('.egm-tab[data-tab="logs"]').click();
        await page.waitForTimeout(120);
        const logsPanel = panel.locator('[data-tabpanel="logs"]');
        await logsPanel.waitFor({ state: 'visible' });
        await checkNoOverflow(page, `${tag}/logs-chronicle-initial`);

        // Verify Logs filter bar does not show a separate '纪要' filter button (only 全部 / 生成日志 / 操作记录)
        const chronLogFilterBtn = logsPanel.locator('[data-action="setLogFilter"][data-log-filter="chronicle"]');
        assert.equal(await chronLogFilterBtn.count(), 0, `${tag}: Logs tab must not show a separate 纪要 filter button`);

        const logsListText = await logsPanel.locator('[data-state="logsList"]').innerText();
        assert.ok(logsListText.includes('每楼纪要') || logsListText.includes('补齐纪要'), `${tag}: chronicle ops must display Chinese opTypeMeta labels`);
        assert.ok(!/\bchronicle(?:_backfill|_edit|_delete)?\b/.test(logsListText), `${tag}: raw English opType identifiers must never leak into Logs UI`);

        // Verify Floor 4 manual regen wrote exactly ONE op log (no duplicate)
        const regenFloor4Logs = await logsPanel.locator('.egm-log-op').evaluateAll(nodes =>
            nodes.filter(n => n.textContent.includes('重跑每楼纪要 · 第 4 楼')).length
        );
        assert.equal(regenFloor4Logs, 1, `${tag}: manual Floor 4 regen must create exactly 1 op log entry`);

        // Verify recall card shows chronicle recall section & jump button
        const firstChronicleSection = logsPanel.locator('.egm-log-chronicles').first();
        assert.ok(await firstChronicleSection.count() >= 1, `${tag}: recall log must render 命中远期纪要 section`);
        const chronSecText = await firstChronicleSection.innerText();
        assert.ok(chronSecText.includes('命中远期纪要'), `${tag}: chronicle section heading must render`);
        assert.ok(chronSecText.includes('#2') || chronSecText.includes('#0'), `${tag}: recalled chronicle floors must render`);

        // Verify clicking 查看纪要 jumps directly to Chronicles tab on that floor
        const jumpBtn = firstChronicleSection.locator('[data-action="jumpChronicleFromLog"][data-floor="2"]').first();
        if (await jumpBtn.count() > 0) {
            await jumpBtn.click();
            await page.waitForTimeout(100);
            assert.equal(await chronPanel.isVisible(), true, `${tag}: jumpChronicleFromLog must switch to Chronicles tab`);
            assert.equal(await chronPanel.locator('[data-chronicle-floor="2"]').count(), 1, `${tag}: Floor 2 chronicle card must be visible after jump`);
            // Switch back to Logs tab to verify Recall Sandbox chronicle preview
            await panel.locator('.egm-tab[data-tab="logs"]').click();
            await page.waitForTimeout(90);
        }

        // Verify Recall Sandbox also simulates & displays recalled chronicles
        const pgFold = logsPanel.locator('[data-fold="recallPlayground"]');
        await pgFold.locator('> summary').click();
        await pgFold.locator('[data-pg="query"]').fill('北港码头货单与船厂');
        await pgFold.locator('[data-action="runPlayground"]').click();
        await pgFold.locator('[data-pg="result"]').waitFor({ state: 'visible' });
        const pgText = await pgFold.locator('[data-pg="result"]').innerText();
        assert.ok(pgText.includes('纪要') && pgText.includes('楼'), `${tag}: Recall Sandbox must simulate and display recalled chronicles`);
        await checkNoOverflow(page, `${tag}/logs-chronicle-sandbox`);

        // Verify Overview tab shows all 4 KPI cards (including 纪要条目) on ONE single row on both desktop and mobile
        await panel.locator('.egm-tab[data-tab="overview"]').click();
        await page.waitForTimeout(90);
        const ovStatsText = await panel.locator('[data-state="overviewStats"]').innerText();
        assert.ok(ovStatsText.includes('当前楼层') && ovStatsText.includes('已登记角色') && ovStatsText.includes('事实条目') && ovStatsText.includes('纪要条目'), `${tag}: Overview stats must show 纪要条目 alongside existing KPI cards`);
        const ovKpiRects = await panel.locator('[data-state="overviewStats"] .egm-ov-stats > div').evaluateAll(nodes =>
            nodes.map(n => {
                const r = n.getBoundingClientRect();
                return { top: Math.round(r.top), left: Math.round(r.left), width: Math.round(r.width), scrollW: n.scrollWidth, clientW: n.clientWidth };
            })
        );
        assert.equal(ovKpiRects.length, 4, `${tag}: Overview stats must render 4 KPI cards`);
        for (let i = 1; i < ovKpiRects.length; i++) {
            assert.ok(Math.abs(ovKpiRects[i].top - ovKpiRects[0].top) <= 2, `${tag}: all 4 Overview KPI cards must stay in one row (card ${i} top=${ovKpiRects[i].top} vs card 0 top=${ovKpiRects[0].top})`);
            assert.ok(ovKpiRects[i].left > ovKpiRects[i - 1].left, `${tag}: Overview KPI cards must sit left-to-right on one row`);
        }
        await checkNoOverflow(page, `${tag}/overview-4-kpis`);

        // =========================================================================
        // 4. Zero XSS & zero console/page errors
        // =========================================================================
        assert.equal(await page.evaluate(() => window.__xssTriggered), 0, `${tag}: XSS triggered`);
        assert.deepEqual(errors, [], `${tag}: console/page errors: ${errors.join(' | ')}`);
        console.log(`PASS browser_400_chronicles_e2e (${tag})`);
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
        await runViewport(browser, 1280, 'midnight-indigo');
        await runViewport(browser, 1280, 'paper-light');
        await runViewport(browser, 375, 'midnight-indigo');
        await runViewport(browser, 320, 'paper-light');
        console.log('PASS browser_400_chronicles_e2e (1280 dark/light + 375 mobile + 320 overflow)');
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exit(1);
});
