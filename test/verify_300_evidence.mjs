import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { npcGrantVerifier } from '../npc_evidence.js';
import { decodeNpcRepair } from '../npc_repair.js';
import * as lore from '../lore_profile_sync.js';

const actor='沈星', observer='陆离', other='唐宁';
const secret='沈星把仓库钥匙藏进蓝色信封。';
const surface='陆离看见桌上有个蓝色信封。';
const direct='陆离亲眼看见沈星把仓库钥匙藏进蓝色信封。';
const participants=[actor,observer];
const fact={id:'x', content:secret, quote:secret, isSecret:true};
const owner={npcId:actor,factId:'x',sourceType:'ACTOR',quote:secret};
const view=(quote=surface)=>({npcId:observer,factId:'x',sourceType:'WITNESS',quote});
const reload=g=>{const result=new Graph();result.deserialize(JSON.parse(JSON.stringify(g.serialize())));return result;};

async function check(mode, prose, payload) {
    const chat=[{name:'林舟', is_user:true, mes:'后来呢？', swipe_id:0}];
    const h=await bootHarness({chatId:'scope',chat,withBridge:false});
    const {ctx,idxSandbox:env,handlers,graph,wandActions:ui}=h;
    Object.assign(ctx,{name1:'林舟',characterId:0,name2:'雾港纪事',characters:[{name:'雾港纪事',data:{}}],async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{enabled:true,includeTags:'ta_zh',realtimeBuildMode:mode,autoJudgeRecall:false,
        autoSeedProfileFromLore:false,autoHideCoveredFloors:false,vectorApi:{mode:'disabled'},
        summaryApi:{mode:'profile',profileId:'test'},analysisApi:{mode:'tavern'}});
    let calls=0;
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary() {
            if (++calls > 4) throw Error('unexpected retry');
            return JSON.stringify(mode==='gap'?{items:[{source:0,...payload,participants:payload.present}]}:payload);
        }});
    const inline=(mode==='inline' || mode==='hybrid') ? '<ta_graph_delta>'+JSON.stringify(payload)+'</ta_graph_delta>' : '';
    chat.push({name:'雾港纪事',is_user:false,swipe_id:0,mes:'<ta_zh>'+prose+'</ta_zh>'+inline});
    if(mode==='gap') await ui.start('gap');
    else {
        await handlers.get('message_received')(1,'normal');
        await handlers.get('generation_ended')();
        for(let i=0;i<18;i++){
            const chain=vm.runInNewContext('jobState.silentExtractChain',env);
            await chain;await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',env))break;
            if (i===17) assert.fail('queue did not settle');
        }
    }
    return reload(graph);
}

for (const mode of ['inline','hybrid','background','gap']) test(mode+' 只看见信封不能看见藏钥匙，重载后单人及群像均不泄漏',async()=>{
    const g=await check(mode,secret+surface,{present:participants,trackedNpcs:participants,userPresent:[],
        facts:[fact,{id:'y',content:surface,quote:surface}],
        grants:[owner,view(),{...view(),factId:'y'}]});
    const hidden=[...g.facts.values()].find(f=>f.content===secret);
    assert.ok(hidden);
    assert.equal(g.knowledgeAt(actor,hidden.id)?.sourceType,'ACTOR');
    assert.equal(g.knowledgeAt(observer,hidden.id),null);
    const visible=[...g.facts.values()].find(f=>f.content===surface);
    assert.equal(g.knowledgeAt(observer,visible.id)?.sourceType,'WITNESS');
    const q={npcId:observer,currentMsgId:18,queryText:'那封蓝色信封'};
    const r=await g.retrieveContextForNpc(q);
    for (const prompt of [g.buildEpistemicPrompt({...q,...r}),await g.buildSceneEpistemicPrompt([observer],18,q.queryText)]) {
        assert.match(prompt,/信封/);
        assert.doesNotMatch(prompt,/钥匙/);
    }
});

test('目击证据只证明该人本句明确看到的部分，不能借另一句、听传、另一个人、条件句或秘密提示词授权',()=>{
    for(const quote of [surface,secret+surface,surface+secret,
        '陆离看见沈星拿着蓝色信封。','陆离看见沈星把房门钥匙藏进蓝色信封。',
        '陆离看见沈星离开，沈星把仓库钥匙藏进蓝色信封。','陆离看见蓝色信封，唐宁亲眼看见'+secret,
        '陆离听见唐宁说“'+secret+'”','陆离以为自己看见'+secret,
        '唐宁说：“'+direct+'”','陆离看见蓝色信封，以为'+secret,
        '陆离拆开蓝色信封，发现里面是仓库钥匙。']) {
        for(const isSecret of [true,false]) assert.ok(npcGrantVerifier(quote,null,[...participants,other])(view(quote),{...fact,isSecret}),quote);
    }
    for (const type of ['ACTOR','WITNESS',undefined]) {
        assert.ok(npcGrantVerifier(secret+surface)({...view(),sourceType:type},fact));
    }
    assert.ok(npcGrantVerifier(secret+surface)({...view(),quote:undefined},fact));
    assert.ok(npcGrantVerifier('唐宁说：“'+direct+'”')(view(direct),fact));
    const picked='陆离拿起蓝色信封。';
    for (const quote of [picked,secret+picked,secret+surface]) {
        assert.ok(npcGrantVerifier(quote)({...view(quote),sourceType:'ACTOR'},fact),quote);
    }
    const leak='陆离看见蓝色信封，里面其实藏有钥匙。';
    assert.ok(npcGrantVerifier(leak)(view(leak),{content:leak,isSecret:true}));
    const misleading={...view(),factId:'y',distortedContent:secret};
    assert.ok(npcGrantVerifier(secret+surface)(misleading,{content:surface}));
    assert.ok(npcGrantVerifier('陆离看见桌上的文件。')(view('陆离看见桌上的文件。'),{content:'文件里记载了新的撤离路线。',isSecret:true}));
});

test('直接看见隐藏动作、打开后看见内容、独立目击与本人版听传保留，旧版明确目击仍兼容',()=>{
    for(const quote of [direct,'陆离亲眼看到了沈星把仓库钥匙藏进了蓝色信封。',secret+direct]){
        assert.equal(npcGrantVerifier(quote)(view(quote),fact),'',quote);
    }
    assert.equal(npcGrantVerifier(secret+direct)({...view(),quote:undefined},fact),'');
    const opened='陆离拆开蓝色信封，发现里面是仓库钥匙。';
    assert.equal(npcGrantVerifier(opened)(view(opened),{content:'蓝色信封里有仓库钥匙。',isSecret:true}),'');
    const recognized='陆离亲眼看见黑衣人摘下面具，认出他就是沈星。';
    assert.equal(npcGrantVerifier(recognized)(view(recognized),{content:recognized,isSecret:true}),'');
    const told='沈星告诉陆离，信封里是两张船票。';
    assert.equal(npcGrantVerifier(told)({...view(told),sourceType:'HEARSAY',sourceNpc:actor,distortedContent:'信封里是两张船票'},fact),'');
    const masked='陆离只看见沈星拿着信封。';
    assert.equal(npcGrantVerifier(masked)(view(masked),{content:'沈星拿着信封。'}),'');
    assert.equal(npcGrantVerifier('陆离赶到楼上。她亲眼看见'+secret,null,participants)(view('她亲眼看见'+secret),fact),'');
});

test('仅列入跟踪名单的未到场者不能凭空获得目击知识，缺省来源也按目击校验',async()=>{
    const line='沈星签署了离职协议。';
    const payload={present:[actor],trackedNpcs:[actor,observer,other],userPresent:[],facts:[{id:'x',content:line,quote:line}],
        grants:[{...owner,quote:line},{...view(),quote:undefined},{npcId:other,factId:'x'}]};
    const g=await check('inline',line,payload);
    const [id]=g.facts.keys();
    assert.equal(g.knowledgeAt(actor,id)?.sourceType,'ACTOR');
    assert.equal(g.knowledgeAt(observer,id),null);
    assert.equal(g.knowledgeAt(other,id),null);
    assert.equal(g.floorEvidence(1).reason,'grantRejected');
});

test('无引文旧回包保留明确在场者的公共现象，不能仅凭名单旁听别人签署的文件',()=>{
    const line='沈星签署了离职协议。';
    const unquoted={npcId:observer,sourceType:'WITNESS'};
    assert.ok(npcGrantVerifier(line,null,participants)(unquoted,{content:line}));
    const lighting='灯塔里点起油灯。';
    assert.equal(npcGrantVerifier(lighting,null,participants)(unquoted,{content:lighting}),'');
    const roster='陆离亲眼看见'+line;
    assert.equal(npcGrantVerifier(roster,null,participants)(unquoted,{content:line}),'');
});

test('拆开后确认物件只证明内容，否定、委托或不同物件不可混同',()=>{
    const inside={content:'蓝色信封里有仓库钥匙。',isSecret:true};
    const open='陆离打开蓝色信封，里面是仓库钥匙。';
    for (const type of ['WITNESS','ACTOR']) {
        const grant=quote=>({...view(quote),sourceType:type});
        assert.equal(npcGrantVerifier(open,null,participants)(grant(open),inside),'');
        for (const unlikely of ['陆离没有打开蓝色信封，里面是仓库钥匙。','陆离让沈星打开蓝色信封，里面是仓库钥匙。',
            '陆离拆开蓝色信封，发现里面是房门钥匙。','陆离拿起蓝色信封。']) {
            assert.ok(npcGrantVerifier(unlikely,null,participants)(grant(unlikely),inside),unlikely);
        }
        assert.ok(npcGrantVerifier(open,null,participants)(grant(open),fact));
    }
});

test('交接的收件人亲历必须排除原文明示拒收，收到容器也不等于获知内容',()=>{
    const give='沈星把蓝色信封递给陆离';
    const hidden='沈星把装有钥匙的蓝色信封递给陆离。';
    const receiver=quote=>({...view(quote),sourceType:'ACTOR'});
    for (const extra of ['，陆离却没有接。','。陆离拒绝收下。']) {
        assert.ok(npcGrantVerifier(give+extra)(receiver(give),{content:give}));
    }
    assert.equal(npcGrantVerifier(give+'，陆离伸手接过。')(receiver(give),{content:give}),'');
    assert.ok(npcGrantVerifier(hidden)(receiver(hidden),{content:hidden}));
    assert.equal(npcGrantVerifier(hidden)({...owner,quote:hidden},{content:hidden}),'');
});

test('单人物补缺也不能通过旁人感知或同名物件借读隐藏内容',()=>{
    const q=secret+surface;
    const decoded=decodeNpcRepair(JSON.stringify({items:[{source:0,memories:[{content:secret,sourceType:'WITNESS',quote:surface,isSecret:true}]}]}),
        [{key:'bf',text:q,refs:[[1,'stamp']]}],{id:observer,name:observer,aliases:[]});
    assert.deepEqual(decoded[0].candidates,[]);
});

test('旧档只纠正有原文证明的越权目击，保留其余事实、手工修订、后续独立来源',async()=>{
    const load=async()=>{
        const g=new Graph();for(const id of [...participants,other])g.registerNpc(id);
        await g.ingestEvent({event:{id:'s',messageId:1,participants,floorStamp:'raw'},facts:[fact],epistemicGrants:[owner,view()]});
        assert.ok(g.grantKnowledge({npcId:other,factId:'x',sourceType:'HEARSAY',sourceNpc:observer,distortedContent:'钥匙在信封里',learnedAtMsg:2}));
        return reload(g);
    };
    const old=await load();
    assert.equal(old.reconcileAttribution(()=>secret+surface).corrected,1);
    assert.equal(old.knowledgeAt(observer,'x'),null);
    assert.equal(old.knowledgeAt(other,'x'),null);
    assert.ok(old.knowledgeAt(actor,'x'));
    assert.equal(old.facts.get('x').content,secret);
    assert.equal(old.reconcileAttribution(()=>secret+surface).corrected,0);
    for(const text of ['',secret+surface+direct,secret+'陆离来到了房间。']){
        const ok=await load();
        assert.equal(ok.reconcileAttribution(()=>text).corrected,0);
    }
    const updated=await load();
    assert.ok(updated.grantKnowledge({npcId:observer,factId:'x',sourceType:'HEARSAY',sourceNpc:actor,
        distortedContent:'信封里有钥匙',learnedAtMsg:3}));
    assert.equal(updated.reconcileAttribution(()=>secret+surface).corrected,1);
    assert.equal(updated.knowledgeAt(observer,'x',2),null);
    assert.equal(updated.knowledgeAt(other,'x',2),null);
    assert.equal(updated.knowledgeAt(observer,'x',3)?.distortedContent,'信封里有钥匙');
    const manual=await load();manual.grantManualKnowledge(observer,'x',{sourceType:'WITNESS',learnedAtMsg:1});
    assert.equal(manual.reconcileAttribution(()=>secret+surface).corrected,0);
    assert.ok(manual.knowledgeAt(observer,'x').manual);
});
