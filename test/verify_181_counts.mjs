import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';

const a = '沈星', b = '陆离', outsider = '路人';
const letter = 'old_letter', duplicate = 'copy_letter', clue = 'separate_clue';
const receipt = (id, floor, ...holders) => ({id, floor, holders});
const count = (g, npc, fid = letter) => g.getRecallCounts(npc).get(fid) ?? 0;

async function seed() {
    const g = new Graph();
    g.registerNpc(outsider);
    await g.ingestEvent({
        event: { id:'teahouse', messageId:2, participants:[a,b] },
        facts: [letter, duplicate].map(id => ({ id, content:'窗台上有一封信。' })),
        epistemicGrants: [a,b].flatMap(npcId => [letter, duplicate].map(factId => ({
            npcId, factId, sourceType:'WITNESS'
        })))
    });
    await g.ingestEvent({
        event: { id:'dock', messageId:4, participants:[a] },
        facts: [{id:clue, content:'水面上有一条小船。', isSecret:true}],
        epistemicGrants:[{npcId:a, factId:clue, sourceType:'WITNESS'}]
    });
    return g;
}

function replay(g) {
    const next = new Graph();
    next.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return next;
}

test('按正式请求和知情人去重，续写独立，计数与正文提及、权重和角色视角隔离', async()=>{
    const g = await seed();
    g.recordRecallUsage(3,a,[letter]);
    assert.equal(count(g,a),0);
    const ask = { npcId:a, currentMsgId:8, queryText:'窗台上那封信呢？' };
    const before = await g.retrieveContextForNpc(ask);
    const version = g.graphVersion;
    const first = receipt('one',6,[a,[letter,letter]],[a,[clue]],[b,[letter,clue]],[outsider,[letter]]);
    assert.equal(g.recordVerifiedRecalls([first, first]),3);
    assert.equal(g.graphVersion,version+1);
    assert.equal(g.recordVerifiedRecalls([structuredClone(first)]),0);
    assert.equal(g.graphVersion,version+1);
    assert.equal(g.recordVerifiedRecalls([receipt('continue',6,[a,[letter]])]),1);
    assert.equal(count(g,a),2);
    assert.equal(count(g,b),1);
    assert.equal(count(g,b,clue),0);
    assert.equal(count(g,outsider),0);
    assert.equal(g.recallLog.size,1);
    assert.deepEqual(await g.retrieveContextForNpc(ask),before);
    first.holders[0][1].length = 0;
    g.getRecallCounts(a).clear();
    const snapshot = g.serialize();
    snapshot.verifiedRecalls[0].holders[0][1].length = 0;
    assert.equal(count(g,a),2);
    assert.equal(count(replay(g),a),2);
    delete snapshot.verifiedRecalls;
    g.deserialize(snapshot);
    assert.equal(count(g,a),0);
    assert.ok(g.recallLog.get(3).get(a).has(letter));
});

test('拒绝无效日志、未知事实、未获悉或忘却后的生成，保留当时确有的召回', async()=>{
    const g = await seed();
    assert.ok(g.forgetKnowledge(a,letter,6));
    const p = g.bindPersona({name1:a,user_avatar:'same-persona.png'});
    assert.equal(g.recordVerifiedRecalls([
        null, {}, receipt('bad',-1,[a,[letter]]),receipt('future',1,[a,[letter]]),
        receipt('fraction',3.5,[a,[letter]]),receipt('',3,[a,[letter]]),
        receipt('malformed',5,[],[null,[letter]],[a,letter],null),
        receipt('private',5,[p.id,[letter]],[outsider,[clue]],['旁白',[letter]]),
        receipt('forgot',7,[a,[letter]]),receipt('invalid',7,[a,['missing']])
    ]),0);
    assert.equal(g.verifiedRecalls.size,0);
    assert.equal(g.recordVerifiedRecalls([receipt('proper',5,[a,[letter]])]),1);
    assert.equal(count(g,p.id),0);
    assert.equal(count(g,a),1);
    assert.equal(count(replay(g),a),1);
    assert.ok(!g.npcs.has('旁白'));
});

test('同楼重建保留先前续写的次数，替换、重试和重复通知不重复累计', async()=>{
    const g = await seed();
    g.recordVerifiedRecalls([receipt('outer',5,[a,[letter]]),receipt('draft',6,[a,[letter]])]);
    g.rollbackFloor(6,{keepVerifiedRecalls:true});
    assert.equal(count(g,a),2);
    g.recordVerifiedRecalls([receipt('final',6,[a,[letter,clue]])]);
    assert.equal(count(g,a),3);
    const v = g.graphVersion;
    assert.ok(g.discardVerifiedRecallsAt(6,'final'));
    assert.equal(g.graphVersion,v+1);
    assert.equal(g.discardVerifiedRecallsAt(6,'final'),false);
    assert.equal(g.graphVersion,v+1);
    assert.equal(count(g,a),2);
    assert.equal(count(g,a,clue),1);
    g.rollbackFloor(6);
    assert.equal(count(g,a),1);
    assert.equal(count(g,a,clue),0);
});

test('候选回复切走、重载、删楼平移和截断只保留当前分支计数', async()=>{
    let g=await seed();
    g.recordVerifiedRecalls([receipt('before',3,[b,[letter]]),receipt('s0',6,[a,[letter,clue]])]);
    assert.equal(g.switchSwipeBranch(6,0,1,null,'stamp0'),false);
    assert.equal(count(g,a),0);
    assert.equal(count(g,b),1);
    g.recordVerifiedRecalls([receipt('s1',6,[b,[letter]])]);
    g= replay(g);
    g.shiftFloorsAfterDelete(1);
    assert.equal(g.verifiedRecalls.get('s1').floor,5);
    assert.equal(g.verifiedRecalls.get('before').floor,2);
    assert.equal(count(g,b),2);
    assert.ok(g.switchSwipeBranch(5,1,0,snap=>snap.recallStamp==='stamp0','stamp1'));
    assert.equal(g.verifiedRecalls.get('s0').floor,5);
    assert.equal(count(g,a),1);
    assert.equal(count(g,b),1);
    assert.equal(count(g,a,clue),1);
    assert.equal(g.switchSwipeBranch(5,0,1,snap=>snap.recallStamp==='changed'),false);
    assert.equal(count(g,b),1);
    g.truncateFromFloor(5);
    assert.equal(g.swipeBranches.size,0);
    assert.equal(g.verifiedRecalls.size,1);
    g.shiftFloorsAfterDelete(2);
    assert.equal(g.verifiedRecalls.size,0);
});

test('续写引用同楼的先前片段，换候选后只恢复匹配的版本',async()=>{
    const g=await seed();
    g.recordVerifiedRecalls([receipt('continuation',4,[a,[clue,letter]])]);
    g.switchSwipeBranch(4,0,1);
    await g.ingestEvent({event:{id:'different',messageId:4,participants:[b]},
        facts:[{id:clue,content:'另一段场景。'}],
        epistemicGrants:[{npcId:b,factId:clue,sourceType:'ACTOR'}]});
    g.recordVerifiedRecalls([receipt('alternative',4,[b,[clue]])]);
    assert.equal(count(g,a,clue),0);
    assert.equal(count(g,b,clue),1);
    assert.ok(g.switchSwipeBranch(4,1,0));
    assert.equal(count(g,a,clue),1);
    assert.equal(count(g,b,clue),0);
    assert.equal(count(g,a),1);
    g.shiftFloorsAfterDelete(4);
    assert.equal(g.verifiedRecalls.size,0);
});

test('撤销知情与移除来源事实清理活跃和候选分支，重新授权不复活旧次数',async()=>{
    const g=await seed();
    const rows=id=>[receipt(id,8,[a,[letter,clue]],[b,[letter]])];
    g.recordVerifiedRecalls(rows('s0'));
    g.switchSwipeBranch(8,0,1);
    g.recordVerifiedRecalls(rows('s1'));
    assert.ok(g.revokeKnowledge(a,letter));
    assert.ok(g.removeFact(clue));
    assert.ok(g.grantManualKnowledge(a,letter,{learnedAtMsg:3,sourceType:'WITNESS'}));
    assert.equal(count(g,a),0);
    assert.equal(count(g,b),1);
    assert.ok(g.switchSwipeBranch(8,1,0));
    assert.equal(count(g,a),0);
    assert.equal(count(g,b),1);
    assert.equal(g.verifiedRecalls.get('s0').holders.length,1);
    g.shiftFloorsAfterDelete(2);
    assert.equal(g.verifiedRecalls.size,0);
    g.switchSwipeBranch(7,0,1);
    assert.equal(g.verifiedRecalls.size,0);
});

test('合并角色和重复事实按每次生成重算，删除后重新建同名角色不继承次数',async()=>{
    const g = await seed();
    const rows = prefix => [receipt(prefix+'1',6,[a,[letter,duplicate]],[b,[duplicate]]),
        receipt(prefix+'2',6,[a,[duplicate]]),receipt(prefix+'3',6,[b,[letter]])];
    g.recordVerifiedRecalls(rows('s0'));
    g.switchSwipeBranch(6,0,1);
    g.recordVerifiedRecalls(rows('s1'));
    assert.ok(g.mergeNpcs(a,b,{keepSourceAsAlias:false}));
    assert.equal(count(g,a),0);
    assert.equal(count(g,b),2);
    assert.equal(count(g,b,duplicate),2);
    assert.ok(g.resolveAuditDuplicate(letter,duplicate));
    assert.equal(count(g,b),3);
    assert.equal(count(g,b,duplicate),0);
    assert.ok(g.switchSwipeBranch(6,1,0));
    assert.equal(count(g,b),3);
    assert.equal(count(g,b,duplicate),0);
    assert.ok(g.removeNpc(b));
    assert.equal(g.verifiedRecalls.size,0);
    g.registerNpc(b);
    g.switchSwipeBranch(6,0,1);
    assert.equal(count(g,b),0);
});
