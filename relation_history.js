// A relationship has one owner and one target. Each revision records only
// fields supplied by that change, never the inherited state of other floors.
import {
    appendUsageEntry,
    computeAddressUsage,
    mergeUsageLogs,
    normalizeUsageLog,
    rebaseUsageLog,
    removeTermFromUsageLog
} from './address_usage.js';

export const RELATION_POLARITIES = Object.freeze([
    'intimate',
    'positive',
    'reverent',
    'neutral',
    'ambivalent',
    'estranged',
    'tense',
    'fearful',
    'hostile'
]);
export const RELATION_POLARITY_META = Object.freeze({
    intimate:   Object.freeze({ label: '爱慕亲密', short: '爱慕', weight: 0.90, highPriority: true }),
    positive:   Object.freeze({ label: '信赖友善', short: '友善', weight: 0.70, highPriority: false }),
    reverent:   Object.freeze({ label: '敬重感恩', short: '敬重', weight: 0.75, highPriority: false }),
    neutral:    Object.freeze({ label: '中立平淡', short: '中立', weight: 0.45, highPriority: false }),
    ambivalent: Object.freeze({ label: '爱恨纠葛', short: '纠葛', weight: 0.92, highPriority: true }),
    estranged:  Object.freeze({ label: '冷淡疏离', short: '疏离', weight: 0.78, highPriority: false }),
    tense:      Object.freeze({ label: '戒备紧张', short: '紧张', weight: 0.85, highPriority: true }),
    fearful:    Object.freeze({ label: '畏惧受制', short: '畏惧', weight: 0.88, highPriority: true }),
    hostile:    Object.freeze({ label: '敌对仇恨', short: '敌对', weight: 1.00, highPriority: true })
});
const POLARITY_SET = new Set(RELATION_POLARITIES);
const POLARITY_ALIAS_MAP = new Map(Object.entries({
    // intimate
    '爱慕亲密': 'intimate', '爱慕': 'intimate', '亲密': 'intimate', '恋慕': 'intimate', '深爱': 'intimate', '暧昧': 'intimate', '倾心': 'intimate',
    romantic: 'intimate', love: 'intimate', affectionate: 'intimate', crush: 'intimate', fond: 'intimate',
    // positive
    '信赖友善': 'positive', '亲近正念': 'positive', '友善': 'positive', '信赖': 'positive', '亲近': 'positive', '友好': 'positive', '信任': 'positive',
    friendly: 'positive', warm: 'positive', trusting: 'positive', ally: 'positive',
    // reverent
    '敬重感恩': 'reverent', '敬重': 'reverent', '感恩': 'reverent', '崇拜': 'reverent', '仰慕': 'reverent', '尊敬': 'reverent', '效忠': 'reverent',
    respectful: 'reverent', respect: 'reverent', grateful: 'reverent', devoted: 'reverent', loyal: 'reverent', admiring: 'reverent',
    // neutral
    '中立平淡': 'neutral', '中立': 'neutral', '平淡': 'neutral', '普通': 'neutral', '淡然': 'neutral',
    // ambivalent
    '爱恨纠葛': 'ambivalent', '纠葛': 'ambivalent', '复杂': 'ambivalent', '矛盾': 'ambivalent', '复杂矛盾': 'ambivalent', '又爱又恨': 'ambivalent', '执念': 'ambivalent',
    conflicted: 'ambivalent', complicated: 'ambivalent', mixed: 'ambivalent', obsessive: 'ambivalent', guilty: 'ambivalent', 'love-hate': 'ambivalent',
    // estranged
    '冷淡疏离': 'estranged', '疏离': 'estranged', '冷淡': 'estranged', '冷漠': 'estranged', '疏远': 'estranged', '失望': 'estranged', '寒心': 'estranged',
    cold: 'estranged', distant: 'estranged', alienated: 'estranged', indifferent: 'estranged', detached: 'estranged',
    // tense
    '戒备紧张': 'tense', '复杂紧张': 'tense', '紧张': 'tense', '戒备': 'tense', '警惕': 'tense', '防备': 'tense', '怀疑': 'tense', '敌对竞争': 'tense',
    wary: 'tense', suspicious: 'tense', guarded: 'tense', rival: 'tense', competitive: 'tense',
    // fearful
    '畏惧受制': 'fearful', '畏惧': 'fearful', '恐惧': 'fearful', '受制': 'fearful', '害怕': 'fearful', '屈服': 'fearful',
    afraid: 'fearful', scared: 'fearful', intimidated: 'fearful', terrified: 'fearful', submissive: 'fearful',
    // hostile
    '敌对仇恨': 'hostile', '敌对冲突': 'hostile', '敌对': 'hostile', '仇恨': 'hostile', '敌视': 'hostile', '厌恶': 'hostile',
    enemy: 'hostile', hatred: 'hostile', antagonistic: 'hostile', nemesis: 'hostile', hateful: 'hostile'
}));
const fields = ['kind', 'stance', 'polarity', 'trust', 'addressAs', 'note', 'evidenceFactId', 'keyFactIds'];
const validFloor = n => Number.isInteger(n) && n >= 0;
const manual = rev => rev.source === 'manual';
const sourceName = src => src === 'manual' ? 'manual' : src === 'lorebook' ? 'lorebook' : 'story';
const sourceRank = rev => rev.source === 'manual' ? 2 : rev.source === 'lorebook' ? 0 : 1;
const order = (a, b) => a.floor - b.floor || sourceRank(a) - sourceRank(b);
const blank = () => ({ kind: '', stance: '', polarity: '', trust: '', addressAs: '', note: '', evidenceFactId: null, keyFactIds: [] });
const meaningful = v => Boolean(v?.kind || v?.stance || v?.trust || v?.addressAs || v?.note);
const filled = obj => Object.keys(obj).length > 0;
const stored = raw => raw && typeof raw === 'object' && !Array.isArray(raw);
const ADDRESS_PRONOUN_RE = /^(?:你|您|他|她|它|对方|你们|他们|她们|这人|那人|某人|别人|那位|这位)$/u;

const HOSTILE_RE = /敌视|仇敌|宿敌|死敌|死对头|弑亲仇人|旧主叛徒|仇恨|怨恨|怨毒|憎恨|杀意|决裂|绝交|断交|背叛|痛恨|厌恶|讨厌|反感|恨意|仇人|仇怨|敌对|恨不得|不共戴天|\b(?:hostile|enemy|hatred|nemesis|hateful)\b/iu;
const AMBIVALENT_RE = /爱恨|纠葛|纠缠|口硬心软|又爱又恨|愧疚|亏欠|占有欲?|偏执|执念|单向执念|吃醋|醋意|嫉妒|替身|复杂矛盾|既.{1,6}又|矛盾|难舍难分|拉扯|欢喜冤家|\b(?:ambivalent|conflicted|complicated|obsessive|love-hate)\b/iu;
const FEARFUL_RE = /畏惧|惧怕|恐惧|害怕|战战兢兢|胆寒|发怵|受制|挟制|控制|威胁|强迫|软禁|囚禁|羞辱|屈服|讨饶|猎人与猎物|看守与囚徒|监视与被监视|\b(?:fearful|afraid|scared|intimidated|terrified|submissive)\b/iu;
const TENSE_RE = /警惕|提防|戒备|防备|怀疑|猜忌|多疑|忌惮|疑虑|情敌|竞争对手|竞争|对手|政敌|互相利用|债主债务人|试探|警觉|不再信任|不信任|偏低|很低|极低|较低|完全丧失|荡然无存|\b(?:tense|wary|suspicious|rival|guarded)\b/iu;
const ESTRANGED_RE = /冷淡|疏远|疏离|冷漠|失望|寒心|轻蔑|鄙夷|不屑|嫌弃|嘲讽|敷衍|形同陌路|渐行渐远|淡漠|绝情|不耐|前任|旧爱|\b(?:estranged|cold|distant|alienated|indifferent)\b/iu;
const INTIMATE_RE = /恋人|道侣|夫妻|未婚[夫妻]|契约伴侣|暗恋|单恋|暧昧对象|暧昧|白月光|喜欢|爱慕|爱上|深爱|倾心|动心|心动|迷恋|痴迷|宠溺|纵容|偏爱|依恋|温柔|心疼|怜惜|好感|亲密|挚爱|\b(?:intimate|romantic|love|affectionate|crush)\b/iu;
const REVERENT_RE = /敬重|尊敬|敬佩|崇拜|仰慕|敬畏|感激|感谢|感恩|报恩|救命恩人|恩人|救命|效忠|追随|仰仗|师尊|师父|恩师|庇护者|\b(?:reverent|respectful|grateful|devoted|loyal|admiring)\b/iu;
const POSITIVE_RE = /信任|信赖|信得过|信服|亲近|挚友|好友|闺蜜|密友|盟友|同盟|伙伴|搭档|战友|队友|合伙人|欣赏|尊重|依赖|友善|友好|关心|牵挂|护短|庇护|亲人|青梅竹马|发小|养父母|监护人|义兄妹|师徒|很高|极高|较高|偏高|\b(?:positive|ally|friend|trust|friendly|warm)\b/iu;

const STRANGER_KIND_RE = /^(?:素昧平生|陌生人|一面之缘)$/u;
const ROMANCE_EARLY_RE = /^(?:暗恋|单恋|暧昧|暧昧对象)$/u;
const ROMANCE_COMMITTED_RE = /^(?:恋人|夫妻|未婚夫妻|未婚妻|未婚夫|道侣|契约伴侣)$/u;
const ROMANCE_ENDED_RE = /^(?:前任|旧爱)$/u;
const ALLIANCE_KIND_RE = /^(?:盟友|同盟|挚友|好友|闺蜜|密友|伙伴|搭档|战友|队友)$/u;
const HOSTILE_KIND_RE = /^(?:仇敌|宿敌|死敌|死对头|弑亲仇人|旧主叛徒|敌人)$/u;

function splitKinds(raw) {
    return String(raw || '').split(/[·\/、，,；;]+/u).map(s => s.trim()).filter(Boolean);
}

function kindsConflict(prevTag, nextTag) {
    if (STRANGER_KIND_RE.test(prevTag)) return true;
    if (ROMANCE_EARLY_RE.test(prevTag) && (ROMANCE_COMMITTED_RE.test(nextTag) || ROMANCE_ENDED_RE.test(nextTag))) return true;
    if (ROMANCE_COMMITTED_RE.test(prevTag) && (ROMANCE_ENDED_RE.test(nextTag) || HOSTILE_KIND_RE.test(nextTag) || (prevTag.startsWith('未婚') && /^(?:夫妻|道侣)$/u.test(nextTag)))) return true;
    if (ALLIANCE_KIND_RE.test(prevTag) && HOSTILE_KIND_RE.test(nextTag)) return true;
    if (HOSTILE_KIND_RE.test(prevTag) && ALLIANCE_KIND_RE.test(nextTag)) return true;
    return false;
}

export function mergeRelationKind(prevKind, nextKind) {
    const prevTags = splitKinds(prevKind);
    const nextTags = splitKinds(nextKind);
    if (!nextTags.length) return String(prevKind || '').trim();
    if (!prevTags.length) return nextTags.slice(0, 3).join('·').slice(0, 32);
    const out = [...prevTags];
    for (const tag of nextTags) {
        if (out.some(t => t === tag || t.includes(tag))) continue;
        // Replace conflicting or subsumed shorter tags while keeping orthogonal layers (e.g. 同窗 + 暗恋 -> 同窗·暗恋)
        for (let i = out.length - 1; i >= 0; i--) {
            if (kindsConflict(out[i], tag) || (tag.includes(out[i]) && tag.length > out[i].length)) {
                out.splice(i, 1);
            }
        }
        out.push(tag);
    }
    const capped = out.slice(-3);
    let joined = capped.join('·');
    while (joined.length > 32 && capped.length > 1) {
        capped.shift();
        joined = capped.join('·');
    }
    return joined.slice(0, 32);
}

export function normalizeRelationPolarity(raw) {
    if (typeof raw !== 'string') return '';
    const v = raw.trim().toLowerCase();
    if (!v) return '';
    if (POLARITY_SET.has(v)) return v;
    return POLARITY_ALIAS_MAP.get(v) || '';
}

export function relationPolarityLabel(pol, { short = false } = {}) {
    const meta = RELATION_POLARITY_META[normalizeRelationPolarity(pol)];
    if (!meta) return '';
    return short ? meta.short : meta.label;
}

function classifyPolarityText(text) {
    if (!text) return '';
    if (HOSTILE_RE.test(text)) return 'hostile';
    if (AMBIVALENT_RE.test(text)) return 'ambivalent';
    if (FEARFUL_RE.test(text)) return 'fearful';
    if (TENSE_RE.test(text)) return 'tense';
    if (ESTRANGED_RE.test(text)) return 'estranged';
    if (INTIMATE_RE.test(text)) return 'intimate';
    if (REVERENT_RE.test(text)) return 'reverent';
    if (POSITIVE_RE.test(text)) return 'positive';
    return '';
}

export function inferRelationPolarity({ kind = '', stance = '', trust = '', polarity = '' } = {}) {
    const explicit = normalizeRelationPolarity(polarity);
    if (explicit) return explicit;
    const stanceText = typeof stance === 'string' ? stance.trim() : '';
    const kindText = typeof kind === 'string' ? kind.trim() : '';
    const trustText = typeof trust === 'string' ? trust.trim() : '';
    if (!stanceText && !kindText && !trustText) return '';
    // Prioritize current subjective stance over static social role kind, then fall back to kind and trust.
    return classifyPolarityText(stanceText)
        || classifyPolarityText(kindText)
        || classifyPolarityText(trustText)
        || 'neutral';
}

function cleanFactIdList(raw) {
    if (!Array.isArray(raw)) return null;
    const out = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const id = item.trim().slice(0, 256);
        if (id && !out.includes(id)) out.push(id);
        if (out.length >= 5) break;
    }
    return out;
}

function sameValue(a, b) {
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((v, i) => v === b[i]);
    }
    return false;
}

// Separate attestations on the same floor can belong to different backfill
// sources. A retraction must remove only the change grounded in that source.
function proof(row) {
    if (!row || manual(row)) return {};
    if (row.source === 'lorebook') {
        return {
            ...(typeof row.stageId === 'string' && row.stageId && { stageId: row.stageId }),
            ...(Number.isInteger(row.stageOrder) && row.stageOrder > 0 && { stageOrder: row.stageOrder })
        };
    }
    const {evidence,originEvent} = row;
    return {
        ...(typeof evidence === 'string' && evidence && evidence.length <= 240 && {evidence}),
        ...(typeof originEvent === 'string' && originEvent && {originEvent})
    };
}

function sameSource(a,b) {
    return !order(a,b) && a.originEvent === b.originEvent && a.evidence === b.evidence &&
        a.stageId === b.stageId && a.stageOrder === b.stageOrder &&
        (!a.evidence || a.next?.evidenceFactId === b.next?.evidenceFactId);
}

function cleanAddressTerm(v) {
    if (typeof v !== 'string') return '';
    const stripped = v.replace(/^[\s“”「」『』"'《》<>]+|[\s“”「」『』"'《》<>]+$/gu, '').replace(/\s+/g, ' ').trim();
    if (!stripped || stripped.length > 16 || /[<>\r\n。！？；;?!]/u.test(stripped) || ADDRESS_PRONOUN_RE.test(stripped)) return '';
    return stripped;
}

function clean(raw, acceptBlank = true) {
    const out = {};
    for (const k of fields) {
        const v = raw?.[k];
        if (k === 'keyFactIds') {
            if (v === null) {
                if (acceptBlank) out.keyFactIds = [];
                continue;
            }
            const list = cleanFactIdList(v);
            if (list && (list.length || acceptBlank)) out.keyFactIds = list;
            continue;
        }
        if (k === 'polarity') {
            if (v === null) {
                if (acceptBlank) out.polarity = '';
                continue;
            }
            if (typeof v !== 'string') continue;
            const norm = normalizeRelationPolarity(v);
            if (norm || (v.trim() === '' && acceptBlank)) out.polarity = norm;
            continue;
        }
        if (k === 'addressAs') {
            if (v === null) {
                if (acceptBlank) out.addressAs = '';
                continue;
            }
            if (typeof v !== 'string') continue;
            const trimmed = v.replace(/^[\s“”「」『』"'《》<>]+|[\s“”「」『』"'《》<>]+$/gu, '').replace(/\s+/g, ' ').trim();
            if (!trimmed) {
                if (acceptBlank) out.addressAs = '';
                continue;
            }
            const stripped = cleanAddressTerm(trimmed);
            if (!stripped) continue;
            out.addressAs = stripped;
            continue;
        }
        if (v === null) out[k] = k === 'evidenceFactId' ? null : '';
        if (typeof v !== 'string') continue;
        const limit = k === 'note' ? 140 : k === 'evidenceFactId' ? 256 : k === 'kind' ? 32 : 48;
        const text = v.replace(/\s+/g, ' ').trim().slice(0, limit);
        if (text || acceptBlank) out[k] = text || (k === 'evidenceFactId' ? null : '');
    }
    return out;
}

function changes(prev, next) {
    const patch = {};
    const base = prev || blank();
    for (const k of fields) if (next[k] !== undefined && !sameValue(next[k], base[k])) patch[k] = next[k];
    return patch;
}

function mergeFactIds(prevList, nextList) {
    const merged = [];
    for (const id of [...(Array.isArray(prevList) ? prevList : []), ...(Array.isArray(nextList) ? nextList : [])]) {
        if (typeof id === 'string' && id && !merged.includes(id)) merged.push(id);
    }
    return merged.slice(-5);
}

function replay(baseline, revisions, floor = Infinity, project = null) {
    let state = { ...blank(), ...baseline, keyFactIds: [...(baseline?.keyFactIds || [])] }, updatedAtMsg = null, noteField;
    for (const rev of revisions) {
        if (rev.floor > floor) break;
        const patch = project ? project(rev) : rev.next;
        if (!patch) continue;
        if (rev.remove) {
            state = blank();
            noteField = null;
        }
        // Generated notes quote one particular stance or trust level.
        // Never carry that sentence across a reversal of the same field.
        if (noteField && patch[noteField] != null && patch[noteField] !== state[noteField]) {
            state.note = '';
            noteField = null;
        }
        if (patch.note != null) noteField = rev.evidence ? (patch.stance ? 'stance' : 'trust') : null;
        const prevKeys = state.keyFactIds;
        const prevKind = state.kind;
        Object.assign(state, patch);
        if (patch.kind && prevKind && !manual(rev) && !rev.remove) {
            state.kind = mergeRelationKind(prevKind, patch.kind);
        }
        if (Array.isArray(patch.keyFactIds)) {
            state.keyFactIds = (manual(rev) || rev.remove) ? [...patch.keyFactIds] : mergeFactIds(prevKeys, patch.keyFactIds);
        } else {
            state.keyFactIds = prevKeys;
        }
        updatedAtMsg = rev.floor;
    }
    return { ...state, updatedAtMsg };
}

function materialize(baseline, revisions, incomplete = false, addressLog = null) {
    const normalizedLog = normalizeUsageLog(addressLog, cleanAddressTerm);
    if (!meaningful(baseline) && !revisions.length && !normalizedLog.length) return null;
    const current = replay(baseline, revisions);
    return {
        historyVersion: 2,
        ...(meaningful(baseline) && { baseline }),
        ...(incomplete && { incompleteHistory: true }),
        ...current,
        ...(!meaningful(current) && { deleted: true }),
        revisions,
        ...(normalizedLog.length && { addressLog: normalizedLog })
    };
}

// Coalesce edits within the same floor/source while retaining the original
// ordering of lorebook, story then manual changes. Imported duplicates are idempotent.
function compact(rows) {
    const revisions = [];
    for (const rev of rows.sort(order)) {
        const last = revisions.at(-1);
        if (!last || !sameSource(rev,last)) revisions.push(rev);
        else if (rev.remove) revisions[revisions.length - 1] = rev;
        else {
            const prevKeys = last.next?.keyFactIds;
            Object.assign(last.next, rev.next);
            if (Array.isArray(rev.next?.keyFactIds) && !manual(rev)) {
                last.next.keyFactIds = mergeFactIds(prevKeys, rev.next.keyFactIds);
            }
        }
    }
    return revisions;
}

export function readRelation(raw) {
    if (!stored(raw)) return null;
    const rows = (Array.isArray(raw.revisions) ? raw.revisions : [])
        .filter(r => validFloor(r?.floor)).sort(order);
    const savedLog = normalizeUsageLog(raw.addressLog, cleanAddressTerm);
    if (raw.historyVersion === 2) {
        const revisions = rows.map(r => ({
            floor: r.floor, source: sourceName(r.source), ...proof(r),
            ...(r.remove === true && { remove: true }), next: clean(r.next)
        })).filter(r => r.remove || filled(r.next));
        return materialize(clean(raw.baseline), compact(revisions), !!raw.incompleteHistory, savedLog);
    }

    // Pre-1.7 saves contain full snapshots, sometimes just the previous
    // snapshot. An old, truncated chain cannot establish a state before its
    // first dated entry. Assign no knowledge of that state to earlier floors.
    const current = clean(raw);
    if (!rows.length) {
        if (!meaningful(current) && !savedLog.length) return null;
        return validFloor(raw.updatedAtMsg)
            ? materialize(null, [{ floor: raw.updatedAtMsg, source: 'story', next: current }], false, savedLog)
            : materialize(current, [], false, savedLog);
    }
    const revisions = [];
    let previous = blank(), incomplete = !!rows[0].prev;
    for (const [i, row] of rows.entries()) {
        const next = clean(row.next || rows[i + 1]?.prev || current);
        const delta = changes(previous, next);
        if (filled(delta)) revisions.push({ floor: row.floor, source: sourceName(row.source), next: delta });
        previous = { ...previous, ...next };
    }
    // Old manual edits modified only the materialized value. Keep the edit
    // at the latest known boundary instead of overwriting the entire history.
    const lastEdit = changes(previous, current);
    if (filled(lastEdit)) {
        incomplete = true;
        revisions.push({
            floor: Math.max(rows.at(-1).floor, validFloor(raw.updatedAtMsg) ? raw.updatedAtMsg : 0),
            source: 'manual', next: lastEdit
        });
    }
    return materialize(null, compact(revisions), incomplete, savedLog);
}

export function relationAt(raw, floor = Infinity, project = null, filterUsage = null) {
    const rel = raw?.historyVersion === 2 ? raw : readRelation(raw);
    if (!rel) return null;
    const state = !project && (!Number.isFinite(floor) || floor >= rel.updatedAtMsg)
        ? rel : replay(rel.baseline, rel.revisions, floor, project);
    if (!meaningful(state)) return null;
    let addressVariants = [];
    let addressUsage = null;
    if (state.addressAs) {
        const computed = computeAddressUsage(rel.addressLog, {
            asOfFloor: floor,
            fallbackTerm: state.addressAs,
            fallbackFloor: state.updatedAtMsg,
            filterEntry: filterUsage,
            sanitizeTerm: cleanAddressTerm
        });
        addressVariants = (computed.variants || []).filter(v => v && v !== state.addressAs);
        if (rel.addressLog?.length) {
            addressUsage = {
                primary: state.addressAs,
                variants: addressVariants,
                variantStats: (computed.variantStats || []).filter(s => s.term !== state.addressAs),
                totalUses: computed.totalUses,
                primaryCount: computed.stats?.find(s => s.term === state.addressAs)?.count || 1
            };
        }
    }
    return {
        stance: state.stance,
        trust: state.trust,
        note: state.note,
        updatedAtMsg: state.updatedAtMsg,
        ...(state.kind && { kind: state.kind }),
        ...(state.polarity && { polarity: state.polarity }),
        ...(state.addressAs && { addressAs: state.addressAs }),
        ...(addressVariants.length && { addressVariants }),
        ...(addressUsage && { addressUsage }),
        ...(state.keyFactIds?.length && { keyFactIds: [...state.keyFactIds] })
    };
}

// Existing values win only on a conflict at the very same floor and source.
// A deletion carries no fields that a duplicate import could accidentally revive.
export function mergeRelationHistory(existing, incoming) {
    const a = readRelation(existing), b = readRelation(incoming);
    if (!a || !b) return a || b;
    const own = new Map(a.revisions.map(r => [r.floor + r.source, r]));
    const key = r => JSON.stringify([r.floor, r.source, r.originEvent, r.evidence, r.next.evidenceFactId, r.next]);
    const seen = new Set(a.revisions.filter(r=>r.evidence).map(key));
    const other = b.revisions.filter(r => {
        if (r.evidence && seen.has(key(r))) return false;
        const match = own.get(r.floor + r.source);
        return !match || (!r.remove && !match.remove);
    });
    const baseline = { ...b.baseline, ...a.baseline };
    const mergedLog = mergeUsageLogs(a.addressLog, b.addressLog, cleanAddressTerm);
    return materialize(baseline, compact([...other, ...a.revisions]), a.incompleteHistory || b.incompleteHistory, mergedLog);
}

function seedLegacyAddressLog(previous) {
    const existing = normalizeUsageLog(previous?.addressLog, cleanAddressTerm);
    if (existing.length || !previous?.addressAs) return existing;
    const lastRev = [...(previous.revisions || [])].reverse().find(r => r?.next && Object.hasOwn(r.next, 'addressAs') && r.next.addressAs);
    const seedFloor = lastRev ? lastRev.floor : (validFloor(previous.updatedAtMsg) ? previous.updatedAtMsg : -1);
    const seedSource = lastRev ? sourceName(lastRev.source) : 'lorebook';
    return appendUsageEntry([], {
        term: previous.addressAs,
        floor: seedFloor,
        source: seedSource
    }, cleanAddressTerm).log;
}

export function writeRelation(raw, patch, {
    floor, source, remove = false, restore = false, evidence, originEvent, projectBefore,
    promote = false, fromUsageSync = false, addressLog = null, stageId = '', stageOrder = null
} = {}) {
    const previous = readRelation(raw), rows = previous?.revisions || [];
    const normalizedSource = sourceName(source);
    const isManual = normalizedSource === 'manual';
    const isLorebook = normalizedSource === 'lorebook';
    const value = clean(patch, isManual || restore);
    // Legacy callers without a floor modify an undated baseline, or the last
    // known floor when a dated chain already exists.
    const buildDirectAddressLog = (effectiveFloor) => {
        if (fromUsageSync) return normalizeUsageLog(addressLog ?? previous?.addressLog, cleanAddressTerm);
        const baseLog = seedLegacyAddressLog(previous);
        if (remove && !restore) {
            return appendUsageEntry(baseLog, {
                term: '',
                floor: validFloor(effectiveFloor) ? effectiveFloor : -1,
                source: normalizedSource,
                clear: true
            }, cleanAddressTerm).log;
        }
        if (Object.hasOwn(value, 'addressAs')) {
            if (!value.addressAs) {
                return appendUsageEntry(baseLog, {
                    term: '',
                    floor: validFloor(effectiveFloor) ? effectiveFloor : -1,
                    source: normalizedSource,
                    clear: true
                }, cleanAddressTerm).log;
            }
            return appendUsageEntry(baseLog, {
                term: value.addressAs,
                floor: validFloor(effectiveFloor) ? effectiveFloor : -1,
                source: normalizedSource,
                ...(isManual ? (promote ? { promote: true } : {}) : (!isLorebook ? { rename: true } : {})),
                ...(originEvent ? { originEvent } : {}),
                ...(evidence ? { evidence } : {}),
                ...(value.evidenceFactId ? { evidenceFactId: value.evidenceFactId } : {})
            }, cleanAddressTerm).log;
        }
        return normalizeUsageLog(previous?.addressLog, cleanAddressTerm);
    };

    if (!validFloor(floor)) {
        if (!rows.length) {
            if (remove) return previous ? { changed: true, relation: null } : { changed: false };
            const next = changes(previous, value);
            const nextLog = buildDirectAddressLog(-1);
            const logChanged = JSON.stringify(nextLog) !== JSON.stringify(normalizeUsageLog(previous?.addressLog, cleanAddressTerm));
            if (!filled(next) && !logChanged) return { changed: false };
            return { changed: true, relation: materialize({ ...previous?.baseline, ...next }, [], false, nextLog) };
        }
        floor = rows.at(-1).floor;
    }
    const revisionProof = proof({source: normalizedSource, evidence, originEvent, stageId, stageOrder});
    const sameFloor = rows.findLast(r => sameSource(r, {floor, source: normalizedSource, ...revisionProof, next: value}));
    const before = replay(previous?.baseline, rows, floor, projectBefore);
    const delta = restore ? value : changes(before, value);
    if (Array.isArray(value.keyFactIds) && !isManual && !remove && !restore) {
        const merged = mergeFactIds(before.keyFactIds, value.keyFactIds);
        if (!sameValue(merged, before.keyFactIds)) delta.keyFactIds = merged;
        else delete delta.keyFactIds;
    }
    const nextLog = buildDirectAddressLog(floor);
    const logChanged = JSON.stringify(nextLog) !== JSON.stringify(normalizeUsageLog(previous?.addressLog, cleanAddressTerm));
    if (remove && !restore && !meaningful(before)) return { changed: false };
    if (!remove && !filled(delta)) {
        if (isManual && Object.hasOwn(value, 'addressAs') && logChanged && previous) {
            return { changed: true, relation: materialize(previous.baseline, rows, previous.incompleteHistory, nextLog) };
        }
        return { changed: false };
    }
    if (!remove && !isManual) {
        const override = rows.find(r => r.floor === floor && (manual(r) || (isLorebook && r.source === 'story')));
        if (override) {
            if (override.remove) return { changed: false };
            for (const field of Object.keys(override.next)) delete delta[field];
            if (!filled(delta)) return { changed: false };
        }
    }
    // A protected field cannot be overridden indirectly via a new reference.
    if (revisionProof.evidence && !meaningful(delta) && !delta.keyFactIds?.length) return { changed: false };
    if (revisionProof.evidence && value.evidenceFactId) delta.evidenceFactId = value.evidenceFactId;
    const revision = {
        floor, source: normalizedSource, ...revisionProof,
        ...((remove || sameFloor?.remove) && { remove: true }),
        next: remove ? delta : { ...sameFloor?.next, ...delta }
    };
    const revisions = rows.filter(r => r !== sameFloor);
    revisions.push(revision);
    revisions.sort(order);
    return { changed: true, relation: materialize(previous?.baseline, revisions, previous?.incompleteHistory, nextLog) };
}

function latestManualAddressFloor(rel) {
    if (!rel) return null;
    let best = null;
    for (const rev of rel.revisions || []) {
        if (rev.source === 'manual' && rev.next && Object.hasOwn(rev.next, 'addressAs')) {
            best = best === null ? rev.floor : Math.max(best, rev.floor);
        }
    }
    for (const e of rel.addressLog || []) {
        if (e.source === 'manual' && e.floor >= 0) {
            best = best === null ? e.floor : Math.max(best, e.floor);
        }
    }
    return best;
}

export function recordRelationAddressUsage(raw, rawTerm, {
    floor, source = 'story', explicit = false, rename = false, promote = false,
    evidence = '', originEvent = '', evidenceFactId = '', projectBefore = null
} = {}) {
    const cleanTerm = cleanAddressTerm(rawTerm);
    const previous = readRelation(raw);
    if (!cleanTerm || !validFloor(floor)) {
        return { changed: false, primaryChanged: false, relation: previous, usage: null };
    }
    const normalizedSource = sourceName(source);
    if (normalizedSource !== 'manual') {
        const manFloor = latestManualAddressFloor(previous);
        if (manFloor !== null && floor <= manFloor) {
            return { changed: false, primaryChanged: false, relation: previous, usage: null };
        }
    }
    const baseLog = seedLegacyAddressLog(previous);
    const appended = appendUsageEntry(baseLog, {
        term: cleanTerm,
        floor,
        source: normalizedSource,
        ...(explicit && { explicit: true }),
        ...(rename && { rename: true }),
        ...(normalizedSource === 'manual' && promote && { promote: true }),
        ...(originEvent ? { originEvent } : {}),
        ...(evidence ? { evidence } : {}),
        ...(evidenceFactId ? { evidenceFactId } : {})
    }, cleanAddressTerm);
    const nextLog = appended.log;
    const prevLogSig = JSON.stringify(normalizeUsageLog(previous?.addressLog, cleanAddressTerm));
    const logChanged = JSON.stringify(nextLog) !== prevLogSig;

    const usage = computeAddressUsage(nextLog, {
        asOfFloor: floor,
        sanitizeTerm: cleanAddressTerm
    });
    const before = previous
        ? replay(previous.baseline, previous.revisions, floor, projectBefore)
        : blank();

    if (usage.primary && usage.primary !== before.addressAs) {
        const res = writeRelation(previous, {
            addressAs: usage.primary,
            ...(evidenceFactId ? { evidenceFactId } : {})
        }, {
            floor,
            source: normalizedSource,
            evidence,
            originEvent,
            projectBefore,
            promote,
            fromUsageSync: true,
            addressLog: nextLog
        });
        if (res.changed) {
            return { changed: true, primaryChanged: true, relation: res.relation, usage };
        }
    }
    if (logChanged && previous) {
        const updated = materialize(previous.baseline, previous.revisions, previous.incompleteHistory, nextLog);
        return { changed: true, primaryChanged: false, relation: updated, usage };
    }
    return { changed: false, primaryChanged: false, relation: previous, usage };
}

export function removeRelationAddressVariant(raw, rawTerm) {
    const previous = readRelation(raw);
    if (!previous || !rawTerm) return { changed: false, relation: previous };
    const cleanTerm = cleanAddressTerm(rawTerm) || String(rawTerm).trim();
    if (!cleanTerm || cleanTerm.toLowerCase() === String(previous.addressAs || '').trim().toLowerCase()) {
        return { changed: false, relation: previous };
    }
    const { changed, log } = removeTermFromUsageLog(previous.addressLog, cleanTerm, cleanAddressTerm);
    if (!changed) return { changed: false, relation: previous };
    const updated = materialize(previous.baseline, previous.revisions, previous.incompleteHistory, log);
    return { changed: true, relation: updated };
}

export function rebaseRelation(raw, keep, shiftAfter = Infinity) {
    const rel = readRelation(raw);
    if (!rel) return null;
    const rows = rel.revisions.filter(keep);
    for (const row of rows) if (row.floor > shiftAfter) row.floor--;
    const nextLog = rebaseUsageLog(rel.addressLog, keep, shiftAfter, cleanAddressTerm);
    return materialize(rel.baseline, rows, rel.incompleteHistory, nextLog);
}

export function pruneRelationFactIds(raw, factIds) {
    if (!factIds?.size) return raw;
    const rel = readRelation(raw);
    if (!rel) return null;
    let changed = false;
    const baseKeyIds = Array.isArray(rel.baseline?.keyFactIds) ? rel.baseline.keyFactIds : null;
    const baseEvDeleted = Boolean(rel.baseline?.evidenceFactId && factIds.has(rel.baseline.evidenceFactId));
    let baseline = rel.baseline;
    if (baseKeyIds?.some(id => factIds.has(id)) || baseEvDeleted) {
        changed = true;
        baseline = { ...rel.baseline };
        if (baseKeyIds) {
            const filtered = baseKeyIds.filter(id => !factIds.has(id));
            if (filtered.length) baseline.keyFactIds = filtered;
            else delete baseline.keyFactIds;
        }
        if (baseEvDeleted) delete baseline.evidenceFactId;
    }
    const rows = [];
    for (const row of rel.revisions) {
        const list = Array.isArray(row.next?.keyFactIds) ? row.next.keyFactIds : null;
        const hasDeadKey = Boolean(list?.some(id => factIds.has(id)));
        const hasDeadEv = Boolean(row.next?.evidenceFactId && factIds.has(row.next.evidenceFactId));
        if (!hasDeadKey && !hasDeadEv) {
            rows.push(row);
            continue;
        }
        changed = true;
        const next = { ...row.next };
        if (hasDeadKey) {
            const filtered = list.filter(id => !factIds.has(id));
            if (filtered.length) next.keyFactIds = filtered;
            else delete next.keyFactIds;
        }
        if (hasDeadEv) delete next.evidenceFactId;
        if (row.remove || meaningful(next) || next.polarity || next.keyFactIds?.length) {
            rows.push({ ...row, next });
        }
    }
    let nextLog = rel.addressLog;
    if (Array.isArray(rel.addressLog) && rel.addressLog.some(e => e?.evidenceFactId && factIds.has(e.evidenceFactId))) {
        changed = true;
        nextLog = rel.addressLog.map(e => {
            if (!e?.evidenceFactId || !factIds.has(e.evidenceFactId)) return e;
            const { evidenceFactId: _drop, ...rest } = e;
            return rest;
        });
    }
    if (!changed) return raw;
    return materialize(baseline, rows, rel.incompleteHistory, nextLog);
}

