import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { readRelation, mergeRelationHistory, relationAt, rebaseRelation } from '../relation_history.js';

const A = '沈星', B = '陆离';
const user = { name1: '林舟', personaId: 'p1', chat: [{ name: '林舟', is_user: true, personaId: 'p1' }] };
function restored(graph) {
    const result = new Graph();
    result.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
    return result;
}
function state(graph, owner, target, floor = Infinity) {
    return graph.getNpcRelationsAtFloor(owner, floor)[target];
}

test('主角占独立身份，旧称呼与当前显示名归一，换名后保持两方向隔离', async () => {
    const g = new Graph();
    const { id } = g.bindPersona(user);
    for (const token of ['玩家', '主角', '{{user}}', '{user}', 'user', '林舟（user）', '林舟']) {
        assert.equal(g.resolveRelationTarget(token), id);
        g.updateNpcRelation(A, token, { stance: '戒备', note: '林舟（user）私下提起过林舟的名字' }, { floor: 2 });
    }
    g.updateNpcRelation('主角', A, { stance: '信赖', note: '反向的私密想法' }, { floor: 3, source: 'manual' });
    assert.deepEqual([...g.npcs.keys()], [A]);
    assert(!g.knowledgeEdges.has(id));
    assert.equal(g.getNpcRelations(A).length, 1);
    assert.equal(g.getNpcRelations(id).length, 1);
    assert.equal(g.getNpcRelations(A)[0].target, id);
    assert.equal(g.bindPersona({ ...user, name1: '舟舟' }).id, id);
    assert.equal(g.resolveRelationTarget('林舟'), id);
    assert.equal(g.personaLabel(id), '舟舟（user）');
    assert.equal(state(g, '舟舟', A).stance, '信赖');
    assert.equal(state(g, A, id).stance, '戒备');
    const h = restored(g);
    assert.deepEqual(h.getNpcRelations(id), g.getNpcRelations(id));
    assert.deepEqual(h.getNpcRelations(A), g.getNpcRelations(A));
    assert.equal(Object.keys(h.getPromptRelationsAtFloor(id, 5)).length, 0);
    h.registerNpc(B);
    const one = h.buildEpistemicPrompt({
        npcId: A, activeFacts: [], historicalFacts: [], queryContext: { currentMsgId: 5 }
    });
    const scene = await h.buildSceneEpistemicPrompt([A, B], 5, '', { presentNpcs: [A, B] });
    for (const text of [one, scene]) {
        assert.match(text, /戒备/);
        assert.doesNotMatch(text, /信赖|反向的私密想法|@user:|林舟|舟舟|（user）/);
    }
    assert.deepEqual([...h.personas.get(id).knowledge], []);
    assert.equal(h.removeNpcRelation(A, '{user}', { floor: 5 }), true);
    assert(!state(h, A, id));
    assert.equal(state(h, id, A).stance, '信赖');
    assert.equal(state(h, A, id, 4).stance, '戒备');
});

test('同名 NPC、同名不同 Persona 并存，历史关系按发送者绑定', () => {
    const g = new Graph();
    const p = g.bindPersona(user).id;
    g.updateNpcRelation(A, '主角', { stance: '前身态度' }, { floor: 1 });
    const later = { name1: user.name1, personaId: 'p2', chat: [...user.chat, {}, {name: '林舟', is_user:true, personaId:'p2'}] };
    const q = g.bindPersona(later).id;
    assert.notEqual(p, q);
    assert.equal(g.resolveRelationTarget('玩家', 1), p);
    assert.equal(g.resolveRelationTarget('玩家', 3), q);
    assert.equal(g.resolveRelationTarget('玩家', null, { legacy: true }), '玩家');
    g.updateNpcRelation(A, '主角', { stance: '现任态度' }, { floor: 3 });
    g.updateNpcRelation(A, '{{user}}', { trust: '较高' }, { floor: 1 });
    assert.equal(state(g, A, p).trust, '较高');
    assert.equal(state(g, A, q).trust, '');
    const prompt = g.getPromptRelationsAtFloor(A, 3);
    assert.deepEqual(Object.keys(prompt), ['主角']);
    assert.equal(prompt.主角.stance, '现任态度');
    g.registerNpc('林舟');
    assert.equal(g.resolveRelationTarget('林舟'), '林舟');
    assert.equal(g.resolveRelationTarget('林舟（user）', 3), q);
    g.updateNpcRelation(A, '林舟', { stance: '只是同事' }, { floor: 3 });
    assert.equal(g.getNpcRelations(A).length, 3);
    assert.equal(state(g, A, '林舟').stance, '只是同事');
});

test('主角与 NPC 相互独立的修订跟随候选和楼层，移除 NPC 不显示残留', () => {
    const g = new Graph(), id = g.bindPersona(user).id;
    g.registerNpc(A);
    g.updateNpcRelation(id, A, { stance: '敬重' }, { floor: 1 });
    g.updateNpcRelation(A, id, { stance: '怀疑' }, { floor: 1 });
    g.updateNpcRelation(id, A, { trust: '高' }, { floor: 3, source: 'manual' });
    g.updateNpcRelation(id, A, { note: '接到线索' }, { floor: 5 });
    g.switchSwipeBranch(3, 0, 1);
    assert.equal(state(g, id, A, 3).trust, '');
    g.removeNpcRelation(id, A, { floor: 3 });
    assert.equal(state(g, id, A, 3), undefined);
    assert.deepEqual(state(g, id, A), {stance: '', trust: '', note: '接到线索', updatedAtMsg: 5});
    const h = restored(g);
    assert(h.switchSwipeBranch(3, 1, 0));
    assert.deepEqual(state(h, id, A, 3), { stance: '敬重', trust: '高', note: '', updatedAtMsg: 3 });
    h.shiftFloorsAfterDelete(1);
    assert.deepEqual(state(h, id, A, 2), { stance: '', trust: '高', note: '', updatedAtMsg: 2 });
    assert.equal(state(h, A, id), undefined);
    h.registerNpc(B);
    h.mergeNpcs(A, B, {keepSourceAsAlias:false});
    assert.equal(state(h, id, B, 4).note, '接到线索');
    assert(h.removeNpc(B));
    assert.deepEqual(h.getNpcRelations(id), []);
});

test('约定双方不自动授予知情，主角可单独知情，触发原因不输出内部 ID', () => {
    const g = new Graph(), p = g.bindPersona(user).id;
    const first = g.addCommitment({ content: '交付原件', knowers:[A], withNpcs:['玩家', '林舟'], createdAtMsg:1 });
    assert.deepEqual(first.withNpcs, [p]);
    assert.deepEqual(first.knowers, [A]);
    assert.deepEqual(g.listCommitments({npcId:p}), []);
    const cue = g.getProactiveCommitmentsForNpc(A, { currentMsgId: 40, queryText:'林舟来访' });
    assert.equal(cue.length, 1);
    assert.match(cue[0].reasons[0], /主角/);
    assert.doesNotMatch(cue[0].reasons[0], /@user|林舟/);
    const secret = g.addCommitment({ content: '密约', knowers:[p, '{user}'], withNpcs:[A], createdAtMsg:2 });
    assert.deepEqual(secret.knowers, [p]);
    assert.deepEqual(g.listCommitments({npcId:p}), [secret]);
    assert.deepEqual(g.getProactiveCommitmentsForNpc(p, {currentMsgId:3}), []);
    assert(!g.npcs.has(p));
    assert.deepEqual(g.listCommitments({npcId:A}), [first]);
});

test('长关系链可回看最早一楼，不截断前史；旧有限历史之前无猜测', () => {
    const g = new Graph();
    for (let floor = 1; floor <= 65; floor++) g.updateNpcRelation(A, B, { stance: '关系' + floor }, { floor });
    assert.equal(state(g, A, B, 0), undefined);
    assert.equal(state(g, A, B, 1).stance, '关系1');
    const h = restored(g);
    assert.equal(state(h, A, B, 32).stance, '关系32');
    h.truncateFromFloor(4);
    assert.equal(state(h, A, B).stance, '关系3');
    const old = readRelation({ stance:'留心', trust:'低', updatedAtMsg:42, revisions:[
        {floor: 35, prev:{stance:'熟识'}, next:{stance:'留心'}},
        {floor: 42, prev:{stance:'留心'}, next:{stance:'留心',trust:'低'}}
    ] });
    assert.equal(old.incompleteHistory, true);
    assert.equal(relationAt(old, 34), null);
    assert.equal(relationAt(old, 35).trust, '');
    assert.equal(relationAt(rebaseRelation(old, r => r.floor !== 35), 42).stance, '');
});

test('旧版手改兼容、字段清除、无原型键与同时间导入冲突保护', () => {
    const g = new Graph();
    g.updateNpcRelation(A, B, { stance:'信任', note:'简记' }, { floor:3 });
    g.updateNpcRelation(A, B, { stance:'怀疑' }, { recordRevision:false });
    assert.equal(state(g, A, B, 2), undefined);
    assert.equal(state(g, A, B, 4).stance, '怀疑');
    assert.equal(state(g, A, B, 4).stance, g.getNpcRelations(A)[0].stance);
    g.updateNpcRelation(A, B, { note:'' }, { floor:4, source:'manual' });
    assert.equal(state(g, A, B, 3).note, '简记');
    assert.equal(state(g, A, B, 4).note, '');
    g.updateNpcRelation(A, '__proto__', { note:'字面键' }, { floor:1 });
    const h = restored(g);
    assert.equal(Object.getPrototypeOf(h.npcs.get(A).relations), null);
    assert.equal(state(h, A, '__proto__').note, '字面键');
    const one = h.npcs.get(A).relations[B];
    const two = readRelation({stance:'反向冲突',trust:'很低',updatedAtMsg:3});
    const merged = mergeRelationHistory(one, two);
    assert.equal(relationAt(merged, 4).stance, '怀疑');
    assert.equal(relationAt(merged, 4).trust, '很低');
    assert.deepEqual(mergeRelationHistory(merged, two), merged);
    assert.equal(relationAt(one,4).trust, '');
});

test('冲突老档手改和删除只触及待核对的原键，切换身份手输 user 指当前主角', () => {
    const g = new Graph();
    g.updateNpcRelation(A, '玩家', {stance:'信任'}, {floor:2});
    g.updateNpcRelation(A, '林舟', {stance:'怀疑'}, {floor:2});
    const p = g.bindPersona(user).id;
    const pending = g.getNpcRelations(A).find(r => r.target !== p)?.target;
    assert(pending);
    const known = state(g, A, p);
    g.updateNpcRelation(A, pending, {note:'待核对'}, {floor:3,source:'manual'});
    assert.deepEqual(state(g,A,p),known);
    assert.equal(state(g,A,pending).note, '待核对');
    assert.equal(g.removeNpcRelation(A, pending, {floor:4}), true);
    assert.equal(state(g,A,pending), undefined);
    assert.deepEqual(state(g,A,p),known);
    const q = g.bindPersona({...user,name1:'唐筝',personaId:'p2'}).id;
    assert.notEqual(p,q);
    assert.equal(g.personaIdAtFloor(5),p);
    g.updateNpcRelation(A, 'user', {trust:'低'}, {floor:5,source:'manual'});
    assert.equal(state(g,A,q).trust,'低');
    assert.deepEqual(state(g,A,p),known);
});
