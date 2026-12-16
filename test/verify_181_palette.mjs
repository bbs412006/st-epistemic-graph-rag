import assert from 'node:assert/strict';
import test from 'node:test';
import {bootHarness} from './host_fixture.mjs';

const actor = '沈星', other = '陆离';
const npcList = '[data-wb="npcCommitmentsList"]';
const personal = '[data-wb="personaCommitments"]';

async function fixture() {
    const h = await bootHarness({chat:Array.from({length:10}, (_,i) =>
        ({name:actor, mes:'第'+i+'楼', is_user:false}))});
    const {graph:g, ctx, panel, wandActions:actions} = h;
    Object.assign(ctx, {name1:'林舟', user_avatar:'lin.png', async saveMetadata(){}});
    g.registerNpc(actor);
    g.registerNpc(other);
    const persona = actions.inspectRelations().centerId;
    const find = selector => panel.querySelector(selector);
    const click = async selector => {
        const el = find(selector);
        assert.ok(el && !el.disabled, selector);
        await panel.dispatch('click',el);
    };
    const open = async () => {
        await click('[data-tab="memories"]');
        await click('[data-action="selectNpc"][data-npc-id="沈星"]');
    };
    return {...h, g, actions, persona, find, click, open};
}

test('仅已兑现的约定和已揭晓的线索盖章，部分履行、取消及失约保留原标记',async()=>{
    const {g,find,open} = await fixture();
    for (const status of ['open','progress','partial','fulfilled','cancelled','breached']) {
        const c = g.addCommitment({id:status, content:'归还物品 '+status, knowers:[actor], createdAtMsg:1});
        if (status !== 'open') assert.ok(g.resolveCommitment(c.id,{status,floor:2}));
    }
    const facts = ['partial','resolved'].map(status => ({
        id:'letter_'+status,content:'来信的署名 '+status,narrative:{key:'来信'+status,status,importance:3}
    }));
    await g.ingestEvent({event:{id:'letters',messageId:3,participants:[actor]},facts,
        epistemicGrants:facts.map(f=>({npcId:actor,factId:f.id,sourceType:'WITNESS'}))});
    await open();
    const rows = find(npcList);
    assert.equal(rows.querySelector('.egm-follow-closed').open,false);
    assert.equal(rows.querySelectorAll('.egm-follow-stamp').length,2);
    const clue = rows.querySelector('[data-fact-id="letter_partial"]').closest('.egm-follow-entry');
    assert.equal(clue.dataset.memoryKind,'witness');
    for (const [status,label] of [['fulfilled','已兑现'],['resolved','已揭晓']]) {
        const stamp = rows.querySelector('.egm-follow-closed [data-follow-status="'+status+'"] .egm-follow-stamp');
        assert.equal(stamp?.textContent.trim(),label,status);
    }
    for (const label of ['待兑现','进行中','部分履行','已取消','已失约','部分揭晓']) {
        assert.ok(rows.textContent.includes(label),label);
    }
});

test('本人兑现后自动展开，重开去印，主角活动数和其他角色的约定按各自视角更新',async()=>{
    const {g,actions,persona,find,click,open} = await fixture();
    const add = (id,content,knowers) => g.addCommitment({id,content,knowers,createdAtMsg:1});
    add('key','归还藏书室的钥匙',[persona,actor,other]);
    add('private','私下交付密函',[actor]);
    assert.ok(g.resolveCommitment('private',{status:'fulfilled',floor:3}));
    const count = () => actions.getState().inspector.persona.memoryCount;
    const status = npcId => g.listCommitments({npcId}).find(c=>c.id==='key').status;
    const key = selector => selector+' [data-action="resolveCommitment"][data-cmt-id="key"]';
    const stamp = selector => find(key(selector)).closest('.egm-follow-entry').querySelector('.egm-follow-stamp');
    await open();
    assert.equal(find(npcList+' .egm-follow-closed').open,false);
    assert.equal(count(),1);
    await click(key(npcList));
    assert.equal(find(npcList+' .egm-follow-closed').open,true);
    assert.equal(stamp(npcList)?.textContent.trim(),'已兑现');
    assert.equal(status(actor),'fulfilled');
    assert.equal(status(persona),'open');
    assert.equal(count(),1);
    await click('[data-action="selectPersona"]');
    assert.doesNotMatch(find(personal).textContent,/密函|已兑现/);
    assert.equal(stamp(personal),null);
    await click(key(personal));
    assert.equal(count(),0);
    assert.equal(find(personal+' .egm-follow-closed').open,true);
    assert.equal(stamp(personal)?.textContent.trim(),'已兑现');
    assert.equal(status(other),'open');
    assert.doesNotMatch(find(personal).textContent,/密函/);
    await click(personal+' [data-action="editCommitment"][data-cmt-id="key"]');
    assert.equal(find('[data-cmt-field="status"]').value,'fulfilled');
    await click('[data-action="cancelCommitment"]');
    await click(key(personal));
    assert.equal(count(),1);
    assert.equal(stamp(personal),null);
    assert.equal(status(actor),'fulfilled');
    await click('[data-action="selectNpc"][data-npc-id="沈星"]');
    assert.equal(stamp(npcList)?.textContent.trim(),'已兑现');
    await click(key(npcList));
    assert.equal(stamp(npcList),null);
    assert.equal(status(actor),'open');
});

test('个人记忆、矩阵两种视图和召回日志使用同一分类，混合共知不冒充个人亲历',async()=>{
    const {g,ctx,idxSandbox:env,actions,persona,find,panel,click,open} = await fixture();
    const kinds = {
        actor:'ACTOR', witness:'WITNESS', hearsay:'HEARSAY', inferred:'INFERRED',
        secret:'WITNESS', rumor:'RUMOR_FALSE', conflict:'ACTOR'
    };
    const facts = Object.keys(kinds).map(id => ({id,content:'档案记录 '+id,isSecret:id==='secret'}));
    await g.ingestEvent({event:{id:'archives',messageId:1,participants:[actor,other]},facts});
    for (const [id,sourceType] of Object.entries(kinds)) {
        assert.ok(g.grantManualKnowledge(actor,id,{sourceType,learnedAtMsg:1}));
    }
    assert.ok(g.grantKnowledge({npcId:actor,factId:'conflict',sourceType:'RUMOR_FALSE',
        sourceNpc:other,distortedContent:'旧档案已被销毁',learnedAtMsg:2}));
    assert.ok(g.grantManualKnowledge(other,'actor',{sourceType:'WITNESS',learnedAtMsg:1}));
    assert.ok(g.grantPersonaKnowledge(persona,'secret',{sourceType:'ACTOR',learnedAtMsg:1}));
    await open();
    for (const kind of Object.keys(kinds)) {
        assert.equal(find('.egm-memory-card[data-fact-card="'+kind+'"]').dataset.memoryKind,kind);
    }
    await click('[data-action="selectPersona"]');
    assert.equal(find('.egm-persona-record[data-fact-card="secret"]').dataset.memoryKind,'secret');
    await click('[data-tab="matrix"]');
    for (const view of ['cards','table']) {
        await click('[data-action="setMatrixView"][data-matrix-view="'+view+'"]');
        for (const kind of Object.keys(kinds)) {
            const cell = find('[data-action="matrixCell"][data-npc-id="沈星"][data-fact-id="'+kind+'"]');
            assert.equal(cell.dataset.memoryKind,kind,view+' '+kind);
        }
        const witness = find('[data-action="matrixCell"][data-npc-id="陆离"][data-fact-id="actor"]');
        assert.equal(witness.dataset.memoryKind,'witness');
        if (view==='cards') {
            assert.ok(!['actor','witness'].includes(witness.closest('.egm-mx-card').dataset.memoryKind));
        } else {
            const unknown = find('[data-action="openMatrixGrant"][data-npc-id="陆离"][data-fact-id="secret"]');
            assert.equal(unknown.dataset.memoryKind,'other','不能将未知格标为知晓秘密');
        }
    }
    const items = actions.inspectNpc(actor).items.map(item=>({
        factId:item.factId, messageId:1, effectiveText:item.content, sourceType:item.sourceType,
        npcId:actor, emitted:true, conflictRumor:item.conflictRumor
    }));
    const shared = {...items.find(it=>it.factId==='actor'),sharedNpcs:[actor,other],effectiveText:'共同见证'};
    const logged = env.recordRecallLog(ctx.chatId,{isSceneMode:true,sceneNpcs:[actor,other],floor:3,
        items:[...items,shared],historicalItems:[{...shared,sharedNpcs:[],sourceType:'HEARSAY',effectiveText:'旧版证词'}]});
    assert.ok(logged);
    const saved = actions.getLogs().entries.find(entry=>entry.id===logged.id);
    assert.equal(saved.items.find(item=>item.factId==='secret').isSecret,true);
    const disputed = saved.items.find(item=>item.factId==='conflict');
    assert.equal(disputed.hasConflict,true);
    assert.equal(disputed.conflictRumor,undefined,'日志只需存分类标记，不能复制冲突证词');
    // A subsequent author edit must not recolor the original generation.
    assert.ok(g.updateFact('secret',{isSecret:false}));
    await click('[data-tab="logs"]');
    const rendered = panel.querySelectorAll('.egm-log-fact');
    const kindOf = text => rendered.find(row=>row.querySelector('.egm-log-fact-text').textContent===text)?.dataset.memoryKind;
    for (const fact of facts) assert.equal(kindOf(fact.content),fact.id,'日志 '+fact.id);
    assert.equal(kindOf('共同见证'),'other');
    assert.equal(kindOf('旧版证词'),'hearsay');
});

test('召回实时沙盒沿用秘密配色，模拟不增加次数',async()=>{
    const {g, actions, click, find, open} = await fixture();
    await g.ingestEvent({
        event:{id:'cabin',messageId:1,participants:[actor]},
        facts:[{id:'ticket',content:'船票背面的暗号是月桂。',isSecret:true}],
        epistemicGrants:[{npcId:actor,factId:'ticket',sourceType:'ACTOR'}]
    });
    await open();
    await click('[data-tab="logs"]');
    find('[data-pg="speaker"]').value=actor;
    find('[data-pg="query"]').value='船票背面的暗号是什么？';
    await click('[data-action="runPlayground"]');
    const row = find('[data-pg="result"] .egm-pg-item');
    assert.equal(row?.dataset.memoryKind,'secret');
    assert.match(row.textContent,/秘密.*月桂/);
    assert.equal(actions.inspectNpc(actor).items[0].recallCount,0);
});
