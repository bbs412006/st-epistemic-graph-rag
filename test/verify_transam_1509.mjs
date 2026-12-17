import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { applyHaroGateSettings, isHaroLegacyFactory, patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';
import { HISTORY_NOTE_REGEX, SUMMARY_GRAPH_REGEX, upgradeHistoryFile } from '../transam_history.js';
import { upgradeRubyWriting } from '../transam_ruby.js';
import { patchSafeConsole } from '../transam_safe_console.js';
import { patchSafeRegex } from '../transam_safe_regex.js';
import { historyUiFields, historyUiText, historyUiOpen, historyUiNotifier } from '../transam_history_ui.js';

const gate = 'ta-4a-epistemic-gate';
const defaults = { '4H': true, '4N': true, '4C': true };
const make = activeTier => ({
    prompts: [{id: gate, enabled: false}],
    prompt_order: [{order: [{identifier: gate, enabled: false}]}],
    extensions: {transam_console: {activeTier}}
});
function migrate(previous, from, version, expected) {
    const tier = from === '4A' ? '4C' : from;
    const preset = make(tier);
    const unchanged = structuredClone(previous);
    applyHaroGateSettings(preset, previous, from, version);
    assert.deepEqual(preset.extensions.transam_console.epistemicGateByTier, expected);
    assert.equal(preset.prompts[0].enabled, expected[tier]);
    assert.equal(preset.prompt_order[0].order[0].enabled, expected[tier]);
    assert.deepEqual(previous, unchanged);
}
const legacy = { '4H': false, '4N': false, '4C': false, '4A': true };
migrate(undefined, '4H', '1.5.0.9', defaults);
migrate(legacy, '4A', '1.5.0.4', defaults);
migrate({...legacy, '4A': false}, '4A', '1.5.0.4', {...defaults, '4C': false});
migrate(legacy, '4N', '1.5.0.4', defaults);
migrate(legacy, '4C', '1.5.0.4', {...defaults, '4C': false});
for (const tier of Object.keys(defaults)) {
    const manual = {...defaults, [tier]:false};
    migrate(manual, tier, '1.5.0.9', manual);
}
console.log('PASS TRANS-AM per-tier defaults, saved toggles and 4A migration');

// Run the same self-contained functions that ship in the console, without
// evaluating imported preset scripts or requiring a SillyTavern installation.
{
    const handoff = { enabled: true, historyWindowOwner: 'haro' };
    const linked = { enabled: true, historyWindowOwner: 'auto' };
    const snapshot = (settings = {}, haro = linked, n = 5, enabled = true) => ({
        historyFloors: n, modules: {historyWindow: enabled},
        ...historyUiFields(settings, enabled, n, haro),
    });
    const labels = s => historyUiText(s, s.modules.historyWindow, s.historyFloors);
    const regular = snapshot();
    assert.equal(regular.historyUi, true);
    assert.equal(regular.historyFold, true);
    assert.equal(regular.historyStepped, true);
    assert.match(labels(regular).note, /折叠有摘要.*至少 5 楼.*每积满 5 楼.*区分角色/);
    const exact = snapshot({cacheFirst: false}, null, 8);
    assert.equal(exact.historyStepped, false);
    assert.match(labels(exact).note, /最近 8 楼/);
    assert.doesNotMatch(labels(exact).note, /哈啰|每积满/);
    const background = snapshot({'show-record': false, foldHistoryFloors: false});
    assert.equal(background.historyFold, false);
    assert.equal(background.historyShowRecord, false);
    assert.match(labels(background).note, /隐藏存档框.*不折叠正文.*有摘要才替换/);
    const zero = snapshot({}, linked, 0);
    assert.equal(zero.historyFold, false);
    assert.match(labels(zero).note, /不替换.*不保护末尾/);
    const off = snapshot({}, linked, 5, false);
    assert.equal(off.historyFold, false);
    assert.match(labels(off).note, /不生成存档.*不替换/);
    const manual = snapshot({}, handoff, 7);
    assert.equal(manual.historyFold, false);
    assert.equal(labels(manual).label, '大总结保护楼数');
    assert.match(labels(manual).note, /在哈啰中调整.*仅用于事件大总结.*7 楼/);
    assert.doesNotMatch(labels(manual).status, /7 楼|三红保留/);
    const paused = snapshot({}, {...handoff, enabled:false});
    assert.equal(paused.historyFold, true);
    assert.doesNotMatch(labels(paused).note, /哈啰/);

    // Synchronous cross-plugin echoes must not duplicate events, even when
    // switching between display states without changing the floor count.
    const sent = [];
    const notify = historyUiNotifier((event, state) => {
        assert.equal(event, 'transam:history-change');
        sent.push(state);
        if (state.ready) notify({...state, modules:{historyWindow:state.historyWindow}});
    });
    for (const state of [regular, regular, background, manual, zero, off, null, null]) notify(state);
    assert.deepEqual(sent.map(s => s.ready), [true,true,true,true,true,false]);
    assert.equal(sent[2].historyManagedByHaro, true);
    const calls = [];
    const page = { hidden:true, querySelector: () => null };
    const open = () => calls.push('open');
    const select = name => {
        calls.push(name);
        page.hidden = false;
        page.querySelector = selector => selector === '[data-ta-history-row]' ? {
            focus: () => calls.push('focus'),
            scrollIntoView: ({block}) => calls.push(block),
        } : null;
    };
    assert.equal(historyUiOpen(true,open,select,page),false);
    assert.equal(historyUiOpen(false,open,select,page),true);
    assert.deepEqual(calls,['open','frontend','focus','center']);
    assert.equal(historyUiOpen(false,open,select,null),false);
    console.log('PASS history owner, visibility, fallback, direct navigation and event deduplication');
}

const summaryMarker = '/* haro-bridge v1 P23-summary-narrative */';
const summaryScript = preset => preset.extensions.tavern_helper.scripts.find(s => s.content.includes('function bigSummaryText(row)'));
const summaryLines = [
    '    ' + summaryMarker,
    "    .replace(" + SUMMARY_GRAPH_REGEX + ", '')",
    "    .replace(" + HISTORY_NOTE_REGEX + ", '$1')",
].join('\n');
{
    const annotation = new RegExp(HISTORY_NOTE_REGEX.slice(1, -3), 'gi');
    const clean = text => text.replace(SUMMARY_GRAPH_REGEX, '').replace(annotation, '$1');
    for (const story of ['他说（别抢话，钥匙在门口）然后离开', '文件（第一人称证词）藏进抽屉。',
        '（不要用“红钥匙”）', '（更正：钥匙在门口）', '`（自检：代码）`',
        '<graph_opinion>意见</graph_opinion>', '<ta_graph_delta_log>记录</ta_graph_delta_log>']) {
        assert.equal(clean(story), story);
    }
    assert.equal(clean('推门（自纠：重写）离开[SELF-CHECK: retry]'), '推门离开');
    for (const tag of ['ta_graph_delta', 'TW_GRAPH_DELTA', 'graph_op']) {
        const open = '<' + tag + ' v="1">\n{"text":"私密内容"}';
        const block = open + '</' + tag + ' >';
        assert.equal(clean('正文' + block + '后续' + block), '正文后续');
        assert.equal(clean('前文<' + tag + ' />后续'), '前文后续');
        assert.equal(clean('正文' + open), '正文');
        assert.equal(clean(block), '');
    }
    console.log('PASS summary dialogue, explicit notes, complete and truncated graph blocks');
}

const oldFile = new URL('../dist/TRANS-AM-v1.5.0.4-haro.json', import.meta.url);
if (fs.existsSync(oldFile)) {
    const old = JSON.parse(fs.readFileSync(oldFile, 'utf8').replace(/^\uFEFF/, ''));
    for (const id of [gate, 'ta-cot-brief']) {
        const { content } = old.prompts.find(row => row.identifier === id);
        assert.ok(isHaroLegacyFactory('1.5.0.4', id, content.replace(/\r?\n/g, '\r\n')));
        assert.equal(isHaroLegacyFactory('1.5.0.4', id, '改' + content.slice(1)), false);
        assert.equal(isHaroLegacyFactory('1.5.0.9', id, content), false);
    }
    console.log('PASS 1.5.0.4-haro factory detection and same-length user edits');
}

// Accept either upstream + optional Haro companion, or the companion alone.
// Do not execute embedded scripts here.
const file = new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url);
if (fs.existsSync(file) || process.argv[2]) {
    const load = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const source = load(process.argv[2] || file);
    const stock = source.extensions.transam_console.haroBridgeVersion ? null : source;
    const previousFile = process.argv[3] || (fs.existsSync(file) ? file : null);
    const previous = stock ? previousFile && load(previousFile) : source;
    const input = patchTransAmPreset(source).preset;
    if (previous) {
        const hasUi = previous.extensions.tavern_helper.scripts.some(s => s.content.includes('P22-history-ui'));
        const hasSummaryFix = summaryScript(previous).content.includes(summaryMarker);
        const hasRepairs = ['P24-folded-history', 'P24-history-console', 'P24-draw-feedback', 'preserve-continued-segments',
            'P25-recent-recaps', 'P25-regenerated-tail', 'P25-plan-boundaries', 'P25-console-plan-boundaries',
            'P25-visible-prefix', 'P26-single-draw', 'P26-continue-draw', 'P26-public-recaps',
            'P27-continuation-tail', 'P27-summary-lifecycle',
            'P31-haro-event-summary', 'P31-haro-archive-owner', 'P31-haro-followup-panel', 'P32-haro-review']
            .every(marker => previous.extensions.tavern_helper.scripts.some(s => s.content.includes(marker)));
        const upgraded = await upgradeHistoryFile(JSON.stringify(previous));
        assert.equal(upgraded.historyUiChanged, !hasUi);
        assert.equal(upgraded.summaryChanged, !hasSummaryFix);
        const rubyChanged = upgradeRubyWriting(summaryScript(previous).content) !== summaryScript(previous).content;
        assert.equal(upgraded.historyChanged, !hasUi || !hasSummaryFix || !hasRepairs || rubyChanged || upgraded.safetyChanged);
        assert.equal(upgraded.reviewReady, true);
        assert.equal(upgraded.reviewChanged, !summaryScript(previous).content.includes('/* P32-haro-review */'));
        assert.deepEqual(JSON.parse(upgraded.json), input, 'existing Haro file and fresh CLI build must agree');
        assert.deepEqual(patchTransAmPreset(previous).preset, input);
    }
    const byId = p => new Map(p.prompts.map(row => [row.identifier, row]));
    const rows = byId(input);
    const tc = input.extensions.transam_console;
    assert.equal(tc.presetVersion, '1.5.0.9');
    assert.equal(tc.haroDrawVersion, 1);
    // Importing a 1.4.9 preset with the old switch on must not silently
    // schedule another model call. A new explicit choice survives upgrades.
    const exported = structuredClone(input);
    delete exported.extensions.transam_console.haroDrawVersion;
    const getDraw = (p,id) => p.prompt_order[0].order.find(r=>r.identifier===id);
    const tool = 'ta-decision-tool', pool = 'ta-reaction-dice-pool';
    const upgrade = async p => JSON.parse((await upgradeHistoryFile(JSON.stringify(p))).json);
    getDraw(exported,tool).enabled = true;
    getDraw(exported,pool).enabled = false;
    byId(exported).get(tool).is_enabled = true;
    const single = await upgrade(exported);
    assert.equal(getDraw(single,tool).enabled,false);
    assert.equal(byId(single).get(tool).is_enabled,false);
    assert.equal(getDraw(single,pool).enabled,true);
    exported.extensions.transam_console.haroDrawVersion = 1;
    assert.deepEqual(await upgrade(exported),exported);
    assert.equal(tc.activeTier, '4H');
    assert.deepEqual(tc.epistemicGateByTier, defaults);
    assert.equal(rows.get(gate).enabled, true);
    assert.equal(rows.get('ta-haro-memory').enabled, false);
    assert.deepEqual(Object.keys(tc.tierPacks).sort(), ['common4A4C','common4H4N','override4N']);
    assert.ok(rows.has('ta-style-lightnovel') && rows.has('ta-player-semi'));
    const scripts = input.extensions.tavern_helper.scripts;
    for (const script of scripts) new vm.Script(script.content);
    const consoleScript = scripts.find(s => s.content.includes('P21-knowledge-gate')).content;
    assert.equal(consoleScript.split('/* haro-bridge v1 P22-history-ui */').length, 2);
    assert.equal(consoleScript.split(summaryLines).length, 2);
    const base = stock || previous;
    const extractCleaner = source => source.match(/^function bigSummaryText\(row\) \{[\s\S]*?\n\}/m)[0];
    const oldCleaner = extractCleaner(summaryScript(base).content);
    const cleaner = extractCleaner(consoleScript);
    // All other filters, including hidden plans/thoughts and private source
    // text, must survive the change to the embedded annotation rule.
    assert.equal(cleaner, patchSafeConsole(oldCleaner.replace(/^    \.replace\(new RegExp\(".*$/m, () => summaryLines)));
    assert.match(cleaner, /plan\|status\|hub\|record\|user_record\|choices\|npc_inner\|inner\|noise_pad\|source/);
    assert.match(cleaner, /thinking\|think\|thought/);
    assert.match(cleaner, /\|resolve\|/);
    const custom = structuredClone(base);
    const editedCleaner = oldCleaner.replace('thought', 'mythink');
    assert.notEqual(editedCleaner,oldCleaner);
    summaryScript(custom).content = summaryScript(custom).content.replace(oldCleaner, () => editedCleaner);
    assert.equal(extractCleaner(summaryScript(patchTransAmPreset(custom).preset).content), editedCleaner);
    const linked = structuredClone(input);
    summaryScript(linked).content = consoleScript.replace(cleaner, () => editedCleaner);
    const preserved = await upgradeHistoryFile(JSON.stringify(linked));
    assert.equal(preserved.summaryChanged, false);
    assert.deepEqual(JSON.parse(preserved.json), linked);
    assert.match(consoleScript, /getSnapshot: readTaBridgeSnapshot, openHistorySettings/);
    assert.match(consoleScript, /notifyHistoryUi\(null\)/);
    assert.doesNotMatch(consoleScript, /历史窗口：三红|0 表示所有有摘要的普通楼层都可压缩/);
    assert.match(consoleScript, /semi: on\('ta-player-semi'\)/);
    assert.equal(consoleScript.split('/* P16-ruby-writing */').length, 2);
    assert.match(consoleScript, /applyHaroGateSettings\(targetPreset, cp\.epistemicGateByTier/);
    assert.match(consoleScript, /applyHaroGateSettings\(targetPreset, oldExt\.epistemicGateByTier/);
    assert.ok(scripts.some(s => s.content.includes('P20-recent-alignment')));
    assert.ok(scripts.some(s => s.content.includes('P24-folded-history')));
    assert.ok(scripts.some(s => s.content.includes('P24-draw-feedback')));
    assert.ok(scripts.some(s => s.content.includes('preserve-continued-segments')));
    assert.ok(scripts.some(s => s.content.includes('P25-recent-recaps')));
    assert.ok(scripts.some(s => s.content.includes('P25-regenerated-tail')));
    assert.ok(scripts.some(s => s.content.includes('P25-plan-boundaries')));
    assert.match(consoleScript, /P25-console-plan-boundaries/);
    assert.match(consoleScript, /P25-visible-prefix/);
    assert.match(consoleScript, /P24-history-console/);
    assert.equal(consoleScript.split('/* P31-haro-event-summary */').length, 2);
    assert.equal(consoleScript.split('/* P31-haro-archive-owner */').length, 2);
    assert.equal(consoleScript.split('/* P31-haro-followup-panel */').length, 2);
    assert.equal(consoleScript.split('/* P32-haro-review */').length, 2);
    assert.doesNotMatch(rows.get('ta-haro-memory').content, /ta_resolve|与三红去重/);
    assert.ok(scripts.some(s => s.content.includes('/* haro private decision transport */')));
    assert.ok(scripts.some(s => s.content.includes('/* haro private draw */')));
    assert.doesNotMatch(JSON.stringify(input), /registerFunctionTool|saveFunctionToolInvocations|TRANS-AM 决策抽签/);
    const again = patchTransAmPreset(input);
    assert.deepEqual(again.report.applied, []);
    assert.deepEqual(again.preset, input);
    const panel = await upgradeHistoryFile(JSON.stringify(input));
    assert.equal(panel.filename, 'TRANS-AM-v1.5.0.9-haro.json');
    assert.equal(panel.historyUiChanged, false);
    assert.equal(panel.summaryChanged, false);
    assert.equal(panel.historyChanged, false);
    assert.equal(panel.reviewChanged, false);
    assert.equal(panel.reviewReady, true);
    assert.deepEqual(JSON.parse(panel.json), input);
    if (stock) {
        const edited = new Set(['ta-output-contract','ta-output-integrity','ta-4h-deep-execution',
            'ta-history-window','ta-character-continuity','ta-reaction-dice-pool','ta-writing-brief','ta-cot-brief',gate]);
        for (const [id,row] of byId(stock)) {
            if (id === 'ta-mvu-payload') {
                const content = row.content.replace('before <ta_resolve>', 'before optional <ta_resolve>');
                assert.deepEqual(rows.get(id), { ...row, content });
            } else if (!edited.has(id)) assert.deepEqual(rows.get(id), row, id);
        }
        assert.deepEqual(input.extensions.regex_scripts.map(r => r.id), stock.extensions.regex_scripts.map(r => r.id));
        const expected = structuredClone(stock);
        const note = expected.extensions.regex_scripts.filter(r => /隐藏自纠/.test(r.scriptName));
        assert.equal(note.length, 1);
        note[0].findRegex = HISTORY_NOTE_REGEX;
        assert.equal(patchSafeRegex(expected), true);
        assert.deepEqual(input.extensions.regex_scripts, expected.extensions.regex_scripts);
    }
    // User changes must survive a second pass, including the shared build rule.
    rows.get('ta-haro-memory').content += '\n自定义标签';
    tc.epistemicGateByTier['4H'] = false;
    rows.get(gate).enabled = false;
    assert.deepEqual(patchTransAmPreset(input).preset, input);
    console.log('PASS 1.5.0.9 preset, optional writing, private draw, history, local import and rebuild');
}
