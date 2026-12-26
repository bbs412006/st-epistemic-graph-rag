import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { bootHarness } from './host_fixture.mjs';
import { patchNarrativePrompts, reviseHaroRule, scopedGraphRule, stratifiedGraphRule } from '../transam_prompts.js';
import { upgradeHistoryFile } from '../transam_history.js';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';

const version = '1.6.0.18';
const id = 'ta-haro-memory';
const sha = x => createHash('sha256').update(x).digest('hex');
// Last shipped P36 from Haro 2.6.0–2.6.2, independent of the current factory.
const previous = `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8: <ta_graph_delta>一次纯JSON</ta_graph_delta>。storyTime照抄<ta_time>，缺则略。
约定伏笔仅归哈啰。按所知响应，勿强推。逐场核至结尾，小总结查漏。略纯景物和重复动作。离场改present，不知情限授权，不另记。持续公共变化用完整原句填content。
{"present":["在场者"],"trackedNpcs":["要角"],"userPresent":["听到上条用户发言者"],"storyTime":"","location":"","aliases":{"真名":["别名"]},"facts":[{"id":"按前缀","content":"事实短句","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"","factId":"","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"具名逐字原句","sourceNpc":"转述者","distortedContent":"转述误信推断本人版","noticedCue":"subtle必填","basisFactIds":["本人线索"]}]}
选项、假设、提及、玩家心声不入图。转述限所闻，沿用factId。在场≠知情，勿虚构知情人。迹象隐情分记。
无新增才填noNewFacts:true、facts:[]、grants:[]，仍记在场及听者。
facts可选importance=milestone|high|normal|low，主次数组focalEntities、secondaryEntities取自entities，均不授权。
换藏授本人ACTOR。anchor、requiresAbilities禁编。facts可附state{entity,field,value}、"narrative":{"key":"七号柜","status":"open","importance":2}，progress|partial|resolved沿用旧f号，禁顶层。
仅授NPC。主角user仅更新档案，facts附quote及state（含部位）。物名作entity，持有、所有、存放分记。独自履约附原句，knowers可空。
profilePatches:[{npc,role,appearance,status,publicTraits,privateTraits,quote}]
relations:[{from,to,"stance":"原态度",trust,note:单向印象}]。from为user仅据用户刚对具名者明示，附"evidence":"原话"，禁代写推断。
commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"沿用编号","content":"","knowers":["本次获知者"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","quote":"人事原句","factId":""}]。inform告知进展。重提、计划、到期不算履约失约。
</ta_rule_haro_memory>`;
const next = scopedGraphRule();

test('角色版 P36 将交接、身份及关系按人核实，保留档位、主角和约定的职责', () => {
    assert.ok(next.length <= 1559);
    assert.equal(next.match(/<ta_graph_delta>/g)?.length, 1);
    assert.equal(next.match(/<\/ta_graph_delta>/g)?.length, 1);
    const skeleton = JSON.parse(next.split('\n').find(line => line.startsWith('{"present"')));
    assert.ok(skeleton.grants[0].quote.includes('逐字原句'));
    assert.ok(skeleton.grants[0].sourceType.includes('INFERRED'));
    assert.match(next, /交接.*逐人|逐人.*交接/);
    assert.match(next, /迹象.*隐情|隐情.*迹象/);
    assert.match(next, /身份揭晓.*独立.*秘密|身份揭晓.*独立.*isSecret/);
    assert.match(next, /aliases.*(?:假名|面具).*自述|(?:假名|面具).*自述.*aliases/);
    assert.match(next, /relations:.*stance.*trust.*note.*evidence.*factId/);
    assert.match(next, /逐项照录，主角亦同/);
    assert.match(next, /主角与NPC同等建图授权（可用真名或user）/);
    assert.match(next, /commitments:.*reschedule.*inform.*knowers.*triggerItems/);
    assert.match(next, /逐场.*小总结.*查漏/);
});

test('P36 原厂部件仅针对 1.6.0.18 升级一次，兼容 CRLF、手改和重复条目', () => {
    assert.equal(sha(previous),'943ac50b6ece419af99e17d143b8f3d6d54e9e38aaeaf8cc79f1a3edc974d2d7');
    assert.notEqual(next, previous);
    for (const eol of ['\n','\r\n']) {
        const oldRule = previous.replaceAll('\n',eol), rule = next.replaceAll('\n',eol);
        assert.equal(reviseHaroRule(oldRule,version),rule);
        assert.equal(reviseHaroRule(rule,version),rule);
        assert.equal(reviseHaroRule(oldRule,'1.6.0.9'),oldRule);
        for (const c of [oldRule, rule]) {
            const custom = c.replace('原句','原文');
            assert.equal(reviseHaroRule(custom,version),custom);
        }
    }
    const preset = { extensions:{transam_console:{presetVersion:version}},
        prompts:[{id,content:previous},{identifier:id,content:previous}] };
    assert.equal(patchNarrativePrompts(preset),false);
    assert.deepEqual(preset.prompts.map(x=>x.content),[previous,previous]);
    preset.prompts.pop();
    assert.equal(patchNarrativePrompts(preset),true);
    assert.equal(preset.prompts[0].content,next);
    assert.equal(patchNarrativePrompts(preset),false);
});

if (process.env.HARO_16018_PRESET) test('已分发 2.6 预设原位升级仅改变一项固定提示，面板与工具输出一致', async () => {
    const file=readFileSync(process.env.HARO_16018_PRESET,'utf8');
    const preset=JSON.parse(file);
    const rows=preset.prompts.filter(x=>x.identifier===id);
    assert.equal(rows.length,1);
    assert.equal(rows[0].content,next);
    rows[0].content=previous;
    const before=JSON.stringify(preset,null,2);
    assert.equal(sha(before),'89c25a836189709514f65dc8c054d9f3fdf63387b322bbeda56e4f1f28790223');
    const panel=await upgradeHistoryFile(before);
    assert.equal(panel.promptsChanged,true);
    assert.ok(JSON.stringify(JSON.parse(panel.json),null,2)===file,'面板升级更改了其他字段');
    assert.ok(JSON.stringify(patchTransAmPreset(preset).preset,null,2)===file,'打包升级更改了其他字段');
    assert.equal((await upgradeHistoryFile(file)).promptsChanged,false);
    assert.deepEqual(patchTransAmPreset(JSON.parse(file)).report.applied,[]);
});

test('2.1.0.2 内联规则使用六类事实与逐字证据，保留对话视角、旧档和定制内容', () => {
    const rule = stratifiedGraphRule();
    const sample = JSON.parse(rule.split('\n').find(line => line.startsWith('{"present"')));
    assert.ok(rule.length <= 1559);
    assert.equal(sample.facts[0].category,'decision|reveal|transfer|state|relation|plot');
    assert.ok(sample.grants[0].quote.includes('逐字原句'));
    assert.doesNotMatch(rule,/quoteIds|personaGrants/);
    assert.match(rule,/主角与NPC同等建图授权.*台词里的我归说话者/);
    assert.match(rule,/仅在场或被提及不授权/);
    assert.equal(reviseHaroRule(next,'2.1.0.2'),rule);
    assert.equal(reviseHaroRule(next,'2.1.1.0'),rule);
    assert.equal(reviseHaroRule(next,'2.1.2.2'),rule);
    assert.equal(reviseHaroRule(next+'定制','2.1.0.2'),next+'定制');
    assert.equal(reviseHaroRule(next+'定制','2.1.1.0'),next+'定制');
    assert.equal(reviseHaroRule(next+'定制','2.1.2.2'),next+'定制');
    assert.equal(reviseHaroRule(rule,'2.1.0.2'),rule);
    assert.equal(reviseHaroRule(rule,'2.1.1.0'),rule);
    assert.equal(reviseHaroRule(rule,'2.1.2.2'),rule);
    assert.equal(reviseHaroRule(next,version),next);
});

test('1.6 与 2.1 四档最终请求只含一份 Slot 8，角色状态与可选判断随动态约束生效', async () => {
    const chat=[{is_user:false,name:'旁白',mes:'<ta_zh>沈星推门进来。</ta_zh>',swipe_id:0},
        {is_user:true,name:'林舟',mes:'我请沈星坐下。'}];
    const {idxSandbox:env,taBridgeObj:bridge,handlers}=await bootHarness({chat});
    const prompts=new Map();
    env.refreshMemoryPanel=()=>{}; // Only compose the outgoing packet; no DOM updates between simulated requests.
    env.setExtensionPrompt=(key,text)=>prompts.set(key,text);
    bridge.modules.haroMemory=true;
    const settings=env.getSettings();
    Object.assign(settings,{enabled:true,includeTags:'ta_zh',realtimeBuildMode:'inline',
        autoSeedProfileFromLore:false,autoJudgeRecall:false});
    for(const [presetVersion,rule] of [[version,previous],[version,next],['2.1.0.2',stratifiedGraphRule()],['2.1.1.0',stratifiedGraphRule()],['2.1.2.2',stratifiedGraphRule()]]) for(const activeTier of ['4H','HE','4N','4C']) {
        bridge.presetVersion=presetVersion;
        bridge.activeTier=activeTier;
        const allow=activeTier==='4H'||activeTier==='4C';
        settings.recallV2={...settings.recallV2,theoryOfMind:allow};
        prompts.clear();
        await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
        const data={type:'normal',messages:[
            {role:'system',content:rule},
            ...Array.from(prompts,([tag,content])=>({role:tag.endsWith('_build')?'user':'system',content})).filter(m=>m.content),
            {role:'user',__taFloor:1,content:chat[1].mes}
        ]};
        await handlers.get('chat_completion_settings_ready')(data);
        const text=data.messages.map(m=>m.content).join('\n');
        assert.ok(text.includes(rule));
        assert.equal(text.match(/<ta_rule_haro_memory>/gu)?.length,1);
        assert.equal(text.match(/roleStates:\[/gu)?.length??0,0);
        assert.equal(text.match(/beliefs:\[/gu)?.length??0,Number(allow));
        assert.match(text,/relations:.*evidence.*factId/);
        assert.match(text,/面具/);
    }
});
