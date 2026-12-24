import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { GraphStorage } from '../db_store.js';

test('Tier 4B.1: LongTermEpistemicGraph 脏实体追踪器跟随 touch/transact 记录并在 deserialize 后清空', () => {
    const graph = new LongTermEpistemicGraph(null);
    assert.equal(graph._dirtyDelta.hasDirty(), false);

    graph.transact(tx => {
        graph.ensureNpc('苏晴', { floor: 1 });
        tx.mark('npcs', '苏晴');
        tx.mark('facts', 'f_1');
    });

    const snap = graph.getDirtyDelta();
    assert.equal(snap.full, false);
    assert.deepEqual(snap.npcs, ['苏晴']);
    assert.deepEqual(snap.facts, ['f_1']);
    assert.equal(graph._dirtyDelta.count(), 2);

    const drained = graph.drainDirtyDelta();
    assert.deepEqual(drained.npcs, ['苏晴']);
    assert.equal(graph._dirtyDelta.hasDirty(), false);

    graph.touch();
    assert.equal(graph._dirtyDelta.isFull(), true);

    graph.deserialize(graph.serialize());
    assert.equal(graph._dirtyDelta.hasDirty(), false);
    assert.equal(graph._dirtyDelta.isFull(), false);
});

test('Tier 4B.2: db_store 增量帧追加、读取、原子压实与删聊清理闭环', async () => {
    const storage = new GraphStorage();
    const chatId = 'chat-delta-test';
    const uid = 'uid-delta-1';

    const baseGraph = { facts: [], npcs: [], _syncMeta: { uid, revision: 1 } };
    assert.equal(await storage.saveGraphWithUid(chatId, uid, baseGraph), true);

    const r1 = await storage.appendGraphDelta(chatId, uid, { facts: ['f1'], seq: 1 }, { compactAfter: 3 });
    const r2 = await storage.appendGraphDelta(chatId, uid, { facts: ['f2'], seq: 2 }, { compactAfter: 3 });
    const r3 = await storage.appendGraphDelta(chatId, uid, { npcs: ['苏晴'], seq: 3 }, { compactAfter: 3 });

    assert.equal(r1.ok, true);
    assert.equal(r1.seq, 1);
    assert.equal(r1.needsCompaction, false);
    assert.equal(r3.seq, 3);
    assert.equal(r3.pendingCount, 3);
    assert.equal(r3.needsCompaction, true);

    const deltas = await storage.readGraphDeltas(uid);
    assert.equal(deltas.length, 3);
    assert.deepEqual(deltas.map(d => d.seq), [1, 2, 3]);
    assert.deepEqual(deltas[2].delta.npcs, ['苏晴']);

    // 原子压实：写入完整快照并清空增量帧
    const compactedGraph = { facts: [{ id: 'f1' }, { id: 'f2' }], npcs: [{ id: '苏晴' }], _syncMeta: { uid, revision: 2 } };
    assert.equal(await storage.compactGraphDeltas(chatId, uid, compactedGraph), true);
    assert.equal((await storage.readGraphDeltas(uid)).length, 0);

    const reloaded = await storage.loadGraphByMeta(chatId, { uid });
    assert.equal(reloaded?.graph?.facts?.length, 2);

    // 删聊时同步清理残余增量帧
    await storage.appendGraphDelta(chatId, uid, { facts: ['f3'] });
    assert.equal((await storage.readGraphDeltas(uid)).length, 1);
    assert.equal(await storage.deleteGraph(chatId), true);
    assert.equal((await storage.readGraphDeltas(uid)).length, 0);
});

test('Tier 4B.3: memory_panel 动作路由注册表、切片刷新与 IME 保护契约', () => {
    const src = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
    assert.ok(src.includes('const PANEL_ACTION_REGISTRY = new Map()'));
    assert.ok(src.includes('function resolvePanelActionHandler(action)'));
    assert.ok(src.includes('export function refreshMemoryPanel(slice = \'all\')'));
    assert.ok(src.includes('function isPanelInputProtected(panel, slice)'));
    assert.ok(src.includes("panel.addEventListener('compositionstart'"));
    assert.ok(src.includes("panel.addEventListener('compositionend'"));

    // 确认 handleClick 已大幅瘦身（不再是 1,492 行巨型函数）
    const hcStart = src.indexOf('async function handleClick(event)');
    const bindStart = src.indexOf('function bindPanel()', hcStart);
    assert.ok(hcStart > 0 && bindStart > hcStart);
    const hcLines = src.slice(hcStart, bindStart).split(/\r?\n/).length;
    assert.ok(hcLines < 90, `handleClick 应保持在 90 行以内，当前为 ${hcLines} 行`);

    // 确认面板模板中的关键 data-action 都在注册表或前缀路由中覆盖
    const actionsInHtml = new Set();
    for (const m of src.matchAll(/data-action="([A-Za-z0-9_-]+)"/g)) {
        actionsInHtml.add(m[1]);
    }
    const registered = new Set(['dismissNotice']);
    const groupsBlock = src.slice(src.indexOf('const PANEL_ACTION_GROUPS = ['), src.indexOf('const PANEL_ACTION_REGISTRY = new Map()'));
    for (const m of groupsBlock.matchAll(/'([A-Za-z0-9_-]+)'/g)) {
        registered.add(m[1]);
    }
    const uncovered = [...actionsInHtml].filter(a => !registered.has(a) && !a.startsWith('matrix') && !a.startsWith('provider-'));
    assert.deepEqual(uncovered, [], `存在未注册到 PANEL_ACTION_REGISTRY 的静态 data-action: ${uncovered.join(', ')}`);
});
