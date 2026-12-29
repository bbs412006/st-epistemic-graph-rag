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

