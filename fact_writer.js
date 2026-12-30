// Validate and index events and their associated evidence.
import { identityProof, identityNotes, isDisguise, canObserveIdentity } from './character_identity.js';
import { GROUP_TERMS, normalizeFactAbilities, normalizeNarrativeFields, parseEntityRoleAnnotations } from './graph_primitives.js';
import { narratorFields } from './narrator_memory.js';
import { stateKey } from './role_engine.js';


/**
 * 录入客观事件与拆解后的原子事实切片（原子预校验 + 批量向量化）
 */
export async function ingestEvent(graph, { event, facts = [], epistemicGrants = [] }, options = {}) {
    const validFacts = [];
    for (const f of facts) {
        if (!f || typeof f.id !== 'string' || !f.id.trim() || typeof f.content !== 'string' || !f.content.trim()) {
            console.warn('[EpistemicGraph] 跳过畸形事实（缺少非空 id 或 content）:', f);
            continue;
        }
        const reqAbilities = normalizeFactAbilities(f.requiresAbilities);
        validFacts.push({ raw: f, reqAbilities });
    }

    const provider = graph.embedder;
    const embedderActive = Boolean(provider && provider.enabled !== false && !options.skipEmbedding);
    const requestSpace = provider?.spaceId, requestRevision = provider?.revision;
    const currentSpace = () => provider === graph.embedder && provider?.spaceId === requestSpace &&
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
            .map(p => (typeof p === 'string' ? graph.resolveNpcId(p) : ''))
            .filter(id => id && graph.npcs.has(id))
        : [];
    const expandedParticipants = rawParticipants
        ? graph.expandParticipants(rawParticipants, knownContextNpcs.length ? knownContextNpcs : null)
        : event.participants;

    const rawEarlier = event.earlierPresent || event.earlierParticipants;
    const expandedEarlier = Array.isArray(rawEarlier)
        ? graph.expandParticipants(rawEarlier, knownContextNpcs.length ? knownContextNpcs : null)
            .filter(p => typeof p === 'string' && p.trim() && !graph.findExcludedNpc?.(p))
        : [];

    const coveredPairFloors = Array.isArray(event.coveredPairFloors)
        ? [...new Set(event.coveredPairFloors.filter(idx => Number.isInteger(idx) && idx >= 0))].sort((a, b) => a - b)
        : null;
    const eventRecord = {
        ...event,
        participants: expandedParticipants,
        ...(expandedEarlier.length ? { earlierParticipants: [...new Set(expandedEarlier)] } : {}),
        floorStamp: event.floorStamp ?? null,
        userMsgPresent: Array.isArray(event.userMsgPresent)
            ? graph.expandParticipants(event.userMsgPresent, expandedParticipants)
            : null,
        ...(coveredPairFloors ? { coveredPairFloors } : {})
    };
    delete eventRecord.earlierPresent;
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
        const context = segment.participants.map(name => graph.resolveNpcId(name)).filter(id => graph.npcs.has(id));
        const participants = graph.expandParticipants(segment.participants, context);
        if (index === finalScene) {
            eventRecord.participants = participants;
            eventRecord.segmentIndex = index;
            scenes.push(eventRecord);
            continue;
        }
        let id = event.id + ':segment:' + index;
        while (graph.events.has(id)) id += '_x';
        const scene = { id, messageId: event.messageId, segmentOf: event.id, segmentIndex: index,
            participants, location: segment.location, timestamp: segment.timestamp || `第${event.messageId}楼`,
            presetCalendar: event.presetCalendar, swipe: event.swipe, floorStamp: eventRecord.floorStamp,
            userStamp: event.userStamp, userSwipe: event.userSwipe, coverageComplete: false };
        graph.events.set(id, scene);
        (eventRecord.segmentIds ??= []).push(id);
        scenes.push(scene);
    }

    // A title is not a person. A recurring mask may own its own history
    // only with scene evidence. A name merely present in trackedNpcs does
    // not justify creating an anonymous speaker.
    const sourceAt = i => Array.isArray(options.identityProse) ? options.identityProse[i] : options.identityProse;
    const canTrack = id => {
        if (!id) return false;
        if (graph.npcs.has(id) || !graph.isContextualAlias(id)) return true;
        if (!isDisguise(id) || !expandedParticipants?.includes(id) || event.backfill?.book) return false;
        return validFacts.some(({raw}) => raw.content.includes(id) &&
            (sourceAt(raw.segmentIndex ?? 0) ?? raw.content).includes(id) &&
            ((Array.isArray(raw.entities) && raw.entities.includes(id)) || epistemicGrants.some(g=>g?.npcId===id && g.factId===raw.id)));
    };
    const explicitTracking = Array.isArray(event.trackedNpcs);
    const tracked = explicitTracking ? new Set(event.trackedNpcs.filter(n=>typeof n==='string'&&n.trim()&&!GROUP_TERMS.has(n.trim().toLowerCase())).map(n=>graph.resolveNpcId(n, { contextNpcs: expandedParticipants })).filter(canTrack)) : null;
    // 兜底保护：若模型照抄模板留空 trackedNpcs:[] 却给出了明确的角色 grants，自动将已获授权的非泛称具名角色纳入 tracked，
    // 避免新登场角色的整批授权被静默过滤成 0 边孤儿事实（仍严格拦截已排除角色与通用泛称）
    if (explicitTracking && tracked.size === 0 && epistemicGrants.length > 0) {
        for (const g of epistemicGrants) {
            if (!g || typeof g.npcId !== 'string' || !g.npcId.trim()) continue;
            const cleanName = g.npcId.trim();
            if (GROUP_TERMS.has(cleanName.toLowerCase()) || graph.findExcludedNpc(cleanName)) continue;
            const resolved = graph.resolveNpcId(cleanName, { contextNpcs: expandedParticipants });
            if (!resolved || graph.findExcludedNpc(resolved)) continue;
            if (!canTrack(resolved)) continue;
            tracked.add(resolved);
        }
    }
    const priorNpcs = (options.onNewNpcs || options.onSeedNpcs) ? new Set(graph.npcs.keys()) : null;
    const floorTouchedNpcs = new Set();
    if (tracked) {
        eventRecord.trackedNpcs = [...tracked];
        for (const id of tracked) {
            const ensured = graph.ensureNpc(id, id, [], { origin: 'auto' });
            if (ensured) floorTouchedNpcs.add(ensured);
        }
    }
    for (const [i,scene] of (scenes.length ? scenes : [eventRecord]).entries()) {
        const notes = identityNotes(sourceAt(i),scene.participants);
        if (notes.length) (scene.identityNotes ??= []).push(...notes);
    }
    graph.events.set(eventRecord.id, eventRecord);
    if (typeof eventRecord.messageId === 'number' && Array.isArray(eventRecord.participants)) {
        if (!eventRecord.backfill && !eventRecord.npcRepair) {
            graph.messagePresence.set(eventRecord.messageId, new Set(eventRecord.participants));
        }
        for (const p of expandedParticipants) {
            if (canTrack(p) && (!explicitTracking || tracked.has(p) || graph.npcs.has(p))) {
                const ensured = graph.ensureNpc(p, p, [], { origin: 'auto' });
                if (ensured) floorTouchedNpcs.add(ensured);
            }
        }
    }

    // Replaying a stored delta must leave later f-numbers pointing at the
    // same facts even when a scene-only row was omitted. Reserve positions
    // only inside this committed write, never in a cancelled or duplicate job.
    const slots=options.factSlots, base=graph.factSeq;
    if (slots) graph.factSeq+=slots.total;
    for (let i = 0; i < validFacts.length; i++) {
        const { raw: f, reqAbilities } = validFacts[i];
        const scene = scenes.length ? scenes[f.segmentIndex] : eventRecord;
        const embeddingSpace = f.embedding ? (f.embeddingSpace ?? null) : (requestSpace ?? null);
        const rawVec = f.embedding || computedVectors.get(i) || null;
        const vec = rawVec ? new Float32Array(rawVec) : null;

        const shortId = slots ? 'f'+(base+slots.positions[i]+1) : typeof f.shortId === 'string' && /^f\d+$/.test(f.shortId)
            ? f.shortId
            : (/^f\d+$/.test(f.id) ? f.id : graph.nextShortId());
        const numMatch = /^f(\d+)$/.exec(shortId);
        if (numMatch) {
            const n = Number(numMatch[1]);
            if (n > graph.factSeq) graph.factSeq = n;
        }

        const supersedesFactId = f.supersedesFactId
            ? (graph.resolveFactRef(f.supersedesFactId)?.id || f.supersedesFactId)
            : null;

        // Only a matched local record can restore an author's decision.
        // Never take author fields from the inline model payload.
        const edit = options.retainedAuthorEdits?.get(f.id);
        const parsedRoles = parseEntityRoleAnnotations(f.entities, f.focalEntities, f.secondaryEntities);
        const allowConsolidation = options?.allowConsolidationFields === true;
        const isEpisode = allowConsolidation ? Boolean(f.isEpisode) : false;
        const rawCat = typeof f.category === 'string' ? f.category.trim().toLowerCase() : '';
        const factCategory = /^(?:decision|reveal|transfer|state|relation|plot)$/.test(rawCat) ? rawCat : '';
        const factRecord = {
            id: f.id,
            shortId,
            eventId: scene.id,
            ...(factCategory ? { category: factCategory } : {}),
            ...(edit?.authorRevoked?.length && { authorRevoked: [...edit.authorRevoked] }),
            ...(edit?.authorOriginalContent && { authorOriginalContent: edit.authorOriginalContent }),
            ...(scenes.length && { segmentIndex: f.segmentIndex }),
            messageId: f.messageId ?? eventRecord.messageId ?? 0,
            orderIndex: Number.isInteger(f.orderIndex) ? f.orderIndex : i,
            timestamp: f.timestamp || scene.timestamp || `第${f.messageId ?? eventRecord.messageId ?? 0}楼`,
            content: f.content,
            anchor: typeof f.anchor === 'string' ? f.anchor.trim() : '',
            entities: parsedRoles.entities,
            ...(parsedRoles.focalEntities.length ? { focalEntities: parsedRoles.focalEntities } : {}),
            ...(parsedRoles.secondaryEntities.length ? { secondaryEntities: parsedRoles.secondaryEntities } : {}),
            keywords: Array.isArray(f.keywords) ? f.keywords : [],
            supersededBy: f.supersededBy || null,
            supersedesFactId,
            isSecret: Boolean(f.isSecret),
            isCore: isEpisode ? false : Boolean(f.isCore || f.core || f.importance === 'core'),
            ...narratorFields(edit),
            ...(f.authorTags === true ? { authorTags: true } : {}),
            subtle: f.subtle === true,
            inferenceTarget: f.inferenceTarget === true,
            requiresAbilities: reqAbilities,
            ...normalizeNarrativeFields(f),
            ...(allowConsolidation && isEpisode ? { isEpisode: true } : {}),
            ...(allowConsolidation && Array.isArray(f.childFactIds) ? { childFactIds: [...f.childFactIds] } : {}),
            ...(allowConsolidation && Array.isArray(f.floorRange) && f.floorRange.length >= 2 ? { floorRange: [Number(f.floorRange[0]), Number(f.floorRange[1])] } : {}),
            ...(allowConsolidation && typeof f.timeRangeLabel === 'string' && f.timeRangeLabel ? { timeRangeLabel: f.timeRangeLabel } : {}),
            ...(allowConsolidation && typeof f.consolidatedInto === 'string' && f.consolidatedInto.trim() ? { consolidatedInto: f.consolidatedInto.trim() } : {}),
            ...(allowConsolidation && Number.isInteger(f.createdAtMsgId) ? { createdAtMsgId: f.createdAtMsgId } : {}),
            embedding: vec,
            embeddingSpace: vec ? embeddingSpace : null
        };
        const identityQuote = identityProof(graph,factRecord,sourceAt(f.segmentIndex ?? 0));
        if (identityQuote !== null) {
            factRecord.isSecret = true;
            factRecord.identityQuote = identityQuote;
            if (identityQuote === false) factRecord.evidenceIssue = true;
        }
        graph.facts.set(f.id, factRecord);
        if (!graph.factsByFloor.has(factRecord.messageId)) {
            graph.factsByFloor.set(factRecord.messageId, new Set());
        }
        graph.factsByFloor.get(factRecord.messageId).add(f.id);

        const prior=graph.facts.get(supersedesFactId);
        if (prior && (prior.state && factRecord.state || (prior.state || factRecord.state) &&
            (graph.isPersonaFact(factRecord)||graph.isPersonaFact(prior)))) {
            const key=stateKey(graph,factRecord.state,factRecord.messageId);
            if (!key || key!==stateKey(graph,prior.state,prior.messageId) ||
                graph._compareStateChronology(factRecord,prior)<=0) factRecord.supersedesFactId=null;
        }
        if (factRecord.supersedesFactId && graph.facts.has(supersedesFactId)) {
            graph.facts.get(supersedesFactId).supersededBy = f.id;
        } else if (factRecord.state && !eventRecord.backfill?.sourceDeleted && !eventRecord.npcRepair?.sourceDeleted && !graph._isUnnumberedFlashback(factRecord)) {
            // 使用按归一化状态键索引的 O(k) 桶查找，避免全图扫描；支持乱序回填插链、等值确认串链与故事时间闪回排序
            const stKey = graph._normalizeStateKey(factRecord.state,factRecord.messageId);
            const bucket = stKey ? graph.factsByStateKey?.get(stKey) : null;
            if (bucket && bucket.size > 0) {
                let latestEarlier = null;
                let earliestLater = null;
                for (const existingId of bucket) {
                    if (existingId === factRecord.id) continue;
                    const existing = graph.facts.get(existingId);
                    if (!existing || !existing.state || graph._isFactSourceDeleted(existing)) continue;
                    if (graph._isUnnumberedFlashback(existing)) continue;
                    // 同楼层绝不自动覆盖，保留给体检识别同楼层真冲突
                    if (existing.messageId === factRecord.messageId) continue;
                    // 若一方带显式回忆/闪回标记且双方故事时间无法直接比较，不盲目推断覆盖链
                    const stCmp = graph._compareStoryTimes(existing, factRecord);
                    if (stCmp === null && (graph._hasExplicitFlashbackTag(factRecord) || graph._hasExplicitFlashbackTag(existing))) continue;
                    const cmp = stCmp !== null && stCmp !== 0 ? stCmp : graph._factOrderCmp(existing, factRecord);
                    if (cmp < 0) {
                        if (!latestEarlier || graph._compareStateChronology(existing, latestEarlier) > 0) {
                            latestEarlier = existing;
                        }
                    } else if (cmp > 0) {
                        if (!earliestLater || graph._compareStateChronology(existing, earliestLater) < 0) {
                            earliestLater = existing;
                        }
                    }
                }
                if (latestEarlier) {
                    graph._linkSupersessionSafe(factRecord, latestEarlier);
                } else if (earliestLater) {
                    graph._linkSupersessionSafe(earliestLater, factRecord);
                }
            }
        }
        if (factRecord.state) graph._indexFactState(factRecord);

        for (const ent of factRecord.entities) {
            if (!graph.entities.has(ent)) {
                graph.entities.set(ent, new Set());
            }
            graph.entities.get(ent).add(f.id);
        }
    }

    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    graph.recomputeCurrentStoryTime();
    // An explicit tracked roster separates scene extras from memory owners.
    const refused = [];
    const grants = epistemicGrants.filter(g => {
        if (!g) return false;
        if (graph.findExcludedNpc(g.npcId)) {
            options.onGrantDecision?.(g,'角色已被排除');
            return false;
        }
        if (explicitTracking && !graph.npcs.has(graph.resolveNpcId(g.npcId,{contextNpcs:expandedParticipants}))) {
            options.onGrantDecision?.(g,'按追踪名单建档后仍未识别该角色');
            return false;
        }
        if (options.identityProse != null && !canObserveIdentity(graph,g,eventRecord.id)) {
            options.onGrantDecision?.(g,'身份信息缺少该角色可见的依据');
            refused.push(g);
            return false;
        }
        return true;
    });
    if ((options.onNewNpcs || options.onSeedNpcs) && priorNpcs) {
        if (!explicitTracking) {
            for (const g of grants) {
                const resolved = typeof g?.npcId === 'string' ? graph.resolveNpcId(g.npcId, { contextNpcs: expandedParticipants }) : '';
                if (resolved && canTrack(resolved) && !graph.findExcludedNpc(resolved)) {
                    const ensured = graph.ensureNpc(resolved, resolved, [], { origin: 'auto' });
                    if (ensured) floorTouchedNpcs.add(ensured);
                }
            }
        } else {
            for (const g of grants) {
                const resolved = typeof g?.npcId === 'string' ? graph.resolveNpcId(g.npcId, { contextNpcs: expandedParticipants }) : '';
                if (resolved && graph.npcs.has(resolved)) floorTouchedNpcs.add(resolved);
            }
        }
        const createdIds = [...graph.npcs.keys()].filter(id => !priorNpcs.has(id));
        if (options.onSeedNpcs) {
            const seedIds = [...new Set([...createdIds, ...floorTouchedNpcs])];
            if (seedIds.length) options.onSeedNpcs(seedIds, eventRecord);
        } else if (createdIds.length && options.onNewNpcs) {
            options.onNewNpcs(createdIds, eventRecord);
        }
    }
    if (scenes.length) {
        for (const [index, scene] of scenes.entries()) {
            const local = grants.filter(g => g.segmentIndex === index);
            refused.push(...graph.applyGrants(local.map(g => ({ ...g, learnedAtMsg: event.messageId, sceneId: scene.id })),options.onGrantDecision));
            // A later observation cannot authorize an earlier TELL, but a
            // successful TELL can supply evidence for the next segment.
            options.afterSegment?.(index, scene);
        }
        return refused;
    }
    return refused.concat(graph.applyGrants(grants.map(g => ({ learnedAtMsg: eventRecord.messageId, ...g })),options.onGrantDecision));
}
