import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {floorStamp} from '../backfill.js';
import {stripEmbeddingsFromSerialized} from '../backend_sync.js';

const a = '沈星', b = '陆离';
const grade = (mark='noise') => JSON.stringify({
    overallScore:3, verdict:'ok', dimensions:{relevance:4,completeness:2,conciseness:4,boundary:5},
    itemVerdicts:[{id:'f1', mark}, {id:'forged', mark:'noise'}],
    missedCandidates:[{id:'f2'}, {id:'forged'}]
});

// Exercise real recall, scoring, graph storage, and chat/swipe handlers.
// Only the model and storage transport are replaced.
async function setup({feedback=true}={}) {
    const facts = [
        {id:'jade',shortId:'f1',content:'沈星把青铜玉佩藏在书房暗格。',entities:[a,'青铜玉佩','书房']},
        {id:'key',shortId:'f2',content:'沈星把密道铜匙交给老管家保管。',entities:[a,'老管家','密道铜匙']}
    ];
    const chat = [{name:'旁白',is_user:false,mes:facts.map(f=>f.content).join(''),swipe_id:0}];
    const {ctx, graph, idxSandbox:env, wandActions:actions, handlers} = await bootHarness({chatId:'judge-A',chat});
    ctx.saveMetadata = async()=>{};
    Object.assign(env.getSettings(),{
        speakerMode:'manual',activeSpeaker:a,topK:1,autoJudgeRecall:false,autoApplyJudgeFeedback:feedback,
        autoSeedProfileFromLore:false,realtimeBuildMode:'inline',includeTags:'ta_zh'
    });
    const calls = [], prompts = new Map();
    const provider = {run:()=>grade()};
    env.generateSummary = async (_cfg,opts)=>{ calls.push(opts.prompt); return provider.run(); };
    env.setExtensionPrompt = (k,v)=>prompts.set(k,v);
    env.refreshMemoryPanel = ()=>{};
    assert.deepEqual(await graph.ingestEvent({
        event:{id:'seed',messageId:0,participants:[a,b],floorStamp:floorStamp(chat[0])},facts,
        epistemicGrants:[a,b].flatMap(npcId=>facts.map(f=>({npcId,factId:f.id,sourceType:'WITNESS'})))
    },{skipEmbedding:true}),[]);
    chat.push({mes:'青铜玉佩还在书房暗格吗？',name:'林舟',is_user:true,swipe_id:0});
    await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
    await handlers.get('chat_completion_settings_ready')({type:'normal',messages:[
        {role:'system',content:prompts.get('epistemic_graph_rag')},
        {role:'user',content:chat[1].mes,__taFloor:1}
    ]});
    chat.push({name:a,is_user:false,mes:'<ta_zh>旧分支正文，青铜玉佩还在暗格。</ta_zh><ta_record>旧摘要</ta_record>',swipe_id:0});
    await handlers.get('message_received')(2);
    const entry = actions.getLogs().entries.find(e=>e.kind==='recall');
    assert.ok(entry.replyStamp && entry.deliveryStatus === 'sent');
    const edge = (npc,id)=>graph.knowledgeEdges.get(npc).get(id);
    function unchanged(npc=a, noise=0) {
        assert.equal(edge(npc,'jade').noiseCount || 0, noise);
        assert.equal(edge(npc,'key').learnedTriggers?.length || 0,0);
    }
    async function swipe() {
        const m=chat[2];
        m.swipe_id=1;
        m.swipes=[m.mes,'<ta_zh>新分支秘密</ta_zh>'];
        m.mes=m.swipes[1];
        await handlers.get('message_swiped')(2);
    }
    return {ctx,graph,env,handlers,edge,unchanged,swipe,chat,provider,calls,actions,
        judge:()=>actions.judgeRecallLog(entry.id), apply:()=>actions.applyJudgeFeedbackForLog(entry.id)};
}

test('评分反哺按聊天和日志去重，切出再返回、重载轻量备份或本地图谱后仍只应用一次',async()=>{
    const h=await setup();
    const first=await h.judge();
    assert.equal(first.aiEval.missedCandidates.length,1);
    assert.deepEqual(first.aiEval.itemMarks,{jade:'noise'});
    const terms=[...h.edge(a,'key').learnedTriggers];
    assert.ok(terms.length>0);
    h.unchanged(b);
    const prev={...h.ctx};
    Object.assign(h.ctx,{chatId:'judge-B',chat:[],chatMetadata:{}});
    await h.handlers.get('chat_changed')();
    assert.equal(h.graph.judgeFeedback.size,0);
    assert.equal(h.actions.exportRecallLogs({onlyRated:true}).payload.queries.length,0);
    Object.assign(h.ctx,prev);
    await h.handlers.get('chat_changed')();
    for(const data of [h.graph.serialize(),stripEmbeddingsFromSerialized(h.graph.serialize())]){
        assert.ok(data.judgeFeedback.length);
        h.graph.deserialize(JSON.parse(JSON.stringify(data)));
        assert.equal((await h.apply()).changed,false);
        assert.equal(h.edge(a,'jade').noiseCount,1);
        assert.deepEqual(h.edge(a,'key').learnedTriggers,terms);
        h.unchanged(b);
    }
    h.provider.run=()=>grade('hit');
    await h.judge();
    assert.equal(h.edge(a,'jade').noiseCount || 0,0);
    h.provider.run=()=>grade();
    await h.judge();
    assert.equal(h.edge(a,'jade').noiseCount,1);
    await h.actions.clearEdgeFeedback(a,'jade');
    await h.actions.clearEdgeFeedback(a,'key');
    assert.equal((await h.apply()).changed,false);
    h.unchanged();
});

test('关闭自动反哺后并发三次手动写回，只有一个提交和一份处罚',async()=>{
    const h=await setup({feedback:false});
    await h.judge();
    h.unchanged();
    const writes=await Promise.all([h.apply(),h.apply(),h.apply()]);
    assert.equal(writes.filter(r=>r.changed).length,1);
    assert.equal(h.edge(a,'jade').noiseCount,1);
    assert.equal(h.actions.getLogs().entries.filter(e=>e.opType==='judge_feedback').length,1);
    h.unchanged(b);
});

test('旧图缺少评分凭据时凭已保存操作核对，重评、重载都不会重复降权',async()=>{
    const h=await setup();
    await h.judge();
    const legacy=h.graph.serialize();
    delete legacy.judgeFeedback;
    h.graph.deserialize(legacy);
    assert.equal(h.graph.judgeFeedback.size,0);
    await h.judge();
    assert.equal(h.graph.judgeFeedback.size,1);
    h.graph.deserialize(h.graph.serialize());
    assert.equal((await h.apply()).changed,false);
    assert.equal(h.edge(a,'jade').noiseCount,1);
    h.unchanged(b);
});

for(const mode of ['手动评分','批量评分','已有评分写回','等待裁判期间换页']) {
    test(mode+'只允许当前分支学习，旧回复评分仍可查阅',async()=>{
        const h=await setup({feedback:mode!=='已有评分写回'});
        if(mode==='已有评分写回') await h.judge();
        const gate=Promise.withResolvers();
        let pending;
        if(mode==='等待裁判期间换页') {
            h.provider.run=()=>gate.promise;
            pending=h.judge();
            await flush();
        }
        await h.swipe();
        if(mode==='手动评分') await h.judge();
        if(mode==='批量评分') await h.actions.judgePendingRecalls();
        if(mode==='已有评分写回') assert.equal((await h.apply()).changed,false);
        if(pending){gate.resolve(grade()); await pending;}
        assert.equal(h.calls.length,1);
        assert.match(h.calls[0],/旧分支正文/);
        assert.doesNotMatch(h.calls[0],/新分支秘密|旧摘要/);
        assert.equal(h.actions.exportRecallLogs({onlyRated:true}).payload.queries.length,1);
        h.unchanged(); h.unchanged(b);
        assert.equal(h.graph.judgeFeedback.size,0);
    });
}

test('排队后已撤销或改写的证据不能接收旧评分',async()=>{
    const h=await setup({feedback:false});
    await h.judge();
    const gate=Promise.withResolvers();
    const prior=h.env.enqueueGraphWrite(h.ctx.chatId,()=>gate.promise);
    const pending=h.apply();
    h.graph.facts.get('jade').content='改写后的内容';
    h.edge(a,'key').forgotten=true;
    gate.resolve();
    await prior;
    assert.equal((await pending).changed,false);
    h.unchanged();
});

test('保存失败时权重和凭据均不生效，重试可写且幂等',async()=>{
    const h=await setup({feedback:false});
    await h.judge();
    const proto=h.env.GraphStorage.prototype;
    const original=proto.saveGraphWithUid;
    proto.saveGraphWithUid=async()=>{throw Error('mock disk full')};
    await assert.rejects(h.apply(),/mock disk full/);
    h.unchanged();
    assert.equal(h.graph.judgeFeedback.size,0);
    proto.saveGraphWithUid=original;
    assert.equal((await h.apply()).changed,true);
    assert.equal((await h.apply()).changed,false);
    assert.equal(h.edge(a,'jade').noiseCount,1);
});

test('保存中切换到同文另一回复也撤回过期写入，原分支可重新应用',async()=>{
    const h=await setup({feedback:false});
    await h.judge();
    const start=Promise.withResolvers(), finish=Promise.withResolvers(), saved=[];
    h.env.GraphStorage.prototype.saveGraphWithUid=async(_id,_uid,data)=>{
        saved.push(data);
        start.resolve();
        await finish.promise;
    };
    const pending=h.apply();
    await start.promise;
    h.unchanged();
    h.chat[2].swipe_id=1;
    finish.resolve();
    assert.equal((await pending).changed,false);
    assert.equal(saved.length,2);
    assert.ok(!saved.at(-1).judgeFeedback?.length);
    h.unchanged();
    h.chat[2].swipe_id=0;
    assert.equal((await h.apply()).changed,true);
});
