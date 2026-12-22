import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { floorStamp } from '../floor_source.js';
import { decodeBatch, planSources, mergeBackfillItem } from '../backfill.js';
import { buildSilentTurnExtractionMessages, extractLocalLoreSeed } from '../lore_profile_sync.js';
import { npcGrantVerifier } from '../npc_evidence.js';
import { buildNpcRepairPrompt, decodeNpcRepair } from '../npc_repair.js';

const user = '林舟';
const npcA = '沈星';
const npcB = '陆离';

test('主角统一存放在 npcs/knowledgeEdges，固定置顶显示且矩阵首列可编辑，不再存在独立主角工作区', async () => {
    const chat = [
        { is_user: true, name: user, force_avatar: 'lin.png', mes: '我推开档案室的门。', swipe_id: 0 },
        { is_user: false, name: npcA, mes: '沈星把旧船票递给林舟。沈星暗中把匿名信藏进夹层。', swipe_id: 0 }
    ];
    const h = await bootHarness({ chatId: 'unified-protag-ui', chat, withBridge: false });
    const { graph: g, panel, uiSandbox, wandActions: ui, ctx } = h;
    Object.assign(ctx, { name1: user, user_avatar: 'lin.png', async saveMetadata() {}, async saveChat() {} });
    const protag = g.bindPersona({ name1: user, user_avatar: 'lin.png', chat });
    assert.equal(protag.id, user);
    assert.equal(g.personas?.size || 0, 0, '独立 personas 容器不再存放主角数据');
    assert.equal(g.npcs.get(protag.id)?.isProtagonist, true);

    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: [npcA, protag.id], floorStamp: floorStamp(chat[1]) },
        facts: [
            { id: 'ticket', content: '沈星把旧船票递给林舟。' },
            { id: 'letter', content: '沈星暗中把匿名信藏进夹层。', isSecret: true }
        ],
        epistemicGrants: [
            { npcId: npcA, factId: 'ticket', sourceType: 'ACTOR' },
            { npcId: protag.id, factId: 'ticket', sourceType: 'WITNESS' },
            { npcId: npcA, factId: 'letter', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });
    g.registerNpc(npcB);

    // 1. Inspector 排序：主角固定在第 0 位
    const inspector = ui.getState().inspector;
    assert.equal(inspector.npcs[0].id, protag.id);
    assert.equal(inspector.npcs[0].isProtagonist, true);
    assert.equal(inspector.npcs[0].memoryCount, 1);

    // 2. 记忆面板 UI：主角按钮固定在首位且带记忆计数，不重复出现在滚动轨道中，无独立 personaWorkspace
    uiSandbox.openMemoryCenter('memories');
    await tick();
    assert.equal(panel.querySelector('[data-wb="personaWorkspace"]'), null);
    assert.equal(panel.querySelector('[data-wb="personaProfile"]'), null);
    const pill = panel.querySelector('[data-wb="personaPill"]');
    assert.ok(pill && !pill.hidden);
    assert.equal(pill.querySelector('.egm-persona-label')?.textContent, user);
    assert.equal(pill.querySelector('.egm-pill-count')?.textContent, '1');
    const trackIds = [...panel.querySelectorAll('[data-wb="npcTrack"] [data-action="selectNpc"]')].map(el => el.dataset.npcId);
    assert.ok(!trackIds.includes(protag.id), '主角不能重复出现在滚动 NPC 轨道中');
    assert.equal(panel.querySelector('[data-wb="npcSelect"] option')?.value, protag.id);

    // 3. 点击主角按钮进入统一 npcWorkspace + npcProfileCard
    await panel.dispatch('click', pill);
    await tick();
    assert.equal(panel.querySelector('[data-wb="npcWorkspace"]').hidden, false);
    assert.match(panel.querySelector('[data-wb="memoryList"]').textContent, /旧船票/);
    assert.doesNotMatch(panel.querySelector('[data-wb="memoryList"]').textContent, /匿名信/);

    // 4. 知识矩阵首列固定为主角，且完全可编辑（授权 / 遗忘 / 撤销）
    const mx = ui.inspectMatrix(40);
    assert.equal(mx.npcs[0].id, protag.id);
    assert.equal(mx.npcs[0].isProtagonist, true);
    assert.equal(mx.facts.find(f => f.factId === 'ticket')?.cells[protag.id]?.sourceType, 'WITNESS');
    assert.equal(mx.facts.find(f => f.factId === 'letter')?.cells[protag.id], undefined);
    // 手动授予主角知情并验证生效，再遗忘与撤销
    assert.equal(await ui.grantManualKnowledge(protag.id, 'letter', { sourceType: 'HEARSAY', sourceNpc: npcA, learnedAtMsg: 1, distortedContent: '听说夹层里藏着信。' }), true);
    assert.equal(g.knowledgeAt(protag.id, 'letter')?.sourceType, 'HEARSAY');
    assert.equal(await ui.revokeNpcFact(protag.id, 'letter', { mode: 'forget' }), true);
    assert.equal(g.knowledgeAt(protag.id, 'letter'), null);
    assert.equal(await ui.revokeNpcFact(protag.id, 'ticket', { mode: 'correct' }), true);
    assert.equal(g.knowledgeAt(protag.id, 'ticket'), null);

    // 5. 关系图以当前主角为中心节点，切换 Persona 后自动隐藏原主角，切回后恢复
    const relsBefore = ui.inspectRelations();
    assert.equal(relsBefore.centerId, protag.id);
    assert.equal(relsBefore.people.find(p => p.id === protag.id)?.kind, 'persona');

    ctx.name1 = '顾宁';
    ctx.user_avatar = 'gu.png';
    const second = g.bindPersona({ name1: '顾宁', user_avatar: 'gu.png', chat });
    assert.notEqual(second.id, protag.id);
    const inspAfter = ui.getState().inspector;
    assert.equal(inspAfter.npcs[0].id, second.id);
    assert.ok(!inspAfter.npcs.some(n => n.id === protag.id), '切换 Persona 后非活跃主角不进入活跃角色栏');
    assert.ok(!ui.inspectMatrix(40).npcs.some(n => n.id === protag.id), '切换 Persona 后非活跃主角不进入矩阵');
    assert.ok(!ui.inspectRelations().people.some(p => p.id === protag.id), '切换 Persona 后非活跃主角不进入关系图');

    ctx.name1 = user;
    ctx.user_avatar = 'lin.png';
    assert.equal(g.bindPersona({ name1: user, user_avatar: 'lin.png', chat }).id, protag.id);
    assert.equal(ui.getState().inspector.npcs[0].id, protag.id);
});

test('主角统一建图证据：支持真名、别名、user 与旁白第二人称「你」，拒绝 NPC 对话里的「你」', async () => {
    const g = new Graph();
    const chat = [
        { is_user: true, name: user, force_avatar: 'lin.png', mes: '我去码头看看。', swipe_id: 0 },
        { is_user: false, name: '旁白', mes: '你亲眼看见沈星把铜钥匙塞进砖缝。沈星对陆离说：“你今晚守好仓库。”', swipe_id: 0 }
    ];
    const p = g.bindPersona({ name1: user, user_avatar: 'lin.png', chat });
    g.registerNpc(npcA);
    g.registerNpc(npcB);

    const prose = chat[1].mes;
    const verify = npcGrantVerifier(prose, g, [p.id, npcA, npcB]);

    // 旁白第二人称「你」归属主角，合法通过
    const okProtag = verify(
        { npcId: p.id, sourceType: 'WITNESS', quote: '你亲眼看见沈星把铜钥匙塞进砖缝。' },
        { id: 'f1', content: '沈星把铜钥匙塞进砖缝。', isSecret: true }
    );
    assert.equal(okProtag, '', '旁白中的「你」应核验为主角有效目击证据');

    // 对话引号内 NPC 对 NPC 说的「你」绝不能当成主角亲历/目击
    const badDialogueYou = verify(
        { npcId: p.id, sourceType: 'ACTOR', quote: '沈星对陆离说：“你今晚守好仓库。”' },
        { id: 'f2', content: '沈星叮嘱陆离今晚守好仓库。', isSecret: true }
    );
    assert.ok(badDialogueYou, 'NPC 对话里的「你」不应核验为主角证据');

    // 静默建图与智能回填、单人补缺均统一纳入主角
    const silentMsgs = buildSilentTurnExtractionMessages({ personaName: user, userText: chat[0].mes, assistantText: prose });
    const silentText = silentMsgs.map(m => m.content).join('\n');
    assert.match(silentText, /与其他角色(?:完全一致|同等参与建图与授权)/);
    assert.doesNotMatch(silentText, /personaGrants/);

    const sources = planSources({ chat }, '', null);
    assert.equal(sources.length, 1);
    const decoded = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['user', npcA],
            facts: [{ id: 'a', content: '沈星把铜钥匙塞进砖缝。', isSecret: true, quote: '你亲眼看见沈星把铜钥匙塞进砖缝。' }],
            grants: [
                { npcId: 'user', factId: 'a', sourceType: 'WITNESS', quote: '你亲眼看见沈星把铜钥匙塞进砖缝。' },
                { npcId: npcA, factId: 'a', sourceType: 'ACTOR', quote: '你亲眼看见沈星把铜钥匙塞进砖缝。' }
            ]
        }]
    }), sources, { chat, graph: g });
    assert.equal(decoded.length, 1);
    assert.ok(decoded[0].epistemicGrants.some(gr => gr.npcId === p.id && gr.sourceType === 'WITNESS'));
    const merged = mergeBackfillItem(g, decoded[0], chat);
    assert.deepEqual(await g.ingestEvent(merged, { skipEmbedding: true }), []);
    assert.equal(g.knowledgeAt(p.id, merged.facts[0].id)?.sourceType, 'WITNESS');

    // 单人补缺（repairNpc）同样支持主角（含第二人称「你」原句核验）
    const repairBatch = [{ key: 'k1', refs: [[1, floorStamp(chat[1])]], text: prose }];
    const repairPrompt = buildNpcRepairPrompt(g, p.id, repairBatch);
    assert.match(repairPrompt, /林舟/);
    assert.match(repairPrompt, /"isProtagonist":true/);
    const repaired = decodeNpcRepair(JSON.stringify({
        items: [{
            source: 0,
            memories: [{ content: '沈星把铜钥匙塞进砖缝。', isSecret: true, sourceType: 'WITNESS', quote: '你亲眼看见沈星把铜钥匙塞进砖缝。' }]
        }]
    }), repairBatch, g.npcs.get(p.id), chat, g);
    assert.equal(repaired.length, 1);
    assert.equal(repaired[0].candidates.length, 1);
    assert.equal(repaired[0].candidates[0].sourceType, 'WITNESS');
});

test('主角世界书基础信息优先对齐（支持真名与 {{user}}/<USER> 宏）', () => {
    const entries = [
        {
            comment: '主角设定 {{user}}',
            keys: ['{{user}}', '林舟'],
            content: '身份：雾港巡检员\n外貌：黑色风衣、左手戴旧银表\n专长：辨音、速记\n外号：小林'
        }
    ];
    const seeded = extractLocalLoreSeed({ name1: user }, user, [], entries);
    assert.ok(seeded.hasProfile, '应匹配主角世界书条目');
    assert.match(seeded.extracted.identity || seeded.extracted.role || '', /雾港巡检员/);
    assert.match(seeded.extracted.appearance || '', /黑色风衣/);
    assert.ok((seeded.extracted.abilities || []).includes('辨音'));
    assert.ok((seeded.extracted.aliases || []).includes('小林'));

    const macroOnly = extractLocalLoreSeed(
        { name1: '顾宁' },
        '顾宁',
        [],
        [{ comment: '<USER>档案', keys: ['<USER>'], content: '职业：北岸灯塔技师\n性格：沉稳寡言' }]
    );
    assert.ok(macroOnly.hasProfile, '仅写 <USER> 宏的世界书条目也应匹配主角');
    assert.match(macroOnly.extracted.role || macroOnly.extracted.identity || '', /北岸灯塔技师/);
});

test('主角与 NPC 享有同等认知召回与提示注入，且保持严格私密边界', async () => {
    const g = new Graph();
    const chat = [
        { is_user: true, name: user, force_avatar: 'lin.png', mes: '我查看账本。', swipe_id: 0 },
        { is_user: false, name: '旁白', mes: '林舟独自发现了账本里的暗码。沈星偷偷藏起了备用印章。', swipe_id: 0 }
    ];
    const p = g.bindPersona({ name1: user, user_avatar: 'lin.png', chat });
    g.registerNpc(npcA);
    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: [p.id, npcA], floorStamp: floorStamp(chat[1]) },
        facts: [
            { id: 'f_code', content: '林舟独自发现了账本里的暗码。', isSecret: true, keywords: ['账本', '暗码'] },
            { id: 'f_seal', content: '沈星偷偷藏起了备用印章。', isSecret: true, keywords: ['印章'] }
        ],
        epistemicGrants: [
            { npcId: p.id, factId: 'f_code', sourceType: 'ACTOR' },
            { npcId: npcA, factId: 'f_seal', sourceType: 'ACTOR' }
        ]
    }, { skipEmbedding: true });
    g.updateNpcProfile(p.id, { role: '雾港调查员' }, { floor: 1, source: 'story' });

    // 1. 单人视角召回主角：能召回主角的暗码，绝不泄露沈星的印章
    const protagRecall = await g.retrieveContextForNpc({ npcId: p.id, queryText: '账本暗码和印章在哪里', currentMsgId: 2 });
    const protagIds = protagRecall.activeFacts.map(x => x.factId);
    assert.ok(protagIds.includes('f_code'));
    assert.ok(!protagIds.includes('f_seal'), '主角召回绝不能泄露 NPC 私密事实');
    const protagPrompt = g.buildEpistemicPrompt({
        npcId: p.id,
        activeFacts: protagRecall.activeFacts,
        coreFacts: protagRecall.coreFacts,
        historicalFacts: protagRecall.historicalFacts,
        maxPromptChars: 3200
    });
    assert.match(protagPrompt, /账本里的暗码/);
    assert.match(protagPrompt, /雾港调查员/);
    assert.doesNotMatch(protagPrompt, /备用印章|@user:/);

    // 2. 群像视角（主角 + 沈星）：各自在独立 private_memory 块中互不越界
    const scenePrompt = await g.buildSceneEpistemicPrompt([p.id, npcA], 2, '账本暗码和印章', { maxPromptChars: 3200 });
    assert.match(scenePrompt, new RegExp(`<private_memory of="${user}">[\\s\\S]*账本里的暗码[\\s\\S]*</private_memory>`));
    assert.match(scenePrompt, new RegExp(`<private_memory of="${npcA}">[\\s\\S]*备用印章[\\s\\S]*</private_memory>`));
    assert.doesNotMatch(scenePrompt, /@user:/);
});

test('旧版 v1.7–v3.0.2 存档与 JSON 备份（data.personas / @user:* / roleChange / personaEdges）无损迁移至统一结构', async () => {
    const legacyId = '@user:1a2b3c4d';
    const legacySerialized = {
        version: 2,
        factSeq: 2,
        activePersonaId: legacyId,
        personaFloors: [[0, legacyId]],
        personas: [[legacyId, {
            id: legacyId,
            name: user,
            aliases: ['小林'],
            avatarKey: 'deadbeef',
            knowledge: [['f1', { factId: 'f1', sourceType: 'WITNESS', learnedAtMsg: 1, confidence: 1 }]],
            relations: { [npcA]: { stance: '信赖', trust: '高', note: '并肩调查', updatedAtMsg: 1 } },
            edits: [{ floor: 1, key: 'role', value: '渡口调查员' }]
        }]],
        npcs: [[npcA, {
            id: npcA,
            name: npcA,
            aliases: [],
            relations: { [legacyId]: { stance: '警惕', trust: '偏低', note: '初见', updatedAtMsg: 1 } }
        }]],
        events: [['e1', { id: 'e1', messageId: 1, participants: [npcA], timestamp: '', location: '渡口', summary: '' }]],
        facts: [
            ['f1', { id: 'f1', shortId: 'f1', eventId: 'e1', messageId: 1, content: '沈星把铜钥匙藏进抽屉。', isSecret: true, orderIndex: 0 }],
            ['f2', { id: 'f2', shortId: 'f2', eventId: 'e1', messageId: 1, content: '林舟左手腕扭伤。', orderIndex: 1,
                roleChange: { id: legacyId, field: 'health', detail: '左手腕', value: '左手腕扭伤', quote: '林舟左手腕扭伤。', at: 0 } }]
        ],
        knowledgeEdges: [[npcA, [['f1', { factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1, confidence: 1 }]]]],
        commitments: [['c1', { id: 'c1', content: '明晚归还钥匙', status: 'open', createdAtMsg: 1, updatedAtMsg: 1, knowers: [legacyId, npcA], withNpcs: [legacyId, npcA] }]],
        swipeBranches: [[1, [[1, {
            events: [], facts: [],
            personaEdges: [[legacyId, 'f1', { factId: 'f1', sourceType: 'HEARSAY', sourceNpc: npcA, learnedAtMsg: 1, confidence: 0.8, distortedContent: '抽屉里有钥匙' }]]
        }]]]]
    };

    const g = new Graph();
    g.deserialize(legacySerialized);
    assert.equal(g.activePersonaId, user);
    assert.equal(g.npcs.get(user)?.isProtagonist, true);
    assert.ok(!g.npcs.has(legacyId), '迁移后不应残留 @user:* ID');
    assert.equal(g.knowledgeAt(user, 'f1')?.sourceType, 'WITNESS');
    assert.equal(g.getNpcRelationsAtFloor(user)[npcA]?.stance, '信赖');
    assert.equal(g.getNpcRelationsAtFloor(npcA)[user]?.stance, '警惕');
    assert.equal(g.getNpcProfile(user).role, '渡口调查员');
    assert.equal(g.getNpcProfile(user).health, '左手腕扭伤');
    assert.deepEqual(g.commitments.get('c1').knowers, [user, npcA]);
    assert.equal(g.swipeBranches.get(1).get('1').personaEdges, undefined);
    assert.equal(g.swipeBranches.get(1).get('1').edges[0][0], user);

    // 导出后的统一 JSON 不包含顶层 personas 和 @user: 引用，且可无损再次导入
    const exported = exportGraphJson(g);
    assert.doesNotMatch(exported, /@user:|"personas"/);
    const copy = new Graph();
    assert.deepEqual((await importGraphJson(exported, copy)).warnings, []);
    assert.equal(copy.activePersonaId, user);
    assert.equal(copy.knowledgeAt(user, 'f1')?.sourceType, 'WITNESS');
    assert.equal(copy.getNpcProfile(user).role, '渡口调查员');

    // 旧版 JSON 备份导入（含顶层 personas.knowledge + personas.relations + personas.edits）
    const legacyBackup = {
        haroFormat: 'haro.graph/2',
        activePersonaId: legacyId,
        personaFloors: [[0, legacyId]],
        personas: [{
            id: legacyId,
            name: user,
            avatarKey: 'deadbeef',
            knowledge: [{ factId: 'f1', sourceType: 'WITNESS', learnedAtMsg: 1, confidence: 1 }],
            relations: { [npcA]: { stance: '信赖', trust: '高', updatedAtMsg: 1 } },
            edits: [{ floor: 1, key: 'role', value: '雾港巡检' }]
        }],
        npcs: [{ name: npcA, relations: { [legacyId]: { stance: '友好', updatedAtMsg: 1 } } }],
        events: [{
            id: 'e1', messageId: 1, participants: [npcA],
            facts: [{ id: 'f1', content: '沈星把铜钥匙藏进抽屉。', isSecret: true }],
            grants: [{ npcId: npcA, factId: 'f1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
        }]
    };
    const fromLegacyJson = new Graph();
    assert.deepEqual((await importGraphJson(legacyBackup, fromLegacyJson)).warnings, []);
    assert.equal(fromLegacyJson.activePersonaId, user);
    assert.equal(fromLegacyJson.knowledgeAt(user, 'f1')?.sourceType, 'WITNESS');
    assert.equal(fromLegacyJson.getNpcProfile(user).role, '雾港巡检');
    assert.equal(fromLegacyJson.getNpcRelationsAtFloor(npcA)[user]?.stance, '友好');
});
