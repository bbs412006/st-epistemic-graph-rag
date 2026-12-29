import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
    filterConvertedArchive,
    floorStamp,
    inspectTransamArchive
} from '../backfill.js';
import { buildRawFloorSource, splitSource } from '../backfill_sources.js';
import { bookSources } from '../archive_sources.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import { bootHarness } from './host_fixture.mjs';

const META = 'ta_big_summary_v1';
const BOOK = 'ta-summary-book-333';
const tick = () => new Promise(r => setTimeout(r, 15));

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

async function bootLive({ chatId, mode = 'hybrid', extraNpcs = [], response } = {}) {
    const chat = [{ is_user: true, name: '林舟', mes: '房里发生了什么？', swipe_id: 0, extra: {} }];
    const h = await bootHarness({ chatId, chat, withBridge: false });
    const { ctx, idxSandbox: env, graph, handlers } = h;
    Object.assign(ctx, {
        name1: '林舟', name2: '雾港故事', characterId: 0,
        characters: [{ name: '雾港故事', data: { character_book: { entries: [] } } }],
        async saveMetadata() {}, async saveChat() {}
    });
    Object.assign(env.getSettings(), {
        enabled: true, includeTags: 'ta_zh', realtimeBuildMode: mode,
        autoSeedProfileFromLore: false, autoJudgeRecall: false,
        autoHideCoveredFloors: false, autoCommitments: true,
        vectorApi: { mode: 'disabled' },
        summaryApi: { mode: 'openai-compatible', model: 'test', baseUrl: 'https://invalid.example/v1' }
    });
    const calls = [];
    let handler = response;
    Object.assign(env, lore, {
        LongTermEpistemicGraph, structuredClone, clearTimeout, refreshMemoryPanel() {},
        async generateSummary(_cfg, req) {
            calls.push(req);
            if (calls.length > 6) throw Error('重复请求');
            const out = await handler?.(calls.length, req);
            return typeof out === 'string' ? out : JSON.stringify(out ?? { noNewFacts: true, facts: [], grants: [] });
        }
    });
    for (const id of extraNpcs) graph.registerNpc(id);
    const drain = async () => {
        for (let i = 0; i < 24; i++) {
            const chain = vm.runInNewContext('jobState.silentExtractChain', env);
            await chain;
            await tick();
            const busy = vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', env);
            if (!busy && chain === vm.runInNewContext('jobState.silentExtractChain', env)) return;
        }
        assert.fail('静默队列未收敛');
    };
    const receive = async (text, delta, swipe = 0) => {
        chat[1] = {
            is_user: false, name: '雾港故事', swipe_id: swipe, extra: {},
            mes: '<ta_zh>' + text + '</ta_zh>' + (delta ? '<ta_graph_delta>' + JSON.stringify(delta) + '</ta_graph_delta>' : '')
        };
        await handlers.get('message_received')(1, 'normal');
        await handlers.get('generation_ended')();
        await drain();
    };
    return { ...h, env, chat, receive, drain, calls, setHandler(fn) { handler = fn; } };
}

test('1. 治本①：实时建图中防泄密政策拒授旁观者（带真实引文）不再污染覆盖状态，但伪造引文仍严格阻断', async () => {
    const a = '沈星', b = '陈岚';
    const secretLine = '沈星趁陈岚转身时偷偷把铜钥匙藏进暗格。';
    const h = await bootLive({ chatId: 'root-fix-1-policy-denial', mode: 'inline', extraNpcs: [a, b] });
    await h.receive(secretLine, {
        present: [a, b],
        trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_key', content: '沈星偷偷把铜钥匙藏进暗格', isSecret: true, entities: [a] }],
        grants: [
            { npcId: a, factId: 'turn_1_key', sourceType: 'ACTOR', quote: secretLine },
            { npcId: b, factId: 'turn_1_key', sourceType: 'WITNESS', quote: secretLine }
        ]
    });

    const ev = h.graph.events.get('evt_msg_1');
    const fid = [...(h.graph.factsByFloor.get(1) || [])][0];
    assert.ok(fid, '应成功写入事实');
    assert.ok(h.graph.knowledgeAt(a, fid, 1), '当事者沈星必须合法获知');
    assert.equal(Boolean(h.graph.knowledgeAt(b, fid, 1)), false, '旁观者陈岚仍必须被严格拦截，绝不泄密');
    assert.equal(ev.coverageComplete, true, '防泄密政策拒授旁观者不应阻断本楼覆盖');
    assert.equal(ev.rejectedPairs, undefined, '纯防泄密政策拒授不应污染 rejectedPairs');
    assert.equal(ev.refusedGrantCount, undefined, '纯防泄密政策拒授不应污染 refusedGrantCount');
    assert.equal(h.graph.coveredFloors.has(1), true, '本楼应进入 coveredFloors');

    const book = archiveChat(h.ctx, h.chat, [{ batch: 'b1', floors: [0, 1], content: '沈星藏起铜钥匙。' }]);
    const report = inspectTransamArchive(h.ctx, BOOK, book, h.graph);
    assert.deepEqual(JSON.parse(JSON.stringify(report.gapFloors)), [], '三红归档巡检应视为零缺口');

    // 负向对照：伪造引文（quote_not_found）属于真实提取缺陷，必须继续阻断覆盖！
    const h2 = await bootLive({ chatId: 'root-fix-1-fabricated-quote', mode: 'inline', extraNpcs: [a, b] });
    await h2.receive('沈星把账本交给陈岚。', {
        present: [a, b],
        trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_book', content: '沈星把账本交给陈岚。', entities: [a, b] }],
        grants: [
            { npcId: a, factId: 'turn_1_book', sourceType: 'ACTOR', quote: '沈星把账本交给陈岚。' },
            { npcId: b, factId: 'turn_1_book', sourceType: 'WITNESS', quote: '完全不存在的编造引文' }
        ]
    });
    const ev2 = h2.graph.events.get('evt_msg_1');
    assert.equal(ev2.coverageComplete, false, '伪造引文必须继续阻断覆盖');
    assert.equal(ev2.rejectedPairs?.length, 1, '伪造引文必须计入 rejectedPairs');
});

test('2. 治本②：实时补缺 commitTurnRepair 在事实已有持有者且无缺陷时，显式返回 grants: [] 写 reviewedNoGrantPairs 并结清', async () => {
    const a = '沈星', b = '陈岚';
    const prose = '沈星告诉陈岚：“码头明早封港。”';
    const h = await bootLive({
        chatId: 'root-fix-2-repair-empty-grants',
        mode: 'hybrid',
        extraNpcs: [a, b],
        response: () => ({ noNewFacts: true, facts: [], grants: [] })
    });

    await h.receive(prose, {
        present: [a, b],
        trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_tell', content: '码头明早封港。', entities: [a, b] }],
        grants: [{ npcId: a, factId: 'turn_1_tell', sourceType: 'ACTOR', quote: prose }]
    });

    const ev = h.graph.events.get('evt_msg_1');
    const fid = [...(h.graph.factsByFloor.get(1) || [])][0];
    assert.ok(h.calls.length >= 1, '应触发实时后台复核');
    assert.ok(
        (ev.reviewedNoGrantPairs || []).some(p => p.factId === fid && p.npcId === b),
        '模型显式返回 grants: [] 后应记录 reviewedNoGrantPairs'
    );
    assert.equal(ev.reviewPending, undefined, '已有持有者的启发式复核缺口应自动结清');
    assert.equal(h.graph.coveredFloors.has(1), true, '结清后应恢复本楼覆盖');

    // 负向对照：0 持有者事实收到空 grants: [] 时绝不可误结清！
    const hZero = await bootLive({
        chatId: 'root-fix-2-zero-holder',
        mode: 'hybrid',
        extraNpcs: [a, b],
        response: () => ({ noNewFacts: true, facts: [], grants: [] })
    });
    const priv = '沈星悄悄把铜钥匙藏进砖缝。';
    await hZero.receive(priv, {
        present: [a, b],
        trackedNpcs: [a, b],
        facts: [{ id: 'turn_1_priv', content: priv, isSecret: true, entities: [a] }],
        grants: []
    });
    const evZero = hZero.graph.events.get('evt_msg_1');
    assert.ok(hZero.calls.length >= 1, '0 持有者秘密应触发后台复核');
    assert.equal(evZero.reviewPending, true, '0 持有者事实绝不可被空 grants 结清');
    assert.equal(hZero.graph.coveredFloors.has(1), false);
});

test('3. 治本③：原楼回填反复耗尽 (>=2次) 且三红大总结已转换时自动收敛为大总结兜底，换楼/编辑后自动重开', async () => {
    const chat = [
        { is_user: true, name: '林舟', mes: '出发吧。', extra: {}, swipe_id: 0 },
        { is_user: false, name: '旁白', mes: '沈星与陈岚穿过浓雾抵达渡口。', extra: {}, swipe_id: 0 }
    ];
    const ctx = { chatId: 'root-fix-3-exhausted', chat, chatMetadata: {} };
    const book = archiveChat(ctx, chat, [{
        batch: 'b3',
        floors: [0, 1],
        content: '沈星与陈岚穿过浓雾抵达渡口。'
    }]);
    const graph = new LongTermEpistemicGraph();
    graph.ensureNpc('沈星', { name: '沈星' });

    const sumSource = bookSources(BOOK, book, chat)[0];
    const sumUnit = splitSource(sumSource, BOOK)[0];
    const rawBuilt = buildRawFloorSource(1, chat[1], floorStamp(chat[1]));
    const rawUnit = splitSource(rawBuilt.source, '')[0];

    // 三红大总结条目已完整转换
    await graph.ingestEvent({
        event: {
            id: sumUnit.key,
            messageId: 1,
            participants: ['沈星'],
            backfill: {
                book: BOOK,
                uid: sumUnit.uid,
                stamp: sumUnit.stamp,
                usable: true,
                archiveComplete: true,
                refs: sumUnit.refs
            }
        },
        facts: [{ id: 'f_sum', content: '沈星与陈岚抵达渡口', entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_sum', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // 原楼回填第 1 次失败（attemptCount = 1）：不应过早放弃，仍应报缺口
    graph.events.set(rawUnit.key, {
        id: rawUnit.key,
        messageId: 1,
        participants: [],
        factIds: [],
        backfill: {
            stamp: rawUnit.stamp,
            swipe: 0,
            usable: false,
            archiveComplete: false,
            attemptCount: 1,
            refs: rawUnit.refs
        }
    });
    const rep1 = inspectTransamArchive(ctx, BOOK, book, graph);
    assert.deepEqual(rep1.gapFloors, [1], '仅尝试 1 次时应继续保留原楼缺口以供重试');
    assert.equal(rep1.summaryBackedFloors, undefined);

    // 原楼回填第 2 次仍无法提取完整（attemptCount = 2）：已有大总结完整兜底 -> 自动收敛！
    graph.events.get(rawUnit.key).backfill.attemptCount = 2;
    const rep2 = inspectTransamArchive(ctx, BOOK, book, graph);
    assert.deepEqual(rep2.gapFloors, [], '尝试 >=2 次且大总结已完整转换后，缺口应自动清零');
    assert.deepEqual(rep2.summaryBackedFloors, [1], '应明确标注为大总结兜底楼层');
    assert.equal(rep2.pending, 0);

    // 若原楼切换 swipe -> 旧的 attemptCount 失效，重新回到缺口列表
    chat[1].swipe_id = 1;
    const rep3 = inspectTransamArchive(ctx, BOOK, book, graph);
    assert.deepEqual(rep3.gapFloors, [1], '切换 swipe 后旧耗尽标记应自动失效，重新提示补缺');
});

test('4. 协同共存（coexist）单角色本地 0-API 句级脱敏：保留宏观背景，仅遮蔽未知秘密与遗忘，缺席隐晦秘密整段兜底', async () => {
    const graph = new LongTermEpistemicGraph();
    graph.ensureNpc('沈星', { name: '沈星', aliases: ['阿星'] });
    graph.ensureNpc('陈岚', { name: '陈岚' });

    const chat = [
        { is_user: true, name: '林舟', mes: '说说近况。', extra: {} },
        { is_user: false, name: '旁白', mes: '北境大雪封山。沈星与陈岚在酒馆核对了运粮清单。沈星深夜独自把紫铜印信藏进了祭坛暗格。', extra: {} },
        { is_user: true, name: '林舟', mes: '后院呢？', extra: {} },
        { is_user: false, name: '旁白', mes: '沈星独自销毁了密室里的红蜡账簿。', extra: {} }
    ];
    const ctx = { chatId: 'coexist-single-npc', chat, chatMetadata: {} };
    const book = archiveChat(ctx, chat, [
        {
            batch: 'b1',
            floors: [0, 1],
            content: '北境大雪封山，商道中断三周。沈星与陈岚在酒馆核对了运粮清单。沈星深夜独自把紫铜印信藏进了祭坛暗格。'
        },
        {
            batch: 'b2',
            floors: [2, 3],
            content: '后院夜色沉沉，那件证物在无人察觉时已被彻底处理掉。'
        }
    ]);

    await graph.ingestEvent({
        event: {
            id: 'evt_msg_1',
            messageId: 1,
            participants: ['沈星', '陈岚'],
            floorStamp: floorStamp(chat[1]),
            coverageComplete: true
        },
        facts: [
            { id: 'f_grain', content: '沈星与陈岚在酒馆核对了运粮清单。', entities: ['沈星', '陈岚'], keywords: ['运粮清单', '酒馆'] },
            { id: 'f_seal', content: '沈星深夜独自把紫铜印信藏进了祭坛暗格。', isSecret: true, entities: ['沈星'], keywords: ['紫铜印信', '祭坛暗格'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_grain', sourceType: 'ACTOR' },
            { npcId: '陈岚', factId: 'f_grain', sourceType: 'ACTOR' },
            { npcId: '沈星', factId: 'f_seal', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    await graph.ingestEvent({
        event: {
            id: 'evt_msg_3',
            messageId: 3,
            participants: ['沈星'],
            floorStamp: floorStamp(chat[3]),
            coverageComplete: true
        },
        facts: [
            { id: 'f_burn', content: '沈星独自销毁了密室里的红蜡账簿。', isSecret: true, entities: ['沈星'], keywords: ['红蜡账簿', '密室'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_burn', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    const makePayload = () => ({
        messages: [{
            role: 'system',
            content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE CHAT HISTORY ARCHIVE:\n' +
                book.entries[0].content + '\n\n' + book.entries[1].content
        }]
    });

    // 视角 A：陈岚（不知紫铜印信秘密，且缺席 b2 含秘密楼层）
    const dataChen = makePayload();
    const resChen = await filterConvertedArchive(dataChen, ctx, graph, {
        coexistArchive: true,
        activeNpc: '陈岚'
    });
    const outChen = dataChen.messages[0].content;
    assert.equal(resChen.policy, 'coexist');
    assert.ok(outChen.includes('【协同背景边界：'), '应注入协同背景边界声明');
    assert.ok(outChen.includes('北境大雪封山，商道中断三周。'), '无视角宏观背景必须完整保留');
    assert.ok(outChen.includes('沈星与陈岚在酒馆核对了运粮清单。'), '同段中角色已知的公开句不应因共享角色名而被误伤');
    assert.equal(outChen.includes('紫铜印信'), false, '未知秘密句必须被精准遮蔽');
    assert.equal(outChen.includes('祭坛暗格'), false, '未知秘密地点必须被精准遮蔽');
    assert.ok(outChen.includes('[部分私密细节对当前角色不可见]'), '应输出清晰的脱敏占位符');
    assert.equal(outChen.includes('那件证物在无人察觉时已被彻底处理掉'), false, '缺席且含未知秘密的换词段落应触发整段兜底遮蔽');
    assert.ok(resChen.redactedSentences >= 1);
    assert.ok(resChen.redactedParagraphs >= 1);

    // 视角 B：沈星（知晓全部秘密 -> 零遮蔽快速直通！）
    const dataShen = makePayload();
    const resShen = await filterConvertedArchive(dataShen, ctx, graph, {
        coexistArchive: true,
        activeNpc: '沈星'
    });
    const outShen = dataShen.messages[0].content;
    assert.ok(outShen.includes('北境大雪封山，商道中断三周。'));
    assert.ok(outShen.includes('紫铜印信'));
    assert.ok(outShen.includes('那件证物在无人察觉时已被彻底处理掉'));
    assert.equal(resShen.redactedSentences, 0, '知情者视角不应被误遮蔽');
    assert.equal(resShen.redactedParagraphs, 0);

    // 视角 C：陈岚后续忘记/被撤权“运粮清单” -> 该公开句也必须被脱敏！
    graph.facts.get('f_grain').authorRevoked = ['陈岚'];
    const dataRevoked = makePayload();
    await filterConvertedArchive(dataRevoked, ctx, graph, {
        coexistArchive: true,
        activeNpc: '陈岚'
    });
    const outRevoked = dataRevoked.messages[0].content;
    assert.equal(outRevoked.includes('运粮清单'), false, '已遗忘/被撤权的事实句必须被脱敏');
    assert.ok(outRevoked.includes('北境大雪封山，商道中断三周。'), '宏观世界背景依然保留');
});

test('5. 协同共存（coexist）在群像同台模式下不强切严格隔离，保留宏观并仅遮蔽全体在场者都未知的秘密', async () => {
    const graph = new LongTermEpistemicGraph();
    graph.ensureNpc('沈星', { name: '沈星' });
    graph.ensureNpc('陈岚', { name: '陈岚' });
    graph.ensureNpc('陆离', { name: '陆离' });

    const chat = [
        { is_user: true, name: '林舟', mes: '港口情况？', extra: {} },
        { is_user: false, name: '旁白', mes: '港口戒严升级。沈星独自藏起了北闸铜钥匙。陆离暗中烧毁了密电底稿。', extra: {} }
    ];
    const ctx = { chatId: 'coexist-scene-mode', chat, chatMetadata: {} };
    const book = archiveChat(ctx, chat, [{
        batch: 'b_scene',
        floors: [0, 1],
        content: '港口戒严升级。沈星独自藏起了北闸铜钥匙。陆离暗中烧毁了密电底稿。'
    }]);

    await graph.ingestEvent({
        event: {
            id: 'evt_msg_1',
            messageId: 1,
            participants: ['沈星', '陈岚', '陆离'],
            floorStamp: floorStamp(chat[1]),
            coverageComplete: true
        },
        facts: [
            { id: 'f_shen_sec', content: '沈星独自藏起了北闸铜钥匙。', isSecret: true, entities: ['沈星'], keywords: ['北闸铜钥匙'] },
            { id: 'f_lu_sec', content: '陆离暗中烧毁了密电底稿。', isSecret: true, entities: ['陆离'], keywords: ['密电底稿'] }
        ],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_shen_sec', sourceType: 'ACTOR' },
            { npcId: '陆离', factId: 'f_lu_sec', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });

    const data = {
        messages: [{
            role: 'system',
            content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE CHAT HISTORY ARCHIVE:\n' + book.entries[0].content
        }]
    };
    const res = await filterConvertedArchive(data, ctx, graph, {
        coexistArchive: true,
        sceneAudience: ['沈星', '陈岚']
    });
    const out = data.messages[0].content;
    assert.equal(res.policy, 'coexist');
    assert.ok(out.includes('港口戒严升级。'), '群像模式下宏观背景应保留');
    assert.ok(out.includes('北闸铜钥匙'), '在场角色沈星已知的秘密句在群像大总结中可保留给沈星，由认知卡控边界');
    assert.equal(out.includes('密电底稿'), false, '全体在场者（沈星、陈岚）均未知的离场角色秘密必须遮蔽');
});

test('6. 治本④ + UI：协同共存模式静默不打扰已建图楼，仅提醒真未建图楼；设置面板提供协同共存与四方案 SVG 图解', async () => {
    const chat = [
        { is_user: true, name: '林舟', mes: '第一轮。', extra: {} },
        { is_user: false, name: '旁白', mes: '沈星抵达了北闸。', extra: {} },
        { is_user: true, name: '林舟', mes: '第二轮。', extra: {} },
        { is_user: false, name: '旁白', mes: '陈岚带来了新命令。', extra: {} }
    ];
    const h = await bootHarness({ chatId: 'coexist-quiet-and-ui', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners, panel } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        transamArchivePolicy: 'coexist',
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });

    await graph.ingestEvent({
        event: {
            id: 'evt_msg_1',
            messageId: 1,
            participants: ['沈星'],
            floorStamp: floorStamp(chat[1]),
            swipe: 0,
            userStamp: floorStamp(chat[0]),
            userSwipe: 0,
            reviewPending: true,
            coverageComplete: false
        },
        facts: [{ id: 'f_arr', content: '沈星抵达了北闸。', entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_arr', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    // 批次 1 只涵盖 [0, 1]（已建图，仅 partial）-> 协同共存模式应静默，不弹 pendingSync！
    archiveChat(ctx, chat, [{ batch: 'b1', floors: [0, 1], content: '沈星抵达北闸。' }]);
    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b1', floors: [0, 1], count: 2 } });
    assert.equal(actions.getState().inspector.transam.pendingSync, null, '协同共存模式下已建图楼不应触发 pendingSync 提醒');

    // 批次 2 含第 3 楼（完全未建图）-> 协同共存模式只对真未建图楼 #3 提示
    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b2', floors: [0, 1, 2, 3], count: 4 } });
    const pending = actions.getState().inspector.transam.pendingSync;
    assert.ok(pending, '含真正未建图楼层时应温和提示');
    assert.deepEqual([...pending.gapFloors], [3], 'pendingSync 应只列出真正未建图的楼层 #3');

    // 切换策略测试：从 compatible 的 partial 待补切换到 coexist -> 立即清零非未建图 pendingSync
    host.extension_settings['st-epistemic-graph-rag'].transamArchivePolicy = 'compatible';
    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b1', floors: [0, 1], count: 2 } });
    assert.deepEqual([...actions.getState().inspector.transam.pendingSync.gapFloors], [1]);
    await actions.saveConfig({ transamArchivePolicy: 'coexist' });
    assert.equal(actions.getState().inspector.transam.pendingSync, null, '切到协同共存后应立即静默清零仅 partial 的待补横幅');

    // UI 验证：下拉含 coexist 选项，点击其感叹号弹出含四方案 SVG 图解的富弹窗，切回普通感叹号恢复纯文本
    const select = panel.querySelector('[data-config-field="transamArchivePolicy"]');
    assert.ok(select, '应存在总结注入策略下拉框');
    const values = [...select.querySelectorAll('option')].map(o => o.value);
    assert.deepEqual(values, ['coexist', 'compatible', 'annotated', 'strict']);

    const richDot = panel.querySelector('[data-help-rich="transamArchivePolicy"]');
    assert.ok(richDot, '总结注入策略感叹号应绑定 data-help-rich="transamArchivePolicy"');
    await panel.dispatch('click', richDot);
    const pop = panel.querySelector('[data-state="helpPopover"]');
    assert.equal(pop.hidden, false, '点击图解感叹号后弹窗应打开');
    assert.equal(pop.classList.contains('is-rich'), true, '富图解弹窗应带 is-rich 样式类');
    assert.equal(pop.querySelectorAll('.egm-policy-card').length, 4, '应展示全部 4 种归档策略卡片');
    assert.equal(pop.querySelectorAll('svg.egm-policy-svg').length, 4, '每种归档策略都应配有一张 SVG 流程图解');
    assert.ok(pop.querySelector('[data-policy-card="coexist"].is-current'), '应高亮标出当前正在使用的协同共存策略');

    // 点击一个普通纯文本感叹号 -> 应自动剥离 is-rich 并按纯文本渲染
    const plainDot = [...panel.querySelectorAll('.egm-help-dot')].find(el => !el.dataset.helpRich);
    assert.ok(plainDot, '应存在普通纯文本感叹号');
    await panel.dispatch('click', plainDot);
    assert.equal(pop.hidden, false);
    assert.equal(pop.classList.contains('is-rich'), false, '切回普通感叹号必须移除 is-rich');
    assert.equal(pop.querySelectorAll('svg.egm-policy-svg').length, 0, '普通感叹号不应残留 SVG');
});

test('7. 方案C核心：分析API一次性宏观底稿拆分支持长句剥离、换词防剧透、缺席保留宏观、持久化与视角动态拼装（0ms）', async () => {
    const {
        coexistFactsDigest,
        parseCoexistSplitResponse
    } = await import('../coexist_backdrop.js');

    const graph = new LongTermEpistemicGraph();
    graph.ensureNpc('沈星', { name: '沈星' });
    graph.ensureNpc('陈岚', { name: '陈岚' });

    const chat = [
        { is_user: true, name: '林舟', mes: '酒馆商议', extra: {} },
        { is_user: false, name: '旁白', mes: '沈星与陈岚在酒馆商议北上，沈星悄悄把紫铜印信藏进暗格。', extra: {} },
        { is_user: true, name: '林舟', mes: '港口与密室', extra: {} },
        { is_user: false, name: '旁白', mes: '帝国宣布北境港口封锁三天。沈星独自销毁了密室红蜡账簿。', extra: {} }
    ];
    const ctx = { chatId: 'plan-c-core', chat, chatMetadata: {} };
    const book = archiveChat(ctx, chat, [
        {
            batch: 'b1',
            floors: [0, 1],
            content: '北境大雪封山导致粮道中断，沈星与陈岚在酒馆商议对策期间，沈星趁隙将那件关乎身世的信物转移至隐蔽处，心中暗自庆幸无人察觉，随后两人定下三日后北上之约。'
        },
        {
            batch: 'b2',
            floors: [2, 3],
            content: '帝国宣布北境港口封锁三天。沈星独自潜入密室销毁了红蜡账簿。'
        }
    ]);

    await graph.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星', '陈岚'], floorStamp: floorStamp(chat[1]), coverageComplete: true },
        facts: [
            { id: 'f_seal', content: '沈星悄悄把紫铜印信藏进暗格。', isSecret: true, entities: ['沈星'], keywords: ['紫铜印信', '暗格'] }
        ],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_seal', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    await graph.ingestEvent({
        event: { id: 'evt_msg_3', messageId: 3, participants: ['沈星'], floorStamp: floorStamp(chat[3]), coverageComplete: true },
        facts: [
            { id: 'f_burn', content: '沈星独自销毁了密室红蜡账簿。', isSecret: true, entities: ['沈星'], keywords: ['红蜡账簿', '密室'] }
        ],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_burn', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    const sources = bookSources(BOOK, book, chat);
    const rec0 = parseCoexistSplitResponse(JSON.stringify({
        clean: false,
        publicBackdrop: '北境大雪封山导致粮道中断，沈星与陈岚在酒馆商议对策，随后两人定下三日后北上之约。',
        gatedDetails: [
            { text: '沈星趁隙将关乎身世的信物转移至隐蔽处。', factIds: ['f_seal'], secret: true },
            { text: '沈星心中暗自庆幸无人察觉。', factIds: [], secret: true }
        ]
    }), sources[0], graph, { model: 'analysis-fast' });
    const rec1 = parseCoexistSplitResponse(JSON.stringify({
        clean: false,
        publicBackdrop: '帝国宣布北境港口封锁三天。',
        gatedDetails: [
            { text: '沈星独自潜入密室销毁了红蜡账簿。', factIds: ['f_burn'], secret: true }
        ]
    }), sources[1], graph, { model: 'analysis-fast' });
    assert.ok(rec0 && rec1, '合法拆分结果应通过校验');
    graph.coexistBackdrops.set(sources[0].key, rec0);
    graph.coexistBackdrops.set(sources[1].key, rec1);

    // 验证序列化与反序列化持久保留 coexistBackdrops
    const restored = new LongTermEpistemicGraph();
    restored.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
    assert.equal(restored.coexistBackdrops.size, 2, '图谱序列化重载后应完整保留宏观底稿缓存');

    const makePayload = () => ({
        messages: [{
            role: 'system',
            content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE CHAT HISTORY ARCHIVE:\n' +
                book.entries[0].content + '\n\n' + book.entries[1].content
        }]
    });

    // 陈岚视角：长句宏观完好无黑洞、换词/内心独白彻底剥离、缺席楼层的宏观世界大事依然保留！
    const dataChen = makePayload();
    const resChen = await filterConvertedArchive(dataChen, ctx, restored, {
        coexistArchive: true,
        coexistApiRefine: true,
        activeNpc: '陈岚'
    });
    const outChen = dataChen.messages[0].content;
    assert.equal(resChen.coexistBackdropHits, 2);
    assert.equal(resChen.coexistStaleCount, 0);
    assert.ok(outChen.includes('北境大雪封山导致粮道中断'), '长句前半宏观背景必须无损保留');
    assert.ok(outChen.includes('三日后北上之约'), '长句后半公开约定必须无损保留');
    assert.ok(outChen.includes('帝国宣布北境港口封锁三天。'), '缺席含秘密楼层中的纯宏观世界背景必须保留，不再一刀切误杀');
    assert.equal(outChen.includes('信物'), false, '换词隐喻秘密必须被剥离');
    assert.equal(outChen.includes('暗自庆幸'), false, '上帝视角内心独白必须被剥离');
    assert.equal(outChen.includes('红蜡账簿'), false, '缺席秘密必须被剥离');
    assert.equal(outChen.includes('[部分私密细节对当前角色不可见]'), false, '精细底稿不应留下突兀黑洞占位符');

    // 沈星视角：已获知的秘密子句 0ms 无缝拼回，未绑定事实的纯旁白心理仍保持受控
    const dataShen = makePayload();
    await filterConvertedArchive(dataShen, ctx, restored, {
        coexistArchive: true,
        coexistApiRefine: true,
        activeNpc: '沈星'
    });
    const outShen = dataShen.messages[0].content;
    assert.ok(outShen.includes('沈星趁隙将关乎身世的信物转移至隐蔽处。'), '知情者应拼回对应受控子句');
    assert.ok(outShen.includes('红蜡账簿'), '知情者应拼回密室子句');
    assert.equal(outShen.includes('暗自庆幸'), false, '无 factId 的纯上帝视角旁白不随意放出');

    // 第 80 楼陈岚得知 f_seal -> factsDigest 不变（不浪费 API 重算），出站 0ms 立即拼回！
    const digestBefore = coexistFactsDigest(sources[0], restored);
    restored.knowledgeEdges.get('陈岚').set('f_seal', {
        factId: 'f_seal', sourceType: 'HEARSAY', sourceNpc: '沈星', learnedAtMsg: 80, confidence: 1
    });
    assert.equal(coexistFactsDigest(sources[0], restored), digestBefore, '角色后续获知已有事实时不得使底稿缓存失效');
    const dataChenLater = makePayload();
    await filterConvertedArchive(dataChenLater, ctx, restored, {
        coexistArchive: true,
        coexistApiRefine: true,
        activeNpc: '陈岚'
    });
    assert.ok(dataChenLater.messages[0].content.includes('关乎身世的信物'), '获知后 0ms 立即恢复该子句');
});

test('8. 方案C双保险与反幻觉：副API漏剥秘密时本地规则二次拦截；异常/扩写/清空回包直接拒收', async () => {
    const { parseCoexistSplitResponse } = await import('../coexist_backdrop.js');
    const graph = new LongTermEpistemicGraph();
    graph.ensureNpc('沈星', { name: '沈星' });
    graph.ensureNpc('陈岚', { name: '陈岚' });

    const chat = [
        { is_user: true, name: '林舟', mes: '检查', extra: {} },
        { is_user: false, name: '旁白', mes: '港口戒严。沈星偷偷把紫铜印信藏进祭坛暗格。', extra: {} }
    ];
    const ctx = { chatId: 'plan-c-double-shield', chat, chatMetadata: {} };
    const book = archiveChat(ctx, chat, [{
        batch: 'b1',
        floors: [0, 1],
        content: '港口戒严。沈星偷偷把紫铜印信藏进祭坛暗格。'
    }]);
    await graph.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星', '陈岚'], floorStamp: floorStamp(chat[1]), coverageComplete: true },
        facts: [{ id: 'f_seal', content: '沈星偷偷把紫铜印信藏进祭坛暗格。', isSecret: true, entities: ['沈星'], keywords: ['紫铜印信', '祭坛暗格'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_seal', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    const src = bookSources(BOOK, book, chat)[0];

    // 反幻觉与反截断校验
    assert.equal(parseCoexistSplitResponse('not json', src, graph), null, '非 JSON 必须拒收');
    assert.equal(parseCoexistSplitResponse('{"clean":false,"publicBackdrop":"","gatedDetails":[]}', src, graph), null, '双空截断必须拒收');
    assert.equal(parseCoexistSplitResponse(JSON.stringify({
        clean: false,
        publicBackdrop: '扩写'.repeat(220),
        gatedDetails: []
    }), src, graph), null, '严重扩写幻觉必须拒收');

    // 模拟副 API 漏剥了一句秘密仍留在 publicBackdrop 中 -> 本地第二道防线必须兜底拦住！
    const leakyBackdrop = parseCoexistSplitResponse(JSON.stringify({
        clean: false,
        publicBackdrop: '港口戒严。沈星偷偷把紫铜印信藏进祭坛暗格。',
        gatedDetails: []
    }), src, graph, { model: 'weak-model' });
    graph.coexistBackdrops.set(src.key, leakyBackdrop);

    const data = {
        messages: [{
            role: 'system',
            content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE CHAT HISTORY ARCHIVE:\n' + book.entries[0].content
        }]
    };
    const res = await filterConvertedArchive(data, ctx, graph, {
        coexistArchive: true,
        coexistApiRefine: true,
        activeNpc: '陈岚'
    });
    assert.equal(res.usedBackdrop ?? res.coexistBackdropHits, 1);
    assert.ok(data.messages[0].content.includes('港口戒严。'));
    assert.equal(data.messages[0].content.includes('紫铜印信'), false, '副 API 漏剥时本地第二道安全网必须拦截秘密');
    assert.ok(res.redactedSentences >= 1);
});

test('9. 方案C运行时后台Worker：优先走记忆分析接口（analysisApi）、单次缓存不重调、不劫持酒馆主模型、批次失效自动清理', async () => {
    const chat = [
        { is_user: true, name: '林舟', mes: '夜谈', extra: {} },
        { is_user: false, name: '旁白', mes: '北境下雪了。沈星悄悄藏起紫铜印信。', extra: {} }
    ];
    const h = await bootHarness({ chatId: 'plan-c-worker', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, listeners, panel } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        transamArchivePolicy: 'coexist',
        coexistApiRefine: true,
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'openai-compatible', model: 'summary-heavy', baseUrl: 'https://summary.invalid/v1' },
        analysisApi: { mode: 'openai-compatible', model: 'analysis-fast', baseUrl: 'https://analysis.invalid/v1' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
    graph.ensureNpc('沈星', { name: '沈星' });
    graph.ensureNpc('陈岚', { name: '陈岚' });

    await graph.ingestEvent({
        event: {
            id: 'evt_msg_1',
            messageId: 1,
            participants: ['沈星', '陈岚'],
            floorStamp: floorStamp(chat[1]),
            swipe: 0,
            userStamp: floorStamp(chat[0]),
            userSwipe: 0,
            coverageComplete: true
        },
        facts: [{ id: 'f_sec', content: '沈星悄悄藏起紫铜印信。', isSecret: true, entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_sec', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    archiveChat(ctx, chat, [{
        batch: 'b_worker',
        floors: [0, 1],
        content: '北境下雪了，沈星悄悄藏起紫铜印信。'
    }]);

    const apiCalls = [];
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(cfg, req) {
            apiCalls.push({ model: cfg.model, kind: req.kind, systemPrompt: req.systemPrompt });
            return JSON.stringify({
                clean: false,
                publicBackdrop: '北境下雪了。',
                gatedDetails: [{ text: '沈星悄悄藏起紫铜印信。', factIds: ['f_sec'], secret: true }]
            });
        }
    });

    // 触发三红归档批次事件 -> 后台自动用 analysisApi 生成宏观底稿
    listeners.get('transam:big-summary-batch')({ detail: { chatId: ctx.chatId, batch: 'b_worker', floors: [0, 1], count: 2 } });
    await vm.runInNewContext('archiveState.coexistChain', host);

    assert.equal(apiCalls.length, 1, '归档时应仅调用 1 次分析接口拆分底稿');
    assert.equal(apiCalls[0].model, 'analysis-fast', '必须优先使用独立的记忆分析接口而非建图接口');
    assert.equal(apiCalls[0].kind, 'analysis');
    assert.equal(graph.coexistBackdrops.size, 1, '拆分结果应写入图谱缓存');

    const rep = await actions.inspectTransam();
    assert.deepEqual(JSON.parse(JSON.stringify(rep.coexistBackdrops)), { total: 1, ready: 1, pending: 0 });

    // 再次点击同步 -> 100% 命中缓存，零新增 API 调用！
    await actions.syncTransam();
    assert.equal(apiCalls.length, 1, '缓存已就绪时再次同步不得重复调用 API');

    // UI 验证：coexistRefineOption 在 coexist 下可见，切回 compatible 后隐藏
    await actions.saveConfig({ transamArchivePolicy: 'coexist', coexistApiRefine: true });
    assert.equal(panel.querySelector('[data-state="coexistRefineOption"]').hidden, false, '协同共存模式下应展示精细去密开关');
    await actions.saveConfig({ transamArchivePolicy: 'compatible' });
    assert.equal(panel.querySelector('[data-state="coexistRefineOption"]').hidden, true, '非协同共存模式下应隐藏精细去密开关');
    await actions.saveConfig({ transamArchivePolicy: 'coexist' });
    await vm.runInNewContext('archiveState.coexistChain', host);

    // 批次失效事件 -> 自动清理对应批次的宏观底稿缓存
    await listeners.get('transam:summary-invalidated')({ detail: { chatId: ctx.chatId, batch: 'b_worker', restoredFloors: [0, 1] } });
    assert.equal(graph.coexistBackdrops.size, 0, '三红批次失效时必须自动清理对应底稿缓存');

    // 仅配酒馆主模型时（analysisApi inherit + summaryApi tavern）-> 绝不擅自调用主模型！
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        summaryApi: { mode: 'tavern' },
        analysisApi: { mode: 'inherit' }
    });
    const callsBeforeTavern = apiCalls.length;
    const resTavern = await actions.refreshCoexistBackdrops();
    assert.equal(resTavern.coexistBackdropResult.ok, false);
    assert.equal(resTavern.coexistBackdropResult.reason, 'tavern_only');
    assert.equal(apiCalls.length, callsBeforeTavern, '未配副接口时不得调用酒馆主模型');
    assert.equal(apiCalls.length, 1, '全流程仅调用 1 次分析接口，绝不重复浪费');
});

test('10. 回归修复：协同共存 + 酒馆连接档(profile) + 历史partial缺口点击「生成3条精细宏观底稿」传liveCtx、不误触回填且立刻变就绪', async () => {
    const chat = [
        { is_user: true, name: '林舟', mes: '第一段。', extra: {} },
        { is_user: false, name: '旁白', mes: '北境封城。沈星暗中藏起铜钥匙。', extra: {} },
        { is_user: true, name: '林舟', mes: '第二段。', extra: {} },
        { is_user: false, name: '旁白', mes: '港口加派巡逻。沈星悄悄烧毁密信。', extra: {} },
        { is_user: true, name: '林舟', mes: '第三段。', extra: {} },
        { is_user: false, name: '旁白', mes: '南门宵禁。沈星私下更换了暗号。', extra: {} }
    ];
    const h = await bootHarness({ chatId: 'coexist-profile-3-pending', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, panel } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    ctx.ConnectionManagerRequestService = { sendRequest: async () => ({ content: '{}' }) };

    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        transamArchivePolicy: 'coexist',
        coexistApiRefine: true,
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'profile', profileId: 'prof-analysis-1' },
        analysisApi: { mode: 'inherit' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
    graph.ensureNpc('沈星', { name: '沈星' });
    graph.ensureNpc('陈岚', { name: '陈岚' });

    // 3 楼都已实时建图，但故意设 reviewPending: true + coverageComplete: false（模拟历史 partial 缺口！）
    for (const [fl, id, content] of [
        [1, 'f_k1', '沈星暗中藏起铜钥匙。'],
        [3, 'f_k2', '沈星悄悄烧毁密信。'],
        [5, 'f_k3', '沈星私下更换了暗号。']
    ]) {
        await graph.ingestEvent({
            event: {
                id: `evt_msg_${fl}`,
                messageId: fl,
                participants: ['沈星', '陈岚'],
                floorStamp: floorStamp(chat[fl]),
                swipe: 0,
                userStamp: floorStamp(chat[fl - 1]),
                userSwipe: 0,
                reviewPending: true,
                coverageComplete: false
            },
            facts: [{ id, content, isSecret: true, entities: ['沈星'] }],
            epistemicGrants: [{ npcId: '沈星', factId: id, sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
    }

    archiveChat(ctx, chat, [
        { batch: 'b1', floors: [0, 1], content: '北境封城。沈星暗中藏起铜钥匙。' },
        { batch: 'b2', floors: [2, 3], content: '港口加派巡逻。沈星悄悄烧毁密信。' },
        { batch: 'b3', floors: [4, 5], content: '南门宵禁。沈星私下更换了暗号。' }
    ]);

    const calls = [];
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(cfg, req, callCtx) {
            calls.push({
                mode: cfg.mode,
                profileId: cfg.profileId,
                hasCtxService: Boolean(callCtx?.ConnectionManagerRequestService?.sendRequest),
                isBackdropCall: String(req.systemPrompt || '').includes('[HARO_COEXIST_BACKDROP]')
            });
            if (cfg.mode === 'profile' && !callCtx?.ConnectionManagerRequestService?.sendRequest) {
                throw new Error('当前酒馆未提供所选连接档请求服务');
            }
            return JSON.stringify({
                clean: false,
                publicBackdrop: '宏观背景已保留。',
                gatedDetails: [{ text: '被剥离的私密动作。', factIds: [], secret: true }]
            });
        }
    });

    const beforeRep = await actions.inspectTransam();
    assert.deepEqual([...beforeRep.partialFloors], [1, 3, 5], '前置条件：3 个楼层确实带有历史 partialFloors 标记');
    assert.deepEqual([...beforeRep.gapFloors], [1, 3, 5], '前置条件：历史 gapFloors 存在');
    assert.deepEqual([...beforeRep.unbuiltFloors], [], '前置条件：所有楼层都已建图（unbuiltFloors 为空）');
    assert.deepEqual(JSON.parse(JSON.stringify(beforeRep.coexistBackdrops)), { total: 3, ready: 0, pending: 3 });

    const syncBtn = panel.querySelector('[data-tabpanel="overview"] [data-action="syncTransam"]');
    assert.equal(syncBtn.textContent, '生成 3 条精细宏观底稿', '首页按钮应准确显示待生成 3 条精细宏观底稿');

    // 点击「生成 3 条精细宏观底稿」：模拟弹窗确认并直接走面板点击链路
    const syncRes = await actions.syncTransam();
    assert.equal(calls.length, 3, '应仅调用 3 次精细宏观底稿生成，绝不误触发旧楼层 transam_gaps 回填');
    assert.ok(calls.every(c => c.isBackdropCall), '全部 3 次调用都必须是底稿拆分，不能混入回填建图');
    assert.ok(calls.every(c => c.mode === 'profile' && c.profileId === 'prof-analysis-1' && c.hasCtxService), 'profile 模式必须把带 ConnectionManagerRequestService 的 liveCtx 作为第 3 参数传给 generateSummary');
    assert.equal(syncRes.syncOutcome, 'synced');
    assert.equal(syncRes.syncCompleted, 3);
    assert.deepEqual(JSON.parse(JSON.stringify(syncRes.coexistBackdrops)), { total: 3, ready: 3, pending: 0 });
    assert.equal(syncBtn.textContent, '✓ 协同共存就绪（保留大总结）', '生成完成后按钮必须立刻翻转成已就绪，不再持续提醒！');
});

test('11. 回归修复：真实模型脏 JSON（思考块/未转义引号/snake_case/长私密段）稳定解析，且无关陈旧底稿不卡住 pending', async () => {
    const { parseCoexistSplitResponse } = await import('../coexist_backdrop.js');
    const graph = new LongTermEpistemicGraph();
    graph.ensureNpc('沈星', { name: '沈星' });

    const longPrivate = '沈星在密室里逐页核对旧账并悄悄写下密令，'.repeat(25) + '全程无人知晓。';
    const chat = [
        { is_user: true, name: '林舟', mes: '查账', extra: {} },
        { is_user: false, name: '旁白', mes: '北境下雪。' + longPrivate, extra: {} },
        { is_user: true, name: '林舟', mes: '纯风景', extra: {} },
        { is_user: false, name: '旁白', mes: '雪停了。', extra: {} }
    ];
    const ctx = { chatId: 'coexist-messy-json', chat, chatMetadata: {} };
    const book = archiveChat(ctx, chat, [
        { batch: 'b1', floors: [0, 1], content: '北境下雪。' + longPrivate },
        { batch: 'b2', floors: [2, 3], content: '雪停了。' }
    ]);
    await graph.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星'], floorStamp: floorStamp(chat[1]), coverageComplete: true },
        facts: [{ id: 'f_acc', content: '沈星核对旧账并悄悄写下密令。', isSecret: true, entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_acc', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    const sources = bookSources(BOOK, book, chat);
    const messyReply = [
        '<think>先分析哪句是宏观背景，哪句是私密细节。</think>',
        '```json',
        `{"clean": false, "public_backdrop": "北境下雪，人们称这场雪为"白灾"。", "gated_details": [{"text": "${longPrivate}", "fact_ids": ["f_acc"], "secret": true}, "沈星独自留存了备用印章。"]}`,
        '```'
    ].join('\n');

    const rec = parseCoexistSplitResponse(messyReply, sources[0], graph, { model: 'real-llm' });
    assert.ok(rec, '带思考标签、代码块、未转义内引号、snake_case 与长私密句的真实模型回包应成功解析');
    assert.ok(rec.publicBackdrop.includes('白灾'));
    assert.equal(rec.gatedDetails.length, 2);
    assert.deepEqual(rec.gatedDetails[0].factIds, ['f_acc']);
    assert.equal(rec.gatedDetails[1].text, '沈星独自留存了备用印章。');

    // 第 2 条（"雪停了。"）短于 6 字符不需要拆分，即使旧缓存 digest 不一致也不得卡住 backdropPending！
    graph.coexistBackdrops.set(sources[0].key, rec);
    graph.coexistBackdrops.set(sources[1].key, {
        key: sources[1].key,
        sourceStamp: 'stale_ignored',
        factsDigest: 'old_digest',
        clean: true,
        publicBackdrop: '雪停了。',
        gatedDetails: [],
        updatedAt: Date.now()
    });
    const rep = inspectTransamArchive(ctx, BOOK, book, graph, { requireKnowledge: true });
    assert.deepEqual(rep.coexistBackdrops, { total: 1, ready: 1, pending: 0 }, '无需拆分的条目不应被计入 backdropPending');
});

test('12. 回归修复：底稿生成真失败时绝不静默吞错，明确暴露错误并把未配完的连接档降级为本地脱敏提示', async () => {
    const chat = [
        { is_user: true, name: '林舟', mes: '试探', extra: {} },
        { is_user: false, name: '旁白', mes: '北境下雪。沈星悄悄藏起铜钥匙。', extra: {} }
    ];
    const h = await bootHarness({ chatId: 'coexist-error-surface', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, panel } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        transamArchivePolicy: 'coexist',
        coexistApiRefine: true,
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: { mode: 'openai-compatible', model: 'analysis-bad', baseUrl: 'https://bad.invalid/v1' },
        analysisApi: { mode: 'inherit' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
    graph.ensureNpc('沈星', { name: '沈星' });
    await graph.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['沈星'], floorStamp: floorStamp(chat[1]), swipe: 0, userStamp: floorStamp(chat[0]), userSwipe: 0, coverageComplete: true },
        facts: [{ id: 'f_k', content: '沈星悄悄藏起铜钥匙。', isSecret: true, entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_k', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    archiveChat(ctx, chat, [{ batch: 'b_err', floors: [0, 1], content: '北境下雪。沈星悄悄藏起铜钥匙。' }]);

    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary() {
            throw new Error('HTTP 401: 无效的 API Key');
        }
    });

    await actions.inspectTransam();
    const res = await actions.syncTransam();
    assert.equal(res.syncOutcome, 'backdrop_failed', '全部失败时必须返回 backdrop_failed 而非伪装成 already_covered');
    assert.match(res.coexistBackdropResult.lastError, /401|无效的 API Key/);
    assert.match(actions.getState().inspector.transam.coexistLastError, /401|无效的 API Key/, '错误原因必须暴露到 inspector.transam.coexistLastError');
    const pillsText = panel.querySelector('[data-state="overviewTaPills"]')?.textContent || '';
    const todosText = panel.querySelector('[data-state="overviewTodos"]')?.textContent || '';
    assert.match(pillsText, /底稿异常.*401|无效的 API Key/, '概览状态胶囊必须显示失败原因');
    assert.match(todosText, /精细宏观底稿上次生成失败.*401/, '概览待办列表必须显示失败原因');

    // 当连接档未填完整（profileId 为空）时，UI 按钮应直接显示就绪（本地脱敏兜底），不再显示「生成 N 条精细宏观底稿」诱使用户空点
    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        summaryApi: { mode: 'profile', profileId: '' },
        analysisApi: { mode: 'inherit' }
    });
    await actions.inspectTransam();
    const syncBtn = panel.querySelector('[data-tabpanel="overview"] [data-action="syncTransam"]');
    assert.equal(syncBtn.textContent, '✓ 协同共存就绪（保留大总结）', '连接档未选完整时不应提示去生成精细底稿');
});

test('13. 回归修复：自定义端点（openai-compatible）+ 复用建图连接时继承思考/流式/输出上限、不硬限2048、解包items/result信封并记录失败诊断日志', async () => {
    const chat = [
        { is_user: true, name: '林舟', mes: '第一段。', extra: {} },
        { is_user: false, name: '旁白', mes: '北境下雪。沈星暗中藏起钥匙。', extra: {} },
        { is_user: true, name: '林舟', mes: '第二段。', extra: {} },
        { is_user: false, name: '旁白', mes: '港口戒严。沈星悄悄烧毁密信。', extra: {} }
    ];
    const h = await bootHarness({ chatId: 'coexist-custom-endpoint-inherit', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, panel } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};

    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        transamArchivePolicy: 'coexist',
        coexistApiRefine: true,
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: {
            mode: 'openai-compatible',
            baseUrl: 'https://custom.proxy.invalid/v1',
            model: 'gemini-2.5-flash',
            disableThinking: true,
            stream: true,
            maxOutputTokens: 8192,
            twinTailMode: 'direct'
        },
        analysisApi: { mode: 'inherit' }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
    graph.ensureNpc('沈星', { name: '沈星' });

    for (const [fl, id, content] of [
        [1, 'f_c1', '沈星暗中藏起钥匙。'],
        [3, 'f_c2', '沈星悄悄烧毁密信。']
    ]) {
        await graph.ingestEvent({
            event: {
                id: `evt_msg_${fl}`,
                messageId: fl,
                participants: ['沈星'],
                floorStamp: floorStamp(chat[fl]),
                swipe: 0,
                userStamp: floorStamp(chat[fl - 1]),
                userSwipe: 0,
                reviewPending: true,
                coverageComplete: false
            },
            facts: [{ id, content, isSecret: true, entities: ['沈星'] }],
            epistemicGrants: [{ npcId: '沈星', factId: id, sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
    }
    archiveChat(ctx, chat, [
        { batch: 'b_c1', floors: [0, 1], content: '北境下雪。沈星暗中藏起钥匙。' },
        { batch: 'b_c2', floors: [2, 3], content: '港口戒严。沈星悄悄烧毁密信。' }
    ]);

    const seen = [];
    let callIdx = 0;
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(cfg, req) {
            seen.push({
                mode: cfg.mode,
                model: cfg.model,
                disableThinking: cfg.disableThinking,
                stream: cfg.stream,
                maxOutputTokens: cfg.maxOutputTokens,
                twinTailMode: cfg.twinTailMode,
                responseLength: req.responseLength
            });
            callIdx++;
            if (callIdx === 1) {
                // 模拟双马尾 / 模型套了一层 items 信封 + clean 字符串 "true"
                return JSON.stringify({ items: [{ clean: 'true' }] });
            }
            // 模拟套了一层 result 信封 + 单对象 gated_details + detail 别名
            return JSON.stringify({
                result: {
                    clean: false,
                    public_backdrop: '港口戒严。',
                    gated_details: { detail: '沈星悄悄烧毁密信。', fact_id: 'f_c2', secret: true }
                }
            });
        }
    });

    await actions.inspectTransam();
    const res = await actions.syncTransam();
    assert.equal(res.syncOutcome, 'synced');
    assert.equal(res.syncCompleted, 2);
    assert.equal(seen.length, 2);
    for (const c of seen) {
        assert.equal(c.mode, 'openai-compatible');
        assert.equal(c.disableThinking, true, '复用建图连接时必须继承 summaryApi 的关闭思考设置');
        assert.equal(c.stream, true, '复用建图连接时必须继承 summaryApi 的流式传输设置');
        assert.equal(c.maxOutputTokens, 8192, '复用建图连接时必须继承 summaryApi 的最大输出上限');
        assert.equal(c.twinTailMode, 'direct', '复用建图连接时必须继承 summaryApi 的双马尾模式');
        assert.equal(c.responseLength, undefined, '不得用硬编码 2048 截断思考/自定义模型输出');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(res.coexistBackdrops)), { total: 2, ready: 2, pending: 0 });
    assert.equal(panel.querySelector('[data-tabpanel="overview"] [data-action="syncTransam"]').textContent, '✓ 协同共存就绪（保留大总结）');

    // 验证当自定义端点返回非 JSON 时，traceApiCall 会写入 api_failed 诊断日志并展示精确原因
    graph.coexistBackdrops.clear();
    Object.assign(host, {
        async generateSummary() {
            return '抱歉，我无法按要求输出。';
        }
    });
    const badRes = await actions.refreshCoexistBackdrops({ force: true });
    assert.equal(badRes.coexistBackdropResult.failed, 2);
    assert.match(badRes.coexistBackdropResult.lastError, /未返回合法 JSON 对象/);
    const opLogs = actions.getLogs?.()?.entries || [];
    assert.ok(opLogs.some(op => op.opType === 'api_failed' && op.title === '协同底稿脱敏'), '解析失败必须写入操作记录 api_failed 诊断日志');
});

test('14. 回归与可视化：独立自定义 analysisApi 端点生成底稿后，总览页直接展示本次执行结果、逐条纯净宏观底稿、受控私密子句与三红原文对照', async () => {
    const chat = [
        { is_user: true, name: '林舟', mes: '北境来信', extra: {} },
        { is_user: false, name: '旁白', mes: '北境下雪导致封城。沈星暗中藏起紫铜印信。', extra: {} },
        { is_user: true, name: '林舟', mes: '港口巡查', extra: {} },
        { is_user: false, name: '旁白', mes: '港口宣布宵禁三天。沈星悄悄烧毁密信。', extra: {} }
    ];
    const h = await bootHarness({ chatId: 'coexist-dedicated-analysis-ui', bookName: BOOK, withBridge: true, chat });
    const { ctx, graph, wandActions: actions, idxSandbox: host, panel } = h;
    ctx.name1 = '林舟';
    ctx.saveMetadata = async () => {};

    Object.assign(host.extension_settings['st-epistemic-graph-rag'], {
        realtimeBuildMode: 'inline',
        transamArchivePolicy: 'coexist',
        coexistApiRefine: true,
        autoHideCoveredFloors: false,
        autoSeedProfileFromLore: false,
        summaryApi: {
            mode: 'openai-compatible',
            baseUrl: 'https://build.custom.invalid/v1',
            model: 'build-model-only'
        },
        analysisApi: {
            mode: 'openai-compatible',
            baseUrl: 'https://analysis.custom.invalid/v1',
            model: 'dedicated-analysis-model',
            disableThinking: true,
            stream: true
        }
    });
    graph.bindPersona({ chatId: ctx.chatId, name1: '林舟', chat }, { refresh: true });
    graph.ensureNpc('沈星', { name: '沈星' });
    graph.ensureNpc('陈岚', { name: '陈岚' });

    for (const [fl, id, content] of [
        [1, 'f_seal1', '沈星暗中藏起紫铜印信。'],
        [3, 'f_burn2', '沈星悄悄烧毁密信。']
    ]) {
        await graph.ingestEvent({
            event: {
                id: `evt_msg_${fl}`,
                messageId: fl,
                participants: ['沈星', '陈岚'],
                floorStamp: floorStamp(chat[fl]),
                swipe: 0,
                userStamp: floorStamp(chat[fl - 1]),
                userSwipe: 0,
                coverageComplete: true
            },
            facts: [{ id, content, isSecret: true, entities: ['沈星'] }],
            epistemicGrants: [{ npcId: '沈星', factId: id, sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
    }
    archiveChat(ctx, chat, [
        { batch: 'b_d1', floors: [0, 1], content: '北境下雪导致封城。沈星暗中藏起紫铜印信。' },
        { batch: 'b_d2', floors: [2, 3], content: '港口宣布宵禁三天。沈星悄悄烧毁密信。' }
    ]);

    const routed = [];
    Object.assign(host, {
        LongTermEpistemicGraph,
        structuredClone,
        async generateSummary(cfg, req) {
            routed.push({ kind: req.kind, model: cfg.model, baseUrl: cfg.baseUrl, stream: cfg.stream, disableThinking: cfg.disableThinking });
            if (routed.length === 1) {
                return JSON.stringify({
                    clean: false,
                    publicBackdrop: '北境下雪导致封城。',
                    gatedDetails: [{ text: '沈星暗中藏起紫铜印信。', factIds: ['f_seal1'], secret: true }]
                });
            }
            return JSON.stringify({
                clean: false,
                publicBackdrop: '港口宣布宵禁三天。',
                gatedDetails: [{ text: '沈星悄悄烧毁密信。', factIds: ['f_burn2'], secret: true }]
            });
        }
    });

    await actions.inspectTransam();
    const res = await actions.syncTransam();
    assert.equal(res.syncOutcome, 'synced');
    assert.equal(routed.length, 2);
    assert.ok(routed.every(r => r.kind === 'analysis' && r.model === 'dedicated-analysis-model' && r.baseUrl === 'https://analysis.custom.invalid/v1'), '必须严格走独立配置的 analysisApi 自定义端点');

    // 验证总览页「最近执行结果」卡片直接呈现明细
    const lastBox = panel.querySelector('[data-state="overviewTaLastResult"]');
    assert.equal(lastBox.hidden, false, '同步完成后必须展示本次结果卡片');
    assert.match(lastBox.textContent, /已生成 2 条精细宏观底稿/);
    assert.match(lastBox.textContent, /dedicated-analysis-model/);
    assert.match(lastBox.textContent, /已脱敏.*#0–#1.*剥离 1 条受控私密子句/);
    assert.match(lastBox.textContent, /已脱敏.*#2–#3.*剥离 1 条受控私密子句/);

    // 验证总览页「精细宏观底稿明细」查看器展示纯净底稿、受控私密子句、factId 与三红原文对照
    const bdWrap = panel.querySelector('[data-state="overviewTaBackdrops"]');
    assert.equal(bdWrap.hidden, false, '协同共存模式下必须展示精细宏观底稿明细查看器');
    assert.match(bdWrap.querySelector('[data-state="overviewTaBackdropsTitle"]').textContent, /已就绪 2\/2/);
    const cards = bdWrap.querySelectorAll('.egm-ta-bd-card');
    assert.equal(cards.length, 2, '应逐条渲染全部 2 条宏观底稿卡片');
    assert.match(cards[0].textContent, /北境下雪导致封城。/);
    assert.match(cards[0].textContent, /f_seal1/);
    assert.match(cards[0].textContent, /沈星暗中藏起紫铜印信。/);
    assert.match(cards[0].textContent, /查看三红原总结对照/);
    assert.match(cards[1].textContent, /港口宣布宵禁三天。/);
    assert.match(cards[1].textContent, /f_burn2/);

    // 收起本次结果卡片后，底层明细查看器依然保留
    actions.dismissLastTransamResult();
    assert.equal(panel.querySelector('[data-state="overviewTaLastResult"]').hidden, true);
    assert.equal(panel.querySelector('[data-state="overviewTaBackdrops"]').hidden, false);
});






