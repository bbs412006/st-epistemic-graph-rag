// Haro runtime · One short foreground wait per turn. Provider work has its own lifetime.
import { nowMs, traceFlow } from './diagnostics.js';
import { formatSeconds, normalizeVectorTimeoutMs } from './runtime_config.js';
import { boundedTurnWait } from './turn_lifecycle.js';

// Older local providers only expose embedText. Keep the same bounded wait
// without forcing them to implement batching, caching or latency sampling.
function legacyVectorLanes(provider, texts, limit, cacheOnly) {
    return texts.map(text=>{
        if (cacheOnly) return {source:'local'};
        const started=Date.now(), controller=new AbortController();
        const promise=(async()=>{
            let timer;
            try {
                timer=setTimeout(()=>controller.abort(),limit+3000);
                timer?.unref?.();
                const vector=await provider.embedText(text,{signal:controller.signal});
                return {vector,ms:Date.now()-started,
                    failure:!vector && provider.lastFailure?.at>=started ? provider.lastFailure : null};
            } catch {
                return {failure:{kind:'network'}};
            } finally { if (typeof clearTimeout==='function') clearTimeout(timer); }
        })();
        return {source:'request',promise};
    });
}

// One policy for the settings preview, simulated load and actual dispatch.
export function vectorWaitPlan(settings, provider) {
    const limit=normalizeVectorTimeoutMs(settings.vectorTimeoutMs);
    const mode=settings.vectorWaitMode;
    if (mode==='fast') return {mode,limit,budget:0};
    if (mode==='fixed') return {mode,limit,budget:limit};
    const estimate=provider.queryBudget?.(limit,'auto');
    const budget=Number.isFinite(estimate) && estimate>0 ? Math.min(limit,Math.ceil(estimate)) : limit;
    return {mode:'auto',limit,budget};
}

export function turnVectorLookup(settings, trace, scope, current, signal = null) {
    const start=nowMs();
    const policy={vectorWaitMode:settings.vectorWaitMode, vectorTimeoutMs:settings.vectorTimeoutMs};
    const shared=new Map(), pending=new Map();
    let loggedLate=false;
    const stats={calls:0,cached:0,joined:0,returned:0,ms:0,remote:0,local:0,failures:[]};
    let first, deadline, mode, limit, budget;
    const failure=(kind,http)=>{
        stats.failures.push({kind,http});
        return null;
    };
    const consume=async lane=>{
        if (lane.ready) {
            stats.cached++;
            return lane.ready;
        }
        if (lane.source==='local') {
            stats.local++;
            return null;
        }
        if (!lane.promise) return failure(lane.source);
        if (lane.source==='joined') stats.joined++;
        const wait=Math.ceil(deadline-nowMs());
        if (wait<=0) return failure('budget');
        try {
            const result=await boundedTurnWait(lane.promise,wait,signal);
            if (Number.isFinite(result.ms)) stats.remote=Math.max(stats.remote,result.ms);
            if (!result.vector) return failure(result.failure?.kind || 'network',result.failure?.status);
            stats.returned++;
            return result.vector;
        } catch (err) {
            if (signal?.aborted) return null;
            if (err?.code!=='TURN_TIMEOUT') return failure('network');
            // Record a late completion separately. The original recall record,
            // its ranking and the pending prompt stay immutable.
            if (!trace) return failure('timeout');
            lane.promise.then(result=>{
                if (!result || loggedLate || !current() || result.failure?.kind==='changed') return;
                loggedLate=true;
                const code=result.vector ? 'vectorLate' : result.failure?.kind==='deadline' ? 'vectorExpired' : 'vectorLateFailure';
                traceFlow(code,trace.floor,{ms:result.ms,http:result.failure?.status || undefined},!result.vector,scope);
            }).catch(()=>{});
            return failure('timeout');
        } finally {
            stats.ms=Math.max(stats.ms,Math.round(nowMs()-first));
        }
    };
    function dispatch(provider) {
        const {rows,space,revision}=pending.get(provider);
        pending.delete(provider);
        try {
            if (!current() || provider.spaceId!==space || provider.revision!==revision || rows.some(r=>r.valid && !r.valid())) {
                for (const row of rows) row.resolve(failure('changed'));
                return;
            }
            // The foreground clock starts after filtering and per-character
            // query construction. All viewpoints share this one deadline.
            if (first==null) {
                first=nowMs();
                ({mode,limit,budget}=vectorWaitPlan(policy,provider));
                deadline=first+budget;
            }
            const cacheOnly = mode==='fast' || nowMs()>=deadline;
            const texts=rows.map(r=>r.text);
            const lanes=provider.startQueries
                ? provider.startQueries(texts,{scope,limit,cacheOnly})
                : legacyVectorLanes(provider,texts,limit,cacheOnly);
            const requests=lanes.filter(l=>l.source==='request').length;
            stats.calls+=provider.startQueries ? Number(requests>0) : requests;
            rows.forEach((row,i)=>row.resolve(lanes[i].source==='local' && mode!=='fast' ? failure('budget') : consume(lanes[i])));
        } catch {
            for (const row of rows) row.resolve(failure('network'));
        }
    }
    function queryVector(provider, text, valid) {
        const value=String(text || '').trim();
        if (!value) return null;
        const space=provider.spaceId, revision=provider.revision;
        const key=JSON.stringify([space,revision,value]);
        if (shared.has(key)) { stats.joined++; return shared.get(key); }
        let resolve;
        const result=new Promise(done=>{resolve=done;});
        shared.set(key,result);
        if (!pending.has(provider)) {
            pending.set(provider,{space,revision,rows:[]});
            // Promise.all prepares all authorised views in this JS turn.
            // Flush before the local candidate scoring pass, with no timer.
            pending.get(provider).dispatch=Promise.resolve().then(()=>dispatch(provider));
        }
        result.dispatched=pending.get(provider).dispatch;
        pending.get(provider).rows.push({text:value,resolve,valid});
        return result;
    }
    function finish(usedVector) {
        if (!trace || first==null || !current()) return;
        const prepare=Math.max(0,Math.round(first-start));
        const {cached,joined,returned,ms,calls,remote,failures}=stats;
        const http=failures.find(f=>f.http)?.http;
        const timed=failures.some(f=>f.kind==='timeout');
        const notes=[];
        if (cached) notes.push('缓存命中 '+cached);
        if (joined) notes.push('合并或复用 '+joined);
        if (stats.local) notes.push('极速模式未命中缓存');
        if (remote) notes.push('接口返回 '+formatSeconds(remote));
        if (timed) notes.push(`向量未及时返回（>${formatSeconds(budget)}），${usedVector?'部分角色使用本地检索':'使用本地检索'}`);
        const reasons={changed:'来源或连接已变化',network:'向量请求失败',disabled:'连接未启用',
            rate_limit:'向量接口限流',dimension:'向量维度不匹配',http:'向量接口错误',deadline:'向量请求超时',budget:'本轮等待额度已用完'};
        for (const kind of new Set(failures.map(f=>f.kind))) if (reasons[kind]) notes.push(reasons[kind]);
        if (http) notes.push('向量接口返回 HTTP '+http+(usedVector?'，部分角色使用本地检索':'，使用本地检索'));
        if (!usedVector && (cached||returned)) notes.push('结果未参与排序，已按当前视角复核');
        if (usedVector) notes.push('向量已参与排序');
        if (timed && mode==='auto' && budget<limit) notes.push('本轮自动缩短了等待，可改用固定上限');
        const policyName={auto:'自动调节',fixed:'固定上限',fast:'极速 · 仅缓存'}[mode];
        const line=`向量查询 · ${policyName} · 设置上限 ${formatSeconds(limit)} · 本轮共同上限 ${formatSeconds(budget)} · 本地准备 ${formatSeconds(prepare)} · 等待 ${formatSeconds(ms)}（含并行评分）· 新发起 ${calls} 批`;
        trace.flowNote=[trace.flowNote,line,...notes].filter(Boolean).join(' · ');
        traceFlow(timed?'vectorBudget':failures.length?'vectorFailure':usedVector?'vectorReady':'vectorLocal',
            trace.floor,{prepare,ms,batches:calls,cached,joined,budget,remote,http},!!failures.length);
    }
    return {queryVector,finish};
}
