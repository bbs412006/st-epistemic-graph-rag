// Haro runtime · Backfill planning, controlled requests and author repair.
import { backfillUnitStatus, buildFloorCoverageIndex, settledUnit, updateCoverage } from './floor_coverage.js';
import { backfillAttemptId, formatBackfillSkipSummary, formatEmptySmartBackfillMessage, planSources } from './backfill_sources.js';
import { summaryBook } from './floor_source.js';
import { analysisRoute, buildRoute, MODULE, currentChatId, currentStoryFilter, getSettings, persistSettings, toast } from './runtime_config.js';
import { archiveState, floorState, jobState, panelState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { recordMemoryOp, setMemoryProgress, traceFlow } from './diagnostics.js';
import { bindCurrentPersona, personaStamp } from './turn_source.js';
import { getContext } from '../../../extensions.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { reconcileFloors, unreportedDeletion, repairSelectedRoles } from './branch_sync.js';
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
    async function readSourcesState(checkpoint) {
        const live = getContext();
        if (job.stop) throw abortErr();
        if (!active() || summaryBook(live) !== bookName) throw Error('聊天或总结书已切换');
        const book = approved ? null : await readBackfillBook(live,bookName,controller?.signal);
        if (job.stop) throw abortErr();
        if (!approved && bookName && !book) throw Error('无法读取当前聊天的总结书');
        if (!active() || summaryBook(getContext()) !== bookName) throw Error('聊天或总结书已切换');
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
        archiveState.lastBackfillDiagnostics = state.diagnostics;
        return state;
    }
    let completed = 0;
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
    let profileReview;
    const sharedLore = { promise: null, books: [] };
    let skippedRefusedCount = 0, profileUpdatedCount = 0, restoredGrants = 0, writtenGrantsCount = 0;
    const collectBackfillCandidateNpcs = items => {
        const names = [];
        for (const item of items || []) {
            for (const n of item?.event?.participants || []) if (typeof n === 'string' && n.trim()) names.push(n.trim());
            for (const n of item?.event?.trackedNpcs || []) if (typeof n === 'string' && n.trim()) names.push(n.trim());
            for (const g of item?.epistemicGrants || []) if (typeof g?.npcId === 'string' && g.npcId.trim()) names.push(g.npcId.trim());
            for (const p of Array.isArray(item?.profilePatches) ? item.profilePatches : []) {
                const owner = p?.npc || p?.npcId || p?.name;
                if (typeof owner === 'string' && owner.trim()) names.push(owner.trim());
            }
        }
        return [...new Set(names)];
    };
    const requests = createBackfillRequests(ctx,s,{controller,active,abortErr,setProgress,approved});
    const job = beginManualJob('backfill',{ stop: false, chatId, controller });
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
                replacementBatch ||= captureBackfillBatch(getContext(),active);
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
                    setProgress(formatEmptySmartBackfillMessage({ tailReserve, diagnostics: archiveState.lastBackfillDiagnostics }));
                    return { succeeded: true, aborted: false, completed: 0, noFactsCount: 0, emptyCount: 0, partialCount: 0, skippedRefusedCount: 0, remainingSources: 0 };
                }
                break;
            }
            const checkpoint = replacementBatch || captureBackfillBatch(getContext(),active);
            let decoded = [];
            let activeBatch = batch;
            if (batch.length) {
                const result = await requests.extract(batch,completed,eligible.length,checkpoint.check);
                activeBatch = result.activeBatch;
                const {attemptRes,lastErr} = result;
                if (lastErr) {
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
            if (getSettings().autoSeedProfileFromLore !== false) {
                const candidates = collectBackfillCandidateNpcs(decoded);
                const hasNew = candidates.some(name => {
                    const resolved = staged.resolveNpcId(name);
                    return !staged.npcs.has(resolved) &&
                        !staged.findExcludedNpc(name) && !staged.isContextualAlias(name);
                });
                if (hasNew) {
                    const loreEntries = await loadSharedLoreEntries(getContext(), {
                        shared: sharedLore, watchLore: checkpoint.watchLore, signal: controller?.signal
                    });
                    if (!active()) break;
                    onNewNpcs = (ids, floor, originEvent) => {
                        let count = 0;
                        for (const id of ids) {
                            count += applyLocalLoreToNpc(staged, getContext(), id, loreEntries, {
                                floor, originEvent, allowAbilities: true
                            });
                        }
                        return count;
                    };
                }
            }
            const changes = await stageBackfill(staged,decoded,{
                rows, sources:regroup ? replacementSources : new Map(activeBatch.map(src=>[src.key,src])),
                obsolete,approved,autoCommitments:s.autoCommitments !== false,signal:controller?.signal,active,onNewNpcs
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
            if (pruneCoveredSilentFailures(graph, getContext(), chatId)) scheduleRecovery();
            for (const { event } of decoded) attemptedKeys.add(backfillAttemptId(verifiedByKey.get(event.id)));
            completed += confirmed;
            profileUpdatedCount+=changes.profiles;
            writtenGrantsCount += Number(changes.writtenGrants) || 0;
            noFactsCount += quiet;
            emptyCount += empty;
            partialCount += partial;
            if (panelState.mounted) uiHooks.updateStatus();
            if (regroup) {
                replacementItems.clear();
                replacementSources.clear();
                replacementPlan = undefined;
                replacementBatch = undefined;
            }
            if (!approved) await syncGhostHiddenFloors(getContext());
        }
        // Keep the verified extraction plan identical to the preview. Then
        // fill holes on settled old floors in one detached transaction.
        if (smart && active() && graph.npcs.size) {
            const enabled=getSettings().autoSeedProfileFromLore!==false;
            const current=()=>active() && (!enabled ||
                (getSettings().autoSeedProfileFromLore!==false && analysisRoute()===profileRoute));
            const checkpoint=captureBackfillBatch(getContext(),current,{profiles:enabled});
            const copy=await detachedBackfillGraph(checkpoint);
            const repaired=repairSelectedRoles(copy,getContext());
            let updated=repaired.profiles;
            if (enabled) {
                profileReview=await supplementBackfillProfiles(copy,getContext(),{
                    check:checkpoint.check,watchLore:checkpoint.watchLore,signal:controller?.signal,setProgress,route:profileRoute,shared:sharedLore
                });
                updated+=profileReview.local+profileReview.fields;
            }
            if ((updated || repaired.grants) && active()) {
                await saveBackfill(checkpoint,copy);
                profileUpdatedCount+=updated;
                restoredGrants+=repaired.grants;
            }
        }
        if (!job.stop && (!active() || epoch !== storeState.sessionEpoch) && samePreview() && route===buildRoute())
            throw Error('聊天已切换，回填已停止');
        if (!job.stop && !samePreview()) throw Error('预览来源已变化，已停止补提');
        if (!job.stop && route!==buildRoute()) throw Error('回填连接已变化，未继续发送或写入，请核对后重试');
        const finalSkipSummary = approved ? '' : formatBackfillSkipSummary(archiveState.lastBackfillDiagnostics);
        const finalSkipSuffix = finalSkipSummary ? `（跳过：${finalSkipSummary}）` : '';
        if (job.stop) {
            setProgress('已停止；已保存 ' + completed + ' 个来源，可恢复');
            toast('已停止提取；已保存 ' + completed + ' 个来源，可恢复', 'info');
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: `老存档回填已停止（${mode}）`,
                summary: `已保存 ${completed} 个来源${skippedRefusedCount ? ` · 跳过拒答 ${skippedRefusedCount} 条` : ''}${finalSkipSuffix}`,
                stats: { mode, completed, skippedRefusedCount, aborted: true }
            });
            return { succeeded: false, aborted: true, completed };
        }
        const details = [
            emptyCount && `无事实 ${emptyCount} 个`,
            partialCount && `未完整验证 ${partialCount} 个`,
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
        const warningNote = partialCount && topWarningReasons.length
            ? `（主因：${topWarningReasons.join('、')}）`
            : '';
        const summary = `已核验 ${completed + noFactsCount} 个来源` +
            (noFactsCount ? `，其中 ${noFactsCount} 个确认无新增事实` : '') +
            (writtenGrantsCount ? ' · 写入角色记忆 '+writtenGrantsCount+' 条' : '') +
            (restoredGrants ? ' · 补回知情 '+restoredGrants+' 条' : '') +
            (profileUpdatedCount ? ' · 档案更新 '+profileUpdatedCount+' 项' : '') +
            profileNote +
            (profileReview?.checked ? ' · 核对角色 '+profileReview.checked+' 人' : '') +
            (profileReview?.batches ? ' · 分析补档 '+profileReview.fields+' 项' : '') +
            (profileReview?.refused ? ' · 证据不符 '+profileReview.refused+' 项' : '') +
            (profileReview?.empty ? ' · 仍无可靠档案资料 '+profileReview.empty+' 人' : '') +
            (profileReview?.incomplete ? ' · 部分世界书未能读取' : '') +
            (details.length ? '，' + details.join('，') + warningNote + '，可再次补缺' : '');
        setProgress(onlyBook && !bookName ? '当前聊天没有绑定大总结世界书，可选择智能补缺' : '回填结束，' + summary);
        if (completed || noFactsCount || details.length || profileUpdatedCount || restoredGrants || writtenGrantsCount || profileReview?.checked || profileReview?.unmatched) {
            traceFlow('backfillDone',approved?.floor ?? -1,{sources:completed+noFactsCount,profiles:profileUpdatedCount,grants:writtenGrantsCount+restoredGrants,gaps:partialCount+skippedRefusedCount+emptyCount},
                !!(partialCount+skippedRefusedCount+emptyCount),chatId);
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: approved ? '候选正文补提完成' : `老存档回填完成（${mode}）`,
                ...(approved && {floor:approved.floor}),
                summary: summary + finalSkipSuffix,
                stats: { mode, completed, ...(writtenGrantsCount ? { writtenGrantsCount } : {}), profileUpdatedCount, restoredGrants, profileReview, noFactsCount, emptyCount, partialCount, skippedRefusedCount, ...(topWarningReasons.length ? { grantWarnings: topWarningReasons } : {}), aborted: false }
            });
        }
        return { succeeded: true, aborted: false, completed, ...(writtenGrantsCount ? { writtenGrantsCount } : {}), ...(profileReview?.checked && {profileReview}), ...(profileUpdatedCount && {profileUpdatedCount}), ...(restoredGrants && {restoredGrants}), noFactsCount, emptyCount, partialCount, skippedRefusedCount, ...(topWarningReasons.length ? { grantWarnings: topWarningReasons } : {}), remainingSources: lastPlannedCount };
    } catch (e) {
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
        finishManualJob(job);
        syncHaroBridgeState();
        refreshMemoryPanel();
        uiHooks.syncHaroFab();
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}
