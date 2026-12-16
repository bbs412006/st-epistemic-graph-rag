import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const a = '沈星', b = '陆离', c = '乔雨';
function fixture() {
    const g = new LongTermEpistemicGraph();
    for (const id of [a, b, c]) g.registerNpc(id);
    return g;
}
function roundTrip(g) {
    const copy = new LongTermEpistemicGraph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return copy;
}
function at(g, floor, from = a, to = b) {
    const r = g.getNpcRelationsAtFloor(from, floor)[to];
    return r && [r.stance, r.trust, r.note, r.updatedAtMsg];
}
function current(g, from = a, to = b) {
    const r = g.getNpcRelations(from).find(row => row.target === to);
    return r && [r.stance, r.trust, r.note, r.updatedAtMsg];
}

test('重抽旧楼保留手改字段，后楼按原顺序生效，档案与回看一致', () => {
    const g = fixture();
    g.updateNpcRelation(a, b, { stance: '好奇' }, { floor: 1 });
    g.updateNpcRelation(a, b, { stance: '戒备', note: '旧线索' }, { floor: 3 });
    g.updateNpcRelation(a, b, { stance: '观望' }, { source: 'manual', floor: 3 });
    g.updateNpcRelation(a, b, { trust: '低' }, { floor: 4 });
    g.updateNpcRelation(a, b, { stance: '信赖' }, { floor: 6 });
    g.rollbackFloor(3, { keepManualRelations: true });
    g.updateNpcRelation(a, b, { stance: '怀疑', note: '新线索' }, { floor: 3 });
    assert.deepEqual(at(g, 2), ['好奇', '', '', 1]);
    assert.deepEqual(at(g, 3), ['观望', '', '新线索', 3]);
    assert.deepEqual(at(g, 5), ['观望', '低', '新线索', 4]);
    assert.deepEqual(at(g, 6), ['信赖', '低', '新线索', 6]);
    assert.deepEqual(current(g), at(g, 6));
    g.shiftFloorsAfterDelete(3);
    assert.deepEqual(at(g, 3), ['好奇', '低', '', 3]);
    assert.deepEqual(current(g), ['信赖', '低', '', 5]);
});

test('候选回复只携带本楼变更，读档及删楼移位均不串用未来字段', () => {
    const g = fixture();
    g.updateNpcRelation(a, b, { stance: '好奇' }, { floor: 1 });
    g.updateNpcRelation(a, b, { trust: '高' }, { floor: 4 });
    g.updateNpcRelation(a, b, { note: '手工校正' }, { floor: 4, source: 'manual' });
    g.updateNpcRelation(a, b, { trust: '低', note: '秘密暴露' }, { floor: 7 });
    g.switchSwipeBranch(4, 0, 1);
    assert.deepEqual(at(g, 4), ['好奇', '', '', 1]);
    g.updateNpcRelation(a, b, { stance: '生疑' }, { floor: 4 });
    assert.deepEqual(current(g), ['生疑', '低', '秘密暴露', 7]);
    g.shiftFloorsAfterDelete(2);
    const h = roundTrip(g);
    assert.equal(h.switchSwipeBranch(3, 1, 0), true);
    assert.deepEqual(at(h, 3), ['好奇', '高', '手工校正', 3]);
    assert.deepEqual(current(h), ['好奇', '低', '秘密暴露', 6]);
    h.shiftFloorsAfterDelete(1);
    assert.deepEqual(at(h, 2), ['', '高', '手工校正', 2]);
    assert.equal(h.switchSwipeBranch(2, 0, 1), true);
    assert.deepEqual(at(h, 2), ['生疑', '', '', 2]);
    assert.deepEqual(current(h), ['生疑', '低', '秘密暴露', 5]);
    h.truncateFromFloor(5);
    assert.deepEqual(current(h), ['生疑', '', '', 2]);
    assert.deepEqual(current(g), ['生疑', '低', '秘密暴露', 6]);
});

test('删除仅限当前方向与候选，重抽不覆盖手动删除，后楼可独立新建', () => {
    const g = fixture();
    g.updateNpcRelation(a, b, { stance: '信任', note: '旧备注' }, { floor: 2 });
    g.updateNpcRelation(b, a, { stance: '戒备' }, { floor: 2 });
    assert.equal(g.removeNpcRelation(a, b, { floor: 4, source: 'manual' }), true);
    g.rollbackFloor(4, { keepManualRelations: true });
    g.updateNpcRelation(a, b, { trust: '高' }, { floor: 4 });
    assert.deepEqual(at(g, 3), ['信任', '', '旧备注', 2]);
    assert.equal(at(g, 4), undefined);
    assert.equal(current(g), undefined);
    g.switchSwipeBranch(4, 0, 1);
    assert.deepEqual(current(g), ['信任', '', '旧备注', 2]);
    const h = roundTrip(g);
    assert.equal(h.switchSwipeBranch(4, 1, 0), true);
    assert.equal(current(h), undefined);
    h.updateNpcRelation(a, b, { stance: '疏远' }, { floor: 7 });
    assert.equal(at(h, 6), undefined);
    assert.deepEqual(current(h), ['疏远', '', '', 7]);
    assert.deepEqual(current(h, b, a), ['戒备', '', '', 2]);
    h.shiftFloorsAfterDelete(4);
    assert.deepEqual(at(h, 5), ['信任', '', '旧备注', 2]);
});

test('角色合并重映射当前和候选中的双向关系，移除后切换候选不会复活角色', () => {
    const g = fixture();
    g.updateNpcRelation(a, b, { stance: '敬重' }, { floor: 1 });
    g.updateNpcRelation(b, a, { stance: '欣赏' }, { floor: 1 });
    g.updateNpcRelation(a, b, { trust: '低' }, { floor: 4 });
    g.updateNpcRelation(b, a, { note: '验证身份' }, { floor: 4 });
    g.updateNpcRelation(b, c, { stance: '怀疑' }, { floor: 4 });
    g.switchSwipeBranch(4, 0, 1);
    g.mergeNpcs(b, c, { keepSourceAsAlias: false });
    assert.deepEqual(current(g, a, c), ['敬重', '', '', 1]);
    assert.deepEqual(current(g, c, a), ['欣赏', '', '', 1]);
    const h = roundTrip(g);
    assert.equal(h.switchSwipeBranch(4, 1, 0), true);
    assert.deepEqual(current(h, a, c), ['敬重', '低', '', 4]);
    assert.deepEqual(current(h, c, a), ['欣赏', '', '验证身份', 4]);
    assert.equal(current(h, c, c), undefined);
    assert.equal(h.npcs.has(b), false);
    h.switchSwipeBranch(4, 0, 1);
    assert.equal(h.removeNpc(c), true);
    assert.deepEqual(h.getNpcRelations(a), []);
    const restored = roundTrip(h);
    restored.switchSwipeBranch(4, 1, 0);
    assert.equal(restored.npcs.has(c), false);
    assert.deepEqual(restored.getNpcRelations(a), []);
    assert.deepEqual(restored.getNpcRelations(c), []);
});
