import test from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';

const a='沈星', b='林悦';
const read=(g, floor, npcId=b)=>g.retrieveContextForNpc({npcId,currentMsgId:floor,queryText:'蓝信封在哪里？'});
test('A question or unconfirmed disclosure cannot validate itself against the hidden answer', async()=>{
    for (const destination of ['北仓','南仓']) {
        const g = new LongTermEpistemicGraph();
        for (const [id,room,i] of [['old','书桌',1],['new',destination,5]]) {
            await g.ingestEvent({event:{id:'ev'+i,participants:i===1?[a,b]:[a],messageId:i},
                facts:[{id,content:'蓝信封在'+room+'。',state:{entity:'蓝信封',field:'位置',value:room}}],
                epistemicGrants:[{npcId:a,factId:id,sourceType:'ACTOR'},...(i===1?[{npcId:b,factId:id,sourceType:'WITNESS'}]:[])]});
        }
        for (const text of ['蓝信封是不是在南仓？我也没核实。','也许蓝信封已经移到南仓。','蓝信封已经从书桌取走了。']){
            const confident = text.startsWith('蓝信封已经');
            assert.ok(g.grantKnowledge({npcId:b,factId:'new',sourceType:'HEARSAY',sourceNpc:a,learnedAtMsg:8,distortedContent:text,confidence:.82}));
            const r=await read(g,9);
            assert.equal(r.historicalFacts.some(it=>it.factId==='old'),confident);
            assert.equal(r.activeFacts.some(it=>it.factId==='old'),!confident);
            assert.ok(!g.buildEpistemicPrompt({npcId:b,...r}).includes('蓝信封在'+destination+'。'));
        }
    }
});
test('Actual matrix keeps the speaker, confidence and learned floor; expired grants never report success',async()=>{
    const h=await bootHarness({chat:Array.from({length:12},(_,i)=>({is_user:i%2===0,mes:'测试楼层'+i}))});
    h.ctx.saveMetadata=async()=>{};
    const g=h.graph, panel=h.panel;
    for(const id of [a,b])g.registerNpc(id);
    await g.ingestEvent({event:{id:'a',messageId:1,participants:[a]},facts:[{id:'letter',content:'沈星把蓝信封放进书桌。',isSecret:true}],epistemicGrants:[{factId:'letter',sourceType:'ACTOR',npcId:a}]});
    g.propagateFact({fromNpcId:a,toNpcId:b,factId:'letter',learnedAtMsg:8,partialOrDistortedText:'蓝信封在房间里。',confidence:.45});
    const click=selector=>{const el=panel.querySelector(selector);assert(el,selector);return panel.dispatch('click',el)};
    const detail=panel.querySelector('[data-state="matrixDetail"]');
    await click('[role="tab"][data-tab="matrix"]');
    const open=async()=>{
        await click('[data-action="matrixCell"][data-npc-id="林悦"][data-fact-id="letter"]');
        const edit=detail.querySelector('[data-action="openMatrixGrant"]');
        assert.ok(edit);
        await panel.dispatch('click',edit);
    };
    await open();
    const field=key=>detail.querySelector('[data-grant-field="'+key+'"]');
    assert.equal(field('learnedAtMsg').value,'8');
    assert.equal(field('confidence').value,'0.45');
    // The lightweight DOM does not automatically bind selected option values.
    for(const [k,value] of [['npcId',b],['sourceType','HEARSAY'],['sourceNpc',a]]) {
        assert.ok(field(k).querySelector('[value="'+value+'"][selected]'));
        field(k).value=value;
    }
    field('distortedContent').value='蓝信封在卧室里。';
    await click('[data-action="matrixGrant"]');
    const edge=g.knowledgeEdges.get(b).get('letter');
    assert.deepEqual([edge.learnedAtMsg,edge.sourceNpc,edge.confidence,edge.distortedContent],[8,a,.45,'蓝信封在卧室里。']);
    assert.equal((await read(g,2)).activeFacts.length,0);
    await open();
    field('npcId').value=b;
    g.removeFact('letter');
    await click('[data-action="matrixGrant"]');
    assert.doesNotMatch(panel.querySelector('[data-state="notice"]').textContent,/已授予/);
    assert.ok(!g.knowledgeEdges.get(b)?.has('letter'));
});
