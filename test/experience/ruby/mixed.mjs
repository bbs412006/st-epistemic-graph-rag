import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const fromRoot = dir => file => pathToFileURL(resolve(dir,file)).href;
const haroURL = fromRoot(process.env.HARO_DIR);
const rubyURL = fromRoot(process.env.RUBY_DIR);
globalThis.fetch = async()=>{ throw Error('network disabled') };
const { finalizeStoryContext } = await import(haroURL('story_context.js'));
import {checkedWriter} from '../writer_fixture.mjs';

class Element extends EventEmitter {
    classList = { add() {}, remove() {} };
    dataset = {};
    controls = new Map();
    addEventListener(...args) { this.on(...args); }
    removeEventListener(...args) { this.off(...args); }
    append(el) { this.last = el; }
    setAttribute() {}
    remove() { this.removed = true; }
    querySelector(selector) {
        const name = selector.match(/data-rb="(.+)"/)[1];
        if (!this.controls.has(name)) this.controls.set(name, {});
        return this.controls.get(name);
    }
}

const host = new Element(), tabList = new Element(), scrollBody = new Element();
const tabButtons = [];
const events = new EventEmitter();
const ctx = {
    eventTypes: new Proxy({}, { get: (_, key) => key }), eventSource: events,
    chat: [], chatMetadata: {}, chatId: 'a', getCurrentChatId: () => ctx.chatId,
};
const ticks = new Set();
const storage = new Map();
Object.assign(host, {
    SillyTavern: { getContext: () => ctx },
    sessionStorage: { getItem: k => storage.get(k), setItem: (k, value) => storage.set(k, value) },
    setTimeout(fn) { ticks.add(fn); return fn; }, clearTimeout(fn) { ticks.delete(fn); },
});
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
const { LongTermEpistemicGraph } = await import(haroURL('long_term_graph_rag.js'));
const { floorStamp } = await import(haroURL('backfill.js'));
const { analysisSnapshot } = await import(haroURL('analysis_snapshot.js'));
const preset = process.env.TRANSAM_FILE;
const scripts=JSON.parse(readFileSync(preset,'utf8').replace(/^\uFEFF/,'')).extensions.tavern_helper.scripts;
const consoleScript=scripts.find(s=>s.content?.includes('function mountRubyWriting('));
const mountRubyWriting=await checkedWriter(consoleScript.content,haroURL);
console.log('内嵌联动函数与当前配套版本一致');
const calls = [];
let answer;
globalThis.mockCall = async req => {calls.push(req); return typeof answer === 'function' ? answer(req) : answer;};
registerHooks({ load(url, opts, next){ if(url.endsWith('/src/ai.js'))return {shortCircuit:true,format:'module',source:'export const callModel=globalThis.mockCall;'};return next(url,opts); } });
globalThis.window=host;
host.dispatchEvent=e=>host.emit(e.type,e);
ctx.characterId=0;ctx.characters=[{name:'沈星',avatar:'fixture.png'}];
ctx.extensionSettings={RubyAnalyzer:{global:{summaryProvider:'haro'},ui:{ignoreLatestFloor:false, pureManualRun:false}}};
const engine=await import(rubyURL('src/engine.js'));
const haro=await import(rubyURL('src/haro.js'));
assert.equal((await import(rubyURL('src/ai.js'))).callModel,globalThis.mockCall);
const graph = new LongTermEpistemicGraph({enabled:false});
const chat=ctx.chat, people=['沈星','陆离'];
let access='public', speaker=people[0], busy=false;
const snap = opts=>analysisSnapshot({ graph, context:ctx,activeChat:ctx.chatId, access,enabled:true,busy,speaker },opts);
const status=()=>({ enabled:true, chatId:ctx.chatId, analysisAccess:access, activeNpc:speaker, busy, factCount:graph.facts.size });
const sync=()=>host.emit('haro:status',{detail:status()});
let trace;
globalThis.__haroMemory__=host.__haroMemory__={enabled:true,status,getAnalysisSnapshot:snap,stageWriting(data,job){
 const rows=snap({chatId:ctx.chatId,toIndex:chat.length-1,perspective:'public',writing:true,maxChars:20000})?.writer?.rows||[];
 trace=finalizeStoryContext(data,job.resolve(),'',graph,rows);
 if(trace)job.report(trace);
 return true;
}};
host.__rubyHaro__={writing:{version:1,protocol:2,scope:engine.writingScope,analyze:engine.analyzeForWriting,status:engine.writingStatus,activeOutputs:engine.writingOutputs}};
let active='ruby',policy={auto:true,pace:'high'};
engine.initEngine();
let wasRunning = false;
engine.onStateChange(({running})=>{if (running!==wasRunning) {wasRunning=running; host.emit('ruby:haro-status')}});
const feature = mountRubyWriting({
    controls: () => policy,
    host, doc: { createElement: () => new Element() }, ctx, tabList, tabButtons, scrollBody,
    selectTab(value) { active = value; feature.select(value); }, activeTab: () => active, closePanel() {},
    scope: () => ctx.chatId, busy: () => false, skip: d => !!d.summary, estimate: s => s.length,
});
tabList.last.onclick();
const page = scrollBody.last, get = key => page.controls.get(key);
const change = (key, value) => {
    get(key)[typeof value === 'boolean' ? 'checked' : 'value'] = value;
    page.emit('change');
};
const start = (type = 'normal', dry = false) => events.emit('GENERATION_STARTED', type, {}, dry);
const request = (type = 'normal', content = '<ta_rule_haro_memory>', options = {}) => {
    const d = { type, messages: [{ role: 'system', content }, { role: 'user', content: '玩家行动' }], ...options };
    events.emit('CHAT_COMPLETION_SETTINGS_READY', d);
    return d;
};
const idle=()=>new Promise(resolve=>setImmediate(resolve));
async function tick(){ for(const cb of [...ticks]){ticks.delete(cb);cb()} await idle();}
const ui=()=>Object.fromEntries(['status','source','notice','preview','evidence'].map(k=>[k,get(k).textContent]));
async function append(text,secret=false,location='候船厅',graphNow=true){
 const i=chat.push({name:'旁白',is_user:false,mes:'<ta_zh>'+text+'</ta_zh>'})-1;
 if(graphNow)await ingest(i,text,secret,location); return i;
}
async function ingest(i,text,secret=false,location='候船厅'){
 const participants=secret ? people.slice(0,1):people;
 const id='fact'+i;
 await graph.ingestEvent({event:{id:'event'+i,messageId:i,participants,location,floorStamp:floorStamp(chat[i])}, facts:[{id,content:text,isSecret:secret,entities:['海蓝船票']}],epistemicGrants:participants.map(npcId=>({npcId,factId:id,sourceType:'WITNESS'}))});
 sync();
}
const gen=(text)=>JSON.stringify({character:{text,evidence:['E1'],confidence:.91}});
const ask=async()=>{get('run').onclick(); await idle()};
const user=()=>chat.push({is_user:true,name:'玩家',mes:'继续。'});
const post=(id,type='normal')=>{events.emit('MESSAGE_RECEIVED',id,type);events.emit('GENERATION_ENDED')};
const outdated='如果沈星仍握着海蓝船票，可以摩挲票角。';
answer=gen(outdated);
await append('沈星握着海蓝船票。');
change('use',true);
change('every','1');
await ask();
console.log('首次分析',ui(),calls.at(-1)?.messages.at(-1));
assert.equal(calls.length,1);
user(); start(); const data=request();
console.log('首次注入',trace?.text,trace?.reasons);
assert.ok(JSON.stringify(data).includes(outdated));
const publicChange='沈星当众把海蓝船票撕碎，纸屑飘入海中。';
const secret='沈星心里怀疑陆离。';
const i=await append(publicChange+'<ta_inner>'+secret+'</ta_inner>',false,'候船厅',false);
await graph.ingestEvent({
 event:{id:'event'+i,messageId:i,participants:people,location:'候船厅',floorStamp:floorStamp(chat[i])},
 facts:[{id:'public',content:publicChange,entities:['海蓝船票']},{id:'inner',content:secret,isSecret:true}],
 epistemicGrants:[...people.map(npcId=>({npcId,factId:'public',sourceType:'WITNESS'})),{npcId:'沈星',factId:'inner',sourceType:'ACTOR'}]
});
sync();
const s=snap({chatId:ctx.chatId, toIndex:i, writing:true});
console.log('混合楼层的公开快照',s);
console.log('混合楼层的分析证据',s.writer.rows);
assert.ok(s.text.includes(publicChange)&&!s.text.includes(secret));
assert.equal(s.writer.rows[0].floor, i);
assert.equal(s.writer.rows[0].text, publicChange);
assert.ok(!JSON.stringify(s.writer.rows).includes(secret));
assert.ok(s.blockedIndices.includes(i), '该楼原始文本含心声，继续禁止整楼读取');
answer=gen('沈星可以低头看看海蓝船票的碎片。');
post(i);await tick();
assert.equal(calls.length,2);
assert.ok(calls.at(-1).messages.at(-1).content.includes('最新动作：E1 (fact) '+publicChange));
assert.ok(ui().evidence.includes('#2 '+publicChange));
assert.ok(ui().preview.includes('依据 #2'));
assert.ok(ui().source.includes('分析至 #2'));
console.log('自动分析请求',calls.at(-1).messages.at(-1));
console.log('三红面板',ui());
user();start();const result=request('normal','<ta_rule_haro_memory>',{messages:[{role:'system',content:'<ta_rule_haro_memory>'},...chat.map(m=>({role:m.is_user?'user':'assistant',content:m.mes.replace(/<ta_inner>.*?<\/ta_inner>/g,'')}))]});
console.log('实际发往写作的参考',trace?.text,trace?.reasons);
assert.ok(!JSON.stringify(result).includes(outdated));
assert.ok(trace.text.includes('海蓝船票的碎片'));
assert.ok(!JSON.stringify(result).includes(secret));
assert.ok(!JSON.stringify(calls).includes(secret));
events.emit('GENERATION_ENDED');
const snapshot=snap({chatId:ctx.chatId,fromIndex:1,toIndex:i,writing:true});
assert.ok(snapshot.writer.rows.every(row=>row.floor>=1));
console.log('[通过] 共知动作被保留，心声没有出现在分析或写作中，区间及引用楼号与酒馆一致。');
