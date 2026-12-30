// Haro runtime · Live state is grouped by lifetime. Higher-layer callbacks are bound only at startup.
import { createTaskRegistry } from './task_registry.js';
import { createDeduplicatedLruCache } from './scoring_cache.js';
import { createChatSession } from './turn_lease.js';
import { createEventBus, createSnapshotRegistry } from './runtime_bus.js';

export const runtimeBus = typeof createEventBus === 'function' ? createEventBus() : null;
export const snapshotContributors = typeof createSnapshotRegistry === 'function' ? createSnapshotRegistry() : null;

let _activeChatSession = null;

export function rotateChatSession(nextChatId = '', { isCurrentChat = null } = {}) {
    if (_activeChatSession) {
        try { _activeChatSession.dispose(); } catch { /* ignore */ }
    }
    try { chronicleHooks.abortJobs?.(); } catch { /* ignore */ }
    _activeChatSession = typeof createChatSession === 'function'
        ? createChatSession(nextChatId, { epoch: storeState.sessionEpoch, isCurrentChat })
        : null;
    return _activeChatSession;
}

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
    dispatchChain: Promise.resolve(),
    graphChain: Promise.resolve(),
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
    autoJudgeActive: null,
    autoJudgeChain: Promise.resolve(),
    autoJudgeRetryCounts: new Map(),
    autoJudgeCooldownUntil: 0,
    autoJudgeController: typeof AbortController === 'function' ? new AbortController() : null,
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
    promptedConsolidation: null,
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
    coexistChain: Promise.resolve(),
    coexistController: null,
    coexistRunning: false,
    coexistLastError: '',
    lastTransamSyncResult: null,
    coexistFailures: new Map(),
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
    sidebarChoices: null,
    mounted: false,
};

export const guardState = {
    findingsByChat: new Map(),
    dismissedKeys: new Map(),
    armedRegenHint: null,
};

export const chronicleState = {
    controller: null,
    running: false,
    activeFloor: -1,
    backfillRunning: false,
    chain: Promise.resolve(),
    pendingFloors: new Map(),
    debounceTimer: null,
    lastError: '',
    failures: new Map(),
};

// Break dependency cycles without importing the entry module.

export const scoreHooks = {};

export const recoveryHooks = {};

export const profileHooks = {};

export const uiHooks = {};

export const syncHooks = {};

export const chronicleHooks = {
    scheduleFloor: () => {},
    regenerateFloor: async () => null,
    backfillMissing: async () => null,
    abortJobs: () => {},
    exportWorldbook: async () => null,
};
