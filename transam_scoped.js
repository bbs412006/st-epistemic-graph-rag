// P36's console is a self-contained script. Replace the two stock functions
// together and keep custom consoles unchanged. No imported code is executed.
import { fingerprint } from './transam_patch_utils.js';

// Runs inside the preset. Older Haro versions retain their original barrier.
async function prepareArchiveRange(haro,turn,remaining) {
    if (haro.capabilities?.scopedTasks!==1 || typeof haro.prepareScope!=='function')
        return {ok:await haro.prepareAnalysis(turn.chatId)};
    const config=readSummarySettings();
    const floors=config.autoByChat[turn.scope]===true
        ? bigSummaryTargets(turn.chat,config.count).slice(0,config.count).map(r=>Number(r?.message_id ?? r)) : [];
    const request={chatId:turn.chatId,purpose:'archive',
        floors:floors.length===config.count && floors.length ? floors : [turn.chat.length-1]};
    const result=await haro.prepareScope(request,{timeoutMs:remaining});
    if (!result?.canRun || !result.branch) return {ok:false};
    return {ok:true, check:batch=>batch.length===request.floors.length &&
        batch.every((f,i)=>f===request.floors[i]) &&
        haro.readiness({...request,branch:result.branch})?.canRun===true};
}

// This handshake runs before TRANS-AM advertises the actual RUBY call.
// A failed scope never falls back to an unrestricted request.
async function prepareRubyRange(bridge,w,state,job) {
    if (bridge.capabilities?.scopedTasks!==1 || typeof w.scope!=='function')
        return bridge.prepareAnalysis(state.chatId);
    const request=w.scope();
    if (!request || request.chatId!==state.chatId || request.perspective!=='public') return false;
    const result=await bridge.prepareScope(request);
    if (!result?.canRun || !result.branch) return false;
    job.haroScope={...request,branch:result.branch};
    return true;
}

export function patchScopedWorkflow(raw) {
    const source=raw.replaceAll('\r\n','\n');
    const summary=source.match(/^const haroSummaryOrder = \((function createHaroSummaryOrder\(\) \{[\s\S]*?\n\})\)\(\);$/gm);
    const writer=source.match(/function mountRubyWriting\([\s\S]*?\n\}(?=\)\(\{\n    host, doc, ctx,)/g);
    if (summary?.length!==1 || writer?.length!==1 ||
        source.split('function mountRubyWriting(').length!==2 ||
        source.split('function createHaroSummaryOrder(').length!==2) return raw;
    const order=summary[0].slice('const haroSummaryOrder = ('.length,-4);
    const ruby=writer[0];
    if (fingerprint(order)!=='7883:fda5e495' || fingerprint(ruby)!=='32353:cc130aba') return raw;
    const nextOrder=order
        .replace('    function locked() {',()=> '    /* Haro scoped archive v1 */\n    '+prepareArchiveRange.toString()+'\n    function locked() {')
        .replace('            let watchdog;', '            let watchdog, permit;')
        .replace('const ok = await haro.prepareAnalysis(turn.chatId);',
            'permit = await prepareArchiveRange(haro,turn,remaining);\n                    const ok = permit.ok;')
        .replace('if (haro?.flowVersion===2 && haro.canArchiveBatch?.(turn.chatId,floors)===false)',
            'if ((permit?.check && !permit.check(floors)) || (haro?.flowVersion===2 && haro.canArchiveBatch?.(turn.chatId,floors)===false))');
    const nextRuby=ruby
        .replace('    function graphBusy() {',()=> '    /* Haro scoped analysis v1 */\n    '+prepareRubyRange.toString()+'\n    function graphBusy() {')
        .replace('const ready = await bridge.prepareAnalysis(state.chatId);',
            'const ready = await prepareRubyRange(bridge,w,state,job);')
        .replace('            analyzing = job;',`            if (job.haroScope) {
                job.haroLease=bridge.acquireAnalysis(job.haroScope);
                if (!job.haroLease) throw Error('图谱或分析权限已变化。');
            }
            analyzing = job;`)
        .replace('signal: job.controller?.signal});', 'signal: job.controller?.signal, ...(job.haroLease && {haroLease:job.haroLease})});')
        .replace('        if (analyzing !== job) return;','        job.haroLease?.close();\n        if (analyzing !== job) return;');
    if (!nextOrder.includes('permit = await') || !nextOrder.includes('!permit.check(floors)') ||
        !nextRuby.includes('haroLease:job.haroLease') || !nextRuby.includes('job.haroLease?.close()')) return raw;
    const result=source.replace(order,()=>nextOrder).replace(ruby,()=>nextRuby);
    return raw.includes('\r\n')?result.replaceAll('\n','\r\n'):result;
}
