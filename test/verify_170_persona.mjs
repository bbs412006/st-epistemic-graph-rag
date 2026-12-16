import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { historyOf } from '../knowledge_history.js';
import { buildFloorCoverageIndex } from '../backfill.js';

const npc = '沈星';
const title = '林舟';
const voice = (name, avatar) => ({ name, is_user: true, force_avatar: avatar && '/thumbnail?type=persona&file=' + encodeURIComponent(avatar), mes: '同文' });
const ctx = (name1 = title, user_avatar = 'user a.png', chat = []) => ({ name1, user_avatar, chat });
const back = g => {
    const copy = new Graph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return copy;
};

test('主角仅在宿主有身份时启用，旧标签、约定及同名 NPC 有独立地址', () => {
    const g = new Graph();
    assert.equal(g.bindPersona({ chat: [] }), null);
    assert.equal(g.serialize().personas, undefined);
    g.updateNpcRelation(npc, '玩家', { stance: '疑虑' }, { floor: 1 });
    g.updateNpcRelation(npc, title, { trust: '低' }, { floor: 3 });
    g.addCommitment({ id: 'c', content: '在码头见面', withNpcs: ['玩家', title], knowers: [npc], createdAtMsg: 3 });
    const context = ctx(), p = g.bindPersona(context);
    const version = g.graphVersion;
    assert.equal(g.bindPersona(context).id, p.id);
    assert.equal(g.graphVersion, version);
    assert.equal(g.personaLabel(), '林舟');
    assert.equal(g.bindPersona({...context, name1:'林舟（user）'}).id, p.id);
    assert.equal(g.personaLabel(), '林舟');
    assert.equal(g._safeRelationText('林舟(user)和林舟（User）'), '主角和主角');
    assert.deepEqual(g.commitments.get('c').withNpcs, [p.id]);
    assert.deepEqual(g.commitments.get('c').knowers, [npc]);
    assert.deepEqual(Object.keys(g.getNpcRelationsAtFloor(npc, 3)), [p.id]);
    assert.equal(g.getNpcRelationsAtFloor(npc, 1)[p.id].stance, '疑虑');
    assert.equal(g.getNpcRelationsAtFloor(npc, 3)[p.id].trust, '低');
    for (const alias of ['{{user}}', '{user}', 'User', '玩家', '主角', title, '林舟（user）', '林舟(user)', p.id]) {
        assert.equal(g.resolvePersonaId(alias), p.id);
        assert.equal(g.ensureNpc(alias), null);
    }
    assert.deepEqual([...g.npcs.keys()], [npc]);
    assert.equal(g.registerNpc('林舟（user）'), null);
    assert.equal(g.registerNpc(title), title);
    assert.equal(g.resolvePersonaId(title), null);
    assert.equal(g.resolvePersonaId('林舟（user）'), p.id);
    assert.equal(g.ensureNpc(title), title);
    assert.equal(g.ensureNpc(p.id), null);
    assert.equal(back(g).resolvePersonaId(title), null);
});

test('同头像改名保留私有记录，切换同名 Persona、历史发言、重新载入各自独立', () => {
    const g = new Graph();
    const chat = [voice(title, 'user a.png'), {}];
    const a = g.bindPersona(ctx(title, 'user a.png', chat));
    g.updateNpcRelation(a.id, npc, { stance: '信赖' }, { floor: 1 });
    const renamed = g.bindPersona(ctx('舟舟', 'user a.png', chat));
    assert.equal(renamed.id, a.id);
    assert.equal(g.personaLabel(), '舟舟');
    assert.equal(g.resolvePersonaId(title), a.id);
    const b = g.bindPersona(ctx('舟舟', 'user b.png', chat));
    assert.notEqual(a.id, b.id);
    assert.deepEqual(g.getNpcRelations(b.id), []);
    assert.equal(g.getNpcRelations(a.id)[0].stance, '信赖');
    assert.equal(g.resolvePersonaId('舟舟'), null);
    assert.equal(g.resolvePersonaId('玩家'), b.id);
    assert.equal(g.resolvePersonaId('玩家', 1), a.id);
    chat.push(voice('舟舟', 'user b.png'), {});
    g.bindPersona(ctx('舟舟', 'user b.png', chat));
    assert.equal(g.personaIdAtFloor(2), b.id);
    assert.equal(g.personaIdAtFloor(3), b.id);
    chat[0].force_avatar = voice('舟舟', 'user b.png').force_avatar;
    g.bindPersona(ctx('舟舟', 'user b.png', chat), {refresh: true});
    assert.equal(g.personaIdAtFloor(1), b.id);
    chat[0].force_avatar = voice(title, 'user a.png').force_avatar;
    g.bindPersona(ctx('舟舟', 'user b.png', chat), {refresh: true});
    const copy = back(g);
    assert.equal(copy.activePersonaId, b.id);
    assert.equal(copy.personaIdAtFloor(1), a.id);
    copy.shiftFloorsAfterDelete(1);
    assert.equal(copy.personaIdAtFloor(1), b.id);
    copy.truncateFromFloor(1);
    assert.equal(copy.personaIdAtFloor(1), a.id);
});

test('含多个用户的旧档不把跨身份目标与冲突别称强行归并到当前人', () => {
    const g = new Graph();
    g.updateNpcRelation(npc, '玩家', { stance: '观望' }, { floor: 1 });
    g.updateNpcRelation(npc, '玩家', { stance: '信任' }, { floor: 3 });
    const chat = [voice(title, 'user a.png'), {}, voice('乙', 'b.png'), {}];
    g.bindPersona(ctx('乙', 'b.png', chat));
    assert.deepEqual(g.getNpcRelations(npc).map(r => r.target), ['玩家']);
    assert.equal(g.ensureNpc('玩家'), null);
    assert.equal(g.resolvePersonaId('主角', 3), g.activePersonaId);
    assert.notEqual(g.resolvePersonaId('主角', 1), g.activePersonaId);
    const h = new Graph();
    h.updateNpcRelation(npc, '玩家', { stance: '疏远' }, { floor: 1 });
    h.updateNpcRelation(npc, title, { stance: '信任' }, { floor: 1 });
    h.bindPersona(ctx());
    assert.deepEqual(h.getNpcRelations(npc).map(r => r.stance).sort(), ['信任', '疏远'].sort());
});

async function fixture() {
    const g = new Graph();
    const p = g.bindPersona(ctx());
    await g.ingestEvent({
        event: { id: 'e', messageId: 1, participants: [title, '玩家', npc], trackedNpcs: [title, '{{user}}', npc] },
        facts: [{ id: 'f', content: '沈星把信塞进夹层。', isSecret: true }, { id: 'c', content: '信封旧了。' }],
        epistemicGrants: [{ npcId: npc, factId: 'f', sourceType: 'ACTOR' }]
    });
    return [g, p.id];
}
const hearsay = (learnedAtMsg, distortedContent) => ({ learnedAtMsg, sourceType: 'HEARSAY', sourceNpc: npc, distortedContent });

test('主角仅持有已存在事实的知情引用，按获知楼回看与传播版本，不触发 NPC 授权、发言或归档覆盖', async () => {
    const [g, id] = await fixture();
    const initial = buildFloorCoverageIndex(g);
    const version = hearsay(3, '信被藏了起来。');
    assert.equal(g.grantPersonaKnowledge(id, 'notFound', version), false);
    assert.equal(g.grantPersonaKnowledge(id, 'f', { ...version, distortedContent: '' }), false);
    assert.equal(g.grantPersonaKnowledge(id, 'f', { ...version, sourceNpc: '无关人' }), false);
    assert.equal(g.grantPersonaKnowledge(id, 'f', version), true);
    assert.equal(g.grantPersonaKnowledge(id, 'f', version), true);
    assert.deepEqual([...g.personas.get(id).knowledge.keys()], ['f']);
    assert.equal(historyOf(g.personas.get(id).knowledge.get('f')).length, 1);
    assert.equal(g.personaEvidenceAt(id, 'f', 2), null);
    assert.equal(g.personaEvidenceAt(id, 'f', 3).distortedContent, version.distortedContent);
    const edge = g.personaEvidenceAt(id, 'f');
    edge.distortedContent = '改写读出的对象';
    assert.equal(g.personaEvidenceAt(id, 'f').distortedContent, version.distortedContent);
    assert.deepEqual([...g.npcs.keys()], [npc]);
    assert.deepEqual([...g.messagePresence.get(1)], [npc]);
    assert.deepEqual(g.events.get('e').trackedNpcs, [npc]);
    assert.equal(g.knowledgeEdges.has(id), false);
    assert.equal(g._evidenceAt(id, 'f'), null);
    assert.equal(g.grantKnowledge({ npcId: title, factId: 'f', sourceType: 'ACTOR' }), false);
    assert.equal(g.facts.size, 2);
    assert.deepEqual(buildFloorCoverageIndex(g), initial);
    const copy = back(g);
    assert.equal(copy.personaEvidenceAt(id, 'f').distortedContent, version.distortedContent);
    copy.facts.get('f').authorRevoked = [npc];
    assert.equal(copy.personaEvidenceAt(id, 'f'), null);
    copy.deserialize(new Graph().serialize());
    assert.equal(copy.activePersonaId, null);
    assert.equal(copy.personas.size, 0);
});

test('主角的候选消息、获知楼层、删楼平移与回退不会串线', async () => {
    const [g, id] = await fixture();
    assert.ok(g.grantPersonaKnowledge(id, 'f', hearsay(2, '有一封信。')));
    assert.ok(g.grantPersonaKnowledge(id, 'f', hearsay(4, '信被藏在旧书中。')));
    assert.equal(g.switchSwipeBranch(4, 0, 1), false);
    assert.equal(g.personaEvidenceAt(id, 'f').distortedContent, '有一封信。');
    assert.ok(g.grantPersonaKnowledge(id, 'f', { learnedAtMsg: 4, sourceType: 'WITNESS' }));
    const h = back(g);
    h.shiftFloorsAfterDelete(0);
    assert.equal(h.switchSwipeBranch(3, 1, 0), true);
    assert.equal(h.personaEvidenceAt(id, 'f', 2).distortedContent, '有一封信。');
    assert.equal(h.personaEvidenceAt(id, 'f').distortedContent, '信被藏在旧书中。');
    assert.equal(h.switchSwipeBranch(3, 0, 1), true);
    assert.equal(h.personaEvidenceAt(id, 'f').sourceType, 'WITNESS');
    h.truncateFromFloor(3);
    assert.equal(h.personaEvidenceAt(id, 'f').distortedContent, '有一封信。');
    h.rollbackFloor(1);
    assert.equal(h.personaEvidenceAt(id, 'f'), null);
    g.switchSwipeBranch(1,0,1);
    assert.equal(g.personaKnowledgeAt(id).size, 0);
    assert.equal(g.switchSwipeBranch(1,1,0), true);
    assert.equal(g.personaEvidenceAt(id, 'f').sourceType, 'WITNESS');
    g.removeFact('f');
    assert.equal(g.personas.get(id).knowledge.size, 0);
});

test('推断要求当时的私有线索，撤走线索时推断自动失效', async () => {
    const [g, id] = await fixture();
    const inference = { learnedAtMsg: 4, sourceType: 'INFERRED', basisFactIds: ['c'], distortedContent: '可能藏在旧书里。' };
    assert.equal(g.grantPersonaKnowledge(id, 'f', inference), false);
    assert.ok(g.grantPersonaKnowledge(id, 'c', { learnedAtMsg: 3, sourceType: 'WITNESS' }));
    assert.ok(g.grantPersonaKnowledge(id, 'f', inference));
    assert.equal(g.personaEvidenceAt(id, 'f').distortedContent, inference.distortedContent);
    g.rollbackFloor(3);
    assert.equal(g.personaEvidenceAt(id, 'f'), null);
});

test('同楼重试保留后来修正的版本，切换身份后过期任务不能把旧楼授予新主角', async () => {
    const [g, id] = await fixture();
    const initial = hearsay(2, '有人留下了一封信。');
    assert.ok(g.grantPersonaKnowledge(id, 'f', initial));
    assert.ok(g.grantPersonaKnowledge(id, 'f', hearsay(2, '沈星藏起了那封信。')));
    assert.ok(g.grantPersonaKnowledge(id, 'f', initial));
    assert.equal(historyOf(g.personas.get(id).knowledge.get('f')).length, 2);
    assert.equal(g.personaEvidenceAt(id, 'f').distortedContent, '沈星藏起了那封信。');
    const other = g.bindPersona(ctx('乙', 'user b.png', [voice(title, 'user a.png'), {}, {}, voice('乙', 'user b.png')]));
    assert.equal(g.grantPersonaKnowledge(other.id, 'f', initial), false);
    assert.equal(g.personaKnowledgeAt(other.id).size, 0);
    assert.equal(g.grantPersonaKnowledge(id, 'f', hearsay(3, '一封信。')), false);
});

test('角色合并对主角转述来源及候选记录同时生效', async () => {
    const [g, id] = await fixture();
    assert.ok(g.grantPersonaKnowledge(id, 'f', hearsay(2, '一封旧信。')));
    g.switchSwipeBranch(2, 0, 1);
    assert.ok(g.grantPersonaKnowledge(id, 'f', hearsay(2, '一封信。')));
    g.registerNpc('馆长');
    g.mergeNpcs(npc, '馆长', { keepSourceAsAlias: false });
    assert.equal(g.personaEvidenceAt(id, 'f').sourceNpc, '馆长');
    assert.ok(g.switchSwipeBranch(2, 1, 0));
    assert.equal(g.personaEvidenceAt(id, 'f').sourceNpc, '馆长');
});
