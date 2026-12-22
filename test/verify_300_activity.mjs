import test from 'node:test';
import assert from 'node:assert/strict';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {visibleCommitmentAt} from '../commitment_ledger.js';

const a='沈星',b='陆离',c='唐宁', user='林舟';
function setup(){
    const g=new Graph();
    for(const n of [a,b,c])g.registerNpc(n);
    g.bindPersona({name1:user,user_avatar:'u.png',chat:[{is_user:true,name:user}]});
    return g;
}
const load=g=>{const h=new Graph();h.deserialize(JSON.parse(JSON.stringify(g.serialize())));return h;};
const event=(i,extra={})=>({id:'e'+i,messageId:i,participants:[a,b,c],floorStamp:'s'+i,...extra});

test('近况只显示本人当时获知的版本，传言和后来验证的证据按获知楼排列，撤回、读档不泄漏',async()=>{
    const g=setup(), truth='沈星从信封中取出仓库钥匙。', rumor='信封中可能有两张船票。';
    await g.ingestEvent({event:event(1),facts:[{id:'key',content:truth,isSecret:true,importance:'milestone'}],
        epistemicGrants:[{factId:'key',npcId:a,sourceType:'ACTOR'}]});
    assert.ok(g.grantKnowledge({npcId:b,factId:'key',sourceNpc:a,sourceType:'RUMOR_FALSE',distortedContent:rumor,learnedAtMsg:4}));
    assert.deepEqual(g.getNpcActivity(b,2),[]);
    assert.deepEqual(g.getNpcActivity(c),[]);
    assert.deepEqual(g.getNpcActivity(g.activePersonaId),[]);
    assert.doesNotMatch(JSON.stringify(g.getNpcActivity(b)),/钥匙/);
    await g.ingestEvent({event:event(8)});
    assert.ok(g.grantKnowledge({npcId:b,factId:'key',sourceType:'WITNESS',learnedAtMsg:8,noticedCue:'从信封中取出仓库钥匙'}));
    const h=load(g);
    assert.doesNotMatch(JSON.stringify(h.getNpcActivity(b,7)),/钥匙/);
    const rows=h.getNpcActivity(b);
    assert.deepEqual(rows.map(r=>r.floor),[8]);
    assert.equal(rows[0].value,truth);
    assert.match(rows[0].label,/目击/);
    assert.equal(h.getNpcActivity(b,4)[0].value,rumor);
    h.rollbackFloor(8);
    assert.doesNotMatch(JSON.stringify(h.getNpcActivity(b)),/钥匙/);
    h.revokeKnowledge(b,'key');
    assert.deepEqual(h.getNpcActivity(b),[]);
});

test('个人档案、手工单向关系、目标与约定仍各自保留，未被告知的履约进度不会提前出现',async()=>{
    const g=setup();
    g.updateNpcProfile(a,{role:'北港医生',appearance:'短发'},{source:'manual',floor:1});
    g.updateNpcRelation(a,b,{stance:'警惕',trust:'尚未确定'},{floor:3,source:'manual'});
    g.updateNpcRelation(b,a,{stance:'敬重'},{floor:4,source:'manual'});
    const goal='沈星决定找回信件。';
    await g.ingestEvent({event:event(5)});
    assert.equal(g.recordStoryStates([{kind:'goal',content:goal,npcId:a}],'e5',0,goal),1);
    const quote='沈星答应明日送还铜钥匙。';
    await g.ingestEvent({event:event(6),facts:[{id:'promise',content:quote,isCore:true}],
        epistemicGrants:[{factId:'promise',npcId:a,sourceType:'ACTOR'}]});
    g.addCommitment({id:'return',content:quote,knowers:[a,b],quote,createdAtMsg:6,factId:'promise'});
    g.resolveCommitment('return',{floor:9,knowers:[b],status:'fulfilled'});
    const h=load(g),before=JSON.stringify(h.serialize());
    assert.equal(h.getNpcActivity(a).length,1);
    assert.equal(h.getNpcRelations(a)[0].stance,'警惕');
    assert.match(JSON.stringify(h.roleStatesAt(a)),/找回信件/);
    assert.equal(h.getNpcProfileAtFloor(a,1).role,'北港医生');
    const item=h.commitments.get('return');
    assert.equal(visibleCommitmentAt(h,item,a,9).status,'open');
    assert.equal(visibleCommitmentAt(h,item,b,9).status,'fulfilled');
    assert.equal(JSON.stringify(h.serialize()),before);
    h.rollbackFloor(5);
    assert.doesNotMatch(JSON.stringify(h.roleStatesAt(a)),/找回信件/);
});

test('对他人是否知情的判断只来自本人的历史，支持撤楼和撤销依据',async()=>{
    const g=setup();
    const text='陆离把蓝色信封交给沈星。';
    await g.ingestEvent({event:event(1),facts:[{id:'letter',content:text}],
        epistemicGrants:[{npcId:a,factId:'letter',sourceType:'ACTOR'}]});
    const claim='沈星以为唐宁不知道信封的事。';
    await g.ingestEvent({event:event(3)});
    assert.ok(g.recordBelief({npcId:a,targetNpcId:c,factId:'letter',observedAtMsg:3,sceneId:'e3',
        evidence:claim,stance:'unaware',source:'inline'},{participants:[a,b,c],text:claim}));
    assert.equal(g.beliefObservations[0].npcId,a);
    assert.deepEqual(g.getNpcActivity(c),[]);
    assert.doesNotMatch(JSON.stringify(g.getNpcActivity(a,1)),/唐宁/);
    const h=load(g);
    h.rollbackFloor(3);
    assert.deepEqual(h.getNpcActivity(a).map(r=>[r.floor,r.label,r.value]),[[1,'最近亲历',text]]);
    g.revokeKnowledge(a,'letter');
    assert.deepEqual(g.getNpcActivity(a),[]);
});

test('面板按楼层指纹读取本人原话，跳过思考、小结、私密块和不再匹配的回复',async()=>{
    const {bootHarness}=await import('./host_fixture.mjs');
    const {floorStamp}=await import('../floor_source.js');
    const chat=[1,2,3].map(n=>({name:'叙述者',is_user:false,swipe_id:0,mes:
        '<ta_plan>沈星说：“老夫来过'+n+'号仓库。”</ta_plan><ta_zh>沈星说：“在下见过第'+n+
        '张图。”<ta_inner>绝密线索</ta_inner></ta_zh><ta_record>摘要残留</ta_record>'}));
    const {graph:g,wandActions:ui,idxSandbox:env}=await bootHarness({chat});
    Object.assign(env.getSettings(),{includeTags:'ta_zh'});
    for(const [n,row] of chat.entries()){
        await g.ingestEvent({event:event(n,{floorStamp:floorStamp(row),swipe:0})});
    }
    g.updateNpcProfile(a,{role:'北港医生'},{floor:1,source:'manual'});
    assert.equal(ui.characterStory,undefined);
    const data=ui.inspectNpcProfileHistory(a);
    assert.equal(data.changes[0].value,'北港医生');
    assert.doesNotMatch(JSON.stringify(data),/摘要残留|绝密线索|仓库|在下/);
    chat[2].swipe_id++;
    assert.equal(env.selectedRoleReader(chat)(g.events.get('e2')),'');
});
