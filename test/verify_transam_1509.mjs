import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { applyHaroGateSettings, isHaroLegacyFactory, patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';
import { upgradeHistoryFile } from '../transam_history.js';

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

// Optional local upstream input lets maintainers exercise the whole build
// without checking in author presets. Do not execute embedded scripts here.
const file = new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url);
if (fs.existsSync(file) || process.argv[2]) {
    const load = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const stock = process.argv[2] ? load(process.argv[2]) : null;
    const input = stock ? patchTransAmPreset(stock).preset : load(file);
    const byId = p => new Map(p.prompts.map(row => [row.identifier, row]));
    const rows = byId(input);
    const tc = input.extensions.transam_console;
    assert.equal(tc.presetVersion, '1.5.0.9');
    assert.equal(tc.activeTier, '4H');
    assert.deepEqual(tc.epistemicGateByTier, defaults);
    assert.equal(rows.get(gate).enabled, true);
    assert.equal(rows.get('ta-haro-memory').enabled, false);
    assert.deepEqual(Object.keys(tc.tierPacks).sort(), ['common4A4C','common4H4N','override4N']);
    assert.ok(rows.has('ta-style-lightnovel') && rows.has('ta-player-semi'));
    const scripts = input.extensions.tavern_helper.scripts;
    for (const script of scripts) new vm.Script(script.content);
    const consoleScript = scripts.find(s => s.content.includes('P21-knowledge-gate')).content;
    assert.match(consoleScript, /semi: on\('ta-player-semi'\)/);
    assert.equal(consoleScript.split('/* P16-ruby-writing */').length, 2);
    assert.match(consoleScript, /applyHaroGateSettings\(targetPreset, cp\.epistemicGateByTier/);
    assert.match(consoleScript, /applyHaroGateSettings\(targetPreset, oldExt\.epistemicGateByTier/);
    assert.ok(scripts.some(s => s.content.includes('P20-recent-alignment')));
    assert.ok(scripts.some(s => s.content.includes('/* haro private decision transport */')));
    assert.ok(scripts.some(s => s.content.includes('/* haro private draw */')));
    assert.doesNotMatch(JSON.stringify(input), /registerFunctionTool|saveFunctionToolInvocations|TRANS-AM 决策抽签/);
    const again = patchTransAmPreset(input);
    assert.deepEqual(again.report.applied, []);
    assert.deepEqual(again.preset, input);
    const panel = await upgradeHistoryFile(JSON.stringify(input));
    assert.equal(panel.filename, 'TRANS-AM-v1.5.0.9-haro.json');
    assert.deepEqual(JSON.parse(panel.json), input);
    if (stock) {
        if (fs.existsSync(file)) assert.deepEqual(load(file), input);
        const edited = new Set(['ta-output-contract','ta-output-integrity','ta-4h-deep-execution',
            'ta-history-window','ta-character-continuity',gate]);
        for (const [id,row] of byId(stock)) if (!edited.has(id)) assert.deepEqual(rows.get(id), row, id);
        assert.deepEqual(input.extensions.regex_scripts.map(r => r.id), stock.extensions.regex_scripts.map(r => r.id));
        const changed = input.extensions.regex_scripts.filter((r, i) =>
            JSON.stringify(r) !== JSON.stringify(stock.extensions.regex_scripts[i]));
        assert.equal(changed.length, 1);
        assert.match(changed[0].scriptName, /隐藏自纠/);
    }
    // User changes must survive a second pass, including the shared build rule.
    rows.get('ta-haro-memory').content += '\n自定义标签';
    tc.epistemicGateByTier['4H'] = false;
    rows.get(gate).enabled = false;
    assert.deepEqual(patchTransAmPreset(input).preset, input);
    console.log('PASS 1.5.0.9 preset, optional writing, private draw, history, local import and rebuild');
}
