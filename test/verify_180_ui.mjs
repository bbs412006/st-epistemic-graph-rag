import assert from 'node:assert/strict';
import test from 'node:test';
import {bootHarness} from './host_fixture.mjs';
import {createMemoryLogStore} from '../memory_logs.js';

const actor = '沈星', other = '陆离';
async function openHarness() {
    const h = await bootHarness({chat: Array.from({length:10}, (_, i) =>
        ({name:actor, mes:'第' + i + '楼', is_user:false}))});
    const {graph:g, panel, ctx, wandActions:actions} = h;
    Object.assign(ctx,{name1:'林舟',user_avatar:'lin.png',async saveMetadata(){}});
    g.registerNpc(actor);
    g.registerNpc(other);
    const persona = actions.inspectRelations().centerId;
    g.addCommitment({id:'tea',content:'交还铜钥匙',knowers:[actor,other,persona],withNpcs:[persona,actor],
        triggerTime:'明晚',triggerLocation:'老茶馆',triggerItems:['铜钥匙'],createdAtMsg:1});
    g.addCommitment({id:'closed',content:'寄明信片',knowers:[actor],createdAtMsg:2});
    g.resolveCommitment('closed',{floor:3, status:'fulfilled'});
    await g.ingestEvent({
        event:{id:'e4',messageId:4,participants:[actor]},
        facts:[{id:'f4',content:'信封缺了一角',narrative:{key:'信封',status:'partial',importance:3}}],
        epistemicGrants:[{npcId:actor,factId:'f4',sourceType:'WITNESS'}]
    });
    g.grantPersonaKnowledge(persona,'f4',{sourceType:'WITNESS',learnedAtMsg:4});
    const find = sel => panel.querySelector(sel);
    const click = async sel => {
        const el = find(sel);
        assert.ok(el && !el.disabled,sel);
        await panel.dispatch('click',el);
    };
    await click('[data-tab="memories"]');
    await click('[data-action="selectNpc"][data-npc-id="沈星"]');
    return {...h,find,click,persona,field:key=>find('[data-cmt-field="' + key + '"]')};
}

const list = '[data-wb="npcCommitmentsList"]';
const editor = '[data-state="commitmentEditor"]';
const edit = list + ' [data-action="editCommitment"][data-cmt-id="tea"]';
const save = '[data-action="saveCommitment"]';
test('约定与线索按本人版本显示，完成默认折叠，改期、部分履行与重开不替旁人更新',async()=>{
    const {graph:g,find,click,field,persona} = await openHarness();
    const contents = () => find(list).textContent;
    assert.match(contents(),/待兑现/);
    assert.match(contents(),/部分揭晓/);
    assert.match(contents(),/第 4 楼/);
    assert.match(contents(),/与林舟/);
    assert.doesNotMatch(contents(),/@user:/);
    assert.equal(find(list+' details').open,false);
    assert.match(find(list+' details').textContent,/寄明信片/);
    await click(edit);
    assert.equal(find(editor).hidden,false);
    assert.equal(field('triggerTime').value,'明晚');
    field('triggerTime').value = '后天下午';
    field('condition').value = '找到失主';
    field('status').value = 'partial';
    field('triggerItems').value = '木箱,铜钥匙、木箱';
    await click(save);
    assert.equal(find(editor).hidden,true);
    assert.match(contents(),/部分履行/);
    assert.match(contents(),/第 9 楼更新/);
    assert.match(contents(),/后天下午/);
    assert.match(contents(),/找到失主/);
    const tea = npcId => g.listCommitments({npcId}).find(c=>c.id==='tea');
    assert.deepEqual([...tea(actor).triggerItems],['木箱','铜钥匙']);
    for (const name of [other,persona]) assert.equal(tea(name).triggerTime,'明晚');
    const quick = list+' [data-action="resolveCommitment"][data-cmt-id="tea"]';
    await click(quick);
    assert.equal(tea(actor).status,'fulfilled');
    assert.equal(tea(other).status,'open');
    assert.match(find(list+' details').textContent,/交还铜钥匙/);
    find(list+' details').open = true;
    await click(quick);
    assert.equal(tea(actor).status,'open');
    await click('[data-action="selectPersona"]');
    const known = find('[data-wb="personaMemories"]').textContent;
    assert.equal(known.split('信封缺了一角').length,2,'特殊认知只显示一次已有线索');
    assert.match(known,/明晚/);
    assert.doesNotMatch(known,/后天下午|寄明信片|@user:/);
    await click('[data-wb="personaCommitments"] [data-action="editCommitment"]');
    field('status').value = 'cancelled';
    await click(save);
    assert.equal(tea(persona).status,'cancelled');
    assert.equal(tea(actor).status,'open');
});

test('空约定与过多关联物不保存，分支变化拒绝陈旧编辑，自动跟进与零冷却可配置',async()=>{
    const {graph:g,panel,find,click,field,wandActions:a,ctx} = await openHarness();
    await click('[data-action="addCommitment"]');
    await click(save);
    assert.equal(g.commitments.size,2);
    field('content').value='收回旧地图';
    field('triggerItems').value='纸,笔,画,信,印,墨,票';
    await click(save);
    assert.equal(g.commitments.size,2);
    field('triggerItems').value='纸,笔';
    await click(save);
    assert.equal(g.commitments.size,3);
    assert.match(find(list).textContent,/收回旧地图/);
    await click(edit);
    field('content').value='不应保存';
    ctx.chat[9].swipe_id = 1;
    ctx.chat[9].mes = '另一条候选回复';
    await click(save);
    assert.equal(find(editor).hidden,true);
    assert.doesNotMatch(find(list).textContent,/不应保存/);
    await click('[data-tab="settings"]');
    const auto = find('[data-config-field="autoCommitments"]');
    const gap = find('[data-config-field="commitmentCooldown"]');
    assert.ok(auto.checked);
    assert.equal(gap.value,'5');
    gap.value='0';
    await panel.dispatch('change',gap);
    auto.checked=false;
    await panel.dispatch('change',auto);
    assert.equal(a.getState().settings.autoCommitments,false);
    assert.equal(a.getState().settings.commitmentCooldown,0);
});


test('召回日志标出本轮提问及近期指代的实际加分',async()=>{
    const {panel,wandActions:a,ctx} = await bootHarness();
    const logs = createMemoryLogStore({storage:null});
    logs.appendRecall(ctx.chatId, {
        triggerType:'normal', floor:3, speaker:actor, items:[
            {factId:'a', messageId:1, effectiveText:'钥匙', scoreBreakdown:{turnBoost:0.22}},
            {factId:'b', messageId:2, effectiveText:'账本', scoreBreakdown:{referenceBoost:0.08}}
        ]
    });
    a.getLogs = () => ({chatId:ctx.chatId,entries:logs.getLogs(ctx.chatId)});
    await panel.dispatch('click',panel.querySelector('[data-tab="logs"]'));
    const chips = panel.querySelectorAll('.egm-log-breakdown');
    assert.match(chips[0].textContent,/本轮提问\+0\.22/);
    assert.match(chips[1].textContent,/近期指代\+0\.08/);
});
