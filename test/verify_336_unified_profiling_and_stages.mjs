import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import * as npcRepair from '../npc_repair.js';

const tick = () => new Promise(r => setTimeout(r, 15));
const userRow = (mes = '继续。', name = '林舟') => ({ is_user: true, name, mes, swipe_id: 0 });
const aiRow = (mes, swipe = 0, name = '雾港故事', swipes = null) => ({
    is_user: false,
    name,
    mes,
    swipe_id: swipe,
    ...(swipes ? { swipes } : {})
});

async function bootUnifiedHarness({
    chatId = 'unified-prof',
    chat = [userRow()],
    mode = 'inline',
    seed = true,
    book = [],
    analysisApi = { mode: 'profile', profileId: 'analysis' },
    summaryApi = { mode: 'profile', profileId: 'graph' },
    respond = null
} = {}) {
    const h = await bootHarness({ chatId, chat, withBridge: false });
    const { ctx, idxSandbox: env, graph, handlers, wandActions: ui } = h;
    Object.assign(ctx, {
        name1: '林舟',
        name2: '雾港故事',
        characterId: 0,
        characters: [{
            name: '雾港故事',
            data: {
                character_book: { entries: book }
            }
        }],
        chatMetadata: { ...(ctx.chatMetadata || {}) },
        world_info: { selected_world_info: [] },
        async loadWorldInfo() { return null; },
        async saveMetadata() {},
        async saveChat() {}
    });
    Object.assign(env.getSettings(), {
        enabled: true,
        includeTags: 'ta_zh',
        realtimeBuildMode: mode,
        autoSeedProfileFromLore: seed,
        autoJudgeRecall: false,
        autoHideCoveredFloors: false,
        autoCommitments: true,
        summaryApi,
        analysisApi,
        vectorApi: { mode: 'disabled' }
    });
    const calls = [];
    let handler = respond;
    Object.assign(env, lore, npcRepair, {
        LongTermEpistemicGraph: Graph,
        structuredClone,
        clearTimeout,
        refreshMemoryPanel() {},
        async generateSummary(cfg, req) {
            calls.push({ cfg, req });
            if (calls.length > 16) throw Error('重复请求超限');
            const out = await handler?.(calls.length, req, cfg);
            return typeof out === 'string' ? out : JSON.stringify(out ?? { noNewFacts: true, facts: [], grants: [] });
        }
    });
    const drain = async () => {
        for (let i = 0; i < 30; i++) {
            const chain = vm.runInNewContext('jobState.silentExtractChain', env);
            await chain;
            await tick();
            const busy = vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', env);
            if (!busy && chain === vm.runInNewContext('jobState.silentExtractChain', env)) return;
        }
        assert.fail('后台队列未收敛');
    };
    const makeMes = (text, delta = null) => '<ta_zh>' + text + '</ta_zh>' + (delta ? '<ta_graph_delta>' + JSON.stringify(delta) + '</ta_graph_delta>' : '');
    const receive = async (text, delta = null) => {
        if (!ctx.chat.at(-1)?.is_user) ctx.chat.push(userRow());
        const idx = ctx.chat.push(aiRow(makeMes(text, delta))) - 1;
        await handlers.get('message_received')(idx, 'normal');
        await handlers.get('generation_ended')();
        await drain();
        return idx;
    };
    return {
        ...h,
        env,
        ui,
        calls,
        drain,
        makeMes,
        receive,
        setHandler(fn) { handler = fn; }
    };
}

test('1. 首秀楼原地重生成与删楼重生成：重现角色零额外 LLM（命中缓存）完整恢复世界书档案，不留空壳', async () => {
    const npc = '沈星';
    const h = await bootUnifiedHarness({
        mode: 'inline',
        book: [{
            keys: [npc],
            comment: npc,
            content: [
                '沈星是雾港的老船匠，天生银发、灰瞳，左眉骨有一道旧疤，性情沉静寡言。',
                '别名：阿星',
                '专长：微表情洞察',
                '关系：林舟 - 旧识 / 熟识'
            ].join('\n')
        }],
        respond: () => ({
            identity: '雾港旧船匠',
            role: '北港船匠',
            affiliation: '北港船厂',
            appearance: '天生银发、灰瞳，左眉骨旧疤',
            publicTraits: '沉静寡言',
            privateTraits: '暗中调查父亲失踪真相',
            aliases: ['阿星'],
            relations: [{ target: '林舟', kind: '旧识', stance: '熟识', note: '多年前同船避雨' }]
        })
    });

    const f1 = await h.receive('沈星走进雨夜码头，换上了白衬衫。沈星察觉对方在撒谎。', {
        participants: ['林舟', npc],
        trackedNpcs: ['林舟', npc],
        facts: [{ id: 'f1', content: '沈星察觉对方在撒谎。', entities: [npc], requiresAbilities: ['微表情洞察'] }],
        grants: [{ npcId: npc, factId: 'f1', sourceType: 'ACTOR', quote: '沈星察觉对方在撒谎。' }],
        profilePatches: [{ npc, appearance: '白衬衫', quote: '沈星走进雨夜码头，换上了白衬衫' }]
    });

    assert.equal(h.calls.length, 1, '首次登场仅调用 1 次副 API 解析散文世界书');
    assert.equal(h.graph.npcs.get(npc)?.origin, 'auto');
    assert.equal(h.graph.getNpcProfile(npc).identity, '雾港旧船匠');
    assert.ok(h.graph.npcs.get(npc).abilities.includes('微表情洞察'));
    assert.ok(h.graph.knowledgeAt(npc, h.graph.factsByFloor.get(f1).values().next().value, f1), '首秀专长授权应直接生效');
    let cont = h.graph.getCharacterContinuity(npc, f1);
    assert.match(cont.stable.appearance.value, /天生银发/);
    assert.equal(cont.dynamic.outfit.value, '白衬衫');

    // (a) 原地重生成第 f1 楼（模拟 Regenerate 覆盖同楼内容）
    const newText = '沈星提着马灯穿过渡口，披着深蓝雨衣。沈星察觉对方神色异常。';
    const newDelta = {
        participants: ['林舟', npc],
        trackedNpcs: ['林舟', npc],
        facts: [{ id: 'f1b', content: '沈星察觉对方神色异常。', entities: [npc], requiresAbilities: ['微表情洞察'] }],
        grants: [{ npcId: npc, factId: 'f1b', sourceType: 'ACTOR', quote: '沈星察觉对方神色异常。' }],
        profilePatches: [{ npc, appearance: '深蓝雨衣', quote: '沈星提着马灯穿过渡口，披着深蓝雨衣' }]
    };
    h.ctx.chat[f1] = aiRow(h.makeMes(newText, newDelta), 0);
    await h.handlers.get('message_received')(f1, 'regenerate');
    await h.handlers.get('generation_ended')();
    await h.drain();

    assert.equal(h.calls.length, 1, '原地重生成同角色应命中会话缓存，0 次额外 LLM 调用');
    assert.equal(h.graph.getNpcProfile(npc).identity, '雾港旧船匠', '原地重生成后身份不丢失');
    assert.equal(h.graph.getNpcProfile(npc).affiliation, '北港船厂', '原地重生成后势力不丢失');
    assert.equal(h.graph.getNpcProfile(npc).privateTraits, '暗中调查父亲失踪真相', '原地重生成后底细不丢失');
    assert.ok(h.graph.npcs.get(npc).abilities.includes('微表情洞察'), '原地重生成后专长不丢失');
    assert.ok(h.graph.npcs.get(npc).aliases.includes('阿星'), '原地重生成后别名不丢失');
    cont = h.graph.getCharacterContinuity(npc, f1);
    assert.match(cont.stable.appearance.value, /天生银发/, '固有外貌保持完整');
    assert.equal(cont.dynamic.outfit.value, '深蓝雨衣', '新重生成楼层的穿戴正确生效');

    // (b) 删楼后再重新生成第 f1 楼
    h.ctx.chat.pop();
    await h.handlers.get('message_deleted')(f1);
    await h.drain();
    assert.equal(h.graph.npcs.has(npc), false, '删掉首秀楼后，零引用的自动建档角色应被干净清理而非留空壳');
    assert.equal(h.graph.findExcludedNpc(npc), null, '孤儿清理绝不误加入排除名单');

    // 重新生成该楼，角色重新登场
    const f1Re = await h.receive('沈星再次在码头露面，穿着灰羊毛大衣。', {
        participants: ['林舟', npc],
        trackedNpcs: ['林舟', npc],
        facts: [{ id: 'f1c', content: '沈星在码头露面。', entities: [npc] }],
        grants: [{ npcId: npc, factId: 'f1c', sourceType: 'ACTOR', quote: '沈星再次在码头露面' }],
        profilePatches: [{ npc, appearance: '灰羊毛大衣', quote: '沈星再次在码头露面，穿着灰羊毛大衣' }]
    });
    assert.equal(h.calls.length, 1, '删楼重生成仍命中会话级世界书缓存（0 次额外 LLM 调用）');
    assert.equal(h.graph.npcs.has(npc), true);
    assert.equal(h.graph.getNpcProfile(npc).identity, '雾港旧船匠');
    assert.equal(h.graph.getNpcProfile(npc).privateTraits, '暗中调查父亲失踪真相');
    cont = h.graph.getCharacterContinuity(npc, f1Re);
    assert.match(cont.stable.appearance.value, /天生银发/);
    assert.equal(cont.dynamic.outfit.value, '灰羊毛大衣');
});

test('2. 首秀楼换页后角色未再出现则自动清理，切回原分支完整恢复角色与世界书元数据；内联换页/编辑也走统一建档', async () => {
    const npcA = '沈星';
    const npcB = '陆离';
    const h = await bootUnifiedHarness({
        mode: 'inline',
        analysisApi: { mode: 'tavern' },
        book: [
            {
                keys: [npcA],
                comment: npcA,
                content: '沈星\n身份：船匠\n外貌：天生银发、灰瞳\n专长：修船\n【阶段二：渡口接任】\n触发：沈星正式接任北港船厂主任\n职业：船厂主任'
            },
            {
                keys: [npcB],
                comment: npcB,
                content: '陆离\n身份：海关书吏\n外貌：黑框眼镜、深灰长衫\n专长：账目核查'
            }
        ]
    });

    const sw0 = h.makeMes('沈星站在北港船坞修补木舟。', {
        participants: ['林舟', npcA],
        trackedNpcs: ['林舟', npcA],
        facts: [{ id: 'fa', content: '沈星在北港船坞修补木舟。', entities: [npcA] }],
        grants: [{ npcId: npcA, factId: 'fa', sourceType: 'ACTOR', quote: '沈星站在北港船坞修补木舟。' }]
    });
    const sw1 = h.makeMes('陆离拿着账册核对港口关税。', {
        participants: ['林舟', npcB],
        trackedNpcs: ['林舟', npcB],
        facts: [{ id: 'fb', content: '陆离拿着账册核对港口关税。', entities: [npcB] }],
        grants: [{ npcId: npcB, factId: 'fb', sourceType: 'ACTOR', quote: '陆离拿着账册核对港口关税。' }]
    });

    const f1 = h.ctx.chat.push(aiRow(sw0, 0, '雾港故事', [sw0, sw1])) - 1;
    await h.handlers.get('message_received')(f1, 'normal');
    await h.handlers.get('generation_ended')();
    await h.drain();

    assert.equal(h.graph.getNpcProfile(npcA).role, '船匠');
    assert.ok(h.graph.getNpcProfile(npcA).loreStages.length >= 2, '沈星应登记阶段目录');

    // 换页到 swipe 1（沈星未出现，陆离新登场）
    h.ctx.chat[f1].swipe_id = 1;
    h.ctx.chat[f1].mes = sw1;
    await h.handlers.get('message_swiped')(f1);
    await h.drain();

    assert.equal(h.graph.npcs.has(npcA), false, '换页后沈星未再出现，应被自动清理而非留空壳');
    assert.equal(h.graph.findExcludedNpc(npcA), null, '换页清理不误拉黑沈星');
    assert.equal(h.graph.npcs.has(npcB), true, '换页分支新出现的陆离应被登记');
    assert.equal(h.graph.getNpcProfile(npcB).role, '海关书吏', 'MESSAGE_SWIPED 新分支也必须走统一世界书建档');
    assert.ok(h.graph.npcs.get(npcB).abilities.includes('账目核查'));

    // 切回 swipe 0：沈星和她的阶段目录、专长、档案完整恢复，陆离被干净收起
    h.ctx.chat[f1].swipe_id = 0;
    h.ctx.chat[f1].mes = sw0;
    await h.handlers.get('message_swiped')(f1);
    await h.drain();

    assert.equal(h.graph.npcs.has(npcB), false, '切回原分支后另一分支独占的自动角色应被清理');
    assert.equal(h.graph.npcs.has(npcA), true, '切回原分支应完整恢复沈星');
    assert.equal(h.graph.getNpcProfile(npcA).role, '船匠');
    assert.equal(h.graph.getNpcProfile(npcA).appearance, '天生银发、灰瞳');
    assert.ok(h.graph.npcs.get(npcA).abilities.includes('修船'));
    assert.ok(h.graph.getNpcProfile(npcA).loreStages.length >= 2, '切回原分支应恢复阶段元数据');
});

test('3. L0 静态基线 underlay 垫底、trackedNpcs 首秀、以及手动登记角色受保护不被回滚误删', async () => {
    const g = new Graph();
    // (a) L0 Underlay: 剧情先写入穿戴，后续世界书晚到补入固有外貌
    g.registerNpc('沈星', { origin: 'auto' });
    g.updateNpcProfile('沈星', { appearance: '白衬衫' }, { source: 'story', floor: 2, recordRevision: true });
    assert.equal(g.getNpcProfile('沈星').appearance, '白衬衫');

    g.updateNpcProfile('沈星', { identity: '雾港船匠', appearance: '天生银发、灰瞳' }, {
        source: 'lorebook', floor: 2, recordRevision: true, underlay: true, loreSeeded: true, loreStatus: 'ready'
    });
    // 活跃故事字段值不被覆盖，同时连续性投影同时保留固有外貌与当前穿戴！
    assert.equal(g.getNpcProfile('沈星').appearance, '白衬衫', 'underlay 绝不覆盖已有剧情活跃值');
    assert.equal(g.getNpcProfile('沈星').identity, '雾港船匠', 'underlay 正常补齐空缺的固有身份');
    const cont = g.getCharacterContinuity('沈星', 2);
    assert.equal(cont.stable.appearance.value, '天生银发、灰瞳', '连续性投影保留世界书固有外貌');
    assert.equal(cont.dynamic.outfit.value, '白衬衫', '连续性投影保留剧情当前穿戴');
    const injected = g.formatNpcProfileText('沈星', 2).publicText;
    assert.match(injected, /天生银发、灰瞳/, '正文注入包含固有外貌');
    assert.match(injected, /白衬衫/, '正文注入同时包含当前穿戴');

    // (b) 手动新增角色（origin: 'manual'）绝不因某楼回滚被误删
    const manualId = g.addTrackedNpc('周谨');
    assert.equal(g.npcs.get(manualId).origin, 'manual');
    g.updateNpcProfile(manualId, { identity: '老灯塔守卫' }, { source: 'lorebook', floor: null, recordRevision: false, loreSeeded: true });
    await g.ingestEvent({
        event: { id: 'ev_m1', messageId: 1, participants: ['周谨'] },
        facts: [{ id: 'fm1', content: '周谨点燃了灯塔。', entities: ['周谨'] }],
        epistemicGrants: [{ npcId: '周谨', factId: 'fm1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    }, { skipEmbedding: true });
    g.rollbackFloor(1);
    assert.equal(g.npcs.has(manualId), true, '手动登记角色在楼层回滚后依然保留');
    assert.equal(g.getNpcProfile(manualId).identity, '老灯塔守卫', '手动登记角色的无楼层世界书基线不被楼层回滚抹掉');

    // (c) trackedNpcs-only 首秀也能在统一建档链路中正常完成建档
    const h = await bootUnifiedHarness({
        mode: 'inline',
        analysisApi: { mode: 'tavern' },
        book: [{
            keys: ['陈岚'],
            comment: '陈岚',
            content: '陈岚\n身份：无线电报务员\n外貌：栗色长发'
        }]
    });
    await h.receive('电台里传来陈岚的暗号通知。', {
        participants: ['林舟'],
        trackedNpcs: ['林舟', '陈岚'],
        facts: [{ id: 'f_tr1', content: '电台里传来陈岚的暗号通知。', entities: ['陈岚'] }],
        grants: [{ npcId: '林舟', factId: 'f_tr1', sourceType: 'ACTOR', quote: '电台里传来陈岚的暗号通知。' }]
    });
    assert.equal(h.graph.npcs.has('陈岚'), true);
    assert.equal(h.graph.getNpcProfile('陈岚').role, '无线电报务员', '仅在 trackedNpcs 出现的角色首秀也能完成世界书建档');
});

test('4. 分阶段世界书（单条目多段 + 独立分阶段条目）：首次只提不变基础与阶段一、零剧透、字面触发与里程碑解锁、手动切换与撤回回滚', async () => {
    const npc = '苏晚';
    // 校验解析器：同时支持单条目内多阶段 + 独立阶段条目，且严格不把未解锁阶段混入 combinedText / hash / abilities
    const entries = [
        {
            uid: 'e1',
            keys: [npc],
            comment: '苏晚',
            content: [
                '身份：苏氏医药继承人',
                '外貌：黑长直发、琥珀瞳',
                '专长：草药辨识',
                '【阶段一：初遇】',
                '职业：青石镇医馆学徒',
                '状态：隐姓埋名避风头',
                '【阶段二：身份揭晓】',
                '触发：当苏晚向主角坦白真实身世或解除伪装时',
                '苏晚不再隐瞒身份，正式亮出苏氏药堂少主印信，对外以少主之名号令北岸药行。',
                '专长：禁药秘术',
                '【阶段三：决裂接管】',
                '触发：苏晚正式接任苏氏药堂总掌柜',
                '职业：苏氏药堂总掌柜',
                '势力：北岸药行盟主'
            ].join('\n')
        },
        {
            uid: 'e2',
            keys: [npc],
            comment: '苏晚·高好感阶段四：生死相托',
            content: '身份：与主角生死相托的伴侣\n内在底细：已将苏家秘库钥匙托付给主角'
        }
    ];

    const match = lore.matchLoreEntriesForNpc(entries, npc, []);
    assert.ok(match.combinedText.includes('苏氏医药继承人'), '不变基础设定纳入首秀文本');
    assert.ok(match.combinedText.includes('青石镇医馆学徒'), '阶段一初始设定纳入首秀文本');
    assert.ok(!match.combinedText.includes('少主印信'), '阶段二绝不泄露进首秀 combinedText');
    assert.ok(!match.combinedText.includes('总掌柜'), '阶段三绝不泄露进首秀 combinedText');
    assert.ok(!match.combinedText.includes('生死相托'), '独立分阶段条目绝不泄露进首秀 combinedText');
    assert.ok(!match.abilities.includes('禁药秘术'), '未来阶段专长绝不提前授予');
    assert.equal(match.stageCatalog.length, 4, '应完整识别 4 个阶段（阶段一/二/三 + 独立高好感阶段四）');
    assert.equal(match.stageCatalog[0].isInitial, true);
    assert.equal(match.stageCatalog[1].literalAutoEligible, false);
    assert.equal(match.stageCatalog[2].literalAutoEligible, true);

    // 端到端运行时验证：首秀 + 里程碑自动解锁阶段二 + 手动切阶段三 + 手动退回阶段一 + 删楼自动回滚阶段二
    const h = await bootUnifiedHarness({
        mode: 'inline',
        book: entries,
        respond: (_n, req) => {
            const sys = req.systemPrompt || '';
            if (sys.includes('阶段核验助手')) {
                return { unlockStageId: match.stageCatalog[1].id, reason: '苏晚已向林舟坦白苏氏少主身世' };
            }
            if (sys.includes('分阶段世界书设定提取器')) {
                return {
                    role: '苏氏药堂少主',
                    status: '亮出少主印信号令北岸药行',
                    relations: [{ target: '林舟', kind: '盟友', stance: '信任', note: '已坦白身世' }]
                };
            }
            return {
                identity: '苏氏医药继承人',
                role: '青石镇医馆学徒',
                appearance: '黑长直发、琥珀瞳',
                status: '隐姓埋名避风头',
                publicTraits: '温婉细致'
            };
        }
    });

    // 楼 1：首秀登场 —— 只应解锁阶段一，且不触发多余里程碑判定调用
    await h.receive('苏晚在青石镇医馆整理药草。', {
        participants: ['林舟', npc],
        trackedNpcs: ['林舟', npc],
        facts: [{ id: 's1', content: '苏晚在青石镇医馆整理药草。', entities: [npc] }],
        grants: [{ npcId: npc, factId: 's1', sourceType: 'ACTOR', quote: '苏晚在青石镇医馆整理药草。' }]
    });
    assert.equal(h.calls.length, 1, '首秀仅做 1 次基础+阶段一建档，不浪费里程碑判定调用');
    let prof = h.graph.getNpcProfile(npc);
    assert.equal(prof.identity, '苏氏医药继承人');
    assert.equal(prof.role, '青石镇医馆学徒');
    assert.equal(prof.loreStages.length, 4);
    assert.equal(prof.loreStages[0].unlocked, true);
    assert.equal(prof.loreStages[1].unlocked, false, '阶段二默认未解锁');
    assert.equal(prof.loreStages[1].fields, undefined, '未解锁阶段绝不持久化剧透字段');

    // 楼 2：发生核心事件 -> 自动触发里程碑判定 -> 解锁阶段二并融合散文设定
    const f2 = await h.receive('深夜里，苏晚拿出苏氏药堂少主印信，向林舟坦白了自己真实的继承人身份。', {
        participants: ['林舟', npc],
        trackedNpcs: ['林舟', npc],
        facts: [{ id: 's2', content: '苏晚向林舟坦白自己是苏氏药堂少主。', entities: [npc, '林舟'], isCore: true }],
        grants: [
            { npcId: npc, factId: 's2', sourceType: 'ACTOR', quote: '苏晚拿出苏氏药堂少主印信，向林舟坦白了自己真实的继承人身份。' },
            { npcId: '林舟', factId: 's2', sourceType: 'WITNESS', quote: '向林舟坦白了自己真实的继承人身份' }
        ]
    });
    prof = h.graph.getNpcProfile(npc);
    assert.equal(prof.role, '苏氏药堂少主', '里程碑自动解锁阶段二后职业更新为少主');
    assert.equal(prof.identity, '苏氏医药继承人', '不变的基础身份依然保留');
    assert.equal(prof.loreStages[1].unlocked, true, '阶段二标记已解锁');
    assert.equal(prof.loreStages[1].unlockedFloor, f2);
    assert.equal(prof.loreStages[1].unlockedBy, 'milestone');
    assert.equal(prof.activeLoreStageId, match.stageCatalog[1].id);
    assert.equal(prof.loreStages[2].unlocked, false, '阶段三仍锁定');

    // 手动一键切换至阶段三
    const advRes = await h.ui.setNpcLoreStage(npc, match.stageCatalog[2].id);
    assert.equal(advRes.ok, true);
    assert.equal(advRes.direction, 'advance');
    prof = h.graph.getNpcProfile(npc);
    assert.equal(prof.role, '苏氏药堂总掌柜', '手动解锁阶段三生效');
    assert.equal(prof.affiliation, '北岸药行盟主');
    assert.equal(prof.activeLoreStageId, match.stageCatalog[2].id);

    // 手动退回至阶段一
    const retRes = await h.ui.setNpcLoreStage(npc, match.stageCatalog[0].id);
    assert.equal(retRes.ok, true);
    assert.equal(retRes.direction, 'retract');
    prof = h.graph.getNpcProfile(npc);
    assert.equal(prof.role, '青石镇医馆学徒', '退回阶段一后阶段二/三设定撤回');
    assert.equal(prof.loreStages[1].unlocked, false);
    assert.equal(prof.loreStages[2].unlocked, false);
    assert.equal(prof.activeLoreStageId, match.stageCatalog[0].id);

    // 再次解锁到阶段二并绑定到楼层 f2，然后删除楼层 f2 验证阶段自动回滚
    await h.ui.setNpcLoreStage(npc, match.stageCatalog[1].id);
    // 手动解锁绑定当前最新楼 f2，删除 f2 应自动撤回在 f2 解锁的阶段二！
    assert.equal(h.graph.getNpcProfile(npc).loreStages[1].unlocked, true);
    h.ctx.chat.pop();
    await h.handlers.get('message_deleted')(f2);
    await h.drain();
    prof = h.graph.getNpcProfile(npc);
    assert.equal(prof.loreStages[1].unlocked, false, '删除解锁楼层后，该楼解锁的阶段自动回滚锁定');
    assert.equal(prof.role, '青石镇医馆学徒', '删除解锁楼层后，档案恢复阶段一状态');
    assert.equal(prof.identity, '苏氏医药继承人', '首秀不变基础设定完好无损');
});
