// Haro runtime · Read-only snapshot eligibility and background dependencies.
import { getContext } from '../../../extensions.js';
import { currentChatId, getSettings, log } from './runtime_config.js';
import { graph } from './runtime_session.js';
import { scoreHooks, profileHooks, archiveState, buildState, floorState, jobState, scoreState, storeState } from './runtime_state.js';
import { browsingOpening, isCardOpening } from './opening_turn.js';
import { prepareFloors, reconcileFloors } from './branch_sync.js';
import { resolveActiveNpc } from './writing_context.js';
import { floorStamp } from './floor_source.js';
import { logFloorStamp } from './diagnostics.js';
import { realtimeEventAt } from './turn_identity.js';
import { pendingSilentTurn, silentFailureMatches } from './turn_source.js';
import { notifyTurnWaiters, backgroundSuspended, boundedTurnWait, rubyBusy, turnBusy } from './turn_lifecycle.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { drainDeferredSilentJobs } from './task_recovery.js';

export function scopedReadiness(request={}) {
    const {chatId,purpose,fromIndex=0,toIndex,floors,perspective='public',npcId}=request || {};
    const ctx=getContext(), s=getSettings(), version=graph.graphVersion;
    const stop=reason=>({ready:false,canRun:false,reason});
    if (!s.enabled || !chatId || chatId!==storeState.activeGraphChatId || chatId!==ctx?.chatId ||
        !Array.isArray(ctx.chat) || browsingOpening(ctx.chat)) return stop('chat');
    if (floorState.floorWrite || storeState.unsavedGraph===chatId || storeState.graphWrites.size || reconcileFloors(ctx)) return stop('revision');
    if (purpose==='archive') {
        if (!Array.isArray(floors) || !floors.length || floors.length>ctx.chat.length || new Set(floors).size!==floors.length || !floors.every(f=>Number.isInteger(f)&&ctx.chat[f])) return stop('scope');
    } else if (purpose==='analysis') {
        if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex) || fromIndex<0 || fromIndex>toIndex ||
            toIndex>=ctx.chat.length || !['public','npc','director'].includes(s.analysisAccess) ||
            (perspective!=='public' && perspective!==s.analysisAccess) ||
            (perspective==='npc' && (!npcId || npcId!==resolveActiveNpc()))) return stop('scope');
    } else return stop('purpose');
    const range=purpose==='archive'?floors:Array.from({length:toIndex-fromIndex+1},(_,i)=>i+fromIndex);
    const branch=floorStamp({mes:JSON.stringify([chatId,purpose,perspective,npcId,!!request.writing,
        storeState.sessionEpoch,jobState.turnQueueEpoch,version,ctx.name1,ctx.user_avatar,ctx.personaId,range.map(i=>
        [i,ctx.chat[i]?.swipe_id,ctx.chat[i] && logFloorStamp(ctx.chat[i])])])});
    if (request.branch!=null && request.branch!==branch) return stop('stale');
    if (archiveState.backfillJob || [...jobState.turnTasks].some(j=>j.chatId===chatId && j.phase==='ingest')) return stop('ingest');
    for (const floor of range) {
        if (ctx.chat[floor]?.is_user) continue;
        if (purpose==='archive' && graph.floorEvidence?.(floor).gap) return stop('gap');
        const event=realtimeEventAt(graph,floor);
        if (pendingSilentTurn(ctx,floor)) return stop('pending');
        if (silentFailureMatches(ctx,buildState.failedSilentJobs.get(chatId+':'+floor),true)
            || (event?.reviewPending && (purpose==='archive' || !event.reviewAttempted)) || event?.partialDelta || event?.incompleteExtraction) return stop('gap');
    }
    // Do not confuse the right to read a committed scope with an idle model.
    // A failed unrelated floor must not hold an otherwise valid scope.
    const held=scoreState.recallJudgeJob || [...jobState.turnTasks].some(t=>t.chatId===chatId);
    return {ready:true,version,branch,canRun:!held && !backgroundSuspended() &&
        !rubyBusy(chatId) && !detectTransAmPresence(ctx,globalThis).busy};
}

// Wait outside a write and outside the caller's own provider lock. Only
// transient dependencies can wake this waiter. A real gap is reported now.
export async function prepareScope(request, {timeoutMs=120000}={}) {
    const epoch=jobState.turnQueueEpoch, signal=jobState.turnController?.signal;
    const deadline=Date.now()+Math.min(120000,Math.max(1,Number(timeoutMs)||120000));
    const stop=reason=>({ready:false,canRun:false,reason});
    if (!request?.chatId || currentChatId()!==request.chatId) return stop('chat');
    try {
        while (epoch===jobState.turnQueueEpoch && !signal?.aborted) {
            const result=scopedReadiness(request);
            if (result.canRun || (!result.ready && !['pending','revision','ingest'].includes(result.reason))) return result;
            if (backgroundSuspended() || archiveState.backfillJob || rubyBusy(request.chatId) ||
                detectTransAmPresence(getContext(),globalThis).busy) return stop('busy');
            if (Date.now()>=deadline) return stop('timeout');
            if (buildState.deferredSilentJobs.size && !scoreState.recallJudgeJob) drainDeferredSilentJobs();
            if (!jobState.turnTasks.size && !storeState.graphWrites.size && !floorState.floorWrite)
                return scopedReadiness(request);
            if (!jobState.wakeTurnWaiters) {
                let resolve;
                const promise = new Promise(r=>{resolve=r;});
                jobState.wakeTurnWaiters={promise,resolve};
            }
            await boundedTurnWait(jobState.wakeTurnWaiters.promise,Math.max(1,deadline-Date.now()),signal);
        }
    } catch (err) {
        return stop(err?.code==='TURN_TIMEOUT'?'timeout':'cancelled');
    }
    return stop('cancelled');
}

// A RUBY review can also start manually, without the TRANS-AM busy signal.
// Reserve only after preflight. No raw prompt, graph or task is exposed.
export function acquireAnalysis(request) {
    if (request?.purpose!=='analysis' || !request.branch || !scopedReadiness(request).canRun) return null;
    const scope={...request};
    const hold={chatId:scope.chatId};
    const current=()=>jobState.externalRead===hold && scopedReadiness(scope).ready;
    const close=()=>{
        if (jobState.externalRead!==hold) return;
        jobState.externalRead=null;
        if (typeof clearTimeout==='function') clearTimeout(hold.timer);
        notifyTurnWaiters();
        drainDeferredSilentJobs();
        profileHooks.drainProfileBacklog();
        scoreHooks.drainDeferredAutoJudge();
    };
    jobState.externalRead=hold;
    hold.timer=setTimeout(close,310000);
    hold.timer?.unref?.();
    return {current,close};
}

export function failedTail(chatId, allowOpeningFailure = false) {
    const ctx = getContext();
    if (!buildState.failedSilentJobs.size || !chatId || chatId !== ctx?.chatId) return false;
    const floor = ctx.chat?.findLastIndex(row => row && !row.is_user && !row.is_system);
    if (allowOpeningFailure && floor === 0 && isCardOpening(ctx.chat[0])) return false;
    return silentFailureMatches(ctx,buildState.failedSilentJobs.get(chatId + ':' + floor),true);
}

export function hasSettledReply(chatId,floor) {
    return Boolean(jobState.lastSettledReply?.chatId === chatId && jobState.lastSettledReply.floor === floor &&
        silentFailureMatches(getContext(),jobState.lastSettledReply,true) && !turnBusy(chatId) && !failedTail(chatId));
}

export async function prepareAnalysis(chatId, { forWriting = false, trace = null } = {}) {
    const epoch = jobState.turnQueueEpoch, signal = jobState.turnController?.signal;
    const deadline = Date.now() + 120000;
    const timeout = () => {
        if (trace) trace.waitTimeout = true;
        return false;
    };
    try {
        if (!await boundedTurnWait(prepareFloors(chatId), 120000, signal)) return false;
        while (turnBusy(chatId)) {
            if (backgroundSuspended()) return false;
            // Legacy presets may already own the summary lock. A deferred
            // extraction is resumed by busy-change, never by holding this lock.
            if (trace?.stopped || archiveState.backfillJob || rubyBusy(chatId) || detectTransAmPresence(getContext(), globalThis).busy ||
                currentChatId() !== chatId || epoch !== jobState.turnQueueEpoch) return false;
            if (Date.now() >= deadline) return timeout();
            if (buildState.deferredSilentJobs.size && !scoreState.recallJudgeJob) drainDeferredSilentJobs();
            if (!turnBusy(chatId)) break;
            if (!jobState.wakeTurnWaiters) {
                let resolve;
                const promise = new Promise(r => { resolve = r; });
                jobState.wakeTurnWaiters = { promise, resolve };
            }
            await boundedTurnWait(jobState.wakeTurnWaiters.promise, Math.max(1, deadline - Date.now()), signal);
        }
        // A failed opening extraction is retryable. It must not prevent
        // the first turn from using the greeting already in the prompt.
        return epoch === jobState.turnQueueEpoch && currentChatId() === chatId && storeState.activeGraphChatId === chatId &&
            !floorState.floorWrite && !browsingOpening(getContext()?.chat) && !failedTail(chatId, forWriting);
    } catch (err) {
        if (err?.code === 'TURN_TIMEOUT') return timeout();
        if (err?.name !== 'AbortError') log('等待本轮建图结束失败', err?.message);
        return false;
    }
}
