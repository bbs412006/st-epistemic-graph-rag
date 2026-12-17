import test from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {floorStamp} from '../backfill.js';
import {turnContinuityHint} from '../turn_local.js';
import {focusFollowups} from '../followup_focus.js';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';

const actor = '沈星', other = '陆离';
const oath = '沈星答应明晚在茶楼归还铜钥匙。';
const query = '再问问，之前归还铜钥匙的约定是什么？';
const user = mes => ({mes, is_user:true, name:'林舟'});
const story = mes => ({mes, is_user:false, name:actor});
const full = '<ta_zh>' + oath + '</ta_zh>';
const record = '<ta_record>【历史摘要】\n当时所见所做：' + oath + '\n</ta_record>';
const count = rows => rows.map(row=>row.content).join('\n').split(oath).length - 1;

// Both the second-turn replay and the sixth-turn recap in the live ST
// fixture used to send the exact promise four times. Exercise the real
// interceptor and its final outbound hook, not only the string formatter.
async function runTurn(history, request = query) {
    const payload = {
        present:[actor], userPresent:[actor], facts:[{id:'key0', content:oath, anchor:oath, entities:[actor]}],
        grants:[{npcId:actor, factId:'key0', sourceType:'ACTOR', quote:oath}],
        commitments:[{action:'add', content:oath, knowers:[actor], triggerTime:'明晚',
            triggerLocation:'茶楼', triggerItems:['铜钥匙'], quote:oath, factId:'key0'}]
    };
    const raw = full + '\n<ta_record>渡口。' + oath + '</ta_record>\n<ta_graph_delta>' + JSON.stringify(payload) + '</ta_graph_delta>';
    const chat = [story('沈星在渡口。'), user('明晚你能把铜钥匙还给我吗？'), story(raw)];
    if (history === 'summary') for (let n = 0; n < 4; n++) chat.push(user('接下来呢？'), story('沈星放下茶杯。'));
    chat.push(user(request));
    const h = await bootHarness({chat});
    const {idxSandbox:env, ctx, graph, handlers, taBridgeObj} = h;
    Object.assign(ctx, {name1:'林舟', async saveMetadata(){}});
    Object.assign(env.getSettings(), {autoSeedProfileFromLore:false, summaryApi:{mode:'tavern'}, realtimeBuildMode:'inline',
        speakerMode:'manual',activeSpeaker:actor});
    taBridgeObj.modules.haroFollowups = true;
    taBridgeObj.presetVersion = '1.5.0.9';
    await env.parseAndApplyGraphMarkup(raw, 2, graph, {rawChat:chat,stamp:floorStamp(chat[2])});
    assert.equal(graph.commitments.size,1);
    const entry = [...graph.commitments.values()][0];
    const fact = graph.facts.get(entry.factId);
    const prompts = new Map();
    env.setExtensionPrompt = (tag,text) => prompts.set(tag,text);
    await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
    const original = prompts.get('epistemic_graph_rag');
    const builder = prompts.get('epistemic_graph_rag_build');
    const player = {role:'user', __taFloor:chat.length - 1,content:request};
    const data = {type:'normal', messages:[
        {role:'system',content:original},
        ...(history === 'none' ? [] : [{role:'assistant', __taFloor:2,
            content:history === 'summary' ? record : full, __taHistoryCompacted:history === 'summary'}]),
        {role:'user',content:builder},
        player
    ]};
    const apply = () => handlers.get('chat_completion_settings_ready')(data);
    await apply();
    return {...h, data, apply, entry, fact, player};
}

for (const history of ['recent','summary','none']) test('同一约定与建图前情、旧事实和重点只传一份全文 · '+history, async () => {
    const {data,apply,entry,fact,player,wandActions} = await runTurn(history);
    const {messages} = data;
    assert.equal(count(messages),1);
    assert.equal(messages.at(-1),player);
    const focus = messages.at(-2).content;
    assert.ok(focus.startsWith('【本轮约定与伏笔】'));
    assert.ok(focus.includes('id='+entry.id));
    assert.ok(focus.includes('of="沈星"'));
    const builder = messages.find(m=>m.content.includes('建图前情')).content;
    assert.ok(builder.includes('["未结约定","'+entry.id+'"'));
    assert.ok(builder.includes('["旧事实","'+fact.shortId+'"'));
    assert.match(builder,/明晚","茶楼/);
    assert.ok(!builder.includes(oath));
    if (history === 'none') assert.ok(focus.includes(oath));
    else {
        assert.match(focus,history === 'recent' ? /见第2楼正文/ : /见第2楼摘要/);
        const historic = messages.find(m=>m.role === 'assistant');
        assert.equal(historic.content,history === 'recent' ? full : record);
    }
    const first = JSON.stringify(messages);
    await apply();
    assert.equal(JSON.stringify(data.messages),first);
    const receipt = wandActions.getLogs().entries.find(e=>e.kind==='recall');
    assert.equal(receipt.deliveryStatus,'sent');
    assert.ok(receipt.finalMemory.includes(focus));
});

test('跨楼同文、局部改期和不同角色的约定不能借用别人的版本', async () => {
    const graph = new Graph();
    for (const [floor,id] of [[2,'basis'],[4,'repeat']]) {
        await graph.ingestEvent({event:{id:'evt'+floor,messageId:floor,participants:[actor,other]},
            facts:[{id,content:oath}], epistemicGrants:[actor,other].map(npcId=>({npcId,factId:id,sourceType:'WITNESS'}))
        },{skipEmbedding:true});
    }
    graph.addCommitment({id:'tea',content:oath,createdAtMsg:2,factId:'basis',knowers:[actor,other]});
    const hint = (activeNpc,isSceneMode=false)=> turnContinuityHint(graph,{
        floor:6, prose:query, activeNpc, isSceneMode,contextNpcs:[actor,other]});
    const old = hint(other);
    assert.match(old,/\["旧事实","f1","同约定tea"\]/);
    assert.ok(old.includes('["旧事实","f2","'+oath));
    graph.resolveCommitment('tea',{floor:5,knowers:[actor],status:'partial',patch:{content:'沈星改约后天在码头交还铜钥匙。'}});
    assert.equal(hint(other),old);
    assert.match(hint(actor),/码头/);
    assert.doesNotMatch(hint(actor),/同约定tea/);
    assert.doesNotMatch(hint(actor,true),/未结约定|码头|同约定tea/);
});

test('没有触发本轮提醒时，已有约定事实可引用本楼仍保留的同文旧摘要', async () => {
    const {data, fact, wandActions} = await runTurn('summary','看见哪条船了？');
    const local = data.messages.find(m=>m.role==='system' && m.content.includes('[HARO CHARACTER KNOWLEDGE]'));
    assert.equal(count(data.messages),1);
    assert.match(local.content,/见第2楼摘要/);
    assert.equal(data.messages.some(m=>m.content.startsWith('【本轮约定与伏笔】')),false);
    const receipt = wandActions.getLogs().entries.find(e=>e.kind==='recall');
    assert.equal(receipt.items.find(row=>row.factId===fact.id).status,'referenced');
});

test('群像合并同一版本后才引用共同见闻，保留完整署名和两份提醒回执所需文本', async () => {
    const graph = new Graph();
    const chat = [story(full), user(query)];
    const owners = [actor, other];
    await graph.ingestEvent({event:{id:'evt',messageId:0,participants:owners,floorStamp:floorStamp(chat[0])},
        facts:[{id:'basis',content:oath}], epistemicGrants:owners.map(npcId=>({npcId,factId:'basis',sourceType:'WITNESS'}))
    },{skipEmbedding:true});
    graph.addCommitment({id:'tea',content:oath,createdAtMsg:0,factId:'basis',knowers:owners,triggerItems:['铜钥匙']});
    const focusLines=[];
    const ownMemory = await graph.buildSceneEpistemicPrompt(owners,1,query,{outFocusLines:focusLines});
    const messages = [{role:'system',content:ownMemory},{role:'assistant',content:full,__taFloor:0},
        {role:'user',content:query,__taFloor:1}];
    const result = focusFollowups(messages,{chat,focusLines,ownMemory,maxPromptChars:3200});
    assert.equal(count(messages),1);
    assert.match(result.focus,/<private_memory of="沈星、陆离">/);
    assert.match(result.focus,/待兑现约定.*见第0楼正文/);
    for (const row of focusLines.filter(row=>row.kind==='promise')) assert.ok(result.focus.includes(result.remapped.get(row.line)));
});

test('过期分支、错楼、用户粘贴与否定句都不能当正文依据', async () => {
    const graph = new Graph();
    const chat = [story(full),user(query)];
    await graph.ingestEvent({event:{id:'evt',messageId:0,participants:[actor],floorStamp:floorStamp(chat[0])},
        facts:[{id:'basis',content:oath}], epistemicGrants:[{npcId:actor,factId:'basis',sourceType:'ACTOR'}]
    },{skipEmbedding:true});
    graph.addCommitment({id:'tea',content:oath,createdAtMsg:0,factId:'basis',knowers:[actor]});
    const focusLines=[];
    const ownMemory = graph.buildEpistemicPrompt({npcId:actor,outFocusLines:focusLines,
        queryContext:{currentMsgId:1,queryText:query},...await graph.retrieveContextForNpc({npcId:actor,currentMsgId:1,queryText:query})});
    const player = {role:'user',content:query,__taFloor:1};
    for (const [source,history] of [[chat,{role:'user',content:full,__taFloor:0}],
        [chat,{role:'assistant',content:full,__taFloor:3}],
        [chat,{role:'assistant',content:full.replace(oath,'并没有发生过'+oath),__taFloor:0}],
        [[story('这是另一条回复。'),chat[1]],{role:'assistant',content:full,__taFloor:0}]]) {
        const rows = [{role:'system',content:ownMemory},history,player];
        const {focus} = focusFollowups(rows,{ownMemory,focusLines,maxPromptChars:3200,chat:source});
        assert.ok(focus.includes(oath));
        assert.doesNotMatch(focus,/见第0楼/);
    }
});

test('归档后约定冷却和线索休眠时，建图仅指向同一角色的同号记忆，不重发前情正文', async () => {
    const clue = '沈星发现窗下有陌生鞋印。';
    const graph = new Graph();
    const chat = [story(full), story('<ta_zh>'+clue+'</ta_zh>'), story('茶杯已放下。'),user('之前的铜钥匙和鞋印。')];
    for (const [floor, id, content] of [[0,'basis',oath],[1,'print',clue]]) {
        await graph.ingestEvent({event:{id:'evt'+floor,messageId:floor,participants:[actor],floorStamp:floorStamp(chat[floor])},
            facts:[{id,content,entities:[actor]}],epistemicGrants:[{npcId:actor,factId:id,sourceType:'ACTOR'}]
        },{skipEmbedding:true});
    }
    graph.addCommitment({id:'tea',content:oath,createdAtMsg:0,factId:'basis',knowers:[actor],triggerItems:['铜钥匙']});
    graph.recordCommitmentReminders(2,[{id:'tea',npcId:actor,signal:'item'}]);
    const focusLines=[];
    const ctx={npcId:actor,currentMsgId:3,queryText:chat[3].mes};
    const ownMemory = graph.buildEpistemicPrompt({npcId:actor,outFocusLines:focusLines,queryContext:ctx,
        ...await graph.retrieveContextForNpc(ctx)});
    assert.ok(ownMemory.includes(oath) && ownMemory.includes(clue));
    assert.ok(focusLines.every(row=>row.kind==='fact'));
    const player = {role:'user', __taFloor:3, content:ctx.queryText};
    function assemble(history) {
        const rows = [], promiseFacts = new Set();
        const text = turnContinuityHint(graph,{floor:4,prose:ctx.queryText,activeNpc:actor,outRows:rows,promiseFacts});
        const messages = [{role:'system',content:ownMemory},...history,{role:'user',content:text},player];
        focusFollowups(messages,{chat, focusLines, ownMemory, maxPromptChars:3200, buildHint:{text,rows,promiseFacts}});
        assert.equal(count(messages),1);
        assert.equal(messages.map(row=>row.content).join('\n').split(clue).length,2);
        assert.ok(!messages.some(m=>m.content.startsWith('【本轮约定与伏笔】')));
        return messages;
    }
    const recent = assemble([{role:'assistant',content:chat[1].mes,__taFloor:1}]);
    assert.match(recent.at(-2).content,/旧事实","f2","见第1楼正文/);
    const projected = assemble([{role:'assistant',content:'当时所见所做：'+clue,__taFloor:1}]);
    assert.match(projected[0].content,/id=f2\] 见第1楼摘要/);
    // The approved fact may later become a clue. Its same numbered fact can
    // still be selected as ordinary evidence while the clue label is asleep.
    graph.facts.get('print').narrative = {key:'足印',status:'open',importance:3};
    const archive = assemble([]);
    const hint = archive.at(-2).content;
    assert.match(hint,/未结约定","tea","见角色记忆f1/);
    assert.match(hint,/未结线索","f2","见同号记忆/);
    assert.equal(archive[0].content,ownMemory);
    assert.equal(graph.commitments.get('tea').reminders.length,1);
});
