import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph, normalizeFactImportance, parseEntityRoleAnnotations } from '../long_term_graph_rag.js';
import { importGraphJson, exportGraphJson } from '../graph_io.js';
import { EmbeddingService } from '../embedding_service.js';
import {
    extractConceptSlots,
    detectTemporalRetrospectiveQuery,
    computeHubDamp,
    computeRoleSalience
} from '../recall_signals.js';
import {
    stableDigestHex,
    createDeduplicatedLruCache,
    rerankCandidatesWithLlm,
    parseRerankScoresResponse
} from '../recall_reranker.js';
import { DeterministicHashEmbedder } from './recall_eval/story_generator.mjs';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as transamBridge from '../transam_bridge.js';
import * as memoryLogs from '../memory_logs.js';
import * as recallJudge from '../recall_judge.js';
import { detectTransAmKernel, buildBackfillSystemPrompt } from '../provider_api.js';

const projectRoot = new URL('../', import.meta.url);

// =========================================================================
// 1. P0 #1: 分轮查询加权 + 直接信号门控（压制上一楼 AI 长回复里的无关角色噪声）
// =========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('阳灿');
    g.registerNpc('伦欣桐');
    g.registerNpc('祝佩玲');

    const fillerFacts = [];
    for (let i = 0; i < 8; i++) {
        fillerFacts.push({
            id: `f_noise_${i}`,
            content: i % 2 === 0
                ? `伦欣桐在操场旁和同学谈论社团招新事宜第${i}轮。`
                : `祝佩玲在教室整理班费账本与值日表第${i}轮。`,
            entities: i % 2 === 0 ? ['伦欣桐', '操场'] : ['祝佩玲', '班费账本'],
            keywords: i % 2 === 0 ? ['伦欣桐', '招新'] : ['祝佩玲', '班费']
        });
    }
    for (let i = 0; i < fillerFacts.length; i++) {
        const f = fillerFacts[i];
        await g.ingestEvent({
            event: { id: `ev_n_${i}`, messageId: 40 + i, participants: ['阳灿'] },
            facts: [f],
            epistemicGrants: [{ npcId: '阳灿', factId: f.id, sourceType: 'WITNESS', learnedAtMsg: 40 + i }]
        }, { skipEmbedding: true });
    }
    await g.ingestEvent({
        event: { id: 'ev_red_cord', messageId: 5, participants: ['阳灿'] },
        facts: [{
            id: 'f_red_cord',
            content: '阳灿把亲手编织的红绳手链悄悄系在了主角手腕上，约定高考后去海边看日出。',
            entities: ['阳灿', '红绳', '海边'],
            keywords: ['红绳', '手链', '约定'],
            isSecret: true
        }],
        epistemicGrants: [{ npcId: '阳灿', factId: 'f_red_cord', sourceType: 'ACTOR', learnedAtMsg: 5 }]
    }, { skipEmbedding: true });

    const longPrevReply =
        '走廊上人来人往，伦欣桐抱着一摞宣传单从前门经过，顺口和祝佩玲聊起班费账本与社团招新的排班。'.repeat(18) +
        '窗外晚风吹过，大家各自收拾书包准备回家。';
    const currentInput = '我抬起手腕晃了晃红绳，问阳灿还记不记得约定。';
    const meta = {};
    const res = await g.retrieveContextForNpc({
        npcId: '阳灿',
        queryText: `${longPrevReply}\n${currentInput}`,
        currentMsgId: 60,
        topK: 5,
        queryContext: {
            presentNpcs: ['阳灿'],
            querySegments: { currentText: currentInput, recentTexts: [longPrevReply] }
        },
        outMeta: meta
    });

    assert.ok(res.activeFacts.length >= 1, 'P0 #1: should recall red cord memory');
    assert.equal(res.activeFacts[0].factId, 'f_red_cord', 'P0 #1: current-turn topic must beat incidental NPCs from long previous AI reply');
}

// =========================================================================
// 2. P0 #2: 闲聊识别 + 最低相关度门槛 + 小开局豁免 + 学词豁免
// =========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    for (let i = 0; i < 10; i++) {
        await g.ingestEvent({
            event: { id: `ev_chat_${i}`, messageId: i, participants: ['沈星'] },
            facts: [{
                id: `f_chat_${i}`,
                content: `沈星在档案馆第${i}号柜清点旧电报卷宗，记录防潮编号B${i}。`,
                entities: ['沈星', '档案馆', `防潮编号B${i}`],
                keywords: ['档案馆', '电报卷宗']
            }],
            epistemicGrants: [{ npcId: '沈星', factId: `f_chat_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
        }, { skipEmbedding: true });
    }

    const metaChit = {};
    const resChit = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '哈哈，今天天气不错啊。',
        currentMsgId: 20,
        topK: 8,
        queryContext: { presentNpcs: ['沈星'] },
        outMeta: metaChit
    });
    assert.equal(metaChit.isChitchat, true, 'P0 #2: pure small talk must be flagged isChitchat');
    assert.equal(resChit.activeFacts.length, 0, 'P0 #2: pure chitchat on populated memory bank must inject 0 noise facts');

    // 学词豁免测试：即使短句原本偏闲聊，但命中该角色私有 learnedTrigger 时必须召回
    g.knowledgeEdges.get('沈星').get('f_chat_3').learnedTriggers = ['天气'];
    const resExempt = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '哈哈，今天天气不错啊。',
        currentMsgId: 20,
        topK: 8,
        queryContext: { presentNpcs: ['沈星'] }
    });
    assert.ok(resExempt.activeFacts.some(f => f.factId === 'f_chat_3'), 'P0 #2: learnedTrigger hit must be exempt from chitchat suppression');

    // 小开局库（<= 6 条）保护：不能因为短问候误删开局少量记忆
    const smallG = new LongTermEpistemicGraph();
    smallG.registerNpc('沈星');
    await smallG.ingestEvent({
        event: { id: 'ev_open', messageId: 0, participants: ['沈星'] },
        facts: [{ id: 'f_open', content: '沈星把铜钥匙交给主角保管。', entities: ['沈星', '铜钥匙'] }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_open', sourceType: 'ACTOR', learnedAtMsg: 0 }]
    }, { skipEmbedding: true });
    const resSmall = await smallG.retrieveContextForNpc({
        npcId: '沈星',
        queryText: 'hello',
        currentMsgId: 1,
        topK: 8
    });
    assert.equal(resSmall.activeFacts.length, 1, 'P0 #2: small opening graph (<= 6 facts) must preserve facts');
}

// =========================================================================
// 3. P0 #3/#4 + P1 #7: 自适应饱和 τ、结构化字段加权、多实体协同奖励
// =========================================================================
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('陆离');
    for (let i = 0; i < 12; i++) {
        await g.ingestEvent({
            event: { id: `ev_pad_${i}`, messageId: i, participants: ['陆离'] },
            facts: [{
                id: `f_pad_${i}`,
                content: `陆离例行巡查码头第${i}号仓并登记货物清单。`,
                entities: ['陆离', `第${i}号仓`],
                keywords: ['巡查', '清单']
            }],
            epistemicGrants: [{ npcId: '陆离', factId: `f_pad_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
        }, { skipEmbedding: true });
    }
    await g.ingestEvent({
        event: { id: 'ev_single_ent', messageId: 30, participants: ['陆离'] },
        facts: [{
            id: 'f_single_ent',
            content: '陆离在钟楼外围检修照明灯具。',
            entities: ['陆离', '钟楼'],
            keywords: ['钟楼', '照明']
        }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_single_ent', sourceType: 'ACTOR', learnedAtMsg: 30 }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_both_ent', messageId: 15, participants: ['陆离'] },
        facts: [{
            id: 'f_both_ent',
            content: '陆离把青铜钥匙藏进钟楼三层底座夹层。',
            entities: ['陆离', '青铜钥匙', '钟楼'],
            keywords: ['青铜钥匙', '钟楼', '夹层']
        }],
        epistemicGrants: [{ npcId: '陆离', factId: 'f_both_ent', sourceType: 'ACTOR', learnedAtMsg: 15 }]
    }, { skipEmbedding: true });

    const res = await g.retrieveContextForNpc({
        npcId: '陆离',
        queryText: '钟楼里的青铜钥匙藏在哪了？',
        currentMsgId: 35,
        topK: 5
    });
    assert.equal(res.activeFacts[0].factId, 'f_both_ent', 'P0 #4 + P1 #7: fact matching both structured entities must rank #1');
    assert.ok((res.activeFacts[0].scoreBreakdown?.coordBonus || 0) > 0, 'P1 #7: coordBonus must be awarded for >=2 matched query entities');
    assert.ok(
        res.activeFacts[0].scoreBreakdown.lexical > (res.activeFacts.find(f => f.factId === 'f_single_ent')?.scoreBreakdown?.lexical || 0),
        'P0 #3/#4: adaptive tau + field weighting must keep clear lexical separation'
    );
}

// =========================================================================
// 4. P1 #5: 时间回溯意图路由（压制近因偏差 + 历史链按时间早→晚返回且零陈旧违规）
// =========================================================================
{
    assert.equal(detectTemporalRetrospectiveQuery('追溯一下当初最早发生了什么始末？'), true);
    assert.equal(detectTemporalRetrospectiveQuery('你今天午饭吃了什么？'), false);

    const g = new LongTermEpistemicGraph();
    g.registerNpc('顾言');
    await g.ingestEvent({
        event: { id: 'ev_t1', messageId: 10, participants: ['顾言'] },
        facts: [{
            id: 'f_t1',
            content: '顾言最早将加密电报本存放在白塔医院药房暗格。',
            entities: ['顾言', '加密电报本', '白塔医院'],
            keywords: ['加密电报本', '存放'],
            state: { entity: '加密电报本', field: 'location', value: '白塔医院' }
        }],
        epistemicGrants: [{ npcId: '顾言', factId: 'f_t1', sourceType: 'ACTOR', learnedAtMsg: 10 }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_t2', messageId: 40, participants: ['顾言'] },
        facts: [{
            id: 'f_t2',
            content: '顾言把加密电报本转移到青松驿站地窖。',
            entities: ['顾言', '加密电报本', '青松驿站'],
            keywords: ['加密电报本', '转移'],
            supersedesFactId: 'f_t1',
            state: { entity: '加密电报本', field: 'location', value: '青松驿站' }
        }],
        epistemicGrants: [{ npcId: '顾言', factId: 'f_t2', sourceType: 'ACTOR', learnedAtMsg: 40 }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_t3', messageId: 90, participants: ['顾言'] },
        facts: [{
            id: 'f_t3',
            content: '顾言最终把加密电报本封存进望海灯塔顶层铁箱。',
            entities: ['顾言', '加密电报本', '望海灯塔'],
            keywords: ['加密电报本', '封存'],
            supersedesFactId: 'f_t2',
            state: { entity: '加密电报本', field: 'location', value: '望海灯塔' }
        }],
        epistemicGrants: [{ npcId: '顾言', factId: 'f_t3', sourceType: 'ACTOR', learnedAtMsg: 90 }]
    }, { skipEmbedding: true });

    const meta = {};
    const res = await g.retrieveContextForNpc({
        npcId: '顾言',
        queryText: '回溯一下加密电报本最早存放在哪、后来经历了怎样的转移始末？',
        currentMsgId: 120,
        topK: 5,
        outMeta: meta
    });
    assert.equal(meta.isTemporalRetrospective, true, 'P1 #5: must detect temporal retrospective intent');
    assert.equal(res.activeFacts[0].factId, 'f_t3', 'P1 #5: active truth must still be latest state f_t3');
    assert.ok(!res.activeFacts.some(f => f.factId === 'f_t1' || f.factId === 'f_t2'), 'P1 #5: superseded facts must NEVER leak into activeFacts');
    assert.deepEqual(res.historicalFacts.map(f => f.factId), ['f_t1', 'f_t2'], 'P1 #5: historicalFacts must return chronological trail earliest->latest');
}

// =========================================================================
// 5. P1 #6: 基础概念槽零字面重合语义召回 + 严格知情隔离（扭曲传话不偷看真相概念）
// =========================================================================
{
    const slots = extractConceptSlots('你胳膊还疼吗？');
    assert.ok(slots.has('injury_medical'), 'P1 #6: should map 胳膊还疼吗 to injury_medical concept slot');

    const g = new LongTermEpistemicGraph();
    g.registerNpc('白霜');
    g.registerNpc('林汐');
    for (let i = 0; i < 8; i++) {
        await g.ingestEvent({
            event: { id: `ev_c_pad_${i}`, messageId: i, participants: ['白霜', '林汐'] },
            facts: [{
                id: `f_c_pad_${i}`,
                content: `两人路过铁匠街第${i}间铺子，看着屋檐落雨。`,
                entities: ['铁匠街'],
                keywords: ['铁匠街']
            }],
            epistemicGrants: [
                { npcId: '白霜', factId: `f_c_pad_${i}`, sourceType: 'WITNESS', learnedAtMsg: i },
                { npcId: '林汐', factId: `f_c_pad_${i}`, sourceType: 'WITNESS', learnedAtMsg: i }
            ]
        }, { skipEmbedding: true });
    }
    await g.ingestEvent({
        event: { id: 'ev_injury', messageId: 12, participants: ['白霜'] },
        facts: [{
            id: 'f_injury',
            content: '白霜撤离码头时左肩被流弹擦伤出血，紧急包扎止血后退入诊所。',
            entities: ['白霜', '码头', '诊所'],
            keywords: ['流弹', '包扎', '诊所'],
            isSecret: true
        }],
        epistemicGrants: [
            { npcId: '白霜', factId: 'f_injury', sourceType: 'ACTOR', learnedAtMsg: 12 },
            // 给林汐一条完全不涉伤病的扭曲传话，验证概念槽绝不偷读客观真相里的“擦伤/出血/诊所”！
            { npcId: '林汐', factId: 'f_injury', sourceType: 'RUMOR_FALSE', learnedAtMsg: 14, distortedContent: '听说白霜昨晚只是去码头买了一篮青菜。' }
        ]
    }, { skipEmbedding: true });

    const resAware = await g.retrieveContextForNpc({
        npcId: '白霜',
        queryText: '你胳膊还疼吗？',
        currentMsgId: 30,
        topK: 5
    });
    assert.ok(resAware.activeFacts.some(f => f.factId === 'f_injury'), 'P1 #6: zero-literal-overlap query must recall injury memory via concept slot');
    assert.ok((resAware.activeFacts.find(f => f.factId === 'f_injury').scoreBreakdown?.concept || 0) > 0);

    const resDistorted = await g.retrieveContextForNpc({
        npcId: '林汐',
        queryText: '你胳膊还疼吗？',
        currentMsgId: 30,
        topK: 5
    });
    assert.equal(
        resDistorted.activeFacts.some(f => f.factId === 'f_injury'),
        false,
        'P1 #6 epistemic isolation: distorted hearsay must NOT match concept slots extracted from hidden objective truth'
    );
}

// =========================================================================
// 6. P1 #8 & #9: Hub 抑制曲线 + Pre-MMR 叙事弧线 PRF（多跳稀有桥接不被高频地点淹没）
// =========================================================================
{
    assert.equal(computeHubDamp(10, 100), 1, 'P1 #9: dfRatio <= 0.22 stays 1.0');
    assert.ok(computeHubDamp(45, 100) <= 0.29 && computeHubDamp(45, 100) >= 0.27, 'P1 #9: dfRatio = 0.45 damps to ~0.28');
    assert.ok(computeHubDamp(80, 100) < 0.05, 'P1 #9: extreme hub dfRatio = 0.80 damps below 0.05');

    const g = new LongTermEpistemicGraph();
    g.registerNpc('苏哲');
    for (let i = 0; i < 16; i++) {
        await g.ingestEvent({
            event: { id: `ev_hub_${i}`, messageId: 10 + i, participants: ['苏哲'] },
            facts: [{
                id: `f_hub_${i}`,
                content: `苏哲在旧港口核对货单第${i}批并清点普通木箱。`,
                entities: ['苏哲', '旧港口'],
                keywords: ['旧港口', '货单']
            }],
            epistemicGrants: [{ npcId: '苏哲', factId: `f_hub_${i}`, sourceType: 'ACTOR', learnedAtMsg: 10 + i }]
        }, { skipEmbedding: true });
    }
    await g.ingestEvent({
        event: { id: 'ev_hop1', messageId: 30, participants: ['苏哲'] },
        facts: [{
            id: 'f_hop1',
            content: '苏哲查明星纹徽章是由匠人老墨亲手铸造的。',
            entities: ['苏哲', '星纹徽章', '匠人老墨'],
            keywords: ['星纹徽章', '匠人老墨']
        }],
        epistemicGrants: [{ npcId: '苏哲', factId: 'f_hop1', sourceType: 'ACTOR', learnedAtMsg: 30 }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_hop2', messageId: 32, participants: ['苏哲'] },
        facts: [{
            id: 'f_hop2',
            content: '匠人老墨离世前把暗库图纸托付给了修道院院长。',
            entities: ['匠人老墨', '暗库图纸', '修道院院长'],
            keywords: ['匠人老墨', '暗库图纸']
        }],
        epistemicGrants: [{ npcId: '苏哲', factId: 'f_hop2', sourceType: 'WITNESS', learnedAtMsg: 32 }]
    }, { skipEmbedding: true });

    const res = await g.retrieveContextForNpc({
        npcId: '苏哲',
        queryText: '星纹徽章背后牵扯到什么关键东西？',
        currentMsgId: 60,
        topK: 5
    });
    assert.equal(res.activeFacts[0].factId, 'f_hop1', 'P1 #8: direct seed f_hop1 must remain #1');
    const hop2 = res.activeFacts.find(f => f.factId === 'f_hop2');
    assert.ok(hop2, 'P1 #8: PRF + IDF² bridging must surface 2nd-hop fact f_hop2');
    assert.ok((hop2.scoreBreakdown?.prfBoost || 0) > 0, 'P1 #8: f_hop2 should receive pre-MMR prfBoost via rare bridge entity');
}

// =========================================================================
// 7. 端到端 index.js 拦截器透传 querySegments + memory_logs 保留新打分字段
// =========================================================================
{
    let sourceIdx = runtimeSource()
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    const handlers = new Map();
    const prompts = new Map();
    let actions = null;
    let ready;
    const ctx = {
        chatId: 'shujuku-recall-e2e',
        name2: '阳灿',
        characters: [{ name: '阳灿' }],
        chatMetadata: {},
        chat: [
            { is_user: false, name: '阳灿', mes: '走廊上伦欣桐和祝佩玲一直在聊社团排班与班费。'.repeat(20) },
            { is_user: true, name: 'User', mes: '阳灿，我们当初约好的红绳还在吗？' }
        ]
    };
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 5,
            maskAbsentHistory: false,
            autoHideCoveredFloors: false,
            realtimeBuildMode: 'inline',
            summaryApi: { mode: 'tavern' }
        }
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
        generateSummary: async () => '{}',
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
        console, URL, Map, Set, WeakMap, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController, structuredClone, Uint8Array,
        toastr: undefined,
        jQuery: (arg) => {
            if (typeof arg === 'function') { ready = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        },
        extension_settings: settings,
        eventSource: { on: (e, h) => handlers.set(e, h), removeListener: () => {} },
        event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', GENERATION_ENDED: 'generation_ended', GENERATION_STOPPED: 'generation_stopped' },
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
        window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        clearTimeout: () => {},
        globalThis: null
    };
    sb.globalThis = sb;
    Object.assign(sb, runtimeModules);
    vm.runInNewContext(sourceIdx, sb, { filename: 'index.js' });
    await ready;

    g.registerNpc('阳灿');
    g.registerNpc('伦欣桐');
    for (let i = 0; i < 8; i++) {
        await g.ingestEvent({
            event: { id: `e2e_n_${i}`, messageId: i, participants: ['阳灿'] },
            facts: [{ id: `e2e_fn_${i}`, content: `伦欣桐讨论社团排班与班费第${i}次。`, entities: ['伦欣桐', '社团排班'], keywords: ['班费'] }],
            epistemicGrants: [{ npcId: '阳灿', factId: `e2e_fn_${i}`, sourceType: 'WITNESS', learnedAtMsg: i }]
        }, { skipEmbedding: true });
    }
    await g.ingestEvent({
        event: { id: 'e2e_rc', messageId: 1, participants: ['阳灿'] },
        facts: [{ id: 'e2e_f_rc', content: '阳灿送出红绳并立下约定。', entities: ['阳灿', '红绳'], keywords: ['红绳', '约定'], isSecret: true }],
        epistemicGrants: [{ npcId: '阳灿', factId: 'e2e_f_rc', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    }, { skipEmbedding: true });

    await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    const recallLog = actions.getLogs().entries.find(e => e.kind === 'recall');
    assert.ok(recallLog, 'E2E: recall log must be created');
    assert.equal(recallLog.items[0].factId, 'e2e_f_rc', 'E2E: querySegments must prioritize current user input over long prior AI reply');
    assert.equal(recallLog.items[0].scoreBreakdown?.isTemporal, true, 'E2E: memory_logs must preserve isTemporal flag');
    assert.ok((recallLog.items[0].scoreBreakdown?.concept || 0) > 0, 'E2E: memory_logs must preserve concept score');
}

// =========================================================================
// 8. P2 #11: 事实级重要度四档 + 主/次焦点实体 + 扭曲隔离 + 导入导出往返
// =========================================================================
{
    assert.equal(normalizeFactImportance('milestone'), 'milestone');
    assert.equal(normalizeFactImportance('里程碑'), 'milestone');
    assert.equal(normalizeFactImportance('高'), 'high');
    assert.equal(normalizeFactImportance('日常'), 'low');
    assert.equal(normalizeFactImportance(4), 'milestone');
    assert.equal(normalizeFactImportance(''), null);

    const roles = parseEntityRoleAnnotations(['青铜钥匙[主]', '旧码头[次]', '沈星', '核心:暗格密信'], ['沈星']);
    assert.deepEqual(roles.entities, ['青铜钥匙', '旧码头', '沈星', '暗格密信']);
    assert.deepEqual(roles.focalEntities, ['青铜钥匙', '暗格密信', '沈星']);
    assert.deepEqual(roles.secondaryEntities, ['旧码头']);

    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    g.registerNpc('林汐');
    await g.ingestEvent({
        event: { id: 'ev_imp_low', messageId: 10, participants: ['沈星'] },
        facts: [{
            id: 'f_imp_low',
            content: '沈星路过北街时随口提起那枚青铜怀表。',
            entities: ['沈星', '北街[主]', '青铜怀表[次]'],
            importance: 'low'
        }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_imp_low', sourceType: 'ACTOR', learnedAtMsg: 10 }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_imp_ms', messageId: 5, participants: ['沈星'] },
        facts: [{
            id: 'f_imp_ms',
            content: '沈星与院长在暗室立誓，以青铜怀表作为继承密约的唯一信物。',
            entities: ['沈星', '青铜怀表[主]', '暗室[次]'],
            importance: 'milestone'
        }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_imp_ms', sourceType: 'ACTOR', learnedAtMsg: 5 },
            { npcId: '林汐', factId: 'f_imp_ms', sourceType: 'RUMOR_FALSE', learnedAtMsg: 6, distortedContent: '听说沈星丢了一块普通旧表。' }
        ]
    }, { skipEmbedding: true });

    const resImp = await g.retrieveContextForNpc({
        npcId: '沈星',
        queryText: '青铜怀表到底有什么来历？',
        currentMsgId: 20,
        topK: 5
    });
    assert.equal(resImp.activeFacts[0].factId, 'f_imp_ms', 'P2 #11: milestone + focal entity fact must rank above newer low-importance secondary fact');
    assert.equal(resImp.activeFacts[0].importance, 'milestone');

    // 扭曲传话绝不读取客观 importance 或 focalEntities
    const distFact = g.facts.get('f_imp_ms');
    const distEdge = g.knowledgeEdges.get('林汐').get('f_imp_ms');
    const salDist = computeRoleSalience({ fact: distFact, edge: distEdge, visibleText: distEdge.distortedContent, selfNames: new Set(['林汐']) });
    assert.equal(salDist, 0.25, 'P2 #11 isolation: distorted edge must NOT inherit milestone importance bonus from hidden objective fact');

    // graph_io 导入导出往返保留 importance / focalEntities / secondaryEntities
    const exportedStr = exportGraphJson(g);
    const reimported = new LongTermEpistemicGraph();
    await importGraphJson(exportedStr, reimported);
    const fMs2 = reimported.facts.get('f_imp_ms');
    assert.equal(fMs2.importance, 'milestone', 'P2 #11: export/import roundtrip must preserve importance');
    assert.deepEqual(fMs2.focalEntities, ['青铜怀表'], 'P2 #11: export/import roundtrip must preserve focalEntities');
    assert.deepEqual(fMs2.secondaryEntities, ['暗室'], 'P2 #11: export/import roundtrip must preserve secondaryEntities');
}

// =========================================================================
// 9. P2 #12: 可选 RRF 排名融合开关
// =========================================================================
{
    const embedder = new DeterministicHashEmbedder(128);
    const g = new LongTermEpistemicGraph(embedder);
    g.registerNpc('陆离');
    for (let i = 0; i < 8; i++) {
        await g.ingestEvent({
            event: { id: `ev_rrf_${i}`, messageId: i, participants: ['陆离'] },
            facts: [{
                id: `f_rrf_${i}`,
                content: i === 2 ? '陆离在钟楼密室里藏起了银纹火漆印。' : `陆离整理第${i}号日常货单并归档。`,
                entities: i === 2 ? ['陆离', '钟楼', '银纹火漆印'] : ['陆离', `货单${i}`],
                keywords: i === 2 ? ['钟楼', '银纹火漆印'] : ['货单']
            }],
            epistemicGrants: [{ npcId: '陆离', factId: `f_rrf_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
        }, { skipEmbedding: false });
    }

    const metaDef = {};
    await g.retrieveContextForNpc({ npcId: '陆离', queryText: '银纹火漆印在哪？', currentMsgId: 20, topK: 5, outMeta: metaDef });
    assert.equal(metaDef.usedRrf, false, 'P2 #12: rrfFusion must default to false');

    const metaRrf = {};
    const resRrf = await g.retrieveContextForNpc({
        npcId: '陆离',
        queryText: '银纹火漆印在哪？',
        currentMsgId: 20,
        topK: 5,
        recallOptions: { rrfFusion: true },
        outMeta: metaRrf
    });
    assert.equal(metaRrf.usedRrf, true, 'P2 #12: rrfFusion=true with vector embedder must activate RRF');
    assert.equal(resRrf.activeFacts[0].factId, 'f_rrf_2');
    assert.ok(typeof resRrf.activeFacts[0].scoreBreakdown?.rrf === 'number' && resRrf.activeFacts[0].scoreBreakdown.rrf > 0.5);
}

// =========================================================================
// 10. P2 #10: 决策模型式 LLM 精排 + 通用 LRU 缓存 & 在途并发去重 + 裁判复用
// =========================================================================
{
    // 10.1 stableDigestHex 必须排除 apiKey / savedApiKey / minScore / headers
    const d1 = await stableDigestHex({ model: 'm1', apiKey: 'sk-A', minScore: 1.5, q: 'hello' });
    const d2 = await stableDigestHex({ model: 'm1', apiKey: 'sk-B', minScore: 2.5, headers: { Authorization: 'x' }, q: 'hello' });
    const d3 = await stableDigestHex({ model: 'm2', apiKey: 'sk-A', minScore: 1.5, q: 'hello' });
    assert.equal(d1, d2, 'P2 #10: cache digest must ignore apiKey, minScore, and headers');
    assert.notEqual(d1, d3, 'P2 #10: cache digest must change when model changes');

    // 10.2 LRU 淘汰 + 并发在途去重 + 部分中止不打断共享请求 + 全部中止才 abort 上游 + 失败不缓存
    const cache = createDeduplicatedLruCache({ maxEntries: 2 });
    let execCount = 0;
    let releaseTask;
    let upstreamAborted = false;
    const p1 = cache.run('k1', (sig) => new Promise((resolve) => {
        execCount++;
        sig?.addEventListener('abort', () => { upstreamAborted = true; });
        releaseTask = () => resolve('VAL_1');
    }));
    const cWaiterA = new AbortController();
    const p2 = cache.run('k1', () => { execCount++; return Promise.resolve('SHOULD_NOT_RUN'); }, { signal: cWaiterA.signal });
    assert.equal(execCount, 1, 'P2 #10: concurrent calls with same key must deduplicate into 1 upstream call');
    cWaiterA.abort();
    await assert.rejects(p2, (err) => err?.name === 'AbortError', 'P2 #10: aborted waiter rejects with AbortError');
    assert.equal(upstreamAborted, false, 'P2 #10: aborting 1 of 2 waiters must NOT abort upstream');
    releaseTask();
    const r1 = await p1;
    assert.equal(r1.value, 'VAL_1');
    assert.equal(r1.cached, false);

    // 命中缓存并刷新 LRU
    const r1Hit = await cache.run('k1', () => { execCount++; return Promise.resolve('NEW'); });
    assert.equal(r1Hit.cached, true);
    assert.equal(execCount, 1);

    // 全员中止必须 abort 上游且不写缓存
    let fullAbortSignalFired = false;
    const cOnly = new AbortController();
    const pAbort = cache.run('k_abort', (sig) => new Promise((_res, rej) => {
        sig?.addEventListener('abort', () => { fullAbortSignalFired = true; rej(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
    }), { signal: cOnly.signal });
    cOnly.abort();
    await assert.rejects(pAbort, (err) => err?.name === 'AbortError');
    assert.equal(fullAbortSignalFired, true, 'P2 #10: when all waiters abort, upstream must be aborted');
    assert.equal(cache.has('k_abort'), false, 'P2 #10: aborted request must NOT be cached');

    // 失败结果绝不缓存
    let failAttempts = 0;
    await assert.rejects(cache.run('k_fail', async () => { failAttempts++; throw new Error('boom'); }), /boom/);
    assert.equal(cache.has('k_fail'), false, 'P2 #10: failed result must NOT be cached');
    const rRecover = await cache.run('k_fail', async () => { failAttempts++; return 'OK'; });
    assert.equal(rRecover.value, 'OK');
    assert.equal(failAttempts, 2);

    // LRU 容量上限 2（当前有 k1, k_fail；插入 k3 应淘汰最旧的 k1）
    await cache.run('k3', async () => 'V3');
    assert.equal(cache.size(), 2);
    assert.equal(cache.has('k1'), false, 'P2 #10: LRU must evict oldest entry');

    // 10.3 rerankCandidatesWithLlm：不透明 ID 映射、两阶段粗筛→细排、minScore 调参命中缓存、零命中合法、非法分数回退
    const parsePromptOpaqueRows = (prompt) => {
        const rows = [];
        for (const line of String(prompt || '').split('\n')) {
            const m = line.match(/^- id=([^\s]+)\s+\([^)]*\):\s*(.*)$/);
            if (m) rows.push({ id: m[1], text: m[2] });
        }
        return rows;
    };
    const rerankCache = createDeduplicatedLruCache({ maxEntries: 8 });
    const llmCalls = [];
    const mockApi = { mode: 'openai-compatible', baseUrl: 'https://mock.test/v1', model: 'rerank-m', savedApiKey: 'sk-1' };
    const sampleCands = [
        { factId: 'fa', messageId: 1, effectiveText: '沈星把钥匙藏在灯塔暗格。', score: 0.7 },
        { factId: 'fb', messageId: 2, effectiveText: '沈星早饭喝了豆浆。', score: 0.6 },
        { factId: 'fc', messageId: 3, effectiveText: '沈星和陆离约定今晚去灯塔碰头。', score: 0.5 }
    ];
    const rr1 = await rerankCandidatesWithLlm({
        chatId: 'c1', npcId: '沈星', queryText: '灯塔和钥匙怎么安排？', candidates: sampleCands, topK: 5,
        summaryApi: mockApi, cache: rerankCache, minScore: 1.5,
        generateSummaryFn: async (_cfg, opts) => {
            llmCalls.push(opts.prompt);
            assert.equal(opts.prompt.includes('id=fa'), false, 'Codex #7: rerank prompt must NOT leak raw factId');
            const rows = parsePromptOpaqueRows(opts.prompt);
            return JSON.stringify({
                scores: rows.map(r => ({
                    id: r.id,
                    score: r.text.includes('灯塔暗格') ? 3 : (r.text.includes('灯塔碰头') ? 2.2 : 0)
                }))
            });
        }
    });
    assert.equal(rr1.ok, true);
    assert.equal(rr1.cached, false);
    assert.deepEqual(rr1.items.map(x => x.factId), ['fa', 'fc'], 'P2 #10: must filter >= minScore and order by llmScore desc');
    assert.equal(rr1.items[0].scoreBreakdown.llmScore, 3);

    // 调高 minScore 到 2.5 且换 apiKey，必须直接命中缓存（0 次新请求）并按新阈值过滤
    const rr2 = await rerankCandidatesWithLlm({
        chatId: 'c1', npcId: '沈星', queryText: '灯塔和钥匙怎么安排？', candidates: sampleCands, topK: 5,
        summaryApi: { ...mockApi, savedApiKey: 'sk-rotated' }, cache: rerankCache, minScore: 2.5,
        generateSummaryFn: async () => { llmCalls.push('unexpected'); return '{}'; }
    });
    assert.equal(rr2.ok, true);
    assert.equal(rr2.cached, true, 'P2 #10: changing minScore/apiKey must reuse cached raw 0-3 scores');
    assert.deepEqual(rr2.items.map(x => x.factId), ['fa']);
    assert.equal(llmCalls.length, 1);

    // 两阶段粗筛（candidates.length > coarseThreshold）
    let stageCalls = 0;
    const manyCands = Array.from({ length: 12 }, (_, i) => ({ factId: `m${i}`, messageId: i, effectiveText: `事实内容第${i}条`, score: 0.5 }));
    const rrTwoStage = await rerankCandidatesWithLlm({
        chatId: 'c2', npcId: '沈星', queryText: '测试两阶段', candidates: manyCands, topK: 3,
        coarseThreshold: 8, fineTopK: 5, summaryApi: mockApi, cache: rerankCache, minScore: 2.0,
        generateSummaryFn: async (_cfg, opts) => {
            stageCalls++;
            const isCoarse = opts.prompt.includes('COARSE_SCREEN');
            const rows = parsePromptOpaqueRows(opts.prompt);
            if (isCoarse) {
                return JSON.stringify({
                    scores: rows.map(r => ({
                        id: r.id,
                        score: r.text.includes('第9条') ? 3 : (/第[0-3]条/.test(r.text) ? 2 : 0)
                    }))
                });
            }
            return JSON.stringify({
                scores: rows.map(r => ({
                    id: r.id,
                    score: r.text.includes('第9条') ? 3 : (r.text.includes('第0条') ? 1 : 0)
                }))
            });
        }
    });
    assert.equal(stageCalls, 2, 'P2 #10: candidates > coarseThreshold must run coarse then fine stage');
    assert.deepEqual(rrTwoStage.items.map(x => x.factId), ['m9']);

    // 零命中返回空数组（不凑满）
    const rrZero = await rerankCandidatesWithLlm({
        chatId: 'c3', npcId: '沈星', queryText: '无关内容', candidates: sampleCands, topK: 5,
        summaryApi: mockApi, minScore: 1.5,
        generateSummaryFn: async (_cfg, opts) => {
            const rows = parsePromptOpaqueRows(opts.prompt);
            return JSON.stringify({ scores: rows.map(r => ({ id: r.id, score: 0 })) });
        }
    });
    assert.equal(rrZero.ok, true);
    assert.deepEqual(rrZero.items, [], 'P2 #10: all-zero scores must return empty array without padding');

    // 非法越界分数 / 网络错误 → fail-open 回退且不缓存
    const rrBad = await rerankCandidatesWithLlm({
        chatId: 'c4', npcId: '沈星', queryText: '异常测试', candidates: sampleCands, topK: 5,
        summaryApi: mockApi, cache: rerankCache, minScore: 1.5,
        generateSummaryFn: async (_cfg, opts) => {
            const rows = parsePromptOpaqueRows(opts.prompt);
            return JSON.stringify({ scores: [{ id: rows[0].id, score: 9 }] });
        }
    });
    assert.equal(rrBad.ok, false);
    assert.equal(rrBad.fallback, true, 'P2 #10: out-of-range score must gracefully fall back to local ranking');

    // 酒馆主模型禁止精排
    const rrTavern = await rerankCandidatesWithLlm({
        chatId: 'c5', npcId: '沈星', queryText: '主模型测试', candidates: sampleCands, topK: 5,
        summaryApi: { mode: 'tavern' }, generateSummaryFn: async () => '{}'
    });
    assert.equal(rrTavern.ok, false);
    assert.equal(rrTavern.fallback, true);

    // 10.4 端到端 v2.3.2 运行时：精准模式精排 + 缓存复用 + 失败回退 + 裁判去重 + UI 契约
    {
        let sourceIdx = runtimeSource()
            .replace(/^import[\s\S]*?;\r?\n/gm, '')
            .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

        const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        const prompts = new Map();
        const apiCalls = [];
        let shouldFailRerank = false;
        let actions = null;
        let ready;
        const ctx = {
            chatId: 'p2-rerank-e2e',
            name2: '沈星',
            characters: [{ name: '沈星' }],
            chatMetadata: {},
            chat: [{ is_user: true, name: 'User', mes: '灯塔里的钥匙和暗格到底怎么回事？' }]
        };
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                speakerMode: 'follow',
                recentWindowSize: 16,
                topK: 5,
                maskAbsentHistory: false,
                autoHideCoveredFloors: false,
                llmRerank: true,
                llmRerankMinScore: 1.5,
                realtimeBuildMode: 'inline',
                summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.test/v1', model: 'rerank-e2e', savedApiKey: 'sk-e2e' }
            }
        };
        const sb = {
            ...backfill, ...ghostHide, ...backendSync, ...transamBridge, ...memoryLogs, ...recallJudge,
            createDeduplicatedLruCache, rerankCandidatesWithLlm, stableDigestHex,
            detectTransAmKernel, buildBackfillSystemPrompt,
            generateSummary: async (_cfg, opts) => {
                apiCalls.push(opts.prompt);
                if (opts.prompt.includes('[STAGE:')) {
                    if (shouldFailRerank) throw new Error('simulated rerank timeout');
                    const rows = parsePromptOpaqueRows(opts.prompt);
                    return JSON.stringify({
                        scores: rows.map(r => ({
                            id: r.id,
                            score: r.text.includes('灯塔暗格') ? 3 : 0
                        }))
                    });
                }
                return JSON.stringify({
                    overallScore: 5, verdict: 'good',
                    dimensions: { relevance: 5, completeness: 5, conciseness: 5, boundary: 5 },
                    diagnosis: '精排命中精准。', suggestion: '无需调整。', itemVerdicts: [], missedCandidates: []
                });
            },
            normalizeProviderConfig: (_k, c) => c,
            testProviderConnection: async () => ({ ok: true }),
            fetchProviderModels: async () => ({ models: [] }),
            getSessionApiKey: () => null, setSessionApiKey: () => {}, clearSessionApiKey: () => {},
            sameVaultBinding: () => true, validVault: () => false,
            encryptSecret: async () => null, decryptSecret: async () => '',
            mountMemoryWand: (a) => { actions = a; return true; },
            refreshMemoryPanel: () => {}, openMemoryCenter: () => true, toggleMemoryCenter: () => true, isMemoryCenterOpen: () => false,
            performance: { now: () => Date.now() },
            console, URL, Map, Set, WeakMap, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController, structuredClone, Uint8Array,
            toastr: undefined,
            jQuery: (arg) => {
                if (typeof arg === 'function') { ready = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
            },
            extension_settings: settings,
            eventSource: { on: () => {}, removeListener: () => {} },
            event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', GENERATION_ENDED: 'generation_ended', GENERATION_STOPPED: 'generation_stopped' },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: (k, v) => prompts.set(k, v),
            getRequestHeaders: () => ({}),
            saveSettings: async () => {}, saveSettingsDebounced: () => {},
            getContext: () => ctx,
            GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async saveGraphWithUid() {} async deleteGraph() {} },
            EmbeddingService: class { constructor() { this.enabled = false; this.spaceId = ''; } async embedText() { return null; } },
            LongTermEpistemicGraph: class { constructor() { return g; } },
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
            window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0, clearTimeout: () => {}, globalThis: null
        };
        sb.globalThis = sb;
        Object.assign(sb, runtimeModules);
        vm.runInNewContext(sourceIdx, sb, { filename: 'index.js' });
        await ready;

        g.registerNpc('沈星');
        await g.ingestEvent({
            event: { id: 'ev_r1', messageId: 0, participants: ['沈星'] },
            facts: [
                { id: 'e2e_r_key', content: '沈星把青铜钥匙藏进了灯塔暗格。', entities: ['沈星', '青铜钥匙', '灯塔'] },
                { id: 'e2e_r_noise', content: '沈星路过灯塔旁买了一杯热茶。', entities: ['沈星', '灯塔'] }
            ],
            epistemicGrants: [
                { npcId: '沈星', factId: 'e2e_r_key', sourceType: 'ACTOR', learnedAtMsg: 0 },
                { npcId: '沈星', factId: 'e2e_r_noise', sourceType: 'ACTOR', learnedAtMsg: 0 }
            ]
        }, { skipEmbedding: true });

        // 第 1 次触发精排：应只保留 e2e_r_key 且带 llmScore=3
        await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        assert.equal(apiCalls.length, 1, 'E2E P2 #10: llmRerank=true should invoke sub-API once');
        const log1 = actions.getLogs().entries.find(e => e.kind === 'recall');
        assert.deepEqual(log1.items.map(i => i.factId), ['e2e_r_key']);
        assert.equal(log1.items[0].scoreBreakdown?.llmScore, 3, 'E2E P2 #10: memory_logs must preserve llmScore');

        // 第 2 次相同输入：应直接命中 LRU 缓存，不新增 API 调用
        await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        assert.equal(apiCalls.length, 1, 'E2E P2 #10: identical turn must hit rerank LRU cache');

        // 精排失败时自动回退本地排序，绝不阻断提示词注入
        shouldFailRerank = true;
        ctx.chat[0].mes = '灯塔里的钥匙现在安全吗？';
        await sb.epistemicGraphInterceptor(ctx.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        assert.ok(prompts.get('epistemic_graph_rag').includes('灯塔暗格'), 'E2E P2 #10: rerank failure must fall back to local recall');

        // 裁判调用：首次评分 1 次，再次点重新评分（已评分条目自动 forceRefresh）应发出新请求
        const beforeJudge = apiCalls.length;
        const j1 = await actions.judgeRecallLog(log1.id);
        assert.equal(j1.aiEval.status, 'done');
        assert.equal(apiCalls.length, beforeJudge + 1);
        const j2 = await actions.judgeRecallLog(log1.id);
        assert.equal(j2.aiEval.status, 'done');
        assert.equal(apiCalls.length, beforeJudge + 2, 'E2E P2 #10: explicit re-judge of rated log must force refresh');
    }

    const panelSrc = fs.readFileSync(new URL('memory_panel.js', projectRoot), 'utf8');
    assert.match(panelSrc, /data-config-field="recallV2\.rrfFusion"/, 'UI must expose RRF toggle');
    assert.match(panelSrc, /data-config-field="llmRerank"/, 'UI must expose LLM rerank toggle');
    assert.match(panelSrc, /data-config-field="llmRerankMinScore"/, 'UI must expose LLM rerank threshold');
    assert.match(panelSrc, /精排\$\{b\.llmScore\}/, 'Logs UI must render llmScore chip');
    assert.match(panelSrc, /RRF\$\{b\.rrf\}/, 'Logs UI must render RRF chip');

    assert.throws(() => parseRerankScoresResponse('not json', ['a']), /JSON|提取/);
}

// =========================================================================
// 11. Codex 15 项全量审查修复专项回归测试
// =========================================================================
{
    const parsePromptOpaqueRows = (prompt) => {
        const rows = [];
        for (const line of String(prompt || '').split('\n')) {
            const m = line.match(/^- id=([^\s]+)\s+\([^)]*\):\s*(.*)$/);
            if (m) rows.push({ id: m[1], text: m[2] });
        }
        return rows;
    };

    // #3: 短实质问句（「钱呢？」/同场唯一消歧「大叔呢？」/跨语种强向量「Where is the money?」）绝不误判为闲聊
    {
        // 3a & 3b: 纯词法图（可见事实 > 6 条）
        const gLex = new LongTermEpistemicGraph();
        gLex.registerNpc('小李');
        gLex.registerNpc('老王', '老王', [], ['大叔']);
        gLex.registerNpc('老张', '老张', [], ['大叔']);
        for (let i = 0; i < 8; i++) {
            await gLex.ingestEvent({
                event: { id: `ev_c3_bg_${i}`, messageId: i, participants: ['小李'] },
                facts: [{ id: `f_c3_bg_${i}`, content: `小李在码头清点第${i}批木箱。`, entities: ['小李', '码头'] }],
                epistemicGrants: [{ npcId: '小李', factId: `f_c3_bg_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
            }, { skipEmbedding: true });
        }
        await gLex.ingestEvent({
            event: { id: 'ev_c3_money', messageId: 10, participants: ['小李'] },
            facts: [{ id: 'f_c3_money', content: '小李把钱藏进了柜子底层。', entities: ['小李', '柜子'], keywords: ['钱'] }],
            epistemicGrants: [{ npcId: '小李', factId: 'f_c3_money', sourceType: 'ACTOR', learnedAtMsg: 10 }]
        }, { skipEmbedding: true });
        await gLex.ingestEvent({
            event: { id: 'ev_c3_uncle', messageId: 11, participants: ['小李', '老王'] },
            facts: [{ id: 'f_c3_uncle', content: '老王昨晚在旧灯塔门口值夜班。', entities: ['老王', '旧灯塔'] }],
            epistemicGrants: [{ npcId: '小李', factId: 'f_c3_uncle', sourceType: 'WITNESS', learnedAtMsg: 11 }]
        }, { skipEmbedding: true });

        const rMoneyZh = await gLex.retrieveContextForNpc({ npcId: '小李', queryText: '钱呢？', currentMsgId: 20, topK: 5 });
        assert.equal(rMoneyZh.activeFacts[0]?.factId, 'f_c3_money', 'Codex #3: 「钱呢？」 must recall exact single-char match as Top-1');

        const rUncle = await gLex.retrieveContextForNpc({
            npcId: '小李', queryText: '大叔呢？', currentMsgId: 20, topK: 5,
            queryContext: { presentNpcs: ['小李', '老王'] }
        });
        assert.equal(rUncle.activeFacts[0]?.factId, 'f_c3_uncle', 'Codex #3: 「大叔呢？」 with unique in-room alias must recall 老王 fact as Top-1');

        // 3c: 向量图（可见事实 > 6 条）下跨语种强向量「Where is the money?」（余弦 1.0，零字面重合）
        const vecEmbedder = {
            spaceId: 'codex-test-vec',
            async embedText(txt) {
                const s = String(txt || '').toLowerCase();
                if (s.includes('money') || s.includes('现金')) return [1, 0, 0, 0];
                return [0, 1, 0, 0];
            },
            cosineSimilarity(a, b) {
                let dot = 0, na = 0, nb = 0;
                for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
                return na && nb ? dot / Math.sqrt(na * nb) : 0;
            }
        };
        const gVec = new LongTermEpistemicGraph(vecEmbedder);
        gVec.registerNpc('小李');
        for (let i = 0; i < 8; i++) {
            await gVec.ingestEvent({
                event: { id: `ev_c3v_bg_${i}`, messageId: i, participants: ['小李'] },
                facts: [{ id: `f_c3v_bg_${i}`, content: `小李在码头清点第${i}批木箱。`, entities: ['小李', '码头'] }],
                epistemicGrants: [{ npcId: '小李', factId: `f_c3v_bg_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
            });
        }
        await gVec.ingestEvent({
            event: { id: 'ev_c3v_money', messageId: 10, participants: ['小李'] },
            facts: [{ id: 'f_c3v_money', content: '小李把现金袋藏进了柜子底层。', entities: ['小李', '柜子'], keywords: ['现金'] }],
            epistemicGrants: [{ npcId: '小李', factId: 'f_c3v_money', sourceType: 'ACTOR', learnedAtMsg: 10 }]
        });
        const rMoneyEn = await gVec.retrieveContextForNpc({ npcId: '小李', queryText: 'Where is the money?', currentMsgId: 20, topK: 5 });
        assert.equal(rMoneyEn.activeFacts[0]?.factId, 'f_c3v_money', 'Codex #3: 「Where is the money?」 with cosine 1.0 must recall cash fact as Top-1');
    }

    // #5 + #6 + #11: 闲聊同样拦截历史记忆 + learnedTrigger 限当前轮 + 闲聊轮禁 hop 邻居绕过 + outEmittedHistorical 统计
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('沈星');
        for (let i = 0; i < 8; i++) {
            await g.ingestEvent({
                event: { id: `ev_c56_bg_${i}`, messageId: i, participants: ['沈星'] },
                facts: [{ id: `f_c56_bg_${i}`, content: `沈星在北街整理第${i}册档案。`, entities: ['沈星', '北街'] }],
                epistemicGrants: [{ npcId: '沈星', factId: `f_c56_bg_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
            }, { skipEmbedding: true });
        }
        // 可覆盖的旧状态链（检验闲聊轮不会注入 historicalFacts）
        await g.ingestEvent({
            event: { id: 'ev_c5_old', messageId: 10, participants: ['沈星'] },
            facts: [{ id: 'f_c5_old', content: '铁盒原本放在书桌抽屉里。', entities: ['铁盒', '书桌'] }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_c5_old', sourceType: 'ACTOR', learnedAtMsg: 10 }]
        }, { skipEmbedding: true });
        await g.ingestEvent({
            event: { id: 'ev_c5_new', messageId: 12, participants: ['沈星'] },
            facts: [{ id: 'f_c5_new', content: '铁盒已经转移到阁楼暗格。', entities: ['铁盒', '阁楼'], supersedesFactId: 'f_c5_old' }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_c5_new', sourceType: 'ACTOR', learnedAtMsg: 12 }]
        }, { skipEmbedding: true });
        // 带 learnedTrigger「天气」的事实及其共享实体的邻居事实
        await g.ingestEvent({
            event: { id: 'ev_c6_lt', messageId: 14, participants: ['沈星'] },
            facts: [
                { id: 'f_c6_lt', content: '沈星曾在古桥边记录晴雨表。', entities: ['沈星', '古桥'] },
                { id: 'f_c6_hop', content: '古桥下方埋着半枚铜哨。', entities: ['古桥', '铜哨'] }
            ],
            epistemicGrants: [
                { npcId: '沈星', factId: 'f_c6_lt', sourceType: 'ACTOR', learnedAtMsg: 14 },
                { npcId: '沈星', factId: 'f_c6_hop', sourceType: 'ACTOR', learnedAtMsg: 14 }
            ]
        }, { skipEmbedding: true });
        g.knowledgeEdges.get('沈星').get('f_c6_lt').learnedTriggers = ['天气'];

        // 5 & 6a: 上一轮提过「天气」，本轮只说「好的。」 -> 既不豁免 f_c6_lt，也不注入历史旧状态 f_c5_old
        const rPrevLt = await g.retrieveContextForNpc({
            npcId: '沈星',
            queryText: '今天天气有点阴沉。\n好的。',
            currentMsgId: 20,
            topK: 5,
            queryContext: { querySegments: { currentText: '好的。', recentTexts: ['今天天气有点阴沉。'] } }
        });
        assert.equal(rPrevLt.activeFacts.length, 0, 'Codex #6: previous-turn learnedTrigger must NOT exempt pure small-talk current turn');
        assert.equal(rPrevLt.historicalFacts.length, 0, 'Codex #5: small-talk turn must also suppress historicalFacts');
        const emAct = [], emHist = [];
        g.buildEpistemicPrompt({
            npcId: '沈星', activeFacts: rPrevLt.activeFacts, historicalFacts: rPrevLt.historicalFacts,
            outEmittedFacts: emAct, outEmittedHistorical: emHist
        });
        assert.equal(emAct.length + emHist.length, 0, 'Codex #11: emitted active + historical must both be 0 on small talk');

        // 6b: 当前轮直接命中 learnedTrigger「天气」的闲聊句，仅保留豁免事实 f_c6_lt，禁止 hop 邻居 f_c6_hop 借道绕过
        const rCurLt = await g.retrieveContextForNpc({
            npcId: '沈星',
            queryText: '今天天气不错。',
            currentMsgId: 20,
            topK: 5,
            queryContext: { querySegments: { currentText: '今天天气不错。', recentTexts: [] } }
        });
        assert.deepEqual(rCurLt.activeFacts.map(f => f.factId), ['f_c6_lt'], 'Codex #6: current-turn learnedTrigger exemption must NOT drag in non-exempt hop neighbors');
    }

    // #7 + #10 + #13 (reranker) + #14: 不透明 ID 防泄密、严拒畸形分数、系统前缀纳入缓存键、放弃任务禁晚写 LRU
    {
        // #7: 失真传闻带泄密原始 factId，绝不能出现在发给精排模型的提示词里
        let seenPrompt = '';
        const rrOpaque = await rerankCandidatesWithLlm({
            chatId: 'c_opaque', npcId: '林汐', queryText: '灯塔怎么走？',
            candidates: [{ factId: 'lighthouse_password_3764', messageId: 1, effectiveText: '听说海边有座旧灯塔。', score: 0.6 }],
            topK: 3,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.test/v1', model: 'm-op' },
            minScore: 1.5,
            generateSummaryFn: async (_cfg, opts) => {
                seenPrompt = opts.prompt;
                const rows = parsePromptOpaqueRows(opts.prompt);
                return JSON.stringify({ scores: rows.map(r => ({ id: r.id, score: 2.5 })) });
            }
        });
        assert.equal(rrOpaque.ok, true);
        assert.equal(seenPrompt.includes('lighthouse_password_3764'), false, 'Codex #7: raw factId revealing hidden truth must NEVER appear in rerank prompt');
        assert.deepEqual(rrOpaque.items.map(x => x.factId), ['lighthouse_password_3764'], 'Codex #7: opaque ID must remap back to original factId');

        // #10: null / "" / false / true 严禁强转为 0，合法 0 与 "0" 必须保留
        for (const badVal of [null, '', '   ', false, true, {}, []]) {
            assert.throws(
                () => parseRerankScoresResponse(JSON.stringify({ scores: [{ id: 'c1', score: badVal }] }), ['c1']),
                /越界|非法/,
                `Codex #10: malformed score ${JSON.stringify(badVal)} must throw instead of coercing to 0`
            );
        }
        const okZeros = parseRerankScoresResponse(JSON.stringify({ scores: [{ id: 'c1', score: 0 }, { id: 'c2', score: '0' }, { id: 'c3', score: '2.5' }] }), ['c1', 'c2', 'c3']);
        assert.equal(okZeros.get('c1'), 0);
        assert.equal(okZeros.get('c2'), 0);
        assert.equal(okZeros.get('c3'), 2.5);

        // #13 (reranker): 修改 customSystemPrefix 必须触发缓存失效，不能复用旧前缀下的分数
        const prefCache = createDeduplicatedLruCache({ maxEntries: 8 });
        let prefCalls = 0;
        const candsPref = [{ factId: 'fp1', messageId: 1, effectiveText: '沈星收藏着红绳。', score: 0.6 }];
        await rerankCandidatesWithLlm({
            chatId: 'c_pref', npcId: '沈星', queryText: '红绳呢？', candidates: candsPref, topK: 3,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.test/v1', model: 'm-pref', customSystemPrefix: 'PREFIX_A' },
            buildSystemPromptFn: buildBackfillSystemPrompt,
            cache: prefCache,
            generateSummaryFn: async (_cfg, opts) => {
                prefCalls++;
                const rows = parsePromptOpaqueRows(opts.prompt);
                return JSON.stringify({ scores: rows.map(r => ({ id: r.id, score: 2 })) });
            }
        });
        await rerankCandidatesWithLlm({
            chatId: 'c_pref', npcId: '沈星', queryText: '红绳呢？', candidates: candsPref, topK: 3,
            summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.test/v1', model: 'm-pref', customSystemPrefix: 'PREFIX_B' },
            buildSystemPromptFn: buildBackfillSystemPrompt,
            cache: prefCache,
            generateSummaryFn: async (_cfg, opts) => {
                prefCalls++;
                const rows = parsePromptOpaqueRows(opts.prompt);
                return JSON.stringify({ scores: rows.map(r => ({ id: r.id, score: 3 })) });
            }
        });
        assert.equal(prefCalls, 2, 'Codex #13: changing customSystemPrefix must invalidate reranker cache');

        // #14: 等待方全部 abort 后，即使上游忽略取消并晚到 resolve，也绝不能写入 LRU 或覆盖后续重试
        const lateCache = createDeduplicatedLruCache({ maxEntries: 4 });
        let resolveIgnored;
        const ctrlAb = new AbortController();
        const pAbandoned = lateCache.run('k_late', () => new Promise(res => { resolveIgnored = res; }), { signal: ctrlAb.signal });
        ctrlAb.abort();
        await assert.rejects(pAbandoned, (e) => e?.name === 'AbortError');
        resolveIgnored('STALE_LATE_VALUE');
        await new Promise(r => setTimeout(r, 10));
        assert.equal(lateCache.has('k_late'), false, 'Codex #14: abandoned task resolving late must NOT write into LRU cache');
    }

    // #8: 场景筛选与预算必须尊重成功的 LLM 精排分数（3 分概念匹配胜过 2 分字面匹配）
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('沈星');
        g.registerNpc('陆离');
        for (let i = 0; i < 6; i++) {
            await g.ingestEvent({
                event: { id: `ev_c8_bg_${i}`, messageId: i, participants: ['沈星'] },
                facts: [{ id: `f_c8_bg_${i}`, content: `沈星在书房核对第${i}份清单。`, entities: ['沈星', '书房'] }],
                epistemicGrants: [{ npcId: '沈星', factId: `f_c8_bg_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
            }, { skipEmbedding: true });
        }
        await g.ingestEvent({
            event: { id: 'ev_c8_inj', messageId: 10, participants: ['沈星'] },
            facts: [
                { id: 'f_c8_concept', content: '沈星左肩在暗巷中刀流血，靠药箱紧急包扎才止住。', entities: ['沈星', '药箱'] },
                { id: 'f_c8_literal', content: '沈星和陆离路过港口药房时顺口提了句明天换药。', entities: ['沈星', '陆离', '药房'], keywords: ['换药'] }
            ],
            epistemicGrants: [
                { npcId: '沈星', factId: 'f_c8_concept', sourceType: 'ACTOR', learnedAtMsg: 10 },
                { npcId: '沈星', factId: 'f_c8_literal', sourceType: 'ACTOR', learnedAtMsg: 10 }
            ]
        }, { skipEmbedding: true });

        const outDetails = [];
        const outMerged = [];
        const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '陆离'], 20, '今天去药房换药时她伤势还好吗？', {
            topK: 4,
            maxPromptChars: 520,
            presentNpcs: ['沈星', '陆离'],
            focusNpcs: ['沈星'],
            outRecallDetails: outDetails,
            outSceneMerged: outMerged,
            rerankCandidates: async ({ candidates }) => ({
                ok: true,
                items: candidates
                    .filter(c => c.factId === 'f_c8_concept' || c.factId === 'f_c8_literal')
                    .map(c => ({
                        ...c,
                        llmRerankScore: c.factId === 'f_c8_concept' ? 3 : 2,
                        scoreBreakdown: { ...(c.scoreBreakdown || {}), llmScore: c.factId === 'f_c8_concept' ? 3 : 2 }
                    }))
                    .sort((a, b) => b.llmRerankScore - a.llmRerankScore)
            })
        });
        assert.ok(scenePrompt.includes('左肩在暗巷中刀流血'), 'Codex #8: score-3 concept memory approved by LLM reranker must survive scene filter & budget');
        assert.equal(outMerged[0].factId, 'f_c8_concept', 'Codex #8: score-3 rerank winner must outrank score-2 literal match in scene priority');
    }

    // #9: 混合索引（部分事实无向量）下 RRF 绝不能把未嵌入事实的词法回退值计入向量榜
    {
        const mixedEmbedder = {
            spaceId: 'mixed-rrf-space',
            async embedText(txt) {
                if (String(txt).includes('青铜钥匙')) return [1, 0, 0, 0];
                return [0, 1, 0, 0];
            },
            cosineSimilarity(a, b) {
                let d = 0, na = 0, nb = 0;
                for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
                return na && nb ? d / Math.sqrt(na * nb) : 0;
            }
        };
        const g = new LongTermEpistemicGraph(mixedEmbedder);
        g.registerNpc('沈星');
        // 事实 1：有真实向量（余弦 1.0），无字面重合
        await g.ingestEvent({
            event: { id: 'ev_c9_vec', messageId: 1, participants: ['沈星'] },
            facts: [{ id: 'f_c9_vec', content: '沈星在钟楼顶层藏着一枚金属密钥。', entities: ['沈星', '钟楼'] }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_c9_vec', sourceType: 'ACTOR', learnedAtMsg: 1 }]
        }, { skipEmbedding: true });
        g.facts.get('f_c9_vec').embedding = [1, 0, 0, 0];
        g.facts.get('f_c9_vec').embeddingSpace = 'mixed-rrf-space';
        // 事实 2：无向量（embedding = null），有字面重合
        await g.ingestEvent({
            event: { id: 'ev_c9_unemb', messageId: 2, participants: ['沈星'] },
            facts: [{ id: 'f_c9_unemb', content: '沈星随口提起青铜钥匙的传闻。', entities: ['沈星', '青铜钥匙'] }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_c9_unemb', sourceType: 'ACTOR', learnedAtMsg: 2 }]
        }, { skipEmbedding: true });

        const rMixed = await g.retrieveContextForNpc({
            npcId: '沈星', queryText: '青铜钥匙在哪里？', currentMsgId: 10, topK: 5,
            recallOptions: { rrfFusion: true }
        });
        const unemb = rMixed.activeFacts.find(f => f.factId === 'f_c9_unemb');
        const vecOnly = rMixed.activeFacts.find(f => f.factId === 'f_c9_vec');
        assert.ok(unemb && vecOnly);
        assert.ok(unemb.scoreBreakdown.rrf <= 0.51, `Codex #9: unembedded fact must only rank in lexical channel (rrf<=0.5), got ${unemb.scoreBreakdown.rrf}`);
        assert.equal(unemb.scoreBreakdown.rrf, vecOnly.scoreBreakdown.rrf, 'Codex #9: single-channel lexical #1 and single-channel vector #1 should receive symmetric RRF 0.5');
    }

    // #15: mergeNpcs(keepSourceAsAlias: false) 必须同步迁移 focalEntities & secondaryEntities 且导出重导不复活旧名
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('旧代号');
        g.registerNpc('沈星');
        await g.ingestEvent({
            event: { id: 'ev_c15', messageId: 1, participants: ['旧代号'] },
            facts: [{
                id: 'f_c15',
                content: '旧代号在暗室交出了密信。',
                entities: ['旧代号[主]', '暗室[次]']
            }],
            epistemicGrants: [{ npcId: '旧代号', factId: 'f_c15', sourceType: 'ACTOR', learnedAtMsg: 1 }]
        }, { skipEmbedding: true });
        g.mergeNpcs('旧代号', '沈星', { keepSourceAsAlias: false });
        const fMerged = g.facts.get('f_c15');
        assert.deepEqual(fMerged.focalEntities, ['沈星'], 'Codex #15: mergeNpcs must migrate focalEntities');
        assert.equal(fMerged.entities.includes('旧代号'), false);
        const exported = exportGraphJson(g);
        const restored = new LongTermEpistemicGraph();
        await importGraphJson(exported, restored);
        const fRestored = restored.facts.get('f_c15');
        assert.equal(fRestored.entities.includes('旧代号'), false, 'Codex #15: export/import after merge must NOT resurrect removed source name');
        assert.deepEqual(fRestored.focalEntities, ['沈星']);
    }

    // #1 + #2 + #4 + #13 (judge): 跨聊天取消精排防外泄、单角色演练场不崩溃、坏裁判 JSON 不缓存、裁判改系统前缀清缓存
    {
        let sourceIdx = runtimeSource()
            .replace(/^import[\s\S]*?;\r?\n/gm, '')
            .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

        const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        const handlers = new Map();
        const prompts = new Map();
        const rerankRequests = [];
        const pendingRerankReleases = [];
        const judgeCalls = [];
        let judgeMode = 'malformed';
        let actions = null;
        let ready;

        const chatA = {
            chatId: 'chat-A',
            name2: '场景卡',
            characters: [{ name: '场景卡' }],
            chatMetadata: {},
            chat: [{ is_user: true, name: 'User', mes: '灯塔秘密计划怎么推进？' }]
        };
        const chatB = {
            chatId: 'chat-B',
            name2: '场景卡',
            characters: [{ name: '场景卡' }],
            chatMetadata: {},
            chat: [{ is_user: true, name: 'User', mes: '无关新聊天' }]
        };
        let activeCtx = chatA;
        const graphStore = new Map();

        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                speakerMode: 'scene',
                recentWindowSize: 16,
                topK: 5,
                maskAbsentHistory: false,
                autoHideCoveredFloors: false,
                llmRerank: true,
                llmRerankMinScore: 1.5,
                realtimeBuildMode: 'inline',
                summaryApi: { mode: 'openai-compatible', baseUrl: 'https://mock.test/v1', model: 'm-codex', savedApiKey: 'sk-c', customSystemPrefix: 'SYS_V1' },
                analysisApi: { mode: 'inherit', customSystemPrefix: 'SYS_V1' }
            }
        };
        const sb = {
            ...backfill, ...ghostHide, ...backendSync, ...transamBridge, ...memoryLogs, ...recallJudge,
            createDeduplicatedLruCache, rerankCandidatesWithLlm, stableDigestHex,
            detectTransAmKernel, buildBackfillSystemPrompt,
            generateSummary: async (_cfg, opts) => {
                if (opts.prompt.includes('[STAGE:')) {
                    rerankRequests.push({ prompt: opts.prompt, signal: opts.signal });
                    return await new Promise((resolve, reject) => {
                        opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
                        pendingRerankReleases.push(() => {
                            const rows = parsePromptOpaqueRows(opts.prompt);
                            resolve(JSON.stringify({ scores: rows.map(r => ({ id: r.id, score: 3 })) }));
                        });
                    });
                }
                judgeCalls.push({ systemPrompt: opts.systemPrompt, prompt: opts.prompt });
                if (judgeMode === 'malformed') return '{broken json without end';
                return JSON.stringify({
                    overallScore: 4, verdict: 'good',
                    dimensions: { relevance: 4, completeness: 4, conciseness: 4, boundary: 4 },
                    diagnosis: '正常评分。', suggestion: '保持。', itemVerdicts: [], missedCandidates: []
                });
            },
            normalizeProviderConfig: (_k, c) => c,
            testProviderConnection: async () => ({ ok: true }),
            fetchProviderModels: async () => ({ models: [] }),
            getSessionApiKey: () => null, setSessionApiKey: () => {}, clearSessionApiKey: () => {},
            sameVaultBinding: () => true, validVault: () => false,
            encryptSecret: async () => null, decryptSecret: async () => '',
            mountMemoryWand: (a) => { actions = a; return true; },
            refreshMemoryPanel: () => {}, openMemoryCenter: () => true, toggleMemoryCenter: () => true, isMemoryCenterOpen: () => false,
            performance: { now: () => Date.now() },
            console, URL, Map, Set, WeakMap, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController, structuredClone, Uint8Array,
            toastr: undefined,
            jQuery: (arg) => {
                if (typeof arg === 'function') { ready = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
            },
            extension_settings: settings,
            eventSource: { on: (e, h) => handlers.set(e, h), removeListener: () => {} },
            event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', GENERATION_ENDED: 'generation_ended', GENERATION_STOPPED: 'generation_stopped' },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: (k, v) => prompts.set(k, v),
            getRequestHeaders: () => ({}),
            saveSettings: async () => {}, saveSettingsDebounced: () => {},
            getContext: () => activeCtx,
            GraphStorage: class {
                async loadGraph(cid) { return graphStore.get(cid) || null; }
                async saveGraph(cid, data) { graphStore.set(cid, data); }
                async saveGraphWithUid(cid, data) { graphStore.set(cid, data); }
                async deleteGraph(cid) { graphStore.delete(cid); }
            },
            EmbeddingService: class { constructor() { this.enabled = false; this.spaceId = ''; } async embedText() { return null; } },
            LongTermEpistemicGraph: class { constructor() { return g; } },
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
            window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0, clearTimeout: () => {}, globalThis: null
        };
        sb.globalThis = sb;
        Object.assign(sb, runtimeModules);
        vm.runInNewContext(sourceIdx, sb, { filename: 'index.js' });
        await ready;

        // 预备 Chat B 图谱（含机密记忆）
        const gB = new LongTermEpistemicGraph();
        gB.registerNpc('甲');
        gB.registerNpc('乙');
        await gB.ingestEvent({
            event: { id: 'ev_b1', messageId: 0, participants: ['甲', '乙'] },
            facts: [
                { id: 'f_b1', content: 'ChatB绝密银行密码998877，绝不可外泄给ChatA。', entities: ['乙', '灯塔'] },
                { id: 'f_b2', content: 'ChatB另一条私有计划细节。', entities: ['乙', '灯塔'] }
            ],
            epistemicGrants: [
                { npcId: '乙', factId: 'f_b1', sourceType: 'ACTOR', learnedAtMsg: 0 },
                { npcId: '乙', factId: 'f_b2', sourceType: 'ACTOR', learnedAtMsg: 0 }
            ]
        }, { skipEmbedding: true });
        graphStore.set('chat-B', gB.serialize({ includeEmbeddings: false }));

        // 填充当前 Chat A 图谱（含甲、乙两角色）
        g.registerNpc('甲');
        g.registerNpc('乙');
        await g.ingestEvent({
            event: { id: 'ev_a1', messageId: 0, participants: ['甲', '乙'] },
            facts: [
                { id: 'f_a1', content: '甲在灯塔核对了秘密计划。', entities: ['甲', '灯塔'] },
                { id: 'f_a2', content: '甲在灯塔记录了天气。', entities: ['甲', '灯塔'] },
                { id: 'f_a3', content: '乙在灯塔确认了计划路线。', entities: ['乙', '灯塔'] },
                { id: 'f_a4', content: '乙在灯塔收拾了行囊。', entities: ['乙', '灯塔'] }
            ],
            epistemicGrants: [
                { npcId: '甲', factId: 'f_a1', sourceType: 'ACTOR', learnedAtMsg: 0 },
                { npcId: '甲', factId: 'f_a2', sourceType: 'ACTOR', learnedAtMsg: 0 },
                { npcId: '乙', factId: 'f_a3', sourceType: 'ACTOR', learnedAtMsg: 0 },
                { npcId: '乙', factId: 'f_a4', sourceType: 'ACTOR', learnedAtMsg: 0 }
            ]
        }, { skipEmbedding: true });

        // #2: 单角色演练场必须正常执行，绝不能抛 ReferenceError: querySegments is not defined
        const pgRes = await actions.runRecallPlayground({ isSceneMode: false, speaker: '甲', queryText: '灯塔秘密计划' });
        assert.equal(pgRes.ok, true, 'Codex #2: single-character runRecallPlayground must succeed');
        assert.equal(pgRes.speaker, '甲');
        assert.ok(pgRes.prompt.includes('灯塔核对了秘密计划'));

        // #1: 在精排等待期间触发 CHAT_CHANGED 切到 chat-B，必须中止在途精排且绝不把 chat-B 的记忆连同 chat-A 的查询发给 API
        const pIntercept = sb.epistemicGraphInterceptor(chatA.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        while (rerankRequests.length === 0) await new Promise(r => setTimeout(r, 5));
        activeCtx = chatB;
        await handlers.get('chat_changed')();
        while (pendingRerankReleases.length) pendingRerankReleases.shift()();
        await pIntercept;
        assert.ok(rerankRequests.every(r => r.signal?.aborted === true), 'Codex #1: all pending rerank signals must be aborted on chat switch');
        assert.equal(rerankRequests.some(r => r.prompt.includes('ChatB绝密银行密码998877')), false, 'Codex #1: Chat B private memories must NEVER be sent with Chat A query');
        assert.equal(prompts.get('epistemic_graph_rag') || '', '', 'Codex #1: aborted chat-A rerank must NOT write prompt into chat-B');

        // #4 + #13 (judge): 裁判返回坏 JSON 不得缓存，重试可恢复；修改 customSystemPrefix 后必须重新请求而非命中旧缓存
        settings['st-epistemic-graph-rag'].llmRerank = false;
        await sb.epistemicGraphInterceptor(chatB.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        const logB = actions.getLogs().entries.find(e => e.kind === 'recall');
        assert.ok(logB);

        // 第一次畸形 JSON -> 失败且不写缓存
        await assert.rejects(() => actions.judgeRecallLog(logB.id), /JSON|提取/);
        assert.equal(judgeCalls.length, 1);
        // 第二次恢复合法 JSON -> 因上次未缓存，必须重新调用 API 并成功
        judgeMode = 'valid';
        const jOk = await actions.judgeRecallLog(logB.id);
        assert.equal(jOk.aiEval.status, 'done', 'Codex #4: retry after malformed judge JSON must hit provider fresh instead of cached invalid payload');
        assert.equal(judgeCalls.length, 2);

        // #13 (judge): 同内容未评分日志在前缀不变时命中裁判缓存；修改 customSystemPrefix 后必须失效并重新请求
        await sb.epistemicGraphInterceptor(chatB.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        const logB2 = actions.getLogs().entries.find(e => e.kind === 'recall' && e.id !== logB.id);
        assert.ok(logB2 && !logB2.aiEval);
        await actions.judgeRecallLog(logB2.id);
        assert.equal(judgeCalls.length, 2, 'Judge cache hit when systemPrompt unchanged on identical unrated recall log');

        settings['st-epistemic-graph-rag'].analysisApi.customSystemPrefix = 'SYS_V2_CHANGED';
        await sb.epistemicGraphInterceptor(chatB.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        const logB3 = actions.getLogs().entries.find(e => e.kind === 'recall' && e.id !== logB.id && e.id !== logB2.id);
        assert.ok(logB3 && !logB3.aiEval);
        await actions.judgeRecallLog(logB3.id);
        assert.equal(judgeCalls.length, 3, 'Codex #13: changing customSystemPrefix must invalidate judge cache');
        assert.ok(judgeCalls[2].systemPrompt.includes('SYS_V2_CHANGED'));
    }

    // #12: 设置页文案必须如实披露按每个在场角色及超 24 条两阶段请求开销
    const panelSrc2 = fs.readFileSync(new URL('memory_panel.js', projectRoot), 'utf8');
    assert.ok(panelSrc2.includes('每个在场角色') && panelSrc2.includes('24'), 'Codex #12: settings label must disclose per-NPC and two-stage request costs');
}

console.log('[PASS] verify_shujuku_inspired_recall: P0 (#1-#4), P1 (#5-#9), P2 (#10-#12) & all 15 Codex review fixes passed');
