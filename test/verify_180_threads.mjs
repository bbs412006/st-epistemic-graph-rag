import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { listNpcThreads } from '../persona_link.js';
import { auditMemory } from '../memory_audit.js';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { floorStamp, inspectTransamArchive } from '../backfill.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';

const a = '沈星', b = '陆离', key = '作者标识勿注入';
const clue = '窗下有不明靴印。', progress = '鞋底纹路朝东。', partial = '已确认鞋码，尚不知来人。', answer = '靴印来自送信人。';
const texts = { open: clue, progress, partial, resolved: answer };
const row = mes => ({name: '旁白', mes});
async function event(g, floor, id, status, people = [a,b], extra = {}) {
    const content = texts[status] ?? extra.content;
    const refused = await g.ingestEvent({
        event: { id: 'e-' + id, messageId: floor, participants: people, floorStamp: floorStamp(row(content)) },
        facts: [{
            id, content, entities: ['靴印'],
            ...(status && { narrative: {key, status, importance: 3} }), ...extra
        }],
        epistemicGrants: people.map(npcId => ({npcId, factId:id, sourceType:'WITNESS'}))
    }, {skipEmbedding:true});
    assert.deepEqual(refused, []);
}
const recall = (g, npcId, currentMsgId, queryText = '靴印在哪里？') =>
    g.retrieveContextForNpc({npcId, currentMsgId, queryText});
const promoted = async (...args) => (await recall(...args)).activeFacts.filter(f =>
    f.scoreBreakdown.threadBoost > 0).map(f => f.factId);
const archive = graph => inspectTransamArchive({chat:[]}, '三红', {entries:{}}, graph).openThreads;
const snapshot = (graph, chat, toIndex = chat.length - 1) => analysisSnapshot({
    graph, context: {chat, chatId: 'demo'}, activeChat: 'demo', enabled:true, access:'public'
}, { chatId:'demo', toIndex, writing:true }).writer.rows;

test('顺序回填和逆序回填都按事件楼层判断，每条线索只加权一次', async () => {
    const g = new Graph();
    for (const [i, state] of [[3,'partial'], [1,'open'], [2,'progress']]) await event(g,i,state,state);
    assert.equal(listNpcThreads(g,a,0).length,0);
    for (const [i, state] of [[1,'open'],[2,'progress'],[3,'partial']]) {
        assert.deepEqual(listNpcThreads(g,a,i).map(t => t.status),[state]);
        assert.deepEqual(await promoted(g,a,i),[state]);
    }
    assert.deepEqual(auditMemory(g).openThreads.map(t => t.status), ['partial']);
    assert.deepEqual(archive(g).map(t => t.status), ['partial']);
    const res = await recall(g,a,4);
    const single = g.buildEpistemicPrompt({npcId:a,...res});
    const group = await g.buildSceneEpistemicPrompt([a,b],4,'线索查到哪一步？');
    for (const prompt of [single,group]) {
        assert.equal(prompt.split(partial).length-1, 1);
        assert.equal(prompt.split('线索部分查明').length-1, 1);
        assert.doesNotMatch(prompt,/作者标识勿注入|线索待查|线索有进展/);
    }
    await event(g,4,'answer','resolved',[a]);
    assert.equal(auditMemory(g).totals.openThreads,0);
    assert.deepEqual(archive(g),[]);
    assert.deepEqual(await promoted(g,a,5),[]);
    assert.deepEqual(await promoted(g,b,5),['partial']);
    assert.deepEqual(listNpcThreads(g,b).map(t=>t.status), ['partial']);
    assert.ok(g.grantKnowledge({npcId:b,factId:'answer',sourceType:'WITNESS',learnedAtMsg:8}));
    assert.deepEqual(await promoted(g,b,7),['partial']);
    assert.deepEqual(await promoted(g,b,8),[]);
    assert.equal(listNpcThreads(g,b,8)[0].learnedAtMsg,8);
    assert.ok(g.forgetKnowledge(b,'answer',10));
    assert.deepEqual(await promoted(g,b,10),['partial']);
    assert.deepEqual(await promoted(g,b,9),[]);
});

test('失真、误信和撤权不泄露作者答案，也不替相信另一版本的人结束追查', async () => {
    const g = new Graph();
    await event(g,0,'start','open');
    await event(g,1,'answer','resolved',[a],{isSecret:true});
    assert.ok(g.grantKnowledge({npcId:b,factId:'answer',sourceType:'HEARSAY',sourceNpc:a,
        learnedAtMsg:4,distortedContent:'也许有只猫经过。'}));
    assert.deepEqual(listNpcThreads(g,b).map(t=>t.content), [clue]);
    const account = await recall(g,b,4);
    assert.doesNotMatch(JSON.stringify(account), /送信人|作者标识/);
    assert.deepEqual(await promoted(g,b,4),['start']);
    assert.ok(g.revokeKnowledge(a,'answer'));
    assert.deepEqual(listNpcThreads(g,a).map(t=>t.content),[clue]);
    assert.deepEqual((await recall(g,b,5)).activeFacts.map(f=>f.factId),['start']);
    assert.equal(auditMemory(g).totals.openThreads,0);
});

test('RUBY 只跟随可核验的共同证据，已揭晓的旧事不再是未解伏笔', async () => {
    const g = new Graph(), chat = [clue, progress, answer].map(row);
    await event(g,0,'start','open');
    await event(g,1,'update','progress');
    await event(g,2,'solved','resolved');
    const threads = floor => snapshot(g,chat,floor).filter(r=>r.kind==='thread').map(r=>r.text);
    assert.deepEqual(threads(0),[clue]);
    assert.deepEqual(threads(1),[progress]);
    assert.deepEqual(threads(2),[]);
    assert.ok(snapshot(g,chat).some(r=>r.kind==='fact' && r.text===clue));
    chat[2].mes='更换了正文';
    assert.deepEqual(threads(2),[progress]);
    chat[2].mes=answer;
    g.revokeKnowledge(b,'solved');
    assert.deepEqual(threads(2),[progress]);
    assert.doesNotMatch(JSON.stringify(snapshot(g,chat)), /送信人|作者标识/);
    g.events.get('e-solved').backfill={sourceDeleted:true};
    assert.deepEqual(await promoted(g,a,3),['update']);
    assert.equal(auditMemory(g).openThreads[0].status,'progress');
    assert.equal(archive(g)[0].status,'progress');
});

test('主角特殊认知按本人所知更新，解决后保留历史、撤回揭晓后重现', async () => {
    const g = new Graph();
    const p = g.bindPersona({name1:'林舟',user_avatar:'main.png',chat:[]});
    for (const [i,status] of ['open','progress','resolved'].entries()) await event(g,i,status,status);
    const activeThreads = () => listNpcThreads(g,p.id).filter(t=>t.status!=='resolved').map(t=>t.factId);
    assert.deepEqual(activeThreads(),[]);
    for (const [i,status] of ['open','progress','resolved'].entries()) {
        assert.ok(g.grantPersonaKnowledge(p.id,status,{sourceType:'WITNESS',learnedAtMsg:i}));
        assert.deepEqual(activeThreads(),status==='resolved'?[]:[status]);
    }
    assert.equal(listNpcThreads(g,p.id,1)[0].status,'progress');
    assert.equal(g.knowledgeEdges.get(p.id).size,3);
    g.rollbackFloor(2);
    assert.deepEqual(activeThreads(),['progress']);
});

test('不相关的旧线索休眠，直接提及旧物或同一人看到新证据时唤醒当前进展', async () => {
    const g = new Graph();
    await event(g,1,'start','open');
    await event(g,3,'detail','partial');
    const quiet = '今天喝茶。';
    assert.ok(listNpcThreads(g,a,100)[0].dormant);
    assert.deepEqual(await promoted(g,a,100,quiet),[]);
    assert.deepEqual(await promoted(g,a,100,'鞋底的靴印有什么线索？'),['detail']);
    assert.deepEqual(await promoted(g,a,100,'靴印？\n' + quiet),[]);
    assert.deepEqual(await promoted(g,a,100,key),[]);
    await event(g,101,'fresh',null,[a],{content:'石阶上又出现一排靴印。'});
    assert.deepEqual(await promoted(g,a,100,quiet),[]);
    assert.deepEqual(await promoted(g,a,102,quiet),['detail']);
    assert.deepEqual(await promoted(g,b,102,quiet),[]);
    assert.deepEqual(await promoted(g,a,110,quiet),[]);
    await event(g,112,'new','progress');
    assert.deepEqual(await promoted(g,a,113,quiet),['new']);
    g.recordRecallUsage(114,a,['new']);
    assert.deepEqual(await promoted(g,a,115,quiet),[]);
    assert.deepEqual(await promoted(g,b,115,quiet),['new']);
    assert.deepEqual(await promoted(g,a,115,'靴印呢？'),['new']);
});

test('切换候选、重载和删楼均从当前分支恢复线索，不留跨分支状态', async () => {
    const g = new Graph();
    await event(g,0,'start','open');
    await event(g,2,'solve','resolved');
    g.switchSwipeBranch(2,0,1);
    assert.deepEqual(await promoted(g,a,3),['start']);
    await event(g,2,'different','partial');
    const copy = new Graph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    assert.deepEqual(await promoted(copy,a,3),['different']);
    assert.ok(copy.switchSwipeBranch(2,1,0));
    assert.deepEqual(await promoted(copy,a,3),[]);
    assert.equal(listNpcThreads(copy,b)[0].status,'resolved');
    copy.shiftFloorsAfterDelete(2);
    assert.deepEqual(await promoted(copy,a,3),['start']);
});

const ref = (key, status) => ({narrative:{key,status,importance:3}});
test('既有短编号可逐楼延续同一伏笔，保留原始纯文字键并在旧楼重新投影', async () => {
    const g = new Graph();
    const p = g.bindPersona({name1:'林舟',user_avatar:'main.png',chat:[]});
    const chat = [clue,progress,answer].map(row);
    await event(g,0,'start','open');
    const first = g.facts.get('start').shortId;
    await event(g,1,'update','progress',[a,b],ref(first,'progress'));
    const second = g.facts.get('update').shortId;
    await event(g,2,'end','resolved',[a,b],ref(second,'resolved'));
    for (const [i,fid] of ['start','update','end'].entries()) {
        assert.ok(g.grantPersonaKnowledge(p.id,fid,{sourceType:'WITNESS',learnedAtMsg:i}));
    }
    for (const id of [a,b,p.id]) {
        assert.deepEqual(listNpcThreads(g,id,1).map(t=>[t.key,t.status]),[[key,'progress']]);
        assert.deepEqual(listNpcThreads(g,id,2).map(t=>[t.key,t.status]),[[key,'resolved']]);
    }
    assert.equal(g.facts.get('update').narrative.key,first);
    assert.equal(g.facts.get('end').narrative.key,second);
    assert.deepEqual(await promoted(g,a,1),['update']);
    assert.deepEqual(await promoted(g,b,2),[]);
    assert.equal(snapshot(g,chat,1).find(r=>r.kind==='thread').text,progress);
    assert.deepEqual(snapshot(g,chat,2).filter(r=>r.kind==='thread'),[]);
    assert.deepEqual(auditMemory(g).openThreads,[]);
    assert.deepEqual(archive(g),[]);
    g.switchSwipeBranch(1,0,1);
    assert.deepEqual(listNpcThreads(g,a).map(t=>t.factId),['start']);
    g.switchSwipeBranch(1,1,0);
    assert.deepEqual(listNpcThreads(g,a).map(t=>t.factId),['end']);
    g.events.get('e-update').backfill={sourceDeleted:true};
    assert.deepEqual(listNpcThreads(g,a).map(t=>t.factId),['start']);
    assert.deepEqual(auditMemory(g).openThreads.map(t=>t.factId),['start']);
    assert.deepEqual(archive(g).map(t=>t.factId),['start']);
});

test('猜到私有线索短编号、以后才听说或撤权都不能让旁人替它收尾', async () => {
    const g = new Graph();
    await event(g,0,'secret','open',[a],{isSecret:true});
    const first = g.facts.get('secret').shortId;
    await event(g,2,'answer','resolved',[b],ref(first,'resolved'));
    assert.deepEqual(listNpcThreads(g,b),[]);
    assert.deepEqual(listNpcThreads(g,a).map(t=>t.status),['open']);
    assert.deepEqual(auditMemory(g).openThreads.map(t=>t.factId),['secret']);
    assert.ok(g.grantKnowledge({npcId:b,factId:'secret',sourceType:'HEARSAY',sourceNpc:a,
        learnedAtMsg:1,distortedContent:'只有一团泥。'}));
    assert.deepEqual(listNpcThreads(g,b),[]);
    assert.ok(g.grantManualKnowledge(b,'secret',{sourceType:'WITNESS',learnedAtMsg:4,
        sourceNpc:null,distortedContent:null}));
    assert.deepEqual(listNpcThreads(g,b,5).map(t=>t.factId),['secret']);
    assert.ok(g.revokeKnowledge(b,'secret'));
    assert.deepEqual(listNpcThreads(g,b,5),[]);
    assert.doesNotMatch(JSON.stringify(await recall(g,b,5)),/作者标识|窗下有不明靴印/);
});

test('重号、同楼、未来的短引用都不会误结清已有线索', async () => {
    const g = new Graph();
    await event(g,1,'start','open',[a],{shortId:'f21'});
    await event(g,2,'another','open',[a],{...ref('另一个线索','open'),shortId:'f21'});
    await event(g,3,'ambiguous','resolved',[a],ref('f21','resolved'));
    await event(g,5,'late','open',[a],{...ref('较晚线索','open'),shortId:'f55'});
    await event(g,4,'premature','resolved',[a],ref('f55','resolved'));
    await event(g,5,'same','resolved',[a],ref('f55','resolved'));
    const projected = listNpcThreads(g,a);
    assert.deepEqual(projected.map(t=>t.factId),['late','another','start']);
    assert.ok(projected.every(t=>t.status==='open'));
});

test('增量导入按导入文件重映射短编号，倒序、反复导入都不误结本地线索', async () => {
    const source = new Graph(), local = new Graph();
    await event(local,0,'first','open',[a],ref('本地线索','open'));
    await event(source,1,'first','open',[a]);
    await event(source,2,'middle','partial',[a],ref('f1','partial'));
    await event(source,3,'last','resolved',[a],ref('f2','resolved'));
    const data = JSON.parse(exportGraphJson(source));
    data.events.reverse();
    const pristine = structuredClone(data);
    for (let i=0;i<2;i++) {
        assert.deepEqual((await importGraphJson(data,local)).warnings,[]);
        assert.deepEqual(data,pristine);
        assert.equal(local.facts.get('middle').narrative.key,local.facts.get('first~import1').shortId);
        assert.equal(local.facts.get('last').narrative.key,local.facts.get('middle').shortId);
        assert.deepEqual(listNpcThreads(local,a).map(t=>[t.key,t.status]),[[key,'resolved'],['本地线索','open']]);
        assert.deepEqual(await promoted(local,a,4),['first']);
    }
    const restored = new Graph();
    await importGraphJson(exportGraphJson(local),restored);
    assert.deepEqual(listNpcThreads(restored,a),listNpcThreads(local,a));
    const legacy = new Graph();
    await event(legacy,0,'first','open',[a],ref('本地线索','open'));
    data.events.reverse();
    delete data.factSeq;
    await importGraphJson(data,legacy);
    assert.equal(new Set([...legacy.facts.values()].map(f=>f.shortId)).size,4);
    assert.deepEqual(listNpcThreads(legacy,a).map(t=>[t.key,t.status]),[[key,'resolved'],['本地线索','open']]);
});

test('缺少前序或前序重号的备份保留正文，不会借用已有本地短编号', async () => {
    for (const duplicate of [false,true]) {
        const source = new Graph(), local = new Graph();
        await event(local,0,'local','open',[a]);
        if (duplicate) {
            await event(source,1,'first','open',[a],{shortId:'f1',...ref('旧线索一','open')});
            await event(source,2,'second','open',[a],{shortId:'f1',...ref('旧线索二','open')});
        }
        await event(source,3,'last','resolved',[a],{shortId:'f8',...ref('f1','resolved')});
        const {warnings} = await importGraphJson(exportGraphJson(source),local);
        assert.match(warnings.join(' '),/伏笔引用/);
        assert.equal(local.facts.get('last').content,answer);
        assert.equal(local.facts.get('last').narrative,undefined);
        assert.ok(listNpcThreads(local,a).every(t=>t.status==='open'));
    }
});

test('共同进展没有公开双方私下变更的约定地点',async()=>{
    const g = new Graph(), chat=[clue, progress, answer].map(row);
    await event(g,0,'start','open');
    await event(g,1,'update','progress');
    await event(g,2,'solved','resolved');
    g.addCommitment({id:'p',content:'在码头会合',triggerLocation:'码头',knowers:[a,b],createdAtMsg:0});
    assert.ok(snapshot(g,chat,0).some(r=>r.kind==='promise' && r.text==='在码头会合'));
    g.resolveCommitment('p',{floor:1,status:'open',knowers:[a],patch:{triggerLocation:'阁楼'}});
    g.resolveCommitment('p',{floor:2,status:'progress',knowers:[a,b]});
    assert.equal(g.listCommitments({npcId:b})[0].triggerLocation,'码头');
    assert.doesNotMatch(JSON.stringify(snapshot(g,chat,2)),/阁楼/);
});
