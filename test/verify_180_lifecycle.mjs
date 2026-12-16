import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { bootHarness } from './host_fixture.mjs';
import { floorStamp } from '../backfill.js';

const a='沈星', b='陆离', third='青岚';
const row=(name,mes,is_user=false)=>({name,mes,is_user,swipe_id:0});
const newGraph=()=> {
    const g = new Graph();
    for (const id of [a,b,third]) g.registerNpc(id);
    return g;
};
const initial = {id:'tea',knowers:[a,b],content:'交还铜钥匙',triggerLocation:'茶馆',
    triggerItems:['铜钥匙'],triggerTime:'明晚',createdAtMsg:1,createdStoryTime:'10月14日 09:00'};
function reload(g) {
    const restored = new Graph();
    restored.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return restored;
}
test('进度、改期、私人交付与告知分别回看，楼层和冷却随删楼、重载与切换回复同步',()=>{
    let g = newGraph();
    g.addCommitment(initial);
    const current=(npcId,atFloor=Infinity)=>g.listCommitments({npcId,atFloor})[0];
    assert.ok(g.resolveCommitment('tea',{floor:3,status:'progress',knowers:[a]}));
    assert.ok(g.resolveCommitment('tea',{floor:4,status:'partial',knowers:[a,b],patch:{triggerTime:'下周',triggerLocation:'学校'}}));
    assert.ok(g.resolveCommitment('tea',{floor:6,status:'fulfilled',knowers:[a]}));
    assert.ok(g.recordCommitmentReminders(6,[{id:'tea',npcId:a,signal:'loc'}]));
    assert.equal(current(a,2).status,'open');
    assert.equal(current(a,3).status,'progress');
    assert.equal(current(b,3).status,'open');
    assert.equal(current(b).status,'partial');
    assert.equal(current(a).status,'fulfilled');
    assert.equal(current(third),undefined);
    assert.equal(current(a).history,undefined);
    assert.equal(g.switchSwipeBranch(6,0,1),false);
    assert.equal(current(a).status,'partial');
    assert.equal(g.commitments.get('tea').reminders.length,0);
    g.resolveCommitment('tea',{floor:6,status:'cancelled',knowers:[b]});
    g=reload(g);
    g.shiftFloorsAfterDelete(2);
    assert.equal(current(b).updatedAtMsg,5);
    assert.equal(current(a).status,'partial');
    assert.ok(g.switchSwipeBranch(5,1,0));
    assert.equal(current(a).status,'fulfilled');
    assert.equal(current(b).status,'partial');
    assert.equal(g.commitments.get('tea').reminders[0].floor,5);
    g.resolveCommitment('tea',{floor:7,status:'fulfilled',knowers:[b],inform:true});
    assert.equal(current(b).status,'fulfilled');
    g.shiftFloorsAfterDelete(5);
    assert.equal(current(b).status,'partial');
    assert.equal(current(a).status,'partial');
    g.truncateFromFloor(3);
    assert.equal(current(a).status,'progress');
    assert.equal(current(b).triggerLocation,'茶馆');
    g.rollbackFloor(1);
    assert.equal(g.commitments.size,0);
});

test('单角色与群像只在预算内插入完整提醒。本人看到的变化才能解除冷却，其他人仍有旧约', async()=>{
    const g=newGraph();
    for (const [i,npcId] of [a,b,third].entries()) for (let k=1;k<=3;k++) {
        g.addCommitment({...initial,id:'c'+i+k,content:npcId+'归还第'+k+'件物品',knowers:[npcId]});
    }
    const ctx = {currentMsgId:10,queryText:'天气晴朗。',currentLocation:'茶馆'};
    const out = [];
    const prompt = g.buildEpistemicPrompt({npcId:a,queryContext:ctx,outCommitmentReminders:out});
    assert.equal(out.length,2);
    assert.ok(out.every(r=>prompt.includes(r.line) && r.npcId===a));
    const small = [];
    g.buildEpistemicPrompt({npcId:a,queryContext:ctx,outCommitmentReminders:small,maxPromptChars:40});
    assert.equal(small.length,0);
    assert.equal(g.getProactiveCommitmentsForNpc(a,ctx).length,2);
    const chosen = [];
    const scene = await g.buildSceneEpistemicPrompt([a,b,third],10,'天气晴朗。',{
        currentLocation:'茶馆',outCommitmentReminders:chosen
    });
    assert.equal(chosen.length,4);
    for (const who of [a,b,third]) {
        const segment = scene.split('<private_memory of="'+who+'">')[1]?.split('</private_memory>')[0] || '';
        assert.ok(chosen.filter(r=>r.npcId===who).every(r=>segment.includes(r.line)));
        assert.ok(chosen.filter(r=>r.npcId!==who).every(r=>!segment.includes(r.line)));
    }
    assert.equal(g.getProactiveCommitmentsForNpc(a,{...ctx,autoCommitments:false}).length,0);
    assert.ok(g.recordCommitmentReminders(11,out));
    assert.equal(g.recordCommitmentReminders(11,out),false);
    assert.equal(g.getProactiveCommitmentsForNpc(a,{...ctx,currentMsgId:12}).length,1);
    assert.equal(g.getProactiveCommitmentsForNpc(a,{...ctx,currentMsgId:12,commitmentCooldown:0}).length,2);
    assert.equal(g.getProactiveCommitmentsForNpc(a,{...ctx,currentMsgId:16}).length,2);
});

test('实际拦截、请求核对及收到正文后才冷却，预演、中止和被移除的提示不计入',async()=>{
    const chat=[row(a,'上午天气好。'),row(a,'在茶馆。'),row('林舟','我拿出铜钥匙。',true)];
    const {ctx,graph:g,handlers,idxSandbox:env,wandActions:actions}=await bootHarness({chat});
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    const cfg=env.extension_settings['st-epistemic-graph-rag'];
    Object.assign(cfg,{autoSeedProfileFromLore:false,summaryApi:{mode:'tavern'},realtimeBuildMode:'inline'});
    const prompts = new Map();
    env.setExtensionPrompt=(tag,msg)=>prompts.set(tag,msg);
    g.registerNpc(a);
    g.addCommitment({...initial,knowers:[a]});
    const preview=await actions.runRecallPlayground({speaker:a,queryText:'铜钥匙'});
    assert.equal(preview.wokenCommitments.length,1);
    const turn=async (include=true)=>{
        const rows=structuredClone(chat);
        await env.epistemicGraphInterceptor(rows,8192,()=>{},'normal');
        const system=prompts.get('epistemic_graph_rag');
        assert.match(system,/id=tea/);
        assert.match(system,/10月14日 09:00原约/);
        await handlers.get('chat_completion_settings_ready')({type:'normal',messages:[
            {role:'system',content:include?system:'别的指令'},
            ...rows.map((m,i)=>({role:m.is_user?'user':'assistant',content:m.mes,__taFloor:i}))
        ]});
    };
    await turn();
    handlers.get('generation_stopped')();
    assert.equal(g.commitments.get('tea').reminders.length,0);
    await turn(false);
    chat.push(row(a,'他没有说话。'));
    await handlers.get('message_received')(3);
    assert.equal(g.commitments.get('tea').reminders.length,0);
    chat.push(row('林舟','我看着铜钥匙。',true));
    await turn();
    chat.push(row(a,'他倒了一杯茶。'));
    await handlers.get('message_received')(5);
    assert.equal(g.commitments.get('tea').reminders.length,1);
    assert.equal(g.getProactiveCommitmentsForNpc(a,{currentMsgId:6,queryText:'铜钥匙'}).length,0);
});

test('正文、三红建图和个人认知一起推进，重放、改写、撤销与错误证据不会写穿', async()=>{
    const chat=[row('林舟','约在何时？',true)];
    const {ctx,graph:g,idxSandbox:env}=await bootHarness({chat});
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    const parse=async (i,text,action,who,extra={})=>{
        const payload = {present:[a,b], storyTime:'10月14日 12:00',
            facts:[{id:'f',content:text}],grants:who.map(npcId=>({factId:'f',sourceType:'ACTOR',npcId,quote:text})),
            commitments:[{id:'tea',action,knowers:who,content:'明晚在茶馆交还铜钥匙',triggerTime:'明晚',triggerLocation:'茶馆',
                triggerItems:['铜钥匙'],factId:'f',quote:text,...extra}]};
        const msg=row(a,'<ta_zh>'+text+'</ta_zh><ta_graph_delta>'+JSON.stringify(payload)+'</ta_graph_delta>');
        chat[i]=msg;
        await env.parseAndApplyGraphMarkup(msg.mes,i,g,{rawChat:chat,stamp:floorStamp(msg)});
    };
    const start='沈星与陆离约定明晚在茶馆交还铜钥匙。';
    await parse(1,start,'add',[a,b]);
    await parse(1,start,'add',[a,b]);
    assert.equal(g.commitments.size,1);
    assert.equal(g.commitments.get('tea').history.length,1);
    await parse(2,'沈星并没有交还铜钥匙。','fulfill',[a]);
    assert.equal(g.commitments.get('tea').status,'open');
    await parse(3,'沈星交还了铜钥匙。','fulfill',[a]);
    const view=id=>g.listCommitments({npcId:id})[0]?.status;
    assert.equal(view(a),'fulfilled');
    assert.equal(view(b),'open');
    const change=g.commitments.get('tea').factId;
    assert.ok(g.revokeKnowledge(a,change));
    assert.equal(view(a),'open');
    await parse(3,'沈星把茶馆交还铜钥匙的约定改到后天。','reschedule',[a],{triggerTime:'后天'});
    assert.equal(g.listCommitments({npcId:a})[0].triggerTime,'后天');
    assert.equal(g.listCommitments({npcId:b})[0].triggerTime,'明晚');
    env.extension_settings['st-epistemic-graph-rag'].autoCommitments=false;
    await parse(4,'沈星交还了铜钥匙。','fulfill',[a]);
    assert.equal(view(a),'open');
    assert.equal(g.commitments.get('tea').history.length,2);
});

test('体检合并重复来源后，相关约定和个人版本重定向到保留的事实',async()=>{
    const g=newGraph();
    await g.ingestEvent({event:{id:'e',messageId:1,participants:[a,b]},
        facts:['keep','drop'].map(id=>({id,content:'明晚在茶馆相约。'})),
        epistemicGrants:['keep','drop'].flatMap(factId=>[a,b].map(npcId=>({factId,npcId,sourceType:'ACTOR'})))});
    g.addCommitment({...initial,source:'realtime',factId:'drop'});
    g.resolveCommitment('tea',{status:'progress',floor:4,knowers:[a]});
    assert.ok(g.resolveAuditDuplicate('keep','drop'));
    assert.equal(g.listCommitments({npcId:b})[0].factId,'keep');
    assert.equal(g.listCommitments({npcId:a})[0].status,'progress');
    g.removeFact('keep');
    assert.equal(g.commitments.size,0);
});
