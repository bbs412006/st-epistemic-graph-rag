import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { privateDecision, readPrivateDecision, externalDecision, runDecision, patchDrawScript, patchDrawKernel } from '../tools/transam_draw.mjs';
import { setHaroDrawMode, skipContinuationDraw } from '../transam_history_repair.js';

// Raw ST exports and the flattened Tavern Helper view must agree, even
// when an old is_enabled alias survives an import.
{
    const prompts = [{ id:'ta-decision-tool', is_enabled:true }, { id:'ta-reaction-dice-pool' }, { id:'other', enabled:true }];
    const order = prompts.map(({id}) => ({identifier:id}));
    const p = {prompts, prompt_order:[{order}]};
    for (const blind of [false,true,false]) {
        assert.equal(setHaroDrawMode(p,blind),p);
        assert.deepEqual(prompts.map(row=>row.enabled),[blind,!blind,true]);
        assert.deepEqual(order.map(row=>row.enabled),[blind,!blind,undefined]);
        assert.equal(prompts[0].is_enabled,blind);
    }
    const pool = '<ta_rule_reaction_dice_pool>\nR1=19\n</ta_rule_reaction_dice_pool>';
    const blind = '<ta_rule_decision_tool>INDEPENDENT DRAW</ta_rule_decision_tool>';
    const messages = [
        {role:'system',content:'写作要求'+blind},
        {role:'user',content:[{type:'text',text:pool+'玩家动作'},{type:'image_url',url:'pic'}]},
        {role:'assistant',content:'顾澄向车站挥手。'},
    ];
    skipContinuationDraw(messages);
    assert.doesNotMatch(JSON.stringify(messages),/R1=19|INDEPENDENT DRAW/);
    assert.match(messages[0].content,/写作要求.*不重判/);
    assert.match(messages[1].content[0].text,/不重判.*玩家动作/);
    assert.equal(messages[1].content[1].url,'pic');
    assert.equal(messages[2].content,'顾澄向车站挥手。');
}

const name = 'transam_decide';
const args = { decisions:[{actor:'npc',npc:'小莫',focus:'离开',options:[
    {id:'a',action:'走',support:'赶时间',weight:1},{id:'b',action:'留',support:'等人',weight:1}]}]};
const raw = JSON.stringify(args);
const body = { type:'normal', messages:[{role:'user',content:'走吗？'},{role:'system',content:'active rule'}] };
const call = { id:'one', type:'function', function:{ name, arguments:raw } };
const decode = data => readPrivateDecision(Response.json(data));
const [first] = await decode({choices:[{message:{content:null,tool_calls:[call]}}]});
assert.equal(first.name, name);
assert.deepEqual(JSON.parse(first.args),args);
for (const data of [
    {message:{tool_calls:[call]}},
    {message:{tool_calls:call}},
    {content:[{type:'tool_use',name,id:'one',input:args}]},
    {responseContent:{parts:[{functionCall:{name,args},thoughtSignature:'proof'}]}},
    {choices:[{message:{function_call:call.function}}]},
]) {
    const [choice] = await decode(data);
    assert.equal(choice.name,name);
    assert.deepEqual(JSON.parse(choice.args),args);
}
for (const data of [
    {choices:[{message:{content:'transam_decide'}}]},
    {choices:[{message:{tool_calls:[{function:{name:'calendar'}}]}}]},
    {choices:[{index:1,message:{tool_calls:[call]}}]},
]) assert.deepEqual(await decode(data), []);
assert.deepEqual(await readPrivateDecision(Response.json({error:'busy'},{status:503})),[]);

function stream(frames) {
    const data = frames.map(obj=>'data: '+JSON.stringify(obj)+'\r\n\r\n').join('')+'data: [DONE]\n\n';
    const bytes = new TextEncoder().encode(data);
    return new Response(new ReadableStream({
        start(c) {
            for (let i=0;i<bytes.length;i+=7) c.enqueue(bytes.slice(i,i+7));
            c.close();
        },
    }), {headers:{'Content-Type':'text/event-stream'}});
}
const chunks = [ {name:'transam_',arguments:''}, {name:'decide',arguments:raw.slice(0,20)}, {arguments:raw.slice(20)} ];
const streamed = stream(chunks.map((fn,i)=>({choices:[{index:0,delta:{tool_calls:[{
    index:0,...(!i ? {id:call.id}:{}), function:fn,
}]}}]})));
assert.deepEqual(await readPrivateDecision(streamed),[first]);
const ordinary = stream([{choices:[{delta:{content:'<ta_zh>正文'}}]}]);
assert.deepEqual(await readPrivateDecision(ordinary),[]);
assert.match(await ordinary.text(), /<ta_zh>正文/);
const claude = stream([{type:'content_block_start',index:0,content_block:{type:'tool_use',name,id:'one'}},
    {type:'content_block_delta',index:0,delta:{partial_json:raw}}]);
assert.deepEqual(await readPrivateDecision(claude),[first]);
const cohere = stream(chunks.map((fn,i)=>({
    type:i?'tool-call-delta':'tool-call-start', index:0,
    delta:{message:{tool_calls:{...(!i ? {id:call.id}:{}), function:fn}}},
})));
assert.deepEqual(await readPrivateDecision(cohere),[first]);
const google = stream(['proof1','proof2'].map(thoughtSignature=>({
    candidates:[{content:{parts:[{functionCall:{name,args},thoughtSignature}]}}],
})));
assert.deepEqual((await readPrivateDecision(google)).map(c=>c.signature),['proof1','proof2']);


function setup() {
    const ctx = {
        chatId:'a', chat:[{is_user:true,mes:'走吗？'}], characterId:0,
        chatCompletionSettings:{chat_completion_source:'custom',function_calling:true},
    };
    const state = { owner:{}, enabled:true, ctx, actions:[] };
    const provider = privateDecision({
        context:()=>ctx, allowed:()=>state.enabled, enabled:()=>state.enabled, getOwner:()=>state.owner,
        action:async input=>{ state.actions.push(input); return JSON.stringify({ok:!!input}); },
        name, parameters:{}, activeGate:'active rule', settledGate:'settled rule',
    });
    return {...provider, state, ctx};
}
const fixture = setup();
const tx = fixture.start(body);
assert.deepEqual(tx.first.tools.map(t=>t.function.name),[name]);
assert.equal(tx.first.tool_choice,'auto');
assert.equal(fixture.start(body),undefined);
const second = await tx.follow([first]);
assert.deepEqual(fixture.state.actions,[args]);
assert.deepEqual(second.messages.map(m=>m.role),['user','assistant','tool','system']);
assert.deepEqual(second.messages[1].tool_calls,[call]);
assert.equal(second.messages[2].tool_call_id,call.id);
assert.equal(second.messages[3].content,'settled rule');
assert.ok(!second.tools && !second.tool_choice);
assert.equal(body.messages.length,2);
assert.equal(body.messages[1].content,'active rule');
assert.ok(!body.tools);
const other = {type:'function',function:{name:'calendar'}};
const withTools = setup().start({...body,tools:[call,other],chat_completion_source:'makersuite'});
assert.deepEqual(withTools.first.tools.map(t=>t.function.name),['calendar',name]);
const merged = await withTools.follow([{...first,signature:'proof'},first,{...first,id:'',args:'broken'}]);
assert.deepEqual(merged.tools,[other]);
assert.equal(merged.messages.at(-1).content,'[Continue story]');
const calls = merged.messages[1].tool_calls;
assert.equal(calls[0].signature,'proof');
assert.equal(new Set(calls.map(c=>c.id)).size,3);
assert.deepEqual(calls.map(c=>c.id), merged.messages.slice(2,5).map(m=>m.tool_call_id));
assert.deepEqual(JSON.parse(merged.messages[4].content),{ok:false});
for (const change of [
    ({state})=>{state.enabled=false;},
    ({state})=>{state.owner=null;},
    ({ctx})=>{ctx.chatCompletionSettings.function_calling=false;},
]) {
    const fixture = setup();
    change(fixture);
    assert.equal(fixture.start(body),undefined);
}
for (const change of [
    ({state})=>{state.owner={};},
    ({state})=>{state.enabled=false;},
    ({ctx})=>{ctx.chatId='b';},
    ({ctx})=>{ctx.characterId=1;},
    ({ctx})=>{ctx.chat[0].mes='停下';},
    ({ctx})=>{ctx.chat[0].swipe_id=1;},
    ({ctx})=>{ctx.chat.push({is_user:true,mes:'停下'});},
    ({ctx})=>{ctx.chat=ctx.chat.slice();},
    ({abort})=>abort.abort(),
]) {
    const {start,ctx,state}=setup(), abort = new AbortController();
    const tx = start(body);
    change({ctx,state,abort});
    await assert.rejects(tx.follow([first],abort.signal),{name:'AbortError'});
    assert.equal(state.actions.length,0);
}

// Simulate the real ST call sequence with an external fetch owner. Any change
// in ownership during a pending turn must leave the replacement intact.
const endpoint = '/api/backends/chat-completions/generate';
const post = data => ({method:'POST', headers:{'X-TEST':'fixture'}, body:JSON.stringify(data)});
function delegated(change) {
    const bridge=setup();
    const wire=[];
    const source={};
    const host={__taPrivateDecision:bridge, source, fetch:forward};
    async function forward(url,init) {
        const payload=JSON.parse(init.body);
        wire.push({url,payload,init,receiver:this,restored:host.fetch===forward});
        if (payload.tools?.some(t=>t.function.name===name)) {
            if (change?.(host) !== 'skip') return Response.json({choices:[{message:{tool_calls:[call]}}]});
        }
        return Response.json({story:'正文'});
    }
    const route=externalDecision({
        host,external:()=>host.source,story:d=>!d.background,run:runDecision,read:readPrivateDecision,
    });
    return {bridge,host,forward,route,wire};
}
for (const skip of [false,true]) {
    const {bridge,host,forward,route,wire}=delegated(()=>skip?'skip':null);
    const data=structuredClone(body);
    route.arm(data);
    assert.notEqual(host.fetch,forward);
    const other={...data,type:'quiet'};
    await host.fetch(endpoint,post(other));
    await host.fetch('/other',post(data));
    assert.deepEqual(wire.map(w=>w.payload),[other,data]);
    assert.equal(bridge.state.actions.length,0);
    // A later SETTINGS_READY listener can still add context.
    data.messages.push({role:'system',content:'Haro + RUBY'});
    const init={...post(data),signal:new AbortController().signal};
    const res=await host.fetch(endpoint,init);
    assert.deepEqual(await res.json(),{story:'正文'});
    assert.equal(host.fetch,forward);
    assert.equal(bridge.cancelPending,undefined);
    assert.equal(wire.length,skip ? 3 : 4);
    assert.ok(wire.slice(2).every(w=>w.restored && w.receiver===host && w.init.signal===init.signal &&
        w.init.headers===init.headers && w.payload.messages.at(-1).content==='Haro + RUBY'));
    assert.equal(wire[2].payload.tools[0].function.name,name);
    assert.equal(bridge.state.actions.length,Number(!skip));
    assert.equal(init.body,JSON.stringify(data));
    if (!skip) {
        assert.equal(wire[3].payload.messages[2].tool_call_id,call.id);
        assert.equal(wire[3].payload.tools,undefined);
    }
}
for (const data of [
    {...body,dryRun:true}, {...body,type:'quiet'}, {...body,n:2}, {...body,type:'continue'},
    {...body,tool_choice:'none'}, {...body,tool_choice:{type:'function'}}, {...body,background:true},
]) {
    const {host,forward,route}=delegated();
    route.arm(data);
    assert.equal(host.fetch,forward);
}
for (const prop of [{writable:false},{get:()=>null,set:()=>assert.fail('must not change guarded fetch')}]) {
    const {host,route}=delegated();
    Object.defineProperty(host,'fetch',prop);
    assert.equal(route.writable(),false);
    route.arm(body);
}
{
    const {host,route,forward,bridge}=delegated();
    route.arm(body);
    bridge.cancelPending();
    assert.equal(host.fetch,forward);
    route.arm(body);
    const replacement = async()=>Response.json({});
    host.fetch=replacement;
    route.cancel();
    assert.equal(host.fetch,replacement);
}
for (const change of [host=>{host.source={};},host=>{host.fetch=()=>{};},host=>{host.__taPrivateDecision=null;}]) {
    const {host,route,wire,bridge}=delegated(change);
    route.arm(body);
    await assert.rejects(host.fetch(endpoint,post(body)),{name:'AbortError'});
    assert.equal(wire.length,1);
    assert.equal(bridge.state.actions.length,0);
}


for (const version of ['1.5.0.4','1.5.0.9']) {
    const local = new URL('../dist/TRANS-AM-v' + version + '-haro.json', import.meta.url);
    if (!fs.existsSync(local)) continue;
    const scripts = JSON.parse(fs.readFileSync(local,'utf8')).extensions.tavern_helper.scripts;
    const raw = scripts.find(s=>s.content.includes("const name = 'transam_decide';")).content;
    const kernel = scripts.find(s=>s.content.includes('/* haro private decision transport */')).content;
    assert.equal(patchDrawScript(raw),raw);
    assert.equal(patchDrawKernel(kernel),kernel);
    assert.doesNotMatch(raw,/registerFunctionTool|deleteLastMessage|saveFunctionToolInvocations|TRANS-AM 决策抽签/);
    const callbacks = {}, {ctx}=setup();
    let blind = true;
    const host = {SillyTavern:{getContext:()=>ctx}};
    const unload = vm.runInNewContext(raw,{
        window:host, getPreset:()=>({prompts:[{id:'ta-decision-tool',enabled:blind}]}),
        eventOn:(id,fn)=>{const old=callbacks[id];callbacks[id]=(...args)=>{old?.(...args);return fn(...args);};},
        tavern_events:new Proxy({},{get:(_,k)=>k}),
        crypto:globalThis.crypto, DOMException,
    });
    if (version==='1.5.0.9' && raw.includes('P26-continue-draw')) {
        blind = false;
        const pool = '<ta_rule_reaction_dice_pool>\nR1=42\n</ta_rule_reaction_dice_pool>';
        for (const type of ['normal','continue','regenerate','swipe']) {
            const chat = [{role:'user',content:pool}];
            callbacks.GENERATION_STARTED(type,{},false);
            callbacks.GENERATION_STARTED('normal',{},true);
            callbacks.CHAT_COMPLETION_PROMPT_READY({chat,dryRun:false});
            assert.equal(host.__taPrivateDecision.start(body),undefined);
            if (type==='continue') assert.doesNotMatch(chat[0].content,/R1=42/);
            else assert.equal(chat[0].content,pool);
        }
        callbacks.GENERATION_STOPPED();
        blind = true;
    }
    callbacks.GENERATION_STARTED('normal',{},true);
    assert.equal(host.__taPrivateDecision.start(body),undefined);
    callbacks.GENERATION_STARTED('quiet',{},false);
    assert.equal(host.__taPrivateDecision.start(body),undefined);
    callbacks.GENERATION_STARTED('normal',{},false);
    const tx = host.__taPrivateDecision.start(body);
    const next = await tx.follow([first,first]);
    const results = next.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content).decisions[0]);
    assert.ok(results[0].ok && results[0].roll >= 1 && results[0].roll <= 10000);
    assert.equal(results[0].selected,results[0].options.find(o=>o.from<=results[0].roll && o.to>=results[0].roll).id);
    assert.ok(results[1].replayed);
    assert.equal(results[0].roll,results[1].roll);
    callbacks.GENERATION_STARTED('swipe',{},false);
    const interrupted = host.__taPrivateDecision.start(body);
    callbacks.GENERATION_STOPPED();
    await assert.rejects(interrupted.follow([first]),{name:'AbortError'});
    unload();
    assert.equal(host.__taPrivateDecision,undefined);
}
console.log('PASS TRANS-AM private draw transport and lifecycle');
