// Author-only local reverse recall explainer (0 LLM calls, 0 remote vector calls).
// Never inject this diagnostic view into any character prompt.
import { collectVisibleEvidence } from './recall_candidates.js';
import { scoreLocalEvidence, fuseVectorScores } from './recall_scoring.js';
import { selectRecallSeeds } from './recall_selection.js';
import { expandEvidenceLinks } from './recall_expansion.js';
import { normalizeRecallV2Options } from './recall_signals.js';
import { isEdgeLeakQuarantined } from './recall_feedback.js';
import { wordSegmenter } from './graph_primitives.js';

export const EXPLAIN_REASON_LABELS = Object.freeze({
    not_in_graph: '图谱未记录',
    source_deleted: '来源已失效',
    not_known_by_npc: '角色不知情（防串戏拦截）',
    leak_quarantined: '疑似越界已隔离',
    compacted_transient: '已精简休眠',
    merged_noise: '已合并入主事实',
    superseded: '已被更新状态取代',
    in_recent_window: '已在近期原文窗口内',
    below_topk_or_gate: '相关分未进入前排',
    budget_trimmed: '超字数预算被裁切',
    selected: '已正常选入本轮提示词'
});

function extractTokens(text) {
    const out = [];
    const seen = new Set();
    const low = String(text || '').trim().toLowerCase();
    if (!low) return out;
    for (const part of wordSegmenter.segment(low)) {
        if (!part.isWordLike) continue;
        const seg = part.segment.trim();
        if (seg.length < 2 || seen.has(seg)) continue;
        seen.add(seg);
        out.push(seg);
    }
    return out;
}

function findTargetFacts(graph, targetRaw, resolvedNpc, maxMatches = 5) {
    const target = String(targetRaw || '').trim();
    if (!target || !graph?.facts?.size) return [];
    const low = target.toLowerCase();

    // 1) Exact factId / shortId lookup
    const direct = graph.resolveFactRef ? graph.resolveFactRef(target) : graph.facts.get(target);
    if (direct) return [direct];
    for (const f of graph.facts.values()) {
        if (!f) continue;
        if (String(f.id || '').toLowerCase() === low || String(f.shortId || '').toLowerCase() === low) {
            return [f];
        }
    }

    // 2) Floor number lookup: #40 or 第40楼 or 40楼
    const floorMatch = target.match(/^(?:#|第\s*)?(\d+)\s*楼?$/u);
    if (floorMatch && /^#|楼|第/u.test(target)) {
        const fl = Number(floorMatch[1]);
        return [...graph.facts.values()]
            .filter(f => f && f.messageId === fl)
            .sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0))
            .slice(0, maxMatches);
    }

    // 3) Keyword / substring matching across facts + this NPC's distorted version
    const tokens = extractTokens(low);
    const npcEdges = resolvedNpc ? graph.knowledgeEdges?.get(resolvedNpc) : null;
    const scored = [];
    for (const f of graph.facts.values()) {
        if (!f) continue;
        const edge = npcEdges?.get(f.id);
        const hay = [
            f.shortId,
            f.content,
            edge?.distortedContent,
            ...(Array.isArray(f.entities) ? f.entities : []),
            ...(Array.isArray(f.keywords) ? f.keywords : [])
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hay) continue;
        let matchScore = 0;
        if (hay.includes(low)) {
            matchScore += 10;
        } else if (tokens.length > 0) {
            const hits = tokens.filter(t => hay.includes(t)).length;
            if (hits === 0) continue;
            if (tokens.length >= 2 && hits < Math.ceil(tokens.length * 0.5)) continue;
            matchScore += hits * 2;
        } else {
            continue;
        }
        // Prefer non-deleted and known facts when ranking ambiguous keyword hits
        if (!f.sourceDeleted && !graph.isFactSourceDeleted?.(f)) matchScore += 2;
        if (edge && !edge.forgotten) matchScore += 1;
        scored.push({ fact: f, matchScore });
    }
    scored.sort((a, b) => (b.matchScore - a.matchScore) || ((b.fact.messageId ?? -1) - (a.fact.messageId ?? -1)));
    return scored.slice(0, maxMatches).map(x => x.fact);
}

function findSurvivingSuperseder(graph, fact, cutoff) {
    const seen = new Set([fact.id]);
    let cur = fact;
    let latest = null;
    while (cur?.supersededBy && !seen.has(cur.supersededBy)) {
        seen.add(cur.supersededBy);
        const next = graph.facts.get(cur.supersededBy);
        if (!next) break;
        if (!next.sourceDeleted && !graph.isFactSourceDeleted?.(next) && (next.messageId ?? 0) <= cutoff) {
            latest = next;
        }
        cur = next;
    }
    return latest;
}

function summarizeBreakdownFactors(cand, edge, kthScore, topK) {
    const bits = [];
    const b = cand?.scoreBreakdown || {};
    if (Number.isFinite(cand?.score)) bits.push(`本地分 ${cand.score.toFixed(3)}`);
    if (Number.isFinite(kthScore) && kthScore > 0) bits.push(`前 ${topK} 门槛约 ${kthScore.toFixed(3)}`);
    if ((b.lexical || 0) <= 0.01) bits.push('当前提问未命中该条实词/实体');
    if (b.negativeTriggerPenalty > 0 || (Array.isArray(edge?.negativeTriggers) && edge.negativeTriggers.length)) {
        bits.push(`避雷词降权（${(edge?.negativeTriggers || []).slice(0, 3).join('、') || '命中'}）`);
    }
    if ((edge?.noiseCount || 0) > 0) bits.push(`冗余降权 ×${edge.noiseCount}`);
    if ((edge?.staleCount || 0) > 0) bits.push(`过时降权 ×${edge.staleCount}`);
    if (b.memoryTier === 'transient' || cand?.memoryTier === 'transient') bits.push('临时记忆轻降权(×0.88)');
    return bits;
}

/**
 * 纯本地反向归因：解释某条事实（或关键词/#楼号）在指定角色与提问下为什么没有进入最终注入。
 */
export function diagnoseFactRecall(graph, {
    npcId = '',
    target = '',
    turnQuery = '',
    currentMsgId = Infinity,
    topK = 8,
    maxPromptChars = 3200,
    queryContext = null,
    recallOptions = null,
    visibleFullFloors = null,
    hiddenFloorCeiling = null,
    fallbackToVisible = true,
    maxMatches = 5
} = {}) {
    const cleanTarget = String(target || '').trim();
    const resolvedNpc = graph?.resolveNpcId ? graph.resolveNpcId(npcId) : String(npcId || '').trim();
    const cutoff = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
    topK = Math.max(1, Math.min(24, Math.trunc(Number(topK)) || 8));

    if (!cleanTarget) {
        return { ok: false, error: '请输入要排查的关键词、事实编号（如 f12）或楼号（如 #40）', npcId: resolvedNpc, target: cleanTarget, results: [] };
    }
    if (!resolvedNpc || !graph?.npcs?.has(resolvedNpc)) {
        return { ok: false, error: '请先选择有效的活跃角色', npcId: resolvedNpc, target: cleanTarget, results: [] };
    }

    const matchedFacts = findTargetFacts(graph, cleanTarget, resolvedNpc, maxMatches);
    if (!matchedFacts.length) {
        return {
            ok: true,
            npcId: resolvedNpc,
            target: cleanTarget,
            results: [{
                code: 'not_in_graph',
                label: EXPLAIN_REASON_LABELS.not_in_graph,
                factId: '',
                shortId: '',
                messageId: null,
                content: '',
                detail: `图谱中找不到与「${cleanTarget}」匹配的已入库事实。`,
                hint: '原楼可能尚未建图、被正文过滤规则跳过，或提取时漏记；可前往「回填 → 选楼预览」核查并补提。'
            }]
        };
    }

    // Run one exact local retrieval + prompt budget pass (0 LLM, 0 remote vector API).
    const rOpts = normalizeRecallV2Options(recallOptions ?? graph.recallOptions);
    const npcEdges = graph.knowledgeEdges.get(resolvedNpc) || new Map();
    const view = {
        graph,
        resolvedNpc,
        npcEdges,
        queryText: String(turnQuery || ''),
        queryContext: queryContext || null,
        currentMsgId: cutoff,
        topK,
        rOpts,
        visibleFullFloors,
        hiddenFloorCeiling,
        fallbackToVisible
    };
    const evidence = collectVisibleEvidence(view);
    const vector = { provider: null, space: '', revision: 0, canRankByVector: false };
    const local = scoreLocalEvidence(view, evidence, vector);
    const fused = fuseVectorScores(view, evidence, vector, local, null);
    const selection = selectRecallSeeds(view, evidence, vector, local, fused);
    const { activeFacts } = expandEvidenceLinks(view, evidence, local, selection, {
        effectiveIsChitchat: fused.effectiveIsChitchat,
        sortedSeeds: selection.sortedSeeds,
        usedLlmRerank: false,
        rerankRejectedIds: new Set(),
        queryVec: null,
        space: ''
    });

    const coreFacts = Array.isArray(selection.coreFacts) ? selection.coreFacts : [];
    const emittedFacts = [];
    if (typeof graph.buildEpistemicPrompt === 'function') {
        graph.buildEpistemicPrompt({
            npcId: resolvedNpc,
            activeFacts,
            coreFacts,
            historicalFacts: [],
            maxPromptChars,
            recallOptions: rOpts,
            outEmittedFacts: emittedFacts,
            visibleFullFloors,
            hiddenFloorCeiling,
            queryText: String(turnQuery || ''),
            queryContext: {
                ...(queryContext || {}),
                queryText: String(turnQuery || ''),
                currentMsgId: cutoff
            }
        });
    }

    const emittedSet = new Set(emittedFacts.map(f => f.factId));
    const selectedPoolSet = new Set([
        ...coreFacts.map(f => f.factId),
        ...activeFacts.map(f => f.factId)
    ]);
    const activeOrder = selection.activePoolSorted || [];
    const activeRankMap = new Map(activeOrder.map((c, idx) => [c.factId, idx + 1]));
    const visibleCandidateSet = new Set((selection.visibleCandidates || []).map(c => c.factId));
    const seedPoolSet = new Set((selection.seedPool || []).map(c => c.factId));
    const fullRankList = [...local.candidateMap.values()]
        .filter(c => !c.isSupersededInNpcMind)
        .sort((a, b) => (b.score || 0) - (a.score || 0));
    const fullRankMap = new Map(fullRankList.map((c, idx) => [c.factId, idx + 1]));
    const kthCand = selection.sortedSeeds?.length >= topK
        ? selection.sortedSeeds[topK - 1]
        : activeOrder[Math.min(activeOrder.length, topK) - 1];
    const kthScore = Number.isFinite(kthCand?.score) ? kthCand.score : null;

    const results = matchedFacts.map(fact => {
        const shortId = fact.shortId || fact.id;
        const stored = npcEdges.get(fact.id);
        const atFloor = graph._evidenceAt ? graph._evidenceAt(resolvedNpc, fact.id, cutoff) : stored;
        const base = {
            factId: fact.id,
            shortId,
            messageId: Number.isInteger(fact.messageId) ? fact.messageId : null,
            content: String((atFloor?.distortedContent || stored?.distortedContent || fact.content) || '').trim()
        };

        // 1) Source deleted / invalidated
        if (fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) {
            return {
                ...base,
                code: 'source_deleted',
                label: EXPLAIN_REASON_LABELS.source_deleted,
                detail: `第 ${fact.messageId} 楼来源已被删除、换页覆盖或对应归档失效。`,
                hint: '该条已自动停用；如属误删可在原楼重跑或手动补记。'
            };
        }

        // 2) Not known by this NPC (epistemic isolation working!)
        if (!stored) {
            const revoked = Array.isArray(fact.authorRevoked) && fact.authorRevoked.includes(resolvedNpc);
            return {
                ...base,
                code: 'not_known_by_npc',
                label: EXPLAIN_REASON_LABELS.not_known_by_npc,
                detail: revoked
                    ? `「${resolvedNpc}」对此事的知情权已被人工撤销。`
                    : `「${resolvedNpc}」在知情矩阵中无此事实的授权记录（未亲历/目击/听闻）。`,
                hint: '这是防串戏知情隔离在正常工作，并非漏召回；若确应知情，可到「矩阵」手动授知情。'
            };
        }
        if (stored.forgotten || stored.confidence === 0) {
            return {
                ...base,
                code: 'not_known_by_npc',
                label: EXPLAIN_REASON_LABELS.not_known_by_npc,
                detail: `「${resolvedNpc}」对这条记忆处于已忘却或零置信度状态。`,
                hint: '如需重新启用，可在知情矩阵中核对并重新授知情。'
            };
        }
        const learnedAt = Number.isInteger(stored.learnedAtMsg) ? stored.learnedAtMsg : (fact.messageId ?? 0);
        if (learnedAt > cutoff) {
            return {
                ...base,
                code: 'not_known_by_npc',
                label: EXPLAIN_REASON_LABELS.not_known_by_npc,
                detail: `「${resolvedNpc}」到第 ${learnedAt} 楼才获知此事，晚于当前排查楼层 #${cutoff}。`,
                hint: '时间隔离正常工作，该角色在当时尚未得知此事。'
            };
        }
        if (!atFloor) {
            return {
                ...base,
                code: 'not_known_by_npc',
                label: EXPLAIN_REASON_LABELS.not_known_by_npc,
                detail: `当前楼层视图下，「${resolvedNpc}」无有效知情边。`,
                hint: '请检查该事实来源楼或知情矩阵状态。'
            };
        }

        // 3) Quarantined by leak review
        if (isEdgeLeakQuarantined(atFloor)) {
            const reason = atFloor.leakFlag?.reviewReason || atFloor.leakFlag?.reason || '疑似越界知情';
            return {
                ...base,
                code: 'leak_quarantined',
                label: EXPLAIN_REASON_LABELS.leak_quarantined,
                detail: `已被越界保护自动隔离退出召回（原因：${reason}）。`,
                hint: '如属误判，可到该角色记忆页顶部的越界提示条点「误报，恢复召回」。'
            };
        }

        // 4) Compacted transient memory
        if (fact.compacted) {
            return {
                ...base,
                code: 'compacted_transient',
                label: EXPLAIN_REASON_LABELS.compacted_transient,
                canRestore: true,
                detail: `该条被归类为老化低价值临时记忆，已精简休眠退出常规召回（${fact.compacted.reason || '常规休眠'}）。`,
                hint: '原始记录完整保留，可在记忆页「已休眠」筛片或此处一键恢复常规召回。'
            };
        }

        // 5) Merged into richer master fact by self-healing
        if (atFloor.mergedInto) {
            const master = graph.facts.get(atFloor.mergedInto);
            const masterEdge = master && !graph.isFactSourceDeleted?.(master)
                ? graph._evidenceAt?.(resolvedNpc, atFloor.mergedInto, cutoff)
                : null;
            if (master && masterEdge && !masterEdge.forgotten && !isEdgeLeakQuarantined(masterEdge)) {
                return {
                    ...base,
                    code: 'merged_noise',
                    label: EXPLAIN_REASON_LABELS.merged_noise,
                    masterFactId: master.id,
                    masterShortId: master.shortId || master.id,
                    detail: `已由记忆自愈合并进更完整的主事实 ${master.shortId || master.id}（第 ${master.messageId} 楼），避免重复占位。`,
                    hint: '如需拆回，可在角色页「已自动自愈」提示条点「撤销自动纠正」。'
                };
            }
        }

        // 6) Superseded by newer state fact in this NPC's view
        const isSup = evidence.supersededIds.has(fact.id) || graph._isSupersededForViewer?.(fact, resolvedNpc, cutoff);
        if (isSup) {
            const newer = findSurvivingSuperseder(graph, fact, cutoff);
            return {
                ...base,
                code: 'superseded',
                label: EXPLAIN_REASON_LABELS.superseded,
                newerFactId: newer?.id || '',
                newerShortId: newer?.shortId || newer?.id || '',
                detail: newer
                    ? `已被第 ${newer.messageId} 楼的新状态 ${newer.shortId || newer.id} 替代，退为过往旧状态。`
                    : '在当前角色视角下已被更晚的状态事实替代。',
                hint: '只有追问往事或对比过去变化时才会附带旧状态。'
            };
        }

        // 7) Actually emitted into final prompt!
        const cand = local.candidateMap.get(fact.id);
        const rank = activeRankMap.get(fact.id) || fullRankMap.get(fact.id) || null;
        if (emittedSet.has(fact.id)) {
            return {
                ...base,
                code: 'selected',
                label: EXPLAIN_REASON_LABELS.selected,
                rank,
                score: Number.isFinite(cand?.score) ? Math.round(cand.score * 1000) / 1000 : null,
                detail: `${fact.isCore ? '核心置顶记忆，' : ''}${rank ? `本地排第 ${rank} 位，` : ''}${Number.isFinite(cand?.score) ? `分值 ${cand.score.toFixed(3)}，` : ''}当前查询条件下会被正常选入提示词。`,
                hint: '若实际回复仍未体现，请核对本轮是否使用了不同提问词，或查看对应生成日志的「最终请求」。'
            };
        }

        // 8) Selected into Top-K/core pool, but cut by maxPromptChars
        if (selectedPoolSet.has(fact.id)) {
            return {
                ...base,
                code: 'budget_trimmed',
                label: EXPLAIN_REASON_LABELS.budget_trimmed,
                rank,
                score: Number.isFinite(cand?.score) ? Math.round(cand.score * 1000) / 1000 : null,
                detail: `已入选前排候选${rank ? `（第 ${rank} 位）` : ''}，但受限于当前注入字数上限（${maxPromptChars} 字）被截断未发出。`,
                hint: '可适当调大「设置 → 注入字数上限」，或把特别关键的记忆标为「核心置顶」/「长期记忆」。'
            };
        }

        // 9) In recent raw narrative window (already directly visible in chat context)
        const inRecentWindow = visibleCandidateSet.has(fact.id) || (
            ((visibleFullFloors instanceof Set && visibleFullFloors.has(fact.messageId)) ||
                (Number.isInteger(hiddenFloorCeiling) && fact.messageId > hiddenFloorCeiling)) &&
            !seedPoolSet.has(fact.id)
        );
        if (inRecentWindow) {
            return {
                ...base,
                code: 'in_recent_window',
                label: EXPLAIN_REASON_LABELS.in_recent_window,
                detail: `第 ${fact.messageId} 楼仍在近期原文窗口内，模型直接读取原文，因此未重复占用长期记忆名额。`,
                hint: '无需干预；待剧情继续推进、该楼离开近期窗口后会自动参与常规召回。'
            };
        }

        // 10) Below Top-K or direct relevance gate
        const factors = summarizeBreakdownFactors(cand, atFloor, kthScore, topK);
        return {
            ...base,
            code: 'below_topk_or_gate',
            label: EXPLAIN_REASON_LABELS.below_topk_or_gate,
            rank,
            score: Number.isFinite(cand?.score) ? Math.round(cand.score * 1000) / 1000 : null,
            detail: `角色知情且有效，但在本轮提问下${rank ? `排第 ${rank} 位` : '未通过直接相关性门槛'}（${factors.join('；') || `Top-K=${topK}`}）。`,
            hint: '可在角色记忆中为该条补充「检索关键词」或调为「长期记忆 / 核心置顶」，或清空误判的避雷词/冗余反馈。'
        };
    });

    return {
        ok: true,
        npcId: resolvedNpc,
        target: cleanTarget,
        turnQuery: String(turnQuery || ''),
        topK,
        maxPromptChars,
        results
    };
}
