import assert from 'node:assert/strict';
import test from 'node:test';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';

const [a,b,c]=['沈星','林悦','陆离'];
async function sample(){
    const graph=new LongTermEpistemicGraph();
    for (const name of [a,b,c]) graph.registerNpc(name);
    const add=async(i,id,content,options={})=>graph.ingestEvent({
        event:{id:'event'+i,messageId:i,participants:[a,b,c],location:'北街'},
        facts:[{id,content,...options}],epistemicGrants:[{npcId:a,factId:id,sourceType:'ACTOR'}]
    });
    await add(1,'letter','蓝信封藏在书桌的暗格。',{isSecret:true,anchor:'他按下了木扣。'});
    const tell=(who,to,floor,version)=>assert.ok(graph.propagateFact({
        fromNpcId:who,toNpcId:to,learnedAtMsg:floor,factId:'letter',partialOrDistortedText:version
    }));
    tell(a,b,2,'有一封信。');
    tell(b,c,3);
    tell(a,b,6,'信在书房里。');
    return {graph,add};
}

test('Full matrix search, actor comparison and time-restricted propagation',async()=>{
    const {graph:g,add}=await sample();
    for(let i=7;i<57;i++)await add(i,'extra'+i,'无关线索'+i);
    const view=asOf=>g.knowledgeView({maxFloor:56,asOf});
    const page=opts=>view(null).page(40,opts);
    assert.equal(page({}).facts.length,40);
    assert.equal(page({offset:40}).facts.length,11);
    assert.equal(page({onlySecret:true}).facts[0].factId,'letter');
    assert.equal(page({query:'书房',npcIds:[b]}).filteredFacts,1);
    assert.equal(page({query:'木扣'}).filteredFacts,1);
    assert.equal(view(4).page(40,{query:'书房',npcIds:[b]}).filteredFacts,0);
    assert.deepEqual(page({npcIds:[b,c]}).npcs.map(n=>n.id),[b,c]);
    const detail=view(null).inspect(c,'letter');
    assert.deepEqual(detail.chain.map(row=>row.npcId),[a,b,c]);
    assert.equal(detail.chain[1].distortedContent,'有一封信。');
    assert.equal(detail.cell.status,'partial');
    assert.equal(view(1).inspect(c,'letter').cell,null);
    assert.equal(view(4).inspect(b,'letter').history.length,1);
    assert.equal(view(6).inspect(b,'letter').history.length,2);
    assert.equal(view(0).inspect(b,'letter'),null);
    assert.ok(g.forgetKnowledge(b,'letter',9));
    assert.equal(page({status:'forgotten'}).filteredFacts,1);
    assert.equal(view(8).inspect(b,'letter').cell.distortedContent,'信在书房里。');
    assert.equal(view(9).inspect(b,'letter').cell.status,'forgotten');
    assert.equal(g.knowledgeAt(c,'letter',9).distortedContent,'有一封信。');
    assert.ok(g.grantManualKnowledge(b,'letter',{learnedAtMsg:12,sourceType:'WITNESS'}));
    assert.equal(view(11).inspect(b,'letter').cell.status,'forgotten');
    assert.equal(view(12).inspect(b,'letter').cell.status,'active');
    g.revokeKnowledge(b,'letter');
    assert.equal(page({status:'revoked',npcIds:[b]}).filteredFacts,1);
    assert.equal(view(null).inspect(c,'letter').cell,null);
});
test('The editor can correct a date without retaining the wrong version or append testimony',async()=>{
    const {graph:g}=await sample();
    assert.ok(g.grantManualKnowledge(b,'letter',{learnedAtMsg:8,replace:true}));
    assert.equal(g.knowledgeAt(b,'letter',6).distortedContent,'有一封信。');
    assert.equal(g.knowledgeAt(b,'letter',8).distortedContent,'信在书房里。');
    assert.ok(g.grantManualKnowledge(b,'letter',{learnedAtMsg:10,distortedContent:'信在书桌里。'}));
    assert.equal(g.knowledgeAt(b,'letter',9).distortedContent,'信在书房里。');
    assert.equal(g.knowledgeAt(b,'letter',10).distortedContent,'信在书桌里。');
});
test('Supersession depends on which actor has evidence at the selected floor',async()=>{
    const {graph:g,add}=await sample();
    await add(10,'later','信封已取走。',{supersedesFactId:'letter'});
    const status=(npc,asOf)=>g.knowledgeView({maxFloor:12,asOf}).inspect(npc,'letter').cell.status;
    assert.equal(status(a,9),'active');
    assert.equal(status(a,11),'historical');
    assert.equal(status(b,11),'partial');
});
