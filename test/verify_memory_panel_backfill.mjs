import { runtimeSource } from './experience/runtime_source.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 1. Verify index.js and memory_panel.js source code contracts
const indexSrc = runtimeSource();
const panelSrc = readFileSync(join(__dirname, '../memory_panel.js'), 'utf-8');

// Four persisted text fields in index.js defaultSettings and saveConfig
assert.match(indexSrc, /includeTags:\s*''/, 'index.js defaultSettings has includeTags');
assert.match(indexSrc, /includeRegex:\s*''/, 'index.js defaultSettings has includeRegex');
assert.match(indexSrc, /excludeTags:\s*''/, 'index.js defaultSettings has excludeTags');
assert.match(indexSrc, /excludeRegex:\s*''/, 'index.js defaultSettings has excludeRegex');
assert.match(indexSrc, /'includeTags',\s*'includeRegex',\s*'excludeTags',\s*'excludeRegex'/, 'index.js saveConfig allows all 4 fields');

// planSources options pass storyFilter and diagnostics in index.js
assert.match(indexSrc, /planSources\([^,]+,[^,]+,[^,]+,\s*false,\s*\{[^}]*rawFirst:\s*true[^}]*storyFilter[^}]*diagnostics[^}]*\}\)/, 'gap extraction scans raw sources with the chosen filter and diagnostics');
assert.match(indexSrc, /formatBackfillSkipSummary\(archiveState\.lastBackfillDiagnostics\)/, 'formatBackfillSkipSummary used in index.js');

// wandActions exports previewFloor, previewBackfillFloor, formatBackfillSkipSummary
assert.match(indexSrc, /previewFloor\(floorIndex,\s*storyFilter\s*=\s*null\)/, 'wandActions defines previewFloor');
assert.match(indexSrc, /previewBackfillFloor,\s*formatBackfillSkipSummary/, 'wandActions exports previewBackfillFloor and formatBackfillSkipSummary');

// Four persisted fields in memory_panel.js HTML and saving
assert.match(panelSrc, /data-config-field="includeTags"/, 'memory_panel has includeTags input');
assert.match(panelSrc, /data-config-field="includeRegex"/, 'memory_panel has includeRegex input');
assert.match(panelSrc, /data-config-field="excludeTags"/, 'memory_panel has excludeTags input');
assert.match(panelSrc, /data-config-field="excludeRegex"/, 'memory_panel has excludeRegex input');
assert.match(panelSrc, /patch\.includeTags\s*=\s*String\(includeTagsEl\.value/, 'saveSettingsFromPanel saves includeTags');
assert.match(panelSrc, /patch\.includeRegex\s*=\s*String\(includeRegexEl\.value/, 'saveSettingsFromPanel saves includeRegex');
assert.match(panelSrc, /patch\.excludeTags\s*=\s*String\(excludeTagsEl\.value/, 'saveSettingsFromPanel saves excludeTags');
assert.match(panelSrc, /patch\.excludeRegex\s*=\s*String\(excludeRegexEl\.value/, 'saveSettingsFromPanel saves excludeRegex');

// Preview DOM elements in memory_panel.js
assert.match(panelSrc, /data-preview-field="floor"/, 'memory_panel has floor number input');
assert.match(panelSrc, /data-action="previewFloor"/, 'memory_panel has previewFloor button');
assert.match(panelSrc, /data-preview="raw"/, 'memory_panel has raw preview textarea');
assert.match(panelSrc, /data-preview="text"/, 'memory_panel has text preview textarea');
assert.match(panelSrc, /data-preview="reasonBox"/, 'memory_panel has reason box');
assert.match(panelSrc, /data-preview="statusBadge"/, 'memory_panel has status badge');
assert.match(panelSrc, /data-state="skipSummary"/, 'memory_panel has skipSummary container');

// 2. Behavioral verification of previewBackfillFloor & formatBackfillSkipSummary from backfill.js
import { previewBackfillFloor, formatBackfillSkipSummary } from '../backfill.js';

// Test preview: raw, text, reason
const assistantMsg = {
    is_user: false,
    name: '旁白',
    mes: '<thinking>思考中...</thinking><story>夜色笼罩了整座小镇。</story><ta_plan>下一步计划</ta_plan>'
};

// With includeTags
const res1 = previewBackfillFloor(assistantMsg, { includeTags: 'story' });
assert.equal(res1.ok, true, 'res1 ok');
assert.equal(res1.status, 'matched', 'res1 matched');
assert.equal(res1.text, '夜色笼罩了整座小镇。', 'res1 text correctly extracted');
assert.equal(res1.raw, assistantMsg.mes, 'res1 raw matches input');
assert.match(res1.reason, /提取/, 'res1 reason explains extraction');

// With includeTags not matching
const res2 = previewBackfillFloor(assistantMsg, { includeTags: 'chapter' });
assert.equal(res2.ok, true);
assert.equal(res2.status, 'include_miss');
assert.equal(res2.text, '');
assert.match(res2.reason, /未命中正文包含规则，本楼将跳过/);

// An untagged opening uses the same exclusions as the backfill source.
const opener = { ...assistantMsg, mes: '夜色降临。<ta_record>小总结</ta_record>' };
const opening = previewBackfillFloor(opener, { includeTags: 'story' }, 0);
assert.equal(opening.status, 'opening');
assert.equal(opening.text, '夜色降临。');
assert.equal(opening.matchedInclude, false);
assert.match(opening.reason, /开局/);
assert.equal(previewBackfillFloor(opener, { includeTags: 'story' }, 1).status, 'include_miss');

// With invalid regex
const res3 = previewBackfillFloor(assistantMsg, { includeRegex: '/(/' });
assert.equal(res3.ok, false);
assert.equal(res3.status, 'invalid_rule');
assert.match(res3.reason, /正则语法错误/);

// User message preservation
const userMsg = { is_user: true, name: '玩家', mes: '我推开大门。' };
const resUser = previewBackfillFloor(userMsg, { includeTags: 'story' });
assert.equal(resUser.ok, true);
assert.equal(resUser.status, 'user_preserved');
assert.equal(resUser.text, '我推开大门。');
assert.match(resUser.reason, /用户输入保留.*不单独回填/);

// Diagnostics formatting
const testDiag = {
    skippedFloors: [{ index: 2, status:'include_miss' }, { index: 3, status:'excluded_empty' }],
    includeMissCount: 1,
    excludedEmptyCount: 1,
    defaultEmptyCount: 0
};
const summary = formatBackfillSkipSummary(testDiag);
assert.equal(summary, '1 条助手消息未命中正文包含规则（#2），1 条助手消息排除后为空（#3）');

// 3. Dispatch the real panel handlers. Stub only the host dialog, DOM fields and read-only action.
const state = { hasChat: true, mode: 'gap', inspector: { chatId: 'A' }, backfillRevision: 1, settings: { includeTags: 'story' } };
const sample = {
    totalFloors: 12, plannedFloors: [0, 11, 9, 10], coveredFloors: [1, 2, 3, 4],
    hiddenFloors: [5], emptyFloors: [6], pendingFloors: [7, 8], staleFloors: [9], archiveUnits: 1
};
let requests = 0;
const actions = {
    getState: () => state,
    previewBackfill: async (...args) => { assert.deepEqual(args, []); requests++; return sample; }
};
const wrap = {}, plan = { hidden: true }, mode = { value: 'gap', matches: selector => selector === '[name="egm-mode"]' };
const button = {
    dataset: { action: 'previewBackfill' }, disabled: false, matches: () => false,
    closest: selector => selector.includes('[data-action]') ? button : null
};
const listeners = {};
const panel = {
    addEventListener: (name, callback) => { listeners[name] = callback; },
    querySelectorAll: () => [],
    querySelector: selector => ({
        '[data-state="backfillPreview"]': wrap, '[data-state="backfillPlan"]': plan,
        '[data-action="previewBackfill"]': button, '[name="egm-mode"]:checked': mode
    })[selector] || null
};
const host = { panel, actions };
const ui = vm.createContext({ host });
vm.runInContext(panelSrc.replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\nactions = host.actions; popup = { dlg: { querySelector: () => host.panel } }; bindPanel();', ui);
const html = ui.backfillTabHtml(state);
assert.match(html, /data-action="previewBackfill"/);
assert.match(html, /最近楼层.*可核验的折叠楼/);
assert.doesNotMatch(html, /recentWindow|backfill-reserve|跳过末尾/);
const click = () => listeners.click({ target: button });
const refresh = () => ui.syncBackfillPreview(panel, state);
const cleared = () => { assert.equal(plan.hidden, true); assert.equal(plan.textContent, ''); };
await click();
assert.equal(requests, 1);
assert.equal(plan.hidden, false);
assert.match(plan.textContent, /共 12 楼 · 待补 4 楼 · 已核验 4 楼\n归档补缺 1 条/);
assert.match(plan.textContent, /计划补缺 4 楼 · #0、#9–#11/);
assert.match(plan.textContent, /已覆盖.*#1–#4/);
assert.match(plan.textContent, /隐藏.*#5/);
assert.match(plan.textContent, /无有效正文.*#6/);
assert.match(plan.textContent, /实时提取.*#7–#8/);
assert.match(plan.textContent, /来源失效.*#9/);
assert.match(ui.formatBackfillPlan({...sample,userFloors:[12,13],totalFloors:14}), /用户输入，不单独回填.*#12–#13/);
refresh();
assert.equal(plan.hidden, false, 'ordinary refresh preserves a current preview');
state.settings.includeTags = 'prose';
refresh();
cleared();
await click();
state.backfillRevision++;
refresh();
cleared();
await click();
await listeners.input({ target: { matches: s => s === '[data-config-field]', closest: () => null } });
cleared();

// A slow response must not reappear after switching away and back or replace a newer plan.
let finish;
actions.previewBackfill = () => new Promise(resolve => { finish = resolve; });
const slow = click();
assert.equal(button.disabled, true);
state.inspector.chatId = 'B';
refresh();
cleared();
state.inspector.chatId = 'A';
actions.previewBackfill = async () => ({ ...sample, plannedFloors: [2] });
await click();
finish(sample);
await slow;
assert.match(plan.textContent, /计划补缺 1 楼 · #2/);
mode.value = 'book';
await listeners.change({ target: mode });
cleared();
assert.ok(wrap.hidden && button.disabled);
mode.value = 'gap';
await listeners.change({ target: mode });
assert.ok(!wrap.hidden && !button.disabled);
actions.previewBackfill = async () => { throw new Error('读取总结书失败'); };
await click();
assert.match(plan.textContent, /读取总结书失败/);
assert.equal(button.disabled, false);
state.running = true;
refresh();
cleared();
assert.equal(button.disabled, true);

// Completed summary units do not imply that all original floors have evidence.
const report = { converted: 2, units: 2, pending: 0, partial: 0, stale: 0, gapFloors: [3, 8] };
assert.equal(ui.transamFullyCovered(report), false);
assert.match(ui.renderTransamPillsHtml({ report }), /is-warn[^<]*原文缺口 2 楼/);
for (const name of ['overviewTaProgress', 'transamProgress']) {
    const progress = {}, meta = {};
    ui.renderTransamProgress({ querySelector: selector => selector === `[data-state="${name}Meta"]` ? meta : progress }, name, report);
    assert.match(meta.textContent, /2\/2.*原文缺口 2 楼.*#3、#8/);
    assert.doesNotMatch(meta.textContent, /待补缺口 0/);
}
assert.equal(ui.transamFullyCovered({ ...report, gapFloors: [] }), true);
assert.equal(ui.transamFullyCovered({ ...report, units: 0, converted: 0, gapFloors: [] }), false);
console.log('[PASS] verify_memory_panel_backfill: extraction filters, read-only floor preview, invalidation and archive gaps');
