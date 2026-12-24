import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { getReadIndex } from '../graph_read_index.js';
import { visibleLexicon } from '../recall_lexicon.js';
import { buildBackendBackupEnvelopeAsync, resetOversizedBackupCache } from '../backend_sync.js';

test('Tier 2B.1: 读侧版本化二级索引自动跟随变更失效并精确命中', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星', '沈星', ['小沈']);
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 5, participants: ['沈星'], location: '北港码头' },
        facts: [{ id: 'f1', content: '沈星来到北港码头。', entities: ['沈星', '北港码头'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 5 }]
    }, { skipEmbedding: true });
    const idx1 = getReadIndex(g);
    assert.equal(idx1.getEventsAtFloor(5).length, 1);
    assert.equal(idx1.getLatestLocation(10), '北港码头');
    assert.equal(idx1.hasEnabledNarration(), false);
    assert.equal(getReadIndex(g), idx1, '无写入时必须命中同一只读索引缓存');

    await g.ingestEvent({
        event: { id: 'ev2', messageId: 8, participants: [], location: '钟楼地下室' },
        facts: [{ id: 'f2', content: '全城钟声响起。', entities: ['钟楼'] }],
        epistemicGrants: []
    }, { skipEmbedding: true });
    g.setNarratorBackground('f2', true);
    const idx2 = getReadIndex(g);
    assert.notEqual(idx2, idx1, '写入后版本递增必须自动重建只读索引');
    assert.equal(idx2.getLatestLocation(10), '钟楼地下室');
    assert.equal(idx2.getLatestLocation(6), '北港码头');
    assert.equal(g.hasEnabledNarration(), true);

    // 20 角色以上走 O(1) 哈希索引解析名称与唯一别名
    for (let i = 0; i < 20; i++) g.registerNpc(`角色${i}`, `展示名${i}`, [`代号${i}`]);
    assert.equal(g.resolveNpcId('展示名15'), '角色15');
    assert.equal(g.resolveNpcId('代号18'), '角色18');
});

test('Tier 2B.2: 增量词典仅重算受新增词影响的事实，并保证分词结果完全一致', () => {
    const edges = new Map();
    const fOld = { id: 'f_old', content: '沈星在旧书店翻看泛黄的船票。' };
    const fAffected = { id: 'f_aff', content: '沈星在抽屉里找到银怀表和铜钥匙。' };

    const lex1 = visibleLexicon(edges, ['旧书店', '船票']);
    const tOld1 = lex1.read(fOld, fOld.content);
    const tAff1 = lex1.read(fAffected, fAffected.content);
    assert.ok(tOld1.has('旧书店') && tOld1.has('船票'));
    assert.equal(tAff1.has('银怀表'), false);

    // 仅新增词条“银怀表”：保留 tokens WeakMap，只重算命中“银怀表”的 fAffected
    const lex2 = visibleLexicon(edges, ['旧书店', '船票', '银怀表']);
    assert.equal(lex2.tokens, lex1.tokens, '词表只增不减时必须复用已有分词 WeakMap');
    const tOld2 = lex2.read(fOld, fOld.content);
    const tAff2 = lex2.read(fAffected, fAffected.content);
    assert.deepEqual([...tOld2].sort(), [...tOld1].sort(), '未受新词影响的旧事实分词结果完全一致');
    assert.ok(tAff2.has('银怀表'), '包含新词的事实必须自动重算并识别新词');
});

test('Tier 2B.3: 后端备份超限短路缓存生效且图谱缩容后自动解除短路', async () => {
    resetOversizedBackupCache();
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    for (let i = 0; i < 12; i++) {
        await g.ingestEvent({
            event: { id: `ev_${i}`, messageId: i, participants: ['沈星'] },
            facts: [{ id: `f_${i}`, content: `沈星整理编号 ${i} 的超长卷宗：${'甲乙丙丁戊己庚辛'.repeat(12)}` }],
            epistemicGrants: [{ npcId: '沈星', factId: `f_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
        }, { skipEmbedding: true });
    }
    const ser = g.serialize({ includeEmbeddings: false });
    const first = await buildBackendBackupEnvelopeAsync(ser, { uid: 'uid-over', ownerChatId: 'c-over', maxBytes: 200 });
    assert.equal(first.ok, false);
    assert.equal(first.reason, 'too_large');
    assert.ok(!first.cached);

    const second = await buildBackendBackupEnvelopeAsync(ser, { uid: 'uid-over', ownerChatId: 'c-over', maxBytes: 200 });
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'too_large');
    assert.equal(second.cached, true, '相同或更大规模再次备份时应直接短路，避免重复 stringify/gzip');

    // 当图谱缩容后（删掉一半事实）应自动重新计算并允许成功
    const smallSer = { ...ser, facts: ser.facts.slice(0, 1), knowledgeEdges: [] };
    const afterShrink = await buildBackendBackupEnvelopeAsync(smallSer, { uid: 'uid-over', ownerChatId: 'c-over', maxBytes: 50000 });
    assert.equal(afterShrink.ok, true, '图谱缩容或上限放宽后必须自动解除短路并正常打包');
    resetOversizedBackupCache();
});
