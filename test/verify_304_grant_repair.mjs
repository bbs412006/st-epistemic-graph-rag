import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {floorStamp} from '../floor_source.js';
import * as lore from '../lore_profile_sync.js';
import {decodeBatch,planSources} from '../backfill.js';
import {npcGrantVerifier} from '../npc_evidence.js';

const a='沈星',b='苏晴',p='林舟',title='雾港故事';
const line='沈星轻声说：“我已经辞了职，下个月搬走。”';
const second='林舟轻声说：“我想去南岛学医。”';
const user=()=>({is_user:true,name:p,mes:'继续。',swipe_id:0,force_avatar:'/thumbnail?type=persona&file=lin.png'});
const story=(text,delta)=>({is_user:false,name:title,swipe_id:0,mes:'<ta_zh>'+text+'</ta_zh>'+
    (delta?'<ta_graph_delta>'+JSON.stringify(delta)+'</ta_graph_delta>':'')});
const claim=(npcId,factId,quote,sourceType='ACTOR')=>({npcId,factId,quote,sourceType});
const normal=()=>({present:[p,a],trackedNpcs:[p,a],
    facts:[{id:'turn_1_a',content:'沈星说自己已经辞职，下个月搬走。',entities:[a],quote:line},
        {id:'turn_1_b',content:second,quote:second,entities:[p]}],grants:[claim(p,'turn_1_b',second)]});
const reload=g=>g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
async function host({chat=[user()],card,mode='hybrid',reply,book}={}) {
    const h=await bootHarness({chatId:'qa-repair',chat});
    const {ctx,graph:g,idxSandbox:e,handlers,wandActions:ui,taBridgeObj:bridge}=h;
    const calls=[],reads=[];
    Object.assign(bridge,{presetVersion:'1.6.0.18',activeTier:'4H'});
    Object.assign(ctx,{name1:p,name2:title,user_avatar:'lin.png',characterId:0,characters:card || [{name:title,data:{}}],
        async saveMetadata(){},async saveChat(){},async loadWorldInfo(name){reads.push(name);return book;}});
    Object.assign(e.getSettings(),{includeTags:'ta_zh',enabled:true,autoJudgeRecall:false,autoHideCoveredFloors:false,
        autoSeedProfileFromLore:!!card,realtimeBuildMode:mode,summaryApi:{mode:'profile',profileId:'graph'},
        analysisApi:{mode:'profile',profileId:'analysis'},vectorApi:{mode:'disabled'}});
    Object.assign(e,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(cfg,req){
            calls.push({cfg,req});
            if(calls.length>6)throw Error('重复补抽');
            return JSON.stringify(await reply?.(req,calls.length)??{noNewFacts:true,facts:[],grants:[]});
        }});
    const receive=async(text,delta)=>{
        const at=chat.push(story(text,delta))-1;
        await handlers.get('message_received')(at,'normal');
        await handlers.get('generation_ended')();
        for(let i=0;i<20;i++) {
            const chain=vm.runInNewContext('jobState.silentExtractChain',e);
            await chain;
            await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',e) && !vm.runInNewContext('jobState.turnTasks.size',e)) return;
        }
        assert.fail('队列未完成');
    };
    return {g,ui,ctx,e,calls,reads,receive,chat};
}
test('主角漏记、代词建成幽灵人物与替换原句，在智能回填中统一按来源楼处理',async()=>{
    const me='你把蓝色船票递给沈星。',other='沈星收下了蓝色船票。';
    const chat=['你','user',p,null].flatMap(()=>[user(),story(me+other)]);
    const items=['你','user',p,null].map((name,source)=>({
        source,participants:[a],trackedNpcs:[a],
        facts:[{id:'x',content:'林舟把蓝色船票递给沈星。',quote:name===p?'林舟把蓝色船票递给沈星。':me},
               {id:'y',content:other,quote:other}],
        grants:[claim(a,'y',other),...(name?[claim(name,'x',name===p?'林舟把蓝色船票递给沈星。':me)]:[])]
    }));
    const h=await host({chat,reply:()=>({items})});
    assert.equal((await h.ui.start('gap')).succeeded,true);
    assert.equal(h.g.npcs.has('你'),false);
    for(let i=0;i<2;i++){
        assert.equal(h.ui.getState().inspector.npcs.find(n=>n.id===p).memoryCount,4);
        assert.equal(h.g.knowledgeEdges.get(a).size,4);
        reload(h.g);
    }
    await h.ui.start('gap');
    assert.equal(h.calls.length,1);
});
test('主角补记不会把对白中的你、假设、否定、旁人隐情或其他楼层的身份当作依据',()=>{
    for(const body of ['沈星问苏晴：“你收下了蓝色船票。”','如果你收下了蓝色船票。','你没有收下蓝色船票。','沈星的朋友收下了蓝色船票。']) {
        const chat=[user(),story(body)],g=new Graph();
        g.bindPersona({name1:p,chat,user_avatar:'lin.png'});
        const [unit]=planSources({chat},'',null);
        const [item]=decodeBatch(JSON.stringify({participants:['你'],facts:[{id:'x',content:'林舟收下了蓝色船票。',quote:body}],grants:[]}),[unit],{chat,graph:g});
        assert.equal(item.epistemicGrants.length,0,body);
    }
});
test('智能回填先加载卡绑定书，昵称可核验，群像标题分段，且只读一次',async()=>{
    const own='星星站在窗前。',seen='星星察觉对方在撒谎。';
    const card={0:{name:title,data:{extensions:{world:'北港设定'}}}};
    const book={entries:{
        0:{comment:a,key:[a],content:'别名：星星\n专长：微表情洞察'},
        1:{comment:'人物资料',content:'## 沈星\n职业：船长\n## 苏晴\n职业：编辑\n外貌：卷发'},
        2:{comment:a,key:[a],disable:true,content:'身份：禁用身份'}
    }};
    const h=await host({card,book,chat:[user(),story(own+seen)],reply:req=>{
        if(req.systemPrompt.includes('HARO_PROFILE_REVIEW'))return {profilePatches:[]};
        return {items:[{source:0,participants:[a],trackedNpcs:[p],facts:[{id:'x',content:'沈星察觉对方在撒谎。',quote:seen,requiresAbilities:['微表情洞察']}],
            grants:[claim(a,'x',seen)]}]};
    }});
    assert.equal((await h.ui.start('gap')).succeeded,true);
    assert.deepEqual(h.reads,['北港设定']);
    assert.doesNotMatch(h.calls[0].req.prompt,/职业：船长|微表情洞察|禁用身份/);
    assert.equal(h.g.getNpcProfile(a).role,'船长');
    assert.equal(h.g.getNpcProfile(a).appearance,'');
    assert.equal(h.g.npcs.has('星星'),false);
    assert.equal(h.g.npcs.get(a).profile.revisions[0].source,'lorebook');
    assert.equal(h.g.knowledgeEdges.get(a).size,1);
});
test('同场目击要求事前在场，迟到、仅被提及、离场后返回和明确听不见均不能越权',()=>{
    const quote='沈星站在台上宣布：“明天下午两点在市政厅开会。”';
    const fact={content:'沈星宣布明天下午两点在市政厅开会。'};
    const people=[a,b];
    for (const [before,after,ok] of [
        ['苏晴坐在第一排看着讲台。','',true],
        ['','十分钟后，苏晴才赶到会场，完全没听到刚才的发言。',false],
        ['苏晴离开了会场。','苏晴在散会后才回来。',false],
        ['“谁知道苏晴去哪了？”有人问。','',false],
        ['苏晴坐在第一排，戴着降噪耳机，什么都听不见。','',false],
        ['苏晴在后排睡着了。','',false]
    ]){
        const verify=npcGrantVerifier(before+quote+after,null,people,{presentRoster:people});
        assert.equal(!verify(claim(b,'x',quote,'WITNESS'),fact),ok,before+after);
    }
});
test('同楼主角已经获得记忆，遗漏或误拒的独立 NPC 发言只补授权，并拒绝夹带',async()=>{
    for(const invalid of [false,true]){
        const delta=normal();
        if(invalid)delta.grants.push(claim(a,'turn_1_a','沈星明年去北港。'));
        const h=await host({reply:()=>({present:[a,b],facts:[{id:'extra',content:line,quote:line}],
            grants:[claim(a,'turn_1_a',line),claim(b,'turn_1_a',line),claim(a,'extra',line)]})});
        await h.receive(line+second,delta);
        assert.equal(h.calls.length,1);
        assert.equal(h.calls[0].cfg.profileId,'graph');
        assert.match(h.calls[0].req.prompt,/turn_1_a/);
        assert.equal(h.g.knowledgeAt(a,'turn_1_a')?.sourceType,'ACTOR');
        assert.ok(h.g.knowledgeAt(p,'turn_1_b'));
        assert.equal(h.g.knowledgeAt(b,'turn_1_a'),null);
        assert.equal(h.g.facts.size,2);
        assert.deepEqual([...(await h.ui.previewBackfill()).plannedFloors],[]);
    }
});
test('从已完整的旧档增量补授权，不重建，不重复请求，撤权后不复活',async()=>{
    const chat=[user(),story(line+second)];
    const h=await host({chat,reply:()=>({items:[{source:0,grants:[claim(a,'old1',line),claim(b,'old1',line)]}]})});
    const g=h.g;
    g.bindPersona(h.ctx);
    const delta=normal();
    await g.ingestEvent({event:{id:'evt_msg_1',messageId:1,participants:[p,a],floorStamp:floorStamp(chat[1]),swipe:0,coverageComplete:true,coveredPairFloors:[1]},
        facts:delta.facts.map((f,i)=>({...f,id:'old'+(i+1)})),epistemicGrants:[claim(p,'old2',second)]});
    g.coveredFloors.set(1,floorStamp(chat[1]));
    reload(g);
    assert.deepEqual([...(await h.ui.previewBackfill()).partialFloors],[1]);
    const result=await h.ui.start('gap');
    assert.equal(result.restoredGrants,1);
    assert.equal(g.facts.size,2);
    assert.ok(g.knowledgeAt(a,'old1'));
    assert.equal(g.knowledgeAt(b,'old1'),null);
    assert.deepEqual([...(await h.ui.previewBackfill()).plannedFloors],[]);
    g.revokeKnowledge(a,'old1');
    reload(g);
    await h.ui.start('gap');
    assert.equal(g.knowledgeAt(a,'old1'),null);
    assert.equal(h.calls.length,1);
});

test('智能补缺同次完成新楼漏授，已回填的旧楼不重建，切换分支则丢弃迟到答案',async()=>{
    for(const change of [false,true]){
        const chat=[user(),story(line+second)];
        const h=await host({chat,reply:req=>{
            if(req.systemPrompt.includes('HARO_GRANT_REVIEW')){
                const record=JSON.parse(req.prompt.split('\n')[1]);
                if(change)chat[1].swipe_id++;
                return {items:[{source:0,grants:[claim(a,record.factId,line),claim(b,record.factId,line)]}]};
            }
            return {items:[{...normal(),source:0,participants:[p,a]}]};
        }});
        let result;
        try{result=await h.ui.start('gap');}catch(e){assert.ok(change);assert.match(e.message,/变化|切换/);}
        assert.equal(h.calls.length,2);
        assert.equal(h.calls[1].cfg.profileId,'graph');
        assert.equal(h.g.facts.size,2);
        assert.equal(h.g.knowledgeEdges.get(a)?.size,change?0:1);
        assert.equal(h.g.knowledgeEdges.get(p)?.size,1);
        if(change)continue;
        assert.equal(result.partialCount,0);
        assert.equal(result.restoredGrants,1);
        reload(h.g);
        assert.deepEqual([...(await h.ui.previewBackfill()).plannedFloors],[]);
        await h.ui.start('gap');
        assert.equal(h.calls.length,2);
    }
});

test('建图副接口先提取，再串行核对遗漏；没有依据时保留缺口且不循环',async()=>{
    const h=await host({mode:'background',reply:(_,i)=>i===1?normal():{facts:[],grants:[],noNewFacts:true}});
    await h.receive(line+second);
    assert.equal(h.calls.length,2);
    assert.equal(h.g.facts.size,2);
    assert.equal(h.g.knowledgeEdges.get(a).size,0);
    assert.ok(h.g.knowledgeAt(p,'turn_1_b'));
    assert.deepEqual([...(await h.ui.previewBackfill()).partialFloors],[1]);
    assert.equal(h.g.events.get('evt_msg_1').reviewAttempted,true);
});
test('只补明确听者的原话，不把转述授予无关旁人',async()=>{
    const say='沈星对苏晴说：“北港已经停航了。”';
    const who=[a,b,'陆离'];
    const h=await host({reply:()=>({present:who,grants:[b,'陆离'].map(npcId=>({
        ...claim(npcId,'turn_1_a',say,'HEARSAY'),sourceNpc:a,distortedContent:'北港已经停航了。'
    }))})});
    await h.receive(say,{present:who,trackedNpcs:who,facts:[{id:'turn_1_a',content:'北港已经停航了。',entities:[a,b]}],
        grants:[claim(a,'turn_1_a',say)]});
    assert.equal(h.calls.length,1);
    assert.equal(h.g.knowledgeAt(b,'turn_1_a')?.sourceType,'HEARSAY');
    assert.equal(h.g.knowledgeAt('陆离','turn_1_a'),null);
});
test('旧楼的主角独立行动可按选中的原句补回，已有手工修订和遗忘保持原样',async()=>{
    const own='你亲手签收了蓝色船票。',chat=[user(),story(own+line)];
    const h=await host({chat});
    const g=h.g;
    g.bindPersona(h.ctx);
    await g.ingestEvent({event:{id:'evt_msg_1',messageId:1,participants:[a],trackedNpcs:[a],floorStamp:floorStamp(chat[1]),swipe:0,coverageComplete:true,coveredPairFloors:[1]},
        facts:[{id:'old1',content:'林舟亲手签收了蓝色船票。'},{id:'old2',content:line}],epistemicGrants:[claim(a,'old2',line)]});
    g.coveredFloors.set(1,floorStamp(chat[1]));
    reload(g);
    await h.ui.start('gap');
    assert.equal(g.knowledgeAt(p,'old1')?.sourceType,'ACTOR');
    assert.ok(g.knowledgeAt(a,'old2'));
    assert.equal(g.facts.size,2);
    assert.equal(await h.ui.revokeNpcFact(p,'old1',{mode:'forget'}),true);
    await h.ui.start('gap');
    assert.equal(g.knowledgeAt(p,'old1'),null);
    assert.equal(h.calls.length,0);
});

test('旧档只纠正原文明确否定的自动目击，手动授权保留，重载后不再召回错误内容',async()=>{
    const msg='沈星站在台上宣布：“明天下午两点在市政厅开会。”十分钟后，苏晴才赶到会场，完全没听到刚才的发言。';
    const chat=[user(),story(msg)];
    const h=await host({chat}),g=h.g;
    const content='沈星宣布明天下午两点在市政厅开会。';
    g.bindPersona(h.ctx);
    await g.ingestEvent({event:{id:'evt_msg_1',messageId:1,participants:[a,b],floorStamp:floorStamp(chat[1]),swipe:0},
        facts:[{id:'announcement',content}],epistemicGrants:[claim(a,'announcement',msg),claim(b,'announcement',msg,'WITNESS')]});
    reload(g);
    assert.ok(h.e.reconcileAttributionInChat(h.ctx));
    assert.equal(g.knowledgeAt(b,'announcement'),null);
    assert.ok(g.knowledgeAt(a,'announcement'));
    reload(g);
    const queryText='市政厅开会';
    const result=await g.retrieveContextForNpc({npcId:b,currentMsgId:3,queryText});
    assert.doesNotMatch(g.buildEpistemicPrompt({npcId:b,...result,queryText}),/市政厅/);
    assert.equal(await h.ui.grantManualKnowledge(b,'announcement',{sourceType:'WITNESS',learnedAtMsg:1}),true);
    reload(g);
    h.e.reconcileAttributionInChat(h.ctx);
    assert.ok(g.knowledgeAt(b,'announcement'));
});

const operations=h=>h.ui.getLogs().entries.filter(op=>op.stats?.writeAudit?.rows?.length);
const written=(h,kind)=>operations(h).find(op=>op.opType===kind)?.stats.writeAudit.rows || [];
test('建图与智能回填明细按同一条事实列出获知者和迟到者，拒绝原因不依赖当前图谱',async()=>{
    const say='沈星站在台上宣布：“明天下午两点在市政厅开会。”';
    const msg=say+'十分钟后，苏晴才赶到会场，完全没听到刚才的发言。';
    const content='沈星宣布明天下午两点在市政厅开会。';
    for(const live of [true,false]) {
        const delta={present:[a,b],participants:[a,b],facts:[{id:'notice',content,quote:say}],
            grants:[claim(a,'notice',say),claim(b,'notice',say,'WITNESS')]};
        const h=await host({chat:live?[user()]:[user(),story(msg)],mode:'inline',reply:()=>({items:[{source:0,...delta}]})});
        if(live) await h.receive(msg,delta);
        else await h.ui.start('gap');
        const kind=live?'ingest':'backfill',rows=written(h,kind);
        const yes=rows.find(r=>r.character===a),no=rows.find(r=>r.character===b);
        assert.equal(yes.result,'已写入');
        assert.equal(yes.excerpt,content);
        assert.equal(yes.floor,1);
        assert.equal(no.shortId,yes.shortId);
        assert.equal(no.result,'未写入');
        assert.equal(no.sourceType,'WITNESS');
        assert.match(no.reason,/事后才到|未听到/);
        assert.equal(h.g.knowledgeAt(b,yes.factId),null);
        assert.doesNotMatch(JSON.stringify(h.ui.getLogs().timeline),/沈星|苏晴|市政厅/);
        assert.doesNotMatch(JSON.stringify(h.g.serialize()),/writeAudit|事后才到/);
        h.g.facts.get(yes.factId).content='后来编辑过';
        no.reason='修改返回值';
        assert.match(written(h,kind).find(r=>r.character===b).reason,/事后才到|未听到/);
        assert.equal(written(h,kind).find(r=>r.character===a).excerpt,content);
    }
});
test('内联拒绝、逐条复核和后台补齐可按同一 f 编号核对，未命中的引文不进入记录',async()=>{
    const delta=normal(),bad='伪造的私人引文';
    delta.grants.push(claim(a,'turn_1_a',bad));
    const h=await host({reply:()=>({present:[a,b],facts:[],grants:[claim(a,'turn_1_a',line),claim(b,'turn_1_a',line)]})});
    await h.receive(line+second,delta);
    const logs=operations(h);
    const inline=logs.find(op=>op.title.includes('实时建图')),patch=logs.find(op=>op.title.includes('局部补缺'));
    const refused=inline.stats.writeAudit.rows.find(r=>r.character===a && r.result==='未写入');
    assert.equal(refused.reason,'本段正文没有这句引文');
    assert.match(inline.summary,/后台核对/);
    assert.match(refused.shortId,/^f\d+$/);
    const repaired=patch.stats.writeAudit.rows.filter(r=>r.shortId===refused.shortId);
    assert.ok(repaired.some(r=>r.character===a && r.result==='已补齐'));
    assert.ok(repaired.some(r=>r.character===b && r.result==='未写入'));
    assert.doesNotMatch(JSON.stringify(logs),/伪造的私人引文/);
    assert.equal(h.calls.length,1);
});
test('智能回填记录新楼遗漏与补缺后的结果，缺失或重复的回复不会标成已补齐',async()=>{
    for(const mode of ['ok','empty','duplicate','missing']) {
        const h=await host({chat:[user(),story(line+second)],reply:req=>{
            if(!req.systemPrompt.includes('HARO_GRANT_REVIEW')) return {items:[{...normal(),source:0,participants:[p,a]}]};
            const record=JSON.parse(req.prompt.split('\n')[1]);
            const answer={source:0,grants:mode==='empty'?[]:[claim(a,record.factId,line)]};
            return {items:mode==='missing'?[]:mode==='duplicate'?[answer,answer]:[answer]};
        }});
        await h.ui.start('gap');
        const rows=written(h,'backfill');
        const first=rows.find(r=>r.character===a && r.result==='待核实');
        assert.ok(first);
        const last=rows.find(r=>r.stage==='旧档补缺' && r.character===a);
        assert.equal(first.shortId,last.shortId);
        assert.equal(last.result,mode==='ok'?'已补齐':'未补齐');
        if(mode==='empty') assert.match(last.reason,/模型未返回/);
        if(mode==='duplicate') assert.match(last.reason,/多份/);
        if(mode==='missing') assert.match(last.reason,/缺少/);
        assert.equal(!!h.g.knowledgeAt(a,last.factId),mode==='ok');
        assert.equal(h.calls.length,2);
    }
});
test('回填整批引文失败仍可定位候选编号和角色，不记录错误引文、原文和未核实内容',async()=>{
    const h=await host({chat:[user(),story('这是原楼的正文。')],reply:()=>({
        items:[{source:0,participants:[a],facts:[{id:'f12',content:'未核实的私密事实',quote:'错误引文'}],
            grants:[claim(a,'f12','错误引文')]}]})});
    await assert.rejects(h.ui.start('gap'),/引文/);
    const rows=written(h,'backfill');
    assert.ok(rows.some(r=>r.floor===1 && r.factId==='候选 f12' && r.result==='未入图'));
    assert.ok(rows.some(r=>r.character===a && r.result==='未写入'));
    assert.doesNotMatch(JSON.stringify(rows),/原楼的正文|未核实的私密事实|错误引文/);
    assert.equal(h.g.facts.size,0);
});
