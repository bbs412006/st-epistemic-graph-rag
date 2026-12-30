import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { setImmediate as flush } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';

const opening = '沈星收起了铜钥匙。';
const alternative = '沈星交出了银钥匙。';
const reply = '沈星翻开了账本。';
const player = () => ({is_user:true, name:'林舟', mes:'然后呢？'});
const row = (mes, swipe_id = 0) => ({ name:'沈星', is_user:false, mes, swipe_id });
const payload = line => ({
    present:['沈星'], userPresent:[], facts:[{id:'f1', content:line, quote:line}],
    grants:[{npcId:'沈星', factId:'f1', sourceType:'ACTOR', quote:line}]
});
const ok = (content, finish_reason = 'stop', extra = {}) =>
    Response.json({choices:[{finish_reason, message:{content,...extra}}]});
const answer = line => ok(JSON.stringify(payload(line)));

// Keep the real provider adapter, graph, write queue and retry action. Only
// the wire is synthetic. An opening can arrive already present at CHAT_CHANGED.
async function setup(t, respond) {
    const { ctx, graph, idxSandbox:env, handlers, wandActions, taBridgeObj } = await bootHarness();
    Object.assign(env, lore, { LongTermEpistemicGraph, structuredClone, clearTimeout, refreshMemoryPanel() {} });
    taBridgeObj.presetVersion = '1.5.0.9';
    const requests = [], warnings = [];
    env.toastr = { warning:message=>warnings.push(message) };
    Object.assign(ctx, {chatId:'opening', name1:'林舟', chatMetadata:{}, async saveMetadata(){},
        chat:[row(opening + '<ta_record>错误摘要</ta_record><ta_inner>私密内容</ta_inner>')]});
    Object.assign(env.getSettings(), {
        includeTags:'ta_zh', realtimeBuildMode:'hybrid', autoHideCoveredFloors:false, autoSeedProfileFromLore:false,
        summaryApi:{ mode:'openai-compatible', apiFormat:'auto', baseUrl:'https://provider.invalid/v1',
            model:'fixture', savedApiKey:'private-test-key' }
    });
    t.mock.method(globalThis,'fetch', async (url,init) => {
        assert.equal(url,'https://provider.invalid/v1/chat/completions');
        const body = JSON.parse(init.body);
        requests.push(body);
        return respond(body,requests.length,init.signal);
    });
    await handlers.get('chat_changed')();
    const drain = async () => {
        for (let i=0;i<12;i++) {
            const chain = vm.runInNewContext('jobState.silentExtractChain',env);
            await chain;
            if (chain === vm.runInNewContext('jobState.silentExtractChain',env)) return;
        }
        assert.fail('建图队列未结束');
    };
    const receive = async (floor=0,action='received') => {
        await handlers.get('message_'+action)(floor);
        await drain();
    };
    const start = async () => {
        ctx.chat.push(player());
        await handlers.get('message_sent')(ctx.chat.length - 1);
        await drain();
    };
    const generate = async (type='normal') => {
        const rows = structuredClone(ctx.chat);
        await env.epistemicGraphInterceptor(rows,8192,assert.fail,type);
        return rows;
    };
    // Deliberately outside the configured tag to isolate opening provider tests.
    const play = async () => {
        await start();
        ctx.chat.push(row('她点头。'));
        await receive(2);
    };
    return {ctx,graph,env,handlers,wandActions,requests,warnings,receive,drain,start,play,generate,
        failures:()=>wandActions.getState().inspector.silentFailures,
        logs:()=>wandActions.getLogs().entries.filter(e=>e.opType === 'ingest_failed'),
        facts:()=>[...graph.facts.values()].sort((a,b)=>a.messageId-b.messageId).map(f=>f.content)};
}

const inline = line => '<ta_zh>'+line+'</ta_zh><ta_graph_delta>'+JSON.stringify(payload(line))+'</ta_graph_delta>';
const enableWindow = h => {
    h.env.__taBridge__.capabilities = {floorAnnotation:true};
    h.env.document[Symbol.for('transam.history.window')] = {recentWindowStart:()=>0};
};

function requestForOpening(text) {
    return {type:'normal', messages:[
        {role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
        ...(text ? [{role:'assistant',__taFloor:0,content:text}] : []),
        {role:'user',__taFloor:1,content:player().mes}
    ]};
}

const latestRecall = h => h.wandActions.getLogs().entries.find(e=>e.kind==='recall');
const preRecallStops = h => h.wandActions.getLogs().entries.filter(e=>e.opType==='generation_stop');

test('仅开场控件、正则清空的同分支副本和最后一步移除 HTML 装饰均可放行，不回灌原文',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    const controls='<style>.card{display:block}</style><div>选择开场白</div><button>选择甲</button>';
    const first=h.ctx.chat[0]={...row(controls+'<p>'+opening+'</p>'),extra:{},send_date:100};
    await h.start();
    for (const [source,copy,wire] of [
        [first.mes,first.mes,opening], [controls,controls,''], [first.mes,'',''], [first.mes,'   ','']
    ]) {
        first.mes=source;
        const rows=structuredClone(h.ctx.chat);
        rows[0].mes=copy;
        await h.env.epistemicGraphInterceptor(rows,8192,assert.fail,'normal');
        const request=requestForOpening(wire);
        await h.handlers.get('chat_completion_settings_ready')(request);
        assert.equal(request.messages.length,wire?3:2);
        assert.doesNotMatch(JSON.stringify(request),/选择甲|选择开场白/);
        assert.equal(first.mes,source);
        assert.equal(latestRecall(h).recalledCount,0);
        assert.match(latestRecall(h).stats.diagnostics,/哈啰已完成请求校验/);
    }
    assert.equal(h.warnings.length,0);
    assert.equal(h.requests.length,0);
});

test('首发最后一步处理变量、卡片面板、条件宏和自定义正文时，当前开场继续发送且不回灌',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    const first=h.ctx.chat[0]={...row(opening,1),extra:{},send_date:1234};
    for (const [label,source,wire] of [
        ['状态栏占位',opening+'<StatusPlaceHolderImpl/>',opening],
        ['变量更新',opening+'<UpdateVariable>变量甲</UpdateVariable>',opening],
        ['场景卡','<scene_card>地点|渡口</scene_card>'+opening,opening],
        ['自定义标签','<正文>'+opening+'</正文>',opening],
        ['开场控件','<details><summary>开局菜单</summary></details>'+opening,opening],
        ['条件宏',opening+'{{if flag}}分支甲{{/if}}',opening],
        ['脚本改写','【开场模板】'+opening,'第一幕 · 沈星将铜钥匙收好。'],
        ['多段正文','<ta_zh>'+opening+'</ta_zh><ta_zh>'+reply+'</ta_zh>',opening+'\n'+reply],
        ['多模态',opening,[{type:'input_text',text:'沈星：'+opening},{type:'image_url',image_url:{url:'fake'}}]],
    ]) {
        first.mes=source;
        first.swipes=[alternative,source];
        if(h.ctx.chat.length===1) await h.start();
        const rows=h.ctx.chat.map((m,index)=>({...m,index}));
        await h.env.epistemicGraphInterceptor(rows,8192,assert.fail,'normal');
        const request=requestForOpening(wire);
        // TRANS-AM can no longer assign a floor number after a late rewrite.
        if (label!=='多模态') delete request.messages[1].__taFloor;
        await h.handlers.get('chat_completion_settings_ready')(request);
        assert.equal(request.messages[1]?.content,wire,label);
        assert.equal(first.mes,source,label);
        assert.equal(latestRecall(h).stats.source,'',label);
        assert.match(latestRecall(h).stats.diagnostics,/#0 免正文校验/,label);
        assert.doesNotMatch(latestRecall(h).stats.diagnostics,/铜钥匙|沈星|变量甲|分支甲|开局菜单/);
    }
    assert.equal(h.requests.length,0);
    assert.equal(h.warnings.length,0);
});

test('开场自带角色名和冒号时，宿主可保留、增补或移除姓名前缀',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    h.ctx.chat[0]=row('沈星：天色已晚。');
    await h.start();
    for(const wire of ['沈星：天色已晚。','沈星: 沈星：天色已晚。','天色已晚。']) {
        await h.generate();
        const request=requestForOpening(wire);
        await h.handlers.get('chat_completion_settings_ready')(request);
        assert.equal(request.messages[1]?.content,wire);
    }
    assert.deepEqual(h.warnings,[]);
});

test('旧候选残留的折叠备份不能把当前开场判为普通回复，真实折叠仍按历史处理',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    const backup={swipe:0,compact:'<ta_record>【历史摘要】旧开场</ta_record>',original:alternative};
    const first=h.ctx.chat[0]={...row(opening+'<UpdateVariable>状态</UpdateVariable>',1),
        extra:{transam_history_window:backup}};
    await h.handlers.get('chat_changed')();
    await h.handlers.get('message_received')(0,'first_message');
    await h.generate();
    assert.equal(latestRecall(h),undefined);
    await h.start();
    await h.generate();
    const request=requestForOpening(opening);
    await h.handlers.get('chat_completion_settings_ready')(request);
    assert.equal(request.messages[1]?.content,opening);
    assert.match(latestRecall(h).stats.diagnostics,/#0 免正文校验/);
    assert.deepEqual(h.warnings,[]);
    assert.equal(h.env.isCardOpening({...first,swipe_id:0,mes:backup.compact}),false);
    assert.equal(h.env.isCardOpening({...first,swipe_id:0,mes:backup.compact,extra:{}}),false);
    assert.equal(h.env.isCardOpening({...first,gen_finished:1234}),false);
});

test('酒馆在首发后展开姓名宏，只在收到回复后为最终开场建图一次',async t=>{
    const rendered='沈星递给林舟一张船票。';
    const h=await setup(t,()=>answer(rendered));
    enableWindow(h);
    const template='{{char}}递给{{user}}一张船票。';
    const first=h.ctx.chat[0]={...row(template,1),swipes:[alternative,template],extra:{}};
    await h.start();
    await h.generate();
    first.mes=rendered;
    await h.receive(0,'edited');
    const request=requestForOpening(template);
    await h.handlers.get('chat_completion_settings_ready')(request);
    assert.equal(request.messages[1]?.content,template);
    assert.deepEqual(h.warnings,[]);
    assert.equal(h.requests.length,0);
    assert.deepEqual(h.facts(),[]);
    h.ctx.chat.push(row(inline(reply)));
    await h.receive(2);
    await h.receive(2);
    assert.equal(h.requests.length,1);
    assert.match(h.requests[0].messages[1].content,/沈星递给林舟一张船票/);
    assert.doesNotMatch(h.requests[0].messages[1].content,/\{\{char\}\}|银钥匙|然后呢|账本/);
    assert.deepEqual(h.facts(),[rendered,reply]);
});

test('带宏开场在首次拦截前换页，不能把换页误当成宿主展开',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    const template='{{user}}到达了车站。';
    h.ctx.chat[0]={...row(template),swipes:[template,alternative]};
    await h.start();
    Object.assign(h.ctx.chat[0],row(alternative,1));
    const aborts=[];
    await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat),8192,x=>aborts.push(x),'normal');
    assert.deepEqual(aborts,[true]);
    assert.equal(h.requests.length,0);
    assert.equal(latestRecall(h),undefined);
});

test('同一开场候选下，条件宏、变量和宿主原位或替换式改写均不检查正文',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    for (const mode of ['conditional','variable','replace','edited','changed-source']) {
        const template=mode==='conditional'?'{{if flag}}门开了。{{else}}门关着。{{/if}}':'{{getvar::opening}}';
        const first={...row(template,1),swipes:[alternative,template]};
        h.ctx.chat=[first];
        await h.handlers.get('chat_changed')();
        await h.start();
        first.mes='门开了。';
        if (mode==='replace') h.ctx.chat[0]={...first};
        if (mode==='edited') await h.handlers.get('message_edited')(0);
        if (mode==='changed-source') first.swipes[1]=reply;
        await h.handlers.get('message_sent')(1);
        const aborts=[];
        await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat),8192,x=>aborts.push(x),'normal');
        assert.deepEqual(aborts,[],mode);
        const packet=requestForOpening(first.mes);
        await h.handlers.get('chat_completion_settings_ready')(packet);
        assert.equal(packet.messages[1]?.content,'门开了。',mode);
        assert.doesNotMatch(latestRecall(h).stats.diagnostics,/getvar|门开了|flag/);
    }
    assert.equal(h.requests.length,0);
});

test('第 0 楼分段、混入系统指令或摘要时不校验、不补写',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    h.ctx.chat[0]=row(opening+reply);
    await h.start();
    for (const mode of ['split','system','summary','gap']) {
        await h.generate();
        const packet=requestForOpening(reply);
        delete packet.messages[1].__taFloor;
        packet.messages.splice(1,0,{role:mode==='system'?'system':'assistant',content:opening,
            __taHistoryCompacted:mode==='summary'});
        if (mode==='gap') packet.messages.splice(2,0,{role:'system',content:'额外提示'});
        await h.handlers.get('chat_completion_settings_ready')(packet);
        // Unverified summaries are still filtered by the archive policy.
        assert.equal(packet.messages.length,mode==='gap'?5:mode==='summary'?3:4,mode);
    }
});

test('第 0 楼不依据请求文字推测分支，脚本改写、只剩摘要或预填均放行',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    const first=h.ctx.chat[0]={...row(opening,1),extra:{},send_date:100,
        swipes:['<正文>'+alternative+'</正文>',opening,opening+reply]};
    await h.start();
    for (const mode of ['other','unmarked-other','longer-other','summary','prefill','compacted','changed','generated']) {
        first.mes=opening;
        first.gen_finished=mode==='generated'?100:undefined;
        await h.generate();
        const request=requestForOpening(mode==='summary'?'<ta_record>'+opening+'</ta_record>':
            mode==='prefill'?'':mode==='generated'?'改写后的内容':mode==='longer-other'?opening+reply:alternative);
        if(mode==='unmarked-other') delete request.messages[1].__taFloor;
        if(mode==='changed') first.mes=reply;
        if(mode==='compacted') request.messages[1].__taHistoryCompacted=true;
        request.messages.push({role:'assistant',content:'准备开始写作。'});
        await h.handlers.get('chat_completion_settings_ready')(request);
        assert.equal(request.messages.length,['prefill','compacted'].includes(mode)?3:4,mode);
        assert.equal(latestRecall(h).stats.source,'',mode);
    }
    assert.equal(h.warnings.length,0);
});

test('第 0 楼永久免正文校验，副本缺失、截短、折叠和删楼移位均不会拦截，真实切换仍停止',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    const first=h.ctx.chat[0]={...row(opening+reply),send_date:101,swipes:[opening+reply,alternative]};
    await h.start();
    h.ctx.stopGeneration=()=>h.handlers.get('generation_stopped')();
    for (const mode of ['missing','truncated','stale-copy','generated','compacted','wrong-swipe','switched']) {
        first.swipe_id=0;
        first.gen_finished=mode==='generated'?12345:null;
        const rows=structuredClone(h.ctx.chat);
        if (mode==='stale-copy') rows[0].mes=alternative;
        if (mode==='wrong-swipe') rows[0].swipe_id=1;
        if (mode==='compacted') rows[0].__taHistoryCompacted=true;
        if (['switched','generated','compacted','wrong-swipe'].includes(mode)) rows[0].mes='';
        await h.env.epistemicGraphInterceptor(rows,8192,assert.fail,'normal');
        if (mode==='switched') first.swipe_id=1;
        const request=requestForOpening(mode==='truncated'?opening:mode==='stale-copy'?alternative:'');
        const before=structuredClone(request.messages);
        await h.handlers.get('chat_completion_settings_ready')(request);
        const entry=latestRecall(h);
        if (mode!=='switched') {
            assert.deepEqual(request.messages,before,mode);
            assert.equal(entry.stats.source,'',mode);
            continue;
        }
        h.handlers.get('generation_stopped')();
        assert.equal(request.messages.length,0);
        assert.equal(entry.deliveryStatus,'failed');
        assert.equal(entry.stats.source,'haro');
        assert.match(entry.stats.reason,/切换了开场白/);
        assert.match(entry.stats.diagnostics,/哈啰主动拦截 · 请求校验/);
        assert.doesNotMatch(entry.stats.diagnostics,/铜钥匙|银钥匙|林舟|然后呢|provider\.invalid|private-test-key/);
    }
    assert.equal(h.requests.length,0);
    assert.equal(preRecallStops(h).length,0);
});

test('零召回后收到酒馆事件，区分校验之前和之后，不猜测手动停止或正文超时',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    let now=0;
    h.env.performance.now=()=>now;
    await h.start();
    await h.generate();
    h.handlers.get('generation_stopped')();
    assert.match(latestRecall(h).stats.stop,/酒馆停止事件 · 组装提示词/);
    await h.generate();
    now+=750;
    await h.handlers.get('chat_completion_settings_ready')(requestForOpening(opening));
    now+=120000;
    h.handlers.get('generation_stopped')();
    const entry=latestRecall(h);
    assert.equal(entry.stats.source,'host');
    assert.equal(entry.deliveryStatus,'failed');
    assert.equal(entry.recalledCount,0);
    assert.equal(entry.elapsedMs,0);
    assert.match(entry.stats.diagnostics,/组装提示词 0\.75 秒\n请求校验 0 秒\n校验后等待 120 秒/);
    assert.doesNotMatch(entry.stats.diagnostics,/超时|手动|主动拦截/);
    assert.equal(h.warnings.length,0);
    assert.equal(preRecallStops(h).length,0);
    // No speaker was selected. The archive-only path still finishes checking.
    h.ctx.name2='';
    h.ctx.characters=[];
    h.env.getSettings().transamArchivePolicy='strict';
    await h.generate();
    await h.handlers.get('chat_completion_settings_ready')(requestForOpening(opening));
    assert.equal(latestRecall(h).deliveryStatus,'unverified');
    assert.match(latestRecall(h).stats.diagnostics,/已完成请求校验/);
});

// The real provider, graph and serial task queue use a synthetic clock. The
// graph takes 45 seconds and the two character profiles follow it in order.
async function timedOpening(t, durations) {
    let now=0;
    const timers=new Map(), calls=[];
    const schedule=(fn,ms)=>{timers.set(fn,now+ms);return fn;};
    const advance=async ms=>{
        const until=now+ms;
        for (let i=0;i<100;i++) {
            await flush();
            const next=[...timers].sort((a,b)=>a[1]-b[1])[0];
            if (!next || next[1]>until) {now=until;return;}
            timers.delete(next[0]);
            now=next[1];
            next[0]();
        }
        assert.fail('定时器未退出');
    };
    const line='沈星和陆离一同收起铜钥匙。';
    const names=['沈星','陆离'];
    const h=await setup(t,async (_,n)=>{
        calls.push(now);
        await new Promise(resolve=>schedule(resolve,durations[n-1]));
        if(n>1) return ok('{"role":"船长"}');
        const fact=payload(line);
        fact.present=names;
        fact.grants.push({...fact.grants[0],npcId:names[1]});
        return ok(JSON.stringify(fact));
    });
    enableWindow(h);
    Object.assign(h.env,{setTimeout:schedule,clearTimeout:fn=>timers.delete(fn),
        performance:{now:()=>now},Date:class extends Date{static now(){return now;}}});
    h.ctx.chat[0]=row(line);
    h.ctx.characterId=0;
    h.ctx.characters[0].data={character_book:{entries:names.map(n=>({key:[n],comment:n,content:n+'是渡口的船长，擅长开船。'}))}};
    h.env.getSettings().autoSeedProfileFromLore=true;
    h.env.getSettings().nativeChronicle={enabled:false};
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(1);
    await h.generate();
    await h.handlers.get('chat_completion_settings_ready')(requestForOpening(line));
    assert.deepEqual(calls,[]);
    const first=latestRecall(h);
    assert.doesNotMatch(first.stats.diagnostics,/建图 \d|角色建档/);
    h.ctx.chat.push(row('<ta_zh>沈星点点头。</ta_zh><ta_graph_delta>{"facts":[],"grants":[],"noNewFacts":true}</ta_graph_delta>'));
    await h.handlers.get('message_received')(2);
    await advance(0);
    assert.deepEqual(calls,[0]);
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(3);
    const aborts=[];
    const pending=h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat),8192,value=>aborts.push(value),'normal');
    const sendNext=()=>h.handlers.get('chat_completion_settings_ready')({type:'normal',messages:[
        {role:'system',content:'<ta_rule_core>继续</ta_rule_core>'},
        {role:'assistant',__taFloor:2,content:h.ctx.chat[2].mes}, {role:'user',__taFloor:3,content:player().mes}
    ]});
    return {h,first,sendNext,pending,advance,calls,aborts};
}

test('两次发送都不等待 118 秒后台作业，建档仍按顺序完成',async t=>{
    const {h,sendNext,pending,advance,calls,aborts}=await timedOpening(t,[45000,34000,39000]);
    await advance(0);
    await pending;
    await sendNext();
    assert.deepEqual(calls,[0]);
    const entry=latestRecall(h);
    assert.equal(entry.elapsedMs,0);
    assert.match(entry.stats.diagnostics,/未等待副接口/);
    assert.match(entry.stats.diagnostics,/已观察耗时 0 秒/);
    assert.doesNotMatch(entry.stats.diagnostics,/船长|铜钥匙|渡口|private-test-key/);
    await advance(118000);
    assert.deepEqual(calls,[0,45000,79000]);
    assert.deepEqual(aborts,[]);
    assert.equal(h.env.window.__haroMemory__.isBusy(),false);
});

for (const host of [false,true]) {
    test((host?'宿主停止':'后台超过两分钟')+'时不记为哈啰拦截，未结束的建档仍能收尾',async t=>{
        const {h,first,pending,advance,calls,aborts}=await timedOpening(t,[45000,40000,45000]);
        await advance(0);
        await pending;
        const sent=latestRecall(h);
        assert.notEqual(sent.id,first.id);
        await advance(host?60000:120000);
        if(host) h.handlers.get('generation_stopped')();
        assert.deepEqual(aborts,[]);
        assert.equal(latestRecall(h).stats.source,host?'host':'');
        assert.equal(preRecallStops(h).length,0);
        await advance(130000);
        assert.equal(latestRecall(h).id,sent.id);
        await h.generate();
        assert.deepEqual(calls,[0,45000,85000]);
        assert.equal(latestRecall(h).deliveryStatus,'selected');
        assert.doesNotMatch(latestRecall(h).stats.diagnostics,/建档|超时|停止事件/);
    });
}

test('开场建图超时仅写入后台操作日志，已收到的首条回复不标成生成中止',async t=>{
    const h=await setup(t,()=>{throw Object.assign(Error('private-body'),{name:'TimeoutError'});});
    await h.start();
    await h.generate();
    assert.equal(h.requests.length,0);
    h.ctx.chat.push(row(inline(reply)));
    await h.receive(2);
    assert.match(h.logs()[0].summary,/请求超时/);
    assert.deepEqual(h.facts(),[reply]);
    assert.deepEqual(h.warnings,[]);
    const entry=latestRecall(h);
    assert.notEqual(entry.deliveryStatus,'failed');
    assert.doesNotMatch(entry.stats.diagnostics,/private-body|主动拦截/);
});

test('首条用户输入到召回之间切换开场，旧副本不会继续送出',async t=>{
    const h=await setup(t,assert.fail);
    enableWindow(h);
    h.env.getSettings().realtimeBuildMode='inline';
    await h.start();
    const stale=structuredClone(h.ctx.chat);
    h.ctx.chat[0]=row(alternative,1);
    const aborts=[];
    await h.env.epistemicGraphInterceptor(stale,8192,x=>aborts.push(x),'normal');
    assert.deepEqual(aborts,[true]);
    assert.equal(latestRecall(h),undefined);
    assert.match(preRecallStops(h)[0].summary,/切换了开场白/);
    await h.generate();
    await h.handlers.get('chat_completion_settings_ready')(requestForOpening(alternative));
    assert.equal(latestRecall(h).stats.source,'');
});

test('角色建档副接口超时后继续按序处理，诊断与主请求的停止来源互不覆盖',async t=>{
    const {h,sendNext,pending,advance,calls,aborts}=await timedOpening(t,[1000,65000,500]);
    await advance(67000);
    await pending;
    await sendNext();
    assert.deepEqual(calls,[0,1000,61000]);
    assert.deepEqual(aborts,[]);
    const failures=h.wandActions.getLogs().entries.filter(e=>e.opType==='api_failed');
    assert.equal(failures.length,1);
    assert.match(failures[0].summary,/请求超时/);
    assert.doesNotMatch(latestRecall(h).stats.diagnostics,/世界书建档 #0 接口超时/);
    assert.notEqual(latestRecall(h).deliveryStatus,'failed');
    h.handlers.get('generation_stopped')();
    assert.equal(latestRecall(h).stats.source,'host');
    assert.doesNotMatch(latestRecall(h).stats.diagnostics,/世界书建档 #0 接口超时/);
});

test('开场白浏览、编辑、来回切换和预览请求不建图、不记日志、不拦截。首发只读最后选择', async t => {
    const h = await setup(t,()=>answer(alternative));
    enableWindow(h);
    let stopped=0, saves=0;
    h.ctx.stopGeneration=()=>stopped++;
    h.ctx.saveMetadata=async()=>saves++;
    const first = h.ctx.chat[0];
    await h.handlers.get('message_received')(0,'first_message');
    await h.drain();
    assert.equal(h.requests.length,0);
    for (const id of [1,0,1,2]) {
        Object.assign(first,row([opening,inline(reply),alternative][id],id));
        await h.receive(0,'swiped');
        await h.receive(0,'edited');
        await h.receive();
        await h.generate();
        const packet={type:'normal',messages:[{role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
            {role:'assistant',__taFloor:0,content:'展示用开场卡片'}]};
        await h.handlers.get('chat_completion_settings_ready')(packet);
        assert.ok(packet.messages.length);
        await h.handlers.get('generation_ended')();
    }
    assert.equal(stopped,0);
    assert.equal(saves,0);
    assert.equal(h.requests.length,0);
    assert.equal(h.warnings.length,0);
    assert.equal(h.wandActions.getLogs().entries.length,0);
    assert.equal(h.graph.events.size,0);
    assert.equal(h.graph.coveredFloors.size,0);
    assert.equal(h.graph.timeAnchor?.baseLabel || '','');
    assert.equal(await h.env.window.__haroMemory__.prepareAnalysis(h.ctx.chatId),false);
    await h.start();
    await h.handlers.get('message_sent')(1);
    await h.generate();
    assert.equal(h.requests.length,0);
    assert.deepEqual(h.facts(),[]);
    assert.equal(h.graph.coveredFloors.size,0);
    const packet={type:'normal',messages:[{role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
        {role:'assistant',__taFloor:0,content:alternative}, {role:'user',__taFloor:1,content:player().mes}]};
    await h.handlers.get('chat_completion_settings_ready')(packet);
    assert.ok(packet.messages.length);
    assert.equal(stopped,0);
    h.ctx.chat.push(row(inline(reply)));
    await h.receive(2);
    await h.handlers.get('generation_ended')();
    assert.deepEqual(h.facts(),[alternative,reply]);
    assert.equal(h.requests.length,1);
    assert.match(h.requests[0].messages[1].content,/银钥匙/);
    assert.doesNotMatch(h.requests[0].messages[1].content,/铜钥匙|账本|然后呢/);
    assert.ok(h.graph.coveredFloors.has(0));
    assert.equal(h.wandActions.getLogs().entries.filter(e=>e.opType==='ingest' && e.floor===0).length,1);
});

test('宿主漏发收楼或发送通知时，重试和重载后仍只在首次收到回复时处理内联开场', async t => {
    const h = await setup(t,()=>answer(opening));
    h.ctx.chat[0]=row(inline(alternative),1);
    await h.handlers.get('chat_changed')();
    await h.generate('quiet');
    assert.equal(h.graph.events.size,0);
    h.ctx.chat.push(player());
    await h.generate();
    assert.deepEqual(h.facts(),[]);
    h.handlers.get('generation_stopped')();
    await h.generate();
    await h.handlers.get('generation_ended')();
    await h.handlers.get('chat_changed')();
    await h.generate();
    assert.deepEqual(h.facts(),[]);
    h.ctx.chat.push(row('她点头。'));
    await h.handlers.get('generation_ended')();
    await h.drain();
    assert.deepEqual(h.facts(),[alternative]);
    await h.receive(2);
    assert.deepEqual(h.facts(),[alternative]);
    assert.equal(h.requests.length,0);
    assert.equal(h.wandActions.getLogs().entries.filter(e=>e.opType==='ingest').length,1);
});

test('角色卡正则移除开场选择器后可以首发，准备过程中另选开场仍会拦截', async t => {
    const h=await setup(t,()=>answer(alternative));
    enableWindow(h);
    h.ctx.chat[0]={...row('<div>选择开场白</div>'+alternative,1),extra:{},send_date:1234};
    await h.receive(0,'swiped');
    await h.start();
    const play=async()=>{
        const copy=structuredClone(h.ctx.chat);
        copy[0].mes=alternative;
        await h.env.epistemicGraphInterceptor(copy,8192,assert.fail,'normal');
        return {type:'normal',messages:[{role:'system',content:'<ta_rule_core>开场</ta_rule_core>'},
            {role:'assistant',__taFloor:0,content:alternative},{role:'user',__taFloor:1,content:player().mes}]};
    };
    const packet=await play();
    await h.handlers.get('chat_completion_settings_ready')(packet);
    assert.ok(packet.messages.length);
    assert.equal(h.warnings.length,0);
    const stale=await play();
    h.ctx.chat[0]=row(opening);
    await h.handlers.get('chat_completion_settings_ready')(stale);
    assert.equal(stale.messages.length,0);
    assert.match(h.warnings[0],/切换了开场白/);
});

test('首发和收楼不等副接口，联动分析等待收尾，开场失败不丢本轮，手动重试可恢复', {timeout:5000}, async t => {
    const response=Promise.withResolvers(), started=Promise.withResolvers();
    const h=await setup(t,(_,n)=>{
        if(n===1){started.resolve();return response.promise;}
        return answer(opening);
    });
    await h.start();
    await h.generate();
    assert.equal(h.requests.length,0);
    h.ctx.chat.push(row(inline(reply)));
    await h.handlers.get('message_received')(2);
    await started.promise;
    await h.handlers.get('message_received')(2);
    await h.handlers.get('generation_ended')();
    assert.deepEqual(h.facts(),[reply],'第 2 楼内联在开场接口返回前已保存');
    let done=false;
    const ready=h.env.window.__haroMemory__.prepareAnalysis(h.ctx.chatId).then(ok=>{done=true;return ok;});
    await flush();
    assert.equal(done,false);
    response.resolve(Response.json({error:{}},{status:429}));
    await h.drain();
    assert.equal(await ready,true);
    assert.deepEqual(h.facts(),[reply]);
    assert.equal(h.requests.length,1);
    assert.equal(h.failures()[0]?.floor,0);
    assert.equal(h.warnings.length,0);
    assert.match(h.logs()[0].summary,/429/);
    h.ctx.chat.push(player());
    await h.generate();
    assert.equal(h.requests.length,1);
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.deepEqual(h.facts().sort(),[opening,reply].sort());
    assert.equal(h.failures().length,0);
});

test('首发后删除用户消息回到选择阶段，会取消旧提取，换页不自动重启', {timeout:5000}, async t => {
    const response=Promise.withResolvers(), started=Promise.withResolvers();
    const h=await setup(t,(_,n,signal)=>{
        if (n===1) {started.resolve(signal);return response.promise;}
        return answer(alternative);
    });
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(1);
    h.ctx.chat.push(row('她点头。'));
    await h.handlers.get('message_received')(2);
    const signal=await started.promise;
    h.ctx.chat.splice(1);
    await h.handlers.get('message_deleted')(1);
    assert.ok(signal.aborted);
    response.resolve(answer(opening));
    await h.drain();
    const count=h.wandActions.getLogs().entries.length;
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.deepEqual(h.facts(),[]);
    assert.equal(h.requests.length,1);
    assert.equal(h.wandActions.getLogs().entries.length,count);
    await h.play();
    assert.equal(h.requests.length,2);
    assert.deepEqual(h.facts(),[alternative]);
});

test('流式失败占位、空楼、系统和工具消息不触发开场，不会提前消耗回复回执', async t => {
    const h=await setup(t,()=>answer(opening));
    await h.start();
    await h.generate();
    for (const invalid of [row('   '),row('...'),{...row('占位'),is_system:true},
        {...row('工具'),extra:{tool_invocations:[{}]}}]) {
        h.ctx.chat[2]=invalid;
        await h.receive(2);
        assert.equal(h.requests.length,0);
        assert.equal(h.graph.events.size,0);
    }
    h.ctx.chat[2]=row(inline(reply));
    await h.handlers.get('generation_ended')();
    await h.drain();
    assert.deepEqual(h.facts(),[opening,reply]);
    assert.equal(h.requests.length,1);
});

test('三红忙时开场和首条回复一起等待，恢复后两个副接口只按顺序各发一次', {timeout:5000}, async t => {
    const started=Promise.withResolvers(), response=Promise.withResolvers();
    const h=await setup(t,(_,n)=>{
        if (n===1) { started.resolve();return response.promise; }
        return answer(reply);
    });
    await h.start();
    await h.generate();
    h.env.__taBridge__.busy=true;
    h.ctx.chat.push(row('<ta_zh>'+reply+'</ta_zh>'));
    await h.receive(2);
    assert.equal(h.requests.length,0);
    assert.deepEqual(h.facts(),[]);
    h.env.__taBridge__.busy=false;
    const ready=h.env.window.__haroMemory__.prepareAnalysis(h.ctx.chatId);
    await started.promise;
    await h.handlers.get('generation_ended')();
    await h.handlers.get('message_received')(2);
    assert.equal(h.requests.length,1);
    assert.match(h.requests[0].messages[1].content,/铜钥匙/);
    assert.doesNotMatch(h.requests[0].messages[1].content,/账本|然后呢/);
    response.resolve(answer(opening));
    await h.drain();
    assert.equal(await ready,true);
    assert.deepEqual(h.facts(),[opening,reply]);
    assert.equal(h.requests.length,2);
    assert.match(h.requests[1].messages[1].content,/账本/);
    assert.match(h.requests[1].messages[1].content,/然后呢/);
});

test('开场建图期间切聊，旧结果不串入新聊天，切回后按指纹恢复内联回复', {timeout:5000}, async t => {
    const started=Promise.withResolvers(), response=Promise.withResolvers();
    const h=await setup(t,(_,n,signal)=>{
        if (n===1) {started.resolve(signal);return response.promise;}
        return answer(opening);
    });
    const storage=vm.runInNewContext('storage',h.env);
    const saved=new Map();
    t.mock.method(storage,'saveGraphWithUid',async(id,uid,data)=>{saved.set(id,structuredClone(data));return true;});
    t.mock.method(storage,'loadGraph',async id=>structuredClone(saved.get(id)));
    await h.start();
    await h.generate();
    h.ctx.chat.push(row(inline(reply)));
    await h.handlers.get('message_received')(2);
    const signal=await started.promise;
    const old={chatId:h.ctx.chatId,chat:h.ctx.chat,chatMetadata:h.ctx.chatMetadata};
    const marker=saved.get(old.chatId)._pendingRealtime;
    assert.equal(marker[0]?.floor,0);
    assert.equal(marker[0]?.afterOpening,undefined);
    assert.ok(saved.get(old.chatId).facts.some(([,f])=>f.content===reply),'内联回复应独立持久化');
    assert.doesNotMatch(JSON.stringify(marker),/账本|铜钥匙|然后呢/);
    Object.assign(h.ctx,{chatId:'different',chat:[row(alternative)],chatMetadata:{}});
    await h.handlers.get('chat_changed')();
    assert.ok(signal.aborted);
    response.resolve(answer(opening));
    await flush();
    assert.deepEqual(h.facts(),[]);
    Object.assign(h.ctx,old);
    await h.handlers.get('chat_changed')();
    await h.drain();
    assert.deepEqual(h.facts(),[opening,reply]);
    assert.equal(saved.get(old.chatId)._pendingRealtime.length,0);
    await h.handlers.get('chat_changed')();
    await h.drain();
    assert.equal(h.requests.length,2);
    assert.deepEqual(h.facts(),[opening,reply]);
});

test('开场提取期间首条回复换页并编辑，先存最终版本再补开场', {timeout:5000}, async t => {
    const started=Promise.withResolvers(), response=Promise.withResolvers();
    const h=await setup(t,()=>{started.resolve();return response.promise;});
    await h.start();
    await h.generate();
    h.ctx.chat.push(row(inline(reply)));
    await h.handlers.get('message_received')(2);
    await started.promise;
    h.ctx.chat[2]=row(inline('沈星打开了门。'),1);
    await h.handlers.get('message_swiped')(2);
    h.ctx.chat[2].mes=inline(alternative);
    await h.handlers.get('message_edited')(2);
    assert.deepEqual(h.facts(),[alternative]);
    response.resolve(answer(opening));
    await h.drain();
    assert.deepEqual(h.facts(),[opening,alternative]);
    assert.equal(h.requests.length,1);
});

test('宿主仅通知新回复时也先处理选定开场，保留后续楼的缺段拦截', async t => {
    const h=await setup(t,()=>answer(alternative));
    enableWindow(h);
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.equal(h.requests.length,0);
    h.ctx.chat.push(player(),row(inline(reply)));
    await h.receive(2);
    assert.deepEqual(h.facts(),[alternative,reply]);
    h.ctx.chat.push(player());
    await h.generate();
    const packet={type:'normal', messages:[{role:'system',content:'<ta_rule_core>正文</ta_rule_core>'},
        {role:'assistant',__taFloor:2,content:'另一条分支的正文'}, {role:'user',__taFloor:3,content:player().mes}]};
    await h.handlers.get('chat_completion_settings_ready')(packet);
    assert.equal(packet.messages.length,0);
    assert.match(h.warnings.at(-1),/#2 楼.*有缺段/);
    assert.equal(h.requests.length,1);
});

test('开局首发后仍能修改已使用的分支，完整内联的后续楼不调用副接口', async t => {
    const h = await setup(t, (body,n) => body.max_tokens < 2000
        ? ok('', 'length', {reasoning_content:'...'})
        : answer(n === 1 ? opening : alternative));
    await h.play();
    assert.deepEqual(h.facts(), [opening]);
    assert.equal(h.requests.length,1);
    const wire = h.requests[0];
    assert.equal(wire.max_tokens,4096);
    assert.match(wire.messages[0].content,/开场白/);
    assert.ok(wire.messages[1].content.includes(opening));
    assert.doesNotMatch(wire.messages[1].content,/错误摘要|私密内容|本轮玩家输入/);
    assert.deepEqual([...h.graph.coveredFloors.keys()],[0]);
    await h.receive();
    h.ctx.chat[0] = row('<ta_zh>'+alternative+'</ta_zh>',1);
    await h.receive(0,'swiped');
    assert.deepEqual(h.facts(),[alternative]);
    h.ctx.chat.push(player(),row(inline(reply)));
    await h.receive(4);
    assert.deepEqual(h.facts(),[alternative,reply]);
    assert.equal(h.requests.length,2);
    assert.equal(h.warnings.length,0);
    assert.equal(h.failures().length,0);
});

const secret = 'private-response-example';
test('兼容接口将推理夹在可见内容中时，只解析最终建图结果', async t => {
    const draft = '{"facts":[],"grants":[],"noNewFacts":true}';
    const h = await setup(t,(_,n)=>ok(n===1
        ? '<think>'+draft+'</think>\n'+JSON.stringify(payload(opening))
        : [{type:'reasoning',text:draft},{type:'text',text:JSON.stringify(payload(alternative))}]));
    await h.play();
    assert.deepEqual(h.facts(),[opening]);
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.deepEqual(h.facts(),[alternative]);
    assert.equal(h.requests.length,2);
    assert.equal(h.failures().length,0);
});

for (const [label, response, reason] of [
    ['截断返回中看似完整的空回执',()=>ok('{"facts":[],"grants":[],"noNewFacts":true}', 'length'),/达到上限/],
    ['只返回思考',()=>ok('', 'stop', {reasoning_content:secret}),/只返回了思考/],
    ['思考标签缺尾',()=>ok('<think>'+JSON.stringify(payload(opening))),/只返回了思考/],
    ['能力条件损坏',()=>ok(JSON.stringify({facts:[{content:opening,requiresAbilities:'读心'}]})),/无法解析/],
    ['空文本',()=>ok(''),/未返回文本/],
    ['拒答',()=>ok('', 'content_filter',{refusal:secret}),/拒绝生成/],
    ['文本缺少合法增量',()=>ok(secret),/无法解析/],
    ['非 JSON 网关响应',()=>new Response(secret),/响应格式错误/],
    ['未授权',()=>Response.json({error:{message:secret}}, {status:401}),/401.*密钥/],
    ['限流',()=>Response.json({error:{message:secret}}, {status:429}),/429.*限流/],
    ['HTTP 成功但返回错误',()=>Response.json({error:{status:503,message:secret}}),/503.*服务/],
    ['网络故障',()=>{throw new TypeError('Failed to fetch '+secret);},/网络和跨域/],
    ['超时',()=>{throw Error('timeout '+secret);},/请求超时/]
]) {
    test('开场副接口异常 · '+label+'，仅显示安全原因，手动重试恢复且不重复', async t => {
        const h=await setup(t,(body,n)=>n === 1 ? response() : answer(opening));
        await h.play();
        const failure=h.failures()[0];
        assert.equal(failure?.floor,0);
        assert.match(failure.reason,reason);
        assert.equal(h.warnings.length,0);
        assert.equal(h.logs()[0]?.floor,0);
        assert.equal(h.logs()[0]?.summary,failure.reason);
        assert.doesNotMatch(JSON.stringify([h.failures(),h.warnings,h.logs()]),
            /private-response|private-test-key|provider\.invalid|铜钥匙|错误摘要/);
        assert.equal(h.graph.events.size,0);
        assert.equal(h.graph.coveredFloors.size,0);
        assert.equal(h.requests.length,1);
        assert.equal(h.wandActions.retrySilentFailures(),1);
        assert.equal(h.wandActions.retrySilentFailures(),0);
        await h.drain();
        assert.deepEqual(h.facts(),[opening]);
        assert.equal(h.failures().length,0);
        assert.equal(h.requests.length,2);
    });
}

test('开场写入异常与请求失败分开报告，不会把未保存的楼标为成功', async t=>{
    const h=await setup(t,()=>answer(opening));
    const stub=t.mock.method(h.graph,'ingestEvent', async()=>{throw Error('Failed to fetch '+secret);});
    h.env.console={...console,error(){}};
    await h.play();
    assert.match(h.failures()[0].reason,/本地图谱写入失败/);
    assert.equal(h.graph.coveredFloors.size,0);
    assert.doesNotMatch(h.warnings.join(""),/网络|private-response/);
    stub.mock.restore();
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.deepEqual(h.facts(),[opening]);
    assert.equal(h.failures().length,0);
});

test('开场保存异常保留错误提示且不重复写入，手动重试后没有重复事实',async t=>{
    const h=await setup(t,()=>answer(opening));
    h.env.console={...console,error(){}};
    const storage=vm.runInNewContext('storage',h.env);
    let writes=0;
    t.mock.method(storage,'saveGraphWithUid',async(_,uid,data)=>{
        if(data.facts.length && ++writes===1) throw Error(secret);
        return true;
    });
    await h.play();
    assert.equal(writes,1);
    assert.match(h.failures()[0].reason,/本地图谱保存失败/);
    assert.doesNotMatch(JSON.stringify(h.logs()),/private-response/);
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.equal(writes,2);
    assert.equal(h.failures().length,0);
    assert.deepEqual(h.facts(),[opening]);
});

test('切换开场白会取消旧请求，晚到的错误不覆盖新分支或触发重试', {timeout:5000}, async t=>{
    const first=Promise.withResolvers(), started=Promise.withResolvers();
    const h=await setup(t,(_,n,signal)=>{
        if(n===1){ started.resolve(signal);return first.promise; }
        return answer(alternative);
    });
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(1);
    h.ctx.chat.push(row('她点头。'));
    await h.handlers.get('message_received')(2);
    const signal=await started.promise;
    h.ctx.chat[0]=row(alternative,1);
    await h.receive(0,'swiped');
    assert.ok(signal.aborted);
    first.resolve(Response.json({error:{message:secret}},{status:403}));
    await h.drain();
    assert.deepEqual(h.facts(),[alternative]);
    assert.equal(h.warnings.length,0);
    assert.equal(h.logs().length,0);
    assert.equal(h.wandActions.retrySilentFailures(),0);
});

test('开场局部补缺被截断时保留已核实的事实，重试只补缺项',async t=>{
    const second = '陆离交出了账本。';
    const h=await setup(t,(_,n)=>{
        if(n===1) return answer(opening);
        if(n===2) return ok('', 'length');
        return ok(JSON.stringify({
            present:['陆离'],facts:[{id:'f2',content:second,quote:second}],
            grants:[{npcId:'陆离',factId:'f2',sourceType:'ACTOR',quote:second}]
        }));
    });
    h.ctx.chat[0]=row(opening+second);
    await h.play();
    assert.deepEqual(h.facts(),[opening]);
    const original=[...h.graph.facts.keys()][0];
    assert.equal(h.graph.coveredFloors.has(0),false);
    assert.match(h.failures()[0]?.reason,/局部补缺.*上限/);
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.equal(h.requests.length,3);
    assert.match(h.requests[2].messages[0].content,/仅补指定缺项/);
    assert.ok(h.graph.facts.has(original));
    assert.deepEqual(h.facts(),[opening,second]);
    assert.equal(h.failures().length,0);
    assert.ok(h.graph.coveredFloors.has(0));
});

test('开场诊断记录实际预算、模型、用量和失败阶段，手动重试以新上限独立记录',async t=>{
    const h=await setup(t,(body,n)=>n===1?Response.json({
        choices:[{finish_reason:'length',message:{content:'',reasoning_content:secret}}],
        usage:{prompt_tokens:2055,completion_tokens:4096,completion_tokens_details:{reasoning_tokens:4096}}
    }):answer(opening));
    await h.play();
    const info=h.logs()[0]?.stats?.diagnostics;
    for (const term of ['整楼提取','接口响应','fixture','上限 4096','HTTP 200','结束原因 length','输入 2055','输出 4096','其中思考 4096','耗时','1/1']) {
        assert.ok(info.includes(term),term);
    }
    assert.doesNotMatch(info,/private-response|铜钥匙|private-test-key|provider\.invalid/);
    h.env.getSettings().summaryApi.maxOutputTokens=8192;
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.deepEqual(h.requests.map(r=>r.max_tokens),[4096,8192]);
    const success=h.wandActions.getLogs().entries.find(e=>e.opType==='ingest');
    const detail=success?.stats?.diagnostics;
    assert.match(detail,/手动重试/);
    assert.match(detail,/上限 8192.*自定义/);
    assert.match(detail,/写入 1 条事实/);
    assert.match(detail,/未取得 token 用量/);
    assert.doesNotMatch(detail,/铜钥匙|private-test-key|provider\.invalid/);
    assert.equal(h.logs()[0].stats.diagnostics,info);
});

test('接口错误只带允许的参数和错误码，杜绝回显地址、密钥、任意服务端文字',async t=>{
    const h=await setup(t,()=>Response.json({error:{code:'unsupported_parameter',param:'max_tokens',message:secret}},
        {status:400}));
    h.env.getSettings().summaryApi.model='private-test-key';
    await h.play();
    const info=h.logs()[0].stats.diagnostics;
    assert.match(info,/HTTP 400.*unsupported_parameter.*max_tokens/);
    assert.doesNotMatch(info,/private-response|private-test-key|provider\.invalid/);
});

test('长开场同一次提取只写一份诊断，保留各段用量与部分失败，不算全楼完成',async t=>{
    const h=await setup(t,(_,n)=>n===1?answer(opening):Response.json({error:{message:secret}},
        {status:429,headers:{'Retry-After':'3'}}));
    h.ctx.chat[0]=row(opening+'远处的落日。'.repeat(800));
    await h.play();
    const records=h.wandActions.getLogs().entries.filter(e=>e.stats?.diagnostics);
    assert.equal(records.length,1);
    const info=records[0].stats.diagnostics;
    assert.match(info,/提取不完整/);
    assert.match(info,/1\/2 段[\s\S]+2\/2 段[\s\S]+429.*等待 3 秒/);
    assert.doesNotMatch(info,/private-response|落日|铜钥匙/);
    assert.ok(h.graph.facts.size);
    assert.equal(h.graph.coveredFloors.has(0),false);
});

test('连接测试记录本次草稿上限，错误诊断不保存服务商返回的私有内容，测试不覆盖当前配置',async t=>{
    const h=await setup(t,(_,n)=>n===1?Response.json({error:{message:secret}},{status:401}):ok('ok'));
    const config={...h.env.getSettings().summaryApi,maxOutputTokens:'7168'};
    await assert.rejects(h.wandActions.testApi('summary', config),/401/);
    const failure=h.wandActions.getLogs().entries[0];
    assert.equal(failure.opType,'api_failed');
    assert.match(failure.summary,/401.*密钥/);
    assert.match(failure.stats.diagnostics,/上限 7168/);
    assert.doesNotMatch(JSON.stringify(failure),/private-response|private-test-key|provider\.invalid/);
    await h.wandActions.testApi('summary', config);
    const success=h.wandActions.getLogs().entries[0];
    assert.equal(success.opType,'api_request');
    assert.equal(success.title,'建图与纪要主接口测试');
    assert.match(success.stats.diagnostics,/HTTP 200/);
    assert.deepEqual(h.requests.map(r=>r.max_tokens),[7168,7168]);
    assert.equal(h.env.getSettings().summaryApi.maxOutputTokens,undefined);
});

test('开场、手动重试、后续后台建图和连接测试使用各自的思考参数，正文请求保持原样',async t=>{
    const h=await setup(t,(_,n)=>n===1?ok('', 'length'):answer(n===2?opening:reply));
    const api=h.env.getSettings().summaryApi;
    Object.assign(api,{model:'qwen3',disableThinking:true});
    await h.play();
    assert.equal(h.requests[0].enable_thinking,false);
    assert.match(h.logs()[0].stats.diagnostics,/请求关闭思考.*enable_thinking/);
    api.thinkingParam='thinking';
    assert.equal(h.wandActions.retrySilentFailures(),1);
    await h.drain();
    assert.deepEqual(h.requests[1].thinking,{type:'disabled'});
    h.ctx.chat.push(player());
    await h.generate();
    const story={type:'normal',messages:[{role:'user',content:player().mes}],thinking:{type:'enabled'}};
    await h.handlers.get('chat_completion_settings_ready')(story);
    assert.deepEqual(story.thinking,{type:'enabled'});
    assert.equal(story.enable_thinking,undefined);
    h.ctx.chat.push(row('<ta_zh>'+reply+'</ta_zh>'));
    await h.receive(4);
    assert.deepEqual(h.requests[2].thinking,{type:'disabled'});
    await h.wandActions.testApi('summary', {...api,thinkingParam:'reasoning_effort'});
    assert.equal(h.requests[3].reasoning_effort,'none');
    assert.equal(h.requests[3].thinking,undefined);
    assert.equal(h.requests.length,4);
    assert.equal(api.thinkingParam,'thinking');
});

test('开场保存、排队与提取期间，MVU/脚本原地改写第2楼元数据标签不吞掉第2楼建图', {timeout:5000}, async t => {
    const started2 = Promise.withResolvers(), release2 = Promise.withResolvers();
    let reqNo = 0;
    const h = await setup(t, (body) => {
        reqNo++;
        const user = body.messages[1]?.content || '';
        if (user.includes('当前楼层：第 0 楼')) return answer(opening);
        started2.resolve();
        return release2.promise.then(() => answer(reply));
    });
    const storage = vm.runInNewContext('storage', h.env);
    const origSave = storage.saveGraphWithUid.bind(storage);
    let mutatedOnOpeningSave = false;
    t.mock.method(storage, 'saveGraphWithUid', async (...args) => {
        // 模拟 TRANS-AM/MVU 在 #0 保存期间原地改写 #2（无 MESSAGE_EDITED 事件）
        if (!mutatedOnOpeningSave && h.ctx.chat[2]) {
            mutatedOnOpeningSave = true;
            h.ctx.chat[2].mes = '<ta_zh>' + reply + '</ta_zh><ta_status>{"step":1}</ta_status>';
        }
        return origSave(...args);
    });
    await h.start();
    await h.generate();
    h.ctx.chat.push(row('<ta_zh>' + reply + '</ta_zh><UpdateVariable>hp=100</UpdateVariable>'));
    const p = h.handlers.get('message_received')(2);
    await started2.promise;
    // 模拟 #2 提取请求在途期间 MVU 再次原地移除非正文状态标签（正文 prose 保持一致）
    h.ctx.chat[2].mes = '<ta_zh>' + reply + '</ta_zh>';
    release2.resolve();
    await p;
    await h.drain();
    assert.equal(reqNo, 2, '第 0 楼与第 2 楼应各提取一次');
    assert.deepEqual(h.facts(), [opening, reply], '第 2 楼不能被原地脚本改写静默吞掉');
    assert.equal(h.graph.isCoveredFloor(2, h.ctx.chat[2], h.ctx.chat), true);
});

test('正文含 Markdown 强调与标点变体时引文规范化保留真实事实，仍拦截编造与私密面板引文并写入诊断', async t => {
    const mdOpening = '**武玄霜**冷声道：“宗门令牌已封存……”<ta_inner>私密内容：秘宝藏在后山。</ta_inner>';
    const softQuote = '武玄霜冷声道：「宗门令牌已封存...」';
    const h = await setup(t, () => ok(JSON.stringify({
        present: ['武玄霜'],
        userPresent: [],
        facts: [
            { id: 'f1', content: '武玄霜称宗门令牌已封存', quote: softQuote },
            { id: 'f2', content: '武玄霜赠予了飞剑', quote: '武玄霜赠予了飞剑' },
            { id: 'f3', content: '秘宝藏在后山', quote: '秘宝藏在后山' }
        ],
        grants: [
            { npcId: '武玄霜', factId: 'f1', sourceType: 'ACTOR', quote: softQuote },
            { npcId: '武玄霜', factId: 'f2', sourceType: 'ACTOR', quote: '武玄霜赠予了飞剑' },
            { npcId: '武玄霜', factId: 'f3', sourceType: 'ACTOR', quote: '秘宝藏在后山' }
        ]
    })));
    h.ctx.chat[0] = row(mdOpening);
    await h.play();
    assert.deepEqual(h.facts(), ['武玄霜称宗门令牌已封存']);
    const [fid] = h.graph.facts.keys();
    assert.equal(h.graph.knowledgeAt('武玄霜', fid)?.sourceType, 'ACTOR');
    const ingestLog = h.wandActions.getLogs().entries.find(e => e.opType === 'ingest' && e.floor === 0);
    assert.ok(ingestLog);
    assert.match(ingestLog.summary, /写入 1 条事实/);
    assert.match(ingestLog.summary, /过滤原句不符事实 2 条/);
    assert.match(ingestLog.stats.diagnostics, /过滤原句不符事实 2 条/);
});
