// Haro runtime · Source-checked lore and NPC chapter tasks.
import { analysisRoute, currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { archiveState, buildState, storeState, uiHooks } from './runtime_state.js';
import { graph } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { buildChapterConsolidationMessages, heuristicConsolidateChapter, parseChapterConsolidationResponse, planNpcChapterCandidates } from './chapter_consolidation.js';
import { analysisProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary } from './provider_api.js';
import { recordMemoryOp, setTurnActivity, traceApiCall, traceFlow } from './diagnostics.js';
import { backgroundSuspended, boundedTurnWait, queueTurnTask, rubyBusy } from './turn_lifecycle.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { looksLikeCardTitleLabel, reconcileLiveTurnSource, silentSource, turnEvidence } from './turn_source.js';
import { extractQueryFloorText } from './story_filter.js';
import { floorStamp, rowData, summaryBook } from './floor_source.js';
import { profileSettingSources, localBackfillProfile, buildLoreProfileMessages, collectCharacterLoreEntries, heuristicExtractProfileFromLore, matchLoreEntriesForNpc, parseLoreProfileResponse, resolveLorePlaceholders } from './lore_profile_sync.js';
import { inheritPaused } from './task_recovery.js';
import { matchesTurn, realtimeEventAt } from './turn_identity.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { awaitingOpeningReply } from './opening_turn.js';
import { selectedRoleReader } from './branch_sync.js';
import { reconcileRejectedPairs } from './floor_evidence.js';
import { reviewTurn } from './turn_review.js';
import { profileCandidates, profileReviewPlan, profileBatches, profilePacket, PROFILE_REVIEW_RULES, decodeProfileReview, applyProfileReview } from './profile_review.js';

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

        for (const cand of candidates.slice(0, 6)) {
            if (!valid() || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) break;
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
                try {
                    const msgs = buildChapterConsolidationMessages(resolved, cand);
                    const chapSys = buildBackfillSystemPrompt(msgs[0].content, {
                        mode: apiCfg.mode || 'tavern',
                        customSystemPrefix: apiCfg.customSystemPrefix || ''
                    });
                    const raw = await traceApiCall('阶段结晶',ctx,diagnostics=>boundedTurnWait(generateSummary(apiCfg, {
                        kind,
                        systemPrompt: chapSys, requireComplete:true,
                        prompt: msgs[1].content,
                        diagnostics,
                        responseLength: 512, signal,
                        timeoutMs: 60000
                    }, ctx),60000,signal));
                    chapter = parseChapterConsolidationResponse(raw, cand);
                    if (chapter) usedLlmCount++;
                } catch (err) {
                    if (signal?.aborted || err?.code==='TURN_TIMEOUT') throw err;
                    log('阶段结晶 LLM 失败，降级本地启发式凝聚:', err?.message || err);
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
                recordMemoryOp(chatId, {
                    opType: 'chapter',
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
            skippedStaleCount,
            totalChapters: graph.getNpcChapters(resolved).length,
            usedLlm: usedLlmCount > 0
        };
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
    const load=()=>boundedTurnWait(collectCharacterLoreEntries(ctx,{excludeBooks:[summaryBook(ctx)]}),20000,signal);
    let entries;
    try { entries=await (shared ? (shared.promise ??= load()) : load()); }
    catch { entries=[]; entries.incomplete=true; }
    if (signal?.aborted || currentChatId() !== chatId) return {ok:false,reason:'chat_changed'};
    // A temporarily absent card is not evidence that its book was
    // removed. Avoid publishing a spurious empty profile during generation.
    if (!entries.length && !entries.bookRead && !entries.incomplete && !ctx.characters?.[ctx.characterId])
        return {ok:false,reason:'no_lore_match'};
    const match = matchLoreEntriesForNpc(entries, npc.name || resolved, npc.aliases || []);
    if (!match.matched.length && !match.stages?.length) {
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
    const unchanged=!force && !entries.incomplete && npc.profile?.loreSeeded && npc.profile?.loreEntryHash === match.hash &&
        (graph.formatNpcProfileText(resolved).hasAny || npc.profile?.abilityBase);
    const localOnly=unchanged || !match.combinedText;
    if (localOnly && !verifiedLoreStage(graph,resolved,match.stages,floorIndex,ctx.chat?.[floorIndex],profileFilter)) {
        traceFlow('unchanged',floorIndex);
        return { ok: true, skipped: true, reason: 'already_seeded' };
    }

    const s = getSettings();
    if (!force && !s.enabled) return { ok: false, reason: 'disabled' };
    const rawMsg = Number.isInteger(floorIndex) && ctx.chat?.[floorIndex]
        ? rowData(ctx.chat[floorIndex]).text
        : '';
    // 修复 #17：严格遵守正文提取规则；规则过滤结果为空时绝不回退发送被排除的原始正文
    const encounterText = rawMsg
        ? (extractQueryFloorText({ is_user: Boolean(ctx.chat?.[floorIndex]?.is_user), mes: rawMsg }, currentStoryFilter(s), floorIndex)?.text || '')
        : '';

    const loreUserName = String(ctx?.name1 || '').trim();
    const rawLoreCharName = String(ctx?.name2 || '').trim();
    const loreCharName = rawLoreCharName && !looksLikeCardTitleLabel(rawLoreCharName) ? rawLoreCharName : '';
    const resolvedLoreText = resolveLorePlaceholders(match.combinedText, {
        userName: loreUserName,
        charName: loreCharName
    });

    let extracted = null;
    const {kind, config} = analysisProvider(s);
    const canUseSubApi = config.mode !== 'tavern';
    if (!expectedRoute || expectedRoute!==analysisRoute(s)) return {ok:false,reason:'route_changed'};
    if (!localOnly && canUseSubApi && (force || !inheritPaused(s))) {
        if (!force && !getSettings().enabled) return { ok: false, reason: 'disabled' };
        try {
            const msgs = buildLoreProfileMessages(npc.name || resolved, npc.aliases || [], encounterText, resolvedLoreText);
            const loreSys = buildBackfillSystemPrompt(msgs[0].content, {
                mode: config.mode,
                customSystemPrefix: config.customSystemPrefix || ''
            });
            const raw = await traceApiCall('世界书建档', ctx, diagnostics => boundedTurnWait(generateSummary(config, {
                kind,
                systemPrompt: loreSys, requireComplete:true,
                prompt: msgs[1].content,
                diagnostics,
                responseLength: 512,
                timeoutMs: 60000, signal
            }, ctx), 60000, signal), floorIndex);
            if (signal?.aborted || storeState.activeGraphChatId !== chatId || currentChatId() !== chatId) return { ok: false, reason: 'chat_changed' };
            if (!force && !getSettings().enabled) return { ok: false, reason: 'disabled' };
            extracted = parseLoreProfileResponse(raw, npc.name || resolved);
        } catch (err) {
            if (signal?.aborted) return {ok:false,reason:'chat_changed'};
            log('副 API 对齐世界书档案失败，回退本地启发式提取:', err?.message || err);
        }
    }
    // Empty strings are a valid model response shape but cannot complete
    // an NPC file. Keep real fields and salvage labeled book values locally.
    const fields=['role','identity','affiliation','appearance','status','publicTraits','privateTraits'];
    const emptyReply=extracted && !fields.some(key=>extracted[key]);
    const partial = entries.incomplete || (canUseSubApi && !extracted && !localOnly);
    const local=heuristicExtractProfileFromLore(npc.name || resolved,resolvedLoreText);
    if (!extracted) {
        if (partial && !localOnly) traceFlow('fallback',floorIndex,{},true);
        extracted = local;
    } else {
        if (local.identity && extracted.role===local.identity) extracted.role=local.role;
        for (const k of ['role','identity','affiliation','appearance','publicTraits']) if (!extracted[k] && local[k]) extracted[k]=local[k];
    }
    // A profile response cannot introduce powers from the encounter, a
    // later route or unsupported free text. Use only labeled book entries.
    extracted.abilities=match.abilities || [];
    const hasProfile=fields.some(k=>extracted?.[k]) || extracted.abilities.length>0;
    if (extracted && (loreUserName || loreCharName)) {
        for (const field of fields) {
            if (typeof extracted[field] === 'string' && extracted[field]) {
                extracted[field] = resolveLorePlaceholders(extracted[field], {
                    userName: loreUserName,
                    charName: loreCharName
                });
            }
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
        const upd = localOnly ? {changed:false,addedAbilities:[]} : graph.updateNpcProfile(resolved, extracted, {
            floor: Number.isInteger(floorIndex) ? floorIndex : null,
            source: 'lorebook',
            // An existing dated seed must stay replayable after a refresh.
            recordRevision: !force || extracted.abilities.length>0 || Boolean(graph.npcs.get(resolved)?.profile?.revisions?.some(r => r.source === 'lorebook')),
            onlyEmpty: false,
            allowAbilities: true,
            replaceAbilities: !entries.incomplete,
            addAliases: extracted.aliases || [],
            addAbilities: extracted.abilities || [],
            loreSeeded: !partial && hasProfile,
            loreStatus:partial || !hasProfile?'partial':canUseSubApi && !emptyReply?'ready':'local',
            loreEntryHash: match.hash
        });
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
        // 修复 #18：若世界书为首秀角色补入了新专长，且登场楼指纹未变（或仅脚本元信息改写），立即重审首秀楼因缺少专长而被拒的授权
        if (upd.addedAbilities?.length > 0 && Array.isArray(pendingRefusedGrants) && pendingRefusedGrants.length > 0) {
            const forThisNpc = pendingRefusedGrants.filter(g => g && graph.resolveNpcId(g.npcId) === resolved);
            if (forThisNpc.length > 0) {
                const stillRefused = graph.applyGrants(forThisNpc);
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
                            if (!turn.metadataOnly && evidence?.held > 0 && !graph.needsPersonaProse(floorIndex)) {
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
                summary: `已从 ${match.matched.length} 条角色世界书对齐「${resolved}」的固有属性骨架${canUseSubApi ? '' : '（本地提取）'}${retriedGranted > 0 ? ` · 补授首秀专长记忆 ${retriedGranted} 条` : ''}`
            });
            uiHooks.updateStatus();
        }
        return { ...upd, retriedGranted, stamp: liveStamp, source: sourceRef };
    });
    return { ok: !res?.staleFloor, changed: Boolean(res?.changed || res?.retriedGranted > 0), matchedCount: match.matched.length,
        profile: res?.profile, preservedFields: res?.preservedFields || [], stamp: res?.stamp || liveStamp, source: res?.source || sourceRef };
}

export function drainProfileBacklog() {
    const ctx=getContext();
    if (!ctx?.chatId || storeState.activeGraphChatId!==ctx.chatId || backgroundSuspended() || archiveState.backfillJob ||
        detectTransAmPresence(ctx,globalThis).busy || rubyBusy(ctx.chatId)) return;
    for (const [floor,pending] of buildState.profileBacklog) {
        buildState.profileBacklog.delete(floor);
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
        buildState.profileBacklog.set(i,{source,ids,options:{expectedStamp:source.stamp,source,expectedProse,filter,refusedGrants:[]}});
    }
    drainProfileBacklog();
}

export async function runTurnProfiles(chatId, npcIds, floorIndex, {route=analysisRoute(),expectedStamp, source = null, expectedProse = null, filter = null, refusedGrants}, signal) {
    if (!signal?.aborted) setTurnActivity(chatId, 'profiles');
    const shared={};
    let liveStamp = expectedStamp;
    let liveSource = source;
    for (const nid of new Set(npcIds.filter(Boolean))) {
        const settings = getSettings();
        if (!route || route!==analysisRoute(settings)) {
            traceFlow('profileRoute',floorIndex,{},true,chatId);
            return;
        }
        if (signal?.aborted || !settings.enabled || settings.autoSeedProfileFromLore === false ||
            currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) return;
        if (backgroundSuspended() || archiveState.backfillJob || rubyBusy(chatId) || detectTransAmPresence(getContext(),globalThis).busy) {
            const liveCtx = getContext();
            const ref = liveSource || (Number.isInteger(floorIndex) && liveCtx?.chat?.[floorIndex]
                ? { ...silentSource(liveCtx, floorIndex, true), ...(liveStamp ? { stamp: liveStamp } : {}) } : null);
            const rec = ref ? reconcileLiveTurnSource(liveCtx, ref, { allowArchived: false, filter, expectedProse }) : { ok: false };
            if (rec.ok) {
                buildState.profileBacklog.set(floorIndex,{source:rec.live,ids:npcIds,options:{route,expectedStamp:rec.live.stamp,source:rec.live,expectedProse,filter,refusedGrants}});
            }
            return;
        }
        try {
            const res = await syncNpcProfileFromLore(chatId, nid, {
                shared, floorIndex, expectedStamp: liveStamp, source: liveSource, expectedProse, filter, pendingRefusedGrants: refusedGrants, signal
            });
            if (res?.stamp) liveStamp = res.stamp;
            if (res?.source) liveSource = res.source;
        } catch (err) { log('角色世界书建档异常:', nid, err?.message || err); }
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
export async function supplementBackfillProfiles(target,ctx,{signal,check,setProgress,route,watchLore}) {
    const stats={checked:0,local:0,fields:0,batches:0,failed:0,refused:0,empty:0};
    const roster=profileCandidates(target,ctx,selectedRoleReader(ctx.chat));
    stats.checked=roster.length;
    stats.unmatched=roster.unmatched;
    if (!roster.length || signal?.aborted) return stats;
    let entries=[];
    try {
        entries=await boundedTurnWait(collectCharacterLoreEntries(ctx,{excludeBooks:[summaryBook(ctx)],watchLore}),20000,signal);
    } catch {
        entries=[];entries.incomplete=true;
    }
    if (signal?.aborted) return stats;
    check();
    stats.incomplete=Boolean(entries.incomplete);
    const plans=[];
    for(const person of roster) {
        const {id,name,first:floor,originEvent}=person;
        const match=matchLoreEntriesForNpc(entries,name,target.npcs.get(id).aliases,{matchNames:true});
        const local=localBackfillProfile(ctx,name,match);
        const p=target.getNpcProfile(id);
        const patch={};
        for (const k of ['role','identity','affiliation','appearance','publicTraits']) {
            if (local[k] && !p[k] && !p.protectedFields.includes(k) &&
                !Object.values(p).includes(local[k]) && !Object.values(patch).includes(local[k])) patch[k]=local[k];
        }
        if (Object.keys(patch).length && target.updateNpcProfile(id,patch,{
            floor,originEvent,source:'lorebook',onlyEmpty:true,
            ...(!p.loreSeeded && {loreStatus:entries.incomplete?'partial':'local'})
        }).changed) stats.local+=Object.keys(patch).length;
        const plan=profileReviewPlan(target,person,profileSettingSources(ctx,name,match),route);
        if (plan) plans.push(plan);
    }
    const batches=profileBatches(plans);
    const s=getSettings();
    const {kind,config}=analysisProvider(s);
    if (batches.length && (!route || inheritPaused(s))) stats.failed=batches.length;
    else for (const [i,batch] of batches.entries()) {
        if (signal?.aborted) break;
        check();
        setProgress('正在补齐角色档案 · 第 '+(i+1)+' / '+batches.length+' 批 · '+batch.length+' 人');
        const packet=profilePacket(batch);
        const systemPrompt=buildBackfillSystemPrompt(PROFILE_REVIEW_RULES,{
            mode:config.mode,customSystemPrefix:config.customSystemPrefix
        });
        stats.batches++;
        try {
            const answers=await traceApiCall('智能补档',ctx,async diagnostics=>{
                const raw=await boundedTurnWait(generateSummary(config,{
                    kind,systemPrompt,prompt:packet.prompt,requireComplete:true,signal,diagnostics,
                    responseLength:Math.max(1536,batch.length*1300),timeoutMs:90000
                },ctx),90000,signal);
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
            if (err?.code==='TURN_TIMEOUT'||err?.name==='AbortError'||[401,403,429].includes(err?.status)) {
                stats.failed+=batches.length-i-1;
                break;
            }
        }
    }
    for (const {id} of roster) if (!target.formatNpcProfileText(id).hasAny && !target.getNpcProfile(id).items) stats.empty++;
    return stats;
}
