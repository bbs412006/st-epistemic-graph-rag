import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { applyCommitmentChanges } from '../commitment_extraction.js';

const a = '沈星', b = '陆离', outsider = '陈岚';
const offer = {id:'c1', action:'add', content:'明晚到渡口交付密信', knowers:[a,b], withNpcs:[b],
    triggerTime:'明晚', triggerLocation:'渡口', triggerItems:['密信'], quote:'沈星与陆离约定明晚到渡口交付密信。'};
const deliver = {id:'c1', action:'fulfill', knowers:[a], quote:'沈星将密信交给了信使。'};
const move = {id:'c1', action:'reschedule', knowers:[a], triggerTime:'后天', quote:'沈星将渡口交付密信的约定改到后天。'};
function setup() {
    const g = new LongTermEpistemicGraph();
    for (const name of [a,b,outsider]) g.registerNpc(name);
    const apply = (floor, change, opts={}) => applyCommitmentChanges(g, [change], {
        floor, storyTime:'第'+floor+'天 08:00', contextNpcs:[a,b], prose:change.quote,
        resolvePerson:n => g.resolvePersonaId(n, floor) || (g.npcs.has(n) ? n : ''), ...opts
    });
    const row = (npcId='',atFloor=Infinity) => g.listCommitments({npcId, atFloor}).find(c=>c.id==='c1');
    return {g, apply, row};
}

test('原句建立约定，拒绝伪造和提议，旧内联 add 保留兼容', () => {
    const {g,apply,row} = setup();
    for (const quote of ['沈星与陆离约定明晚到渡口交付密信吗？','假如沈星与陆离约定明晚到渡口交付密信。',
        '沈星没有答应明晚到渡口交付密信。','沈星提议明晚到渡口交付密信，陆离尚未同意。','沈星答应归还铜钥匙。'])
        assert.equal(apply(1,{...offer,quote}),0,quote);
    assert.equal(apply(1,offer,{prose:'沈星去渡口了。'}),0);
    assert.equal(apply(1,{...offer,knowers:['未知']}),0);
    assert.equal(apply(1,{...offer,knowers:[a,b,outsider]}),1);
    assert.deepEqual(row().knowers,[a,b]);
    assert.equal(apply(2,{...offer,id:'repeated'}),0);
    assert.equal(apply(2,{...offer,action:'invented'}),0);
    assert.equal(g.commitments.size,1);
    const old = {content:'明天到渡口',knowers:[a],withNpcs:[outsider]};
    assert.equal(apply(2,old,{source:'backfill'}),0);
    assert.equal(apply(2,old),1);
    assert.equal(g.listCommitments({npcId:outsider}).length,0);
});

test('声称完成须有行动证据，含否定、重提、计划、假设、重复和截断引文均不能结清', () => {
    const {apply,row} = setup();
    assert.equal(apply(1,offer),1);
    for (const quote of ['','沈星说还没交付密信。','沈星回忆起已交付密信的情景。','沈星答应交付密信。',
        '沈星假装已经交付密信。','沈星正在交付密信。','沈星计划在渡口交付密信。','沈星准备把密信交给信使。',
        '沈星只交付了一半密信。','沈星如约来到了渡口。','沈星交付了铜钥匙。','沈星只是提到交付密信的约定。'])
        assert.equal(apply(2,{...deliver,quote}),0,quote);
    assert.equal(apply(2,deliver,{prose:'如果'+deliver.quote}),0);
    assert.equal(apply(2,{...deliver,quote:deliver.quote.slice(0,-1)},{prose:deliver.quote.slice(0,-1)+'吗？'}),0);
    assert.equal(apply(2,{...deliver,id:'wrong'}),0);
    assert.equal(row().status,'open');
    assert.equal(apply(2,deliver),1);
    assert.equal(apply(2,deliver),0);
    assert.equal(row(a).status,'fulfilled');
    assert.equal(row(b).status,'open');
    assert.equal(row('',1).status,'open');
});

test('省略编号时依知情人、对象及原文核对，重复编号和含混描述均不误结清', () => {
    const {g,apply,row} = setup();
    for (const who of [a,b]) {
        assert.equal(apply(1,{action:'add',id:'c1',content:who+'在渡口见面',knowers:[who],
            quote:who+'约定在渡口见面。'}),1);
    }
    assert.equal(g.commitments.size,2);
    const meeting = {action:'fulfill',content:'在渡口见面',knowers:[b],withNpcs:[b],quote:'陆离如约在渡口见面了。'};
    assert.equal(apply(2,{...meeting,id:'c1'}),0);
    assert.equal(apply(2,meeting),1);
    assert.equal(row().status,'open');
    assert.equal(g.listCommitments({npcId:b})[0].status,'fulfilled');
    for (const item of ['密信','铜钥匙']) {
        assert.equal(apply(3,{...offer,id:'',content:'渡口交付'+item,triggerItems:[item],
            quote:'沈星与陆离约定明晚到渡口交付'+item+'。'}),1);
    }
    assert.equal(apply(4,{action:'fulfill',content:'渡口交付',knowers:[a],quote:'沈星已在渡口交付完毕。'}),0);
    assert.equal(apply(4,{...deliver,id:'',content:'渡口交付密信'}),1);
    assert.equal(g.listCommitments().find(c=>c.content.includes('铜钥匙')).status,'open');
});

test('改期、进展、部分履行均沿用原约，重复提交幂等，改期时间以改期当天为准', () => {
    const {g,apply,row}=setup();
    assert.equal(apply(1,offer),1);
    assert.equal(apply(2,{...move,triggerTime:'另一天'}),0);
    assert.equal(apply(2,move),1);
    assert.equal(apply(2,move),0);
    assert.equal(row().triggerTime,'后天');
    assert.equal(row().createdStoryTime,'第2天 08:00');
    assert.equal(row().content,'后天到渡口交付密信');
    assert.equal(row(b).triggerTime,'明晚');
    assert.equal(apply(3,{...deliver,action:'progress',quote:'沈星动身赶往渡口。'}),1);
    assert.equal(row().status,'progress');
    const half = {...deliver,action:'partial',quote:'沈星交付了第一批密信。'};
    assert.equal(apply(4,half),1);
    assert.equal(apply(4,half),0);
    assert.equal(row().status,'partial');
    assert.equal(apply(5,deliver),1);
    assert.equal(g.commitments.size,1);
    assert.equal(g.commitments.get('c1').history.length,5);
    g.rollbackFloor(5);
    assert.equal(row().status,'partial');
});

test('告知只同步有明确证据的接收者，反向转告、过期传话和删去依据均不泄漏', () => {
    const {g,apply,row}=setup();
    assert.equal(apply(1,offer),1);
    assert.equal(apply(2,move),1);
    const tell = {action:'inform',id:'c1',knowers:[b,outsider],quote:'沈星告诉陆离，渡口交付密信的约定改到后天。'};
    for (const quote of ['沈星没有告诉陆离，约定改到后天。','沈星告诉陆离，约定改到明晚。',
        '陆离告诉陈岚，约定改到后天。','陆离告诉沈星，约定改到后天。'])
        assert.equal(apply(3,{...tell,quote}),0,quote);
    assert.equal(apply(3,tell),1);
    assert.equal(apply(3,tell),0);
    assert.equal(row(b).triggerTime,'后天');
    assert.equal(row(outsider),undefined);
    g.rollbackFloor(2);
    assert.equal(row(b).triggerTime,'明晚');
    assert.equal(apply(4,deliver),1);
    assert.equal(row(b).status,'open');
    assert.equal(apply(5,{...tell,quote:'沈星告诉陆离，密信已经交付。'}),1);
    assert.equal(row(b).status,'fulfilled');
});

test('明确作废与违约分开记录，未到、迟到、过期均不直接判定失约', () => {
    for (const [action,status,quote] of [['cancel','cancelled','沈星取消了交付密信的约定。'],
        ['breach','breached','沈星违约，私自扣下了密信。']]) {
        const {apply,row}=setup();
        assert.equal(apply(1,offer),1);
        for (const q of ['沈星没有取消交付密信的约定。','沈星还没有到渡口。','沈星到渡口时已过交付密信的时间。'])
            assert.equal(apply(2,{...deliver,action,quote:q}),0,q);
        assert.equal(apply(3,{...deliver,action,quote}),1);
        assert.equal(row().status,status);
        assert.equal(row(b).status,'open');
    }
});

test('回填绑定本楼真实事实及个人获知权限，重复处理同一证据不扩权',async()=>{
    const {g,apply,row}=setup();
    await g.ingestEvent({event:{id:'ev1',messageId:1,participants:[a,b]},
        facts:[{id:'stored',content:offer.quote}],epistemicGrants:[{npcId:a,factId:'stored',sourceType:'ACTOR'}]});
    const opts = {source:'backfill', factIds:new Map([['f1','stored']])};
    const change = {...offer,factId:'f1'};
    assert.equal(apply(1,offer,opts),0);
    assert.equal(apply(1,{...change,quote:''},opts),0);
    assert.equal(apply(1,{...change,factId:'invalid'},opts),0);
    assert.equal(apply(2,change,opts),0);
    assert.equal(apply(1,change,opts),1);
    assert.equal(apply(1,change,opts),0);
    assert.equal(row().factId,'stored');
    assert.deepEqual(row().knowers,[a]);
    assert.equal(row().source,'backfill');
});

test('双人对话明确你我可核对，群像无姓名时不可扩散',()=>{
    const {g,apply,row}=setup();
    const p=g.bindPersona({name1:'林舟',user_avatar:'lin.png',chat:[]});
    const people=[a,'user'];
    assert.equal(apply(1,{id:'c1',content:'归还铜钥匙',knowers:people,quote:'沈星向林舟承诺归还铜钥匙。'}),1);
    const line = {...deliver,knowers:people,quote:'我把铜钥匙还给你了。'};
    assert.equal(apply(2,line,{contextNpcs:[a,b]}),0);
    assert.equal(apply(2,line,{contextNpcs:[a]}),1);
    assert.equal(row(p.id).status,'fulfilled');
    assert.equal(row(a).status,'fulfilled');
});

test('旁及未获悉的人不自动知情，同楼先订约后改期，整楼重放不再新增',()=>{
    const {g,apply,row}=setup();
    const signed={...offer,knowers:[a,b,outsider],quote:'陈岚不在场，沈星与陆离约定明晚到渡口交付密信。'};
    for (let i=0;i<2;i++) {
        assert.equal(apply(1,signed),1-i);
        assert.equal(apply(1,move),1-i);
    }
    assert.equal(g.commitments.size,1);
    assert.equal(row().triggerTime,'后天');
    assert.equal(row(outsider),undefined);
    assert.equal(apply(2,{...deliver,action:'cancel',quote:'沈星准备取消后天交付密信的约定。'}),0);
    assert.equal(apply(2,{...deliver,action:'cancel',quote:'沈星取消了后天交付密信的约定。'}),1);
});

test('部分履行与尚未履行的余项可以写在同一句里',()=>{
    const {apply,row}=setup();
    assert.equal(apply(1,offer),1);
    const quote='沈星交付了第一批密信，另一批尚未交付。';
    assert.equal(apply(2,{...deliver,quote}),0);
    assert.equal(apply(2,{...deliver,action:'partial',quote}),1);
    assert.equal(row().status,'partial');
});

test('真实内联和后台建图沿用同一履约编号，摘要不能代替正文，删楼恢复各自所知', async()=>{
    const {bootHarness}=await import('./host_fixture.mjs');
    const {idxSandbox:env}=await bootHarness();
    const g=new LongTermEpistemicGraph();
    const delta = change => ({
        present:change.knowers,
        facts:[{id:'f1',content:change.quote}],
        grants:change.knowers.map(npcId=>({npcId,sourceType:'ACTOR',factId:'f1',quote:change.quote})),
        commitments:[{...change,factId:'f1'}]
    });
    const block = (change,body=change.quote) => '<ta_zh>'+body+'</ta_zh><ta_graph_delta>'+JSON.stringify(delta(change))+'</ta_graph_delta>';
    const chat = [];
    const apply = async (i,mes, silent=null)=>{
        chat[i]={name:'旁白',mes,is_user:false};
        const report={}, options={rawChat:chat,report};
        if (silent) await env.applyDeltaPayloadToGraph(delta(silent),i,g,{...options,silent:true,sourceText:mes});
        else await env.parseAndApplyGraphMarkup(mes,i,g,options);
        return report.commitmentUpdatedCount || 0;
    };
    assert.equal(await apply(0,block(offer)),1);
    assert.equal(await apply(1,block(deliver,'沈星等在岸边。<ta_record>'+deliver.quote+'</ta_record>')),0);
    assert.equal(await apply(2,deliver.quote,deliver),1);
    assert.equal(g.commitments.size,1);
    assert.equal(g.listCommitments({npcId:a})[0].status,'fulfilled');
    assert.equal(g.listCommitments({npcId:b})[0].status,'open');
    g.rollbackFloor(2);
    assert.equal(g.listCommitments({npcId:a})[0].status,'open');
});

test('私人改期绝不能借另一人的进度流入其版本，删去改期楼也不残留私有地点',()=>{
    const {g,apply,row}=setup();
    assert.equal(apply(1,offer),1);
    const change={...move,triggerLocation:'秘密阁楼',triggerTime:'',quote:'沈星将渡口交付密信的约定改在秘密阁楼。'};
    assert.equal(apply(2,change),1);
    assert.equal(apply(3,{...deliver,id:'#c1',action:'progress',knowers:[b],quote:'陆离开始筹备交付密信。'}),1);
    assert.equal(row(a).triggerLocation,'秘密阁楼');
    assert.equal(row(b).status,'progress');
    assert.equal(row(b).triggerLocation,'渡口');
    assert.doesNotMatch(JSON.stringify(row(b)),/秘密阁楼/);
    assert.doesNotMatch(g.buildEpistemicPrompt({npcId:b,queryContext:{currentMsgId:4,currentLocation:'渡口'}}),/秘密阁楼/);
    g.shiftFloorsAfterDelete(2);
    assert.equal(row().triggerLocation,'渡口');
    assert.doesNotMatch(JSON.stringify(g.commitments.get('c1')),/秘密阁楼/);
    assert.equal(row(b).status,'progress');
});

test('确认真实的交付转述方可结束听者的待办，传错、只听到一部分或撤销转述则不生效',async()=>{
    for (const [type,heard,ok] of [['HEARSAY','密信已经交给了信使',1],['HEARSAY','密信',0],['RUMOR_FALSE','密信已经交给了信使',0]]) {
        const {g,apply,row}=setup();
        assert.equal(apply(1,offer),1);
        assert.equal(apply(2,deliver),1);
        const quote='沈星告诉陆离，密信已经交给了信使。';
        await g.ingestEvent({event:{id:'told',messageId:3,participants:[a,b]},
            facts:[{id:'report',content:quote}],epistemicGrants:[
                {npcId:a,factId:'report',sourceType:'ACTOR'},
                {npcId:b,factId:'report',sourceType:type,sourceNpc:a,distortedContent:heard}
            ]});
        const inform={action:'inform',id:'c1',factId:'f1',knowers:[b],quote};
        assert.equal(apply(3,inform,{factIds:new Map([['f1','report']])}),ok);
        assert.equal(row(b).status,ok?'fulfilled':'open');
        g.revokeKnowledge(b,'report');
        assert.equal(row(b).status,'open');
    }
});

test('改期只更新约定时间，不会传播本人尚未获知的履行进度',()=>{
    const {apply,row}=setup();
    assert.equal(apply(1,offer),1);
    assert.equal(apply(2,{...deliver,action:'progress',quote:'沈星开始筹备交付密信。'}),1);
    assert.equal(apply(3,{...move,knowers:[b],quote:'陆离将渡口交付密信的约定改到后天。'}),1);
    assert.equal(row(a).status,'progress');
    assert.equal(row(b).status,'open');
    assert.equal(row(a).triggerTime,'明晚');
    assert.equal(row(b).triggerTime,'后天');
});

test('句首「次日/翌日」叙事转场允许结清已完成履约，但将来计划与否定仍拒绝',()=>{
    for (const prose of [
        '次日子时，沈星按约将密信交给了信使。',
        '翌日清晨，沈星如约将密信交给了信使。',
        '到了次日傍晚，沈星把密信交给了信使。'
    ]) {
        const {apply,row}=setup();
        assert.equal(apply(1,offer),1);
        const quote = prose.split('，')[1];
        assert.equal(apply(2,{...deliver,quote},{prose}),1,prose);
        assert.equal(row(a).status,'fulfilled',prose);
    }
    const {apply,row}=setup();
    assert.equal(apply(1,offer),1);
    for (const bad of [
        '次日清晨，沈星打算把密信交给信使。',
        '次日清晨，沈星还没把密信交给信使。',
        '沈星承诺次日将密信交给信使。',
        '沈星次日再把密信交给信使。'
    ]) {
        assert.equal(apply(2,{...deliver,quote:bad},{prose:bad}),0,bad);
    }
    assert.equal(row(a).status,'open');
});
