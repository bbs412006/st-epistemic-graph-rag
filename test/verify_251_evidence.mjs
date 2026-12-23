import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { groundedTurn,previousStorage } from '../turn_proofs.js';
import { applyCommitmentChanges } from '../commitment_extraction.js';
import { decodeNpcRepair } from '../npc_repair.js';
import { buildRecallJudgePrompt,parseRecallJudgeResponse } from '../recall_judge.js';
import { floorStamp } from '../floor_source.js';
import { reviewTurn } from '../turn_review.js';

const actor='沈星', friend='陆离', other='苏月';
const fresh=()=>{
    const g=new Graph();
    for (const name of [actor,friend,other]) g.registerNpc(name);
    return g;
};
async function add(g,id,messageId,content,owners=[],extras={}) {
    const event={id:'e'+id,messageId,participants:[actor,friend],floorStamp:floorStamp({mes:content})};
    await g.ingestEvent({event,facts:[{id,content,...extras}],
        epistemicGrants:owners.map(npcId=>({npcId,factId:id,sourceType:'ACTOR'}))});
    return g.facts.get(id);
}
const change='沈星的左手腕已经康复。';
const state={entity:actor,field:'伤势',value:'左手腕已康复'};

test('身体变化只认整句和同一部位，不能借名义、引语、在场或猜测推知',async()=>{
    const g=fresh();
    const prove=(prose,patch={},present=[actor])=>groundedTurn({present,facts:[{id:'health',content:change,state,...patch}],grants:[]},prose,g);
    assert.deepEqual(prove(change).grants.map(x=>x.npcId),[actor]);
    for(const prose of ['听说'+change,'她说：“'+change+'”','如果'+change,'前天梦见'+change,change+'沈星自己不知道。','沈星仍在昏迷。'+change,change+change]) {
        assert.equal(prove(prose).grants.length,0,prose);
    }
    for(const patch of [{isSecret:true},{subtle:true},{requiresAbilities:['医术']},{authorRevoked:[actor]},
        {state:{...state,value:'右手腕已康复'}},{quote:'沈星健康。'},{content:'沈星的左手腕已经康复，陆离知道了。'}]) {
        assert.equal(prove(change,patch).grants.length,0);
    }
    assert.equal(prove(change,{},[friend]).grants.length,0);
    await add(g,'health',2,change);
    const gaps=reviewTurn({graph:g,event:g.events.get('ehealth'),floor:2,prose:change}).gaps;
    assert.deepEqual(gaps.map(x=>[x.kind,x.npcId]),[['grant',actor]]);
});

test('旧档重新打开只补可验证的亲历和唯一变更，保留旧文、他人视角、手工撤销与遗忘',async()=>{
    const g=fresh();
    const old=await add(g,'wound',1,'沈星左手腕骨折。',[actor,friend],{state:{...state,value:'左手腕骨折'}});
    const updated=await add(g,'health',3,'沈星的左手腕已经康复，陆离对此不知情。',[],{state});
    const item='紫水晶', from='白瓷罐', to='棕皮箱';
    const first=await add(g,'origin',5,'沈星独自把紫水晶藏进仓库的白瓷罐。',[actor],{entities:[item,actor,from],isSecret:true});
    const second=await add(g,'moved',7,'沈星独自从白瓷罐取出紫水晶，改藏在棕皮箱。',[actor],{
        entities:[item,actor,from,to],isSecret:true,state:{entity:item,field:'藏匿地点',value:to}});
    const text=new Map([[3,change+'陆离对此不知情。'],[5,first.content],[7,second.content]]);
    const reloaded=()=>{const saved=new Graph();saved.deserialize(JSON.parse(JSON.stringify(g.serialize())));return saved;};
    for(const blocked of ['authorOriginalContent','authorRevoked','manual','evidenceIssue']){
        const saved=reloaded();
        for(const id of ['health','origin'])saved.facts.get(id)[blocked]=blocked==='authorRevoked'?[actor]:'手动';
        saved.reconcileAttribution(n=>text.get(n));
        assert.equal(saved.knowledgeAt(actor,'health'),null);
        assert.ok(!saved.facts.get('origin').supersededBy);
    }
    const copy=reloaded();
    assert.equal(copy.reconcileAttribution(()=>'').repaired,0);
    assert.equal(copy.reconcileAttribution(n=>text.get(n)).repaired,2);
    assert.equal(copy.reconcileAttribution(n=>text.get(n)).repaired,0);
    assert.equal(copy.facts.get('origin').supersededBy,'moved');
    assert.equal(copy.facts.get('health').content,updated.content);
    assert.equal(copy.knowledgeAt(actor,'health').distortedContent,change);
    assert.ok(copy.knowledgeAt(friend,old.id));
    assert.equal(copy.knowledgeAt(friend,'health'),null);
    assert.equal(copy.knowledgeAt(friend,'moved'),null);
    copy.forgetKnowledge(actor,'health',9);
    copy.reconcileAttribution(n=>text.get(n));
    assert.equal(copy.knowledgeAt(actor,'health'),null);
    copy.rollbackFloor(7);
    assert.ok(!copy.facts.get(first.id).supersededBy);
});

test('物件转移需要唯一前项，不能跨人、跨物件、猜地点或改写方向',async()=>{
    const g=fresh(), content='沈星独自从石柜取出锦囊，改藏在铜匣。';
    const base='沈星独自把锦囊藏进石柜。';
    const extra={entities:['锦囊','沈星','石柜'],isSecret:true};
    const check=(q=content,who=actor)=>previousStorage(g,
        {id:'m',messageId:8,content:q,isSecret:true,state:{entity:'锦囊',field:'位置',value:'铜匣'}},
        [{npcId:who,sourceType:'ACTOR',factId:'m',quote:q}],q);
    await add(g,'first',1,base,[actor],extra);
    assert.equal(check(),'first');
    for(const [old,bad] of [['石柜','木柜'],['锦囊','银币'],['铜匣','金盒']]) {
        assert.ok(!check(content.replace(old,bad)));
    }
    assert.ok(!check(content,friend));
    await add(g,'other',4,base,[actor],extra);
    assert.ok(!check());
});

test('恢复描述性约定编号时，错日、反向、错误编号、多个候选不得误结清',async()=>{
    const check=async({id='灰色手稿约定',day='第2天·正午',reverse=false,twice=false}={})=>{
        const g=fresh();
        const row={content:'沈星承诺明天正午在北门向陆离交付灰色手稿。',knowers:[actor,friend],
            createdAtMsg:1,createdStoryTime:'第1天·夜晚',triggerTime:'明天正午',triggerLocation:'北门',
            triggerItems:['灰色手稿'],withNpcs:[friend],quote:'沈星向陆离承诺明天正午在北门交付灰色手稿。'};
        g.addCommitment({...row,id:'c1'});
        if (twice)g.addCommitment({...row,id:'c2',content:row.content+'另约一次。'});
        const quote='陆离接过灰色手稿，确认沈星已经履约。';
        const prose=(reverse?'正午，陆离在北门把灰色手稿交给沈星。':'正午，沈星在北门把灰色手稿交给陆离。')+quote;
        await add(g,'pass',4,prose,[actor,friend]);
        const report={};
        const n=applyCommitmentChanges(g,[{id,action:'fulfill',factId:'pass',quote,content:'灰色手稿已交付。',
            knowers:[actor,friend]}],{floor:4,storyTime:day,resolvePerson:x=>x,prose,
            contextNpcs:[actor,friend],factIds:new Map([['pass','pass']]),report});
        if (!n) assert.ok(report.promiseMatch || report.promiseQuote);
        return n;
    };
    assert.equal(await check(),1);
    for(const options of [{reverse:true},{day:'第3天·正午'},{twice:true},{id:'c9'},{id:'蓝色手稿约定'}]) {
        assert.equal(await check(options),0,JSON.stringify(options));
    }
});

test('公共变化与线索可并存，猜测、传闻、秘密、手动停用和角色视角保持隔离',async()=>{
    const g=fresh();
    const text='南港即日起全面停航。', extra={narrative:{key:'航线谜案',status:'open'}};
    await add(g,'policy',1,text,[],extra);
    const check=(n,body)=>g.reconcileAttribution(()=>body,{floor:n,audit:false}).verified || 0;
    assert.equal(check(1,text),1);
    assert.equal(g.hasFactHolderAtFloor('policy'),false);
    assert.doesNotMatch(g.buildNarratorBlock('南港',1,400),/航线谜案/);
    assert.equal(g.buildNarratorBlock('港口最近有什么变化？',1,400),'');
    assert.doesNotMatch(g.buildNarratorBlock('东港还能通航吗？',1,400),/南港/);
    assert.equal(g.buildNarratorBlock('港口有什么变化？',1,400,{visibleFullFloors:new Set([1])}),'');
    await add(g,'second',7,'北港即日起全面停航。',[],extra);
    assert.equal(check(7,'北港即日起全面停航。'),1);
    assert.equal(g.buildNarratorBlock('港口有什么变化？',7,400),'');
    g.setNarratorBackground('policy',false);
    assert.equal(check(1,text),0);
    let n=1;
    for (const [phrase,fields] of [['听说'+text,{}],['如果'+text,{}],[text,{isSecret:true}],['西港即日起全面停航。',{subtle:true}]]){
        await add(g,'no'+(++n),n,phrase,[],{...extra,...fields});
        assert.equal(check(n,phrase),0);
    }
});

test('人物补缺只接回紧邻的明确主语，禁止拼接、错人、未发生与跨楼指代',()=>{
    const g=fresh(),quote='把蓝色文件藏进书柜。';
    function decode(body) {
        const raw=JSON.stringify({items:[{source:0,memories:[{content:actor+quote,quote,sourceType:'ACTOR'}]}]});
        return decodeNpcRepair(raw,[{refs:[[2,'x']],text:body}],g.npcs.get(actor),null,g)[0];
    }
    assert.equal(decode(actor+'亲手'+quote).candidates[0].quote,actor+'亲手'+quote);
    for(const s of ['陆离'+quote,'沈星让陆离'+quote,'沈星没有'+quote,'沈星昨天走了。他'+quote,'沈星……'+quote,'沈星'+quote+'陆离'+quote]) {
        assert.equal(decode(s).candidates.length,0,s);
    }
});

test('评分只读当前角色生成前的可用候选，旧问题和越权项不能成为漏召回',()=>{
    const query='谁留下密信？\n现在几点了？';
    const entry={speaker:actor,queryText:query,queryStart:query.indexOf('\n')+1,retrievalMsgId:3,
        runnerUpCandidates:[{npcId:friend,factId:'y',messageId:1,effectiveText:'他人隐私'},
            {npcId:actor,factId:'x',messageId:5,effectiveText:'未来变化'},
            {npcId:actor,factId:'z',messageId:1,learnedAtMsg:4,effectiveText:'尚未获知'}]};
    const prompt=buildRecallJudgePrompt(entry);
    assert.match(prompt,/现在几点了/);
    assert.doesNotMatch(prompt,/谁留下密信|他人隐私|未来变化|尚未获知/);
    assert.deepEqual(parseRecallJudgeResponse(JSON.stringify({overallScore:3,missedCandidates:['x','y','z']}),entry).missedCandidates,[]);
});
