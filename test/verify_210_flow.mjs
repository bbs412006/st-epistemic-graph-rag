// From the repository root use Node 24 and run node test/verify_210_flow.mjs.
// Offline synthetic characterization. Only use with trusted local Haro sources.
// No real HTTP requests, credentials, browser storage or saved chat files.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {setImmediate as flush} from 'node:timers/promises';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const local = p=>import(pathToFileURL(resolve(p)));
const {bootHarness}=await local('test/host_fixture.mjs');
const {floorStamp}=await local('backfill.js');
const {analysisSnapshot}=await local('analysis_snapshot.js');
const {LongTermEpistemicGraph}=await local('long_term_graph_rag.js');
const lore=await local('lore_profile_sync.js');
const npc='沈星', line='沈星把钥匙放在书桌上。', raw=x=>'<ta_zh>'+x+'</ta_zh><ta_record>小结甲</ta_record>';
const row=x=>({is_user:false,swipe_id:0,name:npc,mes:raw(x)});
const speaker=()=>({is_user:true,name:'林舟',mes:'沈星，书桌上的钥匙呢？',swipe_id:0});
const api=key=>({mode:'openai-compatible',model:key,baseUrl:'https://'+key+'.invalid/v1',apiFormat:'openai'});
async function setup(){
 const chat=[row(line),speaker()];
 const h=await bootHarness({chatId:'offline',chat});
 const {ctx,graph,idxSandbox:env,wandActions:ui,handlers}=h, calls=[], prompts=new Map();
 Object.assign(ctx,{async saveMetadata(){},name1:'林舟'});
 Object.assign(env,lore,{analysisSnapshot,structuredClone,LongTermEpistemicGraph,
   refreshMemoryPanel(){}, setExtensionPrompt:(k,v)=>prompts.set(k,v),
   saveSettings:async()=>handlers.get('settings_updated')?.(),
   generateSummary:async(cfg,opts)=>{
      calls.push({target:cfg.model,hasReply:opts.prompt.includes('答复样本'),isJudge:opts.prompt.includes('[TURN CONTEXT]')});
      return JSON.stringify({overallScore:3,verdict:'ok',itemVerdicts:[{id:'f1',mark:'noise'}]});
   }});
 Object.assign(env.getSettings(),{speakerMode:'manual',activeSpeaker:npc,autoJudgeRecall:true,autoApplyJudgeFeedback:true,autoSeedProfileFromLore:false,realtimeBuildMode:'inline',includeTags:'ta_zh',autoHideCoveredFloors:false,analysisAccess:'public',summaryApi:api('build'),analysisApi:api('score-a')});
 h.taBridgeObj.presetVersion='1.6.0.18';
 await graph.ingestEvent({event:{id:'origin',messageId:0,participants:[npc],floorStamp:floorStamp(chat[0])},
 facts:[{id:'key',shortId:'f1',content:line,entities:[npc,'钥匙']}],
 epistemicGrants:[{npcId:npc,factId:'key',sourceType:'ACTOR'}]}, {skipEmbedding:true});
 const prep=async(verified=true)=>{
   await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
   if(verified) await handlers.get('chat_completion_settings_ready')({type:'normal',messages:[
     {role:'system',content:prompts.get('epistemic_graph_rag')},{role:'user',content:chat.at(-1).mes,__taFloor:chat.length-1}
   ]});
 };
 const finish=async()=>{
   const i=chat.push(row('答复样本，钥匙还在。'))-1;
   await handlers.get('message_received')(i,'normal');
   await handlers.get('generation_ended')();
   await flush();
 };
 const drain=async()=>{await flush();await vm.runInNewContext('jobState.silentExtractChain',env);await flush()};
 const latest=()=>ui.getLogs().entries.find(e=>e.kind==='recall');
 const stats=()=>{const e=latest();return {log:!!e,delivery:e?.deliveryStatus,emitted:e?.emittedCount,score:e?.aiEval?.status||e?.autoJudgeStatus||null,requests:calls,noise:graph.knowledgeEdges.get(npc)?.get('key')?.noiseCount||0}};
 return {...h,chat,calls,env,ui,prep,finish,drain,stats,latest,bridge:env.window.__haroMemory__};
}
const results={};
for(const variant of ['baseline','unverified','changedAnalysis','earlierRecap','sameRecap','swipe','evicted','changedUser']){
 const h=await setup();
 await h.prep(variant!=='unverified');
 const stage=h.bridge.beginLinkedStage('summary',h.ctx.chatId,2);
 await h.finish();
 assert.equal(h.latest()?.autoJudgeStatus,'judgeLinked');
 if(variant==='changedAnalysis')await h.ui.saveApis({onlyKind:'analysis',analysis:api('score-b')});
 if(variant==='sameRecap')h.chat[2].mes=h.chat[2].mes.replace('小结甲','小结乙');
 if(variant==='earlierRecap')h.chat[0].mes=h.chat[0].mes.replace('小结甲','小结乙');
 if(variant==='swipe')h.chat[2].swipe_id=1;
 if(variant==='changedUser')h.chat[1].mes='修改提问';
 if(variant==='evicted')for(let i=0;i<120;i++)h.env.recordMemoryOp(h.ctx.chatId,{opType:'simulation',title:'样本'});
 stage.close('skip');
 await h.drain();
 results[variant]=h.stats();
}
{
 const variants=['inherit','profile','unresolved','clear'];
 for(const variant of variants) {
  const h=await setup();
  const settings=h.env.getSettings();
  const profiles=variant==='unresolved'?[]:[{id:'primary',api:'custom',model:'draft','api-url':'https://a.invalid'}];
  if (variant==='inherit') settings.analysisApi={mode:'inherit'};
  if (variant==='profile'||variant==='unresolved') {
   h.ctx.extensionSettings={connectionManager:{profiles}};
   h.ctx.ConnectionManagerRequestService={getProfile:id=>profiles.find(p=>p.id===id),getSupportedProfiles:()=>profiles};
   settings.analysisApi={mode:'profile',profileId:'primary'};
  }
  await h.prep();
  if(variant==='unresolved') profiles.push({id:'primary',api:'custom',model:'late'});
  const hold=h.bridge.beginLinkedStage('summary',h.ctx.chatId,2);
  await h.finish();
  assert.equal(h.latest()?.autoJudgeStatus,'judgeLinked');
  if (variant==='profile') profiles[0]['api-url']='https://b.invalid';
  if (variant==='inherit') settings.summaryApi=api('new-build');
  if (variant==='clear') await h.ui.clearLogs();
  hold.close('done');
  await h.drain();
  assert.equal(h.calls.length,0,'old materials sent on '+variant);
  if(variant!=='clear') assert.equal(h.latest()?.autoJudgeStatus,'judgeRoute',variant);
  assert.equal(h.stats().noise,0);
 }
}
{
 const h=await setup(), gate=Promise.withResolvers();
 const snapshot=()=>!!h.bridge.getAnalysisSnapshot({chatId:h.ctx.chatId,toIndex:0});
 const initial=snapshot();
 const work=h.env.queueTurnTask(h.ctx.chatId,'vector',()=>gate.promise);
 await flush(); const during=snapshot();
 const query={chatId:h.ctx.chatId,toIndex:0,purpose:'analysis'};
 const readyScope=h.bridge.readiness(query);
 assert.equal(readyScope.ready,true,JSON.stringify(readyScope));
 assert.equal(readyScope.canRun,false);
 assert.ok(h.bridge.getAnalysisSnapshot({...query,branch:readyScope.branch}));
 assert.equal(h.bridge.getAnalysisSnapshot({...query,branch:'wrong'}),null);
 assert.equal(h.bridge.readiness({...query,perspective:'director'}).ready,false);
 let released=false;
 const ready=h.bridge.prepareAnalysis(h.ctx.chatId).then(v=>{released=true;return v});
 await flush(); const waited=!released;
 await h.prep();
 const foreground=!!h.latest();
 gate.resolve();await work;
 results.vector={initial,during,waited,foreground,prepared:await ready,after:snapshot()};
}
{
 const h=await setup(), gate=Promise.withResolvers(), order=[];
 const old=h.env.queueTurnTask(h.ctx.chatId,'judge',async()=>{order.push('judgeStart');await gate.promise;order.push('judgeEnd')});
 await flush();
 const next=h.env.queueTurnTask(h.ctx.chatId,'graph',async()=>order.push('graph'));
 await flush(); const graphWaited=!order.includes('graph');
 gate.resolve();await Promise.all([old,next]);
 results.priority={graphWaited,order};
}
for (const action of ['deleteScored','swipeScored','editScored']) {
 const h=await setup();
 await h.prep(); await h.finish(); await h.drain();
 const before={count:h.graph.getRecallCounts(npc).get('key')||0,noise:h.stats().noise,receipts:h.graph.judgeFeedback.size};
 if(action==='deleteScored'){
  h.chat.pop();await h.handlers.get('message_deleted')(2);
 }else if(action==='swipeScored'){
  const r=h.chat[2];r.swipes=[r.mes,raw('新候选')];r.swipe_id=1;r.mes=r.swipes[1];await h.handlers.get('message_swiped')(2);
 }else{
  h.chat[2].mes=raw('完全不同的后文');await h.handlers.get('message_edited')(2);
 }
 await h.drain();
 results[action]={before,after:{count:h.graph.getRecallCounts(npc).get('key')||0,noise:h.stats().noise,receipts:h.graph.judgeFeedback.size}, retained:h.graph.facts.has('key')};
}
{
 const h=await setup();
 await h.prep(); await h.finish(); await h.drain();
 h.chat.push(speaker()); await h.prep();
 const held=h.bridge.beginLinkedStage('ruby',h.ctx.chatId,4);
 await h.finish();assert.equal(h.latest()?.autoJudgeStatus,'judgeLinked');
 h.chat[2].mes=h.chat[2].mes.replace('小结甲','小结乙');
 held.close('done'); await h.drain();
 results.previousAssistantRecap={floor:h.latest().floor,status:h.latest().autoJudgeStatus,score:h.latest().aiEval?.status||null,total:h.calls.length};
}
{
 const h=await setup();
 const chapters=await local('chapter_consolidation.js');
 Object.assign(h.env,chapters);
 for(let i=1;i<=5;i++){
  const content='沈星接到第'+i+'封信。';
  h.chat[i]=row(content);
  await h.graph.ingestEvent({event:{id:'e'+i,messageId:i,participants:[npc],floorStamp:floorStamp(h.chat[i])},
    facts:[{id:'letter'+i,content}],epistemicGrants:[{npcId:npc,factId:'letter'+i,sourceType:'ACTOR'}]}, {skipEmbedding:true});
 }
 const opts={minFactsPerChapter:4,keepRecentFloors:0};
 const gate=Promise.withResolvers();
 let pending=0,peak=0,requests=0;
 h.env.generateSummary=async()=>{pending++;requests++;peak=Math.max(peak,pending);await gate.promise;pending--;return '{"picks":[1]}';};
 const t1=h.ui.consolidateNpcChapters(npc,opts);
 const t2=h.ui.consolidateNpcChapters(npc,opts);
 await flush();
 const busy=h.bridge.isBusy();
 gate.resolve();
 const done=await Promise.allSettled([t1,t2]);
 results.twoChapterActions={requests,peak,busy,settled:done.map(t=>t.status),chapters:h.graph.getNpcChapters(npc).length};
}
{
 const {buildRecallJudgePrompt, parseRecallJudgeResponse}=await local('recall_judge.js');
 const item=(i,p)=>({shortId:p+i, factId:p+'-long-'+i, npcId:npc,messageId:0,emitted:true,effectiveText:'剧情样本'+i});
 const e={speaker:npc,items:Array.from({length:17},(_,i)=>item(i+1,'f')),
  runnerUpCandidates:Array.from({length:11},(_,i)=>item(i+1,'r'))};
 const prompt=buildRecallJudgePrompt(e);
 const score=parseRecallJudgeResponse(JSON.stringify({overallScore:3,itemVerdicts:[{id:'f17',mark:'noise'}],missedCandidates:[{id:'r11'}]}),e);
 results.truncatedIDs={inPrompt:[prompt.includes('id=f17 '),prompt.includes('id=r11 ')],accepted:[score.itemMarks['f-long-17']==='noise',score.missedCandidates.some(c=>c.factId==='r-long-11')]};
}
{
 const h=await setup();
 await h.prep();await h.finish();await h.drain();
 const start=h.stats().noise;
 const e=h.latest();
 const counts=[h.graph.getRecallCounts(npc).get('key')||0];
 await h.ui.clearLogs();await h.drain();
 counts.push(h.graph.getRecallCounts(npc).get('key')||0);
 results.clearAfter={graded:e.aiEval?.status,counts,noise:[start,h.stats().noise]};
}
assert.equal(results.baseline.noise,1);
assert.equal(results.unverified.noise,0);
assert.equal(results.changedAnalysis.requests.length,0);
assert.equal(results.changedAnalysis.score,'judgeRoute');
for(const variant of ['earlierRecap','previousAssistantRecap','sameRecap']) assert.equal(results[variant].score,'done');
for(const variant of ['swipe','changedUser']) assert.equal(results[variant].requests.length,0);
for(const variant of ['deleteScored','swipeScored','editScored']) {
 assert.equal(results[variant].before.noise,1);
 assert.deepEqual(results[variant].after,{count:0,noise:0,receipts:0});
}
assert.equal(results.evicted.log,false);
assert.equal(results.evicted.requests.length,1);
assert.equal(results.evicted.noise,1);
assert.deepEqual(results.priority.order,['judgeStart','judgeEnd','graph']);
assert.deepEqual(results.truncatedIDs.accepted,[false,false]);
assert.deepEqual(results.twoChapterActions,{requests:1,peak:1,busy:true,settled:['fulfilled','fulfilled'],chapters:1});
assert.deepEqual(results.clearAfter.noise,[1,1]);
assert.deepEqual(results.clearAfter.counts,[1,1]);
assert.deepEqual(results.vector,{initial:true,during:false,waited:true,foreground:true,prepared:true,after:true});
console.log('PROBE '+JSON.stringify(results));

// A manual action must bind its destination before waiting on a prior turn.
for(const mode of ['single','batch']){
 const h=await setup();
 h.env.getSettings().autoJudgeRecall=false;
 await h.prep();await h.finish();await h.drain();
 const gate=Promise.withResolvers();
 const work=h.env.queueTurnTask(h.ctx.chatId,'vector',()=>gate.promise);
 await flush();
 const run=()=>mode==='single'?h.ui.judgeRecallLog(h.latest().id):h.ui.judgePendingRecalls();
 const rejected=assert.rejects(run(),/分析连接/);
 h.env.getSettings().analysisApi=api('new-analysis');
 gate.resolve();
 await work; await rejected;
 assert.equal(h.calls.length,0,mode);
 await run();
 assert.equal(h.calls.length,1,mode);
 assert.equal(h.calls[0].target,'new-analysis');
 assert.equal(h.latest().aiEval.status,'done');
}
