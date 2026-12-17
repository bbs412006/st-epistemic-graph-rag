import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { patchFollowupContract, patchFollowupTrailers, patchNarrativePrompts, reviseHaroRule } from '../transam_prompts.js';
import { upgradeHistoryFile, upgradePlaySafety } from '../transam_history.js';
import { patchFollowupOwner } from '../transam_followups.js';
import { patchFollowupReview } from '../transam_followup_review.js';
import { upgradeRubyWriting } from '../transam_ruby.js';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';

// Complete shipped P29 rule, used to distinguish stock 4H/4N/4C content
// from same-length user edits. No external preset needed in CI.
const p29 = `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8: <ta_graph_delta>更新后<ta_resolve>前仅一次纯JSON</ta_graph_delta>。有<ta_time>则照抄，否则省略storyTime。OOC或续写不补时间。
{"present":["在场NPC"],"trackedNpcs":["重要人物含提及"],"userPresent":["直接听到上条用户发言的NPC"],"storyTime":"","location":"","aliases":{"真名":["专属别名"]},"facts":[{"id":"按前缀","content":"本轮事实","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"","factId":"","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"具名获知原句","sourceNpc":"转述者","distortedContent":"转述误信推断填本人版","noticedCue":"subtle必填","basisFactIds":["推断据本人线索"]}]}
选项、假设、传闻、提及、玩家未说出口的心声不入图或授权。无事填[]，仍按实填 present 和 userPresent。在场不等于知情，排除否定、离场。迹象隐情分记。
事实可附storyTime、anchor、requiresAbilities禁编、持久state{entity,field,value}、伏笔narrative{key:复用,status:open|progress|partial|resolved,importance:1–3}。
顶层仅记有据变化。主角用user。
personaGrants:[{"factId":"","sourceType":"","quote":"本轮正文含主角名或明确你/我的获知原句"}]只引事实勿另总结，旁白或userPresent不授权。
profilePatches:[{npc,role,appearance,status,publicTraits,privateTraits}]
relations:[{from,to,"stance":"原文态度",trust,note:单向印象}]。from为user仅据上条用户本人对具名者明示，附"evidence":"原话"，禁据AI代写、选项或心理推断。
commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"沿用编号","content":"","knowers":["本次获知者"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","quote":"含人和事原句","factId":""}]。inform告知进展。重提、计划、到期不算履约或失约。与三红去重，各按所知不强推。
可附<graph_op>{"type":"TELL","from":"A","to":"B","factId":"f1","text":"原话","isFalseRumor":false}</graph_op>
</ta_rule_haro_memory>`;
const id = 'ta-haro-memory';
const version = '1.5.0.9';
const custom = p29.replace('本轮事实', '自定事实');
const p31 = reviseHaroRule(p29, version);

test('P31 在原 Slot 8 中逐场核对六类关键变化，使用正文原句核验获知版本', () => {
    assert.ok(p31.length <= 1559);
    assert.notEqual(p31, p29);
    assert.equal(p31.match(/<ta_graph_delta>/g).length, 1);
    assert.equal(p31.match(/<\/ta_graph_delta>/g).length, 1);
    assert.match(p31, /逐场.*正文.*结尾.*物品易手.*身份伤势.*约定.*泄密转述.*关系.*伏笔/);
    assert.match(p31, /小总结仅查漏.*据正文.*谁如何获知/);
    assert.match(p31, /传闻限所闻.*转述旧事用原factId/);
    assert.match(p31, /事实和知情均无新增才填noNewFacts:true、facts:\[\]、grants:\[\]/);
    assert.match(p31, /在场不等于知情.*否定、离场.*迹象隐情分记/);
    const schema = JSON.parse(p31.split('\n').find(line => line.startsWith('{"present"')));
    assert.match(schema.facts[0].content, /原文事实短句/);
    assert.match(schema.grants[0].quote, /具名获知原句/);
    assert.match(schema.grants[0].distortedContent, /本人版/);
    assert.match(schema.grants[0].sourceType, /HEARSAY.*RUMOR_FALSE/);
    assert.equal(schema.noNewFacts, undefined, '不能将无新增设为正常事实的默认值');
});

test('P29 升级保留三个档位的自定义内容、开关、行序、换行及原有注入深度', () => {
    assert.equal(custom.length, p29.length);
    assert.equal(reviseHaroRule(custom, version), custom);
    for (const other of ['1.5.0.4', '1.5.0.8', '1.5.1.0']) assert.equal(reviseHaroRule(p29, other), p29);
    for (const tier of ['4H','4N','4C']) for (const field of ['id', 'identifier']) {
        const row = {[field]:id, content:p29.replaceAll('\n','\r\n'), enabled:tier === '4H', injection_depth:4};
        const preset = {
            prompts: [{identifier:'ta-output-contract',content:'custom'}, row],
            prompt_order: [{order:[{identifier:id,enabled:false}]}],
            extensions: {transam_console:{presetVersion:version,activeTier:tier,
                customPromptsByTier:{[tier]:{[id]:custom}}}}
        };
        const expected = structuredClone(preset);
        expected.prompts[1].content = p31.replaceAll('\n','\r\n');
        assert.equal(patchNarrativePrompts(preset), true);
        assert.deepEqual(preset, expected);
        assert.equal(patchNarrativePrompts(preset), false);
        row.content = custom;
        assert.equal(patchNarrativePrompts(preset), false);
        preset.prompts.push({identifier:id,content:p29});
        assert.equal(patchNarrativePrompts(preset), false, '冲突行不应被猜测性改写');
    }
});

// Optional smoke test on a complete 1.8.0 companion preset and the produced file.
// Only parse preset data. Do not execute any embedded code.
if (process.argv[2]) {
    test('完整 P29 配套预设从命令行和面板升级结果一致，重复升级与同长度改写均安全', async () => {
        const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
        const input = read(process.argv[2]);
        const row = p => p.prompts.find(r => (r.id ?? r.identifier) === id);
        assert.equal(row(input).content, p29);
        for (const content of [p29,custom]) for (const useId of [false,true]) {
            const p = structuredClone(input);
            row(p).content = content;
            if (useId) {
                row(p).id = id;
                delete row(p).identifier;
            }
            const expected = structuredClone(p);
            row(expected).content = content === p29 ? p31 : custom;
            // The stock Slot 8 and MVU trailers migrate even when the memory rule is custom.
            assert.equal(patchFollowupTrailers(expected), true);
            const ui = await upgradeHistoryFile(JSON.stringify(p));
            const cli = patchTransAmPreset(p);
            assert.equal(ui.historyChanged, true);
            assert.equal(ui.promptsChanged, true);
            assert.deepEqual(cli.report.applied, ['P31:followups', 'P19:history-owner', 'P32:followup-review', 'P33:play-safety']);
            // Apply the expected stock migrations independently of the CLI.
            const scripts = expected.extensions.tavern_helper.scripts;
            const kernel = scripts.find(s => s.content.includes('function taConvergeDuplicateStoryAndAuditDrafts('));
            kernel.content = patchFollowupContract(kernel.content);
            const consoleScript = scripts.find(s => s.content.includes('/* P16-ruby-writing */'));
            consoleScript.content = patchFollowupReview(patchFollowupContract(patchFollowupOwner(upgradeRubyWriting(consoleScript.content))));
            assert.match(consoleScript.content, /P31-haro-event-summary/);
            assert.match(consoleScript.content, /P32-haro-review/);
            assert.deepEqual(upgradePlaySafety(expected).missing, []);
            assert.deepEqual(cli.preset, expected);
            assert.deepEqual(JSON.parse(ui.json), expected);
            assert.deepEqual(patchTransAmPreset(expected).report.applied, []);
            assert.deepEqual(JSON.parse((await upgradeHistoryFile(ui.json)).json), expected);
            if (process.argv[3] && content === p29 && !useId) assert.deepEqual(read(process.argv[3]), expected);
        }
    });
}
