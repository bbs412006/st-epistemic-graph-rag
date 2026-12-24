import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { npcGrantVerifier, npcGrantVerifierDetailed } from '../npc_evidence.js';
import { classifyEvidenceDecision, EVIDENCE_CODES } from '../evidence_policy.js';
import { createEvidenceLocators } from '../evidence_locators.js';
import { cleanProseText } from '../text_norm.js';

test('Tier 4A: npcGrantVerifierDetailed 返回结构化判定代码与锚点层级', () => {
    const prose = '林岚走入客厅，低声把桌上的钥匙递给周叙：“这把钥匙留给你。”周叙点头收下。';
    const detailed = npcGrantVerifierDetailed(prose, null, ['林岚', '周叙'], { presentRoster: ['林岚', '周叙'] });
    const okRes = detailed(
        { npcId: '周叙', sourceType: 'ACTOR', quote: '周叙点头收下' },
        { id: 'f1', content: '周叙收下了钥匙' }
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.code, EVIDENCE_CODES.OK);
    assert.equal(okRes.reason, '');
    assert.ok(okRes.span && Number.isInteger(okRes.span.start));

    const badRes = detailed(
        { npcId: '周叙', sourceType: 'ACTOR', quote: '周叙连夜离开了江城' },
        { id: 'f2', content: '周叙离开了江城' }
    );
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, EVIDENCE_CODES.QUOTE_NOT_FOUND);
    assert.ok(badRes.reason.length > 0);

    // 兼容原 string-returning 包装
    const legacy = npcGrantVerifier(prose, null, ['林岚', '周叙'], { presentRoster: ['林岚', '周叙'] });
    assert.equal(legacy({ npcId: '周叙', sourceType: 'ACTOR', quote: '周叙点头收下' }, { id: 'f1', content: '周叙收下了钥匙' }), '');
    assert.equal(legacy({ npcId: '周叙', sourceType: 'ACTOR', quote: '周叙连夜离开了江城' }, { id: 'f2', content: '周叙离开了江城' }), badRes.reason);
});

test('Tier 4A: evidence_policy 与 evidence_locators 独立模块契约稳定', () => {
    assert.equal(classifyEvidenceDecision('').code, EVIDENCE_CODES.OK);
    assert.equal(classifyEvidenceDecision('本段正文没有这句引文').code, EVIDENCE_CODES.QUOTE_NOT_FOUND);
    assert.equal(classifyEvidenceDecision('正文与获知方式冲突').code, EVIDENCE_CODES.CONTRADICTED);
    assert.equal(classifyEvidenceDecision('引文位于对话或非实述语境').code, EVIDENCE_CODES.NON_LITERAL_WITNESS_CONTEXT);

    const body = cleanProseText('苏晴把旧信放进抽屉里，轻轻合上柜门。');
    const loc = createEvidenceLocators(body, {
        concealed: /藏进/u,
        soloOrPrivate: /独自/u,
        perceptionBlocked: /听不见/u,
        absent: /不在场/u,
        asleep: /熟睡/u,
        hypothetical: /如果/u,
        unreal: /假装/u,
        observation: /看见/u,
        overlaps: (a, b) => a.includes(b.slice(0, 2)),
        clean: cleanProseText,
    });
    const exact = loc.locateGrantSpan('苏晴把旧信放进抽屉里', { content: '苏晴把旧信放进抽屉里' }, 'ACTOR', {});
    assert.ok(exact && exact.tier === 'exact');
    const ellipsis = loc.locateGrantSpan('苏晴把旧信……轻轻合上柜门', { content: '苏晴把旧信放进抽屉里' }, 'ACTOR', {});
    assert.ok(ellipsis && ellipsis.tier === 'ellipsis');
});

test('Tier 4A: 拆分后四个运行时入口文件与证据核验文件均保持清晰模块边界', () => {
    const npcSrc = fs.readFileSync(new URL('../npc_evidence.js', import.meta.url), 'utf8');
    assert.ok(npcSrc.includes("from './evidence_locators.js'"));
    assert.ok(npcSrc.includes("from './evidence_pronouns.js'"));
    assert.ok(npcSrc.includes("from './evidence_policy.js'"));
    assert.ok(npcSrc.includes("from './evidence_resolvers.js'"));
    assert.ok(npcSrc.split(/\r?\n/).length < 1050, 'npc_evidence.js 应瘦身至 1050 行以内');

    const hostSrc = fs.readFileSync(new URL('../host_events.js', import.meta.url), 'utf8');
    assert.ok(hostSrc.includes('function _heBindTransAmEvents'));
    assert.ok(hostSrc.includes('async function _heIngestTurnGraph'));

    const wtSrc = fs.readFileSync(new URL('../writing_turn.js', import.meta.url), 'utf8');
    assert.ok(wtSrc.includes('function _wtApplySceneProjectionAndMasking'));
    assert.ok(wtSrc.includes('function _wtComposeBuildRulesAndConsolidation'));
    assert.ok(wtSrc.includes('function _wtInjectMemoryAndTrimHistory'));
    assert.ok(wtSrc.includes('function _wtRecordTurnReceipt'));

    const giSrc = fs.readFileSync(new URL('../graph_ingest.js', import.meta.url), 'utf8');
    assert.ok(giSrc.includes('function _giBindSegmentEvidence'));
    assert.ok(giSrc.includes('function _giApplySupplementalAndReport'));
    assert.ok(giSrc.includes('function _giApplyEpisodeConsolidations'));

    const geSrc = fs.readFileSync(new URL('../graph_extraction.js', import.meta.url), 'utf8');
    assert.ok(geSrc.includes('async function _gePreloadTurnLore'));
    assert.ok(geSrc.includes('async function _geCommitSilentExtractResult'));
    assert.ok(geSrc.includes('async function _geHandleSilentJobError'));
});
