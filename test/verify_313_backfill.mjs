import test from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';
import {npcGrantVerifier} from '../npc_evidence.js';
import {decodeBatch,planSources} from '../backfill.js';

const a='沈星',p='林舟',b='苏晴',title='雾港故事';
const ass=(prose,swipe_id=0)=>({is_user:false,name:title,swipe_id,mes:'<ta_plan>不准发送的草稿</ta_plan><ta_zh>'+prose+'</ta_zh><ta_record>不准发送的摘要</ta_record>'});
const user=()=>({is_user:true,mes:'继续。',name:p,swipe_id:0,force_avatar:'lin.png'});
const grant=(npcId,factId,quote,sourceType='ACTOR')=>({npcId,factId,quote,sourceType});
const quiet=source=>({source,participants:[],facts:[],grants:[],noNewFacts:true});
function reply(source,entries,people=[p,a]){
    const facts=[],grants=[];
    for(const [i,[content,quote,actors,witnesses=[]]] of entries.entries()){
        const id='a'+i;
        facts.push({id,content,quote,entities:[...actors,...witnesses]});
        for(const n of actors)grants.push(grant(n,id,quote));
        for(const n of witnesses)grants.push(grant(n,id,quote,'WITNESS'));
    }
    return {source,participants:people,trackedNpcs:people,facts,grants};
}
async function fixture(prose,answer) {
    const chat=prose.flatMap((line,i)=>[...(i?[user()]:[]),ass(line,i?0:3)]);
    const {ctx,graph:g,idxSandbox:env,wandActions:ui,taBridgeObj:bridge}=await bootHarness({chatId:'qa-313',chat});
    Object.assign(bridge,{presetVersion:'1.6.0.18',activeTier:'4H'});
    Object.assign(ctx,{name1:p,name2:title,user_avatar:'lin.png',characterId:0,characters:[{name:title,data:{}}],
        async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{includeTags:'ta_zh',enabled:true,autoJudgeRecall:false,autoHideCoveredFloors:false,
        autoSeedProfileFromLore:false,summaryApi:{mode:'profile',profileId:'graph'},
        analysisApi:{mode:'profile',profileId:'analysis'},vectorApi:{mode:'disabled'}});
    const calls=[];
    let busy=0,peak=0;
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(cfg,req){
            const phase=req.systemPrompt.match(/\[HARO_(\w+)_REVIEW\]/u)?.[1] || 'initial';
            calls.push({phase,cfg,prompt:req.prompt});
            if(calls.length>12)throw Error('重复补抽');
            peak=Math.max(peak,++busy);
            try {return JSON.stringify(await answer(phase,req.prompt,chat));} finally {busy--;}
        }});
    return {g,ctx,chat,calls,ui,peak:()=>peak,run:()=>ui.start('gap'),rows:()=>ui.getLogs().entries.find(e=>e.opType==='backfill')?.stats.writeAudit?.rows||[]};
}
const reload=g=>g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
const blocks=prompt=>prompt.split(/SOURCE \d+\n/u).slice(1).map(row=>JSON.parse(row));
function proofAnswer(prompt,select){
    return {items:blocks(prompt).map((row,source)=>({source,proofs:row.candidates.flatMap(entry=>select(row,entry))}))};
}
const slip='{{user}}把旧船票收回了口袋。随后在登记簿上签下名字。';
const slipClaim=()=>reply(0,[['林舟在登记簿上签名。','在登记簿上签下名字',[p]]]);
const proof={candidate:1,from:1,to:2};

test('六个回复、八条事实与十四次授权，同楼混合称谓、第四个开场和空楼复核',async()=>{
    const prose=[
        slip+'两人并肩走上渡轮。沈星在柜台前停下。随即拿出验票单。接着将验票单放在桌面上。',
        '沈星对着{{user}}举起了船票。沈星宣布：“北港的船今晚恢复通航。”',
        '沈星放下手里的船票。你低头翻了翻登记簿。随后从外套口袋里抽出了一张旧票。',
        '你在登记处收下了渡轮通行证。',
        '沈星签收了贴着码头标志的信封。',
        '沈星向{{user}}挥了挥手。沈星打开了检票口的铁门。'
    ];
    const items=[
        reply(0,[['林舟收好旧船票。','把旧船票收回了口袋',[p]],['林舟在登记簿上签名。','在登记簿上签下名字',[p]],
            ['林舟与沈星登上渡轮。','并肩走上渡轮',[p,a]],['沈星拿出验票单。','拿出验票单',[a],[p]],
            ['沈星将验票单放在桌面上。','将验票单放在桌面上',[a],[p]]]),
        reply(1,[['沈星宣布北港的船今晚恢复通航。','沈星宣布：“北港的船今晚恢复通航。”',[a],[p]]]),
        reply(2,[['林舟出示了渡轮通行凭据。','从外套口袋里抽出了一张旧票',[p],[a]]]),
        quiet(3),quiet(4),reply(5,[['沈星打开了检票口的铁门。','沈星打开了检票口的铁门。',[a],[p]]])
    ];
    assert.equal(items.flatMap(item=>item.grants).length,14);
    const h=await fixture(prose,(phase,prompt)=>{
        if(phase==='PROOF')return proofAnswer(prompt,({floor},{candidate,eventLine})=>
            floor===0 && [2,6].includes(eventLine)?[{candidate,from:eventLine===2?1:4,to:eventLine}]:[]);
        if(phase==='QUIET'){
            const who=prompt.includes(prose[3])?p:a;
            const quote=who===p?prose[3]:prose[4];
            return {items:[reply(0,[[quote.replace('你',p),quote,[who]]])]};
        }
        if(phase==='GRANT')return {items:[]};
        return {items};
    });
    const result=await h.run();
    assert.equal(result.succeeded,true);
    const phases=h.calls.map(r=>r.phase);
    assert.equal(phases.filter(s=>s==='PROOF').length,1);
    assert.equal(phases.filter(s=>s==='QUIET').length,2);
    assert.equal(h.peak(),1);
    assert.ok(h.calls.every(c=>c.cfg.profileId==='graph'&&!c.prompt.includes('不准发送')));
    assert.ok(h.rows().some(r=>r.stage==='原文补核' && r.character===p && r.result==='已补齐'));
    assert.ok(h.rows().some(r=>r.stage==='原文补核' && r.character===a && r.result==='已补齐'));
    assert.equal(h.g.facts.size,10);
    for(let i=0;i<2;i++) {
        const inspector=h.ui.getState().inspector.npcs;
        assert.equal(inspector[0].id,p);
        assert.equal(inspector[0].memoryCount,5);
        assert.equal(inspector.find(n=>n.id===a).memoryCount,5);
        assert.ok(h.ui.inspectNpc(p).items.some(r=>r.content.includes('登记簿')));
        assert.equal(h.ui.inspectNpc(p).items.some(r=>r.content.includes('铁门')),false);
        assert.equal(h.ui.inspectNpc(a).items.some(r=>r.content.includes('通行凭据')),false);
        assert.doesNotMatch(JSON.stringify(h.g.serialize()),/不准发送|HARO_PROOF_REVIEW|eventLine/);
        reload(h.g);
    }
    // Exercise the actual read path after reloading, including the prompt
    // for a role who has no knowledge of the other person's action.
    const queryText='登记簿上签名，渡轮通行证和检票口铁门';
    for (const npcId of [p,a]) {
        const context=await h.g.retrieveContextForNpc({npcId,currentMsgId:30,queryText,topK:12});
        const prompt=h.g.buildEpistemicPrompt({npcId,...context,queryText});
        if (npcId===p) {
            assert.match(prompt,/登记簿上签名/);
            assert.match(prompt,/收下了渡轮通行证/);
            assert.doesNotMatch(prompt,/检票口的铁门/);
        } else {
            assert.match(prompt,/检票口的铁门/);
            assert.doesNotMatch(prompt,/登记簿上签名|收下了渡轮通行证/);
        }
    }
});

test('前置行动证明在场，主角和另一位听者各六条；提及、离场、睡着、隔音、事后到达均不能补授',async()=>{
    const prose=[],items=[];
    for(let i=0;i<6;i++){
        const one='沈星宣布：“第'+i+'批货物已经抵达北港。”',two='沈星宣布：“第'+i+'艘渡轮停在南岸。”';
        prose.push('苏晴弯腰捡起地上的记录本。'+one+'你合上了手里的笔记本。'+two);
        items.push(reply(i,[[one,one,[a],[b]],[two,two,[a],[p]]],[a,b]));
    }
    const h=await fixture(prose,()=>({items}));
    await h.run();
    assert.equal(h.calls.length,1);
    for(const name of [p,b]) assert.equal(h.ui.inspectNpc(name).items.length,6);
    assert.equal(h.ui.inspectNpc(a).items.length,12);
    const quote=items[0].facts[0].quote;
    const verify=before=>npcGrantVerifier(before+quote,h.g,[p,b,a])(grant(p,'a0',quote,'WITNESS'),{content:quote});
    for(const bad of ['沈星提到你合上了书。','“你合上了笔记本。”','你合上了书，随后离开了房间。',
        '你弯腰捡起纸张，随后睡着了。','你在门外，听不到里面的声音。','沈星希望你合上书。','如果你拿出登记簿。',
        '视频另一头的你合上笔记本。',''])assert.ok(verify(bad),bad);
    assert.ok(npcGrantVerifier(quote+'你才到场。',h.g,[p,a])(grant(p,'a0',quote,'WITNESS'),{content:quote}));
    assert.ok(npcGrantVerifier('你合上笔记本。'+quote,h.g,[p,a])(grant(p,'a0',quote,'WITNESS'),{content:quote,isSecret:true}));
});

test('原文补核只能选择当前来源的原候选，拒绝越界、重复、改人、换场和无关证据',async()=>{
    for(const [line,answer] of [[slip,[{candidate:77,from:1,to:2}]],[slip,[proof,proof]],[slip,[{...proof,to:3}]],
        ['你放下了笔。随后沈星在登记簿上签下名字。',[proof]],['你离开了办公室。随后在登记簿上签下名字。',[proof]],
        ['你与沈星在窗口等候。随后沈星在登记簿上签下名字。',[proof]]]) {
        const h=await fixture([line],phase=>phase==='PROOF'?{items:[{source:0,proofs:answer}]}:
            phase==='initial'?{items:[slipClaim()]}:{items:[]});
        await h.run();
        assert.equal(h.g.knowledgeEdges.get(p)?.size,0,line);
    }
});

test('智能补缺修复旧空楼只执行一次，普通天气不触发二次请求',async()=>{
    const msg='你低头确认了签收单。',rain='河面上飘起了小雨。';
    const h=await fixture([msg,rain],(phase,prompt)=>({items:phase==='initial'&&prompt.includes(rain)?[quiet(0),quiet(1)]:[quiet(0)]}));
    const [unit]=planSources(h.ctx,'',null,false,{rawFirst:true,storyFilter:{includeTags:'ta_zh'}});
    const [legacy]=decodeBatch(JSON.stringify(quiet(0)),[unit],{chat:h.chat,graph:h.g});
    h.g.events.set(unit.key,legacy.event);
    await h.run();
    assert.equal(h.g.events.get(unit.key).backfill.quietReviewed,true);
    assert.equal(h.calls.filter(c=>c.phase==='QUIET').length,1);
    assert.ok(h.rows().some(r=>r.floor===0 && r.stage==='空楼复核' && r.result==='无新增'));
    const count=h.calls.length;
    reload(h.g);
    await h.run();
    assert.equal(h.calls.length,count);
    assert.equal(h.g.facts.size,0);
    assert.equal(h.calls.filter(c=>c.prompt.includes(rain)).length,1);
});

test('复读无新增楼层时，超时或含糊答复不能核销，发现事实后保留具体拦截原因',async()=>{
    for (const answer of ['timeout','unclear','missed']){
        const quote='签收了渡轮通行证';
        const h=await fixture(['沈星签收了渡轮通行证。你还没到场。'],phase=>{
            if(phase==='initial')return {items:[quiet(0)]};
            if(phase!=='QUIET')return {items:[]};
            if(answer==='timeout')throw Object.assign(Error('模拟超时'),{code:'TIMEOUT'});
            if(answer==='unclear')return {items:[{...quiet(0),noNewFacts:false}]};
            return {items:[reply(0,[['沈星签收了渡轮通行证。',quote,[p]]])]};
        });
        const result=await h.run();
        assert.equal(result.noFactsCount,0,answer);
        assert.equal(h.ui.inspectNpc(p).items.length,0);
        assert.equal(h.g.facts.size,answer==='missed'?1:0);
        assert.ok(h.rows().some(r=>r.stage==='空楼复核' && r.result===(answer==='missed'?'重新提取':'未核对')));
        if(answer==='missed')assert.ok(h.rows().some(r=>r.character===p && r.stage==='引文核验' && r.result==='未写入'));
        assert.ok([...h.g.events.values()].every(ev=>!ev.backfill?.noNewFacts && !ev.backfill?.quietReviewed));
    }
});

test('补核超时保留已写对的角色，换分支则整批丢弃',async()=>{
    for(const change of [false,true]){
        const same='沈星亲手签收了包裹。';
        const first=reply(0,[['林舟在登记簿上签名。','在登记簿上签下名字',[p]],[same,same,[a]]]);
        const h=await fixture([slip+same],(phase,_,chat)=>{
            if(phase==='initial')return {items:[first]};
            if(phase==='PROOF'){
                if(change)chat[0].swipe_id=4;
                else throw Object.assign(Error('不应泄露的接口内容'),{code:'TIMEOUT'});
                return {items:[{source:0,proofs:[proof]}]};
            }
            return {items:[]};
        });
        if(change) {await assert.rejects(h.run(),/变化|切换/);assert.equal(h.g.facts.size,0);}
        else {
            await h.run();
            assert.equal(h.ui.inspectNpc(a).items.length,1);
            assert.equal(h.ui.inspectNpc(p).items.length,0);
            assert.doesNotMatch(JSON.stringify(h.rows()),/不应泄露/);
            assert.ok(h.rows().some(r=>r.result==='未补齐'));
        }
    }
});

test('混用我、你、真名和未替换宏时按本段视角识别，不把卡片自述和引用中的你记给主角',()=>{
    const g=new Graph();
    g.bindPersona({name1:p,user_avatar:'lin.png',chat:[]});
    g.registerNpc(a);
    const quote='我拿出渡轮通行证。';
    const verify=(name,prose,excerpt=quote)=>npcGrantVerifier(a+'：'+prose,g,[p,a],{speakerNpc:a})(
        grant(name,'x',excerpt),{content:name+'拿出渡轮通行证。'});
    assert.equal(verify(p,'【林舟视角】\n'+quote),'');
    assert.equal(verify(a,'【林舟视角】\n'+quote),'引文未包含获知者');
    assert.ok(verify(p,'【视角：林舟】\n【沈星视角】\n'+quote));
    assert.ok(verify(p,quote));
    assert.equal(verify(a,quote),'');
    for(const who of [p,'您','你','{{user}}','{user}']){
        const text=quote.replace('我',who);
        assert.equal(verify(p,text,text),'',who);
    }
    assert.ok(verify(p,'沈星对苏晴说：“你拿出渡轮通行证。”','你拿出渡轮通行证。'));
    assert.ok(verify(p,'沈星笑道：“【林舟视角】”\n'+quote));
});

test('旧版部分回填保留原编号，补核后重载不再提取；主动撤权不可复活',async()=>{
    const action='沈星亲手拿起了白色信封。';
    const first=reply(0,[['林舟在登记簿上签名。','在登记簿上签下名字',[p]],[action,action,[a]]]);
    const h=await fixture([slip+action],phase=>phase==='PROOF'?{items:[{source:0,proofs:[proof]}]}:{items:[first]});
    h.g.bindPersona(h.ctx);
    const [unit]=planSources(h.ctx,'',null,false,{rawFirst:true,storyFilter:{includeTags:'ta_zh'}});
    unit.swipe=3;
    const [before]=decodeBatch(JSON.stringify({items:[first]}),[unit],{chat:h.chat,graph:h.g});
    Object.assign(before.event.backfill,{usable:true,archiveComplete:false,swipe:3});
    await h.g.ingestEvent(before);
    const [missing,known]=before.facts;
    assert.ok(!h.g.knowledgeAt(p,missing.id));
    assert.ok(h.g.knowledgeAt(a,known.id));
    reload(h.g);
    await h.run();
    assert.equal(h.g.facts.size,2);
    assert.equal(h.g.knowledgeAt(p,missing.id)?.sourceType,'ACTOR');
    assert.ok(h.g.knowledgeAt(a,known.id));
    const count=h.calls.length;
    reload(h.g);
    await h.run();
    assert.equal(h.calls.length,count);
    assert.equal(h.g.facts.size,2);
    h.g.revokeKnowledge(p,missing.id);
    await h.run();
    assert.equal(h.g.knowledgeAt(p,missing.id),null);
    assert.ok(h.g.knowledgeAt(a,known.id));
});
