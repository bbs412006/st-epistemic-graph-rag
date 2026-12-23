export const TRANSAM_GRAPH_RAG_MARKER = '[TRANS-AM GRAPH RAG MEMORY REQUEST]';
export const TRANSAM_BIG_SUMMARY_MARKER = '[TRANS-AM BIG SUMMARY REQUEST]';
export const HARO_MEMORY_MARKER = '[HARO CHARACTER KNOWLEDGE]';
export const TRANSAM_BIG_SUMMARY_KEY = 'ta_big_summary_v1';
export const HARO_PRESET_ENTRY_ID = 'ta-haro-memory';

// One rule for the preset's prompt-only regex, offline upgrade and Haro's
// continuity check. Do not discard ordinary parentheticals or code samples.
const code = /(```[\s\S]*?(?:```|$)|`[^`\r\n]*`)/.source;
const label = /[ \t]*(?:自纠|自检|自我纠正|自我纠错|草稿修正|草稿自检|文风自检|文风检查|禁词检查|禁词审查|禁词自检|字数检查|手性检查|写手注|作者注|编按|SELF[- ]?(?:CHECK|CORRECTION)|WORD[- ]?CHECK|SUBSTRING[- ]?CHECK|BANNED[- ]?(?:WORD|PHRASE)[- ]?CHECK|AVOID[- ]?LIST)[ \t]*[:：]/.source;
const body = /[^()（）\[\]【】\r\n<>]{1,400}/.source;
const notes = [['（', '）'], ['\\(', '\\)'], ['【', '】'], ['\\[', '\\]']]
    .map(([start, end]) => start + label + body + end);
const historyNotes = new RegExp([code, ...notes].join('|'), 'gi');
export const HISTORY_NOTE_REGEX = historyNotes.toString();

// TRANS-AM normally restores the prefix before persistence. A stream or
// an old export can retain tw_ or tw<salt>_. Normalize only known labels,
// always on a working copy. Signatures and swipe keys use the original.
const transAmPrefix = /(?:ta|tw(?:[a-z0-9]{2,4})?)_/.source;
const deltaName = transAmPrefix + 'graph_delta';
// Share the same token boundaries between the host's display regex, outgoing
// cleanup and the graph reader. A complete JSON string can contain literal
// examples of any tag. A damaged graph must not swallow the next scene.
const left = /(?:<{1,2}|＜{1,2}|&(?:amp;){0,4}(?:lt|it|#0*60|#x0*3c);)/.source;
const right = /(?:>{1,2}|＞{1,2}|&(?:amp;){0,4}(?:gt|#0*62|#x0*3e);)/.source;
const graphName = `(?:${deltaName}|graph_op)`;
const startTag = name => String.raw`${left}${name}(?=[\s/]|${right})(?:\s[^<>＜＞\r\n]{0,512}?)?`;
const endTag = name => String.raw`${left}\/${name}\s*${right}`;
const boundary = String.raw`${left}(?:${graphName}|${transAmPrefix}(?:zh|source|record|resolve|choices|plan|hub|status|npc_inner|inner)|UpdateVariable|\/(?:${transAmPrefix}(?:plan|inner|npc_inner|record)|think|thinking|thought))(?=[\s/]|${right})`;
const jsonString = /"(?:[^"\\\r\n]|\\[^\r\n])*"/.source;
const brokenQuote = /"(?!(?:[^"\\\r\n]|\\[^\r\n])*")/.source;
function graphPattern(name) {
    const close=endTag(name);
    // Disjoint branches keep long, truncated streams linear in size.
    const body=String.raw`(?:${jsonString}|${brokenQuote}|(?!${close}|${boundary})[^"])*`;
    return String.raw`${startTag(name)}(?:\/${right}|${right}${body}(?:${close}|(?=${boundary}|$)))`;
}
const graphBlock=`(?:${graphPattern(deltaName)}|${graphPattern('graph_op')})`;
export const GRAPH_BLOCKS_RE = new RegExp(graphBlock, 'gi');
export const GRAPH_STRIP_RE = new RegExp(String.raw`\s{0,64}` + graphBlock, 'gi');
export const GRAPH_END_RE = new RegExp(endTag(deltaName), 'gi');
export const GRAPH_OPEN_RE = new RegExp(String.raw`${left}${graphName}(?=[\s/]|${right})`, 'i');
const graphStart = new RegExp(String.raw`^${startTag('('+graphName+')')}(\/?)${right}`,'i');
const graphEnd = new RegExp(endTag(graphName)+'$','i');

// Only normalise the outside delimiters on a copy. Never decode entities
// inside quotes, change a saved chat row, or invent a missing closing tag.
export function normalizeGraphMarkup(text) {
    if (typeof text !== 'string' || !GRAPH_OPEN_RE.test(text)) return text;
    return text.replace(GRAPH_BLOCKS_RE,block=>{
        const open=graphStart.exec(block);
        if (!open) return block;
        const name=open[1].toLowerCase()==='graph_op'?'graph_op':'ta_graph_delta';
        if (open[2]) return '<'+name+'/>';
        return '<'+name+'>'+block.slice(open[0].length).replace(graphEnd,'</'+name+'>');
    });
}

const knownLabel = /<(\/?)tw(?:[a-z0-9]{2,4})?_(plan|zh|source|speech_src|speech_zh|speech_en|time|status|hub|record|user_record|npc_inner|inner|mind|choices|choice|roll_pool|dice_settled|plot|bond|fun|explore|resolve|noise_pad|graph_delta)(?=[\s/>])/gi;

export function restoreTransAmLabels(text) {
    if (typeof text !== 'string' || !/<\/?tw/i.test(text)) return text;
    return text.replace(knownLabel, '<$1ta_$2');
}

// Decode label boundaries before looking for hidden panels in the source.
// Keep calendar tags here: calendar extraction needs their original position.
export function normalizeTransAmTagsAndNotes(text) {
    return restoreTransAmLabels(text
        .replace(/(?<!\x60)(?:<|＜|&(?:amp;)*(?:lt|it|#0*60|#x0*3c);)(\/?[\p{L}_][\p{L}\d_.:-]{0,63}(?:[ \t]+[^<>\r\n]{0,512}?)?\/?)(?:>|＞|&(?:amp;)*(?:gt|#0*62|#x0*3e);)/giu, '<$1>')
        .replace(historyNotes, '$1'));
}

// Comparison only. The TRANS-AM formatter can remove the time panel.
export function normalizeTransAmStoryMarkup(text) {
    return normalizeTransAmTagsAndNotes(text).replace(/<((?:ta|tw)_(?:noise_pad|time))\b[^>]*>[^<]*<\/\1\s*>/gi, '');
}

// A reluctant match stops at the first closing tag in nested inner panels.
// Consume the whole panel, including an unfinished tail, without changing the
// live row. Preserve only simple, well-formed panels for the ownership check.
export function stripPrivatePanels(text, checkOwner = false) {
    // A brief or a reasoning prefix can mention an opening tag literally.
    // Remove complete blocks before parsing private panels. Do not reset an
    // unfinished private panel at a story tag: it may itself contain <ta_zh>.
    text = text.replace(/<((?:ta|tw)_plan|thinking|think|thought|cot|\w+_cot)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    const tags = /<(\/?)((?:ta|tw)_(?:npc_inner|inner|mind|user_record))\b[^>]*>/gi;
    const stack = [];
    let start = 0, cursor = 0, simple = true, out = '';
    for (const m of text.matchAll(tags)) {
        const tag = m[2].toLowerCase();
        if (!m[1]) {
            if (stack.length === 0) {
                start = m.index;
                simple = checkOwner && tag.endsWith('_inner');
            } else {
                simple = false;
            }
            stack.push(tag);
        } else if (stack.at(-1) === tag) {
            stack.pop();
            if (stack.length) continue;
            const end = m.index + m[0].length;
            const body = text.slice(start, end);
            if (!simple || /\n\s*[^<>\r\n：:]{1,24}[：:]/.test(body)) {
                out += text.slice(cursor, start);
                cursor = end;
            }
        }
    }
    return out + text.slice(cursor, stack.length ? start : text.length);
}

function collectAccessibleWindows(env = globalThis) {
    const wins = [];
    const seen = new Set();
    const push = (w) => {
        if (!w || seen.has(w)) return;
        seen.add(w);
        wins.push(w);
    };
    push(env);
    try { if (env?.window) push(env.window); } catch { /* ignore */ }
    try { if (env?.window?.parent) push(env.window.parent); } catch { /* ignore */ }
    try { if (env?.window?.top) push(env.window.top); } catch { /* ignore */ }
    return wins;
}

export function getTransAmBridge(env = globalThis) {
    for (const w of collectAccessibleWindows(env)) {
        try {
            const b = w?.__taBridge__;
            if (b && typeof b === 'object' && Number(b.v) >= 1) return b;
        } catch { /* ignore */ }
    }
    return null;
}

function findTransAmKernel(env) {
    for (const w of collectAccessibleWindows(env)) {
        try {
            const kernel = w?.__taCoreKernel__;
            if (kernel) return kernel;
        } catch { /* ignore */ }
    }
    return null;
}

export function detectTransAmKernelEnv(env = globalThis) {
    return Boolean(findTransAmKernel(env));
}

// 1.5.0.3 让权后仍会发布 __taCoreKernel__。仅查询公开状态，不调用 syncCoexistence
// 或改动 fetch。外置 API 和完整 settings 不应进入面板、日志或持久化状态。
export function readTransAmKernelState(env = globalThis) {
    const kernel = findTransAmKernel(env);
    if (!kernel) return { detected: false, active: false, mode: 'absent' };
    let mode, action, externalVersion, version, installed, enabled;
    try {
        // 热切换后 getCoexistenceMode 可能仍是上一次的缓存。
        const live = kernel.getExternalCoexistence?.();
        mode = live?.mode;
        action = live?.action;
        externalVersion = live?.version;
    } catch { /* 回退到缓存的模式 */ }
    try {
        mode ||= kernel.getCoexistenceMode?.();
        if (!mode) mode = kernel.getExternalCoexistence || kernel.getCoexistenceMode ? 'unknown' : 'legacy';
    } catch { mode = 'unknown'; }
    try {
        const status = kernel.getStatus?.();
        version = kernel.version ?? status?.version;
        installed = status?.installed ?? kernel.installed;
        enabled = status?.settings?.pluginEnabled;
    } catch { /* 兼容无法读取状态的旧内核 */ }
    // 分工模式下，内核的 isMainGenerationRequest 仍单独接收 ta_graph_rag。
    const routesMemory = ['legacy', 'standalone', 'coexist_disabled', 'coexist_story_only'].includes(mode);
    return {
        detected: true,
        active: routesMemory && installed !== false && enabled !== false && (!action || action === 'takeover'),
        mode: typeof mode === 'string' ? mode : 'unknown',
        version: typeof version === 'string' ? version : '',
        externalVersion: typeof externalVersion === 'string' ? externalVersion : '',
        installed: typeof installed === 'boolean' ? installed : null,
        enabled: typeof enabled === 'boolean' ? enabled : null
    };
}

export function isTransAmFloorHidden(msg) {
    if (!msg || typeof msg !== 'object') return false;
    const swipe = msg.swipe_info?.[msg.swipe_id ?? 0];
    return [msg, msg.extra, swipe, swipe?.extra].some(meta =>
        meta?.transam_summary_hidden === true || Boolean(meta?.[TRANSAM_BIG_SUMMARY_KEY]?.batch));
}

export function detectTransAmPresence(ctx = null, env = globalThis) {
    const bridge = getTransAmBridge(env);
    let live = bridge;
    if (typeof bridge?.getSnapshot === 'function') {
        try {
            const snap = bridge.getSnapshot();
            if (snap && typeof snap === 'object') live = snap;
        } catch { /* ignore */ }
    }
    const kernel = readTransAmKernelState(env);
    const kernelDetected = kernel.detected;
    const hasBigSummaryMeta = Boolean(ctx?.chatMetadata?.[TRANSAM_BIG_SUMMARY_KEY]);
    const hasWindowMark = Array.isArray(ctx?.chat) && ctx.chat.some(m =>
        isTransAmFloorHidden(m) || Boolean(m?.extra?.transam_history_window)
    );
    const detected = Boolean(bridge || kernelDetected || hasBigSummaryMeta || hasWindowMark);
    const historyFloors = Number.isInteger(live?.historyFloors) && live.historyFloors >= 0
        ? live.historyFloors
        : null;
    const modules = live?.modules && typeof live.modules === 'object' ? { ...live.modules } : {};
    return {
        detected,
        live: Boolean(bridge || kernelDetected),
        patched: Boolean(bridge),
        bridge,
        kernelDetected,
        kernel,
        hasBigSummaryMeta,
        hasWindowMark,
        presetVersion: typeof live?.presetVersion === 'string' ? live.presetVersion : '',
        activeTier: typeof live?.activeTier === 'string' ? live.activeTier : '',
        narrationPov: ['first','second','third'].includes(live?.narrationPov) ? live.narrationPov : '',
        tierColor: typeof live?.tierColor === 'string' ? live.tierColor : '',
        mvuMode: typeof live?.mvuMode === 'string' ? live.mvuMode : '',
        historyFloors,
        historyUi: live?.historyUi === true,
        historyFold: typeof live?.historyFold === 'boolean' ? live.historyFold : null,
        historyStepped: typeof live?.historyStepped === 'boolean' ? live.historyStepped : null,
        historyShowRecord: typeof live?.historyShowRecord === 'boolean' ? live.historyShowRecord : null,
        modules,
        busy: Boolean(live?.busy),
        haroRuleEnabled: Boolean(modules.haroMemory),
        timelineEnabled: Boolean(modules.timeline),
        historyWindowEnabled: Boolean(modules.historyWindow),
        // Use the current script's own window calculation, never a saved chat flag.
        recentWindowStart: live?.capabilities?.floorAnnotation && modules.historyWindow
            ? env?.document?.[Symbol.for('transam.history.window')]?.recentWindowStart : undefined,
        bigSummaryEnabled: Boolean(modules.bigSummary),
        epistemicGateEnabled: Boolean(modules.epistemicGate),
        pendingLedgerEnabled: Boolean(modules.pendingLedger),
        characterContinuityEnabled: Boolean(modules.characterContinuity),
        cotBriefEnabled: Boolean(modules.cotBrief)
    };
}

export function publishHaroBridge(api, env = globalThis) {
    const payload = { v: 1, ...api };
    if (typeof api.isBusy === 'function') Object.defineProperty(payload, 'busy', { enumerable:true, get:api.isBusy });
    for (const w of collectAccessibleWindows(env)) {
        try {
            w.__haroMemory__ = payload;
        } catch { /* ignore */ }
    }
    return payload;
}

export function dispatchBridgeEvent(name, detail = {}, env = globalThis) {
    for (const w of collectAccessibleWindows(env)) {
        try {
            if (typeof w?.dispatchEvent === 'function' && typeof w?.CustomEvent === 'function') {
                w.dispatchEvent(new w.CustomEvent(name, { detail }));
                return true;
            }
        } catch { /* ignore */ }
    }
    return false;
}

export function subscribeTransAmEvents(handlers = {}, env = globalThis) {
    const unsubs = [];
    const bridge = getTransAmBridge(env);
    const events = [
        'transam:big-summary-batch',
        'transam:summary-invalidated',
        'transam:tier-change',
        'transam:history-fold-change',
        'transam:history-change',
        'transam:busy-change'
    ];
    // #17 + 第二轮#13 去重：绑定发布者实例 ID 并限制短时去重窗口，避免重载三红预设序号归零后吞掉新事件
    const recentDeliveries = new Map();
    const DEDUP_WINDOW_MS = 1500;
    const dispatchOnce = (evt, fn, detail) => {
        const payload = detail && typeof detail === 'object' ? detail : {};
        const now = Date.now();
        let dedupKey = '';
        if (payload._taBridgeEvtId != null) {
            const inst = payload._taBridgeInstanceId ? String(payload._taBridgeInstanceId) : 'default';
            dedupKey = `${evt}#${inst}#id:${payload._taBridgeEvtId}`;
        } else {
            try {
                dedupKey = `${evt}#body:${JSON.stringify(payload)}`;
            } catch {
                dedupKey = `${evt}#raw:${String(payload)}`;
            }
        }
        const prevAt = recentDeliveries.get(dedupKey);
        const windowMs = payload._taBridgeEvtId != null ? DEDUP_WINDOW_MS : 80;
        if (prevAt !== undefined && now - prevAt < windowMs) {
            return;
        }
        recentDeliveries.set(dedupKey, now);
        if (recentDeliveries.size > 120) {
            const cutoff = now - 5000;
            for (const [k, ts] of recentDeliveries) {
                if (ts < cutoff) recentDeliveries.delete(k);
            }
            if (recentDeliveries.size > 120) {
                recentDeliveries.delete(recentDeliveries.keys().next().value);
            }
        }
        fn(payload);
    };
    for (const evt of events) {
        const fn = handlers[evt];
        if (typeof fn !== 'function') continue;
        if (typeof bridge?.on === 'function') {
            try {
                const off = bridge.on(evt, (detail) => dispatchOnce(evt, fn, detail));
                if (typeof off === 'function') unsubs.push(off);
            } catch { /* ignore */ }
        }
        for (const w of collectAccessibleWindows(env)) {
            if (typeof w?.addEventListener !== 'function') continue;
            const listener = (e) => dispatchOnce(evt, fn, e?.detail ?? {});
            try {
                w.addEventListener(evt, listener);
                unsubs.push(() => {
                    try { w.removeEventListener?.(evt, listener); } catch { /* ignore */ }
                });
            } catch { /* ignore */ }
            break;
        }
    }
    return () => {
        recentDeliveries.clear();
        for (const off of unsubs) {
            try { off(); } catch { /* ignore */ }
        }
    };
}

/**
 * 精确识别纯删楼（含单楼、连续多楼、多选不连续多楼）。
 * 若 newStamps 是 prevStamps 的严格子序列，返回 exact: true 及所有被删楼层的升序下标；
 * 若出现中间改写或新增，返回 exact: false 及首个差异点 firstDiffIdx。
 */
export function computeDeletedFloorIndices(prevStamps, newStamps) {
    const prev = Array.isArray(prevStamps) ? prevStamps : [];
    const next = Array.isArray(newStamps) ? newStamps : [];
    const prevLen = prev.length;
    const nextLen = next.length;

    let prefix = 0;
    while (prefix < prevLen && prefix < nextLen && prev[prefix] === next[prefix]) {
        prefix++;
    }

    if (prevLen === nextLen && prefix === prevLen) {
        return { exact: true, deleted: [], firstDiffIdx: prevLen };
    }

    if (nextLen >= prevLen) {
        return { exact: false, deleted: [], firstDiffIdx: prefix };
    }

    if (nextLen === 0) {
        const deleted = [];
        for (let i = 0; i < prevLen; i++) deleted.push(i);
        return { exact: true, deleted, firstDiffIdx: 0 };
    }

    // 第二轮#3: 在全数组上做 O(N) 左右贪心子序列对齐；唯一对齐充要条件为每项 leftMatch[k] === rightMatch[k]，
    // 若前后缀或中间存在重复消息歧义，返回 exact:false, ambiguous:true 并在最早可能分歧处退回安全截断重建
    const leftMatch = new Array(nextLen);
    let li = 0;
    for (let k = 0; k < nextLen; k++) {
        const target = next[k];
        while (li < prevLen && prev[li] !== target) li++;
        if (li >= prevLen) return { exact: false, deleted: [], firstDiffIdx: prefix };
        leftMatch[k] = li++;
    }
    const rightMatch = new Array(nextLen);
    let ri = prevLen - 1;
    for (let k = nextLen - 1; k >= 0; k--) {
        const target = next[k];
        while (ri >= 0 && prev[ri] !== target) ri--;
        if (ri < 0) return { exact: false, deleted: [], firstDiffIdx: prefix };
        rightMatch[k] = ri--;
    }
    for (let k = 0; k < nextLen; k++) {
        if (leftMatch[k] !== rightMatch[k]) {
            return {
                exact: false,
                ambiguous: true,
                deleted: [],
                firstDiffIdx: Math.min(prefix, leftMatch[k])
            };
        }
    }
    const keptSet = new Set(leftMatch);
    const deleted = [];
    for (let i = 0; i < prevLen; i++) {
        if (!keptSet.has(i)) deleted.push(i);
    }
    return { exact: true, deleted, firstDiffIdx: prefix };
}

export function extractTransAmTimeFromText(text) {
    if (typeof text !== 'string' || !text.trim()) return '';
    text = restoreTransAmLabels(text);
    // 1. 优先读 <ta_time> / <tw_time>
    const timeMatches = [...text.matchAll(/<(?:ta|tw)_time\b[^>]*>\s*([^<>\r\n]+?)\s*<\/(?:ta|tw)_time\s*>/gi)];
    if (timeMatches.length) {
        const last = timeMatches[timeMatches.length - 1][1]?.trim();
        if (last) return last;
    }
    // 2. 退回读 <ta_record> 中明确的时间区段（如 "第1天 14:00—14:20" 或 "2026/05/03 周日 21:30"）
    const recMatch = text.match(/<(?:ta|tw)_record\b[^>]*>([\s\S]*?)<\/(?:ta|tw)_record\s*>/i);
    if (recMatch) {
        const rec = recMatch[1];
        const mFull = rec.match(/(\d{4}[\/\-年]\d{1,2}[\/\-月]\d{1,2}日?(?:\s*周[一二三四五六日天])?(?:\s+\d{1,2}:\d{2})?)/);
        if (mFull) return mFull[1].trim();
        const mDay = rec.match(/(第\s*[〇零一二三四五六七八九十百千万\d]+\s*[天日](?:[·•\s]+(?:\d{1,2}:\d{2}|凌晨|清晨|早上|上午|正午|中午|午后|下午|傍晚|黄昏|夜里|夜晚|雨夜|深夜|午夜))?)/);
        if (mDay) return mDay[1].trim();
    }
    return '';
}

/**
 * 合并连续的不在场历史隔离占位，减少重复 token 消耗，并统一为【…】样式。
 */
export function mergeConsecutiveAbsentPlaceholders(chat, resolvedNpc) {
    if (!Array.isArray(chat) || chat.length === 0) return 0;
    const absentRe = /^(?:\[第(\d+)楼历史隔离：该事件发生时\s*(.+?)\s*不在场，无现场记忆\]|【第(\d+)楼(?:历史隔离)?：(.+?)\s*不在场，无现场记忆】)$/;
    const out = [];
    let mergedCount = 0;

    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        const text = typeof msg?.mes === 'string' ? msg.mes.trim() : '';
        const match = text.match(absentRe);
        if (!match) {
            out.push(msg);
            continue;
        }
        const floor = Number(match[1] ?? match[3]);
        const npc = (match[2] ?? match[4] ?? resolvedNpc ?? '').trim();
        const prev = out[out.length - 1];
        // 第二轮#19: 仅当楼层号严格相邻（floor === prev.end + 1）才合并，防止跨过隐藏/裁剪楼层误宣称中间楼层不在场
        if (
            prev &&
            prev.__haroAbsentRange &&
            prev.__haroAbsentRange.npc === npc &&
            prev.is_user === msg.is_user &&
            floor === prev.__haroAbsentRange.end + 1
        ) {
            prev.__haroAbsentRange.end = floor;
            prev.__haroAbsentRange.count += 1;
            const { start, end } = prev.__haroAbsentRange;
            prev.mes = start === end
                ? `【第${start}楼历史隔离：${npc} 不在场，无现场记忆】`
                : `【第${start}–${end}楼历史隔离：${npc} 不在场，无现场记忆】`;
            mergedCount++;
        } else {
            const copy = {
                ...msg,
                mes: `【第${floor}楼历史隔离：${npc} 不在场，无现场记忆】`,
                __haroAbsentRange: { start: floor, end: floor, npc, count: 1 }
            };
            out.push(copy);
        }
    }

    for (const item of out) {
        if (item && '__haroAbsentRange' in item) delete item.__haroAbsentRange;
    }

    if (out.length !== chat.length || mergedCount > 0) {
        chat.splice(0, chat.length, ...out);
    } else {
        for (let i = 0; i < out.length; i++) chat[i] = out[i];
    }
    return mergedCount;
}

/**
 * K5/H5：出站前对含三红附属块的消息做角色视角收口：
 * - 移除非当前角色的人物内心块（<ta_npc_inner> / <ta_inner>）
 * - 对受限/不在场楼层的 <ta_record> 替换为角色视角版，防止全知小结泄密
 */
export function sanitizeTransAmBlocksForNpc(content, { npcId = '', npcNames = [], visibleLines = null, isAbsent = false, isRestricted = false, isSoloOwnFloor = false, floor = null } = {}) {
    if (typeof content !== 'string' || !content) return content;
    const ownNames = new Set(
        [npcId, ...(Array.isArray(npcNames) ? npcNames : [])]
            .filter(n => typeof n === 'string' && n.trim())
            .map(n => n.trim().toLowerCase())
    );
    let next = restoreTransAmLabels(content);

    // 1. 移除非本人的 <ta_npc_inner> 与 <ta_inner>：
    //    - 有显式属性或说话人前缀时严格按归属匹配；
    //    - 适配 v1.4.1.2 无前缀内嵌 <ta_inner>：仅在图谱明确记录该楼只有当前角色一人在场（isSoloOwnFloor && !isAbsent）时放行无前缀 <ta_inner>，
    //      多人场、未知在场或不在场楼层一律保守剥离；<ta_npc_inner> 始终要求显式归属。
    const makeStripForeignInner = (allowUnattributedOwn) => (full, tag, attrs, body) => {
        if (!ownNames.size) return '';
        const attrMatch = String(attrs || '').match(/\b(?:name|character|of|speaker|npc)\s*=\s*["']([^"']+)["']/i);
        if (attrMatch) {
            const owner = attrMatch[1].trim().toLowerCase();
            return ownNames.has(owner) ? full : '';
        }
        const trimmed = String(body || '').trim();
        const leadMatch = trimmed.match(/^(?:[【\[]\s*)?([^\s：:【\[\]()（）<>\r\n]{1,24})\s*(?:[】\]]\s*)?[：:]/);
        if (leadMatch) {
            const owner = leadMatch[1].trim().toLowerCase();
            return ownNames.has(owner) ? full : '';
        }
        return allowUnattributedOwn ? full : '';
    };
    const allowSoloInline = Boolean(isSoloOwnFloor && !isAbsent && ownNames.size > 0);
    next = next.replace(/<((?:ta|tw)_npc_inner)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi, makeStripForeignInner(false));
    next = next.replace(/<((?:ta|tw)_inner)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi, makeStripForeignInner(allowSoloInline));

    // 2. 若本楼对当前角色不在场或含受限秘密：
    //    - 剥离 <ta_plan>/<tw_plan>（适配 v1.5.0.1 思维链 [THINK] 与创作简报：三红正则 minDepth=2 会保留最近1楼 <ta_plan>，须防止全知推演泄密）
    //    - 重写 <ta_record> 为角色视角版，防止全知小结泄密
    if (isAbsent || isRestricted) {
        next = next.replace(/<((?:ta|tw)_plan)\b[^>]*>[\s\S]*?<\/\1\s*>[ \t]*(?:\r?\n)?/gi, '');
        const hasRecord = /<(?:ta|tw)_record\b[^>]*>[\s\S]*?<\/(?:ta|tw)_record\s*>/i.test(next);
        if (hasRecord) {
            let replacementBody;
            if (isAbsent) {
                replacementBody = Number.isInteger(floor)
                    ? `【第${floor}楼：${npcId || '当前角色'} 不在场，无现场记忆】`
                    : `【${npcId || '当前角色'} 不在场，无现场记忆】`;
            } else if (Array.isArray(visibleLines) && visibleLines.length) {
                replacementBody = `【历史摘要（${npcId || '当前角色'}视角）】\n${visibleLines.join('\n')}`;
            } else {
                replacementBody = `【历史摘要（${npcId || '当前角色'}视角）】\n该段细节对当前角色不可见。`;
            }
            // #12: 使用替换回调函数确保字面量插入，防止事实文本中的 $& / $1 等模式被展开回泄受限原文
            const literalReplacement = `<ta_record>${replacementBody}</ta_record>`;
            next = next.replace(
                /<((?:ta|tw)_record)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
                () => literalReplacement
            );
        }
    }

    return next;
}

/**
 * 估算单段文本 token 数量（中文字约 0.7–1 token，ASCII 词约 1.3 token）。
 */
export function estimateTokens(text) {
    if (typeof text !== 'string' || !text) return 0;
    const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    const rest = text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ');
    const asciiWords = (rest.match(/[A-Za-z0-9_]+/g) || []).length;
    const punct = Math.max(0, rest.replace(/\s+/g, '').length - asciiWords * 4);
    return Math.ceil(cjk * 0.9 + asciiWords * 1.3 + punct * 0.4);
}
