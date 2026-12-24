import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createChatSession } from '../turn_lease.js';
import { createEventBus, createSnapshotRegistry } from '../runtime_bus.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { getReadIndex } from '../graph_read_index.js';

test('Tier 3.1: ChatSession -> TurnLease -> FloorSourceLease 级联作废与校验', () => {
    let active = 'chat-A';
    const session = createChatSession('chat-A', {
        epoch: 1,
        isCurrentChat: cid => cid === active
    });
    const turn = session.issueTurn({ generation: 7, floor: 12, swipe: 0, stamp: 's12' });
    const floorLease = turn.deriveFloor();

    assert.equal(session.isValid(), true);
    assert.equal(turn.isValid(), true);
    assert.equal(floorLease.isValid({ floor: 12, swipe: 0, stamp: 's12' }), true);
    assert.equal(floorLease.isValid({ floor: 12, swipe: 1, stamp: 's12' }), false, 'swipe 变更必须判定失效');
    assert.equal(floorLease.isValid({ floor: 12, swipe: 0, stamp: 'edited' }), false, '楼层指纹变更必须判定失效');

    let aborted = false;
    turn.signal?.addEventListener('abort', () => { aborted = true; });
    session.dispose();
    assert.equal(session.disposed, true);
    assert.equal(turn.isValid(), false);
    assert.equal(floorLease.isValid(), false);
    assert.equal(aborted, true, 'dispose ChatSession 必须级联中止所有子 TurnLease 信号');
    assert.throws(() => turn.assert(), err => err.code === 'LEASE_EXPIRED' && err.name === 'AbortError');
});

test('Tier 3.2: EventBus 与 SnapshotContributor 解耦存储层与恢复层', () => {
    const bus = createEventBus();
    const seen = [];
    const off = bus.on('graph:committed', p => seen.push(p));
    bus.on('graph:committed', () => { throw new Error('bad subscriber'); });
    bus.emit('graph:committed', { chatId: 'c1', revision: 2 });
    assert.deepEqual(seen, [{ chatId: 'c1', revision: 2 }], '单个订阅者抛错不得中断其余订阅者');
    off();
    bus.emit('graph:committed', { chatId: 'c1', revision: 3 });
    assert.equal(seen.length, 1);

    const reg = createSnapshotRegistry();
    reg.add('recovery', ({ serialized }) => { serialized._pendingRealtime = [{ floor: 3 }]; });
    const payload = {};
    assert.equal(reg.apply({ serialized: payload }), 1);
    assert.deepEqual(payload._pendingRealtime, [{ floor: 3 }]);
});

test('Tier 3.3: getReadIndex 随 graphVersion 与集合变更自动失效重建', () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    const idxBefore = getReadIndex(g);
    assert.equal(getReadIndex(g), idxBefore, '未变更时复用缓存读索引');

    g.facts.set('tx_f1', { id: 'tx_f1', content: '版本失效测试', messageId: 1 });
    const idxAfterFact = getReadIndex(g);
    assert.notEqual(idxAfterFact, idxBefore, 'facts 变更后读索引必须自动重建');

    g.graphVersion++;
    assert.notEqual(getReadIndex(g), idxAfterFact, 'graphVersion 递增后读索引必须自动重建');
});

test('Tier 3.4: 原生 ESM Host Loader 可直接加载运行时适配器模块（无 VM 源码拼接）', async () => {
    register('./esm_host_loader.mjs', import.meta.url);
    const runtimeStateMod = await import('../runtime_state.js');
    const runtimeConfigMod = await import('../runtime_config.js');
    assert.equal(typeof runtimeStateMod.rotateChatSession, 'function');
    assert.equal(typeof runtimeStateMod.runtimeBus.emit, 'function');
    assert.equal(typeof runtimeConfigMod.getSettings, 'function');
    const sess = runtimeStateMod.rotateChatSession('esm-chat');
    assert.equal(sess.chatId, 'esm-chat');
});
