import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { buildBackendBackupEnvelopeAsync, decodeBackendBackupEnvelope, stripEmbeddingsFromSerialized } from '../backend_sync.js';

const a = '沈星', b = '陆离';
const count = (graph, npc, id) => graph.getRecallCounts(npc).get(id) ?? 0;
const receipt = (id, floor, ...holders) => ({id, floor, holders});

async function seed(graph, floor = 2, eventId = 'event', id = 'letter') {
    await graph.ingestEvent({
        event:{ id:eventId, messageId:floor, participants:[a,b] },
        facts:[{ id, content:'渡口有一封信，第' + floor + '楼。' }],
        epistemicGrants:[a,b].map(npcId=>({ npcId, factId:id, sourceType:'WITNESS' }))
    });
}

test('公开导入按备份主键重映射召回。重复合并不叠加，同楼续写独立计数', async () => {
    const source = new Graph(), target = new Graph();
    await seed(source);
    await seed(target, 1);
    source.recordVerifiedRecalls([
        receipt('reply', 5, [a,['letter']], [b,['letter']]),
        receipt('continue', 5, [a,['letter']])
    ]);
    target.recordVerifiedRecalls([receipt('local', 3, [b,['letter']])]);
    const payload = JSON.parse(exportGraphJson(source));
    assert.equal(payload.verifiedRecalls.length, 2);
    assert.equal(payload.recallLog, undefined);
    const original = structuredClone(payload);
    for (let i=0; i<2; i++) {
        assert.deepEqual((await importGraphJson(payload, target)).warnings, []);
        assert.deepEqual(payload, original);
        assert.equal(count(target, a, 'letter'), 0);
        assert.equal(count(target, b, 'letter'), 1);
        assert.equal(count(target, a, 'letter~import1'), 2);
        assert.equal(count(target, b, 'letter~import1'), 1);
        assert.equal(target.recallLog.size, 0);
    }
    const restored = new Graph();
    await importGraphJson(exportGraphJson(target), restored);
    for (const id of [a,b]) assert.deepEqual(restored.getRecallCounts(id), target.getRecallCounts(id));
});

test('缺失来源、未授权角色、撤销与未来证据不能通过计数导入，错误引用不指向本地图谱', async () => {
    const source = new Graph(), target = new Graph();
    await seed(source);
    await seed(target,1);
    await seed(target,0,'older','local');
    const payload = JSON.parse(exportGraphJson(source));
    payload.events[0].grants = payload.events[0].grants.filter(g => g.npcId===a);
    payload.verifiedRecalls = [
        receipt('future',1,[a,['letter']]),
        receipt('orphan',3,[a,['local','letter~import1']]),
        receipt('unauthorized',4,[b,['letter']],['幽灵',['letter']]),
        receipt('ok',5,[a,['letter','letter']], [b,['local']]),
        null,{},receipt('bad',6,null,[],[a,{}])
    ];
    await importGraphJson(payload,target);
    assert.deepEqual([...target.getRecallCounts(a)], [['letter~import1',1]]);
    assert.equal(target.getRecallCounts(b).size, 0);
    assert.ok(!target.npcs.has('幽灵'));
    assert.ok(!target.knowledgeEdges.get(b)?.has('letter~import1'));
    assert.ok(target.revokeKnowledge(a,'letter~import1'));
    await importGraphJson(payload,target);
    assert.equal(target.getRecallCounts(a).size, 0);
});

test('轻量和压缩备份独立保存当前生成与候选快照。公开备份只携带当前分支', async () => {
    const graph = new Graph();
    await seed(graph);
    graph.recordVerifiedRecalls([receipt('old',5,[a,['letter']])]);
    graph.switchSwipeBranch(5, 0, 1, null, 'stamp-A');
    graph.recordVerifiedRecalls([receipt('current',5,[b,['letter']])]);
    const raw = graph.serialize({binaryEmbeddings:true});
    const light = stripEmbeddingsFromSerialized(raw);
    const snap = data => data.swipeBranches[0][1][0][1];
    assert.equal(snap(light).recallStamp,'stamp-A');
    assert.deepEqual(snap(light).verifiedRecalls, [receipt('old',5,[a,['letter']])]);
    assert.deepEqual(light.verifiedRecalls,[receipt('current',5,[b,['letter']])]);
    const packed = await buildBackendBackupEnvelopeAsync(raw,{uid:'counts',revision:1});
    assert.ok(packed.ok);
    const remote = await decodeBackendBackupEnvelope(packed.envelope);
    raw.verifiedRecalls[0].holders[0][1].pop();
    snap(raw).verifiedRecalls[0].holders[0][1].pop();
    for (const data of [light, remote.graph]) {
        const copy = new Graph();
        copy.deserialize(data);
        assert.equal(count(copy,a,'letter'),0);
        assert.equal(count(copy,b,'letter'),1);
        assert.ok(copy.switchSwipeBranch(5,1,0));
        assert.equal(count(copy,a,'letter'),1);
        assert.equal(count(copy,b,'letter'),0);
    }
    const portable = JSON.parse(exportGraphJson(graph));
    assert.deepEqual(portable.verifiedRecalls,[receipt('current',5,[b,['letter']])]);
    assert.equal(portable.swipeBranches,undefined);
});

test('旧备份不把提及次数误作召回，已升级空数组保留',async()=>{
    const source = new Graph(), target = new Graph();
    await seed(source);
    source.recordRecallUsage(3,a,['letter']);
    const raw = source.serialize();
    assert.deepEqual(stripEmbeddingsFromSerialized(raw).verifiedRecalls,[]);
    delete raw.verifiedRecalls;
    assert.equal(stripEmbeddingsFromSerialized(raw).verifiedRecalls,undefined);
    const payload = JSON.parse(exportGraphJson(source));
    assert.deepEqual(payload.verifiedRecalls,[]);
    delete payload.verifiedRecalls;
    await importGraphJson(payload,target);
    assert.equal(target.getRecallCounts(a).size,0);
    assert.ok(target.recallLog.get(3).get(a).has('letter'));
});

test('合并时不能借本地更早的知情或本地同名的有效授权补全导入文件的缺失依据',async()=>{
    const source = new Graph(), target = new Graph();
    await seed(source);
    await seed(target);
    const file = JSON.parse(exportGraphJson(source));
    const grants = file.events[0].grants;
    grants.find(g=>g.npcId===a).sourceType='invalid';
    Object.assign(grants.find(g=>g.npcId===b), {learnedAtMsg:7,manual:true});
    file.verifiedRecalls=[
        receipt('earlier',4,[a,['letter']],[b,['letter']]),
        receipt('later',8,[a,['letter']],[b,['letter']])
    ];
    const result = await importGraphJson(file,target);
    assert.ok(result.warnings.length);
    assert.equal(count(target,a,'letter'),0);
    assert.equal(count(target,b,'letter'),1);
    assert.deepEqual([...target.verifiedRecalls.keys()],['later']);
});
