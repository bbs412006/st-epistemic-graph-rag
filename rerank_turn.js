// Haro runtime · One optional precision pass per writing turn, never a background job.
import { formatSeconds, getSettings, currentChatId, normalizeRerankTimeoutMs, rerankRoute } from './runtime_config.js';
import { archiveState, promptState, storeState } from './runtime_state.js';
import { apiDiagnosticLines, nowMs, recordMemoryOp, silentFailureReason, traceFlow } from './diagnostics.js';
import { rerankProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary, rerankDocuments, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { rerankCandidatesWithLlm } from './recall_reranker.js';
import { inheritPaused } from './task_recovery.js';

// Keep the generation's lifetime separate from the optional scorer. A timeout
// drops the scorer only. A host stop cancels all waiters, even on a stuck API.
export function createRerankTurn({ chatId, epoch, floor = null, settings, context, background, isCurrent, maxPromptChars }) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    promptState.activeRerankController = controller;
    const signal = controller?.signal;
    const active = () => !signal?.aborted && epoch === promptState.generationEpoch &&
        getSettings().enabled && currentChatId() === chatId && storeState.activeGraphChatId === chatId;
    const release = () => {
        if (promptState.activeRerankController === controller) promptState.activeRerankController = null;
    };
    const off = reason => ({ signal, active, release, callback: null, note: () => reason });
    if (settings.llmRerank !== true) return off('');
    if (background || archiveState.backfillJob) return off('后台任务进行中，跳过精排');
    const { kind, config, dedicated } = rerankProvider(settings);
    if (!dedicated && inheritPaused(settings)) return off('复用的「建图与纪要主接口」暂不可用，跳过精排');
    const route = rerankRoute(settings);
    if (!route || (config?.mode || 'tavern') === 'tavern' || !controller || !promptState.rerankLruCache) {
        return off('请先在「召回候选精排（可选）」或「建档、纪要与分析接口」配置精排模型，当前沿用本地排序');
    }

    const budget = normalizeRerankTimeoutMs(settings.llmRerankTimeoutMs);
    let deadline = null;
    const remaining = () => (deadline === null ? budget : Math.max(0, Math.floor(deadline - nowMs())));
    const worker = new AbortController();
    const cancel = () => worker.abort();
    let deadlineHit = false;
    const onTimeout = () => {
        deadlineHit = true;
        cancel();
    };
    signal.addEventListener('abort', cancel, { once: true });
    const waiting = [];
    let timer, running = 0, started = null, elapsed = 0;
    let coarse = 0, fine = 0, submitted = 0, cached = 0, kept = 0, localCount = 0, overlap = 0;
    const outcomes = new Set();
    const traced = new Set();
    const traceIssue = (code, extra = {}, diag = null, err = null) => {
        if (signal?.aborted || traced.has(code)) return;
        traced.add(code);
        const ms = Math.max(0, Math.round(started != null ? Math.max(elapsed, nowMs() - started) : elapsed));
        traceFlow(code, floor, { ms, budget, ...extra }, true, chatId);
        if (chatId && chatId === currentChatId()) {
            const info = { ...(diag || {}), elapsed: ms, timeoutMs: diag?.timeoutMs ?? budget };
            const summary = code === 'rerankTimeout'
                ? '精排等待超时（已回退本地排序）'
                : err
                    ? silentFailureReason(err, info.decoding ? 'decode' : 'request', info.http ?? extra.http)
                    : (extra.reason === 'invalid_output' ? '评分返回格式异常（已回退本地排序）' : '精排接口失败（已回退本地排序）');
            recordMemoryOp(chatId, {
                opType: 'api_failed',
                floor,
                title: '召回精排',
                summary,
                stats: { diagnostics: ['召回精排', summary, apiDiagnosticLines(info)].filter(Boolean).join('\n') }
            });
        }
    };
    const fallback = reason => {
        outcomes.add(reason);
        return { fallback: true, reason };
    };
    const callback = async ({ isAuthorized, localIds, ...input }) => {
        const { candidates, topK } = input;
        if (!input.queryText.trim()) return fallback('无可用查询');
        if (settings.llmRerankSmart && candidates.length <= topK &&
            candidates.reduce((sum, c) => sum + c.effectiveText.length + 48, 520) <= maxPromptChars) {
            outcomes.add('候选可全部容纳，跳过精排');
            return { skipped: true };
        }
        // Start the foreground rerank allowance when the first actual scoring
        // request begins, so prior vector wait and local scoring do not consume it.
        // All characters in the same turn still share this single deadline.
        if (worker.signal.aborted || (deadline !== null && remaining() < 40)) {
            if (!signal?.aborted) traceIssue('rerankTimeout');
            return fallback('等待额度已用完');
        }
        if (started === null) {
            started = nowMs();
            deadline = started + budget;
            timer = setTimeout(onTimeout, budget);
        }
        if (running >= 2) await new Promise(resolve => waiting.push(resolve));
        else running++;
        const valid = () => active() && isAuthorized() && isCurrent() && !archiveState.backfillJob &&
            getSettings().llmRerank === true && (dedicated || !inheritPaused(getSettings())) && rerankRoute() === route;
        let lastDiag = null;
        try {
            if (!valid()) return fallback('来源、权限或配置变化');
            if (remaining() < 40 || worker.signal.aborted) {
                if (!signal?.aborted) traceIssue('rerankTimeout');
                return fallback('精排超时');
            }
            const result = await rerankCandidatesWithLlm({
                ...input, chatId, summaryApi: config, ctx: context,
                cache: promptState.rerankLruCache, signal: worker.signal,
                minScore: settings.llmRerankMinScore, timeoutMs: budget, cacheScope: route,
                customSystemRules: settings.customPrompts?.llmRerank || '',
                buildSystemPromptFn: typeof buildBackfillSystemPrompt === 'function' ? buildBackfillSystemPrompt : null,
                isCurrent: () => valid() && remaining() > 0,
                rerankDocumentsFn: (api, request) => {
                    const timeoutMs = remaining();
                    if (!valid() || request.signal?.aborted || !timeoutMs) throw Error('stale');
                    const diagnostics = {};
                    lastDiag = diagnostics;
                    return rerankDocuments(api, {
                        ...request,
                        timeoutMs,
                        diagnostics
                    });
                },
                generateSummaryFn: (api, request, ctx) => {
                    const timeoutMs = remaining();
                    if (!valid() || request.signal?.aborted || !timeoutMs) throw Error('stale');
                    const diagnostics = {};
                    lastDiag = diagnostics;
                    return generateSummary(api, {
                        ...STRUCTURED_EXTRACTION_OPTIONS,
                        ...request,
                        kind,
                        timeoutMs,
                        singleResult: true,
                        requireComplete: true,
                        allowTwinTail: dedicated && config.twinTailMode === 'plugin',
                        diagnostics
                    }, ctx);
                },
                onStage(stage, count) {
                    if (stage === 'coarse') coarse++;
                    else fine++;
                    submitted += count;
                }
            });
            if (!valid()) return fallback('来源、权限或配置变化');
            if (!remaining() || deadlineHit || (!signal?.aborted && worker.signal.aborted) || result?.reason === 'timeout') {
                traceIssue('rerankTimeout', {}, lastDiag);
                return fallback('精排超时');
            }
            if (!result.ok) {
                if (result.reason === 'invalid_output' && lastDiag) lastDiag.decoding = true;
                const syntheticErr = result.code || result.http
                    ? Object.assign(new Error(result.error || '精排接口失败'), {
                        ...(result.code ? { code: result.code } : {}),
                        ...(Number.isSafeInteger(result.http) ? { status: result.http } : {})
                    })
                    : null;
                traceIssue('rerankFailed', Number.isSafeInteger(result.http) ? { http: result.http } : { reason: result.reason }, lastDiag, syntheticErr);
                const label = result.code === 'MODEL_OUTPUT_LIMIT' || result.code === 'MODEL_REASONING_ONLY'
                    ? '精排输出达上限'
                    : (result.reason === 'invalid_output' ? '评分格式异常' : '精排接口失败');
                return fallback(label);
            }
            if (result.cached) cached++;
            localCount += localIds.length;
            kept += result.items.length;
            overlap += result.items.filter(c => localIds.includes(c.factId)).length;
            return result;
        } catch (err) {
            const timedOut = deadlineHit || !remaining() || (!signal?.aborted && worker.signal.aborted) ||
                err?.code === 'TIMEOUT' || err?.name === 'TimeoutError' || err?.code === 'TURN_TIMEOUT' ||
                /timeout|timed out|超时/i.test(String(err?.message || ''));
            if (!signal?.aborted) {
                if (timedOut) traceIssue('rerankTimeout', {}, lastDiag, err);
                else if (valid()) traceIssue('rerankFailed', Number.isSafeInteger(err?.status) ? { http: err.status } : {}, lastDiag, err);
            }
            return fallback(timedOut ? '精排超时' : '精排接口失败');
        } finally {
            elapsed = nowMs() - started;
            if (waiting.length) waiting.shift()();
            else running--;
        }
    };
    return {
        callback, signal, active,
        release() {
            if (timer !== undefined) clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
            cancel();
            release();
        },
        note() {
            const notes = [];
            if (started !== null) {
                if (config.mode === 'rerank-api') {
                    notes.push(`专业精排 ${formatSeconds(elapsed)}，请求 ${fine} 次，提交 ${submitted} 条次，缓存 ${cached} 次`);
                } else {
                    notes.push(`精排 ${formatSeconds(elapsed)}，粗排 ${coarse} 次，细排 ${fine} 次，提交 ${submitted} 条次，缓存 ${cached} 次`);
                }
                if (localCount) notes.push(`本地 ${localCount} 条，精排保留 ${kept} 条，重合 ${overlap} 条`);
            }
            for (const reason of outcomes) notes.push(reason + '，沿用本地排序');
            return notes.join(' · ') || '无竞争候选或闲聊，跳过精排';
        }
    };
}
