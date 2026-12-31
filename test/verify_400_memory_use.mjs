import test from 'node:test';
import assert from 'node:assert/strict';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {selectFloorChroniclesForRecall} from '../floor_chronicles.js';
import {compactFocusedRecaps,focusFollowups} from '../followup_focus.js';
import {bootHarness} from './host_fixture.mjs';

const a='沈星',b='陈默',c='林禾';
const query='那批码头船票和钥匙呢？';
const once=(s,x)=>assert.equal(s.split(x).length-1,1,x);
const base=()=>{const g=new Graph(null);for(const n of [a,b,c])g.registerNpc(n);return g;};
async function give(g,facts,owners=[a],floor=2,extra=[]) {
    await g.ingestEvent({event:{id:'ev'+floor,messageId:floor,participants:owners},facts,
        epistemicGrants:owners.flatMap(npcId=>facts.map(f=>({factId:f.id,npcId,sourceType:'ACTOR'}))).concat(extra)
    },{skipEmbedding:true});
}
const recalled=(g,id,score=0.6,topicLexical=0.7)=>({factId:id,sourceType:'ACTOR',messageId:g.facts.get(id).messageId,
    effectiveText:g.facts.get(id).content,score,scoreBreakdown:{topicLexical}});
const player={role:'user',content:query,__taFloor:0}, chat=[{mes:query,is_user:true}];
const packet=prompt=>[{role:'system',content:prompt},player];

test('移动已选的相关记忆到真实输入前，按分数取五条，不复制也不移动空相关、高频闲聊和被改写的记录',async()=>{
    const g=base();
    const facts=Array.from({length:8},(_,i)=>({id:'d'+i,content:'码头今日发出第'+i+'批船票。'}));
    await give(g,facts);
    const activeFacts=facts.map((f,i)=>recalled(g,f.id,1-i/10,i===0?0:0.5));
    const focusLines=[];
    const ownMemory=g.buildEpistemicPrompt({npcId:a,activeFacts,outFocusLines:focusLines});
    const messages=packet(ownMemory),options={ownMemory,focusLines,chat,maxPromptChars:3000};
    const {memory,focus}=focusFollowups(messages,options);
    assert.ok(focus.startsWith('【本轮记忆重点】'));
    assert.ok(focus.includes('[TA_DYNAMIC]'));
    assert.equal(messages.at(-1),player);
    assert.equal(messages.at(-2).role,'system');
    assert.match(focus,/<private_memory of="沈星">/);
    assert.doesNotMatch(focus,/约定与伏笔/);
    for (const [i,f] of facts.entries()) {
        once(memory+focus,f.content);
        assert.equal(focus.includes(f.content),i>0&&i<=5);
    }
    assert.equal(focusFollowups(messages,options),null);
    assert.equal(focusFollowups(packet('已改写的记忆'),options),null);
    assert.equal(focusFollowups(packet(ownMemory),{...options,maxPromptChars:20}),null);
    const partial=packet(ownMemory);
    assert.equal(focusFollowups(partial,{...options,focusLines:focusLines.slice(0,2)}),null);
    assert.equal(partial.length,2);
});

test('约定与本轮相关行共用提醒，未触发的线索不重启，误信与转述保留个人版本',async()=>{
    const g=base(),oath='沈星答应在茶馆归还借来的手稿。';
    await give(g,[{id:'p',content:oath},{id:'x',content:'沈星借到了码头仓库钥匙。'},{id:'y',content:'沈星预订了回城船票。'}]);
    assert.ok(g.addCommitment({id:'rent',content:oath,knowers:[a],createdAtMsg:2,factId:'p',triggerLocation:'茶馆'}));
    const focusLines=[];
    const ownMemory=g.buildEpistemicPrompt({npcId:a,activeFacts:['p','x','y'].map(id=>recalled(g,id)),outFocusLines:focusLines,
        queryContext:{currentMsgId:5,queryText:query,currentLocation:'茶馆'}});
    const messages=packet(ownMemory);
    const {focus,memory}=focusFollowups(messages,{ownMemory,focusLines,chat,maxPromptChars:3200});
    assert.match(focus,/^【本轮约定与伏笔】/);
    assert.ok(focus.includes('[TA_DYNAMIC]'));
    assert.match(focus,/仓库钥匙/);assert.match(focus,/回城船票/);
    once(memory+focus,oath);
    assert.equal(messages.length,3);
});

test('同楼只去重明确覆盖的普通事实，保留不同事件、关系转折、未更新的个人认知和信息来源',async()=>{
    const g=base();
    const seen='沈星和陈默一同在码头办理了登船手续。';
    const other='沈星把图书馆钥匙交给了林禾。';
    const rel='沈星决定今后不再信任陈默。';
    await give(g,[{id:'seen',content:seen},{id:'other',content:other},{id:'rel',content:rel,category:'relation'}],[a,b]);
    const wrong='会议将在西楼召开。';
    await give(g,[{id:'real',content:'会议在东楼召开。'}],[b],3,[{npcId:a,factId:'real',sourceType:'HEARSAY',sourceNpc:c,distortedContent:wrong}]);
    g.setFloorSummary(2,{segments:[{visibility:'public',text:seen+rel}]});
    const rc=selectFloorChroniclesForRecall(g,{activeId:a,cutoff:4});
    const prompt=g.buildEpistemicPrompt({npcId:a,recalledChronicles:rc,
        activeFacts:[recalled(g,'seen'),recalled(g,'other'),recalled(g,'rel'),
            {factId:'real',effectiveText:wrong,sourceNpc:c,sourceType:'HEARSAY'}]});
    const rest=prompt.split('</haro_chronicles>')[1];
    assert.ok(!rest.includes(seen)&&rest.includes(other)&&rest.includes(rel));
    assert.match(rest,/林禾.*仅知所闻版本.*会议将在西楼/);
    assert.doesNotMatch(prompt,/在东楼/);
    const scene=await g.buildSceneEpistemicPrompt([a,b],4,'码头手续 钥匙 不再信任 会议',{chronicleRecall:{enabled:true},topK:10});
    once(scene,seen);
    assert.ok(!scene.split('</haro_chronicles>')[1].includes(seen));
    assert.match(scene,/图书馆钥匙/);
});

test('单向关系的缘由只取本人有权使用的短证据，撤销、未来记录与已有事实不重复注入',async()=>{
    const g=base(),reason='陈默替沈星垫付了船票钱。';
    await give(g,[{id:'help',content:reason}]);
    g.updateNpcRelation(a,b,{stance:'感激',keyFactIds:['help']},{source:'manual',floor:2});
    const read=(owner=a,cutoff=4,activeFacts=[])=>g.buildEpistemicPrompt({npcId:owner,activeFacts,
        queryContext:{currentMsgId:cutoff,queryText:'陈默',presentNpcs:[a,b]}});
    const before=read();
    assert.match(before,/相关经历：陈默替沈星垫付了船票钱/);
    assert.ok(!read(b).includes(reason)&&!read(a,1).includes(reason));
    once(read(a,4,[recalled(g,'help')]),reason);
    const emitted=[], outMeta={};
    g.buildEpistemicPrompt({npcId:a,outMeta,outEmittedFacts:emitted,queryContext:{currentMsgId:4,queryText:b}});
    assert.equal(emitted.length,0,'关系缘由不重复计次或参与评分');
    assert.deepEqual(outMeta.relationEvidence,[[a,[{factId:'help'}]]]);
    assert.doesNotMatch(JSON.stringify(outMeta),/help/);
    const receipt=g.captureDeliveryEvidence(outMeta.relationEvidence,4);
    assert.ok(g.validDeliveryEvidence(receipt));
    g.revokeKnowledge(a,'help');
    assert.ok(!read().includes(reason));
    assert.equal(g.validDeliveryEvidence(receipt),false);
});

test('已变更的客观事实不通过旧认知泄露给未知情者，获知更正后可区分新旧',async()=>{
    const g=base(),prior='会议原定在东馆召开。',now='会议临时改在西馆召开。';
    await give(g,[{id:'old',content:prior}],[a,b]);
    await give(g,[{id:'next',content:now,supersedesFactId:'old'}],[b],4);
    const read=async npcId=>{
        const ctx={npcId,currentMsgId:6,queryText:'会议原定在什么地方，现在地点变了吗？'};
        const res=await g.retrieveContextForNpc(ctx);
        return g.buildEpistemicPrompt({npcId,queryContext:ctx,...res});
    };
    const old=await read(a);
    assert.match(old,/本人最后所知.*会议原定/);
    assert.doesNotMatch(old,/西馆|已被新事实取代/);
    assert.match(await read(b),/西馆/);
});

test('三红联动的实际最终请求：独立纪要预算不挤掉记忆重点，普通条目不触发第二次召回',async()=>{
    const history=Array.from({length:10},(_,i)=>({is_user:i%2===1,is_system:false,name:i%2?'林舟':a,
        mes:i===9?query:'第'+i+'楼调查。',swipe_id:0}));
    const {idxSandbox:env,handlers,graph:g}=await bootHarness({chat:history});
    const p=new Map();
    env.setExtensionPrompt=(key,v)=>p.set(key,v);
    Object.assign(env.getSettings(),{activeSpeaker:a,speakerMode:'manual',enabled:true,autoSeedProfileFromLore:false,
        summaryApi:{mode:'tavern'},realtimeBuildMode:'inline',maxPromptChars:900});
    const facts=[{id:'key',content:'沈星在码头找到八号钥匙。',entities:['码头','钥匙']},{id:'ticket',content:'沈星买了一张码头船票。',entities:['码头','船票']}];
    await give(g,facts);
    const {floorStamp}=await import('../floor_source.js');
    g.setFloorSummary(0,{sourceStamp:floorStamp(history[0]),segments:[{visibility:'public',text:'纪要内容'.repeat(280)}]});
    const outgoing=structuredClone(history);
    await env.epistemicGraphInterceptor(outgoing,8192,assert.fail,'normal');
    const memory=p.get('epistemic_graph_rag');
    assert.match(memory,/haro_chronicles/);
    const data={type:'normal',messages:[{role:'system',content:memory},...outgoing.map(m=>({role:m.is_user?'user':'assistant',content:m.mes}))]};
    await handlers.get('chat_completion_settings_ready')(data);
    assert.match(data.messages.at(-2).content,/本轮记忆重点/);
    assert.equal(data.messages.at(-1).content,query);
    for(const f of facts)once(data.messages.map(m=>m.content).join('\n'),f.content);
    assert.equal(data.messages.filter(m=>m.content.includes('<haro_chronicles')).length,1);
});

test('同楼的疑问、否定和未署名者的私密段，不能消除本人的亲历行', async()=>{
    const g=base(), fact='沈星已拿到船票';
    await give(g,[{id:'ticket',content:fact+'。'}],[a,b]);
    for (const text of [fact+'？','没有证据证明'+fact+'。']) {
        g.setFloorSummary(2,{segments:[{visibility:'public',text}]});
        const recalledChronicles=selectFloorChroniclesForRecall(g,{activeId:a,cutoff:4});
        const prompt=g.buildEpistemicPrompt({npcId:a,recalledChronicles,activeFacts:[recalled(g,'ticket')]});
        assert.ok(prompt.split('</haro_chronicles>')[1].includes(fact));
    }
    g.setFloorSummary(2,{segments:[{visibility:'private',participants:[b],text:fact+'。'}]});
    const scene=await g.buildSceneEpistemicPrompt([a,b],4,'船票',{chronicleRecall:{enabled:true}});
    assert.ok(scene.split('</haro_chronicles>')[1].includes(fact));
});

test('不同人的重点分别署名，纪要里的仿写行不参与移动',async()=>{
    const g=base(), focusLines=[];
    await give(g,[{id:'a1',content:'沈星订了南港船票。'},{id:'b1',content:'陈默拿到西楼钥匙。'}],[a,b]);
    const lines=['a1','b1'].map((id,i)=>{
        const input={npcId:[a,b][i],activeFacts:[recalled(g,id)],outFocusLines:focusLines};
        g.buildEpistemicPrompt(input);
        return focusLines.at(-1).line;
    });
    const fake='<haro_chronicles title="旧事">\n'+lines[1]+'\n</haro_chronicles>';
    const run=ownMemory=>focusFollowups(packet(ownMemory),{ownMemory,focusLines,chat,maxPromptChars:3000});
    assert.equal(run([fake,lines[0]].join('\n')),null);
    const result=run([fake,...lines].join('\n'));
    assert.equal(result.memory,fake);
    const sections=result.focus.split('</private_memory>');
    assert.match(sections[0],/of="沈星".*南港船票/s);
    assert.doesNotMatch(sections[0],/西楼钥匙/);
    assert.match(sections[1],/of="陈默".*西楼钥匙/s);
    assert.doesNotMatch(sections[1],/南港船票/);
});

test('旧楼补发的本人见闻仅在本轮重点保留一份全文，保留其他楼、其他人和非等价历史',async()=>{
    const g=base(),focusLines=[];
    const facts=[{id:'first',content:'沈星取走两张船票。'},{id:'second',content:'沈星保管了客房钥匙。'},
        {id:'third',content:'陈默准备了干粮。'}];
    await give(g,facts);
    const ownMemory=g.buildEpistemicPrompt({npcId:a,outFocusLines:focusLines,activeFacts:facts.slice(0,2).map(f=>recalled(g,f.id))});
    const messages=packet(ownMemory);
    const {focus}=focusFollowups(messages,{ownMemory,focusLines,chat,maxPromptChars:3200});
    const summary=g.getFloorVisibilityForNpc(2,a).visibleLines.join('；');
    const content='<ta_record>【历史摘要】\n'+summary+'\n</ta_record>';
    const projected={role:'assistant',content,__taHistoryCompacted:true,__taFloor:2,__taRawContentBeforeTransform:content};
    const early={role:'system',content:'【早先历史摘要补充 · 角色认知】\n[#3 AI] '+summary+'\n[#5 AI] '+summary,
        __taHistoryBackfilled:true,__taHaroScoped:true};
    const negation=content.replace('取走','没有取走');
    const unchanged=[{...projected,__taFloor:4},{...projected,role:'user'},
        {...projected,content:negation},{...projected,__taHistoryCompacted:false}];
    const original=structuredClone(unchanged);
    messages.splice(1,0,projected,early,...unchanged);
    const run=(owner,copy=focus)=>compactFocusedRecaps(messages,copy,focusLines,g,owner);
    run(b);
    run(a,focus+'文字有变动');
    assert.equal(projected.content,content);
    run(a);
    assert.match(projected.content,/见本轮记忆 f1；见本轮记忆 f2；当时所见所做：陈默准备了干粮。/);
    assert.equal(projected.__taRawContentBeforeTransform,projected.content);
    assert.equal(early.content.split('\n')[2],'[#5 AI] '+summary);
    assert.ok(early.content.includes('见本轮记忆 f1'));
    for(const f of facts.slice(0,2))once(projected.content+focus,f.content);
    assert.deepEqual(unchanged,original);
    const after=structuredClone(messages);
    run(a);
    assert.deepEqual(messages,after);
});
