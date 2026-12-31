import { isProfileHeading } from './profile_fields.js';
import { abilityRevision } from './ability_history.js';
import { normalizeUsageLog } from './address_usage.js';
import { floorStamp } from './floor_source.js';
import { atLabelBoundary } from './recall_paths.js';
import { GRAPH_BLOCKS_RE, restoreTransAmLabels } from './transam_bridge.js';
import { normalizeNarrative } from './narrative_threads.js';


// Identify the source version without copying any private upstream text.
export const sourceStamp = edge => floorStamp({ name: edge.sourceType, mes: edge.distortedContent || '' });
export const dependsOnEvidence = edge => !edge.manual && (edge.verifiedSource ||
    (edge.sourceType === 'INFERRED' && edge.basisFactIds?.length));

export const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

export const SINGLE_CHAR_STOPWORDS = new Set([
    '的', '了', '把', '在', '是', '和', '与', '就', '都', '而', '及', '着', '过',
    '被', '给', '让', '向', '往', '从', '到', '于', '呢', '吗', '吧', '啊', '呀', '哦', '嘛'
]);

export const ENGLISH_STOPWORDS = new Set([
    'the', 'a', 'an', 'in', 'on', 'at', 'to', 'of', 'for', 'is', 'are', 'was', 'were',
    'be', 'been', 'and', 'or', 'but', 'with', 'by', 'from', 'as', 'it', 'its', 'this',
    'that', 'has', 'have', 'had', 'not', 'no', 'do', 'does', 'did'
]);

export const GROUP_TERMS = new Set(['众人', '大家', '全员', '所有人', '在场所有人', '*', 'all']);

export const GENERIC_TITLE_ALIASES = new Set([
    // 中文常见泛称 / 职业 / 亲属 / 泛指称呼（禁止全局唯一绑定，仅作同场语境消歧）
    '大叔', '叔叔', '阿姨', '大妈', '大爷', '大娘', '老爷子', '老奶奶', '老大爷',
    '老板', '老板娘', '掌柜', '店主', '学长', '学姐', '学弟', '学妹',
    '师兄', '师姐', '师弟', '师妹', '师父', '师傅', '老师', '教授', '校长', '班主任',
    '医生', '大夫', '护士', '警察', '警官', '队长', '长官', '管家', '仆人', '侍女', '女仆',
    '服务员', '店员', '伙计', '司机', '保镖', '门卫', '保安', '前辈', '后辈',
    '同学', '同事', '朋友', '熟人', '邻居', '室友', '陌生人', '路人', '黑衣人', '蒙面人',
    '男人', '女人', '男子', '女子', '男生', '女生', '姑娘', '小姐', '先生', '女士',
    '公子', '少爷', '大小姐', '小伙', '小伙子', '小子', '丫头', '孩子', '小孩',
    '老人', '老头', '老头子', '老太太', '大哥', '大姐', '小哥', '小姐姐', '小哥哥',
    '小弟', '小妹', '哥哥', '姐姐', '弟弟', '妹妹', '爸爸', '妈妈', '父亲', '母亲',
    '爷爷', '奶奶', '外公', '外婆', '家长', '领导', '主任', '经理', '总监', '总裁', '秘书', '助理',
    '主角', '玩家', '用户', '自己', '那家伙', '这家伙', '笨蛋', '傻瓜',
    // 英文常见泛称
    'uncle', 'aunt', 'boss', 'owner', 'senior', 'junior', 'teacher', 'professor',
    'doctor', 'nurse', 'officer', 'captain', 'butler', 'waiter', 'driver', 'guard',
    'stranger', 'man', 'woman', 'girl', 'boy', 'guy', 'lady', 'sir', 'madam',
    'mr', 'mrs', 'ms', 'miss', 'bro', 'sis', 'dad', 'mom', 'father', 'mother',
    'friend', 'neighbor', 'player', 'user'
]);

export const GENERIC_TITLE_PATTERN = /^(?:那位|这位|那个|这个|某位|某个|神秘|陌生|年轻|中年|老年|高大|矮小|黑衣|白衣)(?:大叔|叔叔|阿姨|老板|学长|学姐|师兄|师姐|老师|医生|警官|男人|女人|男子|女子|姑娘|小姐|先生|老人|家伙|人)$/i;

export function isGenericTitleAlias(alias) {
    if (typeof alias !== 'string') return true;
    const trimmed = alias.trim();
    if (!trimmed) return true;
    const lower = trimmed.toLowerCase();
    if (GROUP_TERMS.has(lower) || GENERIC_TITLE_ALIASES.has(lower)) return true;
    return GENERIC_TITLE_PATTERN.test(trimmed);
}

export const PROFILE_FIELDS = ['role', 'appearance', 'status', 'publicTraits', 'privateTraits', 'identity', 'affiliation', 'health', 'items', 'selfTitle'];
export const MAX_REJECTED_ALIASES = 50;

const ORDINARY_SELF_TITLE_RE = /^(?:我|我们|本人|自己|主角|玩家|他|她|它|你|您|i)$/iu;

export function sanitizeProfileText(val, maxLen = 160) {
    if (typeof val !== 'string') return '';
    return val.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function sanitizeSelfTitle(val) {
    if (typeof val !== 'string') return '';
    const stripped = val
        .replace(/^[\s“”「」『』"'《》<>]+|[\s“”「」『』"'《》<>]+$/gu, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!stripped || ORDINARY_SELF_TITLE_RE.test(stripped)) return '';
    if (/[<>\r\n。！？；;?!]/u.test(stripped)) return '';
    return stripped.slice(0, 16).trim();
}

export function sanitizeProfileField(key, val) {
    if (key === 'selfTitle') return sanitizeSelfTitle(val);
    return sanitizeProfileText(val);
}

export function createNullDict() {
    return Object.create(null);
}

export function hasOwn(obj, key) {
    return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

export function emptyNpcProfile() {
    return {
        identity: '',
        affiliation: '',
        health: '',
        items: '',
        role: '',
        appearance: '',
        status: '',
        publicTraits: '',
        privateTraits: '',
        selfTitle: '',
        loreSeeded: false,
        loreEntryHash: '',
        updatedAtMsg: null,
        source: '',
        revisions: []
    };
}

// Field evidence is local audit data, not part of a model-facing profile.
// Never let a backup add arbitrary keys to a revision or retain a stale proof.
export function profileProofs(input, fields) {
    if (!input || typeof input !== 'object') return {};
    const proofs = {};
    for (const key of PROFILE_FIELDS) {
        if (!hasOwn(fields,key) || !hasOwn(input,key)) continue;
        const {quote, factId} = input[key] || {};
        if (typeof quote !== 'string' || !quote.trim() || quote.length > 600 || /[<>\0]/u.test(quote)) continue;
        proofs[key] = {quote, ...(typeof factId==='string' && factId && factId.length <= 512 && {factId})};
    }
    return Object.keys(proofs).length ? {proofs} : {};
}

export function normalizeLoreStages(rawStages) {
    if (!Array.isArray(rawStages) || !rawStages.length) return [];
    const out = [];
    const seen = new Set();
    for (const raw of rawStages) {
        if (!raw || typeof raw !== 'object') continue;
        const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 64) : '';
        const label = typeof raw.label === 'string' ? raw.label.replace(/\s+/g, ' ').trim().slice(0, 64) : '';
        const order = Number.isInteger(raw.order) && raw.order >= 1 ? raw.order : (out.length + 1);
        if (!id || !label || seen.has(id)) continue;
        seen.add(id);
        const unlocked = Boolean(raw.unlocked);
        const unlockedFloor = unlocked && Number.isInteger(raw.unlockedFloor) && raw.unlockedFloor >= 0 ? raw.unlockedFloor : null;
        const unlockedBy = unlocked && ['initial', 'literal', 'milestone', 'manual', 'worldbook'].includes(raw.unlockedBy) ? raw.unlockedBy : (unlocked && order === 1 ? 'initial' : '');
        const reason = unlocked && typeof raw.reason === 'string' ? raw.reason.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
        const originEvent = unlocked && typeof raw.originEvent === 'string' && raw.originEvent ? raw.originEvent.slice(0, 128) : null;
        const trigger = typeof raw.trigger === 'string' ? raw.trigger.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
        const summaryHash = typeof raw.summaryHash === 'string' ? raw.summaryHash.trim().slice(0, 32) : '';
        let fields;
        if (unlocked && raw.fields && typeof raw.fields === 'object') {
            const cleanFields = {};
            for (const key of PROFILE_FIELDS) {
                const v = sanitizeProfileField(key, raw.fields[key]);
                if (v) cleanFields[key] = v;
            }
            if (Object.keys(cleanFields).length) fields = cleanFields;
        }
        out.push({
            id,
            order,
            label,
            ...(raw.isInitial ? { isInitial: true } : {}),
            ...(trigger ? { trigger } : {}),
            ...(summaryHash ? { summaryHash } : {}),
            unlocked,
            ...(unlockedFloor !== null ? { unlockedFloor } : {}),
            ...(unlockedBy ? { unlockedBy } : {}),
            ...(reason ? { reason } : {}),
            ...(originEvent ? { originEvent } : {}),
            ...(fields ? { fields } : {})
        });
        if (out.length >= 12) break;
    }
    out.sort((a, b) => a.order - b.order);
    return out;
}

export function cloneNpcProfile(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = emptyNpcProfile();
    for (const k of PROFILE_FIELDS) out[k] = sanitizeProfileField(k, raw[k]);
    out.loreSeeded = Boolean(raw.loreSeeded);
    if (typeof raw.reviewStamp==='string' && /^\d+:[0-9a-f]{1,8}$/u.test(raw.reviewStamp))
        out.reviewStamp=raw.reviewStamp;
    if (typeof raw.loreRelationStamp==='string' && /^\d+:[0-9a-f]{1,8}$/u.test(raw.loreRelationStamp))
        out.loreRelationStamp=raw.loreRelationStamp;
    for (const field of ['abilityBase','blockedAbilities']) if (Array.isArray(raw[field])) {
        out[field]=raw[field].filter(v=>typeof v==='string' && v.trim());
    }
    if (['ready','missing','waiting','partial','local'].includes(raw.loreStatus)) out.loreStatus=raw.loreStatus;
    if (Array.isArray(raw.allowUpdates)) out.allowUpdates=raw.allowUpdates.filter(k=>PROFILE_FIELDS.includes(k));
    out.loreEntryHash = typeof raw.loreEntryHash === 'string' ? raw.loreEntryHash : '';
    if (typeof raw.loreLlmTriedHash === 'string' && raw.loreLlmTriedHash) out.loreLlmTriedHash = raw.loreLlmTriedHash;
    const normalizedStages = normalizeLoreStages(raw.loreStages);
    if (normalizedStages.length) {
        out.loreStages = normalizedStages;
        const activeRaw = typeof raw.activeLoreStageId === 'string' ? raw.activeLoreStageId.trim() : '';
        const activeHit = normalizedStages.find(s => s.id === activeRaw && s.unlocked)
            || normalizedStages.findLast(s => s.unlocked)
            || null;
        if (activeHit) out.activeLoreStageId = activeHit.id;
    }
    if (Number.isInteger(raw.loreStageEvalFloor) && raw.loreStageEvalFloor >= 0) {
        out.loreStageEvalFloor = raw.loreStageEvalFloor;
    }
    const normalizedSelfTitleLog = normalizeUsageLog(raw.selfTitleLog, sanitizeSelfTitle);
    if (normalizedSelfTitleLog.length) {
        out.selfTitleLog = normalizedSelfTitleLog;
    }
    out.updatedAtMsg = Number.isInteger(raw.updatedAtMsg) ? raw.updatedAtMsg : null;
    out.source = typeof raw.source === 'string' ? raw.source : '';
    if (raw.baselineSources) {
        out.baselineSources = {};
        for (const key of PROFILE_FIELDS) {
            const source = raw.baselineSources[key];
            if (['manual', 'story', 'lorebook'].includes(source)) out.baselineSources[key] = source;
        }
    }
    out.revisions = Array.isArray(raw.revisions)
        ? raw.revisions
            .filter(r => r && Number.isInteger(r.floor) && r.prev && typeof r.prev === 'object')
            .map(r => ({
                floor: r.floor,
                prev: { ...r.prev },
                ...(r.next && typeof r.next === 'object' ? { next: { ...r.next } } : {}),
                ...(r.source ? { source: String(r.source) } : {}),
                ...profileProofs(r.proofs, r.next),
                ...(typeof r.originEvent==='string' && r.originEvent && {originEvent:r.originEvent}),
                ...(typeof r.stageId==='string' && r.stageId && {stageId:r.stageId.slice(0, 64)}),
                ...(typeof r.stageLabel==='string' && r.stageLabel && {stageLabel:r.stageLabel.slice(0, 64)}),
                ...(Number.isInteger(r.stageOrder) && r.stageOrder >= 1 && {stageOrder:r.stageOrder}),
                ...abilityRevision(r),
                ...(r.loreSeeded ? { loreSeeded: true } : {})
            }))
        : [];
    return repairProfileHeadings(out);
}

// Older extractors could consume the next Markdown heading as the value of
// a blank lore field. Remove just that automatic operation. Replay each key
// independently so rollback never resurrects it or drops a manual edit.
export function repairProfileHeadings(profile) {
    const revisions=Array.isArray(profile.revisions)?profile.revisions:[];
    const automatic=source=>source==='story' || source==='lorebook';
    let repaired=false;
    for (const field of PROFILE_FIELDS) {
        if (!isProfileHeading(profile[field]) && !revisions.some(r=>
            isProfileHeading(r?.next?.[field]) || isProfileHeading(r?.prev?.[field]))) continue;
        const history=revisions.filter(r=>r && (hasOwn(r.prev,field) || hasOwn(r.next,field)))
            .sort((a,b)=>a.floor-b.floor);
        const baseline=profile.baselineSources?.[field] || (!history.length && profile.source);
        let value=history[0]?.prev?.[field] ?? (history.length ? '' : profile[field]);
        let changed=automatic(baseline) && isProfileHeading(value);
        if (changed) value='';
        for (const [i,row] of history.entries()) {
            const next=resolveProfileRevisionNext(history,i,field,profile[field]);
            if (automatic(row.source) && isProfileHeading(next)) {
                if (row.prev) delete row.prev[field];
                if (row.next) delete row.next[field];
                if (row.proofs) delete row.proofs[field];
                changed=true;
                continue;
            }
            if (changed) (row.prev ??= {})[field]=value;
            value=next;
        }
        if (changed) {
            profile[field]=value;
            repaired=true;
        }
    }
    if (repaired) {
        profile.revisions=revisions.filter(r=>r && (r.abilityOps?.length ||
            Object.keys(r.next || {}).length || Object.keys(r.prev || {}).length));
        profile.updatedAtMsg=profile.revisions.at(-1)?.floor ?? null;
        profile.loreSeeded=false;
        profile.loreStatus='waiting';
        profile.loreEntryHash='';
    }
    return profile;
}

/**
 * 推导并补齐旧版修订链中缺失的 `next` 快照，支持按任意剩余修订或按 `maxFloor` 精确重放（修复 #19、#20、#33）。
 */
export function resolveProfileRevisionNext(allRevsSorted, revIdx, field, currentFieldVal) {
    const rev = allRevsSorted[revIdx];
    if (rev?.next && hasOwn(rev.next, field)) {
        return rev.next[field] === null ? '' : sanitizeProfileField(field, rev.next[field]);
    }
    for (let j = revIdx + 1; j < allRevsSorted.length; j++) {
        if (allRevsSorted[j]?.prev && hasOwn(allRevsSorted[j].prev, field)) {
            return sanitizeProfileField(field, allRevsSorted[j].prev[field]);
        }
    }
    return sanitizeProfileField(field, currentFieldVal);
}

export function computeProfileStateFromRevisions(prof, survivingRevs, { rebase = false } = {}) {
    const allSorted = (Array.isArray(prof?.revisions) ? [...prof.revisions] : []).sort((a, b) => a.floor - b.floor);
    const keepSet = new Set(survivingRevs);
    const values = {};
    for (const k of PROFILE_FIELDS) {
        const firstIdx = allSorted.findIndex(r => r?.prev && hasOwn(r.prev, k));
        values[k] = firstIdx >= 0 ? sanitizeProfileField(k, allSorted[firstIdx].prev[k]) : sanitizeProfileField(k, prof?.[k]);
    }
    const rebased = [];
    for (let i = 0; i < allSorted.length; i++) {
        const rev = allSorted[i];
        if (!keepSet.has(rev)) continue;
        const nextPrev = {};
        const nextNext = {};
        for (const k of PROFILE_FIELDS) {
            const touched = (rev.prev && hasOwn(rev.prev, k)) || (rev.next && hasOwn(rev.next, k));
            if (!touched) continue;
            const resolvedNext = resolveProfileRevisionNext(allSorted, i, k, prof?.[k]);
            nextPrev[k] = values[k];
            nextNext[k] = (rev.next && hasOwn(rev.next, k) && rev.next[k] === null) ? null : resolvedNext;
            values[k] = resolvedNext;
        }
        if (rebase) {
            rebased.push({
                floor: rev.floor,
                prev: nextPrev,
                next: nextNext,
                ...(rev.source ? { source: rev.source } : {}),
                ...profileProofs(rev.proofs, nextNext),
                ...(typeof rev.originEvent==='string' && rev.originEvent && {originEvent:rev.originEvent}),
                ...(typeof rev.stageId==='string' && rev.stageId && {stageId:rev.stageId}),
                ...(typeof rev.stageLabel==='string' && rev.stageLabel && {stageLabel:rev.stageLabel}),
                ...(Number.isInteger(rev.stageOrder) && rev.stageOrder >= 1 && {stageOrder:rev.stageOrder}),
                ...abilityRevision(rev),
                ...(rev.loreSeeded ? { loreSeeded: true } : {})
            });
        }
    }
    return { values, rebased };
}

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
                if (node.term && atLabelBoundary(lower, node.term, i)) terms.add(node.term);
            }
        }
    }
    return terms;
}

export function abilityNames(values) {
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string' || !v.trim())) {
        throw new Error('能力请填写为非空名称的数组');
    }
    return [...new Set(values.map(v => v.trim()))];
}

export function normalizeFactAbilities(values) {
    if (values == null) return [];
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string')) {
        throw new Error('能力请填写为非空名称的数组');
    }
    return [...new Set(values.map(v => v.trim()).filter(Boolean))];
}

export function escapeXmlCloseTags(text) {
    if (typeof text !== 'string') return '';
    return text.replace(/<\/(epistemic_long_term_memory|private_memory|narrator_memory)\b/gi, '&lt;/$1');
}

// Only positive evidence of relevance to this turn can move an ordinary
// memory. Recency, a popular name and a high lifetime recall count do not.
function turnFocusPriority(item, fact) {
    const b = item.scoreBreakdown;
    if (!b || b.noisePenalty || b.avoidPenalty || item.isSupersededInNpcMind || item.drilledDetails?.length || item.isEpisode ||
        fact?.narrative || fact?.importance === 'low' || item.memoryTier === 'transient') return 0;
    const topic = Number(b.topicLexical ?? b.lexical) || 0;
    const direct = b.currentTurnLearnedTriggerHit || b.focusedPath || b.referenceBoost > 0 || b.turnBoost > 0;
    const model = Number(item.llmRerankScore ?? b.llmScore);
    const semantic = b.hasRealVector && b.vector >= 0.65 ? b.vector : 0;
    if (!direct && topic < 0.12 && !(model >= 0.65) && !semantic) return 0;
    return 1 + Math.min(1, Number(item.score) || 0) + Math.min(1, Math.max(topic, semantic)) +
        (direct ? 0.45 : 0) + (item.isCore || fact?.importance === 'milestone' ? 0.2 : 0) +
        (fact?.state || item.conflictRumor || b.relationBoost ? 0.15 : 0);
}

// Capture only the rendering actually inside the recall budget. The final
// writer pass may move these rows, but cannot look up more graph knowledge.
export function focusFact(graph, line, owners, item, hint) {
    const fact = graph.facts.get(item.factId);
    const direct = fact && !fact.isSecret && !fact.narrative && !fact.state && !fact.subtle &&
        !fact.authorOriginalContent && !fact.requiresAbilities?.length && !fact.inferenceTarget &&
        !item.conflictRumor && ['ACTOR','WITNESS'].includes(item.sourceType) && item.effectiveText === fact.content;
    const event = direct && graph.events.get(fact.eventId);
    const stamp = event && !event.backfill && !event.npcRepair ? event.floorStamp : null;
    return {line, owners, kind:hint ? 'thread' : 'fact', factId:item.factId, body:escapeXmlCloseTags(item.effectiveText),
        floor:fact?.messageId, stamp, direct: Boolean(direct), priority:turnFocusPriority(item, fact)};
}

export function focusPromise(reminder, commitment) {
    return {line:reminder.line, owners:[reminder.npcId], kind:'promise',
        id:reminder.id, factId:commitment.factId, floor:commitment.updatedAtMsg, body:reminder.content};
}

export function splitBalancedSentences(text) {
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

export function normalizeStoryTime(raw, presetCalendar = false) {
    if (typeof raw !== 'string') return '';
    let s = raw.trim();
    while (/^(?:\[.*\]|\(.*\)|（.*）|【.*】)$/.test(s)) {
        s = s.slice(1, -1).trim();
    }
    s = s.replace(/\s+/g, ' ').trim().slice(0, 48).trim();
    // 三红新版自有历法。旧存档的日序占位不能变成第二个剧情时钟，架空纪年照录。
    if (presetCalendar && /^(?:第\s*[〇零一二三四五六七八九十百千万两\dNXY]+\s*天|day\s*\d+\b|不详$|未知$|unknown$|n\/?a$)/i.test(s)) return '';
    return isGenericFloorLabel(s) ? '' : s;
}

export function extractTimeAnchorFromOpeningText(text) {
    if (typeof text !== 'string' || !text.trim()) return '';
    const stripped = restoreTransAmLabels(text.replace(GRAPH_BLOCKS_RE,''))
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

export function parseChineseNumeral(token) {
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

export function parseTimePeriodRank(label) {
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

export function makeValidatedUtcDays(year, month, day) {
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
    // Undated facts use this generated floor label. Never mistake it for a
    // calendar day, or run every date and period matcher on each comparison.
    if (/^第\d+楼$/.test(text)) return null;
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

export function compareIds(a, b) {
    const sa = String(a ?? '');
    const sb = String(b ?? '');
    return sa < sb ? -1 : (sa > sb ? 1 : 0);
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

    return compareIds(aFact.id ?? aFact.factId ?? '', bFact.id ?? bFact.factId ?? '');
}

// Optional reminders are cheaper to drop than the underlying evidence.
export function addMemoryReminder(prompt, reminder, maxChars) {
    if (!reminder || prompt.length + reminder.length + 1 > maxChars) return prompt;
    const end = prompt.lastIndexOf('</epistemic_long_term_memory>');
    return end < 0 ? prompt : prompt.slice(0, end) + escapeXmlCloseTags(reminder) + '\n' + prompt.slice(end);
}

// Only inspect this viewpoint's effective text. Looking for a missing
// subject in the global dictionary would itself reveal private knowledge.
export function questionGuard(query, items) {
    const last = query?.trim().split('\n').at(-1);
    if (!last || !/哪里|哪儿|何处|是谁|什么依据|知道吗|在哪|谁拿|谁的|记得吗/.test(last)) return '';
    const subject = [...words(last)].filter(t => t.length > 1 &&
        !/^(哪里|哪儿|何处|是谁|什么|依据|自己|说说|知道|现在|在哪|记得|确定|不确定|东西|位置|放在|怎么|告诉|我们|他们)$/.test(t));
    if (!subject.length) return '';
    const related = items.filter(({ item }) => subject.some(t => item.effectiveText?.toLowerCase().includes(t)));
    if (!related.length) return '【本轮追问】先看本人亲历和眼前的线索。仍无依据时可迟疑、追问或坦言不清楚，别猜出具体答案。';
    if (related.every(({ item }) => ['HEARSAY','RUMOR_FALSE','INFERRED'].includes(item.sourceType))) {
        return '【本轮追问】相关信息仅是听说或推测。保留说话时的分寸，不当作亲历或确定的现状。';
    }
    return '';
}

export function formatChronologicalLabel(fact, edge, currentStoryTime = '', currentFloor = null, presetCalendar = false) {
    const msgId = Number.isInteger(fact?.messageId)
        ? fact.messageId
        : (Number.isInteger(edge?.learnedAtMsg) ? edge.learnedAtMsg : null);
    const learnedAt = Number.isInteger(edge?.learnedAtMsg) ? edge.learnedAtMsg : null;
    const floorLabel = msgId !== null ? `第${msgId}楼` : '';
    // 联动时只给事实标记绝对时间或来源楼层。今天/昨天由三红按当前场景判定。
    const rawTs = presetCalendar ? normalizeStoryTime(fact?.timestamp, true)
        : (typeof fact?.timestamp === 'string' ? fact.timestamp.trim() : '');
    const rel = currentStoryTime && !presetCalendar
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

const FACT_IMPORTANCE_ALIASES = Object.freeze({
    milestone: 'milestone', critical: 'milestone', major: 'milestone',
    '里程碑': 'milestone', '转折': 'milestone', '关键转折': 'milestone', '核心': 'milestone',
    high: 'high', important: 'high', '重要': 'high', '高': 'high',
    normal: 'normal', medium: 'normal', standard: 'normal', '普通': 'normal', '常规': 'normal', '中': 'normal',
    low: 'low', minor: 'low', trivial: 'low', '日常': 'low', '琐碎': 'low', '低': 'low'
});

/**
 * 归一化事实级重要度四档：milestone | high | normal | low（未提供或非法返回 null，保留 v2.3.2 的 importance==='core' 给 isCore）
 */
export function normalizeFactImportance(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        if (raw >= 4) return 'milestone';
        if (raw >= 3) return 'high';
        if (raw >= 2) return 'normal';
        if (raw >= 1) return 'low';
        return null;
    }
    if (typeof raw !== 'string') return null;
    const key = raw.trim().toLowerCase();
    if (!key) return null;
    return FACT_IMPORTANCE_ALIASES[key] || null;
}

/**
 * 解析实体主/次角色标注（支持显式 focalEntities/secondaryEntities，以及实体名中的「[主]/[次]/主:/核心:/辅:/背景:」前缀后缀）。
 */
export function parseEntityRoleAnnotations(rawEntities, rawFocal = null, rawSecondary = null) {
    const cleanList = [];
    const focalList = [];
    const secondaryList = [];
    const seenClean = new Set();
    const seenFocal = new Set();
    const seenSecondary = new Set();

    const pushUnique = (arr, seen, name) => {
        const clean = typeof name === 'string' ? name.trim() : '';
        if (!clean) return '';
        const low = clean.toLowerCase();
        if (!seen.has(low)) {
            seen.add(low);
            arr.push(clean);
        }
        return clean;
    };

    const parseOne = (item) => {
        if (typeof item !== 'string') return { name: '', role: null };
        let s = item.trim();
        if (!s) return { name: '', role: null };
        let role = null;
        if (/^(?:主|核心|focal|primary)\s*[:：]\s*/i.test(s)) {
            role = 'focal';
            s = s.replace(/^(?:主|核心|focal|primary)\s*[:：]\s*/i, '').trim();
        } else if (/^(?:次|辅|背景|secondary|minor)\s*[:：]\s*/i.test(s)) {
            role = 'secondary';
            s = s.replace(/^(?:次|辅|背景|secondary|minor)\s*[:：]\s*/i, '').trim();
        }
        if (/\s*[\[(（](?:主|核心|focal|primary)[\])）]\s*$/i.test(s)) {
            role = 'focal';
            s = s.replace(/\s*[\[(（](?:主|核心|focal|primary)[\])）]\s*$/i, '').trim();
        } else if (/\s*[\[(（](?:次|辅|背景|secondary|minor)[\])）]\s*$/i.test(s)) {
            role = 'secondary';
            s = s.replace(/\s*[\[(（](?:次|辅|背景|secondary|minor)[\])）]\s*$/i, '').trim();
        }
        return { name: s, role };
    };

    if (Array.isArray(rawEntities)) {
        for (const item of rawEntities) {
            const { name, role } = parseOne(item);
            if (!name) continue;
            pushUnique(cleanList, seenClean, name);
            if (role === 'focal') pushUnique(focalList, seenFocal, name);
            else if (role === 'secondary') pushUnique(secondaryList, seenSecondary, name);
        }
    }
    if (Array.isArray(rawFocal)) {
        for (const item of rawFocal) {
            const { name } = parseOne(item);
            if (!name) continue;
            pushUnique(cleanList, seenClean, name);
            pushUnique(focalList, seenFocal, name);
        }
    }
    if (Array.isArray(rawSecondary)) {
        for (const item of rawSecondary) {
            const { name } = parseOne(item);
            if (!name) continue;
            pushUnique(cleanList, seenClean, name);
            if (!seenFocal.has(name.toLowerCase())) pushUnique(secondaryList, seenSecondary, name);
        }
    }
    return { entities: cleanList, focalEntities: focalList, secondaryEntities: secondaryList };
}

export function normalizeNarrativeFields(f) {
    const out = {};
    const narrative = normalizeNarrative(f.narrative);
    if (narrative) out.narrative = narrative;
    // A single state sometimes arrives wrapped in an array. Multiple
    // states cannot be attributed to one atomic fact without ambiguity.
    const s = Array.isArray(f.state) && f.state.length===1 ? f.state[0] : f.state;
    if (s && ['entity', 'field', 'value'].every(k => typeof s[k] === 'string' && s[k].trim())) {
        out.state = { entity: s.entity.trim().slice(0, 120), field: s.field.trim().slice(0, 120), value: s.value.trim().slice(0, 500) };
    }
    const imp = normalizeFactImportance(f.importance);
    if (imp) out.importance = imp;
    return out;
}

export function validEmbedding(vec, dimension) {
    return Boolean(vec?.length && (!dimension || vec.length === dimension) &&
        vec.every?.(Number.isFinite) && vec.some(v => v !== 0));
}
