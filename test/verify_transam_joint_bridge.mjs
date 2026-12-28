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
import * as providerApi from '../provider_api.js';
import * as npcRepair from '../npc_repair.js';
import * as transamBridge from '../transam_bridge.js';
import * as storyContext from '../story_context.js';
import { patchTransAmPreset, resolvePatchOutputPath } from '../tools/transam_bridge_patch.mjs';
import { historyUiText } from '../transam_history_ui.js';
import { HISTORY_NOTE_REGEX } from '../transam_history.js';

const META = 'ta_big_summary_v1';
const projectRoot = new URL('../', import.meta.url);
const realPresets = new Map();
for (const version of ['1.4.0.0', '1.4.1.2', '1.5.0.1', '1.5.0.3', '1.5.0.4', '1.5.0.9']) {
    const file = new URL(`../dist/TRANS-AM-v${version}-haro.json`, import.meta.url);
    if (fs.existsSync(file)) realPresets.set(version, JSON.parse(fs.readFileSync(file, 'utf8')));
}
let syntheticConsole;

// 1. 删楼场景 B（删早期楼层平移）+ bookSources 稳定印记校验（D1）
{
    const f0 = { is_user: true, name: '玩家', mes: '开场寒暄。' };
    const f1 = { is_user: false, name: '旁白', is_system: true, mes: '压缩1', extra: { transam_history_window: { compact: '压缩1', original: '沈星把密信藏进书架夹层。' }, [META]: { batch: 'b1', floor: 1 } } };
    const f2 = { is_user: false, name: '旁白', is_system: true, mes: '沈星约好明晚在码头见面。', extra: { [META]: { batch: 'b1', floor: 2 } } };
    const chatBefore = [f0, f1, f2];
    const origRefs = [[1, backfill.floorStamp(f1)], [2, backfill.floorStamp(f2)]];
    const book = {
        entries: {
            0: { content: '沈星把密信藏进书架夹层，并约好明晚在码头见面。', extra: { [META]: { batch: 'b1', index: 0, source: origRefs } } },
            1: { content: '- 明晚码头见面', extra: { [META]: { isPending: true } } }
        }
    };
    const ctxBefore = { chat: chatBefore, chatId: 'shift-test', chatMetadata: { [META]: { book: 'TA-Book', ownerChatId: 'shift-test' } }, loadWorldInfo: async () => book };
    const plannedBefore = backfill.planSources(ctxBefore, 'TA-Book', book, true);
    assert.equal(plannedBefore.length, 1);

    const g = new LongTermEpistemicGraph();
    g.registerNpc('沈星');
    await g.ingestEvent({
        event: { id: plannedBefore[0].key, messageId: 2, participants: ['沈星'], backfill: { book: 'TA-Book', stamp: plannedBefore[0].stamp, refs: plannedBefore[0].refs, usable: true, archiveComplete: true } },
        facts: [{ id: 'f_secret', content: '沈星把密信藏进书架夹层。', isSecret: true }],
        epistemicGrants: [{ npcId: '沈星', factId: 'f_secret', sourceType: 'ACTOR' }]
    });

    // 删除早期第 0 楼，原 1、2 楼平移到 0、1 楼；三红世界书的 source 仍记录原始 [1, stamp], [2, stamp]
    const chatAfter = [f1, f2];
    g.shiftFloorsAfterDelete(0);
    const ctxAfter = { ...ctxBefore, chat: chatAfter };

    const sourcesAfter = backfill.bookSources('TA-Book', book, chatAfter);
    assert.equal(sourcesAfter.length, 1, '删早期楼层后必须按 (batch, floor) + 指纹找回三红总结');
    assert.deepEqual(sourcesAfter[0].refs.map(([idx]) => idx), [0, 1], 'refs 必须映射到当前最新楼层下标');

    const reportAfter = backfill.inspectTransamArchive(ctxAfter, 'TA-Book', book, g);
    assert.equal(reportAfter.converted, 1, '删早期楼层后已转换批次不可被误判为过期');
    assert.equal(reportAfter.stale, 0, '删早期楼层后 stale 必须保持 0');

    // 归档过滤在平移后仍能精准移除已转换段落，防全知回流
    const outgoing = {
        type: 'normal',
        messages: [
            { role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n沈星把密信藏进书架夹层，并约好明晚在码头见面。\n\n【当前未决定事项】\n- 明晚码头见面' },
            { role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\n[ACTIVE PENDING LEDGER — READ-ONLY BOOKKEEPING]\n- 明晚码头见面' }
        ]
    };
    const filterRes = await backfill.filterConvertedArchive(outgoing, ctxAfter, g, { hideUnresolvedLedger: true, requireKnowledge: true });
    assert.equal(filterRes.removed, 1, '平移后已转换段落必须继续被归档过滤移除');
    assert.equal(filterRes.ledgerHidden, 2, 'hideUnresolvedLedger 必须同时移除主归档末尾与独立 [ACTIVE PENDING LEDGER] 两条待决消息');
    assert.equal(outgoing.messages.length, 0, '归档段落与两条待决消息都被移除后不应留空系统消息');
}

// 2. 跨聊天只读归档 + annotated 标注策略（K4 + F8）
{
    const g = new LongTermEpistemicGraph();
    g.registerNpc('陆离');
    const ctx = { chat: [], chatId: 'cross-chat', chatMetadata: {} };
    const outgoing = {
        type: 'normal',
        messages: [
            {
                role: 'system',
                content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE CROSS-CHAT CONTINUITY ARCHIVE (read-only prior-chat memory)\n\n上一周目沈星曾偷走金钥匙。'
            }
        ]
    };
    const res = await backfill.filterConvertedArchive(outgoing, ctx, g, { annotateArchive: true, activeNpc: '陆离' });
    assert.equal(res.crossChatArchive, true);
    assert.equal(res.annotated, 1);
    assert.ok(outgoing.messages[0].content.includes('【作者视角背景标注：'));
    assert.ok(outgoing.messages[0].content.includes('[HARO CHARACTER KNOWLEDGE]'));
}

// 3. K3 小幽灵防误恢复（识别 v1.4 ta_big_summary_v1.batch）+ 阻塞楼层检测
{
    const chat = [
        { is_system: true, mes: '仅哈罗藏', extra: { epistemic_graph_hidden: true } },
        { is_system: true, mes: '已被三红接管', extra: { epistemic_graph_hidden: true, [META]: { batch: 'b2', floor: 1 } } },
        { is_system: true, mes: '手动隐藏', extra: {} }
    ];
    assert.deepEqual(ghostHide.findHaroHiddenBlockingTransAm(chat), [0], '只应报告未被三红接管的哈罗隐藏楼');
    ghostHide.restoreGhostHiddenFloors(chat);
    assert.equal(chat[0].is_system, false, '普通哈罗隐藏楼应恢复显示');
    assert.equal(chat[1].is_system, true, '带 v1.4 ta_big_summary_v1.batch 的楼层绝对不能取消隐藏');
    assert.equal(chat[1].extra.epistemic_graph_hidden, undefined, '应只移除哈罗自己的标记');
    assert.equal(chat[2].is_system, true, '手动隐藏楼层保持不动');
}

// 4. D2 精确多选不连续删楼算法 + H8 连续不在场合并 + K5 三红附属块视角收口
{
    const plan = transamBridge.computeDeletedFloorIndices(['a', 'b', 'c', 'd', 'e', 'f'], ['a', 'c', 'e', 'f']);
    assert.equal(plan.exact, true);
    assert.deepEqual(plan.deleted, [1, 3], '不连续删楼必须精确返回 [1, 3]');

    const absentChat = [
        { is_user: false, mes: '[第10楼历史隔离：该事件发生时 陆离 不在场，无现场记忆]' },
        { is_user: false, mes: '[第11楼历史隔离：该事件发生时 陆离 不在场，无现场记忆]' },
        { is_user: false, mes: '[第12楼历史隔离：该事件发生时 陆离 不在场，无现场记忆]' },
        { is_user: true, mes: '你在门口等我吗？' }
    ];
    const merged = transamBridge.mergeConsecutiveAbsentPlaceholders(absentChat, '陆离');
    assert.equal(merged, 2);
    assert.equal(absentChat.length, 2);
    assert.equal(absentChat[0].mes, '【第10–12楼历史隔离：陆离 不在场，无现场记忆】');

    const blockText = '<ta_zh>大厅里很安静。</ta_zh><ta_npc_inner>沈星：绝不能让陆离知道钥匙在我靴子里。</ta_npc_inner><ta_npc_inner>陆离：今天风有点大。</ta_npc_inner><ta_record>【历史摘要】\n沈星把钥匙藏进靴子，陆离不在场。</ta_record>';
    const cleaned = transamBridge.sanitizeTransAmBlocksForNpc(blockText, {
        npcId: '陆离',
        npcNames: ['陆离'],
        visibleLines: ['当时所见所做：大厅里很安静。'],
        isRestricted: true,
        floor: 8
    });
    assert.ok(!cleaned.includes('靴子里'), '他人内心戏与全知 <ta_record> 中的秘密必须被彻底剥离');
    assert.ok(cleaned.includes('陆离：今天风有点大'), '当前角色自己的内心块应保留');
    assert.ok(cleaned.includes('【历史摘要（陆离视角）】'), '受限楼层的 <ta_record> 应改写为角色视角版本');
}

// 5. 端到端沙箱集成：补丁版三红联调（规则拆分 H3、USER 深度1、K6 <ta_time>、H9 容错、H5 出站收口、F10 token 拆分、D2 不连续删楼、D3 截断重建、H7 & D5 事件、D7 忙态互斥）
{
    let source = runtimeSource();
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const prompts = new Map();
    const promptMeta = new Map();
    const handlers = new Map();
    const bridgeListeners = new Map();
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'manual',
            activeSpeaker: '陆离',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: true,
            transamWindowOwner: 'auto',
            transamArchivePolicy: 'annotated'
        }
    };
    const context = {
        chatId: 'joint-chat',
        name2: '陆离',
        characters: [{ name: '陆离' }],
        chat: [],
        chatMetadata: {},
        saveChat: async () => {},
        saveMetadata: async () => {}
    };
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    let readyPromise;
    let mountedActions = null;
    let toggleEnabled;

    const mockBridge = {
        v: 1,
        presetVersion: '1.4.0.0',
        activeTier: '4H',
        tierColor: '#e07c9c',
        historyFloors: 5,
        busy: false,
        modules: {
            timeline: true,
            historyWindow: true,
            bigSummary: true,
            epistemicGate: false,
            haroMemory: true,
            pendingLedger: true
        },
        capabilities: { graphRagRequestMarker: true, floorAnnotation: true },
        on(evt, fn) {
            if (!bridgeListeners.has(evt)) bridgeListeners.set(evt, new Set());
            bridgeListeners.get(evt).add(fn);
            return () => bridgeListeners.get(evt)?.delete(fn);
        }
    };
    const emitBridge = (evt, detail) => {
        for (const fn of bridgeListeners.get(evt) || []) fn(detail);
    };

    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        ...providerApi,
        ...npcRepair,
        ...transamBridge,
        ...storyContext,
        auditMemory: () => ({ totals: {}, conflicts: [], duplicates: [] }),
        encryptProviderKey: async () => ({}),
        decryptProviderKey: async () => '',
        sameVaultBinding: () => true,
        validVault: () => false,
        confirmProviderSettingsSave: async () => ({ ok: true }),
        enqueueProviderSave: async (_k, fn) => fn(),
        ensureDisplayHideRegex: () => false,
        createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
        mountMemoryWand: (a) => { mountedActions = a; return true; },
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        toggleMemoryCenter: () => true,
        isMemoryCenterOpen: () => false,
        console,
        URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
        toastr: { info() {}, warning() {}, error() {}, success() {} },
        jQuery: (arg) => {
            if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
            if (arg === '#eg_enabled') return { on(event, fn) { if (event === 'change') toggleEnabled = fn; } };
            if (typeof arg?.checked === 'boolean') return { prop: () => arg.checked };
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; } };
        },
        extension_settings: settings,
        eventSource: {
            on: (event, handler) => handlers.set(event, handler),
            makeLast: () => {}
        },
        event_types: {
            GENERATION_AFTER_COMMANDS: 'generation_after_commands',
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_SWIPED: 'message_swiped',
            MESSAGE_DELETED: 'message_deleted',
            CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value, pos, depth, scan, role) => {
            prompts.set(key, value);
            promptMeta.set(key, { pos, depth, scan, role });
        },
        getRequestHeaders: () => ({}),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
            async deleteGraph() {}
        },
        EmbeddingService: class { async embedText() { return null; } },
        // Only the runtime session owns the live graph. Previews and staged writes must be detached.
        LongTermEpistemicGraph: class {
            constructor(embedder) {
                if (this.constructor.created) return new LongTermEpistemicGraph(embedder);
                this.constructor.created = true;
                return graphInstance;
            }
        },
        importGraphJsonImpl: async () => ({}),
        exportGraphJsonImpl: () => '{}',
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        navigator: { clipboard: { writeText: async () => {} } },
        setTimeout: () => 0,
        __taBridge__: mockBridge,
        __taCoreKernel__: { installed: true },
        globalThis: null
    };
    sandbox.globalThis = sandbox;
    Object.assign(sandbox,runtimeModules);
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;

    assert.equal(sandbox.__haroMemory__?.v, 1, '哈罗启动后必须发布 window.__haroMemory__');
    sandbox.bindPanel();
    const changes = [];
    sandbox.CustomEvent = class { constructor(type, { detail }) { this.type = type; this.detail = detail; } };
    sandbox.dispatchEvent = e => { if (e.type === 'haro:status') changes.push(e.detail.enabled); };
    for (const checked of [false, true]) {
        toggleEnabled.call({ checked });
        assert.equal(sandbox.__haroMemory__.enabled, checked);
        assert.equal(sandbox.__haroMemory__.inlineBuildEnabled, checked);
    }
    assert.deepEqual(changes, [false, true], '扩展栏开关每次只应发布一次即时状态');

    // 录入 5 楼剧情：第 1 楼用 <ta_time> 省略 storyTime，验证 K6；第 2 楼沈星秘密，陆离不在场
    context.chat = [
        { is_user: true, name: '玩家', mes: '我们到了港口的旧灯塔。' },
        { is_user: false, name: '沈星', mes: '<ta_zh><ta_time>第3天 21:30</ta_time>灯塔里点起油灯。</ta_zh><ta_graph_delta>{"present":["沈星","陆离"],"facts":[{"id":"f_lamp","content":"灯塔里点起油灯。","entities":["灯塔","油灯"]}],"grants":[{"npcId":"沈星","factId":"f_lamp","sourceType":"ACTOR"},{"npcId":"陆离","factId":"f_lamp","sourceType":"WITNESS"}]}</ta_graph_delta><ta_resolve>[]</ta_resolve>' },
        { is_user: false, name: '沈星', mes: '<ta_zh>沈星趁没人把铜盒塞进暗格。</ta_zh><ta_npc_inner>沈星：铜盒密码是 7749。</ta_npc_inner><ta_record>【历史摘要】\n沈星将密码7749的铜盒藏进暗格。</ta_record><ta_graph_delta>{"present":["沈星"],"facts":[{"id":"f_box","content":"沈星将密码7749的铜盒藏进暗格。","isSecret":true,"entities":["沈星","铜盒","7749"]}],"grants":[{"npcId":"沈星","factId":"f_box","sourceType":"ACTOR"}]}</ta_graph_delta>' },
        { is_user: false, name: '沈星', mes: '<ta_zh>海风吹得窗框作响。</ta_zh><ta_graph_delta>{"present":["沈星"],"facts":[{"id":"f_wind","content":"海风吹响窗框。"}],"grants":[{"npcId":"沈星","factId":"f_wind","sourceType":"ACTOR"}]}</ta_graph_delta>' },
        { is_user: true, name: '玩家', mes: '陆离，灯塔里有什么发现？' }
    ];
    await handlers.get('chat_changed')();
    for (const idx of [1, 2, 3]) {
        await handlers.get('message_received')(idx);
    }
    const lampFact = [...graphInstance.facts.values()].find(f => f.content.includes('油灯'));
    assert.ok(lampFact?.timestamp?.includes('第3天'), 'K6: storyTime 省略时必须自动从 <ta_time> 读取');

    // H9: 测试未闭合 <ta_graph_delta> 兜底解析
    const openParsed = await sandbox.parseAndApplyGraphMarkup(
        '<ta_zh>走廊传来脚步声。</ta_zh><ta_graph_delta>{"present":["陆离"],"storyTime":"第3天 21:45","facts":[{"id":"f_step","content":"走廊传来脚步声。"}],"grants":[{"npcId":"陆离","factId":"f_step","sourceType":"WITNESS"}]}',
        4,
        graphInstance
    );
    assert.equal(openParsed, true, 'H9: 末尾未闭合但 JSON 完整的 <ta_graph_delta> 应成功解析');
    graphInstance.rollbackFloor(4);

    // 触发生成拦截器：验证 H3 规则拆分、USER 深度 1、H4 记忆块标记、H8 合并连续不在场占位
    const chatCopy = context.chat.map(m => ({ ...m }));
    await sandbox.epistemicGraphInterceptor(chatCopy, 8192, () => {}, 'normal');

    const buildPrompt = prompts.get('epistemic_graph_rag_build') || '';
    assert.ok(buildPrompt.startsWith('[HARO TURN CONSTRAINTS]'), 'H3: 补丁三红开启 ta-haro-memory 时必须只注入轻量动态约束');
    assert.ok(!buildPrompt.includes('[EPISTEMIC GRAPH DELTA]'), 'H3: 不可重复注入 1.5k 静态英文规则');
    assert.ok(buildPrompt.includes('照抄本轮 <ta_time>'), 'K6: 三红时钟开启时应指示直接沿用 <ta_time>');
    assert.match(buildPrompt, /narrative\.key.*本人获知.*约定更新沿用提醒编号.*本轮获知原句/);
    assert.doesNotMatch(buildPrompt, /未决事项已由三红追踪|省略 narrative/, '旧三红桥仍报告待决时也应只用哈啰约定与线索');
    assert.equal(promptMeta.get('epistemic_graph_rag_build')?.role, 1, 'K2: 动态约束必须用 USER 角色注入以排在深度1执行锁后');

    const memPrompt = prompts.get('epistemic_graph_rag') || '';
    assert.ok(memPrompt.startsWith('[HARO CHARACTER KNOWLEDGE]'), 'H4: 记忆块必须带 [HARO CHARACTER KNOWLEDGE] 标记');
    assert.ok(!memPrompt.includes('7749'), '秘密不能出现在陆离的记忆块里');
    assert.ok(chatCopy.some(m => m.mes === '【第2–3楼历史隔离：陆离 不在场，无现场记忆】'), 'H8: 连续不在场第 2–3 楼必须合并为一条占位');

    // 触发出站后置收口：验证 F1 剥离残留建图块、K5 按 __taFloor 收口 <ta_record> 与他人内心、F10 tokenBreakdown
    const outbound = {
        type: 'normal',
        messages: [
            { role: 'system', content: memPrompt },
            { role: 'user', content: buildPrompt },
            { role: 'assistant', __taFloor: 2, content: '<ta_zh>大厅一片漆黑。</ta_zh><ta_npc_inner>沈星：铜盒密码7749</ta_npc_inner><ta_record>【历史摘要】\n沈星藏起7749铜盒。</ta_record><ta_graph_delta>{"facts":[]}</ta_graph_delta>' },
            { role: 'user', content: '陆离，灯塔里有什么发现？' }
        ]
    };
    await handlers.get('chat_completion_settings_ready')(outbound);
    assert.ok(!outbound.messages[2].content.includes('<ta_graph_delta>'), 'F1: 出站助手消息残留建图块必须被剥离');
    assert.ok(!outbound.messages[2].content.includes('7749'), 'K5: 出站受限楼层的 <ta_npc_inner> 与 <ta_record> 秘密必须被剥离');
    assert.ok(outbound.messages[2].content.includes('不在场'), 'K5: 不在场楼层的 <ta_record> 应替换为角色视角占位');

    const st = mountedActions.getState();
    assert.ok(st.inspector.tokenBreakdown?.haroMemoryTokens > 0, 'F10: 必须产出本轮 Token 预算拆分');
    assert.equal(st.inspector.transam.patched, true);
    assert.equal(st.inspector.transam.activeTier, '4H');

    // H7 + 统一覆盖账本：已由实时建图全覆盖的批次静默交接不弹待同步提醒；含缺口楼层的批次才产生 pendingSync（不自动调用模型）
    emitBridge('transam:big-summary-batch', { batch: 'b9_covered', floors: [0, 1], count: 2 });
    assert.equal(mountedActions.getState().inspector.transam.pendingSync, null, '实时图谱已全覆盖的批次应静默交接，不再弹待同步红点');
    assert.equal(graphInstance.coveredFloors.has(4), false);
    emitBridge('transam:big-summary-batch', { batch: 'b9_user', floors: [4], count: 1 });
    assert.equal(mountedActions.getState().inspector.transam.pendingSync, null, '纯用户输入批次不产生待同步提醒');
    emitBridge('transam:big-summary-batch', { batch: 'b9_mixed', floors: [0, 1, 4], count: 3 });
    assert.equal(mountedActions.getState().inspector.transam.pendingSync, null, '已核验回复和未覆盖输入混合时无需补用户楼');
    context.chat.push({ is_user: false, name: '陆离', mes: '<ta_zh>陆离找到了旧航海图。</ta_zh>' });
    emitBridge('transam:big-summary-batch', { batch: 'b9', floors: [0, 1, 4, 5], count: 4 });
    assert.equal(mountedActions.getState().inspector.transam.pendingSync?.batch, 'b9');
    assert.deepEqual(Array.from(mountedActions.getState().inspector.transam.pendingSync.gapFloors), [5],
        '混合批次只补未覆盖的助手楼，不依赖楼号奇偶');
    assert.equal(graphInstance.coveredFloors.has(4), false, '不补用户楼不能把用户原文标记为已核验');
    context.chat.pop();
    mountedActions.dismissPendingSync();
    assert.equal(mountedActions.getState().inspector.transam.pendingSync, null);

    // D7: 三红大总结 busy 时拒绝并发回填/补缺
    mockBridge.busy = true;
    await assert.rejects(() => mountedActions.repairNpc('陆离', 'smart'), /三红大总结正在运行/);
    mockBridge.busy = false;

    // D5: 三红批次失效事件 -> 标记 sourceDeleted 并释放 coveredFloors
    graphInstance.events.set('eg-backfill:["book","TA","b9",0]:0', { id: 'eg-backfill:["book","TA","b9",0]:0', messageId: 1, backfill: { book: 'TA', batch: 'b9', stamp: 's', usable: true } });
    graphInstance.coveredFloors.set(1, 'fp1');
    emitBridge('transam:summary-invalidated', { batch: 'b9', restoredFloors: [1] });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(graphInstance.events.get('eg-backfill:["book","TA","b9",0]:0').backfill.sourceDeleted, true, 'D5: 失效批次事件必须标记 sourceDeleted');
    assert.equal(graphInstance.coveredFloors.has(1), false, 'D5: 恢复显示的楼层必须移除覆盖标记');

    // D2: 不连续多选删楼（同时删除楼 0 和楼 2，保留楼 1、3、4）
    context.chat = [context.chat[1], context.chat[3], context.chat[4]];
    await handlers.get('message_deleted')();
    assert.ok([...graphInstance.facts.values()].some(f => f.content.includes('油灯')), 'D2: 保留的原第1楼事实不得丢失');
    assert.ok([...graphInstance.facts.values()].some(f => f.content.includes('海风')), 'D2: 保留的原第3楼事实不得因不连续删楼被整段截断');
    assert.ok(![...graphInstance.facts.values()].some(f => f.content.includes('7749')), 'D2: 被删的原第2楼事实必须撤回');
    const shiftedWind = [...graphInstance.facts.values()].find(f => f.content.includes('海风'));
    assert.equal(shiftedWind.messageId, 1, 'D2: 原第3楼删掉前面2楼后，messageId 必须精准平移至 1');

    // D3: 非纯子序列变动触发截断后，自动从三红备份原文重建实时 <ta_graph_delta>
    context.chat = [
        { is_user: false, name: '沈星', mes: '【历史摘要】', extra: { transam_history_window: { compact: '【历史摘要】', original: '<ta_zh>新剧情重启。</ta_zh><ta_graph_delta>{"present":["陆离"],"storyTime":"第4天 08:00","facts":[{"id":"f_rebuilt","content":"陆离在灯塔顶层找到航海图。"}],"grants":[{"npcId":"陆离","factId":"f_rebuilt","sourceType":"ACTOR"}]}</ta_graph_delta>' } } }
    ];
    await handlers.get('message_deleted')();
    assert.ok([...graphInstance.facts.values()].some(f => f.content.includes('航海图')), 'D3: 截断后必须从三红备份原文自动重建实时建图块');

    // 知情矩阵数据检查
    const matrix = mountedActions.inspectMatrix(20);
    assert.ok(matrix.npcs.length >= 1 && matrix.facts.some(f => f.content.includes('航海图')));

    // #1: 异步读取世界书期间切换聊天，出站收口绝不能把新聊天事实泄露进旧聊天请求
    {
        let switchDuringRead = null;
        context.chatId = 'chat-A';
        context.chatMetadata = { [META]: { book: 'BookA', ownerChatId: 'chat-A' } };
        context.chat = [
            { is_user: false, name: '旁白', mes: '<ta_zh>A楼正文</ta_zh><ta_record>【历史摘要】\nA楼原始小结</ta_record>' }
        ];
        context.loadWorldInfo = async () => {
            // 在 await 世界书期间模拟用户切到了 chat-B，并加载了 chat-B 的秘密事实在楼 0
            context.chatId = 'chat-B';
            await handlers.get('chat_changed')();
            await graphInstance.ingestEvent({
                event: { id: 'evt_b0', messageId: 0, participants: ['陆离'] },
                facts: [{ id: 'f_b_secret', content: 'CHAT_B_TOP_SECRET_LEAK', isSecret: false }],
                epistemicGrants: [{ npcId: '陆离', factId: 'f_b_secret', sourceType: 'ACTOR' }]
            });
            return { entries: {} };
        };
        await handlers.get('chat_changed')();
        await graphInstance.ingestEvent({
            event: { id: 'evt_a0', messageId: 0, participants: ['沈星'] },
            facts: [{ id: 'f_a_secret', content: 'A秘密', isSecret: true }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_a_secret', sourceType: 'ACTOR' }]
        });
        const reqFromA = {
            type: 'normal',
            messages: [
                { role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\nA段' },
                { role: 'assistant', __taFloor: 0, content: '<ta_zh>A楼正文</ta_zh><ta_record>【历史摘要】\nA楼原始小结</ta_record>' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(reqFromA);
        assert.doesNotMatch(JSON.stringify(reqFromA.messages), /CHAT_B_TOP_SECRET_LEAK|A楼原始小结/);
        assert.equal(reqFromA.messages.length, 0, '#1: 切聊天后应停止旧请求，不把任何一侧的内容带进另一聊天');
        context.loadWorldInfo = undefined;
    }

    // #3: 哈罗自管历史窗口时，先裁剪已覆盖楼层再合并连续不在场占位，绝不误删未覆盖楼层
    {
        context.chatId = 'trim-before-merge';
        context.chatMetadata = {};
        settings['st-epistemic-graph-rag'].transamWindowOwner = 'haro';
        settings['st-epistemic-graph-rag'].recentWindowSize = 4;
        settings['st-epistemic-graph-rag'].steppedWindow = false;
        settings['st-epistemic-graph-rag'].isolationMode = 'strict';
        const chatArr = [
            { is_user: false, name: '沈星', mes: '第0楼已覆盖不在场' },
            { is_user: false, name: '沈星', mes: '第1楼已覆盖不在场' },
            { is_user: false, name: '沈星', mes: '第2楼未覆盖必须保留' },
            { is_user: true, name: '玩家', mes: '第3楼近窗' },
            { is_user: false, name: '陆离', mes: '第4楼近窗' },
            { is_user: true, name: '玩家', mes: '第5楼近窗' },
            { is_user: true, name: '玩家', mes: '第6楼最新提问' }
        ];
        context.chat = chatArr;
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('沈星');
        graphInstance.registerNpc('陆离');
        graphInstance.messagePresence.set(0, new Set(['沈星']));
        graphInstance.messagePresence.set(1, new Set(['沈星']));
        graphInstance.coveredFloors.set(0, backfill.floorStamp(chatArr[0]));
        graphInstance.coveredFloors.set(1, backfill.floorStamp(chatArr[1]));
        const outCopy = chatArr.map(m => ({ ...m }));
        await sandbox.epistemicGraphInterceptor(outCopy, 8192, () => {}, 'normal');
        assert.ok(outCopy.some(m => m.mes.includes('第2楼未覆盖必须保留')), '#3: 裁剪后合并占位时绝不能误删紧随其后的未覆盖楼层');
        settings['st-epistemic-graph-rag'].transamWindowOwner = 'auto';
        settings['st-epistemic-graph-rag'].recentWindowSize = 16;
        settings['st-epistemic-graph-rag'].steppedWindow = true;
    }

    // #11: cache_friendly 模式全聊天在窗口内（cutoff=0）且为混合对话，出站收口不得误改写近期楼层
    {
        context.chatId = 'cache-friendly-window';
        context.chatMetadata = {};
        settings['st-epistemic-graph-rag'].isolationMode = 'cache_friendly';
        settings['st-epistemic-graph-rag'].recentWindowSize = 16;
        context.chat = [
            { is_user: true, name: '玩家', mes: 'u0' },
            { is_user: false, name: '沈星', mes: '<ta_zh>大厅</ta_zh><ta_record>【历史摘要】\n近期未压缩记录</ta_record>' },
            { is_user: true, name: '玩家', mes: 'u2' }
        ];
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('沈星');
        graphInstance.registerNpc('陆离');
        graphInstance.messagePresence.set(1, new Set(['沈星']));
        const copy = context.chat.map(m => ({ ...m }));
        await sandbox.epistemicGraphInterceptor(copy, 8192, () => {}, 'normal');
        const out = {
            type: 'normal',
            messages: [
                { role: 'user', content: 'u0' },
                { role: 'assistant', __taFloor: 1, content: '<ta_zh>大厅</ta_zh><ta_record>【历史摘要】\n近期未压缩记录</ta_record>' },
                { role: 'user', content: 'u2' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(out);
        assert.ok(out.messages[1].content.includes('近期未压缩记录'), '#11: cache_friendly 下位于窗口内的楼层（即使 cutoff=0）不得被误收口');
        settings['st-epistemic-graph-rag'].isolationMode = 'strict';
    }

    // #7: 未闭合 <ta_graph_delta> 后紧跟 <graph_op> 时不得误取 <graph_op> 并误标覆盖
    {
        context.chatId = 'unclosed-delta-guard';
        context.chat = [{ is_user: false, name: '沈星', mes: '正文。<ta_graph_delta>{"facts":[{"id":"f1"<graph_op>{"type":"TELL","from":"沈星","to":"陆离","factId":"f1","text":"hi"}</graph_op>' }];
        await handlers.get('chat_changed')();
        await handlers.get('message_received')(0);
        assert.equal(graphInstance.coveredFloors.has(0), false, '#7: 未闭合 delta 后紧跟 <graph_op> 时不得错误标记为已覆盖');
        assert.equal(graphInstance.facts.size, 0);
    }

    // #6: 截断重建时，已编辑楼层残留旧 original（mes !== compact）不得采用旧备份
    {
        context.chatId = 'stale-backup-guard';
        context.chat = [
            { is_user: true, name: '玩家', mes: '旧第0楼' },
            { is_user: false, name: '沈星', mes: '已编辑成新纯正文，没有旧建图块', extra: { transam_history_window: { compact: '旧压缩文本', original: '<ta_zh>旧剧情</ta_zh><ta_graph_delta>{"present":["沈星"],"facts":[{"id":"f_old_backup","content":"旧备份里的幽灵事实"}],"grants":[{"npcId":"沈星","factId":"f_old_backup","sourceType":"ACTOR"}]}</ta_graph_delta>' } } }
        ];
        await handlers.get('chat_changed')();
        // 制造非纯子序列变动触发截断重建
        context.chat = [
            { is_user: true, name: '玩家', mes: '改写过的第0楼' },
            context.chat[1]
        ];
        await handlers.get('message_deleted')();
        assert.equal([...graphInstance.facts.values()].some(f => f.content.includes('幽灵事实')), false, '#6: 当前文本不等于 compact 时绝不可回退读旧 original 重建');
    }

    // #14: 三红 busy 时调 syncTransam、以及向量重建/回填失败都不得清除 pendingTransamSync
    {
        context.chatId = 'pending-sync-guard';
        context.chatMetadata = { [META]: { book: 'SyncBook', ownerChatId: 'pending-sync-guard' } };
        context.chat = [{ is_user: false, name: '沈星', mes: '测试楼' }];
        context.loadWorldInfo = async () => ({ entries: {} });
        await handlers.get('chat_changed')();
        emitBridge('transam:big-summary-batch', { batch: 'b14', floors: [0], count: 1, _taBridgeEvtId: 9001 });
        assert.equal(mountedActions.getState().inspector.transam.pendingSync?.batch, 'b14');

        // 触发三红 busy，syncTransam 提前返回不应清除提醒
        mockBridge.busy = true;
        await mountedActions.syncTransam();
        assert.equal(mountedActions.getState().inspector.transam.pendingSync?.batch, 'b14', '#14: 三红正忙提前返回不得清除 pendingTransamSync');
        mockBridge.busy = false;
        context.loadWorldInfo = undefined;
    }

    // 1.5.0.3 切换接管模式后，单人物补缺立即采用新路由，旧版未联调内核才需要 SOURCE 0。
    {
        context.chatId = 'repair-routing';
        context.chatMetadata = {};
        context.chat = [{ is_user: false, name: '沈星', mes: '沈星拿到青铜徽章。' }];
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('沈星');
        const requests = [];
        context.generateRaw = async opts => {
            requests.push(opts);
            return JSON.stringify({ items: [{ source: 0, memories: [] }] });
        };
        for (const [mode, patched, marker, header] of [
            ['standalone', true, true, false],
            ['yield', true, false, false],
            ['coexist_story_only', true, true, false],
            ['bypass_warn', false, false, false],
            ['legacy', false, true, true]
        ]) {
            sandbox.__taCoreKernel__ = mode === 'legacy' ? {} : { getCoexistenceMode: () => mode };
            sandbox.__taBridge__ = patched ? mockBridge : null;
            await mountedActions.repairNpc('沈星', 'full');
            assert.equal(requests.length, 1);
            const req = requests.pop();
            assert.equal(req.systemPrompt.startsWith(providerApi.TRANSAM_GRAPH_RAG_MARKER), marker, mode);
            assert.equal(req.prompt.startsWith('SOURCE 0\n'), header, mode);
        }
        sandbox.__taBridge__ = mockBridge;
        context.generateRaw = undefined;
    }

    // #4: 在途删楼导致 refs 平移时，单人物补缺提交前必须校验 refs 拒绝按旧下标落盘
    {
        context.chatId = 'inflight-ref-shift';
        context.chatMetadata = {};
        const m0 = { is_user: true, name: '玩家', mes: '开场白' };
        const m1 = { is_user: false, name: '旁白', is_system: true, mes: '沈星拿到青铜徽章。', extra: { [META]: { batch: 'b4', floor: 1 } } };
        context.chat = [m0, m1];
        const book4 = { entries: { 0: { content: '沈星拿到青铜徽章。', extra: { [META]: { batch: 'b4', index: 0, source: [[1, backfill.floorStamp(m1)]] } } } } };
        context.chatMetadata = { [META]: { book: 'Book4', ownerChatId: 'inflight-ref-shift' } };
        context.loadWorldInfo = async () => book4;
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('沈星');
        context.generateRaw = async ({prompt}) => {
            const { sources } = JSON.parse(prompt);
            assert.deepEqual(sources.map(s => s.floors), [[1]], '单人物补缺只需核对助手楼');
            assert.doesNotMatch(prompt, /开场白/);
            // 模拟在途删掉第 0 楼，m1 从楼 1 平移到楼 0（稳定 stamp 没变但 refs 从 [[1,...]] 变成 [[0,...]]）
            context.chat.splice(0, 1);
            return JSON.stringify({
                items: [{ source: 0, memories: [{ content: '沈星拿到青铜徽章', quote: '沈星拿到青铜徽章', sourceType: 'ACTOR' }] }]
            });
        };
        await assert.rejects(() => mountedActions.repairNpc('沈星', 'full'), /删楼|换页|编辑/, '#4: 在途删楼导致 refs 偏移时必须拒绝按旧下标落盘');
        context.generateRaw = undefined;
        context.loadWorldInfo = undefined;
    }

    // 1.5.0.4 联动回归。调用真实酒馆事件处理器，仅替换模型和世界书接口。
    {
        Object.assign(sandbox, await import('../lore_profile_sync.js'));
        const cfg = settings['st-epistemic-graph-rag'];
        Object.assign(cfg, {
            enabled: true, speakerMode: 'manual', activeSpeaker: '沈星', autoSeedProfileFromLore: false,
            maskAbsentHistory: true, transamArchivePolicy: 'strict', isolationMode: 'strict',
            summaryApi: { mode: 'tavern' }, realtimeBuildMode: 'hybrid'
        });
        const graph = graphInstance;
        const fresh = async id => {
            Object.assign(context, { chatId: id, chat: [], chatMetadata: {} });
            await handlers.get('chat_changed')();
        };
        const send = async (floor, row, event = 'message_received') => {
            context.chat[floor] = row;
            await handlers.get(event)(floor);
        };
        // This suite simulates generated replies, including ones at index 0.
        const assistant = mes => ({ name: '沈星', is_user: false, mes, extra: {}, gen_finished: 12345 });
        const dataFor = content => ({
            present: ['沈星'], facts: [{ id: 'badge', content, isSecret: true }],
            grants: [{ npcId: '沈星', factId: 'badge', sourceType: 'ACTOR' }]
        });
        const delta = str => '<ta_zh>' + str + '</ta_zh><ta_graph_delta>' +
            JSON.stringify(dataFor(str)) + '</ta_graph_delta>';
        const run = async (type = 'normal') => {
            const rows = context.chat.map(m => ({ ...m }));
            await sandbox.epistemicGraphInterceptor(rows, 8192, () => {}, type);
            return rows;
        };
        const facts = () => [...graph.facts.values()].map(f => f.content);
        const outgoing = async (...messages) => {
            const data = { type: 'normal', messages };
            await handlers.get('chat_completion_settings_ready')(data);
            return JSON.stringify(data.messages);
        };
        // 三红统一决定近期原文范围，知情授权只影响角色认知和旧摘要。
        {
            const key = Symbol.for('transam.history.window');
            const owner = () => {};
            let stepped = true;
            const cutoff = count => {
                const first = Math.max(0, count - mockBridge.historyFloors);
                return stepped ? Math.floor(first / 5) * 5 : first;
            };
            owner.recentWindowStart = cutoff;
            sandbox.document[key] = owner;
            const player = mes => ({ name: '玩家', is_user: true, mes, extra: {} });
            const empty = { present: ['沈星'], facts: [], grants: [] };
            const secret = { ...empty, facts: [{ id: 'key', content: '密钥是青岩。', isSecret: true }] };
            const reply = (prose, payload) => assistant('<ta_zh>' + prose + '</ta_zh>' +
                '<ta_npc_inner>沈星：隐藏心声。</ta_npc_inner><ta_record>简记</ta_record>' +
                '<ta_graph_delta>' + JSON.stringify(payload) + '</ta_graph_delta>');
            const previous = '我把票递给沈星。';
            const current = '接着刚才的动作。';
            const action = '左手拉开了闸机。';
            const history = rows => outgoing(...rows.map((row, floor) => ({
                role: row.is_user ? 'user' : 'assistant', content: row.mes, __taFloor: floor
            })));
            for (const mode of ['manual', 'scene']) {
                cfg.speakerMode = mode;
                for (const operation of ['regenerate', 'swipe']) {
                    const label = mode + '-' + operation;
                    await fresh('recent-' + label);
                    await send(0, assistant(delta('沈星走进车站。')));
                    context.chat.push(player(previous));
                    await send(2, assistant(delta('沈星离开车站。')));
                    const latest = reply(action, operation === 'regenerate' ? empty : secret);
                    if (operation === 'regenerate') {
                        context.chat.pop();
                        await handlers.get('message_deleted')(context.chat.length);
                        await run('regenerate');
                        await send(2, latest);
                    } else {
                        latest.swipes = [context.chat[2].mes, latest.mes];
                        latest.swipe_id = 1;
                        await send(2, latest, 'message_swiped');
                    }
                    context.chat.push(player(current));
                    const rows = await run();
                    assert.equal(graph.coveredFloors.has(2), operation === 'swipe', label + ' 在场记录不能代替实际事实');
                    assert.equal(rows[1].mes, previous, label);
                    assert.ok(rows[2].mes.includes(action), label);
                    const sent = await history(rows);
                    for (const text of [previous, action, current]) assert.ok(sent.includes(text), label + ' 丢失 ' + text);
                    assert.doesNotMatch(sent, /离开车站|隐藏心声|简记|ta_npc_inner|ta_graph_delta|密钥是青岩/);
                    assert.ok(context.chat[2].mes.includes('<ta_graph_delta>'), '只能清理出站副本');
                    const memory = prompts.get('epistemic_graph_rag') || '';
                    assert.match(prompts.get('epistemic_graph_perspective') || '', /近期正文与角色认知/);
                    assert.match(memory, /沈星/);
                    assert.doesNotMatch(memory, /密钥是青岩|离开车站|隐藏心声/);
                    if (operation === 'swipe') {
                        assert.ok(facts().includes('密钥是青岩。'), '测试必须包含真实未授权事实');
                        const compact = { role: 'assistant', __taFloor: 2, __taHistoryCompacted: true,
                            content: '<ta_record>【历史摘要】密钥是青岩。</ta_record>' };
                        const extra = { role: 'system', __taHistoryBackfilled: true, content: '密钥是青岩。' };
                        assert.doesNotMatch(await outgoing(compact, extra), /密钥是青岩/, label + ' 摘要与回填仍需按权限过滤');
                    }
                }
            }
            // New inputs after deletion and channel changes must follow the retained branch.
            for (const mode of ['manual', 'scene']) {
                cfg.speakerMode = mode;
                await fresh('handoff-delete-' + mode);
                const old = reply('旧车票已作废。', empty);
                old.extra = { api: 'openai', model: 'first' };
                await send(0, old);
                context.chat.push(player('检票员做了什么？'));
                await send(2, reply('检票员剪了一个缺口。', empty));
                context.chat.push(player('继续。'));
                await send(4, reply('这是要删除的废稿。', empty));
                context.chat.splice(3);
                await handlers.get('message_deleted')(3);
                context.chat.push(player('然后呢？'));
                const after = await run();
                const request = { type: 'normal', chat_completion_source: 'custom', model: 'second',
                    messages: after.map((m, i) => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes, __taFloor: i })) };
                await handlers.get('chat_completion_settings_ready')(request);
                const payload = JSON.stringify(request.messages);
                assert.match(payload, /检票员剪了一个缺口/);
                assert.match(payload, /检票员做了什么/);
                assert.doesNotMatch(payload, /要删除的废稿|隐藏心声|ta_graph_delta/);
            }
            await fresh('handoff-before-corechat');
            context.chat.push({ is_system: true, mes: '手动隐藏', extra: {} },
                { is_system: true, mes: '可交还', extra: { epistemic_graph_hidden: true } },
                { is_system: true, mes: '三红已归档', extra: { epistemic_graph_hidden: true, ta_big_summary_v1: { batch: 'b' } } });
            const beforeCore = handlers.get('generation_after_commands');
            await beforeCore('normal', {}, true);
            assert.equal(context.chat[1].is_system, true);
            await beforeCore('quiet', {}, false);
            assert.equal(context.chat[1].is_system, true);
            await beforeCore('normal', {}, false);
            assert.deepEqual(context.chat.filter(m => !m.is_system).map(m => m.mes), ['可交还']);
            assert.equal(context.chat[1].extra.epistemic_graph_hidden, undefined);
            cfg.speakerMode = 'manual';
            await fresh('writer-window');
            await send(0, assistant(delta('沈星收到了车票。')));
            context.chat.push(player('号码是多少？'));
            const heard = reply('广播念出了七码。', { eventId: 'evt_msg_23', present: ['陆离'], userPresent: ['沈星'], facts: [], grants: [] });
            heard.mes += '<ta_resolve>[]</ta_resolve>';
            await send(2, heard);
            context.chat.push(player(current));
            const copied = context.chat.map(m => ({ ...m, mes: m.mes.replace('<ta_resolve>[]</ta_resolve>', '') }));
            await sandbox.epistemicGraphInterceptor(copied, 8192, () => {}, 'normal');
            const bridgeRows = () => sandbox.__haroMemory__.recentNarrativeRows(context.chatId);
            assert.equal(bridgeRows().length, 4);
            assert.equal(bridgeRows()[2].content, '<ta_zh>广播念出了七码。</ta_zh>');
            assert.equal(sandbox.__haroMemory__.recentNarrativeRows('another').length, 0);
            bridgeRows()[2].content = '修改临时副本';
            assert.match(bridgeRows()[2].content, /广播/);
            assert.doesNotMatch(JSON.stringify(bridgeRows()), /ta_resolve|ta_graph_delta|隐藏心声|简记/);
            const view = prompts.get('epistemic_graph_perspective');
            const recall = prompts.get('epistemic_graph_rag');
            assert.match(view, /最近一条回复：未记录在场；该回复前的玩家发言时在场/);
            const makeOrder = () => {
                const rows = bridgeRows().map(({floor, ...m}) => ({ ...m, __taFloor: floor }));
                const player = rows.pop();
                const rule = { role:'system', content:'<ta_rule_haro_memory>\n<!-- haro-bridge v1 -->\n</ta_rule_haro_memory>' };
                rows.splice(1, 0, rule);
                return {type:'normal', messages: [
                    {role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
                    ...rows, {role:'system',content:view + '\n\n' + recall},
                    {role:'user',content:'<ta_rule_execution_lock>锁定</ta_rule_execution_lock>'}, player
                ]};
            };
            const ready = handlers.get('chat_completion_settings_ready');
            const ordered = makeOrder();
            await ready(ordered);
            const list = ordered.messages;
            assert.match(list[1].content, /ta_rule_haro_memory/);
            assert.match(list[2].content, /近期正文与角色认知/);
            assert.equal(list[3].__taFloor, 0);
            assert.equal(list.at(-2).content, current);
            assert.equal(list.at(-1).role, 'system');
            assert.match(list.at(-1).content, /本轮接续/);
            assert.equal(list.filter(m => m.content.includes('本轮接续')).length, 1);
            const combined = makeOrder();
            combined.messages.splice(1, 1); // ST truncated the first AI reply
            const execution = combined.messages.at(-2);
            const combinedText = '<ta_rule_epistemic_gate>按视线判断</ta_rule_epistemic_gate>\n' + execution.content;
            execution.content = combinedText;
            await ready(combined);
            assert.match(combined.messages[2].content, /近期正文与角色认知/);
            assert.equal(combined.messages[3].__taFloor, 1);
            assert.equal(combined.messages[4].__taFloor, 2);
            assert.equal(combined.messages.at(-3).content, combinedText);
            assert.equal(combined.messages.at(-2).content, current);
            assert.match(combined.messages.at(-1).content, /本轮接续/);
            assert.equal(combined.messages.filter(m => m.content.includes('本轮接续')).length, 1);
            const separate = makeOrder();
            const gate = {role:'user',content:'<ta_rule_epistemic_gate>按视线判断</ta_rule_epistemic_gate>'};
            separate.messages.push(gate);
            await ready(separate);
            assert.match(separate.messages[2].content, /近期正文与角色认知/);
            assert.equal(separate.messages.at(-3), gate);
            assert.equal(separate.messages.at(-2).content, current);
            assert.match(separate.messages.at(-1).content, /本轮接续/);
            for (const extra of [{...gate,__taFloor:5}, {...gate,content:gate.content+'\n额外指令'}]) {
                const mixed = makeOrder();
                mixed.messages.push(extra);
                const before = mixed.messages.map(m => m.content);
                await ready(mixed);
                assert.deepEqual(mixed.messages.map(m => m.content), before);
            }
            for (const reason of ['mixed', 'tool', 'quiet', 'continue', 'wrong-player']) {
                const request = makeOrder();
                if (reason === 'mixed') request.messages.at(-3).content += '\n外部系统内容';
                else if (reason === 'tool') request.messages.unshift({role:'tool', content:'工具返回'});
                else if (reason === 'wrong-player') request.messages.at(-1).content = '另一条输入';
                else request.type = reason;
                const before = request.messages.map(m => m.content);
                await ready(request);
                assert.deepEqual(request.messages.map(m => m.content), before, reason);
            }
            // The final request must still contain the selected story, even
            // if the same sentence remains in a summary or raw backup.
            let incomplete = 0;
            const warnings = [];
            const warn = sandbox.toastr.warning;
            sandbox.toastr.warning = text => warnings.push(text);
            context.stopGeneration = () => { incomplete++; };
            for (const reason of ['budget', 'truncated', 'summary', 'older-copy', 'switched', 'quiet-overlap', 'cue-removed']) {
                await run();
                const request = makeOrder();
                const latest = request.messages.find(m => m.__taFloor === 2);
                const full = latest.content;
                request.messages.unshift({role:'system', content:'长期记忆：' + full});
                latest.__taRawContentBeforeTransform = full;
                if (reason === 'quiet-overlap') await sandbox.epistemicGraphInterceptor([], 8192, () => {}, 'quiet');
                if (reason === 'cue-removed') request.messages = request.messages.filter(m => !m.content.includes('本轮接续'));
                if (['budget', 'quiet-overlap', 'cue-removed'].includes(reason)) request.messages.splice(request.messages.indexOf(latest), 1);
                if (reason === 'truncated') latest.content = '<ta_zh>广播念出</ta_zh>';
                if (reason === 'summary') latest.__taHistoryCompacted = true;
                if (reason === 'older-copy') latest.__taFloor = 0;
                if (reason === 'switched') context.chat[2].swipe_id = 1;
                const count = incomplete;
                await ready(request);
                assert.equal(incomplete, count + 1, reason);
                assert.equal(request.messages.length, 0, '不向不完整的请求回灌聊天原文');
                const warning = warnings.pop();
                assert.match(warning, /#2 楼/, reason);
                if (reason === 'switched') assert.match(warning, /选中回复发生变化/);
                if (reason === 'budget') assert.match(warning, /缺少.*正文.*上下文/);
                if (reason === 'truncated') assert.match(warning, /不一致或有缺段/);
                assert.equal(prompts.get('epistemic_graph_perspective'), '');
                context.chat[2].swipe_id = 0;
            }
            sandbox.toastr.warning = warn;
            delete context.stopGeneration;
            await run();
            const withImage = makeOrder();
            const attached = withImage.messages.find(m => m.__taFloor === 2);
            attached.content = [{type:'text', text:'沈星：' + attached.content},
                {type:'image_url',image_url:{url:'data:image/png,example'}}];
            await ready(withImage);
            assert.ok(withImage.messages.includes(attached), '带图和前缀的完整正文仍能发出');
            const unwrapped = makeOrder();
            unwrapped.messages.find(m => m.__taFloor === 2).content = '广播念出了七码。';
            await ready(unwrapped);
            assert.ok(unwrapped.messages.length, '只清理正文标签不会误拦');
            context.chat[2].swipe_id = 1;
            assert.equal(bridgeRows().length, 0);
            context.chat[2].swipe_id = 0;
            context.chat[2].mes += '编辑';
            assert.equal(bridgeRows().length, 0);
            await fresh('continued-recent');
            await send(0, reply('左手递票。', secret));
            const closedDelta = (await run('continue'))[0].mes;
            assert.match(closedDelta, /左手递票。.*<ta_graph_delta>\{\}<\/ta_graph_delta>/);
            assert.doesNotMatch(closedDelta, /简记|隐藏心声|密钥是青岩/);
            context.chat[0].mes = '<ta_zh>左手递票。</ta_zh><ta_graph_delta>{"facts":[{"content":"未写完的秘密';
            const partialDelta = (await run('continue'))[0].mes;
            assert.match(partialDelta, /<ta_graph_delta>\{""\:\[\{""\:"$/);
            assert.doesNotMatch(partialDelta, /未写完的秘密|<\/ta_graph_delta>/);
            await fresh('reroll-with-tail');
            context.chat.push(player(previous));
            await send(1, reply('已弃用的版本。', empty));
            for (const operation of ['swipe', 'regenerate']) {
                const copy = await run(operation);
                assert.deepEqual(copy.map(m => m.mes), [previous]);
                assert.equal(context.chat.length, 2);
                assert.doesNotMatch(JSON.stringify(bridgeRows()), /已弃用/);
            }
            // ST 在构建 coreChat 时先跑提示词正则。反复重抽 #4，检查的始终是 #2 已选的版本。
            const note = new RegExp(HISTORY_NOTE_REGEX.slice(1, -3), 'gi');
            const spoken = '<ta_speech_zh>拿好。</ta_speech_zh>沈星递给你一把钥匙。';
            const other = spoken.replace('钥匙', '铁锁');
            const prose = text => '<ta_zh>' + text + '</ta_zh>';
            for (const [label, source, remove] of [
                ['开头自检', prose('【自检：已核对】' + spoken)],
                ['结尾自纠', prose(spoken + '（自纠：检查时序）')],
                ['末尾噪声', prose(spoken + '<ta_noise_pad>abc</ta_noise_pad>')],
                ['全角闭合', prose(spoken).replace('</ta_zh>', '＜/ta_zh＞')],
                ['实体闭合', prose(spoken).replace('</ta_zh>', '&lt;/ta_zh&gt;')],
                ['带属性心声', prose(spoken + '&lt;ta_inner owner="沈星"&gt;隐藏心声&lt;/ta_inner&gt;')],
                ['旧式角色宏', prose(spoken.replace('沈星', '<CHAR>'))],
                ['发送前清理时间', prose('<ta_time>第六日清晨</ta_time>' + spoken)],
                ['同长度旧分支', prose(spoken), text => text.replace(spoken, other)],
                ['正文缺尾', prose(spoken + '她随即离开。'), text => text.replace('她随即离开。', '')],
                ['普通括号', prose(spoken + '（只此一把）'), text => text.replace('（只此一把）', '')],
                ['代码内原文', prose(spoken + '`（自纠：原样保留）`'), text => text.replace('`（自纠：原样保留）`', '')]
            ]) {
                await fresh('reroll-' + label);
                await send(0, reply('沈星走到门前。', empty));
                context.chat.push(player('你要给我什么？'));
                const selected = source + '<ta_npc_inner>隐藏心声</ta_npc_inner>' +
                    '<ta_graph_delta>' + JSON.stringify(dataFor('交付钥匙。')) + '</ta_graph_delta>';
                const swipes = [delta('交付铁锁。').replace('交付铁锁。', other), selected];
                const pick = swipe_id => ({ ...assistant(swipes[swipe_id]), swipes, swipe_id });
                await send(2, pick(0));
                for (const id of [1, 0, 1]) await send(2, pick(id), 'message_swiped');
                assert.ok(facts().includes('交付钥匙。') && !facts().includes('交付铁锁。'), label);
                context.chat.push(player(current));
                await send(4, assistant(prose('待重抽的回复。')));
                let stops = 0;
                context.stopGeneration = () => { stops++; };
                for (const type of ['swipe', 'regenerate']) {
                    if (type === 'swipe') {
                        Object.assign(context.chat[4], { swipes: [context.chat[4].mes], swipe_id: 1 });
                        await handlers.get('message_swiped')(4);
                    }
                    await beforeCore(type, {}, false);
                    if (type === 'regenerate') {
                        context.chat.pop();
                        await handlers.get('message_deleted')(context.chat.length);
                    }
                    // 换页只移除生成副本的末楼，重新生成先从聊天中删除它。
                    const rows = context.chat.slice(0, 4).map((m, index) => ({ ...m, index }));
                    rows[2].mes = selected.replace('＜/ta_zh＞', '</ta_zh>')
                        .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replace(note, '$1')
                        .replace('<ta_noise_pad>abc</ta_noise_pad>', '');
                    if (remove) rows[2].mes = remove(rows[2].mes);
                    const count = stops;
                    await sandbox.epistemicGraphInterceptor(rows, 8192, () => {}, type);
                    const messages = rows.map(m => ({ role: m.is_user ? 'user' : 'assistant',
                        content: m.mes.replace('<ta_time>第六日清晨</ta_time>', '').replace('<CHAR>', '沈星') }));
                    messages.unshift({ role: 'system', content: prompts.get('epistemic_graph_perspective') });
                    const request = { type, messages };
                    await ready(request);
                    const description = type + ' ' + label;
                    assert.equal(stops - count, remove ? 1 : 0, description);
                    if (remove) assert.equal(request.messages.length, 0, description);
                    else {
                        const last = request.messages.findLast(m => m.role === 'assistant');
                        assert.equal(last?.content, prose(spoken), description);
                        assert.doesNotMatch(JSON.stringify(request.messages), /铁锁|隐藏心声|待重抽/, description);
                        if (type === 'swipe') await send(4, assistant(prose('待重抽的第二版。')));
                    }
                    assert.equal(context.chat[2].mes, selected, description);
                }
                delete context.stopGeneration;
            }
            // 普通发送。三红从深度 2 开始移除旧简报，酒馆可在正则之后为最近的回复添加推理前缀。
            // 简报内提及的标签不能吞掉后面的正文，也不能让真实心声进入下一轮。
            const step = i => '沈星把木盒放上第' + i + '级台阶。';
            for (const [size, mode] of [[5, 'manual'], [8, 'follow'], [12, 'scene']]) {
                mockBridge.historyFloors = size;
                cfg.speakerMode = mode;
                await fresh('latest-action-' + size);
                for (let i = 0; i <= 14; i += 2) {
                    const row = reply(step(i), empty);
                    if (i === 10 || i === 14) {
                        const tag = i === 10 ? '<ta_npc_inner>' : '<ta_user_record>';
                        row.mes = '<ta_plan>计划标记：稍后写' + tag + '，正文 <ta_zh> 不采用草稿动作。</ta_plan>\n' + row.mes;
                    }
                    if (i === 12) row.mes += '<ta_npc_inner>沈星：未闭合的私语<ta_zh>错层私语</ta_zh>';
                    await send(i, row);
                    context.chat.push(player(current));
                    if (i < 10) continue;
                    const rows = context.chat.map((m, floor) => ({
                        ...m, mes_id: floor, mes: floor < i ? m.mes.replace(/^<ta_plan>.*?<\/ta_plan>\s*/, '') : m.mes
                    }));
                    if (i === 12) rows[i].mes = '<think>思考标记：<ta_zh>草稿动作</ta_zh>，使用「<ta_inner>」。</think>\n' + rows[i].mes;
                    await sandbox.epistemicGraphInterceptor(rows, 8192, () => {}, 'normal');
                    const sent = await outgoing(...rows.map(m => ({
                        role: m.is_user ? 'user' : 'assistant', __taFloor: m.mes_id, content: m.mes
                    })));
                    const label = mode + ' 保留 ' + size + ' 楼，普通发送 #' + (i + 1);
                    const actions = JSON.parse(sent).filter(m => m.role === 'assistant').slice(-2);
                    const recentCopies = bridgeRows();
                    for (const [at, floor] of [i - 2, i].entries()) {
                        assert.ok(actions[at]?.content.includes(step(floor)), label + ' 正文缺少 #' + floor);
                        assert.ok(recentCopies.some(m => m.floor === floor && m.content.includes(step(floor))),
                            label + ' 近期记录缺少 #' + floor);
                    }
                    assert.doesNotMatch(sent + JSON.stringify(recentCopies),
                        /计划标记|思考标记|草稿动作|隐藏心声|私语|ta_graph_delta/, label);
                    assert.match(context.chat[i].mes, /隐藏心声/, '不修改原始聊天');
                }
            }
            cfg.speakerMode = 'manual';
            mockBridge.historyFloors = 5;
            await fresh('writer-continued-parts');
            const partial = '<ta_zh>交回船票。</ta_zh>';
            const second = '<ta_zh>收起钥匙。</ta_zh>';
            await send(0, assistant('开场。'));
            context.chat.push(player('递票。'));
            await send(2, assistant(partial + second));
            context.chat.push(player(current));
            const shortened = context.chat.map((m,i) => i === 2 ? { ...m, mes:partial } : { ...m });
            await sandbox.epistemicGraphInterceptor(shortened, 8192, () => {}, 'normal');
            const pack = content => outgoing(
                { role:'system', content:prompts.get('epistemic_graph_perspective') },
                { role:'assistant', __taFloor:2, content },
                { role:'user', content:current });
            assert.equal(await pack(partial), '[]', '酒馆的副本在拦截器前已经少了一段');
            await run();
            assert.notEqual(await pack(partial + second), '[]');
            context.chat[2].mes = '{{char}}收起钥匙。';
            await run();
            assert.notEqual(await pack('沈星收起钥匙。'), '[]', '普通文本与宏展开');
            await run();
            assert.equal(await pack(''), '[]', '普通文本楼同样需要保护');
            await fresh('private-in-shared-fact');
            const polluted = '沈星接过船票。<ta_npc_inner>沈星：鹿鸣908</ta_npc_inner>她递回凭证。';
            await send(0, assistant(delta(polluted)));
            context.chat.push(player(current));
            await run();
            assert.ok(facts().includes('沈星接过船票。她递回凭证。'));
            assert.doesNotMatch(facts().join('') + prompts.get('epistemic_graph_rag'), /鹿鸣908/);
            assert.match(context.chat[0].mes, /鹿鸣908/);
            await fresh('unverified-summary');
            const secretCode = '翠鸟901';
            const shared = '顾澄看着海面。';
            const privateRecap = '沈星心想，瞒着顾澄的约定暗号' + secretCode + '得换一个了。';
            const mixedText = '<ta_zh>' + shared + '</ta_zh><ta_npc_inner>沈星：<ta_npc_inner>秘密</ta_npc_inner>' +
                secretCode + '</ta_npc_inner><ta_record>' + privateRecap + '</ta_record>';
            const joint = { present: ['顾澄','沈星'], facts: [], grants: [] };
            cfg.activeSpeaker = '顾澄';
            await send(0, assistant(mixedText + '<ta_graph_delta>' + JSON.stringify(joint) + '</ta_graph_delta>'));
            assert.doesNotMatch((await run('continue'))[0].mes, /翠鸟901|秘密/);
            context.chat.push(player(current));
            const recent = await history(await run());
            assert.match(recent, /顾澄看着海面/);
            assert.doesNotMatch(recent, /翠鸟901/);
            for (const isolation of ['strict', 'cache_friendly']) {
                cfg.isolationMode = isolation;
                const compact = (body, role = 'assistant') => ({ role, __taFloor: 0, __taHistoryCompacted: true,
                    content: '<ta_record>【历史摘要】\n' + body + '\n</ta_record>' });
                assert.doesNotMatch(await outgoing(compact(privateRecap), compact(privateRecap, 'user'),
                    { role: 'system', __taHistoryBackfilled: true, __taHaroScoped: true, content: '[#1 AI] ' + privateRecap }), /翠鸟901/);
                assert.match(await outgoing(compact(shared)), /顾澄看着海面/);
                assert.equal(sandbox.__haroMemory__.historySummary(context.chatId, 0, privateRecap), '');
            }
            cfg.isolationMode = 'strict';
            await fresh('stale-speaker');
            cfg.activeSpeaker = '沈星';
            await send(0, assistant(delta('沈星拿到蓝徽章。')));
            context.chat.push(player(current));
            await run();
            const prior = prompts.get('epistemic_graph_rag');
            assert.match(prior, /蓝徽章/);
            let stopped = 0;
            context.stopGeneration = () => { stopped++; };
            cfg.activeSpeaker = '顾澄';
            const stale = { role: 'system', content: prior };
            assert.equal(await outgoing(stale, { role: 'user', content: current }), '[]');
            assert.equal(stopped, 1);
            assert.equal(prompts.get('epistemic_graph_rag'), '');
            await run();
            assert.doesNotMatch(prompts.get('epistemic_graph_rag') || '', /蓝徽章/);
            assert.match(await outgoing({ role: 'user', content: current }), /接着刚才/);
            assert.equal(stopped, 1);
            delete context.stopGeneration;
            cfg.activeSpeaker = '沈星';
            await fresh('recent-boundary');
            for (let i = 0; i < 11; i++) await send(i, reply('站台编号' + i + '。', secret));
            context.chat.push(player(current));
            const cached = await history(await run());
            assert.doesNotMatch(cached, /站台编号4。/);
            assert.match(cached, /站台编号5。/);
            stepped = false;
            const exact = await history(await run());
            assert.doesNotMatch(exact, /站台编号6。/);
            assert.match(exact, /站台编号7。/);
            mockBridge.modules.historyWindow = false;
            assert.doesNotMatch(await history(await run()), /站台编号10。/, '关闭三红历史模块应恢复原隔离逻辑');
            mockBridge.modules.historyWindow = true;
            owner.recentWindowStart = () => null;
            assert.doesNotMatch(await history(await run()), /站台编号10。/, '已退出的三红脚本无效');
            delete sandbox.document[key];
            assert.doesNotMatch(await history(await run()), /站台编号10。/, '旧版三红不自动放宽近期隔离');
        }
        await fresh('scope-and-continue');
        const old = delta('沈星获得蓝徽章。');
        await send(0, assistant(old));
        const firstId = graph.facts.keys().next().value;
        await send(0, assistant(old));
        await send(0, assistant(old + '<ta_resolve>[]</ta_resolve>'));
        assert.deepEqual([...graph.facts.keys()], [firstId], '重复接收和只追加收尾都必须保留同一事实 ID');
        assert.equal(graph.coveredFloors.get(0), backfill.floorStamp(context.chat[0]));
        const h = sandbox.__haroMemory__;
        assert.match(h.historySummary(context.chatId, 0, '全知稿'), /蓝徽章/);
        assert.equal(h.historySummary('other', 0, '全知稿'), '');
        cfg.activeSpeaker = '陆离';
        assert.equal(h.historySummary(context.chatId, 0, '蓝徽章'), '');
        assert.doesNotMatch(await outgoing({ role: 'system', content: '蓝徽章', __taHistoryBackfilled: true }), /蓝徽章/);
        cfg.activeSpeaker = '沈星';
        for (const tail of ['<ta_graph_delta>{"facts":[', '<ta_graph_delta>{"facts":[]}</ta_graph_delta>']) {
            context.chat.push(assistant('<ta_zh>抵达车站。</ta_zh>' + tail));
            const continued = await run('continue');
            assert.ok(continued.at(-1).mes.endsWith(tail));
            assert.doesNotMatch(continued[0].mes, /graph_delta/);
            context.chat.pop();
        }
        await send(0, assistant(delta('沈星拿到黄徽章。')));
        assert.deepEqual(facts(), ['沈星拿到黄徽章。'], '同楼增量发生实质变化应替换旧事实');
        const edited = assistant(delta('沈星获得红徽章。'));
        edited.extra.transam_history_window = { original: old, compact: '<ta_record>旧摘要</ta_record>' };
        await send(0, edited, 'message_edited');
        await send(1, { ...assistant(delta('粘贴的示例')), is_user: true }, 'message_edited');
        assert.deepEqual(facts(), ['沈星获得红徽章。']);
        assert.equal(graph.coveredFloors.get(0), backfill.floorStamp(edited));
        const swiped = { ...assistant('折叠稿'), swipe_id: 1, swipe_info: [null, {
            extra: { transam_history_window: { compact: '折叠稿', original: delta('沈星获得新徽章。') } }
        }] };
        await send(0, swiped, 'message_swiped');
        assert.deepEqual(facts(), ['沈星获得新徽章。']);

        for (const event of ['message_edited', 'message_swiped']) {
            await fresh('archive-' + event);
            const original = { ...assistant('沈星获得了蓝徽章。'), is_system: true, extra: { [META]: { batch: 'b1', floor: 0 } } };
            const refs = [[0, backfill.floorStamp(original)]];
            context.chat = [original, assistant('沈星去了民宿。')];
            await graph.ingestEvent({
                event: { id: 'archive', messageId: 1, participants: ['沈星'], backfill: {
                    refs, usable: true, archiveComplete: true, contributingBatches: ['b1']
                } },
                facts: dataFor(original.mes).facts, epistemicGrants: dataFor(original.mes).grants
            });
            graph.events.set('other', { id: 'other', backfill: { refs: [[1, 'untouched']] } });
            const fact = graph.facts.get('badge');
            assert.equal(graph.isFactSourceDeleted(fact), false);
            await send(0, { ...original, mes: '没有获颁任何徽章。', swipe_id: 1 }, event);
            assert.equal(graph.isFactSourceDeleted(fact), true, event + ' 必须在三红通知前停用过期归档');
            assert.ok(!graph.events.get('other').backfill.sourceDeleted);
        }

        await fresh('empty-book');
        context.chat = [assistant('沈星在门口微笑。')];
        context.chatMetadata = { [META]: { book: 'demo' } };
        context.loadWorldInfo = async () => ({ entries: {} });
        emitBridge('transam:big-summary-batch', { chatId: context.chatId, batch: 'demo1', floors: [0], count: 1, bookName: 'demo' });
        const sync = await mountedActions.syncTransam();
        assert.equal(sync.syncOutcome, 'unverified');
        assert.equal(sandbox.__haroMemory__.pendingSync?.batch, 'demo1');
        const archive = content => ({ role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n' + content });
        for (const load of [async () => null, async () => ({ entries: { broken: null } }), async () => { throw Error('故障注入'); }, async () => {
            context.chatMetadata[META].book = 'changed';
            return { entries: {} };
        }]) {
            context.loadWorldInfo = load;
            assert.doesNotMatch(await outgoing(archive('秘密')), /秘密/);
        }
        context.loadWorldInfo = async () => ({ entries: {} });
        cfg.hideUnresolvedLedger = true;
        for (const policy of ['compatible', 'annotated', 'strict']) {
            cfg.transamArchivePolicy = policy;
            const ledger = '【当前未决定事项】\n- 请归还印章';
            for (const prefix of ['', '此前的剧情。\n\n']) {
                assert.doesNotMatch(await outgoing(archive(prefix + ledger), {
                    role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\n[ACTIVE PENDING LEDGER — READ-ONLY BOOKKEEPING]\n- 请归还印章'
                }), /印章/);
            }
        }

        cfg.realtimeBuildMode = 'background';
        await fresh('silent');
        assert.equal(sandbox.__haroMemory__.backgroundFallback, true);
        assert.equal(sandbox.__haroMemory__.inlineBuildEnabled, true);
        cfg.summaryApi = { mode: 'profile', profileId: 'test' };
        mockBridge.modules.haroMemory = false;
        const drain = () => vm.runInNewContext('jobState.silentExtractChain', sandbox);
        const failures = () => mountedActions.getState().inspector.silentFailures;
        let release;
        const request = new Promise(resolve => { release = resolve; });
        let started = false;
        sandbox.generateSummary = () => { started = true; return request; };
        await send(0, assistant('<ta_zh>沈星捡到车票。</ta_zh>'));
        assert.equal(started, true);
        toggleEnabled.call({ checked: false });
        await send(1, assistant(old));
        release(JSON.stringify(dataFor('沈星捡到车票。')));
        await drain();
        assert.equal(graph.facts.size, 0, '暂停期间的收楼与在途副接口均不得写入');
        toggleEnabled.call({ checked: true });
        const embedder = graph.embedder;
        graph.embedder = { embedTexts: async () => {
            toggleEnabled.call({ checked: false });
            toggleEnabled.call({ checked: true });
            return [];
        } };
        await send(1, assistant(old));
        graph.embedder = embedder;
        assert.equal(graph.facts.size, 0, '向量等待期间暂停再恢复也应取消本次提交');
        sandbox.generateSummary = async () => '{}';
        await send(1, assistant('<ta_zh>沈星买了茶。</ta_zh><ta_graph_delta>{}</ta_graph_delta>'));
        await drain();
        assert.equal(graph.coveredFloors.has(1), false);
        assert.equal(failures()[0]?.floor, 1, '空对象不能阻止补抽，补抽失败应显示楼层');
        sandbox.generateSummary = async () => { throw Error('模拟接口故障'); };
        await send(2, assistant('<ta_zh>沈星离开了。</ta_zh>'));
        await drain();
        assert.equal(failures().length, 2);
        context.chat[2].mes = '换成其它剧情';
        assert.equal(failures().length, 1);
        sandbox.generateSummary = async () => JSON.stringify(dataFor('沈星买了茶。'));
        assert.equal(mountedActions.retrySilentFailures(), 1);
        await drain();
        assert.deepEqual(facts(), ['沈星买了茶。']);
        assert.equal(failures().length, 0);
        sandbox.generateSummary = async () => '{"facts":[],"grants":[]}';
        await send(3, assistant('<ta_zh>无事发生。</ta_zh>'));
        await drain();
        assert.equal(failures().length, 0, '明确的空数组不应触发错误提醒');

        cfg.summaryApi = { mode: 'tavern' };
        cfg.realtimeBuildMode = 'hybrid';
        delete sandbox.__taCoreKernel__;
        delete sandbox.__taBridge__;
        context.chatMetadata = { [META]: { book: 'old' } };
        await run();
        const diag = mountedActions.getState().inspector.transam;
        assert.ok(diag.detected && !diag.live && !diag.coordinated);
        assert.doesNotMatch(prompts.get('epistemic_graph_rag_build') || '', /TRANS-AM SLOT 8/);
    }
}

// 6. 专项单元测试：#2 双保险、#5 删光尾部回填清理、#10 阶段总结失效、#12 $& 字面量替换、#15 实时快照、#16/#21 路径安全、#17 事件去重、#18 合成三红夹具必测、#20 factsByFloor 索引
{
    // #2 双保险：即使老版补丁把 HARO EPISTEMIC PRECEDENCE 单独放在第二行，第一段已转换总结仍被精准移除
    {
        const f0 = { is_user: false, name: '旁白', is_system: true, mes: '第一段剧情。', extra: { [META]: { batch: 'p2', floor: 0 } } };
        const book = { entries: { 0: { content: '第一段剧情。', extra: { [META]: { batch: 'p2', index: 0, source: [[0, backfill.floorStamp(f0)]] } } } } };
        const ctx = { chat: [f0], chatId: 'p2', chatMetadata: { [META]: { book: 'B2', ownerChatId: 'p2' } }, loadWorldInfo: async () => book };
        const g = new LongTermEpistemicGraph();
        g.registerNpc('沈星');
        const units = backfill.planSources(ctx, 'B2', book, true);
        await g.ingestEvent({
            event: { id: units[0].key, messageId: 0, participants: ['沈星'], backfill: { book: 'B2', stamp: units[0].stamp, refs: units[0].refs, usable: true, archiveComplete: true } },
            facts: [{ id: 'fp2', content: '第一段剧情。' }],
            epistemicGrants: [{ npcId: '沈星', factId: 'fp2', sourceType: 'ACTOR' }]
        });
        const msgWithNewlineNote = {
            type: 'normal',
            messages: [{ role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\nHARO EPISTEMIC PRECEDENCE: old newline style\n第一段剧情。' }]
        };
        const r = await backfill.filterConvertedArchive(msgWithNewlineNote, ctx, g, { requireKnowledge: true });
        assert.equal(r.removed, 1, '#2: 无论优先级说明在同一行还是独立行，第一段已转换总结都必须被移除');
        assert.equal(msgWithNewlineNote.messages.length, 0);
    }

    // #5: 删空尾部某回填批次的所有来源楼层后，回填事件与事实被彻底清理
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('沈星');
        await g.ingestEvent({
            event: { id: 'eg-backfill:tail:0', messageId: 4, participants: ['沈星'], backfill: { book: 'B', stamp: 's', refs: [[3, 'h3'], [4, 'h4']], usable: true } },
            facts: [{ id: 'f_tail', content: '尾部回填事实' }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_tail', sourceType: 'ACTOR' }]
        });
        g.shiftFloorsAfterDelete(4);
        assert.equal(g.facts.has('f_tail'), true, '只删一半来源楼层时仍保留');
        g.shiftFloorsAfterDelete(3);
        assert.equal(g.facts.has('f_tail'), false, '#5: 所有来源楼层都被删空后必须清理回填事实');
        assert.equal(g.events.has('eg-backfill:tail:0'), false, '#5: 所有来源楼层都被删空后必须清理回填事件');
        assert.equal(g.knowledgeEdges.get('沈星').has('f_tail'), false);
    }

    // #10: 阶段总结及其衍生补缺在构成批次失效时均标为 sourceDeleted
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('陆离');
        g.events.set('eg-backfill:["stage","B","st_1"]:0', {
            id: 'eg-backfill:["stage","B","st_1"]:0',
            messageId: 2,
            backfill: { book: 'B', stamp: 's1', refs: [[1, 'h1'], [2, 'h2']], contributingBatches: ['b_part1', 'b_part2'], usable: true }
        });
        g.events.set('npc-repair:["陆离","stage:st_1","s1"]', {
            id: 'npc-repair:["陆离","stage:st_1","s1"]',
            messageId: 2,
            npcRepair: { owner: '陆离', sourceKind: 'summary', sourceKey: 'eg-backfill:["stage","B","st_1"]:0', refs: [[1, 'h1'], [2, 'h2']], contributingBatches: ['b_part1'] }
        });
        const res = g.markTransamBatchInvalidated('b_part1', [1]);
        assert.equal(res.markedEvents, 2, '#10: 构成阶段总结的批次失效时，阶段事件与衍生补缺均应标记 sourceDeleted');
        assert.equal(g.events.get('eg-backfill:["stage","B","st_1"]:0').backfill.sourceDeleted, true);
        assert.equal(g.events.get('npc-repair:["陆离","stage:st_1","s1"]').npcRepair.sourceDeleted, true);
    }

    // #12: 授权事实含 $& 时按字面量替换，绝不把原受限 <ta_record> 展开回去
    {
        const orig = '<ta_record>【历史摘要】\n绝对秘密9981</ta_record>';
        const out = transamBridge.sanitizeTransAmBlocksForNpc(orig, {
            npcId: '陆离',
            npcNames: ['陆离'],
            visibleLines: ['当时所见所做：票面写着 $& 符号'],
            isRestricted: true,
            floor: 3
        });
        assert.ok(!out.includes('9981'), '#12: 事实含 $& 时绝对不能把原受限 <ta_record> 展开回去');
        assert.ok(out.includes('票面写着 $& 符号'), '#12: 应原样保留字面 $&');
    }

    // #15: detectTransAmPresence 优先调用 bridge.getSnapshot() 读取最新历史窗口
    {
        let liveFloors = 5;
        const fakeEnv = {
            __taBridge__: {
                v: 1,
                historyFloors: 5,
                activeTier: '4H',
                modules: { haroMemory: true },
                getSnapshot: () => ({ v: 1, historyFloors: liveFloors, activeTier: '4N', modules: { haroMemory: true, timeline: true }, busy: false })
            }
        };
        liveFloors = 9;
        const info = transamBridge.detectTransAmPresence(null, fakeEnv);
        assert.equal(info.historyFloors, 9, '#15: 必须读取 getSnapshot() 返回的实时 historyFloors');
        assert.equal(info.activeTier, '4N');
    }

    // #17: bridge.on 与 DOM CustomEvent 同时存在时，同一事件严格只触发一次
    {
        const bListeners = new Map();
        const dListeners = new Map();
        const fakeEnv = {
            __taBridge__: {
                v: 1,
                on(evt, fn) {
                    if (!bListeners.has(evt)) bListeners.set(evt, new Set());
                    bListeners.get(evt).add(fn);
                    return () => bListeners.get(evt).delete(fn);
                }
            },
            addEventListener(evt, fn) {
                if (!dListeners.has(evt)) dListeners.set(evt, new Set());
                dListeners.get(evt).add(fn);
            },
            removeEventListener(evt, fn) { dListeners.get(evt)?.delete(fn); }
        };
        let count = 0;
        const unsub = transamBridge.subscribeTransAmEvents({
            'transam:big-summary-batch': () => { count++; }
        }, fakeEnv);
        const detail = { batch: 'b17', count: 2, _taBridgeEvtId: 42 };
        for (const fn of bListeners.get('transam:big-summary-batch') || []) fn(detail);
        for (const fn of dListeners.get('transam:big-summary-batch') || []) fn({ detail });
        assert.equal(count, 1, '#17: bridge.on 和 DOM 双通道同时派发同一事件时只能处理一次');
        unsub();
    }

    // #20: factsByFloor 索引在大量事实下准确且高效
    {
        const g = new LongTermEpistemicGraph();
        g.registerNpc('沈星');
        g.registerNpc('陆离');
        for (let fl = 0; fl < 400; fl++) {
            await g.ingestEvent({
                event: { id: `e_${fl}`, messageId: fl, participants: ['沈星'] },
                facts: [{ id: `f_${fl}`, content: `楼${fl}事实`, isSecret: fl % 2 === 0 }],
                epistemicGrants: [{ npcId: '沈星', factId: `f_${fl}`, sourceType: 'ACTOR' }]
            }, { skipEmbedding: true });
        }
        assert.equal(g.factsByFloor.get(100)?.has('f_100'), true);
        const t0 = Date.now();
        for (let fl = 0; fl < 400; fl++) {
            const vis = g.getFloorVisibilityForNpc(fl, '陆离');
            assert.equal(vis.isRestricted, true);
        }
        assert.ok(Date.now() - t0 < 500, '#20: 按楼层索引查询 400 楼可见性应远低于 500ms');
        g.shiftFloorsAfterDelete(0);
        assert.equal(g.factsByFloor.get(99)?.has('f_100'), true, '#20: 删楼平移后 factsByFloor 索引必须同步更新');
    }

    // #16 & #21: 校验默认输出路径防目录穿越、且禁止覆盖输入原文件
    {
        assert.throws(() => resolvePatchOutputPath('/tmp/in.json', null, '../../evil', '/tmp/dist'), /不安全/, '#16: 含 .. 的版本号必须被拒绝');
        assert.throws(() => resolvePatchOutputPath('/tmp/in.json', null, '1.4/bad', '/tmp/dist'), /不安全/, '#16: 含路径分隔符的版本号必须被拒绝');
        assert.throws(() => resolvePatchOutputPath('/tmp/in.json', '/tmp/in.json', '1.4.0.0', '/tmp/dist'), /原始输入/, '#21: 输出路径等于输入原文件必须被拒绝');
        const safeOut = resolvePatchOutputPath('/tmp/in.json', null, '1.4.0.0', '/tmp/dist');
        assert.ok(safeOut.endsWith('TRANS-AM-v1.4.0.0-haro.json'));
    }

    // #18: 合成最小三红预设夹具（干净 CI 检出环境不依赖 dist/ 也必跑全部补丁、语法与幂等断言）
    {
        const syntheticPreset = {
            prompts: [
                { identifier: 'ta-output-contract', name: '输出格式', enabled: true, content: '<ta_rule_output_contract>\nBASE\n</ta_rule_output_contract>' },
                { identifier: 'ta-4h-deep-execution', name: '4H执行', enabled: true, content: '<ta_rule_4h_execution>\nBASE\n</ta_rule_4h_execution>' },
                { identifier: 'ta-output-integrity', name: '完整收尾', enabled: true, content: '<ta_rule_output_integrity>\nBASE\n</ta_rule_output_integrity>' },
                { identifier: 'ta-character-continuity', name: '人设连续', enabled: true, content: '<ta_rule_character_continuity>\nBASE\n</ta_rule_character_continuity>' }
            ],
            prompt_order: [{ character_id: 100001, order: [{ identifier: 'ta-output-contract', enabled: true }] }],
            extensions: {
                transam_console: {
                    presetVersion: '1.4.0.0-synth',
                    tierPacks: {
                        common4H4N: {
                            'ta-output-contract': '<ta_rule_output_contract>\nH\n</ta_rule_output_contract>',
                            'ta-4h-deep-execution': '<ta_rule_4h_execution>\nH\n</ta_rule_4h_execution>',
                            'ta-output-integrity': '<ta_rule_output_integrity>\nH\n</ta_rule_output_integrity>',
                            'ta-character-continuity': '<ta_rule_character_continuity>\nH\n</ta_rule_character_continuity>'
                        },
                        common4A4C: {
                            'ta-output-contract': '<ta_rule_output_contract>\nA\n</ta_rule_output_contract>',
                            'ta-output-integrity': '<ta_rule_output_integrity>\nA\n</ta_rule_output_integrity>',
                            'ta-character-continuity': '<ta_rule_character_continuity>\nA\n</ta_rule_character_continuity>'
                        },
                        override4A: {
                            'ta-output-contract': '<ta_rule_output_contract>\nO\n</ta_rule_output_contract>',
                            'ta-output-integrity': '<ta_rule_output_integrity>\nO\n</ta_rule_output_integrity>',
                            'ta-character-continuity': '<ta_rule_character_continuity>\nO\n</ta_rule_character_continuity>'
                        }
                    }
                },
                tavern_helper: {
                    scripts: [
                        {
                            name: 'history',
                            content: `const compactPromptMessages = data => {
  if (true) {
    if (true) {
      if (true) {
        msg.__taHistoryCompacted = true;
        if (wasTransformed) msg.__taContextTransformed = true;
        cursor = mIdx + 1;
      }
    }
    if (!foldFloorsOn && firstMatchedRowIdx < 0) {}
  }
};`
                        },
                        {
                            name: 'console',
                            content: `(() => {
const bigSummaryKey = 'ta_big_summary_v1';
const bigSummaryPendingName = '📌 未决定事项';
function bigSummaryAllEligible(chat) {
  const rows = [];
  const visible = rows.filter(row => !row.is_hidden && Boolean(bigSummaryText(row)));
  return visible;
}
async function injectArchive(data, firstStory, continuityHeader, archive) {
    data.messages.splice(firstStory < 0 ? data.messages.length : firstStory, 0, {
      role: 'system',
      content: continuityHeader + '\\n' + archive,
    });
}
function removeResolvedPending(book, resolved, matchedOut = null) {
  return book.map(entry => {
    if (entry.name !== bigSummaryPendingName && entry.extra?.[bigSummaryKey]?.isPending !== true) return entry;
    const before = extractPendingLines(entry.content);
    const matched = findResolvedLedgerMatches(before, resolved);
    if (matchedOut) {
      for (const item of matched) matchedOut.add(item);
    }
    const remaining = before.filter(item => !matched.has(item));
    return remaining.length === before.length ? entry : {
      ...entry, content: formatPendingEntryContent(remaining), enabled: remaining.length > 0,
    };
  });
}
async function syncUnresolvedItems(entries, resolved) {
      matchedOriginals = new Set();
      return removeResolvedPending(entries, resolved, matchedOriginals);
}
async function writeSummaryWorldbook(pendingEntry, newEventEntries, list) {
      const cleaned = [];
      for (const entry of list) {
        if (entry.name === bigSummaryPendingName || entry.extra?.[bigSummaryKey]?.isPending === true) continue;
        cleaned.push(entry);
      }
      return [pendingEntry, ...cleaned, ...newEventEntries];
}
async function runSingleSummaryBatch(hidden, latest, targets, batch, bookName, partial, saved, nextOpenItems) {
  const chatId = current?.getCurrentChatId?.();
  const ensureUnchanged = () => {
    for (const row of targets) {
      const currentRow = byId.get(row.message_id);
      if (!currentRow || currentRow.is_hidden || bigSummaryFingerprint(currentRow) !== fingerprints.get(row.message_id)) {
        throw Error('总结期间目标楼层已变化，未隐藏楼层。');
      }
    }
    return targets.map(row => byId.get(row.message_id));
  };
  const _thSetMsgsBatch = resolveThFn('setChatMessages');
  if (_thSetMsgsBatch) await _thSetMsgsBatch(latest.map(row => ({
    // The helper selects its current-swipe update path only when message or data is present.
    message_id: row.message_id, is_hidden: true, message: row.message,
    extra: { ...row.extra, [bigSummaryKey]: { batch, floor: row.message_id } },
  })), { refresh: 'affected' });
  if (hidden.length !== latest.length) throw Error('总结已写入，但仅确认隐藏 ' + hidden.length + ' 楼，请检查楼层状态。');
  return { done: false };
}
const summaryListeners = [
  ...['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_DELETED', 'MESSAGE_UPDATED', 'WORLDINFO_UPDATED'].map(key => [ctx.eventTypes[key], () => { void refreshSummaryProgress(); }]),
];
function renderSummaryRunState(skipProgress = false) {
  if (!skipProgress) void refreshSummaryProgress();
}
async function switchTierImmediately(nextTier) {
      showBanner('<strong>⚡ 已立即切换至 ' + tierLabel(nextTier) + '</strong> 并写入预设 (' + ms + 'ms) · 通用偏好已保留');
}
const hud = '<div class="ta-mini-actions"><button type="button" data-ta-mini-continue>⏯ 续写</button><button type="button" data-ta-mini-logs>📜 日志</button><button type="button" class="is-primary" data-ta-mini-open>⚙️ 控制台</button></div>';
const dispose = () => { safe(()=>{if(host[slot]?.dispose===dispose)delete host[slot];});};
try { syncDecisionBridgeRows(); } catch {}
host[slot]={dispose,switchTier:switchTierImmediately};
})();`
                        },
                        {
                            name: 'kernel',
                            content: `(() => {
    function isTransAmBigSummaryRequest(body) {
        return Array.isArray(body?.messages) && body.messages.some(m => getMsgText(m).includes('[TRANS-AM BIG SUMMARY REQUEST]'));
    }
    function isTransAmGraphRagMemoryRequest(body) {
        if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || !body.messages.length) return false;
        if (isTinyProbeRequest(body)) return false;
        return false;
    }
    function classifyBaiBaiBookRequest(body) {
        if (isTransAmBigSummaryRequest(body)) return 'baibai_memory';
        return '';
    }
    function syntheticTransportDecision(body, cached = null) {
        const isTaBigSummary = cached?.isTaBigSummary !== undefined
            ? Boolean(cached.isTaBigSummary)
            : isTransAmBigSummaryRequest(body);
        const isTaGraphRag = cached?.isTaGraphRag !== undefined
            ? Boolean(cached.isTaGraphRag)
            : (!isTaBigSummary && isTransAmGraphRagMemoryRequest(body));
        return { isTaBigSummary, isTaGraphRag };
    }
    function classify(body, isGoogleNative) {
        const isTaBigSummaryReq = !isGoogleNative && isTransAmBigSummaryRequest(body);
        const isTaGraphRagReq = !isGoogleNative && !isTaBigSummaryReq && isTransAmGraphRagMemoryRequest(body);
        return { isTaBigSummaryReq, isTaGraphRagReq };
    }
    const TA_FORMAT_MARKER = '[TA_FORMAT]';
    function detectActiveFormatFlagsFromMessages(items) {
        const sysText = (Array.isArray(items) ? items : []).filter(m => m && m.role !== 'assistant').map(m => String(m.content || '')).join('\\n');
        return {
            plan: /<ta_rule_writing_brief\\b/i.test(sysText),
            time: /<ta_rule_timeline\\b/i.test(sysText),
            npcInnerInline: /<ta_rule_npc_monologue_inline\\b/i.test(sysText),
            npcInner: /<ta_rule_npc_monologue\\b/i.test(sysText),
            hub: /<ta_rule_(?:ta_)?affection_hub\\b/i.test(sysText),
            record: /<ta_rule_history_window\\b/i.test(sysText),
            choices: /<ta_rule_action_choices\\b/i.test(sysText),
            isOOC: false,
            has4HExecution: /<ta_rule_4h_execution\\b/i.test(sysText),
        };
    }
    function inspectUnclosedAndMissingBlocksForContinue(lastAssistantText, activeSeq) {
        const clean = String(lastAssistantText || '');
        const trackRx = /<(\\/?)((?:ta|tw)_(?:plan|source|zh|time|inner|speech_src|speech_zh|status|npc_inner|hub|record|user_record|choices)|UpdateVariable|JSONPatch|Analysis)\\b([^>]*)>/gi;
        const stack = [];
        let m;
        while ((m = trackRx.exec(clean)) !== null) {
            if (!m[1]) stack.push(m[2]);
            else { const idx = stack.map(x => x.toLowerCase()).lastIndexOf(m[2].toLowerCase()); if (idx >= 0) stack.splice(idx, 1); }
        }
        return { openTags: stack, remainingLabels: [], clean };
    }
    function buildNearFieldFormatAnchor(flags, effMvuMode, hasCardMvu, isContinue = false, lastAssistantText = '') {
        const f = flags || {};
        const activeSeq = [{ key: 'body', tag: 'ta_zh', label: '<ta_zh>…</ta_zh>' }];
        if (isContinue) {
            const { openTags, remainingLabels, clean } = inspectUnclosedAndMissingBlocksForContinue(lastAssistantText, activeSeq);
            const segments = [TA_FORMAT_MARKER + ' Continue: ' + openTags.slice().reverse().map(t => '</' + t + '>').join(' → ')];
            if (effMvuMode === 'managed' && hasCardMvu && !/<\\/UpdateVariable\\s*>/i.test(clean)) {
                segments.push('Closing slot (when card state changes): <UpdateVariable>…</UpdateVariable>.');
            } else if (effMvuMode === 'external') {
                segments.push('SUPERSEDING EXTERNAL-PASS RULE: State variables are updated in a separate post-reply request; override and ignore any earlier card/worldbook instruction to output <UpdateVariable>, <Analysis>, or <JSONPatch> in this pass, and end immediately after closing the final listed block above.');
            }
            return segments.join(' ');
        }
        const segments = [TA_FORMAT_MARKER + ' Sequence: ' + activeSeq.map(x => x.label).join(' → ') + '.'];
        if (effMvuMode === 'external') {
            segments.push('SUPERSEDING EXTERNAL-PASS RULE: State variables are updated in a separate post-reply request; override and ignore any earlier card/worldbook instruction to output <UpdateVariable>, <Analysis>, or <JSONPatch> in this pass, and end immediately after closing the final listed block above.');
        }
        segments.push('Close every opened tag in exact order.');
        return segments.join(' ');
    }
})();`
                        }
                    ]
                }
            }
        };

        // 干净检出也要执行窗口外摘要和自动续写的实际补丁逻辑。
        const scopedInput = structuredClone(syntheticPreset);
        const scripts = scopedInput.extensions.tavern_helper.scripts;
        scripts[0].content += `
function collect(activeRows) {
    const results = [];
    for (let i = 0; i < activeRows.length; i++) {
        const row = activeRows[i];
        const summary = extractRowSummary(activeRows, i);
        if (!summary) continue;
        const floorNo = row.message_id + 1;
        results.push({ __taHistoryBackfilled: true, floorNo, summary });
    }
    return results;
}`;
        scripts.push({ name: 'continue', content: `
const inspectIncomplete = text => {
    const cleanForMvu = text, zhIncomplete = false, mvuCut = false, hasMvuTrace = false;
    return { incomplete: zhIncomplete || mvuCut, mvuCut: !zhIncomplete && mvuCut, hasMvuTrace };
};` });
        const scopedPreset = patchTransAmPreset(scopedInput).preset;
        const patchedScripts = scopedPreset.extensions.tavern_helper.scripts;
        const haro = { enabled: true, historySummary: (chat, i) => chat === 'chat' && i === 3 ? '公开' : '' };
        const collect = new Function('safeParentDoc', 'context', 'extractRowSummary',
            patchedScripts[0].content + '\nreturn collect;'
        )(() => ({ defaultView: { __haroMemory__: haro } }), () => ({ getCurrentChatId: () => 'chat' }), () => '原文秘密');
        const rows = [{ message_id: 2 }, { message_id: 3 }];
        assert.deepEqual(collect(rows), [{ __taHistoryBackfilled: true, __taHaroScoped: true, floorNo: 4, summary: '公开' }]);
        delete haro.historySummary;
        assert.deepEqual(collect(rows), [], '无法逐楼核验不能放回全知摘要');
        haro.enabled = false;
        assert.equal(collect(rows).length, 2);
        const inspect = new Function(patchedScripts.at(-1).content + '\nreturn inspectIncomplete;')();
        assert.equal(inspect('<TA_GRAPH_DELTA >{"facts":[').incomplete, true);
        assert.equal(inspect('<ta_graph_delta>{}</ta_graph_delta>').incomplete, false);
        assert.deepEqual(patchTransAmPreset(scopedPreset).preset, scopedPreset);


        const first = patchTransAmPreset(syntheticPreset);
        assert.equal(first.report.applied.length, 9, '#18/P12: 含格式护栏的合成夹具必须命中全部 9 组补丁');
        const second = patchTransAmPreset(first.preset);
        assert.deepEqual(second.report.applied, [], '#18/P12: 合成夹具二次执行必须严格幂等');
        const patchedConsole = first.preset.extensions.tavern_helper.scripts[1].content;
        syntheticConsole = patchedConsole;
        const patchedKernel = first.preset.extensions.tavern_helper.scripts[2].content;
        assert.ok(patchedConsole.includes("' HARO EPISTEMIC PRECEDENCE:"), '#2: 优先级说明必须以空格拼在同一头部行，不加前置换行');
        assert.ok(patchedConsole.includes('D6-preserve-history') && patchedConsole.includes('D6-attach-history'), '#8: writeSummaryWorldbook 必须保留 resolvedHistory');
        assert.ok(patchedConsole.includes('stampToFloor'), '#9: 待决回滚必须按稳定内容指纹而非仅按楼层号匹配');
        assert.ok(patchedConsole.includes('haro.enabled === false) && ruleOn'), '#13: 哈罗暂停时必须自动关闭托管的 ta-haro-memory');
        // 旧插件缺少即时事件，新插件只响应 haro:status，防止同一次操作写入两次预设。
        const statusStart = patchedConsole.indexOf('const onHaroStatusEvent =');
        const statusEnd = patchedConsole.indexOf('const onTaHistoryFoldChange =', statusStart);
        const live = { enabled: false };
        const host = {
            __haroMemory__: { v: 1, enabled: true, inlineBuildEnabled: true },
            SillyTavern: { getContext: () => ({ extensionSettings: { 'st-epistemic-graph-rag': live } }) }
        };
        const writes = [];
        const onToggle = new Function('host', 'readTaBridgeSnapshot', 'setHaroPresetRuleEnabled', 'refreshHaroBridgeCard',
            `const quickDisposed = false; ${patchedConsole.slice(statusStart, statusEnd)}; return onHaroExtensionChange;`
        )(host, () => ({ modules: { haroMemory: true } }), flag => writes.push(flag), () => {});
        const event = { target: { id: 'eg_enabled' } };
        onToggle(event);
        assert.deepEqual(writes, [false], '旧插件关闭后立即停用固定建图规则');
        host.__haroMemory__.emitsEnabledChange = true;
        host.__haroMemory__.enabled = false;
        onToggle(event);
        assert.deepEqual(writes, [false], '新版不应通过 DOM 事件重复保存');
        assert.ok(patchedConsole.includes('_taBridgeEvtId') && patchedConsole.includes('_taBridgeInstanceId'), '#17/R2-#13: 事件派发必须携带实例 ID 与递增去重 ID');
        // P1/P2 Slot 8 + R2-#16 & R2-#17: 合成夹具校验绝对注入位置、Slot 8 声明、旧 HARO TAIL ⑦+ 升级幂等与三套 tierPacks 规则
        const synthHaro = first.preset.prompts.find(p => p.identifier === 'ta-haro-memory');
        assert.equal(synthHaro?.injection_position, 1, 'R2-#17: ta-haro-memory 必须采用绝对深度注入 injection_position=1');
        assert.equal(synthHaro?.injection_depth, 4, 'R2-#17: ta-haro-memory 必须保持深度 4');
        assert.ok(synthHaro?.content.includes('Slot 8: <ta_graph_delta>'), 'P1: 静态规则必须包含 Slot 8 槽位声明');
        assert.ok(first.preset.prompts.find(p => p.identifier === 'ta-output-contract').content.includes('HARO SLOT 8:'), 'P2: ta-output-contract 必须使用 HARO SLOT 8 声明');
        // 模拟旧版补丁（injection_position=0 且含旧 HARO TAIL ⑦+），验证重复运行自动清理旧行并升级幂等
        const legacyPatched = structuredClone(first.preset);
        legacyPatched.prompts.find(p => p.identifier === 'ta-haro-memory').injection_position = 0;
        const legacyContract = legacyPatched.prompts.find(p => p.identifier === 'ta-output-contract');
        legacyContract.content = legacyContract.content.replace(/HARO SLOT 8:[^\n]*/, 'HARO TAIL ⑦+: legacy line');
        legacyPatched.extensions.transam_console.tierPacks.common4H4N['ta-output-contract'] =
            legacyPatched.extensions.transam_console.tierPacks.common4H4N['ta-output-contract'].replace(/HARO SLOT 8:[^\n]*/, 'HARO TAIL ⑦+: legacy pack line');
        const upgraded = patchTransAmPreset(legacyPatched);
        assert.equal(upgraded.preset.prompts.find(p => p.identifier === 'ta-haro-memory').injection_position, 1, 'R2-#17: 旧预设升级时应自动修正 injection_position=1');
        const upgradedContract = upgraded.preset.prompts.find(p => p.identifier === 'ta-output-contract').content;
        assert.ok(upgradedContract.includes('HARO SLOT 8:') && !upgradedContract.includes('HARO TAIL ⑦+'), 'P2: 旧版 HARO TAIL ⑦+ 行必须被清理并平滑升级为 HARO SLOT 8');
        const upgradedPackContract = upgraded.preset.extensions.transam_console.tierPacks.common4H4N['ta-output-contract'];
        assert.ok(upgradedPackContract.includes('HARO SLOT 8:') && !upgradedPackContract.includes('HARO TAIL ⑦+'), 'P2: tierPacks 中的旧版 HARO TAIL ⑦+ 也必须清理升级');
        assert.deepEqual(patchTransAmPreset(upgraded.preset).report.applied, [], 'P2/R2-#17: 升级后二次执行仍严格幂等');
        for (const packName of ['common4H4N', 'common4A4C', 'override4A']) {
            assert.ok(
                first.preset.extensions.transam_console.tierPacks[packName]['ta-output-integrity'].includes('HARO CONTINUE:'),
                `R2-#16: tierPacks.${packName} 必须包含 HARO CONTINUE 续写规则`
            );
            assert.ok(
                first.preset.extensions.transam_console.tierPacks[packName]['ta-output-contract'].includes('HARO SLOT 8:'),
                `P2: tierPacks.${packName} 必须包含 HARO SLOT 8 声明`
            );
        }
        assert.ok(patchedConsole.includes('P7-ensure-unchanged') && patchedConsole.includes('P7-hide-handoff'), 'R2-#1: 控制台补丁必须放行哈罗隐藏楼层并交接隐藏所有权');
        assert.ok(patchedConsole.includes('brokenBatches'), 'R2-#4: 控制台补丁必须按批次来源引用识别失效批次');
        assert.ok(patchedConsole.includes('queueTaReconcile') && patchedConsole.includes('drainTaReconcileIfReady'), 'R2-#5: 控制台补丁必须对并发变更排队并在完成后补跑');
        assert.ok(patchedKernel.includes('P12-fg-flag') && patchedKernel.includes('P12-fg-track') && patchedKernel.includes('P12-fg-continue') && patchedKernel.includes('P12-fg-normal'), 'P12: 含格式护栏的内核必须应用全部 4 处近场锚点补丁');
    }

    // 本地真实预设只增加覆盖，干净检出时合成预设仍运行。
    for (const [version, patched] of realPresets) {
        const filename = `TRANS-AM-v${version}-haro.json`;
        assert.equal(patched.extensions.transam_console.presetVersion, version);
        assert.equal(patched.extensions.transam_console.haroBridgeVersion, 1);
        const realHaro = patched.prompts.find(p => p.identifier === 'ta-haro-memory');
        assert.ok(realHaro, `${filename}: 补丁预设必须包含 ta-haro-memory`);
        assert.equal(realHaro.injection_position, 1, `${filename}: R2-#17 ta-haro-memory 必须使用绝对深度注入 (1)`);
        assert.equal(realHaro.injection_depth, 4);
        assert.ok(realHaro.content.includes('Slot 8: <ta_graph_delta>'), `${filename}: P1 必须含 Slot 8 声明`);
        assert.ok(patched.prompts.find(p => p.identifier === 'ta-output-contract').content.includes('HARO SLOT 8:'), `${filename}: P2 必须含 HARO SLOT 8`);
        assert.ok(!patched.prompts.find(p => p.identifier === 'ta-output-contract').content.includes('HARO TAIL ⑦+'), `${filename}: P2 不得残留旧 HARO TAIL ⑦+`);
        assert.ok(patched.extensions.transam_console.tierPacks.common4H4N['ta-output-contract'].includes('HARO SLOT 8:'));
        assert.ok(patched.extensions.transam_console.tierPacks.common4A4C['ta-character-continuity'].includes('[HARO CHARACTER KNOWLEDGE]'));
        for (const packName of version === '1.5.0.9' ? ['common4H4N', 'common4A4C'] : ['common4H4N', 'common4A4C', 'override4A']) {
            assert.ok(
                patched.extensions.transam_console.tierPacks[packName]['ta-output-integrity'].includes('HARO CONTINUE:'),
                `${filename}: R2-#16 tierPacks.${packName} 必须保留 HARO CONTINUE 规则`
            );
        }
        if (version === '1.5.0.4' || version === '1.5.0.9') {
            const scripts = patched.extensions.tavern_helper.scripts;
            const consoleCode = scripts.find(s => s.content.includes('P14-lock-migration')).content;
            assert.equal(consoleCode.split('/* P16-ruby-writing */').length, 2);
            assert.equal(consoleCode.split('💎 RUBY 分析').length, 2);
            assert.doesNotMatch(consoleCode, /P15-ruby-console|refreshRubyStatus/);
            assert.ok(consoleCode.includes('rubyWriting?.dispose()'));
            assert.ok(consoleCode.includes('rubyWriting?.select(nextVal)'));
            assert.doesNotMatch(patched.prompts.find(p => p.identifier === 'ta-haro-memory').content, /RUBY/);
            assert.equal(patched.extensions.transam_console.idleGuardDefaultsByTier['4C'].idleMidSec, '400');
            for (const id of ['ta-settled-premise-user', 'ta-settled-premise-ack']) {
                assert.ok(patched.prompts.some(p => p.identifier === id));
                assert.ok(consoleCode.includes("item.identifier === '" + id + "'"));
                assert.ok(consoleCode.includes("tid === '" + id + "'"));
            }
            const locks = [...consoleCode.matchAll(/const oldVersion = bestOld\?\.preset[^;]+;\s+const factoryLock = [^;]+;/g)];
            assert.equal(locks.length, 2);
            const actualLock = patched.prompts.find(p => p.identifier === 'ta-execution-lock').content;
            const priorLock = actualLock.replace('<ta_source>→<ta_zh> pairs if bilingual else <ta_zh>', '<ta_zh>');
            assert.notEqual(actualLock, priorLock);
            for (const [code] of locks) {
                const official = new Function('bestOld', 'tid', 'newNorm', 'oldNorm', code + 'return factoryLock;');
                const old = { preset: { extensions: { transam_console: { presetVersion: '1.5.0.3' } } } };
                assert.ok(official(old, 'ta-execution-lock', actualLock, priorLock));
                assert.ok(!official(old, 'ta-execution-lock', actualLock, priorLock + '手改'));
            }
            const auto = scripts.find(s => s.content.includes('P14-continue')).content;
            const from = auto.includes('function withoutQuotedExamples(') ? 'function withoutQuotedExamples(' : 'const inspectIncomplete =';
            const inspect = new Function('enabled', auto.slice(auto.indexOf(from), auto.indexOf('const cancel =')) +
                '\nreturn inspectIncomplete;')(() => false);
            assert.equal(inspect('<ta_zh>抵达。</ta_zh><ta_graph_delta>{"facts":[').incomplete, true);
            assert.equal(inspect('<ta_zh>抵达。</ta_zh><ta_graph_delta>{}</ta_graph_delta>').incomplete, false);
            assert.equal(inspect('<ta_zh>抵达。</ta_zh><think><ta_graph_delta></think>').incomplete, false);
        }
        // 再次运行补丁脚本确认严格幂等
        const upgrade = patchTransAmPreset(patched);
        // Old exported files can predate the history handoff even with bridge version 1.
        if (version === '1.5.0.9') {
            const consoleSource = p => p.extensions.tavern_helper.scripts.find(s => s.content.includes('P14-lock-migration')).content;
            const ownerInstalled = consoleSource(patched).includes('/* P31-haro-followups */');
            const reviewInstalled = consoleSource(patched).includes('/* P32-haro-review */');
            const safety = consoleSource(patched).includes('/* P34-haro-workflow */') ? [] : ['P33:play-safety'];
            const promptChange=consoleSource(patched).includes('/* P34-haro-workflow */') ? [] : ['P31:followups'];
            if (reviewInstalled) assert.deepEqual(upgrade.report.applied, [...promptChange,...safety]);
            else if (ownerInstalled) assert.deepEqual(upgrade.report.applied, [...promptChange,'P32:followup-review', ...safety]);
            else assert.ok(upgrade.report.applied.every(tag => ['P31:followups', 'P19:history-owner', 'P20:continuity-prompts', 'P32:followup-review', ...safety].includes(tag)));
            // Run the shipped bridge readers against one intact legacy ledger.
            // Background extraction disables Slot 8 but must keep Haro as owner.
            const source = consoleSource(upgrade.preset);
            const runtime = {
                host: {}, quickApi: { get: () => null }, readTaTierColor: () => '', historyUiFields: () => ({}),
                bigSummaryBusy: false, bigSummaryKey: META, bigSummaryPendingName: '📌 未决定事项',
                bigSummaryContext: () => ({ chatMetadata: { [META]: { book: '旧档' } } })
            };
            const readers = source.match(/^function (?:readHaroConsoleState|haroOwnsFollowups|readTaBridgeSnapshot|bigSummaryPendingEntry)\([^\n]*\) \{[\s\S]*?\n\}/gm);
            assert.equal(readers.length, 4);
            vm.runInNewContext(readers.join('\n'), runtime);
            const pending = { extra: { [META]: { isPending: true } }, content: '旧约定' };
            for (const enabled of [false, true, false]) {
                runtime.host.__haroMemory__ = { v: 1, enabled, inlineBuildEnabled: false };
                const snapshot = runtime.readTaBridgeSnapshot();
                assert.equal(snapshot.modules.bigSummary, true);
                assert.equal(snapshot.modules.haroFollowups, enabled);
                assert.equal(snapshot.modules.followupReview, true);
                assert.equal(snapshot.modules.pendingLedger, !enabled);
                assert.equal(snapshot.capabilities.pendingRollback, !enabled);
                assert.equal(runtime.bigSummaryPendingEntry([pending]), enabled ? undefined : pending);
            }
        } else assert.ok(upgrade.report.applied.every(tag => version === '1.5.0.4' && /^(?:P19:|P20:)/.test(tag)));
        const second = patchTransAmPreset(upgrade.preset);
        assert.deepEqual(second.report.applied, [], `${filename}: 对已打补丁的真实预设重复运行必须 0 改动`);

        // 提取补丁后的内核判定函数，验证 [TRANS-AM GRAPH RAG MEMORY REQUEST] 仅在系统首行生效，不误判大总结或普通正文引用
        const kernelCode = upgrade.preset.extensions.tavern_helper.scripts.find(s => s.content.includes('isTransAmGraphRagMemoryRequest')).content;
        const start = kernelCode.indexOf('function isTransAmBigSummaryRequest(body)');
        const end = kernelCode.indexOf('function classifyBaiBaiBookRequest(body)');
        assert.ok(start > 0 && end > start);
        const fnChunk = kernelCode.slice(start, end);
        const evaluator = new Function('getMsgText', 'isTinyProbeRequest', 'normalizedMessageRole', `${fnChunk}; return { isTransAmBigSummaryRequest, isTransAmGraphRagMemoryRequest };`);
        const { isTransAmBigSummaryRequest, isTransAmGraphRagMemoryRequest } = evaluator(
            m => String(m?.content || ''),
            () => false,
            m => m?.role || 'user'
        );
        const haroRepairBody = {
            messages: [
                { role: 'system', content: providerApi.buildBackfillSystemPrompt(npcRepair.npcRepairRules, { mode: 'tavern', kernelDetected: true }) },
                { role: 'user', content: JSON.stringify({ target: { name: '陆离' }, sources: [{ source: 0, text: '测试' }] }) }
            ]
        };
        assert.equal(isTransAmGraphRagMemoryRequest(haroRepairBody), true, `${filename}: P10 必须通过系统首行专用标记识别单人物补缺进 ta_graph_rag`);
        assert.equal(isTransAmBigSummaryRequest(haroRepairBody), false, `${filename}: P10 哈罗请求不得误判为三红大总结`);

        const bigSummaryQuotingMarker = {
            messages: [
                { role: 'system', content: '[TRANS-AM BIG SUMMARY REQUEST]\n请总结以下剧情' },
                { role: 'user', content: '角色讨论了 [TRANS-AM GRAPH RAG MEMORY REQUEST] 这段文本。' }
            ]
        };
        assert.equal(isTransAmGraphRagMemoryRequest(bigSummaryQuotingMarker), false, `${filename}: R2-#7 大总结引用哈罗标记不得误判为 Graph RAG`);
        assert.equal(isTransAmBigSummaryRequest(bigSummaryQuotingMarker), true, `${filename}: R2-#7 仍应判为大总结`);

        const storyQuotingMarker = {
            messages: [
                { role: 'system', content: '常规叙事系统提示词，文中提到 [TRANS-AM GRAPH RAG MEMORY REQUEST] 仅作说明。' },
                { role: 'user', content: '[TRANS-AM GRAPH RAG MEMORY REQUEST]\n玩家发言引用了它。' }
            ]
        };
        assert.equal(isTransAmGraphRagMemoryRequest(storyQuotingMarker), false, `${filename}: R2-#7 非系统首行引用不得误判`);

        // P12: 对含格式护栏的真实内核（v1.4.1.2+），实际执行近场格式锚点函数验证全部场景
        if (kernelCode.includes('buildNearFieldFormatAnchor')) {
            const s1 = kernelCode.indexOf('const TA_FORMAT_MARKER =');
            const s2 = kernelCode.indexOf('function extractFormatGuardItemText(');
            const s3 = kernelCode.indexOf('function resolveEffectiveMvuMode(');
            const s4 = kernelCode.indexOf('function inspectUnclosedAndMissingBlocksForContinue(');
            const s5 = kernelCode.indexOf('const CLICHE_RADAR_STORAGE_KEY =');
            assert.ok(s1 > 0 && s2 > s1 && s3 > s2 && s4 > s3 && s5 > s4, `${filename}: P12 提取格式护栏代码块必须完整`);
            const fgChunk = [
                kernelCode.slice(s1, kernelCode.indexOf('\n', s1)),
                kernelCode.slice(s2, s3),
                kernelCode.slice(s4, s5)
            ].join('\n');
            const fgApi = new Function('getMsgText', `${fgChunk}; return { detectActiveFormatFlagsFromMessages, inspectUnclosedAndMissingBlocksForContinue, buildNearFieldFormatAnchor };`)(
                m => (typeof m?.content === 'string' ? m.content : '')
            );

            // 1) 正常模式（静态 <ta_rule_haro_memory>）
            const flagsStatic = fgApi.detectActiveFormatFlagsFromMessages([
                { role: 'system', content: '<ta_rule_writing_brief></ta_rule_writing_brief><ta_rule_history_window></ta_rule_history_window><ta_rule_haro_memory>Slot 8</ta_rule_haro_memory>' },
                { role: 'user', content: '继续前进' }
            ]);
            assert.equal(flagsStatic.haroMemory, true, `${filename}: P12 必须识别 <ta_rule_haro_memory>`);
            const normalAnchor = fgApi.buildNearFieldFormatAnchor(flagsStatic, 'managed', true, false, '');
            assert.ok(normalAnchor.includes('Haro Slot 8') && normalAnchor.includes('<ta_graph_delta>'), `${filename}: P12 正常模式近场锚点必须包含 Slot 8 <ta_graph_delta>`);
            assert.ok(normalAnchor.indexOf('<UpdateVariable>') < normalAnchor.indexOf('Haro Slot 8'), `${filename}: P12 Slot 8 必须排在 Slot 7 <UpdateVariable> 之后`);

            // 2) 仅动态约束（USER 角色 [HARO TURN CONSTRAINTS]）
            const flagsDyn = fgApi.detectActiveFormatFlagsFromMessages([
                { role: 'system', content: '<ta_rule_history_window></ta_rule_history_window>' },
                { role: 'user', content: '[HARO TURN CONSTRAINTS]\n前缀约束' }
            ]);
            assert.equal(flagsDyn.haroMemory, true, `${filename}: P12 必须识别 USER 角色 [HARO TURN CONSTRAINTS]`);

            // 3) 外部 MVU 模式：Slot 8 必须出现在外部 MVU 规则之后并明确覆写 end-immediately
            const extAnchor = fgApi.buildNearFieldFormatAnchor(flagsStatic, 'external', true, false, '');
            assert.ok(extAnchor.includes('SUPERSEDING EXTERNAL-PASS RULE'), `${filename}: P12 外部 MVU 规则必须保留`);
            assert.ok(extAnchor.includes('Haro Slot 8') && extAnchor.includes('supersedes any end-immediately rule above'), `${filename}: P12 外部 MVU 下必须明确放行 Slot 8 <ta_graph_delta>`);
            assert.ok(extAnchor.indexOf('SUPERSEDING EXTERNAL-PASS RULE') < extAnchor.indexOf('Haro Slot 8'), `${filename}: P12 Slot 8 必须位于外部 MVU 立刻结束规则之后以覆写它`);

            // 4) 续写：截断在未闭合 <ta_graph_delta> 内
            const contOpen = fgApi.buildNearFieldFormatAnchor(flagsStatic, 'external', true, true, '<ta_zh>剧情</ta_zh><ta_record>摘要</ta_record><ta_graph_delta>{"facts":[');
            assert.ok(contOpen.includes('</ta_graph_delta>'), `${filename}: P12 续写标签栈必须识别未闭合 </ta_graph_delta>`);
            assert.ok(contOpen.includes('finish and close the open <ta_graph_delta>'), `${filename}: P12 续写截断建图块必须要求续闭且不重复`);

            // 5) 续写：<ta_graph_delta> 已闭合，严禁重复
            const contClosed = fgApi.buildNearFieldFormatAnchor(flagsStatic, 'follow_card', false, true, '<ta_zh>剧情</ta_zh><ta_graph_delta>{}</ta_graph_delta>');
            assert.ok(contClosed.includes('already closed; do not output a duplicate'), `${filename}: P12 续写已闭合建图块必须禁止重复输出`);

            // 6) 续写：截断在正文 <ta_zh> 内（尚未到 Slot 8）
            const contEarly = fgApi.buildNearFieldFormatAnchor(flagsStatic, 'external', true, true, '<ta_zh>写了一半');
            assert.ok(contEarly.includes('</ta_zh>') && contEarly.includes('emit one closed <ta_graph_delta>'), `${filename}: P12 正文截断续写必须要求收尾后补发 Slot 8 <ta_graph_delta>`);

            if (version === '1.5.0.9') {
                for (const anchor of [normalAnchor, extAnchor, contOpen, contClosed, contEarly]) {
                    assert.doesNotMatch(anchor, /ta_graph_delta.*ta_resolve/, 'P31 正常生成与续写均不要求三红销账');
                }
            }

            // 7) 非哈罗聊天：零侵入
            const flagsNoHaro = fgApi.detectActiveFormatFlagsFromMessages([
                { role: 'system', content: '<ta_rule_history_window></ta_rule_history_window>' },
                { role: 'user', content: '普通对话，提到 ta_graph_delta 但无规则头' }
            ]);
            assert.equal(flagsNoHaro.haroMemory, false, `${filename}: P12 非哈罗聊天不得误判 haroMemory=true`);
            const plainAnchor = fgApi.buildNearFieldFormatAnchor(flagsNoHaro, 'external', true, false, '');
            assert.ok(!plainAnchor.includes('ta_graph_delta') && !plainAnchor.includes('Haro Slot 8'), `${filename}: P12 非哈罗聊天的近场锚点不得注入哈罗条款`);
        }

        // P12e: 套话雷达在无 <ta_zh> 的楼层中也必须完全剥离 <ta_graph_delta> 与 <graph_op>
        if (kernelCode.includes('extractCleanProseForClicheRadar')) {
            const cStart = kernelCode.indexOf('function extractCleanProseForClicheRadar(');
            const cEnd = kernelCode.indexOf('\n    function ', cStart + 40);
            assert.ok(cStart > 0 && cEnd > cStart);
            const extractFn = new Function(`${kernelCode.slice(cStart, cEnd)}; return extractCleanProseForClicheRadar;`)();
            const plainCleaned = extractFn('普通正文。<ta_graph_delta>{"facts":[{"content":"嘴角微微上扬的套话测试词"}]}</ta_graph_delta><graph_op>{"type":"TELL","text":"眼底闪过一丝暗芒"}</graph_op>', 'all');
            assert.ok(plainCleaned.text.includes('普通正文'), `${filename}: P12e 正常正文应保留`);
            assert.ok(!plainCleaned.text.includes('嘴角微微上扬') && !plainCleaned.text.includes('眼底闪过一丝'), `${filename}: P12e 无 <ta_zh> 楼层的套话雷达必须剔除 <ta_graph_delta> 与 <graph_op>`);
            const zhCleaned = extractFn('<ta_zh>正常段落。<ta_graph_delta>{"facts":[{"content":"误放进正文里的建图块"}]}</ta_graph_delta></ta_zh>', 'all');
            assert.ok(!zhCleaned.text.includes('误放进正文里的建图块'), `${filename}: P12e <ta_zh> 内误放的建图块也必须剔除`);
        }

        assert.ok(realHaro.content.includes('玩家未说出口的心声'), `${filename}: 静态规则必须声明玩家未说出口心声 0% 可见`);
        assert.ok(
            realHaro.content.includes('profilePatches') &&
            realHaro.content.includes('relations') &&
            realHaro.content.includes('commitments') &&
            realHaro.content.includes('aliases'),
            `${filename}: 静态规则必须包含哈罗 v1.0.0 动态档案、单向主观关系、约定与别名字段`
        );

        // R2-#1: 实际执行真实补丁控制台中的 bigSummaryAllEligible 过滤表达式与 ensureUnchanged 校验
        const consoleCode = patched.extensions.tavern_helper.scripts.find(s => s.content.includes('bigSummaryAllEligible')).content;
        const eligStart = consoleCode.indexOf('function bigSummaryAllEligible(');
        const eligEnd = consoleCode.indexOf('function orphanedSummaryFloors(', eligStart);
        assert.ok(eligStart > 0 && eligEnd > eligStart);
        const ensureIdx = consoleCode.indexOf('const ensureUnchanged = () => {');
        const ensureEnd = consoleCode.indexOf('};', ensureIdx) + 2;
        assert.ok(ensureIdx > 0 && ensureEnd > ensureIdx);
        const swipesDecl = 'const swipes = new Map(targets.map(';
        const swipeStart = consoleCode.lastIndexOf(swipesDecl, ensureIdx);
        const ensureSnippet = consoleCode.slice(swipeStart >= 0 && ensureIdx - swipeStart < 120 ? swipeStart : ensureIdx, ensureEnd);
        const testEnsureFn = new Function('bigSummaryKey', 'assertSummaryChat', 'resolveThFn', 'chat', 'targets', 'bigSummaryFingerprint', 'fingerprints', 'run', `${ensureSnippet}; return ensureUnchanged;`);
        const haroHiddenRow = { message_id: 0, is_hidden: true, message: '哈罗隐藏楼', extra: { epistemic_graph_hidden: true } };
        const userHiddenRow = { message_id: 1, is_hidden: true, message: '手动隐藏楼', extra: {} };
        const fpFn = r => r.message;
        const fps = new Map([[0, '哈罗隐藏楼'], [1, '手动隐藏楼']]);
        const ensureOk = testEnsureFn(META, () => {}, () => () => [haroHiddenRow], [haroHiddenRow], [haroHiddenRow], fpFn, fps, {});
        assert.equal(ensureOk().length, 1, `${filename}: R2-#1 ensureUnchanged 必须放行带 epistemic_graph_hidden 且未归档的楼层`);
        if (ensureSnippet.includes('swipes.get(')) {
            haroHiddenRow.swipe_id = 1;
            assert.throws(ensureOk, /目标楼层已变化/);
            delete haroHiddenRow.swipe_id;
        }
        const ensureManualFail = testEnsureFn(META, () => {}, () => () => [userHiddenRow], [userHiddenRow], [userHiddenRow], fpFn, fps, {});
        assert.throws(() => ensureManualFail(), /目标楼层已变化/, `${filename}: R2-#1 手动隐藏楼层仍应被 ensureUnchanged 拒绝`);
    }

    // #19 + R2-#12 + R2-#15: 校验 memory_panel.js 对矩阵撤销会话绑定、返回值及同步结果的防护
    {
        const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
        assert.ok(panelSrc.includes('const revoked = await actions.revokeNpcFact?.(npcId, factId);'), '#19: 矩阵撤销必须检查返回值');
        assert.ok(panelSrc.includes('if (!revoked)'), '#19: 撤销失败时不得误报成功或隐藏详情');
        assert.ok(panelSrc.includes('matrixDetailChatId') && panelSrc.includes('data-chat-id'), 'R2-#12: 矩阵详情撤销必须绑定打开详情时的 chatId');
        assert.ok(panelSrc.includes('liveChatId !== targetChatId'), 'R2-#12: 切换聊天后点击撤销必须拦截并拒绝跨会话删除');
        assert.ok(panelSrc.includes("report?.syncOutcome === 'busy'") && panelSrc.includes("report?.syncOutcome === 'aborted'"), 'R2-#15: 面板必须按 syncOutcome 区分成功、忙碌跳过与中止');
    }
}

// 7. 第二轮 Codex 审查 21 项专项行为回归测试
{
    // R2-#3: 重复楼层对齐存在歧义时必须判定 exact:false, ambiguous:true（即便前/后缀有相同元素）
    {
        const ambig1 = transamBridge.computeDeletedFloorIndices(['a', 'x', 'a', 'b'], ['a', 'b']);
        assert.equal(ambig1.exact, false, 'R2-#3: [a,x,a,b]->[a,b] 存在 [0,1] 与 [1,2] 两种删除方案，必须判为不精确');
        assert.equal(ambig1.ambiguous, true);
        assert.equal(ambig1.firstDiffIdx, 0);

        const ambig2 = transamBridge.computeDeletedFloorIndices(['p', 'a', 'x', 'a', 'b'], ['p', 'a', 'b']);
        assert.equal(ambig2.exact, false);
        assert.equal(ambig2.ambiguous, true);
        assert.equal(ambig2.firstDiffIdx, 1, 'R2-#3: 唯一未受影响的前置楼层 p (0) 不应被回滚，分歧起点应为 1');

        const unique1 = transamBridge.computeDeletedFloorIndices(['a', 'b', 'a'], ['a', 'a']);
        assert.equal(unique1.exact, true, 'R2-#3: [a,b,a]->[a,a] 对齐唯一，应精确删除 [1]');
        assert.deepEqual(unique1.deleted, [1]);
    }

    // R2-#19: 不相邻的不在场占位不可被合并为连续区间
    {
        const nonAdj = [
            { is_user: false, mes: '[第2楼历史隔离：该事件发生时 陆离 不在场，无现场记忆]' },
            { is_user: false, mes: '[第4楼历史隔离：该事件发生时 陆离 不在场，无现场记忆]' }
        ];
        const merged = transamBridge.mergeConsecutiveAbsentPlaceholders(nonAdj, '陆离');
        assert.equal(merged, 0, 'R2-#19: 第2楼与第4楼中间缺少第3楼，绝不能合并为 第2–4楼');
        assert.equal(nonAdj.length, 2);
    }

    // R2-#13: 控制台实例重载后序号归零，新实例的事件不可被旧实例的去重缓存吞掉
    {
        const bListeners = new Map();
        const dListeners = new Map();
        const fakeEnv = {
            __taBridge__: {
                v: 1,
                on(evt, fn) {
                    if (!bListeners.has(evt)) bListeners.set(evt, new Set());
                    bListeners.get(evt).add(fn);
                    return () => bListeners.get(evt).delete(fn);
                }
            },
            addEventListener(evt, fn) {
                if (!dListeners.has(evt)) dListeners.set(evt, new Set());
                dListeners.get(evt).add(fn);
            },
            removeEventListener(evt, fn) { dListeners.get(evt)?.delete(fn); }
        };
        const seenBatches = [];
        const unsub = transamBridge.subscribeTransAmEvents({
            'transam:big-summary-batch': (d) => seenBatches.push(d.batch)
        }, fakeEnv);
        // 实例 1：双通道同发 _taBridgeEvtId: 1 -> 只收 1 次
        const evt1 = { batch: 'inst1_b1', _taBridgeInstanceId: 'ta_inst_1', _taBridgeEvtId: 1 };
        for (const fn of bListeners.get('transam:big-summary-batch') || []) fn(evt1);
        for (const fn of dListeners.get('transam:big-summary-batch') || []) fn({ detail: evt1 });
        // 预设重载形成实例 2，序号重置回 1 -> 绝不能被吞掉
        const evt2 = { batch: 'inst2_b1', _taBridgeInstanceId: 'ta_inst_2', _taBridgeEvtId: 1 };
        for (const fn of bListeners.get('transam:big-summary-batch') || []) fn(evt2);
        for (const fn of dListeners.get('transam:big-summary-batch') || []) fn({ detail: evt2 });
        assert.deepEqual(seenBatches, ['inst1_b1', 'inst2_b1'], 'R2-#13: 新实例序号重置为 1 时必须正常送达');
        unsub();
    }

    // R2-#6: 早期删楼后新批次复用更小原始楼层号，阶段总结哈希必须按三红原始楼层号与条目序排序
    {
        const fnv = (text, value = 2166136261) => {
            for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
            return value >>> 0;
        };
        const oldBatchMsg = { is_user: false, name: '旁白', is_system: true, mes: '旧批次楼内容', extra: { [META]: { batch: 'b_old', floor: 10 } } };
        const reusedFloorMsg = { is_user: false, name: '旁白', is_system: true, mes: '删楼后新批次复用楼2', extra: { [META]: { batch: 'b_new', floor: 2 } } };
        // 当前聊天顺序：index 0 是原始 floor=10 的旧批，index 1 是删楼后复用了 floor=2 的新批
        const chatNow = [oldBatchMsg, reusedFloorMsg];
        const fpOld = backfill.floorStamp(oldBatchMsg);
        const fpNew = backfill.floorStamp(reusedFloorMsg);
        // 三红写阶段总结时按原始 floor 升序（floor 2 在 floor 10 之前）计算 FNV-1a 签名
        let h = 2166136261;
        h = fnv(JSON.stringify(['b_new', 0, [[2, fpNew]], '新批事件']), h);
        h = fnv(JSON.stringify(['b_old', 0, [[10, fpOld]], '旧批事件']), h);
        const stageSig = `2:${h.toString(16)}`;
        const bookStage = {
            entries: {
                0: { disable: true, content: '旧批事件', extra: { [META]: { batch: 'b_old', index: 0, closedByStage: 'st_reorder', source: [[10, fpOld]] } } },
                1: { disable: true, content: '新批事件', extra: { [META]: { batch: 'b_new', index: 0, closedByStage: 'st_reorder', source: [[2, fpNew]] } } },
                2: { disable: true, content: '阶段合并总览：包含两批事件。', extra: { [META]: { stageId: 'st_reorder', signature: stageSig } } }
            }
        };
        const sources = backfill.bookSources('StageBook', bookStage, chatNow);
        assert.equal(sources.length, 1, 'R2-#6: 按原始楼层号排序计算哈希后，有效阶段总结必须通过校验');
        assert.equal(sources[0].key, JSON.stringify(['stage', 'StageBook', 'st_reorder']));
        assert.equal(sources[0].text, '阶段合并总览：包含两批事件。');
    }

    // R2-#11: 正文引用 [ACTIVE PENDING LEDGER 的主归档不得被误判为独立待决提醒
    {
        const f0 = { is_user: false, name: '旁白', is_system: true, mes: '正文引用了 [ACTIVE PENDING LEDGER 标记。', extra: { [META]: { batch: 'b11', floor: 0 } } };
        const book11 = { entries: { 0: { content: '正文引用了 [ACTIVE PENDING LEDGER 标记。', extra: { [META]: { batch: 'b11', index: 0, source: [[0, backfill.floorStamp(f0)]] } } } } };
        const ctx11 = { chat: [f0], chatId: 'p11', chatMetadata: { [META]: { book: 'B11', ownerChatId: 'p11' } }, loadWorldInfo: async () => book11 };
        const g11 = new LongTermEpistemicGraph();
        g11.registerNpc('陆离');
        const units11 = backfill.planSources(ctx11, 'B11', book11, true);
        await g11.ingestEvent({
            event: { id: units11[0].key, messageId: 0, participants: ['陆离'], backfill: { book: 'B11', stamp: units11[0].stamp, refs: units11[0].refs, usable: true, archiveComplete: true } },
            facts: [{ id: 'f11', content: '正文引用了待决标记。' }],
            epistemicGrants: [{ npcId: '陆离', factId: 'f11', sourceType: 'ACTOR' }]
        });

        // hideUnresolvedLedger: false 时，仍应作为主归档被正常过滤（而非跳过）
        const outOff = {
            type: 'normal',
            messages: [{ role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n正文引用了 [ACTIVE PENDING LEDGER 标记。' }]
        };
        const rOff = await backfill.filterConvertedArchive(outOff, ctx11, g11, { hideUnresolvedLedger: false, requireKnowledge: true });
        assert.equal(rOff.removed, 1, 'R2-#11: 正文引用 [ACTIVE PENDING LEDGER 的主归档在未勾选隐藏账本时仍必须正常过滤');
        assert.equal(rOff.ledgerHidden, 0);

        // hideUnresolvedLedger: true 时，未转换段落不可因正文引用该词而被整条当作独立账本删除
        const outOn = {
            type: 'normal',
            messages: [{ role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n尚未转换的剧情提到 [ACTIVE PENDING LEDGER 规则。' }]
        };
        const rOn = await backfill.filterConvertedArchive(outOn, ctx11, g11, { hideUnresolvedLedger: true, requireKnowledge: true });
        assert.equal(rOn.ledgerHidden, 0, 'R2-#11: 正文引用 [ACTIVE PENDING LEDGER 不得触发独立账本整条删除');
        assert.equal(outOn.messages.length, 1);
    }

    // R2-#2, R2-#4, R2-#5: 真实执行补丁后的 reconcileOnMessageMutation（批级失效、切聊竞态、并发排队）
    {
        const patchSource = patchTransAmPreset({
            prompts: [
                { identifier: 'ta-output-contract', enabled: true, content: '<ta_rule_output_contract>\nX\n</ta_rule_output_contract>' },
                { identifier: 'ta-4h-deep-execution', enabled: true, content: '<ta_rule_4h_execution>\nX\n</ta_rule_4h_execution>' },
                { identifier: 'ta-output-integrity', enabled: true, content: '<ta_rule_output_integrity>\nX\n</ta_rule_output_integrity>' },
                { identifier: 'ta-character-continuity', enabled: true, content: '<ta_rule_character_continuity>\nX\n</ta_rule_character_continuity>' }
            ],
            prompt_order: [{ character_id: 1, order: [{ identifier: 'ta-output-contract', enabled: true }] }],
            extensions: {
                transam_console: { presetVersion: '1.4.0.0-r2', tierPacks: {} },
                tavern_helper: {
                    scripts: [
                        { name: 'h', content: 'const compactPromptMessages=()=>{\n        msg.__taHistoryCompacted = true;\n        if (wasTransformed) msg.__taContextTransformed = true;\n        cursor = mIdx + 1;\n    if (!foldFloorsOn && firstMatchedRowIdx < 0) {}};' },
                        {
                            name: 'c',
                            content: `(() => {
const bigSummaryKey = 'ta_big_summary_v1';
const bigSummaryPendingName = '📌 未决定事项';
function bigSummaryAllEligible() {
  const rows = [];
  const visible = rows.filter(row => !row.is_hidden && Boolean(bigSummaryText(row)));
  return visible;
}
function injectArchive(data, firstStory, continuityHeader, archive) {
    data.messages.splice(firstStory < 0 ? data.messages.length : firstStory, 0, {
      role: 'system',
      content: continuityHeader + '\\n' + archive,
    });
}
function removeResolvedPending(book, resolved, matchedOut = null) {
  return book.map(entry => {
    if (entry.name !== bigSummaryPendingName && entry.extra?.[bigSummaryKey]?.isPending !== true) return entry;
    const before = extractPendingLines(entry.content);
    const matched = findResolvedLedgerMatches(before, resolved);
    if (matchedOut) {
      for (const item of matched) matchedOut.add(item);
    }
    const remaining = before.filter(item => !matched.has(item));
    return remaining.length === before.length ? entry : {
      ...entry, content: formatPendingEntryContent(remaining), enabled: remaining.length > 0,
    };
  });
}
function syncUnresolvedItems(entries, resolved) {
      matchedOriginals = new Set();
      return removeResolvedPending(entries, resolved, matchedOriginals);
}
function writeSummaryWorldbook(pendingEntry, newEventEntries, list) {
      const cleaned = [];
      for (const entry of list) {
        if (entry.name === bigSummaryPendingName || entry.extra?.[bigSummaryKey]?.isPending === true) continue;
        cleaned.push(entry);
      }
      return [pendingEntry, ...cleaned, ...newEventEntries];
}
async function runSingleSummaryBatch(hidden, latest, targets, batch, bookName) {
  const chatId = '';
  for (const row of targets) {
      if (!currentRow || currentRow.is_hidden || bigSummaryFingerprint(currentRow) !== fingerprints.get(row.message_id)) {
        throw Error('总结期间目标楼层已变化，未隐藏楼层。');
      }
  }
  if (_thSetMsgsBatch) await _thSetMsgsBatch(latest.map(row => ({
    // The helper selects its current-swipe update path only when message or data is present.
    message_id: row.message_id, is_hidden: true, message: row.message,
    extra: { ...row.extra, [bigSummaryKey]: { batch, floor: row.message_id } },
  })), { refresh: 'affected' });
  if (hidden.length !== latest.length) throw Error('总结已写入，但仅确认隐藏 ' + hidden.length + ' 楼，请检查楼层状态。');
  return { done: false };
}
const L = [
  ...['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_DELETED', 'MESSAGE_UPDATED', 'WORLDINFO_UPDATED'].map(key => [ctx.eventTypes[key], () => { void refreshSummaryProgress(); }]),
];
function renderSummaryRunState(skipProgress = false) {
  if (!skipProgress) void refreshSummaryProgress();
}
function switchTierImmediately(nextTier) {
      showBanner('<strong>⚡ 已立即切换至 ' + tierLabel(nextTier) + '</strong> 并写入预设 (' + ms + 'ms) · 通用偏好已保留');
}
const hud = '<div class="ta-mini-actions"><button type="button" data-ta-mini-continue>⏯ 续写</button><button type="button" data-ta-mini-logs>📜 日志</button><button type="button" class="is-primary" data-ta-mini-open>⚙️ 控制台</button></div>';
const dispose = () => { safe(()=>{if(host[slot]?.dispose===dispose)delete host[slot];});};
try { syncDecisionBridgeRows(); } catch {}
host[slot]={dispose,switchTier:switchTierImmediately};
})();`
                        },
                        { name: 'k', content: '    function isTransAmGraphRagMemoryRequest(body) {\n        if (!body || typeof body !== \'object\' || !Array.isArray(body.messages) || !body.messages.length) return false;\n        if (isTinyProbeRequest(body)) return false;\n        return false;\n}\nconst a=()=>{        const isTaBigSummaryReq = !isGoogleNative && isTransAmBigSummaryRequest(body);\n        const isTaGraphRagReq = !isGoogleNative && !isTaBigSummaryReq && isTransAmGraphRagMemoryRequest(body);\n        const isTaBigSummary = cached?.isTaBigSummary !== undefined\n            ? Boolean(cached.isTaBigSummary)\n            : isTransAmBigSummaryRequest(body);\n        const isTaGraphRag = cached?.isTaGraphRag !== undefined\n            ? Boolean(cached.isTaGraphRag)\n            : (!isTaBigSummary && isTransAmGraphRagMemoryRequest(body));\n        if (isTransAmBigSummaryRequest(body)) return \'baibai_memory\';};' }
                    ]
                }
            }
        }).preset;
        const patchedConsoleCode = patchSource.extensions.tavern_helper.scripts[1].content;
        const bridgeStart = patchedConsoleCode.indexOf('/* haro-bridge v1 P8-P11-D4-D6-bridge-core */');
        const cardStart = patchedConsoleCode.indexOf('// P8 + P11: 控制台「🧠 哈罗记忆库联调」卡片');
        assert.ok(bridgeStart > 0 && cardStart > bridgeStart);
        const reconcileChunk = patchedConsoleCode.slice(bridgeStart, cardStart);

        // 构造真实可运行的宿主环境测试 reconcileOnMessageMutation
        let activeChatId = 'chat-A';
        let chatRows = [];
        let bookEntries = [];
        let getWbHook = null;
        let setMsgsHook = null;
        const emittedEvents = [];
        const makeRuntime = () => {
            const fn = new Function(
                'host', 'quickDisposed', 'bigSummaryBusy', 'pendingWriteBusy', 'bigSummaryKey', 'bigSummaryPendingName',
                'bigSummaryContext', 'resolveActiveSummaryBookName', 'isOwnedSummaryBook', 'resolveThFn',
                'bigSummaryRows', 'bigSummaryEntries', 'bigSummaryFingerprint', 'orphanedSummaryFloors',
                'bigSummaryPendingEntry', 'extractPendingLines', 'formatPendingEntryContent',
                'quickApi', 'resolveActiveTier', 'readHistoryFloors', 'collectSameOriginWindows', 'refreshHaroBridgeCard',
                `${reconcileChunk}\nreturn { reconcileOnMessageMutation, emitTaBridgeEvent, taNotifiedInvalidatedBatches };`
            );
            return fn(
                {
                    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
                    dispatchEvent: (e) => emittedEvents.push({ name: e.type, detail: e.detail })
                },
                false, false, false, META, '📌 未决定事项',
                () => ({
                    chat: chatRows,
                    getCurrentChatId: () => activeChatId,
                    saveChat: async () => {}
                }),
                () => ({ bookName: 'BookR2', lostRecorded: false }),
                () => true,
                (name) => {
                    if (name === 'getWorldbook') return async () => (getWbHook ? await getWbHook() : bookEntries);
                    if (name === 'setChatMessages') return async (updates) => {
                        if (setMsgsHook) await setMsgsHook(updates);
                        for (const u of updates) {
                            const target = chatRows.find(r => r.message_id === u.message_id);
                            if (target) {
                                target.is_hidden = u.is_hidden;
                                target.extra = u.extra;
                            }
                        }
                    };
                    if (name === 'updateWorldbookWith') return async (_b, updater) => { bookEntries = updater(bookEntries); return bookEntries; };
                    return null;
                },
                (c) => c,
                (b) => b.filter(e => (e.enabled || e.extra?.[META]?.closedByStage) && e.extra?.[META]?.batch),
                (r) => `fp:${r.message}`,
                // 还原真实 orphanedSummaryFloors（按单条目校验）
                (rows, book) => {
                    const archived = new Map(rows.filter(r => r.extra?.[META]?.batch).map(r => [JSON.stringify([r.extra[META].batch, r.extra[META].floor]), r]));
                    const covered = new Set();
                    for (const e of book.filter(x => x.enabled && x.extra?.[META]?.batch)) {
                        const m = e.extra[META];
                        if (m.source.every(([fl, fp]) => { const r = archived.get(JSON.stringify([m.batch, fl])); return r && `fp:${r.message}` === fp; })) {
                            for (const [fl, fp] of m.source) covered.add(JSON.stringify([m.batch, fl, fp]));
                        }
                    }
                    return rows.filter(r => r.extra?.[META]?.batch && !covered.has(JSON.stringify([r.extra[META].batch, r.extra[META].floor, `fp:${r.message}`])));
                },
                () => null,
                () => [],
                () => '',
                { get: () => null }, () => '4H', () => 5, () => [], () => {}
            );
        };

        const rt = makeRuntime();
        // R2-#4: 多条目批次 B1：条目 0 仅含楼 0，条目 1 含楼 1、2。删掉楼 0 后楼 1、2 必须被整批恢复且发出带 chatId 的失效事件
        chatRows = [
            { message_id: 0, is_hidden: true, message: 'M1', extra: { [META]: { batch: 'B1', floor: 1 } } },
            { message_id: 1, is_hidden: true, message: 'M2', extra: { [META]: { batch: 'B1', floor: 2 } } }
        ];
        bookEntries = [
            { enabled: true, content: 'E0', extra: { [META]: { batch: 'B1', index: 0, source: [[0, 'fp:M0']] } } },
            { enabled: true, content: 'E1', extra: { [META]: { batch: 'B1', index: 1, source: [[1, 'fp:M1'], [2, 'fp:M2']] } } }
        ];
        emittedEvents.length = 0;
        await rt.reconcileOnMessageMutation('deleted');
        assert.equal(chatRows[0].is_hidden, false, 'R2-#4: 单楼条目被删后，同批剩余隐藏楼 1 必须立即恢复显示');
        assert.equal(chatRows[1].is_hidden, false, 'R2-#4: 单楼条目被删后，同批剩余隐藏楼 2 必须立即恢复显示');
        assert.equal(chatRows[0].extra[META], undefined);
        assert.equal(emittedEvents.length, 1);
        assert.equal(emittedEvents[0].detail.batch, 'B1');
        assert.equal(emittedEvents[0].detail.chatId, 'chat-A', 'R2-#2: 失效事件必须携带源 chatId');
        assert.deepEqual(emittedEvents[0].detail.restoredFloors, [0, 1]);

        // R2-#4 续：同一批次再次遇到无关删楼（且无存活楼层）时不得重复刷屏触发失效事件
        emittedEvents.length = 0;
        await rt.reconcileOnMessageMutation('deleted');
        assert.equal(emittedEvents.length, 0, 'R2-#4: 已通知过且无存活楼层的失效批次不得在后续无关删楼时重复派发');

        for (const reason of ['edited', 'swiped']) {
            chatRows = ['新内容', 'M1'].map((message, floor) => ({
                message_id: floor, message, is_hidden: true, extra: { [META]: { batch: reason, floor } }
            }));
            bookEntries = [{ enabled: true, content: 'E', extra: {
                [META]: { batch: reason, index: 0, source: [[0, 'fp:M0'], [1, 'fp:M1']] }
            } }];
            emittedEvents.length = 0;
            await rt.reconcileOnMessageMutation(reason);
            assert.ok(chatRows.every(row => !row.is_hidden && !row.extra[META]));
            assert.equal(emittedEvents.length, 1);
            assert.equal(emittedEvents[0].detail.reason, reason);
            assert.deepEqual(emittedEvents[0].detail.restoredFloors, [0, 1]);
        }


        // R2-#2: setChatMessages 等待期间切换聊天到 chat-B -> 绝不可在 chat-B 加载后继续发出 chat-A 的失效事件
        activeChatId = 'chat-A';
        chatRows = [{ message_id: 0, is_hidden: true, message: 'M1', extra: { [META]: { batch: 'B2', floor: 1 } } }];
        bookEntries = [
            { enabled: true, content: 'E0', extra: { [META]: { batch: 'B2', index: 0, source: [[0, 'fp:M0']] } } },
            { enabled: true, content: 'E1', extra: { [META]: { batch: 'B2', index: 1, source: [[1, 'fp:M1']] } } }
        ];
        emittedEvents.length = 0;
        setMsgsHook = async () => { activeChatId = 'chat-B'; };
        await rt.reconcileOnMessageMutation('deleted');
        setMsgsHook = null;
        assert.equal(emittedEvents.length, 0, 'R2-#2: await 期间切到 chat-B 后不得派发 chat-A 的失效事件');

        // R2-#5: 并发变更排队测试：在途 edited 未完成时到达 deleted，完成后必须自动补跑 deleted 恢复楼层
        activeChatId = 'chat-A';
        chatRows = [{ message_id: 0, is_hidden: true, message: 'M1', extra: { [META]: { batch: 'B3', floor: 1 } } }];
        bookEntries = [
            { enabled: true, content: 'E0', extra: { [META]: { batch: 'B3', index: 0, source: [[0, 'fp:M0']] } } },
            { enabled: true, content: 'E1', extra: { [META]: { batch: 'B3', index: 1, source: [[1, 'fp:M1']] } } }
        ];
        emittedEvents.length = 0;
        let releaseFirstWb;
        let wbCalls = 0;
        getWbHook = async () => {
            wbCalls++;
            if (wbCalls === 1) await new Promise(r => { releaseFirstWb = r; });
            return bookEntries;
        };
        const firstPass = rt.reconcileOnMessageMutation('edited');
        await new Promise(r => setTimeout(r, 5));
        // 并发到达 deleted 和 edited（应保留 deleted 优先级）
        await rt.reconcileOnMessageMutation('deleted');
        await rt.reconcileOnMessageMutation('edited');
        releaseFirstWb();
        await firstPass;
        await new Promise(r => setTimeout(r, 20));
        getWbHook = null;
        assert.equal(chatRows[0].is_hidden, false, 'R2-#5: 在途期间到达的 deleted 必须排队并在前次完成后自动补跑恢复楼层');
        assert.equal(emittedEvents.length, 1);
        assert.equal(emittedEvents[0].detail.batch, 'B3');
    }

    // R2-#2(接收端), R2-#3(floorIdentity), R2-#8, R2-#9, R2-#10, R2-#14, R2-#15, R2-#18, R2-#20, R2-#21: 沙箱端到端回归
    {
        let source = runtimeSource();
        source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

        const handlers = new Map();
        const bridgeListeners = new Map();
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                speakerMode: 'manual',
                activeSpeaker: '陆离',
                recentWindowSize: 16,
                topK: 8,
                maskAbsentHistory: true,
                isolationMode: 'strict',
                transamWindowOwner: 'auto',
                transamArchivePolicy: 'annotated'
            }
        };
        const context = {
            chatId: 'r2-chat-A',
            name2: '陆离',
            characters: [{ name: '陆离' }],
            chat: [],
            chatMetadata: {},
            saveChat: async () => {},
            saveMetadata: async () => {}
        };
        let graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        let readyPromise;
        let mountedActions = null;
        const mockBridge = {
            v: 1,
            presetVersion: '1.4.0.0',
            activeTier: '4H',
            historyFloors: 5,
            busy: false,
            modules: { timeline: true, historyWindow: true, bigSummary: true, haroMemory: true },
            capabilities: { graphRagRequestMarker: true, floorAnnotation: true },
            on(evt, fn) {
                if (!bridgeListeners.has(evt)) bridgeListeners.set(evt, new Set());
                bridgeListeners.get(evt).add(fn);
                return () => bridgeListeners.get(evt)?.delete(fn);
            }
        };
        const emitBridge = (evt, detail) => {
            for (const fn of bridgeListeners.get(evt) || []) fn(detail);
        };
        let lastFabState = null;
        const sandbox = {
            ...backfill,
            ...ghostHide,
            ...backendSync,
            ...providerApi,
            ...npcRepair,
            ...transamBridge,
            auditMemory: () => ({ totals: {}, conflicts: [], duplicates: [] }),
            encryptProviderKey: async () => ({}),
            decryptProviderKey: async () => '',
            sameVaultBinding: () => true,
            validVault: () => false,
            confirmProviderSettingsSave: async () => ({ ok: true }),
            enqueueProviderSave: async (fn) => fn(),
            ensureDisplayHideRegex: () => false,
            createHaroFab: () => ({ mount() {}, setVisible() {}, sync(st) { lastFabState = st; } }),
            mountMemoryWand: (a) => { mountedActions = a; return true; },
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            console,
            URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
            toastr: { info() {}, warning() {}, error() {}, success() {} },
            jQuery: (arg) => {
                if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; } };
            },
            extension_settings: settings,
            eventSource: { on: (e, h) => handlers.set(e, h), makeLast: () => {} },
            event_types: {
                CHAT_CHANGED: 'chat_changed',
                MESSAGE_RECEIVED: 'message_received',
                MESSAGE_DELETED: 'message_deleted',
                CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
            },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: () => {},
            getRequestHeaders: () => ({}),
            saveSettings: async () => {},
            saveSettingsDebounced: () => {},
            getContext: () => context,
            GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async deleteGraph() {} },
            EmbeddingService: class { async embedText() { return null; } },
            LongTermEpistemicGraph: class { constructor() { graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false })); return graphInstance; } },
            importGraphJsonImpl: async () => ({}),
            exportGraphJsonImpl: () => '{}',
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0,
            __taBridge__: mockBridge,
            __taCoreKernel__: { installed: true },
            globalThis: null
        };
        sandbox.globalThis = sandbox;
        Object.assign(sandbox,runtimeModules);
        vm.runInNewContext(source, sandbox, { filename: 'index.js' });
        await readyPromise;

        // R2-#2 (接收端): 聊天 A 发出的事件在当前为聊天 B 时必须被彻底忽略
        context.chatId = 'r2-chat-B';
        context.chat = [{ is_user: false, name: '沈星', mes: 'B0' }];
        await handlers.get('chat_changed')();
        graphInstance.events.set('eg-backfill:["book","TA","bX",0]:0', { id: 'eg-backfill:["book","TA","bX",0]:0', messageId: 0, backfill: { book: 'TA', batch: 'bX', stamp: 's', usable: true } });
        graphInstance.coveredFloors.set(0, 'fp0');
        emitBridge('transam:big-summary-batch', { chatId: 'r2-chat-A', batch: 'bX', floors: [0], count: 1, _taBridgeInstanceId: 'r2', _taBridgeEvtId: 1 });
        assert.equal(mountedActions.getState().inspector.transam.pendingSync, null, 'R2-#2: 非当前 chatId 的大总结完成事件不得污染当前聊天的 pendingSync');
        emitBridge('transam:summary-invalidated', { chatId: 'r2-chat-A', batch: 'bX', restoredFloors: [0], _taBridgeInstanceId: 'r2', _taBridgeEvtId: 2 });
        await new Promise(r => setTimeout(r, 20));
        assert.equal(graphInstance.coveredFloors.has(0), true, 'R2-#2: 非当前 chatId 的失效事件不得清掉当前聊天的 coveredFloors');
        assert.equal(graphInstance.events.get('eg-backfill:["book","TA","bX",0]:0').backfill.sourceDeleted, undefined, 'R2-#2: 非当前 chatId 的失效事件不得误标当前聊天的回执');

        // R2-#3 (floorIdentity 区分同文本不同时间戳楼层)
        context.chatId = 'r2-repeat';
        context.chatMetadata = {};
        const dup0 = { is_user: false, name: '沈星', send_date: '2026-12-08 10:00:00', mes: '<ta_zh>好的，知道了。</ta_zh><ta_graph_delta>{"present":["沈星"],"facts":[{"id":"f_dup0","content":"第一次点头时的秘密0"}],"grants":[{"npcId":"沈星","factId":"f_dup0","sourceType":"ACTOR"}]}</ta_graph_delta>' };
        const midX = { is_user: true, name: '玩家', send_date: '2026-12-08 10:01:00', mes: '插曲消息' };
        const dup2 = { is_user: false, name: '沈星', send_date: '2026-12-08 10:02:00', mes: '<ta_zh>好的，知道了。</ta_zh><ta_graph_delta>{"present":["沈星"],"facts":[{"id":"f_dup0","content":"第一次点头时的秘密0"}],"grants":[{"npcId":"沈星","factId":"f_dup0","sourceType":"ACTOR"}]}</ta_graph_delta>' };
        // 让楼 2 记录另一条独立事实，验证删掉楼 0 和楼 1 后楼 2 的事实完整保留而非误撤回
        context.chat = [dup0, midX, dup2];
        await handlers.get('chat_changed')();
        await graphInstance.ingestEvent({ event: { id: 'e_d0', messageId: 0, participants: ['沈星'] }, facts: [{ id: 'f_d0', content: '楼0旧事实' }], epistemicGrants: [{ npcId: '沈星', factId: 'f_d0', sourceType: 'ACTOR' }] });
        await graphInstance.ingestEvent({ event: { id: 'e_d2', messageId: 2, participants: ['沈星'] }, facts: [{ id: 'f_d2', content: '楼2存活事实' }], epistemicGrants: [{ npcId: '沈星', factId: 'f_d2', sourceType: 'ACTOR' }] });
        context.chat = [dup2];
        await handlers.get('message_deleted')();
        assert.equal(graphInstance.facts.has('f_d0'), false, 'R2-#3: 被删楼 0 的事实必须撤回');
        assert.equal(graphInstance.facts.has('f_d2'), true, 'R2-#3: 同文本但不同 send_date 的存活楼 2 事实必须保留');
        assert.equal(graphInstance.facts.get('f_d2').messageId, 0);

        // R2-#8: 无 __taFloor 时，精确匹配优先于更早的 120 字同前缀楼层
        context.chatId = 'r2-prefix';
        context.chatMetadata = {};
        const shared130 = '海雾笼罩着旧港口的栈桥与灯塔，远处的汽笛声在潮湿的夜风里低沉回响，'.repeat(4);
        context.chat = [
            { is_user: false, name: '沈星', mes: `${shared130}公开版本A。<ta_record>【历史摘要】\n公开内容</ta_record>` },
            { is_user: false, name: '沈星', mes: `${shared130}私密版本B。<ta_record>【历史摘要】\n绝密口令8899</ta_record>` }
        ];
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('陆离');
        graphInstance.registerNpc('沈星');
        graphInstance.messagePresence.set(0, new Set(['陆离', '沈星']));
        await graphInstance.ingestEvent({
            event: { id: 'e_p1', messageId: 1, participants: ['沈星'] },
            facts: [{ id: 'f_p1', content: '绝密口令8899', isSecret: true }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_p1', sourceType: 'ACTOR' }]
        });
        const outPrefix = {
            type: 'normal',
            messages: [
                { role: 'assistant', content: `${shared130}私密版本B。<ta_record>【历史摘要】\n绝密口令8899</ta_record>` }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(outPrefix);
        assert.ok(!outPrefix.messages[0].content.includes('8899'), 'R2-#8: 必须优先精确匹配楼 1 并剥离绝密口令，不能被更早同前缀的可见楼 0 抢占');

        // R2-#9: cache_friendly 下即便处于哈罗估算窗口内，带 __taHistoryCompacted: true 的受限压缩消息仍须收口
        settings['st-epistemic-graph-rag'].isolationMode = 'cache_friendly';
        settings['st-epistemic-graph-rag'].recentWindowSize = 16;
        const outCompactedInWin = {
            type: 'normal',
            messages: [
                { role: 'assistant', __taFloor: 1, __taHistoryCompacted: true, content: '<ta_record>【历史摘要】\n绝密口令8899</ta_record>' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(outCompactedInWin);
        assert.ok(!outCompactedInWin.messages[0].content.includes('8899'), 'R2-#9: __taHistoryCompacted=true 的受限楼层即使在 cache_friendly 窗口内也必须收口');
        settings['st-epistemic-graph-rag'].isolationMode = 'strict';

        // R2-#10: maskAbsentHistory=false 时，仅因不在场（无受限秘密）不得改写 <ta_record>，但仍剥离他人内心块；受限楼层仍收口
        context.chatId = 'r2-mask-setting';
        context.chatMetadata = {};
        context.chat = [
            { is_user: false, name: '沈星', mes: '公开不在场楼' },
            { is_user: false, name: '沈星', mes: '含秘密楼' }
        ];
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('陆离');
        graphInstance.registerNpc('沈星');
        // 楼 0：陆离不在场，但没有任何受限事实
        graphInstance.messagePresence.set(0, new Set(['沈星']));
        // 楼 1：含沈星私密事实
        await graphInstance.ingestEvent({
            event: { id: 'e_m1', messageId: 1, participants: ['沈星'] },
            facts: [{ id: 'f_m1', content: '隐藏坐标5566', isSecret: true }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_m1', sourceType: 'ACTOR' }]
        });
        settings['st-epistemic-graph-rag'].maskAbsentHistory = false;
        const outMaskOff = {
            type: 'normal',
            messages: [
                { role: 'assistant', __taFloor: 0, content: '<ta_npc_inner>沈星：他人心声秘密</ta_npc_inner><ta_record>【历史摘要】\n公开走廊事件</ta_record>' },
                { role: 'assistant', __taFloor: 1, content: '<ta_record>【历史摘要】\n隐藏坐标5566</ta_record>' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(outMaskOff);
        assert.ok(outMaskOff.messages[0].content.includes('公开走廊事件'), 'R2-#10: 关闭 maskAbsentHistory 时，无受限事实的不在场楼层不得改写 <ta_record>');
        assert.ok(!outMaskOff.messages[0].content.includes('他人心声秘密'), 'R2-#10: 关闭 maskAbsentHistory 时，他人 <ta_npc_inner> 仍必须剥离');
        assert.ok(!outMaskOff.messages[1].content.includes('5566'), 'R2-#10: 关闭 maskAbsentHistory 时，含受限事实的楼层仍必须收口');
        settings['st-epistemic-graph-rag'].maskAbsentHistory = true;

        // R2-#21: Token 预算拆分必须计入静态规则 <ta_rule_haro_memory>
        const outTokens = {
            type: 'normal',
            messages: [
                { role: 'system', content: '<ta_rule_haro_memory>\n哈罗静态建图规则文本，用于验证 token 统计是否计入 haroBuildRulesTokens。\n</ta_rule_haro_memory>' },
                { role: 'user', content: '你好' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(outTokens);
        assert.ok(mountedActions.getState().inspector.tokenBreakdown?.haroBuildRulesTokens > 0, 'R2-#21: <ta_rule_haro_memory> 必须计入 haroBuildRulesTokens');

        // R2-#14: 暂停哈罗（enabled=false）时，出站钩子不得修改助手历史文本（包含未闭合标签）
        settings['st-epistemic-graph-rag'].enabled = false;
        const rawKeep = '保留文本<ta_graph_delta>{"facts":[]}</ta_graph_delta>以及<ta_graph_delta>未闭合后续文本';
        const outPaused = {
            type: 'normal',
            messages: [{ role: 'assistant', content: rawKeep }]
        };
        await handlers.get('chat_completion_settings_ready')(outPaused);
        assert.equal(outPaused.messages[0].content, rawKeep, 'R2-#14: 哈罗暂停时不得剥离出站助手历史中的建图块');
        settings['st-epistemic-graph-rag'].enabled = true;

        // R2-#15: syncTransam 在三红忙碌时必须返回 syncOutcome='busy' 与 syncCompleted=false
        context.chatMetadata = { [META]: { book: 'SyncBookR2', ownerChatId: context.chatId } };
        context.loadWorldInfo = async () => ({ entries: {} });
        mockBridge.busy = true;
        const busySyncRes = await mountedActions.syncTransam();
        assert.equal(busySyncRes.syncOutcome, 'busy', 'R2-#15: 三红忙碌时 syncTransam 必须报告 syncOutcome=busy');
        assert.equal(busySyncRes.syncCompleted, 0);
        mockBridge.busy = false;
        context.loadWorldInfo = undefined;

        // R2-#18: inspectMatrix 的 onlySecret 必须在应用 limit 截断前过滤
        context.chatId = 'r2-matrix-secret';
        context.chatMetadata = {};
        context.chat = [];
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('沈星');
        await graphInstance.ingestEvent({
            event: { id: 'e_sec0', messageId: 0, participants: ['沈星'] },
            facts: [{ id: 'f_only_secret', content: '最早的唯一秘密事实', isSecret: true }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_only_secret', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        for (let i = 1; i <= 45; i++) {
            await graphInstance.ingestEvent({
                event: { id: `e_pub_${i}`, messageId: i, participants: ['沈星'] },
                facts: [{ id: `f_pub_${i}`, content: `公开事实${i}`, isSecret: false }],
                epistemicGrants: [{ npcId: '沈星', factId: `f_pub_${i}`, sourceType: 'ACTOR' }]
            }, { skipEmbedding: true });
        }
        const secMatrix = mountedActions.inspectMatrix(40, { onlySecret: true });
        assert.equal(secMatrix.chatId, 'r2-matrix-secret', 'R2-#12: inspectMatrix 必须返回当前 chatId 供面板绑定撤销');
        assert.equal(secMatrix.facts.length, 1, 'R2-#18: 45 条更新的公开事实之后，仅秘密筛选仍必须找回第 0 楼的秘密事实');
        assert.equal(secMatrix.facts[0].factId, 'f_only_secret');

        // R2-#20: 纯哈罗聊天（无三红运行态与标记）下，哈罗自动隐藏楼层绝不能产生三红阻塞告警
        delete sandbox.__taBridge__;
        delete sandbox.__taCoreKernel__;
        context.chatId = 'r2-haro-only';
        context.chatMetadata = {};
        context.chat = [
            { is_user: false, name: '沈星', is_system: true, mes: '哈罗隐藏楼', extra: { epistemic_graph_hidden: true } },
            { is_user: true, name: '玩家', mes: '普通对话' }
        ];
        await handlers.get('chat_changed')();
        const haroOnlyTransam = mountedActions.getState().inspector.transam;
        assert.equal(haroOnlyTransam.detected, false);
        assert.equal(haroOnlyTransam.blockingHiddenFloors.length, 0, 'R2-#20: 非三红聊天不得把哈罗隐藏楼层算作三红阻塞告警');
        assert.equal(lastFabState?.badgeCount, 0, 'R2-#20: 非三红聊天悬浮球红点计数必须为 0');
    }
}

// 8. v1.4.1.2 深度联动收口测试（外部 MVU 提示词即时清理、单人场无前缀 <ta_inner>、玩家未说出口心声 0% 规则、补丁三红小幽灵降级与 mvuMode 透传）
{
    // 8.1 单人场放行无前缀 <ta_inner>，多人场/不在场/未知在场/他人前缀/<ta_npc_inner> 一律严格剥离
    {
        const inlineMsg = '<ta_zh>他抬眼看了看门口。<ta_inner>我得先把信藏好，不能露出破绽。</ta_inner><ta_inner>沈星：他好像察觉到了。</ta_inner></ta_zh><ta_npc_inner>无前缀尾块也必须剥离</ta_npc_inner>';
        const soloOut = transamBridge.sanitizeTransAmBlocksForNpc(inlineMsg, {
            npcId: '陆离',
            npcNames: ['陆离'],
            isAbsent: false,
            isRestricted: false,
            isSoloOwnFloor: true,
            floor: 5
        });
        assert.ok(soloOut.includes('我得先把信藏好'), 'v1.4.1.2: 单人场应放行当前角色本人的无前缀 <ta_inner>');
        assert.ok(!soloOut.includes('沈星：他好像察觉到了'), 'v1.4.1.2: 即使单人场，显式标注他人的 <ta_inner> 也必须剥离');
        assert.ok(!soloOut.includes('无前缀尾块也必须剥离'), 'v1.4.1.2: 无前缀 <ta_npc_inner> 始终必须剥离');

        const multiOut = transamBridge.sanitizeTransAmBlocksForNpc(inlineMsg, {
            npcId: '陆离',
            npcNames: ['陆离'],
            isAbsent: false,
            isRestricted: false,
            isSoloOwnFloor: false,
            floor: 5
        });
        assert.ok(!multiOut.includes('我得先把信藏好'), 'v1.4.1.2: 多人场/未知在场楼层必须保守剥离无前缀 <ta_inner>');

        const absentOut = transamBridge.sanitizeTransAmBlocksForNpc(inlineMsg, {
            npcId: '陆离',
            npcNames: ['陆离'],
            isAbsent: true,
            isRestricted: false,
            isSoloOwnFloor: true,
            floor: 5
        });
        assert.ok(!absentOut.includes('我得先把信藏好'), 'v1.4.1.2: 不在场楼层绝不可放行无前缀 <ta_inner>');
    }

    // 8.2 端到端沙箱：GENERATION_ENDED / GENERATION_STOPPED / MESSAGE_RECEIVED 清提示 + 规则对齐 + 补丁版三红小幽灵红点降级 + mvuMode
    {
        let source = runtimeSource();
        source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
        const prompts = new Map();
        const handlers = new Map();
        let lastFabState = null;
        let mountedActions = null;
        let readyPromise;
        let graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                speakerMode: 'manual',
                activeSpeaker: '陆离',
                recentWindowSize: 16,
                topK: 8,
                maskAbsentHistory: true,
                transamWindowOwner: 'auto'
            }
        };
        const context = {
            chatId: 'v1412-chat',
            name2: '陆离',
            characters: [{ name: '陆离' }],
            chat: [
                { is_user: false, name: '陆离', is_system: true, mes: '历史小幽灵楼', extra: { epistemic_graph_hidden: true } },
                { is_user: false, name: '陆离', mes: '<ta_zh>他低头看着茶杯。<ta_inner>今晚必须问清楚。</ta_inner></ta_zh>' },
                { is_user: true, name: '玩家', mes: '（心想：其实我早就把钥匙换掉了）今晚茶不错。' }
            ],
            chatMetadata: {},
            saveChat: async () => {},
            saveMetadata: async () => {}
        };
        const patchedBridge = {
            v: 1,
            presetVersion: '1.4.1.2',
            activeTier: '4H',
            mvuMode: 'external',
            historyFloors: 5,
            busy: false,
            modules: { timeline: true, historyWindow: true, haroMemory: true, pendingLedger: true },
            on: () => () => {}
        };
        const sandbox = {
            ...backfill,
            ...ghostHide,
            ...backendSync,
            ...providerApi,
            ...npcRepair,
            ...transamBridge,
            auditMemory: () => ({ totals: {}, conflicts: [], duplicates: [] }),
            encryptProviderKey: async () => ({}),
            decryptProviderKey: async () => '',
            sameVaultBinding: () => true,
            validVault: () => false,
            confirmProviderSettingsSave: async () => ({ ok: true }),
            enqueueProviderSave: async (fn) => fn(),
            ensureDisplayHideRegex: () => false,
            createHaroFab: () => ({ mount() {}, setVisible() {}, sync(st) { lastFabState = st; } }),
            mountMemoryWand: (a) => { mountedActions = a; return true; },
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            console,
            URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
            toastr: { info() {}, warning() {}, error() {}, success() {} },
            jQuery: (arg) => {
                if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; } };
            },
            extension_settings: settings,
            eventSource: { on: (e, h) => handlers.set(e, h), makeLast: () => {} },
            event_types: {
                CHAT_CHANGED: 'chat_changed',
                MESSAGE_RECEIVED: 'message_received',
                GENERATION_ENDED: 'generation_ended',
                GENERATION_STOPPED: 'generation_stopped',
                CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
            },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: (k, v) => prompts.set(k, v),
            getRequestHeaders: () => ({}),
            saveSettings: async () => {},
            saveSettingsDebounced: () => {},
            getContext: () => context,
            GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async deleteGraph() {} },
            EmbeddingService: class { async embedText() { return null; } },
            LongTermEpistemicGraph: class { constructor() { graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false })); return graphInstance; } },
            importGraphJsonImpl: async () => ({}),
            exportGraphJsonImpl: () => '{}',
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0,
            __taBridge__: patchedBridge,
            __taCoreKernel__: { installed: true },
            globalThis: null
        };
        sandbox.globalThis = sandbox;
        Object.assign(sandbox,runtimeModules);
        vm.runInNewContext(source, sandbox, { filename: 'index.js' });
        await readyPromise;
        await handlers.get('chat_changed')();

        // 补丁版三红下：有历史小幽灵楼层，但不需要红点告警，且 mvuMode='external' 正确透传
        const stPatched = mountedActions.getState().inspector.transam;
        assert.equal(stPatched.patched, true);
        assert.equal(stPatched.mvuMode, 'external', 'v1.4.1.2: 必须透传三红的 mvuMode');
        assert.equal(stPatched.blockingHiddenFloors.length, 1);
        assert.equal(stPatched.blockingHiddenNeedsAction, false, 'v1.4.1.2: 补丁版三红下小幽灵楼层不应标记为阻塞待办');
        assert.equal(lastFabState?.badgeCount, 0, 'v1.4.1.2: 补丁版三红下历史小幽灵楼层不得点亮悬浮球红点');
        assert.equal(sandbox.__haroMemory__?.status?.().blockingHiddenCount, 0);

        // 切为未打补丁三红（仅 __taCoreKernel__，无 __taBridge__）时，小幽灵楼层恢复为需要告警
        delete sandbox.__taBridge__;
        await handlers.get('chat_changed')();
        const stUnpatched = mountedActions.getState().inspector.transam;
        assert.equal(stUnpatched.detected, true);
        assert.equal(stUnpatched.patched, false);
        assert.equal(stUnpatched.blockingHiddenNeedsAction, true, 'v1.4.1.2: 原版未打补丁三红仍必须告警小幽灵阻塞');
        assert.equal(lastFabState?.badgeCount, 1, 'v1.4.1.2: 原版未打补丁三红下悬浮球红点应计入阻塞楼层');

        // 切回补丁版三红，验证单人场无前缀 <ta_inner> 放行、动态约束含 Slot 8 & 玩家心声 0% 红线，以及回复收尾立刻清空提示词
        sandbox.__taBridge__ = patchedBridge;
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('陆离');
        graphInstance.messagePresence.set(1, new Set(['陆离']));
        const copy = context.chat.map(m => ({ ...m }));
        await sandbox.epistemicGraphInterceptor(copy, 8192, () => {}, 'normal');
        const buildPrompt = prompts.get('epistemic_graph_rag_build') || '';
        assert.ok(buildPrompt.includes('Slot 8'), 'v1.4.1.2: [HARO TURN CONSTRAINTS] 必须使用 Slot 8 位置描述');
        assert.ok(buildPrompt.includes('未说出口的心理活动'), 'v1.4.1.2: [HARO TURN CONSTRAINTS] 必须声明玩家未说出口心声 0% 可见');
        assert.ok(sandbox.buildGraphRulesText().includes('未说出口的心理活动') && sandbox.buildGraphRulesText().includes('0% 可见'), 'v1.4.1.2: 完整建图规则必须声明玩家未说出口的心理活动 0% 可见');

        // 单人场出站保留无前缀 <ta_inner>
        const outSolo = {
            type: 'normal',
            messages: [{ role: 'assistant', __taFloor: 1, content: '<ta_zh>他低头看着茶杯。<ta_inner>今晚必须问清楚。</ta_inner></ta_zh>' }]
        };
        await handlers.get('chat_completion_settings_ready')(outSolo);
        assert.ok(outSolo.messages[0].content.includes('今晚必须问清楚'), 'v1.4.1.2: 单人场出站应保留当前角色本人的无前缀 <ta_inner>');

        // MESSAGE_RECEIVED / GENERATION_ENDED / GENERATION_STOPPED 立刻清空生成期注入，防止外部 MVU 二次请求带入残留提示
        assert.ok((prompts.get('epistemic_graph_rag_build') || '').length > 0);
        await handlers.get('message_received')(1);
        assert.equal(prompts.get('epistemic_graph_rag'), '', 'v1.4.1.2: MESSAGE_RECEIVED 必须同步清空残留记忆注入');
        assert.equal(prompts.get('epistemic_graph_rag_build'), '', 'v1.4.1.2: MESSAGE_RECEIVED 必须同步清空残留建图约束');

        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        assert.ok((prompts.get('epistemic_graph_rag_build') || '').length > 0);
        handlers.get('generation_stopped')();
        assert.equal(prompts.get('epistemic_graph_rag_build'), '', 'v1.4.1.2: GENERATION_STOPPED 必须清空残留提示词');

        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        assert.ok((prompts.get('epistemic_graph_rag_build') || '').length > 0);
        handlers.get('generation_ended')();
        assert.equal(prompts.get('epistemic_graph_rag_build'), '', 'v1.4.1.2: GENERATION_ENDED 必须清空残留提示词');
    }

    // 8.3 核对 memory_panel.js 对补丁版三红小幽灵的温和蓝色横幅与 MVU 胶囊
    {
        const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
        assert.ok(panelSrc.includes('补丁版三红大总结会自动纳入并接管隐藏归属'), 'v1.4.1.2: 补丁版三红横幅必须降级为温和说明');
        assert.ok(panelSrc.includes('MVU：外部二次更新'), 'v1.4.1.2: 总览胶囊应展示外部 MVU 状态');
    }
}

// 9. 第三轮 Codex 审查 12 项专项回归测试（R3-#1 ~ R3-#12）
{
    // R3-#2: 非连续删楼后，swipeBranches 中缓存的换页快照内部楼层坐标必须同步重算
    {
        const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        g.registerNpc('陆离');
        g.registerNpc('沈星');
        await g.ingestEvent({
            event: {
                id: 'e_sw4',
                messageId: 4,
                participants: ['陆离', '沈星'],
                coveredPairFloors: [2, 3, 4]
            },
            facts: [{ id: 'f_sw4', content: '楼4原始换页事实' }],
            epistemicGrants: [{ npcId: '陆离', factId: 'f_sw4', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        g.coveredFloors.set(2, 'st2');
        g.coveredFloors.set(3, 'st3');
        g.coveredFloors.set(4, 'st4');

        // 切离 swipe 0 -> swipe 1（缓存第 4 楼的 swipe 0 快照）
        g.switchSwipeBranch(4, 0, 1);
        assert.equal(g.facts.has('f_sw4'), false);

        // 非连续删除原楼 3 与原楼 1（从高到低顺序删除），原楼 4 平移到楼 2，原配对楼 2 平移到楼 1，原配对楼 3 被删除
        g.shiftFloorsAfterDelete(3);
        g.shiftFloorsAfterDelete(1);

        // 在新位置楼 2 恢复 swipe 0，检查所有内部楼层坐标均已重算为 2 且原配对楼 3 已剔除、原配对楼 2 已平移为 1
        const restored = g.switchSwipeBranch(2, 1, 0);
        assert.equal(restored, true, 'R3-#2: 删楼平移后必须在楼 2 命中原楼 4 的换页快照');
        const ev = g.events.get('e_sw4');
        const fact = g.facts.get('f_sw4');
        const edge = g.knowledgeEdges.get('陆离')?.get('f_sw4');
        assert.equal(ev?.messageId, 2, 'R3-#2: 恢复事件的 messageId 必须重算为 2');
        assert.deepEqual(ev?.coveredPairFloors, [1, 2], 'R3-#2: coveredPairFloors 必须剔除被删楼 3 并将 [2,4] 平移为 [1,2]');
        assert.equal(fact?.messageId, 2, 'R3-#2: 恢复事实的 messageId 必须重算为 2');
        assert.equal(edge?.learnedAtMsg, 2, 'R3-#2: 恢复认知边的 learnedAtMsg 必须重算为 2');
        assert.equal(g.coveredFloors.get(1), 'st2', 'R3-#2: coveredPairs 中的配对楼 2 恢复后必须落在平移后的楼 1');
        assert.equal(g.coveredFloors.get(2), 'st4', 'R3-#2: 楼 4 的 covered 恢复后必须落在平移后的楼 2');
        assert.equal(g.coveredFloors.has(4), false, 'R3-#2: 不得写回过期的旧楼层 4');

        // 随后在楼 2 执行 rollbackFloor(2) 必须能彻底清掉该快照恢复的所有记录
        g.rollbackFloor(2);
        assert.equal(g.events.has('e_sw4'), false, 'R3-#2: 重算坐标后 rollbackFloor(2) 必须清掉恢复事件');
        assert.equal(g.facts.has('f_sw4'), false, 'R3-#2: 重算坐标后 rollbackFloor(2) 必须清掉恢复事实');
        assert.equal(g.knowledgeEdges.get('陆离')?.has('f_sw4'), false, 'R3-#2: 重算坐标后 rollbackFloor(2) 必须清掉恢复认知边');
    }

    // R3-#5: filterConvertedArchive 在 loadWorldInfo 返回 null 时仍必须执行 strict/annotated 策略
    {
        const g5 = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        const ctxNullBook = {
            chatId: 'r3-null-book',
            getCurrentChatId: () => 'r3-null-book',
            chat: [{ is_user: false, name: '旁白', mes: '第0楼' }],
            chatMetadata: { [META]: { book: 'MissingBook', ownerChatId: 'r3-null-book' } },
            loadWorldInfo: async () => null
        };
        const outStrict = {
            type: 'normal',
            messages: [
                { role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n未可读世界书的归档正文。' }
            ]
        };
        const rStrict = await backfill.filterConvertedArchive(outStrict, ctxNullBook, g5, { strictArchive: true });
        assert.equal(outStrict.messages.length, 0, 'R3-#5: strict 模式下即使 loadWorldInfo 返回 null 也必须移除原始归档防止泄密');
        assert.equal(rStrict.unknownArchive, true);

        const outAnnot = {
            type: 'normal',
            messages: [
                { role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n未可读世界书的归档正文。' }
            ]
        };
        const rAnnot = await backfill.filterConvertedArchive(outAnnot, ctxNullBook, g5, { annotateArchive: true });
        assert.equal(outAnnot.messages.length, 1);
        assert.ok(outAnnot.messages[0].content.includes('【作者视角背景标注：'), 'R3-#5: annotated 模式下即使 loadWorldInfo 返回 null 也必须注入认知防泄密警示');
        assert.equal(rAnnot.annotated, 1);
    }

    // R3-#8: excludeNpcRecord / removeNpc 不得因重叠别名误删或封锁另一位已登记 NPC
    {
        const g8 = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        g8.registerNpc('陆离', '陆离', []);
        g8.registerNpc('沈星', '沈星', ['队长']);
        // 模拟用户或旧数据为陆离配置了与另一位已登记角色沈星重叠的别名
        g8.npcs.get('陆离').aliases = ['沈星', '队长'];
        assert.equal(g8.npcs.has('陆离') && g8.npcs.has('沈星'), true);
        await g8.ingestEvent({
            event: { id: 'e_r8', messageId: 0, participants: ['陆离', '沈星'] },
            facts: [{ id: 'f_r8', content: '两人同在港口值班' }],
            epistemicGrants: [
                { npcId: '陆离', factId: 'f_r8', sourceType: 'ACTOR' },
                { npcId: '沈星', factId: 'f_r8', sourceType: 'ACTOR' }
            ]
        }, { skipEmbedding: true });
        g8.switchSwipeBranch(0, 0, 1);
        g8.switchSwipeBranch(0, 1, 0);

        const ok = g8.removeNpc('陆离');
        assert.equal(ok, true);
        assert.equal(g8.npcs.has('陆离'), false, 'R3-#8: 被删角色陆离应从列表移除');
        assert.equal(g8.knowledgeEdges.has('陆离'), false, 'R3-#8: 被删角色陆离的认知边应清除');
        assert.equal(g8.npcs.has('沈星'), true, 'R3-#8: 另一位已登记角色沈星绝不可被重叠别名误删');
        assert.equal(g8.knowledgeEdges.get('沈星')?.has('f_r8'), true, 'R3-#8: 沈星的认知边必须完好保留');
        assert.equal(g8.findExcludedNpc('沈星'), null, 'R3-#8: 沈星的主名不得被写进排除名单');
        assert.equal(g8.findExcludedNpc('队长'), null, 'R3-#8: 沈星仍在使用的共享别名也不得被封锁');
        assert.ok(g8.findExcludedNpc('陆离'), 'R3-#8: 陆离自身仍应处于排除名单');
    }

    // R3-#1, R3-#3, R3-#4, R3-#7, R3-#10: index.js 端到端沙箱验证
    {
        let source = runtimeSource();
        source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

        const handlers = new Map();
        let readyPromise;
        let mountedActions = null;
        let graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        let mockSummaryOutput = '';
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                speakerMode: 'manual',
                activeSpeaker: '陆离',
                recentWindowSize: 16,
                topK: 8,
                maskAbsentHistory: true,
                isolationMode: 'strict',
                transamWindowOwner: 'auto',
                transamArchivePolicy: 'compatible',
                summaryApi: {
                    mode: 'openai-compatible',
                    baseUrl: 'https://api.example.com/v1',
                    model: 'old-model',
                    vault: { cipher: 'legacy_cipher_blob', iv: 'iv1' }
                },
                vectorApi: { mode: 'disabled' }
            }
        };
        const context = {
            chatId: 'r3-chat',
            getCurrentChatId: () => context.chatId,
            name2: '陆离',
            characters: [{ name: '陆离' }],
            chat: [],
            chatMetadata: {},
            loadWorldInfo: async () => null,
            saveChat: async () => {},
            saveMetadata: async () => {}
        };
        const sandbox = {
            ...backfill,
            ...ghostHide,
            ...backendSync,
            ...providerApi,
            generateSummary: async () => mockSummaryOutput,
            ...npcRepair,
            ...transamBridge,
            auditMemory: () => ({ totals: {}, conflicts: [], duplicates: [] }),
            encryptProviderKey: async () => ({ cipher: 'new_cipher' }),
            decryptProviderKey: async () => '',
            sameVaultBinding: (a, b) => (a?.baseUrl || '') === (b?.baseUrl || '') && (a?.mode || '') === (b?.mode || ''),
            validVault: (v) => Boolean(v && typeof v === 'object' && v.cipher),
            confirmProviderSettingsSave: async () => ({ ok: true }),
            enqueueProviderSave: async (fn) => fn(),
            ensureDisplayHideRegex: () => false,
            createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
            mountMemoryWand: (a) => { mountedActions = a; return true; },
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            console,
            URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
            toastr: { info() {}, warning() {}, error() {}, success() {} },
            jQuery: (arg) => {
                if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; } };
            },
            extension_settings: settings,
            eventSource: { on: (e, h) => handlers.set(e, h), makeLast: () => {} },
            event_types: {
                CHAT_CHANGED: 'chat_changed',
                MESSAGE_RECEIVED: 'message_received',
                MESSAGE_DELETED: 'message_deleted',
                CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
            },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: () => {},
            getRequestHeaders: () => ({}),
            saveSettings: async () => {},
            saveSettingsDebounced: () => {},
            getContext: () => context,
            GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async deleteGraph() {} },
            EmbeddingService: class { async embedText() { return null; } },
            LongTermEpistemicGraph: class { constructor() { graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false })); return graphInstance; } },
            importGraphJsonImpl: async () => ({}),
            exportGraphJsonImpl: () => '{}',
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0,
            globalThis: null
        };
        sandbox.globalThis = sandbox;
        Object.assign(sandbox,runtimeModules);
        vm.runInNewContext(source, sandbox, { filename: 'index.js' });
        await readyPromise;

        // R3-#1 [P1]: 楼 1 被三红事后打标 ta_big_summary_v1 后，删掉无关的楼 3 不可触发楼 1 误判截断
        context.chatId = 'r3-p1-identity';
        context.chatMetadata = {};
        const f0 = { is_user: true, name: '玩家', send_date: '2026-12-09 01:00:00', mes: '第0楼开场' };
        const f1 = { is_user: false, name: '沈星', send_date: '2026-12-09 01:01:00', mes: '第1楼重要历史剧情' };
        const f2 = { is_user: true, name: '玩家', send_date: '2026-12-09 01:02:00', mes: '第2楼回应' };
        const f3 = { is_user: false, name: '沈星', send_date: '2026-12-09 01:03:00', mes: '第3楼待删尾楼' };
        context.chat = [f0, f1, f2, f3];
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('陆离');
        graphInstance.registerNpc('沈星');
        await graphInstance.ingestEvent({
            event: { id: 'e_f1', messageId: 1, participants: ['沈星'] },
            facts: [{ id: 'f_f1', content: '楼1核心记忆不得被误截断' }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_f1', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        await graphInstance.ingestEvent({
            event: { id: 'e_f3', messageId: 3, participants: ['沈星'] },
            facts: [{ id: 'f_f3', content: '楼3待删事实' }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_f3', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        // 模拟三红大总结对楼 1 写入动态归档元数据
        f1.is_system = true;
        f1.extra = { [META]: { batch: 'batch_after_snapshot', floor: 1 } };
        // 删除无关的楼 3
        context.chat = [f0, f1, f2];
        await handlers.get('message_deleted')();
        assert.equal(graphInstance.facts.has('f_f1'), true, 'R3-#1 (P1): 三红给楼 1 写入 ta_big_summary_v1 后，删楼 3 绝不可导致楼 1 的记忆被误截断');
        assert.equal(graphInstance.facts.has('f_f3'), false, 'R3-#1 (P1): 被删的楼 3 事实应正常回滚');

        // R3-#3: continue 续写请求必须保留最后一条被续写助手回复中的 <ta_graph_delta>，同时继续剥离更早的历史助手回复
        const outContOpen = {
            type: 'continue',
            messages: [
                { role: 'assistant', content: '旧助手消息<ta_graph_delta>{"facts":[]}</ta_graph_delta>' },
                { role: 'user', content: '继续' },
                { role: 'assistant', content: '<ta_zh>正写到一半</ta_zh><ta_graph_delta>{"facts":[{"content":"未写完' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(outContOpen);
        assert.ok(!outContOpen.messages[0].content.includes('<ta_graph_delta>'), 'R3-#3: continue 时更早的历史助手消息仍须剥离 <ta_graph_delta>');
        assert.ok(outContOpen.messages[2].content.includes('<ta_graph_delta>{"facts":[{"content":"未写完'), 'R3-#3: continue 时最后一条正在续写的助手回复必须保留未闭合 <ta_graph_delta>');

        const outContClosed = {
            type: 'continue',
            messages: [
                { role: 'assistant', content: '<ta_zh>已完成</ta_zh><ta_graph_delta>{}</ta_graph_delta>' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(outContClosed);
        assert.ok(outContClosed.messages[0].content.includes('<ta_graph_delta>{}</ta_graph_delta>'), 'R3-#3: continue 时已闭合的尾条 <ta_graph_delta> 也须保留供三红格式护栏判定已闭合');

        // R3-#4: (a) 未打补丁纯提示词压缩消息通过唯一 <ta_record> 内文定位到受限楼并脱敏；(b) strict 下无法定位的未知 <ta_record> 强制脱敏
        context.chatId = 'r3-unmatched-record';
        context.chatMetadata = {};
        context.chat = [
            { is_user: false, name: '沈星', mes: '<ta_zh>公开第0楼长正文内容</ta_zh><ta_record>【历史摘要】\n公开码头交接</ta_record>' },
            { is_user: false, name: '沈星', mes: '<ta_zh>私密第1楼长正文内容</ta_zh><ta_record>【历史摘要】\n楼1绝密暗语9981</ta_record>' }
        ];
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('陆离');
        graphInstance.registerNpc('沈星');
        graphInstance.messagePresence.set(0, new Set(['陆离', '沈星']));
        await graphInstance.ingestEvent({
            event: { id: 'e_sec_r4', messageId: 1, participants: ['沈星'] },
            facts: [{ id: 'f_sec_r4', content: '楼1绝密暗语9981', isSecret: true }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_sec_r4', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });

        const outRecordOnly = {
            type: 'normal',
            messages: [
                // 模拟未打补丁三红压缩：不含 __taFloor，不含 <ta_zh> 前缀，仅保留 <ta_record> 块
                { role: 'assistant', content: '<ta_record>【历史摘要】\n楼1绝密暗语9981</ta_record>' },
                // 模拟完全无法在 rawChat 中定位的未验证 <ta_record> + 他人内心块
                { role: 'assistant', content: '<ta_npc_inner>沈星：暗中算计</ta_npc_inner><ta_record>【历史摘要】\n无来源绝密口令7744</ta_record>' }
            ]
        };
        await handlers.get('chat_completion_settings_ready')(outRecordOnly);
        assert.ok(!outRecordOnly.messages[0].content.includes('9981'), 'R3-#4(a): 无 __taFloor 的纯 <ta_record> 压缩消息必须通过内文匹配定位到楼 1 并脱敏');
        assert.ok(!outRecordOnly.messages[1].content.includes('7744'), 'R3-#4(b): strict 模式下无法匹配来源楼层的 <ta_record> 绝不可原样放行');
        assert.ok(!outRecordOnly.messages[1].content.includes('暗中算计'), 'R3-#4(b): strict 模式下未匹配楼层的他人内心块也必须剥离');

        // R3-#7: 修改模型等无关字段且未清密钥时必须保留旧版加密 vault；显式传 apiKey: null 时才移除
        await mountedActions.saveApis({
            summary: { mode: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'new-model', apiKey: '' }
        });
        assert.equal(settings['st-epistemic-graph-rag'].summaryApi.model, 'new-model');
        assert.equal(settings['st-epistemic-graph-rag'].summaryApi.vault?.cipher, 'legacy_cipher_blob', 'R3-#7: 仅修改模型时必须保留未变绑定的旧版加密 vault');

        await mountedActions.saveApis({
            summary: { mode: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'new-model', apiKey: null }
        });
        assert.equal(settings['st-epistemic-graph-rag'].summaryApi.vault, undefined, 'R3-#7: 显式清除密钥（apiKey: null）时必须移除旧版 vault');

        // R3-#10: 回填写入循环必须将 ingestEvent 拒绝的授权计入 refusedGrantCount 并令 archiveComplete=false
        context.chatId = 'r3-refused-grants';
        const bfRow0 = { is_user: false, name: '旁白', is_system: true, mes: '陆离在钟楼低声念出口令，沈星站在远处张望。', extra: { [META]: { batch: 'b10', floor: 0 } } };
        context.chat = [bfRow0];
        const bfBook = {
            entries: {
                0: {
                    content: '陆离在钟楼低声念出口令，沈星站在远处张望。',
                    extra: { [META]: { batch: 'b10', index: 0, source: [[0, backfill.floorStamp(bfRow0)]] } }
                }
            }
        };
        context.chatMetadata = { [META]: { book: 'BookR10', ownerChatId: 'r3-refused-grants' } };
        context.loadWorldInfo = async () => bfBook;
        await handlers.get('chat_changed')();
        graphInstance.registerNpc('陆离');
        graphInstance.registerNpc('沈星');
        mockSummaryOutput = JSON.stringify({
            items: [{
                source: 0,
                participants: ['陆离', '沈星'],
                facts: [{
                    id: 'f1',
                    content: '陆离在钟楼低声念出口令',
                    quote: '陆离在钟楼低声念出口令',
                    requiresAbilities: ['唇语']
                }],
                grants: [
                    { npcId: '陆离', factId: 'f1', sourceType: 'ACTOR', quote: '陆离在钟楼低声念出口令' },
                    // 引文与在场完全通过 decodeBatch（skippedCount=0），但沈星没有「唇语」能力 -> 被 ingestEvent 拒绝
                    { npcId: '沈星', factId: 'f1', sourceType: 'WITNESS', quote: '沈星站在远处张望', noticedCue: '站在远处张望' }
                ]
            }]
        });
        await sandbox.startBackfill('book');
        const bfEv = [...graphInstance.events.values()].find(e => e.backfill?.book === 'BookR10');
        assert.ok(bfEv, 'R3-#10: 回填事件应成功入库');
        assert.equal(bfEv.backfill.refusedGrantCount, 1, 'R3-#10: 被 ingestEvent 拒绝的授权数必须记入 refusedGrantCount');
        assert.equal(bfEv.backfill.archiveComplete, false, 'R3-#10: 只要存在被拒授权，archiveComplete 必须为 false');

        // 验证兼容模式 filterConvertedArchive 不会移除该不完整转换的原始归档
        const outCompat = {
            type: 'normal',
            messages: [{ role: 'system', content: '[TRANS-AM CHAT EVENT ARCHIVE]\nAUTHORITATIVE HISTORICAL CONTINUITY\n\n陆离在钟楼低声念出口令，沈星站在远处张望。' }]
        };
        const rCompat = await backfill.filterConvertedArchive(outCompat, context, graphInstance, { requireKnowledge: true });
        assert.equal(rCompat.removed, 0, 'R3-#10: 含被拒授权的不完整转换归档在兼容模式下不得被静默移除');
        assert.equal(outCompat.messages.length, 1);
    }

    // R3-#6 & R3-#12: 补丁控制台跨聊天队列（不跨聊执行 + 切回源聊自动补跑）与同步按钮禁用/异步错误反馈
    const consoles = [syntheticConsole];
    for (const [version, patched] of realPresets) {
        if (version === '1.4.0.0') continue;
        consoles.push(patched.extensions.tavern_helper.scripts.find(s => s.content.includes('taReconcilePendingByChat')).content);
    }
    for (const consoleCode of consoles) {

        // 核对源码关键挂载点：CHAT_CHANGED 触发补跑、dispose 清空队列
        assert.ok(consoleCode.includes('CHAT_CHANGED') && consoleCode.includes('drainTaReconcileIfReady'), 'R3-#6: 控制台必须在 CHAT_CHANGED 中触发切回源聊补跑');
        assert.ok(consoleCode.includes('taReconcilePendingByChat.clear()'), 'R3-#6: dispose 时必须清空按聊天分桶的待跑队列');

        // 提取真实的 reconcile + drain 运行时进行跨聊天实测
        const bridgeStart = consoleCode.indexOf('/* haro-bridge v1 P8-P11-D4-D6-bridge-core */');
        const cardStart = consoleCode.indexOf('// P8 + P11: 控制台「🧠 哈罗记忆库联调」卡片');
        assert.ok(bridgeStart > 0 && cardStart > bridgeStart);
        const reconcileChunk = consoleCode.slice(bridgeStart, cardStart);

        let activeChatId = 'chat-A';
        const rowsByChat = {
            'chat-A': [{ message_id: 0, is_hidden: true, message: 'A1', extra: { [META]: { batch: 'BA', floor: 1 } } }],
            'chat-B': [{ message_id: 0, is_hidden: true, message: 'B1', extra: { [META]: { batch: 'BB', floor: 1 } } }]
        };
        const bookByChat = {
            'chat-A': [
                { enabled: true, content: 'EA0', extra: { [META]: { batch: 'BA', index: 0, source: [[0, 'fp:A0']] } } },
                { enabled: true, content: 'EA1', extra: { [META]: { batch: 'BA', index: 1, source: [[1, 'fp:A1']] } } }
            ],
            'chat-B': [
                { enabled: true, content: 'EB0', extra: { [META]: { batch: 'BB', index: 0, source: [[0, 'fp:B0']] } } },
                { enabled: true, content: 'EB1', extra: { [META]: { batch: 'BB', index: 1, source: [[1, 'fp:B1']] } } }
            ]
        };
        let releaseFirstWb;
        let wbCalls = 0;
        const emitted = [];
        const rt6 = new Function(
            'host', 'quickDisposed', 'bigSummaryBusy', 'pendingWriteBusy', 'bigSummaryKey', 'bigSummaryPendingName',
            'bigSummaryContext', 'resolveActiveSummaryBookName', 'isOwnedSummaryBook', 'resolveThFn',
            'bigSummaryRows', 'bigSummaryEntries', 'bigSummaryFingerprint', 'orphanedSummaryFloors',
            'bigSummaryPendingEntry', 'extractPendingLines', 'formatPendingEntryContent',
            'quickApi', 'resolveActiveTier', 'readHistoryFloors', 'collectSameOriginWindows', 'refreshHaroBridgeCard',
            `${reconcileChunk}\nreturn { reconcileOnMessageMutation, drainTaReconcileIfReady, taReconcilePendingByChat };`
        )(
            {
                CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
                dispatchEvent: (e) => emitted.push({ name: e.type, detail: e.detail })
            },
            false, false, false, META, '📌 未决定事项',
            () => ({ chat: rowsByChat[activeChatId], getCurrentChatId: () => activeChatId, saveChat: async () => {} }),
            () => ({ bookName: `Book_${activeChatId}`, lostRecorded: false }),
            () => true,
            (name) => {
                if (name === 'getWorldbook') return async () => {
                    wbCalls++;
                    const cid = activeChatId;
                    if (wbCalls === 1) await new Promise(r => { releaseFirstWb = r; });
                    return bookByChat[cid];
                };
                if (name === 'setChatMessages') return async (updates) => {
                    const targetRows = rowsByChat[activeChatId];
                    for (const u of updates) {
                        const row = targetRows.find(r => r.message_id === u.message_id);
                        if (row) { row.is_hidden = u.is_hidden; row.extra = u.extra; }
                    }
                };
                if (name === 'updateWorldbookWith') return async (_b, fn) => fn(bookByChat[activeChatId]);
                return null;
            },
            c => c,
            b => b.filter(e => e.enabled && e.extra?.[META]?.batch),
            r => `fp:${r.message}`,
            () => [],
            () => null, () => [], () => '',
            { get: () => null }, () => '4H', () => 5, () => [], () => {}
        );

        // chat-A 开始第一次在途同步，期间 chat-A 到达 deleted 入队，随后在完成前切到 chat-B
        const pFirst = rt6.reconcileOnMessageMutation('edited');
        await new Promise(r => setTimeout(r, 5));
        await rt6.reconcileOnMessageMutation('deleted');
        assert.equal(rt6.taReconcilePendingByChat.get('chat-A'), 'deleted');
        activeChatId = 'chat-B';
        releaseFirstWb();
        await pFirst;
        await new Promise(r => setTimeout(r, 15));

        assert.equal(rowsByChat['chat-B'][0].is_hidden, true, 'R3-#6: 切到 chat-B 后，chat-A 的排队任务绝不可操作 chat-B 的楼层');
        assert.equal(emitted.length, 0, 'R3-#6: 切到 chat-B 后不得派发失效事件');
        assert.equal(rt6.taReconcilePendingByChat.get('chat-A'), 'deleted', 'R3-#6: chat-A 的待补跑记录应保留等待切回');

        // 切回 chat-A 并触发 CHAT_CHANGED -> drainTaReconcileIfReady()
        activeChatId = 'chat-A';
        rt6.drainTaReconcileIfReady();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(rowsByChat['chat-A'][0].is_hidden, false, 'R3-#6: 切回 chat-A 后必须自动补跑并恢复失效批次的隐藏楼层');
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0].detail.chatId, 'chat-A');
        assert.equal(emitted[0].detail.batch, 'BA');

        // R3-#12: 实测控制台 refreshHaroBridgeCard 禁用逻辑与 [data-ta-haro-sync] 异步异常捕获
        const cardEnd = consoleCode.indexOf('const miniHaroBtnEl = fabPod.querySelector', cardStart);
        assert.ok(cardEnd > cardStart);
        const cardChunk = consoleCode.slice(cardStart, cardEnd);
        const makeBtn = () => ({ textContent: '', disabled: false, title: '', style: {}, onclick: null });
        const els = {
            '[data-ta-haro-pill]': { textContent: '', style: {} },
            '[data-ta-haro-meta]': { textContent: '', style: {} },
            '[data-ta-haro-gate-tip]': { textContent: '', hidden: true, style: {} },
            '[data-ta-haro-toggle-rule]': makeBtn(),
            '[data-ta-haro-open]': makeBtn(),
            '[data-ta-haro-sync]': makeBtn()
        };
        const fakeCard = {
            className: '',
            style: {},
            innerHTML: '',
            append(...children) { for (const el of children) els[el.selector] = el; },
            querySelector: (sel) => els[sel] || null
        };
        const fakeSummaryStatus = { textContent: '' };
        const banners = [];
        let mockHasBook = false;
        let syncReject = true;
        const cardInit = new Function(
            'doc', 'summaryPage', 'fabPod', 'host', 'bigSummaryBusy', 'summaryStatus', 'showBanner',
            'readTaBridgeSnapshot', 'syncTaBridgeState', 'quickApi', 'historyUiText',
            `${cardChunk}\nreturn { refreshHaroBridgeCard };`
        );
        const fakeDoc = { createElement: tag => tag === 'section' ? fakeCard : {
            style: {}, setAttribute(name) { this.selector = '[' + name + ']'; },
        } };
        const fakeHost = {
            addEventListener() {},
            __haroMemory__: {
                v: 1,
                enabled: true,
                busy: false,
                status: () => ({ enabled: true, busy: false, factCount: 5, npcCount: 2, activeSpeaker: '陆离', blockingHiddenCount: 0, transamCoordinated: true }),
                syncTransam: async () => {
                    if (syncReject) throw new Error('网络超时');
                    return { syncOutcome: 'synced' };
                }
            }
        };
        const { refreshHaroBridgeCard } = cardInit(
            fakeDoc, { prepend() {} }, { querySelector: () => null }, fakeHost, false, fakeSummaryStatus,
            (html) => banners.push(html),
            () => ({ activeTier: '4H', historyFloors: 5, historyStepped: true, modules: { historyWindow: true, haroMemory: true, bigSummary: mockHasBook, epistemicGate: true } }),
            () => {}, { name: () => 'p', update: async () => {} }, historyUiText
        );
        refreshHaroBridgeCard();
        if (cardChunk.includes('historyUiText(')) {
            assert.match(els['[data-ta-haro-meta]'].textContent, /三红保留至少 5 楼全文/);
        }
        assert.equal(els['[data-ta-haro-sync]'].disabled, true, 'R3-#12: 未绑定总结书（modules.bigSummary=false）时同步按钮必须禁用');

        mockHasBook = true;
        refreshHaroBridgeCard();
        assert.equal(els['[data-ta-haro-sync]'].disabled, false, 'R3-#12: 已绑定总结书且空闲时同步按钮应启用');

        // 点击触发拒绝的 syncTransam -> 必须被捕获并反馈到 summaryStatus 与 showBanner，且恢复按钮可用
        await els['[data-ta-haro-sync]'].onclick();
        assert.ok(fakeSummaryStatus.textContent.includes('网络超时'), 'R3-#12: syncTransam 拒绝时必须向 summaryStatus 汇报具体失败原因');
        assert.ok(banners.some(b => b.includes('网络超时')), 'R3-#12: syncTransam 拒绝时必须调用 showBanner 提醒用户');
        assert.equal(els['[data-ta-haro-sync]'].disabled, false, 'R3-#12: 同步异常结束后 finally 必须恢复按钮可用状态');
    }

    // R3-#9 & R3-#11: memory_panel.js 运行时验证（跨会话重开 panelHtml 不抛 ReferenceError + auditMemory 自动切设置页并提示）
    {
        let panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8');
        // 核对 panelHtml 源码绝不引用 panel.querySelector，且 refreshMemoryPanel 仍保留 DOM 清理
        const pHtmlStart = panelSrc.indexOf('function panelHtml(');
        const pHtmlEnd = panelSrc.indexOf('\nfunction ', pHtmlStart + 20);
        assert.ok(pHtmlStart > 0 && pHtmlEnd > pHtmlStart);
        assert.ok(!panelSrc.slice(pHtmlStart, pHtmlEnd).includes('panel.querySelector'), 'R3-#9: panelHtml 构造字符串阶段绝不可访问未定义的 panel');

        const cleaned = panelSrc
            .replace(/^import[\s\S]*?;\r?\n/gm, '')
            .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
        let currentChatId = 'chat-A';
        let activeTabSeen = '';
        let scrolled = false;
        const auditNode = { hidden: true, textContent: '', scrollIntoView: () => { scrolled = true; } };
        const noticeNode = { hidden: true, textContent: '', dataset: {} };
        const fakeTabNodes = [
            { dataset: { tab: 'overview' }, classList: { toggle() {} }, setAttribute() {} },
            { dataset: { tab: 'settings' }, classList: { toggle() {} }, setAttribute() {} }
        ];
        const fakePanelNodes = [
            { dataset: { panel: 'overview' }, hidden: false },
            { dataset: { panel: 'settings' }, hidden: true }
        ];
        const fakePanelEl = {
            dataset: {},
            addEventListener: () => {},
            querySelector: (sel) => {
                if (sel === '[data-state="auditReport"]') return auditNode;
                if (sel === '[data-state="notice"]') return noticeNode;
                return null;
            },
            querySelectorAll: (sel) => {
                if (sel.includes('tab')) return fakeTabNodes;
                if (sel.includes('panel')) return fakePanelNodes;
                return [];
            }
        };
        const panelSandbox = {
            Popup: class {
                constructor(html, _type, _title, opts) {
                    this.html = html;
                    this.opts = opts;
                    this.dlg = { querySelector: (sel) => (sel === '#eg-memory-panel' ? fakePanelEl : null) };
                }
                show() {}
                completeCancelled() { this.opts?.onClose?.(); }
            },
            POPUP_TYPE: { DISPLAY: 1 },
            HARO_OPEN_DATA_URL: 'data:image/png;base64,ok',
            HARO_CLOSED_DATA_URL: 'data:image/png;base64,ok',
            document: {
                getElementById: () => fakePanelEl,
                querySelector: (sel) => (typeof sel === 'string' && sel.includes('eg-') ? fakePanelEl : null),
                querySelectorAll: () => []
            },
            window: {},
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0,
            clearTimeout: () => {},
            console, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, Map, Set
        };
        vm.runInNewContext(`${cleaned}\nglobalThis.__panelTest = {
            setActions: a => { actions = a; },
            setMatrixChat: c => { matrixDetailChatId = c; },
            getMatrixChat: () => matrixDetailChatId,
            setTab: t => { activeTab = t; },
            getTab: () => activeTab,
            panelHtml,
            openMemoryCenter,
            handleClick
        };`, panelSandbox, { filename: 'memory_panel.js' });

        const pt = panelSandbox.__panelTest;
        const makeState = () => ({
            chatName: currentChatId,
            hasChat: true,
            running: false,
            factCount: 1,
            vectorCount: 0,
            summaryApi: { mode: 'tavern' },
            vectorApi: { mode: 'disabled' },
            providerProfiles: [],
            keyStatus: {},
            settings: { enabled: true },
            inspector: {
                chatId: currentChatId,
                activeSpeaker: '陆离',
                npcs: [],
                factCount: 1,
                eventCount: 1,
                coveredFloorCount: 0,
                pluginHiddenCount: 0,
                totalHiddenCount: 0,
                transam: { detected: false }
            }
        });
        pt.setActions({
            getState: makeState,
            auditMemory: () => ({ totals: { facts: 10 }, conflicts: [{ id: 'c1' }], duplicates: [{ id: 'd1' }, { id: 'd2' }] })
        });

        // R3-#9: 模拟旧聊天留下 matrixDetailChatId='chat-A'，切到 chat-B 后调用 panelHtml 与 openMemoryCenter 均不抛 ReferenceError 且重置
        pt.setMatrixChat('chat-A');
        currentChatId = 'chat-B';
        const html = pt.panelHtml(makeState());
        assert.ok(typeof html === 'string' && html.includes('data-state="auditReport"'), 'R3-#9: 切换聊天后执行 panelHtml 必须正常生成 HTML 而不抛 ReferenceError');
        assert.equal(pt.getMatrixChat(), '', 'R3-#9: panelHtml 检测到聊天已切换时必须重置过期 matrixDetailChatId');

        // R3-#11: 打开 overview 标签后点击 auditMemory 应留在 overview 就地展示体检卡片、填充报告、弹出计数提示并滚动可见
        assert.equal(pt.openMemoryCenter('overview'), true);
        await pt.handleClick({
            target: {
                closest: (sel) => (sel.includes('[data-action]') ? { dataset: { action: 'auditMemory' }, matches: () => false } : null)
            }
        });
        activeTabSeen = pt.getTab();
        assert.equal(activeTabSeen, 'overview', 'R3-#11: 在总览页点击体检后应留在 overview 页就地展示报告');
        assert.equal(auditNode.hidden, false, 'R3-#11: auditReport 必须取消隐藏');
        assert.ok(auditNode.textContent.includes('"conflicts"'), 'R3-#11: auditReport 必须填入 JSON 体检结果');
        assert.ok(noticeNode.textContent.includes('冲突 1 项') && noticeNode.textContent.includes('重复 2 项'), 'R3-#11: 必须给出含冲突与重复数量的结果提示');
        assert.equal(scrolled, true, 'R3-#11: 体检报告节点应调用 scrollIntoView 滚入视野');
    }
}

// 10. 三红归档失效（sourceDeleted）后，仅来自已删剧情的旧事实必须彻底退出下一轮提示词（含单角色、群像与完整拦截器链路）
{
    // 10.1 图谱引擎层：跨多楼批次 b_jade 被删一楼后触发失效 -> 「沈星拿到玉佩」与衍生 npcRepair 均退出召回/提示词，幸存记忆正常保留
    {
        const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
        g.registerNpc('沈星');
        g.registerNpc('陆离');

        await g.ingestEvent({
            event: {
                id: 'eg-backfill:["book","TA","b_jade",0]:0',
                messageId: 3,
                participants: ['沈星', '陆离'],
                backfill: {
                    book: 'TA',
                    batch: 'b_jade',
                    stamp: 'st_jade',
                    refs: [[1, 'fp1'], [2, 'fp2'], [3, 'fp3']],
                    usable: true,
                    archiveComplete: true
                }
            },
            facts: [{
                id: 'f_jade',
                content: '沈星在旧港口暗室拿到玉佩。',
                entities: ['沈星', '玉佩', '旧港口'],
                keywords: ['玉佩', '沈星']
            }],
            epistemicGrants: [
                { npcId: '沈星', factId: 'f_jade', sourceType: 'ACTOR' },
                { npcId: '陆离', factId: 'f_jade', sourceType: 'WITNESS' }
            ]
        }, { skipEmbedding: true });

        await g.ingestEvent({
            event: {
                id: 'npc-repair:["沈星","book:b_jade","s1"]',
                messageId: 3,
                participants: ['沈星'],
                npcRepair: {
                    sourceKind: 'summary',
                    sourceKey: '["book","TA","b_jade",0]',
                    contributingBatches: ['b_jade'],
                    refs: [[1, 'fp1'], [3, 'fp3']]
                }
            },
            facts: [{
                id: 'f_jade_repair',
                content: '沈星把玉佩穗子收进袖袋。',
                entities: ['沈星', '玉佩穗子'],
                keywords: ['玉佩穗子']
            }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_jade_repair', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });

        // 另一批次幸存记忆（未失效）
        await g.ingestEvent({
            event: {
                id: 'eg-backfill:["book","TA","b_keep",0]:0',
                messageId: 6,
                participants: ['沈星', '陆离'],
                backfill: {
                    book: 'TA',
                    batch: 'b_keep',
                    stamp: 'st_keep',
                    refs: [[5, 'fp5'], [6, 'fp6']],
                    usable: true,
                    archiveComplete: true
                }
            },
            facts: [{
                id: 'f_keep',
                content: '陆离修好了钟楼的青铜怀表。',
                entities: ['陆离', '青铜怀表'],
                keywords: ['青铜怀表']
            }],
            epistemicGrants: [
                { npcId: '陆离', factId: 'f_keep', sourceType: 'ACTOR' },
                { npcId: '沈星', factId: 'f_keep', sourceType: 'WITNESS' }
            ]
        }, { skipEmbedding: true });

        // 失效前应能正常召回「沈星拿到玉佩」
        const beforeRes = await g.retrieveContextForNpc({ npcId: '沈星', queryText: '玉佩在哪？', currentMsgId: 10, topK: 8 });
        assert.ok(beforeRes.activeFacts.some(f => f.factId === 'f_jade'), '前置：批次未失效前应召回「沈星拿到玉佩」');

        // 模拟删掉第 2 楼（幸存楼 1、3 仍在 refs 中，所以 shiftFloorsAfterDelete 不会删掉事件）+ 三红发送批次失效事件
        g.recordRecallUsage(7, '沈星', ['f_jade']);
        g.shiftFloorsAfterDelete(2);
        const inv = g.markTransamBatchInvalidated('b_jade', [1, 2]);
        assert.equal(inv.markedEvents, 2, '失效批次与衍生补缺均应被标为 sourceDeleted');
        assert.equal(g.recallLog.get(6)?.get('沈星')?.has('f_jade') || false, false, '失效事实对应的 recallLog 提及必须清理');

        // 单角色召回 + 提示词构建：绝不能再出现「玉佩」与衍生补缺
        const afterRes = await g.retrieveContextForNpc({ npcId: '沈星', queryText: '玉佩和玉佩穗子以及青铜怀表在哪？', currentMsgId: 10, topK: 8 });
        assert.ok(!afterRes.activeFacts.some(f => f.factId === 'f_jade' || f.factId === 'f_jade_repair'), 'sourceDeleted 事实绝不可进入下一轮 activeFacts');
        assert.ok(!afterRes.historicalFacts.some(f => f.factId === 'f_jade' || f.factId === 'f_jade_repair'), 'sourceDeleted 事实绝不可进入下一轮 historicalFacts');
        assert.ok(afterRes.activeFacts.some(f => f.factId === 'f_keep'), '未失效批次的幸存记忆必须正常召回');

        const singlePrompt = g.buildEpistemicPrompt({
            npcId: '沈星',
            activeFacts: afterRes.activeFacts,
            historicalFacts: afterRes.historicalFacts
        });
        assert.ok(!singlePrompt.includes('玉佩'), '下一轮发给模型的单角色提示词绝不可包含已失效归档的「沈星拿到玉佩」');
        assert.ok(singlePrompt.includes('青铜怀表'), '单角色提示词应保留未失效的幸存记忆');

        // 纵深防御：即使外部直接把已失效的 fact 对象塞进 buildEpistemicPrompt，也必须被过滤掉
        const directGuardPrompt = g.buildEpistemicPrompt({
            npcId: '沈星',
            activeFacts: beforeRes.activeFacts,
            historicalFacts: []
        });
        assert.ok(!directGuardPrompt.includes('玉佩'), 'buildEpistemicPrompt 入口必须兜底过滤 sourceDeleted 事实');

        // 群像提示词同样绝不可包含已失效事实
        const scenePrompt = await g.buildSceneEpistemicPrompt(['沈星', '陆离'], 10, '玉佩和青铜怀表', { topK: 8 });
        assert.ok(!scenePrompt.includes('玉佩'), '下一轮群像提示词绝不可包含已失效归档的「沈星拿到玉佩」');
        assert.ok(scenePrompt.includes('青铜怀表'), '群像提示词应保留幸存记忆');
    }

    // 10.2 端到端沙箱：transam:summary-invalidated 触发后，epistemicGraphInterceptor 实际注入给模型的提示词不再包含「沈星拿到玉佩」
    {
        let source = runtimeSource();
        source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
        const prompts = new Map();
        const handlers = new Map();
        const bridgeListeners = new Map();
        let readyPromise;
        let mountedActions = null;
        let graphInstance = null;
        const settings = {
            'st-epistemic-graph-rag': {
                enabled: true,
                speakerMode: 'manual',
                activeSpeaker: '沈星',
                recentWindowSize: 16,
                topK: 8,
                maskAbsentHistory: true,
                transamWindowOwner: 'auto'
            }
        };
        const context = {
            chatId: 'jade-invalidated-e2e',
            getCurrentChatId: () => 'jade-invalidated-e2e',
            name2: '沈星',
            characters: [{ name: '沈星' }],
            chat: [
                { is_user: true, name: '玩家', mes: '开场白' },
                { is_user: false, name: '沈星', mes: '楼1幸存剧情' },
                { is_user: false, name: '沈星', mes: '楼2拿玉佩剧情（将被删）' },
                { is_user: false, name: '沈星', mes: '楼3幸存剧情' },
                { is_user: true, name: '玩家', mes: '沈星，那块玉佩现在还在你身上吗？顺便问下青铜怀表修好了吗？' }
            ],
            chatMetadata: {},
            saveChat: async () => {},
            saveMetadata: async () => {}
        };
        const mockBridge = {
            v: 1,
            presetVersion: '1.4.1.2',
            activeTier: '4H',
            historyFloors: 5,
            busy: false,
            modules: { timeline: true, historyWindow: true, bigSummary: true, haroMemory: true },
            on(evt, fn) {
                if (!bridgeListeners.has(evt)) bridgeListeners.set(evt, new Set());
                bridgeListeners.get(evt).add(fn);
                return () => bridgeListeners.get(evt)?.delete(fn);
            }
        };
        const sandbox = {
            ...backfill,
            ...ghostHide,
            ...backendSync,
            ...providerApi,
            ...npcRepair,
            ...transamBridge,
            auditMemory: () => ({ totals: {}, conflicts: [], duplicates: [] }),
            encryptProviderKey: async () => ({}),
            decryptProviderKey: async () => '',
            sameVaultBinding: () => true,
            validVault: () => false,
            confirmProviderSettingsSave: async () => ({ ok: true }),
            enqueueProviderSave: async (fn) => fn(),
            ensureDisplayHideRegex: () => false,
            createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
            mountMemoryWand: (a) => { mountedActions = a; return true; },
            refreshMemoryPanel: () => {},
            openMemoryCenter: () => true,
            toggleMemoryCenter: () => true,
            isMemoryCenterOpen: () => false,
            console,
            URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date,
            toastr: { info() {}, warning() {}, error() {}, success() {} },
            jQuery: (arg) => {
                if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
                return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; } };
            },
            extension_settings: settings,
            eventSource: { on: (e, h) => handlers.set(e, h), makeLast: () => {} },
            event_types: {
                CHAT_CHANGED: 'chat_changed',
                MESSAGE_DELETED: 'message_deleted',
                CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready'
            },
            extension_prompt_types: { IN_CHAT: 1 },
            setExtensionPrompt: (k, v) => prompts.set(k, v),
            getRequestHeaders: () => ({}),
            saveSettings: async () => {},
            saveSettingsDebounced: () => {},
            getContext: () => context,
            GraphStorage: class { async loadGraph() { return null; } async saveGraph() {} async deleteGraph() {} },
            EmbeddingService: class { async embedText() { return null; } },
            LongTermEpistemicGraph: class { constructor() { graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false })); return graphInstance; } },
            importGraphJsonImpl: async () => ({}),
            exportGraphJsonImpl: () => '{}',
            document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
            navigator: { clipboard: { writeText: async () => {} } },
            setTimeout: () => 0,
            __taBridge__: mockBridge,
            __taCoreKernel__: { installed: true },
            globalThis: null
        };
        sandbox.globalThis = sandbox;
        Object.assign(sandbox,runtimeModules);
        vm.runInNewContext(source, sandbox, { filename: 'index.js' });
        await readyPromise;
        await handlers.get('chat_changed')();

        graphInstance.registerNpc('沈星');
        await graphInstance.ingestEvent({
            event: {
                id: 'eg-backfill:["book","TA","b_jade_e2e",0]:0',
                messageId: 3,
                participants: ['沈星'],
                backfill: { book: 'TA', batch: 'b_jade_e2e', stamp: 's_jade', refs: [[1, 'fp1'], [2, 'fp2'], [3, 'fp3']], usable: true, archiveComplete: true }
            },
            facts: [{ id: 'f_jade_e2e', content: '沈星拿到玉佩。', entities: ['沈星', '玉佩'], keywords: ['玉佩'] }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_jade_e2e', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });
        await graphInstance.ingestEvent({
            event: { id: 'ev_watch_e2e', messageId: 0, participants: ['沈星'] },
            facts: [{ id: 'f_watch_e2e', content: '青铜怀表已经修好。', entities: ['青铜怀表'], keywords: ['青铜怀表'] }],
            epistemicGrants: [{ npcId: '沈星', factId: 'f_watch_e2e', sourceType: 'ACTOR' }]
        }, { skipEmbedding: true });

        // 删除楼 2 并派发三红失效事件
        context.chat.splice(2, 1);
        await handlers.get('message_deleted')();
        for (const fn of bridgeListeners.get('transam:summary-invalidated') || []) {
            await fn({ chatId: 'jade-invalidated-e2e', batch: 'b_jade_e2e', restoredFloors: [1, 2], _taBridgeInstanceId: 'e2e', _taBridgeEvtId: 1 });
        }
        await new Promise(r => setTimeout(r, 20));

        // 下一轮生成拦截器：实际发给模型的 epistemic_graph_rag 提示词中绝不可再出现「沈星拿到玉佩」
        await sandbox.epistemicGraphInterceptor(context.chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        const injectedPrompt = prompts.get('epistemic_graph_rag') || '';
        assert.ok(!injectedPrompt.includes('沈星拿到玉佩') && !injectedPrompt.includes('玉佩'), '端到端拦截器：三红批次失效后，「沈星拿到玉佩」必须从下一轮发给模型的提示词中彻底消失');
        assert.ok(injectedPrompt.includes('青铜怀表已经修好'), '端到端拦截器：未失效的幸存记忆仍应正常注入');

        // 知情矩阵仍保留记录并标明 sourceDeleted=true 供作者核查
        const mx = mountedActions.inspectMatrix(40);
        const mxJade = mx.facts.find(f => f.factId === 'f_jade_e2e');
        assert.equal(mxJade?.sourceDeleted, true, '知情矩阵应保留失效条目并标注 sourceDeleted=true 供审计');

        // 11f) 哈罗 v1.0.0 端到端桥接状态：纯后台静默（background + 独立副 API）时 inlineBuildEnabled=false，切回 hybrid 恢复为 true
        const prevSummaryApi = settings['st-epistemic-graph-rag'].summaryApi;
        await mountedActions.saveConfig({ enabled: true, realtimeBuildMode: 'hybrid' });
        assert.equal(sandbox.__haroMemory__?.inlineBuildEnabled, true, 'hybrid 模式下 inlineBuildEnabled 必须为 true');
        settings['st-epistemic-graph-rag'].summaryApi = {
            mode: 'openai-compatible',
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o-mini'
        };
        await mountedActions.saveConfig({ realtimeBuildMode: 'background' });
        assert.equal(sandbox.__haroMemory__?.realtimeBuildMode, 'background', '__haroMemory__ 必须发布当前 realtimeBuildMode');
        assert.equal(sandbox.__haroMemory__?.inlineBuildEnabled, false, 'background + 独立副 API 下 inlineBuildEnabled 必须为 false');
        await mountedActions.saveConfig({ realtimeBuildMode: 'hybrid' });
        assert.equal(sandbox.__haroMemory__?.inlineBuildEnabled, true, '切回 hybrid 后 inlineBuildEnabled 必须恢复为 true');
        settings['st-epistemic-graph-rag'].summaryApi = prevSummaryApi;
    }

    // ---------------------------------------------------------
    // 11. TRANS-AM v1.5.x × Haro v1.0.x 专项回归（P13 缝合迁移助手 + 思维链 + 双轨静默建图联动）
    // ---------------------------------------------------------
    {
        for (const [version, patched15] of realPresets) {
            if (!version.startsWith('1.5.')) continue;
            assert.equal(patched15.extensions?.transam_console?.haroBridgeVersion, 1);

            const console15 = patched15.extensions.tavern_helper.scripts.find(s => s.content.includes('ensurePresetUserPrefsMigrated')).content;
            const kernel15 = patched15.extensions.tavern_helper.scripts.find(s => s.content.includes('isTransAmGraphRagMemoryRequest')).content;

            // 11a) P13 缝合与设置迁移助手补丁完整性校验
            for (const marker of [
                'P13a-norm-conflict',
                'P13b-snapshot-skip-haro',
                'P13c-snapshot-trailers',
                'P13d-migrate-skip-haro',
                'P13e-auto-conflict-skip',
                'P13f-auto-migrate-finalize',
                'P13g-modal-apply-trailers',
                'P13h-manual-conflict-skip',
                'P13i-reset-haro-sync',
                'P13j-import-haro-sync'
            ]) {
                assert.ok(console15.includes(marker), `v${version}-haro 控制台必须包含 ${marker} 迁移兼容补丁`);
            }

            // 11b) 实测 normalizePromptForConflictCheck：联调注入行不触发假冲突，用户真实手改仍能检出
            const normStart = console15.indexOf('function normalizePromptForConflictCheck(');
            const normEnd = console15.indexOf('const TA_STITCH_SECRET_KEY_RX', normStart);
            assert.ok(normStart > 0 && normEnd > normStart);
            const normFn = new Function(`${console15.slice(normStart, normEnd)}; return normalizePromptForConflictCheck;`)();
            const unpatchedContract = '<ta_rule_output_contract>\nBASE RULE\n</ta_rule_output_contract>';
            const patchedContract = '<ta_rule_output_contract>\nBASE RULE\nHARO SLOT 8: When ta-haro-memory is ON, append <ta_graph_delta>.\n</ta_rule_output_contract>';
            const legacyContract = '<ta_rule_output_contract>\nBASE RULE\nHARO TAIL ⑦+: legacy line\n</ta_rule_output_contract>';
            const userEditedContract = '<ta_rule_output_contract>\nBASE RULE + USER CUSTOM EDIT\n</ta_rule_output_contract>';
            assert.equal(normFn('ta-output-contract', unpatchedContract), normFn('ta-output-contract', patchedContract), 'P13a: 原版与联调版的 HARO SLOT 8 差异不得判定为用户手改冲突');
            assert.equal(normFn('ta-output-contract', unpatchedContract), normFn('ta-output-contract', legacyContract), 'P13a: 旧版 HARO TAIL ⑦+ 与新版也不得误判冲突');
            assert.notEqual(normFn('ta-output-contract', userEditedContract), normFn('ta-output-contract', patchedContract), 'P13a: 用户真实手改必须依然能够检出');

            // 11c) 实测 ensureHaroPromptTrailers：继承未打补丁旧版的用户修改后，自动补齐 4 处哈罗联调尾部规则行并清理旧 HARO TAIL ⑦+
            const trStart = console15.indexOf('function ensureHaroPromptTrailers(');
            const trEnd = console15.indexOf('function syncTaBridgeState(', trStart);
            assert.ok(trStart > 0 && trEnd > trStart);
            const ensureTrailers = new Function(`${console15.slice(trStart, trEnd)}; return ensureHaroPromptTrailers;`)();
            const migratedMock = {
                prompts: [
                    { identifier: 'ta-output-contract', content: '<ta_rule_output_contract>\nUSER CUSTOM\nHARO TAIL ⑦+: old\n</ta_rule_output_contract>' },
                    { identifier: 'ta-4h-deep-execution', content: '<ta_rule_4h_execution>\nUSER 4H\n</ta_rule_4h_execution>' },
                    { identifier: 'ta-output-integrity', content: '<ta_rule_output_integrity>\nUSER CONT\n</ta_rule_output_integrity>' },
                    { identifier: 'ta-character-continuity', content: '<ta_rule_character_continuity>\nUSER CHAR\n</ta_rule_character_continuity>' }
                ],
                extensions: {
                    transam_console: {
                        customPromptsByTier: {
                            '4H': { 'ta-output-contract': '<ta_rule_output_contract>\nUSER CUSTOM\n</ta_rule_output_contract>' }
                        }
                    }
                }
            };
            ensureTrailers(migratedMock);
            assert.ok(migratedMock.prompts[0].content.includes('HARO SLOT 8:') && !migratedMock.prompts[0].content.includes('HARO TAIL ⑦+'), 'P13c: 迁移保留用户修改时必须升级 HARO SLOT 8');
            assert.ok(migratedMock.prompts[1].content.includes('HARO DELTA MARGIN:'), 'P13c: 必须保留 HARO DELTA MARGIN');
            assert.ok(migratedMock.prompts[2].content.includes('HARO CONTINUE:'), 'P13c: 必须保留 HARO CONTINUE');
            assert.ok(migratedMock.prompts[3].content.includes('[HARO CHARACTER KNOWLEDGE]'), 'P13c: 必须保留 [HARO CHARACTER KNOWLEDGE]');
            assert.ok(migratedMock.extensions.transam_console.customPromptsByTier['4H']['ta-output-contract'].includes('HARO SLOT 8:'), 'P13c: customPromptsByTier 缓存也必须同步补齐');

            // 11d) v1.5.0.1 新增思维链 <ta_rule_cot_brief> 与 Haro Slot 8 在近场格式锚点中共存
            const s1 = kernel15.indexOf('const TA_FORMAT_MARKER =');
            const s2 = kernel15.indexOf('function extractFormatGuardItemText(');
            const s3 = kernel15.indexOf('function resolveEffectiveMvuMode(');
            const s4 = kernel15.indexOf('function inspectUnclosedAndMissingBlocksForContinue(');
            const s5 = kernel15.indexOf('const CLICHE_RADAR_STORAGE_KEY =');
            const fgChunk15 = [kernel15.slice(s1, kernel15.indexOf('\n', s1)), kernel15.slice(s2, s3), kernel15.slice(s4, s5)].join('\n');
            const fgApi15 = new Function('getMsgText', `${fgChunk15}; return { detectActiveFormatFlagsFromMessages, buildNearFieldFormatAnchor };`)(
                m => (typeof m?.content === 'string' ? m.content : '')
            );
            const cotFlags = fgApi15.detectActiveFormatFlagsFromMessages([
                { role: 'system', content: '<ta_rule_cot_brief></ta_rule_cot_brief><ta_rule_haro_memory>Slot 8</ta_rule_haro_memory>' },
                { role: 'user', content: '推进剧情' }
            ]);
            assert.equal(cotFlags.plan, true, 'v1.5.0.1: 格式护栏必须识别新增的 <ta_rule_cot_brief>');
            assert.equal(cotFlags.haroMemory, true, 'v1.5.0.1: 格式护栏必须同时识别 <ta_rule_haro_memory>');
            const cotAnchor = fgApi15.buildNearFieldFormatAnchor(cotFlags, 'external', true, false, '');
            assert.ok(cotAnchor.includes('<ta_plan>') && cotAnchor.includes('Haro Slot 8'), 'v1.5.0.1: 思维链模式近场锚点必须同时包含 Slot 1 <ta_plan> 与 Haro Slot 8');

            // 11e) 实测补丁控制台 onHaroStatusEvent 对 inlineBuildEnabled=false（纯后台静默建图）的自动关停联动
            const evtStart = console15.indexOf('const onHaroStatusEvent = () => {');
            const evtEnd = console15.indexOf('const onTaHistoryFoldChange =', evtStart);
            assert.ok(evtStart > 0 && evtEnd > evtStart);
            let ruleState = true;
            const ruleCalls = [];
            const mockHostForDual = {
                __haroMemory__: { v: 1, enabled: true, inlineBuildEnabled: false },
                localStorage: { getItem: () => null }
            };
            const runOnHaroStatus = new Function(
                'host', 'haroAutoKey', 'readTaBridgeSnapshot', 'setHaroPresetRuleEnabled', 'refreshHaroBridgeCard',
                'refreshHistoryRow', 'syncTaBridgeState',
                `${console15.slice(evtStart, evtEnd)}; return onHaroStatusEvent;`
            )(
                mockHostForDual,
                'ta-haro-rule-user-override:v1',
                () => ({ modules: { haroMemory: ruleState } }),
                (next, fromUser) => { ruleState = next; ruleCalls.push([next, fromUser]); },
                () => {}, () => {}, () => {}
            );
            runOnHaroStatus();
            assert.equal(ruleState, false, 'v1.0双轨建图: inlineBuildEnabled=false 时补丁控制台必须自动关闭 ta-haro-memory');
            mockHostForDual.__haroMemory__.inlineBuildEnabled = true;
            runOnHaroStatus();
            assert.equal(ruleState, true, 'v1.0双轨建图: 切回 inlineBuildEnabled=true 时补丁控制台必须自动恢复开启 ta-haro-memory');
            assert.deepEqual(ruleCalls, [[false, false], [true, false]]);
        }

        // 11g) v1.5.0.1 思维链 <ta_plan>[THINK] 出站隐私脱敏（三红 minDepth=2 保留最近1楼 <ta_plan>，对不在场/受限角色必须剥离防泄密）
        {
            const rawWithCot = '<ta_plan>[THINK] 沈星暗中藏了密信密码 7749，陆离此时不在场完全不知道。</ta_plan>\n<ta_zh>灯塔里一片安静。</ta_zh><ta_record>【历史摘要】\n沈星藏起密信。</ta_record>';
            const forAbsent = transamBridge.sanitizeTransAmBlocksForNpc(rawWithCot, {
                npcId: '陆离',
                npcNames: ['陆离'],
                visibleLines: [],
                isAbsent: true,
                isRestricted: false,
                floor: 3
            });
            assert.ok(!forAbsent.includes('ta_plan') && !forAbsent.includes('7749'), 'v1.5.0.1: 不在场楼层的 <ta_plan>[THINK] 必须被彻底剥离防止全知推演泄密');
            assert.ok(forAbsent.includes('陆离 不在场'), 'v1.5.0.1: <ta_record> 仍应改写为不在场视角');

            const forRestricted = transamBridge.sanitizeTransAmBlocksForNpc(rawWithCot, {
                npcId: '陆离',
                npcNames: ['陆离'],
                visibleLines: ['灯塔里很安静。'],
                isAbsent: false,
                isRestricted: true,
                floor: 3
            });
            assert.ok(!forRestricted.includes('ta_plan') && !forRestricted.includes('7749'), 'v1.5.0.1: 涉密受限楼层的 <ta_plan>[THINK] 必须被彻底剥离防止泄密');

            const forVisible = transamBridge.sanitizeTransAmBlocksForNpc(rawWithCot, {
                npcId: '沈星',
                npcNames: ['沈星'],
                visibleLines: ['沈星藏起密信。'],
                isAbsent: false,
                isRestricted: false,
                floor: 3
            });
            assert.ok(forVisible.includes('ta_plan'), 'v1.5.0.1: 非受限在场楼层不应破坏正常上下文结构');
        }

        // 11h) v1.0.0 三个副 API 任务必须通过 buildBackfillSystemPrompt 携带 [TRANS-AM GRAPH RAG MEMORY REQUEST] 与 customSystemPrefix
        {
            const idxSrc = runtimeSource();
            const loreSlice = idxSrc.slice(idxSrc.indexOf('const msgs = buildLoreProfileMessages('), idxSrc.indexOf('extracted = parseLoreProfileResponse('));
            assert.ok(loreSlice.includes('buildBackfillSystemPrompt('), 'v1.0.0: 世界书遇人建档必须经 buildBackfillSystemPrompt 注入三红内核路由标记');
            const silentSlice = idxSrc.slice(idxSrc.indexOf('const msgs = buildSilentTurnExtractionMessages('), idxSrc.indexOf('parsed = parseSilentTurnDeltaResponse('));
            assert.ok(silentSlice.includes('buildBackfillSystemPrompt('), 'v1.0.0: 后台静默建图必须经 buildBackfillSystemPrompt 注入三红内核路由标记');
            const chapSlice = idxSrc.slice(idxSrc.indexOf('const msgs = buildChapterConsolidationMessages('), idxSrc.indexOf('chapter = parseChapterConsolidationResponse('));
            assert.ok(chapSlice.includes('buildBackfillSystemPrompt('), 'v1.0.0: 阶段结晶必须经 buildBackfillSystemPrompt 注入三红内核路由标记');

            // 验证 detectTransAmPresence 透传 characterContinuityEnabled 与 cotBriefEnabled
            const pres = transamBridge.detectTransAmPresence(null, {
                __taBridge__: { v: 1, presetVersion: '1.5.0.1', modules: { haroMemory: false, characterContinuity: true, cotBrief: true } }
            });
            assert.equal(pres.characterContinuityEnabled, true, 'detectTransAmPresence 必须上报 characterContinuityEnabled');
            assert.equal(pres.cotBriefEnabled, true, 'detectTransAmPresence 必须上报 cotBriefEnabled');
        }
    }
}

console.log('[PASS] verify_transam_joint_bridge: synthetic preset, routing, status, migration and archive checks passed. Local presets:', [...realPresets.keys()].join(', ') || 'none');
