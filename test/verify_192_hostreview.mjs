import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import {floorStamp} from '../backfill.js';
import {stripEmbeddingsFromSerialized} from '../backend_sync.js';

const bookName = '当前总结书', tag = 'ta_big_summary_v1';
const promise = '沈星答应明晚在茶楼归还钥匙。', clue = '窗下有陌生鞋印。';
const done = '沈星把钥匙交还给陆离。', solved = '鞋印属于码头的邮差。';
const lines = [promise, clue, done, solved];
const proposed = lines.map((quote,floor) => ({
    floor, quote, kind:floor%2 ? 'thread' : 'promise', action:['add','open','fulfill','resolved'][floor],
    ...(floor>1 && {prior:lines[floor-2]}), knowers:['陆离']
}));
async function fixture({archived = true, through = archived ? 4 : 2} = {}) {
    const chat = lines.slice(0,through).map((mes,i) => ({
        mes:i ? '<ta_zh>'+mes+'</ta_zh>' : mes, name:'旁白', is_user:false,
        is_system:archived, swipe_id:0, extra:archived ? {[tag]:{batch:'B',floor:i}} : {}
    }));
    const h = await bootHarness({chat, bookName});
    const {ctx, idxSandbox:env, graph, taBridgeObj:ta} = h;
    const saves = [];
    const book = {entries:{4:{enabled:true,extra:{[tag]:{isPending:true}},
        content:'【未决定事项】\n- [时间未知 | #0] '+promise+'\n- [时间未知 | #1] '+clue+
            '\n- [时间未知 | #1] '+clue+'\n- [时间未知 | #1] 陆离答应把周报寄到杭州。'}}};
    let reads = 0;
    ctx.loadWorldInfo = async name => { assert.equal(name,bookName); reads++; return book; };
    ctx.getCurrentChatId = () => ctx.chatId;
    ctx.saveMetadata = async () => {};
    ctx.chatMetadata[tag].ownerChatId = ctx.chatId;
    Object.assign(ta.modules,{haroFollowups:true,followupReview:true});
    Object.assign(env.getSettings(),{includeTags:'ta_zh',autoCommitments:true,autoSeedProfileFromLore:false});
    ta.busy = archived;
    for (const [i,content] of lines.slice(0,through).entries()) {
        const factId = 'F'+i;
        assert.deepEqual(await graph.ingestEvent({
            event:{id:'E'+i,messageId:i,participants:['沈星','陆离'],floorStamp:floorStamp(chat[i]),swipe:0},
            facts:[{id:factId,content}],
            epistemicGrants:[{npcId:'沈星',factId,sourceType:'ACTOR'}]
        },{skipEmbedding:true}),[]);
    }
    env.GraphStorage.prototype.saveGraphWithUid = async (_id,_uid,data) => { saves.push(data); };
    const bridge = env.window.__haroMemory__;
    const review = (items=proposed,opts={}) => bridge.applyFollowupReview({
        chatId:ctx.chatId, bookName, batch:'B', floors:[0,1,2,3], items, isCurrent:()=>true, ...opts
    });
    return {...h, bridge, env, review, chat, book, reads:()=>reads, saves};
}

test('归档持锁时核验楼层并落盘，按真实知情人补全证据，不重复、可回滚',async()=>{
    const {review,graph,saves,wandActions,reads} = await fixture();
    assert.equal(await review([...proposed].reverse()),true);
    assert.equal(reads(),0);
    assert.equal(saves.length,1);
    assert.equal(saves[0].commitments[0][1].status,'fulfilled');
    assert.equal(graph.listCommitments().length,1);
    assert.equal(graph.listCommitments({npcId:'沈星'})[0].status,'fulfilled');
    assert.equal(graph.listCommitments({npcId:'陆离'}).length,0);
    assert.equal(graph.facts.get('F1').narrative.status,'open');
    assert.equal(graph.facts.get('F3').narrative.status,'resolved');
    assert.ok(wandActions.getLogs().entries.some(e=>e.opType==='followup_review' && e.stats.promises===2 && e.stats.threads===2));
    assert.equal(await review(),true);
    assert.equal(saves.length,1);
    graph.truncateFromFloor(2);
    assert.equal(graph.listCommitments()[0].status,'open');
    assert.equal(graph.facts.get('F1').narrative.status,'open');
});

test('模型不能越过批次、改楼、换页、停用和原文过滤，关闭约定时仍可核查线索',async()=>{
    const {review,graph,chat,env,ctx,saves,taBridgeObj} = await fixture();
    const ask = proposed.slice(0,2);
    taBridgeObj.busy=false;
    assert.equal(await review(ask),false);
    taBridgeObj.busy=true;
    taBridgeObj.modules.followupReview=false;
    assert.equal(await review(ask),false);
    taBridgeObj.modules.followupReview=true;
    for (const opts of [{chatId:'分支'},{isCurrent:()=>false},{batch:'别批'},{bookName:'别书'},
        {signal:AbortSignal.abort()},{floors:[99]}]) assert.equal(await review(ask,opts),false);
    assert.equal(await review(ask,{floors:[2]}),true);
    env.getSettings().enabled=false;
    assert.equal(await review(ask),false);
    env.getSettings().enabled=true;
    ctx.chatMetadata[tag].ownerChatId='分支';
    assert.equal(await review(ask),false);
    ctx.chatMetadata[tag].ownerChatId=ctx.chatId;
    chat[0].swipe_id=1;
    chat[1].mes+='另一句';
    assert.equal(await review(ask),true);
    assert.equal(saves.length,0);
    chat[0].swipe_id=0;
    chat[1].mes='<ta_zh>'+clue+'</ta_zh>';
    env.getSettings().autoCommitments=false;
    assert.equal(await review(ask),true);
    assert.equal(graph.commitments.size,0);
    assert.equal(graph.facts.get('F1').narrative.status,'open');
});

test('等待保存期间不会把半成品交给 RUBY，失效和存储异常不污染现有图谱',async()=>{
    const {review,env,graph,bridge,ctx,saves} = await fixture();
    const started = Promise.withResolvers(), finish = Promise.withResolvers();
    const controller = new AbortController();
    const save = env.GraphStorage.prototype.saveGraphWithUid;
    env.GraphStorage.prototype.saveGraphWithUid = async (...args) => {
        await save(...args);
        started.resolve();
        await finish.promise;
    };
    const job=review(proposed,{signal:controller.signal});
    await started.promise;
    assert.equal(bridge.isBusy(),true);
    assert.equal(bridge.followupOverview(ctx.chatId),null);
    assert.equal(graph.commitments.size,0);
    assert.ok(!graph.facts.get('F1').narrative);
    controller.abort();
    finish.resolve();
    assert.equal(await job,false);
    assert.equal(bridge.isBusy(),false);
    assert.equal(graph.commitments.size,0);
    assert.ok(!saves.at(-1).commitments?.length);
    env.GraphStorage.prototype.saveGraphWithUid = async () => { throw Error('mock disk full'); };
    assert.equal(await review(),false);
    assert.equal(graph.commitments.size,0);
    env.GraphStorage.prototype.saveGraphWithUid = save;
    assert.equal(await review(),true);
    assert.equal(graph.commitments.size,1);
});

test('旧书首次接管共用一次读取，未确认内容留在原书，重载后不会复活人工删除项',async()=>{
    const {graph,env,reads,book,ctx,saves,wandActions,panel} = await fixture({archived:false});
    const before=structuredClone(book);
    await Promise.all([env.checkLegacyFollowups(),env.checkLegacyFollowups()]);
    assert.equal(reads(),1);
    assert.equal(saves.length,1);
    assert.deepEqual(book,before);
    assert.equal(graph.commitments.size,1);
    assert.equal(graph.listCommitments({npcId:'陆离'}).length,0);
    assert.equal(graph.facts.get('F1').narrative.status,'open');
    assert.ok(!JSON.stringify(saves[0]).includes('周报'));
    const event=wandActions.getLogs().entries.find(e=>e.opType==='followup_review');
    assert.equal(event.stats.skipped,1);
    assert.equal(event.stats.duplicates,1);
    assert.match(panel.querySelector('[data-state="followupOwner"]').textContent,/补入 2 条.*未确认 1 条/);
    const reloaded=new LongTermEpistemicGraph();
    reloaded.deserialize(stripEmbeddingsFromSerialized(saves[0]));
    assert.equal(reloaded.followupImport.total,4);
    assert.equal(reloaded.followupImport.applied,2);
    graph.commitments.clear();
    graph.deserialize(graph.serialize());
    ctx.chat=structuredClone(ctx.chat);
    await env.checkLegacyFollowups();
    assert.equal(reads(),1);
    assert.equal(graph.commitments.size,0);
});

test('晚载预设在后台核对旧档，第二次发送可用且不重读',async()=>{
    const {chat,env,graph,reads,saves}=await fixture({archived:false});
    Object.assign(env.getSettings(),{speakerMode:'manual',activeSpeaker:'沈星'});
    chat.push({is_user:true,name:'林舟',mes:'沈星，归还钥匙的约定还记得吗？'});
    const prompts=new Map();
    env.setExtensionPrompt=(tag,body)=>prompts.set(tag,body);
    for (let n=0;n<2;n++) {
        await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
        if (!n) {
            assert.equal(graph.commitments.size,0);
            await env.checkLegacyFollowups();
        } else assert.match(prompts.get('epistemic_graph_rag'),/待兑现约定/);
        assert.equal(graph.commitments.size,1);
        assert.equal(reads(),1);
        assert.equal(saves.length,1);
    }
});

test('旧账本未更新但已有共同知情的交还和揭晓证据时，不把旧事重新列为待办',async()=>{
    const {graph,env,book}=await fixture({archived:false,through:4});
    const before=structuredClone(book);
    await env.checkLegacyFollowups();
    assert.equal(graph.followupImport.applied,0);
    assert.equal(graph.commitments.size,0);
    assert.ok(!graph.facts.get('F1').narrative);
    assert.deepEqual(book,before);
});

test('旧书读取时切换聊天不会写回，读失败可重试，关闭联动和自动跟进时不读书',async()=>{
    const {ctx,env,graph,taBridgeObj,book,reads,saves} = await fixture({archived:false});
    const original = ctx.loadWorldInfo;
    for (const key of ['enabled','autoCommitments']) {
        env.getSettings()[key]=false;
        await env.checkLegacyFollowups();
        env.getSettings()[key]=true;
    }
    taBridgeObj.modules.haroFollowups=false;
    await env.checkLegacyFollowups();
    taBridgeObj.modules.haroFollowups=true;
    assert.equal(reads(),0);
    const delayed=Promise.withResolvers();
    ctx.loadWorldInfo=()=>delayed.promise;
    const check=env.checkLegacyFollowups();
    const previous=ctx.chat;
    ctx.chat=structuredClone(previous);
    delayed.resolve(book);
    await check;
    assert.equal(saves.length,0);
    ctx.chat=previous;
    ctx.loadWorldInfo=async()=>{throw Error('mock offline');};
    await env.checkLegacyFollowups();
    assert.equal(graph.followupImport,null);
    ctx.loadWorldInfo=original;
    await env.checkLegacyFollowups();
    assert.equal(graph.followupImport.applied,2);
});
