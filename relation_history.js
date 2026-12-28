// A relationship has one owner and one target. Each revision records only
// fields supplied by that change, never the inherited state of other floors.
export const RELATION_POLARITIES = Object.freeze(['positive', 'neutral', 'tense', 'hostile']);
export const RELATION_KIND_GROUPS = Object.freeze([
    Object.freeze({
        id: 'kin',
        label: '亲缘成长',
        kinds: Object.freeze(['亲人', '父子', '母女', '兄妹', '姐弟', '义兄妹', '养父母', '监护人', '青梅竹马', '发小', '家族世交', '联姻'])
    }),
    Object.freeze({
        id: 'romance',
        label: '情感纠葛',
        kinds: Object.freeze(['恋人', '夫妻', '未婚夫妻', '道侣', '暗恋', '单恋', '暧昧对象', '前任', '旧爱', '白月光', '替身', '契约伴侣', '欢喜冤家', '情敌', '单向执念'])
    }),
    Object.freeze({
        id: 'work',
        label: '师承职场',
        kinds: Object.freeze(['师徒', '同门', '导师学生', '同窗', '同学', '学长学姐', '室友', '邻居', '上司下属', '同事', '合伙人', '搭档', '雇主雇员', '医患', '客户', '保镖雇主', '房东租客'])
    }),
    Object.freeze({
        id: 'alliance',
        label: '合作利益',
        kinds: Object.freeze(['挚友', '闺蜜', '好友', '盟友', '战友', '队友', '同伴', '交易对象', '金主', '线人', '情报贩子', '共犯', '帮凶', '庇护者', '债主债务人', '互相利用'])
    }),
    Object.freeze({
        id: 'conflict',
        label: '对立博弈',
        kinds: Object.freeze(['竞争对手', '宿敌', '仇敌', '死对头', '政敌', '猎人与猎物', '监视与被监视', '看守与囚徒', '挟制与被挟制', '旧主叛徒', '弑亲仇人'])
    }),
    Object.freeze({
        id: 'past',
        label: '过往缘分',
        kinds: Object.freeze(['救命恩人', '故人', '旧识', '失散重逢', '素昧平生', '一面之缘'])
    })
]);
const POLARITY_SET = new Set(RELATION_POLARITIES);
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

const HOSTILE_RE = /敌视|仇敌|宿敌|死敌|死对头|弑亲仇人|旧主叛徒|仇恨|怨恨|怨毒|憎恨|杀意|决裂|绝交|断交|背叛|痛恨|厌恶|讨厌|反感|恨意|仇人|仇怨|敌对|恨不得|不共戴天|\b(?:hostile|enemy|hatred|nemesis)\b/iu;
const TENSE_RE = /警惕|提防|戒备|防备|怀疑|猜忌|多疑|忌惮|疑虑|冷淡|疏远|疏离|不满|愧疚|亏欠|挟制|控制|威胁|强迫|软禁|囚禁|羞辱|情敌|竞争对手|竞争|对手|政敌|猎人与猎物|监视与被监视|看守与囚徒|互相利用|替身|契约伴侣|单向执念|债主债务人|试探|复杂|爱恨|纠葛|纠缠|占有|偏执|执念|吃醋|醋意|嫉妒|警觉|畏惧|惧怕|害怕|失望|寒心|轻蔑|鄙夷|不屑|嫌弃|嘲讽|不再信任|不信任|偏低|很低|极低|较低|完全丧失|荡然无存|\b(?:tense|wary|suspicious|rival|guarded)\b/iu;
const POSITIVE_RE = /信任|信赖|信得过|信服|亲近|喜欢|爱慕|暗恋|单恋|暧昧对象|暧昧|白月光|爱上|深爱|恋人|道侣|夫妻|未婚[夫妻]|挚友|好友|闺蜜|密友|盟友|同盟|伙伴|搭档|战友|队友|合伙人|感激|感谢|感恩|欣赏|尊重|敬重|尊敬|依赖|依恋|敬佩|崇拜|仰慕|倾心|动心|心动|迷恋|好感|友善|友好|关心|牵挂|心疼|怜惜|温柔|宠溺|纵容|偏爱|护短|庇护者|庇护|救命恩人|恩人|救命|亲人|挚爱|青梅竹马|发小|养父母|监护人|义兄妹|师徒|师尊|师父|欢喜冤家|很高|极高|较高|偏高|\b(?:positive|ally|friend|trust|love|loyal)\b/iu;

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
    return POLARITY_SET.has(v) ? v : '';
}

export function inferRelationPolarity({ kind = '', stance = '', trust = '', polarity = '' } = {}) {
    const explicit = normalizeRelationPolarity(polarity);
    if (explicit) return explicit;
    const primary = `${stance || ''} ${kind || ''}`.trim();
    const combined = `${primary} ${trust || ''}`.trim();
    if (!combined) return '';
    if (HOSTILE_RE.test(primary)) return 'hostile';
    if (TENSE_RE.test(primary)) return 'tense';
    if (POSITIVE_RE.test(primary)) return 'positive';
    if (HOSTILE_RE.test(combined)) return 'hostile';
    if (TENSE_RE.test(combined)) return 'tense';
    if (POSITIVE_RE.test(combined)) return 'positive';
    return 'neutral';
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
    if (!row || manual(row) || row.source === 'lorebook') return {};
    const {evidence,originEvent} = row;
    return {
        ...(typeof evidence === 'string' && evidence && evidence.length <= 240 && {evidence}),
        ...(typeof originEvent === 'string' && originEvent && {originEvent})
    };
}

function sameSource(a,b) {
    return !order(a,b) && a.originEvent === b.originEvent && a.evidence === b.evidence &&
        (!a.evidence || a.next?.evidenceFactId === b.next?.evidenceFactId);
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
            const stripped = v.replace(/^[\s“”「」『』"'《》<>]+|[\s“”「」『』"'《》<>]+$/gu, '').replace(/\s+/g, ' ').trim();
            if (!stripped) {
                if (acceptBlank) out.addressAs = '';
                continue;
            }
            if (stripped.length > 16 || /[<>\r\n。！？；;?!]/u.test(stripped) || ADDRESS_PRONOUN_RE.test(stripped)) continue;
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

function materialize(baseline, revisions, incomplete = false) {
    if (!meaningful(baseline) && !revisions.length) return null;
    const current = replay(baseline, revisions);
    return {
        historyVersion: 2,
        ...(meaningful(baseline) && { baseline }),
        ...(incomplete && { incompleteHistory: true }),
        ...current,
        ...(!meaningful(current) && { deleted: true }),
        revisions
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
    if (raw.historyVersion === 2) {
        const revisions = rows.map(r => ({
            floor: r.floor, source: sourceName(r.source), ...proof(r),
            ...(r.remove === true && { remove: true }), next: clean(r.next)
        })).filter(r => r.remove || filled(r.next));
        return materialize(clean(raw.baseline), compact(revisions), !!raw.incompleteHistory);
    }

    // Pre-1.7 saves contain full snapshots, sometimes just the previous
    // snapshot. An old, truncated chain cannot establish a state before its
    // first dated entry. Assign no knowledge of that state to earlier floors.
    const current = clean(raw);
    if (!rows.length) {
        if (!meaningful(current)) return null;
        return validFloor(raw.updatedAtMsg)
            ? materialize(null, [{ floor: raw.updatedAtMsg, source: 'story', next: current }])
            : materialize(current, []);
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
    return materialize(null, compact(revisions), incomplete);
}

export function relationAt(raw, floor = Infinity, project = null) {
    const rel = raw?.historyVersion === 2 ? raw : readRelation(raw);
    if (!rel) return null;
    const state = !project && (!Number.isFinite(floor) || floor >= rel.updatedAtMsg)
        ? rel : replay(rel.baseline, rel.revisions, floor, project);
    if (!meaningful(state)) return null;
    return {
        stance: state.stance,
        trust: state.trust,
        note: state.note,
        updatedAtMsg: state.updatedAtMsg,
        ...(state.kind && { kind: state.kind }),
        ...(state.polarity && { polarity: state.polarity }),
        ...(state.addressAs && { addressAs: state.addressAs }),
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
    return materialize(baseline, compact([...other, ...a.revisions]), a.incompleteHistory || b.incompleteHistory);
}

export function writeRelation(raw, patch, { floor, source, remove = false, restore = false, evidence, originEvent, projectBefore } = {}) {
    const previous = readRelation(raw), rows = previous?.revisions || [];
    const normalizedSource = sourceName(source);
    const isManual = normalizedSource === 'manual';
    const isLorebook = normalizedSource === 'lorebook';
    const value = clean(patch, isManual || restore);
    // Legacy callers without a floor modify an undated baseline, or the last
    // known floor when a dated chain already exists.
    if (!validFloor(floor)) {
        if (!rows.length) {
            if (remove) return previous ? { changed: true, relation: null } : { changed: false };
            const next = changes(previous, value);
            if (!filled(next)) return { changed: false };
            return { changed: true, relation: materialize({ ...previous?.baseline, ...next }, []) };
        }
        floor = rows.at(-1).floor;
    }
    const revisionProof = proof({source: normalizedSource, evidence, originEvent});
    const sameFloor = rows.findLast(r => sameSource(r, {floor, source: normalizedSource, ...revisionProof, next: value}));
    const before = replay(previous?.baseline, rows, floor, projectBefore);
    const delta = restore ? value : changes(before, value);
    if (Array.isArray(value.keyFactIds) && !isManual && !remove && !restore) {
        const merged = mergeFactIds(before.keyFactIds, value.keyFactIds);
        if (!sameValue(merged, before.keyFactIds)) delta.keyFactIds = merged;
        else delete delta.keyFactIds;
    }
    if (remove && !restore && !meaningful(before)) return { changed: false };
    if (!remove && !filled(delta)) return { changed: false };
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
    return { changed: true, relation: materialize(previous?.baseline, revisions, previous?.incompleteHistory) };
}

export function rebaseRelation(raw, keep, shiftAfter = Infinity) {
    const rel = readRelation(raw);
    if (!rel) return null;
    const rows = rel.revisions.filter(keep);
    for (const row of rows) if (row.floor > shiftAfter) row.floor--;
    return materialize(rel.baseline, rows, rel.incompleteHistory);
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
    if (!changed) return raw;
    return materialize(baseline, rows, rel.incompleteHistory);
}

