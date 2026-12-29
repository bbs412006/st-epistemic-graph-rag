// Haro runtime · Yielding vector maintenance and legacy embedding import.
import { getContext } from '../../../extensions.js';
import { embedder, graph, storage } from './runtime_session.js';
import { archiveState, floorState, jobState, panelState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { currentChatId, getSettings, log } from './runtime_config.js';
import { enqueueGraphWrite, commitStagedGraph, freezeGraphSync, graphSourceChanged } from './graph_commit.js';
import { beginManualJob, finishManualJob, backgroundSuspended, boundedTurnWait, createLinkedAbort, judgeDeferred, queueTurnTask, rubyBusy, turnBusy } from './turn_lifecycle.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { beginLiveOp, recordMemoryOp, setMemoryProgress, silentFailureReason, traceFlow } from './diagnostics.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { drainDeferredSilentJobs } from './task_recovery.js';
import { drainDeferredAutoJudge } from './judge_queue.js';

const probedChatIds = new Set();

// Capture the chat object and configuration revision as well as the display
// name. Changing away and back must not revive an earlier asynchronous write.
function vectorSession(chatId) {
    const chat = getContext()?.chat, space = embedder.spaceId, revision = embedder.revision;
    return {
        space, revision,
        current: () => storeState.activeGraphChatId === chatId && currentChatId() === chatId &&
            getContext()?.chat === chat && space === embedder.spaceId && revision === embedder.revision
    };
}

// The database record, not the live graph, is the source of truth for the
// current revision. Keep all non-vector fields, including old schema and
// source stamps, byte-for-byte intact. Never attach by array position.
function patchStoredVectors(stored,updates) {
    let count=0;
    const facts=stored.facts.map(pair=>{
        const [id,row]=pair;
        const target=graph.facts.get(id);
        const patch=updates.get(target);
        if (!patch || !target || target.content!==row.content || !patch.embeddingSpace) return pair;
        // A legacy binding must refer to the exact vector that was probed.
        if (!patch.embedding && (row.embeddingSpace || !row.embedding?.length ||
            row.embedding.length!==target.embedding?.length || row.embedding.some((n,i)=>n!==target.embedding[i]))) return pair;
        count++;
        return [id,{...row,embeddingSpace:patch.embeddingSpace,...(patch.embedding && {embedding:patch.embedding})}];
    });
    const knowledgeEdges=(stored.knowledgeEdges || []).map(([npc,edges])=>[npc,edges.map(pair=>{
        const [id,row]=pair;
        const target=graph.knowledgeEdges.get(npc)?.get(id);
        const patch=updates.get(target);
        if (!patch?.distortedEmbedding || !patch.distortedEmbeddingSpace || row.forgotten ||
            row.distortedContent!==target?.distortedContent) return pair;
        count++;
        return [id,{...row,distortedEmbedding:patch.distortedEmbedding,distortedEmbeddingSpace:patch.distortedEmbeddingSpace}];
    })]);
    if (count!==updates.size) return null;
    return {...stored,facts,...(stored.knowledgeEdges && {knowledgeEdges})};
}

async function saveVectorUpdates(chatId, updates, active) {
    const write=storeState.activeWriteContext;
    const version=graph.graphVersion;
    const current=()=>write?.chatId===chatId && storeState.activeWriteContext===write &&
        write.owner===storeState.sessionEpoch && storeState.activeGraphChatId===chatId &&
        !storeState.unsavedGraph && currentChatId()===chatId && version===graph.graphVersion &&
        !graphSourceChanged(getContext(),storeState.graphSyncBase) && active();
    if (!updates.size || !current()) return 0;
    // Hosts without chat metadata have no UID-backed record to patch.
    // Keep the cache in memory until their next ordinary graph save.
    if (!write.uid && !getContext()?.chatMetadata) return graph.commitEmbeddingUpdates(updates);
    // The first save of an in-memory graph needs an ordinary paired revision.
    // Never create a local-only revision for a chat that has no original.
    if (!write.uid && !write.revision && !storeState.graphSyncBase?.envelope) {
        const data=graph.serialize({binaryEmbeddings:true});
        if (floorState.lastChatFloorStamps.length) data._floorStamps=floorState.lastChatFloorStamps.map(k=>k.split('#',1)[0]);
        if (!await commitStagedGraph(chatId,data,{version,valid:active}) || !current()) return 0;
    }
    const {uid,revision}=write;
    if (!uid || !storage.saveGraphWithUid) return 0;
    let before,after;
    try {
        const ok=await storage.saveGraphWithUid(chatId,uid,null,{guard:true,valid:current,patch:stored=>{
            if (stored?._syncMeta?.uid!==uid || stored._syncMeta.revision!==revision) return null;
            before=stored;
            after=patchStoredVectors(stored,updates);
            return after;
        }});
        if (ok===false) return 0;
        if (!current()) {
            // Cancellation after IndexedDB accepted the put. The guard rejects
            // a concurrent writer instead of restoring over a newer record.
            if (before) await storage.saveGraphWithUid(chatId,uid,null,{guard:true,patch:()=>before});
            return 0;
        }
    } catch (err) {
        if (err?.code==='GRAPH_CONFLICT') {
            if (write.owner===storeState.sessionEpoch) freezeGraphSync(chatId,'其他窗口已保存更新的图谱');
            return 0;
        }
        throw err;
    }
    if (after) storeState.published={chatId,data:after};
    return graph.commitEmbeddingUpdates(updates);
}

export function scheduleTurnVectors(floor) {
    if (!embedder.enabled || !embedder.spaceId || !Number.isInteger(floor) || typeof setTimeout!=='function') return;
    jobState.vectorFloors.add(floor);
    if (jobState.vectorTimer!=null || backgroundSuspended()) return;
    const cid=currentChatId(), epoch=jobState.turnQueueEpoch,space=embedder.spaceId,revision=embedder.revision;
    jobState.vectorTimer=setTimeout(()=>{
        jobState.vectorTimer=null;
        if (currentChatId()!==cid || jobState.turnQueueEpoch!==epoch || !getSettings().enabled || !jobState.vectorFloors.size ||
            space!==embedder.spaceId || revision!==embedder.revision) return;
        if (jobState.preparingGeneration?.chatId===cid || embedder.foregroundBusy || turnBusy(cid) || judgeDeferred(cid) || rubyBusy(cid) || detectTransAmPresence(getContext(),globalThis).busy) {
            scheduleTurnVectors(jobState.vectorFloors.values().next().value);
            return;
        }
        const floors=new Set(jobState.vectorFloors);
        jobState.vectorFloors.clear();
        queueTurnTask(cid,'vector',async signal=>{
            const active=()=>!signal?.aborted && currentChatId()===cid && epoch===jobState.turnQueueEpoch &&
                space===embedder.spaceId && revision===embedder.revision && !backgroundSuspended();
            const batch=graph.pendingEmbeddingTargets(space,embedder.dimension).filter(row=>
                floors.has(row.npc ? row.target.learnedAtMsg:graph.facts.get(row.id)?.messageId));
            for(let i=0;active() && i<batch.length;i+=12) {
                if (jobState.preparingGeneration?.chatId===cid || embedder.foregroundBusy) {
                    for (const pending of floors) scheduleTurnVectors(pending);
                    return;
                }
                const targets=batch.slice(i,i+12);
                const call=createLinkedAbort(signal);
                let vectors;
                try {
                    vectors=await boundedTurnWait(embedder.embedTexts(targets.map(t=>t.text),{signal:call.signal,maintenance:true,strict:true}),20000,signal,call.abort);
                } finally {
                    call.cleanup();
                }
                if (!vectors?.length || !active()) return;
                await enqueueGraphWrite(cid,()=>saveVectorUpdates(cid,
                    graph.embeddingUpdates(targets,vectors,space,embedder.dimension),active));
            }
        }).catch(err=>{
            if (err?.name==='AbortError') return;
            const http=Number.isSafeInteger(err?.status) ? err.status : undefined;
            traceFlow('vectorMaintenance',floor,{...(http?{http}:{})},true,cid);
            if (cid===currentChatId()) {
                recordMemoryOp(cid,{
                    opType:'api_failed', floor, title:'后台向量补齐',
                    summary:silentFailureReason(err,'request',http)
                });
            }
        });
    },900);
    jobState.vectorTimer?.unref?.();
}

export async function reindexVectors() {
    const chatId = getContext()?.chatId;
    if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return;
    if (jobState.turnTasks.size || rubyBusy(chatId) || scoreState.recallJudgeJob) throw Error('请先结束当前记忆任务或分析');
    const {space,current} = vectorSession(chatId);
    if (!space) { setMemoryProgress('先在向量 API 中选择连接并保存'); return; }
    const controller = new AbortController();
    const job = beginManualJob('reindex',{chatId,stop:false,controller});
    const liveOp = beginLiveOp(chatId, {
        opType: 'reindex',
        title: '补齐记忆向量',
        summary: '正在核对向量空间与待补齐记忆…'
    });
    job._liveOp = liveOp;
    let done = 0, rumors = 0, dimension = embedder.dimension, failure = null;
    const active = () => archiveState.backfillJob === job && !job.stop && current() &&
        (!dimension || !embedder.dimension || dimension === embedder.dimension);
    const options = {strict:true,batchSize:12,signal:controller.signal,maintenance:true};
    try {
        // On reload a matching model name alone does not establish its shape.
        if (!dimension && ([...graph.facts.values()].some(f => f.embeddingSpace === space && f.embedding?.length) ||
            [...graph.knowledgeEdges.values()].some(edges => [...edges.values()].some(e=>e.distortedEmbeddingSpace === space)))) {
            setMemoryProgress('补向量 · 正在核对模型维度');
            dimension = (await embedder.embedText('SYNTHETIC_LOCAL_TEST',options))?.length;
            if (!active()) throw Error('向量空间已变化');
        }
        const pending = graph.pendingEmbeddingTargets(space,dimension);
        if (!pending.length) { setMemoryProgress('当前聊天的事实与传闻向量均已补齐'); return; }
        // Facts and distorted accounts share a single queue, cancellation
        // signal and retry policy. Never start another pass after a stop.
        for (let start = 0; start < pending.length && active(); start += 12) {
            const batch = pending.slice(start, start + 12);
            setMemoryProgress(`补向量 · 已保存 ${done}/${pending.length}，正在批量处理 ${start + 1}-${start + batch.length}/${pending.length}`);
            const vectors = await embedder.embedTexts(batch.map(row => row.text),options);
            if (!active()) break;
            dimension ||= vectors[0]?.length;
            const saved = await enqueueGraphWrite(chatId, async () => {
                if (!active()) return 0;
                const updates = graph.embeddingUpdates(batch,vectors,space,dimension);
                if (updates.size !== batch.length) throw Error('向量维度或记忆内容已变化，请重新补齐');
                return saveVectorUpdates(chatId,updates,active);
            });
            if (!saved) break;
            done += saved;
            rumors += batch.filter(row=>row.npc).length;
        }
        if (!job.stop && done < pending.length) throw Error('向量空间或来源已变化，请重新补齐');
        if (archiveState.backfillJob === job && currentChatId() === chatId) {
            setMemoryProgress(`${job.stop ? '已停止' : '补向量完成'} · 已保存 ${done} 条（含传闻 ${rumors} 条）`);
        }
    } catch (err) {
        if (!job.stop && err?.name !== 'AbortError') {
            failure = err;
            const http = Number.isSafeInteger(err?.status) ? err.status : undefined;
            traceFlow('vectorMaintenance', -1, { ...(http ? { http } : {}) }, true, chatId);
        }
        if (archiveState.backfillJob === job && currentChatId() === chatId) {
            setMemoryProgress(`${job.stop ? '已停止' : '补向量暂停 · ' + err.message} · 已保存 ${done} 条（含传闻 ${rumors} 条）`);
        }
    } finally {
        finishManualJob(job);
        if ((done > 0 || failure) && currentChatId() === chatId) {
            const failSummary = failure ? silentFailureReason(failure, 'request', failure?.status) : '';
            liveOp.finish({
                opType: failure ? 'api_failed' : 'reindex',
                status: failure ? 'error' : (job.stop ? 'stopped' : 'done'),
                title: job.stop ? '补向量已停止' : failure ? '补向量失败' : '向量索引更新',
                summary: failure
                    ? `${failSummary}${done > 0 ? `（已保存 ${done - rumors} 条事实和 ${rumors} 条传闻）` : ''}`
                    : `已保存 ${done - rumors} 条事实和 ${rumors} 条传闻的向量`,
                stats: { done, rumors, aborted: Boolean(job.stop), ...(failure ? { failed: true } : {}) }
            });
        } else if (!liveOp.settled) {
            liveOp.discard();
        }
        syncHaroBridgeState();
        refreshMemoryPanel();
        uiHooks.syncHaroFab();
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}

export async function bindLegacyVectors({force = false, confirmed = false, revision} = {}) {
    const chatId = currentChatId();
    const skip = message => ({status:'skipped',ok:false,noticeKind:'muted',bound:0,message});
    if (!chatId || chatId !== storeState.activeGraphChatId || archiveState.backfillJob) return skip('当前状态无需认领旧向量。');
    if (force && !confirmed) return skip('请先确认是否沿用未验证的向量。');
    const session = vectorSession(chatId);
    if (!session.space) throw Error('请先配置并保存向量 API');
    if (force && revision !== session.revision) return skip('向量配置已变化，请重新确认。');
    const version = graph.graphVersion;
    const legacy = graph.getLegacyUnboundVectors();
    if (!legacy.length) return skip('当前没有未绑定空间的旧向量。');
    const samples = legacy.slice(0,3).map(v=>({text:v.content,embedding:v.embedding}));
    const res = force
        ? {status:'matched', spaceId:session.space, dimension:embedder.dimension ||
            (await embedder.embedText('SYNTHETIC_LOCAL_TEST',{strict:true}))?.length}
        : await embedder.probeLegacySpace(samples);
    const changed = () => skip('聊天、向量空间或记忆已变化，请重新核对。');
    const active = () => !archiveState.backfillJob && session.current() && graph.graphVersion === version;
    if (!active()) return changed();
    if (res?.status === 'matched') {
        const dim = res.dimension || samples[0].embedding.length;
        const same = () => active() && res.spaceId === session.space &&
            (res.revision == null || res.revision === session.revision) &&
            (!embedder.dimension || dim === embedder.dimension);
        if (!same()) return changed();
        const bound = await enqueueGraphWrite(chatId, async () => {
            if (!same()) return 0;
            const updates = new Map();
            graph.bindLegacyEmbeddingSpace(session.space,dim,updates);
            return saveVectorUpdates(chatId,updates,same);
        });
        if (!session.current() || (!bound && !same())) return changed();
        if (bound) {
            panelState.lastProbeStatus = `${force ? 'forced' : 'matched'} (${bound})`;
            uiHooks.updateStatus();
            const remaining = graph.getLegacyUnboundVectors().length;
            return {...res,ok:true,noticeKind:'ok',bound,
                message:`${force ? '已沿用当前空间' : '探针匹配成功'}，已认领 ${bound} 条旧向量。` +
                    (remaining ? `另有 ${remaining} 条未匹配，请重新补齐。` : '')};
        }
        return skip('没有符合当前模型维度的旧向量，请重新补齐。');
    }
    panelState.lastProbeStatus = res?.status ? `${res.status}${res.reason ? ':' + res.reason : ''}` : 'skipped';
    refreshMemoryPanel();
    if (res?.status === 'mismatch') {
        return {...res,ok:false,noticeKind:'warn',
            message:'旧向量与当前向量空间不匹配，请点击「为旧记忆补齐向量」重新生成。'};
    }
    if (res?.status === 'error') {
        return {...res,ok:false,noticeKind:'error',message:'旧向量探针校验失败。' + (res.error || '请检查接口后重试。')};
    }
    return skip('未执行旧向量认领。');
}

const probingChatIds = new Set();

export function scheduleLegacyProbeIfNeeded(chatId) {
    if (!chatId || chatId !== currentChatId() || !embedder.enabled || probedChatIds.has(chatId) || probingChatIds.has(chatId)) return;
    if (!graph.getLegacyUnboundVectors().length) return;
    probingChatIds.add(chatId);
    panelState.lastProbeStatus = 'probing';
    void bindLegacyVectors().then(result => {
        if (result?.ok || result?.status === 'mismatch' || !graph.getLegacyUnboundVectors().length) {
            probedChatIds.add(chatId);
        } else if (result?.status === 'skipped' && chatId === currentChatId() && panelState.lastProbeStatus === 'probing') {
            panelState.lastProbeStatus = 'idle';
            refreshMemoryPanel();
        }
    }).catch(err => {
        if (chatId === currentChatId()) panelState.lastProbeStatus = 'error';
        log('旧向量探针失败:', err);
    }).finally(() => {
        probingChatIds.delete(chatId);
    });
}
