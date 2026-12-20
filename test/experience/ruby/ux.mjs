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
const desc2='沈星把海蓝船票撕碎，纸屑飘入海中。';
const i2=await append(desc2,false,'候船厅',false);post(i2);
await tick();
assert.equal(calls.length,1,'缺最新公开动作时不能使用旧证据');
assert.match(ui().notice,/#2.*#0/);
console.log('A 后台建图尚未结束，保留最新有效公开证据的提示',ui());
answer=gen('沈星可以看着海蓝船票的碎片落入海里。');
await ingest(i2,desc2);
await tick();await tick();
assert.equal(calls.length,2,'补图完成只触发一次');
assert.ok(calls.at(-1).messages.at(-1).content.includes('最新动作：E1 (fact) '+desc2));
console.log('A 已补完建图，显示',ui());
user();start();const delayed=request();
assert.ok(!JSON.stringify(delayed).includes(outdated));
assert.ok(JSON.stringify(delayed).includes('碎片落入海里'));
console.log('A 下一轮最终注入',trace?.text,trace?.reasons,'带旧建议',JSON.stringify(delayed).includes(outdated));
events.emit('GENERATION_ENDED');
answer=gen('陆离可以再次举起完好无损的海蓝船票，递给沈星。');
await ask(); console.log('B 矛盾建议',ui());
start(); const wrong=request();
assert.ok(!ui().preview.includes('完好无损'));
assert.ok(!JSON.stringify(wrong).includes('完好无损'));
console.log('B 最终写作参考',trace?.text,trace?.reasons,JSON.stringify(wrong).includes('完好无损'));
events.emit('GENERATION_ENDED');
speaker=people[1];sync(); console.log('切发言角色',ui());
speaker=people[0];sync();
access='off';sync();console.log('关闭授权',ui());
const n=calls.length; start();request();post(await append('众人还在候船厅。'));await tick();assert.equal(n,calls.length);
access='public';sync();console.log('恢复授权',ui());
let before=calls.length;
answer=gen('若要离开候船厅，可以再看一眼墙上的时钟。');
user();start();request('normal','另一个普通预设，并非三红');
post(await append('候船厅的灯亮了。'));await tick();
assert.equal(calls.length-before,0);
console.log('C 缺三红规则，非流式回复触发RUBY分析次数',calls.length-before,ui());
start();request();post(await append('候船厅的灯灭了。'));await tick();
console.log('正常预设',ui());
answer='现在灯灭了。';
await engine.reviewHaroNow();
assert.ok(haro.reviewText().includes('现在灯灭了。'));
console.log('D 快速分析原结果',haro.reviewText());
const deleted=chat.pop();graph.shiftFloorsAfterDelete(chat.length);
events.emit('MESSAGE_DELETED',chat.length);sync();
assert.equal(haro.reviewText(),'');
assert.ok(haro.reviewExpired());
console.log('D 删除最后回复后',haro.reviewText(),ui());
answer=gen('如果候船厅一直亮着灯，沈星可以朝窗外望去。');
start('regenerate');request('regenerate');before=calls.length;
post(await append('候船厅一直亮着灯。'),'regenerate');await tick();
console.log('D 重生成后快速分析、三方写作状态、自动分析次数',haro.reviewText(),ui(),calls.length-before);

assert.equal(haro.reviewText(),'');
assert.equal(calls.length-before,1);
assert.ok(ui().evidence.includes('候船厅一直亮着灯'));
assert.ok(!ui().preview.includes('现在灯灭了。'));
assert.ok(ui().notice.includes('已自动更新'));
console.log('[通过] 换分支旧分析失效，只对当前分支重新分析。');
