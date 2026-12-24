import { runtimeSource } from '../runtime_source.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

// Invoke the installed plugin's own event handlers, with empty, disposable
// storage. No line-number dependencies on its internal test fixtures.
const root = process.env.HARO_DIR;
const modules = Object.assign({}, ...(await Promise.all([
    'long_term_graph_rag','task_scheduler','turn_identity','graph_ingest','recall_pipeline','judge_tasks','twintail_compat','prompt_registry','sentence_anchor','backfill_evidence','backfill','memory_logs','story_context','analysis_snapshot','ghost_hide',
    'backend_sync','provider_api','lore_profile_sync','chapter_consolidation','recall_judge','transam_history_ui'
].map(name=>import(pathToFileURL(root+'/'+name+'.js'))))));
const index = runtimeSource(root).replace(/^import[\s\S]*?;\r?\n/gm,'')
    .replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const handlers = new Map(), prompts = new Map(), owner = {};
const cfg = { enabled:true,speakerMode:'manual',activeSpeaker:'沈星',autoSeedProfileFromLore:false,
    maskAbsentHistory:true,transamWindowOwner:'auto',transamArchivePolicy:'strict',isolationMode:'strict',
    recentWindowSize:16,topK:8,summaryApi:{mode:'tavern'},realtimeBuildMode:'hybrid' };
const graph = new modules.LongTermEpistemicGraph({async embedText(){return null}});
let started,stops=0;
const context = {chatId:'empty',chat:[],chatMetadata:{},name2:'陆离',characters:[{name:'陆离'}],
    async saveChat(){},async saveMetadata(){},stopGeneration(){stops++;}};
const sandbox = {
    ...modules, URL,Map,Set,Array,Promise,Object,AbortController,console:{log(){},debug(){},info(){},warn:console.warn,error:console.error},
    extension_settings:{'st-epistemic-graph-rag':cfg},getContext:()=>context,
    GraphStorage:class{async saveGraph(){}async loadGraph(){return null}}, EmbeddingService:class{},
    LongTermEpistemicGraph:class{constructor(){return graph}},
    eventSource:{on:(name,fn)=>handlers.set(name,fn),makeLast(){}},
    event_types:{CHAT_CHANGED:'chat_changed',MESSAGE_RECEIVED:'message_received',MESSAGE_EDITED:'message_edited',
        CHAT_COMPLETION_SETTINGS_READY:'chat_completion_settings_ready'},
    extension_prompt_types:{IN_CHAT:1},setExtensionPrompt:(key,value)=>prompts.set(key,value),
    jQuery(arg){if(typeof arg==='function')started=Promise.resolve().then(arg);
        return{length:0,on(){return this},val(){return this},text(){return this},prop(){return false}}},
    document:{getElementById:()=>null,querySelector:()=>null,[Symbol.for('transam.history.window')]:owner},
    getRequestHeaders:()=>({}),saveSettingsDebounced(){},setTimeout:()=>0,mountMemoryWand:()=>true,
    importGraphJsonImpl(){},exportGraphJsonImpl(){},refreshMemoryPanel(){},openMemoryCenter(){},
    __taBridge__:{v:1,presetVersion:'1.5.0.9',activeTier:'4H',historyFloors:5,modules:{timeline:true,
        historyWindow:true,epistemicGate:true,haroMemory:true,pendingLedger:true},capabilities:{floorAnnotation:true}},
    __taCoreKernel__:{installed:true}
};
sandbox.globalThis=sandbox;
vm.runInNewContext(index,sandbox,{filename:'index.js'});
await started;
const player=mes=>({name:'玩家',is_user:true,mes,extra:{}});
const assistant=mes=>({name:'沈星',is_user:false,mes,extra:{}});
async function fresh(chatId){
    Object.assign(context,{chatId,chat:[],chatMetadata:{}});
    await handlers.get('chat_changed')();
}
async function send(i,row,event='message_received'){
    context.chat[i]=row;
    await handlers.get(event)(i);
}
const presetInput=JSON.parse(fs.readFileSync(process.env.TRANSAM_FILE,'utf8').replace(/^\uFEFF/,''));
const preset={...presetInput,prompts:presetInput.prompts.map(o=>({...o,id:o.identifier,enabled:o.identifier==='ta-history-window'||o.enabled}))};
const script=preset.extensions.tavern_helper.scripts[0].content;
const prepare = script.slice(script.indexOf('function readHistoryFloors('),script.indexOf('  const hasImageOrChatu8Payload'));
function clean(text,depth) {
 for(const rule of preset.extensions.regex_scripts) {
  if(!rule.promptOnly||rule.disabled||!rule.placement.includes(2)||rule.minDepth!=null&&depth<rule.minDepth||rule.maxDepth!=null&&depth>rule.maxDepth)continue;
  const r=rule.findRegex; text=text.replace(new RegExp(r.slice(1,r.lastIndexOf('/')),r.slice(r.lastIndexOf('/')+1)),rule.replaceString);
 }
 return text;
}
const vmContext={stopped:false,foldFloorsOn:true,key:'transam_history_window',window:{},context:()=>({...context,getCurrentChatId:()=>context.chatId}),getPreset:()=>preset,safeParentDoc:()=>({defaultView:sandbox})};
owner.recentWindowStart=vm.runInNewContext(prepare+'\n n=>computeHistoryCutoff(getPreset(),n);',vmContext);
console.log('actualWindow',owner.recentWindowStart(12), 'names',preset.names_behavior);
function ta(data) {
  const rows=context.chat.map((row,message_id)=>({message_id,role:row.is_user?'user':'assistant',message:row.mes,name:row.name,is_hidden:!!row.is_system}));
  const ts={data, stopped:false,foldFloorsOn:true,key:'transam_history_window',window:{},context:()=>({...context,getCurrentChatId:()=>context.chatId}),getPreset:()=>preset,safeParentDoc:()=>({defaultView:sandbox}),getChatMessages:()=>rows,formatAsTavernRegexedString:(s,r,d,o)=>r==='ai_output'?clean(s,o.depth):s};
  vm.runInNewContext(prepare+'\ncompactPromptMessages(data);',ts);
}
const [A,B,C]=['沈星','陆离','乔雨'];
const rule=id=>preset.prompts.find(x=>x.id===id)?.content;
const ready=handlers.get('chat_completion_settings_ready');
const write=(n,o)=>fs.writeFileSync(n+'.json',JSON.stringify(o,null,2));
const sourceText=(n)=>'时间指针第'+n+'格。';
const story=(text,present,grants=[],inner='心声蓝鲸996',summary='摘要雪花227',tail='')=>{
 const facts=grants.map(([name,content],i)=>({id:'f'+i,content,isSecret:true}));
 const payload={present,facts,grants:grants.map(([npcId],i)=>({npcId,factId:'f'+i,sourceType:'ACTOR'}))};
 return assistant('<ta_zh>'+text+'</ta_zh><ta_npc_inner>'+inner+'</ta_npc_inner><ta_record>'+summary+'</ta_record><ta_graph_delta>'+JSON.stringify(payload)+'</ta_graph_delta>'+tail);
};
const save=async row=>{if(row.is_user)context.chat.push(row);else await send(context.chat.length,row)};
const seed=async (n='K')=>{
 await fresh(n);
 for(const name of [A,B,C])graph.registerNpc(name);
 await save(story('暗格刻着碧玉442。',[A],[[A,'暗格密码青龙281。']],'沈星：银刀709。','古井私密索引517。'));
 for(let i=1;i<=8;i++) await save(i%2?player(sourceText(i)):story(sourceText(i),[B,C],[], '梦见油灯'+i, '老记录'+i));
 await save(player('食客只对沈星低语，暗格藏着铜钱。'));
 await save(story('沈星将紫檀盒换到左手。',[A],[[A,'暗格真相赤鸢803。']],'沈星：心声朱砂159。','古井私密索引291。'));
 await save(player('陆离刚进来，问他刚才干什么。'));
};
function pack(rows,type='normal',opts={}) {
 const items=rows.map(x=>({role:x.is_user?'user':'assistant',content:x.mes}));
 const perspective=prompts.get('epistemic_graph_perspective')||'';
 const recall=prompts.get('epistemic_graph_rag')||'';
 const m=(role,content)=>({role,content});
 const last=items.pop();
 const lock=m('user',rule('ta-4a-epistemic-gate')+'\n'+rule('ta-execution-lock'));
 const mem=m('system',[perspective,recall].filter(Boolean).join('\n\n'));
 return {type,messages:[m('system','写作开始'),...items,m('system',rule('ta-haro-memory')),mem,lock,last]};
}
async function execute(id,type='normal',transform=()=>{}) {
 const rows=context.chat.map((r,i)=>({...r,mes:r.is_user?r.mes:clean(r.mes,context.chat.length-1-i)}));
 await sandbox.epistemicGraphInterceptor(rows,8192,()=>{},type);
 const req=pack(rows,type);
 transform(req.messages,rows);
 const raw=structuredClone(req.messages);
 ta(req);
 const before=structuredClone(req.messages);
 await ready(req);
 write(id,{stops,raw,before,final:req.messages,rows,source:context.chat,config:{speakerMode:cfg.speakerMode,activeSpeaker:cfg.activeSpeaker,group:context.groupId,name2:context.name2},view:prompts.get('epistemic_graph_perspective'),recall:prompts.get('epistemic_graph_rag')});
 console.log(id,req.messages.map(m=>m.role[0]+(m.__taFloor??'-')+':'+String(m.content).length).join(' '));
 return req.messages;
}
await seed();cfg.activeSpeaker=B;await execute('control');
cfg.speakerMode='scene';await execute('scene');
cfg.speakerMode='manual';cfg.activeSpeaker=A;
await execute('owner');
await execute('switch-during','normal',()=>{cfg.activeSpeaker=B});
await execute('switch-after');
await execute('grouped','normal', ms=>{ const r=ms[10]; r.content='沈星：'+r.content;ms[12].content+='\n外部控制台提醒';});
await execute('grouped-role','normal', ms=>{ for(let i=0;i<11;i++)if(ms[i].role==='assistant')ms[i].content='沈星: '+ms[i].content; });
await execute('multimodal','normal', ms=>{ ms[10].content=[{type:'text',text:ms[10].content},{type:'image_url',image_url:{url:'data:image/png,FAKE'}}];});
await send(2,story('陆离在台下和乔雨对视。',[B,C],[],'乔雨：不许让人知道鹭鸶622。','乔雨瞒着陆离的密令是蜡烛994。'),'message_edited');
await execute('old-no-facts');
cfg.speakerMode='scene';await execute('old-no-facts-scene');cfg.speakerMode='manual';
await seed('continued');context.chat.pop();cfg.activeSpeaker=B;await execute('continue','continue');
await execute('swipe','swipe');await execute('regen','regenerate');
for(const [label,append] of [
 ['dangling','<ta_npc_inner>沈星：纸鸢017还没交'],
 ['mixed','<ta_npc_inner>沈星：纸鸢017。\n陆离：风铃992。</ta_npc_inner>'],
 ['inner','<ta_inner name="沈星">纸鸢017</ta_inner>'],
 ['inner-entity','&lt;ta_npc_inner&gt;沈星：纸鸢017。&lt;/ta_npc_inner&gt;'],
 ['inner-split','<ta_npc_inner>沈星：纸鸢017。<ta_zh>错层纸鸢018</ta_zh>'],
 ['nested','<ta_npc_inner>沈星：纸鸢017<ta_npc_inner>沈星：纸鸢018</ta_npc_inner>拨号纸鸢019</ta_npc_inner>'],
 ['old-plan','<ta_plan>沈星：纸鸢017。</ta_plan>'],
 ['alt','<ta_mind>沈星：纸鸢017。</ta_mind>']
]){
 await seed(label); cfg.activeSpeaker=B;
 const x=assistant('<ta_zh>沈星右手放下信笺。</ta_zh>'+append);
 await send(10,x,'message_edited');await execute('now-'+label);
 context.chat.pop();await execute('cont-'+label,'continue');
 await save(player('怎么回事？'));for(let i=0;i<6;i++)await save(i%2?player(sourceText(i+28)):story(sourceText(i+28),[B,C],[], '回忆'+i,'旧事'+i));
 await execute('old-'+label);
}
await seed('hearsay');
const secretItem=[...graph.facts.values()].find(f=>f.content.includes('青龙281'));
assert(secretItem);
assert(graph.propagateFact({fromNpcId:A,toNpcId:B,factId:secretItem.id,learnedAtMsg:7,partialOrDistortedText:'暗格放的是蓝布314。'}));
assert(graph.grantKnowledge({npcId:C,factId:secretItem.id,sourceNpc:B,sourceType:'HEARSAY',learnedAtMsg:8}));
for (const person of [B,C,A]){cfg.activeSpeaker=person;await execute('hear-'+person)}
cfg.activeSpeaker=B;cfg.speakerMode='follow';context.groupId='ship';context.name2=B;
await execute('group-none');
function addNames(ms,rows,all=false){for(let i=0;i<rows.length;i++){const m=i===rows.length-1?ms.at(-1):ms[i+1]; if(all||!rows[i].is_user)m.content=rows[i].name+': '+m.content;}}
await execute('group-default','normal',addNames);
await execute('group-content','normal',(ms,rows)=>addNames(ms,rows,true));
context.name2=A;await execute('group-switch','normal',()=>context.name2=B);
context.groupId=null;cfg.speakerMode='manual';cfg.activeSpeaker=B;
for(const cat of ['inner','inner-no-record','malformed','known','known-masked','private-older','user','blank']){
 await seed('owner-old-'+cat);
 const common='<ta_zh>两人隔着窗户打了个照面。</ta_zh>';
 const inner='<ta_npc_inner>陆离：我的衣角湿了。\n乔雨：约定暗号翠鸟901。</ta_npc_inner>';
 const record='<ta_record>乔雨心想，瞒着陆离的约定暗号翠鸟901得换一个了。</ta_record>';
 const secret={present:[B,C],userPresent:[C],facts:[{id:'code',isSecret:true,content:'乔雨隐瞒的约定暗号翠鸟901。'}],grants:[{factId:'code',npcId:C,sourceType:'ACTOR'}]};
 const info=cat==='private-older'||cat==='known-masked'?secret:{present:[B,C],userPresent:[C],facts:[],grants:[]};
 const old=cat==='user'?'<ta_user_record>瞒着陆离的暗号翠鸟901。</ta_user_record>':cat==='blank'?'':cat==='malformed'?'<ta_inner name="乔雨">约定暗号翠鸟901。':(cat.startsWith('inner')?inner:'<ta_npc_inner>乔雨：约定暗号翠鸟901。</ta_npc_inner>')+(cat==='inner-no-record'?'':record);
 await send(2,assistant(common+old+'<ta_graph_delta>'+JSON.stringify(info)+'</ta_graph_delta>'),'message_edited');
 await execute('test-'+cat);
}
// Recheck speaker attribution when the conversation immediately before the AI floor differs in audience.
for(const heard of [[C],[B,C],[]]){
 await seed('whisper-'+heard.length);
 context.chat[1]=player('我单独对乔雨说，密码孔雀713。');
 const nested='<ta_zh>陆离来到，乔雨抬起头。</ta_zh><ta_npc_inner>乔雨：别让他察觉。</ta_npc_inner><ta_record>乔雨抬头。<ta_user_record>玩家单独对乔雨说，密码孔雀713。</ta_user_record></ta_record>';
 const payload={userPresent:heard,present:[B,C],facts:[],grants:[]};
 await send(2,assistant(nested+'<ta_graph_delta>'+JSON.stringify(payload)+'</ta_graph_delta>'),'message_edited');
 await execute('whisper-'+heard.length);
}
for (const mode of ['manual','scene']) {
 await seed('blended-'+mode);
 cfg.speakerMode=mode;
 cfg.activeSpeaker=B;
 const reply1=story('密谈仍在远处的偏厅进行。',[A],[[A,'私密梅花327。']],'沈星：私密梅花327。','密谈细节私密梅花327。');
 await send(2,reply1,'message_edited');
 await execute('merged-'+mode,'normal',ms=>{const index=ms.findIndex(m=>String(m.content).includes('近期正文与角色认知'));if(index>0){ms[index-1].content+='\n'+ms[index].content;ms.splice(index,1);}});
}
// A long tail with old nested private lines should hide the second speaker even without ta_record.
for(const mode of ['manual','scene']){
 await seed('old-malformed-'+mode);
 cfg.speakerMode=mode;cfg.activeSpeaker=B;
 await send(2,assistant('<ta_zh>他在纸上签了字。</ta_zh><ta_npc_inner>陆离：我先去看看。\n乔雨：私下暗号翠鸟901。</ta_npc_inner><ta_graph_delta>{"present":["陆离","乔雨"],"facts":[],"grants":[]}</ta_graph_delta>'),'message_edited');
 await execute('old-multi-inner-'+mode);
}

// Simulate the normal preset without a writing planner. The in-memory graph,
// live chat and incoming prompt still have their full evidence afterwards.
await fresh('recent-reference');
cfg.speakerMode='manual';
cfg.activeSpeaker=A;
graph.registerNpc(A);
const evidence='沈星将青瓷药瓶交给了站在窗边的陆离。';
const delta={present:[A],facts:[{id:'vial',content:evidence}],
    grants:[{npcId:A,factId:'vial',sourceType:'ACTOR'}]};
await save(player('把青瓷药瓶交给陆离吧。'));
await save(assistant('<ta_zh>房间里很安静。'+evidence+'窗外有鸟飞过。</ta_zh>'+
    '<ta_record>独立小结青瓷715。</ta_record><ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>'));
await save(player('青瓷药瓶给谁了？'));
const original=JSON.stringify(context.chat);
const final=await execute('recent-reference');
assert.equal(JSON.stringify(context.chat),original);
assert.ok(prompts.get('epistemic_graph_rag').includes(evidence));
assert.equal(final.map(row=>row.content).join('\n').split(evidence).length,2);
assert.ok(final.some(row=>row.role==='assistant' && row.content.includes(evidence)));
assert.ok(final.some(row=>row.role==='system' && /亲身经历.*id=\w+\] 见第1楼正文/.test(row.content)));
assert.doesNotMatch(final.map(row=>row.content).join('\n'),/独立小结青瓷715/);

// Simulate a card rendering after the interceptor. Run the real TRANS-AM
// window on the result, including the case where it cannot mark floor zero.
for (const mode of ['manual','scene']) {
    await fresh('greeting-'+mode);
    cfg.speakerMode=mode;
    const line='沈星拉开抽屉，取出一卷旧地图。';
    const card='<正文>'+line+'</正文><StatusPlaceHolderImpl/><UpdateVariable>变量甲</UpdateVariable>'+
        '<ta_npc_inner>沈星：只给自己看的线索。</ta_npc_inner>';
    await save({...assistant(card),swipes:['门已经关了。',card],swipe_id:1});
    await save(player('我走进屋里。'));
    const selected=JSON.stringify(context.chat);
    const result=await execute('greeting-'+mode,'normal',ms=>{
        const opening=ms.find(m=>m.role==='assistant');
        opening.content=line;
    });
    assert.ok(result.some(m=>m.role==='assistant' && m.__taFloor==null && m.content===line));
    assert.doesNotMatch(JSON.stringify(result),/变量甲|只给自己看的线索|门已经关了/);
    for (const variant of ['clipped','removed']) {
        const count=stops;
        const sent=await execute('greeting-'+mode+'-'+variant,'normal',ms=>{
            const at=ms.findIndex(m=>m.role==='assistant');
            assert.ok(at>=0);
            if(variant==='clipped') ms[at].content='沈星拉开抽屉。';
            else ms.splice(at,1);
        });
        assert.equal(stops,count);
        assert.ok(sent.some(m=>m.role==='user' && m.content.includes('我走进屋里。')));
        assert.doesNotMatch(JSON.stringify(sent),/一卷旧地图|变量甲|只给自己看的线索|门已经关了/);
    }
    assert.equal(JSON.stringify(context.chat),selected);
}
