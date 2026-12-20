import {stateKey,personaFact,projectPersonaChanges,readProfile,editProfile,profileEdits,repairStateLinks} from './role_engine.js';
import {stageFeedback,readContribution,feedbackSnapshot,restoreFeedback,removeFeedback,forgetFeedback} from './recall_feedback.js';
/**
 * Epistemic Hybrid GraphRAG 核心引擎
 * 解决多角色知情边界（Epistemic Boundary）与百楼级长期记忆（500+ Floors Long-Term Memory）
 */
import {
    bindPersona, personaIdAtFloor, resolvePersonaId, reservedPersonaId, isPersonaReference,
    serializePersonas, mergePersonas
} from './persona_identity.js';
import {
    grantPersonaKnowledge, readPersonaEdge, snapshotPersonaEvidence, restorePersonaEvidence,
    removePersonaEvidence, shiftPersonaEvidence, redirectPersonaEvidence
} from './persona_knowledge.js';
import { EDGE_PRIORITY, historyOf, knowledgeAsOf, rebuildKnowledge, addEvidence, removeEvidence, shiftEvidence, cloneEvidence } from './knowledge_history.js';
import { knowledgeStatus, knowledgeView } from './knowledge_view.js';
import { normalizeNarrative, wakeNpcThreads, threadHint } from './narrative_threads.js';
import {
    recordVerifiedRecalls, recallCounts, mapReceipts, updateReceipts, receiptSnapshot
} from './recall_counts.js';
import {
    normalizeCommitment, appendCommitment, pendingCommitment, commitmentAt, rebaseCommitment,
    remapCommitmentPeople, remapCommitmentBranch, snapshotCommitments
} from './commitment_history.js';
import { mergeRelationHistory, readRelation, relationAt, writeRelation, rebaseRelation } from './relation_history.js';
import {
    readRoleStates, importRoleStates, roleStatesAt, setRoleState, addStoryStates, selectRoleStates
} from './role_states.js';
import { attributionKey, attributionRows, literalActor, literalSentences, narratorFields } from './narrator_memory.js';
import { deniedWitnessInSource, npcGrantVerifier } from './npc_evidence.js';
import { redundantEvidence } from './memory_equivalence.js';
import { rankEvidencePaths, retainFocusedPath, containsLabel, atLabelBoundary } from './recall_paths.js';
import { floorStamp } from './backfill.js';
import { restoreTransAmLabels } from './transam_bridge.js';
import {
    DEFAULT_RECALL_V2_OPTIONS,
    RECALL_V2_WEIGHTS,
    normalizeRecallV2Options,
    detectAnaphoraQuery,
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
import {
    extractFeedbackTriggerTerms,
    matchProactiveCommitments,
    selectSubjectiveRelations
} from './epistemic_feedback.js';
import { beliefsFor, recordBelief, updateAllBeliefs, copyBeliefs } from './perspective_beliefs.js';
import { selectRelevantNpcChapters, buildChapterId } from './chapter_consolidation.js';

// Identify the source version without copying any private upstream text.
const sourceStamp = edge => floorStamp({ name: edge.sourceType, mes: edge.distortedContent || '' });
const dependsOnEvidence = edge => !edge.manual && (edge.verifiedSource ||
    (edge.sourceType === 'INFERRED' && edge.basisFactIds?.length));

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

const GENERIC_TITLE_PATTERN = /^(?:那位|这位|那个|这个|某位|某个|神秘|陌生|年轻|中年|老年|高大|矮小|黑衣|白衣)(?:大叔|叔叔|阿姨|老板|学长|学姐|师兄|师姐|老师|医生|警官|男人|女人|男子|女子|姑娘|小姐|先生|老人|家伙|人)$/i;

export function isGenericTitleAlias(alias) {
    if (typeof alias !== 'string') return true;
    const trimmed = alias.trim();
    if (!trimmed) return true;
    const lower = trimmed.toLowerCase();
    if (GROUP_TERMS.has(lower) || GENERIC_TITLE_ALIASES.has(lower)) return true;
    return GENERIC_TITLE_PATTERN.test(trimmed);
}

export const PROFILE_FIELDS = ['role', 'appearance', 'status', 'publicTraits', 'privateTraits'];
const MAX_REJECTED_ALIASES = 50;

function sanitizeProfileText(val, maxLen = 160) {
    if (typeof val !== 'string') return '';
    return val.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function createNullDict() {
    return Object.create(null);
}

function hasOwn(obj, key) {
    return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function emptyNpcProfile() {
    return {
        role: '',
        appearance: '',
        status: '',
        publicTraits: '',
        privateTraits: '',
        loreSeeded: false,
        loreEntryHash: '',
        updatedAtMsg: null,
        source: '',
        revisions: []
    };
}

function cloneNpcProfile(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = emptyNpcProfile();
    for (const k of PROFILE_FIELDS) out[k] = sanitizeProfileText(raw[k]);
    out.loreSeeded = Boolean(raw.loreSeeded);
    if (['ready','missing','waiting','partial','local'].includes(raw.loreStatus)) out.loreStatus=raw.loreStatus;
    if (Array.isArray(raw.allowUpdates)) out.allowUpdates=raw.allowUpdates.filter(k=>PROFILE_FIELDS.includes(k));
    out.loreEntryHash = typeof raw.loreEntryHash === 'string' ? raw.loreEntryHash : '';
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
                ...(r.loreSeeded ? { loreSeeded: true } : {})
            }))
        : [];
    return out;
}

/**
 * 推导并补齐旧版修订链中缺失的 `next` 快照，支持按任意剩余修订或按 `maxFloor` 精确重放（修复 #19、#20、#33）。
 */
function resolveProfileRevisionNext(allRevsSorted, revIdx, field, currentFieldVal) {
    const rev = allRevsSorted[revIdx];
    if (rev?.next && hasOwn(rev.next, field)) {
        return rev.next[field] === null ? '' : sanitizeProfileText(rev.next[field]);
    }
    for (let j = revIdx + 1; j < allRevsSorted.length; j++) {
        if (allRevsSorted[j]?.prev && hasOwn(allRevsSorted[j].prev, field)) {
            return sanitizeProfileText(allRevsSorted[j].prev[field]);
        }
    }
    return sanitizeProfileText(currentFieldVal);
}

function computeProfileStateFromRevisions(prof, survivingRevs, { rebase = false } = {}) {
    const allSorted = (Array.isArray(prof?.revisions) ? [...prof.revisions] : []).sort((a, b) => a.floor - b.floor);
    const keepSet = new Set(survivingRevs);
    const values = {};
    for (const k of PROFILE_FIELDS) {
        const firstIdx = allSorted.findIndex(r => r?.prev && hasOwn(r.prev, k));
        values[k] = firstIdx >= 0 ? sanitizeProfileText(allSorted[firstIdx].prev[k]) : sanitizeProfileText(prof?.[k]);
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
    return text.replace(/<\/(epistemic_long_term_memory|private_memory|narrator_memory)\b/gi, '&lt;/$1');
}

// Capture only the rendering actually inside the recall budget. The final
// writer pass may move these rows, but cannot look up more graph knowledge.
function focusFact(graph, line, owners, item, hint) {
    const fact = graph.facts.get(item.factId);
    const direct = fact && !fact.isSecret && !fact.narrative && !fact.state && !fact.subtle &&
        !fact.authorOriginalContent && !fact.requiresAbilities?.length && !fact.inferenceTarget &&
        !item.conflictRumor && ['ACTOR','WITNESS'].includes(item.sourceType) && item.effectiveText === fact.content;
    const event = direct && graph.events.get(fact.eventId);
    const stamp = event && !event.backfill && !event.npcRepair ? event.floorStamp : null;
    return {line, owners, kind:hint ? 'thread' : 'fact', factId:item.factId, body:escapeXmlCloseTags(item.effectiveText),
        floor:fact?.messageId, stamp};
}

function focusPromise(reminder, commitment) {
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
    const stripped = restoreTransAmLabels(text)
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

// Optional reminders are cheaper to drop than the underlying evidence.
function addMemoryReminder(prompt, reminder, maxChars) {
    if (!reminder || prompt.length + reminder.length + 1 > maxChars) return prompt;
    const end = prompt.lastIndexOf('</epistemic_long_term_memory>');
    return end < 0 ? prompt : prompt.slice(0, end) + escapeXmlCloseTags(reminder) + '\n' + prompt.slice(end);
}

// Only inspect this viewpoint's effective text. Looking for a missing
// subject in the global dictionary would itself reveal private knowledge.
function questionGuard(query, items) {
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

function normalizeNarrativeFields(f) {
    const out = {};
    const narrative = normalizeNarrative(f.narrative);
    if (narrative) out.narrative = narrative;
    const s = f.state;
    if (s && ['entity', 'field', 'value'].every(k => typeof s[k] === 'string' && s[k].trim())) {
        out.state = { entity: s.entity.trim().slice(0, 120), field: s.field.trim().slice(0, 120), value: s.value.trim().slice(0, 500) };
    }
    return out;
}

function validEmbedding(vec, dimension) {
    return Boolean(vec?.length && (!dimension || vec.length === dimension) &&
        vec.every?.(Number.isFinite) && vec.some(v => v !== 0));
}

export class LongTermEpistemicGraph {
    normalizeStoryTime(raw, presetCalendar = false) {
        return normalizeStoryTime(raw, presetCalendar);
    }

    constructor(embeddingService) {
        this.embedder = embeddingService;
        this.excludedNpcs = new Map(); // author exclusions, persisted per chat
        this.followupImport = null;
        this.personas = new Map();
        this.personaFloors = new Map();
        this.activePersonaId = null;
        this.npcs = new Map();             // npcId -> { id, name, aliases, abilities?, archived? }
        this.archivedNpcs = new Set();     // 当前聊天已归档的背景角色稳定 npcId（软标记，保留历史与别名占用，不参与活跃列表与召回）
        this.entities = new Map();         // entityName -> Set<factId>
        this.factsByFloor = new Map();     // floorIndex -> Set<factId>
        this.factsByStateKey = new Map();  // normalizedStateKey -> Set<factId>
        this.events = new Map();           // eventId -> { id, messageId, timestamp, location, participants, summary, floorStamp, userMsgPresent, backfill? }
        this.facts = new Map();            // factId -> { id, shortId, eventId, messageId, timestamp, content, anchor, entities[], keywords[], supersededBy, supersedesFactId, isSecret, subtle, inferenceTarget, requiresAbilities, embedding, embeddingSpace }
        this.knowledgeEdges = new Map();   // npcId -> Map<factId, { factId, sourceType, sourceNpc, learnedAtMsg, confidence, distortedContent, distortedEmbedding?, distortedEmbeddingSpace?, conflictRumor?, basisFactIds?, noticedCue? }>
        this.messagePresence = new Map();  // messageId -> Set<npcId>
        this.coveredFloors = new Map();    // source floor -> verified archive stamp
        this.beliefObservations = []; // (owner, fact, target, floor) observations; never grant knowledge
        this.factSeq = 0;                  // 单调递增短编号序列
        this.swipeBranches = new Map();    // Map<floorIndex, Map<swipeId, Snapshot>> (最多保留最近 3 个楼层)
        this.verifiedRecalls = new Map();  // request ID -> selected reply floor and authorized NPC/fact pairs
        this.judgeFeedback = new Map();    // Branch-bound, applied verdicts travel with the edge weights.
        this.recallLog = new Map();        // Map<floorIndex, Map<npcId, Set<factId>>> (按楼层索引的记忆提及记录)
        this.graphVersion = 0;             // 图谱变更版本号（用于派生事件段缓存失效）
        this._episodeCache = new Map();    // npcId -> { cacheKey, episodes }
        this.timeAnchor = null;            // { baseLabel, baseFloor, currentLabel, currentFloor, autoCreated }
        this.commitments = new Map();      // commitmentId -> { id, content, knowers[], withNpcs[], triggerLocation, triggerTime, triggerItems[], status, createdAtMsg, resolvedAtMsg, factId }
        this.roleStates = [];
        this.commitmentSeq = 0;            // 单调递增承诺序号（防模型复用短 ID 覆盖旧约定）
    }

    bindPersona(ctx, options) { return bindPersona(this, ctx, options); }
    isPersonaReference(raw) { return isPersonaReference(this, raw); }
    resolvePersonaId(raw, floor = null) { return resolvePersonaId(this, raw, floor); }
    personaIdAtFloor(floor) { return personaIdAtFloor(this, floor); }

    personaLabel(id = this.activePersonaId) {
        return this.personas.get(id)?.name || '';
    }

    grantPersonaKnowledge(id, factId, edge) {
        return grantPersonaKnowledge(this, id, factId, edge, sourceStamp);
    }

    personaEvidenceAt(id, factId, floor = Infinity) {
        const knowledge = this.personas.get(id)?.knowledge;
        if (!knowledge) return null;
        const fid = this.resolveFactRef(factId)?.id;
        return fid ? cloneEvidence(this._evidenceAt(id, fid, floor, null, null, knowledge)) : null;
    }

    personaKnowledgeAt(id = this.activePersonaId, floor = Infinity) {
        const out = new Map();
        for (const fid of this.personas.get(id)?.knowledge.keys() || []) {
            const edge = this.personaEvidenceAt(id, fid, floor);
            if (edge) out.set(fid, edge);
        }
        return out;
    }

    // A sent memory need not be mentioned in the reply. These UI totals do
    // not feed retrieval strength, query expansion or the topic tracker.
    recordVerifiedRecalls(rows) {
        const added = recordVerifiedRecalls(this, rows);
        if (added) this.graphVersion++;
        return added;
    }

    discardVerifiedRecallsAt(floor, exceptId = '') {
        const removed = removeFeedback(this, (row,key) => {
            if (row.floor!==floor) return false;
            if (exceptId && key.startsWith('[')) {
                try { return JSON.parse(key)[0]!==exceptId; } catch { return true; }
            }
            return key!==exceptId;
        });
        let changed = false;
        for (const [id,row] of this.verifiedRecalls) {
            if (row.floor !== floor || id === exceptId) continue;
            this.verifiedRecalls.delete(id);
            changed = true;
        }
        if (changed) this.graphVersion++;
        return changed || removed;
    }

    getRecallCounts(npcId) {
        return recallCounts(this, npcId);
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
            const edge = this._evidenceAt(resolvedNpc, fId, floor);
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
        updateReceipts(this, {keep: (npc, id) =>
            !npcPredicate?.(npc) && !factIds?.has(id) && !removedPairs?.get(npc)?.has(id)});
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
                if (!snap.recallLog?.length && !snap.verifiedRecalls?.length) continue;
                const snapOwnedFacts = new Set((snap.facts || []).map(([fid]) => fid));
                const snapOwnedEdges = new Set((snap.edges || []).map(([nid, fid]) => `${nid}\u0000${fid}`));
                if (snap.verifiedRecalls?.length) {
                    snap.verifiedRecalls = mapReceipts(snap.verifiedRecalls, { keep: (npc, id) =>
                        !npcPredicate?.(npc) && (!factIds?.has(id) || snapOwnedFacts.has(id)) &&
                        (!removedPairs?.get(npc)?.has(id) || snapOwnedEdges.has(npc + '\u0000' + id)) });
                }
                if (!snap.recallLog?.length) continue;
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

    getAliasOwners(nameOrAlias) {
        if (typeof nameOrAlias !== 'string') return [];
        const trimmed = nameOrAlias.trim();
        if (!trimmed) return [];
        const lower = trimmed.toLowerCase();
        const owners = [];
        for (const npc of this.npcs.values()) {
            if (!npc?.id) continue;
            if (
                npc.id === trimmed ||
                npc.id.toLowerCase() === lower ||
                npc.name === trimmed ||
                (typeof npc.name === 'string' && npc.name.trim().toLowerCase() === lower) ||
                (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower))
            ) {
                owners.push(npc.id);
            }
        }
        return owners;
    }

    isContextualAlias(alias) {
        if (isGenericTitleAlias(alias)) return true;
        return this.getAliasOwners(alias).length >= 2;
    }

    getUniqueAliasesForNpc(npcId) {
        const npc = this.npcs.get(npcId);
        if (!npc || !Array.isArray(npc.aliases)) return [];
        return npc.aliases.filter(a => typeof a === 'string' && a.trim().length >= 2 && !this.isContextualAlias(a));
    }

    getContextualAliasesForNpc(npcId) {
        const npc = this.npcs.get(npcId);
        if (!npc || !Array.isArray(npc.aliases)) return [];
        return npc.aliases.filter(a => typeof a === 'string' && a.trim().length >= 2 && this.isContextualAlias(a));
    }

    inspectNpcAliases(npcId) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const npc = this.npcs.get(resolved);
        if (!npc) return { aliasMeta: [], aliasCandidates: [] };
        const aliases = Array.isArray(npc.aliases) ? npc.aliases : [];
        const aliasMeta = aliases.map(raw => {
            const alias = String(raw || '').trim();
            const isGeneric = isGenericTitleAlias(alias);
            const owners = this.getAliasOwners(alias).filter(id => id !== resolved);
            const isShared = owners.length > 0;
            return {
                alias,
                isGeneric,
                isShared,
                isContextual: isGeneric || isShared,
                sharedWith: owners
            };
        });
        const rawCands = npc.aliasCandidates && typeof npc.aliasCandidates === 'object' ? npc.aliasCandidates : {};
        const aliasCandidates = Object.entries(rawCands)
            .map(([alias, info]) => {
                const floors = Array.isArray(info?.floors) ? info.floors : [];
                const count = Math.max(Number(info?.count) || 0, floors.length);
                const conflicted = this.hasAliasConflictForCandidate(resolved, alias);
                return { alias, count, floors: [...floors], lastSeenMsg: Number(info?.lastSeenMsg) || 0, conflicted };
            })
            .filter(c => c.alias && c.count > 0)
            .sort((a, b) => (b.count - a.count) || (b.lastSeenMsg - a.lastSeenMsg));
        return { aliasMeta, aliasCandidates };
    }

    hasAliasConflictForCandidate(targetNpcId, rawAlias) {
        const key = String(rawAlias || '').trim().toLowerCase();
        if (!key) return true;
        for (const [id, npc] of this.npcs) {
            if (id === targetNpcId) continue;
            if (id.toLowerCase() === key) return true;
            if (typeof npc?.name === 'string' && npc.name.trim().toLowerCase() === key) return true;
            if (Array.isArray(npc?.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === key)) return true;
            if (npc?.aliasCandidates && typeof npc.aliasCandidates === 'object') {
                for (const candKey of Object.keys(npc.aliasCandidates)) {
                    if (candKey.trim().toLowerCase() === key) return true;
                }
            }
        }
        return false;
    }

    resolveNpcId(nameOrAlias, options = null) {
        if (typeof nameOrAlias !== 'string') return nameOrAlias;
        const trimmed = nameOrAlias.trim();
        if (!trimmed) return trimmed;
        // 1. 精确规范 ID 永远优先
        if (this.npcs.has(trimmed)) return trimmed;

        const lower = trimmed.toLowerCase();
        const rawCtx = options && typeof options === 'object' ? options.contextNpcs : null;
        const ctxSet = rawCtx
            ? new Set(Array.from(rawCtx).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()))
            : null;
        const narrowByContext = (matches) => {
            if (!ctxSet || !ctxSet.size) return [];
            return matches.filter(id => ctxSet.has(id));
        };

        // 2. 匹配精确展示名（区分大小写 -> 忽略大小写）
        const exactNameMatches = [];
        const ciNameMatches = [];
        for (const npc of this.npcs.values()) {
            if (npc.id.toLowerCase() === lower) return npc.id;
            if (npc.name === trimmed) exactNameMatches.push(npc.id);
            else if (typeof npc.name === 'string' && npc.name.trim().toLowerCase() === lower) ciNameMatches.push(npc.id);
        }
        if (exactNameMatches.length === 1) return exactNameMatches[0];
        if (exactNameMatches.length > 1) {
            const narrowed = narrowByContext(exactNameMatches);
            return narrowed.length === 1 ? narrowed[0] : trimmed;
        }
        if (ciNameMatches.length === 1) return ciNameMatches[0];
        if (ciNameMatches.length > 1) {
            const narrowed = narrowByContext(ciNameMatches);
            return narrowed.length === 1 ? narrowed[0] : trimmed;
        }

        // 3. 匹配别名：严格区分「唯一专属别名」与「泛称/多角色共享歧义称呼」
        const aliasOwners = [];
        for (const npc of this.npcs.values()) {
            if (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
                aliasOwners.push(npc.id);
            }
        }
        if (!aliasOwners.length) {
            for (const archivedId of this.archivedNpcs) {
                if (typeof archivedId === 'string' && archivedId.toLowerCase() === lower) return archivedId;
            }
            return trimmed;
        }

        const generic = isGenericTitleAlias(trimmed);
        if (aliasOwners.length === 1 && !generic) {
            return aliasOwners[0];
        }
        // 泛称或冲突共享别名：仅当当前上下文在场名单恰好唯一锁定 1 人时消歧，否则绝不「先到先得」串人
        const narrowed = narrowByContext(aliasOwners);
        if (narrowed.length === 1) return narrowed[0];
        return trimmed;
    }

    recordAliasCandidate(npcId, rawAlias, floor = 0, { minFloorsToPromote = 2 } = {}) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const npc = this.npcs.get(resolved);
        if (!npc || typeof rawAlias !== 'string') return { status: 'ignored' };
        const trimmed = rawAlias.trim();
        if (trimmed.length < 2 || trimmed.length > 40) return { status: 'ignored' };
        const lower = trimmed.toLowerCase();
        if (lower === resolved.toLowerCase() || (typeof npc.name === 'string' && lower === npc.name.trim().toLowerCase())) {
            return { status: 'ignored' };
        }
        if (isGenericTitleAlias(trimmed)) {
            return { status: 'generic_skipped', npcId: resolved, alias: trimmed };
        }
        if (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
            return { status: 'already_alias', npcId: resolved, alias: trimmed };
        }
        if (Array.isArray(npc.rejectedAliases) && npc.rejectedAliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
            return { status: 'rejected_before', npcId: resolved, alias: trimmed };
        }
        if (!npc.aliasCandidates || typeof npc.aliasCandidates !== 'object') {
            npc.aliasCandidates = {};
        }
        const existingKey = Object.keys(npc.aliasCandidates).find(k => k.trim().toLowerCase() === lower) || trimmed;
        const prev = npc.aliasCandidates[existingKey] || { count: 0, floors: [], lastSeenMsg: 0 };
        const floors = Array.isArray(prev.floors) ? [...prev.floors] : [];
        const hasFloor = Number.isInteger(floor) && floor >= 0;
        if (hasFloor) {
            if (!floors.includes(floor)) floors.push(floor);
        }
        const nextCount = hasFloor ? Math.max(prev.count || 0, floors.length) : (prev.count || 0) + 1;
        npc.aliasCandidates[existingKey] = {
            count: nextCount,
            floors: floors.sort((a, b) => a - b),
            lastSeenMsg: hasFloor ? Math.max(Number(prev.lastSeenMsg) || 0, floor) : (Number(prev.lastSeenMsg) || 0)
        };

        const conflicted = this.hasAliasConflictForCandidate(resolved, existingKey);
        if (conflicted) {
            return { status: 'conflicted', npcId: resolved, alias: existingKey, count: nextCount };
        }
        if (nextCount >= minFloorsToPromote) {
            npc.aliases = [...new Set([...(npc.aliases || []), existingKey])];
            delete npc.aliasCandidates[existingKey];
            if (Object.keys(npc.aliasCandidates).length === 0) delete npc.aliasCandidates;
            this.graphVersion++;
            this._episodeCache?.clear?.();
            return { status: 'promoted', npcId: resolved, alias: existingKey, count: nextCount };
        }
        return { status: 'candidate', npcId: resolved, alias: existingKey, count: nextCount };
    }

    acceptAliasCandidate(npcId, rawAlias) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const npc = this.npcs.get(resolved);
        const trimmed = typeof rawAlias === 'string' ? rawAlias.trim() : '';
        if (!npc || !trimmed) return false;
        const lower = trimmed.toLowerCase();
        if (!Array.isArray(npc.aliases)) npc.aliases = [];
        if (!npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
            npc.aliases.push(trimmed);
        }
        if (npc.aliasCandidates && typeof npc.aliasCandidates === 'object') {
            for (const k of Object.keys(npc.aliasCandidates)) {
                if (k.trim().toLowerCase() === lower) delete npc.aliasCandidates[k];
            }
            if (Object.keys(npc.aliasCandidates).length === 0) delete npc.aliasCandidates;
        }
        if (Array.isArray(npc.rejectedAliases)) {
            npc.rejectedAliases = npc.rejectedAliases.filter(a => typeof a === 'string' && a.trim().toLowerCase() !== lower);
            if (!npc.rejectedAliases.length) delete npc.rejectedAliases;
        }
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return true;
    }

    rejectAliasCandidate(npcId, rawAlias) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const npc = this.npcs.get(resolved);
        const trimmed = typeof rawAlias === 'string' ? rawAlias.trim() : '';
        if (!npc || !trimmed) return false;
        const lower = trimmed.toLowerCase();
        if (npc.aliasCandidates && typeof npc.aliasCandidates === 'object') {
            for (const k of Object.keys(npc.aliasCandidates)) {
                if (k.trim().toLowerCase() === lower) delete npc.aliasCandidates[k];
            }
            if (Object.keys(npc.aliasCandidates).length === 0) delete npc.aliasCandidates;
        }
        if (!Array.isArray(npc.rejectedAliases)) npc.rejectedAliases = [];
        if (!npc.rejectedAliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
            npc.rejectedAliases.push(trimmed);
            if (npc.rejectedAliases.length > MAX_REJECTED_ALIASES) npc.rejectedAliases = npc.rejectedAliases.slice(-MAX_REJECTED_ALIASES);
        }
        return true;
    }

    mergeImpact(sourceNpcId, targetNpcId) {
        const srcId = this.resolveNpcId(sourceNpcId), dstId = this.resolveNpcId(targetNpcId);
        const conflicts = [];
        let movedEdges = 0;
        if (srcId === dstId || !this.npcs.has(srcId) || !this.npcs.has(dstId)) return { conflicts, movedEdges };
        const src = this.knowledgeEdges.get(srcId), dst = this.knowledgeEdges.get(dstId);
        for (const fact of this.facts.values()) {
            if (!src?.has(fact.id) && !dst?.has(fact.id)) continue;
            if (fact.authorRevoked?.some(name => [srcId, dstId].includes(this.resolveNpcId(name)))) {
                conflicts.push({ factId: fact.id, shortId: fact.shortId || fact.id, content: fact.content });
            } else if (src?.has(fact.id)) movedEdges++;
        }
        return { conflicts, movedEdges };
    }

    /**
     * 无损合并两个角色（典型场景：前期代号「黑衣人」在后期揭晓真名为「沈星」）。
     * 将 sourceNpc 的事件参与记录、事实实体、认知边、在场快照、召回历史全部并入 targetNpc。
     */
    mergeNpcs(sourceNpcId, targetNpcId, { keepSourceAsAlias = true } = {}) {
        const srcId = this.npcs.has(sourceNpcId) ? sourceNpcId : this.resolveNpcId(sourceNpcId);
        const dstId = this.npcs.has(targetNpcId) ? targetNpcId : this.resolveNpcId(targetNpcId);
        if (!srcId || !dstId || srcId === dstId) throw Error('请选择两个不同的已登记角色进行合并');
        const srcNpc = this.npcs.get(srcId);
        const dstNpc = this.npcs.get(dstId);
        if (!srcNpc || !dstNpc) throw Error('源角色或目标角色不存在于当前图谱中');
        if (this.archivedNpcs.has(srcId)) throw Error(`源角色「${srcNpc.name || srcId}」在背景角色中，请先恢复为活跃角色再合并`);
        if (this.archivedNpcs.has(dstId)) throw Error(`目标角色「${dstNpc.name || dstId}」在背景角色中，请选择活跃角色作为保留目标`);

        // Resolve names before moving aliases. An existing grant on one copy
        // cannot silently undo an author correction on the other.
        const { conflicts } = this.mergeImpact(srcId, dstId);
        for (const { factId } of conflicts) {
            for (const owner of [srcId, dstId]) this.revokeKnowledge(owner, factId);
        }
        const canonicalizeVeto = fact => {
            if (!fact?.authorRevoked?.length) return;
            fact.authorRevoked = [...new Set(fact.authorRevoked.map(name => {
                const canonical = this.resolveNpcId(name);
                return canonical === srcId ? dstId : canonical;
            }))];
        };
        for (const fact of this.facts.values()) canonicalizeVeto(fact);
        for (const branches of this.swipeBranches.values()) for (const snap of branches.values()) {
            for (const [, fact] of snap.facts || []) canonicalizeVeto(fact);
        }
        const remapSource = edge => {
            for (const record of [edge, ...(edge.history || []), edge.conflictRumor]) {
                if (record?.sourceNpc === srcId) record.sourceNpc = dstId;
            }
        };

        // 1. 合并能力、别名与候选别名
        const mergedAbilities = [...new Set([...(dstNpc.abilities || []), ...(srcNpc.abilities || [])])];
        if (mergedAbilities.length) dstNpc.abilities = mergedAbilities;

        const dstNamesLower = new Set([dstId.toLowerCase(), String(dstNpc.name || dstId).trim().toLowerCase()]);
        const nextAliases = [...(dstNpc.aliases || [])];
        // Keep the destination's established names and explicit decisions. An
        // ignored suggestion must not become a candidate again after a merge.
        const rejected = new Map();
        for (const npc of [srcNpc, dstNpc]) {
            if (!Array.isArray(npc.rejectedAliases)) continue;
            for (const raw of npc.rejectedAliases) {
                const name = typeof raw === 'string' ? raw.trim() : '';
                if (!name) continue;
                const key = name.toLowerCase();
                rejected.delete(key);
                rejected.set(key, name);
            }
        }
        const addAliasIfValid = (a) => {
            if (typeof a !== 'string') return '';
            const t = a.trim();
            const key = t.toLowerCase();
            if (!t || dstNamesLower.has(key) || rejected.has(key)) return '';
            if (!nextAliases.some(x => x.trim().toLowerCase() === key)) nextAliases.push(t);
            return t;
        };
        for (const a of (srcNpc.aliases || [])) addAliasIfValid(a);
        let addedAlias = '';
        if (keepSourceAsAlias) {
            const candidateName = String(srcNpc.name || srcId).trim();
            if (!isGenericTitleAlias(candidateName)) addedAlias = addAliasIfValid(candidateName);
            if (srcId !== candidateName && !isGenericTitleAlias(srcId) && !dstNamesLower.has(srcId.toLowerCase())) {
                addAliasIfValid(srcId);
            }
        }
        dstNpc.aliases = nextAliases;
        for (const name of nextAliases) dstNamesLower.add(name.trim().toLowerCase());
        for (const key of dstNamesLower) rejected.delete(key);
        if (rejected.size) dstNpc.rejectedAliases = [...rejected.values()].slice(-MAX_REJECTED_ALIASES);
        else delete dstNpc.rejectedAliases;

        const candidates = createNullDict();
        const spellings = new Map();
        for (const npc of [dstNpc, srcNpc]) {
            for (const [alias, info] of Object.entries(npc.aliasCandidates || {})) {
                const key = alias.trim().toLowerCase();
                if (!key || dstNamesLower.has(key) || rejected.has(key)) continue;
                const name = spellings.get(key) || alias;
                spellings.set(key, name);
                const prev = candidates[name];
                const floors = [...new Set([...(prev?.floors || []), ...(info?.floors || [])])].sort((a, b) => a - b);
                candidates[name] = {
                    count: Math.max(floors.length, prev?.count || 0, info?.count || 0),
                    floors,
                    lastSeenMsg: Math.max(Number(prev?.lastSeenMsg) || 0, Number(info?.lastSeenMsg) || 0)
                };
            }
        }
        if (spellings.size) dstNpc.aliasCandidates = candidates;
        else delete dstNpc.aliasCandidates;

        // 1.5 合并角色动态固有档案（补全目标空槽位并合并楼层修订记录）
        if (srcNpc.profile && typeof srcNpc.profile === 'object') {
            const dstProf = cloneNpcProfile(dstNpc.profile) || emptyNpcProfile();
            for (const k of PROFILE_FIELDS) {
                if (!dstProf[k] && srcNpc.profile[k]) {
                    dstProf[k] = sanitizeProfileText(srcNpc.profile[k]);
                    if (srcNpc.profile.baselineSources?.[k]) (dstProf.baselineSources ??= {})[k] = srcNpc.profile.baselineSources[k];
                }
            }
            if (!dstProf.loreSeeded && srcNpc.profile.loreSeeded) {
                dstProf.loreSeeded = true;
                if (!dstProf.loreEntryHash && srcNpc.profile.loreEntryHash) dstProf.loreEntryHash = srcNpc.profile.loreEntryHash;
            }
            if (Array.isArray(srcNpc.profile.revisions) && srcNpc.profile.revisions.length) {
                dstProf.revisions = [...dstProf.revisions, ...srcNpc.profile.revisions.map(r => ({ ...r, prev: { ...(r.prev || {}) } }))]
                    .sort((a, b) => a.floor - b.floor);
            }
            if (Number.isInteger(srcNpc.profile.updatedAtMsg)) {
                dstProf.updatedAtMsg = Number.isInteger(dstProf.updatedAtMsg)
                    ? Math.max(dstProf.updatedAtMsg, srcNpc.profile.updatedAtMsg)
                    : srcNpc.profile.updatedAtMsg;
            }
            dstNpc.profile = dstProf;
        }

        // Merge each direction separately. Later changes on either character
        // survive; for conflicting fields at the same time the destination wins.
        for (const [target, rel] of Object.entries(srcNpc.relations || {})) {
            if (target === srcId || target === dstId) continue;
            const merged = mergeRelationHistory(dstNpc.relations?.[target], rel);
            if (merged) (dstNpc.relations ??= createNullDict())[target] = merged;
        }
        for (const [ownerId, owner] of this._relationOwners()) {
            if (ownerId === srcId || !hasOwn(owner?.relations, srcId)) continue;
            if (ownerId !== dstId) {
                const merged = mergeRelationHistory(owner.relations[dstId], owner.relations[srcId]);
                if (merged) owner.relations[dstId] = merged;
            }
            delete owner.relations[srcId];
        }

        for (const row of this.roleStates) if (row.npcId === srcId) row.npcId = dstId;
        // 1.7 合并承诺/伏笔账本中的知情者与立约对象引用
        for (const cmt of this.commitments.values()) remapCommitmentPeople(cmt,id=>id===srcId ? dstId : id);

        // 2. 合并认知边（先保留源边快照以便迁移兼容的阶段结晶；同事实优先保留高优先级且无失真的边）
        if (!this.knowledgeEdges.has(dstId)) this.knowledgeEdges.set(dstId, new Map());
        const dstEdges = this.knowledgeEdges.get(dstId);
        const srcEdges = this.knowledgeEdges.get(srcId) || new Map();
        const srcVisibleSnapshot = new Map();
        for (const [fid, sEdge] of srcEdges) {
            const fact = this.facts.get(fid);
            if (fact) srcVisibleSnapshot.set(fid, sEdge.distortedContent || fact.content || '');
        }
        let movedEdges = 0;
        for (const [fid, sEdge] of srcEdges) {
            const dEdge = dstEdges.get(fid);
            dstEdges.set(fid, dEdge ? addEvidence(dEdge, sEdge) : cloneEvidence(sEdge));
            if (dEdge) this.invalidateChaptersByFactIds(new Set([fid]), dstId);
            movedEdges++;
        }
        // 2.5 迁移源角色的兼容主观阶段结晶（仅保留所有来源事实在合并后视角一致的章节，防丢失已生成摘要）
        if (Array.isArray(srcNpc.chapters) && srcNpc.chapters.length) {
            if (!Array.isArray(dstNpc.chapters)) dstNpc.chapters = [];
            const existingChapIds = new Set(dstNpc.chapters.map(c => c?.id).filter(Boolean));
            for (const ch of srcNpc.chapters) {
                if (!ch || existingChapIds.has(ch.id)) continue;
                const fids = Array.isArray(ch.factIds) ? ch.factIds : [];
                const compatible = fids.every(fid => {
                    const fact = this.facts.get(fid);
                    const mergedEdge = dstEdges.get(fid);
                    if (!fact || !mergedEdge) return false;
                    const mergedText = mergedEdge.distortedContent || fact.content || '';
                    const origText = srcVisibleSnapshot.get(fid);
                    return origText === undefined || mergedText === origText;
                });
                if (!compatible) continue;
                dstNpc.chapters.push({
                    ...ch,
                    floorRange: Array.isArray(ch.floorRange) ? [...ch.floorRange] : [0, 0],
                    storyTimeRange: Array.isArray(ch.storyTimeRange) ? [...ch.storyTimeRange] : [],
                    factIds: [...fids]
                });
                existingChapIds.add(ch.id);
            }
            dstNpc.chapters.sort((a, b) => (a.floorRange[0] - b.floorRange[0]) || (a.floorRange[1] - b.floorRange[1]));
        }
        this.knowledgeEdges.delete(srcId);
        for (const edges of this.knowledgeEdges.values()) {
            for (const edge of edges.values()) remapSource(edge);
        }
        for (const person of this.personas.values()) {
            for (const edge of person.knowledge.values()) remapSource(edge);
        }

        // 3. 更新事件参与名单、事实实体、在场记录、召回历史与换页快照
        const replaceList = (arr) => Array.isArray(arr)
            ? [...new Set(arr.map(x => (x === srcId ? dstId : x)))]
            : arr;
        let updatedEvents = 0;
        for (const ev of this.events.values()) {
            let touched = false;
            if (Array.isArray(ev.participants) && ev.participants.includes(srcId)) {
                ev.participants = replaceList(ev.participants);
                touched = true;
            }
            if (Array.isArray(ev.userMsgPresent) && ev.userMsgPresent.includes(srcId)) {
                ev.userMsgPresent = replaceList(ev.userMsgPresent);
                touched = true;
            }
            if (Array.isArray(ev.trackedNpcs) && ev.trackedNpcs.includes(srcId)) {
                ev.trackedNpcs = replaceList(ev.trackedNpcs);
                touched = true;
            }
            if (ev.npcRepair?.owner === srcId) {
                ev.npcRepair.owner = dstId;
                touched = true;
            }
            if (ev.npcRepair?.npcId === srcId) {
                ev.npcRepair.npcId = dstId;
                touched = true;
            }
            if (touched) updatedEvents++;
        }

        for (const fact of this.facts.values()) {
            if (Array.isArray(fact.entities) && fact.entities.includes(srcId)) {
                fact.entities = replaceList(fact.entities);
            }
        }

        let updatedPresenceFloors = 0;
        for (const pres of this.messagePresence.values()) {
            if (pres?.has(srcId)) {
                pres.delete(srcId);
                pres.add(dstId);
                updatedPresenceFloors++;
            }
        }

        const receiptMerge = {owner: id => id === srcId ? dstId : id};
        updateReceipts(this, receiptMerge);
        for (const npcMap of this.recallLog.values()) {
            if (!npcMap?.has(srcId)) continue;
            const srcSet = npcMap.get(srcId);
            if (!npcMap.has(dstId)) npcMap.set(dstId, new Set());
            const dstSet = npcMap.get(dstId);
            for (const fid of srcSet) dstSet.add(fid);
            npcMap.delete(srcId);
        }

        for (const branches of this.swipeBranches.values()) {
            for (const snap of branches.values()) {
                for (const row of snap.roleStates || []) if (row.npcId === srcId) row.npcId = dstId;
                if (Array.isArray(snap.relationOps)) {
                    // Restore remapped records first so the destination wins ties.
                    snap.relationOps = snap.relationOps
                        .sort(([a, b], [c, d]) => Number(c === srcId || d === srcId) - Number(a === srcId || b === srcId))
                        .map(([a, b, op]) => [a === srcId ? dstId : a, b === srcId ? dstId : b, op])
                        .filter(([a, b]) => a !== b);
                }
                remapCommitmentBranch(snap,id=>id===srcId ? dstId : id);
                if (snap.verifiedRecalls?.length) snap.verifiedRecalls = mapReceipts(snap.verifiedRecalls, receiptMerge);
                if (Array.isArray(snap.events)) {
                    for (const [, ev] of snap.events) {
                        for (const field of ['participants', 'userMsgPresent', 'trackedNpcs']) {
                            if (Array.isArray(ev?.[field])) ev[field] = replaceList(ev[field]);
                        }
                    }
                }
                for (const [, , edge] of snap.personaEdges || []) remapSource(edge);
                if (Array.isArray(snap.edges)) {
                    const localFacts = new Map(snap.facts || []);
                    const merged = new Map(), vetoed = new Set();
                    for (const [nid, fid, edge] of snap.edges) {
                        const owner = nid === srcId ? dstId : nid;
                        const fact = localFacts.get(fid) || this.facts.get(fid);
                        if (owner === dstId && fact?.authorRevoked?.includes(owner)) {
                            vetoed.add(fid);
                            continue;
                        }
                        const key = JSON.stringify([owner, fid]);
                        const other = merged.get(key)?.[2];
                        const next = other ? addEvidence(other, edge) : cloneEvidence(edge);
                        remapSource(next);
                        merged.set(key, [owner, fid, next]);
                    }
                    snap.edges = [...merged.values()];
                    for (const fid of vetoed) this._correctSnapshot(snap, dstId, fid);
                }
                if (snap.rumors) {
                    snap.rumors = snap.rumors.map(([nid, fid, r]) => [
                        nid === srcId ? dstId : nid, fid, r.sourceNpc === srcId ? { ...r, sourceNpc: dstId } : r
                    ]);
                }
                if (snap.presence?.has?.(srcId)) {
                    snap.presence.delete(srcId);
                    snap.presence.add(dstId);
                }
            }
        }

        updateAllBeliefs(this, row => ({
            ...row,
            npcId: row.npcId === srcId ? dstId : row.npcId,
            targetNpcId: row.targetNpcId === srcId ? dstId : row.targetNpcId
        }));
        this.npcs.delete(srcId);
        this.rebuildDerivedIndexes();
        return {
            mergedFrom: srcId,
            mergedInto: dstId,
            conflicts,
            movedEdges,
            updatedEvents,
            updatedPresenceFloors,
            addedAlias
        };
    }

    recordBelief(row, scene = null) {
        return recordBelief(this, row, scene);
    }

    beliefsFor(npcId, factId, maxFloor = Infinity) {
        return beliefsFor(this, npcId, factId, maxFloor);
    }

    invalidateBeliefsForCorrection(npcId, factId) {
        updateAllBeliefs(this, row => row.npcId === npcId && row.factId === factId ? null : row);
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
                const ctxOpts = (Array.isArray(sceneFallback) || sceneFallback instanceof Set)
                    ? { contextNpcs: fallbackList }
                    : null;
                result.add(this.resolveNpcId(trimmed, ctxOpts));
            }
        }
        return [...result].filter(id => !isPersonaReference(this, id));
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
                this.archivedNpcs.delete(npcId);
                this.knowledgeEdges.delete(npcId);
            }
        }
        for (const archivedId of [...this.archivedNpcs]) {
            if (isSelectedNpc(archivedId, null)) this.archivedNpcs.delete(archivedId);
        }
        for (const npcId of [...this.knowledgeEdges.keys()]) {
            if (isSelectedNpc(npcId, null)) this.knowledgeEdges.delete(npcId);
        }
        this.roleStates = this.roleStates.filter(row => !isSelectedNpc(row.npcId));
        const keepPerson = id=>isSelectedNpc(id,null) ? null : id;
        for (const [cid,cmt] of this.commitments) {
            remapCommitmentPeople(cmt,keepPerson);
            if (!cmt.knowers.length && !cmt.history?.[0]?.actorId) this.commitments.delete(cid);
        }
        for (const branches of this.swipeBranches.values()) {
            for (const snap of branches.values()) {
                snap.edges = snap.edges.filter(([npcId]) => !isSelectedNpc(npcId, null));
                if (snap.rumors) snap.rumors = snap.rumors.filter(([nid]) => !isSelectedNpc(nid, null));
                if (snap.roleStates) snap.roleStates = snap.roleStates.filter(row => !isSelectedNpc(row.npcId));
                if (Array.isArray(snap.relationOps)) {
                    snap.relationOps = snap.relationOps.filter(([a, b]) => !isSelectedNpc(a) && !isSelectedNpc(b));
                }
                remapCommitmentBranch(snap,keepPerson);
            }
        }
        updateAllBeliefs(this, row => isSelectedNpc(row.npcId) || isSelectedNpc(row.targetNpcId) ? null : row);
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

    isNpcArchived(npcId) {
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved !== 'string' || !resolved) return false;
        return this.archivedNpcs.has(resolved) || Boolean(this.npcs.get(resolved)?.archived);
    }

    /**
     * 按聊天软归档路人/退场角色：只写入稳定 npcId，不删除任何事件、事实或知识边，
     * 因而共同历史、别名占用与其他角色的授权保持原样。
     */
    archiveNpc(npcId) {
        if (isPersonaReference(this, npcId) || reservedPersonaId(this, npcId)) return null;
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved !== 'string' || !resolved.trim() || this.findExcludedNpc(resolved)) return null;
        this.archivedNpcs.add(resolved);
        const npc = this.npcs.get(resolved);
        if (npc) npc.archived = true;
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return resolved;
    }

    /**
     * 将背景角色恢复为活跃角色，原有记忆、关系、档案与别名完整保留。
     */
    restoreNpc(npcId) {
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved !== 'string' || !resolved.trim()) return null;
        const npc = this.npcs.get(resolved);
        if (!this.archivedNpcs.has(resolved) && !npc?.archived) return null;
        this.archivedNpcs.delete(resolved);
        if (npc) delete npc.archived;
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return resolved;
    }

    hasFactHolderAtFloor(factId, currentMsgId = Infinity) {
        for (const edges of this.knowledgeEdges.values()) {
            const edge = edges?.get?.(factId);
            if (edge && !(edge.learnedAtMsg > currentMsgId)) return true;
        }
        for (const persona of this.personas?.values?.() || []) {
            const edge = persona?.knowledge?.get?.(factId);
            if (edge && !(edge.learnedAtMsg > currentMsgId)) return true;
        }
        return false;
    }

    isSupersededAtFloor(fact, currentMsgId = Infinity) {
        if (!fact) return false;
        const seen = new Set([fact.id]);
        let next = this.facts.get(fact.supersededBy);
        while (next && !seen.has(next.id)) {
            if (!(next.messageId > currentMsgId)) return true;
            seen.add(next.id);
            next = this.facts.get(next.supersededBy);
        }
        return false;
    }

    hasEnabledNarration() {
        for (const fact of this.facts.values()) if (fact.narratorBackground === true) return true;
        return false;
    }

    listNarratorCandidates() {
        const candidates = attributionRows(this);
        candidates.sort((a, b) =>
            (Number(b.enabled) - Number(a.enabled)) ||
            ((b.messageId ?? -1) - (a.messageId ?? -1)) ||
            ((b.orderIndex ?? 0) - (a.orderIndex ?? 0))
        );
        return candidates;
    }

    setNarratorBackground(id, enabled, secretConfirmed = false) {
        const fact = this.resolveFactRef(id);
        if (!fact) throw new Error('未找到事实 ' + id);
        if (enabled) {
            if (this.hasFactHolderAtFloor(fact.id)) throw new Error('已存在角色知情边，无法标记为旁白背景');
            if (fact.isSecret && secretConfirmed !== true) throw new Error('请先确认将这条秘密用于旁白');
            if (!attributionRows(this).some(f => f.id === fact.id)) throw new Error('事实已有归属或来源已失效，请刷新列表');
        }
        fact.narratorBackground = enabled === true;
        fact.narratorChoice = enabled ? (fact.isSecret ? 'secret' : 'on') : 'off';
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return fact.narratorBackground;
    }

    // The caller supplies only the current branch's filtered prose, after
    // reconciling changed/deleted floors. No API, embedding or history replay.
    reconcileAttribution(sourceFor, { floor = null, audit = true, disabled = null } = {}) {
        const result = { corrected: 0, repaired: 0, activated: 0 };
        const sources = new Map();
        const source = fact => {
            const event = this.events.get(fact.eventId);
            if (!event || event.sourceDeleted || this.isFactSourceDeleted(fact) ||
                event.npcRepair || event.backfill?.book || event.messageId !== fact.messageId) return null;
            if (!sources.has(event.id)) {
                const text = sourceFor(fact.messageId, event);
                sources.set(event.id, text ? { text, mayDeny: /没|不|未|无|睡|昏|离场|无法|never|didn|couldn/iu.test(text) } : null);
            }
            return sources.get(event.id);
        };
        if (disabled?.size) {
            for (const [shortId, summary] of disabled) {
                const fact = this.resolveFactRef(shortId);
                if (!fact || fact.narratorChoice || fact.narratorBackground || (floor !== null && fact.messageId !== floor) ||
                    !summary || fact.content.slice(0, 80) !== summary) continue;
                fact.narratorChoice = 'off';
                result.preserved = (result.preserved || 0) + 1;
            }
        }
        if (audit) {
            const roster = [...this.npcs.values()].flatMap(n => [n.name, ...(n.aliases || [])]);
            for (const [npcId, edges] of this.knowledgeEdges) {
                const npc = this.npcs.get(npcId);
                if (!npc) continue;
                const names = [npcId, npc.name, ...(npc.aliases || [])].filter(n => n && this.resolveNpcId(n) === npcId);
                for (const [id, edge] of edges) {
                    const fact = this.facts.get(id);
                    if (!fact || (floor !== null && fact.messageId !== floor) || fact.manual || fact.authorOriginalContent ||
                        edge.forgotten || edge.manual || fact.sourceDeleted) continue;
                    if (edge.sourceType !== 'WITNESS' && !edge.history?.some(r => r.sourceType === 'WITNESS')) continue;
                    const basis = source(fact);
                    if (!basis?.mayDeny) continue;
                    const history = historyOf(edge);
                    const keep = history.filter(r => r.sourceType !== 'WITNESS' || r.learnedAtMsg !== fact.messageId ||
                        r.forgotten || r.manual || r.distortedContent);
                    if (keep.length === history.length || !deniedWitnessInSource(basis.text, names, fact.content, roster)) continue;
                    const changes = this._correctionPlan(npcId, id, this._knowledgeEntries(), [],
                        keep.length ? rebuildKnowledge(keep) : null);
                    this._applyKnowledgeCorrection(changes);
                    fact.evidenceIssue = true;
                    result.corrected++;
                }
            }
        }
        for (const row of attributionRows(this, Infinity, { localFloor: floor })) {
            if (!row.canActivate && (row.kind !== 'review' || row.isSecret)) continue;
            const fact = this.facts.get(row.id);
            const event = this.events.get(fact.eventId);
            if (!event || event.partialDelta || event.incompleteExtraction || event.segmentOf ||
                event.segmentIds?.length || event.backfill?.rejectedFactIds?.includes(fact.id)) continue;
            const basis = source(fact);
            if (!basis) continue;
            basis.sentences ??= literalSentences(basis.text);
            if (row.canActivate && basis.sentences.has(attributionKey(fact.content))) {
                fact.worldVerified = true;
                fact.narratorChoice = 'auto';
                fact.narratorBackground = true;
                result.activated++;
                continue;
            }
            const npcId = literalActor(this, fact, event, basis.sentences);
            if (!npcId) continue;
            const grant = { npcId, factId: fact.id, sourceType: 'ACTOR', sceneId: event.id,
                learnedAtMsg: fact.messageId, quote: fact.content };
            if (!npcGrantVerifier(basis.text, this)(grant, fact) && this.grantKnowledge(grant)) result.repaired++;
        }
        if (result.activated || result.preserved) this.graphVersion++;
        return result;
    }

    buildNarratorBlock(query, currentMsgId = Infinity, budget = 0, { presetCalendar = false, visibleFullFloors = null } = {}) {
        const opening = '<narrator_memory>\nNarration only. NPCs need independent knowledge.';
        const closing = '</narrator_memory>';
        let remaining = budget - opening.length - closing.length - 1;
        if (remaining <= 0 || typeof query !== 'string' || !query.trim()) return '';
        const queryTerms = words(query);
        if (!queryTerms.size) return '';

        const lowerQuery = query.toLowerCase();
        const currentFacts = [];
        if (!this.hasEnabledNarration()) return '';
        for (const row of attributionRows(this, currentMsgId, { enabledOnly: true })) {
            if (row.automatic && visibleFullFloors?.has?.(row.messageId)) continue;
            const fact = this.facts.get(row.id);
            const metadata = [...new Set([...(fact.entities || []), ...(fact.keywords || [])]
                .filter(term => typeof term === 'string' && term.trim())
                .map(term => term.trim().toLowerCase()))];
            const factTerms = words([fact.content, ...metadata].join(' '));
            let score = 0;
            for (const term of queryTerms) {
                if (term.length >= 2 && factTerms.has(term) &&
                    !/^(?:今天|明天|昨天|刚才|这里|那里|现在|我们|他们|一个|什么|怎么|开始|全面|正式|即日起|一直|已经|仍然|the|this|that|and|with)$/iu.test(term)) score++;
            }
            for (const term of metadata) {
                if (term.length >= 2 && lowerQuery.includes(term) && words(term).size && fact.content.toLowerCase().includes(term)) score += 0.5;
            }
            if (score > 0) currentFacts.push({ fact, score });
        }
        if (!currentFacts.length) return '';

        currentFacts.sort((a, b) => b.score - a.score || compareFactsChronologically(a, b));
        const lines = [];
        const storyTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const floor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;
        for (const { fact } of currentFacts) {
            const time = formatChronologicalLabel(fact, null, storyTime, floor, presetCalendar);
            const line = escapeXmlCloseTags(`- [${time} | 旁白背景 | id=${fact.shortId || fact.id}] ${fact.content}`);
            if (line.length + 1 > remaining) continue;
            lines.push(line);
            remaining -= line.length + 1;
            if (lines.length === 3) break;
        }
        return lines.length ? [opening, ...lines, closing].join('\n') : '';
    }

    registerNpc(npcId, name = npcId, aliases = []) {
        if (reservedPersonaId(this, npcId)) return null;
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
        if (isPersonaReference(this, npcId)) return null;
        return this.registerNpc(npcId, name, aliases);
    }

    setAbilities(npcId, values) {
        const abilities = abilityNames(values);
        const resolved = this.ensureNpc(npcId);
        if (resolved) this.npcs.get(resolved).abilities = abilities;
    }

    getNpcProfile(npcId) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const npc = resolved ? this.npcs.get(resolved) : null;
        const p = npc?.profile;
        return {
            npcId: resolved || npcId || '',
            role: sanitizeProfileText(p?.role),
            appearance: sanitizeProfileText(p?.appearance),
            status: sanitizeProfileText(p?.status),
            publicTraits: sanitizeProfileText(p?.publicTraits),
            privateTraits: sanitizeProfileText(p?.privateTraits),
            loreSeeded: Boolean(p?.loreSeeded),
            loreStatus:p?.loreStatus || (p?.loreEntryHash ? 'ready':'waiting'),
            protectedFields:PROFILE_FIELDS.filter(key=> !p?.allowUpdates?.includes(key) &&
                (p?.revisions?.findLast(rev=>hasOwn(rev.next,key)||hasOwn(rev.prev,key))?.source || p?.baselineSources?.[key])==='manual'),
            loreEntryHash: typeof p?.loreEntryHash === 'string' ? p.loreEntryHash : '',
            updatedAtMsg: Number.isInteger(p?.updatedAtMsg) ? p.updatedAtMsg : null,
            source: typeof p?.source === 'string' ? p.source : '',
            revisionCount: Array.isArray(p?.revisions) ? p.revisions.length : 0
        };
    }

    // Inspector only. Do not include earlier private values in model-facing snapshots.
    getNpcProfileHistory(npcId) {
        const id = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const profile = this.npcs.get(id)?.profile;
        const revisions = [...(profile?.revisions || [])].sort((a, b) => a.floor - b.floor);
        const fields = {};
        const changes = [];
        for (const key of PROFILE_FIELDS) {
            const first = revisions.find(r => hasOwn(r.prev, key));
            const value = sanitizeProfileText(first ? first.prev[key] : profile?.[key]);
            const source = profile?.baselineSources?.[key] || '';
            if (value || source) {
                fields[key] = { floor: null, source };
                changes.push({ key, floor: null, source, previous: '', value });
            }
        }
        for (const [i, rev] of revisions.entries()) {
            for (const key of PROFILE_FIELDS) {
                if (!hasOwn(rev.prev, key) && !hasOwn(rev.next, key)) continue;
                const value = resolveProfileRevisionNext(revisions, i, key, profile[key]);
                const previous = sanitizeProfileText(rev.prev?.[key]);
                fields[key] = { floor: rev.floor, source: rev.source || '' };
                changes.push({ key, ...fields[key], previous, value });
            }
        }
        return { fields, changes: changes.reverse() };
    }

    hasPublicProfileContent(npcId) {
        const p = this.getNpcProfile(npcId);
        return Boolean(p.role || p.appearance || p.status || p.publicTraits);
    }

    roleStatesAt(npcId, floor = Infinity, withHistory = false) {
        return roleStatesAt(this, this.resolveNpcId(npcId), floor, withHistory);
    }

    updateRoleState(npcId, patch, { floor } = {}) {
        return setRoleState(this, this.resolveNpcId(npcId), patch, floor);
    }

    importRoleStates(rows) {
        return importRoleStates(this, rows);
    }

    recordStoryStates(changes, eventId, segment, prose) {
        const sentences = splitBalancedSentences(prose).map(t => t.trim()).filter(Boolean);
        return addStoryStates(this, changes, eventId, segment, new Set(sentences));
    }

    roleStateLines(npcId, context) {
        return selectRoleStates(this, this.resolveNpcId(npcId), context, words);
    }

    getNpcProfileAtFloor(npcId, maxFloor = Infinity) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const npc = resolved ? this.npcs.get(resolved) : null;
        const prof = npc?.profile;
        if (!prof || typeof prof !== 'object' || !Number.isFinite(maxFloor)) {
            return this.getNpcProfile(resolved || npcId);
        }
        const revs = Array.isArray(prof.revisions) ? prof.revisions : [];
        if (!revs.length || revs.every(r => r.floor <= maxFloor)) {
            return this.getNpcProfile(resolved);
        }
        const surviving = revs.filter(r => r.floor <= maxFloor);
        const { values } = computeProfileStateFromRevisions(prof, surviving, { rebase: false });
        return {
            ...this.getNpcProfile(resolved),
            ...values,
            source: surviving.at(-1)?.source || '',
            updatedAtMsg: surviving.at(-1)?.floor ?? null,
            revisionCount: surviving.length
        };
    }

    formatNpcProfileText(npcId, { includePrivate = true, maxFloor = Infinity } = {}) {
        const p = Number.isFinite(maxFloor) ? this.getNpcProfileAtFloor(npcId, maxFloor) : this.getNpcProfile(npcId);
        const pub = [];
        if (p.role) pub.push(`身份：${p.role}`);
        if (p.appearance) pub.push(`外显：${p.appearance}`);
        if (p.status) pub.push(`处境：${p.status}`);
        if (p.publicTraits) pub.push(`公开印象：${p.publicTraits}`);
        const publicText = pub.join(' ｜ ');
        const privateText = includePrivate && p.privateTraits ? p.privateTraits : '';
        return { publicText, privateText, hasAny: Boolean(publicText || privateText) };
    }

    /**
     * 原地更新角色固有属性档案（与事件记忆 facts 严格分离）。
     * - 剧情自动更新（source='story'/'lorebook'）附带 floor 修订记录（同时保存 prev 与 next，区分 null 清空），删楼/Swipe/截断时按修订链重放；
     * - 手动编辑传入楼号时保留修订链，未传楼号或关闭修订时只修正已更改字段的历史基线；
     * - onlyEmpty=true 用于自动世界书初始化，绝不覆写剧情已确立的非空动态字段；
     * - abilities 仅允许在 manual 或显式 allowAbilities=true（如世界书初始化）时写入，防止主模型回复私自给角色加专长。
     */
    updateNpcProfile(npcId, patch = {}, options = {}) {
        const {
            floor = null,
            source = 'story',
            recordRevision = true,
            onlyEmpty = false,
            addAliases = null,
            addAbilities = null,
            allowAbilities = false,
            loreSeeded = null,
            loreStatus = null,
            loreEntryHash = null
        } = options;
        const resolved = this.ensureNpc(npcId);
        if (!resolved) return { changed: false, npcId: '', addedAbilities: [] };
        const npc = this.npcs.get(resolved);
        if (!npc.profile || typeof npc.profile !== 'object') {
            npc.profile = emptyNpcProfile();
        }
        const prof = npc.profile;
        if (!Array.isArray(prof.revisions)) prof.revisions = [];

        const prevChanged = {};
        const nextChanged = {};
        const preservedFields = [];
        // Compare with the value *at the source*, not with the newest value.
        // A late #6 observation must be replayed before a known #8 change.
        const late = recordRevision && Number.isInteger(floor) && prof.revisions.some(r=>r.floor>floor);
        const earlier = late ? computeProfileStateFromRevisions(prof,prof.revisions.filter(r=>r.floor<=floor)).values : null;
        let changed = false;
        if (patch && typeof patch === 'object') {
            for (const key of PROFILE_FIELDS) {
                if (patch[key] === undefined) continue;
                const isExplicitClear = patch[key] === null;
                const nextVal = isExplicitClear ? '' : sanitizeProfileText(patch[key]);
                // 非手动模式不以空串清空已有槽位（除非显式 null 要求清除）
                if (source !== 'manual' && !isExplicitClear && !nextVal) continue;
                const oldVal = sanitizeProfileText(earlier ? earlier[key] : prof[key]);
                const originAtFloor=prof.revisions.findLast(rev=>(!late||rev.floor<=floor) &&
                    (hasOwn(rev.prev,key)||hasOwn(rev.next,key)))?.source || prof.baselineSources?.[key];
                if (source==='story' && originAtFloor==='manual' && !prof.allowUpdates?.includes(key)) {
                    preservedFields.push(key);
                    continue;
                }
                if (source==='manual' && prof.allowUpdates?.includes(key)) {
                    prof.allowUpdates=prof.allowUpdates.filter(k=>k!==key);
                    changed=true;
                }
                if (onlyEmpty && oldVal) continue;
                // Reaffirming an existing book value in the story supplies
                // independent evidence even if the displayed value is equal.
                if (nextVal !== oldVal || (source==='story' && originAtFloor==='lorebook' && nextVal)) {
                    // Read provenance at write time, including edits made while
                    // the lorebook was loading. A deliberate clear is an edit.
                    if (source === 'lorebook') {
                        const last = prof.revisions.findLast(r => hasOwn(r.prev, key) || hasOwn(r.next, key));
                        const origin = last ? last.source : prof.baselineSources?.[key] || (oldVal && prof.source);
                        if (origin !== 'lorebook' && (origin || oldVal || last) &&
                            !(origin==='manual' && prof.allowUpdates?.includes(key))) {
                            preservedFields.push(key);
                            continue;
                        }
                    }
                    prevChanged[key] = oldVal;
                    nextChanged[key] = isExplicitClear ? null : nextVal;
                    prof[key] = nextVal;
                    changed = true;
                }
            }
        }

        if (Array.isArray(addAliases) && addAliases.length) {
            const existing = new Set([
                resolved.toLowerCase(),
                String(npc.name || resolved).trim().toLowerCase(),
                ...(npc.aliases || []).map(a => String(a || '').trim().toLowerCase())
            ]);
            if (source === 'lorebook' && Array.isArray(npc.rejectedAliases)) {
                for (const name of npc.rejectedAliases) {
                    if (typeof name === 'string') existing.add(name.trim().toLowerCase());
                }
            }
            if (!Array.isArray(npc.aliases)) npc.aliases = [];
            for (const raw of addAliases) {
                const a = typeof raw === 'string' ? raw.trim() : '';
                if (!a || a.length > 32 || existing.has(a.toLowerCase())) continue;
                npc.aliases.push(a);
                existing.add(a.toLowerCase());
                changed = true;
            }
        }

        const addedAbilities = [];
        if ((source === 'manual' || allowAbilities) && Array.isArray(addAbilities) && addAbilities.length) {
            const cur = new Set(Array.isArray(npc.abilities) ? npc.abilities : []);
            for (const raw of addAbilities) {
                const ab = typeof raw === 'string' ? raw.trim() : '';
                if (!ab || cur.has(ab)) continue;
                cur.add(ab);
                addedAbilities.push(ab);
                changed = true;
            }
            npc.abilities = [...cur];
        }

        if (loreStatus && prof.loreStatus!==loreStatus) {
            prof.loreStatus=loreStatus;
            changed=true;
        }
        const loreSeededApplied = typeof loreSeeded === 'boolean' && loreSeeded && !prof.loreSeeded;
        if (typeof loreSeeded === 'boolean' && prof.loreSeeded !== loreSeeded) {
            prof.loreSeeded = loreSeeded;
            changed = true;
        }
        if (typeof loreEntryHash === 'string' && prof.loreEntryHash !== loreEntryHash) {
            prof.loreEntryHash = loreEntryHash;
            changed = true;
        }

        if (changed) {
            const dated = recordRevision && Number.isInteger(floor) && floor >= 0;
            const touched = Object.keys(prevChanged);
            if (!dated && touched.length) {
                for (const key of touched) (prof.baselineSources ??= {})[key] = source;
            }
            if (source === 'manual' && !dated && touched.length) {
                // A global correction must also survive switching to an inactive reply.
                const strip = rev => {
                    for (const key of touched) {
                        if (rev.prev) delete rev.prev[key];
                        if (rev.next) delete rev.next[key];
                    }
                    return Object.keys(rev.prev || {}).length || Object.keys(rev.next || {}).length || rev.loreSeeded;
                };
                prof.revisions = prof.revisions.filter(strip);
                for (const branches of this.swipeBranches.values()) {
                    for (const snap of branches.values()) {
                        if (snap.profileOps) snap.profileOps = snap.profileOps.filter(([id, op]) => id !== resolved || strip(op));
                    }
                }
                prof.updatedAtMsg = prof.revisions.at(-1)?.floor ?? null;
            }
            if (source && (source !== 'lorebook' || !prof.source)) prof.source = source;
            if (Number.isInteger(floor) && floor >= 0 && (source !== 'manual' || dated)) {
                prof.updatedAtMsg = Number.isInteger(prof.updatedAtMsg) ? Math.max(prof.updatedAtMsg, floor) : floor;
                if (dated && (touched.length || loreSeededApplied)) {
                    // Do not coalesce across a manual edit or another source on the same floor.
                    const latest = prof.revisions.findLast(r => r.floor === floor);
                    const sameFloor = source !== 'manual' && latest?.source === source ? latest : null;
                    if (sameFloor) {
                        for (const [k, v] of Object.entries(prevChanged)) {
                            if (!hasOwn(sameFloor.prev, k)) sameFloor.prev[k] = v;
                        }
                        if (!sameFloor.next) sameFloor.next = {};
                        for (const [k, v] of Object.entries(nextChanged)) {
                            sameFloor.next[k] = v;
                        }
                        if (loreSeededApplied) sameFloor.loreSeeded = true;
                    } else {
                        prof.revisions.push({
                            floor,
                            prev: prevChanged,
                            next: nextChanged,
                            source,
                            ...(loreSeededApplied ? { loreSeeded: true } : {})
                        });
                        prof.revisions.sort((a, b) => a.floor - b.floor);
                    }
                }
            }
            if (late && touched.length) {
                const {values,rebased}=computeProfileStateFromRevisions(prof,prof.revisions,{rebase:true});
                Object.assign(prof,values,{revisions:rebased});
            }
            this.graphVersion++;
        }
        return { changed, npcId: resolved, addedAbilities, profile: this.getNpcProfile(resolved),
            ...(preservedFields.length && { preservedFields }) };
    }

    // No grants are created by this projection. Only literal, current,
    // unambiguous observations may supplement the optional profile patch.
    projectProfileChanges(facts, floor, prose, explicit = []) {
        if (!Number.isInteger(floor) || floor<0 || !prose || !Array.isArray(facts)) return 0;
        let count=projectPersonaChanges(this,facts,floor,prose);
        const fields={职业:'role',职务:'role',身份:'role',role:'role',occupation:'role',
            当前处境:'status',伤势:'status',身体状态:'status',健康:'status',status:'status',health:'status',condition:'status',
            外貌:'appearance',外观:'appearance',appearance:'appearance'};
        const seen=new Map();
        const uncertain=/如果|假如|可能|仿佛|似乎|据说|听说|打算|计划|明天|希望|记得|回忆|当年|曾经|梦见|假装|谎称|还没|并未|否认|没有|并非|[？?]|[“”「」]/u;
        for(const fact of facts) {
            if (!fact?.content || fact.isSecret || fact.sourceDeleted || fact.isFalseRumor || fact.inferenceTarget || fact.subtle) continue;
            const literal=String(fact.quote || (prose.includes(fact.content) ? fact.content:fact.anchor||'')).trim();
            const at=prose.indexOf(literal);
            if (at<0 || prose.indexOf(literal,at+1)!==-1 || literal.length>200) continue;
            const start=Math.max(...['。','！','？','\n'].map(s=>prose.lastIndexOf(s,at-1)))+1;
            const line=prose.slice(start,at+literal.length);
            if (uncertain.test(line)) continue;
            const state=fact.state;
            const owners=[...this.npcs.values()].filter(n=>n.name?.length>=2 && literal.includes(n.name));
            if (owners.length!==1) continue;
            const owner=owners[0],id=owner.id;
            if (this.excludedNpcs.has(id)) continue;
            const patch=seen.get(id)||{};
            const attr=state && Object.hasOwn(fields,state.field) ? fields[state.field]:null;
            const val=typeof state?.value==='string' ? state.value.trim() : '';
            if (attr && state.entity===owner.name && val && val.length<=100 && literal.includes(val) &&
                !/[<>]|不是|不再|未能|尚未|不曾|并不|没|未/.test(line)) patch[attr]=val;
            const after=literal.slice(literal.indexOf(owner.name)+owner.name.length);
            const injury=after.match(/^(?:的)?((?:左|右)?(?:手臂|小臂|肩膀|大腿|小腿|手腕|手掌|脚踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|伤口|伤势))(?:的)?(?:骨折|伤口|伤势)?(?:现已|已经|终于|完全|彻底|已|基本|都){0,3}(痊愈|康复|愈合|骨折|扭伤|受伤|脱臼)(?:了)?[。！,， ]?$/u);
            if (injury && !/未|没|不|基本/.test(after)) {
                const [,part,change]=injury;
                const old=patch.status || this.getNpcProfileAtFloor(id,floor).status;
                const next=part+(/痊愈|康复|愈合/.test(change)?'已':'')+change;
                const items=old.split(/[；;，,]/u).map(v=>v.trim()).filter(Boolean);
                const n=items.findIndex(x=>x.startsWith(part) && /骨折|扭伤|受伤|脱臼|痊愈|康复|愈合/.test(x));
                if (n>=0) items[n]=next;
                else items.push(next);
                if (items.join('；').length<=160) patch.status=items.join('；');
            }
            if (Object.keys(patch).length) seen.set(id,patch);
        }
        for(const [id,patch] of seen) {
            for(const row of explicit) if (row && this.resolveNpcId(row.npc||row.npcId||row.name||'')===id) {
                for(const k of Object.keys(patch)) if(row[k]!=null && row[k]!=='') delete patch[k];
            }
            if(Object.keys(patch).length && this.updateNpcProfile(id,patch,{floor,source:'story'}).changed) count++;
        }
        return count;
    }

    rollbackProfileAtFloor(floorIndex) {
        if (!Number.isInteger(floorIndex)) return;
        for (const npc of this.npcs.values()) {
            const prof = npc?.profile;
            if (!prof || !Array.isArray(prof.revisions) || !prof.revisions.length) continue;
            const removed = prof.revisions.filter(r => r.floor === floorIndex);
            if (!removed.length) continue;
            const surviving = prof.revisions.filter(r => r.floor !== floorIndex);
            const { values, rebased } = computeProfileStateFromRevisions(prof, surviving, { rebase: true });
            for (const k of PROFILE_FIELDS) prof[k] = values[k];
            prof.revisions = rebased;
            prof.updatedAtMsg = rebased.length ? rebased[rebased.length - 1].floor : null;
            prof.source = rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || '';
            if (removed.some(r => r.loreSeeded) && !rebased.some(r => r.loreSeeded)) {
                prof.loreSeeded = false;
                prof.loreEntryHash = '';
                prof.loreStatus='waiting';
            }
        }
    }

    rollbackProfileFromFloor(minFloor) {
        if (!Number.isInteger(minFloor)) return;
        for (const npc of this.npcs.values()) {
            const prof = npc?.profile;
            if (!prof || !Array.isArray(prof.revisions) || !prof.revisions.length) continue;
            const removed = prof.revisions.filter(r => r.floor >= minFloor);
            if (!removed.length) continue;
            const surviving = prof.revisions.filter(r => r.floor < minFloor);
            const { values, rebased } = computeProfileStateFromRevisions(prof, surviving, { rebase: true });
            for (const k of PROFILE_FIELDS) prof[k] = values[k];
            prof.revisions = rebased;
            prof.updatedAtMsg = rebased.length ? rebased[rebased.length - 1].floor : null;
            prof.source = rebased.at(-1)?.source || Object.values(prof.baselineSources || {})[0] || '';
            if (removed.some(r => r.loreSeeded) && !rebased.some(r => r.loreSeeded)) {
                prof.loreSeeded = false;
                prof.loreEntryHash = '';
                prof.loreStatus='waiting';
            }
        }
    }

    shiftProfileRevisionsAfterDelete(deletedIndex) {
        if (!Number.isInteger(deletedIndex)) return;
        for (const npc of this.npcs.values()) {
            const prof = npc?.profile;
            if (!prof) continue;
            if (Array.isArray(prof.revisions) && prof.revisions.length) {
                prof.revisions = prof.revisions
                    .filter(r => r.floor !== deletedIndex)
                    .map(r => ({ ...r, floor: r.floor > deletedIndex ? r.floor - 1 : r.floor }));
            }
            if (Number.isInteger(prof.updatedAtMsg)) {
                if (prof.updatedAtMsg === deletedIndex) {
                    prof.updatedAtMsg = prof.revisions?.length ? prof.revisions[prof.revisions.length - 1].floor : null;
                } else if (prof.updatedAtMsg > deletedIndex) {
                    prof.updatedAtMsg -= 1;
                }
            }
        }
    }

    _normalizeFactTagList(raw, { resolveNpc = false } = {}) {
        const list = Array.isArray(raw)
            ? raw
            : (typeof raw === 'string' ? raw.split(/[,，、;；\r\n]+/) : []);
        const out = [];
        const seen = new Set();
        for (const item of list) {
            let clean = String(item ?? '').trim().slice(0, 48);
            if (!clean) continue;
            if (resolveNpc) {
                const resolved = this.resolveNpcId(clean);
                if (resolved && this.npcs.has(resolved)) clean = resolved;
            }
            if (seen.has(clean)) continue;
            seen.add(clean);
            out.push(clean);
            if (out.length >= 24) break;
        }
        return out;
    }

    updateFact(factId, patch = {}) {
        const fact = this.resolveFactRef(factId);
        if (!fact || !patch || typeof patch !== 'object') return false;
        let changed = false;
        let contentChanged = false;
        if (typeof patch.content === 'string') {
            const nextText = patch.content.trim();
            if (nextText && nextText !== fact.content) {
                fact.content = nextText;
                delete fact._termsCache;
                fact.embedding = null;
                delete fact.embeddingSpace;
                changed = true;
                contentChanged = true;
            }
        }
        if (typeof patch.isSecret === 'boolean' && patch.isSecret !== Boolean(fact.isSecret)) {
            fact.isSecret = patch.isSecret;
            changed = true;
        }
        if (typeof patch.isCore === 'boolean' && patch.isCore !== Boolean(fact.isCore)) {
            fact.isCore = patch.isCore;
            changed = true;
        }
        if (typeof patch.timestamp === 'string') {
            const ts = patch.timestamp.trim();
            if (ts !== (fact.timestamp || '')) {
                fact.timestamp = ts;
                changed = true;
            }
        }
        if (patch.entities !== undefined) {
            const nextEntities = this._normalizeFactTagList(patch.entities, { resolveNpc: true });
            if (JSON.stringify(nextEntities) !== JSON.stringify(fact.entities || [])) {
                fact.entities = nextEntities;
                fact.authorTags = true;
                delete fact._termsCache;
                changed = true;
            }
        }
        if (patch.keywords !== undefined) {
            const nextKeywords = this._normalizeFactTagList(patch.keywords);
            if (JSON.stringify(nextKeywords) !== JSON.stringify(fact.keywords || [])) {
                fact.keywords = nextKeywords;
                fact.authorTags = true;
                delete fact._termsCache;
                changed = true;
            }
        }
        if (changed) {
            if (contentChanged) this.invalidateChaptersByFactIds(new Set([fact.id]));
            this.rebuildDerivedIndexes();
        }
        return changed;
    }

    /**
     * 设置/修改事实的核心记忆标记 (fact.isCore)，支持完整 ID 或 shortId
     */
    setFactCore(factId, isCore) {
        const fact = this.resolveFactRef(factId);
        if (!fact) return false;
        const next = Boolean(isCore);
        if (Boolean(fact.isCore) !== next) {
            fact.isCore = next;
            this.graphVersion++;
            this._episodeCache?.clear?.();
        }
        return true;
    }

    /**
     * 单次原子编辑事实本体与指定角色的既有认知边（修复 #5、#21）：
     * 绝不替换原认知边的 learnedAtMsg / sourceType / confidence / learnedTriggers，也不会因切角色误授他人。
     */
    editFactAndNpcEdge(factId, npcId, { content, isSecret, isCore, timestamp, distortedContent, entities, keywords } = {}) {
        const fact = this.resolveFactRef(factId);
        if (!fact) return { ok: false, changed: false };
        let changed = false;
        let factContentChanged = false;
        if (typeof content === 'string') {
            const nextText = content.trim();
            if (nextText && nextText !== fact.content) {
                fact.content = nextText;
                delete fact._termsCache;
                fact.embedding = null;
                delete fact.embeddingSpace;
                changed = true;
                factContentChanged = true;
            }
        }
        if (typeof isSecret === 'boolean' && isSecret !== Boolean(fact.isSecret)) {
            fact.isSecret = isSecret;
            changed = true;
        }
        if (typeof isCore === 'boolean' && isCore !== Boolean(fact.isCore)) {
            fact.isCore = isCore;
            changed = true;
        }
        if (typeof timestamp === 'string') {
            const ts = timestamp.trim();
            if (ts !== (fact.timestamp || '')) {
                fact.timestamp = ts;
                changed = true;
            }
        }
        if (entities !== undefined) {
            const nextEntities = this._normalizeFactTagList(entities, { resolveNpc: true });
            if (JSON.stringify(nextEntities) !== JSON.stringify(fact.entities || [])) {
                fact.entities = nextEntities;
                fact.authorTags = true;
                delete fact._termsCache;
                changed = true;
            }
        }
        if (keywords !== undefined) {
            const nextKeywords = this._normalizeFactTagList(keywords);
            if (JSON.stringify(nextKeywords) !== JSON.stringify(fact.keywords || [])) {
                fact.keywords = nextKeywords;
                fact.authorTags = true;
                delete fact._termsCache;
                changed = true;
            }
        }
        const resolvedNpc = npcId ? this.resolveNpcId(npcId) : '';
        let edgeDistortedChanged = false;
        if (resolvedNpc && distortedContent !== undefined) {
            const existingEdge = this.knowledgeEdges.get(resolvedNpc)?.get(fact.id);
            if (existingEdge) {
                const nextDist = typeof distortedContent === 'string' && distortedContent.trim() ? distortedContent.trim() : null;
                const oldDist = existingEdge.distortedContent || null;
                if (nextDist !== oldDist) {
                    if (nextDist) existingEdge.distortedContent = nextDist;
                    else delete existingEdge.distortedContent;
                    delete existingEdge.distortedEmbedding;
                    delete existingEdge.distortedEmbeddingSpace;
                    existingEdge.factId = fact.id;
                    changed = true;
                    edgeDistortedChanged = true;
                }
            }
        }
        if (changed) {
            if (factContentChanged) this.invalidateChaptersByFactIds(new Set([fact.id]));
            else if (edgeDistortedChanged && resolvedNpc) this.invalidateChaptersByFactIds(new Set([fact.id]), resolvedNpc);
            this.rebuildDerivedIndexes();
        }
        return { ok: true, changed, factId: fact.id, npcId: resolvedNpc };
    }

    addManualFact({
        content,
        messageId = 0,
        npcIds = [],
        sourceType = 'ACTOR',
        sourceNpc = null,
        distortedContent = null,
        isSecret = false,
        timestamp = '',
        entities = []
    } = {}) {
        const cleanContent = typeof content === 'string' ? content.trim() : '';
        if (!cleanContent) throw new Error('记忆内容不能为空');
        const floor = messageId !== null && messageId !== undefined && messageId !== '' && Number.isInteger(Number(messageId)) && Number(messageId) >= 0
            ? Number(messageId)
            : 0;
        const resolvedNpcs = [...new Set(
            (Array.isArray(npcIds) ? npcIds : [])
                .map(n => this.ensureNpc(String(n || '').trim()))
                .filter(Boolean)
        )];
        const validSrc = ['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED', 'RUMOR_FALSE'].includes(sourceType) ? sourceType : 'ACTOR';
        const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const eventId = `evt_manual_${floor}_${suffix}`;
        const factId = `fact_manual_${floor}_${suffix}`;
        const shortId = this.nextShortId();
        const mergedEntities = [...new Set([
            ...resolvedNpcs,
            ...(Array.isArray(entities) ? entities.map(e => String(e || '').trim()).filter(Boolean) : [])
        ])];
        this.events.set(eventId, {
            id: eventId,
            messageId: floor,
            timestamp: typeof timestamp === 'string' ? timestamp.trim() : '',
            participants: resolvedNpcs,
            manual: true
        });
        this.facts.set(factId, {
            id: factId,
            shortId,
            eventId,
            messageId: floor,
            orderIndex: this.facts.size,
            content: cleanContent,
            entities: mergedEntities,
            keywords: [],
            isSecret: Boolean(isSecret),
            timestamp: typeof timestamp === 'string' ? timestamp.trim() : '',
            manual: true,
            embedding: null
        });
        const cleanDistorted = typeof distortedContent === 'string' && distortedContent.trim() ? distortedContent.trim() : null;
        for (const nid of resolvedNpcs) {
            if (!this.knowledgeEdges.has(nid)) this.knowledgeEdges.set(nid, new Map());
            this.knowledgeEdges.get(nid).set(factId, {
                factId,
                sourceType: validSrc,
                sourceNpc: sourceNpc ? this.resolveNpcId(sourceNpc) : null,
                confidence: validSrc === 'RUMOR_FALSE' ? 0.55 : (validSrc === 'HEARSAY' ? 0.8 : 1.0),
                learnedAtMsg: floor,
                manual: true,
                ...(cleanDistorted ? { distortedContent: cleanDistorted } : {})
            });
        }
        this.rebuildDerivedIndexes();
        return { eventId, factId, shortId, npcIds: resolvedNpcs };
    }

    grantManualKnowledge(npcId, factId, options = {}) {
        const fact = this.resolveFactRef(factId);
        if (!fact || this.isFactSourceDeleted(fact)) return false;
        const prevEdge = this.knowledgeEdges.get(this.resolveNpcId(npcId))?.get(fact.id);
        const dated = !options.replace && options.learnedAtMsg != null && options.learnedAtMsg !== '';
        const prior = dated ? this.knowledgeAt(npcId, fact.id, Number(options.learnedAtMsg))
            : prevEdge?.forgotten ? null : prevEdge;
        const { sourceType = prior?.sourceType || 'WITNESS', sourceNpc = prior?.sourceNpc || null,
            distortedContent = prior?.distortedContent || null, learnedAtMsg = prevEdge?.learnedAtMsg,
            confidence = prior?.confidence } = options;
        if (sourceNpc && this.resolveNpcId(sourceNpc) === this.resolveNpcId(npcId)) return false;
        if (learnedAtMsg != null && learnedAtMsg !== '' &&
            (!Number.isInteger(Number(learnedAtMsg)) || Number(learnedAtMsg) < (fact.messageId ?? 0))) return false;
        const resolvedNpc = this.ensureNpc(String(npcId || '').trim());
        if (!resolvedNpc) return false;
        const validSrc = ['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED', 'RUMOR_FALSE'].includes(sourceType) ? sourceType : 'WITNESS';
        if (!this.knowledgeEdges.has(resolvedNpc)) this.knowledgeEdges.set(resolvedNpc, new Map());
        const hasLearnedArg = learnedAtMsg !== null && learnedAtMsg !== undefined && learnedAtMsg !== '';
        const parsedLearned = hasLearnedArg ? Number(learnedAtMsg) : NaN;
        const factFloor = Number.isInteger(fact.messageId) ? fact.messageId : 0;
        const floor = Number.isInteger(parsedLearned) && parsedLearned >= factFloor
            ? parsedLearned
            : factFloor;
        const hasConfArg = confidence !== null && confidence !== undefined && confidence !== '';
        const parsedConf = hasConfArg ? Number(confidence) : NaN;
        const resolvedConf = Number.isFinite(parsedConf)
            ? Math.min(1, Math.max(0, parsedConf))
            : (validSrc === 'RUMOR_FALSE' ? 0.55 : (validSrc === 'HEARSAY' ? 0.8 : 1.0));
        const cleanDistorted = typeof distortedContent === 'string' && distortedContent.trim() ? distortedContent.trim() : null;
        const edge = {
            factId: fact.id,
            sourceType: validSrc,
            sourceNpc: sourceNpc ? this.resolveNpcId(sourceNpc) : null,
            confidence: resolvedConf,
            learnedAtMsg: floor,
            manual: true,
            ...(validSrc === 'INFERRED' && prior?.basisFactIds && {basisFactIds: [...prior.basisFactIds]}),
            ...(validSrc === prior?.sourceType && prior.noticedCue && {noticedCue: prior.noticedCue}),
            ...(cleanDistorted ? { distortedContent: cleanDistorted } : {}),
            ...(Array.isArray(prior?.learnedTriggers) ? { learnedTriggers: [...prior.learnedTriggers] } : {}),
            ...(Number.isInteger(prior?.noiseCount) && prior.noiseCount > 0 ? { noiseCount: prior.noiseCount } : {})
        };
        let updated;
        if (options.replace && prior) {
            const accounts = historyOf(prior);
            // Several accounts can have the same speaker, text and floor.
            const index = accounts.findLastIndex(r => r.learnedAtMsg === prior.learnedAtMsg &&
                r.sourceType === prior.sourceType && r.sourceNpc === prior.sourceNpc &&
                r.distortedContent === prior.distortedContent && r.manual === prior.manual &&
                r.confidence === prior.confidence);
            if (index < 0) return false;
            accounts[index] = edge;
            updated = rebuildKnowledge(accounts);
        } else updated = addEvidence(prevEdge, edge);
        this.knowledgeEdges.get(resolvedNpc).set(fact.id, updated);
        if (fact.narratorBackground) { fact.narratorBackground = false; fact.narratorChoice = 'off'; }
        if (fact.authorRevoked) fact.authorRevoked = fact.authorRevoked.filter(id => id !== resolvedNpc);
        if (prevEdge) this.invalidateChaptersByFactIds(new Set([fact.id]), resolvedNpc);
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return true;
    }

    resolveAuditDuplicate(keepFactId, dropFactId) {
        const keep = this.resolveFactRef(keepFactId);
        const drop = this.resolveFactRef(dropFactId);
        if (!keep || !drop || keep.id === drop.id) return false;

        // 重定向被删副本上的覆盖链（supersededBy / supersedesFactId）与推断依据（basisFactIds），防止旧状态复活
        if (drop.supersededBy && drop.supersededBy !== keep.id && !keep.supersededBy) {
            keep.supersededBy = drop.supersededBy;
        }
        if (drop.supersedesFactId && drop.supersedesFactId !== keep.id && !keep.supersedesFactId) {
            keep.supersedesFactId = drop.supersedesFactId;
        }
        for (const f of this.facts.values()) {
            if (f.id === drop.id) continue;
            if (f.supersedesFactId === drop.id) {
                if (f.id === keep.id) delete f.supersedesFactId;
                else {
                    f.supersedesFactId = keep.id;
                    if (!keep.supersededBy) keep.supersededBy = f.id;
                }
            }
            if (f.supersededBy === drop.id) {
                if (f.id === keep.id) delete f.supersededBy;
                else f.supersededBy = keep.id;
            }
        }
        for (const [, edges] of this.knowledgeEdges) {
            const dEdge = edges.get(drop.id);
            if (dEdge) {
                const kEdge = edges.get(keep.id);
                if (!kEdge || (EDGE_PRIORITY[dEdge.sourceType] || 0) > (EDGE_PRIORITY[kEdge.sourceType] || 0)) {
                    edges.set(keep.id, { ...dEdge, factId: keep.id });
                }
                edges.delete(drop.id);
            }
            for (const edge of edges.values()) {
                if (Array.isArray(edge.basisFactIds) && edge.basisFactIds.includes(drop.id)) {
                    edge.basisFactIds = [...new Set(edge.basisFactIds.map(bid => (bid === drop.id ? keep.id : bid)).filter(bid => bid !== edge.factId))];
                }
            }
        }
        redirectPersonaEvidence(this, drop.id, keep.id);
        // The retained duplicate is now the source of every affected version.
        const receiptMerge = {fact: id => id === drop.id ? keep.id : id};
        updateReceipts(this, receiptMerge);
        const move = v => { if (v?.factId === drop.id) v.factId = keep.id; };
        const redirect = c => {
            move(c);
            for (const version of c.history || []) move(version);
        };
        for (const c of this.commitments.values()) redirect(c);
        for (const branches of this.swipeBranches.values()) for (const snap of branches.values()) {
            const own = snap.facts?.find(([id])=>id===drop.id)?.[1];
            if (own && (own.messageId!==drop.messageId || own.content!==drop.content)) continue;
            if (snap.verifiedRecalls?.length) snap.verifiedRecalls = mapReceipts(snap.verifiedRecalls, receiptMerge);
            for (const c of snap.commitmentsCreated || []) redirect(c);
            for (const row of snap.commitmentsResolved || []) move(row.version);
        }
        updateAllBeliefs(this, row => row.factId === drop.id ? { ...row, factId: keep.id } : row);
        return this.removeFact(drop.id);
    }

    _normalizeStateKey(state,floor) { return stateKey(this,state,floor); }
    isPersonaFact(fact) { return personaFact(this,fact); }
    needsPersonaProse(floor) {
        const actor=this.personaIdAtFloor(floor);
        if (!actor) return false;
        for (const id of this.factsByFloor.get(floor) || []) {
            const fact=this.facts.get(id);
            if (!fact || (fact.roleChange?.id!==actor && fact.personaAction!==actor) || this._isFactSourceDeleted(fact)) continue;
            let witnessed=false;
            for (const [npc,edges] of this.knowledgeEdges) {
                const edge=edges.get(id);
                if (!this.excludedNpcs.has(npc) && edge && !edge.forgotten && edge.confidence!==0) {
                    witnessed=true;
                    break;
                }
            }
            if (!witnessed) return true;
        }
        return false;
    }
    personaProfile(id=this.activePersonaId,at) { return readProfile(this,id,at); }
    editPersonaProfile(id,key,value,floor) { return editProfile(this,id,key,value,floor); }
    projectPersonaChanges(facts,floor,prose) { return projectPersonaChanges(this,facts,floor,prose); }

    restoreRoleSources(ctx, extract) {
        if (!this.personas.size || !Array.isArray(ctx?.chat) || this._roleSources===this.facts) return;
        this._roleSources=this.facts;
        if (this._checkLegacyRoles) repairStateLinks(this);
        this._checkLegacyRoles=false;
        this.factsByStateKey=new Map();
        const byFloor=new Map();
        for (const f of this.facts.values()) {
            if (f.state) this._indexFactState(f);
            if (f.roleChange || (!f.state && !this.isPersonaFact(f)) || this._isFactSourceDeleted(f)) continue;
            const floor=f.messageId, row=ctx.chat[floor], event=this.events.get(f.eventId);
            if (!row || row.is_user || !event || (event.swipe??0)!==(row.swipe_id??0)) continue;
            if (!byFloor.has(floor)) byFloor.set(floor,[]);
            byFloor.get(floor).push(f);
        }
        for (const [floor,rows] of byFloor) projectPersonaChanges(this,rows,floor,extract(ctx.chat[floor],floor));
    }

    _indexFactState(fact) {
        if (!fact?.id || !fact.state) return '';
        const key = this._normalizeStateKey(fact.state,fact.messageId);
        if (!key) return '';
        if (!this.factsByStateKey) this.factsByStateKey = new Map();
        if (!this.factsByStateKey.has(key)) this.factsByStateKey.set(key, new Set());
        this.factsByStateKey.get(key).add(fact.id);
        return key;
    }

    _isFactSourceDeleted(fact) {
        if (!fact) return false;
        const ev = this.events.get(fact.eventId);
        return Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted);
    }

    _hasSupersessionPath(startId, targetId) {
        if (!startId || !targetId) return false;
        const seen = new Set();
        let curId = startId;
        while (curId && !seen.has(curId)) {
            if (curId === targetId) return true;
            seen.add(curId);
            curId = this.facts.get(curId)?.supersedesFactId || null;
        }
        return false;
    }

    _factOrderCmp(a, b) {
        return (Number(a?.messageId) - Number(b?.messageId))
            || ((Number(a?.orderIndex) || 0) - (Number(b?.orderIndex) || 0))
            || String(a?.id || '').localeCompare(String(b?.id || ''));
    }

    _hasExplicitFlashbackTag(fact) {
        const ts = typeof fact?.timestamp === 'string' ? fact.timestamp.trim() : '';
        if (!ts) return false;
        return /(?:回忆|闪回|flashback)/i.test(ts);
    }

    _isUnnumberedFlashback(fact) {
        const ts = typeof fact?.timestamp === 'string' ? fact.timestamp.trim() : '';
        if (!ts) return false;
        if (parseStoryDayKey(ts)) return false;
        return /(?:回忆|闪回|多年前|几年前|\d+\s*年前|[一二三四五六七八九十百两]+\s*年前|昔日|往事|当初|前世|幼时|少年时|童年|flashback)/i.test(ts);
    }

    _compareStoryTimes(a, b) {
        const tsA = typeof a?.timestamp === 'string' ? a.timestamp.trim() : '';
        const tsB = typeof b?.timestamp === 'string' ? b.timestamp.trim() : '';
        if (!tsA || !tsB) return null;
        const ka = parseStoryDayKey(tsA);
        const kb = parseStoryDayKey(tsB, ka?.kind === 'gregorian' ? ka.year : null);
        if (!ka || !kb) return null;
        const kaResolved = (ka.kind === 'monthday' && kb.kind === 'gregorian')
            ? (parseStoryDayKey(tsA, kb.year) || ka)
            : ka;
        let dayDiff = null;
        if (kaResolved.kind === 'day' && kb.kind === 'day') {
            dayDiff = kaResolved.day - kb.day;
        } else if ((kaResolved.kind === 'gregorian' || kaResolved.kind === 'monthday') && (kb.kind === 'gregorian' || kb.kind === 'monthday')) {
            dayDiff = kaResolved.epochDays - kb.epochDays;
        } else {
            return null;
        }
        if (dayDiff !== 0) return dayDiff < 0 ? -1 : 1;
        if (kaResolved.periodRank !== null && kb.periodRank !== null && kaResolved.periodRank !== kb.periodRank) {
            return kaResolved.periodRank < kb.periodRank ? -1 : 1;
        }
        return 0;
    }

    _compareStateChronology(a, b) {
        const stCmp = this._compareStoryTimes(a, b);
        if (stCmp !== null && stCmp !== 0) return stCmp;
        return this._factOrderCmp(a, b);
    }

    _collectConnectedChain(startFact) {
        const nodes = new Map();
        const queue = [];
        if (startFact && this.facts.has(startFact.id)) {
            nodes.set(startFact.id, startFact);
            queue.push(startFact);
        }
        while (queue.length) {
            const cur = queue.shift();
            if (cur.supersedesFactId && this.facts.has(cur.supersedesFactId) && !nodes.has(cur.supersedesFactId)) {
                const prev = this.facts.get(cur.supersedesFactId);
                nodes.set(prev.id, prev);
                queue.push(prev);
            }
            if (cur.supersededBy && this.facts.has(cur.supersededBy) && !nodes.has(cur.supersededBy)) {
                const next = this.facts.get(cur.supersededBy);
                nodes.set(next.id, next);
                queue.push(next);
            }
        }
        return nodes;
    }

    _linkSupersessionSafe(newer, older, { forceOrderPair = false } = {}) {
        if (!newer || !older || newer.id === older.id) return false;
        if (this._hasSupersessionPath(newer.id, older.id)) return false;
        if (this._hasSupersessionPath(older.id, newer.id)) return false;

        // 收集两条既有链的全部连通节点；若已属同一连通链则直接拒绝防环
        const chainA = this._collectConnectedChain(newer);
        if (chainA.has(older.id)) return false;
        const chainB = this._collectConnectedChain(older);

        // 保留任何指向库外缺失前驱的指针（避免静默抹掉 missing_predecessor 审计记录）
        const externalTailById = new Map();
        const merged = [...chainA.values(), ...chainB.values()];
        for (const f of merged) {
            if (f.supersedesFactId && !this.facts.has(f.supersedesFactId)) {
                externalTailById.set(f.id, f.supersedesFactId);
            }
        }

        // 若是显式裁决冲突（forceOrderPair），且两者同楼层或无明确时间先后，强制保证 older 排在 newer 之前
        const sameTurnManual = forceOrderPair && (
            (this._compareStoryTimes(older, newer) === 0 || this._compareStoryTimes(older, newer) === null) &&
            Number(older.messageId) === Number(newer.messageId)
        );
        merged.sort((a, b) => {
            if (sameTurnManual) {
                if (a.id === older.id && b.id === newer.id) return -1;
                if (a.id === newer.id && b.id === older.id) return 1;
            }
            return this._compareStateChronology(a, b);
        });

        // 若显式要求 newer 覆盖 older，但合并后时间顺序把 older 排在了 newer 之后，拒绝错误倒置
        if (forceOrderPair) {
            const idxOlder = merged.findIndex(f => f.id === older.id);
            const idxNewer = merged.findIndex(f => f.id === newer.id);
            if (idxOlder > idxNewer) return false;
        }

        // 全链双向互逆重连，彻底杜绝残留单向指针或抛弃中间前驱链
        for (let i = 0; i < merged.length; i++) {
            const cur = merged[i];
            const prev = i > 0 ? merged[i - 1] : null;
            const next = i + 1 < merged.length ? merged[i + 1] : null;
            cur.supersedesFactId = prev ? prev.id : (externalTailById.get(cur.id) || null);
            cur.supersededBy = next ? next.id : null;
        }
        return true;
    }

    _doesVisibleEdgeConveyStateSupersession(prevFact, nextVisible) {
        // 猜想或未经证实的传言可以与旧认知并存，不足以证明状态已改变。
        if (!nextVisible?.edge || ['RUMOR_FALSE', 'INFERRED'].includes(nextVisible.edge.sourceType)) return false;
        const distorted = typeof nextVisible.edge.distortedContent === 'string'
            ? nextVisible.edge.distortedContent.trim()
            : '';
        // Judge the speaker's disclosed version, never whether a guess happens
        // to contain the *hidden* location, owner or other state value.
        const { edge, fact } = nextVisible;
        const hearsay = edge.sourceType === 'HEARSAY';
        const visible = distorted || fact?.content || '';
        if (hearsay || distorted) {
            if ((edge.confidence ?? 1) < 0.6 ||
                /[?？]|是否|是不是|可能|或许|猜|怀疑|未核实|不确定|似乎|也许|大概|说不准|未必|如果|打算|计划|还没|没有|并未|并非|不曾|传说|也不知|听错|不一定|perhaps|maybe|might\b|not sure/iu.test(visible)) return false;
        }
        if (!distorted) return true;
        // A partial account can establish removal without disclosing where
        // the object went. A mention of a new place alone is not confirmation.
        const entity = String(prevFact?.state?.entity || '').trim();
        const subjects = entity ? [entity] : prevFact?.entities || [];
        if (!subjects.some(s => s && visible.toLowerCase().includes(String(s).toLowerCase()))) return false;
        return /(?:取走|拿走|移走|搬走|转移|移到|移至|搬到|带走|改为|改成|换成|交给|离开|不再|已经不在|已不在|不在原处|撤下|撤销|取消|归还|丢失|毁掉|销毁|用完|耗尽|moved|removed|no longer)/iu.test(visible);
    }

    resolveAuditConflict(newerFactId, olderFactId) {
        const newer = this.resolveFactRef(newerFactId);
        const older = this.resolveFactRef(olderFactId);
        if (!newer || !older || newer.id === older.id) return false;
        const ok = this._linkSupersessionSafe(newer, older, { forceOrderPair: true });
        if (!ok) return false;
        this.invalidateChaptersByFactIds(new Set([newer.id, older.id]));
        this.rebuildDerivedIndexes();
        return true;
    }

    chainStateEvolution(factIds = []) {
        const ids = Array.isArray(factIds) ? factIds : [];
        if (ids.length < 2) return { changed: false, linkedCount: 0 };
        const unique = new Map();
        let expectedStateKey = '';
        for (const ref of ids) {
            const f = this.resolveFactRef(ref);
            // 严格重验：所有缓存 ID 必须仍存在、未失效、带有 state 且属于同一个规范 (实体, 属性) 键
            if (!f || this._isFactSourceDeleted(f) || !f.state) {
                return { changed: false, linkedCount: 0 };
            }
            const stKey = this._normalizeStateKey(f.state,f.messageId);
            if (!stKey) return { changed: false, linkedCount: 0 };
            if (!expectedStateKey) expectedStateKey = stKey;
            else if (stKey !== expectedStateKey) return { changed: false, linkedCount: 0 };
            unique.set(f.id, f);
        }
        const sorted = [...unique.values()].sort((a, b) => this._compareStateChronology(a, b));
        if (sorted.length < 2) return { changed: false, linkedCount: 0 };
        // 必须跨至少两个不同楼层（同楼层矛盾走冲突裁决，不走演进串链）
        const distinctFloors = new Set(sorted.map(f => f.messageId));
        if (distinctFloors.size < 2) return { changed: false, linkedCount: 0 };
        let linkedCount = 0;
        const touched = new Set();
        for (let i = 1; i < sorted.length; i++) {
            const prev = sorted[i - 1];
            const cur = sorted[i];
            if (this._linkSupersessionSafe(cur, prev)) {
                linkedCount++;
                touched.add(prev.id);
                touched.add(cur.id);
            }
        }
        if (linkedCount > 0) {
            this.invalidateChaptersByFactIds(touched);
            this.rebuildDerivedIndexes();
        }
        return { changed: linkedCount > 0, linkedCount };
    }

    chainAllStateEvolutions(groups = []) {
        const list = Array.isArray(groups) ? groups : [];
        let totalLinked = 0;
        const touched = new Set();
        for (const group of list) {
            const factIds = Array.isArray(group) ? group : group?.facts;
            if (!Array.isArray(factIds) || factIds.length < 2) continue;
            const unique = new Map();
            let expectedStateKey = '';
            let validGroup = true;
            for (const ref of factIds) {
                const f = this.resolveFactRef(ref);
                if (!f || this._isFactSourceDeleted(f) || !f.state) {
                    validGroup = false;
                    break;
                }
                const stKey = this._normalizeStateKey(f.state,f.messageId);
                if (!stKey || (expectedStateKey && stKey !== expectedStateKey)) {
                    validGroup = false;
                    break;
                }
                expectedStateKey = stKey;
                unique.set(f.id, f);
            }
            if (!validGroup) continue;
            const sorted = [...unique.values()].sort((a, b) => this._compareStateChronology(a, b));
            if (sorted.length < 2 || new Set(sorted.map(f => f.messageId)).size < 2) continue;
            for (let i = 1; i < sorted.length; i++) {
                const prev = sorted[i - 1];
                const cur = sorted[i];
                if (this._linkSupersessionSafe(cur, prev)) {
                    totalLinked++;
                    touched.add(prev.id);
                    touched.add(cur.id);
                }
            }
        }
        if (totalLinked > 0) {
            this.invalidateChaptersByFactIds(touched);
            this.rebuildDerivedIndexes();
        }
        return { changed: totalLinked > 0, linkedCount: totalLinked };
    }

    // Single owner → target history for profiles, the chart and scoped retrieval.
    *_relationOwners() {
        yield* this.npcs;
        yield* this.personas;
    }

    mergeRelationHistory(existing, incoming) {
        return mergeRelationHistory(existing, incoming);
    }

    resolveRelationTarget(name, floor = null, { legacy = false } = {}) {
        const raw = typeof name === 'string' ? name.trim() : '';
        if (!raw) return '';
        if (this.personas.has(raw) || this.npcs.has(raw)) return raw;
        // A legacy generic label in a multi-persona chat needs independent
        // confirmation. Never guess its owner from the currently selected user.
        const ambiguous = legacy && this.personas.size > 1 && !Number.isInteger(floor);
        const id = !ambiguous && this.resolvePersonaId(raw, floor);
        if (id && this.personas.has(id)) return id;
        if (/^(?:玩家|主角|\{\{user\}\}|\{user\}|user)$/i.test(raw)) return ambiguous ? raw : '玩家';
        if (/^@user:/i.test(raw)) return '';
        return this.resolveNpcId(raw) || raw;
    }

    _relationOwner(name, floor = null, create = false) {
        const id = this.resolveRelationTarget(name, floor);
        if (!id) return null;
        if (this.personas.has(id) || this.npcs.has(id)) return id;
        if (!create || id === '玩家') return null;
        return this.ensureNpc(id);
    }

    _writeRelation(fromNpcId, targetName, patch, options) {
        const raw = typeof targetName === 'string' ? targetName.trim() : '';
        if (!raw) return { changed: false };
        const manual = options.source === 'manual' && !options.restore;
        // A new manual entry refers to the selected Persona even if its
        // effective floor was written by a different user before switching.
        const floor = manual ? null : options.floor;
        const owner = this._relationOwner(fromNpcId, floor, !options.remove && !options.restore);
        const person = this.personas.get(owner) || this.npcs.get(owner);
        const rels = person?.relations;
        // Unresolved legacy keys can coexist with an identified Persona.
        // A form editing the former must never change or delete the latter.
        const literal = options.restore || (manual && hasOwn(rels, raw));
        const target = literal ? raw : this.resolveRelationTarget(raw, floor);
        if (!target || this.findExcludedNpc(target)) return { changed: false };
        if (!manual && !options.restore && !options.remove && (this.archivedNpcs.has(owner) || this.archivedNpcs.has(target))) {
            return { changed: false };
        }
        if (manual && !literal && !this.personas.has(target) && isPersonaReference(this, target)) return { changed: false };
        if (!owner || owner === target) return { changed: false };
        const existing = hasOwn(rels, target) ? rels[target] : null;
        const { changed, relation } = writeRelation(existing, patch, options);
        if (changed) {
            if (!rels || Object.getPrototypeOf(rels) !== null) {
                person.relations = Object.assign(createNullDict(), rels);
            }
            if (relation) person.relations[target] = relation;
            else delete person.relations[target];
            this.graphVersion++;
        }
        return { changed, npcId: owner, owner, target, relation: readRelation(changed ? relation : existing) };
    }

    updateNpcRelation(fromNpcId, targetName, patch = {}, { floor = null, source = 'story', recordRevision = true } = {}) {
        return this._writeRelation(fromNpcId, targetName, patch, { floor, source: recordRevision ? source : 'manual' });
    }

    removeNpcRelation(fromNpcId, targetName, { floor = null, source = 'manual' } = {}) {
        return this._writeRelation(fromNpcId, targetName, {}, { floor, source, remove: true }).changed;
    }

    getNpcRelations(npcId) {
        return Object.entries(this.getNpcRelationsAtFloor(npcId)).map(([target, state]) => ({ target, ...state }));
    }

    getNpcRelationsAtFloor(npcId, maxFloor = Infinity) {
        const id = this._relationOwner(npcId, Number.isFinite(maxFloor) ? maxFloor : null);
        const person = this.personas.get(id) || this.npcs.get(id);
        const out = createNullDict();
        for (const [target, rel] of Object.entries(person?.relations || {})) {
            if (this.findExcludedNpc(target)) continue;
            const state = relationAt(rel, maxFloor);
            if (state) out[target] = state;
        }
        return out;
    }

    // The author can inspect all identities. A character must see only
    // their own outgoing impressions, without author-only persona labels.
    getPromptRelationsAtFloor(npcId, maxFloor = Infinity) {
        const out = createNullDict();
        if (!this.npcs.has(npcId)) return out;
        const relations = this.getNpcRelationsAtFloor(npcId, maxFloor);
        for (const [target, row] of Object.entries(relations)) {
            const isPersona = this.personas.has(target);
            if (isPersona && target !== this.activePersonaId) continue;
            if (!isPersona && (/^@user:/i.test(target) || isPersonaReference(this, target))) continue;
            const display = isPersona ? '主角' : target;
            out[display] = {
                ...row,
                stance: this._safeRelationText(row.stance),
                trust: this._safeRelationText(row.trust),
                note: this._safeRelationText(row.note)
            };
        }
        return out;
    }

    _safeRelationText(raw) {
        let text = String(raw || '').replace(/@user:[\da-f]+|\{\{\s*user\s*\}\}|\{\s*user\s*\}/gi, '主角');
        for (const p of this.personas.values()) {
            for (const name of [p.name, ...(p.aliases || [])]) {
                if (!name) continue;
                // Mask legacy labels before matching bare names, even for a homonymous NPC.
                if (/[（(]\s*user\s*[）)]/i.test(text)) {
                    const literal = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    text = text.replace(new RegExp(literal + '[（(]\\s*user\\s*[）)]', 'gi'), '主角');
                }
                if (name.length >= 2 && !this.npcs.has(name)) text = text.replaceAll(name, '主角');
            }
        }
        return text;
    }

    _rebaseRelations(keep, shiftAfter = Infinity) {
        for (const [, owner] of this._relationOwners()) {
            for (const [target, rel] of Object.entries(owner?.relations || {})) {
                const changed = !rel?.historyVersion || rel.revisions?.some(r => !keep(r) || r.floor > shiftAfter);
                if (!changed) continue;
                const rebased = rebaseRelation(rel, keep, shiftAfter);
                if (rebased) owner.relations[target] = rebased;
                else delete owner.relations[target];
            }
        }
    }

    rollbackRelationsAtFloor(floorIndex, keepManual = false) {
        if (Number.isInteger(floorIndex)) {
            this._rebaseRelations(r => r.floor !== floorIndex || (keepManual && r.source === 'manual'));
        }
    }

    rollbackRelationsFromFloor(minFloor) {
        if (Number.isInteger(minFloor)) this._rebaseRelations(r => r.floor < minFloor);
    }

    shiftRelationsAfterDelete(deletedIndex) {
        if (Number.isInteger(deletedIndex)) this._rebaseRelations(r => r.floor !== deletedIndex, deletedIndex);
    }

    // ==================== v1.0 Phase 2A：承诺与伏笔主动唤醒账本 ====================
    addCommitment({
        id = '',
        content = '',
        knowers = [],
        withNpcs = [],
        triggerLocation = '',
        triggerTime = '',
        triggerItems = [],
        createdAtMsg = 0,
        factId = null,
        condition = '', createdStoryTime, quote = '', source = 'manual', actorId = null,
        allowOverwrite = false
    } = {}) {
        const cleanContent = sanitizeProfileText(content, 180);
        if (!cleanContent) return null;
        const floorNum = createdAtMsg !== null && createdAtMsg !== undefined && createdAtMsg !== '' && Number.isInteger(Number(createdAtMsg)) && Number(createdAtMsg) >= 0
            ? Number(createdAtMsg)
            : 0;
        // Being a party to a commitment is not evidence of knowing it.
        const resolvedKnowers = [...new Set(
            (Array.isArray(knowers) ? knowers : []).map(n => this._relationOwner(n, floorNum, true)).filter(Boolean)
        )];
        if (!actorId || actorId!==this.personaIdAtFloor(floorNum) || !quote ||
            this.facts.get(factId)?.messageId!==floorNum) actorId=null;
        if (!resolvedKnowers.length && !actorId) return null;
        const resolvedWith = [...new Set(
            (Array.isArray(withNpcs) ? withNpcs : []).map(n => this.resolveRelationTarget(n, floorNum)).filter(Boolean)
        )];
        const requestedId = typeof id === 'string' ? id.trim() : '';
        let cmtId = requestedId;
        let externalRef = '';
        if (!cmtId || (!allowOverwrite && this.commitments.has(cmtId))) {
            if (requestedId) externalRef = requestedId;
            do {
                this.commitmentSeq = (this.commitmentSeq || 0) + 1;
                cmtId = `cmt_${floorNum}_${this.commitmentSeq}_${Math.random().toString(36).slice(2, 5)}`;
            } while (this.commitments.has(cmtId));
        }
        const record = {
            id: cmtId,
            ...(externalRef ? { externalRef } : {}),
            content: cleanContent,
            knowers: resolvedKnowers,
            withNpcs: resolvedWith,
            triggerLocation: sanitizeProfileText(triggerLocation, 48),
            triggerTime: sanitizeProfileText(triggerTime, 48),
            triggerItems: (Array.isArray(triggerItems) ? triggerItems : [])
                .map(x => sanitizeProfileText(x, 32))
                .filter(Boolean)
                .slice(0, 6),
            status: 'open',
            createdAtMsg: floorNum,
            resolvedAtMsg: null,
            factId: factId ? String(factId) : null
        };
        const saved = normalizeCommitment({...record,condition,quote,source,actorId,
            createdStoryTime:createdStoryTime ?? this.calendarAt(floorNum,false)});
        if (!saved) return null;
        this.commitments.set(cmtId,saved);
        this.graphVersion++;
        return commitmentAt(saved);
    }

    resolveCommitment(commitmentId, {status = 'fulfilled', floor = null, knowers = null,
        patch = {}, quote = '', factId = null, source = 'manual', actorId = null, inform = false, keepStatus = false} = {}) {
        const c = this.commitments.get(commitmentId);
        if (!c) return false;
        const at = Number.isInteger(floor) ? floor : c.updatedAtMsg;
        const audience = Array.isArray(knowers)
            ? [...new Set(knowers.map(n=>this._relationOwner(n,at)).filter(Boolean))]
            : commitmentAt(c,at)?.knowers;
        if (!actorId || actorId!==this.personaIdAtFloor(at) || !quote ||
            this.facts.get(factId)?.messageId!==at) actorId=null;
        if (!audience?.length && !actorId) return false;
        // A manual edit to one character's version cannot reveal another's changes.
        const base = source === 'manual' && Array.isArray(knowers)
            ? this.listCommitments({npcId:audience[0],atFloor:at}).find(item=>item.id===c.id)
            : commitmentAt(c,at);
        if (!base) return false;
        const next = {...base, floor:at, status, knowers:audience, source, quote, factId, actorId, inform, keepStatus};
        for (const field of ['content','triggerTime','triggerLocation','condition','triggerItems','createdStoryTime']) {
            if (patch?.[field] !== undefined) next[field] = patch[field];
        }
        if (Array.isArray(patch?.withNpcs)) {
            next.withNpcs = patch.withNpcs.map(n=>this.resolveRelationTarget(n,at)).filter(Boolean);
        }
        next.changed = Object.keys(patch || {}).filter(k=>patch[k] !== undefined);
        const updated = appendCommitment(c,next);
        if (!updated) return false;
        this.commitments.set(c.id,updated);
        this.graphVersion++;
        return true;
    }

    listCommitments({status = 'all', npcId = '', atFloor = Infinity} = {}) {
        const owner = npcId ? this._relationOwner(npcId) : '';
        if (npcId && !owner) return [];
        const allowed = v => {
            if (!v.factId) return true;
            const fact = this.facts.get(v.factId);
            if (!fact || this.isFactSourceDeleted(fact) || fact.messageId > atFloor) return false;
            if (!owner) return true;
            if (fact.authorRevoked?.includes(owner)) return false;
            const evidence = this.personas.get(owner)?.knowledge ?? this.knowledgeEdges.get(owner);
            if (!evidence?.has(v.factId)) return v.source === 'manual' || v.source === 'legacy';
            const edge = this._evidenceAt(owner,v.factId,atFloor,null,null,evidence);
            if (!edge || edge.confidence===0 || edge.conflictRumor || edge.forgotten) return false;
            if (v.inform && edge.sourceType === 'HEARSAY') {
                const atReceipt = this._evidenceAt(owner,v.factId,v.floor,null,null,evidence);
                return atReceipt?.sourceType === 'HEARSAY' && atReceipt.sourceNpc === edge.sourceNpc &&
                    edge.distortedContent && atReceipt.distortedContent === edge.distortedContent &&
                    v.quote.includes(edge.distortedContent);
            }
            return !edge.distortedContent && ['ACTOR','WITNESS'].includes(edge.sourceType);
        };
        const rows = [];
        for (const c of this.commitments.values()) {
            if (owner && !c.knowers.includes(owner)) continue;
            const row = commitmentAt(c,atFloor,owner,allowed);
            if (row && (status === 'all' || row.status === status)) rows.push(row);
        }
        return rows.sort((a,b)=>b.updatedAtMsg-a.updatedAtMsg || a.id.localeCompare(b.id));
    }

    getProactiveCommitmentsForNpc(npcId, context = {}) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        if (!this.npcs.has(resolved) || !this.commitments.size || context.autoCommitments === false) return [];
        const atFloor = context.currentMsgId ?? Infinity;
        const pending = this.listCommitments({npcId:resolved,atFloor}).filter(c=>pendingCommitment(c.status));
        if (!pending.length) return [];
        const persona = this.personas.get(this.activePersonaId);
        const availableFacts = [];
        // Conditions use the role's own active evidence, never all world facts.
        if (pending.some(c=>c.condition)) {
            for (const fid of this.knowledgeEdges.get(resolved)?.keys() || []) {
                const edge = this._evidenceAt(resolved,fid,atFloor);
                if (!edge || edge.distortedContent || edge.conflictRumor || !['ACTOR','WITNESS'].includes(edge.sourceType)) continue;
                const fact = this.facts.get(fid);
                if (fact && !this._isSupersededForViewer(fact,resolved,atFloor)) availableFacts.push(fact.content);
            }
        }
        const results = matchProactiveCommitments(pending, {
            resolvedNpc: resolved,
            activePersonaId: persona?.id,
            personaNames: persona ? [persona.name,...persona.aliases].filter(n=>n&&!this.npcs.has(n)) : [],
            currentMsgId: atFloor,
            queryText: context.queryText || '',
            presentNpcs: context.presentNpcs || [],
            currentLocation: context.currentLocation || '',
            currentStoryTime: context.currentStoryTime ?? this.calendarAt(atFloor,false),
            availableFacts, maxResults:pending.length
        });
        const cooldown = context.commitmentCooldown ?? 5;
        return results.filter(({commitment:c,signal}) => {
            if (!cooldown || !signal || signal.split('+').includes('ask')) return true;
            const seen = this.commitments.get(c.id).reminders || [];
            return !seen.some(r=>r.npcId === resolved && r.floor > c.updatedAtMsg && r.floor <= atFloor &&
                (signal === 'late' || atFloor - r.floor < cooldown) && signal.split('+').every(s=>r.signal.split('+').includes(s)));
        }).slice(0,Math.min(2,context.maxResults ?? 2));
    }

    _isSupersededForViewer(fact, npc, atFloor) {
        const seen = new Set();
        for (let next = fact.supersededBy; next && !seen.has(next); next = this.facts.get(next)?.supersededBy) {
            seen.add(next);
            if (this._evidenceAt(npc,next,atFloor)) return true;
        }
        return false;
    }

    _commitmentHint(npcId, {commitment:c,reasons,signal}, group=false) {
        const status = {progress:'进行中',partial:'部分履行'}[c.status] || '待兑现约定';
        const trigger = reasons[0] || '待核实';
        const id = /^[a-zA-Z0-9_:.~-]{1,96}$/.test(c.id) ? ' id=' + c.id : '';
        const anchor = c.createdStoryTime && /今天|今日|今晚|今早|明[天日早晚夜晨]|次日|翌日|后天|[日天](?:以|之)?后/.test(c.triggerTime || c.content)
            ? c.createdStoryTime + '原约「' + c.content + '」' : c.content;
        const detail = [c.triggerTime,c.triggerLocation,c.condition].filter(s=>s && !c.content.includes(s));
        const line = (group ? '- ' : '') + '【' + status + id + ' · ' + trigger + '】' +
            anchor + (detail.length ? '（' + detail.join('，') + '）' : '');
        return {npcId,id:c.id,signal,line:escapeXmlCloseTags(this._safeRelationText(line)),
            content:c.content,reasons};
    }

    recordCommitmentReminders(floor, sent) {
        if (!Number.isInteger(floor) || floor < 0 || !Array.isArray(sent)) return false;
        let changed = false;
        for (const {id,npcId,signal} of sent) {
            const c = this.commitments.get(id);
            if (!signal || !c?.knowers.includes(npcId) || floor < c.createdAtMsg ||
                c.reminders.some(r=>r.npcId===npcId && r.floor===floor && r.signal===signal)) continue;
            c.reminders.push({npcId,signal,floor});
            changed = true;
        }
        if (changed) this.graphVersion++;
        return changed;
    }

    removeCommitmentEvidence(predicate, shift, dropReminder = ()=>false) {
        let changed = false;
        for (const [id,c] of this.commitments) {
            if (!shift && !c.history.some(predicate) && !c.reminders.some(dropReminder)) continue;
            const next = rebaseCommitment(c,predicate,shift,dropReminder);
            if (next) this.commitments.set(id,next);
            else this.commitments.delete(id);
            changed = true;
        }
        if (changed) this.graphVersion++;
    }

    rollbackCommitmentsAtFloor(floorIndex) {
        const removed = r=>r.floor===floorIndex;
        this.removeCommitmentEvidence(removed,undefined,removed);
    }

    rollbackCommitmentsFromFloor(minFloor) {
        const removed = r=>r.floor>=minFloor;
        this.removeCommitmentEvidence(removed,undefined,removed);
    }

    shiftCommitmentsAfterDelete(deletedIndex) {
        const removed = r=>r.floor===deletedIndex;
        this.removeCommitmentEvidence(removed, n=>n>deletedIndex ? n-1 : n, removed);
    }

    // ==================== v1.0 Phase 2B：AI 裁判闭环反馈自进化 ====================
    /**
     * 将 AI 裁判或人工复核的漏召回 / 噪声判定写回「对应角色自己的认知边」：
     * - 严格按 (npcId, factId) 隔离，绝不跨角色污染他人视角或泄露失真版本；
     * - 漏召回：从当轮 queryText 提取触发词存入 edge.learnedTriggers（最多 8 个）；
     * - 噪声：递增 edge.noiseCount（上限 5，最多温和降权 -0.18）；命中则清零 noiseCount。
     */
    stageJudgeFeedback(...args) { return stageFeedback(this,...args); }

    applyJudgeFeedback({
        queryText = '',
        speaker = '',
        isSceneMode = false,
        missedCandidates = [],
        itemMarks = {}
    } = {}) {
        let triggersAdded = 0;
        let noiseUpdated = 0;
        let hitsReset = 0;

        const resolveTargetPair = (rawKey, fallbackNpc) => {
            const str = String(rawKey || '').trim();
            if (!str) return null;
            const sep = str.indexOf('::');
            const rawNpc = sep > 0 ? str.slice(0, sep) : fallbackNpc;
            const rawFact = sep > 0 ? str.slice(sep + 2) : str;
            const npcId = this.resolveNpcId(rawNpc);
            const fact = this.resolveFactRef(rawFact);
            if (!npcId || !fact) return null;
            const edge = this.knowledgeEdges.get(npcId)?.get(fact.id);
            if (!edge || edge.forgotten) return null;
            return { npcId, fact, edge };
        };

        // 1) 漏召回候选自动学习触发词
        for (const cand of (Array.isArray(missedCandidates) ? missedCandidates : [])) {
            const ownerNpc = cand?.npcId || (!isSceneMode ? speaker : '');
            const pair = resolveTargetPair(cand?.factId || cand?.shortId, ownerNpc);
            if (!pair) continue;
            const selfNames = buildSelfNameSet(this, pair.npcId);
            const visibleText = pair.edge.distortedContent || pair.fact.content || '';
            const newTerms = extractFeedbackTriggerTerms(queryText, visibleText, selfNames, 4);
            if (!newTerms.length) continue;
            const cur = Array.isArray(pair.edge.learnedTriggers) ? [...pair.edge.learnedTriggers] : [];
            const curLower = new Set(cur.map(t => t.toLowerCase()));
            for (const t of newTerms) {
                if (curLower.has(t.toLowerCase())) continue;
                cur.push(t);
                curLower.add(t.toLowerCase());
                triggersAdded++;
            }
            if (cur.length) {
                pair.edge.learnedTriggers = cur.slice(-8);
                pair.edge.noiseCount = 0;
            }
        }

        // 2) 命中 / 噪声标记反馈
        if (itemMarks && typeof itemMarks === 'object') {
            for (const [key, mark] of Object.entries(itemMarks)) {
                if (mark !== 'noise' && mark !== 'hit') continue;
                const pair = resolveTargetPair(key, !isSceneMode ? speaker : '');
                if (!pair) continue;
                if (mark === 'noise') {
                    pair.edge.noiseCount = Math.min(5, (Number(pair.edge.noiseCount) || 0) + 1);
                    noiseUpdated++;
                } else if (mark === 'hit' && (Number(pair.edge.noiseCount) || 0) > 0) {
                    pair.edge.noiseCount = 0;
                    hitsReset++;
                }
            }
        }

        const changed = triggersAdded > 0 || noiseUpdated > 0 || hitsReset > 0;
        if (changed) {
            this.graphVersion++;
            this._episodeCache?.clear?.();
        }
        return { changed, triggersAdded, noiseUpdated, hitsReset };
    }

    clearEdgeFeedback(npcId, factId) {
        const resolved = this.resolveNpcId(npcId);
        const fact = this.resolveFactRef(factId);
        const edge = resolved && fact ? this.knowledgeEdges.get(resolved)?.get(fact.id) : null;
        if (!edge) return false;
        forgetFeedback(this,resolved,fact.id);
        delete edge.learnedTriggers;
        delete edge.noiseCount;
        this.graphVersion++;
        return true;
    }

    // ==================== v1.0 Phase 3：千楼角色主观阶段结晶 ====================
    getNpcChapters(npcId) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const list = resolved ? this.npcs.get(resolved)?.chapters : null;
        if (!Array.isArray(list)) return [];
        return list.map(ch => ({
            ...ch,
            floorRange: Array.isArray(ch.floorRange) ? [...ch.floorRange] : [0, 0],
            storyTimeRange: Array.isArray(ch.storyTimeRange) ? [...ch.storyTimeRange] : [],
            factIds: Array.isArray(ch.factIds) ? [...ch.factIds] : []
        }));
    }

    upsertNpcChapter(npcId, chapterSpec = {}) {
        const resolved = this.ensureNpc(npcId);
        if (!resolved || !chapterSpec || typeof chapterSpec !== 'object') return null;
        const summary = sanitizeProfileText(chapterSpec.summary, 280);
        if (!summary) return null;
        const rawRange = Array.isArray(chapterSpec.floorRange) && chapterSpec.floorRange.length >= 2
            ? [Math.max(0, Number(chapterSpec.floorRange[0]) || 0), Math.max(0, Number(chapterSpec.floorRange[1]) || 0)]
            : [0, 0];
        const floorRange = rawRange[0] <= rawRange[1] ? rawRange : [rawRange[1], rawRange[0]];
        const factIds = [...new Set((Array.isArray(chapterSpec.factIds) ? chapterSpec.factIds : []).map(x => String(x || '').trim()).filter(Boolean))];
        const npcEdges = this.knowledgeEdges.get(resolved);
        let maxLearnedAtMsg = Number.isInteger(chapterSpec.maxLearnedAtMsg) ? chapterSpec.maxLearnedAtMsg : floorRange[1];
        if (npcEdges && factIds.length) {
            for (const fid of factIds) {
                const edge = npcEdges.get(fid);
                if (edge && Number.isInteger(edge.learnedAtMsg)) {
                    maxLearnedAtMsg = Math.max(maxLearnedAtMsg, edge.learnedAtMsg);
                }
            }
        }
        const npc = this.npcs.get(resolved);
        if (!Array.isArray(npc.chapters)) npc.chapters = [];
        const id = (typeof chapterSpec.id === 'string' && chapterSpec.id.trim())
            ? chapterSpec.id.trim()
            : buildChapterId(resolved, floorRange[0], floorRange[1], factIds);
        const record = {
            id,
            floorRange,
            maxLearnedAtMsg,
            ...(typeof chapterSpec.evidenceDigest === 'string' && { evidenceDigest: chapterSpec.evidenceDigest }),
            storyTimeRange: Array.isArray(chapterSpec.storyTimeRange) ? chapterSpec.storyTimeRange.slice(0, 2).map(s => sanitizeProfileText(s, 40)).filter(Boolean) : [],
            title: sanitizeProfileText(chapterSpec.title, 48) || `第${floorRange[0]}-${floorRange[1]}楼阶段记忆`,
            summary,
            factIds,
            source: ['llm', 'heuristic', 'manual'].includes(chapterSpec.source) ? chapterSpec.source : 'heuristic',
            updatedAtMsg: floorRange[1]
        };
        const existingIdx = npc.chapters.findIndex(c => c?.id === id);
        if (existingIdx >= 0) npc.chapters[existingIdx] = record;
        else npc.chapters.push(record);
        npc.chapters.sort((a, b) => (a.floorRange[0] - b.floorRange[0]) || (a.floorRange[1] - b.floorRange[1]));
        this.graphVersion++;
        return record;
    }

    deleteNpcChapter(npcId, chapterId) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        const npc = resolved ? this.npcs.get(resolved) : null;
        if (!npc || !Array.isArray(npc.chapters) || !chapterId) return false;
        const before = npc.chapters.length;
        npc.chapters = npc.chapters.filter(c => c?.id !== chapterId);
        if (npc.chapters.length !== before) {
            this.graphVersion++;
            return true;
        }
        return false;
    }

    invalidateChaptersAtFloor(floorIndex) {
        if (!Number.isInteger(floorIndex)) return 0;
        let removed = 0;
        for (const npc of this.npcs.values()) {
            if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
            const before = npc.chapters.length;
            npc.chapters = npc.chapters.filter(ch => {
                const [s, e] = Array.isArray(ch?.floorRange) ? ch.floorRange : [0, -1];
                const maxL = Number.isInteger(ch?.maxLearnedAtMsg) ? ch.maxLearnedAtMsg : e;
                return !(s <= floorIndex && floorIndex <= e) && maxL !== floorIndex;
            });
            removed += before - npc.chapters.length;
        }
        return removed;
    }

    invalidateChaptersFromFloor(minFloor) {
        if (!Number.isInteger(minFloor)) return 0;
        let removed = 0;
        for (const npc of this.npcs.values()) {
            if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
            const before = npc.chapters.length;
            npc.chapters = npc.chapters.filter(ch => {
                const e = Array.isArray(ch?.floorRange) ? ch.floorRange[1] : Infinity;
                const maxL = Number.isInteger(ch?.maxLearnedAtMsg) ? ch.maxLearnedAtMsg : e;
                return e < minFloor && maxL < minFloor;
            });
            removed += before - npc.chapters.length;
        }
        return removed;
    }

    invalidateChaptersByFactIds(factIds, onlyNpcId = null) {
        if (!factIds || !factIds.size) return 0;
        let removed = 0;
        const targetNpcs = onlyNpcId
            ? [this.npcs.get(this.resolveNpcId(onlyNpcId))].filter(Boolean)
            : [...this.npcs.values()];
        for (const npc of targetNpcs) {
            if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
            const before = npc.chapters.length;
            npc.chapters = npc.chapters.filter(ch =>
                !Array.isArray(ch?.factIds) || !ch.factIds.some(fid => factIds.has(fid))
            );
            removed += before - npc.chapters.length;
        }
        return removed;
    }

    shiftChaptersAfterDelete(deletedIndex) {
        if (!Number.isInteger(deletedIndex)) return;
        for (const npc of this.npcs.values()) {
            if (!Array.isArray(npc?.chapters) || !npc.chapters.length) continue;
            const next = [];
            for (const ch of npc.chapters) {
                if (!Array.isArray(ch?.floorRange) || ch.floorRange.length < 2) continue;
                const [s, e] = ch.floorRange;
                const maxL = Number.isInteger(ch.maxLearnedAtMsg) ? ch.maxLearnedAtMsg : e;
                if ((s <= deletedIndex && deletedIndex <= e) || maxL === deletedIndex) continue;
                next.push({
                    ...ch,
                    floorRange: [s > deletedIndex ? s - 1 : s, e > deletedIndex ? e - 1 : e],
                    maxLearnedAtMsg: maxL > deletedIndex ? maxL - 1 : maxL,
                    updatedAtMsg: Number.isInteger(ch.updatedAtMsg) && ch.updatedAtMsg > deletedIndex ? ch.updatedAtMsg - 1 : ch.updatedAtMsg
                });
            }
            npc.chapters = next;
        }
    }

    perspectiveFor(npcId) {
        const resolved = this.resolveNpcId(npcId);
        const abilities = this.npcs.get(resolved)?.abilities || [];
        return [
            `[HARO CHARACTER KNOWLEDGE · 视角边界]`,
            `当前发言角色：${resolved}。已登记的专长：${abilities.join('、') || '暂无'}。`,
            '从本人上次接触的人和事接续。观察受位置、感官和注意方向限制，细微迹象需要察觉机会，专业判断需要相应专长。',
            '只凭眼前端倪和已有经验推测。证据不足时可以试探、追问或暂不表态。别把转述说成亲见，也别用楼层或记录编号作答。',
            '角色卡、世界书和全局概要里的他人私事不算本人证据。遇到冲突，按本角色最后所知行动，让记忆自然体现在言行里。'
        ].join('\n');
    }

    isEventSourceDeleted(ev) {
        return Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted);
    }

    isFactSourceDeleted(fact) {
        if (!fact) return false;
        return this.isEventSourceDeleted(this.events.get(fact.eventId));
    }

    // History is a shared channel. Intersect grants on the same fact, never on
    // the text or on the union of what the individual characters can recall.
    sceneFloorVisibility(floor, audience, row) {
        const members = [...new Set(audience || [])];
        const present = this.messagePresence.get(floor);
        const absent = present?.size && members.some(id => !present.has(id));
        const lines = [];
        if (!members.length || !row || !Number.isInteger(floor) || absent) return { restricted: true, lines };
        let restricted = false, stamp;
        for (const id of this.factsByFloor.get(floor) || []) {
            const fact = this.facts.get(id);
            const event = this.events.get(fact?.eventId);
            if (!event || fact.messageId !== floor || event.npcRepair || this.isEventSourceDeleted(event) ||
                fact.isSecret || fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length ||
                !members.every(npc => {
                    const edge = this._evidenceAt(npc, id);
                    return edge && edge.learnedAtMsg <= floor && !edge.distortedContent && !edge.conflictRumor &&
                        ['WITNESS', 'ACTOR'].includes(edge.sourceType);
                })) {
                restricted = true;
                continue;
            }
            // Older imports with no stamp cannot authorize a regenerated summary.
            if (!event.floorStamp || event.floorStamp !== (stamp ??= floorStamp(row))) {
                if (event.floorStamp || event.backfill) restricted = true;
                continue;
            }
            const line = fact.content.replace(/[<>\r\n]/g, ' ').trim();
            if (line) lines.push(line);
        }
        return { restricted, lines: [...new Set(lines)] };
    }

    /**
     * 查询某楼层对指定角色的受限/可见信息（供出站三红附属块收口与楼层徽标使用，O(本楼事实数)）。
     */
    getFloorVisibilityForNpc(floor, npcId) {
        const resolved = this.resolveNpcId(npcId);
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
                const edge = this._evidenceAt(resolved, fact.id);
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
    markTransamBatchInvalidated(batchId, restoredFloors = [], currentStamp = null) {
        let markedEvents = 0;
        const invalidatedEventIds = new Set();
        const needle = batchId ? JSON.stringify(String(batchId)) : '';
        const restoredSet = new Set((Array.isArray(restoredFloors) ? restoredFloors : []).filter(Number.isInteger));
        const hasOverlap = (refs) => restoredSet.size > 0 && Array.isArray(refs) &&
            refs.some(([f, stamp]) => restoredSet.has(f) && (currentStamp === null || stamp !== currentStamp));
        for (const ev of this.events.values()) {
            if (ev.backfill) {
                // Retiring a summary does not retire a direct extraction of
                // its unchanged original. Edits still check the row stamp.
                if (batchId && currentStamp === null && !ev.backfill.book &&
                    String(ev.id).startsWith('eg-backfill:["chat",')) continue;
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
                this.removeCommitmentEvidence(v=>invalidatedFactIds.has(v.factId));
                this.invalidateChaptersByFactIds(invalidatedFactIds);
            }
        }
        let releasedCoverage = 0;
        for (const f of restoredSet) {
            if (currentStamp !== null && this.coveredFloors.get(f) === currentStamp) continue;
            if (this.coveredFloors.delete(f)) releasedCoverage++;
            this.invalidateChaptersAtFloor(f);
        }
        if (markedEvents > 0 || releasedCoverage > 0) {
            this.graphVersion++;
            this._episodeCache?.clear?.();
        }
        return { markedEvents, releasedCoverage };
    }

    // 编辑和切换分支也会改变归档来源。不能等控制台异步读完世界书才停用旧记忆。
    invalidateChangedSources(floor, stamp) {
        return this.markTransamBatchInvalidated('', [floor], stamp);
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

        const provider = this.embedder;
        const embedderActive = Boolean(provider && provider.enabled !== false && !options.skipEmbedding);
        const requestSpace = provider?.spaceId, requestRevision = provider?.revision;
        const currentSpace = () => provider === this.embedder && provider?.spaceId === requestSpace &&
            provider?.revision === requestRevision && !options.signal?.aborted;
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
            if (typeof provider.embedTexts === 'function') {
                const vecs = await provider.embedTexts(pendingTexts, {signal:options.signal});
                for (let j = 0; j < pendingIndices.length; j++) {
                    computedVectors.set(pendingIndices[j], vecs?.[j] || null);
                }
            } else if (typeof provider.embedText === 'function') {
                for (let j = 0; j < pendingIndices.length && currentSpace(); j++) {
                    const vec = await provider.embedText(pendingTexts[j], {signal:options.signal});
                    computedVectors.set(pendingIndices[j], vec || null);
                }
            }
        }

        // 等待向量接口期间，可能已经暂停建图、换页或切聊。写入前做最后一次校验。
        if (options.signal?.aborted || options.beforeCommit?.() === false) return null;
        // Discard stale vectors only. The facts are still usable lexically.
        if (!currentSpace()) computedVectors.clear();
        const rawParticipants = Array.isArray(event.participants) ? event.participants : null;
        // 先解析无歧义的本楼在场角色作为语境，再用语境消歧本楼里的泛称/共享别名（如「大叔」）
        const knownContextNpcs = rawParticipants
            ? rawParticipants
                .map(p => (typeof p === 'string' ? this.resolveNpcId(p) : ''))
                .filter(id => id && this.npcs.has(id))
            : [];
        const expandedParticipants = rawParticipants
            ? this.expandParticipants(rawParticipants, knownContextNpcs.length ? knownContextNpcs : null)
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
        // One atomic write and one floor receipt, but each completed Continue
        // scene retains its own time, location and witnesses. The final scene
        // owns the receipt and is the starting point for the next reply.
        const scenes = [];
        const finalScene = options.segments?.at(-1)?.sceneIndex;
        for (const [index, segment] of (options.segments || []).entries()) {
            if (segment.sceneIndex < index) {
                scenes.push(scenes[segment.sceneIndex]);
                continue;
            }
            const context = segment.participants.map(name => this.resolveNpcId(name)).filter(id => this.npcs.has(id));
            const participants = this.expandParticipants(segment.participants, context);
            if (index === finalScene) {
                eventRecord.participants = participants;
                eventRecord.segmentIndex = index;
                scenes.push(eventRecord);
                continue;
            }
            let id = event.id + ':segment:' + index;
            while (this.events.has(id)) id += '_x';
            const scene = { id, messageId: event.messageId, segmentOf: event.id, segmentIndex: index,
                participants, location: segment.location, timestamp: segment.timestamp || `第${event.messageId}楼`,
                presetCalendar: event.presetCalendar, swipe: event.swipe, floorStamp: eventRecord.floorStamp,
                userStamp: event.userStamp, userSwipe: event.userSwipe, coverageComplete: false };
            this.events.set(id, scene);
            (eventRecord.segmentIds ??= []).push(id);
            scenes.push(scene);
        }

        const explicitTracking = Array.isArray(event.trackedNpcs);
        const tracked = explicitTracking ? new Set(event.trackedNpcs.filter(n=>typeof n==='string'&&n.trim()&&!GROUP_TERMS.has(n.trim().toLowerCase())).map(n=>this.resolveNpcId(n, { contextNpcs: expandedParticipants })).filter(id => id && !isPersonaReference(this, id))) : null;
        // 兜底保护：若模型照抄模板留空 trackedNpcs:[] 却给出了明确的角色 grants，自动将已获授权的非泛称具名角色纳入 tracked，
        // 避免新登场角色的整批授权被静默过滤成 0 边孤儿事实（仍严格拦截已排除角色、主角与通用泛称）
        if (explicitTracking && tracked.size === 0 && epistemicGrants.length > 0) {
            for (const g of epistemicGrants) {
                if (!g || typeof g.npcId !== 'string' || !g.npcId.trim()) continue;
                const cleanName = g.npcId.trim();
                if (GROUP_TERMS.has(cleanName.toLowerCase()) || this.findExcludedNpc(cleanName)) continue;
                const resolved = this.resolveNpcId(cleanName, { contextNpcs: expandedParticipants });
                if (!resolved || isPersonaReference(this, resolved) || this.findExcludedNpc(resolved)) continue;
                if (!this.npcs.has(resolved) && this.isContextualAlias(resolved)) continue;
                tracked.add(resolved);
            }
        }
        if (tracked) {
            eventRecord.trackedNpcs = [...tracked].filter(id => !isPersonaReference(this, id));
            for (const id of tracked) this.ensureNpc(id);
        }
        this.events.set(eventRecord.id, eventRecord);
        if (typeof eventRecord.messageId === 'number' && Array.isArray(eventRecord.participants)) {
            if (!eventRecord.backfill && !eventRecord.npcRepair) {
                this.messagePresence.set(eventRecord.messageId, new Set(eventRecord.participants));
            }
            for (const p of expandedParticipants) {
                if (!explicitTracking || tracked.has(p) || this.npcs.has(p)) this.ensureNpc(p);
            }
        }

        for (let i = 0; i < validFacts.length; i++) {
            const { raw: f, reqAbilities } = validFacts[i];
            const scene = scenes.length ? scenes[f.segmentIndex] : eventRecord;
            const embeddingSpace = f.embedding ? (f.embeddingSpace ?? null) : (requestSpace ?? null);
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

            // Only a matched local record can restore an author's decision.
            // Never take author fields from the inline model payload.
            const edit = options.retainedAuthorEdits?.get(f.id);
            const factRecord = {
                id: f.id,
                shortId,
                eventId: scene.id,
                ...(edit?.authorRevoked?.length && { authorRevoked: [...edit.authorRevoked] }),
                ...(edit?.authorOriginalContent && { authorOriginalContent: edit.authorOriginalContent }),
                ...(scenes.length && { segmentIndex: f.segmentIndex }),
                messageId: f.messageId ?? eventRecord.messageId ?? 0,
                orderIndex: Number.isInteger(f.orderIndex) ? f.orderIndex : i,
                timestamp: f.timestamp || scene.timestamp || `第${f.messageId ?? eventRecord.messageId ?? 0}楼`,
                content: f.content,
                anchor: typeof f.anchor === 'string' ? f.anchor.trim() : '',
                entities: Array.isArray(f.entities) ? f.entities : [],
                keywords: Array.isArray(f.keywords) ? f.keywords : [],
                supersededBy: f.supersededBy || null,
                supersedesFactId,
                isSecret: Boolean(f.isSecret),
                isCore: Boolean(f.isCore || f.core || f.importance === 'core'),
                ...narratorFields(edit),
                ...(f.authorTags === true ? { authorTags: true } : {}),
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

            const prior=this.facts.get(supersedesFactId);
            if (prior && (prior.state && factRecord.state || (prior.state || factRecord.state) &&
                (this.isPersonaFact(factRecord)||this.isPersonaFact(prior)))) {
                const key=stateKey(this,factRecord.state,factRecord.messageId);
                if (!key || key!==stateKey(this,prior.state,prior.messageId) ||
                    this._compareStateChronology(factRecord,prior)<=0) factRecord.supersedesFactId=null;
            }
            if (factRecord.supersedesFactId && this.facts.has(supersedesFactId)) {
                this.facts.get(supersedesFactId).supersededBy = f.id;
            } else if (factRecord.state && !eventRecord.backfill?.sourceDeleted && !eventRecord.npcRepair?.sourceDeleted && !this._isUnnumberedFlashback(factRecord)) {
                // 使用按归一化状态键索引的 O(k) 桶查找，避免全图扫描；支持乱序回填插链、等值确认串链与故事时间闪回排序
                const stKey = this._normalizeStateKey(factRecord.state,factRecord.messageId);
                const bucket = stKey ? this.factsByStateKey?.get(stKey) : null;
                if (bucket && bucket.size > 0) {
                    let latestEarlier = null;
                    let earliestLater = null;
                    for (const existingId of bucket) {
                        if (existingId === factRecord.id) continue;
                        const existing = this.facts.get(existingId);
                        if (!existing || !existing.state || this._isFactSourceDeleted(existing)) continue;
                        if (this._isUnnumberedFlashback(existing)) continue;
                        // 同楼层绝不自动覆盖，保留给体检识别同楼层真冲突
                        if (existing.messageId === factRecord.messageId) continue;
                        // 若一方带显式回忆/闪回标记且双方故事时间无法直接比较，不盲目推断覆盖链
                        const stCmp = this._compareStoryTimes(existing, factRecord);
                        if (stCmp === null && (this._hasExplicitFlashbackTag(factRecord) || this._hasExplicitFlashbackTag(existing))) continue;
                        const cmp = stCmp !== null && stCmp !== 0 ? stCmp : this._factOrderCmp(existing, factRecord);
                        if (cmp < 0) {
                            if (!latestEarlier || this._compareStateChronology(existing, latestEarlier) > 0) {
                                latestEarlier = existing;
                            }
                        } else if (cmp > 0) {
                            if (!earliestLater || this._compareStateChronology(existing, earliestLater) < 0) {
                                earliestLater = existing;
                            }
                        }
                    }
                    if (latestEarlier) {
                        this._linkSupersessionSafe(factRecord, latestEarlier);
                    } else if (earliestLater) {
                        this._linkSupersessionSafe(earliestLater, factRecord);
                    }
                }
            }
            if (factRecord.state) this._indexFactState(factRecord);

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
        const grants = epistemicGrants.filter(g => g && !this.findExcludedNpc(g.npcId) && (!explicitTracking || this.npcs.has(this.resolveNpcId(g.npcId, { contextNpcs: expandedParticipants }))));
        if (scenes.length) {
            const refused = [];
            for (const [index, scene] of scenes.entries()) {
                const local = grants.filter(g => g.segmentIndex === index);
                refused.push(...this.applyGrants(local.map(g => ({ ...g, learnedAtMsg: event.messageId, sceneId: scene.id }))));
                // A later observation cannot authorize an earlier TELL, but a
                // successful TELL can supply evidence for the next segment.
                options.afterSegment?.(index, scene);
            }
            return refused;
        }
        return this.applyGrants(grants.map(g => ({ learnedAtMsg: eventRecord.messageId, ...g })));
    }

    ensureBaselineTimeAnchor(rawChat = [], presetCalendar = false) {
        if (this.timeAnchor?.baseLabel) return this.timeAnchor;
        // 等正文建立时间，不从开场的回忆、天气或用户输入推定另一条时间线。
        if (presetCalendar) {
            this.timeAnchor ??= { baseLabel: '', baseFloor: 0, currentLabel: '', currentFloor: 0, autoCreated: true };
            return this.timeAnchor;
        }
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

    calendarAt(floor = Infinity, presetCalendar = true) {
        const anchor = this.timeAnchor;
        if (!anchor) return '';
        if (anchor.currentFloor <= floor) return normalizeStoryTime(anchor.currentLabel, presetCalendar);
        // 重抽时只用保留下来的上一场景判断约定是否到期。
        let latest = -1, time = '';
        for (const event of this.events.values()) {
            if (event.messageId < latest || event.messageId > floor || event.npcRepair || this.isEventSourceDeleted(event)) continue;
            const label = normalizeStoryTime(event.timestamp, presetCalendar);
            if (label) {
                latest = event.messageId;
                time = label;
            }
        }
        return time;
    }

    recomputeCurrentStoryTime() {
        if (!this.timeAnchor) return null;
        const timedItems = [];
        for (const ev of this.events.values()) {
            if (ev.npcRepair || this.isEventSourceDeleted(ev)) continue;
            const label = normalizeStoryTime(ev.timestamp);
            if (label) {
                timedItems.push({
                    messageId: Number.isInteger(ev.messageId) ? ev.messageId : 0,
                    orderIndex: -1,
                    presetCalendar: ev.presetCalendar,
                    label
                });
            }
        }
        for (const fact of this.facts.values()) {
            // 三红事件是现场时钟。单条事实可记录闪回或过往约定，不能倒拨现场时间。
            const event = this.events.get(fact.eventId);
            if (event?.npcRepair || event?.presetCalendar || this.isEventSourceDeleted(event)) continue;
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

        if (this.timeAnchor.autoCreated === true || this.timeAnchor.presetCalendar) {
            const earlyReal = timedItems.find(item => item.presetCalendar || (item.messageId <= 2 && item.label !== '第1天·初始'));
            if (earlyReal) {
                this.timeAnchor.baseLabel = earlyReal.label;
                this.timeAnchor.baseFloor = earlyReal.messageId;
                this.timeAnchor.autoCreated = false;
                if (earlyReal.presetCalendar) this.timeAnchor.presetCalendar = true;
            } else if (this.timeAnchor.presetCalendar) {
                // 首个带时间的联动楼被删除或重抽，旧分支的日期不能作为新开场。
                this.timeAnchor = { baseLabel: '', baseFloor: 0, currentLabel: '', currentFloor: 0, autoCreated: true };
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

    knowledgeView(options) {
        return knowledgeView(this, options);
    }

    knowledgeStatus(npcId, fact, edge) {
        return knowledgeStatus(this, npcId, fact, edge);
    }

    // Expose dated evidence as independent records. Consumers cannot rewrite
    // the live edge, or read future versions through the historical projection.
    knowledgeHistory(npcId, factId) {
        const fact = this.resolveFactRef(factId);
        return historyOf(this.knowledgeEdges.get(this.resolveNpcId(npcId))?.get(fact?.id ?? factId));
    }

    knowledgeAt(npcId, factId, floor = Infinity) {
        const fact = this.resolveFactRef(factId);
        return fact ? cloneEvidence(this._evidenceAt(this.resolveNpcId(npcId), fact.id, floor)) : null;
    }

    // Resolve dependencies at the time of the original inference/disclosure.
    // Keep their raw records for swipe restoration. A subsequent lapse of memory
    // must not erase a deduction made while its premises were still known.
    _evidenceAt(npc, id, floor = Infinity, stamp = null, trace = null, privateEdges = null) {
        const fact = this.facts.get(id);
        const stored = (privateEdges || this.knowledgeEdges.get(npc))?.get(id);
        if (!stored || !fact || fact.messageId > floor || fact.authorRevoked?.includes(npc) ||
            this.isFactSourceDeleted(fact)) return null;
        const selected = knowledgeAsOf(stored, floor);
        // The common direct evidence case needs no history scan. When checking
        // a sender only its own version matters, never its subsequent rumors.
        if (!stamp && (!selected || (!dependsOnEvidence(selected) && !selected.conflictRumor))) return selected;
        if (stamp && selected && !dependsOnEvidence(selected) && sourceStamp(selected) === stamp) return selected;

        // Cache during this one read only. A missing premise must not make
        // verification of a chain revisit its earlier links exponentially.
        trace ??= { path: new Set(), results: new Map() };
        const { path, results } = trace;
        const key = JSON.stringify([npc, id, floor, stamp]);
        if (results.has(key)) return results.get(key);
        if (path.has(key) || path.size >= 64) return null;
        path.add(key);
        const supported = r => {
            if (!dependsOnEvidence(r)) return true;
            if (r.verifiedSource) {
                return this.excludedNpcs?.has(r.sourceNpc) ||
                    this._evidenceAt(r.sourceNpc, id, r.learnedAtMsg, r.verifiedSource, trace);
            }
            return r.basisFactIds.every(basis => basis !== id &&
                this._evidenceAt(npc, basis, r.learnedAtMsg, null, trace, privateEdges));
        };
        if (selected && !selected.conflictRumor && (!stamp || sourceStamp(selected) === stamp) && supported(selected)) {
            path.delete(key);
            results.set(key, selected);
            return selected;
        }
        const rows = historyOf(stored).filter(r => r.learnedAtMsg <= floor && supported(r));
        path.delete(key);
        // Same-floor forwarding may precede the sender's next correction.
        // Match a version that was actually active, never a weaker dormant row.
        let current = knowledgeAsOf(rebuildKnowledge(rows));
        while (stamp && (!current || sourceStamp(current) !== stamp)) {
            if (!rows.length || rows.at(-1).learnedAtMsg !== floor) {
                current = null;
                break;
            }
            rows.pop();
            current = knowledgeAsOf(rebuildKnowledge(rows));
        }
        results.set(key, current);
        return current;
    }

    forgetKnowledge(npcId, factId, floor) {
        const id = this.resolveNpcId(npcId);
        const fact = this.resolveFactRef(factId);
        if (!Number.isInteger(floor) || floor < 0 || !fact || !this.knowledgeAt(id, fact.id, floor)) return false;
        const edges = this.knowledgeEdges.get(id);
        edges.set(fact.id, addEvidence(edges.get(fact.id), {
            factId: fact.id, learnedAtMsg: floor, forgotten: true, confidence: 0, manual: true
        }));
        this.invalidateChaptersByFactIds(new Set([fact.id]), id);
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return true;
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
        sceneId = null,
        segmentIndex = null,
        conflictRumor = null
    }, expectedSource = null) {
        const fact = this.resolveFactRef(factId);
        const resolvedFactId = fact?.id;
        learnedAtMsg ??= fact?.messageId;
        const ev = fact ? this.events.get(fact.eventId) : null;
        const scene = sceneId ? this.events.get(sceneId) : null;
        const presenceAtLearn = Number.isFinite(learnedAtMsg) ? this.messagePresence.get(learnedAtMsg) : null;
        const grantContextNpcs = scene?.participants || [
            ...(Array.isArray(ev?.participants) ? ev.participants : []),
            ...(presenceAtLearn ? [...presenceAtLearn] : [])
        ];
        const resolvedNpc = this.resolveNpcId(npcId, { contextNpcs: grantContextNpcs });
        const resolvedSourceNpc = sourceNpc ? this.resolveNpcId(sourceNpc, { contextNpcs: grantContextNpcs }) : null;

        if (!fact || !resolvedNpc || !Number.isFinite(learnedAtMsg) || fact.messageId > learnedAtMsg) return false;
        if (this.archivedNpcs.has(resolvedNpc)) return false;
        // An author correction remains in force across replays and later TELLs.
        if (fact.authorRevoked?.includes(resolvedNpc)) return false;
        if (scene && Number.isInteger(scene.segmentIndex)) {
            if (scene.messageId !== learnedAtMsg || !scene.participants.includes(resolvedNpc)) return false;
            if (ev?.messageId === learnedAtMsg && fact.segmentIndex > segmentIndex) return false;
            if (['ACTOR', 'WITNESS'].includes(sourceType) && fact.messageId === learnedAtMsg && ev !== scene) return false;
            if (['HEARSAY','RUMOR_FALSE'].includes(sourceType) && !scene.participants.includes(resolvedSourceNpc)) return false;
        }
        // 泛称或多人冲突别名在当前语境下无法唯一消歧时，拒绝建出「大叔」这类幽灵角色或错授他人
        if (!this.npcs.has(resolvedNpc) && this.isContextualAlias(resolvedNpc)) return false;
        if (!this.ensureNpc(resolvedNpc)) return false;

        const required = fact.requiresAbilities || [];
        const needsCue = Boolean(fact.subtle) || required.length > 0;
        const needsPresenceOrSource = needsCue || Boolean(fact.isSecret);
        const isBackfill = Boolean(ev?.backfill);
        const resolvedBasisIds = Array.isArray(basisFactIds)
            ? basisFactIds.map(id => this.resolveFactRef(id)?.id ?? id)
            : [];

        let verifiedSource;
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
            const source = this.knowledgeEdges.get(resolvedSourceNpc)?.get(resolvedFactId);
            const srcEdge = this._evidenceAt(resolvedSourceNpc, resolvedFactId, learnedAtMsg, expectedSource);
            if (expectedSource && !srcEdge) return false;
            if (srcEdge && resolvedSourceNpc !== resolvedNpc) verifiedSource = sourceStamp(srcEdge);
            // A retelling can use only the version available at its own floor.
            if (source && !srcEdge) return false;
            if (srcEdge?.distortedContent && (typeof distortedContent !== 'string' ||
                !distortedContent.trim() || distortedContent.trim() === fact.content.trim())) {
                distortedContent = srcEdge.distortedContent;
            }
            if (needsPresenceOrSource) {
                if (!resolvedSourceNpc || resolvedSourceNpc === resolvedNpc) return false;
                const srcHasFact = srcEdge && (srcEdge.learnedAtMsg ?? fact.messageId) <= learnedAtMsg;
                if (!srcHasFact) {
                    if (sourceType === 'RUMOR_FALSE') {
                        let hasOriginalHolder = false;
                        for (const npc of this.knowledgeEdges.keys()) {
                            const e = this._evidenceAt(npc, resolvedFactId, learnedAtMsg);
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
            if (!resolvedBasisIds.length ||
                !resolvedBasisIds.every(id => id !== resolvedFactId && this._evidenceAt(resolvedNpc, id, learnedAtMsg))) {
                return false;
            }
            fact.inferenceTarget = true;
        } else {
            return false;
        }

        const npcEdges = this.knowledgeEdges.get(resolvedNpc);
        const existing = npcEdges.get(resolvedFactId);
        const next = addEvidence(existing, {
            factId: resolvedFactId,
            sourceType,
            sourceNpc: resolvedSourceNpc,
            learnedAtMsg,
            confidence,
            distortedContent,
            ...(conflictRumor && { conflictRumor }),
            ...(verifiedSource && { verifiedSource }),
            ...(sourceType === 'INFERRED' && { basisFactIds: [...resolvedBasisIds] }),
            ...(noticedCue && { noticedCue })
        });
        npcEdges.set(resolvedFactId, next);
        if (existing && (existing.distortedContent !== next.distortedContent || existing.sourceType !== next.sourceType)) {
            this.invalidateChaptersByFactIds(new Set([resolvedFactId]), resolvedNpc);
        }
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
        scene = null,
        remote = false
    }) {
        const context = scene ? { contextNpcs: scene.participants } : null;
        const from = this.resolveNpcId(fromNpcId, context);
        const to = this.resolveNpcId(toNpcId, context);
        const fact = this.resolveFactRef(factId);
        const resolvedFactId = fact?.id ?? factId;

        const senderEdges = this.knowledgeEdges.get(from);
        if (!senderEdges || !senderEdges.has(resolvedFactId)) {
            throw new Error(`违规传递：角色 [${from}] 自身并不知道事实 [${resolvedFactId}]，无法向 [${to}] 传递`);
        }

        const sender = this._evidenceAt(from, resolvedFactId, learnedAtMsg ?? currentMsgId ?? Infinity);
        if (!sender) return false;
        if (requireCoPresence && !remote) {
            const msgId = currentMsgId ?? learnedAtMsg;
            const present = scene ? new Set(scene.participants) : this.messagePresence.get(msgId);
            if (!present || !present.has(from) || !present.has(to)) {
                return false;
            }
        }

        return this.grantKnowledge({
            npcId: to,
            factId: resolvedFactId,
            sourceType: isFalseRumor ? 'RUMOR_FALSE' : 'HEARSAY',
            sourceNpc: from,
            learnedAtMsg: learnedAtMsg ?? currentMsgId ?? sender.learnedAtMsg,
            confidence,
            distortedContent: partialOrDistortedText || sender.distortedContent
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

    pendingEmbeddingTargets(space, dimension, distortedOnly = false) {
        const targets = [];
        if (!distortedOnly) for (const [id, fact] of this.facts) {
            if (!this.isFactSourceDeleted(fact) && fact.content?.trim() &&
                (fact.embeddingSpace !== space || !validEmbedding(fact.embedding,dimension))) {
                targets.push({id, target:fact, text:fact.content});
            }
        }
        for (const [npc, edges] of this.knowledgeEdges) {
            for (const [id, edge] of edges) {
                if (edge.distortedContent?.trim() && !edge.forgotten && this.facts.has(id) &&
                    !this.isFactSourceDeleted(this.facts.get(id)) && (edge.distortedEmbeddingSpace !== space ||
                    !validEmbedding(edge.distortedEmbedding,dimension))) {
                    targets.push({npc, id, target:edge, text:edge.distortedContent});
                }
            }
        }
        return targets;
    }

    embeddingUpdates(targets, vectors, space, dimension) {
        const updates = new Map();
        for (const [i,{npc,id,target,text}] of targets.entries()) {
            const live = npc ? this.knowledgeEdges.get(npc)?.get(id) : this.facts.get(id);
            if (live !== target || live.forgotten || !this.facts.has(id) || this.isFactSourceDeleted(this.facts.get(id)) ||
                text !== (npc ? live.distortedContent : live.content) ||
                !validEmbedding(vectors[i],dimension)) continue;
            const vector = new Float32Array(vectors[i]);
            updates.set(target, npc ? {distortedEmbedding:vector,distortedEmbeddingSpace:space}
                : {embedding:vector,embeddingSpace:space});
        }
        return updates;
    }

    commitEmbeddingUpdates(updates) {
        if (!updates.size) return 0;
        for (const [target, patch] of updates) Object.assign(target,patch);
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return updates.size;
    }

    async ensureDistortedEmbeddings({signal, active} = {}) {
        const provider = this.embedder;
        const space = provider?.spaceId, revision = provider?.revision;
        const current = () => !signal?.aborted && (!active || active()) && provider === this.embedder &&
            provider.spaceId === space && provider.revision === revision;
        if (!space || provider.enabled === false || !current()) return 0;
        const targets = this.pendingEmbeddingTargets(space,provider.dimension,true);
        if (!targets.length) return 0;
        const texts = targets.map(e => e.text);
        let vectors = [];
        if (typeof provider.embedTexts === 'function') {
            vectors = (await provider.embedTexts(texts,{signal})) || [];
        } else if (typeof provider.embedText === 'function') {
            for (const t of texts) {
                if (!current()) return 0;
                vectors.push(await provider.embedText(t,{signal}));
            }
        }
        if (!current()) return 0;
        return this.commitEmbeddingUpdates(this.embeddingUpdates(targets,vectors,space,provider.dimension));
    }

    /**
     * 核心：受角色知情边界严格限制的混合 GraphRAG 检索（含 2-Hop 与失真边向量）
     */
    async retrieveContextForNpc({ npcId, queryText = '', currentMsgId, topK = 8, queryContext = null, recallOptions = null, outMeta = null, visibleFullFloors = null, hiddenFloorCeiling = null, fallbackToVisible = true }) {
        topK = Math.max(1, Math.min(24, Math.trunc(Number(topK)) || 8));
        const presentList = Array.isArray(queryContext?.presentNpcs) ? [...queryContext.presentNpcs] : [];
        const resolvedNpc = this.resolveNpcId(npcId);
        if (!resolvedNpc || this.archivedNpcs.has(resolvedNpc)) {
            if (outMeta && typeof outMeta === 'object') {
                Object.assign(outMeta, { npcId: resolvedNpc || '', visibleCount: 0, isAnaphora: false, expandedTerms: [], presentNpcs: presentList, usedVector: false, runnerUpCandidates: [] });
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
        for (const factId of npcEdges.keys()) {
            const fact = this.facts.get(factId);
            const edge = this._evidenceAt(resolvedNpc, factId, currentMsgId ?? Infinity);
            if (!edge) continue;
            visible.set(factId, { fact, edge });
            if (!edge.distortedContent) {
                if (Array.isArray(fact.entities)) visibleDictTerms.push(...fact.entities);
                if (Array.isArray(fact.keywords)) visibleDictTerms.push(...fact.keywords);
            }
            if (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length) {
                visibleDictTerms.push(...edge.learnedTriggers);
            }
        }

        // Thousands of visible facts can share the same cast, location and keywords.
        // Deduplicate before walking the trie, keeping the dictionary local to this role.
        const dictionary = compileDictionary(new Set(visibleDictTerms));
        const queryTerms = words(query, dictionary);

        for (const [factId, { fact, edge }] of visible) {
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
                    if (!term || (!fact.authorTags && !containsLabel(literal, term))) continue;
                    terms.add(term);
                    if (containsLabel(query, term)) queryTerms.add(term);
                    if (namedEntities.has(label)) entities.push(label);
                }
            }
            if (Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.length) {
                for (const lt of edge.learnedTriggers) {
                    const cleanLt = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
                    if (!cleanLt) continue;
                    terms.add(cleanLt);
                    if (query.includes(cleanLt)) queryTerms.add(cleanLt);
                }
            }
            visible.set(factId, { fact, edge, text, terms, entities });
            for (const term of terms) {
                const bucket = byTerm.get(term);
                if (bucket) bucket.push(factId);
                else byTerm.set(term, [factId]);
            }
        }

        // 先判定角色视角下已被新事实覆盖的旧事实，供查询扩展与后续打分共用
        // P1 修复：若角色对新事实仅拿到部分披露/失真转述，需验证可见文本确实传达了状态变更才退化旧认知
        const supersededIds = new Set();
        for (const [factId, { fact }] of visible) {
            if (!fact.supersededBy) continue;
            let curr = fact;
            const visited = new Set([fact.id]);
            while (curr && curr.supersededBy && !visited.has(curr.supersededBy)) {
                visited.add(curr.supersededBy);
                const nextVisible = visible.get(curr.supersededBy);
                if (nextVisible && this._doesVisibleEdgeConveyStateSupersession(fact, nextVisible)) {
                    supersededIds.add(factId);
                    break;
                }
                curr = this.facts.get(curr.supersededBy);
            }
        }

        const turn = (queryContext?.turnText ?? query.trim().split('\n').at(-1)).toLowerCase();
        wakeNpcThreads(this, resolvedNpc, visible, {
            floor: currentMsgId, query: turn, anaphora: detectAnaphoraQuery(turn), supersededIds
        });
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
        const topicQuery = querySignals.focusText?.toLowerCase() || query;

        const provider = this.embedder;
        const space = provider?.spaceId, revision = provider?.revision;
        const canRankByVector = space && Array.from(visible.values()).some(({ fact, edge }) =>
            edge.distortedContent
                ? (edge.distortedEmbedding && edge.distortedEmbeddingSpace === space)
                : (fact.embedding && fact.embeddingSpace === space)
        );
        const rawVector = !canRankByVector ? null : typeof recallOptions?.queryVector === 'function'
            ? await recallOptions.queryVector(provider,querySignals.vectorQueryText)
            : await provider.embedText(querySignals.vectorQueryText);
        const queryVec = rawVector && this.embedder === provider && space === provider.spaceId &&
            provider.revision === revision && validEmbedding(rawVector,provider.dimension) ? rawVector : null;
        let vectorComparisons = 0, dimensionMismatch = false;
        const candidateMap = new Map();

        // 阶段 2 - ③ 记忆强度索引（仅看 <= currentMsgId 且 >= 当前认知边 learnedAtMsg 的历史提及）+ ④ 自指名字集
        const strengthIndex = rOpts.strength
            ? buildRecallStrengthIndex(this.recallLog, resolvedNpc, currentMsgId, 300, npcEdges)
            : null;
        const selfNames = buildSelfNameSet(this, resolvedNpc);
        const selfNameTokens = new Set(selfNames);
        for (const sn of selfNames) {
            for (const piece of words(sn, null)) selfNameTokens.add(piece);
        }
        const NON_TOPIC_TOKENS = new Set([
            '我', '你', '他', '她', '它', '们', '这', '那', '里', '上', '下', '中',
            '一', '个', '不', '也', '很', '再', '又', '还', '才', '说', '问', '看', '去', '来', '做', '有', '没'
        ]);

        // 动态组装权重：同时开启 strength & salience 时启用 v2 权重；单项关闭时平滑退回，全关则严格等于 v1
        const wSalience = rOpts.salience ? RECALL_V2_WEIGHTS.v2.salience : 0;
        const wStrength = rOpts.strength ? RECALL_V2_WEIGHTS.v2.strength : 0;
        const extraUsed = wSalience + wStrength;
        const baseScale = extraUsed > 0 ? (1 - extraUsed) / 1.0 : 1.0;
        const wVector = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.vector : RECALL_V2_WEIGHTS.v1.vector * baseScale;
        const wLexical = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.lexical : RECALL_V2_WEIGHTS.v1.lexical * baseScale;
        const wRecency = (rOpts.salience && rOpts.strength) ? RECALL_V2_WEIGHTS.v2.recency : RECALL_V2_WEIGHTS.v1.recency * baseScale;

        const rarity = term => Math.log((1 + visible.size) / (byTerm.get(term)?.length || 1));
        for (const [factId, { fact, edge, text, terms, entities, thread }] of visible) {
            const isSupersededInNpcMind = supersededIds.has(factId);

            let overlap = 0;
            let topicOverlap = 0;
            for (const term of terms) {
                const weight = weightedTerms.get(term);
                if (weight) {
                    const contrib = rarity(term) * weight;
                    overlap += contrib;
                    if (!selfNameTokens.has(term) && !NON_TOPIC_TOKENS.has(term)) topicOverlap += contrib;
                }
            }
            const lexicalScore = overlap / (1 + overlap);
            const topicLexicalScore = topicOverlap / (1 + topicOverlap);

            let similarity = lexicalScore, vectorScore;
            if (queryVec) {
                const stored = edge.distortedContent
                    ? (edge.distortedEmbeddingSpace === space && edge.distortedEmbedding)
                    : (fact.embeddingSpace === space && fact.embedding);
                if (stored?.length === queryVec.length) {
                    const score = provider.cosineSimilarity(queryVec,stored);
                    if (Number.isFinite(score)) {
                        similarity = vectorScore = score;
                        vectorComparisons++;
                    }
                } else if (stored) {
                    dimensionMismatch = true;
                }
            }

            const rawAge = Math.max(0, (currentMsgId ?? 0) - (edge.learnedAtMsg || 0));
            const stInfo = strengthIndex?.get(factId) || null;
            const rawStrength = stInfo ? stInfo.rawStrength : 0;
            const strengthNorm = stInfo ? stInfo.strengthNorm : 0;
            const effectiveAge = rOpts.strength ? (rawAge / (1 + rawStrength)) : rawAge;
            const recencyScore = 1 / (1 + 0.004 * effectiveAge);

            const salienceScore = rOpts.salience
                ? computeRoleSalience({ fact, edge, visibleText: text, selfNames, thread })
                : 0;

            // 相关度门控：让 salience 与 strength 作为相关记忆的放大器，防止完全零相关的旧秘密挤占精确首位
            const directRel = Math.max(0, similarity, lexicalScore);
            const relevanceGate = 0.25 + 0.75 * Math.min(1, directRel / 0.25);

            const statusMultiplier = isSupersededInNpcMind ? 0.35 : 1.0;
            const priority = thread ? 0.05 * thread.importance : 0;
            const noisePenalty = Math.min(0.18, (Number(edge.noiseCount) || 0) * 0.045);
            const learnedTriggerHit = Array.isArray(edge.learnedTriggers) && edge.learnedTriggers.some(lt => {
                const l = typeof lt === 'string' ? lt.trim().toLowerCase() : '';
                return Boolean(l && (containsLabel(topicQuery, l) || (!querySignals.focusText && weightedTerms.has(l))));
            });
            const feedbackBoost = learnedTriggerHit ? 0.12 : 0;
            const turnBoost = querySignals.turnBoost?.get(factId) || 0;
            const referenceBoost = querySignals.referenceBoost?.get(factId) || 0;
            const finalScore = Math.max(0, (
                wVector * similarity +
                wLexical * lexicalScore +
                wRecency * recencyScore +
                turnBoost + referenceBoost +
                (wSalience * salienceScore + wStrength * strengthNorm) * relevanceGate
            ) * statusMultiplier + priority * statusMultiplier + feedbackBoost * statusMultiplier - noisePenalty);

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
                isCore: Boolean(fact.isCore),
                isSupersededInNpcMind,
                globallyOutdatedButNpcUnaware: Boolean(fact.supersededBy && !isSupersededInNpcMind),
                isHopExpanded: false,
                viaEntity: null,
                score: finalScore,
                scoreBreakdown: {
                    ...(vectorScore !== undefined && {vector:Math.round(vectorScore * 1000) / 1000}),
                    lexical: Math.round(lexicalScore * 1000) / 1000,
                    topicLexical: Math.round(topicLexicalScore * 1000) / 1000,
                    recency: Math.round(recencyScore * 1000) / 1000,
                    salience: Math.round(salienceScore * 1000) / 1000,
                    ...(thread && { threadStatus: thread.status, threadBoost: priority }),
                    strength: Math.round(strengthNorm * 1000) / 1000,
                    mentionCount: stInfo ? stInfo.mentionCount : 0,
                    episodeBoost: 0,
                    expanded: querySignals.expandedTerms.length > 0,
                    isAnaphora: querySignals.isAnaphora,
                    ...(turnBoost && { turnBoost }),
                    ...(referenceBoost && { referenceBoost: Math.round(referenceBoost * 1000) / 1000 }),
                    ...(learnedTriggerHit ? { learnedTriggerHit: true } : {}),
                    ...(noisePenalty > 0 ? { noisePenalty: Math.round(noisePenalty * 1000) / 1000 } : {})
                }
            });
        }

        // 阶段 3 - ⑤ 角色视角事件段两阶段召回（仅在当前角色可见事实 > 400 时启用，同时保留全局直接路径兜底）
        const rankSpace = vectorComparisons && !dimensionMismatch ? space : '';
        if (rOpts.episodes && visible.size > 400) {
            const epCacheKey = `${resolvedNpc}|${visible.size}|${this.factSeq}|${this.graphVersion}|${rankSpace}|${currentMsgId ?? 'inf'}`;
            let episodes = this._episodeCache.get(epCacheKey);
            if (!episodes) {
                episodes = buildNpcEpisodes({
                    visible,
                    supersededIds,
                    selfNames,
                    embedder: this.embedder,
                    space:rankSpace,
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

        const focusedPath = rankEvidencePaths({ query: topicQuery, visible, candidateMap, selfNames, options: rOpts });
        const ranked = Array.from(candidateMap.values())
            .filter(c => !c.isSupersededInNpcMind)
            .sort((a, b) => b.score - a.score || a.factId.localeCompare(b.factId));

        const redundant = rOpts.mmr ? redundantEvidence(ranked, visible, this.knowledgeEdges) : new Set();
        const activePoolSorted = redundant.size ? ranked.filter(c => !redundant.has(c.factId)) : ranked;

        const isVisibleFloorExempt = (cand) => {
            if (!cand) return false;
            if (cand.isCore) return true;
            const entry = visible.get(cand.factId);
            const fact = entry?.fact;
            const edge = entry?.edge;
            if (!fact || !edge) return false;
            if (fact.isSecret || fact.subtle || fact.narrative?.status === 'open' || entry.thread) return true;
            if (edge.distortedContent || edge.conflictRumor) return true;
            if (edge.sourceType === 'INFERRED' || edge.sourceType === 'RUMOR_FALSE' || edge.sourceType === 'HEARSAY') return true;
            return false;
        };

        const rawVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
        const strictlyNonVisible = rawVisibleFilter
            ? activePoolSorted.filter(c => !visibleFullFloors.has(c.messageId))
            : activePoolSorted;
        const hasVisibleFilter = rawVisibleFilter && (!fallbackToVisible || strictlyNonVisible.length > 0);
        const nonVisibleCandidates = hasVisibleFilter
            ? activePoolSorted.filter(c => !visibleFullFloors.has(c.messageId) || isVisibleFloorExempt(c))
            : activePoolSorted;
        const visibleCandidates = hasVisibleFilter
            ? activePoolSorted.filter(c => visibleFullFloors.has(c.messageId) && !isVisibleFloorExempt(c))
            : [];
        const visibleBridgeSeeds = visibleCandidates.slice(0, 3);
        const visibleBridgeIds = new Set(visibleBridgeSeeds.map(s => s.factId));
        const corePool = activePoolSorted.filter(c => c.isCore);
        const coreFacts = corePool
            .slice()
            .sort((a, b) => (b.messageId - a.messageId) || ((b.orderIndex ?? 0) - (a.orderIndex ?? 0)) || (b.score - a.score))
            .slice(0, 4);

        let latestHiddenFloor = -Infinity;
        if (hasVisibleFilter) {
            for (const c of nonVisibleCandidates) {
                if (Number.isFinite(c.messageId) && c.messageId > latestHiddenFloor) {
                    latestHiddenFloor = c.messageId;
                }
            }
        } else if (Number.isInteger(hiddenFloorCeiling)) {
            for (const c of activePoolSorted) {
                if (Number.isFinite(c.messageId) && c.messageId <= hiddenFloorCeiling && c.messageId > latestHiddenFloor) {
                    latestHiddenFloor = c.messageId;
                }
            }
        }

        const seedPool = hasVisibleFilter ? nonVisibleCandidates : activePoolSorted;

        // 阶段 1 - ② MMR 多样性去重选取（候选池 = Top-3 事件段内增益事实 ∪ 全局直接 Top-3K）
        const sortedSeeds = rOpts.mmr
            ? selectWithMMR(seedPool, {
                topK,
                visible,
                embedder: this.embedder,
                space:rankSpace
            })
            : seedPool.slice(0, topK);
        retainFocusedPath(sortedSeeds, seedPool, focusedPath);

        if (rOpts.mmr) {
            for (const s of sortedSeeds) {
                if (s.scoreBreakdown) s.scoreBreakdown.mmrSelected = true;
            }
        }

        // 近期隐藏主线保底（Recent Hidden Spine）：长聊天存在大量已隐藏历史时，防止中近期主线全部被远古/高频词挤出
        const spineCandidatePool = hasVisibleFilter
            ? nonVisibleCandidates
            : (Number.isInteger(hiddenFloorCeiling) ? activePoolSorted.filter(c => c.messageId <= hiddenFloorCeiling) : []);
        const spineQuota = (latestHiddenFloor >= 20 && spineCandidatePool.length > topK)
            ? Math.min(2, Math.floor(topK / 3))
            : 0;
        if (spineQuota > 0 && sortedSeeds.length > 3) {
            const spineWindowMin = latestHiddenFloor - 22;
            const inWindowCount = sortedSeeds.filter(c => c.messageId >= spineWindowMin && c.messageId <= latestHiddenFloor).length;
            const neededSpine = spineQuota - inWindowCount;
            if (neededSpine > 0) {
                const seedIdSet = new Set(sortedSeeds.map(s => s.factId));
                const spinePool = spineCandidatePool
                    .filter(c => !seedIdSet.has(c.factId) && c.messageId >= spineWindowMin && c.messageId <= latestHiddenFloor)
                    .map(c => ({
                        cand: c,
                        spineScore: (c.score || 0) + (c.messageId / Math.max(1, latestHiddenFloor)) * 0.08
                    }))
                    .sort((a, b) => b.spineScore - a.spineScore)
                    .slice(0, neededSpine);
                let replaceIdx = sortedSeeds.length - 1;
                for (const { cand } of spinePool) {
                    while (
                        replaceIdx >= 3 && (
                            (sortedSeeds[replaceIdx].messageId >= spineWindowMin && sortedSeeds[replaceIdx].messageId <= latestHiddenFloor) ||
                            Boolean(sortedSeeds[replaceIdx].scoreBreakdown?.focusedPath)
                        )
                    ) {
                        replaceIdx--;
                    }
                    if (replaceIdx >= 3) {
                        sortedSeeds[replaceIdx] = { ...cand, isRecentSpine: true };
                        replaceIdx--;
                    }
                }
            }
        }

        const selectedIds = new Set(sortedSeeds.map(s => s.factId));
        const activeFacts = [...sortedSeeds];
        for (const cf of coreFacts) {
            if (!selectedIds.has(cf.factId)) {
                selectedIds.add(cf.factId);
                activeFacts.push(cf);
            }
        }

        // Rank paths before expanding them; aggregate independent evidence and
        // never traverse superseded or invisible facts.
        const neighbors = new Map();
        const npcLower = resolvedNpc.toLowerCase();
        const addPath = (id, term, hop, weight, origin) => {
            const candidate = candidateMap.get(id);
            if (!candidate || selectedIds.has(id) || redundant.has(id) || candidate.isSupersededInNpcMind || weight <= 0) return;
            if (hasVisibleFilter && visibleFullFloors.has(candidate.messageId) && !isVisibleFloorExempt(candidate)) return;
            if (!neighbors.has(id)) neighbors.set(id, { paths: new Map(), hop, fromVisibleBridge: false });
            const entry = neighbors.get(id);
            entry.hop = Math.min(entry.hop, hop);
            if (visibleBridgeIds.has(origin)) entry.fromVisibleBridge = true;
            const key = JSON.stringify([origin, term, hop]);
            const old = entry.paths.get(key);
            if (!old || old.weight < weight) entry.paths.set(key, { term, weight });
        };
        const allowedTerm = term => {
            const linked = byTerm.get(term);
            return term && term !== npcLower && linked?.length >= 2 &&
                !(visible.size >= 6 && linked.length * 2 > visible.size);
        };
        const hop1SeedMap = new Map();
        for (const seed of sortedSeeds.slice(0, 3)) hop1SeedMap.set(seed.factId, seed);
        for (const seed of visibleBridgeSeeds) {
            if (!hop1SeedMap.has(seed.factId)) hop1SeedMap.set(seed.factId, seed);
        }
        for (const seed of hop1SeedMap.values()) {
            const sb = seed.scoreBreakdown;
            const hasSignal = !sb || (sb.lexical || 0) > 0 || (sb.vector || 0) >= 0.3 ||
                (sb.turnBoost || 0) > 0 || (sb.referenceBoost || 0) > 0 ||
                (sb.anchorBoost || 0) > 0 || (sb.pathBoost || 0) > 0 || sb.learnedTriggerHit;
            if (!hasSignal) continue;
            const anchors = new Set(seed.entities.map(name => name.trim().toLowerCase()));
            for (const term of visible.get(seed.factId).terms) {
                if (queryTerms.has(term) && term.length > 1 && (!querySignals.focusText || containsLabel(topicQuery, term))) anchors.add(term);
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
                via: strongest.term, weight, fromVisibleBridge: Boolean(info.fromVisibleBridge) };
        });
        links.sort((a, b) => b.weight - a.weight || b.fact.score - a.fact.score ||
            a.fact.factId.localeCompare(b.fact.factId));
        for (const link of links.slice(0, 4)) {
            if (!selectedIds.has(link.fact.factId)) {
                selectedIds.add(link.fact.factId);
                activeFacts.push({
                    ...link.fact,
                    isHopExpanded: true,
                    viaEntity: link.via,
                    ...(link.fromVisibleBridge ? { fromVisibleBridge: true } : {})
                });
            }
        }

        // 同楼层核心事实拉齐（Sibling Fact Pull-in）：严格限定在同一可见子图与同一 eventId 内，零越权泄密
        const siblingTriggerMap = new Map();
        for (const s of coreFacts) {
            if (s.messageId >= 0) siblingTriggerMap.set(s.factId, s);
        }
        if (topK >= 3) {
            for (const s of sortedSeeds.slice(0, 3)) {
                if (s.messageId >= 0 && !siblingTriggerMap.has(s.factId)) siblingTriggerMap.set(s.factId, s);
            }
            for (const s of sortedSeeds) {
                if (s.isRecentSpine && s.messageId >= 0 && !siblingTriggerMap.has(s.factId)) {
                    siblingTriggerMap.set(s.factId, s);
                }
            }
        }
        let siblingPulledCount = 0;
        const maxSiblingPulls = 2;
        for (const seed of siblingTriggerMap.values()) {
            if (siblingPulledCount >= maxSiblingPulls) break;
            if (visible.get(seed.factId)?.edge?.distortedContent) continue;
            const seedEventId = this.facts.get(seed.factId)?.eventId;
            let bestSibling = null;
            let maxOrderSibling = null;
            for (const c of candidateMap.values()) {
                if (c.messageId !== seed.messageId) continue;
                if (seedEventId && this.facts.get(c.factId)?.eventId !== seedEventId) continue;
                if (selectedIds.has(c.factId) || redundant.has(c.factId) || c.isSupersededInNpcMind) continue;
                if (hasVisibleFilter && visibleFullFloors.has(c.messageId) && !isVisibleFloorExempt(c)) continue;
                if (visible.get(c.factId)?.edge?.distortedContent) continue;
                if (c.orderIndex === seed.orderIndex + 1) {
                    bestSibling = c;
                    break;
                }
                if (!maxOrderSibling || c.orderIndex > maxOrderSibling.orderIndex || (c.orderIndex === maxOrderSibling.orderIndex && c.score > maxOrderSibling.score)) {
                    maxOrderSibling = c;
                }
            }
            const chosen = bestSibling || maxOrderSibling;
            if (chosen) {
                selectedIds.add(chosen.factId);
                activeFacts.push({
                    ...chosen,
                    isHopExpanded: true,
                    isSiblingPulled: true,
                    score: Math.max(chosen.score || 0, (seed.score || 0) * 0.88)
                });
                siblingPulledCount++;
            }
        }

        if (hasVisibleFilter && fallbackToVisible) {
            if (nonVisibleCandidates.length === 0 && activeFacts.length === 0 && visibleCandidates.length > 0) {
                for (const vc of visibleCandidates.slice(0, topK)) {
                    if (!selectedIds.has(vc.factId)) {
                        selectedIds.add(vc.factId);
                        activeFacts.push({ ...vc, score: (vc.score || 0) * 0.78, isVisibleFallback: true });
                    }
                }
            } else if (activeFacts.length < Math.min(2, topK) && visibleBridgeSeeds.length > 0) {
                const needed = Math.min(2, topK) - activeFacts.length;
                const fallbackSeeds = visibleBridgeSeeds
                    .filter(c => !selectedIds.has(c.factId))
                    .map(c => ({ ...c, score: (c.score || 0) * 0.78, isVisibleFallback: true }))
                    .sort((a, b) => b.score - a.score)
                    .slice(0, needed);
                for (const fb of fallbackSeeds) {
                    selectedIds.add(fb.factId);
                    activeFacts.push(fb);
                }
            }
        }

        // One allowance per character. Links and same-event siblings compete
        // for the tail, never displacing the best hit or the retained story spine.
        // Explicit pins have their own four-slot limit and prompt character budget.
        const pins = new Set(coreFacts.map(f => f.factId));
        const normal = activeFacts.filter(f => !pins.has(f.factId));
        if (normal.length > topK) {
            const primary = normal.filter(f => !f.isHopExpanded);
            const extras = normal.filter(f => f.isHopExpanded);
            const reserve = Math.min(2, Math.floor(topK / 3), extras.length);
            const keep = new Set(primary.slice(0, Math.min(3, topK - reserve)));
            for (const f of primary) {
                if (keep.size < topK && (f.isRecentSpine || f.scoreBreakdown?.focusedPath)) keep.add(f);
            }
            for (const f of primary) {
                if (keep.size < topK - reserve) keep.add(f);
            }
            const sibling = extras.find(f => f.isSiblingPulled);
            const bridge = extras.find(f => f.fromVisibleBridge);
            for (const f of [bridge, sibling, ...extras, ...primary]) {
                if (f && keep.size < topK) keep.add(f);
            }
            const kept = activeFacts.filter(f => pins.has(f.factId) || keep.has(f));
            activeFacts.splice(0, activeFacts.length, ...kept);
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
                candidatePoolCount: seedPool.length,
                // Diagnostics may describe association candidates even when
                // K=1 leaves no room to emit a second item.
                linkedFactIds: links.slice(0, 4).map(link => link.fact.factId),
                isAnaphora: Boolean(querySignals.isAnaphora),
                expandedTerms: [...querySignals.expandedTerms],
                presentNpcs: presentList,
                usedVector: vectorComparisons > 0,
                vectorComparisons, dimensionMismatch,
                ...(Number.isFinite(latestHiddenFloor) ? { latestHiddenFloor } : {}),
                runnerUpCandidates
            });
        }
        return { activeFacts, coreFacts, historicalFacts };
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
            const stored = edges?.get(fact.id);
            const edge = this._evidenceAt(resolvedNpc, fact.id);
            if (!(stored && !edge) && !fact.authorRevoked?.includes(resolvedNpc) && !fact.isSecret && !fact.subtle && !fact.requiresAbilities?.length && !fact.inferenceTarget && !edge?.distortedContent) continue;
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
            const edge = this._evidenceAt(resolvedNpc, fact.id);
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
            if (!m || m.is_system || m.is_user) continue;
            if (isolationMode === 'cache_friendly' && recentWindowSize > 0 && i >= windowStart) continue;

            const floor = floors[i];
            if (optionsOrOriginal?.recentNarrativeFloors?.has(floor)) continue;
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
            if (this.isCoveredFloor(floor, msg, originalChat) && i < cutoff) return [];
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
        this.factsByStateKey = new Map();
        for (const fact of this.facts.values()) {
            if (fact.supersededBy && !this.facts.has(fact.supersededBy)) {
                fact.supersededBy = null;
            }
            if (!this.factsByFloor.has(fact.messageId)) this.factsByFloor.set(fact.messageId, new Set());
            this.factsByFloor.get(fact.messageId).add(fact.id);
            if (fact.state) this._indexFactState(fact);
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

    rollbackFloor(floorIndex, { keepManualRelations = false, keepVerifiedRecalls = false } = {}) {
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
                if (removedFactIds.has(fId)) {
                    npcEdges.delete(fId);
                    continue;
                }
                const kept = removeEvidence(edge, at => at === floorIndex);
                if (kept === edge) continue;
                if (kept) {
                    npcEdges.set(fId, kept);
                    this.invalidateChaptersByFactIds(new Set([fId]), npcId);
                } else {
                    npcEdges.delete(fId);
                    if (!removedPairs.has(npcId)) removedPairs.set(npcId, new Set());
                    removedPairs.get(npcId).add(fId);
                }
            }
        }
        removePersonaEvidence(this, removedFactIds, at => at === floorIndex);
        this.messagePresence.delete(floorIndex);
        this.coveredFloors.delete(floorIndex);
        for (const pIdx of pairedFloorsToClear) {
            this.coveredFloors.delete(pIdx);
        }
        this.beliefObservations = this.beliefObservations.filter(row =>
            row.observedAtMsg !== floorIndex && !removedFactIds.has(row.factId) &&
            !removedPairs.get(row.npcId)?.has(row.factId));
        this.recallLog.delete(floorIndex);
        // A continued reply can rebuild all earlier segments on this floor.
        // Temporarily detach their receipts before pruning the old facts.
        if (!keepVerifiedRecalls) removeFeedback(this,r=>r.floor===floorIndex);
        const retainedReceipts = [];
        for (const [id, row] of this.verifiedRecalls) {
            if (row.floor !== floorIndex) continue;
            if (keepVerifiedRecalls) retainedReceipts.push(row);
            this.verifiedRecalls.delete(id);
        }
        for (const npc of this.npcs.values()) {
            if (!npc?.aliasCandidates || typeof npc.aliasCandidates !== 'object') continue;
            for (const [alias, info] of Object.entries(npc.aliasCandidates)) {
                if (!Array.isArray(info?.floors)) continue;
                const nextFloors = info.floors.filter(fl => fl !== floorIndex);
                if (nextFloors.length === 0) delete npc.aliasCandidates[alias];
                else {
                    info.floors = nextFloors;
                    info.count = nextFloors.length;
                    info.lastSeenMsg = nextFloors[nextFloors.length - 1];
                }
            }
            if (Object.keys(npc.aliasCandidates).length === 0) delete npc.aliasCandidates;
        }
        if (removedFactIds.size > 0 || removedPairs.size > 0) {
            this.pruneRecallLog({ factIds: removedFactIds, removedPairs });
            this.removeCommitmentEvidence(v=>removedFactIds.has(v.factId));
        }
        for (const row of retainedReceipts) this.verifiedRecalls.set(row.id, row);
        if (!keepManualRelations) for (const p of this.personas.values()) if (p.edits) p.edits=p.edits.filter(r=>r.floor!==floorIndex);
        this.rollbackProfileAtFloor(floorIndex);
        this.rollbackRelationsAtFloor(floorIndex, keepManualRelations);
        this.rollbackCommitmentsAtFloor(floorIndex);
        this.roleStates = this.roleStates.filter(r => r.floor !== floorIndex);
        if (removedFactIds.size > 0) this.invalidateChaptersByFactIds(removedFactIds);
        for (const [nid, fSet] of removedPairs) {
            this.invalidateChaptersByFactIds(fSet, nid);
        }
        this.invalidateChaptersAtFloor(floorIndex);
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
    }

    switchSwipeBranch(floorIndex, oldSwipeId, newSwipeId, canRestore = null, previousStamp = null) {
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
        const personaEdges = snapshotPersonaEvidence(this, floorIndex, snapFactIds);
        const snapEdges = [];
        for (const [npcId, npcEdges] of this.knowledgeEdges) {
            for (const [fId, edge] of npcEdges) {
                if (this.events.get(this.facts.get(fId)?.eventId)?.npcRepair) continue;
                // Facts born on this branch travel with the full edge. For a
                // pre-existing fact, stash only evidence tied to this floor.
                const saved = snapFactIds.has(fId) ? edge :
                    edge.history?.length || edge.conflictRumor
                        ? removeEvidence(edge, at => at !== floorIndex)
                        : edge.learnedAtMsg === floorIndex ? edge : null;
                if (saved) snapEdges.push([npcId, fId, cloneEvidence(saved)]);
            }
        }
        const snapBeliefs = this.beliefObservations.filter(row =>
            row.observedAtMsg === floorIndex || snapFactIds.has(row.factId) ||
            this.knowledgeEdges.get(row.npcId)?.get(row.factId)?.learnedAtMsg === floorIndex);
        const snapPresence = this.messagePresence.has(floorIndex) ? new Set(this.messagePresence.get(floorIndex)) : null;
        const snapCovered = this.coveredFloors.has(floorIndex) ? this.coveredFloors.get(floorIndex) : undefined;
        const receipts = [...this.verifiedRecalls.values()].filter(row => row.floor === floorIndex);
        const snapRecallLog = this.recallLog.has(floorIndex)
            ? Array.from(this.recallLog.get(floorIndex).entries()).map(([nid, set]) => [nid, Array.from(set)])
            : null;
        const snapProfileOps = [];
        const snapRelationOps = [];
        for (const [npcId, npc] of this.npcs) {
            const revs = npc?.profile?.revisions?.filter(r => r.floor === floorIndex);
            // Preserve each source on a mixed story/lore/manual floor.
            for (const rev of revs || []) {
                const next = {};
                for (const key of Object.keys(rev.prev || {})) {
                    next[key] = hasOwn(rev.next, key) ? rev.next[key] : (npc.profile[key] || null);
                }
                snapProfileOps.push([npcId, { ...rev, prev: { ...rev.prev }, next }]);
            }
        }
        for (const [owner, person] of this._relationOwners()) {
            for (const [target, rel] of Object.entries(person?.relations || {})) {
                const history = rel?.historyVersion === 2 ? rel : readRelation(rel);
                for (const rev of history?.revisions || []) {
                    if (rev.floor !== floorIndex) continue;
                    // A later relation state never belongs to an older swipe.
                    snapRelationOps.push([owner, target, { ...rev, next: { ...rev.next } }]);
                }
            }
        }
        const snapStates = this.roleStates.filter(r => r.floor === floorIndex).map(r => ({ ...r }));
        if (!this.swipeBranches.has(floorIndex)) {
            this.swipeBranches.set(floorIndex, new Map());
        }
        this.swipeBranches.get(floorIndex).set(oldKey, {
            events: snapEvents,
            facts: snapFacts,
            edges: snapEdges,
            profileEdits:[...this.personas].flatMap(([id,p])=>(p.edits||[]).filter(r=>r.floor===floorIndex).map(r=>[id,r])),
            ...(personaEdges.length && { personaEdges }),
            presence: snapPresence,
            ...(snapBeliefs.length && { beliefObservations: copyBeliefs(snapBeliefs) }),
            covered: snapCovered,
            ...(snapCoveredPairs.length ? { coveredPairs: snapCoveredPairs } : {}),
            ...feedbackSnapshot([...this.judgeFeedback],floorIndex),
            ...receiptSnapshot({verifiedRecalls:receipts,recallStamp:previousStamp},floorIndex),
            ...(snapRecallLog && snapRecallLog.length ? { recallLog: snapRecallLog } : {}),
            ...(snapProfileOps.length ? { profileOps: snapProfileOps } : {}),
            ...(snapRelationOps.length ? { relationOps: snapRelationOps } : {}),
            ...(previousStamp && !snapEvents.length && snapRelationOps.length && {relationStamp:previousStamp}),
            ...(snapStates.length && {roleStates: snapStates}),
            ...snapshotCommitments(this.commitments,floorIndex)
        });
        while (this.swipeBranches.size > 3) {
            const oldestFloor = this.swipeBranches.keys().next().value;
            this.swipeBranches.delete(oldestFloor);
        }

        this.rollbackFloor(floorIndex);

        const targetSnap = this.swipeBranches.get(floorIndex)?.get(newKey);
        if (!targetSnap || (canRestore && !canRestore(targetSnap))) return false;

        for (const [evId, ev] of targetSnap.events) {
            this.events.set(evId, { ...ev });
        }
        for (const [fId, fact] of targetSnap.facts) {
            this.facts.set(fId, { ...fact });
        }
        for (const [id,r] of targetSnap.profileEdits||[]) {
            const actor=this.personas.get(id);
            if (actor) actor.edits=[...(actor.edits||[]),...profileEdits([r])].sort((a,b)=>a.floor-b.floor);
        }
        restorePersonaEvidence(this, targetSnap.personaEdges);
        for (const [npcId, fId, edge] of targetSnap.edges) {
            const fact = this.facts.get(fId);
            if (!fact || fact.authorRevoked?.includes(npcId) || !this.ensureNpc(npcId)) continue;
            const edges = this.knowledgeEdges.get(npcId);
            const base = edges.get(fId);
            edges.set(fId, base ? addEvidence(base, edge) : cloneEvidence(edge));
        }
        // Legacy branches stored a separate rumor rather than testimony.
        for (const [npcId, fId, rumor] of targetSnap.rumors || []) {
            const edges = this.knowledgeEdges.get(npcId);
            const edge = edges?.get(fId);
            if (edge && !this.facts.get(fId)?.authorRevoked?.includes(npcId)) {
                edges.set(fId, addEvidence(edge, { ...rumor, factId: fId }));
            }
        }
        if (targetSnap.presence) {
            this.messagePresence.set(floorIndex, new Set(targetSnap.presence));
        }
        for (const belief of targetSnap.beliefObservations || []) this.recordBelief(belief);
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
        if (Array.isArray(targetSnap.profileOps) && targetSnap.profileOps.length) {
            for (const [nid, op] of targetSnap.profileOps) {
                if (!nid || !op?.next) continue;
                this.updateNpcProfile(nid, op.next, {
                    floor: floorIndex,
                    source: op.source || 'story',
                    recordRevision: true,
                    ...(op.loreSeeded ? { loreSeeded: true } : {})
                });
            }
        }
        if (Array.isArray(targetSnap.relationOps) && targetSnap.relationOps.length) {
            for (const [nid, target, op] of targetSnap.relationOps) {
                if (!nid || !target || !op) continue;
                this._writeRelation(nid, target, op.next || op, {
                    floor: floorIndex, source: op.source || 'story',
                    restore: true, remove: op.remove === true
                });
            }
        }
        this.importRoleStates(targetSnap.roleStates);
        for (const c of targetSnap.commitmentsCreated || []) {
            const saved = normalizeCommitment(c);
            if (saved) this.commitments.set(saved.id,saved);
        }
        for (const row of targetSnap.commitmentsResolved || []) {
            const prior = this.commitments.get(row.id);
            if (!prior) continue;
            if (row.version) {
                const restored = appendCommitment(prior,row.version);
                if (restored) this.commitments.set(row.id,restored);
            } else this.resolveCommitment(row.id,{status:row.status,floor:floorIndex});
        }
        restoreFeedback(this,targetSnap,floorIndex);
        this.recordVerifiedRecalls(targetSnap.verifiedRecalls);
        this.recordCommitmentReminders(floorIndex,targetSnap.commitmentReminders);
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
        return true;
    }

    shiftFloorsAfterDelete(deletedIndex) {
        // A multi-floor summary cannot prove which sentences survived. Retire
        // the affected receipts while refs still identify the deleted row,
        // even when no TRANS-AM invalidation event follows the splice.
        this.markTransamBatchInvalidated('', [deletedIndex]);
        this.rollbackFloor(deletedIndex);
        this.swipeBranches.delete(deletedIndex);

        updateAllBeliefs(this, row => {
            if (row.observedAtMsg === deletedIndex) return null;
            if (row.observedAtMsg > deletedIndex) row.observedAtMsg--;
            return row;
        });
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
                npcEdges.set(fId, shiftEvidence(edge, deletedIndex));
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
        shiftPersonaEvidence(this, deletedIndex, removedFactIds);
        for (const p of this.personas.values()) if (p.edits)
            p.edits=p.edits.filter(r=>r.floor!==deletedIndex).map(r=>({...r,floor:r.floor>deletedIndex?r.floor-1:r.floor}));
        this.personaFloors = shiftMapKeys(this.personaFloors);
        this._personaCache = null;
        this.messagePresence = shiftMapKeys(this.messagePresence);
        this.coveredFloors = shiftMapKeys(this.coveredFloors);
        this.recallLog = shiftMapKeys(this.recallLog);
        removeFeedback(this,r=>r.floor===deletedIndex);
        for (const r of this.judgeFeedback.values()) if (r.floor>deletedIndex) r.floor--;
        for (const row of this.verifiedRecalls.values()) if (row.floor > deletedIndex) row.floor--;
        for (const npc of this.npcs.values()) {
            if (!npc?.aliasCandidates || typeof npc.aliasCandidates !== 'object') continue;
            for (const [alias, info] of Object.entries(npc.aliasCandidates)) {
                if (!Array.isArray(info?.floors)) continue;
                const nextFloors = info.floors
                    .filter(fl => fl !== deletedIndex)
                    .map(fl => (fl > deletedIndex ? fl - 1 : fl));
                if (!nextFloors.length) {
                    delete npc.aliasCandidates[alias];
                } else {
                    info.floors = nextFloors;
                    info.count = nextFloors.length;
                    info.lastSeenMsg = nextFloors[nextFloors.length - 1];
                }
            }
            if (Object.keys(npc.aliasCandidates).length === 0) delete npc.aliasCandidates;
        }
        if (removedFactIds.size > 0) {
            this.pruneRecallLog({ factIds: removedFactIds });
            this.removeCommitmentEvidence(v=>removedFactIds.has(v.factId));
        }
        this.shiftProfileRevisionsAfterDelete(deletedIndex);
        this.shiftRelationsAfterDelete(deletedIndex);
        this.shiftCommitmentsAfterDelete(deletedIndex);
        for (const row of this.roleStates) if (row.floor > deletedIndex) row.floor--;
        if (removedFactIds.size > 0) this.invalidateChaptersByFactIds(removedFactIds);
        this.shiftChaptersAfterDelete(deletedIndex);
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
            const nextEdges = (snap.edges || []).map(([npcId, fId, edge]) =>
                [npcId, fId, shiftEvidence(edge, deletedIndex)]).filter(([, , edge]) => edge);
            const nextCoveredPairs = Array.isArray(snap.coveredPairs)
                ? snap.coveredPairs
                    .filter(([pIdx]) => pIdx !== deletedIndex)
                    .map(([pIdx, pStamp]) => [shiftIdx(pIdx), pStamp])
                : undefined;
            const nextProfileOps = Array.isArray(snap.profileOps)
                ? snap.profileOps.map(([nid, op]) => [nid, { ...op, floor: shiftIdx(op.floor) }])
                : undefined;
            const nextRelationOps = Array.isArray(snap.relationOps)
                ? snap.relationOps.map(([nid, target, op]) => [nid, target, { ...op, floor: shiftIdx(op.floor) }])
                : undefined;
            const nextCommitmentsCreated = snap.commitmentsCreated?.map(normalizeCommitment).filter(Boolean)
                .map(c=>rebaseCommitment(c,v=>v.floor===deletedIndex,shiftIdx,r=>r.floor===deletedIndex)).filter(Boolean);
            const nextCommitmentsResolved = snap.commitmentsResolved?.map(r=>({...r,floor:shiftIdx(r.floor),
                ...(r.version && {version:{...r.version,floor:shiftIdx(r.version.floor)}})}));
            return {
                ...snap,
                events: nextEvents,
                facts: nextFacts,
                edges: nextEdges,
                ...(snap.rumors && { rumors: snap.rumors.map(([npc, id, rumor]) =>
                    [npc, id, { ...rumor, learnedAtMsg: shiftIdx(rumor.learnedAtMsg) }]) }),
                ...(nextCoveredPairs ? { coveredPairs: nextCoveredPairs } : {}),
                ...(nextProfileOps ? { profileOps: nextProfileOps } : {}),
                ...(nextRelationOps ? { relationOps: nextRelationOps } : {}),
                ...(snap.roleStates && { roleStates: snap.roleStates.map(r => ({ ...r, floor: shiftIdx(r.floor) })) }),
                ...(snap.profileEdits && {profileEdits:snap.profileEdits.map(([id,r])=>[id,{...r,floor:shiftIdx(r.floor)}])}),
                ...(snap.contributions && {contributions:snap.contributions.map(([k,r])=>[k,{...r,floor:shiftIdx(r.floor)}])}),
                ...(snap.verifiedRecalls && { verifiedRecalls:snap.verifiedRecalls.map(r=>({...r, floor:shiftIdx(r.floor)})) }),
                ...(snap.commitmentReminders && {commitmentReminders:snap.commitmentReminders.map(r=>({...r,floor:shiftIdx(r.floor)}))}),
                ...(nextCommitmentsCreated ? { commitmentsCreated: nextCommitmentsCreated } : {}),
                ...(nextCommitmentsResolved ? { commitmentsResolved: nextCommitmentsResolved } : {})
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
                if (removedFactIds.has(fId)) {
                    npcEdges.delete(fId);
                    continue;
                }
                const kept = removeEvidence(edge, at => at >= minFloor);
                if (kept === edge) continue;
                if (kept) {
                    npcEdges.set(fId, kept);
                    this.invalidateChaptersByFactIds(new Set([fId]), npcId);
                } else {
                    npcEdges.delete(fId);
                    if (!removedPairs.has(npcId)) removedPairs.set(npcId, new Set());
                    removedPairs.get(npcId).add(fId);
                }
            }
        }
        removePersonaEvidence(this, removedFactIds, at => at >= minFloor);
        for (const p of this.personas.values()) if (p.edits) p.edits=p.edits.filter(r=>r.floor<minFloor);
        for (const at of this.personaFloors.keys()) if (at >= minFloor) this.personaFloors.delete(at);
        this._personaCache = null;
        for (const k of [...this.messagePresence.keys()]) {
            if (k >= minFloor) this.messagePresence.delete(k);
        }
        for (const k of [...this.coveredFloors.keys()]) {
            if (k >= minFloor || pairedFloorsToClear.has(k)) this.coveredFloors.delete(k);
        }
        for (const [floor, branches] of this.swipeBranches) {
            if (floor >= minFloor) {
                this.swipeBranches.delete(floor);
            } else {
                for (const branch of branches.values()) {
                    if (branch.personaEdges) branch.personaEdges = branch.personaEdges.map(([id, fid, edge]) =>
                        [id, fid, removeEvidence(edge, at => at >= minFloor)]).filter(([, , edge]) => edge);
                    branch.edges = (branch.edges || []).map(([npcId, id, edge]) =>
                        [npcId, id, removeEvidence(edge, at => at >= minFloor)]).filter(([, , edge]) => edge);
                }
            }
        }
        removeFeedback(this,r=>r.floor>=minFloor);
        for (const [id,row] of this.verifiedRecalls) if (row.floor >= minFloor) this.verifiedRecalls.delete(id);
        for (const k of [...this.recallLog.keys()]) {
            if (k >= minFloor) this.recallLog.delete(k);
        }
        if (removedFactIds.size > 0 || removedPairs.size > 0) {
            this.pruneRecallLog({ factIds: removedFactIds, removedPairs });
            this.removeCommitmentEvidence(v=>removedFactIds.has(v.factId));
        }
        this.rollbackProfileFromFloor(minFloor);
        updateAllBeliefs(this, row => row.observedAtMsg >= minFloor || removedFactIds.has(row.factId) ? null : row);
        this.rollbackRelationsFromFloor(minFloor);
        this.rollbackCommitmentsFromFloor(minFloor);
        this.roleStates = this.roleStates.filter(r => r.floor < minFloor);
        if (removedFactIds.size > 0) this.invalidateChaptersByFactIds(removedFactIds);
        for (const [nid, fSet] of removedPairs) {
            this.invalidateChaptersByFactIds(fSet, nid);
        }
        this.invalidateChaptersFromFloor(minFloor);
        this.rebuildDerivedIndexes();
        this.recomputeCurrentStoryTime();
    }

    removeFact(factId) {
        const fact = this.resolveFactRef(factId);
        if (!fact) return false;
        updateAllBeliefs(this, row => row.factId === fact.id ? null : row);
        forgetFeedback(this,null,fact.id);
        this.facts.delete(fact.id);
        for (const person of this.personas.values()) person.knowledge.delete(fact.id);
        for (const branches of this.swipeBranches.values()) for (const snap of branches.values()) {
            if (snap.personaEdges) snap.personaEdges = snap.personaEdges.filter(([, fid]) => fid !== fact.id);
        }
        for (const npcEdges of this.knowledgeEdges.values()) {
            npcEdges.delete(fact.id);
        }
        this.pruneRecallLog({ factIds: new Set([fact.id]) });
        this.removeCommitmentEvidence(v=>v.factId===fact.id);
        this.invalidateChaptersByFactIds(new Set([fact.id]));
        this.rebuildDerivedIndexes();
        return true;
    }

    // Plan removals per evidence record, not per fact. A later independent
    // observation remains valid but cannot justify an earlier disclosure.
    _correctionPlan(npcId, factId, entries, seeds = [], rootEdge = null) {
        const key = (npc, id) => JSON.stringify([npc, id]);
        const dependents = new Map();
        const link = (parent, child) => {
            if (!dependents.has(parent)) dependents.set(parent, new Set());
            dependents.get(parent).add(child);
        };
        for (const [npc, id, edge] of entries) {
            const child = { npcId: npc, factId: id, edge };
            for (const record of historyOf(edge)) {
                if (record.manual || record.forgotten) continue;
                if (record.sourceType === 'INFERRED') {
                    for (const basis of record.basisFactIds || []) link(key(npc, basis), child);
                } else if (record.sourceNpc && ['HEARSAY', 'RUMOR_FALSE'].includes(record.sourceType)) {
                    link(key(record.sourceNpc, id), child);
                }
            }
        }
        const changes = new Map(seeds.map(change => [key(change.npcId, change.factId), change]));
        const root = key(npcId, factId);
        changes.set(root, { npcId, factId, edge: rootEdge, kind: 'correction' });
        const queue = [...changes.keys()];
        for (let i = 0; i < queue.length; i++) {
            const parent = changes.get(queue[i]);
            for (const child of dependents.get(queue[i]) || []) {
                const id = key(child.npcId, child.factId);
                if (id === root || !child.edge) continue;
                const before = historyOf(child.edge);
                let kind;
                const remaining = before.filter(record => {
                    if (record.manual || record.forgotten) return true;
                    if (parent.edge && knowledgeAsOf(parent.edge, record.learnedAtMsg)) return true;
                    if (record.sourceType === 'INFERRED' && child.npcId === parent.npcId &&
                        record.basisFactIds?.includes(parent.factId)) {
                        kind = 'inference';
                        return false;
                    }
                    if (['HEARSAY', 'RUMOR_FALSE'].includes(record.sourceType) &&
                        record.sourceNpc === parent.npcId && child.factId === parent.factId) {
                        kind = 'disclosure';
                        return false;
                    }
                    return true;
                });
                if (remaining.length === before.length) continue;
                child.edge = remaining.length ? rebuildKnowledge(remaining) : null;
                changes.set(id, { ...child, kind });
                queue.push(id);
            }
        }
        return changes;
    }

    *_knowledgeEntries() {
        for (const [npc, edges] of this.knowledgeEdges) {
            for (const [id, edge] of edges) yield [npc, id, edge];
        }
    }

    knowledgeImpact(npcId, factId) {
        const npc = this.resolveNpcId(npcId);
        const id = this.resolveFactRef(factId)?.id;
        const dependents = [];
        if (!id || !this.knowledgeEdges.get(npc)?.has(id)) return { dependents };
        const changes = this._correctionPlan(npc, id, this._knowledgeEntries());
        for (const change of changes.values()) {
            if (change.kind === 'correction') continue;
            const fact = this.facts.get(change.factId);
            if (!fact || this.isFactSourceDeleted(fact)) continue;
            dependents.push({
                npcId: change.npcId, factId: fact.id, shortId: fact.shortId || fact.id,
                content: this.knowledgeEdges.get(change.npcId)?.get(fact.id)?.distortedContent || fact.content,
                kind: change.kind, retained: Boolean(change.edge && !change.edge.forgotten)
            });
        }
        return { dependents };
    }

    _correctSnapshot(snap, npc, id, seeds = []) {
        const plan = this._correctionPlan(npc, id, snap.edges, seeds);
        snap.edges = snap.edges.flatMap(([n, f, edge]) => {
            const change = plan.get(JSON.stringify([n, f]));
            if (!change) return [[n, f, edge]];
            return change.edge ? [[n, f, change.edge]] : [];
        });
        if (snap.rumors) snap.rumors = snap.rumors.filter(([n, f, rumor]) =>
            !(f === id && (n === npc || rumor.sourceNpc === npc)));
        if (snap.verifiedRecalls?.length) snap.verifiedRecalls = mapReceipts(snap.verifiedRecalls, {
            keep: (n, f) => !plan.has(JSON.stringify([n, f]))
        });
        if (snap.recallLog) snap.recallLog = snap.recallLog.map(([n, ids]) =>
            [n, ids.filter(f => !plan.has(JSON.stringify([n, f])))])
            .filter(([, ids]) => ids.length);
    }

    _applyKnowledgeCorrection(changes) {
        const removedPairs = new Map();
        for (const change of changes.values()) {
            const { npcId: owner, factId: fid, edge } = change;
            if (edge) this.knowledgeEdges.get(owner).set(fid, edge);
            else this.knowledgeEdges.get(owner).delete(fid);
            if (!removedPairs.has(owner)) removedPairs.set(owner, new Set());
            removedPairs.get(owner).add(fid);
            this.invalidateChaptersByFactIds(new Set([fid]), owner);
            if (!edge || edge.forgotten) this.invalidateBeliefsForCorrection?.(owner, fid);
        }
        this.pruneRecallLog({ removedPairs });
        this.graphVersion++;
        this._episodeCache?.clear?.();
    }

    revokeKnowledge(npcId, factId) {
        const npc = this.resolveNpcId(npcId);
        const fact = this.resolveFactRef(factId);
        const id = fact?.id ?? factId;
        if (!this.knowledgeEdges.get(npc)?.has(id)) return false;
        forgetFeedback(this,npc,id);
        const changes = this._correctionPlan(npc, id, this._knowledgeEntries());
        this._applyKnowledgeCorrection(changes);
        if (fact) fact.authorRevoked = [...new Set([...(fact.authorRevoked || []), npc])];
        // A cached alternative can include its own later testimony, or even a
        // different event reusing the same turn-local ID. Respect that boundary.
        for (const branches of this.swipeBranches.values()) for (const snap of branches.values()) {
            const ownFacts = new Map(snap.facts || []);
            const local = ownFacts.get(id);
            if (local && (!fact || local.content !== fact.content || local.messageId !== fact.messageId)) continue;
            if (local) local.authorRevoked = [...new Set([...(local.authorRevoked || []), npc])];
            const cached = new Set(snap.edges.map(([n, f]) => JSON.stringify([n, f])));
            const seeds = [...changes.values()].filter(c => !ownFacts.has(c.factId) &&
                !cached.has(JSON.stringify([c.npcId, c.factId])));
            this._correctSnapshot(snap, npc, id, seeds);
        }
        return true;
    }

    // An async retrieval may have completed before an edit, swipe or lapse.
    // Validate the actual visible account before rendering cached text.
    _liveRecall(npc, item, floor) {
        const fact = this.facts.get(item?.factId);
        if (!fact) return !item?.scoreBreakdown; // detached formatting input
        const edge = this._evidenceAt(npc, fact.id, floor);
        if (!edge || (edge.distortedContent || fact.content) !== item.effectiveText ||
            edge.sourceType !== item.sourceType || (edge.sourceNpc || '') !== (item.sourceNpc || '') ||
            (item.learnedAtMsg != null && item.learnedAtMsg !== edge.learnedAtMsg) ||
            (item.confidence != null && item.confidence !== edge.confidence)) return false;
        const rumor = item.conflictRumor;
        return !rumor || (edge.conflictRumor?.distortedContent === rumor.distortedContent &&
            edge.conflictRumor?.sourceNpc === rumor.sourceNpc && edge.conflictRumor?.learnedAtMsg === rumor.learnedAtMsg);
    }

    /**
     * 将检索结果格式化为注入模型的双界认知边界 XML 提示词块
     */
    buildEpistemicPrompt({ npcId, activeFacts = [], coreFacts = [], historicalFacts = [], maxPromptChars = 3200, recallOptions = null, outEmittedFacts = null, outHistoricalFactIds = null, outCommitmentReminders = null, outFocusLines = null, compactRules = false, queryContext = null, presetCalendar = false, visibleFullFloors = null, hiddenFloorCeiling = null, queryText = '' }) {
        const rOpts = normalizeRecallV2Options(recallOptions ?? this.recallOptions);
        const resolvedNpc = this.resolveNpcId(npcId);
        if (this.archivedNpcs.has(resolvedNpc)) return '';
        const enrichForSort = (item) => {
            const fact = this.facts.get(item.factId);
            const edge = this._evidenceAt(resolvedNpc, item.factId, queryContext?.currentMsgId ?? Infinity);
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

        const isLiveItem = item => this._liveRecall(resolvedNpc, item, queryContext?.currentMsgId ?? Infinity);
        const coreById = new Map();
        for (const item of coreFacts) {
            if (item?.factId && isLiveItem(item)) coreById.set(item.factId, item);
        }
        for (const item of activeFacts) {
            if (item?.isCore && item?.factId && !coreById.has(item.factId) && isLiveItem(item)) {
                coreById.set(item.factId, item);
            }
        }
        const coreIdSet = new Set(coreById.keys());
        const sortedCore = [...coreById.values()].map(enrichForSort).sort(compareFactsChronologically);
        const sortedActive = activeFacts.filter(item => !coreIdSet.has(item?.factId) && isLiveItem(item)).map(enrichForSort).sort(compareFactsChronologically);
        const sortedHist = historicalFacts.filter(isLiveItem).map(enrichForSort).sort(compareFactsChronologically);

        const formatSource = (f) => {
            if (f.sourceType === 'ACTOR') return '亲身经历';
            if (f.sourceType === 'WITNESS') return '亲眼目击';
            if (f.sourceType === 'INFERRED') return '据本人线索推测，尚待证实';
            if (f.sourceType === 'RUMOR_FALSE') return `未证实的传言(听${f.sourceNpc || '他人'}说，非亲见)`;
            return `听【${f.sourceNpc || '他人'}】转述(可信度${Math.round((f.confidence ?? 0.8) * 100)}%)`;
        };

        const currentStoryTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const currentFloor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;

        const formatLine = ({ item: f, fact, edge }, i, prefix = '') => {
            const hopTag = f.isHopExpanded && !f.isSiblingPulled ? ' [关联记忆]' : '';
            const shortId = f.shortId || fact?.shortId || f.factId;
            const timeLabel = f.sourceType === 'RUMOR_FALSE' ? '未经核实' :
                formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
            const conflictNote = f.conflictRumor
                ? `（注：后续曾听闻来自 ${f.conflictRumor.sourceNpc || '他人'} 的冲突传言：“${f.conflictRumor.distortedContent}”，与本人亲历不符/真伪存疑）`
                : '';
            const tomNote = (rOpts.theoryOfMind && f.injectSecondOrder && Array.isArray(f.secondOrderAware) && f.secondOrderAware.length)
                ? `（${f.secondOrderAware.slice(0, 2).map(a => a.label).join('；')}）`
                : '';
            const account = f.sourceType === 'RUMOR_FALSE'
                ? `我只听${f.sourceNpc || '别人'}说过：“${f.effectiveText}”我没有亲眼见过，不能确定。`
                : f.effectiveText;
            return escapeXmlCloseTags(`${prefix}${i + 1}. [${timeLabel} | ${formatSource(f)}${hopTag}${threadHint(f)} | id=${shortId}] ${account}${conflictNote}${tomNote}`);
        };

        const tightBudget = maxPromptChars < 512;
        const timelineHeader = !presetCalendar && this.timeAnchor?.baseLabel && !tightBudget
            ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(this.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
            : '';

        const retrievalCutoff = Number.isFinite(queryContext?.currentMsgId) ? queryContext.currentMsgId : Infinity;
        const profInfo = this.formatNpcProfileText(resolvedNpc, { includePrivate: true, maxFloor: retrievalCutoff });
        const rawSupplemental = [];
        if (profInfo.publicText) {
            rawSupplemental.push(`【当前角色固有档案（公开表征）】：${escapeXmlCloseTags(profInfo.publicText)}`);
        }
        if (profInfo.privateText) {
            rawSupplemental.push(`【当前角色内在底细（仅本人可见）】：${escapeXmlCloseTags(profInfo.privateText)}`);
        }
        const privateStates = this.roleStateLines(resolvedNpc, queryContext);
        rawSupplemental.push(...privateStates);
        const wokenCommitments = this.getProactiveCommitmentsForNpc(resolvedNpc, {
            autoCommitments:recallOptions?.autoCommitments, commitmentCooldown:recallOptions?.commitmentCooldown,
            currentMsgId: retrievalCutoff,
            queryText: queryContext?.queryText || '',
            presentNpcs: queryContext?.presentNpcs || [],
            currentLocation: queryContext?.currentLocation || '',
            currentStoryTime: this.calendarAt(retrievalCutoff,presetCalendar)
        });
        const reminders = wokenCommitments.map(hit=>this._commitmentHint(resolvedNpc,hit));
        rawSupplemental.unshift(...reminders.map(r=>r.line));
        const relsAtCutoff = this.getPromptRelationsAtFloor(resolvedNpc, retrievalCutoff);
        const pickedRelations = selectSubjectiveRelations(relsAtCutoff, {
            presentNpcs: queryContext?.presentNpcs || [],
            queryText: queryContext?.queryText || '',
            maxCount: 4
        });
        if (pickedRelations.length) {
            const relText = pickedRelations
                .map(r => `${r.target}（${[r.stance, r.trust].filter(Boolean).join('/') || '关注'}${r.note ? `：${r.note}` : ''}）`)
                .join('；');
            rawSupplemental.push(`【${escapeXmlCloseTags(resolvedNpc)} 的单向主观关系印象（仅本人视角）】：${escapeXmlCloseTags(relText)}`);
        }
        const npcObjForChap = this.npcs.get(resolvedNpc);
        const pickedChapters = selectRelevantNpcChapters(npcObjForChap?.chapters, {
            queryText: queryContext?.queryText || '',
            currentMsgId: retrievalCutoff,
            maxChapters: 2,
            graph: this,
            npcId: resolvedNpc
        });
        if (pickedChapters.length) {
            const chapLines = pickedChapters
                .map(ch => `- [${ch.title}] ${ch.summary}`)
                .join('\n');
            rawSupplemental.push(`【${escapeXmlCloseTags(resolvedNpc)} 的主观阶段记忆结晶（仅本人视角）】：\n${escapeXmlCloseTags(chapLines)}`);
        }

        const guard = !tightBudget && questionGuard(queryContext?.queryText, sortedActive);
        const footer = (compactRules || tightBudget
            ? [
                `【知情锚定】：${escapeXmlCloseTags(resolvedNpc)} 从亲历和最后所知接着行动。传闻保留出处，推测只凭本人可见的端倪。离场期间的变化要有新证据。自然回应，不背诵记录、编号或规则。`,
                ...(guard ? [guard] : []),
                `</epistemic_long_term_memory>`
            ]
            : [
                `【双界认知边界铁律】：`,
                `1. 延续刚才的动作、物件去向和未了约定。熟悉的日常细节可以自然带过，无需复述记忆。`,
                `2. 凡未出现在上述认知子图及本人亲历上下文中的他人私密行动、暗格口令或不在场事件，${escapeXmlCloseTags(resolvedNpc)} 一律不知情；严禁凭世界书、全局归档或他人视角脑补泄密；若全局概要与本块冲突，以本块为准。`,
                `3. 重逢时从上次亲历和最后所知接起。传闻保留出处，猜测只凭本人可见的端倪，有新证据再改口。让记忆落在言行中，勿报出楼层、编号或解释规则。`,
                ...(guard ? [guard] : []),
                `</epistemic_long_term_memory>`
            ]).join('\n');

        const makeHeader = supplements => [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory character="${escapeXmlCloseTags(resolvedNpc)}">`,
            `【当前发言角色】：${escapeXmlCloseTags(resolvedNpc)}`,
            ...supplements,
            ...(timelineHeader ? [timelineHeader] : []),
            `【${escapeXmlCloseTags(resolvedNpc)} 的当前有效认知子图（按事件发生先后从早到晚排列，越靠后越新）】：`
        ].join('\n');
        const baseOverhead = makeHeader([]).length + footer.length + 28;
        if (baseOverhead > maxPromptChars) return '';
        const totalAvail = Math.max(0, maxPromptChars - baseOverhead);
        // 先选证据再按时间呈现。不能让第一条旧长文或人物档案挤掉整段当前线索。
        // 将相近得分归到 0.05 一档，同档优先最近获知的楼层，同楼仍保留动作先后。
        const rank = ({item}) => Math.round((item.score || 0) * 20);
        const learned = ({edge, fact}) => edge?.learnedAtMsg ?? fact.messageId ?? 0;
        const ranked = [...sortedActive].sort((a, b) =>
            Number(Boolean(b.item.scoreBreakdown?.focusedPath)) - Number(Boolean(a.item.scoreBreakdown?.focusedPath)) ||
            rank(b) - rank(a) || learned(b) - learned(a));
        const lineCost = (entry, prefix = '') => formatLine(entry, Math.max(0, ranked.length - 1), prefix).length + 1;
        const bestFit = ranked.find(entry => lineCost(entry) <= totalAvail) ||
            sortedCore.find(entry => lineCost(entry, '⭐ ') <= totalAvail);
        const suppCap = bestFit
            ? Math.min(totalAvail - lineCost(bestFit), Math.floor(totalAvail * 0.45))
            : totalAvail;
        const profileLines = [];
        let suppUsed = 0;
        for (const line of rawSupplemental) {
            if (suppUsed + line.length + 1 <= suppCap) {
                profileLines.push(line);
                suppUsed += line.length + 1;
            } else if (privateStates.includes(line) || reminders.some(r=>r.line===line)) {
                // A partial intention may contradict the complete one.
                continue;
            } else if (suppCap - suppUsed >= 64) {
                const clipped = line.slice(0, Math.max(32, suppCap - suppUsed - 2)) + '…';
                profileLines.push(clipped);
                suppUsed += clipped.length + 1;
                break;
            }
        }

        for (const [i, reminder] of reminders.entries()) {
            if (!profileLines.includes(reminder.line)) continue;
            if (Array.isArray(outCommitmentReminders)) outCommitmentReminders.push(reminder);
            outFocusLines?.push(focusPromise(reminder, wokenCommitments[i].commitment));
        }
        const header = makeHeader(profileLines);
        const selectedCore = [];
        const selectedActive = [];
        const selectedHist = [];
        const budget = Math.max(0, maxPromptChars - header.length - footer.length - 28);
        let used = 0;

        // 核心记忆常驻置顶（最多 4 条，预算上限 <= maxPromptChars 的 25% 且 <= 600 字）
        const coreTitle = '【⭐ 核心记忆（常驻置顶）】：';
        if (sortedCore.length > 0) {
            const coreCap = Math.min(600, Math.floor(maxPromptChars * 0.25));
            let coreUsed = coreTitle.length;
            const cappedCore = sortedCore.slice(-4);
            for (let i = 0; i < cappedCore.length; i++) {
                const entry = cappedCore[i];
                const line = formatLine(entry, i, '⭐ ');
                if ((coreUsed + line.length + 1 <= coreCap || selectedCore.length === 0) && used + coreUsed + line.length + 1 <= budget) {
                    selectedCore.push(line);
                    coreUsed += line.length + 1;
                    outFocusLines?.push(focusFact(this, line, [resolvedNpc], entry.item, threadHint(entry.item)));
                    if (Array.isArray(outEmittedFacts)) {
                        outEmittedFacts.push({ factId: entry.item.factId, entities: entry.item.entities, rareTerms: entry.item.rareTerms });
                    }
                } else {
                    break;
                }
            }
            if (selectedCore.length > 0) {
                used += coreUsed + 1;
            }
        }

        // 遥远历史两阶段 45% 软上限（Pass-1 优先保留近中期主线，Pass-2 回填剩余预算）
        const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
        let latestHiddenFloor = -Infinity;
        if (hasVisibleFilter) {
            for (const entry of sortedActive) {
                const fl = entry.fact?.messageId;
                if (!visibleFullFloors.has(fl) && Number.isFinite(fl) && fl > latestHiddenFloor) latestHiddenFloor = fl;
            }
        } else if (Number.isInteger(hiddenFloorCeiling)) {
            latestHiddenFloor = hiddenFloorCeiling;
        }
        const useAncientSoftCap = Number.isFinite(latestHiddenFloor) && latestHiddenFloor >= 35;
        const ancientThreshold = latestHiddenFloor - 30;
        const isAncientNonCore = (entry) => useAncientSoftCap && !entry.item.isCore &&
            !entry.item.scoreBreakdown?.focusedPath &&
            Number.isFinite(entry.fact?.messageId) && entry.fact.messageId < ancientThreshold;
        const ancientCap = useAncientSoftCap ? Math.floor(Math.max(0, budget - used) * 0.45) : Infinity;
        let ancientUsed = 0;

        const picked = [];
        const deferredAncient = [];
        for (const entry of ranked) {
            const cost = lineCost(entry);
            if (used + cost > budget) continue;
            if (isAncientNonCore(entry) && ancientUsed + cost > ancientCap) {
                deferredAncient.push(entry);
                continue;
            }
            used += cost;
            if (isAncientNonCore(entry)) ancientUsed += cost;
            picked.push(entry);
        }
        if (deferredAncient.length) {
            for (const entry of deferredAncient) {
                const cost = lineCost(entry);
                if (used + cost > budget) continue;
                used += cost;
                picked.push(entry);
            }
        }
        picked.sort(compareFactsChronologically);
        // 事件段标题只用余量，并且至少两条真正入选。
        const epCounts = new Map();
        if (rOpts.episodeHeaders) {
            for (const {item} of picked) {
                if (item.episodeId && item.episodeTitle) {
                    epCounts.set(item.episodeId, (epCounts.get(item.episodeId) || 0) + 1);
                }
            }
        }
        let lastEmittedEpId = '';
        for (const [i, entry] of picked.entries()) {
            const {item} = entry;
            if (epCounts.get(item.episodeId) >= 2 && item.episodeId !== lastEmittedEpId) {
                const heading = escapeXmlCloseTags(`【事件段 · ${item.episodeTitle}】`);
                if (used + heading.length + 1 <= budget) {
                    selectedActive.push(heading);
                    used += heading.length + 1;
                    lastEmittedEpId = item.episodeId;
                }
            }
            const line = formatLine(entry, i);
            selectedActive.push(line);
            outFocusLines?.push(focusFact(this, line, [resolvedNpc], item, threadHint(item)));
            if (Array.isArray(outEmittedFacts)) {
                outEmittedFacts.push({factId: item.factId, entities: item.entities, rareTerms: item.rareTerms});
            }
        }

        const histTitle = '\n【该角色已知晓的过往旧状态（按发生先后从早到晚排列，已被新事实取代）】：';
        if (sortedHist.length > 0 && used + histTitle.length < budget) {
            used += histTitle.length;
            for (let i = 0; i < sortedHist.length; i++) {
                const { item, fact, edge } = sortedHist[i];
                const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
                const line = escapeXmlCloseTags(`${i + 1}. [旧记忆@${timeLabel} | ${formatSource(item)}] ${item.effectiveText}`);
                if (used + line.length + 1 <= budget) {
                    selectedHist.push(line);
                    if (Array.isArray(outHistoricalFactIds)) outHistoricalFactIds.push(item.factId);
                    used += line.length + 1;
                } else {
                    break;
                }
            }
        }

        const coreBlock = selectedCore.length ? `${coreTitle}\n${selectedCore.join('\n')}` : '';
        const activeBlock = selectedActive.length ? selectedActive.join('\n') : (selectedCore.length ? '' : '（暂无与当前话题相关的已知事实）');
        const historyBlock = selectedHist.length ? `${histTitle}\n${selectedHist.join('\n')}` : '';
        const narratorQuery = typeof queryText === 'string' && queryText.trim()
            ? queryText
            : (typeof queryContext?.queryText === 'string' ? queryContext.queryText : (typeof queryContext?.turnText === 'string' ? queryContext.turnText : ''));
        const basePrompt = [header, coreBlock, activeBlock, historyBlock, footer].filter(Boolean).join('\n');
        const narratorBlock = narratorQuery
            ? this.buildNarratorBlock(narratorQuery, queryContext?.currentMsgId ?? Infinity, Math.max(0, maxPromptChars - basePrompt.length - 1), { presetCalendar, visibleFullFloors })
            : '';

        const prompt = [header, coreBlock, activeBlock, historyBlock, narratorBlock, footer].filter(Boolean).join('\n');
        const path = picked.filter(({item}) => item.scoreBreakdown?.focusedPath)
            .sort((a,b) => a.item.scoreBreakdown.focusedPath - b.item.scoreBreakdown.focusedPath)
            .map(({item, fact}) => item.shortId || fact.shortId || item.factId);
        if (path.length !== 3 || !path.every(id => activeBlock.includes('| id=' + id + ']'))) return prompt;
        return addMemoryReminder(prompt, '【本轮追溯】相关记录依次为 ' + path.join(' → ') +
            '。请结合三条线索作答，别遗漏末条的发现。', maxPromptChars);
    }

    async buildSceneEpistemicPrompt(sceneNpcs = [], currentMsgId, queryText = '', options = {}) {
        const {
            topK = 8,
            maxPromptChars = 3600,
            recallOptions = null,
            outInjectedByNpc = null,
            outRecallDetails = null,
            outSceneMerged = null,
            presentNpcs = null,
            focusNpcs = null,
            presetCalendar = false,
            compactRules = false,
            visibleFullFloors = null,
            hiddenFloorCeiling = null,
            fallbackToVisible = true
        } = options;
        const npcs = [...new Set(sceneNpcs.map(n => this.resolveNpcId(n)).filter(n => n && !this.findExcludedNpc(n) && !this.archivedNpcs.has(n)))];
        const safeQueryText = typeof queryText === 'string' ? queryText : '';
        if (!npcs.length) {
            const narratorOnly = this.buildNarratorBlock(safeQueryText, currentMsgId ?? Infinity, Math.max(0, maxPromptChars - 220), { presetCalendar, visibleFullFloors });
            if (!narratorOnly) return '';
            const nHeader = [
                `[HARO CHARACTER KNOWLEDGE]`,
                `<epistemic_long_term_memory scene_npcs="">`
            ].join('\n');
            const nFooter = `</epistemic_long_term_memory>`;
            return [nHeader, narratorOnly, nFooter].join('\n');
        }

        // Codex #3 修复：把“需要渲染记忆的角色列表 (npcs)”与“当前观测到的真实同场人员 (observedPresent)”分离
        const observedPresent = Array.isArray(presentNpcs)
            ? [...new Set(presentNpcs.map(n => this.resolveNpcId(n)).filter(n => n && !this.findExcludedNpc(n) && !this.archivedNpcs.has(n)))]
            : npcs;
        const focusSet = new Set(
            (Array.isArray(focusNpcs) ? focusNpcs : [])
                .map(n => this.resolveNpcId(n))
                .filter(n => n && npcs.includes(n))
        );

        const rawByNpc = await Promise.all(npcs.map(async (npc) => {
            const npcPresentContext = observedPresent.includes(npc) ? observedPresent : [npc];
            const isCompanion = npcs.length >= 2 && focusSet.size > 0 && !focusSet.has(npc);
            const npcTopK = isCompanion ? Math.min(topK, Math.max(2, Math.min(5, Math.ceil(topK * 0.45)))) : topK;
            const npcMeta = {};
            const res = await this.retrieveContextForNpc({
                npcId: npc,
                queryText: !observedPresent.includes(npc) && options.turnText ? options.turnText : queryText,
                currentMsgId,
                topK: npcTopK,
                queryContext: { presentNpcs: npcPresentContext, focusNpcs: [...focusSet], turnText: options.turnText },
                recallOptions,
                outMeta: npcMeta,
                visibleFullFloors,
                hiddenFloorCeiling,
                fallbackToVisible
            });
            const seenResFacts = new Set();
            const mergedActive = [];
            for (const item of [...(Array.isArray(res?.coreFacts) ? res.coreFacts : []), ...(Array.isArray(res?.activeFacts) ? res.activeFacts : [])]) {
                if (!item?.factId || seenResFacts.has(item.factId)) continue;
                seenResFacts.add(item.factId);
                mergedActive.push(item);
            }
            return {
                npc,
                isCompanion,
                activeFacts: mergedActive,
                historicalFacts: Array.isArray(res?.historicalFacts) ? res.historicalFacts : [],
                meta: npcMeta
            };
        }));

        for (const rec of rawByNpc) {
            const live = item => this._liveRecall(rec.npc, item, currentMsgId ?? Infinity);
            rec.activeFacts = rec.activeFacts.filter(live);
            rec.historicalFacts = rec.historicalFacts.filter(live);
        }

        // 群像相关性噪声过滤：仅作用于真实打分条目（带 scoreBreakdown），绝不干扰单元测试 mock 或指代追问
        let bestSceneScore = 0;
        let bestSceneLexical = 0;
        let anyAnaphora = false;
        let anyUsedVector = false;
        const itemTopicLex = (it) => {
            const b = it?.scoreBreakdown;
            if (!b) return 0;
            return Number.isFinite(Number(b.topicLexical)) ? Number(b.topicLexical) : (Number(b.lexical) || 0);
        };
        for (const rec of rawByNpc) {
            if (rec.meta?.isAnaphora) anyAnaphora = true;
            if (rec.meta?.usedVector) anyUsedVector = true;
            for (const item of rec.activeFacts) {
                const sc = Number(item?.score);
                if (Number.isFinite(sc) && sc > bestSceneScore) bestSceneScore = sc;
                const lex = itemTopicLex(item);
                if (Number.isFinite(lex) && lex > bestSceneLexical) bestSceneLexical = lex;
                if (item?.scoreBreakdown?.isAnaphora) anyAnaphora = true;
            }
        }

        const hasQueryText = typeof queryText === 'string' && queryText.trim().length > 0;
        const filterNpcActiveFacts = (rec) => {
            const list = rec.activeFacts;
            if (!list.length || !hasQueryText || anyAnaphora) return list;
            const hasScored = list.some(it => it && typeof it.scoreBreakdown === 'object' && it.scoreBreakdown !== null);
            if (!hasScored) return list;

            const usedVec = Boolean(rec.meta?.usedVector || anyUsedVector);
            const seedOnlyList = list.filter(x => !x?.isHopExpanded);
            const effectivePoolSize = Number.isFinite(Number(rec.meta?.candidatePoolCount))
                ? Number(rec.meta.candidatePoolCount)
                : (Number(rec.meta?.visibleCount) || seedOnlyList.length);
            const minTopicLex = bestSceneLexical > 0
                ? Math.min(usedVec ? 0.20 : 0.14, bestSceneLexical * (usedVec ? 0.24 : 0.18))
                : 0;
            const smallPoolLimit = usedVec ? 4 : 6;
            const keptSeeds = [];
            const keptSeedEntities = new Set();
            const keptEventIds = new Set();
            const deferredSeeds = [];
            const hopCandidates = [];
            const registerKept = (it) => {
                keptSeeds.push(it);
                const fObj = this.facts.get(it.factId);
                if (fObj?.eventId) keptEventIds.add(fObj.eventId);
                if (Array.isArray(it.entities)) {
                    for (const ent of it.entities) {
                        if (typeof ent === 'string' && ent.trim()) keptSeedEntities.add(ent.trim().toLowerCase());
                    }
                }
            };

            for (const it of list) {
                if (!it?.scoreBreakdown || it.isCore || it.isRecentSpine) {
                    registerKept(it);
                    continue;
                }
                if (it.scoreBreakdown.focusedPath) {
                    registerKept(it);
                    continue;
                }
                if (it.isHopExpanded && !it.isSiblingPulled) {
                    hopCandidates.push(it);
                    continue;
                }
                const lex = itemTopicLex(it);
                const sc = Number(it.score) || 0;
                const sb = it.scoreBreakdown;
                const hasDirectSignal = (sb.turnBoost || 0) > 0 || (sb.referenceBoost || 0) > 0 ||
                    Boolean(sb.learnedTriggerHit) || (sb.episodeBoost || 0) > 0;
                const hasSalientThread = !rec.isCompanion && !usedVec && (sb.threadBoost || 0) > 0 && sc >= bestSceneScore * 0.65;
                let keep = false;
                if (rec.isCompanion) {
                    // 非本轮焦点的同场伴随角色：仅保留确实与本轮话题/焦点实体相关的高信噪比记忆，滤除无关早期噪音
                    keep = hasDirectSignal || (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.45, bestSceneScore * 0.82));
                } else if (npcs.length >= 2) {
                    if (bestSceneLexical > 0) {
                        // 小候选池保留非伴随角色记忆（避免裁掉开局私有秘密），进入多话题长聊后再滤除零相关尾随噪声
                        keep = effectivePoolSize <= smallPoolLimit || hasDirectSignal || hasSalientThread ||
                            (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.38, bestSceneScore * 0.74));
                    } else {
                        keep = !usedVec || sc >= bestSceneScore * 0.72;
                    }
                } else {
                    if (bestSceneLexical > 0) {
                        keep = effectivePoolSize <= smallPoolLimit || hasDirectSignal || hasSalientThread ||
                            (lex > 0 && lex >= minTopicLex) || (usedVec && sc >= Math.max(0.36, bestSceneScore * 0.70));
                    } else {
                        keep = true;
                    }
                }
                if (keep) {
                    registerKept(it);
                } else {
                    deferredSeeds.push(it);
                }
            }

            // 同事件连贯性保护：若另一条候选与已命中的核心事实属于同一事件（同一场戏的先后动作），一并保留防止断章取义
            if (keptEventIds.size > 0 && deferredSeeds.length > 0) {
                for (const it of deferredSeeds) {
                    const fObj = this.facts.get(it.factId);
                    if (fObj?.eventId && keptEventIds.has(fObj.eventId)) {
                        registerKept(it);
                    }
                }
            }

            // 对单角色场景或显式焦点角色做平滑保底；无向量时避免仅凭 1 条字面擦边命中就饿死召回量，同时绝不复活伴随角色的无关噪声
            const shouldFloorNpc = npcs.length === 1 || focusSet.has(rec.npc);
            if (shouldFloorNpc) {
                const minKeep = !usedVec
                    ? (npcs.length === 1 ? Math.min(4, topK, seedOnlyList.length) : Math.min(3, topK, seedOnlyList.length))
                    : (keptSeeds.length === 0
                        ? (npcs.length === 1 ? Math.min(3, seedOnlyList.length) : Math.min(2, seedOnlyList.length))
                        : (npcs.length === 1 && bestSceneLexical === 0 ? Math.min(3, seedOnlyList.length) : 0));
                if (keptSeeds.length < minKeep) {
                    const seedIds = new Set(keptSeeds.map(x => x.factId));
                    for (const it of seedOnlyList) {
                        if (keptSeeds.length >= minKeep) break;
                        if (!seedIds.has(it.factId)) {
                            registerKept(it);
                            seedIds.add(it.factId);
                        }
                    }
                }
            }

            const keptHops = [];
            const maxHops = rec.isCompanion ? 1 : 4;
            for (const hop of hopCandidates) {
                if (keptHops.length >= maxHops) break;
                const via = typeof hop.viaEntity === 'string' ? hop.viaEntity.trim().toLowerCase() : '';
                const lex = itemTopicLex(hop);
                if (hop.fromVisibleBridge || (keptSeeds.length > 0 && (lex > 0 || !via || keptSeedEntities.has(via)))) {
                    keptHops.push(hop);
                }
            }
            return [...keptSeeds, ...keptHops];
        };

        const filteredByNpc = rawByNpc.map(rec => ({ rec, filteredActive: filterNpcActiveFacts(rec) }));
        // 若整个多角色场景所有角色均被过滤为空，从全局最高分条目保底取前 2 条避免完全空白
        if (filteredByNpc.every(x => x.filteredActive.length === 0)) {
            const globalTop = rawByNpc
                .flatMap(rec => rec.activeFacts.filter(x => !x?.isHopExpanded).map(it => ({ rec, it })))
                .sort((a, b) => (Number(b.it?.score) || 0) - (Number(a.it?.score) || 0))
                .slice(0, 2);
            for (const { rec, it } of globalTop) {
                const target = filteredByNpc.find(x => x.rec === rec);
                if (target) target.filteredActive.push(it);
            }
        }
        // 共知一致性同步：某条 factId 已在任意在场角色中保留，若同场其他角色本轮也召回了同一事实，一并归入共知，不拆成误导性的单人私有块
        const survivedFactIds = new Set(filteredByNpc.flatMap(x => x.filteredActive.map(it => it.factId)));
        if (survivedFactIds.size > 0 && filteredByNpc.length >= 2) {
            for (const entry of filteredByNpc) {
                const existing = new Set(entry.filteredActive.map(it => it.factId));
                for (const rawItem of entry.rec.activeFacts) {
                    if (survivedFactIds.has(rawItem.factId) && !existing.has(rawItem.factId)) {
                        entry.filteredActive.push(rawItem);
                        existing.add(rawItem.factId);
                    }
                }
            }
        }

        const factHolders = new Map(); // factId -> { holders: Set<npc>, items: Map<npc, item> }
        for (const { rec, filteredActive } of filteredByNpc) {
            if (Array.isArray(outRecallDetails)) {
                outRecallDetails.push({
                    npcId: rec.npc,
                    activeFacts: filteredActive,
                    historicalFacts: rec.historicalFacts,
                    meta: rec.meta
                });
            }
            for (const item of filteredActive) {
                if (!factHolders.has(item.factId)) {
                    factHolders.set(item.factId, { holders: new Set(), items: new Map() });
                }
                const entry = factHolders.get(item.factId);
                entry.holders.add(rec.npc);
                entry.items.set(rec.npc, item);
            }
        }

        const sharedEntries = [];
        const privateEntriesByNpc = new Map();
        const pushPrivate = (npc, entry) => {
            if (!privateEntriesByNpc.has(npc)) privateEntriesByNpc.set(npc, []);
            privateEntriesByNpc.get(npc).push(entry);
        };

        for (const [factId, { holders, items }] of factHolders) {
            const fact = this.facts.get(factId);
            // 仅将「无失真、无冲突传言、非虚假谣言/未证实推测且可见正文完全一致」的多角色合并为共有事实；
            // 只合并亲历。即使转述与原文完全一致，也要保留听说者和消息来源。
            const shareableGroups = new Map();
            const strictlyPrivate = [];
            for (const npc of holders) {
                const item = items.get(npc);
                const edge = this._evidenceAt(npc, factId, currentMsgId);
                const canShare = !edge?.distortedContent &&
                    !item.conflictRumor &&
                    // A's guess about B is private even when both saw the event.
                    !(item.injectSecondOrder && item.secondOrderAware?.some(a => a.stance)) &&
                    ['ACTOR', 'WITNESS'].includes(item.sourceType);
                if (!canShare) {
                    strictlyPrivate.push({ npc, item, edge });
                    continue;
                }
                const shareKey = JSON.stringify([
                    String(item.effectiveText || '').trim(),
                    Boolean(item.globallyOutdatedButNpcUnaware)
                ]);
                if (!shareableGroups.has(shareKey)) shareableGroups.set(shareKey, []);
                shareableGroups.get(shareKey).push(npc);
            }

            for (const group of shareableGroups.values()) {
                // 组内按焦点角色优先、得分从高到低排序，取最具代表性的样本
                const sortedGroup = [...group].sort((a, b) =>
                    (Number(focusSet.has(b)) - Number(focusSet.has(a))) ||
                    ((items.get(b)?.score || 0) - (items.get(a)?.score || 0))
                );
                const sample = items.get(sortedGroup[0]);
                const chronologicalFact = fact || {
                    id: factId,
                    messageId: sample.messageId,
                    orderIndex: sample.orderIndex ?? 0,
                    timestamp: sample.timestamp
                };
                if (group.length >= 2) {
                    const maxScore = Math.max(...group.map(n => Number(items.get(n)?.score) || 0));
                    const hasFocus = group.some(n => focusSet.has(n));
                    const isCore = group.some(n => Boolean(items.get(n)?.isCore));
                    sharedEntries.push({
                        factId,
                        holders: new Set(group), // 保留 npcs 出现顺序（保证如 甲、丙 共知 顺序稳定）
                        threadLabel: group.every(n => threadHint(items.get(n)) === threadHint(sample)) ? threadHint(sample) : '',
                        sample,
                        fact: chronologicalFact,
                        edge: null,
                        score: maxScore,
                        isCore,
                        hasFocus
                    });
                } else {
                    const npc = group[0];
                    const item = items.get(npc);
                    const edge = this._evidenceAt(npc, factId, currentMsgId) || { learnedAtMsg: item.learnedAtMsg };
                    pushPrivate(npc, {
                        factId,
                        item,
                        fact: chronologicalFact,
                        edge,
                        score: Number(item?.score) || 0,
                        isCore: Boolean(item?.isCore),
                        hasFocus: focusSet.has(npc)
                    });
                }
            }

            for (const { npc, item, edge } of strictlyPrivate) {
                const chronologicalFact = fact || {
                    id: factId,
                    messageId: item.messageId,
                    orderIndex: item.orderIndex ?? 0,
                    timestamp: item.timestamp
                };
                pushPrivate(npc, {
                    factId,
                    item,
                    fact: chronologicalFact,
                    edge: edge || { learnedAtMsg: item.learnedAtMsg },
                    score: Number(item?.score) || 0,
                    isCore: Boolean(item?.isCore),
                    hasFocus: focusSet.has(npc)
                });
            }
        }

        const rawPublicProfileLines = [];
        const rawPrivateSuppByNpc = new Map();
        const sceneCutoff = Number.isFinite(currentMsgId) ? currentMsgId : Infinity;
        const sceneStoryTime = this.calendarAt(sceneCutoff,presetCalendar);
        for (const npc of npcs) {
            const pInfo = this.formatNpcProfileText(npc, { includePrivate: true, maxFloor: sceneCutoff });
            if (pInfo.publicText) rawPublicProfileLines.push({ npc, line: `- ${escapeXmlCloseTags(npc)}：${escapeXmlCloseTags(pInfo.publicText)}`, hasFocus: focusSet.has(npc) });
            const suppItems = [];
            if (pInfo.privateText) {
                suppItems.push({ line: escapeXmlCloseTags(`- [内在固有底细（仅本人可见）] ${pInfo.privateText}`), priority: 1.05 });
            }
            const states = this.roleStateLines(npc, {
                currentMsgId: sceneCutoff, queryText, presentNpcs: observedPresent, currentLocation: options.currentLocation
            });
            for (const line of states) suppItems.push({ line: '- ' + line, priority: 0.74 });
            const npcCmts = this.getProactiveCommitmentsForNpc(npc, {
                autoCommitments:recallOptions?.autoCommitments, commitmentCooldown:recallOptions?.commitmentCooldown,
                currentMsgId: sceneCutoff,
                queryText,
                presentNpcs: observedPresent.includes(npc) ? observedPresent : [npc],
                currentLocation: options.currentLocation || '',
                currentStoryTime: sceneStoryTime
            });
            for (const hit of npcCmts) {
                const reminder = this._commitmentHint(npc,hit,true);
                suppItems.push({line:reminder.line,reminder,commitment:hit.commitment,priority:1.10+Math.min(hit.score,10)*0.04});
            }
            const npcRelPicked = selectSubjectiveRelations(this.getPromptRelationsAtFloor(npc, sceneCutoff), {
                presentNpcs: observedPresent,
                queryText,
                maxCount: 3
            });
            if (npcRelPicked.length) {
                const relSummary = npcRelPicked
                    .map(r => `${r.target}（${[r.stance, r.trust].filter(Boolean).join('/') || '关注'}${r.note ? `：${r.note}` : ''}）`)
                    .join('；');
                suppItems.push({ line: escapeXmlCloseTags(`- [单向主观关系印象（仅本人视角）] ${relSummary}`), priority: 0.95 });
            }
            const npcChapters = selectRelevantNpcChapters(this.npcs.get(npc)?.chapters, {
                queryText,
                currentMsgId: sceneCutoff,
                maxChapters: 1,
                graph: this,
                npcId: npc
            });
            for (const ch of npcChapters) {
                suppItems.push({ line: escapeXmlCloseTags(`- [主观阶段结晶 · ${ch.title}] ${ch.summary}`), priority: 0.72 });
            }
            if (suppItems.length) rawPrivateSuppByNpc.set(npc, suppItems);
        }
        const hasAnySceneProfile = rawPublicProfileLines.length > 0 || rawPrivateSuppByNpc.size > 0;
        const hasNarratorCandidates = this.hasEnabledNarration();
        if (!sharedEntries.length && !privateEntriesByNpc.size && !hasAnySceneProfile && !hasNarratorCandidates) return '';

        const currentStoryTime = this.timeAnchor?.currentLabel || this.timeAnchor?.baseLabel || '';
        const currentFloor = Number.isInteger(this.timeAnchor?.currentFloor) ? this.timeAnchor.currentFloor : null;
        const rOpts = normalizeRecallV2Options(recallOptions ?? this.recallOptions);

        const formatSharedLine = ({ factId, holders, sample, isCore, fact, edge, threadLabel }) => {
            const shortId = sample.shortId || fact?.shortId || factId;
            const timeLabel = formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
            const names = [...holders].join('、');
            const coreMark = isCore ? '⭐ ' : '';
            const line = escapeXmlCloseTags(`- ${coreMark}[${timeLabel} | ${names} 共知${threadLabel} | id=${shortId}] ${sample.effectiveText}`);
            const limited = holders.size < npcs.length || observedPresent.some(id => !holders.has(id)) ||
                fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget;
            return limited ? `<private_memory of="${escapeXmlCloseTags(names)}">\n${line}\n</private_memory>` : line;
        };
        const formatPrivateLine = ({ factId, item, isCore, fact, edge }) => {
            const shortId = item.shortId || fact?.shortId || factId;
            const timeLabel = item.sourceType === 'RUMOR_FALSE' ? '未经核实' :
                formatChronologicalLabel(fact, edge, currentStoryTime, currentFloor, presetCalendar);
            const tomNote = (rOpts.theoryOfMind && item.injectSecondOrder && Array.isArray(item.secondOrderAware) && item.secondOrderAware.length)
                ? `（${item.secondOrderAware.slice(0, 2).map(a => a.label).join('；')}）`
                : '';
            const source = { HEARSAY: '转述', RUMOR_FALSE: '未经证实的传闻', INFERRED: '推测',
                ACTOR: item.conflictRumor && '亲身经历', WITNESS: item.conflictRumor && '亲眼目击' }[item.sourceType];
            const from = ['HEARSAY', 'RUMOR_FALSE'].includes(item.sourceType) && edge?.sourceNpc;
            const attribution = source ? ' | ' + source + (from ? '（来自' + from + '）' : '') : '';
            const rumor = item.conflictRumor;
            const conflict = rumor?.distortedContent
                ? `（另有来自${rumor.sourceNpc || '他人'}的冲突传言：“${rumor.distortedContent}”，未核实）` : '';
            const coreMark = isCore ? '⭐ ' : '';
            return escapeXmlCloseTags(`- ${coreMark}[${timeLabel}${attribution}${threadHint(item)} | id=${shortId}] ${item.effectiveText}${conflict}${tomNote}`);
        };

        const tightBudget = maxPromptChars < 512;
        const timelineHeader = !presetCalendar && this.timeAnchor?.baseLabel && !tightBudget
            ? `[剧情时间轴] 当前时间（今天）：${escapeXmlCloseTags(currentStoryTime)} | 起始锚点：${escapeXmlCloseTags(this.timeAnchor.baseLabel)}（以下记忆均已自动换算今天/昨天/几天前，按发生先后从早到晚排列）`
            : '';
        const footer = (compactRules || tightBudget
            ? [
                `【群像知情锚定】：各人按最后所知接戏。共知只限署名者，<private_memory> 仅属本人。听说非亲见，只凭可见线索猜测，不解释规则。`,
                `</epistemic_long_term_memory>`
            ]
            : [
                `【多角色群像知情边界】：`,
                `1. 仅上方标注的共知事实可由同场知情角色自然呼应；<private_memory> 内事实仅限对应角色本人知晓，其余角色严禁借用。传闻、推测不得说成亲见，缺乏证据时自然保留疑问，勿把楼层或编号当作答案。`,
                `2. 离场者按最后所知接续，回来后只凭自己看到、听到的端倪修正判断。同一件事可以各有说法。让记忆体现在动作与措辞中，不逐条复述或解释规则。`,
                `</epistemic_long_term_memory>`
            ]).join('\n');

        // 预算硬控制（修复 #22）：先按固定头尾扣除框架长度，再在总预算内分配公开档案、共知事实与各角色私有记忆/补充区块
        const baseHeader = [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory scene_npcs="${escapeXmlCloseTags(npcs.join(','))}">`,
            ...(timelineHeader ? [timelineHeader] : [])
        ].join('\n');
        let budget = Math.max(0, maxPromptChars - baseHeader.length - footer.length - 16);

        const PUBLIC_PROFILE_TITLE = '【在场角色固有公开表征（动态演化）】：';
        const publicProfileLines = [];
        const hasFacts = sharedEntries.length > 0 || privateEntriesByNpc.size > 0;
        if (rawPublicProfileLines.length && budget > PUBLIC_PROFILE_TITLE.length + 20) {
            const pubCap = hasFacts || rawPrivateSuppByNpc.size ? Math.floor(budget * 0.25) : budget;
            const orderedPub = [...rawPublicProfileLines].sort((a, b) => Number(b.hasFocus) - Number(a.hasFocus));
            let pubUsed = PUBLIC_PROFILE_TITLE.length + 1;
            for (const item of orderedPub) {
                if (pubUsed + item.line.length + 1 <= pubCap) {
                    publicProfileLines.push(item.line);
                    pubUsed += item.line.length + 1;
                }
            }
            if (publicProfileLines.length) {
                budget = Math.max(0, budget - pubUsed);
            }
        }

        const header = [
            `[HARO CHARACTER KNOWLEDGE]`,
            `<epistemic_long_term_memory scene_npcs="${escapeXmlCloseTags(npcs.join(','))}">`,
            ...(publicProfileLines.length ? [PUBLIC_PROFILE_TITLE, ...publicProfileLines] : []),
            ...(timelineHeader ? [timelineHeader] : [])
        ].join('\n');

        // 阶段 A：共知事实 + 私有事实 + 私有补充区块（内在底细/约定/关系/结晶）全部在同一 budget 池内按优先级竞争
        const SHARED_HEADER = '【同场角色共有事实（按发生先后从早到晚排列）】：';
        const budgetCandidates = [];
        for (const se of sharedEntries) {
            const line = formatSharedLine(se);
            budgetCandidates.push({
                kind: 'shared',
                sectionKey: '__shared__',
                wrapperOverhead: SHARED_HEADER.length + 2,
                line,
                entry: se,
                priority: (se.score || 0) + (se.hasFocus ? 0.16 : 0) + 0.02
            });
        }
        for (const [npc, entries] of privateEntriesByNpc) {
            const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
            const tagClose = `</private_memory>`;
            const wrapperOverhead = tagOpen.length + tagClose.length + 3;
            for (const pe of entries) {
                const line = formatPrivateLine(pe);
                budgetCandidates.push({
                    kind: 'private',
                    sectionKey: npc,
                    npc,
                    wrapperOverhead,
                    line,
                    entry: pe,
                    priority: (pe.score || 0) + (pe.hasFocus ? 0.16 : 0)
                });
            }
        }
        for (const [npc, suppItems] of rawPrivateSuppByNpc) {
            const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
            const tagClose = `</private_memory>`;
            const wrapperOverhead = tagOpen.length + tagClose.length + 3;
            const focusBonus = focusSet.has(npc) ? 0.14 : 0;
            for (let idx = 0; idx < suppItems.length; idx++) {
                const si = suppItems[idx];
                budgetCandidates.push({
                    kind: 'private_supp',
                    sectionKey: npc,
                    npc,
                    wrapperOverhead,
                    line: si.line, reminder:si.reminder, commitment:si.commitment,
                    orderIdx: idx,
                    entry: { score: si.priority, factId: `~supp_${npc}_${idx}` },
                    priority: si.priority + focusBonus
                });
            }
        }

        budgetCandidates.sort((a, b) =>
            (b.priority - a.priority) ||
            ((b.entry.score || 0) - (a.entry.score || 0)) ||
            ((b.entry.fact?.messageId ?? 0) - (a.entry.fact?.messageId ?? 0)) ||
            String(a.entry.factId || '').localeCompare(String(b.entry.factId || ''))
        );

        // 人物底细和约定分值较高；至少先给本轮最相关且能完整放入的一条证据留位。
        const anchor = budgetCandidates.findIndex(c => c.kind !== 'private_supp' &&
            c.wrapperOverhead + c.line.length + 1 <= budget);
        if (anchor > 0) budgetCandidates.unshift(...budgetCandidates.splice(anchor, 1));

        const openedSections = new Set();
        const selectedShared = [];
        const selectedPrivateByNpc = new Map();
        const selectedPrivateSuppByNpc = new Map();
        const selectedSharedSet = new Set();
        const selectedPrivateSet = new Set();
        const pickedCandidates = new Set();

        let remainingReminders = 4;
        const acceptCandidate = (cand, cost) => {
            budget -= cost;
            openedSections.add(cand.sectionKey);
            pickedCandidates.add(cand);
            if (cand.kind === 'shared') {
                selectedShared.push({ ...cand.entry, line: cand.line });
                selectedSharedSet.add(cand.entry);
            } else if (cand.kind === 'private_supp') {
                if (cand.reminder) {
                    remainingReminders--;
                    options.outCommitmentReminders?.push(cand.reminder);
                    options.outFocusLines?.push(focusPromise(cand.reminder, cand.commitment));
                }
                if (!selectedPrivateSuppByNpc.has(cand.npc)) selectedPrivateSuppByNpc.set(cand.npc, []);
                selectedPrivateSuppByNpc.get(cand.npc).push({ orderIdx: cand.orderIdx, line: cand.line });
            } else {
                if (!selectedPrivateByNpc.has(cand.npc)) selectedPrivateByNpc.set(cand.npc, []);
                selectedPrivateByNpc.get(cand.npc).push({ ...cand.entry, line: cand.line });
                selectedPrivateSet.add(cand.entry);
            }
        };

        // 1. 核心记忆最高优先级预选（占用最多 25% 预算，每区块最新 <= 4 条）
        const coreBudgetCap = Math.floor(budget * 0.25);
        let coreUsedChars = 0;
        const coreCountBySection = new Map();
        const coreCandidates = budgetCandidates
            .filter(c => c.kind !== 'private_supp' && c.entry?.isCore)
            .sort((a, b) =>
                ((b.entry.fact?.messageId ?? 0) - (a.entry.fact?.messageId ?? 0)) ||
                ((b.entry.fact?.orderIndex ?? 0) - (a.entry.fact?.orderIndex ?? 0)) ||
                (b.priority - a.priority)
            );
        for (const cand of coreCandidates) {
            const count = coreCountBySection.get(cand.sectionKey) || 0;
            if (count >= 4) continue;
            const extraWrap = openedSections.has(cand.sectionKey) ? 0 : cand.wrapperOverhead;
            const cost = extraWrap + cand.line.length + 1;
            if (cost <= budget && (coreUsedChars + cost <= coreBudgetCap || pickedCandidates.size === 0)) {
                acceptCandidate(cand, cost);
                coreUsedChars += cost;
                coreCountBySection.set(cand.sectionKey, count + 1);
            }
        }

        // 2. 遥远历史两阶段 45% 软上限判定（Pass-1 优先近中期线索，Pass-2 回填剩余预算）
        const hasVisibleFilter = visibleFullFloors instanceof Set && visibleFullFloors.size > 0;
        let latestHiddenFloor = -Infinity;
        if (hasVisibleFilter) {
            for (const e of sharedEntries) {
                const fl = e.fact?.messageId;
                if (!visibleFullFloors.has(fl) && Number.isFinite(fl) && fl > latestHiddenFloor) latestHiddenFloor = fl;
            }
            for (const list of privateEntriesByNpc.values()) {
                for (const e of list) {
                    const fl = e.fact?.messageId;
                    if (!visibleFullFloors.has(fl) && Number.isFinite(fl) && fl > latestHiddenFloor) latestHiddenFloor = fl;
                }
            }
        } else if (Number.isInteger(hiddenFloorCeiling)) {
            latestHiddenFloor = hiddenFloorCeiling;
        }
        const useAncientSoftCap = Number.isFinite(latestHiddenFloor) && latestHiddenFloor >= 35;
        const ancientThreshold = latestHiddenFloor - 30;
        const isAncientNonCore = (cand) => useAncientSoftCap &&
            cand.kind !== 'private_supp' && !cand.entry?.isCore &&
            !cand.entry?.item?.scoreBreakdown?.focusedPath &&
            !cand.entry?.sample?.scoreBreakdown?.focusedPath &&
            Number.isFinite(cand.entry?.fact?.messageId) && cand.entry.fact.messageId < ancientThreshold;
        const ancientCap = useAncientSoftCap ? Math.floor(Math.max(0, budget) * 0.45) : Infinity;
        let ancientUsedChars = 0;
        const deferredAncientCands = [];

        for (const cand of budgetCandidates) {
            if (pickedCandidates.has(cand)) continue;
            if (cand.reminder && !remainingReminders) continue;
            const extraWrap = openedSections.has(cand.sectionKey) ? 0 : cand.wrapperOverhead;
            const cost = extraWrap + cand.line.length + 1;
            if (cost <= budget) {
                if (isAncientNonCore(cand) && ancientUsedChars + cost > ancientCap) {
                    deferredAncientCands.push(cand);
                    continue;
                }
                acceptCandidate(cand, cost);
                if (isAncientNonCore(cand)) ancientUsedChars += cost;
            }
        }

        // Pass 2: 回填被延迟的远期旧记忆
        if (deferredAncientCands.length) {
            for (const cand of deferredAncientCands) {
                const extraWrap = openedSections.has(cand.sectionKey) ? 0 : cand.wrapperOverhead;
                const cost = extraWrap + cand.line.length + 1;
                if (cost <= budget) acceptCandidate(cand, cost);
            }
        }

        // 阶段 B：对最终入选的共知与私有记忆分别按「核心置顶 → 时间从早到晚」排版输出
        const compareSceneEntries = (a, b) => (Number(Boolean(b.isCore)) - Number(Boolean(a.isCore))) || compareFactsChronologically(a, b);
        const bodyParts = [];
        const emittedTracker = outInjectedByNpc instanceof Map ? new Map() : null;
        const recordEmitted = (npcId, item) => {
            if (!emittedTracker || !npcId || !item?.factId) return;
            if (!emittedTracker.has(npcId)) emittedTracker.set(npcId, new Map());
            const m = emittedTracker.get(npcId);
            if (!m.has(item.factId)) {
                m.set(item.factId, { factId: item.factId, entities: item.entities, rareTerms: item.rareTerms });
            }
        };

        if (selectedShared.length) {
            selectedShared.sort(compareSceneEntries);
            bodyParts.push([SHARED_HEADER, ...selectedShared.map(s => s.line)].join('\n'));
            if (options.outFocusLines) for (const se of selectedShared) {
                const line = se.line.startsWith('<private_memory ') ? se.line.slice(se.line.indexOf('\n') + 1, se.line.lastIndexOf('\n')) : se.line;
                options.outFocusLines.push(focusFact(this, line, [...se.holders], se.sample, se.threadLabel));
            }
            if (emittedTracker) {
                for (const se of selectedShared) {
                    const holderItems = factHolders.get(se.factId)?.items;
                    for (const h of se.holders) recordEmitted(h, holderItems?.get(h) || se.sample);
                }
            }
        }

        const npcRenderOrder = [
            ...npcs.filter(n => focusSet.has(n)),
            ...npcs.filter(n => !focusSet.has(n))
        ];
        for (const npc of npcRenderOrder) {
            const picked = selectedPrivateByNpc.get(npc) || [];
            const pickedSupp = (selectedPrivateSuppByNpc.get(npc) || []).sort((a, b) => a.orderIdx - b.orderIdx);
            if (!picked.length && !pickedSupp.length) continue;
            picked.sort(compareSceneEntries);
            const tagOpen = `<private_memory of="${escapeXmlCloseTags(npc)}">`;
            const tagClose = `</private_memory>`;
            const lines = [
                ...pickedSupp.map(s => s.line),
                ...picked.map(p => p.line)
            ];
            bodyParts.push(`${tagOpen}\n${lines.join('\n')}\n${tagClose}`);
            if (options.outFocusLines) for (const p of picked) {
                options.outFocusLines.push(focusFact(this, p.line, [npc], p.item, threadHint(p.item)));
            }
            if (emittedTracker) {
                for (const p of picked) recordEmitted(npc, p.item);
            }
        }

        if (emittedTracker) {
            for (const [npcId, mapByFact] of emittedTracker) {
                outInjectedByNpc.set(npcId, Array.from(mapByFact.values()));
            }
        }

        if (Array.isArray(outSceneMerged)) {
            for (const se of sharedEntries) {
                const holderList = [...se.holders];
                outSceneMerged.push({
                    ...se.sample,
                    npcId: holderList[0] || '',
                    sharedNpcs: holderList,
                    score: se.score,
                    emitted: selectedSharedSet.has(se)
                });
            }
            for (const [npc, entries] of privateEntriesByNpc) {
                for (const pe of entries) {
                    outSceneMerged.push({
                        ...pe.item,
                        npcId: npc,
                        sharedNpcs: [],
                        score: pe.score,
                        emitted: selectedPrivateSet.has(pe)
                    });
                }
            }
            outSceneMerged.sort((a, b) => (Number(b.emitted) - Number(a.emitted)) || ((b.score || 0) - (a.score || 0)));
        }

        const occupied = [header, ...bodyParts, footer].filter(Boolean).join('\n').length;
        const narratorBlock = this.buildNarratorBlock(safeQueryText, currentMsgId ?? Infinity, Math.min(budget, maxPromptChars - occupied - 1), { presetCalendar, visibleFullFloors });
        if (narratorBlock) bodyParts.push(narratorBlock);

        if (!bodyParts.length && !publicProfileLines.length) return '';
        const prompt = [header, ...bodyParts, footer].filter(Boolean).join('\n');
        if (!prompt.includes('<private_memory of=')) return prompt;
        const sharedOnly = npcs.filter(id => !selectedPrivateByNpc.get(id)?.length &&
            !selectedPrivateSuppByNpc.get(id)?.length && !selectedShared.some(entry =>
                entry.line.startsWith('<private_memory ') && entry.holders.has(id)));
        if (!sharedOnly.length) return prompt;
        const names = sharedOnly.join('、');
        return addMemoryReminder(prompt, '【视角提醒】' + names + '只能使用自己的亲历和署名共知，其他人的私有记忆对' +
            names + '不可见。可以根据本人可感知的迹象试探，别猜中未公开的细节。', maxPromptChars);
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

    bindLegacyEmbeddingSpace(spaceId, expectedDim, staged = null) {
        if (!spaceId || !Number.isInteger(expectedDim) || expectedDim < 1) return 0;
        const updates = staged || new Map();
        for (const fact of this.facts.values()) {
            if (!fact.embeddingSpace && validEmbedding(fact.embedding,expectedDim)) {
                updates.set(fact,{embeddingSpace:spaceId});
            }
        }
        return staged ? updates.size : this.commitEmbeddingUpdates(updates);
    }

    serialize({ binaryEmbeddings = false, includeEmbeddings = true, vectorUpdates } = {}) {
        const exportVec = vec => (!includeEmbeddings || !vec ? null : (binaryEmbeddings ? vec : Array.from(vec)));
        const serializeFact = (v) => {
            if (vectorUpdates?.has(v)) v = {...v,...vectorUpdates.get(v)};
            const { _termsCache, embedding, embeddingSpace, ...rest } = v;
            if (!includeEmbeddings) return rest;
            return {
                ...rest,
                ...(embeddingSpace !== undefined && { embeddingSpace }),
                embedding: exportVec(embedding)
            };
        };
        const serializeEdge = (e) => {
            if (vectorUpdates?.has(e)) e = {...e,...vectorUpdates.get(e)};
            const { _termsCache, distortedEmbedding, distortedEmbeddingSpace, ...rest } = cloneEvidence(e);
            if (!includeEmbeddings) return rest;
            return {
                ...rest,
                ...(distortedEmbeddingSpace !== undefined && { distortedEmbeddingSpace }),
                ...(distortedEmbedding && { distortedEmbedding: exportVec(distortedEmbedding) })
            };
        };
        return {
            ...(this.beliefObservations.length && { beliefObservations: copyBeliefs(this.beliefObservations) }),
            roleSchema: 1, factSeq: this.factSeq,
            ...serializePersonas(this),
            ...(this.followupImport && { followupImport:{...this.followupImport} }),
            ...(this.excludedNpcs.size ? {excludedNpcs:[...this.excludedNpcs.values()].map(n=>({...n,aliases:[...n.aliases]}))} : {}),
            ...(this.archivedNpcs.size ? { archivedNpcs: Array.from(this.archivedNpcs) } : {}),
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
            // Persist even an empty set so cleared receipts cannot be reseeded from old logs.
            verifiedRecalls: Array.from(this.verifiedRecalls.values(), ({id, floor, holders}) => ({
                id, floor, holders: holders.map(([npc, ids]) => [npc, [...ids]])
            })),
            ...(this.judgeFeedback.size && {judgeFeedback:Array.from(this.judgeFeedback, ([key, state]) =>
                [key, {marks:{...state.marks}, missedKeys:[...(state.missedKeys||[])], ...readContribution(state)}])}),
            ...(this.recallLog.size ? {
                recallLog: Array.from(this.recallLog.entries()).map(([floor, npcMap]) => [
                    floor,
                    Array.from(npcMap.entries()).map(([nid, set]) => [nid, Array.from(set)])
                ])
            } : {}),
            ...(this.timeAnchor ? { timeAnchor: { ...this.timeAnchor } } : {}),
            ...(this.roleStates.length && { roleStates: this.roleStates.map(row => ({ ...row })) }),
            ...(this.commitments.size ? { commitments: Array.from(this.commitments.entries()) } : {}),
            swipeBranches: Array.from(this.swipeBranches.entries()).map(([floor, branchMap]) => [
                floor,
                Array.from(branchMap.entries()).map(([swipeId, snap]) => [
                    swipeId,
                    {
                        events: snap.events,
                        ...(snap.relationStamp && {relationStamp:snap.relationStamp}),
                        facts: snap.facts.map(([fid, f]) => [fid, serializeFact(f)]),
                        edges: snap.edges.map(([nid, fid, e]) => [nid, fid, serializeEdge(e)]),
                        ...(snap.personaEdges?.length && { personaEdges: snap.personaEdges.map(([id, fid, edge]) =>
                            [id, fid, cloneEvidence(edge)]) }),
                        ...(snap.rumors?.length && { rumors: snap.rumors }),
                        presence: snap.presence ? Array.from(snap.presence) : null,
                        ...(snap.beliefObservations?.length && { beliefObservations: copyBeliefs(snap.beliefObservations) }),
                        covered: snap.covered,
                        ...(Array.isArray(snap.coveredPairs) ? { coveredPairs: snap.coveredPairs } : {}),
                        ...(snap.profileEdits?.length && {profileEdits:snap.profileEdits}),
                        ...receiptSnapshot(snap,floor), ...feedbackSnapshot(snap.contributions,floor),
                        ...(Array.isArray(snap.recallLog) && snap.recallLog.length ? { recallLog: snap.recallLog } : {}),
                        ...(Array.isArray(snap.profileOps) && snap.profileOps.length ? { profileOps: snap.profileOps } : {}),
                        ...(Array.isArray(snap.relationOps) && snap.relationOps.length ? { relationOps: snap.relationOps } : {}),
                        ...(snap.roleStates?.length && {roleStates: snap.roleStates.map(row => ({ ...row }))}),
                        ...(snap.commitmentReminders?.length && {commitmentReminders:snap.commitmentReminders}),
                        ...(Array.isArray(snap.commitmentsCreated) && snap.commitmentsCreated.length ? { commitmentsCreated: snap.commitmentsCreated } : {}),
                        ...(Array.isArray(snap.commitmentsResolved) && snap.commitmentsResolved.length ? { commitmentsResolved: snap.commitmentsResolved } : {})
                    }
                ])
            ])
        };
    }

    deserialize(data) {
        if (!data) return;
        const receipt = data.followupImport;
        this.followupImport = receipt && /^\d+:[0-9a-f]+$/.test(receipt.scope) &&
            [receipt.total, receipt.applied, receipt.duplicates].every(n => Number.isSafeInteger(n) && n >= 0) &&
            receipt.total >= receipt.applied + receipt.duplicates
            ? {scope:receipt.scope, total:receipt.total, applied:receipt.applied, duplicates:receipt.duplicates} : null;
        this.excludedNpcs = new Map();
        const cloneRelations = (rels) => {
            if (!rels || typeof rels !== 'object') return undefined;
            const out = createNullDict();
            for (const [target, rel] of Object.entries(rels)) {
                if (!rel || typeof rel !== 'object') continue;
                const normalized = readRelation(rel);
                if (normalized) out[target] = normalized;
            }
            return out;
        };
        this.npcs = new Map((data.npcs || []).map(([k, v]) => [
            k,
            v && typeof v === 'object'
                ? {
                    ...v,
                    ...(v.archived ? { archived: true } : {}),
                    ...(Array.isArray(v.aliases) ? { aliases: [...v.aliases] } : {}),
                    ...(Array.isArray(v.abilities) ? { abilities: [...v.abilities] } : {}),
                    ...(v.profile ? { profile: cloneNpcProfile(v.profile) } : {}),
                    ...(v.relations ? { relations: cloneRelations(v.relations) } : {}),
                    ...(Array.isArray(v.chapters) ? {
                        chapters: v.chapters.map(ch => ({
                            ...ch,
                            floorRange: Array.isArray(ch?.floorRange) ? [...ch.floorRange] : [0, 0],
                            storyTimeRange: Array.isArray(ch?.storyTimeRange) ? [...ch.storyTimeRange] : [],
                            factIds: Array.isArray(ch?.factIds) ? [...ch.factIds] : []
                        }))
                    } : {})
                }
                : v
        ]));
        this.archivedNpcs = new Set();
        for (const rawId of Array.isArray(data.archivedNpcs) ? data.archivedNpcs : []) {
            const resolved = this.resolveNpcId(rawId);
            if (typeof resolved === 'string' && resolved.trim()) this.archivedNpcs.add(resolved);
        }
        for (const [npcId, npc] of this.npcs) {
            if (npc?.archived) this.archivedNpcs.add(npcId);
        }
        for (const npcId of this.archivedNpcs) {
            const npc = this.npcs.get(npcId);
            if (npc) npc.archived = true;
        }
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
                    isCore: Boolean(v.isCore || v.core),
                    ...narratorFields(v),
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
        const restoreEdge = original => {
            const edge = cloneEvidence(original);
            if (edge.distortedEmbedding) edge.distortedEmbedding = new Float32Array(edge.distortedEmbedding);
            return edge;
        };
        this.knowledgeEdges = new Map((data.knowledgeEdges || []).map(([npcId, arr]) => [
            npcId,
            new Map(arr.map(([fid, e]) => [fid, restoreEdge(e)]))
        ]));
        this.personas = new Map();
        this.personaFloors = new Map();
        this.activePersonaId = null;
        this._personaCache = null;
        this._personaMigrationVersion = null;
        this._checkLegacyRoles=!data.roleSchema;
        mergePersonas(this, data);
        this.messagePresence = new Map((data.messagePresence || []).map(([msgId, arr]) => [
            Number(msgId),
            new Set(arr)
        ]));
        this.coveredFloors = new Map(data.coveredFloors || []);
        this.verifiedRecalls = new Map();
        this.judgeFeedback = new Map();
        if (Array.isArray(data.judgeFeedback)) {
            for (const row of data.judgeFeedback) {
                if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[1]?.marks ||
                    !Array.isArray(row[1].missedKeys)) continue;
                const [key, saved] = row;
                const marks = Object.create(null);
                for (const [id, mark] of Object.entries(saved.marks)) {
                    if (mark === 'noise' || mark === 'hit') marks[id] = mark;
                }
                this.judgeFeedback.set(key, {...readContribution(saved),marks, missedKeys:new Set(saved.missedKeys.filter(k => typeof k === 'string'))});
            }
        }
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
        this.roleStates = readRoleStates(data.roleStates).filter(row => this.npcs.has(row.npcId));
        this.commitments = new Map();
        for (const [id,raw] of (Array.isArray(data.commitments) ? data.commitments : [])) {
            const c = normalizeCommitment({...raw,id});
            if (c) this.commitments.set(id,c);
        }
        this.swipeBranches = new Map((data.swipeBranches || []).map(([floor, branches]) => [
            Number(floor),
            new Map((branches || []).map(([swipeId, snap]) => [
                String(swipeId),
                {
                    events: snap.events || [],
                    ...(typeof snap.relationStamp === 'string' && {relationStamp:snap.relationStamp}),
                    facts: (snap.facts || []).map(([fid, f]) => [
                        fid,
                        { ...f, isCore: Boolean(f.isCore || f.core), ...narratorFields(f), embedding: f.embedding ? new Float32Array(f.embedding) : null }
                    ]),
                    edges: (snap.edges || []).map(([nid, fid, e]) => [nid, fid, restoreEdge(e)]),
                    ...(Array.isArray(snap.personaEdges) && { personaEdges: snap.personaEdges.filter(Array.isArray)
                        .map(([id, fid, edge]) => [id, fid, readPersonaEdge(fid, edge)])
                        .filter(([id, , edge]) => this.personas.has(id) && edge) }),
                    ...(Array.isArray(snap.rumors) && { rumors: snap.rumors.filter(row =>
                        Array.isArray(row) && row[2]?.learnedAtMsg === Number(floor)) }),
                    ...(snap.beliefObservations?.length && { beliefObservations: copyBeliefs(snap.beliefObservations) }),
                    presence: snap.presence ? new Set(snap.presence) : null,
                    covered: snap.covered,
                    ...(Array.isArray(snap.coveredPairs)
                        ? { coveredPairs: snap.coveredPairs.map(([pIdx, pStamp]) => [Number(pIdx), pStamp]) }
                        : {}),
                    ...(Array.isArray(snap.profileEdits) && {profileEdits:snap.profileEdits.filter(r=>Array.isArray(r)&&r[1]?.floor===Number(floor))}),
                    ...receiptSnapshot(snap,Number(floor)), ...feedbackSnapshot(snap.contributions,Number(floor)),
                    ...(Array.isArray(snap.recallLog) && snap.recallLog.length
                        ? { recallLog: snap.recallLog.map(([nid, ids]) => [nid, Array.isArray(ids) ? [...ids] : []]) }
                        : {}),
                    ...(Array.isArray(snap.profileOps) && snap.profileOps.length
                        ? { profileOps: snap.profileOps.map(([nid, op]) => [nid, { ...op, prev: { ...(op?.prev || {}) }, next: { ...(op?.next || {}) } }]) }
                        : {}),
                    ...(Array.isArray(snap.relationOps) && snap.relationOps.length
                        ? { relationOps: snap.relationOps.map(([nid, target, op]) => [nid, target, { ...op, ...(op?.next && { next: { ...op.next } }) }]) }
                        : {}),
                    ...(Array.isArray(snap.roleStates) && {roleStates: readRoleStates(snap.roleStates).filter(r => r.floor === Number(floor))}),
                    ...(snap.commitmentReminders?.length && {commitmentReminders:snap.commitmentReminders.map(r=>({...r}))}),
                    ...(Array.isArray(snap.commitmentsCreated) && snap.commitmentsCreated.length
                        ? { commitmentsCreated: snap.commitmentsCreated.map(c => ({ ...c, knowers: [...(c?.knowers || [])], withNpcs: [...(c?.withNpcs || [])], triggerItems: [...(c?.triggerItems || [])] })) }
                        : {}),
                    ...(Array.isArray(snap.commitmentsResolved) && snap.commitmentsResolved.length
                        ? { commitmentsResolved: snap.commitmentsResolved.map(r => ({ ...(r || {}) })) }
                        : {})
                }
            ]))
        ]));
        this.beliefObservations = copyBeliefs(data.beliefObservations);
        for (const record of Array.isArray(data.excludedNpcs) ? data.excludedNpcs : []) this.excludeNpcRecord(record);
        this.factsByStateKey=new Map();
        for (const f of this.facts.values()) if (f.state) this._indexFactState(f);
        recordVerifiedRecalls(this, data.verifiedRecalls);
        this.graphVersion++;
        this._episodeCache?.clear?.();
        this.recomputeCurrentStoryTime();
    }
}
