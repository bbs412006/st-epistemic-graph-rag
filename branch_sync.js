// Haro runtime · Reconcile edits, removed messages and selected swipes with graph history.
import { reviseSelectedTurn } from './branch_revision.js';
import { createWriteAudit, auditWrite, grantDecisionLogger } from './write_audit.js';
import { extractQueryFloorText } from './story_filter.js';
import { floorStamp, isReadableChatRow, rowData } from './floor_source.js';
import { buildState, floorState, panelState, profileHooks, promptState, storeState, uiHooks } from './runtime_state.js';
import { GRAPH_OPEN_RE, computeDeletedFloorIndices, detectTransAmPresence, dispatchBridgeEvent } from './transam_bridge.js';
import { activeCardTitleForFilter, bindCurrentPersona, canReadRealtimeReply, inlineSignature, pendingSilentTurn, realtimeGuard, silentFailureMatches, silentSource, turnEvidence } from './turn_source.js';
import { forgetPendingTurn, loadFailures, reconcileSilentJobs, recordSilentFailure, rejectInline, remapRealtimeSources, retryLabels, stageSilentRecovery } from './task_recovery.js';
import { matchesTurn, pairedPlayer, realtimeEventAt } from './turn_identity.js';
import { graph } from './runtime_session.js';
import { enqueueGraphWrite, persistCurrentGraph } from './graph_commit.js';
import { restoreUncoveredGhostFloors } from './ghost_tasks.js';
import { enqueueSilentTurnExtraction, parseAndApplyGraphMarkup, settlePendingFloor } from './graph_extraction.js';
import { readTurnDeltas } from './graph_ingest.js';
import { awaitingOpeningReply, browsingOpening, deferOpening, finishOpeningWork, isCardOpening, isOpeningResponse } from './opening_turn.js';
import { changedTurnConfig, currentChatId, currentStoryFilter, getSettings, log } from './runtime_config.js';
import { memoryLogStore, recordMemoryOp, traceFlow } from './diagnostics.js';
import { reconcileTransamSyncState } from './transam_sync_state.js';
import { getContext } from '../../../extensions.js';

export function floorIdentity(m) {
    if (!m) return '';
    // 第三轮#1 (P1): 仅用不可变的内容印记与创建时间戳标识楼层，绝不掺入三红后续动态写入的 ta_big_summary_v1.{batch,floor}
    const base = floorStamp(m);
    const stable = [
        m.send_date ?? '',
        m.gen_started ?? '',
        m.gen_finished ?? ''
    ].join('|');
    return stable === '||' ? base : `${base}#${stable}`;
}

export function initFloorSwipeMap(chat) {
    floorState.floorSwipeMap.clear();
    floorState.trackedFloors = Array.isArray(chat) ? chat.slice() : [];
    floorState.lastChatFloorStamps = Array.isArray(chat) ? chat.map(m => floorIdentity(m)) : [];
    if (!Array.isArray(chat)) return;
    for (let i = 0; i < chat.length; i++) {
        if (chat[i]) floorState.floorSwipeMap.set(i, chat[i]?.swipe_id ?? 0);
    }
}

// Some Tavern Helper operations splice chat without emitting MESSAGE_DELETED.
// Compare identities in the live array, so equal messages and a new user turn
// appended before the next read cannot obscure which original rows survived.
export function unreportedDeletion(chat) {
    const prev = floorState.trackedFloors;
    const n = prev.length;
    if (!n || !chat.length || chat[n - 1] === prev[n - 1]) return null;
    const previous = new Set(prev);
    let end = chat.length;
    while (end && !previous.has(chat[end - 1])) end--;
    if (end && end < n) {
        const plan = computeDeletedFloorIndices(prev, chat.slice(0, end));
        if (plan.exact && plan.deleted.length) {
            // A replacement of the last message (e.g. an edit or a swipe)
            // is not itself evidence that a floor was removed.
            const shifted = plan.deleted[0] < end;
            if (shifted || chat.length < n || (chat[end]?.is_user && !prev[end]?.is_user)) return plan;
        }
    }
    // A script may also copy the surviving objects. Never infer a destructive
    // truncation from an unannounced, ambiguous replacement of the chat.
    if (chat.length < n) {
        const plan = computeDeletedFloorIndices(floorState.lastChatFloorStamps, chat.map(floorIdentity));
        if (plan.exact && plan.deleted.length) return plan;
    }
    return null;
}

// Editing a player line invalidates the *pair*, even when the assistant row
// itself was not touched. Its old embedded facts still describe the former input.
function rollbackPairedReply(ctx, floor) {
    const row = ctx.chat[floor];
    if (!row || row.is_user || row.extra?.type === 'narrator') return null;
    const source = silentSource(ctx, floor);
    forgetPendingTurn(floor);
    rejectInline(floor, row, true);
    const prior = realtimeEventAt(graph, floor);
    if (prior && prior.floorStamp === floorStamp(row)) {
        // Only keep a turn independently evidenced by the surviving reply. The new
        // player line must never inherit presence, coverage or a prior authorization.
        const prose = extractQueryFloorText({ mes: rowData(row).text }).text;
        const facts = [...graph.facts.values()].filter(f => f.eventId === prior.id);
        if (facts.length && facts.every(f => prose.includes(f.content)) &&
            (!prior.summary || prose.includes(prior.summary))) {
            Object.assign(prior, pairedPlayer(ctx.chat[floor - 1]));
            prior.userMsgPresent = null;
            prior.independentReply = true;
            prior.coveredPairFloors = prior.coveredPairFloors?.filter(i => i === floor) || [];
            return null;
        }
    }
    graph.rollbackFloor(floor);
    return stageSilentRecovery(source) ? source : null;
}

export async function handlePlayerRevision(ctx, floor) {
    if (!ctx.chat[floor]?.is_user) return false;
    const stamp = floorStamp(ctx.chat[floor]);
    const rows = ctx.chat, swipe = rows[floor].swipe_id ?? 0;
    if (floorState.lastChatFloorStamps[floor]?.split('#', 1)[0] === stamp &&
        floorState.floorSwipeMap.get(floor) === (ctx.chat[floor].swipe_id ?? 0)) return true;
    const chatId = ctx.chatId;
    const next = floor + 1;
    const wasPaired = ctx.chat[next] && floorState.lastChatFloorStamps[next]?.split('#', 1)[0] === floorStamp(ctx.chat[next]) &&
        (realtimeEventAt(graph, next)?.userStamp || buildState.interruptedTurns.get(next)?.userStamp);
    promptState.lastInterceptorSnapshot = null;
    promptState.pendingRecallContext = null;
    initFloorSwipeMap(ctx.chat);
    forgetPendingTurn(floor);
    if (wasPaired) forgetPendingTurn(next);
    let retry;
    await enqueueGraphWrite(chatId, async () => {
        const live = getContext();
        if (live?.chat !== rows || !rows[floor]?.is_user || floorStamp(rows[floor]) !== stamp ||
            (rows[floor].swipe_id ?? 0) !== swipe) return;
        reviseSelectedTurn(live,floor,'player',null);
        if (wasPaired) retry = rollbackPairedReply(ctx, next);
        await restoreUncoveredGhostFloors(ctx, [floor, next]);
        await persistCurrentGraph(chatId);
    });
    if (retry) enqueueSilentTurnExtraction(chatId, next, retry.stamp, retry);
    return true;
}

export function reconcileFloors(ctx, reported = false, arg, restoredPlan = null) {
    const chatId = ctx?.chatId;
    if (!chatId || storeState.activeGraphChatId !== chatId || !Array.isArray(ctx.chat)) return null;
    const prevStamps = floorState.lastChatFloorStamps;
    const deletionPlan = restoredPlan || unreportedDeletion(ctx.chat) || (reported &&
        computeDeletedFloorIndices(prevStamps, ctx.chat.map(floorIdentity)));
    if (!deletionPlan || (deletionPlan.exact && !deletionPlan.deleted.length)) return floorState.floorWrite;
    if (deletionPlan.deleted.includes(0) || !ctx.chat.length) buildState.deferredOpeningChatId = '';
    else if (deferOpening(ctx) && prevStamps.length <= 1 && !restoredPlan) {
        // Some clients report a replaced greeting as a delete plus insert.
        initFloorSwipeMap(ctx.chat);
        return floorState.floorWrite;
    }
    const pending = reconcileSilentJobs(ctx, deletionPlan);
    const unpaired = [];
    if (deletionPlan.exact) {
        deletionPlan.deleted.forEach((removed, n) => {
            if (deletionPlan.deleted.includes(removed + 1)) return;
            const prior = realtimeEventAt(graph, removed + 1);
            if (prior?.userStamp || buildState.interruptedTurns.get(removed + 1)?.userStamp) {
                unpaired.push(removed - n);
            }
        });
    }
    remapRealtimeSources(deletionPlan);
    for (const source of pending.values()) stageSilentRecovery(source);
    promptState.lastInterceptorSnapshot = null;
    promptState.pendingRecallContext = null;
    initFloorSwipeMap(ctx.chat);
    const newStamps = floorState.lastChatFloorStamps;
    // Claim the transition before queueing. A DOM refresh and the native
    // event can describe the very same deletion. Apply the shift only once.
    const rebuiltTargets = [];
    const task = enqueueGraphWrite(chatId, async () => {
        const factsBefore = graph.facts.size;
        let rebuiltFloors = 0;
        if (deletionPlan.exact && deletionPlan.deleted.length > 0) {
            for (let k = deletionPlan.deleted.length - 1; k >= 0; k--) {
                graph.shiftFloorsAfterDelete(deletionPlan.deleted[k]);
            }
            for (const floor of unpaired) {
                const source = rollbackPairedReply(ctx, floor);
                if (source) pending.set(floor, source);
            }
        } else if (!deletionPlan.exact) {
            const truncateAt = prevStamps.length > 0 && deletionPlan.firstDiffIdx <= newStamps.length
                ? deletionPlan.firstDiffIdx
                : (Number.isInteger(arg) && arg >= 0 ? Math.min(arg, newStamps.length) : newStamps.length);
            graph.truncateFromFloor(truncateAt);
            // D3 / #6: 截断后从剩余楼层自动重建实时 <ta_graph_delta>，严格复用 rowData 校验选中 swipe 与 compact 匹配
            const cardTitle = activeCardTitleForFilter(ctx);
            for (let i = truncateAt; i < ctx.chat.length; i++) {
                const msg = ctx.chat[i];
                if (!getSettings().enabled || !msg || msg.is_user || msg.extra?.type === 'narrator' ||
                    (i === 0 && awaitingOpeningReply(ctx.chat))) continue;
                const rawText = rowData(msg).text;
                if (typeof rawText === 'string' && GRAPH_OPEN_RE.test(rawText)) {
                    const stamp = floorStamp(msg);
                    const report = {};
                    const applied = await parseAndApplyGraphMarkup(rawText, i, graph, {
                        stamp, canCommit: realtimeGuard(chatId, i, stamp, msg.swipe_id ?? 0),
                        rawChat: ctx.chat,
                        cardTitle,
                        report
                    });
                    if (applied) {
                        rebuiltFloors++;
                        const touched = [...(report.participants || []), ...(report.trackedNpcs || []), ...(report.createdNpcs || [])];
                        if (touched.length) {
                            rebuiltTargets.push({ floor: i, ids: touched, stamp, source: silentSource(ctx, i, true) });
                        }
                    }
                }
            }
        }
        traceFlow('deleted',deletionPlan.deleted[0] ?? deletionPlan.firstDiffIdx);
        const factsRemoved = Math.max(0, factsBefore - graph.facts.size);
        const delSummaryText = deletionPlan.exact && deletionPlan.deleted.length
            ? `删除第 ${deletionPlan.deleted.map(i => i + 1).join('、')} 楼`
            : '楼层结构变动';
        recordMemoryOp(chatId, {
            opType: 'delete_floor',
            floor: deletionPlan.exact && deletionPlan.deleted.length ? deletionPlan.deleted[0] : null,
            title: `删楼联动 · ${delSummaryText}`,
            summary: `撤回 ${factsRemoved} 条记忆${rebuiltFloors > 0 ? ` · 重建 ${rebuiltFloors} 楼实时图谱` : ''}`,
            stats: { deleted: deletionPlan.deleted, factsRemoved, rebuiltFloors }
        });
        await restoreUncoveredGhostFloors(ctx);
        await persistCurrentGraph(chatId);
        if (panelState.mounted && currentChatId() === chatId) uiHooks.updateStatus();
        if (typeof toastr !== 'undefined' && (deletionPlan.deleted.length > 0 || rebuiltFloors > 0)) {
            const taPresence = detectTransAmPresence(ctx, globalThis);
            const delSummary = deletionPlan.exact && deletionPlan.deleted.length
                ? `删除第 ${deletionPlan.deleted.map(i => i + 1).join('、')} 楼`
                : '检测到楼层结构变动';
            const parts = [`哈罗撤回 ${factsRemoved} 条记忆`];
            if (rebuiltFloors > 0) parts.push(`重建 ${rebuiltFloors} 楼实时图谱`);
            if (taPresence.detected && !taPresence.patched) parts.push('已按三红原始标记校验归档');
            log(`删楼联动 | ${delSummary}：${parts.join('；')}`);
        }
        return true;
    });
    floorState.floorWrite = task;
    task.then(ok => {
        if (!ok) return;
        for (const job of pending.values()) enqueueSilentTurnExtraction(chatId, job.floor, job.stamp, job);
        if (rebuiltTargets.length && getSettings().enabled && getSettings().autoSeedProfileFromLore !== false &&
            profileHooks.enqueueNpcLoreProfileSync) {
            for (const target of rebuiltTargets) {
                const ids = (profileHooks.collectUnseededParticipants?.(target.ids, graph) || []).filter(id => {
                    const need = profileHooks.evaluateLoreSeedNeed?.(graph, id, { allowLlm: true, canUseSubApi: true });
                    return !need || need.needsSeed || need.needsStageCheck;
                });
                if (ids.length) {
                    profileHooks.enqueueNpcLoreProfileSync(chatId, ids, target.floor, {
                        expectedStamp: target.stamp, source: target.source
                    });
                }
            }
        }
    }, () => {});
    const release = () => { if (floorState.floorWrite === task) floorState.floorWrite = null; };
    task.then(release, release);
    if (!reported) dispatchBridgeEvent('haro:floors-deleted', { chatId }, globalThis);
    return task;
}

export async function prepareFloors(chatId) {
    const ctx = getContext();
    if (!chatId || ctx?.chatId !== chatId || storeState.activeGraphChatId !== chatId) return false;
    const task = reconcileFloors(ctx);
    if (task) await task;
    bindCurrentPersona(getContext());
    return currentChatId() === chatId && storeState.activeGraphChatId === chatId && !floorState.floorWrite;
}
export function observeChatRemovals() {
    const root = typeof document !== 'undefined' && document.getElementById?.('chat');
    if (!root || typeof MutationObserver !== 'function') return;
    let timer;
    new MutationObserver(records => {
        if (!records.some(record => record.removedNodes.length)) return;
        const ctx = getContext();
        if (!ctx?.chatId || ctx.chatId !== storeState.activeGraphChatId || ctx.chat.length >= floorState.trackedFloors.length) return;
        clearTimeout(timer);
        const id = ctx.chatId;
        timer = setTimeout(() => {
            const live = getContext();
            if (live?.chatId === id) reconcileFloors(live);
        }, 100);
    }).observe(root, { childList: true });
}

// Match a surviving prefix even when the host appended another turn immediately
// after deleting a middle row. Do not infer a deletion from a plain tail edit.
function restoredDeletionPlan(stamps, current) {
    if (!stamps.length) return null;
    const direct = computeDeletedFloorIndices(stamps, current);
    if (direct.exact) return direct.deleted.length ? direct : null;
    let n = 0;
    for (const stamp of stamps) if (n < current.length && stamp === current[n]) n++;
    if (n && n < stamps.length) {
        const prefix = computeDeletedFloorIndices(stamps, current.slice(0, n));
        if (prefix.exact && prefix.deleted[0] < n) return prefix;
    }
    return null;
}

// A profile check has the same branch and privacy boundary on load and
// manual smart backfill. Never use the unfiltered text as a fallback.
export function selectedRoleReader(chat, filter=currentStoryFilter()) {
    // A short-lived cache shared by speakers on one pass. Recheck the
    // branch and player pair even when several events point at one floor.
    const cache = new Map();
    return event => {
        const at=event.messageId, row=chat?.[at];
        if (!isReadableChatRow(row) || event.sourceDeleted || event.backfill?.book ||
            (event.swipe??event.backfill?.swipe??0)!==(row.swipe_id??0)) return '';
        const stamp=event.floorStamp || event.backfill?.refs?.find(([idx])=>idx===at)?.[1];
        if (!stamp || stamp!==floorStamp(row)) return '';
        if (event.userStamp!=null) {
            const prev=pairedPlayer(chat[at-1], { allowArchived: true });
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

export function repairSelectedRoles(target,ctx,floor=null,onRepair) {
    const deleted=new Set();
    if (target._checkLegacyEncounters) {
        for (const op of memoryLogStore?.getLogs?.(ctx.chatId) || []) {
            if (op.opType==='fact_delete') deleted.add(Number.isInteger(op.floor) ? op.floor : null);
        }
    }
    // A missing row from a *complete* original delta might have been
    // removed intentionally. A short operation log is not the only veto.
    function removedClaim(event) {
        if (deleted.has(null) || deleted.has(event.messageId)) return true;
        const raw=rowData(ctx.chat[event.messageId]).text;
        if (!GRAPH_OPEN_RE.test(raw)) return false;
        const {parts,partial,operations}=readTurnDeltas(raw);
        if (partial || operations.length || parts.length!==1) return true;
        const original=parts[0].payload.facts;
        if (!original?.length) return true;
        const kept=new Set(Array.from(target.factsByFloor.get(event.messageId)||[],id=>target.facts.get(id)?.content));
        return original.some(f=>!kept.has(f?.content));
    }
    return target.repairStoryRoles(selectedRoleReader(ctx.chat),floor,removedClaim,onRepair);
}

export function reconcileAttributionInChat(ctx, floor = null) {
    if (!ctx?.chat?.length || !graph.events.size || browsingOpening(ctx.chat)) return false;
    const filter = currentStoryFilter();
    // v2.0.1 wrote false for both untouched and explicitly disabled rows.
    // A matching author cancellation still in local history takes precedence.
    const disabled = new Map();
    for (const op of memoryLogStore?.getLogs?.(ctx.chatId) || []) {
        if (op.opType !== 'narrator_bg' || !op.title?.startsWith('取消旁白背景 · ')) continue;
        const id = op.title.slice('取消旁白背景 · '.length);
        if (!disabled.has(id)) disabled.set(id, op.summary);
    }
    const writeAudit=createWriteAudit('旧档核验');
    const onRepair=grantDecisionLogger(writeAudit,graph,floor,'本地补认',true);
    const result = graph.reconcileAttribution((idx, event) => {
        const row = ctx.chat[idx];
        if (!isReadableChatRow(row) || (event.swipe != null && event.swipe !== (row.swipe_id ?? 0))) return '';
        const expected = event.floorStamp || event.backfill?.refs?.find(ref => ref[0] === idx)?.[1];
        if (expected && expected !== floorStamp(row)) return '';
        return turnEvidence(rowData(row).text, idx, filter).prose;
    }, { floor, disabled,onRepair,onCorrection:(claim,why)=>
        auditWrite(writeAudit,graph,claim.learnedAtMsg,claim,'旧档核验','已撤销目击',why) });
    const roles=repairSelectedRoles(graph,ctx,floor,onRepair);
    if (roles.pending) result.pending=roles.pending;
    if (roles.profiles) result.profiles=roles.profiles;
    result.repaired+=roles.grants;
    if (result.repaired > 0) {
        for (const ev of graph.events.values()) {
            if (ev?.reviewPending && !ev.backfill && !ev.npcRepair && !ev.segmentOf &&
                (floor === null || ev.messageId === floor)) {
                if (settlePendingFloor(graph, ev.messageId, ctx)) result.settled = (result.settled || 0) + 1;
            }
        }
    }
    if (!Object.values(result).some(Boolean)) return false;
    recordMemoryOp(ctx.chatId, {
        opType: 'narrator_bg', title: '本地核验事实归属',
        ...(writeAudit.rows.length && {stats:{writeAudit}}),
        summary: '纠正目击 ' + result.corrected + ' 条 · 补回亲历 ' + result.repaired + ' 条 · 启用世界背景 ' + result.activated + ' 条' +
            (result.profiles ? ' · 补齐人物档案 ' + result.profiles + ' 项' : '') +
            (result.pending ? ' · 旧档漏记关键动作 ' + result.pending + ' 楼，保留原文待补缺' : '') +
            (result.verified ? ' · 核实公共状态 ' + result.verified + ' 条' : '') +
            (result.preserved ? ' · 保留手动停用 ' + result.preserved + ' 条' : '')
    });
    reconcileTransamSyncState(ctx, { notify: false });
    return true;
}

export async function reconcileStoredTurns(ctx, data, { branch = false } = {}) {
    const chatId = ctx.chatId;
    const rows = ctx.chat || [];
    const current = rows.map(floorStamp);
    const stamps = Array.isArray(data?._floorStamps) ? data._floorStamps.slice() : [];
    if (branch) stamps.length = Math.min(stamps.length, rows.length);
    buildState.staleInline = new Map();
    for (const entry of Array.isArray(data?._staleInline) ? data._staleInline : []) {
        if (!Array.isArray(entry)) continue;
        const [floor, hashes] = entry;
        if (Number.isInteger(floor) && floor >= 0 && (!branch || floor < rows.length) && Array.isArray(hashes)) {
            buildState.staleInline.set(floor, new Set(hashes));
        }
    }
    buildState.interruptedTurns = new Map();
    let waitingReply;
    if (!branch) loadFailures(ctx,data);
    for (const item of !branch && Array.isArray(data?._pendingRealtime) ? data._pendingRealtime : []) {
        if (item?.chatId !== chatId || !Number.isInteger(item.floor) || item.floor < 0) continue;
        const {afterOpening, ...source} = item;
        if (source.floor === 0 && Number.isInteger(afterOpening?.floor) && afterOpening.floor > 0) {
            waitingReply = {source, reply:afterOpening};
        }
        buildState.interruptedTurns.set(source.floor, source);
    }
    // A host may expose the chat ID and metadata before its row array has loaded.
    // Never infer a destructive clear from that transient state.
    if (!rows.length) {
        bindCurrentPersona(ctx,true);
        initFloorSwipeMap(rows);
        return true;
    }
    const plan = restoredDeletionPlan(stamps, current);
    if (plan) {
        await reconcileFloors(ctx, false, undefined, plan);
        if (currentChatId() !== chatId) return false;
        for (const floor of plan.deleted.slice().reverse()) stamps.splice(floor, 1);
    } else initFloorSwipeMap(rows);
    bindCurrentPersona(ctx,true);
    // An older host may not stamp generated messages. A reply shifted into
    // the first position by a proven deletion still needs its queued repair.
    const preview = !plan?.deleted.includes(0) && deferOpening(ctx);

    const changed = new Set();
    const paired = new Set();
    const staleReceipts = new Set();
    for (let i = 0; i < stamps.length; i++) {
        if (stamps[i] !== current[i]) changed.add(i);
    }
    for (const ev of graph.events.values()) {
        // Two replies can have the same text. A raw receipt with a recorded
        // swipe still belongs to exactly one candidate. Legacy receipts without
        // a swipe keep their original fingerprint-only interpretation.
        const receipt = ev.backfill || ev.npcRepair;
        if (receipt && !receipt.sourceDeleted && !receipt.book && receipt.sourceKind !== 'summary' &&
            receipt.swipe != null && receipt.refs?.length === 1) {
            const floor = receipt.refs[0]?.[0];
            if (Number.isInteger(floor) && rows[floor] && (rows[floor].swipe_id ?? 0) !== receipt.swipe)
                staleReceipts.add(floor);
        }
        if (!ev.deltaStamp || ev.backfill || ev.npcRepair || !Number.isInteger(ev.messageId)) continue;
        const floor = ev.messageId;
        if (ev.floorStamp && (ev.floorStamp !== current[floor] || (ev.swipe != null && ev.swipe !== (rows[floor]?.swipe_id ?? 0)))) {
            changed.add(floor);
        } else if (ev.userStamp != null && (ev.userStamp !== current[floor - 1] ||
            ev.userSwipe !== (rows[floor - 1]?.swipe_id ?? 0))) paired.add(floor);
    }
    for (const [floor, source] of buildState.interruptedTurns) {
        if (source.stamp !== current[floor] || source.swipe !== (rows[floor]?.swipe_id ?? 0)) changed.add(floor);
        else if (source.userStamp !== null && (source.userStamp !== current[floor - 1] ||
            source.userSwipe !== (rows[floor - 1]?.swipe_id ?? 0))) paired.add(floor);
    }
    // Only replay the newly appended suffix of a recorded chat when it already
    // contains inline markup. Loading an old chat is not a bulk API extraction.
    if (stamps.length && getSettings().enabled) {
        for (let i = stamps.length; i < rows.length; i++) {
            if (canReadRealtimeReply(rows[i], true) && inlineSignature(rowData(rows[i]).text)) changed.add(i);
        }
    }
    const requeue = new Map();
    if (changed.size || paired.size || staleReceipts.size) {
        await enqueueGraphWrite(chatId, async () => {
            for (const floor of staleReceipts) if (!changed.has(floor)) {
                graph.invalidateChangedSources(floor, current[floor], rows[floor].swipe_id ?? 0);
            }
            for (const floor of changed) {
                const row = rows[floor];
                const prior = realtimeEventAt(graph, floor);
                const wasPending = buildState.interruptedTurns.has(floor);
                const source = silentSource(ctx, floor, true);
                const text = source && rowData(row).text;
                forgetPendingTurn(floor);
                reviseSelectedTurn(ctx,floor,'reopen',source);
                if (row?.is_user && !changed.has(floor + 1) && rows[floor + 1] &&
                    (realtimeEventAt(graph, floor + 1)?.userStamp || buildState.interruptedTurns.get(floor + 1)?.userStamp)) paired.add(floor + 1);
                if (!source || (floor === 0 && preview) || !getSettings().enabled || currentChatId() !== chatId) continue;
                const report = {};
                if (text) await parseAndApplyGraphMarkup(text, floor, graph, {
                    stamp: source.stamp, rawChat: rows, cardTitle: activeCardTitleForFilter(ctx), report,
                    canCommit: realtimeGuard(chatId, floor, source.stamp, source.swipe)
                });
                if ((prior || wasPending) && !report.hadDelta && stageSilentRecovery(source)) requeue.set(floor, source);
            }
            for (const floor of paired) if (!changed.has(floor)) {
                const source = rollbackPairedReply(ctx, floor);
                if (source) requeue.set(floor, source);
            }
            await restoreUncoveredGhostFloors(ctx);
            await persistCurrentGraph(chatId);
        });
        if (currentChatId() !== chatId) return false;
    }
    if (data && !preview && getSettings().enabled && graph.facts.size) {
        await enqueueGraphWrite(chatId, async () => {
            if (reconcileAttributionInChat(ctx)) await persistCurrentGraph(chatId);
        });
        if (currentChatId() !== chatId) return false;
    }
    let changedConfig=false;
    for (const [floor, source] of buildState.interruptedTurns) {
        if (pendingSilentTurn(ctx, floor)) continue;
        const event = realtimeEventAt(graph, floor);
        if (!silentFailureMatches(ctx, source) || (event?.coverageComplete && matchesTurn(event, source))) {
            buildState.interruptedTurns.delete(floor);
            continue;
        }
        if (source.route && source.rule && changedTurnConfig(source)) {
            buildState.interruptedTurns.delete(floor);
            recordSilentFailure(source,retryLabels.switched,null,{...source,stage:'config'});
            changedConfig=true;
            continue;
        }
        if (stageSilentRecovery(source)) requeue.set(floor, source);
    }
    if (changedConfig) await enqueueGraphWrite(chatId,()=>persistCurrentGraph(chatId));
    let resumed;
    if (waitingReply && !buildState.openingWork && getSettings().enabled && !plan && isCardOpening(rows[0]) &&
        isOpeningResponse(rows[waitingReply.reply.floor]) && silentFailureMatches(ctx, waitingReply.source) &&
        silentFailureMatches(ctx, waitingReply.reply) && !realtimeEventAt(graph, waitingReply.reply.floor)) {
        resumed = buildState.openingWork = { ...waitingReply, profiles:[], ready:true, capturedRecall:null };
    }
    for (const source of requeue.values()) enqueueSilentTurnExtraction(chatId, source.floor, source.stamp, source);
    if (resumed) await finishOpeningWork(resumed);
    return true;
}
