import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';

const opening = '沈星收起了铜钥匙。';
const alternative = '沈星交出了银钥匙。';
const reply = '沈星翻开了账本。';
const player = () => ({is_user:true, name:'林舟', mes:'然后呢？'});
const row = (mes, swipe_id = 0) => ({ name:'沈星', is_user:false, mes, swipe_id });
const payload = line => ({
    present:['沈星'], userPresent:[], facts:[{id:'f1', content:line, quote:line}],
    grants:[{npcId:'沈星', factId:'f1', sourceType:'ACTOR', quote:line}]
});
const ok = (content, finish_reason = 'stop', extra = {}) =>
    Response.json({choices:[{finish_reason, message:{content,...extra}}]});
const answer = line => ok(JSON.stringify(payload(line)));

// Keep the real provider adapter, graph, write queue and retry action. Only
// the wire is synthetic. An opening can arrive already present at CHAT_CHANGED.
async function setup(t, respond) {
    const { ctx, graph, idxSandbox:env, handlers, wandActions, taBridgeObj } = await bootHarness();
    Object.assign(env, lore, { LongTermEpistemicGraph, structuredClone, clearTimeout, refreshMemoryPanel() {} });
    taBridgeObj.presetVersion = '1.5.0.9';
    const requests = [], warnings = [];
    env.toastr = { warning:message=>warnings.push(message) };
    Object.assign(ctx, {chatId:'opening', name1:'林舟', chatMetadata:{}, async saveMetadata(){},
        chat:[row(opening + '<ta_record>错误摘要</ta_record><ta_inner>私密内容</ta_inner>')]});
    Object.assign(env.getSettings(), {
        includeTags:'ta_zh', realtimeBuildMode:'hybrid', autoHideCoveredFloors:false, autoSeedProfileFromLore:false,
        summaryApi:{ mode:'openai-compatible', apiFormat:'auto', baseUrl:'https://provider.invalid/v1',
            model:'fixture', savedApiKey:'private-test-key' }
    });
    t.mock.method(globalThis,'fetch', async (url,init) => {
        assert.equal(url,'https://provider.invalid/v1/chat/completions');
        const body = JSON.parse(init.body);
        requests.push(body);
        return respond(body,requests.length,init.signal);
    });
    await handlers.get('chat_changed')();
    const drain = () => vm.runInNewContext('silentExtractChain',env);
    const receive = async (floor=0,action='received') => {
        await handlers.get('message_'+action)(floor);
        await drain();
    };
    const start = async () => {
        ctx.chat.push(player());
        await handlers.get('message_sent')(ctx.chat.length - 1);
        await drain();
    };
    const generate = async (type='normal') => {
        const rows = structuredClone(ctx.chat);
        await env.epistemicGraphInterceptor(rows,8192,assert.fail,type);
        return rows;
    };
    return {ctx,graph,env,handlers,wandActions,requests,warnings,receive,drain,start,generate,
        failures:()=>wandActions.getState().inspector.silentFailures,
        logs:()=>wandActions.getLogs().entries.filter(e=>e.opType === 'ingest_failed'),
        facts:()=>[...graph.facts.values()].map(f=>f.content)};
}

const inline = line => '<ta_zh>'+line+'</ta_zh><ta_graph_delta>'+JSON.stringify(payload(line))+'</ta_graph_delta>';
const enableWindow = h => {
    h.env.__taBridge__.capabilities = {floorAnnotation:true};
    h.env.document[Symbol.for('transam.history.window')] = {recentWindowStart:()=>0};
};

test('开场白浏览、编辑、来回切换和预览请求不建图、不记日志、不拦截。首发只读最后选择', async t => {
    const h = await setup(t,()=>answer(alternative));
    enableWindow(h);
    let stopped=0, saves=0;
    h.ctx.stopGeneration=()=>stopped++;
    h.ctx.saveMetadata=async()=>saves++;
    const first = h.ctx.chat[0];
    await h.handlers.get('message_received')(0,'first_message');
    await h.drain();
    assert.equal(h.requests.length,0);
    for (const id of [1,0,1,2]) {
        Object.assign(first,row([opening,inline(reply),alternative][id],id));
        await h.receive(0,'swiped');
        await h.receive(0,'edited');
        await h.receive();
        await h.generate();
        const packet={type:'normal',messages:[{role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
            {role:'assistant',__taFloor:0,content:'展示用开场卡片'}]};
        await h.handlers.get('chat_completion_settings_ready')(packet);
        assert.ok(packet.messages.length);
        await h.handlers.get('generation_ended')();
    }
    assert.equal(stopped,0);
    assert.equal(saves,0);
    assert.equal(h.requests.length,0);
    assert.equal(h.warnings.length,0);
    assert.equal(h.wandActions.getLogs().entries.length,0);
    assert.equal(h.graph.events.size,0);
    assert.equal(h.graph.coveredFloors.size,0);
    assert.equal(h.graph.timeAnchor?.baseLabel || '','');
    assert.equal(await h.env.window.__haroMemory__.prepareAnalysis(h.ctx.chatId),false);
    await h.start();
    await h.handlers.get('message_sent')(1);
    await h.generate();
    assert.equal(h.requests.length,1);
    assert.match(h.requests[0].messages[1].content,/银钥匙/);
    assert.doesNotMatch(h.requests[0].messages[1].content,/铜钥匙|账本|然后呢/);
    assert.deepEqual(h.facts(),[alternative]);
    assert.deepEqual([...h.graph.coveredFloors.keys()],[0]);
    assert.equal(h.wandActions.getLogs().entries.filter(e=>e.opType==='ingest').length,1);
    const packet={type:'normal',messages:[{role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
        {role:'assistant',__taFloor:0,content:alternative}, {role:'user',__taFloor:1,content:player().mes}]};
    await h.handlers.get('chat_completion_settings_ready')(packet);
    assert.ok(packet.messages.length);
    assert.equal(stopped,0);
    h.ctx.chat.push(row(inline(reply)));
    await h.receive(2);
    await h.handlers.get('generation_ended')();
    assert.deepEqual(h.facts(),[alternative,reply]);
    assert.equal(h.requests.length,1);
});

test('宿主漏发收楼或发送通知时，首次正式生成前处理已选内联开场，重试和重载不重复', async t => {
    const h = await setup(t,()=>answer(opening));
    h.ctx.chat[0]=row(inline(alternative),1);
    await h.handlers.get('chat_changed')();
    await h.generate('quiet');
    assert.equal(h.graph.events.size,0);
    h.ctx.chat.push(player());
    await h.generate();
    assert.deepEqual(h.facts(),[alternative]);
    await h.generate();
    await h.handlers.get('chat_changed')();
    await h.generate();
    assert.deepEqual(h.facts(),[alternative]);
    assert.equal(h.requests.length,0);
    assert.equal(h.wandActions.getLogs().entries.filter(e=>e.opType==='ingest').length,1);
});

test('角色卡正则移除开场选择器后可以首发，准备过程中另选开场仍会拦截', async t => {
    const h=await setup(t,()=>answer(alternative));
    enableWindow(h);
    h.ctx.chat[0]={...row('<div>选择开场白</div>'+alternative,1),extra:{},send_date:1234};
    await h.receive(0,'swiped');
    await h.start();
    const play=async()=>{
        const copy=structuredClone(h.ctx.chat);
        copy[0].mes=alternative;
        await h.env.epistemicGraphInterceptor(copy,8192,assert.fail,'normal');
        return {type:'normal',messages:[{role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
            {role:'assistant',__taFloor:0,content:alternative},{role:'user',__taFloor:1,content:player().mes}]};
    };
    const packet=await play();
    await h.handlers.get('chat_completion_settings_ready')(packet);
    assert.ok(packet.messages.length);
    assert.equal(h.warnings.length,0);
    const stale=await play();
    h.ctx.chat[0]=row(opening);
    await h.handlers.get('chat_completion_settings_ready')(stale);
    assert.equal(stale.messages.length,0);
    assert.match(h.warnings[0],/#0 楼.*发生变化/);
});

test('首发等待开场建图落定，副接口返回错误可继续玩，同一次首发不自动重试', {timeout:5000}, async t => {
    const response=Promise.withResolvers(), started=Promise.withResolvers();
    const h=await setup(t,()=>{started.resolve();return response.promise;});
    h.ctx.chat.push(player());
    const sent=h.handlers.get('message_sent')(1);
    await started.promise;
    await sent;
    const prompt=h.generate();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.wandActions.getLogs().entries.length,0);
    response.resolve(Response.json({error:{}},{status:429}));
    await prompt;
    assert.equal(h.requests.length,1);
    assert.equal(h.failures()[0]?.floor,0);
    assert.equal(h.warnings.length,1);
    assert.match(h.warnings[0],/429/);
    assert.ok(h.wandActions.getLogs().entries.some(e=>e.kind==='recall'));
});

test('首发后删除用户消息回到选择阶段，会取消旧提取，换页不自动重启', {timeout:5000}, async t => {
    const response=Promise.withResolvers(), started=Promise.withResolvers();
    const h=await setup(t,(_,n,signal)=>{
        if (n===1) {started.resolve(signal);return response.promise;}
        return answer(alternative);
    });
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(1);
    const signal=await started.promise;
    h.ctx.chat.pop();
    await h.handlers.get('message_deleted')(1);
    assert.ok(signal.aborted);
    response.resolve(answer(opening));
    await h.drain();
    const count=h.wandActions.getLogs().entries.length;
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.deepEqual(h.facts(),[]);
    assert.equal(h.requests.length,1);
    assert.equal(h.wandActions.getLogs().entries.length,count);
    await h.start();
    assert.equal(h.requests.length,2);
    assert.deepEqual(h.facts(),[alternative]);
});

test('宿主仅通知新回复时也先处理选定开场，保留后续楼的缺段拦截', async t => {
    const h=await setup(t,()=>answer(alternative));
    enableWindow(h);
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.equal(h.requests.length,0);
    h.ctx.chat.push(player(),row(inline(reply)));
    await h.receive(2);
    assert.deepEqual(h.facts(),[alternative,reply]);
    h.ctx.chat.push(player());
    await h.generate();
    const packet={type:'normal', messages:[{role:'system',content:'<ta_rule_core>正文</ta_rule_core>'},
        {role:'assistant',__taFloor:2,content:'另一条分支的正文'}, {role:'user',__taFloor:3,content:player().mes}]};
    await h.handlers.get('chat_completion_settings_ready')(packet);
    assert.equal(packet.messages.length,0);
    assert.match(h.warnings.at(-1),/#2 楼.*有缺段/);
    assert.equal(h.requests.length,1);
});

test('开局首发后仍能修改已使用的分支，完整内联的后续楼不调用副接口', async t => {
    const h = await setup(t, (body,n) => body.max_tokens < 2000
        ? ok('', 'length', {reasoning_content:'...'})
        : answer(n === 1 ? opening : alternative));
    await h.start();
    assert.deepEqual(h.facts(), [opening]);
    assert.equal(h.requests.length,1);
    const wire = h.requests[0];
    assert.equal(wire.max_tokens,4096);
    assert.match(wire.messages[0].content,/开场白/);
    assert.ok(wire.messages[1].content.includes(opening));
    assert.doesNotMatch(wire.messages[1].content,/错误摘要|私密内容|本轮玩家输入/);
    assert.deepEqual([...h.graph.coveredFloors.keys()],[0]);
    await h.receive();
    h.ctx.chat[0] = row('<ta_zh>'+alternative+'</ta_zh>',1);
    await h.receive(0,'swiped');
    assert.deepEqual(h.facts(),[alternative]);
    h.ctx.chat.push(row('<ta_zh>'+reply+'</ta_zh><ta_graph_delta>'+JSON.stringify(payload(reply))+'</ta_graph_delta>'));
    await h.receive(2);
    assert.deepEqual(h.facts(),[alternative,reply]);
    assert.equal(h.requests.length,2);
    assert.equal(h.warnings.length,0);
    assert.equal(h.failures().length,0);
});

const secret = 'private-response-example';
test('兼容接口将推理夹在可见内容中时，只解析最终建图结果', async t => {
    const draft = '{"facts":[],"grants":[],"noNewFacts":true}';
    const h = await setup(t,(_,n)=>ok(n===1
        ? '<think>'+draft+'</think>\n'+JSON.stringify(payload(opening))
        : [{type:'reasoning',text:draft},{type:'text',text:JSON.stringify(payload(alternative))}]));
    await h.start();
    assert.deepEqual(h.facts(),[opening]);
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.deepEqual(h.facts(),[alternative]);
    assert.equal(h.requests.length,2);
    assert.equal(h.failures().length,0);
});

for (const [label, response, reason] of [
    ['截断返回中看似完整的空回执',()=>ok('{"facts":[],"grants":[],"noNewFacts":true}', 'length'),/达到上限/],
    ['只返回思考',()=>ok('', 'stop', {reasoning_content:secret}),/只返回了思考/],
    ['思考标签缺尾',()=>ok('<think>'+JSON.stringify(payload(opening))),/只返回了思考/],
    ['能力条件损坏',()=>ok(JSON.stringify({facts:[{content:opening,requiresAbilities:'读心'}]})),/无法解析/],
    ['空文本',()=>ok(''),/未返回文本/],
    ['拒答',()=>ok('', 'content_filter',{refusal:secret}),/拒绝生成/],
    ['文本缺少合法增量',()=>ok(secret),/无法解析/],
    ['非 JSON 网关响应',()=>new Response(secret),/响应格式错误/],
    ['未授权',()=>Response.json({error:{message:secret}}, {status:401}),/401.*密钥/],
    ['限流',()=>Response.json({error:{message:secret}}, {status:429}),/429.*限流/],
    ['HTTP 成功但返回错误',()=>Response.json({error:{status:503,message:secret}}),/503.*服务/],
    ['网络故障',()=>{throw new TypeError('Failed to fetch '+secret);},/网络和跨域/],
    ['超时',()=>{throw Error('timeout '+secret);},/请求超时/]
]) {
    test('开场副接口异常 · '+label+'，仅显示安全原因，手动重试恢复且不重复', async t => {
        const h=await setup(t,(body,n)=>n === 1 ? response() : answer(opening));
        await h.start();
        const failure=h.failures()[0];
        assert.equal(failure?.floor,0);
        assert.match(failure.reason,reason);
        assert.equal(h.warnings.length,1);
        assert.ok(h.warnings[0].includes(failure.reason));
        assert.equal(h.logs()[0]?.floor,0);
        assert.equal(h.logs()[0]?.summary,failure.reason);
        assert.doesNotMatch(JSON.stringify([h.failures(),h.warnings,h.logs()]),
            /private-response|private-test-key|provider\.invalid|铜钥匙|错误摘要/);
        assert.equal(h.graph.events.size,0);
        assert.equal(h.graph.coveredFloors.size,0);
        assert.equal(h.requests.length,1);
        assert.equal(h.wandActions.retrySilentFailures(),1);
        assert.equal(h.wandActions.retrySilentFailures(),0);
        await h.drain();
        assert.deepEqual(h.facts(),[opening]);
        assert.equal(h.failures().length,0);
        assert.equal(h.requests.length,2);
    });
}

test('开场写入异常与请求失败分开报告，不会把未保存的楼标为成功', async t=>{
    const h=await setup(t,()=>answer(opening));
    const stub=t.mock.method(h.graph,'ingestEvent', async()=>{throw Error('Failed to fetch '+secret);});
    h.env.console={...console,error(){}};
    await h.start();
    assert.match(h.failures()[0].reason,/本地图谱写入失败/);
    assert.equal(h.graph.coveredFloors.size,0);
    assert.doesNotMatch(h.warnings[0],/网络|private-response/);
    stub.mock.restore();
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.deepEqual(h.facts(),[opening]);
    assert.equal(h.failures().length,0);
});

test('开场保存异常保留错误提示且不重复写入，手动重试后没有重复事实',async t=>{
    const h=await setup(t,()=>answer(opening));
    h.env.console={...console,error(){}};
    const storage=vm.runInNewContext('storage',h.env);
    let writes=0;
    t.mock.method(storage,'saveGraphWithUid',async(_,uid,data)=>{
        if(data.facts.length && ++writes===1) throw Error(secret);
        return true;
    });
    await h.start();
    assert.equal(writes,1);
    assert.match(h.failures()[0].reason,/本地图谱保存失败/);
    assert.doesNotMatch(JSON.stringify(h.logs()),/private-response/);
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.equal(writes,2);
    assert.equal(h.failures().length,0);
    assert.deepEqual(h.facts(),[opening]);
});

test('切换开场白会取消旧请求，晚到的错误不覆盖新分支或触发重试', {timeout:5000}, async t=>{
    const first=Promise.withResolvers(), started=Promise.withResolvers();
    const h=await setup(t,(_,n,signal)=>{
        if(n===1){ started.resolve(signal);return first.promise; }
        return answer(alternative);
    });
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(1);
    const signal=await started.promise;
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.ok(signal.aborted);
    first.resolve(Response.json({error:{message:secret}},{status:403}));
    await h.drain();
    assert.deepEqual(h.facts(),[alternative]);
    assert.equal(h.warnings.length,0);
    assert.equal(h.logs().length,0);
    assert.equal(h.wandActions.retrySilentFailures(),0);
});

test('开场局部补缺被截断时保留已核实的事实，重试只补缺项',async t=>{
    const second = '陆离交出了账本。';
    const h=await setup(t,(_,n)=>{
        if(n===1) return answer(opening);
        if(n===2) return ok('', 'length');
        return ok(JSON.stringify({
            present:['陆离'],facts:[{id:'f2',content:second,quote:second}],
            grants:[{npcId:'陆离',factId:'f2',sourceType:'ACTOR',quote:second}]
        }));
    });
    h.ctx.chat[0]=row(opening+second);
    await h.start();
    assert.deepEqual(h.facts(),[opening]);
    const original=[...h.graph.facts.keys()][0];
    assert.equal(h.graph.coveredFloors.has(0),false);
    assert.match(h.failures()[0]?.reason,/局部补缺.*上限/);
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.equal(h.requests.length,3);
    assert.match(h.requests[2].messages[0].content,/仅补指定缺项/);
    assert.ok(h.graph.facts.has(original));
    assert.deepEqual(h.facts(),[opening,second]);
    assert.equal(h.failures().length,0);
    assert.ok(h.graph.coveredFloors.has(0));
});

test('开场诊断记录实际预算、模型、用量和失败阶段，手动重试以新上限独立记录',async t=>{
    const h=await setup(t,(body,n)=>n===1?Response.json({
        choices:[{finish_reason:'length',message:{content:'',reasoning_content:secret}}],
        usage:{prompt_tokens:2055,completion_tokens:4096,completion_tokens_details:{reasoning_tokens:4096}}
    }):answer(opening));
    await h.start();
    const info=h.logs()[0]?.stats?.diagnostics;
    for (const term of ['整楼提取','接口响应','fixture','上限 4096','HTTP 200','结束原因 length','输入 2055','输出 4096','其中思考 4096','耗时','1/1']) {
        assert.ok(info.includes(term),term);
    }
    assert.doesNotMatch(info,/private-response|铜钥匙|private-test-key|provider\.invalid/);
    h.env.getSettings().summaryApi.maxOutputTokens=8192;
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.deepEqual(h.requests.map(r=>r.max_tokens),[4096,8192]);
    const success=h.wandActions.getLogs().entries.find(e=>e.opType==='ingest');
    const detail=success?.stats?.diagnostics;
    assert.match(detail,/手动重试/);
    assert.match(detail,/上限 8192.*自定义/);
    assert.match(detail,/写入 1 条事实/);
    assert.match(detail,/未取得 token 用量/);
    assert.doesNotMatch(detail,/铜钥匙|private-test-key|provider\.invalid/);
    assert.equal(h.logs()[0].stats.diagnostics,info);
});

test('接口错误只带允许的参数和错误码，杜绝回显地址、密钥、任意服务端文字',async t=>{
    const h=await setup(t,()=>Response.json({error:{code:'unsupported_parameter',param:'max_tokens',message:secret}},
        {status:400}));
    h.env.getSettings().summaryApi.model='private-test-key';
    await h.start();
    const info=h.logs()[0].stats.diagnostics;
    assert.match(info,/HTTP 400.*unsupported_parameter.*max_tokens/);
    assert.doesNotMatch(info,/private-response|private-test-key|provider\.invalid/);
});

test('长开场同一次提取只写一份诊断，保留各段用量与部分失败，不算全楼完成',async t=>{
    const h=await setup(t,(_,n)=>n===1?answer(opening):Response.json({error:{message:secret}},
        {status:429,headers:{'Retry-After':'3'}}));
    h.ctx.chat[0]=row(opening+'远处的落日。'.repeat(800));
    await h.start();
    const records=h.wandActions.getLogs().entries.filter(e=>e.stats?.diagnostics);
    assert.equal(records.length,1);
    const info=records[0].stats.diagnostics;
    assert.match(info,/提取不完整/);
    assert.match(info,/1\/2 段[\s\S]+2\/2 段[\s\S]+429.*等待 3 秒/);
    assert.doesNotMatch(info,/private-response|落日|铜钥匙/);
    assert.ok(h.graph.facts.size);
    assert.equal(h.graph.coveredFloors.has(0),false);
});

test('连接测试记录本次草稿上限，错误诊断不保存服务商返回的私有内容，测试不覆盖当前配置',async t=>{
    const h=await setup(t,(_,n)=>n===1?Response.json({error:{message:secret}},{status:401}):ok('ok'));
    const config={...h.env.getSettings().summaryApi,maxOutputTokens:'7168'};
    await assert.rejects(h.wandActions.testSummary(config),/401/);
    const failure=h.wandActions.getLogs().entries[0];
    assert.equal(failure.opType,'api_failed');
    assert.match(failure.summary,/401.*密钥/);
    assert.match(failure.stats.diagnostics,/上限 7168/);
    assert.doesNotMatch(JSON.stringify(failure),/private-response|private-test-key|provider\.invalid/);
    await h.wandActions.testSummary(config);
    const success=h.wandActions.getLogs().entries[0];
    assert.equal(success.opType,'api_request');
    assert.equal(success.title,'建图与回填接口测试');
    assert.match(success.stats.diagnostics,/HTTP 200/);
    assert.deepEqual(h.requests.map(r=>r.max_tokens),[7168,7168]);
    assert.equal(h.env.getSettings().summaryApi.maxOutputTokens,undefined);
});

test('开场、手动重试、后续后台建图和连接测试使用各自的思考参数，正文请求保持原样',async t=>{
    const h=await setup(t,(_,n)=>n===1?ok('', 'length'):answer(n===2?opening:reply));
    const api=h.env.getSettings().summaryApi;
    Object.assign(api,{model:'qwen3',disableThinking:true});
    await h.start();
    assert.equal(h.requests[0].enable_thinking,false);
    assert.match(h.logs()[0].stats.diagnostics,/请求关闭思考.*enable_thinking/);
    api.thinkingParam='thinking';
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.deepEqual(h.requests[1].thinking,{type:'disabled'});
    await h.generate();
    const story={type:'normal',messages:[{role:'user',content:player().mes}],thinking:{type:'enabled'}};
    await h.handlers.get('chat_completion_settings_ready')(story);
    assert.deepEqual(story.thinking,{type:'enabled'});
    assert.equal(story.enable_thinking,undefined);
    h.ctx.chat.push(row('<ta_zh>'+reply+'</ta_zh>'));
    await h.receive(2);
    assert.deepEqual(h.requests[2].thinking,{type:'disabled'});
    await h.wandActions.testSummary({...api,thinkingParam:'reasoning_effort'});
    assert.equal(h.requests[3].reasoning_effort,'none');
    assert.equal(h.requests[3].thinking,undefined);
    assert.equal(h.requests.length,4);
    assert.equal(api.thinkingParam,'thinking');
});
