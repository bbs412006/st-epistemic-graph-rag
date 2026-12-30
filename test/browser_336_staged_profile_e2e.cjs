// Real Chromium E2E test for Staged Worldbook Profile UI & Option A Anti-Spoiler Masking:
// Verifies:
// 1. Non-staged NPC hides profileStageBar (zero clutter).
// 2. Staged NPC shows stage progress bar, active stage pill, dots, and stage switcher dropdown.
// 3. Option A strict masking: locked future stages hide BOTH title and trigger by default ("第 N 阶段 · 未解锁").
// 4. Clicking "揭开" previews title & trigger without unlocking; clicking "收起" hides them again.
// 5. Clicking "解锁此阶段" or changing dropdown unlocks the stage, updates profile showcase & stage chips.
// 6. Clicking "退回此阶段" retracts back cleanly.
// 7. Zero XSS, zero console/page errors, zero horizontal overflow across desktop/mobile & dark/light themes.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { shell, css, modules, bootstrap } = require('./browser_170.cjs');

async function checkNoOverflow(page, label) {
    const metrics = await page.evaluate(() => {
        const panel = document.querySelector('#eg-memory-panel');
        const body = panel?.querySelector('.egm-body');
        const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const bodyOverflow = body ? body.scrollWidth - body.clientWidth : 0;
        return { docOverflow, bodyOverflow };
    });
    assert.ok(metrics.docOverflow <= 2, `${label}: doc overflow ${metrics.docOverflow}px`);
    assert.ok(metrics.bodyOverflow <= 2, `${label}: body overflow ${metrics.bodyOverflow}px`);
}

async function runViewport(browser, width, theme) {
    const page = await browser.newPage({
        viewport: { width, height: 880 },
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
            const { ctx, handlers, g, ui } = window.story;
            window.host.eventSource.removeListener = () => {};
            window.fetch = async (url) => {
                if (url === '/api/settings/get') return Response.json({ settings: { extension_settings: window.host.extension_settings } });
                return Response.json({ ok: true });
            };
            Object.assign(window.host.extension_settings['st-epistemic-graph-rag'], {
                uiTheme,
                autoSeedProfileFromLore: true,
                analysisApi: { mode: 'tavern' },
                summaryApi: { mode: 'tavern' },
                vectorApi: { mode: 'disabled' }
            });

            const bookEntries = [
                {
                    uid: 'suwan',
                    keys: ['苏晚'],
                    comment: '苏晚',
                    content: [
                        '身份：苏氏医药继承人',
                        '外貌：黑长直发、琥珀瞳',
                        '【阶段一：青石镇初遇】',
                        '职业：医馆学徒',
                        '【阶段二：血月觉醒】',
                        '触发：发现主角真实身世后',
                        '职业：苏氏药堂少主',
                        '势力：北岸药行',
                        '【阶段三：终局盟约】',
                        '触发：共同平定北港风波',
                        '职业：北岸药行盟主'
                    ].join('\n')
                },
                {
                    uid: 'luli',
                    keys: ['陆离'],
                    comment: '陆离',
                    content: '陆离\n身份：港口书吏\n外貌：黑框眼镜'
                }
            ];

            const chat = [
                { is_user: true, name: '林舟', swipe_id: 0, extra: {}, mes: '我去医馆抓药。' },
                { is_user: false, name: '苏晚', swipe_id: 0, extra: {}, mes: '苏晚在柜台后为林舟配药。' }
            ];
            Object.assign(ctx, {
                chatId: 'v336-staged-profile-e2e',
                name1: '林舟',
                name2: '雾港故事',
                characterId: 0,
                characters: [{ name: '雾港故事', data: { character_book: { entries: bookEntries } } }],
                chatMetadata: {},
                chat
            });
            await handlers.get('CHAT_CHANGED')();

            g.bindPersona(ctx);
            g.registerNpc('苏晚', { origin: 'auto' });
            g.registerNpc('陆离', { origin: 'auto' });
            g.updateNpcProfile('陆离', { identity: '港口书吏', appearance: '黑框眼镜' }, { source: 'lorebook', floor: 1, loreSeeded: true });

            ui.openMemoryCenter('memories');
        }, theme);

        const panel = page.locator('#eg-memory-panel');
        await panel.waitFor({ state: 'visible' });
        await page.waitForTimeout(80);
        const tag = `${width}px/${theme}`;

        // Select 陆离 (non-staged) and open manage drawer -> stage bar must stay hidden
        await panel.locator('[data-action="selectNpc"][data-npc-id="陆离"]').click();
        await page.waitForTimeout(40);
        const manageBtn = panel.locator('[data-wb="npcManageBtn"]');
        if (await manageBtn.getAttribute('aria-expanded') !== 'true') {
            await manageBtn.click();
            await page.waitForTimeout(60);
        }
        assert.equal(await panel.locator('[data-wb="profileStageBar"]').isHidden(), true, `${tag}: non-staged NPC must hide stage bar`);

        // Select 苏晚 (staged) and click real "同步世界书" button -> stage bar & timeline appear with Option A masking
        await panel.locator('[data-action="selectNpc"][data-npc-id="苏晚"]').click();
        await page.waitForTimeout(60);
        await panel.locator('[data-action="seedNpcProfileFromLore"]').click();
        const stageBar = panel.locator('[data-wb="profileStageBar"]');
        await stageBar.waitFor({ state: 'visible' });
        const timeline = panel.locator('[data-wb="profileStageTimeline"]');
        await timeline.waitFor({ state: 'visible' });

        // Option A strict anti-spoiler assertion: locked stage titles & triggers must NOT exist anywhere in panel HTML!
        const maskedHtml = await panel.locator('[data-wb="npcProfileCard"]').innerHTML();
        assert.ok(maskedHtml.includes('青石镇初遇'), `${tag}: Stage 1 unlocked title should show`);
        assert.ok(maskedHtml.includes('第 2 阶段 · 未解锁'), `${tag}: Stage 2 should display masked label`);
        assert.ok(maskedHtml.includes('第 3 阶段 · 未解锁'), `${tag}: Stage 3 should display masked label`);
        assert.ok(!maskedHtml.includes('血月觉醒'), `${tag}: locked Stage 2 title MUST be hidden by default (Option A)`);
        assert.ok(!maskedHtml.includes('发现主角真实身世'), `${tag}: locked Stage 2 trigger MUST be hidden by default (Option A)`);
        assert.ok(!maskedHtml.includes('终局盟约'), `${tag}: locked Stage 3 title MUST be hidden by default (Option A)`);
        assert.ok(!maskedHtml.includes('苏氏药堂少主'), `${tag}: locked Stage 2 fields MUST NOT leak`);

        await checkNoOverflow(page, `${tag}/masked`);

        // Click "揭开" on Stage 2 -> previews title & trigger without unlocking!
        const lockedStage2 = timeline.locator('.egm-stage-item.is-locked').first();
        await lockedStage2.locator('[data-action="toggleRevealLoreStage"]').click();
        await page.waitForTimeout(50);
        const revealedText = await timeline.innerText();
        assert.ok(revealedText.includes('血月觉醒'), `${tag}: clicking 揭开 should preview Stage 2 title`);
        assert.ok(revealedText.includes('发现主角真实身世'), `${tag}: clicking 揭开 should preview Stage 2 trigger`);
        assert.ok(revealedText.includes('仅预览，不注入正文'), `${tag}: revealed stage must stay marked un-injected`);
        assert.ok(!revealedText.includes('终局盟约'), `${tag}: Stage 3 must stay masked`);

        // Click "收起" -> masks Stage 2 again
        await timeline.locator('.egm-stage-item.is-revealed [data-action="toggleRevealLoreStage"]').click();
        await page.waitForTimeout(50);
        assert.ok(!(await timeline.innerText()).includes('血月觉醒'), `${tag}: clicking 收起 should re-mask Stage 2`);

        // Click "解锁此阶段" on Stage 2 -> unlocks Stage 2 and updates profile fields & stage chips
        await timeline.locator('.egm-stage-item.is-locked').first().locator('[data-action="setNpcLoreStage"]').click();
        await page.waitForTimeout(200);
        const afterUnlockText = await panel.locator('[data-wb="npcProfileCard"]').innerText();
        assert.ok(afterUnlockText.includes('血月觉醒'), `${tag}: unlocked Stage 2 title should appear`);
        assert.ok(afterUnlockText.includes('苏氏药堂少主'), `${tag}: Stage 2 role should apply to showcase & chips`);
        assert.ok(afterUnlockText.includes('北岸药行'), `${tag}: Stage 2 affiliation should apply`);
        assert.ok(!afterUnlockText.includes('终局盟约'), `${tag}: Stage 3 must still be masked`);
        await checkNoOverflow(page, `${tag}/stage2`);

        // Switch to Stage 3 via styled choice dropdown (or native select)
        const trigger = stageBar.locator('.egm-choice-trigger');
        if (await trigger.count()) {
            await trigger.click();
            await page.waitForTimeout(50);
            await panel.locator('[role="listbox"] [role="option"]').nth(2).click();
        } else {
            const stageSelect = stageBar.locator('[data-wb="loreStageSelect"]');
            const stage3Value = await stageSelect.locator('option').nth(2).getAttribute('value');
            await stageSelect.selectOption(stage3Value);
        }
        await page.waitForTimeout(200);
        const afterStage3Text = await panel.locator('[data-wb="npcProfileCard"]').innerText();
        assert.ok(afterStage3Text.includes('终局盟约'), `${tag}: dropdown switch should unlock Stage 3`);
        assert.ok(afterStage3Text.includes('北岸药行盟主'), `${tag}: Stage 3 role should apply`);

        // Click "退回此阶段" on Stage 1 -> retracts Stage 2 & Stage 3 cleanly
        await timeline.locator('.egm-stage-item').first().locator('[data-action="setNpcLoreStage"]').click();
        await page.waitForTimeout(150);
        const afterRetractHtml = await panel.locator('[data-wb="npcProfileCard"]').innerHTML();
        assert.ok(afterRetractHtml.includes('医馆学徒'), `${tag}: retracting to Stage 1 should restore Stage 1 role`);
        assert.ok(!afterRetractHtml.includes('血月觉醒'), `${tag}: retracting should re-mask Stage 2`);
        assert.ok(!afterRetractHtml.includes('终局盟约'), `${tag}: retracting should re-mask Stage 3`);
        await checkNoOverflow(page, `${tag}/retracted`);

        const xssCount = await page.evaluate(() => window.__xssTriggered);
        assert.equal(xssCount, 0, `${tag}: XSS triggered`);
        assert.deepEqual(errors, [], `${tag}: console/page errors: ${errors.join(' | ')}`);
    } finally {
        await page.close();
    }
}

(async () => {
    const browser = await chromium.launch({ headless: true });
    try {
        await runViewport(browser, 1280, 'midnight-indigo');
        await runViewport(browser, 1280, 'paper-light');
        await runViewport(browser, 375, 'midnight-indigo');
        console.log('PASS browser_336_staged_profile_e2e (1280 dark/light + 375 mobile, Option A strict masking & stage switching)');
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exit(1);
});
