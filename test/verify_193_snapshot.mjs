import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { floorStamp } from '../backfill.js';
import { finalizeStoryContext } from '../story_context.js';

const cast = ['沈星', '陆离', '林舟', '沈遥'];
const start = '沈星答应明晚在茶楼归还铜钥匙。';
const progress = '沈星正在筹备归还铜钥匙。';
const done = '沈星把铜钥匙交还给林舟。';
const secret = '密室BUTC-773';
const changed = start.replace('茶楼', secret);

function fixture() {
    const graph = new LongTermEpistemicGraph();
    const context = { chatId: 'demo', chat: [] };
    const env = { graph, context, activeChat: context.chatId, enabled: true, access: 'public' };
    const read = (options = {}) => analysisSnapshot(env, {
        chatId: context.chatId, toIndex: context.chat.length - 1, writing: true, ...options
    });
    async function add(content, { isSecret = false, people = cast, mixed = false } = {}) {
        const floor = context.chat.length;
        const message = { name: '旁白', mes: content + (mixed ? '<ta_inner>' + secret + '</ta_inner>' : '') };
        context.chat.push(message);
        const factId = 'claim-' + floor;
        const facts = [{ id: factId, content, isSecret, entities: ['铜钥匙'] }];
        if (mixed) facts.push({ id: 'private-' + floor, content: secret, isSecret: true });
        assert.deepEqual(await graph.ingestEvent({
            event: { id: 'scene-' + floor, messageId: floor, participants: cast, floorStamp: floorStamp(message) },
            facts, epistemicGrants: people.map(npcId => ({ npcId, factId, sourceType: 'WITNESS' }))
        }, { skipEmbedding: true }), []);
        return { factId, floor, knowers: people, source: 'backfill', quote: content };
    }
    const open = (proof, content = proof.quote, id = 'p') => assert.ok(graph.addCommitment({
        ...proof, id, content, triggerLocation: '茶楼', createdAtMsg: proof.floor
    }));
    const update = (proof, status, patch = {}) => assert.ok(graph.resolveCommitment('p', { ...proof, status, patch }));
    return { graph, context, read, add, open, update };
}

test('公开进展不能给原条款解密，缩短读取范围也不改变原始权限', async () => {
    for (const options of [{ isSecret: true }, { people: cast.slice(0, 2) }, {}]) {
        const { read, add, open, update } = fixture();
        open(await add(changed, options));
        update(await add(progress), 'progress');
        for (const fromIndex of [0, 1]) {
            for (const followupsOnly of [false, true]) {
                const snap = read({ fromIndex, followupsOnly });
                assert.equal(JSON.stringify(snap.writer.rows).includes(secret), !options.isSecret && !options.people);
                if (!followupsOnly) assert.equal(snap.writer.rows[0].text, progress);
                if (fromIndex) assert.deepEqual(snap.blockedIndices, []);
            }
        }
    }
});

test('原文改写、撤权及混合楼的无来源条款不能借公开进展发布', async () => {
    for (const mode of ['edit', 'revoke', 'mixed']) {
        const { read, add, open, update, context, graph } = fixture();
        const proof = await add(start, { mixed: mode === 'mixed' });
        open(mode === 'mixed' ? { ...proof, factId: null, source: 'manual' } : proof, changed);
        update(await add(progress), 'partial');
        if (mode === 'edit') context.chat[0].mes = '已改写原楼。';
        if (mode === 'revoke') assert.ok(graph.revokeKnowledge(cast[1], proof.factId));
        assert.deepEqual(read({ followupsOnly: true }).writer.rows, []);
        assert.deepEqual(read({ fromIndex: 1 }).writer.rows.map(r => r.text), [progress]);
    }
});

test('私下修改的地点不能借后续进展、清空字段或存档重载变为公开条款', async () => {
    const { read, add, open, update, graph } = fixture();
    open(await add(start));
    update(await add('改在' + secret + '。', { isSecret: true }), 'open', { triggerLocation: secret });
    update(await add(progress), 'progress');
    assert.ok(graph.listCommitments()[0].content.includes(secret));
    assert.ok(!JSON.stringify(read()).includes(secret));
    update(await add('沈星继续筹备。'), 'partial', { triggerLocation: '' });
    graph.deserialize(graph.serialize());
    assert.deepEqual(read({ followupsOnly: true }).writer.rows, []);
    assert.ok(!JSON.stringify(read()).includes(secret));
    assert.equal(read({ toIndex: 0, followupsOnly: true }).writer.rows[0].text, start);
});

test('同文公开动作同时支持 RUBY 最新动作与约定引用，交接仍准确标为约定', async () => {
    const { read, add, open, graph } = fixture();
    open(await add(start));
    const current = read().writer.rows;
    assert.equal(current.length, 1);
    assert.equal(current[0].kind, 'thread');
    assert.deepEqual(current[0].terms, ['铜钥匙']);
    assert.equal(read({ followupsOnly: true }).writer.rows[0].kind, 'promise');
    await add('沈星坐到窗边。');
    const rows = read().writer.rows;
    assert.deepEqual(rows.map(r => r.kind), ['fact', 'promise']);
    assert.equal(rows[1].text, start);
    assert.deepEqual(rows[1].terms, ['铜钥匙']);
    for (const evidence of [current, rows]) {
        const id = evidence.at(-1).id;
        const data = { messages: [{ role: 'system', content: '<ta_rule_core>正文</ta_rule_core>' },
            { role: 'user', content: '继续。' }] };
        const plan = { budget: 800, items: [{ key: 'threads', value: '沈星可以留意归还铜钥匙的时机。',
            confidence: .9, evidence: [id], sources: ['#1 ' + start], floors: [0] }] };
        assert.match(finalizeStoryContext(data, plan, null, graph, evidence).text, /伏笔与约定/);
    }
});

test('已关闭的约定只退出提醒，保留公开结果及后来重新订立的同文约定', async () => {
    for (const [status, text] of [['fulfilled', done], ['cancelled', '双方取消了约定。'], ['breached', '沈星已经失约。']]) {
        const { read, add, open, update } = fixture();
        open(await add(start));
        update(await add(text), status);
        assert.deepEqual(read({ followupsOnly: true }).writer.rows, []);
        assert.deepEqual(read().writer.rows.map(r => [r.id, r.floor, r.kind, r.text]), [['E1', 1, 'fact', text]]);
        assert.equal(read({ toIndex: 0, followupsOnly: true }).writer.rows[0].text, start);
        open(await add(start), start, 'again');
        assert.deepEqual(read({ followupsOnly: true }).writer.rows.map(r => [r.floor, r.text]), [[2, start]]);
    }
});

test('保留已兑现动作仍要求该动作本身可公开，且单独提醒不能伪装为动作', async () => {
    const { read, add, open, update } = fixture();
    open(await add('沈星点头。'), start);
    assert.deepEqual(read().writer.rows.map(r => r.kind), ['fact', 'promise']);
    update(await add(done, { isSecret: true }), 'fulfilled');
    assert.ok(!JSON.stringify(read()).includes(done));
    assert.equal(read().writer.rows[0].floor, 0);
    assert.deepEqual(read({ followupsOnly: true }).writer.rows, []);
});
