import {buildBackfillSystemPrompt} from './provider_api.js';
import {RECALL_JUDGE_RULES,buildRecallJudgePrompt,parseRecallJudgeResponse} from './recall_judge.js';

// Destination binding is separate from the graph and display log. Keep the
// original provider namespace so inherited connection secrets need no copying.
export function analysisProvider(settings, analysis = settings.analysisApi) {
    if (analysis?.mode && analysis.mode !== 'inherit') return {kind:'analysis', config:{...analysis}};
    const config = {...(settings.summaryApi || {mode:'tavern'})};
    for (const key of ['disableThinking','thinkingLevel','thinkingParam','maxOutputTokens','customSystemPrefix']) {
        if (analysis?.[key] === undefined) delete config[key];
        else config[key] = analysis[key];
    }
    return {kind:'summary', config};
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
        profile?.['api-url'],profile?.apiUrl,profile?.baseUrl,profile?.proxy,profile?.preset];
}

export async function evaluateRecall({entry,replyText,config,kind,model,signal,diagnostics,send}) {
    const systemPrompt=buildBackfillSystemPrompt(RECALL_JUDGE_RULES,{
        mode:config.mode, customSystemPrefix:config.customSystemPrefix
    });
    const prompt=buildRecallJudgePrompt(entry,{replyText});
    const raw=await send(config,{kind,systemPrompt,prompt,diagnostics,requireComplete:true,
        responseLength:1024,signal,timeoutMs:120000});
    diagnostics.responseChars=raw?.length;
    diagnostics.decoding=true;
    return parseRecallJudgeResponse(raw,entry,{model});
}
