import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import { bootHarness } from './host_fixture.mjs';

const from = '守灯人', into = '沈星', other = '陆离', name = '许棠';

function reload(graph) {
    const restored = new Graph();
    restored.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
    return restored;
}

test('合并后不复活已忽略的别名，同名候选只影响对应人物', () => {
    const g = new Graph();
    for (const id of [from, into, other]) g.registerNpc(id);
    g.recordAliasCandidate(from, '旧月', 2);
    g.rejectAliasCandidate(from, '旧月');
    g.rejectAliasCandidate(from, '小白');
    g.recordAliasCandidate(other, '小白', 2);
    g.recordAliasCandidate(into, '小白', 2);
    g.recordAliasCandidate(from, 'Old Star', 2);
    g.rejectAliasCandidate(into, 'old star');
    g.mergeNpcs(from, into);

    const r = reload(g);
    assert.equal(r.resolveNpcId(from), into);
    assert.deepEqual(r.inspectNpcAliases(into).aliasCandidates, []);
    assert.equal(r.inspectNpcAliases(other).aliasCandidates[0].alias, '小白');
    for (const alias of ['旧月', '小白', 'OLD STAR']) {
        for (const floor of [4, 6]) {
            assert.equal(r.recordAliasCandidate(into, alias, floor).status, 'rejected_before');
        }
        assert.notEqual(r.resolveNpcId(alias), into);
    }
    r.updateNpcProfile(into, {}, { source: 'lorebook', addAliases: ['旧月', 'Old Star', '星哥'] });
    assert.equal(r.resolveNpcId('星哥'), into);
    assert.notEqual(r.resolveNpcId('旧月'), into);
    assert.notEqual(r.resolveNpcId('Old Star'), into);
    assert.ok(r.acceptAliasCandidate(into, '旧月'));
    assert.equal(reload(r).resolveNpcId('旧月'), into);
});

test('目标角色的正式别名和忽略决定优先，候选和忽略列表都按大小写去重', () => {
    const g = new Graph();
    g.registerNpc(from, from, ['白烛']);
    g.registerNpc(into, into, ['星哥']);
    g.rejectAliasCandidate(from, '星哥');
    g.rejectAliasCandidate(into, '白烛');
    g.rejectAliasCandidate(from, 'ALPHA');
    g.rejectAliasCandidate(into, 'alpha');
    g.recordAliasCandidate(from, 'Candle', 4);
    g.recordAliasCandidate(into, 'candle', 4);
    g.mergeNpcs(from, into);
    const r = reload(g);
    assert.equal(r.resolveNpcId('星哥'), into);
    assert.notEqual(r.resolveNpcId('白烛'), into);
    assert.deepEqual(r.npcs.get(into).rejectedAliases, ['白烛', 'alpha']);
    const rows = r.inspectNpcAliases(into).aliasCandidates;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].count, 1);
    assert.deepEqual(rows[0].floors, [4]);
    assert.equal(r.recordAliasCandidate(into, 'CANDLE', 6).status, 'promoted');
});

test('世界书按字段保护手改、清空和剧情修订，同时允许更新其他字段', () => {
    const g = new Graph();
    g.updateNpcProfile(name, { role: '城南医师' }, { source: 'manual' });
    g.updateNpcProfile(name, { status: '赶往北港', appearance: '棕发白衣' }, { source: 'story', floor: 2 });
    g.updateNpcProfile(name, { appearance: '' }, { source: 'manual', floor: 4 });
    const patch = { role: '抄写员', appearance: '红衣', status: '住在南城', publicTraits: '亲切' };
    const result = g.updateNpcProfile(name, patch, { source: 'lorebook', recordRevision: false });
    assert.deepEqual(result.preservedFields, ['role', 'appearance', 'status']);
    assert.equal(result.profile.role, '城南医师');
    assert.equal(result.profile.status, '赶往北港');
    assert.equal(result.profile.appearance, '');
    assert.equal(result.profile.publicTraits, '亲切');
    const r = reload(g);
    assert.equal(r.getNpcProfileAtFloor(name, 3).appearance, '棕发白衣');
    assert.equal(r.getNpcProfileHistory(name).fields.role.source, 'manual');
    assert.equal(r.getNpcProfileHistory(name).fields.status.source, 'story');
    assert.equal(r.updateNpcProfile(name, patch, { source: 'lorebook', onlyEmpty: true }).changed, false);
    r.rollbackProfileAtFloor(4);
    assert.equal(r.getNpcProfile(name).appearance, '棕发白衣');
});

async function host() {
    const chat = Array.from({ length: 7 }, (_, i) => ({name: i % 2 ? '林舟' : '旁白', is_user: !!(i % 2), mes: '北港' + i}));
    const h = await bootHarness({ chat });
    const { ctx, idxSandbox, graph, panel } = h;
    Object.assign(idxSandbox, lore);
    Object.assign(idxSandbox.getSettings(), { autoSeedProfileFromLore: false, summaryApi: { mode: 'tavern' } });
    Object.assign(ctx, { characterId: 0, async saveMetadata() {} });
    ctx.characters[0].data = { extensions: { world: '北港设定' } };
    const entry = { uid: 1, key: [name], comment: name, content: '身份：驿站抄写员\n外貌：棕发白衣' };
    ctx.loadWorldInfo = async () => ({ entries: [entry] });
    graph.registerNpc(name);
    const click = async selector => {
        const button = panel.querySelector(selector);
        assert.ok(button && !button.disabled, selector);
        await panel.dispatch('click', button);
    };
    await click('[data-tab="memories"]');
    await click('[data-action="selectNpc"][data-npc-id="许棠"]');
    return { ...h, entry, sync: () => click('[data-action="seedNpcProfileFromLore"]') };
}

test('手工同步在读取期间遇到档案修改，按最新档案处理并提示保留项', async () => {
    const { ctx, graph: g, panel, wandActions: api, entry, sync } = await host();
    await sync();
    assert.equal(g.getNpcProfile(name).role, '驿站抄写员');
    let loaded, finish;
    const reading = new Promise(resolve => { loaded = resolve; });
    ctx.loadWorldInfo = () => new Promise(resolve => { finish = resolve; loaded(); });
    const pending = sync();
    await reading;
    await api.saveNpcProfile(name, {role: '城南医师', privateTraits: '害怕黑猫'});
    entry.content = '身份：驿站抄写员\n外貌：棕发蓝衣';
    finish({ entries: [entry] });
    await pending;
    assert.match(panel.querySelector('[data-state="notice"]').textContent, /保留.*职业与职务/);
    const r = reload(g);
    assert.equal(r.getNpcProfile(name).role, '城南医师');
    assert.equal(r.getNpcProfile(name).appearance, '棕发蓝衣');
    assert.equal(r.getNpcProfileAtFloor(name, 5).role, '驿站抄写员');
    assert.equal(r.getNpcProfileHistory(name).fields.role.source, 'manual');
    assert.equal(r.getNpcProfile(name).privateTraits, '害怕黑猫');
    assert.doesNotMatch(r.formatNpcProfileText(name, { includePrivate: false }).publicText, /害怕黑猫/);
});

test('自动建档后手工刷新仍可按原楼层回放、重开和回滚', async () => {
    const { graph: g, sync } = await host();
    g.updateNpcProfile(name, {role: '见习抄写员'}, {source: 'lorebook', floor: 2, loreSeeded: true});
    await sync();
    await sync();
    const r = reload(g);
    assert.equal(r.getNpcProfileAtFloor(name, 1).role, '');
    assert.equal(r.getNpcProfileAtFloor(name, 5).role, '见习抄写员');
    assert.equal(r.getNpcProfile(name).role, '驿站抄写员');
    assert.equal(r.getNpcProfile(name).revisionCount, 2);
    r.rollbackProfileAtFloor(6);
    assert.equal(r.getNpcProfile(name).role, '见习抄写员');
});
