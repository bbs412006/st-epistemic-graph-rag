import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import {routeSceneFacts} from '../fact_policy.js';
const a='沈星',b='苏晴',p='林舟',title='雾港故事';
const user=()=>({is_user:true,name:p,mes:'继续。',swipe_id:0,force_avatar:'/thumbnail?type=persona&file=lin.png'});
const story=(text,delta)=>({is_user:false,name:title,swipe_id:0,mes:'<ta_zh>'+text+'</ta_zh>'+
    (delta?'<ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>':'')});
const claim=(npcId,factId,quote,sourceType='ACTOR')=>({npcId,factId,quote,sourceType});
const reload=g=>g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
async function host({pov='third',chat=[user()],card,mode='hybrid',reply,book}={}) {
    const h=await bootHarness({chatId:'qa-321',chat});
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
const water='沈星喝了一口水。',hand='沈星抬了抬手。',letter='沈星读完信，得知明天上午九点要开会。';
const series=[hand,water,'沈星又点了点头。','沈星拿起了信封。',letter];
const packet=lines=>({
    present:[a],participants:[a],trackedNpcs:[a],userPresent:[],
    facts:lines.map((content,i)=>({id:'x'+i,content,quote:content,entities:[a],importance:'low'})),
    grants:lines.map((q,i)=>claim(a,'x'+i,q))
});
const backfill=lines=>({items:[{source:0,participants:[a],events:lines.map((text,i)=>({line:i+1,text,actors:[a],importance:'low'}))}]});
test('普通过渡动作即使带有亲历授权也不单列，读信获得的新信息保留',()=>{
    const input=packet(series);
    const result=routeSceneFacts(input,series.join(''));
    assert.deepEqual(result.facts.map(f=>f.content),[letter]);
    assert.deepEqual(result.grants,[input.grants[4]]);
    assert.equal(input.facts.length,5);
    for (const line of [hand,water,'沈星喝了口水。','沈星抬了一下手。','沈星点点头。','沈星抬了手。','沈星喝了水。','沈星又点了点头。']){
        const quiet=routeSceneFacts(packet([line]),line);
        assert.ok(quiet.noNewFacts,line);
        assert.equal(quiet.grants.length,0);
    }
});
test('只有实际无后果的动作可被略过。表决、暗号、中毒、病情、喜好、约定和引用都受保护',()=>{
    for (const [lead,line,end] of [
        ['请赞成的人举手。',hand,''],['双方约好了接头暗号。',hand,''],
        ['这杯水里下了毒。',water,''],['',water,'片刻后她昏倒了。'],
        ['这是荒漠里的最后一杯水。',water,''],['她刚做完手术，医生嘱咐严禁饮水。',water,''],
        ['','沈星喝水时发现杯沿有口红印。',''],['','沈星抬手表示同意。',''],
        ['你愿意嫁给我吗？','沈星点了点头。',''],['','沈星喜欢喝水。',''],['',letter,'']
    ])assert.equal(routeSceneFacts(packet([line]),lead+line+end).facts.length,1,lead+line+end);
    for (const extra of [{isSecret:true},{isCore:true},{importance:'high'},{importance:'milestone'},{manual:true},{state:{entity:a,field:'伤势',value:'已可饮水'}},{narrative:{key:'线索',status:'open'}},{requiresAbilities:['鉴毒']},{authorRevoked:[a]}]){
        const input=packet([water]); Object.assign(input.facts[0],extra);
        assert.equal(routeSceneFacts(input,water).facts.length,1);
    }
    for(const row of [{commitments:[{factId:'x0'}]},{beliefs:[{factId:'x0'}]},{relations:[{factId:'x0'}]},
        {grants:[claim(a,'x0',water),{npcId:b,factId:'y',basisFactIds:['x0'],sourceType:'INFERRED'}]}]){
        assert.equal(routeSceneFacts({...packet([water]),...row},water).facts.length,1);
    }
});
test('智能补缺与实时内联、后台完整建图共用标准，重开后不再补抽琐事',async()=>{
    for (const mode of ['gap','inline','silent']) {
        const isGap=mode==='gap',active=isGap?'hybrid':mode;
        const h=await host({mode:active,chat:isGap?[user(),story(series.join(''))]:[user()],
            reply:()=>isGap?backfill(series):{...backfill(series).items[0],present:[a]}});
        if(isGap) await h.ui.start('gap');
        else await h.receive(series.join(''),mode==='inline'?packet(series):null);
        assert.deepEqual([...h.g.facts.values()].map(f=>f.content),[letter],mode);
        assert.equal(h.g.knowledgeEdges.get(a)?.size,1,mode);
        const n=h.calls.length;
        reload(h.g);
        await h.ui.start('gap');
        assert.equal(h.calls.length,n,mode);
        assert.equal(h.g.facts.size,1);
    }
});

import {floorStamp} from '../floor_source.js';
import {exportGraphJson,importGraphJson} from '../graph_io.js';
import {decodeNpcRepair} from '../npc_repair.js';
const legacy=async(lines=[water,letter])=>{
    const h=await host({chat:[user(),story(lines.join(''))]});
    h.g.bindPersona(h.ctx);
    const stamp=floorStamp(h.chat[1]),event={id:'evt_msg_1',messageId:1,participants:[a],floorStamp:stamp,swipe:0,
        coverageComplete:true,coveredPairFloors:[1]};
    const {facts,grants}=packet(lines);
    await h.g.ingestEvent({event,facts,epistemicGrants:grants});
    h.g.coveredFloors.set(1,stamp);
    return h;
};
test('旧档只精简所选分支，原始知情保留，导出重导可恢复，人工恢复不再收起',async()=>{
    const {ctx,g,e,ui,calls}=await legacy();
    assert.equal(ui.inspectNpc(a).items.length,2);
    ctx.chat[1].swipe_id=1;
    e.reconcileAttributionInChat(ctx);
    assert.equal(ui.inspectNpc(a).compacted.length,0);
    ctx.chat[1].swipe_id=0;
    e.reconcileAttributionInChat(ctx);
    assert.equal(calls.length,0);
    assert.equal(g.facts.size,2);
    assert.equal(ui.inspectNpc(a).compacted[0]?.content,water);
    assert.equal(ui.getState().inspector.npcs.find(n=>n.name===a).memoryCount,1);
    assert.ok(g.knowledgeAt(a,'x0'));
    reload(g);
    const npcId=a,queryText='喝水和开会';
    const context=await g.retrieveContextForNpc({npcId,currentMsgId:30,queryText,topK:12});
    const prompt=g.buildEpistemicPrompt({npcId,...context,queryText});
    assert.match(prompt,/明天上午九点/);
    assert.doesNotMatch(prompt,/喝了一口水/);
    const copy=new Graph();
    await importGraphJson(exportGraphJson(g),copy);
    assert.ok(copy.compactedMemory(copy.facts.get('x0')));
    const expected={floor:1,chatId:ctx.chatId,content:water,version:g.graphVersion};
    assert.equal(await ui.restoreCompacted('x0',{...expected,version:-1}),false);
    assert.equal(await ui.restoreCompacted('x0',expected),true);
    reload(g);
    e.reconcileAttributionInChat(ctx);
    assert.equal(ui.inspectNpc(a).compacted.length,0);
    assert.equal(ui.inspectNpc(a).items.length,2);
    assert.equal(g.facts.get('x0').qualityKeep,true);
});
test('旧档不跨知情范围去重，时间和地点变化不能合并，写入手动证据或目标删除后自动失效',async()=>{
    const lines=['沈星得知北岸档案馆周五上午九点开会。','沈星再次确认北岸档案馆周五上午九点开会。',
        '沈星再次确认北岸档案馆周五上午十点开会。','沈星再次确认南岸档案馆周五上午九点开会。'];
    const {g}=await legacy(lines);
    const read=()=>lines.join('');
    const result=g.planMemoryQuality(read);
    assert.equal(result.changed,1);
    assert.equal(g.compactedMemory(g.facts.get('x1')).kind,'merged');
    assert.equal(result.items.length,0);
    const f=g.facts.get('x1');
    g.knowledgeEdges.set(b,new Map([[f.id,{...g.knowledgeEdges.get(a).get(f.id),npcId:b}]]));
    g.graphVersion++;
    assert.equal(g.compactedMemory(f),null);
    assert.equal(g.planMemoryQuality(read).changed,0);
    g.knowledgeEdges.delete(b);
    g.graphVersion++;
    assert.ok(g.compactedMemory(f));
    g.facts.delete('x0');
    assert.equal(g.compactedMemory(f),null);
    for(const protectedFlag of [{authorOriginalContent:'原文'},{isSecret:true},{manual:true},{isCore:true},{authorRevoked:[b]}]){
        const h=await legacy([water]);
        Object.assign(h.g.facts.get('x0'),protectedFlag);
        assert.equal(h.g.planMemoryQuality(()=>water).changed,0);
    }
});
test('单人补缺也过滤纯动作，保留新知，不计作授权失败',()=>{
    const src={text:series.join(''),refs:[[1,'test']]};
    const raw=JSON.stringify({items:[{source:0,memories:series.map(content=>({content,quote:content,sourceType:'ACTOR'}))}]});
    const [result]=decodeNpcRepair(raw,[src],{id:a,name:a,aliases:[]});
    assert.equal(result.rejected,0);
    assert.deepEqual(result.candidates.map(r=>r.content),[letter]);
});
const cluster=['沈星调整了坐姿。','沈星换了个姿势。','沈星转过头。'];
const qualityCall=req=>req.systemPrompt.includes('HARO_MEMORY_QUALITY');
test('智能补缺与回复后后台复核只调用分析接口，一批处理，逐项保留和恢复',async()=>{
    for(const gap of [true,false]){
        const h=await host({mode:'inline',chat:gap?[user(),story(cluster.join(''))]:[user()],
            reply:req=>qualityCall(req)?{items:[{id:1,action:'routine'},{id:2,action:'keep'},{id:3,action:'routine'}]}:backfill(cluster)});
        if(gap) await h.ui.start('gap');
        else await h.receive(cluster.join(''),packet(cluster));
        const calls=h.calls.filter(c=>qualityCall(c.req));
        assert.equal(calls.length,1,'gap='+gap+' '+h.calls.map(c=>c.req.systemPrompt.slice(0,40)));
        assert.equal(calls[0].cfg.profileId,'analysis');
        assert.equal(JSON.parse(calls[0].req.prompt).items.length,3);
        assert.deepEqual(Array.from(h.ui.inspectNpc(a).items,r=>r.content),[cluster[1]]);
        assert.equal(h.ui.inspectNpc(a).compacted.length,2);
        assert.equal(h.g.knowledgeEdges.get(a).size,3);
        reload(h.g);
        await h.ui.start('gap');
        assert.equal(h.calls.filter(c=>qualityCall(c.req)).length,1);
    }
});
test('分析异常或回包越界保留原条目，不打断建图，不给新角色补授权',async()=>{
    for(const answer of [null,{items:[{id:1,action:'merge'},{id:2,action:'routine'},{id:2,action:'keep'},{id:7,action:'routine'}]}]){
        const h=await host({chat:[user(),story(cluster.join(''))],reply:req=>{
            if(!qualityCall(req))return backfill(cluster);
            if(!answer)throw Error('分析接口异常');
            return answer;
        }});
        const r=await h.ui.start('gap');
        assert.ok(r.succeeded);
        assert.equal(h.calls.filter(c=>qualityCall(c.req)).length,1);
        assert.equal(h.ui.inspectNpc(a).items.length,3);
        assert.equal(h.g.knowledgeEdges.get(p)?.size||0,0);
    }
});
test('第三人称同楼没有主角，仅因模型把主角填进每条目击不能越权，也不能反复补抽',async()=>{
    const lines=['会议上，主席提出罢免财务主管的议案。','沈星举手投了赞成票。','散会后，沈星喝了一口水，发现水里有一股奇怪的苦味。'];
    const h=await host({chat:[user(),story(lines.join(''))],reply:()=>({items:[{source:0,participants:[p,'主席',a],
        events:lines.map((text,i)=>({text,actors:[i?a:'主席'],witnesses:[p],line:i+1}))}]})});
    const result=await h.ui.start('gap');
    assert.equal(h.g.knowledgeEdges.get(p)?.size||0,0);
    assert.equal(h.ui.inspectNpc(a).items.length,2);
    assert.equal(result.partialCount,0);
    reload(h.g);
    await h.ui.start('gap');
    assert.equal(h.calls.length,1);
});
test('旁人在场并不表示知道信中通知，通知也不自动成为承诺',async()=>{
    const text='苏晴站在门边。'+letter;
    const h=await host({chat:[user(),story(text)],reply:()=>({items:[{source:0,participants:[a,b],
        events:[{line:2,text:letter,actors:[a],witnesses:[b]}]}]})});
    await h.ui.start('gap');
    assert.equal(h.g.knowledgeEdges.get(b)?.size||0,0);
    assert.equal(h.ui.inspectNpc(a).items[0]?.content,letter);
    assert.equal(h.g.commitments.size,0);
});
test('逗号串起的一连串动作、第一第二第三人称，只把原句里无后果的步骤归入通知',()=>{
    for(const role of ['我','你','他',a]){
        const quote=role+'抬了手，喝了水，看了信，得知明天上午九点要开会。';
        const input=packet(['沈星抬了手。','沈星喝了水。','沈星看了信。',letter]);
        for(const f of [...input.facts,...input.grants])f.quote=quote;
        const retained=routeSceneFacts(input,quote);
        assert.deepEqual(retained.facts.map(f=>f.content),[letter],role);
        assert.equal(retained.grants[0].quote,quote);
        assert.equal(routeSceneFacts(input,quote+'她随即意识到水里有毒。').facts.some(f=>f.content==='沈星喝了水。'),true);
    }
});
test('同一收件人轻微改述才送复核，改期、收件人变化和同词不同地点不合并',async()=>{
    const lines=['沈星得知北岸档案馆周五上午九点开会。','沈星再次确认北岸档案馆将于周五上午九点开会。'];
    const {g}=await legacy(lines);
    const {items}=g.planMemoryQuality(()=>lines.join(''));
    assert.equal(items.length,1);
    assert.equal(items[0].target.f.id,'x0');
    assert.deepEqual(g.applyQualityReview(items,{items:[{id:1,action:'merge'}]}),{changed:1,hidden:1});
    assert.equal(g.compactedMemory(g.facts.get('x1')).kind,'merged');
    g.facts.get('x0').content='沈星得知南岸档案馆周五上午九点开会。';
    assert.equal(g.compactedMemory(g.facts.get('x1')),null);
    assert.equal(g.applyQualityReview(items,{items:[{id:1,action:'merge'}]}).changed,0);
});
test('主角三种人称走智能补缺，抬手喝水不入库，知晓会议不回填给旁人',async()=>{
    for (const [pov,role] of [['first','我'],['second','你'],['third',p]]) {
        const text=role+'抬了手。'+role+'喝了水。'+role+'看了信。'+role+'从信中得知明天九点开会。';
        const rows=[p+'抬了手。',p+'喝了水。',p+'看了信。',p+'从信中得知明天九点开会。'];
        const h=await host({pov,chat:[user(),story(text)],reply:()=>({items:[{source:0,participants:[p],
            events:rows.map((text,i)=>({text,actors:[p],line:i+1}))}]})});
        const result=await h.ui.start('gap');
        const info=h.ui.inspectNpc(h.g.activePersonaId);
        assert.deepEqual(Array.from(info.items,it=>it.content),rows.slice(3),pov);
        assert.equal(result.partialCount,0);
        assert.equal(h.g.commitments.size,0);
        assert.equal(h.calls.length,1);
    }
});
test('实时内联按实际读者核验，看到读信与听到宣读不同',async()=>{
    for(const [line,expected] of [[letter,0],['沈星大声宣读信中内容：“明天上午九点要开会。”',1]]){
        const h=await host({mode:'inline'});
        const input=packet([line]);
        input.present.push(b);
        input.trackedNpcs.push(b);
        input.grants.push(claim(b,'x0',line,'WITNESS'));
        await h.receive('苏晴站在门边。'+line,input);
        assert.equal(h.g.knowledgeEdges.get(b)?.size||0,expected);
        assert.equal(h.g.knowledgeEdges.get(a)?.size,1);
    }
});
test('精简模型回包期间切换原文不会将旧答案写回新分支',async()=>{
    const h=await host({mode:'inline',reply:req=>{
        if(!qualityCall(req))return {};
        h.chat[1].mes='<ta_zh>一个不同的版本。</ta_zh>';
        return {items:cluster.map((_,i)=>({id:i+1,action:'routine'}))};
    }});
    await h.receive(cluster.join(''),packet(cluster));
    assert.equal(h.calls.filter(c=>qualityCall(c.req)).length,1);
    assert.equal(Array.from(h.g.facts.values()).some(f=>f.qualityMark),false);
});
test('前一楼要求投票或提及下药时，即使回复只有短动作也保留，不能从用户原文补写隐情',async()=>{
    for(const [mes,line] of [['请愿意同行的人举手表决。',hand],['我暗中给杯子里的水下了药。',water]]){
        const h=await host({chat:[{...user(),mes},story(line)],reply:()=>backfill([line])});
        await h.ui.start('gap');
        reload(h.g);
        h.e.reconcileAttributionInChat(h.ctx);
        assert.deepEqual(Array.from(h.ui.inspectNpc(a).items,f=>f.content),[line]);
        assert.equal(h.g.facts.size,1);
    }
});
test('兼容分析模型直接返回投票数组，任务和编号独立验证；全部精简仍能查看原记录',async()=>{
    const h=await host({chat:[user(),story(cluster.join(''))],reply:req=>{
        if (!qualityCall(req))return backfill(cluster);
        const {items}=JSON.parse(req.prompt);
        return items.map(({id,task})=>({id,action:task}));
    }});
    await h.ui.start('gap');
    const role=h.ui.inspectNpc(a);
    assert.equal(role.items.length,0);
    assert.equal(role.compacted.length,3);
    assert.match(role.emptyReason,/精简 3 条/);
    const {factId,content}=role.compacted[0];
    const expected={chatId:h.ctx.chatId,version:h.g.graphVersion,floor:1,content};
    vm.runInNewContext('storeState.blockedGraphChat=storeState.activeGraphChatId',h.e);
    assert.equal(await h.ui.restoreCompacted(factId,expected),false);
    assert.equal(h.ui.inspectNpc(a).compacted.length,3);
});
test('信件同句出现旁观者名字仍须区分共读、看着别人读和只知道阅读动作',async()=>{
    for(const [quote,content,shared] of [
        ['苏晴站在门边，'+letter,letter,false],
        ['苏晴看着'+letter,letter,false],
        ['苏晴和沈星一起读完信，得知明天上午九点要开会。',letter,true],
        ['苏晴看着沈星读完信。','沈星读完信。',true]
    ]){
        const h=await host({chat:[user(),story(quote)],reply:()=>({items:[{source:0,participants:[a,b],
            events:[{line:1,text:content,actors:[a],witnesses:[b]}]}]})});
        const r=await h.ui.start('gap');
        assert.equal(h.g.knowledgeEdges.get(b)?.size||0,Number(shared),quote);
        assert.equal(h.g.knowledgeEdges.get(a)?.size,1,quote);
        assert.equal(r.partialCount,0);
    }
});
