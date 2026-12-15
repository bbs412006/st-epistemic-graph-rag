import assert from 'node:assert/strict';
import fs from 'node:fs';
import { patchNarrativePrompts as patch } from '../transam_prompts.js';

const character = 'ta-character-continuity';
const archive = 'ta-history-window';
const ids = [character, archive];
const packs = ['common4H4N', 'common4A4C', 'override4A'];
const row = (p, id) => p.prompts.find(r => (r.id ?? r.identifier) === id);
const config = p => p.extensions.transam_console;

function unchanged(input) {
    const before = structuredClone(input);
    assert.equal(patch(input), false);
    assert.deepEqual(input, before);
}

// A matching title, tag, or old anchor inside user text never authorizes a rewrite.
const custom = '<ta_rule_character_continuity>Knowledge stays distinct: my rule. Carry promises,</ta_rule_character_continuity>';
for (const input of [null, {}, {prompts: []}, {
    prompts: [{id: character, content: custom}, {identifier: archive, content: 'My record'}],
    extensions: {transam_console: {presetVersion:'1.5.0.4', tierPacks: {common4H4N: {[character]: custom}}}},
}]) unchanged(input);

// The optional input is read only, never executed. The distributable is not
// committed with the plugin, so a source checkout can run the synthetic checks.
const file = process.argv[2] || new URL('../dist/TRANS-AM-v1.5.0.4-haro.json', import.meta.url);
if (process.argv[2] || fs.existsSync(file)) {
    const original = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const updated = structuredClone(original);
    const old = config(original).tierPacks;
    const next = config(updated).tierPacks;
    const hasHaro = old.common4H4N[character].includes('[HARO CHARACTER KNOWLEDGE]');
    const fresh = !old.common4H4N[character].includes('Repeated hearsay stays secondhand.');
    assert.equal(patch(updated), fresh);
    unchanged(updated);

    // No changes to switches, scripts, other prompts or custom overrides.
    const expected = structuredClone(original);
    if (row(expected, 'ta-haro-memory')) {
        const content = row(updated, 'ta-haro-memory').content;
        assert.match(content, /仍按实填 present 和 userPresent/);
        assert.match(content, /转述写 sourceNpc/);
        assert.doesNotMatch(content, /本轮无新事实时输出空数组/);
        row(expected, 'ta-haro-memory').content = content;
    }
    for (const id of ids) {
        row(expected, id).content = row(updated, id).content;
        assert.equal(row(updated, id).content, next.common4H4N[id]);
        for (const pack of packs) config(expected).tierPacks[pack][id] = next[pack][id];
    }
    assert.deepEqual(updated, expected);
    for (const pack of packs) {
        const c = next[pack][character];
        const a = next[pack][archive];
        assert.match(c, /latest action or line on this branch/);
        assert.match(c, /what they last learned, even if now outdated/);
        assert.match(c, /Forgetting needs a story cause/);
        assert.match(c, /Repeated hearsay stays secondhand/);
        assert.match(c, /perception still depends on attention/);
        assert.match(c, /Show memory through choices and speech/);
        assert.equal(c.split('[HARO CHARACTER KNOWLEDGE]').length, hasHaro ? 2 : 1);
        if (hasHaro) assert.match(c, /named recipients.*private recall.*cannot erase direct experience/);
        assert.doesNotMatch(c, /only confirmed developments enter continuity|omit unlisted private facts|INFERENCE ENTROPY CAP/);
        assert.match(a, /who told whom which version/);
        assert.match(a, /resulting state and any action still in progress/);
        assert.match(a, /<ta_user_record>/);
        assert.doesNotMatch(a, /5-floor|\.\. When relevant|; When relevant/);
        if (fresh) {
            const delta = c.length + a.length - old[pack][character].length - old[pack][archive].length;
            assert.ok(delta < (pack === 'common4H4N' ? 300 : 0), 'keep each tier concise');
        }
    }

    // Mirror the real getFactoryPackContent fallback. 4N consults common4A4C first.
    for (const [tier, source] of Object.entries({ '4H': packs[0], '4N': packs[1], '4C': packs[1], '4A': packs[2] })) {
        const live = {
            prompts: ids.map(id => ({id, content: old[source][id].replaceAll('\n', '\r\n'), enabled: false})),
            extensions: {transam_console: {activeTier:tier, presetVersion:'1.5.0.4'}},
        };
        assert.equal(patch(live), fresh);
        for (const id of ids) assert.deepEqual(row(live,id), {id, content: next[source][id].replaceAll('\n','\r\n'), enabled:false});
        unchanged(live);
    }
    const modified = structuredClone(original);
    if (row(modified, 'ta-haro-memory')) row(modified, 'ta-haro-memory').content += '\nCustom rule';
    config(modified).customPromptsByTier = { '4H': { [character]: custom, [archive]: old.common4H4N[archive] } };
    const overrides = structuredClone(config(modified).customPromptsByTier);
    const customRule = row(original, character).content.replace('Persona core', 'Special core');
    row(modified, character).content = customRule;
    config(modified).tierPacks.override4A[archive] += '\nCustom timing rule';
    patch(modified);
    if (row(modified, 'ta-haro-memory')) assert.match(row(modified, 'ta-haro-memory').content, /Custom rule$/);
    assert.equal(row(modified, character).content, customRule);
    assert.deepEqual(config(modified).customPromptsByTier, overrides);
    assert.equal(config(modified).tierPacks.override4A[archive], old.override4A[archive] + '\nCustom timing rule');
    assert.equal(row(modified, archive).content, row(updated, archive).content);
    config(original).presetVersion = '1.5.0.5';
    unchanged(original);
    console.log('TRANS-AM stock presets and four tier paths passed');
}
console.log('TRANS-AM custom prompt preservation passed');
