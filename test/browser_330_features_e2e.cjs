// Comprehensive Chromium E2E test for Haro v3.3.0 (Phases 1–5):
// - Phase 1: Continuity 2-col strip, 4-tier/compacted filter & restore, inline memoryTier edit,
//            commitment prerequisites/dependsOnIds & cycle prevention, epistemic evolution arc & open doubts,
//            reverse recall explainer (playground + prefillExplainLog + one-click restore).
// - Phase 2: Reunion absence anchor badge in logs & playground, zero secret leak, toggle persistence.
// - Phase 3: Lightweight relation addressAs-only save, badge in role list, 互称演变 in relation chart, XSS safety.
// - Phase 4: Local consistency guard op log card, 忽略本次 / 带纠偏重生成 actions, toggle persistence.
// - Phase 5: Clickable ! help-dot popover (positioning, switch, Esc, outside click, tab switch),
//            4 API cards single-card accordion, thinking visible directly, advanced/profiles folds + dynamic summary,
//            Overview vs Settings deduplication & gotoOverview jump links.
// Runs at both desktop (1280px) and mobile (375px) viewports with zero pageerror, zero XSS, zero overflow.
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
        return { docOverflow, bodyOverflow };
    });
    assert.ok(metrics.docOverflow <= 2, `${label}: document horizontal overflow ${metrics.docOverflow}px`);
    assert.ok(metrics.bodyOverflow <= 2, `${label}: panel body horizontal overflow ${metrics.bodyOverflow}px`);
}

async function verifyViewport(browser, width) {
    const page = await browser.newPage({
        offline: true,
        viewport: { width, height: 860 },
        hasTouch: true,
        isMobile: width < 600
    });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => {
        if (msg.type() === 'error') errors.push(msg.text());
    });
    page.setDefaultTimeout(12000);

    try {
        await page.setContent(shell);
        await page.addStyleTag({ content: css });
        await page.evaluate(bootstrap, { sources: modules });

        // Seed rich scenario covering Phases 1–5
        await page.evaluate(async () => {
            window.__xssTriggered = 0;
            const xss = '<img src=x onerror="window.__xssTriggered++">';
            const { ctx, handlers, g, ui } = window.story;
            window.host.eventSource.removeListener = () => {};
            window.fetch = async (url) => {
                if (url === '/api/settings/get') return Response.json({ settings: { extension_settings: window.host.extension_settings } });
                return Response.json({ ok: true });
            };
            const runtime = await import('haro/runtime_state.js');
            const diag = await import('haro/diagnostics.js');
            const cg = await import('haro/consistency_guard.js');

            const chat = Array.from({ length: 30 }, (_, idx) => ({
                is_user: idx % 2 === 0,
                name: idx % 2 === 0 ? '林舟' : '沈星',
                swipe_id: 0,
                extra: {},
                mes: `<ta_zh>第${idx}楼雾港雨夜。</ta_zh>`
            }));
            Object.assign(ctx, {
                chatId: 'v330-e2e-chat',
                name1: '林舟',
                name2: '沈星',
                chatMetadata: {},
                chat
            });
            await handlers.get('CHAT_CHANGED')();

            const { id: protagId } = g.bindPersona(ctx);
            g.registerNpc('沈星');
            g.registerNpc('陆离');
            g.registerNpc('陈墨');

            // Stable traits + dynamic state for continuity strip
            g.updateNpcProfile('沈星', {
                identity: '北港旧造船世家后人',
                appearance: '天生银发、灰瞳',
                role: '船匠'
            }, { source: 'lorebook', floor: 0, recordRevision: true });
            g.updateNpcProfile('沈星', {
                appearance: '白衬衫',
                status: '冷静警惕',
                items: '北闸铜钥匙'
            }, {
                source: 'story', floor: 2, recordRevision: true,
                proofs: {
                    appearance: { quote: '白衬衫' },
                    status: { quote: '冷静警惕' },
                    items: { quote: '北闸铜钥匙' }
                }
            });

            // Facts: normal, compacted transient x2, epistemic evolution chain + open doubt, secret on 陆离 only
            await g.ingestEvent({
                event: { id: 'ev3', messageId: 3, location: '北港码头', timestamp: '第1天·夜', participants: ['沈星', protagId] },
                facts: [
                    { id: 'f_comp1', shortId: 'f1', content: '沈星在街角买了热茶暖手。', entities: ['热茶'], importance: 1 },
                    { id: 'f_comp2', shortId: 'f2', content: '码头风铃响了两声。', entities: ['风铃'], importance: 1 },
                    { id: 'f_norm', shortId: 'f3', content: '沈星与林舟约好追查北闸沉船旧案。', entities: ['北闸沉船'], keywords: ['北闸沉船'] }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_comp1', sourceType: 'ACTOR', learnedAtMsg: 3 },
                    { npcId: '沈星', factId: 'f_comp2', sourceType: 'WITNESS', learnedAtMsg: 3 },
                    { npcId: '沈星', factId: 'f_norm', sourceType: 'ACTOR', learnedAtMsg: 3 }
                ]
            }, { skipEmbedding: true });

            // Epistemic evolution chain: rumor/inferred at floor 6 -> confirmed at floor 15, plus open doubt at floor 16
            await g.ingestEvent({
                event: { id: 'ev6', messageId: 6, location: '船厂', timestamp: '第2天·早', participants: ['沈星'] },
                facts: [
                    { id: 'f_evo1', shortId: 'f4', content: '沈星怀疑旧船主失踪与北境商会有关。', entities: ['旧船主', '北境商会'], narrative: { key: '旧船主失踪', status: 'open', importance: 3 } }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_evo1', sourceType: 'INFERRED', learnedAtMsg: 6, confidence: 0.55, basisFactIds: ['f_norm'], noticedCue: '沉船账页有北境商会印记' }
                ]
            }, { skipEmbedding: true });
            await g.ingestEvent({
                event: { id: 'ev15', messageId: 15, location: '船厂', timestamp: '第4天·晚', participants: ['沈星'] },
                facts: [
                    { id: 'f_evo2', shortId: 'f5', content: '沈星亲眼核对账册，确认旧船主当年被北境商会调往北境。', entities: ['旧船主', '北境商会'], supersedesFactId: 'f_evo1', narrative: { key: '旧船主失踪', status: 'open', importance: 4 } }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_evo2', sourceType: 'ACTOR', learnedAtMsg: 15, confidence: 1 }
                ]
            }, { skipEmbedding: true });
            await g.ingestEvent({
                event: { id: 'ev16', messageId: 16, location: '船厂', timestamp: '第5天·早', participants: ['沈星'] },
                facts: [
                    { id: 'f_doubt', shortId: 'f6', content: '沈星推测封存的密室暗门后藏着第二份账簿。', entities: ['密室暗门', '账簿'] }
                ],
                epistemicGrants: [
                    { npcId: '沈星', factId: 'f_doubt', sourceType: 'INFERRED', learnedAtMsg: 16, confidence: 0.6, basisFactIds: ['f_norm'], noticedCue: '暗门缝隙有新刮痕' }
                ]
            }, { skipEmbedding: true });

            // Secret known ONLY by 陆离 (never 沈星)
            await g.ingestEvent({
                event: { id: 'ev8', messageId: 8, location: '档案室', timestamp: '第2天·夜', participants: ['陆离'] },
                facts: [
                    { id: 'f_secret', shortId: 'f7', content: '陆离私藏着一枚盖有朱印的皇室密诏。', entities: ['皇室密诏'], keywords: ['皇室密诏'], isSecret: true }
                ],
                epistemicGrants: [
                    { npcId: '陆离', factId: 'f_secret', sourceType: 'ACTOR', learnedAtMsg: 8 }
                ]
            }, { skipEmbedding: true });

            // Mark f_comp1 and f_comp2 as compacted transient facts
            for (const fid of ['f_comp1', 'f_comp2']) {
                const fact = g.facts.get(fid);
                fact.memoryTier = 'transient';
                fact.compacted = { atFloor: 28, reason: '老化低价值临时细节', tier: 'transient' };
            }

            // Commitments for causality & cycle prevention
            const cBase = g.addCommitment({
                content: '拿到北境通行证',
                createdAtMsg: 10,
                knowers: ['沈星', protagId],
                withNpcs: [protagId]
            });
            const cMain = g.addCommitment({
                content: '帮沈星寻父',
                createdAtMsg: 11,
                knowers: ['沈星', protagId],
                withNpcs: [protagId]
            });
            window.__e2eIds = { cBaseId: cBase.id, cMainId: cMain.id };

            // Relation with addressAs evolution history (陆先生 -> 阿离)
            g.updateNpcRelation('沈星', '陆离', { kind: '旧识', stance: '熟识', addressAs: '陆先生' }, { floor: 4, source: 'story', evidence: '沈星称陆离为陆先生' });
            g.updateNpcRelation('沈星', '陆离', { addressAs: '阿离' }, { floor: 18, source: 'story', evidence: '沈星改口称陆离为阿离' });

            // Push a recall log with reunionAnchors + two consistency_guard op logs (with XSS payload)
            const recallLog = diag.memoryLogStore.appendRecall('v330-e2e-chat', {
                floor: 20,
                speaker: '沈星',
                queryText: '旧船主和北闸沉船怎么回事？',
                prompt: '示例注入',
                items: [{ factId: 'f_norm', shortId: 'f3', effectiveText: '沈星与林舟约好追查北闸沉船旧案。', emitted: true, score: 0.91 }],
                reunionAnchors: [{ npcId: '沈星', gapFloors: 14, gapDays: 5, line: '【久别重逢】上次同场在第 6 楼' }]
            });
            const rec1 = cg.storeGuardRecord(runtime.guardState, 'v330-e2e-chat', {
                floor: 22,
                speakers: ['沈星'],
                findings: [{
                    kind: 'trait_conflict',
                    severity: 'high',
                    npcId: '沈星',
                    summary: `外貌描写与固有特征冲突 ${xss}`,
                    excerpt: `乌黑长发 ${xss}`
                }]
            });
            const log1 = diag.memoryLogStore.appendOp('v330-e2e-chat', {
                opType: 'consistency_guard',
                floor: 22,
                title: '一致性守卫发现 1 处冲突',
                summary: '检测到外貌描写冲突',
                stats: {
                    guardStatus: 'pending',
                    guardRecordId: rec1.id,
                    findings: rec1.findings
                }
            });
            const rec2 = cg.storeGuardRecord(runtime.guardState, 'v330-e2e-chat', {
                floor: 24,
                speakers: ['沈星'],
                findings: [{
                    kind: 'item_conflict',
                    severity: 'medium',
                    npcId: '沈星',
                    summary: '使用了已失去的物品',
                    excerpt: '取出旧怀表'
                }]
            });
            const log2 = diag.memoryLogStore.appendOp('v330-e2e-chat', {
                opType: 'consistency_guard',
                floor: 24,
                title: '一致性守卫发现 1 处冲突',
                summary: '检测到物品冲突',
                stats: {
                    guardStatus: 'pending',
                    guardRecordId: rec2.id,
                    findings: rec2.findings
                }
            });
            window.__e2eLogs = { recallLogId: recallLog.id, guardLog1: log1.id, guardLog2: log2.id };
            ui.openMemoryCenter('memories');
        });

        const root = page.locator('#eg-memory-panel');
        await root.waitFor({ state: 'visible' });
        const pickChoice = async (container, key, value) => {
            const btn = container.locator(`[data-choice="${key}"]`);
            if (await btn.count()) {
                await btn.first().click();
                await page.locator(`.egm-choice-layer[open] [data-value="${value}"]`).click();
            } else {
                await container.locator(`select[data-field="${key}"], select[data-edit-field="${key}"], select[data-rel-field="${key}"]`).selectOption(value, { force: true });
            }
        };

        // =====================================================================
        // PHASE 1 & PHASE 3 (Memories tab): Continuity, Compacted, Tier, Causality, AddressAs
        // =====================================================================
        await root.locator('[data-action="selectNpc"][data-npc-id="沈星"]').click();

        // 1A. Unified read-first 2-column profile showcase + on-demand edit mode toggle
        await root.locator('[data-action="toggleNpcManage"]').click();
        const contBox = root.locator('[data-wb="profileContinuity"]');
        const editWrap = root.locator('[data-wb="profileEditorWrap"]');
        await contBox.waitFor({ state: 'visible' });
        assert.equal(await editWrap.isHidden(), true, 'Edit form must stay collapsed in read-first profile view');
        const contText = await contBox.innerText();
        assert.match(contText, /稳定设定/);
        assert.match(contText, /天生银发、灰瞳/);
        assert.match(contText, /船匠/);
        assert.match(contText, /动态状态/);
        assert.match(contText, /白衬衫/);
        assert.match(contText, /北闸铜钥匙/);
        // Toggle edit mode -> form appears & showcase hides; Cancel -> showcase returns
        await root.locator('[data-action="toggleProfileEdit"]').click();
        await editWrap.waitFor({ state: 'visible' });
        assert.equal(await contBox.isHidden(), true, 'Showcase should hide while editing profile');
        await root.locator('[data-action="cancelProfileEdit"]').click();
        await contBox.waitFor({ state: 'visible' });
        assert.equal(await editWrap.isHidden(), true, 'Edit form should collapse after cancel');

        // 1B. Role relation badge (称「阿离」) + addressAs-only relation creation (沈星 -> 陈墨)
        const roleRelBox = root.locator('[data-wb="npcRelationsList"]');
        await roleRelBox.waitFor({ state: 'visible' });
        const roleRelText = await roleRelBox.innerText();
        assert.match(roleRelText, /称「阿离」/);
        await roleRelBox.locator('[data-action="addRelation"]').click();
        const relDlg = root.locator('[data-state="relationEditor"]');
        await relDlg.waitFor({ state: 'visible' });
        await relDlg.locator('[data-rel-field="target"]').selectOption('陈墨', { force: true });
        await relDlg.locator('[data-rel-field="addressAs"]').fill('老陈');
        await relDlg.locator('[data-action="saveNpcRelation"]').click();
        await relDlg.waitFor({ state: 'hidden' });
        assert.match(await roleRelBox.innerText(), /称「老陈」/);

        // Close manage details to keep viewport clean
        await root.locator('[data-action="toggleNpcManage"]').click();

        // 1C. Open doubts strip & epistemic evolution collapsible chain
        const doubtsBox = root.locator('[data-wb="roleOpenDoubts"]');
        await doubtsBox.waitFor({ state: 'visible' });
        await doubtsBox.locator('summary').click();
        assert.match(await doubtsBox.innerText(), /密室暗门/);

        const evoChain = root.locator('[data-fact-card="f_evo2"] details.egm-evo-chain');
        await evoChain.waitFor({ state: 'visible' });
        await evoChain.locator('summary').click();
        assert.match(await evoChain.innerText(), /北境商会/);

        // 1D. Compacted filter pill + single restore + one-click restore all
        const compFilterBtn = root.locator('[data-wb="compactedFilterBtn"]');
        await compFilterBtn.waitFor({ state: 'visible' });
        assert.match(await compFilterBtn.innerText(), /\(2\)/);
        await compFilterBtn.click();
        const compBar = root.locator('[data-wb="compactedBar"]');
        await compBar.waitFor({ state: 'visible' });
        await root.locator('[data-action="restoreCompactedFact"][data-fact-id="f_comp1"]').click();
        await page.waitForFunction(() => !window.story.g.facts.get('f_comp1')?.compacted);
        assert.match(await compFilterBtn.innerText(), /\(1\)/);
        await compBar.locator('[data-action="restoreAllCompacted"]').click();
        await page.waitForFunction(() => !window.story.g.facts.get('f_comp2')?.compacted);
        await compBar.waitFor({ state: 'hidden' });

        // Switch back to all facts filter
        await root.locator('[data-action="setFilter"][data-filter="all"]').click();

        // 1E. Inline fact editor memoryTier change (core <-> long_term)
        const normCard = root.locator('[data-fact-card="f_norm"]');
        await normCard.waitFor({ state: 'visible' });
        await normCard.locator('[data-action="editFact"][data-fact-id="f_norm"]').click();
        await normCard.locator('[data-edit-field="memoryTier"]').selectOption('core', { force: true });
        await normCard.locator('[data-action="saveEditFact"][data-fact-id="f_norm"]').click();
        await page.waitForFunction(() => window.story.g.facts.get('f_norm')?.isCore === true);
        assert.equal(await page.evaluate(() => window.story.g.facts.get('f_norm')?.memoryTier), 'core');

        await normCard.locator('[data-action="editFact"][data-fact-id="f_norm"]').click();
        await normCard.locator('[data-edit-field="memoryTier"]').selectOption('long_term', { force: true });
        await normCard.locator('[data-action="saveEditFact"][data-fact-id="f_norm"]').click();
        await page.waitForFunction(() => window.story.g.facts.get('f_norm')?.memoryTier === 'long_term');
        assert.equal(await page.evaluate(() => window.story.g.facts.get('f_norm')?.isCore), false);

        // 1F. Commitment editor prerequisites + dependsOnIds + cycle prevention (inside npcManage drawer)
        await root.locator('[data-action="toggleNpcManage"]').click();
        const cmtList = root.locator('[data-wb="npcCommitmentsList"]');
        await cmtList.waitFor({ state: 'visible' });
        const { cBaseId, cMainId } = await page.evaluate(() => window.__e2eIds);
        await cmtList.locator(`[data-action="editCommitment"][data-cmt-id="${cMainId}"]`).click();
        const cmtDlg = root.locator('[data-state="commitmentEditor"]');
        await cmtDlg.waitFor({ state: 'visible' });
        await cmtDlg.locator('[data-cmt-field="prerequisites"]').fill('找到父亲留下的信件\n获得北境通行证');
        await cmtDlg.locator(`[data-cmt-dep="${cBaseId}"]`).check();
        await cmtDlg.locator('[data-action="saveCommitment"]').click();
        await cmtDlg.waitFor({ state: 'hidden' });
        const causalityText = await cmtList.locator('.egm-cmt-causality').first().innerText();
        assert.match(causalityText, /等待前置约定（0\/1）/);
        assert.match(causalityText, /找到父亲留下的信件/);
        assert.match(causalityText, /获得北境通行证/);

        // Cycle prevention: editing cBase must NOT show cMain as a selectable dependency
        await cmtList.locator(`[data-action="editCommitment"][data-cmt-id="${cBaseId}"]`).click();
        await cmtDlg.waitFor({ state: 'visible' });
        assert.equal(await cmtDlg.locator(`[data-cmt-dep="${cMainId}"]`).count(), 0, 'cycle dependency must be excluded');
        await cmtDlg.locator('[data-action="cancelCommitment"]').click();
        await cmtDlg.waitFor({ state: 'hidden' });
        await root.locator('[data-action="toggleNpcManage"]').click();

        await checkNoOverflow(page, `memories@${width}px`);

        // =====================================================================
        // PHASE 3 (Matrix -> Relations graph view): Pair detail 互称演变
        // =====================================================================
        await root.locator('[data-tab="matrix"]').click();
        const matrixTab = root.locator('[data-tabpanel="matrix"]');
        await matrixTab.waitFor({ state: 'visible' });
        await matrixTab.locator('[data-action="showRelations"]').click();
        // Click 沈星 <-> 陆离 edge or card in relation chart
        await page.evaluate(() => {
            const pairEl = document.querySelector('[data-tabpanel="matrix"] [data-pair-from="沈星"][data-pair-to="陆离"], [data-tabpanel="matrix"] [data-pair-from="陆离"][data-pair-to="沈星"], [data-tabpanel="matrix"] .egm-rc-edge');
            if (pairEl) pairEl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        const relTabText = await matrixTab.innerText();
        assert.ok(/阿离|陆先生|老陈/.test(relTabText), 'relation chart should surface addressAs label');
        await checkNoOverflow(page, `relations@${width}px`);

        // =====================================================================
        // PHASE 1 + 2 + 4 (Logs tab): Reverse Recall Explainer, Reunion Anchor, Guard Actions
        // =====================================================================
        await root.locator('[data-tab="logs"]').click();
        await root.locator('[data-tabpanel="logs"]').waitFor({ state: 'visible' });

        // 2A. Recall log shows 重逢锚定 pill
        const logsText = await root.locator('[data-tabpanel="logs"]').innerText();
        assert.match(logsText, /重逢锚定/);

        // 4A. Guard cards: dismiss first, arm regeneration on second
        const { recallLogId, guardLog1, guardLog2 } = await page.evaluate(() => window.__e2eLogs);
        const card1 = root.locator(`[data-log-card="${guardLog1}"]`);
        await card1.waitFor({ state: 'visible' });
        assert.match(await card1.innerText(), /下轮自动校准/);
        await card1.locator('[data-action="dismissGuardFinding"]').click();
        await page.waitForFunction((id) => {
            const c = document.querySelector(`[data-log-card="${id}"] .egm-guard-card`);
            return c?.dataset.guardStatus === 'dismissed';
        }, guardLog1);
        assert.match(await card1.innerText(), /已忽略/);
        assert.equal(await card1.locator('[data-action="dismissGuardFinding"]').isDisabled(), true);

        const card2 = root.locator(`[data-log-card="${guardLog2}"]`);
        await card2.locator('[data-action="armGuardRegenerate"]').click();
        await page.waitForFunction((id) => {
            const c = document.querySelector(`[data-log-card="${id}"] .egm-guard-card`);
            return c?.dataset.guardStatus === 'armed';
        }, guardLog2);
        assert.match(await card2.innerText(), /纠偏已就绪/);

        // 1G. Prefill Explain from recall log + explain secret miss + explain compacted & restore
        await root.locator(`[data-log-card="${recallLogId}"] [data-action="prefillExplainLog"]`).click();
        const pgDetails = root.locator('[data-fold="recallPlayground"]');
        assert.equal(await pgDetails.evaluate(el => el.open), true);

        await pgDetails.locator('[data-pg="explainTarget"]').fill('皇室密诏');
        await pgDetails.locator('[data-action="explainRecallMiss"]').click();
        const expOut = pgDetails.locator('[data-pg="explainResult"]');
        await expOut.waitFor({ state: 'visible' });
        assert.match(await expOut.innerText(), /角色不知情（防串戏拦截）/);

        // Re-compact f_comp1, diagnose it, and click 一键恢复召回 right inside explainer!
        await page.evaluate(() => {
            const f = window.story.g.facts.get('f_comp1');
            f.compacted = { atFloor: 28, reason: '测试休眠', tier: 'transient' };
        });
        await pgDetails.locator('[data-pg="explainTarget"]').fill('热茶');
        await pgDetails.locator('[data-action="explainRecallMiss"]').click();
        assert.match(await expOut.innerText(), /已精简休眠/);
        await expOut.locator('[data-action="restoreExplainedFact"][data-fact-id="f_comp1"]').click();
        await page.waitForFunction(() => !window.story.g.facts.get('f_comp1')?.compacted);
        assert.doesNotMatch(await expOut.innerText(), /已精简休眠/);

        // 2B. Playground run shows reunion anchor for 沈星 (last event at floor 16, current floor 29 -> gap 13 >= 12) and zero secret leak
        await pgDetails.locator('[data-pg="query"]').fill('北闸沉船怎么了？');
        await pgDetails.locator('[data-action="runPlayground"]').click();
        const pgRes = pgDetails.locator('[data-pg="result"]');
        await pgRes.waitFor({ state: 'visible' });
        const pgResText = await pgRes.innerText();
        assert.match(pgResText, /重逢锚定/);
        assert.doesNotMatch(pgResText, /皇室密诏/);

        await checkNoOverflow(page, `logs@${width}px`);

        // =====================================================================
        // PHASE 5 (Settings & Overview tabs): Help-dot popover, 4 API cards, Deduplication
        // =====================================================================
        await root.locator('[data-tab="settings"]').click();
        const settingsTab = root.locator('[data-tabpanel="settings"]');
        await settingsTab.waitFor({ state: 'visible' });

        // 5A. Overview vs Settings deduplication assertions
        assert.equal(await settingsTab.locator('[data-state="transamPills"]').count(), 0, 'Settings must not duplicate transamPills');
        assert.equal(await settingsTab.locator('[data-state="auditVisual"]').count(), 0, 'Settings must not duplicate auditVisual');
        assert.equal(await settingsTab.locator('[data-action="inspectTransam"]').count(), 0, 'Settings must not duplicate inspectTransam');
        assert.equal(await settingsTab.locator('[data-action="syncTransam"]').count(), 0, 'Settings must not duplicate syncTransam');
        assert.equal(await settingsTab.locator('[data-action="auditMemory"]').count(), 0, 'Settings must not duplicate auditMemory');
        assert.ok(await settingsTab.locator('[data-action="gotoOverview"]').count() >= 2, 'Settings should provide gotoOverview jump links');

        // 5B. Toggle persistence for consistencyGuard and recallV2.reunionAnchor
        await settingsTab.locator('[data-fold="precision"] > summary').click();
        const guardToggle = settingsTab.locator('[data-config-field="consistencyGuard"]');
        const reunionToggle = settingsTab.locator('[data-config-field="recallV2.reunionAnchor"]');
        assert.equal(await guardToggle.isChecked(), true);
        assert.equal(await reunionToggle.isChecked(), true);
        await guardToggle.uncheck();
        await reunionToggle.uncheck();
        const savedFlags = await page.evaluate(() => {
            const s = window.host.extension_settings['st-epistemic-graph-rag'];
            return { cg: s.consistencyGuard, ra: s.recallV2?.reunionAnchor };
        });
        assert.equal(savedFlags.cg, false, 'consistencyGuard toggle must persist');
        assert.equal(savedFlags.ra, false, 'reunionAnchor toggle must persist');
        await guardToggle.check();
        await reunionToggle.check();

        // 5C. Clickable circular ! help-dot popover lifecycle + viewport bounds
        const helpDots = settingsTab.locator('.egm-help-dot:visible');
        assert.ok(await helpDots.count() >= 4, 'Settings should render clickable ! help dots');
        const popover = root.locator('[data-state="helpPopover"]');
        assert.equal(await popover.isHidden(), true);

        await helpDots.nth(0).click();
        await popover.waitFor({ state: 'visible' });
        const popBody1 = await popover.locator('[data-state="helpPopoverBody"]').innerText();
        assert.ok(popBody1.trim().length > 4, 'Help popover body should be non-empty');

        // Bounding box must stay within viewport without clipping
        const popBox = await popover.boundingBox();
        assert.ok(popBox && popBox.x >= 0 && popBox.x + popBox.width <= width + 1,
            `Help popover must stay inside viewport width ${width}: ${JSON.stringify(popBox)}`);

        // Switch to another help dot
        await helpDots.nth(1).click();
        await popover.waitFor({ state: 'visible' });
        const popBody2 = await popover.locator('[data-state="helpPopoverBody"]').innerText();
        assert.notEqual(popBody2, popBody1, 'Clicking another ! dot should switch popover content');

        // Rich visual diagram popover for transamArchivePolicy (all 4 policies + SVGs + bounds on desktop & 375px mobile)
        const policyRichDot = settingsTab.locator('[data-help-rich="transamArchivePolicy"]');
        await policyRichDot.scrollIntoViewIfNeeded();
        await policyRichDot.click();
        await popover.waitFor({ state: 'visible' });
        assert.equal(await popover.evaluate(el => el.classList.contains('is-rich')), true,
            'Archive policy help popover should have is-rich class');
        assert.equal(await popover.locator('.egm-policy-card').count(), 4,
            'Archive policy guide should display all 4 policy cards');
        const svgs = popover.locator('svg.egm-policy-svg');
        assert.equal(await svgs.count(), 4, 'Archive policy guide should render 4 SVG flow diagrams');
        const firstSvgBox = await svgs.nth(0).boundingBox();
        assert.ok(firstSvgBox && firstSvgBox.width >= 150 && firstSvgBox.height >= 35,
            `First policy SVG diagram should render visibly: ${JSON.stringify(firstSvgBox)}`);
        const richPopBox = await popover.boundingBox();
        assert.ok(richPopBox && richPopBox.x >= 0 && richPopBox.x + richPopBox.width <= width + 1,
            `Rich help popover must stay inside viewport width ${width}: ${JSON.stringify(richPopBox)}`);
        await checkNoOverflow(page, `settings-rich-policy-guide@${width}px`);

        // Close on Escape
        await page.keyboard.press('Escape');
        await popover.waitFor({ state: 'hidden' });
        assert.equal(await popover.evaluate(el => el.classList.contains('is-rich')), false,
            'Closing rich popover should remove is-rich class');

        // Open again and close on outside click
        await helpDots.nth(0).click();
        await popover.waitFor({ state: 'visible' });
        assert.equal(await popover.evaluate(el => el.classList.contains('is-rich')), false,
            'Plain help dot after rich popover must stay plain');
        await root.locator('.egm-title').click();
        await popover.waitFor({ state: 'hidden' });

        // Open again and verify tab switch closes popover
        await helpDots.nth(0).click();
        await popover.waitFor({ state: 'visible' });
        await settingsTab.locator('[data-action="gotoOverview"][data-focus="transam"]').click();
        await popover.waitFor({ state: 'hidden' });

        // 5D. Overview canonical diagnostics & audit
        const overviewTab = root.locator('[data-tabpanel="overview"]');
        await overviewTab.waitFor({ state: 'visible' });
        await overviewTab.locator('[data-state="overviewTaPills"]').waitFor({ state: 'visible' });
        await overviewTab.locator('[data-action="auditMemory"]').click();
        await overviewTab.locator('[data-state="overviewAuditCard"]').waitFor({ state: 'visible' });
        await overviewTab.locator('[data-state="auditVisual"]').waitFor({ state: 'visible' });
        await checkNoOverflow(page, `overview@${width}px`);

        // 5E. 4 API cards accordion, visible thinking controls, advanced/profiles folds & unified action bar
        await root.locator('[data-tab="settings"]').click();
        await settingsTab.waitFor({ state: 'visible' });

        const sumCard = settingsTab.locator('[data-api="summary"]');
        const anaCard = settingsTab.locator('[data-api="analysis"]');
        const vecCard = settingsTab.locator('[data-api="vector"]');

        // Open summary card; switch to openai-compatible mode so thinking + advanced + profiles controls show
        await sumCard.locator('[data-action="toggleApiCard"]').click();
        assert.equal(await sumCard.getAttribute('data-expanded'), 'true');
        await pickChoice(sumCard, 'mode', 'openai-compatible');
        await sumCard.locator('[data-field="baseUrl"]').fill('https://api.example.com/v1');
        await sumCard.locator('[data-field="model"]').fill('gpt-4.1-mini');
        await sumCard.locator('[data-field="apiKey"]').fill('sk-test-e2e-key');

        // Thinking controls MUST be visible directly without expanding advanced fold
        const advFold = sumCard.locator('[data-api-fold="advanced"]');
        const profFold = sumCard.locator('[data-api-fold="profiles"]');
        assert.equal(await advFold.evaluate(el => el.open), false, 'advanced fold should start collapsed');
        assert.equal(await profFold.evaluate(el => el.open), false, 'profiles fold should start collapsed');
        await sumCard.locator('[data-field="disableThinking"]').waitFor({ state: 'visible' });
        await sumCard.locator('[data-state="levelSelector"]').waitFor({ state: 'visible' });

        // Unified bottom bar: exactly 1 test button and 1 save button
        assert.equal(await sumCard.locator('[data-action="test"]').count(), 1);
        assert.equal(await sumCard.locator('[data-action="save"]').count(), 1);

        // Expand advanced fold, edit maxOutputTokens -> dynamic summary updates
        await advFold.locator('> summary').click();
        await advFold.locator('[data-field="maxOutputTokens"]').fill('3072');
        await advFold.locator('[data-field="maxOutputTokens"]').dispatchEvent('change');
        assert.match(await advFold.locator('[data-state="apiAdvSummary"]').innerText(), /3072/);

        // Save summary card first, then save a profile -> count updates to 已存 1 个
        await sumCard.locator('[data-action="save"]').click();
        await sumCard.locator('[data-state="apiPill"].is-ok').waitFor({ state: 'visible' });
        await profFold.locator('> summary').click();
        await profFold.locator('[data-field="providerName"]').fill('测试配置档');
        await profFold.locator('[data-action="provider-save"]').click();
        await page.waitForFunction(() => /已存 1 个/.test(document.querySelector('[data-api="summary"] [data-state="apiProfileCount"]')?.textContent || ''));

        // Open analysis while summary is clean -> summary auto-collapses (accordion)
        await anaCard.locator('[data-action="toggleApiCard"]').click();
        assert.equal(await anaCard.getAttribute('data-expanded'), 'true');
        assert.equal(await sumCard.getAttribute('data-expanded'), 'false', 'clean summary card must auto-collapse when opening analysis');

        // Make analysis dirty, then open vector -> dirty analysis must STAY open
        await pickChoice(anaCard, 'mode', 'openai-compatible');
        await anaCard.locator('[data-field="baseUrl"]').fill('https://dirty.example.com/v1');
        await vecCard.locator('[data-action="toggleApiCard"]').click();
        assert.equal(await vecCard.getAttribute('data-expanded'), 'true');
        assert.equal(await anaCard.getAttribute('data-expanded'), 'true', 'dirty analysis card must stay open to protect unsaved edits');

        await checkNoOverflow(page, `settings@${width}px`);

        // 5F. Settings declutter (no 正文与回填 / no upgradeTransamHistory), Trans-Am card layout integrity,
        // and moved skipRefusedSources toggle inside Backfill tab
        assert.equal(await settingsTab.locator('[data-action="openExtractRules"]').count(), 0, 'openExtractRules must be removed from Settings');
        assert.equal(await settingsTab.locator('[data-action="upgradeTransamHistory"]').count(), 0, 'upgradeTransamHistory must be removed from Settings');
        assert.equal(await settingsTab.locator('[data-config-field="skipRefusedSources"]').count(), 0, 'skipRefusedSources must be moved out of Settings');
        const taLayout = await page.evaluate(() => {
            const card = document.querySelector('#eg-memory-panel [data-tabpanel="settings"] .egm-ta-card');
            const link = card.querySelector('.egm-pref-link');
            const grid = card.querySelector('.egm-settings-grid');
            const legacy = card.querySelector('[data-state="legacyLedgerOption"]');
            const gridCs = getComputedStyle(grid);
            const cardRect = card.getBoundingClientRect();
            const linkRect = link.getBoundingClientRect();
            const gridRect = grid.getBoundingClientRect();
            const legacyRect = legacy.getBoundingClientRect();
            return {
                gridPaddingTop: parseFloat(gridCs.paddingTop),
                gridPaddingBottom: parseFloat(gridCs.paddingBottom),
                gridHasDivider: parseFloat(gridCs.borderTopWidth) > 0,
                noOverlapLinkGrid: gridRect.top >= linkRect.bottom - 0.5,
                noOverlapGridLegacy: legacyRect.top >= gridRect.bottom - 0.5,
                bottomBreathingRoom: cardRect.bottom - legacyRect.bottom
            };
        });
        assert.ok(taLayout.gridPaddingTop >= 8 && taLayout.gridPaddingBottom >= 8, `ta-card grid padding too tight: ${JSON.stringify(taLayout)}`);
        assert.equal(taLayout.gridHasDivider, true, 'ta-card grid must have top divider');
        assert.equal(taLayout.noOverlapLinkGrid, true, 'ta-card link and grid must not overlap');
        assert.equal(taLayout.noOverlapGridLegacy, true, 'ta-card grid and legacy option must not overlap');
        assert.ok(taLayout.bottomBreathingRoom >= 3, `ta-card bottom padding missing: ${JSON.stringify(taLayout)}`);

        // Verify moved skipRefusedSources inside Backfill tab -> backfillBatch fold
        await root.locator('[data-tab="backfill"]').click();
        const backfillTab = root.locator('[data-tabpanel="backfill"]');
        await backfillTab.waitFor({ state: 'visible' });
        const batchFold = backfillTab.locator('[data-fold="backfillBatch"]');
        await batchFold.locator('> summary').click();
        const skipRefusedBox = batchFold.locator('[data-config-field="skipRefusedSources"]');
        await skipRefusedBox.waitFor({ state: 'visible' });
        assert.equal(await skipRefusedBox.isChecked(), false);
        // Clicking the ! help dot inside the label must open help popover without toggling checkbox
        await batchFold.locator('.egm-backfill-toggle-row .egm-help-dot').click();
        await popover.waitFor({ state: 'visible' });
        assert.equal(await skipRefusedBox.isChecked(), false, 'clicking ! help dot must not toggle skipRefusedSources');
        await page.keyboard.press('Escape');
        await popover.waitFor({ state: 'hidden' });
        // Checking the toggle must persist and update fold subtitle
        await skipRefusedBox.check();
        assert.equal(await page.evaluate(() => Boolean(window.host.extension_settings['st-epistemic-graph-rag']?.skipRefusedSources)), true);
        assert.match(await batchFold.locator('[data-state="backfillBatchLabel"]').innerText(), /拒答自动跳过/);
        await skipRefusedBox.uncheck();
        await checkNoOverflow(page, `backfill@${width}px`);

        // Final XSS & error checks
        const xssCount = await page.evaluate(() => window.__xssTriggered);
        assert.equal(xssCount, 0, `XSS triggered ${xssCount} times at ${width}px`);
        assert.deepEqual(errors, [], `Console/page errors at ${width}px: ${errors.join(' | ')}`);
        console.log(`PASS v3.3.0 E2E (Phases 1–5 + Settings declutter + zero overflow/XSS) at ${width}px`);
    } finally {
        await page.close();
    }
}

(async () => {
    const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
    const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
    try {
        for (const width of [1280, 375]) {
            await verifyViewport(browser, width);
        }
    } finally {
        await browser.close();
    }
})();
