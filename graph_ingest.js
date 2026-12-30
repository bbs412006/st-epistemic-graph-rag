import { hasIdentityEvidence } from './character_identity.js';
import { appendWriteAudit, auditFactOwners, auditWrite, createWriteAudit, grantDecisionLogger } from './write_audit.js';
import { completeEncounter } from './story_roles.js';
import { completePlayerEvidence, secondPersonId } from './grant_review.js';
import { routeSceneFacts } from './fact_policy.js';
import { previousStorage } from './turn_proofs.js';
import { explicitLie, soloAction } from './action_evidence.js';
// One evidence-checked writer for inline, continued and silent replies.
// Host-dependent operations are supplied by the adapter for this turn.
import {applyTurnRoles, floorRelationStamp} from './role_turn.js';
import { applyStoryBeliefs } from './perspective_beliefs.js';
import {pairedPlayer,matchesTurn,realtimeEventAt} from './turn_identity.js';
import {extractTransAmTimeFromText,restoreTransAmLabels,normalizeGraphMarkup,stripPrivatePanels,GRAPH_BLOCKS_RE} from './transam_bridge.js';
import {findRealtimeCoveredFloors} from './ghost_hide.js';
import { commitmentAnchor, readTransAmCalendar, extractQueryFloorText } from './story_filter.js';
import { extractJsonPayload, extractLastJsonPayload, salvageTruncatedDeltaJson } from './model_json.js';
import { npcGrantVerifier } from './backfill_evidence.js';
import { floorStamp, isReadableChatRow, rowData } from './floor_source.js';
import { includesQuote } from './quote_match.js';
import { applyCommitmentChanges } from './commitment_extraction.js';
import { reservedPersonaId } from './persona_identity.js';
import { isDefectGrantReason } from './evidence_policy.js';
import { cleanAddressForm, isManualAddressLocked, relationLabels } from './relation_evidence.js';

// Check the original response before filling in omitted presence or merging
// continuations. P29 explicitly asks for all four arrays on a quiet turn.
function confirmsNoNewFacts(payload, silent = false) {
    const empty = value => Array.isArray(value) && value.length === 0;
    const roster = value => Array.isArray(value) && value.every(name => typeof name === 'string' && name.trim());
    if (!empty(payload.facts) || !empty(payload.grants) ||
        (payload.commitments !== undefined && !empty(payload.commitments)) ||
        (payload.present !== undefined && !roster(payload.present)) ||
        (payload.userPresent !== undefined && !roster(payload.userPresent))) return false;
    if (payload.noNewFacts !== undefined) return payload.noNewFacts === true;
    return silent || (roster(payload.present) && roster(payload.userPresent));
}

function _giBindSegmentEvidence({
    payload, messageId, targetGraph, options, row, protagonistId, normalizeRoleName,
    sourceText, usableFacts, rawGrants, segments, autoCommitments, turnEvidence
}) {
    const verifyGrant = [], commitments = [];
    const collectCommitments = autoCommitments && payload.commitments?.length;
    const turnRoster = [
        ...(Array.isArray(payload.present) ? payload.present : []),
        ...(Array.isArray(payload.participants) ? payload.participants : []),
        ...(Array.isArray(payload.earlierPresent) ? payload.earlierPresent : []),
        ...(Array.isArray(payload.earlierParticipants) ? payload.earlierParticipants : []),
        ...(Array.isArray(payload.trackedNpcs) ? payload.trackedNpcs : [])
    ].map(normalizeRoleName).filter(Boolean);
    for (const [i, part] of (options.personaParts || [{ payload, prose: sourceText }]).entries()) {
        const changes = collectCommitments && part.payload?.commitments;
        const hasChanges = Array.isArray(changes) && changes.length;
        if (!part.payload?.grants?.length && !hasChanges) continue;
        const prose = part.evidence ?? turnEvidence(part.prose, messageId).prose;
        if (hasChanges && prose) commitments.push({ i, changes, prose, ids: part.ids });
        if (part.payload?.grants?.length) {
            const partRoster = [
                ...turnRoster,
                ...(Array.isArray(part.payload?.present) ? part.payload.present : []),
                ...(Array.isArray(part.payload?.participants) ? part.payload.participants : []),
                ...(Array.isArray(part.payload?.earlierPresent) ? part.payload.earlierPresent : []),
                ...(Array.isArray(part.payload?.earlierParticipants) ? part.payload.earlierParticipants : [])
            ].map(normalizeRoleName).filter(Boolean);
            const presentRoster = [
                ...(Array.isArray(part.payload?.present) ? part.payload.present : (Array.isArray(payload.present) ? payload.present : [])),
                ...(Array.isArray(part.payload?.participants) ? part.payload.participants : (Array.isArray(payload.participants) ? payload.participants : [])),
                ...(Array.isArray(part.payload?.earlierPresent) ? part.payload.earlierPresent : (Array.isArray(payload.earlierPresent) ? payload.earlierPresent : [])),
                ...(Array.isArray(part.payload?.earlierParticipants) ? part.payload.earlierParticipants : (Array.isArray(payload.earlierParticipants) ? payload.earlierParticipants : []))
            ].map(normalizeRoleName).filter(Boolean);
            if (protagonistId && !presentRoster.includes(protagonistId) &&
                part.payload.grants.some(g => normalizeRoleName(g?.npcId) === protagonistId && ['ACTOR', 'WITNESS'].includes(g?.sourceType)) &&
                (includesQuote(prose, protagonistId) || /(?:你(?!们)|我(?!们)|(?<![其无别])他(?![们人日处方乡辈])|(?<![其])她(?!们)|\byou\b|\bI\b)/iu.test(prose))) {
                presentRoster.push(protagonistId);
                if (!partRoster.includes(protagonistId)) partRoster.push(protagonistId);
            }
            const rawSpeaker = isReadableChatRow(row) && typeof row.name === 'string'
                ? normalizeRoleName(row.name)
                : '';
            const speakerNpc = rawSpeaker && rawSpeaker !== protagonistId &&
                !/^(?:旁白|assistant|system|narrator)$/iu.test(rawSpeaker) ? rawSpeaker : '';
            const extraAliases = new Map();
            const rawAliasObj = part.payload?.aliases || payload.aliases;
            if (rawAliasObj && typeof rawAliasObj === 'object' && !Array.isArray(rawAliasObj)) {
                const knownLower = new Set([
                    ...partRoster,
                    ...(targetGraph?.npcs ? [...targetGraph.npcs.keys()] : [])
                ].map(n => String(n || '').trim().toLowerCase()).filter(Boolean));
                for (const [ownerRaw, listVal] of Object.entries(rawAliasObj)) {
                    const owner = normalizeRoleName(ownerRaw);
                    if (!owner || (!partRoster.includes(owner) && !targetGraph?.npcs?.has(owner))) continue;
                    const ownerLower = owner.toLowerCase();
                    const candidates = (Array.isArray(listVal) ? listVal : (typeof listVal === 'string' ? [listVal] : []))
                        .map(v => (typeof v === 'string' ? v.trim() : ''))
                        .filter(al => al.length >= 2 && al.length <= 20 &&
                            !reservedPersonaId(targetGraph, al) &&
                            !targetGraph?.isContextualAlias?.(al) &&
                            al.toLowerCase() !== ownerLower &&
                            !knownLower.has(al.toLowerCase()) &&
                            includesQuote(prose, al));
                    if (candidates.length) extraAliases.set(owner, [...new Set(candidates)]);
                }
            }
            verifyGrant[i] = npcGrantVerifier(prose, targetGraph, partRoster, {
                presentRoster,
                speakerNpc,
                extraAliases,
                isUserMessage: Boolean(row?.is_user),
                sceneFacts: usableFacts
            });
        }
    }
    const factByRef = new Map(usableFacts.map(f => [String(f.id ?? '').trim(), f]));
    const conflicts = new Map();
    for (const [i, g] of rawGrants.entries()) {
        if (!g || typeof g !== 'object') continue;
        if (!normalizeRoleName(g.npcId)) continue;
        const ref = String(g.factId ?? '').trim();
        const fact = factByRef.get(ref) || targetGraph.resolveFactRef(ref);
        const issue = verifyGrant[segments ? g.segmentIndex : 0]?.(g, fact);
        if (issue) {
            const hasQuote = typeof g.quote === 'string' && Boolean(g.quote.trim());
            conflicts.set(i, { npcId: g.npcId, factId: ref, issue, hasQuote, isDefect: isDefectGrantReason(issue) });
        }
    }
    return { commitments, conflicts };
}

function _giApplySupplementalAndReport({
    payload, original, rawFacts, rawGrants, normalizedFacts, cleanedGrants, cleanedParticipants, cleanedEarlierPresent,
    routed, noNewFacts, invalidGrants, originalGrants, beforeNpcs, messageId, eventId, eventStoryTime,
    targetGraph, options, adapter, player, rawChat, sourceText, identityProse, segments, silentParts,
    commitments, conflicts, refused, idMap, retainedBeliefs, audit, decisions, logLocal,
    asPersona, normalizeRoleName, isFilteredCardTitle, hasRealOtherNpc
}) {
    const { turnEvidence } = adapter;
    const events = targetGraph.events;
    const deltaContext = [...new Set([...cleanedParticipants, ...cleanedEarlierPresent].map(p => targetGraph.resolveNpcId(p)).filter(Boolean))];
    const promotedAliases = [];
    if (payload.aliases && typeof payload.aliases === 'object' && !Array.isArray(payload.aliases) && typeof targetGraph.recordAliasCandidate === 'function') {
        for (const [rawNpc, rawAliasVal] of Object.entries(payload.aliases)) {
            const resolvedOwner = targetGraph.resolveNpcId(rawNpc, { contextNpcs: deltaContext });
            if (!targetGraph.npcs.has(resolvedOwner)) continue;
            const list = Array.isArray(rawAliasVal) ? rawAliasVal : (typeof rawAliasVal === 'string' ? [rawAliasVal] : []);
            for (const rawAlias of list) {
                if (typeof rawAlias !== 'string' || !rawAlias.trim() || isFilteredCardTitle(rawAlias) || reservedPersonaId(targetGraph, rawAlias)) continue;
                const res = targetGraph.recordAliasCandidate(resolvedOwner, rawAlias.trim(), messageId, { prose: identityProse });
                if (res?.status === 'address_skipped') continue;
                if (res?.status === 'promoted') promotedAliases.push({ npcId: resolvedOwner, alias: res.alias });
            }
        }
    }
    for (const row of retainedBeliefs || []) targetGraph.recordBelief(row);
    if (adapter.allowBeliefs) for (const part of silentParts) {
        if (!part.payload.beliefs?.length) continue;
        const partPresent = [
            ...(Array.isArray(part.payload.present || part.payload.participants) ? (part.payload.present || part.payload.participants) : []),
            ...(Array.isArray(part.payload.earlierPresent || part.payload.earlierParticipants) ? (part.payload.earlierPresent || part.payload.earlierParticipants) : [])
        ];
        const participants = partPresent.map(normalizeRoleName)
            .filter(name => cleanedParticipants.includes(name) || cleanedEarlierPresent.includes(name))
            .map(name => targetGraph.resolveNpcId(name, { contextNpcs: deltaContext }));
        const beliefs = applyStoryBeliefs(targetGraph, part.payload.beliefs, {
            floor: messageId, participants, prose: part.evidence, idMap, sceneId: eventId
        });
        if (beliefs && options.report) options.report.beliefChanges = (options.report.beliefChanges || 0) + beliefs;
    }
    const resolveRelParty = rawName => {
        const s = typeof rawName === 'string' ? rawName.trim() : '';
        if (!s || isFilteredCardTitle(s)) return '';
        return asPersona(s) || targetGraph.resolveNpcId(s, { contextNpcs: deltaContext });
    };
    const guardManualAddrRows = rows => Array.isArray(rows) ? rows.map(row => {
        if (!row || typeof row !== 'object' || !row.addressAs) return row;
        const fromId = resolveRelParty(row.from ?? row.npc ?? row.npcId);
        const toId = resolveRelParty(row.to ?? row.target);
        if (fromId && toId && isManualAddressLocked(targetGraph, fromId, toId, messageId)) {
            const { addressAs: _omit, ...rest } = row;
            return rest;
        }
        return row;
    }) : rows;
    const rawRoleParts = options.roleParts || options.personaParts;
    const guardedParts = Array.isArray(rawRoleParts) ? rawRoleParts.map(part =>
        part?.payload?.relations ? { ...part, payload: { ...part.payload, relations: guardManualAddrRows(part.payload.relations) } } : part
    ) : rawRoleParts;
    const guardedPayload = Array.isArray(payload.relations)
        ? { ...payload, relations: guardManualAddrRows(payload.relations) }
        : payload;
    const roleOutcome = applyTurnRoles(targetGraph, messageId, {
        payload: guardedPayload, normalizedFacts, sourceText, turnEvidence, player, rawChat, deltaContext, isFilteredCardTitle,
        idMap, eventId, parts: guardedParts, audit,
        onNewNpc: options.onNewNpcs ? (id => options.onNewNpcs([id], events.get(eventId))) : null,
        onSeedNpc: options.onSeedNpcs ? (id => options.onSeedNpcs([id], events.get(eventId))) : null
    });
    const { profileUpdatedCount, profileProse } = roleOutcome;
    let relationUpdatedCount = roleOutcome.relationUpdatedCount;
    if (Array.isArray(guardedPayload.relations) && guardedPayload.relations.length) {
        const addrIronyRe = /开玩笑|戏称|嘲讽|讥讽|反讽|挖苦|假装|佯装|演戏|学着|模仿|如果|假如|倘若|不再|拒绝|别叫|不要叫|不准叫|禁止|从前|曾经|原本|以前/u;
        const protagonistId = targetGraph.personaIdAtFloor?.(messageId);
        const prevUserRow = rawChat?.[messageId - 1];
        const prevUserText = (protagonistId && player?.userStamp && prevUserRow?.is_user)
            ? stripPrivatePanels(rowData(prevUserRow).text || '')
            : '';
        const proseLines = String(profileProse || '').split(/(?<=[。！？!\n])/u).map(s => s.trim()).filter(Boolean);
        for (const rel of guardedPayload.relations) {
            const addr = cleanAddressForm(rel?.addressAs || '');
            if (!addr) continue;
            const fromId = resolveRelParty(rel.from ?? rel.npc ?? rel.npcId);
            const toId = resolveRelParty(rel.to ?? rel.target);
            if (!fromId || !toId || fromId === toId || !targetGraph.npcs.has(fromId) || !targetGraph.npcs.has(toId)) continue;
            if (targetGraph.isNpcArchived?.(fromId) || targetGraph.isNpcArchived?.(toId) ||
                targetGraph.findExcludedNpc?.(fromId) || targetGraph.findExcludedNpc?.(toId)) continue;
            if (isManualAddressLocked(targetGraph, fromId, toId, messageId)) continue;
            const fromLabels = relationLabels(targetGraph, fromId);
            const toLabels = relationLabels(targetGraph, toId);
            if (fromLabels.includes(addr)) continue;
            const curAddr = String(targetGraph.getNpcRelationsAtFloor?.(fromId, messageId, false)?.[toId]?.addressAs || '').trim();
            if (curAddr === addr) continue;

            let evidenceLine = '';
            // Path A: Protagonist directly used addressAs in preceding user message
            if (fromId === protagonistId && prevUserText && includesQuote(prevUserText, addr) && !addrIronyRe.test(prevUserText)) {
                const toPresentOrNamed = deltaContext.includes(toId) || toLabels.some(lbl => lbl.length >= 2 && prevUserText.includes(lbl));
                if (toPresentOrNamed) evidenceLine = prevUserText.slice(0, 240);
            }
            // Path B: Evidenced directly in current floor prose for co-present parties
            if (!evidenceLine && deltaContext.includes(fromId) && proseLines.length) {
                const relEv = typeof rel.evidence === 'string' ? rel.evidence.trim() : '';
                const hit = proseLines.find(line => {
                    if (!includesQuote(line, addr) || addrIronyRe.test(line)) return false;
                    if (relEv && !includesQuote(line, relEv) && !includesQuote(relEv, line)) return false;
                    const hasFrom = fromLabels.some(lbl => lbl.length >= 2 && line.includes(lbl)) ||
                        (fromId === protagonistId && /你(?!们)/u.test(line));
                    if (!hasFrom) return false;
                    const hasTo = toLabels.some(lbl => lbl.length >= 2 && line.includes(lbl)) ||
                        (toId === protagonistId && /你(?!们)/u.test(line)) ||
                        (deltaContext.length === 2 && deltaContext.includes(toId));
                    if (!hasTo) return false;
                    return /(?:改口|称呼?|唤|喊|叫)/u.test(line) || /[“「『"]/u.test(line);
                });
                if (hit) evidenceLine = hit.slice(0, 240);
            }
            if (!evidenceLine) continue;
            const upd = targetGraph.updateNpcRelation(fromId, toId, { addressAs: addr }, {
                floor: messageId,
                source: 'story',
                evidence: evidenceLine,
                originEvent: eventId
            });
            if (upd?.changed) relationUpdatedCount++;
        }
    }
    const mainEvent = events.get(eventId);
    const floorRow = Array.isArray(rawChat) ? rawChat[messageId] : null;
    if (mainEvent && isReadableChatRow(floorRow) &&
        !options.partialDelta && !options.incompleteExtraction && !options.hybridLight) {
        mainEvent.relationReviewStamp = floorRelationStamp(targetGraph, mainEvent, floorRow, profileProse);
    }
    let commitmentUpdatedCount = 0;
    for (const { i, changes, prose, ids } of commitments) {
        const contextNpcs = segments?.[i]?.participants || deltaContext;
        const resolvePerson = name => {
            if (!name || isFilteredCardTitle(name)) return '';
            const key = asPersona(name) || targetGraph.resolveNpcId(name, { contextNpcs });
            return key && targetGraph.npcs.has(key) ? key : '';
        };
        const factIds = ids ? new Map([...ids].map(([k, v]) => [k, idMap.get(v) || v])) : idMap;
        commitmentUpdatedCount += applyCommitmentChanges(targetGraph, changes, {
            floor: messageId, storyTime: segments?.[i]?.timestamp || eventStoryTime || commitmentAnchor(options.personaParts?.[i]?.prose || sourceText),
            contextNpcs, resolvePerson, prose, factIds, source: 'realtime', report: options.report
        });
    }
    if (profileProse && normalizedFacts.length && !options.partialDelta && !segments?.length) {
        const local = targetGraph.reconcileAttribution(() => profileProse, { floor: messageId, audit: false, onRepair: logLocal });
        if (local.repaired && options.report) options.report.addedGrants = (options.report.addedGrants || 0) + local.repaired;
    }
    if (options.report && typeof options.report === 'object') {
        if (routed) {
            const kept = new Set(rawFacts);
            for (const f of original.facts) if (!kept.has(f)) {
                auditWrite(audit, targetGraph, messageId, { factId: f?.id }, '事实筛选', '已略过',
                    '仅作场景或在场约束，不单独建记忆', false, { local: true });
            }
        }
        for (const [i, g] of rawGrants.entries()) {
            const ref = String(g?.factId ?? '').trim();
            const issue = conflicts.get(i)?.issue || (!normalizeRoleName(g?.npcId) ? '获知者缺失或无法绑定本楼角色' :
                hasRealOtherNpc && isFilteredCardTitle(g.npcId) ? '群像卡标题不作为角色' : '');
            if (!issue) continue;
            const factId = idMap.get(ref) || targetGraph.resolveFactRef(ref)?.id;
            auditWrite(audit, targetGraph, messageId, { factId: factId || ref, npcId: g?.npcId, sourceType: g?.sourceType, sourceNpc: g?.sourceNpc },
                '引文核验', '未写入', issue, true, { local: !factId });
        }
        if (payload.grants !== undefined && !Array.isArray(payload.grants)) {
            auditWrite(audit, targetGraph, messageId, null, '授权解析', '未写入', '返回的 grants 不是数组');
        }
        appendWriteAudit(audit, decisions);
        auditFactOwners(audit, targetGraph, normalizedFacts.map(f => f.id), messageId);
        const unbound = (options.personaParts || [{ payload }]).reduce((sum, p) => sum + (Number.isSafeInteger(p.payload?.unboundThreads) ? p.payload.unboundThreads : 0), 0);
        if (unbound > 0) options.report.unboundThreads = unbound;
        if (payload.grants?.length > originalGrants) options.report.directProofs = payload.grants.length - originalGrants;
        if (routed) options.report.sceneFiltered = original.facts.length - rawFacts.length;
        options.report.noNewFacts = noNewFacts;
        // A rejected sibling does not license replacing already verified
        // claims. The review below can still request the specific omission.
        options.report.hadDelta = (!options.partialDelta && normalizedFacts.length > 0) || noNewFacts ||
            (!rawFacts.length && cleanedGrants.length > 0 && !invalidGrants && !refused.length && !options.partialDelta);
        options.report.ingestedFacts = (options.report.ingestedFacts || 0) + normalizedFacts.length;
        if (payload._rejectedFactCount) options.report.rejectedFacts = Math.max(options.report.rejectedFacts || 0, payload._rejectedFactCount);
        options.report.refusedGrants = (options.report.refusedGrants || 0) + refused.length + conflicts.size;
        // Only ability-based refusals can be retried after lorebook sync.
        if (conflicts.size) options.report.refusedEvidence = [...conflicts.values()];
        // One-turn review evidence only. Never persist the quoted text.
        options.report.witnessEvidence = cleanedGrants.filter(g => g.sourceType === 'WITNESS' &&
            typeof g.quote === 'string' && !g.distortedContent && !refused.includes(g) &&
            targetGraph.knowledgeAt(g.npcId, g.factId, messageId)?.sourceType === 'WITNESS')
            .map(({ npcId, factId, quote }) => ({ npcId, factId, quote }));
        options.report.acceptedGrants = Math.max(0, cleanedGrants.length - refused.length);
        options.report.refusedGrantObjects = refused;
        options.report.eventId = eventId;
        options.report.storyTime = eventStoryTime;
        options.report.participants = cleanedParticipants.filter(p => typeof p === 'string' && p.trim());
        options.report.trackedNpcs = Array.isArray(mainEvent?.trackedNpcs)
            ? mainEvent.trackedNpcs.filter(p => typeof p === 'string' && p.trim())
            : [];
        options.report.createdNpcs = [...targetGraph.npcs.keys()].filter(id => !beforeNpcs.has(id));
        options.report.factSamples = normalizedFacts.slice(0, 3).map(f => f?.content).filter(Boolean);
        if (promotedAliases.length) options.report.promotedAliases = promotedAliases;
        if (profileUpdatedCount > 0) options.report.profileUpdatedCount = (options.report.profileUpdatedCount || 0) + profileUpdatedCount;
        if (relationUpdatedCount > 0) options.report.relationUpdatedCount = (options.report.relationUpdatedCount || 0) + relationUpdatedCount;
        if (commitmentUpdatedCount > 0) options.report.commitmentUpdatedCount = (options.report.commitmentUpdatedCount || 0) + commitmentUpdatedCount;
    }
}

function _giApplyEpisodeConsolidations({ payload, messageId, targetGraph, options, skipEmbedding, log }) {
    let appliedConsolidation = false;
    const promptedTask = options.promptedConsolidation || targetGraph._lastPromptedConsolidation || null;
    const promptedKey = promptedTask?.key || targetGraph._lastPromptedConsolidationKey || null;
    if (Array.isArray(payload.consolidations) && payload.consolidations.length > 0 && typeof targetGraph.applyEpisodeConsolidation === 'function') {
        const allowConsolidations = Boolean(options.allowConsolidations || (!options.silent && (promptedTask || promptedKey)));
        if (!allowConsolidations) {
            log('本轮未下发大事件折叠任务，已忽略未授权的 consolidations');
        } else {
            const keySep = typeof promptedKey === 'string' ? promptedKey.lastIndexOf('::') : -1;
            const expectedKnowersSig = promptedTask?.knowersSig
                || (keySep > 0 ? promptedKey.slice(0, keySep) : '');
            const allowedChildIds = Array.isArray(promptedTask?.childFactIds) && promptedTask.childFactIds.length
                ? new Set(promptedTask.childFactIds)
                : null;
            // If any prompted child's live knower signature changed mid-turn (e.g. revocation),
            // the entire prompted consolidation task is stale and must be rejected.
            const promptedStillFresh = !allowedChildIds || [...allowedChildIds].every(cid =>
                targetGraph.computeFactKnowersSignature?.(cid) === expectedKnowersSig
            );
            if (!promptedStillFresh) {
                log('待折叠事实组在生成期间发生知情权变动，已放弃本轮 consolidations');
            } else {
                for (const item of payload.consolidations) {
                    if (!item || typeof item !== 'object') continue;
                    const ep = targetGraph.applyEpisodeConsolidation({
                        ...item,
                        createdAtMsgId: messageId,
                        skipEmbedding: Boolean(skipEmbedding),
                        expectedKnowersSig,
                        allowedChildIds
                    });
                    if (ep) {
                        appliedConsolidation = true;
                        if (options.report && typeof options.report === 'object') {
                            options.report.consolidatedEpisodes = (options.report.consolidatedEpisodes || 0) + 1;
                        }
                        log('随正文合并大事件成功', ep.id, '折叠子事实=', ep.childFactIds?.length || 0);
                    }
                }
            }
        }
    }
    if (!options.silent && promptedKey) {
        if (appliedConsolidation) {
            targetGraph.consolidationAttempts?.delete(promptedKey);
        } else {
            const nextAttempt = (targetGraph.consolidationAttempts?.get(promptedKey) || 0) + 1;
            targetGraph.consolidationAttempts?.set(promptedKey, nextAttempt);
            if (nextAttempt >= 2) {
                targetGraph.consolidationCooldownKeys?.add(promptedKey);
                log('待合并大事件桶连续 2 轮未被主模型响应，已暂入冷却:', promptedKey);
            }
        }
        targetGraph._lastPromptedConsolidationKey = null;
        targetGraph._lastPromptedConsolidation = null;
    }
}

export async function ingestGraphDelta(payload,messageId,targetGraph,options,adapter) {
    const {taPresence,presetCalendar,autoCommitments,currentStoryFilter,turnEvidence,inlineSignature,
        proseSignature,canReadRealtimeReply,looksLikeCardTitleLabel,skipEmbedding,log}=adapter;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const idMap = options.idMap instanceof Map ? options.idMap : new Map();
    const requestedEventId = typeof payload.eventId === 'string' ? payload.eventId.trim() : '';
    // 删楼平移后事件 ID 可能仍含旧楼号，不能据此覆盖其它楼或归档。
    const events = targetGraph.events;
    const canonicalId = `evt_msg_${messageId}`;
    const existing = realtimeEventAt(targetGraph, messageId, requestedEventId);
    let eventId = existing?.id || (requestedEventId && !events.has(requestedEventId) ? requestedEventId : canonicalId);
    for (let i = 1; !existing && events.has(eventId); i++) eventId = `${canonicalId}_${i}`;
    const rawChat = Array.isArray(options.rawChat) ? options.rawChat : null;
    const row = rawChat?.[messageId];
    if (row?.is_user || (options.canCommit && !options.canCommit())) return false;
    const protagonistId = targetGraph.personaIdAtFloor?.(messageId);
    const protagonist = protagonistId ? targetGraph.npcs?.get(protagonistId) : null;
    const asPersona = name => targetGraph.resolvePersonaId?.(name, messageId);
    const normalizeRoleName = name => {
        if (typeof name !== 'string' || !name.trim()) return '';
        if (secondPersonId(name)) return protagonistId || '';
        const persona = asPersona(name);
        if (persona) return persona;
        return reservedPersonaId(targetGraph, name) ? '' : name.trim();
    };
    // Filter only after resolving all local IDs and checking the selected
    // prose. Continue and legacy operations may refer back across segments.
    const single=options.personaParts?.[0];
    const originalGrants=payload.grants?.length || 0;
    let localSupplement=false;
    if (!options.segments && !options.operations?.length && !options.truncated && !options.partialDelta &&
        options.sourceText && Array.isArray(payload.facts)) {
        const body=single?.evidence ?? turnEvidence(options.sourceText,messageId).prose;
        const withPlayer=completePlayerEvidence(targetGraph,payload,body,messageId);
        const completed=completeEncounter(targetGraph,withPlayer,body,{cardTitle:looksLikeCardTitleLabel(options.cardTitle)?options.cardTitle:''});
        if (completed!==payload) {
            localSupplement=withPlayer!==payload || completed.facts.length>payload.facts.length || completed.grants.length>originalGrants;
            payload=completed;
            if (single) options={...options,personaParts:[{...single,payload}]};
        }
    }
    const original=payload;
    if (!options.segments && !options.operations?.length && !options.truncated && !options.partialDelta &&
        payload.facts?.length && options.sourceText) {
        payload=routeSceneFacts(payload,options.personaParts?.[0]?.evidence ?? turnEvidence(options.sourceText,messageId).prose);
    }
    // Replayed notifications for an older save should reproduce its old
    // delta hash. Reclassifying it here would roll back author edits.
    if (payload!==original && existing?.floorStamp && existing.floorStamp===options.stamp &&
        existing.swipe===(row?.swipe_id??0)) {
        const kept=new Set(payload.facts);
        const skipped=new Set(original.facts.filter(f=>!kept.has(f)).map(f=>f.content));
        for (const id of targetGraph.factsByFloor.get(messageId) || []) {
            const fact=targetGraph.facts.get(id);
            if (fact?.eventId===existing.id && skipped.has(fact.authorOriginalContent || fact.content)) {
                payload=original;
                break;
            }
        }
    }
    const routed=payload!==original;
    const slots=routed ? new Map(original.facts.map((f,i)=>[f,i])) : null;
    const legacyPersonaGrants = Array.isArray(payload.personaGrants) && protagonistId
        ? payload.personaGrants.filter(g => g && typeof g === 'object').map(g => ({ ...g, npcId: g.npcId || protagonistId }))
        : [];
    const requestedGrants = [
        ...(Array.isArray(payload.grants) ? payload.grants : []),
        ...legacyPersonaGrants
    ];
    const rawGrants = requestedGrants.map(g => {
        if (!g || typeof g !== 'object') return g;
        const resolved = normalizeRoleName(g.npcId);
        return resolved && resolved !== g.npcId ? { ...g, npcId: resolved } : g;
    });
    if (payload.personaGrants !== undefined) {
        payload = { ...payload };
        delete payload.personaGrants;
        if (legacyPersonaGrants.length) payload.grants = rawGrants;
    }
    const rawFacts = Array.isArray(payload.facts) ? payload.facts : [];
    const noNewFacts = !options.partialDelta && !options.truncated &&
        (options.personaParts && !routed ? options.personaParts.every(part => confirmsNoNewFacts(part.payload)) :
            confirmsNoNewFacts(payload, options.silent));
    const reviewFilter = noNewFacts ? options.reviewFilter ??
        extractQueryFloorText({ mes: options.sourceText || '' }, currentStoryFilter()).filterSignature : null;
    // A model can quote a whole paragraph (including an inner panel) as
    // witnessed evidence. Such a panel is never part of a shared fact.
    const positions=[];
    const usableFacts = rawFacts.filter(f => typeof f?.content === 'string')
        .map(f => {
            const content=extractQueryFloorText({mes:f.content}).text;
            if (slots && content.trim()) positions.push(slots.get(f));
            return {...f,content};
        })
        .filter(f => f.content.trim());
    // An inline presence-only event may have already applied commitments, relations and
    // profile changes. Supplement it in place so these independent updates survive.
    const supplement = options.silent && existing?.metadataOnly &&
        matchesTurn(existing, options.source);
    if (supplement) {
        if (!payload.present?.length && !payload.participants?.length) payload.present = existing.participants;
        if (!payload.userPresent?.length) payload.userPresent = existing.userMsgPresent;
        payload.location ||= existing.location;
        payload.summary ||= existing.summary;
    }
    const supplied = payload.storyTime || payload.timestamp || payload.time;
    const sourceText = typeof options.sourceText === 'string' ? options.sourceText : '';
    const sceneTime = presetCalendar ? readTransAmCalendar(sourceText, taPresence.timelineEnabled ? '' : supplied) : '';
    const segments = options.segments;
    // 续写仅补全尾标签时更新楼层指纹，不重复写入同一分支的事实和转述。
    // Plain silent extraction has no graph markup callback. Keep its
    // evidence tied to the raw part, including when local IDs restart.
    const silentParts = options.roleParts || [];
    // Bind each claim to the body of its own continuation segment. A quote in an
    // embedded JSON block, summary, private panel or neighbouring scene is not proof.
    const { commitments, conflicts } = _giBindSegmentEvidence({
        payload, messageId, targetGraph, options, row, protagonistId, normalizeRoleName,
        sourceText, usableFacts, rawGrants, segments, autoCommitments, turnEvidence
    });
    const player = pairedPlayer(rawChat?.[messageId - 1]);
    const personalStamps = protagonist ? [protagonistId,player.userStamp] : [];
    if (payload.relations?.length) {
        // An unchanged model payload cannot keep a relationship after the
        // supporting sentence changes or moves across continuation segments.
        const passages=options.roleParts?.length ? options.roleParts : options.personaParts || [{prose:sourceText}];
        personalStamps.push(['relations',...passages.map(part=>floorStamp({
            mes:part.evidence ?? turnEvidence(part.prose || '',messageId).prose
        }))]);
    }
    if (adapter.allowBeliefs) for (const part of silentParts) {
        if (part.payload.beliefs?.length) personalStamps.push(['belief',part.segment || 0,floorStamp({mes:part.evidence})]);
    }
    for (const {i,prose} of commitments) personalStamps.push(['promise',i,floorStamp({mes:prose})]);
    const stampWith = stamps => floorStamp({
        name: String(row?.swipe_id ?? 0),
        // An edit can negate a witness without changing the model's JSON.
        // Keep the original signature when no grants contradict their source.
        mes: JSON.stringify([payload, options.operations || [], ...(sceneTime ? [sceneTime] : []), ...(segments || []), ...stamps,
            ...(conflicts.size ? [[...conflicts.keys()]] : []),
            ...(noNewFacts ? [{ reviewFilter, silent: !!options.silent, stamp: options.stamp }] : [])])
    });
    const deltaStamp = stampWith(personalStamps);
    // A duplicate notification for a pre-v3 turn has no relation stamp.
    // Accept the old hash only for the exact selected body and player pair.
    const sameSelection = () => row && options.stamp === floorStamp(row) && sourceText === rowData(row).text &&
        matchesTurn(existing,{stamp:options.stamp,swipe:row.swipe_id??0,...player});
    const sameLegacy = existing?.deltaStamp && existing.deltaStamp !== deltaStamp &&
        payload.relations?.length && !existing.sourceDeleted && sameSelection() &&
        existing.deltaStamp === stampWith(personalStamps.filter(s=>!Array.isArray(s) || s[0]!=='relations'));
    // New local evidence rules can change the computed delta while the
    // stored inline reply itself is byte-for-byte unchanged. A replay is
    // not permission to rebuild its floor and lose deletions or manual
    // knowledge. Upgraded saves are checked separately against the prose.
    const replay=localSupplement && !options.silent && !existing?.silent && existing?.deltaStamp && existing.deltaStamp!==deltaStamp &&
        !existing.sourceDeleted && !existing.partialDelta && !existing.incompleteExtraction &&
        !existing.refusedGrantCount && !existing.rejectedPairs?.length && !conflicts.size &&
        (existing.coverageComplete || existing.reviewPending || existing.noNewFacts) && options.stamp &&
        sameSelection() && inlineSignature(sourceText);
    const changedIdentity = existing?.proseStamp && existing.deltaStamp === deltaStamp &&
        existing.proseStamp !== proseSignature(sourceText) && hasIdentityEvidence(targetGraph,existing,payload,sourceText);
    if ((existing?.deltaStamp === deltaStamp && !changedIdentity) || sameLegacy || replay) {
        if (options.partialDelta && !existing.silent) {
            existing.partialDelta = true;
            delete existing.noNewFacts;
            existing.coverageComplete = false;
            for (const idx of existing.coveredPairFloors || []) targetGraph.coveredFloors.delete(idx);
            existing.coveredPairFloors = [];
        }
        if (options.report) options.report.hadDelta = !existing.partialDelta &&
            (!existing.metadataOnly || existing.silent === true || existing.noNewFacts === true);
        if (row && options.stamp && existing.floorStamp !== options.stamp) {
            existing.floorStamp = options.stamp;
            for (const id of existing.segmentIds || []) {
                const segment = events.get(id);
                if (segment?.segmentOf === existing.id) segment.floorStamp = options.stamp;
            }
            if (!existing.reviewPending && !existing.refusedGrantCount && existing.coverageComplete && existing.coveredPairFloors?.includes(messageId)) {
                targetGraph.coveredFloors.set(messageId, options.stamp);
            }
        }
        return 'duplicate';
    }
    const anchor = targetGraph.ensureBaselineTimeAnchor(rawChat || [], presetCalendar);
    const eventStoryTime = presetCalendar
        ? sceneTime
        : targetGraph.normalizeStoryTime(supplied || extractTransAmTimeFromText(sourceText))
            || anchor?.currentLabel || anchor?.baseLabel || '';
    // The original delta may already have been indexed before Continue. Its
    // public references (including short IDs) remain valid across the rebuild.
    const priorFacts = segments && existing && existing.swipe === (row?.swipe_id ?? 0) &&
        existing.userStamp === player.userStamp && existing.userSwipe === player.userSwipe
        ? [...(targetGraph.factsByFloor.get(messageId) || [])].map(id => targetGraph.facts.get(id))
            .filter(f => f && (f.eventId === existing.id || events.get(f.eventId)?.segmentOf === existing.id))
            .sort((a, b) => a.orderIndex - b.orderIndex)
        : [];
    // A continued reply rebuilds the same branch. Keep author changes made
    // on its original floor while rechecking all generated state changes.
    const sameContinuedBranch = Boolean(segments && existing && existing.swipe === (row?.swipe_id ?? 0) &&
        existing.userStamp === player.userStamp && existing.userSwipe === player.userSwipe);
    const retainedBeliefs = sameContinuedBranch ? targetGraph.beliefObservations?.filter(r =>
        r.observedAtMsg === messageId && r.source === 'manual') : null;
    const retainedAuthorEdits = new Map();
    const normalizedFacts = usableFacts.map((f,seqIndex) => {
        const rawId = typeof f.id === 'string'
            ? f.id.trim()
            : (typeof f.id === 'number' && Number.isFinite(f.id) ? String(f.id) : '');
        const seq=(slots ? positions[seqIndex] : seqIndex)+1;
        const previous = priorFacts[seq - 1];
        const retained = previous && (previous.content === f.content || previous.authorOriginalContent === f.content) &&
            (previous.segmentIndex ?? 0) === f.segmentIndex && ![...idMap.values()].includes(previous.id);
        if (retained && (previous.authorOriginalContent || previous.authorRevoked?.length || previous.narratorChoice || previous.narratorBackground)) {
            retainedAuthorEdits.set(previous.id, previous);
        }
        const hasUniquePrefix = /^(?:fact_turn_|turn_|eg-backfill:)/.test(rawId);
        let finalId = retained ? previous.id : rawId;
        if (!retained && (!finalId || !hasUniquePrefix || targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId))) {
            const safeBase = (rawId || `f${seq}`).replace(/[^A-Za-z0-9_-]/g, '_');
            finalId = `turn_${messageId}_${seq}_${safeBase}`;
            while (targetGraph.facts.has(finalId) || [...idMap.values()].includes(finalId)) {
                finalId += '_x';
            }
        }
        if (rawId) idMap.set(rawId, finalId);
        const factStoryTime = targetGraph.normalizeStoryTime(f.storyTime || f.timestamp || f.time, presetCalendar)
            || (segments ? segments[f.segmentIndex].timestamp : eventStoryTime);
        return {
            ...f,
            id: finalId,
            messageId,
            ...((f.isCore || f.core || f.importance === 'core' || (retained && previous.isCore)) ? { isCore: true } : {}),
            ...(retained && { shortId: previous.shortId }),
            ...(factStoryTime || presetCalendar ? { timestamp: factStoryTime } : {}),
            ...(retained && previous.authorOriginalContent && {
                content: previous.content, isSecret: previous.isSecret, timestamp: previous.timestamp
            }),
            supersedesFactId: f.supersedesFactId
                ? (idMap.get(f.supersedesFactId) ?? f.supersedesFactId)
                : f.supersedesFactId
        };
    });

    const normalizedGrants = rawGrants
        .filter((g, i) => g && typeof g === 'object' && !conflicts.has(i))
        .map(g => {
            const rawGrantFactId = typeof g.factId === 'string'
                ? g.factId.trim()
                : (typeof g.factId === 'number' && Number.isFinite(g.factId) ? String(g.factId) : g.factId);
            return {
                ...g,
                factId: idMap.get(rawGrantFactId) ?? rawGrantFactId,
                ...(Array.isArray(g.basisFactIds) && {
                    basisFactIds: g.basisFactIds.map(bid => idMap.get(bid) ?? bid)
                }),
                learnedAtMsg: messageId
            };
        });

    const filterCardTitle = typeof options.cardTitle === 'string' && looksLikeCardTitleLabel(options.cardTitle)
        ? options.cardTitle.trim()
        : '';
    const isFilteredCardTitle = (name) => Boolean(filterCardTitle && typeof name === 'string' && name.trim().toLowerCase() === filterCardTitle.toLowerCase());
    const rawParticipants = Array.isArray(payload.present || payload.participants)
        ? (payload.present || payload.participants)
        : [];
    const rawUserPresent = Array.isArray(payload.userPresent || payload.userMsgPresent)
        ? (payload.userPresent || payload.userMsgPresent)
        : null;
    const rawEarlierPresent = Array.isArray(payload.earlierPresent || payload.earlierParticipants)
        ? (payload.earlierPresent || payload.earlierParticipants)
        : [];
    const keepNpc = name => Boolean(normalizeRoleName(name));
    const hasRealOtherNpc = rawParticipants.some(p => keepNpc(p) && !isFilteredCardTitle(p))
        || rawEarlierPresent.some(p => keepNpc(p) && !isFilteredCardTitle(p))
        || normalizedGrants.some(g => keepNpc(g?.npcId) && !isFilteredCardTitle(g.npcId));
    const cleanedParticipants = [...new Set(rawParticipants.map(normalizeRoleName).filter(p => p && (!hasRealOtherNpc || !isFilteredCardTitle(p))))];
    const cleanedEarlierPresent = [...new Set(rawEarlierPresent.map(normalizeRoleName).filter(p => p && !cleanedParticipants.includes(p) && (!hasRealOtherNpc || !isFilteredCardTitle(p))))];
    const cleanedUserPresent = rawUserPresent
        ? [...new Set(rawUserPresent.map(normalizeRoleName).filter(p => p && (!hasRealOtherNpc || !isFilteredCardTitle(p))))]
        : null;
    const cleanedGrants = normalizedGrants
        .filter(g => keepNpc(g.npcId) && (!hasRealOtherNpc || !isFilteredCardTitle(g.npcId)))
        .map(g => {
            const normalized = normalizeRoleName(g.npcId);
            return normalized && normalized !== g.npcId ? { ...g, npcId: normalized } : g;
        });

    // Presence, commitments and profiles still matter on a quiet turn. They are not evidence
    // that the narrative and the preceding player input can now be omitted.
    // Epistemic anti-leak denials on real prose quotes (when valid grants succeeded) still
    // deny knowledge and log audit rows, but must not falsely mark the whole floor incomplete.
    const complete = !options.partialDelta && normalizedFacts.length > 0 && normalizedFacts.length === rawFacts.length;
    const malformedGrants = (payload.grants !== undefined && !Array.isArray(payload.grants)) ||
        rawGrants.some(g => !g || typeof g !== 'object');
    const blockingConflicts = new Map();
    for (const [i, c] of conflicts.entries()) {
        if (c.isDefect || !c.hasQuote || cleanedGrants.length === 0) blockingConflicts.set(i, c);
    }
    const invalidGrants = malformedGrants || blockingConflicts.size > 0;
    const coveredPairFloors = !complete || invalidGrants ? [] : Array.isArray(options.overrideCoveredFloors)
        ? [...options.overrideCoveredFloors]
        : (row?.is_system && canReadRealtimeReply(row, true) ? [messageId]
            : (rawChat ? findRealtimeCoveredFloors(rawChat, messageId) : []));

    if (!segments?.length && !options.partialDelta && sourceText && cleanedGrants.length) {
        const evidence=turnEvidence(sourceText,messageId).prose;
        const facts=new Map(normalizedFacts.map(f=>[f.id,f]));
        const normalizedTracked = Array.isArray(payload.trackedNpcs) ? payload.trackedNpcs.map(normalizeRoleName).filter(Boolean) : null;
        for (const grant of cleanedGrants) {
            const fact=facts.get(grant.factId);
            if (!fact) continue;
            if (!options.truncated && fact.state && !fact.supersedesFactId && grant.sourceType==='ACTOR' &&
                cleanedParticipants.includes(grant.npcId) && /改藏|转移|改放/u.test(fact.content)) {
                const previous=previousStorage(targetGraph,fact,cleanedGrants,evidence);
                if (previous) fact.supersedesFactId=previous;
            }
            if (explicitLie(grant,fact,cleanedParticipants,evidence)) grant.sourceType='RUMOR_FALSE';
            // Correct an empty roster only for an independently verified
            // actor on this floor. A witness can never bootstrap presence.
            if (!rawParticipants.length && grant.sourceType==='ACTOR' &&
                !cleanedParticipants.includes(grant.npcId) && (
                    (normalizedTracked?.includes(grant.npcId) && grant.quote===fact.content && soloAction(targetGraph,fact,grant.npcId,evidence)) ||
                    (grant.npcId===protagonistId && grant.quote && grant.quote===fact.content && !conflicts.size && evidence.includes(grant.quote))
                )) cleanedParticipants.push(grant.npcId);
        }
    }

    const beforeNpcs = new Set(targetGraph.npcs.keys());
    const audit=options.report && (options.report.writeAudit ??= createWriteAudit());
    const localPairs=new Set((Array.isArray(payload.grants) ? payload.grants.slice(originalGrants) : []).map(g=>
        JSON.stringify([idMap.get(String(g?.factId)) || g?.factId,normalizeRoleName(g?.npcId)])));
    // Short ids become available only after ingest. Buffer graph decisions
    // so the earlier quote checks still appear before any local recovery.
    const decisions=audit && createWriteAudit(audit.origin);
    const logGrant=grantDecisionLogger(decisions,targetGraph,messageId);
    const logLocal=grantDecisionLogger(decisions,targetGraph,messageId,'本地补认',true);
    const identityProse = options.personaParts?.length > 1
        ? options.personaParts.map(part=>part.evidence || '') : single?.evidence ?? turnEvidence(sourceText,messageId).prose;
    const refused = await targetGraph.ingestEvent({
        event: {
            id: eventId,
            messageId,
            timestamp: eventStoryTime || `第${messageId}楼`,
            ...(presetCalendar && { presetCalendar: true }),
            location: payload.location || '',
            participants: cleanedParticipants,
            ...(cleanedEarlierPresent.length && { earlierPresent: cleanedEarlierPresent }),
            ...(Array.isArray(payload.trackedNpcs) && {trackedNpcs:[...new Set(payload.trackedNpcs.map(normalizeRoleName).filter(n=>n && !isFilteredCardTitle(n)))]}),
            summary: payload.summary || '',
            floorStamp: options.stamp ?? null,
            inlineStamp: inlineSignature(sourceText),
            proseStamp: proseSignature(sourceText),
            ...(options.partialDelta && { partialDelta: true }),
            ...(noNewFacts && { noNewFacts: true, reviewFilter }),
            ...((options.truncated || malformedGrants) && { incompleteExtraction: true }),
            swipe: row?.swipe_id ?? 0,
            ...player,
            ...(options.silent && { silent: true }),
            ...(!normalizedFacts.length && { metadataOnly: true }),
            deltaStamp,
            userMsgPresent: cleanedUserPresent,
            coveredPairFloors,
            coverageComplete: coveredPairFloors.includes(messageId)
        },
        facts: normalizedFacts,
        epistemicGrants: cleanedGrants
    }, {
        identityProse,
        onGrantDecision:audit ? (g,reason,info)=>{
            const handle=localPairs.has(JSON.stringify([g.factId,g.npcId])) ? logLocal : logGrant;
            handle(g,reason,info);
        } : undefined,
        segments: segments?.map(s => ({
            ...s,
            participants: [...new Set(s.participants.map(normalizeRoleName).filter(p => p && !isFilteredCardTitle(p)))]
        })),
        // Interactive turns commit source evidence before contacting embeddings.
        skipEmbedding,
        afterSegment: options.afterSegment,
        onNewNpcs: options.onNewNpcs,
        onSeedNpcs: options.onSeedNpcs,
        signal: options.signal,
        retainedAuthorEdits,
        ...(routed && {factSlots:{positions,total:original.facts.length}}),
        beforeCommit: () => {
            if (options.canCommit && !options.canCommit()) return false;
            if (existing && !supplement) {
                const sameBranch = (existing.swipe ?? 0) === (row?.swipe_id ?? 0) &&
                    existing.userStamp === player.userStamp && existing.userSwipe === player.userSwipe;
                targetGraph.rollbackFloor(messageId,{
                    keepManualRelations:sameBranch,
                    keepVerifiedRecalls:sameBranch && Boolean(options.silent || options.keepVerifiedRecalls ||
                        (options.stamp && existing.floorStamp===options.stamp))
                });
            }
            return true;
        }
    });
    if (refused === null) return false;
    const totalRefused = refused.length + blockingConflicts.size;
    if (totalRefused) events.get(eventId).refusedGrantCount = totalRefused;
    if (totalRefused) {
        events.get(eventId).rejectedPairs = [...refused,...blockingConflicts.values()].map(g => ({
            npcId:targetGraph.resolveNpcId(g.npcId),
            factId:idMap.get(String(g.factId)) || g.factId
        }));
    }
    for (const pair of [...refused,...conflicts.values()]) {
        const fid = idMap.get(String(pair.factId)) || pair.factId;
        const rejected = targetGraph.facts.get(fid);
        if (rejected?.messageId === messageId && !targetGraph.hasFactHolderAtFloor(fid)) rejected.evidenceIssue = true;
    }
    if (rawChat && !totalRefused) {
        for (const idx of coveredPairFloors) {
            const m = rawChat[idx];
            if (m) targetGraph.coveredFloors.set(idx, floorStamp(m));
        }
    }
    _giApplySupplementalAndReport({
        payload, original, rawFacts, rawGrants, normalizedFacts, cleanedGrants, cleanedParticipants, cleanedEarlierPresent,
        routed, noNewFacts, invalidGrants, originalGrants, beforeNpcs, messageId, eventId, eventStoryTime,
        targetGraph, options, adapter, player, rawChat, sourceText, identityProse, segments, silentParts,
        commitments, conflicts, refused, idMap, retainedBeliefs, audit, decisions, logLocal,
        asPersona, normalizeRoleName, isFilteredCardTitle, hasRealOtherNpc
    });
    if (conflicts.size) log('正文证据冲突，跳过授权', [...conflicts.values()]);
    if (refused.length) log('能力或证据不足，跳过授权', refused.map(g => [g.npcId, g.factId]));

    _giApplyEpisodeConsolidations({ payload, messageId, targetGraph, options, skipEmbedding, log });

    log('建图成功', eventId, '事实=', normalizedFacts.length);
    return true;
}

// The same floor can contain several completed turns after Continue. Local fact IDs
// commonly restart at "1"; remap each segment before combining grants and TELLs.
export function joinTurnDeltas(parts,segments,presence,presetCalendar) {
    if (parts.length === 1) return parts[0].payload;
    const combined = { facts: [], grants: [], present: [], userPresent: [], profilePatches: [], aliases: {} };
    if (parts.every(part => part.payload.noNewFacts === true)) combined.noNewFacts = true;
    const known = new Map();
    let previousIds = new Map();
    let lastScope;
    const allocated = new Set();
    for (const [i, part] of parts.entries()) {
        const p = part.payload;
        const ids = new Map(previousIds);
        part.ids = ids;
        const supplied = p.storyTime || p.timestamp || p.time;
        const timestamp = (presetCalendar
            ? readTransAmCalendar(part.prose, presence.timelineEnabled ? '' : supplied)
            : supplied || extractTransAmTimeFromText(part.prose || '')) || segments.at(-1)?.timestamp || '';
        const roster = p.present || p.participants;
        const participants = Array.isArray(roster) ? roster.filter(name => typeof name === 'string' && name.trim()) : [];
        const location = typeof p.location === 'string' ? p.location : segments.at(-1)?.location || '';
        // Cumulative rewrites in the same scene may repeat facts and their
        // grants. Never collapse them across a change of time, place or cast.
        const scope = JSON.stringify([timestamp, location, [...participants].sort()]);
        if (scope !== lastScope) known.clear();
        const sceneIndex = scope === lastScope ? segments.at(-1).sceneIndex : i;
        lastScope = scope;
        segments.push({ timestamp, location, participants, sceneIndex, operations: part.operations?.length || 0 });
        for (const field of ['location', 'storyTime', 'time', 'timestamp', 'summary', 'eventId']) {
            if (p[field]) combined[field] = p[field];
        }
        // A later arrival cannot retroactively hear the player's earlier line.
        if (i === 0) combined.userPresent = p.userPresent || p.userMsgPresent || participants;
        const earlierRoster = p.earlierPresent || p.earlierParticipants;
        for (const [field, values] of [['present', participants], ['earlierPresent', earlierRoster],
            ['trackedNpcs', p.trackedNpcs], ['relations', p.relations], ['commitments', p.commitments],
            ['consolidations', p.consolidations]]) {
            if (Array.isArray(values)) combined[field] = [...new Set([...(combined[field] || []), ...values])];
        }
        for (const [name, value] of Object.entries(p.aliases || {})) {
            combined.aliases[name] = [combined.aliases[name], value].flat().filter(Boolean);
        }
        const patches = p.profilePatches || [];
        const profiles=Array.isArray(patches) ? patches : Object.entries(patches).map(([npc, patch])=>({ npc, ...patch }));
        combined.profilePatches.push(...profiles.filter(row=>!row?.quote || includesQuote(part.evidence,row.quote)));
        const facts = p.facts || [];
        for (const [seq, fact] of facts.entries()) {
            const id = String(fact?.id ?? '').trim();
            // Identical cumulative revisions should not duplicate facts. Never merge
            // distinct privacy scopes or import another segment's grants by local ID.
            const key = JSON.stringify([fact?.content, fact?.isSecret, fact?.timestamp, fact?.storyTime,
                fact?.requiresAbilities, fact?.supersedesFactId, fact?.state, fact?.subtle]);
            let next = known.get(key);
            if (!known.has(key)) {
                next = id && !allocated.has(id) ? id : 'seg_' + i + '_' + seq;
                while (allocated.has(next)) next += '_x';
                allocated.add(next);
                known.set(key, next);
                // Resolve before binding this segment's local ID: numbering
                // frequently restarts at 1 on the continuation.
                combined.facts.push({ ...fact, id: next, segmentIndex: i, orderIndex: combined.facts.length,
                    supersedesFactId: ids.get(String(fact?.supersedesFactId)) ?? fact?.supersedesFactId });
            }
            if (id) ids.set(id, next);
        }
        const segmentGrants = [
            ...(Array.isArray(p.grants) ? p.grants : []),
            ...(Array.isArray(p.personaGrants)
                ? p.personaGrants.filter(g => g && typeof g === 'object').map(g => ({ ...g, npcId: g.npcId || 'user' }))
                : [])
        ];
        for (const g of segmentGrants) {
            if (!g) continue;
            const factId = ids.get(String(g.factId)) ?? g.factId;
            combined.grants.push({ ...g, factId, segmentIndex: i,
                ...(Array.isArray(g.basisFactIds) && { basisFactIds: g.basisFactIds.map(id =>
                    (ids.get(String(id)) === factId ? previousIds : ids).get(String(id)) ?? id) }) });
        }
        previousIds = ids;
    }
    return combined;
}

export function readTurnDeltas(cleanedText) {
    // Both kinds of block use offsets in this exact string. Restore salted
    // story labels only after slicing, never in the JSON payload.
    cleanedText = normalizeGraphMarkup(cleanedText);
    const parts = [], operations = [];
    let partial = false;
    for (const match of cleanedText.matchAll(GRAPH_BLOCKS_RE)) {
        if (match[0].startsWith('<graph_op>') && match[0].endsWith('</graph_op>')) {
            operations.push({index:match.index,raw:match[0],json:match[0].slice('<graph_op>'.length,-'</graph_op>'.length)});
            continue;
        }
        if (!match[0].startsWith('<ta_graph_delta>')) continue;
        const closed = match[0].endsWith('</ta_graph_delta>');
        const json = match[0].slice('<ta_graph_delta>'.length,closed ? -'</ta_graph_delta>'.length : undefined);
        try {
            let payload = null;
            let salvaged = false;
            if (closed) {
                try {
                    payload = extractLastJsonPayload(json);
                } catch {
                    payload = salvageTruncatedDeltaJson(json);
                    if (payload) salvaged = true;
                }
            } else {
                // Unclosed block: prefer outer-object bracket-stack salvage over
                // inner balanced objects so complete prefix arrays stay intact.
                payload = salvageTruncatedDeltaJson(json);
                if (payload) {
                    salvaged = true;
                } else {
                    payload = extractJsonPayload(json);
                }
            }
            // A prompt-filtered prefix retains JSON punctuation but replaces
            // the original keys with "". Its suffix is not a reliable delta.
            const valid = payload && typeof payload === 'object' && !Array.isArray(payload) &&
                !Object.keys(payload).some(key => !key.trim()) &&
                typeof payload.type !== 'string' && (payload.facts === undefined || Array.isArray(payload.facts)) &&
                (['facts','present','participants','earlierPresent','earlierParticipants','grants','trackedNpcs','profilePatches','relations','commitments','consolidations']
                    .some(key => Array.isArray(payload[key])) || (payload.profilePatches && typeof payload.profilePatches === 'object'));
            if (!valid) { partial = true; continue; }
            if (!closed || salvaged) partial = true;
            const end = match.index + match[0].length;
            const prose = restoreTransAmLabels(cleanedText.slice(parts.at(-1)?.end || 0, match.index));
            parts.push({ payload, end, prose, ...(salvaged ? { salvaged: true } : {}) });
        } catch { partial = true; }
    }
    if (parts.length) {
        // A continuation may be the first segment that returned a delta.
        // Several bilingual paragraphs can legitimately share one delta:
        // only flag a gap if all the quoted evidence is in the later body.
        const first = parts[0];
        // A literal story tag in a brief is not a missing continuation.
        const source = extractQueryFloorText({mes:first.prose}).text;
        const bodies = [...source.matchAll(/<((?:ta|tw)_zh)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)];
        if (bodies.length > 1 && !/<(?:ta|tw)_source\b/i.test(first.prose) && first.payload.facts?.length) {
            const earlier = bodies.slice(0, -1).map(m => m[2]).join('\n');
            const last = bodies.at(-1)[2];
            if (first.payload.facts.every(f => {
                const evidence = f?.anchor || f?.content;
                return typeof evidence === 'string' && evidence.trim() && last.includes(evidence) && !earlier.includes(evidence);
            })) partial = true;
        }
        const tail = cleanedText.slice(parts.at(-1).end);
        if (extractQueryFloorText({ mes: tail }).text.replace(/<[^>]*>/g, '').trim()) partial = true;
        if (parts.length > 1 && parts.some(part => !part.payload.facts?.length && !confirmsNoNewFacts(part.payload))) partial = true;
    }
    return { parts, partial, operations };
}
