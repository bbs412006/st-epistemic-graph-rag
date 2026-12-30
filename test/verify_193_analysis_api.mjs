import test from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {generateSummary, testProviderApi, normalizeProviderConfig, getSessionApiKey, fetchProviderModels} from '../provider_api.js';
import * as chapters from '../chapter_consolidation.js';
import * as lore from '../lore_profile_sync.js';
import {floorStamp} from '../backfill.js';

const direct = {mode:'openai-compatible', model:'gpt-5.1', baseUrl:'https://dual.invalid/v1', apiFormat:'openai'};
const reply = text => Response.json({choices:[{message:{content:text},finish_reason:'stop'}]});
function capture(t, respond = ()=>reply('ok')) {
    const calls=[];
    t.mock.method(globalThis,'fetch',async (url,init)=>{
        const data = {url, key:new Headers(init.headers).get('Authorization'), body:JSON.parse(init.body || '{}')};
        calls.push(data);
        return respond(data, calls.length);
    });
    return calls;
}

async function host(chat=[]) {
    const h=await bootHarness({chat});
    const env=h.idxSandbox;
    let disk;
    env.saveSettings=async()=>{
        disk=structuredClone(env.extension_settings);
        h.handlers.get('settings_updated')?.();
    };
    env.AbortSignal=AbortSignal;
    env.fetch=async url=>{
        assert.equal(url,'/api/settings/get');
        return Response.json({settings:{extension_settings:disk}});
    };
    h.ctx.saveMetadata=async()=>{};
    return {...h, env, api:h.wandActions, saved:()=>disk['st-epistemic-graph-rag']};
}

test('旧档只迁移一次输出上限和前置词，复用已保存的建图连接，思考参数相互隔离',async t=>{
    const {env,api,saved}=await host();
    const settings=env.getSettings();
    const old={...direct,disableThinking:true,thinkingParam:'thinking',maxOutputTokens:2048,customSystemPrefix:'shared'};
    await api.saveApis({summary:{...old,apiKey:'only-graph',rememberDirect:false}});
    delete settings.analysisApi;
    const migrated=api.getState().analysisApi;
    assert.deepEqual({...migrated},{mode:'inherit',maxOutputTokens:2048,customSystemPrefix:'shared'});
    const calls=capture(t);
    await api.testApi('analysis', migrated);
    await api.saveApis({analysis:{mode:'inherit',thinkingLevel:'medium',maxOutputTokens:900}});
    await api.testApi('analysis',saved().analysisApi);
    await api.testApi('summary',saved().summaryApi);
    assert.deepEqual(calls.map(c=>c.key),Array(3).fill('Bearer only-graph'));
    assert.deepEqual(calls.map(c=>c.body.max_completion_tokens),[2048,900,2048]);
    assert.deepEqual(calls.map(c=>c.body.reasoning_effort),[undefined,'medium',undefined]);
    assert.deepEqual(calls.map(c=>c.body.thinking),[undefined,undefined,{type:'disabled'}]);
    assert.equal(saved().analysisApi.customSystemPrefix,undefined);
    assert.equal(saved().summaryApi.customSystemPrefix,'shared');
    assert.doesNotMatch(JSON.stringify(saved()),/only-graph/);
    await api.saveApis({summary:{...direct,model:'other',apiKey:'changed',rememberDirect:true}});
    assert.equal(api.getState().recallJudge.modelLabel,'other');
    await api.testApi('analysis',saved().analysisApi);
    assert.equal(calls.at(-1).key,'Bearer changed');
    assert.equal(calls.at(-1).body.reasoning_effort,'medium');
    assert.doesNotMatch(JSON.stringify(saved().analysisApi),/changed|dual.invalid/);
});

test('同地址独立会话密钥、测试、同名配置档、旧保存操作和向量互不影响',async t=>{
    const {api,env,saved}=await host();
    const calls=capture(t);
    const graph={...direct,apiKey:'credential-G',rememberDirect:false,thinkingLevel:'low'};
    const analysis={...direct,model:'review',apiKey:'credential-A',rememberDirect:false,disableThinking:true,thinkingParam:'reasoning'};
    const vector={...direct,model:'vec',apiKey:'credential-V',rememberDirect:false};
    await api.saveApis({summary:graph,analysis,vector});
    await api.saveApis({summary:graph,vector});
    const {analysisApi,summaryApi,vectorApi}=saved();
    assert.equal(getSessionApiKey('analysis',analysisApi),'credential-A');
    assert.equal(getSessionApiKey('summary',summaryApi),'credential-G');
    assert.equal(getSessionApiKey('vector',vectorApi),'credential-V');
    await api.testApi('analysis',analysisApi);
    await api.testApi('summary',summaryApi);
    assert.deepEqual(calls.map(c=>c.key),['Bearer credential-A','Bearer credential-G']);
    assert.deepEqual(calls[0].body.reasoning,{enabled:false});
    assert.equal(calls[1].body.reasoning_effort,'low');
    const logs=api.getLogs().entries;
    assert.ok(logs.some(e=>e.title==='建档、纪要与分析接口测试' && e.stats.diagnostics.includes('reasoning.enabled = false')));
    assert.doesNotMatch(JSON.stringify(logs),/credential-|dual.invalid/);
    await api.manageProviderProfile('summary','save','same');
    await api.manageProviderProfile('analysis','save','same');
    assert.doesNotMatch(JSON.stringify(saved()),/credential-/);
    await api.saveApis({analysis:{mode:'tavern'}});
    assert.equal(api.getState().recallJudge.isTavernMain,true);
    await api.manageProviderProfile('analysis','load','same');
    assert.deepEqual(saved().analysisApi,analysisApi);
    assert.equal(getSessionApiKey('analysis',env.getSettings().analysisApi),null);
    assert.equal(getSessionApiKey('summary',summaryApi),'credential-G');
    assert.deepEqual(saved().summaryApi,summaryApi);
    assert.deepEqual(saved().vectorApi,vectorApi);
    await api.manageProviderProfile('analysis','delete','same');
    assert.deepEqual(saved().providerProfiles.map(p=>p.kind),['summary']);
});

test('分析、建图和两张卡的连接测试共用参数适配，未选等级时不附加参数，关闭优先',async t=>{
    const calls=capture(t,({body})=>body.messages ? reply('ok') :
        Response.json({candidates:[{content:{parts:[{text:'ok'}]}}]}));
    for(const [model,host,level,expected,param] of [
        ['gpt-5.1','','low',{reasoning_effort:'low'}],
        ['alias','openrouter.ai','medium',{reasoning:{effort:'medium'}}],
        ['DeepSeek-V4-Flash','','xhigh',{thinking:{type:'enabled'},reasoning_effort:'max'}],
        ['alias','api.deepseek.com','minimal',{thinking:{type:'enabled'},reasoning_effort:'low'}],
        ['qwen3','dashscope.aliyuncs.com','high',{enable_thinking:true,thinking_budget:1024}],
        ['vendor/GLM-5','','medium',{thinking:{type:'enabled'}}],
        ['qwen3','','low',{reasoning_effort:'low'},'reasoning_effort'],
        ['gpt-5.1','','__proto__',{}],
        ['gpt-5.1','','default',{}],
        ['gemini-2.5-flash','','medium',{thinkingBudget:512}],
        ['gemini-3.1-pro-preview','','minimal',{thinkingLevel:'LOW'}],
        ['gemini-3-pro-preview','','medium',{thinkingLevel:'LOW'}],
        ['gemini-3.1-pro-preview','','medium',{thinkingLevel:'MEDIUM'}],
        ['gemini-3-flash-preview','','high',{thinkingLevel:'HIGH'}],
        ['gemini-alias','','low',{thinkingLevel:'LOW'},'level']
    ]){
        const google=model.startsWith('gemini');
        const cfg={...direct,model,thinkingLevel:level,thinkingParam:param,maxOutputTokens:2048,
            baseUrl:host ? 'https://'+host+'/v1' : direct.baseUrl,apiFormat:google?'google':'openai'};
        for(const kind of ['summary','analysis']){
            await generateSummary(cfg,kind==='summary'?{graphBuild:true}:{kind});
            await testProviderApi(kind,cfg);
            for (const {url,body} of calls.slice(-2)) {
                assert.match(url,google?/:generateContent$/:/\/chat\/completions$/);
                if (google) assert.deepEqual(body.generationConfig,{maxOutputTokens:2048,thinkingConfig:expected},model);
                else {
                    const {model:sent, messages, max_tokens, max_completion_tokens, stream, ...params}=body;
                    assert.equal(sent,model);
                    assert.equal(/^gpt-5(?:\b|[.-])/i.test(model) ? max_completion_tokens : max_tokens, 2048, model);
                    assert.deepEqual(params,expected,model);
                }
            }
        }
    }
    const both={...direct,disableThinking:true,thinkingLevel:'high'};
    await generateSummary(both,{kind:'analysis'});
    assert.equal(calls.at(-1).body.reasoning_effort,'none');
    assert.equal(normalizeProviderConfig('analysis',both).thinkingLevel,undefined);
    assert.deepEqual(normalizeProviderConfig('vector',both),direct);
});

test('分析连接档和 Google 模型列表按文本模型处理，连接档原值保留',async t=>{
    const profile={api:'openai',model:'test'};
    const calls=[];
    const ctx={ConnectionManagerRequestService:{getProfile:()=>profile,sendRequest(...args) {
        calls.push(args);
        return {content:'ok'};
    }}};
    await testProviderApi('analysis',{mode:'profile',profileId:'profile-A',thinkingLevel:'medium'},ctx);
    assert.equal(calls[0][0],'profile-A');
    assert.equal(calls[0][4].reasoning_effort,'medium');
    assert.deepEqual(profile,{api:'openai',model:'test'});
    const fetched=capture(t,()=>Response.json({models:[
        {name:'models/embedding',supportedGenerationMethods:['embedContent']},
        {name:'models/review',supportedGenerationMethods:['generateContent']}
    ]}));
    const list=await fetchProviderModels('analysis',{...direct,apiFormat:'google'},'only-analysis');
    assert.deepEqual(list.ids,['review']);
    assert.equal(fetched.length,1);
});

test('思考过程里的示例 JSON 不得成为评分或档案，只有思考时提示失败',async t=>{
    const content='<think>{"role":"draft"}</think>{"role":"final"}';
    const cfg={...direct,thinkingLevel:'medium'};
    capture(t,(_,n)=>reply(n===1?content:'<think>{"role":"draft"}</think>'));
    assert.equal(await generateSummary(cfg,{kind:'analysis'}),'{"role":"final"}');
    await assert.rejects(generateSummary(cfg,{kind:'analysis'}),err=>err.code==='MODEL_REASONING_ONLY');
    const result=await generateSummary({mode:'tavern',thinkingLevel:'low'},{kind:'analysis'},{generateRaw:()=>content});
    assert.equal(result,'{"role":"final"}');
});

test('实际世界书建档与角色阶段结晶使用分析模型，切换酒馆主模型后本地处理',async t=>{
    const npc='沈星';
    const chat=['沈星到达渡口。','沈星接过蓝色船票。','沈星登上客轮。','沈星找到了同行的旅伴。','客轮离港。']
        .map(mes=>({name:'旁白',mes,is_user:false,swipe_id:0}));
    const {env,api,ctx,graph}=await host(chat);
    Object.assign(env, chapters,lore,{clearTimeout,refreshMemoryPanel(){}});
    ctx.characterId=0;
    ctx.characters[0].data={extensions:{world:'码头人物'}};
    ctx.loadWorldInfo=async()=>({entries:[{key:[npc],comment:npc,content:'沈星\n身份：码头引航员\n性格：沉着'}]});
    graph.registerNpc(npc);
    for(const [i,row] of chat.entries()){
        await graph.ingestEvent({
            event:{id:'ev'+i,messageId:i,participants:[npc],floorStamp:floorStamp(row)},
            facts:[{id:'fact'+i,content:row.mes}],
            epistemicGrants:[{npcId:npc,factId:'fact'+i,sourceType:'ACTOR'}]
        },{skipEmbedding:true});
    }
    const calls=capture(t,(_data,n)=>reply(n===1?'{"role":"码头引航员"}':'{"picks":[1,2]}'));
    await api.saveApis({summary:{mode:'tavern'},analysis:{...direct,model:'review',thinkingLevel:'high',
        customSystemPrefix:'analysis-prefix',apiKey:'sample-A',rememberDirect:true}});
    assert.equal(api.getState().recallJudge.modelLabel,'review');
    assert.equal((await api.seedNpcProfileFromLore(npc)).ok,true);
    const built=await api.consolidateNpcChapters(npc,{minFactsPerChapter:4,keepRecentFloors:0});
    assert.equal(built.usedLlm,true);
    assert.equal(calls.length,2);
    for(const [idx,{key,body}] of calls.entries()){
        assert.equal(key,'Bearer sample-A');
        assert.equal(body.model,'review');
        assert.equal(body.reasoning_effort,'high');
        assert.equal(body.max_tokens,1536);
        assert.match(body.messages[0].content,/analysis-prefix/);
    }
    await api.saveApis({analysis:{mode:'tavern'},summary:{...direct,model:'graph'}});
    assert.equal((await api.seedNpcProfileFromLore(npc)).ok,true);
    assert.equal(calls.length,2);
});
