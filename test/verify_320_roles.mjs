import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import {decodeBatch,planSources} from '../backfill.js';

import {activeNarration,roleNarration,sourceNarration} from '../role_pov.js';
import {combineSourceItems,eventInstructions} from '../role_events.js';

const a='沈星',b='苏晴',p='林舟',title='雾港故事';
const user=()=>({is_user:true,name:p,mes:'继续。',swipe_id:0,force_avatar:'/thumbnail?type=persona&file=lin.png'});
const story=(text,delta)=>({is_user:false,name:title,swipe_id:0,mes:'<ta_zh>'+text+'</ta_zh>'+
    (delta?'<ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>':'')});
const claim=(npcId,factId,quote,sourceType='ACTOR')=>({npcId,factId,quote,sourceType});
const reload=g=>g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
async function host({pov='first',chat=[user()],card,mode='hybrid',reply,book}={}) {
    const h=await bootHarness({chatId:'qa-320',chat});
    const {ctx,graph:g,idxSandbox:e,handlers,wandActions:ui,taBridgeObj:bridge}=h;
    const calls=[],reads=[];
    Object.assign(bridge,{narrationPov:pov,presetVersion:'1.6.0.18',activeTier:'4H'});
    Object.assign(ctx,{name1:p,name2:title,user_avatar:'lin.png',characterId:0,characters:card || [{name:title,data:{}}],
        async saveMetadata(){},async saveChat(){},async loadWorldInfo(name){reads.push(name);return book;}});
    Object.assign(e.getSettings(),{includeTags:'ta_zh',enabled:true,autoJudgeRecall:false,autoHideCoveredFloors:false,
        autoSeedProfileFromLore:!!card,realtimeBuildMode:mode,summaryApi:{mode:'profile',profileId:'graph'},
        analysisApi:{mode:'profile',profileId:'analysis'},vectorApi:{mode:'disabled'}});
    Object.assign(e,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(cfg,req){
            calls.push({cfg,req});
            if(calls.length>14)throw Error('重复补抽');
            return JSON.stringify(await reply?.(req,calls.length)??{noNewFacts:true,facts:[],grants:[]});
        }});
    const receive=async(text,delta)=>{
        const at=chat.push(story(text,delta))-1;
        await handlers.get('message_received')(at,'normal');
        await handlers.get('generation_ended')();
        for(let i=0;i<20;i++) {
            const chain=vm.runInNewContext('jobState.silentExtractChain',e);
            await chain;
            await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',e) && !vm.runInNewContext('jobState.turnTasks.size',e)) return;
        }
        assert.fail('队列未完成');
    };
    return {g,ui,ctx,e,calls,reads,receive,chat};
}
const event=(line,text,actors=[],witnesses=[],extra={})=>({line,text,actors,witnesses,...extra});
const packet=(events,participants=[a,p],extras={})=>({source:0,events,participants,...extras});
function decode(prose,items,mode='first') {
    const chat=[user(),story(prose)],g=new Graph();
    g.bindPersona({name1:p,chat,user_avatar:'lin.png'});
    const [unit]=planSources({chat},'',null,false,{rawFirst:true,storyFilter:{includeTags:'ta_zh'}});
    unit.narrationPov=mode;
    const [r]=decodeBatch(JSON.stringify({items}),[unit],{chat,graph:g,storyFilter:{includeTags:'ta_zh'}});
    return r;
}
const owners=(r,index=0)=>r.epistemicGrants.filter(x=>x.factId===r.facts[index].id).map(x=>x.npcId).sort();
const duo=[a,p].sort();
const passage='沈星抱着林舟穿过铜门。';

test('开场白与正文的第一、第二、第三人称和两种预设传递方式，单句与混合叙述',()=>{
    const prompt={identifier:'ta-pov-first',enabled:true};
    assert.equal(activeNarration({chatCompletionSettings:{prompt_order:[{character_id:100001,order:[prompt]}]}},{live:true}),'first');
    assert.equal(activeNarration({},{narrationPov:'third'}),'third');
    assert.equal(activeNarration({chatCompletionSettings:{prompts:[prompt,{...prompt,identifier:'ta-pov-second'}]}},{live:true}),'');
    const g=new Graph();g.bindPersona({name1:p,chat:[user()],user_avatar:'lin.png'});
    const params={graph:g,floor:0,row:story(''),linked:true,text:'沈星抱着我走进档案室。我看见印章。'};
    assert.equal(sourceNarration(params),'first');
    assert.equal(sourceNarration({...params,text:'你推开木门。沈星牵着你过了桥。',mode:'first'}),'second');
    assert.equal(sourceNarration({...params,text:'沈星回答说：“我看见了，我拿了。”'}),'');
    assert.equal(sourceNarration({...params,mode:'second',stamp:'h',existing:{backfill:{refs:[[0,'h']],narrationPov:'third'}}}),'third');
    assert.equal(roleNarration('林舟走进房间。他拿起船票。','third',[p],[a]),'林舟走进房间。你拿起船票。');
    assert.doesNotMatch(roleNarration('林舟与沈星走进房间。他拿起船票。','third',[p],[a]),/你/);
    for(const [ref,mode] of [['我','first'],['你','second'],[p,'third'],['您','second']]) {
        const line=passage.replace(p,ref);
        const r=decode(line,[packet([event(1,passage,[a])],[a])],mode);
        assert.deepEqual(owners(r),duo,ref+JSON.stringify(r.rejected));
        assert.equal(r.facts[0].quote,line);
        assert.equal(r.event.backfill.narrationPov,mode);
    }
    assert.ok(eventInstructions({archive:true}).length<1300);
});
test('指代唯一的他、她可归属。对白、信件、另一人视角、仅提及和离场不能冒充主角',()=>{
    for(const ref of ['他','她']){
        const r=decode('林舟推开了铜门。'+ref+'签下通行文书。',[packet([event(2,'林舟签下通行文书。',[p])],[p])],'third');
        assert.deepEqual(owners(r),[p],JSON.stringify(r.rejected));
    }
    for (const [text,line,mode] of [
        ['沈星说：“我签下通行文书。”',1,'first'],
        ['沈星对苏晴说：“你签下通行文书。”',1,'second'],
        ['信上写着：我签下通行文书。',1,'first'],
        ['【沈星视角】\n我签下通行文书。',2,'first'],
        ['沈星说：“林舟签下通行文书。”',1,'third'],
        ['沈星和林舟走进房间。她签下通行文书。',2,'third'],
        ['沈星提到林舟曾签下通行文书。',1,'third']
    ]) {
        const r=decode(text,[packet([event(line,'林舟签下通行文书。',[p])],[p,a,b])],mode);
        assert.equal(r.epistemicGrants.some(x=>x.npcId===p),false,text);
    }
    const r=decode('林舟已经离场。沈星签下通行文书。',[packet([event(2,'沈星签下通行文书。',[a],[p])])],'third');
    assert.deepEqual(owners(r),[a]);
});
test('事件按行号提取，拆开个人辨认和公开动作，拒绝旁人知晓隐情和无人景物',()=>{
    const scene='沈星打开木柜，我看见了自己上月丢失的白玉印章。其实印章是陆遥交给沈星的。我对此毫不知情。窗外微风吹过。';
    const r=decode(scene,[packet([
        event(1,'沈星打开木柜，林舟看见了自己上月丢失的白玉印章。',[a,p]),
        event(2,'其实印章是陆遥交给沈星的。',[a,'陆遥'],[p]),
        event(3,'林舟对此毫不知情。',[p]),event(4,'窗外微风吹过。')
    ])]);
    assert.equal(r.facts.length,3);
    assert.deepEqual(owners(r),[a]); assert.deepEqual(owners(r,1),[p]);
    assert.deepEqual(owners(r,2),['陆遥',a].sort());
    assert.equal(r.facts[2].isSecret,true);
    assert.ok(r.writeAudit.rows.some(x=>x.reason.includes('不知情')));
    assert.ok(!r.event.participants.includes('陆遥'));
    assert.throws(()=>decode(scene,[packet([event(40,'无效位置',[a])])]),/无效/);
    assert.throws(()=>decode(scene,[packet([event(1,'沈星买下了海上邮轮。',[a])])]),/对应/);
});
test('同一来源分多项、局部编号重用和重复项，按角色归并且引用互不串号',()=>{
    const one=packet([event(1,passage,[a],[],{id:'x'})]);
    const two=packet([event(2,'林舟签下通行文书。',[p],[],{id:'x'})]);
    const r=decode('沈星抱着我穿过铜门。我签下通行文书。',[one,two,one]);
    assert.equal(r.facts.length,2);
    assert.deepEqual(owners(r),duo); assert.deepEqual(owners(r,1),[p]);
    assert.equal(r.writeAudit.rows.filter(x=>x.stage==='来源归并').length,1);
    assert.throws(()=>combineSourceItems([{facts:[]},{facts:[],grants:[{factId:'missing'}]}]),/引用/);
});
test('智能回填开场、两人动作、无知情公告，重载后不重复，不传计划和摘要',async()=>{
    const prose='沈星抱着我穿过铜门。我签下通行文书。北港即日起全面停航。';
    const opening=story(prose);opening.swipe_id=3;
    opening.mes='<ta_plan>虚构草稿</ta_plan>'+opening.mes+'<ta_record>未核对摘要</ta_record>';
    const initial=packet([event(1,passage,[a]),event(2,'林舟签下通行文书。',[p]),event(3,'北港即日起全面停航。')]);
    const h=await host({chat:[opening,user(),story('我拿起白色印章。')],reply:()=>({items:[initial,
        {...packet([event(1,'林舟拿起白色印章。',[p])],[p]),source:1}]})});
    assert.equal((await h.ui.start('gap')).succeeded,true);
    assert.match(h.calls[0].req.prompt,/第一人称旁白/);
    assert.doesNotMatch(h.calls[0].req.prompt,/虚构草稿|未核对摘要/);
    assert.equal(h.g.knowledgeEdges.get(p).size,3);
    assert.equal(h.g.knowledgeEdges.get(a).size,1);
    assert.equal(h.g.facts.size,3);
    assert.equal(h.g.buildNarratorBlock('北港',9,800),'');
    reload(h.g);
    await h.ui.start('gap');
    assert.equal(h.g.facts.size,3);
    assert.equal(h.calls.length,1);
});
const card=[{name:title,data:{extensions:{world:'人物设定'}}}];
const entry='沈星常年在北岸负责修补古籍，银灰短发，平时很少与同事闲聊，暗中担心姐姐的病情。';
const book={entries:{0:{comment:a,key:[a],content:entry}}};
const info={identity:'古籍修复师',role:'修补古籍',appearance:'银灰短发',publicTraits:'少言',privateTraits:'担心姐姐的病情'};
const notes=()=>({items:[packet([event(1,passage,[a,p])])]});
const loreCall=req=>req.prompt.startsWith('目标角色：'+a);
const answer=req=>loreCall(req)?info:req.systemPrompt.includes('HARO_PROFILE_REVIEW')?{profilePatches:[]}:notes();

test('卡绑定世界书，智能回填与档案按钮使用同一角色、正文、世界书和单人接口，成功不重复',async()=>{
    const h=await host({chat:[user(),story('沈星抱着我穿过铜门。')],card,book,reply:answer});
    const result=await h.ui.start('gap');
    assert.equal(result.succeeded,true);
    assert.equal(result.profileReview.loreAligned,1);
    const syncs=()=>h.calls.filter(({req})=>loreCall(req));
    assert.deepEqual(h.reads,['人物设定']);
    assert.equal(syncs().length,1);
    assert.equal(syncs()[0].cfg.profileId,'analysis');
    assert.match(syncs()[0].req.prompt,/银灰短发/);
    assert.equal(h.g.getNpcProfile(a).loreStatus,'ready');
    for(const [k,v] of Object.entries(info)) assert.equal(h.g.getNpcProfile(a)[k],v);
    assert.doesNotMatch(h.g.formatNpcProfileText(a).publicText,/姐姐/);
    reload(h.g);
    await h.ui.start('gap');
    assert.equal(syncs().length,1);
    await h.ui.seedNpcProfileFromLore(a);
    assert.equal(syncs().length,2);
    assert.equal(syncs()[0].req.systemPrompt,syncs()[1].req.systemPrompt);
    assert.equal(syncs()[0].req.prompt,syncs()[1].req.prompt);
});
test('先前未建档的旧角色即使没有待补楼也要单独对齐，失败后可重试，保留人工覆盖和手动清空',async()=>{
    let fail=true;
    const h=await host({chat:[user(),story('沈星抱着我穿过铜门。')],card,book,reply:req=>{
        if (loreCall(req) && fail) throw Object.assign(Error('中止'),{status:429});
        return answer(req);
    }});
    h.e.getSettings().autoSeedProfileFromLore=false;
    await h.ui.start('gap');
    assert.equal(h.reads.length,0);
    h.g.updateNpcProfile(a,{role:'人工记录',appearance:'原值'},{source:'manual'});
    h.g.updateNpcProfile(a,{appearance:null},{source:'manual'});
    h.e.getSettings().autoSeedProfileFromLore=true;
    const first=await h.ui.start('gap');
    assert.equal(first.profileReview.loreFailed,1);
    assert.equal(h.calls.filter(x=>loreCall(x.req)).length,1);
    fail=false;
    const retry=await h.ui.start('gap');
    assert.equal(retry.profileReview.loreAligned,1);
    assert.equal(h.g.getNpcProfile(a).role,'人工记录');
    assert.equal(h.g.getNpcProfile(a).appearance,'');
    assert.equal(h.g.getNpcProfile(a).privateTraits,info.privateTraits);
    assert.equal(h.g.facts.size,1);
});
test('实时后台和预设内联都按本楼人称核验，不在场者不被授予',async()=>{
    for (const [pov,ref] of [['first','我'],['second','你'],['third',p]]) {
        const raw=passage.replace(p,ref);
        for(const mode of ['inline','silent']){
            const delta={present:[p,a],trackedNpcs:[p,a],facts:[{id:'x',content:passage,quote:raw,entities:[p,a]}],grants:[claim(a,'x',raw)]};
            const h=await host({mode,pov,reply:()=>({present:[p,a],events:[event(1,passage,[a])]})});
            await h.receive(raw,mode==='inline'?delta:null);
            assert.equal(h.g.knowledgeEdges.get(p)?.size,1,pov+mode+JSON.stringify(h.ui.getLogs().entries.map(e=>e.summary)));
            assert.equal(h.g.knowledgeEdges.get(a)?.size,1);
        }
    }
});

test('同一批 41 个独立事件按原楼归人，省去同伴或主角的提名也能从直接接触核对双方',()=>{
    const story=[],items=[];
    for(let i=0;i<41;i++){
        const prose='沈星牵着我穿过第'+(i+1)+'道石门。';
        story.push(prose);
        items.push(packet([event(i+1,prose.replace('我',p),i%2?[a]:[p],[],{id:'x'})]));
    }
    const r=decode(story.join(''),items);
    assert.equal(r.facts.length,41);
    assert.equal(r.epistemicGrants.length,82);
    assert.equal(r.rejected.length,0);
    for(let n=0;n<41;n++)assert.deepEqual(owners(r,n),duo);
});

test('错误行号与正确事件混合时保留已核对的事实，原楼留待补缺',()=>{
    const r=decode('沈星抱着我穿过铜门。',[packet([event(1,passage,[a,p]),event(9,'沈星打碎铜镜。',[a])])]);
    assert.equal(r.facts.length,1);
    assert.equal(r.skippedCount,1);
    assert.equal(r.event.backfill.noNewFacts,undefined);
    assert.deepEqual(owners(r),duo);
    assert.ok(r.writeAudit.rows.some(row=>row.issue && row.reason.includes('原句范围')));
});

test('旧档自动旁白在重载后退出召回，人工启用仍有效，事实编号和原文保留',async()=>{
    const g=new Graph();
    await g.ingestEvent({event:{id:'e1',messageId:1,participants:[]},facts:[{id:'notice',content:'北港即日起全面停航。'}]});
    const f=g.facts.get('notice');
    Object.assign(f,{worldVerified:true,narratorChoice:'auto',narratorBackground:true});
    assert.equal(g.buildNarratorBlock('北港',3,700),'');
    reload(g);
    assert.equal(g.facts.get('notice').content,f.content);
    assert.equal(g.buildNarratorBlock('北港',3,700),'');
    g.setNarratorBackground('notice',true);
    reload(g);
    assert.match(g.buildNarratorBlock('北港',3,700),/停航/);
});

test('模拟旧版第一人称漏记，保留已有角色记忆原编号，重跑和主动撤销后不会重建',async()=>{
    const raw='沈星抱着我穿过铜门。';
    const h=await host({chat:[user(),story(raw)],reply:()=>({items:[packet([event(1,passage,[a,p])])]})});
    h.g.bindPersona(h.ctx);
    const [unit]=planSources(h.ctx,'',null,false,{rawFirst:true,storyFilter:{includeTags:'ta_zh'}});
    const [old]=decodeBatch(JSON.stringify({items:[{source:0,participants:[a],facts:[{id:'x',content:passage,quote:raw,entities:[a,p]}],
        grants:[claim(a,'x',raw)]}]}),[unit],{chat:h.ctx.chat,graph:h.g,storyFilter:{includeTags:'ta_zh'}});
    Object.assign(old.event.backfill,{usable:true,archiveComplete:false,swipe:0});
    await h.g.ingestEvent(old);
    const id=old.facts[0].id;
    assert.ok(!h.g.knowledgeAt(p,id));
    assert.ok(h.g.knowledgeAt(a,id));
    reload(h.g);
    await h.ui.start('gap');
    assert.equal(h.g.facts.size,1);
    assert.ok(h.g.knowledgeAt(p,id));
    assert.ok(h.g.knowledgeAt(a,id));
    h.g.revokeKnowledge(p,id);
    reload(h.g);
    await h.ui.start('gap');
    assert.equal(h.g.facts.size,1);
    assert.equal(h.g.knowledgeAt(p,id),null);
});

test('世界书提取期间切换回复时丢弃过时建档和未提交的图谱',async()=>{
    let h;
    h=await host({chat:[user(),story('沈星抱着我穿过铜门。')],card,book,reply:req=>{
        if(loreCall(req))h.chat[1].swipe_id=1;
        return answer(req);
    }});
    await h.ui.start('gap').catch(()=>{});
    assert.ok(h.calls.some(x=>loreCall(x.req)));
    assert.equal(h.g.facts.size,0);
    assert.equal(h.g.getNpcProfile(a).identity,'');
});

test('自动整理世界书不把姓名、字段标题或模型填的默认状态当成资料',()=>{
    const parsed=lore.parseLoreProfileResponse(JSON.stringify({
        identity:a,role:'古籍修复师',status:'正常',publicTraits:'# 核心性格',appearance:'未知',privateTraits:'担心姐姐的病情'
    }),a);
    assert.equal(parsed.identity,'');
    assert.equal(parsed.status,'');
    assert.equal(parsed.publicTraits,'');
    assert.equal(parsed.appearance,'');
    assert.equal(parsed.role,'古籍修复师');
    assert.equal(parsed.privateTraits,'担心姐姐的病情');
});
test('明确共同接触的双方都是亲历，原文只提到的人没有记录',()=>{
    const r=decode('沈星抱着你穿过铜门。',[packet([event(1,passage,[a],['你'])])],'second');
    assert.deepEqual(owners(r),duo);
    assert.ok(r.epistemicGrants.every(g=>g.sourceType==='ACTOR'));
});

test('同句开柜和认出个人物品分别结算，换人称不会误报缺授权，重开不反复补抽',async()=>{
    for (const [pov,ref] of [['first','我'],['second','你'],['third',p]]) {
        const text='沈星打开木柜，林舟看见了自己上月丢失的白玉印章。';
        const h=await host({pov,chat:[user(),story(text.replace(p,ref))],
            reply:()=>({items:[packet([event(1,text,[a,p])])]})});
        const result=await h.ui.start('gap');
        assert.equal(result.completed,1,pov);
        assert.equal(result.partialCount,0);
        assert.equal(h.g.facts.size,2);
        const [open,recognition]=h.g.facts.values();
        assert.ok(h.g.knowledgeAt(a,open.id));
        assert.ok(h.g.knowledgeAt(p,recognition.id));
        assert.equal(h.g.knowledgeAt(a,recognition.id),null);
        reload(h.g);
        await h.ui.start('gap');
        assert.equal(h.calls.length,1,pov);
    }
});
