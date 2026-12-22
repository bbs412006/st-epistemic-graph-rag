import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {GraphStorage} from '../db_store.js';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {EmbeddingService} from '../embedding_service.js';
import {floorStamp} from '../backfill.js';
import {BACKEND_BACKUP_KEY as key,buildBackendBackupEnvelope,buildBackendBackupEnvelopeAsync,
    decodeBackendBackupEnvelope,resolveBestGraphSnapshot,stripEmbeddingsFromSerialized,verifiedIndexDrift} from '../backend_sync.js';

const id='旧聊天',uid='test-uid',npc='沈星',speaker='林舟';
const original='沈星在钟楼找到了铜钥匙。',other='沈星在书店找到了另一把钥匙。';
const player=mes=>({name:speaker,mes,is_user:true});
const reply=mes=>({name:npc,mes,is_user:false,swipe_id:0});
const chat=()=>[reply('傍晚，钟楼的铃声响起。'),player('你找到什么了？'),reply(original),player('我收下了。')];
const meta={uid,ownerChatId:id,revision:7,updatedAt:123456};
async function pair(kind='index') {
    const rows=chat();
    const graph=new Graph();
    graph.bindPersona({chatId:id,chat:rows.slice(0,3),name1:speaker});
    await graph.ingestEvent({event:{id:'E',messageId:2,participants:[npc,'陆离']},
        facts:[{id:'F',content:original}],epistemicGrants:[
            {npcId:npc,factId:'F',sourceType:'ACTOR'},
            {npcId:'陆离',factId:'F',sourceType:'HEARSAY',sourceNpc:npc,distortedContent:'听说那是银钥匙。'}
        ]},{skipEmbedding:true});
    const data=graph.serialize({binaryEmbeddings:true});
    data._floorStamps=rows.slice(0,3).map(floorStamp);
    const remote=JSON.parse(JSON.stringify(buildBackendBackupEnvelope(data,meta).envelope));
    const local=structuredClone(data);
    local._syncMeta={uid,revision:7,updatedAt:meta.updatedAt,counts:remote.counts};
    if (kind==='index' || kind==='both') local.personaFloors.push([3,local.activePersonaId]);
    if (kind==='both') local._floorStamps=rows.map(floorStamp);
    if (kind==='fact') remote.graph.facts[0][1].content=other;
    if (kind==='grant') remote.graph.knowledgeEdges.find(([k])=>k===npc)[1][0][1].forgotten=true;
    if (kind!=='plain') Object.assign(local.facts[0][1],{embedding:new Float32Array([1,2,3]),embeddingSpace:'model'});
    return {local,remote,rows};
}
async function host(source,db=new GraphStorage()) {
    const h=await bootHarness({chatId:id,chat:structuredClone(source.rows)});
    const {ctx,idxSandbox:e,graph:g,wandActions:ui}=h;
    Object.assign(e,{structuredClone,clearTimeout,setTimeout});
    Object.assign(e.getSettings(),{autoSeedProfileFromLore:false,autoHideCoveredFloors:false});
    const storage=vm.runInNewContext('storage',e);
    for (const fn of ['loadGraphByMeta','saveGraphWithUid','saveGraph','recoveryPairs','upgradeCopy'])
        storage[fn]=db[fn].bind(db);
    ctx.name1=speaker;
    ctx.chatMetadata={epistemic_graph_uid:uid,[key]:structuredClone(source.remote)};
    const saves=[];
    ctx.saveMetadata=async()=>{saves.push(structuredClone(ctx.chatMetadata[key]));};
    if (source.local) await db.saveGraphWithUid(id,uid,source.local);
    const local=async()=>(await db.loadGraphByMeta(id,{uid})).graph;
    return {...h,e,ctx,db,storage,g,ui,saves,local,sync:()=>e.syncCurrentChatGraph()};
}
async function agree(h){
    const left=await h.local(),right=await decodeBackendBackupEnvelope(h.ctx.chatMetadata[key]);
    assert.equal(resolveBestGraphSnapshot(left,right,{chatId:id,uid}).source,'local');
    assert.equal(left._syncMeta.revision,right.revision);
    return right.revision;
}
function vectorApi(h,t,wait) {
    const mock=vm.runInNewContext('embedder',h.e);
    delete mock.spaceId;delete mock.enabled;
    const config={mode:'openai-compatible',apiFormat:'openai',baseUrl:'https://vector.invalid/v1',model:'mock'};
    h.e.getSettings().vectorApi=config;
    Object.setPrototypeOf(mock,EmbeddingService.prototype);
    Object.assign(mock,new EmbeddingService({config}));
    h.g.embedder=mock;
    t.mock.method(globalThis,'fetch',async(url,o)=>{
        assert.equal(url,config.baseUrl+'/embeddings');
        if (wait) await wait();
        return Response.json({data:JSON.parse(o.body).input.map((_,index)=>({index,embedding:[1,2,3]}))});
    });
}
for (const kind of ['index','both']) test('同版旧档核验后原子备份、升版、再次打开 · '+kind,async()=>{
    const source=await pair(kind);
    const h=await host(source);
    assert.equal(await h.sync(),true);
    await tick();
    assert.equal(await agree(h),8);
    const result=await h.local();
    assert.deepEqual(result.personaFloors,source.local.personaFloors);
    assert.deepEqual(result.facts,source.local.facts);
    const archived=await h.db.recoveryPairs(id,uid,{revision:7});
    assert.deepEqual(archived.local,source.local);
    assert.deepEqual(archived.backend,source.remote.graph);
    assert.equal(h.saves.length,1);
    assert.equal(h.ui.getState().snapshotReview,null);
    assert.deepEqual([...h.ui.getState().recoveryHistory.revisions],[7]);
    assert.ok(h.ui.getLogs().timeline.some(r=>r.code==='indexRepaired'));
    const reload=await host({rows:source.rows,remote:h.ctx.chatMetadata[key]},h.db);
    assert.equal(await reload.sync(),true);
    await tick();
    assert.equal(await agree(reload),8);
    assert.equal(reload.saves.length,0);
    assert.deepEqual(await reload.db.recoveryPairs(id,uid),[7]);
    const token=reload.ui.getState().recoveryHistory.token;
    for (const side of ['local','backend']) {
        const exported=await reload.ui.exportSnapshotSide(side,token,7);
        assert.ok(exported.json.includes(original));
        assert.doesNotMatch(exported.json,/embeddingSpace/);
    }
    await reload.ui.clearGraph();
    assert.deepEqual(await reload.db.recoveryPairs(id,uid),[]);
});
test('不自动替换旧楼身份、隐匿改文、推断未知头像，或按时间戳覆盖新内容',async()=>{
    const {local,remote,rows}=await pair('both');
    function drift(lhs,rhs,chat=rows) {
        const result=resolveBestGraphSnapshot({graph:lhs,uid},rhs,{chatId:id,uid});
        return verifiedIndexDrift(lhs,rhs,result.differences,chat,floorStamp);
    }
    assert.equal(drift(local,remote),true);
    for (const change of [
        (l,r,c)=>{c[2].mes='重写过的正文。';},
        (l,r,c)=>{c[3].force_avatar='another.png';},
        (l,r,c)=>{c[3]=reply('我收下了。');},
        (l,r)=>{l.personaFloors[0][1]='wrong';},
        (l,r)=>{l.personaFloors[1][1]='wrong';},
        (l,r)=>{r.updatedAt++;},
        (l,r)=>{r.graph.npcs[0][1].name='新名字';},
        (l,r)=>{l.facts[0][1].content=other;},
        (l,r)=>{r.graph.knowledgeEdges.find(([k])=>k===npc)[1][0][1].forgotten=true;},
        (l,r)=>{r.graph._floorStamps[1]='伪造';},
        (l,r)=>{r.graph.personaFloors.push([3,null]);}
    ]) {
        const args=structuredClone([local,remote,rows]);
        change(...args);
        assert.equal(drift(...args),false,change.toString());
    }
});
for (const side of ['local','backend']) test('真实冲突只在选择后恢复 · '+side,async()=>{
    const source=await pair('fact'),h=await host(source);
    assert.equal(await h.sync(),false);
    const review=h.ui.getState().snapshotReview;
    assert.equal(review.canChoose,true);
    assert.deepEqual([...review.fields],['事实']);
    assert.equal(h.ui.getState().storageBlocked,true);
    assert.equal(await h.e.ensureChatGraphSynced(id),false);
    assert.equal(await h.e.persistCurrentGraph(id),false);
    assert.throws(()=>h.ui.exportGraphFile(),/分别导出/);
    assert.equal(h.ui.snapshotExamples(review.token)[0].local,original);
    assert.equal(h.ui.snapshotExamples(review.token)[0].backend,other);
    assert.doesNotMatch(JSON.stringify(h.ui.getLogs()),/另一把钥匙|铜钥匙/);
    assert.match(JSON.stringify(h.ui.getLogs()),/事实/);
    assert.ok((await h.ui.exportSnapshotSide('backend',review.token)).json.includes(other));
    assert.deepEqual(await h.local(),source.local);
    assert.deepEqual(h.ctx.chatMetadata[key],source.remote);
    assert.equal(h.saves.length,0);
    assert.equal(await h.ui.restoreSnapshotSide(side,review.token),true);
    assert.equal(await agree(h),8);
    assert.equal(h.g.facts.get('F').content,side==='local'?original:other);
    assert.equal(!!h.g.facts.get('F').embedding,side==='local');
    assert.deepEqual((await h.db.recoveryPairs(id,uid,{revision:7})).local,source.local);
    assert.equal(h.ui.getState().snapshotReview,null);
    await assert.rejects(h.ui.restoreSnapshotSide('local',review.token));
});
test('知情权冲突、切聊天和确认期间的同版替换不能放行旧决定',async()=>{
    const h=await host(await pair('grant'));
    assert.equal(await h.sync(),false);
    const review=h.ui.getState().snapshotReview;
    assert.deepEqual([...review.fields],['角色知情权']);
    h.ctx.chatId='另一聊天';
    await assert.rejects(h.ui.restoreSnapshotSide('local',review.token));
    await assert.rejects(h.ui.exportSnapshotSide('backend',review.token));
    h.ctx.chatId=id;
    h.ctx.chatMetadata[key].graph.facts[0][1].content=other;
    await assert.rejects(h.ui.restoreSnapshotSide('local',review.token));
    assert.equal(h.saves.length,0);
    assert.equal(h.ctx.chatMetadata[key].graph.facts[0][1].content,other);
    assert.equal((await h.local())._syncMeta.revision,7);
    assert.equal(h.ui.getState().snapshotReview.fields.length,2);
});
test('空间不足、无法持久保存时不覆盖任一版本',async()=>{
    for (const mode of ['quota','volatile']) {
        const p=await pair('index'),h=await host(p);
        if (mode==='quota') h.storage.saveGraphWithUid=async()=>{throw Error('QuotaExceededError')};
        else h.storage.memoryOnly=true;
        assert.equal(await h.sync(),false);
        assert.deepEqual(await h.local(),p.local);
        assert.deepEqual(h.ctx.chatMetadata[key],p.remote);
        assert.equal(h.saves.length,0);
        assert.deepEqual(await h.db.recoveryPairs(id,uid),[]);
    }
});
test('新楼已发送且后台补向量时，仅更新匹配的事实及传闻向量，不携带实时状态',async t=>{
    const p=await pair('plain'),h=await host(p);
    assert.equal(await h.sync(),true);
    vectorApi(h,t);
    assert.equal(h.g.personaFloors.size,2);
    assert.equal(p.local.personaFloors.length,1);
    h.g.npcs.get(npc).profile={occupation:'未提交内容'};
    await h.ui.reindex();
    const saved=await h.local();
    assert.equal(saved.facts[0][1].embedding.length,3);
    assert.equal(saved.knowledgeEdges.find(([name])=>name==='陆离')[1][0][1].distortedEmbedding.length,3);
    assert.deepEqual(stripEmbeddingsFromSerialized(saved),stripEmbeddingsFromSerialized(p.local));
    assert.deepEqual(saved._syncMeta,p.local._syncMeta);
    assert.equal(h.saves.length,0);
    assert.equal(await agree(h),7);
    assert.equal(await h.sync(),true);
});
test('传输中的上一楼向量在下一轮中止后返回，重载无冲突',async t=>{
    const p=await pair('plain'),last=p.rows.pop(),h=await host(p);
    assert.equal(await h.sync(),true);
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    vectorApi(h,t,async()=>{started.resolve();await release.promise;});
    const work=h.ui.reindex();
    await started.promise;
    h.ctx.chat.push(last);
    await h.e.epistemicGraphInterceptor(structuredClone(h.ctx.chat),8192,()=>assert.fail('不应拦截'),'normal');
    await h.handlers.get('generation_stopped')();
    release.resolve();
    await work;
    assert.equal((await h.local()).facts[0][1].embedding.length,3);
    assert.equal(await agree(h),7);
    assert.equal(await h.sync(),true);
});
test('已有图谱落盘时取消，撤销向量且不附带新增楼层归属',async t=>{
    const p=await pair('plain'),h=await host(p);
    assert.equal(await h.sync(),true);
    vectorApi(h,t);
    const started=Promise.withResolvers(),resume=Promise.withResolvers();
    const save=h.storage.saveGraphWithUid;
    h.storage.saveGraphWithUid=async(...args)=>{
        const ok=await save(...args);
        started.resolve();
        await resume.promise;
        return ok;
    };
    const work=h.ui.reindex();
    await started.promise;
    h.ui.stop();
    resume.resolve();
    await work;
    assert.deepEqual(await h.local(),p.local);
    assert.equal(await agree(h),7);
});

test('压缩后端的同修订旧档也能核对，重启不再反复迁移',async()=>{
    const p=await pair('index');
    const padding='长存档'.repeat(5000);
    p.remote.graph.facts[0][1].content=padding;
    p.local.facts[0][1].content=padding;
    const packed=await buildBackendBackupEnvelopeAsync(p.remote.graph,{...meta,maxBytes:5000});
    assert.equal(packed.envelope.schema,2);
    const h=await host({...p,remote:packed.envelope});
    assert.equal(await h.sync(),true);
    assert.equal(await agree(h),8);
    assert.equal((await h.db.recoveryPairs(id,uid,{revision:7})).backend.facts[0][1].content,padding);
    assert.equal(await h.sync(),true);
    assert.equal(h.saves.length,1);
});

test('主档与分支归属不一致，不能在子聊天查看或覆盖源图谱',async()=>{
    const p=await pair('fact'),h=await host(p);
    h.ctx.chatId='副本';
    h.ctx.chatMetadata.main_chat=id;
    assert.equal(await h.sync(),false);
    assert.equal(h.ui.getState().snapshotReview,null);
    assert.deepEqual(await h.local(),p.local);
    assert.equal(h.saves.length,0);
});

test('另一窗口抢先写入或在确认前切换楼层，两份原件均不被旧决定覆盖',async()=>{
    const p=await pair('fact'),h=await host(p);
    assert.equal(await h.sync(),false);
    const review=h.ui.getState().snapshotReview;
    h.ctx.chat[2].swipe_id=1;
    await assert.rejects(h.ui.restoreSnapshotSide('backend',review.token));
    assert.deepEqual(await h.local(),p.local);
    const newer=structuredClone(p.local);
    newer._syncMeta.revision=8;
    const otherWindow=new GraphStorage();
    otherWindow.memoryFallback=h.db.memoryFallback;
    const save=h.storage.saveGraphWithUid;
    h.storage.saveGraphWithUid=async(...args)=>{
        await otherWindow.saveGraphWithUid(id,uid,newer);
        return save(...args);
    };
    await assert.rejects(h.ui.restoreSnapshotSide('backend',h.ui.getState().snapshotReview.token));
    assert.deepEqual(await h.local(),newer);
    assert.deepEqual(h.ctx.chatMetadata[key],p.remote);
    assert.deepEqual(await h.db.recoveryPairs(id,uid),[]);
});

test('酒馆保存未确认时保留本机修复和双份原件，重新打开后补同步',async()=>{
    const p=await pair('index'),h=await host(p);
    h.ctx.saveMetadata=async()=>false;
    assert.equal(await h.sync(),true);
    await tick();
    assert.equal(h.ui.getState().inspector.backendSyncStatus,'error');
    assert.equal((await h.local())._syncMeta.revision,8);
    assert.deepEqual(await h.db.recoveryPairs(id,uid),[7]);
    const reload=await host({rows:p.rows,remote:p.remote},h.db);
    assert.equal(await reload.sync(),true);
    assert.equal(await agree(reload),8);
    assert.deepEqual((await reload.db.recoveryPairs(id,uid,{revision:7})).local,p.local);
});

test('3.0 重开同版旧档保留原始副本和旧修订，首次正常写入后两端一致',async()=>{
    const source=await pair('plain');
    source.local.roleSchema=source.remote.graph.roleSchema=1;
    const h=await host(source);
    await h.db.upgradeCopy(id,{facts:[]});
    const copy=()=>h.db.upgradeCopy(id,null,{version:300,read:true});
    assert.equal(await h.sync(),true);
    assert.equal(await agree(h),7);
    assert.deepEqual(await copy(),source.local);
    assert.equal(h.saves.length,0);
    assert.equal(h.ui.getState().snapshotReview,null);
    const file=await h.ui.exportUpgradeCopy();
    assert.equal(file.filename,'Haro-before-3.0.0.json');
    assert.ok(JSON.stringify(file.json).includes(original));
    assert.equal(await h.e.persistCurrentGraph(id),true);
    assert.equal(await agree(h),8);
    assert.equal((await h.local()).roleSchema,2);
    const again=await host({rows:source.rows,remote:h.ctx.chatMetadata[key]},h.db);
    assert.equal(await again.sync(),true);
    assert.equal(await agree(again),8);
    assert.equal(again.g.facts.get('F').content,original);
    assert.deepEqual(await copy(),source.local);
    assert.deepEqual(await h.db.upgradeCopy(id,null,{read:true}),{facts:[]});
    assert.equal(again.saves.length,0);
});
