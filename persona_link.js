import { plainPersonaName } from './persona_identity.js';
import { listNpcThreads } from './narrative_threads.js';
import { inferRelationPolarity, normalizeRelationPolarity } from './relation_history.js';
export { listNpcThreads };

// Author views. Never use the whole graph, private Persona notes or real names as NPC prompts.
export function currentRelations(graph,id) {
    return graph.getNpcRelations(id)
        .filter(r => {
            if (r.target.startsWith('@user:')) return false;
            const npc = graph.npcs.get(r.target);
            if (npc?.isProtagonist && graph.activePersonaId && r.target !== graph.activePersonaId) return false;
            return true;
        })
        .map(r => {
            const npc = graph.npcs.get(r.target);
            if (npc) return npc.name && npc.name !== r.target ? {...r, targetLabel: npc.name} : r;
            return {...r, targetLabel: plainPersonaName(r.target)};
        });
}

const relationViewCache = new WeakMap();

// Connectivity is derived on demand. Never manufacture a reciprocal record or register an NPC
// merely because somebody typed a free-form target name into the profile editor.
export function relationView(graph, {chatId, maxFloor, asOf, stamp}) {
    const floor = asOf == null || asOf === '' ? null : Math.min(maxFloor,Math.max(0,Math.floor(Number(asOf)||0)));
    const cacheKey = `${graph?.graphVersion || 0}|${graph?.npcs?.size || 0}|${graph?.excludedNpcs?.size || 0}|${graph?.archivedNpcs?.size || 0}|${graph?.activePersonaId || ''}|${chatId || ''}|${maxFloor}|${floor ?? 'live'}|${stamp || ''}`;
    let bucket = relationViewCache.get(graph);
    if (bucket?.has(cacheKey)) {
        const hit = bucket.get(cacheKey);
        bucket.delete(cacheKey);
        bucket.set(cacheKey, hit);
        return hit;
    }
    const centerId = floor == null ? graph.activePersonaId : graph.personaIdAtFloor(floor);
    const centerNpc = centerId ? graph.npcs.get(centerId) : null;
    const center = centerNpc ? centerNpc.id : '玩家';
    const selfTitleInfoOf = (id) => {
        if (!id || !graph.npcs?.has(id)) return { selfTitle: '', selfTitleVariants: [] };
        const prof = floor == null
            ? graph.getNpcProfile?.(id)
            : graph.getNpcProfileAtFloor?.(id, floor);
        const selfTitle = typeof prof?.selfTitle === 'string' ? prof.selfTitle.trim() : '';
        const selfTitleVariants = Array.isArray(prof?.selfTitleVariants)
            ? prof.selfTitleVariants.filter(v => v && v !== selfTitle)
            : [];
        return { selfTitle, selfTitleVariants };
    };
    const centerSelf = centerNpc ? selfTitleInfoOf(center) : { selfTitle: '', selfTitleVariants: [] };
    const people = new Map([[center, {
        id: center,
        name: centerNpc ? (centerNpc.name || centerNpc.id) : '主角',
        kind: 'persona',
        ...(centerSelf.selfTitle && { selfTitle: centerSelf.selfTitle }),
        ...(centerSelf.selfTitleVariants.length && { selfTitleVariants: centerSelf.selfTitleVariants })
    }]]);
    for (const [id,n] of graph.npcs) {
        if (id === center || n?.isProtagonist || graph.excludedNpcs.has(id) || graph.isNpcArchived?.(id)) continue;
        const st = selfTitleInfoOf(id);
        people.set(id, {
            id,
            name: n.name || id,
            kind: 'npc',
            ...(st.selfTitle && { selfTitle: st.selfTitle }),
            ...(st.selfTitleVariants.length && { selfTitleVariants: st.selfTitleVariants })
        });
    }
    const relations = [];
    for (const from of [...people.keys()]) {
        if (!centerNpc && from === center) continue;
        const ownerObj = graph.npcs.get(from);
        const edges = graph.getNpcRelationsAtFloor(from, floor ?? Infinity);
        for (const [to,r] of Object.entries(edges)) {
            const toNpc = graph.npcs.get(to);
            if (!to || to === from || to.startsWith('@user:') || (toNpc?.isProtagonist && to !== center) || graph.excludedNpcs.has(to) || graph.isNpcArchived?.(to)) continue;
            if (!people.has(to)) people.set(to,{id:to,name:plainPersonaName(to) || '待核对',kind:'unresolved'});
            const rawRel = ownerObj?.relations?.[to];
            const activeRev = rawRel?.revisions?.findLast?.(rev => rev.floor <= (floor ?? Infinity));
            const polarity = inferRelationPolarity(r);
            relations.push({
                from,
                to,
                stance: r.stance,
                trust: r.trust,
                note: r.note,
                updatedAtMsg: r.updatedAtMsg,
                ...(r.kind && { kind: r.kind }),
                ...(polarity && { polarity }),
                ...(r.addressAs && { addressAs: r.addressAs }),
                ...(r.addressVariants?.length && { addressVariants: [...r.addressVariants] }),
                ...(r.addressUsage && { addressUsage: r.addressUsage }),
                ...(r.keyFactIds?.length && { keyFactIds: [...r.keyFactIds] }),
                ...(activeRev?.source && { source: activeRev.source })
            });
        }
    }
    const view = {chatId,centerId:center,people:[...people.values()],relations,maxFloor,asOf:floor,stamp};
    if (graph && typeof graph === 'object') {
        if (!bucket) {
            bucket = new Map();
            relationViewCache.set(graph, bucket);
        }
        if (bucket.size >= 4) bucket.delete(bucket.keys().next().value);
        bucket.set(cacheKey, view);
    }
    return view;
}

/**
 * Author-side read-only projection of one character's self-appellation and
 * directed interpersonal address forms (outgoing: npc -> target; incoming: from -> npc),
 * sourced directly from `profile.selfTitle` and `relations[target].addressAs`.
 */
export function listAddressFormsForNpc(graph, npcId, floor = null) {
    if (!graph || !npcId) return { selfTitle: '', selfTitleVariants: [], selfTitleUsage: null, outgoing: [], incoming: [] };
    const resolved = graph.npcs?.has(npcId) ? npcId : (graph.resolveNpcId?.(npcId) || '');
    if (!resolved || !graph.npcs?.has(resolved)) {
        return { selfTitle: '', selfTitleVariants: [], selfTitleUsage: null, outgoing: [], incoming: [] };
    }
    const hasFloor = floor != null && floor !== '' && Number.isFinite(Number(floor));
    const cutoff = hasFloor ? Math.max(0, Math.floor(Number(floor))) : Infinity;
    const prof = hasFloor
        ? graph.getNpcProfileAtFloor?.(resolved, cutoff)
        : graph.getNpcProfile?.(resolved);
    const selfTitle = typeof prof?.selfTitle === 'string' ? prof.selfTitle.trim() : '';
    const selfTitleVariants = Array.isArray(prof?.selfTitleVariants)
        ? prof.selfTitleVariants.filter(v => v && v !== selfTitle)
        : [];
    const selfTitleUsage = prof?.selfTitleUsage || null;
    const activeProtagId = hasFloor
        ? (graph.personaIdAtFloor?.(cutoff) || graph.activePersonaId || null)
        : (graph.activePersonaId || null);

    const isSkipped = (id) => {
        if (!id || id === resolved || id.startsWith('@user:')) return true;
        if (graph.excludedNpcs?.has(id) || graph.findExcludedNpc?.(id)) return true;
        if (graph.archivedNpcs?.has(id) || graph.isNpcArchived?.(id)) return true;
        const npc = graph.npcs?.get(id);
        if (npc?.isProtagonist && activeProtagId && id !== activeProtagId) return true;
        return false;
    };

    const outgoing = [];
    const outEdges = graph.getNpcRelationsAtFloor?.(resolved, cutoff) || {};
    for (const [target, rel] of Object.entries(outEdges)) {
        if (isSkipped(target)) continue;
        const addressAs = typeof rel?.addressAs === 'string' ? rel.addressAs.trim() : '';
        if (!addressAs) continue;
        const targetNpc = graph.npcs?.get(target);
        const targetLabel = (targetNpc?.name && targetNpc.name.trim())
            ? targetNpc.name.trim()
            : (plainPersonaName(target) || target);
        const addressVariants = Array.isArray(rel?.addressVariants)
            ? rel.addressVariants.filter(v => v && v !== addressAs)
            : [];
        outgoing.push({
            target,
            targetLabel,
            addressAs,
            addressVariants,
            ...(rel?.addressUsage ? { addressUsage: rel.addressUsage } : {}),
            kind: typeof rel.kind === 'string' ? rel.kind : '',
            stance: typeof rel.stance === 'string' ? rel.stance : '',
            updatedAtMsg: Number.isInteger(rel.updatedAtMsg) ? rel.updatedAtMsg : null
        });
    }
    outgoing.sort((a, b) => ((b.updatedAtMsg ?? -1) - (a.updatedAtMsg ?? -1)) || a.targetLabel.localeCompare(b.targetLabel, 'zh'));

    const incoming = [];
    const resolvedNpc = graph.npcs.get(resolved);
    const resolvedIsActiveProtag = Boolean(resolvedNpc?.isProtagonist && (!activeProtagId || activeProtagId === resolved));
    for (const [from, fromNpc] of graph.npcs) {
        if (isSkipped(from)) continue;
        const fromEdges = graph.getNpcRelationsAtFloor?.(from, cutoff) || {};
        const rel = Object.hasOwn(fromEdges, resolved)
            ? fromEdges[resolved]
            : (resolvedIsActiveProtag && Object.hasOwn(fromEdges, '玩家') ? fromEdges['玩家'] : null);
        const addressAs = typeof rel?.addressAs === 'string' ? rel.addressAs.trim() : '';
        if (!addressAs) continue;
        const fromLabel = (fromNpc?.name && fromNpc.name.trim())
            ? fromNpc.name.trim()
            : (plainPersonaName(from) || from);
        const addressVariants = Array.isArray(rel?.addressVariants)
            ? rel.addressVariants.filter(v => v && v !== addressAs)
            : [];
        incoming.push({
            from,
            fromLabel,
            addressAs,
            addressVariants,
            ...(rel?.addressUsage ? { addressUsage: rel.addressUsage } : {}),
            kind: typeof rel.kind === 'string' ? rel.kind : '',
            stance: typeof rel.stance === 'string' ? rel.stance : '',
            updatedAtMsg: Number.isInteger(rel.updatedAtMsg) ? rel.updatedAtMsg : null
        });
    }
    incoming.sort((a, b) => ((b.updatedAtMsg ?? -1) - (a.updatedAtMsg ?? -1)) || a.fromLabel.localeCompare(b.fromLabel, 'zh'));

    return { selfTitle, selfTitleVariants, selfTitleUsage, outgoing, incoming };
}

function activeKnowledgeSet(graph, npcId, cutoff) {
    const out = new Map();
    if (!npcId || !graph?.npcs?.has(npcId)) return out;
    const edges = graph.knowledgeEdges?.get(npcId);
    if (!edges) return out;
    for (const [factId] of edges) {
        const fact = graph.facts?.get(factId);
        if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact) || fact.messageId > cutoff) continue;
        const edge = graph._evidenceAt?.(npcId, factId, cutoff);
        if (!edge || edge.forgotten || edge.confidence === 0) continue;
        out.set(factId, { fact, edge });
    }
    return out;
}

/**
 * Inspect memory linkage and bidirectional epistemic info-gap for a pair of characters.
 * Read-only author projection for the Relation Chart detail panel.
 */
export function inspectRelationPair(graph, idA, idB, asOf = null) {
    if (!graph || !idA || !idB || idA === idB) return null;
    const cutoff = asOf == null || asOf === '' ? Infinity : Math.max(0, Math.floor(Number(asOf) || 0));
    const mapA = activeKnowledgeSet(graph, idA, cutoff);
    const mapB = activeKnowledgeSet(graph, idB, cutoff);
    const nameA = graph.npcs.get(idA)?.name || plainPersonaName(idA) || idA;
    const nameB = graph.npcs.get(idB)?.name || plainPersonaName(idB) || idB;

    const boundIds = new Set();
    const addressHistory = [];
    for (const [from, to, fromName, toName] of [[idA, idB, nameA, nameB], [idB, idA, nameB, nameA]]) {
        const rel = graph.getNpcRelationsAtFloor?.(from, cutoff)?.[to];
        for (const fid of rel?.keyFactIds || []) boundIds.add(fid);
        const raw = graph.npcs.get(from)?.relations?.[to];
        const steps = [];
        for (const rev of raw?.revisions || []) {
            if (rev.floor > cutoff) continue;
            if (rev.next?.evidenceFactId) boundIds.add(rev.next.evidenceFactId);
            if (rev.next?.addressAs) {
                const prev = steps.at(-1);
                if (!prev || prev.addressAs !== rev.next.addressAs) {
                    steps.push({ floor: rev.floor, addressAs: rev.next.addressAs, source: rev.source || 'story' });
                }
            }
        }
        const variants = Array.isArray(rel?.addressVariants) ? [...rel.addressVariants] : [];
        if (steps.length || variants.length) {
            addressHistory.push({
                from,
                to,
                fromName,
                toName,
                steps,
                ...(rel?.addressAs ? { primary: rel.addressAs } : {}),
                ...(variants.length ? { variants } : {}),
                ...(rel?.addressUsage ? { usage: rel.addressUsage } : {})
            });
        }
    }

    const formatRow = (factId, fact, entryA, entryB) => ({
        factId,
        shortId: fact.shortId || factId,
        floor: fact.messageId,
        content: fact.content,
        isSecret: Boolean(fact.isSecret),
        category: fact.category || '',
        aKnows: Boolean(entryA),
        bKnows: Boolean(entryB)
    });

    const keyFacts = [];
    for (const fid of boundIds) {
        const fact = graph.facts?.get(fid);
        if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact) || fact.messageId > cutoff) continue;
        const eA = mapA.get(fid), eB = mapB.get(fid);
        if (!eA && !eB) continue;
        keyFacts.push(formatRow(fid, fact, eA, eB));
    }
    keyFacts.sort((x, y) => (y.floor - x.floor) || String(y.factId).localeCompare(String(x.factId)));

    let sharedTotal = 0;
    let aOnlyCount = 0;
    let aOnlySecretCount = 0;
    let bOnlyCount = 0;
    let bOnlySecretCount = 0;
    const sharedTop = [];
    const aOnlyTop = [];
    const bOnlyTop = [];
    const mentionsEither = f => {
        const c = String(f?.content || '');
        return c.includes(nameA) || c.includes(nameB) || c.includes(idA) || c.includes(idB);
    };
    const better = (x, y) => (x.rel !== y.rel ? x.rel > y.rel
        : x.isSecret !== y.isSecret ? x.isSecret > y.isSecret
        : x.floor > y.floor);
    const insertTopK = (list, cand, maxLen) => {
        if (list.length === maxLen && !better(cand, list[maxLen - 1])) return;
        let idx = list.length;
        while (idx > 0 && better(cand, list[idx - 1])) idx--;
        list.splice(idx, 0, cand);
        if (list.length > maxLen) list.length = maxLen;
    };

    for (const [fid, eA] of mapA) {
        const eB = mapB.get(fid);
        const fact = eA.fact;
        const isSecret = Boolean(fact.isSecret);
        const floor = fact.messageId;
        if (eB) {
            sharedTotal++;
            const rel = boundIds.has(fid) || mentionsEither(fact);
            insertTopK(sharedTop, { fid, fact, eA, eB, rel, isSecret, floor }, 4);
        } else {
            aOnlyCount++;
            if (isSecret) aOnlySecretCount++;
            const rel = isSecret || mentionsEither(fact);
            insertTopK(aOnlyTop, { fid, fact, eA, eB: null, rel, isSecret, floor }, 2);
        }
    }
    for (const [fid, eB] of mapB) {
        if (!mapA.has(fid)) {
            const fact = eB.fact;
            const isSecret = Boolean(fact.isSecret);
            const floor = fact.messageId;
            bOnlyCount++;
            if (isSecret) bOnlySecretCount++;
            const rel = isSecret || mentionsEither(fact);
            insertTopK(bOnlyTop, { fid, fact, eA: null, eB, rel, isSecret, floor }, 2);
        }
    }

    return {
        idA,
        idB,
        nameA,
        nameB,
        addressHistory,
        keyFacts: keyFacts.slice(0, 5),
        sharedTotal,
        sharedFacts: sharedTop.map(x => formatRow(x.fid, x.fact, x.eA, x.eB)),
        infoGap: {
            aOnlyCount,
            aOnlySecretCount,
            aOnlySamples: aOnlyTop.map(x => formatRow(x.fid, x.fact, x.eA, x.eB)),
            bOnlyCount,
            bOnlySecretCount,
            bOnlySamples: bOnlyTop.map(x => formatRow(x.fid, x.fact, x.eA, x.eB))
        }
    };
}

// The model may suggest a change, but only the player's own explicit statement is evidence.
// Keep the quoted attitude rather than persisting a guessed trust score or private motive.
export function explicitUserAttitude(rel, target, persona, userText) {
    const evidence = typeof rel.evidence === 'string' ? rel.evidence.trim() : '';
    const stance = typeof rel.stance === 'string' ? rel.stance.trim() : '';
    const kind = typeof rel.kind === 'string' ? rel.kind.trim().slice(0, 24) : '';
    if (!evidence || evidence.length > 140 || !stance || stance.length > 48 ||
        !target || !evidence.includes(target) || !evidence.includes(stance) || !userText) return null;
    if (!userText.includes(evidence) || /[？?<>]/.test(evidence)) return null;
    const line = evidence.trim().replace(/^[“「『"']+|[！!。.”」』"']+$/gu, '');
    // Ignore a quoted line from a third party, a conditional and model-provided
    // fragments of a longer sentence. Negation has to be part of the stance itself.
    const exact = userText.split(/(?<=[。！？?!；;])|[\r\n]+/u).some(raw => {
        const s = raw.trim();
        return !/[?？]/.test(s) && s.replace(/^[“「『"']+|[！!。.”」』"']+$/gu, '') === line;
    });
    if (!exact || /[“「『”」』"：:，,]|如果|假如|假设|也许|可能|好像|难道|是否|据说|听说|并非|不是说|装作|假装|要是|万一|开玩笑|骗|假意|未必|以为|除非|为什么|吗$|吧$/u.test(line)) return null;
    const actor = line.startsWith('我') ? '我' : persona?.name;
    if (!actor || !line.startsWith(actor) || !/^(?:不再|不太|不|很|非常|更|有点|开始|依然)?(?:信任|信赖|信得过|信|警惕|提防|戒备|感激|感谢|敌视|欣赏|尊重|敬重|依赖|怀疑|讨厌|厌恶|喜欢|爱慕|仰慕|敬佩|厌倦|畏惧|害怕|憎恨|反感|疏远|亲近|防备|信服|爱上|认同|相信|担心|关心|爱|恨)$/u.test(stance)) return null;
    const statement = line.slice(actor.length).trim();
    const prefix = /^(?:现在|真的|仍然|一直|已经|依旧|还是|很|更加|完全|开始|也|愿意|决定|非常|有点|只|终于|确实|仍|挺|十分|最|更|越来越)*$/u;
    const suffix = statement.slice(statement.indexOf(stance) + stance.length);
    const lead = statement.slice(0,statement.indexOf(stance));
    if (!((prefix.test(lead) && (suffix===target || suffix===target+'了')) ||
        (lead.startsWith('对'+target) && prefix.test(lead.slice(1+target.length)) && !suffix))) return null;
    const pol = normalizeRelationPolarity(rel.polarity) || inferRelationPolarity({ kind, stance });
    return {
        stance,
        note: evidence,
        ...(kind && !/[<>]/.test(kind) && { kind }),
        ...(pol && { polarity: pol })
    };
}
