// Haro runtime · Serialized writes, published readers, local revision checks and backup.
import { MODULE, currentChatId, getSettings, log, toast } from './runtime_config.js';
import { taskRegistry, buildState, floorState, promptState, runtimeBus, snapshotContributors, storeState, syncHooks } from './runtime_state.js';
import { graph, storage } from './runtime_session.js';
import { getContext } from '../../../extensions.js';
import { boundedTurnWait, notifyTurnWaiters } from './turn_lifecycle.js';
import { nowMs, traceFlow } from './diagnostics.js';
import { BACKEND_BACKUP_KEY, buildBackendBackupEnvelopeAsync, graphSnapshotCounts, resolveBestGraphSnapshot } from './backend_sync.js';
import { floorStamp } from './floor_source.js';

export function addSnapshotContributor(name, fn) {
    return snapshotContributors?.add?.(name, fn) || (() => {});
}

export function publishLocal(chatId, data, { owned = false } = {}) {
    if (!chatId || currentChatId() !== chatId) return;
    const snapshot = owned ? data : (typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data)));
    storeState.published = { chatId, data: snapshot };
    storeState.unsavedGraph = '';
    promptState.rerankLruCache?.clear(`${chatId}::`);
    runtimeBus?.emit?.('graph:published', { chatId, revision: storeState.activeGraphRevision });
}
export function graphForSend(chatId) {
    if (!chatId || (storeState.activeWriteContext?.chatId !== chatId && storeState.unsavedGraph !== chatId)) return graph;
    const view = new graph.constructor(graph.embedder);
    if (storeState.published?.chatId === chatId && storeState.published.data) view.deserialize(storeState.published.data);
    return view;
}

export function generateGraphUid() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return 'eg_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

export function enqueueGraphWrite(expectedChatIdOrLease, taskFn, { requireEnabled = false } = {}) {
    const lease = expectedChatIdOrLease && typeof expectedChatIdOrLease === 'object' ? expectedChatIdOrLease : null;
    const expectedChatId = lease ? lease.chatId : expectedChatIdOrLease;
    const owner = storeState.sessionEpoch;
    const run = async () => {
        // A → B → A can reuse a chat name. An old queued write never follows it.
        if (owner !== storeState.sessionEpoch) return false;
        if (lease && !lease.isValid()) return false;
        if (requireEnabled && getSettings?.().enabled === false) return false;
        if (!expectedChatId || expectedChatId !== currentChatId() || storeState.activeGraphChatId !== expectedChatId) {
            return false;
        }
        taskRegistry.start(token);
        const ctx = getContext();
        const write = { owner, chatId: expectedChatId, uid: ctx?.chatMetadata?.epistemic_graph_uid || '', revision: storeState.activeGraphRevision, updatedAt: storeState.activeGraphUpdatedAt };
        storeState.activeWriteContext = write;
        try { return await taskFn(); }
        finally { if (storeState.activeWriteContext === write) storeState.activeWriteContext = null; }
    };
    const token = taskRegistry.register(expectedChatId,'write');
    storeState.graphWrites.add(token);
    const next = storeState.writeQueue.then(run, run).finally(() => { taskRegistry.finish(token); storeState.graphWrites.delete(token); notifyTurnWaiters(); });
    storeState.writeQueue = next.catch(err => {
        console.error(MODULE, '图谱写入队列异常:', err);
    });
    return next;
}

export function freezeGraphSync(chatId, reason) {
    if (currentChatId() !== chatId) return false;
    // Invalidate queued actions too. A later generation must not write the
    // previous chat's graph into either side of a failed restore.
    if (storeState.activeGraphChatId !== chatId && storeState.blockedGraphChat !== chatId) graph.deserialize({});
    storeState.activeGraphChatId = '';
    storeState.blockedGraphChat = chatId;
    traceFlow('conflict',-1,{},true,chatId);
    storeState.backendSyncStatus = 'error';
    const review=storeState.snapshotConflict?.chatId===chatId;
    storeState.backendSyncError = reason + '。已暂停本聊天图谱读写并保留原存档，' +
        (review ? '请到「设置 → 存档冲突」核对两份记录。' : '请核对备份后重新打开聊天。');
    toast(storeState.backendSyncError, 'error');
    return false;
}

export function graphSyncIdentity(ctx) {
    const meta = ctx?.chatMetadata;
    const envelope = meta?.[BACKEND_BACKUP_KEY];
    return { chatId:ctx?.chatId, uid:meta?.epistemic_graph_uid || '', envelope,
        stamp:JSON.stringify([meta?.main_chat,envelope?.schema,envelope?.uid,envelope?.ownerChatId,
            envelope?.revision,envelope?.updatedAt,envelope?.counts,envelope?.graph && graphSnapshotCounts(envelope.graph)]) };
}

export function graphSourceChanged(ctx, prior) {
    const now = graphSyncIdentity(ctx);
    return prior?.chatId === now.chatId && (now.uid !== prior.uid || now.stamp !== prior.stamp ||
        (now.envelope !== prior.envelope && JSON.stringify(now.envelope) !== JSON.stringify(prior.envelope)));
}

// Metadata is a replica of a locally committed revision. Keep one host
// call in flight per chat and coalesce later revisions. A slow host must
// never hold the graph writer or trigger an additional extraction.
const hostBackups=new Map();
function backupIsCurrent(item) {
    const ctx=getContext();
    return ctx?.chatId===item.chatId && storeState.blockedGraphChat!==item.chatId &&
        ctx.chatMetadata?.[BACKEND_BACKUP_KEY]===item.envelope && !graphSourceChanged(ctx,item.identity);
}
export function queueHostBackup(ctx, envelope, revision, floor) {
    const chatId=ctx.chatId;
    const queue=hostBackups.get(chatId) || {chatId};
    hostBackups.set(chatId,queue);
    if (queue.timer!=null && typeof clearTimeout==='function') clearTimeout(queue.timer);
    queue.timer=null;
    queue.latest={chatId,envelope,revision,floor,identity:graphSyncIdentity(ctx),attempt:0};
    return drainHostBackup(queue);
}
async function drainHostBackup(queue) {
    if (queue.busy || queue.timer!=null) return;
    const item=queue.latest;
    const {chatId,revision,floor}=item;
    if (!backupIsCurrent(item)) {
        if (hostBackups.get(chatId)===queue) hostBackups.delete(chatId);
        return;
    }
    const ctx=getContext();
    queue.busy=true;
    const start=nowMs();
    item.attempt++;
    try {
        const save=ctx.saveMetadata || ctx.saveChat;
        if (typeof save!=='function') {
            if (typeof ctx.saveMetadataDebounced==='function') {
                ctx.saveMetadataDebounced();
                traceFlow('syncPending',floor,{revision},false,chatId);
                return;
            }
            throw Error('宿主未提供可用的聊天元数据保存方法');
        }
        if (await boundedTurnWait(Promise.resolve(save.call(ctx)), 30000, null) === false) throw Error('宿主未确认保存');
        if (backupIsCurrent(item)) {
            storeState.backendSyncStatus='synced';
            storeState.backendSyncError='';
            traceFlow('sync',floor,{revision,attempt:item.attempt,ms:Math.round(nowMs()-start)},false,chatId);
        }
    } catch (err) {
        if (!backupIsCurrent(item)) return;
        storeState.backendSyncStatus='error';
        storeState.backendSyncError='后端同步失败，保留本机图谱';
        const retry=item.attempt<3 && typeof setTimeout==='function' && (ctx.saveMetadata || ctx.saveChat);
        const seconds=retry ? item.attempt===1?10:60 : 0;
        traceFlow('backup',floor,{revision,attempt:item.attempt,...(retry ? { seconds } : {})},true,chatId);
        if (retry) {
            queue.timer=setTimeout(()=>{
                queue.timer=null;
                void drainHostBackup(queue);
            },seconds*1000);
            queue.timer?.unref?.();
        }
        log('后端同步失败，已保留本地图谱',err?.name);
    } finally {
        queue.busy=false;
        if (queue.latest!==item) void drainHostBackup(queue);
        else if (queue.timer==null && hostBackups.get(chatId)===queue) hostBackups.delete(chatId);
    }
}

export async function persistSerializedData(chatId, serialized, { syncBackend = true, preserveMeta = false, targetGraph = graph, stagedGuard = null, ownedSnapshot = false } = {}) {
    if (!chatId || storeState.blockedGraphChat === chatId) return false;
    const ctx = getContext();
    if (ctx?.chatId !== chatId && storeState.activeWriteContext?.chatId !== chatId) return false;
    const hasMetaContext = Boolean(ctx?.chatMetadata && ctx.chatId === chatId);
    if (hasMetaContext && graphSourceChanged(ctx, storeState.graphSyncBase))
        return freezeGraphSync(chatId, '保存前发现聊天标识或快照已变化');
    if (storeState.activeGraphChatId === chatId) {
        if (snapshotContributors?.size?.() > 0) {
            snapshotContributors.apply({ chatId, serialized, ctx, targetGraph });
        } else {
            // Fallback for isolated unit harnesses that boot graph_commit without index.js.
            const stamps = serialized._floorStamps;
            if (ctx?.chatId === chatId && Array.isArray(stamps) && stamps.length === ctx.chat?.length &&
                (stamps.length !== floorState.lastChatFloorStamps.length || stamps.some((s, i) => s !== floorState.lastChatFloorStamps[i]?.split('#', 1)[0])) &&
                stamps.every((s, i) => s === floorStamp(ctx.chat[i]))) syncHooks.initFloorSwipeMap(ctx.chat);
            serialized._failedRealtime = syncHooks.failureRows(chatId, targetGraph);
            serialized._pendingRealtime = [...buildState.interruptedTurns.values()].filter(item => item.chatId === chatId);
            if (buildState.openingWork?.source.chatId === chatId) {
                const i = serialized._pendingRealtime.findIndex(item => item.floor === 0);
                if (i >= 0) serialized._pendingRealtime[i] = { ...serialized._pendingRealtime[i], afterOpening: buildState.openingWork.reply };
            }
            serialized._staleInline = [...buildState.staleInline].map(([floor, hashes]) => [floor, [...hashes]]);
        }
    }

    const write = storeState.activeWriteContext?.chatId === chatId ? storeState.activeWriteContext : null;
    let revision = write?.revision ?? storeState.activeGraphRevision ?? 0;
    let updatedAt = write?.updatedAt ?? storeState.activeGraphUpdatedAt ?? 0;
    if (syncBackend && !preserveMeta) { revision = Math.max(revision, 0) + 1; updatedAt = Date.now(); }

    let uid = write?.uid || '';
    let uidCreated = false;
    if (hasMetaContext) {
        uid = ctx.chatMetadata.epistemic_graph_uid || uid;
        if (!uid) {
            uid = generateGraphUid();
            ctx.chatMetadata.epistemic_graph_uid = uid;
            uidCreated = true;
        }
    }

    if (write) write.uid = uid;
    const localPayload = {
        ...serialized,
        _syncMeta: { uid, revision, updatedAt, counts:graphSnapshotCounts(serialized) }
    };
    const saving = graphSyncIdentity(ctx);
    if (hasMetaContext) storeState.graphSyncBase = saving;

    if (!resolveBestGraphSnapshot(localPayload,null).data) return freezeGraphSync(chatId,'待写入图谱结构不完整');
    const savedAt=nowMs();
    let saved;
    try {
        saved=uid && typeof storage.saveGraphWithUid === 'function'
            ? await storage.saveGraphWithUid(chatId, uid, localPayload, {guard:true})
            : await storage.saveGraph(chatId, localPayload);
        if (saved===false) return freezeGraphSync(chatId,'本地图谱未能保存');
    } catch (error) {
        if (error?.code==='GRAPH_CONFLICT') return freezeGraphSync(chatId,'其他窗口已保存更新的图谱');
        if (currentChatId()===chatId) storeState.unsavedGraph=chatId;
        traceFlow('saveFailed',write?.floor ?? -1,{revision},true,chatId);
        throw error;
    }
    if (write) Object.assign(write,{revision,updatedAt});
    if (currentChatId()===chatId) {
        storeState.activeGraphRevision=revision;
        storeState.activeGraphUpdatedAt=updatedAt;
        if (!stagedGuard && storeState.activeGraphChatId===chatId) publishLocal(chatId, serialized, { owned: ownedSnapshot });
        runtimeBus?.emit?.('graph:committed', { chatId, revision, updatedAt });
        runtimeBus?.emit?.('ui:dirty', { slice: 'graph', chatId, revision });
    }
    traceFlow(storage.memoryOnly?'memory':'stored',write?.floor ?? -1,
        {revision,ms:Math.round(nowMs()-savedAt)},!!storage.memoryOnly,chatId);
    let liveCtx = getContext();
    const isSameLiveChat = Boolean(liveCtx?.chatId === chatId && liveCtx?.chatMetadata);
    if (isSameLiveChat && graphSourceChanged(liveCtx,saving))
        return freezeGraphSync(chatId,'本地保存期间聊天标识或后端快照已变化');
    // A detached candidate is not visible to a concurrent generation.
    // Do not send it to the host if its source changed during the disk write.
    if (stagedGuard && !stagedGuard()) return true;
    if (syncBackend && isSameLiveChat) {
        const built = await buildBackendBackupEnvelopeAsync(serialized, { uid, ownerChatId: chatId, revision, updatedAt });
        if (currentChatId() !== chatId || (stagedGuard && !stagedGuard())) return true;
        liveCtx = getContext();
        if (storeState.blockedGraphChat === chatId || graphSourceChanged(liveCtx,saving))
            return freezeGraphSync(chatId,'本地保存期间聊天标识或后端快照已变化');
        if (built.reason === 'invalid_graph') return freezeGraphSync(chatId,'待备份图谱结构不完整');
        if (!built.ok) {
            if (getContext()?.chatId === chatId) {
                storeState.backendSyncStatus = 'too_large';
                storeState.backendSyncBytes = built.bytes || 0;
                storeState.backendSyncError = `超过后端快照上限 (${Math.round((built.bytes || 0) / 1024)} KB)`;
            }
            traceFlow('backup',write?.floor ?? -1,{revision},true,chatId);
            console.warn(MODULE, '轻量图谱备份超过 4MB 上限，已跳过后端同步，仅保留本地 IndexedDB:', built);
            if (uidCreated) {
                try { liveCtx.saveMetadataDebounced?.(); } catch { /* ignore */ }
            }
        } else {
            liveCtx.chatMetadata[BACKEND_BACKUP_KEY] = built.envelope;
            storeState.graphSyncBase = graphSyncIdentity(liveCtx);
            if (getContext()?.chatId === chatId) {
                storeState.backendSyncBytes = built.bytes;
                storeState.backendSyncStatus = 'pending';
                storeState.backendSyncError = '';
            }
            const floor=write?.floor ?? -1;
            const task=queueHostBackup(liveCtx,built.envelope,revision,floor);
            // A prompt host confirmation can be reflected in the same refresh.
            // Leave a slow save running independently, with no parallel retry.
            try { await boundedTurnWait(task,150,null); }
            catch { traceFlow('syncPending',floor,{revision},false,chatId); }
        }
    } else if (uidCreated && isSameLiveChat) {
        try { liveCtx.saveMetadataDebounced?.(); } catch { /* ignore */ }
    }

    return true;
}

// Shared transaction for detached writes. Call only inside enqueueGraphWrite.
// A change during storage is compensated under the same serial write permit.
// The caller applies its in-memory delta synchronously on success.
export async function commitStagedGraph(chatId,data,{valid,version=graph.graphVersion,targetGraph=graph,syncBackend=true}={}) {
    const write=storeState.activeWriteContext;
    if (!write || write.chatId!==chatId) return false;
    const current=()=>write===storeState.activeWriteContext && storeState.sessionEpoch===write.owner &&
        currentChatId()===chatId && storeState.activeGraphChatId===chatId && graph.graphVersion===version &&
        (!valid || valid());
    if (!current()) return false;
    if (!await persistSerializedData(chatId,data,{syncBackend,targetGraph,stagedGuard:current})) return false;
    if (!current()) {
        await persistCurrentGraph(chatId,{syncBackend});
        return false;
    }
    publishLocal(chatId,data);
    return true;
}

export async function persistCurrentGraph(targetChatId = currentChatId(), options = {}) {
    // An already-running source-chat write may finish after a chat switch;
    // CHAT_CHANGED waits for the queue before loading the next graph.
    if (!targetChatId || (currentChatId() !== targetChatId && storeState.activeWriteContext?.chatId !== targetChatId)) return false;
    const data = graph.serialize({ binaryEmbeddings: true });
    // Save only source fingerprints, never message text. A script can save
    // and reload the chat before any render event or generation interceptor.
    if (targetChatId === storeState.activeGraphChatId && floorState.lastChatFloorStamps.length) {
        data._floorStamps = floorState.lastChatFloorStamps.map(key => key.split('#', 1)[0]);
    }
    return persistSerializedData(targetChatId, data, { ...options, ownedSnapshot: true });
}
