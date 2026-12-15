import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { finalizeStoryContext } from '../story_context.js';
import { mountRubyWriting } from '../tools/transam_ruby.mjs';

class Element extends EventEmitter {
    classList = { add() {}, remove() {} };
    dataset = {};
    controls = new Map();
    addEventListener(...args) { this.on(...args); }
    removeEventListener(...args) { this.off(...args); }
    append(el) { this.last = el; }
    setAttribute() {}
    remove() { this.removed = true; }
    querySelector(selector) {
        const name = selector.match(/data-rb="(.+)"/)[1];
        if (!this.controls.has(name)) this.controls.set(name, {});
        return this.controls.get(name);
    }
}

const host = new Element(), tabList = new Element(), scrollBody = new Element();
const tabButtons = [];
const events = new EventEmitter();
const ctx = {
    eventTypes: new Proxy({}, { get: (_, key) => key }), eventSource: events,
    chat: [], chatMetadata: {}, chatId: 'a', getCurrentChatId: () => ctx.chatId,
};
const ticks = new Set();
const storage = new Map();
Object.assign(host, {
    SillyTavern: { getContext: () => ctx },
    sessionStorage: { getItem: k => storage.get(k), setItem: (k, value) => storage.set(k, value) },
    setTimeout(fn) { ticks.add(fn); return fn; }, clearTimeout(fn) { ticks.delete(fn); },
});
let active = 'quick', called = 0, opened = false, valid = true, manualOnly = false, error = '';
const api = {
    version: 1, protocol: 2, activeOutputs: entries => entries,
    status: () => ({ chatId: ctx.chatId, manualOnly, error }),
    async analyze({ automatic, protocol }) {
        assert.equal(protocol, 2);
        const support = Object.fromEntries(['character','relationship','plot','threads'].map((key, idx) =>
            [key, { evidence: ['E1'], floors: [3], confidence: key === 'threads' ? 1 : .8 - idx * .05 }]));
        called++;
        return { chatId: ctx.chatId, through: 3, support, rejected: [], isCurrent: () => valid,
            notes: { character: '甲'.repeat(300), relationship: '乙'.repeat(300),
                plot: '看站台', threads: automatic ? '更新后的约定' : '旧约定' } };
    },
};
let policy = { auto: true, pace: 'high' };
let delay = false, finish;
host.__haroMemory__ = { stageWriting(data, job) {
    finish = () => {
        const trace = finalizeStoryContext(data, job.resolve(), '');
        if (trace) job.report(trace);
    };
    if (!delay) finish();
    return true;
} };
const feature = mountRubyWriting({
    controls: () => policy,
    host, doc: { createElement: () => new Element() }, ctx, tabList, tabButtons, scrollBody,
    selectTab(value) { active = value; feature.select(value); }, activeTab: () => active, closePanel() {},
    scope: () => ctx.chatId, busy: () => false, skip: d => !!d.summary, estimate: s => s.length,
});
assert.equal(feature.available(), false);
assert.deepEqual(events.eventNames(), []);
host.__rubyHaro__ = { openSettings() { opened = true; } };
host.emit('ruby:haro-status');
assert.equal(tabButtons.length, 0, 'legacy RUBY needs no controls or listeners');
host.__rubyHaro__.writing = api;
host.emit('ruby:haro-status');
host.emit('ruby:haro-status');
assert.equal(tabButtons.length, 1);
tabList.last.onclick();
const page = scrollBody.last, get = key => page.controls.get(key);
const change = (key, value) => {
    get(key)[typeof value === 'boolean' ? 'checked' : 'value'] = value;
    page.emit('change');
};
get('open').onclick();
assert.ok(opened && !page.hidden);
const start = (type = 'normal', dry = false) => events.emit('GENERATION_STARTED', type, {}, dry);
const request = (type = 'normal', content = '<ta_rule_haro_memory>', options = {}) => {
    const d = { type, messages: [{ role: 'system', content }, { role: 'user', content: '玩家行动' }], ...options };
    events.emit('CHAT_COMPLETION_SETTINGS_READY', d);
    return d;
};
function nextReply() {
    start();
    request();
    const id = ctx.chat.push({ mes: '收到回信' }) - 1;
    for (let i = 0; i < 2; i++) events.emit('MESSAGE_RECEIVED', id, 'normal');
    events.emit('GENERATION_ENDED');
}
nextReply();
assert.equal(ticks.size, 0);
assert.equal(called, 0);
get('run').onclick();
await Promise.resolve();
assert.match(get('preview').textContent, /旧约定/);
start();
assert.equal(request().messages.length, 2, 'preview only by default');
change('plot', false);
change('budget', '400');
change('use', true);
assert.equal(request('quiet').messages.length, 2);
assert.equal(request('normal', 'another preset').messages.length, 2);
assert.equal(request('normal', undefined, { summary: true }).messages.length, 2);
assert.equal(request('normal', undefined, { dryRun: true }).messages.length, 2);
for (const type of ['quiet', 'impersonate']) {
    start(type);
    assert.equal(request(type).messages.length, 2);
}
for (const type of ['normal', 'continue']) {
    start(type);
    const d = request(type);
    events.emit('CHAT_COMPLETION_SETTINGS_READY', d);
    assert.equal(d.messages.length, 4);
    const text = d.messages[2].content.split('\n').slice(1,-1).join('\n');
    assert.match(get('preview').textContent, /依据 #3/);
    assert.match(get('trace').textContent, /上|历史|三红摘要/);
    assert.match(d.messages[1].content, /代写范围只按三红授权/);
    assert.ok(text.includes('旧约定') && !text.includes('乙'));
    assert.ok(text.length <= 400);
    assert.doesNotMatch(text, /看站台/);
    assert.equal(d.messages[1].role, 'system');
    assert.equal(d.messages[2].role, 'user');
    assert.equal(d.messages[2].content, '[TA_RUBY_WRITING]\n' + text + '\n[/TA_RUBY_WRITING]');
    assert.equal(d.messages.at(-1).content, '玩家行动');
    events.emit('GENERATION_ENDED');
}
for (const type of ['swipe', 'regenerate']) {
    get('run').onclick();
    await Promise.resolve();
    assert.match(get('preview').textContent, /旧约定/);
    start(type);
    assert.equal(request(type).messages.length, 2, 'the dismissed branch cannot guide its own replacement');
    events.emit('GENERATION_ENDED');
}
get('run').onclick();
await Promise.resolve();
assert.equal(request().messages.length, 2);
change('budget','1200');
policy = { guard: true, auto: true, pace: 'low' };
change('plot', true);
start();
events.emit('WORLD_INFO_ACTIVATED', [{ key: '其他', text: '她的旧约定还在' }]);
const limited = request();
assert.match(limited.messages[1].content, /三红玩家保护/);
assert.doesNotMatch(limited.messages[2].content, /旧约定|看站台/);
assert.match(get('trace').textContent, /世界书/);
assert.match(get('trace').textContent, /节奏/);
policy = { auto: true, pace: 'medium' };
start();
change('budget','1200');
assert.match(request().messages[2].content, /看站台/);
change('every', '3');
const beforeThree = called;
nextReply();
nextReply();
assert.equal(ticks.size, 0);
nextReply();
assert.equal(ticks.size, 1);
for (const tick of ticks) { ticks.delete(tick); tick(); }
await Promise.resolve();
assert.equal(called, beforeThree+1);
assert.match(get('preview').textContent, /更新后的约定/);
change('every', '1');
// Reused numeric floor and swipe ID, but a different reply object. Each
// nextReply emits the event twice. There must be exactly one analysis per reply.
nextReply();
assert.equal(ticks.size, 1);
for (const tick of ticks) { ticks.delete(tick); tick(); }
await Promise.resolve();
const beforeReuse = called;
ctx.chat.pop(); // no MESSAGE_DELETED
nextReply();
assert.equal(ticks.size, 1);
for (const tick of ticks) { ticks.delete(tick); tick(); }
await Promise.resolve();
assert.equal(called, beforeReuse+1);
// ST first deletes its temporary tool message, then starts the actual reply.
// A stream may announce the end before delivery of the final message.
ctx.chatCompletionSettings = { stream_openai: true };
const drawAndWrite = (type = 'normal') => {
    start(type);
    if (type === 'normal') ctx.chat.push({ mes: '继续', is_user: true });
    request(type);
    ctx.chat.push({ mes: '' });
    events.emit('MESSAGE_RECEIVED', ctx.chat.length - 1, type);
    ctx.chat.pop();
    events.emit('MESSAGE_DELETED', ctx.chat.length);
    start();
    request('normal', undefined, { messages: [
        {role:'system', content:'<ta_rule_haro_memory>'},
        {role:'assistant', tool_calls:[{id:'roll', function:{name:'transam_decide'}}]},
        {role:'tool', tool_call_id:'roll', content:'{}'},
    ] });
    const id = ctx.chat.push({ mes: '渡船靠岸。' }) - 1;
    events.emit('GENERATION_ENDED', ctx.chat.length);
    events.emit('MESSAGE_RECEIVED', id, 'normal');
    events.emit('MESSAGE_RECEIVED', id, 'normal');
};
change('branches', false);
drawAndWrite('regenerate');
assert.equal(ticks.size, 0, 'a nested normal request obeys disabled branch refresh');
assert.match(get('notice').textContent, /待手动分析/);
change('branches', true);
drawAndWrite('regenerate');
assert.equal(ticks.size, 1, 'a nested draw schedules the selected replacement');
drawAndWrite('swipe');
assert.equal(ticks.size, 1, 'rapid branch changes debounce into a single request');
for (const tick of [...ticks]) { ticks.delete(tick); tick(); }
await Promise.resolve();
assert.equal(called, beforeReuse+2);
change('every', '3');
drawAndWrite();
drawAndWrite();
assert.equal(ticks.size, 0);
drawAndWrite();
assert.equal(ticks.size, 1, 'three streamed replies with draws trigger exactly one analysis');
for (const tick of ticks) { ticks.delete(tick); tick(); }
await Promise.resolve();
assert.equal(called, beforeReuse+3);
change('every', '1');
start();
request();
const endedId = ctx.chat.push({ mes: '被替换的正文' }) - 1;
events.emit('GENERATION_ENDED', ctx.chat.length);
ctx.chat[endedId] = { mes: '其他消息' };
events.emit('MESSAGE_RECEIVED', endedId, 'normal');
assert.equal(ticks.size, 0, 'a different object at the same index is not a late stream delivery');
ctx.chatCompletionSettings.stream_openai = false;
host.emit('haro:floors-deleted', { detail: { chatId: 'other' } });
assert.match(get('preview').textContent, /更新后的约定/);
host.emit('haro:floors-deleted', { detail: { chatId: 'a' } });
assert.doesNotMatch(get('preview').textContent, /更新后的约定/);

manualOnly = true;
nextReply();
assert.equal(ticks.size, 0);
manualOnly = false;
nextReply();
change('use', false);
assert.equal(ticks.size, 0);
change('use', true);
delay = true;
start();
const delayed = request();
valid = false;
finish();
assert.equal(delayed.messages.length, 2, 'permission revalidated after archive awaits');
delay = false;
start();
assert.equal(request().messages.length, 2);
valid = true;
get('run').onclick();
await Promise.resolve();
error = '切换为私密视角';
host.emit('ruby:haro-status');
assert.ok(get('run').disabled);
assert.doesNotMatch(get('preview').textContent, /旧约定/);
assert.equal(request().messages.length, 2);
error = '';
host.emit('ruby:haro-status');
for (const event of ['MESSAGE_EDITED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED']) {
    get('run').onclick();
    await Promise.resolve();
    assert.match(get('preview').textContent, /旧约定/);
    events.emit(event);
    assert.doesNotMatch(get('preview').textContent, /旧约定/);
}
get('run').onclick();
ctx.chatId = 'b';
ctx.chatMetadata = {};
events.emit('CHAT_CHANGED');
await Promise.resolve();
assert.equal(get('use').checked, false);
assert.doesNotMatch(get('preview').textContent, /旧约定/);
ctx.chatId = 'a';
events.emit('CHAT_CHANGED');
assert.equal(get('use').checked, true);
assert.doesNotMatch(get('preview').textContent, /旧约定/);
delete host.__rubyHaro__;
host.emit('ruby:haro-status');
assert.ok(page.removed && !tabButtons.length && active === 'quick');
assert.deepEqual(events.eventNames(), []);
feature.dispose();
assert.deepEqual(host.eventNames(), []);
console.log('PASS optional RUBY tab, selective story context, automatic timing and session isolation');
