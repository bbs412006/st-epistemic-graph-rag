import assert from 'node:assert/strict';
import fs from 'node:fs';
import { patchNarrativePrompts, reviseHaroRule } from '../transam_prompts.js';
import { patchHistoryHandoff, upgradeHistoryFile } from '../transam_history.js';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';

// The previous plugin's whole, unmodified static rule. No host data or preset
// scripts are required to exercise fingerprinting in a clean checkout.
const previous = `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8: <ta_graph_delta> 正文、侧栏、变量更新后且在<ta_resolve>前仅一次，纯JSON，闭合</ta_graph_delta>。有<ta_time>则照抄，否则省略storyTime。OOC或续写不补时间。
{"present":["在场者"],"trackedNpcs":["重要具名者含提及"],"userPresent":["直接听到上条玩家发言者"],"storyTime":"故事时间","location":"地点","aliases":{"真名":["本轮明确专属别名"]},"facts":[{"id":"按本轮前缀","storyTime":"闪回跳时可选","content":"本轮已发生的客观事件","entities":["实体"],"keywords":["检索词"],"isSecret":false,"anchor":"正文3–6字可选","subtle":false,"requiresAbilities":[],"supersedesFactId":null,"state":{"entity":"实体","field":"condition|owner|relationship|location|other","value":"持久新状态"}}],"grants":[{"npcId":"人物","factId":"事实id","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","sourceNpc":null,"confidence":1,"distortedContent":null,"noticedCue":null,"basisFactIds":[]}]}
选项、设想、传闻与单纯提及不作事实。玩家未说出口的心声对NPC 0%可见，不入图或授权。无新事实时facts和grants填[]，仍按实填 present 和 userPresent。仅授权亲历、目击或获告的具名者，在场不等于知情。迹象与隐情分开，subtle为真填察觉机会noticedCue，推断用basisFactIds引本人线索，转述写 sourceNpc，distortedContent限所闻版本。
仅持久变化填state，核实旧事实才填supersedesFactId。以下可选顶层数组仅记变化，禁编能力。约定须有明确知情者，重提不算履行。
profilePatches:[{"npc":"","role":"","appearance":"","status":"","publicTraits":"","privateTraits":""}]
relations:[{"from":"","to":"","stance":"","trust":"","note":"单向印象"}]
commitments:[{"action":"add|fulfill|cancel","id":"","content":"","knowers":["知情者"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[]}]
另行转述可附 <graph_op>{"type":"TELL","from":"告知者","to":"听者","factId":"f1","text":"所述内容","isFalseRumor":false}</graph_op>。
</ta_rule_haro_memory>`;
const version = '1.5.0.9';
const id = 'ta-haro-memory';
const next = reviseHaroRule(previous, version);
assert.notEqual(next, previous);
assert.equal(reviseHaroRule(next, version), next);
assert.equal(reviseHaroRule(previous, '1.5.0.4'), previous);
const custom = previous.replace('在场者', '知情者');
assert.equal(custom.length, previous.length);
assert.equal(reviseHaroRule(custom, version), custom);
assert.equal(reviseHaroRule(previous.replaceAll('\n', '\r\n'), version), next.replaceAll('\n', '\r\n'));
assert.ok(next.length <= 1559, '4H static prompt budget');
assert.equal(next.match(/<ta_graph_delta>/g).length, 1);
assert.equal(next.match(/<\/ta_graph_delta>/g).length, 1);
assert.match(next, /Slot 8: <ta_graph_delta>.*仅一次/);
assert.doesNotMatch(next, /ta_resolve/);
assert.match(next, /玩家未说出口的心声不入图或授权/);
const schema = JSON.parse(next.split('\n').find(line => line.startsWith('{"present"')));
assert.match(schema.userPresent[0], /直接听到上条用户发言的NPC/);
assert.deepEqual(Object.keys(schema.grants[0]).sort(), ['basisFactIds','distortedContent','factId','noticedCue','npcId','quote','sourceNpc','sourceType']);
assert.match(schema.grants[0].sourceNpc, /转述者/);
assert.match(schema.grants[0].distortedContent, /转述.*误信.*推断.*本人版/);
assert.match(next, /personaGrants:\[\{"factId".*"sourceType".*"quote":"本轮正文含主角名或明确你\/我的获知原句".*只引事实.*勿另总结.*旁白或userPresent不授权/);
assert.match(next, /relations:.*"stance":"原文态度".*单向印象.*from为user.*上条用户本人.*具名者.*"evidence":"原话".*AI代写、选项或心理推断/);
assert.equal(next.match(/personaGrants/g).length, 1);

for (const activeTier of ['4H','4N','4C']) {
    const p = {
        prompts:[{identifier:id, enabled:false, content:previous, injection_depth:4}],
        extensions:{transam_console:{presetVersion:version, activeTier, customPromptsByTier:{[activeTier]:{[id]:custom}}}},
    };
    const expected = structuredClone(p);
    expected.prompts[0].content = next;
    assert.equal(patchNarrativePrompts(p), true);
    assert.deepEqual(p,expected);
    assert.equal(patchNarrativePrompts(p), false);
    p.prompts[0].content = custom;
    assert.equal(patchNarrativePrompts(p), false);
    p.prompts.push({id, content:previous});
    assert.equal(patchNarrativePrompts(p), false, 'ambiguous rows must remain intact');
}

// Both upgraders should apply only the shared handoff and prompt migrations.
if (process.argv[2]) {
    const input = fs.readFileSync(process.argv[2], 'utf8');
    const expected = JSON.parse(input);
    const row = expected.prompts.find(r => r.identifier === id);
    assert.equal(row.content, previous);
    row.content = next;
    const applied = ['P31:followups', 'P19:history-owner'];
    if (patchNarrativePrompts(expected)) applied.push('P20:continuity-prompts');
    applied.push('P32:followup-review', 'P33:play-safety');
    const changes = patchHistoryHandoff(expected, () => '');
    assert.equal(changes.historyChanged, true);
    assert.equal(changes.promptsChanged, true);
    const cli = patchTransAmPreset(JSON.parse(input));
    assert.deepEqual(cli.report.applied, applied);
    assert.deepEqual(cli.preset, expected);
    const panel = await upgradeHistoryFile(input);
    assert.equal(panel.promptsChanged, true);
    assert.equal(panel.reviewReady, true);
    assert.deepEqual(JSON.parse(panel.json), expected);
    assert.equal((await upgradeHistoryFile(panel.json)).promptsChanged, false);
    assert.deepEqual(patchTransAmPreset(expected).report.applied, []);
    if (process.argv[3]) assert.deepEqual(JSON.parse(fs.readFileSync(process.argv[3], 'utf8')), expected);
}
console.log('PASS P31 persona evidence, relation authorship, P27 upgrade, custom rules and 4H budget');
