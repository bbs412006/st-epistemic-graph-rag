import {GraphStorage} from "../db_store.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';
import {readFileSync} from 'node:fs';
import {bootHarness} from './host_fixture.mjs';
import {floorStamp} from '../backfill.js';
import {analysisSnapshot} from '../analysis_snapshot.js';
import {visibleLexicon} from '../recall_lexicon.js';
import {createTaskRegistry,interruptedTasks} from '../task_registry.js';
import {dispatchTurns} from '../task_scheduler.js';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';

const story='沈星在渡口接过信封。';
const speaker='沈星';
const npc=mes=>({mes:'<ta_zh>'+mes+'</ta_zh>',name:speaker,swipe_id:0,is_user:false,extra:{}});
const player=()=>({mes:'继续',name:'林舟',is_user:true,extra:{}});
const id='scope';
async function host(){
    const chat=[player(),npc(story)];
    const {ctx,graph:g,idxSandbox:e,handlers,wandActions:ui}=await bootHarness({chatId:id,chat});
    e.analysisSnapshot=analysisSnapshot;
    Object.assign(ctx,{name1:'林舟',user_avatar:'p',async saveMetadata(){}});
    Object.assign(e.getSettings(),{analysisAccess:'public',includeTags:'ta_zh',enabled:true,
        autoSeedProfileFromLore:false,speakerMode:'manual',activeSpeaker:speaker,realtimeBuildMode:'inline'});
    await g.ingestEvent({event:{id:'evt_msg_1',messageId:1,floorStamp:floorStamp(chat[1]),swipe:0,participants:[speaker]},
        facts:[{id:'a',content:story,entities:[speaker]}],
        epistemicGrants:[{npcId:speaker,factId:'a',sourceType:'ACTOR'}]}, {skipEmbedding:true});
    const bridge=e.window.__haroMemory__;
    const query={chatId:id,purpose:'analysis',fromIndex:0,toIndex:1,perspective:'public'};
    return {ctx,g,e,handlers,ui,chat,bridge,query};
}

test('运行时入口只做组装，适配模块无循环或反向入口依赖',()=>{
    const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
    const seen=new Set();
    const visit=(name,path=[])=>{
        assert.ok(!path.includes(name),path.concat(name).join(' → '));
        if (seen.has(name)) return;
        const source=read(name);
        if(name!=='index.js' && !source.startsWith('// Haro runtime')) return;
        seen.add(name);
        for(const [,file] of source.matchAll(/^import\b[^;]+?\bfrom\s+['"]\.\/([\w.-]+\.js)['"]/gm)) visit(file,[...path,name]);
    };
    visit('index.js');
    assert.ok(seen.has('host_events.js') && seen.has('graph_commit.js') && seen.has('task_registry.js'));
    assert.doesNotMatch(read('index.js'),/\.ingestEvent\(|\bgenerateSummary\(|eventSource\.on\(|\.saveGraphWithUid\(/);
    for(const f of ['recall_engine','memory_prompt','branch_recovery','role_profiles','knowledge_engine','graph_snapshot']){
        assert.doesNotMatch(read(f+'.js'),/from ['"][^'"]*\/(?:index|runtime_session|host_events|memory_panel|long_term_graph_rag)\.js/);
    }
});

test('调度收尾出现异常也不能饿死后续任务',async()=>{
    const events=[];
    const entry=n=>({priority:1,run(){events.push(n);return n;},resolve:v=>events.push(v*10),
        release:()=>{if(n===1)throw Error('release');},reject:e=>events.push(e.message)});
    await dispatchTurns({queue:[entry(1),entry(2)],finish:()=>events.push('done')},()=>events.push('idle'));
    assert.deepEqual(events,[1,'release',2,20,'idle','done']);
});

test('任务中断标记按标签页和聊天隔离，恢复只读一次且不含模型材料',()=>{
    const memory=new Map();
    const original=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
    Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{
        getItem:k=>memory.get(k),setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k)}});
    try {
        const ledger=createTaskRegistry();
        const row=ledger.register(id,'backfill',{floor:2,owner:{address:'private',model:'secret',prompt:'hidden'}});
        assert.equal(memory.size,0);
        ledger.start(row);
        assert.doesNotMatch(JSON.stringify([...memory.values()]),/private|secret|hidden/);
        assert.deepEqual(interruptedTasks('another'),[]);
        assert.deepEqual(interruptedTasks(id),[{phase:'backfill',floor:2}]);
        assert.deepEqual(interruptedTasks(id),[]);
        ledger.cancel();
        assert.equal(row.owner.stop,true);
        assert.equal(ledger.snapshot(id).length,0);
    } finally {
        if(original)Object.defineProperty(globalThis,'sessionStorage',original);
        else delete globalThis.sessionStorage;
    }
});

test('同名聊天重开前已经排队的写入不得跨代执行',async()=>{
    const {e}=await host();
    const gate=Promise.withResolvers(), old=e.enqueueGraphWrite(id,()=>gate.promise);
    let calls=0;
    const stale=e.enqueueGraphWrite(id,()=>++calls);
    await flush();
    vm.runInNewContext('storeState.sessionEpoch++',e);
    gate.resolve(true);
    await old;
    assert.equal(await stale,false);
    assert.equal(calls,0);
    assert.equal(await e.enqueueGraphWrite(id,()=>++calls),1);
});

test('保存期间切换候选，前台始终只能读上次已提交版本，撤回候选写入',async()=>{
    const {e,g,chat}=await host();
    e.publishLocal(id,g.serialize());
    const gate=Promise.withResolvers(), entered=Promise.withResolvers();
    const writes=[];
    const storage=vm.runInNewContext('storage',e);
    storage.saveGraphWithUid=async(_,uid,data)=>{writes.push(data);entered.resolve();await gate.promise;return true};
    const staged=new Graph();
    staged.deserialize(structuredClone(g.serialize()));
    staged.removeFact('a');
    const save=e.enqueueGraphWrite(id,()=>e.commitStagedGraph(id,staged.serialize(),{valid:()=>chat[1].swipe_id===0,targetGraph:staged}));
    await entered.promise;
    assert.ok(e.graphForSend(id).facts.has('a'));
    chat[1].swipe_id=1;
    gate.resolve();
    assert.equal(await save,false);
    assert.equal(writes.length,2);
    assert.ok(writes.at(-1).facts.some(([fid])=>fid==='a'));
    assert.ok(g.facts.has('a'));
});

test('向量任务期间只读快照可用，模型任务待其结束才取得执行权',async()=>{
    const {e,bridge,query,chat}=await host();
    const gate=Promise.withResolvers();
    const running=e.queueTurnTask(id,'vector',()=>gate.promise);
    await flush();
    const first=bridge.readiness(query);
    assert.ok(first.ready && !first.canRun);
    assert.equal(bridge.getAnalysisSnapshot(query),null);
    assert.ok(bridge.getAnalysisSnapshot({...query,branch:first.branch}));
    let claimed=false;
    const wait=bridge.prepareScope(query).then(r=>{claimed=true;return r});
    await flush(); assert.equal(claimed,false);
    gate.resolve();await running;
    const permit=await wait;
    assert.equal(permit.canRun,true);
    const token=bridge.acquireAnalysis({...query,branch:permit.branch});
    assert.equal(token.current(),true);
    assert.equal(bridge.acquireAnalysis({...query,branch:permit.branch}),null);
    assert.equal(bridge.readiness(query).canRun,false);
    chat[1].swipe_id=1;
    assert.equal(token.current(),false);
    token.close();token.close();
    assert.equal(bridge.getAnalysisSnapshot({...query,branch:permit.branch}),null);
});

test('跨范围、跨视角、无效批次及撤回权限禁止复用已核验的快照',async()=>{
    const {e,query,bridge}=await host();
    const check=bridge.readiness(query);
    assert.ok(check.ready);
    for (const params of [{fromIndex:1},{toIndex:0},{perspective:'director'},{chatId:'other'},{writing:true}])
        assert.equal(bridge.getAnalysisSnapshot({...query,...params,branch:check.branch}),null);
    for(const floors of [[1,1],[-1],[5],[]]) assert.equal(bridge.readiness({chatId:id,purpose:'archive',floors}).ready,false);
    e.getSettings().analysisAccess='off';
    assert.equal(bridge.getAnalysisSnapshot({...query,branch:check.branch}),null);
});

test('档案或向量维护不得与手动任务重复占用接口，释放后可重试',async()=>{
    const {e,bridge}=await host();
    const one=e.beginManualJob('repair',{chatId:id});
    assert.throws(()=>e.beginManualJob('judge',{chatId:id}),/任务/);
    assert.equal(bridge.isBusy(),true);
    e.finishManualJob(one);
    const two=e.beginManualJob('judge',{chatId:id});
    e.finishManualJob(one);
    assert.equal(bridge.isBusy(),true);
    e.finishManualJob(two);
    assert.equal(bridge.isBusy(),false);
});

test('分词缓存按角色和可见词表隔离，修订、失真、旧词表及显式增补均不能污染结果',()=>{
    const edges=new Map(), other=new Map(), fact={};
    const words=visibleLexicon(edges,['沈星']);
    const tokens=words.read(fact,'沈星收信');
    tokens.add('跨轮污染');
    assert.ok(!words.read(fact,'沈星收信').has('跨轮污染'));
    assert.notEqual(visibleLexicon(other,['沈星']),words);
    assert.notEqual(visibleLexicon(edges,['沈星','密令']),words);
    assert.equal(words.read(fact,'钥匙').has('沈星'),false);
});

test('撤销授权发生在向量等待期间，只重新核验本地权限，绝不再次调用模型',async()=>{
    const {g}=await host();
    const gate=Promise.withResolvers();let calls=0;
    g.embedder={spaceId:'space',dimension:1,revision:1,embedText(){calls++;return gate.promise}};
    Object.assign(g.facts.get('a'),{embedding:[1],embeddingSpace:'space'});
    const query=g.retrieveContextForNpc({npcId:speaker,queryText:'渡口',currentMsgId:2});
    await flush();assert.equal(calls,1);
    g.revokeKnowledge(speaker,'a');
    gate.resolve([1]);
    const answer=await query;
    assert.equal(answer.activeFacts.length,0);
    assert.equal(calls,1);
});

test('发送前更正、撤销或删除已选记忆将使该份请求凭据失效',async()=>{
    for (const action of ['revoke','edit','remove']) {
        const {g}=await host();
        const receipt=g.captureDeliveryEvidence(new Map([[speaker,[{factId:'a'}]]]),1);
        assert.equal(g.validDeliveryEvidence(receipt),true);
        if(action==='revoke')g.revokeKnowledge(speaker,'a');
        if(action==='edit')g.facts.get('a').content='更正。';
        if(action==='remove')g.removeFact('a');
        assert.equal(g.validDeliveryEvidence(receipt),false);
    }
});

test('撤销回填后只撤销相应来源的 NPC 档案变化，存档重载和同楼手改不丢失',()=>{
    const g=new Graph();
    g.ensureNpc(speaker);
    g.updateNpcProfile(speaker,{role:'值班员'},{source:'lorebook',recordRevision:false});
    const text='沈星正式接任渡口主管。';
    const fact={id:'x',content:text,quote:text,state:{entity:speaker,field:'职业',value:'渡口主管'}};
    assert.equal(g.projectProfileChanges([fact],2,text,[],'raw-2'),1);
    g.updateNpcProfile(speaker,{appearance:'蓝衣'},{floor:2,source:'manual'});
    g.deserialize(structuredClone(g.serialize()));
    assert.equal(g.getNpcProfile(speaker).role,'渡口主管');
    g.retractProfileSources(new Set(['raw-2']));
    assert.equal(g.getNpcProfile(speaker).role,'值班员');
    assert.equal(g.getNpcProfile(speaker).appearance,'蓝衣');
});

test('数据库被阻塞时解除等待，丢弃迟到连接，重试和版本升级使用独立新连接',async()=>{
    const original=Object.getOwnPropertyDescriptor(globalThis,'indexedDB');
    const requests=[];
    Object.defineProperty(globalThis,'indexedDB',{configurable:true,value:{
        open(){const request={};requests.push(request);return request;}
    }});
    try {
        const storage=new GraphStorage();
        const a=storage.init(),b=storage.init();
        assert.equal(requests.length,1);
        requests[0].onblocked();
        for (const p of [a,b]) await assert.rejects(p,{code:'GRAPH_STORAGE_BLOCKED'});
        let closed=0;
        const ok=idx=>requests[idx].onsuccess({target:{result:{close(){closed++}}}});
        const retry=storage.init();
        ok(1);
        const db=await retry;
        ok(0);
        assert.equal(closed,1);
        assert.equal(storage.db,db);
        assert.equal(storage.memoryOnly,false);
        db.onversionchange();
        assert.equal(closed,2);
        assert.equal(storage.db,null);
    } finally {
        if(original)Object.defineProperty(globalThis,'indexedDB',original);
        else delete globalThis.indexedDB;
    }
});

test('存储超时必须先中止未提交的事务，并且不记录成功修订',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    const storage=new GraphStorage();
    const tx=new EventTarget();
    let aborts=0;
    tx.objectStore=()=>({put(){}});
    tx.abort=()=>{aborts++;tx.dispatchEvent(new Event('abort'));};
    storage.db={transaction:()=>tx};
    const writing=storage.saveGraphWithUid(id,'u',{});
    await flush();
    t.mock.timers.tick(30001);
    await assert.rejects(writing,{code:'GRAPH_STORAGE_TIMEOUT'});
    assert.equal(aborts,1);
    assert.equal(storage.observed.size,0);
});

test('等待不回应的总结书时也能停止回填，释放任务后迟到内容不写图', {timeout:12000},async()=>{
    const {ui,e,ctx,g}=await host();
    const entered=Promise.withResolvers(), book=Promise.withResolvers();
    ctx.chatMetadata.world_info='雾港';
    ctx.loadWorldInfo=()=>{entered.resolve();return book.promise;};
    e.generateSummary=assert.fail;
    const running=ui.start('book');
    await Promise.race([entered.promise,running.then(()=>assert.fail('未进入总结书读取'))]);
    ui.stop();
    const result=await running;
    assert.equal(result.aborted,true);
    assert.equal(e.turnBusy(id),false);
    const version=g.graphVersion;
    book.resolve({entries:{}});
    await flush();
    assert.equal(g.graphVersion,version);
});

test('回填同一楼的主角与 NPC 时只核对一次档案，重跑不追加记忆或请求',async()=>{
    const hero='林舟正式接任渡口主管。', other='沈星右手腕扭伤。';
    const chat=[player(),npc(hero+other)];
    const {ctx,idxSandbox:env,graph:g,wandActions:ui}=await bootHarness({chat,withBridge:false});
    Object.assign(ctx,{name1:'林舟',user_avatar:'p',async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{includeTags:'ta_zh',autoHideCoveredFloors:false,autoSeedProfileFromLore:false});
    let requests=0,projections=0;
    class ObservedGraph extends Graph {
        projectProfileChanges(...args) {projections++;return super.projectProfileChanges(...args);}
    }
    Object.assign(env,{LongTermEpistemicGraph:ObservedGraph,structuredClone,refreshMemoryPanel(){},
        generateSummary:async()=>{requests++;return JSON.stringify({items:[{
            source:0,participants:[speaker],facts:[
                {id:'a',content:hero,quote:hero,entities:['user']},
                {id:'b',content:other,quote:other,entities:[speaker]}],
            grants:[{npcId:speaker,factId:'b',sourceType:'ACTOR',quote:other}]
        }]});}});
    await ui.start('gap');
    assert.equal(g.getStructuredNpcProfile(g.activePersonaId).fields.role,'渡口主管');
    assert.equal(g.getNpcProfile(speaker).health,'右手腕扭伤');
    assert.equal(projections,1);
    await ui.start('gap');
    assert.equal(requests,1);
    assert.equal(g.facts.size,2);
    assert.equal(g.knowledgeEdges.get(speaker).size,1);
    assert.equal(g.knowledgeEdges.get(g.activePersonaId)?.size||0,0);
});
