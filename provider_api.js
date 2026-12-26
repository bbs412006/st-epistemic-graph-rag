import { TRANSAM_GRAPH_RAG_MARKER, TRANSAM_BIG_SUMMARY_MARKER, readTransAmKernelState } from './transam_bridge.js';
import { rejectedPluginTool, twinTailActive, twinTailMessages, twinTailResult } from './twintail_compat.js';

const sessionKeys = new Map();

const VALID_API_FORMATS = new Set(['auto', 'openai', 'google']);
const GOOGLE_SAFETY_SETTINGS = [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
    { category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'BLOCK_NONE' },
];
const GOOGLE_REFUSAL_REASONS = new Set([
    'SAFETY',
    'PROHIBITED_CONTENT',
    'BLOCKLIST',
    'SPII',
    'RECITATION',
    'IMAGE_SAFETY',
]);

export function stripGoogleModelPrefix(model) {
    return String(model || '').trim().replace(/^(?:models\/)+/i, '').trim();
}

export function resolveProviderApiFormat(config = {}) {
    const rawFormat = typeof config?.apiFormat === 'string' ? config.apiFormat.trim().toLowerCase() : 'auto';
    if (rawFormat === 'google') return 'google';
    if (rawFormat === 'openai') return 'openai';
    const rawUrl = String(config?.baseUrl || '').trim();
    if (!rawUrl) return 'openai';
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        return 'openai';
    }
    const pathname = url.pathname.replace(/\/+$/, '');
    if (/(?:^|\/)openai(?:\/|$)/i.test(pathname)) return 'openai';
    const host = url.hostname.toLowerCase();
    if (host === 'generativelanguage.googleapis.com' || host.endsWith('.generativelanguage.googleapis.com')) {
        return 'google';
    }
    if (/(?:^|\/)v1(?:beta|alpha)(?:\/|$)/i.test(pathname)) return 'google';
    return 'openai';
}

export function buildApiRootUrl(baseUrl, format = 'openai') {
    const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
    const url = new URL(clean);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (format === 'google') {
        if (/\/v1(?:beta|alpha)?$/i.test(pathname)) return clean;
        return clean + '/v1beta';
    }
    return pathname === '/' ? clean + '/v1' : clean;
}

// Only these fixed wire formats can be selected. Never merge arbitrary
// connection settings or model-returned fields into a request.
const compatibleThinking = {
    thinking: ['DeepSeek / GLM / Kimi', 'thinking.type = disabled', { thinking:{type:'disabled'} }],
    enable_thinking: ['通义千问 / 硅基流动', 'enable_thinking = false', { enable_thinking:false }],
    reasoning_effort: ['OpenAI 兼容', 'reasoning_effort = none', { reasoning_effort:'none' }],
    reasoning: ['OpenRouter', 'reasoning.enabled = false', { reasoning:{enabled:false} }],
    chat_template_kwargs: ['vLLM', 'chat_template_kwargs.enable_thinking = false', { chat_template_kwargs:{enable_thinking:false} }]
};
const googleThinking = {
    budget: ['关闭思考', 'thinkingBudget = 0', { thinkingBudget:0 }],
    minimal: ['最低强度', 'thinkingLevel = MINIMAL', { thinkingLevel:'MINIMAL' }],
    low: ['低强度', 'thinkingLevel = LOW', { thinkingLevel:'LOW' }]
};
const thinkingLevels = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const compatibleLevels = {
    reasoning_effort: ['OpenAI 兼容', 'reasoning_effort'],
    reasoning: ['OpenRouter', 'reasoning.effort'],
    deepseek: ['DeepSeek', 'thinking.type + reasoning_effort'],
    thinking_budget: ['通义千问 / 硅基流动', 'enable_thinking + thinking_budget'],
    thinking: ['GLM / Kimi', 'thinking.type（仅开关）'],
    enable_thinking: ['兼容开关', 'enable_thinking（仅开关）'],
    chat_template_kwargs: ['vLLM', 'chat_template_kwargs.enable_thinking（仅开关）']
};
const googleLevels = {
    level: ['Gemini 3 / 4', 'thinkingLevel'],
    budget: ['Gemini 2.5 系列', 'thinkingBudget']
};

function selectedLevel(config) {
    return config.disableThinking !== true && thinkingLevels.includes(config.thinkingLevel)
        ? config.thinkingLevel : null;
}

function thinkingFormats(native, level) {
    return native ? (level ? googleLevels : googleThinking) : (level ? compatibleLevels : compatibleThinking);
}

const geminiLevelModel = /gemini-[34]|gemini[-_.\s]*(?:hydrogen|helium|neon|carbon|argon|he)\b/;
const geminiLowMinModel = /gemini-3(?:\.\d+)?-pro|gemini-3\.[78]-flash|gemini-4|gemini[-_.\s]*(?:hydrogen|helium|neon|carbon|argon|he)\b/;
const geminiXhighModel = /gemini-(?:4-)?(?:neon|hydrogen)/;

function automaticThinking(model, baseUrl, native, level) {
    const name = String(model || '').toLowerCase();
    if (native) {
        if (level) return geminiLevelModel.test(name) ? 'level' : 'budget';
        if (geminiLowMinModel.test(name)) return 'low';
        if (/gemini-3(?:\.\d+)?-flash/.test(name)) return 'minimal';
        if (/gemini-2\.5-pro/.test(name)) return 'proBudget';
        return 'budget';
    }
    let host = '';
    try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { /* incomplete UI draft */ }
    // Hosted routers can use their own schema even for a named upstream model.
    if (/(^|\.)openrouter\.ai$/.test(host)) return 'reasoning';
    if (/(^|\.)(?:siliconflow\.(?:cn|com)|dashscope(?:-[\w-]+)?\.aliyuncs\.com)$/.test(host)) {
        if (level && host.includes('siliconflow') && /deepseek-v4|glm-5\.2/.test(name)) return 'siliconEffort';
        return level && !/kimi|glm|deepseek/.test(name) ? 'thinking_budget' : 'enable_thinking';
    }
    if (level && /(^|\.)deepseek\.com$/.test(host)) return 'deepseek';
    if (/(^|\.)(?:deepseek\.com|moonshot\.(?:cn|ai)|bigmodel\.cn|z\.ai)$/.test(host)) return 'thinking';
    if (/(^|\.)(?:openai\.com|generativelanguage\.googleapis\.com)$/.test(host)) return 'reasoning_effort';
    if (/qwen|qwq/.test(name)) return 'enable_thinking';
    if (level && /deepseek-(?:v4|flash|pro)/.test(name)) return 'deepseek';
    if (/deepseek|(?:^|[^a-z])glm[-_\d]|kimi/.test(name)) return 'thinking';
    return 'reasoning_effort';
}

function thinkingParameter(formats, value) {
    return typeof value === 'string' && Object.hasOwn(formats, value) ? value : 'auto';
}

const openAiReasoningOnly = /(?:^|\/)(?:o1|o3|o4)(?:[-.]|$)/i;
const openAiMaxCompletionModel = /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:[-.]|$)/i;

// Never invent a numeric grade for a provider that only accepts a switch.
function levelPlan(key, level, config) {
    const model = String(config.model || '').toLowerCase();
    if (key === 'level') {
        const lowOnly = level === 'minimal' && geminiLowMinModel.test(model);
        const noMedium = level === 'medium' && /gemini-3(?:\.0)?-pro/.test(model);
        const noXhigh = level === 'xhigh' && !geminiXhighModel.test(model);
        const value = lowOnly || noMedium ? 'LOW' : noXhigh ? 'HIGH' : level.toUpperCase();
        return { params:{thinkingLevel:value}, field:'thinkingLevel = ' + value,
            notice:value !== level.toUpperCase() ? '已按型号调整等级' : '' };
    }
    if (key === 'budget' || key === 'thinking_budget') {
        // Gemini 2.5 counts thinking against maxOutputTokens. Leave room for
        // the structured response even with the smaller analysis task defaults.
        const minimum = key === 'thinking_budget' ? 128 : /flash-lite/.test(model) ? 512 : /-pro/.test(model) ? 128 : 1;
        const limit = Number(config.maxOutputTokens) || 4096;
        const share = {minimal:0.05,low:0.1,medium:0.25,high:0.5,xhigh:0.75}[level];
        const value = Math.min(24576, Math.max(minimum, Math.floor(limit * share)));
        if (key === 'thinking_budget') return {params:{enable_thinking:true, thinking_budget:value},
            field:'enable_thinking = true · thinking_budget = ' + value};
        return { params:{thinkingBudget:value}, field:'thinkingBudget = ' + value,
            notice:value >= limit ? '思考预算已达到输出上限，请提高上限' : '' };
    }
    if (key === 'deepseek' || key === 'siliconEffort') {
        const toggle = key === 'deepseek' ? {thinking:{type:'enabled'}} : {enable_thinking:true};
        const low = key === 'deepseek' && ['minimal','low'].includes(level);
        const effort = low ? 'low' : level === 'xhigh' ? 'max' : 'high';
        const field = key === 'deepseek' ? 'thinking.type = enabled' : 'enable_thinking = true';
        return {params:{...toggle, reasoning_effort:effort}, field:field + ' · reasoning_effort = ' + effort,
            notice:level !== effort ? '已按渠道调整等级' : ''};
    }
    if (key === 'reasoning') return {params:{reasoning:{effort:level}}, field:'reasoning.effort = ' + level};
    if (key === 'reasoning_effort') {
        const lowOnly = level === 'minimal' && (openAiReasoningOnly.test(model) || /gemini-2\.5-pro/.test(model) || geminiLowMinModel.test(model));
        const noXhigh = level === 'xhigh' && openAiReasoningOnly.test(model);
        const effort = lowOnly ? 'low' : noXhigh ? 'high' : level;
        return {
            params: { reasoning_effort: effort },
            field: 'reasoning_effort = ' + effort,
            ...(effort !== level ? { notice: '已按型号调整等级' } : {})
        };
    }
    const notice = '此参数仅支持开启思考，无法指定等级';
    if (key === 'enable_thinking') return {params:{enable_thinking:true}, field:'enable_thinking = true', notice};
    if (key === 'chat_template_kwargs') return {params:{chat_template_kwargs:{enable_thinking:true}},
        field:'chat_template_kwargs.enable_thinking = true', notice};
    return {params:{thinking:{type:'enabled'}}, field:'thinking.type = enabled', notice};
}

// Shared by both cards, connection tests and actual requests.
export function graphThinkingPlan(config = {}) {
    const native = resolveProviderApiFormat(config) === 'google';
    const level = selectedLevel(config);
    const formats = thinkingFormats(native, level);
    const selected = thinkingParameter(formats, config.thinkingParam);
    const options = Object.entries(formats).map(([value,[name,parameter]]) => ({value,name,parameter}));
    const key = selected !== 'auto' ? selected : automaticThinking(config.model, config.baseUrl, native, level);
    if (level) return {native, level, selected, options, ...levelPlan(key, level, config)};
    const rawModel = String(config.model || '').trim();
    const lowEffort = selected === 'auto' && key === 'reasoning_effort' &&
        (openAiReasoningOnly.test(rawModel) || /gemini-2\.5-pro/i.test(rawModel) || geminiLowMinModel.test(rawModel.toLowerCase()));
    // Older GPT-5 models and Gemini 3 Flash only accept minimal, newer versions accept none.
    const minimal = !lowEffort && selected === 'auto' && key === 'reasoning_effort' &&
        (/(?:^|\/)gpt-5(?:-mini|-nano)?(?:-\d{4}-\d\d-\d\d)?$/i.test(rawModel) || /gemini-3(?:\.\d+)?-flash/i.test(rawModel));
    const [, field, params] = key === 'proBudget' ? ['', 'thinkingBudget = 128', { thinkingBudget:128 }]
        : lowEffort ? ['', 'reasoning_effort = low', { reasoning_effort:'low' }]
        : minimal ? ['', 'reasoning_effort = minimal', { reasoning_effort:'minimal' }] : formats[key];
    const minimum = lowEffort || minimal || (native && key !== 'budget');
    return { native, params, field, minimum, selected, options };
}

export function isDirectProviderMode(mode) {
    return mode === 'openai-compatible' || mode === 'rerank-api';
}

export function normalizeProviderConfig(kind, config = {}, options = {}) {
    const isRerank = kind === 'rerank';
    const text = kind === 'summary' || kind === 'analysis' || isRerank;
    const modes = isRerank
        ? ['rerank-api', 'openai-compatible']
        : (text ? ['tavern', 'profile', 'openai-compatible'] : ['disabled', 'openai-compatible']);
    if (kind === 'analysis') modes.unshift('inherit');
    const mode = config.mode ?? modes[0];
    if (!modes.includes(mode)) throw new Error('请选择有效的 API 连接方式');
    const out = { mode };
    const isLlm = text && mode !== 'rerank-api';
    if (isLlm && ['direct','plugin'].includes(config.twinTailMode)) out.twinTailMode = config.twinTailMode;
    if (mode === 'profile') {
        out.profileId = String(config.profileId || '').trim();
        if (!out.profileId) throw new Error('请选择一个连接档');
    }
    if (isDirectProviderMode(mode)) {
        let url;
        try { url = new URL(String(config.baseUrl || '').trim()); } catch { throw new Error('API 地址无效'); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('API 地址必须为无凭证、无查询参数的 HTTP(S) 地址');
        url.pathname = url.pathname.replace(/\/+$/, '');
        if (/\/(embeddings|chat\/completions)$/i.test(url.pathname)) {
            throw new Error('API 地址填写 base URL，请移除 /embeddings 或 /chat/completions');
        }
        if (/\/models$/i.test(url.pathname)) {
            throw new Error('API 地址填写 base URL，请移除末尾的 /models');
        }
        if (/:(?:generateContent|streamGenerateContent|embedContent|batchEmbedContents)$/i.test(url.pathname)) {
            throw new Error('API 地址填写 base URL，请移除 /models/...:generateContent 等接口动作后缀');
        }
        if (mode === 'openai-compatible' && /\/rerank$/i.test(url.pathname)) {
            throw new Error('自定义 LLM 接口请填写 base URL，请移除末尾的 /rerank');
        }
        out.baseUrl = url.toString().replace(/\/$/, '');
        if (mode === 'openai-compatible') {
            const rawFormat = config.apiFormat === undefined || config.apiFormat === ''
                ? 'auto'
                : String(config.apiFormat).trim().toLowerCase();
            if (!VALID_API_FORMATS.has(rawFormat)) throw new Error('请选择有效的接口协议格式');
            out.apiFormat = rawFormat;
        }
        out.model = String(config.model || '').trim();
        if (!out.model && !options?.allowEmptyModel) throw new Error('请填写模型名称');
        // Keep the opt-out on both active connections and named profiles, even
        // when a session-only key is absent after reopening the app.
        if (typeof config.rememberDirect === 'boolean') out.rememberDirect = config.rememberDirect;
        if (config.rememberDirect !== false && typeof config.savedApiKey === 'string' && config.savedApiKey.trim()) {
            out.savedApiKey = config.savedApiKey.trim();
        }
    }
    if (config.rememberSession === true) out.rememberSession = true;
    const level = selectedLevel(config);
    if (isLlm && (config.disableThinking === true || level)) {
        if (level) out.thinkingLevel = level;
        else out.disableThinking = true;
        if (mode === 'openai-compatible' || mode === 'inherit') {
            const fields = mode === 'inherit'
                ? {...thinkingFormats(false, level), ...thinkingFormats(true, level)}
                : thinkingFormats(resolveProviderApiFormat(out) === 'google', level);
            out.thinkingParam = thinkingParameter(fields, config.thinkingParam);
        }
    }
    if (isLlm && config.maxOutputTokens != null) {
        const value = config.maxOutputTokens;
        const digits = typeof value === 'string' ? value.trim() : value;
        if (digits !== '') {
            if ((typeof digits !== 'number' && (typeof digits !== 'string' || !/^\d+$/.test(digits))) ||
                !Number.isSafeInteger(Number(digits)) || Number(digits) < 1) {
                throw Error('单次最大输出请填正整数，留空恢复各任务默认值');
            }
            out.maxOutputTokens = Number(digits);
        }
    }
    if (isLlm && typeof config.customSystemPrefix === 'string' && config.customSystemPrefix.trim()) {
        out.customSystemPrefix = config.customSystemPrefix.trim();
    }
    if (isLlm && config.stream === true) out.stream = true;
    return out;
}

export { TRANSAM_GRAPH_RAG_MARKER, TRANSAM_BIG_SUMMARY_MARKER };

export function detectTransAmKernel(env = globalThis) {
    return readTransAmKernelState(env).active;
}

function getTransAmKernelObject(env = globalThis) {
    try {
        if (env?.__taCoreKernel__) return env.__taCoreKernel__;
        if (env?.__twintailPlugin__) return env.__twintailPlugin__;
    } catch { /* ignore */ }
    try {
        if (env?.window?.__taCoreKernel__) return env.window.__taCoreKernel__;
        if (env?.window?.__twintailPlugin__) return env.window.__twintailPlugin__;
    } catch { /* ignore */ }
    try {
        if (env?.window?.top?.__taCoreKernel__) return env.window.top.__taCoreKernel__;
        if (env?.window?.top?.__twintailPlugin__) return env.window.top.__twintailPlugin__;
    } catch { /* ignore cross-origin */ }
    return null;
}

export function isTransAmPluginToolDisabled(env = globalThis) {
    try {
        const s = getTransAmKernelObject(env)?.getStatus?.()?.settings;
        if (!s || typeof s !== 'object') return false;
        return Boolean(
            s.pluginEnabled === false ||
            s.transAmMode === 'off' ||
            s.externalPluginEnabled === false ||
            (s.externalPluginPolicyMode === 'custom' && s.pluginToolTransport === 'off')
        );
    } catch {
        return false;
    }
}

let activeFetchBypassCount = 0;
const savedBypassStates = new Map();

function collectTwinTailFetchEntries(env) {
    const entries = new Set();
    const scopes = [];
    try { if (env) scopes.push(env); } catch { /* ignore */ }
    try { if (env?.window) scopes.push(env.window); } catch { /* ignore */ }
    try { if (env?.window?.parent) scopes.push(env.window.parent); } catch { /* ignore */ }
    try { if (env?.window?.top) scopes.push(env.window.top); } catch { /* ignore */ }

    for (const scope of scopes) {
        try {
            let f = scope.fetch;
            let hops = 0;
            while (f && typeof f === 'function' && f.__twintailPlugin_fetch_v1__ && hops < 8) {
                const marker = f.__twintailPlugin_fetch_v1__;
                entries.add(marker);
                hops++;
                f = marker.original || marker.base;
            }
        } catch { /* ignore cross-origin */ }
    }
    return Array.from(entries);
}

export async function withTransAmFetchBypass(fn, env = globalThis) {
    const entries = collectTwinTailFetchEntries(env);
    activeFetchBypassCount++;
    try {
        for (const entry of entries) {
            if (!savedBypassStates.has(entry)) {
                savedBypassStates.set(entry, Boolean(entry.bypass));
            }
            entry.bypass = true;
        }
        return await fn();
    } finally {
        activeFetchBypassCount--;
        if (activeFetchBypassCount <= 0) {
            activeFetchBypassCount = 0;
            for (const [entry, orig] of savedBypassStates.entries()) {
                entry.bypass = orig;
            }
            savedBypassStates.clear();
        }
    }
}

export function resolveDirectFetch(fetchFn = globalThis.fetch) {
    let fn = fetchFn;
    let hops = 0;
    while (typeof fn?.__twintailPlugin_fetch_v1__?.original === 'function' && hops < 8) {
        fn = fn.__twintailPlugin_fetch_v1__.original;
        hops++;
    }
    return typeof fn === 'function' ? fn : fetchFn;
}

function normalizeImportedBaseUrl(rawUrl) {
    const raw = String(rawUrl || '').trim();
    if (!raw) return '';
    try {
        const u = new URL(raw);
        let p = u.pathname.replace(/\/+$/, '');
        p = p.replace(/\/chat\/completions$/i, '');
        p = p.replace(/\/embeddings$/i, '');
        p = p.replace(/\/models\/[^/]+:(?:generateContent|streamGenerateContent|embedContent|batchEmbedContents)$/i, '');
        p = p.replace(/\/models$/i, '');
        u.pathname = p || '/';
        u.search = '';
        u.hash = '';
        return u.toString().replace(/\/+$/, '');
    } catch {
        return raw
            .replace(/\/+$/, '')
            .replace(/\/chat\/completions$/i, '')
            .replace(/\/embeddings$/i, '')
            .replace(/\/models\/[^/]+:(?:generateContent|streamGenerateContent|embedContent|batchEmbedContents)$/i, '')
            .replace(/\/models$/i, '');
    }
}

/**
 * 读取三红控制台大总结副 API 配置（只读，不修改三红存储）。
 * 兼容 ta_big_summary_v1:settings 与旧版 __TA_BIG_SUMMARY_V1__:settings。
 */
export function readTransAmSummaryApiConfig(env = globalThis) {
    const storages = [];
    const pushStore = (candidate) => {
        try {
            if (candidate && typeof candidate.getItem === 'function' && !storages.includes(candidate)) {
                storages.push(candidate);
            }
        } catch { /* ignore cross-origin */ }
    };
    try { pushStore(env?.localStorage); } catch { /* ignore */ }
    try { pushStore(env?.window?.localStorage); } catch { /* ignore */ }
    try { pushStore(env?.window?.top?.localStorage); } catch { /* ignore */ }

    const keys = ['ta_big_summary_v1:settings', '__TA_BIG_SUMMARY_V1__:settings'];
    for (const store of storages) {
        for (const key of keys) {
            let raw = null;
            try { raw = store.getItem(key); } catch { continue; }
            if (!raw || typeof raw !== 'string') continue;
            let saved = null;
            try { saved = JSON.parse(raw); } catch { continue; }
            if (!saved || typeof saved !== 'object' || Array.isArray(saved)) continue;
            const connections = saved.connections && typeof saved.connections === 'object' && !Array.isArray(saved.connections)
                ? saved.connections
                : {};
            const profile = (connections.custom && typeof connections.custom === 'object')
                ? connections.custom
                : saved;
            const baseUrl = normalizeImportedBaseUrl(profile.apiurl || profile.baseUrl || '');
            const model = String(profile.model || '').trim();
            const apiKey = String(profile.key || profile.apiKey || '').trim();
            if (!baseUrl && !model) continue;
            const rawFmt = String(profile.apiFormat || '').trim().toLowerCase();
            const apiFormat = VALID_API_FORMATS.has(rawFmt)
                ? rawFmt
                : (rawFmt.includes('gemini') || rawFmt.includes('google') ? 'google' : (rawFmt.includes('openai') ? 'openai' : 'auto'));
            return {
                available: true,
                sourceKey: key,
                sourceMode: saved.mode === 'custom' ? 'custom' : 'main',
                mode: 'openai-compatible',
                baseUrl,
                model,
                apiKey,
                apiFormat
            };
        }
    }
    return null;
}

export function buildBackfillSystemPrompt(
    baseRules,
    {
        mode = 'tavern',
        customSystemPrefix = '',
        useTransAmBridge = true,
        kernelDetected = detectTransAmKernel(),
        legacyBigSummaryMarker = false
    } = {}
) {
    const parts = [];
    if (useTransAmBridge !== false && kernelDetected && (mode === 'tavern' || mode === 'profile')) {
        parts.push(legacyBigSummaryMarker ? TRANSAM_BIG_SUMMARY_MARKER : TRANSAM_GRAPH_RAG_MARKER);
    }
    const prefix = typeof customSystemPrefix === 'string' ? customSystemPrefix.trim() : '';
    if (prefix) parts.push(prefix);
    parts.push(String(baseRules || ''));
    return parts.join('\n');
}

function keyId(kind, config) {
    const normalized = normalizeProviderConfig(kind, config, { allowEmptyModel: true });
    return kind + ':' + (normalized.baseUrl || '');
}
function sessionStorageKey(id) { return 'eg_session_key_' + id; }

function readSessionKey(id, config) {
    const mem = sessionKeys.get(id);
    if (mem) return mem;
    if (config?.rememberSession === true) {
        try {
            // In opaque origins even reading the storage property can throw.
            const stored = globalThis.sessionStorage?.getItem(sessionStorageKey(id));
            if (typeof stored === 'string' && stored.trim()) {
                const trimmed = stored.trim();
                sessionKeys.set(id, trimmed);
                return trimmed;
            }
        } catch { /* ignore storage access errors */ }
    }
    return undefined;
}

function resolveApiKey(kind, config, keyOverride) {
    if (keyOverride === null) return null;
    if (typeof keyOverride === 'string' && keyOverride.trim()) return keyOverride.trim();
    return (typeof config.savedApiKey === 'string' && config.savedApiKey.trim()) || readSessionKey(keyId(kind, config), config) || null;
}

export function getSessionApiKey(kind, config) {
    if (!isDirectProviderMode(config?.mode)) return undefined;
    return resolveApiKey(kind, config);
}

export function setSessionApiKey(kind, config, key) {
    const id = keyId(kind, config);
    const trimmed = typeof key === 'string' ? key.trim() : '';
    const clear = key !== undefined && !trimmed;
    const deleted = clear && sessionKeys.delete(id);
    if (trimmed) sessionKeys.set(id, trimmed);
    try {
        const storage = globalThis.sessionStorage;
        if (clear || config?.rememberSession !== true) storage?.removeItem(sessionStorageKey(id));
        else if (sessionKeys.has(id)) storage?.setItem(sessionStorageKey(id), sessionKeys.get(id));
    } catch { /* The in-memory key still works when session storage is denied. */ }
    return clear ? deleted : sessionKeys.has(id);
}

function createAbortError(message = '操作已中止') {
    if (typeof DOMException === 'function') {
        return new DOMException(message, 'AbortError');
    }
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function hasExplicitResponseLength(responseLength) {
    return typeof responseLength === 'number' && Number.isFinite(responseLength) && responseLength > 0;
}

function setupAbortAndTimeout(signal, timeoutMs) {
    if (signal?.aborted) {
        throw createAbortError('已停止生成');
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    let timer = null;
    const listeners = [];

    const onExternalAbort = () => {
        controller?.abort(signal.reason || createAbortError('已停止生成'));
    };
    if (signal && controller) {
        signal.addEventListener('abort', onExternalAbort, { once: true });
        listeners.push(() => signal.removeEventListener('abort', onExternalAbort));
    }

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
            timedOut = true;
            controller?.abort(new Error('TIMEOUT'));
        }, timeoutMs);
    }

    return {
        signal: controller?.signal || signal,
        isTimedOut: () => timedOut,
        isAborted: () => Boolean(signal?.aborted),
        cleanup() {
            if (timer !== null) clearTimeout(timer);
            for (const off of listeners) off();
        },
    };
}

async function runWithAbortAndTimeout(fn, { signal, timeoutMs, timeoutMessage }) {
    const guard = setupAbortAndTimeout(signal, timeoutMs);
    const activeSignal = guard.signal;
    const rawPromise = Promise.resolve().then(() => fn(activeSignal));
    rawPromise.catch(() => {});

    if (!activeSignal) {
        try {
            return await rawPromise;
        } finally {
            guard.cleanup();
        }
    }

    let onAbort;
    const abortPromise = new Promise((_, reject) => {
        onAbort = () => {
            if (guard.isTimedOut()) reject(Object.assign(new Error(timeoutMessage), { code: 'TIMEOUT' }));
            else reject(createAbortError('已停止生成'));
        };
        if (activeSignal.aborted) onAbort();
        else activeSignal.addEventListener('abort', onAbort, { once: true });
    });

    try {
        return await Promise.race([rawPromise, abortPromise]);
    } catch (error) {
        if (guard.isTimedOut()) throw Object.assign(new Error(timeoutMessage), { code: 'TIMEOUT' });
        if (guard.isAborted()) throw createAbortError('已停止生成');
        throw error;
    } finally {
        if (onAbort) activeSignal.removeEventListener('abort', onAbort);
        guard.cleanup();
    }
}

// The diagnostic object is local to one call. Do not store server messages,
// request headers, prompts, reasoning or the raw response in it.
const REJECTED_CONSTRAINTS = Symbol('rejectedStructuredConstraints');

function noteProviderError(info, error) {
    if (!info || !error) return;
    const codes = ['context_length_exceeded','invalid_request_error','unsupported_parameter','invalid_api_key',
        'insufficient_quota','rate_limit_exceeded','model_not_found','RESOURCE_EXHAUSTED','PERMISSION_DENIED',
        'INVALID_ARGUMENT','UNAUTHENTICATED','UNAVAILABLE'];
    const code = [error.code, error.status, error.type].find(value => codes.includes(value));
    if (code) info.providerCode = code;
    if (['max_tokens','max_completion_tokens','maxOutputTokens','model','messages','thinking','thinking.type',
        'enable_thinking','thinking_budget','reasoning_effort','reasoning','reasoning.effort','chat_template_kwargs',
        'thinkingConfig','thinkingBudget','thinkingLevel','temperature','response_format','response_format.type',
        'responseMimeType','response_mime_type'].includes(error.param)) {
        info.parameter = error.param;
    }
}

function classifyStructuredConstraintRejection(error, rawText = '') {
    const param = String(error?.param || '').toLowerCase();
    const msg = String(error?.message || error?.detail || rawText || '');
    const code = String(error?.code || error?.type || error?.status || '').toLowerCase();
    if (/context_length|model_not_found|invalid_api_key|insufficient_quota|rate_limit|unauthenticated|permission_denied/i.test(code)) {
        return null;
    }
    const wantsMaxCompletionTokens = (param === 'max_tokens' && /\bmax_completion_tokens\b/i.test(msg)) ||
        (/\bmax_tokens\b[^.\n]{0,80}\b(?:unsupported|not supported|use)\b[^.\n]{0,80}\bmax_completion_tokens\b/i.test(msg));
    const wantsMaxTokens = (param === 'max_completion_tokens' && /\bmax_tokens\b/i.test(msg)) ||
        (param === 'max_completion_tokens' && /unsupported|unknown|not allowed|unrecognized/i.test(msg));
    const jsonMode = param.includes('response_format') || param.includes('responsemimetype') || param.includes('response_mime_type') ||
        /\b(?:response_format|responseMimeType|response_mime_type|json_object|structured\s*output)\b/i.test(msg);
    const temperature = param === 'temperature' || /\btemperature\b/i.test(msg);
    const knownOtherParam = Boolean(param) && !jsonMode && !temperature && !wantsMaxCompletionTokens && !wantsMaxTokens;
    const mentionsThinking = /\b(?:thinking|enable_thinking|thinking_budget|reasoning_effort|reasoning|chat_template_kwargs|thinkingConfig|thinkingBudget|thinkingLevel|max_tokens|max_completion_tokens|maxOutputTokens)\b/i.test(msg);
    const genericParam = !jsonMode && !temperature && !wantsMaxCompletionTokens && !wantsMaxTokens && !knownOtherParam && !mentionsThinking &&
        (/unsupported_parameter|invalid_argument/i.test(code) || /unknown\s+(?:field|name|parameter)|unsupported\s+(?:parameter|field)|extra\s+inputs/i.test(msg));
    if (!jsonMode && !temperature && !wantsMaxCompletionTokens && !wantsMaxTokens && !genericParam) return null;
    return { jsonMode, temperature, wantsMaxCompletionTokens, wantsMaxTokens, genericParam };
}

function noteProviderReply(info, data) {
    if (!info) return;
    noteProviderError(info, data?.error);
    const usage = data?.usageMetadata ?? data?.usage;
    info.reasoningIncluded = Boolean(usage?.completion_tokens_details?.reasoning_tokens != null ||
        usage?.output_tokens_details?.reasoning_tokens != null);
    const content = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text ?? data?.content;
    if (typeof content === 'string') info.responseChars = content.length;
    const reason = data?.choices?.[0]?.finish_reason ?? data?.candidates?.[0]?.finishReason ??
        data?.promptFeedback?.blockReason ?? data?.finish_reason ?? data?.finishReason ?? data?.stop_reason;
    if (['stop','length','content_filter','tool_calls','function_call','max_tokens','max_output_tokens','error',
        'STOP','MAX_TOKENS','OTHER','MALFORMED_FUNCTION_CALL'].includes(reason) || GOOGLE_REFUSAL_REASONS.has(reason)) {
        info.finish = reason;
    } else if (reason != null) info.finish = '其他';
    // Provider usage conventions differ. Never add reasoning to completion
    // tokens or infer a missing count from characters.
    const counts = {
        input:usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokenCount,
        output:usage?.completion_tokens ?? usage?.output_tokens ?? usage?.candidatesTokenCount,
        reasoning:usage?.completion_tokens_details?.reasoning_tokens ?? usage?.output_tokens_details?.reasoning_tokens ??
            usage?.reasoning_tokens ?? usage?.thoughtsTokenCount,
        total:usage?.total_tokens ?? usage?.totalTokenCount
    };
    for (const [field,n] of Object.entries(counts)) if (Number.isSafeInteger(n) && n >= 0) info[field] = n;
}

async function extractSafeErrorStatus(response, info) {
    try {
        const text = await response.text();
        if (!text || text.length > 16384) return { tag: '', rejected: null };
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* plain text error body */ }
        const root = Array.isArray(parsed) ? parsed[0] : parsed;
        const errObj = root?.error ?? (root && typeof root === 'object' ? root : null);
        if (errObj) noteProviderError(info, errObj);
        // Plugin tools can be rejected with the same INVALID_ARGUMENT code
        // as structured output. Never mistake this for a JSON/temperature cap.
        const rejected = rejectedPluginTool(response.status, errObj ?? text)
            ? {pluginTool:true} : classifyStructuredConstraintRejection(errObj, errObj?.message || errObj?.detail ? '' : text);
        const status = errObj?.status ?? errObj?.code;
        const tag = typeof status === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(status) ? status : '';
        return { tag, rejected };
    } catch { /* ignore non-JSON or read errors */ }
    return { tag: '', rejected: null };
}

async function buildHttpError(prefix, response, info) {
    const { tag, rejected } = await extractSafeErrorStatus(response, info);
    const error = new Error(`${prefix} (HTTP ${response.status}${tag ? ' ' + tag : ''})`);
    error.status = response.status;
    if (rejected) error[REJECTED_CONSTRAINTS] = rejected;
    if (error.status === 429) {
        const retry = response.headers?.get?.('Retry-After')?.trim() || '';
        const delay = /^\d+(?:\.\d+)?$/.test(retry) ? Math.ceil(Number(retry) * 1000)
            : /^[A-Za-z]{3,9}[ ,]/.test(retry) ? Math.max(0, Date.parse(retry) - Date.now()) : NaN;
        if (Number.isSafeInteger(delay)) error.retryAfterMs = delay;
    }
    return error;
}

function extractTextFromParts(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map(part => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object') {
                if (typeof part.text === 'string') return part.text;
                if (typeof part.content === 'string') return part.content;
            }
            return '';
        })
        .join('');
}

function finalText(text, hasDraft = false) {
    // A model may return examples inside its thought block. Only parse the
    // final answer for profile fields, scores and other structured outputs.
    const draft = /^<(think|thinking|reasoning|thought)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/i;
    let value = text.trim();
    while (draft.test(value)) {
        hasDraft = true;
        value = value.replace(draft, '').trimStart();
    }
    if (!value && hasDraft) {
        throw Object.assign(Error('模型仅返回思考过程，未输出正文 JSON（请检查模型输出上限或改用非思考模型）'),
            { code:'MODEL_REASONING_ONLY' });
    }
    return value;
}

function checkOutputLimit(data) {
    const finish = data?.choices?.[0]?.finish_reason ?? data?.candidates?.[0]?.finishReason ??
        data?.finish_reason ?? data?.finishReason ?? data?.stop_reason;
    if (['length','max_tokens','MAX_TOKENS','max_output_tokens'].includes(finish)) {
        throw Object.assign(Error('模型输出达到上限，请提高输出上限或调低思考等级后重试'), { code:'MODEL_OUTPUT_LIMIT' });
    }
}

function extractChoiceText(data, requireComplete = false) {
    const choice = data?.choices?.[0];
    const msg = choice?.message;
    // A truncated structured reply can contain a complete nested object.
    // Do not let the turn parser accept that object as a floor receipt.
    if (requireComplete) {
        if (choice?.finish_reason === 'content_filter' || msg?.refusal) {
            throw Object.assign(Error('副接口拒绝生成'), { code:'MODEL_REFUSAL' });
        }
        checkOutputLimit(data);
        if (data?.error) {
            const status = Number(data.error.status ?? data.error.code);
            throw Object.assign(Error('副接口返回错误'), { code:'PROVIDER_ERROR', ...(Number.isFinite(status) ? { status } : {}) });
        }
    }
    // Some compatible gateways put drafts in the content array or prepend
    // a <think> block. They can contain sample JSON before the final answer.
    const visible = Array.isArray(msg?.content)
        ? msg.content.filter(part => !['reasoning','thinking','reasoning_text'].includes(part?.type))
        : msg?.content;
    const text = (
        extractTextFromParts(visible) ||
        (typeof choice?.text === 'string' ? choice.text : '') ||
        (typeof data?.content === 'string' ? data.content : '')
    ).trim();
    if (text) return finalText(text);
    const rawToolArgs = msg?.tool_calls?.[0]?.function?.arguments ?? msg?.function_call?.arguments;
    if (typeof rawToolArgs === 'string' && rawToolArgs.trim()) {
        const trimmedArgs = rawToolArgs.trim();
        try {
            const parsed = JSON.parse(trimmedArgs);
            if (typeof parsed?.content === 'string' && parsed.content.trim()) return finalText(parsed.content.trim());
            if (typeof parsed?.response === 'string' && parsed.response.trim()) return finalText(parsed.response.trim());
            if (parsed?.response && typeof parsed.response === 'object') return finalText(JSON.stringify(parsed.response));
            if (Array.isArray(parsed?.items)) return finalText(JSON.stringify(parsed));
        } catch {
            return finalText(trimmedArgs);
        }
    }
    const reasoning = (
        extractTextFromParts(msg?.reasoning_content) ||
        extractTextFromParts(msg?.reasoning) ||
        (typeof choice?.reasoning_content === 'string' ? choice.reasoning_content : '') ||
        (typeof choice?.reasoning === 'string' ? choice.reasoning : '')
    ).trim();
    return finalText('', Boolean(reasoning) || visible?.length !== msg?.content?.length);
}

function extractGoogleText(data, requireComplete = false) {
    const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
    const blockReason = data?.promptFeedback?.blockReason;
    const finishReason = candidate?.finishReason;

    if (requireComplete) {
        if (data?.error) {
            const status = Number(data.error.status ?? data.error.code);
            throw Object.assign(Error('副接口返回错误'), { code: 'PROVIDER_ERROR', ...(Number.isFinite(status) ? { status } : {}) });
        }
        if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
            throw Object.assign(new Error(`Google 原生接口拦截了输入 (${blockReason})`), { code: 'MODEL_REFUSAL' });
        }
        if (typeof finishReason === 'string' && GOOGLE_REFUSAL_REASONS.has(finishReason)) {
            throw Object.assign(new Error(`Google 原生接口安全拦截 (${finishReason})`), { code: 'MODEL_REFUSAL' });
        }
        checkOutputLimit(data);
    }

    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    let thoughtCount = 0;
    const textParts = [];
    for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.thought === true) {
            thoughtCount++;
            continue;
        }
        if (typeof part.text === 'string' && part.text) {
            textParts.push(part.text);
        }
    }
    const text = textParts.join('').trim();
    if (text) return finalText(text);

    if (data?.error) {
        const status = Number(data.error.status ?? data.error.code);
        throw Object.assign(Error('副接口返回错误'), { code: 'PROVIDER_ERROR', ...(Number.isFinite(status) ? { status } : {}) });
    }

    if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
        const err = new Error(`Google 原生接口拦截了输入 (${blockReason})`);
        err.code = 'MODEL_REFUSAL';
        throw err;
    }

    if (thoughtCount > 0) {
        throw Object.assign(new Error('模型仅返回思考过程，未输出正文 JSON，请提高单次最大输出长度或切换为非思考模型后重试'), { code: 'MODEL_REASONING_ONLY' });
    }

    if (typeof finishReason === 'string' && GOOGLE_REFUSAL_REASONS.has(finishReason)) {
        const err = new Error(`Google 原生接口安全拦截 (${finishReason})`);
        err.code = 'MODEL_REFUSAL';
        throw err;
    }

    if (finishReason === 'MAX_TOKENS') {
        throw Object.assign(new Error('模型输出达到上限被截断，未返回有效正文，请提高最大输出长度或缩小批次后重试'), { code: 'MODEL_OUTPUT_LIMIT' });
    }

    throw Object.assign(new Error('API 未返回文本'), { code: 'EMPTY_OUTPUT' });
}

async function readProviderResponse(response, info) {
    if (info && Number.isInteger(response.status)) info.http = response.status;
    if (!response.ok) throw await buildHttpError('API 请求失败', response, info);
    let data;
    try { data = await response.json(); }
    catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
    noteProviderReply(info, data);
    return data;
}

async function readSseEvents(response, signal, onData, options = {}) {
    const shouldFinishOnIdle = typeof options?.shouldFinishOnIdle === 'function' ? options.shouldFinishOnIdle : null;
    const idleTimeoutMs = Number.isFinite(options?.idleTimeoutMs) && options.idleTimeoutMs > 0 ? options.idleTimeoutMs : 1500;
    let sawDataField = false;
    const rawFallbackParts = [];
    let rawFallbackLen = 0;
    let eventData = [];
    let stopped = false;

    const flushEvent = () => {
        if (!eventData.length || stopped) {
            eventData = [];
            return;
        }
        const payload = eventData.join('\n').trim();
        eventData = [];
        if (!payload) return;
        if (onData(payload) === 'DONE') stopped = true;
    };

    const looksCompleteJson = lines => {
        const joined = lines.join('\n').trim();
        if (!joined) return false;
        if (joined === '[DONE]') return true;
        if (!(joined.startsWith('{') || joined.startsWith('['))) return false;
        try { JSON.parse(joined); return true; } catch { return false; }
    };

    const handleLine = rawLine => {
        if (stopped) return;
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line) {
            flushEvent();
            return;
        }
        if (line.startsWith(':')) return;
        if (line.startsWith('data:')) {
            sawDataField = true;
            // Some gateways omit blank lines between consecutive JSON data events.
            if (eventData.length && looksCompleteJson(eventData)) {
                flushEvent();
                if (stopped) return;
            }
            const value = line.slice(5);
            eventData.push(value.startsWith(' ') ? value.slice(1) : value);
            return;
        }
        if (!sawDataField && rawFallbackLen < 2097152) {
            rawFallbackParts.push(line);
            rawFallbackLen += line.length + 1;
        }
    };

    if (!response.body || typeof response.body.getReader !== 'function') {
        if (signal?.aborted) throw createAbortError('已停止生成');
        const text = await response.text();
        if (signal?.aborted) throw createAbortError('已停止生成');
        for (const line of text.split('\n')) handleLine(line);
        flushEvent();
        return { sawDataField, rawFallback: sawDataField ? '' : text };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    const onAbort = () => { reader.cancel().catch(() => {}); };
    if (signal) {
        if (signal.aborted) {
            onAbort();
            throw createAbortError('已停止生成');
        }
        signal.addEventListener('abort', onAbort, { once: true });
    }
    let buffer = '';
    try {
        while (!stopped) {
            if (signal?.aborted) throw createAbortError('已停止生成');
            let readResult;
            if (shouldFinishOnIdle && shouldFinishOnIdle()) {
                let idleTimer = null;
                try {
                    const idlePromise = new Promise(resolve => {
                        idleTimer = setTimeout(() => resolve({ idleDone: true }), idleTimeoutMs);
                    });
                    const readPromise = reader.read();
                    readPromise.catch(() => {});
                    readResult = await Promise.race([readPromise, idlePromise]);
                } finally {
                    if (idleTimer !== null) clearTimeout(idleTimer);
                }
                if (readResult?.idleDone) {
                    stopped = true;
                    break;
                }
            } else {
                readResult = await reader.read();
            }
            const { value, done } = readResult;
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n')) !== -1) {
                handleLine(buffer.slice(0, idx));
                buffer = buffer.slice(idx + 1);
                if (stopped) break;
            }
        }
        if (!stopped) {
            buffer += decoder.decode();
            if (buffer) {
                for (const line of buffer.split('\n')) handleLine(line);
            }
            flushEvent();
        } else {
            reader.cancel().catch(() => {});
        }
    } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
        try { reader.releaseLock(); } catch { /* ignore */ }
    }
    if (signal?.aborted) throw createAbortError('已停止生成');
    return { sawDataField, rawFallback: sawDataField ? '' : rawFallbackParts.join('\n') };
}

async function readOpenAiStreamResponse(response, info, signal) {
    if (info && Number.isInteger(response.status)) info.http = response.status;
    if (!response.ok) throw await buildHttpError('API 请求失败', response, info);
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        let data;
        try { data = await response.json(); }
        catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
        noteProviderReply(info, data);
        return data;
    }

    const contentParts = [];
    const textParts = [];
    const reasoningParts = [];
    const refusalParts = [];
    const toolArgsByIndex = new Map();
    let hasReasoningPart = false;
    let finishReason = null;
    let usage = null;
    let streamError = null;
    let eventCount = 0;

    const totalLen = parts => parts.reduce((sum, part) => sum + part.length, 0);
    let rawFallback = '';
    try {
        ({ rawFallback } = await readSseEvents(response, signal, payload => {
            if (payload === '[DONE]') return 'DONE';
            let chunk;
            try { chunk = JSON.parse(payload); }
            catch { return; }
            if (!chunk || typeof chunk !== 'object') return;
            eventCount++;
            if (chunk.error) streamError = chunk.error;
            if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
            const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
            if (!choice || typeof choice !== 'object') return;
            if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
            if (typeof choice.text === 'string' && choice.text) textParts.push(choice.text);
            if (typeof choice.reasoning_content === 'string' && choice.reasoning_content) reasoningParts.push(choice.reasoning_content);
            if (typeof choice.reasoning === 'string' && choice.reasoning) reasoningParts.push(choice.reasoning);

            const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : null;
            const src = delta || (choice.message && typeof choice.message === 'object' ? choice.message : null);
            if (!src) return;
            if (typeof src.content === 'string') {
                if (src.content) contentParts.push(src.content);
            } else if (Array.isArray(src.content)) {
                for (const part of src.content) {
                    if (['reasoning', 'thinking', 'reasoning_text'].includes(part?.type)) {
                        hasReasoningPart = true;
                        const t = extractTextFromParts([part]);
                        if (t) reasoningParts.push(t);
                    } else {
                        const t = extractTextFromParts([part]);
                        if (t) contentParts.push(t);
                    }
                }
            }
            const r = extractTextFromParts(src.reasoning_content) || extractTextFromParts(src.reasoning) || extractTextFromParts(src.thinking);
            if (r) reasoningParts.push(r);
            if (typeof src.refusal === 'string' && src.refusal) refusalParts.push(src.refusal);
            if (Array.isArray(src.tool_calls)) {
                for (const tc of src.tool_calls) {
                    if (typeof tc?.function?.arguments === 'string' && tc.function.arguments) {
                        const idx = Number.isInteger(tc.index) ? tc.index : 0;
                        const bucket = toolArgsByIndex.get(idx) || [];
                        bucket.push(tc.function.arguments);
                        toolArgsByIndex.set(idx, bucket);
                    }
                }
            }
            if (typeof src.function_call?.arguments === 'string' && src.function_call.arguments) {
                const bucket = toolArgsByIndex.get(0) || [];
                bucket.push(src.function_call.arguments);
                toolArgsByIndex.set(0, bucket);
            }
        }, {
            shouldFinishOnIdle: () => Boolean(
                finishReason && (contentParts.length || textParts.length || toolArgsByIndex.size || refusalParts.length)
            ),
        }));
    } finally {
        if (info && eventCount > 0) {
            info.streamEvents = eventCount;
            info.streamReasoningChars = totalLen(reasoningParts);
            info.streamContentChars = totalLen(contentParts) + totalLen(textParts);
            if (finishReason && !info.finish) info.finish = finishReason;
        }
    }

    if (eventCount === 0 && rawFallback.trim()) {
        try {
            const parsed = JSON.parse(rawFallback.trim());
            if (parsed && typeof parsed === 'object') {
                noteProviderReply(info, parsed);
                return parsed;
            }
        } catch {
            throw new Error('API 流式返回了无效数据，请核对接口是否支持流式传输');
        }
    }

    const message = {
        role: 'assistant',
        content: contentParts.join(''),
    };
    if (reasoningParts.length || hasReasoningPart) {
        message.reasoning_content = reasoningParts.join('') || '[thought]';
    }
    if (refusalParts.length) message.refusal = refusalParts.join('');
    if (toolArgsByIndex.size) {
        const ordered = [...toolArgsByIndex.entries()].sort((a, b) => a[0] - b[0]);
        message.tool_calls = ordered.map(([, parts]) => ({ function: { arguments: parts.join('') } }));
    }
    const data = {
        choices: [{
            message,
            ...(textParts.length ? { text: textParts.join('') } : {}),
            ...(finishReason != null ? { finish_reason: finishReason } : {}),
        }],
        ...(usage ? { usage } : {}),
        ...(streamError ? { error: streamError } : {}),
    };
    noteProviderReply(info, data);
    return data;
}

async function readGoogleStreamResponse(response, info, signal) {
    if (info && Number.isInteger(response.status)) info.http = response.status;
    if (!response.ok) throw await buildHttpError('API 请求失败', response, info);

    const mergedParts = [];
    let finishReason = null;
    let promptFeedback = null;
    let usageMetadata = null;
    let streamError = null;
    let eventCount = 0;

    const mergeGoogleChunk = chunk => {
        if (!chunk || typeof chunk !== 'object') return;
        eventCount++;
        if (chunk.error) streamError = chunk.error;
        if (chunk.promptFeedback && typeof chunk.promptFeedback === 'object') promptFeedback = chunk.promptFeedback;
        if (chunk.usageMetadata && typeof chunk.usageMetadata === 'object') usageMetadata = chunk.usageMetadata;
        const cand = Array.isArray(chunk.candidates) ? chunk.candidates[0] : null;
        if (!cand || typeof cand !== 'object') return;
        if (Array.isArray(cand.content?.parts)) {
            for (const part of cand.content.parts) {
                if (part && typeof part === 'object') mergedParts.push(part);
            }
        }
        if (typeof cand.finishReason === 'string' && cand.finishReason && cand.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
            finishReason = cand.finishReason;
        }
    };

    const countGoogleChars = () => {
        let reasoningChars = 0;
        let contentChars = 0;
        for (const part of mergedParts) {
            if (typeof part?.text !== 'string' || !part.text) continue;
            if (part.thought === true) reasoningChars += part.text.length;
            else contentChars += part.text.length;
        }
        return { reasoningChars, contentChars };
    };

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        let parsed;
        try { parsed = await response.json(); }
        catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
        if (Array.isArray(parsed)) {
            for (const item of parsed) mergeGoogleChunk(item);
        } else {
            mergeGoogleChunk(parsed);
        }
    } else {
        let rawFallback = '';
        try {
            ({ rawFallback } = await readSseEvents(response, signal, payload => {
                if (payload === '[DONE]') return 'DONE';
                let chunk;
                try { chunk = JSON.parse(payload); }
                catch { return; }
                if (Array.isArray(chunk)) {
                    for (const item of chunk) mergeGoogleChunk(item);
                } else {
                    mergeGoogleChunk(chunk);
                }
            }, {
                shouldFinishOnIdle: () => Boolean(
                    finishReason && mergedParts.some(p => p?.thought !== true && typeof p?.text === 'string' && p.text.length > 0)
                ),
            }));
        } finally {
            if (info && eventCount > 0) {
                const { reasoningChars, contentChars } = countGoogleChars();
                info.streamEvents = eventCount;
                info.streamReasoningChars = reasoningChars;
                info.streamContentChars = contentChars;
                if (finishReason && !info.finish) info.finish = finishReason;
            }
        }
        if (eventCount === 0 && rawFallback.trim()) {
            try {
                const parsed = JSON.parse(rawFallback.trim());
                if (Array.isArray(parsed)) {
                    for (const item of parsed) mergeGoogleChunk(item);
                } else {
                    mergeGoogleChunk(parsed);
                }
            } catch {
                throw new Error('API 流式返回了无效数据，请核对接口是否支持流式传输');
            }
        }
    }

    const data = {
        candidates: [{
            content: { role: 'model', parts: mergedParts },
            ...(finishReason != null ? { finishReason } : {}),
        }],
        ...(promptFeedback ? { promptFeedback } : {}),
        ...(usageMetadata ? { usageMetadata } : {}),
        ...(streamError ? { error: streamError } : {}),
    };
    noteProviderReply(info, data);
    const { contentChars } = countGoogleChars();
    if (info && info.responseChars == null && contentChars > 0) info.responseChars = contentChars;
    const hasVisibleText = contentChars > 0 && mergedParts.some(p => !p.thought && typeof p.text === 'string' && p.text.trim());
    if (streamError && !hasVisibleText) {
        const status = Number(streamError.status ?? streamError.code);
        throw Object.assign(Error('副接口返回错误'), { code: 'PROVIDER_ERROR', ...(Number.isFinite(status) ? { status } : {}) });
    }
    return data;
}

async function consumeProfileStreamResult(rawResult, signal) {
    const iterable = typeof rawResult === 'function' ? rawResult() : rawResult;
    if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') return rawResult;
    let accumulated = '';
    const reasoningParts = [];
    const toolArgsByIndex = new Map();
    const meta = {};
    let cumulativeMode = false;
    const mergeChunkText = next => {
        if (!next) return;
        if (!accumulated) {
            accumulated = next;
            return;
        }
        if (next.length > accumulated.length && next.startsWith(accumulated)) {
            cumulativeMode = true;
            accumulated = next;
            return;
        }
        if (cumulativeMode && next === accumulated) return;
        accumulated += next;
    };
    for await (const chunk of iterable) {
        if (signal?.aborted) throw createAbortError('已停止生成');
        if (typeof chunk === 'string') {
            mergeChunkText(chunk);
            continue;
        }
        if (!chunk || typeof chunk !== 'object') continue;
        for (const key of ['usage', 'usageMetadata', 'finish_reason', 'finishReason', 'stop_reason', 'error', 'promptFeedback']) {
            if (chunk[key] != null && chunk[key] !== '' && chunk[key] !== 'FINISH_REASON_UNSPECIFIED') meta[key] = chunk[key];
        }
        const choiceFinish = chunk.choices?.[0]?.finish_reason;
        if (typeof choiceFinish === 'string' && choiceFinish) meta.finish_reason = choiceFinish;
        const deltaObj = chunk.delta && typeof chunk.delta === 'object'
            ? chunk.delta
            : (chunk.choices?.[0]?.delta && typeof chunk.choices[0].delta === 'object' ? chunk.choices[0].delta : null);
        if (deltaObj) {
            const deltaReasoning = extractTextFromParts(deltaObj.reasoning_content) || extractTextFromParts(deltaObj.reasoning) || extractTextFromParts(deltaObj.thinking);
            if (deltaReasoning) reasoningParts.push(deltaReasoning);
            if (Array.isArray(deltaObj.tool_calls)) {
                for (const tc of deltaObj.tool_calls) {
                    if (typeof tc?.function?.arguments === 'string' && tc.function.arguments) {
                        const idx = Number.isInteger(tc.index) ? tc.index : 0;
                        const bucket = toolArgsByIndex.get(idx) || [];
                        bucket.push(tc.function.arguments);
                        toolArgsByIndex.set(idx, bucket);
                    }
                }
            }
            const deltaText = extractTextFromParts(deltaObj.content) || (typeof deltaObj.text === 'string' ? deltaObj.text : '');
            if (deltaText) accumulated += deltaText;
            continue;
        }
        const chunkReasoning = extractTextFromParts(chunk.reasoning_content) || extractTextFromParts(chunk.reasoning) || extractTextFromParts(chunk.thinking);
        if (chunkReasoning) reasoningParts.push(chunkReasoning);
        const next = typeof chunk.content === 'string' ? chunk.content : (typeof chunk.text === 'string' ? chunk.text : '');
        if (next) mergeChunkText(next);
    }
    if (reasoningParts.length) meta.reasoning_content = reasoningParts.join('');
    if (toolArgsByIndex.size) {
        const ordered = [...toolArgsByIndex.entries()].sort((a, b) => a[0] - b[0]);
        meta.tool_calls = ordered.map(([, parts]) => ({ function: { arguments: parts.join('') } }));
    }
    return { ...meta, content: accumulated };
}

function noteModel(info, model, key) {
    if (info && model && /^[\p{L}\p{N}._/@:+-]{1,96}$/u.test(model) &&
        !/:\/\/|sk-|bearer|api[_-]?key/i.test(model) && !(key && model.includes(key))) {
        info.model = model;
    }
}

async function compatibleRequest(kind, config, payload, keyOverride, signal, info, stream = false, send = resolveDirectFetch()) {
    const key = resolveApiKey(kind, config, keyOverride);
    noteModel(info, config.model, key);
    const apiRoot = buildApiRootUrl(config.baseUrl, 'openai');
    const url = apiRoot + (kind === 'vector' ? '/embeddings' : '/chat/completions');
    const response = await send.call(globalThis, url, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        ...(signal ? { signal } : {}),
        headers: {
            'Content-Type': 'application/json',
            ...(stream ? { Accept: 'text/event-stream, application/json' } : {}),
            ...(key ? { Authorization: 'Bearer ' + key } : {})
        },
        body: JSON.stringify(payload)
    });
    return stream ? readOpenAiStreamResponse(response, info, signal) : readProviderResponse(response, info);
}

async function googleRequest(kind, config, endpointPath, payload, keyOverride, signal, info, stream = false, send = resolveDirectFetch()) {
    const key = resolveApiKey(kind, config, keyOverride);
    noteModel(info, config.model, key);
    const apiRoot = buildApiRootUrl(config.baseUrl, 'google');
    const url = apiRoot + endpointPath;
    const response = await send.call(globalThis, url, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        ...(signal ? { signal } : {}),
        headers: {
            'Content-Type': 'application/json',
            ...(stream ? { Accept: 'text/event-stream, application/json' } : {}),
            ...(key ? { 'x-goog-api-key': key } : {})
        },
        body: JSON.stringify(payload)
    });
    return stream ? readGoogleStreamResponse(response, info, signal) : readProviderResponse(response, info);
}

export async function fetchProviderModels(kind, config, keyOverride, signal) {
    const normalized = normalizeProviderConfig(kind, config, { allowEmptyModel: true });
    if (!isDirectProviderMode(normalized.mode)) {
        throw new Error('仅自定义副 API 支持拉取模型列表');
    }
    const format = normalized.mode === 'rerank-api' ? 'openai' : resolveProviderApiFormat(normalized);
    const rootBase = normalized.mode === 'rerank-api'
        ? normalized.baseUrl.replace(/\/reranks?$/i, '')
        : normalized.baseUrl;
    const apiRoot = buildApiRootUrl(rootBase, format);
    const key = resolveApiKey(kind, normalized, keyOverride);
    const isOpts = signal && typeof signal === 'object' && !('aborted' in signal);
    const effSignal = isOpts ? signal.signal : signal;
    const timeoutMs = isOpts && typeof signal.timeoutMs === 'number' ? signal.timeoutMs : 30000;
    const timeoutSec = Math.max(1, Math.round((Number(timeoutMs) || 30000) / 1000));

    return await runWithAbortAndTimeout(async activeSignal => {
        const directFetch = resolveDirectFetch();
        const seen = new Map();
        if (format === 'google') {
            const seenTokens = new Set();
            let pageToken = '';
            for (let page = 0; page < 5; page++) {
                const query = pageToken
                    ? `?pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
                    : '?pageSize=200';
                const response = await directFetch(`${apiRoot}/models${query}`, {
                    method: 'GET',
                    credentials: 'omit',
                    redirect: 'error',
                    ...(activeSignal ? { signal: activeSignal } : {}),
                    headers: key ? { 'x-goog-api-key': key } : {}
                });
                if (!response.ok) throw await buildHttpError('模型列表拉取失败', response);
                let data;
                try { data = await response.json(); }
                catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
                const rows = Array.isArray(data?.models) ? data.models : [];
                for (const item of rows) {
                    const rawName = typeof item?.name === 'string' && item.name.trim()
                        ? item.name.trim()
                        : (typeof item?.id === 'string' ? item.id.trim() : '');
                    const id = stripGoogleModelPrefix(rawName);
                    if (!id) continue;
                    const methods = item?.supportedGenerationMethods;
                    if (Array.isArray(methods) && methods.length > 0) {
                        if (kind !== 'vector' && !methods.includes('generateContent')) continue;
                        if (kind === 'vector' && !methods.includes('embedContent') && !methods.includes('batchEmbedContents')) continue;
                    }
                    if (!seen.has(id)) {
                        const displayName = typeof item?.displayName === 'string' ? item.displayName.trim() : '';
                        const label = displayName && displayName !== id ? `${id} (${displayName})` : id;
                        seen.set(id, { id, label });
                    }
                }
                const nextToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
                if (!nextToken || seenTokens.has(nextToken)) break;
                seenTokens.add(nextToken);
                pageToken = nextToken;
            }
        } else {
            const response = await directFetch(`${apiRoot}/models`, {
                method: 'GET',
                credentials: 'omit',
                redirect: 'error',
                ...(activeSignal ? { signal: activeSignal } : {}),
                headers: key ? { Authorization: 'Bearer ' + key } : {}
            });
            if (!response.ok) throw await buildHttpError('模型列表拉取失败', response);
            let data;
            try { data = await response.json(); }
            catch { throw new Error('API 返回了无效 JSON，请核对基础地址'); }
            const rows = Array.isArray(data?.data)
                ? data.data
                : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
            for (const item of rows) {
                let id = '';
                let displayName = '';
                if (typeof item === 'string') {
                    id = item.trim();
                } else if (item && typeof item === 'object') {
                    id = typeof item.id === 'string'
                        ? item.id.trim()
                        : (typeof item.name === 'string' ? item.name.trim() : '');
                    displayName = typeof item.displayName === 'string' ? item.displayName.trim() : '';
                }
                if (!id || seen.has(id)) continue;
                const label = displayName && displayName !== id ? `${id} (${displayName})` : id;
                seen.set(id, { id, label });
            }
        }
        const models = [...seen.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return { format, models, ids: models.map(m => m.id) };
    }, {
        signal: effSignal,
        timeoutMs,
        timeoutMessage: `拉取模型列表超时（已超过 ${timeoutSec} 秒），请检查接口地址或网络连通性`
    });
}

function noteThinking(info, {field, minimum, level, notice}) {
    if (!info) return;
    const action = level ? '请求思考等级 ' + level : minimum ? '请求降低思考强度' : '请求关闭思考';
    info.thinking = [action, field, notice].filter(Boolean).join(' · ');
}

// SillyTavern translates its own options into provider fields. Its custom
// channel forwards additional fields only through custom_include_body.
function hostThinkingOptions(source, model, url, info, level, maxOutputTokens, extraBody) {
    if (source === 'custom') {
        const plan = graphThinkingPlan({model, baseUrl:url, apiFormat:'openai', thinkingLevel:level, maxOutputTokens});
        let extra = {};
        if (extraBody && (typeof extraBody !== 'string' || extraBody.trim())) {
            // Don't overwrite an existing YAML configuration we cannot merge.
            try { extra = JSON.parse(extraBody); } catch { extra = null; }
            if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
                if (info) info.thinking = '酒馆已有自定义请求体，未覆盖思考参数';
                return {};
            }
            for (const key of ['thinking','enable_thinking','thinking_budget','reasoning','reasoning_effort']) delete extra[key];
            if (extra.chat_template_kwargs && typeof extra.chat_template_kwargs === 'object') {
                delete extra.chat_template_kwargs.enable_thinking;
            }
        }
        noteThinking(info, plan);
        return { include_reasoning:Boolean(level), reasoning_effort:undefined,
            custom_include_body:JSON.stringify({...extra,...plan.params}) };
    }
    if (source === 'deepseek' && level) {
        const plan = levelPlan('deepseek', level, {model});
        noteThinking(info, {...plan, level});
        return {include_reasoning:true, reasoning_effort:plan.params.reasoning_effort};
    }
    if (['zai','moonshot','deepseek'].includes(source)) {
        noteThinking(info, {field:'酒馆转接 include_reasoning = ' + Boolean(level), level,
            notice:level ? '此渠道仅请求开启思考' : ''});
        return { include_reasoning:Boolean(level) };
    }
    if (level) {
        const effort = level === 'minimal' && source !== 'openrouter' ? 'min'
            : level === 'xhigh' && ['makersuite','vertexai'].includes(source) ? 'max' : level;
        noteThinking(info, {field:'酒馆转接 reasoning_effort = ' + effort, level});
        return { include_reasoning:true, reasoning_effort:effort };
    }
    const google = ['makersuite','vertexai'].includes(source);
    const minimum = graphThinkingPlan({model,apiFormat:google ? 'google' : 'openai'}).minimum;
    const effort = google || minimum ? 'min' : 'none';
    noteThinking(info, {field:'酒馆转接 reasoning_effort = ' + effort, minimum});
    return { include_reasoning:false, reasoning_effort:effort };
}

// Bind to this quiet request by object identity. A concurrent story, preset
// request or another plugin's call must never inherit the graph override.
function bindTavernThinking(ctx, opts, info, level) {
    const bus = ctx.eventSource, event = ctx.eventTypes?.CHAT_COMPLETION_SETTINGS_READY;
    if (info) info.thinking = '宿主未提供可识别的聊天补全请求，未覆盖思考参数';
    if (!event || !bus?.on || !bus.removeListener || ctx.mainApi !== 'openai') return;
    const row = {role:'user', content:opts.prompt.trim()};
    opts.prompt = [row];
    const apply = data => {
        if (data?.type !== 'quiet' || !Array.isArray(data.messages) || !data.messages.includes(row)) return;
        Object.assign(data, hostThinkingOptions(data.chat_completion_source, data.model,
            data.custom_url, info, level, opts.responseLength, data.custom_include_body));
    };
    bus.on(event, apply);
    return () => bus.removeListener(event, apply);
}

const EMPTY_GENERATION_ERR_RE = /no message generated|empty response|empty message|empty completion|no content generated/i;

function normalizeEmptyGenerationError(err, label = '酒馆主接口') {
    if (!err || err.name === 'AbortError' || err.code === 'TIMEOUT') return err;
    const origMsg = String(err?.message || err || '').trim();
    if (!origMsg || !EMPTY_GENERATION_ERR_RE.test(origMsg)) return err;
    const detail = /^no message generated$/i.test(origMsg) ? 'No message generated' : origMsg;
    const wrapped = new Error(`${label}未生成文本（${detail}：可能触发安全拦截、思考链占满输出或上游空返回）`);
    wrapped.code = 'EMPTY_OUTPUT';
    wrapped.rawMessage = err.rawMessage || origMsg;
    if (err.status !== undefined) wrapped.status = err.status;
    wrapped.cause = err;
    return wrapped;
}

export const STRUCTURED_EXTRACTION_OPTIONS = Object.freeze({ temperature: 0.1, jsonMode: true });

const structuredConstraintCaps = new Map();

export function clearStructuredConstraintCache() {
    structuredConstraintCaps.clear();
}

function structuredConstraintKey(format, config) {
    return `${format}|${String(config?.baseUrl || '').trim().toLowerCase()}|${String(config?.model || '').trim().toLowerCase()}`;
}

function setStructuredConstraintCap(key, patch) {
    const prev = structuredConstraintCaps.get(key) || {};
    if (!structuredConstraintCaps.has(key) && structuredConstraintCaps.size >= 128) {
        const oldest = structuredConstraintCaps.keys().next().value;
        if (oldest !== undefined) structuredConstraintCaps.delete(oldest);
    }
    structuredConstraintCaps.set(key, { ...prev, ...patch });
}

function supportsSamplingTemperature(model, thinking) {
    const clean = String(model || '').trim().toLowerCase().replace(/^models\//, '');
    const leaf = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean;
    if (/^(?:o1|o3|o4)(?:[-.]|$)/.test(leaf)) return false;
    if (/deepseek-reasoner/.test(leaf)) return false;
    // OpenAI GPT-5 reasoning models disallow custom temperature unless reasoning_effort is 'none'.
    if (/^gpt-5(?:[-.]|$)/.test(leaf) && thinking?.params?.reasoning_effort !== 'none') return false;
    // Anthropic extended thinking rejects temperature != 1.
    if (/claude/.test(leaf) && thinking?.params?.thinking?.type === 'enabled') return false;
    return true;
}

export async function generateSummary(config, {
    systemPrompt = '', prompt = '', responseLength, signal, timeoutMs = 300000, requireComplete = false,
    graphBuild = false, kind, diagnostics, bypassTransAmFetch, temperature, jsonMode = false,
    probe = false, singleResult = false, allowTwinTail = true
} = {}, ctx = {}, keyOverride) {
    // Only explicitly scoped calls use thinking overrides. A shared analysis
    // connection uses the summary key namespace with its own generation options.
    const account = kind === 'analysis' ? 'analysis' : (kind === 'rerank' ? 'rerank' : 'summary');
    const normalized = normalizeProviderConfig(account, config);
    if (normalized.mode === 'inherit') throw Error('请先解析复用的建图连接');
    if (normalized.mode === 'rerank-api') throw Error('专业精排模型请通过 rerankDocuments 调用');
    const override = (graphBuild || kind === 'analysis' || kind === 'summary' || kind === 'rerank') &&
        (normalized.disableThinking || normalized.thinkingLevel);
    // An explicit connection setting overrides the task default, including
    // "inherit from host" for backfill. Never change the writer's preset.
    responseLength = normalized.maxOutputTokens ?? responseLength;
    const hasExplicitLength = hasExplicitResponseLength(responseLength);
    const timeoutSec = Math.max(1, Math.round((Number(timeoutMs) || 300000) / 1000));
    const custom = normalized.mode === 'openai-compatible';
    const external = twinTailActive();
    const usePlugin = allowTwinTail !== false && external && !probe && normalized.twinTailMode !== 'direct' && bypassTransAmFetch !== true;
    const original = {systemPrompt,prompt};
    if (usePlugin) ({systemPrompt,prompt} = twinTailMessages(systemPrompt,prompt,singleResult));
    // The external plugin tab is independent of TRANS-AM's tool setting.
    // A single request must not disable an active interceptor for other jobs.
    const shouldBypassFetch = !custom && !external && (bypassTransAmFetch === true ||
        (bypassTransAmFetch !== false && isTransAmPluginToolDisabled()));
    const runMaybeBypass = fn => (shouldBypassFetch ? withTransAmFetchBypass(fn) : fn());
    const useStream = normalized.stream === true && normalized.mode !== 'tavern';
    if (diagnostics) {
        if (external || normalized.twinTailMode || allowTwinTail === false) diagnostics.twinTail =
            probe ? 'probe' : (allowTwinTail === false && external) ? 'bypass' : usePlugin ? 'plugin' : !external ? 'inactive' : custom ? 'direct' : 'host';
        diagnostics.protocol = normalized.mode === 'openai-compatible' ? resolveProviderApiFormat(normalized) : normalized.mode;
        diagnostics.stream = useStream;
        diagnostics.limit = hasExplicitLength ? responseLength : null;
        diagnostics.custom = normalized.maxOutputTokens != null;
        diagnostics.promptChars = systemPrompt.length + prompt.length;
        diagnostics.timeoutMs = timeoutMs;
    }

    if (normalized.mode === 'tavern') {
        if (typeof ctx.generateRaw !== 'function') throw new Error('当前上下文不支持酒馆原生生成');
        const rawOpts = { systemPrompt, prompt, trimNames: false };
        if (hasExplicitLength) rawOpts.responseLength = responseLength;
        const unbind = override ? bindTavernThinking(ctx, rawOpts, diagnostics, normalized.thinkingLevel) : null;
        let content;
        try {
            content = await runWithAbortAndTimeout(
                () => runMaybeBypass(() => ctx.generateRaw(rawOpts)),
                { signal, timeoutMs, timeoutMessage: `酒馆主接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或反代超时设置` }
            );
        } catch (err) {
            throw normalizeEmptyGenerationError(err, '酒馆主接口');
        } finally { unbind?.(); }
        if (typeof content !== 'string' || !content.trim()) {
            throw Object.assign(new Error('酒馆主接口返回为空（可能上游超时或思考链占满输出）'), { code: 'EMPTY_OUTPUT' });
        }
        const final = finalText(content);
        return usePlugin && singleResult ? twinTailResult(final) : final;
    }

    if (normalized.mode === 'profile') {
        const service = ctx.ConnectionManagerRequestService;
        if (!service?.sendRequest || !normalized.profileId) throw new Error('当前酒馆未提供所选连接档请求服务');
        const maxTokens = hasExplicitLength ? responseLength : undefined;
        let overrides;
        if (override) {
            const profile = service.getProfile?.(normalized.profileId) ??
                ctx.extensionSettings?.connectionManager?.profiles?.find(p=>p.id === normalized.profileId);
            const source = ctx.CONNECT_API_MAP?.[profile?.api]?.source || profile?.api;
            overrides = hostThinkingOptions(source, profile?.model, profile?.['api-url'], diagnostics, normalized.thinkingLevel, maxTokens);
        }
        let result;
        try {
            result = await runWithAbortAndTimeout(
                async effectiveSignal => {
                    const raw = await runMaybeBypass(() => service.sendRequest(
                        normalized.profileId,
                        [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }],
                        maxTokens,
                        { includePreset: false, includeInstruct: false, stream: useStream, signal: effectiveSignal },
                        overrides ?? effectiveSignal
                    ));
                    return useStream ? consumeProfileStreamResult(raw, effectiveSignal) : raw;
                },
                { signal, timeoutMs, timeoutMessage: `连接档请求等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度` }
            );
        } catch (err) {
            throw normalizeEmptyGenerationError(err, '连接档');
        }
        noteProviderReply(diagnostics, result);
        if (requireComplete) {
            checkOutputLimit(result);
            if (result?.error) {
                const status = Number(result.error.status ?? result.error.code);
                throw Object.assign(Error('副接口返回错误'), { code: 'PROVIDER_ERROR', ...(Number.isFinite(status) ? { status } : {}) });
            }
        }
        let content = typeof result === 'string' ? result : result?.content;
        if ((typeof content !== 'string' || !content.trim()) && result?.tool_calls?.[0]?.function?.arguments) {
            content = result.tool_calls[0].function.arguments;
        }
        if (typeof content !== 'string' || !content.trim()) {
            if (typeof result?.reasoning_content === 'string' && result.reasoning_content.trim()) {
                finalText('', true);
            }
            if (result?.error) {
                const status = Number(result.error.status ?? result.error.code);
                throw Object.assign(Error('副接口返回错误'), { code: 'PROVIDER_ERROR', ...(Number.isFinite(status) ? { status } : {}) });
            }
            throw Object.assign(new Error('连接档未返回文本'), { code: 'EMPTY_OUTPUT' });
        }
        const final = finalText(content);
        return usePlugin && singleResult ? twinTailResult(final) : final;
    }

    const format = resolveProviderApiFormat(normalized);
    const thinking = override ? graphThinkingPlan({...normalized,maxOutputTokens:responseLength}) : null;
    if (thinking) noteThinking(diagnostics, thinking);
    if (format === 'google' && normalized.maxOutputTokens == null && hasExplicitLength &&
        Number(thinking?.params?.thinkingBudget) > 0 && thinking.params.thinkingBudget >= responseLength) {
        responseLength = Math.min(32768, thinking.params.thinkingBudget + Math.min(1024, responseLength));
        if (diagnostics) diagnostics.limit = responseLength;
    }

    const reqTemp = typeof temperature === 'number' && Number.isFinite(temperature) && temperature >= 0 && temperature <= 2
        ? temperature : undefined;
    const liveFetch = globalThis.fetch;
    const directFetch = resolveDirectFetch(liveFetch);
    const directKey = structuredConstraintKey(format, normalized);
    const pluginCapKey = 'twintail|' + directKey;
    const resolveCaps = (key) => {
        const c = structuredConstraintCaps.get(key) || {};
        return {
            applyTemp: wantsTemp && !c.noTemperature,
            applyJson: jsonMode === true && !c.noJsonMode,
            useMaxCompletionTokens: c.useMaxCompletionTokens === true || (!c.useMaxTokens && openAiMaxCompletionModel.test(normalized.model))
        };
    };
    const wantsTemp = reqTemp !== undefined && supportsSamplingTemperature(normalized.model, thinking);
    let activePlugin = usePlugin;
    let activeCapKey = activePlugin ? pluginCapKey : directKey;
    let activeInput = { systemPrompt, prompt };
    let { applyTemp, applyJson, useMaxCompletionTokens } = resolveCaps(activeCapKey);

    const sendText = async (send, active, input) => {
        if (diagnostics) {
            if (applyTemp) diagnostics.temperature = reqTemp;
            else delete diagnostics.temperature;
            if (applyJson) diagnostics.jsonMode = true;
            else delete diagnostics.jsonMode;
        }
        if (format === 'google') {
            const cleanModel = stripGoogleModelPrefix(normalized.model);
            if (!cleanModel) throw new Error('请填写模型名称');
            const payload = {
                ...(input.systemPrompt ? { systemInstruction: { parts: [{ text: input.systemPrompt }] } } : {}),
                contents: [{ role: 'user', parts: [{ text: input.prompt }] }],
                generationConfig: {
                    ...(hasExplicitLength ? { maxOutputTokens: responseLength } : {}),
                    ...(applyTemp ? { temperature: reqTemp } : {}),
                    ...(applyJson ? { responseMimeType: 'application/json' } : {}),
                    ...(thinking ? { thinkingConfig: thinking.params } : {}),
                },
                safetySettings: GOOGLE_SAFETY_SETTINGS,
            };
            const endpointPath = `/models/${encodeURIComponent(cleanModel)}:${useStream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
            const data = await googleRequest(account, normalized, endpointPath, payload, keyOverride, active, diagnostics, useStream, send);
            if (requireComplete) checkOutputLimit(data);
            return extractGoogleText(data, requireComplete);
        }

        const payload = {
            model: normalized.model,
            messages: [{ role: 'system', content: input.systemPrompt }, { role: 'user', content: input.prompt }],
            ...(applyTemp ? { temperature: reqTemp } : {}),
            ...(applyJson ? { response_format: { type: 'json_object' } } : {}),
            ...thinking?.params,
            stream: useStream
        };
        if (hasExplicitLength) {
            if (useMaxCompletionTokens) payload.max_completion_tokens = responseLength;
            else payload.max_tokens = responseLength;
        }
        const data = await compatibleRequest(account, normalized, payload, keyOverride, active, diagnostics, useStream, send);
        const text = extractChoiceText(data, requireComplete);
        if (typeof text !== 'string' || !text.trim()) throw Object.assign(new Error('API 未返回文本'), { code: 'EMPTY_OUTPUT' });
        return text;
    };

    // A single deadline covers the stream, the existing constraint retries
    // and any one-off retry of the original request without plugin tools.
    const runText = async active => {
        const fallbacks = [];
        for (let retry = 0; retry < 4; retry++) {
            try {
                if (active?.aborted) throw createAbortError();
                const out = await sendText(activePlugin ? liveFetch : directFetch, active, activeInput);
                return activePlugin && singleResult ? twinTailResult(out) : out;
            } catch (err) {
                const rejected = err?.[REJECTED_CONSTRAINTS];
                const status = Number(err?.status);
                if (active?.aborted || err?.name === 'AbortError' || ![400,422].includes(status) || !rejected) throw err;
                if (rejected.pluginTool) {
                    if (!activePlugin || normalized.twinTailMode === 'plugin' || liveFetch === directFetch) throw err;
                    activePlugin = false;
                    activeCapKey = directKey;
                    activeInput = original;
                    ({ applyTemp, applyJson, useMaxCompletionTokens } = resolveCaps(activeCapKey));
                    if (diagnostics) {
                        diagnostics.twinTail = 'retry';
                        diagnostics.twinTailStatus = status;
                        diagnostics.promptChars = original.systemPrompt.length + original.prompt.length;
                        delete diagnostics.http;
                        delete diagnostics.parameter;
                        delete diagnostics.providerCode;
                    }
                    continue;
                }
                let nextTemp = applyTemp;
                let nextJson = applyJson;
                let nextMaxComp = useMaxCompletionTokens;
                if (format === 'openai' && hasExplicitLength) {
                    if (rejected.wantsMaxCompletionTokens && !useMaxCompletionTokens) nextMaxComp = true;
                    else if (rejected.wantsMaxTokens && useMaxCompletionTokens) nextMaxComp = false;
                }
                if (rejected.jsonMode && applyJson) nextJson = false;
                if (rejected.temperature && applyTemp) nextTemp = false;
                if (nextMaxComp === useMaxCompletionTokens && nextJson === applyJson && nextTemp === applyTemp && rejected.genericParam && !thinking) {
                    if (applyJson) nextJson = false;
                    else if (applyTemp) nextTemp = false;
                }
                if (nextMaxComp === useMaxCompletionTokens && nextJson === applyJson && nextTemp === applyTemp) throw err;
                const patch = {};
                if (nextMaxComp !== useMaxCompletionTokens) {
                    patch.useMaxCompletionTokens = nextMaxComp;
                    patch.useMaxTokens = !nextMaxComp;
                    fallbacks.push(nextMaxComp ? 'max_completion_tokens' : 'max_tokens');
                }
                if (applyJson && !nextJson) { patch.noJsonMode = true; fallbacks.push('json_mode'); }
                if (applyTemp && !nextTemp) { patch.noTemperature = true; fallbacks.push('temperature'); }
                setStructuredConstraintCap(activeCapKey, patch);
                useMaxCompletionTokens = nextMaxComp;
                applyJson = nextJson;
                applyTemp = nextTemp;
                if (diagnostics) {
                    delete diagnostics.parameter;
                    delete diagnostics.providerCode;
                    diagnostics.constraintFallback = fallbacks.join(',');
                }
            }
        }
        throw new Error('自定义接口参数降级重试失败');
    };
    return runWithAbortAndTimeout(runText, {
        signal, timeoutMs, timeoutMessage: `自定义接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或接口地址`
    });
}

// A provider can omit every index and use input order. Once an index is
// supplied the whole batch must be a permutation, including the first row.
function decodeEmbeddingRows(rows, count, field) {
    const invalid = (code = 'INVALID_EMBEDDINGS') => Object.assign(new Error('API 未返回有效向量'), { code });
    if (!Array.isArray(rows) || rows.length > count) throw invalid();
    const indexed = rows.some(row => row && Object.hasOwn(row, 'index'));
    const vectors = new Array(count);
    let dimension;
    for (const [position, row] of rows.entries()) {
        const index = indexed ? row?.index : position;
        if (!Number.isInteger(index) || index < 0 || index >= count || vectors[index]) throw invalid();
        const values = row?.[field];
        if (!Array.isArray(values) || !values.length) throw invalid();
        dimension ??= values.length;
        if (values.length !== dimension || !values.every(Number.isFinite)) throw invalid();
        // Finite JSON numbers can overflow or all round to zero in storage.
        const vector = new Float32Array(values);
        if (!vector.every(Number.isFinite) || !vector.some(value => value !== 0)) throw invalid();
        vectors[index] = vector;
    }
    if (rows.length < count) throw invalid('INCOMPLETE_EMBEDDINGS');
    return vectors;
}

export async function embedTexts(config, inputs, keyOverride, signal, timeoutMs = 90000) {
    const normalized = normalizeProviderConfig('vector', config);
    if (normalized.mode !== 'openai-compatible') return null;
    if (!Array.isArray(inputs) || !inputs.length) return [];

    const count = inputs.length;
    const google = resolveProviderApiFormat(normalized) === 'google';
    let request;
    if (google) {
        const cleanModel = stripGoogleModelPrefix(normalized.model);
        if (!cleanModel) throw new Error('请填写模型名称');
        const payload = {
            requests: inputs.map(text => ({
                model: `models/${cleanModel}`,
                content: { parts: [{ text: String(text) }] },
            })),
        };
        const endpointPath = `/models/${encodeURIComponent(cleanModel)}:batchEmbedContents`;
        request = active => googleRequest('vector', normalized, endpointPath, payload, keyOverride, active);
    } else {
        const payload = { model: normalized.model, input: inputs.slice() };
        request = active => compatibleRequest('vector', normalized, payload, keyOverride, active);
    }
    const data = await runWithAbortAndTimeout(active => {
        if (active?.aborted) throw createAbortError();
        return request(active);
    }, { signal, timeoutMs, timeoutMessage: '向量接口等待超时' });
    if (!google) return decodeEmbeddingRows(data?.data, count, 'embedding');
    const rows = count === 1 && !Array.isArray(data?.embeddings) && data?.embedding
        ? [data.embedding] : data?.embeddings;
    return decodeEmbeddingRows(rows, count, 'values');
}

export async function embedText(config, text, keyOverride, signal, timeoutMs) {
    const vectors = await embedTexts(config, [text], keyOverride, signal, timeoutMs);
    return vectors ? vectors[0] : null;
}

export function buildRerankEndpointUrl(baseUrl) {
    const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
    const url = new URL(clean);
    const pathname = url.pathname.replace(/\/+$/, '');
    if (/\/reranks?$/i.test(pathname)) return clean;
    return buildApiRootUrl(clean, 'openai') + '/rerank';
}

function decodeRerankRows(data, docCount) {
    const rawRows = Array.isArray(data?.results)
        ? data.results
        : (Array.isArray(data?.data)
            ? data.data
            : (Array.isArray(data?.output?.results) ? data.output.results : null));
    if (!Array.isArray(rawRows)) {
        throw Object.assign(new Error('精排接口未返回有效结果列表'), { code: 'INVALID_RERANK' });
    }
    const byIndex = new Map();
    for (const row of rawRows) {
        if (!row || typeof row !== 'object') continue;
        const index = Number(row.index);
        if (!Number.isInteger(index) || index < 0 || index >= docCount) continue;
        const raw = Number(row.relevance_score ?? row.score ?? row.relevanceScore);
        if (!Number.isFinite(raw)) continue;
        const prev = byIndex.get(index);
        if (prev === undefined || raw > prev) byIndex.set(index, raw);
    }
    const entries = [...byIndex.entries()];
    const needsSigmoid = entries.some(([, raw]) => raw < 0 || raw > 1);
    const results = entries.map(([index, raw]) => {
        const score = needsSigmoid
            ? (1 / (1 + Math.exp(-Math.max(-30, Math.min(30, raw)))))
            : Math.max(0, Math.min(1, raw));
        return { index, score, rawScore: raw };
    });
    results.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    return results;
}

export async function rerankDocuments(config, {
    query = '', documents = [], topN, signal, timeoutMs = 30000, diagnostics
} = {}, keyOverride) {
    const normalized = normalizeProviderConfig('rerank', config);
    if (normalized.mode !== 'rerank-api') {
        throw new Error('当前精排接口不是专业精排协议（/v1/rerank）');
    }
    const cleanQuery = String(query || '').trim();
    const cleanDocs = Array.isArray(documents) ? documents.map(d => String(d ?? '')) : [];
    if (!cleanDocs.length) return [];

    const key = resolveApiKey('rerank', normalized, keyOverride);
    const url = buildRerankEndpointUrl(normalized.baseUrl);
    const effTopN = Math.min(cleanDocs.length, Math.max(1, Math.floor(Number(topN) || cleanDocs.length)));
    const timeoutSec = Math.max(1, Math.round((Number(timeoutMs) || 30000) / 1000));
    const docChars = cleanDocs.reduce((sum, text) => sum + text.length, 0);

    if (diagnostics) {
        diagnostics.protocol = 'rerank-api';
        diagnostics.stream = false;
        diagnostics.promptChars = cleanQuery.length + docChars;
        diagnostics.rerankDocs = cleanDocs.length;
        diagnostics.timeoutMs = timeoutMs;
        noteModel(diagnostics, normalized.model, key);
    }

    const payload = {
        model: normalized.model,
        query: cleanQuery,
        documents: cleanDocs,
        top_n: effTopN,
    };

    const data = await runWithAbortAndTimeout(async activeSignal => {
        if (activeSignal?.aborted) throw createAbortError('已停止生成');
        const directFetch = resolveDirectFetch();
        const response = await directFetch.call(globalThis, url, {
            method: 'POST',
            credentials: 'omit',
            redirect: 'error',
            ...(activeSignal ? { signal: activeSignal } : {}),
            headers: {
                'Content-Type': 'application/json',
                ...(key ? { Authorization: 'Bearer ' + key } : {})
            },
            body: JSON.stringify(payload)
        });
        if (diagnostics && Number.isInteger(response.status)) diagnostics.http = response.status;
        if (!response.ok) throw await buildHttpError('精排请求失败', response, diagnostics);
        let parsed;
        try { parsed = await response.json(); }
        catch { throw new Error('精排接口返回了无效 JSON，请核对基础地址'); }
        if (diagnostics && parsed && typeof parsed === 'object') {
            noteProviderError(diagnostics, parsed.error);
            const usage = parsed.usage || parsed.meta?.tokens || null;
            if (usage && typeof usage === 'object') {
                const input = usage.prompt_tokens ?? usage.input_tokens;
                const output = usage.completion_tokens ?? usage.output_tokens;
                const total = usage.total_tokens;
                if (Number.isSafeInteger(input) && input >= 0) diagnostics.input = input;
                if (Number.isSafeInteger(output) && output >= 0) diagnostics.output = output;
                if (Number.isSafeInteger(total) && total >= 0) diagnostics.total = total;
            }
        }
        return parsed;
    }, {
        signal,
        timeoutMs,
        timeoutMessage: `精排接口等待超时（已超过 ${timeoutSec} 秒），请检查模型响应速度或接口地址`
    });

    if (data?.error) {
        const status = Number(data.error.status ?? data.error.code);
        throw Object.assign(new Error('精排接口返回错误'), {
            code: 'PROVIDER_ERROR',
            ...(Number.isFinite(status) ? { status } : {})
        });
    }
    return decodeRerankRows(data, cleanDocs.length);
}

export function detectProviderModelInfo(config = {}, ctx = {}) {
    try {
        const mode = config?.mode || 'tavern';
        if (isDirectProviderMode(mode)) {
            return {
                model: String(config?.model || '').trim(),
                maxContext: 0,
            };
        }
        if (mode === 'profile') {
            const profileId = String(config?.profileId || '').trim();
            const profiles = ctx?.extensionSettings?.connectionManager?.profiles;
            let found = null;
            if (Array.isArray(profiles)) {
                found = profiles.find(p => p && (p.id === profileId || p.name === profileId)) || null;
            } else if (profiles && typeof profiles === 'object') {
                found = profiles[profileId] || Object.values(profiles).find(p => p && (p.id === profileId || p.name === profileId)) || null;
            }
            const model = String(found?.model || found?.model_id || found?.api_model || '').trim();
            const rawCtx = Number(found?.max_context ?? found?.maxContext ?? found?.context_length ?? 0);
            return {
                model,
                maxContext: Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : 0,
            };
        }
        const ccs = ctx?.chatCompletionSettings || {};
        const source = String(ccs?.chat_completion_source || '').toLowerCase();
        const sourceModelMap = {
            openai: ccs?.openai_model,
            claude: ccs?.claude_model,
            makersuite: ccs?.google_model,
            vertexai: ccs?.vertexai_model,
            deepseek: ccs?.deepseek_model,
            openrouter: ccs?.openrouter_model,
            custom: ccs?.custom_model,
        };
        const model = String(
            sourceModelMap[source] ||
            ccs?.model ||
            ccs?.openai_model ||
            ccs?.claude_model ||
            ccs?.google_model ||
            ccs?.custom_model ||
            ctx?.model ||
            ''
        ).trim();
        let rawCtx = Number(ctx?.maxContext || 0);
        if (!(rawCtx > 0) && typeof ctx?.getMaxContextSize === 'function') {
            rawCtx = Number(ctx.getMaxContextSize() || 0);
        }
        if (!(rawCtx > 0)) {
            rawCtx = Number(ccs?.openai_max_context || 0);
        }
        return {
            model,
            maxContext: Number.isFinite(rawCtx) && rawCtx > 0 ? Math.floor(rawCtx) : 0,
        };
    } catch {
        return { model: '', maxContext: 0 };
    }
}

export async function testProviderApi(kind, config, ctx = {}, keyOverride, diagnostics) {
    try { return await runProviderTest(kind, config, ctx, keyOverride, diagnostics); }
    catch (error) {
        const msg = String(error?.message || '未知连接错误');
        if (error instanceof TypeError && /fetch|network|load failed/i.test(msg)) {
            throw new Error('浏览器未收到 API 响应：可能是 CORS 跨域限制、HTTPS 混合内容、代理/DNS 或网络错误。若酒馆主接口正常，请尝试使用酒馆已保存连接档。');
        }
        if (/HTTP 401\b/.test(msg)) throw new Error(msg+'：请核对 API Key 是否正确、已保存或已解锁');
        if (/HTTP 403\b/.test(msg)) throw new Error(msg+'：请核对模型权限、服务商地区限制或网关鉴权');
        if (/HTTP 404\b/.test(msg)) throw new Error(msg+'：请核对基础地址、接口协议及模型 ID');
        if (/HTTP 429\b/.test(msg)) throw new Error(msg+'：请检查账户额度、限流及余额');
        if (/HTTP 400\b/.test(msg)) throw new Error(msg + (kind !== 'vector' && config?.mode !== 'rerank-api' && (config?.disableThinking || selectedLevel(config))
            ? '。请核对模型与接口协议，或更换思考参数后测试。' : '：请核对模型及接口协议、服务商请求参数要求'));
        if (/仅返回思考|输出达到上限|未返回文本|返回为空/.test(msg)) throw new Error('API 已响应，但模型未生成有效正文：'+msg);
        throw error;
    }
}

async function runProviderTest(kind, config, ctx = {}, keyOverride, diagnostics) {
    const normalized = normalizeProviderConfig(kind, config);
    if (kind === 'rerank' && normalized.mode === 'rerank-api') {
        const rows = await rerankDocuments(normalized, {
            query: '港口渡船钥匙',
            documents: [
                '沈星把港口渡船的铜钥匙收进了口袋。',
                '今天天气晴朗微风。',
            ],
            topN: 2,
            timeoutMs: 90000,
            diagnostics,
        }, keyOverride);
        if (!rows.length) throw new Error('精排接口未返回有效排序结果');
        return `连接成功（专业精排 · 返回 ${rows.length} 条）`;
    }
    if (kind === 'summary' || kind === 'analysis' || kind === 'rerank') {
        const override = Boolean(normalized.disableThinking || normalized.thinkingLevel);
        const streamSuffix = normalized.stream === true && normalized.mode !== 'tavern' ? ' · 流式传输' : '';
        await generateSummary(normalized, {
            systemPrompt:'Return only the supplied token.', prompt:'SYNTHETIC_LOCAL_TEST', kind, probe:true,
            requireComplete:override, responseLength:1024, timeoutMs:90000, diagnostics
        }, ctx, keyOverride);
        if (override && diagnostics?.thinking) {
            const tokens = diagnostics.reasoning;
            return '连接成功' + streamSuffix + ' · ' + diagnostics.thinking + (Number.isSafeInteger(tokens)
                ? ' · 本次思考 ' + tokens + ' tokens' : ' · 接口未报告思考用量');
        }
        return '连接成功' + streamSuffix;
    } else {
        // Same adapter and one input as real retrieval. Never transmit chat
        // data, use the embedding cache, or train the foreground budget here.
        const sample = diagnostics?.loadTest ?
            ('港口的钟楼刚响过六次。值班员翻开旧登记簿，把最后一班渡船的时间写进空白栏。' +
             '旅行者从口袋里拿出一张旧船票，和同伴核对票面的日期。').repeat(4) +
            '上次说好的那件行李寄存在哪里，什么时候去取？' : 'SYNTHETIC_LOCAL_TEST';
        const start=Date.now();
        const vector = await runWithAbortAndTimeout(signal => embedText(normalized, sample, keyOverride, signal), {timeoutMs: 90000, timeoutMessage: '向量接口测试超时（90 秒）'});
        if (!vector) throw new Error('向量 API 未启用');
        if (diagnostics) {
            diagnostics.elapsedMs=Math.max(0,Date.now()-start);
            diagnostics.inputChars=sample.length;
        }
        return '连接成功（向量维数 ' + vector.length + '）';
    }
}
