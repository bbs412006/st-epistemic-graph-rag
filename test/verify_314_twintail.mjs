import test from 'node:test';
import assert from 'node:assert/strict';
import {buildBackfillSystemPrompt, generateSummary, fetchProviderModels, testProviderApi, embedTexts,
    normalizeProviderConfig, STRUCTURED_EXTRACTION_OPTIONS, clearStructuredConstraintCache, TRANSAM_GRAPH_RAG_MARKER} from '../provider_api.js';
import {analysisProvider, destination, evaluateRecall} from '../judge_tasks.js';
import {twinTailActive, twinTailMessages, twinTailResult} from '../twintail_compat.js';
import {extractionRules} from '../extraction_rules.js';
import {bootHarness} from './host_fixture.mjs';

const api={mode:'openai-compatible',baseUrl:'https://unit.invalid/v1',model:'model',apiFormat:'openai',savedApiKey:'test-only'};
const task={graphBuild:true,systemPrompt:extractionRules,prompt:'SOURCE 0\n[S1] 原文。\n\nSOURCE 1\n[S1] 另一楼。'};
const analysis={kind:'analysis',systemPrompt:'[HARO_PROFILE_REVIEW]\n输出 JSON',prompt:'{"id":7,"value":"原文"}'};
const profile={mode:'profile',profileId:'profile-a'};
const reply=google=>Response.json(google?{candidates:[{content:{parts:[{text:'{}'}]}}]}:{choices:[{message:{content:'{}'}}]});
const tags=(sys,user)=>sys.includes('STRUCTURED CONTINUITY ARCHIVE TASK') && /(?:^|\n)SOURCE\s+0\b/.test(user);
function install(t,{settings={},status={},core=false,plugin=true,onWrapped}={}) {
    const calls=[],hits=[];
    const prefs={pluginEnabled:true,externalPluginEnabled:true,externalPluginOnly:true,...settings};
    const tt={instanceId:'external',version:'5.6.7',getStatus:()=>({installed:true,settings:prefs,...status})};
    const ta={isTaCoreKernel:true,instanceId:'ta',getStatus:()=>({installed:true,settings:{pluginEnabled:true,externalPluginEnabled:false}}),
        getExternalCoexistence:()=>({mode:plugin?'coexist_story_only':'standalone',action:'takeover'})};
    const base=async(url,init)=>{
        const body=init.body && JSON.parse(init.body);
        calls.push({url,body,init});
        if(url.endsWith('/models'))return Response.json({data:[{id:'model'}]});
        if(url.endsWith('/embeddings'))return Response.json({data:[{index:0,embedding:[1,0]}]});
        if(url.includes('batchEmbedContents'))return Response.json({embeddings:[{values:[1,0]}]});
        return reply(!!body.contents);
    };
    const wrapped=async(url,init)=>{
        const body=JSON.parse(init.body);
        hits.push({url,body,init});
        return onWrapped?onWrapped(url,init):base(url,init);
    };
    wrapped.__twintailPlugin_fetch_v1__={original:base,instanceId:'external',entry:{bypass:false}};
    const kernelFetch=(...args)=>(plugin?wrapped:base)(...args);
    kernelFetch.__twintailPlugin_fetch_v1__={original:plugin?wrapped:base,instanceId:'ta'};
    const original=Object.fromEntries(['fetch','__twintailPlugin__','__taCoreKernel__'].map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
    t.after(()=>{for(const [k,desc] of Object.entries(original))if(desc)Object.defineProperty(globalThis,k,desc);else delete globalThis[k];});
    globalThis.fetch=core?kernelFetch:plugin?wrapped:base;
    globalThis.__twintailPlugin__=plugin?tt:core?ta:undefined;
    globalThis.__taCoreKernel__=core?ta:undefined;
    return {calls,hits,tt,ta,prefs,wrapped};
}

test('v5.6.7 回填、后台建图、独立和复用分析统一交给插件白名单，每次只发一次',async t=>{
    const {calls,hits}=install(t);
    for (const fmt of ['openai','google']) {
        const config={...api,apiFormat:fmt,maxOutputTokens:4096,thinkingLevel:'medium'};
        const inherited=analysisProvider({summaryApi:config,analysisApi:{mode:'inherit',maxOutputTokens:4096}});
        for(const [cfg,opts] of [[config,task],[config,{graphBuild:true,systemPrompt:'建图',prompt:'[1] 原文'}],
            [{...config,model:'analysis',savedApiKey:'other'},analysis],[inherited.config,{...analysis,kind:inherited.kind}]]) {
            const diagnostics={};
            await generateSummary(cfg,{...opts,diagnostics});
            const {body,init}=hits.at(-1);
            const sys=body.messages?.[0].content ?? body.systemInstruction.parts[0].text;
            const user=body.messages?.[1].content ?? body.contents[0].parts[0].text;
            assert.ok(tags(sys,user));
            assert.equal(user.match(/^SOURCE\s+0\b/gm)?.length,1);
            assert.ok(sys.endsWith(opts.systemPrompt));
            assert.ok(user.endsWith(opts.prompt.split('\n').slice(opts===task?1:0).join('\n')));
            assert.equal(body.max_tokens ?? body.generationConfig.maxOutputTokens,4096);
            assert.ok(init.signal);
            assert.equal(init.credentials,'omit');
            assert.equal(init.redirect,'error');
            assert.equal(new Headers(init.headers).get(fmt==='openai'?'authorization':'x-goog-api-key'),(fmt==='openai'?'Bearer ':'')+cfg.savedApiKey);
            assert.equal(diagnostics.twinTail,'plugin');
            assert.doesNotMatch(JSON.stringify(diagnostics),/test-only|unit.invalid|原文/);
        }
    }
    assert.equal(calls.length,8);
    assert.equal(hits.length,8);
});

test('关闭外置、仅有三红、显式原通道、向量、模型列表与连接测活维持原路径',async t=>{
    const {hits,calls,prefs}=install(t,{core:true});
    await generateSummary({...api,twinTailMode:'direct'},task);
    await testProviderApi('summary',api);
    assert.equal(calls[1].body.messages[1].content,'SYNTHETIC_LOCAL_TEST');
    assert.deepEqual((await fetchProviderModels('summary',api)).ids,['model']);
    for(const apiFormat of ['openai','google'])assert.deepEqual(await embedTexts({...api,apiFormat,twinTailMode:'plugin'},['test']),[Float32Array.of(1,0)]);
    prefs.externalPluginEnabled=false;
    await generateSummary(api,task);
    prefs.externalPluginEnabled=true;
    prefs.pluginEnabled=false;
    await generateSummary(api,task);
    globalThis.__twintailPlugin__=globalThis.__taCoreKernel__;
    await generateSummary(api,task);
    assert.equal(hits.length,0);
    assert.equal(calls.length,8);
    assert.equal(calls.at(-1).body.messages[1].content,task.prompt);
    assert.equal(calls[0].body.messages[0].content,task.systemPrompt);
});

test('三红仅接管正文时，插件开关独立于工具传输，酒馆主模型和连接档避免重复标记',async t=>{
    const {wrapped,prefs,ta}=install(t,{core:true,settings:{externalPluginPolicyMode:'custom',pluginToolTransport:'off',transAmMode:'off'}});
    const seen=[];
    const ctx={generateRaw:async opts=>{seen.push([opts.systemPrompt,opts.prompt]);return '{}'},
        ConnectionManagerRequestService:{sendRequest:async (id,rows)=>{seen.push(rows.map(r=>r.content));return '{}'}}};
    for(const cfg of [profile,{mode:'tavern'}]) {
        const systemPrompt=buildBackfillSystemPrompt(task.systemPrompt,{mode:cfg.mode});
        assert.ok(systemPrompt.startsWith(TRANSAM_GRAPH_RAG_MARKER));
        await generateSummary(cfg,{...task,systemPrompt},ctx);
        const [sys,user]=seen.at(-1);
        assert.ok(tags(sys,user));
        assert.ok(!sys.includes(TRANSAM_GRAPH_RAG_MARKER));
        assert.doesNotMatch(user,/^SOURCE 0\r?\n/m);
        assert.ok(user.includes('SOURCE 1\n[S1] 另一楼。'));
    }
    assert.equal(wrapped.__twintailPlugin_fetch_v1__.entry.bypass,false);
    assert.equal(prefs.pluginToolTransport,'off');
    globalThis.__twintailPlugin__=ta;
    const systemPrompt=buildBackfillSystemPrompt('规则',{mode:profile.mode});
    await generateSummary(profile,{...analysis,systemPrompt},ctx);
    assert.equal(seen.at(-1)[0],systemPrompt);
});

test('原通道和外置接管可分别保存，复用不更换账号，向量忽略接管选项',()=>{
    const graph=normalizeProviderConfig('summary',{...api,twinTailMode:'direct'});
    const other=normalizeProviderConfig('analysis',{mode:'inherit',twinTailMode:'plugin'});
    const {kind,config}=analysisProvider({summaryApi:graph,analysisApi:other});
    assert.equal(kind,'summary');
    assert.equal(config.savedApiKey,api.savedApiKey);
    assert.equal(graph.twinTailMode,'direct');
    assert.equal(config.twinTailMode,'plugin');
    assert.equal(analysisProvider({summaryApi:graph}).config.twinTailMode,'direct');
    assert.notDeepEqual(destination(graph),destination(config));
    assert.equal(normalizeProviderConfig('vector',config).twinTailMode,undefined);
});

test('只有外置插件自己开启后才转发，热切换与失效的窗口不会启用旧标记',async t=>{
    const {hits,calls,tt,wrapped,prefs}=install(t,{status:{installed:false}});
    assert.equal(twinTailActive(),false);
    await generateSummary({...api,twinTailMode:'plugin'},task);
    assert.equal(hits.length,0);
    assert.equal(calls[0].body.messages[0].content,task.systemPrompt);
    const win={get parent(){throw Error('denied')},top:{__twintailPlugin__:{getSettings:()=>prefs}}};
    assert.ok(twinTailActive({window:win}));
    tt.getStatus=()=>({installed:true,settings:prefs});
    wrapped.__twintailPlugin_fetch_v1__.entry.bypass=true;
    assert.equal(twinTailActive(),false);
    wrapped.__twintailPlugin_fetch_v1__.entry.bypass=false;
    assert.equal(twinTailActive(),true);
    tt.getStatus=()=>{throw Error('disconnected')};
    assert.equal(twinTailActive(),false);
});

test('按任务保留来源、前缀和引用，原文中的 SOURCE 0 不改写',()=>{
    const text='一段原文\nSOURCE 0\n引用保留';
    for (const prefix of ['','TIMELINE ANCHOR: t\nAuthor-excluded memory owners (do not register or grant): []\n\n',
        'Use the time of each source only.\nARCHIVE ENCODING NOTICE: escaped\n\n']) {
        const {systemPrompt,prompt}=twinTailMessages(TRANSAM_GRAPH_RAG_MARKER+'\n我的前置词\n规则',prefix+'SOURCE 0\n'+text);
        assert.ok(systemPrompt.endsWith('我的前置词\n规则'));
        assert.equal(prompt,prefix+'SOURCE 0 · 哈罗记忆库\n'+text);
    }
    assert.ok(twinTailMessages('test',text).prompt.endsWith(text));
    for (const raw of ['{"items":[]}','{"items":[{},{}]}','{"items":[{}],"other":1}','{"items":[{"n":2}',
        '{"items":[1]}','{"profilePatches":[]}'])assert.equal(twinTailResult(raw),raw);
});

test('自动兼容仅在明确拒绝工具参数时按原始输入直连一次，保留账号、参数和取消信号',async t=>{
    const {hits,calls}=install(t,{core:true,onWrapped:url=>url.includes('generateContent')?
        Response.json({error:{message:'Invalid JSON. Unknown name "toolConfig"'}},{status:400}):
        Response.json({error:{param:'tools[0].function',code:'unsupported_parameter'}},{status:422})});
    for (const apiFormat of ['openai','google']) {
        const info={};
        await generateSummary({...api,apiFormat,maxOutputTokens:1024},{...analysis,diagnostics:info,singleResult:true});
        const hit=hits.at(-1), retried=calls.at(-1);
        assert.equal(retried.url,hit.url);
        assert.equal(retried.init.signal,hit.init.signal);
        assert.deepEqual(retried.init.headers,hit.init.headers);
        const {body}=retried;
        assert.equal(body.messages?.[0].content ?? body.systemInstruction.parts[0].text,analysis.systemPrompt);
        assert.equal(body.messages?.[1].content ?? body.contents[0].parts[0].text,analysis.prompt);
        assert.equal(body.max_tokens ?? body.generationConfig.maxOutputTokens,1024);
        assert.equal(info.http,200);
        assert.equal(info.twinTail,'retry');
        assert.equal(info.providerCode,undefined);
        await assert.rejects(generateSummary({...api,apiFormat,twinTailMode:'plugin'},task),err=>[400,422].includes(err.status));
    }
    assert.equal(hits.length,4);
    assert.equal(calls.length,2);
});

test('鉴权、限流、网关、普通 400、空回包、取消和超时不触发额外直连',async t=>{
    let response;
    const {calls,hits}=install(t,{onWrapped:()=>response()});
    for(const status of [401,429,502,400]){
        response=()=>Response.json({error:{message:status===400?'Unsupported model':'Unsupported tools',code:'invalid_request_error'}},{status});
        await assert.rejects(generateSummary(api,analysis),err=>err.status===status);
    }
    response=()=>Response.json({choices:[]});
    await assert.rejects(generateSummary(api,task),{code:'EMPTY_OUTPUT'});
    const aborter=new AbortController();
    response=()=>{aborter.abort();return Response.json({error:{param:'tools'}},{status:400})};
    await assert.rejects(generateSummary(api,{...analysis,signal:aborter.signal}),{name:'AbortError'});
    response=()=>new Promise(()=>{});
    await assert.rejects(generateSummary(api,{...analysis,timeoutMs:25}),{code:'TIMEOUT'});
    assert.equal(hits.length,7);
    assert.equal(calls.length,0);
});

test('评分容忍双马尾套用的单项外层，回填、知情复核和多项结果维持原结构',async t=>{
    const value={overallScore:4,verdict:'good',dimensions:{boundary:5}};
    const answer=JSON.stringify({items:[value]});
    const {hits}=install(t,{onWrapped:()=>Response.json({choices:[{message:{tool_calls:[
        {function:{name:'submit_story_output',arguments:JSON.stringify({response:answer})}}]}}]})});
    const data=await evaluateRecall({entry:{},replyText:'回来开会。',config:api,kind:'analysis',send:generateSummary});
    assert.equal(data.overallScore,4);
    assert.equal(data.dimensions.boundary,5);
    assert.match(hits[0].body.messages[0].content,/RECALL QUALITY EVALUATION/);
    assert.equal(await generateSummary(api,task),answer);
    assert.equal(await generateSummary(api,{...analysis,systemPrompt:'[HARO_GRANT_REVIEW]'}),answer);
    const ctx={generateRaw:async()=>answer,ConnectionManagerRequestService:{sendRequest:async()=>answer}};
    for(const cfg of [profile,{mode:'tavern'}]){
        assert.deepEqual(JSON.parse(await generateSummary(cfg,{...analysis,singleResult:true},ctx)),value);
        assert.equal(await generateSummary({...cfg,twinTailMode:'direct'},{...analysis,singleResult:true},ctx),answer);
    }
});

function eventStream(chunks) {
    return new Response(chunks.map(chunk=>'data: '+JSON.stringify(chunk)+'\n\n').join('')+'data: [DONE]\n\n',
        {headers:{'Content-Type':'text/event-stream'}});
}

test('OpenAI 和 Google 原生流经插件，保留流式传输、温度、JSON 和原任务的输出形状',async t=>{
    const value={profilePatches:[{npc:'沈星',role:'航道巡检'}]};
    const text=JSON.stringify({items:[value]});
    const tool=JSON.stringify({response:text});
    const {hits,calls}=install(t,{core:true,onWrapped:url=>url.includes('streamGenerateContent')?
        eventStream([text.slice(0,10),text.slice(10)].map(part=>({candidates:[{content:{parts:[{text:part}]}}]}))):
        eventStream([tool.slice(0,15),tool.slice(15)].map(part=>({choices:[{delta:{tool_calls:[{function:{arguments:part}}]}}]})))});
    for (const apiFormat of ['openai','google']) {
        const info={};
        const out=await generateSummary({...api,apiFormat,stream:true},{...analysis,...STRUCTURED_EXTRACTION_OPTIONS,
            requireComplete:true,singleResult:true,diagnostics:info});
        assert.deepEqual(JSON.parse(out),value);
        const {url,body,init}=hits.at(-1);
        assert.match(new Headers(init.headers).get('accept'),/text\/event-stream/);
        assert.equal(info.twinTail,'plugin');
        assert.equal(info.stream,true);
        assert.equal(info.jsonMode,true);
        assert.equal(body.temperature ?? body.generationConfig.temperature,0.1);
        if (apiFormat==='google') {
            assert.match(url,/:streamGenerateContent\?alt=sse$/);
            assert.equal(body.generationConfig.responseMimeType,'application/json');
        } else {
            assert.equal(body.stream,true);
            assert.deepEqual(body.response_format,{type:'json_object'});
        }
    }
    assert.equal(hits.length,2);
    assert.equal(calls.length,0);
});

test('插件与直连分别缓存结构化能力，JSON 或温度不兼容继续走插件，拒绝工具只直连一次',async t=>{
    clearStructuredConstraintCache();
    t.after(clearStructuredConstraintCache);
    let toolConflict=false;
    const {hits,calls}=install(t,{onWrapped:(_,init)=>{
        const body=JSON.parse(init.body);
        if (toolConflict) return Response.json({error:{status:'INVALID_ARGUMENT',message:'Unknown name "tools"'}},{status:400});
        if (body.response_format || body.temperature) return Response.json({error:{code:'unsupported_parameter',
            param:body.response_format?'response_format':'temperature'}},{status:400});
        return reply(false);
    }});
    const info={};
    const opts={...task,...STRUCTURED_EXTRACTION_OPTIONS,diagnostics:info};
    await generateSummary(api,opts);
    assert.equal(info.constraintFallback,'json_mode,temperature');
    assert.equal(info.twinTail,'plugin');
    assert.equal(new Set(hits.map(x=>x.init.signal)).size,1);
    assert.deepEqual(hits.map(x=>[!!x.body.response_format,x.body.temperature]),[[true,.1],[false,.1],[false,undefined]]);
    assert.equal(calls.length,0);
    toolConflict=true;
    const retry={};
    await generateSummary(api,{...opts,diagnostics:retry});
    assert.equal(hits.length,4);
    assert.equal(hits.at(-1).body.response_format,undefined);
    assert.equal(calls.length,1);
    assert.equal(retry.twinTail,'retry');
    assert.equal(retry.twinTailStatus,400);
    assert.equal(calls[0].body.temperature,.1);
    assert.deepEqual(calls[0].body.response_format,{type:'json_object'});
    assert.equal(calls[0].body.messages[1].content,task.prompt);
    assert.equal(calls[0].init.signal,hits.at(-1).init.signal);
    assert.equal(calls[0].body.messages[0].content,task.systemPrompt);
    await assert.rejects(generateSummary({...api,twinTailMode:'plugin'},opts),{status:400});
    assert.equal(calls.length,1);
    assert.equal(hits.length,5);
});

test('同一聊天智能补缺按句子编号建图，分析独立补档，日志只记录通道',async t=>{
    const quote='在海事处当值的沈星负责航道巡检。';
    const event='沈星收到了北港明早停航的正式通知。';
    const {hits,calls}=install(t,{onWrapped:(_,init)=>{
        const body=JSON.parse(init.body);
        const user=body.messages[1].content;
        let answer;
        if(body.model==='reviewer'){
            const packet=JSON.parse(user.slice(user.indexOf('\n')+1));
            const person=packet.characters.find(n=>n.npc==='沈星');
            const source=person.sources.find(s=>s.text.includes('航道巡检')).source;
            answer={items:[{profilePatches:[{npc:'沈星',source,quote,role:'航道巡检'}]}]};
        }else{
            answer={items:[{source:0,participants:['沈星'],trackedNpcs:['沈星'],
                facts:[{id:'notice',category:'plot',content:event,entities:['沈星'],quoteIds:[2]}],
                grants:[{npcId:'沈星',factId:'notice',sourceType:'ACTOR',quoteIds:[2]}]}]};
        }
        return Response.json({choices:[{message:{content:JSON.stringify(answer)}}]});
    }});
    const {ctx,idxSandbox:env,graph,wandActions:ui}=await bootHarness({chatId:'compat',chat:[
        {name:'林舟',is_user:true,mes:'继续。',swipe_id:0},
        {name:'雾港',is_user:false,mes:'<ta_plan>计划噪音</ta_plan><ta_zh>'+quote+event+'</ta_zh><ta_record>摘要噪音</ta_record>',swipe_id:0}]});
    Object.assign(ctx,{name1:'林舟',name2:'雾港',characterId:0,characters:[{name:'雾港',data:{}}],async saveMetadata(){},async saveChat(){}});
    Object.assign(env,{structuredClone,clearTimeout,refreshMemoryPanel(){}});
    Object.assign(env.getSettings(),{enabled:true,includeTags:'ta_zh',autoSeedProfileFromLore:true,autoJudgeRecall:false,
        realtimeBuildMode:'inline',debugLog:true,summaryApi:api,analysisApi:{...api,model:'reviewer'},vectorApi:{mode:'disabled'}});
    await ui.start('gap');
    assert.deepEqual(hits.map(h=>h.body.model),['model','reviewer']);
    assert.equal(calls.length,0);
    for(const {body} of hits) {
        const [sys,user]=body.messages.map(m=>m.content);
        assert.ok(tags(sys,user));
        assert.equal(user.match(/^SOURCE\s+0\b/gm).length,1);
        assert.doesNotMatch(user,/^SOURCE 0\r?\n|计划噪音|摘要噪音/m);
    }
    assert.match(hits[0].body.messages[1].content,/\[S2\] 沈星收到了/);
    assert.deepEqual(Array.from(ui.inspectNpc('沈星').items,r=>r.content),[event]);
    assert.equal(graph.getNpcProfile('沈星').role,'航道巡检');
    assert.match(env.apiDiagnosticLines({twinTail:'plugin',elapsed:10}),/白名单/);
    assert.match(env.apiDiagnosticLines({twinTail:'retry',twinTailStatus:422,elapsed:20}),/HTTP 422.*直连/);
    assert.doesNotMatch(JSON.stringify(ui.getLogs()),/unit\.invalid|test-only/);
});

test('连接档流式响应先拼接再解析，沿用用户自定义提示，截断不得作为完整结果',async t=>{
    install(t,{core:true});
    const unwrapped={scores:[{id:'request-1',score:2.5}]};
    const raw=JSON.stringify({items:[unwrapped]});
    let finish='stop';
    const ctx={ConnectionManagerRequestService:{sendRequest:async(id,messages,_,opts)=>{
        assert.equal(opts.stream,true);
        assert.equal(id,'profile-a');
        assert.ok(tags(messages[0].content,messages[1].content));
        assert.ok(messages[0].content.endsWith('我的前置词\n用户自定义评分规则'));
        assert.ok(messages[1].content.endsWith('原始候选'));
        return async function*(){
            yield {delta:{content:raw.slice(0,12)}};
            yield {delta:{content:raw.slice(12)},finish_reason:finish};
        };
    }}};
    const {kind,config}=analysisProvider({summaryApi:profile,analysisApi:{mode:'inherit',stream:true,twinTailMode:'plugin'}});
    const req={kind,prompt:'原始候选',requireComplete:true,singleResult:true,
        systemPrompt:buildBackfillSystemPrompt('用户自定义评分规则',{mode:'profile',customSystemPrefix:'我的前置词'})};
    assert.deepEqual(JSON.parse(await generateSummary(config,req,ctx)),unwrapped);
    finish='length';
    await assert.rejects(generateSummary(config,req,ctx),{code:'MODEL_OUTPUT_LIMIT'});
});

test('插件请求等待期间直连分析和向量互不干扰，不修改外部拦截标记',async t=>{
    const gate=Promise.withResolvers();
    const ready=Promise.withResolvers();
    const {hits,calls,wrapped}=install(t,{core:true,onWrapped:async()=>{ready.resolve();await gate.promise;return reply(false);}});
    const marker=wrapped.__twintailPlugin_fetch_v1__;
    Object.freeze(marker.entry);
    Object.freeze(marker);
    const waiting=generateSummary(api,task);
    await ready.promise;
    try {
        const inherited=analysisProvider({summaryApi:api,analysisApi:{mode:'inherit',twinTailMode:'direct'}});
        await generateSummary(inherited.config,{...analysis,kind:inherited.kind});
        await embedTexts(api,['候选']);
        assert.equal(calls.length,2);
        assert.equal(hits.length,1);
        assert.equal(calls[0].body.messages[1].content,analysis.prompt);
        assert.ok(calls[1].url.endsWith('/embeddings'));
        assert.equal(marker.entry.bypass,false);
    } finally {
        gate.resolve();
        await waiting;
    }
});
