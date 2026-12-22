import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { commitmentAt, normalizeCommitment } from '../commitment_history.js';

const npc = '沈星', other = '陆离', content = '晚间到渡口归还钥匙。';
const open = { floor: 2, status: 'open', content, knowers: [npc], withNpcs: [other] };
const promise = (history, reminders = []) => normalizeCommitment({ id: 'meet', createdAtMsg: 2, history, reminders });

test('增量备份重映射每次约定的证据、知情人和提醒，不把进展提前给其他人', async () => {
    const source = new Graph(), target = new Graph();
    const ctx = { name1: '林舟', user_avatar: 'a.png' };
    source.registerNpc(ctx.name1);
    const sender = source.bindPersona(ctx).id;
    target.registerNpc(ctx.name1);
    const local = target.bindPersona({ name1: ctx.name1 }).id;
    target.bindPersona(ctx);
    assert.notEqual(local, sender);
    const second = target.bindPersona({ ...ctx, user_avatar: 'b.png' }).id;
    for (const [floor, id] of [[2, 'initial'], [5, 'later']]) {
        for (const g of [source, target]) {
            await g.ingestEvent({
                event: { id: 'event-' + id, messageId: g === source ? floor : 0, participants: [npc, other] },
                facts: [{ id, content: g === source ? content : '本地同编号事实。' }],
                epistemicGrants: [{npcId:npc, factId:id, sourceType:'ACTOR'}]
            });
        }
    }
    const history = [
        { ...open, factId: 'initial', source:'realtime', quote: '我会去渡口。',
            knowers: [npc, ctx.name1], withNpcs: [sender, other], triggerTime: '明晚',
            createdStoryTime: '10月14日', condition: '找到钥匙', triggerItems:['铜钥匙'] },
        { ...open, floor:5, content:'已归还第一把钥匙。', status:'partial', factId:'later',
            source:'backfill', quote:'已经拿到第一把。', knowers: [sender], withNpcs:[ctx.name1] },
        { ...open, floor:5, content:'已归还第一把钥匙。', status:'partial', factId:'later',
            source:'realtime', inform:true, knowers: [other], withNpcs:[sender] }
    ];
    source.commitments.set('meet', promise(history, [
        { floor: 4, npcId:npc, signal:'near' }, { floor:6, npcId:sender, signal:'loc' }
    ]));
    target.commitments.set('meet', promise([{ ...open, knowers: [second] }]));
    const payload = JSON.parse(exportGraphJson(source)), original = structuredClone(payload);
    for (let i = 0; i < 2; i++) {
        assert.deepEqual((await importGraphJson(payload, target)).warnings, []);
        assert.deepEqual(payload, original);
        assert.equal(target.commitments.size, 2);
        assert.equal(target.activePersonaId, second);
        const c = target.commitments.get('meet~import1');
        assert.deepEqual(c.knowers, [npc, ctx.name1, local, other]);
        assert.deepEqual(c.history.map(v => v.factId), ['initial~import1', 'later~import1', 'later~import1']);
        assert.deepEqual(c.history.map(v => v.withNpcs), [[local, other], [ctx.name1], [local]]);
        assert.equal(c.history[0].condition, '找到钥匙');
        assert.equal(c.history[0].createdStoryTime, '10月14日');
        assert.equal(c.history[1].quote, '已经拿到第一把。');
        assert.equal(c.history[2].inform, true);
        assert.deepEqual(c.reminders.map(r => r.npcId), [npc, local]);
        assert.equal(commitmentAt(c, 4, other), null);
        assert.equal(commitmentAt(c, 4, local), null);
        assert.equal(commitmentAt(c, 6, local).status, 'partial');
        assert.equal(commitmentAt(c, 6, ctx.name1).status, 'open');
        assert.equal(commitmentAt(c, 6, npc).content, content);
        assert.equal(commitmentAt(c, 6, second), null);
    }
    const roundTrip = new Graph();
    await importGraphJson(exportGraphJson(target), roundTrip);
    assert.deepEqual(roundTrip.commitments, target.commitments);
});

test('旧约定分开订约与结清楼，重复合并旧备份不回退进度、串同名事项或丢失冷却', async () => {
    const g = new Graph();
    const old = { id:'meet', createdAtMsg:2, content, knowers:[npc], withNpcs:[other] };
    const earlier = { commitments:[old] };
    await importGraphJson(earlier, g);
    const done = { ...old, status:'fulfilled', resolvedAtMsg:9 };
    await importGraphJson({ commitments:[done] }, g);
    g.commitments.get('meet').reminders.push({ floor: 4, npcId: npc, signal:'near' });
    for (let i = 0; i < 2; i++) {
        await importGraphJson(earlier, g);
        await importGraphJson({ commitments:[done, {...old, knowers:[other]}] }, g);
        assert.equal(g.commitments.size, 2);
        const entry = g.commitments.get('meet');
        assert.equal(entry.reminders.length, 1);
        assert.equal(commitmentAt(entry, 8, npc).status, 'open');
        assert.equal(commitmentAt(entry, 9, npc).status, 'fulfilled');
        assert.equal(commitmentAt(entry, 9, other), null);
        assert.deepEqual(g.commitments.get('meet~import1').knowers, [other]);
    }
});

test('载入后绑定两位主角，旧称呼和切换候选的各版获得者按各自楼层归属', async () => {
    const g = new Graph();
    const initial = { ...open, knowers:['玩家',npc], withNpcs:['玩家'] };
    const later = { ...open, floor:4, knowers:['玩家'], withNpcs:['玩家'], status:'breached', source:'realtime' };
    await importGraphJson({ commitments:[promise([initial, later], [{floor:4,npcId:'玩家',signal:'due'}])] }, g);
    assert.equal(g.npcs.has('玩家'), false);
    const snap = { commitmentsCreated:[promise([initial])],
        commitmentsResolved:[{ id:'meet', floor:4, status:'breached', version:structuredClone(later) }],
        commitmentReminders:[{ id:'meet', floor:4, npcId:'玩家', signal:'late' }] };
    g.swipeBranches.set(4, new Map([['1', snap]]));
    const voice = key => ({ name:'林舟', force_avatar:key, is_user:true });
    const context = { name1:'林舟', user_avatar:'b.png', chat:[{}, voice('a.png'), {}, voice('b.png'), {}] };
    g.bindPersona(context);
    const a = g.personaIdAtFloor(2), b = g.personaIdAtFloor(4);
    assert.notEqual(a,b);
    const current = g.commitments.get('meet');
    assert.deepEqual(current.knowers,[a,npc,b]);
    assert.deepEqual(current.withNpcs,[b]);
    assert.equal(commitmentAt(current, 4, a).status,'open');
    assert.equal(commitmentAt(current, 4, b).status,'breached');
    assert.equal(current.reminders[0].npcId,b);
    assert.deepEqual(snap.commitmentsCreated[0].history[0].knowers,[a,npc]);
    assert.deepEqual(snap.commitmentsResolved[0].version.knowers,[b]);
    assert.equal(snap.commitmentReminders[0].npcId,b);
    const version = g.graphVersion;
    g.bindPersona(context, {refresh:true});
    assert.equal(g.graphVersion, version);
});

test('1.7 旧备份在订约与履行之间换主角，未带编号仍可重复导入', async () => {
    const voice = key => ({ name:'林舟', force_avatar:key, is_user:true });
    const context = { name1:'林舟', user_avatar:'b.png', chat:[{}, voice('a.png'), {}, voice('b.png'), {}] };
    const payload = { commitments:[{content, createdAtMsg:2, resolvedAtMsg:4, status:'fulfilled',
        knowers:['玩家',npc], withNpcs:['玩家']}] };
    for (const bindFirst of [true, false]) {
        const g = new Graph();
        if (bindFirst) g.bindPersona(context);
        await importGraphJson(payload,g);
        if (!bindFirst) g.bindPersona(context);
        await importGraphJson(payload,g);
        assert.equal(g.commitments.size,1);
        const [c] = g.commitments.values();
        const a = g.personaIdAtFloor(2), b = g.personaIdAtFloor(4);
        assert.deepEqual(c.withNpcs,[a]);
        assert.equal(commitmentAt(c,4,a).status,'fulfilled');
        assert.equal(commitmentAt(c,4,b),null);
    }
});

test('无效版本不能回退成全体知情，提前提醒、已删除人物与未绑定身份不会复活', async () => {
    const g = new Graph();
    g.registerNpc(other);
    g.removeNpc(other);
    const c = promise([open, {...open, floor:6, knowers:[other,'@user:12345678','叶雨'],status:'progress'}]);
    c.reminders = [{ floor: 4, npcId: '叶雨', signal:'late' },{floor:6,npcId:other,signal:'due'}];
    const bad = structuredClone(c);
    bad.id='broken';
    delete bad.history[1].knowers;
    const { warnings } = await importGraphJson({commitments:[c,bad]},g);
    assert.equal(warnings.length,1);
    assert.equal(g.commitments.has('broken'), false);
    assert.equal(g.npcs.has(other),false);
    assert.equal(g.npcs.has('@user:12345678'),false);
    const restored = g.commitments.get('meet');
    assert.deepEqual(restored.knowers,[npc,'叶雨']);
    assert.deepEqual(restored.reminders,[]);
    assert.equal(commitmentAt(restored,5,'叶雨'),null);
    assert.equal(commitmentAt(restored,6,npc).status,'open');
});

test('真实手动编辑经公开备份恢复，两位角色仍按各自版本回看、改期和撤回', async () => {
    const g = new Graph();
    g.addCommitment({id:'meet', knowers:[npc,other], content, createdAtMsg:2,
        triggerTime:'明晚', triggerLocation:'渡口', condition:'拿到钥匙'});
    const patch = {triggerTime:'后天晚上', triggerLocation:'书房', content:'后天晚上改在书房。'};
    assert.ok(g.resolveCommitment('meet',{status:'progress',floor:3,knowers:[npc],patch}));
    assert.ok(g.resolveCommitment('meet',{status:'cancelled',floor:6,knowers:[npc]}));
    g.recordCommitmentReminders(7,[{id:'meet',npcId:other,signal:'loc'}]);
    const h = new Graph();
    await importGraphJson(exportGraphJson(g),h);
    const read = (npcId,atFloor=Infinity) => h.listCommitments({npcId,atFloor})[0];
    assert.equal(read(other).status,'open');
    assert.equal(read(other).triggerLocation,'渡口');
    assert.equal(read(npc).status,'cancelled');
    assert.equal(read(npc,3).triggerLocation,'书房');
    h.shiftFloorsAfterDelete(6);
    assert.equal(read(npc).status,'progress');
    assert.equal(read(other).status,'open');
    assert.deepEqual(h.commitments.get('meet').reminders,[{npcId:other,signal:'loc',floor:6}]);
    h.shiftFloorsAfterDelete(3);
    assert.equal(read(npc).triggerTime,'明晚');
    assert.equal(read(npc).content,content);
});
