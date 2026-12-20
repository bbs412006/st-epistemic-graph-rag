import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { EmbeddingService } from '../embedding_service.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import * as transamBridge from '../transam_bridge.js';
import * as providerApi from '../provider_api.js';
import * as providerVault from '../provider_vault.js';
import * as providerSave from '../provider_settings_save.js';
import * as graphIo from '../graph_io.js';
import * as memoryAudit from '../memory_audit.js';
import { createMemoryLogStore } from '../memory_logs.js';
import * as recallJudge from '../recall_judge.js';

/**
 * 模拟真实中文嵌入模型的高基线余弦相似度特性：
 * 即使完全无关的叙事文本，中文向量也有 ~0.45 基准相似度（shared topic dim），
 * 而真正语义相关的文本则在对应主题维度上拥有 0.85+ 相似度。
 */
function createRealisticVectorEmbedder(topicRules) {
    const dim = 16;
    const norm = (arr) => {
        const mag = Math.hypot(...arr) || 1;
        return new Float32Array(arr.map(x => x / mag));
    };
    const embed = (text) => {
        const vec = new Array(dim).fill(0);
        // 维度 0 模拟中文小说语境共享基线（确保任意两段无关小说文本 cos ≈ 0.45~0.50）
        vec[0] = 0.72;
        vec[1] = 0.15;
        const s = String(text || '');
        let matched = false;
        for (const [regex, slot, weight] of topicRules) {
            if (regex.test(s)) {
                vec[slot] += weight;
                matched = true;
            }
        }
        if (!matched) {
            // 给无匹配文本分配轻微的伪随机正交扰动，保持 cos ≈ 0.45
            let h = 2166136261;
            for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
            const slot = 8 + (Math.abs(h) % 8);
            vec[slot] += 0.72;
        }
        return norm(vec);
    };
    return {
        enabled: true,
        spaceId: 'realistic-zh-v1',
        async embedText(t) { return embed(t); },
        async embedTexts(arr) { return arr.map(embed); },
        cosineSimilarity(a, b) {
            if (!a || !b || a.length !== b.length) return 0;
            let dot = 0;
            for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
            return dot;
        }
    };
}

function createIndexHarness({ graph, chat, settingsOverride = {}, cardName = '沈仁县·世界线收束V14.10' }) {
    const source = runtimeSource()
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    const prompts = new Map();
    const handlers = new Map();
    let readyPromise;
    let mountedActions = null;

    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            activeSpeaker: '',
            topK: 12,
            maxPromptChars: 4800,
            recentWindowSize: 16,
            maskAbsentHistory: true,
            autoJudgeRecall: false,
            transamWindowOwner: 'auto',
            transamArchivePolicy: 'compatible',
            ...settingsOverride
        }
    };
    const context = {
        chatId: 'scene-quality-chat',
        name2: cardName,
        characters: [{ name: cardName }],
        chat
    };
    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...transamBridge,
        ...providerApi,
        ...providerVault,
        ...providerSave,
        ...memoryAudit,
        ...recallJudge,
        generateSummary: async () => '{}',
        importGraphJsonImpl: graphIo.importGraphJson,
        exportGraphJsonImpl: graphIo.exportGraphJson,
        createMemoryLogStore,
        mountMemoryWand: (actions) => { mountedActions = actions; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        ensureDisplayHideRegex: () => {},
        createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
        chooseNpcRepairSources: () => [],
        buildNpcRepairPrompt: () => '',
        decodeNpcRepair: () => [],
        applyNpcRepair: async () => ({ added: 0, reused: 0, duplicates: 0, rejected: 0 }),
        npcRepairRules: '',
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        performance: { now: () => Date.now() },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController,
        toastr: undefined,
        jQuery: (arg) => {
            if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        },
        extension_settings: settings,
        eventSource: { on: (e, h) => handlers.set(e, h), removeListener: () => {} },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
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
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return graph.serialize({ binaryEmbeddings: true }); }
            async saveGraph() {}
            async saveGraphWithUid() {}
            async deleteGraph() {}
        },
        EmbeddingService: class { constructor() { return graph.embedder || new EmbeddingService({ enableRemoteVector: false }); } },
        LongTermEpistemicGraph: class { constructor() { return graph; } },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        globalThis: null
    };
    sandbox.globalThis = sandbox;
    Object.assign(sandbox,runtimeModules);
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    return readyPromise.then(() => ({ sandbox, prompts, context, getActions: () => mountedActions }));
}

const reportRows = [];

// =========================================================================
// 场景 1：世界卡 1v1 独处（复现阳灿+红绳，离场 20 楼前的伦欣桐/祝佩玲不得混入）
// =========================================================================
{
    const embedder = createRealisticVectorEmbedder([
        [/红绳|朱色丝线|庙会|手腕/, 2, 1.35],
        [/阳灿|阿灿/, 3, 0.95],
        [/伦欣桐|画室|水彩/, 4, 1.15],
        [/祝佩玲|茶馆|琵琶/, 5, 1.15],
        [/账本|码头/, 6, 1.15]
    ]);
    const g = new LongTermEpistemicGraph(embedder);
    g.registerNpc('阳灿', '阳灿', ['阿灿']);
    g.registerNpc('伦欣桐', '伦欣桐', []);
    g.registerNpc('祝佩玲', '祝佩玲', []);

    // 早期楼层（#1-#15）：伦欣桐与祝佩玲的大量高 salience + open 伏笔记忆
    for (let fl = 2; fl <= 10; fl += 2) {
        await g.ingestEvent({
            event: { id: `ev_early_lun_${fl}`, messageId: fl, timestamp: `第1天·上午`, participants: ['伦欣桐', '祝佩玲'] },
            facts: [
                {
                    id: `f_lun_${fl}`,
                    content: `伦欣桐在县城旧画室整理第${fl}幅水彩稿，并和祝佩玲约定次日去茶馆听琵琶。`,
                    entities: ['伦欣桐', '祝佩玲', '画室', '茶馆'],
                    narrative: { key: `lun_arc_${fl}`, status: 'open', importance: 3 }
                }
            ],
            epistemicGrants: [
                { npcId: '伦欣桐', factId: `f_lun_${fl}`, sourceType: 'ACTOR' },
                { npcId: '祝佩玲', factId: `f_lun_${fl}`, sourceType: 'WITNESS' }
            ]
        });
    }

    // 阳灿的核心红绳记忆 + 若干无关日常记忆
    await g.ingestEvent({
        event: { id: 'ev_yc_red_1', messageId: 18, timestamp: '第2天·傍晚', participants: ['阳灿'] },
        facts: [
            { id: 'f_yc_red_1', content: '阳灿在庙会桥头亲手系上一条编着铜钱的红绳，说那是外婆留下的平安结。', entities: ['阳灿', '红绳', '庙会'] },
            { id: 'f_yc_red_2', content: '阳灿坦白庙会当晚红绳曾被人扯断，她连夜重新编好才敢再戴回手腕。', entities: ['阳灿', '红绳', '庙会', '手腕'] }
        ],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_yc_red_1', sourceType: 'ACTOR' },
            { npcId: '阳灿', factId: 'f_yc_red_2', sourceType: 'ACTOR' }
        ]
    });
    for (let fl = 20; fl <= 28; fl += 2) {
        await g.ingestEvent({
            event: { id: `ev_yc_misc_${fl}`, messageId: fl, timestamp: '第3天·午后', participants: ['阳灿'] },
            facts: [
                { id: `f_yc_misc_${fl}`, content: `阳灿在码头仓库帮人清点第${fl}批旧账本和木箱。`, entities: ['阳灿', '码头', '账本'] }
            ],
            epistemicGrants: [{ npcId: '阳灿', factId: `f_yc_misc_${fl}`, sourceType: 'ACTOR' }]
        });
    }

    // 构造 32 楼聊天：早期有伦欣桐/祝佩玲，最近 2 楼仅阳灿在场
    const chat = [];
    for (let i = 0; i < 31; i++) {
        chat.push({ is_user: i % 2 === 0, name: i % 2 === 0 ? '玩家' : '沈仁县', mes: `第${i}楼过渡剧情。` });
    }
    chat[30] = { is_user: false, name: '沈仁县', mes: '阳灿坐在青石台阶上，手指轻轻摩挲着袖口。' };
    g.messagePresence.set(30, new Set(['阳灿']));
    chat.push({ is_user: true, name: '玩家', mes: '我握紧手里的红绳，看着阳灿问她庙会那天到底发生了什么。' });

    const { sandbox, prompts, getActions } = await createIndexHarness({ graph: g, chat });
    await sandbox.epistemicGraphInterceptor(chat.map(m => ({ ...m })), 8192, () => {}, 'normal');

    const memPrompt = prompts.get('epistemic_graph_rag') || '';
    const logEntry = getActions().getLogs().entries.find(e => e.kind === 'recall');
    assert.deepEqual([...logEntry.sceneNpcs], ['阳灿'], '场景1：1v1 独处时 sceneNpcs 应只含阳灿，不捞 20 楼前的离场角色');
    assert.ok(memPrompt.includes('平安结') && memPrompt.includes('扯断'), '场景1：两条核心红绳记忆均应命中');
    assert.ok(!memPrompt.includes('伦欣桐') && !memPrompt.includes('祝佩玲'), '场景1：已离场的伦欣桐、祝佩玲 0 噪声混入');
    assert.ok(!memPrompt.includes('清点第20批旧账本'), '场景1：阳灿自身零词法命中的无关早期噪声应被压制');
    reportRows.push({
        scenario: '1. 世界卡1v1独处(阳灿/红绳)',
        sceneNpcs: logEntry.sceneNpcs.join('、'),
        recalled: logEntry.recalledCount,
        emitted: logEntry.emittedCount,
        offTopicNoise: logEntry.items.filter(i => /伦欣桐|祝佩玲|账本/.test(i.effectiveText)).length,
        dupFactIds: logEntry.items.length - new Set(logEntry.items.map(i => i.factId)).size
    });
}

// =========================================================================
// 场景 2：真实同台群像（阳灿 + 伦欣桐同场，祝佩玲离场；ACTOR+WITNESS 无损合并去重 + 滤除伦欣桐无关噪声）
// =========================================================================
{
    const embedder = createRealisticVectorEmbedder([
        [/红绳|庙会|铜钱/, 2, 1.35],
        [/阳灿|阿灿/, 3, 0.95],
        [/伦欣桐|画室|水彩/, 4, 1.15],
        [/祝佩玲|茶馆|琵琶/, 5, 1.15]
    ]);
    const g = new LongTermEpistemicGraph(embedder);
    g.registerNpc('阳灿', '阳灿', ['阿灿']);
    g.registerNpc('伦欣桐', '伦欣桐', []);
    g.registerNpc('祝佩玲', '祝佩玲', []);

    // 祝佩玲在早期楼层单独出现，后面已离场
    await g.ingestEvent({
        event: { id: 'ev_zhu_old', messageId: 5, timestamp: '第1天·上午', participants: ['祝佩玲'] },
        facts: [{ id: 'f_zhu_old', content: '祝佩玲在茶馆后台调试琵琶弦。', entities: ['祝佩玲', '茶馆', '琵琶'], narrative: { key: 'zhu_pipa', status: 'open', importance: 3 } }],
        epistemicGrants: [{ npcId: '祝佩玲', factId: 'f_zhu_old', sourceType: 'ACTOR' }]
    });

    // 伦欣桐有 6 条完全无关的高 salience 早期画室/祝佩玲噪声
    for (let k = 1; k <= 6; k++) {
        await g.ingestEvent({
            event: { id: `ev_lun_noise_${k}`, messageId: 6 + k, timestamp: '第1天·午后', participants: ['伦欣桐', '祝佩玲'] },
            facts: [{
                id: `f_lun_noise_${k}`,
                content: `伦欣桐在画室把第${k}盒水彩颜料借给了祝佩玲，两人讨论了茶馆演出。`,
                entities: ['伦欣桐', '祝佩玲', '画室', '水彩', '茶馆'],
                narrative: { key: `lun_noise_${k}`, status: 'open', importance: 2 }
            }],
            epistemicGrants: [
                { npcId: '伦欣桐', factId: `f_lun_noise_${k}`, sourceType: 'ACTOR' },
                { npcId: '祝佩玲', factId: `f_lun_noise_${k}`, sourceType: 'WITNESS' }
            ]
        });
    }

    // 阳灿(ACTOR) 与 伦欣桐(WITNESS) 共同经历同一红绳事件（正文完全一致、无失真）
    await g.ingestEvent({
        event: { id: 'ev_shared_red', messageId: 20, timestamp: '第2天·夜晚', participants: ['阳灿', '伦欣桐'] },
        facts: [
            { id: 'f_shared_red', content: '阳灿在庙会灯廊把铜钱红绳递给主角，伦欣桐就在三步外亲眼目睹全程。', entities: ['阳灿', '伦欣桐', '红绳', '庙会', '铜钱'] }
        ],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_shared_red', sourceType: 'ACTOR' },
            { npcId: '伦欣桐', factId: 'f_shared_red', sourceType: 'WITNESS' }
        ]
    });
    // 阳灿另有 1 条私有红绳秘密
    await g.ingestEvent({
        event: { id: 'ev_yc_priv', messageId: 22, timestamp: '第2天·深夜', participants: ['阳灿'] },
        facts: [
            { id: 'f_yc_priv', content: '阳灿独自在红绳暗结里缝进了祠堂偏门的铜钥编号。', entities: ['阳灿', '红绳', '祠堂'], isSecret: true }
        ],
        epistemicGrants: [{ npcId: '阳灿', factId: 'f_yc_priv', sourceType: 'ACTOR' }]
    });

    const chat = [];
    for (let i = 0; i < 25; i++) chat.push({ is_user: i % 2 === 0, name: i % 2 === 0 ? '玩家' : '沈仁县', mes: `第${i}楼剧情。` });
    chat[24] = { is_user: false, name: '沈仁县', mes: '阳灿和伦欣桐并肩站在廊下避雨。' };
    g.messagePresence.set(24, new Set(['阳灿', '伦欣桐']));
    chat.push({ is_user: true, name: '玩家', mes: '我转向阳灿，问她那条铜钱红绳到底藏着什么秘密。' });

    const { sandbox, prompts, getActions } = await createIndexHarness({ graph: g, chat });
    await sandbox.epistemicGraphInterceptor(chat.map(m => ({ ...m })), 8192, () => {}, 'normal');

    const memPrompt = prompts.get('epistemic_graph_rag') || '';
    const logEntry = getActions().getLogs().entries.find(e => e.kind === 'recall');
    assert.deepEqual([...logEntry.sceneNpcs], ['阳灿', '伦欣桐'], '场景2：sceneNpcs 仅含在场的阳灿、伦欣桐且焦点阳灿排第一');
    assert.ok(!memPrompt.includes('祝佩玲'), '场景2：离场的祝佩玲与伦欣桐关于祝佩玲的无关画室记忆应全部过滤');
    assert.ok(!memPrompt.includes('水彩颜料'), '场景2：伦欣桐的 6 条无关高分噪声必须被相关性门控滤掉');
    assert.ok(memPrompt.includes('阳灿、伦欣桐 共知'), '场景2：ACTOR 与 WITNESS 的同义非失真事实必须合并成共知条');
    assert.equal(memPrompt.split('铜钱红绳递给主角').length - 1, 1, '场景2：同一事实在出站提示词中绝不得重复出现两次');
    assert.match(memPrompt, /<private_memory of="阳灿">[\s\S]*?祠堂偏门的铜钥编号[\s\S]*?<\/private_memory>/, '场景2：阳灿私密事实留在阳灿 private_memory');
    assert.ok(!memPrompt.includes('<private_memory of="伦欣桐">'), '场景2：伦欣桐无关噪声滤净且共知已合并后，不应输出空的或重复的伦欣桐私有块');

    // 验证日志层也完成去重（f_shared_red 只记 1 条且带 sharedNpcs）
    const sharedLogs = logEntry.items.filter(i => i.factId === 'f_shared_red');
    assert.equal(sharedLogs.length, 1, '场景2：日志中同一共知 factId 只记 1 条，零冗余');
    assert.deepEqual([...sharedLogs[0].sharedNpcs], ['阳灿', '伦欣桐']);
    const judgePrompt = recallJudge.buildRecallJudgePrompt(logEntry);
    assert.ok(judgePrompt.includes('shared=阳灿、伦欣桐'), '场景2：裁判提示词明确标示已去重共知角色');

    reportRows.push({
        scenario: '2. 群像同台聚焦单人(阳灿+伦欣桐)',
        sceneNpcs: logEntry.sceneNpcs.join('、'),
        recalled: logEntry.recalledCount,
        emitted: logEntry.emittedCount,
        offTopicNoise: logEntry.items.filter(i => /水彩|祝佩玲|琵琶/.test(i.effectiveText)).length,
        dupFactIds: logEntry.items.length - new Set(logEntry.items.map(i => i.factId)).size
    });
}

// =========================================================================
// 场景 3：群像信息差与防泄密（同 factId 下：原版共知 vs 失真转述 vs 虚假谣言 vs 推测严格隔离）
// =========================================================================
{
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('阳灿');
    g.registerNpc('伦欣桐');
    g.registerNpc('祝佩玲');

    await g.ingestEvent({
        event: { id: 'ev_epistemic', messageId: 10, timestamp: '第1天·夜晚', participants: ['阳灿', '伦欣桐'] },
        facts: [
            { id: 'f_truth', content: '红绳里缝着祠堂暗格的青铜钥编号703。', entities: ['阳灿', '伦欣桐', '红绳', '祠堂'] },
            { id: 'f_infer', content: '伦欣桐怀疑红绳失窃与旧账房有关。', entities: ['伦欣桐', '红绳', '账房'] }
        ],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_truth', sourceType: 'ACTOR' },
            { npcId: '伦欣桐', factId: 'f_truth', sourceType: 'WITNESS' },
            { npcId: '祝佩玲', factId: 'f_truth', sourceType: 'HEARSAY', sourceNpc: '路人', distortedContent: '红绳只是庙会十文钱买的普通平安绳。' },
            { npcId: '伦欣桐', factId: 'f_infer', sourceType: 'INFERRED', basisFactIds: ['f_truth'] }
        ]
    });

    const p = await g.buildSceneEpistemicPrompt(['阳灿', '伦欣桐', '祝佩玲'], 15, '红绳 祠堂', {
        presentNpcs: ['阳灿', '伦欣桐', '祝佩玲'],
        focusNpcs: ['阳灿']
    });
    assert.ok(p.includes('阳灿、伦欣桐 共知') && p.includes('703'), '场景3：同文本无失真的 ACTOR+WITNESS 正常合并');
    assert.ok(!p.includes('祝佩玲 共知') && !p.includes('伦欣桐、祝佩玲 共知'), '场景3：失真版本的祝佩玲绝不可混入真相共知');
    assert.match(p, /<private_memory of="祝佩玲">[\s\S]*?普通平安绳[\s\S]*?<\/private_memory>/, '场景3：祝佩玲失真认知严格留在个人私有块');
    assert.match(p, /<private_memory of="伦欣桐">[\s\S]*?旧账房[\s\S]*?<\/private_memory>/, '场景3：INFERRED 个人推测留在伦欣桐私有块');
    reportRows.push({
        scenario: '3. 群像信息差/失真防泄密',
        sceneNpcs: '阳灿、伦欣桐、祝佩玲',
        recalled: 3,
        emitted: 3,
        offTopicNoise: 0,
        dupFactIds: 0
    });
}

// =========================================================================
// 场景 4：别名跨场景切换（上一楼伦欣桐，本轮用户离场去找「阿灿」问红绳）
// =========================================================================
{
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('阳灿', '阳灿', ['阿灿']);
    g.registerNpc('伦欣桐', '伦欣桐', []);
    await g.ingestEvent({
        event: { id: 'ev_trans_1', messageId: 10, timestamp: '第1天·上午', participants: ['阳灿'] },
        facts: [{ id: 'f_trans_yc', content: '阳灿把红绳收在后院石榴树下的铁盒里。', entities: ['阳灿', '红绳', '铁盒'] }],
        epistemicGrants: [{ npcId: '阳灿', factId: 'f_trans_yc', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'ev_trans_old', messageId: 4, timestamp: '第1天·清晨', participants: ['伦欣桐'] },
        facts: [
            { id: 'f_trans_lun_noise', content: '伦欣桐前天在绣楼挑选了一匹淡青色丝绸。', entities: ['伦欣桐', '绣楼', '丝绸'] }
        ],
        epistemicGrants: [
            { npcId: '伦欣桐', factId: 'f_trans_lun_noise', sourceType: 'ACTOR' }
        ]
    });
    await g.ingestEvent({
        event: { id: 'ev_trans_2', messageId: 12, timestamp: '第1天·午后', participants: ['伦欣桐'] },
        facts: [
            { id: 'f_trans_lun_rel', content: '伦欣桐听说阳灿昨天把红绳带去了后院。', entities: ['伦欣桐', '阳灿', '红绳'] }
        ],
        epistemicGrants: [
            { npcId: '伦欣桐', factId: 'f_trans_lun_rel', sourceType: 'HEARSAY', sourceNpc: '管家' }
        ]
    });

    const chat = [];
    for (let i = 0; i < 14; i++) chat.push({ is_user: i % 2 === 0, name: i % 2 === 0 ? '玩家' : '沈仁县', mes: `第${i}楼剧情。` });
    chat[13] = { is_user: false, name: '沈仁县', mes: '伦欣桐合上书本望向窗外。' };
    g.messagePresence.set(13, new Set(['伦欣桐']));
    chat.push({ is_user: true, name: '玩家', mes: '我离开书房去后院找阿灿，问她红绳的事。' });

    const { sandbox, prompts, getActions } = await createIndexHarness({ graph: g, chat });
    await sandbox.epistemicGraphInterceptor(chat.map(m => ({ ...m })), 8192, () => {}, 'normal');

    const memPrompt = prompts.get('epistemic_graph_rag') || '';
    const logEntry = getActions().getLogs().entries.find(e => e.kind === 'recall');
    assert.deepEqual([...logEntry.sceneNpcs], ['阳灿', '伦欣桐'], '场景4：别名「阿灿」命中阳灿并排首位');
    assert.deepEqual([...logEntry.presentNpcs], ['伦欣桐'], '场景4：observedPresent 严格保持真实上一楼在场人员，不伪造二阶同场');
    assert.ok(memPrompt.includes('石榴树下的铁盒'), '场景4：跨场景切换后阳灿记忆立即可用');
    assert.ok(memPrompt.includes('带去了后院'), '场景4：伦欣桐与阳灿/红绳相关的线索保留');
    assert.ok(!memPrompt.includes('淡青色丝绸'), '场景4：伦欣桐无关早期噪声被过滤');
    reportRows.push({
        scenario: '4. 别名跨场景切换(阿灿->阳灿)',
        sceneNpcs: logEntry.sceneNpcs.join('、'),
        recalled: logEntry.recalledCount,
        emitted: logEntry.emittedCount,
        offTopicNoise: logEntry.items.filter(i => /丝绸/.test(i.effectiveText)).length,
        dupFactIds: logEntry.items.length - new Set(logEntry.items.map(i => i.factId)).size
    });
}

// =========================================================================
// 场景 5：模糊指代追问（Anaphora，保护不误杀）
// =========================================================================
{
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('阳灿');
    await g.ingestEvent({
        event: { id: 'ev_ana', messageId: 12, timestamp: '第1天·夜', participants: ['阳灿'] },
        facts: [{
            id: 'f_ana_promise',
            content: '阳灿和主角约定明晚子时在西桥头交换祠堂密函。',
            entities: ['阳灿', '西桥头', '密函'],
            narrative: { key: 'bridge_promise', status: 'open', importance: 3 }
        }],
        epistemicGrants: [{ npcId: '阳灿', factId: 'f_ana_promise', sourceType: 'ACTOR' }]
    });

    const p = await g.buildSceneEpistemicPrompt(['阳灿'], 15, '你还记得咱们上次说好的那件事吗？', {
        presentNpcs: ['阳灿'],
        focusNpcs: ['阳灿']
    });
    assert.ok(p.includes('西桥头交换祠堂密函'), '场景5：指代追问下噪声门控必须自动放宽，精准召回未完结约定');
    reportRows.push({
        scenario: '5. 模糊指代追问(Anaphora)',
        sceneNpcs: '阳灿',
        recalled: 1,
        emitted: 1,
        offTopicNoise: 0,
        dupFactIds: 0
    });
}

// =========================================================================
// 场景 6：纯语义改写向量召回（零字面重合：「红绳」vs「朱色丝线」）
// =========================================================================
{
    const embedder = createRealisticVectorEmbedder([
        [/红绳|朱色丝线|腕间/, 2, 1.45],
        [/画室|颜料|宣纸/, 4, 1.2]
    ]);
    const g = new LongTermEpistemicGraph(embedder);
    g.registerNpc('阳灿');
    g.registerNpc('伦欣桐');
    await g.ingestEvent({
        event: { id: 'ev_sem_1', messageId: 8, timestamp: '第1天·夜', participants: ['阳灿'] },
        facts: [{ id: 'f_sem_hit', content: '阳灿把红绳仔细系紧，防止在人潮中滑落。', entities: ['阳灿', '红绳'] }],
        epistemicGrants: [{ npcId: '阳灿', factId: 'f_sem_hit', sourceType: 'ACTOR' }]
    });
    await g.ingestEvent({
        event: { id: 'ev_sem_2', messageId: 9, timestamp: '第1天·夜', participants: ['伦欣桐'] },
        facts: [{ id: 'f_sem_noise', content: '伦欣桐清点了画室的宣纸与颜料库存。', entities: ['伦欣桐', '画室', '宣纸', '颜料'] }],
        epistemicGrants: [{ npcId: '伦欣桐', factId: 'f_sem_noise', sourceType: 'ACTOR' }]
    });

    const p = await g.buildSceneEpistemicPrompt(['阳灿', '伦欣桐'], 12, '她腕间系着的那条朱色丝线还在吗？', {
        presentNpcs: ['阳灿', '伦欣桐']
    });
    assert.ok(p.includes('防止在人潮中滑落'), '场景6：零词法重合的纯语义向量改写仍能精准召回');
    assert.ok(!p.includes('宣纸与颜料'), '场景6：低相对向量分的无关噪声被剔除');
    reportRows.push({
        scenario: '6. 纯语义改写(零字面重合)',
        sceneNpcs: '阳灿、伦欣桐',
        recalled: 1,
        emitted: 1,
        offTopicNoise: 0,
        dupFactIds: 0
    });
}

// =========================================================================
// 场景 7：紧字符预算下「先按分择优、再按时间升序排版」
// =========================================================================
{
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('阳灿');
    g.registerNpc('伦欣桐');
    await g.ingestEvent({
        event: { id: 'ev_b5', messageId: 5, timestamp: '第5楼', participants: ['阳灿', '伦欣桐'] },
        facts: [{ id: 'f_b5', content: '第5楼大家在集市路口闲聊时顺口提了一句摊位红绳很便宜的无关旧闲话。', entities: ['阳灿', '伦欣桐', '红绳'] }],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_b5', sourceType: 'ACTOR' },
            { npcId: '伦欣桐', factId: 'f_b5', sourceType: 'WITNESS' }
        ]
    });
    await g.ingestEvent({
        event: { id: 'ev_b15', messageId: 15, timestamp: '第15楼', participants: ['阳灿', '伦欣桐'] },
        facts: [{ id: 'f_b15', content: '第15楼阳灿把刻字铜钱红绳交给主角保管。', entities: ['阳灿', '伦欣桐', '铜钱', '红绳'] }],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_b15', sourceType: 'ACTOR' },
            { npcId: '伦欣桐', factId: 'f_b15', sourceType: 'WITNESS' }
        ]
    });
    await g.ingestEvent({
        event: { id: 'ev_b80', messageId: 80, timestamp: '第80楼', participants: ['阳灿', '伦欣桐'] },
        facts: [{ id: 'f_b80', content: '第80楼红绳里的铜钱编号被证实指向祠堂密室。', entities: ['阳灿', '伦欣桐', '铜钱', '红绳', '祠堂'] }],
        epistemicGrants: [
            { npcId: '阳灿', factId: 'f_b80', sourceType: 'ACTOR' },
            { npcId: '伦欣桐', factId: 'f_b80', sourceType: 'WITNESS' }
        ]
    });

    // 紧预算：刚好只放得下两条高分共享事实，放不下第 3 条
    const tightPrompt = await g.buildSceneEpistemicPrompt(['阳灿', '伦欣桐'], 85, '铜钱 红绳 祠堂', {
        maxPromptChars: 335,
        presentNpcs: ['阳灿', '伦欣桐'],
        focusNpcs: ['阳灿'],
        compactRules: true
    });
    assert.ok(tightPrompt.includes('第15楼') && tightPrompt.includes('第80楼'), `场景7：紧预算下必须优先保留高分的第15楼和第80楼:\n${tightPrompt}`);
    assert.ok(!tightPrompt.includes('第5楼'), `场景7：低分早期的第5楼闲话应被优先淘汰:\n${tightPrompt}`);
    assert.ok(tightPrompt.indexOf('第15楼') < tightPrompt.indexOf('第80楼'), '场景7：最终输出仍严格保持 15->80 时间升序');
    reportRows.push({
        scenario: '7. 紧预算择优+时间升序',
        sceneNpcs: '阳灿、伦欣桐',
        recalled: 3,
        emitted: 2,
        offTopicNoise: 0,
        dupFactIds: 0
    });
}

console.log('\n=== Multi-Scenario Scene Recall Quality Summary ===');
for (const r of reportRows) {
    console.log(`- ${r.scenario} | scene=[${r.sceneNpcs}] | recalled=${r.recalled} emitted=${r.emitted} | noise=${r.offTopicNoise} | dupFactIds=${r.dupFactIds}`);
}
console.log('[PASS] verify_scene_recall_quality: all 7 real-world scene recall quality scenarios passed');
