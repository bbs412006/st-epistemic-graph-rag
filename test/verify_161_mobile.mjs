// Deterministic work bounds, not a wall-clock benchmark of Android layout.
// Exercise the real delegates, renderer and inspector on an in-memory host.
import assert from 'node:assert/strict';
import { bootHarness } from './host_fixture.mjs';

const h = await bootHarness({
    chatId: 'mobile-a',
    chat: Array.from({ length: 501 }, (_, i) => ({ name: '沈星', mes: '来信 ' + i, is_user: false }))
});
const { graph: g, panel, wandActions: actions, uiSandbox: ui } = h;
const people = ['沈星', '陆离', ...Array.from({ length: 48 }, (_, n) => '客人' + n)];
for (const name of people) g.registerNpc(name);
for (let i = 0; i < 5000; i++) {
    const id = 'fact' + i;
    const messageId = i % 500;
    g.events.set(id, { id, messageId, participants: [], floorStamp: 'stamp' + i, swipe: 0 });
    g.facts.set(id, {
        id, shortId: 'f' + i, content: '来信编号『' + i + '』', eventId: id,
        messageId, isSecret: i % 7 === 0, orderIndex: Math.floor(i / 500)
    });
    for (const name of people.slice(Math.floor(i / 500) * 5, Math.floor(i / 500) * 5 + 5)) {
        g.knowledgeEdges.get(name).set(id, { factId: id, learnedAtMsg: messageId, sourceType: 'WITNESS', confidence: 1 });
    }
}
g.events.get('fact1').backfill = { sourceDeleted: true };
g.rebuildDerivedIndexes();
const query = sel => panel.querySelector(sel);
const click = async sel => {
    const button = query(sel);
    assert.ok(button && !button.disabled, sel);
    await panel.dispatch('click', button);
};
const tab = name => click('[role="tab"][data-tab="' + name + '"]');
const select = name => click('[data-action="selectNpc"][data-npc-id="' + name + '"]');
const search = async text => {
    const input = query('[data-wb="search"]');
    input.value = text;
    await panel.dispatch('input', input);
};
let inspections = 0;
const inspect = actions.inspectNpc;
actions.inspectNpc = (...args) => { inspections++; return inspect(...args); };
const started = performance.now();
ui.refreshMemoryPanel();
assert.equal(inspections, 0, 'overview should not construct any role details');
const overview = actions.getState().inspector;
assert.equal(overview.npcs.length, 50);
assert.equal(overview.npcs.find(n => n.id === '沈星').memoryCount, 499);
assert.equal(overview.npcs.find(n => n.id === '客人47').memoryCount, 500);
await tab('memories');
assert.equal(inspections, 1, 'only the selected actor is inspected');
const list = query('[data-wb="memoryList"]');
const cards = () => list.querySelectorAll('[data-fact-card]');
assert.equal(cards().length, 24);
const first = cards()[0];
const atFirstPage = performance.now();
ui.refreshMemoryPanel();
assert.equal(inspections, 1);
assert.equal(cards()[0], first, 'unchanged refresh must retain existing DOM and caret');
await click('[data-action="memoryPage"][data-step="1"]');
assert.equal(cards().length, 24);
assert.notEqual(cards()[0].dataset.factCard, first.dataset.factCard);
await search('『7』');
assert.deepEqual(cards().map(c => c.dataset.factCard), ['fact7'], 'search examines the full history');
assert.equal(inspections, 1);
await search('');
ui.openMemoryFact('沈星', 'fact7');
assert.ok(query('[data-fact-card="fact7"]'));
assert.equal(inspections, 1);
console.log('[mobile mock] 50 actors, 5000 facts, 25000 grants, detail reads: ' + inspections +
    ', cards: ' + cards().length + ', first page: ' + Math.round(atFirstPage - started) + ' ms');

const currentText = () => query('[data-edit-field="content"]');
const note = () => query('[data-rel-field="note"]');
const editor = () => click('[data-action="editFact"][data-fact-id="fact7"]');
await search('『7』');
await editor();
currentText().value = '未保存的草稿甲';
query('[data-edit-field="isSecret"]').checked = false;
note().value = '待核实的观察';
query('[data-add-fact="content"]').value = '新记录甲';
await select('陆离');
assert.equal(currentText(), null);
assert.equal(note().value, '');
assert.equal(query('[data-add-fact="content"]').value, '');
await editor();
assert.equal(currentText().value, '来信编号『7』');
currentText().value = '未保存的草稿乙';
await select('沈星');
assert.equal(currentText().value, '未保存的草稿甲');
assert.equal(query('[data-edit-field="isSecret"]').checked, false);
assert.equal(note().value, '待核实的观察');
assert.equal(query('[data-add-fact="content"]').value, '新记录甲');
await search('『8』');
assert.equal(currentText(), null);
await search('『7』');
assert.equal(currentText().value, '未保存的草稿甲');
await tab('overview');
const prior = inspections;
g.updateFact('fact99', { content: '另一条记忆更新。' });
ui.refreshMemoryPanel();
assert.equal(inspections, prior);
await tab('memories');
assert.equal(inspections, prior + 1);
assert.equal(currentText().value, '未保存的草稿甲');
await click('[data-action="cancelEditFact"]');
await editor();
assert.equal(currentText().value, '来信编号『7』');
await select('陆离');
assert.equal(currentText().value, '未保存的草稿乙');
g.events.get('fact7').swipe = 1;
g.events.get('fact7').floorStamp = 'alternate';
g.updateFact('fact7', { content: '新分支来信『7』' });
await click('[data-action="saveEditFact"]');
assert.equal(g.facts.get('fact7').content, '新分支来信『7』', 'cannot overwrite replaced source with stale draft');
assert.equal(currentText(), null);
await editor();
assert.equal(currentText().value, '新分支来信『7』');
currentText().value = '仅限本聊';
await tab('overview');
h.ctx.chatId = 'mobile-b';
await h.handlers.get('chat_changed')();
ui.refreshMemoryPanel();
assert.equal(currentText(), null);
assert.equal(note().value, '');
assert.equal(query('[data-wb="search"]').value, '');
assert.equal(list.textContent, '');
console.log('[PASS] bounded role rendering, cache invalidation, isolated drafts, search, paging and stale saves');
