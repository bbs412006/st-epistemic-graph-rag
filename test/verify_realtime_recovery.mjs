import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as provider from '../provider_api.js';
import * as lore from '../lore_profile_sync.js';

// Use the actual event handlers. A fixed reply can be held until after a deletion or swipe,
// including a provider which ignores cancellation. No network, embeddings or model required.
const source = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const handlers = new Map();
const cfg = { enabled: true, speakerMode: 'manual', activeSpeaker: '沈星', autoSeedProfileFromLore: false, autoHideCoveredFloors: false };
const ctx = { chatId: 'start', name2: '沈星', characters: [{ name: '沈星' }], chat: [], async saveMetadata() {} };
const graph = new LongTermEpistemicGraph({ async embedText() { return null; } });
const bridge = { v: 1, busy: false, presetVersion: '1.5.0.9', modules: { timeline: true, haroMemory: true } };
const requests = [];
let ready, answer;
const sandbox = {
    ...backfill, ...ghostHide, ...backendSync, ...provider, ...lore,
    __taBridge__: bridge, console, URL, Map, Set, Object, Array, Promise, AbortController,
    getContext: () => ctx, extension_settings: { 'st-epistemic-graph-rag': cfg },
    eventSource: { on: (name, fn) => handlers.set(name, fn) },
    event_types: { CHAT_CHANGED: 'chat', MESSAGE_RECEIVED: 'receive', MESSAGE_EDITED: 'edit', MESSAGE_SWIPED: 'swipe', MESSAGE_DELETED: 'delete' },
    extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt() {},
    jQuery(arg) {
        if (typeof arg === 'function') ready = Promise.resolve().then(arg);
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; } };
    },
    getRequestHeaders: () => ({}), saveSettingsDebounced() {}, setTimeout: () => 0,
    GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} },
    EmbeddingService: class {}, LongTermEpistemicGraph: class { constructor() { return graph; } },
    importGraphJsonImpl() {}, exportGraphJsonImpl() {}, mountMemoryWand: () => true,
    refreshMemoryPanel() {}, openMemoryCenter() {}, document: { getElementById: () => null, querySelector: () => null },
    generateSummary: async (_api, request) => {
        requests.push(request);
        return JSON.stringify(await answer(requests.length));
    }
};
sandbox.globalThis = sandbox;
Object.assign(sandbox,runtimeModules);
vm.runInNewContext(source, sandbox, { filename: 'index.js' });
await ready;
const user = (mes = '请收下这枚印章。') => ({ name: '玩家', is_user: true, mes });
const assistant = (mes, swipe_id = 0) => ({ name: '沈星', is_user: false, mes, swipe_id });
const delta = data => '<ta_graph_delta>' + JSON.stringify(data) + '</ta_graph_delta>';
const payload = content => ({ present: ['沈星'], facts: [{ id: 'a', content }], grants: [{ npcId: '沈星', factId: 'a', sourceType: 'ACTOR' }] });
const plain = '沈星收下印章。', alt = '沈星拒绝印章。', firstResult = '首个请求的结果';
const alternate = assistant(alt + delta(payload(alt)), 1);
const empty = { present: ['沈星'], facts: [], grants: [] };
const fresh = async (chatId, rows = [user()]) => {
    cfg.realtimeBuildMode = 'hybrid';
    cfg.summaryApi = { mode: 'profile', profileId: 'fixture' };
    Object.assign(ctx, { chatId, chat: rows, chatMetadata: {} });
    bridge.busy = false;
    answer = () => payload(plain);
    requests.length = 0;
    await handlers.get('chat')();
};
const deliver = async (row, floor = 1, op = 'receive') => {
    ctx.chat[floor] = row;
    await handlers.get(op)(floor);
};
const remove = async floor => {
    ctx.chat.splice(floor, 1);
    await handlers.get('delete')(floor);
};
const drain = () => vm.runInNewContext('jobState.silentExtractChain', sandbox);
const facts = () => [...graph.facts.values()].map(f => f.content);
const event = () => [...graph.events.values()][0];
const hold = () => {
    let release;
    const held = new Promise(resolve => { release = () => resolve(payload(firstResult)); });
    answer = n => n === 1 ? held : payload(plain);
    return release;
};

// A surviving reply and its user move together. The old result cannot commit to the old slot.
for (const busy of [false, true]) {
    await fresh('shift-' + busy, [user('早先的发言'), user()]);
    bridge.busy = busy;
    const release = busy ? null : hold();
    await deliver(assistant(plain), 2);
    assert.equal(requests.length, busy ? 0 : 1);
    await remove(0);
    if (busy) {
        await drain();
        bridge.busy = false;
        sandbox.drainDeferredSilentJobs();
    } else release();
    await drain();
    assert.deepEqual(facts(), [plain]);
    assert.equal(requests.length, busy ? 1 : 2);
    assert.equal(event().messageId, 1);
    assert.equal(event().userStamp, backfill.floorStamp(ctx.chat[0]));
    assert.deepEqual([...graph.coveredFloors.keys()].sort(), [0, 1]);
}

await fresh('stable');
const stable = hold();
await deliver(assistant(plain));
await deliver(alternate, 2);
await remove(2);
stable();
await drain();
assert.equal(requests.length, 1, 'unrelated deletion must not repeat a valid request');
assert.deepEqual(facts(), [firstResult], 'the original request remains valid when its source and position are unchanged');

await fresh('changed-user');
const changed = hold();
await deliver(assistant(plain));
await remove(0);
changed();
await drain();
assert.deepEqual(facts(), [plain]);
assert.equal(requests.length, 2);
assert.doesNotMatch(requests[1].prompt, /请收下/);
assert.equal(event().userStamp, null);

await fresh('regenerate');
const removed = hold();
await deliver(assistant(plain));
await remove(1);
await deliver(alternate);
removed();
await drain();
assert.deepEqual(facts(), [alt]);
assert.equal(event().swipe, 1);

for (const busy of [false, true]) {
    await fresh('swipe-' + busy);
    bridge.busy = busy;
    const release = busy ? null : hold();
    await deliver(assistant(plain));
    await deliver(alternate, 1, 'swipe');
    assert.deepEqual(facts(), [alt]);
    bridge.busy = false;
    await deliver(assistant(plain), 1, 'swipe');
    release?.();
    await drain();
    assert.deepEqual(facts(), [plain]);
    assert.equal(requests.length, busy ? 1 : 2);
    assert.equal(graph.isCoveredFloor(1, ctx.chat[1]), true);
    await deliver(alternate, 1, 'swipe');
    assert.deepEqual(facts(), [alt]);
    assert.equal(graph.isCoveredFloor(1, ctx.chat[1]), true);
    const replacement = '沈星将印章还给玩家。';
    await deliver(assistant(replacement + delta(payload(replacement))), 1, 'swipe');
    assert.deepEqual(facts(), [replacement], 'the same swipe id may contain a different answer');
}

for (const partial of [empty, { present: ['沈星'] }, { facts: [{ id: 'a', text: plain }] }]) {
    await fresh('no-api-' + JSON.stringify(partial));
    cfg.summaryApi = { mode: 'tavern' };
    await deliver(assistant(plain + delta(partial)));
    await drain();
    assert.equal(requests.length, 0);
    assert.equal(event().coverageComplete, false);
    assert.equal(graph.coveredFloors.size, 0);
    assert.deepEqual(facts(), []);
    await fresh('supplement-' + JSON.stringify(partial));
    const row = assistant(plain + delta(partial));
    await deliver(row);
    await drain();
    await deliver(row);
    await drain();
    assert.equal(requests.length, 1);
    assert.deepEqual(facts(), [plain]);
    assert.equal(event().coverageComplete, true);
}

await fresh('empty-supplement');
answer = () => ({ facts: [], grants: [] });
await deliver(assistant(plain + delta({ ...empty, userPresent: ['沈星'] })));
await drain();
assert.equal(requests.length, 1);
assert.equal(graph.coveredFloors.size, 0);
assert.equal(graph.messagePresence.get(1).has('沈星'), true);
assert.deepEqual([...event().userMsgPresent], ['沈星']);

await fresh('segmented');
answer = n => n === 1 ? {facts:[],grants:[]} : payload(plain);
await deliver(assistant('开场。'.repeat(1500) + plain));
await drain();
assert.equal(requests.length, 2);
assert.doesNotMatch(requests[0].prompt, /收下印章/);
assert.match(requests[1].prompt, /收下印章/);
assert.deepEqual(facts(), [plain]);
assert.equal(event().coverageComplete, true);
assert.equal(graph.coveredFloors.has(1), true);
assert.equal(graph.coveredFloors.has(0), true);

// Read only a verified automatic archive, including a selected swipe's reversible fold.
const compact = '<ta_record>【历史摘要】收下。</ta_record>';
const original = plain + delta(payload(plain));
for (const hidden of ['auto', 'manual', 'mixed', 'unmarked']) {
    await fresh('archived-' + hidden);
    const extra = { transam_history_window: { compact, original } };
    if (hidden === 'auto' || hidden === 'mixed') extra.ta_big_summary_v1 = { batch: 'b1' };
    if (hidden === 'manual' || hidden === 'mixed') extra.hidden_by_user = true;
    await deliver({ ...assistant(compact, 1), swipe_info: [{}, { extra }], is_system: true });
    await drain();
    assert.deepEqual(facts(), hidden === 'auto' ? [plain] : []);
    assert.equal(requests.length, 0);
}
await fresh('fold-edit');
const foldResult = hold();
await deliver(assistant(plain));
const folded = { ...assistant(compact), is_system: true,
    extra: { transam_summary_hidden: true, transam_history_window: { compact, original: plain } } };
await deliver(folded, 1, 'edit');
foldResult();
await drain();
await deliver(folded, 1, 'edit');
assert.equal(requests.length, 1);
assert.deepEqual(facts(), [firstResult]);

await fresh('archived-no-delta');
await deliver({ ...assistant(plain), is_system: true, extra: { epistemic_graph_hidden: true } });
await drain();
assert.equal(requests.length, 0, 'never send an already hidden reply to a provider');
for (const manual of [false, true]) {
    await fresh('hidden-in-flight-' + manual);
    const release = hold();
    await deliver(assistant(plain));
    Object.assign(ctx.chat[1], { is_system: true, extra: { transam_summary_hidden: true, manual_hidden: manual } });
    release();
    await drain();
    assert.equal(requests.length, 1);
    assert.deepEqual(facts(), manual ? [] : [firstResult]);
}

await fresh('hidden-player', [{ ...user('不可发送的隐藏发言'), is_system: true }]);
await deliver(assistant(plain));
await drain();
assert.equal(requests.length, 1);
assert.doesNotMatch(requests[0].prompt, /不可发送的隐藏发言/);
assert.equal(graph.coveredFloors.has(0), false);

await fresh('new-player-branch');
const player = hold();
await deliver(assistant(plain));
ctx.chat[0].swipe_id = 1;
player();
await drain();
assert.deepEqual(facts(), [], 'prior user swipe changed while waiting');

await fresh('other-chat');
const paused = hold();
await deliver(assistant(plain));
await fresh('other-chat-new', [user(), assistant(plain)]);
paused();
await drain();
assert.deepEqual(facts(), [], 'never transfer an in-flight reply to another chat');

console.log('[PASS] realtime recovery across deletion, regeneration, deferred extraction, swipe restoration and partial deltas');
