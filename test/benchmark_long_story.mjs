import assert from 'node:assert/strict';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import {buildBackendBackupEnvelopeAsync,decodeBackendBackupEnvelope} from '../backend_sync.js';
const graph=new LongTermEpistemicGraph();
graph.bindPersona({ name1: '沈岚', user_avatar: 'hero.png' });
const total=10000, chunk=100, started=performance.now();
for(let offset=0;offset<total;offset+=chunk){
    const facts=[],epistemicGrants=[];
    for(let i=offset;i<offset+chunk;i++){
        const id='stress_'+i, npc='配角'+(i%100), marker='遗失信物编号'+i;
        facts.push({id,content:'主角与'+npc+'在密室发现'+marker+'，位置为石台'+i,entities:[marker,npc],keywords:[marker]});
        epistemicGrants.push({npcId:'主角',factId:id,sourceType:'ACTOR'},{npcId:npc,factId:id,sourceType:'WITNESS'});
    }
    await graph.ingestEvent({event:{id:'batch_'+offset,messageId:offset,participants:['主角',...Array.from({length:100},(_,i)=>'配角'+i)]},facts,epistemicGrants},{skipEmbedding:true});
}
const ingestionMs=performance.now()-started;
assert.equal(graph.npcs.size,101,'protagonist and 100 NPCs must be registered');
assert.ok(graph.knowledgeAt('主角','stress_9999'),'protagonist must hold grant for stress_9999');
const queryStarted=performance.now();
const result=await graph.retrieveContextForNpc({npcId:'主角',queryText:'遗失信物编号9999',currentMsgId:total,topK:8});
const retrievalMs=performance.now()-queryStarted;
assert.equal(graph.facts.size,total);
assert.ok(result.activeFacts.some(f=>f.factId==='stress_9999'),'specific clue must be recalled');
assert.ok(result.activeFacts.length<=8);
const other=await graph.retrieveContextForNpc({npcId:'配角0',queryText:'遗失信物编号9999',currentMsgId:total,topK:8});
assert.ok(other.activeFacts.every(f=>Number(f.factId.split('_')[1])%100===0),'no cross-character recall');
const snapshot=JSON.stringify(graph.serialize({includeEmbeddings:false}));
const restoreStarted=performance.now();
const restored=new LongTermEpistemicGraph();restored.deserialize(JSON.parse(snapshot));
assert.equal(restored.facts.size,total);
const restoreMs=performance.now()-restoreStarted;
const packed=await buildBackendBackupEnvelopeAsync(graph.serialize({includeEmbeddings:false}),{uid:'stress',revision:1});
assert.ok(packed.ok,'10k facts must fit compressed metadata limit');
assert.equal((await decodeBackendBackupEnvelope(packed.envelope)).graph.facts.length,total);
console.log('[BENCHMARK] '+JSON.stringify({facts:total,characters:graph.npcs.size,ingestionMs:Math.round(ingestionMs),retrievalMs:Math.round(retrievalMs),restoreMs:Math.round(restoreMs),snapshotBytes:Buffer.byteLength(snapshot),backendBytes:packed.bytes,rssMiB:Math.round(process.memoryUsage().rss/1048576)}));
