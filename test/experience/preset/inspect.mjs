import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import vm from 'node:vm';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const P=process.env.TRANSAM_FILE,repo=path.resolve(process.env.HARO_DIR)
const {rowData,missingFoldedOriginal}=await import(pathToFileURL(repo+'/backfill.js'))
const read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const p=read(P),scripts=p.extensions.tavern_helper.scripts.map(s=>s.content)
const nativeDice=['1.5.1.16','1.6.0.9','1.6.0.18','2.1.0.2','2.1.1.0','2.1.2.2'].includes(p.extensions.transam_console.presetVersion);
const hasHE=Boolean(p.extensions.transam_console.tierPacks?.commonHE);
const allTiers=hasHE?['4H','HE','4N','4C','4H']:['4H','4N','4C','4H'];
for (const [i,tag] of [[0,'P24-folded-history'],nativeDice?[5,'P35-haro-native-dice']:[2,'P24-draw-feedback'],[4,'P24-history-console'],[5,'preserve-continued-segments']]) assert.ok(scripts[i].includes(tag),tag+' 补丁未加载');
// Only these two legacy fields are used. Exercise the migration with a fixed 4A input.
const observed=new Map();
const log=(label,o)=>{
 const id=label.split(' ')[0];
 observed.set(id==='H'?'H/'+o.mode:id,JSON.parse(JSON.stringify(o)));
 console.log(label,JSON.stringify(o));
}
log('输入文件SHA256',crypto.createHash('sha256').update(fs.readFileSync(P)).digest('hex'))
const range=(n,start,end)=>from(scripts[n],start,end)+'\n'
const one=(n,fragment)=>{const a=scripts[n].split('\n').filter(l=>l.includes(fragment));assert.equal(a.length,1,fragment);return a[0]+'\n'}
const fn=(name)=>range(4,'function '+name+'(','\n}')+'\n}\n'
function from(v,a,b){const i=v.indexOf(a),j=v.indexOf(b,i+1);assert(i>=0&&j>i,a);return v.slice(i,j)}
const prepare=raw=>{
  const live=structuredClone(raw), order=live.prompt_order.find(o=>o.character_id===100001).order
  for(const r of live.prompts) r.enabled=!!order.find(x=>x.identifier===r.identifier)?.enabled;
  return live
}
let preset=prepare(p)
const find=(id,obj=preset)=>obj.prompts.find(x=>x.identifier===id),tc=()=>preset.extensions.transam_console
const key='transam_history_window',receipt='ta_big_summary_v1'
let chat=[],writes=0
const assistant=(i,mes)=>({name:'甲',is_user:false,is_system:false,extra:{},mes:mes??'<ta_zh>正文'+i+'</ta_zh><ta_record>摘要'+i+'</ta_record>'})
const fill=n=>chat=Array.from({length:n},(_,i)=>assistant(i))
const rows=()=>chat.map(({name,is_user,is_system,mes,extra},i)=>({message:mes,role:is_user?'user':'assistant',is_hidden:is_system,message_id:i,extra,name}))
const view={},elements={},env={
  key,stopped:false,busy:false,pending:false,window:{},safeParentDoc:()=>({defaultView:view}),context:()=>({chat,getCurrentChatId:()=>1}),getChatMessages:rows,
  getPreset:()=>preset, ensureChatMountObserver(){},preview:{sync(){}},mvuDisplay:{sync(){}},
  setChatMessages:async batch=>{writes++;for(const r of batch)chat[r.message_id].mes=r.message;},
  console,quickApi:{get:()=>preset,name:()=>'test',update:async fn=>{preset=fn(preset)}},resolveThFn:()=>rows,bigSummaryKey:receipt,
  resolveActiveTier:()=>tc().activeTier,bigSummaryBusy:false,bigSummaryContext:()=>({}),host:view,syncTaBridgeState(){},
  haroCard:{querySelector:k=>elements[k]??={style:{}}},fabPod:{querySelector:()=>null},refreshHistoryRow(){},
  quickDisposed:false,resolveEffectiveMvuMode:()=>'',setTimeout:()=>1,clearTimeout(){},
}
vm.createContext(env,{codeGeneration:{strings:false,wasm:false}})
const run=source=>vm.runInContext(source,env,{timeout:2000})
const hist=from(scripts[0],'function readHistoryFloors(','  const clearBbsRecheckTimers')
const hist2=hist.slice(0,hist.indexOf('  };',hist.indexOf("console.warn('TRANS-AM history window:"))+4)
// P31+ reads the active owner from an earlier console helper. P27 lacks it.
if (scripts[4].includes('function haroOwnsFollowups(')) run(fn('haroOwnsFollowups'))
const core=run(hist2+'\n'+range(4,'function bigSummaryOriginal(','function bigSummaryEntries(')+range(4,'function isStoryRow(','function orphanedSummaryFloors(')+fn('applyHaroGateSettings')+fn('isHaroLegacyFactory')+fn('getFactoryPackContent')+range(4,'function readTaTierColor(','function historyUiOpen(')+from(scripts[4],'function readTaBridgeSnapshot()','function syncTaBridgeState(')+one(4,'const haroAutoKey =')+from(scripts[4],'async function setHaroPresetRuleEnabled(','haroCard.querySelector(\'[data-ta-haro-toggle-rule]\').onclick')+from(scripts[4],'const onHaroStatusEvent =','const onTaHistoryFoldChange =')+one(4,'const NON_STORY_TAG_FILTER_REGEX =')+'\n;({sync, compactPromptMessages,bigSummaryText, bigSummaryAllEligible, readTaBridgeSnapshot,getFactoryPackContent,applyHaroGateSettings,isHaroLegacyFactory, readHistoryFloors, historyUiText, setHaroPresetRuleEnabled, refreshHaroBridgeCard,onHaroStatusEvent,NON_STORY_TAG_FILTER_REGEX})')
const prompt=(rr=rows(),type='normal')=>{const data={type,messages:rr.filter(r=>!r.is_hidden).map(r=>({role:r.role,content:r.message}))};core.compactPromptMessages(data);return data.messages}
const snap=()=>core.readTaBridgeSnapshot()
const label=()=>core.historyUiText(snap(),snap().modules.historyWindow,snap().historyFloors)
const setN=n=>{const r=find('ta-use-guide');r.content=r.content.replace(/^全文保留楼数 = \d+/m,'全文保留楼数 = '+n)}
const status=()=>({chat:chat[0].mes.slice(0,50),backup:!!chat[0].extra[key],haro:rowData(chat[0]).text.includes('正文0'),detected:missingFoldedOriginal(chat[0]),archive:core.bigSummaryText(rows()[0]),writeCount:writes})
log('初始状态',snap())
// A malformed turn record containing an aside must not leak it into
// decisions when Haro is absent. Keep the original intact for matching.
for(const folded of [false,true]){
 preset=prepare(p);tc().foldHistoryFloors=folded;fill(10)
 chat[0].mes='<ta_zh>留下车票。</ta_zh><ta_record>车票在桌上。<ta_inner owner="甲">私密暗号<tw_mind>不公开</tw_mind>暗号尾</ta_inner>门已关。（自纠：删掉）</ta_record>'
 await core.sync()
 const before=JSON.stringify(chat)
 const checkRecap=sent=>{
  const visible=sent.map(m=>m.content).join('\n')
  assert.match(visible,/车票在桌上。门已关。/)
  assert.doesNotMatch(visible,/私密暗号|不公开|暗号尾|自纠/)
 }
 checkRecap(prompt())
 if(!folded)checkRecap(prompt(rows().slice(2)))
 assert.equal(JSON.stringify(chat),before)
 assert.ok(rowData(chat[0]).text.includes('私密暗号'))
}
preset=prepare(p)
fill(10);await core.sync();log('A1 正常折叠',status());assert(status().haro)
view.__haroMemory__={v:1,enabled:true,historyWindowOwner:'haro'}
log('A2 交还哈啰本轮同步前',{label:label().status,first:prompt()[0]});await core.sync();log('A3 1.5秒同步后',status())
delete view.__haroMemory__;await core.sync()
chat[0].mes=chat[0].mes.replace('摘要0','修正过的摘要0')
assert.ok(status().haro);assert.equal(status().archive,'正文0')
await core.sync();log('A4 编辑折叠摘要后',status())
tc().foldHistoryFloors=false;await core.sync();log('A5 改成后台生成后',status())
assert.equal(chat[0].mes,assistant(0).mes)
chat=JSON.parse(JSON.stringify(chat));assert.match(prompt()[0].content,/修正过的摘要0/)
tc().foldHistoryFloors=true;await core.sync();assert.match(chat[0].mes,/修正过的摘要0/);assert.equal(rowData(chat[0]).text,assistant(0).mes)
log('A5b 读档再折叠',status())
preset=prepare(p);fill(10);await core.sync()
chat[0].mes+='\n';await core.sync();log('A6 只改末尾换行',status())
tc().foldHistoryFloors=false;await core.sync();log('A7 换行后关闭折叠',status())
preset=prepare(p);fill(10);await core.sync();chat[0].extra={};await core.sync();log('A8 迁移聊天只保留消息正文、移除扩展字段',status())
tc().foldHistoryFloors=false;await core.sync();log('A9 停止折叠',status())
preset=prepare(p);fill(10);chat[0].is_user=true;chat[0].mes='原始玩家决定';chat[1].is_system=true;chat[1].mes='<ta_zh>已隐藏分支</ta_zh><ta_record>隐藏分支<ta_user_record>已隐藏分支的秘密</ta_user_record></ta_record>';await core.sync()
log('B1 隐藏紧跟用户的AI消息',{first:status(),request:prompt()[0]})
preset=prepare(p);fill(10);for(const n of [6,7,8,9])chat[n].is_system=true;await core.sync()
log('B2 最后四楼隐藏',{ui:label().status,visible:rows().filter(r=>!r.is_hidden).length,actualFull:prompt().filter(r=>r.content.includes('正文')).length,summaryTargets:core.bigSummaryAllEligible(chat).map(r=>r.message_id)})
preset=prepare(p);fill(10);const content='他说（别抢话，钥匙在门口）然后离开'
const story='<ta_zh>'+content+'</ta_zh>', graph='<ta_graph_delta>{"secret":"私密内容"}</ta_graph_delta><graph_op>{"type":"TELL"}</graph_op>'
for(const mes of [story+graph,'<ta_source>Only original, no translation</ta_source>', '<think>思考未闭'+story, '<ta_plan>计划未闭'+story,'<ta_zh>正文</ta_zh><ta_time>第1天</ta_time>',story+'<ta_record>存档未闭'+graph]){
 log('C1 实际大总结清洗',{raw:mes,summary:core.bigSummaryText({message:mes})})
}
const copyRe=new RegExp(core.NON_STORY_TAG_FILTER_REGEX,'gi')
log('C2 复制标签过滤正则', (story+'<ta_record>档案</ta_record>'+graph).replace(copyRe,''))
const store=new Map()
view.localStorage={getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)}
const card=()=>{core.refreshHaroBridgeCard();return {actual:snap().modules.haroMemory,ui:elements['[data-ta-haro-meta]'].textContent,button:elements['[data-ta-haro-toggle-rule]'].textContent,override:[...store.values()]}}
const connect=async (enabled=true,inlineBuildEnabled=true)=>{view.__haroMemory__={v:1,enabled,inlineBuildEnabled,emitsEnabledChange:true};core.onHaroStatusEvent();await Promise.resolve();return card()}
preset=prepare(p);log('D1 默认联动',await connect());log('D2 自动切后台',await connect(true,false));await core.setHaroPresetRuleEnabled(true,true)
log('D3 用户明确开启后暂停哈啰',await connect(false,false));delete view.__haroMemory__;core.onHaroStatusEvent();log('D4 插件已卸载',card())
preset=prepare(p);log('D5 同浏览器重新导入另一份预设',await connect())
const regex=(text,mode,depth=0)=>{for(const r of p.extensions.regex_scripts){
  if(!r.placement.includes(2)||r.disabled||!r[mode]||r.minDepth!=null&&depth<r.minDepth||r.maxDepth!=null&&depth>r.maxDepth)continue
  const raw=r.findRegex,k=raw.lastIndexOf('/'); text=text.replace(new RegExp(raw.slice(1,k),raw.slice(k+1)),r.replaceString)
}return text}
for(const s of [story+graph,'<think>遗留思考'+story,'<think>遗留思考'+story+'</think>',story+'<ta_npc_inner>隐私</ta_npc_inner>']){
 const display=regex(s,'markdownOnly');log('D6 只跑三红正则',{source:s,displayBody:display.includes(content),graphShown:display.includes('私密内容'),promptDepth0:regex(s,'promptOnly'),promptDepth3:regex(s,'promptOnly',3)})
}
delete view.__haroMemory__
Object.assign(env,{getMainPromptOrder:p=>p.prompt_order.find(o=>o.character_id===100001),quickPrompt:(p,id)=>find(id,p),shouldEnablePilotForGear:()=>true,hasChoicesCustomBlock:()=>false,resolveChoicesForTier:()=>null,parseChoicesCustomBlock:()=>null,isDefaultChoicesConfig:()=>true,extractChoiceWordLimit:()=>'',writeChoiceWordLimit:t=>t,stripChoicesCustomBlock:t=>t,applyChoicesCustomBlock:t=>t,normalizeChoicesConfig:x=>x})
const setDraw=!nativeDice && run(fn('setHaroDrawMode')+'\n;setHaroDrawMode')
if (hasHE) {
  run(range(4,'const TA_NATIVE_MARKER_SET =','const inferActiveTierFromPrompts =') +
    fn('normalizeRestateShare') + fn('extractRestateShare') + fn('writeRestateShare') +
    one(4,'const defaultBreakArmorGearForTier =') + fn('taStitchInsertExternalPrompts'));
}
if (scripts[4].includes("function syncCustomXpPromptForTier(")) {
  run(["sanitizeCustomXpText","normalizeCustomXpItems","readCustomXpActiveIds","compileCustomXpPromptContent","syncCustomXpPromptForTier"].map(fn).join(""));
}
const migrate=run(['isArchive4APreset','taPid','taStitchDeepClone','taStitchFindPrompt','applyFullUserStateSnapshot'].map(fn).join('')+'\n;applyFullUserStateSnapshot')
const getSnapshot=run(range(4,'const OFFICIAL_TA_REGEX_PAIRS =','function scanInstalledPresets(')+range(4,'const TA_STITCH_SECRET_KEY_RX =','function taStitchDeepClone(')+fn('taStitchIsOfficialPromptRow')+fn('extractFullUserStateSnapshot')+'\n;extractFullUserStateSnapshot')
const switchTier=run(fn('extractTargetHan')+fn('writeTargetHan')+'\n;((preset,nextTier)=>{const pendingIntents=[];'+from(scripts[4].slice(scripts[4].indexOf('async function switchTierImmediately(')), '      preset.extensions ??= {};','    }, presetName);')+'})')
preset=prepare(p)
const oldSettings={presetVersion:'1.5.0.4',epistemicGateByTier:{'4H':false,'4N':false,'4C':false,'4A':true}}
const snapshot={activeTier:'4A',presetVersion:oldSettings.presetVersion,consolePrefs:{epistemicGateByTier:oldSettings.epistemicGateByTier,foldHistoryFloors:false,cacheFirst:false},historyFloors:8,showFlags:{'show-record':false},promptOrderEnabled:{'ta-haro-memory':true,'ta-history-window':true}}
migrate(preset,snapshot,{applyBrowserStorage:false})
log('E1 旧4A偏好导入', {tier:snap().activeTier,history:label(),haro:snap().modules.haroMemory,gate:snap().modules.epistemicGate})
const tcHistory='ta-history-window',tcCharacter='ta-character-continuity'
for(const tier of allTiers){
 switchTier(preset,tier)
 log('E2 切档',{tier:snap().activeTier,n:snap().historyFloors,history:snap().historyFold,gate:snap().modules.epistemicGate,historyChars:find(tcHistory).content.length,continuityChars:find(tcCharacter).content.length,hasKnowledge:find(tcCharacter).content.includes('[HARO CHARACTER KNOWLEDGE]')})
}
preset=prepare(p)
const override='【用户私改】'+find(tcHistory).content
migrate(preset,{...snapshot,activeTier:'4H',consolePrefs:{customPromptsByTier:{'4H':{[tcHistory]:override}}}},{applyBrowserStorage:false})
log('E3 仅快照含分档自定义，未选冲突覆盖',{live:find(tcHistory).content.includes('用户私改'),saved:tc().customPromptsByTier['4H'][tcHistory]===override})
switchTier(preset,'4N');switchTier(preset,'4H')
log('E4 切走再回来',{live:find(tcHistory).content.includes('用户私改'),saved:tc().customPromptsByTier['4H'][tcHistory]===override})
if (nativeDice) {
 const tool='ta-decision-tool',pool='ta-reaction-dice-pool';
 assert.ok(scripts[2].includes('retireRegisteredDecisionTool') && !scripts[2].includes('haro private draw'));
 assert.ok(scripts[4].includes('P35-haro-dice-migration'));
 assert.ok(scripts[5].includes('maybeRunDiceSubApiBeforePrepare') && !scripts[5].includes('haro private decision transport'));
 preset=prepare(p);
 if (hasHE) {
  find('ta-haro-memory').enabled=true;
  env.getMainPromptOrder(preset).order.find(row=>row.identifier==='ta-haro-memory').enabled=true;
 }
 for(const tier of allTiers){
  switchTier(preset,tier);
  assert.equal(tc().activeTier,tier);
  if (hasHE) assert.equal(find('ta-haro-memory').enabled,true,'切换档位不应关闭哈啰托管条目：'+tier);
  if (tier !== 'HE') assert.ok(find(pool).enabled && !find(tool).enabled);
  else assert.ok(!find(tool).enabled);
  assert.match(find(pool).content,/<ta_dice_settled>/);
  assert.equal(find(pool).content.split('{{roll 1d100}}').length-1,4);
  assert.match(find(tcHistory).content,/With Haro|哈啰联动/);
  assert.match(find(tcCharacter).content,/HARO CHARACTER KNOWLEDGE/);
  assert.equal(find('ta-output-contract').content.split('HARO SLOT 8:').length,2);
  assert.ok(find('ta-output-integrity').content.includes('HARO CONTINUE:'),tier+' 缺少 HARO CONTINUE');
 }
 const chosen=getSnapshot(preset,{includeBrowserStorage:false});
 for(const legacy of [true,false]){
  const saved=structuredClone(chosen);
  saved.promptOrderEnabled[tool]=legacy;
  saved.promptOrderEnabled[pool]=false;
  saved.promptOrderEnabled['ta-haro-memory']=true;
  preset=prepare(p);
  migrate(preset,saved,{applyBrowserStorage:false});
  assert.equal(find(tool).enabled,false);
  assert.equal(find(pool).enabled,legacy);
  assert.equal(find('ta-haro-memory').enabled,false);
  assert.equal(env.getMainPromptOrder(preset).order.find(row=>row.identifier===pool).enabled,legacy);
 }
 log('F2 原生盲抽和旧开关迁移',{tierSwitches:4,legacyTool:false});
 if (hasHE && scripts[4].includes('P36-haro-tier-gate')) {
  const gate='ta-4a-epistemic-gate';
  const toggle=run(fn('applyQuickToggle')+'\n;applyQuickToggle');
  const managed=run('isManagedTogglePromptId');
  assert.equal(managed(gate),false);
  for (const [off,on] of [['4H','HE'],['HE','4H'],['4N','4C'],['4C','4N']]) {
   preset=prepare(p);
   await connect(true,true);
   switchTier(preset,off);
   const entry=id=>env.getMainPromptOrder(preset).order.find(row=>row.identifier===id);
   toggle(preset,{on:gate},false);
   tc().epistemicGateByTier[off]=false;
   entry(gate).enabled=false;
   // Simulate a saved pre-P36 map whose toggle disagrees with the tier preference.
   tc().enabledByTier ??= {};
   tc().enabledByTier[on]={...tc().enabledByTier[on],[gate]:false};
   for(const tier of [off,on,off,on,off]){
    switchTier(preset,tier);
    assert.equal(tc().epistemicGateByTier[off],false);
    assert.equal(tc().epistemicGateByTier[on],true);
    assert.equal(snap().modules.epistemicGate,tier===on);
    assert.equal(entry(gate).enabled,tier===on);
    assert.equal(find(gate).enabled,tier===on);
    assert.equal(snap().modules.haroMemory,true);
   }
  }
  log('F3 四档防全知与哈啰独立切换',{checks:20});
  delete view.__haroMemory__;
 }
} else {
const ext={},settings={function_calling:true,chat_completion_source:'custom'},contextDraw={getCurrentChatId:()=>1,characterId:1,chatCompletionSettings:settings,chat:[{is_user:true,mes:'继续'}]}
const rawCalls=[],base=(url,init)=>{rawCalls.push(JSON.parse(init.body));return {}}
env.window=view;view.fetch=base; view.SillyTavern={getContext:()=>contextDraw}
Object.assign(env,{ext,runtime:{installed:false,externalYielded:true,disposed:false},currentDrawExternal:()=>ext})
const drawGuard=scripts[2].includes('/* P33-safe-draw */')?range(2,'function watchStoryBranch(', '  const runSingle = args =>'):''
const makeDraw=run('(()=>{'+range(2,'  const name =','  const optionSchema')+range(2,'  const shouldRegister =','  const callName =')+drawGuard+'\nactive={};const parameters={},action=async()=>"success";'+range(2,'  const bridge = (function privateDecision','  host.__taPrivateDecision = bridge;')+'return bridge})')
const transport=run('('+from(scripts[5],'function externalDecision({host, external, story, run, read})','})({')+'})')
const drawStatus=run('({'+range(5,'privateDrawStatus: () =>','isPrivateDrawActive: () =>')+'})')
view.__taCoreKernel__=drawStatus
const tag=run("(()=>{const chipSpecs=["+one(4,"key: 'decisionTool', sub:")+"];"+range(4,"  function decisionHint(","  for (const spec of chipSpecs)")+"return chipSpecs[0].sub;})")
const tool='ta-decision-tool',pool='ta-reaction-dice-pool'
async function testDraw(mode,drift=false){
 rawCalls.length=0
 view.__taPrivateDecision=makeDraw()
 const api=transport({host:view,external:()=>ext,story:()=>true,run:async(draw,signal,send)=>{await send(draw.first);await send(await draw.follow([{id:'one',args:{}}]))}})
 const blind=find(tool).enabled,rule=find(blind?tool:pool)
 const data={type:mode,messages:[{role:rule.role,content:rule.content},{role:'user',content:'继续'}]}
 env.externalDraw=api;const status=tag(),allowed=view.__taPrivateDecision.canStart()
 api.arm(data)
 const armed=view.fetch!==base
 await view.fetch('/api/backends/chat-completions/generate',{method:'POST',body:JSON.stringify(data,null,drift?2:0)})
 const restored=view.fetch===base
 api.cancel()
 if(!blind){
   assert.equal(allowed,false);assert.equal(armed,false)
   assert.deepEqual(rawCalls,[data],'单次模式不增加抽签工具或后续请求')
   return
 }
 assert.equal(allowed,settings.function_calling && settings.chat_completion_source==='custom')
 if (!drift && allowed && ['normal','swipe','regenerate'].includes(mode)) {
   assert.equal(rawCalls.length,2);assert.equal(rawCalls[0].tools[0].function.name,'transam_decide')
   assert.equal(restored,true);assert.match(status,/协同抽签可用/);
   view.__taPrivateDecision.turnStatus='本轮已调用'; assert.equal(tag(),'本轮已调用')
 } else {assert.equal(rawCalls.length,1);assert.equal(rawCalls[0].tools,undefined)}
 if (!settings.function_calling)assert.match(status,/调用已关闭/)
 if (settings.chat_completion_source==='unknown')assert.match(status,/渠道不支持/)
 assert.equal(contextDraw.chat.length,1)
 log('F 外置协同模拟',{mode,drift,settings,allowed,status,armed,restored,requests:rawCalls.length,firstTool:rawCalls[0].tools?.[0]?.function.name,chatRows:contextDraw.chat.length})
}
preset=prepare(p)
assert.equal(tc().activeTier,'4H')
for(const tier of ['4H','4N','4C','4H']){
 switchTier(preset,tier)
 assert.equal(tc().activeTier,tier)
 assert.ok(find(pool).enabled && !find(tool).enabled)
 assert.match(find(pool).content,/HARO CHARACTER KNOWLEDGE/)
 assert.equal(find(pool).content.split('{{roll 1d100}}').length-1,4)
 for(const mode of ['normal','swipe','regenerate'])await testDraw(mode)
}
setDraw(preset,true)
assert.ok(find(tool).enabled && !find(pool).enabled)
for(const mode of ['normal','swipe','regenerate','continue','quiet'])await testDraw(mode)
await testDraw('normal',true)
settings.function_calling=false
await testDraw('normal')
settings.function_calling=true
settings.chat_completion_source='unknown'
await testDraw('normal')
settings.chat_completion_source='custom'
const chosen=getSnapshot(preset,{includeBrowserStorage:false})
assert.ok(chosen.consolePrefs.haroDrawVersion && chosen.promptOrderEnabled[tool] && !chosen.promptOrderEnabled[pool])
for(const legacy of [false,true]){
 const saved=structuredClone(chosen)
 if(legacy)delete saved.consolePrefs.haroDrawVersion
 preset=prepare(p)
 migrate(preset,saved,{applyBrowserStorage:false})
 assert.equal(find(tool).enabled,!legacy)
 assert.equal(find(pool).enabled,legacy)
 assert.equal(env.getMainPromptOrder(preset).order.find(row=>row.identifier===tool).enabled,!legacy)
 if(!legacy)setDraw(preset,false)
 assert.ok(!find(tool).enabled && find(pool).enabled)
 await testDraw('normal')
}
const off=structuredClone(chosen)
delete off.consolePrefs.haroDrawVersion
off.promptOrderEnabled[tool]=off.promptOrderEnabled[pool]=false
preset=prepare(p);migrate(preset,off,{applyBrowserStorage:false})
assert.ok(!find(pool).enabled && !find(tool).enabled,'旧设置已明确停用骰池和工具时保留选择')
log('F2 单次抽签与旧设置迁移',{tierSwitches:3,requestsPerTurn:1,explicitBlindPreserved:true})
}
preset=prepare(p);find(tcHistory).content=override;setN(8)
switchTier(preset,'4N');switchTier(preset,'4H')
const s=getSnapshot(preset,{includeBrowserStorage:false})
log('G1 自定义4H历史提示，切4N再回4H，导出配置缝合包',{live:find(tcHistory).content.includes('用户私改'),pkg:s.consolePrefs.customPromptsByTier['4H'][tcHistory]===override,floors:s.historyFloors})
preset=prepare(p);migrate(preset,JSON.parse(JSON.stringify(s)),{applyBrowserStorage:true})
const summaryG=()=>({live:find(tcHistory).content.includes('用户私改'),saved:tc().customPromptsByTier['4H'][tcHistory]===override,n:core.readHistoryFloors(preset)})
log('G2 用控制台配置缝合包导入同版新预设',summaryG())
switchTier(preset,'4N');switchTier(preset,'4H')
log('G3 再切档回来',summaryG())
for(const mode of ['normal','swipe','regenerate']){
 preset=prepare(p);fill(10);await core.sync()
 const body=prompt(mode==='normal'?rows():rows().slice(0,-1),mode)
 log('H 步进边界',{mode,cutoff:run('computeHistoryCutoff(getPreset(),'+body.length+')'),full:body.filter(m=>m.content.includes('正文')).length,compacted:body.filter(m=>m.content.includes('【历史摘要】')).length,marked:body.filter(m=>m.__taHistoryCompacted).length})
}

const seen=id=>{assert.ok(observed.has(id),id);return observed.get(id);};
assert.equal(seen('A3').chat,assistant(0).mes);
assert.ok(seen('A4').backup && seen('A4').haro && seen('A4').archive==='正文0');
assert.ok(!seen('A5').backup && seen('A5').haro && seen('A5').archive==='正文0');
assert.ok(seen('A6').haro && seen('A7').chat.includes('正文0'));
assert.ok(seen('A8').detected && !seen('A8').backup);
assert.equal(seen('B1').request.content,'原始玩家决定');
assert.equal(seen('B1').first.chat,'原始玩家决定');
assert.match(seen('B2').ui,/含隐藏楼/);
for (const id of ['D3','D4'])assert.ok(!seen(id).actual && /关闭/.test(seen(id).ui));
assert.ok(seen('D1').actual && !seen('D2').actual && seen('D5').actual);
assert.equal(seen('E1').tier,'4C');assert.ok(seen('E1').gate);assert.equal(seen('E1').haro,false);
assert.ok(seen('G1').live && seen('G1').pkg);
for(const id of ['E3','E4','G2','G3'])assert.ok(seen(id).live && seen(id).saved);
assert.equal(seen('G3').n,8);
assert.equal(seen('H/normal').cutoff,5);
for (const mode of ['swipe','regenerate']) {
 const r=seen('H/'+mode);
 assert.deepEqual([r.cutoff,r.full,r.compacted,r.marked],[0,9,0,0]);
}

// The source remains authoritative across reloads, late edits and mode changes.
preset=prepare(p);fill(10)
const two=story+'<ta_record>登船。<ta_user_record>玩家出示车票。</ta_user_record></ta_record>'+graph+
  '<ta_zh>继续航行。<ta_inner>别泄漏</ta_inner></ta_zh><ta_record>下船。</ta_record>'+graph
chat[0]=assistant(0,two);chat[0].swipe_id=1;chat[0].swipe_info=[{extra:{unrelated:1}},{extra:{}}]
await core.sync()
assert.match(chat[0].mes,/登船。[\s\S]*下船。/);assert.doesNotMatch(chat[0].mes,/玩家出示|私密内容/)
assert.match(prompt()[0].content,/登船。[\s\S]*下船。/)
const turn=prompt(rows().slice(0,-1),'swipe')[0]
assert.match(turn.content,/红钥匙|钥匙在门口/);assert.match(turn.content,/继续航行/)
assert.doesNotMatch(turn.content,/登船|下船|别泄漏|私密内容|graph_op|ta_graph_delta/)
assert.equal(rowData(chat[0]).text,two)
const wrong={...chat[0],swipe_id:0}
assert.equal(rowData(wrong).text,wrong.mes);assert.ok(missingFoldedOriginal(wrong))
chat[0].mes='<ta_record>【历史摘要】修订行程</ta_record>'
await core.sync()
assert.equal(rowData(chat[0]).text,two);assert.match(prompt()[0].content,/修订行程/)
assert.deepEqual(chat[0].swipe_info[0],{extra:{unrelated:1}})
tc().foldHistoryFloors=false;await core.sync()
assert.equal(chat[0].mes,two);assert.match(prompt()[0].content,/修订行程/)
chat[0].mes='我现在改的是正文';await core.sync();assert.equal(rowData(chat[0]).text,chat[0].mes)
tc().foldHistoryFloors=true;await core.sync();assert.equal(chat[0].mes,'我现在改的是正文')
log('I 双段续写与同楼编辑',{segments:2,revision:true,staleSwipeRejected:true,originalEditWins:true})

// A reply may become hidden after it was used to create a player recap.
preset=prepare(p);fill(10);chat[0].is_user=true;chat[0].mes='真实玩家输入';chat[1].mes=two
await core.sync();assert.match(chat[0].mes,/玩家出示/)
chat[1].is_system=true
assert.equal(prompt()[0].content,'真实玩家输入')
await core.sync();assert.equal(chat[0].mes,'真实玩家输入')
chat[1].is_system=false;await core.sync();assert.match(chat[0].mes,/玩家出示/)
chat[0].mes='修订玩家输入';await core.sync();assert.equal(chat[0].mes,'修订玩家输入')
assert.equal(prompt()[0].content,'修订玩家输入')
log('J 先折叠再隐藏与玩家输入变化',{oldPairRejected:true})

// A player edits a recent turn before the first fold. The stale account can
// also be nested in the assistant's record or retained through a continuation.
for (const mode of ['visible','hidden','no-prior','background']) {
  preset=prepare(p);fill(5)
  if (mode==='background') tc().foldHistoryFloors=false
  chat[3]={...assistant(3,'我说白桦七号。'),is_user:true,name:'玩家'}
  chat[4]=assistant(4,'<ta_zh>沈星点头。</ta_zh><ta_record>她收到纸条。<ta_user_record>我说白桦七号。</ta_user_record></ta_record><ta_graph_delta>{"old":"白桦七号"}</ta_graph_delta>')
  if (mode!=='no-prior') await core.sync()
  chat[3].mes='我说留意钟声。';await core.sync({floor:3})
  if (mode==='hidden')chat[4].is_system=true
  const check=()=>{
    const sent=JSON.stringify(prompt())
    assert.doesNotMatch(sent,/白桦七号/,mode)
    assert.match(sent,/留意钟声/,mode)
    if (mode!=='hidden') assert.match(sent,/沈星点头/,mode)
  }
  check()
  chat[4].mes+='<ta_zh>她走向码头。</ta_zh><ta_record>走向码头。</ta_record>'
  chat=JSON.parse(JSON.stringify(chat));for(let i=5;i<10;i++)chat.push(assistant(i))
  await core.sync();check()
  assert.equal(chat[3].mes,'我说留意钟声。')
  if(mode!=='hidden')assert.match(JSON.stringify(prompt()),/她走向码头/)
  log('K 玩家楼在首次折叠前改词',{mode,staleSummaryExcluded:true,newLinePreserved:true})
}
