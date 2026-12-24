import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';
import {EventEmitter} from 'node:events';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {bootHarness} from './host_fixture.mjs';
import {analysisSnapshot} from '../analysis_snapshot.js';
import {floorStamp} from '../backfill.js';
import {checkedWriter} from './experience/writer_fixture.mjs';
import {patchScopedWorkflow} from '../transam_scoped.js';
import {mountRubyWriting,createHaroSummaryOrder} from '../transam_ruby.js';

const source = 'const haroSummaryOrder = (' + createHaroSummaryOrder.toString() + ')();\n('+
    mountRubyWriting.toString()+')({\n    host, doc, ctx,';
const upgraded=patchScopedWorkflow(source);
const local=file=>new URL('../'+file,import.meta.url).href;

test('三红只替换可识别的成对脚本，保留定制、缺件、换行和重复升级',()=>{
    assert.ok(upgraded.includes('prepareArchiveRange') && upgraded.includes('prepareRubyRange'));
    for(const text of [source.replace('function graphBusy','function customBusy'),source.replace('let watchdog;','let watchdog; // user change'),
        source+source, source.slice(source.indexOf('mountRubyWriting')),upgraded]) {
        assert.equal(patchScopedWorkflow(text),text);
    }
    assert.equal(patchScopedWorkflow(source.replaceAll('\n','\r\n')),upgraded.replaceAll('\n','\r\n'));
});

async function session() {
    const text='沈星握着海蓝船票。';
    const chat=[{is_user:true,name:'林舟',mes:'检查船票',extra:{}},
        {is_user:false,name:'沈星',mes:'<ta_zh>'+text+'</ta_zh>',swipe_id:0,extra:{}}];
    const {ctx,idxSandbox:env,graph}=await bootHarness({chat,chatId:'harbor'});
    ctx.getCurrentChatId=()=>ctx.chatId;
    env.analysisSnapshot=analysisSnapshot;
    Object.assign(env.getSettings(),{analysisAccess:'public',enabled:true,activeSpeaker:'沈星',speakerMode:'manual',
        realtimeBuildMode:'inline',autoSeedProfileFromLore:false});
    const people=['沈星','陆离'];
    await graph.ingestEvent({event:{id:'evt_msg_1',messageId:1,swipe:0,participants:people,floorStamp:floorStamp(chat[1]),
        location:'渡口',timestamp:'2026/04/11 08:00'},
        facts:[{id:'ticket',content:text,entities:['沈星','海蓝船票']},{id:'secret',content:'抽屉暗号是晴天。',isSecret:true}],
        epistemicGrants:[...people.map(npcId=>({npcId,sourceType:'WITNESS',factId:'ticket'})),
            {npcId:'陆离',sourceType:'ACTOR',factId:'secret'}]}, {skipEmbedding:true});
    return {chat,ctx,env,api:env.window.__haroMemory__};
}

test('确实将目标批次交给哈啰，归档准备期间变更范围或候选时不启动总结',async()=>{
    const orderSource=upgraded.slice(upgraded.indexOf('function createHaroSummaryOrder'),upgraded.indexOf(')();\n('));
    for(const kind of ['ok','scope','swipe','gap']){
        const {ctx,api,chat}=await session();
        const timers=[], calls=[];
        let range=[0,1],archives=0,phase;
        const host={__haroMemory__:{...api,prepareScope:async req=>{
            calls.push(req.floors.join(','));
            const r=await api.prepareScope(req);
            if(kind==='scope')range=[1,0];
            if(kind==='swipe')chat[1].swipe_id=1;
            return kind==='gap'?{ready:false,canRun:false,reason:'gap'}:r;
        }}, setTimeout:(cb,ms)=>{timers.push([cb,ms]);return timers.length},clearTimeout(){}};
        const turn={scope:ctx.chatId,chatId:ctx.chatId,chat,epoch:1,length:1,lastRef:chat[0],lastMes:chat[0].mes};
        const fixture={host,summaryTurn:turn,summaryEpoch:1,summaryStatus:{},summaryTimer:null,quickDisposed:false,
            quickBusy:false,bigSummaryBusy:false,bigSummaryAbort:false,pendingWriteBusy:false,manualContinueState:{active:false},
            summaryChatScope:()=>ctx.chatId, bigSummaryContext:()=>ctx,continueHostBusy:()=>false,refreshSummaryProgress(){},
            readSummarySettings:()=>({autoByChat:{harbor:true},count:2}), bigSummaryTargets:()=>range.map(message_id=>({message_id})),
            summaryCustomApi(){},runBigSummary:async()=>{archives++},summaryFailure:e=>{phase=e.message},
            lastSyncedResolveKey:'',syncUnresolvedItems:async()=>{},haroOwnsFollowups:()=>true};
        const order=vm.runInNewContext('('+orderSource+')()',fixture);
        order.received(1,'normal');order.end();
        timers.find(([,ms])=>ms===400)[0]();
        await flush();await flush();
        assert.deepEqual(calls,['0,1'],phase);
        assert.equal(archives,kind==='ok'?1:0,kind+' '+phase);
    }
});

class Element extends EventEmitter {
    classList={add(){},remove(){}};
    dataset={};
    fields=new Map();
    addEventListener(...args){this.on(...args)}
    removeEventListener(...args){this.off(...args)}
    append(el){this.last=el}
    setAttribute() {}
    remove() {}
    querySelector(selector) {
        const name=selector.match(/data-rb="(.+)"/)[1];
        if(!this.fields.has(name))this.fields.set(name,{});
        return this.fields.get(name);
    }
}

const rubyDir=process.env.RUBY_SCOPE_DIR;
const linkedPreset=process.env.HARO_2102_PRESET || process.env.HARO_16018_PRESET;
if (rubyDir && linkedPreset) test('新三红、哈啰与 RUBY 使用真实联动入口，保持限权和顺序，过期建议不进入下一轮',async()=>{
    const {registerHooks}=await import('node:module');
    assert.equal(typeof registerHooks,'function','RUBY 联测需要 node:module.registerHooks，请使用 Node 22.15+ 或 24 LTS');
    const {ctx,chat,api,env}=await session();
    const {scripts}=JSON.parse(readFileSync(linkedPreset,'utf8')).extensions.tavern_helper;
    const mount=await checkedWriter(scripts.find(s=>s.content?.includes('function mountRubyWriting(')).content,local);
    const host=new Element(), events=new EventEmitter(), body=new Element(),tabs=new Element();
    const stage=[],calls=[];
    Object.assign(ctx,{eventTypes:new Proxy({},{get:(_,name)=>name}),eventSource:events,characterId:0,
        characters:[{name:'沈星',avatar:'demo.png'}],
        extensionSettings:{RubyAnalyzer:{global:{summaryProvider:'haro'},ui:{ignoreLatestFloor:false,pureManualRun:false}}}});
    const bridge={...api};
    for(const op of ['prepareScope','acquireAnalysis','getAnalysisSnapshot']){
        bridge[op]=r=>{stage.push(op);return api[op](r)};
    }
    Object.assign(host,{SillyTavern:{getContext:()=>ctx},__haroMemory__:bridge,dispatchEvent:e=>host.emit(e.type,e),
        sessionStorage:{getItem:()=>null,setItem(){}},setTimeout(){return 1},clearTimeout(){}});
    // In the WebView all three components see the same busy callback. The
    // offline host, the Node ESM loader and the Haro VM use separate globals.
    globalThis.__taRubyAnalysisBusy=env.__taRubyAnalysisBusy=id=>host.__taRubyAnalysisBusy?.(id);
    let gate;
    const reply=JSON.stringify({character:{text:'如果沈星仍握着海蓝船票，可以摩挲票角。',evidence:['E1'],confidence:.91}});
    globalThis.window=host;globalThis.__haroMemory__=bridge;
    globalThis.fetch=async()=>assert.fail('network disabled');
    globalThis.fakeModel=async req=>{calls.push(req);stage.push('request');return gate?gate.promise:reply;};
    registerHooks({load(url,opts,next){if(url.endsWith('/src/ai.js'))return {shortCircuit:true,format:'module',
        source:'export const callModel=globalThis.fakeModel;'};return next(url,opts);}});
    const engine=await import(pathToFileURL(resolve(rubyDir,'src/engine.js')));
    engine.initEngine();
    host.__rubyHaro__={writing:{version:1,protocol:2,scope:engine.writingScope,status:engine.writingStatus,
        activeOutputs:engine.writingOutputs,analyze:engine.analyzeForWriting}};
    const feature=mount({host,ctx,doc:{createElement:()=>new Element()},tabList:tabs,tabButtons:[],scrollBody:body,
        controls:()=>({auto:true,pace:'high'}),selectTab(){},activeTab:()=> 'ruby',closePanel(){},scope:()=>ctx.chatId,
        busy:()=>false,skip:()=>false,estimate:s=>s.length});
    tabs.last.onclick();
    const field=k=>body.last.fields.get(k);
    field('use').checked=true;body.last.emit('change');
    const ask=async()=>{field('run').onclick();await flush();await flush()};
    await ask();
    assert.equal(calls.length,1,field('notice').textContent);
    assert.deepEqual(stage.slice(0,4),['prepareScope','acquireAnalysis','getAnalysisSnapshot','request']);
    assert.ok(JSON.stringify(calls).includes('海蓝船票'));
    assert.ok(!JSON.stringify(calls).includes('晴天'));
    assert.match(field('preview').textContent,/摩挲/);
    gate=Promise.withResolvers();
    await ask();
    assert.equal(calls.length,2);
    assert.equal(env.rubyBusy(ctx.chatId),true);
    chat[1].swipe_id=1;
    gate.resolve(reply);await flush();await flush();
    assert.doesNotMatch(field('preview').textContent,/摩挲/);
    assert.equal(env.rubyBusy(ctx.chatId),false);
    env.getSettings().analysisAccess='off';
    await ask();assert.equal(calls.length,2);
    feature.dispose?.();

    // A previous P36 already announced the writer as busy before calling
    // analyze(). Waiting for that same writer would block its own analysis.
    gate=null;
    env.getSettings().analysisAccess='public';
    chat[1].swipe_id=0;
    const legacy=mountRubyWriting({host,ctx,doc:{createElement:()=>new Element()},tabList:tabs,tabButtons:[],scrollBody:body,
        controls:()=>({auto:true,pace:'high'}),selectTab(){},activeTab:()=> 'ruby',closePanel(){},scope:()=>ctx.chatId,
        busy:()=>false,skip:()=>false,estimate:s=>s.length});
    tabs.last.onclick();
    field('use').checked=true;body.last.emit('change');
    await ask();
    assert.equal(calls.length,3,field('notice').textContent);
    assert.match(field('preview').textContent,/摩挲/);
    assert.equal(env.rubyBusy(ctx.chatId),false);
    assert.ok(!JSON.stringify(calls).includes('晴天'));
    legacy.dispose?.();
});
