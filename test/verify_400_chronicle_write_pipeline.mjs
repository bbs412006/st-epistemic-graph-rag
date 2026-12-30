import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setImmediate as flush } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { floorStamp } from '../floor_source.js';
import * as lore from '../lore_profile_sync.js';

const PROSE_1 = '沈星推开钟楼铁门，把一枚泛着冷光的青铜钥匙交到林舟手里：“今晚子时前别让任何人进仓库。”随后沈星转身检查窗锁，暗中将真正的备钥藏进了袖口夹层。';
const PROSE_3 = '暴雨拍打着北港码头，林舟清点了三箱旧卷宗后在账本上签字确认，告知沈星货轮将于明晨六点靠岸。';
const PROSE_5 = '清晨雾气未散，沈星与林舟在码头茶馆核对完船期清单，两人约定正午一同前往旧船厂查验暗门。';

function makeValidChronicleXml({
    overview = '沈星交出青铜钥匙并暗藏备钥',
    pub = '10月14日 21:00，沈星在钟楼铁门处将青铜钥匙交予林舟，嘱咐他今晚子时前严禁他人进入仓库。林舟当场接过钥匙并确认值守安排，双方随后检查门窗并约定次日清晨在码头汇合核对货单。',
    priv = '沈星在转身检查窗锁时，暗中将真正的备用钥匙藏入袖口夹层，未向林舟提及此事。',
    participants = '沈星',
    facts = 'f1'
} = {}) {
    return [
        '<haro_chronicle>',
        `overview: ${overview}`,
        '---public---',
        pub,
        ...(priv ? [`---private | participants: ${participants} | facts: ${facts}---`, priv] : []),
        '</haro_chronicle>'
    ].join('\n');
}

async function createPipelineEnv({ chat, settingsPatch = {}, withBridge = false } = {}) {
    const h = await bootHarness({
        chatId: 'chronicle-pipe-chat',
        withBridge,
        chat: chat || [
            { is_user: true, name: '林舟', mes: '我推门走进钟楼，问她钥匙在哪。', swipe_id: 0 },
            { is_user: false, name: '沈星', mes: PROSE_1, swipe_id: 0 }
        ]
    });
    Object.assign(h.ctx, {
        name1: '林舟',
        name2: '沈星',
        characterId: 0,
        async saveMetadata() {},
        async saveChat() {}
    });
    h.graph.bindPersona(h.ctx);
    Object.assign(h.idxSandbox, lore, {
        LongTermEpistemicGraph,
        structuredClone,
        clearTimeout,
        refreshMemoryPanel() {}
    });
    Object.assign(h.idxSandbox.getSettings(), {
        enabled: true,
        realtimeBuildMode: 'background',
        autoSeedProfileFromLore: false,
        autoJudgeRecall: false,
        autoHideCoveredFloors: false,
        vectorApi: { mode: 'disabled' },
        summaryApi: { mode: 'openai-compatible', baseUrl: 'https://sum.invalid/v1', model: 'sum-model' },
        analysisApi: { mode: 'inherit' },
        nativeChronicle: {
            enabled: true,
            writeMode: 'combined',
            keepRecentRawFloors: 5,
            recallMaxCount: 6,
            recallMaxChars: 16000,
            targetMinChars: 500,
            autoRetryMissing: true
        },
        ...settingsPatch
    });
    h.idxSandbox.getSettings(); // normalize settings

    const drainSilent = async () => {
        for (let i = 0; i < 20; i++) {
            const chain = vm.runInNewContext('jobState.silentExtractChain', h.idxSandbox);
            await chain;
            await flush();
            const busy = vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', h.idxSandbox);
            if (!busy && chain === vm.runInNewContext('jobState.silentExtractChain', h.idxSandbox)) return;
        }
    };
    const drainChronicle = async () => {
        await h.idxSandbox.flushPendingChronicles();
        for (let i = 0; i < 10; i++) {
            const chain = vm.runInNewContext('chronicleState.chain', h.idxSandbox);
            await chain;
            await flush();
            if (chain === vm.runInNewContext('chronicleState.chain', h.idxSandbox)) return;
        }
    };

    return { ...h, drainSilent, drainChronicle };
}

test('4.0W.1: 合体单次写入（combined）同轮解析并原子落库图谱 JSON 与 <haro_chronicle>，零额外请求', async () => {
    const env = await createPipelineEnv();
    const calls = [];
    env.idxSandbox.generateSummary = async (cfg, req) => {
        calls.push({ cfg, req });
        return JSON.stringify({
            present: ['沈星', '林舟'],
            trackedNpcs: ['沈星', '林舟'],
            storyTime: '10月14日 21:00',
            location: '钟楼',
            facts: [
                { id: 'f1', category: 'transfer', content: '沈星把青铜钥匙交给林舟。', quoteIds: [1], isSecret: false }
            ],
            grants: [
                { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quoteIds: [1] },
                { npcId: '林舟', factId: 'f1', sourceType: 'WITNESS', quoteIds: [1] }
            ]
        }) + '\n' + makeValidChronicleXml();
    };

    const stamp1 = floorStamp(env.ctx.chat[1]);
    env.idxSandbox.enqueueSilentTurnExtraction('chronicle-pipe-chat', 1, stamp1, env.idxSandbox.silentSource(env.ctx, 1, false), true);
    await env.drainSilent();

    assert.equal(calls.length, 1, 'combined 模式单次调用即可同时完成建图与纪要');
    assert.match(calls[0].req.systemPrompt, /<haro_chronicle>/, 'combined 提示词必须附加 <haro_chronicle> 指令');
    assert.equal(env.graph.facts.size, 1, '图谱原子事实必须正常入库');

    const summary = env.graph.getFloorSummary(1);
    assert.ok(summary, '同轮纪要必须随图谱事务原子落库');
    assert.equal(summary.codeIndex, 'H0001');
    assert.equal(summary.sourceStamp, stamp1);
    assert.equal(summary.storyTime, '10月14日 21:00', '纪要缺少显式时间时应继承本轮提取的 storyTime');
    assert.equal(summary.location, '钟楼', '纪要缺少显式地点时应继承本轮提取的 location');
    assert.equal(summary.overview, '沈星交出青铜钥匙并暗藏备钥');
    assert.equal(summary.segments.length, 2);
    assert.equal(summary.segments[0].visibility, 'public');
    assert.equal(summary.segments[1].visibility, 'private');
    assert.deepEqual(summary.segments[1].participants, ['沈星']);
    assert.equal(vm.runInNewContext('chronicleState.pendingFloors.size', env.idxSandbox), 0, '已成功写入完整纪要时不得再排重试任务');
});

test('4.0W.2: 截断 <haro_chronicle> 不破坏图谱 JSON 落库，且自动触发仅补纪要的后台重试（绝不重跑建图）', async () => {
    const env = await createPipelineEnv();
    const calls = [];
    env.idxSandbox.generateSummary = async (cfg, req) => {
        calls.push({ cfg, req });
        if (calls.length === 1) {
            // 模拟合体模式尾部被截断（<40 字无法恢复）
            return JSON.stringify({
                present: ['沈星', '林舟'],
                storyTime: '10月14日 21:00',
                location: '钟楼',
                facts: [{ id: 'f1', category: 'transfer', content: '沈星把青铜钥匙交给林舟。', quoteIds: [1], isSecret: false }],
                grants: [
                    { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quoteIds: [1] },
                    { npcId: '林舟', factId: 'f1', sourceType: 'WITNESS', quoteIds: [1] }
                ]
            }) + '\n<haro_chronicle>\noverview: 截断\n---public---\n半句未完';
        }
        // 第二次调用必须是独立纪要补跑（不再要求图谱 JSON）
        assert.match(req.systemPrompt, /不要输出图谱 JSON/);
        assert.match(req.prompt, /VERIFIED_FLOOR_FACTS:/);
        assert.match(req.prompt, /沈星把青铜钥匙交给林舟/);
        return makeValidChronicleXml({ overview: '补跑恢复的完整钟楼纪要' });
    };

    const stamp1 = floorStamp(env.ctx.chat[1]);
    env.idxSandbox.enqueueSilentTurnExtraction('chronicle-pipe-chat', 1, stamp1, env.idxSandbox.silentSource(env.ctx, 1, false), true);
    await env.drainSilent();

    assert.equal(calls.length, 1);
    assert.equal(env.graph.facts.size, 1, '即使 <haro_chronicle> 尾部截断，前置图谱 JSON 仍必须 100% 完整落库');
    assert.equal(env.graph.getFloorSummary(1), null, '不可用短截断纪要不入库');
    assert.equal(vm.runInNewContext('chronicleState.pendingFloors.size', env.idxSandbox), 1, '截断缺失后应自动排队补纪要');

    await env.drainChronicle();
    assert.equal(calls.length, 2, '自动补跑应发起 1 次独立纪要请求');
    assert.equal(env.graph.facts.size, 1, '独立纪要补跑绝不重复建图');
    assert.equal(env.graph.getFloorSummary(1)?.overview, '补跑恢复的完整钟楼纪要');
    assert.equal(env.graph.getFloorSummary(1)?.source, 'retry');
});

test('4.0W.3: 接力模式（relay）与接口优先级：建图不附纪要指令，建图后优先用独立 analysisApi 接力生成纪要', async () => {
    const env = await createPipelineEnv({
        settingsPatch: {
            analysisApi: { mode: 'openai-compatible', baseUrl: 'https://ana.invalid/v1', model: 'ana-model' },
            nativeChronicle: {
                enabled: true,
                writeMode: 'relay',
                keepRecentRawFloors: 5,
                recallMaxCount: 6,
                recallMaxChars: 16000,
                targetMinChars: 550,
                autoRetryMissing: true
            }
        }
    });
    const calls = [];
    env.idxSandbox.generateSummary = async (cfg, req) => {
        calls.push({ model: cfg.model, req });
        if (calls.length === 1) {
            return JSON.stringify({
                present: ['沈星', '林舟'],
                storyTime: '10月14日 21:00',
                location: '钟楼',
                facts: [{ id: 'f1', category: 'transfer', content: '沈星把青铜钥匙交给林舟。', quoteIds: [1], isSecret: false }],
                grants: [
                    { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quoteIds: [1] },
                    { npcId: '林舟', factId: 'f1', sourceType: 'WITNESS', quoteIds: [1] }
                ]
            });
        }
        return makeValidChronicleXml({ overview: '接力模式独立纪要' });
    };

    // 验证 provider 优先级：独立 analysisApi > summaryApi > tavern 拒绝
    const p1 = env.idxSandbox.resolveChronicleProvider(env.idxSandbox.getSettings());
    assert.equal(p1.ok, true);
    assert.equal(p1.provider.config.model, 'ana-model');
    const pFallback = env.idxSandbox.resolveChronicleProvider({
        enabled: true,
        nativeChronicle: { enabled: true },
        analysisApi: { mode: 'inherit' },
        summaryApi: { mode: 'openai-compatible', baseUrl: 'https://sum.invalid/v1', model: 'sum-model' }
    });
    assert.equal(pFallback.ok, true);
    assert.equal(pFallback.provider.config.model, 'sum-model');
    const pTavern = env.idxSandbox.resolveChronicleProvider({
        enabled: true,
        nativeChronicle: { enabled: true },
        analysisApi: { mode: 'inherit' },
        summaryApi: { mode: 'tavern' }
    });
    assert.equal(pTavern.ok, false);
    assert.equal(pTavern.reason, 'tavern_only');

    const stamp1 = floorStamp(env.ctx.chat[1]);
    env.idxSandbox.enqueueSilentTurnExtraction('chronicle-pipe-chat', 1, stamp1, env.idxSandbox.silentSource(env.ctx, 1, false), true);
    await env.drainSilent();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'sum-model');
    assert.doesNotMatch(calls[0].req.systemPrompt, /\[HARO_FLOOR_CHRONICLE · 同轮附带每楼纪要\]/, 'relay 模式建图提示词不附加合体纪要指令');
    assert.equal(vm.runInNewContext('chronicleState.pendingFloors.size', env.idxSandbox), 1, 'relay 模式建图后应自动调度独立纪要');

    await env.drainChronicle();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].model, 'ana-model', '独立纪要应优先复用已配置的非 inherit/tavern analysisApi');
    assert.equal(calls[1].req.jsonMode, false, '独立纪要请求必须关闭 jsonMode 以输出 XML');
    assert.equal(env.graph.getFloorSummary(1)?.overview, '接力模式独立纪要');
    assert.equal(env.graph.getFloorSummary(1)?.source, 'relay');
});

test('4.0W.4: 过期指纹/换页丢弃、resetTurnQueue 中止与 manualEdited 保护（仅手动重跑可覆盖）', async () => {
    const env = await createPipelineEnv();

    // 1. 请求途中正文被编辑（sourceStamp 变化）-> 过期纪要必须丢弃
    let gate = Promise.withResolvers();
    env.idxSandbox.generateSummary = async () => {
        await gate.promise;
        return makeValidChronicleXml({ overview: '已过期的旧正文纪要' });
    };
    const stalePromise = env.idxSandbox.regenerateFloorChronicle('chronicle-pipe-chat', 1);
    await flush();
    env.ctx.chat[1].mes = '沈星临时改口，把钥匙重新锁进抽屉。';
    gate.resolve();
    const staleRes = await stalePromise;
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.discarded, true);
    assert.equal(staleRes.reason, 'stale_source');
    assert.equal(env.graph.getFloorSummary(1), null, '楼层指纹变更后绝不可落库过期纪要');

    // 2. 请求途中切换 swipe_id -> 过期纪要必须丢弃
    gate = Promise.withResolvers();
    const swipePromise = env.idxSandbox.regenerateFloorChronicle('chronicle-pipe-chat', 1);
    await flush();
    env.ctx.chat[1].swipe_id = 2;
    gate.resolve();
    const swipeRes = await swipePromise;
    assert.equal(swipeRes.discarded, true);
    assert.equal(env.graph.getFloorSummary(1), null, '楼层 swipe 变化后绝不可落库过期纪要');

    // 3. resetTurnQueue() 立即中止进行中的纪要请求并清空待跑队列
    let seenAborted = false;
    gate = Promise.withResolvers();
    env.idxSandbox.generateSummary = async (_cfg, req) => {
        req.signal?.addEventListener?.('abort', () => { seenAborted = true; });
        await gate.promise;
        return makeValidChronicleXml({ overview: '不应写入' });
    };
    const abortPromise = env.idxSandbox.regenerateFloorChronicle('chronicle-pipe-chat', 1);
    await flush();
    env.idxSandbox.resetTurnQueue();
    assert.equal(seenAborted, true, 'resetTurnQueue 必须触发 chronicleHooks.abortJobs 并中止 AbortController');
    gate.resolve();
    const abortRes = await abortPromise;
    assert.equal(abortRes.ok, false);
    assert.equal(env.graph.getFloorSummary(1), null);

    // 4. manualEdited 保护：自动 schedule 跳过，显式 regenerate (force: true) 覆盖
    env.ctx.chat[1].mes = PROSE_1;
    env.ctx.chat[1].swipe_id = 0;
    const curStamp = floorStamp(env.ctx.chat[1]);
    env.graph.setFloorSummary(1, {
        sourceStamp: curStamp,
        overview: '作者精修纪要',
        segments: [{ id: 's0', visibility: 'public', participants: ['沈星'], factIds: [], text: '作者手工修订的正文纪要。' }],
        manualEdited: true,
        source: 'manual'
    });
    let apiHits = 0;
    env.idxSandbox.generateSummary = async () => {
        apiHits++;
        return makeValidChronicleXml({ overview: '手动重跑后的新纪要' });
    };
    const scheduled = env.idxSandbox.scheduleFloorChronicle('chronicle-pipe-chat', 1, { debounceMs: 0 });
    assert.equal(scheduled, false, 'manualEdited 纪要不得被自动调度覆盖');
    await env.drainChronicle();
    assert.equal(apiHits, 0);
    assert.equal(env.graph.getFloorSummary(1)?.overview, '作者精修纪要');

    const regenRes = await env.idxSandbox.regenerateFloorChronicle('chronicle-pipe-chat', 1);
    assert.equal(regenRes.ok, true);
    assert.equal(apiHits, 1);
    assert.equal(env.graph.getFloorSummary(1)?.overview, '手动重跑后的新纪要');
    assert.equal(env.graph.getFloorSummary(1)?.manualEdited, false);
});

test('4.0W.5: backfillMissingChronicles 跳过已有有效纪要楼层、仅补缺失楼，exportPublicChroniclesToWorldbook 只导出公开段', async () => {
    const env = await createPipelineEnv({
        chat: [
            { is_user: true, name: '林舟', mes: '问钥匙。', swipe_id: 0 },
            { is_user: false, name: '沈星', mes: PROSE_1, swipe_id: 0 },
            { is_user: true, name: '林舟', mes: '去码头。', swipe_id: 0 },
            { is_user: false, name: '沈星', mes: PROSE_3, swipe_id: 0 },
            { is_user: true, name: '林舟', mes: '明晨再议。', swipe_id: 0 },
            { is_user: false, name: '沈星', mes: PROSE_5, swipe_id: 0 }
        ]
    });

    // 预置楼 1 已提取图谱事实 + 有效纪要（应跳过）；楼 3 已提取事实但缺纪要；楼 5 缺纪要
    await env.graph.ingestEvent({
        event: { id: 'ev_bf_3', messageId: 3, participants: ['沈星', '林舟'], location: '北港码头', timestamp: '10月14日 23:00' },
        facts: [{ id: 'f_bf_3', content: '货轮将于明晨六点靠岸。', entities: ['货轮', '北港码头'] }],
        epistemicGrants: [
            { npcId: '沈星', factId: 'f_bf_3', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '林舟', factId: 'f_bf_3', sourceType: 'ACTOR', learnedAtMsg: 3 }
        ]
    }, { skipEmbedding: true });
    env.graph.setFloorSummary(1, {
        sourceStamp: floorStamp(env.ctx.chat[1]),
        swipeId: 0,
        storyTime: '10月14日 21:00',
        location: '钟楼',
        overview: '已有楼1纪要',
        segments: [
            { id: 'pub1', visibility: 'public', participants: ['沈星', '林舟'], factIds: [], text: '楼1公开段：两人交接青铜钥匙。' },
            { id: 'priv1', visibility: 'private', participants: ['沈星'], factIds: [], text: '楼1绝密段：暗藏真正备钥于袖口。' }
        ]
    });

    const requestedFloors = [];
    env.idxSandbox.generateSummary = async (_cfg, req) => {
        const m = req.prompt.match(/FLOOR:\s*#(\d+)/);
        const fl = m ? Number(m[1]) : -1;
        requestedFloors.push({ fl, prompt: req.prompt });
        return makeValidChronicleXml({
            overview: `补齐第${fl}楼纪要`,
            pub: `第${fl}楼公开纪要正文：完整记录本楼发生的关键事件与交谈。`,
            priv: ''
        });
    };

    const res = await env.idxSandbox.backfillMissingChronicles('chronicle-pipe-chat');
    assert.equal(res.ok, true);
    assert.equal(res.aborted, false);
    assert.equal(res.processed, 2);
    assert.equal(res.skipped, 1, '楼 1 已有有效纪要必须跳过');
    assert.equal(res.failed, 0);
    assert.deepEqual([...res.floors], [3, 5]);
    assert.deepEqual(requestedFloors.map(r => r.fl), [3, 5]);
    assert.match(requestedFloors[0].prompt, /货轮将于明晨六点靠岸/, '补齐纪要必须锚定楼层既有图谱事实，不重跑建图');
    assert.equal(env.graph.facts.size, 1, '补齐纪要不得新增或重跑图谱事实');
    assert.equal(env.graph.getFloorSummary(1)?.overview, '已有楼1纪要');
    assert.equal(env.graph.getFloorSummary(3)?.overview, '补齐第3楼纪要');
    assert.equal(env.graph.getFloorSummary(5)?.overview, '补齐第5楼纪要');

    // 只读世界书导出：必须剥离私密段且不修改图谱
    const savedBooks = [];
    env.ctx.saveWorldInfo = async (name, data) => { savedBooks.push({ name, data }); };
    const versionBeforeExport = env.graph.graphVersion;
    const exp = await env.idxSandbox.exportPublicChroniclesToWorldbook('chronicle-pipe-chat', { bookName: '测试公开纪要书' });
    assert.equal(exp.ok, true);
    assert.equal(exp.savedToHost, true);
    assert.equal(exp.count, 3);
    assert.equal(savedBooks.length, 1);
    assert.equal(savedBooks[0].name, '测试公开纪要书');
    const serializedBook = JSON.stringify(savedBooks[0].data);
    assert.match(serializedBook, /交接青铜钥匙/);
    assert.doesNotMatch(serializedBook, /绝密段|暗藏真正备钥/, '世界书导出必须严格剔除全部 private 段');
    assert.equal(env.graph.graphVersion, versionBeforeExport, '只读导出绝不修改图谱状态');
});

test('4.0W.6: 内联 <ta_graph_delta> 附带 <haro_chronicle> 直接落库；tavern 模式或关闭 autoRetryMissing 不触发后台请求', async () => {
    const env = await createPipelineEnv({
        settingsPatch: {
            realtimeBuildMode: 'inline',
            summaryApi: { mode: 'tavern' },
            analysisApi: { mode: 'inherit' }
        }
    });
    const inlineMsg = PROSE_1
        + '\n<ta_graph_delta>' + JSON.stringify({
            present: ['沈星', '林舟'],
            location: '钟楼',
            facts: [{ id: 'f1', content: '沈星把青铜钥匙交给林舟。', quote: '把一枚泛着冷光的青铜钥匙交到林舟手里' }],
            grants: [
                { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: '沈星推开钟楼铁门，把一枚泛着冷光的青铜钥匙交到林舟手里' },
                { npcId: '林舟', factId: 'f1', sourceType: 'WITNESS', quote: '把一枚泛着冷光的青铜钥匙交到林舟手里' }
            ]
        }) + '</ta_graph_delta>\n'
        + makeValidChronicleXml({ overview: '内联同步纪要' });

    env.ctx.chat[1].mes = inlineMsg;
    const ok = await env.idxSandbox.parseAndApplyGraphMarkup(inlineMsg, 1, env.graph, { rawChat: env.ctx.chat });
    assert.equal(ok, true);
    assert.equal(env.graph.getFloorSummary(1)?.overview, '内联同步纪要');
    assert.equal(env.graph.getFloorSummary(1)?.source, 'inline');

    // tavern 模式下即使没有纪要，也不应触发后台纪要调度
    env.graph.deleteFloorSummary(1);
    const plainInline = inlineMsg.replace(/<haro_chronicle>[\s\S]*<\/haro_chronicle>/, '');
    env.ctx.chat[1].mes = plainInline;
    await env.idxSandbox.parseAndApplyGraphMarkup(plainInline, 1, env.graph, { rawChat: env.ctx.chat });
    assert.equal(vm.runInNewContext('chronicleState.pendingFloors.size', env.idxSandbox), 0, 'tavern 模式下不得触发后台纪要请求');
});

test('4.0W.7: 三红历史窗口协同生效时跳过自动纪要调度与合体指令，同时保留手动补齐/重跑与 transamWindowOwner=haro 接管', async () => {
    const env = await createPipelineEnv({
        withBridge: true,
        settingsPatch: {
            transamWindowOwner: 'auto'
        }
    });
    assert.equal(env.idxSandbox.isTransAmChronicleCoordinated(env.ctx, env.idxSandbox.getSettings()), true);

    const calls = [];
    env.idxSandbox.generateSummary = async (_cfg, req) => {
        calls.push(req);
        if (calls.length === 1) {
            return JSON.stringify({
                present: ['沈星', '林舟'],
                storyTime: '10月14日 21:00',
                location: '钟楼',
                facts: [{ id: 'f1', category: 'transfer', content: '沈星把青铜钥匙交给林舟。', quoteIds: [1], isSecret: false }],
                grants: [
                    { npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quoteIds: [1] },
                    { npcId: '林舟', factId: 'f1', sourceType: 'WITNESS', quoteIds: [1] }
                ]
            });
        }
        return makeValidChronicleXml({ overview: '三红协同下手动补齐的纪要' });
    };

    // 1. 后台建图不附合体纪要指令，也不自动排后台纪要补跑
    const stamp1 = floorStamp(env.ctx.chat[1]);
    env.idxSandbox.enqueueSilentTurnExtraction('chronicle-pipe-chat', 1, stamp1, env.idxSandbox.silentSource(env.ctx, 1, false), true);
    await env.drainSilent();
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0].systemPrompt, /\[HARO_FLOOR_CHRONICLE · 同轮附带每楼纪要\]/, '三红协同下静默建图不得附带合体纪要指令');
    assert.equal(vm.runInNewContext('chronicleState.pendingFloors.size', env.idxSandbox), 0, '三红协同下不得自动排后台纪要任务');
    assert.equal(env.idxSandbox.scheduleFloorChronicle('chronicle-pipe-chat', 1, { debounceMs: 0 }), false);

    // 2. 内联建图同样不自动排后台纪要（但显式 <haro_chronicle> 仍可解析落库）
    const plainInline = PROSE_1 + '\n<ta_graph_delta>' + JSON.stringify({
        present: ['沈星', '林舟'],
        location: '钟楼',
        facts: [{ id: 'f2', content: '沈星嘱咐林舟子时前看守仓库。', quote: '今晚子时前别让任何人进仓库' }],
        grants: [
            { npcId: '沈星', factId: 'f2', sourceType: 'ACTOR', quote: '今晚子时前别让任何人进仓库' },
            { npcId: '林舟', factId: 'f2', sourceType: 'WITNESS', quote: '今晚子时前别让任何人进仓库' }
        ]
    }) + '</ta_graph_delta>';
    env.ctx.chat[1].mes = plainInline;
    await env.idxSandbox.parseAndApplyGraphMarkup(plainInline, 1, env.graph, { rawChat: env.ctx.chat });
    assert.equal(vm.runInNewContext('chronicleState.pendingFloors.size', env.idxSandbox), 0, '三红协同下内联建图不得自动排后台纪要');

    // 3. 手动重跑与手动补齐在三红协同下仍正常工作
    const bfRes = await env.idxSandbox.backfillMissingChronicles('chronicle-pipe-chat');
    assert.equal(bfRes.ok, true);
    assert.equal(bfRes.processed, 1);
    assert.equal(env.graph.getFloorSummary(1)?.overview, '三红协同下手动补齐的纪要');

    const regenRes = await env.idxSandbox.regenerateFloorChronicle('chronicle-pipe-chat', 1);
    assert.equal(regenRes.ok, true);

    // 4. 切到 transamWindowOwner === 'haro' 后，自动调度恢复可用
    env.graph.deleteFloorSummary(1);
    env.idxSandbox.getSettings().transamWindowOwner = 'haro';
    assert.equal(env.idxSandbox.isTransAmChronicleCoordinated(env.ctx, env.idxSandbox.getSettings()), false);
    assert.equal(env.idxSandbox.scheduleFloorChronicle('chronicle-pipe-chat', 1, { debounceMs: 0 }), true);
    await env.drainChronicle();
    assert.ok(env.graph.getFloorSummary(1), 'transamWindowOwner=haro 时自动纪要调度应正常生效');
});

