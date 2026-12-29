// Haro runtime · Backfill planning, controlled requests and author repair.
import { backfillUnitStatus, buildFloorCoverageIndex, settledUnit, updateCoverage } from './floor_coverage.js';
import { backfillAttemptId, formatBackfillSkipSummary, formatEmptySmartBackfillMessage, planSources } from './backfill_sources.js';
import { summaryBook } from './floor_source.js';
import { analysisRoute, buildRoute, MODULE, currentChatId, currentStoryFilter, getSettings, persistSettings, toast } from './runtime_config.js';
import { archiveState, floorState, jobState, panelState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { beginLiveOp, recordMemoryOp, setMemoryProgress, traceFlow } from './diagnostics.js';
import { bindCurrentPersona, personaStamp } from './turn_source.js';
import { getContext } from '../../../extensions.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { reconcileFloors, unreportedDeletion, repairSelectedRoles, selectedRoleReader } from './branch_sync.js';
import { embedder, graph } from './runtime_session.js';
import { ensureChatGraphSynced } from './graph_sync.js';
import { beginManualJob, finishManualJob, rubyBusy } from './turn_lifecycle.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { captureBackfillBatch, detachedBackfillGraph, prepareBackfillVectors, saveBackfill } from './backfill_commit.js';
import { drainDeferredSilentJobs, pruneCoveredSilentFailures, scheduleRecovery } from './task_recovery.js';
import { syncGhostHiddenFloors } from './ghost_tasks.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { drainDeferredAutoJudge } from './judge_queue.js';
import { readBackfillBook, inspectBackfillSources } from './backfill_inspection.js';
import { stageBackfill } from './backfill_stage.js';
import { applyLocalLoreToNpc, loadSharedLoreEntries, supplementBackfillProfiles } from './profile_tasks.js';
import { createBackfillRequests } from './backfill_requests.js';
import { supplementBackfillKnowledge } from './backfill_grants.js';
import { supplementBackfillRelations } from './backfill_relations.js';
import { reviewTurn } from './turn_review.js';
import { settlePendingFloor } from './graph_extraction.js';
import { reconcileTransamSyncState } from './transam_sync_state.js';
import { appendWriteAudit, auditWrite, createWriteAudit, grantDecisionLogger, writeSourceLabel } from './write_audit.js';

export function stopMemoryJob() {
    if (!archiveState.backfillJob) return;
    archiveState.backfillJob.stop = true;
    try { archiveState.backfillJob.controller?.abort(); } catch { /* ignore */ }
    setMemoryProgress('正在停止；当前操作返回后即可继续');
}

export async function startBackfill(mode = 'gap', approved = null) {
    if (archiveState.backfillJob) return;
    const initialChatId = getContext()?.chatId;
    const route=buildRoute();
    const smart=mode==='gap' && !approved;
    const profileRoute=smart ? analysisRoute() : null;
    const epoch=storeState.sessionEpoch;
    if (initialChatId && storeState.activeGraphChatId !== initialChatId) {
        await ensureChatGraphSynced(initialChatId);
    }
    const ctx = getContext(), chatId = ctx?.chatId, rows = ctx?.chat;
    if (!ctx || !chatId || chatId !== storeState.activeGraphChatId || !Array.isArray(ctx.chat)) {
        setMemoryProgress('回填暂停：当前环境不支持回填或尚未载入聊天');
        toast('当前环境不支持回填或尚未载入聊天', 'warning'); return;
    }
    if (jobState.turnTasks.size || rubyBusy(chatId) || scoreState.recallJudgeJob) {
        setMemoryProgress('本轮建图、评分或 RUBY 分析正在运行，请结束后再回填');
        return { succeeded:false, skippedBusy:true, completed:0 };
    }
    if (detectTransAmPresence(ctx, globalThis).busy) {
        setMemoryProgress('三红大总结正在运行，请等待其完成后再回填');
        toast('三红大总结正在运行，请稍后再启动哈罗回填', 'warning');
        return { succeeded: false, skippedBusy: true, completed: 0 };
    }
    const removal = reconcileFloors(ctx);
    if (removal) await removal;
    if (epoch !== storeState.sessionEpoch || getContext()?.chat !== rows || archiveState.backfillJob ||
        chatId !== currentChatId() || chatId !== storeState.activeGraphChatId) return;
    bindCurrentPersona(ctx,true);
    const bindingSnapshot = context => JSON.stringify([personaStamp(context), (context.chat || [])
        .filter(msg => msg?.is_user).map(msg => [msg.name, msg.personaId, msg.force_avatar])]);
    const expectedBinding = bindingSnapshot(ctx);
    const bookName = summaryBook(ctx);
    const onlyBook = mode === 'book';
    const operation=approved ? '候选正文补提' : onlyBook ? '总结世界书回填' : smart ? '智能补缺' : '三红联动回填';
    const s = getSettings();
    if (!approved && mode !== 'transam_gaps') {
        s.backfillMode = onlyBook ? 'book' : 'gap';
        jQuery('#eg_backfill_mode').val(s.backfillMode);
        panelState.sidebarChoices?.refresh();
        persistSettings();
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const vectorSpace = embedder.spaceId, vectorRevision = embedder.revision, rateRevision = embedder.rateRevision;
    const canEmbed = () => vectorSpace && vectorSpace === embedder.spaceId && vectorRevision === embedder.revision &&
        rateRevision === embedder.rateRevision;
    const setProgress = text => {
        if (archiveState.backfillJob === job && getContext()?.chatId === chatId) setMemoryProgress(text, archiveState.lastBackfillDiagnostics?.summary);
    };
    const samePreview=()=> !approved || approved.current();
    const active = () => {
        const live=getContext();
        return !job.stop && epoch===storeState.sessionEpoch && live?.chat===rows && live.chatId===chatId &&
            storeState.activeGraphChatId===chatId && archiveState.backfillJob===job && samePreview() && route===buildRoute();
    };
    const abortErr = () => Object.assign(new Error('已停止生成'), { name: 'AbortError' });
    let lastBook = null;
    async function readSourcesState(checkpoint) {
        const live = getContext();
        if (job.stop) throw abortErr();
        if (!active() || summaryBook(live) !== bookName) throw Error('聊天或总结书已切换');
        const book = approved ? null : await readBackfillBook(live,bookName,controller?.signal);
        if (job.stop) throw abortErr();
        if (!approved && bookName && !book) throw Error('无法读取当前聊天的总结书');
        if (!active() || summaryBook(getContext()) !== bookName) throw Error('聊天或总结书已切换');
        if (book) lastBook = book;
        checkpoint?.watchBook(book);
        const liveCtx = getContext();
        if (expectedBinding !== bindingSnapshot(liveCtx)) throw Error('主角身份已变化，请重新回填');
        if (detectTransAmPresence(liveCtx, globalThis).busy) throw Error('三红大总结已开始，请稍后重新回填');
        if (floorState.floorWrite || unreportedDeletion(liveCtx.chat)) throw Error('楼层已删除，请重新核对后回填');
        if (approved) {
            const storyFilter=currentStoryFilter();
            const index=buildFloorCoverageIndex(graph);
            const planned=planSources(liveCtx,'',null,false,{storyFilter,approved,rawFirst:true});
            if (!planned.length) throw Error('候选正文已变化，请重新预览');
            for (const s of planned) s.swipe=approved.swipe;
            return {planned:planned.filter(s=>!settledUnit(backfillUnitStatus(graph,s,index))),
                index,obsolete:new Set(),regroup:false,storyFilter};
        }
        const state = inspectBackfillSources(liveCtx, bookName, book, mode, graph, attemptedKeys);
        grantFloors=state.grantFloors;
        archiveState.lastBackfillDiagnostics = state.diagnostics;
        return state;
    }
    let completed = 0;
    const writeAudit=createWriteAudit();
    let pendingAudit=null;
    // A detached batch is provisional until saveBackfill returns. Do not
    // mark a rejected snapshot as saved, or lose previous successful batches.
    function auditStats(rollback='') {
        if (pendingAudit) appendWriteAudit(writeAudit,pendingAudit,rollback);
        pendingAudit=null;
        return writeAudit.rows.length ? {writeAudit} : {};
    }
    function auditSkipped(diagnostics) {
        const labels={unclosed_plan:'计划标签未闭合，已保留原文',include_miss:'未命中正文包含规则',
            include_empty:'命中包含规则但正文为空',exclude_empty:'排除后为空',excluded_empty:'排除后为空',
            empty_after_default_strip:'清理后为空'};
        for (const {floor,status} of diagnostics?.skippedFloors || []) {
            auditWrite(writeAudit,null,floor,null,'正文提取','已跳过',labels[status] || '未找到有效正文');
        }
    }
    let lastPlannedCount = 0;
    let lastHeadKey = '';
    let stagnantHeadCount = 0;
    const skippedKeys = new Set();
    const attemptedKeys = new Set();
    const replacementItems = new Map();
    const replacementSources = new Map();
    let replacementPlan, replacementBatch;
    const bookSignature = sources => JSON.stringify(sources.filter(s => s.book).map(s => [s.key, s.stamp]));
    let emptyCount = 0, partialCount = 0, noFactsCount = 0;
    const warningReasonCounts = new Map();
    const recordDecodeWarnings = items => {
        const reasonLabels = {
            'not in participants': '角色不在 participants 在场名单',
            'unmatched quote or npcId': '授权缺少引文或角色名不匹配',
            'missing or unmatched quote': '事实缺少原文引文',
            'missing teller or distortedContent': '转述缺少传话者或听闻内容',
            'missing or invalid basis': '推断缺少已知依据'
        };
        for (const item of items || []) {
            for (const w of item?.warnings || []) {
                const m = /\(([^()]+)\)\s*$/.exec(String(w || ''));
                const rawReason = m ? m[1].trim() : String(w || '').trim();
                const label = reasonLabels[rawReason] || rawReason;
                if (label) warningReasonCounts.set(label, (warningReasonCounts.get(label) || 0) + 1);
            }
        }
    };
    let profileReview,grantReview,relationReview,grantFloors=new Set();
    const sharedLore = { promise: null, books: [] };
    let skippedRefusedCount = 0, profileUpdatedCount = 0, restoredGrants = 0, writtenGrantsCount = 0;
    const collectBackfillCandidateNpcs = items => {
        const names = [];
        for (const item of items || []) {
            for (const n of item?.event?.participants || []) if (typeof n === 'string' && n.trim()) names.push(n.trim());
            for (const n of item?.event?.earlierParticipants || []) if (typeof n === 'string' && n.trim()) names.push(n.trim());
            for (const n of item?.event?.trackedNpcs || []) if (typeof n === 'string' && n.trim()) names.push(n.trim());
            for (const g of item?.epistemicGrants || []) if (typeof g?.npcId === 'string' && g.npcId.trim()) names.push(g.npcId.trim());
            for (const p of Array.isArray(item?.profilePatches) ? item.profilePatches : []) {
                const owner = p?.npc || p?.npcId || p?.name;
                if (typeof owner === 'string' && owner.trim()) names.push(owner.trim());
            }
        }
        return [...new Set(names)];
    };
    const requests = createBackfillRequests(ctx,s,{controller,active,abortErr,setProgress,approved,sharedLore});
    const job = beginManualJob('backfill',{ stop: false, chatId, controller });
    const liveOp = beginLiveOp(chatId, {
        opType: 'backfill',
        ...(approved && { floor: approved.floor }),
        title: operation,
        summary: '正在核对当前聊天的来源…'
    });
    job._liveOp = liveOp;
    try {
        traceFlow('backfill',-1);
        archiveState.lastBackfillDiagnostics = null;
        syncHaroBridgeState();
        setMemoryProgress('正在核对当前聊天的来源');
        while (active()) {
            const { planned: sources, index, obsolete, regroup } = await readSourcesState();
            if (epoch !== storeState.sessionEpoch || getContext().chat !== rows) throw Error('聊天已切换，请重新回填');
            if (replacementBatch) replacementBatch.check();
            lastPlannedCount = sources.length;
            if (regroup || replacementPlan !== undefined) {
                const signature = bookSignature(sources);
                if (replacementPlan !== undefined && (!regroup || replacementPlan !== signature)) {
                    throw Error('来源已变化，请重新回填');
                }
                replacementPlan = signature;
                replacementBatch ||= captureBackfillBatch(getContext(),active,{profiles:getSettings().autoSeedProfileFromLore!==false});
            }
            const eligible = sources.filter(s =>
                !skippedKeys.has(backfillAttemptId(s)) &&
                !attemptedKeys.has(backfillAttemptId(s)) &&
                (!regroup || (s.book && !replacementItems.has(s.key)))
            );
            const batch = requests.select(eligible,index);
            if (!batch.length && !obsolete.size && !replacementItems.size) {
                const hasOtherNpc = [...graph.npcs.keys()].some(id => !graph.isProtagonistId?.(id));
                if (!approved && !sources.length && completed === 0 && !graph.facts.size && !hasOtherNpc && !onlyBook && archiveState.lastBackfillDiagnostics?.skippedFloors?.length) {
                    const liveSettings = getSettings();
                    const tailReserve = Number(liveSettings.recentWindowSize) || 16;
                    const summary=formatEmptySmartBackfillMessage({ tailReserve, diagnostics: archiveState.lastBackfillDiagnostics });
                    setProgress(summary);
                    auditSkipped(archiveState.lastBackfillDiagnostics);
                    liveOp.finish({opType:'backfill',status:'warn',title:'回填无可用正文',summary,stats:{mode,completed,...auditStats()}});
                    return { succeeded: true, aborted: false, completed: 0, noFactsCount: 0, emptyCount: 0, partialCount: 0, skippedRefusedCount: 0, remainingSources: 0 };
                }
                break;
            }
            const seedLore=getSettings().autoSeedProfileFromLore!==false;
            const checkpoint = replacementBatch || captureBackfillBatch(getContext(),active,{profiles:seedLore});
            let decoded = [];
            let activeBatch = batch;
            if (batch.length) {
                // Resolve bound character books before validating aliases or
                // abilities. No lore text is sent to the extraction model.
                if (seedLore) {
                    sharedLore.entries=await loadSharedLoreEntries(getContext(), {
                        shared:sharedLore,watchLore:checkpoint.watchLore,signal:controller?.signal
                    });
                    if (!active()) break;
                    checkpoint.check();
                }
                const result = await requests.extract(batch,completed,eligible.length,checkpoint.check);
                activeBatch = result.activeBatch;
                const {attemptRes,lastErr} = result;
                if (lastErr) {
                    if (lastErr.writeAudit) appendWriteAudit(writeAudit,lastErr.writeAudit);
                    else for (const src of activeBatch) {
                        const why=lastErr.code==='MODEL_REFUSAL' ? '建图模型拒答' :
                            Number.isInteger(lastErr.status) ? '接口返回 HTTP '+lastErr.status : '提取请求或解码失败，见接口诊断';
                        auditWrite(writeAudit,null,src.refs[0][0],null,'回填提取','未保存',why,true,{origin:writeSourceLabel(src)});
                    }
                    if (!regroup && lastErr?.code === 'MODEL_REFUSAL' && getSettings().skipRefusedSources === true) {
                        for (const item of activeBatch) skippedKeys.add(backfillAttemptId(item));
                        skippedRefusedCount += activeBatch.length;
                        setProgress(`已跳过 ${skippedRefusedCount} 条模型拒答来源，继续提取…`);
                        continue;
                    }
                    throw lastErr;
                }
                if (attemptRes?.aborted || !active()) break;
                decoded = attemptRes.decoded;
                recordDecodeWarnings(decoded);
                const decodedKeys = new Set(decoded.map(item => item.event.id));
                if (!decodedKeys.has(activeBatch[0].key)) {
                    stagnantHeadCount = lastHeadKey === activeBatch[0].key ? stagnantHeadCount + 1 : 1;
                    lastHeadKey = activeBatch[0].key;
                    if (stagnantHeadCount >= 2) {
                        throw Error('同一来源连续 2 次未能解码任何有效记忆，已停止以避免死循环');
                    }
                } else {
                    lastHeadKey = '';
                    stagnantHeadCount = 0;
                }
            }
            // Reused summary book keys can point to regrouped floors. Commit the replacement book atomically.
            if (regroup && batch.length) {
                if (decoded.some(item => !item.facts.length)) {
                    throw Error('新总结条目未提取到可用记忆，已保留原总结记忆，请检查后重试');
                }
                for (const item of decoded) replacementItems.set(item.event.id, item);
                for (const src of activeBatch) replacementSources.set(src.key, src);
                continue;
            }
            if (regroup) decoded = [...replacementItems.values()];
            if (!active()) break;
            const staged = await detachedBackfillGraph(checkpoint);
            let onNewNpcs = null;
            if (seedLore && sharedLore.entries) {
                onNewNpcs = (ids, floor, originEvent) => {
                    let count = 0;
                    for (const id of ids) {
                        count += applyLocalLoreToNpc(staged, getContext(), id, sharedLore.entries, {
                            floor, originEvent, allowAbilities: true
                        });
                    }
                    return count;
                };
            }
            pendingAudit=createWriteAudit();
            const changes = await stageBackfill(staged,decoded,{
                rows, sources:regroup ? replacementSources : new Map(activeBatch.map(src=>[src.key,src])),
                obsolete,approved,autoCommitments:s.autoCommitments !== false,signal:controller?.signal,active,onNewNpcs,
                candidateNames:collectBackfillCandidateNpcs,writeAudit:pendingAudit
            });
            if (!changes) break;
            const {vectorIds,confirmed,partial,empty,quiet}=changes;
            await prepareBackfillVectors(staged, vectorIds, {chatId,signal:controller?.signal,active,canEmbed});
            if (!active()) break;
            checkpoint.check();
            const { planned: verified, obsolete: stillObsolete, storyFilter } = await readSourcesState(checkpoint);
            if (regroup && bookSignature(verified) !== replacementPlan) throw Error('来源已变化，请重新回填');
            const verifiedByKey = new Map(verified.map(s => [s.key, s]));
            const refMismatch = decoded.some(({ event }) => {
                const cur = verifiedByKey.get(event.id);
                return !cur || cur.stamp !== event.backfill.stamp || cur.swipe !== event.backfill.swipe ||
                    JSON.stringify(cur.refs) !== JSON.stringify(event.backfill.refs);
            });
            if (refMismatch || [...obsolete].some(id => !stillObsolete.has(id))) throw Error('来源已变化，请重新回填');
            staged.rebuildDerivedIndexes();
            updateCoverage(staged, verified, { chat: getContext().chat, storyFilter });
            await saveBackfill(checkpoint, staged);
            appendWriteAudit(writeAudit,pendingAudit);
            pendingAudit=null;
            if (pruneCoveredSilentFailures(graph, getContext(), chatId)) scheduleRecovery();
            for (const { event } of decoded) attemptedKeys.add(backfillAttemptId(verifiedByKey.get(event.id)));
            completed += confirmed;
            profileUpdatedCount+=changes.profiles;
            writtenGrantsCount += Number(changes.writtenGrants) || 0;
            noFactsCount += quiet;
            emptyCount += empty;
            partialCount += partial;
            reconcileTransamSyncState(getContext(), { book: lastBook, bookName, notify: false });
            if (panelState.mounted) uiHooks.updateStatus();
            if (regroup) {
                replacementItems.clear();
                replacementSources.clear();
                replacementPlan = undefined;
                replacementBatch = undefined;
            }
            if (!approved) await syncGhostHiddenFloors(getContext());
        }
        const settleLocallyRepairedPending = (copy, liveCtx, floors = null) => {
            const read = selectedRoleReader(liveCtx.chat);
            const autoCommitments = getSettings().autoCommitments !== false;
            let settled = 0;
            for (const ev of copy.events.values()) {
                if (!ev?.reviewPending || ev.sourceDeleted || ev.npcRepair || ev.segmentOf || ev.segmentIds?.length) continue;
                if (floors && !floors.has(ev.messageId)) continue;
                if (!ev.backfill) {
                    if (settlePendingFloor(copy, ev.messageId, liveCtx)) settled++;
                } else if (!ev.backfill.book && !ev.backfill.sourceDeleted && !ev.backfill.refusedGrantCount && !ev.backfill.rejectedFactIds?.length) {
                    const prose = read(ev);
                    if (!prose) continue;
                    if (!reviewTurn({ graph: copy, event: ev, prose, floor: ev.messageId, rawBackfill: true, autoCommitments }).gaps.length) {
                        delete ev.reviewPending;
                        ev.backfill.archiveComplete = true;
                        copy.graphVersion++;
                        settled++;
                    }
                }
            }
            return settled;
        };
        // Keep the verified extraction plan identical to the preview. Then
        // fill holes on settled old floors in one detached transaction.
        if (smart && active() && graph.npcs.size) {
            const enabled=getSettings().autoSeedProfileFromLore!==false;
            const current=()=>active() && (!enabled ||
                (getSettings().autoSeedProfileFromLore!==false && analysisRoute()===profileRoute));
            const checkpoint=captureBackfillBatch(getContext(),current,{profiles:enabled});
            const copy=await detachedBackfillGraph(checkpoint);
            pendingAudit=createWriteAudit('智能补缺');
            const repaired=repairSelectedRoles(copy,getContext(),null,grantDecisionLogger(pendingAudit,copy,null,'本地复核',true));
            const localSettled=repaired.grants ? settleLocallyRepairedPending(copy,getContext(),grantFloors) : 0;
            grantReview=await supplementBackfillKnowledge(copy,getContext(),grantFloors,{
                signal:controller?.signal,check:checkpoint.check,setProgress,audit:pendingAudit
            });
            let updated=repaired.profiles;
            if (enabled && active()) {
                profileReview=await supplementBackfillProfiles(copy,getContext(),{
                    check:checkpoint.check,watchLore:checkpoint.watchLore,signal:controller?.signal,setProgress,route:profileRoute,shared:sharedLore
                });
                updated+=profileReview.local+profileReview.fields;
            }
            if (active()) {
                relationReview=await supplementBackfillRelations(copy,getContext(),grantFloors,{
                    shared:sharedLore,watchLore:checkpoint.watchLore,signal:controller?.signal,check:checkpoint.check,setProgress,audit:pendingAudit
                });
            }
            const relationChanges=(relationReview?.added || 0)+(relationReview?.loreAdded || 0)+(relationReview?.linked || 0);
            const totalSettled=localSettled+(grantReview.settled || 0);
            if ((updated || repaired.grants || grantReview.added || totalSettled || grantReview.reviewed || relationChanges || relationReview?.stamped) && active()) {
                if (repaired.grants || grantReview.added || totalSettled) {
                    updateCoverage(copy,[],{chat:getContext().chat,storyFilter:currentStoryFilter()});
                }
                await saveBackfill(checkpoint,copy);
                appendWriteAudit(writeAudit,pendingAudit);
                pendingAudit=null;
                profileUpdatedCount+=updated;
                restoredGrants+=repaired.grants+grantReview.added;
                if (totalSettled) {
                    completed+=totalSettled;
                    partialCount=Math.max(0,partialCount-totalSettled);
                }
            }
        } else if (mode === 'transam_gaps' && active() && graph.npcs.size && grantFloors.size) {
            const checkpoint=captureBackfillBatch(getContext(),active,{profiles:false});
            const copy=await detachedBackfillGraph(checkpoint);
            pendingAudit=createWriteAudit('三红联动回填');
            let repairedGrants=0, repairedProfiles=0;
            for (const fl of grantFloors) {
                const rep=repairSelectedRoles(copy,getContext(),fl,grantDecisionLogger(pendingAudit,copy,fl,'本地复核',true));
                repairedGrants+=rep.grants;
                repairedProfiles+=rep.profiles;
            }
            const localSettled=repairedGrants ? settleLocallyRepairedPending(copy,getContext(),grantFloors) : 0;
            grantReview=await supplementBackfillKnowledge(copy,getContext(),grantFloors,{
                signal:controller?.signal,check:checkpoint.check,setProgress,audit:pendingAudit
            });
            const totalSettled=localSettled+(grantReview.settled || 0);
            if ((repairedProfiles || repairedGrants || grantReview.added || totalSettled || grantReview.reviewed) && active()) {
                if (repairedGrants || grantReview.added || totalSettled) {
                    updateCoverage(copy,[],{chat:getContext().chat,storyFilter:currentStoryFilter()});
                }
                await saveBackfill(checkpoint,copy);
                appendWriteAudit(writeAudit,pendingAudit);
                pendingAudit=null;
                profileUpdatedCount+=repairedProfiles;
                restoredGrants+=repairedGrants+grantReview.added;
                if (totalSettled) {
                    completed+=totalSettled;
                    partialCount=Math.max(0,partialCount-totalSettled);
                }
            }
        }
        if (!job.stop && (!active() || epoch !== storeState.sessionEpoch) && samePreview() && route===buildRoute())
            throw Error('聊天已切换，回填已停止');
        if (!job.stop && !samePreview()) throw Error('预览来源已变化，已停止补提');
        if (!job.stop && route!==buildRoute()) throw Error('回填连接已变化，未继续发送或写入，请核对后重试');
        const finalSkipSummary = approved ? '' : formatBackfillSkipSummary(archiveState.lastBackfillDiagnostics);
        if (finalSkipSummary) auditSkipped(archiveState.lastBackfillDiagnostics);
        const finalSkipSuffix = finalSkipSummary ? `（跳过：${finalSkipSummary}）` : '';
        if (job.stop) {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复');
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: operation+'已停止',
                summary: `已保存 ${completed} 个来源${skippedRefusedCount ? ` · 跳过拒答 ${skippedRefusedCount} 条` : ''}${finalSkipSuffix}`,
                stats: { mode, completed, skippedRefusedCount, aborted: true,...auditStats('回填已停止，本批未保存') }
            });
            return { succeeded: false, aborted: true, completed };
        }
        const details = [
            emptyCount && `无事实 ${emptyCount} 个`,
            partialCount && `未完整验证 ${partialCount} 个`,
            grantReview?.failed && '知情核对未完成 '+grantReview.failed+' 批',
            grantReview?.pending && '仍缺获知依据 '+grantReview.pending+' 条',
            relationReview?.failed && '关系补抽未完成 '+relationReview.failed+' 批',
            profileReview?.failed && '角色档案分析未完成 '+profileReview.failed+' 批',
            skippedRefusedCount && `跳过拒答 ${skippedRefusedCount} 个`,
        ].filter(Boolean);
        const profileNote=!smart ? '' : getSettings().autoSeedProfileFromLore===false
            ? ' · 世界书档案对齐已关闭' : !graph.npcs.size ? ' · 暂无已登记角色'
            : profileReview?.unmatched ? ' · 缺少可核验的出场原文 '+profileReview.unmatched+' 人' : '';
        const topWarningReasons = [...warningReasonCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([reason, cnt]) => `${reason}×${cnt}`);
        const warningNote = (partialCount || grantReview?.pending) && topWarningReasons.length
            ? `（主因：${topWarningReasons.join('、')}）`
            : '';
        const relationChangesTotal = (relationReview?.added || 0) + (relationReview?.loreAdded || 0) + (relationReview?.linked || 0);
        const hasRelationSummary = Boolean(relationReview && (relationReview.checked || relationChangesTotal || relationReview.failed));
        const summary = `完整核验 ${completed + noFactsCount} 个来源` +
            (noFactsCount ? `，其中 ${noFactsCount} 个确认无新增事实` : '') +
            (writtenGrantsCount ? ' · 写入角色记忆 '+writtenGrantsCount+' 条' : '') +
            (restoredGrants ? ' · 补回知情 '+restoredGrants+' 条' : '') +
            (grantReview?.checked ? ' · 逐条核对知情 '+grantReview.checked+' 项' : '') +
            (relationReview?.added ? ' · 补抽剧情关系 '+relationReview.added+' 条' : '') +
            (relationReview?.loreAdded ? ' · 补齐世界书关系 '+relationReview.loreAdded+' 条' : '') +
            (relationReview?.linked ? ' · 关联关键记忆 '+relationReview.linked+' 条' : '') +
            (profileUpdatedCount ? ' · 档案更新 '+profileUpdatedCount+' 项' : '') +
            profileNote +
            (profileReview?.loreRead ? ' · 世界书可用条目 '+profileReview.loreEntries+' 条，匹配 '+profileReview.loreMatched+' 人' :
                profileReview && !profileReview.incomplete ? ' · 未找到可读的设定世界书' : '') +
            (profileReview?.checked ? ' · 核对角色 '+profileReview.checked+' 人' : '') +
            (profileReview?.batches ? ' · 分析补档 '+profileReview.fields+' 项' : '') +
            (profileReview?.refused ? ' · 证据不符 '+profileReview.refused+' 项' : '') +
            (profileReview?.empty ? ' · 仍无可靠档案资料 '+profileReview.empty+' 人' : '') +
            (profileReview?.incomplete ? ' · 部分世界书未能读取' : '') +
            (details.length ? '，' + details.join('，') + warningNote + '，可再次补缺' : '');
        setProgress(onlyBook && !bookName ? '当前聊天没有绑定大总结世界书，可选择智能补缺' : '回填结束，' + summary);
        if (completed || noFactsCount || details.length || profileUpdatedCount || restoredGrants || writtenGrantsCount || relationChangesTotal || profileReview?.checked || profileReview?.unmatched || writeAudit.rows.length || pendingAudit?.rows.length) {
            traceFlow('backfillDone',approved?.floor ?? -1,{sources:completed+noFactsCount,profiles:profileUpdatedCount,grants:writtenGrantsCount+restoredGrants,gaps:partialCount+skippedRefusedCount+emptyCount},
                !!(partialCount+skippedRefusedCount+emptyCount),chatId);
            liveOp.finish({
                opType: 'backfill',
                status: (partialCount || skippedRefusedCount || emptyCount) ? 'warn' : 'done',
                title: operation+'完成',
                ...(approved && {floor:approved.floor}),
                summary: summary + finalSkipSuffix,
                stats: { mode, completed, ...(writtenGrantsCount ? { writtenGrantsCount } : {}), profileUpdatedCount, restoredGrants, profileReview, ...(grantReview?.checked && {grantReview}), ...(hasRelationSummary && {relationReview}), noFactsCount, emptyCount, partialCount, skippedRefusedCount, ...(topWarningReasons.length ? { grantWarnings: topWarningReasons } : {}), aborted: false,...auditStats('本批未提交') }
            });
        }
        return { succeeded: true, aborted: false, completed, ...(writtenGrantsCount ? { writtenGrantsCount } : {}), ...(profileReview?.checked && {profileReview}), ...(profileUpdatedCount && {profileUpdatedCount}), ...(restoredGrants && {restoredGrants}), ...(grantReview?.checked && {grantReview}), ...(hasRelationSummary && {relationReview}), noFactsCount, emptyCount, partialCount, skippedRefusedCount, ...(topWarningReasons.length ? { grantWarnings: topWarningReasons } : {}), remainingSources: lastPlannedCount };
    } catch (e) {
        const why=job.stop ? '回填已停止，本批未保存' : '本批未确认保存，请核对来源和接口诊断';
        liveOp.finish({opType:'backfill',status:job.stop?'stopped':'error',title:operation+(job.stop ? '已停止' : '暂停'),
            summary:'已核验 '+completed+' 个来源 · '+why,stats:{mode,completed,aborted:true,...auditStats(why)}});
        if (job.stop) {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复');
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            return { succeeded: false, aborted: true, completed };
        }
        const msg = e?.message || String(e);
        traceFlow('backfillStop',-1,{sources:completed},true,chatId);
        setProgress('回填暂停：' + msg);
        toast('记忆提取失败：' + msg, 'error');
        console.error(MODULE, '长聊天回填失败:', e);
        throw e;
    } finally {
        if (!liveOp.settled) liveOp.discard();
        finishManualJob(job);
        reconcileTransamSyncState(getContext(), { book: lastBook, bookName, notify: false });
        syncHaroBridgeState();
        refreshMemoryPanel();
        uiHooks.syncHaroFab();
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}
