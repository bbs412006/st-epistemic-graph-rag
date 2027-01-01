import { evidenceKey } from './memory_equivalence.js';
import { judgeWindow } from './recall_judge.js';
import { copyWriteAudit, matchesWriteRow } from './write_audit.js';
export const MEMORY_LOG_STORAGE_PREFIX = 'eg_memory_logs_v1:';
export const MAX_LOGS_PER_CHAT = 120;
export const MAX_REPLY_EXCERPT_CHARS = 6000;

const VALID_VERDICTS = new Set(['', 'good', 'ok', 'bad']);
const VALID_ITEM_MARKS = new Set(['hit', 'noise', 'leak', 'stale']);

function clipText(text, maxLen) {
    const str = String(text ?? '');
    if (str.length <= maxLen) return str;
    return str.slice(0, Math.max(0, maxLen - 1)) + '…';
}

function clipHeadTail(text, maxLen) {
    const str = String(text ?? '').trim();
    if (str.length <= maxLen) return str;
    const headLen = Math.floor(maxLen * 0.62);
    const tailLen = Math.max(0, maxLen - headLen - 32);
    const omitted = Math.max(1, str.length - headLen - tailLen);
    return `${str.slice(0, headLen).trimEnd()}\n…[中段省略 ${omitted} 字]…\n${str.slice(str.length - tailLen).trimStart()}`;
}

function defaultStorage() {
    try {
        if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
            return localStorage;
        }
    } catch { /* ignore restricted storage contexts */ }
    return null;
}

function normalizeScoreBreakdown(b) {
    if (!b || typeof b !== 'object') return null;
    return {
        vector: Number.isFinite(Number(b.vector)) ? Number(b.vector) : null,
        lexical: Number.isFinite(Number(b.lexical)) ? Number(b.lexical) : null,
        recency: Number.isFinite(Number(b.recency)) ? Number(b.recency) : null,
        salience: Number.isFinite(Number(b.salience)) ? Number(b.salience) : null,
        strength: Number.isFinite(Number(b.strength)) ? Number(b.strength) : null,
        mentionCount: Number.isFinite(Number(b.mentionCount)) ? Number(b.mentionCount) : 0,
        episodeBoost: Number.isFinite(Number(b.episodeBoost)) ? Number(b.episodeBoost) : 0,
        // Record the kind of match, not the intermediate entities or fact IDs.
        ...(Number.isFinite(b.turnBoost) && b.turnBoost > 0 ? { turnBoost:b.turnBoost } : {}),
        ...(Number.isFinite(b.referenceBoost) && b.referenceBoost > 0 ? { referenceBoost:b.referenceBoost } : {}),
        ...(Number.isFinite(b.anchorBoost) && b.anchorBoost > 0 ? { anchorBoost: b.anchorBoost } : {}),
        ...(Number.isFinite(b.pathBoost) && b.pathBoost > 0 && ['episode', 'entity', 'chain'].includes(b.pathKind)
            ? { pathBoost: b.pathBoost, pathKind: b.pathKind } : {}),
        ...(Number.isFinite(Number(b.concept)) && Number(b.concept) > 0 ? { concept: Number(b.concept) } : {}),
        ...(Number.isFinite(Number(b.coordBonus)) && Number(b.coordBonus) > 0 ? { coordBonus: Number(b.coordBonus) } : {}),
        ...(Number.isFinite(Number(b.prfBoost)) && Number(b.prfBoost) > 0 ? { prfBoost: Number(b.prfBoost) } : {}),
        ...(Number.isFinite(Number(b.rrf)) && Number(b.rrf) > 0 ? { rrf: Number(b.rrf) } : {}),
        ...(b.overviewLead ? { overviewLead: true } : {}),
        ...(Number.isInteger(b.llmRank) && b.llmRank > 0 && b.llmRank <= 24 ? {
            llmRank: b.llmRank, localRank: Number.isInteger(b.localRank) && b.localRank >= 0 && b.localRank <= 24 ? b.localRank : 0
        } : {}),
        ...(b.llmScore != null && Number.isFinite(Number(b.llmScore)) ? { llmScore: Number(b.llmScore) } : {}),
        ...(b.rerankScore != null && Number.isFinite(Number(b.rerankScore)) ? { rerankScore: Number(b.rerankScore) } : {}),
        ...(b.isTemporal ? { isTemporal: true } : {}),
        ...(Number.isFinite(Number(b.hitBoost)) && Number(b.hitBoost) > 0 ? { hitBoost: Number(b.hitBoost) } : {}),
        ...(Number.isFinite(Number(b.avoidPenalty)) && Number(b.avoidPenalty) > 0 ? { avoidPenalty: Number(b.avoidPenalty) } : {}),
        ...(Number.isFinite(Number(b.staleMultiplier)) && Number(b.staleMultiplier) < 1 ? { staleMultiplier: Number(b.staleMultiplier) } : {}),
        ...(b.leakFlag ? { leakFlag: true } : {}),
        fromEpisode: Boolean(b.fromEpisode),
        mmrSelected: Boolean(b.mmrSelected),
        expanded: Boolean(b.expanded),
        isAnaphora: Boolean(b.isAnaphora)
    };
}

function normalizeRecallItem(item) {
    if (!item || typeof item !== 'object') return null;
    const factId = String(item.factId || '').trim();
    if (!factId) return null;
    const scoreNum = Number(item.score);
    return {
        factId,
        shortId: String(item.shortId || factId).trim(),
        npcId: String(item.npcId || ''),
        sharedNpcs: Array.isArray(item.sharedNpcs)
            ? [...new Set(item.sharedNpcs.map(n => String(n || '')).filter(Boolean))]
            : [],
        messageId: Number.isFinite(Number(item.messageId)) ? Number(item.messageId) : 0,
        effectiveText: String(item.effectiveText || ''),
        ...(typeof item.status === 'string' && { status: item.status }),
        sourceType: clipText(item.sourceType || '', 24),
        sourceNpc: item.sourceNpc ? clipText(item.sourceNpc, 48) : null,
        ...(item.isSecret === true && {isSecret:true}),
        ...((item.hasConflict === true || item.conflictRumor) && {hasConflict:true}),
        score: Number.isFinite(scoreNum) ? Math.round(scoreNum * 1000) / 1000 : 0,
        scoreBreakdown: normalizeScoreBreakdown(item.scoreBreakdown),
        isHopExpanded: Boolean(item.isHopExpanded),
        viaEntity: item.viaEntity ? clipText(item.viaEntity, 48) : null,
        episodeTitle: item.episodeTitle ? clipText(item.episodeTitle, 60) : null,
        secondOrderAware: Array.isArray(item.secondOrderAware)
            ? item.secondOrderAware.slice(0, 3).map(a => clipText(a?.label || a?.npcName || '', 48)).filter(Boolean)
            : [],
        emitted: Boolean(item.emitted)
    };
}

function normalizeRunnerUpCandidate(item) {
    if (!item || typeof item !== 'object') return null;
    const factId = String(item.factId || '').trim();
    if (!factId) return null;
    const scoreNum = Number(item.score);
    return {
        factId,
        shortId: String(item.shortId || factId).trim(),
        npcId: clipText(item.npcId || '', 60),
        sharedNpcs: Array.isArray(item.sharedNpcs)
            ? [...new Set(item.sharedNpcs.map(n => clipText(n, 60)).filter(Boolean))].slice(0, 8)
            : [],
        messageId: Number.isFinite(Number(item.messageId)) ? Number(item.messageId) : 0,
        ...(Number.isFinite(Number(item.learnedAtMsg)) ? { learnedAtMsg: Number(item.learnedAtMsg) } : {}),
        effectiveText: clipText(item.effectiveText || '', 220),
        sourceType: clipText(item.sourceType || '', 24),
        score: Number.isFinite(scoreNum) ? Math.round(scoreNum * 1000) / 1000 : 0,
        ...(item.retroProbed ? { retroProbed: true } : {})
    };
}

function normalizeChronicleLogItem(item) {
    if (!item || typeof item !== 'object') return null;
    const floor = Number(item.floor);
    if (!Number.isInteger(floor) || floor < 0) return null;
    const scoreNum = Number(item.score);
    return {
        floor,
        codeIndex: clipText(item.codeIndex || '', 48),
        storyTime: clipText(item.storyTime || '', 80),
        location: clipText(item.location || '', 80),
        overview: clipText(item.overview || '', 140),
        chars: Math.max(0, Math.trunc(Number(item.chars) || 0)),
        score: Number.isFinite(scoreNum) ? Math.round(scoreNum * 1000) / 1000 : 0,
        reason: clipText(item.reason || '', 40),
        ...(item.hasPrivate ? { hasPrivate: true } : {}),
        ...(Number(item.hiddenPrivateCount) > 0 ? { hiddenPrivateCount: Math.trunc(Number(item.hiddenPrivateCount)) } : {})
    };
}

function normalizeTermList(arr, maxCount = 4) {
    if (!Array.isArray(arr)) return [];
    return arr.map(t => clipText(String(t || '').trim(), 24)).filter(t => t.length >= 2).slice(0, maxCount);
}

export function normalizeAiEval(raw = null, fallbackNow = Date.now()) {
    if (!raw || typeof raw !== 'object') return null;
    const status = ['pending', 'done', 'error'].includes(raw.status) ? raw.status : (Number(raw.overallScore) >= 1 ? 'done' : null);
    if (!status) return null;
    if (status === 'error') {
        return {
            status: 'error',
            error: clipText(raw.error || '评分失败', 240),
            model: clipText(raw.model || '', 80),
            evaluatedAt: Number(raw.evaluatedAt) || fallbackNow
        };
    }
    if (status === 'pending') {
        return {
            status: 'pending',
            model: clipText(raw.model || '', 80),
            evaluatedAt: Number(raw.evaluatedAt) || fallbackNow
        };
    }
    const clamp = (v, fb) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(5, Math.max(1, Math.round(n))) : fb;
    };
    const overallScore = clamp(raw.overallScore, 3);
    const verdict = typeof raw.verdict === 'string' && VALID_VERDICTS.has(raw.verdict)
        ? raw.verdict
        : (overallScore >= 4 ? 'good' : (overallScore === 3 ? 'ok' : 'bad'));
    const dims = raw.dimensions && typeof raw.dimensions === 'object' ? raw.dimensions : {};
    const dimensions = {
        relevance: clamp(dims.relevance, overallScore),
        completeness: clamp(dims.completeness, overallScore),
        conciseness: clamp(dims.conciseness, overallScore),
        boundary: clamp(dims.boundary, overallScore)
    };
    const itemMarks = {};
    const itemVerdicts = {};
    if (raw.itemVerdicts && typeof raw.itemVerdicts === 'object') {
        for (const [k, v] of Object.entries(raw.itemVerdicts)) {
            const cleanKey = String(k || '').trim();
            const mark = typeof v === 'string' ? v : v?.mark;
            if (!cleanKey || !VALID_ITEM_MARKS.has(mark)) continue;
            itemMarks[cleanKey] = mark;
            const triggers = typeof v === 'object' ? normalizeTermList(v.triggers, 3) : [];
            const avoidTerms = typeof v === 'object' ? normalizeTermList(v.avoidTerms, 3) : [];
            itemVerdicts[cleanKey] = {
                mark,
                reason: clipText(typeof v === 'object' ? v.reason : '', 120),
                ...(triggers.length ? { triggers } : {}),
                ...(avoidTerms.length ? { avoidTerms } : {})
            };
        }
    }
    if (raw.itemMarks && typeof raw.itemMarks === 'object') {
        for (const [k, mark] of Object.entries(raw.itemMarks)) {
            const cleanKey = String(k || '').trim();
            if (!cleanKey || !VALID_ITEM_MARKS.has(mark)) continue;
            itemMarks[cleanKey] = mark;
            if (!itemVerdicts[cleanKey]) itemVerdicts[cleanKey] = { mark, reason: '' };
        }
    }
    const missedCandidates = Array.isArray(raw.missedCandidates)
        ? raw.missedCandidates.slice(0, 8).map(m => {
            const triggers = normalizeTermList(m?.triggers, 4);
            return {
                factId: String(m?.factId || '').trim(),
                shortId: String(m?.shortId || m?.factId || '').trim(),
                npcId: clipText(m?.npcId || '', 60),
                messageId: Number.isFinite(Number(m?.messageId)) ? Number(m.messageId) : 0,
                effectiveText: clipText(m?.effectiveText || '', 180),
                reason: clipText(m?.reason || '', 140),
                ...(m?.retroProbed ? { retroProbed: true } : {}),
                ...(triggers.length ? { triggers } : {})
            };
        }).filter(m => m.factId)
        : [];
    const aliasHints = Array.isArray(raw.aliasHints)
        ? raw.aliasHints.slice(0, 4).map(a => {
            const npcId = clipText(String(a?.npcId || '').trim(), 40);
            return {
                term: clipText(String(a?.term || '').trim(), 24),
                canonical: clipText(String(a?.canonical || '').trim(), 32),
                ...(npcId ? { npcId } : {})
            };
        }).filter(a => a.term.length >= 2 && a.canonical.length >= 2 && a.term.toLowerCase() !== a.canonical.toLowerCase())
        : [];
    return {
        status: 'done',
        overallScore,
        verdict,
        dimensions,
        diagnosis: clipText(raw.diagnosis || '', 260),
        suggestion: clipText(raw.suggestion || '', 260),
        itemMarks,
        itemVerdicts,
        missedCandidates,
        ...(aliasHints.length ? { aliasHints } : {}),
        model: clipText(raw.model || '', 80),
        evaluatedAt: Number(raw.evaluatedAt) || fallbackNow
    };
}

export function getEffectiveRecallScore(entry) {
    if (!entry || entry.kind !== 'recall') return 0;
    if (entry.aiEval?.status === 'done' && entry.aiEval.overallScore >= 1 && entry.aiEval.overallScore <= 5) {
        return entry.aiEval.overallScore;
    }
    return 0;
}

export function getEffectiveRecallVerdict(entry) {
    if (!entry || entry.kind !== 'recall') return '';
    if (entry.aiEval?.status === 'done' && entry.aiEval.verdict) return entry.aiEval.verdict;
    return '';
}

export function getEffectiveItemMarks(entry) {
    if (entry?.aiEval?.status === 'done' && entry.aiEval.itemMarks) {
        return { ...entry.aiEval.itemMarks };
    }
    return {};
}

export function isRecallEntryRated(entry) {
    return Boolean(entry && entry.kind === 'recall' && entry.aiEval?.status === 'done');
}

export function isRecallEntryLowRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    const score = getEffectiveRecallScore(entry);
    if (score >= 1 && score <= 3) return true;
    if (getEffectiveRecallVerdict(entry) === 'bad') return true;
    const marks = getEffectiveItemMarks(entry);
    if (Object.values(marks).some(m => m === 'noise' || m === 'leak' || m === 'stale')) return true;
    if (entry.aiEval?.status === 'done' && Array.isArray(entry.aiEval.missedCandidates) && entry.aiEval.missedCandidates.length > 0) return true;
    return false;
}

export function isChronicleLogEntry(entry) {
    if (!entry) return false;
    if (entry.kind === 'recall') return Number(entry.chronicleCount) > 0;
    return entry.opType === 'chronicle' || entry.opType === 'chronicle_backfill' ||
        entry.opType === 'chronicle_edit' || entry.opType === 'chronicle_delete' ||
        Boolean(entry.stats?.chronicleSaved || entry.stats?.chronicleTruncated);
}

export function summarizeLogs(entries = []) {
    const list = Array.isArray(entries) ? entries : [];
    let recallCount = 0;
    let opCount = 0;
    let runningOpCount = 0;
    let chronicleLogCount = 0;
    let chronicleRecallCount = 0;
    let ratedCount = 0;
    let scoreSum = 0;
    let scoredCount = 0;
    let lowScoreCount = 0;
    let goodCount = 0;
    let okCount = 0;
    let badCount = 0;
    let hitFactsCount = 0;
    let noiseFactsCount = 0;
    let leakFactsCount = 0, staleFactsCount = 0;

    let aiEvaluatedCount = 0;
    let unratedRecallCount = 0;
    let missedFactsCount = 0;

    for (const entry of list) {
        if (!entry) continue;
        if (isChronicleLogEntry(entry)) chronicleLogCount++;
        if (entry.kind === 'recall') {
            recallCount++;
            if (Number(entry.chronicleCount) > 0) chronicleRecallCount++;
            const rated = isRecallEntryRated(entry);
            if (rated) ratedCount++;
            else if (!entry.recallSkipped) unratedRecallCount++;
            if (entry.aiEval?.status === 'done') {
                aiEvaluatedCount++;
                missedFactsCount += Array.isArray(entry.aiEval.missedCandidates) ? entry.aiEval.missedCandidates.length : 0;
            }
            if (isRecallEntryLowRated(entry)) lowScoreCount++;
            const effScore = getEffectiveRecallScore(entry);
            if (effScore >= 1 && effScore <= 5) {
                scoreSum += effScore;
                scoredCount++;
            }
            const effVerdict = getEffectiveRecallVerdict(entry);
            if (effVerdict === 'good') goodCount++;
            else if (effVerdict === 'ok') okCount++;
            else if (effVerdict === 'bad') badCount++;
            const marks = getEffectiveItemMarks(entry);
            for (const mark of Object.values(marks)) {
                if (mark === 'hit') hitFactsCount++;
                else if (mark === 'noise') noiseFactsCount++;
                else if (mark === 'leak') leakFactsCount++;
                else if (mark === 'stale') staleFactsCount++;
            }
        } else {
            opCount++;
            if (entry.status === 'running') runningOpCount++;
        }
    }

    return {
        total: list.length,
        recallCount,
        opCount,
        runningOpCount,
        chronicleLogCount,
        chronicleRecallCount,
        ratedCount,
        aiEvaluatedCount,
        unratedRecallCount,
        scoredCount,
        avgScore: scoredCount > 0 ? Math.round((scoreSum / scoredCount) * 100) / 100 : null,
        lowScoreCount,
        goodCount,
        okCount,
        badCount,
        hitFactsCount,
        noiseFactsCount,
        leakFactsCount, staleFactsCount,
        missedFactsCount
    };
}

export function filterLogEntries(entries = [], { filter = 'all', query = '' } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const q = String(query || '').trim().toLowerCase();
    return list.filter(entry => {
        if (!entry) return false;
        if (filter === 'recall' && entry.kind !== 'recall') return false;
        if (filter === 'op' && entry.kind !== 'op') return false;
        if (filter === 'chronicle' && !isChronicleLogEntry(entry)) return false;
        if (filter === 'rated' && !isRecallEntryRated(entry)) return false;
        if (filter === 'unrated' && (entry.kind !== 'recall' || isRecallEntryRated(entry))) return false;
        if (filter === 'low' && !isRecallEntryLowRated(entry)) return false;
        if (!q) return true;
        if (entry.stats?.writeAudit?.rows?.length) {
            if (entry.stats.writeAudit.rows.some(row=>matchesWriteRow(row,q))) return true;
            if (/^#\d+$/.test(q)) return entry.floor===Number(q.slice(1));
            if (/^f\d+$/.test(q)) return false;
        }
        const parts = [
            entry.title,
            entry.summary,
            entry.opType,
            entry.stats?.diagnostics,
            Number.isInteger(entry.floor) && `第 ${entry.floor} 楼 第${entry.floor}楼 #${entry.floor}`,
            entry.speaker,
            ...(Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : []),
            entry.queryText,
            ...(Array.isArray(entry.expandedTerms) ? entry.expandedTerms : []),
            ...(Array.isArray(entry.chronicleFloors) ? entry.chronicleFloors.map(fl => `第 ${fl} 楼 第${fl}楼 #${fl}`) : []),
            ...(Array.isArray(entry.chronicleItems)
                ? entry.chronicleItems.flatMap(c => [c.codeIndex, c.overview, c.location, c.storyTime])
                : []),
            entry.aiEval?.diagnosis,
            entry.aiEval?.suggestion,
            ...(Array.isArray(entry.aiEval?.missedCandidates)
                ? entry.aiEval.missedCandidates.flatMap(m => [m.shortId, m.effectiveText, m.reason])
                : []),
            ...(Array.isArray(entry.items)
                ? entry.items.flatMap(it => [it.shortId, it.factId, it.effectiveText, it.npcId, it.episodeTitle])
                : [])
        ];
        return parts.filter(Boolean).join(' ').toLowerCase().includes(q);
    });
}

function itemMarkKey(item, isSceneMode) {
    if (isSceneMode && item?.npcId) return `${item.npcId}::${item.factId}`;
    return String(item?.factId || '');
}

export function resolveItemMark(entryOrRating, item, isSceneMode = false) {
    const marks = entryOrRating?.kind === 'recall'
        ? getEffectiveItemMarks(entryOrRating)
        : (entryOrRating?.itemMarks || null);
    if (!marks || !item?.factId) return '';
    if (isSceneMode && item.npcId && marks[`${item.npcId}::${item.factId}`]) {
        return marks[`${item.npcId}::${item.factId}`];
    }
    return marks[item.factId] || '';
}

function classifyReplayCategory(entry) {
    if (entry?.aiEval?.status !== 'done') return 'logged';
    const score = getEffectiveRecallScore(entry);
    const verdict = getEffectiveRecallVerdict(entry);
    if (verdict === 'bad' || (score >= 1 && score <= 2)) return 'ai_low_rated';
    if (verdict === 'good' || score >= 4) return 'ai_high_rated';
    if (verdict === 'ok' || score === 3) return 'ai_mid_rated';
    return 'logged';
}

export function buildRecallReplayExport(chatId, entries = [], { onlyRated = false, exportedAt = new Date().toISOString() } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const recallEntries = list.filter(e => e?.kind === 'recall' && !e.recallSkipped && (!onlyRated || isRecallEntryRated(e)));
    const queries = [];

    for (const entry of recallEntries) {
        const items = Array.isArray(entry.items) ? entry.items : [];
        const baseMsgId = Number.isFinite(Number(entry.retrievalMsgId))
            ? Number(entry.retrievalMsgId)
            : (Number.isFinite(Number(entry.floor)) ? Number(entry.floor) : 0);
        const category = classifyReplayCategory(entry);
        const aiMissed = entry.aiEval?.status === 'done' && Array.isArray(entry.aiEval.missedCandidates)
            ? entry.aiEval.missedCandidates
            : [];

        if (entry.isSceneMode) {
            const npcs = [...new Set([
                ...(Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : []),
                ...items.map(i => i.npcId).filter(Boolean),
                ...items.flatMap(i => Array.isArray(i.sharedNpcs) ? i.sharedNpcs : []),
                ...aiMissed.map(m => m.npcId).filter(Boolean)
            ])];
            for (const npc of npcs) {
                const npcItems = items.filter(i =>
                    !i.npcId ||
                    i.npcId === npc ||
                    (Array.isArray(i.sharedNpcs) && i.sharedNpcs.includes(npc))
                );
                const mustRecall = [];
                const mustNotRecall = [];
                const markedNoise = [];
                for (const it of npcItems) {
                    const mark = resolveItemMark(entry, { ...it, npcId: npc }, true) || resolveItemMark(entry, it, true);
                    if (mark === 'hit') mustRecall.push(it.factId);
                    else if (mark === 'leak') mustNotRecall.push(it.factId);
                    else if (mark === 'noise') markedNoise.push(it.factId);
                }
                for (const m of aiMissed) {
                    if (!m.npcId || m.npcId === npc) mustRecall.push(m.factId);
                }
                queries.push({
                    id: `${entry.id}:${npc}`,
                    category,
                    npcId: npc,
                    currentMsgId: baseMsgId,
                    recentText: entry.queryText || '',
                    presentNpcs: Array.isArray(entry.presentNpcs) && entry.presentNpcs.length ? entry.presentNpcs : npcs,
                    mustRecall: [...new Set(mustRecall)],
                    mustNotRecall: [...new Set(mustNotRecall)],
                    markedNoise: [...new Set(markedNoise)],
                    aiEval: entry.aiEval || null,
                    recalledFactIds: npcItems.map(i => i.factId),
                    emittedFactIds: npcItems.filter(i => i.emitted).map(i => i.factId)
                });
            }
        } else if (entry.speaker) {
            const mustRecall = [];
            const mustNotRecall = [];
            const markedNoise = [];
            for (const it of items) {
                const mark = resolveItemMark(entry, it, false);
                if (mark === 'hit') mustRecall.push(it.factId);
                else if (mark === 'leak') mustNotRecall.push(it.factId);
                else if (mark === 'noise') markedNoise.push(it.factId);
            }
            for (const m of aiMissed) mustRecall.push(m.factId);
            queries.push({
                id: entry.id,
                category,
                npcId: entry.speaker,
                currentMsgId: baseMsgId,
                recentText: entry.queryText || '',
                presentNpcs: Array.isArray(entry.presentNpcs) && entry.presentNpcs.length ? entry.presentNpcs : [entry.speaker],
                mustRecall: [...new Set(mustRecall)],
                mustNotRecall: [...new Set(mustNotRecall)],
                markedNoise: [...new Set(markedNoise)],
                aiEval: entry.aiEval || null,
                recalledFactIds: items.map(i => i.factId),
                emittedFactIds: items.filter(i => i.emitted).map(i => i.factId)
            });
        }
    }

    return {
        version: 1,
        chatId: String(chatId || ''),
        exportedAt,
        onlyRated: Boolean(onlyRated),
        summary: summarizeLogs(onlyRated ? recallEntries : list),
        queries,
        logs: onlyRated ? recallEntries : list
    };
}

// Full text stays in the local author log. The judge reads only its existing
// bounded fields. Never dump a whole request, user profile or another plugin's
// system messages into storage, even when multiple prompts share one slot.
const MAX_STORED_CHARS = 850000;
const MAX_SESSION_CHARS = 2400000;
const WRITING_TYPES = new Set(['normal', 'continue', 'regenerate', 'swipe']);

function reducedTrace(entry) {
    if (entry.kind==='op' && entry.stats?.writeAudit?.rows?.length>12) {
        return {...entry,stats:{...entry.stats,writeAudit:copyWriteAudit(entry.stats.writeAudit,12)}};
    }
    if (entry.kind !== 'recall' || entry.traceVersion !== 2 || entry.traceReduced) return entry;
    const {replyFull, judgeEvidence, queryStart, ...rest} = entry;
    const clipItems = rows => rows.slice(0, 24).map(item => ({...item, effectiveText: clipText(item.effectiveText, 280)}));
    return {
        ...rest, traceReduced: true, items: clipItems(entry.items),
        historicalItems: clipItems(entry.historicalItems),
        queryText: clipText(entry.queryText, 600),
        ...(Number.isInteger(queryStart) && entry.queryText?.length<=600 && {queryStart}),
        promptPreview: clipText(entry.promptPreview, 2400),
        finalMemory: clipText(entry.finalMemory, 2400)
    };
}

// Keep only exact outgoing reminder lines and keys of already visible
// candidates. The history itself, other system prompts and raw chat stay out.
function copyJudgeEvidence(value) {
    if (!value || typeof value !== 'object') return undefined;
    const strings=(rows,n,limit=300)=>Array.isArray(rows) ? rows.slice(0,n)
        .filter(v=>typeof v==='string').map(v=>v.slice(0,limit)) : [];
    return {reminders:strings(value.reminders,8,340),inHistory:strings(value.inHistory,26),
        covered:strings(value.covered,26),excerpts:strings(value.excerpts,4)};
}

function judgeEvidence(entry, followups, recent) {
    const {items, runnerUps} = judgeWindow(entry);
    const reminders = [], covered = new Set(), inHistory = [];
    const key = item => itemMarkKey(item, entry.isSceneMode);
    const lines = new Set(entry.finalMemory.split('\n'));
    for (const row of followups) {
        if (!row.line || !lines.has(row.line) || !['promise','thread'].includes(row.kind)) continue;
        const owners = (row.owners || []).filter(Boolean);
        if (!owners.length) continue;
        const label = owners.join('、')+' · '+clipText(row.line, 280);
        if (!reminders.includes(label) && reminders.length < 8) reminders.push(label);
        if (row.factId) for (const item of [...items,...runnerUps]) {
            if (item.factId === row.factId && owners.includes(item.npcId || entry.speaker)) covered.add(key(item));
        }
    }
    for (const item of [...items,...runnerUps]) {
        if (!item.effectiveText) continue;
        if (item.status === 'referenced' || recent?.has(evidenceKey(item.messageId, item.effectiveText, false))) {
            inHistory.push(key(item));
            covered.add(key(item));
        }
    }
    // A visible recent floor may have been intentionally excluded from
    // the candidate pool. Retain only complete sentences already in the query.
    const excerpts=[];
    if (recent) for (const key of recent) {
        const m=/^(\d+)\|text\|(.{6,220})$/u.exec(key);
        if (!m || !entry.queryText?.includes(m[2]) || [...items,...runnerUps].some(
            it=>it.effectiveText===m[2] && it.messageId===Number(m[1]))) continue;
        excerpts.push('#'+m[1]+' · '+m[2]);
        if (excerpts.length===4) break;
    }
    return {reminders, inHistory, excerpts, covered:[...covered]};
}

function itemStatus(entry, item, references = null) {
    if (!item.emitted) return 'budget';
    if (entry.deliveryStatus !== 'sent') return entry.deliveryStatus;
    return references?.has(item.factId) ? 'referenced' : 'sent';
}

function setDelivery(entry, deliveryStatus, finalMemory = '', referencedIds = []) {
    const references = new Set(referencedIds);
    delete entry.judgeEvidence;
    entry.deliveryStatus = deliveryStatus;
    entry.finalMemory = finalMemory;
    entry.finalChars = finalMemory.length;
    for (const item of entry.items) item.status = itemStatus(entry, item, references);
    for (const item of entry.historicalItems) item.status = itemStatus(entry, item);
}

// Runtime-only lookup of the current branch. Include selected alternatives
// even when two of them happen to have identical prose. A changed early floor
// invalidates later log associations without erasing the original author's log.
function rowKey(row, stamp) {
    return row ? String(row.swipe_id ?? 0) + ':' + stamp(row) : '';
}

function replyIdentity(row) {
    return JSON.stringify([row.swipe_id ?? 0, row.name ?? '']);
}

function branchKeys(chat, count, stamp) {
    let hash = 2166136261;
    const keys = [String(hash)];
    for (let i = 0; i < count; i++) {
        const token = rowKey(chat[i], stamp) + '|';
        for (let j = 0; j < token.length; j++) hash = Math.imul(hash ^ token.charCodeAt(j), 16777619);
        keys.push(String(hash >>> 0));
    }
    return keys;
}

function matchesBranch(entry, chat, keys, stamp) {
    if (!Number.isInteger(entry.floor) || !entry.branch || entry.branch !== keys[entry.floor]) return false;
    return rowKey(chat[entry.floor], stamp) === (entry.replyStamp || entry.originalTarget || '');
}

function itemHolders(entry, item) {
    return item.sharedNpcs?.length ? item.sharedNpcs : [item.npcId || entry.speaker];
}

// A log is a historical trace, not an authority to restore knowledge. Match
// both the version used in that request and the still-visible current version.
function matchingFact(graph, entry, item, npc, runnerUp = false) {
    const fact = graph.facts.get(item.factId);
    if (!fact || fact.messageId !== item.messageId || graph.isFactSourceDeleted?.(fact)) return null;
    const matches = edge => {
        if (!edge || edge.forgotten) return false;
        const visible = edge.distortedContent || fact.content;
        return (runnerUp ? clipText(visible, 220) : visible) === item.effectiveText;
    };
    const current = graph.knowledgeAt ? graph.knowledgeAt(npc, item.factId) : graph.knowledgeEdges.get(npc)?.get(item.factId);
    if (!matches(current)) return null;
    if (graph.knowledgeAt && !matches(graph.knowledgeAt(npc, item.factId, entry.retrievalMsgId ?? entry.floor))) return null;
    return fact;
}

// Count only confirmed writing requests with a real reply on this branch.
// A shared line counts once for each holder, even when an expanded path or a
// historical row also included it. Keep these receipts separate from mentions
// in the generated prose, which feed back into ranking.
function verifiedRecalls(entries, chatId, chat, stamp, graph, onlyLogId) {
    if (!Array.isArray(chat) || !chat.length || typeof stamp !== 'function' || !graph?.facts || !graph.npcs) return [];
    const runs = entries.filter(e => e.kind === 'recall' && e.chatId === chatId &&
        (!onlyLogId || e.id === onlyLogId) && e.traceVersion === 2 && !e.traceReduced &&
        WRITING_TYPES.has(e.triggerType) && e.deliveryStatus === 'sent' &&
        e.branch && e.replyStamp && e.replyExcerpt?.trim() && Number.isInteger(e.floor) &&
        chat[e.floor] && !chat[e.floor].is_user && !chat[e.floor].is_system);
    if (!runs.length) return [];
    const keys = branchKeys(chat, Math.max(...runs.map(e => e.floor)), stamp);
    const receipts = [];
    const seen = new Set();
    for (const entry of runs) {
        if (seen.has(entry.id) || !matchesBranch(entry, chat, keys, stamp)) continue;
        seen.add(entry.id);
        const holders = new Map();
        for (const item of [...entry.items, ...entry.historicalItems]) {
            if (!item.emitted || (item.status !== 'sent' && item.status !== 'referenced')) continue;
            for (const npc of itemHolders(entry, item)) {
                if (!npc || !graph.npcs.has(npc) || holders.get(npc)?.has(item.factId)) continue;
                if (!matchingFact(graph, entry, item, npc)) continue;
                if (!holders.has(npc)) holders.set(npc, new Set());
                holders.get(npc).add(item.factId);
            }
        }
        if (holders.size) receipts.push({
            id: entry.id, floor: entry.floor,
            holders: Array.from(holders, ([npc, facts]) => [npc, [...facts]])
        });
    }
    return receipts;
}

function matrixLogState(entries, chat, stamp, graph, maxFloor) {
    const runs = entries.filter(e => e.kind === 'recall' && e.branch && e.floor <= maxFloor && WRITING_TYPES.has(e.triggerType));
    if (!runs.length) return null;
    const keys = branchKeys(chat, chat.length, stamp);
    let latest;
    const byNpc = new Map();
    for (const entry of runs) {
        if (!matchesBranch(entry, chat, keys, stamp)) continue;
        if (!latest) {
            if (entry.traceReduced) return null;
            latest = entry;
            for (const id of entry.isSceneMode ? entry.sceneNpcs : [entry.speaker]) {
                if (id) byNpc.set(id, new Map());
            }
        }
        if (entry.traceReduced) continue;
        for (const item of [...entry.items, ...entry.historicalItems]) {
            const included = ['sent', 'referenced'].includes(item.status);
            if (entry !== latest && !included) continue;
            const holders = itemHolders(entry, item);
            for (const npc of holders) {
                if (!npc) continue;
                if (entry === latest && !byNpc.has(npc)) byNpc.set(npc, new Map());
                const scope = byNpc.get(npc);
                if (!scope) continue;
                if (graph && !matchingFact(graph, entry, item, npc)) continue;
                if (!scope.has(item.factId)) {
                    scope.set(item.factId, {
                        status: entry === latest ? item.status : 'not_recalled',
                        logId: entry.id, lastUsedFloor: null
                    });
                }
                const record = scope.get(item.factId);
                if (included && record.lastUsedFloor == null) record.lastUsedFloor = entry.floor;
            }
        }
    }
    if (!latest) return null;
    const {id, chatId, floor, retrievalMsgId, ts, triggerType, deliveryStatus} = latest;
    return {id, chatId, floor, retrievalMsgId, ts, triggerType, status: deliveryStatus, byNpc};
}

// Diagnostic rows deliberately have no free-text field. The same allowlist
// is applied on disk read, before rendering and before clipboard export.
const flowLabels = {
    switched:'连接或正文规则已变化 · 核对后手动重试', excluded:'正文已按规则排除', emptyBody:'清理后无有效正文', compact:'只有折叠摘要 · 原文不可用',
    withdrawn:'世界书不再匹配 · 已撤回仅来自该书的字段', protected:'已保留手改或剧情字段',
    inlineFallback:'后台建图暂不可用 · 已启用内联规则', recall:'已完成召回与预算筛选', skipRecall:'首轮跳过召回（待回复后建图）', running:'恢复后台任务', quota:'接口额度不足 · 已暂停该连接',
    fragment:'分片请求结束', loreApi:'世界书建档接口', profileReviewApi:'智能补档接口', judgeApi:'召回评分接口', episodeApi:'阶段结晶接口',
    planOpen:'计划块缺少结束标签 · 请到回填预览此楼',
    noHolder:'事实缺少有效知情人 · 保留原文', missingEvidence:'秘密或线索没有可用证据 · 保留原文',
    grantRejected:'获知证据未通过 · 保留原文',
    backfillApi:'回填与补缺接口', backfillDone:'回填核对完成', backfillStop:'回填暂停 · 查看操作记录',
    send:'准备发送 · 使用已提交记忆', fast:'后台仍在处理 · 本次发送未等待', vector:'向量查询未完成（旧版记录）',
    indexRepaired:'已核验并修复楼层索引 · 保留双份原件', pairRestored:'已按选择恢复图谱 · 保留双份原件',
    pairReadFailed:'无法读取修复前副本列表',
    vectorReady:'向量已参与排序', vectorLocal:'仅用本地检索', vectorBudget:'向量等待到期 · 详见召回记录',
    vectorLate:'向量稍后返回 · 未改写本轮召回', vectorLateFailure:'转用本地后向量请求失败',
    vectorExpired:'转用本地后向量请求仍无响应 · 已停止等待',
    vectorFailure:'向量请求异常 · 详见召回记录', vectorMaintenance:'后台向量补齐中断',
    rerankTimeout:'精排超时 · 沿用本地排序', rerankFailed:'精排异常 · 沿用本地排序',
    checked:'插件已核对请求', stopped:'宿主中止', blocked:'旧请求已拦截',
    reply:'收到有效回复', inline:'内联已核验', empty:'核验后无新增事实', missing:'未命中正文范围 · 请检查标签或正则',
    rules:'正文规则无效 · 已跳过副接口', unavailable:'当前模式无自动补抽接口', duplicate:'已处理 · 忽略重复通知', reused:'已复用核验通过的分片',
    queued:'已排队补建', paused:'后台暂停 · 等待恢复', extracting:'开始提取', patch:'局部补缺', partial:'部分已保存 · 仍有缺口',
    preserved:'补缺证据不足 · 已保留原文', built:'建图已保存', pending:'依赖未就绪 · 已延期', retry:'稍后自动重试', resumed:'恢复处理',
    network:'网络或服务异常', limited:'接口限流 · 等待冷却', setup:'暂停该连接 · 检查密钥、权限或模型设置',
    timeout:'请求超时 · 结果未知，请核实后重试', length:'输出截断 · 检查思考与输出上限', invalid:'返回校验失败',
    manual:'已达重试上限 · 需处理', saveFailed:'本地写入未确认 · 优先恢复保存', rejected:'来源已变化 · 丢弃旧结果',
    stored:'本机已保存', memory:'本地存储暂不可用 · 等待后端确认', sync:'后端同步完成', syncPending:'等待宿主确认备份', backup:'本机已存 · 后端待同步',
    conflict:'版本冲突 · 暂停写入', profile:'人物档案已更新', unchanged:'资料无变化', waitBook:'世界书未就绪 · 保留待办',
    noMatch:'本次世界书未匹配 · 后续可复核', fallback:'分析不可用 · 已用本地规则', checkProfile:'核对人物档案',
    judge:'开始召回评分', rated:'召回评分完成', judgeFailed:'评分失败 · 不影响正文',
    judgeQueued:'自动评分已排队', judgeLinked:'自动评分等待三红或 RUBY 结束',
    judgePaused:'自动评分等待后台恢复', judgeBusy:'自动评分等待其他任务结束',
    judgeMain:'分析使用酒馆主模型 · 仅支持手动评分', judgeHeld:'复用主接口连接已暂停 · 请检查接口',
    profileRoute:'分析连接已变化 · 未发送旧档案材料',
    judgeRoute:'分析连接已变更 · 旧材料未转发，请手动重试',
    judgeStale:'正文或分支已变化 · 已停止本次自动评分', judgeNoBody:'未绑定有效正文 · 未自动评分',
    interrupted_graph:'上次建图未确认 · 先核对原楼和恢复进度',
    interrupted_judge:'上次评分未确认 · 可核对后手动重试',
    interrupted_profiles:'上次角色建档未确认 · 可在人物档案重新核对',
    interrupted_chapter:'上次结晶未确认 · 请核对角色的阶段记录',
    interrupted_vector:'上次向量补齐未确认 · 已写入的向量保留',
    interrupted_reindex:'上次向量索引中断 · 可继续补齐',
    interrupted_backfill:'上次回填未确认 · 请查看智能补缺',
    interrupted_repair:'上次人物补缺未确认 · 请核对人物档案',
    judgeDropped:'待评队列已满 · 请手动评分', judgeInterrupted:'自动评分已中断 · 可手动评分',
    judgeRetryWait:'接口限流 · 等待冷却后自动重试评分', judgeSmartSkip:'智能巡检正常 · 本轮已免评',
    judgeTimeout:'评分请求超时 · 结果未知，请核实后重试',
    chronicleSaved:'每楼纪要已保存', chronicleTruncated:'合体纪要截断 · 已保底图谱并安排补齐',
    chronicleFailed:'每楼纪要未完成 · 查看操作记录', chronicleBackfill:'补齐缺失每楼纪要完成',
    archive:'三红归档开始', archived:'三红归档完成', skipped:'本轮无需归档', review:'约定与伏笔已核对',
    ruby:'RUBY 开始分析', rubyDone:'RUBY 分析完成', rubySkip:'未采用 RUBY 建议', archiveFailed:'三红归档未完成',
    deleted:'删楼已重算', edited:'编辑后重核', swipe:'更换候选', repaired:'补缺完成', backfill:'历史补缺',
    resumeSave:'已恢复本机保存', restored:'重载后恢复待办', rebound:'脚本改写后自动续接', failed:'本轮未完成 · 查看操作记录',
};
const flowFields = {batches:'请求批数',prepare:'准备',cached:'缓存命中',joined:'合并复用',budget:'等待上限',remote:'接口返回',swipe:'候选',input:'用户字数',body:'正文字数',segment:'分片',parts:'共',facts:'事实',grants:'授权',
    prompt:'提示字数',output:'返回字数',thought:'思考 token',persona:'主角记忆',commitments:'约定变化',
    promiseMatch:'原约或时间地点不符',promiseEvidence:'约定知情依据不足',promiseQuote:'约定引文或行动不符',
    fields:'字段数',visible:'可见',recalled:'召回',chronicles:'纪要',sources:'核验来源',profiles:'档案变化',beliefs:'知情判断',people:'在场',relations:'关系变化',refused:'拒绝授权',rejectedFacts:'过滤事实',sceneFiltered:'略过场景描述',gaps:'缺项',tasks:'队列',attempt:'尝试次数',
    http:'HTTP',seconds:'等待',ms:'耗时',wait:'排队',revision:'版本',selected:'选入',calls:'接口次数',tokens:'输出token',limit:'上限'};
const FLOW_MS_FIELDS = new Set(['prepare', 'budget', 'remote', 'ms', 'wait']);
const FLOW_SEC_FIELDS = new Set(['seconds']);
function formatFlowSeconds(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '0 秒';
    const sec = n / 1000;
    const rounded = sec >= 10
        ? Math.round(sec * 10) / 10
        : sec >= 0.01
            ? Math.round(sec * 100) / 100
            : Math.max(0.001, Math.round(sec * 1000) / 1000);
    return `${rounded} 秒`;
}
const finishLabels={
    stop:'正常',STOP:'正常',length:'输出截断',max_output_tokens:'输出截断',MAX_TOKENS:'输出截断',max_tokens:'输出截断',
    content_filter:'内容限制',SAFETY:'安全拦截',RECITATION:'内容限制',error:'错误',
    tool_calls:'工具调用',function_call:'函数调用',MALFORMED_FUNCTION_CALL:'函数调用无效'
};
function safeFlow(row) {
    if (!row || typeof row.code !== 'string' || !Object.hasOwn(flowLabels,row.code) ||
        !Number.isSafeInteger(row.time) || row.time < 0 || row.time > 8640000000000000) return null;
    const clean = {code:row.code,time:row.time,floor:Number.isSafeInteger(row.floor)?row.floor:-1,
        id:Number.isSafeInteger(row.id)?row.id:0,issue:row.issue === true};
    if (typeof row.finish==='string' && Object.hasOwn(finishLabels,row.finish)) clean.finish=row.finish;
    for (const key of Object.keys(flowFields)) if (Number.isSafeInteger(row[key]) && row[key]>=0) clean[key]=row[key];
    return clean;
}

export function createMemoryLogStore({
    storage = undefined,
    maxEntriesPerChat = MAX_LOGS_PER_CHAT,
    now = () => Date.now()
} = {}) {
    const cache = new Map(); // chatId -> entry[] (newest first)
    // Active tasks own their evidence independently of the bounded display log.
    // References are memory-only, released at settlement or explicit deletion.
    const pending = new Map();
    const liveOps = new Map();
    const pinKey = (chatId,id) => JSON.stringify([chatId,id]);
    const receipt = (list,chatId,id) => pending.get(pinKey(chatId,id)) || list.find(e=>e.id===id && e.kind==='recall');
    let seq = 0;

    const getStore = () => (storage === undefined ? defaultStorage() : storage);
    const storageKey = (chatId) => `${MEMORY_LOG_STORAGE_PREFIX}${chatId}`;

    const flowCache = new Map();
    const flowKey = id => 'haro.flow.v2.'+id;
    function flowList(id) {
        if (!flowCache.has(id)) {
            let list = [];
            try {
                const parsed=JSON.parse(getStore()?.getItem(flowKey(id)) || '[]');
                if (Array.isArray(parsed)) list=parsed.slice(0,180).map(safeFlow).filter(Boolean);
            } catch { /* a corrupt trace never prevents play */ }
            if (flowCache.size >= 8) flowCache.delete(flowCache.keys().next().value);
            flowCache.set(id,list);
        }
        return flowCache.get(id);
    }

    function sanitizeStoredList(raw) {
        if (!Array.isArray(raw)) return [];
        const out = [];
        for (const item of raw) {
            if (!item || typeof item !== 'object' || !item.id) continue;
            if (item.kind === 'recall') {
                const { rating: _legacyRating, ...rest } = item;
                out.push({
                    ...rest,
                    ...(item.judgeEvidence && {judgeEvidence:copyJudgeEvidence(item.judgeEvidence)}),
                    items: Array.isArray(item.items) ? item.items.map(normalizeRecallItem).filter(Boolean) : [],
                    historicalItems: Array.isArray(item.historicalItems) ? item.historicalItems.map(normalizeRecallItem).filter(Boolean) : [],
                    runnerUpCandidates: Array.isArray(item.runnerUpCandidates)
                        ? item.runnerUpCandidates.map(normalizeRunnerUpCandidate).filter(Boolean).slice(0, 17)
                        : [],
                    ...(Array.isArray(item.chronicleFloors) ? {
                        chronicleFloors: item.chronicleFloors.filter(fl => Number.isInteger(fl) && fl >= 0).slice(0, 30)
                    } : {}),
                    ...(Array.isArray(item.chronicleItems) ? {
                        chronicleItems: item.chronicleItems.map(normalizeChronicleLogItem).filter(Boolean).slice(0, 30)
                    } : {}),
                    replyExcerpt: clipHeadTail(item.replyExcerpt || '', MAX_REPLY_EXCERPT_CHARS),
                    aiEval: normalizeAiEval(item.aiEval, item.ts || now())
                });
            } else {
                out.push({
                    ...item,
                    ...(item.stats?.writeAudit && {stats:{...item.stats,writeAudit:copyWriteAudit(item.stats.writeAudit)}}),
                    kind: 'op'
                });
            }
            const restored = out.at(-1);
            if (restored.kind === 'recall' && (restored.aiEval?.status === 'pending' ||
                ['judgeQueued','judgeLinked','judgePaused','judgeBusy','judgeRetryWait'].includes(restored.autoJudgeStatus))) {
                // A reload cannot resume a live provider call. Do not charge
                // for it twice or leave a permanent "running" indicator.
                if (restored.aiEval?.status === 'pending') restored.aiEval = null;
                restored.autoJudgeStatus = 'judgeInterrupted';
            }
            if (restored.kind === 'op' && restored.status === 'running') {
                restored.status = 'interrupted';
            }
            if (restored.traceVersion === 2 && restored.deliveryStatus === 'selected') {
                setDelivery(restored, 'unverified');
            }
            if (out.length >= maxEntriesPerChat) break;
        }
        return out;
    }

    function loadChat(chatId) {
        const cid = String(chatId || '').trim();
        if (!cid) return [];
        if (cache.has(cid)) return cache.get(cid);
        const st = getStore();
        let list = [];
        if (st) {
            try {
                const raw = st.getItem(storageKey(cid));
                if (raw) list = sanitizeStoredList(JSON.parse(raw));
            } catch {
                list = [];
            }
        }
        cache.set(cid, list);
        return list;
    }

    const volatile = new Set();
    // A single turn can trigger several operation writes. Reuse encodings of
    // immutable older records, invalidating a changed record on every update.
    const encoded = new WeakMap();
    function serialize(entry) {
        if (!encoded.has(entry)) encoded.set(entry, JSON.stringify(entry));
        return encoded.get(entry);
    }
    function persistChat(chatId, list) {
        const cid = String(chatId || '').trim();
        if (!cid) return;
        const st = getStore();
        // Prioritize recent complete runs over older previews. JSON size is an
        // upper bound here, so even a handful of large prompts remain bounded.
        const parts = [];
        let memorySize = 0, storedSize = 2, reduced = false;
        for (const [i, entry] of list.entries()) {
            let json = serialize(entry);
            if (memorySize + json.length > MAX_SESSION_CHARS) {
                list[i] = reducedTrace(entry);
                json = serialize(list[i]);
            }
            memorySize += json.length;
            if (storedSize + json.length > MAX_STORED_CHARS) {
                reduced = true;
                json = serialize(reducedTrace(list[i]));
            }
            if (storedSize + json.length <= MAX_STORED_CHARS && parts.length === i) {
                parts.push(json);
                storedSize += json.length + 1;
            }
        }
        volatile.add(cid);
        if (!st) return;
        for (let n = parts.length; n > 0; n = Math.floor(n / 2)) {
            try {
                st.setItem(storageKey(cid), '[' + parts.slice(0, n).join(',') + ']');
                if (n === list.length && !reduced) volatile.delete(cid);
                return;
            } catch { /* Retry progressively down to one entry. */ }
        }
        // Quota may be shared with other chats. Avoid leaving stale instructions
        // for a cancelled run in a previously persisted snapshot.
        try { st.setItem(storageKey(cid), JSON.stringify(list.slice(0, 1).map(reducedTrace))); }
        catch { try { st.removeItem(storageKey(cid)); } catch { /* restricted storage */ } }
    }

    function makeId(prefix, ts) {
        seq = (seq + 1) % 100000;
        return `${prefix}_${ts}_${seq}`;
    }

    function appendEntry(chatId, entry) {
        const cid = String(chatId || '').trim();
        if (!cid || !entry) return null;
        const list = loadChat(cid);
        list.unshift(entry);
        if (list.length > maxEntriesPerChat) {
            list.length = maxEntriesPerChat;
        }
        persistChat(cid, list);
        return entry;
    }

    // A single-entry lookup (for example, after rating) must use the same
    // projection as the list without copying all the other traces.
    function copyEntry(entry) {
        return {
            ...entry,
            ...(entry.autoJudgeStatus && {autoJudgeNote: flowLabels[entry.autoJudgeStatus] || ''}),
            ...(entry.stats && {stats:{...entry.stats,...(entry.stats.writeAudit && {
                writeAudit:{...entry.stats.writeAudit,rows:entry.stats.writeAudit.rows.map(r=>({...r}))}
            })}}),
            // 1.7.0/1.7.1 formatted names into these operation titles. Keep
            // the stored record, quotations and actual request snapshots intact.
            ...(entry.kind === 'op' && ['relation','commitment'].includes(entry.opType) &&
                typeof entry.title === 'string' && {
                    title: entry.title.replace(/[（(]\s*user\s*[）)](?=\s*(?:→|、|$))/gi, '')
                }),
            ...(entry.kind === 'recall'
                ? {
                    ...(entry.judgeEvidence && {judgeEvidence:copyJudgeEvidence(entry.judgeEvidence)}),
                    items: entry.items.map(i => ({ ...i, sharedNpcs: [...i.sharedNpcs] })),
                    historicalItems: entry.historicalItems.map(i => ({ ...i, sharedNpcs: [...i.sharedNpcs] })),
                    runnerUpCandidates: Array.isArray(entry.runnerUpCandidates) ? entry.runnerUpCandidates.map(c => ({ ...c })) : [],
                    ...(Array.isArray(entry.chronicleFloors) ? { chronicleFloors: [...entry.chronicleFloors] } : {}),
                    ...(Array.isArray(entry.chronicleItems) ? { chronicleItems: entry.chronicleItems.map(c => ({ ...c })) } : {}),
                    aiEval: entry.aiEval ? {
                        ...entry.aiEval,
                        ...(entry.aiEval.dimensions ? { dimensions: { ...entry.aiEval.dimensions } } : {}),
                        ...(entry.aiEval.itemMarks ? { itemMarks: { ...entry.aiEval.itemMarks } } : {}),
                        ...(entry.aiEval.itemVerdicts ? {
                            itemVerdicts: Object.fromEntries(Object.entries(entry.aiEval.itemVerdicts).map(([k, v]) => [
                                k,
                                v && typeof v === 'object' ? {
                                    ...v,
                                    ...(Array.isArray(v.triggers) ? { triggers: [...v.triggers] } : {}),
                                    ...(Array.isArray(v.avoidTerms) ? { avoidTerms: [...v.avoidTerms] } : {})
                                } : v
                            ]))
                        } : {}),
                        ...(Array.isArray(entry.aiEval.missedCandidates) ? {
                            missedCandidates: entry.aiEval.missedCandidates.map(m => ({
                                ...m,
                                ...(Array.isArray(m.triggers) ? { triggers: [...m.triggers] } : {})
                            }))
                        } : {}),
                        ...(Array.isArray(entry.aiEval.aliasHints) ? { aliasHints: entry.aiEval.aliasHints.map(a => ({ ...a })) } : {})
                    } : null
                }
                : {})
        };
    }

    return {
        trace(chatId, fields) {
            if (!chatId) return;
            const row=safeFlow({...fields,time:now()});
            if (!row) return;
            const list=flowList(chatId);
            list.unshift(row);
            if (list.length>180) list.length=180;
            try { getStore()?.setItem(flowKey(chatId),JSON.stringify(list)); } catch {
                try { getStore()?.setItem(flowKey(chatId),JSON.stringify(list.slice(0,24))); } catch { /* session only */ }
            }
        },
        timeline(chatId) {
            return flowList(chatId).map(e=>({
                time:e.time, floor:e.floor, issue:e.issue, code:e.code, label:flowLabels[e.code],
                ref:e.id ? 'T'+e.id.toString(36).toUpperCase() : '',
                detail:Object.keys(flowFields).filter(key=>Number.isSafeInteger(e[key]))
                    .map(key=>flowFields[key]+' '+(FLOW_MS_FIELDS.has(key) ? formatFlowSeconds(e[key]) : FLOW_SEC_FIELDS.has(key) ? `${e[key]} 秒` : e[key]))
                    .concat(e.finish ? ['结束原因 '+finishLabels[e.finish]]:[]).join(' · ')
            }));
        },
        getLogs(chatId) {
            return loadChat(chatId).map(copyEntry);
        },

        retainJudge(chatId,id) {
            const entry = receipt(loadChat(chatId),chatId,id);
            if (entry) pending.set(pinKey(chatId,id),entry);
        },
        releaseJudge(chatId,id) { pending.delete(pinKey(chatId,id)); },
        getEntry(chatId, logId) {
            const k = pinKey(chatId, logId);
            const found = pending.get(k) || liveOps.get(k) || loadChat(chatId).find(e => e.id === logId);
            return found ? copyEntry(found) : null;
        },

        getSummary(chatId) {
            return summarizeLogs(loadChat(chatId));
        },

        getActiveOps(chatId) {
            const cid = String(chatId || '').trim();
            if (!cid) return [];
            const out = [];
            for (const entry of liveOps.values()) {
                if (entry.chatId === cid && entry.status === 'running') out.push(copyEntry(entry));
            }
            out.sort((a, b) => (b.startedAt || b.ts || 0) - (a.startedAt || a.ts || 0));
            return out;
        },

        startOp(chatId, { opType = 'op', floor = null, title = '', summary = '', stats = null } = {}) {
            const cid = String(chatId || '').trim();
            if (!cid) return null;
            const ts = now();
            const entry = {
                id: makeId('op', ts),
                ts,
                startedAt: ts,
                updatedAt: ts,
                chatId: cid,
                kind: 'op',
                status: 'running',
                opType: clipText(opType, 40),
                floor: Number.isInteger(floor) ? floor : null,
                title: clipText(title || opType, 100),
                summary: clipText(summary, 320),
                ...(stats && typeof stats === 'object' ? { stats: stats.writeAudit ?
                    { ...stats, writeAudit: copyWriteAudit(stats.writeAudit) } : { ...stats } } : {})
            };
            liveOps.set(pinKey(cid, entry.id), entry);
            appendEntry(cid, entry);
            return copyEntry(entry);
        },

        updateOp(chatId, logId, patch = {}, { persist = false } = {}) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId || !patch || typeof patch !== 'object') return null;
            const k = pinKey(cid, logId);
            const list = loadChat(cid);
            const target = liveOps.get(k) || list.find(e => e.id === logId && e.kind === 'op');
            if (!target) return null;
            if (typeof patch.opType === 'string' && patch.opType.trim()) target.opType = clipText(patch.opType, 40);
            if (patch.floor !== undefined) target.floor = Number.isInteger(patch.floor) ? patch.floor : null;
            if (typeof patch.title === 'string' && patch.title.trim()) target.title = clipText(patch.title, 100);
            if (typeof patch.summary === 'string') target.summary = clipText(patch.summary, 320);
            if (patch.stats && typeof patch.stats === 'object') {
                const nextStats = { ...(target.stats || {}), ...patch.stats };
                if (patch.stats.writeAudit) nextStats.writeAudit = copyWriteAudit(patch.stats.writeAudit);
                target.stats = nextStats;
            }
            const tNow = now();
            target.updatedAt = tNow;
            if (typeof patch.status === 'string' && ['running', 'done', 'warn', 'error', 'stopped', 'interrupted'].includes(patch.status)) {
                target.status = patch.status;
            }
            const settled = target.status && target.status !== 'running';
            if (settled) {
                liveOps.delete(k);
                target.elapsedMs = Math.max(0, tNow - (Number(target.startedAt) || Number(target.ts) || tNow));
            } else {
                liveOps.set(k, target);
            }
            encoded.delete(target);
            if (settled || persist) persistChat(cid, list);
            return copyEntry(target);
        },

        finishOp(chatId, logId, patch = {}) {
            return this.updateOp(chatId, logId, { status: 'done', ...patch }, { persist: true });
        },

        discardOp(chatId, logId) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId) return false;
            liveOps.delete(pinKey(cid, logId));
            const list = loadChat(cid);
            const idx = list.findIndex(e => e.id === logId && e.kind === 'op');
            if (idx < 0) return false;
            list.splice(idx, 1);
            persistChat(cid, list);
            return true;
        },

        appendOp(chatId, { opType = 'op', floor = null, title = '', summary = '', stats = null } = {}) {
            const cid = String(chatId || '').trim();
            if (!cid) return null;
            const ts = now();
            const entry = {
                id: makeId('op', ts),
                ts,
                chatId: cid,
                kind: 'op',
                opType: clipText(opType, 40),
                floor: Number.isInteger(floor) ? floor : null,
                title: clipText(title || opType, 100),
                summary: clipText(summary, 320),
                ...(stats && typeof stats === 'object' ? {stats:stats.writeAudit ?
                    {...stats,writeAudit:copyWriteAudit(stats.writeAudit)} : stats} : {})
            };
            return appendEntry(cid, entry);
        },

        updateOpStats(chatId, logId, patch = {}) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId || !patch || typeof patch !== 'object') return null;
            const list = loadChat(cid);
            const target = list.find(e => e.id === logId && e.kind === 'op');
            if (!target) return null;
            target.stats = { ...(target.stats || {}), ...patch };
            encoded.delete(target);
            persistChat(cid, list);
            return copyEntry(target);
        },

        appendRecall(chatId, payload = {}) {
            const cid = String(chatId || '').trim();
            if (!cid) return null;
            const ts = now();
            const items = Array.isArray(payload.items)
                ? payload.items.map(normalizeRecallItem).filter(Boolean)
                : [];
            const runnerUpCandidates = Array.isArray(payload.runnerUpCandidates)
                ? payload.runnerUpCandidates.map(normalizeRunnerUpCandidate).filter(Boolean).slice(0, 12)
                : [];
            const recalledCount = Number.isFinite(Number(payload.recalledCount))
                ? Number(payload.recalledCount)
                : items.length;
            const emittedCount = Number.isFinite(Number(payload.emittedCount))
                ? Number(payload.emittedCount)
                : items.filter(i => i.emitted).length;
            const isSceneMode = Boolean(payload.isSceneMode);
            const speaker = String(payload.speaker || '');
            const sceneNpcs = Array.isArray(payload.sceneNpcs)
                ? payload.sceneNpcs.map(n => String(n || '')).filter(Boolean)
                : [];
            const presentNpcs = Array.isArray(payload.presentNpcs)
                ? payload.presentNpcs.map(n => clipText(n, 60)).filter(Boolean).slice(0, 10)
                : [];
            const expandedTerms = Array.isArray(payload.expandedTerms)
                ? payload.expandedTerms.map(t => clipText(t, 40)).filter(Boolean).slice(0, 12)
                : [];
            const recallSkipped = Boolean(payload.recallSkipped);
            const floor = Number.isInteger(payload.floor) ? payload.floor : null;
            const retrievalMsgId = Number.isInteger(payload.retrievalMsgId) ? payload.retrievalMsgId : floor;
            const title = payload.title
                ? clipText(payload.title, 100)
                : (recallSkipped
                    ? (isSceneMode ? `群像首轮（${sceneNpcs.join('、') || '自动'}）` : `${speaker || '未指定角色'} · 首轮免召回`)
                    : (isSceneMode
                        ? `群像召回（${sceneNpcs.join('、') || '自动'}）`
                        : `${speaker || '未指定角色'} 召回`));
            const chronicleCountNum = Number(payload.chronicleCount) > 0 ? Math.trunc(Number(payload.chronicleCount)) : 0;
            const chronicleBridgeCountNum = Number(payload.chronicleBridgeCount) > 0 ? Math.trunc(Number(payload.chronicleBridgeCount)) : 0;
            const chronicleRerankUsed = Boolean(payload.chronicleRerankUsed);
            const chronicleRerankCached = Boolean(payload.chronicleRerankCached);
            const chronicleRerankFallback = Boolean(payload.chronicleRerankFallback);
            const chronicleHookBoostedCountNum = Number(payload.chronicleHookBoostedCount) > 0 ? Math.trunc(Number(payload.chronicleHookBoostedCount)) : 0;
            const chronicleCoreferenceBoosted = Boolean(payload.chronicleCoreferenceBoosted);
            const chronicleRareCharHitsNum = Number(payload.chronicleRareCharHits) > 0 ? Math.trunc(Number(payload.chronicleRareCharHits)) : 0;
            const chTags = [];
            if (chronicleBridgeCountNum > 0) chTags.push(`保底桥 ${chronicleBridgeCountNum}`);
            if (chronicleRerankUsed) chTags.push(chronicleRerankCached ? '精排(缓存)' : '精排');
            else if (chronicleRerankFallback) chTags.push('精排回退');
            const summary = payload.summary
                ? clipText(payload.summary, 320)
                : (recallSkipped
                    ? '首轮跳过召回（待回复后补建开场），仅做请求核对'
                    : `召回 ${recalledCount} 条 / 预算选入 ${emittedCount} 条${chronicleCountNum ? ` · 纪要 ${chronicleCountNum} 楼${chTags.length ? `（${chTags.join('·')}）` : ''}` : ''}${payload.promptChars ? ` · ${payload.promptChars} 字` : ''}`);

            const entry = {
                id: makeId('rec', ts),
                ts,
                chatId: cid,
                kind: 'recall',
                ...(recallSkipped ? { recallSkipped: true } : {}),
                triggerType: clipText(payload.triggerType || 'normal', 24),
                floor,
                retrievalMsgId,
                isSceneMode,
                speaker,
                sceneNpcs,
                presentNpcs,
                queryText: String(payload.queryText || ''),
                ...(Number.isInteger(payload.queryStart) && payload.queryStart>=0 &&
                    payload.queryStart<payload.queryText?.length && {queryStart:payload.queryStart}),
                traceVersion: 2,
                branch: payload.branch, originalTarget: payload.originalTarget,
                isAnaphora: Boolean(payload.isAnaphora),
                expandedTerms,
                usedVector: Boolean(payload.usedVector),
                visibleCount: Number.isFinite(Number(payload.visibleCount)) ? Number(payload.visibleCount) : 0,
                elapsedMs: Number.isFinite(Number(payload.elapsedMs)) ? Math.round(Number(payload.elapsedMs) * 10) / 10 : 0,
                ...(payload.stats && {stats:payload.stats}),
                recalledCount,
                historicalCount: Number.isFinite(Number(payload.historicalCount)) ? Number(payload.historicalCount) : 0,
                emittedCount,
                promptChars: Number.isFinite(Number(payload.promptChars)) ? Number(payload.promptChars) : 0,
                promptPreview: String(payload.promptPreview || ''),
                ...(Number(payload.maskedSavedChars) > 0 ? { maskedSavedChars: Math.trunc(Number(payload.maskedSavedChars)) } : {}),
                replyExcerpt: clipHeadTail(payload.replyExcerpt || '', MAX_REPLY_EXCERPT_CHARS),
                title,
                summary,
                items,
                historicalItems: Array.isArray(payload.historicalItems) ? payload.historicalItems.map(normalizeRecallItem).filter(Boolean) : [],
                runnerUpCandidates,
                ...(Array.isArray(payload.reunionAnchors) && payload.reunionAnchors.length ? { reunionAnchors: payload.reunionAnchors.slice(0, 4) } : {}),
                ...(payload.guardCalibration?.text ? { guardCalibration: { source: payload.guardCalibration.source || 'auto', floor: payload.guardCalibration.floor ?? null, lines: (payload.guardCalibration.lines || []).slice(0, 2) } } : {}),
                ...(chronicleCountNum > 0 ? {
                    chronicleCount: chronicleCountNum,
                    chronicleChars: Math.max(0, Math.trunc(Number(payload.chronicleChars) || 0)),
                    chronicleFloors: Array.isArray(payload.chronicleFloors)
                        ? payload.chronicleFloors.filter(fl => Number.isInteger(fl) && fl >= 0).slice(0, 30)
                        : [],
                    chronicleExpandedDedupedFacts: Math.max(0, Math.trunc(Number(payload.chronicleExpandedDedupedFacts) || 0)),
                    ...(Number.isFinite(Number(payload.chronicleTotalEligible)) && Number(payload.chronicleTotalEligible) >= chronicleCountNum
                        ? { chronicleTotalEligible: Math.trunc(Number(payload.chronicleTotalEligible)) } : {}),
                    ...(payload.chronicleBelowThreshold ? { chronicleBelowThreshold: true } : {}),
                    ...(chronicleBridgeCountNum > 0 ? { chronicleBridgeCount: chronicleBridgeCountNum } : {}),
                    ...(chronicleRerankUsed ? { chronicleRerankUsed: true } : {}),
                    ...(chronicleRerankCached ? { chronicleRerankCached: true } : {}),
                    ...(chronicleRerankFallback ? { chronicleRerankFallback: true } : {}),
                    ...(chronicleHookBoostedCountNum > 0 ? { chronicleHookBoostedCount: chronicleHookBoostedCountNum } : {}),
                    ...(chronicleCoreferenceBoosted ? { chronicleCoreferenceBoosted: true } : {}),
                    ...(chronicleRareCharHitsNum > 0 ? { chronicleRareCharHits: chronicleRareCharHitsNum } : {}),
                    ...(Array.isArray(payload.chronicleItems) && payload.chronicleItems.length
                        ? { chronicleItems: payload.chronicleItems.map(normalizeChronicleLogItem).filter(Boolean).slice(0, 30) } : {})
                } : {}),
                aiEval: null
            };
            setDelivery(entry, entry.triggerType === 'preview' ? 'preview' : 'selected');
            return appendEntry(cid, entry);
        },

        hasVolatileLogs(chatId) {
            return volatile.has(chatId);
        },
        captureBranch(chat, floor, stamp) {
            if (!Array.isArray(chat) || !Number.isInteger(floor) || floor < 0 || floor > chat.length) return {};
            return { branch: branchKeys(chat, floor, stamp)[floor], originalTarget: rowKey(chat[floor], stamp) };
        },
        matchesBranch(entry, chat, stamp) {
            return Boolean(entry?.branch && Array.isArray(chat) && entry.floor <= chat.length &&
                matchesBranch(entry, chat, branchKeys(chat, entry.floor, stamp), stamp));
        },
        // Scoring consumes the filtered story. A late recap/status rewrite
        // may change the raw reply key, never the preceding branch, author,
        // selected swipe or even one character of the full evaluated prose.
        // Keep the stricter raw match for recall counts and matrix links.
        matchesJudgeReply(entry, chat, stamp, prose, sameSource=false) {
            const row = chat?.[entry?.floor];
            if (!row || row.is_user || !entry.branch || !entry.replyStamp || !prose ||
                entry.deliveryStatus === 'failed' || prose !== (entry.replyFull || entry.replyExcerpt)) return false;
            if (entry.replyIdentity !== replyIdentity(row) && entry.replyStamp !== rowKey(row, stamp)) return false;
            return sameSource || entry.branch === branchKeys(chat, entry.floor, stamp)[entry.floor];
        },
        getMatrixLogState(chatId, chat, stamp, graph, maxFloor = Infinity) {
            return Array.isArray(chat) ? matrixLogState(loadChat(chatId), chat, stamp, graph, maxFloor) : null;
        },
        hasCompletedReply(chatId, logId, chat, stamp) {
            const entry = loadChat(chatId).find(e => e.id === logId && e.kind === 'recall');
            return Boolean(entry?.replyStamp && entry.deliveryStatus !== 'failed' && this.matchesBranch(entry, chat, stamp));
        },
        // A historical grade remains visible, but only the selected reply
        // can train the same character's still-current version of each fact.
        feedbackTargets(entry, graph) {
            const targets = new Map();
            const {items,runnerUps} = judgeWindow(entry);
            for (const item of items) {
                if (!item.emitted || !['sent','referenced'].includes(item.status)) continue;
                const key = itemMarkKey(item, entry.isSceneMode);
                if (entry.aiEval?.itemMarks?.[key] === 'noise' && entry.judgeEvidence?.covered?.includes?.(key)) continue;
                const npc = entry.isSceneMode ? item.npcId : entry.speaker;
                if (npc && !npc.includes('::') && !item.factId.includes('::') && matchingFact(graph, entry, item, npc)) {
                    targets.set(itemMarkKey(item, entry.isSceneMode), {npc, id:item.factId});
                }
            }
            const runners = new Map();
            for (const item of runnerUps) {
                if (entry.judgeEvidence?.covered?.includes?.(itemMarkKey(item, entry.isSceneMode))) continue;
                const npc = entry.isSceneMode ? item.npcId : entry.speaker;
                if (npc && !npc.includes('::') && !item.factId.includes('::') && matchingFact(graph, entry, item, npc, true)) {
                    runners.set(`${npc}::${item.factId}`, {npc, id:item.factId});
                }
            }
            return {targets, runners};
        },
        hasFeedbackOp(entry) {
            // Pre-receipt versions saved the log ID after a successful write.
            return entry.aiEval?.status === 'done' && loadChat(entry.chatId).some(op =>
                op.kind === 'op' && op.opType === 'judge_feedback' && op.stats?.logId === entry.id &&
                op.ts >= entry.aiEval.evaluatedAt);
        },
        verifiedRecalls(chatId, chat, stamp, graph, onlyLogId = '') {
            const cid = String(chatId || '').trim();
            return verifiedRecalls(loadChat(cid), cid, chat, stamp, graph, onlyLogId);
        },
        resolveLogMatrixCell(chatId, logId, npcId, factId, chat, stamp, graph) {
            const entry = loadChat(chatId).find(e => e.id === logId && e.kind === 'recall');
            if (!entry || entry.traceReduced || !graph.npcs.has(npcId) || !this.matchesBranch(entry, chat, stamp)) return null;
            const row = [...entry.items, ...entry.historicalItems].find(it =>
                it.factId === factId && itemHolders(entry, it).includes(npcId));
            const fact = row && matchingFact(graph, entry, row, npcId);
            return fact ? {npcId, factId, shortId:fact.shortId || factId} : null;
        },
        recordOutgoing(chatId, logId, { failed = false, unlessSettled = false, recheck = false, verified = false, ownMemory = '', referencedIds = [], followups = [], recent = null, stats = null } = {}) {
            if (!logId) return;
            const list = loadChat(chatId);
            const target = list.find(e => e.kind === 'recall' && e.id === logId);
            if (!target || ((unlessSettled || recheck) && target.replyStamp) || target.deliveryStatus === 'failed' || target.traceReduced || target.traceVersion !== 2 ||
                !WRITING_TYPES.has(target.triggerType)) return;
            if (failed) {
                setDelivery(target, 'failed');
            } else if (target.deliveryStatus !== 'sent' || (recheck && (!verified || ownMemory !== target.finalMemory))) {
                // Recheck edits to this same outgoing request before the reply arrives.
                // An unchanged repeat must keep the first pass's floor references.
                if (verified) setDelivery(target, 'sent', ownMemory, referencedIds);
                else setDelivery(target, 'unverified');
            } else if (!stats && !recheck) return;
            if (verified && target.deliveryStatus === 'sent' && ownMemory === target.finalMemory) {
                target.judgeEvidence = judgeEvidence(target, followups, recent);
            }
            if (stats) target.stats = stats;
            encoded.delete(target);
            persistChat(chatId, list);
        },

        attachReply(chatId, logId, replyExcerpt, binding) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId) return null;
            const list = loadChat(cid);
            const target = receipt(list,cid,logId);
            if (!target) return null;
            const clipped = clipHeadTail(replyExcerpt || '', MAX_REPLY_EXCERPT_CHARS);
            if (!clipped) return target;
            if (binding && target.branch) {
                const { chat, floor, stamp } = binding;
                if (target.floor !== floor || !chat?.[floor] || target.deliveryStatus === 'failed' ||
                    target.branch !== branchKeys(chat, floor, stamp)[floor]) return null;
                const key = rowKey(chat[floor], stamp);
                if (target.replyStamp && target.replyStamp !== key) return null;
                target.replyStamp = key;
                target.replyIdentity = replyIdentity(chat[floor]);
            }
            if (target.deliveryStatus === 'selected') setDelivery(target, 'unverified');
            target.replyExcerpt = clipped;
            const full = String(replyExcerpt).trim();
            target.replyChars = full.length;
            if (full !== clipped) target.replyFull = full;
            else delete target.replyFull;
            encoded.delete(target);
            persistChat(cid, list);
            return target;
        },

        attachRetroCandidates(chatId, logId, retroList = []) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId || !Array.isArray(retroList) || !retroList.length) return null;
            const list = loadChat(cid);
            const target = receipt(list, cid, logId);
            if (!target || target.kind !== 'recall' || target.traceReduced) return null;
            const baseRunners = (Array.isArray(target.runnerUpCandidates) ? target.runnerUpCandidates : [])
                .filter(c => c && !c.retroProbed);
            const seen = new Set();
            const addKey = (it) => {
                if (!it?.factId) return;
                const npc = it.npcId || (!target.isSceneMode ? target.speaker : '');
                seen.add(`${npc || ''}::${it.factId}`);
            };
            for (const it of (Array.isArray(target.items) ? target.items : [])) addKey(it);
            for (const it of baseRunners) addKey(it);
            const added = [];
            for (const raw of retroList) {
                const norm = normalizeRunnerUpCandidate({ ...raw, retroProbed: true });
                if (!norm) continue;
                const npc = norm.npcId || (!target.isSceneMode ? target.speaker : '');
                const k = `${npc || ''}::${norm.factId}`;
                if (seen.has(k)) continue;
                seen.add(k);
                added.push(norm);
                if (added.length >= 5) break;
            }
            if (!added.length) return this.getEntry(cid, logId);
            target.runnerUpCandidates = [...baseRunners.slice(0, 12), ...added];
            encoded.delete(target);
            persistChat(cid, list);
            return this.getEntry(cid, logId);
        },

        setAutoJudgeStatus(chatId, logId, code) {
            const list = loadChat(chatId);
            const entry = receipt(list,chatId,logId);
            if (!entry || entry.aiEval?.status === 'done' || entry.autoJudgeStatus === code) return false;
            if (code) entry.autoJudgeStatus = code;
            else delete entry.autoJudgeStatus;
            encoded.delete(entry);
            persistChat(chatId, list);
            return true;
        },
        saveAiEval(chatId, logId, evalPayload) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId) return null;
            const list = loadChat(cid);
            const target = receipt(list,cid,logId);
            if (!target) return null;
            target.aiEval = normalizeAiEval(evalPayload, now());
            delete target.autoJudgeStatus;
            encoded.delete(target);
            persistChat(cid, list);
            return this.getEntry(cid, logId);
        },

        clearChat(chatId) {
            for (const [key,e] of pending) if (e.chatId===chatId) pending.delete(key);
            for (const [key,e] of liveOps) if (e.chatId===chatId) liveOps.delete(key);
            flowCache.delete(chatId);
            try { getStore()?.removeItem(flowKey(chatId)); } catch { /* session only */ }
            const cid = String(chatId || '').trim();
            if (!cid) return false;
            cache.set(cid, []);
            volatile.delete(cid);
            const st = getStore();
            if (st) {
                try { st.removeItem(storageKey(cid)); } catch { /* ignore */ }
            }
            return true;
        },

        exportRecall(chatId, { onlyRated = false } = {}) {
            const cid = String(chatId || '').trim();
            const list = loadChat(cid);
            const payload = buildRecallReplayExport(cid, list, { onlyRated });
            const safeId = (cid || 'epistemic-graph').replace(/[^A-Za-z0-9_.-]/g, '_');
            return {
                filename: `${safeId}_recall_logs${onlyRated ? '_rated' : ''}.json`,
                payload,
                json: JSON.stringify(payload, null, 2)
            };
        },

        itemMarkKey,
        isRecallEntryRated
    };
}
