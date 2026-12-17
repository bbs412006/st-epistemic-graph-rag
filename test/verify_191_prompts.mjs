import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { patchFollowupContract, patchFollowupTrailers, patchNarrativePrompts, reviseHaroRule } from '../transam_prompts.js';

// Stock P30 entry. The migration must match the whole rule, not just its tags.
const p30 = `<ta_rule_haro_memory>
<!-- haro-bridge v1 -->
Slot 8: <ta_graph_delta>更新后<ta_resolve>前仅一次纯JSON</ta_graph_delta>。有<ta_time>则照抄，否则省略storyTime。OOC或续写不补时间。
逐场核对正文至结尾，查物品易手、身份伤势、约定、泄密转述、关系及伏笔。小总结仅查漏，逐事据正文记结果及谁如何获知。
{"present":["在场NPC"],"trackedNpcs":["要角含提及"],"userPresent":["直接听到上条用户发言的NPC"],"storyTime":"","location":"","aliases":{"真名":["专属别名"]},"facts":[{"id":"按前缀","content":"原文事实短句","entities":[],"keywords":[],"isSecret":false,"supersedesFactId":null}],"grants":[{"npcId":"","factId":"","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"具名获知原句","sourceNpc":"转述者","distortedContent":"转述误信推断填本人版","noticedCue":"subtle必填","basisFactIds":["推断据本人线索"]}]}
选项、假设、提及、玩家未说出口的心声不入图或授权。传闻限所闻，转述旧事用原factId。在场不等于知情，排除否定、离场。迹象隐情分记。
事实和知情均无新增才填noNewFacts:true、facts:[]、grants:[]，仍按实填 present 和 userPresent。
事实可附storyTime、anchor、requiresAbilities禁编、持久state{entity,field,value}、伏笔narrative{key:复用,status:open|progress|partial|resolved,importance:1–3}。
主角用user。
personaGrants:[{"factId":"","sourceType":"","quote":"本轮正文含主角名或明确你/我的获知原句"}]只引事实勿另总结，旁白或userPresent不授权。
profilePatches:[{npc,role,appearance,status,publicTraits,privateTraits}]
relations:[{from,to,"stance":"原文态度",trust,note:单向印象}]。from为user仅据上条用户本人对具名者明示，附"evidence":"原话"，禁据AI代写、选项或心理推断。
commitments:[{"action":"add|progress|partial|reschedule|fulfill|cancel|breach|inform","id":"沿用编号","content":"","knowers":["本次获知者"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[],"condition":"","quote":"含人和事原句","factId":""}]。inform告知进展。重提、计划、到期不算履约或失约。与三红去重，各按所知不强推。
</ta_rule_haro_memory>`;
const version = '1.5.0.9';
const memory = 'ta-haro-memory';
const contract = 'ta-output-contract';
const margin = 'ta-4h-deep-execution';
const mvu = 'ta-mvu-payload';
const crlf = text => text.replaceAll('\n', '\r\n');

test('P30 升级只留一份约定与伏笔，正文回应尊重知情范围和未兑现状态', () => {
    const next = reviseHaroRule(p30, version);
    assert.ok(next.length <= 1559);
    assert.match(next, /约定伏笔仅归哈啰.*正文.*按各人所知.*强触发.*勿强推履约或揭晓/);
    assert.doesNotMatch(next, /ta_resolve|与三红去重/);
    assert.equal(next.match(/<ta_graph_delta>/g).length, 1);
    assert.equal(next.match(/commitments:\[/g).length, 1);
    assert.equal(next.match(/narrative\{/g).length, 1);
    assert.match(next, /重提、计划、到期不算履约或失约/);
    assert.equal(reviseHaroRule(next, version), next);
    assert.equal(reviseHaroRule(crlf(p30), version), crlf(next));
    assert.equal(reviseHaroRule(p30, '1.5.0.4'), p30);
    const custom = p30.replace('各按所知', '按我设定');
    assert.equal(custom.length, p30.length);
    assert.equal(reviseHaroRule(custom, version), custom);
    for (const enabled of [false, true]) {
        const preset = {
            prompts: [{ identifier:memory, enabled, content:p30 }],
            extensions: { transam_console: { presetVersion:version } },
        };
        assert.equal(patchNarrativePrompts(preset), true);
        assert.deepEqual(preset.prompts, [{ identifier:memory, enabled, content:next }]);
        assert.equal(patchNarrativePrompts(preset), false);
    }
});

test('定制提示和同名自编脚本不因包含旧 Slot 8 片段而被替换', () => {
    const custom = 'HARO DELTA MARGIN: Slot 8 tail tag (before <ta_resolve>); reserve';
    const preset = {
        prompts: [{ id:margin, content:custom }],
        extensions: { transam_console: { presetVersion:version, tierPacks:{common4H4N:{[margin]:custom}} } },
    };
    const expected = structuredClone(preset);
    assert.equal(patchFollowupTrailers(preset), false);
    assert.deepEqual(preset, expected);
    const script = 'function ensureHaroPromptTrailers(presetObj) {\n  // ' + custom + '\n}';
    assert.equal(patchFollowupContract(script), script);
});

// Release smoke tests on the matching P30 preset. Only parse its embedded
// scripts, never evaluate them or run host calls.
const file = process.argv[2] || new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.0.json', import.meta.url);
if (process.argv[2] || existsSync(file)) {
    const stock = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const packs = stock.extensions.transam_console.tierPacks;
    const scripts = stock.extensions.tavern_helper.scripts;
    assert.equal(stock.prompts.find(row => row.identifier === memory).content, p30);

    test('三档小总结保留事实和履约依据，不要求滚动抄录未完清单', () => {
        const id = 'ta-history-window';
        for (const [key, source] of Object.entries(packs)) {
            if (!source[id]) continue;
            const row = {id,content:crlf(source[id])};
            const config = {presetVersion:version, tierPacks:structuredClone(packs)};
            const sample = {prompts:[row], extensions:{transam_console:config}};
            assert.equal(patchFollowupTrailers(sample),true);
            assert.equal(row.content, crlf(config.tierPacks[key][id]));
            assert.match(row.content, /哈啰联动只记本楼变化|With Haro, record only new commitments or clues/);
            assert.match(row.content, /计划不算结果|pending commitments from fulfilled ones/);
            assert.doesNotMatch(row.content, /Carry forward pending commitments|身体状态与未竟事项/);
            assert.equal(patchFollowupTrailers(sample),false);
        }
    });

    test('4H、4N、4C 工厂与当前尾注同步，三红独立使用仍以实际注入的未决事项为条件', () => {
        for (const activeTier of ['4H', '4N', '4C']) {
            const source = activeTier === '4H' ? packs.common4H4N : packs.common4A4C;
            const overrides = { [activeTier]:{ [contract]:source[contract] + ' 自订' } };
            const config = { presetVersion:version, activeTier, tierPacks:structuredClone(packs),
                customPromptsByTier:structuredClone(overrides) };
            const preset = {
                prompts:[{ identifier:contract, content:crlf(source[contract]) },
                    { id:margin, content:crlf(packs.common4H4N[margin]) },
                    { id:mvu, content:crlf(source[mvu]) }],
                extensions:{transam_console:config},
            };
            assert.equal(patchFollowupTrailers(preset), true);
            assert.equal(patchFollowupTrailers(preset), false);
            assert.deepEqual(config.customPromptsByTier, overrides);
            const { common4H4N:h, common4A4C:c } = config.tierPacks;
            assert.equal(preset.prompts[0].content, crlf((activeTier === '4H' ? h : c)[contract]));
            assert.equal(preset.prompts[1].content, crlf(h[margin]));
            assert.equal(preset.prompts[2].content, crlf((activeTier === '4H' ? h : c)[mvu]));
            assert.equal(c[mvu], packs.common4A4C[mvu]);
            for (const text of [h[mvu], c[mvu]]) assert.match(text, /before optional <ta_resolve>/);
            for (const text of [h[contract], c[contract], h[margin]]) {
                assert.match(text, /HARO .*When ta-haro-memory is ON.*ta_graph_delta/);
                assert.doesNotMatch(text, /HARO .*ta_resolve/);
                const ledger = text.split('\n').filter(line => line.includes('ta_resolve'));
                assert.equal(ledger.length, 1);
                assert.match(ledger[0], /(?:when an injected pending ledger resolves|only if an active ledger item resolves)/i);
            }
        }
    });

    test('同长度手改、冲突行及旧分支原样保留', () => {
        const stockText = packs.common4H4N[contract];
        const custom = stockText.replace('Slot 8', 'Slot 9');
        assert.notEqual(custom, stockText);
        for (const [presetVersion, rows] of [[version,[custom]], [version,[stockText,stockText]], ['1.5.0.4',[stockText]]]) {
            const preset = { prompts:rows.map(content => ({ id:contract, content })),
                extensions:{ transam_console:{ presetVersion } } };
            assert.equal(patchFollowupTrailers(preset), false);
            assert.deepEqual(preset.prompts.map(row => row.content), rows);
        }
    });

    test('控制台补写和内核正常、续写提示均移除未决要求，续写仍禁止重复建图', () => {
        const find = regex => scripts.map(row => row.content?.match(regex)?.[0]).find(Boolean);
        const consoleFn = find(/^function ensureHaroPromptTrailers\([^\n]*\) \{[\s\S]*?\n\}/m);
        const kernelFn = find(/^    function buildNearFieldFormatAnchor\([^\n]*\) \{[\s\S]*?\n    \}/m);
        for (const fn of [consoleFn, kernelFn]) {
            assert.match(fn, /before <ta_resolve>/);
            const patched = patchFollowupContract(fn);
            new vm.Script(patched);
            assert.doesNotMatch(patched, /ta_resolve/);
            assert.equal(patchFollowupContract(patched), patched);
            assert.equal(patchFollowupContract(crlf(fn)), crlf(patched));
            const custom = fn.replace('before <ta_resolve>', 'beside <ta_resolve>');
            assert.equal(patchFollowupContract(custom), custom);
            const duplicate = fn + '\n' + fn;
            assert.equal(patchFollowupContract(duplicate), duplicate);
        }
        const patchedKernel = patchFollowupContract(kernelFn);
        assert.match(patchedKernel, /if \(f\.haroMemory\).*?\{\s*segments\.push\('Haro Slot 8 .*emit one closed/);
        assert.match(patchedKernel, /finish and close the open .*never duplicate/);
        assert.match(patchedKernel, /is already closed.*do not output a duplicate/);
        const rows = stock.prompts.filter(row => [contract, margin].includes(row.identifier));
        const preset = { prompts:structuredClone(rows), extensions:{transam_console:{presetVersion:version}} };
        assert.equal(patchFollowupTrailers(preset), true);
        for (const row of preset.prompts) {
            const trailer = row.content.split('\n').find(line => line.startsWith('HARO '));
            assert.ok(patchFollowupContract(consoleFn).includes(trailer));
        }
    });
}
