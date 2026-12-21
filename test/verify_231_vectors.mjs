import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {EmbeddingService} from '../embedding_service.js';
import {bootHarness} from './host_fixture.mjs';
import {testProviderApi} from '../provider_api.js';

const config={mode:'openai-compatible',baseUrl:'https://vector.invalid/v1',model:'test',apiFormat:'openai'};
const app='st-epistemic-graph-rag';
function service(t, reply) {
    const old=globalThis.fetch;
    const calls=[];
    globalThis.fetch=async (url,options)=>{
        assert.equal(url,'https://vector.invalid/v1/embeddings');
        const {input}=JSON.parse(options.body);
        calls.push(input);
        const answer=await reply?.(input,options.signal);
        if (answer) return answer;
        // Return a permutation to exercise attribution of distinct scene queries.
        return Response.json({data:input.map((_,index)=>({index,embedding:[1,index+1,3]})).reverse()});
    };
    const provider=new EmbeddingService({config});
    t.after(()=>{provider.invalidateConfig();globalThis.fetch=old;});
    return {provider,calls};
}

async function setup() {
    const chat=[{is_user:false,name:'沈星',mes:'<ta_zh>沈星把钥匙藏在阁楼。</ta_zh>'},
        {is_user:true,name:'林舟',mes:'你把钥匙藏在哪里？'}];
    const h=await bootHarness({chat,chatId:'vector-test'});
    const e=h.idxSandbox;
    Object.assign(e,{setTimeout,clearTimeout});
    Object.assign(e.getSettings(),{speakerMode:'manual',activeSpeaker:'沈星',autoSeedProfileFromLore:false,autoHideCoveredFloors:false,vectorApi:config});
    return {...h,env:e,chat};
}

test('旧设置一次升级，人工填写的时限与旧向量配置保留，重读不再覆盖',async()=>{
    const {env,wandActions:actions}=await setup();
    const current=env.getSettings();
    assert.equal(current.vectorTimeoutMs,3000);
    for(const old of [1500,'2500',970,3800]){
        const settings={vectorApi:{...config},vectorTimeoutMs:old};
        env.extension_settings[app]=settings;
        assert.equal(env.getSettings().vectorTimeoutMs,[970,3800].includes(old)?old:3000);
        assert.equal(env.getSettings().vectorWaitMode,[970,3800].includes(old)?'fixed':'auto');
        assert.deepEqual(env.getSettings().vectorApi,config);
        await actions.saveConfig({vectorTimeoutMs:1500,vectorWaitMode:'fixed'});
        assert.equal(env.getSettings().vectorTimeoutMs,1500);
        assert.equal(env.getSettings().vectorWaitMode,'fixed');
        await actions.saveConfig({vectorTimeoutMs:18000,vectorWaitMode:'bad'});
        assert.equal(env.getSettings().vectorTimeoutMs,10000);
        assert.equal(env.getSettings().vectorWaitMode,'fixed');
    }
});

test('自适应按最近的接口耗时调整、持续慢时缩短，固定与极速不受历史影响',t=>{
    const {provider:p}=service(t);
    assert.equal(p.queryBudget(3000),3000);
    p._latencies=[1900];
    assert.equal(p.queryBudget(3000),3000);
    p._latencies.push(2100);
    assert.equal(p.queryBudget(6000),6000);
    assert.equal(p.queryBudget(1200),1200);
    p._latencies=[170,220,210,180];
    assert.equal(p.queryBudget(3000),600);
    p._latencies=[1750,1920,2050];
    assert.ok(p.queryBudget(3000)>2050);
    assert.equal(p.queryBudget(90),90);
    p._latencies=[...Array(11).fill(120),1950];
    assert.ok(p.queryBudget(3000)>1950,'P90 之外刚到的慢样本也应影响下一轮');
    p._latencies=[3450,6000,3700];
    assert.equal(p.queryBudget(3000),400);
    assert.equal(p.queryBudget(3000,'fixed'),3000);
    assert.equal(p.queryBudget(3000,'fast'),0);
    p.invalidateConfig();
    assert.equal(p.queryBudget(3000),3000);
});

test('自动模式初次等满配置额度前可用的向量立即参与排序，保存或重读设置不损失额度',async t=>{
    const {env,wandActions:actions}=await setup();
    const gate=Promise.withResolvers();
    const {provider,calls}=service(t,()=>gate.promise);
    await actions.saveConfig({vectorTimeoutMs:3000, vectorWaitMode:'auto'});
    env.extension_settings[app]=JSON.parse(JSON.stringify(env.getSettings()));
    let clock=0,deadline;
    env.performance.now=()=>clock;
    env.setTimeout=(fn,ms)=>{deadline={fn,at:clock+ms};return deadline;};
    env.clearTimeout=()=>{};
    const trace={floor:8};
    const lookup=env.turnVectorLookup(env.getSettings(),trace,'vector-test',()=>true);
    const request=lookup.queryVector(provider,'第八楼测试内容');
    await request.dispatched;
    assert.equal(deadline.at,3000);
    clock=1900;
    if (clock>=deadline.at) deadline.fn();
    gate.resolve();
    const result=await request;
    assert.ok(result?.length);
    lookup.finish(true);
    assert.equal(calls.length,1);
    assert.match(trace.flowNote,/自动调节.*设置上限 3000 ms.*本轮共同上限 3000 ms.*等待 1900 ms.*向量已参与排序/);
    assert.doesNotMatch(trace.flowNote,/未及时返回|第八楼测试内容/);
});

test('自动调节、固定和仅缓存使用同一套策略，自动缩短时说明实际回退原因',async t=>{
    const {env}=await setup();
    const gate=Promise.withResolvers();
    const {provider}=service(t,()=>gate.promise);
    void provider.spaceId;
    provider._latencies=[120,170,180];
    const plan=mode=>env.vectorWaitPlan({vectorWaitMode:mode,vectorTimeoutMs:3000},provider).budget;
    assert.equal(plan('auto'),600);
    assert.equal(plan('fixed'),3000);
    assert.equal(plan('fast'),0);
    const trace={floor:8};
    const lookup=env.turnVectorLookup(env.getSettings(),trace,'vector-test',()=>true);
    let timeout;
    env.performance.now=()=>0;
    env.setTimeout=(fn,ms)=>{timeout={fn,ms};return timeout;};
    env.clearTimeout=()=>{};
    const pending=lookup.queryVector(provider,'迟到的向量');
    await pending.dispatched;
    assert.equal(timeout.ms,600);
    timeout.fn();
    assert.equal(await pending,null);
    lookup.finish(false);
    assert.match(trace.flowNote,/自动调节.*设置上限 3000 ms.*本轮共同上限 600 ms.*使用本地检索.*固定上限/);
    gate.resolve();
    await provider.yieldToQueries();
});

test('多角色同轮先去重再批量请求，按原索引归还，缓存和日志不串用',async t=>{
    const {provider,calls}=service(t);
    const {env}=await setup();
    const trace={floor:3};
    const lookup=env.turnVectorLookup(env.getSettings(),trace,'A',()=>true);
    const ask=text=>lookup.queryVector(provider,text);
    const results=await Promise.all([ask('本人看到的信件'),ask('听说的不同版本'),ask('本人看到的信件')]);
    lookup.finish(true);
    assert.deepEqual(calls,[['本人看到的信件','听说的不同版本']]);
    assert.deepEqual(results.map(v=>v[1]),[1,2,1]);
    assert.match(trace.flowNote,/新发起 1 批.*合并或复用 1/);
    assert.doesNotMatch(trace.flowNote,/信件|版本|vector.invalid/);
    const hot=env.turnVectorLookup({vectorWaitMode:'fast'},trace,'A',()=>true);
    assert.equal((await hot.queryVector(provider,'听说的不同版本'))[1],2);
    assert.equal(await hot.queryVector(provider,'还没有向量的新输入'),null);
    hot.finish(true);
    assert.equal(calls.length,1);
    assert.match(trace.flowNote,/缓存命中 1/);
});

test('超时后同一聊天复用在途请求，后台补齐让行，未发出的取消批次保持取消',async t=>{
    const gate=Promise.withResolvers();
    const {provider,calls}=service(t,async inputs=>{if(inputs[0]==='等候') await gate.promise;});
    const {env,wandActions}=await setup();
    const trace={floor:5};
    const short=env.turnVectorLookup({vectorWaitMode:'fixed',vectorTimeoutMs:80},trace,'vector-test',()=>true);
    const first=short.queryVector(provider,'等候');
    await tick();
    const c=new AbortController();
    const work=provider.embedTexts(['维护'],{maintenance:true});
    const cancelled=provider.embedTexts(['已取消'],{maintenance:true,signal:c.signal});
    c.abort();
    assert.deepEqual(await cancelled,[null]);
    assert.equal(await first,null);
    short.finish(false);
    assert.match(trace.flowNote,/向量未及时返回/);
    const frozen=trace.flowNote;
    const retry=env.turnVectorLookup({vectorTimeoutMs:2500},{floor:5},'vector-test',()=>true);
    const joined=retry.queryVector(provider,'等候');
    await tick();
    assert.deepEqual(calls,[['等候']]);
    gate.resolve();
    assert.ok(await joined);
    assert.ok((await work)[0]);
    const late=wandActions.getLogs('vector-test').timeline.filter(r=>r.code==='vectorLate');
    assert.equal(late.length,1);
    assert.match(late[0].detail,/耗时毫秒/);
    assert.equal(trace.flowNote,frozen);
    assert.deepEqual(calls,[['等候'],['维护']]);
    assert.equal(provider.foregroundBusy,false);
});

test('降级后接口才返回 429 时，时间线记录 HTTP 状态并且不写入请求或响应原文',async t=>{
    const gate=Promise.withResolvers();
    const {provider}=service(t,async()=>{
        await gate.promise;
        return Response.json({error:{message:'不可写入的服务信息'}},{status:429});
    });
    provider._warnThrottled=()=>{};
    const {env,wandActions}=await setup();
    const trace={floor:5};
    const lookup=env.turnVectorLookup({vectorWaitMode:'fixed',vectorTimeoutMs:80},trace,'vector-test',()=>true);
    const wait=lookup.queryVector(provider,'不可写入的查询原文');
    await tick();
    const settled=provider.yieldToQueries();
    assert.equal(await wait,null);
    lookup.finish(false);
    gate.resolve();
    await settled;
    await tick();
    const late=wandActions.getLogs().timeline.find(r=>r.code==='vectorLateFailure');
    assert.equal(late?.issue,true);
    assert.match(late.detail,/HTTP 429/);
    assert.doesNotMatch(JSON.stringify(late)+trace.flowNote,/不可写入|vector.invalid/);
});

test('发包前图谱已修改时取消当前批次，避免发送过时视角',async t=>{
    const {provider,calls}=service(t);
    const {env}=await setup();
    let version=1;
    const lookup=env.turnVectorLookup(env.getSettings(),{floor:3},'vector-test',()=>true);
    const result=lookup.queryVector(provider,'旧视角',()=>version===1);
    version++;
    assert.equal(await result,null);
    assert.equal(calls.length,0);
});

test('旧连接忽略取消仍不能把向量写回新配置，换聊天不能合并不同的在途请求',async t=>{
    const gate=Promise.withResolvers();
    const {provider,calls}=service(t,async()=>{await gate.promise;});
    const a=provider.startQueries(['内容'],{scope:'甲'})[0];
    const b=provider.startQueries(['内容'],{scope:'乙'})[0];
    await tick();
    assert.equal(calls.length,2);
    provider.invalidateConfig();
    for(const row of [a,b]) assert.equal((await row.promise).failure.kind,'changed');
    gate.resolve();
    await tick();
    assert.equal(provider.cache.size,0);
    assert.equal(provider.foregroundBusy,false);
    assert.equal(provider._queries.size,0);
});

test('前置准备即使用去 1550 毫秒也会发起请求，本地评分在响应到达前进行',async t=>{
    const gate=Promise.withResolvers(), started=Promise.withResolvers();
    const {provider,calls}=service(t,async()=>{started.resolve();await gate.promise;});
    const {env,graph:g,chat,wandActions:ui}=await setup();
    g.embedder=provider;
    g.registerNpc('沈星');
    await g.ingestEvent({event:{id:'e',messageId:0,participants:['沈星']},
        facts:[{id:'f',content:'沈星把钥匙藏在阁楼。',embedding:new Float32Array([1,1,3]),embeddingSpace:provider.spaceId}],
        epistemicGrants:[{npcId:'沈星',factId:'f',sourceType:'ACTOR'}]},{skipEmbedding:true});
    const setupTime=1550;
    let time=0,scored=false;
    env.performance.now=()=>time;
    const original=g.retrieveContextForNpc.bind(g);
    g.retrieveContextForNpc=opts=>{time=setupTime;return original(opts);};
    const fact=g.facts.get('f');
    const order=fact.orderIndex;
    Object.defineProperty(fact,'orderIndex',{configurable:true,get(){
        if (calls.length) scored=true;
        return order;
    }});
    Object.assign(env.getSettings(),{vectorTimeoutMs:1500,vectorWaitMode:'fixed'});
    const turn=env.epistemicGraphInterceptor(structuredClone(chat),8192,()=>assert.fail('被拦截'),'normal');
    await Promise.race([started.promise,turn]);
    await tick();
    const inFlight=scored;
    gate.resolve();
    await turn;
    assert.equal(calls.length,1);
    assert.equal(inFlight,true);
    const rec=ui.getLogs().entries.find(e=>e.kind==='recall');
    assert.equal(rec.usedVector,true);
    assert.match(rec.stats.diagnostics,/本地准备 1550 ms/);
    assert.doesNotMatch(rec.stats.diagnostics,/未及时返回/);
});

test('连接测试与模拟召回共用实际适配器，模拟正文只用固定样本',async t=>{
    const {calls}=service(t);
    const info={loadTest:true};
    await testProviderApi('vector',config,{chat:[{mes:'绝不发送的聊天'}]},'',info);
    await testProviderApi('vector',config,{});
    assert.equal(calls.length,2);
    assert.equal(calls[0].length,1);
    assert.doesNotMatch(calls[0][0],/绝不发送/);
    assert.equal(info.inputChars,calls[0][0].length);
    assert.ok(info.elapsedMs>=0 && info.inputChars>=250);
    assert.equal(calls[1][0],'SYNTHETIC_LOCAL_TEST');
});
