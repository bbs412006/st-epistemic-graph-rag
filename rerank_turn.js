// Haro runtime · One optional precision pass per writing turn, never a background job.
import { analysisRoute, getSettings, currentChatId, normalizeRerankTimeoutMs } from './runtime_config.js';
import { archiveState, promptState, storeState } from './runtime_state.js';
import { nowMs } from './diagnostics.js';
import { analysisProvider } from './judge_tasks.js';
import { buildBackfillSystemPrompt, generateSummary } from './provider_api.js';
import { rerankCandidatesWithLlm } from './recall_reranker.js';

// Keep the generation's lifetime separate from the optional scorer. A timeout
// drops the scorer only. A host stop cancels all waiters, even on a stuck API.
export function createRerankTurn({ chatId, epoch, settings, context, background, isCurrent, maxPromptChars }) {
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
    const route = analysisRoute(settings);
    const { kind, config } = analysisProvider(settings);
    if (!route || (config?.mode || 'tavern') === 'tavern' || !controller || !promptState.rerankLruCache) {
        return off('精排未启用可用的分析副接口，沿用本地排序');
    }

    const budget = normalizeRerankTimeoutMs(settings.llmRerankTimeoutMs);
    const deadline = nowMs() + budget;
    const remaining = () => Math.max(0, Math.floor(deadline - nowMs()));
    const worker = new AbortController();
    const cancel = () => worker.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const waiting = [];
    let timer, running = 0, started = null, elapsed = 0;
    let coarse = 0, fine = 0, submitted = 0, cached = 0, kept = 0, localCount = 0, overlap = 0;
    const outcomes = new Set();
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
        // The vector wait and local scoring already spent part of the foreground
        // allowance. Do not add a second full window, even for the last role.
        if (remaining() < 40 || worker.signal.aborted) return fallback('等待额度已用完');
        if (started === null) {
            started = nowMs();
            timer = setTimeout(cancel, remaining());
        }
        if (running >= 2) await new Promise(resolve => waiting.push(resolve));
        else running++;
        try {
            const valid = () => active() && isAuthorized() && isCurrent() && !archiveState.backfillJob &&
                getSettings().llmRerank === true && analysisRoute() === route;
            if (!valid()) return fallback('来源、权限或配置变化');
            if (remaining() < 40 || worker.signal.aborted) return fallback('精排超时');
            const result = await rerankCandidatesWithLlm({
                ...input, chatId, summaryApi: config, ctx: context,
                cache: promptState.rerankLruCache, signal: worker.signal,
                minScore: settings.llmRerankMinScore, cacheScope: route,
                customSystemRules: settings.customPrompts?.llmRerank || '',
                buildSystemPromptFn: typeof buildBackfillSystemPrompt === 'function' ? buildBackfillSystemPrompt : null,
                isCurrent: () => valid() && remaining() > 0,
                generateSummaryFn: (api, request, ctx) => {
                    const timeoutMs = remaining();
                    if (!valid() || request.signal?.aborted || !timeoutMs) throw Error('stale');
                    return generateSummary(api, { ...request, kind, timeoutMs, singleResult:true, requireComplete:true }, ctx);
                },
                onStage(stage, count) {
                    if (stage === 'coarse') coarse++;
                    else fine++;
                    submitted += count;
                }
            });
            if (!valid()) return fallback('来源、权限或配置变化');
            if (!remaining() || worker.signal.aborted) return fallback('精排超时');
            if (!result.ok) return fallback(result.reason === 'invalid_output' ? '评分格式异常' : '精排接口失败');
            if (result.cached) cached++;
            localCount += localIds.length;
            kept += result.items.length;
            overlap += result.items.filter(c => localIds.includes(c.factId)).length;
            return result;
        } catch {
            return fallback(worker.signal.aborted || !remaining() ? '精排超时' : '精排接口失败');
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
                notes.push(`精排 ${Math.round(elapsed)} ms，粗排 ${coarse} 次，细排 ${fine} 次，提交 ${submitted} 条次，缓存 ${cached} 次`);
                if (localCount) notes.push(`本地 ${localCount} 条，精排保留 ${kept} 条，重合 ${overlap} 条`);
            }
            for (const reason of outcomes) notes.push(reason + '，沿用本地排序');
            return notes.join(' · ') || '无竞争候选或闲聊，跳过精排';
        }
    };
}
