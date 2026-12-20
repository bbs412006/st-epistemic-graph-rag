// Haro runtime · Backfill planning, controlled requests and author repair.
import { confirmedCandidate, previewBackfillFloor, applyBackfillCommitments, assessFloorsRealtimeCoverage, backfillAttemptId, backfillPersonaHint, backfillTrackingHint, backfillUnitStatus, buildEscapedBackfillPrompt, buildFloorCoverageIndex, calendarExtractionRules, decodeBatch, estimateBackfillTokens, estimateBatchTokens, extractionRules, floorStamp, floorStatusLists, formatBackfillSkipSummary, formatEmptySmartBackfillMessage, mergeBackfillItem, missingFoldedOriginal, nextBatch, planSources, planTransamGapSources, replyStatus, resolveBackfillBudget, resolveBackfillUnit, reviewRealtime, rowData, settledUnit, summaryBook, updateCoverage } from './backfill.js';
import { buildRoute, MODULE, currentChatId, currentStoryFilter, getSettings, persistSettings, toast } from './runtime_config.js';
import { archiveState, buildState, floorState, jobState, panelState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { recordMemoryOp, setMemoryProgress, traceApiCall, traceFlow } from './diagnostics.js';
import { bindCurrentPersona, personaStamp, silentFailureMatches, turnEvidence, usesTransAmCalendar } from './turn_source.js';
import { getContext } from '../../../extensions.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { reconcileFloors, unreportedDeletion } from './branch_sync.js';
import { embedder, graph } from './runtime_session.js';
import { LongTermEpistemicGraph } from './long_term_graph_rag.js';
import { ensureChatGraphSynced } from './graph_sync.js';
import { boundedTurnWait, beginManualJob, finishManualJob, rubyBusy } from './turn_lifecycle.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { buildBackfillSystemPrompt, detectProviderModelInfo, detectTransAmKernel, generateSummary } from './provider_api.js';
import { enqueueGraphWrite, commitStagedGraph } from './graph_commit.js';
import { drainDeferredSilentJobs, pruneCoveredSilentFailures, scheduleRecovery } from './task_recovery.js';
import { syncGhostHiddenFloors } from './ghost_tasks.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { drainDeferredAutoJudge } from './judge_queue.js';
import { applyNpcRepair, buildNpcRepairPrompt, chooseNpcRepairSources, decodeNpcRepair, npcRepairRules } from './npc_repair.js';

export function findRealtimeGapFloorsSync(floors, rawChat, targetGraph, storyFilter = null) {
    return assessFloorsRealtimeCoverage(floors, rawChat, targetGraph, {
        requireKnowledge: true,
        storyFilter: storyFilter ?? currentStoryFilter()
    });
}

async function readBackfillBook(ctx,name,signal) {
    if (!name) return null;
    try {
        return await boundedTurnWait(ctx.loadWorldInfo(name),30000,signal);
    } catch (err) {
        if (err?.code==='TURN_TIMEOUT') throw Error('读取总结书超时，请检查酒馆连接后重试');
        throw err;
    }
}

export function stopMemoryJob() {
    if (!archiveState.backfillJob) return;
    archiveState.backfillJob.stop = true;
    try { archiveState.backfillJob.controller?.abort(); } catch { /* ignore */ }
    setMemoryProgress('正在停止；当前操作返回后即可继续');
}

function changedMemorySource(source, chat) {
    return source.refs?.some(([i, stamp]) => chat[i] && stamp && !missingFoldedOriginal(chat[i]) && (
        floorStamp(chat[i]) !== stamp || (!source.book && source.swipe != null && source.swipe !== (chat[i].swipe_id ?? 0))
    ));
}

// Plan against the selected chat, independently of the writer's history window.
// Both preview and extraction call this, including the final check before commit.
function inspectBackfillSources(ctx, bookName, book, mode, snapshot, attemptedKeys = new Set()) {
    const { chat } = ctx;
    const storyFilter = currentStoryFilter();
    const diagnostics = {};
    const index = buildFloorCoverageIndex(snapshot);
    const onlyBook = mode === 'book';
    const books = bookName ? planSources(ctx, bookName, book, true) : [];
    const units = onlyBook ? books : mode === 'transam_gaps'
        ? planTransamGapSources(ctx, bookName, book, snapshot, { storyFilter, requireKnowledge: true, diagnostics, index, attemptedKeys })
        : planSources(ctx, bookName, book, false, { rawFirst: true, storyFilter, diagnostics });
    const branch = onlyBook ? null : reviewRealtime(snapshot, chat, index, storyFilter);
    const realtime = branch?.floors || new Set();
    const pieces = new Map();
    const pending = new Set();
    for (const jobs of [buildState.silentExtractJobs, buildState.deferredSilentJobs]) {
        for (const job of jobs.values()) {
            if (!silentFailureMatches(ctx, job, jobs === buildState.silentExtractJobs)) continue;
            pending.add(job.floor);
            if (job.userStamp) pending.add(job.floor - 1);
        }
    }
    const planned = [], covered = new Set(), missing = new Set();
    for (const unit of units) {
        if (!unit.book) unit.swipe = chat[unit.refs[0][0]]?.swipe_id ?? 0;
        const source = resolveBackfillUnit(snapshot, unit, index);
        if (source.refs.some(([floor]) => pending.has(floor))) continue;
        // A summary can cite both sides of a turn. Keep the full refs on
        // the source for validation, but count only extraction targets.
        const targets = onlyBook ? source.refs : source.refs.filter(([floor]) => !chat[floor]?.is_user);
        const status = backfillUnitStatus(snapshot, source, index);
        if (!source.book) {
            const floor = targets[0]?.[0];
            if (!pieces.has(floor)) pieces.set(floor, []);
            pieces.get(floor).push(status);
        }
        if (targets.every(([floor]) => realtime.has(floor) || branch?.noFacts.has(floor) || branch?.worldOnly?.has(floor) || branch?.profileOnly?.has(floor)) || settledUnit(status)) {
            for (const [floor] of targets) covered.add(floor);
            continue;
        }
        planned.push(source);
        for (const [floor] of targets) missing.add(floor);
    }

    // Absence from a plan is never evidence of deletion. A filter, a missing
    // archive or a mode switch must not erase an earlier extraction.
    const bookStamps = new Map(books.map(s => [s.key, s.stamp]));
    const archiveKey = id => id.replace(/:\d+$/, '');
    const liveArchives = new Set(books.map(s => archiveKey(s.key)));
    const syncFloors = mode === 'transam_gaps' ? new Set(books.flatMap(s => s.refs.map(([i]) => i))) : null;
    const obsolete = new Set(), stale = new Set();
    for (const [id, event] of snapshot.events) {
        if (!onlyBook && event.npcRepair && !event.npcRepair.sourceDeleted &&
            (!syncFloors || event.npcRepair.refs?.some(([i]) => syncFloors.has(i))) && changedMemorySource(event.npcRepair, chat)) {
            obsolete.add(id);
            for (const [floor] of event.npcRepair.refs) stale.add(floor);
        }
        const old = event.backfill;
        if (!old || old.sourceDeleted || (onlyBook && (!old.book || old.book !== bookName))) continue;
        if (syncFloors && (old.book ? old.book !== bookName : !old.refs?.some(([i]) => syncFloors.has(i)))) continue;
        // A shorter edit can remove the final parts of an otherwise verified entry.
        const changedBook = old.book && old.book === bookName && liveArchives.has(archiveKey(id)) && bookStamps.get(id) !== old.stamp;
        const changedRow = changedMemorySource(old, chat);
        if (!changedBook && !changedRow) continue;
        obsolete.add(id);
        for (const [floor] of old.refs || []) stale.add(floor);
    }
    const hidden = new Set(diagnostics.hiddenFloors);
    const unclosedPlanFloors=[], confirmedBodyFloors=[];
    if (diagnostics.unclosedPlanCount) {
        diagnostics.skippedFloors=diagnostics.skippedFloors.filter(r=>{
            if (r.status!=='unclosed_plan') return true;
            const i=r.floor, row=chat[i];
            if (index.rawFloors.has(i) && confirmedCandidate(snapshot,row,i,
                previewBackfillFloor(row,storyFilter,i).candidate,index)) {
                confirmedBodyFloors.push(i);
                return false;
            }
            unclosedPlanFloors.push(i);
            return true;
        });
        diagnostics.unclosedPlanCount=unclosedPlanFloors.length;
        diagnostics.summary=formatBackfillSkipSummary(diagnostics);
    }
    const quarantined=new Set([...unclosedPlanFloors,...confirmedBodyFloors]);
    const empty = [], userFloors = [];
    for (let i = 0; i < chat.length; i++) {
        if (quarantined.has(i) || hidden.has(i) || pending.has(i) || missing.has(i) || covered.has(i)) continue;
        if (!chat[i]?.is_user) empty.push(i);
        else if (realtime.has(i)) covered.add(i);
        else userFloors.push(i);
    }
    const sorted = floors => [...floors].sort((a, b) => a - b);
    const states = new Map();
    if (branch) {
        for (const floor of new Set([...covered, ...missing])) {
            if (chat[floor]?.is_user) continue;
            const parts = pieces.get(floor);
            // An archive fallback may be the only available source.
            const state = !parts && !missing.has(floor) ? 'completed' : replyStatus(branch, floor, parts);
            states.set(floor, state);
            // A summary may also cite an already reviewed neighbour. Its
            // stamp still belongs in refs, but it is not another missing row.
            if (settledUnit(state)) {
                missing.delete(floor);
                covered.add(floor);
            }
        }
    }
    const obsoleteBooks = [...obsolete].filter(id => snapshot.events.get(id)?.backfill?.book === bookName);
    const regroup = Boolean(bookName && obsoleteBooks.length > 0 && books.some(s => !settledUnit(backfillUnitStatus(snapshot, s, index))));
    const preview = {
        ...floorStatusLists(states),
        totalFloors: chat.length, plannedFloors: sorted(missing), staleFloors: sorted(stale),
        coveredFloors: sorted(covered).filter(i => !missing.has(i)), pendingFloors: sorted(pending),
        ...(unclosedPlanFloors.length && {unclosedPlanFloors}),
        ...(confirmedBodyFloors.length && {confirmedBodyFloors}),
        hiddenFloors: sorted(hidden), userFloors, emptyFloors: empty, archiveUnits: planned.filter(s => s.book).length
    };
    return { planned, index, obsolete, preview, diagnostics, storyFilter, regroup };
}

export async function previewBackfill() {
    const ctx = getContext(), chatId = ctx?.chatId;
    if (!chatId || chatId !== storeState.activeGraphChatId || !Array.isArray(ctx.chat)) throw Error('请等待当前聊天载入');
    if (archiveState.backfillJob || detectTransAmPresence(ctx, globalThis).busy) throw Error('请等当前记忆任务结束再预览');
    const bookName = summaryBook(ctx);
    const book = await readBackfillBook(ctx,bookName);
    if (bookName && !book) throw Error('无法读取当前聊天的总结书');
    const live = getContext();
    if (live?.chatId !== chatId || storeState.activeGraphChatId !== chatId || summaryBook(live) !== bookName ||
        archiveState.backfillJob || detectTransAmPresence(live, globalThis).busy) throw Error('聊天或总结书已切换，请重新预览');
    if (floorState.floorWrite) throw Error('正在核对删楼结果，请稍后重新预览');
    const shift = unreportedDeletion(live.chat);
    let snapshot = graph;
    if (shift) {
        // Simulate a silent deletion on a detached copy; preview cannot write to the graph.
        snapshot = new LongTermEpistemicGraph(embedder);
        snapshot.deserialize(structuredClone(graph.serialize({ binaryEmbeddings: true })));
        for (const floor of [...shift.deleted].reverse()) snapshot.shiftFloorsAfterDelete(floor);
    }
    return inspectBackfillSources(live, bookName, book, 'gap', snapshot).preview;
}

// Detached backfill graphs must still match the selected swipes after
// IndexedDB and backup awaits. Never count or publish an abandoned batch.
async function saveBackfill(chatId,staged,data,active) {
    const rows=getContext().chat;
    const swipes=rows.map(m=>m?.swipe_id??0);
    const valid=()=>active() && getContext().chat===rows && rows.length===swipes.length &&
        data._floorStamps.every((stamp,i)=>rows[i] && (rows[i].swipe_id??0)===swipes[i] && floorStamp(rows[i])===stamp);
    if (!await commitStagedGraph(chatId,data,{valid,targetGraph:staged})) {
        if (!active()) return false;
        throw Error('回填保存未确认或来源已变化，保留原图，请重新核对');
    }
    graph.deserialize(data);
    return true;
}

function retireBackfillEvents(staged, ids) {
    if (!ids.size) return;
    staged.retractProfileSources(ids);
    const removed = new Set();
    for (const [id, fact] of staged.facts) {
        if (!ids.has(fact.eventId)) continue;
        removed.add(id);
        staged.facts.delete(id);
        for (const entity of fact.entities || []) staged.entities.get(entity)?.delete(id);
        for (const edges of staged.knowledgeEdges.values()) edges.delete(id);
        for (const p of staged.personas?.values() || []) p.knowledge.delete(id);
    }
    for (const id of ids) staged.events.delete(id);
    staged.pruneRecallLog({ factIds: removed });
    staged.removeCommitmentEvidence(v=>removed.has(v.factId));
    staged.invalidateChaptersByFactIds(removed);
}

export async function startBackfill(mode = 'gap', approved = null) {
    if (archiveState.backfillJob) return;
    const initialChatId = getContext()?.chatId;
    const route=buildRoute();
    if (initialChatId && storeState.activeGraphChatId !== initialChatId) {
        await ensureChatGraphSynced(initialChatId);
    }
    const ctx = getContext(), chatId = ctx?.chatId;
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
    if (archiveState.backfillJob || chatId !== currentChatId() || chatId !== storeState.activeGraphChatId) return;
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
    const active = () => !job.stop && samePreview() && route===buildRoute() && archiveState.backfillJob === job && storeState.activeGraphChatId === chatId && getContext()?.chatId === chatId;
    const abortErr = () => Object.assign(new Error('已停止生成'), { name: 'AbortError' });
    async function readSourcesState() {
        const live = getContext();
        if (job.stop) throw abortErr();
        if (!active() || summaryBook(live) !== bookName) throw Error('聊天或总结书已切换');
        const book = approved ? null : await readBackfillBook(live,bookName,controller?.signal);
        if (job.stop) throw abortErr();
        if (!approved && bookName && !book) throw Error('无法读取当前聊天的总结书');
        if (!active() || summaryBook(getContext()) !== bookName) throw Error('聊天或总结书已切换');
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
    let replacementPlan;
    const bookSignature = sources => JSON.stringify(sources.filter(s => s.book).map(s => [s.key, s.stamp]));
    let emptyCount = 0, partialCount = 0, noFactsCount = 0;
    let skippedRefusedCount = 0;
    const presetCalendar = usesTransAmCalendar();
    const timeAnchor = graph.ensureBaselineTimeAnchor(getContext()?.chat || [], presetCalendar);
    const initialApiCfg = {...(getSettings().summaryApi || { mode: 'tavern' })};
    const modelInfo = detectProviderModelInfo(initialApiCfg, ctx);
    const budget = resolveBackfillBudget({
        batchTokens: getSettings().backfillBatchTokens,
        model: modelInfo.model,
        maxContext: modelInfo.maxContext
    });
    const baseSysForEstimate = buildBackfillSystemPrompt(presetCalendar ? calendarExtractionRules : extractionRules, {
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
            graph, presetCalendar,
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
        const baseSys = buildBackfillSystemPrompt(presetCalendar ? calendarExtractionRules : extractionRules, {
            mode: apiCfg.mode,
            kernelDetected: transAmActive,
            customSystemPrefix: apiCfg.customSystemPrefix
        });
        const attemptSysPrompt = escaped
            ? `${baseSys}\n\nRETRY NOTE: Previous attempt was refused or malformed. Use strictly neutral, concise, non-graphic archival summaries in "content" and shortest clean anchor substrings in "quote". Output ONLY valid JSON.`
            : baseSys;
        const rawPrompt = useInternalEscape
            ? buildEscapedBackfillPrompt(targetBatch)
            : targetBatch.map((s, i) => 'SOURCE ' + i + '\n' + s.text).join('\n\n');
        const liveAnchor = graph.timeAnchor || timeAnchor;
        const anchorHeader = presetCalendar ? 'Use the time of each source only.' : `TIMELINE ANCHOR: baseline="${liveAnchor.baseLabel}", latest="${liveAnchor.currentLabel}"`;
        const roster = [...graph.npcs.keys()].filter(id => !graph.isNpcArchived?.(id)).slice(0,50);
        const excluded = [...graph.excludedNpcs.values()].map(n=>n.name).slice(0,50);
        const trackingHint = s.autoCommitments !== false && (graph.commitments?.size || graph.facts?.size)
            ? backfillTrackingHint(graph,targetBatch) : '';
        const prompt = `${anchorHeader}${trackingHint}${graph.activePersonaId ? backfillPersonaHint(graph,targetBatch) : ''}\nKnown memory owners (reuse names, do not invent knowledge): ${JSON.stringify(roster)}\nAuthor-excluded memory owners (do not register or grant): ${JSON.stringify(excluded)}\n\n${rawPrompt}`;
        return traceApiCall(escaped ? '回填重试' : '回填提取', ctx, async diagnostics => {
            const raw = await generateSummary(apiCfg, {
                systemPrompt: attemptSysPrompt, prompt, diagnostics, graphBuild:true,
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
    const runAttemptWithBackoff = async (targetBatch, { escaped = false } = {}) => {
        const apiCfg = getSettings().summaryApi || { mode: 'tavern' };
        const hostMode = apiCfg.mode === 'tavern' || apiCfg.mode === 'profile';
        let bypassFlag = undefined;
        let retriedBypass = false;
        for (let attempt = 0; ; attempt++) {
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
    const job = beginManualJob('backfill',{ stop: false, chatId, controller });
    try {
        traceFlow('backfill',-1);
        archiveState.lastBackfillDiagnostics = null;
        syncHaroBridgeState();
        setMemoryProgress('正在核对当前聊天的来源');
        while (active()) {
            const { planned: sources, index, obsolete, regroup } = await readSourcesState();
            lastPlannedCount = sources.length;
            if (regroup || replacementPlan !== undefined) {
                const signature = bookSignature(sources);
                if (replacementPlan !== undefined && (!regroup || replacementPlan !== signature)) {
                    throw Error('来源已变化，请重新回填');
                }
                replacementPlan = signature;
            }
            const eligible = sources.filter(s =>
                !skippedKeys.has(backfillAttemptId(s)) &&
                !attemptedKeys.has(backfillAttemptId(s)) &&
                (!regroup || (s.book && !replacementItems.has(s.key)))
            );
            const batch = nextBatch(eligible, graph, {
                maxTokens: effectiveInputTokens,
                overheadTokens,
                perSourceOverheadTokens: 32,
                maxCount: effectiveMaxCount,
                index
            });
            if (!batch.length && !obsolete.size && !replacementItems.size) {
                if (!approved && !sources.length && completed === 0 && !onlyBook && archiveState.lastBackfillDiagnostics?.skippedFloors?.length) {
                    const liveSettings = getSettings();
                    const tailReserve = Number(liveSettings.recentWindowSize) || 16;
                    setProgress(formatEmptySmartBackfillMessage({ tailReserve, diagnostics: archiveState.lastBackfillDiagnostics }));
                    return { succeeded: true, aborted: false, completed: 0, noFactsCount: 0, emptyCount: 0, partialCount: 0, skippedRefusedCount: 0, remainingSources: 0 };
                }
                break;
            }
            let decoded = [];
            let activeBatch = batch;
            if (batch.length) {
                const estTokens = estimateBatchTokens(batch, { overheadTokens, perSourceOverheadTokens: 32 });
                setProgress(`提取中：已核验 ${completed} 个来源，待处理 ${eligible.length} 个，本批 ${batch.length} 个（约 ${estTokens} tokens）…`);
                let attemptRes = null;
                let lastErr = null;
                let didCapacitySplit = false;
                while (active()) {
                    try {
                        attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: false });
                        lastErr = null;
                        break;
                    } catch (err) {
                        lastErr = err;
                        if (!active() || err?.name === 'AbortError') throw err;
                        if (err?.code === 'MODEL_REFUSAL') {
                            setProgress('检测到模型拒答，正在切换编码防拒答模式重试…');
                            try {
                                attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: true });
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
                        if (activeBatch.length === 1 && isRecoverableDecodeError(err)) {
                            setProgress('检测到格式异常，正在切换编码防拒答模式重试…');
                            try {
                                attemptRes = await runAttemptWithBackoff(activeBatch, { escaped: true });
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
            await enqueueGraphWrite(chatId, async () => {
                if (!active()) return;
                const staged = new LongTermEpistemicGraph(embedder);
                staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
                const preservedCoreIds = new Set();
                const preservedCoreByContent = new Set();
                const affectedEventIds = new Set([...obsolete, ...decoded.map(item => item.event.id)]);
                for (const [fid, fact] of staged.facts) {
                    if (!fact.isCore || !affectedEventIds.has(fact.eventId)) continue;
                    preservedCoreIds.add(fid);
                    preservedCoreByContent.add(`${fact.eventId}::${String(fact.content || '').trim()}`);
                }
                retireBackfillEvents(staged, obsolete);
                let confirmed = 0, partial = 0, empty = 0, quiet = 0;
                for (const item of decoded) {
                    const id = item.event.id;
                    const source = (regroup ? replacementSources.get(id) : null) || activeBatch.find(s => s.key === id) || batch.find(s => s.key === id);
                    if (!source) throw Error('来源已变化，请重新回填');
                    if (!source.book) item.event.backfill.swipe = source.swipe;
                    if (!item.facts.length) {
                        const prior = staged.events.get(id)?.backfill;
                        // Store only the receipt. A second empty answer must
                        // never replace a real fact or its author edits.
                        if (!source.book && (!prior || prior.attemptOnly || prior.sourceDeleted)) {
                            if (prior?.sourceDeleted) retireBackfillEvents(staged, new Set([id]));
                            const receipt = item.event.backfill;
                            if (receipt.noNewFacts) quiet++;
                            else { receipt.attemptOnly = true; empty++; }
                            staged.events.set(id, { id, messageId: item.event.messageId, backfill: receipt });
                        } else empty++;
                        continue;
                    }
                    for (const f of item.facts) {
                        if (preservedCoreIds.has(f.id) || preservedCoreByContent.has(`${id}::${String(f.content || '').trim()}`)) {
                            f.isCore = true;
                        }
                    }
                    // A retired source with the same storage key must not be
                    // resurrected by a new response. Live partials are additive.
                    const priorReceipt = staged.events.get(id)?.backfill;
                    if (priorReceipt?.sourceDeleted || priorReceipt?.attemptOnly) retireBackfillEvents(staged, new Set([id]));
                    const previous = staged.events.has(id) ? staged.serialize({ binaryEmbeddings: true }) : null;
                    item.event.backfill.usable = true;
                    const merged = mergeBackfillItem(staged, item, getContext()?.chat);
                    const refused = await staged.ingestEvent(merged,{signal:controller?.signal,skipEmbedding:!canEmbed()});
                    if (!active()) return;
                    if (s.autoCommitments !== false && merged.commitmentChanges?.length) applyBackfillCommitments(staged,merged);
                    const refusedCount = Array.isArray(refused) ? refused.length : 0;
                    if (Array.isArray(item.aliasSuggestions) && typeof staged.recordAliasCandidate === 'function') {
                        for (const sug of item.aliasSuggestions) {
                            staged.recordAliasCandidate(sug.npcId, sug.alias, item.event.messageId);
                        }
                    }
                    const receipt = staged.events.get(id)?.backfill;
                    if (!receipt) throw Error('无法核对本批记忆的来源');
                    if (approved) receipt.confirmedBody=true;
                    receipt.refusedGrantCount = refusedCount;
                    for (const fid of [...(receipt.rejectedFactIds || []), ...(refused || []).map(r => r.factId)]) {
                        const rejected = staged.facts.get(fid);
                        if (rejected && !staged.hasFactHolderAtFloor(fid)) rejected.evidenceIssue = true;
                    }
                    let local;
                    if (!receipt.book && !previous && !refusedCount && !item.skippedCount) {
                        const floor = merged.event.messageId;
                        const row = getContext().chat[floor];
                        if (row && !row.is_user && !row.is_system) local = staged.reconcileAttribution(
                            () => approved?.text || turnEvidence(rowData(row).text, floor).prose, { floor, audit: false });
                    }
                    if (!receipt.book && !refusedCount && !item.skippedCount) {
                        const floor=merged.event.messageId, original=getContext().chat[floor];
                        if (original && !original.is_user && !original.is_system)
                            staged.projectProfileChanges(merged.facts,floor,approved?.text || turnEvidence(rowData(original).text,floor).prose,[],id);
                        if (staged.personas.size && buildFloorCoverageIndex(staged).profileEvents.has(id)) {
                            receipt.profileOnly=true;
                            receipt.archiveComplete=false;
                            confirmed++;
                            continue;
                        }
                    }
                    if (local?.activated && buildFloorCoverageIndex(staged).worldEvents.has(id)) {
                        receipt.worldOnly = true;
                        receipt.archiveComplete = false;
                        confirmed++;
                        continue;
                    }
                    receipt.archiveComplete = item.skippedCount === 0 && refusedCount === 0 && (item.epistemicGrants.length > 0 || local?.repaired > 0) &&
                        buildFloorCoverageIndex(staged).usableEvents.has(id);
                    // Verified raw facts were projected once above with their
                    // event ID. An archive alone never changes a profile.
                    if (receipt.archiveComplete) {
                        confirmed++;
                    } else {
                        partial++;
                        if (previous) staged.deserialize(previous);
                    }
                }
                if (active() && canEmbed() && typeof staged.ensureDistortedEmbeddings === 'function') {
                    await staged.ensureDistortedEmbeddings({signal:controller?.signal,active});
                }
                if (!active()) return;
                const { planned: verified, obsolete: stillObsolete, storyFilter } = await readSourcesState();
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
                const data = staged.serialize({ binaryEmbeddings: true });
                data._floorStamps = getContext().chat.map(floorStamp);
                if (!await saveBackfill(chatId,staged,data,active)) return;
                if (pruneCoveredSilentFailures(graph, getContext(), chatId)) scheduleRecovery();
                for (const { event } of decoded) attemptedKeys.add(backfillAttemptId(verifiedByKey.get(event.id)));
                completed += confirmed;
                noFactsCount += quiet;
                emptyCount += empty;
                partialCount += partial;
                if (panelState.mounted) uiHooks.updateStatus();
            });
            if (regroup) {
                replacementItems.clear();
                replacementSources.clear();
                replacementPlan = undefined;
            }
            if (!approved) await syncGhostHiddenFloors(getContext());
        }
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
            skippedRefusedCount && `跳过拒答 ${skippedRefusedCount} 个`,
        ].filter(Boolean);
        const summary = `已核验 ${completed + noFactsCount} 个来源` +
            (noFactsCount ? `，其中 ${noFactsCount} 个确认无新增事实` : '') +
            (details.length ? '，' + details.join('，') + '，可再次补缺' : '');
        setProgress(onlyBook && !bookName ? '当前聊天没有绑定大总结世界书，可选择智能补缺' : '回填结束，' + summary);
        if (completed || noFactsCount || details.length) {
            traceFlow('backfillDone',approved?.floor ?? -1,{sources:completed+noFactsCount,gaps:partialCount+skippedRefusedCount+emptyCount},
                !!(partialCount+skippedRefusedCount+emptyCount),chatId);
            recordMemoryOp(chatId, {
                opType: 'backfill',
                title: approved ? '候选正文补提完成' : `老存档回填完成（${mode}）`,
                ...(approved && {floor:approved.floor}),
                summary: summary + finalSkipSuffix,
                stats: { mode, completed, noFactsCount, emptyCount, partialCount, skippedRefusedCount, aborted: false }
            });
        }
        return { succeeded: true, aborted: false, completed, noFactsCount, emptyCount, partialCount, skippedRefusedCount, remainingSources: lastPlannedCount };
    } catch (e) {
        if (job.stop && e?.name === 'AbortError') {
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

export async function startNpcRepair(npcId, mode='smart') {
    if (archiveState.backfillJob || jobState.turnTasks.size || rubyBusy(currentChatId()) || scoreState.recallJudgeJob) throw Error('请先结束当前记忆任务或分析');
    const ctx=getContext(), chatId=ctx?.chatId;
    const target=graph.resolveNpcId(npcId), route=buildRoute();
    if(!chatId||chatId!==storeState.activeGraphChatId||!Array.isArray(ctx.chat)||!graph.npcs.has(target)) throw Error('请先打开聊天并选择人物');
    if(!['smart','full'].includes(mode)) throw Error('无效补缺范围');
    if (detectTransAmPresence(ctx, globalThis).busy) throw Error('三红大总结正在运行，请稍后再执行单人物补缺');
    const removal = reconcileFloors(ctx);
    if (removal) await removal;
    if (archiveState.backfillJob || chatId !== currentChatId() || chatId !== storeState.activeGraphChatId) throw Error('聊天或当前记忆任务已切换');
    const controller=typeof AbortController==='function'?new AbortController():null;
    const bookName=summaryBook(ctx), settings=getSettings(), filter=currentStoryFilter(settings);
    const config={...settings.summaryApi};
    const active=()=>route===buildRoute()&&archiveState.backfillJob===job&&!job.stop&&currentChatId()===chatId&&storeState.activeGraphChatId===chatId;
    const progress=message=>{if(archiveState.backfillJob===job&&currentChatId()===chatId)setMemoryProgress(message);};
    const total={added:0,reused:0,duplicates:0,rejected:0,scanned:0,sources:0};
    async function readSources() {
        const live=getContext();
        if(!active()||summaryBook(live)!==bookName) throw Error('聊天或总结书已切换');
        const book=await readBackfillBook(live,bookName,controller?.signal);
        if(!active()) throw Error('补缺已停止或聊天已切换');
        if(bookName&&!book)throw Error('无法读取当前聊天总结书');
        const current = getContext();
        const sources = planSources(current,bookName,book,false,{tailReserve:0,storyFilter:filter,rawFirst:true});
        for (const source of sources) {
            if (!source.book) source.swipe = current.chat[source.refs[0][0]]?.swipe_id ?? 0;
        }
        return sources;
    }
    const job=beginManualJob('repair',{chatId,stop:false,controller,npcId:target,kind:'npcRepair'});
    try {
        syncHaroBridgeState();
        progress('正在寻找「'+target+'」的历史记忆来源…');
        const all=await readSources();
        // Offline edits may remove a character from the text entirely.
        // Retire invalid evidence before choosing sources or sending alreadyKnown.
        await enqueueGraphWrite(chatId, async () => {
            if (!active()) return;
            const chat = getContext().chat;
            const obsolete = new Set();
            for (const [id, event] of graph.events) {
                const source = event.npcRepair || event.backfill;
                if (source && !source.sourceDeleted && changedMemorySource(source, chat)) obsolete.add(id);
            }
            if (!obsolete.size) return;
            const staged = new LongTermEpistemicGraph(embedder);
            staged.deserialize(graph.serialize({ binaryEmbeddings: true }));
            retireBackfillEvents(staged, obsolete);
            staged.rebuildDerivedIndexes();
            const data = staged.serialize({ binaryEmbeddings: true });
            data._floorStamps = chat.map(floorStamp);
            await saveBackfill(chatId,staged,data,active);
        });
        if (!active()) throw Error('人物补缺来源或接口已变化');
        const sources=chooseNpcRepairSources(all,graph,target,mode);
        total.sources=sources.length;
        if(!sources.length) {
            progress('「'+target+'」未找到候选来源；可尝试完整扫描或补充人物别名');
            return total;
        }
        for(let offset=0;offset<sources.length&&active();) {
            const batch=[sources[offset++]];
            if(offset<sources.length&&batch[0].text.length+sources[offset].text.length<=7000)batch.push(sources[offset++]);
            progress('「'+target+'」智能补缺 '+total.scanned+'/'+sources.length+' · 新增 '+total.added+' · 补授 '+total.reused);
            const taInfo = detectTransAmPresence(ctx, globalThis);
            const sys = buildBackfillSystemPrompt(npcRepairRules, {
                mode: config.mode, customSystemPrefix: config.customSystemPrefix, kernelDetected: taInfo.kernel.active
            });
            const legacyKernelHeader = taInfo.kernel.active && !taInfo.patched && (config.mode === 'tavern' || config.mode === 'profile');
            const raw=await traceApiCall('单人物补缺',ctx,diagnostics=>generateSummary(config,{
                systemPrompt:sys,prompt:buildNpcRepairPrompt(graph,target,batch,{legacyKernelHeader}),
                diagnostics,graphBuild:true,signal:controller?.signal,timeoutMs:300000
            },ctx),batch[0]?.refs?.[0]?.[0]);
            if(!active())break;
            const decoded=decodeNpcRepair(raw,batch,graph.npcs.get(target),getContext()?.chat);
            const applied=await enqueueGraphWrite(chatId,async()=>{
                if(!active())return false;
                const latest=await readSources();
                const latestByKey=new Map(latest.map(s=>[s.key,s]));
                // #4: 补缺同样校验 stamp 与当前楼层 refs 一致
                if(batch.some(s=>{const cur=latestByKey.get(s.key);return !cur||cur.stamp!==s.stamp||cur.swipe!==s.swipe||JSON.stringify(cur.refs)!==JSON.stringify(s.refs);}))throw Error('剧情来源已编辑、删楼或换页，请重新补缺');
                if(!active())return false;
                const staged=new LongTermEpistemicGraph(embedder);
                staged.deserialize(graph.serialize({binaryEmbeddings:true}));
                const res=await applyNpcRepair(staged,target,decoded);
                if(!active())return false;
                if(res.added||res.reused){
                    const data=staged.serialize({binaryEmbeddings:true});
                    data._floorStamps = getContext().chat.map(floorStamp);
                    if (!await saveBackfill(chatId,staged,data,active)) return false;
                }
                return res;
            });
            if(!applied)break;
            for(const key of ['added','reused','duplicates','rejected'])total[key]+=applied[key];
            total.scanned+=batch.length;
            if(active()&&panelState.mounted)uiHooks.updateStatus();
        }
        if (!active() && !job.stop) throw Error('人物补缺来源或接口已变化，请重新核对');
        progress('「'+target+'」'+(job.stop?'已停止':'补缺完成')+' · 扫描 '+total.scanned+'/'+total.sources+' · 新增 '+total.added+' · 补授 '+total.reused+' · 跳过重复 '+total.duplicates+' · 依据不足 '+total.rejected);
        if (total.scanned > 0) {
            recordMemoryOp(chatId, {
                opType: 'npc_repair',
                title: `单人物补缺 · ${target}${job.stop ? '（已停止）' : ''}`,
                summary: `扫描 ${total.scanned}/${total.sources} 来源 · 新增 ${total.added} · 补授 ${total.reused} · 跳过重复 ${total.duplicates}`,
                stats: { ...total, target, mode }
            });
        }
        return total;
    }catch(err){
        if (!job.stop && currentChatId()===chatId && route!==buildRoute()) {
            progress('「'+target+'」补缺暂停，接口已变化 · 已保存 '+(total.added+total.reused)+' 条');
            throw Error('人物补缺接口已变化，请重新核对后再执行');
        }
        if(job.stop||!active()) {
            progress('「'+target+'」补缺已停止 · 已保存 '+(total.added+total.reused)+' 条');
            return total;
        }
        progress('「'+target+'」补缺暂停：'+(err?.message||String(err))+' · 已保存 '+(total.added+total.reused)+' 条');
        throw err;
    }finally{
        finishManualJob(job);
        syncHaroBridgeState();
        refreshMemoryPanel();uiHooks.syncHaroFab();
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}
