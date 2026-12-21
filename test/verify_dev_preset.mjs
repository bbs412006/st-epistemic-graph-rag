import { runtimeSource } from './experience/runtime_source.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { stripPrivatePanels, restoreTransAmLabels, normalizeGraphMarkup, GRAPH_BLOCKS_RE } from '../transam_bridge.js';
import { mergeClosedContinuation } from '../transam_continuation.js';
import { patchSummaryLifecycle } from '../transam_history_repair.js';
import { upgradeHistoryFile } from '../transam_history.js';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';

// Use the real writer projection. A matching story alone is insufficient to
// recover an old graph when the other side has actually edited its contents.
const read = path => fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const writerCode = runtimeSource().match(/^function (?:prepareWriterMarkup|recentWriterText)\([\s\S]*?\n}/gm);
const project = vm.runInNewContext(writerCode.join('\n') + '\nrecentWriterText', { stripPrivatePanels, restoreTransAmLabels, normalizeGraphMarkup, GRAPH_BLOCKS_RE });
const story = '<ta_zh>沈星<ta_inner>暗号</ta_inner>把钥匙放在窗前。</ta_zh>';
const record = '<ta_record>放下钥匙。<ta_user_record>询问。</ta_user_record></ta_record>';
const delta = '<ta_graph_delta>{"present":["沈星"],"facts":[{"id":"a","content":"钥匙在窗前。"}],"grants":[{"npcId":"沈星","factId":"a"}]}</ta_graph_delta>';
const saved = story + record + delta;
const ledger = '<ta_resolve>[]</ta_resolve>';
const masked = project(saved, true);
assert.doesNotMatch(masked, /暗号|询问|钥匙在窗前/);
assert.equal(mergeClosedContinuation(saved, masked + ledger), saved + ledger);
assert.equal(mergeClosedContinuation(saved, saved + ledger), null);
assert.equal(mergeClosedContinuation(saved, masked.replace('沈星', '顾澄') + ledger), null);
assert.equal(mergeClosedContinuation(saved, masked.replace('{}', '{"facts":[]}') + ledger), null);
for (const token of ['"grants"', '在窗前。', '"factId"']) {
    const head = saved.slice(0, saved.lastIndexOf(token));
    const rest = saved.slice(head.length);
    const prompt = project(head, true);
    assert.equal(mergeClosedContinuation(head, prompt + rest + ledger), saved + ledger);
    assert.equal(mergeClosedContinuation(head, prompt + ']</ta_graph_delta>'), null, 'invalid JSON must not be joined');
    assert.equal(mergeClosedContinuation(head, prompt + rest.slice(0, 2)), head + rest.slice(0, 2));
}
const more = '<ta_zh>顾澄进门。</ta_zh><graph_op>{"type":"TELL","text":"来晚了"}</graph_op>';
assert.equal(mergeClosedContinuation(saved + more, project(saved + more, true) + ledger), saved + more + ledger);

// Exercise our generated console code on a small fixture without importing or
// running a user preset. The stage validator is supplied by the host console.
const reader = read('transam_history_repair.js').match(/^function collectCrossChatArchiveParts\([\s\S]*?\n}/m)[0];
const calls = [];
const listeners = new Map();
const box = {
    host: {
        addEventListener: (name, fn) => listeners.set(name, fn),
        removeEventListener(name, fn) { assert.equal(listeners.get(name), fn); listeners.delete(name); }
    },
    quickDisposed: false, bigSummaryContext: () => ({getCurrentChatId: () => 'current'}),
    refreshSummaryProgress: () => calls.push('refresh'), reconcileOnMessageMutation: reason => calls.push(reason),
    stageMeta: e => e.meta, stripLegacyOpenLine: s => s,
    stageView(entries, batches) {
        const stage = entries.find(e => e.meta.stageId);
        const owner = stage?.meta.stageId;
        const covered = batches.filter(e => owner && e.meta.closedByStage === owner && !e.enabled);
        return { stage, owner, covered, usable: stage && !stage.enabled && covered.length === stage.meta.count };
    }
};
const fixture = reader + '\n' + String.raw`
function disposeSummarySettings() {}
function excludeNativeSummaryEntries(chatId) {
  if (interceptedSummaryCache.chatId !== chatId) {
    interceptedSummaryCache = { chatId, books: new Set(), entriesByBook: new Map() };
  }
}
async function load() {
      let candBook = [];
      try { candBook = await _thGetWbSync(candName); } catch { candBook = []; }
      if ((!Array.isArray(candBook) || !candBook.length) && interceptedSummaryCache.chatId === chatId) {}
      const entries = validSummaryEntries(book, bigSummaryRows(chat));
}
function injectBigSummary(data) {
    const { ownArchiveParts, extParts, pendingEntry, ownsBook } = data;
    let crossChatReadOnly = !ownsBook;
    const extractPendingLines = value => [value];
    const archiveParts = ownArchiveParts.length ? [...extParts, ...ownArchiveParts] : extParts;
    if (!ownArchiveParts.length && extParts.length) crossChatReadOnly = true;
    const pendingLines = pendingEntry?.enabled ? extractPendingLines(pendingEntry.content) : [];
    if (!archiveParts.length && !pendingLines.length) return;
    const archive = [...archiveParts, ...pendingLines].join('\n\n');
    const firstStory = 0, haroPrecedenceNote = '';
    const continuityHeader = crossChatReadOnly
        ? 'CROSS' : 'LOCAL';
    data.messages.splice(firstStory < 0 ? data.messages.length : firstStory, 0, {
      role: 'system',
      content: continuityHeader + haroPrecedenceNote + '\n' + archive,
    });
}`;
const next = patchSummaryLifecycle(fixture);
assert.equal(next, patchSummaryLifecycle(next));
assert.equal(next.replaceAll('\n', '\r\n'), patchSummaryLifecycle(fixture.replaceAll('\n', '\r\n')));
vm.runInNewContext(next, box);
const fire = listeners.get('haro:floors-deleted');
for (const chatId of ['another', '', 'current']) fire({detail: {chatId}});
box.quickDisposed = true;
fire({detail: {chatId: 'current'}});
assert.deepEqual(calls, ['refresh', 'deleted']);
box.disposeSummarySettings();
assert.equal(listeners.size, 0);

const batch = (n, enabled, extra = {}) => ({enabled, content: '批次' + n, meta: {batch: n, source: [[n]], ...extra}});
const closed = [1, 2].map(n => batch(n, false, {closedByStage: 'A'}));
const stage = {enabled: false, content: '阶段A', meta: {stageId: 'A', count: 2}};
const book = [batch(5, false), {...batch(4), disable: false}, {...batch(6), disable: true}, batch(3, true), stage];
const collect = entries => Array.from(box.collectCrossChatArchiveParts(entries));
assert.deepEqual(collect([...book, ...closed]), ['阶段A', '批次3', '批次4']);
assert.deepEqual(collect([...book, closed[1]]), ['批次3', '批次4']);
assert.deepEqual(collect([batch(1, false), batch(2, true, {isPending: true})]), []);
function archive(ownArchiveParts, pendingEntry, extParts = ['旧书']) {
    const messages = [{role: 'user', content: '当前输入'}];
    box.injectBigSummary({messages, ownArchiveParts, extParts, pendingEntry, ownsBook: true});
    return messages.map(m => m.content);
}
assert.deepEqual(archive(['本书']), ['CROSS\n旧书', 'LOCAL\n本书', '当前输入']);
assert.deepEqual(archive([], {enabled: true, content: '待处理'}), ['CROSS\n旧书', 'LOCAL\n待处理', '当前输入']);
assert.deepEqual(archive([]), ['CROSS\n旧书', '当前输入']);
assert.deepEqual(archive(['本书'], null, []), ['LOCAL\n本书', '当前输入']);

// Optional stock-file check. Parse the resulting console but never run it.
const file = process.env.TRANSAM_FILE || new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url);
if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    const ui = JSON.parse((await upgradeHistoryFile(raw)).json);
    const cli = patchTransAmPreset(JSON.parse(raw)).preset;
    assert.deepEqual(ui, cli);
    assert.deepEqual(JSON.parse((await upgradeHistoryFile(JSON.stringify(ui))).json), ui);
    assert.deepEqual(patchTransAmPreset(cli).preset, cli);
    const script = ui.extensions.tavern_helper.scripts.find(s => s.content.includes('P27-summary-lifecycle')).content;
    new vm.Script(script);
    assert.ok(script.includes(mergeClosedContinuation.toString()) && script.includes(reader));
}
console.log('PASS TRANS-AM continuation tails, scoped silent deletions, staged and cross-chat archives');
