import assert from 'node:assert/strict';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import {chooseNpcRepairSources,buildNpcRepairPrompt,decodeNpcRepair,applyNpcRepair} from '../npc_repair.js';
import {stripEmbeddingsFromSerialized} from '../backend_sync.js';
import {updateCoverage} from '../backfill.js';
import {importGraphJson,exportGraphJson} from '../graph_io.js';
const g=new LongTermEpistemicGraph();
g.registerNpc('甲','甲',['阿甲']);g.registerNpc('乙');
await g.ingestEvent({event:{id:'e',messageId:2,participants:['甲','乙']},facts:[{id:'f1',content:'甲拾起钥匙'},{id:'f2',content:'乙把密信藏好',isSecret:true}],epistemicGrants:[{npcId:'乙',factId:'f1',sourceType:'WITNESS'},{npcId:'乙',factId:'f2',sourceType:'ACTOR'}]});
const sources=[{key:'s0',stamp:'0',refs:[[0,'a']],text:'没有任何相关剧情。'},{key:'s1',stamp:'1',refs:[[1,'b']],text:'旁白介绍村落。'},{key:'s2',stamp:'2',refs:[[2,'c']],text:'甲拾起钥匙，甲看到石门开启。乙把密信藏好。乙告诉阿甲「今晚出发」。'},{key:'s3',stamp:'3',refs:[[3,'d']],text:'天气晴朗。'},{key:'s4',stamp:'4',refs:[[4,'e']],text:'其他无关剧情。'}];
assert.deepEqual(chooseNpcRepairSources(sources,g,'甲').map(s=>s.key),['s1','s2','s3']);
assert.equal(chooseNpcRepairSources(sources,g,'甲','full').length,5);
const prompt=buildNpcRepairPrompt(g,'甲',[sources[2]]);assert.match(prompt,/阿甲/);
const memories=[{content:'甲拾起钥匙',quote:'甲拾起钥匙',sourceType:'ACTOR'},{content:'甲看到石门开启',quote:'甲看到石门开启',sourceType:'WITNESS'},{content:'传闻',quote:'乙告诉阿甲「今晚出发」',sourceType:'HEARSAY',sourceNpc:'乙',heard:'今晚出发'},{content:'乙把密信藏好',quote:'乙把密信藏好',sourceType:'WITNESS'},{content:'虚构',quote:'甲找到宝藏',sourceType:'ACTOR'},{content:'推测',quote:'甲看到石门开启',sourceType:'INFERRED'}];
const decoded=decodeNpcRepair(JSON.stringify({items:[{source:0,memories}]}),[sources[2]],g.npcs.get('甲'));
assert.equal(decoded[0].rejected,3);
const before=JSON.stringify([...g.knowledgeEdges.get('乙')]),presence=JSON.stringify([...g.messagePresence.get(2)]);
g.coveredFloors.set(2,'c');
const result=await applyNpcRepair(g,'甲',decoded);
assert.equal(result.added,2);assert.equal(result.reused,1);assert.equal(result.rejected,3);
assert.equal(JSON.stringify([...g.knowledgeEdges.get('乙')]),before);assert.equal(JSON.stringify([...g.messagePresence.get(2)]),presence);
assert.equal(g.knowledgeEdges.get('甲').has('f2'),false);
const second=await applyNpcRepair(g,'甲',decoded);assert.equal(second.added+second.reused,0);assert.equal(second.duplicates,3);
const recalled=await g.retrieveContextForNpc({npcId:'甲',queryText:'今晚出发',currentMsgId:3,topK:8});assert.ok(recalled.activeFacts.some(f=>f.effectiveText==='今晚出发'));
assert.ok([...g.knowledgeEdges.get('甲').values()].some(e=>e.sourceType==='HEARSAY'&&e.distortedContent==='今晚出发'));
const saved=new LongTermEpistemicGraph();saved.deserialize(stripEmbeddingsFromSerialized(g.serialize()));assert.equal(saved.knowledgeEdges.get('甲').size,3);
const portable=new LongTermEpistemicGraph();await importGraphJson(exportGraphJson(saved),portable);assert.equal(portable.knowledgeEdges.get('甲').size,3);assert.ok([...portable.events.values()].some(e=>e.npcRepair));
const onlyRepair=new LongTermEpistemicGraph();onlyRepair.registerNpc('甲');await applyNpcRepair(onlyRepair,'甲',[{source:sources[2],candidates:[decoded[0].candidates[1]],rejected:0}]);updateCoverage(onlyRepair,[]);assert.equal(onlyRepair.coveredFloors.size,0);assert.equal(onlyRepair.messagePresence.size,0);
saved.rollbackFloor(2);assert.equal(saved.knowledgeEdges.get('甲').size,0);
assert.throws(()=>decodeNpcRepair('{"items":[]}',[sources[2]],g.npcs.get('甲')),/来源/);
console.log('[PASS] per-NPC repair: candidate scope, evidence, isolation, dedup, recall, archive and rollback');

// A personal repair event must never fabricate physical presence for later grants.
await onlyRepair.ingestEvent({event:{id:'older',messageId:0,participants:['乙']},facts:[{id:'secret-before',content:'旧秘密',isSecret:true}]});
assert.equal(onlyRepair.grantKnowledge({npcId:'甲',factId:'secret-before',sourceType:'WITNESS',learnedAtMsg:2,noticedCue:'看到'}),false);

for (const [quote, expected] of [
    ['甲没有听见乙说出「今晚出发」。', 0],
    ['甲听见乙说出「今晚出发」。', 1],
    ['甲没听见前半句，但听见乙说出「今晚出发」。', 1],
]) {
    const memory = { content: '今晚出发', quote, sourceType: 'HEARSAY', sourceNpc: '乙', heard: '今晚出发' };
    const [response] = decodeNpcRepair(JSON.stringify({ items: [{ source: 0, memories: [memory] }] }),
        [{ ...sources[2], text: quote }], g.npcs.get('甲'));
    assert.equal(response.candidates.length, expected, quote);
}
