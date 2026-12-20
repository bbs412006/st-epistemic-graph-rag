import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { sameCommitmentMoment as sameMoment } from '../commitment_time.js';
import { applyCommitmentChanges } from '../commitment_extraction.js';
import { soloAction, explicitLie } from '../action_evidence.js';
import { recentEvidence } from '../story_context.js';
import { createMemoryLogStore } from '../memory_logs.js';
import { buildRecallJudgePrompt, parseRecallJudgeResponse } from '../recall_judge.js';
import { stateKey } from '../role_engine.js';
import { extractAssistantStoryText, visibleGraphMarkup, floorStamp, planSources, previewBackfillFloor,
    formatBackfillSkipSummary, repairTurnReferences, assessFloorsRealtimeCoverage } from '../backfill.js';

const speaker='沈星', listener='陆离';
const roster=[speaker,listener,'陈苒'];
const filter={includeTags:'<ta_zh>'};
function fresh() {
    const g=new Graph();
    for (const p of roster) g.registerNpc(p);
    return g;
}

test('剧情日历有基准才能等价，错日、时段、无效日期和跨历法不结算',()=>{
    assert.ok(sameMoment('明天正午','第2天·正午','第1天·夜晚','第2天·正午'));
    assert.ok(sameMoment('明天正午','第二天 12:00','第一天·夜晚','第二天 12:00'));
    assert.ok(sameMoment('明天正午','2028/02/29 12:05','2028/02/28','2028/02/29 12:05'));
    for (const [next,origin,current] of [
        ['第2天·正午','','第2天·正午'],['第2天·正午','第1天','第3天·正午'],
        ['第2天·晚上','第1天','第2天·正午'],['第2天·正午','第1天','第2天·晚上'],
        ['第2天·正午','2026/03/01','2026/03/02'],['2026/02/29 12:00','2026/02/28','2026/02/29 12:00'],
        ['下周五','第1天','第2天·正午']
    ]) assert.ok(!sameMoment('明天正午',next,origin,current),next);
});

test('账本必须由原承诺者向原收件人实际交付，错物、反向、转交旁人、计划无效',()=>{
    const check=(quote,triggerTime='第2天·正午',storyTime='第2天·正午')=>{
        const g=fresh();
        const terms={id:'meet',content:'沈星承诺明天正午在北码头向陆离交付白色账本。',knowers:[speaker,listener],
            triggerItems:['白色账本'],triggerLocation:'北码头',withNpcs:[listener]};
        assert.ok(g.addCommitment({...terms,triggerTime:'明天正午',createdAtMsg:1,createdStoryTime:'第1天·夜晚',
            quote:'沈星当着陆离的面向他承诺明天正午在北码头交付白色账本。陆离听完当面答应了沈星。'}));
        applyCommitmentChanges(g,[{...terms,action:'fulfill',quote,triggerTime}],{
            floor:3,storyTime,prose:quote,contextNpcs:roster,resolvePerson:n=>n
        });
        return g.listCommitments()[0].status;
    };
    const yes='正午，沈星在北码头把白色账本交给陆离。';
    assert.equal(check(yes),'fulfilled');
    assert.equal(check(yes,'下周五'),'open');
    assert.equal(check(yes,'明天正午','第3天·正午'),'open');
    assert.equal(check(yes,'','第3天·正午'),'open');
    for(const no of ['正午，陆离在北码头把白色账本交给沈星。','正午，沈星在北码头把白色账本交给陈苒。',
        '沈星把白色账本的副本交给陆离。','沈星把黑色账本交给陆离。','沈星计划把白色账本交给陆离。']) {
        assert.equal(check(no),'open',no);
    }
});

test('仅凭在场、改写、目击、否定、转述或含糊的指代不能补亲历',()=>{
    const g=fresh(), line='沈星独自在西街买了船票。', fact={isSecret:true,content:line};
    assert.ok(soloAction(g,fact,speaker,line));
    for(const s of ['如果'+line,'没有人知道'+line,'陆离说：“'+line+'”',line+line,'沈星独自在西街目击有人买了船票。','沈星独自在西街让陆离买了船票。']) {
        assert.equal(soloAction(g,{...fact,content:s.includes(line)?line:s},speaker,s),false,s);
    }
    for (const flags of [{manual:true},{authorRevoked:[speaker]},{requiresAbilities:['透视']},{subtle:true},{narratorChoice:'off'}]) {
        assert.equal(soloAction(g,{...fact,...flags},speaker,line),false);
    }
    const content='沈星故意骗陆离说：“船票在树下。”', quote=content+'陆离只听到了这句话，信以为真。';
    const grant={sourceType:'HEARSAY',npcId:listener,sourceNpc:speaker,distortedContent:'船票在树下。',quote};
    assert.ok(explicitLie(grant,{content},roster,quote));
    for (const alt of [{distortedContent:'船票在树下。实际在船上。'},{quote:content},{sourceNpc:'陈苒'}]) {
        assert.ok(!explicitLie({...grant,...alt},{content},roster,quote));
    }
    assert.ok(!explicitLie(grant,{content},roster,'如果'+quote));
});

test('旧存档中有原句的独处换藏可恢复，撤销后不复活，非逐字记录保留原楼',async()=>{
    const old=fresh(),chat=[];
    const lines=['沈星夜里独自上到北港钟楼顶层，把铜钥匙放进窗台的蓝釉罐里，盖好罐盖，以袖擦过窗台，掩上铁门退下。',
        '沈星独自在钟楼顶层掀开蓝釉罐的盖子，从罐底取回铜钥匙，随后扣回盖子。'];
    for (const [i,line] of lines.entries()) {
        const n=2*i+1;
        chat.push({is_user:true,mes:'下一步'},{is_user:false,mes:line});
        await old.ingestEvent({event:{id:'e'+n,messageId:n,participants:[speaker],trackedNpcs:[speaker],
            floorStamp:floorStamp(chat[n]),coverageComplete:true,coveredPairFloors:[n-1,n]},
            facts:[{id:'k'+n,content:line,entities:[speaker,'铜钥匙'],isSecret:true}],epistemicGrants:[]},{skipEmbedding:true});
        for(const index of [n-1,n]) old.coveredFloors.set(index,floorStamp(chat[index]));
        assert.equal(old.isCoveredFloor(n,chat[n],chat),false);
        assert.equal(old.isCoveredFloor(n-1,chat[n-1],chat),false);
        assert.ok(old.floorEvidence(n).gap);
        assert.equal(assessFloorsRealtimeCoverage([n],chat,old,{requireKnowledge:true}).covered,false);
    }
    const g=fresh();
    const data=structuredClone(old.serialize());
    delete data.stateSchema;
    g.deserialize(data);
    assert.equal(g.reconcileAttribution(()=> '钥匙已放好。').repaired,0);
    assert.equal(g.reconcileAttribution(n=>chat[n].mes).repaired,2);
    assert.equal(g.reconcileAttribution(n=>chat[n].mes).repaired,0);
    for(const floor of [1,3]) {
        assert.equal(g.knowledgeAt(speaker,'k'+floor)?.sourceType,'ACTOR');
        assert.equal(g.knowledgeAt(listener,'k'+floor),null);
        assert.equal(g.isCoveredFloor(floor,chat[floor],chat),true);
    }
    g.revokeKnowledge(speaker,'k3');
    assert.equal(g.reconcileAttribution(n=>chat[n].mes).repaired,0);
    assert.equal(g.floorEvidence(3).gap,true);
});

test('同层有一条已知公开事实也不能掩盖无授权的秘密',async()=>{
    const g=fresh();
    await g.ingestEvent({event:{id:'evt',messageId:1,participants:[speaker]},facts:[
        {id:'public',content:'沈星买了船票。'},{id:'private',content:'钥匙放在树下。',isSecret:true}
    ],epistemicGrants:[{npcId:speaker,factId:'public',sourceType:'ACTOR'}]},{skipEmbedding:true});
    const check=g.floorEvidence(1,null,true);
    assert.deepEqual(check.owners,[speaker]);
    assert.equal(check.held,1);
    assert.equal(check.gap,true);
    assert.equal(check.reason,'missingEvidence');
});

test('伤势以部位和人物为单位，左右不能串联，不确定状态不覆盖',()=>{
    const g=fresh();
    const key=(field,value,entity=speaker)=>stateKey(g,{entity,field,value},1);
    assert.equal(key('伤势','右臂骨折'),key('右臂伤势','痊愈'));
    assert.equal(key('左脚踝','已痊愈'),key('伤势','左踝扭伤'));
    assert.notEqual(key('右臂伤势','痊愈'),key('左臂伤势','痊愈'));
    assert.notEqual(key('右臂伤势','痊愈'),key('右臂伤势','痊愈',listener));
    assert.equal(key('伤势','右臂可能骨折'),'');
});

test('顶层线索匹配不唯一或引文改写时不自动绑定',()=>{
    const g=fresh(), prose='沈星发现了蓝色纸条。沈星打开了蓝色纸条。';
    const facts=prose.split('。').slice(0,2).map((line,i)=>({id:String(i+1),content:line+'。'}));
    const row={facts,present:[speaker],grants:[{npcId:speaker,factId:'1',sourceType:'ACTOR',quote:facts[0].content}],
        narrative:[{key:'蓝色纸条',status:'open'}]};
    assert.equal(repairTurnReferences(row,prose,g).unboundThreads,1);
    row.narrative[0].factId='1';
    assert.equal(repairTurnReferences(row,prose,g).facts[0].narrative.key,'蓝色纸条');
    row.grants[0].quote='沈星找到了蓝色纸条。';
    assert.equal(repairTurnReferences(row,prose,g).unboundThreads,1);
});

const quote='沈星右臂已经痊愈。';
const block='<ta_zh><ta_time>第2天·正午</ta_time>'+quote+'</ta_zh>';
const raw='<<ta_plan>>内部计划\n'+block.replace('<ta_zh>','<<ta_zh>>')+'<ta_graph_delta>隐藏内容</ta_graph_delta>';
const row=mes=>({is_user:false,name:speaker,swipe_id:0,extra:{},mes});

test('计划缺结束标签时隔离全文和增量，含多个正文、示例、私密标签或缺时间不能补提',()=>{
    const diagnostics={};
    assert.equal(extractAssistantStoryText(raw,filter,1).status,'unclosed_plan');
    assert.ok(!visibleGraphMarkup(raw,filter).includes('隐藏内容'));
    assert.equal(planSources({chat:[row(raw)]},'',null,false,{storyFilter:filter,diagnostics}).length,0);
    assert.match(formatBackfillSkipSummary(diagnostics),/未闭合.*#0/);
    assert.equal(extractAssistantStoryText(raw.replace('内部计划','内部计划</ta_plan>'),filter,1).text.includes(quote),true);
    for(const s of [raw+block,raw.replace('内部计划','标签示例'),raw.replace(/<ta_time>.*?<\/ta_time>/,''),raw.replace(quote,'<ta_inner>'+quote+'</ta_inner>')]) {
        assert.ok(!previewBackfillFloor(row(s),filter,1).candidate);
    }
});

test('单楼确认只处理候选，不向副接口发送计划或其他楼，重复点击、换候选和改楼均不重发',async()=>{
    const chat=[{is_user:true,name:'沈岚',mes:'检查伤势。',extra:{}},row(raw),row('其他楼内容')];
    const {ctx,idxSandbox:env,graph:g,wandActions:ui}=await bootHarness({chat,withBridge:false});
    Object.assign(ctx,{name1:'沈岚',user_avatar:'p',async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{...filter,autoHideCoveredFloors:false,autoSeedProfileFromLore:false});
    const requests=[];
    Object.assign(env,{LongTermEpistemicGraph:Graph,structuredClone,refreshMemoryPanel(){},generateSummary:async(_api,req)=>{
        requests.push(req.prompt);
        return JSON.stringify({items:[{source:0,participants:[speaker],facts:[{id:'a',content:quote,quote,entities:[speaker]}],
            grants:[{npcId:speaker,factId:'a',sourceType:'ACTOR',quote}]}]});
    }});
    const p=ui.previewFloor(1);
    assert.deepEqual(Array.from((await ui.previewBackfill()).unclosedPlanFloors),[1]);
    assert.equal(p.text,'');
    assert.ok(p.candidate.endsWith(quote));
    assert.equal((await p.recover()).completed,1);
    assert.equal((await p.recover()).completed,0);
    assert.equal(requests.length,1);
    assert.match(requests[0],/沈星右臂已经痊愈/);
    assert.doesNotMatch(requests[0],/内部计划|隐藏内容|其他楼内容/);
    assert.equal(chat[1].mes,raw);
    assert.equal(g.facts.size,1);
    assert.equal(g.knowledgeEdges.get(speaker)?.size,1);
    assert.ok([...g.events.values()][0].backfill.confirmedBody);
    assert.equal(ui.previewFloor(1).confirmed,true);
    assert.equal(ui.previewFloor(1).recover,undefined);
    assert.deepEqual(Array.from((await ui.previewBackfill()).confirmedBodyFloors),[1]);
    chat[1].swipe_id=1;
    await assert.rejects(p.recover(),/重新预览/);
    chat[1].swipe_id=0;
    chat[1].mes+='编辑';
    await assert.rejects(p.recover(),/重新预览/);
    assert.equal(requests.length,1);
});

test('评分只核对同一角色已发送提醒、近期原句，撤回后清空，过期与越权独立',()=>{
    const store=createMemoryLogStore({storage:null});
    const item={factId:'f1',npcId:speaker,effectiveText:quote,messageId:3,emitted:true};
    const entry=store.appendRecall('A',{floor:7,queryText:'船长在岸边发现线索。',isSceneMode:true,sceneNpcs:[speaker,listener],triggerType:'normal',items:[item],
        runnerUpCandidates:[{...item,factId:'f2'},{...item,factId:'f3',effectiveText:'船票'},
            {...item,factId:'f3',npcId:listener,effectiveText:'船票'}]});
    const ownMemory='【待兑现约定】船票';
    const followups=[{owners:[speaker],factId:'f3',kind:'promise',line:ownMemory},
        {owners:[listener],kind:'thread',line:'未发出的秘密'}];
    const content='<ta_zh><ta_time>第2天·正午</ta_time>'+quote+'</ta_zh>';
    const recent=recentEvidence([{role:'assistant',__taFloor:3,content},{role:'assistant',__taFloor:4,content:'别的正文'},
        {role:'assistant',__taFloor:5,content:'船长在岸边发现线索。'}],
        [{role:'assistant',floor:3,content},{role:'assistant',floor:5,content:'船长在岸边发现线索。'}]);
    store.recordOutgoing('A',entry.id,{verified:true,ownMemory,recent,followups});
    const log=store.getEntry('A',entry.id),prompt=buildRecallJudgePrompt(log);
    assert.match(prompt,/VERIFIED_RECENT_EVIDENCE\]\n#3 沈星/);
    assert.match(prompt,/VERIFIED_FOLLOWUPS\]\n沈星 · 【待兑现约定】船票/);
    assert.match(prompt,/#5 · 船长在岸边发现线索/);
    assert.doesNotMatch(prompt,/别的正文|未发出的秘密/);
    const result=parseRecallJudgeResponse(JSON.stringify({overallScore:3,itemVerdicts:[{id:speaker+'::f1',mark:'stale'}],
        missedIds:[speaker+'::f2',speaker+'::f3',listener+'::f3']}),log);
    assert.equal(result.itemMarks[speaker+'::f1'],'stale');
    assert.deepEqual(result.missedCandidates.map(c=>c.npcId),[listener]);
    store.recordOutgoing('A',entry.id,{verified:false,recheck:true});
    assert.doesNotMatch(buildRecallJudgePrompt(store.getEntry('A',entry.id)),/VERIFIED_RECENT_EVIDENCE|待兑现约定/);
});
