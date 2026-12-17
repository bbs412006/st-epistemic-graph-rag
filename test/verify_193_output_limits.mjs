import assert from 'node:assert/strict';
import test from 'node:test';
import { generateSummary, normalizeProviderConfig, testProviderApi, embedTexts } from '../provider_api.js';

const custom = {
    mode:'openai-compatible', apiFormat:'openai', baseUrl:'https://fixture.invalid/v1',
    model:'test-model', savedApiKey:'hidden-test-key'
};

test('单次最大输出只接受正整数，空值恢复旧任务默认，向量配置不接收该字段',()=>{
    const normalize = value => normalizeProviderConfig('summary',{...custom,maxOutputTokens:value});
    for (const v of [0,-1,1.5,false,[],{},NaN,Infinity,'0','-8','1e4','8192.5','9.9','NaN','9k',Number.MAX_SAFE_INTEGER+1]) {
        assert.throws(()=>normalize(v),/正整数/);
    }
    for (const v of ['', ' ',null,undefined]) assert.equal('maxOutputTokens' in normalize(v),false);
    assert.equal(normalize(' 8192 ').maxOutputTokens,8192);
    assert.equal(normalize(1).maxOutputTokens,1);
    assert.equal('maxOutputTokens' in normalizeProviderConfig('vector',{...custom,maxOutputTokens:8192}),false);
});

test('接口指定值覆盖各任务预算，OpenAI 和 Google 用各自字段，连接测试和真实请求一致', async t=>{
    const requests=[];
    t.mock.method(globalThis,'fetch',async (url,init)=>{
        const body=JSON.parse(init.body);
        requests.push(body);
        if(url.endsWith('/embeddings'))return Response.json({data:[{embedding:[1,0]}]});
        if(body.messages)return Response.json({choices:[{message:{content:'ok'},finish_reason:'stop'}],
            usage:{prompt_tokens:92,completion_tokens:31,completion_tokens_details:{reasoning_tokens:24},total_tokens:123}});
        return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:'ok'}]}}],
            usageMetadata:{promptTokenCount:92,candidatesTokenCount:7,thoughtsTokenCount:24,totalTokenCount:123}});
    });
    for(const apiFormat of ['openai','google']){
        const config={...custom,apiFormat,maxOutputTokens:8192};
        const isGoogle=apiFormat==='google';
        const limit=()=>isGoogle?requests.at(-1).generationConfig.maxOutputTokens:requests.at(-1).max_tokens;
        for(const responseLength of [undefined,512,1024,1400,4096]){
            const diagnostics={};
            await generateSummary(config,{prompt:'private-body',responseLength,diagnostics});
            assert.equal(limit(),8192);
            assert.equal(diagnostics.limit,8192);
            assert.equal(diagnostics.custom,true);
            assert.equal(diagnostics.http,200);
            assert.equal(diagnostics.input,92);
            assert.equal(diagnostics.output,isGoogle?7:31);
            assert.equal(diagnostics.reasoning,24);
            assert.equal(diagnostics.total,123);
            assert.equal(diagnostics.finish,isGoogle?'STOP':'stop');
            assert.doesNotMatch(JSON.stringify(diagnostics),/fixture\.invalid|hidden-test-key|private-body/);
        }
        await testProviderApi('summary',config);
        assert.equal(limit(),8192);
        await generateSummary({...config,maxOutputTokens:''},{responseLength:512});
        assert.equal(limit(),512);
        await generateSummary({...config,maxOutputTokens:undefined},{});
        assert.equal(limit(),undefined);
    }
    await embedTexts({...custom,maxOutputTokens:8192},['input']);
    assert.deepEqual(Object.keys(requests.at(-1)).sort(),['input','model']);
});

test('主接口和连接档使用同一输出设置，宿主未报告用量时不估算',async()=>{
    let limit;
    const ctx={
        generateRaw:async opts=>{limit=opts.responseLength;return 'ok';},
        ConnectionManagerRequestService:{async sendRequest(_,messages,max){limit=max;return {content:'ok'};}}
    };
    for (const mode of ['profile','tavern']) {
        const config={mode,profileId:'test',maxOutputTokens:'6500'};
        const diagnostics={};
        await generateSummary(config,{responseLength:512,diagnostics},ctx);
        assert.equal(limit,6500);
        assert.equal(diagnostics.limit,6500);
        assert.equal(diagnostics.protocol,mode);
        assert.equal(diagnostics.output,undefined);
        await generateSummary({...config,maxOutputTokens:''},{},ctx);
        assert.equal(limit,undefined);
    }
});

test('操作诊断随日志保存与清空，重开后按接口、错误码和第 0 楼检索',async()=>{
    const {createMemoryLogStore,filterLogEntries}=await import('../memory_logs.js');
    const disk=new Map();
    const store=()=>createMemoryLogStore({storage:{
        setItem:(k,v)=>disk.set(k,v),getItem:k=>disk.get(k),removeItem:k=>disk.delete(k)
    }});
    store().appendOp('a',{floor:0,opType:'ingest_failed',title:'开场白建图失败',stats:{diagnostics:'OpenAI 兼容 · HTTP 429'}});
    const second=store();
    const saved=second.getLogs('a');
    for (const query of ['openai','429','#0','第0楼']) {
        assert.equal(filterLogEntries(saved,{filter:'op',query}).length,1);
    }
    assert.equal(second.getLogs('b').length,0);
    second.clearChat('a');
    assert.equal(store().getLogs('a').length,0);
});
