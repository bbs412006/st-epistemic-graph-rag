// Deterministic sentence-index anchoring ([S1], [S2]...) and 3-tier cold-start
// roster pre-scanning for reliable graph extraction and backfill.
// Pure leaf module (no host/runtime dependencies).
import { GROUP_TERMS, isGenericTitleAlias } from './graph_primitives.js';

export const FACT_CATEGORIES = Object.freeze([
    'decision',
    'reveal',
    'transfer',
    'state',
    'relation',
    'plot'
]);

const FACT_CATEGORY_SET = new Set(FACT_CATEGORIES);

export function normalizeFactCategory(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    return FACT_CATEGORY_SET.has(clean) ? clean : '';
}

const DIALOGUE_SPAN_RE = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu;
const CLOSING_TRAIL_RE = /[”」』"'）)】》\]]/;
const SENTENCE_END_ZH_RE = /[。！？；]/;
const SENTENCE_END_EN_RE = /[!?.;]/;
const EN_ABBREV_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|vs|etc|No|Fig|Ch)\.$|^[A-Z]\.$/i;
const SENTENCE_TAG_RE = /\[S\d+\]\s*/gi;
const PURE_SENTENCE_TAG_RE = /^(?:\s*(?:\[?S?\d+\]?(?:\s*[-~～]\s*\[?S?\d+\]?)?)\s*[,，、;；\s]*)+$/i;

function hasReadableChar(text) {
    return /[\p{L}\p{N}]/u.test(text);
}

/**
 * Split cleaned prose into deterministic 1-based sentences with exact character
 * offsets into the original text. Keeps normal-length quoted dialogue intact
 * while splitting gigantic monologues (>220 chars) and paragraph breaks.
 */
export function indexSentences(rawText) {
    const original = String(rawText ?? '');
    const rawSpans = [];
    if (!original.trim()) {
        return { original, sentences: [], byId: new Map() };
    }

    const len = original.length;
    let segStart = 0;
    let doubleDepth = 0;      // “...”
    let cornerDepth = 0;      // 「...」
    let dblCornerDepth = 0;   // 『...』
    let asciiQuote = false;   // "..."
    let quoteOpenedAt = -1;

    const inQuote = () => doubleDepth > 0 || cornerDepth > 0 || dblCornerDepth > 0 || asciiQuote;

    const pushSpan = (start, end, paraBreak = false) => {
        let s = start;
        let e = end;
        while (s < e && /\s/.test(original[s])) s++;
        while (e > s && /\s/.test(original[e - 1])) e--;
        if (e <= s) return;
        const text = original.slice(s, e);
        rawSpans.push({ start: s, end: e, text, paraBreak });
    };

    let i = 0;
    while (i < len) {
        const ch = original[i];

        // Paragraph / line break always ends the current sentence and resets unclosed quotes.
        if (ch === '\n' || ch === '\r') {
            pushSpan(segStart, i, true);
            while (i < len && (original[i] === '\n' || original[i] === '\r')) i++;
            segStart = i;
            doubleDepth = 0;
            cornerDepth = 0;
            dblCornerDepth = 0;
            asciiQuote = false;
            quoteOpenedAt = -1;
            continue;
        }

        // Track paired quote delimiters.
        if (ch === '“') {
            if (!inQuote()) quoteOpenedAt = i;
            doubleDepth++;
            i++;
            continue;
        }
        if (ch === '”') {
            if (doubleDepth > 0) doubleDepth--;
            if (!inQuote()) quoteOpenedAt = -1;
            i++;
            continue;
        }
        if (ch === '「') {
            if (!inQuote()) quoteOpenedAt = i;
            cornerDepth++;
            i++;
            continue;
        }
        if (ch === '」') {
            if (cornerDepth > 0) cornerDepth--;
            if (!inQuote()) quoteOpenedAt = -1;
            i++;
            continue;
        }
        if (ch === '『') {
            if (!inQuote()) quoteOpenedAt = i;
            dblCornerDepth++;
            i++;
            continue;
        }
        if (ch === '』') {
            if (dblCornerDepth > 0) dblCornerDepth--;
            if (!inQuote()) quoteOpenedAt = -1;
            i++;
            continue;
        }
        if (ch === '"') {
            asciiQuote = !asciiQuote;
            if (asciiQuote && quoteOpenedAt < 0) quoteOpenedAt = i;
            else if (!inQuote()) quoteOpenedAt = -1;
            i++;
            continue;
        }

        let isEnd = false;
        if (SENTENCE_END_ZH_RE.test(ch)) {
            isEnd = true;
        } else if (SENTENCE_END_EN_RE.test(ch)) {
            if (ch === '.') {
                const prev = i > 0 ? original[i - 1] : '';
                const next = i + 1 < len ? original[i + 1] : '';
                const isDecimal = /\d/.test(prev) && /\d/.test(next);
                const isEllipsis = prev === '.' || next === '.';
                const prefix = original.slice(Math.max(segStart, i - 10), i + 1);
                const isAbbrev = EN_ABBREV_RE.test(prefix);
                if (!isDecimal && !isEllipsis && !isAbbrev && (!next || /[\s”」』"'）)】\]\u4e00-\u9fff]/.test(next))) {
                    isEnd = true;
                }
            } else {
                isEnd = true;
            }
        }

        if (isEnd) {
            const quoted = inQuote();
            const longMonologue = quoted && quoteOpenedAt >= 0 && (i - quoteOpenedAt) >= 220 && /[。！？!?]/.test(ch);
            // If closing quote immediately follows this punctuation, consume it first.
            if (!quoted || longMonologue || (i + 1 < len && CLOSING_TRAIL_RE.test(original[i + 1]))) {
                let end = i + 1;
                while (end < len && (SENTENCE_END_ZH_RE.test(original[end]) || /[!?]/.test(original[end]))) {
                    end++;
                }
                // Consume immediately trailing closing quotes/brackets that belong to this sentence.
                let nextDouble = doubleDepth;
                let nextCorner = cornerDepth;
                let nextDblCorner = dblCornerDepth;
                let nextAscii = asciiQuote;
                let closedAll = !quoted;
                while (end < len && CLOSING_TRAIL_RE.test(original[end])) {
                    const c = original[end];
                    if (c === '”' && nextDouble > 0) nextDouble--;
                    else if (c === '」' && nextCorner > 0) nextCorner--;
                    else if (c === '』' && nextDblCorner > 0) nextDblCorner--;
                    else if (c === '"' && nextAscii) nextAscii = false;
                    end++;
                    if (nextDouble === 0 && nextCorner === 0 && nextDblCorner === 0 && !nextAscii) {
                        closedAll = true;
                    }
                }
                if (closedAll || longMonologue) {
                    doubleDepth = nextDouble;
                    cornerDepth = nextCorner;
                    dblCornerDepth = nextDblCorner;
                    asciiQuote = nextAscii;
                    if (!inQuote()) quoteOpenedAt = -1;
                    else if (longMonologue) quoteOpenedAt = end;
                    pushSpan(segStart, end, false);
                    segStart = end;
                    i = end;
                    continue;
                }
            }
        }
        i++;
    }

    if (segStart < len) {
        pushSpan(segStart, len, true);
    }

    // Merge tiny punctuation-only fragments into the previous sentence when adjacent on the same paragraph.
    const merged = [];
    for (const span of rawSpans) {
        const prev = merged.length ? merged[merged.length - 1] : null;
        const gap = prev ? original.slice(prev.end, span.start) : '';
        const tiny = !hasReadableChar(span.text) || span.text.length <= 1;
        if (prev && tiny && !/\n/.test(gap) && (span.end - prev.start) <= 600) {
            prev.end = span.end;
            prev.text = original.slice(prev.start, prev.end);
            continue;
        }
        merged.push({ start: span.start, end: span.end, text: span.text });
    }

    const sentences = [];
    const byId = new Map();
    for (let idx = 0; idx < merged.length; idx++) {
        const entry = {
            id: idx + 1,
            tag: `S${idx + 1}`,
            start: merged[idx].start,
            end: merged[idx].end,
            text: merged[idx].text
        };
        sentences.push(entry);
        byId.set(entry.id, entry);
    }

    return { original, sentences, byId };
}

export function formatNumberedProse(sentenceIndex) {
    if (!sentenceIndex?.sentences?.length) return String(sentenceIndex?.original || '');
    return sentenceIndex.sentences.map(s => `[S${s.id}] ${s.text}`).join('\n');
}

export function stripSentenceTags(text) {
    if (typeof text !== 'string') return '';
    return text.replace(SENTENCE_TAG_RE, '').trim();
}

export function parseSentenceIds(raw) {
    const out = new Set();
    const pushNum = n => {
        const num = Number(n);
        if (Number.isInteger(num) && num >= 1 && num <= 9999) out.add(num);
    };
    const parseToken = token => {
        if (typeof token === 'number') {
            pushNum(token);
            return;
        }
        if (typeof token !== 'string') return;
        const s = token.trim();
        if (!s) return;
        // Match ranges like "S1-S3", "[S1]-[S3]", "1-3", "1~3"
        const rangeRe = /\[?S?(\d+)\]?\s*[-~～]\s*\[?S?(\d+)\]?/gi;
        let matchedRange = false;
        for (const m of s.matchAll(rangeRe)) {
            matchedRange = true;
            const a = Number(m[1]);
            const b = Number(m[2]);
            if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= a && (b - a) <= 6) {
                for (let k = a; k <= b; k++) pushNum(k);
            } else {
                pushNum(a);
                pushNum(b);
            }
        }
        const stripped = matchedRange ? s.replace(rangeRe, ' ') : s;
        for (const m of stripped.matchAll(/\[?S?(\d+)\]?/gi)) {
            pushNum(m[1]);
        }
    };

    if (Array.isArray(raw)) {
        for (const item of raw) parseToken(item);
    } else {
        parseToken(raw);
    }
    return [...out].sort((a, b) => a - b);
}

function extractPureTagIds(text) {
    if (typeof text !== 'string') return [];
    const trimmed = text.trim();
    if (!trimmed || !PURE_SENTENCE_TAG_RE.test(trimmed)) return [];
    return parseSentenceIds(trimmed);
}

function textMatchesAnyTerm(text, terms) {
    if (!text || !terms?.length) return false;
    const lower = text.toLowerCase();
    for (const term of terms) {
        const clean = String(term || '').trim();
        if (clean.length < 2) continue;
        if (lower.includes(clean.toLowerCase())) return true;
    }
    return false;
}

/**
 * Resolve one or more sentence IDs back to an exact, contiguous literal
 * substring of sentenceIndex.original. Never spans huge unrelated gaps.
 */
export function resolveQuoteFromIds(sentenceIndex, rawIds, {
    preferTerms = [],
    maxSpanChars = 900,
    maxGapSentences = 2,
    maxSentences = 5
} = {}) {
    if (!sentenceIndex?.byId?.size) return '';
    const validIds = parseSentenceIds(rawIds).filter(id => sentenceIndex.byId.has(id));
    if (!validIds.length) return '';

    // Cluster nearby sentence IDs; never bridge distant unrelated paragraphs.
    const clusters = [];
    for (const id of validIds) {
        const lastCluster = clusters[clusters.length - 1];
        if (!lastCluster || (id - lastCluster[lastCluster.length - 1]) > (maxGapSentences + 1)) {
            clusters.push([id]);
        } else {
            lastCluster.push(id);
        }
    }

    const sliceCluster = cluster => {
        const bounded = cluster.slice(0, maxSentences);
        while (bounded.length > 1) {
            const first = sentenceIndex.byId.get(bounded[0]);
            const last = sentenceIndex.byId.get(bounded[bounded.length - 1]);
            if ((last.end - first.start) <= maxSpanChars) break;
            bounded.pop();
        }
        const first = sentenceIndex.byId.get(bounded[0]);
        const last = sentenceIndex.byId.get(bounded[bounded.length - 1]);
        return {
            ids: bounded,
            text: sentenceIndex.original.slice(first.start, last.end).trim()
        };
    };

    const slices = clusters.map(sliceCluster).filter(c => c.text);
    if (!slices.length) return '';

    if (preferTerms.length) {
        const matched = slices.filter(c => textMatchesAnyTerm(c.text, preferTerms));
        if (matched.length) {
            matched.sort((a, b) => b.ids.length - a.ids.length || a.ids[0] - b.ids[0]);
            return matched[0].text;
        }
    }
    slices.sort((a, b) => b.ids.length - a.ids.length || a.ids[0] - b.ids[0]);
    return slices[0].text;
}

function pickHydratedQuote(sentenceIndex, rawQuote, rawIds, preferTerms = []) {
    const pureTagIds = extractPureTagIds(rawQuote);
    const cleaned = pureTagIds.length ? '' : stripSentenceTags(typeof rawQuote === 'string' ? rawQuote : '');
    const mergedIds = rawIds != null ? rawIds : (pureTagIds.length ? pureTagIds : null);
    const fromIds = mergedIds != null
        ? resolveQuoteFromIds(sentenceIndex, mergedIds, { preferTerms })
        : '';

    if (fromIds) {
        if (!cleaned || !sentenceIndex.original.includes(cleaned)) return fromIds;
        if (fromIds.includes(cleaned)) return fromIds;
        if (cleaned.includes(fromIds)) return cleaned;
        if (preferTerms.length && textMatchesAnyTerm(fromIds, preferTerms) && !textMatchesAnyTerm(cleaned, preferTerms)) {
            return fromIds;
        }
        if (cleaned.length < 8) return fromIds;
        return cleaned;
    }
    return cleaned || (typeof rawQuote === 'string' ? rawQuote : '');
}

function rawRowQuoteIds(row, allowEvidence = false) {
    if (!row || typeof row !== 'object') return null;
    if (allowEvidence) {
        if (row.evidenceIds != null) return row.evidenceIds;
        if (row.evidenceId != null) return row.evidenceId;
    }
    if (row.quoteIds != null) return row.quoteIds;
    if (row.quoteId != null) return row.quoteId;
    if (row.sentenceIds != null) return row.sentenceIds;
    if (row.sentences != null) return row.sentences;
    if (row.s != null) return row.s;
    return null;
}

/**
 * Hydrate quoteIds/evidenceIds into exact literal prose substrings and strip
 * any accidental [S#] tag prefixes from extracted items. Fully backward
 * compatible when models emit literal quotes only.
 */
export function hydrateSentenceAnchors(item, sentenceIndex) {
    if (!item || typeof item !== 'object' || !sentenceIndex?.sentences?.length) return item;
    const out = { ...item };

    if (Array.isArray(item.facts)) {
        out.facts = item.facts.map(f => {
            if (!f || typeof f !== 'object') return f;
            const ids = rawRowQuoteIds(f, false);
            const nextQuote = pickHydratedQuote(sentenceIndex, f.quote, ids);
            const nextContent = typeof f.content === 'string' ? stripSentenceTags(f.content) : f.content;
            const cat = normalizeFactCategory(f.category);
            return {
                ...f,
                ...(nextContent !== undefined ? { content: nextContent } : {}),
                ...(nextQuote ? { quote: nextQuote } : {}),
                ...(cat ? { category: cat } : {})
            };
        });
    }

    const hydrateGrantRow = g => {
        if (!g || typeof g !== 'object') return g;
        const ids = rawRowQuoteIds(g, false);
        const preferTerms = [g.npcId, g.sourceNpc].filter(v => typeof v === 'string' && v.trim());
        const nextQuote = pickHydratedQuote(sentenceIndex, g.quote, ids, preferTerms);
        const nextDistorted = typeof g.distortedContent === 'string' ? stripSentenceTags(g.distortedContent) : g.distortedContent;
        const nextCue = typeof g.noticedCue === 'string' ? stripSentenceTags(g.noticedCue) : g.noticedCue;
        return {
            ...g,
            ...(nextQuote ? { quote: nextQuote } : {}),
            ...(nextDistorted !== undefined ? { distortedContent: nextDistorted } : {}),
            ...(nextCue !== undefined ? { noticedCue: nextCue } : {})
        };
    };

    if (Array.isArray(item.grants)) {
        out.grants = item.grants.map(hydrateGrantRow);
    }
    if (Array.isArray(item.personaGrants)) {
        out.personaGrants = item.personaGrants.map(hydrateGrantRow);
    }

    if (Array.isArray(item.memories)) {
        out.memories = item.memories.map(m => {
            if (!m || typeof m !== 'object') return m;
            const ids = rawRowQuoteIds(m, false);
            const preferTerms = [m.sourceNpc].filter(v => typeof v === 'string' && v.trim());
            const nextQuote = pickHydratedQuote(sentenceIndex, m.quote, ids, preferTerms);
            const nextContent = typeof m.content === 'string' ? stripSentenceTags(m.content) : m.content;
            const nextHeard = typeof m.heard === 'string' ? stripSentenceTags(m.heard) : m.heard;
            const nextCue = typeof m.noticedCue === 'string' ? stripSentenceTags(m.noticedCue) : m.noticedCue;
            return {
                ...m,
                ...(nextContent !== undefined ? { content: nextContent } : {}),
                ...(nextQuote ? { quote: nextQuote } : {}),
                ...(nextHeard !== undefined ? { heard: nextHeard } : {}),
                ...(nextCue !== undefined ? { noticedCue: nextCue } : {})
            };
        });
    }

    if (Array.isArray(item.profilePatches)) {
        out.profilePatches = item.profilePatches.map(p => {
            if (!p || typeof p !== 'object') return p;
            const ids = rawRowQuoteIds(p, false);
            const preferTerms = [p.npc, p.npcId, p.name].filter(v => typeof v === 'string' && v.trim());
            const nextQuote = pickHydratedQuote(sentenceIndex, p.quote, ids, preferTerms);
            return nextQuote ? { ...p, quote: nextQuote } : p;
        });
    } else if (item.profilePatches && typeof item.profilePatches === 'object') {
        const nextMap = {};
        for (const [k, p] of Object.entries(item.profilePatches)) {
            if (!p || typeof p !== 'object') { nextMap[k] = p; continue; }
            const ids = rawRowQuoteIds(p, false);
            const nextQuote = pickHydratedQuote(sentenceIndex, p.quote, ids, [k]);
            nextMap[k] = nextQuote ? { ...p, quote: nextQuote } : p;
        }
        out.profilePatches = nextMap;
    }

    if (Array.isArray(item.relations)) {
        out.relations = item.relations.map(r => {
            if (!r || typeof r !== 'object') return r;
            const ids = rawRowQuoteIds(r, true);
            const preferTerms = [r.from, r.to].filter(v => typeof v === 'string' && v.trim());
            const nextEv = pickHydratedQuote(sentenceIndex, r.evidence ?? r.quote, ids, preferTerms);
            return nextEv ? { ...r, evidence: nextEv } : r;
        });
    }

    if (Array.isArray(item.beliefs)) {
        out.beliefs = item.beliefs.map(b => {
            if (!b || typeof b !== 'object') return b;
            const ids = rawRowQuoteIds(b, true);
            const preferTerms = [b.npcId, b.targetNpcId].filter(v => typeof v === 'string' && v.trim());
            const nextEv = pickHydratedQuote(sentenceIndex, b.evidence ?? b.quote, ids, preferTerms);
            return nextEv ? { ...b, evidence: nextEv } : b;
        });
    }

    if (Array.isArray(item.commitments)) {
        out.commitments = item.commitments.map(c => {
            if (!c || typeof c !== 'object') return c;
            const ids = rawRowQuoteIds(c, false);
            const preferTerms = [...(Array.isArray(c.knowers) ? c.knowers : []), ...(Array.isArray(c.withNpcs) ? c.withNpcs : [])]
                .filter(v => typeof v === 'string' && v.trim());
            const nextQuote = pickHydratedQuote(sentenceIndex, c.quote, ids, preferTerms);
            return nextQuote ? { ...c, quote: nextQuote } : c;
        });
    }

    return out;
}

function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchSurfaceForm(text, form) {
    if (!text || !form || form.length < 2) return false;
    if (/^[a-z0-9_ -]+$/i.test(form)) {
        const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(form)}(?![a-z0-9_])`, 'i');
        return re.test(text);
    }
    return text.toLowerCase().includes(form.toLowerCase());
}

function splitSentenceDialogue(text) {
    const dialogues = [];
    const nonDialogue = String(text || '').replace(DIALOGUE_SPAN_RE, m => {
        dialogues.push(m);
        return ' ';
    });
    return { nonDialogue, dialogue: dialogues.join(' ') };
}

function detectProfileGender(npc) {
    const profile = npc?.profile;
    if (!profile || typeof profile !== 'object') return '';
    const joined = Object.values(profile).filter(v => typeof v === 'string').join(' ');
    if (!joined) return '';
    const female = /(?<![\p{L}其])她(?!们)|少女|女子(?![常衣寝服鞋袍衫裤])|女性|姑娘|师姐|师妹|姐姐|妹妹|小姐|夫人|公主|女王|魔女|妖女|圣女|仙子|女修|长裙/u.test(joined);
    const male = /(?<![\p{L}其无别])他(?![们人日处方乡辈])|少年|男子(?![常衣寝服鞋袍衫裤])|男性|公子|师兄|师弟|哥哥|弟弟|先生|少爷|皇子|王爷|男修|帮主|老祖宗/u.test(joined);
    if (female && !male) return '她';
    if (male && !female) return '他';
    return '';
}

function validCandidateName(name) {
    const clean = String(name || '').trim();
    if (clean.length < 2 || clean.length > 48) return false;
    if (/[<>{}\r\n]/.test(clean)) return false;
    if (isGenericTitleAlias(clean) || GROUP_TERMS.has(clean.toLowerCase())) return false;
    if (/^(?:旁白|系统|助手|主角|玩家|user|you|assistant|system|narrator)$/iu.test(clean)) return false;
    return true;
}

/**
 * 3-tier cold-start deterministic roster pre-scanner:
 *   Tier 1: Protagonist (name + aliases + 1st/2nd/3rd-person cues)
 *   Tier 2: Registered graph NPCs (+ unambiguous aliases, respecting future identity masks)
 *   Tier 3: Cold-start World Info / Lorebook character catalog + single-character card name
 *
 * Epistemic safety invariant:
 * - Only reports characters that LITERALLY appear in this source's own text.
 * - Never leaks unmentioned lorebook entries or future identity reveals into earlier floors.
 * - Strictly distinguishes narration appearances vs dialogue-only mentions.
 */
export function scanFloorRosterHints(sentenceIndex, {
    graph = null,
    floor = 0,
    personaName = '',
    knownNpcs = [],
    excludedNpcs = [],
    loreCatalog = null,
    cardCharName = '',
    isUserMessage = false
} = {}) {
    if (!sentenceIndex?.sentences?.length) return [];
    const originalLower = sentenceIndex.original.toLowerCase();

    const excluded = new Set();
    for (const name of excludedNpcs || []) {
        if (typeof name === 'string' && name.trim()) excluded.add(name.trim().toLowerCase());
    }
    if (graph?.excludedNpcs) {
        for (const [id, entry] of graph.excludedNpcs.entries()) {
            if (typeof id === 'string' && id.trim()) excluded.add(id.trim().toLowerCase());
            if (typeof entry?.name === 'string' && entry.name.trim()) excluded.add(entry.name.trim().toLowerCase());
        }
    }

    // Block future identity names not literally present in this floor's text.
    const blocked = new Set();
    if (typeof graph?.identityLinks === 'function') {
        const revealedHere = new Set();
        const atFloor = Number.isInteger(floor) ? floor : Infinity;
        for (const link of graph.identityLinks('', atFloor) || []) {
            if (link?.name) revealedHere.add(link.name);
            if (link?.mask) revealedHere.add(link.mask);
        }
        for (const link of graph.identityLinks('', Infinity) || []) {
            for (const name of [link?.mask, link?.name]) {
                if (!name) continue;
                if (!originalLower.includes(name.toLowerCase()) || !revealedHere.has(name)) {
                    if (!originalLower.includes(name.toLowerCase())) blocked.add(name.toLowerCase());
                }
            }
        }
    }

    const candidates = new Map(); // canonicalLower -> { name, isProtagonist, forms: Set<string>, tier }
    const upsert = (rawName, { isProtagonist = false, forms = [], tier = 2 } = {}) => {
        const clean = String(rawName || '').trim();
        if (!isProtagonist && !validCandidateName(clean)) return null;
        if (isProtagonist && clean.length < 1) return null;
        const key = clean.toLowerCase();
        if (!isProtagonist && (excluded.has(key) || blocked.has(key))) return null;
        let entry = candidates.get(key);
        if (!entry) {
            entry = { name: clean, isProtagonist, forms: new Set([clean]), tier };
            candidates.set(key, entry);
        } else {
            if (isProtagonist) entry.isProtagonist = true;
            if (tier > entry.tier) entry.tier = tier;
        }
        for (const rawForm of forms) {
            const f = String(rawForm || '').trim();
            if (!f || f.length < 2 || f.length > 48) continue;
            if (excluded.has(f.toLowerCase()) || blocked.has(f.toLowerCase())) continue;
            if (isGenericTitleAlias(f) || GROUP_TERMS.has(f.toLowerCase())) continue;
            if (graph?.isContextualAlias?.(f)) continue;
            entry.forms.add(f);
        }
        return entry;
    };

    // Tier 1: Protagonist
    const floorNum = Number.isInteger(floor) ? floor : 0;
    const protagId = graph?.personaIdAtFloor?.(floorNum) || graph?.activePersonaId || '';
    const protagNpc = protagId ? graph?.npcs?.get(protagId) : null;
    const canonicalProtag = String(personaName || protagNpc?.name || protagId || '').trim();
    const protagGender = detectProfileGender(protagNpc);
    if (canonicalProtag) {
        const pForms = [canonicalProtag, protagNpc?.name, ...(protagNpc?.aliases || [])].filter(Boolean);
        upsert(canonicalProtag, { isProtagonist: true, forms: pForms, tier: 4 });
    }

    // Tier 2: Registered Graph NPCs + explicit knownNpcs
    if (graph?.npcs) {
        for (const [id, npc] of graph.npcs.entries()) {
            if (graph.isNpcArchived?.(id) || id === protagId) continue;
            const display = String(npc?.name || id).trim();
            const safeAliases = (npc?.aliases || []).filter(al =>
                typeof al === 'string' && al.trim() &&
                (!graph.resolveNpcId || graph.resolveNpcId(al) === id)
            );
            upsert(display, { isProtagonist: false, forms: [id, display, ...safeAliases], tier: 3 });
        }
    }
    for (const rawKnown of knownNpcs || []) {
        const clean = String(rawKnown || '').trim();
        if (!clean || clean.toLowerCase() === canonicalProtag.toLowerCase()) continue;
        upsert(clean, { isProtagonist: false, forms: [clean], tier: 2 });
    }

    // Tier 3: Cold-start World Info character catalog + single-character card name
    if (loreCatalog) {
        const people = loreCatalog.people instanceof Set ? loreCatalog.people : [];
        for (const person of people) {
            if (!person || person.toLowerCase() === canonicalProtag.toLowerCase()) continue;
            upsert(person, { isProtagonist: false, forms: [person], tier: 1 });
        }
        if (loreCatalog.aliases instanceof Map) {
            for (const [alias, owner] of loreCatalog.aliases.entries()) {
                if (!owner || !alias) continue;
                const ownerLower = owner.toLowerCase();
                if (blocked.has(ownerLower) || excluded.has(ownerLower)) continue;
                const target = candidates.get(ownerLower) || upsert(owner, { isProtagonist: ownerLower === canonicalProtag.toLowerCase(), forms: [owner], tier: 1 });
                if (target && !isGenericTitleAlias(alias) && !GROUP_TERMS.has(alias.toLowerCase()) && !graph?.isContextualAlias?.(alias)) {
                    target.forms.add(alias);
                }
            }
        }
    }
    if (cardCharName && String(cardCharName).trim().toLowerCase() !== canonicalProtag.toLowerCase()) {
        upsert(cardCharName, { isProtagonist: false, forms: [cardCharName], tier: 1 });
    }

    // Add unambiguous 2-char Chinese given names (e.g., 洛玉衡 -> 玉衡) across the candidate pool.
    const allNames = [...candidates.values()].map(c => c.name);
    for (const cand of candidates.values()) {
        const n = cand.name;
        if (/^[\u4e00-\u9fff]{3}$/.test(n)) {
            const given = n.slice(1);
            const collides = allNames.some(other => other !== n && other.includes(given));
            if (!collides && !isGenericTitleAlias(given) && !GROUP_TERMS.has(given) && !graph?.isContextualAlias?.(given)) {
                cand.forms.add(given);
            }
        }
        const primary = n.split(/[·•・\s]+/)[0];
        if (primary && primary.length >= 2 && primary !== n && !isGenericTitleAlias(primary) && !graph?.isContextualAlias?.(primary)) {
            const collides = allNames.some(other => other !== n && other.toLowerCase().includes(primary.toLowerCase()));
            if (!collides) cand.forms.add(primary);
        }
    }

    // Pre-split each sentence into narration vs quoted dialogue once.
    const splitSentences = sentenceIndex.sentences.map(s => ({
        id: s.id,
        ...splitSentenceDialogue(s.text)
    }));

    const fullNonDialogue = splitSentences.map(s => s.nonDialogue).join('\n');
    const floorHasYou = /(?:你(?!们)|\byou\b)/iu.test(fullNonDialogue);
    const floorHasHe = /(?<![其无别])他(?![们人日处方乡辈])/u.test(fullNonDialogue);
    const floorHasShe = /(?<![其])她(?!们)/u.test(fullNonDialogue);

    const hits = [];
    let otherNarrationCount = 0;

    // First pass: literal name/alias hits for every candidate.
    for (const cand of candidates.values()) {
        const narrationIds = [];
        const dialogueIds = [];
        const forms = [...cand.forms];
        for (const s of splitSentences) {
            if (forms.some(f => matchSurfaceForm(s.nonDialogue, f))) {
                narrationIds.push(s.id);
            } else if (forms.some(f => matchSurfaceForm(s.dialogue, f))) {
                dialogueIds.push(s.id);
            }
        }
        if (!cand.isProtagonist && narrationIds.length > 0) otherNarrationCount++;
        if (narrationIds.length || dialogueIds.length || cand.isProtagonist) {
            hits.push({
                name: cand.name,
                isProtagonist: cand.isProtagonist,
                tier: cand.tier,
                narrationIds,
                dialogueIds,
                pronounIds: [],
                dialogueOnly: false
            });
        }
    }

    const cardExcludedOrTitle = Boolean(
        cardCharName && (
            excluded.has(cardCharName.toLowerCase()) ||
            /(?:模拟器|世界|物语|剧本|群像|故事|传记|合集|后宫|篇章|系统|助手|旁白|narrator|scenario|world|simulator)/iu.test(cardCharName) ||
            /[《》【】\[\]()（）/|]/u.test(cardCharName)
        )
    );
    const cardFirstPerson = Boolean(
        !isUserMessage && cardCharName && validCandidateName(cardCharName) && !cardExcludedOrTitle &&
        !matchSurfaceForm(fullNonDialogue, cardCharName) &&
        otherNarrationCount === 0 &&
        /(?:我(?!们)|\bI\b)/u.test(fullNonDialogue) && !floorHasYou
    );

    // Second pass: protagonist pronoun hints (1st/2nd/3rd person).
    const protagHit = hits.find(h => h.isProtagonist);
    if (protagHit) {
        const mixedGender2P = floorHasHe && floorHasShe && otherNarrationCount <= 1;
        for (const s of splitSentences) {
            if (protagHit.narrationIds.includes(s.id)) continue;
            const nd = s.nonDialogue;
            const has2nd = /(?:你(?!们)|\byou\b)/iu.test(nd);
            const has1st = !cardFirstPerson && (isUserMessage || !floorHasYou) && /(?:我(?!们)|\bI\b)/u.test(nd);
            const has3rd = (protagGender === '他' && /(?<![其无别])他(?![们人日处方乡辈])/u.test(nd)) ||
                (protagGender === '她' && /(?<![其])她(?!们)/u.test(nd)) ||
                (mixedGender2P && /(?:(?<![其无别])他(?![们人日处方乡辈])|(?<![其])她(?!们))/u.test(nd));
            if (has2nd || has1st || has3rd) {
                protagHit.pronounIds.push(s.id);
            }
        }
    }

    const activeHits = hits
        .filter(h => h.narrationIds.length || h.dialogueIds.length || h.pronounIds.length)
        .map(h => ({
            ...h,
            dialogueOnly: h.narrationIds.length === 0 && h.pronounIds.length === 0 && h.dialogueIds.length > 0
        }));

    activeHits.sort((a, b) => {
        if (a.isProtagonist !== b.isProtagonist) return a.isProtagonist ? -1 : 1;
        if (a.dialogueOnly !== b.dialogueOnly) return a.dialogueOnly ? 1 : -1;
        const aTotal = a.narrationIds.length + a.pronounIds.length;
        const bTotal = b.narrationIds.length + b.pronounIds.length;
        return bTotal - aTotal || b.tier - a.tier || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });

    return activeHits.slice(0, 16);
}

function formatIdList(ids, limit = 12) {
    const shown = ids.slice(0, limit).map(id => `S${id}`);
    return `[${shown.join(', ')}${ids.length > limit ? ', …' : ''}]`;
}

export function formatRosterHints(hits) {
    if (!Array.isArray(hits) || !hits.length) return '';
    const lines = ['本段原文已命中已知角色句号（仅供参考核对，新出场具名角色仍照常提取）：'];
    for (const h of hits) {
        const label = h.isProtagonist ? `${h.name}（主角）` : h.name;
        if (h.dialogueOnly) {
            lines.push(`- ${label}：仅在对白中被提及于 ${formatIdList(h.dialogueIds)}（勿仅凭提及判为在场或授知情）`);
            continue;
        }
        const parts = [];
        if (h.narrationIds.length) parts.push(`正文出现于 ${formatIdList(h.narrationIds)}`);
        if (h.pronounIds.length) parts.push(`人称指代出现于 ${formatIdList(h.pronounIds)}`);
        if (h.dialogueIds.length) parts.push(`对白提及于 ${formatIdList(h.dialogueIds)}`);
        lines.push(`- ${label}：${parts.join('，')}`);
    }
    return lines.join('\n');
}
