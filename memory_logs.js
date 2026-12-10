export const MEMORY_LOG_STORAGE_PREFIX = 'eg_memory_logs_v1:';
export const MAX_LOGS_PER_CHAT = 120;

const VALID_VERDICTS = new Set(['', 'good', 'ok', 'bad']);
const VALID_ITEM_MARKS = new Set(['hit', 'noise', 'leak']);

function clipText(text, maxLen) {
    const str = String(text ?? '');
    if (str.length <= maxLen) return str;
    return str.slice(0, Math.max(0, maxLen - 1)) + '…';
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
        npcId: clipText(item.npcId || '', 60),
        sharedNpcs: Array.isArray(item.sharedNpcs)
            ? [...new Set(item.sharedNpcs.map(n => clipText(n, 60)).filter(Boolean))].slice(0, 8)
            : [],
        messageId: Number.isFinite(Number(item.messageId)) ? Number(item.messageId) : 0,
        effectiveText: clipText(item.effectiveText || '', 280),
        sourceType: clipText(item.sourceType || '', 24),
        sourceNpc: item.sourceNpc ? clipText(item.sourceNpc, 48) : null,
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

export function normalizeRating(raw = {}, fallbackNow = Date.now()) {
    const scoreRaw = Number(raw?.score);
    const score = Number.isInteger(scoreRaw) && scoreRaw >= 1 && scoreRaw <= 5 ? scoreRaw : 0;
    const verdict = typeof raw?.verdict === 'string' && VALID_VERDICTS.has(raw.verdict) ? raw.verdict : '';
    const note = clipText(typeof raw?.note === 'string' ? raw.note.trim() : '', 500);
    const itemMarks = {};
    if (raw?.itemMarks && typeof raw.itemMarks === 'object' && !Array.isArray(raw.itemMarks)) {
        for (const [key, mark] of Object.entries(raw.itemMarks)) {
            const cleanKey = String(key || '').trim();
            if (cleanKey && VALID_ITEM_MARKS.has(mark)) {
                itemMarks[cleanKey] = mark;
            }
        }
    }
    const hasAny = score > 0 || Boolean(verdict) || Boolean(note) || Object.keys(itemMarks).length > 0;
    return {
        score,
        verdict,
        note,
        itemMarks,
        updatedAt: hasAny ? (Number(raw?.updatedAt) || fallbackNow) : 0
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
        effectiveText: clipText(item.effectiveText || '', 220),
        sourceType: clipText(item.sourceType || '', 24),
        score: Number.isFinite(scoreNum) ? Math.round(scoreNum * 1000) / 1000 : 0
    };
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
            itemVerdicts[cleanKey] = { mark, reason: clipText(typeof v === 'object' ? v.reason : '', 120) };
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
        ? raw.missedCandidates.slice(0, 8).map(m => ({
            factId: String(m?.factId || '').trim(),
            shortId: String(m?.shortId || m?.factId || '').trim(),
            npcId: clipText(m?.npcId || '', 60),
            messageId: Number.isFinite(Number(m?.messageId)) ? Number(m.messageId) : 0,
            effectiveText: clipText(m?.effectiveText || '', 180),
            reason: clipText(m?.reason || '', 140)
        })).filter(m => m.factId)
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
        model: clipText(raw.model || '', 80),
        evaluatedAt: Number(raw.evaluatedAt) || fallbackNow
    };
}

export function getEffectiveRecallScore(entry) {
    if (!entry || entry.kind !== 'recall') return 0;
    const manualScore = Number(entry.rating?.score) || 0;
    if (manualScore >= 1 && manualScore <= 5) return manualScore;
    if (entry.aiEval?.status === 'done' && entry.aiEval.overallScore >= 1 && entry.aiEval.overallScore <= 5) {
        return entry.aiEval.overallScore;
    }
    return 0;
}

export function getEffectiveRecallVerdict(entry) {
    if (!entry || entry.kind !== 'recall') return '';
    if (entry.rating?.verdict) return entry.rating.verdict;
    if (entry.aiEval?.status === 'done' && entry.aiEval.verdict) return entry.aiEval.verdict;
    return '';
}

export function getEffectiveItemMarks(entry) {
    const out = {};
    if (entry?.aiEval?.status === 'done' && entry.aiEval.itemMarks) {
        Object.assign(out, entry.aiEval.itemMarks);
    }
    if (entry?.rating?.itemMarks) {
        Object.assign(out, entry.rating.itemMarks);
    }
    return out;
}

export function isRecallEntryRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    if (entry.aiEval?.status === 'done') return true;
    const r = entry.rating;
    if (!r) return false;
    return Boolean(
        (r.score >= 1 && r.score <= 5) ||
        r.verdict ||
        r.note ||
        (r.itemMarks && Object.keys(r.itemMarks).length > 0)
    );
}

export function isRecallEntryLowRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    const score = getEffectiveRecallScore(entry);
    if (score >= 1 && score <= 3) return true;
    if (getEffectiveRecallVerdict(entry) === 'bad') return true;
    const marks = getEffectiveItemMarks(entry);
    if (Object.values(marks).some(m => m === 'noise' || m === 'leak')) return true;
    if (entry.aiEval?.status === 'done' && Array.isArray(entry.aiEval.missedCandidates) && entry.aiEval.missedCandidates.length > 0) return true;
    return false;
}

export function summarizeLogs(entries = []) {
    const list = Array.isArray(entries) ? entries : [];
    let recallCount = 0;
    let opCount = 0;
    let ratedCount = 0;
    let scoreSum = 0;
    let scoredCount = 0;
    let lowScoreCount = 0;
    let goodCount = 0;
    let okCount = 0;
    let badCount = 0;
    let hitFactsCount = 0;
    let noiseFactsCount = 0;
    let leakFactsCount = 0;

    let aiEvaluatedCount = 0;
    let unratedRecallCount = 0;
    let missedFactsCount = 0;

    for (const entry of list) {
        if (!entry) continue;
        if (entry.kind === 'recall') {
            recallCount++;
            const rated = isRecallEntryRated(entry);
            if (rated) ratedCount++;
            else unratedRecallCount++;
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
            }
        } else {
            opCount++;
        }
    }

    return {
        total: list.length,
        recallCount,
        opCount,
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
        leakFactsCount,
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
        if (filter === 'rated' && !isRecallEntryRated(entry)) return false;
        if (filter === 'unrated' && (entry.kind !== 'recall' || isRecallEntryRated(entry))) return false;
        if (filter === 'low' && !isRecallEntryLowRated(entry)) return false;
        if (!q) return true;
        const parts = [
            entry.title,
            entry.summary,
            entry.opType,
            entry.speaker,
            ...(Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : []),
            entry.queryText,
            ...(Array.isArray(entry.expandedTerms) ? entry.expandedTerms : []),
            entry.rating?.note,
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
    const score = getEffectiveRecallScore(entry);
    const verdict = getEffectiveRecallVerdict(entry);
    const prefix = entry?.aiEval?.status === 'done' ? 'ai' : 'user';
    if (verdict === 'bad' || (score >= 1 && score <= 2)) return `${prefix}_low_rated`;
    if (verdict === 'good' || score >= 4) return `${prefix}_high_rated`;
    if (verdict === 'ok' || score === 3) return `${prefix}_mid_rated`;
    return 'logged';
}

export function buildRecallReplayExport(chatId, entries = [], { onlyRated = false, exportedAt = new Date().toISOString() } = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const recallEntries = list.filter(e => e?.kind === 'recall' && (!onlyRated || isRecallEntryRated(e)));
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
                    rating: entry.rating || null,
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
                rating: entry.rating || null,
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

export function createMemoryLogStore({
    storage = undefined,
    maxEntriesPerChat = MAX_LOGS_PER_CHAT,
    now = () => Date.now()
} = {}) {
    const cache = new Map(); // chatId -> entry[] (newest first)
    let seq = 0;

    const getStore = () => (storage === undefined ? defaultStorage() : storage);
    const storageKey = (chatId) => `${MEMORY_LOG_STORAGE_PREFIX}${chatId}`;

    function sanitizeStoredList(raw) {
        if (!Array.isArray(raw)) return [];
        const out = [];
        for (const item of raw) {
            if (!item || typeof item !== 'object' || !item.id) continue;
            if (item.kind === 'recall') {
                out.push({
                    ...item,
                    items: Array.isArray(item.items) ? item.items.map(normalizeRecallItem).filter(Boolean).slice(0, 24) : [],
                    runnerUpCandidates: Array.isArray(item.runnerUpCandidates)
                        ? item.runnerUpCandidates.map(normalizeRunnerUpCandidate).filter(Boolean).slice(0, 12)
                        : [],
                    replyExcerpt: clipText(item.replyExcerpt || '', 500),
                    rating: normalizeRating(item.rating, item.ts || now()),
                    aiEval: normalizeAiEval(item.aiEval, item.ts || now())
                });
            } else {
                out.push({
                    ...item,
                    kind: 'op'
                });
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

    function persistChat(chatId, list) {
        const cid = String(chatId || '').trim();
        if (!cid) return;
        const st = getStore();
        if (!st) return;
        const caps = [list.length, Math.min(list.length, 40), Math.min(list.length, 15)];
        for (const cap of caps) {
            try {
                st.setItem(storageKey(cid), JSON.stringify(list.slice(0, cap)));
                return;
            } catch {
                // QuotaExceededError or private mode: retry with smaller cap
            }
        }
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

    return {
        getLogs(chatId) {
            const list = loadChat(chatId);
            return list.map(entry => ({
                ...entry,
                ...(entry.kind === 'recall'
                    ? {
                        items: Array.isArray(entry.items) ? entry.items.map(i => ({ ...i })) : [],
                        runnerUpCandidates: Array.isArray(entry.runnerUpCandidates) ? entry.runnerUpCandidates.map(c => ({ ...c })) : [],
                        rating: entry.rating ? { ...entry.rating, itemMarks: { ...(entry.rating.itemMarks || {}) } } : normalizeRating({}, entry.ts),
                        aiEval: entry.aiEval ? {
                            ...entry.aiEval,
                            ...(entry.aiEval.dimensions ? { dimensions: { ...entry.aiEval.dimensions } } : {}),
                            ...(entry.aiEval.itemMarks ? { itemMarks: { ...entry.aiEval.itemMarks } } : {}),
                            ...(entry.aiEval.itemVerdicts ? { itemVerdicts: { ...entry.aiEval.itemVerdicts } } : {}),
                            ...(Array.isArray(entry.aiEval.missedCandidates) ? { missedCandidates: entry.aiEval.missedCandidates.map(m => ({ ...m })) } : {})
                        } : null
                    }
                    : {})
            }));
        },

        getEntry(chatId, logId) {
            const list = loadChat(chatId);
            const found = list.find(e => e.id === logId);
            if (!found) return null;
            return this.getLogs(chatId).find(e => e.id === logId) || null;
        },

        getSummary(chatId) {
            return summarizeLogs(loadChat(chatId));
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
                ...(stats && typeof stats === 'object' ? { stats } : {})
            };
            return appendEntry(cid, entry);
        },

        appendRecall(chatId, payload = {}) {
            const cid = String(chatId || '').trim();
            if (!cid) return null;
            const ts = now();
            const items = Array.isArray(payload.items)
                ? payload.items.map(normalizeRecallItem).filter(Boolean).slice(0, 24)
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
            const speaker = clipText(payload.speaker || '', 60);
            const sceneNpcs = Array.isArray(payload.sceneNpcs)
                ? payload.sceneNpcs.map(n => clipText(n, 60)).filter(Boolean).slice(0, 8)
                : [];
            const presentNpcs = Array.isArray(payload.presentNpcs)
                ? payload.presentNpcs.map(n => clipText(n, 60)).filter(Boolean).slice(0, 10)
                : [];
            const expandedTerms = Array.isArray(payload.expandedTerms)
                ? payload.expandedTerms.map(t => clipText(t, 40)).filter(Boolean).slice(0, 12)
                : [];
            const floor = Number.isInteger(payload.floor) ? payload.floor : null;
            const retrievalMsgId = Number.isInteger(payload.retrievalMsgId) ? payload.retrievalMsgId : floor;
            const title = payload.title
                ? clipText(payload.title, 100)
                : (isSceneMode
                    ? `群像召回（${sceneNpcs.join('、') || '自动'}）`
                    : `${speaker || '未指定角色'} 召回`);
            const summary = payload.summary
                ? clipText(payload.summary, 320)
                : `召回 ${recalledCount} 条 / 实际注入 ${emittedCount} 条${payload.promptChars ? ` · ${payload.promptChars} 字` : ''}`;

            const entry = {
                id: makeId('rec', ts),
                ts,
                chatId: cid,
                kind: 'recall',
                triggerType: clipText(payload.triggerType || 'normal', 24),
                floor,
                retrievalMsgId,
                isSceneMode,
                speaker,
                sceneNpcs,
                presentNpcs,
                queryText: clipText(payload.queryText || '', 600),
                isAnaphora: Boolean(payload.isAnaphora),
                expandedTerms,
                usedVector: Boolean(payload.usedVector),
                visibleCount: Number.isFinite(Number(payload.visibleCount)) ? Number(payload.visibleCount) : 0,
                elapsedMs: Number.isFinite(Number(payload.elapsedMs)) ? Math.round(Number(payload.elapsedMs) * 10) / 10 : 0,
                recalledCount,
                historicalCount: Number.isFinite(Number(payload.historicalCount)) ? Number(payload.historicalCount) : 0,
                emittedCount,
                promptChars: Number.isFinite(Number(payload.promptChars)) ? Number(payload.promptChars) : 0,
                promptPreview: clipText(payload.promptPreview || '', 2400),
                replyExcerpt: clipText(payload.replyExcerpt || '', 500),
                title,
                summary,
                items,
                runnerUpCandidates,
                rating: normalizeRating({}, ts),
                aiEval: null
            };
            return appendEntry(cid, entry);
        },

        attachReply(chatId, logId, replyExcerpt) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId) return null;
            const list = loadChat(cid);
            const target = list.find(e => e.id === logId && e.kind === 'recall');
            if (!target) return null;
            const clipped = clipText(replyExcerpt || '', 500);
            if (!clipped) return target;
            target.replyExcerpt = clipped;
            persistChat(cid, list);
            return target;
        },

        saveAiEval(chatId, logId, evalPayload) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId) return null;
            const list = loadChat(cid);
            const target = list.find(e => e.id === logId && e.kind === 'recall');
            if (!target) return null;
            target.aiEval = normalizeAiEval(evalPayload, now());
            persistChat(cid, list);
            return this.getEntry(cid, logId);
        },

        rateRecall(chatId, logId, patch = {}) {
            const cid = String(chatId || '').trim();
            if (!cid || !logId) return null;
            const list = loadChat(cid);
            const target = list.find(e => e.id === logId && e.kind === 'recall');
            if (!target) return null;
            const prev = target.rating || normalizeRating({}, target.ts);
            const mergedItemMarks = { ...(prev.itemMarks || {}) };
            if (patch.itemMarks && typeof patch.itemMarks === 'object') {
                for (const [k, v] of Object.entries(patch.itemMarks)) {
                    const cleanKey = String(k || '').trim();
                    if (!cleanKey) continue;
                    if (!v) delete mergedItemMarks[cleanKey];
                    else if (VALID_ITEM_MARKS.has(v)) mergedItemMarks[cleanKey] = v;
                }
            }
            const nextScore = patch.score !== undefined ? patch.score : prev.score;
            const nextVerdict = patch.verdict !== undefined ? patch.verdict : prev.verdict;
            const nextNote = patch.note !== undefined ? patch.note : prev.note;
            target.rating = normalizeRating({
                score: nextScore,
                verdict: nextVerdict,
                note: nextNote,
                itemMarks: mergedItemMarks,
                updatedAt: now()
            }, now());
            persistChat(cid, list);
            return {
                ...target,
                rating: { ...target.rating, itemMarks: { ...target.rating.itemMarks } }
            };
        },

        clearChat(chatId) {
            const cid = String(chatId || '').trim();
            if (!cid) return false;
            cache.set(cid, []);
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
