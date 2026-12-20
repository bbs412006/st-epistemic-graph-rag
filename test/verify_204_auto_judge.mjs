import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import vm from 'node:vm';
import {bootHarness} from './host_fixture.mjs';
import {createMemoryLogStore} from '../memory_logs.js';
import {floorStamp} from '../backfill.js';
import * as lore from '../lore_profile_sync.js';

const npc = '沈星';
const line = '沈星把钥匙交给了船长。';
const user = () => ({is_user:true, name:'林舟', mes:'钥匙呢？'});
const answer = (text=line) => ({is_user:false, name:npc, swipe_id:0,
    mes:'<ta_plan>隐藏计划</ta_plan><ta_zh>'+text+'</ta_zh><ta_record>原小结</ta_record>'});
const rating = JSON.stringify({overallScore:4, verdict:'good', itemVerdicts:[{id:'f1',mark:'noise'}]});

async function fixture() {
    const h = await bootHarness({chatId:'judge-flow', chat:[user()]});
    const {idxSandbox: env, handlers, ctx, graph, wandActions:ui} = h;
    const calls = [], timers = new Map();
    const model = {reply:()=>rating};
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    Object.assign(env, lore, {
        refreshMemoryPanel(){},
        setTimeout(fn,ms){ const id={ms}; timers.set(id,fn); return id; },
        clearTimeout(id){timers.delete(id);},
        async generateSummary(cfg,opts) {
            calls.push({model:cfg.model, ...opts});
            return model.reply(cfg,opts);
        }
    });
    const settings = env.getSettings();
    Object.assign(settings, {
        autoJudgeRecall:true, autoApplyJudgeFeedback:true, autoSeedProfileFromLore:false,
        autoHideCoveredFloors:false, realtimeBuildMode:'inline', includeTags:'<ta_zh>',
        speakerMode:'manual', activeSpeaker:npc,
        summaryApi:{mode:'openai-compatible',model:'build',baseUrl:'https://build.invalid/v1'},
        analysisApi:{mode:'openai-compatible',model:'score',baseUrl:'https://score.invalid/v1'}
    });
    h.taBridgeObj.presetVersion='1.6.0.18';
    graph.registerNpc(npc);
    const prepare = async () => {
        if (!ctx.chat.at(-1)?.is_user) ctx.chat.push(user());
        await env.epistemicGraphInterceptor(structuredClone(ctx.chat),8192,assert.fail,'normal');
    };
    const receive = async (msg=answer(),type) => {
        const index=ctx.chat.push(msg)-1;
        await handlers.get('message_received')(index,type);
        await handlers.get('generation_ended')();
        await flush();
        return msg;
    };
    const settle = async () => {
        await flush();
        await vm.runInNewContext('jobState.silentExtractChain',env);
        await flush();
    };
    const fire = async ms => {
        const id=[...timers.keys()].find(t=>t.ms===ms);
        assert.ok(id,'未找到 '+ms+' ms 的定时器');
        const fn=timers.get(id);
        timers.delete(id);
        fn();
        await flush();
    };
    const logs=()=>ui.getLogs().entries.filter(e=>e.kind==='recall');
    const codes=()=>ui.getLogs().timeline.map(r=>r.code).reverse();
    const stage=(kind='summary')=>env.window.__haroMemory__.beginLinkedStage(kind,ctx.chatId,ctx.chat.length);
    return {...h,env,ui,model,calls,prepare,receive,settle,settings,timers,fire,logs,codes,stage};
}

test('连续多轮有类型收楼与结束事件只评分一次，归档和 RUBY 期间改写摘要不误判分支',async()=>{
    const h=await fixture();
    for (let i=0;i<4;i++) {
        await h.prepare();
        const summary=h.stage(), ruby=h.stage('ruby');
        const reply=await h.receive(answer(line+i),'normal');
        assert.equal(h.calls.length,i);
        assert.equal(h.logs()[0].autoJudgeStatus,'judgeLinked');
        summary.close('skip');
        await flush();
        assert.equal(h.calls.length,i);
        reply.mes=reply.mes.replace('原小结','新小结').replaceAll('ta_','tw32ab_');
        ruby.close('done');
        await h.settle();
        assert.equal(h.calls.length,i+1);
        assert.equal(h.calls[i].model,'score');
        assert.equal(h.calls[i].kind,'analysis');
        assert.match(h.calls[i].prompt, /\[ASSISTANT_REPLY\]/);
        assert.ok(h.calls[i].prompt.includes(line+i));
        assert.doesNotMatch(h.calls[i].prompt,/新小结|隐藏计划/);
        assert.equal(h.logs()[0].aiEval?.status,'done');
        assert.equal(h.logs()[0].autoJudgeStatus,undefined);
        assert.equal(h.ui.getState().recallJudge.deferredCount,0);
    }
    assert.equal(h.ui.getLogs().summary.ratedCount,4);
});

test('等待评分接口时改写状态栏，正文证据一致，评分和反馈各保存一次',async()=>{
    const h=await fixture(), promise=Promise.withResolvers();
    const origin=answer('沈星把钥匙放在书桌上。');
    h.ctx.chat.unshift(origin);
    await h.graph.ingestEvent({
        event:{id:'start',messageId:0,participants:[npc],floorStamp:floorStamp(origin)},
        facts:[{id:'key',shortId:'f1',content:'沈星把钥匙放在书桌上。',entities:[npc,'钥匙']}],
        epistemicGrants:[{npcId:npc,factId:'key',sourceType:'ACTOR'}]
    },{skipEmbedding:true});
    h.model.reply=()=>promise.promise;
    await h.prepare();
    const claim=h.ui.getLogs().entries.find(e=>e.kind==='recall');
    const prompts=vm.runInNewContext('promptState.lastInterceptorSnapshot',h.env);
    await h.handlers.get('chat_completion_settings_ready')({type:'normal',messages:[
        {role:'system',content:prompts?.injectedMemoryText || claim.promptPreview},
        {role:'user',content:h.ctx.chat.at(-1).mes,__taFloor:1}
    ]});
    const row=await h.receive();
    const log=h.logs()[0];
    assert.equal(log.deliveryStatus,'sent');
    assert.equal(log.aiEval?.status,'pending');
    row.mes+='<ta_hub>{"changed":true}</ta_hub>';
    promise.resolve(rating);
    await h.settle();
    assert.equal(h.logs()[0].aiEval?.overallScore,4);
    assert.equal(h.graph.knowledgeEdges.get(npc).get('key').noiseCount,1);
    await h.ui.applyJudgeFeedbackForLog(log.id);
    assert.equal(h.graph.knowledgeEdges.get(npc).get('key').noiseCount,1);
    assert.equal(h.logs()[0].replyStamp,log.replyStamp,'不得篡改原始回执');
});

for(const [reason,change] of [
    ['改正文',(_h,row)=>{row.mes=row.mes.replace('船长','码头工人');}],
    ['同文换页',(_h,row)=>{row.swipe_id=1;}],
    ['更换说话人',(_h,row)=>{row.name='陆离';}],
    ['修改用户输入',h=>{h.ctx.chat[0].mes='换个问题';}],
    ['删楼',h=>{h.ctx.chat.pop();}]
]){
    test(reason+'在请求前或返回时均应丢弃过期评分',async()=>{
        for (const started of [false,true]) {
            const h=await fixture(), promise=Promise.withResolvers();
            h.model.reply=()=>promise.promise;
            await h.prepare();
            const hold=h.stage();
            const row=await h.receive();
            if (started) {hold.close('done'); await flush();}
            change(h,row);
            hold.close('done');
            promise.resolve(rating);
            await h.settle();
            assert.equal(h.calls.length,Number(started));
            assert.equal(h.logs()[0].aiEval,null);
            assert.equal(h.logs()[0].autoJudgeStatus,'judgeStale');
            assert.equal(h.graph.judgeFeedback.size,0);
        }
    });
}

test('空闲通知丢失仍会恢复，队首过期不饿死下一轮，建图先于评分',async()=>{
    const h=await fixture();
    h.taBridgeObj.busy=true;
    h.model.reply=cfg=>cfg.model==='score'?rating:JSON.stringify({present:[npc],facts:[{id:'key',content:line,quote:line}],
        grants:[{npcId:npc,factId:'key',sourceType:'ACTOR',quote:line}]});
    await h.prepare();
    const old=await h.receive();
    old.swipe_id=1;
    h.settings.realtimeBuildMode='hybrid';
    await h.prepare();
    await h.receive();
    assert.equal(h.calls.length,0);
    assert.equal(h.ui.getState().recallJudge.deferredCount,2);
    h.taBridgeObj.busy=false;
    await h.fire(1000);
    await h.settle();
    assert.deepEqual(h.calls.map(x=>x.model),['build','score']);
    assert.equal(h.logs()[1].autoJudgeStatus,'judgeStale');
    assert.equal(h.logs()[0].aiEval?.status,'done');
    assert.equal(h.ui.getState().recallJudge.deferredCount,0);
    assert.ok(![...h.timers.keys()].some(t=>t.ms===1000));
});

test('建图接口失败后仍允许独立分析接口评分，复用被暂停的建图连接则明确提示',async()=>{
    for(const inherit of [false,true]) {
        const h=await fixture();
        h.settings.realtimeBuildMode='hybrid';
        if(inherit)h.settings.analysisApi={mode:'inherit'};
        h.model.reply=cfg=>{
            if(cfg.model==='build')throw Object.assign(Error('unauthorized'),{status:401});
            return rating;
        };
        await h.prepare();
        await h.receive();
        await h.settle();
        assert.deepEqual(h.calls.map(x=>x.model),inherit?['build']:['build','score']);
        assert.ok(h.codes().includes('setup'));
        if(inherit)assert.equal(h.logs()[0].autoJudgeStatus,'judgeHeld');
        else assert.equal(h.logs()[0].aiEval?.status,'done');
    }
});

test('评分超时给出重试入口，迟到结果不覆盖下一轮也不自动重复请求',async()=>{
    const h=await fixture(), late=Promise.withResolvers();
    h.model.reply=()=>late.promise;
    await h.prepare();
    await h.receive();
    await h.fire(120000);
    await h.settle();
    assert.ok(h.calls[0].signal.aborted);
    assert.equal(h.logs()[0].aiEval?.status,'error');
    assert.match(h.logs()[0].aiEval.error,/超时/);
    assert.ok(h.codes().includes('judgeTimeout'));
    h.model.reply=()=>rating;
    await h.prepare();
    await h.receive();
    late.resolve(rating);
    await h.settle();
    assert.equal(h.calls.length,2);
    assert.equal(h.logs()[0].aiEval?.status,'done');
    assert.equal(h.logs()[1].aiEval?.status,'error');
});

test('无效 JSON 进入接口诊断，展示错误但不在时间线泄漏响应',async()=>{
    const h=await fixture();
    h.model.reply=()=>'<private>不可写入</private>';
    await h.prepare();
    await h.receive();
    await h.settle();
    assert.equal(h.logs()[0].aiEval?.status,'error');
    assert.ok(h.ui.getLogs().timeline.find(r=>r.code==='judgeApi')?.issue);
    assert.ok(h.ui.getLogs().entries.some(e=>e.opType==='api_failed' && e.title==='召回评分'));
    assert.doesNotMatch(JSON.stringify(h.ui.getLogs().timeline),/不可写入/);
});

test('暂停恢复、主动关闭和仅可手动使用的主模型都不产生额外自动调用',async()=>{
    const h=await fixture();
    for(const mode of ['resume','main','disable']) {
        h.settings.pauseBackground=true;
        await h.prepare();
        await h.receive();
        assert.equal(h.logs()[0].autoJudgeStatus,'judgePaused');
        if(mode==='main')h.settings.analysisApi={mode:'tavern'};
        if(mode==='disable')await h.ui.saveConfig({autoJudgeRecall:false});
        h.ui.toggleBackground();
        await h.settle();
        assert.equal(h.calls.length,1);
        if(mode==='main')assert.equal(h.logs()[0].autoJudgeStatus,'judgeMain');
        if(mode==='disable')assert.equal(h.logs()[0].autoJudgeStatus,'judgeInterrupted');
    }
});

test('重启后未完成的评分可手动处理，不显示永久等待',()=>{
    const disk=new Map();
    const storage={getItem:k=>disk.get(k),setItem:(k,v)=>disk.set(k,v)};
    const store=createMemoryLogStore({storage});
    const id=store.appendRecall('a',{floor:1}).id;
    store.saveAiEval('a',id,{status:'pending',model:'judge'});
    const entry=createMemoryLogStore({storage}).getEntry('a',id);
    assert.equal(entry.aiEval,null);
    assert.equal(entry.autoJudgeStatus,'judgeInterrupted');
});

test('安卓流式占位先结束时保留回执，随后收到正文才评分',async()=>{
    const h=await fixture();
    h.settings.autoJudgeRecall='true';
    await h.prepare();
    h.ctx.chat.push({...answer(),mes:'...'});
    await h.handlers.get('generation_ended')();
    await h.settle();
    assert.equal(h.calls.length,0);
    h.ctx.chat[1]=answer();
    await h.handlers.get('message_received')(1,'normal');
    await h.settle();
    assert.equal(h.calls.length,1);
    assert.equal(h.logs()[0].aiEval?.status,'done');
    h.settings.autoJudgeRecall='false';
    await h.prepare();
    await h.receive();
    await h.settle();
    assert.equal(h.ui.getState().recallJudge.autoEnabled,false);
    assert.equal(h.calls.length,1);
});

test('长回复即使日志预览相同，中间正文变动也不能评分',async()=>{
    const h=await fixture();
    await h.prepare();
    const hold=h.stage();
    const row=await h.receive(answer('甲'.repeat(5200)+line+'乙'.repeat(5000)));
    assert.ok(!h.logs()[0].replyExcerpt.includes(line));
    assert.ok(h.logs()[0].replyFull.includes(line));
    row.mes=row.mes.replace('船长','水手');
    hold.close('done');
    await h.settle();
    assert.equal(h.calls.length,0);
    assert.equal(h.logs()[0].autoJudgeStatus,'judgeStale');
});

test('关闭自动评分会撤销等待建图的任务，再打开也不会突然给旧楼收费',async()=>{
    const h=await fixture(), pending=Promise.withResolvers();
    h.settings.realtimeBuildMode='hybrid';
    h.model.reply=()=>pending.promise;
    await h.prepare();
    await h.receive();
    assert.equal(h.calls.length,1);
    assert.equal(h.logs()[0].autoJudgeStatus,'judgeQueued');
    await h.ui.saveConfig({autoJudgeRecall:false});
    await h.ui.saveConfig({autoJudgeRecall:true});
    pending.resolve(JSON.stringify({present:[npc],facts:[{id:'key',content:line,quote:line}],
        grants:[{npcId:npc,factId:'key',sourceType:'ACTOR',quote:line}]}));
    await h.settle();
    assert.deepEqual(h.calls.map(x=>x.model),['build']);
    assert.equal(h.logs()[0].autoJudgeStatus,'judgeInterrupted');
});

test('无有效正文不发送评分请求，明确记录原因',async()=>{
    const h=await fixture();
    await h.prepare();
    await h.receive({...answer(),mes:'<ta_record>小结</ta_record>'});
    await h.settle();
    assert.equal(h.calls.length,0);
    assert.equal(h.logs()[0].autoJudgeStatus,'judgeNoBody');
    assert.ok(h.codes().includes('judgeNoBody'));
});
