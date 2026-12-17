import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {GraphStorage} from '../db_store.js';
import {
    BACKEND_BACKUP_KEY as key, buildBackendBackupEnvelope, resolveBestGraphSnapshot,
    decodeBackendBackupEnvelope, graphSnapshotCounts
} from '../backend_sync.js';

const text = '沈星答应明晚在茶楼归还铜钥匙。';
const identity = {chatId:'A',uid:'abc'};
async function sample() {
    const g = new Graph();
    await g.ingestEvent({
        event:{id:'E',messageId:0,participants:['沈星']},
        facts:[{id:'F',content:text}],
        epistemicGrants:[{npcId:'沈星',factId:'F',sourceType:'WITNESS'}]
    },{skipEmbedding:true});
    return g.serialize();
}
const data = await sample();
const local = (revision=3, source=data)=>({
    ...structuredClone(source), _syncMeta:{uid:'abc',revision,updatedAt:1000,counts:graphSnapshotCounts(source)}
});
const remote = (revision=5, source=data)=>buildBackendBackupEnvelope(source,{
    uid:'abc',ownerChatId:'A',revision,updatedAt:2000
}).envelope;

async function fixture() {
    const h = await bootHarness({chatId:'A',chat:[{mes:text,is_user:false,name:'旁白',swipe_id:0}]});
    const {ctx,idxSandbox:env}=h;
    const db = new GraphStorage();
    const proto = env.GraphStorage.prototype;
    for (const method of ['loadGraphByMeta','saveGraphWithUid','saveGraph'])
        proto[method] = db[method].bind(db);
    ctx.saveMetadata = async()=>{};
    ctx.chatMetadata = {epistemic_graph_uid:'abc'};
    return {...h,db,env};
}

test('预检拒绝残缺数组、重复主键、缺失图体、计数不符、非法修订号和异常快照格式',async()=>{
    const good=remote(), rows=[
        {}, {facts:[]}, {facts:[],events:[]}, {...data,facts:[null]},
        {...data,events:[...data.events,...data.events]},
        {...data,facts:[['F',{id:'wrong',content:text}]]},
        {...data,knowledgeEdges:[['沈星',[null]]]},
        {...data,npcs:{}}
    ];
    const blocked = (l,r) => {
        const result=resolveBestGraphSnapshot(l,r,identity);
        assert.equal(result.source,'blocked');
        assert.equal(result.needBackendSave,false);
        assert.equal(result.needLocalSave,false);
    };
    for (const graph of rows) {
        blocked(local(),{...good,graph});
        blocked({...graph,_syncMeta:{uid:'abc',revision:7}},good);
    }
    blocked({_syncMeta:{revision:7}},good);
    blocked(local(),{...good,graph:{...data,facts:[]}});
    blocked(local(),{...good,revision:1.5});
    blocked(local(),{...good,revision:-1});
    blocked(local(),{...good,revision:undefined});
    blocked(local(),{...good,revision:'5'});
    assert.equal(buildBackendBackupEnvelope({facts:[]}).ok,false);
    blocked(local(),{...good,uid:'另一档'});
    blocked(local(),{...good,ownerChatId:'另一档'});
    blocked({uid:'def',graph:local()},good);
    blocked(local(),{...good,schema:3});
    await assert.rejects(decodeBackendBackupEnvelope({...good,schema:3}),/版本/);
});

test('同修订不同内容不能用时间戳选边，同文向量差异仍取本地',()=>{
    const l=local(), r=remote(3);
    l.facts[0][1].embedding=new Float32Array([.25,.5]);
    assert.equal(resolveBestGraphSnapshot(l,r,identity).source,'local');
    const changed=structuredClone(r);
    changed.graph.facts[0][1].content='相反内容';
    for (const ts of [999,1000,1001]) {
        const result=resolveBestGraphSnapshot(l,{...changed,updatedAt:ts},identity);
        assert.equal(result.source,'blocked');
        assert.match(result.reason,/修订号相同/);
    }
});

test('旧档无计数，全部或部分事实被截断，保留悬空知情边时两个方向均不覆盖',async()=>{
    const {db,env,ctx}=await fixture();
    const g=new Graph();
    for (const n of [1,2]) {
        g.addManualFact({content:'铜钥匙编号'+n,messageId:0,npcIds:['沈星']});
        const source=g.serialize();
        const goodLocal=local(3,source), goodRemote=remote(3,source);
        delete goodLocal._syncMeta.counts;
        delete goodRemote.counts;
        assert.equal(resolveBestGraphSnapshot(goodLocal,goodRemote,identity).source,'local');
        for (const localBroken of [true,false]) {
            const l=structuredClone(goodLocal), r=structuredClone(goodRemote);
            (localBroken ? l._syncMeta : r).revision=5;
            (localBroken ? l : r.graph).facts.pop();
            const result=resolveBestGraphSnapshot(l,r,identity);
            assert.equal(result.source,'blocked');
            assert.equal(result.needLocalSave,false);
            assert.equal(result.needBackendSave,false);
            ctx.chatMetadata[key]=r;
            await db.saveGraphWithUid('A','abc',l);
            const before=structuredClone(db.memoryFallback);
            assert.equal(await env.syncCurrentChatGraph(),false);
            assert.equal(await env.persistCurrentGraph('A'),false);
            assert.deepEqual(db.memoryFallback,before);
            assert.equal(ctx.chatMetadata[key],r);
        }
    }
});

test('旧档逐一核查当前分支的各类事实引用，合法删去最后一条事实后可重存',()=>{
    const g=new Graph();
    const {factId}=g.addManualFact({content:text,messageId:0,npcIds:['沈星']});
    const remaining=g.addManualFact({content:'林舟在茶楼读书。',messageId:0,npcIds:['林舟']});
    assert.ok(g.removeFact(factId));
    const clean=remote(7,g.serialize());
    delete clean.counts;
    assert.equal(resolveBestGraphSnapshot(local(),clean,identity).source,'backend');
    const edge=[[factId,{factId}]], holders=[['沈星',[factId]]];
    for (const dangling of [
        {knowledgeEdges:[['沈星',edge]]},
        {personas:[['角色',{knowledge:edge}]]},
        {entities:holders},
        {commitments:[['c',{factId}]]},
        {commitments:[['c',{history:[{factId}]}]]},
        {beliefObservations:[{factId}]},
        {recallLog:[[0,holders]]},
        {verifiedRecalls:[{id:'生成',floor:0,holders}]},
        {npcs:[['沈星',{chapters:[{factIds:[factId]}]}]]}
    ]) {
        const copy={...clean,graph:{...clean.graph,...dangling}};
        assert.equal(resolveBestGraphSnapshot(local(),copy,identity).source,'blocked',Object.keys(dangling)[0]);
    }
    assert.ok(g.removeFact(remaining.factId));
    const cleared=remote(8,g.serialize());
    assert.equal(cleared.graph.facts.length,0);
    assert.equal(resolveBestGraphSnapshot(local(),cleared,identity).source,'backend');
});

test('空图只有带保存凭据才覆盖已有正文，新旧两端双向保护',()=>{
    const empty=new Graph().serialize();
    const blank=remote(8,empty), cleared=local(8,empty);
    assert.equal(resolveBestGraphSnapshot(local(),blank,identity).source,'backend');
    assert.equal(resolveBestGraphSnapshot(cleared,remote(),identity).source,'local');
    delete blank.counts;
    delete cleared._syncMeta.counts;
    assert.equal(resolveBestGraphSnapshot(local(),blank,identity).source,'blocked');
    assert.equal(resolveBestGraphSnapshot(cleared,remote(),identity).source,'blocked');
    assert.equal(resolveBestGraphSnapshot(null,blank,identity).source,'backend');
});

test('坏档及混档不覆盖任一副本，不放行迟到写入，修复后可正常加载并清空',async()=>{
    const {db,env,ctx,graph,wandActions}=await fixture();
    await db.saveGraphWithUid('A','abc',local());
    const good=remote();
    for(const bad of [
        {...good,graph:{}}, {...good,graph:{facts:[]}},
        {...good,uid:'ZZZ',ownerChatId:'B'}, {...good,ownerChatId:'B'},
        {...good,schema:3}, {...good,schema:2,graphGzip:'???',encoding:'gzip-base64',uncompressedBytes:5}
    ]){
        ctx.chatMetadata[key]=bad;
        const before=structuredClone(db.memoryFallback);
        assert.equal(await env.syncCurrentChatGraph(),false);
        assert.equal(await env.persistCurrentGraph('A'),false);
        assert.equal(await env.persistSerializedData('A',new Graph().serialize()),false);
        assert.deepEqual(db.memoryFallback,before);
        assert.equal(ctx.chatMetadata[key],bad);
    }
    ctx.chatMetadata[key]=good;
    await db.saveGraphWithUid('A','abc',{_syncMeta:{revision:9}});
    assert.equal(await env.syncCurrentChatGraph(),false);
    assert.equal(await env.persistCurrentGraph('A'),false);
    assert.equal(ctx.chatMetadata[key],good);
    await db.saveGraphWithUid('A','abc',local());
    assert.equal(await env.syncCurrentChatGraph(),true);
    assert.equal(graph.facts.get('F').content,text);
    assert.equal(await env.syncCurrentChatGraph(),true);
    await wandActions.clearGraph();
    assert.equal(ctx.chatMetadata[key].graph.facts.length,0);
    assert.equal(ctx.chatMetadata[key].counts[0],0);
    await db.saveGraphWithUid('A','abc',local());
    assert.equal(await env.syncCurrentChatGraph(),true);
    assert.equal(graph.facts.size,0);
    assert.equal((await db.loadGraphByMeta('A')).graph.facts.length,0);
});

test('主聊天复制或改名保留记忆，换用独立 UID，子档写入不污染原记录',async()=>{
    const {db,env,ctx,graph}=await fixture();
    await db.saveGraphWithUid('A','abc',local());
    const before=await db.loadGraph('uid:abc');
    ctx.chatId='副本';
    ctx.chatMetadata[key]=remote(3);
    assert.equal(await env.syncCurrentChatGraph(),true);
    const copied=ctx.chatMetadata.epistemic_graph_uid;
    assert.notEqual(copied,'abc');
    assert.equal(ctx.chatMetadata[key].uid,copied);
    assert.equal(ctx.chatMetadata[key].ownerChatId,'副本');
    assert.equal(graph.facts.get('F').content,text);
    graph.facts.get('F').content='仅在副本改写';
    assert.equal(await env.persistCurrentGraph('副本'),true);
    assert.deepEqual(await db.loadGraph('uid:abc'),before);
    assert.equal((await db.loadGraph('uid:'+copied)).graph.facts[0][1].content,'仅在副本改写');
});

test('新设备重载已独立分支优先使用本聊天后端，不覆盖父聊天 UID',async()=>{
    const {db,env,ctx,graph}=await fixture();
    await db.saveGraphWithUid('A','abc',local(7));
    ctx.chatId='分支';
    ctx.chatMetadata.main_chat='A';
    ctx.chatMetadata[key]=remote(3);
    assert.equal(await env.syncCurrentChatGraph(),true);
    const branch=ctx.chatMetadata.epistemic_graph_uid;
    assert.notEqual(branch,'abc');
    graph.facts.get('F').content='仅在分支出现的进展';
    assert.equal(await env.persistCurrentGraph('分支'),true);
    await db.deleteGraph('分支');
    graph.deserialize({});
    assert.equal(await env.syncCurrentChatGraph(),true);
    assert.equal(ctx.chatMetadata.epistemic_graph_uid,branch);
    assert.equal(graph.facts.get('F').content,'仅在分支出现的进展');
    assert.equal((await db.loadGraph('uid:abc')).graph.facts[0][1].content,text);
});

test('独立书签 B 改名 C 保留 main_chat=A，核对旧书签后换 UID，三份存档互不覆盖',async()=>{
    const {db,env,ctx,graph}=await fixture();
    await db.saveGraphWithUid('A','abc',local());
    ctx.chatId='B';
    ctx.chatMetadata.main_chat='A';
    ctx.chatMetadata[key]=remote(3);
    assert.equal(await env.syncCurrentChatGraph(),true);
    const branchUid=ctx.chatMetadata.epistemic_graph_uid;
    graph.facts.get('F').content='旧书签的独立事实';
    assert.equal(await env.persistCurrentGraph('B'),true);
    const parent=await db.loadGraph('uid:abc');
    const prior=await db.loadGraph('uid:'+branchUid);
    ctx.chatId='C';
    ctx.chatMetadata=structuredClone(ctx.chatMetadata);
    graph.deserialize({});
    assert.equal(await env.syncCurrentChatGraph(),true);
    const renamed=ctx.chatMetadata.epistemic_graph_uid;
    assert.ok(renamed && renamed!==branchUid && renamed!=='abc');
    assert.equal(ctx.chatMetadata.main_chat,'A');
    assert.equal(ctx.chatMetadata[key].ownerChatId,'C');
    assert.equal(ctx.chatMetadata[key].uid,renamed);
    assert.equal(graph.facts.get('F').content,'旧书签的独立事实');
    graph.facts.get('F').content='改名后写入的新进展';
    assert.equal(await env.persistCurrentGraph('C'),true);
    assert.equal(await env.syncCurrentChatGraph(),true);
    assert.equal(ctx.chatMetadata.epistemic_graph_uid,renamed);
    assert.equal(graph.facts.get('F').content,'改名后写入的新进展');
    assert.deepEqual(await db.loadGraph('uid:abc'),parent);
    assert.deepEqual(await db.loadGraph('uid:'+branchUid),prior);
});

test('保留父聊天标记时不放行异主、改名证据不全、目标已占用、同版异文或异版本',async()=>{
    const db=new GraphStorage();
    await db.saveGraphWithUid('B','abc',local());
    const scope={chatId:'C',uid:'abc',mainChatId:'A'};
    const prior=await db.loadGraphByMeta('C',scope);
    const good={...remote(3),ownerChatId:'B'};
    const result=(l,r)=>resolveBestGraphSnapshot(l,r,scope).source;
    assert.equal(result(prior,good),'local');
    const edited=structuredClone(good);
    edited.graph.facts[0][1].content='异档内容';
    for(const remoteCopy of [edited,null,{...good,ownerChatId:'D'},{...good,uid:'other'},
        {...good,revision:4},{...good,revision:2}]) assert.equal(result(prior,remoteCopy),'blocked');
    assert.equal(result(null,good),'blocked');
    assert.equal(result({...prior,renamedFrom:null},good),'blocked');
    const noParentLookup=await db.loadGraphByMeta('C',{uid:'abc'});
    assert.equal(result(noParentLookup,{...good,ownerChatId:'C'}),'blocked');
    db.memoryFallback.delete('alias:B');
    assert.equal(result(await db.loadGraphByMeta('C',scope),good),'blocked');
    await db.saveGraphWithUid('B','abc',local());
    await db.saveGraphWithUid('C','occupied',data);
    assert.equal(result(await db.loadGraphByMeta('C',scope),good),'blocked');
});

test('元数据在写入前或本地存储等待期间换档时，不覆盖新快照',async()=>{
    const {db,env,ctx}=await fixture();
    await db.saveGraphWithUid('A','abc',local());
    ctx.chatMetadata[key]=remote();
    assert.equal(await env.syncCurrentChatGraph(),true);
    const replacement={...remote(10),uid:'another'};
    const before=structuredClone(db.memoryFallback);
    ctx.chatMetadata[key]=replacement;
    assert.equal(await env.persistCurrentGraph('A'),false);
    assert.deepEqual(db.memoryFallback,before);
    ctx.chatMetadata[key]=remote();
    assert.equal(await env.syncCurrentChatGraph(),true);
    env.GraphStorage.prototype.saveGraphWithUid=async(...args)=>{
        await db.saveGraphWithUid(...args);
        ctx.chatMetadata[key]=replacement;
    };
    assert.equal(await env.persistCurrentGraph('A'),false);
    assert.equal(ctx.chatMetadata[key],replacement);
    assert.equal(await env.persistCurrentGraph('A'),false);
});

test('分支落盘异常保留原身份和可用副本，恢复后仍能单独建档',async()=>{
    const {db,env,ctx}=await fixture();
    await db.saveGraphWithUid('A','abc',local());
    ctx.chatId='分支';
    ctx.chatMetadata.main_chat='A';
    ctx.chatMetadata[key]=remote();
    const prior=structuredClone(ctx.chatMetadata);
    const records=structuredClone(db.memoryFallback);
    env.GraphStorage.prototype.saveGraphWithUid=async()=>{throw Error('配额不足');};
    assert.equal(await env.syncCurrentChatGraph(),false);
    assert.deepEqual(ctx.chatMetadata,prior);
    assert.deepEqual(db.memoryFallback,records);
    env.GraphStorage.prototype.saveGraphWithUid=db.saveGraphWithUid.bind(db);
    assert.equal(await env.syncCurrentChatGraph(),true);
    assert.notEqual(ctx.chatMetadata.epistemic_graph_uid,'abc');
});

test('本地读取失败时不能把原聊天写到新档，旧键恢复后可升级',async()=>{
    const {db,env,ctx,graph}=await fixture();
    await db.saveGraph('旧聊天',data);
    ctx.chatId='旧聊天';
    ctx.chatMetadata={};
    const stored=structuredClone(db.memoryFallback);
    env.GraphStorage.prototype.loadGraphByMeta=async()=>{throw Error('数据库暂时不可用');};
    assert.equal(await env.syncCurrentChatGraph(),false);
    assert.equal(await env.persistCurrentGraph('旧聊天'),false);
    assert.deepEqual(db.memoryFallback,stored);
    assert.deepEqual(ctx.chatMetadata,{});
    env.GraphStorage.prototype.loadGraphByMeta=db.loadGraphByMeta.bind(db);
    assert.equal(await env.syncCurrentChatGraph(),true);
    assert.equal(graph.facts.get('F').content,text);
    assert.equal(ctx.chatMetadata[key].ownerChatId,'旧聊天');
    assert.ok(ctx.chatMetadata.epistemic_graph_uid);
    assert.equal(await env.syncCurrentChatGraph(),true);
});

test('正文建图、改文、切换并恢复回复、删楼及重载均保留一致的事实和授权',async()=>{
    const {db,env,ctx,graph,handlers}=await fixture();
    Object.assign(env.getSettings(),{
        autoSeedProfileFromLore:false,autoJudgeRecall:false,realtimeBuildMode:'inline',summaryApi:{mode:'tavern'}
    });
    assert.equal(await env.syncCurrentChatGraph(),true);
    const story=(content,swipe_id=0)=>({
        is_user:false,name:'沈星',swipe_id,
        mes:'<ta_zh>'+content+'</ta_zh><ta_graph_delta>'+JSON.stringify({
            present:['沈星'],facts:[{id:'f',content,entities:['沈星','钥匙']}],
            grants:[{npcId:'沈星',factId:'f',sourceType:'ACTOR',quote:content}]
        })+'</ta_graph_delta>'
    });
    const edited='沈星把铜钥匙交还给林舟。', alternate='沈星将钥匙放进了抽屉。';
    let revision=0;
    const apply=async(event,row,expected)=>{
        if (row) ctx.chat[2]=row;
        else ctx.chat.pop();
        await handlers.get(event)(2);
        assert.deepEqual([...graph.facts.values()].map(f=>f.content),expected,event);
        const l=await db.loadGraphByMeta('A',{uid:'abc'}), r=ctx.chatMetadata[key];
        assert.ok(r.revision>revision,event);
        revision=r.revision;
        assert.equal(resolveBestGraphSnapshot(l,r,identity).source,'local',event);
        assert.deepEqual(l.graph.facts.map(([,f])=>f.content),expected,event);
        assert.equal(l.graph.knowledgeEdges.flatMap(([,edges])=>edges).length,expected.length,event);
    };
    ctx.chat.push({name:'林舟',is_user:true,mes:'钥匙呢？'});
    await apply('message_received',story(text),[text]);
    await apply('message_edited',story(edited),[edited]);
    await apply('message_swiped',story(alternate,1),[alternate]);
    await apply('message_swiped',story(edited),[edited]);
    await apply('message_deleted',null,[]);
    assert.equal(await env.syncCurrentChatGraph(),true);
    assert.equal(graph.facts.size,0);
});
