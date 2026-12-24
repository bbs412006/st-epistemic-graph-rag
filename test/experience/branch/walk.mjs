import { runtimeSource } from '../runtime_source.mjs';
// Regression for 5207428. Run via the shared entry point.
import {pathToFileURL} from 'node:url';
// No model, service, file write or network. Fake local graph store and chat metadata persist across VM reloads.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const root = process.env.HARO_DIR;
const index = runtimeSource(root).replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');
const imports = Object.assign({}, ...(await Promise.all([
 'long_term_graph_rag','task_scheduler','turn_identity','graph_ingest','recall_pipeline','judge_tasks','twintail_compat','prompt_registry','sentence_anchor','backfill_evidence','backfill','ghost_hide','backend_sync','provider_api','lore_profile_sync','analysis_snapshot','story_context','transam_history_ui'
].map(name=>import(pathToFileURL(root+'/'+name+'.js'))))));
const {LongTermEpistemicGraph, floorStamp, effectiveRealtimeFloors}=imports;
const db=new Map(), chats=new Map(), req=[];
const rows=(id)=>({chatId:id,name2:'沈星',characters:[{name:'沈星'}],chat:[],chatMetadata:{},async saveMetadata(){},async saveChat(){}});
const user=mes=>({name:'玩家',mes,is_user:true});
const ai=(mes,swipe_id=0)=>({name:'沈星',mes,is_user:false,swipe_id,extra:{}});
const facts=(...items)=>({present:['沈星'],userPresent:['沈星'],facts:items.map((content,i)=>({id:'a'+i,content,entities:['沈星','钥匙'],keywords:['钥匙','暗号']})),grants:items.map((_,i)=>({npcId:'沈星',factId:'a'+i,sourceType:'ACTOR'}))});
const tag=(...items)=>'<ta_graph_delta>'+JSON.stringify(facts(...items))+'</ta_graph_delta>';
const reply=(line,swipe=0)=>ai('<ta_zh>'+line+'</ta_zh>'+tag(line),swipe);
const cfg={enabled:true,speakerMode:'manual',activeSpeaker:'沈星',autoSeedProfileFromLore:false,autoHideCoveredFloors:false,maskAbsentHistory:true,recentWindowSize:5,steppedWindow:false,isolationMode:'strict',transamWindowOwner:'auto',realtimeBuildMode:'hybrid',summaryApi:{mode:'profile',profileId:'demo'}};
let ctx=rows('init'), runtime, fixed=()=>{throw Error('unexpected request')};
const bridge={v:1,presetVersion:'1.5.0.9',modules:{historyWindow:true,timeline:true,haroMemory:true},capabilities:{floorAnnotation:true},historyFloors:5};
class Store {
 async saveGraphWithUid(id,uid,graph){db.set(id,structuredClone({uid,graph}))}
 async saveGraph(id,graph){db.set(id,structuredClone({graph}))}
 async loadGraph(id){return structuredClone(db.get(id)?.graph||null)}
 async loadGraphByMeta(id){return structuredClone(db.get(id)||null)}
}
async function app(){
 const graph=new LongTermEpistemicGraph({async embedText(){return null}});
 const events=new Map(), prompts=new Map();
 let ready;
 const env={...imports,console:{log(){},warn(){},error(...a){console.error('handler', ...a)}},URL,Map,Set,Object,Array,Promise,AbortController,__taBridge__:bridge,
 getContext:()=>ctx,extension_settings:{'st-epistemic-graph-rag':cfg},
 eventSource:{on:(event,fn)=>events.set(event,fn),makeLast(){}},
 event_types:{CHAT_CHANGED:'chat',MESSAGE_RECEIVED:'rx',MESSAGE_EDITED:'edit',MESSAGE_SWIPED:'swipe',MESSAGE_DELETED:'del',GENERATION_ENDED:'end',CHARACTER_MESSAGE_RENDERED:'render',CHAT_COMPLETION_SETTINGS_READY:'out'},
 extension_prompt_types:{IN_CHAT:1},setExtensionPrompt:(key,s)=>prompts.set(key,s),
 jQuery(arg){if(typeof arg==='function')ready=Promise.resolve().then(arg);return{length:0,on(){return this},val(){return this},text(){return this},prop(){return false}}},
 document:{getElementById:()=>null,querySelector:()=>null,[Symbol.for('transam.history.window')]:{recentWindowStart:n=>process.env.EXACT_WINDOW?Math.max(0,n-5):Math.floor(Math.max(0,n-5)/5)*5}},
 GraphStorage:Store,EmbeddingService:class{},LongTermEpistemicGraph:class {constructor(){return graph}},
 getRequestHeaders:()=>({}),saveSettingsDebounced(){},setTimeout:()=>0,mountMemoryWand:()=>true,importGraphJsonImpl(){},exportGraphJsonImpl(){},refreshMemoryPanel(){},openMemoryCenter(){},
 generateSummary:async(api,params)=>{req.push({chatId:ctx.chatId,channel:api.profileId,prompt:params.prompt});return JSON.stringify(await fixed(params.prompt))}};
 env.globalThis=env;
 vm.runInNewContext(index,env,{filename:'index.js'});await ready;
 return {env,graph,prompts,events,fire:(type,...args)=>events.get(type)(...args),drain:async()=>{await vm.runInNewContext('jobState.silentExtractChain',env);await vm.runInNewContext('storeState.writeQueue',env)}};
}
runtime=await app();
const currentFacts=()=>[...runtime.graph.facts.values()].map(f=>[f.messageId,f.content]);
async function select(id){if(!chats.has(id))chats.set(id,rows(id));ctx=chats.get(id);await runtime.fire('chat')}
async function restart(){const c=rows(ctx.chatId);c.chat=structuredClone(ctx.chat);c.chatMetadata=structuredClone(ctx.chatMetadata);ctx=c;chats.set(ctx.chatId,ctx);runtime=await app()}
const put=async(row,how='rx',idx=ctx.chat.length)=>{ctx.chat[idx]=row;await runtime.fire(how,idx)};
const erase=async idx=>{ctx.chat.splice(idx,1);await runtime.fire('del',idx)};
async function prepare(type='normal'){
 // History projection can remove old placeholders before ST builds messages.
 // TRANS-AM tags the original floor, never the index in that shorter copy.
 const copy=structuredClone(ctx.chat).map((m,mes_id)=>({...m,mes_id}));
 await runtime.env.epistemicGraphInterceptor(copy,8192,()=>{},type);
 const messages=copy.map(m=>({role:m.is_user?'user':'assistant',content:m.mes,__taFloor:m.mes_id}));
 for(const [key,content] of runtime.prompts)if(content)messages.unshift({role:'system',content,key});
 const outgoing={type,messages};await runtime.fire('out',outgoing);
 return {all:outgoing.messages.map(m=>m.content).join('\n'),memory:outgoing.messages.filter(m=>m.key==='epistemic_graph_rag').map(m=>m.content).join(''),body:outgoing.messages.filter(m=>!m.key).map(m=>m.content).join('\n')};
}
async function inspect(label,opts={}){
 const g=runtime.graph,s=ctx.chat.length;
 ctx.chat.push(user('沈星，现在钥匙在哪里，暗号是什么？'));
 const {all,memory,body}=await prepare();
 ctx.chat.length=s;
 const result={label,chat:ctx.chatId,queued:vm.runInNewContext('buildState.silentExtractJobs.size+buildState.deferredSilentJobs.size',runtime.env),failed:vm.runInNewContext('buildState.failedSilentJobs.size',runtime.env),selected:ctx.chat.map(m=>m.mes.replace(/<ta_graph_delta>[\s\S]*?<\/ta_graph_delta>/gi,'')),facts:currentFacts(),sentTokens:['白桦七号','蓝钥匙藏进西塔','红钥匙交给药师','黑钥匙沉入井底'].filter(s=>all.includes(s)),
  covered:[...g.coveredFloors.keys()].sort(),verified:[...effectiveRealtimeFloors(g,ctx.chat)].sort(),memory:memory.split('\n').filter(l=>l.includes('id=')||l.includes('暗号')||l.includes('钥匙')).slice(-8),history:body.split('\n').slice(0,8),...opts};
 console.log(JSON.stringify(result));return result;
}
const A='沈星把蓝钥匙藏进西塔。',B='沈星把红钥匙交给药师。',C='沈星把黑钥匙沉入井底。',D='新暗号是白桦七号。';
const U='把蓝钥匙交给你，放西塔。',V='我没给你钥匙，放西塔的是一盒颜料。';
const quiet='<ta_zh>沈星点点头。</ta_zh>';
async function pair(line=A){ctx.chat.push(user(U));await put(reply(line));await runtime.drain()}
const hold=()=>{let resolve;const p=new Promise(done=>{resolve=done});fixed=()=>p;return resolve};

// Edit evidence where the user is the only one to say the fact; no leftover inline block can re-create it.
await select('player');ctx.chat.push(user('只告诉沈星，北门暗号是白桦七号。'));fixed=()=>facts('沈星听见北门暗号是白桦七号。');
await put(ai(quiet));await runtime.drain();await inspect('P0 改玩家楼前');
fixed=prompt=>{assert.doesNotMatch(prompt,/白桦七号/);return facts('沈星只知道铃声。')};await put(user('我只提到铃声，从未说出任何暗号。'),'edit',0);await runtime.drain();
await inspect('P1 玩家改口，回复原样',{requests:req.filter(r=>r.chatId==='player').length});
await restart();await inspect('P2 刷新后');
await erase(0);await inspect('P3 删掉唯一来源，AI回复平移');

// Continue and compare new and previous delta, with/without inline replacement.
for(const kind of ['append','second','replace']){
 const id='continue-'+kind;await select(id);await pair();await prepare('continue');
 const old=ctx.chat[1].mes, extra='<ta_zh>'+D+'</ta_zh>';fixed=prompt=>{assert.match(prompt,/蓝钥匙/);assert.match(prompt,/白桦七号/);return facts(D)};
 const next=kind==='append'?old+extra:kind==='second'?old+extra+tag(D):old.split('<ta_graph_delta>')[0]+extra+tag(A,D);
 await put(ai(next),'rx',1);await runtime.fire('end');await runtime.drain();
 await inspect('C-'+kind,{requests:req.filter(r=>r.chatId===id).length});
}
await select('edit-ai');await pair();
fixed=prompt=>{assert.doesNotMatch(prompt,/蓝钥匙藏进西塔/);assert.match(prompt,/红钥匙/);return facts(B)};
await put(ai('<ta_zh>'+B+'</ta_zh>'+tag(A)),'edit',1);await runtime.drain();await inspect('E1 仅改AI正文，保留隐藏增量');
fixed=()=>facts(C);await put(ai(C),'edit',1);await runtime.drain();await inspect('E2 编辑正文并移除旧增量，允许后台');

// Branch swaps, regeneration, deletion and restoring local history.
await select('branches');await pair();await put(reply(B,1),'swipe',1);await inspect('S1 选B');
await put(reply(A,0),'swipe',1);await inspect('S2 返回A');
await put(reply(C,1),'swipe',1);await inspect('S3 替换同一个分支号');
await erase(1);await prepare('regenerate');await put(reply(B));await inspect('S4 删除旧楼再重生成');
await restart();await inspect('S5 正常刷新');
ctx.chat[1]=reply(C,1);await restart();await inspect('R1 原文换成C，图谱仍是B时立刻刷新');
await select('middle');await pair();await pair(B);await pair(C);
await erase(3);await inspect('M1 删除中间AI楼');
await restart();await inspect('M2 立即刷新');
await select('lost-delete');await pair();await pair(B);await pair(C);ctx.chat.splice(3,1);await restart();await inspect('M3 删楼后先刷新，未派发删除事件');

// A provider request completes while changing channels or switching among chats.
await select('provider');ctx.chat.push(user(U));let release=hold();await put(ai(A));cfg.summaryApi={mode:'profile',profileId:'second'};
release(facts(A));await runtime.drain();
if (typeof runtime.env.changedTurnConfig==='function') {
 // Haro 2.0 drops the old connection's result. A new destination must only
 // receive the turn after an explicit retry, including across a reload.
 assert.deepEqual(currentFacts(),[]);
 assert.equal(vm.runInNewContext("buildState.failedSilentJobs.get('provider:1')?.code",runtime.env),'switched');
 assert.deepEqual(req.filter(r=>r.chatId==='provider').map(r=>r.channel),['demo']);
 await restart(); await runtime.drain();
 assert.deepEqual(currentFacts(),[]);
 assert.deepEqual(req.filter(r=>r.chatId==='provider').map(r=>r.channel),['demo']);
 fixed=()=>facts(A);
 assert.equal(vm.runInNewContext('wandActions.retrySilentFailures(1)',runtime.env),1);
 await runtime.drain();
 assert.deepEqual(req.filter(r=>r.chatId==='provider').map(r=>r.channel),['demo','second']);
}
await inspect('Q1 在途切渠道，原文未改');
await select('source');ctx.chat.push(user(U));release=hold();await put(ai(A));
await select('target');ctx.chat.push(user('通知药师。'));await put(reply(B));release(facts(A));await runtime.drain();await inspect('Q2 其他聊天收到迟到的后台结果');
fixed=prompt=>{assert.match(prompt,/蓝钥匙藏进西塔/);return facts(A)};await select('source');await runtime.drain();await inspect('Q3 切回原聊天',{requests:req.filter(r=>r.chatId==='source').length});
await select('midflight-edit');ctx.chat.push(user(U));release=hold();await put(ai(quiet));
fixed=prompt=>{assert.doesNotMatch(prompt,/把蓝钥匙交给你/);assert.match(prompt,/一盒颜料/);return facts('放在西塔的是一盒颜料。')};
await put(user(V),'edit',0);
release(facts(A));await runtime.drain();await inspect('Q4 在途改玩家楼',{requests:req.filter(r=>r.chatId==='midflight-edit').length});
await select('channel-regenerate');ctx.chat.push(user(U));release=hold();await put(ai(A));
await erase(1);cfg.summaryApi={mode:'profile',profileId:'third'};await prepare('regenerate');fixed=()=>facts(B);await put(ai(B));
release(facts(A));await runtime.drain();await inspect('Q5 在途重生成并切渠道',{channels:req.filter(r=>r.chatId==='channel-regenerate').map(r=>r.channel)});

// Verify the consequences once the original falls outside the writer's recent narrative window.
async function advance(){
 for(let i=0;i<5;i++){ctx.chat.push(user('继续向前走。'+i));await put(reply('沈星经过第'+(i+1)+'座小桥。'))}
 await runtime.drain();
}
for(const kind of ['append','second','replace']) {
 await select('continue-'+kind);await advance();await inspect('W-'+kind);
}
await select('direct-delete');ctx.chat.push(user('暗号只说一次，白桦七号。'));fixed=()=>facts('沈星听见北门暗号是白桦七号。');await put(ai(quiet));await runtime.drain();
fixed=prompt=>{assert.doesNotMatch(prompt,/白桦七号/);return facts('沈星点点头。')};
await erase(0);await runtime.drain();await inspect('D1 不经编辑，直接删除唯一泄露口令的玩家楼');
await advance();await inspect('D2 超出近期窗口，原话已删');
await select('leftover');ctx.chat.push(user(U));await put(reply(A));ctx.chat.push(user('开门。'));await put(reply(B));
ctx.chat.splice(1,1);ctx.chat.push(ai(C));await restart();await inspect('R2 删中间楼再补一楼，总楼数相同才刷新');
await select('regen-no-sub');await pair();
cfg.summaryApi={mode:'tavern'};await erase(1);await prepare('regenerate');await put(ai(B));await runtime.drain();await inspect('G1 重抽无内联且仅用主接口');
cfg.summaryApi={mode:'profile',profileId:'enabled'};fixed=()=>facts(B);await restart();await inspect('G2 换到已配副接口后刷新');
await select('fresh-mid');ctx.chat.push(user(U));release=hold();await put(ai(A));
fixed=prompt=>{assert.match(prompt,/蓝钥匙藏进西塔/);return facts(A)};
await restart();await runtime.drain();await inspect('Q6 后台作业未完成，直接刷新',{requests:req.filter(r=>r.chatId==='fresh-mid').length});
// Do not deliver requests from the retired VM, mirroring browser termination on reload.
