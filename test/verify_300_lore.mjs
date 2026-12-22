import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {buildNpcRepairPrompt,decodeNpcRepair} from '../npc_repair.js';
import {bootHarness} from './host_fixture.mjs';
import * as lore from '../lore_profile_sync.js';
import {exportGraphJson,importGraphJson} from '../graph_io.js';

const name='沈星', skill='唇语', task='沈星正式接任渡口主管。';
const content='沈星\n职业：北港医生\n外貌：白色长衣\n专长：辨音\n【阶段二】\n解锁条件：'+task+'\n外貌：银色制服\n技能：唇语\n【高好感】\n职业：未来船长';
const entry={comment:name,keys:[name],content,book:'人物',uid:7};
const reload=g=>{const copy=new Graph();copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));return copy;};
const learn=(g,floor)=>g.updateNpcProfile(name,{role:'北港医生'},{source:'lorebook',floor,allowAbilities:true,addAbilities:[skill],loreSeeded:true});

test('未解锁段和指令之前即过滤，静态来源不变时不因未来阶段改写重抽',()=>{
    const match=lore.matchLoreEntriesForNpc([entry],name);
    const modified=lore.matchLoreEntriesForNpc([{...entry,content:content.replace('银色制服','黑色披风')}],name);
    assert.equal(match.hash,modified.hash);
    for(const value of [match.combinedText,content,
        content.replace('【阶段二】','第二阶段：'),content.replace('【阶段二】','阶段二')]){
        const input=lore.buildLoreProfileMessages(name,[],'沈星登场。',value)[1].content;
        assert.doesNotMatch(input,/银色制服|未来船长|渡口主管|唇语/);
        assert.match(input,/北港医生/);
        const local=lore.heuristicExtractProfileFromLore(name,value);
        assert.equal(local.appearance,'白色长衣');
        assert.deepEqual(local.abilities,['辨音']);
    }
    const hidden=lore.matchLoreEntriesForNpc([{...entry,comment:'沈星·高好感',content:'职业：船长\n技能：潜水'}],name);
    assert.doesNotMatch(hidden.combinedText,/船长|潜水/);
    const foreign={comment:'陆离',keys:['陆离'],content:'技能：追踪\n沈星和陆离有过交集。沈星住在渡口。陆离认识沈星。'};
    assert.deepEqual(lore.matchLoreEntriesForNpc([{...entry,content:'职业：北港医生'},foreign],name).abilities,[]);
    assert.deepEqual(match.abilities,['辨音']);
});

test('能力按生效楼授予，撤回来源后不能再用该专长，手工与旧档能力保留',async()=>{
    const g=new Graph();
    g.setAbilities(name,['速记']);learn(g,7);
    for(const floor of [5,9]){
        await g.ingestEvent({event:{id:'e'+floor,messageId:floor,participants:[name]},
            facts:[{id:'s'+floor,content:'沈星从口型认出了暗号。',requiresAbilities:[skill]}],epistemicGrants:[]});
        const ok=g.grantKnowledge({npcId:name,factId:'s'+floor,sourceType:'WITNESS',noticedCue:'口型',learnedAtMsg:floor});
        assert.equal(ok,floor===9);
    }
    const restored=new Graph();
    await importGraphJson(exportGraphJson(g),restored);
    for(const graph of [reload(g),restored]){
        assert.ok(graph.knowledgeAt(name,'s9'));
        graph.rollbackFloor(7);
        assert.deepEqual(graph.npcs.get(name).abilities,['速记']);
        assert.equal(graph.knowledgeAt(name,'s9'),null);
    }
});

test('世界书专长独立于基本信息，换候选和删楼重排时可回放',()=>{
    const g=new Graph();
    g.registerNpc(name);
    g.updateNpcProfile(name,{},{source:'lorebook',floor:7,allowAbilities:true,addAbilities:[skill]});
    assert.ok(g.npcs.get(name).abilities.includes(skill));
    g.switchSwipeBranch(7,0,1);
    assert.ok(!g.npcs.get(name).abilities?.includes(skill));
    const copy=reload(g);
    copy.switchSwipeBranch(7,1,0);
    assert.ok(copy.npcs.get(name).abilities.includes(skill));
    copy.shiftFloorsAfterDelete(3);
    copy.rollbackFloor(6);
    assert.ok(!copy.npcs.get(name).abilities?.includes(skill));
    copy.updateNpcProfile(name,{abilities:[skill]},{source:'story',floor:9,addAbilities:[skill]});
    assert.ok(!copy.npcs.get(name).abilities?.includes(skill));
});

test('阶段以具名亲历和当前原句为准，无需追加分析调用，撤回原楼还原静态档案',async()=>{
    const h=await bootHarness({chatId:'lore-v3',chat:[]});
    const {ctx,graph:g,idxSandbox:env}=h;
    const entries=[{...entry,key:[name]}];
    Object.assign(ctx,{name1:'林舟',characterId:0,async saveMetadata(){},characters:[{name:'雾港',data:{character_book:{entries}}}]});
    const calls=[];
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(_,req){calls.push(req.prompt);return JSON.stringify({role:'北港医生',appearance:'白色长衣',abilities:['辨音','唇语']});}});
    Object.assign(env.getSettings(),{enabled:true,autoSeedProfileFromLore:true,includeTags:'ta_zh',analysisApi:{mode:'profile',profileId:'fixture'}});
    g.registerNpc(name);
    const sync=async(body,floor,grant=true)=>{
        ctx.chat[floor]={name:'旁白',mes:'<ta_zh>'+body+'</ta_zh>',is_user:false,swipe_id:0};
        const id='fact'+floor;
        await g.ingestEvent({event:{id:'ev'+floor,messageId:floor,participants:[name],floorStamp:env.floorStamp(ctx.chat[floor])},
            facts:[{id,content:task,quote:task,entities:[name]}],epistemicGrants:grant?[{npcId:name,factId:id,sourceType:'ACTOR',quote:task}]:[]});
        await env.syncNpcProfileFromLore(ctx.chatId,name,{floorIndex:floor});
    };
    await sync('如果'+task,0);
    assert.equal(g.getNpcProfile(name).appearance,'白色长衣');
    assert.deepEqual(g.npcs.get(name).abilities,['辨音']);
    assert.doesNotMatch(calls[0],/银色制服|唇语|未来船长/);
    await sync(task,1,false);
    assert.equal(g.getNpcProfile(name).appearance,'白色长衣');
    await sync(task,2);
    assert.equal(g.getNpcProfile(name).appearance,'银色制服');
    assert.deepEqual(g.npcs.get(name).abilities,['辨音']);
    assert.equal(calls.length,1);
    for(const undo of [copy=>copy.revokeKnowledge(name,'fact2'),copy=>copy.removeFact('fact2'),
        copy=>copy.updateFact('fact2',{content:'沈星尚未接受任命。'}),copy=>copy.updateFact('fact2',{isSecret:true})]){
        const copy=reload(g);
        copy.updateNpcProfile(name,{publicTraits:'沉稳'},{source:'manual',floor:2});
        copy.updateNpcProfile('陆离',{appearance:'银色制服'},{source:'manual',floor:2});
        assert.ok(undo(copy));
        assert.equal(copy.getNpcProfile(name).appearance,'白色长衣');
        assert.equal(copy.getNpcProfile(name).publicTraits,'沉稳');
        assert.equal(copy.getNpcProfile('陆离').appearance,'银色制服');
    }
    g.rollbackFloor(2);
    assert.equal(g.getNpcProfile(name).appearance,'白色长衣');
    assert.deepEqual(g.npcs.get(name).abilities,['辨音']);
});

test('阶段的嵌套小标题、条件缺失或含好感阈值都不能解除封锁',()=>{
    for(const entryText of ['## 阶段二\n### 个人能力\n技能：读潮纹','【阶段二】\n【外貌】深红斗篷','好感度≥70\n身份：卧底','触发条件：角色好感达到八十\n技能：读潮纹']){
        const input=lore.buildLoreProfileMessages(name,[],'',name+'\n职业：北港医生\n'+entryText)[1].content;
        assert.doesNotMatch(input,/读潮纹|斗篷|卧底/);
    }
    const match=lore.matchLoreEntriesForNpc([{...entry,content:content.replace('阶段二','阶段二 · 高好感')}],name);
    assert.equal(match.stages.length,0);
});

test('合并后来源楼仍约束专长，人工编辑不把所有自动技能提升为永久技能',()=>{
    const g=new Graph();
    g.setAbilities('陆离',['辨音']);
    learn(g,7);
    g.mergeNpcs(name,'陆离');
    const copy=reload(g);
    assert.deepEqual(new Set(copy.npcs.get('陆离').abilities),new Set(['唇语','辨音']));
    copy.setAbilities('陆离',['辨音','唇语','速记']);
    copy.rollbackFloor(7);
    assert.deepEqual(new Set(copy.npcs.get('陆离').abilities),new Set(['辨音','速记']));
});

test('清空自动专长后不因重新核对而恢复，旧档未标来源的专长保留',()=>{
    const g=new Graph();
    g.setAbilities(name,['辨音']);
    learn(g,2);
    g.setAbilities(name,['辨音']);
    const copy=reload(g);
    learn(copy,4);
    assert.deepEqual(copy.npcs.get(name).abilities,['辨音']);
    copy.updateNpcProfile(name,{},{source:'lorebook',floor:6,allowAbilities:true,addAbilities:[],replaceAbilities:true});
    assert.deepEqual(copy.npcs.get(name).abilities,['辨音']);
});


test('个人回填按各段来源楼核验专长，混合批次也不向早期楼借用后来的能力',()=>{
    const g=new Graph();
    g.setAbilities(name,['速记']);learn(g,7);
    const quote='沈星亲眼看见口型在反复变化。';
    const sources=[3,8].map(i=>({refs:[[i,'s']],text:quote}));
    const response=JSON.stringify({items:sources.map((_,i)=>({source:i,memories:[
        {content:quote,quote,sourceType:'WITNESS',noticedCue:'口型',requiresAbilities:[skill]}
    ]}))});
    const mixed=JSON.parse(buildNpcRepairPrompt(g,name,sources));
    assert.deepEqual(mixed.target.abilities,['速记']);
    assert.doesNotMatch(buildNpcRepairPrompt(g,name,sources.slice(0,1)),/唇语/);
    assert.deepEqual(mixed.sources[1].abilities,['速记','唇语']);
    const result=decodeNpcRepair(response,sources,g.npcs.get(name),null,g);
    assert.deepEqual(result.map(row=>row.candidates.length),[0,1]);
});

test('匿名面具称呼不经世界书变成永久化名，手工指定不受影响',()=>{
    const g=new Graph();
    g.updateNpcProfile(name,{},{source:'lorebook',addAliases:['小星','蒙面人']});
    assert.equal(g.resolveNpcId('小星'),name);
    assert.deepEqual(g.npcs.get(name).aliases,['小星']);
    g.updateNpcProfile(name,{},{source:'manual',addAliases:['蒙面人']});
    assert.deepEqual(g.npcs.get(name).aliases,['小星','蒙面人']);
});
