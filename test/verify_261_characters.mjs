import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {floorStamp,decodeBatch} from '../backfill.js';
import {completeEncounter,applyStoryProfiles} from '../story_roles.js';
import * as lore from '../lore_profile_sync.js';
import * as repair from '../npc_repair.js';

const a='沈星',b='陆离',c='唐宁',u='林舟';
const intro='沈星是北港医生，留着黑色短发，性格沉稳。';
const give='沈星把蓝色信封交给陆离。';
const received='陆离签收了蓝色信封。';
const saw='唐宁亲眼看见船只靠岸。';
const user=()=>({is_user:true,name:u,mes:'后来呢？',swipe_id:0});
const ai=(body,payload)=>({is_user:false,swipe_id:0,name:'雾港纪事',mes:'<ta_zh>'+body+'</ta_zh>'+
    (payload?'<ta_graph_delta>'+JSON.stringify(payload)+'</ta_graph_delta>':'')});
const fact=(content,id='a')=>({id,quote:content,content});
const actor=(npcId,quote,factId='a')=>({npcId,quote,sourceType:'ACTOR',factId});
const empty={present:[a,b,c],userPresent:[],facts:[],grants:[],noNewFacts:true};
const packet=()=>({present:[a,b,c],trackedNpcs:[a,b,c],userPresent:[],facts:[fact(give),fact(saw,'b')],grants:[actor(a,give)]});
const find=(g,line)=>[...g.facts.values()].find(f=>f.content.startsWith(line.replace(/。$/u,'')));
const known=(g,n,line)=>g.knowledgeAt(n,find(g,line)?.id)?.sourceType;
const save=g=>{const c=new Graph();c.deserialize(JSON.parse(JSON.stringify(g.serialize())));return c;};

async function harness(chat=[user()],{mode='hybrid',seed=false}={}) {
    const h=await bootHarness({chatId:'check-roles',chat,withBridge:false});
    const {ctx,idxSandbox:env,handlers,graph:g,wandActions:ui}=h;
    Object.assign(ctx,{name1:u,characterId:0,name2:'雾港纪事',characters:[{name:'雾港纪事',data:{}}],async saveMetadata(){},async saveChat(){}});
    const s=env.getSettings(), calls=[];
    Object.assign(s,{enabled:true,includeTags:'ta_zh',realtimeBuildMode:mode,autoJudgeRecall:false,
        autoSeedProfileFromLore:seed,autoHideCoveredFloors:false,vectorApi:{mode:'disabled'},
        summaryApi:{mode:'profile',profileId:'test'},analysisApi:{mode:'tavern'}});
    let answer=()=>empty;
    Object.assign(env,lore,repair,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(_cfg,req) {
            calls.push(req);
            if (calls.length>5) throw Error('Unexpected extra extraction');
            return JSON.stringify(await answer(req,calls.length));
        }});
    const drain=async()=>{
        for (let i=0;i<18;i++) {
            const chain=vm.runInNewContext('jobState.silentExtractChain',env);
            await chain; await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',env)) return;
        }
        assert.fail('建图没有结束');
    };
    async function receive(body,delta) {
        if (!chat.at(-1)?.is_user) chat.push(user());
        const floor=chat.push(ai(body,delta))-1;
        await handlers.get('message_received')(floor,'normal');
        await handlers.get('generation_ended')();
        await drain();
    }
    return {...h,g,ui,env,s,calls,drain,receive,reply:fn=>answer=fn};
}

for(const mode of ['inline','hybrid','background','gap']) test(mode+' 首次出场无档案补丁时从原文建档，同楼按人补收件与目击证据',async()=>{
    const h=await harness([user()],{mode}),{g,calls,ui}=h;
    const prose=intro+give+saw;
    const data=packet();
    h.reply(()=>mode==='gap'?{items:[{...data,source:0}]}:data);
    if(mode==='gap') {
        h.ctx.chat.push(ai(prose));
        const r=await ui.start('gap');
        assert.equal(r.succeeded,true);
        assert.ok(r.profileUpdatedCount>=1);
        assert.match(calls[0].systemPrompt,/profilePatches/);
        await ui.start('gap');
    } else await h.receive(prose, mode==='background'?null:data);
    assert.equal(calls.length,['gap','background'].includes(mode)?1:0);
    assert.equal(g.facts.size,2);
    assert.equal(known(g,a,give),'ACTOR');
    assert.equal(known(g,b,give),'ACTOR');
    assert.equal(known(g,c,give),undefined);
    assert.equal(known(g,c,saw),'WITNESS');
    assert.equal(known(g,a,saw),undefined);
    const p=g.getNpcProfile(a);
    assert.deepEqual([p.role,p.publicTraits,p.appearance],['北港医生','沉稳','黑色短发']);
    assert.equal(g.getNpcProfileHistory(a).fields.role.floor,1);
    assert.equal(p.revisionCount,1);
    assert.equal(g.getNpcProfile(c).role,'');
    const copy=save(g);
    assert.equal(copy.getNpcProfile(a).role,p.role);
    assert.equal(known(copy,b,give),'ACTOR');
    for(const actor of copy.personas.values()) assert.equal(actor.knowledge.size,0);
});

test('回填接收独立档案槽位和无事实楼，部分授权失效也不会丢掉有据字段',async()=>{
    const one='沈星负责北港调度。', two='陆离正在渡口等待救援。';
    const h=await harness([user(),ai(one),user(),ai(two+give)]);
    h.reply(()=>({items:[
        {source:0,participants:[a],trackedNpcs:[a],facts:[],grants:[],noNewFacts:true,
            profilePatches:{[a]:{role:'北港调度',quote:one,abilities:['透视'],appearance:'红头发'}}},
        {source:1,participants:[a,b],trackedNpcs:[a,b],facts:[fact(give)],grants:[actor(a,'坏引文')],
            profilePatches:[{npcId:b,status:'等待救援',quote:two}]}]}));
    const res=await h.ui.start('gap');
    assert.equal(res.profileUpdatedCount,2);
    assert.equal(h.g.getNpcProfile(a).role,'北港调度');
    assert.equal(h.g.getNpcProfile(a).appearance,'');
    assert.equal(h.g.getNpcProfile(b).status,'等待救援');
    assert.ok(!h.g.npcs.get(a).abilities?.length);
    assert.equal(h.g.isCoveredFloor(1,h.ctx.chat[1],h.ctx.chat),false);
    assert.equal(h.g.getNpcProfileHistory(b).fields.status.floor,3);
    const copy=save(h.g);
    const e=[...copy.events.values()].find(e=>e.messageId===1);
    assert.ok(e);
    copy.updateNpcProfile(a,{appearance:'手改'},{source:'manual',floor:1});
    copy.retractProfileSources(new Set([e.id]));
    assert.equal(copy.getNpcProfile(a).role,'');
    assert.equal(copy.getNpcProfile(a).appearance,'手改');
    assert.equal(copy.getNpcProfile(b).status,'等待救援');
});

test('空回执只从确切的新动作恢复，身份或在场不能单独授予记忆',async()=>{
    const h=await harness([user()],{mode:'inline'});
    await h.receive(intro+received,{...empty,trackedNpcs:[]});
    assert.equal(h.g.getNpcProfile(a).role,'北港医生');
    assert.equal(known(h.g,b,received),'ACTOR');
    assert.equal(known(h.g,a,received),undefined);
    const n=h.g.facts.size;
    await h.receive('陆离不在现场。沈星点了点头。',empty);
    assert.equal(h.g.facts.size,n);
    assert.equal(h.calls.length,0);
});

test('智能补缺已完整的旧楼本地补齐遗漏当事人和档案，不重复请求，撤知情后不复活',async()=>{
    const h=await harness([user(),ai(intro+give)]);
    const {g,ui,ctx}=h;
    const stamp=floorStamp(ctx.chat[1]);
    await g.ingestEvent({event:{id:'evt_msg_1',messageId:1,swipe:0,floorStamp:stamp,participants:[a,b,c],
        coverageComplete:true,coveredPairFloors:[1]},facts:[fact(give)],epistemicGrants:[actor(a,give)]});
    g.coveredFloors.set(1,stamp);
    assert.equal((await ui.previewBackfill()).plannedFloors.length,0);
    await ui.start('gap');
    assert.equal(g.getNpcProfile(a).role,'北港医生');
    assert.equal(g.knowledgeAt(b,'a')?.sourceType,'ACTOR');
    assert.equal(g.knowledgeAt(c,'a'),null);
    g.revokeKnowledge(b,'a');
    await ui.start('gap');
    assert.equal(g.knowledgeAt(b,'a'),null);
    assert.equal(g.facts.size,1);
    assert.equal(h.calls.length,0);
});

test('回填从精确匹配的角色书优先补基础资料与本人专长，一轮只读取一次且允许剧情更新',async()=>{
    const h=await harness([user(),ai(intro+give)],{seed:true});
    h.ctx.characters[0].data.extensions={world:'人物'};
    let reads=0;
    h.ctx.loadWorldInfo=async()=>{reads++;return {entries:{
        1:{key:[a],comment:a,content:a+'\n职业：无效旧职业\n外貌：短发'},
        2:{key:[b],comment:b,content:b+'\n职业：北港船长\n外貌：银发\n性格：开朗\n专长：透视\n【阶段二】\n专长：读心'}
    }}};
    h.reply(()=>({items:[{source:0,...packet(),facts:[fact(give)]}]}));
    await h.ui.start('gap');
    assert.equal(h.calls.length,1);
    assert.equal(reads,1);
    assert.equal(h.g.getNpcProfile(a).role,'北港医生');
    assert.equal(h.g.getNpcProfile(b).role,'北港船长');
    assert.equal(h.g.getNpcProfile(b).publicTraits,'开朗');
    assert.deepEqual(h.g.npcs.get(b).abilities,['透视']);
    assert.ok(!h.g.npcs.get(a)?.abilities?.length);
    assert.ok(!h.g.npcs.get(c)?.abilities?.length);
    assert.equal(h.g.getNpcProfile(c).role,'');
});

test('原文限制、手改、同名主角和私密字段受到保护，摘要不能产生新人物档案',()=>{
    const g=new Graph();
    for(const name of [a,b])g.registerNpc(name);
    const apply=(prose,patch)=>applyStoryProfiles(g,{floor:2,prose,roster:[a,b],patches:[{npc:a,quote:prose,...patch}]});
    for(const prose of ['如果沈星是医生。','陆离说：“沈星是医生。”','沈星并不是医生。','沈星听说陆离是医生。']) {
        apply(prose,{role:'医生'});
        assert.equal(g.getNpcProfile(a).role,'',prose);
    }
    apply('沈星暗中隐瞒了自己的真实身份。',{role:'真实身份',privateTraits:'隐瞒了自己的真实身份'});
    assert.equal(g.getNpcProfile(a).role,'');
    assert.equal(g.getNpcProfile(a).privateTraits,'隐瞒了自己的真实身份');
    g.updateNpcProfile(a,{role:'手改身份'},{source:'manual',floor:1});
    apply(intro,{role:'北港医生',appearance:'不存在'});
    assert.equal(g.getNpcProfile(a).role,'手改身份');
    assert.equal(g.getNpcProfile(a).appearance,'黑色短发');
    for(const extra of [{isSecret:true},{manual:true},{subtle:true},{requiresAbilities:['透视']},
        {authorRevoked:[b]},{inferenceTarget:true},{sourceDeleted:true}]) {
        assert.deepEqual(completeEncounter(g,{...empty,facts:[{...fact(give),...extra}],noNewFacts:false},give).grants,[]);
    }
    for(const p of ['如果'+give,'他说：“'+give+'”',give+give,'沈星想象'+give]) {
        assert.deepEqual(completeEncounter(g,{...empty,facts:[fact(give)],noNewFacts:false},p).grants,[]);
    }
    const item={source:0,participants:[a],facts:[],grants:[],profilePatches:[{npc:a,role:'北港医生',quote:intro}]};
    const decoded=decodeBatch(JSON.stringify({items:[item]}),[{key:'book',book:'summary',text:intro,refs:[[0,'s']]}],{graph:g,chat:[ai(intro)]});
    assert.ok(!decoded[0].profilePatches);
});

test('漏列在场者只恢复原句能核实的行动人，明确目击有单独证据，受限信息不外发',async()=>{
    const h=await harness([user()],{mode:'inline'});
    await h.receive(received,{...empty,noNewFacts:false,trackedNpcs:[a,b,c],present:[],facts:[fact(received)]});
    assert.equal(known(h.g,b,received),'ACTOR');
    assert.deepEqual([...h.g.messagePresence.get(1)],[b]);
    assert.equal(known(h.g,c,received),undefined);
    const proof='唐宁亲眼看见陆离签收了蓝色信封。';
    const next='陆离签收蓝色信封。';
    const full={...empty,noNewFacts:false,facts:[{...fact(next),quote:received}],trackedNpcs:[a]};
    await h.receive(received+proof,full);
    const f=[...h.g.facts.values()].find(f=>f.messageId===3);
    assert.equal(h.g.knowledgeAt(b,f.id).sourceType,'ACTOR');
    assert.equal(h.g.knowledgeAt(c,f.id).sourceType,'WITNESS');
    assert.equal(h.g.knowledgeAt(a,f.id),null);
    const other={...full,grants:[],facts:[{...fact(next),quote:received,isSecret:true}]};
    assert.deepEqual(completeEncounter(h.g,other,received+proof).grants,[]);
    assert.deepEqual(completeEncounter(h.g,full,'据说'+received+'唐宁没有亲眼看见。').grants,[]);
    assert.deepEqual(completeEncounter(h.g,full,received+received).grants,[]);
});

test('单人物智能补缺只写目标的缺失档案，来源撤回时恢复基线',async()=>{
    const h=await harness([user(),ai(intro+'陆离是北港船长。')],{mode:'inline'});
    h.g.registerNpc(a);h.g.registerNpc(b);
    h.g.updateNpcProfile(a,{appearance:'手工外貌'},{source:'manual',floor:0});
    h.reply(()=>({items:[{source:0,memories:[],profilePatches:[{npc:a,role:'北港医生',quote:intro},
        {npc:b,role:'北港船长',quote:'陆离是北港船长。'}]}]}));
    const result=await h.ui.repairNpc(a,'smart');
    assert.equal(result.profiles,1);
    assert.equal(h.g.getNpcProfile(a).role,'北港医生');
    assert.equal(h.g.getNpcProfile(a).appearance,'手工外貌');
    assert.equal(h.g.getNpcProfile(b).role,'');
    assert.equal(h.g.facts.size,0);
    const ref=[...h.g.events.values()].find(e=>e.npcRepair);
    assert.ok(ref);
    h.g.retractProfileSources(new Set([ref.id]));
    assert.equal(h.g.getNpcProfile(a).role,'');
    assert.equal(h.g.getNpcProfile(a).appearance,'手工外貌');
});

test('世界书分析只返回空字符串时，改用本地标签，后续同版不重复请求',async()=>{
    const h=await harness([user()],{mode:'inline',seed:true});
    h.s.analysisApi={mode:'profile',profileId:'analysis'};
    h.ctx.characters[0].data.character_book={entries:[{key:[b],comment:b,content:b+'\n身份：北港船长\n外貌：银发'}]};
    h.reply(()=>({role:'',appearance:'',status:'',privateTraits:'',publicTraits:''}));
    const p={present:[b],facts:[fact(received)],grants:[actor(b,received)]};
    await h.receive(received,p);
    assert.equal(h.g.getNpcProfile(b).role,'北港船长');
    assert.equal(h.g.getNpcProfile(b).appearance,'银发');
    assert.equal(h.g.getNpcProfile(b).loreStatus,'local');
    await h.receive(received,p);
    assert.equal(h.calls.length,1);
});

test('已主动清空、切换候选及传言不能被旧档核验恢复，纯档案回包可结束补缺',async()=>{
    const h=await harness([user(),ai(intro)]);
    h.reply(()=>({items:[{source:0,participants:[a],facts:[],grants:[],
        profilePatches:[{npc:a,role:'北港医生',quote:intro}]}]}));
    await h.ui.start('gap');
    const g=h.g;
    assert.equal(g.getNpcProfile(a).role,'北港医生');
    await h.ui.start('gap');
    assert.equal(h.calls.length,1);
    g.updateNpcProfile(a,{role:''},{floor:1,source:'manual'});
    h.env.reconcileAttributionInChat(h.ctx);
    assert.equal(g.getNpcProfile(a).role,'');
    assert.ok(g.getNpcProfile(a).protectedFields.includes('role'));
    h.ctx.chat[1]=ai('沈星是船长。');
    h.ctx.chat[1].swipe_id=1;
    h.env.reconcileAttributionInChat(h.ctx);
    assert.equal(g.getNpcProfile(a).role,'');
    assert.equal(g.knowledgeEdges.get(a)?.size||0,0);
});

test('人物表缺失时，可核对的首次档案仍能建立。错人、摘要、幻觉和排除名单不授予记忆',async()=>{
    const h=await harness([user(),ai(intro)]);
    h.reply(()=>({items:[{source:0,participants:[],facts:[],grants:[],profilePatches:[
        {npc:a,role:'北港医生',quote:intro},{npc:b,role:'北港医生',quote:intro},
        {npc:c,role:'王室顾问',quote:'唐宁是王室顾问。'}
    ]}]}));
    await h.ui.start('gap');
    assert.equal(h.g.getNpcProfile(a).role,'北港医生');
    assert.ok(!h.g.npcs.has(b) && !h.g.npcs.has(c));
    assert.equal(h.g.knowledgeEdges.get(a)?.size||0,0);
    assert.equal(h.g.facts.size,0);
    const g=new Graph();
    g.registerNpc(a);
    g.registerNpc(b);
    g.excludedNpcs.set(b,{name:b,id:b,aliases:[]});
    const result=completeEncounter(g,{...empty,noNewFacts:false,facts:[fact(received)]},received);
    assert.deepEqual(result.grants,[]);
});

test('只有外貌的角色卡能显示，私密档案不在卡片摘要中暴露',async()=>{
    const h=await harness([user()],{mode:'inline'});
    const {uiSandbox,panel,g}=h;
    g.registerNpc(a);
    g.updateNpcProfile(a,{appearance:'银发',privateTraits:'绝不应出现在摘要'}, {source:'manual'});
    uiSandbox.openMemoryCenter('memories');
    await tick();
    const show=panel.querySelector('[data-npc-id="沈星"][data-action="selectNpc"]');
    if(show)await panel.dispatch('click',show);
    const subtitle=panel.querySelector('[data-wb="npcCompactSub"]');
    assert.match(subtitle.textContent,/银发/);
    assert.doesNotMatch(subtitle.textContent,/绝不应出现在摘要|暂无档案/);
});

test('完整句仍服从秘密标记，档案不能公开私有身份或用暗藏物件给收件人补授权',async()=>{
    const h=await harness([user()],{mode:'inline'});
    const sentence='沈星是北港医生。';
    await h.receive(sentence,{present:[a],trackedNpcs:[a],userPresent:[],
        facts:[{...fact(sentence),isSecret:true,entities:[a]}],grants:[],
        profilePatches:[{npc:a,role:'北港医生',quote:sentence}]});
    assert.equal(h.g.getNpcProfile(a).role,'');
    assert.equal(h.g.knowledgeEdges.get(a)?.size||0,0);
    h.env.reconcileAttributionInChat(h.ctx);
    assert.equal(h.g.formatNpcProfileText(a,{includePrivate:false}).publicText,'');
    const unsafe='沈星把藏有暗号的信封交给陆离。';
    const result=completeEncounter(h.g,{...empty,noNewFacts:false,facts:[fact(unsafe)]},unsafe);
    assert.deepEqual(result.grants,[]);
});
