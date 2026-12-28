import test from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import {floorStamp} from '../backfill.js';

const npc='沈星',other='陆离',action='沈星签收了蓝色信封。',second='沈星找回了旧船票。';
const ai=text=>({is_user:false,name:'雾港纪事',swipe_id:0,mes:'<ta_plan>沈星是幕后首领。</ta_plan><ta_zh>'+text+'</ta_zh><ta_record>沈星是市长。</ta_record>'});
function item(content,source=0) {
    return {source,participants:[npc],trackedNpcs:[npc],facts:[{id:'a',content,quote:content}],
        grants:[{npcId:npc,factId:'a',sourceType:'ACTOR',quote:content}]};
}
const reload=g=>g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
async function backfill(text=[action], {data={},name='雾港纪事',seed=true,items=text.map((line,i)=>item(i?second:action,i))}={}) {
    const chat=text.flatMap(line=>[{is_user:true,mes:'后来呢？',name:'林舟',swipe_id:0},ai(line)]);
    const {ctx,graph:g,idxSandbox:e,wandActions:ui}=await bootHarness({chat,withBridge:false,chatId:'smart-role-qa'});
    Object.assign(ctx,{characterId:0,characters:[{name,data}],name1:'林舟',name2:name,async saveMetadata(){},async saveChat(){}});
    Object.assign(e.getSettings(),{includeTags:'ta_zh',enabled:true,autoSeedProfileFromLore:seed,
        autoJudgeRecall:false,autoHideCoveredFloors:false,summaryApi:{mode:'profile',profileId:'test'},
        analysisApi:{mode:'tavern'},vectorApi:{mode:'disabled'}});
    const calls=[];
    Object.assign(e,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(cfg,req){calls.push(req);assert.equal(calls.length,1,'重复请求');return JSON.stringify({items});}});
    return {ctx,g,e,ui,calls,run:()=>ui.start('gap'),story:()=>({profile:g.getNpcProfile(npc),activity:g.getNpcActivity(npc),details:ui.inspectNpcDetails(npc)}),profile:()=>g.getNpcProfile(npc)};
}
const book=content=>({character_book:{entries:[{keys:[npc],comment:npc,content}]}});
const legacy='沈星\n性格：\n#核心性格\n沉稳细致';
const markdown='沈星\n## 职业\n北港医生\n## 外貌特征\n黑色短发\n## 核心性格\n沉稳细致';
const fields=p=>[p.role,p.appearance,p.publicTraits];

test('智能补缺只返回普通亲历，只在档案显示一条最近经历，撤权和重开同步，近况不写入永久字段',async()=>{
    const h=await backfill([action,second]);
    assert.equal((await h.run()).completed,2);
    assert.equal(h.g.knowledgeEdges.get(npc).size,2);
    for(let pass=0;pass<2;pass++){
        const story=h.story();
        assert.deepEqual(story.activity.map(r=>r.value),[second]);
        assert.equal(h.ui.characterStory,undefined);
        assert.ok(h.ui.inspectNpcProfileHistory(npc).activity.some(r=>r.label==='最近亲历' && r.floor===3 && r.value===second));
        assert.equal(h.ui.inspectNpcProfileHistory(npc).activity[0].value,second);
        assert.equal(h.profile().status,'');
        assert.equal(h.g.formatNpcProfileText(npc).hasAny,false);
        reload(h.g);
        assert.equal((await h.run()).completed,0);
    }
    const last=h.story().activity[0];
    h.g.revokeKnowledge(npc,last.factId);
    reload(h.g);
    assert.doesNotMatch(JSON.stringify(h.story().activity),/旧船票/);
    assert.equal(h.ui.inspectNpcProfileHistory(npc).activity[0].value,action);
    assert.equal(h.calls.length,1);
});

test('回填支持常见 Markdown 角色资料、空标题和分栏，重跑不重复也不跨未解锁段',async()=>{
    for(const text of [markdown, '沈星\n- **身份 / 职业**：北港医生\n- **外貌**：黑色短发\n'+legacy,
        '沈星\n【职业】北港医生\n【外貌】黑色短发\n性格：\n#核心性格\n- 沉稳细致']){
        const h=await backfill([action],{data:book(text+'\n【阶段二】\n身份：隐藏船长\n性格：暴躁')});
        await h.run();
        assert.deepEqual(fields(h.profile()),['北港医生','黑色短发','沉稳细致']);
        const story=JSON.stringify(h.story());
        assert.doesNotMatch(story,/核心性格|隐藏船长|暴躁/);
        assert.match(story,/签收/);
        assert.equal(h.profile().loreStatus,'local');
        reload(h.g);
        await h.run();
        assert.equal(JSON.stringify(h.story()),story);
        assert.equal(h.calls.length,1);
    }
});

test('旧档已有错误标题且待补零楼时自动修正，保留手改和主动清空',async()=>{
    const h=await backfill();
    await h.run();
    const record=structuredClone(h.g.serialize());
    record.npcs.find(([id])=>id===npc)[1].profile={publicTraits:'#核心性格',source:'lorebook',loreSeeded:true,loreEntryHash:'old',revisions:[
        {floor:1,source:'lorebook',prev:{publicTraits:''},next:{publicTraits:'#核心性格'}}]};
    h.g.deserialize(record);
    h.g.updateNpcProfile(npc,{role:'手改职业',appearance:'旧衣服'},{floor:1,source:'manual'});
    h.g.updateNpcProfile(npc,{appearance:''},{floor:1,source:'manual'});
    h.ctx.characters[0].data=book(markdown);
    assert.equal((await h.ui.previewBackfill()).plannedFloors.length,0);
    await h.run();
    assert.deepEqual(fields(h.profile()),['手改职业','','沉稳细致']);
    assert.doesNotMatch(JSON.stringify(h.story()),/#核心性格/);
    assert.equal(h.calls.length,1);
    h.g.updateNpcProfile(npc,{publicTraits:'#核心性格'},{floor:1,source:'manual'});
    reload(h.g);await h.run();
    assert.equal(h.profile().publicTraits,'#核心性格');
});

test('空标签不吞下一项，模型返回标题不写档，手工资料保持自由文本',()=>{
    for(const raw of ['性格：\n#核心性格\n## 外貌\n黑色短发','性格：\n职业：医生','性格：#核心性格','性格：\n【隐藏身份】\n是密探']){
        const data=lore.heuristicExtractProfileFromLore(npc,raw);
        assert.equal(data.publicTraits,'',raw);
    }
    assert.equal(lore.parseLoreProfileResponse('{"publicTraits":"#核心性格"}',npc).publicTraits,'');
    const g=new Graph(); g.registerNpc(npc);
    g.updateNpcProfile(npc,{publicTraits:'#核心性格'},{floor:0,source:'lorebook'});
    assert.equal(g.getNpcProfile(npc).publicTraits,'');
    g.updateNpcProfile(npc,{publicTraits:'#核心性格'},{floor:1,source:'manual'});
    reload(g);
    assert.equal(g.getNpcProfile(npc).publicTraits,'#核心性格');
});

test('缺世界书时只从精确对应的角色卡读取带标签资料，不给其他角色套用，不传卡片给建图模型',async()=>{
    for(const [name,seed] of [[npc,true],['群像纪事',true],[npc,false]]){
        const h=await backfill([action],{name,seed,data:{description:'职业：北港医生\n外貌：黑色短发\n秘密：卧底',personality:'沉稳细致'}});
        await h.run();
        assert.deepEqual(fields(h.profile()),seed && name===npc?['北港医生','黑色短发','沉稳细致']:['','','']);
        assert.doesNotMatch(JSON.stringify(h.calls),/北港医生|黑色短发|卧底/);
        assert.doesNotMatch(JSON.stringify(h.story()),/卧底/);
    }
});

test('没有卡片资料或世界书，回填及零待补复核都能从带动作的具名原句提取特征',async()=>{
    const line='沈星在北港医院担任急诊科主任，身上穿着一件白衬衫，低头看了一眼手表。沈星的黑色长发扎成高马尾。';
    for(const old of [false,true]){
        const h=await backfill([line+action]);
        if(old){
            const stamp=floorStamp(h.ctx.chat[1]);
            await h.g.ingestEvent({event:{id:'evt_msg_1',messageId:1,swipe:0,floorStamp:stamp,
                participants:[npc],coverageComplete:true,coveredPairFloors:[1]},facts:item(action).facts,epistemicGrants:item(action).grants});
            h.g.coveredFloors.set(1,stamp);
        }
        await h.run();
        assert.match(h.profile().role,/急诊科主任/);
        const info=JSON.stringify([h.profile().appearance,h.ui.inspectNpcDetails(npc)]);
        assert.match(info,/白衬衫/);
        assert.match(info,/黑色长发/);
        assert.doesNotMatch(info,/幕后首领|市长/);
        assert.equal(h.calls.length,old?0:1);
        assert.equal(h.g.facts.size,1);
        assert.equal(h.g.knowledgeEdges.get(npc).size,1);
        const count=h.profile().revisionCount;
        await h.run();assert.equal(h.profile().revisionCount,count);
    }
});

test('普通转述显示本人听到的版本和获知楼，不泄露事实原文，遗忘后不再显示',async()=>{
    const g=new Graph();g.registerNpc(npc);g.registerNpc(other);
    await g.ingestEvent({event:{id:'old',messageId:1,participants:[other]},
        facts:[{id:'ticket',content:'陆离把船票放进保险箱。'}],
        epistemicGrants:[{npcId:other,factId:'ticket',sourceType:'ACTOR'}]});
    assert.ok(g.grantKnowledge({npcId:npc,factId:'ticket',sourceType:'HEARSAY',sourceNpc:other,distortedContent:'船票在前台。',learnedAtMsg:4}));
    assert.deepEqual(g.getNpcActivity(npc,3),[]);
    const rows=g.getNpcActivity(npc);
    assert.equal(rows[0].floor,4);
    assert.doesNotMatch(JSON.stringify(rows),/保险箱/);
    assert.ok(g.forgetKnowledge(npc,'ticket',5));
    assert.deepEqual(g.getNpcActivity(npc),[]);
});

test('同一本人物设定中的多位角色按姓名分段，禁止把别人的职业或隐藏字段写入本人的档案',async()=>{
    const content='## 陆离\n职业：北港船长\n外貌：白发\n## 沈星\n职业：北港医生\n# 隐藏身份\n性格：冷酷\n# 外貌\n黑色短发';
    const data={character_book:{entries:[{keys:[npc,other],comment:'雾港人物',content}]}};
    const h=await backfill([action],{data});
    await h.run();
    assert.deepEqual(fields(h.profile()),['北港医生','黑色短发','']);
    assert.doesNotMatch(JSON.stringify(h.story()),/北港船长|白发|冷酷/);
    const single=await backfill([action],{data:book('姓名：陆离\n职业：船长\n外貌：白发')});
    await single.run();
    assert.deepEqual(fields(single.profile()),['','','']);
});

test('一份附加书未加载仍能用可核验的内嵌设定，排除大总结和其他人的条目',async()=>{
    const data=book('职业：医生');
    data.extensions={world:'暂未加载的书'};
    const h=await backfill([action],{data});
    h.ctx.loadWorldInfo=async()=>null;
    await h.run();
    assert.equal(h.profile().role,'医生');
    const entries=await lore.collectCharacterLoreEntries({characterId:0,characters:[{data:book(markdown)}]},
        {excludeBooks:['角色设定']});
    assert.equal(entries.length,1);
    data.character_book.name='大总结';
    assert.equal((await lore.collectCharacterLoreEntries(h.ctx,{excludeBooks:['大总结']})).length,0);
});

test('旧版误把标题当成自动性格修订，撤回后恢复先前真人设，其他字段和手改保持原状',()=>{
    const g=new Graph();
    g.updateNpcProfile(npc,{publicTraits:'沉稳',role:'船长'},{floor:1,source:'lorebook'});
    g.updateNpcProfile(npc,{publicTraits:'开朗',appearance:'黑发'},{floor:2,source:'lorebook'});
    g.updateNpcProfile(npc,{publicTraits:'寡言'},{floor:3,source:'manual'});
    const p=g.npcs.get(npc).profile;
    p.revisions[1].next.publicTraits='#核心性格';
    p.revisions[2].prev.publicTraits='#核心性格';
    reload(g);
    assert.equal(g.getNpcProfile(npc).publicTraits,'寡言');
    assert.doesNotMatch(JSON.stringify(g.getNpcProfileHistory(npc)),/#核心性格/);
    g.rollbackFloor(3);
    assert.deepEqual(fields(g.getNpcProfile(npc)),['船长','黑发','沉稳']);
});

test('同楼出场和亲历分开。没有授予时，具名资料可更新，不准新建隐私和消息知情',async()=>{
    const line='沈星穿着蓝色外套走进门，轻声说：“陆离是北港医生。”';
    const h=await backfill([line],{items:[{source:0,participants:[npc,other],facts:[],grants:[],noNewFacts:true}]});
    await h.run();
    assert.equal(h.profile().appearance,'蓝色外套');
    assert.equal(h.g.getNpcProfile(other).role,'');
    assert.equal(h.g.facts.size,0);
    assert.equal(h.g.getNpcActivity(npc).length,0);
    for (const q of ['沈星希望在医院担任急诊科主任。','如果沈星在医院担任急诊科主任。','沈星的姐姐在医院担任急诊科主任。','沈星在医院请陆离担任急诊科主任。','传言沈星的黑色长发扎成高马尾。']){
        const g=new Graph();g.registerNpc(npc);
        g.applyStoryProfiles({floor:1,roster:[npc,other],prose:q});
        assert.deepEqual(fields(g.getNpcProfile(npc)),['','',''],q);
    }
});

test('便携备份同一条修订中只有自动占位标题失效，手改、原职业、主动清空和回退有效',async()=>{
    const {exportGraphJson,importGraphJson}=await import('../graph_io.js');
    const h=await backfill([action],{data:book(markdown)});
    await h.run();
    const f=h.story().activity.find(row=>row.label==='最近亲历').factId;
    h.g.revokeKnowledge(npc,f);
    h.g.updateNpcProfile(npc,{role:'手改职业',appearance:''},{source:'manual',floor:2});
    const file=JSON.parse(exportGraphJson(h.g));
    const profile=file.npcs.find(value=>value.name===npc).profile;
    profile.publicTraits=profile.revisions[0].next.publicTraits='#核心性格';
    const copy=new Graph();
    await importGraphJson(JSON.stringify(file),copy);
    const current=copy.getNpcProfile(npc);
    assert.deepEqual(fields(current),['手改职业','','']);
    assert.ok(current.manualFields.includes('appearance'));
    assert.deepEqual(current.protectedFields,[]);
    assert.doesNotMatch(JSON.stringify(copy.getStructuredNpcProfile(npc)),/核心性格|签收/);
    assert.deepEqual(copy.getNpcActivity(npc),[]);
    copy.rollbackFloor(2);
    assert.deepEqual(fields(copy.getNpcProfile(npc)),['北港医生','黑色短发','']);
    assert.equal(copy.knowledgeAt(npc,f),null);
    copy.rollbackFloor(1);
    assert.deepEqual(fields(copy.getNpcProfile(npc)),['','','']);
});

test('未授权、已撤销、已失效的角色证据不会出现在近况，读取档案不改图或累加召回',async()=>{
    const h=await backfill();
    await h.run();
    const {g}=h;
    const fid=[...g.facts.keys()][0];
    const before=JSON.stringify(g.serialize());
    assert.equal(g.getNpcActivity(npc)[0].factId,fid);
    assert.deepEqual(g.getNpcActivity(other),[]);
    assert.equal(g.getNpcActivity(npc).length,1);
    assert.equal(JSON.stringify(g.serialize()),before);
    g.events.get(g.facts.get(fid).eventId).backfill.sourceDeleted=true;
    assert.deepEqual(g.getNpcActivity(npc),[]);
    assert.doesNotMatch(JSON.stringify(g.getStructuredNpcProfile(npc)),/签收/);
});
