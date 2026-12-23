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

// Exercise production chat handlers and prompt assembly without a model or network.
const source = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const prompts = new Map(), handlers = new Map();
const cfg = {
    enabled: true, speakerMode: 'manual', activeSpeaker: '沈星', realtimeBuildMode: 'inline',
    autoSeedProfileFromLore: false, autoHideCoveredFloors: false
};
const user = mes => ({ is_user: true, name: '玩家', mes });
const ctx = { chatId: 'calendar', name2: '沈星', characters: [{ name: '沈星' }], chat: [user('出发。')] };
const graph = new LongTermEpistemicGraph({ async embedText() { return null; } });
const snapshot = { presetVersion: '1.5.0.9-haro', modules: { timeline: true, haroMemory: true } };
const bridge = { v: 1, presetVersion: '1.5.0.4', getSnapshot: () => snapshot };
let ready, backgroundRequest;
const sandbox = {
    ...backfill, ...ghostHide, ...backendSync, ...provider, ...lore,
    __taBridge__: bridge, console, URL, Map, Set, Object, Array, Promise,
    getContext: () => ctx, extension_settings: { 'st-epistemic-graph-rag': cfg },
    eventSource: { on: (name, fn) => handlers.set(name, fn) },
    event_types: { CHAT_CHANGED: 'chat', MESSAGE_RECEIVED: 'receive' },
    extension_prompt_types: { IN_CHAT: 1 },
    setExtensionPrompt: (key, value) => prompts.set(key, value),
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
        backgroundRequest = request;
        return JSON.stringify({ storyTime: '第3天·初始', facts: [], present: ['沈星'], grants: [] });
    }
};
sandbox.globalThis = sandbox;
Object.assign(sandbox,runtimeModules);
vm.runInNewContext(source, sandbox, { filename: 'index.js' });
await ready;
await handlers.get('chat')();
const turn = async (type = 'normal') => {
    await sandbox.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, type);
    return prompts.get('epistemic_graph_rag_build');
};
const receive = async mes => {
    const floor = ctx.chat.push({ name: '沈星', mes }) - 1;
    await handlers.get('receive')(floor);
    return graph.events.get('evt_msg_' + floor);
};
const staleClock = /第[一二三\d]+天|起始锚点|当前剧情时间基准|剧情时间轴|Always fill concrete|baseline anchor/;
for (const [presetVersion, expected] of [
    ['1.5.0.4', false], ['1.5.0.6', false], ['1.5.0.7', true], ['1.5.0.10-haro', true], ['1.5.1.0', true], ['', false]
]) assert.equal(sandbox.usesTransAmCalendar({ live: true, presetVersion }), expected, presetVersion);
assert.equal(sandbox.usesTransAmCalendar({ live: true, kernel: { version: '5.0.23.6-ta-core.1.5.0.9' } }), true);
assert.equal(sandbox.usesTransAmCalendar({ live: false, presetVersion: '1.5.0.9' }), false);
assert.equal(sandbox.usesTransAmCalendar(), true, 'snapshot overrides stale bridge metadata');
for (const compact of [true, false]) {
    snapshot.modules.haroMemory = compact;
    const rules = await turn();
    assert.equal(rules.includes('HARO TURN CONSTRAINTS'), compact);
    assert.match(rules, /保留原历法/);
    assert.doesNotMatch(rules, staleClock);
}
assert.equal(graph.timeAnchor.currentLabel, '');
assert.equal(await turn('continue'), '');

// Upgrading a day-count chat must preserve the stored legacy record but hide its clock.
snapshot.presetVersion = '1.5.0.4';
assert.match(await turn(), /第1天·初始/);
const delta = data => '<ta_graph_delta>' + JSON.stringify(data) + '</ta_graph_delta>';
const fact = (id, content, storyTime) => ({ id: 'turn_' + id, content, storyTime, entities: ['沈星', '钥匙'] });
const payload = (...facts) => ({ storyTime: '第1天·傍晚', present: ['沈星'], facts,
    grants: facts.map(f => ({ npcId: '沈星', factId: f.id, sourceType: 'ACTOR' })) });
const old = await receive('沈星拿到钥匙。' + delta(payload(fact('key', '沈星拿到钥匙。'))));
assert.equal(old.timestamp, '第1天·傍晚');
ctx.chat.push(user('钥匙在哪里？'));
snapshot.presetVersion = '1.5.0.9';
for (const mode of ['manual', 'scene']) {
    cfg.speakerMode = mode;
    await turn();
    const memory = prompts.get('epistemic_graph_rag');
    assert.match(memory, /沈星拿到钥匙/);
    assert.doesNotMatch(memory, staleClock);
}
cfg.speakerMode = 'manual';
assert.equal(graph.facts.get('turn_key').timestamp, '第1天·傍晚');

const now = '2026/05/03 周日 21:30', past = '2021/03/01 周一 08:00';
const archive = delta(payload(fact('return', '沈星归还钥匙。'), fact('remember', '沈星回想旧事。', past)));
const event = await receive('<ta_zh><ta_time>' + now + '</ta_time>沈星归还钥匙。</ta_zh>' +
    '<ta_source><ta_time>旧译文</ta_time></ta_source><ta_record><ta_time>旧摘要</ta_time></ta_record>' + archive);
assert.equal(event.timestamp, now);
assert.equal(graph.facts.get('turn_return').timestamp, now);
assert.equal(graph.facts.get('turn_remember').timestamp, past);
assert.equal(graph.timeAnchor.currentLabel, now, 'a flashback fact must not reset the scene');
assert.equal(graph.calendarAt(2), '', 'a replacement must not use the discarded reply time');

ctx.chat.push(user('继续。'));
const noTime = await receive('沈星向前走。' + delta({ ...payload(), storyTime: '2029/08/11' }));
assert.equal(graph.normalizeStoryTime(noTime.timestamp), '');
assert.equal(graph.timeAnchor.currentLabel, now);
const fantasy = '星纪三年 霜月初八 21:40';
ctx.chat.push(user('另一段旅程。'));
cfg.summaryApi = { mode: 'profile', profileId: 'fixture' };
cfg.realtimeBuildMode = 'background';
await receive('<ta_zh><ta_time>' + fantasy + '</ta_time>沈星来到群星港。</ta_zh>');
await vm.runInNewContext('jobState.silentExtractChain', sandbox);
assert.ok(backgroundRequest?.prompt.includes(fantasy));
assert.match(backgroundRequest.prompt, /时间不明留空/);
assert.doesNotMatch(backgroundRequest.prompt, staleClock);
assert.equal(graph.timeAnchor.currentLabel, fantasy);
assert.equal(graph.calendarAt(6), now, 'regeneration looks up the last retained scene');
const copy = new LongTermEpistemicGraph();
copy.deserialize(graph.serialize());
assert.equal(copy.timeAnchor.currentLabel, fantasy);
copy.truncateFromFloor(7);
assert.equal(copy.timeAnchor.currentLabel, now);
copy.truncateFromFloor(3);
assert.equal(copy.timeAnchor.currentLabel, old.timestamp);

// A first stamped scene may itself be deleted on regeneration.
const first = new LongTermEpistemicGraph();
first.ensureBaselineTimeAnchor([], true);
await first.ingestEvent({ event: { id: 'first', messageId: 4, timestamp: fantasy, presetCalendar: true }, facts: [], epistemicGrants: [] });
assert.equal(first.timeAnchor.baseLabel, fantasy);
first.truncateFromFloor(4);
assert.equal(first.timeAnchor.currentLabel, '');
assert.equal(first.timeAnchor.baseLabel, '');
assert.equal(backfill.readTransAmCalendar('<ta_time>' + now + '</ta_time><ta_time>第9天</ta_time>'), now);
assert.equal(backfill.readTransAmCalendar('<!--<ta_time>样例</ta_time>--><ta_plan><ta_time>明日</ta_time></ta_plan>'), '');
assert.equal(backfill.readTransAmCalendar('日期为' + fantasy, fantasy), fantasy);

const raw = JSON.stringify({ items: [{ source: 0, storyTime: '第1天·初始', participants: [], facts: [], grants: [] }] });
const batch = [{ key: 'k', stamp: 's', refs: [[1, 's']], text: '出发。' }];
assert.equal(backfill.decodeBatch(raw, batch, { presetCalendar: true, fallbackStoryTime: now })[0].event.timestamp, undefined);
const original = { mes: '<ta_time>' + now + '</ta_time>出发。' };
const sources = backfill.planSources({ chat: [original] }, '', null);
assert.equal(backfill.decodeBatch(raw, sources, { presetCalendar: true, chat: [original] })[0].event.timestamp, now);
assert.equal(backfill.decodeBatch(raw, batch)[0].event.timestamp, '第1天·初始');
assert.doesNotMatch(backfill.calendarExtractionRules, staleClock);
assert.match(backfill.extractionRules, /第1天·初始/);
snapshot.modules.timeline = false;
cfg.realtimeBuildMode = 'inline';
const disabled = await turn();
assert.doesNotMatch(disabled, staleClock);
assert.doesNotMatch(disabled, /<ta_time>/, 'timeline switch off must not ask for tags');
delete sandbox.__taBridge__;
cfg.realtimeBuildMode = 'inline';
assert.match(await turn(), /storyTime 须写含明确天数或日期的时间/, 'standalone rules restored after switching presets');
console.log('[PASS] TRANS-AM calendar, legacy handoff, single/scene prompts, inline + background, flashbacks, backfill and rollback');
