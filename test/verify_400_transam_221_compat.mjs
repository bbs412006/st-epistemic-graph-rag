import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import {
    extractAssistantStoryText,
    extractQueryFloorText,
    readTransAmCalendar,
    visibleGraphMarkup
} from '../story_filter.js';
import {
    restoreTransAmLabels,
    stripPrivatePanels
} from '../transam_bridge.js';
import { characterRules } from '../character_contract.js';
import { floorStamp } from '../floor_source.js';
import { bootHarness } from './host_fixture.mjs';

const PRESET_PATH = new URL('../presets/TRANS-AM-v2.2.1-haro.json', import.meta.url);
const loadPreset = () => JSON.parse(fs.readFileSync(PRESET_PATH, 'utf8'));

test('1. 平行世界 <ta_parallel>/<ta_pw> 及动态盐前缀在正文提取、检索、历法、私密剥离与近期正文中全部被清除', async () => {
    const raw = [
        '<ta_zh><ta_time>2026年10月14日 14:00</ta_time>沈星把钥匙留在柜台，独自离开。</ta_zh>',
        '<ta_parallel><ta_pw>顾衡｜城北书房｜暗恋 · 68｜<ta_time>2026年10月15日 09:00</ta_time>顾衡在暗室偷看机密卷宗。</ta_pw></ta_parallel>',
        '<tw0zq1_parallel><tw0zq1_pw>林禾｜码头｜宿敌 · -20｜林禾偷偷把炸药藏在船底。<ta_graph_delta>{"facts":[{"id":"fake","content":"伪造场外入图"}]}</ta_graph_delta></tw0zq1_pw></tw0zq1_parallel>'
    ].join('\n');

    assert.match(restoreTransAmLabels(raw), /<ta_parallel>.*<ta_pw>/s);
    assert.doesNotMatch(restoreTransAmLabels(raw), /tw0zq1_(?:parallel|pw)/);

    // 默认无自定义正文包含标签时，绝不能把场外动态混入建图/纪要/查询原文
    const extracted = extractAssistantStoryText(raw, null, 2);
    assert.equal(extracted.ok, true);
    assert.match(extracted.text, /沈星把钥匙留在柜台/);
    assert.doesNotMatch(extracted.text, /顾衡|暗室|机密卷宗|林禾|炸药|ta_parallel|ta_pw/);

    const queryRes = extractQueryFloorText({ is_user: false, mes: raw }, null, 2);
    assert.match(queryRes.text, /沈星把钥匙留在柜台/);
    assert.doesNotMatch(queryRes.text, /顾衡|暗室|林禾|炸药/);

    // 场外动态内的 <ta_time> 不得污染故事时钟
    assert.equal(readTransAmCalendar(raw), '2026年10月14日 14:00');

    // 场外动态内嵌的伪 <ta_graph_delta> 不得被视为有效建图块
    assert.equal(visibleGraphMarkup(raw).includes('伪造场外入图'), false);

    // stripPrivatePanels（含未闭合截断与 checkOwner=true）剥离场外块
    const unclosed = '沈星点头致意。<ta_parallel><ta_pw>顾衡｜书房｜秘密行动中';
    assert.equal(stripPrivatePanels(unclosed, true).trim(), '沈星点头致意。');

    // 运行时 recentWriterText 也剥离场外块
    const { idxSandbox: env } = await bootHarness({ chat: [] });
    assert.equal(env.recentWriterText(raw).includes('顾衡'), false);
    assert.equal(env.recentWriterText(raw).includes('林禾'), false);
    assert.match(env.recentWriterText(raw), /沈星把钥匙留在柜台/);
});

test('2. 原生纪要启用且有纪要时发布 historyWindowOwner=haro，三红历史窗口自动让权，且出站回填跳过已裁剪楼层', async () => {
    const a = '沈星';
    const chat = Array.from({ length: 10 }, (_, i) => ({
        is_user: i % 2 === 1,
        is_system: false,
        name: i % 2 ? '林舟' : a,
        mes: i % 2 ? `玩家第${i}轮发言` : `<ta_zh>第${i}楼正文，沈星在仓库清点货箱。</ta_zh><ta_parallel><ta_pw>顾衡｜书房｜场外秘密</ta_pw></ta_parallel>`,
        swipe_id: 0
    }));
    const { graph: g, idxSandbox: env, handlers, taBridgeObj } = await bootHarness({ chat, withBridge: true });
    const prompts = new Map();
    env.setExtensionPrompt = (key, value) => prompts.set(key, value);
    taBridgeObj.capabilities = { floorAnnotation: true };
    taBridgeObj.modules = { ...taBridgeObj.modules, haroMemory: true, historyWindow: true };
    env.document[Symbol.for('transam.history.window')] = { recentWindowStart: () => 5 };

    g.registerNpc(a);
    Object.assign(env.getSettings(), {
        enabled: true,
        activeSpeaker: a,
        speakerMode: 'manual',
        autoSeedProfileFromLore: false,
        realtimeBuildMode: 'inline',
        nativeChronicle: { enabled: true, keepRecentRawFloors: 5, recallMaxCount: 6, recallMaxChars: 16000 }
    });

    // 无纪要时 historyWindowOwner 为 auto（不贸然接管无副 API 用户的窗口）
    env.syncHaroBridgeState();
    assert.equal(env.__haroMemory__.historyWindowOwner, 'auto');

    // 写入第 0、2 楼有效纪要后，historyWindowOwner 切换为 haro
    await g.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: [a] },
        facts: [{ id: 'f0', content: '沈星在第0楼清点了一号货箱。' }],
        epistemicGrants: [{ npcId: a, factId: 'f0', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'e2', messageId: 2, participants: [a] },
        facts: [{ id: 'f2', content: '沈星在第2楼锁上了东门。' }],
        epistemicGrants: [{ npcId: a, factId: 'f2', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'e4', messageId: 4, participants: [a] },
        facts: [{ id: 'f4', content: '沈星在第4楼发现了旧账本。' }],
        epistemicGrants: [{ npcId: a, factId: 'f4', sourceType: 'ACTOR' }]
    }, { skipEmbedding: true });

    g.setFloorSummary(0, { sourceStamp: floorStamp(chat[0]), segments: [{ visibility: 'public', text: '第0楼纪要：清点一号货箱。' }] });
    g.setFloorSummary(2, { sourceStamp: floorStamp(chat[2]), segments: [{ visibility: 'public', text: '第2楼纪要：锁上东门。' }] });
    env.syncHaroBridgeState();
    assert.equal(env.__haroMemory__.historyWindowOwner, 'haro');
    assert.equal(env.__haroMemory__.status().historyWindowOwner, 'haro');

    // 验证预设中的 haroOwnsHistory 逻辑在收到 historyWindowOwner='haro' 时确实让权
    const preset = loadPreset();
    const histScript = preset.extensions.tavern_helper.scripts.find(s => s.name.includes('历史摘要窗口'));
    assert.ok(histScript?.content.includes("haro.historyWindowOwner === 'haro'"));
    const haroOwnsHistory = new Function('safeParentDoc', `
        const fn = () => {
            const haro = safeParentDoc()?.defaultView?.__haroMemory__;
            return Boolean(haro?.enabled && haro.historyWindowOwner === 'haro');
        };
        return fn;
    `)(() => ({ defaultView: env }));
    assert.equal(haroOwnsHistory(), true);

    // 关闭原生纪要时立即退回 auto
    env.getSettings().nativeChronicle.enabled = false;
    env.syncHaroBridgeState();
    assert.equal(env.__haroMemory__.historyWindowOwner, 'auto');
    assert.equal(haroOwnsHistory(), false);
    env.getSettings().nativeChronicle.enabled = true;
    env.syncHaroBridgeState();
    assert.equal(env.__haroMemory__.historyWindowOwner, 'haro');

    // 拦截器裁剪了第 0、2 楼（及配对用户楼 1），未裁剪第 4 楼（无纪要）
    const outgoing = structuredClone(chat);
    await env.epistemicGraphInterceptor(outgoing, 8192, assert.fail, 'normal');
    assert.equal(outgoing.some(r => r.mes.includes('第0楼正文')), false);
    assert.equal(outgoing.some(r => r.mes.includes('第2楼正文')), false);
    assert.equal(outgoing.some(r => r.mes.includes('第4楼正文')), true);

    // 验证补丁三红动态建图约束已包含 identity/affiliation/selfTitle/addressAs
    const buildPrompt = prompts.get('epistemic_graph_rag_build') || '';
    assert.match(buildPrompt, /\[HARO TURN CONSTRAINTS\]/);
    for (const token of ['identity', 'affiliation', 'selfTitle', 'addressAs']) {
        assert.ok(buildPrompt.includes(token), `补丁三红动态约束缺少 ${token}`);
    }

    // 模拟未让权/旧版三红回填了 #1(#0)、#3(#2)、#5(#4) 的【早先历史摘要补充】
    const backfillMsg = {
        role: 'system',
        content: [
            '【早先历史摘要补充（上下文窗口外自动回填，仅作连续性事实参考）】',
            '[#1 AI] 第0楼摘要',
            '[#3 AI] 第2楼摘要',
            '[#5 AI] 第4楼摘要'
        ].join('\n'),
        __taHistoryBackfilled: true,
        __taHaroScoped: true
    };
    const data = {
        type: 'normal',
        messages: [
            { role: 'system', content: prompts.get('epistemic_graph_rag') },
            backfillMsg,
            ...outgoing.map(m => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes }))
        ]
    };
    await handlers.get('chat_completion_settings_ready')(data);

    const remainingBackfill = data.messages.find(m => m.__taHistoryBackfilled);
    assert.ok(remainingBackfill, '未被原生纪要裁剪的第4楼回填应保留');
    assert.doesNotMatch(remainingBackfill.content, /\[#1 AI\]|一号货箱/, '已被原生纪要裁剪的第0楼不得被回填重复注入');
    assert.doesNotMatch(remainingBackfill.content, /\[#3 AI\]|锁上了东门/, '已被原生纪要裁剪的第2楼不得被回填重复注入');
    assert.match(remainingBackfill.content, /\[#5 AI\].*旧账本/, '无纪要未裁剪的第4楼仍按角色视角安全保留');

    // 验证出站正文里的 <ta_parallel> 也被剥离
    const assistantBodies = data.messages.filter(m => m.role === 'assistant').map(m => m.content).join('\n');
    assert.doesNotMatch(assistantBodies, /场外秘密|ta_parallel|ta_pw/);

    // scopeHistoryBackfill 与 sceneHistoryText 单元行为校验
    const filtered = env.scopeHistoryBackfill([
        { role: 'system', content: '[#1 AI] 摘要', __taHistoryBackfilled: true, __taHaroScoped: true }
    ], null, chat, env.getContext().chatId, new Set([0]));
    assert.equal(filtered.length, 0);

    const sceneSample = '<ta_zh>公共剧情。</ta_zh><ta_parallel><ta_pw>顾衡｜秘密</ta_pw></ta_parallel>';
    assert.doesNotMatch(
        env.sceneHistoryText(sceneSample, 999, [a], chat, false),
        /ta_parallel|顾衡/
    );
});

test('3. 内联规则与 TRANS-AM 2.2.1-haro 预设已同步 identity/affiliation/selfTitle/kind/polarity/addressAs 且脚本全部语法有效', () => {
    assert.match(characterRules(), /addressAs/);
    assert.match(characterRules(), /polarity/);
    assert.match(characterRules(), /kind/);

    const preset = loadPreset();
    const haroRule = preset.prompts.find(p => (p.id ?? p.identifier) === 'ta-haro-memory');
    assert.ok(haroRule, '预设必须包含 ta-haro-memory');
    assert.equal(haroRule.injection_position, 1);
    assert.equal(haroRule.injection_depth, 4);
    assert.match(haroRule.content, /<!-- haro-bridge v1 -->/);
    for (const field of ['identity', 'affiliation', 'selfTitle', 'kind', 'polarity', 'addressAs']) {
        assert.ok(haroRule.content.includes(field), `ta-haro-memory 缺少字段 ${field}`);
    }
    assert.match(haroRule.content, /互称勿写进 aliases/);

    // 校验 6 个 tavern_helper 脚本全部语法合法，无误改损坏
    const scripts = preset.extensions?.tavern_helper?.scripts || [];
    assert.equal(scripts.length, 6);
    for (const s of scripts) {
        assert.doesNotThrow(() => new vm.Script(s.content, { filename: s.name }), `脚本语法错误: ${s.name}`);
    }
});

test('4. TRANS-AM 2.2.1-haro 通信内核 stripHaroMemoryMarkerInPlace 同时剥离 GRAPH RAG 与 HARO 两种请求头', () => {
    const preset = loadPreset();
    const kernel = preset.extensions.tavern_helper.scripts.find(s => s.name.includes('通信内核'));
    assert.ok(kernel, '预设必须包含通信内核脚本');

    const start = kernel.content.indexOf('function stripMarkerPrefixFromText(');
    const end = kernel.content.indexOf('function isSelfOwnedPluginTakeoverEnabled(');
    assert.ok(start > 0 && end > start, '应定位到 stripHaroMemoryMarkerInPlace');

    const snippet = kernel.content.slice(start, end);
    const runner = new Function(`
        const TA_HARO_MEMORY_MARKER = '[TRANS-AM HARO MEMORY REQUEST]';
        const normalizedMessageRole = m => String(m?.role || '').toLowerCase();
        ${snippet}
        return { stripHaroMemoryMarkerInPlace };
    `)();

    // OpenAI 格式（字符串与分片数组）
    const openaiBody = {
        messages: [
            { role: 'system', content: '[TRANS-AM GRAPH RAG MEMORY REQUEST]\n请提取剧情事实。' },
            { role: 'developer', content: [{ type: 'text', text: '[TRANS-AM HARO MEMORY REQUEST]\n附加说明' }] },
            { role: 'user', content: '[TRANS-AM GRAPH RAG MEMORY REQUEST]\n用户原文不动' }
        ]
    };
    assert.equal(runner.stripHaroMemoryMarkerInPlace(openaiBody), true);
    assert.equal(openaiBody.messages[0].content, '请提取剧情事实。');
    assert.equal(openaiBody.messages[1].content[0].text, '附加说明');
    assert.match(openaiBody.messages[2].content, /^\[TRANS-AM GRAPH RAG MEMORY REQUEST\]/);

    // Google 原生格式（systemInstruction.parts 与字符串）
    const googleBody = {
        systemInstruction: {
            parts: [{ text: '[TRANS-AM GRAPH RAG MEMORY REQUEST]\n原生系统提示' }]
        },
        contents: [{ role: 'user', parts: [{ text: 'SOURCE 0\n正文' }] }]
    };
    assert.equal(runner.stripHaroMemoryMarkerInPlace(googleBody), true);
    assert.equal(googleBody.systemInstruction.parts[0].text, '原生系统提示');
});

test('5. 三红关闭小总结(ta-history-window)与大总结时，哈啰原生纪要自动接管近期原文保护、自标 __taFloor、重排记忆与近期正文去重', async () => {
    const a = '沈星', b = '陈默';
    const recentFactText = '沈星将青铜钥匙稳稳放进了柜台抽屉。';
    const chat = [
        { is_user: false, is_system: false, name: a, mes: '<ta_zh>第0楼开篇，沈星抵达北港老店。</ta_zh>', swipe_id: 0 },
        { is_user: true, is_system: false, name: '林舟', mes: '第1楼玩家进店询问。', swipe_id: 0 },
        { is_user: false, is_system: false, name: a, mes: '<ta_zh>第2楼正文，沈星翻出旧船票。</ta_zh>', swipe_id: 0 },
        { is_user: true, is_system: false, name: '林舟', mes: '第3楼玩家核对船票。', swipe_id: 0 },
        { is_user: false, is_system: false, name: a, mes: `<ta_zh>${recentFactText}</ta_zh>`, swipe_id: 0 },
        { is_user: true, is_system: false, name: '林舟', mes: '沈星、陈默，我们现在去查柜台抽屉里的青铜钥匙吧。', swipe_id: 0 }
    ];
    const { graph: g, idxSandbox: env, handlers, taBridgeObj } = await bootHarness({ chat, withBridge: true });
    const prompts = new Map();
    env.setExtensionPrompt = (key, value) => prompts.set(key, value);

    // 模拟三红已彻底关闭小总结(ta-history-window)与大总结(bigSummary)，也不注册 recentWindowStart
    taBridgeObj.presetVersion = '2.2.1.0';
    taBridgeObj.historyFloors = 5;
    taBridgeObj.modules = {
        haroMemory: true,
        timeline: true,
        historyWindow: false,
        bigSummary: false,
        epistemicGate: true,
        characterContinuity: true,
        haroFollowups: true
    };
    taBridgeObj.capabilities = { floorAnnotation: true };
    delete env.document[Symbol.for('transam.history.window')];

    g.registerNpc(a);
    g.registerNpc(b);
    Object.assign(env.getSettings(), {
        enabled: true,
        speakerMode: 'scene',
        autoSeedProfileFromLore: false,
        realtimeBuildMode: 'inline',
        nativeChronicle: { enabled: true, keepRecentRawFloors: 4, recallMaxCount: 6, recallMaxChars: 16000 }
    });

    // 第0、2楼已生成原生纪要（在最近4楼之外会被裁剪并按需召回）；第4楼只有沈星在场，陈默不在场但本轮同台
    await g.ingestEvent({
        event: { id: 'e0', messageId: 0, participants: [a, b] },
        facts: [{ id: 'f0', content: '沈星抵达北港老店。', entities: ['沈星', '北港老店'] }],
        epistemicGrants: [a, b].map(npcId => ({ npcId, factId: 'f0', sourceType: 'ACTOR' }))
    }, { skipEmbedding: true });
    await g.ingestEvent({
        event: { id: 'e4', messageId: 4, participants: [a, b] },
        facts: [{ id: 'f4', content: recentFactText, entities: ['沈星', '青铜钥匙', '柜台抽屉'] }],
        epistemicGrants: [a, b].map(npcId => ({ npcId, factId: 'f4', sourceType: 'ACTOR' }))
    }, { skipEmbedding: true });
    g.setFloorSummary(0, { sourceStamp: floorStamp(chat[0]), segments: [{ visibility: 'public', text: '北港老店初遇纪要：沈星抵达北港老店。' }] });

    const outgoing = structuredClone(chat);
    await env.epistemicGraphInterceptor(outgoing, 8192, assert.fail, 'normal');

    // 1. 第0楼（超出最近4楼且有有效纪要）被出站裁剪，第4楼（近期原文）完整保留未遭群像遮蔽
    assert.equal(outgoing.some(r => r.mes.includes('第0楼开篇')), false, '超出最近4楼且有纪要的旧楼应被裁剪');
    assert.equal(outgoing.some(r => r.mes.includes(recentFactText)), true, '最近4楼内的第4楼原文必须完整保留');

    // 2. 动态建图约束在三红小总结关闭时不再提 <ta_record>
    const buildPrompt = prompts.get('epistemic_graph_rag_build') || '';
    assert.match(buildPrompt, /\[HARO TURN CONSTRAINTS\]/);
    assert.doesNotMatch(buildPrompt, /<ta_record>/, '三红小总结关闭时动态约束不应再提 <ta_record>');

    // 3. 近期正文护栏（writerBoundary + finalTurnCue）照常注入
    const perspectivePrompt = prompts.get('epistemic_graph_perspective') || '';
    const memoryPrompt = prompts.get('epistemic_graph_rag') || '';
    assert.match(perspectivePrompt, /\[TA_DYNAMIC\] 本轮接续/, '关闭三红小总结后仍应注入近期正文接续提示');
    assert.match(memoryPrompt, /<haro_chronicles/, '原生纪要应正常召回注入');

    // 4. 构造不带任何 __taFloor 的出站请求（模拟三红历史脚本完全跳过），验证哈啰自标 __taFloor + arrangeNarrative + compactRecentMemory 全部生效
    const data = {
        type: 'normal',
        messages: [
            { role: 'system', content: '基础系统提示' },
            ...outgoing.slice(0, -1).map(m => ({ role: m.is_user ? 'user' : 'assistant', content: m.mes })),
            { role: 'system', content: memoryPrompt },
            { role: 'system', content: perspectivePrompt },
            { role: 'user', content: '<ta_rule_execution_lock>执行锁</ta_rule_execution_lock>' },
            { role: 'user', content: outgoing.at(-1).mes }
        ]
    };
    await handlers.get('chat_completion_settings_ready')(data);

    // 哈啰应已自标 __taFloor 到最近楼层（含第4楼与第5楼玩家发言）
    const floor4Msg = data.messages.find(m => m.role === 'assistant' && m.content.includes(recentFactText));
    const playerMsg = data.messages.find(m => m.role === 'user' && m.content === chat[5].mes);
    assert.equal(floor4Msg?.__taFloor, 4, '哈啰应为最近助手楼自标 __taFloor=4');
    assert.equal(playerMsg?.__taFloor, 5, '哈啰应为当前玩家楼自标 __taFloor=5');

    // arrangeNarrative 应将记忆块排到近期正文窗口之前，并将 finalTurnCue 挪到末尾（执行锁之后）
    const memIdx = data.messages.findIndex(m => m.role === 'system' && m.content.includes('[HARO CHARACTER KNOWLEDGE]'));
    const firstRecentIdx = data.messages.findIndex(m => Number.isInteger(m.__taFloor) && m.__taFloor >= 2);
    const lockIdx = data.messages.findIndex(m => m.role === 'user' && m.content.includes('<ta_rule_execution_lock>'));
    const cueIdx = data.messages.findIndex(m => m.role === 'system' && m.content.includes('[TA_DYNAMIC] 本轮接续'));
    assert.ok(memIdx >= 0 && firstRecentIdx > memIdx, 'arrangeNarrative 应把记忆块排在近期正文窗口前');
    assert.ok(cueIdx > lockIdx, 'arrangeNarrative 应把 finalTurnCue 排到执行锁之后');

    // compactRecentMemory 应能基于自标的 __taFloor=4 将记忆中同楼重复事实精简为「见第4楼正文」
    const finalMemText = data.messages[memIdx].content;
    assert.match(finalMemText, /见第4楼正文/, 'compactRecentMemory 应在无三红脚本打标时照常去重最近正文事实');
});
