import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { createHaroSummaryOrder, mountRubyWriting } from '../transam_ruby.js';
import * as lore from '../lore_profile_sync.js';

// A regression must fail the suite instead of blocking CI for provider timeouts.
const scenario = (name, run) => test(name, { timeout: 5000 }, run);
const user = () => ({ name: '林舟', is_user: true, mes: '钥匙呢？' });
const claim = '沈星收起了钥匙。';
const replacement = '沈星锁好了门。';
const payload = (content = claim) => ({
    present: ['沈星'], userPresent: [], facts: [{ id: 'a', content }],
    grants: [{ npcId: '沈星', factId: 'a', sourceType: 'ACTOR', quote: content }]
});
const judgment = {
    overallScore: 5, verdict: 'good', itemVerdicts: [], missedCandidates: [],
    dimensions: { relevance: 5, completeness: 5, conciseness: 5, boundary: 5 },
    diagnosis: '通过', suggestion: '无需调整'
};

async function until(check, reason) {
    const end = Date.now() + 2500;
    while (!check()) {
        assert.ok(Date.now() < end, reason);
        await delay(2);
    }
}

// Hold each provider response independently. Deliberately ignore abort signals
// so the plugin has to release cancelled jobs and reject late writes itself.
async function fixture(t, { judge = false, profile = false } = {}) {
    const h = await bootHarness({ chat: [user()] });
    const { ctx, handlers, graph, idxSandbox: env } = h;
    h.taBridgeObj.presetVersion = '1.5.0.9';
    ctx.saveMetadata = async () => {};
    ctx.characterId = 0;
    ctx.characters[0].data = { character_book: { entries: [
        { key: ['沈星'], content: '沈星是渡口的船长，擅长开船。' }
    ] } };
    graph.registerNpc('沈星');
    const requests = [], timers = new Set();
    t.after(() => {
        for (const timer of timers) clearTimeout(timer);
    });
    Object.assign(env, lore, {
        analysisSnapshot, structuredClone, LongTermEpistemicGraph, refreshMemoryPanel() {},
        setTimeout(fn, ms, ...args) {
            const timer = setTimeout(fn, ms, ...args);
            timers.add(timer);
            return timer;
        },
        clearTimeout,
        generateSummary(_, { prompt, signal }) {
            const { promise, resolve } = Promise.withResolvers();
            const kind = prompt.includes('[TURN CONTEXT]') ? 'judge' :
                prompt.includes('角色卡附带世界书相关条目') ? 'profile' : 'graph';
            requests.push({ kind, signal, prompt, reply: data => resolve(JSON.stringify(data)) });
            return promise;
        }
    });
    Object.assign(env.getSettings(), {
        autoSeedProfileFromLore: profile, autoJudgeRecall: judge, autoApplyJudgeFeedback: false,
        analysisAccess: 'public', autoHideCoveredFloors: false, realtimeBuildMode: 'hybrid',
        summaryApi: { mode: 'profile', profileId: 'fixture' }
    });
    const bridge = () => env.window.__haroMemory__;
    const snapshot = () => bridge().getAnalysisSnapshot({ chatId: ctx.chatId, toIndex: ctx.chat.length - 1 });
    const prepare = () => bridge().prepareAnalysis(ctx.chatId);
    const send = (content = claim, event = 'message_received') => {
        ctx.chat[1] = { name: '沈星', is_user: false, mes: '<ta_zh>' + content + '</ta_zh>' };
        return handlers.get(event)(1);
    };
    const expectStage = async (...expected) => {
        await until(() => requests.length >= expected.length, '等待任务超时 ' + expected.join(', '));
        await flush();
        assert.deepEqual(requests.map(req => req.kind), expected);
        return requests.at(-1);
    };
    const expectBusy = () => {
        assert.equal(bridge().status().busy, true);
        assert.equal(bridge().isBusy(), true);
        assert.equal(snapshot(), null, '不能提前向 RUBY 提供半成品');
    };
    const normal = () => env.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    return { ...h, env, requests, bridge, prepare, snapshot, send, normal, expectBusy, expectStage };
}

scenario('前一笔图谱写入结束后仍要等待排队的写入，最后才允许读取快照', async t => {
    const h = await fixture(t);
    const first = Promise.withResolvers(), second = Promise.withResolvers();
    const one = h.env.enqueueGraphWrite(h.ctx.chatId, () => first.promise);
    let running = false;
    const two = h.env.enqueueGraphWrite(h.ctx.chatId, () => { running = true; return second.promise; });
    let released = 0;
    const waiting = [h.prepare(), h.prepare()].map(p => p.then(ok => { released++; return ok; }));
    await flush();
    h.expectBusy();
    assert.equal(running, false);
    first.resolve();
    await one;
    await flush();
    assert.equal(running, true);
    assert.equal(released, 0);
    h.expectBusy();
    second.resolve();
    await two;
    assert.deepEqual(await Promise.all(waiting), [true, true]);
    assert.equal(h.bridge().status().busy, false);
    assert.equal(h.snapshot()?.chatId, h.ctx.chatId);
});

for (const endingFirst of [false, true]) {
    scenario((endingFirst ? '先收到生成结束' : '先收到助手消息') + '时按建图、落盘、建档、评分、分析串行执行', async t => {
        const h = await fixture(t, { profile: true, judge: true });
        await h.normal();
        const event = h.send(claim, endingFirst ? 'generation_ended' : 'message_received');
        const extraction = await h.expectStage('graph');
        assert.equal(h.bridge().hasSettledReply(h.ctx.chatId, 1), false);
        const second = h.handlers.get(endingFirst ? 'message_received' : 'generation_ended')(1);
        let settled = false;
        const analysis = h.prepare().then(ok => { settled = true; return ok; });
        await flush();
        h.expectBusy();
        assert.equal(settled, false);
        const save = Promise.withResolvers();
        let saving = false;
        h.ctx.saveMetadata = () => { saving = true; return save.promise; };
        extraction.reply(payload());
        await until(() => saving, '建图后尚未保存');
        h.expectBusy();
        assert.equal(h.requests.length, 1);
        save.resolve();
        const profile = await h.expectStage('graph', 'profile');
        h.expectBusy();
        assert.equal(settled, false);
        profile.reply({ role: '船长' });
        const judge = await h.expectStage('graph', 'profile', 'judge');
        h.expectBusy();
        assert.equal(settled, false);
        assert.equal(h.graph.npcs.get('沈星').profile.role, '船长');
        judge.reply(judgment);
        await Promise.all([event, second]);
        assert.equal(await analysis, true);
        assert.equal(h.bridge().status().busy, false);
        assert.equal(h.bridge().hasSettledReply(h.ctx.chatId, 1), true);
        assert.equal(h.bridge().hasSettledReply(h.ctx.chatId, 0), false);
        assert.ok(h.snapshot().text.includes(claim));
        assert.equal(h.requests.length, 3, '两个宿主事件只跑一次');
    });
}

scenario('首轮在收楼后按开场、用户与回复、角色建档、评分、联动分析的顺序处理', async t => {
    const h = await fixture(t, { profile:true, judge:true });
    h.ctx.chat = [{ name:'沈星', is_user:false, mes:claim }];
    await h.handlers.get('chat_changed')();
    await h.handlers.get('message_received')(0, 'first_message');
    h.ctx.chat.push(user());
    await h.handlers.get('message_sent')(1);
    await h.normal();
    assert.equal(h.requests.length, 0);
    h.ctx.chat.push({ name:'沈星', is_user:false, mes:'<ta_zh>' + replacement + '</ta_zh>' });
    await h.handlers.get('generation_ended')();
    const opening = await h.expectStage('graph');
    await h.handlers.get('message_received')(2);
    let ready = false;
    const analysis = h.prepare().then(ok => { ready = true; return ok; });
    assert.ok(opening.prompt.includes(claim));
    assert.ok(!opening.prompt.includes(replacement));
    h.expectBusy();
    opening.reply(payload());
    const response = await h.expectStage('graph','graph');
    assert.ok(response.prompt.includes(replacement));
    assert.ok(response.prompt.includes(user().mes));
    assert.ok(h.graph.coveredFloors.has(0));
    h.expectBusy();
    response.reply(payload(replacement));
    const profile = await h.expectStage('graph','graph','profile');
    assert.ok(h.graph.coveredFloors.has(2));
    h.expectBusy();
    profile.reply({role:'船长'});
    const judge = await h.expectStage('graph','graph','profile','judge');
    assert.equal(ready, false);
    assert.equal(h.bridge().hasSettledReply(h.ctx.chatId, 2), false);
    judge.reply(judgment);
    assert.equal(await analysis, true);
    assert.equal(h.requests.length, 4);
    assert.equal(h.bridge().hasSettledReply(h.ctx.chatId, 2), true);
    assert.equal(h.bridge().hasSettledReply(h.ctx.chatId, 0), false);
    assert.equal(h.graph.npcs.get('沈星').profile.role, '船长');
    assert.deepEqual([...h.graph.facts.values()].map(f=>f.content), [claim,replacement]);
});

scenario('快速接续先读已提交版本，后台保存后下一轮再召回，quiet 不等待', async t => {
    const h = await fixture(t);
    const prompts = new Map();
    h.env.setExtensionPrompt = (name, value) => prompts.set(name, value);
    const received = h.send();
    const extraction = await h.expectStage('graph');
    h.ctx.chat.push(user());
    let finished = false;
    const normal = h.normal().then(() => { finished = true; });
    await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat), 8192, () => {}, 'quiet');
    await flush();
    assert.equal(finished, true, '上一轮副接口不能拖住发送');
    assert.ok(!prompts.get('epistemic_graph_rag')?.includes(claim));
    assert.equal(h.bridge().isBusy(),true);
    extraction.reply(payload());
    await Promise.all([received, normal]);
    assert.equal(await h.prepare(),true);
    assert.ok(!prompts.get('epistemic_graph_rag')?.includes(claim),'不能改写已组装的请求');
    await h.normal();
    assert.ok(prompts.get('epistemic_graph_rag')?.includes(claim));
    assert.equal(h.requests.length, 1);
});

scenario('改写正文后不再对旧回复自动评分，新楼先完成提取', async t => {
    const h = await fixture(t, { judge: true });
    await h.normal();
    const received = h.send();
    const old = await h.expectStage('graph');
    const edit = h.send(replacement, 'message_edited');
    const current = await h.expectStage('graph', 'graph');
    assert.ok(old.signal.aborted);
    current.reply(payload(replacement));
    await Promise.all([received, edit]);
    assert.equal(await h.prepare(), true);
    assert.equal(h.requests.length, 2, '旧分支评分不能在新建图后补发');
    old.reply(payload());
});

scenario('已经发出的自动评分在改写后返回，清除等待标志且不写入过期得分', async t => {
    const h = await fixture(t, { judge: true });
    await h.normal();
    await h.send();
    (await h.expectStage('graph')).reply(payload());
    const judge = await h.expectStage('graph', 'judge');
    const log = () => h.wandActions.getLogs().entries.find(e => e.kind === 'recall');
    assert.equal(log().aiEval.status, 'pending');
    const change = h.send(replacement, 'message_edited');
    judge.reply(judgment);
    const rebuild = await h.expectStage('graph', 'judge', 'graph');
    rebuild.reply(payload(replacement));
    await change;
    assert.equal(await h.prepare(), true);
    assert.ok(!log()?.aiEval);
    assert.ok(h.snapshot().text.includes(replacement));
});

for (const action of ['切聊', '暂停', '编辑']) {
    scenario(action + '时取消未响应请求，不阻塞新任务或接收旧结果', async t => {
        const h = await fixture(t);
        const pending = h.send();
        const old = await h.expectStage('graph');
        const waiting = h.prepare();
        let next;
        if (action === '切聊') {
            Object.assign(h.ctx, { chatId: 'other', chatMetadata: {}, chat: [user()] });
            await h.handlers.get('chat_changed')();
            assert.equal(await waiting, false);
            next = h.send(replacement);
        } else if (action === '暂停') {
            await h.wandActions.saveConfig({ enabled: false });
            assert.equal(await waiting, false);
            await h.wandActions.saveConfig({ enabled: true });
            next = h.send(replacement);
        } else {
            next = h.send(replacement, 'message_edited');
        }
        const current = await h.expectStage('graph', 'graph');
        assert.equal(old.signal?.aborted, true);
        assert.ok(current.prompt.includes(replacement));
        h.expectBusy();
        current.reply(payload(replacement));
        await Promise.all([pending, next, waiting]);
        assert.equal(await h.prepare(), true);
        old.reply(payload());
        await flush();
        assert.deepEqual([...h.graph.facts.values()].map(f => f.content), [replacement]);
        assert.equal(h.bridge().status().busy, false);
    });
}

// The first save belongs to the rollback, not the replacement. There must
// be no ready signal between the two writes, even for one microtask.
for (const event of ['message_swiped', 'message_edited']) {
    scenario((event === 'message_swiped' ? '切换回复' : '编辑正文') + '时等待回滚后的静默重建，不在回滚落盘后提前放行', async t => {
        const h = await fixture(t);
        await h.send();
        (await h.expectStage('graph')).reply(payload());
        assert.equal(await h.prepare(), true);
        const rollback = Promise.withResolvers();
        let saving = false, released = false;
        h.ctx.saveMetadata = () => { saving = true; return rollback.promise; };
        h.ctx.chat[1] = { name: '沈星', is_user: false, mes: replacement, swipe_id: event === 'message_swiped' ? 1 : 0 };
        const change = h.handlers.get(event)(1);
        await until(() => saving, '未保存回滚结果');
        const ready = h.prepare().then(ok => { released = true; return ok; });
        rollback.resolve();
        const rebuild = await h.expectStage('graph', 'graph');
        assert.equal(released, false, '回滚与重建之间不能出现就绪信号');
        h.expectBusy();
        rebuild.reply(payload(replacement));
        await change;
        assert.equal(await ready, true);
        assert.ok(h.snapshot().text.includes(replacement));
        assert.ok(!h.snapshot().text.includes(claim));
    });
}

scenario('旧三红已经忙时拒绝分析，结束后恢复建图且不会互等或重复请求', async t => {
    const h = await fixture(t);
    h.taBridgeObj.busy = true;
    await h.send();
    await flush();
    assert.equal(h.requests.length, 0);
    assert.equal(await h.prepare(), false);
    assert.equal(h.snapshot(), null);
    h.taBridgeObj.busy = false;
    for (let i = 0; i < 2; i++) h.listeners.get('transam:busy-change')({ detail: { busy: false } });
    const extraction = await h.expectStage('graph');
    h.expectBusy();
    extraction.reply(payload());
    assert.equal(await h.prepare(), true);
    assert.ok(h.snapshot().text.includes(claim));
    assert.equal(h.requests.length, 1);
});

function holdDeadlines(h) {
    const start = h.env.setTimeout, stop = h.env.clearTimeout;
    const deadlines = new Map();
    h.env.setTimeout = (fn, ms, ...args) => {
        if (ms < 10000) return start(fn, ms, ...args);
        const timer = { ms };
        deadlines.set(timer, () => fn(...args));
        return timer;
    };
    h.env.clearTimeout = timer => { if (!deadlines.delete(timer)) stop(timer); };
    return () => {
        const [deadline] = [...deadlines.keys()].sort((a, b) => a.ms - b.ms);
        assert.ok(deadline, '即使提供方忽略 timeoutMs 也要有本地超时保护');
        deadlines.get(deadline)();
    };
}

scenario('等待超时只取消分析，正在落盘的写入不能被越过，结束后下次仍可读取', async t => {
    const h = await fixture(t);
    const expire = holdDeadlines(h);
    const save = Promise.withResolvers();
    const writing = h.env.enqueueGraphWrite(h.ctx.chatId, () => save.promise);
    const waiting = h.prepare();
    await flush();
    h.expectBusy();
    expire();
    assert.equal(await waiting, false);
    h.expectBusy();
    save.resolve();
    await writing;
    assert.equal(await h.prepare(), true);
});

scenario('副接口无响应时本地截止时间释放任务，超时的响应不能写入重试后的图谱', async t => {
    const h = await fixture(t);
    const expire = holdDeadlines(h);
    const pending = h.send();
    const stalled = await h.expectStage('graph');
    const waiting = h.prepare();
    expire();
    await pending;
    await until(() => !h.bridge().status().busy, '提取超时后仍然占用队列');
    assert.equal(stalled.signal?.aborted, true);
    assert.equal(h.graph.facts.size, 0);
    assert.equal(await waiting, false, '不能使用超时前的旧图谱启动本轮分析');
    assert.equal(await h.prepare(), false, '尾楼仍未成功，迟到的分析请求也应拒绝');
    assert.equal(h.bridge().hasSettledReply(h.ctx.chatId, 1), false);
    assert.equal(h.snapshot(), null);
    const retry = h.send(replacement, 'message_edited');
    const next = await h.expectStage('graph', 'graph');
    next.reply(payload(replacement));
    await retry;
    assert.equal(await h.prepare(), true);
    stalled.reply(payload());
    await flush();
    assert.deepEqual([...h.graph.facts.values()].map(f => f.content), [replacement]);
});

scenario('P34 真实哈罗桥与三红、RUBY 联动，慢建图和慢总结期间分析不可抢跑，评分最后执行', async t => {
    const h = await fixture(t,{judge:true});
    const { ctx, env, taBridgeObj } = h;
    const stages = [], callbacks = new Map();
    const summary = Promise.withResolvers(), ruby = Promise.withResolvers();
    const doc = env.document, host = env.window;
    const scope = () => ctx.chatId;
    Object.assign(ctx, {
        eventTypes: new Proxy({}, { get: (_, key) => key }), eventSource: new EventEmitter(),
        getCurrentChatId: scope
    });
    Object.assign(host, {
        SillyTavern: { getContext: () => ctx },
        sessionStorage: { getItem: () => JSON.stringify({ enabled: true, every: 1 }) },
        setTimeout(fn, ms) { callbacks.set(fn, ms); return fn; },
        clearTimeout(fn) { callbacks.delete(fn); },
        __rubyHaro__: { writing: {
            version: 1, protocol: 2, status: () => ({ chatId: scope() }),
            analyze() {
                stages.push('ruby');
                return ruby.promise;
            }
        } }
    });
    const step = async () => {
        // Run the next console callback but leave both long watchdogs armed.
        const [fn, ms] = [...callbacks].sort((a, b) => a[1] - b[1])[0] || [];
        assert.ok(fn && ms < 10000, '等待中的任务应有下一步调度');
        callbacks.delete(fn);
        fn();
        await flush();
    };
    // Run exactly the code embedded by the preset upgrader, with its
    // surrounding TRANS-AM state and asynchronous writes under test control.
    const preset = {
        host, summaryEpoch: 1, quickDisposed: false, quickBusy: false, manualContinueState: {},
        continueHostBusy: () => false, pendingWriteBusy: false, bigSummaryBusy: false, bigSummaryAbort: false,
        bigSummaryContext: () => ctx, summaryChatScope: scope, refreshSummaryProgress() {},
        summaryStatus: {}, summaryTimer: null, lastSyncedResolveKey: '', summaryFailure: assert.fail,
        summaryTurn: { epoch: 1, scope: scope(), chatId: scope(), chat: ctx.chat, length: ctx.chat.length },
        readSummarySettings: () => ({ autoByChat: { [scope()]: true }, count: 1 }),
        bigSummaryTargets: () => [1], summaryCustomApi: () => ({}),
        haroOwnsFollowups: () => host.__haroMemory__.enabled,
        syncUnresolvedItems: () => assert.fail('联动不应整理三红未决事项'),
        async runBigSummary() {
            stages.push('summary');
            taBridgeObj.busy = preset.bigSummaryBusy = true;
            await summary.promise;
            taBridgeObj.busy = preset.bigSummaryBusy = false;
        }
    };
    const order = vm.runInNewContext('(' + createHaroSummaryOrder.toString() + ')()', preset);
    const feature = mountRubyWriting({
        host, doc, ctx, scope, busy: () => taBridgeObj.busy, summaryPhase: order.phase,
        tabList: doc.createElement('div'), tabButtons: [], scrollBody: doc.createElement('div'),
        activeTab: () => 'quick', skip: () => false, estimate: text => text.length
    });
    t.after(() => feature.dispose());
    env.__taRubyAnalysisBusy = host.__taRubyAnalysisBusy;
    assert.ok(feature.available());
    ctx.eventSource.emit('GENERATION_STARTED', 'normal', {});
    await h.normal();
    ctx.eventSource.emit('CHAT_COMPLETION_SETTINGS_READY', {
        messages: [{ role: 'system', content: '<ta_rule_haro_memory>' }]
    });
    const receive = h.send();
    const extraction = await h.expectStage('graph');
    order.received(1, 'normal');
    ctx.eventSource.emit('MESSAGE_RECEIVED', 1, 'normal');
    order.end();
    ctx.eventSource.emit('GENERATION_ENDED');
    await step();
    await step();
    assert.deepEqual(stages, []);
    extraction.reply(payload());
    await receive;
    await until(() => stages.includes('summary'), '图谱就绪后未执行三红任务');
    await step();
    assert.deepEqual(stages, ['summary']);
    assert.equal(env.__taRubyAnalysisBusy(scope()), false);
    summary.resolve();
    await flush();
    await step();
    assert.deepEqual(stages, ['summary', 'ruby']);
    assert.deepEqual(h.requests.map(r=>r.kind),['graph']);
    assert.equal(env.__taRubyAnalysisBusy(scope()), true);
    assert.ok(h.snapshot().text.includes(claim));
    ruby.resolve({ chatId: scope(), support: {}, notes: {}, rejected: [], isCurrent: () => true });
    await flush();
    assert.equal(env.__taRubyAnalysisBusy(scope()), false);
    assert.equal(callbacks.size, 0);
    const judge=await h.expectStage('graph','judge');
    judge.reply(judgment);
    assert.equal(await h.prepare(),true);
    const codes=h.wandActions.getLogs().timeline.map(r=>r.code).reverse();
    assert.deepEqual(codes.filter(k=>['archive','archived','ruby','rubyDone','judge','rated'].includes(k)),
        ['archive','archived','ruby','rubyDone','judge','rated']);
});
