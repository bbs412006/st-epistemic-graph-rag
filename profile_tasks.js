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
import { applyLoreRelationsToNpc, profileSettingSources, extractLocalLoreSeed, buildLoreProfileMessages, collectCharacterLoreEntries, matchLoreEntriesForNpc, parseLoreProfileResponse, resolveLorePlaceholders } from './lore_profile_sync.js';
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
    const {trigger,fields}=matches[0];
    for(const fid of graph.factsByFloor.get(floor)||[]) {
        const f=graph.facts.get(fid), e=graph.events.get(f?.eventId);
        if (!e || e.backfill || e.npcRepair || e.floorStamp!==floorStamp(row) || (e.swipe??0)!==(row.swipe_id??0) ||
            !e.participants?.includes(id) || e.partialDelta || e.incompleteExtraction ||
            f.isSecret || f.isFalseRumor || f.inferenceTarget || f.manual || f.authorOriginalContent || graph._isUnnumberedFlashback?.(f) ||
            f.subtle || f.requiresAbilities?.length || f.evidenceIssue || f.content?.replace(/[。！]$/u,'')!==trigger) continue;
        const edge=graph.knowledgeAt(id,fid,floor);
        if (edge?.sourceType!=='ACTOR' || edge.manual || edge.forgotten || edge.confidence===0 || edge.distortedContent) continue;
        return {fields,originEvent:e.id,fid,trigger};
    }
}

const LORE_PROFILE_FIELDS = ['identity', 'role', 'affiliation', 'appearance', 'status', 'publicTraits', 'privateTraits'];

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
        if (existingNpc && (!existingNpc.isProtagonist || existingNpc.profile?.loreSeeded || existingNpc.profile?.loreEntryHash || existingNpc.profile?.loreStatus)) continue;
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
        if (!match.matched.length && !match.stages?.length && !fromCardOnly) {
            const record = {
                matched: false,
                incomplete: Boolean(entries.incomplete),
                bookRead: Boolean(entries.bookRead),
                hasCard,
                match,
                extracted: null,
                stages: []
            };
            seeds.set(cand.raw.toLowerCase(), record);
            seeds.set(cand.resolved.toLowerCase(), record);
            continue;
        }
        let extracted = null;
        let llmAttempted = false;
        const { kind, config } = analysisProvider(s);
        const canUseSubApi = config.mode !== 'tavern';
        if (!expectedRoute || expectedRoute !== analysisRoute(s)) return null;
        if (allowLlm && !llmStopped && !fromCardOnly && match.combinedText && canUseSubApi && !inheritPaused(s)) {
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
        const llmResponded = Boolean(extracted);
        const emptyReply = Boolean(extracted && !LORE_PROFILE_FIELDS.some(key => extracted[key]));
        const deferredLlm = Boolean(!allowLlm && !fromCardOnly && canUseSubApi && match.combinedText && !inheritPaused(s));
        const partial = Boolean(entries.incomplete || (allowLlm && !fromCardOnly && canUseSubApi && !extracted && match.combinedText));
        const local = localSeed.extracted;
        if (!extracted) {
            if (partial && match.combinedText) traceFlow('fallback', floorIndex, {}, true);
            extracted = local;
        } else {
            if (local.identity && extracted.role === local.identity) extracted.role = local.role;
            for (const k of ['role', 'identity', 'affiliation', 'appearance', 'publicTraits']) {
                if (!extracted[k] && local[k]) extracted[k] = local[k];
            }
            if (!extracted.aliases?.length && local.aliases?.length) extracted.aliases = [...local.aliases];
            if (!extracted.relations?.length && local.relations?.length) extracted.relations = local.relations.map(r => ({ ...r }));
        }
        extracted.abilities = match.abilities || [];
        if (loreUserName || loreCharName) {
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
                    note: resolveLorePlaceholders(r.note, { userName: loreUserName, charName: loreCharName })
                }));
            }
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
            canUseSubApi: Boolean(allowLlm && canUseSubApi && !fromCardOnly),
            emptyReply,
            incomplete: Boolean(entries.incomplete),
            bookRead: Boolean(entries.bookRead),
            hasCard,
            fromCardOnly,
            stages: match.stages || []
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
        return { applied: true, changed: false, matched: false, hasStages: false, partial: Boolean(seed.incomplete), needsLlm: false, llmAttempted: false };
    }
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
        allowAbilities: true,
        replaceAbilities: !seed.incomplete,
        addAliases: seed.extracted.aliases || [],
        addAbilities: seed.extracted.abilities || [],
        loreSeeded: !seed.partial && !needsLlm && seed.hasProfile && !seed.fromCardOnly,
        loreStatus,
        ...(seed.match?.hash && !needsLlm ? { loreEntryHash: seed.match.hash } : {}),
        ...(seed.match?.hash && !needsLlm && seed.llmResponded && !seed.partial ? { loreLlmTriedHash: seed.match.hash } : {})
    });
    const relCount = applyLoreRelationsToNpc(targetGraph, resolved, seed.extracted?.relations, { floor, originEvent });
    const changed = Boolean(upd.changed || relCount > 0);
    if (chatId && changed) {
        traceFlow('profile', floor, { profiles: 1, grants: 0 });
        recordMemoryOp(chatId, {
            opType: 'npc_profile',
            floor: Number.isInteger(floor) ? floor : undefined,
            title: `世界书角色建档 · ${resolved}`,
            summary: seed.fromCardOnly
                ? `已从角色卡设定对齐「${resolved}」的基础档案（本地提取）${relCount ? ` · 初始关系 ${relCount} 项` : ''}`
                : `已从 ${seed.match.matched.length} 条角色世界书对齐「${resolved}」的固有属性骨架${seed.canUseSubApi ? '' : '（本地提取）'}${relCount ? ` · 初始关系 ${relCount} 项` : ''}`
        });
    }
    return {
        applied: true,
        changed,
        matched: true,
        hasStages: Boolean(seed.stages?.length),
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
        return relCount;
    }
    const patch = {};
    const existingVals = LORE_PROFILE_FIELDS.map(k => p[k]).filter(Boolean);
    for (const k of ['role', 'identity', 'affiliation', 'appearance', 'publicTraits']) {
        if (!extracted[k] || p.manualFields?.includes(k)) continue;
        if (p[k]) continue;
        if (existingVals.includes(extracted[k]) || Object.values(patch).includes(extracted[k])) continue;
        patch[k] = extracted[k];
    }
    const newAliases = (extracted.aliases || []).filter(a => !(npc.aliases || []).includes(a));
    const newAbilities = allowAbilities ? (extracted.abilities || []) : [];
    const needsAbilitySync = allowAbilities && newAbilities.some(a => !(npc.abilities || []).includes(a));
    const needsHashUpdate = Boolean(match.hash && npc.profile?.loreEntryHash !== match.hash);
    if (!Object.keys(patch).length && !newAliases.length && !needsAbilitySync && !needsHashUpdate && p.loreStatus) return relCount;
    const upd = targetGraph.updateNpcProfile(resolved, patch, {
        floor: Number.isInteger(floor) ? floor : null,
        originEvent,
        source: 'lorebook',
        recordRevision: recordRevision && Number.isInteger(floor),
        onlyEmpty: true,
        allowAbilities,
        replaceAbilities: false,
        addAliases: newAliases,
        addAbilities: newAbilities,
        ...(!p.loreSeeded && { loreStatus: entries.incomplete ? 'partial' : 'local' }),
        ...(match.hash && !entries.incomplete && !fromCardOnly && !p.loreSeeded ? { loreEntryHash: match.hash } : {})
    });
    if (!upd.changed) return relCount;
    return Object.keys(patch).length + (upd.addedAbilities?.length ? 1 : 0) + (newAliases.length ? 1 : 0) + relCount;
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
    if (!match.matched.length && !match.stages?.length && !fromCardOnly) {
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
    if (unchanged && !verifiedLoreStage(graph,resolved,match.stages,floorIndex,ctx.chat?.[floorIndex],profileFilter)) {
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
    if (!expectedRoute || expectedRoute!==analysisRoute(s)) return {ok:false,reason:'route_changed'};
    if (!localOnly && canUseSubApi && (force || !inheritPaused(s))) {
        if (!force && !getSettings().enabled) return { ok: false, reason: 'disabled' };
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
    } else {
        if (local.identity && extracted.role===local.identity) extracted.role=local.role;
        for (const k of ['role','identity','affiliation','appearance','publicTraits']) if (!extracted[k] && local[k]) extracted[k]=local[k];
        if (!extracted.aliases?.length && local.aliases?.length) extracted.aliases = [...local.aliases];
        if (!extracted.relations?.length && local.relations?.length) extracted.relations = local.relations.map(r => ({ ...r }));
    }
    // A profile response cannot introduce powers from the encounter, a
    // later route or unsupported free text. Use only labeled book entries.
    extracted.abilities=match.abilities || [];
    const hasProfile=fields.some(k=>extracted?.[k]) || extracted.aliases?.length>0 || extracted.abilities.length>0;
    if (extracted && (loreUserName || loreCharName)) {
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
                note: resolveLorePlaceholders(r.note, { userName: loreUserName, charName: loreCharName })
            }));
        }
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
        const upd = unchanged ? {changed:false,addedAbilities:[]} : graph.updateNpcProfile(resolved, extracted, {
            floor: Number.isInteger(floorIndex) ? floorIndex : null,
            source: 'lorebook',
            // An existing dated seed must stay replayable after a refresh.
            recordRevision: (!force || extracted.abilities.length>0 || Boolean(graph.npcs.get(resolved)?.profile?.revisions?.some(r => r.source === 'lorebook'))) && Number.isInteger(floorIndex),
            onlyEmpty: false,
            allowAbilities: true,
            replaceAbilities: !entries.incomplete && !fromCardOnly,
            addAliases: extracted.aliases || [],
            addAbilities: extracted.abilities || [],
            loreSeeded: !partial && hasProfile && !fromCardOnly,
            loreStatus: fromCardOnly ? (entries.incomplete ? 'partial' : 'local') : (partial || !hasProfile?'partial':canUseSubApi && !emptyReply?'ready':'local'),
            ...(match.hash ? { loreEntryHash: match.hash } : {}),
            ...(match.hash && llmResponded && !partial ? { loreLlmTriedHash: match.hash } : {})
        });
        const relCount = unchanged ? 0 : applyLoreRelationsToNpc(graph, resolved, extracted?.relations, { floor: floorIndex });
        if (relCount > 0) upd.changed = true;
        const stage=verifiedLoreStage(graph,resolved,match.stages,floorIndex,liveCtx.chat?.[floorIndex],profileFilter);
        if (stage) {
            const change=graph.updateNpcProfile(resolved,stage.fields,{
                source:'lorebook',floor:floorIndex,originEvent:stage.originEvent,
                proofs:Object.fromEntries(Object.keys(stage.fields).map(key=>[key,{quote:stage.trigger,factId:stage.fid}]))
            });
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
            recordMemoryOp(chatId, {
                opType: 'npc_profile',
                floor: Number.isInteger(floorIndex) ? floorIndex : undefined,
                title: `世界书角色建档 · ${resolved}`,
                ...(writeAudit.rows.length && {stats:{writeAudit}}),
                summary: fromCardOnly
                    ? `已从角色卡设定对齐「${resolved}」的基础档案（本地提取）${relCount ? ` · 初始关系 ${relCount} 项` : ''}`
                    : `已从 ${match.matched.length} 条角色世界书对齐「${resolved}」的固有属性骨架${canUseSubApi ? '' : '（本地提取）'}${relCount ? ` · 初始关系 ${relCount} 项` : ''}${retriedGranted > 0 ? ` · 补授首秀专长记忆 ${retriedGranted} 条` : ''}`
            });
            uiHooks.updateStatus();
        }
        return { ...upd, retriedGranted, stamp: liveStamp, source: sourceRef };
    });
    return { ok: !res?.staleFloor, changed: Boolean(res?.changed || res?.retriedGranted > 0), matchedCount: match.matched.length || (fromCardOnly ? 1 : 0),
        profile: res?.profile, preservedFields: res?.preservedFields || [], stamp: res?.stamp || liveStamp, source: res?.source || sourceRef };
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
    const seen=new Set();
    const filter = currentStoryFilter();
    for (let i=ctx.chat.length-1;i>=Math.max(0,ctx.chat.length-16);i--) {
        const event=realtimeEventAt(graph,i);
        const source=silentSource(ctx,i);
        if (!matchesTurn(event,source)) continue;
        const ids=collectUnseededParticipants(event.participants).filter(id=>!seen.has(id));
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
                if (res?.updated) updatedNpcs++;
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
