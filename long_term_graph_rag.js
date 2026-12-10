/**
 * Epistemic Hybrid GraphRAG 核心引擎
 * 解决多角色知情边界（Epistemic Boundary）与百楼级长期记忆（500+ Floors Long-Term Memory）
 */
import { floorStamp } from './backfill.js';
import {
    DEFAULT_RECALL_V2_OPTIONS,
    RECALL_V2_WEIGHTS,
    normalizeRecallV2Options,
    buildRecallQuerySignals,
    selectWithMMR,
    buildRecallStrengthIndex,
    computeRoleSalience,
    buildSelfNameSet,
    detectMentionedFactIds,
    buildNpcEpisodes,
    scoreNpcEpisodes,
    deriveSecondOrderAwareness
} from './recall_signals.js';

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

const SINGLE_CHAR_STOPWORDS = new Set([
    '的', '了', '把', '在', '是', '和', '与', '就', '都', '而', '及', '着', '过',
    '被', '给', '让', '向', '往', '从', '到', '于', '呢', '吗', '吧', '啊', '呀', '哦', '嘛'
]);

const ENGLISH_STOPWORDS = new Set([
    'the', 'a', 'an', 'in', 'on', 'at', 'to', 'of', 'for', 'is', 'are', 'was', 'were',
    'be', 'been', 'and', 'or', 'but', 'with', 'by', 'from', 'as', 'it', 'its', 'this',
    'that', 'has', 'have', 'had', 'not', 'no', 'do', 'does', 'did'
]);

const GROUP_TERMS = new Set(['众人', '大家', '全员', '所有人', '在场所有人', '*', 'all']);

const EDGE_PRIORITY = {
    ACTOR: 5,
    WITNESS: 4,
    INFERRED: 3,
    HEARSAY: 2,
    RUMOR_FALSE: 1
};

export function compileDictionary(extraDictTerms) {
    const root = {next:new Map()};
    for (const raw of extraDictTerms) {
        if (typeof raw !== 'string') continue;
        const term = raw.trim().toLowerCase();
        if (term.length < 2) continue;
        let node = root;
        for (let i=0;i<term.length;i++) {
            const c=term[i];
            if (!node.next.has(c)) node.next.set(c,{next:new Map()});
            node=node.next.get(c);
        }
        node.term=term;
    }
    return root;
}

export function words(text, dictionary) {
    const terms = new Set();
    if (typeof text !== 'string' || !text) return terms;
    const lower = text.toLowerCase();
    for (const part of wordSegmenter.segment(lower)) {
        if (!part.isWordLike) continue;
        const seg = part.segment;
        if (seg.length === 1 && SINGLE_CHAR_STOPWORDS.has(seg)) continue;
        if (ENGLISH_STOPWORDS.has(seg)) continue;
        terms.add(seg);
    }
    if (dictionary) {
        // One per-role trie per retrieval, not one sorted global dictionary
        // per fact. All overlapping exact dictionary matches are preserved.
        for (let i=0;i<lower.length;i++) {
            let node=dictionary;
            for(let j=i;j<lower.length;j++) {
                node=node.next.get(lower[j]);
                if(!node) break;
                if(node.term) terms.add(node.term);
            }
        }
    }
    return terms;
}

function abilityNames(values) {
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !v.trim())) {
        throw new Error('能力请填写为非空名称的数组');
    }
    return [...new Set(values.map(v => v.trim()))];
}

function normalizeFactAbilities(values) {
    if (values == null) return [];
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) {
        throw new Error('能力请填写为非空名称的数组');
    }
    return [...new Set(values.map(v => v.trim()).filter(Boolean))];
}

function escapeXmlCloseTags(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/<\/(epistemic_long_term_memory|private_memory)\b/gi, '&lt;/$1');
}

function splitBalancedSentences(text) {
    if (typeof text !== 'string' || !text) return [];
    const sentences = [];
    let current = '';
    let curlyDouble = 0;
    let curlySingle = 0;
    let corner = 0;
    let doubleCorner = 0;
    let straightDouble = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        current += ch;
        if (ch === '“') curlyDouble++;
        else if (ch === '”') curlyDouble = Math.max(0, curlyDouble - 1);
        else if (ch === '‘') curlySingle++;
        else if (ch === '’') curlySingle = Math.max(0, curlySingle - 1);
        else if (ch === '「') corner++;
        else if (ch === '」') corner = Math.max(0, corner - 1);
        else if (ch === '『') doubleCorner++;
        else if (ch === '』') doubleCorner = Math.max(0, doubleCorner - 1);
        else if (ch === '"') straightDouble = !straightDouble;

        const balanced = curlyDouble === 0 && curlySingle === 0 && corner === 0 && doubleCorner === 0 && !straightDouble;
        if (balanced && (ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?' || ch === '\n')) {
            sentences.push(current);
            current = '';
        }
    }
    if (current) sentences.push(current);
    return sentences;
}

export function isGenericFloorLabel(label) {
    if (typeof label !== 'string') return true;
    const trimmed = label.trim();
    if (!trimmed) return true;
    return /^(?:第\s*\d+\s*楼|floor\s*#?\s*\d+|楼层\s*#?\s*\d+|#\s*\d+)$/i.test(trimmed);
}

export function normalizeStoryTime(raw) {
    if (typeof raw !== 'string') return '';
    let s = raw.trim();
    while (/^(?:\[.*\]|\(.*\)|（.*）|【.*】)$/.test(s)) {
        s = s.slice(1, -1).trim();
    }
    s = s.replace(/\s+/g, ' ').trim().slice(0, 48).trim();
    return isGenericFloorLabel(s) ? '' : s;
}

export function extractTimeAnchorFromOpeningText(text) {
    if (typeof text !== 'string' || !text.trim()) return '';
    const stripped = text
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(style|script|thinking|think|thought|ta_plan|ta_graph_delta|graph_op|ta_status|ta_hub|ta_record|ta_choices|UpdateVariable|JSONPatch)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
    const clean = stripped.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
    const patterns = [
        /\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日(?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜|\d{1,2}:\d{2}))?/,
        /\d{4}-\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?/,
        /(?:\d{1,2}|[一二三四五六七八九十零]+)\s*月\s*(?:\d{1,2}|[一二三四五六七八九十零]+)\s*日(?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜|\d{1,2}:\d{2}))?/,
        /第\s*[一二三四五六七八九十百\d]+\s*天(?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜|初始|开场))?/,
        /(?:星期|周)[一二三四五六日天](?:\s*[·•]?\s*(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜))?/,
        /(?:民国|太初|元和|贞观|开元|永乐|康熙|乾隆|大唐|大宋|大明|大清)[一二三四五六七八九十百\d]*年(?:\s*[一二三四五六七八九十冬腊\d]+月)?/,
        /(?:凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚时分|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜)/
    ];
    for (const re of patterns) {
        const m = re.exec(clean);
        if (m) {
            const norm = normalizeStoryTime(m[0]);
            if (norm) return norm;
        }
    }
    return '';
}

function parseChineseNumeral(token) {
    if (typeof token !== 'string' || !token.trim()) return null;
    const s = token.trim();
    if (/^\d+$/.test(s)) return Number(s);
    const digits = { '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    const units = { '十': 10, '百': 100 };
    let total = 0;
    let current = 0;
    let seen = false;
    for (const ch of s) {
        if (ch in digits) {
            current = digits[ch];
            seen = true;
        } else if (ch in units) {
            const u = units[ch];
            total += (current || (u === 10 && !seen ? 1 : 1)) * u;
            current = 0;
            seen = true;
        } else {
            return null;
        }
    }
    return seen ? total + current : null;
}

function parseTimePeriodRank(label) {
    if (typeof label !== 'string' || !label) return null;
    const hm = /\b(\d{1,2}):(\d{2})\b/.exec(label);
    if (hm) {
        const h = Number(hm[1]);
        const m = Number(hm[2]);
        if (h >= 0 && h <= 23 && m >= 0 && m <= 59) return h * 60 + m;
    }
    const table = [
        [/凌晨|午夜/, 120],
        [/清晨|早晨|早上|拂晓/, 390],
        [/上午/, 570],
        [/正午|中午/, 720],
        [/午后|下午/, 900],
        [/傍晚|黄昏/, 1080],
        [/晚上|夜晚|夜里|入夜|雨夜/, 1230],
        [/深夜/, 1380]
    ];
    for (const [re, rank] of table) {
        if (re.test(label)) return rank;
    }
    return null;
}

function makeValidatedUtcDays(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const ms = Date.UTC(year, month - 1, day);
    const dt = new Date(ms);
    if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
    return Math.floor(ms / 86400000);
}

export function parseStoryDayKey(label, refYear = null) {
    if (typeof label !== 'string' || !label.trim()) return null;
    const text = label.trim();
    const periodRank = parseTimePeriodRank(text);

    const dayMatch = /第\s*(\d+|[一二三四五六七八九十百两]+)\s*[天日]/.exec(text) || /\bDay\s*(\d+)\b/i.exec(text);
    if (dayMatch) {
        const dayNum = parseChineseNumeral(dayMatch[1]);
        if (Number.isInteger(dayNum) && dayNum >= 0) {
            return { kind: 'day', day: dayNum, periodRank };
        }
    }

    const fullDateMatch = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text)
        || /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(text);
    if (fullDateMatch) {
        const year = Number(fullDateMatch[1]);
        const month = Number(fullDateMatch[2]);
        const day = Number(fullDateMatch[3]);
        const epochDays = makeValidatedUtcDays(year, month, day);
        if (epochDays !== null) {
            return { kind: 'gregorian', year, month, day, epochDays, periodRank };
        }
        return null;
    }

    const mdMatch = /(\d{1,2}|[一二三四五六七八九十]+)\s*月\s*(\d{1,2}|[一二三四五六七八九十]+)\s*日/.exec(text);
    if (mdMatch) {
        const month = parseChineseNumeral(mdMatch[1]);
        const day = parseChineseNumeral(mdMatch[2]);
        const year = Number.isInteger(refYear) ? refYear : 2001;
        const epochDays = makeValidatedUtcDays(year, month, day);
        if (epochDays !== null) {
            return { kind: 'monthday', year, month, day, epochDays, periodRank };
        }
        return null;
    }

    return null;
}

export function formatRelativeTimeOffset(factTime, currentTime, { factFloor = null, currentFloor = null } = {}) {
    const cur = parseStoryDayKey(currentTime);
    if (!cur) return '';
    const fact = parseStoryDayKey(factTime, cur.kind === 'gregorian' ? cur.year : null);
    if (!fact) return '';

    let diff = null;
    if (cur.kind === 'day' && fact.kind === 'day') {
        diff = cur.day - fact.day;
    } else if ((cur.kind === 'gregorian' || cur.kind === 'monthday') && (fact.kind === 'gregorian' || fact.kind === 'monthday')) {
        let curEpoch = cur.epochDays;
        let factEpoch = fact.epochDays;
        if (cur.kind === 'monthday' && fact.kind === 'gregorian') {
            curEpoch = makeValidatedUtcDays(fact.year, cur.month, cur.day) ?? curEpoch;
            const rawDiff = curEpoch - factEpoch;
            if (rawDiff < -180) {
                curEpoch = makeValidatedUtcDays(fact.year + 1, cur.month, cur.day) ?? curEpoch;
            } else if (rawDiff > 180) {
                curEpoch = makeValidatedUtcDays(fact.year - 1, cur.month, cur.day) ?? curEpoch;
            }
        } else if (fact.kind === 'monthday') {
            const rawDiff = curEpoch - factEpoch;
            if (rawDiff < -180) {
                const prevEpoch = makeValidatedUtcDays(cur.year - 1, fact.month, fact.day);
                if (prevEpoch !== null) factEpoch = prevEpoch;
            } else if (rawDiff > 180) {
                const nextEpoch = makeValidatedUtcDays(cur.year + 1, fact.month, fact.day);
                if (nextEpoch !== null) factEpoch = nextEpoch;
            }
        }
        diff = curEpoch - factEpoch;
    } else {
        return '';
    }

    if (diff === 0) {
        if (fact.periodRank !== null && cur.periodRank !== null) {
            if (fact.periodRank < cur.periodRank) return '今天稍早';
            if (fact.periodRank > cur.periodRank) return '今天稍后';
            return '今天';
        }
        if (Number.isInteger(factFloor) && Number.isInteger(currentFloor) && factFloor < currentFloor) {
            return '今天稍早';
        }
        return '今天';
    }
    if (diff === 1) return '昨天';
    if (diff === 2) return '前天';
    if (diff >= 3) return `${diff}天前`;
    if (diff === -1) return '明天';
    if (diff === -2) return '后天';
    return `${Math.abs(diff)}天后`;
}

export function compareFactsChronologically(a, b) {
    const aFact = a?.fact || a || {};
    const bFact = b?.fact || b || {};
    const aEdge = a?.edge || a || {};
    const bEdge = b?.edge || b || {};

    const msgA = Number.isFinite(aFact.messageId) ? aFact.messageId : (Number.isFinite(aEdge.learnedAtMsg) ? aEdge.learnedAtMsg : 0);
    const msgB = Number.isFinite(bFact.messageId) ? bFact.messageId : (Number.isFinite(bEdge.learnedAtMsg) ? bEdge.learnedAtMsg : 0);
    if (msgA !== msgB) return msgA - msgB;

    const orderA = Number.isFinite(aFact.orderIndex) ? aFact.orderIndex : 0;
    const orderB = Number.isFinite(bFact.orderIndex) ? bFact.orderIndex : 0;
    if (orderA !== orderB) return orderA - orderB;

    const learnedA = Number.isFinite(aEdge.learnedAtMsg) ? aEdge.learnedAtMsg : msgA;
    const learnedB = Number.isFinite(bEdge.learnedAtMsg) ? bEdge.learnedAtMsg : msgB;
    if (learnedA !== learnedB) return learnedA - learnedB;

    return String(aFact.id ?? aFact.factId ?? '').localeCompare(String(bFact.id ?? bFact.factId ?? ''));
}

export function formatChronologicalLabel(fact, edge, currentStoryTime = '', currentFloor = null) {
    const msgId = Number.isInteger(fact?.messageId)
        ? fact.messageId
        : (Number.isInteger(edge?.learnedAtMsg) ? edge.learnedAtMsg : null);
    const learnedAt = Number.isInteger(edge?.learnedAtMsg) ? edge.learnedAtMsg : null;
    const floorLabel = msgId !== null ? `第${msgId}楼` : '';
    const rawTs = typeof fact?.timestamp === 'string' ? fact.timestamp.trim() : '';
    const rel = currentStoryTime
        ? formatRelativeTimeOffset(rawTs, currentStoryTime, { factFloor: msgId, currentFloor })
        : '';

    if (learnedAt !== null && msgId !== null && learnedAt > msgId) {
        const delayedLabel = `第${msgId}楼事件·第${learnedAt}楼获知`;
        if (rawTs && rawTs !== floorLabel && rawTs !== `第${learnedAt}楼获知`) {
            return rel ? `${delayedLabel}（${rel}，${rawTs}）` : `${delayedLabel} (${rawTs})`;
        }
        return delayedLabel;
    }

    if (rawTs) {
        if (floorLabel && !rawTs.includes(floorLabel) && !/^第\d+楼/.test(rawTs)) {
            return rel ? `${floorLabel} · ${rel}（${rawTs}）` : `${floorLabel} · ${rawTs}`;
        }
        return rel && !rawTs.includes(rel) ? `${rel}（${rawTs}）` : rawTs;
    }
    return floorLabel || '未知时间';
}

function normalizeNarrativeFields(f) {
    const out = {};
    const n = f.narrative;
    if (n && typeof n.key === 'string' && n.key.trim() && ['open', 'resolved'].includes(n.status)) {
        out.narrative = { key: n.key.trim().slice(0, 120), status: n.status, importance: Math.max(1, Math.min(3, Number(n.importance) || 1)) };
    }
    const s = f.state;
    if (s && ['entity', 'field', 'value'].every(k => typeof s[k] === 'string' && s[k].trim())) {
        out.state = { entity: s.entity.trim().slice(0, 120), field: s.field.trim().slice(0, 120), value: s.value.trim().slice(0, 500) };
    }
    return out;
}

export class LongTermEpistemicGraph {
    normalizeStoryTime(raw) {
        return normalizeStoryTime(raw);
    }

    constructor(embeddingService) {
        this.embedder = embeddingService;
        this.excludedNpcs = new Map(); // author exclusions, persisted per chat
        this.npcs = new Map();             // npcId -> { id, name, aliases, abilities? }
        this.entities = new Map();         // entityName -> Set<factId>
        this.factsByFloor = new Map();     // floorIndex -> Set<factId>
        this.events = new Map();           // eventId -> { id, messageId, timestamp, location, participants, summary, floorStamp, userMsgPresent, backfill? }
        this.facts = new Map();            // factId -> { id, shortId, eventId, messageId, timestamp, content, anchor, entities[], keywords[], supersededBy, supersedesFactId, isSecret, subtle, inferenceTarget, requiresAbilities, embedding, embeddingSpace }
        this.knowledgeEdges = new Map();   // npcId -> Map<factId, { factId, sourceType, sourceNpc, learnedAtMsg, confidence, distortedContent, distortedEmbedding?, distortedEmbeddingSpace?, conflictRumor?, basisFactIds?, noticedCue? }>
        this.messagePresence = new Map();  // messageId -> Set<npcId>
        this.coveredFloors = new Map();    // source floor -> verified archive stamp
        this.factSeq = 0;                  // 单调递增短编号序列
        this.swipeBranches = new Map();    // Map<floorIndex, Map<swipeId, Snapshot>> (最多保留最近 3 个楼层)
        this.recallLog = new Map();        // Map<floorIndex, Map<npcId, Set<factId>>> (按楼层索引的记忆提及记录)
        this.graphVersion = 0;             // 图谱变更版本号（用于派生事件段缓存失效）
        this._episodeCache = new Map();    // npcId -> { cacheKey, episodes }
        this.timeAnchor = null;            // { baseLabel, baseFloor, currentLabel, currentFloor, autoCreated }
    }

    /**
     * 阶段 2 - ③ 记录某楼层落定时，某角色实际引用/讲述过的可见事实（仅针对已存在且 <= floor 的认知边）
     */
    recordRecallUsage(floor, npcId, factIds = []) {
        if (!Number.isInteger(floor) || floor < 0 || !Array.isArray(factIds) || !factIds.length) return 0;
        const resolvedNpc = this.resolveNpcId(npcId);
        if (!resolvedNpc) return 0;
        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        if (!npcEdges || npcEdges.size === 0) return 0;

        let added = 0;
        for (const rawId of factIds) {
            const fact = this.resolveFactRef(rawId);
            const fId = fact?.id ?? rawId;
            if (!fId || !this.facts.has(fId)) continue;
            const edge = npcEdges.get(fId);
            if (!edge) continue;
            const learnedAt = Number.isFinite(edge.learnedAtMsg) ? edge.learnedAtMsg : (fact?.messageId ?? 0);
            if (learnedAt > floor) continue;
            if (!this.recallLog.has(floor)) this.recallLog.set(floor, new Map());
            const floorMap = this.recallLog.get(floor);
            if (!floorMap.has(resolvedNpc)) floorMap.set(resolvedNpc, new Set());
            const set = floorMap.get(resolvedNpc);
            if (!set.has(fId)) {
                set.add(fId);
                added++;
            }
        }
        if (added > 0) this.graphVersion++;
        return added;
    }

    /**
     * 从 recallLog 及换页快照中清理失效的 factId / npcId / (npcId, factId) 引用。
     * Codex #6 & #7 修复：
     * - 支持按 removedPairs (Map<npcId, Set<factId>>) 精确清理被回滚的认知边对应的历史提及；
     * - 清理换页快照时，保留属于该快照自身保存的 facts/edges 的提及记录，防止 switchSwipeBranch 保存后被紧随的 rollbackFloor 误删。
     */
    pruneRecallLog({ factIds = null, npcPredicate = null, removedPairs = null } = {}) {
        const pruneFloorMap = (floorMap) => {
            if (!floorMap) return;
            for (const [npcId, set] of [...floorMap.entries()]) {
                if (npcPredicate && npcPredicate(npcId)) {
                    floorMap.delete(npcId);
                    continue;
                }
                if (factIds && factIds.size > 0) {
                    for (const fId of factIds) set.delete(fId);
                }
                const pairSet = removedPairs?.get(npcId);
                if (pairSet && pairSet.size > 0) {
                    for (const fId of pairSet) set.delete(fId);
                }
                if (set.size === 0) floorMap.delete(npcId);
            }
        };
        for (const [floor, floorMap] of [...this.recallLog.entries()]) {
            pruneFloorMap(floorMap);
            if (floorMap.size === 0) this.recallLog.delete(floor);
        }
        for (const branches of this.swipeBranches.values()) {
            for (const snap of branches.values()) {
                if (!Array.isArray(snap.recallLog)) continue;
                const snapOwnedFacts = new Set((snap.facts || []).map(([fid]) => fid));
                const snapOwnedEdges = new Set((snap.edges || []).map(([nid, fid]) => `${nid}\u0000${fid}`));
                snap.recallLog = snap.recallLog
                    .filter(([npcId]) => !(npcPredicate && npcPredicate(npcId)))
                    .map(([npcId, ids]) => {
                        const pairSet = removedPairs?.get(npcId);
                        const filtered = ids.filter(id => {
                            if (factIds?.has(id) && !snapOwnedFacts.has(id)) return false;
                            if (pairSet?.has(id) && !snapOwnedEdges.has(`${npcId}\u0000${id}`)) return false;
                            return true;
                        });
                        return [npcId, filtered];
                    })
                    .filter(([, ids]) => ids.length > 0);
            }
        }
    }

    detectMentionedFactIds(replyText, injectedFacts = []) {
        const allNpcNames = new Set();
        for (const [id, npc] of this.npcs) {
            if (typeof id === 'string' && id.trim()) allNpcNames.add(id.trim().toLowerCase());
            if (typeof npc?.name === 'string' && npc.name.trim()) allNpcNames.add(npc.name.trim().toLowerCase());
            if (Array.isArray(npc?.aliases)) {
                for (const a of npc.aliases) {
                    if (typeof a === 'string' && a.trim()) allNpcNames.add(a.trim().toLowerCase());
                }
            }
        }
        return detectMentionedFactIds(replyText, injectedFacts, words, allNpcNames);
    }

    nextShortId() {
        return 'f' + (++this.factSeq);
    }

    resolveNpcId(nameOrAlias) {
        if (typeof nameOrAlias !== 'string') return nameOrAlias;
        const trimmed = nameOrAlias.trim();
        if (!trimmed) return trimmed;
        if (this.npcs.has(trimmed)) return trimmed;
        for (const npc of this.npcs.values()) {
            if (npc.name === trimmed || (Array.isArray(npc.aliases) && npc.aliases.includes(trimmed))) {
                return npc.id;
            }
        }
        const lower = trimmed.toLowerCase();
        for (const npc of this.npcs.values()) {
            if (npc.id.toLowerCase() === lower || npc.name?.toLowerCase() === lower ||
                (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower))) {
                return npc.id;
            }
        }
        return trimmed;
    }

    resolveFactRef(ref) {
        if (typeof ref !== 'string' || !ref.trim()) return null;
        const key = ref.trim();
        if (this.facts.has(key)) return this.facts.get(key);
        for (const fact of this.facts.values()) {
            if (fact.shortId === key) return fact;
        }
        return null;
    }

    expandParticipants(participants, sceneFallback = null) {
        if (!Array.isArray(participants)) return [];
        const result = new Set();
        const fallbackList = Array.isArray(sceneFallback) || sceneFallback instanceof Set
            ? [...sceneFallback]
            : [...this.npcs.keys()];
        for (const raw of participants) {
            if (typeof raw !== 'string' || !raw.trim()) continue;
            const trimmed = raw.trim();
            if (GROUP_TERMS.has(trimmed.toLowerCase())) {
                for (const id of fallbackList) {
                    const resolved = this.resolveNpcId(id);
                    if (resolved) result.add(resolved);
                }
            } else {
                result.add(this.resolveNpcId(trimmed));
            }
        }
        return [...result];
    }

    findExcludedNpc(name) {
        const key = typeof name === 'string' ? name.trim().toLowerCase() : '';
        if (!key) return null;
        return [...this.excludedNpcs.values()].find(n => [n.id,n.name,...(n.aliases||[])].some(v => typeof v === 'string' && v.trim().toLowerCase() === key)) || null;
    }

    excludeNpcRecord(record) {
        if (!record || typeof record.id !== 'string' || !record.id.trim()) return false;
        const id = record.id.trim();
        const idLower = id.toLowerCase();
        // 第三轮#8: 收集其他已登记角色的主 ID、展示名与活跃别名，防止删除角色 A 时因其重叠别名误删或封锁角色 B
        const otherProtectedKeys = new Set();
        for (const [otherId, otherNpc] of this.npcs) {
            if (otherId === id || otherId.trim().toLowerCase() === idLower) continue;
            otherProtectedKeys.add(otherId.trim().toLowerCase());
            if (typeof otherNpc?.name === 'string' && otherNpc.name.trim()) {
                otherProtectedKeys.add(otherNpc.name.trim().toLowerCase());
            }
            if (Array.isArray(otherNpc?.aliases)) {
                for (const alias of otherNpc.aliases) {
                    if (typeof alias === 'string' && alias.trim()) {
                        otherProtectedKeys.add(alias.trim().toLowerCase());
                    }
                }
            }
        }
        const rawName = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : id;
        const cleanName = otherProtectedKeys.has(rawName.toLowerCase()) ? id : rawName;
        const cleanAliases = Array.isArray(record.aliases)
            ? [...new Set(record.aliases.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()))]
                .filter(a => !otherProtectedKeys.has(a.toLowerCase()))
            : [];
        const clean = { id, name: cleanName, aliases: cleanAliases };
        this.excludedNpcs.set(id, clean);
        // Keep objective facts, historical presence and other people's testimony intact.
        // Scope purge strictly to the selected character record.
        const targetKeys = new Set([idLower, cleanName.toLowerCase(), ...cleanAliases.map(a => a.toLowerCase())]);
        const isSelectedNpc = (npcId, npcObj = null) => {
            const key = typeof npcId === 'string' ? npcId.trim().toLowerCase() : '';
            if (!key) return false;
            if (key === idLower) return true;
            if (otherProtectedKeys.has(key)) return false;
            if (npcObj?.name && otherProtectedKeys.has(String(npcObj.name).trim().toLowerCase())) return false;
            return targetKeys.has(key);
        };
        for (const [npcId, npc] of [...this.npcs.entries()]) {
            if (isSelectedNpc(npcId, npc)) {
                this.npcs.delete(npcId);
                this.knowledgeEdges.delete(npcId);
            }
        }
        for (const npcId of [...this.knowledgeEdges.keys()]) {
            if (isSelectedNpc(npcId, null)) this.knowledgeEdges.delete(npcId);
        }
        for (const branches of this.swipeBranches.values()) {
            for (const snap of branches.values()) {
                snap.edges = snap.edges.filter(([npcId]) => !isSelectedNpc(npcId, null));
            }
        }
        this.pruneRecallLog({ npcPredicate: (npcId) => isSelectedNpc(npcId, null) });
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return true;
    }

    removeNpc(npcId) {
        const id = this.resolveNpcId(npcId), npc = this.npcs.get(id);
        if (!npc) return false;
        return this.excludeNpcRecord(npc);
    }

    addTrackedNpc(name) {
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 120 || GROUP_TERMS.has(name.trim().toLowerCase())) throw Error('请输入明确的角色名称（1–120 字符）');
        const excluded = this.findExcludedNpc(name);
        if (excluded) {
            this.excludedNpcs.delete(excluded.id);
            return this.registerNpc(excluded.id,excluded.name,excluded.aliases);
        }
        return this.registerNpc(name.trim());
    }

    registerNpc(npcId, name = npcId, aliases = []) {
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved !== 'string' || !resolved || this.findExcludedNpc(npcId) || this.findExcludedNpc(resolved)) return null;
        const cleanAliases = Array.isArray(aliases)
            ? [...new Set(aliases.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim()))]
            : [];
        if (!this.npcs.has(resolved)) {
            this.npcs.set(resolved, { id: resolved, name: name || resolved, aliases: cleanAliases });
            this.knowledgeEdges.set(resolved, new Map());
        } else {
            const npc = this.npcs.get(resolved);
            if (name && name !== resolved) npc.name = name;
            if (cleanAliases.length) {
                npc.aliases = [...new Set([...(npc.aliases || []), ...cleanAliases])];
            }
        }
        return resolved;
    }

    ensureNpc(npcId, name = npcId, aliases = []) {
        return this.registerNpc(npcId, name, aliases);
    }

    setAbilities(npcId, values) {
        const abilities = abilityNames(values);
        const resolved = this.ensureNpc(npcId);
        if (resolved) this.npcs.get(resolved).abilities = abilities;
    }

    perspectiveFor(npcId) {
        const resolved = this.resolveNpcId(npcId);
        const abilities = this.npcs.get(resolved)?.abilities || [];
        return [
            `[HARO CHARACTER KNOWLEDGE · 视角边界]`,
            `当前发言角色：${resolved}。已登记的专长：${abilities.join('、') || '暂无'}。`,
            '为人物连续性（ta_rule_character_continuity）提供本角色的已知事实边界：从本人的位置、感官、注意方向和实际接触过的信息描写。日常观察、自身公开背景与常识推断照常；细微信号需要当时确实能察觉的具体机会，专业解读还需要相应专长。',
            '角色卡、世界书或全局归档中关于他人未公开的私事不能充当本人证据；若全局概要与 [HARO CHARACTER KNOWLEDGE] 冲突，一律以本角色所知为准。仅作内部认知边界约束，严禁在故事正文中机械解释为何知情或不知情。'
        ].join('\n');
    }

    isEventSourceDeleted(ev) {
        return Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted);
    }

    isFactSourceDeleted(fact) {
        if (!fact) return false;
        return this.isEventSourceDeleted(this.events.get(fact.eventId));
    }

    /**
     * 查询某楼层对指定角色的受限/可见信息（供出站三红附属块收口与楼层徽标使用，O(本楼事实数)）。
     */
    getFloorVisibilityForNpc(floor, npcId) {
        const resolved = this.resolveNpcId(npcId);
        const edges = this.knowledgeEdges.get(resolved);
        const present = this.messagePresence.get(floor);
        const isAbsent = Boolean(present?.size && !present.has(resolved));
        const isSoloOwnFloor = Boolean(present && present.size === 1 && present.has(resolved));
        let isRestricted = false;
        const visibleLines = [];
        const floorFactIds = this.factsByFloor?.get(floor);
        if (floorFactIds && floorFactIds.size) {
            for (const fid of floorFactIds) {
                const fact = this.facts.get(fid);
                if (!fact || fact.messageId !== floor) continue;
                if (this.events.get(fact.eventId)?.npcRepair) continue;
                if (this.isFactSourceDeleted(fact)) continue;
                const edge = edges?.get(fact.id);
                const sensitive = Boolean(fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget || edge?.distortedContent);
                if (!edge || edge.learnedAtMsg > floor || edge.distortedContent || !['ACTOR', 'WITNESS'].includes(edge.sourceType)) {
                    if (sensitive || !edge) isRestricted = true;
                }
                if (edge && edge.learnedAtMsg <= floor) {
                    const source = { INFERRED: '推测', HEARSAY: '听说', RUMOR_FALSE: '传闻' }[edge.sourceType] || '当时所见所做';
                    visibleLines.push(`${source}：${edge.distortedContent || fact.content}`);
                }
            }
        }
        const npc = this.npcs.get(resolved);
        const npcNames = npc ? [npc.id, npc.name, ...(npc.aliases || [])].filter(Boolean) : [resolved].filter(Boolean);
        return { resolvedNpc: resolved, npcNames, isAbsent, isRestricted, isSoloOwnFloor, visibleLines };
    }

    /**
     * D5 / #10：三红某大总结批次因删楼失效后，保留已转换记忆记录供面板审计并标记 sourceDeleted（停用召回/注入），
     * 同时释放恢复楼层的覆盖标记、清理失效事实的 recallLog 并失效事件段缓存。
     */
    markTransamBatchInvalidated(batchId, restoredFloors = []) {
        let markedEvents = 0;
        const invalidatedEventIds = new Set();
        const needle = batchId ? JSON.stringify(String(batchId)) : '';
        const restoredSet = new Set((Array.isArray(restoredFloors) ? restoredFloors : []).filter(Number.isInteger));
        const hasOverlap = (refs) => restoredSet.size > 0 && Array.isArray(refs) && refs.some(([f]) => restoredSet.has(f));
        for (const ev of this.events.values()) {
            if (ev.backfill) {
                const hitBatch = (batchId && (
                    ev.backfill.batch === batchId ||
                    (Array.isArray(ev.backfill.contributingBatches) && ev.backfill.contributingBatches.includes(batchId)) ||
                    (needle && String(ev.id).includes(needle))
                )) || hasOverlap(ev.backfill.refs);
                if (hitBatch) {
                    ev.backfill.sourceDeleted = true;
                    invalidatedEventIds.add(ev.id);
                    markedEvents++;
                }
            }
            if (ev.npcRepair?.sourceKind === 'summary') {
                const hitRepair = (batchId && (
                    (Array.isArray(ev.npcRepair.contributingBatches) && ev.npcRepair.contributingBatches.includes(batchId)) ||
                    (needle && String(ev.npcRepair.sourceKey || '').includes(needle))
                )) || hasOverlap(ev.npcRepair.refs);
                if (hitRepair) {
                    ev.npcRepair.sourceDeleted = true;
                    invalidatedEventIds.add(ev.id);
                    markedEvents++;
                }
            }
        }
        if (invalidatedEventIds.size > 0) {
            const invalidatedFactIds = new Set();
            for (const fact of this.facts.values()) {
                if (invalidatedEventIds.has(fact.eventId)) invalidatedFactIds.add(fact.id);
            }
            if (invalidatedFactIds.size > 0) {
                this.pruneRecallLog({ factIds: invalidatedFactIds });
            }
        }
        let releasedCoverage = 0;
        for (const f of restoredSet) {
            if (this.coveredFloors.delete(f)) releasedCoverage++;
        }
        if (markedEvents > 0 || releasedCoverage > 0) {
            this.graphVersion++;
            this._episodeCache?.clear?.();
        }
        return { markedEvents, releasedCoverage };
    }

    /**
     * 录入客观事件与拆解后的原子事实切片（原子预校验 + 批量向量化）
     */
    async ingestEvent({ event, facts = [], epistemicGrants = [] }, options = {}) {
        const validFacts = [];
        for (const f of facts) {
            if (!f || typeof f.id !== 'string' || !f.id.trim() || typeof f.content !== 'string' || !f.content.trim()) {
                console.warn('[EpistemicGraph] 跳过畸形事实（缺少非空 id 或 content）:', f);
                continue;
            }
            const reqAbilities = normalizeFactAbilities(f.requiresAbilities);
            validFacts.push({ raw: f, reqAbilities });
        }

        const embedderActive = Boolean(this.embedder && this.embedder.enabled !== false && !options.skipEmbedding);
        const pendingTexts = [];
        const pendingIndices = [];
        if (embedderActive) {
            for (let i = 0; i < validFacts.length; i++) {
                if (!validFacts[i].raw.embedding) {
                    pendingTexts.push(validFacts[i].raw.content);
                    pendingIndices.push(i);
                }
            }
        }

        const computedVectors = new Map();
        if (pendingTexts.length > 0) {
            if (typeof this.embedder.embedTexts === 'function') {
                const vecs = await this.embedder.embedTexts(pendingTexts);
                for (let j = 0; j < pendingIndices.length; j++) {
                    computedVectors.set(pendingIndices[j], vecs?.[j] || null);
                }
            } else if (typeof this.embedder.embedText === 'function') {
                for (let j = 0; j < pendingIndices.length; j++) {
                    const vec = await this.embedder.embedText(pendingTexts[j]);
                    computedVectors.set(pendingIndices[j], vec || null);
                }
            }
        }

        const expandedParticipants = Array.isArray(event.participants)
            ? this.expandParticipants(event.participants)
            : event.participants;

        const coveredPairFloors = Array.isArray(event.coveredPairFloors)
            ? [...new Set(event.coveredPairFloors.filter(idx => Number.isInteger(idx) && idx >= 0))].sort((a, b) => a - b)
            : null;
        const eventRecord = {
            ...event,
            participants: expandedParticipants,
            floorStamp: event.floorStamp ?? null,
            userMsgPresent: Array.isArray(event.userMsgPresent)
                ? this.expandParticipants(event.userMsgPresent, expandedParticipants)
                : null,
            ...(coveredPairFloors ? { coveredPairFloors } : {})
        };

        const explicitTracking = Array.isArray(event.trackedNpcs);
        const tracked = explicitTracking ? new Set(event.trackedNpcs.filter(n=>typeof n==='string'&&n.trim()&&!GROUP_TERMS.has(n.trim().toLowerCase())).map(n=>this.resolveNpcId(n))) : null;
        if (tracked) {
            eventRecord.trackedNpcs = [...tracked];
            for (const id of tracked) this.ensureNpc(id);
        }
        this.events.set(eventRecord.id, eventRecord);
        if (typeof eventRecord.messageId === 'number' && Array.isArray(eventRecord.participants)) {
            if (!eventRecord.backfill && !eventRecord.npcRepair) {
                this.messagePresence.set(eventRecord.messageId, new Set(eventRecord.participants));
            }
            for (const p of eventRecord.participants) {
                if (!explicitTracking || tracked.has(p) || this.npcs.has(p)) this.ensureNpc(p);
            }
        }

        for (let i = 0; i < validFacts.length; i++) {
            const { raw: f, reqAbilities } = validFacts[i];
            const embeddingSpace = f.embedding ? (f.embeddingSpace ?? null) : (this.embedder?.spaceId ?? null);
            const rawVec = f.embedding || computedVectors.get(i) || null;
            const vec = rawVec ? new Float32Array(rawVec) : null;

            let shortId = typeof f.shortId === 'string' && /^f\d+$/.test(f.shortId)
                ? f.shortId
                : (/^f\d+$/.test(f.id) ? f.id : this.nextShortId());
            const numMatch = /^f(\d+)$/.exec(shortId);
            if (numMatch) {
                const n = Number(numMatch[1]);
                if (n > this.factSeq) this.factSeq = n;
            }

            const supersedesFactId = f.supersedesFactId
                ? (this.resolveFactRef(f.supersedesFactId)?.id || f.supersedesFactId)
                : null;

            const factRecord = {
                id: f.id,
                shortId,
                eventId: eventRecord.id,
                messageId: f.messageId ?? eventRecord.messageId ?? 0,
                orderIndex: Number.isInteger(f.orderIndex) ? f.orderIndex : i,
                timestamp: f.timestamp || eventRecord.timestamp || `第${eventRecord.messageId ?? 0}楼`,
                content: f.content,
                anchor: typeof f.anchor === 'string' ? f.anchor.trim() : '',
                entities: Array.isArray(f.entities) ? f.entities : [],
                keywords: Array.isArray(f.keywords) ? f.keywords : [],
                supersededBy: f.supersededBy || null,
                supersedesFactId,
                isSecret: Boolean(f.isSecret),
                subtle: f.subtle === true,
                inferenceTarget: f.inferenceTarget === true,
                requiresAbilities: reqAbilities,
                ...normalizeNarrativeFields(f),
                embedding: vec,
                embeddingSpace: vec ? embeddingSpace : null
            };
            this.facts.set(f.id, factRecord);
            if (!this.factsByFloor.has(factRecord.messageId)) {
                this.factsByFloor.set(factRecord.messageId, new Set());
            }
            this.factsByFloor.get(factRecord.messageId).add(f.id);

            if (supersedesFactId && this.facts.has(supersedesFactId)) {
                this.facts.get(supersedesFactId).supersededBy = f.id;
            }

            for (const ent of factRecord.entities) {
                if (!this.entities.has(ent)) {
                    this.entities.set(ent, new Set());
                }
                this.entities.get(ent).add(f.id);
            }
        }

        this.graphVersion++;
        this._episodeCache?.clear?.();
        this.recomputeCurrentStoryTime();
        // An explicit tracked roster separates scene extras from memory owners.
        const grants = epistemicGrants.filter(g => g && !this.findExcludedNpc(g.npcId) && (!explicitTracking || this.npcs.has(this.resolveNpcId(g.npcId))));
        return this.applyGrants(grants.map(g => ({ learnedAtMsg: eventRecord.messageId, ...g })));
    }

    ensureBaselineTimeAnchor(rawChat = []) {
        if (this.timeAnchor?.baseLabel) return this.timeAnchor;
        if (Array.isArray(rawChat)) {
            for (const idx of [0, 1]) {
                const row = rawChat[idx];
                const text = typeof row?.mes === 'string' ? row.mes : '';
                const extracted = extractTimeAnchorFromOpeningText(text);
                if (extracted) {
                    this.timeAnchor = {
                        baseLabel: extracted,
                        baseFloor: idx,
                        currentLabel: extracted,
                        currentFloor: idx,
                        autoCreated: false
                    };
                    return this.timeAnchor;
                }
            }
        }
        const firstFloor = Array.isArray(rawChat) && rawChat.length > 0 && !rawChat[0] && rawChat[1] ? 1 : 0;
        this.timeAnchor = {
            baseLabel: '第1天·初始',
            baseFloor: firstFloor,
            currentLabel: '第1天·初始',
            currentFloor: firstFloor,
            autoCreated: true
        };
        return this.timeAnchor;
    }

    recomputeCurrentStoryTime() {
        if (!this.timeAnchor) return null;
        const timedItems = [];
        for (const ev of this.events.values()) {
            if (ev.npcRepair) continue;
            const label = normalizeStoryTime(ev.timestamp);
            if (label) {
                timedItems.push({
                    messageId: Number.isInteger(ev.messageId) ? ev.messageId : 0,
                    orderIndex: -1,
                    label
                });
            }
        }
        for (const fact of this.facts.values()) {
            if (this.events.get(fact.eventId)?.npcRepair) continue;
            const label = normalizeStoryTime(fact.timestamp);
            if (label) {
                timedItems.push({
                    messageId: Number.isInteger(fact.messageId) ? fact.messageId : 0,
                    orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                    label
                });
            }
        }
        timedItems.sort((a, b) => (a.messageId - b.messageId) || (a.orderIndex - b.orderIndex));

        if (this.timeAnchor.autoCreated === true) {
            const earlyReal = timedItems.find(item => item.messageId <= 2 && item.label !== '第1天·初始');
            if (earlyReal) {
                this.timeAnchor.baseLabel = earlyReal.label;
                this.timeAnchor.baseFloor = earlyReal.messageId;
                this.timeAnchor.autoCreated = false;
            }
        }

        const latest = timedItems.length ? timedItems[timedItems.length - 1] : null;
        if (latest) {
            this.timeAnchor.currentLabel = latest.label;
            this.timeAnchor.currentFloor = latest.messageId;
        } else {
            this.timeAnchor.currentLabel = this.timeAnchor.baseLabel;
            this.timeAnchor.currentFloor = this.timeAnchor.baseFloor;
        }
        return this.timeAnchor;
    }

    applyGrants(grants) {
        let pending = grants;
        while (pending.length) {
            const unresolved = pending.filter(grant => !this.grantKnowledge(grant));
            if (unresolved.length === pending.length) break;
            pending = unresolved;
        }
        return pending;
    }

    /**
     * 授予某个 NPC 对某条原子事实的认知边（含 ACTOR 豁免、防穿透拆层门控与单调边优先级）
     */
    grantKnowledge({
        npcId,
        factId,
        sourceType = 'WITNESS',
        sourceNpc = null,
        learnedAtMsg,
        confidence = 1.0,
        distortedContent = null,
        noticedCue = '',
        basisFactIds = [],
        conflictRumor = null
    }) {
        const resolvedNpc = this.resolveNpcId(npcId);
        const resolvedSourceNpc = sourceNpc ? this.resolveNpcId(sourceNpc) : null;
        const fact = this.resolveFactRef(factId);
        const resolvedFactId = fact?.id;
        learnedAtMsg ??= fact?.messageId;

        if (!fact || !resolvedNpc || !Number.isFinite(learnedAtMsg) || fact.messageId > learnedAtMsg) return false;
        if (!this.ensureNpc(resolvedNpc)) return false;

        const required = fact.requiresAbilities || [];
        const needsCue = Boolean(fact.subtle) || required.length > 0;
        const needsPresenceOrSource = needsCue || Boolean(fact.isSecret);
        const ev = this.events.get(fact.eventId);
        const isBackfill = Boolean(ev?.backfill);
        const resolvedBasisIds = Array.isArray(basisFactIds)
            ? basisFactIds.map(id => this.resolveFactRef(id)?.id ?? id)
            : [];

        if (sourceType === 'ACTOR') {
            if (!isBackfill) {
                if (!ev?.participants?.includes(resolvedNpc) || learnedAtMsg !== fact.messageId) return false;
            }
            if (fact.inferenceTarget && !required.every(a => this.npcs.get(resolvedNpc).abilities?.includes(a))) {
                return false;
            }
        } else if (sourceType === 'WITNESS') {
            if (!required.every(a => this.npcs.get(resolvedNpc).abilities?.includes(a))) return false;
            if (needsPresenceOrSource && !isBackfill) {
                if (learnedAtMsg === fact.messageId) {
                    if (!ev?.participants?.includes(resolvedNpc)) return false;
                } else {
                    const floorEv = Array.from(this.events.values()).find(
                        e => !e.npcRepair && e.messageId === learnedAtMsg && e.participants?.includes(resolvedNpc)
                    );
                    if (!floorEv || typeof noticedCue !== 'string' || !noticedCue.trim()) return false;
                }
            }
            if (needsCue && (typeof noticedCue !== 'string' || !noticedCue.trim())) return false;
        } else if (sourceType === 'HEARSAY' || sourceType === 'RUMOR_FALSE') {
            if (needsPresenceOrSource) {
                if (!resolvedSourceNpc || resolvedSourceNpc === resolvedNpc) return false;
                const srcEdge = this.knowledgeEdges.get(resolvedSourceNpc)?.get(resolvedFactId);
                const srcHasFact = srcEdge && (srcEdge.learnedAtMsg ?? fact.messageId) <= learnedAtMsg;
                if (!srcHasFact) {
                    if (sourceType === 'RUMOR_FALSE') {
                        let hasOriginalHolder = false;
                        for (const edges of this.knowledgeEdges.values()) {
                            const e = edges.get(resolvedFactId);
                            if (e && ['ACTOR', 'WITNESS', 'INFERRED'].includes(e.sourceType)) {
                                hasOriginalHolder = true;
                                break;
                            }
                        }
                        const srcPresent = this.messagePresence.get(learnedAtMsg)?.has(resolvedSourceNpc) ||
                            Array.from(this.events.values()).some(
                                e => !e.npcRepair && e.messageId === learnedAtMsg && e.participants?.includes(resolvedSourceNpc)
                            );
                        if (hasOriginalHolder || !srcPresent) return false;
                    } else {
                        return false;
                    }
                }
            }
        } else if (sourceType === 'INFERRED') {
            if (!required.every(a => this.npcs.get(resolvedNpc).abilities?.includes(a))) return false;
            const known = this.knowledgeEdges.get(resolvedNpc);
            if (!resolvedBasisIds.length ||
                !resolvedBasisIds.every(id => id !== resolvedFactId && known.get(id)?.learnedAtMsg <= learnedAtMsg)) {
                return false;
            }
            fact.inferenceTarget = true;
        } else {
            return false;
        }

        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        const existing = npcEdges.get(resolvedFactId);
        const newPriority = EDGE_PRIORITY[sourceType] || 0;
        const oldPriority = existing ? (EDGE_PRIORITY[existing.sourceType] || 0) : 0;

        if (existing) {
            if (oldPriority >= 4 && (sourceType === 'RUMOR_FALSE' || (sourceType === 'HEARSAY' && distortedContent))) {
                existing.conflictRumor = {
                    sourceType,
                    sourceNpc: resolvedSourceNpc,
                    learnedAtMsg,
                    distortedContent: distortedContent || ''
                };
                // Codex #1 (P1): 认知边变更必须递增版本并失效事件段缓存
                this.graphVersion++;
                this._episodeCache?.clear?.();
                return true;
            }
            if (newPriority < oldPriority) {
                return true;
            }
        }

        const keepDistortedVec = existing && existing.distortedContent === distortedContent && existing.distortedEmbedding;
        npcEdges.set(resolvedFactId, {
            factId: resolvedFactId,
            sourceType,
            sourceNpc: resolvedSourceNpc,
            learnedAtMsg,
            confidence,
            distortedContent,
            ...(keepDistortedVec ? {
                distortedEmbedding: existing.distortedEmbedding,
                distortedEmbeddingSpace: existing.distortedEmbeddingSpace
            } : {}),
            ...(conflictRumor && { conflictRumor }),
            ...(sourceType === 'INFERRED' && { basisFactIds: [...resolvedBasisIds] }),
            ...(noticedCue && { noticedCue })
        });
        // Codex #1 (P1): 新增或替换认知边后立即失效派生事件段缓存，防止旧标题残留已替换前的词项
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return true;
    }

    /**
     * 角色间信息传递：NPC A 将某条自己已知的事实（或局部/失真版本）告知 NPC B
     */
    propagateFact({
        fromNpcId,
        toNpcId,
        factId,
        learnedAtMsg,
        confidence = 0.8,
        partialOrDistortedText = null,
        isFalseRumor = false,
        requireCoPresence = false,
        currentMsgId = null,
        remote = false
    }) {
        const from = this.resolveNpcId(fromNpcId);
        const to = this.resolveNpcId(toNpcId);
        const fact = this.resolveFactRef(factId);
        const resolvedFactId = fact?.id ?? factId;

        const senderEdges = this.knowledgeEdges.get(from);
        if (!senderEdges || !senderEdges.has(resolvedFactId)) {
            throw new Error(`违规传递：角色 [${from}] 自身并不知道事实 [${resolvedFactId}]，无法向 [${to}] 传递`);
        }

        if (requireCoPresence && !remote) {
            const msgId = currentMsgId ?? learnedAtMsg;
            const present = this.messagePresence.get(msgId);
            if (!present || !present.has(from) || !present.has(to)) {
                return false;
            }
        }

        return this.grantKnowledge({
            npcId: to,
            factId: resolvedFactId,
            sourceType: isFalseRumor ? 'RUMOR_FALSE' : 'HEARSAY',
            sourceNpc: from,
            learnedAtMsg: learnedAtMsg ?? senderEdges.get(resolvedFactId).learnedAtMsg,
            confidence,
            distortedContent: partialOrDistortedText || senderEdges.get(resolvedFactId).distortedContent
        });
    }

    tell({
        fromNpcId,
        fromNpc,
        toNpcId,
        toNpc,
        factId,
        learnedAtMsg,
        confidence = 0.8,
        partialOrDistortedText = null,
        distortedContent = null,
        isFalseRumor = false,
        requireCoPresence = false,
        currentMsgId = null,
        remote = false
    }) {
        return this.propagateFact({
            fromNpcId: fromNpcId ?? fromNpc,
            toNpcId: toNpcId ?? toNpc,
            factId,
            learnedAtMsg,
            confidence,
            partialOrDistortedText: partialOrDistortedText ?? distortedContent,
            isFalseRumor,
            requireCoPresence,
            currentMsgId,
            remote
        });
    }

    async ensureDistortedEmbeddings() {
        const embedderActive = Boolean(this.embedder && this.embedder.enabled !== false);
        const space = this.embedder?.spaceId;
        if (!embedderActive || !space) return 0;

        const targets = [];
        for (const npcEdges of this.knowledgeEdges.values()) {
            for (const edge of npcEdges.values()) {
                if (edge.distortedContent && (!edge.distortedEmbedding || edge.distortedEmbeddingSpace !== space)) {
                    targets.push(edge);
                }
            }
        }
        if (!targets.length) return 0;

        const texts = targets.map(e => e.distortedContent);
        let vectors = [];
        if (typeof this.embedder.embedTexts === 'function') {
            vectors = (await this.embedder.embedTexts(texts)) || [];
        } else if (typeof this.embedder.embedText === 'function') {
            for (const t of texts) {
                vectors.push(await this.embedder.embedText(t));
            }
        }

        let updated = 0;
        for (let i = 0; i < targets.length; i++) {
            if (vectors[i]) {
                targets[i].distortedEmbedding = new Float32Array(vectors[i]);
                targets[i].distortedEmbeddingSpace = space;
                updated++;
            }
        }
        if (updated > 0) {
            this.graphVersion++;
            this._episodeCache?.clear?.();
        }
        return updated;
    }

    /**
     * 核心：受角色知情边界严格限制的混合 GraphRAG 检索（含 2-Hop 与失真边向量）
     */
    async retrieveContextForNpc({ npcId, queryText = '', currentMsgId, topK = 8, queryContext = null, recallOptions = null, outMeta = null }) {
        const presentList = Array.isArray(queryContext?.presentNpcs) ? [...queryContext.presentNpcs] : [];
        const resolvedNpc = this.resolveNpcId(npcId);
        if (!resolvedNpc) {
            if (outMeta && typeof outMeta === 'object') {
                Object.assign(outMeta, { npcId: '', visibleCount: 0, isAnaphora: false, expandedTerms: [], presentNpcs: presentList, usedVector: false, runnerUpCandidates: [] });
            }
            return { activeFacts: [], historicalFacts: [] };
        }
        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        if (!npcEdges || npcEdges.size === 0) {
            if (outMeta && typeof outMeta === 'object') {
                Object.assign(outMeta, { npcId: resolvedNpc, visibleCount: 0, isAnaphora: false, expandedTerms: [], presentNpcs: presentList, usedVector: false, runnerUpCandidates: [] });
            }
            return { activeFacts: [], historicalFacts: [] };
        }

        const rOpts = normalizeRecallV2Options(recallOptions ?? this.recallOptions);
        const visible = new Map();
        const byTerm = new Map();
        const query = queryText.toLowerCase();

        // 仅收集当前角色可见词典，防止未获知实体的词频/分词影响已知子图排序
        const visibleDictTerms = [];
        for (const npc of this.npcs.values()) {
            if (npc.id) visibleDictTerms.push(npc.id);
            if (npc.name) visibleDictTerms.push(npc.name);
            if (Array.isArray(npc.aliases)) visibleDictTerms.push(...npc.aliases);
        }
        for (const [factId, edge] of npcEdges) {
            const fact = this.facts.get(factId);
            if (!fact || this.isFactSourceDeleted(fact) || (edge.learnedAtMsg ?? fact.messageId) > (currentMsgId ?? Infinity)) continue;
            if (!edge.distortedContent) {
                if (Array.isArray(fact.entities)) visibleDictTerms.push(...fact.entities);
                if (Array.isArray(fact.keywords)) visibleDictTerms.push(...fact.keywords);
            }
        }

        const dictionary = compileDictionary(visibleDictTerms);
        const queryTerms = words(query, dictionary);

        for (const [factId, edge] of npcEdges) {
            const fact = this.facts.get(factId);
            if (!fact || this.isFactSourceDeleted(fact) || (edge.learnedAtMsg ?? fact.messageId) > (currentMsgId ?? Infinity)) continue;
            const text = edge.distortedContent || fact.content;
            // Tokenization depends on the NPC's visible dictionary. Never reuse
            // a global fact cache populated under another NPC's knowledge.
            const terms = words(text, dictionary);

            if (edge.conflictRumor?.distortedContent) {
                for (const ct of words(edge.conflictRumor.distortedContent, dictionary)) {
                    terms.add(ct);
                }
            }

            const entities = [];
            if (!edge.distortedContent) {
                const literal = text.toLowerCase();
                const namedEntities = new Set(fact.entities || []);
                for (const label of new Set([...namedEntities, ...(fact.keywords || [])])) {
                    if (typeof label !== 'string') continue;
                    const term = label.trim().toLowerCase();
                    if (!term || !literal.includes(term)) continue;
                    terms.add(term);
                    if (query.includes(term)) queryTerms.add(term);
                    if (namedEntities.has(label)) entities.push(label);
                }
            }
            visible.set(factId, { fact, edge, text, terms, entities });
            for (const term of terms) {
                if (!byTerm.has(term)) byTerm.set(term, []);
                byTerm.get(term).push(factId);
            }
        }

        // 先判定角色视角下已被新事实覆盖的旧事实，供查询扩展与后续打分共用
        const supersededIds = new Set();
        for (const [factId, { fact }] of visible) {
            let curr = fact;
            const visited = new Set([fact.id]);
            while (curr && curr.supersededBy && !visited.has(curr.supersededBy)) {
                visited.add(curr.supersededBy);
                const nextVisible = visible.get(curr.supersededBy);
                if (nextVisible && nextVisible.edge.sourceType !== 'RUMOR_FALSE') {
                    supersededIds.add(factId);
                    break;
                }
                curr = this.facts.get(curr.supersededBy);
            }
        }

        // 阶段 1 - ① 场景查询扩展（严格限定在当前角色可见子图内）
        const querySignals = buildRecallQuerySignals({
            graph: this,
            resolvedNpc,
            queryText,
            baseQueryTerms: queryTerms,
            currentMsgId,
            visible,
            byTerm,
            dictionary,
            tokenizeFn: words,
            supersededIds,
            queryContext,
            enabled: rOpts.queryExpansion
        });
        const weightedTerms = querySignals.weightedTerms;

        const space = this.embedder?.spaceId;
        const canRankByVector = space && Array.from(visible.values()).some(({ fact, edge }) =>
            edge.distortedContent
                ? (edge.distortedEmbedding && edge.distortedEmbeddingSpace === space)
                : (fact.embedding && fact.embeddingSpace === space)
        );
        const queryVec = canRankByVector ? await this.embedder.embedText(querySignals.vectorQueryText) : null;
        const candidateMap = new Map();

        // 阶段 2 - ③ 记忆强度索引（仅看 <= currentMsgId 且 >= 当前认知边 learnedAtMsg 的历史提及）+ ④ 自指名字集
        const strengthIndex = rOpts.strength
            ? buildRecallStrengthIndex(this.recallLog, resolvedNpc, currentMsgId, 300, npcEdges)
            : null;
        const selfNames = (rOpts.salience || rOpts.episodes) ? buildSelfNameSet(this, resolvedNpc) : null;

        // 动态组装权重：同时开启 strength & salience 时启用 v2 权重；单项关闭时平滑退回，全关则严格等于 v1
        const wSalience = rOpts.salience ? RECALL_V2_WEIGHTS.v2.salience : 0;
        const wStrength = rOpts.strength ? RECALL_V2_WEIGHTS.v2.strength : 0;
        const extraUsed = wSalience + wStrength;
        const baseScale = extraUsed > 0 ? (1 - extraUsed) / 1.0 : 1.0;
        const wVector = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.vector : RECALL_V2_WEIGHTS.v1.vector * baseScale;
        const wLexical = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.lexical : RECALL_V2_WEIGHTS.v1.lexical * baseScale;
        const wRecency = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.recency : RECALL_V2_WEIGHTS.v1.recency * baseScale;

        const rarity = term => Math.log((1 + visible.size) / (byTerm.get(term)?.length || 1));
        for (const [factId, { fact, edge, text, terms, entities }] of visible) {
            const isSupersededInNpcMind = supersededIds.has(factId);

            let overlap = 0;
            for (const term of terms) {
                const weight = weightedTerms.get(term);
                if (weight) overlap += rarity(term) * weight;
            }
            const lexicalScore = overlap / (1 + overlap);

            let similarity = lexicalScore;
            if (queryVec) {
                if (edge.distortedContent && edge.distortedEmbeddingSpace === space && edge.distortedEmbedding?.length === queryVec.length) {
                    similarity = this.embedder.cosineSimilarity(queryVec, edge.distortedEmbedding);
                } else if (!edge.distortedContent && fact.embeddingSpace === space && fact.embedding?.length === queryVec.length) {
                    similarity = this.embedder.cosineSimilarity(queryVec, fact.embedding);
                }
            }

            const rawAge = Math.max(0, (currentMsgId ?? 0) - (edge.learnedAtMsg || 0));
            const stInfo = strengthIndex?.get(factId) || null;
            const rawStrength = stInfo ? stInfo.rawStrength : 0;
            const strengthNorm = stInfo ? stInfo.strengthNorm : 0;
            const effectiveAge = rOpts.strength ? (rawAge / (1 + rawStrength)) : rawAge;
            const recencyScore = 1 / (1 + 0.004 * effectiveAge);

            const salienceScore = rOpts.salience
                ? computeRoleSalience({ fact, edge, visibleText: text, selfNames })
                : 0;

            // 相关度门控：让 salience 与 strength 作为相关记忆的放大器，防止完全零相关的旧秘密挤占精确首位
            const directRel = Math.max(0, similarity, lexicalScore);
            const relevanceGate = 0.25 + 0.75 * Math.min(1, directRel / 0.25);

            const statusMultiplier = isSupersededInNpcMind ? 0.35 : 1.0;
            const priority = !edge.distortedContent && fact.narrative?.status === 'open' ? 0.05 * fact.narrative.importance : 0;
            const finalScore = (
                wVector * similarity +
                wLexical * lexicalScore +
                wRecency * recencyScore +
                (wSalience * salienceScore + wStrength * strengthNorm) * relevanceGate
            ) * statusMultiplier + priority * statusMultiplier;

            candidateMap.set(factId, {
                factId,
                shortId: fact.shortId || factId,
                messageId: fact.messageId,
                orderIndex: Number.isInteger(fact.orderIndex) ? fact.orderIndex : 0,
                effectiveText: text,
                entities,
                timestamp: edge.distortedContent ? `第${edge.learnedAtMsg}楼获知` : fact.timestamp,
                learnedAtMsg: edge.learnedAtMsg,
                sourceType: edge.sourceType,
                sourceNpc: edge.sourceNpc,
                confidence: edge.confidence,
                ...(edge.conflictRumor && { conflictRumor: edge.conflictRumor }),
                isSupersededInNpcMind,
                globallyOutdatedButNpcUnaware: Boolean(fact.supersededBy && !isSupersededInNpcMind),
                isHopExpanded: false,
                viaEntity: null,
                score: finalScore,
                scoreBreakdown: {
                    vector: Math.round(similarity * 1000) / 1000,
                    lexical: Math.round(lexicalScore * 1000) / 1000,
                    recency: Math.round(recencyScore * 1000) / 1000,
                    salience: Math.round(salienceScore * 1000) / 1000,
                    strength: Math.round(strengthNorm * 1000) / 1000,
                    mentionCount: stInfo ? stInfo.mentionCount : 0,
                    episodeBoost: 0,
                    expanded: querySignals.expandedTerms.length > 0,
                    isAnaphora: querySignals.isAnaphora
                }
            });
        }

        // 阶段 3 - ⑤ 角色视角事件段两阶段召回（仅在当前角色可见事实 > 400 时启用，同时保留全局直接路径兜底）
        if (rOpts.episodes && visible.size > 400) {
            const epCacheKey = `${resolvedNpc}|${visible.size}|${this.factSeq}|${this.graphVersion}|${space || ''}|${currentMsgId ?? 'inf'}`;
            let episodes = this._episodeCache.get(epCacheKey);
            if (!episodes) {
                episodes = buildNpcEpisodes({
                    visible,
                    supersededIds,
                    selfNames,
                    embedder: this.embedder,
                    space,
                    parseStoryDayKeyFn: parseStoryDayKey
                });
                this._episodeCache.set(epCacheKey, episodes);
                if (this._episodeCache.size > 16) {
                    const oldestKey = this._episodeCache.keys().next().value;
                    this._episodeCache.delete(oldestKey);
                }
            }

            const { memberBoosts, factEpisodeMeta } = scoreNpcEpisodes({
                episodes,
                candidateMap,
                visible,
                weightedTerms,
                rarityFn: rarity,
                queryVec,
                embedder: this.embedder,
                topEpisodes: 2
            });

            // 给已选事件段成员施加协同增益，同时将段元数据挂在候选上供 episodeHeaders 呈现
            for (const [fId, meta] of factEpisodeMeta) {
                const cand = candidateMap.get(fId);
                if (!cand) continue;
                cand.episodeId = meta.episodeId;
                cand.episodeTitle = meta.episodeTitle;
            }
            for (const [fId, boost] of memberBoosts) {
                const cand = candidateMap.get(fId);
                if (!cand || cand.isSupersededInNpcMind) continue;
                cand.score += boost;
                if (cand.scoreBreakdown) {
                    cand.scoreBreakdown.episodeBoost = Math.round(boost * 1000) / 1000;
                    cand.scoreBreakdown.fromEpisode = true;
                }
            }
        }

        const activePoolSorted = Array.from(candidateMap.values())
            .filter(c => !c.isSupersededInNpcMind)
            .sort((a, b) => b.score - a.score || a.factId.localeCompare(b.factId));

        // 阶段 1 - ② MMR 多样性去重选取（候选池 = Top-3 事件段内增益事实 ∪ 全局直接 Top-3K）
        const sortedSeeds = rOpts.mmr
            ? selectWithMMR(activePoolSorted, {
                topK,
                visible,
                embedder: this.embedder,
                space
            })
            : activePoolSorted.slice(0, topK);

        if (rOpts.mmr) {
            for (const s of sortedSeeds) {
                if (s.scoreBreakdown) s.scoreBreakdown.mmrSelected = true;
            }
        }

        const selectedIds = new Set(sortedSeeds.map(s => s.factId));
        const activeFacts = [...sortedSeeds];

        // Rank paths before expanding them; aggregate independent evidence and
        // never traverse superseded or invisible facts.
        const neighbors = new Map();
        const npcLower = resolvedNpc.toLowerCase();
        const addPath = (id, term, hop, weight, origin) => {
            const candidate = candidateMap.get(id);
            if (!candidate || selectedIds.has(id) || candidate.isSupersededInNpcMind || weight <= 0) return;
            if (!neighbors.has(id)) neighbors.set(id, { paths: new Map(), hop });
            const entry = neighbors.get(id);
            entry.hop = Math.min(entry.hop, hop);
            const key = JSON.stringify([origin, term, hop]);
            const old = entry.paths.get(key);
            if (!old || old.weight < weight) entry.paths.set(key, { term, weight });
        };
        const allowedTerm = term => {
            const linked = byTerm.get(term);
            return term && term !== npcLower && linked?.length >= 2 &&
                !(visible.size >= 6 && linked.length * 2 > visible.size);
        };
        for (const seed of sortedSeeds.slice(0, 3)) {
            const anchors = new Set(seed.entities.map(name => name.trim().toLowerCase()));
            for (const term of visible.get(seed.factId).terms) {
                if (queryTerms.has(term) && term.length > 1) anchors.add(term);
            }
            for (const term of anchors) {
                if (!allowedTerm(term)) continue;
                for (const id of byTerm.get(term)) {
                    addPath(id, term, 1, rarity(term) * Math.max(0, seed.score) * 0.75, seed.factId);
                }
            }
        }
        const pathWeight = entry => [...entry.paths.values()].reduce((sum, path) => sum + path.weight, 0);
        const rankedHop1 = [...neighbors.entries()].sort((a, b) =>
            pathWeight(b[1]) - pathWeight(a[1]) ||
            candidateMap.get(b[0]).score - candidateMap.get(a[0]).score ||
            a[0].localeCompare(b[0])).slice(0, 4);
        for (const [h1Id, info] of rankedHop1) {
            const h1Entry = visible.get(h1Id);
            if (!h1Entry) continue;
            for (const ent of new Set(h1Entry.entities.map(e => e.trim().toLowerCase()))) {
                if (!allowedTerm(ent) || rarity(ent) < 1.1) continue;
                for (const id of byTerm.get(ent)) {
                    if (id === h1Id) continue;
                    addPath(id, ent, 2, Math.min(1, pathWeight(info)) * rarity(ent) * 0.45, h1Id);
                }
            }
        }
        const links = [...neighbors.entries()].map(([id, info]) => {
            const baseFact = candidateMap.get(id);
            const strongest = [...info.paths.values()].sort((a, b) => b.weight - a.weight)[0];
            const weight = pathWeight(info);
            return { fact: { ...baseFact, score: baseFact.score * (info.hop === 1 ? 0.75 : 0.45) },
                via: strongest.term, weight };
        });
        links.sort((a, b) => b.weight - a.weight || b.fact.score - a.fact.score ||
            a.fact.factId.localeCompare(b.fact.factId));
        for (const link of links.slice(0, 4)) {
            activeFacts.push({ ...link.fact, isHopExpanded: true, viaEntity: link.via });
        }

        // 仅对最终选中的少量活跃事实提取前 6 个稀有词项供回复落定检测复用，避免在万级主循环内排序
        for (const item of activeFacts) {
            const vEntry = visible.get(item.factId);
            if (vEntry?.terms?.size) {
                item.rareTerms = [...vEntry.terms]
                    .filter(t => t.length >= 2)
                    .sort((a, b) => rarity(b) - rarity(a))
                    .slice(0, 6);
            }
        }

        // 阶段 4 - ⑥ 二阶认知标注（仅针对已选中的活跃事实与当前在场其他角色，零额外字段/请求）
        if (rOpts.theoryOfMind && Array.isArray(queryContext?.presentNpcs) && queryContext.presentNpcs.length >= 2) {
            const { byFactId } = deriveSecondOrderAwareness({
                graph: this,
                resolvedNpc,
                selectedFacts: activeFacts,
                presentNpcs: queryContext.presentNpcs,
                currentMsgId,
                maxAnnotations: 3
            });
            for (const item of activeFacts) {
                const tom = byFactId.get(item.factId);
                if (tom && tom.entries.length > 0) {
                    item.secondOrderAware = tom.entries;
                    item.injectSecondOrder = tom.inject;
                }
            }
        }

        const historicalFacts = Array.from(candidateMap.values())
            .filter(c => c.isSupersededInNpcMind)
            .sort((a, b) => b.score - a.score)
            .slice(0, 3);

        if (outMeta && typeof outMeta === 'object') {
            const finalActiveIds = new Set(activeFacts.map(f => f.factId));
            const runnerUpCandidates = activePoolSorted
                .filter(c => !finalActiveIds.has(c.factId))
                .slice(0, 10)
                .map(c => ({
                    factId: c.factId,
                    shortId: c.shortId || c.factId,
                    npcId: resolvedNpc,
                    messageId: c.messageId,
                    effectiveText: c.effectiveText,
                    sourceType: c.sourceType,
                    score: Math.round((c.score || 0) * 1000) / 1000
                }));
            Object.assign(outMeta, {
                npcId: resolvedNpc,
                visibleCount: visible.size,
                isAnaphora: Boolean(querySignals.isAnaphora),
                expandedTerms: [...querySignals.expandedTerms],
                presentNpcs: presentList,
                usedVector: Boolean(queryVec),
                runnerUpCandidates
            });
        }
        return { activeFacts, historicalFacts };
    }

    /**
     * 保序单调游标对齐楼层下标（免疫 TRANS-AM is_system 归档偏移与同分钟 send_date 冲突）
     */
    sourceFloors(chat, original = []) {
        if (!Array.isArray(chat)) return [];
        const chatHasSystem = chat.some(r => r?.is_system);
        const candidates = [];
        for (let idx = 0; idx < original.length; idx++) {
            const orig = original[idx];
            if (!orig) continue;
            if (!chatHasSystem && orig.is_system) continue;
            candidates.push({ orig, origIdx: idx, used: false });
        }

        const dateQueues = new Map();
        for (let k = 0; k < candidates.length; k++) {
            const cand = candidates[k];
            const sd = cand.orig?.send_date;
            if (sd != null) {
                if (!dateQueues.has(sd)) dateQueues.set(sd, []);
                dateQueues.get(sd).push({ cand, candIdx: k });
            }
        }

        let cursor = 0;
        return chat.map((row, i) => {
            if (!row) return undefined;
            if (Number.isInteger(row.mes_id)) {
                const pos = candidates.findIndex((c, k) => k >= cursor && c.origIdx === row.mes_id);
                if (pos >= 0) {
                    candidates[pos].used = true;
                    cursor = pos + 1;
                }
                return row.mes_id;
            }
            if (!original.length) {
                return Number.isInteger(row.index) ? row.index : i;
            }

            // 1. 直接引用或 .extra 嵌套引用匹配
            for (let k = cursor; k < candidates.length; k++) {
                const cand = candidates[k];
                if (cand.used) continue;
                const refMatch = row === cand.orig;
                const extraMatch = Boolean(row.extra && cand.orig.extra && row.extra === cand.orig.extra &&
                    Boolean(row.is_user) === Boolean(cand.orig.is_user));
                if (refMatch || extraMatch) {
                    cand.used = true;
                    cursor = k + 1;
                    return cand.origIdx;
                }
            }

            // 2. 同分钟 send_date 队列匹配
            if (row.send_date != null && dateQueues.has(row.send_date)) {
                const q = dateQueues.get(row.send_date);
                const matchItem = q.find(item =>
                    !item.cand.used &&
                    item.candIdx >= cursor &&
                    Boolean(item.cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !item.cand.orig.name || item.cand.orig.name === row.name)
                ) || q.find(item =>
                    !item.cand.used &&
                    Boolean(item.cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !item.cand.orig.name || item.cand.orig.name === row.name)
                );
                if (matchItem) {
                    matchItem.cand.used = true;
                    if (matchItem.candIdx >= cursor) cursor = matchItem.candIdx + 1;
                    return matchItem.cand.origIdx;
                }
            }

            // 3. 从 cursor 向后找 (is_user, name) + floorStamp 匹配
            for (let k = cursor; k < candidates.length; k++) {
                const cand = candidates[k];
                if (cand.used) continue;
                if (Boolean(cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !cand.orig.name || cand.orig.name === row.name) &&
                    floorStamp(row) === floorStamp(cand.orig)) {
                    cand.used = true;
                    cursor = k + 1;
                    return cand.origIdx;
                }
            }
            for (let k = cursor; k < candidates.length; k++) {
                const cand = candidates[k];
                if (cand.used) continue;
                if (Boolean(cand.orig.is_user) === Boolean(row.is_user) &&
                    (!row.name || !cand.orig.name || cand.orig.name === row.name)) {
                    cand.used = true;
                    cursor = k + 1;
                    return cand.origIdx;
                }
            }

            // 4. 保序对应位置兜底
            if (cursor < candidates.length) {
                const cand = candidates[cursor++];
                cand.used = true;
                return cand.origIdx;
            }
            return Number.isInteger(row.index) ? row.index : i;
        });
    }

    effectivePresenceForFloor(floorIdx, chat = [], floors = [], chatPos = -1) {
        if (Number.isInteger(floorIdx)) {
            const direct = this.messagePresence.get(floorIdx);
            if (direct?.size) return direct;
        }
        const idx = chatPos >= 0 ? chatPos : floors.indexOf(floorIdx);
        if (idx >= 0 && chat[idx]?.is_user) {
            if (idx === chat.length - 1) return null;
            for (let j = idx + 1; j < chat.length; j++) {
                if (chat[j]?.is_system || chat[j]?.is_user) continue;
                const nextFloor = floors[j];
                if (!Number.isInteger(nextFloor)) continue;
                for (const ev of this.events.values()) {
                    if (ev.messageId === nextFloor && Array.isArray(ev.userMsgPresent) && ev.userMsgPresent.length) {
                        return new Set(ev.userMsgPresent.map(p => this.resolveNpcId(p)));
                    }
                }
                const nextPres = this.messagePresence.get(nextFloor);
                if (nextPres?.size) return nextPres;
                break;
            }
            for (let j = idx - 1; j >= 0; j--) {
                if (chat[j]?.is_system || chat[j]?.is_user) continue;
                const prevFloor = floors[j];
                if (!Number.isInteger(prevFloor)) continue;
                const prevPres = this.messagePresence.get(prevFloor);
                if (prevPres?.size) return prevPres;
                break;
            }
        }
        return null;
    }

    restrictSceneDetails(chat, npcId, optionsOrOriginal = [], floorsArg) {
        let originalChat = [];
        let floors;
        let recentWindowSize = 0;
        let isolationMode = 'strict';
        let steppedWindow = false;
        let windowStartOverride = null;
        if (Array.isArray(optionsOrOriginal)) {
            originalChat = optionsOrOriginal;
            floors = floorsArg ?? this.sourceFloors(chat, originalChat);
        } else if (optionsOrOriginal && typeof optionsOrOriginal === 'object') {
            originalChat = optionsOrOriginal.originalChat || [];
            recentWindowSize = optionsOrOriginal.recentWindowSize ?? 0;
            isolationMode = optionsOrOriginal.isolationMode || 'strict';
            steppedWindow = Boolean(optionsOrOriginal.steppedWindow);
            if (Number.isInteger(optionsOrOriginal.windowStart) && optionsOrOriginal.windowStart >= 0) {
                windowStartOverride = optionsOrOriginal.windowStart;
            }
            floors = optionsOrOriginal.floors ?? floorsArg ?? this.sourceFloors(chat, originalChat);
        } else {
            floors = floorsArg ?? this.sourceFloors(chat, originalChat);
        }

        const resolvedNpc = this.resolveNpcId(npcId);
        const edges = this.knowledgeEdges.get(resolvedNpc);
        const restricted = new Set();
        const unauthorizedByFloor = new Map();

        for (const fact of this.facts.values()) {
            if (this.events.get(fact.eventId)?.npcRepair) continue; // personal repair must not change global masking
            if (this.isFactSourceDeleted(fact)) continue;
            const edge = edges?.get(fact.id);
            if (!fact.isSecret && !fact.subtle && !fact.requiresAbilities?.length && !fact.inferenceTarget && !edge?.distortedContent) continue;
            if (!edge || edge.learnedAtMsg > fact.messageId || edge.distortedContent ||
                !['ACTOR', 'WITNESS'].includes(edge.sourceType)) {
                restricted.add(fact.messageId);
                if (!unauthorizedByFloor.has(fact.messageId)) unauthorizedByFloor.set(fact.messageId, []);
                unauthorizedByFloor.get(fact.messageId).push(fact);
            }
        }
        if (!restricted.size && !this.coveredFloors.size) return;

        const visible = new Map();
        for (const fact of this.facts.values()) {
            if (this.isFactSourceDeleted(fact)) continue;
            const edge = edges?.get(fact.id);
            if ((!restricted.has(fact.messageId) && !this.coveredFloors.has(fact.messageId)) ||
                !edge || edge.learnedAtMsg > fact.messageId) continue;
            const lines = visible.get(fact.messageId) || [];
            const source = { INFERRED: '推测', HEARSAY: '听说', RUMOR_FALSE: '传闻' }[edge.sourceType] || '当时所见所做';
            lines.push(source + '：' + (edge.distortedContent || fact.content));
            visible.set(fact.messageId, lines);
        }

        const rawWindowStart = recentWindowSize > 0 ? Math.max(0, chat.length - recentWindowSize) : 0;
        const windowStart = windowStartOverride !== null
            ? windowStartOverride
            : (steppedWindow ? Math.floor(rawWindowStart / 6) * 6 : rawWindowStart);

        for (const [i, m] of chat.entries()) {
            if (!m || m.is_system || (m.is_user && i === chat.length - 1)) continue;
            if (isolationMode === 'cache_friendly' && recentWindowSize > 0 && i >= windowStart) continue;

            const floor = floors[i];
            const covered = this.isCoveredFloor(floor, m, originalChat);
            const hasRestricted = !m.is_user && restricted.has(floor);

            if (covered && recentWindowSize > 0 && i >= windowStart && !hasRestricted && visible.has(floor)) {
                continue;
            }

            if (covered || hasRestricted) {
                const unauthFacts = unauthorizedByFloor.get(floor) || [];
                if (hasRestricted && !covered && unauthFacts.length && typeof m.mes === 'string') {
                    const sentences = splitBalancedSentences(m.mes);
                    let anyMatched = false;
                    const maskedSentences = sentences.map(sent => {
                        let hit = false;
                        for (const uf of unauthFacts) {
                            if (uf.anchor && sent.includes(uf.anchor)) {
                                hit = true;
                                break;
                            }
                            const terms = [...(uf.entities || []), ...(uf.keywords || [])];
                            for (const t of terms) {
                                if (typeof t === 'string' && t.trim().length >= 2 && t.trim() !== resolvedNpc && sent.includes(t.trim())) {
                                    hit = true;
                                    break;
                                }
                            }
                            if (hit) break;
                        }
                        if (hit) {
                            anyMatched = true;
                            return '【未察觉细节】';
                        }
                        return sent;
                    });

                    if (anyMatched) {
                        chat[i] = { ...m, mes: maskedSentences.join('') };
                        continue;
                    }
                }
                chat[i] = { ...m, mes: (visible.get(floor) || ['【本角色未注意到该段细节】']).join('\n') };
            }
        }
    }

    isCoveredFloor(floor, message, sourceChat = []) {
        if (!Number.isInteger(floor) || !this.coveredFloors.has(floor)) return false;
        const source = sourceChat[floor] ?? message;
        return !!source && floorStamp(source) === this.coveredFloors.get(floor);
    }

    sanitizeChatHistoryForNpc(chatArray, activeNpc, recentWindowSize = 16, options = {}) {
        if (!Array.isArray(chatArray)) return [];
        const resolvedNpc = this.resolveNpcId(activeNpc);
        const {
            originalChat = chatArray,
            steppedWindow = false,
            isolationMode = 'strict'
        } = options;
        const projected = chatArray.slice();
        const floors = this.sourceFloors(chatArray, originalChat);
        this.restrictSceneDetails(projected, resolvedNpc, {
            originalChat,
            floors,
            recentWindowSize,
            isolationMode,
            steppedWindow
        });
        const rawCutoff = Math.max(0, projected.length - recentWindowSize);
        const cutoff = steppedWindow ? Math.floor(rawCutoff / 6) * 6 : rawCutoff;
        return projected.flatMap((msg, i) => {
            const floor = floors[i];
            if (this.isCoveredFloor(floor, msg, originalChat)) return i < cutoff ? [] : [msg];
            if (isolationMode === 'cache_friendly' && i >= cutoff) return [msg];
            const present = this.effectivePresenceForFloor(floor, chatArray, floors, i);
            if (present?.size && !present.has(resolvedNpc) && !(msg.is_user && i === projected.length - 1)) {
                return [{ ...msg, mes: `[第${floor}楼历史隔离：该事件发生时 ${resolvedNpc} 不在场，无现场记忆]` }];
            }
            return [msg];
        });
    }

    rebuildDerivedIndexes() {
        this.entities = new Map();
        this.factsByFloor = new Map();
        for (const fact of this.facts.values()) {
            if (fact.supersededBy && !this.facts.has(fact.supersededBy)) {
                fact.supersededBy = null;
            }
            if (!this.factsByFloor.has(fact.messageId)) this.factsByFloor.set(fact.messageId, new Set());
            this.factsByFloor.get(fact.messageId).add(fact.id);
            for (const ent of fact.entities || []) {
                if (!this.entities.has(ent)) this.entities.set(ent, new Set());
                this.entities.get(ent).add(fact.id);
            }
        }
        for (const fact of this.facts.values()) {
            if (fact.supersedesFactId && this.facts.has(fact.supersedesFactId)) {
                this.facts.get(fact.supersedesFactId).supersededBy = fact.id;
            }
        }
        this.graphVersion++;
        this._episodeCache?.clear?.();
    }

    rollbackFloor(floorIndex) {
        const removedEventIds = new Set();
        const pairedFloorsToClear = new Set();
        for (const [evId, ev] of this.events) {
            if (!ev.backfill && (ev.messageId === floorIndex || ev.npcRepair?.refs?.some(([i])=>i===floorIndex))) {
                removedEventIds.add(evId);
                if (Array.isArray(ev.coveredPairFloors)) {
                    for (const pIdx of ev.coveredPairFloors) {
                        if (Number.isInteger(pIdx)) pairedFloorsToClear.add(pIdx);
                    }
                }
                this.events.delete(evId);
            } else if (!ev.backfill && Array.isArray(ev.coveredPairFloors) && ev.coveredPairFloors.includes(floorIndex)) {
                ev.coveredPairFloors = ev.coveredPairFloors.filter(idx => idx !== floorIndex);
            }
        }
        const removedFactIds = new Set();
        for (const [fId, fact] of this.facts) {
            const ev = this.events.get(fact.eventId);
            if (removedEventIds.has(fact.eventId) || (!ev?.backfill && fact.messageId === floorIndex)) {
                removedFactIds.add(fId);
                this.facts.delete(fId);
            }
        }
        const removedPairs = new Map();
        for (const [npcId, npcEdges] of this.knowledgeEdges) {
            for (const [fId, edge] of npcEdges) {
                if (removedFactIds.has(fId) || edge.learnedAtMsg === floorIndex) {
                    npcEdges.delete(fId);
                    if (!removedFactIds.has(fId)) {
                        if (!removedPairs.has(npcId)) removedPairs.set(npcId, new Set());
                        removedPairs.get(npcId).add(fId);
                    }
                }
            }
        }
        this.messagePresence.delete(floorIndex);
        this.coveredFloors.delete(floorIndex);
        for (const pIdx of pairedFloorsToClear) {
            this.coveredFloors.delete(pIdx);
        }
        this.recallLog.delete(floorIndex);
        if (removedFactIds.size > 0 || removedPairs.size > 0) {
            this.pruneRecallLog({ factIds: removedFactIds, removedPairs });
        }
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
    }

    switchSwipeBranch(floorIndex, oldSwipeId, newSwipeId) {
        const oldKey = String(oldSwipeId ?? 0);
        const newKey = String(newSwipeId ?? 0);

        const snapEvents = [];
        const snapEventIds = new Set();
        const snapCoveredPairs = [];
        const seenPairFloors = new Set();
        for (const [evId, ev] of this.events) {
            if (!ev.backfill && !ev.npcRepair && ev.messageId === floorIndex) {
                snapEventIds.add(evId);
                snapEvents.push([
                    evId,
                    {
                        ...ev,
                        participants: Array.isArray(ev.participants) ? [...ev.participants] : ev.participants,
                        ...(Array.isArray(ev.coveredPairFloors) ? { coveredPairFloors: [...ev.coveredPairFloors] } : {})
                    }
                ]);
                if (Array.isArray(ev.coveredPairFloors)) {
                    for (const pIdx of ev.coveredPairFloors) {
                        if (pIdx !== floorIndex && !seenPairFloors.has(pIdx) && this.coveredFloors.has(pIdx)) {
                            seenPairFloors.add(pIdx);
                            snapCoveredPairs.push([pIdx, this.coveredFloors.get(pIdx)]);
                        }
                    }
                }
            }
        }
        const snapFacts = [];
        const snapFactIds = new Set();
        for (const [fId, fact] of this.facts) {
            if (this.events.get(fact.eventId)?.npcRepair) continue; // re-review edited/swiped sources, never restore stale repair
            if (snapEventIds.has(fact.eventId) || (!this.events.get(fact.eventId)?.backfill && fact.messageId === floorIndex)) {
                snapFactIds.add(fId);
                snapFacts.push([fId, { ...fact }]);
            }
        }
        const snapEdges = [];
        for (const [npcId, npcEdges] of this.knowledgeEdges) {
            for (const [fId, edge] of npcEdges) {
                if (this.events.get(this.facts.get(fId)?.eventId)?.npcRepair) continue;
                if (snapFactIds.has(fId) || edge.learnedAtMsg === floorIndex) {
                    snapEdges.push([npcId, fId, { ...edge }]);
                }
            }
        }
        const snapPresence = this.messagePresence.has(floorIndex) ? new Set(this.messagePresence.get(floorIndex)) : null;
        const snapCovered = this.coveredFloors.has(floorIndex) ? this.coveredFloors.get(floorIndex) : undefined;
        const snapRecallLog = this.recallLog.has(floorIndex)
            ? Array.from(this.recallLog.get(floorIndex).entries()).map(([nid, set]) => [nid, Array.from(set)])
            : null;

        if (!this.swipeBranches.has(floorIndex)) {
            this.swipeBranches.set(floorIndex, new Map());
        }
        this.swipeBranches.get(floorIndex).set(oldKey, {
            events: snapEvents,
            facts: snapFacts,
            edges: snapEdges,
            presence: snapPresence,
            covered: snapCovered,
            ...(snapCoveredPairs.length ? { coveredPairs: snapCoveredPairs } : {}),
            ...(snapRecallLog && snapRecallLog.length ? { recallLog: snapRecallLog } : {})
        });
        while (this.swipeBranches.size > 3) {
            const oldestFloor = this.swipeBranches.keys().next().value;
            this.swipeBranches.delete(oldestFloor);
        }

        this.rollbackFloor(floorIndex);

        const targetSnap = this.swipeBranches.get(floorIndex)?.get(newKey);
        if (!targetSnap) return false;

        for (const [evId, ev] of targetSnap.events) {
            this.events.set(evId, { ...ev });
        }
        for (const [fId, fact] of targetSnap.facts) {
            this.facts.set(fId, { ...fact });
        }
        for (const [npcId, fId, edge] of targetSnap.edges) {
            if (!this.ensureNpc(npcId)) continue;
            this.knowledgeEdges.get(npcId).set(fId, { ...edge });
        }
        if (targetSnap.presence) {
            this.messagePresence.set(floorIndex, new Set(targetSnap.presence));
        }
        if (targetSnap.covered !== undefined) {
            this.coveredFloors.set(floorIndex, targetSnap.covered);
        }
        if (Array.isArray(targetSnap.coveredPairs)) {
            for (const [pIdx, pStamp] of targetSnap.coveredPairs) {
                if (Number.isInteger(pIdx)) {
                    this.coveredFloors.set(pIdx, pStamp);
                }
            }
        }
        if (Array.isArray(targetSnap.recallLog) && targetSnap.recallLog.length) {
            const restoredMap = new Map();
            for (const [nid, ids] of targetSnap.recallLog) {
                if (Array.isArray(ids) && ids.length) restoredMap.set(nid, new Set(ids));
            }
            if (restoredMap.size > 0) this.recallLog.set(floorIndex, restoredMap);
        }
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
        return true;
    }

    shiftFloorsAfterDelete(deletedIndex) {
        this.rollbackFloor(deletedIndex);
        this.swipeBranches.delete(deletedIndex);

        const orphanedEventIds = new Set();
        for (const [evId, ev] of this.events) {
            if (typeof ev.messageId === 'number' && ev.messageId > deletedIndex) {
                ev.messageId -= 1;
            }
            if (Array.isArray(ev.npcRepair?.refs)) {
                const hadRefs = ev.npcRepair.refs.length > 0;
                ev.npcRepair.refs = ev.npcRepair.refs
                    .filter(([idx]) => idx !== deletedIndex)
                    .map(([idx, stamp]) => [idx > deletedIndex ? idx - 1 : idx, stamp]);
                if (ev.npcRepair.refs.length) {
                    const floors = ev.npcRepair.refs.map(([idx]) => idx);
                    ev.npcRepair.floorRange = [Math.min(...floors), Math.max(...floors)];
                } else if (hadRefs) {
                    orphanedEventIds.add(evId);
                    this.events.delete(evId);
                    continue;
                }
            }
            if (Array.isArray(ev.backfill?.refs)) {
                const hadRefs = ev.backfill.refs.length > 0;
                ev.backfill.refs = ev.backfill.refs
                    .filter(([idx]) => idx !== deletedIndex)
                    .map(([idx, stamp]) => [idx > deletedIndex ? idx - 1 : idx, stamp]);
                // #5: 若某回填事件的所有来源楼层都被删空（例如整段删尾），同步清理该事件与事实，避免残留孤儿事实
                if (hadRefs && ev.backfill.refs.length === 0) {
                    orphanedEventIds.add(evId);
                    this.events.delete(evId);
                    continue;
                }
                if (ev.backfill.refs.length > 0 && ev.messageId === deletedIndex) {
                    ev.messageId = Math.max(...ev.backfill.refs.map(([idx]) => idx));
                }
            }
            if (Array.isArray(ev.coveredPairFloors)) {
                ev.coveredPairFloors = ev.coveredPairFloors
                    .filter(idx => idx !== deletedIndex)
                    .map(idx => (idx > deletedIndex ? idx - 1 : idx));
            }
        }

        const removedFactIds = new Set();
        for (const [fId, fact] of this.facts) {
            if (orphanedEventIds.has(fact.eventId)) {
                removedFactIds.add(fId);
                this.facts.delete(fId);
                continue;
            }
            if (typeof fact.messageId === 'number' && fact.messageId > deletedIndex) {
                fact.messageId -= 1;
            } else if (typeof fact.messageId === 'number' && fact.messageId === deletedIndex) {
                const ev = this.events.get(fact.eventId);
                if (ev?.backfill?.refs?.length) {
                    fact.messageId = Math.max(...ev.backfill.refs.map(([idx]) => idx));
                }
            }
        }
        for (const npcEdges of this.knowledgeEdges.values()) {
            for (const [fId, edge] of npcEdges) {
                if (removedFactIds.has(fId)) {
                    npcEdges.delete(fId);
                    continue;
                }
                if (typeof edge.learnedAtMsg === 'number' && edge.learnedAtMsg > deletedIndex) {
                    edge.learnedAtMsg -= 1;
                }
            }
        }

        const shiftMapKeys = (map) => {
            const next = new Map();
            for (const [k, v] of map) {
                if (k === deletedIndex) continue;
                next.set(k > deletedIndex ? k - 1 : k, v);
            }
            return next;
        };
        this.messagePresence = shiftMapKeys(this.messagePresence);
        this.coveredFloors = shiftMapKeys(this.coveredFloors);
        this.recallLog = shiftMapKeys(this.recallLog);
        if (removedFactIds.size > 0) this.pruneRecallLog({ factIds: removedFactIds });
        // 第三轮#2: 删楼后不仅平移 swipeBranches 键，还必须同步重算快照内部的 event/fact/edge/coveredPairs 楼层坐标
        const shiftIdx = (idx) => (typeof idx === 'number' && idx > deletedIndex ? idx - 1 : idx);
        const rebaseSwipeSnap = (snap) => {
            if (!snap || typeof snap !== 'object') return snap;
            const nextEvents = (Array.isArray(snap.events) ? snap.events : []).map(([evId, ev]) => {
                const nextEv = { ...ev };
                if (typeof nextEv.messageId === 'number') nextEv.messageId = shiftIdx(nextEv.messageId);
                if (Array.isArray(nextEv.coveredPairFloors)) {
                    nextEv.coveredPairFloors = nextEv.coveredPairFloors
                        .filter(idx => idx !== deletedIndex)
                        .map(shiftIdx);
                }
                if (Array.isArray(nextEv.backfill?.refs)) {
                    nextEv.backfill = {
                        ...nextEv.backfill,
                        refs: nextEv.backfill.refs
                            .filter(([idx]) => idx !== deletedIndex)
                            .map(([idx, stamp]) => [shiftIdx(idx), stamp])
                    };
                }
                if (Array.isArray(nextEv.npcRepair?.refs)) {
                    const nextRefs = nextEv.npcRepair.refs
                        .filter(([idx]) => idx !== deletedIndex)
                        .map(([idx, stamp]) => [shiftIdx(idx), stamp]);
                    const fls = nextRefs.map(([idx]) => idx);
                    nextEv.npcRepair = {
                        ...nextEv.npcRepair,
                        refs: nextRefs,
                        ...(fls.length ? { floorRange: [Math.min(...fls), Math.max(...fls)] } : {})
                    };
                }
                return [evId, nextEv];
            });
            const nextFacts = (Array.isArray(snap.facts) ? snap.facts : []).map(([fId, fact]) => [
                fId,
                {
                    ...fact,
                    ...(typeof fact?.messageId === 'number' ? { messageId: shiftIdx(fact.messageId) } : {})
                }
            ]);
            const nextEdges = (Array.isArray(snap.edges) ? snap.edges : []).map(([npcId, fId, edge]) => [
                npcId,
                fId,
                {
                    ...edge,
                    ...(typeof edge?.learnedAtMsg === 'number' ? { learnedAtMsg: shiftIdx(edge.learnedAtMsg) } : {})
                }
            ]);
            const nextCoveredPairs = Array.isArray(snap.coveredPairs)
                ? snap.coveredPairs
                    .filter(([pIdx]) => pIdx !== deletedIndex)
                    .map(([pIdx, pStamp]) => [shiftIdx(pIdx), pStamp])
                : undefined;
            return {
                ...snap,
                events: nextEvents,
                facts: nextFacts,
                edges: nextEdges,
                ...(nextCoveredPairs ? { coveredPairs: nextCoveredPairs } : {})
            };
        };
        const nextSwipes = new Map();
        for (const [k, branchMap] of this.swipeBranches) {
            if (k === deletedIndex) continue;
            const rebasedBranches = new Map();
            for (const [swipeKey, snap] of branchMap) {
                rebasedBranches.set(swipeKey, rebaseSwipeSnap(snap));
            }
            nextSwipes.set(k > deletedIndex ? k - 1 : k, rebasedBranches);
        }
        this.swipeBranches = nextSwipes;
        this.rebuildDerivedIndexes();
        if (this.timeAnchor && Number.isInteger(this.timeAnchor.baseFloor) && this.timeAnchor.baseFloor > deletedIndex) {
            this.timeAnchor.baseFloor -= 1;
        }
        this.recomputeCurrentStoryTime();
    }

    truncateFromFloor(minFloor) {
        const removedEventIds = new Set();
        const pairedFloorsToClear = new Set();
        for (const [evId, ev] of this.events) {
            if (ev.backfill && Array.isArray(ev.backfill.refs)) {
                ev.backfill.refs = ev.backfill.refs.filter(([idx]) => idx < minFloor);
                if (!ev.backfill.refs.length || ev.messageId >= minFloor) {
                    removedEventIds.add(evId);
                    this.events.delete(evId);
                }
            } else if (ev.messageId >= minFloor) {
                removedEventIds.add(evId);
                if (Array.isArray(ev.coveredPairFloors)) {
                    for (const pIdx of ev.coveredPairFloors) {
                        if (Number.isInteger(pIdx)) pairedFloorsToClear.add(pIdx);
                    }
                }
                this.events.delete(evId);
            } else if (Array.isArray(ev.coveredPairFloors)) {
                ev.coveredPairFloors = ev.coveredPairFloors.filter(idx => idx < minFloor);
            }
        }
        const removedFactIds = new Set();
        for (const [fId, fact] of this.facts) {
            if (removedEventIds.has(fact.eventId) || fact.messageId >= minFloor) {
                removedFactIds.add(fId);
                this.facts.delete(fId);
            }
        }
        const removedPairs = new Map();
        for (const [npcId, npcEdges] of this.knowledgeEdges) {
            for (const [fId, edge] of npcEdges) {
                if (removedFactIds.has(fId) || edge.learnedAtMsg >= minFloor) {
                    npcEdges.delete(fId);
                    if (!removedFactIds.has(fId)) {
                        if (!removedPairs.has(npcId)) removedPairs.set(npcId, new Set());
                        removedPairs.get(npcId).add(fId);
                    }
                }
            }
        }
        for (const k of [...this.messagePresence.keys()]) {
            if (k >= minFloor) this.messagePresence.delete(k);
        }
        for (const k of [...this.coveredFloors.keys()]) {
            if (k >= minFloor || pairedFloorsToClear.has(k)) this.coveredFloors.delete(k);
        }
        for (const k of [...this.swipeBranches.keys()]) {
            if (k >= minFloor) this.swipeBranches.delete(k);
        }
        for (const k of [...this.recallLog.keys()]) {
            if (k >= minFloor) this.recallLog.delete(k);
        }
        if (removedFactIds.size > 0 || removedPairs.size > 0) {
            this.pruneRecallLog({ factIds: removedFactIds, removedPairs });
        }
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
    }

    removeFact(factId) {
        const fact = this.resolveFactRef(factId);
        if (!fact) return false;
        this.facts.delete(fact.id);
        for (const npcEdges of this.knowledgeEdges.values()) {
            npcEdges.delete(fact.id);
        }
        this.pruneRecallLog({ factIds: new Set([fact.id]) });
        this.rebuildDerivedIndexes();
        return true;
    }

    revokeKnowledge(npcId, factId) {
        const resolvedNpc = this.resolveNpcId(npcId);
        const fact = this.resolveFactRef(factId);
        const targetId = fact?.id ?? factId;
        const removed = this.knowledgeEdges.get(resolvedNpc)?.delete(targetId) ?? false;
        if (removed) {
            for (const [floor, floorMap] of [...this.recallLog.entries()]) {
                const set = floorMap.get(resolvedNpc);
                if (set) {
                    set.delete(targetId);
                    if (set.size === 0) floorMap.delete(resolvedNpc);
                    if (floorMap.size === 0) this.recallLog.delete(floor);
                }
            }
            this.graphVersion++;
            this._episodeCache?.clear?.();
        }
        return removed;
    }

    /**
     * 将检索结果格式化为注入模型的双界认知边界 XML 提示词块
     */
    buildEpistemicPrompt({ npcId, activeFacts = [], historicalFacts = [], maxPromptChars = 3200, recallOptions = null, outEmittedFacts = null, compactRules = false }) {
        const rOpts = normalizeRecallV2Options(recallOptions ?? this.recallOptions);
        const resolvedNpc = this.resolveNpcId(npcId);
        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        const enrichForSort = (item) => {
            const fact = this.facts.get(item.factId);
            const edge = npcEdges?.get(item.factId);
            return {
                item,
                fact: fact || {
                    id: item.factId,
                    messageId: item.messageId,
                    orderIndex: item.orderIndex ?? 0,
                    timestamp: item.timestamp
                },
                edge: edge || { learnedAtMsg: item.learnedAtMsg }
            };
        };

        const isLiveItem = (item) => !this.isFactSourceDeleted(this.facts.get(item?.factId));
        const sortedActive = activeFacts.filter(isLiveItem).map(enrichForSort).sort(compareFactsChronologically);
        const sortedHist = historicalFacts.filter(isLiveItem).map(enrichForSort).sort(compareFactsChronologically);

        const formatSource = (f) => {
            if (f.sourceType === 'ACTOR') return '亲身经历';
            if (f.sourceType === 'WITNESS') return '亲眼目击';
            if (f.sourceType === 'INFERRED') return '据本人线索推测，尚待证实';
            if (f.sourceType === 'RUMOR_FALSE') return `轻信传言(来自${f.sourceNpc || '他人'})`;
            return `听【${f.sourceNpc || '他人'}】转述(可信度${Math.round((f.confidence ?? 0.8) * 100)}%)`;
        };

        const currentStoryTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const currentFloor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;

        const formatLine = ({ item: f, fact, edge }, i) => {
            const hopTag = f.isHopExpanded ? ' [关联记忆]' : '';
            const shortId = f.shortId || fact?.shortId || f.factId;
            const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
            const conflictNote = f.conflictRumor
                ? `（注：后续曾听闻来自 ${f.conflictRumor.sourceNpc || '他人'} 的冲突传言：“${f.conflictRumor.distortedContent}”，与本人亲历不符/真伪存疑）`
                : '';
            const tomNote = (rOpts.theoryOfMind && f.injectSecondOrder && Array.isArray(f.secondOrderAware) && f.secondOrderAware.length)
                ? `（${f.secondOrderAware.slice(0, 2).map(a => a.label).join('；')}）`
                : '';
            return escapeXmlCloseTags(`${i + 1}. [${timeLabel} | ${formatSource(f)}${hopTag} | id=${shortId}] ${f.effectiveText}${conflictNote}${tomNote}`);
        };

        const timelineHeader = this.timeAnchor?.baseLabel
            ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(this.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
            : '';

        const header = [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory character="${escapeXmlCloseTags(resolvedNpc)}">`,
            `【当前发言角色】：${escapeXmlCloseTags(resolvedNpc)}`,
            ...(timelineHeader ? [timelineHeader] : []),
            `【${escapeXmlCloseTags(resolvedNpc)} 的当前有效认知子图（按事件发生先后从早到晚排列，越靠后越新）】：`
        ].join('\n');

        const footer = (compactRules
            ? [
                `【知情锚定】：仅上述认知子图与亲历上下文为 ${escapeXmlCloseTags(resolvedNpc)} 可见事实；若与全局概要冲突以本块为准，严禁在正文中解释知情原因。`,
                `</epistemic_long_term_memory>`
            ]
            : [
                `【双界认知边界铁律】：`,
                `1. 自身公开设定、常识与日常交谈可自然延续，未进入本轮检索的日常细节不必强演失忆。`,
                `2. 凡未出现在上述认知子图及本人亲历上下文中的他人私密行动、暗格口令或不在场事件，${escapeXmlCloseTags(resolvedNpc)} 一律不知情；严禁凭世界书、全局归档或他人视角脑补泄密；若全局概要与本块冲突，以本块为准。`,
                `3. 在本人得到新证据前，按最后获知的状态行动；仅作内部认知边界约束，严禁在故事正文中机械解释为何知情或不知情。`,
                `</epistemic_long_term_memory>`
            ]).join('\n');

        const selectedActive = [];
        const selectedHist = [];
        const budget = Math.max(0, maxPromptChars - header.length - footer.length - 40);
        let used = 0;

        // 阶段 3 - ⑤ 可选事件段分组标题：仅当同一事件段有 >= 2 条选中事实时插入紧凑标题，且严格计入字符预算
        const epCounts = new Map();
        if (rOpts.episodeHeaders) {
            for (const entry of sortedActive) {
                const epId = entry.item?.episodeId;
                if (epId && entry.item?.episodeTitle) {
                    epCounts.set(epId, (epCounts.get(epId) || 0) + 1);
                }
            }
        }
        let lastEmittedEpId = '';

        for (let i = 0; i < sortedActive.length; i++) {
            const entry = sortedActive[i];
            const epId = entry.item?.episodeId || '';
            const epTitle = entry.item?.episodeTitle || '';
            let headerLine = '';
            if (rOpts.episodeHeaders && epId && epTitle && (epCounts.get(epId) || 0) >= 2 && epId !== lastEmittedEpId) {
                headerLine = escapeXmlCloseTags(`【事件段 · ${epTitle}】`);
            }
            const line = formatLine(entry, i);
            const needed = line.length + 1 + (headerLine ? headerLine.length + 1 : 0);
            if (used + needed <= budget) {
                if (headerLine) {
                    selectedActive.push(headerLine);
                    used += headerLine.length + 1;
                    lastEmittedEpId = epId;
                }
                selectedActive.push(line);
                used += line.length + 1;
                if (Array.isArray(outEmittedFacts)) {
                    outEmittedFacts.push({
                        factId: entry.item.factId,
                        entities: entry.item.entities,
                        rareTerms: entry.item.rareTerms
                    });
                }
            } else if (headerLine && used + line.length + 1 <= budget) {
                selectedActive.push(line);
                used += line.length + 1;
                if (Array.isArray(outEmittedFacts)) {
                    outEmittedFacts.push({
                        factId: entry.item.factId,
                        entities: entry.item.entities,
                        rareTerms: entry.item.rareTerms
                    });
                }
            } else {
                break;
            }
        }

        const histTitle = '\n【该角色已知晓的过往旧状态（按发生先后从早到晚排列，已被新事实取代）】：';
        if (sortedHist.length > 0 && used + histTitle.length < budget) {
            used += histTitle.length;
            for (let i = 0; i < sortedHist.length; i++) {
                const { item, fact, edge } = sortedHist[i];
                const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
                const line = escapeXmlCloseTags(`${i + 1}. [旧记忆@${timeLabel}] ${item.effectiveText}`);
                if (used + line.length + 1 <= budget) {
                    selectedHist.push(line);
                    used += line.length + 1;
                } else {
                    break;
                }
            }
        }

        const activeBlock = selectedActive.length ? selectedActive.join('\n') : '（暂无与当前话题相关的已知事实）';
        const historyBlock = selectedHist.length ? `${histTitle}\n${selectedHist.join('\n')}` : '';

        return [header, activeBlock, historyBlock, footer].filter(Boolean).join('\n');
    }

    async buildSceneEpistemicPrompt(sceneNpcs = [], currentMsgId, queryText = '', options = {}) {
        const { topK = 8, maxPromptChars = 3600, recallOptions = null, outInjectedByNpc = null, outRecallDetails = null, presentNpcs = null, compactRules = false } = options;
        const npcs = [...new Set(sceneNpcs.map(n => this.resolveNpcId(n)).filter(n=>n&&!this.findExcludedNpc(n)))];
        if (!npcs.length) return '';

        // Codex #3 修复：把“需要渲染记忆的角色列表 (npcs)”与“当前观测到的真实同场人员 (observedPresent)”分离
        const observedPresent = Array.isArray(presentNpcs)
            ? [...new Set(presentNpcs.map(n => this.resolveNpcId(n)).filter(n => n && !this.findExcludedNpc(n)))]
            : npcs;

        const factHolders = new Map(); // factId -> { holders: Set<npc>, items: Map<npc, item> }
        for (const npc of npcs) {
            const npcPresentContext = observedPresent.includes(npc) ? observedPresent : [npc];
            const npcMeta = Array.isArray(outRecallDetails) ? {} : null;
            const res = await this.retrieveContextForNpc({
                npcId: npc,
                queryText,
                currentMsgId,
                topK,
                queryContext: { presentNpcs: npcPresentContext },
                recallOptions,
                outMeta: npcMeta
            });
            if (Array.isArray(outRecallDetails)) {
                outRecallDetails.push({
                    npcId: npc,
                    activeFacts: res.activeFacts,
                    historicalFacts: res.historicalFacts,
                    meta: npcMeta
                });
            }
            for (const item of res.activeFacts) {
                if (!factHolders.has(item.factId)) {
                    factHolders.set(item.factId, { holders: new Set(), items: new Map() });
                }
                const entry = factHolders.get(item.factId);
                entry.holders.add(npc);
                entry.items.set(npc, item);
            }
        }

        const sharedEntries = [];
        const privateEntriesByNpc = new Map();
        for (const [factId, { holders, items }] of factHolders) {
            const fact = this.facts.get(factId);
            // Only identical visible propositions may be shared. A distorted
            // account is never promoted to the objective fact or another NPC's account.
            const groups = new Map();
            for (const npc of holders) {
                const item = items.get(npc);
                const edge = this.knowledgeEdges.get(npc)?.get(factId);
                const key = JSON.stringify([item.effectiveText, Boolean(edge?.distortedContent),
                    item.sourceType, item.sourceNpc ?? null, item.confidence ?? null,
                    item.conflictRumor ?? null, Boolean(item.globallyOutdatedButNpcUnaware)]);
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(npc);
            }
            for (const group of groups.values()) {
                const sample = items.get(group[0]);
                const chronologicalFact = fact || { id: factId, messageId: sample.messageId,
                    orderIndex: sample.orderIndex ?? 0, timestamp: sample.timestamp };
                if (group.length >= 2 && !group.some(npc => this.knowledgeEdges.get(npc)?.get(factId)?.distortedContent)) {
                    sharedEntries.push({ factId, holders: new Set(group), sample, fact: chronologicalFact, edge: null });
                    continue;
                }
                for (const npc of group) {
                    const item = items.get(npc);
                    const edge = this.knowledgeEdges.get(npc)?.get(factId) || { learnedAtMsg: item.learnedAtMsg };
                    if (!privateEntriesByNpc.has(npc)) privateEntriesByNpc.set(npc, []);
                    privateEntriesByNpc.get(npc).push({ factId, item, fact: chronologicalFact, edge });
                }
            }
        }

        const currentStoryTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const currentFloor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;

        sharedEntries.sort(compareFactsChronologically);
        const sharedLines = sharedEntries.map(({ factId, holders, sample, fact, edge }) => {
            const shortId = sample.shortId || fact?.shortId || factId;
            const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
            return escapeXmlCloseTags(`- [${timeLabel} | ${[...holders].join('、')} 共知 | id=${shortId}] ${sample.effectiveText}`);
        });

        const rOpts = normalizeRecallV2Options(recallOptions ?? this.recallOptions);
        const privateByNpc = new Map();
        for (const [onlyNpc, entries] of privateEntriesByNpc) {
            entries.sort(compareFactsChronologically);
            privateByNpc.set(onlyNpc, entries.map(({ factId, item, fact, edge }) => {
                const shortId = item.shortId || fact?.shortId || factId;
                const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor);
                const tomNote = (rOpts.theoryOfMind && item.injectSecondOrder && Array.isArray(item.secondOrderAware) && item.secondOrderAware.length)
                    ? `（${item.secondOrderAware.slice(0, 2).map(a => a.label).join('；')}）`
                    : '';
                return escapeXmlCloseTags(`- [${timeLabel} | id=${shortId}] ${item.effectiveText}${tomNote}`);
            }));
        }

        if (!sharedLines.length && !privateByNpc.size) return '';

        const timelineHeader = this.timeAnchor?.baseLabel
            ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(this.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
            : '';
        const header = [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory scene_npcs="${escapeXmlCloseTags(npcs.join(','))}">`,
            ...(timelineHeader ? [timelineHeader] : [])
        ].join('\n');
        const footer = (compactRules
            ? [
                `【群像知情锚定】：共知事实可自然呼应，<private_memory> 仅限对应角色本人知晓；严禁在正文中解释知情原因。`,
                `</epistemic_long_term_memory>`
            ]
            : [
                `【多角色群像知情边界】：`,
                `1. 仅上方标注的共知事实可由同场知情角色自然呼应；<private_memory> 内事实仅限对应角色本人知晓，其余角色严禁借用。`,
                `2. 所有记忆均已按事件发生先后从早到晚排列（越靠后越新）；仅作内部认知边界约束，严禁在故事正文中机械解释为何知情或不知情。`,
                `</epistemic_long_term_memory>`
            ]).join('\n');

        const bodyParts = [];
        let budget = Math.max(0, maxPromptChars - header.length - footer.length - 40);
        // Codex #8 修复：仅追踪真正通过字符预算并实际发射进最终提示词的条目
        const emittedTracker = outInjectedByNpc instanceof Map ? new Map() : null;
        const recordEmitted = (npcId, item) => {
            if (!emittedTracker || !npcId || !item?.factId) return;
            if (!emittedTracker.has(npcId)) emittedTracker.set(npcId, new Map());
            const m = emittedTracker.get(npcId);
            if (!m.has(item.factId)) {
                m.set(item.factId, { factId: item.factId, entities: item.entities, rareTerms: item.rareTerms });
            }
        };

        if (sharedLines.length) {
            const block = ['【同场角色共有事实（按发生先后从早到晚排列）】：', ...sharedLines].join('\n');
            if (block.length <= budget) {
                bodyParts.push(block);
                budget -= block.length + 1;
                if (emittedTracker) {
                    for (const se of sharedEntries) {
                        const holderItems = factHolders.get(se.factId)?.items;
                        for (const h of se.holders) recordEmitted(h, holderItems?.get(h) || se.sample);
                    }
                }
            } else {
                const kept = ['【同场角色共有事实（按发生先后从早到晚排列）】：'];
                for (let idx = 0; idx < sharedLines.length; idx++) {
                    const l = sharedLines[idx];
                    if (kept.join('\n').length + l.length + 1 <= budget) {
                        kept.push(l);
                        if (emittedTracker) {
                            const se = sharedEntries[idx];
                            const holderItems = factHolders.get(se.factId)?.items;
                            for (const h of se.holders) recordEmitted(h, holderItems?.get(h) || se.sample);
                        }
                    }
                }
                if (kept.length > 1) {
                    const s = kept.join('\n');
                    bodyParts.push(s);
                    budget -= s.length + 1;
                }
            }
        }

        for (const [npc, lines] of privateByNpc) {
            const rawEntries = privateEntriesByNpc.get(npc) || [];
            const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
            const tagClose = `</private_memory>`;
            const inner = [];
            const keptItems = [];
            let used = tagOpen.length + tagClose.length + 2;
            for (let idx = 0; idx < lines.length; idx++) {
                const l = lines[idx];
                if (used + l.length + 1 <= budget) {
                    inner.push(l);
                    used += l.length + 1;
                    if (rawEntries[idx]?.item) keptItems.push(rawEntries[idx].item);
                }
            }
            if (inner.length) {
                const block = `${tagOpen}\n${inner.join('\n')}\n${tagClose}`;
                bodyParts.push(block);
                budget -= block.length + 1;
                if (emittedTracker) {
                    for (const it of keptItems) recordEmitted(npc, it);
                }
            }
        }

        if (emittedTracker) {
            for (const [npcId, mapByFact] of emittedTracker) {
                outInjectedByNpc.set(npcId, Array.from(mapByFact.values()));
            }
        }

        return [header, ...bodyParts, footer].filter(Boolean).join('\n');
    }

    getLegacyUnboundVectors(expectedDim) {
        const list = [];
        for (const fact of this.facts.values()) {
            if (fact.embedding && !fact.embeddingSpace && fact.content?.trim().length >= 8) {
                if (!expectedDim || fact.embedding.length === expectedDim) {
                    list.push({
                        id: fact.id,
                        content: fact.content,
                        embedding: fact.embedding,
                        embeddingSpace: fact.embeddingSpace
                    });
                }
            }
        }
        return list;
    }

    bindLegacyEmbeddingSpace(spaceId, expectedDim) {
        if (!spaceId) return 0;
        let bound = 0;
        for (const fact of this.facts.values()) {
            if (fact.embedding && !fact.embeddingSpace && (!expectedDim || fact.embedding.length === expectedDim)) {
                fact.embeddingSpace = spaceId;
                bound++;
            }
        }
        return bound;
    }

    serialize({ binaryEmbeddings = false, includeEmbeddings = true } = {}) {
        const exportVec = vec => (!includeEmbeddings || !vec ? null : (binaryEmbeddings ? vec : Array.from(vec)));
        const serializeFact = (v) => {
            const { _termsCache, embedding, embeddingSpace, ...rest } = v;
            if (!includeEmbeddings) return rest;
            return {
                ...rest,
                ...(embeddingSpace !== undefined && { embeddingSpace }),
                embedding: exportVec(embedding)
            };
        };
        const serializeEdge = (e) => {
            const { _termsCache, distortedEmbedding, distortedEmbeddingSpace, ...rest } = e;
            if (!includeEmbeddings) return rest;
            return {
                ...rest,
                ...(distortedEmbeddingSpace !== undefined && { distortedEmbeddingSpace }),
                ...(distortedEmbedding && { distortedEmbedding: exportVec(distortedEmbedding) })
            };
        };
        return {
            factSeq: this.factSeq,
            ...(this.excludedNpcs.size ? {excludedNpcs:[...this.excludedNpcs.values()].map(n=>({...n,aliases:[...n.aliases]}))} : {}),
            npcs: Array.from(this.npcs.entries()),
            entities: Array.from(this.entities.entries()).map(([k, set]) => [k, Array.from(set)]),
            events: Array.from(this.events.entries()),
            facts: Array.from(this.facts.entries()).map(([k, v]) => [k, serializeFact(v)]),
            knowledgeEdges: Array.from(this.knowledgeEdges.entries()).map(([npcId, edgeMap]) => [
                npcId,
                Array.from(edgeMap.entries()).map(([fid, e]) => [fid, serializeEdge(e)])
            ]),
            messagePresence: Array.from(this.messagePresence.entries()).map(([msgId, set]) => [
                msgId,
                Array.from(set)
            ]),
            coveredFloors: Array.from(this.coveredFloors.entries()),
            ...(this.recallLog.size ? {
                recallLog: Array.from(this.recallLog.entries()).map(([floor, npcMap]) => [
                    floor,
                    Array.from(npcMap.entries()).map(([nid, set]) => [nid, Array.from(set)])
                ])
            } : {}),
            ...(this.timeAnchor ? { timeAnchor: { ...this.timeAnchor } } : {}),
            swipeBranches: Array.from(this.swipeBranches.entries()).map(([floor, branchMap]) => [
                floor,
                Array.from(branchMap.entries()).map(([swipeId, snap]) => [
                    swipeId,
                    {
                        events: snap.events,
                        facts: snap.facts.map(([fid, f]) => [fid, serializeFact(f)]),
                        edges: snap.edges.map(([nid, fid, e]) => [nid, fid, serializeEdge(e)]),
                        presence: snap.presence ? Array.from(snap.presence) : null,
                        covered: snap.covered,
                        ...(Array.isArray(snap.coveredPairs) ? { coveredPairs: snap.coveredPairs } : {}),
                        ...(Array.isArray(snap.recallLog) && snap.recallLog.length ? { recallLog: snap.recallLog } : {})
                    }
                ])
            ])
        };
    }

    deserialize(data) {
        if (!data) return;
        this.excludedNpcs = new Map();
        this.npcs = new Map(data.npcs || []);
        this.entities = new Map((data.entities || []).map(([k, arr]) => [k, new Set(arr)]));
        this.events = new Map(data.events || []);
        let maxSeq = Number.isFinite(data.factSeq) ? data.factSeq : 0;
        this.facts = new Map((data.facts || []).map(([k, v]) => {
            const shortId = v.shortId || (/^f\d+$/.test(v.id) ? v.id : null);
            if (shortId) {
                const m = /^f(\d+)$/.exec(shortId);
                if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
            }
            return [
                k,
                {
                    ...v,
                    orderIndex: Number.isInteger(v.orderIndex) ? v.orderIndex : 0,
                    ...(shortId && { shortId }),
                    embedding: v.embedding ? new Float32Array(v.embedding) : null
                }
            ];
        }));
        this.factSeq = maxSeq;
        this.factsByFloor = new Map();
        for (const fact of this.facts.values()) {
            if (!this.factsByFloor.has(fact.messageId)) this.factsByFloor.set(fact.messageId, new Set());
            this.factsByFloor.get(fact.messageId).add(fact.id);
        }
        this.knowledgeEdges = new Map((data.knowledgeEdges || []).map(([npcId, arr]) => [
            npcId,
            new Map(arr.map(([fid, e]) => [
                fid,
                {
                    ...e,
                    ...(e.distortedEmbedding && { distortedEmbedding: new Float32Array(e.distortedEmbedding) })
                }
            ]))
        ]));
        this.messagePresence = new Map((data.messagePresence || []).map(([msgId, arr]) => [
            Number(msgId),
            new Set(arr)
        ]));
        this.coveredFloors = new Map(data.coveredFloors || []);
        this.recallLog = new Map();
        if (Array.isArray(data.recallLog)) {
            for (const [floorRaw, npcArr] of data.recallLog) {
                const floor = Number(floorRaw);
                if (!Number.isInteger(floor) || floor < 0 || !Array.isArray(npcArr)) continue;
                const floorMap = new Map();
                for (const [nid, ids] of npcArr) {
                    if (typeof nid === 'string' && Array.isArray(ids) && ids.length) {
                        floorMap.set(nid, new Set(ids));
                    }
                }
                if (floorMap.size > 0) this.recallLog.set(floor, floorMap);
            }
        }
        this.timeAnchor = data.timeAnchor && typeof data.timeAnchor === 'object'
            ? { ...data.timeAnchor }
            : null;
        this.swipeBranches = new Map((data.swipeBranches || []).map(([floor, branches]) => [
            Number(floor),
            new Map((branches || []).map(([swipeId, snap]) => [
                String(swipeId),
                {
                    events: snap.events || [],
                    facts: (snap.facts || []).map(([fid, f]) => [
                        fid,
                        { ...f, embedding: f.embedding ? new Float32Array(f.embedding) : null }
                    ]),
                    edges: (snap.edges || []).map(([nid, fid, e]) => [
                        nid,
                        fid,
                        {
                            ...e,
                            ...(e.distortedEmbedding && { distortedEmbedding: new Float32Array(e.distortedEmbedding) })
                        }
                    ]),
                    presence: snap.presence ? new Set(snap.presence) : null,
                    covered: snap.covered,
                    ...(Array.isArray(snap.coveredPairs)
                        ? { coveredPairs: snap.coveredPairs.map(([pIdx, pStamp]) => [Number(pIdx), pStamp]) }
                        : {}),
                    ...(Array.isArray(snap.recallLog) && snap.recallLog.length
                        ? { recallLog: snap.recallLog.map(([nid, ids]) => [nid, Array.isArray(ids) ? [...ids] : []]) }
                        : {})
                }
            ]))
        ]));
        for (const record of Array.isArray(data.excludedNpcs) ? data.excludedNpcs : []) this.excludeNpcRecord(record);
        this.graphVersion++;
        this._episodeCache?.clear?.();
        this.recomputeCurrentStoryTime();
    }
}
