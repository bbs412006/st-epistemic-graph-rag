import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { buildSilentTurnExtractionMessages } from '../lore_profile_sync.js';
import { upgradeHistoryFile } from '../transam_history.js';
import { upgradeRubyWriting } from '../transam_ruby.js';
import { patchNarrativePrompts, reviseHaroRule } from '../transam_prompts.js';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';

// The complete unmodified P28 rule. Changes to any part of this text belong
// to the user and must survive migration, even when the length is unchanged.
const p28 = `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8: <ta_graph_delta>正文、侧栏、更新后，<ta_resolve>前仅一次，纯JSON</ta_graph_delta>。有<ta_time>则照抄，否则省略storyTime。OOC或续写不补时间。
{"present":["在场NPC"],"trackedNpcs":["重要具名NPC含提及"],"userPresent":["直接听到上条用户发言的NPC"],"storyTime":"","location":"","aliases":{"真名":["专属别名"]},"facts":[{"id":"按本轮前缀","content":"本轮客观事件","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"NPC","factId":"id","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","sourceNpc":null,"distortedContent":null,"noticedCue":null,"basisFactIds":[]}]}
选项、设想、传闻、提及、玩家未说出口的心声不入图或授权。无新事实时facts和grants填[]，仍按实填 present 和 userPresent。在场不等于知情，只授有据者。隐情迹象分记，subtle为真填察觉机会noticedCue。推断用basisFactIds引本人线索，转述填sourceNpc。转述、误信、推断必填distortedContent本人版本。
事实可含storyTime、anchor、requiresAbilities（禁编能力），持久变更填state:{entity,field,value}，核实才填supersedesFactId。
下列顶层数组可选，只记变化。主角用user，非NPC。
personaGrants:[{"factId":"id","sourceType":"同上","quote":"本轮正文含主角名或明确你/我的获知原句"}]，同grants规则。只引事实，勿另总结，旁白或userPresent不授权。
profilePatches:[{"npc":"","role":"","appearance":"","status":"","publicTraits":"","privateTraits":""}]
relations:[{"from":"","to":"","stance":"原文态度","trust":"","note":"单向印象"}]。from为user仅限上条用户本人对具名者明示态度，必附"evidence":"原话"，禁据AI代写、选项或心理推断。
commitments:[{"action":"add|fulfill|cancel","id":"","content":"","knowers":["明确知情者"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[]}]，重提非履行。
NPC转述可附<graph_op>{"type":"TELL","from":"A","to":"B","factId":"f1","text":"所说原话","isFalseRumor":false}</graph_op>。
</ta_rule_haro_memory>`;
const version = '1.5.0.9';
const id = 'ta-haro-memory';
const next = reviseHaroRule(p28, version);
const custom = p28.replace('本轮客观事件', '我的专用条目');

test('P28 共享建图规则可升级，兼容旧版、换行和同长度手改', () => {
    assert.ok(next.length <= 1559);
    assert.match(next, /^<ta_rule_haro_memory>\s*<!-- haro-bridge v1 -->/);
    assert.notEqual(next, p28);
    assert.equal(reviseHaroRule(next, version), next);
    assert.equal(reviseHaroRule(p28, '1.5.0.4'), p28);
    assert.equal(reviseHaroRule(p28.replaceAll('\n','\r\n'), version), next.replaceAll('\n','\r\n'));
    assert.equal(custom.length, p28.length);
    assert.equal(reviseHaroRule(custom, version), custom);
    for (const activeTier of ['4H','4N','4C']) {
        const preset = {
            prompts: [{identifier:id, enabled:true, content:p28, injection_depth:4}],
            extensions: {transam_console:{presetVersion:version, activeTier, customPromptsByTier:{[activeTier]:{[id]:custom}}}},
        };
        const expected = structuredClone(preset);
        expected.prompts[0].content = next;
        assert.equal(patchNarrativePrompts(preset), true);
        assert.deepEqual(preset, expected);
        assert.equal(patchNarrativePrompts(preset), false);
    }
});

test('P30 与静默建图使用同一获知证据、约定更新和伏笔进展协议', () => {
    const silent = buildSilentTurnExtractionMessages({personaName:'林舟'})[0].content;
    for (const text of [next, silent]) {
        const schema = JSON.parse(text.split('\n').find(line => /^\{.*"grants":\[/.test(line)));
        assert.match(schema.grants[0].quote, /获知原句/);
        assert.match(text, /否定/);
        assert.match(text, /假设/);
        assert.match(text, /离场/);
        assert.match(text, /narrative.*key.*status.*open\|progress\|partial\|resolved.*importance/);
        assert.equal(text.match(/commitments:\[/g).length, 1);
        const c = JSON.parse(text.match(/commitments:\[(\{.+?\})\]/)[1]);
        assert.equal(c.action, 'add|progress|partial|reschedule|fulfill|cancel|breach|inform');
        assert.match(c.id, /沿用.*编号/);
        assert.match(c.knowers[0], /本次.*获知者/);
        assert.match(c.quote, /原句/);
        assert.equal(typeof c.factId, 'string');
        assert.equal(typeof c.condition, 'string');
        assert.ok(Array.isArray(c.triggerItems) && Array.isArray(c.withNpcs));
        assert.ok(Object.hasOwn(c, 'triggerTime') && Object.hasOwn(c, 'triggerLocation'));
        assert.match(text, /重提、计划、到期不算履约或失约/);
    }
    assert.match(next, /与三红去重.*各按所知不强推/);
});

// Optional release smoke test. Supply the output first, then any complete
// original Haro presets. No embedded scripts are executed.
if (process.argv.length > 3) {
    test('完整预设从原附件、P27、P28、P29 升级与交付件一致，且保留定制', async () => {
        const read = path => fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
        const expected = JSON.parse(read(process.argv[2]));
        const rule = p => p.prompts.find(row => row.identifier === id);
        assert.equal(rule(expected).content, next);
        assert.deepEqual(patchTransAmPreset(expected).report.applied, []);
        assert.deepEqual(JSON.parse((await upgradeHistoryFile(JSON.stringify(expected))).json), expected);
        for (const path of process.argv.slice(3)) {
            const raw = read(path);
            const input = JSON.parse(raw);
            const cli = patchTransAmPreset(input);
            assert.deepEqual(cli.preset, expected);
            assert.deepEqual(JSON.parse((await upgradeHistoryFile(raw)).json), expected);
            if (rule(input).content !== p28) continue;
            const consoleScript = input.extensions.tavern_helper.scripts.find(s => s.content.includes('/* P16-ruby-writing */'));
            const updated = upgradeRubyWriting(consoleScript.content);
            const applied = ['P30:scene-review'];
            if (updated !== consoleScript.content) applied.push('P19:history-owner');
            assert.deepEqual(cli.report.applied, applied);
            consoleScript.content = updated;
            rule(input).content = next;
            assert.deepEqual(input, expected);
            rule(input).content = custom;
            assert.deepEqual(patchTransAmPreset(input).preset, input);
            assert.deepEqual(JSON.parse((await upgradeHistoryFile(JSON.stringify(input))).json), input);
        }
    });
}
