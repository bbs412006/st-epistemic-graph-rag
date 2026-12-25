import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { buildRecallQuerySignals } from '../recall_signals.js';
import { npcGrantVerifier } from '../npc_evidence.js';
import { decodeBatch, floorStamp } from '../backfill.js';
import { buildSilentTurnExtractionMessages } from '../lore_profile_sync.js';
import { bootHarness } from './host_fixture.mjs';

function makeFact(id, content, messageId, extra = {}) {
    return {
        id,
        content,
        messageId,
        entities: [],
        keywords: [],
        ...extra
    };
}

function createDelayedVectorEmbedder(delayMs = 220, rules = []) {
    const dim = 8;
    const norm = (arr) => {
        const mag = Math.hypot(...arr) || 1;
        return new Float32Array(arr.map(x => x / mag));
    };
    const makeVec = (text) => {
        const v = new Array(dim).fill(0);
        v[0] = 0.55;
        const s = String(text || '');
        for (const [re, slot, w] of rules) {
            if (re.test(s)) v[slot] += w;
        }
        return norm(v);
    };
    const calls = [];
    return {
        enabled: true,
        spaceId: 'delayed-remote-v1',
        revision: 1,
        dimension: dim,
        calls,
        async embedText(text, { signal } = {}) {
            calls.push(String(text || ''));
            await new Promise((resolve, reject) => {
                if (signal?.aborted) {
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                    return;
                }
                const timer = setTimeout(resolve, delayMs);
                signal?.addEventListener?.('abort', () => {
                    clearTimeout(timer);
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                }, { once: true });
            });
            return makeVec(text);
        },
        async embedTexts(arr, opts) {
            return Promise.all(arr.map(t => this.embedText(t, opts)));
        },
        cosineSimilarity(a, b) {
            if (!a || !b || a.length !== b.length) return 0;
            let dot = 0;
            for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
            return dot;
        }
    };
}

test('1. 远程向量预算（默认自动模式，3000ms 上限）支持真实延迟、群像并发去重与单次超时提示', { timeout: 10000 }, async () => {
    const embedder = createDelayedVectorEmbedder(180, [
        [/项圈|铭牌|丝绒盒|颈间礼物/, 2, 1.5],
        [/画室|水彩|颜料/, 4, 1.2]
    ]);
    const chat = [
        { is_user: false, name: '世界卡', mes: '苏晴和林雪一起走进客厅。' },
        { is_user: true, name: '萧既白', mes: '我盯着她颈间那份特别的礼物看了一会儿。' }
    ];
    const h = await bootHarness({ chatId: 'vector-budget-dedup', chat });
    const { graph, idxSandbox, ctx, wandActions } = h;
    idxSandbox.setTimeout = setTimeout;
    idxSandbox.clearTimeout = clearTimeout;
    ctx.name2 = '多角色世界卡';
    ctx.characters = [{ name: '多角色世界卡' }];
    graph.embedder = embedder;
    Object.assign(idxSandbox.getSettings(), {
        enabled: true,
        speakerMode: 'scene',
        autoSeedProfileFromLore: false,
        autoHideCoveredFloors: false,
        vectorApi: { mode: 'openai-compatible', baseUrl: 'https://example.test/v1', model: 'emb-1' }
    });

    graph.registerNpc('苏晴');
    graph.registerNpc('林雪');
    await graph.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['苏晴', '林雪'] },
        facts: [
            makeFact('f_collar', '黑色丝绒盒子里装着刻有铭牌的皮革项圈。', 0, { entities: ['丝绒盒', '项圈'] }),
            makeFact('f_paint', '林雪昨天在画室整理水彩颜料。', 0, { entities: ['林雪', '画室', '水彩'] })
        ],
        epistemicGrants: [
            { npcId: '苏晴', factId: 'f_collar', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: '林雪', factId: 'f_collar', sourceType: 'WITNESS', learnedAtMsg: 0 },
            { npcId: '林雪', factId: 'f_paint', sourceType: 'ACTOR', learnedAtMsg: 0 }
        ]
    });
    graph.messagePresence.set(0, new Set(['苏晴', '林雪']));
    embedder.calls.length = 0;

    // 默认自动模式，3000ms 上限 预算下：180ms 的远程向量请求成功命中，且两位同场 NPC 共享同一次请求（仅发 1 次 embedText）
    await idxSandbox.epistemicGraphInterceptor(chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    const recallLog = wandActions.getLogs().entries.find(e => e.kind === 'recall');
    assert.ok(recallLog, '应记录召回日志');
    assert.equal(recallLog.usedVector, true, '180ms 远程向量在默认自动模式，3000ms 上限 预算内应成功生效，不再被 80ms 掐死');
    assert.equal(embedder.calls.length, 1, '群像两位角色共享相同查询文本时应合并为 1 次远程向量请求');
    assert.ok(!String(recallLog.stats?.diagnostics || '').includes('向量未及时返回'), '向量成功返回时不应出现超时降级提示');
    assert.ok(recallLog.items.some(it => it.factId === 'f_collar'), '纯语义改写「颈间那份特别的礼物」应通过向量召回项圈记忆');

    // Only advance the wait budget. The provider stays pending until the
    // caller has already finished, independent of how long drawing the UI took.
    const deadlines = [];
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    idxSandbox.performance.now = () => 0;
    idxSandbox.setTimeout = (fn, ms) => {
        if (ms !== 90) return setTimeout(fn, ms);
        deadlines.push(ms);
        queueMicrotask(fn);
        return null;
    };
    graph.embedder = { ...embedder, embedText: () => pending };
    idxSandbox.getSettings().vectorTimeoutMs = 90;
    try {
        await idxSandbox.epistemicGraphInterceptor(chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
        assert.deepEqual(deadlines, [90], '两名角色只等待同一个 90ms 查询截止时间');
    } finally {
        release(null);
        idxSandbox.setTimeout = setTimeout;
    }
    const timeoutLogs = wandActions.getLogs().entries.filter(e => e.kind === 'recall');
    const latestLog = timeoutLogs[0];
    assert.equal(latestLog.usedVector, false, '超过 vectorTimeoutMs 后应降级为本地检索');
    assert.match(String(latestLog.stats?.diagnostics), />0\.09 秒/);
    const noteMatches = String(latestLog.stats?.diagnostics || '').match(/向量未及时返回（>[\d.]+ 秒），使用本地检索/g) || [];
    assert.equal(noteMatches.length, 1, '群像多角色共享超时时，降级提示仅记录 1 次且显示实际超时上限');
});

test('2. visibleFullFloors 豁免核心/私密/线索/失真/伏笔，且群像模式保留近楼 1-Hop 桥接远期记忆', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('苏晴');

    // #0 楼（窗外隐藏楼）
    await graph.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['苏晴'] },
        facts: [
            makeFact('f0_home', '苏晴来到萧既白家客厅为他庆生。', 0, { entities: ['客厅', '生日'] }),
            makeFact('f0_debt', '苏晴藏在账本里的债务契约编号是 D-409。', 0, { entities: ['债务契约', 'D-409'], keywords: ['债务契约'] })
        ],
        epistemicGrants: [
            { npcId: '苏晴', factId: 'f0_home', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: '苏晴', factId: 'f0_debt', sourceType: 'ACTOR', learnedAtMsg: 0 }
        ]
    }, { skipEmbedding: true });

    // #2 楼 & #4 楼（位于 visibleFullFloors 内）
    await graph.ingestEvent({
        event: { id: 'e2', messageId: 2, participants: ['苏晴'] },
        facts: [
            makeFact('f2_plain', '苏晴提到必须核对债务契约才能确认还款期限。', 2, { entities: ['债务契约', '还款期限'], keywords: ['债务契约', '还款期限'] }),
            makeFact('f2_core', '苏晴把父亲住院单折成方块贴身收在衬衫口袋里。', 2, { isCore: true, entities: ['住院单'] }),
            makeFact('f2_secret', '苏晴暗中决定今晚绝不主动提起父母欠债的真实金额。', 2, { isSecret: true, entities: ['父母欠债'] })
        ],
        epistemicGrants: [
            { npcId: '苏晴', factId: 'f2_plain', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: '苏晴', factId: 'f2_core', sourceType: 'ACTOR', learnedAtMsg: 2 },
            { npcId: '苏晴', factId: 'f2_secret', sourceType: 'ACTOR', learnedAtMsg: 2 }
        ]
    }, { skipEmbedding: true });

    await graph.ingestEvent({
        event: { id: 'e4', messageId: 4, participants: ['苏晴'] },
        facts: [
            makeFact('f4_subtle', '苏晴注意到茶几抽屉露出一角黑色封条。', 4, { subtle: true, entities: ['抽屉', '封条'] }),
            makeFact('f4_thread', '苏晴答应明晚之前把签好字的补充协议送回来。', 4, { narrative: { key: 'supplement', status: 'open', importance: 3 }, entities: ['补充协议'] }),
            makeFact('f4_rumor', '原事实：萧既白昨晚联系了律师。', 4, { entities: ['律师'] })
        ],
        epistemicGrants: [
            { npcId: '苏晴', factId: 'f4_subtle', sourceType: 'ACTOR', learnedAtMsg: 4 },
            { npcId: '苏晴', factId: 'f4_thread', sourceType: 'ACTOR', learnedAtMsg: 4 },
            { npcId: '苏晴', factId: 'f4_rumor', sourceType: 'HEARSAY', sourceNpc: '邻居', learnedAtMsg: 4, distortedContent: '苏晴听邻居说萧既白打算明天搬去城南。' }
        ]
    }, { skipEmbedding: true });

    const visibleFullFloors = new Set([1, 2, 3, 4, 5]);
    const res = await graph.retrieveContextForNpc({
        npcId: '苏晴',
        queryText: '我们核对一下还款期限吧。',
        currentMsgId: 5,
        topK: 8,
        visibleFullFloors,
        fallbackToVisible: true
    });
    const ids = new Set([...res.coreFacts, ...res.activeFacts].map(f => f.factId));
    assert.ok(ids.has('f2_core'), '近楼 ⭐ 核心记忆绝不可被 visibleFullFloors 过滤掉');
    assert.ok(ids.has('f2_secret'), '近楼私密事实 isSecret 必须豁免保留');
    assert.ok(ids.has('f4_subtle'), '近楼细微线索 subtle 必须豁免保留');
    assert.ok(ids.has('f4_thread'), '近楼未完结伏笔 narrative=open 必须豁免保留');
    assert.ok(ids.has('f4_rumor'), '近楼失真/传闻认知必须豁免保留');
    assert.ok(!ids.has('f2_plain'), '近楼普通公开亲历不占主召回槽位');
    assert.ok(ids.has('f0_debt'), '近楼普通事实仍应作为 1-Hop 桥接种子拉出 #0 楼关联的债务契约 D-409');

    // 群像模式下，来自近楼 1-Hop 桥接的远期事实 f0_debt 绝不可被 filterNpcActiveFacts 误杀
    const scenePrompt = await graph.buildSceneEpistemicPrompt(['苏晴'], 5, '我们核对一下还款期限吧。', {
        topK: 8,
        visibleFullFloors,
        fallbackToVisible: true
    });
    assert.ok(scenePrompt.includes('D-409'), '群像模式下近楼 1-Hop 桥接拉出的远期事实必须保留在最终提示词中');
    assert.ok(scenePrompt.includes('住院单') && scenePrompt.includes('父母欠债'), '群像模式下近楼核心记忆与秘密必须保留');
});

test('3. 无向量降级时群像过滤不再把单人/焦点角色裁成 1~2 条，且伴随角色仍过滤无关噪声', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('苏晴');
    graph.registerNpc('林雪');

    // 复现用户场景：苏晴有 8 条开局/前期记忆，无向量时只有 2 条与查询字面重合
    const suFacts = [
        makeFact('f1', '苏晴曾是向阳中学高三英语老师，因替父母还债签下私人契约。', 0, { entities: ['向阳中学', '父母还债'], isSecret: true }),
        makeFact('f2', '苏晴在门口换上客用拖鞋进入客厅，坐在萧既白常坐位置对面。', 0, { entities: ['拖鞋', '客厅'] }),
        makeFact('f3', '黑色丝绒盒子里装着刻有铭牌的皮革项圈。', 0, { entities: ['丝绒盒', '项圈'] }),
        makeFact('f4', '苏晴表面保持着姐姐般的戏谑与从容，内心却对新身份感到羞耻惶恐。', 0, { entities: ['新身份'], isSecret: true }),
        makeFact('f5', '苏晴答应今晚留下来陪萧既白吃完生日蛋糕再收拾行李。', 0, { entities: ['生日蛋糕'], narrative: { key: 'stay_tonight', status: 'open', importance: 2 } }),
        makeFact('f6', '苏晴把一束白桔梗放在餐桌玻璃瓶里。', 0, { entities: ['白桔梗', '餐桌'] }),
        makeFact('f7', '苏晴手机里还存着医院催缴单的截图。', 0, { entities: ['催缴单'], isSecret: true }),
        makeFact('f8', '苏晴记得萧既白不爱吃太甜的奶油。', 0, { entities: ['奶油'] })
    ];
    await graph.ingestEvent({
        event: { id: 'e_su', messageId: 0, participants: ['苏晴'] },
        facts: suFacts,
        epistemicGrants: suFacts.map(f => ({ npcId: '苏晴', factId: f.id, sourceType: 'ACTOR', learnedAtMsg: 0 }))
    }, { skipEmbedding: true });

    await graph.ingestEvent({
        event: { id: 'e_lin_rel', messageId: 0, participants: ['林雪'] },
        facts: [
            makeFact('f_lin_rel', '林雪听说苏晴在客厅送了萧既白一份装在丝绒盒里的礼物。', 0, { entities: ['苏晴', '客厅', '丝绒盒'] })
        ],
        epistemicGrants: [
            { npcId: '林雪', factId: 'f_lin_rel', sourceType: 'HEARSAY', sourceNpc: '管家', learnedAtMsg: 0 }
        ]
    }, { skipEmbedding: true });
    await graph.ingestEvent({
        event: { id: 'e_lin_noise_1', messageId: 1, participants: ['林雪'] },
        facts: [
            makeFact('f_lin_noise_1', '林雪上周在海边买了三张明信片。', 1, { entities: ['海边', '明信片'] })
        ],
        epistemicGrants: [
            { npcId: '林雪', factId: 'f_lin_noise_1', sourceType: 'ACTOR', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });
    await graph.ingestEvent({
        event: { id: 'e_lin_noise_2', messageId: 2, participants: ['林雪'] },
        facts: [
            makeFact('f_lin_noise_2', '林雪给阳台多肉换了陶土花盆。', 2, { entities: ['阳台', '花盆'] })
        ],
        epistemicGrants: [
            { npcId: '林雪', factId: 'f_lin_noise_2', sourceType: 'ACTOR', learnedAtMsg: 2 }
        ]
    }, { skipEmbedding: true });

    // 单人场景模式（苏晴）：仅 f2/f3 与「客厅」「项圈」字面重合，无向量时也不应被砍到只剩 2 条
    const detailsSolo = [];
    const promptSolo = await graph.buildSceneEpistemicPrompt(['苏晴'], 6, '客厅里安静下来，他伸手拿起那个项圈。', {
        topK: 8,
        outRecallDetails: detailsSolo
    });
    assert.ok(detailsSolo[0].activeFacts.length >= 4, `无向量单人场景不应只剩 2 条，应平滑保底 >=4 条（实际 ${detailsSolo[0].activeFacts.length}）`);
    assert.ok(promptSolo.includes('项圈') && promptSolo.includes('客厅'), '直接命中的记忆必须排在前列并被注入');

    // 双人同场（焦点苏晴 + 伴随林雪）：苏晴保底 >=3 条，林雪保留客厅/丝绒盒相关记忆但滤除海边明信片与多肉噪声
    const detailsDuo = [];
    const promptDuo = await graph.buildSceneEpistemicPrompt(['苏晴', '林雪'], 6, '我看着苏晴，问她客厅里丝绒盒的事。', {
        topK: 8,
        presentNpcs: ['苏晴', '林雪'],
        focusNpcs: ['苏晴'],
        outRecallDetails: detailsDuo
    });
    const suDetail = detailsDuo.find(d => d.npcId === '苏晴');
    assert.ok(suDetail.activeFacts.length >= 3, `无向量多角色焦点人物应保留 >=3 条（实际 ${suDetail.activeFacts.length}）`);
    assert.ok(promptDuo.includes('丝绒盒里的礼物'), '伴随角色林雪的相关线索应保留');
    assert.ok(!promptDuo.includes('明信片') && !promptDuo.includes('多肉'), '伴随角色林雪的无关噪声必须继续过滤');
});

test('4. 长篇前文+短输入场景：本轮词权高于前文景物、vectorQueryText 自动聚焦且 focusText 不再 25 倍清空上文', async () => {
    const graph = new LongTermEpistemicGraph(null);
    graph.registerNpc('苏晴');

    await graph.ingestEvent({
        event: { id: 'e_env', messageId: 0, participants: ['苏晴'] },
        facts: [
            makeFact('f_scenery', '窗外梧桐树影晃动，书架上排满英文词典和蓝色笔记本。', 0, { entities: ['梧桐', '词典', '笔记本'] }),
            makeFact('f_collar', '苏晴把刻着编号的皮革项圈仔细扣回丝绒盒内。', 0, { entities: ['皮革项圈', '丝绒盒'], keywords: ['项圈', '丝绒盒'] }),
            makeFact('f_context', '苏晴提到昨晚诊所医生叮嘱不能停药。', 0, { entities: ['诊所', '医生'], keywords: ['诊所', '停药'] })
        ],
        epistemicGrants: [
            { npcId: '苏晴', factId: 'f_scenery', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: '苏晴', factId: 'f_collar', sourceType: 'ACTOR', learnedAtMsg: 0 },
            { npcId: '苏晴', factId: 'f_context', sourceType: 'ACTOR', learnedAtMsg: 0 }
        ]
    }, { skipEmbedding: true });

    const longSceneryPrefix = '窗外梧桐树影在暮色里轻轻晃动，书架上排满英文词典和蓝色笔记本，暖黄灯光沿着地板一路铺开。'.repeat(10);
    const handoffTail = '她微垂着眼睫站在茶几旁，指尖轻轻搭在桌面边缘等待你的动作。';
    const playerTurn = '我伸手拿起那条皮革项圈仔细端详。';
    const fullQuery = `${longSceneryPrefix}${handoffTail}\n${playerTurn}`;

    // 验证 buildRecallQuerySignals：1) vectorQueryText 截去冗长前文顶部景物，仅留衔接尾段 + 玩家完整本轮输入；2) 本轮词权 > 前文景物词权
    const visible = new Map();
    const byTerm = new Map();
    for (const [id, fact] of graph.facts) {
        const terms = new Set(fact.entities.concat(fact.keywords || []).map(x => x.toLowerCase()));
        visible.set(id, { fact, edge: graph.knowledgeEdges.get('苏晴').get(id), text: fact.content, terms, entities: fact.entities });
        for (const t of terms) {
            if (!byTerm.has(t)) byTerm.set(t, []);
            byTerm.get(t).push(id);
        }
    }
    const baseQueryTerms = new Set(['梧桐', '词典', '笔记本', '皮革项圈', '项圈']);
    const signals = buildRecallQuerySignals({
        graph,
        resolvedNpc: '苏晴',
        queryText: fullQuery,
        baseQueryTerms,
        currentMsgId: 6,
        visible,
        byTerm,
        queryContext: { turnText: playerTurn }
    });
    assert.ok(signals.weightedTerms.get('皮革项圈') > signals.weightedTerms.get('梧桐'), '本轮玩家输入词权应高于上一楼长篇环境描写词');
    assert.ok(signals.vectorQueryText.includes(playerTurn), 'vectorQueryText 必须完整保留本轮玩家输入');
    assert.ok(signals.vectorQueryText.includes('等待你的动作'), 'vectorQueryText 应保留上一楼衔接尾段');
    assert.ok(signals.vectorQueryText.length < 400, `vectorQueryText 不应塞入上千字前文景物（实际 ${signals.vectorQueryText.length} 字）`);

    // 端到端检索：f_collar 必须排在被 10 次重复景物词覆盖的 f_scenery 之前
    const res = await graph.retrieveContextForNpc({
        npcId: '苏晴',
        queryText: fullQuery,
        currentMsgId: 6,
        topK: 3,
        queryContext: { turnText: playerTurn }
    });
    assert.equal(res.activeFacts[0].factId, 'f_collar', '本轮动作「皮革项圈」应排在长篇前文景物描写记忆之前');

    // focusText 降权温和化：疑问句聚焦时，前文语境词保留 0.22（不再压成 0.04 导致彻底失忆）
    const qSignals = buildRecallQuerySignals({
        graph,
        resolvedNpc: '苏晴',
        queryText: '诊所医生叮嘱不能停药。\n项圈还在吗？',
        baseQueryTerms: new Set(['诊所', '医生', '停药', '项圈']),
        currentMsgId: 6,
        visible,
        byTerm,
        queryContext: { turnText: '项圈还在吗？' }
    });
    assert.ok(qSignals.focusText, '明确疑问词命中应触发 focusText');
    assert.ok(qSignals.weightedTerms.get('项圈') > 1.0, '焦点问句词应获得加权');
    assert.ok(qSignals.weightedTerms.get('诊所') >= 0.2, `前文语境词权应温和保留 >=0.2（实际 ${qSignals.weightedTerms.get('诊所')}）`);
});

test('5. trackedNpcs:[] 空模板不再静默吞掉新角色授权，仍严格拦截路人与显式白名单外角色', async () => {
    const msgs = buildSilentTurnExtractionMessages({ floor: 0, assistantText: '武玄霜推开殿门。' });
    assert.match(msgs[0].content, /trackedNpcs/, '静默建图规则必须明确说明 trackedNpcs 用途');
    assert.doesNotMatch(msgs[0].content, /"trackedNpcs":\[\]/, '模板不得用空数组误导模型屏蔽新角色');

    const g = new LongTermEpistemicGraph(null);
    await g.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['武玄霜', '围观群众'], trackedNpcs: [] },
        facts: [makeFact('f_debut', '武玄霜在宗门大殿收下了玄霜剑。', 0, { entities: ['武玄霜', '玄霜剑'] })],
        epistemicGrants: [{ npcId: '武玄霜', factId: 'f_debut', sourceType: 'ACTOR', learnedAtMsg: 0 }]
    }, { skipEmbedding: true });
    assert.ok(g.npcs.has('武玄霜'), '有明确授权的新具名角色应自动登记，不再因 trackedNpcs:[] 被吞');
    assert.ok(g.knowledgeAt('武玄霜', 'f_debut'), '武玄霜必须拿到 ACTOR 知情边');
    assert.equal(g.listNarratorCandidates().length, 0, '已获角色知情边的事实不应落入无归属/旁白列表');
    assert.ok(!g.npcs.has('围观群众'), '未获授权的围观群众仍不得污染角色列表');

    // 显式非空 trackedNpcs 仍严格排除白名单外路人
    const g2 = new LongTermEpistemicGraph(null);
    await g2.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: ['甲', '路人'], trackedNpcs: ['甲'] },
        facts: [makeFact('f1', '甲在街口与路人擦肩而过。', 1)],
        epistemicGrants: [
            { npcId: '甲', factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 },
            { npcId: '路人', factId: 'f1', sourceType: 'WITNESS', learnedAtMsg: 1 }
        ]
    }, { skipEmbedding: true });
    assert.ok(g2.knowledgeAt('甲', 'f1'));
    assert.ok(!g2.npcs.has('路人'), '显式非空 trackedNpcs 白名单仍过滤路人');
});

test('6. 中文同段代词引文（她/他）支持安全主语回溯，绝不跨人误归属或放过否定/离场', async () => {
    const proseSolo = '苏晴换上客用拖鞋走进客厅。她红着脸打开黑色丝绒盒子，里面是一个皮革项圈。';
    const verifySolo = npcGrantVerifier(proseSolo, null, ['苏晴']);
    assert.equal(verifySolo({
        npcId: '苏晴',
        sourceType: 'ACTOR',
        quote: '她红着脸打开黑色丝绒盒子，里面是一个皮革项圈。'
    }, { content: '黑色丝绒盒子里是一个皮革项圈。' }), '', '同段前句明确指向苏晴时，代词引文应通过核验');

    // 多人同段出现另一角色名时，不得把林雪的「她」错归给苏晴
    const proseDuo = '苏晴坐在沙发上。林雪站起身，她悄悄把铜钥匙塞进口袋。';
    const verifyDuo = npcGrantVerifier(proseDuo, null, ['苏晴', '林雪']);
    assert.notEqual(verifyDuo({
        npcId: '苏晴',
        sourceType: 'ACTOR',
        quote: '她悄悄把铜钥匙塞进口袋。'
    }, { content: '铜钥匙被塞进口袋。', isSecret: true }), '', '中间出现其他角色时绝不可跨人归属');
    assert.equal(verifyDuo({
        npcId: '林雪',
        sourceType: 'ACTOR',
        quote: '她悄悄把铜钥匙塞进口袋。'
    }, { content: '林雪把铜钥匙塞进口袋。', isSecret: true }), '', '紧邻主语林雪应正确归属');

    // 代词 + 离场/否定必须继续严格拦截
    const proseAbsent = '苏晴早就离开了客厅。她根本没看见抽屉里的信封。';
    const verifyAbsent = npcGrantVerifier(proseAbsent, null, ['苏晴']);
    assert.notEqual(verifyAbsent({
        npcId: '苏晴',
        sourceType: 'WITNESS',
        quote: '她根本没看见抽屉里的信封。'
    }, { content: '抽屉里有信封。', isSecret: true }), '', '代词否定/离场必须继续拦截');

    // 回填 decodeBatch 同样支持同段代词引文（不再因 quoteMatches(quote, npcId) 误杀）
    const batch = [{ key: 'bf-pron', text: proseSolo, refs: [[0, 'st0']], stamp: 'st0' }];
    const [decoded] = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            storyTime: '第1天·晚',
            participants: ['苏晴'],
            trackedNpcs: ['苏晴'],
            facts: [{ id: 'a', content: '黑色丝绒盒子里装着皮革项圈。', quote: '她红着脸打开黑色丝绒盒子，里面是一个皮革项圈。' }],
            grants: [{ npcId: '苏晴', factId: 'a', sourceType: 'ACTOR', quote: '她红着脸打开黑色丝绒盒子，里面是一个皮革项圈。' }]
        }]
    }), batch);
    assert.equal(decoded.epistemicGrants.length, 1, '回填单楼使用同段代词引文时应保留苏晴的 ACTOR 授权');
    assert.equal(decoded.skippedCount, 0);
});

test('7. 主角在场且具名目击时正常写入统一知情边，不自动转为旁白', async () => {
    const prose = '萧既白亲眼看见抽屉里藏着一纸旧契约。';
    const chat = [
        { is_user: true, name: '萧既白', mes: '我拉开茶几抽屉。', force_avatar: 'xiao.png' },
        { is_user: false, name: '苏晴', mes: prose, swipe_id: 0 }
    ];
    const h = await bootHarness({ chatId: 'persona-route-chat', chat });
    const { ctx, graph, idxSandbox } = h;
    Object.assign(ctx, { name1: '萧既白', user_avatar: 'xiao.png' });
    const ok = await idxSandbox.applyDeltaPayloadToGraph({
        present: ['萧既白'],
        trackedNpcs: [],
        facts: [{ id: 'f_p', content: '抽屉里藏着一纸旧契约。', quote: prose }],
        grants: [{ npcId: '萧既白', factId: 'f_p', sourceType: 'WITNESS', quote: prose }]
    }, 1, graph, { rawChat: chat, stamp: floorStamp(chat[1]), sourceText: prose, silent: true });
    assert.ok(ok);
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.listNarratorCandidates().length, 0, '主角行动不自动转为旁白');
    const personaId = graph.activePersonaId;
    assert.equal(graph.knowledgeEdges.get(personaId)?.size, 1, '主角具名目击应正常记入统一知情边');
});

test('8. 向量接口 HTTP 错误输出安全诊断 + 面板无归属事实支持一键补授角色并自动清除旁白标记', async () => {
    const chat = [
        { is_user: false, name: '世界卡', mes: '苏晴坐在客厅。' },
        { is_user: true, name: '萧既白', mes: '聊聊今天的事。' }
    ];
    const h = await bootHarness({ chatId: 'vector-err-and-orphan-ui', chat });
    const { graph, idxSandbox, ctx, wandActions, panel } = h;
    ctx.name2 = '世界卡';
    ctx.characters = [{ name: '世界卡' }];
    Object.assign(idxSandbox.getSettings(), {
        enabled: true,
        speakerMode: 'scene',
        autoSeedProfileFromLore: false,
        autoHideCoveredFloors: false,
        vectorApi: { mode: 'openai-compatible', baseUrl: 'https://example.test/v1', model: 'emb-1' }
    });
    graph.registerNpc('苏晴');
    const errEmbedder = {
        enabled: true,
        spaceId: 'err-space-v1',
        revision: 1,
        dimension: 4,
        lastFailure: null,
        async embedText() {
            this.lastFailure = { at: Date.now(), status: 401, kind: 'http' };
            return null;
        },
        cosineSimilarity: () => 0
    };
    graph.embedder = errEmbedder;
    await graph.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: ['苏晴'] },
        facts: [
            makeFact('f_ok', '苏晴在客厅整理试卷。', 0, { embedding: new Float32Array([1, 0, 0, 0]), embeddingSpace: 'err-space-v1' }),
            makeFact('f_orphan', '茶几下压着一张未寄出的汇款单。', 0, { narratorBackground: true })
        ],
        epistemicGrants: [{ npcId: '苏晴', factId: 'f_ok', sourceType: 'ACTOR', learnedAtMsg: 0 }]
    }, { skipEmbedding: true });
    graph.messagePresence.set(0, new Set(['苏晴']));

    await idxSandbox.epistemicGraphInterceptor(chat.map(m => ({ ...m })), 8192, () => {}, 'normal');
    const log = wandActions.getLogs().entries.find(e => e.kind === 'recall');
    assert.match(String(log?.stats?.diagnostics || ''), /向量接口返回 HTTP 401，使用本地检索/, '非超时 HTTP 错误应输出明确安全诊断');

    // 验证手工补授角色后，事实立即归入苏晴记忆且自动清除 narratorBackground，不再停留在未归属列表
    assert.equal(graph.listNarratorCandidates().some(f => f.id === 'f_orphan'), true);
    const granted = await wandActions.grantManualKnowledge('苏晴', 'f_orphan', { sourceType: 'WITNESS' });
    assert.equal(granted, true);
    assert.equal(graph.facts.get('f_orphan').narratorBackground, false, '手工补授给角色后应自动撤销旁白背景标记');
    assert.ok(graph.knowledgeAt('苏晴', 'f_orphan'), '苏晴应立即获得该事实知情边');
    assert.equal(graph.listNarratorCandidates().some(f => f.id === 'f_orphan'), false, '补授后不应再出现在无归属/旁白列表');

    // 确认面板 HTML 包含补授控件逻辑（当存在未启用无归属事实时）
    await graph.ingestEvent({
        event: { id: 'e2', messageId: 0, participants: [] },
        facts: [makeFact('f_orphan2', '门外信箱里塞着一封匿名信。', 0)],
        epistemicGrants: []
    }, { skipEmbedding: true });
    h.uiSandbox.openMemoryCenter('memories');
    await new Promise(r => setTimeout(r, 0));
    assert.equal(panel.querySelector('[data-wb="narratorSection"]'),null);
    await panel.dispatch('click',panel.querySelector('[role="tab"][data-tab="matrix"]'));
    const detail=panel.querySelector('[data-state="matrixDetail"]');
    await panel.dispatch('click',panel.querySelector('[data-action="matrixFactInfo"][data-fact-id="f_orphan2"]'));
    assert.match(detail.textContent,/门外信箱/);
    await panel.dispatch('click',detail.querySelector('[data-action="openMatrixGrant"]'));
    const field=key=>detail.querySelector('[data-grant-field="'+key+'"]');
    field('npcId').value='苏晴';
    field('sourceType').value='WITNESS';
    await panel.dispatch('click',detail.querySelector('[data-action="matrixGrant"]'));
    await new Promise(r => setTimeout(r, 20));
    assert.ok(graph.knowledgeAt('苏晴', 'f_orphan2'), '点击「补授角色」应把未归属事实写入目标角色知情边');
    assert.equal(graph.listNarratorCandidates().some(f => f.id === 'f_orphan2'), false, '点击补授后该事实应移出未归属列表');
});
