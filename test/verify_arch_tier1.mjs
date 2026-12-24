import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { quoteMatches } from '../backfill_evidence.js';
import { npcGrantVerifier } from '../npc_evidence.js';
import { compareIds } from '../graph_primitives.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { ingestGraphDelta } from '../graph_ingest.js';

test('Tier 1.1: quoteMatches 极性守卫严拒否定翻转，保留正常轻微模糊引文', () => {
    const body = '苏晴把那封蓝色的信交给站在门口的陈墨。';
    assert.equal(quoteMatches(body, '苏晴把那封蓝色的信交给站在门口的陈墨'), true);
    assert.equal(quoteMatches(body, '苏晴把那封蓝色信交给站在门口陈墨'), true);
    assert.equal(quoteMatches(body, '苏晴没有把那封蓝色的信交给站在门口的陈墨'), false, '否定翻转必须被拒绝');
    assert.equal(quoteMatches(body, '苏晴不会把那封蓝色的信交给站在门口的陈墨'), false, '未来否定翻转必须被拒绝');
    assert.equal(quoteMatches(body, '苏晴从未把那封蓝色的信交给站在门口的陈墨'), false, '从未否定翻转必须被拒绝');
    assert.equal(quoteMatches(body, '苏晴并非把那封蓝色的信交给站在门口的陈墨'), false, '并非否定翻转必须被拒绝');

    const negBody = '苏晴没有把那封蓝色的信交给站在门口的陈墨。';
    assert.equal(quoteMatches(negBody, '苏晴把那封蓝色的信交给站在门口的陈墨'), false, '反向漏否定词必须被拒绝');
    assert.equal(quoteMatches(negBody, '苏晴没有把那封蓝色信交给站在门口陈墨'), true, '同极性轻微缺字允许模糊匹配');

    // 多段文本中前段有否定词不影响后段肯定句的局部匹配
    const multi = '陈墨刚才一直没有说话，只是盯着窗外。片刻后，苏晴把那封蓝色的信交给站在门口的陈墨。';
    assert.equal(quoteMatches(multi, '苏晴把那封蓝色信交给站在门口陈墨'), true);
});

test('Tier 1.2: 直接调用 npc_evidence.npcGrantVerifier 也自动剥离噪声标签与 HTML 注释', () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('苏晴');
    const prose = '<ta_plan>苏晴偷偷打开保险箱拿到密信。</ta_plan><!-- 苏晴亲眼看见保险箱密码 -->窗外下着细雨。';
    const verify = npcGrantVerifier(prose, g, ['苏晴']);
    const r1 = verify(
        { npcId: '苏晴', factId: 'f1', sourceType: 'ACTOR', quote: '苏晴偷偷打开保险箱拿到密信。' },
        { id: 'f1', content: '苏晴打开保险箱拿到密信' }
    );
    assert.ok(r1, '噪声标签内的句子必须被剥离并拒绝授权');
    const r2 = verify(
        { npcId: '苏晴', factId: 'f2', sourceType: 'WITNESS', quote: '苏晴亲眼看见保险箱密码' },
        { id: 'f2', content: '苏晴看见保险箱密码' }
    );
    assert.ok(r2, 'HTML 注释内的句子必须被剥离并拒绝授权');
});

test('Tier 1.3: ingestGraphDelta 支持通过 options.promptedConsolidation 接收合并任务（不依赖临时视图属性）', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: ['沈星'] },
        facts: [
            { id: 'a1', content: '沈星在港口检查第一批木箱。', entities: ['沈星', '港口'] },
            { id: 'a2', content: '沈星在港口记录了货单编号。', entities: ['沈星', '港口'] },
            { id: 'a3', content: '沈星在港口核对了入库清单。', entities: ['沈星', '港口'] },
            { id: 'a4', content: '沈星锁上港口一号仓大门。', entities: ['沈星', '港口'] }
        ],
        epistemicGrants: ['a1', 'a2', 'a3', 'a4'].map(factId => ({ npcId: '沈星', factId, sourceType: 'ACTOR', learnedAtMsg: 1 }))
    }, { skipEmbedding: true });
    const sig = g.computeFactKnowersSignature('a1');
    const shortIds = ['a1', 'a2', 'a3', 'a4'].map(id => g.facts.get(id).shortId);
    // targetGraph._lastPromptedConsolidation 为空，模拟 graphForSend 返回临时视图时的场景
    assert.equal(g._lastPromptedConsolidation, undefined);
    const report = {};
    await ingestGraphDelta({
        present: ['沈星'],
        facts: [],
        grants: [],
        noNewFacts: true,
        consolidations: [{
            childIds: shortIds,
            summary: '沈星在港口检查木箱、核对入库清单并锁好一号仓。',
            location: '港口',
            timeRange: '第1天·夜'
        }]
    }, 10, g, {
        sourceText: '夜色已深。',
        report,
        promptedConsolidation: {
            chatId: 'c1',
            key: `${sig}::港口`,
            knowersSig: sig,
            childFactIds: ['a1', 'a2', 'a3', 'a4'],
            knowers: ['沈星'],
            floor: 10
        }
    }, {
        skipEmbedding: true, log: () => {},
        currentStoryFilter: () => ({}),
        turnEvidence: () => ({ prose: '' }),
        inlineSignature: () => '', proseSignature: () => '',
        canReadRealtimeReply: () => true, looksLikeCardTitleLabel: () => false
    });
    assert.equal(report.consolidatedEpisodes, 1, '通过 options.promptedConsolidation 传递的任务应正常合并');
    assert.ok([...g.facts.values()].some(f => f.isEpisode), '合并后的大事件应成功落库');
});

test('Tier 1.4: writing_turn 活跃写入期间把主角绑定隔离到只读视图，不绕过写锁改活图', () => {
    const src = fs.readFileSync(new URL('../writing_turn.js', import.meta.url), 'utf8');
    assert.match(src, /const writeActive\s*=/, 'writing_turn 必须检测活跃写锁后再决定绑定目标');
    assert.match(src, /bindPersonaOnTarget\(graph,\s*context\)/, '活跃写入时应仅绑定到局部视图并通过写队列异步同步活图');
});

test('Tier 1.5: 码点排序不受系统区域设置影响且 .gitattributes 已落盘', () => {
    assert.ok(compareIds('~supp_沈星_0', '~supp_陆离_0') < 0, '沈 (U+6C88) 必须排在 陆 (U+9646) 之前');
    const attrs = fs.readFileSync(new URL('../.gitattributes', import.meta.url), 'utf8');
    assert.match(attrs, /eol=lf/);
});
