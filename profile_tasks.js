// Haro runtime · Source-checked lore and NPC chapter tasks.
import { createWriteAudit, grantDecisionLogger } from './write_audit.js';
import { analysisRoute, currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { archiveState, buildState, storeState, uiHooks } from './runtime_state.js';
import { graph } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { buildChapterConsolidationMessages, heuristicConsolidateChapter, parseChapterConsolidationResponse, planNpcChapterCandidates } from './chapter_consolidation.js';
import { analysisProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { beginLiveOp, recordMemoryOp, setTurnActivity, traceApiCall, traceFlow } from './diagnostics.js';
import { backgroundSuspended, boundedTurnWait, createLinkedAbort, isTimeoutError, queueTurnTask, rubyBusy } from './turn_lifecycle.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { looksLikeCardTitleLabel, reconcileLiveTurnSource, silentSource, turnEvidence } from './turn_source.js';
import { extractQueryFloorText } from './story_filter.js';
import { floorStamp, rowData } from './floor_source.js';
import { applyLoreRelationsToNpc, profileSettingSources, extractLocalLoreSeed, buildLoreProfileMessages, collectCharacterLoreEntries, matchLoreEntriesForNpc, parseLoreProfileResponse, resolveLorePlaceholders, extractStageLocalFields, buildLoreStageEvalMessages, parseLoreStageEvalResponse, buildLoreStageExtractMessages, parseLoreStageExtractResponse } from './lore_profile_sync.js';
import { GROUP_TERMS, isGenericTitleAlias } from './graph_primitives.js';
import { inheritPaused } from './task_recovery.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { awaitingOpeningReply } from './opening_turn.js';
import { selectedRoleReader } from './branch_sync.js';
import { reconcileRejectedPairs } from './floor_evidence.js';
import { reviewTurn } from './turn_review.js';
import { profileCandidates, profileReviewPlan, profileBatches, profilePacket, PROFILE_REVIEW_RULES, decodeProfileReview, applyProfileReview } from './profile_review.js';
import { resolveCustomPrompt } from './prompt_registry.js';

export async function consolidateChapters(npcId,{useLlm,minFactsPerChapter,keepRecentFloors},signal,valid) {
        const chatId = currentChatId();
        if (!npcId || !chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) {
            throw Error('请先打开聊天并结束当前记忆任务');
        }
        const resolved = graph.resolveNpcId(npcId);
        if (!resolved || !graph.npcs.has(resolved)) throw Error('未找到指定角色');
        const ctx = getContext();
        const currentFloor = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat.length - 1 : null;
        const candidates = planNpcChapterCandidates(graph, resolved, {
            minFactsPerChapter,
            keepRecentFloors,
            currentFloor
        });
        if (!candidates.length) {
            return {
                ok: true,
                npcId: resolved,
                createdCount: 0,
                totalChapters: graph.getNpcChapters(resolved).length,
                usedLlm: false,
                message: `「${resolved}」暂无需压缩的早期可见记忆（保留最近 ${keepRecentFloors} 楼，每章至少 ${minFactsPerChapter} 条）`
            };
        }

        const s = getSettings();
        const {kind, config:apiCfg} = analysisProvider(s);
        const canUseLlm = Boolean(useLlm && (apiCfg.mode || 'tavern') !== 'tavern');
        const builtEntries = [];
        let usedLlmCount = 0;
        const sliceCands = candidates.slice(0, 6);
        const liveOp = beginLiveOp(chatId, {
            opType: 'chapter',
            title: `主观阶段结晶 · ${resolved}`,
            summary: `正在为「${resolved}」凝聚 ${sliceCands.length} 个阶段章节…`
        });

        try {
            for (let cIdx = 0; cIdx < sliceCands.length; cIdx++) {
                const cand = sliceCands[cIdx];
                if (!valid() || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) break;
                liveOp.update({
                    summary: `正在凝聚「${resolved}」第 ${cIdx + 1}/${sliceCands.length} 章（${canUseLlm ? '分析接口' : '本地启发式'}）…`
                });
                // 快照本章节依赖的事实可见文本与获知楼层，用于写入前防竞态二次校验（修复 #4）
                const expectedSources = (cand.items || []).map(it => ({
                    factId: it.factId,
                    visibleText: it.visibleText,
                    sourceType: it.sourceType,
                    sourceNpc: it.sourceNpc,
                    distorted: it.distorted,
                    learnedAtMsg: it.learnedAtMsg
                }));
                let chapter = null;
                if (canUseLlm) {
                    const call = createLinkedAbort(signal);
                    try {
                        const msgs = buildChapterConsolidationMessages(resolved, cand, getSettings().customPrompts?.chapterConsolidate || '');
                        const chapSys = buildBackfillSystemPrompt(msgs[0].content, {
                            mode: apiCfg.mode || 'tavern',
                            customSystemPrefix: apiCfg.customSystemPrefix || ''
                        });
                        chapter = await traceApiCall('阶段结晶',ctx,async diagnostics=>{
                            const raw = await boundedTurnWait(generateSummary(apiCfg, {
                                ...STRUCTURED_EXTRACTION_OPTIONS, singleResult:true,
                                kind,
                                systemPrompt: chapSys, requireComplete:true,
                                prompt: msgs[1].content,
                                diagnostics,
                                responseLength: 1536, signal: call.signal,
                                timeoutMs: 60000
                            }, ctx),60000,signal,call.abort);
                            diagnostics.responseChars = raw?.length;
                            diagnostics.decoding = true;
                            const parsed = parseChapterConsolidationResponse(raw, cand);
                            if (!parsed) throw Object.assign(Error('阶段结晶返回格式不完整'), { code: 'INVALID_JSON' });
                            return parsed;
                        });
                        if (chapter) usedLlmCount++;
                    } catch (err) {
                        if (signal?.aborted || isTimeoutError(err)) throw err;
                        traceFlow('fallback', -1, {}, true, chatId);
                        log('阶段结晶 LLM 失败，降级本地启发式凝聚:', err?.message || err);
                    } finally {
                        call.cleanup();
                    }
                }
                if (!chapter) chapter = heuristicConsolidateChapter(resolved, cand);
                if (chapter) builtEntries.push({ chapter, expectedSources });
            }

            if (!builtEntries.length) {
                return { ok: false, npcId: resolved, createdCount: 0, totalChapters: graph.getNpcChapters(resolved).length, usedLlm: false };
            }

            let committedCount = 0;
            let skippedStaleCount = 0;
            await enqueueGraphWrite(chatId, async () => {
                if (!valid() || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId || !graph.npcs.has(resolved)) return;
                const liveEdges = graph.knowledgeEdges.get(resolved);
                for (const { chapter, expectedSources } of builtEntries) {
                    const stillValid = Boolean(liveEdges) && expectedSources.every(src => {
                        const liveFact = graph.facts.get(src.factId);
                        if (!liveFact || graph.isFactSourceDeleted(liveFact)) return false;
                        const liveEdge = graph._evidenceAt(resolved, src.factId);
                        if (!liveEdge || liveEdge.forgotten) return false;
                        const liveText = String(liveEdge.distortedContent || liveFact.content || '').replace(/\s+/g, ' ').trim().slice(0, 200);
                        const liveLearned = Number.isInteger(liveEdge.learnedAtMsg) ? liveEdge.learnedAtMsg : (Number.isInteger(liveFact.messageId) ? liveFact.messageId : 0);
                        return liveText === src.visibleText && liveLearned === src.learnedAtMsg &&
                            (liveEdge.sourceType || 'WITNESS') === src.sourceType && (liveEdge.sourceNpc || null) === src.sourceNpc &&
                            Boolean(liveEdge.distortedContent) === src.distorted;
                    });
                    if (!stillValid) {
                        skippedStaleCount++;
                        continue;
                    }
                    graph.upsertNpcChapter(resolved, chapter);
                    committedCount++;
                }
                if (committedCount > 0) {
                    await persistCurrentGraph(chatId);
                    liveOp.finish({
                        opType: 'chapter',
                        status: 'done',
                        title: `主观阶段结晶 · ${resolved}`,
                        summary: `新凝聚 ${committedCount} 个阶段章节（${usedLlmCount > 0 ? `AI 选取原文 ${usedLlmCount}` : '本地凝聚'}${skippedStaleCount ? ` · 跳过已变更来源 ${skippedStaleCount} 章` : ''}）`,
                        stats: { npcId: resolved, createdCount: committedCount, skippedStaleCount, usedLlmCount }
                    });
                    uiHooks.updateStatus();
                }
            });
            return {
                ok: committedCount > 0,
                npcId: resolved,
                createdCount: committedCount,
                totalChapters: graph.getNpcChapters(resolved).length,
                usedLlm: usedLlmCount > 0,
                skippedStaleCount
            };
        } finally {
            if (!liveOp.settled) liveOp.discard();
        }
}

export function collectUnseededParticipants(participantNames = [], targetGraph = graph) {
    if (!Array.isArray(participantNames) || !participantNames.length) return [];
    const out = [];
    const seen = new Set();
    for (const raw of participantNames) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const resolved = targetGraph.resolveNpcId(raw);
        if (!resolved || seen.has(resolved) || !targetGraph.npcs.has(resolved)) continue;
        // Check the matched source hash, even for previously seeded roles.
        seen.add(resolved);
        out.push(resolved);
    }
    return out;
}

// This path never starts a request. Verify the live, named action rather
// than letting a model, summary, alias, affinity counter or quoted plan
// operate a gate. The stage revision travels with the event on a swipe.
function verifiedLoreStage(graph, id, stages, floor, row, filter) {
    if (!stages?.length || !row || row.is_user || row.is_system || !Number.isInteger(floor)) return;
    const name=graph.npcs.get(id)?.name;
    if (!name || graph.resolveNpcId(name)!==id) return;
    const prose=turnEvidence(rowData(row).text,floor,filter).prose;
    const lines=prose.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu,'…')
        .split(/[。！\n]/u).map(t=>t.trim());
    const matches=stages.filter(({trigger})=>trigger.startsWith(name) &&
        /^(?:已|已经|正式|亲自|亲手)?(?:接任|就任|出任|升任|成为|加入|取得|完成|通过|离开|归还|交还|摘下|签署|签收|领到|抵达|返回|找回|转任|当选|辞去|进入)了?[\p{L}\d·]{2,48}$/u.test(trigger.slice(name.length)) &&
        !/如果|以为|似乎|准备|打算|之后|传闻|假装|假冒|冒充|计划|将要|尚未|宣布|谎称/.test(trigger) &&
        lines.filter(line=>line===trigger).length===1);
    if(matches.length!==1) return;
    const {trigger,fields,stageId,stageLabel,stageOrder}=matches[0];
    for(const fid of graph.factsByFloor.get(floor)||[]) {
        const f=graph.facts.get(fid), e=graph.events.get(f?.eventId);
        if (!e || e.backfill || e.npcRepair || e.floorStamp!==floorStamp(row) || (e.swipe??0)!==(row.swipe_id??0) ||
            !e.participants?.includes(id) || e.partialDelta || e.incompleteExtraction ||
            f.isSecret || f.isFalseRumor || f.inferenceTarget || f.manual || f.authorOriginalContent || graph._isUnnumberedFlashback?.(f) ||
            f.subtle || f.requiresAbilities?.length || f.evidenceIssue || f.content?.replace(/[。！]$/u,'')!==trigger) continue;
        const edge=graph.knowledgeAt(id,fid,floor);
        if (edge?.sourceType!=='ACTOR' || edge.manual || edge.forgotten || edge.confidence===0 || edge.distortedContent) continue;
        return {fields,originEvent:e.id,fid,trigger,stageId,stageLabel,stageOrder};
    }
}

const LORE_PROFILE_FIELDS = ['identity', 'role', 'affiliation', 'selfTitle', 'appearance', 'status', 'publicTraits', 'privateTraits'];
const LORE_SEED_CACHE_MAX = 64;
const LORE_SEED_CACHE_TTL_MS = 15 * 60 * 1000;
const loreSeedCache = new Map();

function loreSeedCacheKey(chatId, npcName, hash, routeKey) {
    return `${chatId || ''}\0${String(npcName || '').trim().toLowerCase()}\0${hash || ''}\0${routeKey || ''}`;
}

export function clearLoreSeedCache(chatId = null) {
    if (!chatId) {
        loreSeedCache.clear();
        return;
    }
    const prefix = `${chatId}\0`;
    for (const k of [...loreSeedCache.keys()]) {
        if (k.startsWith(prefix)) loreSeedCache.delete(k);
    }
}

function readLoreSeedCache(chatId, npcName, hash, routeKey) {
    if (!chatId || !npcName || !hash || !routeKey) return null;
    const key = loreSeedCacheKey(chatId, npcName, hash, routeKey);
    const hit = loreSeedCache.get(key);
    if (!hit) return null;
    if ((Date.now() - hit.at) > LORE_SEED_CACHE_TTL_MS) {
        loreSeedCache.delete(key);
        return null;
    }
    // Refresh LRU order
    loreSeedCache.delete(key);
    loreSeedCache.set(key, hit);
    return {
        ...hit,
        extracted: {
            ...hit.extracted,
            aliases: [...(hit.extracted.aliases || [])],
            abilities: [...(hit.extracted.abilities || [])],
            relations: (hit.extracted.relations || []).map(r => ({ ...r }))
        }
    };
}

function writeLoreSeedCache(chatId, npcName, hash, routeKey, payload) {
    if (!chatId || !npcName || !hash || !routeKey || !payload?.extracted) return;
    const key = loreSeedCacheKey(chatId, npcName, hash, routeKey);
    loreSeedCache.delete(key);
    loreSeedCache.set(key, {
        at: Date.now(),
        llmResponded: Boolean(payload.llmResponded),
        emptyReply: Boolean(payload.emptyReply),
        extracted: {
            ...payload.extracted,
            aliases: [...(payload.extracted.aliases || [])],
            abilities: [...(payload.extracted.abilities || [])],
            relations: (payload.extracted.relations || []).map(r => ({ ...r }))
        }
    });
    while (loreSeedCache.size > LORE_SEED_CACHE_MAX) {
        const oldest = loreSeedCache.keys().next().value;
        loreSeedCache.delete(oldest);
    }
}

/**
 * 统一角色世界书建档判定状态机：所有入口共用唯一真值。
 * 不区分新建角色还是被回滚清空/未建档的已有角色（含主角与 NPC）。
 */
export function evaluateLoreSeedNeed(targetGraph, npcOrId, {
    allowLlm = true,
    canUseSubApi = false,
    pendingRollbackFloor = null
} = {}) {
    const npc = typeof npcOrId === 'string'
        ? targetGraph?.npcs?.get(targetGraph.npcs.has(npcOrId) ? npcOrId : targetGraph.resolveNpcId?.(npcOrId))
        : npcOrId;
    if (!npc) {
        return { needsSeed: true, needsLlmUpgrade: false, needsStageCheck: false, reason: 'new_npc' };
    }
    const prof = npc.profile;
    const hasLockedStages = Boolean(Array.isArray(prof?.loreStages) && prof.loreStages.some(s => s && !s.unlocked));
    if (!prof || typeof prof !== 'object') {
        return { needsSeed: true, needsLlmUpgrade: false, needsStageCheck: false, reason: 'empty_profile' };
    }
    if (Number.isInteger(pendingRollbackFloor) && Array.isArray(prof.revisions) && prof.revisions.length) {
        const seededRevs = prof.revisions.filter(r => r?.loreSeeded);
        if (seededRevs.length > 0 && seededRevs.every(r => r.floor === pendingRollbackFloor)) {
            return { needsSeed: true, needsLlmUpgrade: false, needsStageCheck: hasLockedStages, reason: 'will_rollback' };
        }
    }
    if (!prof.loreSeeded) {
        if (prof.loreStatus === 'missing') {
            return { needsSeed: false, needsLlmUpgrade: false, needsStageCheck: false, reason: 'confirmed_missing' };
        }
        if (prof.loreStatus === 'local' && prof.loreEntryHash) {
            if (allowLlm && canUseSubApi && prof.loreLlmTriedHash !== prof.loreEntryHash) {
                return { needsSeed: true, needsLlmUpgrade: true, needsStageCheck: hasLockedStages, reason: 'local_upgrade' };
            }
            return { needsSeed: false, needsLlmUpgrade: false, needsStageCheck: hasLockedStages, reason: 'local_ready' };
        }
        return { needsSeed: true, needsLlmUpgrade: false, needsStageCheck: hasLockedStages, reason: prof.loreStatus || 'unseeded' };
    }
    if (allowLlm && canUseSubApi && prof.loreStatus !== 'ready' && prof.loreEntryHash && prof.loreLlmTriedHash !== prof.loreEntryHash) {
        return { needsSeed: true, needsLlmUpgrade: true, needsStageCheck: hasLockedStages, reason: 'llm_upgrade' };
    }
    return { needsSeed: false, needsLlmUpgrade: false, needsStageCheck: hasLockedStages, reason: 'ready' };
}

export { applyLoreRelationsToNpc };

export function loreCharNameFor(ctx) {
    const raw = String(ctx?.name2 || '').trim();
    return raw && !looksLikeCardTitleLabel(raw) ? raw : '';
}

export async function loadSharedLoreEntries(ctx, { shared = null, watchLore = null, signal = null } = {}) {
    const track = book => {
        if (shared) (shared.books ??= []).push(book);
        watchLore?.(book);
    };
    const explicitSummaryBook = String(ctx?.chatMetadata?.ta_big_summary_v1?.book || '').trim();
    const load = () => boundedTurnWait(collectCharacterLoreEntries(ctx, {
        excludeBooks: explicitSummaryBook ? [explicitSummaryBook] : [],
        watchLore: track
    }), 20000, signal);
    let entries;
    try {
        if (shared) {
            if (!shared.promise) shared.promise = load();
            entries = await shared.promise;
            if (watchLore && Array.isArray(shared.books)) {
                for (const book of shared.books) watchLore(book);
            }
        } else {
            entries = await load();
        }
    } catch {
        entries = [];
        entries.incomplete = true;
    }
    return entries;
}

export async function prepareTurnLoreSeeds(ctx, chatId, candidateNames = [], {
    floorIndex = null,
    pendingRollbackFloor = null,
    encounterText = '',
    shared = null,
    allowLlm = true,
    allowExcluded = false,
    signal = null,
    targetGraph = graph,
    canCommit = null,
    cardTitle = ''
} = {}) {
    if (!ctx || !chatId || !Array.isArray(candidateNames) || !candidateNames.length) return null;
    const initSettings = getSettings();
    if (!initSettings.enabled || initSettings.autoSeedProfileFromLore === false) return null;
    const expectedRoute = analysisRoute(initSettings);
    const { config: initApiCfg } = analysisProvider(initSettings);
    const initCanUseSubApi = initApiCfg.mode !== 'tavern';
    const filterCard = typeof cardTitle === 'string' && looksLikeCardTitleLabel(cardTitle) ? cardTitle.trim().toLowerCase() : '';
    const candidates = [];
    const seenKeys = new Set();
    for (const rawName of candidateNames) {
        if (typeof rawName !== 'string') continue;
        const cleanName = rawName.trim();
        const lower = cleanName.toLowerCase();
        if (!cleanName || cleanName.length < 2 || GROUP_TERMS.has(lower) || isGenericTitleAlias(cleanName)) continue;
        if (filterCard && lower === filterCard) continue;
        if (!allowExcluded && targetGraph.findExcludedNpc?.(cleanName)) continue;
        const resolved = targetGraph.resolveNpcId?.(cleanName) || cleanName;
        const existingNpc = targetGraph.npcs.get(resolved);
        const need = evaluateLoreSeedNeed(targetGraph, existingNpc || null, {
            allowLlm,
            canUseSubApi: initCanUseSubApi,
            pendingRollbackFloor
        });
        const isUntouchedProtag = Boolean(
            existingNpc && existingNpc.id === targetGraph.activePersonaId &&
            !existingNpc.profile?.loreSeeded && !existingNpc.profile?.loreEntryHash && !existingNpc.profile?.loreStatus
        );
        if (!need.needsSeed || (existingNpc && need.reason !== 'will_rollback' && !isUntouchedProtag)) continue;
        if (targetGraph.isContextualAlias?.(cleanName)) continue;
        const dedup = resolved.toLowerCase();
        if (seenKeys.has(dedup)) continue;
        seenKeys.add(dedup);
        candidates.push({
            raw: existingNpc?.name || cleanName,
            resolved,
            aliases: existingNpc?.aliases || []
        });
    }
    if (!candidates.length) return null;
    const cache = shared || {};
    const entries = await loadSharedLoreEntries(ctx, { shared: cache, signal });
    if (signal?.aborted || (canCommit && !canCommit()) || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) return null;

    const loreUserName = String(ctx?.name1 || '').trim();
    const loreCharName = loreCharNameFor(ctx);
    const seeds = new Map();
    const hasCard = Boolean(ctx.characters?.[ctx.characterId]);
    let llmStopped = false;
    for (const cand of candidates) {
        const s = getSettings();
        if (signal?.aborted || !s.enabled || s.autoSeedProfileFromLore === false ||
            (canCommit && !canCommit()) || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) return null;
        const localSeed = extractLocalLoreSeed(ctx, cand.raw, cand.aliases, entries, { allowAbilities: true, charName: loreCharName });
        const { match, resolvedLoreText, fromCardOnly } = localSeed;
        const stageCatalog = Array.isArray(match.stageCatalog) ? match.stageCatalog : [];
        if (!match.matched.length && !match.stages?.length && !stageCatalog.length && !fromCardOnly) {
            const record = {
                matched: false,
                incomplete: Boolean(entries.incomplete),
                bookRead: Boolean(entries.bookRead),
                hasCard,
                match,
                extracted: null,
                stages: [],
                stageCatalog: []
            };
            seeds.set(cand.raw.toLowerCase(), record);
            seeds.set(cand.resolved.toLowerCase(), record);
            continue;
        }
        let extracted = null;
        let llmAttempted = false;
        let fromCache = false;
        const { kind, config } = analysisProvider(s);
        const canUseSubApi = config.mode !== 'tavern';
        if (!expectedRoute || expectedRoute !== analysisRoute(s)) return null;
        if (allowLlm && !fromCardOnly && match.combinedText && canUseSubApi && !inheritPaused(s)) {
            const cached = match.hash ? readLoreSeedCache(chatId, cand.raw, match.hash, expectedRoute) : null;
            if (cached) {
                extracted = cached.extracted;
                llmAttempted = true;
                fromCache = true;
            } else if (!llmStopped) {
                llmAttempted = true;
                const call = createLinkedAbort(signal);
                try {
                    const msgs = buildLoreProfileMessages(cand.raw, cand.aliases, encounterText, resolvedLoreText, s?.customPrompts?.loreProfileSync || '');
                    const loreSys = buildBackfillSystemPrompt(msgs[0].content, {
                        mode: config.mode,
                        customSystemPrefix: config.customSystemPrefix || ''
                    });
                    extracted = await traceApiCall('世界书建档', ctx, async diagnostics => {
                        const raw = await boundedTurnWait(generateSummary(config, {
                            ...STRUCTURED_EXTRACTION_OPTIONS, singleResult:true,
                            kind,
                            systemPrompt: loreSys,
                            requireComplete: true,
                            prompt: msgs[1].content,
                            diagnostics,
                            responseLength: 1536,
                            timeoutMs: 60000,
                            signal: call.signal
                        }, ctx), 60000, signal, call.abort);
                        diagnostics.responseChars = raw?.length;
                        diagnostics.decoding = true;
                        const parsed = parseLoreProfileResponse(raw, cand.raw, { userName: loreUserName, charName: loreCharName });
                        if (!parsed) throw Object.assign(Error('世界书建档返回格式不完整'), { code: 'INVALID_JSON' });
                        return parsed;
                    }, floorIndex);
                    if (signal?.aborted || (canCommit && !canCommit()) || storeState.activeGraphChatId !== chatId || currentChatId() !== chatId) return null;
                    if (!getSettings().enabled) return null;
                } catch (err) {
                    if (signal?.aborted) return null;
                    if (isTimeoutError(err) || [401, 403, 429].includes(err?.status)) llmStopped = true;
                    log('副 API 对齐世界书档案失败，回退本地启发式提取:', err?.message || err);
                } finally {
                    call.cleanup();
                }
            }
        }
        const llmResponded = Boolean(extracted);
        const emptyReply = Boolean(extracted && !LORE_PROFILE_FIELDS.some(key => extracted[key]));
        const deferredLlm = Boolean(!allowLlm && !fromCardOnly && canUseSubApi && match.combinedText && !inheritPaused(s));
        const partial = Boolean(entries.incomplete || (allowLlm && !fromCardOnly && canUseSubApi && !extracted && match.combinedText));
        const local = localSeed.extracted;
        if (!extracted) {
            if (partial && match.combinedText) traceFlow('fallback', floorIndex, {}, true);
            extracted = local;
        } else if (!fromCache) {
            if (local.identity && extracted.role === local.identity) extracted.role = local.role;
            for (const k of ['role', 'identity', 'affiliation', 'selfTitle', 'appearance', 'publicTraits']) {
                if (!extracted[k] && local[k]) extracted[k] = local[k];
            }
            if (!extracted.aliases?.length && local.aliases?.length) extracted.aliases = [...local.aliases];
            if (!extracted.relations?.length && local.relations?.length) extracted.relations = local.relations.map(r => ({ ...r }));
        }
        extracted.abilities = match.abilities || [];
        if (!fromCache && (loreUserName || loreCharName)) {
            for (const field of LORE_PROFILE_FIELDS) {
                if (typeof extracted[field] === 'string' && extracted[field]) {
                    extracted[field] = resolveLorePlaceholders(extracted[field], { userName: loreUserName, charName: loreCharName });
                }
            }
            if (Array.isArray(extracted.relations)) {
                extracted.relations = extracted.relations.map(r => ({
                    ...r,
                    target: resolveLorePlaceholders(r.target, { userName: loreUserName, charName: loreCharName }),
                    kind: resolveLorePlaceholders(r.kind, { userName: loreUserName, charName: loreCharName }),
                    stance: resolveLorePlaceholders(r.stance, { userName: loreUserName, charName: loreCharName }),
                    ...(r.addressAs ? { addressAs: resolveLorePlaceholders(r.addressAs, { userName: loreUserName, charName: loreCharName }) } : {}),
                    note: resolveLorePlaceholders(r.note, { userName: loreUserName, charName: loreCharName })
                }));
            }
        }
        if (llmResponded && !fromCache && !partial && match.hash) {
            writeLoreSeedCache(chatId, cand.raw, match.hash, expectedRoute, {
                extracted,
                llmResponded: true,
                emptyReply
            });
        }
        const hasProfile = LORE_PROFILE_FIELDS.some(k => extracted?.[k]) || extracted.aliases?.length > 0 || extracted.abilities.length > 0;
        const record = {
            matched: true,
            match,
            extracted,
            hasProfile,
            partial,
            deferredLlm,
            llmAttempted,
            llmResponded,
            fromCache,
            canUseSubApi: Boolean(allowLlm && canUseSubApi && !fromCardOnly),
            emptyReply,
            incomplete: Boolean(entries.incomplete),
            bookRead: Boolean(entries.bookRead),
            hasCard,
            fromCardOnly,
            stages: match.stages || [],
            stageCatalog
        };
        seeds.set(cand.raw.toLowerCase(), record);
        seeds.set(cand.resolved.toLowerCase(), record);
    }
    return { shared: cache, entries, seeds };
}

export function applyLoreSeedToNpc(targetGraph, npcId, loreResult, {
    floor = null,
    originEvent = null,
    recordRevision = true,
    chatId = null
} = {}) {
    if (!loreResult?.seeds?.size || !npcId) return { applied: false };
    const resolved = targetGraph.npcs.has(npcId) ? npcId : targetGraph.resolveNpcId(npcId);
    const npc = targetGraph.npcs.get(resolved);
    if (!npc || targetGraph.isNpcArchived?.(resolved)) return { applied: false };
    const seed = loreResult.seeds.get(resolved.toLowerCase()) || loreResult.seeds.get(String(npc.name || '').toLowerCase());
    if (!seed) return { applied: false };
    if (!seed.matched) {
        if (!seed.hasCard && !seed.bookRead && !seed.incomplete) return { applied: false };
        if (npc.profile?.loreEntryHash) return { applied: false };
        const state = seed.incomplete ? 'waiting' : 'missing';
        if (npc.profile?.loreStatus !== state) {
            targetGraph.updateNpcProfile(resolved, {}, {
                floor: Number.isInteger(floor) ? floor : null,
                originEvent,
                source: 'lorebook',
                recordRevision: false,
                loreStatus: state,
                loreSeeded: false
            });
        }
        return { applied: true, changed: false, matched: false, hasStages: false, hasLockedStages: false, partial: Boolean(seed.incomplete), needsLlm: false, llmAttempted: false };
    }
    const wasSeededBefore = Boolean(npc.profile?.loreSeeded);
    const dated = recordRevision && Number.isInteger(floor);
    const needsLlm = Boolean(seed.deferredLlm);
    const loreStatus = seed.fromCardOnly
        ? (seed.incomplete ? 'partial' : 'local')
        : (seed.partial || (!seed.hasProfile && !needsLlm) ? 'partial' : (seed.canUseSubApi && !seed.emptyReply ? 'ready' : 'local'));
    const upd = targetGraph.updateNpcProfile(resolved, seed.extracted, {
        floor: Number.isInteger(floor) ? floor : null,
        originEvent,
        source: 'lorebook',
        recordRevision: dated,
        onlyEmpty: false,
        underlay: !wasSeededBefore,
        allowAbilities: true,
        replaceAbilities: !seed.incomplete,
        addAliases: seed.extracted.aliases || [],
        addAbilities: seed.extracted.abilities || [],
        loreSeeded: !seed.partial && !needsLlm && seed.hasProfile && !seed.fromCardOnly,
        loreStatus,
        ...(seed.match?.hash && !needsLlm ? { loreEntryHash: seed.match.hash } : {}),
        ...(seed.match?.hash && !needsLlm && seed.llmResponded && !seed.partial ? { loreLlmTriedHash: seed.match.hash } : {})
    });
    const stageSync = Array.isArray(seed.stageCatalog) && seed.stageCatalog.length
        ? targetGraph.syncNpcLoreStages?.(resolved, seed.stageCatalog)
        : null;
    const relCount = applyLoreRelationsToNpc(targetGraph, resolved, seed.extracted?.relations, { floor, originEvent });
    const changed = Boolean(upd.changed || relCount > 0 || stageSync?.changed);
    const hasLockedStages = Boolean(targetGraph.npcs.get(resolved)?.profile?.loreStages?.some(s => s && !s.unlocked));
    if (chatId && changed) {
        traceFlow('profile', floor, { profiles: 1, grants: 0 });
        recordMemoryOp(chatId, {
            opType: 'npc_profile',
            floor: Number.isInteger(floor) ? floor : undefined,
            title: `世界书角色建档 · ${resolved}`,
            summary: seed.fromCardOnly
                ? `已从角色卡设定对齐「${resolved}」的基础档案（本地提取）${relCount ? ` · 初始关系 ${relCount} 项` : ''}`
                : `已从 ${seed.match.matched.length} 条角色世界书对齐「${resolved}」的固有属性骨架${seed.fromCache ? '（复用解析缓存）' : (seed.canUseSubApi ? '' : '（本地提取）')}${relCount ? ` · 初始关系 ${relCount} 项` : ''}${stageSync?.loreStages?.length ? ` · 识别 ${stageSync.loreStages.length} 个设定阶段` : ''}`
        });
    }
    return {
        applied: true,
        changed,
        matched: true,
        hasStages: Boolean(seed.stages?.length),
        hasLockedStages,
        partial: Boolean(seed.partial),
        needsLlm,
        llmAttempted: Boolean(seed.llmAttempted)
    };
}

export function applyLocalLoreToNpc(targetGraph, ctx, npcId, entries, {
    floor = null,
    originEvent = null,
    recordRevision = true,
    allowAbilities = true,
    updateMissingStatus = false
} = {}) {
    if (!targetGraph || !ctx || !npcId || !Array.isArray(entries)) return 0;
    const resolved = targetGraph.npcs.has(npcId) ? npcId : targetGraph.resolveNpcId(npcId);
    const npc = targetGraph.npcs.get(resolved);
    if (!npc || targetGraph.isNpcArchived?.(resolved) || targetGraph.findExcludedNpc?.(resolved)) return 0;
    const { match, extracted, hasProfile, fromCardOnly } = extractLocalLoreSeed(
        ctx,
        npc.name || resolved,
        npc.aliases || [],
        entries,
        { allowAbilities, charName: loreCharNameFor(ctx) }
    );
    const stageSync = Array.isArray(match.stageCatalog) && match.stageCatalog.length
        ? targetGraph.syncNpcLoreStages?.(resolved, match.stageCatalog)
        : null;
    const relCount = applyLoreRelationsToNpc(targetGraph, resolved, extracted?.relations, { floor, originEvent });
    const p = targetGraph.getNpcProfile(resolved);
    if (!hasProfile) {
        if (updateMissingStatus && !match.matched.length && entries.bookRead && !entries.incomplete && !p.loreSeeded && !p.loreEntryHash) {
            targetGraph.updateNpcProfile(resolved, {}, {
                floor: Number.isInteger(floor) ? floor : null,
                originEvent,
                source: 'lorebook',
                recordRevision: false,
                loreStatus: 'missing',
                loreSeeded: false
            });
        }
        return relCount + (stageSync?.changed ? 1 : 0);
    }
    const patch = {};
    const existingVals = LORE_PROFILE_FIELDS.map(k => p[k]).filter(Boolean);
    for (const k of ['role', 'identity', 'affiliation', 'selfTitle', 'appearance', 'publicTraits']) {
        if (!extracted[k] || p.manualFields?.includes(k)) continue;
        if (p[k]) continue;
        if (existingVals.includes(extracted[k]) || Object.values(patch).includes(extracted[k])) continue;
        patch[k] = extracted[k];
    }
    const newAliases = (extracted.aliases || []).filter(a => !(npc.aliases || []).includes(a));
    const newAbilities = allowAbilities ? (extracted.abilities || []) : [];
    const needsAbilitySync = allowAbilities && newAbilities.some(a => !(npc.abilities || []).includes(a));
    const needsHashUpdate = Boolean(match.hash && npc.profile?.loreEntryHash !== match.hash);
    if (!Object.keys(patch).length && !newAliases.length && !needsAbilitySync && !needsHashUpdate && p.loreStatus) return relCount + (stageSync?.changed ? 1 : 0);
    const upd = targetGraph.updateNpcProfile(resolved, patch, {
        floor: Number.isInteger(floor) ? floor : null,
        originEvent,
        source: 'lorebook',
        recordRevision: recordRevision && Number.isInteger(floor),
        onlyEmpty: true,
        underlay: !p.loreSeeded,
        allowAbilities,
        replaceAbilities: false,
        addAliases: newAliases,
        addAbilities: newAbilities,
        ...(!p.loreSeeded && { loreStatus: entries.incomplete ? 'partial' : 'local' }),
        ...(match.hash && !entries.incomplete && !fromCardOnly && !p.loreSeeded ? { loreEntryHash: match.hash } : {})
    });
    if (!upd.changed) return relCount + (stageSync?.changed ? 1 : 0);
    return Object.keys(patch).length + (upd.addedAbilities?.length ? 1 : 0) + (newAliases.length ? 1 : 0) + relCount + (stageSync?.changed ? 1 : 0);
}

export async function seedBackfillNpcsLocally(targetGraph, ctx, npcIds, {
    shared = null,
    floor = null,
    originEvent = null,
    watchLore = null,
    signal = null
} = {}) {
    if (!targetGraph || !ctx || !Array.isArray(npcIds) || !npcIds.length || signal?.aborted) return 0;
    const entries = await loadSharedLoreEntries(ctx, { shared, watchLore, signal });
    if (signal?.aborted) return 0;
    let total = 0;
    for (const id of new Set(npcIds.filter(Boolean))) {
        total += applyLocalLoreToNpc(targetGraph, ctx, id, entries, { floor, originEvent, allowAbilities: true });
    }
    return total;
}

export async function syncNpcProfileFromLore(chatId, npcId, { shared = null, floorIndex = null, force = false, expectedStamp = null, source = null, expectedProse = null, filter = null, pendingRefusedGrants = null, signal = null } = {}) {
    if (!chatId || !npcId || storeState.activeGraphChatId !== chatId || currentChatId() !== chatId) {
        return { ok: false, reason: 'inactive_chat' };
    }
    const initSettings = getSettings();
    const expectedRoute=analysisRoute(initSettings);
    if (!force && !initSettings.enabled) {
        return { ok: false, reason: 'disabled' };
    }
    const resolved = graph.resolveNpcId(npcId);
    const npc = graph.npcs.get(resolved);
    if (!npc) return { ok: false, reason: 'missing_npc' };
    const ctx = getContext();
    if (!ctx) return { ok: false, reason: 'no_context' };
    const profileFilter = filter || currentStoryFilter(initSettings);
    let liveStamp = expectedStamp;
    let sourceRef = null;
    let lockedProse = expectedProse;
    if (!force && (expectedStamp || source) && Number.isInteger(floorIndex)) {
        if (source) {
            const ref = { ...source, chatId, floor: floorIndex, ...(expectedStamp ? { stamp: expectedStamp } : {}) };
            const rec = reconcileLiveTurnSource(ctx, ref, { allowArchived: true, filter: profileFilter, expectedProse: lockedProse });
            if (!rec.ok) {
                traceFlow('rejected', floorIndex);
                return { ok: false, reason: 'floor_changed' };
            }
            sourceRef = rec.live;
            liveStamp = rec.live.stamp;
            if (rec.rebound) traceFlow('rebound', floorIndex);
        } else {
            const liveFloor = ctx.chat?.[floorIndex];
            if (!liveFloor || floorStamp(liveFloor) !== expectedStamp) {
                traceFlow('rejected', floorIndex);
                return { ok: false, reason: 'floor_changed' };
            }
            sourceRef = silentSource(ctx, floorIndex, true);
        }
        if (lockedProse == null && ctx.chat?.[floorIndex]) {
            lockedProse = turnEvidence(rowData(ctx.chat[floorIndex]).text, floorIndex, profileFilter).prose;
        }
    }

    traceFlow('checkProfile',floorIndex);
    const entries = await loadSharedLoreEntries(ctx, { shared, signal });
    if (signal?.aborted || currentChatId() !== chatId) return {ok:false,reason:'chat_changed'};
    // A temporarily absent card is not evidence that its book was
    // removed. Avoid publishing a spurious empty profile during generation.
    if (!entries.length && !entries.bookRead && !entries.incomplete && !ctx.characters?.[ctx.characterId])
        return {ok:false,reason:'no_lore_match'};
    const loreUserName = String(ctx?.name1 || '').trim();
    const loreCharName = loreCharNameFor(ctx);
    const localSeed = extractLocalLoreSeed(ctx, npc.name || resolved, npc.aliases || [], entries, { allowAbilities: true, charName: loreCharName });
    const { match, resolvedLoreText, fromCardOnly } = localSeed;
    const stageCatalog = Array.isArray(match.stageCatalog) ? match.stageCatalog : [];
    if (!match.matched.length && !match.stages?.length && !stageCatalog.length && !fromCardOnly) {
        const state=entries.incomplete?'waiting':'missing';
        traceFlow(state==='waiting'?'waitBook':'noMatch',floorIndex,{},state==='waiting');
        if (!force && (npc.profile?.loreStatus!==state || (state==='missing' && entries.bookRead && npc.profile?.loreEntryHash))) await enqueueGraphWrite(chatId,async()=>{
            const liveCtx = getContext();
            if (signal?.aborted || storeState.activeGraphChatId!==chatId || graph.npcs.get(resolved)!==npc) return;
            if (sourceRef) {
                const rec = reconcileLiveTurnSource(liveCtx, sourceRef, { allowArchived: true, filter: profileFilter, expectedProse: lockedProse });
                if (!rec.ok) { traceFlow('rejected', floorIndex); return; }
                if (rec.rebound) { sourceRef = rec.live; liveStamp = rec.live.stamp; traceFlow('rebound', floorIndex); }
            }
            storeState.activeWriteContext.floor=floorIndex;
            // Only a complete, readable book can establish that a former
            // source is gone. Story and manual fields have independent owners.
            const patch={};
            if (state==='missing' && entries.bookRead && npc.profile?.loreEntryHash) {
                const {fields}=graph.getNpcProfileHistory(resolved);
                for (const [field,ref] of Object.entries(fields)) {
                    if (ref.source==='lorebook' && npc.profile[field]) patch[field]=null;
                }
            }
            const withdrawn=Object.keys(patch).length;
            graph.updateNpcProfile(resolved,patch, {floor:floorIndex,source:'lorebook',loreStatus:state,
                loreSeeded:false,...(state==='missing' && entries.bookRead ?
                    {loreEntryHash:'',allowAbilities:true,addAbilities:[],replaceAbilities:true}:{})});
            if (withdrawn) traceFlow('withdrawn',floorIndex,{fields:withdrawn});
            await persistCurrentGraph(chatId);
        });
        return {ok:false,reason:entries.incomplete?'lore_unavailable':'no_lore_match'};
    }
    const s = getSettings();
    if (!force && !s.enabled) return { ok: false, reason: 'disabled' };
    const {kind, config} = analysisProvider(s);
    const canUseSubApi = config.mode !== 'tavern';
    const unchanged=!force && !entries.incomplete && !fromCardOnly && npc.profile?.loreSeeded && npc.profile?.loreEntryHash === match.hash &&
        (!canUseSubApi || npc.profile?.loreStatus === 'ready' || npc.profile?.loreLlmTriedHash === match.hash) &&
        (graph.formatNpcProfileText(resolved).hasAny || npc.profile?.abilityBase);
    const localOnly=unchanged || fromCardOnly || !match.combinedText;
    const literalStageHit = verifiedLoreStage(graph, resolved, match.stages, floorIndex, ctx.chat?.[floorIndex], profileFilter);
    const stageCatalogNeedsSync = stageCatalog.length > 0 && (
        !Array.isArray(npc.profile?.loreStages) ||
        npc.profile.loreStages.length !== stageCatalog.length ||
        stageCatalog.some((st, idx) => npc.profile.loreStages[idx]?.id !== st.id || npc.profile.loreStages[idx]?.summaryHash !== st.summaryHash)
    );
    const canRunMilestoneEval = !force && Number.isInteger(floorIndex) && floorIndex > 0 &&
        canUseSubApi && !inheritPaused(s) && stageCatalog.length > 0 &&
        !literalStageHit && hasMilestoneSignalForNpc(graph, resolved, floorIndex, stageCatalog);
    if (unchanged && !literalStageHit && !stageCatalogNeedsSync && !canRunMilestoneEval) {
        traceFlow('unchanged',floorIndex);
        return { ok: true, skipped: true, reason: 'already_seeded' };
    }

    const rawMsg = Number.isInteger(floorIndex) && ctx.chat?.[floorIndex]
        ? rowData(ctx.chat[floorIndex]).text
        : '';
    // 修复 #17：严格遵守正文提取规则；规则过滤结果为空时绝不回退发送被排除的原始正文
    const encounterText = rawMsg
        ? (extractQueryFloorText({ is_user: Boolean(ctx.chat?.[floorIndex]?.is_user), mes: rawMsg }, currentStoryFilter(s), floorIndex)?.text || '')
        : '';

    let extracted = null;
    let fromCache = false;
    if (!expectedRoute || expectedRoute!==analysisRoute(s)) return {ok:false,reason:'route_changed'};
    if (!localOnly && canUseSubApi && (force || !inheritPaused(s))) {
        if (!force && !getSettings().enabled) return { ok: false, reason: 'disabled' };
        const cached = !force && match.hash ? readLoreSeedCache(chatId, npc.name || resolved, match.hash, expectedRoute) : null;
        if (cached) {
            extracted = cached.extracted;
            fromCache = true;
        } else {
            const call = createLinkedAbort(signal);
            try {
                const msgs = buildLoreProfileMessages(npc.name || resolved, npc.aliases || [], encounterText, resolvedLoreText, s?.customPrompts?.loreProfileSync || '');
                const loreSys = buildBackfillSystemPrompt(msgs[0].content, {
                    mode: config.mode,
                    customSystemPrefix: config.customSystemPrefix || ''
                });
                extracted = await traceApiCall('世界书建档', ctx, async diagnostics => {
                    const raw = await boundedTurnWait(generateSummary(config, {
                        ...STRUCTURED_EXTRACTION_OPTIONS, singleResult:true,
                        kind,
                        systemPrompt: loreSys, requireComplete:true,
                        prompt: msgs[1].content,
                        diagnostics,
                        responseLength: 1536,
                        timeoutMs: 60000, signal: call.signal
                    }, ctx), 60000, signal, call.abort);
                    diagnostics.responseChars = raw?.length;
                    diagnostics.decoding = true;
                    const parsed = parseLoreProfileResponse(raw, npc.name || resolved, { userName: loreUserName, charName: loreCharName });
                    if (!parsed) throw Object.assign(Error('世界书建档返回格式不完整'), { code: 'INVALID_JSON' });
                    return parsed;
                }, floorIndex);
                if (signal?.aborted || storeState.activeGraphChatId !== chatId || currentChatId() !== chatId) return { ok: false, reason: 'chat_changed' };
                if (!force && !getSettings().enabled) return { ok: false, reason: 'disabled' };
            } catch (err) {
                if (signal?.aborted) return {ok:false,reason:'chat_changed'};
                log('副 API 对齐世界书档案失败，回退本地启发式提取:', err?.message || err);
            } finally {
                call.cleanup();
            }
        }
    }
    // Empty strings are a valid model response shape but cannot complete
    // an NPC file. Keep real fields and salvage labeled book values locally.
    const fields=LORE_PROFILE_FIELDS;
    const llmResponded = Boolean(extracted);
    const emptyReply=extracted && !fields.some(key=>extracted[key]);
    const partial = entries.incomplete || (canUseSubApi && !extracted && !localOnly);
    const local=localSeed.extracted;
    if (!extracted) {
        if (partial && !localOnly) traceFlow('fallback',floorIndex,{},true);
        extracted = local;
    } else if (!fromCache) {
        if (local.identity && extracted.role===local.identity) extracted.role=local.role;
        for (const k of ['role','identity','affiliation','selfTitle','appearance','publicTraits']) if (!extracted[k] && local[k]) extracted[k]=local[k];
        if (!extracted.aliases?.length && local.aliases?.length) extracted.aliases = [...local.aliases];
        if (!extracted.relations?.length && local.relations?.length) extracted.relations = local.relations.map(r => ({ ...r }));
    }
    // A profile response cannot introduce powers from the encounter, a
    // later route or unsupported free text. Use only labeled book entries.
    extracted.abilities=match.abilities || [];
    const hasProfile=fields.some(k=>extracted?.[k]) || extracted.aliases?.length>0 || extracted.abilities.length>0;
    if (extracted && !fromCache && (loreUserName || loreCharName)) {
        for (const field of fields) {
            if (typeof extracted[field] === 'string' && extracted[field]) {
                extracted[field] = resolveLorePlaceholders(extracted[field], {
                    userName: loreUserName,
                    charName: loreCharName
                });
            }
        }
        if (Array.isArray(extracted.relations)) {
            extracted.relations = extracted.relations.map(r => ({
                ...r,
                target: resolveLorePlaceholders(r.target, { userName: loreUserName, charName: loreCharName }),
                kind: resolveLorePlaceholders(r.kind, { userName: loreUserName, charName: loreCharName }),
                stance: resolveLorePlaceholders(r.stance, { userName: loreUserName, charName: loreCharName }),
                ...(r.addressAs ? { addressAs: resolveLorePlaceholders(r.addressAs, { userName: loreUserName, charName: loreCharName }) } : {}),
                note: resolveLorePlaceholders(r.note, { userName: loreUserName, charName: loreCharName })
            }));
        }
    }
    if (llmResponded && !fromCache && !partial && match.hash) {
        writeLoreSeedCache(chatId, npc.name || resolved, match.hash, expectedRoute, {
            extracted,
            llmResponded: true,
            emptyReply
        });
    }

    const res = await enqueueGraphWrite(chatId, async () => {
        if (signal?.aborted || expectedRoute!==analysisRoute() || storeState.activeGraphChatId !== chatId || currentChatId() !== chatId || !graph.npcs.has(resolved)) {
            return { changed: false, npcId: resolved };
        }
        if (!force && !getSettings().enabled) {
            return { changed: false, npcId: resolved };
        }
        const liveCtx = getContext();
        let commitRec = null;
        if (!force && sourceRef && Number.isInteger(floorIndex)) {
            commitRec = reconcileLiveTurnSource(liveCtx, sourceRef, { allowArchived: true, filter: profileFilter, expectedProse: lockedProse });
            if (!commitRec.ok) {
                traceFlow('rejected', floorIndex);
                return { changed: false, npcId: resolved, staleFloor: true };
            }
            if (commitRec.rebound) {
                sourceRef = commitRec.live;
                liveStamp = commitRec.live.stamp;
                traceFlow('rebound', floorIndex);
            }
        }
        storeState.activeWriteContext.floor=floorIndex;
        const wasSeededBefore = Boolean(graph.npcs.get(resolved)?.profile?.loreSeeded);
        const upd = unchanged ? {changed:false,addedAbilities:[]} : graph.updateNpcProfile(resolved, extracted, {
            floor: Number.isInteger(floorIndex) ? floorIndex : null,
            source: 'lorebook',
            // An existing dated seed must stay replayable after a refresh.
            recordRevision: (!force || extracted.abilities.length>0 || Boolean(graph.npcs.get(resolved)?.profile?.revisions?.some(r => r.source === 'lorebook'))) && Number.isInteger(floorIndex),
            onlyEmpty: false,
            underlay: !wasSeededBefore && !force,
            allowAbilities: true,
            replaceAbilities: !entries.incomplete && !fromCardOnly,
            addAliases: extracted.aliases || [],
            addAbilities: extracted.abilities || [],
            loreSeeded: !partial && hasProfile && !fromCardOnly,
            loreStatus: fromCardOnly ? (entries.incomplete ? 'partial' : 'local') : (partial || !hasProfile?'partial':canUseSubApi && !emptyReply?'ready':'local'),
            ...(match.hash ? { loreEntryHash: match.hash } : {}),
            ...(match.hash && llmResponded && !partial ? { loreLlmTriedHash: match.hash } : {})
        });
        const stageSync = stageCatalog.length ? graph.syncNpcLoreStages?.(resolved, stageCatalog) : null;
        if (stageSync?.changed) upd.changed = true;
        const relCount = unchanged ? 0 : applyLoreRelationsToNpc(graph, resolved, extracted?.relations, { floor: floorIndex });
        if (relCount > 0) upd.changed = true;
        const stage=verifiedLoreStage(graph,resolved,match.stages,floorIndex,liveCtx.chat?.[floorIndex],profileFilter);
        if (stage) {
            const change=graph.updateNpcProfile(resolved,stage.fields,{
                source:'lorebook',floor:floorIndex,originEvent:stage.originEvent,
                ...(stage.stageId ? { stageId: stage.stageId } : {}),
                ...(stage.stageLabel ? { stageLabel: stage.stageLabel } : {}),
                ...(Number.isInteger(stage.stageOrder) ? { stageOrder: stage.stageOrder } : {}),
                proofs:Object.fromEntries(Object.keys(stage.fields).map(key=>[key,{quote:stage.trigger,factId:stage.fid}]))
            });
            const liveProf = graph.npcs.get(resolved)?.profile;
            if (liveProf?.loreStages?.length && stage.stageId) {
                const updatedStages = liveProf.loreStages.map(st => st.id === stage.stageId ? {
                    ...st,
                    unlocked: true,
                    unlockedFloor: floorIndex,
                    unlockedBy: 'literal',
                    reason: stage.trigger,
                    originEvent: stage.originEvent,
                    fields: { ...stage.fields }
                } : st);
                graph.updateNpcProfile(resolved, {}, {
                    recordRevision: false, source: 'lorebook',
                    loreStages: updatedStages, activeLoreStageId: stage.stageId
                });
            }
            if (change.changed) {
                upd.changed=true;
                upd.profile=change.profile;
            }
        }
        if (upd.preservedFields?.length) traceFlow('protected',floorIndex,{fields:upd.preservedFields.length});
        let retriedGranted = 0;
        const writeAudit=createWriteAudit('世界书建档');
        // 修复 #18：若世界书为首秀角色补入了新专长，且登场楼指纹未变（或仅脚本元信息改写），立即重审首秀楼因缺少专长而被拒的授权
        if (upd.addedAbilities?.length > 0 && Array.isArray(pendingRefusedGrants) && pendingRefusedGrants.length > 0) {
            const forThisNpc = pendingRefusedGrants.filter(g => g && graph.resolveNpcId(g.npcId) === resolved);
            if (forThisNpc.length > 0) {
                const stillRefused = graph.applyGrants(forThisNpc,grantDecisionLogger(writeAudit,graph,floorIndex,'专长复核',true));
                retriedGranted = Math.max(0, forThisNpc.length - stillRefused.length);
                const turn = realtimeEventAt(graph, floorIndex);
                if (turn && (turn.refusedGrantCount || turn.rejectedPairs?.length || turn.reviewPending) &&
                    (turn.floorStamp === liveStamp || (commitRec?.ok && turn.floorStamp === expectedStamp))) {
                    if (liveStamp && turn.floorStamp !== liveStamp) turn.floorStamp = liveStamp;
                    const resolvedPairs = reconcileRejectedPairs(graph, turn, { floor: floorIndex });
                    if (!resolvedPairs && turn.refusedGrantCount > 0) {
                        turn.refusedGrantCount = Math.max(0, turn.refusedGrantCount - retriedGranted);
                        if (!turn.refusedGrantCount) delete turn.refusedGrantCount;
                    }
                    const turnMatches = matchesTurn(turn, silentSource(liveCtx, floorIndex, true));
                    const evidence = graph.floorEvidence?.(floorIndex);
                    if (turn.reviewPending && turnMatches && !turn.partialDelta && !turn.incompleteExtraction &&
                        !turn.refusedGrantCount && !turn.rejectedPairs?.length && !evidence?.gap) {
                        const row = liveCtx.chat?.[floorIndex];
                        const raw = row ? rowData(row).text : '';
                        const prose = lockedProse || (raw ? turnEvidence(raw, floorIndex, profileFilter).prose : '');
                        if (prose && !reviewTurn({ graph, event: turn, floor: floorIndex, prose, raw,
                            autoCommitments: getSettings().autoCommitments !== false }).gaps.length) {
                            delete turn.reviewPending;
                            if (!turn.metadataOnly && evidence?.held > 0) {
                                const covered = [floorIndex];
                                const prev = liveCtx.chat?.[floorIndex - 1];
                                if (turn.userStamp && prev?.is_user && floorStamp(prev) === turn.userStamp) covered.unshift(floorIndex - 1);
                                turn.coveredPairFloors = covered;
                                turn.coverageComplete = true;
                            }
                        }
                    }
                    if (!turn.refusedGrantCount && !turn.rejectedPairs?.length && !turn.reviewPending &&
                        turn.coverageComplete && turnMatches && !evidence?.gap && evidence?.held > 0) {
                        for (const floor of turn.coveredPairFloors || []) {
                            if (liveCtx.chat[floor]) graph.coveredFloors.set(floor, floorStamp(liveCtx.chat[floor]));
                        }
                    }
                }
            }
        }
        if (upd.changed || retriedGranted > 0) {
            traceFlow('profile',floorIndex,{profiles:1,grants:retriedGranted});
            await persistCurrentGraph(chatId);
            if (!unchanged || stage || retriedGranted > 0) {
                recordMemoryOp(chatId, {
                    opType: 'npc_profile',
                    floor: Number.isInteger(floorIndex) ? floorIndex : undefined,
                    title: stage ? `世界书阶段解锁 · ${resolved}（${stage.stageLabel || '新阶段'}）` : `世界书角色建档 · ${resolved}`,
                    ...(writeAudit.rows.length && {stats:{writeAudit}}),
                    summary: stage
                        ? `剧情达成条件「${stage.trigger}」，已解锁「${resolved}」的 ${stage.stageLabel || '新阶段'} 设定`
                        : fromCardOnly
                            ? `已从角色卡设定对齐「${resolved}」的基础档案（本地提取）${relCount ? ` · 初始关系 ${relCount} 项` : ''}`
                            : `已从 ${match.matched.length} 条角色世界书对齐「${resolved}」的固有属性骨架${fromCache ? '（复用解析缓存）' : (canUseSubApi ? '' : '（本地提取）')}${relCount ? ` · 初始关系 ${relCount} 项` : ''}${retriedGranted > 0 ? ` · 补授首秀专长记忆 ${retriedGranted} 条` : ''}`
                });
            }
            uiHooks.updateStatus();
        }
        return { ...upd, retriedGranted, stamp: liveStamp, source: sourceRef };
    });

    if (!res?.staleFloor && canRunMilestoneEval && !signal?.aborted) {
        try {
            const milestoneRes = await maybeEvaluateMilestoneLoreStages(chatId, resolved, stageCatalog, {
                floorIndex, encounterText, expectedRoute, sourceRef, profileFilter, lockedProse, signal
            });
            if (milestoneRes?.unlocked) {
                res.changed = true;
                res.profile = graph.getNpcProfile(resolved);
            }
        } catch (err) {
            log('世界书阶段里程碑判定异常:', resolved, err?.message || err);
        }
    }

    return { ok: !res?.staleFloor, changed: Boolean(res?.changed || res?.retriedGranted > 0), matchedCount: match.matched.length || (fromCardOnly ? 1 : 0),
        profile: res?.profile, preservedFields: res?.preservedFields || [], stamp: res?.stamp || liveStamp, source: res?.source || sourceRef };
}

function hasMilestoneSignalForNpc(targetGraph, npcId, floorIndex, stageCatalog = []) {
    if (!targetGraph || !npcId || !Number.isInteger(floorIndex) || floorIndex <= 0) return false;
    const npc = targetGraph.npcs.get(npcId);
    if (!npc) return false;
    const prof = npc.profile;
    const existingStages = Array.isArray(prof?.loreStages) && prof.loreStages.length ? prof.loreStages : stageCatalog;
    const lockedNonLiteral = existingStages.filter(st => {
        if (!st || st.unlocked || st.isInitial || st.order <= 1) return false;
        const cat = stageCatalog.find(c => c.id === st.id);
        return !cat?.literalAutoEligible;
    });
    if (!lockedNonLiteral.length) return false;
    const lastEval = Number.isInteger(prof?.loreStageEvalFloor) ? prof.loreStageEvalFloor : -1;
    if (lastEval === floorIndex) return false;
    const seededFloors = Array.isArray(prof?.revisions)
        ? prof.revisions.filter(r => r && r.loreSeeded && Number.isInteger(r.floor)).map(r => r.floor)
        : [];
    if (seededFloors.length > 0 && Math.min(...seededFloors) === floorIndex) return false;

    // Signal 1: core fact visible to this NPC at this floor
    const edges = targetGraph.knowledgeEdges.get(npcId);
    let factsSinceEval = 0;
    if (edges) {
        for (const [fid, edge] of edges) {
            if (!edge || edge.forgotten) continue;
            const f = targetGraph.facts.get(fid);
            if (!f || targetGraph.isFactSourceDeleted?.(f)) continue;
            if (f.messageId === floorIndex && f.isCore) return true;
            if (f.messageId > lastEval && f.messageId <= floorIndex) factsSinceEval++;
        }
    }
    // Signal 2: story relation change involving this NPC at this floor
    for (const rel of Object.values(npc.relations || {})) {
        if (Array.isArray(rel?.revisions) && rel.revisions.some(r => r && r.floor === floorIndex && r.source === 'story')) {
            return true;
        }
    }
    // Signal 3: story profile change on this NPC at this floor
    if (Array.isArray(prof?.revisions) && prof.revisions.some(r => r && r.floor === floorIndex && r.source === 'story')) {
        return true;
    }
    // Signal 4: periodic checkpoint (>= 6 floors & >= 2 new facts since last eval)
    return floorIndex >= 6 && (floorIndex - lastEval) >= 6 && factsSinceEval >= 2;
}

async function extractStageFieldsWithOptionalLlm(ctx, npcName, stageEntry, currentProfileText, encounterText, {
    floorIndex = null,
    useLlm = true,
    signal = null
} = {}) {
    const loreUserName = String(ctx?.name1 || '').trim();
    const loreCharName = loreCharNameFor(ctx);
    const parsedLocal = extractStageLocalFields(npcName, stageEntry.rawText || '', { userName: loreUserName, charName: loreCharName });
    const localFields = { ...parsedLocal, ...(stageEntry.fields || {}) };
    const localRelations = Array.isArray(stageEntry.relations) ? stageEntry.relations.map(r => ({ ...r })) : [];
    const s = getSettings();
    const { kind, config } = analysisProvider(s);
    const canUseSubApi = useLlm && config.mode !== 'tavern' && !inheritPaused(s);
    const rawText = String(stageEntry.rawText || '').trim();
    const needsProseLlm = canUseSubApi && rawText.length >= 12 &&
        (Object.keys(localFields).length === 0 || rawText.length > Object.values(localFields).join('').length * 1.8);
    let extracted = null;
    if (needsProseLlm) {
        const call = createLinkedAbort(signal);
        try {
            const msgs = buildLoreStageExtractMessages(npcName, stageEntry.label, rawText, currentProfileText, encounterText);
            const sys = buildBackfillSystemPrompt(msgs[0].content, {
                mode: config.mode,
                customSystemPrefix: config.customSystemPrefix || ''
            });
            extracted = await traceApiCall('世界书阶段提取', ctx, async diagnostics => {
                const raw = await boundedTurnWait(generateSummary(config, {
                    ...STRUCTURED_EXTRACTION_OPTIONS, singleResult: true,
                    kind, systemPrompt: sys, requireComplete: true,
                    prompt: msgs[1].content, diagnostics,
                    responseLength: 1024, timeoutMs: 45000, signal: call.signal
                }, ctx), 45000, signal, call.abort);
                diagnostics.responseChars = raw?.length;
                diagnostics.decoding = true;
                const parsed = parseLoreStageExtractResponse(raw, npcName, { userName: loreUserName, charName: loreCharName });
                if (!parsed) throw Object.assign(Error('阶段设定提取格式不完整'), { code: 'INVALID_JSON' });
                return parsed;
            }, floorIndex);
        } catch (err) {
            if (signal?.aborted) return null;
            log('副 API 提取世界书阶段设定失败，回退本地规则提取:', stageEntry.label, err?.message || err);
        } finally {
            call.cleanup();
        }
    }
    const mergedFields = {};
    for (const key of LORE_PROFILE_FIELDS) {
        const v = (extracted && extracted[key]) || localFields[key] || '';
        if (v) mergedFields[key] = v;
    }
    const mergedRelations = extracted?.relations?.length ? extracted.relations : localRelations;
    return { fields: mergedFields, relations: mergedRelations };
}

async function maybeEvaluateMilestoneLoreStages(chatId, npcId, stageCatalog, {
    floorIndex, encounterText = '', expectedRoute, sourceRef = null, profileFilter = null, lockedProse = null, signal = null
}) {
    const npc = graph.npcs.get(npcId);
    const prof = npc?.profile;
    if (!npc || !prof || !Array.isArray(prof.loreStages) || !prof.loreStages.length) return { unlocked: false };
    const locked = prof.loreStages.filter(st => {
        if (!st || st.unlocked || st.isInitial || st.order <= 1) return false;
        const cat = stageCatalog.find(c => c.id === st.id);
        return cat && !cat.literalAutoEligible;
    });
    if (!locked.length) return { unlocked: false };
    const s = getSettings();
    const { kind, config } = analysisProvider(s);
    if (config.mode === 'tavern' || inheritPaused(s) || expectedRoute !== analysisRoute(s)) return { unlocked: false };
    const ctx = getContext();
    if (!ctx || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) return { unlocked: false };

    const edges = graph.knowledgeEdges.get(npcId) || new Map();
    const visibleFacts = [];
    for (const [fid, edge] of edges) {
        if (!edge || edge.forgotten) continue;
        const f = graph.facts.get(fid);
        if (!f || graph.isFactSourceDeleted?.(f) || f.messageId > floorIndex) continue;
        visibleFacts.push({ floor: f.messageId, isCore: Boolean(f.isCore), text: edge.distortedContent || f.content || '' });
    }
    visibleFacts.sort((a, b) => (Number(b.isCore) - Number(a.isCore)) || (b.floor - a.floor));
    const factSummary = visibleFacts.slice(0, 14).map(f => `#${f.floor}${f.isCore ? '[核心]' : ''} ${f.text}`).join('\n');
    if (!factSummary) return { unlocked: false };

    const rels = graph.getNpcRelationsAtFloor?.(npcId, floorIndex, false) || {};
    const relSummary = Object.entries(rels)
        .filter(([t, r]) => t && !t.startsWith('@user:') && r && (r.kind || r.stance || r.note))
        .slice(0, 6)
        .map(([t, r]) => `对${graph.npcs.get(t)?.name || t}：${[r.kind, r.stance, r.note].filter(Boolean).join(' / ')}`)
        .join('\n');
    const currentStage = prof.loreStages.find(st => st.id === prof.activeLoreStageId)
        || prof.loreStages.findLast(st => st.unlocked);

    let evalRes = null;
    const call = createLinkedAbort(signal);
    try {
        const msgs = buildLoreStageEvalMessages(npc.name || npcId, currentStage?.label || '初始阶段', locked, factSummary, relSummary);
        const sys = buildBackfillSystemPrompt(msgs[0].content, {
            mode: config.mode,
            customSystemPrefix: config.customSystemPrefix || ''
        });
        evalRes = await traceApiCall('世界书阶段判定', ctx, async diagnostics => {
            const raw = await boundedTurnWait(generateSummary(config, {
                ...STRUCTURED_EXTRACTION_OPTIONS, singleResult: true,
                kind, systemPrompt: sys, requireComplete: true,
                prompt: msgs[1].content, diagnostics,
                responseLength: 512, timeoutMs: 40000, signal: call.signal
            }, ctx), 40000, signal, call.abort);
            diagnostics.responseChars = raw?.length;
            diagnostics.decoding = true;
            return parseLoreStageEvalResponse(raw, locked);
        }, floorIndex);
    } catch (err) {
        if (signal?.aborted) return { unlocked: false };
        log('世界书阶段判定失败，稍后重试:', npcId, err?.message || err);
        return { unlocked: false };
    } finally {
        call.cleanup();
    }

    if (signal?.aborted || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) return { unlocked: false };
    if (!evalRes?.unlockStageId) {
        await enqueueGraphWrite(chatId, async () => {
            if (!graph.npcs.has(npcId)) return;
            graph.updateNpcProfile(npcId, {}, { recordRevision: false, source: 'lorebook', loreStageEvalFloor: floorIndex });
            await persistCurrentGraph(chatId);
        });
        return { unlocked: false };
    }

    const targetMeta = prof.loreStages.find(st => st.id === evalRes.unlockStageId);
    if (!targetMeta) return { unlocked: false };
    const stagesToActivate = stageCatalog.filter(cat => {
        const cur = prof.loreStages.find(st => st.id === cat.id);
        return cat.order > 1 && cat.order <= targetMeta.order && (!cur || !cur.unlocked);
    });
    if (!stagesToActivate.length) return { unlocked: false };

    const curProfileText = graph.formatNpcProfileText(npcId).publicText || '';
    const extractedList = [];
    for (const cat of stagesToActivate) {
        const ext = await extractStageFieldsWithOptionalLlm(ctx, npc.name || npcId, cat, curProfileText, encounterText, {
            floorIndex, useLlm: true, signal
        });
        if (signal?.aborted) return { unlocked: false };
        extractedList.push({ cat, fields: ext?.fields || {}, relations: ext?.relations || [] });
    }

    let unlockedCount = 0;
    await enqueueGraphWrite(chatId, async () => {
        if (signal?.aborted || storeState.activeGraphChatId !== chatId || currentChatId() !== chatId || !graph.npcs.has(npcId)) return;
        const liveCtx = getContext();
        if (sourceRef && Number.isInteger(floorIndex)) {
            const rec = reconcileLiveTurnSource(liveCtx, sourceRef, { allowArchived: true, filter: profileFilter, expectedProse: lockedProse });
            if (!rec.ok) return;
        }
        const liveProf = graph.npcs.get(npcId)?.profile;
        if (!liveProf?.loreStages?.length) return;
        let stagesState = liveProf.loreStages.map(st => ({ ...st, ...(st.fields ? { fields: { ...st.fields } } : {}) }));
        for (const { cat, fields, relations } of extractedList) {
            if (Object.keys(fields).length) {
                graph.updateNpcProfile(npcId, fields, {
                    floor: floorIndex,
                    source: 'lorebook',
                    recordRevision: true,
                    stageId: cat.id,
                    stageLabel: cat.label,
                    stageOrder: cat.order
                });
            }
            if (relations.length) applyLoreRelationsToNpc(graph, npcId, relations, { floor: floorIndex, writeFloor: floorIndex, stageId: cat.id, stageOrder: cat.order });
            stagesState = stagesState.map(st => st.id === cat.id ? {
                ...st,
                unlocked: true,
                unlockedFloor: floorIndex,
                unlockedBy: 'milestone',
                reason: evalRes.reason || `剧情推进至 #${floorIndex} 楼`,
                ...(Object.keys(fields).length ? { fields: { ...fields } } : {})
            } : st);
            unlockedCount++;
        }
        graph.updateNpcProfile(npcId, {}, {
            recordRevision: false,
            source: 'lorebook',
            loreStages: stagesState,
            activeLoreStageId: targetMeta.id,
            loreStageEvalFloor: floorIndex
        });
        await persistCurrentGraph(chatId);
        recordMemoryOp(chatId, {
            opType: 'npc_profile',
            floor: floorIndex,
            title: `世界书阶段解锁 · ${npcId}（${targetMeta.label}）`,
            summary: `${evalRes.reason ? `依据「${evalRes.reason}」，` : ''}已解锁并融合「${npcId}」的 ${targetMeta.label} 阶段设定`
        });
        uiHooks.updateStatus();
    });
    return { unlocked: unlockedCount > 0, stageId: targetMeta.id, label: targetMeta.label };
}

export async function setNpcLoreStage(chatId, npcId, targetStageId, { signal = null } = {}) {
    if (!chatId || !npcId || !targetStageId || storeState.activeGraphChatId !== chatId || currentChatId() !== chatId) {
        return { ok: false, error: '当前聊天未就绪' };
    }
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    const npc = graph.npcs.get(resolved);
    const prof = npc?.profile;
    if (!npc || !prof || !Array.isArray(prof.loreStages) || !prof.loreStages.length) {
        return { ok: false, error: '该角色暂无分阶段世界书设定' };
    }
    const target = prof.loreStages.find(st => st.id === targetStageId);
    if (!target) return { ok: false, error: '未找到指定阶段' };
    const currentActive = prof.loreStages.find(st => st.id === prof.activeLoreStageId && st.unlocked)
        || prof.loreStages.findLast(st => st.unlocked)
        || prof.loreStages[0];
    const currentOrder = currentActive?.order || 1;
    const ctx = getContext();
    const floorIndex = Array.isArray(ctx?.chat) && ctx.chat.length ? ctx.chat.length - 1 : 0;

    if (target.order < currentOrder || (target.order === currentOrder && target.unlocked && prof.loreStages.some(st => st.order > target.order && st.unlocked))) {
        return enqueueGraphWrite(chatId, async () => {
            if (currentChatId() !== chatId || storeState.activeGraphChatId !== chatId || !graph.npcs.has(resolved)) {
                return { ok: false, error: '聊天已切换' };
            }
            const res = graph.retractLoreStagesAbove(resolved, target.order);
            if (res.changed) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'npc_profile',
                    floor: floorIndex,
                    title: `切换世界书阶段 · ${resolved}`,
                    summary: `已将「${resolved}」手动退回至「${target.label}」（撤回 ${res.retractedCount} 个后续阶段设定）`
                });
                uiHooks.updateStatus();
            }
            return { ok: true, action: 'retracted', direction: 'retract', label: target.label, stage: target, retractedCount: res.retractedCount };
        });
    }

    if (target.unlocked && target.order === currentOrder) {
        return { ok: true, action: 'noop', direction: 'noop', label: target.label, stage: target };
    }

    // Unlock target stage (and any intermediate locked stages up to target.order)
    const entries = await loadSharedLoreEntries(ctx, { signal });
    if (signal?.aborted || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) {
        return { ok: false, error: '操作已取消' };
    }
    const loreUserName = String(ctx?.name1 || '').trim();
    const loreCharName = loreCharNameFor(ctx);
    const match = matchLoreEntriesForNpc(entries, npc.name || resolved, npc.aliases || [], {
        matchNames: true, userName: loreUserName, charName: loreCharName
    });
    const stageCatalog = Array.isArray(match.stageCatalog) ? match.stageCatalog : [];
    const lockedToUnlock = prof.loreStages.filter(st => st.order > 1 && st.order <= target.order && !st.unlocked);
    const curProfileText = graph.formatNpcProfileText(resolved).publicText || '';
    const extractedList = [];
    for (const st of lockedToUnlock) {
        const cat = stageCatalog.find(c => c.id === st.id)
            || stageCatalog.find(c => c.order === st.order && c.label === st.label)
            || { ...st, rawText: '', fields: {}, relations: [] };
        const ext = await extractStageFieldsWithOptionalLlm(ctx, npc.name || resolved, cat, curProfileText, '', {
            floorIndex, useLlm: true, signal
        });
        if (signal?.aborted) return { ok: false, error: '操作已取消' };
        extractedList.push({ st, cat, fields: ext?.fields || {}, relations: ext?.relations || [] });
    }

    return enqueueGraphWrite(chatId, async () => {
        if (signal?.aborted || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId || !graph.npcs.has(resolved)) {
            return { ok: false, error: '聊天已切换' };
        }
        const liveProf = graph.npcs.get(resolved)?.profile;
        if (!liveProf?.loreStages?.length) return { ok: false, error: '阶段信息已变更' };
        let stagesState = liveProf.loreStages.map(st => ({ ...st, ...(st.fields ? { fields: { ...st.fields } } : {}) }));
        let appliedFieldsCount = 0;
        for (const { st, fields, relations } of extractedList) {
            if (Object.keys(fields).length) {
                graph.updateNpcProfile(resolved, fields, {
                    floor: floorIndex,
                    source: 'lorebook',
                    recordRevision: true,
                    stageId: st.id,
                    stageLabel: st.label,
                    stageOrder: st.order
                });
                appliedFieldsCount += Object.keys(fields).length;
            }
            if (relations.length) applyLoreRelationsToNpc(graph, resolved, relations, { floor: floorIndex, writeFloor: floorIndex, stageId: st.id, stageOrder: st.order });
            stagesState = stagesState.map(item => item.id === st.id ? {
                ...item,
                unlocked: true,
                unlockedFloor: floorIndex,
                unlockedBy: 'manual',
                reason: '手动切换阶段',
                ...(Object.keys(fields).length ? { fields: { ...fields } } : {})
            } : item);
        }
        graph.updateNpcProfile(resolved, {}, {
            recordRevision: false,
            source: 'lorebook',
            loreStages: stagesState,
            activeLoreStageId: target.id
        });
        await persistCurrentGraph(chatId);
        recordMemoryOp(chatId, {
            opType: 'npc_profile',
            floor: floorIndex,
            title: `解锁世界书阶段 · ${resolved}（${target.label}）`,
            summary: `已手动切换「${resolved}」至「${target.label}」${appliedFieldsCount ? `，同步 ${appliedFieldsCount} 项阶段设定` : ''}`
        });
        uiHooks.updateStatus();
        return { ok: true, action: 'unlocked', direction: 'advance', label: target.label, stage: target, appliedFieldsCount };
    });
}

function queueProfileBacklogEntry(key, entry) {
    const prev = buildState.profileBacklog.get(key);
    if (!prev) {
        buildState.profileBacklog.set(key, entry);
        return;
    }
    const mergedIds = [...new Set([...(prev.ids || []), ...(entry.ids || [])].filter(Boolean))];
    const mergedRefused = [...(prev.options?.refusedGrants || []), ...(entry.options?.refusedGrants || [])];
    buildState.profileBacklog.set(key, {
        source: entry.source || prev.source || null,
        ids: mergedIds,
        options: {
            ...(prev.options || {}),
            ...(entry.options || {}),
            ...(mergedRefused.length ? { refusedGrants: mergedRefused } : {})
        }
    });
}

export function drainProfileBacklog() {
    const ctx=getContext();
    if (!ctx?.chatId || storeState.activeGraphChatId!==ctx.chatId || backgroundSuspended() || archiveState.backfillJob ||
        detectTransAmPresence(ctx,globalThis).busy || rubyBusy(ctx.chatId)) return;
    for (const [floor,pending] of buildState.profileBacklog) {
        buildState.profileBacklog.delete(floor);
        if (!Number.isInteger(floor) || !pending.source) {
            enqueueNpcLoreProfileSync(ctx.chatId, pending.ids, null, pending.options || {});
            continue;
        }
        const rec = reconcileLiveTurnSource(ctx, pending.source, {
            allowArchived: false, filter: pending.options?.filter, expectedProse: pending.options?.expectedProse ?? null
        });
        if (!rec.ok) continue;
        const liveOptions = rec.rebound
            ? { ...pending.options, expectedStamp: rec.live.stamp, source: rec.live }
            : { ...pending.options, source: pending.options?.source || rec.live };
        if (rec.rebound) traceFlow('rebound', floor);
        enqueueNpcLoreProfileSync(ctx.chatId,pending.ids,floor,liveOptions);
    }
}
export function recheckRecentProfiles() {
    const ctx=getContext();
    if (!getSettings().enabled || !getSettings().autoSeedProfileFromLore || !ctx?.chatId ||
        storeState.activeGraphChatId!==ctx.chatId || awaitingOpeningReply(ctx.chat)) return;
    clearLoreSeedCache(ctx.chatId);
    const seen=new Set();
    const filter = currentStoryFilter();
    for (let i=ctx.chat.length-1;i>=Math.max(0,ctx.chat.length-16);i--) {
        const event=realtimeEventAt(graph,i);
        const source=silentSource(ctx,i);
        if (!matchesTurn(event,source)) continue;
        const ids=collectUnseededParticipants([...(event.participants || []), ...(event.trackedNpcs || [])]).filter(id=>!seen.has(id));
        if (!ids.length) continue;
        for (const id of ids) seen.add(id);
        const expectedProse = turnEvidence(rowData(ctx.chat[i]).text, i, filter).prose;
        queueProfileBacklogEntry(i,{source,ids,options:{expectedStamp:source.stamp,source,expectedProse,filter,refusedGrants:[]}});
    }
    if (graph.activePersonaId && graph.npcs.has(graph.activePersonaId) && !seen.has(graph.activePersonaId)) {
        enqueueNpcLoreProfileSync(ctx.chatId, [graph.activePersonaId], null);
    }
    drainProfileBacklog();
}

export async function runTurnProfiles(chatId, npcIds, floorIndex, {route=analysisRoute(),expectedStamp, source = null, expectedProse = null, filter = null, refusedGrants, shared = null}, signal) {
    if (!signal?.aborted) setTurnActivity(chatId, 'profiles');
    const sharedCache = shared || {};
    let liveStamp = expectedStamp;
    let liveSource = source;
    const uniqueIds = [...new Set(npcIds.filter(Boolean))];
    if (!uniqueIds.length) return;
    const liveOp = beginLiveOp(chatId, {
        opType: 'npc_profile',
        floor: Number.isInteger(floorIndex) ? floorIndex : null,
        title: `角色建档 · ${uniqueIds.slice(0, 3).join('、')}${uniqueIds.length > 3 ? ` 等 ${uniqueIds.length} 人` : ''}`,
        summary: `正在核对世界书与剧情，补全 ${uniqueIds.length} 位角色的档案…`
    });
    let updatedNpcs = 0;
    try {
        for (let idx = 0; idx < uniqueIds.length; idx++) {
            const nid = uniqueIds[idx];
            const settings = getSettings();
            if (!route || route!==analysisRoute(settings)) {
                traceFlow('profileRoute',floorIndex,{},true,chatId);
                return;
            }
            if (signal?.aborted || !settings.enabled || settings.autoSeedProfileFromLore === false ||
                currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) return;
            if (backgroundSuspended() || archiveState.backfillJob || rubyBusy(chatId) || detectTransAmPresence(getContext(),globalThis).busy) {
                const remainingIds = uniqueIds.slice(idx);
                if (!Number.isInteger(floorIndex)) {
                    queueProfileBacklogEntry(null, { source: null, ids: remainingIds, options: { route, filter, refusedGrants } });
                    return;
                }
                const liveCtx = getContext();
                const ref = liveSource || (liveCtx?.chat?.[floorIndex]
                    ? { ...silentSource(liveCtx, floorIndex, true), ...(liveStamp ? { stamp: liveStamp } : {}) } : null);
                const rec = ref ? reconcileLiveTurnSource(liveCtx, ref, { allowArchived: false, filter, expectedProse }) : { ok: false };
                if (rec.ok) {
                    queueProfileBacklogEntry(floorIndex,{source:rec.live,ids:remainingIds,options:{route,expectedStamp:rec.live.stamp,source:rec.live,expectedProse,filter,refusedGrants}});
                }
                return;
            }
            liveOp.update({
                summary: `正在补全「${nid}」档案（${idx + 1}/${uniqueIds.length}）…`
            });
            try {
                const res = await syncNpcProfileFromLore(chatId, nid, {
                    shared: sharedCache, floorIndex, expectedStamp: liveStamp, source: liveSource, expectedProse, filter, pendingRefusedGrants: refusedGrants, signal
                });
                if (res?.stamp) liveStamp = res.stamp;
                if (res?.source) liveSource = res.source;
                if (res?.changed) updatedNpcs++;
            } catch (err) { log('角色世界书建档异常:', nid, err?.message || err); }
        }
        if (updatedNpcs > 0) {
            liveOp.finish({
                opType: 'npc_profile',
                status: 'done',
                title: `角色建档完成 · ${uniqueIds.slice(0, 3).join('、')}${uniqueIds.length > 3 ? ` 等` : ''}`,
                summary: `已更新 ${updatedNpcs}/${uniqueIds.length} 位角色的设定与档案`
            });
        }
    } finally {
        if (!liveOp.settled) liveOp.discard();
    }
}

export function enqueueNpcLoreProfileSync(chatId, npcIds = [], floorIndex = null, options = {}) {
    if (!chatId || !npcIds.length || !getSettings().enabled || getSettings().autoSeedProfileFromLore === false) return;
    const bound={route:analysisRoute(),...options};
    queueTurnTask(chatId, 'profiles', signal => runTurnProfiles(chatId, npcIds, floorIndex, bound, signal),
        options.refusedGrants?.length ? 0:1,null,floorIndex);
}

// Executed only by the user's smart backfill, never by opening a chat,
// writing a reply or the automatic TRANS-AM summary handoff. Analyze a
// detached graph while the writer stays available to other operations.
export async function supplementBackfillProfiles(target,ctx,{signal,check,setProgress,route,watchLore,shared=null}) {
    const stats={checked:0,local:0,fields:0,batches:0,failed:0,refused:0,empty:0};
    const roster=profileCandidates(target,ctx,selectedRoleReader(ctx.chat));
    const entries=await loadSharedLoreEntries(ctx,{shared,watchLore,signal});
    if (signal?.aborted) return stats;
    check();
    stats.incomplete=Boolean(entries.incomplete);
    stats.loreRead=Boolean(entries.bookRead);
    stats.loreEntries=entries.length;
    const matchedLore=new Set();
    const loreUserName = String(ctx?.name1 || '').trim();
    const loreCharName = loreCharNameFor(ctx);
    const inRoster=new Set(roster.map(p=>p.id));
    const settingOnly=[];
    for (const [id,npc] of target.npcs) {
        if (inRoster.has(id) || target.isNpcArchived(id) || target.findExcludedNpc(id) ||
            !npc?.name || npc.name.length<2) continue;
        const added=applyLocalLoreToNpc(target,ctx,id,entries,{floor:null,originEvent:null,recordRevision:false,allowAbilities:true});
        stats.local+=added;
        const match=matchLoreEntriesForNpc(entries,npc.name,npc.aliases||[],{matchNames:true,userName:loreUserName,charName:loreCharName});
        if (match.matched.length) matchedLore.add(id);
        const settings=profileSettingSources(ctx,npc.name,match);
        if (settings.length) {
            settingOnly.push({id,name:npc.name,first:null,originEvent:null,samples:[],settings});
        }
    }
    const allPeople=[...roster,...settingOnly];
    stats.loreMatched=matchedLore.size;
    stats.checked=allPeople.length;
    stats.unmatched=Math.max(0,(roster.unmatched||0)-settingOnly.length);
    if (!allPeople.length || signal?.aborted) return stats;
    const plans=[];
    for(const person of allPeople) {
        const {id,name,first:floor,originEvent}=person;
        const npc=target.npcs.get(id);
        const match=matchLoreEntriesForNpc(entries,name,npc?.aliases||[],{matchNames:true,userName:loreUserName,charName:loreCharName});
        if (match.matched.length) matchedLore.add(id);
        if (inRoster.has(id)) {
            stats.local+=applyLocalLoreToNpc(target,ctx,id,entries,{floor,originEvent,allowAbilities:true});
        }
        const settings=person.settings || profileSettingSources(ctx,name,match);
        const plan=profileReviewPlan(target,person,settings,route);
        if (plan) plans.push(plan);
    }
    stats.loreMatched=matchedLore.size;
    const batches=profileBatches(plans);
    const s=getSettings();
    const {kind,config}=analysisProvider(s);
    if (batches.length && (!route || inheritPaused(s))) stats.failed=batches.length;
    else for (const [i,batch] of batches.entries()) {
        if (signal?.aborted) break;
        check();
        setProgress('正在补齐角色档案 · 第 '+(i+1)+' / '+batches.length+' 批 · '+batch.length+' 人');
        const packet=profilePacket(batch);
        const reviewRules=resolveCustomPrompt(s?.customPrompts,'profileReview',PROFILE_REVIEW_RULES);
        const systemPrompt=buildBackfillSystemPrompt(reviewRules,{
            mode:config.mode,customSystemPrefix:config.customSystemPrefix
        });
        stats.batches++;
        const call = createLinkedAbort(signal);
        try {
            const answers=await traceApiCall('智能补档',ctx,async diagnostics=>{
                const raw=await boundedTurnWait(generateSummary(config,{
                    ...STRUCTURED_EXTRACTION_OPTIONS, singleResult:true,
                    kind,systemPrompt,prompt:packet.prompt,requireComplete:true,signal:call.signal,diagnostics,
                    responseLength:Math.max(1536,batch.length*1300),timeoutMs:90000
                },ctx),90000,signal,call.abort);
                diagnostics.responseChars=raw?.length;
                diagnostics.decoding=true;
                return decodeProfileReview(raw);
            });
            if (signal?.aborted) break;
            check();
            const result=applyProfileReview(target,packet,answers,route);
            stats.fields+=result.count;
            stats.refused+=result.refused;
        } catch (err) {
            if (signal?.aborted) break;
            check();
            stats.failed++;
            // Never start a second request while an unresponsive host may
            // still be running the previous batch.
            if (isTimeoutError(err)||err?.name==='AbortError'||[401,403,429].includes(err?.status)) {
                stats.failed+=batches.length-i-1;
                break;
            }
        } finally {
            call.cleanup();
        }
    }
    for (const {id} of allPeople) if (!target.formatNpcProfileText(id).hasAny && !target.getNpcProfile(id).items) stats.empty++;
    return stats;
}
