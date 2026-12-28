import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';
import {setImmediate as flush} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {createMemoryLogStore} from '../memory_logs.js';
import {GraphStorage} from '../db_store.js';
import * as lore from '../lore_profile_sync.js';

const name='沈星', line='沈星把车票收进了口袋。';
const player=()=>({name:'林舟',is_user:true,mes:'我点头。'});
const ai=mes=>({name,is_user:false,mes,swipe_id:0});
const body=v=>'<ta_zh>'+v+'</ta_zh>';
const claim=(content=line)=>({present:[name],facts:[{id:'f1',content,quote:content}],grants:[
    {npcId:name,factId:'f1',sourceType:'ACTOR',quote:content}]});
const inline=(content=line,extra={})=>ai(body(content)+'<ta_graph_delta>'+JSON.stringify({...claim(content),...extra})+'</ta_graph_delta>');
const raw=()=>ai(body(line));

async function make() {
    const h=await bootHarness({chatId:'flow',chat:[player()]});
    const {ctx,idxSandbox:env,graph,handlers,wandActions:ui}=h;
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){}});
    Object.assign(ctx,{name1:'林舟',characterId:0,async saveMetadata(){}});
    Object.assign(env.getSettings(),{realtimeBuildMode:'hybrid',includeTags:'ta_zh',autoSeedProfileFromLore:false,
        autoHideCoveredFloors:false,summaryApi:{mode:'profile',profileId:'fixture'}});
    let now=1000;
    env.Date=class extends Date {static now(){return now;}};
    const calls=[];
    let respond=()=>claim();
    env.generateSummary=async(_,options)=>{
        calls.push(options);
        return JSON.stringify(await respond(options,calls.length));
    };
    const drain=async()=>{
        for(let i=0;i<10;i++){
            const chain=vm.runInNewContext('jobState.silentExtractChain',env);
            await chain;
            await flush();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',env))return;
        }
        assert.fail('后台队列没有收束');
    };
    async function receive(row) {
        if (!ctx.chat.at(-1)?.is_user)ctx.chat.push(player());
        const i=ctx.chat.push(row)-1;
        await handlers.get('message_received')(i);
        await drain();
    }
    return {...h,env,ui,graph,drain,receive,calls,respond:f=>{respond=f;},
        timeline:()=>ui.getLogs().timeline,advance:async dt=>{now+=dt;env.resumeRecovery();await drain();}};
}

test('空世界书晚到、已匹配条目改版与手动清空均有明确结果',async()=>{
    const h=await make();
    const cfg=h.env.getSettings();
    Object.assign(cfg,{autoSeedProfileFromLore:true,analysisApi:{mode:'tavern'}});
    const entries=[];
    h.ctx.characters[0].data={character_book:{entries}};
    const profile=()=>h.graph.getNpcProfile(name);
    await h.receive(inline());
    assert.equal(profile().loreSeeded,false);
    assert.equal(profile().loreStatus,'missing');
    entries.push({key:[name],comment:name,content:'沈星\n职业：渡船船长\n外貌：短发'});
    await h.receive(inline('沈星登船了。'));
    assert.equal(profile().role,'渡船船长');
    entries[0].content='沈星\n职业：码头主管';
    h.env.recheckRecentProfiles();
    await h.drain();
    assert.equal(profile().role,'码头主管');
    await h.ui.saveNpcProfile(name,{role:''});
    entries[0].content='沈星\n职业：调度员';
    await h.receive(inline('沈星走进屋里。'));
    assert.equal(profile().role,'');
    assert.ok(profile().manualFields.includes('role'));
    assert.deepEqual(profile().protectedFields,[]);
    await h.receive(inline('沈星接任了新职务。',{profilePatches:[{npc:name,role:'新职务'}]}));
    assert.equal(profile().role,'新职务');
    assert.equal(h.calls.length,0);
});

test('没有档案补丁也能更新痊愈状态，否定、回忆和假引文不覆盖，撤楼后恢复',async()=>{
    const h=await make();
    const p=()=>h.graph.getNpcProfile(name);
    await h.receive(inline('沈星右臂骨折了。'));
    assert.equal(p().health,'右臂骨折');
    await h.receive(inline('沈星的右臂还没有痊愈。',{profilePatches:[{npc:name,quote:'他已经痊愈。',status:'虚假痊愈'}]}));
    assert.equal(p().health,'右臂骨折');
    await h.receive(inline('沈星的右臂已经痊愈。'));
    assert.equal(p().health,'右臂已痊愈');
    await h.receive(inline('回忆里沈星右臂骨折了。'));
    assert.equal(p().health,'右臂已痊愈');
    h.ctx.chat.splice(4);
    await h.handlers.get('message_deleted')(4);
    assert.equal(p().health,'右臂骨折');
});

test('迟到变更按剧情顺序重算，手改保护同楼及之前基准且不锁死后续剧情',()=>{
    const g=new Graph();
    const update=(floor,status,source='story')=>g.updateNpcProfile(name,{status},{source,floor});
    update(8,'痊愈');update(6,'骨折');update(2,'登船');
    assert.equal(g.getNpcProfileAtFloor(name,1).status,'');
    assert.equal(g.getNpcProfileAtFloor(name,7).status,'骨折');
    assert.equal(g.getNpcProfile(name).status,'痊愈');
    update(9,'已下船','manual');
    update(7,'旧楼误抽');
    assert.equal(g.getNpcProfileAtFloor(name,9).status,'已下船');
    update(10,'在船上');
    const copy=new Graph();copy.deserialize(g.serialize());
    assert.equal(copy.getNpcProfile(name).status,'在船上');
    copy.rollbackProfileAtFloor(10);
    assert.equal(copy.getNpcProfile(name).status,'已下船');
    copy.rollbackProfileAtFloor(9);
    assert.equal(copy.getNpcProfile(name).status,'痊愈');
    copy.rollbackProfileAtFloor(8);
    assert.equal(copy.getNpcProfile(name).status,'骨折');
});

test('429 冷却遵守服务端等待时间，重载恢复后只调用一次，成功即清除',async()=>{
    const h=await make();
    let saved;
    const storage=vm.runInNewContext('storage',h.env);
    storage.saveGraphWithUid=async(_,uid,data)=>{saved=structuredClone(data);return true;};
    storage.loadGraph=async()=>structuredClone(saved);
    h.respond((_,n)=>{if(n===1)throw Object.assign(Error('PRIVATE'),{status:429,retryAfterMs:3000});return claim();});
    await h.receive(raw());
    assert.equal(saved._failedRealtime[0].code,'limited');
    assert.doesNotMatch(JSON.stringify(saved._failedRealtime),/PRIVATE|沈星|口袋|林舟/);
    vm.runInNewContext('buildState.failedSilentJobs.clear();buildState.connectionHold=null;',h.env);
    await h.handlers.get('chat_changed')();
    await h.advance(2999);
    assert.equal(h.calls.length,1);
    await h.advance(1);
    assert.equal(h.calls.length,2);
    assert.equal(saved._failedRealtime.length,0);
    assert.equal(h.graph.facts.size,1);
    assert.ok(h.timeline().some(r=>r.code==='restored'));
    assert.ok(h.timeline().some(r=>r.code==='limited' && /429/.test(r.detail)));
    assert.doesNotMatch(JSON.stringify(h.timeline()),/PRIVATE|沈星|口袋|林舟/);
});
test('网络异常有界重试，凭据错误与超时不会反复请求',async()=>{
    for(const [status,expected] of [[503,3],[401,1],[403,1],[404,1],[408,1]]){
        const h=await make();
        h.respond(()=>{throw Object.assign(Error('PRIVATE'),{status});});
        await h.receive(raw());
        for(let i=0;i<4;i++)await h.advance(120000);
        assert.equal(h.calls.length,expected);
        assert.equal(h.ui.getState().inspector.silentFailures.length,1);
        h.respond(()=>claim());
        assert.equal(h.ui.retrySilentFailures(),1);
        await h.drain();
        assert.equal(h.graph.facts.size,1);
    }
});
test('断网与暂停保留进度，恢复按来源核验，已删除来源不复活',async()=>{
    const h=await make();
    h.ui.toggleBackground();
    await h.receive(raw());
    assert.equal(h.calls.length,0);
    h.ui.toggleBackground();
    await h.drain();
    assert.equal(h.calls.length,1);
    h.env.navigator.onLine=false;
    await h.receive(raw());
    assert.equal(h.calls.length,1);
    h.ctx.chat.splice(2);
    await h.handlers.get('message_deleted')(2);
    h.env.navigator.onLine=true;
    await h.advance(20000);
    assert.equal(h.calls.length,1);
});

test('首轮副接口慢时内联已保存，正文发送不等待，晚到开场不能回滚新状态',async()=>{
    const h=await make(), started=Promise.withResolvers(),release=Promise.withResolvers();
    const open='沈星右臂骨折了。';
    h.ctx.chat=[ai(open)];
    await h.handlers.get('chat_changed')();
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(1);
    h.respond(()=>{started.resolve();return release.promise;});
    h.ctx.chat.push(inline('沈星右臂痊愈了。'));
    await h.handlers.get('message_received')(2,'normal');
    await started.promise;
    await h.env.window.__haroMemory__.status();
    await vm.runInNewContext('storeState.writeQueue',h.env);
    await flush();
    assert.equal(h.graph.getNpcProfile(name).health,'右臂已痊愈');
    h.ctx.chat.push(player());
    await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat),8192,assert.fail,'normal');
    assert.ok(h.timeline().some(r=>r.code==='fast'));
    release.resolve(claim(open));await h.drain();
    assert.equal(h.graph.getNpcProfile(name).health,'右臂已痊愈');
    assert.equal(h.graph.getNpcProfileAtFloor(name,0).health,'右臂骨折');
});

test('诊断只保存白名单数值，聊天隔离，持久化、上限、清空及损坏数据',()=>{
    const disk=new Map();
    const storage={getItem:k=>disk.get(k),setItem:(k,v)=>disk.set(k,v),removeItem:k=>disk.delete(k)};
    const open=()=>createMemoryLogStore({storage});
    let logs=open();
    for(let i=0;i<205;i++)logs.trace('chat',{code:'retry',id:i+1,ms:35,body:'PRIVATE',fields:'PRIVATE',http:429,floor:i});
    logs.trace('chat',{code:'PRIVATE'});
    assert.equal(logs.timeline('chat').length,180);
    assert.equal(logs.timeline('other').length,0);
    assert.doesNotMatch([...disk.values()].join(''),/PRIVATE/);
    logs=open();
    assert.match(logs.timeline('chat')[0].detail,/429/);
    logs.clearChat('chat');
    assert.equal(open().timeline('chat').length,0);
    disk.set('haro.flow.v2.chat',JSON.stringify([{time:5,code:'retry',detail:'PRIVATE',http:'PRIVATE'}]));
    assert.doesNotMatch(JSON.stringify(open().timeline('chat')),/PRIVATE/);
});

test('两个窗口同版本写回只允许一个提交',async()=>{
    const a=new GraphStorage(),b=new GraphStorage();
    b.memoryFallback=a.memoryFallback;
    const put=(db,n)=>db.saveGraphWithUid('A','UID',{_syncMeta:{revision:n},n},{guard:true});
    await put(a,1);await b.loadGraphByMeta('A',{uid:'UID'});
    await put(a,2);
    await assert.rejects(put(b,2),e=>e.code==='GRAPH_CONFLICT');
    assert.equal((await b.loadGraphByMeta('A',{uid:'UID'})).graph.n,2);
    await put(b,3);
});


test('长回复的第二片限流，第一片就地保存，恢复时只请求缺片',async()=>{
    const h=await make();
    const end='沈星摘下了头上的帽子。';
    h.respond((_,n)=>{
        if(n===2)throw Object.assign(Error('限流'),{status:429,retryAfterMs:3000});
        return claim(n===1 ? line : end);
    });
    await h.receive(ai(body(line+'微风拂面。'.repeat(930)+end)));
    assert.equal(h.calls.length,2);
    assert.equal(h.graph.facts.size,1);
    assert.equal(h.ui.getState().inspector.silentFailures.length,1);
    await h.advance(3000);
    assert.equal(h.calls.length,3);
    assert.ok(h.timeline().some(e=>e.code==='reused'));
    assert.deepEqual(new Set([...h.graph.facts.values()].map(f=>f.content)),new Set([line,end]));
    assert.equal(h.graph.facts.size,2);
    assert.equal(h.ui.getState().inspector.silentFailures.length,0);
});

test('已完成的内联只需补存，即便没有副接口也能重试，保存前不发布',async()=>{
    const h=await make();
    h.env.getSettings().realtimeBuildMode='inline';
    const storage=vm.runInNewContext('storage',h.env);
    let fail=true;
    storage.saveGraphWithUid=async()=>{if(fail)throw Error('QuotaExceededError');return true;};
    h.ctx.chat.push(inline());
    await h.handlers.get('message_received')(1,'normal');
    await flush();await h.drain();
    assert.equal(h.graph.facts.size,1);
    assert.equal(h.env.graphForSend('flow').facts.size,0);
    fail=false;
    assert.equal(h.ui.retrySilentFailures(),1);
    await vm.runInNewContext('storeState.writeQueue',h.env);
    assert.equal(h.env.graphForSend('flow').facts.size,1);
    assert.equal(h.calls.length,0);
    assert.ok(h.timeline().some(e=>e.code==='resumeSave'));
});

test('宿主备份无响应不阻塞后续五轮，恢复后只同步最新版本',async()=>{
    const h=await make();
    h.env.setTimeout=setTimeout;
    const release=Promise.withResolvers();
    let writes=0;
    h.ctx.saveMetadata=async()=>{writes++;if(writes===1)await release.promise;};
    await h.receive(inline());
    for(let i=1;i<=5;i++) await h.receive(inline('沈星走到了第'+i+'扇门前。'));
    assert.equal(h.graph.facts.size,6);
    assert.equal(writes,1);
    assert.ok(h.timeline().some(e=>e.code==='syncPending'));
    release.resolve();await flush();
    assert.equal(writes,2);
    assert.equal(h.calls.length,0);
    assert.equal(h.timeline().filter(e=>e.code==='sync').length,1);
});

test('宿主备份失败只重试备份，聊天切换后旧计时器不能覆盖其他聊天',async()=>{
    const h=await make();
    const tasks=[];
    h.env.setTimeout=(fn,delay)=>{if(delay===10000 || delay===60000)tasks.push(fn);return 1;};
    let writes=0;
    h.ctx.saveMetadata=async()=>{writes++;throw Error('离线');};
    await h.receive(inline());
    assert.equal(tasks.length,1);
    tasks.shift()();await flush();
    assert.equal(writes,2);
    assert.equal(tasks.length,1);
    h.ctx.chatId='other';
    tasks.shift()();await flush();
    assert.equal(writes,2);
    assert.equal(h.calls.length,0);
    assert.equal(h.graph.facts.size,1);
});

test('同一聊天连续两楼未提交的收楼记录可以恢复，换页后旧记录失效',async()=>{
    const h=await make(), disk=new Map();
    h.env.localStorage={getItem:k=>disk.get(k),setItem:(k,v)=>disk.set(k,v),removeItem:k=>disk.delete(k)};
    for (const [i,text] of [line,'沈星挥手。','沈星走进屋内。'].entries()) {
        if(i)h.ctx.chat.push(player());
        const floor=h.ctx.chat.push(inline(text))-1;
        h.env.saveReceipt(h.ctx,h.env.silentSource(h.ctx,floor));
    }
    assert.doesNotMatch([...disk.values()].join(''),/沈星|林舟|口袋/);
    h.ctx.chat[5].swipe_id++;
    await h.env.recoverReceipt(h.ctx);await h.drain();
    assert.equal(h.graph.facts.size,2);
    await h.env.recoverReceipt(h.ctx);await h.drain();
    assert.equal(h.graph.facts.size,2);
    assert.equal(h.calls.length,0);
});

test('手动清空图谱会作废旧的限流和恢复记录',async()=>{
    const h=await make();
    h.respond(()=>{throw Object.assign(Error(),{status:429,retryAfterMs:3000});});
    await h.receive(raw());
    await h.ui.clearGraph();
    await h.advance(10000);
    assert.equal(h.calls.length,1);
    assert.equal(h.ui.getState().inspector.silentFailures.length,0);
});


test('世界书加载失败保留已核实字段，确认来源消失只撤回世界书独有字段',async()=>{
    const h=await make();
    Object.assign(h.env.getSettings(),{autoSeedProfileFromLore:true,analysisApi:{mode:'tavern'}});
    h.ctx.characters[0].data={extensions:{world:'旅人'}};
    let book={entries:[{key:[name],comment:name,content:'沈星\n职业：渡船船长\n外貌：短发'}]};
    h.ctx.loadWorldInfo=async()=>book;
    const profile=()=>h.graph.getNpcProfile(name);
    await h.receive(inline());
    assert.equal(profile().role,'渡船船长');
    await h.ui.saveNpcProfile(name,{appearance:'白发'});
    book=null;
    await h.receive(inline('沈星放下茶杯。'));
    assert.equal(profile().role,'渡船船长');
    assert.equal(profile().loreStatus,'waiting');
    book={entries:[]};
    await h.receive(inline('沈星打开房门。'));
    assert.equal(profile().role,'');
    assert.equal(profile().appearance,'白发');
    assert.ok(h.timeline().some(e=>e.code==='withdrawn'));
});

test('额度用尽停止共用接口，指定楼重试不消耗其他待补楼层',async()=>{
    const h=await make();
    const msg='沈星戴上了帽子。';
    h.respond((opts,n)=>{
        if(n===1){
            opts.diagnostics.providerCode='insufficient_quota';
            throw Object.assign(Error('PRIVATE'),{status:429});
        }
        return claim(msg);
    });
    await h.receive(raw());
    await h.receive(ai(body(msg)));
    await h.advance(900000);
    assert.equal(h.calls.length,1);
    assert.equal(h.ui.getState().inspector.silentFailures.length,2);
    assert.ok(h.timeline().some(e=>e.code==='quota'));
    assert.equal(h.ui.retrySilentFailures(3),1);
    await h.drain();
    assert.equal(h.calls.length,2);
    assert.equal(h.graph.facts.size,1);
    assert.equal(h.ui.getState().inspector.silentFailures[0].floor,1);
});

test('同一任务队列优先实时补建，所有自动调用串行且旧工作不会一直饥饿',async()=>{
    const h=await make(), order=[];
    let running=0;
    const add=(type,id)=>h.env.queueTurnTask('flow',type,async()=>{
        assert.equal(running++,0);
        order.push(id);await flush();running--;
    });
    await Promise.all([add('vector','旧向量'),add('judge','评分'),add('profiles','建档'),add('graph',0),add('graph',2),add('graph',4),add('graph',6)]);
    assert.deepEqual(order,[0,2,4,'旧向量',6,'建档','评分']);
});

test('一千楼内乱序写入、迟到补档与撤回，按最后有效来源逐字段重算',()=>{
    const g=new Graph();
    let seed=234567;
    const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;};
    const rows=Array.from({length:1000},(_,floor)=>({floor,npc:'角色'+floor%12,field:['role','status','appearance'][Math.floor(random()*3)],value:'状态'+floor}));
    const shuffled=rows.slice();
    for(let i=999;i>0;i--){const j=Math.floor(random()*(i+1));[shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]];}
    const put=row=>g.updateNpcProfile(row.npc,{[row.field]:row.value},{floor:row.floor,source:'story'});
    shuffled.forEach(put);
    for(const row of shuffled.slice(0,200)){
        g.rollbackProfileAtFloor(row.floor);
        if(row.floor%2){row.value='重抽'+row.floor;put(row);}
        else row.removed=true;
    }
    const restored=new Graph();
    restored.deserialize(g.serialize());
    for (let i=0;i<12;i++)for(let floor=0;floor<1000;floor+=13){
        const npc='角色'+i;
        const state=restored.getNpcProfileAtFloor(npc,floor);
        for(const key of ['role','appearance','status']){
            const latest=rows.findLast(v=>!v.removed&&v.npc===npc&&v.field===key&&v.floor<=floor);
            assert.equal(state[key],latest?.value||'');
        }
    }
});


test('切换二十个待选开场不提取、不写流程日志，首条有效回复才登记',async()=>{
    const h=await make();
    h.ctx.chat=[ai('起始开场')];
    await h.handlers.get('chat_changed')();
    for(let i=1;i<=20;i++){
        h.ctx.chat[0]={...ai('起始开场'+i),swipe_id:i};
        await h.handlers.get('message_swiped')(0);
        await h.handlers.get('message_received')(0,'first_message');
    }
    await h.drain();
    assert.equal(h.calls.length,0);
    assert.equal(h.timeline().length,0);
    h.ctx.chat.push(player());
    await h.handlers.get('message_sent')(1);
    await h.env.epistemicGraphInterceptor(structuredClone(h.ctx.chat),8192,assert.fail,'normal');
    assert.equal(h.calls.length,0);
    h.respond(()=>claim('起始开场20'));
    await h.receive(inline());
    assert.equal(h.calls.length,1);
    assert.match(h.calls[0].prompt,/起始开场20/);
});

test('候选和正文仍相同但连接已改，禁止重载自动转发旧材料',async()=>{
    const h=await make(),disk=new Map();
    h.env.localStorage={getItem:k=>disk.get(k),setItem:(k,v)=>disk.set(k,v),removeItem:k=>disk.delete(k)};
    h.ctx.chat.push(raw());
    h.env.saveReceipt(h.ctx,h.env.silentSource(h.ctx,1));
    h.env.getSettings().summaryApi.profileId='elsewhere';
    await h.env.recoverReceipt(h.ctx);
    await h.advance(600000);
    assert.equal(h.calls.length,0);
    assert.ok(h.timeline().some(e=>e.code==='switched'));
    assert.equal(h.ui.retrySilentFailures(1),1);
    await h.drain();
    assert.equal(h.calls.length,1);
    assert.equal(h.graph.facts.size,1);
});

test('哈啰关闭时不会让暂停选项阻挡三红自身任务',async()=>{
    const h=await make();
    Object.assign(h.env.getSettings(),{enabled:false,pauseBackground:true});
    h.env.syncHaroBridgeState();
    const bridge=h.env.window.__haroMemory__;
    assert.equal(bridge.flowVersion,0);
    assert.equal(bridge.canRunBackground(),true);
});

test('429 后台建图失败后经智能回填补齐该楼层，立即清除失败告警并不再持久化旧异常',async()=>{
    const h=await make();
    const text='沈星在仓库角落捡到一张写着丙字三号泊位的船票残片。';
    let calls=0;
    h.respond((opts)=>{
        calls++;
        if(calls===1) throw Object.assign(Error('rate limited'),{status:429,retryAfterMs:60000});
        const count=(opts.prompt.match(/(?:^|\n)SOURCE \d+\b/g)||[]).length||1;
        const items=Array.from({length:count},(_,i)=>i===count-1
            ? {source:i,storyTime:'第1日',participants:['沈星'],trackedNpcs:['沈星'],
                facts:[{id:'f1',content:text,quote:text,entities:['沈星'],keywords:['船票残片','丙字三号泊位']}],
                grants:[{npcId:'沈星',factId:'f1',sourceType:'ACTOR',quote:text}]}
            : {source:i,storyTime:'第1日',participants:[],trackedNpcs:[],facts:[],grants:[],noNewFacts:true});
        return {items};
    });
    let saved=null;
    const storage=vm.runInNewContext('storage',h.env);
    storage.saveGraphWithUid=async(_,uid,data)=>{saved=structuredClone(data);return true;};
    await h.receive(ai(body(text)));
    assert.equal(h.ui.getState().inspector.silentFailures.length,1);
    assert.equal(h.ui.getState().inspector.silentFailures[0].floor,1);
    await h.ui.start('gap');
    await h.drain();
    assert.equal(h.graph.facts.size,1);
    assert.equal(h.ui.getState().inspector.silentFailures.length,0);
    assert.deepEqual(saved?._failedRealtime||[],[]);
    const callsAfterBackfill=h.calls.length;
    await h.advance(120000);
    assert.equal(h.calls.length,callsAfterBackfill);
});
