import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as transamBridge from '../transam_bridge.js';
import * as memoryLogs from '../memory_logs.js';
import * as recallJudge from '../recall_judge.js';
import { detectTransAmKernel, buildBackfillSystemPrompt } from '../provider_api.js';

const projectRoot = new URL('../', import.meta.url);
const panelSrc = fs.readFileSync(new URL('memory_panel.js', projectRoot), 'utf8');

// =========================================================================
// 1. Smart single-input story body tag matching & expanded default noise strip
// =========================================================================
{
    // Plain tag name matches <story>...</story>, [story]...[/story], and 【story】...【/story】
    const xmlMsg = {
        is_user: false,
        mes: '<Chain_of_Thought>内部思考</Chain_of_Thought><scene_card>场景卡</scene_card><story>雨夜里沈星推开茶馆木门。</story><ta_choices>1. 追问</ta_choices>'
    };
    const rXml = backfill.previewBackfillFloor(xmlMsg, { includeTags: 'story' });
    assert.equal(rXml.ok, true);
    assert.equal(rXml.text, '雨夜里沈星推开茶馆木门。');

    const bbMsg = {
        is_user: false,
        mes: '<thinking>思绪</thinking>[story]木门吱呀作响，陆离抬头看来。[/story][status]HP 100[/status]'
    };
    const rBb = backfill.previewBackfillFloor(bbMsg, { includeTags: 'story' });
    assert.equal(rBb.ok, true);
    assert.equal(rBb.text, '木门吱呀作响，陆离抬头看来。');

    const cnMsg = {
        is_user: false,
        mes: '<cot>草稿</cot>【正文】灯影摇晃，桌上放着半封信。【/正文】<scene_note>审查通过</scene_note>'
    };
    const rCn = backfill.previewBackfillFloor(cnMsg, { includeTags: '正文' });
    assert.equal(rCn.ok, true);
    assert.equal(rCn.text, '灯影摇晃，桌上放着半封信。');

    // Pasted pair/single bracket formats normalize cleanly to tag name
    for (const rawInput of ['<story></story>', '<story>...</story>', '<story>正文</story>', '<story>', '[story]', '[story][/story]', '[story]...[/story]']) {
        const res = backfill.previewBackfillFloor(xmlMsg, { includeTags: rawInput });
        assert.equal(res.ok, true, `smart tag input ${rawInput} should succeed`);
        assert.equal(res.text, '雨夜里沈星推开茶馆木门。', `smart tag input ${rawInput} should extract story`);
    }
    for (const rawCn of ['【正文】', '【正文】【/正文】', '【正文】...【/正文】']) {
        const res = backfill.previewBackfillFloor(cnMsg, { includeTags: rawCn });
        assert.equal(res.ok, true, `smart cn tag input ${rawCn} should succeed`);
        assert.equal(res.text, '灯影摇晃，桌上放着半封信。');
    }

    // Invalid tags & mismatched pairs must still fail validation
    const rBadSpace = backfill.previewBackfillFloor(xmlMsg, { includeTags: '<bad tag>' });
    assert.equal(rBadSpace.ok, false);
    assert.match(rBadSpace.reason, /正文标签格式无效/);

    const rMismatch = backfill.previewBackfillFloor(xmlMsg, { includeTags: '<story></other>' });
    assert.equal(rMismatch.ok, false);
    assert.match(rMismatch.reason, /正文标签格式无效/);

    // Default noise stripping (without custom includeTags) strips card CoT / blueprint / scene_card / scene_note / ta_inner
    const noisyMsg = {
        is_user: false,
        mes: '<Storyboard_Blueprint>分镜</Storyboard_Blueprint><Chain_of_Thought>思维链</Chain_of_Thought><cot>草稿</cot><scene_card>地点：旧码头</scene_card><scene_note>合理性检查</scene_note><ta_inner>内心独白</ta_inner>真正的故事正文在这里。'
    };
    const rDefault = backfill.extractQueryFloorText(noisyMsg, {});
    assert.equal(rDefault.text, '真正的故事正文在这里。');
}

// =========================================================================
// 2. Full reply preservation (no 500-char truncation) in memory_logs & recall_judge
// =========================================================================
{
    const longHead = '【开头标记】' + '这是一段详细推进剧情的长篇正文描述，包含了关键伏笔与人物互动。'.repeat(40);
    const longTail = '【结尾关键线索：沈星在最后一刻把青铜钥匙交给了陆离。】';
    const reply2600 = longHead + longTail;
    assert.ok(reply2600.length > 1200 && reply2600.length < memoryLogs.MAX_REPLY_EXCERPT_CHARS);

    const store = memoryLogs.createMemoryLogStore({ storage: null });
    const entry = store.appendRecall('chat-long', {
        floor: 12,
        speaker: '沈星',
        queryText: '钥匙在哪？',
        items: [{ factId: 'f1', shortId: 'F01', messageId: 3, effectiveText: '沈星藏过青铜钥匙。', score: 0.9, emitted: true }]
    });
    const attached = store.attachReply('chat-long', entry.id, reply2600);
    assert.equal(attached.replyExcerpt, reply2600, 'replies under 6000 chars must be preserved verbatim (not truncated at 500 chars)');
    assert.ok(attached.replyExcerpt.includes('【结尾关键线索：沈星在最后一刻把青铜钥匙交给了陆离。】'));

    const hugeReply = '开头段落。' + '中段铺陈内容。'.repeat(1600) + '【超长结尾真相】';
    assert.ok(hugeReply.length > recallJudge.MAX_JUDGE_REPLY_CHARS);
    const attachedHuge = store.attachReply('chat-long', entry.id, hugeReply);
    assert.ok(attachedHuge.replyExcerpt.length <= memoryLogs.MAX_REPLY_EXCERPT_CHARS);
    assert.ok(attachedHuge.replyExcerpt.includes('开头段落。'));
    assert.ok(attachedHuge.replyExcerpt.includes('【超长结尾真相】'));
    assert.ok(attachedHuge.replyExcerpt.includes('中段省略'));

    const judgePrompt = recallJudge.buildRecallJudgePrompt(entry, { replyText: reply2600 });
    assert.ok(judgePrompt.includes('[ASSISTANT_REPLY]'));
    assert.ok(judgePrompt.includes('【开头标记】'));
    assert.ok(judgePrompt.includes('【结尾关键线索：沈星在最后一刻把青铜钥匙交给了陆离。】'));
}

// =========================================================================
// 3. End-to-end index.js autoJudgeRecall resilience & live full filtered reply
// =========================================================================
{
    let sourceIdx = runtimeSource();
    sourceIdx = sourceIdx
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const handlers = new Map();
    const taListeners = new Map();
    const prompts = new Map();
    const judgeCalls = [];
    let actions = null;
    let ready;
    let taBusy = false;

    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const ctx = {
        chatId: 'auto-judge-resilience-chat',
        name2: '沈星',
        characters: [{ name: '沈星' }],
        chatMetadata: {},
        chat: [
            { is_user: true, name: 'User', mes: '沈星，把青铜钥匙收好。' },
            { is_user: false, name: '沈星', mes: '<story>沈星将青铜钥匙锁进铁盒。</story>' }
        ]
    };

    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: false,
            autoHideCoveredFloors: false,
            autoJudgeRecall: true,
            autoApplyJudgeFeedback: false,
            includeTags: 'story',
            realtimeBuildMode: 'inline',
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.test/v1', model: 'judge-model', savedApiKey: 'sk-test' }
        }
    };

    const taBridgeMock = {
        v: 1,
        presetVersion: '1.4.1.2-haro',
        getSnapshot: () => ({ presetVersion: '1.4.1.2-haro', activeTier: 'TRANS-AM', busy: taBusy, book: '', historyFloors: 5 })
    };
    const sb = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...transamBridge,
        ...memoryLogs,
        ...recallJudge,
        detectTransAmKernel,
        buildBackfillSystemPrompt,
        __taBridge__: taBridgeMock,
        generateSummary: async (cfg, opts) => {
            judgeCalls.push({ cfg, prompt: opts.prompt, kind:opts.kind });
            return JSON.stringify({
                overallScore: 5,
                verdict: 'good',
                dimensions: { relevance: 5, completeness: 5, conciseness: 5, boundary: 5 },
                diagnosis: '召回精准命中核心记忆。',
                suggestion: '无需调整。',
                itemVerdicts: [{ id: 'f_key', mark: 'hit', reason: '直接支撑回复' }],
                missedCandidates: []
            });
        },
        normalizeProviderConfig: (_k, c) => c,
        testProviderConnection: async () => ({ ok: true }),
        fetchProviderModels: async () => ({ models: [] }),
        getSessionApiKey: () => null,
        setSessionApiKey: () => {},
        clearSessionApiKey: () => {},
        sameVaultBinding: () => true,
        validVault: () => false,
        encryptSecret: async () => null,
        decryptSecret: async () => '',
        mountMemoryWand: (a) => { actions = a; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        performance: { now: () => Date.now() },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController,
        toastr: undefined,
        jQuery: (arg) => {
            if (typeof arg === 'function') { ready = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        },
        extension_settings: settings,
        eventSource: { on: (e, h) => handlers.set(e, h), removeListener: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
            GENERATION_ENDED: 'generation_ended',
            GENERATION_STOPPED: 'generation_stopped',
            SETTINGS_UPDATED: 'settings_updated',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (k, v) => prompts.set(k, v),
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => ctx,
        GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async saveGraphWithUid() {} async deleteGraph() {} },
        EmbeddingService: class { constructor() { this.enabled = false; this.spaceId = ''; } async embedText() { return null; } },
        LongTermEpistemicGraph: class { constructor() { return g; } },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        window: {
            __taBridge__: taBridgeMock,
            addEventListener: (e, fn) => taListeners.set(e, fn),
            removeEventListener: () => {},
            dispatchEvent: () => {},
            localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }
        },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        globalThis: null
    };
    sb.globalThis = sb;
    Object.assign(sb,runtimeModules);
    vm.runInNewContext(sourceIdx, sb, { filename: 'index.js' });
    await ready;

    await g.ingestEvent({
        event: { id: 'ev_seed', messageId: 1, participants: ['沈星'] },
        facts: [{ id: 'f_key', content: '沈星把青铜钥匙锁进了铁盒。', entities: ['沈星', '青铜钥匙', '铁盒'], keywords: ['青铜钥匙', '铁盒'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_key', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    }, { skipEmbedding: true });

    const flushTicks = async (n = 8) => {
        for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r));
    };

    // Scenario A: quiet interceptor between normal & MESSAGE_RECEIVED must NOT wipe pendingRecallContext,
    // AND long <story> prose (>1200 chars) must be extracted cleanly (stripping CoT/scene_card) and sent in full to Judge
    ctx.chat.push({ is_user: true, name: 'User', mes: '铁盒里的青铜钥匙还在吗？' });
    await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'quiet'); // external MVU/summary call
    assert.equal(prompts.get('epistemic_graph_rag'), '', 'quiet call must still clear prompts');

    const longBodyA = '沈星从衣柜底层取出铁盒。' + '窗外细雨淅沥，台灯光影晃动。'.repeat(65) + '【尾段证据：青铜钥匙完好无损。】';
    ctx.chat.push({
        is_user: false,
        name: '沈星',
        mes: `<Chain_of_Thought>不要被裁判看到的思维链噪声</Chain_of_Thought><story>${longBodyA}</story><scene_card>场景卡杂项</scene_card>`
    });
    // Early user/empty MESSAGE_RECEIVED must NOT wipe pendingRecallContext; string index "3" must match!
    await handlers.get('message_received')(2); // user floor -> ignore for recall settlement
    await handlers.get('message_received')('3');
    await flushTicks();
    assert.equal(judgeCalls.length, 1, 'Scenario A: quiet call + user event must NOT stop autoJudgeRecall');
    assert.ok(judgeCalls[0].prompt.includes('【尾段证据：青铜钥匙完好无损。】'), 'Scenario A: judge must receive full story tail beyond 500 chars');
    assert.ok(!judgeCalls[0].prompt.includes('思维链噪声'), 'Scenario A: judge prompt must strip outside CoT when includeTags=story');
    assert.ok(!judgeCalls[0].prompt.includes('场景卡杂项'), 'Scenario A: judge prompt must strip outside scene_card when includeTags=story');

    // Scenario B: continue generation targets lastRealIdx (floor 3), not off-by-1
    await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'continue');
    ctx.chat[3].mes = `<story>${longBodyA} 随后她把铁盒重新锁上。</story>`;
    await handlers.get('message_received')(3);
    await flushTicks();
    assert.equal(judgeCalls.length, 2, 'Scenario B: continue generation must match lastRealIdx and trigger autoJudgeRecall');

    // Scenario C: GENERATION_ENDED fallback triggers auto-judge when MESSAGE_RECEIVED never fires, and does NOT double-judge
    ctx.chat.push({ is_user: true, name: 'User', mes: '那铁盒现在放回哪儿了？' });
    await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    // Premature quiet GENERATION_ENDED before assistant message exists must NOT consume pendingRecallContext
    handlers.get('generation_ended')(ctx.chat.length);
    await flushTicks();
    assert.equal(judgeCalls.length, 2, 'Scenario C: premature GENERATION_ENDED before reply arrives must not trigger');

    ctx.chat.push({ is_user: false, name: '沈星', mes: '<story>沈星笑着指了指书架最顶层，青铜钥匙和铁盒都在那儿。</story>' });
    handlers.get('generation_ended')(ctx.chat.length);
    handlers.get('character_message_rendered')(5); // second event must deduplicate
    await flushTicks();
    assert.equal(judgeCalls.length, 3, 'Scenario C: GENERATION_ENDED fallback must settle & auto-judge exactly once');
    assert.ok(judgeCalls[2].prompt.includes('书架最顶层'));

    // Scenario D: TRANS-AM busy=true defers auto-judge into queue and auto-drains on transam:busy-change (!busy)
    taBusy = true;
    ctx.chat.push({ is_user: true, name: 'User', mes: '铁盒有备用钥匙吗？' });
    await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    ctx.chat.push({ is_user: false, name: '沈星', mes: '<story>没有备用，青铜钥匙只有这一把。</story>' });
    await handlers.get('message_received')(7);
    await flushTicks();
    assert.equal(judgeCalls.length, 3, 'Scenario D: busy TRANS-AM must defer auto-judge instead of running concurrently');
    const busyState = actions.getState().recallJudge;
    assert.equal(busyState.deferredCount, 1, 'Scenario D: deferredCount must expose queued auto-judge');
    assert.match(busyState.note, /排队等待空闲/, 'Scenario D: recallJudge.note must explain deferred state');

    taBusy = false;
    taListeners.get('transam:busy-change')?.({ detail: { busy: false } });
    await flushTicks();
    assert.equal(judgeCalls.length, 4, 'Scenario D: deferred auto-judge must auto-drain once TRANS-AM becomes idle');
    assert.equal(actions.getState().recallJudge.deferredCount, 0);

    // Scenario E: summaryApi.mode === 'tavern' exposes clear UI note when autoJudgeRecall is enabled
    settings['st-epistemic-graph-rag'].summaryApi = { mode: 'tavern' };
    const tavernState = actions.getState().recallJudge;
    assert.equal(tavernState.isTavernMain, true);
    assert.match(tavernState.note, /酒馆主模型/);

    // With the graph still on the main model, an independent analysis
    // account can do both automatic and manual scoring.
    const current = settings['st-epistemic-graph-rag'];
    current.analysisApi = {mode:'openai-compatible', baseUrl:'https://review.invalid/v1',model:'review-model',thinkingLevel:'high'};
    assert.equal(actions.getState().recallJudge.modelLabel,'review-model');
    ctx.chat.push({ is_user:true, name:'User', mes:'你还记得那把钥匙吗？' });
    await sb.epistemicGraphInterceptor(ctx.chat.map(m=>({...m})),8192,()=>{},'normal');
    ctx.chat.push({ is_user:false, name:'沈星', mes:'<story>钥匙还放在铁盒里。</story>' });
    await handlers.get('message_received')(9);
    await flushTicks();
    assert.equal(judgeCalls.length,5);
    assert.equal(judgeCalls.at(-1).kind,'analysis');
    assert.equal(judgeCalls.at(-1).cfg.thinkingLevel,'high');
    const log = actions.getLogs().entries.find(e=>e.kind==='recall');
    await actions.judgeRecallLog(log.id);
    assert.equal(judgeCalls.length,6);
    assert.equal(judgeCalls.at(-1).cfg.model,'review-model');
    current.summaryApi = current.analysisApi;
    current.analysisApi = {mode:'tavern'};
    assert.equal(actions.getState().recallJudge.isTavernMain,true);
    ctx.chat.push({ is_user:true, name:'User', mes:'铁盒是什么颜色的？' });
    await sb.epistemicGraphInterceptor(ctx.chat.map(m=>({...m})),8192,()=>{},'normal');
    ctx.chat.push({ is_user:false, name:'沈星', mes:'<story>铁盒是蓝色的。</story>' });
    await handlers.get('message_received')(11);
    await flushTicks();
    assert.equal(judgeCalls.length,6,'graph sub-API must not enable automatic scoring on the main model');
}

// =========================================================================
// 4. Panel contract checks
// =========================================================================
{
    assert.match(panelSrc, /正文提取标签（填标签名自动匹配标签对/, 'Settings tab must surface smart single includeTags input');
    assert.match(panelSrc, /查看本轮正文回复（\$\{entry\.replyExcerpt\.length\} 字）/, 'Logs tab must show full reply label instead of 500-char excerpt');
    assert.match(panelSrc, /judgeState\.progress \|\| judgeState\.note/, 'Logs tab must surface deferred/tavern auto-judge note');
}

console.log('[PASS] verify_story_tag_and_auto_judge: smart tag pair matching, full reply preservation, and resilient auto-judge all passed');
