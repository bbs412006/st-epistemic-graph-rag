import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, existsSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import vm from 'node:vm';
import {checkedWriter} from './experience/writer_fixture.mjs';
import { createHaroSummaryOrder, mountRubyWriting, upgradeRubyWriting } from '../transam_ruby.js';

class Element extends EventEmitter {
    classList = { add() {}, remove() {} };
    dataset = {};
    fields = new Map();
    addEventListener(...args) { this.on(...args); }
    removeEventListener(...args) { this.off(...args); }
    append(el) { this.last = el; }
    setAttribute() {}
    remove() {}
    querySelector(selector) {
        const id = selector.match(/data-rb="(.+)"/)[1];
        if (!this.fields.has(id)) this.fields.set(id, {});
        return this.fields.get(id);
    }
}

// No real timers or model calls. The provider may intentionally never settle.
function harness() {
    let now = 1000;
    const host = new Element(), events = new EventEmitter(), body = new Element();
    const timers = new Map(), history = [];
    const ctx = { chatId: 'A', chatMetadata: {}, chat: [{ is_user:true, mes:'问候' }],
        eventTypes:new Proxy({}, {get: (_, name) => name}), eventSource:events,
        getCurrentChatId:() => ctx.chatId, chatCompletionSettings:{stream_openai:true} };
    const gate = Promise.withResolvers(), ledger = Promise.withResolvers(), archive = Promise.withResolvers();
    const provider = Promise.withResolvers();
    const state = { ctx, host, history, gate, ledger, archive, provider, busy:false };
    Object.assign(host, {
        CustomEvent:class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
        dispatchEvent:e => host.emit(e.type,e), SillyTavern:{ getContext:() => ctx },
        sessionStorage:{ getItem:() => JSON.stringify({enabled:true,every:1}) },
        setTimeout(fn, ms) { timers.set(fn,now+ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
        __haroMemory__:{ enabled:true, isBusy:() => state.busy, stageWriting:() => true,
            hasSettledReply:(chatId,floor) => chatId==='A' && floor===1 && !state.notDelivered,
            async prepareAnalysis(id) {
                assert.equal(id,ctx.chatId);
                assert.ok(!host.__taRubyAnalysisBusy?.(id));
                history.push('prepare');
                return gate.promise;
            }
        },
        __rubyHaro__:{ writing:{ version:1, protocol:2, status:() => ({chatId:ctx.chatId}),
            analyze:({ signal }) => {
                assert.equal(host.__taRubyAnalysisBusy(ctx.chatId),true);
                history.push('ruby');
                state.signal = signal;
                return provider.promise;
            }
        }}
    });
    host.on('transam:ruby-settled', e => history.push('released '+e.detail.chatId));
    const turn = { scope:ctx.chatId, chatId:ctx.chatId, chat:ctx.chat, epoch:1, length:1,
        lastRef:ctx.chat[0], lastMes:ctx.chat[0].mes };
    const console = {
        host, summaryEpoch:1, summaryTurn:turn, summaryTimer:null, summaryStatus:{},
        quickDisposed:false, quickBusy:false, bigSummaryBusy:false, pendingWriteBusy:false,
        bigSummaryAbort:false, activeSummaryIsAuto:false, manualContinueState:{active:false},
        bigSummaryContext:() => ctx, summaryChatScope:() => ctx.chatId, lastSyncedResolveKey:'',
        continueHostBusy:() => false, refreshSummaryProgress() {},
        Date:{ now:() => now }, summaryFailure:e => history.push('error '+e.message),
        syncUnresolvedItems() { history.push('ledger'); return ledger.promise; },
        readSummarySettings:() => ({ autoByChat:{ A:true }, count:2 }),
        bigSummaryTargets:() => ctx.chat, summaryCustomApi() {},
        async runBigSummary() {
            history.push('archive');
            console.bigSummaryBusy = true;
            console.activeSummaryIsAuto = true;
            try { await archive.promise; }
            finally { console.bigSummaryBusy = false; console.activeSummaryIsAuto = false; }
        },
        triggerBigSummaryAbort() { history.push('abort'); console.bigSummaryAbort = true; }
    };
    const order = vm.runInNewContext('('+createHaroSummaryOrder.toString()+')()', console);
    events.on('MESSAGE_RECEIVED', order.received);
    events.on('GENERATION_ENDED', order.end);
    const feature = mountRubyWriting({
        host, doc:{createElement:() => new Element()}, ctx, tabList:new Element(), tabButtons:[], scrollBody:body,
        selectTab() {}, activeTab:() => 'ruby', closePanel() {}, controls:() => ({}),
        scope:() => ctx.chatId, summaryPhase:order.phase, busy:() => console.bigSummaryBusy || console.pendingWriteBusy,
        estimate:s => s.length, skip:() => false
    });
    const get = id => body.last.fields.get(id);
    const advance = async amount => {
        const target = now+amount;
        await flush();
        for (let i=0; i<2000; i++) {
            const next = [...timers].sort((a,b) => a[1]-b[1])[0];
            if (!next || next[1]>target) { now=target; return; }
            timers.delete(next[0]);
            now=next[1];
            next[0]();
            await flush();
        }
        assert.fail('timer loop');
    };
    const reply = sequence => {
        events.emit('GENERATION_STARTED','normal');
        events.emit('CHAT_COMPLETION_SETTINGS_READY',{messages:[{content:'<ta_rule_haro_memory>'}]});
        ctx.chat.push({ mes:'沈星收到信。', is_user:false, swipe_id:0 });
        for (const event of sequence) events.emit(event,1,'normal');
    };
    const result = { chatId:'A', support:{plot:{floors:[1],confidence:1}}, isCurrent:() => true, notes:{plot:'沈星会查看信封'} };
    return Object.assign(state,{ events, timers, feature, order, console, reply, advance, get, result });
}

const received = 'MESSAGE_RECEIVED', end = 'GENERATION_ENDED';
for (const sequence of [[received,end],[end,received],[end]]) {
    test('旧预设兼容，建图、未决清理、三红归档、RUBY 依次结束，消息顺序 '+sequence, async () => {
        const h = harness();
        h.reply(sequence);
        await h.advance(4200);
        assert.deepEqual(h.history,['prepare']);
        h.gate.resolve(true);
        await h.advance(3000);
        assert.deepEqual(h.history,['prepare','ledger']);
        assert.equal(h.order.phase(),'waiting');
        assert.equal(h.host.__taRubyAnalysisBusy('A'),false);
        h.ledger.resolve();
        await h.advance(7000);
        assert.deepEqual(h.history,['prepare','ledger','archive']);
        h.events.emit('GENERATION_STARTED','quiet',{quiet_prompt:'静默任务'});
        h.events.emit(end);
        h.archive.resolve();
        await h.advance(2500);
        assert.equal(h.order.phase(),'done');
        assert.equal(h.order.locked(),true);
        h.get('run').onclick();
        h.events.emit(received,1,'normal');
        await h.advance(2600);
        assert.deepEqual(h.history,['prepare','ledger','archive','prepare','ruby']);
        h.provider.resolve(h.result);
        await h.advance(0);
        assert.deepEqual(h.history.slice(-1),['released A']);
        assert.equal(h.order.locked(),false);
        assert.match(h.get('preview').textContent,/沈星会查看信封/);
        assert.equal(h.timers.size,0);
        h.feature.dispose();
        assert.equal(h.host.__taRubyAnalysisBusy,undefined);
    });
}

for (const sequence of [[received,end],[end,received],[end]]) {
    test('联动时只等建图与事件归档，跳过旧账本，消息顺序 '+sequence, async () => {
        const h = harness();
        h.console.haroOwnsFollowups = () => true;
        h.reply(sequence);
        await h.advance(4200);
        assert.deepEqual(h.history,['prepare']);
        h.gate.resolve(true);
        await h.advance(4000);
        assert.deepEqual(h.history,['prepare','archive']);
        assert.equal(h.order.phase(),'waiting');
        h.archive.resolve();
        await h.advance(3000);
        assert.equal(h.order.phase(),'done');
        assert.deepEqual(h.history,['prepare','archive','prepare','ruby']);
        h.provider.resolve(h.result);
        await h.advance(0);
        assert.equal(h.timers.size,0);
        h.feature.dispose();
    });
}

test('未达归档楼数时建图完成即可分析，等待期间切换管理方则停止本轮', async () => {
    for (const switchOwner of [false,true]) {
        const h = harness();
        h.console.haroOwnsFollowups = () => h.host.__haroMemory__.enabled;
        h.console.bigSummaryTargets = () => [];
        h.reply([end]);
        await h.advance(450);
        if (switchOwner) h.host.__haroMemory__.enabled = false;
        h.gate.resolve(true);
        await h.advance(5000);
        assert.equal(h.order.phase(), switchOwner ? 'failed' : 'done');
        assert.deepEqual(h.history,switchOwner ? ['prepare'] : ['prepare','prepare','ruby']);
        h.provider.resolve(h.result);
        await h.advance(0);
        h.feature.dispose();
    }
});

test('流式先结束但没有建图回执时必须等待真实消息，不因定时器先到而抢跑', async () => {
    const h = harness();
    h.notDelivered = true;
    h.reply([end]);
    await h.advance(5000);
    assert.deepEqual(h.history,[]);
    h.events.emit(received,1,'normal');
    h.gate.resolve(true);
    h.ledger.resolve();
    h.archive.resolve();
    h.provider.resolve(h.result);
    await h.advance(3000);
    assert.deepEqual(h.history,['prepare','ledger','archive','prepare','ruby','released A']);
    assert.equal(h.timers.size,0);
});

test('当前聊天的独立 RUBY 任务结束后再跑整理，手动分析不能抢在自动总结之前', async () => {
    const h = harness();
    let running = true;
    h.host.__rubyHaro__.writing.status = () => ({ chatId:'A', running });
    h.reply([received,end]);
    await h.advance(5000);
    assert.deepEqual(h.history,[]);
    assert.equal(h.order.locked(),true);
    running = false;
    h.get('run').onclick();
    assert.deepEqual(h.history,[]);
    h.gate.resolve(true);
    h.ledger.resolve();
    h.archive.resolve();
    h.provider.resolve(h.result);
    await h.advance(3000);
    assert.deepEqual(h.history,['prepare','ledger','archive','prepare','ruby','released A']);
    assert.equal(h.timers.size,0);
});

test('建图超时、三红清理超时或归档中断一律跳过下游，迟到的结果不重启任务', async () => {
    for (const stop of ['prepare','ledger','archive']) {
        const h = harness();
        h.reply([received,end]);
        if (stop!=='prepare') h.gate.resolve(true);
        if (stop==='archive') h.ledger.resolve();
        await h.advance(305000);
        assert.equal(h.order.phase(),'failed');
        assert.equal(h.timers.size,0);
        assert.doesNotMatch(h.get('preview').textContent,/沈星会查看信封/);
        const before=[...h.history];
        h.gate.resolve(true);
        h.ledger.resolve();
        h.archive.resolve();
        await h.advance(2000);
        assert.deepEqual(h.history,before);
        assert.ok(!h.history.includes('ruby'));
        assert.equal(h.history.includes('abort'),stop==='archive');
    }
});

test('等待建图时改动正文、切换回复、停止或换聊天，均不清理旧分支也不提前分析', async () => {
    for (const action of ['edit','swipe','stop','switch']) {
        const h = harness();
        h.reply([end,received]);
        await h.advance(500);
        if (action==='edit') h.ctx.chat[1].mes='另一条消息';
        if (action==='swipe') h.ctx.chat[1].swipe_id=1;
        if (action==='switch') { h.ctx.chatId='B'; h.events.emit('CHAT_CHANGED'); }
        if (action==='stop') { h.console.summaryEpoch++; h.events.emit('GENERATION_STOPPED'); }
        h.gate.resolve(true);
        await h.advance(3500);
        assert.deepEqual(h.history,['prepare']);
        assert.equal(h.timers.size,0);
    }
});

test('RUBY 超时和换聊天均撤销当前任务，API 忽略取消时也不注入迟到建议', async () => {
    for (const action of ['timeout','switch']) {
        const h = harness();
        h.reply([received,end]);
        h.gate.resolve(true);
        h.ledger.resolve();
        h.archive.resolve();
        await h.advance(3000);
        assert.equal(h.host.__taRubyAnalysisBusy('A'),true);
        if (action==='switch') { h.ctx.chatId='B'; h.events.emit('CHAT_CHANGED'); }
        assert.equal(h.host.__taRubyAnalysisBusy('B'),false);
        await h.advance(180000);
        assert.equal(h.signal.aborted,true);
        assert.equal(h.host.__taRubyAnalysisBusy('A'),false);
        h.provider.resolve(h.result);
        await h.advance(0);
        assert.doesNotMatch(h.get('preview').textContent,/沈星会查看信封/);
        assert.equal(h.history.filter(s=>s==='released A').length,1);
        assert.equal(h.timers.size,0);
    }
});

const preset = process.env.HARO_RUBY_TEST_PRESET || new URL('../dist/TRANS-AM-v1.5.0.9-haro.json',import.meta.url);
if (existsSync(preset)) test('配套三红嵌入已升级的摘要顺序和 RUBY 桥，保留自定义函数，重复升级幂等', async () => {
    const data = JSON.parse(readFileSync(preset,'utf8'));
    const source=data.extensions.tavern_helper.scripts.find(s=>s.content.includes('/* P16-ruby-writing */')).content;
    const upgraded=upgradeRubyWriting(source);
    if (upgraded.includes('/* Haro scoped analysis v1 */')) {
        await checkedWriter(upgraded,n=>new URL('../'+n,import.meta.url));
    } else {
        assert.ok(upgraded.includes(mountRubyWriting.toString()));
        assert.ok(upgraded.includes(createHaroSummaryOrder.toString()));
    }
    assert.match(upgraded,/summaryPhase: haroSummaryOrder.phase/);
    assert.equal(upgraded.split('haroSummaryOrder.locked()').length,4);
    new vm.Script(upgraded);
    assert.equal(upgradeRubyWriting(upgraded),upgraded);
    const custom=source.replace('function mountRubyWriting(', 'function mountRubyWriting(/* custom */');
    assert.equal(upgradeRubyWriting(custom),custom);
});
