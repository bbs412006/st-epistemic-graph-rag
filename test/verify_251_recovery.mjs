import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bootHarness} from './host_fixture.mjs';
import {generateSummary} from '../provider_api.js';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import * as repair from '../npc_repair.js';
import {mergeBackfillItem} from '../backfill_merge.js';

const actor='林澈', line='林澈在渡口取出白色船票。';
const row=body=>({is_user:false,swipe_id:0,extra:{},name:actor,mes:'<ta_zh>'+body+'</ta_zh>'});
const cfg={mode:'openai-compatible',baseUrl:'https://pipe.invalid/v1',apiFormat:'openai',model:'test',maxOutputTokens:4096};
async function host(chat,call=generateSummary) {
    const {ctx,idxSandbox:e,graph,wandActions:ui}=await bootHarness({chat,withBridge:false});
    Object.assign(ctx,{name1:'沈岚',async saveMetadata(){},async saveChat(){}});
    Object.assign(e.getSettings(),{includeTags:'ta_zh',summaryApi:cfg,autoHideCoveredFloors:false,autoSeedProfileFromLore:false});
    Object.assign(e,repair,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},generateSummary:call});
    graph.registerNpc(actor);
    return {graph,ui};
}
function answer(personal) {
    const proof={content:line,quote:line};
    return JSON.stringify({items:[personal?{source:0,memories:[{...proof,sourceType:'ACTOR'}]}:
        {source:0,participants:[actor],facts:[{id:'a',...proof}],grants:[{factId:'a',npcId:actor,sourceType:'ACTOR',quote:line}]}]});
}
for (const personal of [true,false]) test('HTTP 200 的 length 不能写入或误报完成 · '+(personal?'单人物':'回填'),async t=>{
    const full=answer(personal);
    let input,reason,calls=0;
    t.mock.method(globalThis,'fetch',async url=>{
        assert.equal(url,'https://pipe.invalid/v1/chat/completions');
        calls++;
        return Response.json({choices:[{message:{content:input},finish_reason:reason}]});
    });
    const {ui,graph}=await host([row(line)]);
    const run=()=>personal?ui.repairNpc(actor,'full'):ui.start('gap');
    for (const [body,finish] of [[full.slice(0,-2),'length'],[full,'max_tokens'],['','length']]) {
        input=body;reason=finish;
        await assert.rejects(run(),{code:'MODEL_OUTPUT_LIMIT'});
        assert.equal(graph.facts.size,0);
        assert.equal(graph.coveredFloors.size,0);
    }
    assert.equal(calls,3);
    input=full;reason='stop';
    await run();
    assert.equal(graph.facts.size,1);
    assert.equal(graph.knowledgeEdges.get(actor).size,1);
});

test('连接档明确回报截断时保留原结束原因',async()=>{
    const ctx={ConnectionManagerRequestService:{sendRequest:async()=>({content:answer(true),finish_reason:'length'})}};
    const diagnostics={};
    await assert.rejects(generateSummary({mode:'profile',profileId:'test'},{diagnostics,requireComplete:true},ctx),{code:'MODEL_OUTPUT_LIMIT'});
    assert.equal(diagnostics.finish,'length');
});

test('两来源补缺截断后按原序拆批，不重发已保存部分',async()=>{
    const lines=[line,'林澈在门口收起手稿。'];
    const seen=[];
    const {graph,ui}=await host(lines.map(row),async (cfg,req)=>{
        assert.equal(req.requireComplete,true);
        const selected=lines.filter(s=>req.prompt.includes(s));
        seen.push(selected);
        if (selected.length===2)throw Object.assign(new Error('截断'),{code:'MODEL_OUTPUT_LIMIT'});
        const text=selected[0];
        return JSON.stringify({items:[{source:0,memories:[{content:text,quote:text,sourceType:'ACTOR'}]}]});
    });
    const result=await ui.repairNpc(actor,'full');
    assert.equal(result.added,2);
    assert.equal(graph.facts.size,2);
    assert.deepEqual(seen,[lines,[line],[lines[1]]]);
});

test('损坏标签人工确认后保留第一次的三个事实，重载再试只补证据',async()=>{
    const replies=JSON.parse(readFileSync(new URL('./fixtures/qa-240-recovery.json',import.meta.url)));
    const source='医生捏着林澈的左脚踝转了转，又让他起身走了两步。“骨头没事了，走路留点神。”林澈把鞋带系紧，脚腕处那圈淤青已经褪尽。他谢过医生，出门时想起苏晴那晚在灯下看他的样子，她在外地，还不知道这一周他已经能走稳了。';
    const raw='<<ta_plan>>内部计划\n<<ta_zh>><ta_time>2024/06/19 周三 10:20</ta_time>'+source+'</ta_zh>';
    const chat=[{is_user:true,mes:'检查',extra:{}},{...row(''),mes:raw}];
    const {ui,graph}=await host(chat,async (cfg,req)=>{
        assert.ok(!req.prompt.includes('内部计划'));
        return graph.facts.size?replies.R07:replies.R06;
    });
    assert.equal((await ui.previewFloor(1).recover()).partialCount,1);
    const ids=[...graph.facts.keys()];
    assert.equal(ids.length,3);
    graph.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
    assert.equal((await ui.previewFloor(1).recover()).completed,1);
    assert.deepEqual([...graph.facts.keys()],ids);
    assert.equal(graph.knowledgeEdges.get(actor).size,2);
    assert.ok(ui.previewFloor(1).confirmed);
    assert.equal(chat[1].mes,raw);
});

test('相同引文中不同的事实、左右侧和相反含义不得合并',async()=>{
    const source='沈星在走廊看着自己的左手和右手，两侧伤势不同。';
    const g=new Graph(),first='沈星走到走廊尽头检查自己的左手伤势，已经康复。';
    const event=()=>({id:'raw',messageId:1,participants:[],backfill:{refs:[[1,'x']],book:'',swipe:0,stamp:'x',archiveComplete:false}});
    function merge(content){
        return mergeBackfillItem(g,{event:event(),facts:[{id:'x',content,entities:['沈星'],messageId:1,quote:source}],epistemicGrants:[]},null,source);
    }
    await g.ingestEvent(merge(first));
    for(const other of [first.replace('左手','右手'),first.replace('已经康复','尚未康复'),first.replace('康复','骨折')]){
        assert.equal(merge(other).facts.length,1);
    }
});
