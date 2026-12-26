import {buildBackfillSystemPrompt, STRUCTURED_EXTRACTION_OPTIONS} from './provider_api.js';
import {RECALL_JUDGE_RULES,buildRecallJudgePrompt,parseRecallJudgeResponse} from './recall_judge.js';
import {stableDigestHex} from './scoring_cache.js';

// Destination binding is separate from the graph and display log. Keep the
// original provider namespace so inherited connection secrets need no copying.
export function analysisProvider(settings, analysis = settings.analysisApi) {
    if (analysis?.mode && analysis.mode !== 'inherit') return {kind:'analysis', config:{...analysis}};
    const config = {...(settings.summaryApi || {mode:'tavern'})};
    if (analysis?.twinTailMode) config.twinTailMode = analysis.twinTailMode;
    for (const key of ['disableThinking','thinkingLevel','thinkingParam','maxOutputTokens','customSystemPrefix','stream']) {
        if (analysis?.[key] === undefined) delete config[key];
        else config[key] = analysis[key];
    }
    return {kind:'summary', config};
}

export function hasDedicatedRerankApi(rerank) {
    return Boolean(
        rerank &&
        (rerank.mode === 'rerank-api' || rerank.mode === 'openai-compatible') &&
        String(rerank.baseUrl || '').trim() &&
        String(rerank.model || '').trim()
    );
}

export function rerankProvider(settings, rerank = settings.rerankApi) {
    if (hasDedicatedRerankApi(rerank)) {
        return { kind: 'rerank', config: { ...rerank }, dedicated: true };
    }
    const fallback = analysisProvider(settings);
    return { ...fallback, dedicated: false };
}

export function destination(api,ctx) {
    const id=api.profileId;
    let profile=null;
    if (api.mode==='profile') {
        const list=ctx?.extensionSettings?.connectionManager?.profiles;
        try {
            profile=ctx?.ConnectionManagerRequestService?.getProfile?.(id)
                ?? (Array.isArray(list)?list:Object.values(list||{})).find(p=>p?.id===id || p?.name===id);
            if (profile?.then || (!profile && (list || ctx?.ConnectionManagerRequestService?.getProfile))) return null;
        } catch { return null; }
    }
    return [api.mode,api.baseUrl,id,api.model,api.apiFormat,profile?.api,profile?.model,
        profile?.['api-url'],profile?.apiUrl,profile?.baseUrl,profile?.proxy,profile?.preset,
        ...(api.twinTailMode ? [api.twinTailMode] : [])];
}

export async function evaluateRecall({entry,replyText,config,kind,model,signal,diagnostics,send,chatId='',cache=null,forceRefresh=false,customSystemRules=''}) {
    const baseRules=typeof customSystemRules==='string' && customSystemRules.trim() ? customSystemRules.trim() : RECALL_JUDGE_RULES;
    const systemPrompt=buildBackfillSystemPrompt(baseRules,{
        mode:config.mode, customSystemPrefix:config.customSystemPrefix
    });
    const prompt=buildRecallJudgePrompt(entry,{replyText});
    // Codex #4 修复：在缓存任务内部完成 parseRecallJudgeResponse 校验，确保畸形 JSON 绝不写入缓存毒化后续重试
    const fetchAndValidateRaw=async (runSignal)=>{
        const rawText=await send(config,{...STRUCTURED_EXTRACTION_OPTIONS,kind,systemPrompt,prompt,diagnostics,singleResult:true,requireComplete:true,
            responseLength:3072,signal:runSignal,timeoutMs:120000});
        if (diagnostics) {
            diagnostics.responseChars=rawText?.length;
            diagnostics.decoding=true;
        }
        parseRecallJudgeResponse(rawText,entry,{model});
        return rawText;
    };
    let raw;
    if (cache && typeof cache.run === 'function') {
        // Codex #13 修复：将实际生效的 systemPrompt（含 customSystemPrefix）纳入裁判缓存摘要
        const digest=await stableDigestHex({
            v:2,
            kind,
            mode:config.mode,
            baseUrl:config.baseUrl||'',
            model:config.model||'',
            apiFormat:config.apiFormat||'auto',
            profileId:config.profileId||'',
            twinTailMode:config.twinTailMode||'auto',
            systemPrompt,
            prompt
        });
        const cacheKey=`${chatId || entry?.chatId || 'global'}::${digest}`;
        const res=await cache.run(cacheKey,fetchAndValidateRaw,{signal,forceRefresh:Boolean(forceRefresh)});
        raw=res.value;
    } else {
        raw=await fetchAndValidateRaw(signal);
    }
    if (diagnostics) {
        diagnostics.responseChars=raw?.length;
        diagnostics.decoding=true;
    }
    return parseRecallJudgeResponse(raw,entry,{model});
}
