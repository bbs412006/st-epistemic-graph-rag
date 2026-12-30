// Haro runtime · Per-generation traces, redacted diagnostics and bounded display logs.
import { createMemoryLogStore } from './memory_logs.js';
import { appendWriteAudit, auditWrite, createWriteAudit } from './write_audit.js';
import { currentChatId, formatSeconds, getSettings } from './runtime_config.js';
import { getContext } from '../../../extensions.js';
import { floorStamp, rowData } from './floor_source.js';
import { graph } from './runtime_session.js';
import { archiveState, jobState, panelState, scoreState, storeState, taskRegistry, uiHooks } from './runtime_state.js';
import { refreshMemoryPanel } from './memory_panel.js';

export const memoryLogStore = typeof createMemoryLogStore === 'function'
    ? createMemoryLogStore({ maxEntriesPerChat: 120 })
    : null;

export function nowMs() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? performance.now()
        : Date.now();
}

export function recordMemoryOp(chatId, payload) {
    if (!memoryLogStore) return null;
    try {
        return memoryLogStore.appendOp(chatId || currentChatId(), payload);
    } catch {
        return null;
    }
}

const LIVE_PHASE_LABELS = {
    profiles: '角色建档',
    graph: '后台建图',
    judge: 'AI 召回评分',
    vector: '补齐向量',
    chapter: '阶段结晶',
    repair: '人物补缺',
    backfill: '历史回填',
    reindex: '补齐向量'
};

export function beginLiveOp(chatId, { opType = 'op', floor = null, title = '', summary = '', stats = null } = {}) {
    const cid = String(chatId || currentChatId() || '').trim();
    const entry = cid && typeof memoryLogStore?.startOp === 'function'
        ? memoryLogStore.startOp(cid, { opType, floor, title, summary, stats })
        : null;
    const handle = {
        id: entry?.id || '',
        chatId: cid,
        settled: !entry,
        update(patch = {}) {
            if (handle.settled || !handle.id || !memoryLogStore?.updateOp) return null;
            const out = memoryLogStore.updateOp(cid, handle.id, patch);
            refreshMemoryPanel('live');
            return out;
        },
        finish(patch = {}) {
            if (handle.settled) return null;
            handle.settled = true;
            if (!handle.id || !memoryLogStore?.finishOp) return recordMemoryOp(cid, patch);
            const out = memoryLogStore.finishOp(cid, handle.id, patch);
            refreshMemoryPanel('live');
            return out;
        },
        discard() {
            if (handle.settled) return false;
            handle.settled = true;
            if (!handle.id || !memoryLogStore?.discardOp) return false;
            const ok = memoryLogStore.discardOp(cid, handle.id);
            refreshMemoryPanel('live');
            return ok;
        }
    };
    if (entry) refreshMemoryPanel('live');
    return handle;
}

export function buildLiveActivities(chatId = currentChatId()) {
    const cid = String(chatId || '').trim();
    if (!cid) return [];
    const items = [];
    const seenOps = new Set();
    const activeOps = typeof memoryLogStore?.getActiveOps === 'function'
        ? memoryLogStore.getActiveOps(cid)
        : [];
    for (const op of activeOps) {
        seenOps.add(op.opType);
        items.push({
            id: op.id,
            kind: 'op',
            opType: op.opType || 'op',
            floor: Number.isInteger(op.floor) ? op.floor : null,
            title: op.title || op.opType || '进行中任务',
            summary: op.summary || '',
            startedAt: Number(op.startedAt || op.ts) || Date.now()
        });
    }
    const judgeJob = (scoreState.recallJudgeJob?.chatId === cid && scoreState.recallJudgeJob)
        || (scoreState.autoJudgeActive?.chatId === cid && scoreState.autoJudgeActive)
        || null;
    if (judgeJob) {
        seenOps.add('judge');
        const target = judgeJob.currentLogId ? memoryLogStore?.getEntry?.(cid, judgeJob.currentLogId) : null;
        items.push({
            id: target?.id || judgeJob.currentLogId || '',
            kind: target ? 'recall' : 'flow',
            opType: 'judge',
            floor: Number.isInteger(target?.floor) ? target.floor : null,
            title: judgeJob.isAuto ? '后台 AI 召回评分' : 'AI 召回评分',
            summary: String(judgeJob.progress || '正在进行 AI 召回评分…'),
            startedAt: Number(judgeJob.startedAt) || Date.now()
        });
    }
    const taskPhaseToOp = {
        graph: ['ingest', 'graph'],
        profiles: ['npc_profile', 'profiles'],
        backfill: ['backfill'],
        reindex: ['reindex', 'vector'],
        vector: ['reindex', 'vector'],
        repair: ['npc_repair', 'repair'],
        chapter: ['chapter'],
        judge: ['judge']
    };
    const tasks = typeof taskRegistry?.snapshot === 'function' ? taskRegistry.snapshot(cid) : [];
    for (const t of tasks) {
        if (t.status !== 'running' || ['ingest', 'write'].includes(t.phase)) continue;
        const coveredKeys = taskPhaseToOp[t.phase] || [t.phase];
        if (coveredKeys.some(k => seenOps.has(k))) continue;
        seenOps.add(t.phase);
        const label = LIVE_PHASE_LABELS[t.phase] || t.phase;
        const floorText = t.floor >= 0 ? `第 ${t.floor} 楼` : '';
        items.push({
            id: '',
            kind: 'flow',
            opType: t.phase,
            floor: t.floor >= 0 ? t.floor : null,
            title: floorText ? `${label} · ${floorText}` : label,
            summary: (t.phase === 'backfill' && panelState.memoryProgress) ? panelState.memoryProgress : `正在执行${label}…`,
            startedAt: Date.now() - (Number(t.elapsed) || 0)
        });
    }
    return items;
}

// The matrix may refresh on every search keystroke. Use the same selected
// text as floorStamp, including the original behind a folded TRANS-AM row.
const logStampCache = new WeakMap();

export function traceFlow(code, floor, fields = {}, issue = false, chatId = currentChatId()) {
    if (!chatId || !memoryLogStore?.trace) return;
    const row = chatId === currentChatId() ? getContext()?.chat?.[floor] : null;
    const run = row && !row.is_user ? row.swipe_id ?? 0 : null;
    const id = fields.id ?? (row && !row.is_user ? traceId(floor,run,logFloorStamp(row)) : 0);
    memoryLogStore.trace(chatId, {floor, code, issue, id, swipe:run == null ? null : run+1, ...fields});
}
export function traceId(floor, swipe, stamp) {
    let h=2166136261;
    for (const c of [floor,swipe,stamp].join('/')) h=Math.imul(h^c.charCodeAt(0),16777619);
    return h>>>0;
}
export function apiFlowFields(info={},error) {
    return {http:info.http ?? error?.status,ms:info.elapsed,prompt:info.promptChars,output:info.responseChars,
        limit:info.limit,tokens:info.output,thought:info.reasoning,finish:info.finish};
}
export function reportCounts(report = {}) {
    return {facts:report.ingestedFacts || 0, grants:(report.addedGrants || 0) + (report.acceptedGrants || 0),
        refused:report.refusedGrants || 0,
        ...(report.sceneFiltered && {sceneFiltered:report.sceneFiltered}),
        ...(report.rejectedFacts ? {rejectedFacts:report.rejectedFacts} : {}),
        people:report.participants?.length,
        beliefs:report.beliefChanges,
        profiles:report.profileUpdatedCount,relations:report.relationUpdatedCount,commitments:report.commitmentUpdatedCount,
        promiseMatch:report.promiseMatch,promiseEvidence:report.promiseEvidence,promiseQuote:report.promiseQuote,
        persona:report.personaGrants,gaps:report.reviewGaps || 0};
}
export function logFloorStamp(row) {
    const {role, text} = rowData(row);
    const seen = logStampCache.get(row);
    if (seen && seen.role === role && seen.text === text && seen.name === row.name) return seen.stamp;
    const stamp = floorStamp(row);
    logStampCache.set(row, {role, text, name: row.name, stamp});
    return stamp;
}

// Capture display flags at recall time. Rendering a historical log must not
// infer knowledge from a later edit, a different branch or another character.
export function recallDisplayItem(item) {
    return graph.facts?.get(item?.factId)?.isSecret ? {...item, isSecret:true} : item;
}

export function recordRecallLog(chatId, payload) {
    if (!memoryLogStore) return null;
    try {
        const cid = chatId || currentChatId();
        return memoryLogStore.appendRecall(cid, cid !== storeState.activeGraphChatId ? payload : {
            ...payload,
            items: payload.items?.map(recallDisplayItem),
            historicalItems: payload.historicalItems?.map(recallDisplayItem)
        });
    } catch {
        return null;
    }
}

export function recordMarkupReport(chatId, floor, report, sourceLabel = '实时建图', liveOp = null) {
    if (!memoryLogStore || !report) return;
    if (report.writeAudit?.rows.length || report.unboundThreads || report.diagnostics || report.ingestedFacts || report.refusedGrants || report.rejectedFacts || report.commitmentUpdatedCount || report.noNewFacts || report.addedGrants || report.reviewGaps || report.profileUpdatedCount || report.relationUpdatedCount || report.beliefChanges) {
        const parts = [report.noNewFacts ? '无新增事实' : `写入 ${report.ingestedFacts || 0} 条事实`];
        const writeAudit=createWriteAudit();
        appendWriteAudit(writeAudit,report.writeAudit,report.saved===false ? '未确认本地保存' : '');
        if (report.noNewFacts && !writeAudit.rows.length) {
            auditWrite(writeAudit,graph,floor,null,'事实提取','无新增','本次提取明确返回无新增事实',false,{origin:sourceLabel});
        }
        if (report.saved===false) parts[0]='本地保存未确认';
        else if (report.followUp) parts.push('已安排后台核对，结果见后续日志');
        else if (report.reviewGaps) parts.push('本次未再安排补抽');
        const evidence = report.saved!==false && graph.floorEvidence?.(floor, null, true);
        if (evidence?.facts) {
            const names = evidence.owners.slice(0, 5).join('、') + (evidence.owners.length > 5 ? '等' : '');
            parts.push(`知情人 ${evidence.owners.length}${names ? '（'+names+'）' : ''}，${evidence.held}/${evidence.facts} 条事实至少有一人知情`);
            if (evidence.world) parts.push('已核验背景 '+evidence.world+' 条');
            if (evidence.profiles) parts.push('主角档案 '+evidence.profiles+' 条');
            if (evidence.gap && !report.reviewGaps) parts.push('获知证据不足，保留原楼');
        }
        if (report.directProofs) parts.push('按原句补核知情 '+report.directProofs+' 条');
        if (report.sceneFiltered) parts.push('已略过场景描述 '+report.sceneFiltered+' 条');
        if (report.unboundThreads) parts.push('未绑定伏笔 '+report.unboundThreads+' 条，目标或引文不明确');
        if (report.partial) parts.push('提取不完整，见接口诊断');
        if (report.rejectedFacts > 0) parts.push(`过滤原句不符事实 ${report.rejectedFacts} 条`);
        if (Array.isArray(report.participants) && report.participants.length) {
            parts.push(`在场：${report.participants.slice(0, 5).join('、')}`);
        }
        if (report.beliefChanges) parts.push('知情判断 '+report.beliefChanges+' 项');
        if (report.profileUpdatedCount) parts.push('档案变化 '+report.profileUpdatedCount+' 项');
        if (report.relationUpdatedCount) parts.push('单向关系变化 '+report.relationUpdatedCount+' 项');
        if (report.addedGrants && report.saved!==false) parts.push(`补齐 ${report.addedGrants} 条知情记录`);
        if (report.reviewGaps) parts.push(`${report.reviewGaps} 项证据不足，保留原文`);
        if (report.commitmentUpdatedCount) parts.push('更新约定 ' + report.commitmentUpdatedCount + ' 条');
        if (report.chronicleSaved) {
            const chChars = Number(report.chronicleChars) || 0;
            parts.push(report.chronicleTruncated
                ? `合体纪要截断（已保底写入 ${chChars} 字并安排补齐）`
                : `已顺带写入每楼纪要${chChars ? `（${chChars} 字）` : ''}`);
        } else if (report.chronicleTruncated) {
            parts.push('合体纪要截断，已安排补齐');
        }
        if (report.refusedGrants > 0) parts.push(`未通过知情核验 ${report.refusedGrants} 条`);
        if (!writeAudit.rows.length && report.refusedEvidence?.length) {
            const example = report.refusedEvidence[0];
            parts.push(String(example.npcId || '角色') + ' · ' + example.issue);
        }
        if (!writeAudit.rows.length && Array.isArray(report.factSamples) && report.factSamples.length) {
            parts.push(`示例：${report.factSamples[0]}`);
        }
        const payload = {
            opType: 'ingest',
            floor,
            title: `${sourceLabel} · 第 ${floor} 楼`,
            summary: parts.join(' · '),
            stats: {
                ingestedFacts: report.ingestedFacts || 0,
                ...(writeAudit.rows.length && {writeAudit}),
                ...(report.diagnostics && {diagnostics:report.diagnostics}),
                ...(report.noNewFacts && { noNewFacts: true }),
                ...(report.chronicleSaved ? { chronicleSaved: true, chronicleChars: Number(report.chronicleChars) || 0 } : {}),
                ...(report.chronicleTruncated ? { chronicleTruncated: true } : {}),
                refusedGrants: report.refusedGrants || 0
            }
        };
        if (liveOp && !liveOp.settled) {
            liveOp.finish({ ...payload, status: (report.saved === false || report.partial) ? 'warn' : 'done' });
        } else {
            recordMemoryOp(chatId, payload);
        }
    }
    if (Array.isArray(report.tells) && report.tells.length > 0) {
        recordMemoryOp(chatId, {
            opType: 'tell',
            floor,
            title: `知情传递 · 第 ${floor} 楼`,
            summary: report.tells.map(t => `${t.from} → ${t.to}${t.isFalseRumor ? '(谣言)' : ''}`).join('；'),
            stats: { tellCount: report.tells.length }
        });
    }
}
const generationStages = {
    prepare:'发送准备', graph:'建图', profiles:'角色建档', judge:'召回评分',
    recall:'记忆检索', compose:'组装提示词', check:'请求校验', after:'校验后等待'
};

export function startGenerationTrace(ctx, player = null) {
    const start = nowMs();
    const chatId = ctx?.chatId;
    const rows = ctx?.chat;
    const first = rows?.[0];
    // The selected alternative is a branch identifier. The contents of #0
    // are entirely under the host's control while it assembles the request.
    const openingSwipe = first && !first.is_user && !first.is_system &&
        rows.findLastIndex(row => row && !row.is_user && !row.is_system) === 0
        ? (first.swipe_id ?? 0) : null;
    return { chatId, start, since:start, times:{}, phase:'prepare',
        floor:rows?.at(-1)?.is_user ? rows.length : null, openingSwipe, player, waiting:false };
}

export function enterGenerationPhase(trace, phase) {
    if (!trace || trace.stopped || trace.phase === phase) return;
    const now = nowMs();
    trace.times[trace.phase] = (trace.times[trace.phase] || 0) + Math.max(0, now - trace.since);
    trace.phase = phase;
    trace.since = now;
}

export function setTurnActivity(chatId, phase) {
    jobState.turnActivity = phase ? {chatId, phase} : null;
    if (jobState.preparingGeneration?.waiting && jobState.preparingGeneration.chatId === chatId) {
        enterGenerationPhase(jobState.preparingGeneration, phase || 'prepare');
    }
}

// Persist only fixed labels, locally generated reasons, floors and durations.
// Never put the live player row, request, exception or provider data in a trace.
export function generationStats(trace, source = '', reason = '') {
    if (!trace) return;
    const now = nowMs();
    const times = {...trace.times};
    times[trace.phase] = (times[trace.phase] || 0) + Math.max(0, now - trace.since);
    const duration = ms => formatSeconds(ms);
    const label = {haro:'哈啰主动拦截', host:'酒馆停止事件', wait_timeout:'哈啰等待超时'}[source];
    const stop = label ? label + ' · ' + generationStages[trace.phase] : '';
    const lines = [
        Number.isInteger(trace.floor) && '目标楼层 #' + trace.floor,
        stop || (trace.phase === 'after' ? '哈啰已完成请求校验' : '尚未核对最终请求'),
        reason,
        trace.openingNote,
        trace.flowNote,
        trace.precisionNote,
        trace.verifyNote,
        ...(trace.timeouts || []),
        '已观察耗时 ' + duration(Math.max(0, now - trace.start)),
        ...Object.entries(times).filter(([stage]) => stage !== 'after' || source)
            .map(([stage, ms]) => generationStages[stage] + ' ' + duration(ms))
    ];
    return {source, stop, reason, diagnostics:lines.filter(Boolean).join('\n')};
}

// A recoverable API timeout is not a cancellation of the main request.
export function noteTurnTimeout(chatId, task, floor) {
    const trace = jobState.preparingGeneration;
    if (!trace?.waiting || trace.chatId !== chatId || trace.stopped) return;
    (trace.timeouts ??= new Set()).add(task + (Number.isInteger(floor) ? ' #' + floor : '') + ' 接口超时，详见操作记录');
}

export function stopBeforeRecall(trace, source, reason) {
    if (trace.stopped) return;
    trace.stopped = true;
    traceFlow(source === 'host' ? 'stopped':'blocked',trace.floor,{},true,trace.chatId);
    const stats = generationStats(trace, source, reason);
    recordMemoryOp(trace.chatId, {opType:'generation_stop', floor:trace.floor, title:stats.stop, summary:reason, stats});
    refreshMemoryPanel();
}

// These labels also appear in operation history. Never copy an exception,
// provider error body, endpoint or model response into that history.
export function silentFailureReason(err, stage, http) {
    if (stage === 'save') return '本地图谱保存失败';
    if (stage === 'write') return '本地图谱写入失败';
    if (err?.code === 'SILENT_INVALID') return '返回内容无法解析';
    const message = String(err?.message || '');
    if (err?.code === 'TIMEOUT' || err?.code === 'TURN_TIMEOUT' || err?.name === 'TimeoutError' || /timeout|timed out|超时/i.test(message)) return '请求超时';
    if (stage === 'validate') return '建图数据校验失败';
    if (stage === 'decode' || err?.code === 'INVALID_JSON') return err?.code === 'MODEL_REFUSAL' ? '模型拒答' : '返回内容无法解析或校验';
    if (stage !== 'request') return '建图准备失败';
    const status = err?.status ?? http;
    if (Number.isInteger(status) && status >= 400 && status < 600) {
        const hint = {
            400:'检查模型和请求参数', 401:'核对密钥是否已保存或解锁', 403:'检查访问权限',
            404:'检查接口地址和模型名', 408:'请求超时', 413:'请求过长', 429:'检查限流或额度', 504:'网关超时'
        }[status] || (status >= 500 ? '服务暂不可用' : '请求被拒绝');
        const label = err.code === 'PROVIDER_ERROR' ? '错误码' : 'HTTP';
        return `副接口 ${label} ${status}，${hint}`;
    }
    if (err?.code === 'MODEL_OUTPUT_LIMIT') return '副接口输出达到上限，建图数据不完整';
    if (err?.code === 'MODEL_REASONING_ONLY' || /仅返回思考/.test(message)) return '副模型只返回了思考内容';
    if (err?.code === 'MODEL_REFUSAL') return '副模型拒绝生成';
    if (/思考链占满/.test(message)) return '接口未返回可用文本，请检查模型输出上限';
    if (/CORS/i.test(message)) return '接口连接失败，请检查网络和跨域设置';
    if (/未返回文本|返回为空/.test(message)) return '副接口未返回文本';
    if (/无效 JSON/.test(message)) return '副接口响应格式错误，检查地址和协议';
    if (/Failed to fetch|NetworkError|Load failed|fetch failed/i.test(message)) return '副接口连接失败，检查网络和跨域设置';
    if (/^API 地址|^请选择|^请填写模型|未提供所选连接档/.test(message)) return '副接口配置无效，请检查连接设置';
    return '副接口请求失败，请测试连接';
}

// Only these diagnostic lines are copied by the panel. Never concatenate an
// upstream message, connection config, prompt, generated text or chat ID.
export function apiDiagnosticLines(info) {
    const route = {openai:'OpenAI 兼容',google:'Google 原生','rerank-api':'专业精排 (/v1/rerank)',profile:'酒馆连接档',tavern:'酒馆主模型'}[info.protocol];
    const usage = [['输入',info.input],['输出',info.output],[info.reasoningIncluded?'其中思考':'思考',info.reasoning],['总计',info.total]]
        .filter(([,n])=>Number.isSafeInteger(n)).map(([label,n])=>label+' '+n);
    const fields = [route, info.stream ? '流式传输' : null, info.jsonMode ? 'JSON 模式' : null,
        typeof info.temperature === 'number' ? '温度 ' + info.temperature : null, info.model,
        info.limit ? '上限 '+info.limit+' tokens（'+(info.custom?'自定义':'任务默认')+'）'
        : info.limit === null ? '输出上限由接口决定' : null];
    const request = [info.promptChars != null && '提示 '+info.promptChars+' 字符',
        info.responseChars != null && '返回文本 '+info.responseChars+' 字符',
        Number.isSafeInteger(info.rerankDocs) && '精排候选 '+info.rerankDocs+' 条',
        '耗时 '+formatSeconds(info.elapsed), info.timeoutMs && '时限 '+formatSeconds(info.timeoutMs)];
    const response = [info.http && 'HTTP '+info.http, info.finish && '结束原因 '+info.finish,
        info.providerCode, info.parameter && '参数 '+info.parameter,
        Number.isSafeInteger(info.retryAfterMs) && '建议等待 '+Math.ceil(info.retryAfterMs/1000)+' 秒'];
    const lines = [fields,request,response].map(row=>row.filter(Boolean).join(' · ')).filter(Boolean);
    if (info.thinking) lines.push(info.thinking);
    if (info.stream && Number.isSafeInteger(info.streamEvents) && info.responseChars == null) {
        lines.push(`流式进度 · 已收 ${info.streamEvents} 帧 · 思考 ${info.streamReasoningChars || 0} 字 · 正文 ${info.streamContentChars || 0} 字`);
    }
    const twinTail = {
        plugin:'已提交插件通道，接管或放行以双马尾白名单和日志为准',
        inactive:'未检测到启用的外置插件模块，沿用原通道',
        direct:'按设置使用自定义副 API 直连',
        bypass:'前台精排默认跳过双马尾插件注入，直连精排接口',
        host:'沿用酒馆原通道，由宿主转发',
        probe:'连接测试不触发接管，请用实际回填或分析检查白名单',
        retry:'接口拒绝工具参数' + ([400,422].includes(info.twinTailStatus) ? '（HTTP '+info.twinTailStatus+'）' : '') + '，已用原请求直连重试一次'
    }[info.twinTail];
    if (typeof twinTail === 'string') lines.push('双马尾 · ' + twinTail);
    if (usage.length) lines.push('用量（tokens） '+usage.join(' · '));
    else if (info.protocol !== 'rerank-api') lines.push('未取得 token 用量');
    if (info.result) lines.push(info.result);
    if (info.finish === 'length' || info.finish === 'MAX_TOKENS' || info.finish === 'max_tokens' || info.finish === 'max_output_tokens') {
        lines.push('检查单次最大输出与模型上限，思考也可能占用额度。');
    }
    return lines.join('\n');
}

// For high-volume tasks keep the normal operation log concise. Failed calls
// and connection tests always get diagnostics. Debug mode adds successful calls.
export async function traceApiCall(task, ctx, run, floor = null, probe = false) {
    const chatId = ctx?.chatId;
    const info = {};
    const start = nowMs();
    let failure;
    try {
        const value = await run(info);
        if (!probe && typeof value === 'string') info.responseChars = value.length;
        return value;
    } catch (err) {
        failure = err;
        throw err;
    } finally {
        if (chatId && chatId===currentChatId() && failure?.name!=='AbortError' && !probe) {
            const stage=({'智能补档':'profileReviewApi','世界书建档':'loreApi','召回评分':'judgeApi','阶段结晶':'episodeApi'})[task] || 'backfillApi';
            info.elapsed=Math.round(nowMs()-start);
            traceFlow(stage,floor,apiFlowFields(info,failure),!!failure,chatId);
        }
        if (chatId && chatId === currentChatId() && failure?.name !== 'AbortError' &&
            (failure || probe || getSettings().debugLog)) {
            info.elapsed = Math.round(nowMs()-start);
            info.retryAfterMs = failure?.retryAfterMs;
            const result = failure ? silentFailureReason(failure,info.decoding ? 'decode' : 'request',info.http)
                : probe ? '连接成功' : '接口已返回';
            if (result.endsWith('超时') && (task === '世界书建档' || task === '召回评分')) noteTurnTimeout(chatId, task, floor);
            recordMemoryOp(chatId, {
                opType:failure ? 'api_failed' : 'api_request',floor,title:task,summary:result,
                stats:{diagnostics:[task, result, apiDiagnosticLines(info)].join('\n')}
            });
        }
    }
}

export function turnDiagnostics(job, reason, report) {
    const stage = {prepare:'准备', request:'接口请求', validate:'解析校验', write:'图谱写入', save:'图谱保存'};
    const action = job.patching ? '局部补缺' : '整楼提取';
    const swipe = Number.isSafeInteger(job.swipe) && job.swipe >= 0 ? ' · 第 '+(job.swipe+1)+' 个回复' : '';
    const heading = ['T'+traceId(job.floor,job.swipe,job.stamp).toString(36).toUpperCase(),'第 '+job.floor+' 楼'+swipe,job.mode,job.manualRetry?'手动重试':'自动建图',action];
    const lines = [heading.join(' · '),
        '正文 '+job.bodyChars+' 字符 · 用户输入 '+job.userChars+' 字符 · 合计 '+formatSeconds(nowMs()-job.start)];
    lines.push('排队 '+formatSeconds(job.queueMs || 0)+' · 尝试 '+(job.attempt || 1)+' · 远程请求 '+(job.callCount || 0)+' 次');
    if (reason) {
        const at = job.stage === 'request' && job.received ? '接口响应' : stage[job.stage];
        lines.push('失败阶段 '+at+' · '+reason);
    }
    if (report) {
        lines.push((report.partial ? '提取不完整' : '已保存')+' · 写入 '+(report.ingestedFacts || 0)+' 条事实'+
            (report.rejectedFacts ? ' · 过滤原句不符事实 '+report.rejectedFacts+' 条' : '')+' · 拒绝 '+
            (report.refusedGrants || 0)+' 项授权 · 未证实 '+(report.reviewGaps || 0)+' 项');
    }
    return [lines.join('\n'),...job.calls].join('\n\n');
}

export function setMemoryProgress(text, skipSummary = '') {
    panelState.memoryProgress = text;
    const summaryText = skipSummary ? `${text} · 跳过：${skipSummary}` : text;
    const liveOp = archiveState.backfillJob?._liveOp;
    if (liveOp && !liveOp.settled) {
        liveOp.update({ summary: summaryText });
    }
    // The memory center has a separate skip hint. The sidebar has one line.
    jQuery('#eg_backfill_progress').text(summaryText);
    refreshMemoryPanel();
    uiHooks.syncHaroFab();
}
