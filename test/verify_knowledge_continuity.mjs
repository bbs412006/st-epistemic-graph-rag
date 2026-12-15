import assert from 'node:assert/strict';
import { test as check } from 'node:test';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const scene = ['沈星', '陆离', '乔雨'];
const [shen, lu, qiao] = scene;
const add = (graph, floor, fact, participants, grants) => graph.ingestEvent({
    event: { id: 'event' + floor, messageId: floor, participants },
    facts: [fact],
    epistemicGrants: grants.map(([npcId, sourceType]) => ({ npcId, sourceType, factId: fact.id }))
}, { skipEmbedding: true });
const view = (g, npcId, currentMsgId, queryText = '') =>
    g.retrieveContextForNpc({ npcId, currentMsgId, queryText });
const privateBlock = (text, name) => text.split('<private_memory of="' + name + '">')[1]?.split('</private_memory>')[0] || '';

check('亲眼所见与后来听到的相反说法分别归属，旧楼不可提前知道传言', async () => {
    const g = new LongTermEpistemicGraph();
    await add(g, 2, {id: 'bell', content: '钟响三声。'}, [shen, lu], [[shen, 'ACTOR'], [lu, 'WITNESS']]);
    assert.ok(g.grantKnowledge({npcId: shen, factId: 'bell', sourceType: 'RUMOR_FALSE',
        sourceNpc: qiao, learnedAtMsg: 9, distortedContent: '钟楼整晚无声。'}));
    const early = await view(g, shen, 8);
    assert.ok(!early.activeFacts[0].conflictRumor);
    assert.doesNotMatch(g.buildEpistemicPrompt({ npcId: shen, ...early }), /整晚无声|乔雨/);
    const late = await g.buildSceneEpistemicPrompt([shen, lu], 10);
    const personal = privateBlock(late, shen);
    assert.match(personal, /亲身经历.*钟响三声/);
    assert.match(personal, /乔雨.*冲突传言.*整晚无声/);
    assert.equal(late.replace(personal, '').includes('整晚无声'), false);
    assert.doesNotMatch(await g.buildSceneEpistemicPrompt([lu], 10), /整晚无声/);
    g.switchSwipeBranch(9, 0, 1);
    assert.equal((await view(g, shen, 12)).activeFacts[0].conflictRumor, undefined);
    g.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    g.switchSwipeBranch(9, 1, 0);
    g.shiftFloorsAfterDelete(5);
    assert.equal((await view(g, shen, 8)).activeFacts[0].conflictRumor.learnedAtMsg, 8);
    g.truncateFromFloor(8);
    const kept = (await view(g, shen, 8)).activeFacts[0];
    assert.equal(kept.conflictRumor, undefined);
    assert.equal(kept.effectiveText, '钟响三声。');
});

check('离场后再次进场只记住离开时的状态，得到新消息后保留消息来源', async () => {
    const g = new LongTermEpistemicGraph();
    const key = (id, place) => ({ id, content: '铜钥匙在' + place + '。', state: {entity: '铜钥匙', field: '位置', value: place} });
    await add(g, 1, key('old', '茶柜'), [shen, lu], [[shen,'ACTOR'],[lu,'WITNESS']]);
    await add(g, 30, {...key('new', '阁楼'), isSecret: true}, [lu], [[lu,'ACTOR']]);
    g.messagePresence.set(60, new Set([shen,lu]));
    const returned = await g.buildSceneEpistemicPrompt([shen,lu], 60, '铜钥匙', {presentNpcs:[shen,lu]});
    assert.match(privateBlock(returned,shen), /茶柜/);
    assert.doesNotMatch(privateBlock(returned,shen), /阁楼/);
    assert.match(privateBlock(returned,lu), /阁楼/);
    assert.ok(g.propagateFact({fromNpcId:lu,toNpcId:shen,factId:'new',learnedAtMsg:62,partialOrDistortedText:'铜钥匙在楼上。'}));
    assert.ok(g.grantKnowledge({npcId:qiao,factId:'new',sourceNpc:shen,sourceType:'HEARSAY',learnedAtMsg:64}));
    const relayed = await view(g, qiao, 65, '铜钥匙');
    assert.equal(relayed.activeFacts[0].effectiveText, '铜钥匙在楼上。');
    const later = await view(g, shen, 65, '铜钥匙');
    assert.ok(later.activeFacts.some(i => i.factId === 'old'), '楼上不等于阁楼，保留先前亲历');
    assert.equal(later.historicalFacts.length, 0);
    const p = g.buildEpistemicPrompt({npcId:shen,...later});
    assert.match(p,/陆离.*转述.*楼上/);
    assert.doesNotMatch(p,/阁楼/);
    assert.equal(g.propagateFact({fromNpcId:shen,toNpcId:qiao,factId:'new',learnedAtMsg:60}),false);
    await add(g, 68, {id:'box',content:'沈星打开阁楼的匣子。'},[shen],[[shen,'ACTOR']]);
    assert.ok(g.grantKnowledge({npcId:shen,factId:'new',sourceType:'WITNESS',learnedAtMsg:68,noticedCue:'在阁楼亲手摸到铜钥匙'}));
    const confirmed = await view(g, shen, 70, '铜钥匙');
    assert.ok(confirmed.activeFacts.some(i => i.factId === 'new'));
    assert.deepEqual(confirmed.historicalFacts.map(i => i.factId), ['old']);
});

check('只有推测时保留上次亲见的状态，明确哪些是猜想', async () => {
    const g = new LongTermEpistemicGraph();
    await add(g, 1, { id:'old',content:'上次见到店门敞开。' }, [shen], [[shen,'ACTOR']]);
    await add(g, 2, { id:'cue',content:'店内灯熄灭。' }, [shen], [[shen,'WITNESS']]);
    await add(g, 3, { id:'guess',content:'店门可能锁了。',supersedesFactId:'old' }, [shen], []);
    assert.ok(g.grantKnowledge({npcId:shen,factId:'guess',sourceType:'INFERRED',basisFactIds:['cue'],learnedAtMsg:3}));
    const state = await view(g, shen, 4);
    assert.ok(state.activeFacts.some(f=>f.factId==='old'));
    assert.match(g.buildEpistemicPrompt({npcId:shen,...state}),/推测.*店门可能锁了/);
    assert.match(await g.buildSceneEpistemicPrompt([shen], 4),/推测.*店门可能锁了/);
});

check('紧预算跳过超长旧事、保留最近动作和触发约定，只记录真正发出的事实', async () => {
    const g = new LongTermEpistemicGraph();
    await add(g, 1, {id:'long',content:'早年的无关背景。'.repeat(100)}, [shen], [[shen,'ACTOR']]);
    await add(g, 39, {id:'ticket',content:'她刚拿到蓝车票。'}, [shen], [[shen,'ACTOR']]);
    await add(g, 40, {id:'gate',content:'她推开车站闸机。'}, [shen], [[shen,'ACTOR']]);
    g.updateNpcProfile(shen, {role:'访客',appearance:'长发'.repeat(90),status:'旅行中',privateTraits:'想家'.repeat(90)}, {source:'manual'});
    g.addCommitment({id:'meet',knowers:[shen],content:'去东站归还地图',triggerLocation:'东站',createdAtMsg:3});
    g.resolveCommitment('meet', {floor:45});
    const queryContext = {currentMsgId:41,queryText:'车票与闸机',currentLocation:'东站'};
    const recalled = await view(g,shen,41,queryContext.queryText);
    const out = [];
    const prompt = g.buildEpistemicPrompt({npcId:shen, ...recalled,queryContext,compactRules:true,maxPromptChars:400,outEmittedFacts:out});
    assert.ok(prompt.length<=400);
    assert.match(prompt,/归还地图/);
    assert.ok(prompt.indexOf('蓝车票')>=0 && prompt.indexOf('蓝车票')<prompt.indexOf('闸机'));
    assert.deepEqual(out.map(f=>f.factId),['ticket','gate']);
    const inScene = await g.buildSceneEpistemicPrompt([shen,lu],41,queryContext.queryText,{
        presentNpcs:[shen,lu],focusNpcs:[shen],currentLocation:'东站',compactRules:true,maxPromptChars:450
    });
    assert.ok(inScene.length<=450);
    assert.match(privateBlock(inScene,shen),/归还地图/);
    assert.match(privateBlock(inScene,shen),/蓝车票|闸机/);
    assert.doesNotMatch(privateBlock(inScene,lu),/归还地图/);
    assert.equal(g.getProactiveCommitmentsForNpc(shen,{...queryContext,currentMsgId:45}).length,0);
    assert.equal(g.commitments.get('meet').status,'fulfilled');
});

check('共同保守的秘密仍限亲历者，同行的听说者只有转述版本', async () => {
    const g = new LongTermEpistemicGraph();
    await add(g, 2, { id:'route', isSecret:true, content:'两人把近路标在白桦树背后。' }, [shen,lu],
        [[shen,'ACTOR'], [lu,'WITNESS']]);
    assert.ok(g.grantKnowledge({npcId:qiao,factId:'route',sourceNpc:lu,sourceType:'HEARSAY',
        learnedAtMsg:9, distortedContent:'附近另有一条路。'}));
    const pair = await g.buildSceneEpistemicPrompt([shen,lu], 5);
    assert.match(privateBlock(pair,'沈星、陆离'), /白桦树背后/);
    const now = await g.buildSceneEpistemicPrompt(scene, 10);
    assert.match(privateBlock(now,'沈星、陆离'), /白桦树背后/);
    assert.match(privateBlock(now,qiao), /转述.*陆离.*附近另有一条路/);
    assert.equal(now.split('白桦树背后').length, 2);
    assert.doesNotMatch(now.replace(privateBlock(now,'沈星、陆离'), ''), /白桦树背后/);
    assert.doesNotMatch(await g.buildSceneEpistemicPrompt([qiao],10), /白桦树背后/);
});
