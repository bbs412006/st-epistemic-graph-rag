// Haro runtime · One optional precision pass per writing turn, never a background job.
import { formatSeconds, getSettings, currentChatId, normalizeRerankTimeoutMs, rerankRoute } from './runtime_config.js';
import { archiveState, promptState, storeState } from './runtime_state.js';
import { apiDiagnosticLines, nowMs, recordMemoryOp, silentFailureReason, traceFlow } from './diagnostics.js';
import { rerankProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary, rerankDocuments, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { rerankCandidatesWithLlm } from './recall_reranker.js';
import { rerankChronicleShortlistWithLlm } from './chronicle_reranker.js';
import { inheritPaused } from './task_recovery.js';

// Keep the generation's lifetime separate from the optional scorer. A timeout
// drops the scorer only. A host stop cancels all waiters, even on a stuck API.
export function createRerankTurn({ chatId, epoch, floor = null, settings, context, background, isCurrent, maxPromptChars }) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    promptState.activeRerankController = controller;
    const signal = controller?.signal;
    const active = () => !signal?.aborted && epoch === promptState.generationEpoch &&
        getSettings().enabled && currentChatId() === chatId && storeState.activeGraphChatId === chatId;
    const releaseBase = () => {
        if (promptState.activeRerankController === controller) promptState.activeRerankController = null;
    };
    const off = reason => ({ signal, active, release: releaseBase, callback: null, chronicleCallback: null, note: () => reason });
    const wantFactRerank = settings?.llmRerank === true;
    const wantChronicleRerank = settings?.nativeChronicle?.enabled !== false && settings?.nativeChronicle?.llmRerank === true;
    if (!wantFactRerank && !wantChronicleRerank) return off('');

    const onlyChronicle = !wantFactRerank && wantChronicleRerank;
    if (background || archiveState.backfillJob) {
        return off(onlyChronicle ? '后台任务进行中，跳过纪要精排' : '后台任务进行中，跳过精排');
    }
    const { kind, config, dedicated } = rerankProvider(settings);
    if (!dedicated && inheritPaused(settings)) {
        return off(onlyChronicle ? '复用的「建图与纪要主接口」暂不可用，跳过纪要精排' : '复用的「建图与纪要主接口」暂不可用，跳过精排');
    }
    const route = rerankRoute(settings);
    if (!route || (config?.mode || 'tavern') === 'tavern' || !controller || !promptState.rerankLruCache) {
        return off(onlyChronicle
            ? '请先在「召回候选精排（可选）」或「建档、纪要与分析接口」配置精排模型，当前纪要沿用本地排序'
            : '请先在「召回候选精排（可选）」或「建档、纪要与分析接口」配置精排模型，当前沿用本地排序');
    }

    const hasChronicleRunner = typeof rerankChronicleShortlistWithLlm === 'function';
    if (onlyChronicle && !hasChronicleRunner) {
        return off('纪要精排模块未就绪，当前纪要沿用本地排序');
    }

    const budget = normalizeRerankTimeoutMs(settings.llmRerankTimeoutMs);
    const chronicleBudget = Math.max(2500, budget);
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

    const chronicleWorker = new AbortController();
    const cancelChronicle = () => chronicleWorker.abort();
    let chronicleDeadline = null;
    let chronicleEffectiveBudget = chronicleBudget;
    const chronicleRemaining = () => (chronicleDeadline === null ? chronicleEffectiveBudget : Math.max(0, Math.floor(chronicleDeadline - nowMs())));
    let chronicleDeadlineHit = false;
    const onChronicleTimeout = () => {
        chronicleDeadlineHit = true;
        cancelChronicle();
    };
    signal.addEventListener('abort', cancelChronicle, { once: true });

    const waiting = [];
    let timer, running = 0, started = null, elapsed = 0;
    let coarse = 0, fine = 0, submitted = 0, cached = 0, kept = 0, localCount = 0, overlap = 0;
    const outcomes = new Set();

    let chronicleTimer, chronicleStarted = null, chronicleElapsed = 0;
    let chronicleSubmitted = 0, chronicleCached = 0;
    const chronicleOutcomes = new Set();
    if (wantChronicleRerank && !hasChronicleRunner) {
        chronicleOutcomes.add('纪要精排模块未就绪');
    }

    const traced = new Set();
    const traceIssue = (code, extra = {}, diag = null, err = null) => {
        const key = `fact:${code}`;
        if (signal?.aborted || traced.has(key)) return;
        traced.add(key);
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

    const traceChronicleIssue = (code, extra = {}, diag = null, err = null) => {
        const key = `chronicle:${code}`;
        if (signal?.aborted || traced.has(key)) return;
        traced.add(key);
        const ms = Math.max(0, Math.round(chronicleStarted != null ? Math.max(chronicleElapsed, nowMs() - chronicleStarted) : chronicleElapsed));
        traceFlow(code, floor, { ms, budget: chronicleEffectiveBudget, scope: 'chronicle', ...extra }, true, chatId);
        if (chatId && chatId === currentChatId()) {
            const info = { ...(diag || {}), elapsed: ms, timeoutMs: diag?.timeoutMs ?? chronicleEffectiveBudget };
            const summary = code === 'rerankTimeout'
                ? '纪要精排等待超时（已回退本地排序）'
                : err
                    ? silentFailureReason(err, info.decoding ? 'decode' : 'request', info.http ?? extra.http)
                    : (extra.reason === 'invalid_output' ? '纪要评分返回格式异常（已回退本地排序）' : '纪要精排接口失败（已回退本地排序）');
            recordMemoryOp(chatId, {
                opType: 'api_failed',
                floor,
                title: '纪要精排',
                summary,
                stats: { diagnostics: ['纪要精排', summary, apiDiagnosticLines(info)].filter(Boolean).join('\n') }
            });
        }
    };

    const fallback = reason => {
        outcomes.add(reason);
        return { fallback: true, reason };
    };
    const chronicleFallback = reason => {
        chronicleOutcomes.add(reason);
        return { ok: false, fallback: true, reason };
    };

    const callback = !wantFactRerank ? null : async ({ isAuthorized, localIds, ...input }) => {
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

    const chronicleCallback = (!wantChronicleRerank || !hasChronicleRunner) ? null : async ({
        queryText = '',
        querySegments = null,
        activeLabel = '',
        shortlist = [],
        maxSelect = 10,
        isAuthorized = () => true,
        timeoutMs: overrideTimeoutMs = null
    } = {}) => {
        if (!String(queryText || '').trim()) return chronicleFallback('无可用查询');
        if (!Array.isArray(shortlist) || shortlist.length === 0) {
            return { ok: true, scoresByFloor: new Map(), cached: false, deduped: false, submittedCount: 0, skipped: true };
        }
        const checkAuth = typeof isAuthorized === 'function' ? isAuthorized : () => true;
        // Start chronicle rerank's own non-starving foreground allowance lazily when
        // chronicle scoring begins, while still honoring host abort signal immediately.
        if (chronicleWorker.signal.aborted || (chronicleDeadline !== null && chronicleRemaining() < 40)) {
            if (!signal?.aborted) traceChronicleIssue('rerankTimeout');
            return chronicleFallback('等待额度已用完');
        }
        if (chronicleStarted === null) {
            const reqCap = Number(overrideTimeoutMs);
            chronicleEffectiveBudget = Number.isFinite(reqCap) && reqCap > 0
                ? Math.min(chronicleBudget, Math.max(200, Math.round(reqCap)))
                : chronicleBudget;
            chronicleStarted = nowMs();
            chronicleDeadline = chronicleStarted + chronicleEffectiveBudget;
            chronicleTimer = setTimeout(onChronicleTimeout, chronicleEffectiveBudget);
        }
        const chronicleValid = () => active() && checkAuth() && isCurrent() && !archiveState.backfillJob &&
            getSettings().nativeChronicle?.enabled !== false &&
            getSettings().nativeChronicle?.llmRerank === true &&
            (dedicated || !inheritPaused(getSettings())) &&
            rerankRoute() === route;
        let lastDiag = null;
        try {
            if (!chronicleValid()) return chronicleFallback('来源、权限或配置变化');
            if (chronicleRemaining() < 40 || chronicleWorker.signal.aborted) {
                if (!signal?.aborted) traceChronicleIssue('rerankTimeout');
                return chronicleFallback('纪要精排超时');
            }
            const result = await rerankChronicleShortlistWithLlm({
                chatId,
                activeLabel,
                queryText,
                querySegments,
                shortlist,
                maxSelect,
                summaryApi: config,
                ctx: context,
                cache: promptState.rerankLruCache,
                signal: chronicleWorker.signal,
                timeoutMs: chronicleEffectiveBudget,
                cacheScope: route,
                customSystemRules: settings.customPrompts?.chronicleRerank || '',
                buildSystemPromptFn: typeof buildBackfillSystemPrompt === 'function' ? buildBackfillSystemPrompt : null,
                isCurrent: () => chronicleValid() && chronicleRemaining() > 0,
                rerankDocumentsFn: (api, request) => {
                    const timeoutMs = chronicleRemaining();
                    if (!chronicleValid() || request.signal?.aborted || !timeoutMs) throw Error('stale');
                    const diagnostics = {};
                    lastDiag = diagnostics;
                    return rerankDocuments(api, {
                        ...request,
                        timeoutMs,
                        diagnostics
                    });
                },
                generateSummaryFn: (api, request, ctx) => {
                    const timeoutMs = chronicleRemaining();
                    if (!chronicleValid() || request.signal?.aborted || !timeoutMs) throw Error('stale');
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
                onStage(_stage, count) {
                    chronicleSubmitted += count;
                }
            });
            if (!chronicleValid()) return chronicleFallback('来源、权限或配置变化');
            if (!chronicleRemaining() || chronicleDeadlineHit || (!signal?.aborted && chronicleWorker.signal.aborted) || result?.reason === 'timeout') {
                traceChronicleIssue('rerankTimeout', {}, lastDiag);
                return chronicleFallback('纪要精排超时');
            }
            if (!result.ok) {
                if (result.reason === 'invalid_output' && lastDiag) lastDiag.decoding = true;
                const syntheticErr = result.code || result.http
                    ? Object.assign(new Error(result.error || '纪要精排接口失败'), {
                        ...(result.code ? { code: result.code } : {}),
                        ...(Number.isSafeInteger(result.http) ? { status: result.http } : {})
                    })
                    : null;
                traceChronicleIssue('rerankFailed', Number.isSafeInteger(result.http) ? { http: result.http } : { reason: result.reason }, lastDiag, syntheticErr);
                const label = result.code === 'MODEL_OUTPUT_LIMIT' || result.code === 'MODEL_REASONING_ONLY'
                    ? '纪要精排输出达上限'
                    : (result.reason === 'invalid_output' ? '纪要评分格式异常' : '纪要精排接口失败');
                return chronicleFallback(label);
            }
            if (result.cached) chronicleCached++;
            return result;
        } catch (err) {
            const timedOut = chronicleDeadlineHit || !chronicleRemaining() || (!signal?.aborted && chronicleWorker.signal.aborted) ||
                err?.code === 'TIMEOUT' || err?.name === 'TimeoutError' || err?.code === 'TURN_TIMEOUT' ||
                /timeout|timed out|超时/i.test(String(err?.message || ''));
            if (!signal?.aborted) {
                if (timedOut) traceChronicleIssue('rerankTimeout', {}, lastDiag, err);
                else if (chronicleValid()) traceChronicleIssue('rerankFailed', Number.isSafeInteger(err?.status) ? { http: err.status } : {}, lastDiag, err);
            }
            return chronicleFallback(timedOut ? '纪要精排超时' : '纪要精排接口失败');
        } finally {
            if (chronicleStarted !== null) chronicleElapsed = nowMs() - chronicleStarted;
        }
    };

    return {
        callback, chronicleCallback, signal, active,
        release() {
            if (timer !== undefined) clearTimeout(timer);
            if (chronicleTimer !== undefined) clearTimeout(chronicleTimer);
            signal.removeEventListener('abort', cancel);
            signal.removeEventListener('abort', cancelChronicle);
            cancel();
            cancelChronicle();
            releaseBase();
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
            if (chronicleStarted !== null) {
                notes.push(`纪要精排 ${formatSeconds(chronicleElapsed)}，提交 ${chronicleSubmitted} 条，缓存 ${chronicleCached} 次`);
            }
            for (const reason of chronicleOutcomes) notes.push(reason + '，纪要沿用本地排序');
            if (notes.length) return notes.join(' · ');
            return onlyChronicle ? '无待精排纪要，跳过纪要精排' : '无竞争候选或闲聊，跳过精排';
        }
    };
}
