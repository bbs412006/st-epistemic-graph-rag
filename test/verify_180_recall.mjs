import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { bootHarness } from './host_fixture.mjs';

const hero = '沈宁', away = '陆离';
const player = mes => ({name:'林舟',is_user:true,mes});
const narration = mes => ({name:'旁白',is_user:false,mes});
const setting = '沈宁把赤玉药瓶收好，药铺掌柜从柜台上拿起信封，催她明早取货。徒弟在后院熬制解毒汤，客栈大堂里，林月裹紧身上的蓝纹披风，又按药材清单细细核对茯苓和当归。三枚银锭已花完。';
const question = '旧账本在哪里？';
const ledger = '沈宁把旧账本藏在石桥下面。';

async function add(g, id, floor, npcId, content, extra = {}) {
    if (!g.npcs.has(npcId)) g.registerNpc(npcId);
    await g.ingestEvent({
        event: {id:'ev_' + id,messageId:floor,participants:[npcId]},
        facts: [{id,content}],
        epistemicGrants:[{npcId,factId:id,sourceType:'ACTOR',...extra}]
    },{skipEmbedding:true});
}

test('换话题时旧账本排在上一楼药铺剧情之前，单人和群像预算均保留直接答案',async()=>{
    const g = new LongTermEpistemicGraph();
    const facts = [
        ledger,'沈宁在药铺取走赤玉药瓶。','客栈掌柜请沈宁明早取货。','沈宁翻过木窗，带走赤玉钥匙。',
        '沈宁接过药铺掌柜递来的信封。','药铺掌柜叫沈宁收好赤玉药瓶。','沈宁打量药铺柜台上的木盒。',
        '沈宁记下了掌柜要求的药材清单。','掌柜让徒弟去熬制解毒汤。','沈宁从后院走进客栈大堂。',
        '沈宁在客栈大堂看到林月。','林月把蓝纹披风挂在柜台旁。','林月帮掌柜卖过茯苓。',
        '掌柜收好了三枚银锭。','沈宁买下了茯苓和当归。'
    ];
    for (const [i,text] of facts.entries()) await add(g,'f'+i,i*15,hero,text);
    const queryText = setting+'\n'+question;
    const res = await g.retrieveContextForNpc({npcId:hero,queryText,currentMsgId:220,topK:8});
    assert.equal(res.activeFacts[0].factId,'f0');
    assert.ok(res.activeFacts[0].scoreBreakdown.turnBoost > 0);
    assert.match(g.buildEpistemicPrompt({npcId:hero,...res,maxPromptChars:500}),/石桥/);
    const scene = await g.buildSceneEpistemicPrompt([hero],220,queryText,{turnText:question,topK:1,maxPromptChars:500});
    assert.match(scene,/石桥/);
    const disabled = await g.retrieveContextForNpc({npcId:hero,queryText,currentMsgId:220,recallOptions:{queryExpansion:false}});
    assert.ok(disabled.activeFacts.every(f=>!f.scoreBreakdown.turnBoost));
});

test('实际引用只影响同一人近八楼的指代追问，撤权、换页、回看和失真知情各自生效',async()=>{
    const g = new LongTermEpistemicGraph();
    await add(g,'book',1,hero,ledger);
    await add(g,'seal',2,hero,'陆离把青玉印章放入柜中。',{sourceType:'HEARSAY',sourceNpc:away,distortedContent:'陆离说木盒在书架。'});
    await add(g,'private',3,away,'陆离藏了一封密信。');
    assert.equal(g.recordRecallUsage(40,hero,['book']),1);
    assert.equal(g.recordRecallUsage(40,away,['private']),1);
    const recall = async (queryText='那东西呢？',currentMsgId=41) =>
        (await g.retrieveContextForNpc({npcId:hero,queryText,currentMsgId})).activeFacts;
    const boosted = async (...args) => (await recall(...args)).filter(f=>f.scoreBreakdown.referenceBoost).map(f=>f.factId);
    assert.deepEqual(await boosted(),['book']);
    assert.deepEqual(await boosted('那东西呢？',39),[]);
    assert.deepEqual(await boosted('那东西呢？',48),[]);
    assert.deepEqual(await boosted('说说那个木盒在哪里？'),[]);
    assert.deepEqual(await boosted('话题转到木盒。\n那东西呢？'),[]);
    assert.equal(g.recordRecallUsage(40,hero,['seal']),1);
    assert.deepEqual(await boosted(),[],'同楼两个可能的指代对象，不强选其一');
    assert.deepEqual(await boosted('话题转到木盒。\n那东西呢？'),['seal']);
    const r = await recall('话题转到木盒。\n那东西呢？');
    assert.equal(r[0].effectiveText,'陆离说木盒在书架。');
    assert.doesNotMatch(JSON.stringify(r),/青玉印章|密信/);
    g.switchSwipeBranch(40,0,1);
    assert.deepEqual(await boosted('话题转到木盒。\n那东西呢？'),[]);
    assert.equal(g.switchSwipeBranch(40,1,0),true);
    assert.deepEqual(await boosted('话题转到木盒。\n那东西呢？'),['seal']);
    g.revokeKnowledge(hero,'seal');
    assert.ok(!(await recall()).some(f=>f.factId==='seal'));
    g.truncateFromFloor(40);
    assert.deepEqual(await boosted(),[]);
});

test('无近期引用时罕见的指示词不会压过本人和在场对象的约定，明确编号仍走精准检索',async()=>{
    const g = new LongTermEpistemicGraph();
    g.registerNpc(hero);
    g.registerNpc(away);
    const facts = Array.from({length:210},(_,i)=>({id:'box'+i,content:'沈宁核对第'+i+'只货箱。'}));
    facts.push({id:'noise',content:'沈宁那晚整理了船票，票号 BX-407。',entities:['BX-407']});
    facts.push({id:'other',content:'沈宁和林月在客栈核对发票。'});
    await g.ingestEvent({
        event:{id:'inventory',messageId:0,participants:[hero]},facts,
        epistemicGrants:facts.map(f=>({npcId:hero,factId:f.id,sourceType:'ACTOR'}))
    },{skipEmbedding:true});
    await g.ingestEvent({
        event:{id:'visit',messageId:30,participants:[hero,away]},
        facts:[{id:'promise',content:'沈宁和陆离商定明晚去古渡口归还白瓷花瓶。',entities:[hero,away,'白瓷花瓶','古渡口'],
            narrative:{key:'归还',status:'open',importance:3}}],
        epistemicGrants:[hero,away].map(npcId=>({npcId,factId:'promise',sourceType:'ACTOR'}))
    },{skipEmbedding:true});
    await add(g,'private',32,away,'陆离私下藏了一件铜器。');
    const first = async queryText => {
        const outMeta = {};
        const res = await g.retrieveContextForNpc({npcId:hero,currentMsgId:45,queryText,topK:1,
            queryContext:{presentNpcs:[hero,away]},outMeta});
        assert.doesNotMatch(JSON.stringify([res,outMeta]),/铜器/);
        return {id:res.activeFacts[0].factId,expanded:outMeta.expandedTerms};
    };
    assert.equal(g.recallLog.size,0);
    const vague = await first('你说的那一回，后来呢？');
    assert.equal(vague.id,'promise');
    assert.ok(vague.expanded.includes('白瓷花瓶'));
    const specific = await first('还记得 BX-407 吗？');
    assert.equal(specific.id,'noise');
    assert.ok(!specific.expanded.includes('白瓷花瓶'));
    assert.equal(g.recordRecallUsage(44,hero,['other']),1);
    const differentPartner = await first('咱们说好的那件事呢？');
    assert.ok(differentPartner.expanded.includes('白瓷花瓶'),'刚引用过与另一个人的事，不屏蔽目前在场者的线索');
    const confirmed = await first('还在聊客栈的发票。\n那件事后来呢？');
    assert.equal(confirmed.id,'other','上文明确佐证旧话题时仍优先沿用');
    assert.ok(!confirmed.expanded.includes('白瓷花瓶'));
});

test('群像自动选角排除旁及、否定和离场，明确呼叫、别名、切镜和登场仍可切换',async()=>{
    const { graph:g,idxSandbox:env,ctx,wandActions } = await bootHarness({chat:[narration('陆离在外地。'),narration('沈宁坐着喝茶。')]});
    g.registerNpc(away,away,['阿离']);
    await add(g,'private',0,away,'陆离独自把信藏在古塔。');
    await add(g,'tea',1,hero,'沈宁听说陆离已出城。');
    const pick = mes => env.resolveSceneNpcs([...ctx.chat,player(mes)],{queryText:mes});
    for (const q of ['不要告诉陆离这件事，他还在外地。','沈宁知道陆离的下落吗？','我想起阿离。','我和沈宁聊起陆离。','别去找阿离。','陆离已经离开了。','我对陆离的看法变了。','如果陆离走进来呢？']) {
        const p = pick(q);
        assert.deepEqual([...p.sceneNpcs],[hero],q);
        assert.ok(!p.focusNpcs.includes(away),q);
    }
    for (const q of ['我去后院找阿离。','陆离，你过来。','陆离，账本在哪？','镜头切到陆离。','陆离推门而入。','我呼叫陆离。','先提到陆离。随后镜头切到阿离。']) {
        const p = pick(q);
        assert.equal(p.focusNpcs[0],away,q);
        assert.deepEqual([...p.sceneNpcs],[away,hero],q);
        assert.deepEqual([...g.messagePresence.get(1)],[hero]);
    }
    const off = env.resolveSceneNpcs([player('陆离已离开。')],{observedPresent:[away,hero]});
    assert.deepEqual([...off.sceneNpcs],[hero]);
    const continues = env.resolveSceneNpcs([player('我呼叫陆离。'),narration('沈宁继续喝茶。')],{observedPresent:[hero]});
    assert.deepEqual([...continues.sceneNpcs],[hero]);
    assert.deepEqual([...env.resolveSceneNpcs([],{observedPresent:[],queryText:'提到陆离。'}).sceneNpcs],[]);
    const sim = await wandActions.runRecallPlayground({isSceneMode:true,queryText:'不要告诉陆离这件事，他还在外地。'});
    assert.deepEqual([...sim.sceneNpcs],[hero]);
    assert.doesNotMatch(sim.prompt,/古塔|private_memory of="陆离"/);
    assert.match(sim.prompt,/听说陆离已出城/);
});

test('真实生成区分多行提问的完整边界，续写不将前轮提问当作新的指令',async()=>{
    const chat=[narration(ledger),narration(setting),player('我换了个话题。\n'+question)];
    const {graph:g,idxSandbox:env,ctx} = await bootHarness({chat});
    ctx.name2=hero;
    await add(g,'book',0,hero,ledger);
    await add(g,'trade',1,hero,'掌柜要她明早取货。');
    const inputs=[];
    const retrieve = g.retrieveContextForNpc.bind(g);
    g.retrieveContextForNpc = options => { inputs.push(options); return retrieve(options); };
    for (const mode of ['follow','scene']) {
        env.extension_settings['st-epistemic-graph-rag'].speakerMode=mode;
        await env.epistemicGraphInterceptor(structuredClone(chat),8192,()=>{},'normal');
        assert.equal(inputs.at(-1).queryContext.turnText,chat.at(-1).mes);
        assert.equal(inputs.at(-1).queryText,setting+'\n'+chat.at(-1).mes);
    }
    const long = [narration('药铺。\n'.repeat(220)),player('林舟沉默了很久。\n'.repeat(180)+question)];
    const query = env.buildCleanQuery(long,[0,1],'',true);
    const clipped = env.currentQueryTurn(long,query,1);
    assert.ok(clipped.startsWith('林舟沉默') && clipped.endsWith(question));
    assert.ok(clipped.includes('…') && query.endsWith(clipped));
    chat.push(narration('她沉默片刻。'));
    assert.equal(env.currentQueryTurn(chat,'沉默片刻。',3),'');
});
