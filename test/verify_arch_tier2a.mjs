import test from 'node:test';
import assert from 'node:assert/strict';
import { NORM_PROFILES, cleanProseText, normalizeByProfile, projectText, stripBenignHtml, stripEndPunct } from '../text_norm.js';
import { supportedPersonaGrant } from '../backfill_evidence.js';
import { sceneOnly } from '../fact_policy.js';
import { auditSchemaConsistency, ensurePromptHasSchemaContract, renderPipelineSchema } from '../schema_registry.js';
import { clearPatchDiagnostics, fingerprint, getPatchDiagnostics, patchStockFunctions, patchStockFunctionsDetailed } from '../transam_patch_utils.js';
import { describePresetCapabilities, inspectPresetPatchHealth } from '../transam_patch_manifest.js';

test('Tier 2A.1: text_norm 统一投影与清洗规则 + 主角授权行内 HTML/中英文引号一致', () => {
    assert.equal(normalizeByProfile('**苏晴**说：“好的！”', NORM_PROFILES.QUOTE), '苏晴说:"好的!"');
    assert.equal(normalizeByProfile('苏晴<b>看见</b>了信。', NORM_PROFILES.QUOTE_HTML), '苏晴看见了信.');
    assert.equal(normalizeByProfile('ＡＢＣ-123！', NORM_PROFILES.LETTERS), 'abc123');
    assert.equal(normalizeByProfile('《青铜钥匙》~#1', NORM_PROFILES.KEY), '青铜钥匙1');
    assert.equal(stripEndPunct('**沈星点头。**', { all: true, stripMarkdown: true }), '沈星点头');
    assert.equal(stripBenignHtml('<!-- hide -->苏晴<span>拿起</span>信'), '苏晴拿起信');
    assert.ok(cleanProseText('苏晴<b>看见</b>了信。').includes('苏晴看见了信.'));
    assert.equal(projectText('A**B**C', NORM_PROFILES.QUOTE).ends.at(-1), 7);

    // 主角授权支持行内良性 HTML（WITNESS）与中英文引号归一化一致（HEARSAY）
    const okHtml = supportedPersonaGrant(
        { name: '林舟', aliases: [] },
        { npcId: '林舟', sourceType: 'WITNESS', quote: '林舟亲眼看见桌面放着蓝信封。', noticedCue: '蓝信封' },
        '林舟亲眼<b>看见</b>桌面放着蓝信封。',
        { content: '桌面放着蓝信封。', subtle: true }
    );
    assert.equal(okHtml, true, '主角授权 WITNESS 路径应支持良性行内 HTML');
    const okQuoteNorm = supportedPersonaGrant(
        { name: '林舟', aliases: [] },
        { npcId: '林舟', sourceType: 'HEARSAY', sourceNpc: '苏晴', quote: '苏晴告诉林舟“蓝信封在码头仓库”。', distortedContent: '"蓝信封在码头仓库"' },
        '苏晴告诉林舟“蓝信封在码头仓库”。',
        { content: '蓝信封在码头仓库。' }
    );
    assert.equal(okQuoteNorm, true, '主角授权 HEARSAY 路径应与 NPC 路径一致地支持中英文引号归一化');

    // fact_policy denial 兼容 ASCII 引号
    assert.equal(sceneOnly({ content: '苏晴说:"我不知道钥匙在哪里。"' }), true, 'fact_policy denial 应兼容 ASCII 引号');
});

test('Tier 2A.2: schema_registry 跨通道字段一致性与自定义提示词防丢骨架', () => {
    const audit = auditSchemaConsistency();
    assert.equal(audit.ok, true, `schema consistency failed: ${audit.issues.join('; ')}`);
    for (const p of ['inline', 'inlineLight', 'silent', 'backfill', 'grantReview', 'loreProfile']) {
        const rendered = renderPipelineSchema(p, { allowBeliefs: true, includeQuoteIds: true });
        assert.doesNotThrow(() => JSON.parse(rendered), `${p} 渲染出的 schema 必须是合法 JSON`);
    }
    const guarded = ensurePromptHasSchemaContract('只写我的自定义规则，忘了贴 JSON 格式', 'silent');
    assert.match(guarded, /"facts"/);
    assert.match(guarded, /"grants"/);
    const untouched = ensurePromptHasSchemaContract('自定义规则 {"facts":[],"grants":[]}', 'silent');
    assert.equal(untouched, '自定义规则 {"facts":[],"grants":[]}');
});

test('Tier 2A.3: transam_patch_utils & manifest 失配不再静默，明确产出诊断报告', () => {
    clearPatchDiagnostics();
    const origFn = 'function demoPatchTarget(x) {\n  return x + 1;\n}';
    const fp = fingerprint(origFn);
    const okRes = patchStockFunctionsDetailed(origFn, {
        demoPatchTarget: [[fp], s => s.replace('x + 1', 'x + 2')]
    }, { group: 'demo' });
    assert.equal(okRes.applied, true);
    assert.equal(okRes.mismatches.length, 0);
    assert.match(okRes.source, /x \+ 2/);

    // 模拟上游改了一个字符：旧 API 返回原文，同时自动记录结构化失配诊断
    const mutated = origFn.replace('x + 1', 'x + 99');
    const out = patchStockFunctions(mutated, {
        demoPatchTarget: [[fp], s => s.replace('x + 1', 'x + 2')]
    }, 'demo-group');
    assert.equal(out, mutated, '失配时保持原样返回');
    const diags = getPatchDiagnostics();
    assert.equal(diags.length, 1);
    assert.equal(diags[0].name, 'demoPatchTarget');
    assert.equal(diags[0].status, 'fingerprint_mismatch');
    assert.equal(diags[0].group, 'demo-group');

    assert.equal(describePresetCapabilities('2.1.0.2').supported, true);
    assert.equal(describePresetCapabilities('9.9.9.9').supported, false);
    const health = inspectPresetPatchHealth({ extensions: { transam_console: { presetVersion: '2.1.0.2', haroBridgeVersion: 1 } } });
    assert.equal(health.healthy, false, '存在未清空的指纹失配诊断时健康状态应为 false');
    assert.ok(health.warnings.some(w => w.includes('demoPatchTarget')));
    clearPatchDiagnostics();
});
