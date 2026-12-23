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

// Recreate the extension on every reload. Only chat data and serialized snapshots survive.
const source = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const db = new Map();
const settings = { enabled: true, autoSeedProfileFromLore: false, autoHideCoveredFloors: false,
    realtimeBuildMode: 'hybrid', summaryApi: { mode: 'profile', profileId: 'test' } };
const requests = [];
let ctx, app, answer;
const user = mes => ({ is_user: true, mes, name: '玩家' });
const ai = (mes, swipe_id = 0) => ({ is_user: false, mes, swipe_id, name: '沈星' });
const payload = (content, npcId = '沈星') => ({
    present: [npcId], facts: [{ id: 'a', content }],
    grants: [{ factId: 'a', npcId, sourceType: 'ACTOR' }]
});
const delta = (content, npc) => '<ta_graph_delta>' + JSON.stringify(payload(content, npc)) + '</ta_graph_delta>';
const body = text => '<ta_zh>' + text + '</ta_zh>';
const blue = '沈星把蓝钥匙放在窗边。', red = '沈星把红钥匙扔进河里。', clue = '陆离看见窗下的符号。';
// The replacement must carry information so the test still distinguishes a
// correctly replayed branch from a lost fact after routine filtering.
const code = '暗号是白桦七号。', nod = '沈星点头同意走北门。';
const chat = (chatId, rows) => ({ chatId, chat: rows, chatMetadata: {}, name2: '沈星', characters: [{ name: '沈星' }], async saveMetadata() {} });

async function boot() {
    const graph = new LongTermEpistemicGraph({ enabled: false });
    const handlers = new Map();
    let ready;
    const env = {
        ...backfill, ...ghostHide, ...backendSync, ...provider, ...lore,
        __taBridge__: { v: 1, presetVersion: '1.5.0.9', modules: { timeline: true, haroMemory: true } },
        console: { ...console, log() {}, debug() {} }, URL, Map, Set, Object, Array, Promise, AbortController,
        getContext: () => ctx, extension_settings: { 'st-epistemic-graph-rag': settings },
        eventSource: { on: (name, fn) => handlers.set(name, fn) },
        event_types: { CHAT_CHANGED: 'chat', MESSAGE_RECEIVED: 'rx', MESSAGE_EDITED: 'edit', MESSAGE_SWIPED: 'swipe', MESSAGE_DELETED: 'del' },
        extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt() {},
        jQuery(arg) {
            if (typeof arg === 'function') ready = Promise.resolve().then(arg);
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; } };
        },
        getRequestHeaders: () => ({}), saveSettingsDebounced() {}, setTimeout: () => 0,
        GraphStorage: class {
            async loadGraphByMeta(id) { return structuredClone(db.get(id)); }
            async saveGraphWithUid(id, uid, graph) { db.set(id, structuredClone({ uid, graph })); }
        },
        EmbeddingService: class {}, LongTermEpistemicGraph: class { constructor() { return graph; } },
        importGraphJsonImpl() {}, exportGraphJsonImpl() {}, mountMemoryWand: () => true,
        refreshMemoryPanel() {}, openMemoryCenter() {}, document: { getElementById: () => null, querySelector: () => null },
        generateSummary: async (_api, request) => {
            requests.push({ chat: ctx.chatId, prompt: request.prompt });
            return JSON.stringify(await answer());
        },
    };
    env.globalThis = env;
    Object.assign(env,runtimeModules);
    vm.runInNewContext(source, env, { filename: 'index.js' });
    await ready;
    app = { graph, fire: (event, floor) => handlers.get(event)(floor), drain: () => vm.runInNewContext('jobState.silentExtractChain', env) };
}
async function open(name, rows) {
    ctx = chat(name, rows);
    requests.length = 0;
    if (!app) await boot();
    else await app.fire('chat');
}
async function reload() {
    ctx.chat = structuredClone(ctx.chat);
    ctx.chatMetadata = structuredClone(ctx.chatMetadata);
    await boot();
    await app.drain();
}
async function deliver(msg, event = 'rx', floor = 1) {
    ctx.chat[floor] = msg;
    await app.fire(event, floor);
}
const facts = () => [...app.graph.facts.values()].map(f => f.content);
const known = name => [...(app.graph.knowledgeEdges.get(name)?.keys() || [])].map(id => app.graph.facts.get(id)?.content);
const complete = () => backfill.effectiveRealtimeFloors(app.graph, ctx.chat).has(1);

await open('continue', [user('走。')]);
const first = body(blue) + delta(blue);
const second = body(clue) + delta(clue, '陆离');
await deliver(ai(first));
await deliver(ai(first + second));
await deliver(ai(first + second + '<ta_resolve>[]</ta_resolve>'));
assert.deepEqual(facts(), [blue, clue]);
assert.deepEqual(known('陆离'), [clue]);
assert.deepEqual(known('沈星'), [blue], 'local ID reuse must not change the first grant');
assert.ok(complete());
assert.equal(requests.length, 0);
await reload();
assert.deepEqual(facts(), [blue, clue]);

await open('append', [user('继续。')]);
await deliver(ai(first));
settings.realtimeBuildMode = 'inline';
await deliver(ai(first + body(clue)));
assert.deepEqual(facts(), [blue]);
assert.ok(!complete(), 'an unprocessed continuation must remain eligible for gap repair');
settings.realtimeBuildMode = 'hybrid';
answer = () => payload(clue, '陆离');
await deliver(ai(first + body(clue)));
await app.drain();
assert.equal(requests.length, 1);
assert.ok(requests[0].prompt.includes(blue) && requests[0].prompt.includes(clue));
assert.deepEqual(facts(), [blue, clue], 'a partial provider answer supplements the first segment');
assert.deepEqual(known('沈星'), [blue]);
assert.deepEqual(known('陆离'), [clue]);
assert.ok(complete());

await open('stale-inline', [user('怎么处理？')]);
await deliver(ai(first));
settings.realtimeBuildMode = 'inline';
const stale = ai(body(red) + delta(blue));
await deliver(stale, 'edit');
assert.deepEqual(facts(), []);
assert.ok(!complete());
await reload();
await deliver(stale);
assert.deepEqual(facts(), [], 'reject a replay of the exact stale delta after reload');
assert.equal(requests.length, 0);
settings.realtimeBuildMode = 'hybrid';
answer = () => payload(red);
await deliver(stale);
await app.drain();
assert.deepEqual(facts(), [red]);
assert.ok(!requests[0].prompt.includes(blue));
ctx.chat[1] = ai(body(clue) + delta(clue, '陆离'), 1);
await reload();
assert.deepEqual(facts(), [clue], 'a same-length replacement must use the selected reply');

for (const mode of ['rx', 'swipe']) {
    await open('stale-via-' + mode, [user('怎么处理？')]);
    settings.realtimeBuildMode = 'inline';
    await deliver(ai(first));
    await deliver(mode === 'rx' ? ai(body(red) + '<ta_graph_delta>{bad}') : stale, mode);
    assert.deepEqual(facts(), [], mode + ' must not retain facts of the replaced source');
    assert.ok(!complete());
}

await open('stale-continue', [user('怎么处理？')]);
settings.realtimeBuildMode = 'inline';
await deliver(ai(first));
await deliver(stale, 'edit');
const backup = backendSync.stripEmbeddingsFromSerialized(db.get(ctx.chatId).graph);
assert.ok(backup._staleInline?.length);
assert.ok(!('_pendingRealtime' in backup), 'a second device must not inherit provider work');
await deliver(ai(stale.mes + second));
assert.deepEqual(facts(), [clue], 'a fresh second segment must not revive a stale first one');
assert.ok(!complete(), 'the edited first segment remains unextracted');
settings.realtimeBuildMode = 'hybrid';
answer = () => payload(red);
await deliver(ai(stale.mes + second));
await app.drain();
assert.ok(!facts().includes(blue) && facts().includes(red) && facts().includes(clue));
assert.ok(complete());

for (const mode of ['edit', 'delete', 'edit-reload', 'delete-reload']) {
    await open(mode, [user(code)]);
    await deliver(ai(body(nod) + delta(code)));
    assert.deepEqual(facts(), [code]);
    answer = () => payload(nod);
    if (mode.startsWith('edit')) ctx.chat[0] = user('先别说。');
    else ctx.chat.shift();
    if (mode.endsWith('reload')) await reload();
    else await app.fire(mode === 'edit' ? 'edit' : 'del', 0);
    await app.drain();
    assert.equal(requests.length, 1, mode);
    assert.ok(!requests[0].prompt.includes(code), mode);
    assert.deepEqual(facts(), [nod], mode);
    await reload();
    assert.deepEqual(facts(), [nod]);
    assert.equal(requests.length, 1, 'a completed background request must not run twice');
}

for (const mode of ['reload', 'switch', 'edit']) {
    await open('interrupted-' + mode, [user(code)]);
    let release;
    answer = () => new Promise(resolve => { release = resolve; });
    await deliver(ai(body(nod)));
    assert.equal(requests.length, 1);
    const pending = db.get(ctx.chatId).graph._pendingRealtime;
    assert.equal(pending.length, 1);
    assert.ok(!JSON.stringify(pending).includes(code));
    answer = () => payload(nod);
    if (mode === 'switch') {
        const original = ctx;
        ctx = chat('elsewhere', []);
        await app.fire('chat');
        assert.deepEqual(facts(), []);
        ctx = original;
        await app.fire('chat');
    } else if (mode === 'reload') await reload();
    else await deliver(user('没说暗号。'), 'edit', 0);
    await app.drain();
    assert.deepEqual(facts(), [nod]);
    assert.equal(requests.length, 2, mode);
    assert.ok(requests.every(item => item.chat === ctx.chatId));
    if (mode === 'edit') assert.ok(!requests[1].prompt.includes(code));
    if (mode !== 'reload') release(payload(code)); // retired browser VMs never finish
    await app.drain();
    await reload();
    assert.deepEqual(facts(), [nod]);
    assert.equal(requests.length, 2);
}
console.log('[PASS] revise turns, stale inline replay, player edits/deletions, segment ID scope and interrupt recovery');
