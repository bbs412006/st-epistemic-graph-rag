import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { embedText, generateSummary, normalizeProviderConfig, testProviderApi, graphThinkingPlan } from '../provider_api.js';

const config = { mode:'openai-compatible', baseUrl:'https://gateway.invalid/v1', apiFormat:'auto',
    model:'chat', disableThinking:true, maxOutputTokens:3100, savedApiKey:'private-test-key' };
const task = { graphBuild:true, prompt:'test', systemPrompt:'index' };
function capture(t) {
    const calls = [];
    t.mock.method(globalThis,'fetch',async (url, init)=>{
        const body = JSON.parse(init.body);
        calls.push(body);
        if (url.endsWith('/embeddings')) return Response.json({data:[{embedding:[1,0]}]});
        if (body.messages) return Response.json({choices:[{message:{content:'ok'}}]});
        return Response.json({candidates:[{content:{parts:[{text:'ok'}]}}]});
    });
    return calls;
}

test('建图专用开关默认不改变请求，评分、建档、结晶和向量不继承',async t=>{
    const calls = capture(t);
    const original = { ...config };
    delete original.disableThinking;
    await generateSummary(original,task);
    await generateSummary({ ...config,disableThinking:false,thinkingParam:'thinking' },task);
    await generateSummary(config,{prompt:task.prompt, systemPrompt:task.systemPrompt});
    assert.deepEqual(calls[1],calls[0]);
    assert.deepEqual(calls[2],calls[0]);
    assert.deepEqual(Object.keys(calls[0]).sort(),['max_tokens','messages','model','stream']);
    assert.equal(normalizeProviderConfig('summary', {...config,disableThinking:'false'}).disableThinking, undefined);
    const vector = normalizeProviderConfig('vector', {...config,thinkingParam:'thinking'});
    assert.equal(vector.disableThinking,undefined);
    assert.equal(vector.thinkingParam,undefined);
    await embedText(config,'test');
    assert.deepEqual(Object.keys(calls[3]).sort(),['input','model']);
});

test('自定义接口按服务商和模型选择一种参数，测试连接与建图一致，手动选择优先',async t=>{
    const calls = capture(t);
    for (const [model,host,key,expected,manual] of [
        ['deepseek-v4-flash','','thinking',{type:'disabled'}],
        ['vendor/GLM-4.6','','thinking',{type:'disabled'}],
        ['kimi-k2.5','','thinking',{type:'disabled'}],
        ['alias','api.deepseek.com','thinking',{type:'disabled'}],
        ['Qwen/Qwen3-32B','','enable_thinking',false],
        ['custom','dashscope-intl.aliyuncs.com','enable_thinking',false],
        ['deepseek-ai/DeepSeek-V3.2','api.siliconflow.cn','enable_thinking',false],
        ['qwen/qwen3-32b','openrouter.ai','reasoning',{enabled:false}],
        ['gpt-5-mini','api.openai.com','reasoning_effort','minimal'],
        ['gpt-5.1','api.openai.com','reasoning_effort','none'],
        ['qwen3','','thinking',{type:'disabled'},'thinking'],
        ['deepseek-v4-flash','','chat_template_kwargs',{enable_thinking:false},'chat_template_kwargs'],
        ['alias','','enable_thinking',false,'enable_thinking'],
        ['alias','','reasoning_effort','none','__proto__']
    ]) {
        const cfg = {...config,model,thinkingParam:manual,baseUrl:host?'https://'+host+'/v1':config.baseUrl};
        const diagnostics = {};
        await generateSummary(cfg,{...task,diagnostics});
        await testProviderApi('summary',cfg);
        for (const body of calls.slice(-2)) {
            const limitKey = /^gpt-5(?:\b|[.-])/i.test(model) ? 'max_completion_tokens' : 'max_tokens';
            assert.deepEqual(Object.keys(body).sort(),['model','messages','stream',limitKey,key].sort());
            assert.equal(body[limitKey],3100);
            assert.deepEqual(body[key],expected,model);
        }
        assert.match(diagnostics.thinking,new RegExp(key));
        assert.doesNotMatch(JSON.stringify(diagnostics),/private-test|gateway\.invalid/);
    }
});

test('Google 原生只写 generationConfig.thinkingConfig，区分预算为零和无法关闭的型号', async t=>{
    const calls=capture(t);
    for (const [model,expected,manual] of [
        ['gemini-2.5-flash',{thinkingBudget:0}],
        ['models/gemini-2.5-pro',{thinkingBudget:128}],
        ['gemini-3-flash-preview',{thinkingLevel:'MINIMAL'}],
        ['gemini-3.1-pro-preview',{thinkingLevel:'LOW'}],
        ['gemini-3.7-flash',{thinkingLevel:'LOW'}],
        ['gemini-4-helium',{thinkingLevel:'LOW'}],
        ['gemini-helium',{thinkingLevel:'LOW'}],
        ['gemini-4-he',{thinkingLevel:'LOW'}],
        ['proxy',{thinkingLevel:'MINIMAL'},'minimal'],
        ['proxy',{thinkingBudget:0},'thinking']
    ]) {
        const cfg={...config,model,thinkingParam:manual,baseUrl:'https://generativelanguage.googleapis.com/v1beta'};
        const diagnostics={};
        await generateSummary(cfg,{...task,diagnostics});
        const body=calls.at(-1);
        assert.deepEqual(body.generationConfig,{maxOutputTokens:3100,thinkingConfig:expected});
        assert.deepEqual(Object.keys(body).sort(),['contents','generationConfig','safetySettings','systemInstruction']);
        assert.match(diagnostics.thinking,expected.thinkingBudget === 0 ? /请求关闭/ : /请求降低/);
        assert.equal(graphThinkingPlan(cfg).native,true);
        await generateSummary(cfg,{prompt:'judge'});
        assert.deepEqual(calls.at(-1).generationConfig,{maxOutputTokens:3100});
    }
    // Gemini Helium (HE) uses thinkingLevel with min=LOW and max=HIGH (xhigh clamped to HIGH),
    // while Hydrogen/Neon permit XHIGH.
    for (const [model, level, expected] of [
        ['gemini-4-helium', 'minimal', 'LOW'],
        ['gemini-helium', 'medium', 'MEDIUM'],
        ['gemini-helium', 'high', 'HIGH'],
        ['gemini-4-helium', 'xhigh', 'HIGH'],
        ['gemini-4-he', 'xhigh', 'HIGH'],
        ['gemini-hydrogen', 'xhigh', 'XHIGH'],
        ['gemini-4-neon', 'xhigh', 'XHIGH'],
    ]) {
        const plan = graphThinkingPlan({
            ...config, model, disableThinking: false, thinkingLevel: level,
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        });
        assert.equal(plan.native, true);
        assert.deepEqual(plan.params, { thinkingLevel: expected }, `${model}@${level}`);
    }
});

test('参数被服务商拒绝时保留安全诊断，不自动换参数重发剧情',async t=>{
    let count=0;
    t.mock.method(globalThis,'fetch',async()=>{
        count++;
        return Response.json({error:{code:'unsupported_parameter',param:'thinking',message:'private-message'}},{status:400});
    });
    const info={};
    await assert.rejects(testProviderApi('summary',{...config,model:'deepseek-v4'}, {}, undefined, info),/HTTP 400/);
    assert.equal(count,1);
    assert.equal(info.parameter,'thinking');
    assert.equal(info.providerCode,'unsupported_parameter');
    assert.doesNotMatch(JSON.stringify(info),/private-message|private-test/);
});

test('酒馆连接档的覆盖参数与取消信号分离，使用后不改变原连接档',async()=>{
    const cfg={mode:'profile',profileId:'demo',disableThinking:true};
    const profile={api:'custom',model:'qwen3'};
    const calls=[];
    const ctx={ConnectionManagerRequestService:{
        getProfile:()=>profile,
        sendRequest(...args){ calls.push(args);return {content:'ok'}; }
    }};
    await generateSummary(cfg,task,ctx);
    assert.ok(calls[0][3].signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(calls[0][4].custom_include_body),{enable_thinking:false});
    profile.api='makersuite';
    await generateSummary(cfg,task,ctx);
    assert.equal(calls[1][4].reasoning_effort,'min');
    profile.api='deepseek';
    await generateSummary(cfg,task,ctx);
    assert.equal(calls[2][4].include_reasoning,false);
    await generateSummary(cfg,{prompt:'judge'},ctx);
    assert.equal(calls[3][4].include_reasoning,undefined);
    assert.deepEqual(profile,{api:'deepseek',model:'qwen3'});
});

test('主模型仅覆盖这一笔建图请求，正文和并发静默调用保持原样，取消和异常均卸载监听',async()=>{
    const cfg={mode:'tavern',disableThinking:true};
    const bus=new EventEmitter();
    const ctx={mainApi:'openai',eventSource:bus,eventTypes:{CHAT_COMPLETION_SETTINGS_READY:'ready'},
        generateRaw({prompt}){
            const data={type:'quiet',messages:[...prompt],chat_completion_source:'custom',model:'DeepSeek-V4-Flash',
                include_reasoning:true,custom_include_body:'{"keep":true}'};
            for (const other of [{...data,type:'normal'},structuredClone(data)]) {
                bus.emit('ready',other);
                assert.equal(other.include_reasoning,true);
                assert.equal(other.custom_include_body,'{"keep":true}');
            }
            bus.emit('ready',data);
            assert.deepEqual(JSON.parse(data.custom_include_body),{keep:true,thinking:{type:'disabled'}});
            return 'ok';
        }};
    await generateSummary(cfg,task,ctx);
    assert.equal(bus.listenerCount('ready'),0);
    ctx.generateRaw=()=>{throw Error('failure');};
    await assert.rejects(generateSummary(cfg,task,ctx),/failure/);
    assert.equal(bus.listenerCount('ready'),0);
    const controller=new AbortController();
    ctx.generateRaw=()=>{controller.abort();return new Promise(()=>{});};
    await assert.rejects(generateSummary(cfg,{...task,signal:controller.signal},ctx),error=>error.name==='AbortError');
    assert.equal(bus.listenerCount('ready'),0);
});
