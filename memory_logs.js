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
        shortId: clipText(item.shortId || factId, 48),
        npcId: clipText(item.npcId || '', 60),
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

export function isRecallEntryRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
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
    const r = entry.rating;
    if (!r) return false;
    if (r.score >= 1 && r.score <= 3) return true;
    if (r.verdict === 'bad') return true;
    if (r.itemMarks && Object.values(r.itemMarks).some(m => m === 'noise' || m === 'leak')) return true;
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

    for (const entry of list) {
        if (!entry) continue;
        if (entry.kind === 'recall') {
            recallCount++;
            if (isRecallEntryRated(entry)) ratedCount++;
            if (isRecallEntryLowRated(entry)) lowScoreCount++;
            const r = entry.rating;
            if (r?.score >= 1 && r.score <= 5) {
                scoreSum += r.score;
                scoredCount++;
            }
            if (r?.verdict === 'good') goodCount++;
            else if (r?.verdict === 'ok') okCount++;
            else if (r?.verdict === 'bad') badCount++;
            if (r?.itemMarks) {
                for (const mark of Object.values(r.itemMarks)) {
                    if (mark === 'hit') hitFactsCount++;
                    else if (mark === 'noise') noiseFactsCount++;
                    else if (mark === 'leak') leakFactsCount++;
                }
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
        scoredCount,
        avgScore: scoredCount > 0 ? Math.round((scoreSum / scoredCount) * 100) / 100 : null,
        lowScoreCount,
        goodCount,
        okCount,
        badCount,
        hitFactsCount,
        noiseFactsCount,
        leakFactsCount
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

export function resolveItemMark(rating, item, isSceneMode = false) {
    const marks = rating?.itemMarks;
    if (!marks || !item?.factId) return '';
    if (isSceneMode && item.npcId && marks[`${item.npcId}::${item.factId}`]) {
        return marks[`${item.npcId}::${item.factId}`];
    }
    return marks[item.factId] || '';
}

function classifyReplayCategory(rating) {
    if (!rating) return 'user_logged';
    if (rating.verdict === 'bad' || (rating.score >= 1 && rating.score <= 2)) return 'user_low_rated';
    if (rating.verdict === 'good' || rating.score >= 4) return 'user_high_rated';
    if (rating.verdict === 'ok' || rating.score === 3) return 'user_mid_rated';
    return 'user_logged';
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
        const category = classifyReplayCategory(entry.rating);

        if (entry.isSceneMode) {
            const npcs = [...new Set([
                ...(Array.isArray(entry.sceneNpcs) ? entry.sceneNpcs : []),
                ...items.map(i => i.npcId).filter(Boolean)
            ])];
            for (const npc of npcs) {
                const npcItems = items.filter(i => !i.npcId || i.npcId === npc);
                const mustRecall = [];
                const mustNotRecall = [];
                const markedNoise = [];
                for (const it of npcItems) {
                    const mark = resolveItemMark(entry.rating, it, true);
                    if (mark === 'hit') mustRecall.push(it.factId);
                    else if (mark === 'leak') mustNotRecall.push(it.factId);
                    else if (mark === 'noise') markedNoise.push(it.factId);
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
                    recalledFactIds: npcItems.map(i => i.factId),
                    emittedFactIds: npcItems.filter(i => i.emitted).map(i => i.factId)
                });
            }
        } else if (entry.speaker) {
            const mustRecall = [];
            const mustNotRecall = [];
            const markedNoise = [];
            for (const it of items) {
                const mark = resolveItemMark(entry.rating, it, false);
                if (mark === 'hit') mustRecall.push(it.factId);
                else if (mark === 'leak') mustNotRecall.push(it.factId);
                else if (mark === 'noise') markedNoise.push(it.factId);
            }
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
                    rating: normalizeRating(item.rating, item.ts || now())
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
                        rating: entry.rating ? { ...entry.rating, itemMarks: { ...(entry.rating.itemMarks || {}) } } : normalizeRating({}, entry.ts)
                    }
                    : {})
            }));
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
                title,
                summary,
                items,
                rating: normalizeRating({}, ts)
            };
            return appendEntry(cid, entry);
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

        itemMarkKey
    };
}
