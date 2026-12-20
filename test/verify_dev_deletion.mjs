import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as backfill from '../backfill.js';
import * as backend from '../backend_sync.js';
import * as ghost from '../ghost_hide.js';
import * as npc from '../npc_repair.js';
import * as provider from '../provider_api.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';

const META = 'ta_big_summary_v1';
const secret = '沈星把金锁藏在井底。';
const direct = '沈星修好了怀表。';
const row = mes => ({ name: '沈星', mes, is_user: false, extra: {} });

// Exercise the normal generation preflight. No TRANS-AM invalidation event
// arrives until the caller explicitly simulates the asynchronous notification.
const entry = new vm.Script(runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, ''),
    { filename: 'index.js' });

async function fixture() {
    const chat = [row('开场。'), row('无关的旧话。'), row(secret), row(direct), { name: '玩家', is_user: true, mes: '金锁和怀表呢？' }];
    const refs = [2, 3].map(i => [i, backfill.floorStamp(chat[i])]);
    const batch = JSON.stringify(refs);
    for (const [i] of refs) {
        chat[i].is_system = true;
        chat[i].extra[META] = { batch, floor: i };
    }
    const book = { entries: [{ content: secret, extra: { [META]: { batch, index: 0, source: refs } } }] };
    const ctx = { chat, name2: '沈星', chatId: 'story', getCurrentChatId: () => 'story', loadWorldInfo: async () => book,
        chatMetadata: { [META]: { ownerChatId: 'story', book: 'summary' } }, saveMetadata: async () => {} };
    let ready;
    const handlers = new Map(), prompts = new Map();
    const noop = () => {};
    const env = vm.createContext({
        ...backfill, ...backend, ...ghost, ...npc, ...provider, LongTermEpistemicGraph, EmbeddingService,
        getContext: () => ctx, console: { log: noop, warn: noop, error: console.error },
        extension_settings: { 'st-epistemic-graph-rag': { enabled: true, speakerMode: 'manual', activeSpeaker: '沈星' } },
        __taBridge__: { v: 1, historyFloors: 5, modules: { historyWindow: true, bigSummary: true } },
        GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} },
        mountMemoryWand: noop, refreshMemoryPanel: noop, ensureDisplayHideRegex: noop,
        document: { getElementById: () => null, querySelector: () => null },
        jQuery(arg) {
            if (typeof arg === 'function') ready = Promise.resolve().then(arg);
            return { length: 0, text() { return this; }, on() { return this; } };
        },
        eventSource: { on: (name, fn) => handlers.set(name, fn) }, event_types: { MESSAGE_DELETED: 'delete' },
        extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt: (key, value) => prompts.set(key, value),
        setTimeout: noop, clearTimeout: noop, URL, structuredClone, Map, Set, Array,
    });
    Object.assign(env,runtimeModules);
    entry.runInContext(env);
    await ready;
    const graph = vm.runInContext('graph', env);
    const plan = () => backfill.planSources(ctx, 'summary', book, true);
    const [unit] = plan();
    const [item] = backfill.decodeBatch(JSON.stringify({ participants: ['沈星'],
        facts: [{ id: 'f', quote: secret, content: secret, isSecret: true }],
        grants: [{ factId: 'f', npcId: '沈星', sourceType: 'ACTOR', quote: secret }] }), [unit]);
    Object.assign(item.event.backfill, { usable: true, archiveComplete: true });
    await graph.ingestEvent(item);
    const factId = item.facts[0].id;
    await graph.ingestEvent({
        event: { id: 'eg-backfill:["chat",3]:0', participants: ['沈星'], messageId: 3, backfill: { refs: [refs[1]], usable: true } },
        facts: [{ id: 'watch', content: direct }],
        epistemicGrants: [{ npcId: '沈星', factId: 'watch', sourceType: 'ACTOR' }],
    });
    graph.coveredFloors.set(3, refs[1][1]);
    const generate = async () => {
        await env.epistemicGraphInterceptor(chat.filter(m => !m.is_system).map(m => ({ ...m })), 8192, noop, 'normal');
        return prompts.get('epistemic_graph_rag') || '';
    };
    return { chat, graph, batch, factId, plan, generate, deleted: () => handlers.get('delete')(chat.length) };
}

for (const silent of [false, true]) {
    test((silent ? 'Silent splice' : 'MESSAGE_DELETED') + ' retires partial summary evidence before the next prompt', async () => {
        const { chat, graph, batch, factId, plan, generate, deleted } = await fixture();
        assert.ok((await generate()).includes(secret));
        graph.recordRecallUsage(4, '沈星', [factId]);
        chat.splice(2, 1);
        if (!silent) await deleted();
        assert.equal(plan().length, 0);
        const prompt = await generate();
        assert.ok(!prompt.includes(secret) && prompt.includes(direct));
        assert.equal(graph.isFactSourceDeleted(graph.facts.get(factId)), true);
        assert.ok(!graph.recallLog.get(3)?.get('沈星')?.has(factId));
        assert.equal(graph.isCoveredFloor(2, chat[2]), true, 'independent raw coverage moved with the surviving row');
        assert.equal(chat[2].is_system, true, 'TRANS-AM retains ownership until it restores the row');
        assert.ok(!(await generate()).includes(secret));
        graph.markTransamBatchInvalidated(batch, [2]);
        const saved = new LongTermEpistemicGraph();
        saved.deserialize(graph.serialize());
        assert.equal(saved.isFactSourceDeleted(saved.facts.get(factId)), true);
        assert.equal(saved.isFactSourceDeleted(saved.facts.get('watch')), false);
    });
}

test('Unrelated deletion preserves the archive and rebases only live positions', async () => {
    const { chat, graph, factId, plan, generate, deleted } = await fixture();
    const stamp = plan()[0].stamp;
    chat.splice(1, 1);
    await deleted();
    assert.equal(plan()[0].stamp, stamp);
    assert.deepEqual(plan()[0].refs.map(([floor]) => floor), [1, 2]);
    assert.equal(graph.isFactSourceDeleted(graph.facts.get(factId)), false);
    assert.ok((await generate()).includes(secret));
});

test('Release respects manual and archive ownership only on the selected swipe', () => {
    const hidden = marker => ({
        is_system: true, extra: { [ghost.GHOST_HIDE_META_KEY]: true }, swipe_id: 1,
        swipe_info: [{ extra: { [META]: { batch: 'inactive' } } }, { extra: marker }],
    });
    const chat = [hidden({}), hidden({ [META]: { batch: 'current' } }), hidden({ transam_summary_hidden: true }),
        hidden({ manual_hidden: true }), hidden({ hidden_by_user: true }), hidden({ manually_hidden: true })];
    assert.deepEqual(ghost.findHaroHiddenBlockingTransAm(chat), [0]);
    assert.deepEqual(ghost.restoreRecentHaroHiddenFloors({ chat }, 0), [0]);
    assert.deepEqual(ghost.restoreGhostHiddenFloors(chat), [1, 2, 3, 4, 5]);
    assert.deepEqual(chat.map(m => m.is_system), [false, true, true, true, true, true]);
    assert.equal(ghost.countGhostHiddenFloors(chat).pluginHidden, 0);
    assert.equal(backfill.rowData(chat[1]).mark.batch, 'current');
});
