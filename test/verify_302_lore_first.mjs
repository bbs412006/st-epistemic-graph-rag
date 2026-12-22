import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { floorStamp } from '../floor_source.js';
import * as lore from '../lore_profile_sync.js';
import * as npcRepair from '../npc_repair.js';

const tick = () => new Promise(r => setTimeout(r, 15));
const userRow = (mes = '继续。', name = '林舟') => ({ is_user: true, name, mes, swipe_id: 0 });
const aiRow = (mes, swipe = 0, name = '雾港故事') => ({ is_user: false, name, mes, swipe_id: swipe });

async function bootLoreHarness({
    chatId = 'lore-first',
    chat = [userRow()],
    mode = 'hybrid',
    seed = true,
    book = [],
    world = '',
    chatWorld = '',
    summaryBookName = '',
    selectedWorlds = [],
    worldBooks = {},
    analysisApi = { mode: 'tavern' },
    summaryApi = { mode: 'profile', profileId: 'graph' },
    respond = null
} = {}) {
    const h = await bootHarness({ chatId, chat, withBridge: false });
    const { ctx, idxSandbox: env, graph, handlers, wandActions: ui } = h;
    const readCountByBook = new Map();
    const readBooks = [];
    Object.assign(ctx, {
        name1: '林舟',
        name2: '雾港故事',
        characterId: 0,
        characters: [{
            name: '雾港故事',
            data: {
                ...(world ? { extensions: { world } } : {}),
                character_book: { entries: book }
            }
        }],
        chatMetadata: {
            ...(ctx.chatMetadata || {}),
            ...(chatWorld ? { world_info: chatWorld } : {}),
            ...(summaryBookName ? { world_info: summaryBookName, ta_big_summary_v1: { book: summaryBookName } } : {})
        },
        world_info: { selected_world_info: selectedWorlds },
        async loadWorldInfo(bookName) {
            readCountByBook.set(bookName, (readCountByBook.get(bookName) || 0) + 1);
            readBooks.push(bookName);
            return Object.prototype.hasOwnProperty.call(worldBooks, bookName) ? worldBooks[bookName] : null;
        },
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
            if (calls.length > 10) throw Error('重复请求');
            const out = await handler?.(calls.length, req, cfg);
            return typeof out === 'string' ? out : JSON.stringify(out ?? { noNewFacts: true, facts: [], grants: [] });
        }
    });
    const drain = async () => {
        for (let i = 0; i < 24; i++) {
            const chain = vm.runInNewContext('jobState.silentExtractChain', env);
            await chain;
            await tick();
            const busy = vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', env);
            if (!busy && chain === vm.runInNewContext('jobState.silentExtractChain', env)) return;
        }
        assert.fail('后台队列未收敛');
    };
    const receive = async (text, delta = null) => {
        if (!ctx.chat.at(-1)?.is_user) ctx.chat.push(userRow());
        const mes = '<ta_zh>' + text + '</ta_zh>' + (delta ? '<ta_graph_delta>' + JSON.stringify(delta) + '</ta_graph_delta>' : '');
        const idx = ctx.chat.push(aiRow(mes)) - 1;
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
        receive,
        setHandler(fn) { handler = fn; },
        readCount(name) { return readCountByBook.get(name) || 0; },
        readBooks
    };
}

test('实时内联新建角色优先拉取世界书基础档案与专长，首秀专长授权直接通过并允许剧情叠加与回滚', async () => {
    const npc = '沈星';
    const h = await bootLoreHarness({
        mode: 'inline',
        book: [{
            keys: [npc],
            comment: npc,
            content: [
                npc,
                '身份：原港务局法医',
                '职业：旧港区医官',
                '所属势力：北港医疗协会',
                '外貌：黑色短发，戴银框眼镜',
                '性格：冷静克制',
                '别名：小星、沈大夫',
                '专长：微表情洞察',
                '【阶段二】',
                '职业：幕后主使',
                '专长：读心'
            ].join('\n')
        }]
    });

    const line1 = '沈星在北港医院担任急诊科主任。沈星左臂受伤。沈星察觉对方在撒谎。';
    const f1 = await h.receive(line1, {
        present: [npc],
        facts: [
            { id: 'f_role', content: '沈星在北港医院担任急诊科主任。', quote: '沈星在北港医院担任急诊科主任。' },
            { id: 'f_inj', content: '沈星左臂受伤。', quote: '沈星左臂受伤。' },
            { id: 'f_lie', content: '沈星察觉对方在撒谎。', quote: '沈星察觉对方在撒谎。', requiresAbilities: ['微表情洞察'] }
        ],
        grants: [
            { npcId: npc, factId: 'f_role', sourceType: 'ACTOR', quote: '沈星在北港医院担任急诊科主任。' },
            { npcId: npc, factId: 'f_inj', sourceType: 'ACTOR', quote: '沈星左臂受伤。' },
            { npcId: npc, factId: 'f_lie', sourceType: 'ACTOR', quote: '沈星察觉对方在撒谎。' }
        ]
    });

    const p1 = h.graph.getNpcProfile(npc);
    // 顺序校验：第一条修订必须是世界书基线，随后才是同楼剧情叠加
    const revs = h.graph.npcs.get(npc).profile.revisions;
    assert.equal(revs[0].source, 'lorebook');
    assert.equal(revs[0].next.role, '旧港区医官');
    assert.ok(revs.slice(1).some(r => r.source === 'story' && /急诊科主任/.test(r.next.role || '')));
    // 世界书基础信息先就位，且不泄露未解锁阶段二
    assert.equal(p1.identity, '原港务局法医');
    assert.equal(p1.affiliation, '北港医疗协会');
    assert.equal(p1.appearance, '黑色短发，戴银框眼镜');
    assert.equal(p1.publicTraits, '冷静克制');
    assert.deepEqual(h.graph.npcs.get(npc).aliases.sort(), ['小星', '沈大夫']);
    assert.deepEqual(h.graph.npcs.get(npc).abilities, ['微表情洞察']);
    // 第 1 楼剧情更新叠加在世界书基线之上
    assert.match(p1.role, /急诊科主任/);
    assert.equal(p1.health, '左臂受伤');
    // 因为世界书在 grants 校验前已写入专长，首秀楼专长授权直接成功、无拒授告警
    const ev1 = [...h.graph.events.values()].find(e => e.messageId === f1);
    assert.ok(!ev1.refusedGrantCount);
    assert.ok(!ev1.rejectedPairs?.length);
    const lieFact = [...h.graph.facts.values()].find(f => f.content.includes('撒谎'));
    assert.equal(h.graph.knowledgeAt(npc, lieFact.id)?.sourceType, 'ACTOR');

    // 第 2 楼继续随游玩更新，删楼后精确回滚到第 1 楼状态
    const f2 = await h.receive('沈星左臂已经痊愈。', {
        present: [npc],
        facts: [{ id: 'f_heal', content: '沈星左臂已经痊愈。', quote: '沈星左臂已经痊愈。' }],
        grants: [{ npcId: npc, factId: 'f_heal', sourceType: 'ACTOR', quote: '沈星左臂已经痊愈。' }]
    });
    assert.equal(h.graph.getNpcProfile(npc).health, '左臂已痊愈');
    assert.equal(h.graph.getNpcProfile(npc).affiliation, '北港医疗协会');

    h.ctx.chat.splice(f2);
    await h.handlers.get('message_deleted')(f2);
    assert.equal(h.graph.getNpcProfile(npc).health, '左臂受伤');
    assert.equal(h.graph.getNpcProfile(npc).identity, '原港务局法医');
    assert.equal(h.calls.length, 0);
});

test('后台静默建图先于入库拉取世界书，支持副 API 散文解析与全局激活世界书群像条目', async () => {
    const a = '陆离', b = '唐宁';
    const order = [];
    const h = await bootLoreHarness({
        mode: 'background',
        analysisApi: { mode: 'profile', profileId: 'analysis' },
        book: [{
            keys: [a],
            comment: a,
            content: '陆离常年在东岸灯塔值守，是灯塔守护会派驻的守塔人，生着一头灰白长发。'
        }],
        selectedWorlds: ['群像全局书'],
        worldBooks: {
            '群像全局书': {
                entries: {
                    10: {
                        key: ['人物表'],
                        comment: '雾港群像',
                        content: '姓名：唐宁\n身份：信使\n职业：码头邮差\n所属势力：北港邮局\n外貌：褐色短发\n别名：小唐'
                    }
                }
            }
        },
        respond(_n, req) {
            if (req.prompt.includes('目标角色：' + a)) {
                order.push('lore_llm:' + a);
                // 此时角色尚未提交入图，证明世界书预拉取发生在建图提交之前
                assert.ok(!h.graph.npcs.has(a));
                return {
                    identity: '派驻守塔人',
                    role: '守塔人',
                    affiliation: '灯塔守护会',
                    appearance: '灰白长发',
                    publicTraits: '寡言守时',
                    aliases: ['老陆']
                };
            }
            if (req.prompt.includes('目标角色：' + b)) {
                order.push('lore_llm:' + b);
                assert.ok(!h.graph.npcs.has(b));
                return {
                    identity: '信使',
                    role: '码头邮差',
                    affiliation: '北港邮局',
                    appearance: '褐色短发',
                    aliases: ['小唐']
                };
            }
            order.push('turn_extract');
            return {
                present: [a],
                trackedNpcs: [a, b],
                facts: [{ id: 'f1', content: '陆离点亮了灯塔信号灯。', quote: '陆离点亮了灯塔信号灯。' }],
                grants: [{ npcId: a, factId: 'f1', sourceType: 'ACTOR', quote: '陆离点亮了灯塔信号灯。' }]
            };
        }
    });

    await h.receive('陆离点亮了灯塔信号灯，提起还在码头的唐宁。');

    assert.deepEqual(order, ['turn_extract', 'lore_llm:' + a, 'lore_llm:' + b]);
    const pa = h.graph.getNpcProfile(a);
    assert.equal(pa.identity, '派驻守塔人');
    assert.equal(pa.role, '守塔人');
    assert.equal(pa.affiliation, '灯塔守护会');
    assert.equal(pa.appearance, '灰白长发');
    assert.deepEqual(h.graph.npcs.get(a).aliases, ['老陆']);
    // 仅出现在 trackedNpcs 中的新角色唐宁，也从全局激活世界书的群像条目同步拉取了基础档案
    const pb = h.graph.getNpcProfile(b);
    assert.equal(pb.identity, '信使');
    assert.equal(pb.role, '码头邮差');
    assert.equal(pb.affiliation, '北港邮局');
    assert.equal(pb.appearance, '褐色短发');
    assert.deepEqual(h.graph.npcs.get(b).aliases, ['小唐']);
});

test('智能回填新建角色优先拉取世界书（含聊天绑定书与附带书），整轮人物书仅读一次且允许剧情更新', async () => {
    const npc = '沈星', bookNpc = '顾寒';
    const line = '沈星在北港医院担任急诊科主任。沈星察觉对方在撒谎。他顺口提起顾寒。';
    const h = await bootLoreHarness({
        chat: [userRow(), aiRow('<ta_zh>' + line + '</ta_zh>')],
        world: '人物附带书',
        chatWorld: '聊天设定书',
        worldBooks: {
            '人物附带书': {
                entries: {
                    1: {
                        key: [npc],
                        comment: npc,
                        content: '沈星\n身份：原法医\n职业：旧医官\n所属势力：北港医疗协会\n外貌：黑色短发\n别名：小星\n专长：微表情洞察'
                    }
                }
            },
            '聊天设定书': {
                entries: {
                    2: {
                        key: [bookNpc],
                        comment: bookNpc,
                        content: '顾寒\n身份：前任检察官\n所属势力：东港商会\n外貌：深灰大衣\n专长：速记'
                    }
                }
            }
        },
        respond(_n, req) {
            assert.ok(!req.systemPrompt.includes('HARO_PROFILE_REVIEW'));
            return {
                items: [{
                    source: 0,
                    participants: [npc],
                    trackedNpcs: [npc, bookNpc],
                    facts: [
                        { id: 'bf1', content: '沈星在北港医院担任急诊科主任。', quote: '沈星在北港医院担任急诊科主任。' },
                        { id: 'bf2', content: '沈星察觉对方在撒谎。', quote: '沈星察觉对方在撒谎。', requiresAbilities: ['微表情洞察'] }
                    ],
                    grants: [
                        { npcId: npc, factId: 'bf1', sourceType: 'ACTOR', quote: '沈星在北港医院担任急诊科主任。' },
                        { npcId: npc, factId: 'bf2', sourceType: 'ACTOR', quote: '沈星察觉对方在撒谎。' }
                    ]
                }]
            };
        }
    });

    await h.ui.start('gap');
    // 人物附带书在整个回填（新建阶段 + 事后补档阶段）仅读取一次
    assert.equal(h.readCount('人物附带书'), 1);
    const p1 = h.graph.getNpcProfile(npc);
    const revs = h.graph.npcs.get(npc).profile.revisions;
    assert.equal(revs[0].source, 'lorebook');
    assert.equal(revs[0].next.role, '旧医官');
    assert.equal(p1.identity, '原法医');
    assert.match(p1.role, /急诊科主任/); // 剧情更新覆盖世界书旧职业
    assert.equal(p1.affiliation, '北港医疗协会');
    assert.equal(p1.appearance, '黑色短发');
    assert.deepEqual(h.graph.npcs.get(npc).aliases, ['小星']);
    assert.deepEqual(h.graph.npcs.get(npc).abilities, ['微表情洞察']);
    const lieFact = [...h.graph.facts.values()].find(f => f.content.includes('撒谎'));
    assert.equal(h.graph.knowledgeAt(npc, lieFact.id)?.sourceType, 'ACTOR');

    // 未直接出现在本楼动作中、仅通过 trackedNpcs 新建的角色也已从聊天绑定世界书拿到基础资料
    const p2 = h.graph.getNpcProfile(bookNpc);
    assert.equal(p2.role, '前任检察官');
    assert.equal(p2.affiliation, '东港商会');
    assert.equal(p2.appearance, '深灰大衣');
    assert.deepEqual(h.graph.npcs.get(bookNpc).abilities, ['速记']);
});

test('大总结书回填（book 模式）新建角色直接从世界书拉取基础资料且不发 HARO_PROFILE_REVIEW 请求', async () => {
    const npc = '顾寒';
    const archivedRow = {
        ...aiRow('<ta_zh>第一楼已归档正文。</ta_zh>'),
        is_hidden: true,
        extra: { ta_big_summary_v1: { batch: 1, floor: 1 } }
    };
    const stamp = floorStamp(archivedRow);
    const summaryText = '顾寒与林舟在码头会面并交换了地图。';
    const h = await bootLoreHarness({
        chat: [userRow(), archivedRow],
        world: '人物设定书',
        summaryBookName: '雾港大总结',
        worldBooks: {
            '雾港大总结': {
                entries: {
                    1: {
                        uid: 1,
                        comment: '大总结1',
                        content: summaryText,
                        extra: { ta_big_summary_v1: { batch: 1, index: 0, source: [[1, stamp]] } }
                    }
                }
            },
            '人物设定书': {
                entries: {
                    2: {
                        key: [npc],
                        comment: npc,
                        content: '顾寒\n身份：港务顾问\n职业：航海图绘制师\n所属势力：北港航运社\n外貌：佩戴铜质怀表\n专长：航海测绘'
                    }
                }
            }
        },
        respond(_n, req) {
            assert.ok(!req.systemPrompt.includes('HARO_PROFILE_REVIEW'));
            return {
                items: [{
                    source: 0,
                    participants: [npc],
                    facts: [{ id: 'sum1', content: summaryText, quote: summaryText }],
                    grants: [{ npcId: npc, factId: 'sum1', sourceType: 'ACTOR', quote: summaryText }]
                }]
            };
        }
    });

    await h.ui.start('book');
    assert.equal(h.calls.length, 1);
    assert.equal(h.readCount('人物设定书'), 1);
    const p = h.graph.getNpcProfile(npc);
    assert.equal(p.identity, '港务顾问');
    assert.equal(p.role, '航海图绘制师');
    assert.equal(p.affiliation, '北港航运社');
    assert.equal(p.appearance, '佩戴铜质怀表');
    assert.deepEqual(h.graph.npcs.get(npc).abilities, ['航海测绘']);
});

test('记忆栏手动新增与删除后重新添加角色时立即从世界书拉取基础资料，关闭开关时尊重设置', async () => {
    const npc = '沈星';
    const h = await bootLoreHarness({
        book: [{
            keys: [npc],
            comment: npc,
            content: '沈星\n身份：法医\n职业：北港医生\n所属势力：北港医院\n外貌：黑色短发\n性格：沉稳细致\n别名：小星\n专长：急救'
        }]
    });

    await h.ui.addNpc(npc);
    const p1 = h.graph.getNpcProfile(npc);
    assert.equal(p1.identity, '法医');
    assert.equal(p1.role, '北港医生');
    assert.equal(p1.affiliation, '北港医院');
    assert.equal(p1.appearance, '黑色短发');
    assert.equal(p1.publicTraits, '沉稳细致');
    assert.deepEqual(h.graph.npcs.get(npc).aliases, ['小星']);
    assert.deepEqual(h.graph.npcs.get(npc).abilities, ['急救']);

    // 删除后重新手动添加仍应立即拉取世界书基础信息
    await h.ui.deleteNpc(npc);
    assert.ok(!h.graph.npcs.has(npc));
    await h.ui.addNpc(npc);
    assert.equal(h.graph.getNpcProfile(npc).role, '北港医生');
    assert.deepEqual(h.graph.npcs.get(npc).abilities, ['急救']);

    // 关闭自动世界书建档时，手动新增仅登记角色不自动拉取
    await h.ui.deleteNpc(npc);
    h.env.getSettings().autoSeedProfileFromLore = false;
    await h.ui.addNpc(npc);
    assert.equal(h.graph.getNpcProfile(npc).role, '');
    assert.deepEqual(h.graph.npcs.get(npc).abilities || [], []);
});

test('单人物补缺对尚未从世界书建档的角色先拉取世界书基础信息（含别名），再基于别名与基线补充剧情', async () => {
    const npc = '沈星';
    const h = await bootLoreHarness({
        chat: [userRow(), aiRow('<ta_zh>小星在旧码头签收了铜钥匙。</ta_zh>')],
        book: [{
            keys: [npc],
            comment: npc,
            content: '沈星\n身份：原法医\n职业：北港医生\n外貌：黑色短发\n别名：小星\n专长：微表情洞察'
        }],
        respond() {
            return {
                items: [{
                    source: 0,
                    memories: [{ content: '小星在旧码头签收了铜钥匙。', quote: '小星在旧码头签收了铜钥匙。', sourceType: 'ACTOR' }]
                }]
            };
        }
    });
    // 模拟旧存档里已有但从未拉取世界书的角色
    h.graph.registerNpc(npc);
    assert.equal(h.graph.getNpcProfile(npc).role, '');
    assert.deepEqual(h.graph.npcs.get(npc).aliases, []);

    const res = await h.ui.repairNpc(npc, 'smart');
    // 世界书先补入「小星」别名，使 chooseNpcRepairSources 能命中仅写「小星」的第 1 楼正文
    assert.equal(res.sources, 1);
    assert.equal(res.added, 1);
    const p = h.graph.getNpcProfile(npc);
    assert.equal(p.identity, '原法医');
    assert.equal(p.role, '北港医生');
    assert.equal(p.appearance, '黑色短发');
    assert.deepEqual(h.graph.npcs.get(npc).aliases, ['小星']);
    assert.deepEqual(h.graph.npcs.get(npc).abilities, ['微表情洞察']);
});

test('collectCharacterLoreEntries 支持全局激活书与非总结聊天书，并严格排除大总结书与 ta_big_summary_v1 条目', async () => {
    const ctx = {
        characterId: null,
        characters: [],
        chatMetadata: { world_info: '聊天扩展书' },
        world_info: { selected_world_info: ['全局世界书', '大总结书'] },
        async loadWorldInfo(name) {
            if (name === '聊天扩展书') return {
                entries: {
                    1: { key: ['沈星'], comment: '沈星', content: '沈星\n身份：船医' },
                    2: { key: ['摘要'], comment: '大总结', content: '禁止混入', extra: { ta_big_summary_v1: { batch: 1 } } }
                }
            };
            if (name === '全局世界书') return {
                entries: {
                    3: { key: ['陆离'], comment: '陆离', content: '陆离\n身份：船长' }
                }
            };
            if (name === '大总结书') return {
                entries: {
                    4: { key: ['沈星'], comment: '沈星', content: '不应读取的大总结书' }
                }
            };
            return null;
        }
    };

    const entries = await lore.collectCharacterLoreEntries(ctx, { excludeBooks: ['大总结书'] });
    assert.equal(entries.length, 2);
    assert.ok(entries.some(e => e.content.includes('船医')));
    assert.ok(entries.some(e => e.content.includes('船长')));
    assert.ok(!entries.some(e => e.content.includes('禁止混入') || e.content.includes('不应读取')));
});

test('智能回填对无出场原句的散文设定角色（settingOnly）也能通过 HARO_PROFILE_REVIEW 补齐世界书档案', async () => {
    const npc = '顾寒';
    const h = await bootLoreHarness({
        chat: [userRow(), aiRow('<ta_zh>林舟在码头远远望见船影，听旁人提起顾寒。</ta_zh>')],
        analysisApi: { mode: 'profile', profileId: 'review' },
        book: [{
            keys: [npc],
            comment: npc,
            content: '顾寒常年效力于东港灯塔协会，留着齐肩银发，行事一丝不苟。'
        }],
        respond(_n, req) {
            if (req.systemPrompt.includes('HARO_PROFILE_REVIEW')) {
                const packet = JSON.parse(req.prompt);
                const person = packet.characters.find(c => c.npc === npc);
                assert.ok(person);
                const settingSrc = person.sources.find(s => s.kind === 'setting');
                assert.ok(settingSrc);
                return {
                    profilePatches: [{
                        npc,
                        source: settingSrc.source,
                        quote: '顾寒常年效力于东港灯塔协会，留着齐肩银发，行事一丝不苟。',
                        affiliation: '东港灯塔协会',
                        appearance: '齐肩银发',
                        publicTraits: '一丝不苟'
                    }]
                };
            }
            return {
                items: [{
                    source: 0,
                    participants: [],
                    trackedNpcs: [npc],
                    facts: [],
                    grants: [],
                    noNewFacts: true
                }]
            };
        }
    });

    await h.ui.start('gap');
    const p = h.graph.getNpcProfile(npc);
    assert.equal(p.affiliation, '东港灯塔协会');
    assert.equal(p.appearance, '齐肩银发');
    assert.equal(p.publicTraits, '一丝不苟');
});
