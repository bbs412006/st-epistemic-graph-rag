// Measure only the time until a later writer can start. The simulated endpoint
// deliberately waits *after* queueing the probe. No remote provider is used.
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {resolve} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import vm from 'node:vm';

const quote='沈星在渡口取走蓝色信封。';
const actor='沈星';
const current=fileURLToPath(new URL('../',import.meta.url));
const reference=process.env.HARO_COMPARE_DIR;

async function run(root,kind,ms) {
    const load=name=>import(pathToFileURL(resolve(root,name)));
    const {bootHarness}=await load('test/host_fixture.mjs');
    const {LongTermEpistemicGraph}=await load('long_term_graph_rag.js');
    const repair=await load('npc_repair.js');
    const personal=kind==='npc';
    const {ctx,idxSandbox:e,graph,wandActions:ui}=await bootHarness({
        chat:[{name:actor,mes:'<ta_zh>'+quote+'</ta_zh>',is_user:false,swipe_id:0,extra:{}}],
        withBridge:false,bookName:kind==='vector'?'':'summary'
    });
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){},async saveChat(){}});
    Object.assign(e.getSettings(),{includeTags:'ta_zh',autoHideCoveredFloors:false,autoSeedProfileFromLore:false});
    if (personal) graph.registerNpc(actor);
    let generated=0, queued, delay, finished=false, concurrent;
    Object.assign(e,repair,{LongTermEpistemicGraph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        generateSummary:async()=>{
            generated++;
            const item=personal ? {source:0,memories:[{content:quote,quote,sourceType:'ACTOR'}]} :
                {source:0,participants:[actor],facts:[{id:'s',content:quote,quote}],
                    grants:[{npcId:actor,factId:'s',sourceType:'ACTOR',quote}]};
            return JSON.stringify({items:[item]});
        }});
    const simulate=async()=>{
        const start=performance.now();
        queued=e.enqueueGraphWrite(ctx.chatId,()=>{delay=performance.now()-start;concurrent=!finished;});
        await sleep(ms);
        finished=true;
    };
    if(kind==='vector'){
        Object.assign(vm.runInContext('embedder',e),{enabled:true,spaceId:'demo',dimension:2,
            async embedTexts(texts){await simulate();return texts.map(()=>new Float32Array([1,0]));}});
    } else ctx.loadWorldInfo=async()=>{
        if(generated && !queued) await simulate();
        return {entries:{}};
    };
    if(personal)await ui.repairNpc(actor,'full');
    else await ui.start('gap');
    assert.ok(queued);
    await queued;
    assert.equal(graph.facts.size,1);
    assert.equal(generated,1);
    if (root===current) assert.ok(concurrent,kind+' held the shared queue while waiting');
    return {waitMs:+delay.toFixed(2),concurrent};
}
for(const kind of ['vector','book','npc']) {
    for(const tag of reference?['previous','current']:['current']) {
        const results=[];
        for(let i=0;i<3;i++)results.push(await run(tag==='previous'?reference:current,kind,400));
        const sorted=results.map(row=>row.waitMs).sort((a,b)=>a-b);
        console.log(JSON.stringify({kind,tag,medianMs:sorted[1],results}));
    }
}
