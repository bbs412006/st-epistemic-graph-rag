// Haro runtime · Task admission, cancellation and settlement for one chat.
import { getContext } from '../../../extensions.js';
import { analysisRoute, currentChatId, getSettings, log } from './runtime_config.js';
import { taskRegistry, archiveState, buildState, chronicleHooks, jobState, recoveryHooks, scoreHooks, scoreState, storeState } from './runtime_state.js';
import { setTurnActivity, traceFlow } from './diagnostics.js';
import { dispatchTurns, runOnce, taskPriority } from './task_scheduler.js';
import { graph } from './runtime_session.js';
import { detectTransAmPresence } from './transam_bridge.js';

export function beginLinkedStage(kind,chatId,floor) {
    const ctx=getContext();
    if (!['summary','ruby'].includes(kind) || !getSettings().enabled || chatId!==storeState.activeGraphChatId ||
        ctx?.chatId!==chatId || !Number.isInteger(floor) || floor<0) return;
    jobState.linkedStages.get(kind)?.close();
    const token={chatId,floor,epoch:jobState.turnQueueEpoch};
    jobState.linkedStages.set(kind,token);
    const close=status=>{
        if (jobState.linkedStages.get(kind)!==token) return;
        jobState.linkedStages.delete(kind);
        if (typeof clearTimeout==='function') clearTimeout(token.timer);
        if (token.epoch!==jobState.turnQueueEpoch || chatId!==currentChatId()) return;
        const code=kind==='ruby' ? status==='done'?'rubyDone':'rubySkip' :
            status==='done'?'archived':status==='skip'?'skipped':'archiveFailed';
        traceFlow(code,floor,{},code==='archiveFailed'||code==='rubySkip');
        scoreHooks.drainDeferredAutoJudge();
    };
    token.close=close;
    token.timer=setTimeout(()=>close('expired'),310000);
    token.timer?.unref?.();
    return { start:()=>{if(jobState.linkedStages.get(kind)===token) traceFlow(kind==='ruby'?'ruby':'archive',floor);},close };
}
export function judgeDeferred(chatId) {
    return backgroundSuspended() || [...jobState.linkedStages.values()].some(token=>token.chatId===chatId);
}
export function backgroundSuspended() {
    return !!jobState.foregroundChat || getSettings().pauseBackground === true || (typeof document !== 'undefined' && document.visibilityState==='hidden') ||
        (typeof navigator !== 'undefined' && navigator.onLine===false);
}
export function releaseForeground() {
    if (jobState.foregroundExpiry!=null && typeof clearTimeout==='function') clearTimeout(jobState.foregroundExpiry);
    jobState.foregroundExpiry=null;
    if (!jobState.foregroundChat) return;
    jobState.foregroundChat='';
    recoveryHooks.resumeRecovery();
}

export function resetTurnQueue() {
    jobState.turnQueueEpoch++;
    if (jobState.externalRead && typeof clearTimeout==='function') clearTimeout(jobState.externalRead.timer);
    jobState.externalRead=null;
    scoreHooks.clearDeferredAutoJudge();
    try { chronicleHooks.abortJobs?.(); } catch { /* ignore */ }
    for (const token of [...jobState.linkedStages.values()]) token.close();
    buildState.openingWork = null;
    if (jobState.vectorTimer!=null && typeof clearTimeout==='function') clearTimeout(jobState.vectorTimer);
    jobState.vectorTimer=null;
    jobState.vectorFloors.clear();
    buildState.fragmentCache.clear();
    buildState.profileBacklog.clear();
    jobState.preparingGeneration = null;
    jobState.turnActivity = null;
    jobState.lastSettledReply = null;
    jobState.turnController?.abort();
    jobState.turnController = typeof AbortController === 'function' ? new AbortController() : null;
    jobState.silentExtractChain = Promise.resolve();
    jobState.dispatchChain = Promise.resolve();
    jobState.graphChain = Promise.resolve();
    jobState.dispatchBatch=null;
    jobState.foregroundChat='';
    if (jobState.foregroundExpiry!=null && typeof clearTimeout==='function') clearTimeout(jobState.foregroundExpiry);
    jobState.foregroundExpiry=null;
    taskRegistry.cancel();
    if (archiveState.backfillJob?.stop) archiveState.backfillJob=null;
    if (scoreState.recallJudgeJob?.stop) scoreState.recallJudgeJob=null;
    notifyTurnWaiters();
}
export function notifyTurnWaiters() {
    const wake = jobState.wakeTurnWaiters;
    jobState.wakeTurnWaiters = null;
    wake?.resolve();
}
// Explicit UI jobs reserve the same registry as queued work. Admission must
// occur after the last await, or two clicks can both pass a prior busy check.
const reservations = new WeakMap();
export function beginManualJob(phase, job) {
    if (!job.chatId || currentChatId()!==job.chatId || storeState.activeGraphChatId!==job.chatId ||
        jobState.turnTasks.size || archiveState.backfillJob || scoreState.recallJudgeJob ||
        rubyBusy(job.chatId) || detectTransAmPresence(getContext(),globalThis).busy)
        throw Error('当前聊天或任务已变化，请等待本轮处理结束');
    const token = taskRegistry.register(job.chatId,phase,{owner:job,floor:job.floor});
    reservations.set(job,token);
    if (phase==='judge') scoreState.recallJudgeJob=job;
    else archiveState.backfillJob=job;
    taskRegistry.start(token);
    return job;
}
export function finishManualJob(job) {
    if (archiveState.backfillJob===job) archiveState.backfillJob=null;
    if (scoreState.recallJudgeJob===job) scoreState.recallJudgeJob=null;
    taskRegistry.finish(reservations.get(job));
    reservations.delete(job);
    notifyTurnWaiters();
}
export function watchTurnTask(chatId, task, phase="ingest") {
    const token=taskRegistry.register(chatId,phase);
    taskRegistry.start(token);
    const finish = () => { taskRegistry.finish(token); notifyTurnWaiters(); };
    let result;
    try { result = task(); } catch (err) { finish(); throw err; }
    return Promise.resolve(result).finally(finish);
}
const manualTasks=new Map();
export function queueTurnTask(chatId, phase, task, priority=taskPriority(phase), release=null, floor=-1) {
    const token=taskRegistry.register(chatId,phase,{floor});
    const epoch = jobState.turnQueueEpoch;
    const signal = jobState.turnController?.signal;
    const run = async () => {
        if (currentChatId() !== chatId || storeState.activeGraphChatId !== chatId ||
            !getSettings().enabled || jobState.turnQueueEpoch !== epoch || signal?.aborted) return;
        if (!taskRegistry.start(token)) return;
        setTurnActivity(chatId, phase);
        try { return await task(signal); }
        finally { if (jobState.turnQueueEpoch === epoch) setTurnActivity(chatId, null); }
    };
    if (!jobState.dispatchBatch) {
        const batch=jobState.dispatchBatch={queue:[]};
        const batchDone=new Promise(resolve=>{batch.finish=resolve;});
        jobState.dispatchChain=batchDone;
        jobState.silentExtractChain=Promise.all([batchDone, scoreState.autoJudgeChain]).then(()=>{});
        Promise.resolve().then(()=>dispatchTurns(batch,done=>{if (jobState.dispatchBatch===done) jobState.dispatchBatch=null;}));
    }
    const result=new Promise((resolve,reject)=>{
        jobState.dispatchBatch.queue.push({run,resolve,reject,priority,release});
    }).finally(()=>{ taskRegistry.finish(token); notifyTurnWaiters(); });
    if (phase === 'graph' || priority === 0) {
        jobState.graphChain = Promise.all([jobState.graphChain || Promise.resolve(), result.catch(() => {})]).then(() => {});
    }
    result.catch(err=>log('本轮后台任务异常',err?.name));
    return result;
}

export function manualTask(phase, target, options, task) {
    const chatId=currentChatId(), route=analysisRoute();
    const key=JSON.stringify([jobState.turnQueueEpoch,chatId,phase,target,options,graph.graphVersion,route]);
    if (!route || !chatId || archiveState.backfillJob || scoreState.recallJudgeJob || judgeDeferred(chatId) ||
        rubyBusy(chatId) || detectTransAmPresence(getContext(),globalThis).busy) throw Error('请等待当前记忆任务结束');
    return runOnce(manualTasks,key,()=>queueTurnTask(chatId,phase,async signal=>{
        const valid=()=>!signal?.aborted && currentChatId()===chatId && route===analysisRoute() &&
            !archiveState.backfillJob && !scoreState.recallJudgeJob && !rubyBusy(chatId) && !detectTransAmPresence(getContext(),globalThis).busy;
        if (!valid()) throw Error('聊天、连接或后台任务已变化，请重新操作');
        return task(signal,valid);
    }));
}

export function rubyBusy(chatId) {
    if (chatId && jobState.externalRead?.chatId===chatId) return true;
    try { return Boolean(globalThis.__taRubyAnalysisBusy?.(chatId)); } catch { return false; }
}
export function turnBusy(chatId) {
    const autoJudgeBusy = Boolean(
        scoreState.autoJudgeActive?.chatId === chatId ||
        (!judgeDeferred(chatId) && [...scoreState.queuedAutoJudgeLogs.values()].some(job => job.chatId === chatId))
    );
    return Boolean(chatId && (archiveState.backfillJob?.chatId === chatId || scoreState.recallJudgeJob?.chatId === chatId ||
        autoJudgeBusy ||
        [...jobState.turnTasks, ...storeState.graphWrites, ...buildState.silentExtractJobs.values(), ...buildState.deferredSilentJobs.values()]
            .some(job => job.chatId === chatId)));
}

export function isTimeoutError(err) {
    return Boolean(err && (err.code === 'TIMEOUT' || err.code === 'TURN_TIMEOUT' || err.name === 'TimeoutError'));
}

export function createLinkedAbort(parentSignal) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const abort = () => controller?.abort();
    if (parentSignal) {
        if (parentSignal.aborted) abort();
        else parentSignal.addEventListener?.('abort', abort, { once: true });
    }
    return {
        signal: controller?.signal || parentSignal,
        abort,
        cleanup: () => parentSignal?.removeEventListener?.('abort', abort)
    };
}

// The host may ignore AbortSignal. Retire the awaiter as well, and remove
// listeners/timers on every path, including a successful chunk.
export async function boundedTurnWait(promise, ms, signal, onTimeout) {
    let timer, cancel;
    const limit = new Promise((_, reject) => {
        cancel = () => reject(Object.assign(Error('本轮已取消'), { name: 'AbortError' }));
        if (signal?.aborted) { cancel(); return; }
        signal?.addEventListener?.('abort', cancel, { once:true });
        if (typeof setTimeout === 'function') timer = setTimeout(() => {
            reject(Object.assign(Error('本轮任务超时'), { code: 'TURN_TIMEOUT' }));
            onTimeout?.();
        }, ms);
    });
    try { return await Promise.race([promise, limit]); }
    finally {
        if (timer !== undefined && typeof clearTimeout === 'function') clearTimeout(timer);
        signal?.removeEventListener?.('abort', cancel);
    }
}
