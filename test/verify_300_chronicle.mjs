import test from 'node:test';
import assert from 'node:assert/strict';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {characterChronicle, characterVoice, characterVoiceHint} from '../character_chronicle.js';

const a='沈星',b='陆离',c='唐宁', user='林舟';
function setup(){
    const g=new Graph();
    for(const n of [a,b,c])g.registerNpc(n);
    g.bindPersona({name1:user,user_avatar:'u.png',chat:[{is_user:true,name:user}]});
    return g;
}
const load=g=>{const h=new Graph();h.deserialize(JSON.parse(JSON.stringify(g.serialize())));return h;};
const event=(i,extra={})=>({id:'e'+i,messageId:i,participants:[a,b,c],floorStamp:'s'+i,...extra});

test('年表只显示本人当时获知的版本，传言和后来验证的证据按获知楼排列，撤回、读档不泄漏',async()=>{
    const g=setup(), truth='沈星从信封中取出仓库钥匙。', rumor='信封中可能有两张船票。';
    await g.ingestEvent({event:event(1),facts:[{id:'key',content:truth,isSecret:true,importance:'milestone'}],
        epistemicGrants:[{factId:'key',npcId:a,sourceType:'ACTOR'}]});
    assert.ok(g.grantKnowledge({npcId:b,factId:'key',sourceNpc:a,sourceType:'RUMOR_FALSE',distortedContent:rumor,learnedAtMsg:4}));
    assert.deepEqual(characterChronicle(g,b,2),[]);
    assert.deepEqual(characterChronicle(g,c),[]);
    assert.deepEqual(characterChronicle(g,g.activePersonaId),[]);
    assert.doesNotMatch(JSON.stringify(characterChronicle(g,b)),/钥匙/);
    await g.ingestEvent({event:event(8)});
    assert.ok(g.grantKnowledge({npcId:b,factId:'key',sourceType:'WITNESS',learnedAtMsg:8,noticedCue:'从信封中取出仓库钥匙'}));
    const h=load(g);
    assert.doesNotMatch(JSON.stringify(characterChronicle(h,b,7)),/钥匙/);
    const rows=characterChronicle(h,b);
    assert.deepEqual(rows.map(r=>r.floor),[8,4]);
    assert.equal(rows[0].value,truth);
    assert.match(rows[0].label,/核实/);
    assert.equal(rows[1].value,rumor);
    assert.doesNotMatch(rows[1].quote,/钥匙/);
    h.rollbackFloor(8);
    assert.doesNotMatch(JSON.stringify(characterChronicle(h,b)),/钥匙/);
    h.revokeKnowledge(b,'key');
    assert.deepEqual(characterChronicle(h,b),[]);
});

test('年表聚合个人档案、手工单向关系、目标、转折与约定，未被告知的履约进度不会提前出现',async()=>{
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
    const rows=characterChronicle(h,a);
    assert.equal(rows.filter(r=>r.floor===6).length,1);
    assert.match(rows[0].label,/约定/);
    assert.ok(rows.every((r,i)=>!i||r.floor<=rows[i-1].floor));
    assert.match(rows.find(r=>r.floor===3).value,/陆离.*警惕/);
    assert.match(rows.find(r=>r.floor===5).value,/找回信件/);
    assert.ok(rows.some(r=>r.floor===1 && r.value.includes('北港医生')));
    assert.doesNotMatch(JSON.stringify(rows),/敬重|兑现/);
    assert.match(JSON.stringify(characterChronicle(h,b)),/兑现/);
    assert.equal(JSON.stringify(h.serialize()),before);
    h.rollbackFloor(5);
    assert.doesNotMatch(JSON.stringify(characterChronicle(h,a)),/找回信件/);
});

test('只归纳当前本人跨楼的独立原句，对主角的称呼按对象区分，模型只收到有限词表',async()=>{
    const g=setup(), lines=['在下有一事相求','在下会守住仓库','在下想去码头'];
    for(const i of [1,2,3])await g.ingestEvent({event:event(i)});
    const read=e=>'沈星对林舟说：“小友，'+lines[e.messageId-1]+'，罢了。”';
    assert.equal(characterVoiceHint(g,a,2,read),'');
    const hint=characterVoiceHint(g,a,3,read);
    assert.match(hint,/在下/);
    assert.match(hint,/小友/);
    assert.match(hint,/罢了/);
    assert.doesNotMatch(hint,/仓库|码头|林舟/);
    assert.ok(characterVoice(g,a,3,read).every(row=>row.floor===3&&row.quote.includes('沈星')));
    assert.equal(characterVoiceHint(g,b,3,read),'');
    const other=e=>read(e).replace('林舟','陆离');
    assert.doesNotMatch(characterVoiceHint(g,a,3,other),/小友/);
    g.rollbackFloor(2);
    assert.equal(characterVoiceHint(g,a,3,read),'');
});

test('同句重放、转述、模仿、摘要、失效分支、冒名与未核实来源不生成口吻',async()=>{
    const g=setup();
    for(const i of [1,2,3])await g.ingestEvent({event:event(i)});
    const line=i=>'沈星说：“在下要去第'+i+'号码头。”';
    for(const read of [null,()=>'',()=>line(1),e=>'他学着'+line(e.messageId),
        e=>'唐宁说：“'+line(e.messageId)+'”',e=>'“'+line(e.messageId)+'”',
        e=>'据传，'+line(e.messageId), e=>'沈星说：“在下雨了，路过第'+e.messageId+'号码头。”',
        e=>'<ta_record>'+line(e.messageId)+'</ta_record>',e=>line(e.messageId).replace('沈星','女沈星')]){
        assert.equal(characterVoiceHint(g,a,4,read),'',String(read));
    }
    const read=e=>line(e.messageId);
    assert.match(characterVoiceHint(g,a,4,read),/在下/);
    for(const extra of [{partialDelta:true},{sourceDeleted:true},{npcRepair:{}},{backfill:{book:'summary'}},{participants:[b]}]){
        g.events.set('e3',event(3,extra));
        assert.equal(characterVoiceHint(g,a,4,read),'');
    }
    assert.equal(characterVoiceHint(g,a,400,read),'');
});

test('口吻接受有原文指纹的回填，排除内嵌故事，限定最近十二个有效登场楼',async()=>{
    const g=setup();
    for(let i=0;i<20;i++)await g.ingestEvent({event:event(i,{floorStamp:null,backfill:{refs:[[i,'b'+i]]}})});
    let reads=0;
    const line=e=>'沈星说：“在下要去第'+e.messageId+'号码头。”';
    const rows=characterVoice(g,a,21,e=>{reads++;return line(e)});
    assert.equal(reads,12);
    assert.equal(rows[0].floor,19);
    assert.equal(rows[0].value,'在下');
    assert.deepEqual(characterVoice(g,a,20,e=>'陆离说：「从前。'+line(e)+'」'),[]);
    assert.deepEqual(characterVoice(g,a,20,e=>'“从前。沈星说：「在下要去第'+e.messageId+'号码头。」”'),[]);
    assert.deepEqual(characterVoice(g,a,20,e=>line(e).repeat(4).replaceAll(/[0-9]+/g,'五')),[]);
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
    assert.ok(characterChronicle(g,a).some(r=>r.value===claim));
    assert.deepEqual(characterChronicle(g,c),[]);
    assert.ok(!characterChronicle(g,a,1).some(r=>r.value===claim));
    const h=load(g);
    h.rollbackFloor(3);
    // Undoing the later judgment leaves the ordinary firsthand event.
    assert.deepEqual(characterChronicle(h,a).map(r=>[r.floor,r.label,r.value]),[[1,'亲历',text]]);
    g.revokeKnowledge(a,'letter');
    assert.deepEqual(characterChronicle(g,a),[]);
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
    const result=ui.characterStory(a);
    assert.deepEqual(result.voice.map(r=>r.value),['在下']);
    assert.equal(result.voice[0].floor,2);
    assert.ok(result.timeline.some(r=>r.floor===1&&r.value.includes('北港医生')));
    assert.doesNotMatch(JSON.stringify(result),/摘要残留|绝密线索|仓库/);
    chat[2].swipe_id++;
    assert.deepEqual(ui.characterStory(a).voice,[]);
});
