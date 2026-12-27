// Causal progression engine for commitments and narrative foreshadowing.
// Strictly perspective-isolated: only evaluates facts and upstream commitments
// actually known to resolvedNpc at <= atFloor, never global hidden facts.
import { isEdgeLeakQuarantined } from './recall_feedback.js';
import { wordSegmenter } from './graph_primitives.js';

const NEGATED_CLAUSE_RE = /[?？]|尚未|未曾|没有|还没|并未|未能|没能|不曾|不在|不是|不会|不要|无法|不能|如果|假如|倘若|万一|要是|听说|据说|假装|准备|希望|打算|计划|想象|梦见|可能|或许|答应|约定|约好|承诺|说好|等待|一旦|才能/u;
const GOAL_STOPWORDS = new Set([
    '帮助', '帮忙', '答应', '承诺', '约定', '约好', '说好', '一起', '一同', '寻找', '调查', '查明',
    '找到', '前往', '去往', '处理', '解决', '完成', '实现', '兑现', '负责', '保护', '照顾', '协助',
    '以后', '之后', '之前', '时候', '机会', '条件', '事情', '问题', '地方', '东西', '我们', '你们',
    '他们', '她们', '自己', '对方', '主角', '玩家', '如果', '已经', '可以', '需要', '必须', '准备'
]);
const ADVANCE_ACTION_RE = /(?:发现|找到|查明|查出|得知|获悉|确认|证实|获得|拿到|取得|领到|收下|借到|夺得|解开|打开|破译|抵达|到达|进入|拿到手|留下|信件|通行证|钥匙|地图|线索|令牌|密码|证据|下落|去向|消息|踪迹)/u;

const clean = s => (typeof s === 'string' ? s.trim().toLowerCase() : '');

function normalizeConditionPhrase(raw) {
    return clean(raw)
        .replace(/^(?:等到|待到|等|待|先|必须先|需要先)/u, '')
        .replace(/(?:以后|之后|的时候|后|时)$/u, '')
        .replace(/(?:已经|终于|顺利|成功|已|了|的|到|着)/gu, '')
        .replace(/伤(?:势|口)?(?:完全)?(?:痊愈|康复|复原|愈合|愈|好(?!转))/gu, '伤好')
        .trim();
}

function extractSalientTerms(text, excludeSet = new Set()) {
    const terms = [];
    const seen = new Set();
    if (!text) return terms;
    for (const part of wordSegmenter.segment(String(text).toLowerCase())) {
        if (!part.isWordLike) continue;
        const seg = part.segment.trim();
        if (seg.length < 2 || seg.length > 14 || /^\d+$/.test(seg)) continue;
        if (GOAL_STOPWORDS.has(seg) || excludeSet.has(seg) || seen.has(seg)) continue;
        seen.add(seg);
        terms.push(seg);
    }
    return terms;
}

function positiveClausesOf(text) {
    return String(text || '')
        .toLowerCase()
        .split(/[，,。！!；;\n]/u)
        .map(s => s.trim())
        .filter(s => s && !NEGATED_CLAUSE_RE.test(s));
}

function factSatisfiesCondition(factText, conditionRaw, excludeSet) {
    const normCond = normalizeConditionPhrase(conditionRaw);
    if (normCond.length < 2) return false;
    const posClauses = positiveClausesOf(factText);
    if (!posClauses.length) return false;
    const normCombined = posClauses.map(normalizeConditionPhrase).join('\n');
    if (normCombined.includes(normCond)) return true;

    const condTerms = extractSalientTerms(conditionRaw, excludeSet);
    if (condTerms.length < 2) return false;
    const matched = condTerms.filter(t => posClauses.some(cl => cl.includes(t)));
    return matched.length >= Math.min(condTerms.length, Math.max(2, Math.ceil(condTerms.length * 0.67)));
}

function collectVisibleEvidenceFacts(graph, npcId, atFloor) {
    const rows = [];
    const edges = graph?.knowledgeEdges?.get(npcId);
    if (!edges || !edges.size) return rows;
    for (const [factId] of edges) {
        const fact = graph.facts?.get(factId);
        if (!fact || fact.compacted || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact)) continue;
        if (Number.isInteger(fact.messageId) && fact.messageId > atFloor) continue;
        const edge = typeof graph._evidenceAt === 'function'
            ? graph._evidenceAt(npcId, factId, atFloor)
            : edges.get(factId);
        if (!edge || edge.forgotten || edge.mergedInto || isEdgeLeakQuarantined(edge)) continue;
        if (edge.conflictRumor || edge.sourceType === 'RUMOR_FALSE') continue;
        if (!['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED'].includes(edge.sourceType)) continue;
        if (typeof graph._isSupersededForViewer === 'function' && graph._isSupersededForViewer(fact, npcId, atFloor)) continue;
        const text = String(edge.distortedContent || fact.content || '').trim();
        if (!text) continue;
        const knownFloor = Number.isInteger(edge.learnedAtMsg) ? edge.learnedAtMsg : (fact.messageId ?? 0);
        if (knownFloor > atFloor) continue;
        const entities = !edge.distortedContent && Array.isArray(fact.entities)
            ? fact.entities.map(e => String(e || '').trim().toLowerCase()).filter(e => e.length >= 2)
            : [];
        rows.push({
            factId: fact.id,
            shortId: fact.shortId || fact.id,
            factFloor: Number.isInteger(fact.messageId) ? fact.messageId : 0,
            knownFloor,
            sourceType: edge.sourceType,
            text,
            textLower: text.toLowerCase(),
            entities
        });
    }
    rows.sort((a, b) => (a.knownFloor - b.knownFloor) || (a.factFloor - b.factFloor));
    return rows;
}

/**
 * 评估指定角色在 <= atFloor 视角下，某条待兑现约定/伏笔的因果推进状态：
 * 1) 上游依赖约定 (dependsOnIds) 是否已对该角色可见地完成
 * 2) 多步前置条件 (prerequisites[]) 的逐条满足情况
 * 3) 自动 1~2 跳多步线索链推进（如「寻父」→「发现父信提及北境」→「获得北境通行证」）
 */
export function evaluateCommitmentCausality(graph, commitment, npcId, atFloor = Infinity, { visibleRows = null } = {}) {
    const empty = {
        metPrerequisites: [],
        unmetPrerequisites: [],
        allPrerequisitesMet: false,
        unlockedByCommitment: false,
        metDependencies: [],
        progressChain: [],
        latestProgressFloor: -1,
        readyByCausality: false,
        signal: '',
        reason: '',
        summary: ''
    };
    if (!graph || !commitment || !npcId) return empty;
    const resolvedNpc = graph.npcs?.has(npcId) ? npcId : graph.resolveNpcId?.(npcId);
    if (!resolvedNpc || !graph.npcs?.has(resolvedNpc)) return empty;

    const cutoff = Number.isFinite(atFloor) ? atFloor : Infinity;
    const createdFloor = Number.isInteger(commitment.createdAtMsg) ? commitment.createdAtMsg : 0;

    // Exclude character names from generic goal matching so co-occurring names alone never create false causal links
    const partyNames = new Set();
    const addParty = (id) => {
        if (!id) return;
        const npc = graph.npcs?.get(id);
        for (const lbl of [id, npc?.name, ...(Array.isArray(npc?.aliases) ? npc.aliases : [])]) {
            const c = clean(lbl);
            if (c) partyNames.add(c);
        }
    };
    addParty(resolvedNpc);
    for (const w of commitment.withNpcs || []) addParty(w);
    if (graph.activePersonaId) addParty(graph.activePersonaId);

    const rows = visibleRows || collectVisibleEvidenceFacts(graph, resolvedNpc, cutoff);
    const postCreationRows = rows.filter(r =>
        r.factId !== commitment.factId &&
        (r.knownFloor > createdFloor || r.factFloor > createdFloor || (Array.isArray(commitment.linkedFactIds) && commitment.linkedFactIds.includes(r.factId)))
    );

    // 1) Upstream commitment dependencies (dependsOnIds)
    const metDependencies = [];
    const depIds = Array.isArray(commitment.dependsOnIds) ? commitment.dependsOnIds : [];
    for (const depId of depIds) {
        const dep = graph.commitments?.get(depId);
        if (!dep) continue;
        const depView = typeof graph.listCommitments === 'function'
            ? graph.listCommitments({ npcId: resolvedNpc, atFloor: cutoff }).find(x => x.id === depId)
            : null;
        if (depView && depView.status === 'fulfilled') {
            metDependencies.push({
                id: depView.id,
                content: depView.content,
                floor: depView.resolvedAtMsg ?? depView.updatedAtMsg ?? 0
            });
        }
    }
    const unlockedByCommitment = depIds.length > 0 && metDependencies.length === depIds.length;

    // 2) Explicit multi-step prerequisites
    const prereqs = Array.isArray(commitment.prerequisites) ? commitment.prerequisites.filter(Boolean) : [];
    const metPrerequisites = [];
    const unmetPrerequisites = [];
    for (const pr of prereqs) {
        // Prefer latest matching positive fact visible to this NPC
        let matchRow = null;
        for (let i = rows.length - 1; i >= 0; i--) {
            const r = rows[i];
            if (r.factId === commitment.factId) continue;
            if (factSatisfiesCondition(r.text, pr, partyNames)) {
                matchRow = r;
                break;
            }
        }
        if (matchRow) {
            metPrerequisites.push({
                prerequisite: pr,
                factId: matchRow.factId,
                shortId: matchRow.shortId,
                floor: matchRow.knownFloor,
                text: matchRow.text
            });
        } else {
            unmetPrerequisites.push(pr);
        }
    }
    const allPrerequisitesMet = prereqs.length > 0 && unmetPrerequisites.length === 0;

    // 3) 1-hop & 2-hop automatic causal clue chain from commitment goal terms
    const goalSeedText = [
        commitment.content,
        commitment.condition,
        commitment.triggerLocation,
        ...(Array.isArray(commitment.triggerItems) ? commitment.triggerItems : []),
        ...prereqs
    ].filter(Boolean).join(' ');
    const goalTerms = extractSalientTerms(goalSeedText, partyNames);
    const goalTermSet = new Set(goalTerms);

    const progressMap = new Map();
    const recordProgress = (row, hop, bridgeTerm) => {
        if (!row) return;
        const prev = progressMap.get(row.factId);
        if (!prev || hop < prev.hop) {
            progressMap.set(row.factId, {
                factId: row.factId,
                shortId: row.shortId,
                floor: row.knownFloor,
                hop,
                bridgeTerm,
                text: row.text
            });
        }
    };

    // Explicitly linked facts + prerequisite-satisfying facts are always part of the chain
    const linkedSet = new Set(Array.isArray(commitment.linkedFactIds) ? commitment.linkedFactIds : []);
    for (const r of rows) {
        if (linkedSet.has(r.factId)) recordProgress(r, 1, '关联线索');
    }
    for (const mp of metPrerequisites) {
        const r = rows.find(x => x.factId === mp.factId);
        if (r) recordProgress(r, 1, mp.prerequisite);
    }

    // Hop 1: post-creation visible facts directly advancing a goal term
    const hop1Rows = [];
    if (goalTerms.length > 0) {
        for (const r of postCreationRows) {
            const posText = positiveClausesOf(r.text).join(' ');
            if (!posText) continue;
            const hitTerm = goalTerms.find(t => posText.includes(t) || r.entities.includes(t));
            if (!hitTerm) continue;
            if (!ADVANCE_ACTION_RE.test(posText) && !linkedSet.has(r.factId)) continue;
            hop1Rows.push({ row: r, term: hitTerm });
            recordProgress(r, 1, hitTerm);
        }
    }

    // Hop 2: new bridge concepts introduced by Hop 1 (e.g., "北境" from "得知父亲曾前往北境")
    // leading to a subsequent enabling/key fact (e.g., "获得进入北境的通行证")
    if (hop1Rows.length > 0) {
        const bridgeTerms = new Map(); // term -> earliest hop1 floor
        for (const { row } of hop1Rows) {
            const candidates = [...new Set([
                ...row.entities,
                ...extractSalientTerms(row.text, partyNames)
            ])];
            for (const cand of candidates) {
                if (cand.length < 2 || goalTermSet.has(cand) || partyNames.has(cand)) continue;
                const prevFloor = bridgeTerms.get(cand);
                if (prevFloor == null || row.knownFloor < prevFloor) {
                    bridgeTerms.set(cand, row.knownFloor);
                }
            }
        }
        if (bridgeTerms.size > 0) {
            for (const r of postCreationRows) {
                if (progressMap.has(r.factId)) continue;
                const posText = positiveClausesOf(r.text).join(' ');
                if (!posText || !ADVANCE_ACTION_RE.test(posText)) continue;
                for (const [bTerm, minFloor] of bridgeTerms) {
                    if (r.knownFloor < minFloor) continue;
                    if (posText.includes(bTerm) || r.entities.includes(bTerm)) {
                        recordProgress(r, 2, bTerm);
                        break;
                    }
                }
            }
        }
    }

    const progressChain = [...progressMap.values()]
        .sort((a, b) => (a.floor - b.floor) || (a.hop - b.hop));
    const latestProgressFloor = progressChain.length
        ? Math.max(...progressChain.map(p => p.floor), ...metDependencies.map(d => d.floor))
        : (metDependencies.length ? Math.max(...metDependencies.map(d => d.floor)) : -1);

    const isFreshAdvance = latestProgressFloor >= 0 && (
        !Number.isFinite(cutoff) || (cutoff - latestProgressFloor) <= 4
    );

    let signal = '';
    let reason = '';
    let readyByCausality = false;
    if (allPrerequisitesMet) {
        readyByCausality = true;
        signal = `causal_ready@${latestProgressFloor}`;
        reason = '前置条件已全部满足，可自然推进旧约';
    } else if (unlockedByCommitment) {
        readyByCausality = true;
        signal = `dep_met@${latestProgressFloor}`;
        reason = '前置约定已达成，可顺势推进后续约定';
    } else if (progressChain.length >= 2 && isFreshAdvance && progressChain.some(p => p.hop === 2)) {
        readyByCausality = true;
        signal = `causal_step@${latestProgressFloor}`;
        reason = '关键因果线索链已推进至可执行阶段';
    } else if (metPrerequisites.length > 0 && isFreshAdvance) {
        readyByCausality = true;
        signal = `causal_step@${latestProgressFloor}`;
        reason = `已推进前置条件（${metPrerequisites.length}/${prereqs.length}）`;
    } else if (progressChain.length >= 1 && isFreshAdvance && Number.isFinite(cutoff) && (cutoff - latestProgressFloor) <= 2) {
        readyByCausality = true;
        signal = `causal_step@${latestProgressFloor}`;
        reason = '新获线索与原有约定直接相关';
    }

    const recentSteps = progressChain.slice(-3);
    const summaryParts = [];
    if (recentSteps.length) {
        summaryParts.push('已知推进：' + recentSteps.map(s => `第${s.floor}楼「${s.text.length > 28 ? s.text.slice(0, 27) + '…' : s.text}」`).join(' → '));
    }
    if (metPrerequisites.length && unmetPrerequisites.length) {
        summaryParts.push(`仍缺：${unmetPrerequisites.slice(0, 2).join('、')}`);
    }
    const summary = summaryParts.join('；');

    return {
        metPrerequisites,
        unmetPrerequisites,
        allPrerequisitesMet,
        unlockedByCommitment,
        metDependencies,
        progressChain,
        latestProgressFloor,
        readyByCausality,
        signal,
        reason,
        summary
    };
}

export function collectCommitmentVisibleFacts(graph, npcId, atFloor = Infinity) {
    const resolvedNpc = graph?.npcs?.has(npcId) ? npcId : graph?.resolveNpcId?.(npcId);
    if (!resolvedNpc) return [];
    return collectVisibleEvidenceFacts(graph, resolvedNpc, Number.isFinite(atFloor) ? atFloor : Infinity);
}
