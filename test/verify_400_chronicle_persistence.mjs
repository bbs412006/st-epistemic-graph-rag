import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { getReadIndex } from '../graph_read_index.js';
import { floorStamp } from '../floor_source.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import {
    buildBackendBackupEnvelope,
    resolveBestGraphSnapshot,
    stripEmbeddingsFromSerialized
} from '../backend_sync.js';
import {
    DEFAULT_FLOOR_CHRONICLE_RULES,
    PROMPT_DEFINITIONS,
    PROMPT_KEYS,
    interpolatePromptTemplate,
    normalizeCustomPrompts,
    resolveCustomPrompt
} from '../prompt_registry.js';

register('./esm_host_loader.mjs', import.meta.url);
const hostStub = await import('./esm_host_stub.mjs');
const runtimeConfig = await import('../runtime_config.js');

function makeMsg(name, mes, { is_user = false, swipe_id = 0 } = {}) {
    return { name, mes, is_user, swipe_id, extra: {} };
}

function makeChronicle(floor, overrides = {}) {
    return {
        floor,
        sourceStamp: overrides.sourceStamp ?? `stamp_${floor}`,
        swipeId: overrides.swipeId ?? 0,
        storyTime: overrides.storyTime ?? `10月14日 14:${String(floor).padStart(2, '0')}`,
        location: overrides.location ?? `旧港口${floor}号仓`,
        overview: overrides.overview ?? `第${floor}楼沈星与林舟核对账册`,
        segments: overrides.segments ?? [
            {
                id: `seg_pub_${floor}`,
                visibility: 'public',
                participants: ['沈星', '林舟'],
                factIds: [],
                text: `公开纪要第${floor}楼：沈星与林舟在旧港口清点货单并确认船期，约定傍晚前汇合。`
            }
        ],
        manualEdited: overrides.manualEdited ?? false,
        updatedAt: overrides.updatedAt ?? 1700000000000 + floor * 1000,
        source: overrides.source ?? 'combined',
        ...(overrides.codeIndex !== undefined ? { codeIndex: overrides.codeIndex } : {})
    };
}

test('4.0.1: LongTermEpistemicGraph floorSummaries CRUD、手动保护、覆盖校验、重编号与清空', () => {
    const g = new LongTermEpistemicGraph();
    assert.ok(g.floorSummaries instanceof Map);
    assert.equal(g.floorSummaries.size, 0);

    const v0 = g.graphVersion;
    const idx0 = getReadIndex(g);

    // Invalid inputs do not mutate or bump version
    assert.equal(g.setFloorSummary(-1, makeChronicle(0)), null);
    assert.equal(g.setFloorSummary(1.5, makeChronicle(1)), null);
    assert.equal(g.setFloorSummary(0, null), null);
    assert.equal(g.setFloorSummary(0, []), null);
    assert.equal(g.graphVersion, v0);
    assert.equal(getReadIndex(g), idx0);

    // Valid set normalizes fields, computes codeIndex and totalChars, bumps graphVersion
    const msg2 = makeMsg('沈星', '沈星把银怀表递给林舟，低声提醒他留意码头风声。');
    const stamp2 = floorStamp(msg2);
    const saved2 = g.setFloorSummary(2, {
        sourceStamp: stamp2,
        swipeId: 0,
        storyTime: '10月14日 14:10',
        location: '北港码头',
        overview: '沈星交出银怀表并警示码头风声',
        segments: [
            { visibility: 'public', participants: ['沈星', '林舟', '沈星'], factIds: ['f1', 'f1'], text: '  沈星在北港码头把银怀表递给林舟。  ' },
            { visibility: 'private', participants: ['沈星'], factIds: ['f2'], text: '沈星暗中把备用钥匙藏进袖口。' },
            { visibility: 'public', text: '   ' }
        ]
    });
    assert.ok(saved2);
    assert.equal(saved2.floor, 2);
    assert.equal(saved2.codeIndex, 'H0002');
    assert.equal(saved2.segments.length, 2);
    assert.deepEqual(saved2.segments[0].participants, ['沈星', '林舟']);
    assert.deepEqual(saved2.segments[0].factIds, ['f1']);
    assert.equal(saved2.segments[1].visibility, 'private');
    assert.equal(
        saved2.totalChars,
        saved2.segments[0].text.length + saved2.segments[1].text.length
    );
    assert.equal(saved2.manualEdited, false);
    assert.equal(saved2.source, 'combined');
    assert.ok(g.graphVersion > v0);
    assert.notEqual(getReadIndex(g), idx0, 'setFloorSummary 变更后必须刷新读索引缓存');

    // Returned copy must not allow silent mutation of stored record
    saved2.overview = '外部篡改';
    saved2.segments[0].participants.push('篡改角色');
    const fetched2 = g.getFloorSummary(2);
    assert.equal(fetched2.overview, '沈星交出银怀表并警示码头风声');
    assert.deepEqual(fetched2.segments[0].participants, ['沈星', '林舟']);
    assert.equal(g.getFloorSummary(99), null);

    // hasValidFloorSummary: missing / empty segments / stamp match / stamp mismatch / manualEdited bypass
    assert.equal(g.hasValidFloorSummary(99), false);
    assert.equal(g.hasValidFloorSummary(2), true);
    assert.equal(g.hasValidFloorSummary(2, msg2), true);
    const editedMsg2 = makeMsg('沈星', '沈星把银怀表收了回去，转身离开码头。');
    assert.equal(g.hasValidFloorSummary(2, editedMsg2), false, '正文变动导致 sourceStamp 不一致时非手动纪要必须判定失效');

    g.setFloorSummary(5, { overview: '空段测试', segments: [] });
    assert.equal(g.hasValidFloorSummary(5), false, '空 segments 不可判定为有效纪要');

    // Manual edit protection
    const manual2 = g.setFloorSummary(2, {
        ...fetched2,
        overview: '作者精修：银怀表交接',
        manualEdited: true,
        source: 'manual'
    });
    assert.equal(manual2.manualEdited, true);
    assert.equal(g.hasValidFloorSummary(2, editedMsg2), true, 'manualEdited 纪要应豁免 sourceStamp 变动校验');

    const vBeforeSkip = g.graphVersion;
    const blocked = g.setFloorSummary(2, makeChronicle(2, { overview: '自动覆写尝试', manualEdited: false }));
    assert.equal(blocked, null, '未传 force 时不得覆盖 manualEdited 纪要');
    assert.equal(g.graphVersion, vBeforeSkip);
    assert.equal(g.getFloorSummary(2).overview, '作者精修：银怀表交接');

    const forced = g.setFloorSummary(2, makeChronicle(2, { overview: '强制覆写成功', manualEdited: false }), { force: true });
    assert.equal(forced.overview, '强制覆写成功');
    assert.equal(forced.manualEdited, false);

    // listFloorSummaries ascending & range filter
    g.setFloorSummary(0, makeChronicle(0));
    g.setFloorSummary(10, makeChronicle(10));
    assert.deepEqual(g.listFloorSummaries().map(r => r.floor), [0, 2, 5, 10]);
    assert.deepEqual(g.listFloorSummaries({ minFloor: 2, maxFloor: 5 }).map(r => r.floor), [2, 5]);

    // deleteFloorSummary
    const vBeforeDel = g.graphVersion;
    assert.equal(g.deleteFloorSummary(999), false);
    assert.equal(g.graphVersion, vBeforeDel);
    assert.equal(g.deleteFloorSummary(5), true);
    assert.equal(g.graphVersion, vBeforeDel + 1);
    assert.equal(g.getFloorSummary(5), null);

    // rebaseFloorSummaries (Map, Array, Set, Function)
    const rebaseRes = g.rebaseFloorSummaries(new Map([[0, 0], [10, 4]]));
    assert.equal(rebaseRes.changed, true);
    assert.equal(rebaseRes.kept, 2);
    assert.equal(rebaseRes.removed, 1);
    assert.equal(rebaseRes.shifted, 1);
    assert.deepEqual(g.listFloorSummaries().map(r => [r.floor, r.codeIndex]), [[0, 'H0000'], [4, 'H0004']]);

    // Array of kept old floor indices compacts indices 0..k-1
    const compactRes = g.rebaseFloorSummaries([0, 4]);
    assert.equal(compactRes.shifted, 1);
    assert.deepEqual(g.listFloorSummaries().map(r => [r.floor, r.codeIndex]), [[0, 'H0000'], [1, 'H0001']]);

    // clear() & reset()
    g.clear();
    assert.equal(g.floorSummaries.size, 0);
    g.setFloorSummary(3, makeChronicle(3));
    assert.equal(g.floorSummaries.size, 1);
    g.reset();
    assert.equal(g.floorSummaries.size, 0);
});

test('4.0.2: graph_snapshot.js 序列化/反序列化往返与旧快照向后兼容', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林舟');
    await g.ingestEvent({
        event: { id: 'ev1', messageId: 1, participants: ['沈星', '林舟'], location: '钟楼' },
        facts: [{ id: 'f1', content: '沈星与林舟在钟楼发现密信。', entities: ['沈星', '林舟', '密信'] }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '林舟', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });

    // Empty floorSummaries omits field for backward snapshot stability
    const emptySnap = g.serialize({ includeEmbeddings: false });
    assert.equal('floorSummaries' in emptySnap, false);

    // Populate out-of-order floors with public + private segments and manualEdited
    g.setFloorSummary(8, makeChronicle(8, {
        manualEdited: true,
        source: 'manual',
        swipeId: 2,
        segments: [
            { id: 'pub_8', visibility: 'public', participants: ['沈星', '林舟'], factIds: ['f1'], text: '公开段：两人共同抵达钟楼顶层。' },
            { id: 'priv_8', visibility: 'private', participants: ['沈星'], factIds: ['f1'], text: '私密段：沈星悄悄记下密信背面的徽纹。' }
        ]
    }));
    g.setFloorSummary(1, makeChronicle(1));

    const snap = g.serialize({ includeEmbeddings: false });
    assert.ok(Array.isArray(snap.floorSummaries));
    assert.deepEqual(snap.floorSummaries.map(([fl]) => fl), [1, 8], '序列化必须按楼层升序排列');

    const restored = new LongTermEpistemicGraph();
    restored.deserialize(JSON.parse(JSON.stringify(snap)));
    assert.equal(restored.floorSummaries.size, 2);
    assert.deepEqual(restored.getFloorSummary(1), g.getFloorSummary(1));
    const r8 = restored.getFloorSummary(8);
    assert.equal(r8.codeIndex, 'H0008');
    assert.equal(r8.swipeId, 2);
    assert.equal(r8.manualEdited, true);
    assert.equal(r8.source, 'manual');
    assert.equal(r8.segments.length, 2);
    assert.equal(r8.segments[1].visibility, 'private');
    assert.deepEqual(r8.segments[1].participants, ['沈星']);

    // Backward compatibility: older snapshot without floorSummaries initializes empty Map cleanly
    const legacySnap = JSON.parse(JSON.stringify(snap));
    delete legacySnap.floorSummaries;
    const fromLegacy = new LongTermEpistemicGraph();
    fromLegacy.setFloorSummary(3, makeChronicle(3));
    fromLegacy.deserialize(legacySnap);
    assert.ok(fromLegacy.floorSummaries instanceof Map);
    assert.equal(fromLegacy.floorSummaries.size, 0, '旧快照缺失 floorSummaries 时必须安全重置为空 Map');

    // Also accepts plain record array form
    const plainArraySnap = { ...legacySnap, floorSummaries: [makeChronicle(4)] };
    fromLegacy.deserialize(plainArraySnap);
    assert.equal(fromLegacy.floorSummaries.size, 1);
    assert.equal(fromLegacy.getFloorSummary(4).codeIndex, 'H0004');
});

test('4.0.3: graph_io.js JSON 导出/导入往返、旧备份兼容与合并冲突重映射', async () => {
    const src = new LongTermEpistemicGraph();
    src.registerNpc('沈星');
    src.registerNpc('林舟');
    await src.ingestEvent({
        event: { id: 'ev_io_1', messageId: 1, participants: ['沈星', '林舟'], location: '雨夜茶馆' },
        facts: [{ id: 'f_io_1', content: '林舟将一枚铜钥交给沈星。', entities: ['沈星', '林舟', '铜钥'] }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_io_1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '林舟', factId: 'f_io_1', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });
    src.setFloorSummary(1, makeChronicle(1, {
        manualEdited: true,
        source: 'manual',
        segments: [
            { id: 's0', visibility: 'public', participants: ['沈星', '林舟'], factIds: ['f_io_1'], text: '雨夜茶馆中，林舟当面交出一枚铜钥。' },
            { id: 's1', visibility: 'private', participants: ['沈星'], factIds: ['f_io_1'], text: '沈星识别出铜钥上的旧港编号。' }
        ]
    }));
    src.setFloorSummary(3, makeChronicle(3, { source: 'relay' }));

    const exported = exportGraphJson(src);
    const parsedExport = JSON.parse(exported);
    assert.ok(Array.isArray(parsedExport.floorSummaries));
    assert.equal(parsedExport.floorSummaries.length, 2);

    const dst = new LongTermEpistemicGraph();
    const res = await importGraphJson(exported, dst);
    assert.equal(res.warnings.length, 0);
    assert.equal(res.floorSummaries, 2);
    assert.equal(dst.floorSummaries.size, 2);
    assert.deepEqual(dst.getFloorSummary(1), src.getFloorSummary(1));
    assert.deepEqual(dst.getFloorSummary(3), src.getFloorSummary(3));

    // Legacy JSON without floorSummaries imports cleanly
    const legacyJson = JSON.parse(exported);
    delete legacyJson.floorSummaries;
    const dstLegacy = new LongTermEpistemicGraph();
    const legacyRes = await importGraphJson(JSON.stringify(legacyJson), dstLegacy);
    assert.equal(legacyRes.warnings.length, 0);
    assert.equal(dstLegacy.floorSummaries.size, 0);

    // Chronicle-only JSON payload is accepted
    const chronOnly = new LongTermEpistemicGraph();
    const onlyRes = await importGraphJson(JSON.stringify({ floorSummaries: [makeChronicle(6)] }), chronOnly);
    assert.equal(onlyRes.floorSummaries, 1);
    assert.equal(chronOnly.getFloorSummary(6).codeIndex, 'H0006');

    // Merge import with colliding factId remaps segment factIds and preserves local manualEdited summary
    const merged = new LongTermEpistemicGraph();
    merged.registerNpc('沈星');
    await merged.ingestEvent({
        event: { id: 'ev_io_1', messageId: 9, participants: ['沈星'], location: '别处' },
        facts: [{ id: 'f_io_1', content: '本地不同楼层的同 ID 事实。', entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_io_1', sourceType: 'ACTOR', learnedAtMsg: 9 }]
    }, { skipEmbedding: true });
    merged.setFloorSummary(3, makeChronicle(3, { overview: '本地手工精修第3楼', manualEdited: true, source: 'manual' }));
    await importGraphJson(exported, merged);
    const mergedSum1 = merged.getFloorSummary(1);
    assert.ok(mergedSum1);
    assert.equal(mergedSum1.segments[0].factIds[0], 'f_io_1~import1', '合并冲突时纪要段中的 factIds 必须同步重映射');
    assert.equal(merged.getFloorSummary(3).overview, '本地手工精修第3楼', '导入非手工纪要不得覆盖本地 manualEdited 纪要');
});

test('4.0.4: branch_recovery.js 覆盖编辑失效、回滚、换页分支恢复、删楼移位与截断清理', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    for (const fl of [0, 1, 2, 3, 4, 5]) {
        await g.ingestEvent({
            event: { id: `ev_${fl}`, messageId: fl, participants: ['沈星'], floorStamp: `stamp_${fl}`, swipe: 0 },
            facts: [{ id: `f_${fl}`, content: `第${fl}楼发生事件。`, entities: ['沈星'] }],
            epistemicGrants: [{ npcId: '沈星', factId: `f_${fl}`, sourceType: 'ACTOR', learnedAtMsg: fl }]
        }, { skipEmbedding: true });
    }
    g.setFloorSummary(0, makeChronicle(0, { sourceStamp: 'stamp_0', swipeId: 0 }));
    g.setFloorSummary(1, makeChronicle(1, { sourceStamp: 'stamp_1', swipeId: 0, manualEdited: true, source: 'manual' }));
    g.setFloorSummary(2, makeChronicle(2, { sourceStamp: 'stamp_2', swipeId: 0 }));
    g.setFloorSummary(3, makeChronicle(3, { sourceStamp: 'stamp_3', swipeId: 0, manualEdited: true, source: 'manual' }));
    g.setFloorSummary(4, makeChronicle(4, { sourceStamp: 'stamp_4', swipeId: 0 }));
    g.setFloorSummary(5, makeChronicle(5, { sourceStamp: 'stamp_5', swipeId: 0 }));

    // 1. Pure TRANS-AM batch invalidation (no stamp/swipe change) must NOT erase native chronicles
    g.markTransamBatchInvalidated('ta_batch_1', [2]);
    assert.ok(g.getFloorSummary(2), '三红大总结批次失效不应误删原生楼层纪要');

    // 2. Edit changing sourceStamp: auto summary invalidated, matching stamp preserved, manualEdited preserved
    g.invalidateChangedSources(0, 'stamp_0', 0);
    assert.ok(g.getFloorSummary(0), '指纹与 swipe 一致时应保留纪要');
    g.invalidateChangedSources(2, 'stamp_2_edited', 0);
    assert.equal(g.getFloorSummary(2), null, '楼层正文编辑导致指纹变更时非手动纪要必须失效');
    g.invalidateChangedSources(1, 'stamp_1_edited', 0);
    assert.ok(g.getFloorSummary(1), '楼层仍在时 manualEdited 纪要应保留');

    // Restore floor 2 auto summary and test rollbackFloor
    g.setFloorSummary(2, makeChronicle(2, { sourceStamp: 'stamp_2_edited', swipeId: 0 }));
    g.rollbackFloor(2);
    assert.equal(g.getFloorSummary(2), null, 'rollbackFloor 必须清除非手动纪要');
    g.rollbackFloor(1);
    assert.ok(g.getFloorSummary(1), 'rollbackFloor 默认应保留仍存在楼层的 manualEdited 纪要');

    // 3. Swipe branch switch: stash old swipe chronicle, clear active on new swipe, restore on switch back + snapshot roundtrip
    g.setFloorSummary(4, makeChronicle(4, { sourceStamp: 'stamp_4_sw0', swipeId: 0, overview: '第4楼分支0纪要' }));
    const switchedTo1 = g.switchSwipeBranch(4, 0, 1);
    assert.equal(switchedTo1, false);
    assert.equal(g.getFloorSummary(4), null, '切到未建图的新 swipe 后旧分支非手动纪要必须清除');

    g.setFloorSummary(4, makeChronicle(4, { sourceStamp: 'stamp_4_sw1', swipeId: 1, overview: '第4楼分支1纪要' }));
    const snapWithSwipe = g.serialize({ includeEmbeddings: false });
    const gRound = new LongTermEpistemicGraph();
    gRound.deserialize(JSON.parse(JSON.stringify(snapWithSwipe)));
    const restoredSw0 = gRound.switchSwipeBranch(4, 1, 0);
    assert.equal(restoredSw0, true);
    assert.equal(gRound.getFloorSummary(4)?.overview, '第4楼分支0纪要', '切回旧 swipe 应从分支快照无损恢复原纪要');
    assert.equal(gRound.getFloorSummary(4)?.swipeId, 0);

    // Manual summary is branch-isolated on swipe: stashed in swipe 0 snapshot, cleared on swipe 1, restored on switch back
    g.switchSwipeBranch(3, 0, 1);
    assert.equal(g.getFloorSummary(3), null, '切换至空白 swipe 1 时不得残留 swipe 0 的手工纪要');
    assert.equal(g.swipeBranches.get(3)?.get('0')?.floorSummary?.manualEdited, true, 'swipe 0 手工纪要必须暂存于分支快照');
    assert.equal(g.switchSwipeBranch(3, 1, 0), true, '切回 swipe 0 应恢复原分支');
    assert.equal(g.getFloorSummary(3)?.manualEdited, true, '切回 swipe 0 后应完整恢复手工纪要');

    // 4. Delete floor 1 (which HAS manualEdited=true): deleted floor must be removed even if manual, higher floors shift floor & codeIndex!
    // Also verify swipeBranches at floor 4 shifts to floor 3 along with its floorSummary!
    g.shiftFloorsAfterDelete(1);
    assert.equal(g.getFloorSummary(0)?.codeIndex, 'H0000');
    // Old floor 1 (manual) was deleted -> old floor 2 (empty) is now floor 1 -> old floor 3 (manual) is now floor 2!
    assert.equal(g.getFloorSummary(1), null, '被删楼层 1 的手工纪要必须删除，原楼层 2 无纪要移至 1');
    const shiftedManual = g.getFloorSummary(2);
    assert.ok(shiftedManual, '原楼层 3 的手工纪要应前移至楼层 2');
    assert.equal(shiftedManual.floor, 2);
    assert.equal(shiftedManual.codeIndex, 'H0002');
    assert.equal(shiftedManual.manualEdited, true);

    const shifted4 = g.getFloorSummary(3);
    assert.ok(shifted4, '原楼层 4 的纪要应前移至楼层 3');
    assert.equal(shifted4.floor, 3);
    assert.equal(shifted4.codeIndex, 'H0003');
    assert.equal(shifted4.overview, '第4楼分支1纪要');

    const shifted5 = g.getFloorSummary(4);
    assert.ok(shifted5, '原楼层 5 的纪要应前移至楼层 4');
    assert.equal(shifted5.floor, 4);
    assert.equal(shifted5.codeIndex, 'H0004');

    // Verify swipe branch at shifted floor 3 still has rebased floorSummary (floor=3, codeIndex='H0003')
    const rebasedBranch0 = g.swipeBranches.get(3)?.get('0');
    assert.equal(rebasedBranch0?.floorSummary?.floor, 3);
    assert.equal(rebasedBranch0?.floorSummary?.codeIndex, 'H0003');

    // 5. Truncate from floor 2: deletes floor 2 (even though manualEdited=true!), floor 3, floor 4; keeps floor 0!
    g.truncateFromFloor(2);
    assert.equal(g.floorSummaries.size, 1);
    assert.ok(g.getFloorSummary(0), '截断点之前的楼层纪要必须保留');
    assert.equal(g.getFloorSummary(2), null, '截断楼层即使是 manualEdited 也必须删除');
    assert.equal(g.getFloorSummary(3), null);
    assert.equal(g.getFloorSummary(4), null);
});

test('4.0.5: runtime_config.js nativeChronicle 默认值/归一化、recentWindowSize 下限 2 与 prompt_registry.js floorChronicle 注册', () => {
    const {
        EXTENSION_NAME,
        DEFAULT_NATIVE_CHRONICLE_SETTINGS,
        normalizeNativeChronicleSettings,
        normalizeRecentWindowSize,
        getSettings
    } = runtimeConfig;

    // 1. Default nativeChronicle constants
    assert.deepEqual(DEFAULT_NATIVE_CHRONICLE_SETTINGS, {
        enabled: true,
        writeMode: 'combined',
        keepRecentRawFloors: 5,
        recallMaxCount: 10,
        recallMaxChars: 16000,
        targetMinChars: 350,
        recentBridgeCount: 1,
        llmRerank: false,
        autoRetryMissing: true,
        settingsVersion: 2
    });

    // 2. normalizeNativeChronicleSettings clamping, fallbacks, boolean coercions, and immutability
    const defA = normalizeNativeChronicleSettings(undefined);
    const defB = normalizeNativeChronicleSettings(null);
    assert.deepEqual(defA, DEFAULT_NATIVE_CHRONICLE_SETTINGS);
    assert.deepEqual(defB, DEFAULT_NATIVE_CHRONICLE_SETTINGS);
    assert.notEqual(defA, defB, '每次归一化应返回独立对象副本');

    assert.deepEqual(normalizeNativeChronicleSettings({
        enabled: 'false',
        writeMode: 'relay',
        keepRecentRawFloors: 1,
        recallMaxCount: 99,
        recallMaxChars: 500,
        targetMinChars: 9999,
        recentBridgeCount: 99,
        llmRerank: 'true',
        autoRetryMissing: 0,
        settingsVersion: 3
    }), {
        enabled: false,
        writeMode: 'relay',
        keepRecentRawFloors: 2,
        recallMaxCount: 30,
        recallMaxChars: 1500,
        targetMinChars: 1000,
        recentBridgeCount: 5,
        llmRerank: true,
        autoRetryMissing: false,
        settingsVersion: 3
    });

    assert.deepEqual(normalizeNativeChronicleSettings({
        enabled: '1',
        writeMode: 'unknown_mode',
        keepRecentRawFloors: 100,
        recallMaxCount: 0,
        recallMaxChars: 90000,
        targetMinChars: 10,
        recentBridgeCount: -3,
        llmRerank: '0',
        autoRetryMissing: 'true'
    }), {
        enabled: true,
        writeMode: 'combined',
        keepRecentRawFloors: 50,
        recallMaxCount: 1,
        recallMaxChars: 40000,
        targetMinChars: 150,
        recentBridgeCount: 0,
        llmRerank: false,
        autoRetryMissing: true,
        settingsVersion: 2
    });

    assert.deepEqual(normalizeNativeChronicleSettings({
        keepRecentRawFloors: '',
        recallMaxCount: NaN,
        recallMaxChars: null,
        targetMinChars: 'bad',
        recentBridgeCount: '',
        llmRerank: 'invalid',
        settingsVersion: 'bad'
    }), DEFAULT_NATIVE_CHRONICLE_SETTINGS);

    // 3. normalizeRecentWindowSize allows 2..64 while preserving default 16
    assert.equal(normalizeRecentWindowSize(1), 2);
    assert.equal(normalizeRecentWindowSize(2), 2);
    assert.equal(normalizeRecentWindowSize(3), 3);
    assert.equal(normalizeRecentWindowSize(16), 16);
    assert.equal(normalizeRecentWindowSize(64), 64);
    assert.equal(normalizeRecentWindowSize(99), 64);
    assert.equal(normalizeRecentWindowSize(0), 16);
    assert.equal(normalizeRecentWindowSize(undefined), 16);
    assert.equal(normalizeRecentWindowSize('bad'), 16);

    // 4. getSettings() initializes, migrates v1 defaults once, and preserves custom & v2 manual choices
    delete hostStub.extension_settings[EXTENSION_NAME];
    const fresh = getSettings();
    assert.equal(fresh.recentWindowSize, 16, '默认 recentWindowSize 必须保持 16 向后兼容');
    assert.deepEqual(fresh.nativeChronicle, DEFAULT_NATIVE_CHRONICLE_SETTINGS);

    // Legacy v1 defaults (6 / 500 without settingsVersion) upgrade once to 10 / 350 and stamp settingsVersion=2
    hostStub.extension_settings[EXTENSION_NAME] = {
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 6,
            recallMaxChars: 16000,
            targetMinChars: 500,
            autoRetryMissing: true
        }
    };
    const migratedLegacy = getSettings();
    assert.deepEqual(migratedLegacy.nativeChronicle, {
        enabled: true,
        writeMode: 'combined',
        keepRecentRawFloors: 5,
        recallMaxCount: 10,
        recallMaxChars: 16000,
        targetMinChars: 350,
        recentBridgeCount: 1,
        llmRerank: false,
        autoRetryMissing: true,
        settingsVersion: 2
    });

    // Once stamped with settingsVersion=2, manual choices of 6 / 500 must NOT be overwritten
    migratedLegacy.nativeChronicle.recallMaxCount = 6;
    migratedLegacy.nativeChronicle.targetMinChars = 500;
    migratedLegacy.nativeChronicle.recentBridgeCount = 0;
    migratedLegacy.nativeChronicle.llmRerank = true;
    const preservedManual = getSettings();
    assert.equal(preservedManual.nativeChronicle.recallMaxCount, 6, 'settingsVersion=2 时手动设回 6 不得被再次覆盖');
    assert.equal(preservedManual.nativeChronicle.targetMinChars, 500, 'settingsVersion=2 时手动设回 500 不得被再次覆盖');
    assert.equal(preservedManual.nativeChronicle.recentBridgeCount, 0);
    assert.equal(preservedManual.nativeChronicle.llmRerank, true);
    assert.equal(preservedManual.nativeChronicle.settingsVersion, 2);

    // Custom pre-v2 user choices (12 / 650) are never overwritten during migration
    hostStub.extension_settings[EXTENSION_NAME] = {
        recentWindowSize: 2,
        nativeChronicle: {
            enabled: false,
            writeMode: 'relay',
            keepRecentRawFloors: 3,
            recallMaxCount: 12,
            recallMaxChars: 24000,
            targetMinChars: 650,
            autoRetryMissing: false
        }
    };
    const loaded = getSettings();
    assert.equal(loaded.recentWindowSize, 2);
    assert.deepEqual(loaded.nativeChronicle, {
        enabled: false,
        writeMode: 'relay',
        keepRecentRawFloors: 3,
        recallMaxCount: 12,
        recallMaxChars: 24000,
        targetMinChars: 650,
        recentBridgeCount: 1,
        llmRerank: false,
        autoRetryMissing: false,
        settingsVersion: 2
    });
    assert.equal(DEFAULT_NATIVE_CHRONICLE_SETTINGS.enabled, true, '默认常量不得被运行时设置污染');

    // 5. prompt_registry.js floorChronicle registration & default template
    assert.equal(PROMPT_KEYS.has('floorChronicle'), true);
    const def = PROMPT_DEFINITIONS.find(d => d.key === 'floorChronicle');
    assert.ok(def);
    assert.equal(def.label, '每楼纪要生成规范');
    assert.ok(def.description.length > 0);
    assert.equal(def.defaultTemplate, DEFAULT_FLOOR_CHRONICLE_RULES);
    assert.match(DEFAULT_FLOOR_CHRONICLE_RULES, /<haro_chronicle>/);
    assert.match(DEFAULT_FLOOR_CHRONICLE_RULES, /<\/haro_chronicle>/);
    assert.match(DEFAULT_FLOOR_CHRONICLE_RULES, /overview:/);
    assert.match(DEFAULT_FLOOR_CHRONICLE_RULES, /---public---/);
    assert.match(DEFAULT_FLOOR_CHRONICLE_RULES, /---private/);
    assert.match(DEFAULT_FLOOR_CHRONICLE_RULES, /\{\{targetMinChars\}\}/);
    assert.match(DEFAULT_FLOOR_CHRONICLE_RULES, /30字/);

    const normPrompts = normalizeCustomPrompts({ floorChronicle: '  自定义纪要规则 {{targetMinChars}}  ' });
    assert.deepEqual(normPrompts, { floorChronicle: '自定义纪要规则 {{targetMinChars}}' });
    const resolved = resolveCustomPrompt(normPrompts, 'floorChronicle', DEFAULT_FLOOR_CHRONICLE_RULES);
    assert.equal(interpolatePromptTemplate(resolved, { targetMinChars: 600 }), '自定义纪要规则 600');
    assert.equal(resolveCustomPrompt({}, 'floorChronicle', DEFAULT_FLOOR_CHRONICLE_RULES), DEFAULT_FLOOR_CHRONICLE_RULES);
});

test('4.0.6: backend_sync.js stripEmbeddingsFromSerialized 与后端备份信封完整保留 floorSummaries（含换页分支与空字段兼容）', async () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    await g.ingestEvent({
        event: { id: 'ev_bs_1', messageId: 1, participants: ['沈星'], floorStamp: 'stamp_1', swipe: 0 },
        facts: [{ id: 'f_bs_1', content: '沈星在旧码头记下船名。', entities: ['沈星'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_bs_1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    }, { skipEmbedding: true });

    // Without floorSummaries, stripped snapshot omits the key cleanly
    const bareStripped = stripEmbeddingsFromSerialized(g.serialize({ includeEmbeddings: false }));
    assert.equal('floorSummaries' in bareStripped, false);

    // With floorSummaries + swipe branch floorSummary
    g.setFloorSummary(1, makeChronicle(1, {
        sourceStamp: 'stamp_1',
        swipeId: 0,
        overview: '第1楼分支0船名纪要',
        segments: [
            { id: 's0', visibility: 'public', participants: ['沈星'], factIds: ['f_bs_1'], text: '沈星在旧码头记下货轮船名。' },
            { id: 's1', visibility: 'private', participants: ['沈星'], factIds: ['f_bs_1'], text: '沈星怀疑船名系伪造。' }
        ]
    }));
    g.switchSwipeBranch(1, 0, 1);
    g.setFloorSummary(1, makeChronicle(1, {
        sourceStamp: 'stamp_1_sw1',
        swipeId: 1,
        overview: '第1楼分支1纪要',
        manualEdited: true,
        source: 'manual'
    }));

    const ser = g.serialize({ includeEmbeddings: true });
    const stripped = stripEmbeddingsFromSerialized(ser);
    assert.ok(Array.isArray(stripped.floorSummaries));
    assert.equal(stripped.floorSummaries.length, 1);
    assert.equal(stripped.floorSummaries[0][1].overview, '第1楼分支1纪要');
    assert.equal(stripped.floorSummaries[0][1].manualEdited, true);
    assert.notEqual(stripped.floorSummaries[0][1], ser.floorSummaries[0][1], 'stripEmbeddingsFromSerialized 必须深拷贝 floorSummaries');
    assert.equal(stripped.swipeBranches[0][1][0][1].floorSummary.overview, '第1楼分支0船名纪要');

    const packed = buildBackendBackupEnvelope(ser, { uid: 'uid-chron-1', ownerChatId: 'chat-chron-1', revision: 2 });
    assert.equal(packed.ok, true);
    assert.equal(packed.envelope.graph.floorSummaries.length, 1);

    // Resolve from backend and deserialize back into fresh graph
    const resolved = resolveBestGraphSnapshot(null, packed.envelope, { chatId: 'chat-chron-1', uid: 'uid-chron-1' });
    assert.equal(resolved.source, 'backend');
    const restored = new LongTermEpistemicGraph();
    restored.deserialize(resolved.data);
    assert.equal(restored.getFloorSummary(1)?.overview, '第1楼分支1纪要');
    assert.equal(restored.getFloorSummary(1)?.manualEdited, true);
    assert.equal(restored.swipeBranches.get(1)?.get('0')?.floorSummary?.overview, '第1楼分支0船名纪要');
});

