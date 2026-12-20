import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { setImmediate as flush } from 'node:timers/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { checkedFactories } from './experience/writer_fixture.mjs';
import { createHaroSummaryOrder as oldOrder, mountRubyWriting as oldMount } from '../transam_ruby.js';
import { patchHistoryHandoff } from '../transam_history.js';

// CI can run the actual review helper and both schedulers without a preset.
// Release runs also use the embedded archive, parser, abort and writer functions.
let createHaroSummaryOrder=oldOrder,mountRubyWriting=oldMount;
const requested = process.env.HARO_SEQUENCE_TEST_PRESET || process.argv[2];
const preset = requested || [
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url),
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.1.json', import.meta.url),
].find(existsSync);
let source = readFileSync(new URL('../transam_followup_review.js', import.meta.url),'utf8');
if (preset) {
    const p = JSON.parse(readFileSync(preset,'utf8').replace(/^\uFEFF/,''));
    assert.ok(patchHistoryHandoff(p, () => '').reviewReady);
    source = p.extensions.tavern_helper.scripts.find(s=>s.content.includes('/* P32-haro-review */')).content;
    const embedded = source.replaceAll('\r\n', '\n');
    ({createHaroSummaryOrder,mountRubyWriting}=await checkedFactories(embedded,n=>new URL('../'+n,import.meta.url)));
    for (const fn of [createHaroSummaryOrder, mountRubyWriting]) {
        assert.ok(embedded.includes(fn.toString().replaceAll('\r\n', '\n')), '预设调度函数未同步升级 ' + fn.name);
    }
}
const helpers = ['createHaroFollowupReview'];
if (preset) helpers.push('assertSummaryChat','assertSummaryBatchWritable','bigSummaryEntries','stripLegacyOpenLine',
    'bigSummaryOriginal','bigSummaryFingerprint','bigSummaryText','bigSummaryRows','summaryUncoveredFloors',
    'parseBigSummary','writeSummaryWorldbook','runSingleSummaryBatch','runBigSummary','createSummaryAbortError',
    'isSummaryAbortError','triggerBigSummaryAbort','haroOwnsFollowups','readHaroConsoleState');
const code = helpers.map(name => {
    const found = source.match(new RegExp('^(?:async )?function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}', 'gm'));
    // The stock console declares isSummaryAbortError twice in this scope.
    assert.equal(found?.length,name==='isSummaryAbortError' ? 2 : 1,name);
    return found.at(-1);
}).join('\n');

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

const key = 'ta_big_summary_v1';
const quote = '沈星答应明晚归还钥匙。';
const candidate = {floor:2, kind:'promise', action:'add', quote};

// Minimal archive for CI. The release fixture replaces this function with
// the preset's own runBigSummary and runs the exact same timing assertions.
async function archiveFixture() {
    bigSummaryBusy = true;
    const floors = [1,2], batch = 'batch', chat = ctx.chat;
    const targets = chat.slice(1,3);
    const review = haroOwnsFollowups() && createHaroFollowupReview({chat,scope:'A'},'A',
        targets.map(r => ({floor:r.message_id,role:r.role,text:r.message})),targets,
        new Map(targets.map(r => [r.message_id,bigSummaryFingerprint(r)])));
    try {
        const response = JSON.parse(await summaryGenerateRawOrKernel());
        if (review) review.collect(response.haro_review,new Set(floors));
        await resolveThFn('updateWorldbookWith')('book',()=>response.events);
        await resolveThFn('setChatMessages')(floors.map(message_id=>({message_id,is_hidden:true,extra:{[bigSummaryKey]:{batch}}})));
        await ctx.saveChat();
        const failed = review && !await review.commit('book',batch,floors);
        emitTaBridgeEvent('transam:big-summary-batch');
        if (failed) throw Error('复核失败');
    } finally { bigSummaryBusy = false; }
}

function harness(t, {linked = true, candidates = [candidate]} = {}) {
    let now = 0, book = [], saved = false;
    const trace = [], timers = new Map(), errors = [], calls = [];
    const graph = Promise.withResolvers(), review = Promise.withResolvers();
    const events = new EventEmitter(), body = new Element(), host = new Element();
    const row = (i,message) => ({message_id:i,message,mes:message,is_user:i%2===1,swipe_id:0,
        role:i%2 ? 'user' : 'assistant',name:i%2 ? '玩家' : '沈星',extra:{}});
    const chat = [row(0,'开场。'),row(1,'什么时候还？'),row(2,quote),row(3,'晚安。')];
    const ctx = {chat,chatId:'A',mainApi:'openai',chatMetadata:{[key]:{book:'book',ownerChatId:'A'}},
        eventSource:events,eventTypes:new Proxy({},{get:(_,k)=>k}),getCurrentChatId:()=>ctx.chatId,
        saveMetadata:async()=>{},saveChat:async()=>{trace.push('save');}};
    Object.assign(host,{
        crypto:globalThis.crypto,
        SillyTavern:{getContext:()=>ctx},sessionStorage:{getItem:()=>JSON.stringify({enabled:true,every:1})},
        setTimeout(fn,ms){timers.set(fn,now+ms);return fn;},clearTimeout(fn){timers.delete(fn);},
        __haroMemory__:{v:1,enabled:linked,stageWriting:()=>true,hasSettledReply:()=>true,isBusy:()=>false,
            prepareAnalysis(){trace.push('graph');return graph.promise;},
            async applyFollowupReview(request){
                trace.push('review');
                calls.push(request);
                if (await review.promise && request.isCurrent()) {
                    saved = true;
                    trace.push('written');
                    return true;
                }
                return false;
            }},
        __rubyHaro__:{writing:{version:1,protocol:2,status:()=>({chatId:ctx.chatId}),async analyze(){
            trace.push(saved?'ruby-current':'ruby-before-write');
            return {chatId:ctx.chatId,isCurrent:()=>true,notes:{},support:{}};
        }}}
    });
    const services = {
        getWorldbook:async()=>book,getChatMessages:()=>chat,
        updateWorldbookWith:async(_,write)=>{book=write(book);trace.push('archive');},
        setChatMessages:async rows=>{for (const r of rows) Object.assign(chat[r.message_id],r);}
    };
    const env = {
        host,ctx,AbortController,Date:{now:()=>now},root:{hidden:false},bigSummaryKey:key,
        quickDisposed:false,quickBusy:false,bigSummaryBusy:false,bigSummaryAbort:false,pendingWriteBusy:false,
        activeSummaryBatchAbort:null,activeSummaryIsAuto:false,summaryEpoch:1,summaryTimer:null,summaryStatus:{},
        summaryTurn:{chat,chatId:'A',scope:'A',length:chat.length,epoch:1},lastSyncedResolveKey:'',
        manualContinueState:{},continueHostBusy:()=>false,refreshSummaryProgress(){},summaryFailure:e=>errors.push(e.message),
        summaryChatScope:()=>ctx.chatId,bigSummaryContext:()=>ctx,summaryCustomApi(){},
        readSummarySettings:()=>({count:2,autoByChat:{A:true}}),bigSummaryTargets:()=>chat.slice(1,3),
        bigSummaryAllEligible:()=>chat.slice(1,3),bigSummaryKeepFloors:()=>2,bigSummaryRequestMark:'ARCHIVE',
        resolveThFn:name=>services[name] || (()=>{}),resolveActiveSummaryBookName:()=>({bookName:'book'}),
        syncChatWorldbookBinding(){},renderSummaryRunState(){},settleSummaryHostGeneratingState(){},
        ensureSummaryBranchIsolation:async()=>{},restoreOrphanedSummaryFloors:async()=>0,
        matchesFold:()=>false,stripSummaryThinkingAndPreamble:v=>v,normalizeSummaryField:v=>String(v||'').trim(),
        tryParseJsonWithRepair:JSON.parse,MAX_SUMMARY_CONTINUATIONS:2,
        syncUnresolvedItems:async()=>{trace.push('legacy');},isStoryRow:()=>true,bigSummaryPendingEntry:()=>null,
        extractLegacyPendingFromEvents:()=>[],bigSummaryPendingName:'old',formatPendingEntryContent:()=>'',mergeSummaryOpenItems:()=>[],
        bigSummaryFingerprint:r=>r.message,bigSummaryRows:()=>chat,haroOwnsFollowups:()=>host.__haroMemory__.enabled,
        async summaryGenerateRawOrKernel(){
            trace.push('request');
            return JSON.stringify({events:[{from:1,to:2,title:'借钥匙',facts:quote}],haro_review:candidates,open_items:[]});
        },
        emitTaBridgeEvent:name=>trace.push(name)
    };
    const fallback = preset ? '' : 'var runBigSummary = '+archiveFixture.toString()+';';
    vm.runInNewContext(code+'\n'+fallback+'\nvar haroSummaryOrder = ('+createHaroSummaryOrder.toString()+')();',env);
    const order = env.haroSummaryOrder;
    events.on('MESSAGE_RECEIVED',order.received);
    events.on('GENERATION_ENDED',order.end);
    const feature = mountRubyWriting({host,ctx,doc:{createElement:()=>new Element()},tabList:new Element(),tabButtons:[],
        scrollBody:body,selectTab(){},activeTab:()=>'ruby',closePanel(){},scope:()=>ctx.chatId,
        summaryPhase:order.phase,busy:()=>env.bigSummaryBusy,skip:()=>false,estimate:s=>s.length,controls:()=>({})});
    t.after(()=>feature.dispose());
    const advance = async ms => {
        const until = now+ms;
        await flush();
        for (let i=0;i<400;i++){
            const next = [...timers].sort((a,b)=>a[1]-b[1])[0];
            if (!next || next[1]>until) {now=until;return;}
            timers.delete(next[0]);
            now=next[1];
            next[0]();
            await flush();
        }
        assert.fail('无限轮询');
    };
    events.emit('GENERATION_STARTED','normal');
    events.emit('CHAT_COMPLETION_SETTINGS_READY',{messages:[{role:'system',content:'<ta_rule_haro_memory>'}]});
    chat.push(row(4,'明天见。'));
    events.emit('GENERATION_ENDED');
    events.emit('MESSAGE_RECEIVED',4,'normal');
    return {env,trace,errors,calls,graph,review,order,timers,advance,manual:()=>body.last.fields.get('run').onclick()};
}

const before = ['graph','request','archive','save','review'];
const batchNotice = 'transam:big-summary-batch';
test('建图和查漏写入分别等待，归档只请求一次，RUBY 只看到写入后的结果',async t=>{
    const h = harness(t);
    await h.advance(4000);
    assert.deepEqual(h.trace,['graph']);
    h.graph.resolve(true);
    await h.advance(5000);
    h.manual();
    await h.advance(14000);
    assert.deepEqual(h.errors,[]);
    assert.deepEqual(h.trace,before);
    assert.equal(h.order.phase(),'waiting');
    assert.equal(h.env.bigSummaryBusy,true);
    assert.equal(h.calls[0].isCurrent(),true);
    assert.deepEqual([...h.calls[0].floors],[1,2]);
    assert.deepEqual(structuredClone(h.calls[0].items),[candidate]);
    h.review.resolve(true);
    await h.advance(3000);
    assert.deepEqual(h.trace,[...before,'written',batchNotice,'graph','ruby-current']);
    assert.equal(h.order.phase(),'done');
    assert.equal(h.timers.size,0);
});

test('复核失败、停用、超时、换聊天或换页时不抢跑，迟到结果不重启 RUBY',async t=>{
    for (const action of ['false','throw','pause','timeout','chat','swipe']) {
        const h = harness(t);
        h.graph.resolve(true);
        await h.advance(4000);
        assert.deepEqual(h.trace,before,action);
        if (action==='pause') h.env.host.__haroMemory__.enabled=false;
        if (action==='swipe') h.env.ctx.chat[2].swipe_id=1;
        if (action==='chat') { h.env.ctx.chatId='B'; h.env.ctx.eventSource.emit('CHAT_CHANGED'); }
        if (action==='timeout') {
            await h.advance(31000);
            assert.equal(h.calls[0].signal.aborted,true);
            assert.equal(h.env.bigSummaryBusy,false);
        }
        if (action==='throw') h.review.reject(Error('写入失败'));
        else h.review.resolve(action!=='false');
        await h.advance(305000);
        assert.equal(h.calls[0].isCurrent(),false);
        assert.equal(h.env.bigSummaryBusy,false);
        assert.notEqual(h.order.phase(),'done');
        assert.equal(h.timers.size,0);
        assert.ok(h.env.ctx.chat[2].is_hidden);
        assert.deepEqual(h.trace.filter(s=>s!==batchNotice),before,action);
    }
});

if (preset) test('归档后手动中止复核会立即解锁，旧回调失效且不会自动调用 RUBY',async t=>{
    const h = harness(t);
    h.graph.resolve(true);
    await h.advance(3000);
    assert.deepEqual(h.trace,before);
    h.env.stopSummaryHostGeneration = () => {};
    h.env.triggerBigSummaryAbort();
    await h.advance(0);
    assert.equal(h.calls[0].signal.aborted,true);
    assert.equal(h.calls[0].isCurrent(),false);
    assert.equal(h.order.phase(),'failed');
    assert.equal(h.env.bigSummaryBusy,false);
    assert.equal(h.env.activeSummaryBatchAbort,null);
    h.review.resolve(true);
    await h.advance(4000);
    assert.deepEqual(h.trace,[...before,batchNotice]);
    assert.equal(h.timers.size,0);
});

test('没有候选时无需额外等待，暂停哈啰时仍保留三红独立清理',async t=>{
    const h = harness(t,{candidates:[]});
    h.graph.resolve(true);
    await h.advance(5000);
    assert.deepEqual(h.trace,['graph','request','archive','save',batchNotice,'graph','ruby-before-write']);
    assert.equal(h.order.phase(),'done');
    const old = harness(t,{linked:false});
    await old.advance(5000);
    assert.deepEqual(old.errors,[]);
    assert.deepEqual(old.trace,['legacy','request','archive','save',batchNotice]);
    assert.equal(old.order.phase(),'done');
});
