// Offline comparison of time spent in the generation interceptor. Run alone
// to avoid competition from other benchmarks. No provider credentials needed.
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';
import {EmbeddingService} from '../embedding_service.js';
import {bootHarness} from './host_fixture.mjs';

const limit=Number(process.argv.find(arg=>arg.startsWith('--limit='))?.slice(8) || 3000);
assert.ok(Number.isInteger(limit) && limit>=80 && limit<=10000);
const config={mode:'openai-compatible',apiFormat:'openai',baseUrl:'https://mock.invalid/v1',model:'mock-vec'};
const coordinates=[1,1,1,2];

async function benchmark(count,delay,rounds,scene=false) {
    const names=scene ? ['沈星','林雪'] : ['沈星'];
    const chat=[
        {is_user:false,name:names[0],mes:'<ta_zh>'+names.join('和')+'在岸边见到旧友。'+'轮船进港，夜色渐深。'.repeat(56)+'</ta_zh>'},
        {is_user:true,name:'林舟',mes:'我取出黑色的小盒子，放在桌上。'}
    ];
    const {ctx,graph,idxSandbox:env,wandActions:ui}=await bootHarness({chat,chatId:'query-'+count});
    Object.assign(env,{setTimeout,clearTimeout,performance,refreshMemoryPanel(){}});
    Object.assign(env.getSettings(),{enabled:true,speakerMode:scene?'scene':'manual',activeSpeaker:names[0],
        autoSeedProfileFromLore:false,autoHideCoveredFloors:false,vectorApi:config,vectorTimeoutMs:limit});
    ctx.name2=scene?'多角色世界卡':names[0];
    ctx.characters=[{name:ctx.name2}];
    const provider=graph.embedder=new EmbeddingService({config});
    for (const name of names) graph.registerNpc(name);
    for (let i=0;i<count;i+=100) {
        const facts=Array.from({length:100},(_,j)=>({id:'q'+(i+j),content:'沈星在大桥边找到一个银质盒子，编号为'+(i+j)+'。',
            entities:['沈星','大桥','盒子'],keywords:['银质','物品'+(i+j)]}));
        await graph.ingestEvent({event:{id:'e'+i,messageId:0,participants:names},facts,
            epistemicGrants:facts.flatMap(f=>names.map(npcId=>({npcId,factId:f.id,sourceType:'ACTOR',learnedAtMsg:0})))},
            {skipEmbedding:true});
    }
    for (const fact of graph.facts.values()) {
        fact.embedding=new Float32Array(coordinates);
        fact.embeddingSpace=provider.spaceId;
    }
    graph.messagePresence.set(0,new Set(names));
    const elapsed=[],requests=[],usedVector=[];
    const originalFetch=globalThis.fetch;
    const inputs=[];
    globalThis.fetch=async(url,options)=>{
        assert.equal(url,config.baseUrl+'/embeddings');
        const {input}=JSON.parse(options.body);
        inputs.push(input.map(t=>t.length));
        await wait(delay,null,{signal:options.signal});
        return Response.json({data:input.map((_,index)=>({index,embedding:coordinates}))});
    };
    try {
        for (let i=0;i<rounds;i++) {
            // Avoid a warm cache disguising HTTP latency across sends.
            chat[1].mes='我取出黑色的小盒子，放在桌上。编号'+i;
            inputs.length=0;
            const start=performance.now();
            await env.epistemicGraphInterceptor(structuredClone(chat),8192,()=>assert.fail('正文被拦截'),'normal');
            const ms=Math.round(performance.now()-start);
            const log=ui.getLogs().entries.find(e=>e.kind==='recall');
            assert.ok(log);
            elapsed.push(ms);
            requests.push(inputs.length);
            usedVector.push(Boolean(log.usedVector));
            // Keep late completions outside the measured interval.
            await wait(Math.max(5,delay-ms+50));
            await provider.yieldToQueries?.();
        }
        assert.ok(requests.some(Boolean),'基准未触发向量请求');
        const sorted=elapsed.toSorted((a,b)=>a-b);
        const medianMs=(sorted[Math.floor((rounds-1)/2)]+sorted[Math.floor(rounds/2)])/2;
        console.log(JSON.stringify({count,people:names.length,delay,limit,elapsed,medianMs,requests,usedVector}));
    } finally {
        provider.invalidateConfig();
        globalThis.fetch=originalFetch;
    }
}

await benchmark(300,180,5);
await benchmark(1500,220,5,true);
await benchmark(7500,1400,4);
await benchmark(300,3200,5);
