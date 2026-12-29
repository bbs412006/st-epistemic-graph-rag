// Haro runtime · Run a manual one-person repair using the same commit guards as backfill.
import { planSources } from './backfill_sources.js';
import { summaryBook } from './floor_source.js';
import { buildRoute, currentChatId, currentStoryFilter, getSettings } from './runtime_config.js';
import { archiveState, jobState, panelState, scoreState, storeState, uiHooks } from './runtime_state.js';
import { beginLiveOp, recordMemoryOp, setMemoryProgress, traceApiCall } from './diagnostics.js';
import { getContext } from '../../../extensions.js';
import { detectTransAmPresence } from './transam_bridge.js';
import { reconcileFloors } from './branch_sync.js';
import { graph } from './runtime_session.js';
import { beginManualJob, finishManualJob, rubyBusy } from './turn_lifecycle.js';
import { syncHaroBridgeState } from './integration_bridge.js';
import { buildBackfillSystemPrompt, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { captureBackfillBatch, detachedBackfillGraph, saveBackfill } from './backfill_commit.js';
import { drainDeferredSilentJobs } from './task_recovery.js';
import { refreshMemoryPanel } from './memory_panel.js';
import { drainDeferredAutoJudge } from './judge_queue.js';
import { applyNpcRepair, buildNpcRepairPrompt, chooseNpcRepairSources, decodeNpcRepair, npcRepairRules } from './npc_repair.js';
import { changedMemorySource, readBackfillBook } from './backfill_inspection.js';
import { retireBackfillEvents } from './backfill_stage.js';
import { seedBackfillNpcsLocally } from './profile_tasks.js';
import { appendWriteAudit, createWriteAudit } from './write_audit.js';
import { resolveCustomPrompt } from './prompt_registry.js';
import { reconcileTransamSyncState } from './transam_sync_state.js';

export async function startNpcRepair(npcId, mode='smart') {
    if (archiveState.backfillJob || jobState.turnTasks.size || rubyBusy(currentChatId()) || scoreState.recallJudgeJob) throw Error('请先结束当前记忆任务或分析');
    const ctx=getContext(), chatId=ctx?.chatId, rows=ctx?.chat, epoch=storeState.sessionEpoch;
    const target=graph.resolveNpcId(npcId), route=buildRoute();
    if(!chatId||chatId!==storeState.activeGraphChatId||!Array.isArray(ctx.chat)||!graph.npcs.has(target)) throw Error('请先打开聊天并选择人物');
    if(!['smart','full'].includes(mode)) throw Error('无效补缺范围');
    if (detectTransAmPresence(ctx, globalThis).busy) throw Error('三红大总结正在运行，请稍后再执行单人物补缺');
    const removal = reconcileFloors(ctx);
    if (removal) await removal;
    if (archiveState.backfillJob || chatId !== currentChatId() || chatId !== storeState.activeGraphChatId) throw Error('聊天或当前记忆任务已切换');
    const controller=typeof AbortController==='function'?new AbortController():null;
    const bookName=summaryBook(ctx), settings=getSettings(), filter=currentStoryFilter(settings);
    const config={...settings.summaryApi};
    const active=()=>storeState.sessionEpoch===epoch && getContext()?.chat===rows &&
        route===buildRoute() && archiveState.backfillJob===job && !job.stop &&
        currentChatId()===chatId && storeState.activeGraphChatId===chatId;
    const progress=message=>{if(archiveState.backfillJob===job&&currentChatId()===chatId)setMemoryProgress(message);};
    const total={added:0,reused:0,duplicates:0,rejected:0,scanned:0,sources:0};
    const writeAudit=createWriteAudit();
    async function readSources(checkpoint) {
        const live=getContext();
        if(!active()||summaryBook(live)!==bookName) throw Error('聊天或总结书已切换');
        const book=await readBackfillBook(live,bookName,controller?.signal);
        if(!active() || summaryBook(getContext())!==bookName ||
            JSON.stringify(currentStoryFilter())!==JSON.stringify(filter)) throw Error('补缺已停止或聊天及来源已变化');
        if(bookName&&!book)throw Error('无法读取当前聊天总结书');
        checkpoint?.watchBook(book);
        const current = getContext();
        const sources = planSources(current,bookName,book,false,{tailReserve:0,storyFilter:filter,rawFirst:true});
        for (const source of sources) {
            if (!source.book) source.swipe = current.chat[source.refs[0][0]]?.swipe_id ?? 0;
        }
        return sources;
    }
    const job=beginManualJob('repair',{chatId,stop:false,controller,npcId:target,kind:'npcRepair'});
    const liveOp = beginLiveOp(chatId, {
        opType: 'npc_repair',
        title: `单人物补缺 · ${target}`,
        summary: `正在寻找「${target}」的历史记忆来源…`
    });
    job._liveOp = liveOp;
    try {
        syncHaroBridgeState();
        progress('正在寻找「'+target+'」的历史记忆来源…');
        const all=await readSources();
        // Offline edits may remove a character from the text entirely.
        // Retire invalid evidence before choosing sources or sending alreadyKnown.
        const obsolete = new Set();
        for (const [id,event] of graph.events) {
            const source = event.npcRepair || event.backfill;
            if (source && !source.sourceDeleted && changedMemorySource(source,ctx.chat)) obsolete.add(id);
        }
        if (obsolete.size) {
            const checkpoint=captureBackfillBatch(ctx,active);
            const staged=await detachedBackfillGraph(checkpoint);
            retireBackfillEvents(staged,obsolete);
            staged.rebuildDerivedIndexes();
            await saveBackfill(checkpoint,staged);
        }
        if (!active()) throw Error('人物补缺来源或接口已变化');
        if (getSettings().autoSeedProfileFromLore !== false &&
            !graph.npcs.get(target)?.profile?.loreSeeded && !graph.npcs.get(target)?.profile?.loreEntryHash) {
            const seedCheckpoint=captureBackfillBatch(getContext(),active,{profiles:true});
            const seedStaged=await detachedBackfillGraph(seedCheckpoint);
            const seeded=await seedBackfillNpcsLocally(seedStaged,getContext(),[target],{
                watchLore:seedCheckpoint.watchLore,signal:controller?.signal
            });
            if (!active()) throw Error('人物补缺来源或接口已变化');
            if (seeded>0) {
                seedCheckpoint.check();
                await saveBackfill(seedCheckpoint,seedStaged);
                total.profiles=(total.profiles||0)+seeded;
            }
        }
        const sources=chooseNpcRepairSources(all,graph,target,mode);
        total.sources=sources.length;
        if(!sources.length) {
            progress(total.profiles ? '「'+target+'」已从世界书补齐基础档案，未找到更多候选剧情来源' : '「'+target+'」未找到候选来源；可尝试完整扫描或补充人物别名');
            return total;
        }
        // Only fields empty at the start are in scope. An earlier batch may
        // fill a job title and a later batch may then establish a promotion.
        const initialProfile=graph.getNpcProfile(target);
        let single=false;
        for(let offset=0;offset<sources.length&&active();) {
            const batch=[sources[offset++]];
            if(!single&&offset<sources.length&&batch[0].text.length+sources[offset].text.length<=7000)batch.push(sources[offset++]);
            progress('「'+target+'」智能补缺 '+total.scanned+'/'+sources.length+' · 新增 '+total.added+' · 补授 '+total.reused);
            const taInfo = detectTransAmPresence(ctx, globalThis);
            const repairRules = resolveCustomPrompt(getSettings().customPrompts, 'npcRepair', npcRepairRules);
            const sys = buildBackfillSystemPrompt(repairRules, {
                mode: config.mode, customSystemPrefix: config.customSystemPrefix, kernelDetected: taInfo.kernel.active
            });
            const legacyKernelHeader = taInfo.kernel.active && !taInfo.patched && (config.mode === 'tavern' || config.mode === 'profile');
            const checkpoint=captureBackfillBatch(ctx,active);
            let decoded;
            const batchAudit=createWriteAudit();
            try {
                decoded=await traceApiCall('单人物补缺',ctx,async diagnostics=>{
                    const raw=await generateSummary(config,{
                        ...STRUCTURED_EXTRACTION_OPTIONS,
                        systemPrompt:sys,prompt:buildNpcRepairPrompt(graph,target,batch,{legacyKernelHeader}),
                        diagnostics,graphBuild:true,requireComplete:true,signal:controller?.signal,timeoutMs:300000
                    },ctx);
                    if(!active())return null;
                    diagnostics.responseChars=raw.length;
                    diagnostics.decoding=true;
                    return decodeNpcRepair(raw,batch,graph.npcs.get(target),getContext()?.chat,graph,filter,batchAudit);
                },batch[0]?.refs?.[0]?.[0]);
            } catch (err) {
                if (active() && batch.length>1 && err?.code==='MODEL_OUTPUT_LIMIT') {
                    checkpoint.check();
                    single=true;
                    offset-=batch.length;
                    progress('输出达到上限，改为逐个来源补缺');
                    continue;
                }
                throw err;
            }
            if(!active() || !decoded)break;
            const latest=await readSources(checkpoint);
            const latestByKey=new Map(latest.map(s=>[s.key,s]));
            if (batch.some(source=>{
                const cur=latestByKey.get(source.key);
                return !cur || cur.stamp!==source.stamp || cur.swipe!==source.swipe ||
                    JSON.stringify(cur.refs)!==JSON.stringify(source.refs);
            })) throw Error('剧情来源已编辑、删楼或换页，请重新补缺');
            const staged=await detachedBackfillGraph(checkpoint);
            const applied=await applyNpcRepair(staged,target,decoded,initialProfile,batchAudit);
            if(!active())break;
            checkpoint.check();
            if(applied.added || applied.reused || applied.profiles) await saveBackfill(checkpoint,staged);
            appendWriteAudit(writeAudit,batchAudit);
            if (applied.profiles) total.profiles=(total.profiles||0)+applied.profiles;
            for(const key of ['added','reused','duplicates','rejected'])total[key]+=applied[key];
            total.scanned+=batch.length;
            if(active()&&panelState.mounted)uiHooks.updateStatus();
        }
        if (!active() && !job.stop) throw Error('人物补缺来源或接口已变化，请重新核对');
        progress('「'+target+'」'+(job.stop?'已停止':'补缺完成')+' · 扫描 '+total.scanned+'/'+total.sources+' · 新增 '+total.added+' · 补授 '+total.reused+(total.profiles?' · 档案补充 '+total.profiles+' 项':'')+' · 跳过重复 '+total.duplicates+' · 依据不足 '+total.rejected);
        if (total.scanned > 0) {
            liveOp.finish({
                opType: 'npc_repair',
                status: job.stop ? 'stopped' : 'done',
                title: `单人物补缺 · ${target}${job.stop ? '（已停止）' : ''}`,
                summary: `扫描 ${total.scanned}/${total.sources} 来源 · 新增 ${total.added} · 补授 ${total.reused}${total.profiles?' · 档案补充 '+total.profiles+' 项':''} · 跳过重复 ${total.duplicates} · 依据不足 ${total.rejected}`,
                stats: { ...total, target, mode,writeAudit }
            });
        }
        return total;
    }catch(err){
        if (writeAudit.rows.length) liveOp.finish({opType:'npc_repair',status:job.stop?'stopped':'error',title:'单人物补缺已暂停',
            summary:'已核验 '+total.scanned+' 个来源，未完成的批次未计入',stats:{...total,target,mode,writeAudit}});
        if (!job.stop && currentChatId()===chatId && route!==buildRoute()) {
            progress('「'+target+'」补缺暂停，接口已变化 · 已保存 '+(total.added+total.reused)+' 条');
            throw Error('人物补缺接口已变化，请重新核对后再执行');
        }
        if(job.stop||!active()) {
            progress('「'+target+'」补缺已停止 · 已保存 '+(total.added+total.reused)+' 条');
            return total;
        }
        progress('「'+target+'」补缺暂停：'+(err?.message||String(err))+' · 已保存 '+(total.added+total.reused)+' 条');
        throw err;
    }finally{
        if (!liveOp.settled) liveOp.discard();
        finishManualJob(job);
        reconcileTransamSyncState(getContext(), { notify: false });
        syncHaroBridgeState();
        refreshMemoryPanel();uiHooks.syncHaroFab();
        drainDeferredSilentJobs();
        drainDeferredAutoJudge();
    }
}
