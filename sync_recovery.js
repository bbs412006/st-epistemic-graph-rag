// Haro runtime · Review two existing snapshots, never a reconstructed live graph.
import { getContext } from '../../../extensions.js';
import { graph, storage } from './runtime_session.js';
import { storeState } from './runtime_state.js';
import { floorStamp } from './floor_source.js';
import { BACKEND_BACKUP_KEY, buildBackendBackupEnvelopeAsync, graphSnapshotCounts, reattachLocalEmbeddings, resolveBestGraphSnapshot, stripEmbeddingsFromSerialized, verifiedIndexDrift } from './backend_sync.js';
import { generateGraphUid, graphSourceChanged, graphSyncIdentity, queueHostBackup } from './graph_commit.js';
import { recordMemoryOp, traceFlow } from './diagnostics.js';
import { exportGraphJson as exportGraphJsonImpl } from './graph_io.js';

function copyRecoveryData(data) {
    if (typeof structuredClone==='function') return structuredClone(data);
    return JSON.parse(JSON.stringify(data,(_,v)=>ArrayBuffer.isView(v) ? Array.from(v) : v));
}

const snapshotLabels={
    facts:'事实',events:'事件',npcs:'角色档案',knowledgeEdges:'角色知情权',personas:'主角档案',
    activePersonaId:'当前主角',personaFloors:'主角楼层归属',_floorStamps:'楼层指纹',_staleInline:'失效建图标记',
    commitments:'约定与伏笔',swipeBranches:'候选分支',floorSummaries:'每楼纪要',beliefObservations:'角色认知',
    verifiedRecalls:'召回次数',judgeFeedback:'评分反馈',learnedAliases:'学习代称',autoLeakCorrections:'越界纠错',recallLog:'提及记录',entities:'实体索引',
    messagePresence:'在场记录',coveredFloors:'覆盖楼层',archivedNpcs:'背景角色',excludedNpcs:'排除角色',
    stateSchema:'状态格式',roleSchema:'档案格式',factSeq:'事实序号',timeAnchor:'时间基准',followupImport:'约定迁移'
};
function snapshotSummary(data) {
    const [facts,events,npcs,,,promises]=graphSnapshotCounts(data);
    return `事实 ${facts} · 事件 ${events} · 角色 ${npcs} · 约定 ${promises}`;
}

function conflictLog(chatId,title,revision,fields) {
    recordMemoryOp(chatId,{opType:'storage',title,summary:`修订 ${revision} · ${fields.join('、')}`,
        stats:{revision,fields}});
}

// Captions and counts only. A private excerpt is computed on explicit request
// and is never attached to a trace, toast, diagnostic log or host metadata.
export function snapshotReviewState(chatId) {
    const review=storeState.snapshotConflict;
    if (!review || review.chatId!==chatId || review.epoch!==storeState.sessionEpoch) return null;
    return {revision:review.revision,token:review.token,fields:review.fields,
        local:snapshotSummary(review.local),backend:snapshotSummary(review.backend),canChoose:review.canChoose};
}

function currentReview(token) {
    const review=storeState.snapshotConflict;
    if (!review || review.token!==token || !snapshotReviewState(getContext()?.chatId))
        throw Error('聊天或冲突记录已变化，请重新核对');
    return review;
}

export function snapshotExamples(token) {
    const review=currentReview(token);
    const left=stripEmbeddingsFromSerialized(review.local),right=stripEmbeddingsFromSerialized(review.backend);
    const rows=[];
    const captions={content:'内容',name:'姓名',messageId:'来源楼层',id:'编号',shortId:'标记',
        sourceType:'获知方式',learnedAtMsg:'获知楼层',forgotten:'已遗忘',confidence:'可信度',
        profile:'档案',relations:'关系',isSecret:'保密',distortedContent:'转述内容',status:'状态',
        summary:'摘要',timestamp:'记录时间',aliases:'别名',quote:'引文',location:'地点',present:'在场角色'};
    function sample(a,b,path) {
        if (a===b || rows.length>=6) return;
        if (a && b && typeof a==='object' && typeof b==='object' && Array.isArray(a)===Array.isArray(b)) {
            for (const k of new Set([...Object.keys(a),...Object.keys(b)])) {
                const pair=Array.isArray(a) && a.length===2 && b.length===2 &&
                    ['string','number'].includes(typeof a[0]) && a[0]===b[0] && k==='1';
                const label=pair ? (typeof a[0]==='number'?'第 '+a[0]+' 楼':String(a[1]?.shortId || a[0]).slice(0,48)) :
                    Array.isArray(a) ? '第 '+(Number(k)+1)+' 项' : Object.hasOwn(captions,k)?captions[k]:k.slice(0,48);
                sample(Object.hasOwn(a,k)?a[k]:undefined,Object.hasOwn(b,k)?b[k]:undefined,path+' · '+label);
                if (rows.length>=6) return;
            }
        } else {
            const brief=v=>v===undefined?'缺失':v===null?'空值':typeof v==='object'?
                (Array.isArray(v)?'共 '+v.length+' 项':'有记录'):String(v).slice(0,160);
            rows.push({path,local:brief(a),backend:brief(b)});
        }
    }
    for (const k of review.keys) sample(left[k],right[k],snapshotLabels[k] || k);
    return rows;
}

export async function exportSnapshotSide(side,token,revision) {
    if (!['local','backend'].includes(side)) throw Error('未选择存档来源');
    let data;
    if (revision==null) {
        const review=currentReview(token);
        data=review[side];
        revision=review.revision;
    } else {
        const history=storeState.recoveryHistory;
        if (!history || history.token!==token || history.chatId!==getContext()?.chatId ||
            !history.revisions.includes(revision)) throw Error('存档副本已变化，请重新打开聊天');
        const saved=await storage.recoveryPairs(history.chatId,history.uid,{revision});
        if (history!==storeState.recoveryHistory || getContext()?.chatId!==history.chatId ||
            getContext()?.chatMetadata?.epistemic_graph_uid!==history.uid || saved?.revision!==revision)
            throw Error('未能核对修复前副本');
        data=saved[side];
    }
    // Export a normal portable Haro backup. Full originals including local
    // vectors remain in the transactional pair, never in the diagnostic log.
    const detached=new graph.constructor();
    detached.deserialize(copyRecoveryData(data));
    return {filename:`Haro-r${revision}-${side}.json`,json:exportGraphJsonImpl(detached,{includeEmbeddings:false})};
}

export async function loadRecoveryHistory(ctx) {
    const chatId=ctx.chatId,uid=ctx.chatMetadata?.epistemic_graph_uid,epoch=storeState.sessionEpoch;
    if (!uid || !storage.recoveryPairs) return;
    try {
        const revisions=await storage.recoveryPairs(chatId,uid);
        if (epoch===storeState.sessionEpoch && chatId===getContext()?.chatId &&
            uid===getContext()?.chatMetadata?.epistemic_graph_uid && revisions.length) {
            storeState.recoveryHistory={chatId,uid,token:generateGraphUid(),revisions};
        }
    } catch { traceFlow('pairReadFailed',-1,{},true,chatId); }
}

// Called only after structural, ownership and UID checks have passed, while
// the ordinary writer is suspended. A decision never follows a changed chat.
export async function reconcileSnapshotPair(ctx,identity,localRecord,remote,blocked,choice) {
    const {chatId,uid}=identity;
    const epoch=storeState.sessionEpoch,revision=remote.revision,keys=blocked.differences;
    const local=localRecord.graph,backend=remote.graph;
    const fields=keys.map(k=>snapshotLabels[k] || k);
    const stamp=row=>JSON.stringify([floorStamp(row),row?.swipe_id,row?.force_avatar,row?.personaId,row?.is_system]);
    if (!blocked.recoverable) {
        storeState.snapshotConflict=null;
        conflictLog(chatId,'存档归属待核对 · 原件未改动',revision,fields);
        return {...blocked,reason:'图谱归属未通过恢复核验，差异涉及'+fields.join('、')};
    }
    const stamps=(ctx.chat || []).map(stamp);
    const prior=storeState.snapshotConflict;
    const manual=choice && ['local','backend'].includes(choice.side) && prior?.canChoose &&
        prior.token===choice.token && prior.epoch===epoch && prior.uid===uid && prior.chatId===chatId &&
        prior.revision===revision && JSON.stringify(prior.stamps)===JSON.stringify(stamps) &&
        JSON.stringify(prior.local)===JSON.stringify(local) && JSON.stringify(prior.backend)===JSON.stringify(backend);
    const canChoose=!storage.memoryOnly && !!storage.saveGraphWithUid;
    const automatic=canChoose && !choice && verifiedIndexDrift(local,remote,keys,ctx.chat,floorStamp);
    const review={chatId,uid,epoch,revision,stamps,token:generateGraphUid(),canChoose,
        local,backend:copyRecoveryData(backend),fields,keys};
    storeState.snapshotConflict=review;
    const problem=reason=>({...blocked,reason});
    if (!canChoose || !(automatic || manual)) {
        conflictLog(chatId,'存档冲突 · 两份原件均已保留',revision,fields);
        return problem((choice?'存档已变化，原选择已取消':'同一修订的图谱不一致')+'（'+fields.join('、')+'）');
    }
    const savedEnvelope=JSON.stringify(identity.envelope);
    const current=()=>{
        const live=getContext();
        return epoch===storeState.sessionEpoch && live?.chatId===chatId && storeState.snapshotConflict===review &&
            !graphSourceChanged(live,identity) && JSON.stringify(live.chatMetadata?.[BACKEND_BACKUP_KEY])===savedEnvelope &&
            live.chat?.length===stamps.length && stamps.every((s,i)=>stamp(live.chat[i])===s);
    };
    const side=automatic?'local':choice.side;
    const selected=side==='backend'?reattachLocalEmbeddings(backend,local):local;
    const revisionNext=revision+1,updatedAt=Date.now();
    const data={...selected,_syncMeta:{uid,revision:revisionNext,updatedAt,counts:graphSnapshotCounts(selected)}};
    // Validate both the graph reader and the actual host envelope before any
    // persistent change, including for a user-selected version.
    const probe=new graph.constructor();
    probe.deserialize(copyRecoveryData(data));
    const built=await buildBackendBackupEnvelopeAsync(data,{uid,ownerChatId:chatId,revision:revisionNext,updatedAt});
    if (!built.ok || !resolveBestGraphSnapshot(data,null).data) return problem('所选图谱无法安全保存，原件未改动');
    if (!current()) return problem('存档或聊天在核对期间发生了变化');
    const backup={revision,updatedAt,local,backend:review.backend,side,automatic:Boolean(automatic)};
    try {
        const ok=await storage.saveGraphWithUid(chatId,uid,data,{guard:true,valid:current,backup});
        if (!ok) return problem('存档已变化，已取消修复');
    } catch (error) {
        return problem(error?.code==='GRAPH_CONFLICT'?'其他窗口已更新存档，请重新打开聊天':
            '未能同时保存两份原件和新图谱，请检查设备空间');
    }
    if (!current()) return problem('保存时聊天已切换，已保留两份原件，请重新核对');
    const live=getContext();
    live.chatMetadata[BACKEND_BACKUP_KEY]=built.envelope;
    storeState.graphSyncBase=graphSyncIdentity(live);
    storeState.snapshotConflict=null;
    storeState.blockedGraphChat='';
    storeState.backendSyncStatus='pending';
    storeState.backendSyncError='';
    storeState.backendSyncBytes=built.bytes;
    conflictLog(chatId,automatic?'已核对聊天并修复楼层索引':side==='local'?'按选择恢复本机图谱':'按选择恢复酒馆图谱',revisionNext,fields);
    traceFlow(automatic?'indexRepaired':'pairRestored',-1,{revision:revisionNext},false,chatId);
    void queueHostBackup(live,built.envelope,revisionNext,-1);
    return {source:'recovered',data:copyRecoveryData(data),revision:revisionNext,updatedAt};
}
