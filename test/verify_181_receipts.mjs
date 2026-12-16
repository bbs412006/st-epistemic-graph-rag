import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryLogStore, MEMORY_LOG_STORAGE_PREFIX } from '../memory_logs.js';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { floorStamp } from '../backfill.js';

const cid = 'receipt-test', a = '沈星', b = '陆离', c = '许清';
const ledger = '沈星将旧账本放回柜子。', place = '钥匙曾在抽屉里。', heard = '账本在书桌上。';
const item = (factId = 'book', effectiveText = ledger, overrides = {}) =>
    ({factId, messageId: 1, effectiveText, emitted: true, ...overrides});
const player = mes => ({name:'林舟', is_user:true, mes});
const assistant = mes => ({name:a, mes, swipe_id:0});

async function setup() {
    const graph = new Graph();
    const chat = [player('账本在哪？'), assistant(ledger), player('再看看。')];
    await graph.ingestEvent({
        event:{id:'desk', messageId:1, participants:[a,b]},
        facts:[{id:'book',content:ledger}, {id:'key',content:place}],
        epistemicGrants:[
            {npcId:a,factId:'book',sourceType:'ACTOR'},
            {npcId:a,factId:'key',sourceType:'WITNESS'},
            {npcId:b,factId:'book',sourceType:'WITNESS'}
        ]
    });
    graph.registerNpc(c);
    assert.ok(graph.grantKnowledge({npcId:c, factId:'book', sourceNpc:a,
        sourceType:'HEARSAY', distortedContent:heard, learnedAtMsg:2}));
    const rows = new Map();
    const storage = { getItem:k=>rows.get(k), setItem:(k,v)=>rows.set(k,v), removeItem:k=>rows.delete(k) };
    const store = createMemoryLogStore({storage});
    const start = (overrides={}) => {
        const floor = overrides.floor ?? chat.length;
        return store.appendRecall(cid,{...store.captureBranch(chat,floor,floorStamp), floor,
            retrievalMsgId:floor-1, speaker:a, items:[item()], ...overrides}).id;
    };
    const send = (id,opts={}) => store.recordOutgoing(cid,id,{verified:true,ownMemory:'已核验的记忆',...opts});
    const finish = (id, floor=chat.length) => {
        chat[floor] = assistant('这是第'+floor+'楼的回复。');
        store.attachReply(cid,id,chat[floor].mes,{chat,floor,stamp:floorStamp});
    };
    const receipts = (id='', source=store) => source.verifiedRecalls(cid,chat,floorStamp,graph,id);
    return {graph,chat,rows,storage,store,start,send,finish,receipts};
}

test('群像按本人版本拆分，正文引用、历史记忆和多条路径在同轮每人每条至多计一次', async()=>{
    const {graph,chat,storage,start,send,finish,receipts} = await setup();
    const id = start({
        isSceneMode:true, sceneNpcs:[a,b,c], speaker:'',
        items:[item('book',ledger,{npcId:a,sharedNpcs:[a,b,c]}), item('book',ledger,{npcId:a}),
            item('book',heard,{npcId:c}), item('key',place,{npcId:a,emitted:false})],
        historicalItems:[item('book',ledger,{npcId:a}),item('key',place,{npcId:a})]
    });
    send(id,{referencedIds:['book']});
    assert.deepEqual(receipts(id),[]);
    finish(id);
    const shared={id,floor:3,holders:[[a,['book','key']],[b,['book']],[c,['book']]]};
    assert.deepEqual(receipts(),[shared]);
    chat.push(player('继续。'));
    const next=start({items:[item(),item('key',place,{emitted:false})]});
    send(next);
    finish(next);
    const solo={id:next,floor:5,holders:[[a,['book']]]};
    const fresh=createMemoryLogStore({storage});
    assert.deepEqual(receipts('',fresh),[solo,shared]);
    assert.deepEqual(receipts(id,fresh),[shared]);
    assert.deepEqual(receipts('no-log',fresh),[]);
    assert.deepEqual(fresh.verifiedRecalls('另一聊天',chat,floorStamp,graph),[]);
    assert.equal(graph.recallLog.size,0,'读取召回次数不会伪造正文提及');
});

test('仅认定核验发出且已收到正文的正式生成，排除预览、中止、预算裁剪与未绑定回复',async()=>{
    const {store,start,send,finish,receipts} = await setup();
    for (const triggerType of ['preview','quiet','impersonate']) {
        const id=start({triggerType});
        send(id);
        finish(id);
    }
    const invalid=start();
    send(invalid,{verified:false});
    finish(invalid);
    const failed=start();
    send(failed);
    store.recordOutgoing(cid,failed,{failed:true});
    finish(failed);
    const clipped=start({items:[item('book',ledger,{emitted:false})]});
    send(clipped);
    finish(clipped);
    const unbound=start();
    send(unbound);
    store.attachReply(cid,unbound,'只有回顾文字，没有绑定楼层');
    const stale=start({triggerType:'regenerate',floor:3});
    send(stale);
    assert.deepEqual(receipts(),[]);
});

test('生成分支与回复原文均须匹配，改文、换候选、删楼后不拿旧日志计数',async()=>{
    const {chat,start,send,finish,receipts} = await setup();
    const expected=[];
    for (const triggerType of ['normal','regenerate','swipe','continue']) {
        const floor=chat.length;
        chat[floor]=assistant('原候选');
        const id=start({triggerType,floor});
        send(id);
        finish(id,floor);
        expected.unshift({id,floor,holders:[[a,['book']]]});
    }
    assert.deepEqual(receipts(),expected);
    chat[3].swipe_id=1;
    assert.deepEqual(receipts(),[]);
    chat[3].swipe_id=0;
    const saved=chat[1];
    chat[1]=assistant('换了前文');
    assert.deepEqual(receipts(),[]);
    chat[1]=saved;
    const last=chat.at(-1);
    chat[chat.length-1]=assistant('编辑刚生成的正文');
    assert.deepEqual(receipts(),expected.slice(1));
    chat.pop();
    assert.deepEqual(receipts(),expected.slice(1));
    chat.push(last);
    assert.deepEqual(receipts(),expected);
});

test('逐人核验当前和生成时知情，变更版本、撤权、来源失效都不会错计',async()=>{
    const {graph,start,send,finish,receipts} = await setup();
    const id=start({retrievalMsgId:1, isSceneMode:true, sceneNpcs:[a,b,c], items:[
        item('book',ledger,{sharedNpcs:[a,b,c]}),
        item('book',heard,{npcId:c}),
        item('key',place,{messageId:0,npcId:a})
    ]});
    send(id);
    finish(id);
    assert.deepEqual(receipts()[0].holders,[[a,['book']],[b,['book']]]);
    graph.revokeKnowledge(b,'book');
    assert.deepEqual(receipts()[0].holders,[[a,['book']]]);
    graph.events.get('desk').backfill={sourceDeleted:true};
    assert.deepEqual(receipts(),[]);
    delete graph.events.get('desk').backfill;
    graph.updateFact('book',{content:'旧账本被收走。'});
    assert.deepEqual(receipts(),[]);
});

test('旧格式、精简条目和跨聊天副本不回补，同一日志 ID 去重',async()=>{
    const {rows,storage,start,send,finish,receipts} = await setup();
    const id=start();
    send(id);
    finish(id);
    const key=MEMORY_LOG_STORAGE_PREFIX+cid;
    const [saved]=JSON.parse(rows.get(key));
    rows.set(key, JSON.stringify([{...saved,traceVersion:1,id:'legacy'},
        {...saved,id:'reduced',traceReduced:true},{...saved,id:'other',chatId:'别的聊天'},
        saved, saved]));
    assert.deepEqual(receipts('',createMemoryLogStore({storage})),[{id,floor:3,holders:[[a,['book']]]}]);
});
