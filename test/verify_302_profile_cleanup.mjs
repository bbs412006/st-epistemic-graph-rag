import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { characterRules } from '../character_contract.js';

const a = '沈星', b = '陆离', u = '林舟';

test('小名/外号与角色专长位于角色档案栏内，档案无默认占位且合并删除/归档并移除世界书对齐开关', async () => {
    const chat = [{ is_user: true, name: u, mes: '你好。', swipe_id: 0 }];
    const h = await bootHarness({ chatId: 'profile-cleanup', chat, withBridge: false });
    const { uiSandbox, panel, graph: g, wandActions: ui, ctx } = h;
    Object.assign(ctx, { name1: u, user_avatar: 'u.png', async saveMetadata() {}, async saveChat() {} });
    g.bindPersona({ name1: u, user_avatar: 'u.png', chat });
    g.registerNpc(a);
    g.registerNpc(b);

    uiSandbox.openMemoryCenter('memories');
    await tick();

    // 1. 角色心境与目标已完全移除
    assert.equal(panel.querySelector('[data-wb="npcRoleStatesBox"]'), null);
    assert.equal(panel.querySelector('[data-wb="npcRoleStatesList"]'), null);
    assert.equal(panel.querySelector('[data-action="saveRoleState"]'), null);
    assert.equal(ui.saveRoleState, undefined);
    assert.equal(g.roleStates, undefined);
    assert.equal(g.roleStatesAt, undefined);
    assert.equal(g.updateRoleState, undefined);
    assert.equal(g.recordStoryStates, undefined);
    assert.equal(g.roleStateLines, undefined);
    assert.doesNotMatch(characterRules(), /roleStates:\[/);

    // 2. 不再有独立的 .egm-npc-meta 删除块；小名/外号、角色专长、移入背景、删除人物与合并角色均位于 npcProfileCard 内
    const card = panel.querySelector('[data-wb="npcProfileCard"]');
    assert.ok(card);
    assert.equal(panel.querySelector('.egm-npc-meta'), null, '角色删除/归档不应独立成一个块');
    const aliasesInput = card.querySelector('[data-wb="aliases"]');
    const abilitiesInput = card.querySelector('[data-wb="abilities"]');
    assert.ok(aliasesInput, '小名/外号应位于角色档案栏内');
    assert.ok(abilitiesInput, '角色专长应位于角色档案栏内');
    assert.equal(panel.querySelector('[data-action="saveNpcMeta"]'), null);
    assert.ok(card.querySelector('[data-action="archiveNpc"]'), '移入背景应位于角色档案卡内');
    assert.ok(card.querySelector('[data-action="deleteNpc"]'), '删除人物应位于角色档案卡内');
    assert.ok(card.querySelector('[data-wb="mergeRow"]'), '合并角色应位于角色档案卡内');

    // 2b. 设置页不再暴露「世界书档案对齐」开关，saveConfig 也不允许关闭该行为
    assert.equal(panel.querySelector('[data-config-field="autoSeedProfileFromLore"]'), null, '设置中不应再显示世界书档案对齐开关');
    assert.doesNotMatch(panel.querySelector('[data-tabpanel="settings"]').textContent, /世界书档案对齐/);
    await ui.saveConfig({ autoSeedProfileFromLore: false });
    assert.equal(h.idxSandbox.getSettings().autoSeedProfileFromLore, true, 'saveConfig 不应允许关闭世界书档案对齐');

    // 3. 所有角色档案输入项没有任何 placeholder 默认示例，空角色无默认文案
    const profileControls = card.querySelectorAll('textarea[data-profile-field], input[data-wb="aliases"], input[data-wb="abilities"]');
    assert.equal(profileControls.length, 11);
    for (const control of profileControls) {
        assert.equal(control.getAttribute('placeholder'), null);
        assert.equal(control.value, '');
    }
    assert.equal(panel.querySelector('[data-wb="npcCompactSub"]').textContent, '');
    assert.equal(panel.querySelector('[data-wb="npcProfileMeta"]').textContent, '');

    // 4. 主角进入统一角色档案面板，同样不展示默认占位文案，不再保留独立的 personaWorkspace / personaProfile
    await panel.dispatch('click', panel.querySelector('[data-action="selectPersona"]'));
    await tick();
    assert.equal(panel.querySelector('[data-wb="personaWorkspace"]'), null);
    assert.equal(panel.querySelector('[data-wb="personaProfile"]'), null);
    assert.equal(panel.querySelector('[data-wb="npcProfileCard"]').hidden, false);
    for (const control of profileControls) {
        assert.equal(control.getAttribute('placeholder'), null);
        assert.equal(control.value, '');
    }
    assert.doesNotMatch(card.textContent, /尚无确认记录|暂无剧情变化|可在酒馆的用户角色设置中填写人物介绍/);

    // 5. 切回 NPC：仅修改小名/外号和专长并点击保存档案，可正常预览、保留草稿并保存
    await panel.dispatch('click', panel.querySelector('[data-npc-id="沈星"][data-action="selectNpc"]'));
    await tick();
    aliasesInput.value = '阿星、星哥';
    abilitiesInput.value = '辨音, 速记';
    await panel.dispatch('input', aliasesInput);
    const preview = card.querySelector('[data-wb="profilePreview"]');
    assert.equal(preview.hidden, false);
    assert.match(preview.textContent, /小名\/外号/);
    assert.match(preview.textContent, /角色专长/);

    // 切换人物后再切回，草稿保留
    await panel.dispatch('click', panel.querySelector('[data-npc-id="陆离"][data-action="selectNpc"]'));
    await tick();
    assert.equal(aliasesInput.value, '');
    await panel.dispatch('click', panel.querySelector('[data-npc-id="沈星"][data-action="selectNpc"]'));
    await tick();
    assert.equal(aliasesInput.value, '阿星、星哥');
    assert.equal(abilitiesInput.value, '辨音, 速记');

    // 通过“保存档案”单独保存小名与专长
    await panel.dispatch('click', card.querySelector('[data-action="saveNpcProfile"]'));
    await tick();
    assert.deepEqual([...g.npcs.get(a).aliases], ['阿星', '星哥']);
    assert.deepEqual([...g.npcs.get(a).abilities], ['辨音', '速记']);
    assert.match(panel.querySelector('[data-wb="npcProfileMeta"]').textContent, /已记录 2 项/);

    // 同时修改档案字段与小名/专长，一次点击保存档案全部生效
    const roleInput = card.querySelector('[data-profile-field="role"]');
    roleInput.value = '雾港档案员';
    aliasesInput.value = '阿星';
    await panel.dispatch('input', roleInput);
    await panel.dispatch('click', card.querySelector('[data-action="saveNpcProfile"]'));
    await tick();
    assert.equal(g.getNpcProfile(a).role, '雾港档案员');
    assert.deepEqual([...g.npcs.get(a).aliases], ['阿星']);
    assert.deepEqual([...g.npcs.get(a).abilities], ['辨音', '速记']);
});

test('旧版已持久化 autoSeedProfileFromLore=false 在启动时自动迁移为 true', async () => {
    const h = await bootHarness({
        chatId: 'migrate-lore-toggle',
        chat: [{ is_user: true, name: u, mes: '你好。', swipe_id: 0 }],
        settings: { autoSeedProfileFromLore: false },
        withBridge: false
    });
    assert.equal(h.idxSandbox.getSettings().autoSeedProfileFromLore, true);
});

test('界面样式统一块间距变量、垂直居中与文字自适应块高且清理 .egm-npc-meta', () => {
    const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');
    const themeCss = read('ui_theme.css');
    const memCss = read('ui_memories.css');
    const settingsCss = read('ui_settings.css');
    const sectionsCss = read('ui_sections.css');
    const baseCss = read('style.css');

    assert.match(themeCss, /--egm-block-gap:\s*10px/);
    assert.match(themeCss, /--egm-inner-gap:\s*8px/);
    assert.match(themeCss, /--egm-row-gap:\s*6px/);
    assert.match(themeCss, /--egm-card-pad:\s*10px 12px/);
    assert.doesNotMatch(baseCss, /\.egm-npc-meta\b/, 'style.css 不应残留独立的 .egm-npc-meta 规则');
    assert.match(memCss, /textarea\[data-profile-field\][^}]*min-height:\s*0/);
    assert.match(memCss, /\.egm-memory-meta\.egm-memory-foot\s*\{[^}]*align-items:\s*center/);
    assert.match(settingsCss, /--pref-row-height:\s*0\b/);
    assert.match(settingsCss, /\[data-tabpanel="settings"\]\s*\{[^}]*gap:\s*var\(--egm-block-gap\)/);
    assert.match(sectionsCss, /\.egm-ov-row\s*\{[^}]*min-height:\s*0/);
});

test('载入含旧版 roleStates 的存档（含 swipeBranches）平滑兼容且不丢失二阶知情与档案', async () => {
    const g = new Graph();
    g.registerNpc(a);
    g.registerNpc(b);
    await g.ingestEvent({
        event: { id: 'e1', messageId: 1, participants: [a, b] },
        facts: [{ id: 'f1', content: '沈星藏起铜钥匙。', isSecret: true }],
        epistemicGrants: [{ npcId: a, factId: 'f1', sourceType: 'ACTOR' }]
    });
    g.updateNpcProfile(a, { role: '档案员' }, { floor: 1, source: 'manual' });
    assert.ok(g.recordBelief({ npcId: a, targetNpcId: b, factId: 'f1', observedAtMsg: 1, stance: 'unaware', evidence: '陆离未发觉。', source: 'manual' }));

    const legacyStates = [{ npcId: a, kind: 'goal', floor: 1, segment: 0, source: 'manual', content: '旧目标', ttl: 10 }];
    const legacySnapshot = JSON.parse(JSON.stringify(g.serialize()));
    legacySnapshot.roleStates = legacyStates;
    legacySnapshot.swipeBranches = [[1, [[0, { events: [], facts: [], knowledgeEdges: [], roleStates: legacyStates }]]]];

    const restored = new Graph();
    restored.deserialize(legacySnapshot);
    assert.equal(restored.roleStates, undefined);
    assert.equal(restored.getNpcProfile(a).role, '档案员');
    assert.equal(restored.beliefObservations.length, 1);

    const legacyExport = JSON.parse(exportGraphJson(g));
    legacyExport.roleStates = legacyStates;
    const imported = new Graph();
    await importGraphJson(legacyExport, imported);
    assert.equal(imported.roleStates, undefined);
    assert.equal(imported.getNpcProfile(a).role, '档案员');
    assert.equal(imported.beliefObservations.length, 1);
});
