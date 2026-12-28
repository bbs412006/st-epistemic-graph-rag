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
import { exportGraphJson, importGraphJson } from '../graph_io.js';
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

test('8. 原文回填仅因防越界策略拦下旁观者/过授时正常结算，零泄漏且不再死循环提醒缺口', async () => {
    const lineSecret = '沈星独自走进储藏室，悄悄把北闸铜钥匙藏进花盆底。';
    const lineTalk = '林舟对苏晴说：“听说程雪今晚会赶到码头。”';
    const lineBg = '与此同时，远在北境的周明已经整顿好商队准备南下。';
    const prose = lineSecret + '\n' + lineTalk + '\n' + lineBg;
    const chat = [
        { is_user: true, name: '林舟', mes: '继续。', extra: {} },
        { is_user: false, name: '旁白', mes: prose, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-policy-denial-settle', bookName: BOOK, withBridge: true, chat });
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
    graph.registerNpc('沈星');
    graph.registerNpc('苏晴');
    graph.registerNpc('程雪');
    graph.registerNpc('周明');

    const book = archiveChat(ctx, chat, [{ batch: 'b8', floors: [0, 1], content: '总结书条目：沈星藏钥匙，林舟与苏晴谈起程雪。' }]);
    let calls = 0;
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(_, { prompt }) {
            calls++;
            assert.doesNotMatch(prompt, /总结书条目/, '原文通过有效授权且仅拦下越界旁观者时，不得退回总结书');
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['林舟', '沈星', '苏晴', '程雪'],
                    trackedNpcs: ['林舟', '沈星', '苏晴', '程雪', '周明'],
                    facts: [
                        { id: 'f_sec', content: '沈星把北闸铜钥匙藏进花盆底。', entities: ['沈星'], isSecret: true, quote: lineSecret },
                        { id: 'f_talk', content: '林舟对苏晴说起程雪今晚会赶到码头。', entities: ['林舟', '苏晴', '程雪'], quote: lineTalk },
                        { id: 'f_bg', content: '周明已在北境整顿好商队准备南下。', entities: ['周明'], state: { entity: '周明', field: '动向', value: '整顿商队准备南下' }, quote: lineBg }
                    ],
                    grants: [
                        // 有效授权
                        { npcId: '沈星', factId: 'f_sec', sourceType: 'ACTOR', quote: lineSecret },
                        { npcId: '林舟', factId: 'f_talk', sourceType: 'ACTOR', quote: lineTalk },
                        { npcId: '苏晴', factId: 'f_talk', sourceType: 'WITNESS', quote: lineTalk },
                        // 模型过授给未目击/仅对白提及/未出现角色（哈罗必须拦下，但不得让整楼永久卡在提取不完整）
                        { npcId: '林舟', factId: 'f_sec', sourceType: 'WITNESS', quote: lineSecret },
                        { npcId: '苏晴', factId: 'f_sec', sourceType: 'WITNESS', quote: lineSecret },
                        { npcId: '程雪', factId: 'f_talk', sourceType: 'WITNESS', quote: lineTalk },
                        { npcId: '林舟', factId: 'f_bg', sourceType: 'ACTOR', quote: lineBg }
                    ]
                }]
            });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b8', floors: [0, 1], count: 2 } });
    const res = await actions.syncTransam();
    assert.equal(calls, 1, '原文一次补齐即应结算，不应触发总结书回退');
    assert.equal(res.syncOutcome, 'synced');
    assert.deepEqual([...res.gapFloors], [], '原文缺口应清零');
    assert.equal(res.partial, 0, '不应残留部分覆盖条目');
    assert.equal(actions.getState().inspector.transam.pendingSync, null, 'pendingSync 横幅必须自动清除');

    const secFact = [...graph.facts.values()].find(f => f.content.includes('铜钥匙'));
    const talkFact = [...graph.facts.values()].find(f => f.content.includes('赶到码头'));
    const bgFact = [...graph.facts.values()].find(f => f.content.includes('整顿好商队'));
    assert.ok(graph.knowledgeAt('沈星', secFact.id, 1), '亲历者沈星必须获得秘密记忆');
    assert.equal(graph.knowledgeAt('林舟', secFact.id, 1), null, '未目击秘密的主角绝不可越界获知');
    assert.equal(graph.knowledgeAt('苏晴', secFact.id, 1), null, '未目击秘密的旁观者绝不可越界获知');
    assert.ok(graph.knowledgeAt('林舟', talkFact.id, 1));
    assert.ok(graph.knowledgeAt('苏晴', talkFact.id, 1));
    assert.equal(graph.knowledgeAt('程雪', talkFact.id, 1), null, '仅在对白中提及的程雪绝不可获知');
    assert.equal(graph.knowledgeAt('林舟', bgFact.id, 1), null, '引文未包含获知者的背景事实不得授予主角');
    assert.equal(bgFact.evidenceIssue, true, '0 持有者的被拒背景事实必须保留 evidenceIssue 隔离');

    // 再次同步不再重复请求
    const rep = inspectTransamArchive(ctx, BOOK, book, graph);
    assert.deepEqual(rep.gapFloors, []);
    const again = await actions.syncTransam();
    assert.equal(again.syncOutcome, 'already_covered');
    assert.equal(calls, 1);
});

test('9. 旧档补缺 HARO_GRANT_REVIEW 显式返回空 grants:[] 时记录 reviewedNoGrantPairs 并结清 reviewPending，异常响应则保持待补', async () => {
    const line1 = '沈星轻声说：“我已经辞了职，下个月搬走。”';
    const line2 = '林舟轻声说：“我想去南岛学医。”';
    const prose = line1 + line2;
    const makeHarness = async (chatId, replyImpl) => {
        const chat = [
            { is_user: true, name: '林舟', mes: '聊聊吧。', extra: {} },
            { is_user: false, name: '旁白', mes: prose, extra: {} }
        ];
        const h = await bootHarness({ chatId, bookName: BOOK, withBridge: true, chat });
        const { ctx, graph, idxSandbox: host } = h;
        ctx.name1 = '林舟';
        ctx.saveMetadata = async () => {};
        Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
            realtimeBuildMode: 'inline',
            autoHideCoveredFloors: false,
            autoSeedProfileFromLore: false,
            summaryApi: { mode: 'tavern' }
        });
        graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
        await graph.ingestEvent({
            event: {
                id: 'evt_msg_1',
                messageId: 1,
                participants: ['林舟', '沈星'],
                floorStamp: floorStamp(chat[1]),
                swipe: 0,
                userStamp: floorStamp(chat[0]),
                userSwipe: 0,
                reviewPending: true,
                coverageComplete: false,
                coveredPairFloors: []
            },
            facts: [
                { id: 'f32', content: '沈星说自己已经辞职，下个月搬走。', entities: ['沈星'], quote: line1 },
                { id: 'f33', content: line2, entities: ['林舟'], quote: line2 }
            ],
            epistemicGrants: [{ npcId: '林舟', factId: 'f33', sourceType: 'ACTOR', quote: line2 }]
        }, { skipEmbedding: true });
        const book = archiveChat(ctx, chat, [{ batch: 'b9', floors: [0, 1], content: '沈星辞职。' }]);
        Object.assign(host, { LongTermEpistemicGraph, structuredClone, generateSummary: replyImpl });
        return { ...h, book };
    };

    // 9a. 显式返回空 grants:[] -> 不强授知识，持久化 reviewedNoGrantPairs，清零 reviewPending 与提醒
    let emptyCalls = 0;
    const hEmpty = await makeHarness('ta-gap-grant-review-empty', async (_, { systemPrompt }) => {
        emptyCalls++;
        assert.ok(systemPrompt.includes('HARO_GRANT_REVIEW'));
        return JSON.stringify({ items: [{ source: 0, grants: [] }] });
    });
    hEmpty.listeners.get('transam:big-summary-batch')({ detail: { chatId: hEmpty.ctx.chatId, batch: 'b9', floors: [0, 1], count: 2 } });
    const resEmpty = await hEmpty.wandActions.syncTransam();
    assert.equal(emptyCalls, 1);
    assert.equal(resEmpty.syncOutcome, 'synced');
    assert.deepEqual([...resEmpty.gapFloors], []);
    assert.equal(hEmpty.wandActions.getState().inspector.transam.pendingSync, null);
    assert.equal(hEmpty.graph.knowledgeAt('沈星', 'f32', 1), null, '空 grants 回复不得授予知识');
    assert.equal(hEmpty.graph.events.get('evt_msg_1')?.reviewPending, undefined, '显式空核对后 reviewPending 必须结清');
    assert.deepEqual(JSON.parse(JSON.stringify(hEmpty.graph.events.get('evt_msg_1')?.reviewedNoGrantPairs)), [{ factId: 'f32', npcId: '沈星' }]);

    // 导出再导入后 reviewedNoGrantPairs 保留，且再次同步 0 次请求
    const exported = exportGraphJson(hEmpty.graph);
    const restored = new LongTermEpistemicGraph();
    await importGraphJson(exported, restored);
    assert.deepEqual(JSON.parse(JSON.stringify(restored.events.get('evt_msg_1')?.reviewedNoGrantPairs)), [{ factId: 'f32', npcId: '沈星' }]);
    assert.deepEqual(inspectTransamArchive(hEmpty.ctx, BOOK, hEmpty.book, restored).gapFloors, []);
    const again = await hEmpty.wandActions.syncTransam();
    assert.equal(again.syncOutcome, 'already_covered');
    assert.equal(emptyCalls, 1);

    // 9b. 返回缺失 source（异常/截断）-> 不得误记 reviewedNoGrantPairs，必须继续保持 reviewPending
    const hMissing = await makeHarness('ta-gap-grant-review-missing', async () => JSON.stringify({ items: [] }));
    hMissing.listeners.get('transam:big-summary-batch')({ detail: { chatId: hMissing.ctx.chatId, batch: 'b9', floors: [0, 1], count: 2 } });
    const resMissing = await hMissing.wandActions.syncTransam();
    assert.deepEqual([...resMissing.gapFloors], [1]);
    assert.equal(hMissing.graph.events.get('evt_msg_1')?.reviewPending, true);
    assert.equal(hMissing.graph.events.get('evt_msg_1')?.reviewedNoGrantPairs, undefined);
});

test('10. 大总结回退条目在有效事实通过但个别旁观者/线索被防越界拦下时正常完成交接，不卡在部分覆盖', async () => {
    const summaryText = '沈星接过船票。林舟独自把红钥匙藏进暗格，苏晴并不知情。';
    const chat = [
        { is_user: true, name: '林舟', mes: '出发前准备。', extra: {} },
        { is_user: false, name: '旁白', mes: '压缩版', extra: {}, swipe_info: [{ extra: { transam_history_window: { compact: '压缩版', original: ' ' } } }] }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-summary-policy-settle', bookName: BOOK, withBridge: true, chat });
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
    graph.registerNpc('沈星');
    graph.registerNpc('苏晴');

    archiveChat(ctx, chat, [{ batch: 'b10', floors: [0, 1], content: summaryText }]);
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary() {
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['沈星', '林舟', '苏晴'],
                    facts: [
                        { id: 's1', content: '沈星接过船票。', entities: ['沈星'], quote: '沈星接过船票。' },
                        { id: 's2', content: '林舟独自把红钥匙藏进暗格。', entities: ['林舟'], isSecret: true, quote: '林舟独自把红钥匙藏进暗格' }
                    ],
                    grants: [
                        { npcId: '沈星', factId: 's1', sourceType: 'ACTOR', quote: '沈星接过船票。' },
                        { npcId: '林舟', factId: 's2', sourceType: 'ACTOR', quote: '林舟独自把红钥匙藏进暗格' },
                        // 越界旁观者 -> 必须拦截但不应把整条大总结卡死在部分覆盖
                        { npcId: '苏晴', factId: 's2', sourceType: 'WITNESS', quote: '林舟独自把红钥匙藏进暗格，苏晴并不知情。' }
                    ]
                }]
            });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b10', floors: [0, 1], count: 2 } });
    const res = await actions.syncTransam();
    assert.equal(res.syncOutcome, 'synced');
    assert.equal(res.backfillConverted, 1, '大总结单元应标记为已交接');
    assert.equal(res.partial, 0, '大总结不应因拦截越界旁观者卡在部分覆盖');
    assert.deepEqual([...res.gapFloors], []);
    assert.equal(actions.getState().inspector.transam.pendingSync, null);
    const secretFact = [...graph.facts.values()].find(f => f.content.includes('红钥匙'));
    assert.ok(graph.knowledgeAt('林舟', secretFact.id, 1));
    assert.equal(graph.knowledgeAt('苏晴', secretFact.id, 1), null, '苏晴绝不可通过大总结回退获知秘密');
});

test('11. 安全底线回归：编造引文、坏事实或整楼 0 有效授权时仍必须保持提取不完整', async () => {
    const prose = '沈星独自在阁楼藏好了红钥匙。林舟在楼下煮茶。';
    for (const [label, reply] of [
        ['fabricated_quote', {
            participants: ['沈星', '林舟'],
            facts: [
                { id: 'a', content: '沈星在阁楼藏好了红钥匙。', isSecret: true, quote: '沈星独自在阁楼藏好了红钥匙。' },
                { id: 'b', content: '林舟在楼下煮茶。', quote: '林舟在楼下煮茶。' }
            ],
            grants: [
                { npcId: '沈星', factId: 'a', sourceType: 'ACTOR', quote: '沈星独自在阁楼藏好了红钥匙。' },
                { npcId: '林舟', factId: 'b', sourceType: 'ACTOR', quote: '原文里根本不存在的编造引文' }
            ]
        }],
        ['skipped_fact', {
            participants: ['沈星'],
            facts: [
                { id: 'a', content: '沈星在阁楼藏好了红钥匙。', isSecret: true, quote: '沈星独自在阁楼藏好了红钥匙。' },
                { id: 'b', content: '坏事实', quote: '原文里不存在的事实引文' }
            ],
            grants: [{ npcId: '沈星', factId: 'a', sourceType: 'ACTOR', quote: '沈星独自在阁楼藏好了红钥匙。' }]
        }],
        ['zero_valid_grants', {
            participants: ['沈星', '林舟'],
            facts: [{ id: 'a', content: '沈星在阁楼藏好了红钥匙。', isSecret: true, quote: '沈星独自在阁楼藏好了红钥匙。' }],
            grants: [{ npcId: '林舟', factId: 'a', sourceType: 'WITNESS', quote: '沈星独自在阁楼藏好了红钥匙。' }]
        }]
    ]) {
        const chat = [
            { is_user: true, name: '林舟', mes: '继续。', extra: {} },
            { is_user: false, name: '旁白', mes: prose, extra: {} }
        ];
        const h = await bootHarness({ chatId: 'ta-gap-neg-' + label, bookName: BOOK, withBridge: true, chat });
        const { ctx, wandActions: actions, idxSandbox: host } = h;
        ctx.name1 = '林舟';
        ctx.saveMetadata = async () => {};
        Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
            realtimeBuildMode: 'inline',
            autoHideCoveredFloors: false,
            autoSeedProfileFromLore: false,
            summaryApi: { mode: 'tavern' }
        });
        h.graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
        archiveChat(ctx, chat, [{ batch: 'b11_' + label, floors: [0, 1], content: prose }]);
        Object.assign(host, {
            LongTermEpistemicGraph,
            structuredClone,
            async generateSummary() {
                return JSON.stringify({ items: [{ source: 0, ...reply }] });
            }
        });
        const res = await actions.syncTransam();
        assert.deepEqual([...res.gapFloors], [1], `${label} 必须保留原文缺口，不得误判已完整`);
        assert.equal(res.syncOutcome, 'unverified', `${label} 不得误报 synced`);
    }
});

test('12. 旧存档残留多年/多次回填未消的缺口与部分覆盖，可通过 acceptTransamGaps 零 API 一键收口并消除红点，改文后仍自动复检', async () => {
    const p1 = '沈星把北闸铜钥匙藏进花盆底。';
    const p3 = '林舟在码头收下了旧海图。';
    const p5 = '雾气笼罩了整片旧港区，灯塔忽明忽暗。';
    const chat = [
        { is_user: true, name: '林舟', mes: '第一轮', extra: {} },
        { is_user: false, name: '旁白', mes: p1, extra: {} },
        { is_user: true, name: '林舟', mes: '第二轮', extra: {} },
        { is_user: false, name: '旁白', mes: p3, extra: {} },
        { is_user: true, name: '林舟', mes: '第三轮', extra: {} },
        { is_user: false, name: '旁白', mes: p5, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-accept-legacy', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners, panel } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        autoHideCoveredFloors: true,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'tavern' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
    graph.registerNpc('沈星');
    graph.registerNpc('苏晴');

    const book = archiveChat(ctx, chat, [
        { batch: 'b12a', floors: [0, 1, 2, 3], content: '沈星藏钥匙，林舟收海图。' },
        { batch: 'b12b', floors: [4, 5], content: '雾气笼罩旧港区，沈星在码头等候。' }
    ]);

    // 模拟旧版 v3.3.2 留下的三类顽固缺口：
    // #1: 已有有效记忆但被旧逻辑卡在 archiveComplete:false 的原文回填
    const raw1Stamp = floorStamp(chat[1]);
    const raw1Key = JSON.stringify(['chat', 1]);
    await graph.ingestEvent({
        event: {
            id: raw1Key,
            messageId: 1,
            participants: ['沈星', '苏晴'],
            backfill: { book: '', refs: [[1, raw1Stamp]], swipe: 0, stamp: raw1Stamp, usable: true, archiveComplete: false, rejectedFactIds: ['old_f1'] }
        },
        facts: [{ id: 'old_f1', content: p1, entities: ['沈星'], isSecret: true }],
        epistemicGrants: [{ npcId: '沈星', factId: 'old_f1', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // #3: 旧实时事件卡在 reviewPending:true
    await graph.ingestEvent({
        event: {
            id: 'evt_msg_3',
            messageId: 3,
            participants: ['林舟'],
            floorStamp: floorStamp(chat[3]),
            swipe: 0,
            userStamp: floorStamp(chat[2]),
            userSwipe: 0,
            reviewPending: true,
            coverageComplete: false,
            coveredPairFloors: []
        },
        facts: [{ id: 'old_f3', content: p3, entities: ['林舟'] }],
        epistemicGrants: [{ npcId: '林舟', factId: 'old_f3', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // #5: 原文提取 0 有效授权，但对应大总结条目已有有效事实且停在 partial
    const sumKey = `${BOOK}::1`;
    const sumRefs = [[4, floorStamp(chat[4])], [5, floorStamp(chat[5])]];
    const sumStamp = book.entries[1].content;
    // 借用 planSources 拿到准确大总结单元键与指纹
    const sumUnits = (await import('../backfill.js')).planSources(ctx, BOOK, book, true);
    const sum2 = sumUnits[1];
    await graph.ingestEvent({
        event: {
            id: sum2.key,
            messageId: 5,
            participants: ['沈星'],
            backfill: { book: BOOK, refs: sum2.refs, stamp: sum2.stamp, usable: true, archiveComplete: false }
        },
        facts: [{ id: 'old_sum5', content: '沈星在码头等候。', entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'old_sum5', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    void sumKey; void sumRefs; void sumStamp;

    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary() {
            throw Error('acceptTransamGaps 绝不得调用任何模型 API');
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b12b', floors: [4, 5], count: 2 } });
    await actions.inspectTransam();
    const beforeRep = actions.getState().inspector.transam.report;
    assert.deepEqual([...beforeRep.gapFloors], [1, 3, 5]);
    assert.equal(beforeRep.partial, 1);
    const acceptBtn = panel.querySelector('[data-action="acceptTransamGaps"]');
    assert.ok(acceptBtn && acceptBtn.hidden === false, '存在残留缺口时总览页必须显示「忽略当前缺口」按钮');
    assert.equal(panel.querySelector('[data-tab-dot="overview"]').hidden, false);

    // 点击零 API 忽略当前缺口
    const res = await actions.acceptTransamGaps();
    assert.deepEqual([...res.acceptedFloors], [1, 3, 5]);
    assert.deepEqual([...res.gapFloors], [], '缺口楼层应全部清零');
    assert.equal(res.partial, 0, '部分覆盖条目应清零');
    assert.equal(res.pending, 0);
    assert.equal(actions.getState().inspector.transam.pendingSync, null, 'pendingSync 横幅必须清除');
    assert.equal(panel.querySelector('[data-tab-dot="overview"]').hidden, true, '总览红点必须熄灭');
    assert.equal(panel.querySelector('[data-action="acceptTransamGaps"]').hidden, true, '清零后「忽略当前缺口」按钮应自动隐藏');

    // 安全守卫验证：已有记忆保留，未授权角色零泄漏，不触发小幽灵隐藏
    assert.ok(graph.knowledgeAt('沈星', 'old_f1', 1));
    assert.equal(graph.knowledgeAt('苏晴', 'old_f1', 1), null, '绝不可向未核实角色补授秘密');
    assert.equal(chat[5].extra?.epistemic_graph_hidden, undefined, '忽略缺口绝不得触发小幽灵自动隐藏');

    // 导出再导入后依然保持清零，且 previewBackfill / syncTransam 均不发请求
    const restored = new LongTermEpistemicGraph();
    await importGraphJson(exportGraphJson(graph), restored);
    assert.deepEqual(inspectTransamArchive(ctx, BOOK, book, restored).gapFloors, []);
    assert.deepEqual([...(await actions.previewBackfill()).plannedFloors], []);
    const again = await actions.syncTransam();
    assert.ok(['no_new_facts', 'already_covered'].includes(again.syncOutcome));

    // 若日后重摇第 #5 楼（swipe 变化），仍会自动重新检测出缺口
    chat[5].swipe_id = 1;
    assert.deepEqual(inspectTransamArchive(ctx, BOOK, book, graph).gapFloors, [5]);
});

test('13. 同楼同时存在实时 reviewPending 事件与旧版 partial 原文回执时，syncTransam 可一次同步全部收口不死锁', async () => {
    const line1 = '沈星轻声说：“我已经辞了职，下个月搬走。”';
    const line2 = '林舟轻声说：“我想去南岛学医。”';
    const lineBg = '与此同时，远在北境的周明已经整顿好商队。';
    const prose = line1 + '\n' + line2 + '\n' + lineBg;
    const chat = [
        { is_user: true, name: '林舟', mes: '聊聊以后。', extra: {} },
        { is_user: false, name: '旁白', mes: prose, extra: {} }
    ];
    const h = await bootHarness({ chatId: 'ta-gap-double-event-12', bookName: BOOK, withBridge: true, chat });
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
    graph.registerNpc('沈星');
    graph.registerNpc('周明');

    // 同时放一个实时 reviewPending 事件 + 一个旧版 partial 原文回执（带 evidenceIssue）
    const st1 = floorStamp(chat[1]);
    await graph.ingestEvent({
        event: {
            id: 'evt_msg_1',
            messageId: 1,
            participants: ['林舟', '沈星'],
            floorStamp: st1,
            swipe: 0,
            userStamp: floorStamp(chat[0]),
            userSwipe: 0,
            reviewPending: true,
            coverageComplete: false,
            coveredPairFloors: []
        },
        facts: [
            { id: 'f32', content: '沈星说自己已经辞职，下个月搬走。', entities: ['沈星'], quote: line1 },
            { id: 'f33', content: line2, entities: ['林舟'], quote: line2 }
        ],
        epistemicGrants: [{ npcId: '林舟', factId: 'f33', sourceType: 'ACTOR', quote: line2 }]
    }, { skipEmbedding: true });
    await graph.ingestEvent({
        event: {
            id: JSON.stringify(['chat', 1]),
            messageId: 1,
            participants: ['林舟', '沈星'],
            backfill: { book: '', refs: [[1, st1]], swipe: 0, stamp: st1, usable: true, archiveComplete: false, rejectedFactIds: ['f147'] }
        },
        facts: [
            { id: 'f147', content: '周明已在北境整顿好商队。', entities: ['周明'], state: { entity: '周明', field: '动向', value: '整顿商队' }, evidenceIssue: true },
            { id: 'f148', content: line2, entities: ['林舟'] }
        ],
        epistemicGrants: [{ npcId: '林舟', factId: 'f148', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    archiveChat(ctx, chat, [{ batch: 'b13', floors: [0, 1], content: '总结：沈星辞职。' }]);
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(_, { systemPrompt }) {
            if (systemPrompt.includes('HARO_GRANT_REVIEW')) {
                return JSON.stringify({ items: [{ source: 0, grants: [] }] });
            }
            return JSON.stringify({
                items: [{
                    source: 0,
                    participants: ['林舟', '沈星'],
                    trackedNpcs: ['林舟', '沈星', '周明'],
                    facts: [
                        { id: 'a', content: '周明已在北境整顿好商队。', entities: ['周明'], state: { entity: '周明', field: '动向', value: '整顿商队' }, quote: lineBg },
                        { id: 'b', content: line2, entities: ['林舟'], quote: line2 }
                    ],
                    grants: [
                        { npcId: '林舟', factId: 'a', sourceType: 'ACTOR', quote: lineBg },
                        { npcId: '林舟', factId: 'b', sourceType: 'ACTOR', quote: line2 }
                    ]
                }]
            });
        }
    });

    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b13', floors: [0, 1], count: 2 } });
    const res = await actions.syncTransam();
    assert.deepEqual([...res.gapFloors], [], '双事件并存楼层应一次同步即彻底收口');
    assert.equal(actions.getState().inspector.transam.pendingSync, null);
    assert.equal(graph.events.get('evt_msg_1')?.reviewPending, undefined);
});


