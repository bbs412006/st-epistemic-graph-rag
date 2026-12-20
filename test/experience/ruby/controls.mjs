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
events.emit('GENERATION_ENDED');
const uiNoPreview=()=>assert.ok(!ui().preview.includes(outdated));
const rejected=async(re,fn)=>{const n=calls.length;await assert.rejects(fn,re);assert.equal(n,calls.length)};
const select=mode=>{haro.selectPerspective(mode);sync();host.emit('ruby:haro-status')};
const api = () =>engine.analyzeForWriting({automatic:true,protocol:2});
for(const mode of ['director','npc']){
 access=mode;select(mode);
 await rejected(/仅公开剧情/,api);uiNoPreview();
 console.log('[通过] 私密视角不会调用三红写作接口',ui().status);
}
access='public';select('public');
ctx.extensionSettings.RubyAnalyzer.ui.pureManualRun=true;
await rejected(/仅允许手动/,api);
await ask();
assert.ok(ui().preview.includes(outdated));
console.log('[通过] 纯手动模式，手动仍可分析而自动拒绝',ui().notice);
ctx.extensionSettings.RubyAnalyzer.ui.pureManualRun=false;
for(const bad of ['', '{invalid}', JSON.stringify({character:{text:'沈星握住海蓝船票。',confidence:.4,evidence:['E900']}})]){
 answer=bad;await ask();uiNoPreview();console.log('[通过] 异常响应清空旧建议，不注入',ui().notice);
 answer=gen(outdated);await ask();assert.ok(ui().preview.includes(outdated));
}
let finish;
async function pending(){answer=()=>new Promise(resolve=>{finish=resolve});await ask();assert.ok(ui().status.includes('正在读取'))}
async function release(){finish(gen(outdated));await idle();uiNoPreview();console.log('[通过] 旧请求丢弃',ui().status,ui().notice)}
await pending();access='off';sync();await release();access='public';sync();
await pending();speaker=people[1];sync();await release();speaker=people[0];sync();
await pending();ctx.chatId='b';ctx.chatMetadata={};events.emit('CHAT_CHANGED');await release();
console.log('[通过] 新聊天默认不启用',get('use').checked===false);
ctx.chatId='a';ctx.chatMetadata={};events.emit('CHAT_CHANGED');assert.ok(get('use').checked);
await pending();events.emit('MESSAGE_SWIPED',0);await release();
console.log('[通过] 切换同文 swipe 事件丢弃过期结果');
answer=gen(outdated);await ask();
console.log('切换前',ui().status,ui().source);
let before=calls.length;
start();request();const i=await append('沈星握着海蓝船票。');post(i);
busy=true;sync();await tick(); busy=false;sync();await tick();
assert.equal(calls.length-before,1);
assert.ok(ui().notice.includes('已自动更新'));
assert.ok(ui().notice.includes('0 / 1'));
await tick();assert.equal(calls.length-before,1);
console.log('自动分析定时器到期时后台补缺占用，恢复后调用次数',calls.length-before,ui());
before=calls.length;
start();request();post(await append('沈星仍握着海蓝船票。'));start('regenerate');chat.pop();graph.shiftFloorsAfterDelete(chat.length);events.emit('MESSAGE_DELETED',chat.length);request('regenerate');post(await append('沈星还握着海蓝船票。'),'regenerate');await tick();
console.log('自动计时等待时重生成，调用次数',calls.length-before,ui());

assert.equal(calls.length-before,1);
before=calls.length;
const branch=chat.at(-1);
for (const swipe of [1,2,3]) {
 branch.swipe_id=swipe;
 graph.rollbackFloor(chat.length-1);
 branch.mes='<ta_zh>第'+swipe+'页，沈星握着海蓝船票。</ta_zh>';
 await ingest(chat.length-1,'第'+swipe+'页，沈星握着海蓝船票。');
 events.emit('MESSAGE_SWIPED',chat.length-1);
}
await tick();
assert.equal(calls.length-before,1);
assert.ok(calls.at(-1).messages.at(-1).content.includes('最新动作：E1 (fact) 第3页'));
change('branches',false);events.emit('MESSAGE_SWIPED',chat.length-1);await tick();
assert.equal(calls.length-before,1);assert.match(ui().notice,/待手动分析/);
console.log('[通过] 快速连续换页只分析最后一页，关闭选项后不自动重算。');
