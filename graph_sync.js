// Haro runtime · Load, reconcile and publish a chat without crossing its UID.
import { loadRecoveryHistory, reconcileSnapshotPair } from './sync_recovery.js';
import { interruptedTasks } from './task_registry.js';
import { getContext } from '../../../extensions.js';
import { enqueueGraphWrite, freezeGraphSync, generateGraphUid, graphSourceChanged, graphSyncIdentity, persistCurrentGraph, persistSerializedData, publishLocal } from './graph_commit.js';
import { graph, storage } from './runtime_session.js';
import { BACKEND_BACKUP_KEY, decodeBackendBackupEnvelope, resolveBestGraphSnapshot, utf8ByteLength } from './backend_sync.js';
import { currentChatId, getSettings, log } from './runtime_config.js';
import { storeState, uiHooks } from './runtime_state.js';
import { browsingOpening, recoverReceipt } from './opening_turn.js';
import { usesTransAmCalendar } from './turn_source.js';
import { reconcileStoredTurns } from './branch_sync.js';
import { scheduleLegacyProbeIfNeeded } from './vector_tasks.js';
import { seedMvpWarehouseScenario } from './graph_commands.js';
import { logFloorStamp, memoryLogStore, traceFlow } from './diagnostics.js';
import { scheduleRecovery } from './task_recovery.js';
import { checkLegacyFollowups } from './followup_tasks.js';

async function syncCurrentChatGraphImpl(chatId,choice) {
    const epoch=storeState.sessionEpoch;
    const context = getContext();
    if (!context || context.chatId !== chatId) return false;
    const original = graphSyncIdentity(context);
    const mainChatId = context.chatMetadata?.main_chat || null;

    let metaRes = null;
    let legacyData = null;

    if (context.chatMetadata && typeof storage.loadGraphByMeta === 'function') {
        const uid = context.chatMetadata.epistemic_graph_uid || null;
        // An already isolated branch with a backend copy must not fall back
        // to the parent alias when the local branch is missing on this device.
        const ownBackup = original.envelope?.ownerChatId === chatId;
        metaRes = await storage.loadGraphByMeta(chatId, { uid, mainChatId:ownBackup ? null : mainChatId });
        if (getContext()?.chatId !== chatId) return false;
    } else {
        legacyData = await storage.loadGraph(chatId);
        if (getContext()?.chatId !== chatId) return false;
    }

    const liveContext = getContext();
    if (!liveContext || liveContext.chatId !== chatId) return false;

    const storedBackendEnvelope = original.envelope;
    const backendEnvelope = await decodeBackendBackupEnvelope(storedBackendEnvelope);
    if (currentChatId() !== chatId) return false;
    if (graphSourceChanged(getContext(), original)) return freezeGraphSync(chatId,'载入期间聊天标识或快照已变化');
    const localRecord = metaRes || (legacyData ? { graph: legacyData } : null);
    if (epoch!==storeState.sessionEpoch) return false;
    let resolved = resolveBestGraphSnapshot(localRecord, backendEnvelope, {chatId,uid:original.uid,mainChatId});
    if (resolved.differences) {
        // An unresolved graph may be read for comparison only. Keep all
        // ordinary saves disabled until the guarded replacement has committed.
        storeState.activeGraphChatId='';
        graph.deserialize({});
        storeState.published=null;
        storeState.blockedGraphChat=chatId;
        resolved=await reconcileSnapshotPair(liveContext,original,localRecord,backendEnvelope,resolved,choice);
        if (epoch!==storeState.sessionEpoch || currentChatId()!==chatId) return false;
    } else {
        storeState.snapshotConflict=null;
        if (choice) return freezeGraphSync(chatId,'存档已变化，原选择已取消');
    }
    if (resolved.source === 'blocked') return freezeGraphSync(chatId,resolved.reason);
    storeState.blockedGraphChat = '';
    if (resolved.source!=='recovered') storeState.graphSyncBase = original;
    if (storage.upgradeCopy) {
        const old=resolved.data;
        const migrate=old && (old.roleSchema??0)<2 &&
            (old.facts?.length || old.npcs?.length || old.personas?.length || old.commitments?.length);
        try {
            const exists=await storage.upgradeCopy(chatId,migrate?old:null,{version:300}) ||
                await storage.upgradeCopy(chatId);
            if (currentChatId()!==chatId) return false;
            storeState.upgradeCopyChat=exists?chatId:'';
        } catch {
            if (currentChatId()!==chatId) return false;
            if (migrate) return freezeGraphSync(chatId,'保存升级副本失败，原图已保留，请检查本机存储空间');
            storeState.upgradeCopyChat='';
        }
    }
    const inherited = backendEnvelope && (backendEnvelope.ownerChatId
        ? backendEnvelope.ownerChatId !== chatId : mainChatId && !metaRes);
    // A copied main chat can carry exactly the same identifiers as a rename.
    // Preserve its contents, but never let it write to the source UID.
    if (metaRes?.needsBranchClone || metaRes?.renamedFrom || inherited) {
        graph.deserialize(resolved.data);
        const fork = Boolean(mainChatId && !metaRes?.renamedFrom);
        if (fork) graph.truncateFromFloor(liveContext.chat?.length || 0);
        if (liveContext.chat?.length && !browsingOpening(liveContext.chat)) {
            graph.ensureBaselineTimeAnchor(liveContext.chat, usesTransAmCalendar());
        }
        const newUid = generateGraphUid();
        liveContext.chatMetadata.epistemic_graph_uid = newUid;
        storeState.graphSyncBase = graphSyncIdentity(liveContext);
        storeState.activeGraphRevision = Math.max(resolved.revision || 0, 0) + 1;
        storeState.activeGraphUpdatedAt = Date.now();
        let copied = false;
        try {
            copied = await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: true });
        } finally {
            // Keep the parent binding intact if local storage failed before the
            // clone could be committed. A retry must start from the same pair.
            const meta = liveContext.chatMetadata;
            if (!copied && meta.epistemic_graph_uid === newUid && meta[BACKEND_BACKUP_KEY] === storedBackendEnvelope) {
                if (original.uid) meta.epistemic_graph_uid = original.uid;
                else delete meta.epistemic_graph_uid;
            }
        }
        if (!copied || currentChatId() !== chatId) return false;
        storeState.activeGraphChatId = chatId;
        if (!await reconcileStoredTurns(liveContext, resolved.data, { branch: fork })) return false;
        uiHooks.updateStatus();
        scheduleLegacyProbeIfNeeded(chatId);
        return true;
    }

    if (resolved.source !== 'none' && resolved.data) {
        graph.deserialize(resolved.data);
        storeState.activeGraphRevision = resolved.revision || 0;
        storeState.activeGraphUpdatedAt = resolved.updatedAt || 0;
        const restoredUid = metaRes?.uid || backendEnvelope?.uid;
        if (liveContext.chatMetadata && !liveContext.chatMetadata.epistemic_graph_uid && restoredUid) {
            liveContext.chatMetadata.epistemic_graph_uid = restoredUid;
            storeState.graphSyncBase = graphSyncIdentity(liveContext);
        }
        if (liveContext.chat?.length && !browsingOpening(liveContext.chat)) {
            graph.ensureBaselineTimeAnchor(liveContext.chat, usesTransAmCalendar());
        }
        log('载入图谱', chatId, 'source=', resolved.source, 'rev=', storeState.activeGraphRevision, 'Facts=', graph.facts.size);

        if (resolved.needBackendSave || metaRes?.legacyKey) {
            if (!await persistCurrentGraph(chatId, { syncBackend: true, preserveMeta: storeState.activeGraphRevision > 0 })) return false;
        } else if (resolved.needLocalSave) {
            if (!await persistSerializedData(chatId, {...resolved.data}, { syncBackend: false, preserveMeta: true })) return false;
            if (backendEnvelope?.schema === 1) {
                storeState.backendSyncStatus = 'synced';
                storeState.backendSyncBytes = utf8ByteLength(JSON.stringify(storedBackendEnvelope));
                storeState.backendSyncError = '';
            }
        } else if (resolved.source!=='recovered' && backendEnvelope?.schema === 1) {
            storeState.backendSyncStatus = 'synced';
            storeState.backendSyncBytes = utf8ByteLength(JSON.stringify(storedBackendEnvelope));
            storeState.backendSyncError = '';
        }
    } else {
        graph.deserialize({});
        storeState.activeGraphRevision = 0;
        storeState.activeGraphUpdatedAt = 0;
        storeState.backendSyncStatus = 'idle';
        storeState.backendSyncBytes = 0;
        storeState.backendSyncError = '';
        if (liveContext.chat?.length && !browsingOpening(liveContext.chat)) {
            graph.ensureBaselineTimeAnchor(liveContext.chat, usesTransAmCalendar());
        }
        if (getSettings().autoSeed) {
            await seedMvpWarehouseScenario(graph);
            await persistCurrentGraph(chatId);
        }
    }
    if (currentChatId() !== chatId || storeState.blockedGraphChat === chatId) return false;
    storeState.activeGraphChatId = chatId;
    if (!await reconcileStoredTurns(liveContext, resolved.data)) return false;
    // Upgrade a legacy graph only once, after reconciling its selected replies.
    // A later revocation, log cleanup or manual reset must not replay old runs.
    if (resolved.data && !Array.isArray(resolved.data.verifiedRecalls) && graph.facts.size &&
        memoryLogStore?.verifiedRecalls && liveContext.chat?.length) {
        const recovered = memoryLogStore.verifiedRecalls(chatId,liveContext.chat,logFloorStamp,graph);
        if (recovered.length) await enqueueGraphWrite(chatId,async()=>{
            if (graph.recordVerifiedRecalls(recovered)) await persistCurrentGraph(chatId);
        });
        if (currentChatId() !== chatId) return false;
    }
    uiHooks.updateStatus();
    scheduleLegacyProbeIfNeeded(chatId);
    return true;
}

export async function syncCurrentChatGraph(choice=null) {
    const context = getContext();
    const chatId = context?.chatId;
    if (!chatId) { uiHooks.updateStatus('未打开聊天'); return false; }

    const epoch=storeState.sessionEpoch;
    if (storeState.syncInFlight?.epoch===epoch && storeState.syncInFlight.chatId === chatId) {
        if (choice) return false;
        return storeState.syncInFlight.promise;
    }

    const prev = storeState.syncInFlight?.promise;
    const task = (async () => {
        if (prev) {
            try { await prev; } catch { /* ignore */ }
            if (getContext()?.chatId !== chatId) return false;
        }
        let loaded;
        if (epoch!==storeState.sessionEpoch) return false;
        storeState.recoveryHistory=null;
        try { loaded = await syncCurrentChatGraphImpl(chatId,choice); }
        catch (err) {
            if (epoch!==storeState.sessionEpoch) return false;
            return freezeGraphSync(chatId,storeState.snapshotConflict?.chatId===chatId ?
                '当前副本未能通过恢复核验' : '图谱载入失败：' + (err?.message || String(err)));
        }
        if (epoch!==storeState.sessionEpoch) return false;
        if (loaded && currentChatId() === chatId) {
            for (const row of interruptedTasks(chatId)) {
                traceFlow('interrupted_'+row.phase,row.floor,{},true,chatId);
            }
            try { await recoverReceipt(getContext()); }
            catch { traceFlow('saveFailed',-1,{},true,chatId); }
            scheduleRecovery();
            if (storeState.published?.chatId !== chatId && !storeState.activeWriteContext) publishLocal(chatId,graph.serialize({binaryEmbeddings:true}));
            // Read only backup keys, never historic vectors on the send path.
            void loadRecoveryHistory(getContext()).then(()=>{
                if (storeState.recoveryHistory?.chatId===chatId && epoch===storeState.sessionEpoch)
                    uiHooks.updateStatus();
            });
            void checkLegacyFollowups().catch(() => log('旧档核对延期'));
        }
        return loaded;
    })();

    const entry = { chatId, epoch, promise: task };
    storeState.syncInFlight = entry;
    try {
        return await task;
    } finally {
        if (storeState.syncInFlight === entry) {
            storeState.syncInFlight = null;
            if (storeState.snapshotConflict?.chatId===chatId && epoch===storeState.sessionEpoch) uiHooks.updateStatus();
        }
    }
}

export async function ensureChatGraphSynced(expectedChatId = currentChatId()) {
    if (!expectedChatId || storeState.snapshotConflict?.chatId===expectedChatId) return false;
    if (storeState.activeGraphChatId === expectedChatId && currentChatId() === expectedChatId) return true;
    await storeState.writeQueue;
    if (currentChatId() !== expectedChatId) return false;
    if (storeState.activeGraphChatId !== expectedChatId) {
        await syncCurrentChatGraph();
    }
    return currentChatId() === expectedChatId && storeState.activeGraphChatId === expectedChatId;
}
