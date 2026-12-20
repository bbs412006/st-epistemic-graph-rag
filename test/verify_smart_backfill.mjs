import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as backfill from '../backfill.js';
import * as npc from '../npc_repair.js';
import { auditMemory } from '../memory_audit.js';
import * as ghost from '../ghost_hide.js';
import * as backend from '../backend_sync.js';
import * as provider from '../provider_api.js';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

// Exercise the real wand actions, including the read/validate/commit loop. The only
// extraction "response" is a literal quote from the current batch of test rows.
const script = new vm.Script(runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, ''), { filename: 'index.js' });
const quote = i => '阿宁在第' + i + '站取走信封。';
const floors = n => Array.from({ length: n }, (_, i) => i);
const row = i => ({ name: '旁白', is_user: false, extra: {},
    mes: '<ta_zh>' + quote(i) + '</ta_zh><ta_record>站台有动静。</ta_record>' });
const meta = 'ta_big_summary_v1';

function archive(ctx, indices) {
    const source = indices.map(i => {
        const m = ctx.chat[i];
        m.is_system = true;
        m.extra[meta] = { batch: 'part', floor: i };
        return [i, backfill.floorStamp(m)];
    });
    ctx.chatMetadata[meta] = { book: 'summary', ownerChatId: ctx.chatId };
    const book = { entries: { 1: { content: '阿宁外出。', extra: { [meta]: { batch: 'part', index: 0, source } } } } };
    ctx.loadWorldInfo = async () => book;
}

async function fixture(n, withPreset = true) {
    const chat = floors(n).map(row);
    const settings = {
        enabled: true, recentWindowSize: 16, autoHideCoveredFloors: false, transamWindowOwner: 'auto',
        summaryApi: { mode: 'tavern' }, vectorApi: { mode: 'disabled' },
    };
    const ctx = { chatId: 'scan', chat, chatMetadata: {}, name2: '阿宁', characters: [{ name: '阿宁' }],
        saveMetadata: async () => {}, saveChat: async () => {} };
    let ready, actions;
    const requested = [];
    const empty = new Set();
    const noop = () => {};
    const sandbox = {
        ...backfill, ...npc, ...ghost, ...backend, ...provider, auditMemory, EmbeddingService, LongTermEpistemicGraph,
        getContext: () => ctx, extension_settings: { 'st-epistemic-graph-rag': settings },
        structuredClone, console: { log: noop, warn: noop, error: console.error }, URL, Map, Set, JSON, Math, Number,
        Array, String, Boolean, Promise, RegExp, Object, Error, setTimeout: () => 0, clearTimeout: noop,
        document: { getElementById: () => null, querySelector: () => null },
        jQuery(arg) {
            if (typeof arg === 'function') { ready = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; },
                attr() { return this; }, prop() { return false; } };
        },
        GraphStorage: class {
            async loadGraph() { return null; }
            async loadGraphByMeta() { return null; }
            async saveGraph() {}
            async saveGraphWithUid() {}
            async deleteGraph() {}
        },
        mountMemoryWand: api => { actions = api; return true; }, refreshMemoryPanel: noop,
        openMemoryCenter: () => true, ensureDisplayHideRegex: () => false,
        eventSource: { on: noop }, event_types: { CHAT_CHANGED: 'chat_changed' },
        extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt: noop, saveSettings: noop, saveSettingsDebounced: noop,
        async generateSummary(_, { prompt }) {
            if (ctx.extract) return JSON.stringify(ctx.extract(prompt));
            const sources = prompt.split(/\nSOURCE \d+\n/).slice(1);
            assert.ok(sources.length);
            return JSON.stringify({ items: sources.map((text, source) => {
                const content = text.match(/阿宁在第\d+站取走信封。|阿宁外出。/)?.[0];
                assert.ok(content, '回填必须使用可核对正文');
                requested.push(content);
                assert.ok(requested.length <= n, '同一任务不得反复提取空回执');
                const id = 'fact' + source;
                return { source, participants: ['阿宁'],
                    facts: empty.has(content) ? [] : [{ id, content, quote: content }],
                    grants: empty.has(content) ? [] : [{ npcId: '阿宁', factId: id, sourceType: 'ACTOR', quote: content }] };
            }) });
        },
    };
    if (withPreset) {
        sandbox.__taBridge__ = { v: 1, getSnapshot: () => ({ presetVersion: '1.5.0.9', historyFloors: 5,
            modules: { historyWindow: true }, capabilities: { floorAnnotation: true } }) };
        sandbox.document[Symbol.for('transam.history.window')] = {
            recentWindowStart: count => Math.floor(Math.max(0, count - 5) / 5) * 5,
        };
    }
    vm.createContext(sandbox);
    Object.assign(sandbox,runtimeModules);
    script.runInContext(sandbox);
    await ready;
    const graph = vm.runInContext('graph', sandbox);
    return {
        ctx, graph, settings, empty, actions, requested,
        pending: vm.runInContext('buildState.silentExtractJobs', sandbox),
        reload: () => vm.runInContext('syncCurrentChatGraph()', sandbox),
        async preview(planned, covered) {
            const plan = await actions.previewBackfill();
            assert.deepEqual([...plan.plannedFloors], planned);
            assert.deepEqual([...plan.coveredFloors], covered);
            assert.equal(requested.length, 0, '预览不能调用提取接口');
            return plan;
        },
        async run(expected, mode = 'gap') {
            const result = await actions.start(mode);
            assert.equal(result?.succeeded, true);
            assert.deepEqual(requested.splice(0), expected, '实际送出的楼层与预览应一致');
            return result;
        },
        verify(indices, stations = indices) {
            assert.deepEqual([...graph.facts.values()].map(f => f.content).sort(), stations.map(quote).sort());
            assert.deepEqual([...graph.coveredFloors.keys()].sort((a, b) => a - b), indices);
        },
    };
}

test('智能补缺按实际角色排除用户输入，改变近期正文窗口不重提或删除', async () => {
    const env = await fixture(20);
    for (let i = 0; i < 20; i += 2) env.ctx.chat[i] = { name: '阿宁', is_user: true, mes: quote(i), extra: {} };
    const before = structuredClone(env.ctx.chat);
    const all = floors(20).filter(i => i % 2);
    const plan = await env.preview(all, []);
    assert.deepEqual([...plan.userFloors], floors(20).filter(i => !(i % 2)));
    assert.deepEqual([...plan.emptyFloors], []);
    await env.run(all.map(quote));
    env.verify(all);
    for (const size of [4, 16]) {
        env.settings.recentWindowSize = size;
        await env.preview([], all);
        await env.run([]);
        env.verify(all);
    }
    assert.deepEqual(env.ctx.chat, before);
});

test('单独启用哈啰时，短聊天也能完整补缺，并能单独补新楼', async () => {
    const env = await fixture(10, false);
    await env.preview(floors(10), []);
    await env.run(floors(10).map(quote));
    env.ctx.chat.push(row(10));
    await env.preview([10], floors(10));
    await env.run([quote(10)]);
    env.verify(floors(11));
});

test('跳过实时建图已核验的玩家和回复，只留楼号标记的楼层仍属缺口', async () => {
    const env = await fixture(3);
    const { graph, ctx: { chat } } = env;
    chat[0] = { name: '阿宁', is_user: true, mes: quote(0), extra: {} };
    const stamps = chat.map(backfill.floorStamp);
    await graph.ingestEvent({
        event: { id: 'evt_msg_1', messageId: 1, participants: ['阿宁'], floorStamp: stamps[1],
            userStamp: stamps[0], coveredPairFloors: [0, 1], coverageComplete: true },
        facts: [{ id: 'live', content: quote(1) }],
        epistemicGrants: [{ npcId: '阿宁', factId: 'live', sourceType: 'ACTOR', learnedAtMsg: 1 }],
    }, { skipEmbedding: true });
    stamps.forEach((stamp, i) => graph.coveredFloors.set(i, stamp));
    await env.preview([2], [0, 1]);
    await env.run([quote(2)]);
    assert.equal(graph.facts.get('live')?.content, quote(1));
    assert.equal(graph.facts.size, 2);
    await env.preview([], [0, 1, 2]);
});

test('单条空回执不计为覆盖，仅在下一次任务重试，不重复提取同批有效楼', async () => {
    const env = await fixture(3);
    env.empty.add(quote(0));
    const result = await env.run(floors(3).map(quote));
    assert.equal(result.completed, 2);
    assert.equal(result.emptyCount, 1);
    assert.equal(result.remainingSources, 1);
    env.verify([1, 2]);
    await env.preview([0], [1, 2]);
    env.empty.clear();
    await env.run([quote(0)]);
    env.verify([0, 1, 2]);
    await env.preview([], [0, 1, 2]);
});

test('有旧的成功回执但已无有效知情边，只补缺失授权的楼', async () => {
    const env = await fixture(2);
    await env.run([quote(0), quote(1)]);
    const fact = [...env.graph.facts.values()].find(f => f.content === quote(1));
    assert.ok(env.graph.knowledgeEdges.get('阿宁').delete(fact.id));
    await env.preview([1], [0]);
    await env.run([quote(1)]);
    env.verify([0, 1]);
    await env.preview([], [0, 1]);
});

test('按原文补折叠、哈啰隐藏及有效归档楼，跳过普通手动隐藏', async () => {
    const env = await fixture(5);
    const chat = env.ctx.chat;
    const original = chat[1].mes;
    chat[1].mes = '站台有动静。';
    chat[1].extra.transam_history_window = { compact: chat[1].mes, original };
    chat[2].is_system = true;
    chat[2].extra.epistemic_graph_hidden = true;
    chat[3].is_system = true;
    archive(env.ctx, [4]);
    const before = structuredClone(chat);
    const visible = [0, 1, 2, 4];
    const plan = await env.preview(visible, []);
    assert.deepEqual([...plan.hiddenFloors], [3]);
    assert.equal(plan.archiveUnits, 0);
    await env.run(visible.map(quote));
    env.verify(visible);
    assert.deepEqual(chat, before, '不能改写折叠正文、解隐藏或改归档标记');
});

test('后台仍持有当前回复和对应玩家原文时，预览与回填都避免重复请求', async () => {
    const env = await fixture(3);
    env.ctx.chat[1].is_user = true;
    env.ctx.chat[1].mes = quote(1);
    env.pending.set('scan:2', {
        chatId: 'scan', floor: 2, swipe: 0, stamp: backfill.floorStamp(env.ctx.chat[2]),
        userStamp: backfill.floorStamp(env.ctx.chat[1]), userSwipe: 0
    });
    const plan = await env.preview([0], []);
    assert.deepEqual([...plan.pendingFloors], [1, 2]);
    await env.run([quote(0)]);
    env.pending.clear();
    await env.preview([2], [0]);
});

test('三红同步和智能补缺共用开局正文，已回填后不重复请求', async () => {
    const env = await fixture(3);
    const { ctx, actions, settings } = env;
    settings.includeTags = 'ta_zh';
    ctx.chat[0].mes = '<think>草稿</think>' + quote(0) + '<ta_graph_delta>控制数据</ta_graph_delta>';
    ctx.chat[1].is_user = true;
    archive(ctx, [0, 1, 2]);
    const opening = actions.previewFloor(0);
    assert.equal(opening.status, 'opening');
    assert.equal(opening.text, quote(0));
    assert.equal(actions.previewFloor(2).status, 'matched');
    const plan = await env.preview([0, 2], []);
    assert.deepEqual([...plan.emptyFloors], []);
    const report = await actions.syncTransam();
    assert.equal(report.syncOutcome, 'synced');
    assert.deepEqual(env.requested.splice(0), [quote(0), quote(2)]);
    assert.equal(actions.getState().skipSummary, '');
    await env.preview([], [0, 2]);
    await env.run([]);
    assert.equal((await actions.syncTransam()).syncOutcome, 'already_covered');
    assert.deepEqual(env.requested, []);
    env.verify([0, 2]);
});

test('三红大总结混合归档回填无标签开场白，重叠引用只算一次，用户楼不发请求', async () => {
    const env = await fixture(4);
    const {ctx, actions, settings} = env;
    settings.includeTags = 'ta_zh';
    ctx.chat[0].mes = quote(0) + '<ta_record>不回填小总结。</ta_record>';
    ctx.chat[3].mes = '普通楼没有正文标签';
    ctx.chat[1] = {name:'林舟',is_user:true,mes:'用户说的话',extra:{}};
    archive(ctx, [0,1,2,3]);
    const book = await ctx.loadWorldInfo();
    book.entries[2] = structuredClone(book.entries[1]);
    book.entries[2].extra[meta].index = 1;
    const plan = await env.preview([0,2], []);
    assert.deepEqual([...plan.userFloors],[1]);
    assert.deepEqual([...plan.emptyFloors],[3]);
    const report = await actions.syncTransam();
    assert.deepEqual(env.requested.splice(0),[quote(0),quote(2)]);
    assert.deepEqual([...report.gapFloors],[3]);
    assert.equal(actions.getState().skipSummary,'1 条助手消息未命中正文包含规则（#3）');
    assert.doesNotMatch(actions.getState().progress,/未命中正文包含规则/,'回填状态卡只显示一次跳过提示');
    assert.equal(actions.getState().diagnostics.skippedFloors.length,1);
    assert.equal(env.graph.coveredFloors.has(1),false);
    await env.run([], 'transam_gaps');
    assert.equal(actions.getState().skipSummary,'1 条助手消息未命中正文包含规则（#3）');
    ctx.chat[3].mes = row(3).mes;
    archive(ctx,[0,1,2,3]);
    assert.equal((await actions.syncTransam()).syncOutcome,'synced');
    assert.deepEqual(env.requested.splice(0),[quote(3)]);
    assert.equal(actions.getState().skipSummary,'');
    assert.equal((await actions.syncTransam()).syncOutcome,'already_covered');
    assert.equal(env.requested.length,0);
});

test('归档仅含用户楼时不产生补缺、空楼或虚假覆盖，也不删除原始摘要', async () => {
    const env=await fixture(2);
    const {ctx,actions,graph}=env;
    ctx.chat.forEach(m => {m.is_user=true});
    archive(ctx,[0,1]);
    const plan = await env.preview([],[]);
    assert.deepEqual([...plan.userFloors],[0,1]);
    assert.deepEqual([...plan.emptyFloors],[]);
    assert.equal(plan.archiveUnits,0);
    await env.run([]);
    const report=await actions.syncTransam();
    assert.equal(report.syncOutcome,'input_only');
    assert.equal(report.converted,0);
    assert.equal(report.pending,0);
    assert.deepEqual([...report.gapFloors],[]);
    assert.deepEqual(env.requested,[]);
    assert.equal(graph.coveredFloors.size,0);
    const data={type:'normal',messages:[{role:'system',content:'[TRANS-AM CHAT EVENT ARCHIVE]\nSUMMARY\n\n阿宁外出。'}]};
    await backfill.filterConvertedArchive(data,ctx,graph);
    assert.ok(data.messages[0].content.includes('阿宁外出。'));
});

test('用户输入只作归档核验依据，不触发整段回退，真实助手第 1 楼仍应检查', async () => {
    const env=await fixture(4);
    const {ctx,actions,settings}=env;
    settings.includeTags='ta_zh';
    for(const i of [0,2,3])ctx.chat[i].is_user=true;
    ctx.chat[1].mes='助手缺少正文标签';
    archive(ctx,[0,1,2,3]);
    await env.run([], 'transam_gaps');
    assert.equal(actions.getState().skipSummary,'1 条助手消息未命中正文包含规则（#1）');
    ctx.chat[1].mes=row(1).mes;
    archive(ctx,[0,1,2,3]);
    const plan=await env.preview([1],[]);
    assert.equal(plan.archiveUnits,0);
    await env.run([quote(1)]);
    await env.run([], 'transam_gaps');
    const book=await ctx.loadWorldInfo();
    assert.equal(backfill.bookSources('summary',book,ctx.chat).length,1);
    ctx.chat[2].mes='改写了用户原文';
    assert.equal(backfill.bookSources('summary',book,ctx.chat).length,0);
});

test('手动隐藏优先于插件隐藏标记，兼容备选回复中的手动标记', async () => {
    const env = await fixture(3);
    const { chat } = env.ctx;
    Object.assign(chat[0], { is_hidden: true });
    chat[1].is_system = true;
    chat[1].extra.epistemic_graph_hidden = true;
    chat[1].swipe_info = [{ extra: { manually_hidden: true } }];
    archive(env.ctx, [2]);
    chat[2].extra.hidden_by_user = true;
    const plan = await env.preview([], []);
    assert.deepEqual([...plan.hiddenFloors], [0, 1, 2]);
    await env.run([]);
    await env.run([], 'book');
});

test('当前折叠备份丢失只代表无法核验，不能据此删除或重写已提取的原文事实', async () => {
    const env = await fixture(1);
    await env.run([quote(0)]);
    const msg = env.ctx.chat[0];
    const original = msg.mes;
    msg.mes = '临时折叠';
    msg.swipe_info = [{extra: {transam_history_window: {compact: msg.mes}}}];
    const plan = await env.preview([], []);
    assert.deepEqual([...plan.staleFloors], []);
    assert.deepEqual([...plan.emptyFloors], [0]);
    await env.run([]);
    assert.equal(env.graph.facts.size, 1);
    msg.swipe_info[0].extra.transam_history_window.original = original;
    await env.preview([], [0]);
    await env.run([]);
    env.verify([0]);
});

test('三红缺口同步已提取的两楼不能被同一归档的一句摘要替换', async () => {
    const env = await fixture(2);
    archive(env.ctx, [0, 1]);
    await env.run([quote(0), quote(1)], 'transam_gaps');
    env.verify([0, 1]);
    await env.preview([], [0, 1]);
    await env.run([]);
    env.verify([0, 1]);
});

test('世界书归档从两个分片缩短到一个时，撤掉不再存在的末段及其知情授权', async () => {
    const env = await fixture(2);
    archive(env.ctx, [0, 1]);
    const book = await env.ctx.loadWorldInfo('summary');
    const original = book.entries[1].content;
    book.entries[1].content = original.padEnd(6000, '风') + quote(99);
    await env.run([original, quote(99)], 'book');
    const removed = [...env.graph.facts.values()].find(f => f.content === quote(99));
    assert.ok(removed && env.graph.knowledgeEdges.get('阿宁').has(removed.id));
    book.entries[1].content = original;
    await env.run([original], 'book');
    assert.equal(env.graph.events.has(removed.eventId), false);
    assert.equal(env.graph.knowledgeEdges.get('阿宁').has(removed.id), false);
    assert.deepEqual([...env.graph.facts.values()].map(f => f.content), [original]);
    assert.equal(backfill.inspectTransamArchive(env.ctx, 'summary', book, env.graph).stale, 0);
    await env.run([], 'book');
});

test('三红归档原文改写后即使新提取为空，也要撤掉旧事实并保留其他楼', async () => {
    const env = await fixture(2);
    archive(env.ctx, [0, 1]);
    await env.run([quote(0), quote(1)], 'transam_gaps');
    const old = [...env.graph.facts.values()].find(f => f.content === quote(1));
    env.ctx.chat[1].mes = row(8).mes;
    archive(env.ctx, [0, 1]);
    env.empty.add(quote(8));
    await env.run([quote(8), '阿宁外出。'], 'transam_gaps');
    assert.equal(env.graph.facts.has(old.id), false);
    assert.equal(env.graph.knowledgeEdges.get('阿宁').has(old.id), false);
    assert.deepEqual([...env.graph.facts.values()].map(f => f.content).sort(), [quote(0), '阿宁外出。'].sort());
    await env.preview([1], [0]);
    env.empty.clear();
    await env.run([quote(8)], 'transam_gaps');
    await env.preview([], [0, 1]);
});

test('旧楼只剩 ta_record 且世界书来源可核实时，智能补缺回退到对应摘要', async () => {
    const env = await fixture(2);
    env.ctx.chat[1].mes = '<ta_record>阿宁外出。</ta_record>';
    archive(env.ctx, [1]);
    const plan = await env.preview([0, 1], []);
    assert.equal(plan.archiveUnits, 1);
    await env.run([quote(0), '阿宁外出。']);
    await env.run([]);
    assert.deepEqual([...env.graph.facts.values()].map(f => f.content).sort(), [quote(0), '阿宁外出。'].sort());
    assert.deepEqual([...env.graph.coveredFloors.keys()], [0], '摘要不作为原文逐楼覆盖的凭据');
});

test('回填保存后静默删楼并立即重载，按存档指纹恢复其余楼位且不重复提取', async () => {
    const env = await fixture(4);
    await env.run(floors(4).map(quote));
    env.ctx.chat.splice(1, 1);
    await env.reload();
    env.verify([0, 1, 2], [0, 2, 3]);
    for (const fact of env.graph.facts.values()) {
        assert.ok(env.ctx.chat[fact.messageId].mes.includes(fact.content), '回填事实仍指向原文');
    }
    await env.preview([], [0, 1, 2]);
    await env.run([]);
    env.verify([0, 1, 2], [0, 2, 3]);
});

test('混合归档缺一楼原文时，智能补缺和三红同步均不能用整段摘要绕过用户正文筛选', async () => {
    const env = await fixture(3);
    const { ctx } = env;
    // Floor 0 is intentionally filtered, floor 1 has lost its original, and
    // floor 2 still has an allowed passage. One summary spans all three.
    ctx.chat[1].mes = '仅存压缩摘要。';
    ctx.chat[1].extra.transam_history_window = { compact: ctx.chat[1].mes };
    ctx.chat[2].mes = '<story>' + quote(2) + '</story>';
    archive(ctx, [0, 1, 2]);
    const book = await ctx.loadWorldInfo('summary');
    const unfiltered = backfill.planSources(ctx, 'summary', book, false, { rawFirst: true });
    assert.ok(unfiltered.some(s => s.book === 'summary'), '对照组应有可回退的有效归档');
    env.settings.includeTags = 'story';
    env.settings.excludeTags = 'ta_zh';
    const plan = await env.preview([2], []);
    assert.equal(plan.archiveUnits, 0);
    await env.run([quote(2)]);
    await env.run([], 'transam_gaps');
    env.verify([2]);
    await env.preview([], [2]);
});

test('正文过滤暂时未命中时不得删除有效回填，恢复过滤器后不重提', async () => {
    const env = await fixture(2);
    await env.run([quote(0), quote(1)]);
    env.settings.includeTags = 'story';
    await env.run([]);
    env.verify([0, 1]);
    env.settings.includeTags = '';
    await env.preview([], [0, 1]);
    await env.run([]);
    env.verify([0, 1]);
});

test('同一楼改为另一段正文筛选后即使返回空也保留旧段落，切回可复用', async () => {
    const env = await fixture(1);
    env.ctx.chat[0].mes += '<story>' + quote(9) + '</story>';
    env.settings.includeTags = 'ta_zh';
    await env.run([quote(0)]);
    const [first] = env.graph.facts.values();
    env.settings.includeTags = 'story';
    env.empty.add(quote(9));
    await env.preview([0], []);
    await env.run([quote(9)]);
    assert.equal(env.graph.facts.get(first.id)?.content, quote(0));
    env.settings.includeTags = 'ta_zh';
    await env.preview([], [0]);
    await env.run([]);
    assert.equal(env.graph.facts.get(first.id)?.content, quote(0));
});

test('同楼同文的另一条 swipe 仍需重新核对，预览不能同时判定已覆盖', async () => {
    const env = await fixture(2);
    const m = env.ctx.chat[1];
    m.swipes = [m.mes, m.mes];
    m.swipe_id = 0;
    await env.run([quote(0), quote(1)]);
    await env.preview([], [0, 1]);
    m.swipe_id = 1;
    const plan = await env.preview([1], [0]);
    assert.deepEqual([...plan.staleFloors], [1]);
    await env.run([quote(1)]);
    env.verify([0, 1]);
    await env.preview([], [0, 1]);
    await env.run([]);
});

test('编辑原文导致旧事件清退，空回执的来源换回裸键也不能在同一轮重复调用', async () => {
    const env = await fixture(4);
    await env.run(floors(4).map(quote));
    env.ctx.chat[2].mes = row(7).mes;
    env.empty.add(quote(7));
    const plan = await env.preview([2], [0, 1, 3]);
    assert.deepEqual([...plan.staleFloors], [2]);
    await env.run([quote(7)]);
    env.verify([0, 1, 3]);
    env.empty.clear();
    await env.preview([2], [0, 1, 3]);
    await env.run([quote(7)]);
    env.verify(floors(4), [0, 1, 7, 3]);
});

test('删除前楼后复用平移的回填，新增尾楼不覆写原来同编号的事件', async () => {
    const env = await fixture(4);
    const { graph, ctx } = env;
    await env.run(floors(4).map(quote));
    const keep = [...graph.facts.values()].filter(f => f.content !== quote(1));
    ctx.chat.splice(1, 1);
    await env.preview([], [0, 1, 2]);
    assert.equal(graph.facts.size, 4, '预览不应直接写入未通知的删楼结果');
    await env.run([]);
    env.verify([0, 1, 2], [0, 2, 3]);
    ctx.chat.push(row(9));
    await env.preview([3], [0, 1, 2]);
    await env.run([quote(9)]);
    env.verify([0, 1, 2, 3], [0, 2, 3, 9]);
    for (const { id, content, eventId } of keep) {
        assert.equal(graph.facts.get(id)?.content, content);
        assert.equal(graph.facts.get(id)?.eventId, eventId);
        assert.ok(graph.knowledgeEdges.get('阿宁').has(id));
    }
    await env.preview([], [0, 1, 2, 3]);
    await env.run([]);
});

function personalResponse(prompt) {
    const { sources } = JSON.parse(prompt.slice(prompt.indexOf('{')));
    return { items: sources.map(({ source, text }) => {
        const content = text.match(/阿宁在第\d+站取走信封。/)[0];
        return { source, memories: [{ content, quote: content, sourceType: 'ACTOR' }] };
    }) };
}

function batchResponse(stations) {
    const facts = stations.map((i, k) => ({ id: 'f' + k, content: quote(i), quote: quote(i) }));
    const grants = facts.map(f => ({ npcId: '阿宁', factId: f.id, quote: f.quote, sourceType: 'ACTOR' }));
    return { items: [{ source: 0, participants: ['阿宁'], facts, grants }] };
}

test('部分成功后重试保留旧事实、精修和手动授权，回执序号不作为事实身份', async () => {
    for (const retry of [[1], [1, 0]]) {
        const { graph, actions, ctx, reload } = await fixture(1);
        ctx.chat[0].mes = '<ta_zh>' + quote(0) + quote(1) + '</ta_zh>';
        ctx.extract = () => batchResponse([0, 7]); // 第二条无原文
        assert.equal((await actions.start('gap')).partialCount, 1);
        const first = [...graph.facts.keys()][0];
        assert.ok((await actions.editFactAndNpcEdge(first, '阿宁', {
            content: '阿宁取信，留作证据。', distortedContent: '我记得信封上有印章。'
        })).changed);
        assert.ok(await actions.grantManualKnowledge('阿辰', first));
        await reload();
        ctx.extract = () => batchResponse(retry);
        assert.equal((await actions.start('gap')).completed, 1);
        assert.equal(graph.facts.size, 2);
        assert.equal(graph.facts.get(first).content, '阿宁取信，留作证据。');
        assert.ok(graph.knowledgeEdges.get('阿辰').get(first).manual);
        assert.equal(graph.knowledgeEdges.get('阿宁').get(first).distortedContent, '我记得信封上有印章。');
    }
});

test('撤销知情跨读档与两种补缺有效，人工恢复授权仍可用', async () => {
    const env = await fixture(1);
    const { actions, graph, ctx } = env;
    await env.run([quote(0)]);
    const [id] = graph.facts.keys();
    assert.ok(await actions.revokeNpcFact('阿宁', id));
    await env.reload();
    await env.run([quote(0)]);
    ctx.extract = personalResponse;
    await actions.repairNpc('阿宁', 'smart');
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.knowledgeEdges.get('阿宁').size, 0);
    assert.ok(await actions.grantManualKnowledge('阿宁', id));
    assert.ok(graph.knowledgeEdges.get('阿宁').has(id));
    assert.ok(!graph.facts.get(id).authorRevoked?.length);
});

test('人物补缺后静默删中楼，读档再全局补缺只保留三个有效原文来源', async () => {
    const env = await fixture(4);
    const { graph, actions, ctx } = env;
    graph.registerNpc('阿宁');
    ctx.extract = personalResponse;
    assert.equal((await actions.repairNpc('阿宁', 'full')).added, 4);
    ctx.chat.splice(1, 1);
    delete ctx.extract;
    await env.reload();
    await env.run([quote(0), quote(2), quote(3)]);
    env.verify([0, 1, 2], [0, 2, 3]);
    assert.equal(graph.knowledgeEdges.get('阿宁').size, 3);
    assert.deepEqual(auditMemory(graph).duplicates, []);
    await env.run([]);
});

test('归档与原文证据同句时仅授予一次，失效摘要不影响独立原文', async () => {
    const env = await fixture(1);
    const { ctx, graph } = env;
    archive(ctx, [0]);
    const book = await ctx.loadWorldInfo();
    book.entries[1].content = quote(0);
    await env.run([quote(0)], 'book');
    await env.run([quote(0)]);
    await env.run([], 'book');
    env.verify([0]);
    assert.deepEqual(auditMemory(graph).duplicates, []);
    const [fact] = graph.facts.values();
    graph.markTransamBatchInvalidated('part', [0]);
    assert.ok(!graph.isFactSourceDeleted(fact));
    assert.equal(backfill.inspectTransamArchive(ctx, 'summary', book, graph).stale, 0);
    await env.run([]);
    graph.invalidateChangedSources(0, 'changed');
    assert.ok(graph.isFactSourceDeleted(fact), '原文本身改动后必须失效');
});

test('人物补缺忽略失效归档，原文恢复后相同事实仍可真正授予', async () => {
    const env = await fixture(1);
    const { ctx, graph, actions } = env;
    archive(ctx, [0]);
    (await ctx.loadWorldInfo()).entries[1].content = quote(0);
    await env.run([quote(0)], 'book');
    graph.markTransamBatchInvalidated('part', [0]);
    ctx.chat[0].is_system = false;
    delete ctx.chat[0].extra[meta];
    delete ctx.chatMetadata[meta];
    ctx.extract = prompt => {
        assert.deepEqual(JSON.parse(prompt).alreadyKnown, []);
        return personalResponse(prompt);
    };
    assert.equal((await actions.repairNpc('阿宁', 'smart')).added, 1);
    assert.equal([...graph.facts.values()].filter(f => !graph.isFactSourceDeleted(f)).length, 1);
});

test('多楼归档末楼有同句原文时共享事实，其他楼仍逐一核验', async () => {
    const env = await fixture(3);
    archive(env.ctx, [0, 1, 2]);
    const book = await env.ctx.loadWorldInfo();
    book.entries[1].content = quote(2);
    await env.run([quote(2)], 'book');
    await env.preview([0, 1, 2], []);
    await env.run([quote(0), quote(1), quote(2)]);
    env.verify([0, 1, 2]);
    await env.run([], 'book');
    assert.deepEqual(auditMemory(env.graph).duplicates, []);
});
