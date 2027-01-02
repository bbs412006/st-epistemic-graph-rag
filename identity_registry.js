import { refreshSkills } from './ability_history.js';
// Role registration, alias ownership, merges and exclusions.
import {noteAlias, protectAlias, provenCount, mergeAliasProofs, mergeObservations} from './alias_sources.js';
import {isDisguise} from './character_identity.js';
import { GROUP_TERMS, MAX_REJECTED_ALIASES, PROFILE_FIELDS, cloneNpcProfile, createNullDict, emptyNpcProfile, hasOwn, isGenericTitleAlias, sanitizeProfileText, sanitizeSelfTitle } from './graph_primitives.js';
import { mergeUsageLogs } from './address_usage.js';
import { getReadIndex } from './graph_read_index.js';
import { mergeRelationHistory } from './relation_history.js';
import { remapCommitmentBranch, remapCommitmentPeople } from './commitment_history.js';
import { addEvidence, cloneEvidence } from './knowledge_history.js';
import { mapReceipts, updateReceipts } from './recall_counts.js';
import { updateAllBeliefs } from './perspective_beliefs.js';
import { reservedPersonaId, resolvePersonaId } from './persona_identity.js';
import { aliasKey } from './recall_feedback.js';
import { leakPairKey } from './leak_review.js';
import { isAddressLikeAliasTerm } from './relation_evidence.js';


export function getAliasOwners(graph, nameOrAlias) {
    if (typeof nameOrAlias !== 'string') return [];
    const trimmed = nameOrAlias.trim();
    if (!trimmed) return [];
    const lower = trimmed.toLowerCase();
    const owners = [];
    for (const npc of graph.npcs.values()) {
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

export function inspectNpcAliases(graph, npcId) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = graph.npcs.get(resolved);
    if (!npc) return { aliasMeta: [], aliasCandidates: [] };
    const aliases = Array.isArray(npc.aliases) ? npc.aliases : [];
    const aliasMeta = aliases.map(raw => {
        const alias = String(raw || '').trim();
        const isGeneric = isGenericTitleAlias(alias) || isDisguise(alias);
        const owners = graph.getAliasOwners(alias).filter(id => id !== resolved);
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
            const conflicted = graph.hasAliasConflictForCandidate(resolved, alias);
            return { alias, count, floors: [...floors], lastSeenMsg: Number(info?.lastSeenMsg) || 0, conflicted };
        })
        .filter(c => c.alias && c.count > 0)
        .sort((a, b) => (b.count - a.count) || (b.lastSeenMsg - a.lastSeenMsg));
    return { aliasMeta, aliasCandidates };
}

export function hasAliasConflictForCandidate(graph, targetNpcId, rawAlias) {
    const key = String(rawAlias || '').trim().toLowerCase();
    if (!key) return true;
    for (const [id, npc] of graph.npcs) {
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

export function resolveNpcId(graph, nameOrAlias, options = null) {
    if (typeof nameOrAlias !== 'string') return nameOrAlias;
    const trimmed = nameOrAlias.trim();
    if (!trimmed) return trimmed;
    // 1. 精确规范 ID 永远优先
    if (graph.npcs.has(trimmed) || isDisguise(trimmed)) return trimmed;

    const floor = options && typeof options === 'object' ? (options.floor ?? null) : null;
    if (/^(?:玩家|主角|user|\{\s*user\s*\}|\{\{\s*user\s*\}\})$/i.test(trimmed) || /\s*[（(]\s*user\s*[）)]$/i.test(trimmed)) {
        const personaId = resolvePersonaId(graph, trimmed, floor);
        if (personaId && graph.npcs.has(personaId)) return personaId;
    }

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
    let exactNameMatches;
    let ciNameMatches;
    let aliasOwners;
    if (graph.npcs.size >= 16) {
        const lookup = getReadIndex(graph).getNpcLookup();
        const idHit = lookup.idLower.get(lower);
        if (idHit) return idHit;
        exactNameMatches = lookup.exactName.get(trimmed) || [];
        const allCi = lookup.ciName.get(lower) || [];
        ciNameMatches = exactNameMatches.length ? allCi.filter(id => !exactNameMatches.includes(id)) : allCi;
        aliasOwners = lookup.aliasLower.get(lower) || [];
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
        if (!aliasOwners.length) {
            return lookup.archivedLower.get(lower) || trimmed;
        }
    } else {
        exactNameMatches = [];
        ciNameMatches = [];
        for (const npc of graph.npcs.values()) {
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
        aliasOwners = [];
        for (const npc of graph.npcs.values()) {
            if (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
                aliasOwners.push(npc.id);
            }
        }
        if (!aliasOwners.length) {
            for (const archivedId of graph.archivedNpcs) {
                if (typeof archivedId === 'string' && archivedId.toLowerCase() === lower) return archivedId;
            }
            return trimmed;
        }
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

// Repetition of the same two actors in a scene does not establish an alias.
// For automatic promotion require the nickname to be attached to its owner.
function observedNickname(line, owner, alias) {
    const at = line.indexOf(owner);
    if (at < 0 || /不叫|没人|并非|没有|未曾|并不|并没|不再|否认|如果|假如|[?？]/u.test(line)) return false;
    const preposed = line.slice(0, at).replace(/[“”「」『』"\s]/gu, '');
    if (preposed.endsWith(alias + '的') && /(?:人称|江湖人称|外号|绰号|小名|乳名|别名|别称|代号|又名)(?:为|叫|叫做|叫作|是)?$/u.test(preposed.slice(0, -(alias.length + 1)))) {
        return true;
    }
    const after = at + owner.length;
    const start = line.indexOf(alias,after);
    if (start < 0 || !/^(?:[，、；：”」』"\s]|$)/u.test(line.slice(start+alias.length))) return false;
    const between = line.slice(after,start).replace(/[“「『"\s]/gu,'');
    return /^(?:的)?(?:昵称|绰号|别名|小名|外号|爱称|别称|乳名|人称|又名|又叫|也叫)(?:是|为|叫|叫做|叫作|：)?$/u.test(between) ||
        (/(?:称呼|称|叫|喊|唤|昵称|叫作|叫做)$/u.test(line.slice(0,at)) && /^(?:为|作|做)?$/u.test(between)) ||
        /^[，,](?:大家|大伙儿?|同事|朋友|家里人)(?:都|平时都)?(?:称呼|叫|喊|唤)[他她]$/u.test(between);
}

export function recordAliasCandidate(graph, npcId, rawAlias, floor = 0, { minFloorsToPromote = 2, prose, originEvent = '', verified = true } = {}) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = graph.npcs.get(resolved);
    if (!npc || typeof rawAlias !== 'string') return { status: 'ignored' };
    const trimmed = rawAlias.trim();
    if (trimmed.length < 2 || trimmed.length > 40) return { status: 'ignored' };
    const lower = trimmed.toLowerCase();
    if (lower === resolved.toLowerCase() || (typeof npc.name === 'string' && lower === npc.name.trim().toLowerCase())) {
        return { status: 'ignored' };
    }
    if (isGenericTitleAlias(trimmed) || isDisguise(trimmed) || isDisguise(resolved)) {
        return { status: 'generic_skipped', npcId: resolved, alias: trimmed };
    }
    if (isAddressLikeAliasTerm(trimmed, graph, resolved, prose)) {
        return { status: 'address_skipped', npcId: resolved, alias: trimmed };
    }
    const proseParts=Array.isArray(prose)?prose:prose==null?null:[prose];
    if (proseParts) {
        // Keep unquoted suggestions available for explicit confirmation but
        // never let a self-claim, disguise or identity reveal become an alias.
        const mentioned=proseParts.flatMap(body=>String(body||'').split(/[。！？!\n]/u)).filter(s=>s.includes(trimmed));
        if (mentioned.some(s=>/我叫|我的名字是|自称|我是|我名叫|化名|假名|假扮|冒充|伪装|代替|真实身份|面具|疑似|听说|以为|怀疑|可能|谎称|据说/u.test(s))) {
            return { status:'unverified' };
        }
        verified=mentioned.some(line=>observedNickname(line,resolved,trimmed));
    }
    const existingAuto=Object.keys(npc.autoAliases || {}).find(a=>a.toLowerCase()===lower);
    if (Array.isArray(npc.aliases) && npc.aliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
        if (existingAuto && verified) {
            const history=npc.autoAliases[existingAuto];
            npc.autoAliases[existingAuto]=noteAlias(history,floor,originEvent,history.min,true);
        }
        return { status: 'already_alias', npcId: resolved, alias: trimmed };
    }
    if (Array.isArray(npc.rejectedAliases) && npc.rejectedAliases.some(a => typeof a === 'string' && a.trim().toLowerCase() === lower)) {
        return { status: 'rejected_before', npcId: resolved, alias: trimmed };
    }
    if (!npc.aliasCandidates || Object.getPrototypeOf(npc.aliasCandidates)!==null) {
        npc.aliasCandidates = Object.assign(createNullDict(),npc.aliasCandidates || {});
    }
    const existingKey = Object.keys(npc.aliasCandidates).find(k => k.trim().toLowerCase() === lower) || trimmed;
    const next = noteAlias(npc.aliasCandidates[existingKey],floor,originEvent,minFloorsToPromote,verified);
    const nextCount=next.count;
    npc.aliasCandidates[existingKey] = next;

    const conflicted = graph.hasAliasConflictForCandidate(resolved, existingKey);
    if (conflicted) {
        return { status: 'conflicted', npcId: resolved, alias: existingKey, count: nextCount };
    }
    if (provenCount(next) >= minFloorsToPromote) {
        (npc.autoAliases ??= createNullDict())[existingKey]=next;
        npc.aliases = [...new Set([...(npc.aliases || []), existingKey])];
        delete npc.aliasCandidates[existingKey];
        if (Object.keys(npc.aliasCandidates).length === 0) delete npc.aliasCandidates;
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
        return { status: 'promoted', npcId: resolved, alias: existingKey, count: nextCount };
    }
    return { status: 'candidate', npcId: resolved, alias: existingKey, count: nextCount };
}

export function acceptAliasCandidate(graph, npcId, rawAlias) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = graph.npcs.get(resolved);
    const trimmed = typeof rawAlias === 'string' ? rawAlias.trim() : '';
    if (!npc || !trimmed) return false;
    const lower = trimmed.toLowerCase();
    protectAlias(npc,trimmed);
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
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function rejectAliasCandidate(graph, npcId, rawAlias) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = graph.npcs.get(resolved);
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

export function mergeImpact(graph, sourceNpcId, targetNpcId) {
    const srcId = graph.resolveNpcId(sourceNpcId), dstId = graph.resolveNpcId(targetNpcId);
    const conflicts = [];
    let movedEdges = 0;
    if (srcId === dstId || !graph.npcs.has(srcId) || !graph.npcs.has(dstId)) return { conflicts, movedEdges };
    const src = graph.knowledgeEdges.get(srcId), dst = graph.knowledgeEdges.get(dstId);
    for (const fact of graph.facts.values()) {
        if (!src?.has(fact.id) && !dst?.has(fact.id)) continue;
        if (fact.authorRevoked?.some(name => [srcId, dstId].includes(graph.resolveNpcId(name)))) {
            conflicts.push({ factId: fact.id, shortId: fact.shortId || fact.id, content: fact.content });
        } else if (src?.has(fact.id)) movedEdges++;
    }
    return { conflicts, movedEdges };
}

/**
 * 无损合并两个角色（典型场景：前期代号「黑衣人」在后期揭晓真名为「沈星」）。
 * 将 sourceNpc 的事件参与记录、事实实体、认知边、在场快照、召回历史全部并入 targetNpc。
 */
export function mergeNpcs(graph, sourceNpcId, targetNpcId, { keepSourceAsAlias = true } = {}) {
    const srcId = graph.npcs.has(sourceNpcId) ? sourceNpcId : graph.resolveNpcId(sourceNpcId);
    const dstId = graph.npcs.has(targetNpcId) ? targetNpcId : graph.resolveNpcId(targetNpcId);
    if (!srcId || !dstId || srcId === dstId) throw Error('请选择两个不同的已登记角色进行合并');
    const srcNpc = graph.npcs.get(srcId);
    const dstNpc = graph.npcs.get(dstId);
    if (!srcNpc || !dstNpc) throw Error('源角色或目标角色不存在于当前图谱中');
    if (graph.archivedNpcs.has(srcId)) throw Error(`源角色「${srcNpc.name || srcId}」在背景角色中，请先恢复为活跃角色再合并`);
    if (graph.archivedNpcs.has(dstId)) throw Error(`目标角色「${dstNpc.name || dstId}」在背景角色中，请选择活跃角色作为保留目标`);

    // Resolve names before moving aliases. An existing grant on one copy
    // cannot silently undo an author correction on the other.
    const { conflicts } = graph.mergeImpact(srcId, dstId);
    for (const { factId } of conflicts) {
        for (const owner of [srcId, dstId]) graph.revokeKnowledge(owner, factId);
    }
    const canonicalizeVeto = fact => {
        if (!fact?.authorRevoked?.length) return;
        fact.authorRevoked = [...new Set(fact.authorRevoked.map(name => {
            const canonical = graph.resolveNpcId(name);
            return canonical === srcId ? dstId : canonical;
        }))];
    };
    for (const fact of graph.facts.values()) canonicalizeVeto(fact);
    for (const branches of graph.swipeBranches.values()) for (const snap of branches.values()) {
        for (const [, fact] of snap.facts || []) canonicalizeVeto(fact);
    }
    const remapSource = edge => {
        for (const record of [edge, ...(edge.history || []), edge.conflictRumor]) {
            if (record?.sourceNpc === srcId) record.sourceNpc = dstId;
        }
    };

    // 1. 合并能力、别名与候选别名
    const combineSkills=srcNpc.profile?.abilityBase || dstNpc.profile?.abilityBase;
    const mergedBase=combineSkills && [...new Set([dstNpc,srcNpc].flatMap(n=>n.profile?.abilityBase || n.abilities || []))];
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
    mergeAliasProofs(dstNpc,srcNpc,nextAliases);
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
            const combined = mergeObservations(prev,info);
            combined.count = Math.max(combined.count, prev?.count || 0, info?.count || 0);
            combined.lastSeenMsg = Math.max(combined.lastSeenMsg || 0, Number(prev?.lastSeenMsg) || 0, Number(info?.lastSeenMsg) || 0);
            candidates[name] = combined;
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
        if ((!dstProf.loreStages || !dstProf.loreStages.length) && Array.isArray(srcNpc.profile.loreStages) && srcNpc.profile.loreStages.length) {
            dstProf.loreStages = srcNpc.profile.loreStages.map(st => ({ ...st, ...(st.fields ? { fields: { ...st.fields } } : {}) }));
            if (srcNpc.profile.activeLoreStageId) dstProf.activeLoreStageId = srcNpc.profile.activeLoreStageId;
        }
        if (Array.isArray(srcNpc.profile.revisions) && srcNpc.profile.revisions.length) {
            dstProf.revisions = [...dstProf.revisions, ...srcNpc.profile.revisions.map(r => ({ ...r, prev: { ...(r.prev || {}) } }))]
                .sort((a, b) => a.floor - b.floor);
        }
        const mergedSelfTitleLog = mergeUsageLogs(dstProf.selfTitleLog, srcNpc.profile.selfTitleLog, sanitizeSelfTitle);
        if (mergedSelfTitleLog.length) dstProf.selfTitleLog = mergedSelfTitleLog;
        if (Number.isInteger(srcNpc.profile.updatedAtMsg)) {
            dstProf.updatedAtMsg = Number.isInteger(dstProf.updatedAtMsg)
                ? Math.max(dstProf.updatedAtMsg, srcNpc.profile.updatedAtMsg)
                : srcNpc.profile.updatedAtMsg;
        }
        dstNpc.profile = dstProf;
    }
    if (srcNpc.origin === 'manual') dstNpc.origin = 'manual';
    if (combineSkills) {
        const blocked=[...new Set([dstNpc,srcNpc].flatMap(n=>n.profile?.blockedAbilities || []))];
        Object.assign(dstNpc.profile,{abilityBase:mergedBase,blockedAbilities:blocked});
        refreshSkills(dstNpc);
    }

    // Merge each direction separately. Later changes on either character
    // survive; for conflicting fields at the same time the destination wins.
    for (const [target, rel] of Object.entries(srcNpc.relations || {})) {
        if (target === srcId || target === dstId) continue;
        const merged = mergeRelationHistory(dstNpc.relations?.[target], rel);
        if (merged) (dstNpc.relations ??= createNullDict())[target] = merged;
    }
    for (const [ownerId, owner] of graph._relationOwners()) {
        if (ownerId === srcId || !hasOwn(owner?.relations, srcId)) continue;
        if (ownerId !== dstId) {
            const merged = mergeRelationHistory(owner.relations[dstId], owner.relations[srcId]);
            if (merged) owner.relations[dstId] = merged;
        }
        delete owner.relations[srcId];
    }

    // 1.7 合并承诺/伏笔账本中的知情者与立约对象引用
    for (const cmt of graph.commitments.values()) remapCommitmentPeople(cmt,id=>id===srcId ? dstId : id);

    // 2. 合并认知边（先保留源边快照以便迁移兼容的阶段结晶；同事实优先保留高优先级且无失真的边）
    if (!graph.knowledgeEdges.has(dstId)) graph.knowledgeEdges.set(dstId, new Map());
    const dstEdges = graph.knowledgeEdges.get(dstId);
    const srcEdges = graph.knowledgeEdges.get(srcId) || new Map();
    const srcVisibleSnapshot = new Map();
    for (const [fid, sEdge] of srcEdges) {
        const fact = graph.facts.get(fid);
        if (fact) srcVisibleSnapshot.set(fid, sEdge.distortedContent || fact.content || '');
    }
    let movedEdges = 0;
    for (const [fid, sEdge] of srcEdges) {
        const dEdge = dstEdges.get(fid);
        dstEdges.set(fid, dEdge ? addEvidence(dEdge, sEdge) : cloneEvidence(sEdge));
        if (dEdge) graph.invalidateChaptersByFactIds(new Set([fid]), dstId);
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
                const fact = graph.facts.get(fid);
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
    graph.knowledgeEdges.delete(srcId);
    for (const edges of graph.knowledgeEdges.values()) {
        for (const edge of edges.values()) remapSource(edge);
    }
    for (const person of graph.personas.values()) {
        for (const edge of person.knowledge.values()) remapSource(edge);
    }

    // 3. 更新事件参与名单、事实实体、在场记录、召回历史与换页快照
    const replaceList = (arr) => Array.isArray(arr)
        ? [...new Set(arr.map(x => (x === srcId ? dstId : x)))]
        : arr;
    let updatedEvents = 0;
    for (const ev of graph.events.values()) {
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

    for (const fact of graph.facts.values()) {
        if (Array.isArray(fact.entities) && fact.entities.includes(srcId)) {
            fact.entities = replaceList(fact.entities);
        }
        // Codex #15 修复：同步迁移并去重 focalEntities 与 secondaryEntities，避免合并后旧名残留并在导出重导时复活
        if (Array.isArray(fact.focalEntities) && fact.focalEntities.includes(srcId)) {
            fact.focalEntities = replaceList(fact.focalEntities);
        }
        if (Array.isArray(fact.secondaryEntities) && fact.secondaryEntities.includes(srcId)) {
            fact.secondaryEntities = replaceList(fact.secondaryEntities);
        }
        if (Array.isArray(fact.focalEntities) && Array.isArray(fact.secondaryEntities)) {
            const focalLower = new Set(fact.focalEntities.map(x => String(x || '').trim().toLowerCase()));
            fact.secondaryEntities = fact.secondaryEntities.filter(x => !focalLower.has(String(x || '').trim().toLowerCase()));
            if (!fact.secondaryEntities.length) delete fact.secondaryEntities;
        }
    }

    let updatedPresenceFloors = 0;
    for (const pres of graph.messagePresence.values()) {
        if (pres?.has(srcId)) {
            pres.delete(srcId);
            pres.add(dstId);
            updatedPresenceFloors++;
        }
    }

    const receiptMerge = {owner: id => id === srcId ? dstId : id};
    updateReceipts(graph, receiptMerge);
    for (const npcMap of graph.recallLog.values()) {
        if (!npcMap?.has(srcId)) continue;
        const srcSet = npcMap.get(srcId);
        if (!npcMap.has(dstId)) npcMap.set(dstId, new Set());
        const dstSet = npcMap.get(dstId);
        for (const fid of srcSet) dstSet.add(fid);
        npcMap.delete(srcId);
    }

    if (graph.floorSummaries instanceof Map) {
        for (const rec of graph.floorSummaries.values()) {
            if (!Array.isArray(rec?.segments)) continue;
            for (const seg of rec.segments) {
                if (Array.isArray(seg?.participants) && seg.participants.includes(srcId)) {
                    seg.participants = replaceList(seg.participants);
                }
            }
        }
    }

    for (const branches of graph.swipeBranches.values()) {
        for (const snap of branches.values()) {
            for (const row of snap.aliasOps || []) if (row[0]===srcId) row[0]=dstId;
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
                    const fact = localFacts.get(fid) || graph.facts.get(fid);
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
                for (const fid of vetoed) graph._correctSnapshot(snap, dstId, fid);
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
            if (Array.isArray(snap.floorSummary?.segments)) {
                for (const seg of snap.floorSummary.segments) {
                    if (Array.isArray(seg?.participants) && seg.participants.includes(srcId)) {
                        seg.participants = replaceList(seg.participants);
                    }
                }
            }
        }
    }

    updateAllBeliefs(graph, row => ({
        ...row,
        npcId: row.npcId === srcId ? dstId : row.npcId,
        targetNpcId: row.targetNpcId === srcId ? dstId : row.targetNpcId
    }));
    if (srcNpc.isProtagonist) dstNpc.isProtagonist = true;
    if (srcNpc.avatarKey && !dstNpc.avatarKey) dstNpc.avatarKey = srcNpc.avatarKey;
    if (graph.activePersonaId === srcId) graph.activePersonaId = dstId;
    if (graph.personaFloors?.size) {
        for (const [fl, pid] of graph.personaFloors) {
            if (pid === srcId) graph.personaFloors.set(fl, dstId);
        }
    }
    if (graph.learnedAliases instanceof Map && graph.learnedAliases.size) {
        for (const [k, entry] of [...graph.learnedAliases.entries()]) {
            if (entry?.npcId !== srcId) continue;
            graph.learnedAliases.delete(k);
            const term = entry.term || entry.alias || k.split('\x00').slice(1).join('\x00');
            if (!term) continue;
            const nextKey = aliasKey(dstId, term);
            const existing = graph.learnedAliases.get(nextKey);
            if (!existing || ((entry.floor ?? Infinity) < (existing.floor ?? Infinity))) {
                graph.learnedAliases.set(nextKey, { ...entry, npcId: dstId, term });
            }
        }
    }
    if (graph.autoLeakCorrections instanceof Map && graph.autoLeakCorrections.size) {
        for (const [k, rec] of [...graph.autoLeakCorrections.entries()]) {
            if (!rec) continue;
            const remappedEdges = Array.isArray(rec.restorableEdges)
                ? rec.restorableEdges.map(item => item ? ({
                    ...item,
                    npcId: item.npcId === srcId ? dstId : item.npcId,
                    edge: item.edge?.sourceNpc === srcId ? { ...item.edge, sourceNpc: dstId } : item.edge
                }) : item)
                : [];
            if (rec.npcId === srcId) {
                graph.autoLeakCorrections.delete(k);
                const nextKey = leakPairKey(dstId, rec.factId);
                if (!graph.autoLeakCorrections.has(nextKey)) {
                    graph.autoLeakCorrections.set(nextKey, { ...rec, npcId: dstId, restorableEdges: remappedEdges });
                }
            } else if (remappedEdges.some((item, idx) => item !== rec.restorableEdges?.[idx])) {
                rec.restorableEdges = remappedEdges;
            }
        }
    }
    graph.npcs.delete(srcId);
    graph.rebuildDerivedIndexes();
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

export function expandParticipants(graph, participants, sceneFallback = null) {
    if (!Array.isArray(participants)) return [];
    const result = new Set();
    const fallbackList = Array.isArray(sceneFallback) || sceneFallback instanceof Set
        ? [...sceneFallback]
        : [...graph.npcs.keys()];
    for (const raw of participants) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const trimmed = raw.trim();
        if (GROUP_TERMS.has(trimmed.toLowerCase())) {
            for (const id of fallbackList) {
                const resolved = graph.resolveNpcId(id);
                if (resolved) result.add(resolved);
            }
        } else {
            const ctxOpts = (Array.isArray(sceneFallback) || sceneFallback instanceof Set)
                ? { contextNpcs: fallbackList }
                : null;
            result.add(graph.resolveNpcId(trimmed, ctxOpts));
        }
    }
    return [...result];
}

export function excludeNpcRecord(graph, record) {
    if (!record || typeof record.id !== 'string' || !record.id.trim()) return false;
    const id = record.id.trim();
    const idLower = id.toLowerCase();
    // 第三轮#8: 收集其他已登记角色的主 ID、展示名与活跃别名，防止删除角色 A 时因其重叠别名误删或封锁角色 B
    const otherProtectedKeys = new Set();
    for (const [otherId, otherNpc] of graph.npcs) {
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
    graph.excludedNpcs.set(id, clean);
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
    for (const [npcId, npc] of [...graph.npcs.entries()]) {
        if (isSelectedNpc(npcId, npc)) {
            graph.npcs.delete(npcId);
            graph.archivedNpcs.delete(npcId);
            graph.knowledgeEdges.delete(npcId);
        }
    }
    if (isSelectedNpc(graph.activePersonaId, null)) graph.activePersonaId = null;
    if (graph.personaFloors?.size) {
        for (const [fl, pid] of [...graph.personaFloors.entries()]) {
            if (isSelectedNpc(pid, null)) graph.personaFloors.delete(fl);
        }
    }
    for (const archivedId of [...graph.archivedNpcs]) {
        if (isSelectedNpc(archivedId, null)) graph.archivedNpcs.delete(archivedId);
    }
    for (const npcId of [...graph.knowledgeEdges.keys()]) {
        if (isSelectedNpc(npcId, null)) graph.knowledgeEdges.delete(npcId);
    }
    if (graph.learnedAliases instanceof Map && graph.learnedAliases.size) {
        for (const [k, entry] of [...graph.learnedAliases.entries()]) {
            if (entry?.npcId && isSelectedNpc(entry.npcId, null)) graph.learnedAliases.delete(k);
        }
    }
    if (graph.autoLeakCorrections instanceof Map && graph.autoLeakCorrections.size) {
        for (const [k, rec] of [...graph.autoLeakCorrections.entries()]) {
            if (rec?.npcId && isSelectedNpc(rec.npcId, null)) graph.autoLeakCorrections.delete(k);
        }
    }
    const keepPerson = id=>isSelectedNpc(id,null) ? null : id;
    for (const [cid,cmt] of graph.commitments) {
        remapCommitmentPeople(cmt,keepPerson);
        if (!cmt.knowers.length && !cmt.history?.[0]?.actorId) graph.commitments.delete(cid);
    }
    if (graph.floorSummaries instanceof Map) {
        for (const rec of graph.floorSummaries.values()) {
            if (!Array.isArray(rec?.segments)) continue;
            for (const seg of rec.segments) {
                if (Array.isArray(seg?.participants)) {
                    seg.participants = seg.participants.filter(p => !isSelectedNpc(p, null));
                }
            }
        }
    }

    for (const branches of graph.swipeBranches.values()) {
        for (const snap of branches.values()) {
            snap.edges = snap.edges.filter(([npcId]) => !isSelectedNpc(npcId, null));
            if (snap.rumors) snap.rumors = snap.rumors.filter(([nid]) => !isSelectedNpc(nid, null));
            if (Array.isArray(snap.relationOps)) {
                snap.relationOps = snap.relationOps.filter(([a, b]) => !isSelectedNpc(a) && !isSelectedNpc(b));
            }
            if (Array.isArray(snap.floorSummary?.segments)) {
                for (const seg of snap.floorSummary.segments) {
                    if (Array.isArray(seg?.participants)) {
                        seg.participants = seg.participants.filter(p => !isSelectedNpc(p, null));
                    }
                }
            }
            remapCommitmentBranch(snap,keepPerson);
        }
    }
    updateAllBeliefs(graph, row => isSelectedNpc(row.npcId) || isSelectedNpc(row.targetNpcId) ? null : row);
    graph.pruneRecallLog({ npcPredicate: (npcId) => isSelectedNpc(npcId, null) });
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function addTrackedNpc(graph, name) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120 || GROUP_TERMS.has(name.trim().toLowerCase())) throw Error('请输入明确的角色名称（1–120 字符）');
    const excluded = graph.findExcludedNpc(name);
    if (excluded) {
        graph.excludedNpcs.delete(excluded.id);
        return graph.registerNpc(excluded.id, excluded.name, excluded.aliases, { origin: 'manual' });
    }
    return graph.registerNpc(name.trim(), name.trim(), [], { origin: 'manual' });
}

/**
 * 按聊天软归档路人/退场角色：只写入稳定 npcId，不删除任何事件、事实或知识边，
 * 因而共同历史、别名占用与其他角色的授权保持原样。
 */
export function archiveNpc(graph, npcId) {
    if (reservedPersonaId(graph, npcId)) return null;
    const resolved = graph.resolveNpcId(npcId);
    if (typeof resolved !== 'string' || !resolved.trim() || graph.findExcludedNpc(resolved)) return null;
    graph.archivedNpcs.add(resolved);
    const npc = graph.npcs.get(resolved);
    if (npc) npc.archived = true;
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return resolved;
}

/**
 * 将背景角色恢复为活跃角色，原有记忆、关系、档案与别名完整保留。
 */
export function restoreNpc(graph, npcId) {
    const resolved = graph.resolveNpcId(npcId);
    if (typeof resolved !== 'string' || !resolved.trim()) return null;
    const npc = graph.npcs.get(resolved);
    if (!graph.archivedNpcs.has(resolved) && !npc?.archived) return null;
    graph.archivedNpcs.delete(resolved);
    if (npc) delete npc.archived;
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return resolved;
}

export function registerNpc(graph, npcId, name = npcId, aliases = [], options = null) {
    if (reservedPersonaId(graph, npcId)) return null;
    const resolved = graph.resolveNpcId(npcId);
    if (typeof resolved !== 'string' || !resolved || graph.findExcludedNpc(npcId) || graph.findExcludedNpc(resolved)) return null;
    const cleanAliases = Array.isArray(aliases)
        ? [...new Set(aliases.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim()))]
        : [];
    const origin = options?.origin === 'auto' || options?.origin === 'manual' ? options.origin : '';
    if (!graph.npcs.has(resolved)) {
        const displayName = (typeof name === 'string' && name.trim() && resolved === npcId) ? name.trim() : resolved;
        graph.npcs.set(resolved, {
            id: resolved,
            name: displayName,
            aliases: cleanAliases,
            ...(origin ? { origin } : {})
        });
        graph.knowledgeEdges.set(resolved, new Map());
    } else {
        const npc = graph.npcs.get(resolved);
        // Never overwrite an existing display name when called via an alias or user token default argument.
        if (name && name !== resolved && name !== npcId) npc.name = name;
        if (cleanAliases.length) {
            npc.aliases = [...new Set([...(npc.aliases || []), ...cleanAliases])];
        }
        if (origin === 'manual') npc.origin = 'manual';
    }
    return resolved;
}

function hasNonLorebookRelation(rel) {
    if (!rel || typeof rel !== 'object') return false;
    if (Array.isArray(rel.revisions)) {
        return rel.revisions.some(r => r && r.source !== 'lorebook');
    }
    return rel.source !== 'lorebook';
}

/**
 * 清理因回滚/删楼/换页而彻底失去全部剧情与人工依据的自动登记空壳角色。
 * 仅回收 origin === 'auto' 且零残留引用的非主角角色，绝不误删手动新增角色、主角或历史角色，
 * 且绝不加入 excludedNpcs，以便后续剧情重新登场时正常建档。
 */
export function pruneOrphanAutoNpcs(graph, candidateIds = null) {
    const candidates = candidateIds ? [...new Set(candidateIds)] : [...graph.npcs.keys()];
    if (!candidates.length) return [];
    const pruned = [];
    for (const npcId of candidates) {
        const npc = graph.npcs.get(npcId);
        if (!npc || npc.origin !== 'auto') continue;
        if (npc.isProtagonist || npcId === graph.activePersonaId) continue;
        if (npc.archived || graph.archivedNpcs?.has(npcId)) continue;
        if (graph.knowledgeEdges.get(npcId)?.size > 0) continue;
        const prof = npc.profile;
        if (Array.isArray(prof?.revisions) && prof.revisions.length > 0) continue;
        if (Object.values(prof?.baselineSources || {}).some(s => s === 'manual' || s === 'story')) continue;
        if ((prof?.abilityBase?.length || 0) > 0 || (prof?.blockedAbilities?.length || 0) > 0) continue;
        if (Array.isArray(npc.chapters) && npc.chapters.length > 0) continue;
        let referenced = false;
        for (const ev of graph.events.values()) {
            if (ev?.participants?.includes(npcId) || ev?.earlierParticipants?.includes(npcId) || ev?.trackedNpcs?.includes(npcId)) {
                referenced = true;
                break;
            }
        }
        if (referenced) continue;
        for (const set of graph.messagePresence.values()) {
            if (set?.has(npcId)) { referenced = true; break; }
        }
        if (referenced) continue;
        for (const rel of Object.values(npc.relations || {})) {
            if (hasNonLorebookRelation(rel)) { referenced = true; break; }
        }
        if (referenced) continue;
        for (const [ownerId, owner] of graph._relationOwners()) {
            if (ownerId === npcId) continue;
            if (hasOwn(owner?.relations, npcId) && hasNonLorebookRelation(owner.relations[npcId])) {
                referenced = true;
                break;
            }
        }
        if (referenced) continue;
        for (const cmt of graph.commitments.values()) {
            if (cmt?.knowers?.includes(npcId) || cmt?.withNpcs?.includes(npcId) ||
                cmt?.history?.some(h => h?.actorId === npcId || h?.withNpcs?.includes(npcId))) {
                referenced = true;
                break;
            }
        }
        if (referenced) continue;
        if (Array.isArray(graph.beliefObservations) &&
            graph.beliefObservations.some(row => row && (row.npcId === npcId || row.targetNpcId === npcId))) {
            continue;
        }
        if (graph.learnedAliases instanceof Map) {
            for (const entry of graph.learnedAliases.values()) {
                if (entry?.npcId === npcId) { referenced = true; break; }
            }
        }
        if (referenced) continue;
        for (const fact of graph.facts.values()) {
            if (fact?.authorRevoked?.includes(npcId)) { referenced = true; break; }
        }
        if (referenced) continue;
        if (graph.swipeBranches instanceof Map) {
            outer: for (const branches of graph.swipeBranches.values()) {
                for (const snap of branches.values()) {
                    if (Array.isArray(snap?.facts) && snap.facts.some(([, f]) => f?.authorRevoked?.includes(npcId))) {
                        referenced = true;
                        break outer;
                    }
                }
            }
        }
        if (referenced) continue;
        // Remove pure-lorebook incoming relations referencing this retracted debut NPC.
        for (const [ownerId, owner] of graph._relationOwners()) {
            if (ownerId !== npcId && hasOwn(owner?.relations, npcId) && !hasNonLorebookRelation(owner.relations[npcId])) {
                delete owner.relations[npcId];
            }
        }
        graph.npcs.delete(npcId);
        graph.knowledgeEdges.delete(npcId);
        pruned.push(npcId);
    }
    if (pruned.length) {
        graph.graphVersion++;
        graph._episodeCache?.clear?.();
    }
    return pruned;
}
