import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';

const opening = '沈星收起了铜钥匙。';
const alternative = '沈星交出了银钥匙。';
const reply = '沈星翻开了账本。';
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
    return {ctx,graph,env,handlers,wandActions,requests,warnings,receive,drain,
        failures:()=>wandActions.getState().inspector.silentFailures,
        logs:()=>wandActions.getLogs().entries.filter(e=>e.opType === 'ingest_failed'),
        facts:()=>[...graph.facts.values()].map(f=>f.content)};
}

test('无标签开局与另一条开场白各抽取一次，完整内联的后续楼不调用副接口', async t => {
    const h = await setup(t, (body,n) => body.max_tokens < 2000
        ? ok('', 'length', {reasoning_content:'...'})
        : answer(n === 1 ? opening : alternative));
    await h.receive();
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
    h.ctx.chat.push({is_user:true, name:'林舟', mes:'然后呢？'},
        row('<ta_zh>'+reply+'</ta_zh><ta_graph_delta>'+JSON.stringify(payload(reply))+'</ta_graph_delta>'));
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
    await h.receive();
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
        await h.receive();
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
    await h.receive();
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
    await h.receive();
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
    await h.handlers.get('message_received')(0);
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
    await h.receive();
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
    await h.receive();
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
    await h.receive();
    const info=h.logs()[0].stats.diagnostics;
    assert.match(info,/HTTP 400.*unsupported_parameter.*max_tokens/);
    assert.doesNotMatch(info,/private-response|private-test-key|provider\.invalid/);
});

test('长开场同一次提取只写一份诊断，保留各段用量与部分失败，不算全楼完成',async t=>{
    const h=await setup(t,(_,n)=>n===1?answer(opening):Response.json({error:{message:secret}},
        {status:429,headers:{'Retry-After':'3'}}));
    h.ctx.chat[0]=row(opening+'远处的落日。'.repeat(800));
    await h.receive();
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
    assert.equal(success.title,'总结接口测试');
    assert.match(success.stats.diagnostics,/HTTP 200/);
    assert.deepEqual(h.requests.map(r=>r.max_tokens),[7168,7168]);
    assert.equal(h.env.getSettings().summaryApi.maxOutputTokens,undefined);
});
