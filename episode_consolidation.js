// Same-scene same-knower episode consolidation and on-demand detail drill-down.
// Strict epistemic boundary: only facts with an identical live knower signature
// (no distorted content, no rumors, no inferences, no active open clues/promises,
// and never isCore) may be folded into a reversible episode overview.
import { normalizeStoryTime, parseStoryDayKey, words } from './graph_primitives.js';
import { extractLastJsonPayload } from './model_json.js';
import { DEFAULT_INLINE_CONSOLIDATION_TEMPLATE, interpolatePromptTemplate, resolveCustomPrompt } from './prompt_registry.js';

const SHORT_DIGIT_NOISE_RE = /^\d{1,2}$/;

export const DRILL_GENERIC_BLACKLIST = new Set([
    '离开', '看见', '看到', '知道', '觉得', '回答', '询问', '告诉', '开始', '继续',
    '已经', '没有', '时候', '地方', '说道', '表示', '决定', '发现', '出现', '进行',
    '发生', '使用', '认为', '希望', '需要', '准备', '经过', '来到', '回到', '走进',
    '走出', '看着', '听着', '说着', '笑着', '点头', '摇头', '起来', '下去', '出来',
    '进去', '过来', '过去', '什么', '怎么', '为什么', '哪里', '这里', '那里', '这样',
    '那样', '自己', '大家', '我们', '你们', '他们', '她们', '刚才', '昨晚', '今天',
    '昨天', '明天', '现在', '以前', '以后', '之前', '之后', '当时', '突然', '立刻',
    '上午', '下午', '早上', '晚上', '中午', '傍晚', '凌晨', '半夜', '清晨', '夜里', '白天',
    '今晚', '今早', '明早', '昨夜', '前晚', '讨论', '安排', '计划', '打算', '事情', '情况', '问题',
    '马上', '一直', '一起', '一下', '一些', '一点', '很多', '非常', '十分', '真的',
    '确实', '可能', '应该', '必须', '可以', '不能', '不会', '不是', '就是', '还是',
    '或者', '但是', '不过', '因为', '所以', '如果', '虽然', '然后', '接着', '于是'
]);

function hasActiveCommitmentOnFact(graph, factId) {
    if (!graph?.commitments?.size) return false;
    for (const c of graph.commitments.values()) {
        if (!c) continue;
        if (['fulfilled', 'cancelled', 'breached'].includes(c.status)) continue;
        if (c.factId === factId) return true;
        if (Array.isArray(c.history) && c.history.some(h => h?.factId === factId)) return true;
    }
    return false;
}

export function computeFactKnowersSignature(graph, factId, asOfFloor = Infinity) {
    const fact = graph?.facts?.get(factId);
    if (!fact) return null;
    if (fact.isEpisode || fact.consolidatedInto || fact.isCore || fact.supersededBy) return null;
    if (fact.identityQuote === false || graph.isFactSourceDeleted?.(fact)) return null;
    if (fact.narrative?.status === 'open') return null;
    if (hasActiveCommitmentOnFact(graph, fact.id)) return null;

    const parts = [];
    for (const [npcId, npcEdges] of graph.knowledgeEdges || []) {
        if (graph.archivedNpcs?.has(npcId)) continue;
        if (!npcEdges?.has(factId)) continue;
        const edge = typeof graph._evidenceAt === 'function'
            ? graph._evidenceAt(npcId, factId, asOfFloor)
            : npcEdges.get(factId);
        if (!edge || edge.forgotten) continue;
        if (edge.distortedContent || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'INFERRED' || edge.conflictRumor) {
            return null;
        }
        const learnedKey = edge.learnedAtMsg === fact.messageId ? '0' : String(edge.learnedAtMsg ?? '');
        const normSource = (edge.sourceType === 'ACTOR' || edge.sourceType === 'WITNESS') ? 'DIRECT' : edge.sourceType;
        parts.push({
            npcId,
            part: `${npcId}:${normSource}:${edge.sourceNpc || ''}:${learnedKey}`
        });
    }
    if (parts.length === 0) return null;
    parts.sort((a, b) => (a.npcId < b.npcId ? -1 : a.npcId > b.npcId ? 1 : 0));
    return parts.map(p => p.part).join('|');
}

export function findPendingConsolidationGroups(graph, {
    visibleFullFloors = null,
    currentMsgId = Infinity,
    minFacts = 4,
    maxFacts = 16,
    failedKeys = null,
    includeCooldown = false
} = {}) {
    if (!graph?.facts?.size) return [];
    const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
    const eligible = [];
    for (const f of graph.facts.values()) {
        if (!Number.isInteger(f.messageId) || f.messageId < 0) continue;
        if (f.isEpisode || f.consolidatedInto || f.isCore || f.supersededBy) continue;
        if (f.identityQuote === false || graph.isFactSourceDeleted?.(f)) continue;
        const outsideVisible = hasVisibleFilter
            ? !visibleFullFloors.has(f.messageId)
            : f.messageId <= (currentMsgId - 6);
        if (!outsideVisible) continue;
        const sig = computeFactKnowersSignature(graph, f.id, currentMsgId);
        if (!sig) continue;
        eligible.push({ fact: f, sig });
    }
    if (!eligible.length) return [];

    eligible.sort((a, b) => (a.fact.messageId - b.fact.messageId) || ((a.fact.orderIndex ?? 0) - (b.fact.orderIndex ?? 0)));

    const curYear = parseStoryDayKey(graph.timeAnchor?.currentLabel || graph.timeAnchor?.baseLabel || '')?.year ?? null;
    const getLocation = (fact) => (graph.events.get(fact?.eventId)?.location || '').trim();
    const isSameDayOrClose = (fA, fB) => {
        if (fA.messageId === fB.messageId) return true;
        const dA = parseStoryDayKey(fA.timestamp, curYear);
        const dB = parseStoryDayKey(fB.timestamp, curYear);
        if (dA && dB && dA.kind === dB.kind) {
            return dA.kind === 'day' ? dA.day === dB.day : dA.epochDays === dB.epochDays;
        }
        return Math.abs(fA.messageId - fB.messageId) <= 8;
    };
    const isSameCoreLoc = (locA, locB, fA, fB) => {
        if (locA && locB) {
            return locA === locB || (locA.length >= 2 && locB.length >= 2 && (locA.includes(locB) || locB.includes(locA)));
        }
        return Math.abs(fA.messageId - fB.messageId) <= 4;
    };

    const openBuckets = [];
    for (const { fact, sig } of eligible) {
        const loc = getLocation(fact);
        let targetBucket = null;
        for (let i = openBuckets.length - 1; i >= 0; i--) {
            const b = openBuckets[i];
            if (b.sig !== sig) continue;
            if (Math.abs(fact.messageId - b.lastFact.messageId) > 10) continue;
            if (isSameDayOrClose(b.lastFact, fact) && isSameCoreLoc(b.lastLoc, loc, b.lastFact, fact)) {
                targetBucket = b;
                break;
            }
        }
        if (targetBucket) {
            targetBucket.facts.push(fact);
            targetBucket.lastFact = fact;
            if (loc) targetBucket.lastLoc = loc;
        } else {
            openBuckets.push({ sig, facts: [fact], lastFact: fact, lastLoc: loc });
        }
    }

    const groups = [];
    const step = Math.max(2, Number(maxFacts) || 16);
    const minCount = Math.max(2, Number(minFacts) || 4);
    for (const bucket of openBuckets) {
        for (let i = 0; i < bucket.facts.length; i += step) {
            const chunk = bucket.facts.slice(i, i + step);
            if (chunk.length < minCount) continue;
            const floorRange = [chunk[0].messageId, chunk[chunk.length - 1].messageId];
            const key = `${bucket.sig}::${floorRange[0]}~${floorRange[1]}`;
            const cooledDown = Boolean(graph.consolidationCooldownKeys?.has(key));
            const cooldownAttempts = Number(graph.consolidationAttempts?.get(key) || 0);
            if ((!includeCooldown && cooledDown) || failedKeys?.has(key)) continue;
            const knowers = bucket.sig.split('|').map(p => p.split(':')[0]).filter(Boolean);
            const firstTime = normalizeStoryTime(chunk[0].timestamp);
            const lastTime = normalizeStoryTime(chunk[chunk.length - 1].timestamp);
            const timeRangeLabel = firstTime && lastTime
                ? (firstTime === lastTime ? firstTime : `${firstTime} ~ ${lastTime}`)
                : `第${floorRange[0]}~${floorRange[1]}楼`;
            const locCounts = new Map();
            for (const cf of chunk) {
                const l = getLocation(cf);
                if (l) locCounts.set(l, (locCounts.get(l) || 0) + 1);
            }
            let location = '';
            let bestLocCount = 0;
            for (const [l, cnt] of locCounts) {
                if (cnt > bestLocCount) { bestLocCount = cnt; location = l; }
            }
            groups.push({ key, knowers, facts: chunk, floorRange, timeRangeLabel, location, cooledDown, cooldownAttempts });
        }
    }

    groups.sort((a, b) => (b.floorRange[1] - a.floorRange[1]) || (b.floorRange[0] - a.floorRange[0]));
    return groups;
}

export function clearConsolidationCooldown(graph, groupKey = null) {
    if (!graph) return 0;
    if (groupKey) {
        const hadCooldown = Boolean(graph.consolidationCooldownKeys?.delete(groupKey));
        graph.consolidationAttempts?.delete(groupKey);
        return hadCooldown ? 1 : 0;
    }
    const cooledCount = graph.consolidationCooldownKeys?.size || 0;
    graph.consolidationCooldownKeys?.clear();
    graph.consolidationAttempts?.clear();
    return cooledCount;
}

export function summarizePendingConsolidationGroups(allGroups = [], { targetNpcs = null, inlineConsolidateEnabled = true } = {}) {
    const groups = Array.isArray(allGroups) ? allGroups : [];
    const inlineOn = inlineConsolidateEnabled !== false;

    let autoEligibleCount = 0;
    let sceneDeferredCount = 0;
    let cooledDownCount = 0;
    let inlineDisabledCount = 0;
    let totalFacts = 0;

    for (const g of groups) {
        totalFacts += (g.facts?.length || 0);
        if (g.cooledDown) {
            cooledDownCount++;
            continue;
        }
        if (!inlineOn) {
            inlineDisabledCount++;
            continue;
        }
        if (targetNpcs == null) {
            autoEligibleCount++;
        } else if (Array.isArray(targetNpcs)) {
            const targets = targetNpcs.filter(Boolean);
            if (targets.length > 0 && targets.every(id => g.knowers?.includes(id))) {
                autoEligibleCount++;
            } else {
                sceneDeferredCount++;
            }
        } else {
            autoEligibleCount++;
        }
    }

    return {
        pendingGroups: groups,
        pendingCount: groups.length,
        pendingFactsCount: totalFacts,
        autoEligibleCount,
        sceneDeferredCount,
        cooledDownCount,
        inlineDisabledCount,
        inlineConsolidateEnabled: inlineOn
    };
}

const LATIN_CODE_RE = /[a-z]{1,8}[-_]?\d{2,}/gi;
const HAN_CODE_RE = /\p{Script=Han}{2}\d{2,}/gu;
const LONG_NUM_RE = /(?<![a-z0-9])\d{3,}(?![a-z0-9])/gi;
const UNIT_SUFFIX_RE = /[天日楼层月年时分秒点刻次轮回排批份张枚把本条封只个位名元块米斤克升岁]/u;
const TIME_PREFIX_HAN_RE = /^(?:第|共|约|近|逾|满|超|前|后|过|隔|持续|共计|一共|大约|历时|上午|下午|中午|晚上|夜里|清晨|凌晨|傍晚|夜晚|白昼|夜间|公元|纪元|新历|旧历|农历)/u;
const QUOTED_PHRASE_RE = /[“「『"]([^”」』"\n]{2,40})[”」』"]/gu;
const SECRET_VALUE_RE = /(?:暗号|口令|密码|密令|凭证|编号|代号|暗语|通行证|密匙|密钥)(?:是|为|叫|写着|写有|刻着|标着|乃)?[：:"“「『]?([\p{L}\p{N}_-]{2,20})/gu;

function normLeakText(text) {
    return String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

function extractCodeTokens(text) {
    const norm = normLeakText(text);
    const out = new Set();
    for (const m of norm.matchAll(LATIN_CODE_RE)) {
        out.add(m[0]);
    }
    for (const m of norm.matchAll(HAN_CODE_RE)) {
        const tok = m[0];
        const nextChar = norm[(m.index ?? 0) + tok.length] || '';
        if (UNIT_SUFFIX_RE.test(nextChar) || TIME_PREFIX_HAN_RE.test(tok)) continue;
        out.add(tok);
    }
    for (const m of norm.matchAll(LONG_NUM_RE)) {
        const tok = m[0];
        const prevChar = norm[(m.index ?? 0) - 1] || '';
        const nextChar = norm[(m.index ?? 0) + tok.length] || '';
        if (/^(?:19|20)\d{2}$/.test(tok) && nextChar === '年') continue;
        if (prevChar === '第' || UNIT_SUFFIX_RE.test(nextChar)) continue;
        out.add(tok);
    }
    return out;
}

function extractDistinctiveWords(text) {
    const out = new Set();
    for (const w of words(text)) {
        const cleanW = normLeakText(w);
        if (cleanW.length < 2 || SHORT_DIGIT_NOISE_RE.test(cleanW) || DRILL_GENERIC_BLACKLIST.has(cleanW)) continue;
        out.add(cleanW);
    }
    return out;
}

function buildAllowedConsolidationCorpus(graph, validChildren, knowers) {
    const allowedChunks = [];
    for (const c of validChildren) {
        allowedChunks.push(c.content || '', c.anchor || '', c.timestamp || '');
        if (Array.isArray(c.entities)) allowedChunks.push(...c.entities);
        if (Array.isArray(c.keywords)) allowedChunks.push(...c.keywords);
        const evLoc = graph.events?.get(c.eventId)?.location;
        if (evLoc) allowedChunks.push(evLoc);
    }
    for (const npcId of knowers) {
        allowedChunks.push(npcId);
        const npc = graph.npcs?.get(npcId);
        if (npc?.name) allowedChunks.push(npc.name);
        if (Array.isArray(npc?.aliases)) allowedChunks.push(...npc.aliases);
    }
    return normLeakText(allowedChunks.join(' '));
}

function hasPrivateSummaryLeak(graph, cleanSummary, validChildren, knowers, allowedNorm, { location = '', timeRange = '' } = {}) {
    const summaryText = [cleanSummary, location, timeRange].filter(Boolean).join(' ');
    const summaryNorm = normLeakText(summaryText);
    if (!summaryNorm) return false;

    const validChildIds = new Set(validChildren.map(c => c.id));
    const knowerSet = new Set(knowers);
    const allowedWords = extractDistinctiveWords(allowedNorm);
    const allowedCodes = extractCodeTokens(allowedNorm);
    const summaryWords = extractDistinctiveWords(summaryNorm);
    const summaryCodes = extractCodeTokens(summaryNorm);

    // 1. Any high-entropy code/serial token in summary not grounded in validChildren is rejected.
    for (const code of summaryCodes) {
        if (!allowedCodes.has(code) && !allowedNorm.includes(code)) return true;
    }

    // 2. Reject introducing any other registered NPC not grounded in validChildren/knowers.
    for (const [npcId, npc] of graph.npcs || []) {
        if (knowerSet.has(npcId)) continue;
        const labels = [npcId, npc?.name, ...(Array.isArray(npc?.aliases) ? npc.aliases : [])]
            .map(normLeakText)
            .filter(l => l.length >= 2 && !allowedNorm.includes(l));
        if (labels.some(l => summaryNorm.includes(l))) return true;
    }

    // 3. Scan every non-deleted, non-episode fact NOT shared by every knower in this episode group.
    const knowerKnowsFact = (npcId, factId) => {
        if (typeof graph.knowledgeAt === 'function') return Boolean(graph.knowledgeAt(npcId, factId));
        const edge = graph.knowledgeEdges?.get(npcId)?.get(factId);
        return Boolean(edge && !edge.forgotten);
    };
    const isSharedWithAllKnowers = (factId) => knowers.every(npcId => knowerKnowsFact(npcId, factId));

    for (const other of graph.facts?.values() || []) {
        if (!other || other.isEpisode || validChildIds.has(other.id)) continue;
        if (other.identityQuote === false || graph.isFactSourceDeleted?.(other)) continue;
        if (isSharedWithAllKnowers(other.id)) continue;

        const privateMeta = [
            ...(Array.isArray(other.entities) ? other.entities : []),
            ...(Array.isArray(other.keywords) ? other.keywords : []),
            other.anchor || ''
        ].map(normLeakText).filter(tok =>
            tok.length >= 2 &&
            !SHORT_DIGIT_NOISE_RE.test(tok) &&
            !DRILL_GENERIC_BLACKLIST.has(tok) &&
            !allowedNorm.includes(tok)
        );
        if (privateMeta.some(tok => summaryNorm.includes(tok))) return true;

        const otherNorm = normLeakText(other.content);
        if (!otherNorm) continue;

        for (const code of extractCodeTokens(otherNorm)) {
            if (!allowedNorm.includes(code) && summaryNorm.includes(code)) return true;
        }
        for (const m of otherNorm.matchAll(QUOTED_PHRASE_RE)) {
            const q = normLeakText(m[1]);
            if (q.length >= 2 && !allowedNorm.includes(q) && summaryNorm.includes(q)) return true;
        }
        for (const m of otherNorm.matchAll(SECRET_VALUE_RE)) {
            const v = normLeakText(m[1]);
            if (v.length >= 2 && !allowedNorm.includes(v) && summaryNorm.includes(v)) return true;
        }

        let novelHits = 0;
        for (const w of extractDistinctiveWords(otherNorm)) {
            if (!allowedWords.has(w) && !allowedNorm.includes(w) && summaryWords.has(w)) {
                novelHits++;
                if (novelHits >= 2) return true;
            }
        }
    }

    // 4. Reject private profile secrets (codes) not grounded in validChildren.
    for (const npc of graph.npcs?.values() || []) {
        const pt = normLeakText(npc?.profile?.privateTraits);
        if (!pt) continue;
        for (const code of extractCodeTokens(pt)) {
            if (!allowedNorm.includes(code) && summaryNorm.includes(code)) return true;
        }
    }

    return false;
}

export function applyEpisodeConsolidation(graph, {
    childIds = [],
    summary = '',
    timestamp = '',
    timeRange = '',
    location = '',
    keywords = [],
    entities = [],
    createdAtMsgId = null,
    skipEmbedding = false,
    expectedKnowersSig = '',
    allowedChildIds = null
} = {}) {
    const cleanSummary = typeof summary === 'string' ? summary.trim() : '';
    if (cleanSummary.length < 10) return null;
    if (!Array.isArray(childIds) || childIds.length < 2) return null;

    const allowedSet = allowedChildIds instanceof Set
        ? allowedChildIds
        : (Array.isArray(allowedChildIds) ? new Set(allowedChildIds) : null);

    // Atomic verification: NEVER silently drop an unresolved, ineligible,
    // out-of-scope, or mismatched-knower child whose private text may still live in summary.
    const seenIds = new Set();
    const validChildren = [];
    let commonSig = '';
    for (const cid of childIds) {
        const f = graph.resolveFactRef(cid);
        if (!f) return null;
        if (seenIds.has(f.id)) continue;
        seenIds.add(f.id);
        if (allowedSet && !allowedSet.has(f.id)) return null;
        const sig = computeFactKnowersSignature(graph, f.id);
        if (!sig) return null;
        if (expectedKnowersSig && sig !== expectedKnowersSig) return null;
        if (!commonSig) commonSig = sig;
        else if (sig !== commonSig) return null;
        validChildren.push(f);
    }
    if (!commonSig || validChildren.length < 2) return null;

    const knowers = commonSig.split('|').map(p => p.split(':')[0]).filter(Boolean);
    if (!knowers.length) return null;

    const allowedNorm = buildAllowedConsolidationCorpus(graph, validChildren, knowers);
    if (hasPrivateSummaryLeak(graph, cleanSummary, validChildren, knowers, allowedNorm, { location, timeRange })) {
        return null;
    }

    validChildren.sort((a, b) => (a.messageId - b.messageId) || ((a.orderIndex ?? 0) - (b.orderIndex ?? 0)));
    const firstChild = validChildren[0];
    const lastChild = validChildren[validChildren.length - 1];
    const minFloor = firstChild.messageId;
    const maxFloor = lastChild.messageId;
    const floorRange = [minFloor, maxFloor];

    const rawTimeRange = typeof timeRange === 'string' ? timeRange.trim() : '';
    const rawTs = typeof timestamp === 'string' ? timestamp.trim() : '';
    const firstNormTime = normalizeStoryTime(firstChild.timestamp);
    const lastNormTime = normalizeStoryTime(lastChild.timestamp);
    const derivedTimeRange = firstNormTime && lastNormTime
        ? (firstNormTime === lastNormTime ? firstNormTime : `${firstNormTime} ~ ${lastNormTime}`)
        : '';
    const timeRangeLabel = rawTimeRange || rawTs || derivedTimeRange || `第${minFloor}~${maxFloor}楼`;
    const epTimestamp = timeRangeLabel || lastChild.timestamp || `第${maxFloor}楼`;

    // Model-supplied entities/keywords are accepted only if grounded in validChildren.
    const groundedExtraEntities = (Array.isArray(entities) ? entities : []).filter(ent =>
        typeof ent === 'string' && ent.trim() && allowedNorm.includes(normLeakText(ent))
    );
    const groundedExtraKeywords = (Array.isArray(keywords) ? keywords : []).filter(k =>
        typeof k === 'string' && k.trim() && allowedNorm.includes(normLeakText(k))
    );

    const mergedEntities = [...new Set([
        ...groundedExtraEntities,
        ...validChildren.flatMap(c => Array.isArray(c.entities) ? c.entities : [])
    ].map(ent => {
        if (typeof ent !== 'string') return '';
        const trimmed = ent.trim();
        if (!trimmed) return '';
        const resolved = graph.resolveNpcId(trimmed);
        return graph.npcs.has(resolved) ? resolved : trimmed;
    }).filter(Boolean))];

    const mergedKeywords = [...new Set([
        ...groundedExtraKeywords,
        ...validChildren.flatMap(c => Array.isArray(c.keywords) ? c.keywords : [])
    ].filter(k => typeof k === 'string' && k.trim()).map(k => k.trim()))];

    const shortId = graph.nextShortId();
    let epId = `ep_${minFloor}_${maxFloor}_${shortId}`;
    while (graph.facts.has(epId)) epId += '_x';

    const episodeFact = {
        id: epId,
        shortId,
        eventId: lastChild.eventId,
        messageId: maxFloor,
        orderIndex: (Number.isInteger(lastChild.orderIndex) ? lastChild.orderIndex : 0) + 1,
        timestamp: epTimestamp,
        timeRangeLabel,
        floorRange,
        isEpisode: true,
        isCore: false,
        narratorBackground: false,
        childFactIds: validChildren.map(c => c.id),
        createdAtMsgId: Number.isInteger(createdAtMsgId) ? createdAtMsgId : null,
        content: cleanSummary,
        anchor: (typeof location === 'string' && location.trim()) ? location.trim() : (graph.events.get(lastChild.eventId)?.location || ''),
        entities: mergedEntities,
        keywords: mergedKeywords,
        supersededBy: null,
        supersedesFactId: null,
        isSecret: validChildren.some(c => Boolean(c.isSecret)),
        subtle: false,
        inferenceTarget: false,
        requiresAbilities: [],
        embedding: null,
        embeddingSpace: null
    };

    graph.facts.set(epId, episodeFact);
    if (!graph.factsByFloor.has(maxFloor)) graph.factsByFloor.set(maxFloor, new Set());
    graph.factsByFloor.get(maxFloor).add(epId);
    for (const ent of mergedEntities) {
        if (!graph.entities.has(ent)) graph.entities.set(ent, new Set());
        graph.entities.get(ent).add(epId);
    }

    for (const npcId of knowers) {
        const npcEdges = graph.knowledgeEdges.get(npcId);
        if (!npcEdges) continue;
        let bestSourceType = 'WITNESS';
        let bestSourceNpc = null;
        let maxLearnedAt = maxFloor;
        let maxConf = 0;
        let first = true;
        for (const c of validChildren) {
            const ce = typeof graph._evidenceAt === 'function' ? graph._evidenceAt(npcId, c.id) : npcEdges.get(c.id);
            if (!ce) continue;
            if (first) {
                bestSourceType = ce.sourceType;
                bestSourceNpc = ce.sourceNpc ?? null;
                maxLearnedAt = ce.learnedAtMsg ?? c.messageId;
                maxConf = ce.confidence ?? 1.0;
                first = false;
            } else {
                if (ce.sourceType === 'ACTOR') bestSourceType = 'ACTOR';
                if ((ce.learnedAtMsg ?? c.messageId) > maxLearnedAt) maxLearnedAt = ce.learnedAtMsg ?? c.messageId;
                if ((ce.confidence ?? 1.0) > maxConf) maxConf = ce.confidence ?? 1.0;
            }
        }
        npcEdges.set(epId, {
            factId: epId,
            sourceType: bestSourceType,
            sourceNpc: bestSourceNpc,
            learnedAtMsg: maxLearnedAt,
            confidence: maxConf || 1.0,
            distortedContent: null
        });
    }

    for (const c of validChildren) {
        c.consolidatedInto = epId;
    }

    graph.graphVersion++;
    graph._episodeCache?.clear?.();

    const provider = graph.embedder;
    const reqSpace = provider?.spaceId;
    const reqRev = provider?.revision;
    if (!skipEmbedding && provider?.enabled !== false && reqSpace && typeof provider?.embedText === 'function') {
        Promise.resolve(provider.embedText(episodeFact.content)).then(vec => {
            if (vec && graph.facts.get(epId) === episodeFact && graph.embedder === provider &&
                provider.spaceId === reqSpace && provider.revision === reqRev) {
                episodeFact.embedding = new Float32Array(vec);
                episodeFact.embeddingSpace = reqSpace;
            }
        }).catch(() => {});
    }

    return episodeFact;
}

export function unconsolidateEpisode(graph, episodeFactId) {
    const ep = graph?.resolveFactRef?.(episodeFactId);
    if (!ep || !ep.isEpisode) return false;
    for (const cid of (Array.isArray(ep.childFactIds) ? ep.childFactIds : [])) {
        const child = graph.facts.get(cid);
        if (child && child.consolidatedInto === ep.id) {
            delete child.consolidatedInto;
        }
    }
    graph.facts.delete(ep.id);
    graph.factsByFloor?.get(ep.messageId)?.delete(ep.id);
    for (const npcEdges of graph.knowledgeEdges?.values() || []) {
        npcEdges.delete(ep.id);
    }
    for (const ent of (ep.entities || [])) {
        graph.entities?.get(ent)?.delete(ep.id);
    }
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function unconsolidateEpisodesTouching(graph, { floorIndex = null, minFloor = null, factIds = null, npcId = null } = {}) {
    if (!graph?.facts?.size) return 0;
    const factSet = factIds instanceof Set ? factIds : (Array.isArray(factIds) ? new Set(factIds) : null);
    const toUnconsolidate = [];
    for (const f of graph.facts.values()) {
        if (!f?.isEpisode) continue;
        const [startF, endF] = Array.isArray(f.floorRange) && f.floorRange.length >= 2
            ? f.floorRange
            : [f.messageId, f.messageId];
        let hit = false;
        if (Number.isInteger(floorIndex)) {
            if (f.createdAtMsgId === floorIndex || (floorIndex >= startF && floorIndex <= endF)) hit = true;
        }
        if (!hit && Number.isInteger(minFloor)) {
            if ((Number.isInteger(f.createdAtMsgId) && f.createdAtMsgId >= minFloor) || endF >= minFloor) hit = true;
        }
        if (!hit && factSet?.size) {
            if (factSet.has(f.id) || (Array.isArray(f.childFactIds) && f.childFactIds.some(cid => factSet.has(cid)))) {
                hit = true;
            }
        }
        if (!hit && npcId) {
            if (graph.knowledgeEdges?.get(npcId)?.has(f.id)) hit = true;
        }
        if (hit) toUnconsolidate.push(f.id);
    }
    for (const epId of toUnconsolidate) unconsolidateEpisode(graph, epId);
    return toUnconsolidate.length;
}

export function reconcileConsolidatedEpisodes(graph) {
    if (!graph?.facts?.size) return 0;
    const broken = [];
    for (const f of graph.facts.values()) {
        if (f.consolidatedInto) {
            const parent = graph.facts.get(f.consolidatedInto);
            if (!parent || !parent.isEpisode) delete f.consolidatedInto;
        }
        if (!f.isEpisode) continue;
        const children = Array.isArray(f.childFactIds) ? f.childFactIds : [];
        const intact = children.length >= 2 && children.every(cid => {
            const c = graph.facts.get(cid);
            return c && !c.isCore && !c.supersededBy && !graph.isFactSourceDeleted?.(c);
        });
        if (!intact) broken.push(f.id);
    }
    for (const epId of broken) unconsolidateEpisode(graph, epId);
    return broken.length;
}

export function buildInlineConsolidationPrompt(group, customTemplate = '') {
    if (!group || !Array.isArray(group.facts) || group.facts.length < 2) return '';
    const childLines = group.facts
        .map(f => `- id=${f.shortId || f.id} [第${f.messageId}楼]: ${f.content}`)
        .join('\n');
    const knowers = group.knowers.join('、');
    const timeRange = group.timeRangeLabel || '';
    const rawTemplate = typeof customTemplate === 'string' && customTemplate.trim()
        ? customTemplate.trim().replace(/<\/?ta_consolidate_task\s*>/gi, '')
        : DEFAULT_INLINE_CONSOLIDATION_TEMPLATE;
    let body = interpolatePromptTemplate(rawTemplate, {
        knowers,
        timeRange,
        facts: childLines
    });
    if (!rawTemplate.includes('{{facts}}')) {
        body = `${body}\n待整理事实（知情者：${knowers} | 建议范围：${timeRange}）：\n${childLines}`;
    }
    return `\n\n<ta_consolidate_task>\n${body}\n</ta_consolidate_task>`;
}

export const EPISODE_CONSOLIDATION_SYSTEM_PROMPT = [
    '你是严格忠实于原文事实的记忆整理助手。',
    '将同一场景、同一知情组的多条细碎事实合并蒸馏为 1 条 120~180 字的高密度大事件总览。',
    '保留时间、地点、在场人物、核心起因、关键转折与最终结果；严禁编造未出现的细节或遗漏关键人物与地点。',
    '仅输出一个合法 JSON 对象：',
    '{ "summary": "120~180字大事件总览", "timeRange": "时间范围", "location": "核心地点", "keywords": ["关键词1", "关键词2"] }'
].join('\n');

export function buildEpisodeConsolidationMessages(group) {
    const childLines = (group?.facts || [])
        .map((f, idx) => `${idx + 1}. [第${f.messageId}楼 | ${f.timestamp || ''}] ${f.content}`)
        .join('\n');
    const userPrompt = [
        `同知情者：${(group?.knowers || []).join('、')}`,
        `楼层范围：第${group?.floorRange?.[0] ?? 0}~${group?.floorRange?.[1] ?? 0}楼`,
        `建议时间范围：${group?.timeRangeLabel || ''}`,
        ...(group?.location ? [`场景地点：${group.location}`] : []),
        '',
        '待合并事实列表：',
        childLines
    ].join('\n');
    return [
        { role: 'system', content: EPISODE_CONSOLIDATION_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt }
    ];
}

export function parseEpisodeConsolidationResponse(rawText) {
    const parsed = extractLastJsonPayload(rawText);
    const summary = typeof parsed?.summary === 'string' ? parsed.summary.trim() : '';
    if (summary.length < 10) return null;
    return {
        summary,
        timeRange: typeof parsed.timeRange === 'string' ? parsed.timeRange.trim() : '',
        location: typeof parsed.location === 'string' ? parsed.location.trim() : '',
        keywords: Array.isArray(parsed.keywords) ? parsed.keywords : []
    };
}

/**
 * 大事件折叠后的按需精准下钻（Drilled Details）：
 * 仅当当前查询精准命中“父总览未提及、但被折叠子事实独有”的低频词/专名/编号，
 * 或子事实向量相似度显著高于父总览（>= 0.72 且差值 >= 0.08）时，返回 Top-2 子事实供挂接展示。
 */
export function matchDrilledDetails({
    foldedCandidates = [],
    visible,
    byTerm,
    dictionary,
    queryText = '',
    queryContext = null,
    npcNameBlacklist = new Set(),
    queryVec = null,
    embedder = null,
    space = '',
    rarity,
    hasVisibleFilter = false,
    visibleFullFloors = null,
    isVisibleFloorExempt = null,
    maxDrills = 2
} = {}) {
    if (!foldedCandidates.length || !visible?.size) return [];
    const drillQuerySource = (typeof queryContext?.querySegments?.currentText === 'string' && queryContext.querySegments.currentText.trim())
        ? queryContext.querySegments.currentText.trim()
        : ((typeof queryContext?.turnText === 'string' && queryContext.turnText.trim())
            ? queryContext.turnText.trim()
            : (typeof queryText === 'string' ? queryText.trim() : ''));

    const drillTerms = [];
    if (drillQuerySource) {
        for (const t of words(drillQuerySource, dictionary)) {
            if (!t || t.length < 2) continue;
            if (SHORT_DIGIT_NOISE_RE.test(t) || npcNameBlacklist.has(t) || DRILL_GENERIC_BLACKLIST.has(t)) continue;
            drillTerms.push(t);
        }
    }
    if (!drillTerms.length && !queryVec) return [];

    const matches = [];
    for (const fc of foldedCandidates) {
        if (hasVisibleFilter && visibleFullFloors?.has(fc.messageId) && !isVisibleFloorExempt?.(fc)) continue;
        const parentEntry = visible.get(fc.parentEpisodeId);
        if (!parentEntry) continue;
        const parentTextLower = parentEntry.text.toLowerCase();
        const parentTerms = parentEntry.terms;

        let lexicalDrillScore = 0;
        let lexicalPassed = false;
        if (drillTerms.length > 0) {
            const childEntityOrKw = new Set();
            if (!fc.edge?.distortedContent) {
                for (const ent of fc.entities || []) {
                    if (typeof ent === 'string' && ent.trim()) childEntityOrKw.add(ent.trim().toLowerCase());
                }
                for (const kw of fc.fact?.keywords || []) {
                    if (typeof kw === 'string' && kw.trim()) childEntityOrKw.add(kw.trim().toLowerCase());
                }
            }
            const distortedLower = fc.edge?.distortedContent ? fc.edge.distortedContent.toLowerCase() : '';
            const childTextLower = fc.text ? fc.text.toLowerCase() : '';
            for (const term of drillTerms) {
                if (fc.edge?.distortedContent) {
                    if (!distortedLower.includes(term)) continue;
                } else if (!fc.terms?.has(term) && !childTextLower.includes(term)) {
                    continue;
                }
                if (parentTerms?.has(term) || parentTextLower.includes(term)) continue;
                const df = byTerm.get(term)?.length || 1;
                const dfRatio = df / Math.max(1, visible.size);
                const isEntityOrKw = childEntityOrKw.has(term);
                const isSpecialCode = /\d{3,}|[a-z0-9_-]{3,}/i.test(term);
                if (isEntityOrKw || isSpecialCode) {
                    if (df <= 3 && dfRatio <= 0.5) {
                        lexicalPassed = true;
                        lexicalDrillScore += rarity(term) * 1.5;
                    }
                } else if (df === 1 || (rarity(term) >= 1.8 && dfRatio <= 0.2)) {
                    lexicalPassed = true;
                    lexicalDrillScore += rarity(term);
                }
            }
        }

        let vectorPassed = false;
        const childSim = Number(fc.vectorSim ?? fc.scoreBreakdown?.vector ?? 0) || 0;
        if (queryVec && embedder && space) {
            const hasChildVec = fc.edge?.distortedContent
                ? (fc.edge.distortedEmbeddingSpace === space && fc.edge.distortedEmbedding?.length === queryVec.length)
                : (fc.fact?.embeddingSpace === space && fc.fact.embedding?.length === queryVec.length);
            const hasParentVec = !parentEntry.edge?.distortedContent &&
                parentEntry.fact?.embeddingSpace === space &&
                parentEntry.fact.embedding?.length === queryVec.length;
            if (hasChildVec && hasParentVec) {
                const parentSim = embedder.cosineSimilarity(queryVec, parentEntry.fact.embedding);
                if (childSim >= 0.72 && (childSim - parentSim) >= 0.08) {
                    vectorPassed = true;
                }
            }
        }

        if (lexicalPassed || vectorPassed) {
            matches.push({
                fc,
                drillScore: lexicalDrillScore + (vectorPassed ? childSim * 2 : 0)
            });
        }
    }

    matches.sort((a, b) => b.drillScore - a.drillScore);
    return matches.slice(0, maxDrills);
}
