// Haro runtime · Provider budget, bounded retries and adaptive batch splitting.
import { characterRoster, beliefRule } from './character_contract.js';
import { backfillPersonaHint } from './backfill_evidence.js';
import { backfillTrackingHint, calendarExtractionRules, extractionRules } from './extraction_rules.js';
import { buildEscapedBackfillPrompt } from './model_json.js';
import { decodeBatch } from './backfill_decode.js';
import { estimateBackfillTokens, estimateBatchTokens, nextBatch, resolveBackfillBudget } from './backfill_budget.js';
import { getSettings, currentStoryFilter } from './runtime_config.js';
import { traceApiCall } from './diagnostics.js';
import { looksLikeCardTitleLabel, usesTransAmCalendar } from './turn_source.js';
import { getContext } from '../../../extensions.js';
import { graph } from './runtime_session.js';
import { buildBackfillSystemPrompt, detectProviderModelInfo, detectTransAmKernel, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { twinTailActive } from './twintail_compat.js';
import { resolveCustomPrompt } from './prompt_registry.js';
import { indexedLoreCatalog } from './lore_profile_sync.js';
import { formatNumberedProse, formatRosterHints, indexSentences, scanFloorRosterHints } from './sentence_anchor.js';

export function createBackfillRequests(ctx,settings,{controller,active,abortErr,setProgress,approved,sharedLore}) {
    const presetCalendar = usesTransAmCalendar();
    const timeAnchor = graph.ensureBaselineTimeAnchor(getContext()?.chat || [], presetCalendar);
    const initialApiCfg = {...(getSettings().summaryApi || { mode: 'tavern' })};
    const modelInfo = detectProviderModelInfo(initialApiCfg, ctx);
    const budget = resolveBackfillBudget({
        batchTokens: getSettings().backfillBatchTokens,
        model: modelInfo.model,
        maxContext: modelInfo.maxContext
    });
    const baseRules = resolveCustomPrompt(settings?.customPrompts || getSettings().customPrompts, 'backfillExtract', presetCalendar ? calendarExtractionRules : extractionRules);
    const baseSysForEstimate = buildBackfillSystemPrompt(baseRules, {
        mode: initialApiCfg.mode,
        customSystemPrefix: initialApiCfg.customSystemPrefix
    });
    const overheadTokens = estimateBackfillTokens(baseSysForEstimate) +
        estimateBackfillTokens(`TIMELINE ANCHOR: baseline="${timeAnchor.baseLabel}", latest="${timeAnchor.currentLabel}"`) + 160;
    let effectiveInputTokens = budget.inputTokens;
    let effectiveMaxCount = budget.maxCount;
    const decodeWithKnown = (rawOut, targetBatch) => {
        const liveAnchor = graph.timeAnchor || timeAnchor;
        return decodeBatch(rawOut, targetBatch, {
            graph, presetCalendar, storyFilter: currentStoryFilter(settings), approved,
            loreEntries:sharedLore?.entries,
            chat: getContext()?.chat,
            fallbackStoryTime: liveAnchor?.currentLabel || liveAnchor?.baseLabel || '',
            hasKnownFact: (npc, id) => {
                const resolvedNpc = graph.resolveNpcId(npc);
                const fact = graph.resolveFactRef(id);
                return Boolean(fact && graph.knowledgeAt(resolvedNpc, fact.id));
            }
        });
    };
    const runSingleAttempt = async (targetBatch, { escaped = false, bypassTransAmFetch = undefined } = {}) => {
        if (!active()) throw abortErr();
        const apiCfg = initialApiCfg;
        const transAmActive = detectTransAmKernel() && (apiCfg.mode === 'tavern' || apiCfg.mode === 'profile');
        const useInternalEscape = escaped && !transAmActive;
        const baseSys = buildBackfillSystemPrompt(baseRules, {
            mode: apiCfg.mode,
            kernelDetected: transAmActive,
            customSystemPrefix: apiCfg.customSystemPrefix
        });
        const attemptSysPrompt = escaped
            ? `${baseSys}\n\nRETRY NOTE: Previous attempt was refused or malformed. Use strictly neutral, concise, non-graphic archival summaries in "content" and prefer numeric sentence IDs in "quoteIds" (e.g. [1,2]) referencing the [S#] tags instead of repeating sensitive text in "quote". Output ONLY valid JSON.`
            : baseSys;
        const liveAnchor = graph.timeAnchor || timeAnchor;
        const anchorHeader = presetCalendar ? 'Use the time of each source only.' : `TIMELINE ANCHOR: baseline="${liveAnchor.baseLabel}", latest="${liveAnchor.currentLabel}"`;
        const roster = characterRoster(graph, targetBatch.map(row=>row.text).join('\n'),
            Math.min(...targetBatch.flatMap(row=>row.refs.map(([floor])=>floor))), [], 50);
        const excluded = [...graph.excludedNpcs.values()].map(n=>n.name).slice(0,50);
        const loreCatalog = Array.isArray(sharedLore?.entries) && sharedLore.entries.length
            ? indexedLoreCatalog(sharedLore.entries) : null;
        const rawCardName = String(ctx?.name2 || '').trim();
        const cardCharName = rawCardName && !looksLikeCardTitleLabel(rawCardName) ? rawCardName : '';
        const numberedBatch = targetBatch.map(s => {
            const sIdx = indexSentences(s.text);
            const floor = Math.min(...s.refs.map(([f]) => f));
            const personaName = graph.npcs?.get(graph.personaIdAtFloor?.(floor))?.name || '';
            const hints = formatRosterHints(scanFloorRosterHints(sIdx, {
                graph, floor, personaName, knownNpcs: roster, excludedNpcs: excluded,
                loreCatalog, cardCharName
            }));
            return {
                source: s,
                numberedText: formatNumberedProse(sIdx),
                hints
            };
        });
        const rawPrompt = useInternalEscape
            ? buildEscapedBackfillPrompt(numberedBatch.map(b => ({ ...b.source, text: b.numberedText })))
            : numberedBatch.map((b, i) => `SOURCE ${i}\n${b.numberedText}${b.hints ? '\n' + b.hints : ''}`).join('\n\n');
        const trackingHint = settings.autoCommitments !== false && (graph.commitments?.size || graph.facts?.size)
            ? backfillTrackingHint(graph,targetBatch) : '';
        const prompt = `${anchorHeader}${trackingHint}${graph.activePersonaId ? backfillPersonaHint(graph,targetBatch) : ''}\nKnown memory owners (reuse names, do not invent knowledge): ${JSON.stringify(roster)}\nAuthor-excluded memory owners (do not register or grant): ${JSON.stringify(excluded)}\n\n${rawPrompt}`;
        return traceApiCall(escaped ? '回填重试' : '回填提取', ctx, async diagnostics => {
            const raw = await generateSummary(apiCfg, {
                ...STRUCTURED_EXTRACTION_OPTIONS,
                systemPrompt: settings.recallV2?.theoryOfMind===false ? attemptSysPrompt.replace(beliefRule,'') : attemptSysPrompt, prompt, diagnostics, graphBuild:true, requireComplete:true,
                signal: controller?.signal, timeoutMs: 300000,
                ...(bypassTransAmFetch !== undefined ? { bypassTransAmFetch } : {})
            }, ctx);
            if (!active()) return { aborted: true, decoded: [] };
            diagnostics.responseChars = raw.length;
            diagnostics.decoding = true;
            return { aborted: false, decoded: decodeWithKnown(raw, targetBatch) };
        },targetBatch[0]?.refs?.[0]?.[0]);
    };
    const isRecoverableDecodeError = err => ['MODEL_REFUSAL', 'INVALID_JSON', 'EMPTY_OUTPUT', 'MAX_TOKENS', 'MODEL_OUTPUT_LIMIT'].includes(err?.code);
    const isTransientBackfillError = err => {
        if (!err || err.name === 'AbortError') return false;
        const status = Number(err.status);
        if ([429, 500, 502, 503, 504].includes(status)) return true;
        if (err.code === 'TIMEOUT') return true;
        const msg = String(err.message || '');
        return /\b(?:429|502|503|504)\b|rate\s*limit|too\s*many\s*requests|限流|网络|fetch|超时/i.test(msg);
    };
    const isContextOverflowError = err => Number(err?.status) === 413 ||
        ((Number(err?.status) === 400 || !err?.status) && /context length|token limit|too many tokens|exceeds|maximum context/i.test(`${err?.message || ''} ${err?.rawMessage || ''}`));
    const isSplitableBatchError = err => isRecoverableDecodeError(err) || isContextOverflowError(err) ||
        err?.code === 'TIMEOUT' || [502, 503, 504].includes(Number(err?.status));
    const sleepBackfill = ms => new Promise((resolve, reject) => {
        if (!active() || controller?.signal?.aborted) return reject(abortErr());
        const onAbort = () => { clearTimeout(timer); reject(abortErr()); };
        const timer = setTimeout(() => {
            controller?.signal?.removeEventListener?.('abort', onAbort);
            resolve();
        }, ms);
        controller?.signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    const runAttemptWithBackoff = async (targetBatch, { escaped = false, check }) => {
        const apiCfg = getSettings().summaryApi || { mode: 'tavern' };
        // Keep the external plugin in charge on transient host errors.
        // The old TRANS-AM bypass retries change the global fetch chain.
        const hostMode = (apiCfg.mode === 'tavern' || apiCfg.mode === 'profile') && !twinTailActive();
        let bypassFlag = undefined;
        let retriedBypass = false;
        for (let attempt = 0; ; attempt++) {
            check();
            try {
                return await runSingleAttempt(targetBatch, { escaped, bypassTransAmFetch: bypassFlag });
            } catch (err) {
                if (!active() || err?.name === 'AbortError') throw err;
                const status = Number(err?.status);
                const msg = String(err?.message || '');
                const tool502 = hostMode && (status === 502 || /502|tool.*discard|unsupported.*tool/i.test(msg));
                if ((tool502 || (hostMode && err?.code === 'EMPTY_OUTPUT')) && !retriedBypass) {
                    retriedBypass = true;
                    bypassFlag = tool502 ? true : (bypassFlag === true ? false : true);
                    setProgress(tool502 ? '检测到网关 502/工具冲突，正在绕过工具注入层重试…' : '检测到接口空返回，正在切换直通模式重试…');
                    continue;
                }
                if (isTransientBackfillError(err) && attempt < 2) {
                    const retryAfter = Number(err?.retryAfterMs);
                    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
                        ? Math.min(30000, retryAfter)
                        : Math.min(8000, (status === 429 ? 1500 : 800) * Math.pow(2, attempt));
                    setProgress(`接口暂时异常（${status || err.code || '网络'}），${Math.ceil(waitMs / 1000)} 秒后重试…`);
                    await sleepBackfill(waitMs);
                    continue;
                }
                throw err;
            }
        }
    };
    function select(eligible,index) {
        return nextBatch(eligible,graph,{maxTokens:effectiveInputTokens,overheadTokens,
            perSourceOverheadTokens:64,maxCount:effectiveMaxCount,index});
    }

    async function extract(batch,completed,remaining,check) {
        let activeBatch = batch;
        const estTokens = estimateBatchTokens(batch, { overheadTokens, perSourceOverheadTokens: 64 });
        setProgress(`提取中：已核验 ${completed} 个来源，待处理 ${remaining} 个，本批 ${batch.length} 个（约 ${estTokens} tokens）…`);
        let attemptRes = null;
        let lastErr = null;
        let didCapacitySplit = false;
        while (active()) {
            try {
                attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: false, check });
                lastErr = null;
                break;
            } catch (err) {
                lastErr = err;
                if (!active() || err?.name === 'AbortError') throw err;
                if (err?.code === 'MODEL_REFUSAL') {
                    setProgress('检测到模型拒答，正在切换编码防拒答模式重试…');
                    try {
                        attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: true, check });
                        lastErr = null;
                        break;
                    } catch (escErr) {
                        lastErr = escErr;
                        if (!active() || escErr?.name === 'AbortError') throw escErr;
                    }
                    if (activeBatch.length > 1) {
                        activeBatch = activeBatch.slice(0, Math.ceil(activeBatch.length / 2));
                        setProgress(`编码防拒答仍受阻，本批二分拆分为 ${activeBatch.length} 条继续…`);
                        continue;
                    }
                    break;
                }
                if (activeBatch.length > 1 && isSplitableBatchError(err)) {
                    didCapacitySplit = true;
                    activeBatch = activeBatch.slice(0, Math.ceil(activeBatch.length / 2));
                    setProgress(`检测到截断/超限或格式异常，本批二分拆分为 ${activeBatch.length} 条继续…`);
                    continue;
                }
                if (activeBatch.length === 1 && !['MODEL_OUTPUT_LIMIT','MAX_TOKENS'].includes(err?.code) && isRecoverableDecodeError(err)) {
                    setProgress('检测到格式异常，正在切换编码防拒答模式重试…');
                    try {
                        attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: true, check });
                        lastErr = null;
                    } catch (escErr) {
                        lastErr = escErr;
                        if (!active() || escErr?.name === 'AbortError') throw escErr;
                    }
                }
                break;
            }
        }
        if (!lastErr && didCapacitySplit && attemptRes && !attemptRes.aborted) {
            const okTokens = estimateBatchTokens(activeBatch, { overheadTokens, perSourceOverheadTokens: 32 });
            const targetTokens = Math.max(Math.round(okTokens * 1.2), Math.round(effectiveInputTokens * 0.6));
            effectiveInputTokens = Math.max(2500, Math.min(effectiveInputTokens, targetTokens));
            effectiveMaxCount = Math.max(2, activeBatch.length);
        }
        return {activeBatch,attemptRes,lastErr};
    }
    return {select,extract};
}
