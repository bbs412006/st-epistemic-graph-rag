import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { buildBackendBackupEnvelopeAsync, decodeBackendBackupEnvelope } from '../backend_sync.js';
import { GraphStorage } from '../db_store.js';
import { historyOf } from '../knowledge_history.js';

const npc = '沈星';
const person = { name1: '林舟', user_avatar: 'boat.png' };
const participant = { name: person.name1, force_avatar: person.user_avatar, is_user: true };
async function scene() {
    const graph = new Graph();
    const p = graph.bindPersona({ ...person, chat: [{}, participant] });
    await graph.ingestEvent({
        event: { id:'arrival', messageId:2, participants:[npc], swipe:0 },
        facts: [{ id:'letter', content:'信藏在旧书夹层。', isSecret:true, embedding:[0.5,0.4] }],
        epistemicGrants: [{ npcId:npc, factId:'letter', sourceType:'ACTOR' }]
    });
    for (const text of ['在书房。', '在书架上。']) {
        assert.ok(graph.grantPersonaKnowledge(p.id,'letter',{learnedAtMsg:4, sourceType:'HEARSAY',
            sourceNpc:npc, distortedContent:text}));
    }
    graph.updateNpcRelation(npc, '玩家', {stance:'戒备',evidenceFactId:'letter'}, {floor:2});
    graph.updateNpcRelation(npc, '{{user}}', {trust:'偏低'}, {source:'manual',floor:4});
    graph.updateNpcRelation(p.id, npc, {stance:'信赖',evidenceFactId:'letter'}, {floor:4,source:'manual'});
    graph.addCommitment({id:'appointment',content:'在渡口见面。',knowers:[p.id],withNpcs:[p.id,npc],
        factId:'letter',createdAtMsg:4});
    return graph;
}
const at = (g, a, b, floor) => g.getNpcRelationsAtFloor(a, floor)[b];

test('手动图谱保留主角知情、同楼更正、反向关系及单向删除',async()=>{
    const src = await scene(), id = src.activePersonaId;
    src.removeNpcRelation(id,npc,{source:'manual',floor:6});
    const json = exportGraphJson(src);
    assert.ok(!json.includes('boat.png'));
    assert.equal(JSON.parse(json).events[0].grants.length,2);
    const g = new Graph();
    for (let i=0;i<2;i++) {
        assert.deepEqual((await importGraphJson(json,g)).warnings,[]);
        assert.equal(g.activePersonaId,id);
        assert.equal(g.personaFloors.get(1),id);
        assert.equal(g.npcs.size,2);
        assert.equal(g.knowledgeEdges.has(id),true);
        assert.equal(g.personaEvidenceAt(id,'letter',3),null);
        assert.equal(g.personaEvidenceAt(id,'letter',4).distortedContent,'在书架上。');
        assert.equal(historyOf(g.knowledgeEdges.get(id).get('letter')).length,2);
        assert.equal(at(g,npc,id,3).trust,'');
        assert.equal(at(g,npc,id,6).trust,'偏低');
        assert.equal(at(g,id,npc,5).stance,'信赖');
        assert.equal(at(g,id,npc,6),undefined);
        assert.deepEqual(g.commitments.get('appointment').knowers,[id]);
        assert.deepEqual(g.commitments.get('appointment').withNpcs,[id,npc]);
    }
    g.shiftFloorsAfterDelete(4);
    assert.equal(g.personaEvidenceAt(id,'letter'),null);
    assert.equal(at(g,npc,id,5).trust,'');
    assert.equal(at(g,npc,id,5).stance,'戒备');
});

test('增量合并保留既有方向并同步改写重号事件、事实、约定、身份和证据引用',async()=>{
    const src = await scene();
    const g = new Graph();
    g.registerNpc('林舟');
    const local = g.bindPersona({name1:'林舟'});
    g.bindPersona(person);
    assert.notEqual(src.activePersonaId,local.id);
    await g.ingestEvent({event:{id:'arrival',messageId:0,participants:['乔雨']},
        facts:[{id:'letter',content:'早晨的渡轮停航。'}],
        epistemicGrants:[{npcId:'乔雨',factId:'letter',sourceType:'WITNESS'}]});
    g.addCommitment({id:'appointment',content:'去看船。',knowers:['乔雨'],createdAtMsg:0});
    g.updateNpcRelation(npc,'乔雨',{stance:'好友'},{floor:1});
    g.updateNpcRelation(npc,local.id,{trust:'保留手改'},{floor:4,source:'manual'});
    const data = JSON.parse(exportGraphJson(src)), original = structuredClone(data);
    for (let n=0;n<2;n++) {
        assert.deepEqual((await importGraphJson(data,g)).warnings,[]);
        assert.deepEqual(data,original);
        assert.equal([...g.npcs.values()].filter(p=>p.isProtagonist).length,1);
        assert.equal(g.personaFloors.get(1),local.id);
        assert.equal(g.events.size,2);
        assert.equal(g.facts.size,2);
        assert.equal(g.facts.get('letter').content,'早晨的渡轮停航。');
        assert.equal(g.facts.get('letter').shortId,'f1');
        const fid = g.resolveFactRef('f2').id;
        assert.notEqual(fid,'letter');
        assert.equal(g.personaEvidenceAt(local.id,'letter'),null);
        assert.equal(g.personaEvidenceAt(local.id,fid).distortedContent,'在书架上。');
        assert.equal(g.knowledgeAt(npc,fid).sourceType,'ACTOR');
        assert.equal(g.knowledgeAt('乔雨',fid),null);
        assert.equal(at(g,npc,'乔雨').stance,'好友');
        assert.equal(at(g,npc,local.id).stance,'戒备');
        assert.equal(at(g,npc,local.id).trust,'保留手改');
        assert.equal(g.npcs.get(npc).relations[local.id].revisions[0].next.evidenceFactId,fid);
        assert.equal(g.npcs.get(local.id).relations[npc].evidenceFactId,fid);
        assert.equal(g.commitments.size,2);
        const second = [...g.commitments.values()].find(c => c.factId===fid);
        assert.deepEqual(second.knowers,[local.id]);
        assert.deepEqual(second.withNpcs,[local.id,npc]);
    }
});

test('同名角色、不同头像和旧通用称呼保持可区分，不凭当前身份猜测旧数据',async()=>{
    const g = new Graph();
    g.registerNpc('林舟');
    const a = g.bindPersona(person);
    const b = g.bindPersona({...person,user_avatar:'other.png'});
    const legacy = {npcs:[{name:npc,relations:{'玩家':{stance:'仅知有人'},'林舟':{stance:'认识同名者'}}},'林舟']};
    await importGraphJson(legacy,g);
    assert.equal([...g.npcs.values()].filter(p=>p.isProtagonist).length,2);
    assert.ok(g.npcs.has('林舟'));
    assert.ok(!g.npcs.has('玩家'));
    assert.equal(at(g,npc,'林舟').stance,'认识同名者');
    assert.equal(at(g,npc,'玩家').stance,'仅知有人');
    assert.equal(at(g,npc,a.id),undefined);
    assert.equal(at(g,npc,b.id),undefined);
    const restored = new Graph();
    await importGraphJson(exportGraphJson(g),restored);
    assert.equal(restored.activePersonaId,b.id);
    assert.equal(at(restored,npc,'林舟').stance,'认识同名者');
    assert.equal(at(restored,npc,'玩家').stance,'仅知有人');
    const sole = new Graph();
    const p = sole.bindPersona(person);
    await importGraphJson({npcs:[{name:npc,relations:{'玩家':{stance:'好奇'},'{user}':{trust:'偏高'}}}]},sole);
    assert.equal(sole.getNpcRelations(npc).length,1);
    assert.equal(at(sole,npc,p.id).trust,'偏高');
    assert.equal(at(sole,npc,p.id).stance,'好奇');
});

test('本地及后端快照保存未选中的候选关系和私有证词，不串入当前分支',async()=>{
    const src = await scene(), id=src.activePersonaId;
    src.switchSwipeBranch(4,0,1);
    src.updateNpcRelation(id,npc,{stance:'不信'},{floor:4});
    const store = new GraphStorage();
    const raw = src.serialize({binaryEmbeddings:true});
    await store.saveGraphWithUid('A','u',raw);
    const out=await buildBackendBackupEnvelopeAsync(raw);
    assert.ok(out.ok);
    const backend = (await decodeBackendBackupEnvelope(out.envelope)).graph;
    assert.ok(!JSON.stringify(backend).includes('"embedding"'));
    const large = structuredClone(raw);
    large.events[0][1].summary = '长篇回顾。'.repeat(1000);
    const compressed = await buildBackendBackupEnvelopeAsync(large,{maxBytes:8000});
    assert.ok(compressed.ok && compressed.compressed);
    const decoded = (await decodeBackendBackupEnvelope(compressed.envelope)).graph;
    src.updateNpcRelation(npc,id,{stance:'后改'},{floor:7});
    const local=(await store.loadGraphByMeta('A')).graph;
    for(const data of [local,backend,decoded]){
        const g = new Graph();
        g.deserialize(data);
        assert.equal(g.activePersonaId,id);
        assert.equal(g.personaFloors.get(1),id);
        assert.equal(at(g,npc,id).stance,'戒备');
        assert.equal(at(g,id,npc).stance,'不信');
        assert.equal(g.personaEvidenceAt(id,'letter'),null);
        assert.ok(g.switchSwipeBranch(4,1,0));
        assert.equal(g.personaEvidenceAt(id,'letter').distortedContent,'在书架上。');
        assert.equal(at(g,id,npc).stance,'信赖');
        assert.equal(at(g,npc,id).trust,'偏低');
    }
});

test('主角单独备份可恢复，错绑、跨候选覆盖和提前获知不会写入',async()=>{
    const src = new Graph(), self = src.bindPersona(person);
    const g = new Graph();
    await importGraphJson(exportGraphJson(src),g);
    assert.equal(g.activePersonaId,self.id);
    const data = JSON.parse(exportGraphJson(await scene()));
    const p = data.npcs.find(n => n?.isProtagonist), pid = p.id || p.name, key = p.avatarKey;
    p.avatarKey='another';
    await assert.rejects(importGraphJson(data,g),/身份标识冲突/);
    assert.equal(g.facts.size,0);
    p.avatarKey=key;
    data.events[0].grants = data.events[0].grants.filter(gr => gr.npcId !== pid);
    data.events[0].grants.push(
        {npcId:pid,factId:'missing',sourceType:'WITNESS',learnedAtMsg:9},
        {npcId:pid,factId:'letter',sourceType:'WITNESS',learnedAtMsg:0}
    );
    const {warnings} = await importGraphJson(data,g);
    assert.equal(warnings.length,2);
    assert.ok(warnings.some(w => w.includes('missing')));
    assert.ok(warnings.some(w => w.startsWith('林舟 → letter')));
    assert.equal([...(g.knowledgeEdges.get(self.id)?.keys() || [])].filter(fid => g.personaEvidenceAt(self.id, fid)).length, 0);
    data.events[0].swipe=1;
    await assert.rejects(importGraphJson(data,g),/候选回复/);
    assert.equal(g.events.get('arrival').swipe,0);
});
