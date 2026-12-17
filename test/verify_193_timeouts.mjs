import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import vm from 'node:vm';
import { createHaroSummaryOrder, mountRubyWriting, upgradeRubyWriting } from '../transam_ruby.js';
import { patchSafeSequence } from '../transam_safe_sequence.js';

// Test the actual embedded pair when the release preset is available. CI
// without a preset still runs all of the cancellation and ordering cases.
const preset = process.env.HARO_P32_TEST_PRESET ||
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json', import.meta.url);
if (process.env.HARO_P32_TEST_PRESET || existsSync(preset)) {
    const data = JSON.parse(readFileSync(preset, 'utf8').replace(/^\uFEFF/, ''));
    const raw = data.extensions.tavern_helper.scripts.find(s => s.content.includes('/* P32-haro-review */')).content;
    test('P32 写作和归档函数成对升级，幂等且保留未知改动', () => {
        const source = raw.replaceAll('\r\n', '\n');
        const output = patchSafeSequence(source);
        assert.ok(output !== source);
        assert.ok(upgradeRubyWriting(source) === output);
        assert.ok(output.includes(createHaroSummaryOrder.toString()) && output.includes(mountRubyWriting.toString()));
        new vm.Script(output);
        assert.ok(patchSafeSequence(output) === output);
        assert.ok(patchSafeSequence(source.replaceAll('\n', '\r\n')) === output.replaceAll('\n', '\r\n'));
        for (const changed of [
            source.replace('/* P32-haro-review */', ''),
            source.replace('function mountRubyWriting(', 'function mountRubyWriting(/* custom */'),
            source.replace('function createHaroSummaryOrder() {', 'function createHaroSummaryOrder() { /* custom */'),
            source + '\nfunction mountRubyWriting() {}',
            'function mountRubyWriting() {}\n' + source,
            source + '\nfunction createHaroSummaryOrder() {}',
        ]) assert.ok(patchSafeSequence(changed) === changed);
    });
}

class Element extends EventEmitter {
    classList = { add() {}, remove() {} };
    dataset = {};
    fields = new Map();
    addEventListener(...args) { this.on(...args); }
    removeEventListener(...args) { this.off(...args); }
    append(child) { this.last = child; }
    setAttribute() {}
    remove() {}
    querySelector(selector) {
        const key = selector.match(/data-rb="(.+)"/)[1];
        if (!this.fields.has(key)) this.fields.set(key, {});
        return this.fields.get(key);
    }
}

function fixture(t) {
    let now = 0, active = 0;
    const timers = new Map(), calls = [], archives = [];
    const host = new Element(), body = new Element(), events = new EventEmitter();
    const ctx = { chatId:'A', chatMetadata:{}, chat:[{ is_user:false, mes:'沈星抵达。' }],
        getCurrentChatId:() => ctx.chatId, eventSource:events,
        eventTypes:new Proxy({}, {get:(_, key) => key}), chatCompletionSettings:{stream_openai:true} };
    const writer = {
        version:1, protocol:2,
        status:() => ({chatId:ctx.chatId, running:active > 0}),
        async analyze({signal}) {
            // A legacy writer reports running and deliberately ignores abort().
            const request = Promise.withResolvers();
            calls.push({signal, request, chatId:ctx.chatId});
            active++;
            try { return await request.promise; }
            finally { active--; }
        }
    };
    Object.assign(host, {
        SillyTavern:{getContext:() => ctx},
        sessionStorage:{getItem:() => JSON.stringify({enabled:true, every:1})},
        setTimeout(fn, delay) { timers.set(fn, now + delay); return fn; },
        clearTimeout(fn) { timers.delete(fn); },
        __haroMemory__:{enabled:true, stageWriting:() => true, prepareAnalysis:async () => true, hasSettledReply:() => true},
        __rubyHaro__:{writing:writer}
    });
    const env = {
        host, AbortController, Date:{now:() => now}, summaryEpoch:1, summaryTurn:null, summaryTimer:null, summaryStatus:{},
        quickDisposed:false, quickBusy:false, bigSummaryBusy:false, pendingWriteBusy:false, bigSummaryAbort:false,
        manualContinueState:{}, continueHostBusy:() => false, refreshSummaryProgress(){},
        bigSummaryContext:() => ctx, summaryChatScope:() => ctx.chatId,
        haroOwnsFollowups:() => true, readSummarySettings:() => ({autoByChat:{A:true,B:true}, count:2}),
        bigSummaryTargets:() => ctx.chat, summaryCustomApi(){},
        runBigSummary:async () => { archives.push(ctx.chatId); }, summaryFailure:assert.fail
    };
    const order = vm.runInNewContext('('+createHaroSummaryOrder.toString()+')()', env);
    const mount = vm.runInNewContext('('+mountRubyWriting.toString()+')', env);
    events.on('MESSAGE_RECEIVED', order.received);
    events.on('GENERATION_ENDED', order.end);
    const feature = mount({host, ctx, doc:{createElement:() => new Element()}, tabList:new Element(), tabButtons:[],
        scrollBody:body, selectTab(){}, activeTab:() => 'ruby', closePanel(){}, controls:() => ({}),
        scope:() => ctx.chatId, summaryPhase:order.phase, busy:() => false, estimate:s => s.length, skip:() => false});
    t.after(() => feature.dispose());
    const get = id => body.last.fields.get(id);
    const manual = () => get('run').onclick();
    const advance = async ms => {
        const until = now + ms;
        for (let i = 0; i < 1000; i++) {
            await flush();
            const next = [...timers].sort((a,b) => a[1]-b[1])[0];
            if (!next || next[1] > until) { now = until; return; }
            timers.delete(next[0]);
            now = next[1];
            next[0]();
        }
        assert.fail('轮询未退出');
    };
    const reply = () => {
        const chat = ctx.chat;
        chat.push({is_user:true, mes:'现在呢？'});
        env.summaryTurn = {chat,chatId:ctx.chatId,scope:ctx.chatId,epoch:1,length:chat.length};
        events.emit('GENERATION_STARTED','normal');
        events.emit('CHAT_COMPLETION_SETTINGS_READY',{messages:[{content:'<ta_rule_haro_memory>'}]});
        chat.push({is_user:false, mes:'沈星看见渡船靠岸。'});
        events.emit('GENERATION_ENDED');
        events.emit('MESSAGE_RECEIVED',chat.length-1,'normal');
    };
    const resolve = (i, text) => calls[i].request.resolve({
        chatId:calls[i].chatId, isCurrent:() => true,
        notes:{plot:text}, support:{plot:{floors:[0], confidence:1}}
    });
    return {ctx, host, events, order, calls, archives, writer, timers, manual, advance, reply, resolve, get,
        suspend(ms) { now += ms; }};
}

test('B18 从后台恢复时，先返回的过期结果不能绕过尚未执行的定时器', async t => {
    const h = fixture(t);
    h.manual();
    await h.advance(0);
    h.suspend(180001);
    h.resolve(0,'过期建议');
    await flush();
    assert.equal(h.calls[0].signal.aborted,true);
    assert.equal(h.timers.size,0);
    assert.equal(h.order.locked(),false);
    assert.doesNotMatch(h.get('preview').textContent,/过期建议/);
    assert.match(h.get('notice').textContent,/超时/);
});

test('B18 旧 RUBY 忽略取消，归档照常运行，晚到建议无效，下一轮恢复', async t => {
    const h = fixture(t);
    h.manual();
    await h.advance(179999);
    assert.equal(h.calls.length,1);
    assert.equal(h.order.locked(),true);
    assert.equal(h.calls[0].signal.aborted,false);
    await h.advance(1);
    assert.equal(h.calls[0].signal.aborted,true);
    assert.equal(h.writer.status().running,true);
    assert.equal(h.order.locked(),false);
    h.reply();
    await h.advance(400);
    assert.equal(h.order.phase(),'done');
    assert.deepEqual(h.archives,['A']);
    h.manual();
    await h.advance(120001);
    assert.equal(h.calls.length,1);
    assert.equal(h.timers.size,0);
    assert.match(h.get('notice').textContent,/跳过自动分析/);
    h.resolve(0,'过时建议');
    await h.advance(0);
    assert.doesNotMatch(h.get('preview').textContent,/过时建议/);
    assert.equal(h.calls.length,1);
    assert.equal(h.get('run').disabled,false);
    h.reply();
    await h.advance(2200);
    assert.equal(h.calls.length,2);
    assert.deepEqual(h.archives,['A','A']);
    h.resolve(1,'当前建议');
    await h.advance(0);
    assert.match(h.get('preview').textContent,/当前建议/);
    assert.equal(h.timers.size,0);
});

test('B18 同一旧引擎跨聊天不得回写，独立任务与新引擎仍持有正常锁', async t => {
    const h = fixture(t);
    h.manual();
    await h.advance(1000);
    Object.assign(h.ctx,{chatId:'B', chat:[{is_user:false,mes:'另一座城。'}], chatMetadata:{}});
    h.events.emit('CHAT_CHANGED');
    await h.advance(179000);
    h.reply();
    await h.advance(3000);
    assert.deepEqual(h.archives,['B']);
    assert.equal(h.calls.length,1);
    h.host.__rubyHaro__.writing = {...h.writer, status:() => ({chatId:'B',running:true})};
    assert.equal(h.order.locked(),true);
    h.host.__rubyHaro__.writing = h.writer;
    h.resolve(0,'旧档建议');
    await h.advance(0);
    assert.doesNotMatch(h.get('preview').textContent,/旧档建议/);
    h.writer.status = () => ({chatId:'B',running:true});
    assert.equal(h.order.locked(),true);
    h.manual();
    await h.advance(0);
    assert.equal(h.calls.length,1);
});
