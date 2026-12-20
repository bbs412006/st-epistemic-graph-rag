import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import {listNpcThreads} from '../narrative_threads.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { LongTermEpistemicGraph, isGenericTitleAlias } from '../long_term_graph_rag.js';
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
import { HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL } from '../haro_assets.js';

// =========================================================================
// 1. 泛称识别 + 冲突共享别名消歧（杜绝「大叔」先到先得串人）
// =========================================================================
{
    assert.equal(isGenericTitleAlias('大叔'), true);
    assert.equal(isGenericTitleAlias('老板'), true);
    assert.equal(isGenericTitleAlias('学长'), true);
    assert.equal(isGenericTitleAlias('那位大叔'), true);
    assert.equal(isGenericTitleAlias('uncle'), true);
    assert.equal(isGenericTitleAlias('阿灿'), false);
    assert.equal(isGenericTitleAlias('沈副官'), false);
    assert.equal(isGenericTitleAlias('守灯人'), false);

    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('王建国', '王建国', ['大叔', '面馆老王']);
    g.registerNpc('张警官', '张警官', ['大叔', '老张']);
    g.registerNpc('陈大夫', '陈大夫', ['老陈']);
    g.registerNpc('陈老汉', '陈老汉', ['老陈']);
    g.registerNpc('阳灿', '阳灿', ['阿灿']);

    // 唯一专属别名无需语境即可直接解析
    assert.equal(g.resolveNpcId('阿灿'), '阳灿');
    assert.equal(g.resolveNpcId('老张'), '张警官');

    // 泛称与冲突共享别名在无语境时绝不「先到先得」返回第一个人
    assert.equal(g.resolveNpcId('大叔'), '大叔', '共享泛称无上下文时不得先到先得映射到王建国');
    assert.equal(g.resolveNpcId('老陈'), '老陈', '非泛称共享冲突别名无上下文时不得误映射给陈大夫');

    // 提供当前在场语境时：恰好 1 人拥有该称呼 -> 精准消歧；2 人都在场 -> 保持不瞎猜
    assert.equal(g.resolveNpcId('大叔', { contextNpcs: ['张警官', '阳灿'] }), '张警官');
    assert.equal(g.resolveNpcId('大叔', { contextNpcs: ['王建国', '张警官'] }), '大叔');
    assert.equal(g.resolveNpcId('老陈', { contextNpcs: ['陈老汉'] }), '陈老汉');
    assert.equal(g.resolveNpcId('老陈', { contextNpcs: ['陈大夫', '陈老汉'] }), '老陈');

    // 分类辅助函数校验
    assert.deepEqual(g.getUniqueAliasesForNpc('王建国'), ['面馆老王']);
    assert.deepEqual(g.getContextualAliasesForNpc('王建国'), ['大叔']);
    assert.deepEqual(g.getUniqueAliasesForNpc('陈大夫'), []);
    assert.deepEqual(g.getContextualAliasesForNpc('陈大夫'), ['老陈']);

    // 授权安全校验：两位大叔同场时，向模糊「大叔」授权会被安全拒收，绝不建出幽灵「大叔」或错授给王建国
    const refusedBoth = await g.ingestEvent({
        event: { id: 'ev_two_uncles', messageId: 10, participants: ['王建国', '张警官'] },
        facts: [{ id: 'f_two', content: '有人递来一张字条。', entities: ['字条'] }],
        epistemicGrants: [{ npcId: '大叔', factId: 'f_two', sourceType: 'WITNESS' }]
    }, { skipEmbedding: true });
    assert.equal(refusedBoth.length, 1, '两位大叔同场时，模糊「大叔」授权应被安全拒收');
    assert.equal(g.npcs.has('大叔'), false, '绝不凭泛称建出名为「大叔」的幽灵角色');
    assert.equal(g.knowledgeEdges.get('王建国')?.has('f_two'), false, '不得错授给排在前面的王建国');

    // 仅张警官一人在场时，「大叔」授权精准消歧归属到张警官
    const refusedSolo = await g.ingestEvent({
        event: { id: 'ev_one_uncle', messageId: 11, participants: ['张警官'] },
        facts: [{ id: 'f_one', content: '张警官收下了案卷复印件。', entities: ['张警官', '案卷'] }],
        epistemicGrants: [{ npcId: '大叔', factId: 'f_one', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    assert.equal(refusedSolo.length, 0);
    assert.equal(g.knowledgeEdges.get('张警官')?.has('f_one'), true, '单一大叔在场时精准消歧授权给张警官');
}

// =========================================================================
// 2. 自动发现 + 跨 2 楼无冲突自动晋升 + 一次性称呼隔离 + 忽略/回滚/删楼联动
// =========================================================================
{
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('阳灿');
    g.registerNpc('伦欣桐');

    // 泛称直接跳过，不污染候选池
    assert.equal(g.recordAliasCandidate('阳灿', '大叔', 1).status, 'generic_skipped');
    assert.equal(g.inspectNpcAliases('阳灿').aliasCandidates.length, 0);

    // 一次性称呼只出现 1 楼：留在候选池，不污染全局 aliases/resolveNpcId
    assert.equal(g.recordAliasCandidate('阳灿', '小月亮', 3).status, 'candidate');
    assert.equal(g.resolveNpcId('小月亮'), '小月亮', '仅出现 1 次的候选称呼尚未转正，不影响全局解析');
    // 同一楼重复提不重复计数
    assert.equal(g.recordAliasCandidate('阳灿', '小月亮', 3).count, 1);

    // 跨第 2 个楼层无冲突 -> 自动晋升为正式别名
    const promo = g.recordAliasCandidate('阳灿', '小月亮', 7);
    assert.equal(promo.status, 'promoted');
    assert.equal(g.resolveNpcId('小月亮'), '阳灿', '跨 2 楼自动晋升后立即生效');
    assert.equal(g.inspectNpcAliases('阳灿').aliasCandidates.length, 0);

    // 两个角色都观察到同一候选称呼「小白」-> 冲突拦截，绝不自动晋升
    g.recordAliasCandidate('阳灿', '小白', 8);
    g.recordAliasCandidate('伦欣桐', '小白', 9);
    const conflictRes = g.recordAliasCandidate('阳灿', '小白', 12);
    assert.equal(conflictRes.status, 'conflicted', '与其他角色冲突的候选别名禁止自动晋升');
    assert.equal(g.npcs.get('阳灿').aliases.includes('小白'), false);

    // 手动忽略后不再重新推荐
    assert.equal(g.rejectAliasCandidate('阳灿', '小白'), true);
    assert.equal(g.recordAliasCandidate('阳灿', '小白', 15).status, 'rejected_before');

    // 手动采纳候选别名
    g.recordAliasCandidate('伦欣桐', '桐姐', 10);
    assert.equal(g.acceptAliasCandidate('伦欣桐', '桐姐'), true);
    assert.equal(g.resolveNpcId('桐姐'), '伦欣桐');

    // 回滚与删楼同步清理/重算候选别名楼层
    g.recordAliasCandidate('阳灿', '灿妹', 20);
    g.rollbackFloor(20);
    assert.equal(g.inspectNpcAliases('阳灿').aliasCandidates.length, 0, '回滚楼层应清理该楼记录的候选别名');
    g.recordAliasCandidate('阳灿', '灿妹', 22);
    g.shiftFloorsAfterDelete(10);
    assert.deepEqual(g.inspectNpcAliases('阳灿').aliasCandidates[0].floors, [21], '删楼后候选别名楼层号应同步平移');
}

// =========================================================================
// 3. 角色无损合并（前期代号「守灯人」→ 揭晓真名「沈星」；泛称「黑衣人」合并时不收编为唯一别名）
// =========================================================================
{
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('守灯人', '守灯人', ['塔楼老者']);
    g.setAbilities('守灯人', ['辨音']);
    g.registerNpc('沈星', '沈星', ['星哥']);
    g.setAbilities('沈星', ['开锁']);
    g.registerNpc('陆离');

    await g.ingestEvent({
        event: { id: 'ev_lh', messageId: 5, participants: ['守灯人', '陆离'] },
        facts: [{ id: 'f_lh', content: '守灯人在灯塔顶层藏了港务密匙。', entities: ['守灯人', '灯塔', '港务密匙'] }],
        epistemicGrants: [
            { npcId: '守灯人', factId: 'f_lh', sourceType: 'ACTOR' },
            { npcId: '陆离', factId: 'f_lh', sourceType: 'HEARSAY', sourceNpc: '守灯人', distortedContent: '听说守灯人有钥匙' }
        ]
    }, { skipEmbedding: true });
    g.recordRecallUsage(6, '守灯人', ['f_lh']);

    const merged = g.mergeNpcs('守灯人', '沈星', { keepSourceAsAlias: true });
    assert.equal(merged.mergedFrom, '守灯人');
    assert.equal(merged.mergedInto, '沈星');
    assert.equal(merged.addedAlias, '守灯人');
    assert.equal(g.npcs.has('守灯人'), false);
    assert.equal(g.resolveNpcId('守灯人'), '沈星', '合并后原非泛称代号自动收编为目标角色别名');
    assert.equal(g.resolveNpcId('塔楼老者'), '沈星', '原角色的专属别名一并继承');
    assert.deepEqual([...g.npcs.get('沈星').abilities].sort(), ['开锁', '辨音'], '专长无损合并');
    assert.equal(g.knowledgeEdges.get('沈星').has('f_lh'), true, '认知边完整迁移');
    assert.equal(g.knowledgeEdges.get('陆离').get('f_lh').sourceNpc, '沈星', '他人认知边里的 sourceNpc 同步改指目标角色');
    assert.ok(g.messagePresence.get(5).has('沈星') && !g.messagePresence.get(5).has('守灯人'), '在场快照同步更新');
    assert.ok(g.recallLog.get(6).get('沈星')?.has('f_lh'), '召回强化日志同步迁移');

    // 泛称「黑衣人」并入「沈星」时，迁移记忆但不把泛称「黑衣人」收编成全局唯一别名
    g.registerNpc('黑衣人');
    await g.ingestEvent({
        event: { id: 'ev_blk', messageId: 8, participants: ['黑衣人'] },
        facts: [{ id: 'f_blk', content: '黑衣人夜探书房。', entities: ['黑衣人', '书房'] }],
        epistemicGrants: [{ npcId: '黑衣人', factId: 'f_blk', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    const mergedBlk = g.mergeNpcs('黑衣人', '沈星', { keepSourceAsAlias: true });
    assert.equal(mergedBlk.addedAlias, '', '泛称原名合并时不得自动收编成唯一别名');
    assert.equal(g.knowledgeEdges.get('沈星').has('f_blk'), true);
}

// =========================================================================
// 4. 回填 decodeBatch 别名引文证据校验
// =========================================================================
{
    const batch = [{
        key: 'eg-backfill:test:0',
        partIndex: 0,
        text: '阳灿笑着说，大伙儿都叫她小阳。',
        refs: [[0, 's0']],
        stamp: 'st0',
        book: ''
    }];
    const decoded = backfill.decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            storyTime: '第1天·上午',
            participants: ['阳灿'],
            aliases: { '阳灿': ['小阳', '凭空捏造的外号'] },
            facts: [{ id: 'a', content: '大家平时称呼阳灿为小阳。', quote: '大伙儿都叫她小阳', entities: ['阳灿'] }],
            grants: [{ npcId: '阳灿', factId: 'a', sourceType: 'ACTOR', quote: '阳灿笑着说，大伙儿都叫她小阳' }]
        }]
    }), batch);
    assert.deepEqual(decoded[0].aliasSuggestions, [{ npcId: '阳灿', alias: '小阳' }], '回填别名提取必须经过原文引文校验，过滤捏造别名');
}

// =========================================================================
// 5. 端到端 index.js + memory_panel.js：防「大叔」跨场景捞人 + 实时建图自动晋升 + UI 交互
// =========================================================================
{
    const source = runtimeSource()
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    const g = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    g.registerNpc('王建国', '王建国', ['大叔']);
    g.registerNpc('张警官', '张警官', ['大叔']);
    g.registerNpc('阳灿', '阳灿', ['阿灿']);

    await g.ingestEvent({
        event: { id: 'ev_wang', messageId: 2, timestamp: '第1天·上午', participants: ['王建国'] },
        facts: [{ id: 'f_wang', content: '王建国在面馆后厨熬制牛肉汤。', entities: ['王建国', '面馆', '牛肉汤'] }],
        epistemicGrants: [{ npcId: '王建国', factId: 'f_wang', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'ev_zhang', messageId: 10, timestamp: '第1天·下午', participants: ['张警官'] },
        facts: [{ id: 'f_zhang', content: '张警官在警局档案室核查旧案卷。', entities: ['张警官', '档案室', '案卷'] }],
        epistemicGrants: [{ npcId: '张警官', factId: 'f_zhang', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    const chat = [];
    for (let i = 0; i < 12; i++) chat.push({ is_user: i % 2 === 0, name: i % 2 === 0 ? '玩家' : '沈仁县', mes: `第${i}楼剧情。` });
    chat[11] = { is_user: false, name: '沈仁县', mes: '张警官把案卷摊在桌上。' };
    g.messagePresence.set(11, new Set(['张警官']));
    chat.push({ is_user: true, name: '玩家', mes: '大叔，这份案卷还有别的线索吗？' });

    const prompts = new Map();
    const handlers = new Map();
    let readyPromise;
    let mountedActions = null;
    const context = { chatId: 'alias-e2e-chat', name2: '沈仁县·世界线收束V14.10', characters: [{ name: '沈仁县·世界线收束V14.10' }], chat };
    const sandbox = {
        listNpcThreads, ...backfill, ...ghostHide, ...backendSync, ...transamBridge, ...providerApi, ...providerVault, ...providerSave, ...memoryAudit, ...recallJudge,
        generateSummary: async () => '{}',
        importGraphJsonImpl: graphIo.importGraphJson,
        exportGraphJsonImpl: graphIo.exportGraphJson,
        createMemoryLogStore,
        mountMemoryWand: (a) => { mountedActions = a; return true; },
        refreshMemoryPanel: () => {}, openMemoryCenter: () => true, toggleMemoryCenter: () => true, isMemoryCenterOpen: () => false,
        ensureDisplayHideRegex: () => {}, createHaroFab: () => ({ mount() {}, setVisible() {}, sync() {} }),
        chooseNpcRepairSources: () => [], buildNpcRepairPrompt: () => '', decodeNpcRepair: () => [],
        applyNpcRepair: async () => ({ added: 0, reused: 0, duplicates: 0, rejected: 0 }), npcRepairRules: '',
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        performance: { now: () => Date.now() },
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, AbortController,
        toastr: undefined,
        jQuery: (arg) => {
            if (typeof arg === 'function') { readyPromise = Promise.resolve().then(arg); return; }
            return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
        },
        extension_settings: { 'st-epistemic-graph-rag': { enabled: true, speakerMode: 'follow', topK: 8, maxPromptChars: 3200, recentWindowSize: 16, maskAbsentHistory: true } },
        eventSource: { on: (e, h) => handlers.set(e, h), removeListener: () => {} },
        event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received', GENERATION_ENDED: 'generation_ended', GENERATION_STOPPED: 'generation_stopped', SETTINGS_UPDATED: 'settings_updated', CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready' },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (k, v) => prompts.set(k, v),
        getRequestHeaders: () => ({}), saveSettings: async () => {}, saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class { async loadGraph() { return g.serialize({ binaryEmbeddings: true }); } async saveGraph() {} async saveGraphWithUid() {} async deleteGraph() {} },
        EmbeddingService: class { constructor() { return new EmbeddingService({ enableRemoteVector: false }); } },
        LongTermEpistemicGraph: class { constructor() { return g; } },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        window: { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => {}, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } },
        navigator: { clipboard: { writeText: async () => {} } }, setTimeout: () => 0, globalThis: null
    };
    sandbox.globalThis = sandbox;
    Object.assign(sandbox,runtimeModules);
    vm.runInNewContext(source, sandbox, { filename: 'index.js' });
    await readyPromise;

    // 喊「大叔」时，绝不把不在场的面馆王建国拉进警局张警官的场景
    await sandbox.epistemicGraphInterceptor(chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    const log1 = mountedActions.getLogs().entries.find(e => e.kind === 'recall');
    assert.deepEqual([...log1.sceneNpcs], ['张警官'], '在警局喊「大叔」只能聚焦在场的张警官，绝不跨场景捞王建国');
    assert.ok(!prompts.get('epistemic_graph_rag').includes('牛肉汤'), '王建国的面馆记忆不得混入');

    // 实时建图 delta.aliases 自动发现：1 次进候选池，2 次跨楼自动晋升，泛称跳过
    chat.push({
        is_user: false,
        name: '沈仁县',
        mes: '阳灿露面了。<ta_graph_delta>{"present":["阳灿"],"storyTime":"第2天·上午","aliases":{"阳灿":["星灿","大叔"]},"facts":[{"id":"f_a1","content":"阳灿带着笔记本来到警局。","entities":["阳灿","笔记本"]}],"grants":[{"npcId":"阳灿","factId":"f_a1","sourceType":"ACTOR"}]}</ta_graph_delta>'
    });
    await handlers.get('message_received')(chat.length - 1);
    const insp1 = mountedActions.inspectNpc('阳灿');
    assert.equal(insp1.aliasCandidates.length, 1);
    assert.equal(insp1.aliasCandidates[0].alias, '星灿', '1 次出现的非泛称进候选池，泛称「大叔」自动跳过');
    assert.equal(insp1.aliases.includes('星灿'), false);

    // 验证面板渲染：语境称呼警告胶囊 + 候选别名一键采纳 + 角色无损合并
    const VOID_TAGS = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
    const decodeEntities = str => String(str || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    class MiniEl {
        constructor(tag, attrs = {}) {
            this.tagName = tag.toUpperCase(); this.attrs = {}; this.children = []; this.parentElement = null;
            this.listeners = new Map(); this._text = ''; this.isConnected = true; this.disabled = false;
            this.checked = false; this.hidden = false; this.open = false; this._value = undefined; this.style = {}; this.tabIndex = 0;
            this.dataset = new Proxy({}, {
                get: (_, p) => this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())],
                set: (_, p, v) => { this.attrs['data-' + String(p).replace(/[A-Z]/g, m => '-' + m.toLowerCase())] = String(v); return true; }
            });
            this.classList = {
                _l: () => (this.attrs.class || '').split(/\s+/).filter(Boolean),
                add: (...c) => { const s = new Set(this.classList._l()); c.forEach(x => s.add(x)); this.attrs.class = [...s].join(' '); },
                remove: (...c) => { const s = new Set(this.classList._l()); c.forEach(x => s.delete(x)); this.attrs.class = [...s].join(' '); },
                toggle: (c, f) => { const h = this.classList._l().includes(c); const w = f === undefined ? !h : Boolean(f); if (w) this.classList.add(c); else this.classList.remove(c); return w; },
                contains: c => this.classList._l().includes(c)
            };
            for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
        }
        get id() { return this.attrs.id || ''; } set id(v) { this.attrs.id = String(v); }
        get className() { return this.attrs.class || ''; } set className(v) { this.attrs.class = String(v); }
        get value() { return this._value ?? (this.attrs.value || ''); } set value(v) { this._value = String(v ?? ''); this.attrs.value = this._value; }
        get textContent() { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
        set textContent(v) { this.children = []; this._text = String(v ?? ''); }
        set innerHTML(html) { this.children = []; this._text = ''; parseHtml(this, String(html || '')); }
        setAttribute(k, v) { this.attrs[k] = String(v ?? ''); if (k === 'hidden') this.hidden = true; if (k === 'open') this.open = true; if (k === 'disabled') this.disabled = true; if (k === 'checked') this.checked = true; if (k === 'value') this._value = String(v ?? ''); }
        getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
        append(...n) { n.forEach(x => this.appendChild(x)); }
        appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
        remove() { if (!this.parentElement) return; const i = this.parentElement.children.indexOf(this); if (i >= 0) this.parentElement.children.splice(i, 1); this.parentElement = null; }
        addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
        matches(sel) { return sel.split(',').map(s => s.trim()).filter(Boolean).some(part => matchS(this, part)); }
        closest(sel) { let c = this; while (c) { if (c.matches(sel)) return c; c = c.parentElement; } return null; }
        querySelectorAll(sel) { const o = []; const w = n => { for (const c of n.children) if (c.tagName !== '#TEXT') { if (matchC(c, sel)) o.push(c); w(c); } }; w(this); return o; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        async dispatch(t, target = this) { const ev = { type: t, target, preventDefault() {} }; let c = target; while (c) { for (const fn of (c.listeners.get(t) || [])) await fn(ev); c = c.parentElement; } }
    }
    function matchS(el, p) {
        if (!el || el.tagName === '#TEXT') return false;
        const mT = p.match(/^([a-zA-Z0-9_-]+)/); if (mT && el.tagName !== mT[1].toUpperCase()) return false;
        for (const m of p.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
        for (const m of p.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
        for (const m of p.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) { if (m[2] === undefined) { if (!(m[1] in el.attrs)) return false; } else if (el.attrs[m[1]] !== m[2]) return false; }
        return true;
    }
    function matchC(el, sel) {
        return sel.split(',').map(s => s.trim()).filter(Boolean).some(ch => {
            const ps = ch.split(/\s+/).filter(Boolean); if (!matchS(el, ps[ps.length - 1])) return false;
            let c = el.parentElement; for (let i = ps.length - 2; i >= 0; i--) { while (c && !matchS(c, ps[i])) c = c.parentElement; if (!c) return false; c = c.parentElement; } return true;
        });
    }
    function parseHtml(root, html) {
        const st = [root];
        const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
        let m;
        while ((m = re.exec(html)) !== null) {
            const top = st[st.length - 1];
            if (m[0].startsWith('<!--')) continue;
            if (m[1]) { const ct = m[1].toUpperCase(); for (let i = st.length - 1; i > 0; i--) if (st[i].tagName === ct) { st.length = i; break; } continue; }
            if (m[2]) {
                const tag = m[2].toLowerCase(), attrs = {};
                for (const am of (m[3] || '').matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) attrs[am[1]] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
                const el = new MiniEl(tag, attrs); top.appendChild(el); if (!VOID_TAGS.has(tag) && !m[4]) st.push(el);
            } else if (m[5]) { const t = new MiniEl('#TEXT'); t._text = decodeEntities(m[5]); top.appendChild(t); }
        }
    }

    const panelSrc = fs.readFileSync(new URL('../memory_panel.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?;\r?\n/gm, '')
        .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
    let lastPopup = null;
    const body = new MiniEl('body');
    body.appendChild(new MiniEl('div', { id: 'extensionsMenu' }));
    const uiSb = {
        HARO_CLOSED_DATA_URL, HARO_OPEN_DATA_URL, POPUP_TYPE: { DISPLAY: 'display' },
        Popup: class { constructor(html, _t, _i, opts = {}) { this.dlg = new MiniEl('div', { class: 'popup' }); this.dlg.innerHTML = html; this.opts = opts; lastPopup = this; } show() { this.opts.onOpen?.(); } complete() { this.opts.onClose?.(); } completeCancelled() { this.opts.onClose?.(); } },
        document: { activeElement: null, body, getElementById: id => body.querySelector(`#${id}`), querySelector: sel => body.querySelector(sel), createElement: tag => new MiniEl(tag) },
        askConfirmation: async () => true, setTimeout, clearTimeout, console, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error, Date, globalThis: null
    };
    uiSb.globalThis = uiSb;
    vm.runInNewContext(panelSrc, uiSb, { filename: 'memory_panel.js' });

    assert.equal(uiSb.mountMemoryWand(mountedActions), true);
    assert.equal(uiSb.openMemoryCenter('memories'), true);
    const panel = lastPopup.dlg.querySelector('#eg-memory-panel');

    // 切到「王建国」-> 必须看到 ⚠️ 大叔（语境称呼）提示
    const wangPill = panel.querySelector('[data-action="selectNpc"][data-npc-id="王建国"]');
    await panel.dispatch('click', wangPill);
    assert.ok(panel.querySelector('[data-wb="aliasInsights"]').textContent.includes('大叔（语境称呼）'));

    // 切到「阳灿」-> 看到候选别名「星灿」并一键采纳
    const ycPill = panel.querySelector('[data-action="selectNpc"][data-npc-id="阳灿"]');
    await panel.dispatch('click', ycPill);
    const acceptBtn = panel.querySelector('[data-action="acceptAliasCandidate"][data-alias="星灿"]');
    assert.ok(acceptBtn, '面板必须展示自动发现的候选别名「星灿」采纳按钮');
    await panel.dispatch('click', acceptBtn);
    assert.equal(g.resolveNpcId('星灿'), '阳灿', '点击采纳后候选别名立即转正');

    // 测试面板一键角色合并（把「王建国」合并到「张警官」）
    await panel.dispatch('click', panel.querySelector('[data-action="selectNpc"][data-npc-id="王建国"]'));
    const mergeSelect = panel.querySelector('[data-wb="mergeTarget"]');
    mergeSelect.value = '张警官';
    await panel.dispatch('click', panel.querySelector('[data-action="mergeNpc"]'));
    assert.equal(g.npcs.has('王建国'), false);
    assert.equal(g.knowledgeEdges.get('张警官').has('f_wang'), true, 'UI 合并角色后记忆完整迁移');
}

console.log('[PASS] verify_alias_governance: generic title guard, contextual disambiguation, 2-floor auto-promotion, lossless NPC merge & UI actions all passed');
