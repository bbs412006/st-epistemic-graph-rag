import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate as tick} from 'node:timers/promises';
import vm from 'node:vm';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import * as repair from '../npc_repair.js';
import {floorStamp} from '../backfill.js';

const actor='沈星', text='沈星在渡口取走蓝色信封。';
const row=()=>({name:actor,is_user:false,mes:'<ta_zh>'+text+'</ta_zh>',swipe_id:0,extra:{}});
const fact={id:'letter',content:text,quote:text};
const response={source:0,participants:[actor],facts:[fact],
    grants:[{npcId:actor,factId:fact.id,sourceType:'ACTOR',quote:text}]};

async function host({book=false,personal=false,chat=[row()]}={}) {
    const {ctx,idxSandbox:e,graph,wandActions:ui,handlers}=await bootHarness({
        chat,withBridge:false,bookName:book?'渡口纪事':'',bookData:{entries:{}}
    });
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){},async saveChat(){}});
    Object.assign(e.getSettings(),{includeTags:'ta_zh',autoHideCoveredFloors:false,autoSeedProfileFromLore:false});
    let calls=0;
    Object.assign(e,repair,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        generateSummary:async()=>{
            calls++;
            return JSON.stringify({items:[personal?{source:0,memories:[{content:text,quote:text,sourceType:'ACTOR'}]}:response]});
        }});
    if(personal)graph.registerNpc(actor);
    return {ctx,e,graph,ui,handlers,calls:()=>calls,run:()=>personal?ui.repairNpc(actor,'full'):ui.start('gap'),
        ...vm.runInContext('({embedder,storeState,storage})',e)};
}

// A barrier gives a deterministic queue test even on very slow CI machines.
// Release in finally so that a regression cannot deadlock the test runner.
async function blocked(kind,fn) {
    const h=await host({book:kind!=='vector',personal:kind==='personal'});
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    const pause=()=>{entered.resolve();return release.promise;};
    if(kind==='vector') Object.assign(h.embedder,{enabled:true,spaceId:'mock',dimension:2,
        async embedTexts(texts){await pause();return texts.map(()=>new Float32Array([1,0]));}});
    else h.ctx.loadWorldInfo=async()=>{if(h.calls())await pause();return {entries:{}};};
    const running=h.run();
    try {
        await Promise.race([entered.promise,running.then(()=>assert.fail('未进入模拟请求'))]);
        await fn(h,running);
    } finally {release.resolve();}
    return {h,result:await running};
}

for(const kind of ['vector','book','personal']) test('慢接口期间后续写入可以完成 · '+kind,{timeout:5000},async()=>{
    const {h}=await blocked(kind,async({graph,storeState,e,ctx})=>{
        assert.equal(graph.facts.size,0);
        let reached=false;
        const queued=e.enqueueGraphWrite(ctx.chatId,()=>{reached=true;});
        await tick();
        assert.equal(reached,true);
        await queued;
        assert.equal(storeState.activeWriteContext,null);
    });
    assert.equal(h.calls(),1);
    assert.equal(h.graph.facts.size,1);
    if(kind==='vector')assert.deepEqual([...h.graph.facts.values().next().value.embedding],[1,0]);
});
for(const change of ['swipe','text','filter','persona','revision','epoch','graph','book','hidden']) {
    test('等待向量期间失效不覆盖旧图 · '+change, {timeout:5000},async()=>{
        let h;
        const result=await blocked('vector',async current=>{
            h=current;
            const {ctx,graph,e,storeState}=h;
            switch(change) {
                case 'swipe': ctx.chat[0].swipe_id++;break;
                case 'text':ctx.chat[0].mes='修改后的剧情';break;
                case 'filter': e.getSettings().includeTags='story';break;
                case 'persona':ctx.name1='苏青';break;
                case 'revision':storeState.activeGraphRevision++;break;
                case 'epoch':storeState.sessionEpoch++;break;
                case 'graph':graph.registerNpc('陆离'); graph.graphVersion++;break;
                case 'book':ctx.chatMetadata.world_info='别的书';break;
                case 'hidden':ctx.chat[0].extra.manual_hidden=true;break;
            }
        }).catch(err=>({error:err}));
        if (result.error) assert.match(result.error.message,/变化|切换|重新|失效|中断|停止/);
        else assert.ok(result.result.aborted);
        assert.equal(h.graph.facts.size,0);
        assert.equal(h.graph.events.size,0);
        if(change==='graph')assert.ok(h.graph.npcs.has('陆离'));
        assert.equal(h.calls(),1);
    });
}

test('不响应的向量服务可停止，迟到的结果不能补写',{timeout:5000},async()=>{
    const {h,result}=await blocked('vector',async({ui},running)=>{
        ui.stop();
        assert.ok((await running).aborted);
    });
    await tick();
    assert.equal(result.completed,0);
    assert.equal(h.graph.facts.size,0);
});
test('向量失败只影响向量，已核实事实仍可保存和复用',async()=>{
    const h=await host();
    Object.assign(h.embedder,{enabled:true,spaceId:'mock',async embedTexts(){throw Error('offline');}});
    assert.equal((await h.run()).completed,1);
    await h.run();
    assert.equal(h.calls(),1);
    assert.equal(h.graph.facts.size,1);
    assert.ok(h.graph.knowledgeEdges.get(actor).size);
});
test('2.4.0 实际序列化的存档载入、补缺、再次保存不丢手改与知情版本',async()=>{
    const old=JSON.parse(readFileSync(new URL('./fixtures/backfill-240.json',import.meta.url)));
    const h=await host({chat:old.chat});
    h.e.getSettings().includeTags=''; // The 2.4 fixture used the default extraction rules.
    const {graph}=h;
    const check=()=>{
        const [id]=old.save.facts[0];
        assert.equal(graph.facts.size,1);
        assert.equal(graph.facts.get(id).content,old.save.facts[0][1].content);
        assert.equal(graph.knowledgeEdges.get('阿辰').get(id).manual,true);
        assert.equal(graph.knowledgeEdges.get('阿宁').get(id).distortedContent,'我只看到信封上的红印。');
        assert.equal(graph.coveredFloors.get(0),floorStamp(old.chat[0]));
        assert.equal(graph.commitments.size,1);
    };
    graph.deserialize(old.save);
    check();
    assert.deepEqual([...(await h.ui.previewBackfill()).plannedFloors],[]);
    await h.run();
    assert.equal(h.calls(),0);
    graph.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
    check();
});

test('保存途中总结书原地改写时撤回候选，恢复原图并保留旧档',async()=>{
    const {ctx,storage,graph,run}=await host({book:true});
    const book={entries:{1:{content:'先前摘要',extra:{ta_big_summary_v1:{batch:'story',source:[]}}}}};
    ctx.loadWorldInfo=async()=>book;
    const written=[];
    storage.saveGraphWithUid=async(_chat,_uid,save)=>{
        written.push(save.facts.length);
        book.entries[1].content='替换后的摘要';
        return true;
    };
    await assert.rejects(run(),/回填保存未确认|来源已变化/);
    assert.deepEqual(written,[1,0]);
    assert.equal(graph.facts.size,0);
    assert.equal(graph.coveredFloors.size,0);
});

test('向量超时后只提交可核对的文本，迟到向量不影响已发布快照',async()=>{
    const {e,run,graph,embedder,storeState}=await host();
    const late=Promise.withResolvers();
    let aborted=false;
    e.setTimeout=(fn,ms)=>ms===20000 ? setTimeout(fn,1) : 0;
    Object.assign(embedder,{enabled:true,spaceId:'offline',dimension:2,embedTexts(_texts,{signal}){
        signal.addEventListener('abort',()=>{aborted=true;},{once:true});
        return late.promise;
    }});
    assert.equal((await run()).completed,1);
    assert.ok(aborted);
    const published=storeState.published;
    late.resolve([new Float32Array([0,1])]);
    await tick();
    assert.ok(![...graph.facts.values()][0].embedding);
    assert.equal(storeState.published,published);
});
test('模型请求途中修改图谱时不向向量接口继续发送旧结果',async()=>{
    const {e,graph,embedder,run}=await host();
    let calls=0;
    Object.assign(embedder,{enabled:true,spaceId:'offline',async embedTexts(){calls++;return [];}});
    e.generateSummary=async()=>{
        graph.addManualFact({content:'沈星保留了手写便条。',messageId:0,npcIds:[actor]});
        return JSON.stringify({items:[response]});
    };
    await assert.rejects(run(),/图谱版本已变化/);
    assert.equal(calls,0);
    assert.equal(graph.facts.size,1);
    assert.match([...graph.facts.values()][0].content,/手写便条/);
});
