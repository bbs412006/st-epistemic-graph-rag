import test from 'node:test';
import assert from 'node:assert/strict';
import { GraphStorage } from '../db_store.js';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { stripEmbeddingsFromSerialized } from '../backend_sync.js';
import { bootHarness } from './host_fixture.mjs';
import { buildSilentTurnExtractionMessages } from '../lore_profile_sync.js';
import { extractionRules, calendarExtractionRules, floorStamp } from '../backfill.js';

test('各条原文入口共用关系与心境证据约束，二阶判断可关闭', async()=>{
    const {idxSandbox:e}=await bootHarness();
    const silent = options => buildSilentTurnExtractionMessages(options)[0].content;
    for (const text of [e.buildGraphRulesText(), silent({}), extractionRules, calendarExtractionRules]) {
        for(const key of ['relations:[','roleStates:[','beliefs:[','targetNpcId','principle','evidence','quote']) assert.ok(text.includes(key),key);
        assert.match(text,/面具/);
        assert.doesNotMatch(text,/沈星决定找回信件/);
    }
    assert.doesNotMatch(silent({allowBeliefs:false}),/beliefs:\[/);
    assert.doesNotMatch(e.buildGraphRulesText({recallV2:{theoryOfMind:false}}),/beliefs:\[/);
});

test('角色建图升级快照独立保留最早版本和3.0之前的副本，随聊天清理',async()=>{
    const db=new GraphStorage();
    const old={roleSchema:1,npcs:[['沈星',{name:'沈星'}]]};
    assert.equal(new Graph().serialize().roleSchema,2);
    assert.equal(stripEmbeddingsFromSerialized(new Graph().serialize()).roleSchema,2);
    assert.equal(stripEmbeddingsFromSerialized(old).roleSchema,1);
    await db.upgradeCopy('旧聊天',{facts:[]});
    await db.upgradeCopy('旧聊天',old,{version:300});
    await db.upgradeCopy('旧聊天',{changed:true},{version:300});
    assert.deepEqual(await db.upgradeCopy('旧聊天',null,{read:true,version:300}),old);
    assert.deepEqual(await db.upgradeCopy('旧聊天',null,{read:true}),{facts:[]});
    assert.ok(!await db.upgradeCopy('新聊天',null,{version:300}));
    await db.deleteGraph('旧聊天');
    assert.ok(!await db.upgradeCopy('旧聊天',null,{version:300}));
    assert.ok(!await db.upgradeCopy('旧聊天'));
});

test('口吻只读有效正文，拒绝改文、切候选和不匹配的前置用户轮',async()=>{
    const chat=[{is_user:true,mes:'怎么了？'},{is_user:false,mes:'<ta_plan>私密计划</ta_plan><ta_zh>沈星说：“在下明白。”</ta_zh><ta_record>摘要</ta_record>',swipe_id:1}];
    const {idxSandbox:e}=await bootHarness({chat});
    const ev={messageId:1,floorStamp:floorStamp(chat[1]),swipe:1,userStamp:floorStamp(chat[0])};
    const read=()=>e.selectedRoleReader(chat,{includeTags:'ta_zh'})(ev);
    assert.equal(read(),'沈星说：“在下明白。”');
    chat[1].swipe_id=2;
    assert.equal(read(),'');
    chat[1].swipe_id=1;
    chat[1].mes+='换了回复';
    assert.equal(read(),'');
    chat[1].mes=chat[1].mes.slice(0,-4);
    chat[0].mes='改写';
    assert.equal(read(),'');
});

test('回填较早楼时，未来揭晓的真名不能从登记名单泄露',async()=>{
    const {idxSandbox:e}=await bootHarness();
    const graph={npcs:new Map([['长风',{}],['沈星',{}],['陆离',{}]]),
        identityLinks:(_,floor)=>floor>=12 ? [{name:'沈星',mask:'长风'}] : []};
    const list=(text,floor)=>[...e.characterRoster(graph,text,floor,['陆离'],20)];
    assert.deepEqual(list('长风抵达渡口。',7),['长风','陆离']);
    assert.deepEqual(list('沈星见到陆离。',Infinity),['陆离','沈星']);
    assert.deepEqual(list('长风就是沈星。',12),['沈星','长风','陆离']);
});

test('只有已验证的反复用语也能进入本人请求，空白人物不注入空块',async()=>{
    const {host,ingest}=await import('./character_eval/evaluate.mjs');
    const {ask,reply}=await import('./character_eval/story.mjs');
    const h=await host([]), {ctx,env,g}=h;
    const lines=['在下只是路过','在下想随便走走','在下要四处转转'];
    for(const line of lines){
        ctx.chat.push(ask('沈星'));
        await ingest(h,reply('沈星说：“'+line+'。”',{present:['沈星'],trackedNpcs:['沈星'],userPresent:[],facts:[],grants:[],noNewFacts:true}));
    }
    g.ensureNpc('陆离');
    assert.equal(g.facts.size,0);
    ctx.chat.push(ask('沈星'));
    const prompts=new Map();
    env.setExtensionPrompt=(key,value)=>prompts.set(key,value);
    for (const name of ['沈星','陆离']){
        Object.assign(env.getSettings(),{activeSpeaker:name,speakerMode:'manual',summaryApi:{mode:'tavern'}});
        await env.epistemicGraphInterceptor(structuredClone(ctx.chat),8192,assert.fail,'normal');
        const text=prompts.get('epistemic_graph_rag')||'';
        if(name==='沈星'){
            assert.match(text,/本人用语.*在下/);
            assert.doesNotMatch(text,/路过|转转|走走/);
        }else assert.equal(text,'');
    }
});

test('建图日志分别统计心境和知情判断，统计字段不复制心理原文',async()=>{
    const {host}=await import('./character_eval/evaluate.mjs');
    const {ask,reply}=await import('./character_eval/story.mjs');
    const {env,ctx,g}=await host([ask('沈星')]);
    const give='沈星把蓝色信封交给陆离。',goal='沈星决定找回信件。',belief='沈星以为唐宁还不知道蓝色信封的事。';
    const row=reply(give+goal+belief,{
        present:['沈星','陆离','唐宁'],userPresent:[],facts:[{id:'a',content:give,quote:give}],
        grants:['沈星','陆离'].map(npcId=>({npcId,factId:'a',sourceType:'ACTOR',quote:give})),
        roleStates:[{npcId:'沈星',kind:'goal',content:goal}],
        beliefs:[{npcId:'沈星',targetNpcId:'唐宁',factId:'a',stance:'unaware',evidence:belief}]
    });
    ctx.chat.push(row);
    const report={};
    assert.ok(await env.parseAndApplyGraphMarkup(row.mes,1,g,{rawChat:ctx.chat,stamp:floorStamp(row),report}));
    const fields=env.reportCounts(report);
    assert.equal(fields.states,1);
    assert.equal(fields.beliefs,1);
    assert.doesNotMatch(JSON.stringify(fields),/找回信件|蓝色信封/);
});
