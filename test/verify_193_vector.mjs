import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {EmbeddingService} from '../embedding_service.js';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {bootHarness} from './host_fixture.mjs';

const owner = '沈星', other = '陆离', truth = '沈星把铜钥匙收进了伞套。', rumor = '陆离只听说那是一件外套。';
const config = model => ({mode:'openai-compatible',apiFormat:'openai',baseUrl:'https://mock.invalid',model});
const reply = (texts,dimension=3) => Response.json({data:texts.map((s,index) => ({
    index,embedding:Array.from({length:dimension},(_,i)=>Number(i === (s.includes('外套') ? 1 : 0)))
})).reverse()});
function intercept(t,handler) {
    const calls = [];
    t.mock.method(globalThis,'fetch',(_,init) => {
        const {model,input} = JSON.parse(init.body);
        const request = {model,input,signal:init.signal};
        calls.push(request);
        return handler(request,calls.length);
    });
    return calls;
}
function add(graph,id,{skip=false,distorted=false,embedding}={}) {
    const messageId=graph.facts.size;
    return graph.ingestEvent({
        event:{id:'event-'+id,messageId,participants:[owner,other]},
        facts:[{id,content:truth+id,embedding}],
        epistemicGrants:[{npcId:owner,factId:id,sourceType:'ACTOR'},
            ...(distorted ? [{npcId:other,factId:id,sourceType:'HEARSAY',sourceNpc:owner,distortedContent:rumor}] : [])]
    }, {skipEmbedding:skip});
}
async function host() {
    const h=await bootHarness({chat:[{name:owner,mes:truth}]});
    const env=h.idxSandbox;
    const api=env.getSettings();
    api.vectorApi=config('A');
    // The harness normally uses an offline stub. Keep the host's reference
    // and install the production service against an entirely mocked fetch.
    const service=vm.runInNewContext('embedder',env);
    delete service.spaceId;
    delete service.enabled;
    Object.setPrototypeOf(service,EmbeddingService.prototype);
    Object.assign(service,new EmbeddingService({getConfig:()=>api.vectorApi}));
    h.graph.embedder=service;
    h.ctx.saveMetadata=async()=>{};
    return {...h,env,service,api};
}

test('请求期间切换模型或反复切回，旧向量、缓存与探针都不能绑定给新空间', async t => {
    let api=config('A');
    const service=new EmbeddingService({getConfig:()=>api}), graph=new Graph(service);
    let entered=Promise.withResolvers(), release=Promise.withResolvers();
    intercept(t, async ({input}) => { entered.resolve(); await release.promise; return reply(input); });
    const adding=add(graph,'f');
    await entered.promise;
    api=config('B');
    release.resolve();
    await adding;
    assert.equal(graph.facts.get('f').embedding,null);
    assert.equal(service.cache.size,0);
    entered=Promise.withResolvers();
    release=Promise.withResolvers();
    const probe = service.probeLegacySpace([{text:truth,embedding:[1,0,0]}]);
    await entered.promise;
    api=config('A');
    service.invalidateConfig();
    api=config('B');
    service.invalidateConfig();
    release.resolve();
    assert.notEqual((await probe).status,'matched');
    assert.equal(service.cache.size,0);
});

test('429 结束整项任务，按 Retry-After 暂停重发，期限过后可重试',async t=>{
    let now=100000;
    t.mock.method(Date,'now',()=>now);
    const calls=intercept(t,({input},n)=>n===1 ? new Response('',{status:429,headers:{'Retry-After':'10'}}) : reply(input));
    const service=new EmbeddingService({config:config('A')});
    const data=Array.from({length:37},(_,i)=>truth+i);
    assert.ok((await service.embedTexts(data,{batchSize:12})).every(v=>v===null));
    assert.deepEqual(calls.map(r=>r.input.length),[12]);
    now+=9999;
    await assert.rejects(service.embedText(rumor,{strict:true}),/限流/);
    assert.equal(calls.length,1);
    now++;
    assert.deepEqual([...(await service.embedText(rumor))],[0,1,0]);
    assert.equal(calls.length,2);
});

test('同一批的多个请求出现维度漂移时拒收整批，缓存与新结果也不得混用',async t=>{
    let dimension=3;
    const calls=intercept(t,({input},n)=>reply(input,n===2 ? 4 : dimension));
    const service=new EmbeddingService({config:config('A')});
    await assert.rejects(service.embedTexts([truth,rumor],{strict:true,batchSize:1}),/维度/);
    assert.equal(service.cache.size,0);
    await service.embedText(truth);
    dimension=4;
    await assert.rejects(service.embedTexts([truth,rumor],{strict:true}),/维度/);
    assert.equal(service.cache.size,0);
    assert.equal((await service.embedText(truth)).length,4);
    assert.equal(calls.length,5);
});

test('查询漂移后仅标记实际打分的向量，补齐事实与失真边，保留个人视角', async t=>{
    const h=await host(), {graph,wandActions:actions}=h;
    let dimension=3;
    intercept(t,({input})=>reply(input,dimension));
    await add(graph,'x',{distorted:true});
    await actions.reindex();
    assert.match(actions.getState().progress,/保存 1 条（含传闻 1 条）/);
    const query=async()=> {
        const outMeta={};
        const result=await graph.retrieveContextForNpc({npcId:other,queryText:'外套',currentMsgId:5,outMeta});
        assert.equal(result.activeFacts[0].effectiveText,rumor);
        return outMeta;
    };
    dimension=4;
    const before=await query();
    assert.equal(before.usedVector,false);
    assert.equal(before.vectorComparisons,0);
    assert.equal(before.dimensionMismatch,true);
    assert.equal(actions.getState().vectorMismatchCount,1);
    await actions.reindex();
    assert.match(actions.getState().progress,/保存 2 条（含传闻 1 条）/);
    const restored=new Graph(h.service);
    restored.deserialize(graph.serialize());
    assert.equal(restored.facts.get('x').embedding.length,4);
    assert.deepEqual([...restored.knowledgeEdges.get(other).get('x').distortedEmbedding],[0,1,0,0]);
    assert.equal((await query()).usedVector,true);
    assert.equal(actions.getState().vectorMismatchCount,0);
});

test('仅剩失真边时也能取消，不等待不响应信号的服务，不向下一批发送文本', {timeout:5000}, async t=>{
    const h=await host(), {graph,wandActions:actions}=h;
    const entered=Promise.withResolvers();
    const calls=intercept(t,({input},n)=>{
        if (n===1) return reply(input);
        entered.resolve();
        return new Promise(()=>{});
    });
    await add(graph,'x',{distorted:true});
    const indexing=actions.reindex();
    await entered.promise;
    actions.stop();
    await indexing;
    assert.equal(calls.length,2);
    assert.deepEqual(calls[1].input,[rumor]);
    assert.equal(calls[1].signal.aborted,true);
    assert.equal(actions.getState().running,false);
    assert.equal(h.env.window.__haroMemory__.isBusy(),false);
    assert.ok(!graph.knowledgeEdges.get(other).get('x').distortedEmbedding);
    assert.match(actions.getState().progress,/已停止.*0 条/);
});

test('本地保存返回之前停止，内存和最终落盘结果都不保留迟到的向量',async t=>{
    const {env,graph,wandActions:actions}=await host();
    await add(graph,'x',{distorted:true,skip:true});
    intercept(t,({input})=>reply(input));
    const writes=[], entered=Promise.withResolvers(), release=Promise.withResolvers();
    env.GraphStorage.prototype.saveGraphWithUid=async (_,uid,payload)=>{
        writes.push(payload);
        entered.resolve();
        await release.promise;
    };
    const job=actions.reindex();
    await entered.promise;
    assert.ok(!graph.facts.get('x').embedding);
    actions.stop();
    release.resolve();
    await job;
    assert.equal(writes.length,2);
    const restored=new Graph();
    restored.deserialize(writes.at(-1));
    for(const instance of [graph,restored]) {
        assert.ok(!instance.facts.get('x').embedding);
        assert.ok(!instance.knowledgeEdges.get(other).get('x').distortedEmbedding);
    }
});

test('强制沿用需确认，取消不联网，接受时只验维度并跳过异维旧记录', async t=>{
    const {graph,panel,uiSandbox:ui,wandActions:actions}=await host();
    const calls=intercept(t,({input})=>reply(input));
    await add(graph,'x',{embedding:[0,1,0]});
    await add(graph,'y',{embedding:[1,0]});
    assert.equal((await actions.bindLegacyVectors({force:true})).bound,0);
    ui.refreshMemoryPanel();
    let prompts=0;
    ui.askConfirmation=async()=>++prompts===2;
    const button=panel.querySelector('[data-action="bindLegacyForce"]');
    await panel.dispatch('click',button);
    assert.equal(prompts,1);
    assert.equal(calls.length,0);
    assert.equal(graph.getLegacyUnboundVectors().length,2);
    await panel.dispatch('click',button);
    assert.equal(prompts,2);
    assert.deepEqual(calls.map(r=>r.input),[['SYNTHETIC_LOCAL_TEST']]);
    assert.ok(graph.facts.get('x').embeddingSpace);
    assert.ok(!graph.facts.get('y').embeddingSpace);
});

test('手动与自动探测只绑定同维度记录，排队期间模型改变会丢弃探针结果',async t=>{
    const {env,ctx,api,graph,service,wandActions:actions}=await host();
    const calls=intercept(t,({input})=>reply(input));
    for (let i=0;i<4;i++) await add(graph,''+i,{embedding:i===3?[1,0]:[1,0,0]});
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    const original=env.enqueueGraphWrite;
    env.enqueueGraphWrite=async(...args)=>{ entered.resolve(); await release.promise; return original(...args); };
    const probe=actions.bindLegacyVectors();
    await entered.promise;
    api.vectorApi=config('B');
    release.resolve();
    assert.equal((await probe).bound,0);
    assert.equal(graph.getLegacyUnboundVectors().length,4);
    const done=Promise.withResolvers();
    env.enqueueGraphWrite=async(...args)=>{const value=await original(...args);done.resolve();return value;};
    env.scheduleLegacyProbeIfNeeded(ctx.chatId);
    await done.promise;
    assert.equal(graph.getLegacyUnboundVectors().length,1);
    assert.equal(graph.facts.get('0').embeddingSpace,service.spaceId);
    assert.equal(graph.facts.get('3').embeddingSpace,null);
    assert.deepEqual(calls.map(r=>r.model),['A','B']);
});
