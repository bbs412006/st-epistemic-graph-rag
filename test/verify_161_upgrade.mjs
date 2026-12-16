// Synthetic only. Rebuild from an unpacked copy of the pinned dev commit:
// git archive e3b0b4e | tar -x -C /path/to/empty/legacy
// node test/verify_161_upgrade.mjs --regenerate /path/to/empty/legacy
// Normal tests use the committed JSON only, with no Git or network access.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { importGraphJson, exportGraphJson } from '../graph_io.js';
import { buildBackendBackupEnvelopeAsync, decodeBackendBackupEnvelope, resolveBestGraphSnapshot } from '../backend_sync.js';

const file = new URL('fixtures/upgrade-1.4.11.json', import.meta.url);
const commit = 'e3b0b4e7813705e70cc1cd7f16a601831624f2d0';
const a = '沈星', b = '林悦', c = '乔雨', id = 'letter';
const truth = '蓝信封藏在北仓松木柜。', hearsay = '听说蓝信封已经取走。';
const meta = { uid:'fixture-haro', ownerChatId:'fiction-only', revision:3, updatedAt:1700000000000 };
if (process.argv[2] === '--regenerate') {
    const legacy = name => pathToFileURL(resolve(process.argv[3], name));
    assert.equal(JSON.parse(readFileSync(legacy('manifest.json'))).version,'1.4.11');
    const old = await import(legacy('long_term_graph_rag.js'));
    const io = await import(legacy('graph_io.js'));
    const backend = await import(legacy('backend_sync.js'));
    const g = new old.LongTermEpistemicGraph();
    g.registerNpc(a,a,['阿星']);
    g.registerNpc(b);
    g.registerNpc(c);
    g.updateNpcProfile(a,{role:'修表师',status:'住在木屋',privateTraits:'秘密笔名苍鹭'},{floor:1});
    g.updateNpcProfile(a,{status:'搬入旅馆'},{floor:5});
    await g.ingestEvent({
        event: {id:'study',messageId:2,participants:[a,c]},
        facts: [{id, content:truth, isSecret:true, entities:['蓝信封','北仓'], embedding:[.5,-.5], embeddingSpace:'fixture'}],
        epistemicGrants: [{npcId:a,factId:id,sourceType:'ACTOR'},{npcId:c,factId:id,sourceType:'WITNESS'}]
    });
    assert.ok(g.propagateFact({fromNpcId:a,toNpcId:b,factId:id,learnedAtMsg:8,
        confidence:.45,partialOrDistortedText:hearsay}));
    // Mirrors 1.4.11's author action in index.js, after the core revocation.
    assert.ok(g.revokeKnowledge(c,id));
    g.facts.get(id).authorRevoked = [c];
    const local = g.serialize({binaryEmbeddings:false});
    const manual = JSON.parse(io.exportGraphJson(g));
    const compressed = await backend.buildBackendBackupEnvelopeAsync(local,{...meta,maxBytes:1450});
    assert.equal(compressed.envelope?.schema,2);
    writeFileSync(file,JSON.stringify({version:'1.4.11',commit,local,manual,backend:compressed.envelope},null,2)+'\n');
}

const old = JSON.parse(readFileSync(file));
assert.equal(old.commit,commit);
assert.equal(old.manual.haroFormat,undefined);
assert.equal(old.backend.schema,2);
assert.ok(old.local.knowledgeEdges.every(([,edges])=>edges.every(([,edge])=>!('history' in edge))));
const load = data => { const g = new LongTermEpistemicGraph(); g.deserialize(structuredClone(data)); return g; };
async function manualLoad(data) {
    const g = new LongTermEpistemicGraph();
    const result = await importGraphJson(structuredClone(data),g);
    assert.deepEqual(result.warnings,[]);
    assert.equal(result.edges,2);
    return g;
}
async function verify(g) {
    assert.equal(g.npcs.size,3);
    assert.equal(g.resolveNpcId('阿星'),a);
    assert.equal(g.getNpcProfileAtFloor(a,2).status,'住在木屋');
    assert.equal(g.getNpcProfileAtFloor(a,6).status,'搬入旅馆');
    assert.equal(g.getNpcProfile(a).role,'修表师');
    assert.equal(g.facts.get(id).content,truth);
    assert.ok(g.facts.get(id).isSecret);
    assert.deepEqual(g.facts.get(id).authorRevoked,[c]);
    assert.equal(g.knowledgeAt(b,id,7),null);
    const heard = g.knowledgeAt(b,id,8);
    assert.equal(heard.sourceType,'HEARSAY');
    assert.equal(heard.sourceNpc,a);
    assert.equal(heard.distortedContent,hearsay);
    assert.equal(heard.confidence,.45);
    assert.equal(g.knowledgeHistory(b,id).length,1);
    assert.equal(g.knowledgeAt(c,id),null);
    assert.equal(g.grantKnowledge({npcId:c,factId:id,sourceType:'WITNESS',learnedAtMsg:2}),false);
    const prompt = async (npcId,currentMsgId) => {
        const res = await g.retrieveContextForNpc({npcId,currentMsgId,queryText:'蓝信封的下落'});
        return g.buildEpistemicPrompt({npcId,activeFacts:res.activeFacts,historicalFacts:res.historicalFacts,queryContext:{currentMsgId}});
    };
    assert.match(await prompt(a,9),/北仓松木柜/);
    assert.doesNotMatch(await prompt(b,7),/已经取走|北仓|苍鹭/);
    assert.match(await prompt(b,9),/已经取走/);
    assert.doesNotMatch(await prompt(b,9),/北仓|苍鹭/);
    assert.doesNotMatch(await prompt(c,9),/已经取走|北仓|苍鹭/);
    const scene = await g.buildSceneEpistemicPrompt([b,c],9,'蓝信封在哪里？',{presentNpcs:[b,c]});
    assert.doesNotMatch(scene,/北仓|苍鹭/);
}

const backend = await decodeBackendBackupEnvelope(old.backend);
const local = resolveBestGraphSnapshot(old.local,null);
const remote = resolveBestGraphSnapshot(null,backend);
const recovered = resolveBestGraphSnapshot(old.local,backend);
assert.equal(local.source,'local');
assert.equal(remote.source,'backend');
assert.equal(recovered.source,'backend');
assert.deepEqual(Array.from(load(recovered.data).facts.get(id).embedding),[.5,-.5]);
assert.ok(!load(remote.data).facts.get(id).embedding);
for (const g of [load(local.data),await manualLoad(old.manual),load(remote.data),load(recovered.data)]) {
    await verify(g);
    await verify(load(g.serialize()));
    await verify(await manualLoad(exportGraphJson(g)));
    const next = await buildBackendBackupEnvelopeAsync(g.serialize(),{...meta,revision:4,maxBytes:1450});
    assert.ok(next.ok);
    await verify(load((await decodeBackendBackupEnvelope(next.envelope)).graph));
}
console.log('[PASS] 1.4.11 旧档升级 · 本地、手动 JSON、压缩备份和向量回挂，四路重存重读保持有限视角与撤销。');
