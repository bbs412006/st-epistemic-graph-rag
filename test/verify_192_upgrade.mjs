import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';
import { upgradeHistoryFile, upgradePlaySafety } from '../transam_history.js';
import { patchFollowupReview } from '../transam_followup_review.js';

import { patchNarrativePrompts } from '../transam_prompts.js';

const marker = '/* P32-haro-review */';
const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
const consoleOf = obj => obj.extensions.tavern_helper.scripts.find(s => s.content.includes('function readTaBridgeSnapshot() {'));

// A clean checkout has no third-party preset. Do not report an incomplete
// P31 console or a hand-copied marker as a successful upgrade.
test('缺失原版大总结函数时保留定制控制台，旧版三红不启用 P32', async () => {
    const history = [
        '/* haro-bridge v1 P19-recent-narrative */',
        '/* haro-bridge v1 P24-folded-history */',
        '/* haro-bridge v1 P25-recent-recaps */',
        '/* P9-window-floors */',
        'const compactPromptMessages = () => {};',
        'function computeHistoryCutoff() {}',
    ].join('\n');
    const owner = ['followups', 'event-summary', 'archive-owner', 'followup-panel']
        .map(s => '/* P31-haro-' + s + ' */').join('\n');
    const base = '/* haro-bridge v1 P22-history-ui */\n/* haro-bridge v1 P24-history-console */\n' +
        'function readTaBridgeSnapshot() { return {}; }\nfunction parseBigSummary() { return customParser(); }\n';
    for (const [presetVersion, suffix, ready] of [
        ['1.5.0.4', owner, undefined], ['1.5.0.9', '', false],
        ['1.5.0.9', owner, true], ['1.5.0.9', owner + '\n' + marker, true],
    ]) {
        const input = {prompts:[], extensions:{
            transam_console:{presetVersion}, tavern_helper:{scripts:[{content:history}, {content:base + suffix}]},
        }};
        const ui = await upgradeHistoryFile(JSON.stringify(input));
        assert.equal(ui.followupReady, ready);
        assert.equal(ui.reviewReady, presetVersion === '1.5.0.9' ? false : undefined);
        assert.equal(ui.reviewChanged, false);
        assert.deepEqual(JSON.parse(ui.json), input);
    }
});

// Optional local P31 release. Compile the updated console without executing it.
const legacy = process.env.HARO_P31_TEST_PRESET || process.argv[2] ||
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.1.json', import.meta.url);
if (process.env.HARO_P31_TEST_PRESET || process.argv[2] || existsSync(legacy)) {
    const p31 = read(legacy);
    const original = consoleOf(p31).content;
    assert.ok(original.includes('/* P31-haro-followups */') && !original.includes(marker));

    test('P31 经复核和安全升级，命令行、面板及二次导入完全一致', async () => {
        const cli = patchTransAmPreset(p31);
        const ui = await upgradeHistoryFile(JSON.stringify(p31));
        assert.equal(ui.followupReady, true);
        assert.equal(ui.reviewReady, true);
        assert.equal(ui.reviewChanged, true);
        assert.equal(ui.historyChanged, true);
        assert.equal(ui.promptsChanged, true);
        assert.equal(cli.report.warning, undefined);
        assert.deepEqual(cli.report.applied, ['P31:followups','P32:followup-review','P33:play-safety']);
        assert.deepEqual(ui.safetyMissing, []);
        assert.equal(ui.json, JSON.stringify(cli.preset, null, 2));
        const code = consoleOf(cli.preset).content;
        new Script(code);
        assert.equal(code.split(marker).length, 2);
        const expected = structuredClone(p31);
        consoleOf(expected).content = patchFollowupReview(original);
        upgradePlaySafety(expected);
        patchNarrativePrompts(expected);
        assert.deepEqual(cli.preset, expected);
        const next = await upgradeHistoryFile(ui.json);
        assert.equal(next.json, ui.json);
        assert.equal(next.reviewChanged, false);
        assert.equal(next.reviewReady, true);
        assert.equal(next.historyChanged, false);
        assert.deepEqual(patchTransAmPreset(cli.preset).report.applied, []);
        if (process.argv[3]) assert.deepEqual(read(process.argv[3]),cli.preset);
    });

    test('P31 大总结手改后两个升级入口都保留原实现并明确报告查漏未就绪', async () => {
        const custom = structuredClone(p31);
        const code = original.replace('function parseBigSummary(', 'function parseBigSummary(/* custom */');
        assert.notEqual(code,original);
        consoleOf(custom).content = code;
        const ui = await upgradeHistoryFile(JSON.stringify(custom));
        assert.equal(ui.followupReady, true);
        assert.equal(ui.reviewReady, false);
        assert.equal(ui.reviewChanged, false);
        const expected = structuredClone(custom);
        upgradePlaySafety(expected);
        patchNarrativePrompts(expected);
        assert.deepEqual(JSON.parse(ui.json),expected);
        assert.ok(consoleOf(expected).content.includes('function parseBigSummary(/* custom */'));
        assert.ok(ui.safetyMissing.includes('控制台'));
        const cli = patchTransAmPreset(custom);
        assert.match(cli.report.warning, /查漏.*P33/);
        assert.deepEqual(cli.report.applied,['P31:followups','P33:play-safety']);
        assert.deepEqual(cli.preset,expected);
    });
}
