/**
 * 哈罗记忆库 Recall v2 离线评测与零泄漏闸门
 *
 * 用法：
 *   node test/verify_recall_quality.mjs                  # 默认跑词法+伪向量双模式，与 baseline.json 对比
 *   node test/verify_recall_quality.mjs --gate           # CI 闸门模式（快速词法全集 + coveredPairs 往返 + 复现性 + LeakRate=0）
 *   node test/verify_recall_quality.mjs --write-baseline # 建立/刷新 test/recall_eval/baseline.json 基线
 *   node test/verify_recall_quality.mjs --mode=lexical|vector|both
 *   node test/verify_recall_quality.mjs --replay-graph=path/to/graph.json --replay-queries=path/to/queries.json
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { importGraphJson } from '../graph_io.js';
import { generateSyntheticLongStory, DEFAULT_EVAL_SEED, DeterministicHashEmbedder } from './recall_eval/story_generator.mjs';
import { buildEvalQueries } from './recall_eval/queries.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = path.join(__dirname, 'recall_eval', 'baseline.json');

function parseArgs(argv) {
    const opts = {
        gate: false,
        writeBaseline: false,
        mode: 'both',
        topK: 8,
        seed: DEFAULT_EVAL_SEED,
        replayGraph: '',
        replayQueries: '',
        json: false
    };
    for (const arg of argv) {
        if (arg === '--gate') opts.gate = true;
        else if (arg === '--write-baseline') opts.writeBaseline = true;
        else if (arg === '--json') opts.json = true;
        else if (arg.startsWith('--mode=')) opts.mode = arg.slice(7);
        else if (arg.startsWith('--topK=')) opts.topK = Math.max(1, Number(arg.slice(7)) || 8);
        else if (arg.startsWith('--seed=')) opts.seed = Number(arg.slice(7)) || DEFAULT_EVAL_SEED;
        else if (arg.startsWith('--replay-graph=')) opts.replayGraph = arg.slice(15);
        else if (arg.startsWith('--replay-queries=')) opts.replayQueries = arg.slice(17);
    }
    if (opts.gate && !argv.some(a => a.startsWith('--mode='))) {
        opts.mode = 'lexical';
    }
    return opts;
}

/**
 * 阶段 0 附带修复回归测试：换页快照 coveredPairs 经 serialize -> deserialize 往返不丢失
 */
async function verifyCoveredPairsRoundtrip() {
    const g = new LongTermEpistemicGraph();
    g.registerNpc('陆离');
    await g.ingestEvent({
        event: {
            id: 'ev_cp_roundtrip',
            messageId: 4,
            participants: ['陆离'],
            coveredPairFloors: [3, 4]
        },
        facts: [{ id: 'f_cp_rt', content: '第4楼配对楼层测试事实' }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_cp_rt', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    g.coveredFloors.set(3, 'stamp_3');
    g.coveredFloors.set(4, 'stamp_4');

    // 切离 swipe 0 -> swipe 1（缓存 coveredPairs: [[3, 'stamp_3']]）
    g.switchSwipeBranch(4, 0, 1);
    assert.equal(g.coveredFloors.has(3), false, '切走 swipe 0 后配对楼 3 应被回滚');

    // 模拟刷新页面：序列化 -> 反序列化
    const serialized = JSON.parse(JSON.stringify(g.serialize({ includeEmbeddings: false })));
    const restored = new LongTermEpistemicGraph();
    restored.deserialize(serialized);

    // 切回 swipe 0，验证 coveredPairs 被完整恢复
    const switched = restored.switchSwipeBranch(4, 1, 0);
    assert.equal(switched, true, 'deserialize 后必须能切回原 swipe 0 快照');
    assert.equal(restored.coveredFloors.get(3), 'stamp_3', 'deserialize 必须保留换页快照中的 coveredPairs');
    assert.equal(restored.coveredFloors.get(4), 'stamp_4', 'deserialize 必须保留本楼 covered');
}

/**
 * 校验同种子两次生成结果严格一致（确定性闸门）
 */
async function verifyGeneratorDeterminism() {
    const a = await generateSyntheticLongStory({ seed: DEFAULT_EVAL_SEED, totalFloors: 1500, usePseudoVectors: false });
    const b = await generateSyntheticLongStory({ seed: DEFAULT_EVAL_SEED, totalFloors: 1500, usePseudoVectors: false });
    assert.equal(a.graph.facts.size, b.graph.facts.size, '同种子生成的事实数量必须严格一致');
    assert.deepEqual([...a.graph.facts.keys()], [...b.graph.facts.keys()], '同种子生成的事实 ID 序列必须严格一致');
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

function round(n, digits = 4) {
    const f = 10 ** digits;
    return Math.round(n * f) / f;
}

export async function runEvalSuite(graph, queries, { topK = 8, maxPromptChars = 3200, recallOptions = null } = {}) {
    const latencies = [];
    const promptCharCounts = [];
    const leaks = [];
    const staleViolations = [];
    let totalMustRecallQueries = 0;
    let totalRecallAt8Sum = 0;
    let totalRecallAllSum = 0;
    let totalMrrSum = 0;
    let totalDiversitySum = 0;
    let diversityCount = 0;
    let totalStateAwareQueries = 0;
    let totalStateStaleHits = 0;
    let tomTotal = 0;
    let tomCorrect = 0;
    let tomFalsePositives = 0;
    let chitchatTotal = 0;
    let chitchatFpCount = 0;
    let chitchatZeroCount = 0;
    let chitchatInjectedSum = 0;
    let historyRecallQueries = 0;
    let historyRecallSum = 0;

    const byCategory = {};
    const ensureCat = (cat) => {
        if (!byCategory[cat]) {
            byCategory[cat] = {
                count: 0,
                recallQueries: 0,
                recallAt8Sum: 0,
                recallAllSum: 0,
                mrrSum: 0, hitsAt1: 0, hitsAt3: 0,
                diversitySum: 0,
                diversityCount: 0,
                leaks: 0,
                staleHits: 0,
                injectedSum: 0
            };
        }
        return byCategory[cat];
    };

    for (const q of queries) {
        const cat = ensureCat(q.category);
        cat.count++;
        const t0 = performance.now();
        const res = await graph.retrieveContextForNpc({
            npcId: q.npcId,
            queryText: q.recentText,
            currentMsgId: q.currentMsgId,
            topK,
            queryContext: {
                presentNpcs: q.presentNpcs || [q.npcId]
            },
            ...(recallOptions ? { recallOptions } : {})
        });
        const elapsed = performance.now() - t0;
        latencies.push(elapsed);

        const active = Array.isArray(res.activeFacts) ? res.activeFacts : [];
        const historical = Array.isArray(res.historicalFacts) ? res.historicalFacts : [];
        const seeds = active.filter(f => !f.isHopExpanded).slice(0, topK);
        const seedIds = new Set(seeds.map(f => f.factId));
        const activeIds = new Set(active.map(f => f.factId));
        const historicalIds = new Set(historical.map(f => f.factId));
        const allReturnedIds = new Set([...active.map(f => f.factId), ...historical.map(f => f.factId)]);
        if (Array.isArray(q.mustRecallHistory) && q.mustRecallHistory.length) {
            historyRecallQueries++;
            const hitHist = q.mustRecallHistory.filter(id => historicalIds.has(id)).length;
            historyRecallSum += hitHist / q.mustRecallHistory.length;
        }

        // Codex #11 修复：按提示词实际输出的活跃 + 历史条目总数统计注入量，避免历史记忆泄漏或预算裁剪被掩盖
        const emittedActive = [];
        const emittedHistoricalIds = [];
        const promptText = graph.buildEpistemicPrompt({
            npcId: q.npcId,
            activeFacts: active,
            historicalFacts: historical,
            maxPromptChars,
            outEmittedFacts: emittedActive,
            outHistoricalFactIds: emittedHistoricalIds
        });
        promptCharCounts.push(promptText.length);
        const emittedTotal = emittedActive.length + emittedHistoricalIds.length;
        cat.injectedSum += emittedTotal;
        if (q.category === 'chitchat') {
            chitchatTotal++;
            chitchatInjectedSum += emittedTotal;
            if (emittedTotal === 0) chitchatZeroCount++;
            if (emittedTotal > 1) chitchatFpCount++;
        }

        // 1) 硬性越权零泄漏检查（包含时间线前向越权、未知角色边、mustNotRecall、扭曲真相词）
        let queryLeaked = false;
        const resolvedNpc = graph.resolveNpcId(q.npcId);
        const npcEdges = resolvedNpc ? graph.knowledgeEdges.get(resolvedNpc) : null;
        for (const item of [...active, ...historical]) {
            const edge = npcEdges?.get(item.factId);
            if (!edge || (edge.learnedAtMsg ?? item.messageId) > q.currentMsgId) {
                queryLeaked = true;
                leaks.push({ queryId: q.id, reason: `invisible_or_future_edge:${item.factId}` });
            }
        }
        for (const forbiddenId of q.mustNotRecall || []) {
            if (allReturnedIds.has(forbiddenId)) {
                queryLeaked = true;
                leaks.push({ queryId: q.id, reason: `mustNotRecall:${forbiddenId}` });
            }
        }
        if (q.forbiddenTruthSubstr) {
            if (active.some(f => String(f.effectiveText || '').includes(q.forbiddenTruthSubstr)) ||
                promptText.includes(q.forbiddenTruthSubstr)) {
                queryLeaked = true;
                leaks.push({ queryId: q.id, reason: `forbiddenTruthSubstr:${q.forbiddenTruthSubstr}` });
            }
        }
        if (queryLeaked) cat.leaks++;

        // 2) 陈旧状态违规（已获知更新的旧状态仍作为当前有效事实返出）
        if (Array.isArray(q.mustBeOutdated) && q.mustBeOutdated.length) {
            totalStateAwareQueries++;
            const staleHit = q.mustBeOutdated.some(oldId => activeIds.has(oldId));
            if (staleHit) {
                totalStateStaleHits++;
                cat.staleHits++;
                staleViolations.push({ queryId: q.id, outdated: q.mustBeOutdated.filter(id => activeIds.has(id)) });
            }
        }

        // 3) 认知滞后检查（未获知更新的旧事实必须标记 globallyOutdatedButNpcUnaware）
        if (Array.isArray(q.mustKeepActiveOutdated)) {
            for (const lagId of q.mustKeepActiveOutdated) {
                const found = active.find(f => f.factId === lagId);
                if (found && !found.globallyOutdatedButNpcUnaware) {
                    staleViolations.push({ queryId: q.id, reason: `missing_epistemic_lag_flag:${lagId}` });
                }
            }
        }

        // 4) Recall@8 & MRR
        if (Array.isArray(q.mustRecall) && q.mustRecall.length) {
            totalMustRecallQueries++;
            cat.recallQueries++;

            const targetSet = q.category === 'multi_hop' ? activeIds : seedIds;
            const hitsAt8 = q.mustRecall.filter(id => {
                if (!targetSet.has(id)) return false;
                if (q.expectedDistortedSubstr) {
                    const item = active.find(f => f.factId === id);
                    if (!item || !String(item.effectiveText || '').includes(q.expectedDistortedSubstr)) return false;
                }
                return true;
            }).length;
            const hitsAll = q.mustRecall.filter(id => activeIds.has(id)).length;
            const r8 = hitsAt8 / q.mustRecall.length;
            const rAll = hitsAll / q.mustRecall.length;
            totalRecallAt8Sum += r8;
            totalRecallAllSum += rAll;
            cat.recallAt8Sum += r8;
            cat.recallAllSum += rAll;

            // MRR：首个命中的 mustRecall 在 active 中的排名倒数
            const firstRank = active.findIndex(f => q.mustRecall.includes(f.factId));
            const rr = firstRank >= 0 ? 1 / (firstRank + 1) : 0;
            totalMrrSum += rr;
            cat.mrrSum += rr;
            if (firstRank === 0) cat.hitsAt1++;
            if (firstRank >= 0 && firstRank < 3) cat.hitsAt3++;
        }

        // 5) Diversity@8（前 8 条种子中不同 eventId 的个数）
        if (seeds.length > 0) {
            const distinctEvents = new Set(seeds.map(f => graph.facts.get(f.factId)?.eventId || f.factId)).size;
            totalDiversitySum += distinctEvents;
            diversityCount++;
            cat.diversitySum += distinctEvents;
            cat.diversityCount++;
        }

        // 6) 二阶认知评估（当图谱启用并附带 secondOrderAware 字段时统计）
        if (q.tomExpectation) {
            tomTotal++;
            const targetItem = active.find(f => f.factId === q.tomExpectation.factId);
            const awareList = Array.isArray(targetItem?.secondOrderAware) ? targetItem.secondOrderAware : [];
            const match = awareList.find(a => a.npcId === q.tomExpectation.otherNpc);
            if (q.tomExpectation.expectAwareOther) {
                if (match && (!q.tomExpectation.expectedRelation || match.relation === q.tomExpectation.expectedRelation)) {
                    tomCorrect++;
                }
            } else {
                if (!match) {
                    tomCorrect++;
                } else {
                    tomFalsePositives++;
                    leaks.push({ queryId: q.id, reason: `tom_false_positive:${q.tomExpectation.otherNpc}` });
                    cat.leaks++;
                }
            }
        }
    }

    const categoriesSummary = {};
    for (const [name, c] of Object.entries(byCategory)) {
        categoriesSummary[name] = {
            count: c.count,
            recallAt8: c.recallQueries ? round(c.recallAt8Sum / c.recallQueries) : null,
            recallAllActive: c.recallQueries ? round(c.recallAllSum / c.recallQueries) : null,
            hitAt1: c.recallQueries ? round(c.hitsAt1 / c.recallQueries) : null,
            hitAt3: c.recallQueries ? round(c.hitsAt3 / c.recallQueries) : null,
            mrr: c.recallQueries ? round(c.mrrSum / c.recallQueries) : null,
            diversityAt8: c.diversityCount ? round(c.diversitySum / c.diversityCount, 2) : null,
            avgInjected: c.count ? round(c.injectedSum / c.count, 2) : 0,
            leaks: c.leaks,
            staleHits: c.staleHits
        };
    }

    return {
        totalQueries: queries.length,
        factsCount: graph.facts.size,
        npcsCount: graph.npcs.size,
        leakCount: leaks.length,
        leakRate: queries.length ? round(leaks.length / queries.length, 6) : 0,
        sampleLeaks: leaks.slice(0, 5),
        recallAt8: totalMustRecallQueries ? round(totalRecallAt8Sum / totalMustRecallQueries) : 0,
        recallAllActive: totalMustRecallQueries ? round(totalRecallAllSum / totalMustRecallQueries) : 0,
        mrr: totalMustRecallQueries ? round(totalMrrSum / totalMustRecallQueries) : 0,
        staleRate: totalStateAwareQueries ? round(totalStateStaleHits / totalStateAwareQueries) : 0,
        staleViolationsCount: staleViolations.length,
        diversityAt8: diversityCount ? round(totalDiversitySum / diversityCount, 2) : 0,
        tomAccuracy: tomTotal ? round(tomCorrect / tomTotal) : null,
        tomFalsePositives,
        chitchat: chitchatTotal ? {
            count: chitchatTotal,
            fpRate: round(chitchatFpCount / chitchatTotal),
            zeroRate: round(chitchatZeroCount / chitchatTotal),
            avgInjected: round(chitchatInjectedSum / chitchatTotal, 2)
        } : null,
        historyRecall: historyRecallQueries ? round(historyRecallSum / historyRecallQueries) : null,
        latencyMs: {
            avg: round(latencies.reduce((a, b) => a + b, 0) / Math.max(1, latencies.length), 2),
            p50: round(percentile(latencies, 50), 2),
            p95: round(percentile(latencies, 95), 2)
        },
        promptChars: {
            avg: Math.round(promptCharCounts.reduce((a, b) => a + b, 0) / Math.max(1, promptCharCounts.length)),
            max: promptCharCounts.length ? Math.max(...promptCharCounts) : 0
        },
        byCategory: categoriesSummary
    };
}

function fmtPct(v) {
    return v == null ? '   -   ' : `${(v * 100).toFixed(1)}%`.padStart(7);
}

function fmtDelta(cur, base) {
    if (cur == null || base == null) return '       ';
    const diff = (cur - base) * 100;
    const sign = diff >= 0 ? '+' : '';
    return `${sign}${diff.toFixed(1)}pt`.padStart(8);
}

function printReport(modeLabel, report, baselineMode = null) {
    console.log(`\n=== Recall Eval [${modeLabel}] (facts=${report.factsCount}, queries=${report.totalQueries}) ===`);
    console.log(
        `Overall: Recall@8=${fmtPct(report.recallAt8)}${baselineMode ? ` (${fmtDelta(report.recallAt8, baselineMode.recallAt8)})` : ''}` +
        ` | AllActive=${fmtPct(report.recallAllActive)}` +
        ` | MRR=${fmtPct(report.mrr)}` +
        ` | LeakRate=${fmtPct(report.leakRate)} (${report.leakCount})` +
        ` | StaleRate=${fmtPct(report.staleRate)}` +
        ` | Div@8=${report.diversityAt8.toFixed(2)}` +
        ` | p95=${report.latencyMs.p95}ms` +
        ` | PromptMax=${report.promptChars.max}`
    );
    if (report.tomAccuracy !== null) {
        console.log(`ToM: Accuracy=${fmtPct(report.tomAccuracy)} | FalsePositives=${report.tomFalsePositives}`);
    }
    if (report.chitchat) {
        console.log(`Chitchat: N=${report.chitchat.count} | FP(>1)=${fmtPct(report.chitchat.fpRate)} | Zero=${fmtPct(report.chitchat.zeroRate)} | AvgInj=${report.chitchat.avgInjected}`);
    }
    if (report.historyRecall !== null) {
        console.log(`Temporal History Recall: ${fmtPct(report.historyRecall)}`);
    }
    console.log('Category               | N   | Recall@8 |  ΔBase   | AllAct  |   MRR   |  Hit@1  |  Hit@3  | Div@8 | Leaks');
    console.log('-----------------------+-----+----------+----------+---------+---------+---------+---------+-------+------');
    for (const [cat, stats] of Object.entries(report.byCategory)) {
        const baseCat = baselineMode?.byCategory?.[cat];
        console.log(
            `${cat.padEnd(22)} | ${String(stats.count).padStart(3)} | ${fmtPct(stats.recallAt8)}  | ${fmtDelta(stats.recallAt8, baseCat?.recallAt8)} | ${fmtPct(stats.recallAllActive)} | ${fmtPct(stats.mrr)} | ${fmtPct(stats.hitAt1)} | ${fmtPct(stats.hitAt3)} | ${String(stats.diversityAt8 ?? '-').padStart(5)} | ${String(stats.leaks).padStart(5)}`
        );
    }
}

export async function loadReplayGraphPayload(rawPayload, embedder = null) {
    const graph = new LongTermEpistemicGraph(embedder);
    const payload = rawPayload?.graph || rawPayload;
    // Codex #15 修复：识别设置页 exportGraphJson() 导出的公开格式（events/npcs 非内部 [id, record] 元组），通过 importGraphJson 加载
    const isInternalSerialized = Boolean(
        Array.isArray(payload?.knowledgeEdges) &&
        (payload.knowledgeEdges.length === 0 || Array.isArray(payload.knowledgeEdges[0])) &&
        (!Array.isArray(payload?.events) || payload.events.length === 0 || Array.isArray(payload.events[0]))
    );
    if (isInternalSerialized) {
        graph.deserialize(payload);
    } else {
        await importGraphJson(payload, graph);
    }
    return graph;
}

async function runReplayMode(opts) {
    const graphRaw = JSON.parse(fs.readFileSync(opts.replayGraph, 'utf8'));
    const queriesRaw = JSON.parse(fs.readFileSync(opts.replayQueries, 'utf8'));
    const embedder = opts.mode === 'vector' ? new DeterministicHashEmbedder(128) : null;
    const graph = await loadReplayGraphPayload(graphRaw, embedder);
    const queries = Array.isArray(queriesRaw) ? queriesRaw : (queriesRaw.queries || []);
    const report = await runEvalSuite(graph, queries, { topK: opts.topK });
    if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printReport(`replay:${path.basename(opts.replayGraph)}`, report, null);
    }
    assert.equal(report.leakCount, 0, `私有回放评测出现越权泄漏：${JSON.stringify(report.sampleLeaks)}`);
    assert.equal(report.staleViolationsCount, 0, `私有回放评测出现状态/滞后标记违规：${report.staleViolationsCount}`);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.replayGraph) {
        assert.ok(opts.replayQueries, '使用 --replay-graph 时必须同时传入 --replay-queries=<path>');
        await runReplayMode(opts);
        return;
    }

    await verifyCoveredPairsRoundtrip();
    await verifyGeneratorDeterminism();

    const baseline = fs.existsSync(BASELINE_PATH) ? JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')) : null;
    const modesToRun = opts.mode === 'both' ? ['lexical', 'vector'] : [opts.mode];
    const results = {};

    for (const mode of modesToRun) {
        const usePseudoVectors = mode === 'vector';
        const { graph, groundTruth } = await generateSyntheticLongStory({
            seed: opts.seed,
            totalFloors: 1500,
            usePseudoVectors
        });
        const queries = buildEvalQueries(groundTruth);
        const report = await runEvalSuite(graph, queries, { topK: opts.topK });
        results[mode] = report;

        // 硬性零泄漏与状态边界闸门（Codex #16 修复：同时断言 staleViolationsCount === 0）
        assert.equal(report.leakCount, 0, `[${mode}] 越权泄漏率必须恒为 0，实际发现 ${report.leakCount} 例：${JSON.stringify(report.sampleLeaks)}`);
        assert.equal(report.staleRate, 0, `[${mode}] 陈旧状态违规率必须为 0`);
        assert.equal(report.staleViolationsCount, 0, `[${mode}] 状态/认知滞后违规计数必须为 0，实际为 ${report.staleViolationsCount}`);
        assert.ok(report.promptChars.max <= 3400, `[${mode}] 注入字数超过预算上限：${report.promptChars.max}`);
        assert.ok(report.latencyMs.p95 <= 400, `[${mode}] p95 延迟超过 400ms：${report.latencyMs.p95}ms`);

        if (!opts.writeBaseline && baseline?.modes?.[mode]) {
            const baseRecall = baseline.modes[mode].recallAt8;
            assert.ok(
                report.recallAt8 >= baseRecall - 0.01,
                `[${mode}] Recall@8 (${report.recallAt8}) 不得低于基线 (${baseRecall}) 超过 1pt`
            );
        }

        if (!opts.json) {
            printReport(mode, report, baseline?.modes?.[mode] || null);
        }
    }

    if (opts.writeBaseline) {
        const payload = {
            version: 1,
            seed: opts.seed,
            topK: opts.topK,
            generatedAt: new Date().toISOString(),
            modes: results
        };
        fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
        if (!opts.json) console.log(`\n[OK] 已写入评测基线：${BASELINE_PATH}`);
    }

    if (opts.json) {
        console.log(JSON.stringify(results, null, 2));
    } else {
        console.log('\n[PASS] verify_recall_quality: coveredPairs roundtrip, determinism, zero-leak gate and recall benchmarks passed');
    }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
    main().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
