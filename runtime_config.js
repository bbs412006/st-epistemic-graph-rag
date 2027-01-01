// Haro runtime · Settings, connection identity and host context.
import { analysisProvider, destination, rerankProvider } from './judge_tasks.js';
import { extension_settings, getContext } from '../../../extensions.js';
import { floorStamp } from './floor_source.js';
import { panelState, promptState } from './runtime_state.js';
import { normalizeCustomPrompts } from './prompt_registry.js';
import { extension_prompt_types, getRequestHeaders, saveSettingsDebounced, setExtensionPrompt } from '../../../../script.js';

export const MODULE = '[EpistemicGraphRAG]';
export const EXTENSION_NAME = 'st-epistemic-graph-rag';
export const PROMPT_TAG = 'epistemic_graph_rag';
export const BUILD_PROMPT_TAG = 'epistemic_graph_rag_build';
export const PERSPECTIVE_TAG = 'epistemic_graph_perspective';
export const ASSISTANT_GENERATION_TYPES = new Set(['normal', 'continue', 'regenerate', 'swipe']);

export const DEFAULT_NATIVE_CHRONICLE_SETTINGS = Object.freeze({
    enabled: true,
    writeMode: 'combined', // 'combined' | 'relay'
    keepRecentRawFloors: 5, // 2..50: number of recent raw prose floors kept when older floors have valid chronicles
    recallMaxCount: 10,     // 1..30: max recalled historical floor chronicles
    recallMaxChars: 16000,  // 1500..40000: independent char budget for recalled chronicles
    targetMinChars: 350,    // 150..1000: reference ceiling length for normal narrative floors (key kept for backward compatibility)
    recentBridgeCount: 1,   // 0..5: fixed recent chronicle continuity bridge right outside raw window
    llmRerank: false,       // optional lightweight API reranking for recalled chronicles
    autoRetryMissing: true, // auto retry missing chronicle without re-running graph extraction
    settingsVersion: 2      // schema version for one-time default migration
});

const defaultSettings = {
    enabled: true,
    speakerMode: 'follow',
    activeSpeaker: '',
    recentWindowSize: 16,
    topK: 8,
    vectorTimeoutMs: 3000,
    vectorWaitMode: 'auto',
    vectorWaitVersion: 1,
    maskAbsentHistory: true,
    isolationMode: 'strict',
    steppedWindow: true,
    maxPromptChars: 3200,
    analysisAccess: 'public',
    mergeAbsentPlaceholders: true,
    autoHideFabWithTransam: true,
    autoSeed: false,
    debugLog: false,
    backfillMode: 'gap',
    backfillBatchTokens: 0,
    autoHideCoveredFloors: true,
    showHaroFab: true,
    skipRefusedSources: false,
    autoCommitments: true,
    commitmentCooldown: 5,
    pauseBackground:false,
    autoJudgeRecall: false,
    autoJudgeMode: 'always',
    autoApplyJudgeFeedback: true,
    realtimeBuildMode: 'hybrid',
    inlineConsolidateEnabled: true,
    consistencyGuard: true,
    autoSeedProfileFromLore: true,
    memorySort: 'frequent',
    uiTheme: 'auto',
    includeTags: '',
    includeRegex: '',
    excludeTags: '',
    excludeRegex: '',
    recallV2: {},
    llmRerank: false,
    llmRerankSmart: true,
    llmRerankTimeoutMs: 5000,
    llmRerankMinScore: 1.5,
    summaryApi: { mode: 'tavern' },
    analysisApi: { mode: 'inherit' },
    vectorApi: { mode: 'disabled' },
    rerankApi: { mode: 'rerank-api', baseUrl: '', model: '' },
    providerProfiles: [],
    customPrompts: {},
    nativeChronicle: { ...DEFAULT_NATIVE_CHRONICLE_SETTINGS }
};
// Only in-memory tickets hold routing identity. Never persist provider URLs or credentials.
export function analysisRoute(s=getSettings()) {
    const {kind,config}=analysisProvider(s);
    const route=destination(config,getContext());
    return route && JSON.stringify([kind,...route]);
}
export function rerankRoute(s=getSettings()) {
    const {kind,config}=rerankProvider(s);
    const route=destination(config,getContext());
    return route && JSON.stringify([kind,...route]);
}
export function buildRoute(s=getSettings()) {
    const api=s.summaryApi || {};
    return floorStamp({mes:JSON.stringify(destination(api,getContext()))});
}
export function bindTurnConfig(source,s=getSettings()) {
    return {...source,route:source.route ?? buildRoute(s),
        rule:source.rule ?? floorStamp({mes:JSON.stringify(currentStoryFilter(s))})};
}
export function changedTurnConfig(item) {
    return item.route!==buildRoute() || item.rule!==floorStamp({mes:JSON.stringify(currentStoryFilter())});
}

export function currentChatId() {
    return getContext()?.chatId || '';
}

export function clearGenerationPrompts(retireTurn = true) {
    if (retireTurn && promptState.lastInterceptorSnapshot) {
        promptState.lastInterceptorSnapshot.recentRows = [];
        promptState.lastInterceptorSnapshot.latestStory = null;
    }
    setExtensionPrompt(PERSPECTIVE_TAG, '', extension_prompt_types.IN_CHAT, 1);
    setExtensionPrompt(PROMPT_TAG, '', extension_prompt_types.IN_CHAT, 1);
    setExtensionPrompt(BUILD_PROMPT_TAG, '', extension_prompt_types.IN_CHAT, 1);
}

export function log(...args) {
    if (getSettings().debugLog) console.log(MODULE, ...args);
}

export function toast(msg, level = 'info') {
    try {
        if (typeof toastr !== 'undefined' && toastr[level]) {
            toastr[level](msg, '哈罗记忆库', { timeOut: level === 'error' ? 7000 : 4000 });
        } else {
            console.log(MODULE, msg);
        }
    } catch { /* ignore */ }
}
export function normalizeTopK(value) {
    const n = Number(value);
    return Number.isFinite(n) && n !== 0 ? Math.max(1, Math.min(24, Math.round(n))) : 8;
}

export function normalizeBackfillBatchTokens(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(200000, Math.max(1500, Math.round(num)));
}

export function formatSeconds(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '0 秒';
    const sec = n / 1000;
    const rounded = sec >= 10
        ? Math.round(sec * 10) / 10
        : sec >= 0.01
            ? Math.round(sec * 100) / 100
            : Math.max(0.001, Math.round(sec * 1000) / 1000);
    return `${rounded} 秒`;
}

export function msToSecondsInput(ms, fallbackMs = 0) {
    const n = Number(ms);
    const effective = Number.isFinite(n) && n > 0 ? n : fallbackMs;
    return String(Math.round((effective / 1000) * 100) / 100);
}

export function normalizeRerankTimeoutMs(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.max(200, Math.min(120000, Math.round(n))) : 5000;
}

export function normalizeRerankMinScore(value) {
    if (value === '' || value === null || value === undefined) return 1.5;
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 1.5;
    return Math.min(3, Math.max(0.1, Math.round(n * 10) / 10));
}

export function normalizeRecentWindowSize(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.min(64, Math.max(2, Math.round(n))) : 16;
}

function normalizeChronicleBool(value, fallback = true) {
    if (typeof value === 'boolean') return value;
    if (value === null || value === undefined || value === '') return fallback;
    if (value === 0 || value === '0') return false;
    if (value === 1 || value === '1') return true;
    if (typeof value === 'string') {
        const lower = value.trim().toLowerCase();
        if (lower === 'false') return false;
        if (lower === 'true') return true;
    }
    return fallback;
}

function normalizeChronicleInt(value, min, max, fallback) {
    if (value === '' || value === null || value === undefined || typeof value === 'boolean') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeNativeChronicleSettings(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ...DEFAULT_NATIVE_CHRONICLE_SETTINGS };
    }
    const rawVer = raw.settingsVersion;
    const parsedVer = (typeof rawVer === 'number' || (typeof rawVer === 'string' && /^\d+$/.test(rawVer.trim())))
        ? Number(rawVer)
        : NaN;
    const settingsVersion = Number.isInteger(parsedVer) && parsedVer >= 1
        ? parsedVer
        : DEFAULT_NATIVE_CHRONICLE_SETTINGS.settingsVersion;
    return {
        enabled: normalizeChronicleBool(raw.enabled, DEFAULT_NATIVE_CHRONICLE_SETTINGS.enabled),
        writeMode: ['combined', 'relay'].includes(raw.writeMode) ? raw.writeMode : DEFAULT_NATIVE_CHRONICLE_SETTINGS.writeMode,
        keepRecentRawFloors: normalizeChronicleInt(raw.keepRecentRawFloors, 2, 50, DEFAULT_NATIVE_CHRONICLE_SETTINGS.keepRecentRawFloors),
        recallMaxCount: normalizeChronicleInt(raw.recallMaxCount, 1, 30, DEFAULT_NATIVE_CHRONICLE_SETTINGS.recallMaxCount),
        recallMaxChars: normalizeChronicleInt(raw.recallMaxChars, 1500, 40000, DEFAULT_NATIVE_CHRONICLE_SETTINGS.recallMaxChars),
        targetMinChars: normalizeChronicleInt(raw.targetMinChars, 150, 1000, DEFAULT_NATIVE_CHRONICLE_SETTINGS.targetMinChars),
        recentBridgeCount: normalizeChronicleInt(raw.recentBridgeCount, 0, 5, DEFAULT_NATIVE_CHRONICLE_SETTINGS.recentBridgeCount),
        llmRerank: normalizeChronicleBool(raw.llmRerank, DEFAULT_NATIVE_CHRONICLE_SETTINGS.llmRerank),
        autoRetryMissing: normalizeChronicleBool(raw.autoRetryMissing, DEFAULT_NATIVE_CHRONICLE_SETTINGS.autoRetryMissing),
        settingsVersion
    };
}

export function normalizeMaxPromptChars(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.min(32000, Math.max(400, Math.round(n))) : 3200;
}

export function normalizeCommitmentCooldown(value) {
    if (value === '' || value === null || value === undefined) return 5;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return 5;
    return Math.min(100, Math.round(n));
}

export function normalizeVectorTimeoutMs(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return 3000;
    return Math.min(10000, Math.max(80, Math.round(num)));
}

export function getSettings() {
    if (panelState.activeDuringProviderSave) return panelState.activeDuringProviderSave;
    const settings = extension_settings[EXTENSION_NAME] ||= { ...defaultSettings };
    // Keep the checkbox and the strict opt-in used by the worker in sync
    // when an older host serialized this flag as a string.
    if (typeof settings.autoJudgeRecall !== 'boolean') {
        settings.autoJudgeRecall = [1,'1','true'].includes(settings.autoJudgeRecall);
    }
    if (!['always', 'smart'].includes(settings.autoJudgeMode)) {
        settings.autoJudgeMode = 'always';
    }
    // The next settings save persists this cleanup without writing on startup.
    if (Object.hasOwn(settings, 'uiLayout')) delete settings.uiLayout;
    if (!settings.analysisApi) {
        // Preserve the two formerly shared settings on upgrade. Graph-only
        // thinking overrides did not apply to analysis before the split.
        settings.analysisApi = {mode:'inherit'};
        for (const key of ['maxOutputTokens','customSystemPrefix']) {
            if (settings.summaryApi?.[key] != null) settings.analysisApi[key] = settings.summaryApi[key];
        }
    }
    if (!settings.rerankApi || typeof settings.rerankApi !== 'object') {
        settings.rerankApi = { mode: 'rerank-api', baseUrl: '', model: '' };
    }
    settings.topK = normalizeTopK(settings.topK);
    // 1500 and 2500 were shipped defaults with no visible editor. Upgrade
    // only those legacy defaults, once. Never reset an explicit new choice.
    if (!settings.vectorWaitVersion && !settings.vectorWaitMode && [1500,2500].includes(Number(settings.vectorTimeoutMs))) {
        settings.vectorPreviousLimit = Number(settings.vectorTimeoutMs);
        settings.vectorTimeoutMs = defaultSettings.vectorTimeoutMs;
    } else if (!settings.vectorWaitVersion && !settings.vectorWaitMode && Number(settings.vectorTimeoutMs)>0) {
        settings.vectorWaitMode = 'fixed';
    }
    if (!['auto','fixed','fast'].includes(settings.vectorWaitMode)) settings.vectorWaitMode = 'auto';
    // An existing explicit opt-in keeps its original small-pool behavior.
    if (settings.llmRerankSmart === undefined) settings.llmRerankSmart = settings.llmRerank !== true;
    settings.llmRerankTimeoutMs = normalizeRerankTimeoutMs(settings.llmRerankTimeoutMs);
    settings.llmRerankMinScore = normalizeRerankMinScore(settings.llmRerankMinScore);
    for (const k of Object.keys(defaultSettings)) {
        if (settings[k] === undefined) settings[k] = defaultSettings[k];
    }
    settings.recentWindowSize = normalizeRecentWindowSize(settings.recentWindowSize);
    settings.maxPromptChars = normalizeMaxPromptChars(settings.maxPromptChars);
    settings.commitmentCooldown = normalizeCommitmentCooldown(settings.commitmentCooldown);
    settings.backfillBatchTokens = normalizeBackfillBatchTokens(settings.backfillBatchTokens);
    settings.vectorTimeoutMs = normalizeVectorTimeoutMs(settings.vectorTimeoutMs);
    settings.customPrompts = normalizeCustomPrompts(settings.customPrompts);
    // 6 and 500 were shipped v4.0 chronicle defaults. Upgrade only those
    // legacy defaults once for saved configs before settingsVersion 2; never
    // overwrite custom user choices.
    if (settings.nativeChronicle && typeof settings.nativeChronicle === 'object' && !Array.isArray(settings.nativeChronicle)) {
        const ncVer = Number(settings.nativeChronicle.settingsVersion) || 0;
        if (ncVer < 2) {
            const migrated = { ...settings.nativeChronicle };
            if (Number(migrated.recallMaxCount) === 6) migrated.recallMaxCount = DEFAULT_NATIVE_CHRONICLE_SETTINGS.recallMaxCount;
            if (Number(migrated.targetMinChars) === 500) migrated.targetMinChars = DEFAULT_NATIVE_CHRONICLE_SETTINGS.targetMinChars;
            migrated.settingsVersion = 2;
            settings.nativeChronicle = migrated;
        }
    }
    settings.nativeChronicle = normalizeNativeChronicleSettings(settings.nativeChronicle);
    return settings;
}

export function providerSettingsVerifier(expected) {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return undefined;
    const canonical = v => Array.isArray(v) ? v.map(canonical) : (v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])) : v);
    const wanted = JSON.stringify(canonical(expected));
    return async () => {
        try {
            const response=await fetch('/api/settings/get',{method:'POST',headers:getRequestHeaders(),body:'{}',cache:'no-store',credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(5000)});
            if(!response.ok) return false;
            const payload=await response.json();
            const settings=typeof payload.settings==='string'?JSON.parse(payload.settings):payload.settings;
            const saved=settings?.extension_settings?.[EXTENSION_NAME];
            if(!saved) return false;
            return JSON.stringify(canonical(Object.fromEntries(Object.keys(expected).map(key=>[key,saved[key]]))))===wanted;
        } catch { return false; }
    };
}

export function persistSettings() {
    try { saveSettingsDebounced?.(); } catch { /* ignore */ }
}

export function currentStoryFilter(settings = getSettings()) {
    return {
        includeTags: settings.includeTags || '',
        includeRegex: settings.includeRegex || '',
        excludeTags: settings.excludeTags || '',
        excludeRegex: settings.excludeRegex || '',
    };
}
