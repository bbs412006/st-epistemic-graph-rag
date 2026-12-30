// Real Chromium E2E test for Address Forms & Self-Title Separation + Relation Chart Linkage:
// Verifies at 1280px (dark + light) and 375px (mobile):
// 1. Role Profile Card cleanly separates `别名` (entity aliases only) from `称呼设定`
//    (`[data-wb="profileAddressBox"]`), displaying `自称「本座」`, `称呼他人` chips,
//    `他人称呼` chips, and `关系图` button.
// 2. Clicking an incoming `他人称呼` chip opens the relation editor for `(from -> selectedNpc)`,
//    and saving updates BOTH the profile card AND the relation chart (single source of truth).
// 3. Editing & saving `自我称谓` (`[data-profile-field="selfTitle"]`) persists and reflects
//    in both the Role Profile Card and the Relation Chart.
// 4. Relation Chart (`openRoleChart`): focused person header displays `自称「...」`, moving
//    the `asOf` floor slider replays earlier `selfTitle` (`本王` -> `朕`), edge `<title>` and
//    `addressAs`-only SVG callout display mutual address forms, and `互称演变` trail renders cleanly.
// 5. Persisted Data Explorer (`data` tab) displays `selfTitle` badge and searches by it.
// 6. Zero XSS, zero console/page errors, zero horizontal overflow across viewports & themes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { shell, css, modules, bootstrap } = require('./browser_170.cjs');

async function checkNoOverflow(page, label) {
    const metrics = await page.evaluate(() => {
        const panel = document.querySelector('#eg-memory-panel');
        const body = panel?.querySelector('.egm-body');
        const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        const bodyOverflow = body ? body.scrollWidth - body.clientWidth : 0;
        const chart = panel?.querySelector('[data-state="relationGraph"]');
        const chartOverflow = chart && !chart.hidden ? chart.scrollWidth - chart.clientWidth : 0;
        return { docOverflow, bodyOverflow, chartOverflow };
    });
    assert.ok(metrics.docOverflow <= 2, `${label}: doc overflow ${metrics.docOverflow}px`);
    assert.ok(metrics.bodyOverflow <= 2, `${label}: body overflow ${metrics.bodyOverflow}px`);
    assert.ok(metrics.chartOverflow <= 2, `${label}: chart overflow ${metrics.chartOverflow}px`);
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

    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        await page.evaluate(bootstrap, { sources: modules });

        await page.evaluate(async ({ uiTheme, vpWidth }) => {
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
                autoSeedProfileFromLore: false,
                analysisApi: { mode: 'tavern' },
                summaryApi: { mode: 'tavern' },
                vectorApi: { mode: 'disabled' }
            });

            const chat = [
                { is_user: true, name: '林舟', swipe_id: 0, extra: {}, mes: '见过殿下。' },
                { is_user: false, name: '雾港故事', swipe_id: 0, extra: {}, mes: '沈星微颔首，林舟唤他沈王爷。' },
                { is_user: true, name: '林舟', swipe_id: 0, extra: {}, mes: '事不宜迟，动身吧。' },
                { is_user: false, name: '雾港故事', swipe_id: 0, extra: {}, mes: '沈星登位教主后自称本座，林舟改口唤他阿星，沈星唤苏晚晚儿。' },
                { is_user: false, name: '雾港故事', swipe_id: 0, extra: {}, mes: '众人在北殿议事。' }
            ];
            Object.assign(ctx, {
                chatId: `v337-address-chart-e2e-${vpWidth}-${uiTheme}`,
                name1: '林舟',
                name2: '雾港故事',
                characterId: 0,
                characters: [{ name: '雾港故事', data: {} }],
                chatMetadata: {},
                chat
            });
            await handlers.get('CHAT_CHANGED')();

            const { id: protagId } = g.bindPersona(ctx);
            g.registerNpc('沈星', '沈星', ['黑猫']);
            g.registerNpc('苏晚');

            // Floor 1 -> Floor 3 evolution of selfTitle (本王 -> 本座)
            g.updateNpcProfile('沈星', {
                identity: '北境旧王',
                role: '北境亲王',
                selfTitle: '本王'
            }, { source: 'lorebook', floor: 1, recordRevision: true });
            g.updateNpcProfile('沈星', {
                role: '玄渊教主',
                selfTitle: '本座'
            }, { source: 'story', floor: 3, recordRevision: true });
            g.updateNpcProfile('苏晚', {
                identity: '药堂医女',
                role: '医者'
            }, { source: 'lorebook', floor: 1, recordRevision: true });

            // Relations:
            // 1) 林舟 -> 沈星 evolves addressAs: #1 沈王爷 -> #3 阿星 (with XSS payload in note to verify escaping)
            g._writeRelation(protagId, '沈星', {
                kind: '旧识',
                stance: '敬重',
                polarity: 'reverent',
                addressAs: '沈王爷',
                note: `昔日同袍 ${xss}`
            }, { floor: 1, source: 'story' });
            g._writeRelation(protagId, '沈星', {
                stance: '亲近',
                polarity: 'positive',
                addressAs: '阿星'
            }, { floor: 3, source: 'story' });
            // 2) 沈星 -> 林舟 outgoing addressAs
            g._writeRelation('沈星', protagId, {
                kind: '心腹',
                stance: '信任',
                polarity: 'positive',
                addressAs: '阿舟'
            }, { floor: 3, source: 'story' });
            // 3) 沈星 -> 苏晚 addressAs-ONLY edge (no stance, no kind) to verify SVG callout fallback (`称晚儿`)
            g._writeRelation('沈星', '苏晚', {
                addressAs: '晚儿'
            }, { floor: 3, source: 'story' });

            await g.ingestEvent({
                event: { id: 'ev3', messageId: 3, location: '北殿', participants: ['沈星', protagId, '苏晚'] },
                facts: [{
                    id: 'f3',
                    shortId: 'f1',
                    content: `林舟与沈星在北殿定下盟约 ${xss}`,
                    entities: ['林舟', '沈星']
                }],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f3', sourceType: 'ACTOR', learnedAtMsg: 3 },
                    { npcId: protagId, factId: 'f3', sourceType: 'ACTOR', learnedAtMsg: 3 }
                ]
            }, { skipEmbedding: true });

            ui.openMemoryCenter('memories');
        }, { uiTheme: theme, vpWidth: width });

        const panel = page.locator('#eg-memory-panel');
        await panel.waitFor({ state: 'visible' });
        await page.waitForTimeout(80);
        const tag = `${width}px/${theme}`;

        // 1. Select 沈星 and verify Role Profile Card separation of 别名 vs 称呼设定
        await panel.locator('[data-action="selectNpc"][data-npc-id="沈星"]').click();
        await page.waitForTimeout(60);
        const manageBtn = panel.locator('[data-wb="npcManageBtn"]');
        if (await manageBtn.getAttribute('aria-expanded') !== 'true') {
            await manageBtn.click();
            await page.waitForTimeout(60);
        }

        const profileCard = panel.locator('[data-wb="npcProfileCard"]');
        const addressBox = profileCard.locator('[data-wb="profileAddressBox"]');
        await addressBox.waitFor({ state: 'visible' });

        // Entity aliases row shows 黑猫 only (never 阿星 / 晚儿 / 阿舟)
        const cardText = await profileCard.innerText();
        assert.ok(cardText.includes('黑猫'), `${tag}: entity alias 黑猫 should show in profile card`);
        const aliasRowText = await profileCard.locator('.egm-sheet-chips').first().innerText();
        assert.ok(aliasRowText.includes('黑猫'), `${tag}: 别名 chip row must contain 黑猫`);
        assert.ok(!aliasRowText.includes('阿星'), `${tag}: 别名 chip row must NOT contain interpersonal address 阿星`);
        assert.ok(!aliasRowText.includes('阿舟'), `${tag}: 别名 chip row must NOT contain outgoing address 阿舟`);

        // Address box shows 自称「本座」, 他人称呼 (林舟 称「阿星」), 称呼他人 (称 林舟「阿舟」, 称 苏晚「晚儿」), and 关系图 button
        assert.equal(await addressBox.locator('.egm-address-self-badge').textContent(), '自称「本座」', `${tag}: selfTitle badge must show 自称「本座」`);
        const incomingChip = addressBox.locator('.egm-address-chip.is-incoming[data-from="林舟"][data-target="沈星"]');
        await incomingChip.waitFor({ state: 'visible' });
        assert.equal((await incomingChip.textContent()).trim(), '林舟 称「阿星」', `${tag}: incoming chip must show 林舟 称「阿星」`);
        const outLinChip = addressBox.locator('.egm-address-chip.is-outgoing[data-from="沈星"][data-target="林舟"]');
        assert.equal((await outLinChip.textContent()).trim(), '称 林舟「阿舟」', `${tag}: outgoing chip to 林舟 must show 称 林舟「阿舟」`);
        const outSuChip = addressBox.locator('.egm-address-chip.is-outgoing[data-from="沈星"][data-target="苏晚"]');
        assert.equal((await outSuChip.textContent()).trim(), '称 苏晚「晚儿」', `${tag}: outgoing chip to 苏晚 must show 称 苏晚「晚儿」`);
        const chartShortcut = addressBox.locator('[data-action="openRoleChart"][data-focus-id="沈星"]');
        await chartShortcut.waitFor({ state: 'visible' });
        await checkNoOverflow(page, `${tag}/profile-showcase`);

        // 2. Click incoming 他人称呼 chip -> opens relation editor for (林舟 -> 沈星); save updates BOTH profile card AND relation chart
        await incomingChip.click();
        const relDlg = panel.locator('[data-state="relationEditor"]');
        await relDlg.waitFor({ state: 'visible' });
        assert.equal((await relDlg.locator('[data-rel="title"]').textContent()).trim(), '林舟 → 沈星', `${tag}: incoming chip must open editor for 林舟 → 沈星`);
        assert.equal(await relDlg.locator('[data-rel-field="addressAs"]').inputValue(), '阿星', `${tag}: editor must prefill existing addressAs 阿星`);

        await relDlg.locator('[data-rel-field="addressAs"]').fill('星兄');
        await relDlg.locator('[data-action="saveNpcRelation"]').click();
        await relDlg.waitFor({ state: 'hidden' });
        await page.waitForTimeout(80);

        // Profile card updates immediately from single source of truth
        assert.equal(
            (await addressBox.locator('.egm-address-chip.is-incoming[data-from="林舟"][data-target="沈星"]').textContent()).trim(),
            '林舟 称「星兄」',
            `${tag}: saving incoming relation editor must update profile card chip to 星兄`
        );

        // 3. Edit & save 自我称谓 (`[data-profile-field="selfTitle"]`) to 朕 -> persists and updates profile card
        await profileCard.locator('[data-action="toggleProfileEdit"]').click();
        const selfTitleInput = profileCard.locator('[data-profile-field="selfTitle"]');
        await selfTitleInput.waitFor({ state: 'visible' });
        assert.equal(await selfTitleInput.inputValue(), '本座', `${tag}: selfTitle input should prefill 本座`);
        await selfTitleInput.fill('朕');
        await profileCard.locator('[data-action="saveNpcProfile"]').click();
        await page.waitForTimeout(100);

        assert.equal(
            await addressBox.locator('.egm-address-self-badge').textContent(),
            '自称「朕」',
            `${tag}: saving selfTitle in profile editor must update showcase badge to 自称「朕」`
        );
        await checkNoOverflow(page, `${tag}/profile-after-save`);

        // 4. Click 关系图 shortcut (`openRoleChart`) -> verify Relation Chart selfTitle, asOf slider replay, edge <title>, addressAs-only callout, & 互称演变 trail
        await addressBox.locator('[data-action="openRoleChart"][data-focus-id="沈星"]').click();
        const graphBox = panel.locator('[data-state="relationGraph"]');
        await graphBox.waitFor({ state: 'visible' });
        await page.waitForTimeout(100);

        // Focused person header shows 自称「朕」
        const liveSelfTitle = graphBox.locator('.egm-rc-heading .egm-rc-self-title');
        await liveSelfTitle.waitFor({ state: 'visible' });
        assert.equal(await liveSelfTitle.textContent(), '自称「朕」', `${tag}: relation chart header must reflect saved selfTitle 自称「朕」`);

        // Single source of truth: 林舟 -> 沈星 record displays updated 称「星兄」
        const recLinShen = graphBox.locator('.egm-rc-record[data-from="林舟"][data-to="沈星"]');
        await recLinShen.waitFor({ state: 'visible' });
        assert.equal(await recLinShen.locator('.egm-rc-addr').textContent(), '称「星兄」', `${tag}: relation chart must reflect updated incoming address 星兄`);

        // 互称演变 trail renders cleanly in pair linkage card (#1 称「沈王爷」 → #3 称「阿星」 → #4 称「星兄」)
        const linkage = graphBox.locator('.egm-rc-linkage');
        await linkage.waitFor({ state: 'visible' });
        const linkageText = await linkage.innerText();
        assert.match(linkageText, /互称演变/, `${tag}: linkage card must render 互称演变`);
        assert.match(linkageText, /沈王爷.*阿星.*星兄/, `${tag}: 互称演变 trail must show 沈王爷 -> 阿星 -> 星兄`);

        // Edge <title> / aria-label preserve 称「晚儿」, while inline straight-line label prioritizes relation kind without addressAs
        const arcShenSu = graphBox.locator('.egm-rc-arc[data-from="沈星"][data-to="苏晚"]');
        await arcShenSu.waitFor({ state: 'visible' });
        const arcLabel = await arcShenSu.getAttribute('aria-label');
        const arcTitle = await arcShenSu.locator('title').textContent();
        assert.match(arcLabel || '', /称「晚儿」/, `${tag}: edge aria-label must include 称「晚儿」`);
        assert.match(arcTitle || '', /称「晚儿」/, `${tag}: edge <title> must include 称「晚儿」`);

        // 沈星 -> 林舟 has kind 心腹 + addressAs 阿舟: straight line displays 心腹 (relation kind only, never addressAs)
        const arcShenLin = graphBox.locator('.egm-rc-arc[data-from="沈星"][data-to="林舟"]');
        assert.equal(await arcShenLin.locator('.egm-rc-callout').textContent(), '心腹', `${tag}: straight-line label must prioritize relation kind without addressAs`);

        // Select 苏晚 node: addressAs-only neutral edge does not put addressAs on the line itself, while side panel shows 称「晚儿」
        await graphBox.locator('.egm-rc-node[data-id="苏晚"]').click();
        await page.waitForTimeout(80);
        assert.equal(await arcShenSu.locator('.egm-rc-callout').count(), 0, `${tag}: addressAs-only neutral edge must not render addressAs on the straight line`);
        assert.equal(await graphBox.locator('.egm-rc-record[data-from="沈星"][data-to="苏晚"] .egm-rc-addr').textContent(), '称「晚儿」', `${tag}: inspector card still displays 称「晚儿」`);
        await checkNoOverflow(page, `${tag}/relation-chart-live`);

        // Focus 沈星 again, then open history bar & move asOf floor slider to floor 1 -> replays earlier selfTitle 自称「本王」!
        await graphBox.locator('.egm-rc-node[data-id="沈星"]').click();
        await page.waitForTimeout(60);
        await graphBox.locator('[data-rc="history"]').click();
        const slider = graphBox.locator('[data-rc="slider"]');
        await slider.waitFor({ state: 'visible' });
        await slider.evaluate((el) => {
            el.value = '1';
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await page.waitForTimeout(120);
        assert.equal(
            await graphBox.locator('.egm-rc-heading .egm-rc-self-title').textContent(),
            '自称「本王」',
            `${tag}: moving asOf slider to floor 1 must replay earlier selfTitle 自称「本王」`
        );
        await checkNoOverflow(page, `${tag}/relation-chart-asof-1`);

        // Return to latest -> restores 自称「朕」
        await graphBox.locator('[data-rc="latest"]').click();
        await page.waitForTimeout(100);
        assert.equal(
            await graphBox.locator('.egm-rc-heading .egm-rc-self-title').textContent(),
            '自称「朕」',
            `${tag}: clicking 最新 must restore live selfTitle 自称「朕」`
        );

        // 5. Persisted Data Explorer (inside Settings -> dataExplorer fold -> `actors`): displays selfTitle badge and searches by it
        await panel.locator('.egm-tab[data-tab="settings"]').click();
        await page.waitForTimeout(80);
        const dataFold = panel.locator('[data-fold="dataExplorer"]');
        if (!(await dataFold.evaluate(el => el.open))) {
            await dataFold.locator('> summary').click();
            await page.waitForTimeout(80);
        }
        await panel.locator('[data-action="setDataSection"][data-data-section="actors"]').first().click();
        await page.waitForTimeout(60);

        const dataBody = panel.locator('[data-state="dataBody"]');
        await dataBody.locator('.egm-data-self-title').first().waitFor({ state: 'visible' });
        assert.equal(await dataBody.locator('.egm-data-self-title').first().textContent(), '自称「朕」', `${tag}: data explorer must show 自称「朕」 badge`);

        await panel.locator('[data-data="search"]').fill('朕');
        await page.waitForTimeout(60);
        const searchText = await dataBody.innerText();
        assert.ok(searchText.includes('沈星'), `${tag}: data explorer search by selfTitle 朕 must match 沈星`);
        assert.ok(!searchText.includes('药堂医女'), `${tag}: data explorer search by 朕 must filter out 苏晚`);
        await checkNoOverflow(page, `${tag}/data-tab-actors`);

        // 5.5. Recent habitual + occasional variants UI: 本小王 selfTitle variant & 沈姑娘 incoming variant
        await page.evaluate(() => {
            const { g, ui } = window.story;
            const protagId = g.activePersonaId;
            // Record casual variant usage at later floor (manual 朕 & 星兄 remain primary; 本小王 & 沈姑娘 become 偶用)
            g.recordSelfTitleUsage('沈星', '本小王', { floor: 5, source: 'story' });
            g.recordAddressUsage(protagId, '沈星', '沈姑娘', { floor: 5, source: 'story' });
            g.recordAddressUsage('沈星', protagId, '林公子', { floor: 5, source: 'story' });
            ui.updateStatus?.();
        });
        await panel.locator('.egm-tab[data-tab="memories"]').click();
        await page.waitForTimeout(80);
        await panel.locator('[data-action="selectNpc"][data-npc-id="沈星"]').click();
        await page.waitForTimeout(80);

        const selfVarBtn = addressBox.locator('[data-action="promoteAddressVariant"][data-kind="selfTitle"][data-term="本小王"]');
        await selfVarBtn.waitFor({ state: 'visible' });
        assert.equal((await selfVarBtn.textContent()).trim(), '偶用「本小王」', `${tag}: selfTitle occasional variant pill must render`);
        const inVarBtn = addressBox.locator('[data-action="promoteAddressVariant"][data-kind="relation"][data-term="沈姑娘"]');
        await inVarBtn.waitFor({ state: 'visible' });
        assert.equal((await inVarBtn.textContent()).trim(), '偶用「沈姑娘」', `${tag}: incoming occasional variant pill must render`);
        await checkNoOverflow(page, `${tag}/profile-variants`);

        // Promote 本小王 -> becomes primary, 朕 becomes 偶用「朕」; then remove 偶用「朕」
        await selfVarBtn.click();
        await page.waitForTimeout(90);
        assert.match((await addressBox.locator('.egm-address-self-badge').textContent()) || '', /自称「本小王」/, `${tag}: promoting variant must update primary to 本小王`);
        const oldSelfVarDel = addressBox.locator('[data-action="removeAddressVariant"][data-kind="selfTitle"][data-term="朕"]');
        await oldSelfVarDel.waitFor({ state: 'visible' });
        await oldSelfVarDel.click();
        await page.waitForTimeout(90);
        assert.equal(await addressBox.locator('[data-action="promoteAddressVariant"][data-kind="selfTitle"][data-term="朕"]').count(), 0, `${tag}: removing occasional variant must clear pill`);

        // Relation Chart shows 偶用「沈姑娘」 & 偶用「林公子」
        await addressBox.locator('[data-action="openRoleChart"][data-focus-id="沈星"]').click();
        await graphBox.waitFor({ state: 'visible' });
        await page.waitForTimeout(90);
        const recLinShenVar = graphBox.locator('.egm-rc-record[data-from="林舟"][data-to="沈星"] .egm-rc-variant-tag');
        await recLinShenVar.waitFor({ state: 'visible' });
        assert.equal((await recLinShenVar.textContent()).trim(), '偶用「沈姑娘」', `${tag}: relation chart record must show incoming occasional variant`);
        const arcLinShenTitle = await graphBox.locator('.egm-rc-arc[data-from="林舟"][data-to="沈星"] title').textContent();
        assert.match(arcLinShenTitle || '', /偶用「沈姑娘」/, `${tag}: relation chart SVG title must include occasional variant`);
        await checkNoOverflow(page, `${tag}/relation-chart-variants`);

        // Data Explorer searches and renders occasional variants
        await panel.locator('.egm-tab[data-tab="settings"]').click();
        await page.waitForTimeout(80);
        if (!(await dataFold.evaluate(el => el.open))) {
            await dataFold.locator('> summary').click();
            await page.waitForTimeout(80);
        }
        await panel.locator('[data-action="setDataSection"][data-data-section="actors"]').first().click();
        await page.waitForTimeout(60);
        await panel.locator('[data-data="search"]').fill('沈姑娘');
        await page.waitForTimeout(60);
        const varDataText = await dataBody.innerText();
        assert.ok(varDataText.includes('林舟') && varDataText.includes('沈姑娘'), `${tag}: data explorer search by occasional variant 沈姑娘 must match`);
        await checkNoOverflow(page, `${tag}/data-tab-variants`);

        // 6. Zero XSS & zero console/page errors
        assert.equal(await page.evaluate(() => window.__xssTriggered), 0, `${tag}: XSS triggered`);
        assert.deepEqual(errors, [], `${tag}: console/page errors: ${errors.join(' | ')}`);
        console.log(`PASS browser_337_address_chart_e2e (${tag})`);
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
        console.log('PASS browser_337_address_chart_e2e (1280 dark/light + 375 mobile)');
    } finally {
        await browser.close();
    }
})().catch(err => {
    console.error(err);
    process.exit(1);
});
