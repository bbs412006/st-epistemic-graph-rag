// Haro runtime · Durable extraction receipts, retry policy and deferred work.
import { archiveState, buildState, chronicleHooks, chronicleState, floorState, jobState, profileHooks, recoveryHooks, scoreHooks, scoreState, storeState } from './runtime_state.js';
import { bindTurnConfig, buildRoute, currentChatId, currentStoryFilter, getSettings } from './runtime_config.js';
import { graph } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { inlineSignature, pendingSilentTurn, reconcileLiveTurnSource, silentFailureMatches, silentSource, turnEvidence } from './turn_source.js';
import { apiFlowFields, nowMs, recordMemoryOp, traceFlow, traceId } from './diagnostics.js';
import { backgroundSuspended, rubyBusy } from './turn_lifecycle.js';
import { floorStamp, rowData } from './floor_source.js';
import { GRAPH_BLOCKS_RE, detectTransAmPresence } from './transam_bridge.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { appendWriteAudit, createWriteAudit } from './write_audit.js';

export function cachePart(key,value) {
    if (buildState.fragmentCache.size>=48) buildState.fragmentCache.delete(buildState.fragmentCache.keys().next().value);
    buildState.fragmentCache.set(key,value);
}
export const retryLabels = {
    missing:'当前规则下没有有效正文，请检查标签和正则', switched:'建图连接或正文规则已变化，请核对后重试', setup:'请检查建图接口配置', quota:'接口额度不足', limited:'限流或额度不足', network:'网络或服务暂不可用',
    timeout:'上次请求结果未知，请核实后重试', invalid:'返回校验未通过', length:'返回被截断',
    saveFailed:'本地保存未确认', partial:'部分提取，仍有缺口', failed:'建图尚未完成'
};
export function buildConnectionPaused(s) {
    return buildState.connectionHold?.route===buildRoute(s) && (!buildState.connectionHold.until || buildState.connectionHold.until>Date.now());
}
export function inheritPaused(s) {
    return (!s.analysisApi?.mode || s.analysisApi.mode==='inherit') && buildConnectionPaused(s);
}
export function isSilentFailureResolvedByCoverage(job, targetGraph = graph, ctx = getContext()) {
    if (!job || job.code === 'saveFailed' || storeState.unsavedGraph === job.chatId) return false;
    return Boolean(ctx?.chatId === job.chatId && targetGraph?.isCoveredFloor?.(job.floor, ctx.chat?.[job.floor], ctx.chat));
}
export function failureRows(chatId, targetGraph = graph) {
    const ctx = getContext();
    return [...buildState.failedSilentJobs.values()]
        .filter(j => j.chatId === chatId && !isSilentFailureResolvedByCoverage(j, targetGraph, ctx))
        .map(j => ({
            floor:j.floor,swipe:j.swipe,stamp:j.stamp,userStamp:j.userStamp,userSwipe:j.userSwipe,
            personaStamp:j.personaStamp,code:j.code,attempt:j.attempt,due:j.due,route:j.route,rule:j.rule
        }));
}
export function loadFailures(ctx,data) {
    const rows = Array.isArray(data?._failedRealtime) ? data._failedRealtime : [];
    for (const entry of rows) {
        if (!entry || !Number.isSafeInteger(entry.floor) || entry.floor<0 || !Object.hasOwn(retryLabels,entry.code)) continue;
        const source=silentSource(ctx,entry.floor);
        if (!source || !silentFailureMatches(ctx,{...entry,chatId:ctx.chatId})) continue;
        if (entry.code !== 'saveFailed' && graph.isCoveredFloor(entry.floor,ctx.chat[entry.floor],ctx.chat)) continue;
        const key=ctx.chatId+':'+entry.floor;
        if (buildState.failedSilentJobs.has(key)) continue;
        const attempt=Number.isInteger(entry.attempt) ? Math.max(1,Math.min(3,entry.attempt)) : 3;
        const due=Number.isSafeInteger(entry.due) && attempt<3 && ['network','limited','length','partial'].includes(entry.code) ? entry.due : 0;
        const restored={...source,attempt,due,code:entry.code,reason:retryLabels[entry.code],route:entry.route,rule:entry.rule};
        buildState.failedSilentJobs.set(key,restored);
        if (entry.route===buildRoute() && (['setup','quota'].includes(entry.code) || (entry.code==='limited' && due>Date.now()))) {
            buildState.connectionHold={route:entry.route,until:due,code:entry.code};
        }
        traceFlow('restored',entry.floor,{attempt},true);
    }
}
export function pruneCoveredSilentFailures(targetGraph = graph, ctx = getContext(), chatId = ctx?.chatId) {
    if (!chatId || !Array.isArray(ctx?.chat) || !targetGraph) return false;
    let removed = false;
    for (const [key, item] of [...buildState.failedSilentJobs]) {
        if (item.chatId !== chatId) continue;
        if (!silentFailureMatches(ctx, item) || isSilentFailureResolvedByCoverage(item, targetGraph, ctx)) {
            buildState.failedSilentJobs.delete(key);
            removed = true;
        }
    }
    return removed;
}
export function scheduleRecovery() {
    if (buildState.retryTimer != null && typeof clearTimeout === 'function') clearTimeout(buildState.retryTimer);
    buildState.retryTimer=null;
    const s=getSettings(),ctx=getContext();
    if (!s.enabled || backgroundSuspended() || ctx?.chatId!==storeState.activeGraphChatId || !ctx?.chatId ||
        s.realtimeBuildMode==='inline' || (s.summaryApi?.mode||'tavern')==='tavern') return;
    let next=Infinity;
    for (const item of buildState.failedSilentJobs.values()) {
        if (!item.due || item.chatId!==ctx.chatId || item.route!==buildRoute(s) || !silentFailureMatches(ctx,item) ||
            item.rule!==floorStamp({mes:JSON.stringify(currentStoryFilter(s))})) continue;
        next=Math.min(next,item.due);
    }
    if (Number.isFinite(next) && typeof setTimeout === 'function') {
        buildState.retryTimer=setTimeout(()=>resumeRecovery(),Math.max(100,Math.min(2147483647,next-Date.now())));
        buildState.retryTimer?.unref?.();
    }
}
export function resumeRecovery(configChanged=false) {
    if (configChanged) buildState.connectionHold=null;
    const ctx=getContext(),s=getSettings();
    if (!s.enabled || !ctx?.chatId || ctx.chatId!==storeState.activeGraphChatId || backgroundSuspended()) return;
    if (jobState.vectorFloors.size) recoveryHooks.scheduleTurnVectors(jobState.vectorFloors.values().next().value);
    profileHooks.drainProfileBacklog();
    drainDeferredSilentJobs();
    scoreHooks.drainDeferredAutoJudge();
    scoreHooks.sweepUnratedRecentRecalls?.(ctx.chatId);
    if (s.realtimeBuildMode==='inline'|| (s.summaryApi?.mode||'tavern')==='tavern') return;
    const route=buildRoute(s);
    for (const [key,item] of [...buildState.failedSilentJobs]) {
        if (item.chatId!==ctx.chatId) continue;
        if (!silentFailureMatches(ctx,item) || isSilentFailureResolvedByCoverage(item,graph,ctx)) {buildState.failedSilentJobs.delete(key);continue;}
        const fixed=configChanged && ['setup','limited','quota'].includes(item.code);
        if ((!fixed && (!item.due || item.due>Date.now() || item.route!==route)) ||
            item.rule!==floorStamp({mes:JSON.stringify(currentStoryFilter(s))})) continue;
        if (pendingSilentTurn(ctx,item.floor)) continue;
        const source=silentSource(ctx,item.floor);
        source.attempt=fixed?1:item.attempt+1;
        source.smaller=item.code==='length';
        traceFlow('resumed',item.floor,{attempt:source.attempt});
        recoveryHooks.enqueueSilentTurnExtraction(ctx.chatId,item.floor,item.stamp,source);
    }
    scheduleRecovery();
}
export function stageSilentRecovery(source, settings = getSettings()) {
    if (!source || !settings.enabled || settings.realtimeBuildMode === 'inline' ||
        (settings.summaryApi?.mode || 'tavern') === 'tavern') return false;
    const rec = reconcileLiveTurnSource(getContext(), source, { allowArchived: false });
    if (!rec.ok) return false;
    if (rec.rebound) {
        Object.assign(source, rec.live);
        traceFlow('rebound', source.floor);
    }
    const row = getContext().chat[source.floor];
    if (!turnEvidence(rowData(row).text, source.floor, currentStoryFilter(settings)).prose) return false;
    Object.assign(source,bindTurnConfig(source,settings));
    buildState.interruptedTurns.set(source.floor,source);
    return true;
}
export function forgetPendingTurn(floor) {
    const cid = currentChatId();
    buildState.interruptedTurns.delete(floor);
    buildState.profileBacklog.delete(floor);
    buildState.failedSilentJobs.delete(cid + ':' + floor);
    abortSilentJobsForChat(cid, floor);
    if (cid) {
        chronicleState.pendingFloors?.delete?.(`${cid}:${floor}`);
        const failPrefix = `${cid}\0${floor}\0`;
        for (const key of [...(chronicleState.failures?.keys?.() || [])]) {
            if (key.startsWith(failPrefix)) chronicleState.failures.delete(key);
        }
        if (chronicleState.running && chronicleState.activeFloor === floor) {
            try { chronicleState.controller?.abort?.(); } catch { /* ignore */ }
        }
    }
}
export function rejectInline(floor, msg, allSwipes = false) {
    const hashes = buildState.staleInline.get(floor) || new Set();
    for (const text of [rowData(msg).text, ...(allSwipes && Array.isArray(msg.swipes) ? msg.swipes : [])]) {
        const hash = inlineSignature(text);
        if (hash) {
            hashes.add(hash);
            for (const block of text.match(GRAPH_BLOCKS_RE)) hashes.add(floorStamp({ mes: block }));
        }
    }
    if (allSwipes) {
        for (const snap of graph.swipeBranches?.get(floor)?.values() || []) {
            for (const [, ev] of snap.events || []) if (ev.inlineStamp) hashes.add(ev.inlineStamp);
        }
        graph.swipeBranches?.delete(floor);
    }
    if (hashes.size) buildState.staleInline.set(floor, hashes);
}
export function remapRealtimeSources(plan) {
    for (const map of [buildState.interruptedTurns, buildState.staleInline]) {
        const entries = [...map];
        map.clear();
        for (const [floor, entry] of entries) {
            if (!plan.exact ? floor >= plan.firstDiffIdx : plan.deleted.includes(floor)) continue;
            const next = floor - plan.deleted.filter(i => i < floor).length;
            map.set(next, map === buildState.interruptedTurns ? { ...entry, floor: next } : entry);
        }
    }
}

export function abortSilentJobsForChat(chatId, floorIndex = null) {
    for (const [key, entry] of [...buildState.silentExtractJobs.entries()]) {
        if (chatId && entry.chatId !== chatId) continue;
        if (Number.isInteger(floorIndex) && entry.floor !== floorIndex) continue;
        if (chatId && entry.stamp && !silentFailureMatches(getContext(),entry,true))
            traceFlow('rejected',entry.floor,{id:traceId(entry.floor,entry.swipe,entry.stamp),swipe:entry.swipe+1},true,entry.chatId);
        try { entry.controller?.abort(); } catch { /* ignore */ }
        buildState.silentExtractJobs.delete(key);
    }
    for (const [key, entry] of [...buildState.deferredSilentJobs.entries()]) {
        if (chatId && entry.chatId !== chatId) continue;
        if (Number.isInteger(floorIndex) && entry.floor !== floorIndex) continue;
        buildState.deferredSilentJobs.delete(key);
    }
    if (chronicleState.pendingFloors?.size) {
        for (const [key, entry] of [...chronicleState.pendingFloors.entries()]) {
            if (chatId && entry.chatId !== chatId) continue;
            if (Number.isInteger(floorIndex) && entry.floor !== floorIndex) continue;
            chronicleState.pendingFloors.delete(key);
        }
    }
    if (chronicleState.failures?.size && chatId) {
        const prefix = Number.isInteger(floorIndex) ? `${chatId}\0${floorIndex}\0` : `${chatId}\0`;
        for (const key of [...chronicleState.failures.keys()]) {
            if (key.startsWith(prefix)) chronicleState.failures.delete(key);
        }
    }
    if (!Number.isInteger(floorIndex) && (!chatId || chatId === currentChatId())) {
        try { chronicleHooks.abortJobs?.(); } catch { /* ignore */ }
    }
}

export function drainDeferredSilentJobs() {
    profileHooks.drainProfileBacklog();
    if (!buildState.deferredSilentJobs.size || archiveState.backfillJob || scoreState.recallJudgeJob || backgroundSuspended()) return;
    const ctx = getContext();
    if (!ctx || detectTransAmPresence(ctx, globalThis).busy || rubyBusy(ctx.chatId)) return;
    const cid = currentChatId();
    if (!cid || storeState.activeGraphChatId !== cid) return;
    const toRun = [];
    for (const [key, entry] of [...buildState.deferredSilentJobs.entries()]) {
        if (entry.chatId !== cid) {
            buildState.deferredSilentJobs.delete(key);
            continue;
        }
        buildState.deferredSilentJobs.delete(key);
        toRun.push(entry);
    }
    for (const {manualRetry, ...entry} of toRun) {
        const rec = reconcileLiveTurnSource(ctx, entry, { allowArchived: false });
        if (!rec.ok) {
            traceFlow('rejected', entry.floor);
            continue;
        }
        const liveEntry = rec.rebound ? { ...entry, ...rec.live } : entry;
        if (rec.rebound) traceFlow('rebound', entry.floor);
        recoveryHooks.enqueueSilentTurnExtraction(liveEntry.chatId, liveEntry.floor, liveEntry.stamp, liveEntry, manualRetry);
    }
}

export function recordSilentFailure(source, reason, diagnostics, job={}, error={}) {
    const {chatId, floor} = source;
    const http=Number(error?.status || job.http);
    const timeout=/超时/.test(reason) || error?.name==='TimeoutError' || error?.code==='TURN_TIMEOUT' || error?.code==='TIMEOUT';
    const code = job.stage==='scope' ? 'missing' : job.stage==='config' ? 'switched' : job.stage==='save' ? 'saveFailed' :
        [400,401,403,404].includes(http) || reason.includes('配置无效') ? 'setup' :
        job.lastInfo?.providerCode==='insufficient_quota' || error?.code==='insufficient_quota' ? 'quota' :
        http===429 ? 'limited' : timeout ? 'timeout' :
        http>=500 || /网络|跨域/.test(reason) ? 'network' :
        error?.code==='MODEL_OUTPUT_LIMIT' || error?.code==='MODEL_REASONING_ONLY' ? 'length' : job.partial ? 'partial' :
        job.stage==='validate'||job.stage==='decode' ? 'invalid':'failed';
    const attempt=job.attempt || 1;
    const retryable= ['network','limited'].includes(code) || (code==='length' && attempt===1 && job.bodyChars>700);
    const delay=code==='limited' ? Math.max(1000,Number(error?.retryAfterMs || job.retryAfterMs)||60000) :
        (attempt===1 ? 10000:60000)+Math.floor(Math.random()*1500);
    const due=!job.patching && retryable && attempt<3 ? Date.now()+delay:0;
    const route=job.route || buildRoute();
    const rule=job.rule || floorStamp({mes:JSON.stringify(currentStoryFilter())});
    if (['setup','limited','quota'].includes(code)) buildState.connectionHold={route,code,until:code==='limited'?Date.now()+delay:0};
    buildState.failedSilentJobs.set(chatId + ':' + floor, {...source, reason, code, attempt, due,route,rule});
    traceFlow(code,floor,{...apiFlowFields(job.lastInfo),attempt,http,ms:job.start!=null?Math.round(nowMs()-job.start):null,
        calls:job.callCount||0},true,chatId);
    if (due) traceFlow('retry',floor,{seconds:Math.ceil(delay/1000),attempt:attempt+1},true,chatId);
    else if(attempt>=3) traceFlow('manual',floor,{attempt},true,chatId);
    const action=due?'约 '+Math.ceil(delay/1000)+' 秒后复核来源并重试':code==='setup'?'检查接口设置后恢复':code==='quota'?'补充额度后手动重试':
        code==='saveFailed'?'优先重试本地保存':'自动重试已停止，请按需手动处理';
    diagnostics=[diagnostics || reason,action].join('\n');
    scheduleRecovery();
    const writeAudit=createWriteAudit();
    appendWriteAudit(writeAudit,job.writeAudit,'本次建图未确认保存');
    if (!job.partial) recordMemoryOp(chatId, {
        opType:'ingest_failed', floor, title:floor === 0 ? '开场白建图失败' : '后台建图失败',
        summary:reason, stats:{diagnostics:diagnostics || reason,...(writeAudit.rows.length && {writeAudit})}
    });

    refreshMemoryPanel();
}

// Only a proven survivor can be rescheduled. Keep stable in-flight requests running.
// Never use matching text alone to resurrect a deleted turn (identical swipes are common).
export function reconcileSilentJobs(ctx, plan) {
    const retry = new Map();
    const removed = new Set(plan.deleted);
    const failures = [];
    for (const jobs of [buildState.silentExtractJobs, buildState.deferredSilentJobs, buildState.failedSilentJobs]) {
        for (const [key, job] of [...jobs]) {
            if (ctx.chatId !== job.chatId) continue;
            const floor = plan.exact
                ? (removed.has(job.floor) ? -1 : job.floor - plan.deleted.filter(i => i < job.floor).length)
                : ctx.chat.indexOf(floorState.trackedFloors[job.floor]);
            const next = floor >= 0 && silentSource(ctx, floor, jobs === buildState.silentExtractJobs);
            const sameReply = next && next.swipe === job.swipe && next.stamp === job.stamp;
            const sameUser = sameReply && !(job.userStamp && removed.has(job.floor - 1)) &&
                next.userStamp === job.userStamp && next.userSwipe === job.userSwipe;
            if (sameUser && floor === job.floor) continue;
            jobs.delete(key);
            job.controller?.abort();
            if (!sameReply) continue;
            if (jobs === buildState.failedSilentJobs) {
                if (sameUser) failures.push({ ...job, ...next });
            } else {
                // A changed player turn requires a new request, never reuse its old result.
                retry.set(floor, next);
            }
        }
    }
    for (const job of failures) buildState.failedSilentJobs.set(job.chatId + ':' + job.floor, job);
    // Abort in-flight chronicle jobs and remap/drop queued chronicle floors & failure entries after floor shift/truncation.
    const cid = ctx?.chatId || '';
    if (cid) {
        if (chronicleState.running || chronicleState.backfillRunning) {
            try { chronicleHooks.abortJobs?.(); } catch { /* ignore */ }
        }
        if (chronicleState.pendingFloors?.size) {
            const remappedPending = [];
            for (const [key, entry] of [...chronicleState.pendingFloors.entries()]) {
                if (entry.chatId !== cid) continue;
                chronicleState.pendingFloors.delete(key);
                const nextFloor = plan.exact
                    ? (removed.has(entry.floor) ? -1 : entry.floor - plan.deleted.filter(i => i < entry.floor).length)
                    : (entry.floor >= plan.firstDiffIdx ? -1 : entry.floor);
                if (nextFloor >= 0) remappedPending.push({ ...entry, floor: nextFloor });
            }
            for (const entry of remappedPending) {
                chronicleState.pendingFloors.set(`${entry.chatId}:${entry.floor}`, entry);
            }
        }
        if (chronicleState.failures?.size) {
            const prefix = `${cid}\0`;
            const remappedFailures = [];
            for (const [key, count] of [...chronicleState.failures.entries()]) {
                if (!key.startsWith(prefix)) continue;
                chronicleState.failures.delete(key);
                const parts = key.split('\0');
                const oldFloor = Number(parts[1]);
                const stamp = parts.slice(2).join('\0');
                if (!Number.isInteger(oldFloor)) continue;
                const nextFloor = plan.exact
                    ? (removed.has(oldFloor) ? -1 : oldFloor - plan.deleted.filter(i => i < oldFloor).length)
                    : (oldFloor >= plan.firstDiffIdx ? -1 : oldFloor);
                if (nextFloor >= 0) remappedFailures.push([`${cid}\0${nextFloor}\0${stamp}`, count]);
            }
            for (const [k, v] of remappedFailures) chronicleState.failures.set(k, v);
        }
    }
    return retry;
}
