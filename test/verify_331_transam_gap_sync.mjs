import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
    floorStamp,
    inspectTransamArchive,
    isAutoArchivedRow,
    isReadableChatRow,
    rawPartProse,
} from '../backfill.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import { bootHarness } from './host_fixture.mjs';

const META = 'ta_big_summary_v1';
const BOOK = 'ta-summary-book';

function archiveChat(ctx, chat, batches) {
    const entries = {};
    let idx = 0;
    for (const { batch, floors, content } of batches) {
        const source = floors.map(floor => {
            const row = chat[floor];
            row.is_system = true;
            row.extra = { ...(row.extra || {}), [META]: { batch, floor } };
            return [floor, floorStamp(row)];
        });
        entries[idx] = {
            uid: idx,
            comment: `事件｜${batch}`,
            content,
            disable: false,
            extra: { [META]: { batch, index: idx, source } }
        };
        idx++;
    }
    const book = { entries };
    ctx.chatMetadata[META] = { book: BOOK, ownerChatId: ctx.chatId };
    ctx.loadWorldInfo = async () => book;
    return book;
}

test('1. 三红归档楼存在 reviewPending 缺口时，一键补缺可读取归档原文与配对用户楼，经知情核对直接结算清零提醒', async () => {
    const line1 = '沈星轻声说：“我已经辞了职，下个月搬走。”';
    const line2 = '林舟轻声说：“我想去南岛学医。”';
    const prose = line1 + line2;
    const chat = [
        { is_user: true, name: '林舟', mes: '你接下来有什么打算？', extra: {} },
        { is_user: false, name: '旁白', mes: prose, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-review-pending', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'tavern' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });

    const userStamp = floorStamp(chat[0]);
    const replyStamp = floorStamp(chat[1]);
    await graph.ingestEvent({
        event: {
            id: 'evt_msg_1',
            messageId: 1,
            participants: ['林舟', '沈星'],
            floorStamp: replyStamp,
            swipe: 0,
            userStamp,
            userSwipe: 0,
            reviewPending: true,
            coverageComplete: false,
            coveredPairFloors: []
        },
        facts: [
            { id: 'f_resign', content: '沈星说自己已经辞职，下个月搬走。', entities: ['沈星'], quote: line1 },
            { id: 'f_study', content: line2, entities: ['林舟'], quote: line2 }
        ],
        epistemicGrants: [{ npcId: '林舟', factId: 'f_study', sourceType: 'ACTOR', quote: line2 }]
    }, { skipEmbedding: true });

    const book = archiveChat(ctx, chat, [{ batch: 'b1', floors: [0, 1], content: '沈星辞职，林舟想去南岛学医。' }]);
    const sent = [];
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(_, { systemPrompt, prompt }) {
            sent.push({ systemPrompt, prompt });
            if (systemPrompt.includes('HARO_GRANT_REVIEW')) {
                const record = JSON.parse(prompt.split('\n')[1]);
                return JSON.stringify({
                    items: [{
                        source: 0,
                        grants: [{ npcId: '沈星', factId: record.factId, sourceType: 'ACTOR', quote: line1 }]
                    }]
                });
            }
            throw Error('已有可定位的单一 reviewPending 授权缺口时，不应重跑整楼回填或退回总结书');
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b1', floors: [0, 1], count: 2 } });
    assert.deepEqual([...actions.getState().inspector.transam.pendingSync.gapFloors], [1]);

    const res = await actions.syncTransam();
    assert.equal(sent.length, 1, '应仅发起一次 HARO_GRANT_REVIEW 知情核对');
    assert.ok(sent[0].systemPrompt.includes('HARO_GRANT_REVIEW'));
    assert.equal(res.syncOutcome, 'synced', 'reviewPending 缺口经三红一键补缺后应完成交接');
    assert.deepEqual([...res.gapFloors], [], '缺口楼层应清零');
    assert.equal(actions.getState().inspector.transam.pendingSync, null, '补齐后 pendingSync 横幅必须自动清除');
    assert.ok(graph.knowledgeAt('沈星', 'f_resign', 1), '沈星的遗漏知情应补齐');
    assert.equal(graph.events.get('evt_msg_1')?.reviewPending, undefined, '归档楼 reviewPending 必须被清除');
    assert.equal(inspectTransamArchive(ctx, BOOK, book, graph).gapFloors.length, 0);

    sent.length = 0;
    const again = await actions.syncTransam();
    assert.equal(again.syncOutcome, 'already_covered');
    assert.equal(sent.length, 0, '已补齐后再次同步不得重复发请求');
});

test('1b. 三红归档未建图楼在首次回填漏掉一条授权时，同次一键补缺自动走知情核对收口，不误退回总结书', async () => {
    const line1 = '沈星轻声说：“我已经辞了职，下个月搬走。”';
    const line2 = '林舟轻声说：“我想去南岛学医。”';
    const chat = [
        { is_user: true, name: '林舟', mes: '聊聊以后吧。', extra: {} },
        { is_user: false, name: '旁白', mes: line1 + line2, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-unbuilt-then-grant', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'tavern' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });

    archiveChat(ctx, chat, [{ batch: 'b1b', floors: [0, 1], content: '总结书条目：沈星辞职。' }]);
    const stages = [];
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(_, { systemPrompt, prompt }) {
            if (systemPrompt.includes('HARO_GRANT_REVIEW')) {
                stages.push('grant_review');
                const record = JSON.parse(prompt.split('\n')[1]);
                return JSON.stringify({
                    items: [{
                        source: 0,
                        grants: [{ npcId: '沈星', factId: record.factId, sourceType: 'ACTOR', quote: line1 }]
                    }]
                });
            }
            assert.doesNotMatch(prompt, /总结书条目/, '单条漏授应走知情核对，不得退回整段总结书');
            stages.push('raw_extract');
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['林舟', '沈星'],
                    trackedNpcs: ['林舟', '沈星'],
                    facts: [
                        { id: 'a', content: '沈星说自己已经辞职，下个月搬走。', entities: ['沈星'], quote: line1 },
                        { id: 'b', content: line2, entities: ['林舟'], quote: line2 }
                    ],
                    grants: [{ npcId: '林舟', factId: 'b', sourceType: 'ACTOR', quote: line2 }]
                }]
            });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b1b', floors: [0, 1], count: 2 } });
    const res = await actions.syncTransam();
    assert.deepEqual(stages, ['raw_extract', 'grant_review']);
    assert.equal(res.syncOutcome, 'synced');
    assert.deepEqual([...res.gapFloors], []);
    assert.equal(actions.getState().inspector.transam.pendingSync, null);
});

test('2. 三红归档楼存在 incompleteExtraction 实时事件时，原文回填可匹配归档用户楼并结算旧缺口', async () => {
    const prose = '沈星在灯塔二楼藏好了密信。';
    const chat = [
        { is_user: true, name: '林舟', mes: '信藏在哪？', extra: {} },
        { is_user: false, name: '旁白', mes: prose, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-incomplete', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners } = h;
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'tavern' }
    });

    await graph.ingestEvent({
        event: {
            id: 'evt_msg_1',
            messageId: 1,
            participants: ['沈星'],
            floorStamp: floorStamp(chat[1]),
            swipe: 0,
            userStamp: floorStamp(chat[0]),
            userSwipe: 0,
            incompleteExtraction: true,
            coverageComplete: false,
            coveredPairFloors: []
        },
        facts: [],
        epistemicGrants: []
    }, { skipEmbedding: true });

    archiveChat(ctx, chat, [{ batch: 'b2', floors: [0, 1], content: prose }]);
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary() {
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['沈星'],
                    facts: [{ id: 'f1', content: prose, quote: prose }],
                    grants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: prose }]
                }]
            });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b2', floors: [0, 1], count: 2 } });
    assert.deepEqual([...actions.getState().inspector.transam.pendingSync.gapFloors], [1]);

    const res = await actions.syncTransam();
    assert.equal(res.syncOutcome, 'synced');
    assert.deepEqual([...res.gapFloors], []);
    assert.equal(graph.events.get('evt_msg_1')?.incompleteExtraction, undefined, '旧 incompleteExtraction 标记必须被清除');
    assert.equal(actions.getState().inspector.transam.pendingSync, null);
});

test('3. 三红归档楼中的纯公共事件（worldOnly）与主角第二人称行动在补缺后正常结算，不再卡在提取不完整', async () => {
    const worldLine = '北港码头即日起全面停航。';
    const playerLine = '你推开阁楼铁门，亲手取出了旧航海日志。';
    const chat = [
        { is_user: true, name: '林舟', mes: '我去阁楼看看。', extra: {} },
        { is_user: false, name: '旁白', mes: worldLine, extra: {} },
        { is_user: false, name: '旁白', mes: playerLine, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-world-protag', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'tavern' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });

    archiveChat(ctx, chat, [{ batch: 'b3', floors: [0, 1, 2], content: '北港封港，林舟取回航海日志。' }]);
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(_, { prompt }) {
            const chunks = prompt.split(/(?:^|\n)SOURCE \d+\n/).slice(1);
            const items = chunks.map((text, source) => {
                if (text.includes('北港码头即日起全面停航')) {
                    return {
                        source,
                        participants: [],
                        facts: [{ id: 'w1', content: worldLine, quote: worldLine }],
                        grants: []
                    };
                }
                return {
                    source,
                    participants: ['林舟'],
                    facts: [{ id: 'p1', content: '林舟取出了旧航海日志。', quote: playerLine }],
                    grants: [{ npcId: '林舟', factId: 'p1', sourceType: 'ACTOR', quote: playerLine }]
                };
            });
            return JSON.stringify({ items });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b3', floors: [0, 1, 2], count: 3 } });
    assert.deepEqual([...actions.getState().inspector.transam.pendingSync.gapFloors], [1, 2]);

    const res = await actions.syncTransam();
    assert.deepEqual([...res.gapFloors], [], '纯公共状态楼与主角行动楼补缺后都不应残留缺口');
    assert.deepEqual([...(res.worldOnlyFloors || [])], [1]);
    assert.deepEqual([...res.completedFloors], [2]);
    assert.equal(actions.getState().inspector.transam.pendingSync, null);
});

test('4. 在回填页使用智能补缺（start gap）补齐后，自动刷新旧 transamReport 并清零 pendingSync 与红点', async () => {
    const prose = '沈星在旧书店买下了那张手绘地图。';
    const chat = [
        { is_user: true, name: '林舟', mes: '去书店看看。', extra: {} },
        { is_user: false, name: '旁白', mes: prose, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-smart-clear', bookName: BOOK, withBridge: true, chat });
    const { ctx, wandActions: actions, idxSandbox: host, listeners, panel } = h;
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'tavern' }
    });
    archiveChat(ctx, chat, [{ batch: 'b4', floors: [0, 1], content: prose }]);
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary() {
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['沈星'],
                    facts: [{ id: 'f1', content: prose, quote: prose }],
                    grants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: prose }]
                }]
            });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b4', floors: [0, 1], count: 2 } });
    await actions.inspectTransam();
    assert.deepEqual([...actions.getState().inspector.transam.report.gapFloors], [1]);
    assert.equal(actions.getState().inspector.transam.pendingSync?.batch, 'b4');
    assert.ok(panel.querySelector('[data-state="bridgeBanner"] [data-action="syncTransam"]'), '补缺前横幅应显示一键补缺按钮');
    assert.equal(panel.querySelector('[data-tab-dot="overview"]').hidden, false);

    // 用户直接去回填页跑智能补缺（而非点横幅的一键补缺）
    await actions.start('gap');
    const st = actions.getState();
    assert.equal(st.inspector.transam.pendingSync, null, '智能补缺完成后必须自动清除 pendingSync 横幅');
    assert.deepEqual([...st.inspector.transam.report.gapFloors], [], '旧 transamReport 中的缺口楼层必须同步刷新');
    assert.equal(st.inspector.transam.report.pending, 0);
    assert.equal(panel.querySelector('[data-state="bridgeBanner"] [data-action="syncTransam"]'), null, '补齐后三红待补横幅必须消失');
    assert.equal(panel.querySelector('[data-tab-dot="overview"]').hidden, true, '总览红点必须熄灭');
});

test('5. 旧批次含正文筛选跳过楼时，新批次补齐后自身提醒可正常消除且面板明确区分规则跳过与可补缺口', async () => {
    const prose3 = '<ta_zh>沈星在灯塔下拾到了铜钥匙。</ta_zh>';
    const chat = [
        { is_user: true, name: '林舟', mes: '第一轮', extra: {} },
        { is_user: false, name: '旁白', mes: '仅状态栏，没有 ta_zh 正文标签', extra: {} },
        { is_user: true, name: '林舟', mes: '第二轮', extra: {} },
        { is_user: false, name: '旁白', mes: prose3, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-filtered-multibatch', bookName: BOOK, withBridge: true, chat });
    const { ctx, wandActions: actions, idxSandbox: host, listeners, panel } = h;
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        includeTags: 'ta_zh',
        summaryApi: { mode: 'tavern' }
    });
    archiveChat(ctx, chat, [
        { batch: 'b_old', floors: [0, 1], content: '旧批次无正文楼' },
        { batch: 'b_new', floors: [2, 3], content: '沈星拾到铜钥匙。' }
    ]);
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary() {
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['沈星'],
                    facts: [{ id: 'f3', content: '沈星在灯塔下拾到了铜钥匙。', quote: '沈星在灯塔下拾到了铜钥匙。' }],
                    grants: [{ npcId: '沈星', factId: 'f3', sourceType: 'ACTOR', quote: '沈星在灯塔下拾到了铜钥匙。' }]
                }]
            });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b_new', floors: [2, 3], count: 2 } });
    assert.deepEqual([...actions.getState().inspector.transam.pendingSync.gapFloors], [3]);

    const rep = await actions.syncTransam();
    assert.equal(actions.getState().inspector.transam.pendingSync, null, 'b_new 自身楼层已全覆盖，不得被旧批次筛选跳过楼永久锁死');
    assert.deepEqual([...rep.gapFloors], [1], 'inspectTransamArchive 仍保留筛选未命中楼以便诊断');
    assert.deepEqual([...rep.filteredFloors], [1], 'filteredFloors 应明确标出规则跳过楼层');
    const syncBtn = panel.querySelector('[data-tabpanel="overview"] [data-action="syncTransam"]');
    assert.match(syncBtn.textContent, /规则跳过 1 楼/, '无任何可补缺口时按钮应明确提示规则跳过而非反复催促补齐缺口');
    const todos = panel.querySelector('[data-state="overviewTodos"]').textContent;
    assert.match(todos, /未命中正文筛选规则/);
});

test('6. 出站归档过滤与后台静默建图落盘时同步消除过期 pendingSync（仍尊重三红 busy 守卫）', async () => {
    const prose = '沈星在档案室找到了失踪船长的日记。';
    const chat = [
        { is_user: true, name: '林舟', mes: '查到了吗？', extra: {} },
        { is_user: false, name: '旁白', mes: prose, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-outbound-silent', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners, handlers, taBridgeObj } = h;
    ctx.saveMetadata = async () => {};
    Object.assign(host, lore);
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'background',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'profile', profileId: 'sub' }
    });

    // 先在未归档时入队后台静默建图；等请求进入在途状态后，模拟三红完成归档并隐藏 [0, 1]（含用户楼与助手楼）
    let resolveSilent;
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    host.generateSummary = () => new Promise(resolve => {
        resolveSilent = resolve;
        markStarted();
    });
    await handlers.get('message_received')(1);
    await started;

    archiveChat(ctx, chat, [{ batch: 'b6', floors: [0, 1], content: prose }]);
    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b6', floors: [0, 1], count: 2 } });
    assert.deepEqual([...actions.getState().inspector.transam.pendingSync.gapFloors], [1]);

    // 后台静默建图在三红归档后返回 -> pairedPlayer(allowArchived:true) 必须放行提交并自动清除 pendingSync
    resolveSilent(JSON.stringify({
        present: ['沈星'],
        userPresent: ['沈星'],
        facts: [{ id: 'f1', content: prose, quote: prose }],
        grants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: prose }]
    }));
    await vm.runInNewContext('jobState.silentExtractChain', host);
    assert.equal(graph.facts.size, 1, '在途后台静默建图跨越三红归档（含用户楼隐藏）后仍应成功落盘');
    assert.equal(actions.getState().inspector.transam.pendingSync, null, '后台静默建图补齐归档缺口后必须自动清除 pendingSync');

    // 再验证出站过滤（request_delivery.js）：busy=true 时不清除，busy=false 时自动清除
    const st1 = floorStamp(chat[1]);
    vm.runInNewContext(`archiveState.pendingTransamSync = { chatId: 'ta-gap-outbound-silent', batch: 'b6', count: 2, floors: [0, 1], gapFloors: [1], at: Date.now() };`, host);
    const makeOutbound = () => ({
        type: 'normal',
        messages: [
            { role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n' + prose },
            { role: 'assistant', content: prose, __taFloor: 1 }
        ]
    });
    taBridgeObj.busy = true;
    await handlers.get('chat_completion_settings_ready')(makeOutbound());
    assert.ok(actions.getState().inspector.transam.pendingSync, '三红 busy 时出站过滤绝不得清除 pendingSync');
    taBridgeObj.busy = false;
    await handlers.get('chat_completion_settings_ready')(makeOutbound());
    assert.equal(actions.getState().inspector.transam.pendingSync, null, '三红空闲且出站确认全覆盖时应自动清除遗留 pendingSync');
    assert.equal(floorStamp(chat[1]), st1);
});

test('7. 手动隐藏、无归档标记的系统消息与旁白消息仍严格隔离，不被误判为可读归档楼', () => {
    const manualSys = { is_user: false, is_system: true, mes: '手动隐藏内容', extra: {} };
    const manualMarked = { is_user: false, is_system: true, mes: '手动覆盖', extra: { [META]: { batch: 'b1', floor: 0 }, hidden_by_user: true } };
    const narrator = { is_user: false, is_system: true, mes: '旁白提示', extra: { type: 'narrator', [META]: { batch: 'b1', floor: 0 } } };
    const transamArchived = { is_user: false, is_system: true, mes: '沈星抵达码头。', extra: { [META]: { batch: 'b1', floor: 0 } } };
    const ghostHidden = { is_user: false, is_system: true, mes: '沈星离开码头。', extra: { epistemic_graph_hidden: true } };

    assert.equal(isAutoArchivedRow(manualSys), false);
    assert.equal(isReadableChatRow(manualSys), false);
    assert.equal(isAutoArchivedRow(manualMarked), false);
    assert.equal(isReadableChatRow(manualMarked), false);
    assert.equal(isReadableChatRow(narrator), false);

    assert.equal(isAutoArchivedRow(transamArchived), true);
    assert.equal(isReadableChatRow(transamArchived), true);
    assert.equal(isReadableChatRow(transamArchived, { allowArchived: false }), false);
    assert.equal(isAutoArchivedRow(ghostHidden), true);
    assert.equal(isReadableChatRow(ghostHidden), true);

    const src = { refs: [[0, floorStamp(manualSys)]], text: 'assistant：手动隐藏内容', swipe: 0 };
    assert.equal(rawPartProse(src, manualSys, '手动隐藏内容'), '');
    const srcTa = { refs: [[0, floorStamp(transamArchived)]], text: 'assistant：沈星抵达码头。', swipe: 0 };
    assert.equal(rawPartProse(srcTa, transamArchived, '沈星抵达码头。'), '沈星抵达码头。');
});
