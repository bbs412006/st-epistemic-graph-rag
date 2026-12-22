import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { identityLinks, identityTimeline, isDisguise } from '../character_identity.js';

const mask='黑衣人', name='沈星', witness='陆离', guest='唐宁';
const reveal='陆离亲眼看见黑衣人摘下面具，认出他就是沈星。';
const roundtrip=g=>{ const copy=new Graph(); copy.deserialize(JSON.parse(JSON.stringify(g.serialize()))); return copy; };
async function story(g, floor, content, npc, sourceType, options={}) {
    await g.ingestEvent({
        event:{id:'scene'+floor,messageId:floor,participants:[npc,mask],trackedNpcs:[mask,name,guest,witness]},
        facts:[{id:'reveal'+floor,content,entities:[mask,name],isSecret:true}],
        epistemicGrants:[{npcId:npc,sourceType,factId:'reveal'+floor,quote:content}]
    },options);
}
test('身份揭晓按观察者和实际获知楼投影，转述不变亲眼，撤楼及换候选后退回', async()=>{
    let g=new Graph();
    await story(g,8,reveal,witness,'WITNESS',{identityProse:reveal});
    assert.equal(g.npcs.has(mask),true);
    assert.equal(g.resolveNpcId(mask),mask);
    assert.equal(identityLinks(g,witness,7).length,0);
    assert.equal(identityLinks(g,witness,8)[0].name,name);
    assert.equal(identityLinks(g,witness,8)[0].mask,mask);
    assert.equal(identityLinks(g,guest).length,0);
    assert.equal(identityLinks(g,'',8).length,1);
    assert.equal(g.grantKnowledge({npcId:guest,sourceType:'HEARSAY',factId:'reveal8',sourceNpc:witness,
        learnedAtMsg:12,distortedContent:'黑衣人就是沈星。'}),true);
    g=roundtrip(g);
    assert.equal(identityLinks(g,guest,11).length,0);
    assert.equal(identityLinks(g,guest,12)[0].floor,12);
    assert.equal(identityLinks(g,guest,12)[0].sourceType,'HEARSAY');
    const truth=identityTimeline(g,mask,8).find(row=>row.label==='身份揭晓');
    assert.ok(truth.value.includes(name) && truth.value.includes(witness));
    assert.ok(!truth.value.includes(guest));
    assert.ok(identityTimeline(g,name,12).some(row=>row.label==='身份揭晓' && row.value.includes('转述') && row.value.includes(guest)));
    g.rollbackFloor(12);
    assert.equal(identityLinks(g,guest).length,0);
    assert.equal(identityLinks(g,witness).length,1);
    g.switchSwipeBranch(8,0,1);
    assert.equal(identityLinks(g,witness).length,0);
    g=roundtrip(g);
    assert.ok(g.switchSwipeBranch(8,1,0));
    assert.equal(identityLinks(g,witness).length,1);
    g.revokeKnowledge(witness,'reveal8');
    assert.equal(identityLinks(g,witness).length,0);
});
test('假设、自述、传闻、伪引文及摘要不能全局揭晓身份，未说出的姓名不从实体补全', async()=>{
    assert.ok(isDisguise('蒙面人'));
    for(const text of ['黑衣人自称沈星。','陆离以为黑衣人就是沈星。','如果黑衣人就是沈星。','黑衣人不是沈星。','“黑衣人就是沈星。”','黑衣人就是沈星的弟弟。','沈星摘下面具，看见黑衣人。']) {
        const g=new Graph();
        await story(g,8,text,witness,'WITNESS');
        assert.equal(identityLinks(g,witness).length,0,text);
        assert.equal(identityLinks(g).length,0,text);
    }
    const g=new Graph();
    await story(g,8,'黑衣人就是沈星。',witness,'WITNESS',{identityProse:'陆离怀疑黑衣人就是沈星。'});
    assert.equal(identityLinks(g).length,0);
    const other=new Graph();
    await story(other,8,reveal,witness,'WITNESS');
    other.grantKnowledge({npcId:guest,sourceType:'HEARSAY',factId:'reveal8',sourceNpc:witness,learnedAtMsg:12,distortedContent:'黑衣人是个医生。'});
    assert.equal(identityLinks(other,guest).length,0);
    other.events.get('scene8').backfill={book:'总结'};
    assert.equal(identityLinks(other).length,0);
});
test('泛称仅在场景内消歧，跟踪名单不自动建路人档；自述只展示原话', async()=>{
    const g=new Graph();
    await g.ingestEvent({event:{id:'e',messageId:1,participants:['大叔',name],trackedNpcs:['大叔',mask,name]}},
        {identityProse:'沈星说：“我叫白鸢。”'});
    assert.deepEqual([...g.npcs.keys()],[name]);
    assert.ok(identityTimeline(g,name).some(x=>x.label==='自述' && x.value.includes('白鸢')));
    for(const floor of [1,2]){
        g.recordAliasCandidate(name,'白鸢',floor,{prose:'沈星说：“我叫白鸢。”'});
        g.recordAliasCandidate(name,'面具客',floor);
    }
    assert.equal(g.resolveNpcId('白鸢'),'白鸢');
    assert.equal(g.resolveNpcId('面具客'),'面具客');
    g.rollbackFloor(1);
    assert.deepEqual(identityTimeline(g,name),[]);
});
test('自动别名按有效证据降级、随分支恢复、截尾和删楼重排，手工确认不回退',()=>{
    let g=new Graph();
    g.registerNpc(name,name,['小沈']);
    for(const floor of [3,7,9])g.recordAliasCandidate(name,'白鸢',floor);
    g=roundtrip(g);
    g.rollbackFloor(9);
    assert.equal(g.resolveNpcId('白鸢'),name);
    g.switchSwipeBranch(7,0,1);
    assert.equal(g.resolveNpcId('白鸢'),'白鸢');
    assert.deepEqual(g.inspectNpcAliases(name).aliasCandidates[0].floors,[3]);
    g=roundtrip(g);
    g.shiftFloorsAfterDelete(2);
    assert.ok(g.switchSwipeBranch(6,1,0));
    assert.equal(g.resolveNpcId('白鸢'),name);
    g.truncateFromFloor(6);
    assert.equal(g.resolveNpcId('白鸢'),'白鸢');
    assert.deepEqual(g.inspectNpcAliases(name).aliasCandidates[0].floors,[2]);
    assert.ok(g.acceptAliasCandidate(name,'白鸢'));
    g.rollbackFloor(2);
    assert.equal(g.resolveNpcId('白鸢'),name);
    assert.equal(g.resolveNpcId('小沈'),name);
});
test('便携备份保留自述与自动别名证据，拒绝从不受支持的断言恢复授权',async()=>{
    const g=new Graph();
    await g.ingestEvent({event:{id:'e',messageId:1,participants:[name],trackedNpcs:[name]}},
        {identityProse:'沈星说：“我叫白鸢。”'});
    for (const floor of [2,5]) g.recordAliasCandidate(name,'小星',floor);
    g.recordAliasCandidate(name,'星星',5);
    g.rejectAliasCandidate(name,'旅客');
    await story(g,8,'黑衣人就是沈星。',witness,'WITNESS',{identityProse:'陆离怀疑黑衣人就是沈星。'});
    assert.equal(g.knowledgeAt(witness,'reveal8'),null);
    const {exportGraphJson,importGraphJson}=await import('../graph_io.js');
    const restored=new Graph();
    await importGraphJson(exportGraphJson(g),restored);
    assert.ok(restored.identityTimeline(name).some(x=>x.label==='自述' && x.value==='白鸢'));
    assert.equal(restored.resolveNpcId('小星'),name);
    assert.deepEqual(restored.inspectNpcAliases(name).aliasCandidates[0].floors,[5]);
    assert.equal(restored.recordAliasCandidate(name,'旅客',6).status,'rejected_before');
    assert.equal(restored.facts.get('reveal8').identityQuote,false);
    assert.equal(restored.grantKnowledge({npcId:witness,sourceType:'WITNESS',factId:'reveal8'}),false);
    restored.rollbackFloor(5);
    assert.equal(restored.resolveNpcId('小星'),'小星');
});
test('同楼仅修改正文时，重验自述和别名，不能照旧复用内联标记',async()=>{
    const {bootHarness}=await import('./host_fixture.mjs');
    const {floorStamp}=await import('../floor_source.js');
    const chat=[{is_user:true,name:'林舟',mes:'你叫什么名字？',swipe_id:0},{name:'雾港',is_user:false,mes:'',swipe_id:0}];
    const {graph:g,ctx,idxSandbox:env}=await bootHarness({chat});
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    Object.assign(env.getSettings(),{realtimeBuildMode:'inline',includeTags:'ta_zh',autoSeedProfileFromLore:false});
    const fact='沈星点了点头。';
    const delta={present:[name],trackedNpcs:[name],aliases:{[name]:['小星']},
        facts:[{id:'turn_nod',content:fact,entities:[name],quote:fact}],
        grants:[{npcId:name,factId:'turn_nod',sourceType:'ACTOR',quote:fact}]};
    const apply=async text=>{
        chat[1].mes='<ta_zh>'+fact+text+'</ta_zh><ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>';
        await env.parseAndApplyGraphMarkup(chat[1].mes,1,g,{rawChat:chat,stamp:floorStamp(chat[1])});
    };
    await apply('沈星说：“我叫小星。”');
    assert.equal(g.identityTimeline(name).find(row=>row.label==='自述')?.value,'小星');
    await apply('沈星说：“我叫白鸢。”');
    assert.equal(g.identityTimeline(name).find(row=>row.label==='自述')?.value,'白鸢');
    assert.equal(g.resolveNpcId('小星'),'小星');
});
test('仅在同一楼并列两个人名不能自动晋升，稳定昵称跨来源晋升后按回填证据撤回',()=>{
    const g=new Graph();
    g.registerNpc(name);
    for (const floor of [2,4]) {
        g.recordAliasCandidate(name,'白鸢',floor,{prose:'沈星把票交给白鸢。'});
        g.recordAliasCandidate(name,'小星',floor,{prose:'大家都叫沈星小星。',originEvent:'archive-'+floor});
    }
    assert.equal(g.resolveNpcId('白鸢'),'白鸢');
    assert.equal(g.resolveNpcId('小星'),name);
    g.recordAliasCandidate(name,'小星',6,{prose:'沈星的绰号是小星。'});
    g.rollbackFloor(4);
    assert.equal(g.resolveNpcId('小星'),name);
    g.rollbackFloor(6);
    assert.equal(g.resolveNpcId('小星'),'小星');
});
test('重名共享同一别名时只能同场唯一消歧，泛称和歧义称呼不能成为第三位角色',async()=>{
    const g=new Graph();
    for (const id of [witness,guest]) g.registerNpc(id,id,['小白','大叔']);
    await g.ingestEvent({event:{id:'group',messageId:2,participants:['小白','大叔'],trackedNpcs:['小白','大叔']}});
    assert.equal(g.npcs.size,2);
    assert.equal(g.resolveNpcId('小白',{contextNpcs:[witness]}),witness);
    assert.equal(g.resolveNpcId('大叔',{contextNpcs:[guest]}),guest);
});
test('简写揭晓只能来自同一句同一对身份，保留实际原句；不能凭新增观察者偷换证人',async()=>{
    const g=new Graph(),short='黑衣人就是沈星。';
    await story(g,8,short,witness,'WITNESS',{identityProse:reveal});
    assert.equal(g.identityLinks(witness,8)[0]?.name,name);
    const {exportGraphJson,importGraphJson}=await import('../graph_io.js');
    const restored=new Graph();
    await importGraphJson(exportGraphJson(g),restored);
    const item=restored.identityTimeline(mask).find(row=>row.label==='身份揭晓');
    assert.ok(item.quote.includes('陆离亲眼看见'));
    for(const wrong of ['唐宁亲眼看见黑衣人摘下面具，认出他就是沈星。','沈星摘下面具，原来是黑衣人。']) {
        const other=new Graph();
        await story(other,8,reveal,witness,'WITNESS',{identityProse:wrong});
        assert.equal(other.identityLinks(witness,8).length,0);
    }
});
test('模型漏标秘密或把知情者错列为当事人时，身份也只给原句明示的观察者与本人',async()=>{
    const g=new Graph(), people=[mask,name,witness,guest];
    const rejected=await g.ingestEvent({
        event:{id:'scene',messageId:8,participants:people,trackedNpcs:people},
        facts:[{id:'unmask',content:reveal,entities:[mask,name]}],
        epistemicGrants:[{npcId:witness,sourceType:'WITNESS'},{npcId:mask,sourceType:'ACTOR'},
            {npcId:guest,sourceType:'WITNESS'},{npcId:guest,sourceType:'ACTOR'}].map(g=>({...g,factId:'unmask',quote:reveal}))
    },{identityProse:reveal+'唐宁走出房间。'});
    assert.equal(g.facts.get('unmask').isSecret,true);
    assert.equal(g.identityLinks(witness).length,1);
    assert.equal(g.identityLinks(mask).length,1);
    assert.equal(g.identityLinks(guest).length,0);
    assert.equal(g.knowledgeAt(guest,'unmask'),null);
    assert.equal(rejected.length,2);
});
