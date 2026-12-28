// Haro runtime · Explicit smart backfill can revisit a verified fact without
// replacing the event, its identifiers, or a different character's account.
import { selectedRoleReader } from './branch_sync.js';
import { reviewTurn } from './turn_review.js';
import { applyTurnPatch } from './turn_patch.js';
import { settlePendingFloor } from './graph_extraction.js';
import { getSettings } from './runtime_config.js';
import { reconcileRejectedPairs } from './floor_evidence.js';
import { rowData, isReadableChatRow, missingFoldedOriginal } from './floor_source.js';
import { traceApiCall } from './diagnostics.js';
import { boundedTurnWait, isTimeoutError } from './turn_lifecycle.js';
import { buildBackfillSystemPrompt, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { extractJsonPayload } from './model_json.js';
import { auditWrite } from './write_audit.js';
import { DEFAULT_GRANT_REVIEW_RULES, resolveCustomPrompt } from './prompt_registry.js';

export function grantReviewSources(target,ctx,allowedFloors) {
    const read=selectedRoleReader(ctx.chat);
    const result=[];
    for (const event of target.events.values()) {
        const floor=event.messageId,row=ctx.chat[floor],bf=event.backfill;
        if (!allowedFloors.has(floor) || !isReadableChatRow(row) ||
            missingFoldedOriginal(row) || event.manual || event.manualAccepted || event.npcRepair || event.segmentOf || event.segmentIds?.length ||
            event.sourceDeleted || event.partialDelta || event.incompleteExtraction ||
            bf?.book || bf?.sourceDeleted || bf?.attemptOnly || bf?.confirmedBody || bf?.manualAccepted || (bf && bf.refs?.length!==1) ||
            !target.factsByFloor.get(floor)?.size) continue;
        const prose=read(event);
        if (!prose) continue;
        const {gaps}=reviewTurn({graph:target,event,floor,prose,raw:rowData(row).text,rawBackfill:!!bf,
            autoCommitments:getSettings().autoCommitments!==false});
        const missing=gaps.filter(g=>g.kind==='grant' && g.sourceType && g.factId && g.npcId);
        if (!missing.length) continue;
        const only=missing.length===gaps.length && !event.refusedGrantCount && !event.rejectedPairs?.length &&
            !bf?.refusedGrantCount && !bf?.rejectedFactIds?.length;
        result.push({floor,prose,event,gaps:missing,only});
    }
    return result;
}

function hasReviewedNoGrant(event, factId, npcId) {
    return Array.isArray(event?.reviewedNoGrantPairs) &&
        event.reviewedNoGrantPairs.some(p => p?.factId === factId && p?.npcId === npcId);
}

function recordReviewedNoGrant(event, factId, npcId) {
    if (!event || !factId || !npcId || hasReviewedNoGrant(event, factId, npcId)) return false;
    if (!Array.isArray(event.reviewedNoGrantPairs)) event.reviewedNoGrantPairs = [];
    event.reviewedNoGrantPairs.push({ factId, npcId });
    return true;
}

export async function supplementBackfillKnowledge(target,ctx,allowedFloors,{signal,check,setProgress,audit}) {
    const result={added:0,checked:0,pending:0,failed:0,settled:0,reviewed:0};
    const sources=grantReviewSources(target,ctx,allowedFloors);
    if (!sources.length) return result;
    const settings=getSettings();
    const cfg={...settings.summaryApi};
    const grantRules=resolveCustomPrompt(settings.customPrompts,'grantReview',DEFAULT_GRANT_REVIEW_RULES);
    const systemPrompt=buildBackfillSystemPrompt(grantRules,{mode:cfg.mode,customSystemPrefix:cfg.customSystemPrefix});
    // Split even one long floor. Retry only on another explicit smart pass.
    const batches=[];
    let batch=[],size=0;
    for (const source of sources) {
        for(const gap of source.gaps) {
            const fact=target.facts.get(gap.factId);
            if (!fact) continue;
            const input=JSON.stringify({floor:source.floor,factId:gap.factId,content:fact.content,npcId:gap.npcId,
                sourceType:gap.sourceType,quote:gap.text,protagonist:target.npcs.get(target.personaIdAtFloor(source.floor))?.name});
            if (batch.length && (batch.length>=12 || size+input.length>7500)) {
                batches.push(batch);batch=[];size=0;
            }
            batch.push({source,gap,input});
            size+=input.length;
        }
    }
    if (batch.length) batches.push(batch);
    result.checked=sources.reduce((n,s)=>n+s.gaps.length,0);
    for (const [index,group] of batches.entries()) {
        if (signal?.aborted) return result;
        check();
        setProgress('正在核对遗漏的角色记忆 · 第 '+(index+1)+' / '+batches.length+' 批');
        const prompt=group.map(({input},i)=>'SOURCE '+i+'\n'+input).join('\n\n');
        const controller=typeof AbortController==='function'?new AbortController():null;
        const cancel=()=>controller?.abort();
        signal?.addEventListener?.('abort',cancel,{once:true});
        let items;
        try {
            items=await traceApiCall('智能补缺 · 知情核对',ctx,async diagnostics=>{
                const raw=await boundedTurnWait(generateSummary(cfg,{...STRUCTURED_EXTRACTION_OPTIONS,systemPrompt,prompt,signal:controller?.signal || signal,diagnostics,
                    graphBuild:true,requireComplete:true,timeoutMs:90000},ctx),90000,signal,cancel);
                diagnostics.responseChars=raw?.length;
                diagnostics.decoding=true;
                const parsed=extractJsonPayload(raw);
                if (!Array.isArray(parsed?.items)) throw Object.assign(Error('缺少知情核对结果'), { code: 'INVALID_JSON' });
                return parsed.items;
            });
        } catch (err) {
            if (signal?.aborted) return result;
            check();
            result.failed++;
            const stop=isTimeoutError(err)||err?.name==='AbortError'||[401,403,429].includes(err?.status);
            const why=Number.isInteger(err?.status) ? '接口返回 HTTP '+err.status :
                stop ? '知情核对超时或中止' : '知情核对请求失败或返回格式错误';
            for (const {source,gap} of group) auditWrite(audit,target,source.floor,gap,'旧档补缺','未补齐',why);
            if (stop) {
                result.failed += batches.length - index - 1;
                for (const remaining of batches.slice(index+1)) for (const {source,gap} of remaining) {
                    auditWrite(audit,target,source.floor,gap,'旧档补缺','未核对','前一批核对中止，未发送此项');
                }
                break;
            }
            continue;
        } finally {
            signal?.removeEventListener?.('abort',cancel);
        }
        if (signal?.aborted) return result;
        check();
        for (const [i,{source,gap}] of group.entries()) {
            const answers=items.filter(x=>x && String(x.source)===String(i));
            const {floor,prose,event}=source;
            if (answers.length!==1 || !Array.isArray(answers[0].grants)) {
                auditWrite(audit,target,floor,gap,'旧档补缺','未补齐',answers.length>1 ?
                    '同一来源返回多份结果' : '缺少本项对应的来源或授权列表');
                continue;
            }
            const fullRoster=[...new Set([...(Array.isArray(event.participants)?event.participants:[]),
                ...(Array.isArray(event.earlierParticipants)?event.earlierParticipants:[]),gap.npcId])];
            const patch=await applyTurnPatch(target,{event,floor,prose,gaps:[gap],grantsOnly:true,audit,
                payload:{grants:answers[0].grants,present:fullRoster},canCommit:()=>!signal?.aborted});
            if (!patch) {
                auditWrite(audit,target,floor,gap,'旧档补缺','未补齐','本楼来源或分支不再符合补缺条件');
                continue;
            }
            if (!patch.addedGrants) {
                // Model explicitly confirmed empty grants:[] per prompt rules; record so
                // reviewTurn does not endlessly re-request this candidate pair.
                if (answers[0].grants.length === 0 && recordReviewedNoGrant(event, gap.factId, gap.npcId)) {
                    target.graphVersion++;
                    result.reviewed++;
                }
                continue;
            }
            result.added+=patch.addedGrants;
            reconcileRejectedPairs(target,event,{pairs:patch.grantedPairs,floor,clearIncomplete:true});
        }
    }
    for (const {event,prose,floor,gaps,only} of sources) {
        const remaining=gaps.filter(g=>!target.knowledgeAt(g.npcId,g.factId,floor) && !hasReviewedNoGrant(event,g.factId,g.npcId));
        if (remaining.length) {result.pending+=remaining.length;continue;}
        if (!only || !event.reviewPending) continue;
        if (!event.backfill) {
            if (settlePendingFloor(target,floor,ctx)) result.settled++;
        } else if (!reviewTurn({graph:target,event,prose,floor,rawBackfill:true,
            autoCommitments:getSettings().autoCommitments!==false}).gaps.length) {
            delete event.reviewPending;
            event.backfill.archiveComplete=true;
            target.graphVersion++;
            result.settled++;
        }
    }
    return result;
}
