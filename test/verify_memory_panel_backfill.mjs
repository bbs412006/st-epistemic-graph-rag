import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 1. Verify index.js and memory_panel.js source code contracts
const indexSrc = readFileSync(join(__dirname, '../index.js'), 'utf-8');
const panelSrc = readFileSync(join(__dirname, '../memory_panel.js'), 'utf-8');

// Four persisted text fields in index.js defaultSettings and saveConfig
assert.match(indexSrc, /includeTags:\s*''/, 'index.js defaultSettings has includeTags');
assert.match(indexSrc, /includeRegex:\s*''/, 'index.js defaultSettings has includeRegex');
assert.match(indexSrc, /excludeTags:\s*''/, 'index.js defaultSettings has excludeTags');
assert.match(indexSrc, /excludeRegex:\s*''/, 'index.js defaultSettings has excludeRegex');
assert.match(indexSrc, /'includeTags',\s*'includeRegex',\s*'excludeTags',\s*'excludeRegex'/, 'index.js saveConfig allows all 4 fields');

// planSources options pass storyFilter and diagnostics in index.js
assert.match(indexSrc, /planSources\([^,]+,[^,]+,[^,]+,[^,]+,\s*\{\s*tailReserve,\s*storyFilter,\s*diagnostics\s*\}\)/, 'planSources called with storyFilter and diagnostics');
assert.match(indexSrc, /formatBackfillSkipSummary\(lastBackfillDiagnostics\)/, 'formatBackfillSkipSummary used in index.js');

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
import { previewBackfillFloor, formatBackfillSkipSummary, planSources } from '../backfill.js';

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
assert.match(resUser.reason, /玩家输入始终保留/);

// Diagnostics formatting
const testDiag = {
    skippedFloors: [{ index: 1, reason: '未命中' }, { index: 3, reason: '排除后为空' }],
    includeMissCount: 1,
    excludedEmptyCount: 1,
    defaultEmptyCount: 0
};
const summary = formatBackfillSkipSummary(testDiag);
assert.equal(summary, '1 楼未命中正文包含规则、1 楼排除后为空', 'formatBackfillSkipSummary works as expected');

console.log('[PASS] verify_memory_panel_backfill: 4 persisted fields, preview raw/text/reason, skip diagnostics, and panel contracts');
