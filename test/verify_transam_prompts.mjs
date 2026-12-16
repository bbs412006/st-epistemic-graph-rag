import assert from 'node:assert/strict';
import fs from 'node:fs';
import { patchNarrativePrompts as patch, reviseHaroRule } from '../transam_prompts.js';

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

function verifyLegacy(original) {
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

const gate = 'ta-4a-epistemic-gate';
const pool = 'ta-reaction-dice-pool';
const memory = 'ta-haro-memory';
const authority = "HARO KNOWLEDGE AUTHORITY: When [HARO CHARACTER KNOWLEDGE] is present in context, each character's known facts are strictly governed by it; omit unlisted private facts even if mentioned in global summaries.";

function verifyMainline(original) {
    const fresh = config(original).tierPacks.common4H4N[character].includes('Persona core');
    const oldDice = !row(original, pool).content.includes('单次抽签');
    const oldMemory = row(original, memory)?.content;
    const oldGraph = reviseHaroRule(oldMemory, '1.5.0.9') !== oldMemory;
    const expected = structuredClone(original);
    const updated = structuredClone(original);
    assert.equal(patch(updated), fresh || oldDice || oldGraph);
    unchanged(updated);
    const next = config(updated).tierPacks;
    const hasHaro = Boolean(row(original, memory));
    for (const id of [...ids, pool, 'ta-writing-brief', 'ta-cot-brief']) {
        row(expected, id).content = row(updated, id).content;
        if (id === 'ta-cot-brief') {
            config(expected).factorySharedPrompts[id] = config(updated).factorySharedPrompts[id];
        } else {
            assert.equal(row(updated, id).content, next.common4H4N[id]);
            for (const pack of packs.slice(0,2)) if (id in next[pack]) config(expected).tierPacks[pack][id] = next[pack][id];
        }
    }
    for (const id of ['ta-writing-brief', 'ta-cot-brief']) assert.doesNotMatch(row(updated,id).content, /R1=\d+/);
    if (hasHaro) row(expected, memory).content = row(updated, memory).content;
    assert.deepEqual(updated, expected, 'switches, other entries, scripts and overrides must be unchanged');

    // Match getFactoryPackContent. A legacy key name is still shared by 4N and 4C.
    for (const tier of ['4H', '4N', '4C']) {
        const effective = (tp, id) => tier === '4H' ? tp.common4H4N[id]
            : tier === '4C' ? tp.common4A4C[id]
            : tp.override4N[id] ?? tp.common4A4C[id] ?? tp.common4H4N[id];
        const c = effective(next, character);
        const a = effective(next, archive);
        const dice = effective(next, pool);
        assert.equal(dice.length <= 672, true, 'do not grow the 4H dice prompt');
        assert.match(dice, /HARO CHARACTER KNOWLEDGE.*单向关系.*他人秘密/);
        assert.match(dice, /续写不重抽/);
        assert.match(dice, /半抢话与防抢话均留给玩家/);
        assert.deepEqual([...dice.matchAll(/R(\d)=\{\{roll 1d100\}\}/g)].map(x=>x[1]), ['1','2','3','4']);
        assert.equal(effective(next, gate).length, tier === '4H' ? 402 : 645);
        assert.match(effective(next,gate), /surface identity, probe, or misread/);
        assert.match(effective(next,'ta-player-semi'), /never log AI-expanded continuity in <ta_user_record>/);
        assert.equal(c.split('[HARO CHARACTER KNOWLEDGE]').length, hasHaro ? 2 : 1);
        assert.match(c, /遗忘须有因|Forgetting needs a story cause/);
        assert.match(c, /亲耳听到转述|Repeated hearsay stays secondhand/);
        assert.match(c, /不越权替玩家决定|choice reserved for {{user}}/);
        assert.match(c, /试探、误判或查证|misread a clue through their own biases/);
        assert.match(a, /AI扩写不入此项|excluding AI-expanded actions and dialogue/);
        assert.match(a, /谁缺席或在猜|who missed the event/);
        assert.match(a, /10月14日 14:00—14:20/);
        assert.match(a, /本轮补设时间基准/);
        assert.doesNotMatch(a, /第[12N]天|story-day format|5-floor/);
        if (tier !== '4H') assert.match(a, /陈岚答应10月15日15:00/);

        const live = {
            prompts: ids.map(id => ({id, enabled:false, content:effective(config(original).tierPacks,id).replaceAll('\n','\r\n')})),
            extensions:{transam_console:{activeTier:tier, presetVersion:'1.5.0.9'}},
        };
        assert.equal(patch(live), fresh);
        for (const id of ids) assert.equal(row(live,id).content, effective(next,id).replaceAll('\n','\r\n'));
        unchanged(live);
    }
    if (hasHaro) {
        const rule = row(updated,memory).content;
        assert.match(rule, /Slot 8: <ta_graph_delta>/);
        assert.match(rule, /有<ta_time>则照抄，否则省略storyTime。OOC或续写不补时间/);
        assert.match(rule, /在场不等于知情/);
        assert.match(rule, /仍按实填 present 和 userPresent/);
        const schema = JSON.parse(rule.split('\n').find(s => s.startsWith('{"present"')));
        assert.equal(schema.facts[0].supersedesFactId, null);
        for (const key of ['sourceType','sourceNpc','distortedContent','noticedCue','basisFactIds','quote']) {
            assert.ok(Object.hasOwn(schema.grants[0],key));
        }
        for (const key of ['profilePatches','relations','commitments']) assert.ok(rule.includes(key + ':['));
        // P2/P3/P4 are the three Haro lines outside these entries. Include even
        // the optional graph build prompt when comparing with stock 4H.
        const sum = next.common4H4N[character].length + next.common4H4N[archive].length + rule.length;
        assert.ok(sum + 573 <= 1398 + 1659, 'do not grow the original peak text with inline graph building');
    }

    const modified = structuredClone(original);
    row(modified,character).content += '\nCustom character rule';
    const settings = config(modified);
    row(modified,pool).content += ' My own dice';
    settings.customPromptsByTier['4C'] = { [pool]: 'My pool' };
    settings.tierPacks.common4A4C[archive] += '\nCustom clock';
    settings.customPromptsByTier['4N'] = { [character]:custom };
    settings.tierPacks.override4N[character] = custom;
    if (hasHaro) row(modified,memory).content += '\nCustom graph';
    patch(modified);
    assert.match(row(modified,character).content, /Custom character rule$/);
    assert.match(row(modified,pool).content, /My own dice$/);
    assert.equal(settings.customPromptsByTier['4C'][pool], 'My pool');
    assert.match(settings.tierPacks.common4A4C[archive], /Custom clock$/);
    assert.equal(settings.tierPacks.override4N[character], custom);
    assert.equal(settings.customPromptsByTier['4N'][character], custom);
    if (hasHaro) assert.match(row(modified,memory).content, /Custom graph$/);
    unchanged(modified);
}

// Simulate the P5 trailer and the original graph template before the new
// history hook runs. Parse preset text only, without running embedded scripts.
function withHaro(stock, template) {
    const p = structuredClone(stock);
    const append = text => text.replace('</ta_rule_character_continuity>', authority + '\n</ta_rule_character_continuity>');
    row(p, character).content = append(row(p, character).content);
    for (const pack of packs.slice(0,2)) {
        const entries = config(p).tierPacks[pack];
        entries[character] = append(entries[character]);
    }
    p.prompts.push(structuredClone(template));
    return p;
}

const customGraph = '<ta_rule_haro_memory>My rules</ta_rule_haro_memory>';
assert.equal(reviseHaroRule(customGraph,'1.5.0.9'), customGraph);
unchanged({prompts:[{identifier:memory,content:customGraph}],extensions:{transam_console:{presetVersion:'1.5.0.9'}}});
const files = process.argv.length > 2 ? process.argv.slice(2) : ['1.5.0.4','1.5.0.9']
    .map(v => new URL('../dist/TRANS-AM-v' + v + '-haro.json', import.meta.url))
    .filter(f => fs.existsSync(f));
const presets = files.map(file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
const template = presets.map(p => row(p, memory)).find(r => r?.content.includes('严格知情授权'));
for (const preset of presets) {
    const version = config(preset).presetVersion;
    if (version === '1.5.0.4') verifyLegacy(structuredClone(preset));
    else if (version === '1.5.0.9') {
        verifyMainline(preset);
        if (!row(preset,memory) && template) verifyMainline(withHaro(preset,template));
        console.log('TRANS-AM 1.5.0.9 three tiers, clock and player control passed');
    } else unchanged(preset);
}
console.log('TRANS-AM custom prompt preservation passed');
