import { editSkills } from './ability_history.js';
import { getReadIndex } from './graph_read_index.js';
import { evidenceAtFloor } from './floor_evidence.js';
import { abilityNames, isGenericTitleAlias, normalizeStoryTime, parseStoryDayKey, sourceStamp, words } from './graph_primitives.js';
import { bindPersona, isPersonaReference, isProtagonistId, personaIdAtFloor, resolvePersonaId } from './persona_identity.js';
import { grantPersonaKnowledge as grantUnifiedPersonaKnowledge } from './persona_knowledge.js';
import { cloneEvidence, historyOf } from './knowledge_history.js';
import { mapReceipts, recallCounts, recordVerifiedRecalls, updateReceipts } from './recall_counts.js';
import { removeFeedback, stageFeedback } from './recall_feedback.js';
import { detectMentionedFactIds } from './recall_signals.js';
import { beliefsFor, recordBelief, updateAllBeliefs } from './perspective_beliefs.js';
import { personaFact, stateKey } from './role_engine.js';
import { mergeRelationHistory } from './relation_history.js';
import { knowledgeStatus, knowledgeView } from './knowledge_view.js';
import { floorStamp } from './floor_source.js';
import * as identityRegistry from './identity_registry.js';
import {identityLinks, identityTimeline, isDisguise, recordIntroductions} from './character_identity.js';
import * as worldVisibility from './world_visibility.js';
import { applyStoryProfiles, repairStoryRoles } from './story_roles.js';
import { characterActivity } from './character_activity.js';
import * as leakReview from './leak_review.js';
import * as memorySelfHeal from './memory_self_heal.js';
import * as memoryTiers from './memory_tiers.js';
import { summarizeEpistemicArc } from './epistemic_evolution.js';
import { characterContinuityState, characterProfile } from './character_sheet.js';
import * as roleProfiles from './role_profiles.js';
import * as factEditor from './fact_editor.js';
import * as stateHistory from './state_history.js';
import * as roleRelations from './role_relations.js';
import * as commitmentLedger from './commitment_ledger.js';
import { collectCommitmentVisibleFacts, evaluateCommitmentCausality } from './commitment_causal.js';
import * as memoryLearning from './memory_learning.js';
import * as sceneVisibility from './scene_visibility.js';
import * as branchRecovery from './branch_recovery.js';
import * as factWriter from './fact_writer.js';
import * as storyCalendar from './story_calendar.js';
import * as knowledgeEngine from './knowledge_engine.js';
import * as vectorIndex from './vector_index.js';
import * as recallEngine from './recall_engine.js';
import { diagnoseFactRecall } from './recall_explain.js';
import { computeReunionAnchor } from './reunion_anchor.js';
import * as knowledgeCorrection from './knowledge_correction.js';
import * as memoryPrompt from './memory_prompt.js';
import * as graphSnapshot from './graph_snapshot.js';
import * as episodeConsolidation from './episode_consolidation.js';
export { GENERIC_TITLE_ALIASES, isGenericTitleAlias, PROFILE_FIELDS, compileDictionary, words, splitBalancedSentences, isGenericFloorLabel, normalizeStoryTime, extractTimeAnchorFromOpeningText, parseStoryDayKey, formatRelativeTimeOffset, compareFactsChronologically, formatChronologicalLabel, normalizeFactImportance, parseEntityRoleAnnotations } from './graph_primitives.js';

// Public compatibility surface. Domain operations receive this graph explicitly.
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
        this.learnedAliases = new Map();   // aliasKey(npcId, term) -> { npcId, term, canonical, count, floor, lastFloor }
        this.autoLeakCorrections = new Map(); // leakPairKey(npcId, factId) -> reversible auto-revocation record
        this.recallLog = new Map();        // Map<floorIndex, Map<npcId, Set<factId>>> (按楼层索引的记忆提及记录)
        this.graphVersion = 0;             // 图谱变更版本号（用于派生事件段缓存失效）
        this._episodeCache = new Map();    // npcId -> { cacheKey, episodes }
        this._addressCandidates = new Map(); // from\0to\0addr -> Set<floor> (cross-floor address stabilization)
        this.consolidationCooldownKeys = new Set(); // 连续被主模型忽略的待合并大事件桶冷却集合
        this.consolidationAttempts = new Map();     // groupKey -> 连续未响应轮次计数
        this._lastPromptedConsolidationKey = null;
        this.timeAnchor = null;            // { baseLabel, baseFloor, currentLabel, currentFloor, autoCreated }
        this.commitments = new Map();      // commitmentId -> { id, content, knowers[], withNpcs[], triggerLocation, triggerTime, triggerItems[], status, createdAtMsg, resolvedAtMsg, factId }
        this.commitmentSeq = 0;            // 单调递增承诺序号（防模型复用短 ID 覆盖旧约定）
        this.floorSummaries = new Map();   // floorIndex -> { floor, codeIndex, sourceStamp, swipeId, storyTime, location, overview, segments[], totalChars, manualEdited, updatedAt, source }
    }

    clear() {
        this.deserialize({});
        this.floorSummaries.clear();
        this.commitmentSeq = 0;
    }

    reset() {
        this.clear();
    }

    bindPersona(ctx, options) { return bindPersona(this, ctx, options); }
    isPersonaReference(raw) { return isPersonaReference(this, raw); }
    isProtagonistId(id) { return isProtagonistId(this, id); }
    resolvePersonaId(raw, floor = null) { return resolvePersonaId(this, raw, floor); }
    personaIdAtFloor(floor) { return personaIdAtFloor(this, floor); }

    grantPersonaKnowledge(id, factId, edge) {
        return grantUnifiedPersonaKnowledge(this, id, factId, edge, sourceStamp);
    }

    personaEvidenceAt(id, factId, floor = Infinity) {
        const resolved = this.resolveNpcId(id);
        if (!resolved || !this.npcs.has(resolved)) return null;
        const fid = this.resolveFactRef(factId)?.id;
        return fid ? cloneEvidence(this._evidenceAt(resolved, fid, floor)) : null;
    }

    // A sent memory need not be mentioned in the reply. These UI totals do
    // not feed retrieval strength, query expansion or the topic tracker.
    captureDeliveryEvidence(injected,floor) { return memoryPrompt.captureDeliveryEvidence(this,injected,floor); }
    validDeliveryEvidence(evidence) { return memoryPrompt.validDeliveryEvidence(this,evidence); }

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
    // Role registration, alias ownership, merges and exclusions.
    identityLinks(...args) { return identityLinks(this,...args); }
    recordIntroductions(...args) { return recordIntroductions(this,...args); }
    identityTimeline(...args) { return identityTimeline(this,...args); }
    getAliasOwners(nameOrAlias) { return identityRegistry.getAliasOwners(this, nameOrAlias); }


    isContextualAlias(alias) {
        if (isGenericTitleAlias(alias) || isDisguise(alias)) return true;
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
    }    inspectNpcAliases(npcId) { return identityRegistry.inspectNpcAliases(this, npcId); }
    hasAliasConflictForCandidate(targetNpcId, rawAlias) { return identityRegistry.hasAliasConflictForCandidate(this, targetNpcId, rawAlias); }
    resolveNpcId(...args) { return identityRegistry.resolveNpcId(this, ...args); }
    recordAliasCandidate(...args) { return identityRegistry.recordAliasCandidate(this, ...args); }
    acceptAliasCandidate(npcId, rawAlias) { return identityRegistry.acceptAliasCandidate(this, npcId, rawAlias); }
    rejectAliasCandidate(npcId, rawAlias) { return identityRegistry.rejectAliasCandidate(this, npcId, rawAlias); }
    mergeImpact(sourceNpcId, targetNpcId) { return identityRegistry.mergeImpact(this, sourceNpcId, targetNpcId); }
    mergeNpcs(...args) { return identityRegistry.mergeNpcs(this, ...args); }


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
    }    expandParticipants(...args) { return identityRegistry.expandParticipants(this, ...args); }


    findExcludedNpc(name) {
        const key = typeof name === 'string' ? name.trim().toLowerCase() : '';
        if (!key) return null;
        return [...this.excludedNpcs.values()].find(n => [n.id,n.name,...(n.aliases||[])].some(v => typeof v === 'string' && v.trim().toLowerCase() === key)) || null;
    }    excludeNpcRecord(record) { return identityRegistry.excludeNpcRecord(this, record); }


    removeNpc(npcId) {
        const id = this.resolveNpcId(npcId), npc = this.npcs.get(id);
        if (!npc) return false;
        return this.excludeNpcRecord(npc);
    }    addTrackedNpc(name) { return identityRegistry.addTrackedNpc(this, name); }


    isNpcArchived(npcId) {
        const resolved = this.resolveNpcId(npcId);
        if (typeof resolved !== 'string' || !resolved) return false;
        return this.archivedNpcs.has(resolved) || Boolean(this.npcs.get(resolved)?.archived);
    }    archiveNpc(npcId) { return identityRegistry.archiveNpc(this, npcId); }
    restoreNpc(npcId) { return identityRegistry.restoreNpc(this, npcId); }

    // Narrator classification and verified public background.
    hasFactHolderAtFloor(...args) { return worldVisibility.hasFactHolderAtFloor(this, ...args); }
    isSupersededAtFloor(...args) { return worldVisibility.isSupersededAtFloor(this, ...args); }


    hasEnabledNarration() {
        return getReadIndex(this).hasEnabledNarration();
    }
    listNarratorCandidates() { return worldVisibility.listNarratorCandidates(this); }
    setNarratorBackground(...args) { return worldVisibility.setNarratorBackground(this, ...args); }
    reconcileAttribution(...args) { return worldVisibility.reconcileAttribution(this, ...args); }
    buildNarratorBlock(...args) { return worldVisibility.buildNarratorBlock(this, ...args); }

    // Role registration, alias ownership, merges and exclusions.
    registerNpc(...args) { return identityRegistry.registerNpc(this, ...args); }
    pruneOrphanAutoNpcs(candidateIds) { return identityRegistry.pruneOrphanAutoNpcs(this, candidateIds); }


    ensureNpc(npcId, name = npcId, aliases = [], options = null) {
        return this.registerNpc(npcId, name, aliases, options);
    }

    setAbilities(npcId, values) {
        const abilities = abilityNames(values);
        const resolved = this.ensureNpc(npcId);
        if (resolved) {
            editSkills(this.npcs.get(resolved),abilities);
            this.graphVersion++;
        }
    }
    // NPC profile projection, lore/author precedence and reversible field history.
    getNpcProfile(npcId) { return roleProfiles.getNpcProfile(this, npcId); }
    getStructuredNpcProfile(npcId,floor=Infinity) { return characterProfile(this,npcId,floor); }
    getCharacterContinuity(npcId, floor=Infinity) { return characterContinuityState(this, npcId, floor); }
    getNpcActivity(npcId, floor=Infinity) { return characterActivity(this,npcId,floor); }
    getNpcProfileHistory(npcId) { return roleProfiles.getNpcProfileHistory(this, npcId); }


    getNpcProfileAtFloor(...args) { return roleProfiles.getNpcProfileAtFloor(this, ...args); }
    formatNpcProfileText(...args) { return roleProfiles.formatNpcProfileText(this, ...args); }
    updateNpcProfile(...args) { return roleProfiles.updateNpcProfile(this, ...args); }
    recordSelfTitleUsage(...args) { return roleProfiles.recordSelfTitleUsage(this, ...args); }
    removeSelfTitleVariant(...args) { return roleProfiles.removeSelfTitleVariant(this, ...args); }
    syncNpcLoreStages(...args) { return roleProfiles.syncNpcLoreStages(this, ...args); }
    retractLoreStagesAbove(...args) { return roleProfiles.retractLoreStagesAbove(this, ...args); }
    retractProfileSources(events) { return roleProfiles.retractProfileSources(this,events); }
    repairStoryRoles(read, floor, removedClaim, onRepair) { return repairStoryRoles(this,read,floor,removedClaim,onRepair); }
    applyStoryProfiles(options) { return applyStoryProfiles(this,options); }
    projectProfileChanges(...args) { return roleProfiles.projectProfileChanges(this, ...args); }
    rollbackProfileAtFloor(floorIndex) { return roleProfiles.rollbackProfileAtFloor(this, floorIndex); }
    rollbackProfileFromFloor(minFloor) { return roleProfiles.rollbackProfileFromFloor(this, minFloor); }
    shiftProfileRevisionsAfterDelete(deletedIndex) { return roleProfiles.shiftProfileRevisionsAfterDelete(this, deletedIndex); }

    // Explicit author corrections, manual evidence and deduplication.
    _normalizeFactTagList(...args) { return factEditor._normalizeFactTagList(this, ...args); }
    updateFact(...args) { return factEditor.updateFact(this, ...args); }
    setFactCore(factId, isCore) { return factEditor.setFactCore(this, factId, isCore); }
    editFactAndNpcEdge(...args) { return factEditor.editFactAndNpcEdge(this, ...args); }
    addManualFact(...args) { return factEditor.addManualFact(this, ...args); }
    grantManualKnowledge(...args) { return factEditor.grantManualKnowledge(this, ...args); }
    resolveAuditDuplicate(keepFactId, dropFactId) { return factEditor.resolveAuditDuplicate(this, keepFactId, dropFactId); }


    _normalizeStateKey(state,floor) { return stateKey(this,state,floor); }
    isPersonaFact(fact) { return personaFact(this,fact); }
    // NPC profile projection, lore/author precedence and reversible field history.
    needsPersonaProse(floor) { return roleProfiles.needsPersonaProse(this, floor); }

    restoreRoleSources(ctx, extract) { return roleProfiles.restoreRoleSources(this, ctx, extract); }

    // State chronology, supersession and conflict resolution.
    _indexFactState(fact) { return stateHistory._indexFactState(this, fact); }


    _isFactSourceDeleted(fact) {
        if (!fact) return false;
        const ev = this.events.get(fact.eventId);
        return Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted);
    }    _hasSupersessionPath(startId, targetId) { return stateHistory._hasSupersessionPath(this, startId, targetId); }


    _factOrderCmp(a, b) {
        return (Number(a?.messageId) - Number(b?.messageId))
            || ((Number(a?.orderIndex) || 0) - (Number(b?.orderIndex) || 0))
            || (String(a?.id || '') < String(b?.id || '') ? -1 : String(a?.id || '') > String(b?.id || '') ? 1 : 0);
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
    }    _compareStoryTimes(a, b) { return stateHistory._compareStoryTimes(this, a, b); }


    _compareStateChronology(a, b) {
        const stCmp = this._compareStoryTimes(a, b);
        if (stCmp !== null && stCmp !== 0) return stCmp;
        return this._factOrderCmp(a, b);
    }    _collectConnectedChain(startFact) { return stateHistory._collectConnectedChain(this, startFact); }
    _linkSupersessionSafe(...args) { return stateHistory._linkSupersessionSafe(this, ...args); }
    _doesVisibleEdgeConveyStateSupersession(prevFact, nextVisible) { return stateHistory._doesVisibleEdgeConveyStateSupersession(this, prevFact, nextVisible); }
    resolveAuditConflict(newerFactId, olderFactId) { return stateHistory.resolveAuditConflict(this, newerFactId, olderFactId); }
    chainStateEvolution(...args) { return stateHistory.chainStateEvolution(this, ...args); }
    chainAllStateEvolutions(...args) { return stateHistory.chainAllStateEvolutions(this, ...args); }


    // Single owner → target history for profiles, the chart and scoped retrieval.
    *_relationOwners() {
        yield* this.npcs;
        yield* this.personas;
    }

    mergeRelationHistory(existing, incoming) {
        return mergeRelationHistory(existing, incoming);
    }
    // One-way relationship projection and rollback for both actor kinds.
    resolveRelationTarget(...args) { return roleRelations.resolveRelationTarget(this, ...args); }
    _relationOwner(...args) { return roleRelations._relationOwner(this, ...args); }
    _writeRelation(fromNpcId, targetName, patch, options) { return roleRelations._writeRelation(this, fromNpcId, targetName, patch, options); }
    recordAddressUsage(...args) { return roleRelations.recordAddressUsage(this, ...args); }
    removeAddressVariant(...args) { return roleRelations.removeAddressVariant(this, ...args); }


    updateNpcRelation(fromNpcId, targetName, patch = {}, { floor = null, source = 'story', recordRevision = true, evidence, originEvent, promote = false } = {}) {
        return this._writeRelation(fromNpcId, targetName, patch, {
            floor,
            source: recordRevision ? source : 'manual',
            ...(evidence !== undefined ? { evidence } : {}),
            ...(originEvent !== undefined ? { originEvent } : {}),
            ...(promote ? { promote: true } : {})
        });
    }

    removeNpcRelation(fromNpcId, targetName, { floor = null, source = 'manual' } = {}) {
        return this._writeRelation(fromNpcId, targetName, {}, { floor, source, remove: true }).changed;
    }

    getNpcRelations(npcId) {
        return Object.entries(this.getNpcRelationsAtFloor(npcId)).map(([target, state]) => ({ target, ...state }));
    }    getNpcRelationsAtFloor(...args) { return roleRelations.getNpcRelationsAtFloor(this, ...args); }
    getPromptRelationsAtFloor(...args) { return roleRelations.getPromptRelationsAtFloor(this, ...args); }
    _safeRelationText(raw) { return roleRelations._safeRelationText(this, raw); }
    _rebaseRelations(...args) { return roleRelations._rebaseRelations(this, ...args); }
    pruneRelationFactIds(factIds) { return roleRelations._pruneRelationFactIds(this, factIds); }


    rollbackRelationsAtFloor(floorIndex, keepManual = false) {
        if (Number.isInteger(floorIndex)) {
            this._rebaseRelations(r => r.floor !== floorIndex || r.source === 'lorebook' || (keepManual && r.source === 'manual'));
        }
    }

    rollbackRelationsFromFloor(minFloor) {
        if (Number.isInteger(minFloor)) {
            this._rebaseRelations(r => r.floor < minFloor || (minFloor > 0 && r.source === 'lorebook'));
        }
    }

    shiftRelationsAfterDelete(deletedIndex) {
        if (Number.isInteger(deletedIndex)) {
            this._rebaseRelations(r => r.floor !== deletedIndex || r.source === 'lorebook', deletedIndex);
        }
    }
    // Global commitment history and independent per-witness progress.
    addCommitment(...args) { return commitmentLedger.addCommitment(this, ...args); }
    resolveCommitment(...args) { return commitmentLedger.resolveCommitment(this, ...args); }
    listCommitments(...args) { return commitmentLedger.listCommitments(this, ...args); }
    getProactiveCommitmentsForNpc(...args) { return commitmentLedger.getProactiveCommitmentsForNpc(this, ...args); }
    collectCommitmentVisibleFacts(npcId, atFloor = Infinity) {
        return collectCommitmentVisibleFacts(this, npcId, atFloor);
    }
    evaluateCommitmentCausality(commitmentId, npcId, atFloor = Infinity, options = {}) {
        const c = this.commitments.get(commitmentId);
        return c ? evaluateCommitmentCausality(this, c, npcId, atFloor, options) : null;
    }
    _isSupersededForViewer(fact, npc, atFloor) { return commitmentLedger._isSupersededForViewer(this, fact, npc, atFloor); }
    _commitmentHint(...args) { return commitmentLedger._commitmentHint(this, ...args); }
    recordCommitmentReminders(floor, sent) { return commitmentLedger.recordCommitmentReminders(this, floor, sent); }
    removeCommitmentEvidence(...args) { return commitmentLedger.removeCommitmentEvidence(this, ...args); }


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
    // Per-edge feedback and revocable chapter summaries.
    applyJudgeFeedback(...args) { return memoryLearning.applyJudgeFeedback(this, ...args); }
    clearEdgeFeedback(npcId, factId) { return memoryLearning.clearEdgeFeedback(this, npcId, factId); }
    dismissEdgeLeakFlag(npcId, factId) { return memoryLearning.dismissEdgeLeakFlag(this, npcId, factId); }
    reviewFlaggedLeaks(targets, options = {}) { return leakReview.reviewFlaggedLeaks(this, targets, options); }
    autoHealStaleMemories(targets, options = {}) { return memorySelfHeal.autoHealStaleMemories(this, targets, options); }
    autoHealNoiseDuplicates(targets, options = {}) { return memorySelfHeal.autoHealNoiseDuplicates(this, targets, options); }
    diagnoseMissedRecall(entry, replyText = '') { return memorySelfHeal.diagnoseMissedRecall(this, entry, replyText); }
    diagnoseFactRecall(options = {}) { return diagnoseFactRecall(this, options); }
    computeReunionAnchor(npcId, currentFloor, options = {}) { return computeReunionAnchor(this, npcId, currentFloor, options); }
    getEpistemicEvolution(npcId, factId, maxFloor = Infinity) { return summarizeEpistemicArc(this, npcId, factId, maxFloor); }
    classifyMemoryTier(factOrId, edge = null, options = {}) {
        const fact = typeof factOrId === 'string' ? this.resolveFactRef(factOrId) : factOrId;
        return memoryTiers.classifyMemoryTier(this, fact, edge, options);
    }
    compactTransientMemories(options = {}) { return memoryTiers.compactTransientMemories(this, options); }
    restoreCompactedMemory(factId) { return memoryTiers.restoreCompactedMemory(this, factId); }
    restoreAllCompactedMemories() { return memoryTiers.restoreAllCompactedMemories(this); }
    setFactMemoryTier(factId, tier) { return memoryTiers.setFactMemoryTier(this, factId, tier); }
    listCompactedMemories(npcId = '') { return memoryTiers.listCompactedMemories(this, npcId); }
    undoAutoLeakCorrection(npcId, factId) { return leakReview.undoAutoLeakCorrection(this, npcId, factId); }
    confirmAutoLeakCorrection(npcId, factId) { return leakReview.confirmAutoLeakCorrection(this, npcId, factId); }
    listAutoLeakCorrections(npcId = '') {
        if (!(this.autoLeakCorrections instanceof Map) || !this.autoLeakCorrections.size) return [];
        const resolved = npcId ? (this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId)) : '';
        return Array.from(this.autoLeakCorrections.values())
            .filter(r => r && (!resolved || r.npcId === resolved))
            .sort((a, b) => (b.ts - a.ts))
            .map(r => ({
                id: r.id,
                kind: r.kind || 'leak',
                npcId: r.npcId,
                factId: r.factId,
                ...(r.targetFactId ? { targetFactId: r.targetFactId } : {}),
                ...(r.targetShortId ? { targetShortId: r.targetShortId } : {}),
                shortId: r.shortId,
                content: r.content,
                factFloor: r.factFloor,
                flagFloor: r.flagFloor,
                reason: r.reason,
                reviewReason: r.reviewReason,
                logId: r.logId || '',
                ts: r.ts,
                cascadedCount: r.cascadedCount || 0
            }));
    }
    removeLearnedAlias(term, npcId = '') { return memoryLearning.removeLearnedAlias(this, term, npcId); }
    getLearnedAliasesForNpc(npcId, atFloor = Infinity) {
        const resolved = this.npcs.has(npcId) ? npcId : this.resolveNpcId(npcId);
        if (!resolved || !(this.learnedAliases instanceof Map)) return [];
        const cutoff = Number.isFinite(atFloor) ? atFloor : Infinity;
        return Array.from(this.learnedAliases.values())
            .filter(a => a && !a.legacyUnscoped && a.npcId === resolved && Number.isInteger(a.floor) && a.floor <= cutoff)
            .map(a => ({ ...a }));
    }
    getNpcChapters(npcId) { return memoryLearning.getNpcChapters(this, npcId); }
    upsertNpcChapter(...args) { return memoryLearning.upsertNpcChapter(this, ...args); }
    deleteNpcChapter(npcId, chapterId) { return memoryLearning.deleteNpcChapter(this, npcId, chapterId); }
    invalidateChaptersAtFloor(floorIndex) { return memoryLearning.invalidateChaptersAtFloor(this, floorIndex); }
    invalidateChaptersFromFloor(minFloor) { return memoryLearning.invalidateChaptersFromFloor(this, minFloor); }
    invalidateChaptersByFactIds(...args) { return memoryLearning.invalidateChaptersByFactIds(this, ...args); }
    shiftChaptersAfterDelete(deletedIndex) { return memoryLearning.shiftChaptersAfterDelete(this, deletedIndex); }

    // Same-scene same-knower episode consolidation (reversible).
    computeFactKnowersSignature(...args) { return episodeConsolidation.computeFactKnowersSignature(this, ...args); }
    findPendingConsolidationGroups(...args) { return episodeConsolidation.findPendingConsolidationGroups(this, ...args); }
    summarizePendingConsolidationGroups(...args) { return episodeConsolidation.summarizePendingConsolidationGroups(...args); }
    clearConsolidationCooldown(...args) { return episodeConsolidation.clearConsolidationCooldown(this, ...args); }
    applyEpisodeConsolidation(...args) { return episodeConsolidation.applyEpisodeConsolidation(this, ...args); }
    unconsolidateEpisode(...args) { return episodeConsolidation.unconsolidateEpisode(this, ...args); }
    unconsolidateEpisodesTouching(...args) { return episodeConsolidation.unconsolidateEpisodesTouching(this, ...args); }
    buildInlineConsolidationPrompt(group, customTemplate = '') { return episodeConsolidation.buildInlineConsolidationPrompt(group, customTemplate); }

    // Scene membership and original text visibility.
    perspectiveFor(npcId, customPrompts = null) { return sceneVisibility.perspectiveFor(this, npcId, customPrompts); }


    isEventSourceDeleted(ev) {
        return Boolean(ev?.backfill?.sourceDeleted || ev?.npcRepair?.sourceDeleted);
    }

    isFactSourceDeleted(fact) {
        if (!fact) return false;
        return this.isEventSourceDeleted(this.events.get(fact.eventId));
    }    sceneFloorVisibility(floor, audience, row) { return sceneVisibility.sceneFloorVisibility(this, floor, audience, row); }
    getFloorVisibilityForNpc(floor, npcId) { return sceneVisibility.getFloorVisibilityForNpc(this, floor, npcId); }

    // Rollback, selection of a swipe, deletion, truncation and dependent evidence.
    markTransamBatchInvalidated(...args) { return branchRecovery.markTransamBatchInvalidated(this, ...args); }


    // 编辑和切换分支也会改变归档来源。不能等控制台异步读完世界书才停用旧记忆。
    invalidateChangedSources(floor, stamp, swipe = null) {
        return this.markTransamBatchInvalidated('', [floor], stamp, swipe);
    }
    // Validate and index events and their associated evidence.
    ingestEvent(...args) { return factWriter.ingestEvent(this, ...args); }

    // Time anchor and relative chronology.
    ensureBaselineTimeAnchor(...args) { return storyCalendar.ensureBaselineTimeAnchor(this, ...args); }
    calendarAt(...args) { return storyCalendar.calendarAt(this, ...args); }
    recomputeCurrentStoryTime() { return storyCalendar.recomputeCurrentStoryTime(this); }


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
    // Per-NPC evidence, propagation and testimony.
    _evidenceAt(...args) { return knowledgeEngine._evidenceAt(this, ...args); }
    forgetKnowledge(npcId, factId, floor) { return knowledgeEngine.forgetKnowledge(this, npcId, factId, floor); }
    applyGrants(grants, onDecision) { return knowledgeEngine.applyGrants(this, grants, onDecision); }
    grantKnowledge(...args) { return knowledgeEngine.grantKnowledge(this, ...args); }
    propagateFact(...args) { return knowledgeEngine.propagateFact(this, ...args); }
    tell(...args) { return knowledgeEngine.tell(this, ...args); }

    // Embedding work scoped to live facts and distorted accounts.
    pendingEmbeddingTargets(...args) { return vectorIndex.pendingEmbeddingTargets(this, ...args); }
    embeddingUpdates(targets, vectors, space, dimension) { return vectorIndex.embeddingUpdates(this, targets, vectors, space, dimension); }
    commitEmbeddingUpdates(updates) { return vectorIndex.commitEmbeddingUpdates(this, updates); }
    ensureDistortedEmbeddings(...args) { return vectorIndex.ensureDistortedEmbeddings(this, ...args); }

    // Retrieve only authorized facts, then combine lexical and semantic evidence.
    retrieveContextForNpc(...args) { return recallEngine.retrieveContextForNpc(this, ...args); }

    // Scene membership and original text visibility.
    sourceFloors(...args) { return sceneVisibility.sourceFloors(this, ...args); }
    effectivePresenceForFloor(...args) { return sceneVisibility.effectivePresenceForFloor(this, ...args); }
    restrictSceneDetails(...args) { return sceneVisibility.restrictSceneDetails(this, ...args); }


    floorEvidence(floor, known, details) { return evidenceAtFloor(this,floor,known,details); }

    isCoveredFloor(floor, message, sourceChat = []) {
        if (!Number.isInteger(floor) || !this.coveredFloors.has(floor)) return false;
        const source = sourceChat[floor] ?? message;
        if (!source || floorStamp(source) !== this.coveredFloors.get(floor)) return false;
        const owner=source.is_user && sourceChat[floor+1] && !sourceChat[floor+1].is_user ? floor+1 : floor;
        return !this.floorEvidence(owner).preserve;
    }

    // Native per-floor chronicles (v4.0): CRUD, source-stamp validation and floor rebasing.
    setFloorSummary(floor, record, { force = false } = {}) {
        if (!Number.isInteger(floor) || floor < 0 || !record || typeof record !== 'object' || Array.isArray(record)) {
            return null;
        }
        if (!(this.floorSummaries instanceof Map)) this.floorSummaries = new Map();
        const existing = this.floorSummaries.get(floor);
        if (existing?.manualEdited === true && !force && record.manualEdited !== true) {
            return null;
        }
        const normalized = graphSnapshot.normalizeFloorSummaryRecord(record, {
            floor,
            defaultUpdatedAt: Date.now()
        });
        if (!normalized) return null;
        this.floorSummaries.set(floor, normalized);
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return graphSnapshot.cloneFloorSummaryRecord(normalized);
    }

    getFloorSummary(floor) {
        if (!Number.isInteger(floor) || floor < 0 || !(this.floorSummaries instanceof Map)) return null;
        const rec = this.floorSummaries.get(floor);
        return rec ? graphSnapshot.cloneFloorSummaryRecord(rec) : null;
    }

    hasValidFloorSummary(floor, msg = null) {
        if (!Number.isInteger(floor) || floor < 0 || !(this.floorSummaries instanceof Map)) return false;
        const rec = this.floorSummaries.get(floor);
        if (!rec || !Array.isArray(rec.segments) || rec.segments.length === 0) return false;
        if (!rec.segments.some(seg => typeof seg?.text === 'string' && seg.text.trim().length > 0)) return false;
        if (msg == null) return true;
        if (typeof msg !== 'string' && rec.swipeId != null && rec.swipeId !== (msg.swipe_id ?? 0)) return false;
        // Manual corrections survive text edits on their own branch only.
        if (rec.manualEdited === true) return true;
        const stamp = rec.sourceStamp || this.coveredFloors.get(floor);
        return Boolean(stamp && stamp === (typeof msg === 'string' ? msg : floorStamp(msg)));
    }

    deleteFloorSummary(floor) {
        if (!Number.isInteger(floor) || floor < 0 || !(this.floorSummaries instanceof Map)) return false;
        if (!this.floorSummaries.has(floor)) return false;
        this.floorSummaries.delete(floor);
        this.graphVersion++;
        this._episodeCache?.clear?.();
        return true;
    }

    listFloorSummaries({ minFloor = 0, maxFloor = Infinity } = {}) {
        if (!(this.floorSummaries instanceof Map) || !this.floorSummaries.size) return [];
        const min = Number.isFinite(Number(minFloor)) ? Number(minFloor) : 0;
        const max = Number.isFinite(Number(maxFloor)) ? Number(maxFloor) : Infinity;
        return [...this.floorSummaries.entries()]
            .filter(([fl, rec]) => Number.isInteger(fl) && fl >= min && fl <= max && rec)
            .sort((a, b) => a[0] - b[0])
            .map(([, rec]) => graphSnapshot.cloneFloorSummaryRecord(rec));
    }

    rebaseFloorSummaries(keepFloorsOrMap) {
        if (!(this.floorSummaries instanceof Map) || !this.floorSummaries.size) {
            return { changed: false, kept: 0, removed: 0, shifted: 0 };
        }
        let resolveNextFloor = null;
        if (typeof keepFloorsOrMap === 'function') {
            resolveNextFloor = (oldFloor, rec) => keepFloorsOrMap(oldFloor, rec);
        } else if (keepFloorsOrMap instanceof Map) {
            resolveNextFloor = (oldFloor) => keepFloorsOrMap.has(oldFloor) ? keepFloorsOrMap.get(oldFloor) : null;
        } else if (keepFloorsOrMap instanceof Set) {
            resolveNextFloor = (oldFloor) => keepFloorsOrMap.has(oldFloor) ? oldFloor : null;
        } else if (Array.isArray(keepFloorsOrMap)) {
            const lookup = new Map();
            const isPairs = keepFloorsOrMap.length > 0 && Array.isArray(keepFloorsOrMap[0]);
            if (isPairs) {
                for (const pair of keepFloorsOrMap) {
                    if (!Array.isArray(pair) || pair.length < 2) continue;
                    const oldFl = Number(pair[0]);
                    const newFl = Number(pair[1]);
                    if (Number.isInteger(oldFl) && oldFl >= 0 && Number.isInteger(newFl) && newFl >= 0) {
                        lookup.set(oldFl, newFl);
                    }
                }
            } else {
                for (let newIdx = 0; newIdx < keepFloorsOrMap.length; newIdx++) {
                    const oldFl = Number(keepFloorsOrMap[newIdx]);
                    if (Number.isInteger(oldFl) && oldFl >= 0 && !lookup.has(oldFl)) {
                        lookup.set(oldFl, newIdx);
                    }
                }
            }
            resolveNextFloor = (oldFloor) => lookup.has(oldFloor) ? lookup.get(oldFloor) : null;
        } else if (keepFloorsOrMap && typeof keepFloorsOrMap === 'object') {
            resolveNextFloor = (oldFloor) => (
                Object.hasOwn(keepFloorsOrMap, String(oldFloor)) ? keepFloorsOrMap[String(oldFloor)] : null
            );
        } else {
            return { changed: false, kept: this.floorSummaries.size, removed: 0, shifted: 0 };
        }

        const next = new Map();
        let kept = 0;
        let removed = 0;
        let shifted = 0;
        for (const [oldFloor, rec] of [...this.floorSummaries.entries()].sort((a, b) => a[0] - b[0])) {
            const mapped = resolveNextFloor(oldFloor, rec);
            const newFloor = mapped === null || mapped === undefined ? -1 : Number(mapped);
            if (!Number.isInteger(newFloor) || newFloor < 0) {
                removed++;
                continue;
            }
            const cloned = graphSnapshot.cloneFloorSummaryRecord(rec);
            if (newFloor !== oldFloor) {
                cloned.floor = newFloor;
                cloned.codeIndex = graphSnapshot.formatFloorSummaryCodeIndex(newFloor);
                shifted++;
            } else if (!cloned.codeIndex) {
                cloned.codeIndex = graphSnapshot.formatFloorSummaryCodeIndex(newFloor);
            }
            next.set(newFloor, cloned);
            kept++;
        }
        const changed = removed > 0 || shifted > 0 || next.size !== this.floorSummaries.size;
        if (changed) {
            this.floorSummaries = next;
            this.graphVersion++;
            this._episodeCache?.clear?.();
        }
        return { changed, kept, removed, shifted };
    }

    sanitizeChatHistoryForNpc(...args) { return sceneVisibility.sanitizeChatHistoryForNpc(this, ...args); }

    // Rollback, selection of a swipe, deletion, truncation and dependent evidence.
    rebuildDerivedIndexes() { return branchRecovery.rebuildDerivedIndexes(this); }
    rollbackFloor(...args) { return branchRecovery.rollbackFloor(this, ...args); }
    switchSwipeBranch(...args) { return branchRecovery.switchSwipeBranch(this, ...args); }
    shiftFloorsAfterDelete(deletedIndex) { return branchRecovery.shiftFloorsAfterDelete(this, deletedIndex); }
    truncateFromFloor(minFloor) { return branchRecovery.truncateFromFloor(this, minFloor); }

    // Invalidate evidence and any dependent testimony and inferences.
    removeFact(factId) { return knowledgeCorrection.removeFact(this, factId); }
    _correctionPlan(...args) { return knowledgeCorrection._correctionPlan(this, ...args); }


    *_knowledgeEntries() {
        for (const [npc, edges] of this.knowledgeEdges) {
            for (const [id, edge] of edges) yield [npc, id, edge];
        }
    }    knowledgeImpact(npcId, factId) { return knowledgeCorrection.knowledgeImpact(this, npcId, factId); }
    _correctSnapshot(...args) { return knowledgeCorrection._correctSnapshot(this, ...args); }
    _applyKnowledgeCorrection(changes) { return knowledgeCorrection._applyKnowledgeCorrection(this, changes); }
    revokeKnowledge(npcId, factId) { return knowledgeCorrection.revokeKnowledge(this, npcId, factId); }

    // Perspective-safe prompt composition for single speakers and ensembles.
    _liveRecall(npc, item, floor) { return memoryPrompt._liveRecall(this, npc, item, floor); }
    buildEpistemicPrompt(...args) { return memoryPrompt.buildEpistemicPrompt(this, ...args); }
    buildSceneEpistemicPrompt(...args) { return memoryPrompt.buildSceneEpistemicPrompt(this, ...args); }

    // Embedding work scoped to live facts and distorted accounts.
    getLegacyUnboundVectors(expectedDim) { return vectorIndex.getLegacyUnboundVectors(this, expectedDim); }
    bindLegacyEmbeddingSpace(...args) { return vectorIndex.bindLegacyEmbeddingSpace(this, ...args); }

    // Serialize and restore compatible graph snapshots.
    serialize(...args) { return graphSnapshot.serialize(this, ...args); }
    deserialize(data) { return graphSnapshot.deserialize(this, data); }
}
