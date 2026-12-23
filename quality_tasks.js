// Haro runtime · Only review a bounded set of ambiguous, non-sensitive
// records. No provider or reader ever runs inside a graph write lock.
import {getContext} from '../../../extensions.js';
import {analysisRoute,currentChatId,getSettings} from './runtime_config.js';
import {graph} from './runtime_session.js';
import {archiveState,storeState,uiHooks} from './runtime_state.js';
import {captureBackfillBatch,detachedBackfillGraph,saveBackfill} from './backfill_commit.js';
import {analysisProvider} from './judge_tasks.js';
import {selectedRoleReader} from './turn_source.js';
import {boundedTurnWait,queueTurnTask,judgeDeferred,rubyBusy} from './turn_lifecycle.js';
import {inheritPaused} from './task_recovery.js';
import {traceApiCall,recordMemoryOp} from './diagnostics.js';
import {createWriteAudit,auditWrite} from './write_audit.js';
import {buildBackfillSystemPrompt,generateSummary} from './provider_api.js';
import {extractJsonPayload} from './model_json.js';

export async function reviewMemoryQuality(target,ctx,{floor=null,signal,check,route,audit,setProgress,allowModel=true}) {
    const stats={changed:0,hidden:0,checked:0,failed:0};
    const report=(f,kind,to)=>{
        auditWrite(audit,target,f.messageId,{factId:f.id},'记忆精简',to?'已合并':'已收起',
            to?'重复信息已合并至 '+to.shortId:'琐碎动作已过滤，可在已精简列表恢复',false);
        stats.hidden++;
    };
    const settings=getSettings();
    const {kind,config}=analysisProvider(settings);
    const plan=target.planMemoryQuality(selectedRoleReader(ctx.chat),{floor,report,chat:ctx.chat});
    stats.changed=plan.changed;
    if (!allowModel || !route || !plan.items.length || config.mode==='tavern' || inheritPaused(settings))return stats;
    // Repeated confirmations are worth checking as a pair. For uncertain
    // gestures wait for a cluster rather than issue one call per gesture.
    const enough=plan.items.filter(t=>!t.target).length>=3;
    const work=plan.items.filter(t=>t.target || enough);
    for(let at=0;at<work.length;at+=12) {
        if (signal?.aborted || route!==analysisRoute() || !getSettings().enabled)break;
        check();
        const items=work.slice(at,at+12);
        const input=target.qualityRequest(items);
        setProgress?.('正在复核重复与琐碎记忆 · '+(at+items.length)+' / '+work.length);
        let answer;
        const controller=typeof AbortController==='function'?new AbortController():null;
        const cancel=()=>controller?.abort();
        signal?.addEventListener?.('abort',cancel,{once:true});
        try {
            answer=await traceApiCall('记忆精简',ctx,async diagnostics=>{
                const raw=await boundedTurnWait(generateSummary(config,{
                    kind,systemPrompt:buildBackfillSystemPrompt(input.system,{mode:config.mode,customSystemPrefix:config.customSystemPrefix}),
                    prompt:input.prompt,diagnostics,requireComplete:true,responseLength:768,timeoutMs:45000,signal:controller?.signal||signal
                },ctx),45000,signal,cancel);
                diagnostics.decoding=true;
                const payload=extractJsonPayload(raw);
                const response=Array.isArray(payload)?{items:payload}:payload;
                if (!Array.isArray(response?.items))throw Error('未返回逐项复核结果');
                return response;
            },floor);
        } catch {
            if (signal?.aborted)break;
            stats.failed+=work.length-at;
            auditWrite(audit,target,floor,null,'记忆精简','保留原文','分析未完成，未复核项维持原状',true);
            break;
        } finally {
            signal?.removeEventListener?.('abort',cancel);
        }
        if(signal?.aborted || route!==analysisRoute() || !getSettings().enabled)break;
        check();
        const result=target.applyQualityReview(items,answer,report);
        stats.checked+=result.changed;
        stats.changed+=result.changed;
        stats.failed+=items.length-result.changed;
        if (floor!==null)break;
    }
    return stats;
}

export function queueMemoryQuality(chatId,floor) {
    if(!graph.needsMemoryReview?.(floor))return;
    const route=analysisRoute(), epoch=storeState.sessionEpoch;
    queueTurnTask(chatId,'quality',async signal=>{
        const active=()=>!signal?.aborted && getSettings().enabled && !judgeDeferred(chatId) && !rubyBusy(chatId) &&
            epoch===storeState.sessionEpoch && chatId===currentChatId() && !archiveState.backfillJob && route===analysisRoute();
        if (!active() || !graph.needsMemoryReview(floor))return;
        const ctx=getContext();
        const batch=captureBackfillBatch(ctx,active);
        const staged=await detachedBackfillGraph(batch);
        const audit=createWriteAudit('后台精简');
        const stats=await reviewMemoryQuality(staged,ctx,{floor,signal,check:batch.check,route,audit});
        if (!active() || (!stats.changed && !stats.failed))return;
        if (stats.changed) await saveBackfill(batch,staged);
        recordMemoryOp(chatId,{opType:'fact_edit',floor,title:'后台记忆精简',
            summary:'精简 '+stats.hidden+' 条，保留所有原始记录'+(stats.failed?'，未完成 '+stats.failed+' 条':''),
            stats:{writeAudit:audit}});
        uiHooks.updateStatus();
    },undefined,null,floor);
}
