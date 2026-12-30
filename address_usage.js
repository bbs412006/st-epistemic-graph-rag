// Pure, zero-dependency usage ledger & recency-weighted "最近常用 + 偶用变体" ranking
// shared by character self-appellations (profile.selfTitleLog) and directed
// interpersonal address forms (relation.addressLog).

export const MAX_USAGE_LOG_ENTRIES = 24;
export const RECENT_WINDOW_ENTRIES = 16;
export const VARIANT_MAX_FLOOR_GAP = 25;
export const MAX_VARIANTS_DEFAULT = 2;

const SOURCE_RANK = Object.freeze({ lorebook: 0, story: 1, manual: 2 });

function defaultCleanTerm(raw) {
    if (typeof raw !== 'string') return '';
    const stripped = raw
        .replace(/^[\s“”「」『』"'《》<>]+|[\s“”「」『』"'《》<>]+$/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!stripped || stripped.length > 16 || /[<>\r\n。！？；;?!]/u.test(stripped)) return '';
    return stripped;
}

function normSource(raw) {
    return raw === 'manual' ? 'manual' : raw === 'lorebook' ? 'lorebook' : 'story';
}

function compareEntries(a, b) {
    if (a.floor !== b.floor) return a.floor - b.floor;
    const ra = SOURCE_RANK[a.source] ?? 1;
    const rb = SOURCE_RANK[b.source] ?? 1;
    if (ra !== rb) return ra - rb;
    const ca = a.clear ? 1 : 0;
    const cb = b.clear ? 1 : 0;
    if (ca !== cb) return ca - cb;
    const ma = a.rename ? 1 : 0;
    const mb = b.rename ? 1 : 0;
    if (ma !== mb) return ma - mb;
    return 0;
}

export function normalizeUsageEntry(raw, sanitizeTerm = defaultCleanTerm) {
    if (!raw || typeof raw !== 'object') return null;
    const source = normSource(raw.source);
    const floor = Number.isInteger(raw.floor) && raw.floor >= -1
        ? raw.floor
        : (source === 'lorebook' || source === 'manual' ? -1 : null);
    if (floor === null) return null;
    const clear = raw.clear === true;
    const clean = typeof sanitizeTerm === 'function' ? sanitizeTerm : defaultCleanTerm;
    const term = clear ? '' : clean(typeof raw.term === 'string' ? raw.term : '');
    if (!clear && !term) return null;
    const originEvent = typeof raw.originEvent === 'string' && raw.originEvent.trim()
        ? raw.originEvent.trim().slice(0, 128)
        : '';
    const evidence = typeof raw.evidence === 'string' && raw.evidence.trim()
        ? raw.evidence.replace(/\s+/g, ' ').trim().slice(0, 160)
        : '';
    const evidenceFactId = typeof raw.evidenceFactId === 'string' && raw.evidenceFactId.trim()
        ? raw.evidenceFactId.trim().slice(0, 256)
        : '';
    return {
        term,
        floor,
        source,
        ...(clear && { clear: true }),
        ...(!clear && raw.explicit === true && { explicit: true }),
        ...(!clear && raw.rename === true && { rename: true }),
        ...(!clear && source === 'manual' && raw.promote === true && { promote: true }),
        ...(originEvent && { originEvent }),
        ...(evidence && { evidence }),
        ...(evidenceFactId && { evidenceFactId })
    };
}

export function normalizeUsageLog(rawLog, sanitizeTerm = defaultCleanTerm) {
    if (!Array.isArray(rawLog) || !rawLog.length) return [];
    const cleaned = [];
    for (const item of rawLog) {
        const entry = normalizeUsageEntry(item, sanitizeTerm);
        if (entry) cleaned.push(entry);
    }
    if (!cleaned.length) return [];
    cleaned.sort(compareEntries);
    const deduped = [];
    const indexByKey = new Map();
    for (const entry of cleaned) {
        const key = `${entry.floor}\x00${entry.source}\x00${entry.clear ? '1' : '0'}\x00${entry.term}`;
        const existingIdx = indexByKey.get(key);
        if (existingIdx !== undefined) {
            const prev = deduped[existingIdx];
            deduped[existingIdx] = {
                ...prev,
                ...(entry.explicit || prev.explicit ? { explicit: true } : {}),
                ...(entry.rename || prev.rename ? { rename: true } : {}),
                ...(entry.source === 'manual' && (entry.promote || prev.promote) ? { promote: true } : {}),
                ...(entry.originEvent || prev.originEvent ? { originEvent: entry.originEvent || prev.originEvent } : {}),
                ...(entry.evidence || prev.evidence ? { evidence: entry.evidence || prev.evidence } : {}),
                ...(entry.evidenceFactId || prev.evidenceFactId ? { evidenceFactId: entry.evidenceFactId || prev.evidenceFactId } : {})
            };
        } else {
            indexByKey.set(key, deduped.length);
            deduped.push(entry);
        }
    }
    return deduped.length > MAX_USAGE_LOG_ENTRIES
        ? deduped.slice(-MAX_USAGE_LOG_ENTRIES)
        : deduped;
}

export function appendUsageEntry(rawLog, rawEntry, sanitizeTerm = defaultCleanTerm) {
    const base = normalizeUsageLog(rawLog, sanitizeTerm);
    const entry = normalizeUsageEntry(rawEntry, sanitizeTerm);
    if (!entry) return { changed: false, log: base };
    const prevSig = JSON.stringify(base);
    const next = normalizeUsageLog([...base, entry], sanitizeTerm);
    const changed = JSON.stringify(next) !== prevSig;
    return { changed, log: next };
}

export function removeTermFromUsageLog(rawLog, rawTerm, sanitizeTerm = defaultCleanTerm) {
    const base = normalizeUsageLog(rawLog, sanitizeTerm);
    const target = String(rawTerm || '').trim().toLowerCase();
    if (!target || !base.length) return { changed: false, log: base };
    const next = base.filter(e => e.clear || String(e.term || '').trim().toLowerCase() !== target);
    return { changed: next.length !== base.length, log: next };
}

export function rebaseUsageLog(rawLog, keepFn, shiftAfter = Infinity, sanitizeTerm = defaultCleanTerm) {
    const base = normalizeUsageLog(rawLog, sanitizeTerm);
    if (!base.length) return [];
    const kept = [];
    for (const entry of base) {
        if (typeof keepFn === 'function' && !keepFn(entry)) continue;
        const nextFloor = entry.floor >= 0 && entry.floor > shiftAfter ? entry.floor - 1 : entry.floor;
        kept.push(nextFloor === entry.floor ? entry : { ...entry, floor: nextFloor });
    }
    return normalizeUsageLog(kept, sanitizeTerm);
}

export function mergeUsageLogs(logA, logB, sanitizeTerm = defaultCleanTerm) {
    const a = Array.isArray(logA) ? logA : [];
    const b = Array.isArray(logB) ? logB : [];
    if (!a.length && !b.length) return [];
    return normalizeUsageLog([...a, ...b], sanitizeTerm);
}

/**
 * Compute recency- and frequency-weighted primary ("最近常用") term and
 * recent occasional variants ("偶用变体") at a given floor cutoff.
 */
export function computeAddressUsage(rawLog, {
    asOfFloor = Infinity,
    fallbackTerm = '',
    fallbackSource = '',
    fallbackFloor = null,
    maxVariants = MAX_VARIANTS_DEFAULT,
    filterEntry = null,
    sanitizeTerm = defaultCleanTerm
} = {}) {
    const clean = typeof sanitizeTerm === 'function' ? sanitizeTerm : defaultCleanTerm;
    const normalized = normalizeUsageLog(rawLog, clean);
    const cutoff = Number.isFinite(asOfFloor) ? asOfFloor : Infinity;
    const filtered = normalized.filter(e => e.floor <= cutoff && (!filterEntry || filterEntry(e)));

    let lastClearIdx = -1;
    for (let i = filtered.length - 1; i >= 0; i--) {
        if (filtered[i].clear === true) {
            lastClearIdx = i;
            break;
        }
    }
    const afterClear = lastClearIdx >= 0 ? filtered.slice(lastClearIdx + 1) : filtered;
    const nonClear = afterClear.filter(e => !e.clear && e.term);

    if (!nonClear.length) {
        const fb = lastClearIdx >= 0 ? '' : clean(typeof fallbackTerm === 'string' ? fallbackTerm : '');
        if (!fb) {
            return { primary: '', variants: [], variantStats: [], stats: [], totalUses: 0, latestFloor: null };
        }
        const fbFloor = Number.isInteger(fallbackFloor) && fallbackFloor >= 0 ? fallbackFloor : null;
        const stat = {
            term: fb,
            count: 1,
            lastFloor: fbFloor,
            firstFloor: fbFloor,
            score: 1,
            source: normSource(fallbackSource),
            isPrimary: true,
            hasPostAnchor: true
        };
        return {
            primary: fb,
            variants: [],
            variantStats: [],
            stats: [stat],
            totalUses: 1,
            latestFloor: fbFloor
        };
    }

    const active = nonClear.slice(-RECENT_WINDOW_ENTRIES);
    let latestFloor = 0;
    for (const e of active) {
        if (e.floor > latestFloor) latestFloor = e.floor;
    }

    // Hard regime anchor: explicit rename narration, worldbook stage change, or direct manual edit (non-promote).
    let anchorIdx = -1;
    for (let i = active.length - 1; i >= 0; i--) {
        const e = active[i];
        if (e.rename === true || (e.source === 'manual' && !e.promote)) {
            anchorIdx = i;
            break;
        }
    }

    const byTerm = new Map();
    for (let i = 0; i < active.length; i++) {
        const e = active[i];
        const rankFromLatest = active.length - 1 - i;
        const ef = e.floor >= 0 ? e.floor : 0;
        const df = Math.max(0, latestFloor - ef);
        const rankDecay = Math.pow(0.88, rankFromLatest);
        const floorDecay = Math.exp(-0.04 * Math.min(40, df));
        const baseW = 0.65 * rankDecay + 0.35 * floorDecay;
        const anchorDecay = Math.pow(0.92, rankFromLatest);

        let w = baseW;
        if (e.source === 'manual' || e.rename === true) {
            w = baseW + 2.15 * anchorDecay;
        } else if (e.explicit === true) {
            w = baseW + 1.35 * anchorDecay;
        } else if (e.source === 'lorebook') {
            w = baseW + 0.85 * anchorDecay;
        }
        if (anchorIdx >= 0 && i < anchorIdx) {
            w *= 0.25;
        }

        const prev = byTerm.get(e.term);
        const postAnchor = anchorIdx < 0 || i >= anchorIdx;
        if (!prev) {
            byTerm.set(e.term, {
                term: e.term,
                count: 1,
                postAnchorCount: postAnchor ? 1 : 0,
                lastFloor: e.floor >= 0 ? e.floor : null,
                firstFloor: e.floor >= 0 ? e.floor : null,
                lastIdx: i,
                score: w,
                source: e.source,
                hasPostAnchor: postAnchor
            });
        } else {
            prev.count += 1;
            if (postAnchor) prev.postAnchorCount += 1;
            if (e.floor >= 0) {
                prev.lastFloor = prev.lastFloor === null ? e.floor : Math.max(prev.lastFloor, e.floor);
                prev.firstFloor = prev.firstFloor === null ? e.floor : Math.min(prev.firstFloor, e.floor);
            }
            prev.lastIdx = i;
            prev.score += w;
            prev.source = e.source;
            if (postAnchor) prev.hasPostAnchor = true;
        }
    }

    const sorted = [...byTerm.values()].sort((a, b) =>
        (b.score - a.score) ||
        (b.lastIdx - a.lastIdx) ||
        (b.count - a.count) ||
        a.term.localeCompare(b.term, 'zh')
    );

    const primaryStat = sorted[0];
    const primary = primaryStat?.term || '';
    const cap = Number.isInteger(maxVariants) && maxVariants >= 0 ? maxVariants : MAX_VARIANTS_DEFAULT;
    const variantStats = sorted.slice(1).filter(s => {
        if (!s.hasPostAnchor) return false;
        const sf = s.lastFloor ?? 0;
        return (latestFloor - sf) <= VARIANT_MAX_FLOOR_GAP;
    }).slice(0, cap).map(s => ({
        term: s.term,
        count: s.count,
        lastFloor: s.lastFloor,
        firstFloor: s.firstFloor,
        score: Number(s.score.toFixed(3)),
        source: s.source,
        isPrimary: false
    }));

    const stats = sorted.map((s, idx) => ({
        term: s.term,
        count: s.count,
        lastFloor: s.lastFloor,
        firstFloor: s.firstFloor,
        score: Number(s.score.toFixed(3)),
        source: s.source,
        isPrimary: idx === 0
    }));

    return {
        primary,
        variants: variantStats.map(s => s.term),
        variantStats,
        stats,
        totalUses: active.length,
        latestFloor
    };
}

export function formatAddressWithVariants(primary, variants = [], {
    quoteLeft = '「',
    quoteRight = '」',
    variantPrefix = '偶用'
} = {}) {
    const main = String(primary || '').trim();
    if (!main) return '';
    const cleanVariants = Array.isArray(variants)
        ? variants.map(v => String(v || '').trim()).filter(v => v && v !== main)
        : [];
    if (!cleanVariants.length) return `${quoteLeft}${main}${quoteRight}`;
    return `${quoteLeft}${main}${quoteRight}（${variantPrefix}${cleanVariants.map(v => `${quoteLeft}${v}${quoteRight}`).join('、')}）`;
}
