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
import * as story from '../story_context.js';

// Exercise both stages without a browser, preset script, or API request.
const source = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const cfg = {
    enabled: true, speakerMode: 'follow',
    autoSeedProfileFromLore: false, autoHideCoveredFloors: false
};
const ctx = { chatId: 'group', groupId: 'group', name2: '', characters: [], chat: [{ is_user: true, mes: '开始。' }] };
const graph = new LongTermEpistemicGraph();
const handlers = new Map();
let ready;
const sandbox = {
    ...backfill, ...ghostHide, ...backendSync, ...provider, ...lore, ...story,
    __taBridge__: { v: 1, presetVersion: '1.5.0.9', historyFloors: 5,
        modules: { historyWindow: true }, capabilities: { floorAnnotation: true } },
    console, URL, Map, Set, Object, Array, Promise,
    getContext: () => ctx, extension_settings: { 'st-epistemic-graph-rag': cfg },
    eventSource: { on: (name, fn) => handlers.set(name, fn) },
    event_types: { CHAT_CHANGED: 'chat', CHAT_COMPLETION_SETTINGS_READY: 'ready' },
    extension_prompt_types: { IN_CHAT: 1 }, setExtensionPrompt() {},
    jQuery(arg) {
        if (typeof arg === 'function') ready = Promise.resolve().then(arg);
        return { length: 0, on() { return this; }, text() { return this; }, prop() { return false; } };
    },
    getRequestHeaders: () => ({}), saveSettingsDebounced() {}, setTimeout: () => 0,
    GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} },
    EmbeddingService: class {}, LongTermEpistemicGraph: class { constructor() { return graph; } },
    importGraphJsonImpl() {}, exportGraphJsonImpl() {}, mountMemoryWand: () => true,
    refreshMemoryPanel() {}, openMemoryCenter() {},
    document: { getElementById: () => null, querySelector: () => null,
        [Symbol.for('transam.history.window')]: { recentWindowStart: n => Math.floor(Math.max(n - 5, 0) / 5) * 5 } }
};
sandbox.globalThis = sandbox;
Object.assign(sandbox,runtimeModules);
vm.runInNewContext(source, sandbox, { filename: 'index.js' });
await ready;
const send = async (messages, type = 'normal') => {
    const payload = { type, messages };
    await handlers.get('ready')(payload);
    return payload.messages;
};
const core = async () => {
    const copy = ctx.chat.map((m, mes_id) => ({ ...m, mes_id }));
    await sandbox.epistemicGraphInterceptor(copy, 8192, () => {}, 'normal');
    return copy;
};

const part = text => ({ type: 'text', text });
const image = { type: 'image_url', image_url: { url: 'data:,', detail: 'low' } };
const tool = { type: 'tool_use', id: 'use_1', name: 'status', input: { day: 2 } };
const player = { role: 'user', content: [image, part('不能改写玩家的 <ta_record>原文</ta_record>。')] };

ctx.chatId = 'media';
ctx.name2 = '小周';
cfg.speakerMode = 'manual';
cfg.activeSpeaker = '小周';
const prose = '<ta_zh>小周推开窗。</ta_zh>';
const recap = '<ta_record>无人知道北塔楼上另藏珍珠。</ta_record>';
ctx.chat = [{ name: '小周', mes: prose + recap, is_user: false, extra: { images: ['A'] } },
    ...Array.from({ length: 9 }, (_, i) => ({ name: i % 2 ? '小周' : '玩家', is_user: i % 2 === 0, mes: '寒暄' + i }))];
await handlers.get('chat')();
const copy = await core();
const row = copy[0].mes;
assert.equal(row, prose + recap);
const [plain] = await send([{ role: 'assistant', content: row }]);
assert.doesNotMatch(plain.content, /珍珠/);
const split = [part(prose), image, part('<ta_rec'), tool, part(recap.slice(7))];
const original = structuredClone(split);
const [filtered, user] = await send([{ role: 'assistant', content: split, __taRawContentBeforeTransform: row }, player]);
assert.equal(backfill.outgoingText(filtered), plain.content);
assert.doesNotMatch(JSON.stringify(filtered), /珍珠/);
assert.equal(filtered.content[0].text, prose);
assert.equal(filtered.content[1], image);
assert.equal(filtered.content.find(p => p.type === 'tool_use'), tool);
assert.deepEqual(split, original, 'do not modify shared text or attachment objects');
assert.equal(user, player);

// TRANS-AM may mark a compacted player or assistant message after the interceptor.
for (const role of ['assistant', 'user']) {
    const [result] = await send([{ role, __taHistoryCompacted: true, __taFloor: 0, content: [image, part(recap)] }]);
    assert.doesNotMatch(JSON.stringify(result), /珍珠/);
    assert.equal(result.content[0], image);
}
const tools = [{ id: 'call_1', type: 'function', function: { name: 'status', arguments: '{}' } }];
const [untouched] = await send([{role:'assistant', content:[part('左'), image, part('右')], tool_calls:tools}]);
assert.deepEqual(untouched.content, [part('左'), image, part('右')]);
assert.equal(untouched.tool_calls, tools);
const [cleaned] = await send([{ role:'assistant', content:[part('前<ta_user_rec'), image, part('ord>纸条</ta_user_record>后')] }]);
assert.deepEqual(cleaned.content, [part('前'), image, part('后')]);
const [two] = await send([{ role: 'assistant', content: [
    part('左<ta_user_record>甲</ta_user_record>'), image, part('右<ta_user_record>乙</ta_user_record>')
] }]);
assert.deepEqual(two.content, [part('左'), image, part('右')]);

// Active continuation preserves trailing incomplete graph_delta while stripping older complete graph_delta blocks.
const delta = '<ta_graph_delta>{"facts":[]}';
const tail = {role:'assistant', content:[part('末句' + delta)]};
const [old, last] = await send([
    { role:'assistant', content:[part('早先<ta_gra'), image, part('ph_delta>旧图谱</ta_graph_delta>')] }, tail], 'continue');
assert.deepEqual(old.content, [part('早先'), image]);
assert.equal(backfill.outgoingText(last), '末句' + delta);
cfg.enabled = false;
const unchanged = [player];
assert.equal(await send(unchanged), unchanged);
console.log('[PASS] Outbound tag stripping, split text parts, attachments and continuation');
