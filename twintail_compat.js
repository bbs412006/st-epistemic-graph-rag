// Only a live, external TwinTail plugin can opt in. TRANS-AM also publishes
// __twintailPlugin__ when running alone. Never change either script's settings,
// whitelist, fetch chain or global bypass flag to route a single request.
import {TRANSAM_GRAPH_RAG_MARKER} from './transam_bridge.js';

export function twinTailActive(env = globalThis) {
    const windows = new Set([env]);
    for (const key of ['self','parent','top']) {
        try {
            const scope = key === 'self' ? env.window : env.window?.[key];
            if (scope) windows.add(scope);
        } catch { /* cross-origin host */ }
    }
    for (const win of windows) {
        try {
            const ext = win.__twintailPlugin__;
            if (!ext || ext.isTaCoreKernel || ext === win.__taCoreKernel__) continue;
            // getStatus() clones the entire run history. The live hook and
            // getSettings() suffice when TwinTail is the outer interceptor.
            const hook = win.fetch?.__twintailPlugin_fetch_v1__;
            const current = ext.instanceId && hook?.instanceId === ext.instanceId;
            const state = current && ext.getSettings ? null : ext.getStatus?.() ?? ext.status?.();
            if (state?.installed === false || state?.disposed || ext.disposed || (current && hook.entry?.bypass)) continue;
            const settings = state?.settings ?? ext.getSettings?.();
            // The external plugin module has its own switch. Its optional
            // tool transport and the story module are independent.
            return settings?.pluginEnabled !== false && settings?.externalPluginEnabled === true;
        } catch { /* stale or inaccessible frame */ }
    }
    return false;
}

// TwinTail 5.6.7 identifies builtin:epistemic by a system task label AND
// a numbered input. Use a descriptive heading so TRANS-AM's own
// classifier (which expects a bare SOURCE 0 line) leaves this to TwinTail.
// Never renumber the real sources, change quotes or add a second source.
const task = '[STRUCTURED CONTINUITY ARCHIVE TASK]';
const source = 'SOURCE 0 · 哈罗记忆库';
export function twinTailMessages(systemPrompt, prompt, singleResult) {
    const header = TRANSAM_GRAPH_RAG_MARKER + '\n';
    const rules = systemPrompt.startsWith(header) ? systemPrompt.slice(header.length) : systemPrompt;
    // Only touch a generated heading, never a line quoted in story text.
    const heading = /(^|\n(?:Author-excluded memory owners |ARCHIVE ENCODING NOTICE: )[^\r\n]*\r?\n\r?\n)SOURCE 0(?=\r?\n|$)/;
    const label = rules.includes('STRUCTURED CONTINUITY ARCHIVE TASK') ? '' : task + '\n';
    const schema = singleResult ? '按下方任务定义直接输出一个 JSON 对象，勿套用通用示例的 items 外层。\n' : '';
    return {
        systemPrompt: label + schema + rules,
        prompt: heading.test(prompt) ? prompt.replace(heading,'$1' + source) : source + '\n' + prompt
    };
}

// v5.6.7 illustrates all memory jobs with {"items":[...]}. Only unwrap
// a single complete object on explicitly single-result calls. Multi-source
// jobs (including one-floor backfills) retain their numbering and envelope.
export function twinTailResult(text) {
    if (typeof text !== 'string') return text;
    let body = text.trim();
    const fenced = body.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
    if (fenced) body = fenced[1].trim();
    if (!/^\{\s*"items"\s*:\s*\[\s*\{/.test(body)) return text;
    try {
        const parsed = JSON.parse(body);
        if (Object.keys(parsed).length === 1 && Array.isArray(parsed.items) && parsed.items.length === 1) {
            const inner = parsed.items[0];
            if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return text;
            // Do not unwrap a single rerank score row {"items":[{"id":"c1","score":3}]}.
            if (typeof inner.id === 'string' && inner.score != null && !Array.isArray(inner.scores)) return text;
            return JSON.stringify(inner);
        }
    } catch { /* Original decoder owns invalid or truncated payloads. */ }
    return text;
}

// Only an explicit rejection of an injected tool can justify a second
// attempt. A timeout, empty output or generic gateway error is ambiguous.
export function rejectedPluginTool(status, error) {
    if (![400, 422].includes(status)) return false;
    if (/context_length|model_not_found|invalid_api_key|insufficient_quota|rate_limit|unauthenticated|permission_denied/i.test(error?.code || error?.status || '')) return false;
    if (error?.param) return /^(?:tools|tool_choice|functions|function_call|tool_?config|functionDeclarations)(?:$|\.|\[)/i.test(error.param);
    const message = typeof error === 'string' ? error : error?.message;
    return typeof message === 'string' && /\b(?:tools?|tool_choice|tool_?config|functionDeclarations|function_call|function calling)\b/i.test(message) &&
        /unsupported|not supported|does not support|unknown (?:field|parameter|name)|not allowed|unrecognized|不支持/i.test(message);
}
