// Haro runtime · Persona, message, selected response and story evidence identity.
import { GRAPH_BLOCKS_RE, GRAPH_END_RE, detectTransAmPresence } from './transam_bridge.js';
import { extractQueryFloorText } from './story_filter.js';
import { floorStamp, hasManualHideMark, rowData } from './floor_source.js';
import { GHOST_HIDE_META_KEY } from './ghost_hide.js';
import { pairedPlayer } from './turn_identity.js';
import { clearGenerationPrompts, currentStoryFilter, getSettings } from './runtime_config.js';
import { buildState, promptState, recoveryHooks, scoreHooks, scoreState, storeState } from './runtime_state.js';
import { resetTurnQueue } from './turn_lifecycle.js';
import { getContext } from '../../../extensions.js';
import * as hostScript from '../../../../script.js';
import { graph } from './runtime_session.js';
import { readTurnDeltas } from './graph_ingest.js';

export function inlineSignature(text) {
    const blocks = text?.match?.(GRAPH_BLOCKS_RE);
    return blocks?.length ? floorStamp({ mes: blocks.join('') }) : '';
}
export function proseSignature(text) {
    return floorStamp({ mes: extractQueryFloorText({ mes: text || '' }).text });
}

// Automatic archival can complete between receipt and commit. Never start a new
// provider request for a hidden reply, or treat manual /hide as automatic archival.
export function canReadRealtimeReply(msg, allowArchived = false) {
    if (!msg || msg.is_user || msg.extra?.type === 'narrator' || hasManualHideMark(msg)) return false;
    if (!msg.is_system && !msg.is_hidden) return true;
    if (!allowArchived) return false;
    const swipe = msg.swipe_info?.[msg.swipe_id ?? 0];
    const flags = [msg, msg.extra, swipe, swipe?.extra].filter(Boolean);
    return flags.some(f => f[GHOST_HIDE_META_KEY] === true || f.transam_summary_hidden === true || f.ta_big_summary_v1?.batch);
}

// Capture the selected reply and its paired user before queueing, not after waiting for another job.
export function silentSource(ctx, floor, allowArchived = false) {
    const msg = ctx?.chat?.[floor];
    if (!canReadRealtimeReply(msg, allowArchived)) return null;
    return {
        chatId: ctx.chatId, floor, swipe: msg.swipe_id ?? 0, stamp: floorStamp(msg),
        personaStamp:personaStamp(ctx,ctx.chat[floor - 1]),
        ...pairedPlayer(ctx.chat[floor - 1])
    };
}

export function silentFailureMatches(ctx, job, allowArchived = false) {
    const live = job && silentSource(ctx, job.floor, allowArchived);
    return Boolean(live && live.chatId === job.chatId && live.swipe === job.swipe &&
        (job.personaStamp == null || job.personaStamp === live.personaStamp) &&
        live.stamp === job.stamp && live.userStamp === job.userStamp && live.userSwipe === job.userSwipe);
}

// Reconcile a live chat row against a captured turn source when host scripts
// (TRANS-AM, MVU, Tavern Helper) mutate message objects or non-story metadata
// in-place without emitting MESSAGE_EDITED. Branch identity (chat, floor,
// swipe, paired player prompt, persona) MUST remain identical; if story prose
// was already read (expectedProse != null), extracted prose MUST match exactly.
export function reconcileLiveTurnSource(ctx, ref, { allowArchived = false, filter = null, expectedProse = null } = {}) {
    if (!ctx || !ref || !Number.isInteger(ref.floor)) return { ok: false, reason: 'invalid' };
    if (silentFailureMatches(ctx, ref, allowArchived)) {
        return { ok: true, live: ref, rebound: false };
    }
    const live = silentSource(ctx, ref.floor, allowArchived);
    if (!live || live.chatId !== ref.chatId || live.swipe !== ref.swipe) {
        return { ok: false, reason: 'branch_changed' };
    }
    if (ref.personaStamp != null && live.personaStamp !== ref.personaStamp) {
        return { ok: false, reason: 'persona_changed' };
    }
    if (ref.userStamp !== undefined && (live.userStamp !== ref.userStamp || live.userSwipe !== ref.userSwipe)) {
        return { ok: false, reason: 'user_changed' };
    }
    if (expectedProse != null) {
        const liveMsg = ctx.chat?.[ref.floor];
        const liveProse = liveMsg ? turnEvidence(rowData(liveMsg).text, ref.floor, filter || currentStoryFilter()).prose : '';
        if (liveProse !== expectedProse) {
            return { ok: false, reason: 'prose_changed', live };
        }
    }
    return { ok: true, live, rebound: live.stamp !== ref.stamp };
}

export function pendingSilentTurn(ctx, floor) {
    const key = ctx.chatId + ':' + floor;
    const job = buildState.silentExtractJobs.get(key) || buildState.deferredSilentJobs.get(key);
    if (!job) return false;
    if (job.expectedProse != null) {
        return reconcileLiveTurnSource(ctx, job, {
            allowArchived: true, filter: job.filter, expectedProse: job.expectedProse
        }).ok;
    }
    return silentFailureMatches(ctx, job, true);
}
export function pauseRealtimeBuild() {
    buildState.interruptedTurns.clear();
    buildState.realtimeEpoch++;
    resetTurnQueue();
    if (scoreState.recallJudgeJob?.isAuto) scoreHooks.stopRecallJudgeJob();
    promptState.pendingRecallContext = null;
    promptState.generationEpoch++;
    recoveryHooks.abortSilentJobsForChat();
    clearGenerationPrompts();
}

// 暂停再恢复或换页后拒绝过期结果。切聊时允许已进入写队列的原聊天完成自己的持久化。
export function realtimeGuard(chatId, floor, stamp, swipe, { filter = null, expectedProse = null } = {}) {
    const epoch = buildState.realtimeEpoch;
    const prev = getContext()?.chat?.[floor - 1];
    const expectedPersona = personaStamp(getContext(),prev);
    const playerStamp = prev?.is_user ? floorStamp(prev) : null;
    const playerSwipe = prev?.swipe_id ?? 0;
    return () => {
        if (epoch !== buildState.realtimeEpoch || !getSettings().enabled) return false;
        const ctx = getContext();
        if (ctx?.chatId !== chatId) return storeState.activeWriteContext?.chatId === chatId;
        const row = ctx?.chat?.[floor];
        const user = ctx?.chat?.[floor - 1];
        if (expectedPersona !== personaStamp(ctx,user)) return false;
        if ((user?.is_user ? floorStamp(user) : null) !== playerStamp ||
            (playerStamp && playerSwipe !== (user.swipe_id ?? 0))) return false;
        if (!canReadRealtimeReply(row, true) || (row.swipe_id ?? 0) !== swipe) return false;
        if (floorStamp(row) === stamp) return true;
        if (expectedProse == null) return false;
        return turnEvidence(rowData(row).text, floor, filter || currentStoryFilter()).prose === expectedProse;
    };
}

// Reuse one scoped body for review and repair. Summaries are hints local to
// reviewTurn; never append summary text to an extraction or repair request.
export function turnEvidence(raw, floor, filter = currentStoryFilter()) {
    const body = extractQueryFloorText({ mes:raw, is_user:false }, filter, floor);
    return { status:body.status, signature:body.filterSignature, prose:body.status === 'invalid_rule_fallback' ? '' :
        body.text.replace(/<\/?[\p{L}_][^<>]*>/gu,'\n').trim() };
}

// name1 is the current Persona. A chat's locked avatar can differ from the active one.
// Use a namespace for hosts that do not expose the optional avatar export.
function personaContext(ctx) {
    return { chatId:ctx?.chatId, name1:ctx?.name1, chat:ctx?.chat, chatMetadata:ctx?.chatMetadata, powerUserSettings:ctx?.powerUserSettings,
        personaId:ctx?.personaId, user_avatar:ctx?.user_avatar || ctx?.userAvatar ||
            (typeof hostScript !== 'undefined' && hostScript.user_avatar) || '' };
}

export function personaStamp(ctx, row = null) {
    const p = personaContext(ctx);
    // A captured job can be serialized. Never persist avatar URLs or base64 images as part of its guard.
    return floorStamp({mes:JSON.stringify([p.personaId,p.user_avatar,p.name1,row?.force_avatar,row?.personaId])});
}

export function bindCurrentPersona(ctx, refresh = false) {
    if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId || !ctx.name1) return null;
    const person=graph.bindPersona(personaContext(ctx), {refresh});
    if (person) graph.restoreRoleSources?.(ctx,(row,floor)=>turnEvidence(rowData(row).text,floor).prose);
    return person;
}

export function relationStamp(ctx) {
    const floor = (ctx?.chat?.length || 0) - 1;
    const row = ctx?.chat?.[floor];
    return JSON.stringify([ctx?.chatId, graph.activePersonaId, personaStamp(ctx), graph.graphVersion,
        floor, row?.swipe_id ?? 0, row ? floorStamp(row) : '']);
}

/* ---------------------------- 增量建图 ---------------------------- */
export function looksLikeCardTitleLabel(name) {
    if (typeof name !== 'string') return false;
    const s = name.trim();
    if (!s) return false;
    return /(?:[·•|｜/／]\s*(?:单人|多人|群像|双人|完整|正式|测试|精简|汉化|中文|英文|终极|重制|重置|典藏)?版|(?:单人版|多人版|群像版|完整版|正式版|测试版|总卡|世界卡|群像卡|剧情卡|合集|模组|剧本包|角色包)\s*$|\b(?:pack|edition|bundle|collection|scenario|world\s*card)\b)/i.test(s);
}

export function activeCardTitleForFilter(ctx = getContext()) {
    const s = getSettings();
    if (s.speakerMode !== 'follow' || ctx?.groupId) return '';
    const candidate = typeof ctx?.name2 === 'string' ? ctx.name2.trim() : '';
    return looksLikeCardTitleLabel(candidate) ? candidate : '';
}

// 三红从 1.5.0.7 起掌管日期推定。只看活跃预设快照，旧聊天标记不代表预设仍在使用。
export function usesTransAmCalendar(info = detectTransAmPresence(getContext(), globalThis)) {
    if (!info.live) return false;
    const version = info.presetVersion || info.kernel?.version?.split('-ta-core.')[1] || '';
    const parts = /^v?(\d+)\.(\d+)\.(\d+)\.(\d+)\b/i.exec(version);
    if (!parts) return false;
    for (const [i, minimum] of [1, 5, 0, 7].entries()) {
        const part = Number(parts[i + 1]);
        if (part !== minimum) return part > minimum;
    }
    return true;
}

// A prose edit can leave an old hidden delta embedded verbatim. A fresh delta
// is admissible, as is a Continue that retains the entire previous segment.
export function staleRevision(prior, msg, source, text) {
    if (!prior || !source) return false;
    const sameUser = prior.userStamp === undefined ||
        (prior.userStamp === source.userStamp && prior.userSwipe === source.userSwipe);
    if (!sameUser && prior.floorStamp === source.stamp) return true;
    if (!prior.floorStamp || prior.floorStamp === source.stamp) return false;
    const signature = inlineSignature(text);
    if (!signature) return false;
    if (prior.inlineStamp !== undefined) {
        if (prior.inlineStamp !== signature) return false;
        if (sameUser && prior.proseStamp === proseSignature(text)) return false;
    } else {
        // Pre-upgrade events carry only the hash of the normalized payload.
        const payload = readTurnDeltas(text).parts.at(-1)?.payload;
        const ops = text.match(/<graph_op\b[^>]*>[\s\S]*?<\/graph_op\s*>/gi) || [];
        if (!payload || ![[], [prior.timestamp]].some(t => prior.deltaStamp === floorStamp({
            name: String(msg.swipe_id ?? 0), mes: JSON.stringify([payload, ops, ...t])
        }))) return false;
    }
    // Match aliases without shortening a salted prefix before slicing
    // the unmodified source for stamp comparison.
    let end = 0;
    for (const match of text.matchAll(GRAPH_END_RE)) end = match.index + match[0].length;
    const before = text.slice(0, end);
    return !(sameUser && before && (floorStamp({ ...msg, mes: before }) === prior.floorStamp ||
        (prior.proseStamp && proseSignature(before) === prior.proseStamp && readTurnDeltas(text).partial)));
}

// Profiles and compaction share the same branch and privacy boundary on load and
// manual smart backfill. Never use the unfiltered text as a fallback.
export function selectedRoleReader(chat, filter=currentStoryFilter()) {
    // A short-lived cache shared by speakers on one pass. Recheck the
    // branch and player pair even when several events point at one floor.
    const cache = new Map();
    return event => {
        const at=event.messageId, row=chat?.[at];
        if (!row || row.is_user || row.is_system || event.sourceDeleted || event.backfill?.book ||
            (event.swipe??event.backfill?.swipe??0)!==(row.swipe_id??0)) return '';
        const stamp=event.floorStamp || event.backfill?.refs?.find(([idx])=>idx===at)?.[1];
        if (!stamp || stamp!==floorStamp(row)) return '';
        if (event.userStamp!=null) {
            const prev=pairedPlayer(chat[at-1]);
            if (event.userStamp!==prev.userStamp || (event.userSwipe!=null && event.userSwipe!==prev.userSwipe)) return '';
        }
        const hit=cache.get(at);
        if (hit?.stamp===stamp) return hit.prose;
        const prose=turnEvidence(rowData(row).text,at,filter).prose;
        if (cache.size>=32) cache.delete(cache.keys().next().value);
        cache.set(at,{stamp,prose});
        return prose;
    };
}
