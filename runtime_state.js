// Haro runtime · Live state is grouped by lifetime. Higher-layer callbacks are bound only at startup.
import { createTaskRegistry } from './task_registry.js';
import { createDeduplicatedLruCache } from './recall_reranker.js';

export const storeState = {
    activeGraphChatId: '',
    sessionEpoch: 0,
    upgradeCopyChat: '',
    activeGraphRevision: 0,
    published: null,
    unsavedGraph: '',
    activeGraphUpdatedAt: 0,
    backendSyncStatus: 'idle',
    backendSyncBytes: 0,
    backendSyncError: '',
    writeQueue: Promise.resolve(),
    activeWriteContext: null,
    graphWrites: new Set(),
    snapshotConflict: null,
    recoveryHistory: null,
    blockedGraphChat: '',
    graphSyncBase: null,
    syncInFlight: null,
};

export const taskRegistry = createTaskRegistry();
export const jobState = {
    turnQueueEpoch: 0,
    lastSettledReply: null,
    wakeTurnWaiters: null,
    turnController: typeof AbortController === 'function' ? new AbortController() : null,
    preparingGeneration: null,
    turnActivity: null,
    silentExtractChain: Promise.resolve(),
    foregroundChat: '',
    foregroundExpiry: null,
    turnTasks: taskRegistry.tasks,
    linkedStages: new Map(),
    externalRead: null,
    vectorFloors: new Set(),
    vectorTimer: null,
    dispatchBatch: null,
};

export const buildState = {
    realtimeEpoch: 0,
    deferredOpeningChatId: '',
    openingWork: null,
    ingestReply: undefined,
    silentExtractJobs: new Map(),
    deferredSilentJobs: new Map(),
    failedSilentJobs: new Map(),
    profileBacklog: new Map(),
    fragmentCache: new Map(),
    connectionHold: null,
    interruptedTurns: new Map(),
    staleInline: new Map(),
    retryTimer: null,
};

export const scoreState = {
    recallJudgeJob: null,
    deferredAutoJudgeLogs: new Map(),
    queuedAutoJudgeLogs: new Map(),
    settledRecallLogIds: new Set(),
    lastAutoJudgeNote: '',
    judgeTickets: new Map(),
    judgeWakeTimer: null,
    judgeLruCache: typeof createDeduplicatedLruCache === 'function' ? createDeduplicatedLruCache({ maxEntries: 16 }) : null,
};

export const promptState = {
    generationEpoch: 0,
    lastTokenBreakdown: null,
    lastInterceptorSnapshot: null,
    regenerationSource: null,
    pendingRecallContext: null,
    storyPlans: new WeakMap(),
    activeRerankController: null,
    rerankLruCache: typeof createDeduplicatedLruCache === 'function' ? createDeduplicatedLruCache({ maxEntries: 16 }) : null,
};

export function abortActiveRerank() {
    if (!promptState.activeRerankController) return;
    const ctrl = promptState.activeRerankController;
    promptState.activeRerankController = null;
    try { ctrl.abort(); } catch { /* ignore */ }
}

export const archiveState = {
    backfillJob: null,
    lastBackfillDiagnostics: null,
    transamReport: null,
    pendingTransamSync: null,
    invalidatedTransamBatches: [],
};

export const floorState = {
    floorSwipeMap: new Map(),
    lastChatFloorStamps: [],
    trackedFloors: [],
    floorWrite: null,
};

export const panelState = {
    activeDuringProviderSave: null,
    memoryProgress: '可开始或继续当前聊天的回填',
    lastProbeStatus: 'idle',
    profileCache: undefined,
    sidebarChoices: null,
    mounted: false,
};

// Break dependency cycles without importing the entry module.

export const scoreHooks = {};

export const recoveryHooks = {};

export const profileHooks = {};

export const uiHooks = {};

export const syncHooks = {};
