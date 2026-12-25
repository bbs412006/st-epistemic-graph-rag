import { availableSkills } from './ability_history.js';
import { getReadIndex } from './graph_read_index.js';
// Per-NPC evidence, propagation and testimony.
import { addEvidence, historyOf, knowledgeAsOf, rebuildKnowledge } from './knowledge_history.js';
import { dependsOnEvidence, sourceStamp } from './graph_primitives.js';


// Resolve dependencies at the time of the original inference/disclosure.
// Keep their raw records for swipe restoration. A subsequent lapse of memory
// must not erase a deduction made while its premises were still known.
export function _evidenceAt(graph, npc, id, floor = Infinity, stamp = null, trace = null, privateEdges = null) {
    const fact = graph.facts.get(id);
    const stored = (privateEdges || graph.knowledgeEdges.get(npc))?.get(id);
    if (!stored || !fact || fact.identityQuote === false || fact.messageId > floor || fact.authorRevoked?.includes(npc) ||
        graph.isFactSourceDeleted(fact)) return null;
    const selected = knowledgeAsOf(stored, floor);
    // An earlier capability-granting branch can be undone without deleting
    // this later observation. Check the ability at acquisition, not today.
    const skillsOK=r=>!fact.requiresAbilities?.length || r.manual ||
        !(r.sourceType==='WITNESS' || r.sourceType==='INFERRED' || (r.sourceType==='ACTOR' && fact.inferenceTarget)) ||
        fact.requiresAbilities.every(a=>availableSkills(graph.npcs.get(npc),r.learnedAtMsg).includes(a));
    // The common direct evidence case needs no history scan. When checking
    // a sender only its own version matters, never its subsequent rumors.
    if (!stamp && (!selected || (!dependsOnEvidence(selected) && !selected.conflictRumor && skillsOK(selected)))) return selected;
    if (stamp && selected && skillsOK(selected) && !dependsOnEvidence(selected) && sourceStamp(selected) === stamp) return selected;

    // Cache during this one read only. A missing premise must not make
    // verification of a chain revisit its earlier links exponentially.
    trace ??= { path: new Set(), results: new Map() };
    const { path, results } = trace;
    const key = JSON.stringify([npc, id, floor, stamp]);
    if (results.has(key)) return results.get(key);
    if (path.has(key) || path.size >= 64) return null;
    path.add(key);
    const supported = r => {
        if (!skillsOK(r)) return false;
        if (!dependsOnEvidence(r)) return true;
        if (r.verifiedSource) {
            return graph.excludedNpcs?.has(r.sourceNpc) ||
                graph._evidenceAt(r.sourceNpc, id, r.learnedAtMsg, r.verifiedSource, trace);
        }
        return r.basisFactIds.every(basis => basis !== id &&
            graph._evidenceAt(npc, basis, r.learnedAtMsg, null, trace, privateEdges));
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

export function forgetKnowledge(graph, npcId, factId, floor) {
    const id = graph.resolveNpcId(npcId);
    const fact = graph.resolveFactRef(factId);
    if (!Number.isInteger(floor) || floor < 0 || !fact || !graph.knowledgeAt(id, fact.id, floor)) return false;
    const edges = graph.knowledgeEdges.get(id);
    edges.set(fact.id, addEvidence(edges.get(fact.id), {
        factId: fact.id, learnedAtMsg: floor, forgotten: true, confidence: 0, manual: true
    }));
    graph.unconsolidateEpisodesTouching?.({ factIds: [fact.id] });
    graph.invalidateChaptersByFactIds(new Set([fact.id]), id);
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

export function applyGrants(graph, grants, onDecision) {
    // A teller or inference basis may be accepted later in the same batch.
    // Report only the final attempt, keeping the original boolean contract.
    const outcomes=onDecision ? new Map() : null;
    let pending = grants;
    while (pending.length) {
        const unresolved = pending.filter(grant => {
            if (!outcomes) return !graph.grantKnowledge(grant);
            const outcome={};
            outcomes.set(grant,outcome);
            return !graph.grantKnowledge(grant,null,outcome);
        });
        if (unresolved.length === pending.length) break;
        pending = unresolved;
    }
    if (outcomes) for (const [grant,outcome] of outcomes) onDecision(grant,outcome.reason,outcome);
    return pending;
}

const REMOTE_COMM_RE = /电话|致电|通话|来电|接听|拨打|拨通|挂断|听筒|那头|语音|短讯|短信|私信|微信|消息|发信|发函|邮件|传音|连线|视频通话/;

/**
 * 授予某个 NPC 对某条原子事实的认知边（含 ACTOR 豁免、单回合多场景/远程通讯放行、防穿透拆层门控与单调边优先级）
 */
export function grantKnowledge(graph, {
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
    conflictRumor = null,
    remote = false
}, expectedSource = null, outcome = null) {
    const fact = graph.resolveFactRef(factId);
    const resolvedFactId = fact?.id;
    learnedAtMsg ??= fact?.messageId;
    const ev = fact ? graph.events.get(fact.eventId) : null;
    const scene = sceneId ? graph.events.get(sceneId) : null;
    const presenceAtLearn = Number.isFinite(learnedAtMsg) ? graph.messagePresence.get(learnedAtMsg) : null;
    const sceneRoster = scene
        ? [...new Set([...(Array.isArray(scene.participants) ? scene.participants : []), ...(Array.isArray(scene.earlierParticipants) ? scene.earlierParticipants : [])])]
        : null;
    const grantContextNpcs = sceneRoster || [
        ...(Array.isArray(ev?.participants) ? ev.participants : []),
        ...(Array.isArray(ev?.earlierParticipants) ? ev.earlierParticipants : []),
        ...(presenceAtLearn ? [...presenceAtLearn] : [])
    ];
    const resolvedNpc = graph.resolveNpcId(npcId, { contextNpcs: grantContextNpcs, floor: learnedAtMsg });
    const resolvedSourceNpc = sourceNpc ? graph.resolveNpcId(sourceNpc, { contextNpcs: grantContextNpcs, floor: learnedAtMsg }) : null;

    if (outcome) Object.assign(outcome,{npcId:resolvedNpc,factId:resolvedFactId,sourceType});
    function deny(reason) {
        if (outcome) outcome.reason=reason;
        return false;
    }
    if (!fact || !resolvedNpc || !Number.isFinite(learnedAtMsg) || fact.messageId > learnedAtMsg) return deny(!fact ? '引用的事实不存在' : !resolvedNpc ? '角色无法识别' : '知情楼层无效或早于事实');
    if (graph.archivedNpcs.has(resolvedNpc)) return deny('角色已归档');
    // An author correction remains in force across replays and later TELLs.
    if (fact.authorRevoked?.includes(resolvedNpc) || fact.identityQuote === false) return deny(fact.identityQuote===false ? '身份缺少原文证明' : '已人工撤销该角色的知情权');
    if (scene && Number.isInteger(scene.segmentIndex)) {
        if (scene.messageId !== learnedAtMsg || !sceneRoster.includes(resolvedNpc)) return deny('获知楼层或所在分段不符');
        if (ev?.messageId === learnedAtMsg && fact.segmentIndex > segmentIndex) return deny('不能提前知道后段的事实');
        if (['ACTOR', 'WITNESS'].includes(sourceType) && fact.messageId === learnedAtMsg && ev !== scene) return deny('亲历或目击与事件不在同一分段');
        if (['HEARSAY','RUMOR_FALSE'].includes(sourceType) && !sceneRoster.includes(resolvedSourceNpc)) return deny('传话者未在该分段出场');
    }
    // 泛称或多人冲突别名在当前语境下无法唯一消歧时，拒绝建出「大叔」这类幽灵角色或错授他人
    if (!graph.npcs.has(resolvedNpc) && graph.isContextualAlias(resolvedNpc)) return deny('称谓无法唯一对应角色');
    if (!graph.ensureNpc(resolvedNpc)) return deny('角色被排除或无法建档');

    const required = fact.requiresAbilities || [];
    const needsCue = Boolean(fact.subtle) || required.length > 0;
    const needsPresenceOrSource = needsCue || Boolean(fact.isSecret);
    const isBackfill = Boolean(ev?.backfill);
    const resolvedBasisIds = Array.isArray(basisFactIds)
        ? basisFactIds.map(id => graph.resolveFactRef(id)?.id ?? id)
        : [];
    const inEarlierParticipants = Array.isArray(ev?.earlierParticipants) && ev.earlierParticipants.includes(resolvedNpc);

    let verifiedSource;
    if (sourceType === 'ACTOR') {
        if (!isBackfill) {
            if (learnedAtMsg !== fact.messageId) return deny('亲历时间与事件楼层不符');
            if (!ev?.participants?.includes(resolvedNpc) && !inEarlierParticipants) {
                const npcEntry = graph.npcs.get(resolvedNpc);
                const surfaceForms = [
                    resolvedNpc,
                    npcEntry?.name,
                    ...(Array.isArray(npcEntry?.aliases) ? npcEntry.aliases : [])
                ].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim().toLowerCase());
                const entityHit = Array.isArray(fact.entities) && fact.entities.some(e => {
                    if (typeof e !== 'string') return false;
                    const lower = e.trim().toLowerCase();
                    return graph.resolveNpcId(e, { contextNpcs: grantContextNpcs, floor: learnedAtMsg }) === resolvedNpc || surfaceForms.includes(lower);
                });
                const contentLower = typeof fact.content === 'string' ? fact.content.toLowerCase() : '';
                const contentHit = surfaceForms.some(form => contentLower.includes(form));
                const isRemoteComm = remote === true || REMOTE_COMM_RE.test(fact.content || '') || REMOTE_COMM_RE.test(ev?.summary || '');

                let isMultiSceneActor = false;
                if (!fact.isSecret && !fact.inferenceTarget && !required.length && entityHit && contentHit) {
                    const inUserMsgPresent = Array.isArray(ev?.userMsgPresent) && ev.userMsgPresent.includes(resolvedNpc);
                    const evFacts = [...(graph.factsByFloor?.get(fact.messageId) || [])]
                        .map(id => graph.facts.get(id))
                        .filter(f => f && f.eventId === ev?.id);
                    const hasCoPresentOther = evFacts.length >= 2 && Array.isArray(fact.entities) && fact.entities.some(e => {
                        if (typeof e !== 'string' || !e.trim()) return false;
                        const otherId = graph.resolveNpcId(e.trim(), { contextNpcs: grantContextNpcs, floor: learnedAtMsg });
                        if (!otherId || otherId === resolvedNpc || ev?.participants?.includes(otherId)) return false;
                        return (Array.isArray(ev?.userMsgPresent) && ev.userMsgPresent.includes(otherId)) ||
                            (Array.isArray(ev?.earlierParticipants) && ev.earlierParticipants.includes(otherId));
                    });
                    if (inUserMsgPresent || hasCoPresentOther) isMultiSceneActor = true;
                }

                if (!((entityHit || contentHit) && isRemoteComm) && !isMultiSceneActor) return deny('未核实当时在场或远程参与');
            }
        }
        if (fact.inferenceTarget && !required.every(a => availableSkills(graph.npcs.get(resolvedNpc),learnedAtMsg).includes(a))) {
            return deny('事发时不具备所需能力');
        }
    } else if (sourceType === 'WITNESS') {
        const isPresentInTurn = Boolean(ev?.participants?.includes(resolvedNpc) || inEarlierParticipants);
        // Tracking a person in an inline or background response never
        // proves attendance. Backfill validates each original independently.
        if (!isBackfill && (ev?.deltaStamp || Array.isArray(ev?.trackedNpcs)) &&
            learnedAtMsg === fact.messageId && !isPresentInTurn) return deny('事件发生时不在场');
        if (!required.every(a => availableSkills(graph.npcs.get(resolvedNpc),learnedAtMsg).includes(a))) return deny('事发时不具备所需能力');
        if (needsPresenceOrSource && !isBackfill) {
            if (learnedAtMsg === fact.messageId) {
                if (!isPresentInTurn) return deny('缺少当时在场证明');
            } else {
                const floorEv = getReadIndex(graph).getEventsAtFloor(learnedAtMsg).find(
                    e => !e.npcRepair &&
                        (e.participants?.includes(resolvedNpc) || e.earlierParticipants?.includes(resolvedNpc))
                );
                if (!floorEv || typeof noticedCue !== 'string' || !noticedCue.trim()) return deny(!floorEv ? '获知时没有在场证明' : '获知时缺少观察线索');
            }
        }
        if (needsCue && (typeof noticedCue !== 'string' || !noticedCue.trim())) return deny('隐蔽事实缺少观察线索');
    } else if (sourceType === 'HEARSAY' || sourceType === 'RUMOR_FALSE') {
        const source = graph.knowledgeEdges.get(resolvedSourceNpc)?.get(resolvedFactId);
        const srcEdge = graph._evidenceAt(resolvedSourceNpc, resolvedFactId, learnedAtMsg, expectedSource);
        if (expectedSource && !srcEdge) return deny('无法核实传话者当时掌握的版本');
        if (srcEdge && resolvedSourceNpc !== resolvedNpc) verifiedSource = sourceStamp(srcEdge);
        // A retelling can use only the version available at its own floor.
        if (source && !srcEdge) return deny('传话者当时未掌握该事实');
        if (srcEdge?.distortedContent && (typeof distortedContent !== 'string' ||
            !distortedContent.trim() || distortedContent.trim() === fact.content.trim())) {
            distortedContent = srcEdge.distortedContent;
        }
        if (needsPresenceOrSource) {
            if (!resolvedSourceNpc || resolvedSourceNpc === resolvedNpc) return deny('私密事实缺少独立传话者');
            const srcHasFact = srcEdge && (srcEdge.learnedAtMsg ?? fact.messageId) <= learnedAtMsg;
            if (!srcHasFact) {
                if (sourceType === 'RUMOR_FALSE') {
                    let hasOriginalHolder = false;
                    for (const npc of graph.knowledgeEdges.keys()) {
                        const e = graph._evidenceAt(npc, resolvedFactId, learnedAtMsg);
                        if (e && ['ACTOR', 'WITNESS', 'INFERRED'].includes(e.sourceType)) {
                            hasOriginalHolder = true;
                            break;
                        }
                    }
                    const srcPresent = graph.messagePresence.get(learnedAtMsg)?.has(resolvedSourceNpc) ||
                        Array.from(graph.events.values()).some(
                            e => !e.npcRepair && e.messageId === learnedAtMsg && e.participants?.includes(resolvedSourceNpc)
                        );
                    if (hasOriginalHolder || !srcPresent) return deny('无法核实谣言来源或在场情况');
                } else {
                    return deny('传话者当时未掌握该私密事实');
                }
            }
        }
    } else if (sourceType === 'INFERRED') {
        if (!required.every(a => availableSkills(graph.npcs.get(resolvedNpc),learnedAtMsg).includes(a))) return deny('推断时不具备所需能力');
        if (!resolvedBasisIds.length ||
            !resolvedBasisIds.every(id => id !== resolvedFactId && graph._evidenceAt(resolvedNpc, id, learnedAtMsg))) {
            return deny('推断依据为空、自指或当时未知');
        }
        fact.inferenceTarget = true;
    } else {
        return deny('不支持的获知方式');
    }

    const npcEdges = graph.knowledgeEdges.get(resolvedNpc);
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
    if (outcome) outcome.existing=!!existing;
    if (existing && (existing.distortedContent !== next.distortedContent || existing.sourceType !== next.sourceType)) {
        graph.invalidateChaptersByFactIds(new Set([resolvedFactId]), resolvedNpc);
    }
    // Codex #1 (P1): 新增或替换认知边后立即失效派生事件段缓存，防止旧标题残留已替换前的词项
    graph.graphVersion++;
    graph._episodeCache?.clear?.();
    return true;
}

/**
 * 角色间信息传递：NPC A 将某条自己已知的事实（或局部/失真版本）告知 NPC B
 */
export function propagateFact(graph, {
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
}, outcome=null) {
    const context = scene ? { contextNpcs: scene.participants } : null;
    const from = graph.resolveNpcId(fromNpcId, context);
    const to = graph.resolveNpcId(toNpcId, context);
    const fact = graph.resolveFactRef(factId);
    const resolvedFactId = fact?.id ?? factId;

    const senderEdges = graph.knowledgeEdges.get(from);
    if (outcome) Object.assign(outcome,{npcId:to,factId:resolvedFactId});
    if (!senderEdges || !senderEdges.has(resolvedFactId)) {
        if (outcome) outcome.reason='传话者自身没有该条记忆';
        throw new Error(`违规传递：角色 [${from}] 自身并不知道事实 [${resolvedFactId}]，无法向 [${to}] 传递`);
    }

    const sender = graph._evidenceAt(from, resolvedFactId, learnedAtMsg ?? currentMsgId ?? Infinity);
    if (!sender) {
        if (outcome) outcome.reason='传话时没有可用的来源记忆';
        return false;
    }
    if (requireCoPresence && !remote) {
        const msgId = currentMsgId ?? learnedAtMsg;
        const present = scene ? new Set(scene.participants) : graph.messagePresence.get(msgId);
        if (!present || !present.has(from) || !present.has(to)) {
            if (outcome) outcome.reason='传话双方未在同一场景中出现，且未指定远程传递';
            return false;
        }
    }

    return graph.grantKnowledge({
        npcId: to,
        factId: resolvedFactId,
        sourceType: isFalseRumor ? 'RUMOR_FALSE' : 'HEARSAY',
        sourceNpc: from,
        learnedAtMsg: learnedAtMsg ?? currentMsgId ?? sender.learnedAtMsg,
        confidence,
        distortedContent: partialOrDistortedText || sender.distortedContent
    },null,outcome);
}

export function tell(graph, {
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
    return graph.propagateFact({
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
