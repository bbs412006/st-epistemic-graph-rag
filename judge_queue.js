// Haro runtime · Automatic and manual grades, delivery checks and transactional feedback.
import { archiveState, buildState, floorState, jobState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { logFloorStamp, memoryLogStore, recordMemoryOp, traceApiCall, traceFlow } from './diagnostics.js';
import { analysisRoute, currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { canReadRealtimeReply } from './turn_source.js';
import { extractQueryFloorText } from './story_filter.js';
import { judgePrefix } from './turn_identity.js';
import { beginManualJob, finishManualJob, backgroundSuspended, boundedTurnWait, createLinkedAbort, judgeDeferred, notifyTurnWaiters, rubyBusy } from './turn_lifecycle.js';
import { drainDeferredSilentJobs, inheritPaused } from './task_recovery.js';
import { getContext } from '../../../extensions.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { analysisProvider, evaluateRecall } from './judge_tasks.js';
import { generateSummary } from './provider_api.js';
import { enqueueGraphWrite, commitStagedGraph, persistCurrentGraph } from './graph_commit.js';
import { graph } from './runtime_session.js';
import { probeRetroMissedCandidates, shouldTriggerSmartAutoJudge } from './epistemic_feedback.js';

export function judgeModelLabel(cfg = {}) {
    const mode = cfg?.mode || 'tavern';
    if (mode === 'openai-compatible') return cfg.model || '自定义副 API';
    if (mode === 'profile') return '酒馆连接档';
    return '酒馆主模型';
}

function sharesGraphOrigin(s = getSettings()) {
    if (!s?.analysisApi?.mode || s.analysisApi.mode === 'inherit') return true;
    const a = s.analysisApi;
    const b = s.summaryApi || {};
    if (a.mode !== b.mode) return false;
    if (a.mode === 'profile') return Boolean(a.profileId && a.profileId === b.profileId);
    if (a.mode === 'openai-compatible') {
        return String(a.baseUrl || '').trim().toLowerCase() === String(b.baseUrl || '').trim().toLowerCase();
    }
    return true;
}

export function stopRecallJudgeJob() {
    let stopped = false;
    if (scoreState.recallJudgeJob) {
        scoreState.recallJudgeJob.stop = true;
        try { scoreState.recallJudgeJob.controller?.abort(); } catch { /* ignore */ }
        stopped = true;
    }
    if (scoreState.autoJudgeActive) {
        scoreState.autoJudgeActive.stop = true;
        try { scoreState.autoJudgeActive.controller?.abort(); } catch { /* ignore */ }
        stopped = true;
    }
    if (stopped) refreshMemoryPanel();
    return stopped;
}

export function isRecallEntryAlreadyRated(entry) {
    if (!entry || entry.kind !== 'recall') return false;
    if (typeof memoryLogStore?.isRecallEntryRated === 'function') {
        return memoryLogStore.isRecallEntryRated(entry);
    }
    return entry.aiEval?.status === 'done';
}

export function rememberSettledRecallLog(logId) {
    if (!logId) return;
    scoreState.settledRecallLogIds.add(logId);
    if (scoreState.settledRecallLogIds.size > 200) {
        const first = scoreState.settledRecallLogIds.values().next().value;
        if (first) scoreState.settledRecallLogIds.delete(first);
    }
}
function releaseJudgeTicket(chatId,logId) {
    scoreState.judgeTickets.delete(logId);
    memoryLogStore?.releaseJudge?.(chatId,logId);
}
function currentJudgeProse(ctx, entry, settings = getSettings()) {
    const row = ctx?.chat?.[entry?.floor];
    if (!entry?.replyStamp || ctx?.chatId !== entry.chatId || !canReadRealtimeReply(row, true)) return '';
    const prose = extractQueryFloorText(row, currentStoryFilter(settings), entry.floor).text.trim();
    const ticket=scoreState.judgeTickets.get(entry.id);
    if (ticket && (ticket.chatId!==ctx.chatId || ticket.prefix!==judgePrefix(ctx,entry.floor))) return '';
    return memoryLogStore.matchesJudgeReply(entry, ctx.chat, logFloorStamp, prose, !!ticket) ? prose : '';
}

function resolveLiveReplyProseForLog(ctx, entry, settings = getSettings()) {
    // Manual replay may use the original snapshot even after switching swipes.
    return currentJudgeProse(ctx, entry, settings) || String(entry?.replyFull || entry?.replyExcerpt || '').trim();
}

function markAutoJudge(chatId, logId, code, issue = false) {
    if (!memoryLogStore?.setAutoJudgeStatus?.(chatId,logId,code)) return;
    const entry = memoryLogStore.getEntry(chatId,logId);
    traceFlow(code,entry.floor,{},issue,chatId);
    if (chatId === currentChatId()) refreshMemoryPanel();
}

function cancelJudgeWake() {
    if (scoreState.judgeWakeTimer != null && typeof clearTimeout === 'function') clearTimeout(scoreState.judgeWakeTimer);
    scoreState.judgeWakeTimer = null;
}

export function clearDeferredAutoJudge() {
    cancelJudgeWake();
    try { scoreState.autoJudgeController?.abort(); } catch { /* ignore */ }
    scoreState.autoJudgeController = typeof AbortController === 'function' ? new AbortController() : null;
    if (scoreState.autoJudgeActive) {
        scoreState.autoJudgeActive.stop = true;
        try { scoreState.autoJudgeActive.controller?.abort(); } catch { /* ignore */ }
    }
    scoreState.autoJudgeCooldownUntil = 0;
    scoreState.autoJudgeRetryCounts.clear();
    for (const [id,t] of scoreState.judgeTickets) releaseJudgeTicket(t.chatId,id);
    for (const queue of [scoreState.deferredAutoJudgeLogs,scoreState.queuedAutoJudgeLogs]) {
        for (const {chatId,logId} of queue.values()) markAutoJudge(chatId,logId,'judgeInterrupted');
        queue.clear();
    }
    scoreState.lastAutoJudgeNote = '';
    notifyTurnWaiters();
}

// A host can drop a busy-change event. Recheck locally, never resend a
// provider request. A hidden/paused client is woken by resumeRecovery.
function scheduleJudgeWake(delayMs = 1000) {
    if (!scoreState.deferredAutoJudgeLogs.size || typeof setTimeout !== 'function') return;
    if (backgroundSuspended() || jobState.linkedStages.size) return;
    const now = Date.now();
    let effectiveDelay = Math.max(100, Number(delayMs) || 1000);
    if (scoreState.autoJudgeCooldownUntil > now) {
        effectiveDelay = Math.max(effectiveDelay, Math.min(60000, scoreState.autoJudgeCooldownUntil - now + 80));
    } else if (inheritPaused(getSettings()) && buildState.connectionHold?.until > now) {
        effectiveDelay = Math.max(effectiveDelay, Math.min(60000, buildState.connectionHold.until - now + 80));
    }
    if (scoreState.judgeWakeTimer != null) return;
    scoreState.judgeWakeTimer = setTimeout(() => {
        scoreState.judgeWakeTimer = null;
        if (!scoreState.deferredAutoJudgeLogs.size || backgroundSuspended()) return;
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }, effectiveDelay);
    scoreState.judgeWakeTimer?.unref?.();
}

function queueDeferredAutoJudge(chatId, logId, code = 'judgeBusy', delayMs = 1000) {
    if (!chatId || !logId) return;
    const key = `${chatId}:${logId}`;
    scoreState.deferredAutoJudgeLogs.set(key, { chatId, logId });
    if (scoreState.deferredAutoJudgeLogs.size > 12) {
        const [oldest, item] = scoreState.deferredAutoJudgeLogs.entries().next().value;
        scoreState.deferredAutoJudgeLogs.delete(oldest);
        scoreState.autoJudgeRetryCounts.delete(oldest);
        markAutoJudge(item.chatId, item.logId, 'judgeDropped', true);
        releaseJudgeTicket(item.chatId,item.logId);
    }
    const reason = code === 'judgeLinked' ? '等待归档或写作分析'
        : code === 'judgePaused' ? '后台暂缓'
        : code === 'judgeRetryWait' ? '接口限流冷却中'
        : '其他任务运行中';
    scoreState.lastAutoJudgeNote = `${reason}，已排队等待空闲后自动 AI 评分（队列 ${scoreState.deferredAutoJudgeLogs.size} 条）…`;
    markAutoJudge(chatId, logId, code);
    scheduleJudgeWake(delayMs);
}

export function drainDeferredAutoJudge() {
    if (!scoreState.deferredAutoJudgeLogs.size) return;
    const s = getSettings();
    if (!s.enabled || !s.autoJudgeRecall) {
        clearDeferredAutoJudge();
        return;
    }
    const ctx = getContext();
    const cid = currentChatId();
    const now = Date.now();
    if (scoreState.autoJudgeCooldownUntil > now) {
        scheduleJudgeWake(scoreState.autoJudgeCooldownUntil - now + 80);
        return;
    }
    if (inheritPaused(s) && buildState.connectionHold?.until > now) {
        scheduleJudgeWake(buildState.connectionHold.until - now + 80);
        return;
    }
    if (!cid || judgeDeferred(cid) || archiveState.backfillJob || scoreState.recallJudgeJob || scoreState.autoJudgeActive || rubyBusy(cid) || detectTransAmPresence(ctx, globalThis).busy) {
        scheduleJudgeWake();
        return;
    }
    // Hand the whole batch to the independent single-concurrency worker.
    cancelJudgeWake();
    const pending = [...scoreState.deferredAutoJudgeLogs.values()];
    scoreState.deferredAutoJudgeLogs.clear();
    scoreState.lastAutoJudgeNote = '';
    for (const item of pending) {
        if (item.chatId === cid) enqueueAutoRecallJudge(cid, item.logId);
    }
}

export function sweepUnratedRecentRecalls(chatId = currentChatId()) {
    const cid = String(chatId || '').trim();
    if (!cid || cid !== currentChatId() || cid !== storeState.activeGraphChatId || !memoryLogStore) return 0;
    const s = getSettings();
    if (!s.enabled || s.autoJudgeRecall !== true || backgroundSuspended() || judgeDeferred(cid)) return 0;
    if (archiveState.backfillJob || scoreState.recallJudgeJob || scoreState.autoJudgeActive) return 0;
    if (analysisProvider(s).config.mode === 'tavern' || inheritPaused(s)) return 0;
    const ctx = getContext();
    if (!ctx || detectTransAmPresence(ctx, globalThis).busy || rubyBusy(cid)) return 0;
    const logs = memoryLogStore.getLogs(cid);
    const route = analysisRoute(s);
    if (!route) return 0;
    let queued = 0;
    for (const entry of logs) {
        if (queued >= 3) break;
        if (!entry || entry.kind !== 'recall' || entry.recallSkipped || !entry.replyStamp) continue;
        if (isRecallEntryAlreadyRated(entry) || entry.aiEval || entry.autoJudgeStatus) continue;
        const key = `${cid}:${entry.id}`;
        if (scoreState.queuedAutoJudgeLogs.has(key) || scoreState.deferredAutoJudgeLogs.has(key)) continue;
        if (!currentJudgeProse(ctx, entry, s)) continue;
        memoryLogStore.retainJudge?.(cid, entry.id);
        if (!scoreState.judgeTickets.has(entry.id)) {
            scoreState.judgeTickets.set(entry.id, { chatId: cid, route, prefix: judgePrefix(ctx, entry.floor) });
        }
        enqueueAutoRecallJudge(cid, entry.id);
        queued++;
    }
    return queued;
}

export async function runRecallJudgeSingle(chatId, logId, { signal = null, isAuto = false, ownedJob = null, force = false } = {}) {
    if (!memoryLogStore || typeof evaluateRecall !== 'function') {
        throw Error('当前环境未加载召回裁判模块');
    }
    const cid = String(chatId || currentChatId() || '').trim();
    if (!cid || !logId) throw Error('缺少有效的聊天或日志条目');
    const entry = memoryLogStore.getEntry(cid, logId);
    if (!entry || entry.kind !== 'recall') throw Error('未找到对应的召回日志条目');
    const ctx = getContext();
    const otherManualRunning = Boolean(scoreState.recallJudgeJob && (!ownedJob || scoreState.recallJudgeJob !== ownedJob));
    if (isAuto && (archiveState.backfillJob || otherManualRunning || detectTransAmPresence(ctx, globalThis).busy || currentChatId() !== cid)) {
        if (currentChatId() === cid) queueDeferredAutoJudge(cid, logId);
        return null;
    }
    const liveSettings = getSettings();
    const {kind, config:cfg} = analysisProvider(liveSettings);
    const expectedRoute = isAuto ? scoreState.judgeTickets.get(logId)?.route : ownedJob ? ownedJob.route : analysisRoute(liveSettings);
    if (!expectedRoute || expectedRoute!==analysisRoute()) {
        markAutoJudge(cid,logId,'judgeRoute',true);
        return null;
    }
    const modelLbl = judgeModelLabel(cfg);
    const liveReplyText = isAuto ? currentJudgeProse(ctx, entry, liveSettings)
        : resolveLiveReplyProseForLog(ctx, entry, liveSettings);
    if (isAuto && !liveReplyText) {
        markAutoJudge(cid, logId, entry.replyStamp ? 'judgeStale' : 'judgeNoBody', true);
        return null;
    }
    if (liveReplyText && (!entry.replyExcerpt || liveReplyText.length > entry.replyExcerpt.length)) {
        memoryLogStore.attachReply(cid, logId, liveReplyText);
    }
    let effectiveEntry = entry;
    let retroCandidates = [];
    if (cid === storeState.activeGraphChatId && !entry.traceReduced && graph?.knowledgeEdges?.size && typeof probeRetroMissedCandidates === 'function') {
        try {
            retroCandidates = probeRetroMissedCandidates(graph, entry, liveReplyText, { maxResults: 5 });
            if (retroCandidates.length) {
                const updated = memoryLogStore.attachRetroCandidates?.(cid, logId, retroCandidates);
                if (updated) effectiveEntry = updated;
                else effectiveEntry = { ...entry, runnerUpCandidates: [...(entry.runnerUpCandidates || []), ...retroCandidates] };
            }
        } catch (probeErr) {
            log('回复后深层漏召回回扫异常（忽略继续评分）:', probeErr?.message || probeErr);
        }
    }
    if (isAuto && !force && liveSettings.autoJudgeMode === 'smart' && typeof shouldTriggerSmartAutoJudge === 'function') {
        const recallLogs = memoryLogStore.getLogs(cid).filter(e => e.kind === 'recall' && !e.recallSkipped);
        const ratedCount = recallLogs.filter(e => isRecallEntryAlreadyRated(e)).length;
        let turnsSinceLastRated = 0;
        for (const r of recallLogs) {
            if (r.id === logId) continue;
            if (isRecallEntryAlreadyRated(r)) break;
            turnsSinceLastRated++;
        }
        const triage = shouldTriggerSmartAutoJudge(effectiveEntry, liveReplyText, {
            turnsSinceLastRated,
            retroCandidates,
            ratedCount
        });
        if (!triage.shouldJudge) {
            markAutoJudge(cid, logId, 'judgeSmartSkip');
            return { smartSkipped: true, reason: triage.reason };
        }
    }
    if (isAuto) traceFlow('judge',effectiveEntry.floor);
    memoryLogStore.saveAiEval(cid, logId, { status: 'pending', model: modelLbl });
    refreshMemoryPanel();
    let timedOut = false;
    try {
        const parsed=await traceApiCall('召回评分',ctx,diagnostics=>evaluateRecall({
            entry:effectiveEntry,replyText:liveReplyText,config:cfg,kind,model:modelLbl,signal,diagnostics,
            chatId:cid,cache:scoreState.judgeLruCache,forceRefresh:Boolean(force),
            customSystemRules:liveSettings?.customPrompts?.recallJudge || '',
            send:async (config,opts)=>{
                const call = createLinkedAbort(opts?.signal || signal);
                try {
                    return await boundedTurnWait(
                        generateSummary(config, { ...opts, signal: call.signal }, ctx),
                        120000,
                        opts?.signal || signal,
                        () => { timedOut = true; call.abort(); }
                    );
                } finally {
                    call.cleanup();
                }
            }
        }),effectiveEntry.floor);
        if (expectedRoute!==analysisRoute()) {
            memoryLogStore.saveAiEval(cid,logId,null);
            markAutoJudge(cid,logId,'judgeRoute',true);
            return null;
        }
        if (signal?.aborted || (isAuto && !currentJudgeProse(getContext(),effectiveEntry))) {
            memoryLogStore.saveAiEval(cid,logId,null);
            if (isAuto) markAutoJudge(cid, logId, signal?.aborted ? 'judgeInterrupted' : 'judgeStale', true);
            return null;
        }
        scoreState.autoJudgeRetryCounts.delete(`${cid}:${logId}`);
        const saved = memoryLogStore.saveAiEval(cid, logId, parsed);
        if (saved && getSettings().autoApplyJudgeFeedback !== false) {
            try {
                await applyFeedbackFromRecallEntry(cid, saved, { source: 'ai_judge', previous:effectiveEntry, signal });
            } catch (fbErr) {
                log('自动应用 AI 裁判闭环反哺失败:', fbErr?.message || fbErr);
            }
        }
        scoreState.lastAutoJudgeNote = '';
        refreshMemoryPanel();
        return saved;
    } catch (err) {
        const timeout = timedOut || err?.code === 'TURN_TIMEOUT' || err?.code === 'TIMEOUT' || err?.name === 'TimeoutError';
        if (!timeout && (signal?.aborted || err?.name === 'AbortError')) {
            memoryLogStore.saveAiEval(cid, logId, entry.aiEval?.status === 'done' ? entry.aiEval : null);
            if (isAuto) markAutoJudge(cid,logId,'judgeInterrupted');
            refreshMemoryPanel();
            return null;
        }
        const status = Number(err?.status);
        const retryKey = `${cid}:${logId}`;
        const retries = scoreState.autoJudgeRetryCounts.get(retryKey) || 0;
        const transientRetryable = isAuto && !timeout && (status === 429 || status === 502 || status === 503 || status === 504) && retries < 2;
        if (transientRetryable) {
            scoreState.autoJudgeRetryCounts.set(retryKey, retries + 1);
            const delay = Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0
                ? Math.min(60000, Math.max(1000, err.retryAfterMs))
                : (retries === 0 ? 5000 : 15000);
            scoreState.autoJudgeCooldownUntil = Date.now() + delay;
            memoryLogStore.saveAiEval(cid, logId, null);
            queueDeferredAutoJudge(cid, logId, 'judgeRetryWait', delay);
            refreshMemoryPanel();
            return { retryDeferred: true };
        }
        const reason = timeout ? '评分请求超时，结果未知，请核实后重试' : err?.message || String(err);
        memoryLogStore.saveAiEval(cid, logId, {
            status: 'error',
            error: reason,
            model: modelLbl
        });
        if (timeout) traceFlow('judgeTimeout',entry.floor,{},true,cid);
        if (isAuto && currentChatId() === cid) {
            scoreState.lastAutoJudgeNote = `自动 AI 评分失败：${reason}`;
        }
        refreshMemoryPanel();
        if (!isAuto) throw err;
        log('后台自动召回评分失败:', err?.message || err);
        return null;
    }
}

export function enqueueAutoRecallJudge(chatId, logId) {
    if (!chatId || !logId) return;
    const key = chatId + ':' + logId;
    if (scoreState.queuedAutoJudgeLogs.has(key) || scoreState.recallJudgeJob?.currentLogId === logId || scoreState.autoJudgeActive?.currentLogId === logId) return;
    const entry = memoryLogStore?.getEntry?.(chatId, logId);
    if (!entry || entry.recallSkipped || isRecallEntryAlreadyRated(entry)) { releaseJudgeTicket(chatId,logId); return; }
    if (!entry.replyStamp) {
        markAutoJudge(chatId,logId,'judgeNoBody',true);
        return;
    }
    if (judgeDeferred(chatId)) {
        queueDeferredAutoJudge(chatId,logId,backgroundSuspended() ? 'judgePaused' : 'judgeLinked');
        return;
    }
    const now = Date.now();
    if (scoreState.autoJudgeCooldownUntil > now) {
        queueDeferredAutoJudge(chatId, logId, 'judgeRetryWait', scoreState.autoJudgeCooldownUntil - now + 80);
        return;
    }
    const ticket = {chatId,logId};
    const epoch = jobState.turnQueueEpoch;
    const workerSignal = scoreState.autoJudgeController?.signal;
    scoreState.queuedAutoJudgeLogs.set(key,ticket);
    markAutoJudge(chatId, logId, 'judgeQueued');

    const runStep = async () => {
        if (scoreState.queuedAutoJudgeLogs.get(key) !== ticket) return;
        const releaseQueued = () => {
            if (scoreState.queuedAutoJudgeLogs.get(key) === ticket) {
                scoreState.queuedAutoJudgeLogs.delete(key);
            }
        };
        try {
            if (workerSignal?.aborted || jobState.turnQueueEpoch !== epoch) {
                markAutoJudge(chatId, logId, 'judgeInterrupted');
                return;
            }
            if (judgeDeferred(chatId)) {
                queueDeferredAutoJudge(chatId,logId,backgroundSuspended() ? 'judgePaused' : 'judgeLinked');
                return;
            }
            const s = getSettings();
            if (!s.enabled || !s.autoJudgeRecall) {
                scoreState.lastAutoJudgeNote = '';
                markAutoJudge(chatId, logId, 'judgeInterrupted');
                return;
            }
            // Route-aware concurrency gate:
            // - If analysis shares the same provider/host as graph extraction, wait for
            //   the active dispatch batch so same-host concurrency stays <= 1.
            // - If analysis uses an independent provider, wait only for active graph
            //   extraction (priority 0) so graph gets first turn, then run in parallel
            //   with profiles / chapter / vector jobs.
            const hasPendingGraph = Boolean(
                jobState.dispatchBatch?.queue?.some(item => item.priority === 0) ||
                buildState.silentExtractJobs.size > 0
            );
            const hasSameOriginWork = sharesGraphOrigin(s) && Boolean(
                hasPendingGraph || jobState.dispatchBatch || jobState.turnTasks.size > 0
            );
            if (hasPendingGraph || hasSameOriginWork) {
                const targetChain = hasSameOriginWork
                    ? (jobState.dispatchChain || Promise.resolve())
                    : (jobState.graphChain || Promise.resolve());
                await new Promise(resolve => {
                    if (workerSignal?.aborted) { resolve(); return; }
                    const done = () => {
                        workerSignal?.removeEventListener?.('abort', done);
                        resolve();
                    };
                    workerSignal?.addEventListener?.('abort', done, { once: true });
                    Promise.resolve(targetChain).then(done, done);
                });
                if (scoreState.queuedAutoJudgeLogs.get(key) !== ticket) return;
                if (workerSignal?.aborted || jobState.turnQueueEpoch !== epoch) {
                    markAutoJudge(chatId, logId, 'judgeInterrupted');
                    return;
                }
                if (judgeDeferred(chatId)) {
                    queueDeferredAutoJudge(chatId, logId, backgroundSuspended() ? 'judgePaused' : 'judgeLinked');
                    return;
                }
            }
            const liveSettings = getSettings();
            if (!liveSettings.enabled || !liveSettings.autoJudgeRecall) {
                scoreState.lastAutoJudgeNote = '';
                markAutoJudge(chatId, logId, 'judgeInterrupted');
                return;
            }
            if (analysisProvider(liveSettings).config.mode === 'tavern') {
                scoreState.lastAutoJudgeNote = '当前使用酒馆主模型，仅支持手动评分。自动评分请在「建档、纪要与分析接口」选择副模型。';
                markAutoJudge(chatId, logId, 'judgeMain', true);
                return;
            }
            if (inheritPaused(liveSettings)) {
                const until = buildState.connectionHold?.until;
                if (Number.isFinite(until) && until > Date.now()) {
                    queueDeferredAutoJudge(chatId, logId, 'judgeRetryWait', until - Date.now() + 80);
                    return;
                }
                scoreState.lastAutoJudgeNote = '复用的「建图与纪要主接口」暂不可用，已跳过自动评分。';
                markAutoJudge(chatId, logId, 'judgeHeld', true);
                return;
            }
            const ctx = getContext();
            if (currentChatId() !== chatId || storeState.activeGraphChatId !== chatId) return;
            const existing = memoryLogStore?.getEntry?.(chatId, logId);
            // The judge uses the pre-generation recall snapshot and the selected
            // reply, not newly extracted facts. A graph failure cannot veto it.
            if (!existing || existing.kind !== 'recall' || existing.recallSkipped || isRecallEntryAlreadyRated(existing)) return;
            const taBusy = detectTransAmPresence(ctx, globalThis).busy || rubyBusy(chatId);
            if (archiveState.backfillJob || scoreState.recallJudgeJob || taBusy) {
                queueDeferredAutoJudge(chatId, logId, taBusy ? 'judgeLinked' : 'judgeBusy');
                return;
            }
            scoreState.deferredAutoJudgeLogs.delete(key);
            scoreState.lastAutoJudgeNote = '';
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const abortOnReset = () => controller?.abort();
            workerSignal?.addEventListener?.('abort', abortOnReset, { once: true });
            const job = scoreState.autoJudgeActive = { chatId, stop: false, controller, total: 1, done: 0, currentLogId: logId, progress: '正在后台 AI 评分…', isAuto: true };
            releaseQueued();
            refreshMemoryPanel();
            try {
                const judged = await runRecallJudgeSingle(chatId, logId, { signal: controller?.signal, isAuto: true, ownedJob: job });
                if (judged?.retryDeferred || judged?.smartSkipped) return;
                if (currentChatId()===chatId && (judged || memoryLogStore.getEntry(chatId,logId)?.aiEval?.status === 'error')) {
                    traceFlow(judged?'rated':'judgeFailed',existing.floor,{},!judged);
                }
            } finally {
                workerSignal?.removeEventListener?.('abort', abortOnReset);
                if (scoreState.autoJudgeActive === job) {
                    scoreState.autoJudgeActive = null;
                    notifyTurnWaiters();
                }
                refreshMemoryPanel();
                drainDeferredAutoJudge();
            }
        } finally {
            releaseQueued();
            notifyTurnWaiters();
        }
    };

    const nextJudge = scoreState.autoJudgeChain.then(runStep, runStep).catch((err) => {
        log('自动召回评分队列异常:', err?.message || err);
        markAutoJudge(chatId,logId,'judgeInterrupted',true);
        if (currentChatId() !== chatId) return;
        scoreState.lastAutoJudgeNote = `自动 AI 评分队列异常：${err?.message || String(err)}`;
        refreshMemoryPanel();
    }).finally(() => {
        if (scoreState.queuedAutoJudgeLogs.get(key) === ticket) scoreState.queuedAutoJudgeLogs.delete(key);
        notifyTurnWaiters();
        if (!scoreState.deferredAutoJudgeLogs.has(key) && !scoreState.queuedAutoJudgeLogs.has(key) && scoreState.autoJudgeActive?.currentLogId !== logId) {
            releaseJudgeTicket(chatId, logId);
        }
    });
    scoreState.autoJudgeChain = nextJudge;
    jobState.silentExtractChain = Promise.all([jobState.dispatchChain || Promise.resolve(), nextJudge]).then(() => {});
}

export async function waitBeforeManualJudge() {
    const id = currentChatId(), route = analysisRoute();
    if (jobState.turnTasks.size || scoreState.autoJudgeActive || scoreState.queuedAutoJudgeLogs.size) {
        await boundedTurnWait(
            Promise.all([jobState.dispatchChain || Promise.resolve(), scoreState.autoJudgeChain]),
            120000,
            jobState.turnController?.signal
        );
    }
    if (id !== currentChatId() || jobState.turnTasks.size || archiveState.backfillJob || scoreState.recallJudgeJob || scoreState.autoJudgeActive ||
        rubyBusy(id) || detectTransAmPresence(getContext(),globalThis).busy) throw Error('请等待本轮建图和分析结束');
    if (!route || route!==analysisRoute()) throw Error('无法核验原分析连接，请确认连接后重新评分');
    return route;
}

export async function runRecallJudgeBatch({ limit = 10 } = {}) {
    if (archiveState.backfillJob) throw Error('记忆回填任务运行中，请稍后再评分');
    if (scoreState.recallJudgeJob) throw Error('已有召回评分任务正在运行');
    const route = await waitBeforeManualJudge();
    const cid = currentChatId();
    if (!cid || !memoryLogStore) throw Error('请先打开聊天');
    if (detectTransAmPresence(getContext(), globalThis).busy) throw Error('三红大总结正在运行，请稍后再评分');
    const logs = memoryLogStore.getLogs(cid);
    const maxItems = Math.max(1, Math.min(30, Number(limit) || 10));
    const targets = logs.filter(e => e.kind === 'recall' && !e.recallSkipped && !isRecallEntryAlreadyRated(e)).slice(0, maxItems);
    if (!targets.length) return { total: 0, succeeded: 0, failed: 0, aborted: false };

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const job = beginManualJob('judge',{
        chatId: cid,
        stop: false,
        controller,
        total: targets.length,
        done: 0,
        route, currentLogId: '',
        progress: `准备 AI 评分 0/${targets.length}…`,
        isAuto: false
    });
    let succeeded = 0;
    let failed = 0;
    try {
        refreshMemoryPanel();
        for (let i = 0; i < targets.length; i++) {
            if (job.stop || scoreState.recallJudgeJob !== job || currentChatId() !== cid) break;
            const target = targets[i];
            job.currentLogId = target.id;
            job.progress = `正在 AI 评分 ${i + 1}/${targets.length}（#${target.floor ?? '?'}楼）…`;
            refreshMemoryPanel();
            try {
                const res = await runRecallJudgeSingle(cid, target.id, { signal: controller?.signal, isAuto: false, ownedJob: job, force: true });
                if (res?.aiEval?.status === 'done') succeeded++;
            } catch {
                failed++;
            }
            job.done = i + 1;
            refreshMemoryPanel();
        }
        return { total: targets.length, succeeded, failed, aborted: Boolean(job.stop) };
    } finally {
        finishManualJob(job);
        drainDeferredSilentJobs();
        refreshMemoryPanel();
        drainDeferredAutoJudge();
    }
}

export async function applyFeedbackFromRecallEntry(chatId, entry, { source = 'ai_judge', previous = entry, signal } = {}) {
    const unchanged = { changed:false, triggersAdded:0, noiseUpdated:0, hitsReset:0 };
    if (!chatId || entry?.chatId !== chatId || entry.aiEval?.status !== 'done' ||
        !entry.branch || !entry.replyStamp || entry.deliveryStatus !== 'sent' || entry.traceReduced) return unchanged;
    const chat = getContext()?.chat;
    const current = () => {
        if (signal?.aborted || archiveState.backfillJob || currentChatId() !== chatId || storeState.activeGraphChatId !== chatId ||
            chat !== getContext()?.chat || (source === 'ai_judge' && getSettings().autoApplyJudgeFeedback === false)) return null;
        const live = memoryLogStore.getEntry(chatId, entry.id);
        return live?.aiEval?.status === 'done' && live.aiEval.evaluatedAt === entry.aiEval.evaluatedAt &&
            live.branch === entry.branch && live.replyStamp === entry.replyStamp &&
            currentJudgeProse(getContext(),live) ? live : null;
    };

    // Read the applied verdict inside the same queue as the graph write.
    // Two clicks must never compute a delta from the same stale snapshot.
    const result = await enqueueGraphWrite(chatId, async () => {
        const live = current();
        if (!live) return unchanged;
        const stateKey = JSON.stringify([entry.id, entry.branch, entry.replyStamp]);
        const version=graph.graphVersion;
        const proposal=graph.stageJudgeFeedback(stateKey,live,memoryLogStore.feedbackTargets(live,graph),
            !graph.judgeFeedback.has(stateKey) && memoryLogStore.hasFeedbackOp(previous));
        if (!proposal) return unchanged;
        const {staged,result:res}=proposal;
        const anyChanged=res.changed;
        const data = staged.serialize({binaryEmbeddings:true});
        if (floorState.lastChatFloorStamps.length) data._floorStamps = floorState.lastChatFloorStamps.map(k => k.split('#', 1)[0]);
        if (!await commitStagedGraph(chatId,data,{version,valid:current,targetGraph:staged})) return unchanged;
        graph.judgeFeedback = staged.judgeFeedback;
        graph.learnedAliases = staged.learnedAliases;
        graph.graphVersion=staged.graphVersion;
        if (anyChanged) {
            graph.knowledgeEdges = staged.knowledgeEdges;
            graph._episodeCache.clear();
            const parts = [];
            if (res.hitsBoosted > 0) parts.push(`命中强化 ${res.hitsBoosted}`);
            if (res.triggersAdded > 0) parts.push(`学习触发词 +${res.triggersAdded}`);
            if (res.avoidAdded > 0) parts.push(`避雷词 +${res.avoidAdded}`);
            if (res.noiseUpdated > 0) parts.push(`噪声降权 ${res.noiseUpdated}`);
            if (res.staleUpdated > 0) parts.push(`过时降沉 ${res.staleUpdated}`);
            if (res.leaksFlagged > 0) parts.push(`越界隔离 ${res.leaksFlagged}`);
            if (res.aliasesAdded > 0) parts.push(`学习代称 +${res.aliasesAdded}`);
            if (res.hitsReset > 0) parts.push(`命中/撤回恢复 ${res.hitsReset}`);
            const replyProse = currentJudgeProse(getContext(), live);
            const missDiag = typeof graph.diagnoseMissedRecall === 'function'
                ? graph.diagnoseMissedRecall(live, replyProse)
                : { retrievalMisses: [], extractionMisses: [] };
            if (missDiag.retrievalMisses.length > 0 || missDiag.extractionMisses.length > 0) {
                res.missDiagnosis = missDiag;
                if (missDiag.extractionMisses.length > 0) parts.push(`建图/归属疑漏 ${missDiag.extractionMisses.length}`);
            }
            recordMemoryOp(chatId, {
                opType: 'judge_feedback',
                floor: Number.isInteger(entry.floor) ? entry.floor : null,
                title: source === 'manual' ? '手动写回召回闭环' : '召回裁判自动反哺',
                summary: parts.join(' · ') || '已更新角色私有触发词与反馈权重',
                stats: { ...res, source, logId: entry.id }
            });
            const entryFloor = Number.isInteger(entry.floor) ? entry.floor : 0;
            let selfHealChanged = false;
            const healParts = [];
            const healStats = { logId: entry.id };
            if (Array.isArray(res.flaggedLeaks) && res.flaggedLeaks.length && typeof graph.reviewFlaggedLeaks === 'function') {
                const reviewRes = graph.reviewFlaggedLeaks(res.flaggedLeaks, {
                    chat: getContext()?.chat,
                    storyFilter: currentStoryFilter()
                });
                res.leakReview = reviewRes;
                if (reviewRes?.changed) {
                    selfHealChanged = true;
                    Object.assign(healStats, {
                        reviewed: reviewRes.reviewed,
                        verified: reviewRes.verified,
                        manualProtected: reviewRes.manualProtected,
                        quarantined: reviewRes.quarantined,
                        revoked: reviewRes.revoked,
                        cascaded: reviewRes.cascaded
                    });
                    if (reviewRes.verified > 0) healParts.push(`原文核验恢复 ${reviewRes.verified}`);
                    if (reviewRes.manualProtected > 0) healParts.push(`人工修改受保护 ${reviewRes.manualProtected}`);
                    if (reviewRes.quarantined > 0) healParts.push(`证据不足继续隔离 ${reviewRes.quarantined}`);
                    if (reviewRes.revoked > 0) {
                        healParts.push(`确认越界自动撤销 ${reviewRes.revoked}${reviewRes.cascaded > 0 ? `（联动修正 ${reviewRes.cascaded} 条衍生记忆）` : ''}`);
                    }
                }
            }
            if (Array.isArray(res.flaggedStale) && res.flaggedStale.length && typeof graph.autoHealStaleMemories === 'function') {
                const staleRes = graph.autoHealStaleMemories(res.flaggedStale, { flagFloor: entryFloor, logId: entry.id });
                res.staleHeal = staleRes;
                if (staleRes?.changed) {
                    selfHealChanged = true;
                    healStats.staleLinked = staleRes.linked;
                    healParts.push(`过时记忆关联替代 ${staleRes.linked}`);
                }
            }
            if (Array.isArray(res.flaggedNoise) && res.flaggedNoise.length && typeof graph.autoHealNoiseDuplicates === 'function') {
                const noiseRes = graph.autoHealNoiseDuplicates(res.flaggedNoise, { flagFloor: entryFloor, logId: entry.id });
                res.noiseHeal = noiseRes;
                if (noiseRes?.changed) {
                    selfHealChanged = true;
                    healStats.noiseMerged = noiseRes.merged;
                    healParts.push(`冗余重复自动合并 ${noiseRes.merged}`);
                }
            }
            if (selfHealChanged) {
                await persistCurrentGraph(chatId);
                recordMemoryOp(chatId, {
                    opType: 'leak_review',
                    floor: Number.isInteger(entry.floor) ? entry.floor : null,
                    title: '记忆自动复核与自愈',
                    summary: healParts.join(' · ') || '已完成自动复核与自愈处理',
                    stats: healStats
                });
            }
            uiHooks.updateStatus();
        }
        return res;
    });
    return result || unchanged;
}
