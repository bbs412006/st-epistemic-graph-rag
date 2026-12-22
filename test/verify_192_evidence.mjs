import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { applyFollowupEvidence, factPassage } from '../followup_evidence.js';
import { listNpcThreads } from '../narrative_threads.js';
import { floorStamp, extractAssistantStoryText } from '../backfill.js';

const a='沈星', b='陆离', c='陈岚';
const agreed='沈星答应明晚在茶楼归还钥匙。', clue='窗下有陌生鞋印。';
const delivered='沈星把钥匙交还给陆离。', solved='鞋印属于码头的邮差。';
const candidate=(floor, quote, action, extra={})=>({
    floor,quote,action,kind:['open','resolved'].includes(action) ? 'thread' : 'promise',...extra
});

function harness() {
    const graph = new Graph(), chat=[];
    for (const name of [a,b,c]) graph.registerNpc(name);
    const add = async (content, people=[a,b], options={}) => {
        const floor=chat.length, id='proof'+floor;
        const mes=options.prose ?? content;
        chat.push({name:'旁白',mes});
        const event={id:'turn'+floor,messageId:floor,participants:people,
            timestamp:'10月14日 16:00',floorStamp:floorStamp(chat[floor])};
        const facts=[{id,content,...options.fact}];
        if (options.duplicate) facts.push({id:id+'copy',content});
        const epistemicGrants=people.map(npcId=>({npcId, factId:id, sourceType:'WITNESS'}));
        assert.deepEqual(await graph.ingestEvent({event,facts,epistemicGrants},{skipEmbedding:true}),[]);
        return id;
    };
    const apply=(items, opts={})=>applyFollowupEvidence({
        graph, items, proseAt:i=>extractAssistantStoryText(chat[i]?.mes,null,i).text,
        validFact:f=>graph.events.get(f.eventId).floorStamp===floorStamp(chat[f.messageId]),
        ...opts
    });
    return {graph,chat,add,apply};
}

test('开场白漏记的约定沿用现有证据，仅记录实际知情人，拒绝候选中编造的条款', async()=>{
    const {graph,add,apply}=harness();
    const p=graph.bindPersona({name1:'林舟',user_avatar:'main.png',chat:[]});
    const fid=await add(agreed,[a]);
    assert.ok(graph.grantPersonaKnowledge(p.id,fid,{sourceType:'WITNESS',learnedAtMsg:0}));
    assert.ok(graph.grantKnowledge({npcId:b,factId:fid,sourceType:'HEARSAY',sourceNpc:a,learnedAtMsg:0,distortedContent:'要去学校。'}));
    const request=candidate(0,agreed,'add',{factId:fid,knowers:[b,c],withNpcs:[c],id:'fake',
        triggerItems:['钥匙','密信'],triggerLocation:'学校',triggerTime:'下周一',condition:'七天后',content:'机密'});
    assert.equal(apply([request],{autoCommitments:false}).applied,0);
    const n=graph.graphVersion;
    assert.deepEqual(apply([request,request]),{applied:1,promises:1,threads:0,skipped:1});
    const row=graph.listCommitments()[0];
    assert.equal(row.factId,fid);
    assert.notEqual(row.id,'fake');
    assert.equal(row.content,agreed);
    assert.equal(row.triggerTime,'明晚');
    assert.equal(row.triggerLocation,'茶楼');
    assert.equal(row.condition,'');
    assert.deepEqual(row.triggerItems,['钥匙']);
    assert.deepEqual(row.withNpcs,[]);
    assert.deepEqual([...row.knowers].sort(),[a,p.id].sort());
    assert.equal(graph.listCommitments({npcId:p.id}).length,1);
    assert.equal(graph.listCommitments({npcId:b}).length,0);
    assert.equal(graph.knowledgeAt(c,fid,0),null);
    assert.equal(graph.graphVersion,n+1);
    graph.rollbackFloor(0);
    assert.equal(graph.commitments.size,0);
});

test('复核只替换暂存图两张表中的条目，切换回复时跟随原楼证据',async()=>{
    const {graph,add,apply}=harness();
    await add(agreed);
    await add(clue);
    const staged=Object.create(graph);
    staged.facts=new Map(graph.facts);
    staged.commitments=new Map(graph.commitments);
    const original=JSON.stringify(graph.serialize());
    assert.equal(apply([candidate(0,agreed,'add'),candidate(1,clue,'open')],{graph:staged}).applied,2);
    assert.equal(JSON.stringify(graph.serialize()),original);
    const loaded=new Graph();
    loaded.deserialize(JSON.parse(JSON.stringify(staged.serialize())));
    assert.equal(loaded.listCommitments().length,1);
    assert.deepEqual(loaded.listCommitments()[0].triggerItems,['钥匙']);
    assert.equal(loaded.getProactiveCommitmentsForNpc(a,{currentMsgId:3,queryText:'我拿起钥匙。'}).length,1);
    assert.equal(listNpcThreads(loaded,b).length,1);
    loaded.switchSwipeBranch(1,0,1);
    assert.equal(listNpcThreads(loaded,b).length,0);
    assert.ok(loaded.switchSwipeBranch(1,1,0));
    assert.equal(listNpcThreads(loaded,b).length,1);
});

test('先修订约再更新参与者各自获知的履约版本，旧记录重放或同义重提都不会复活', async()=>{
    const {graph,add,apply}=harness();
    const move='沈星将归还钥匙的约定改到后天。';
    const start='沈星开始准备归还钥匙。';
    for (const line of [agreed,move,start,delivered]) await add(line,line===agreed?[a,b]:[a]);
    const rows=[candidate(3,delivered,'fulfill',{prior:'归还钥匙'}),candidate(2,start,'progress'),
        candidate(1,move,'reschedule',{triggerTime:'后天'}),candidate(0,agreed,'add')];
    assert.equal(apply(rows).promises,4);
    assert.equal(graph.listCommitments({npcId:a})[0].status,'fulfilled');
    assert.equal(graph.listCommitments({npcId:b})[0].status,'open');
    assert.equal(graph.listCommitments({npcId:b})[0].triggerTime,'明晚');
    assert.equal(apply(rows).applied,0);
    const same='沈星约好明晚在茶楼归还钥匙。';
    await add(same);
    assert.equal(apply([candidate(4,same,'add')]).applied,0);
    assert.equal(graph.commitments.size,1);
    graph.rollbackFloor(3);
    assert.equal(graph.listCommitments()[0].status,'progress');
    assert.equal(graph.listCommitments()[0].triggerTime,'后天');
});

test('正文摘录需要同楼唯一事实，允许有原句锚点的约好/约定，拒绝局部词重合与冲突', async()=>{
    const {graph,add,apply,chat}=harness();
    const src='沈星约好明日归还铜钥匙。', content=src.replace('约好','约定');
    assert.equal(factPassage({content,anchor:src},src),'沈星约好明日归还铜钥匙');
    assert.equal(factPassage({content,anchor:src.replace('铜钥匙','银钥匙')},src),'');
    await add(content,[a],{prose:src,fact:{anchor:src}});
    const row=candidate(0,src,'add');
    assert.equal(apply([{...row,factId:'wrong'}]).applied,0);
    assert.equal(apply([row]).promises,1);
    assert.equal(graph.listCommitments()[0].content,content);
    for (const opts of [{prose:agreed+agreed},{prose:'仅有正文。<ta_record>'+agreed+'</ta_record>'},
        {prose:'假如'+agreed},{prose:'听说'+agreed},{duplicate:true},{fact:{inferenceTarget:true}}]) {
        await add(agreed,[b],opts);
        assert.equal(apply([candidate(chat.length-1,agreed,'add')]).applied,0,JSON.stringify(opts));
    }
    assert.equal(apply([null,{},candidate(-1,agreed,'add'),candidate(99,'不存在','open')]).skipped,4);
});

test('已改楼、人工修订、原授权撤回、来源失效或无人亲历时不补记', async()=>{
    for (const alter of ['stamp','manual','revoked','deleted','absent']) {
        const {graph,add,apply,chat}=harness();
        const id=await add(agreed,alter==='absent'?[]:[a]);
        if (alter==='stamp') chat[0].mes+='尾部编辑。';
        if (alter==='manual') graph.facts.get(id).authorOriginalContent='先前记录。';
        if (alter==='revoked') graph.revokeKnowledge(a,id);
        if (alter==='deleted') graph.events.get('turn0').sourceDeleted=true;
        assert.equal(apply([candidate(0,agreed,'add')]).applied,0,alter);
    }
});

test('物品或前因不符、旧约不唯一、否定、未完成及先前手工关闭均不误判履约', async()=>{
    const {graph,add,apply,chat}=harness();
    await add(agreed);
    assert.equal(apply([candidate(0,agreed,'add')]).applied,1);
    for (const s of ['沈星在茶楼归还书本。','沈星仍未归还钥匙。','沈星计划归还钥匙。','沈星只交还了部分钥匙。','沈星归还钥匙了吗？']) {
        await add(s);
        assert.equal(apply([candidate(chat.length-1,s,'fulfill')]).applied,0,s);
    }
    await add(delivered);
    const row=candidate(chat.length-1,delivered,'fulfill');
    assert.equal(apply([{...row,prior:'归还银戒'}]).applied,0);
    const first=graph.listCommitments()[0];
    graph.addCommitment({id:'other',createdAtMsg:1,knowers:[a],content:'归还钥匙'});
    assert.equal(apply([row]).applied,0);
    graph.resolveCommitment(first.id,{status:'cancelled',floor:1});
    assert.equal(apply([{...row,id:first.id}]).applied,0);
    assert.equal(graph.commitments.get(first.id).status,'cancelled');
});

test('共同目击和同类物品都不足以核销，改期、取消和明确违约沿用原编号',async()=>{
    const first='沈星答应归还铜钥匙。';
    for (const [action,quote,status] of [
        ['cancel','沈星取消了归还铜钥匙的约定。','cancelled'],
        ['breach','沈星在归还铜钥匙一事上失约了。','breached'],
        ['partial','沈星仅交还了部分铜钥匙。','partial'],
    ]) {
        const {graph,add,apply}=harness();
        await add(first,[a,b]);
        const wrong='沈星交还了银钥匙。', other='陈岚交还了铜钥匙。';
        await add(wrong);
        await add(other,[b,c]);
        await add(quote,[a]);
        assert.equal(apply([candidate(0,first,'add')]).applied,1);
        const id=graph.listCommitments()[0].id;
        assert.equal(apply([candidate(1,wrong,'fulfill',{id}),candidate(2,other,'fulfill',{id})]).applied,0);
        assert.equal(apply([candidate(3,quote,action)]).applied,1,action);
        assert.equal(graph.listCommitments({npcId:a})[0].id,id);
        assert.equal(graph.listCommitments({npcId:a})[0].status,status);
        assert.equal(graph.listCommitments({npcId:b})[0].status,'open');
    }
});

test('伏笔沿用原事实短号，进度、部分查明、揭晓和删楼保持每人知情边界',async()=>{
    const {graph,add,apply}=harness();
    const progress='陆离认出鞋印朝向码头。', partial='陆离仅查清了鞋印的一部分。';
    for (const line of [clue,progress,partial,solved]) await add(line,line===clue?[a,b]:[b]);
    const rows=[candidate(0,clue,'open'),candidate(1,progress,'progress',{kind:'thread',prior:clue}),
        candidate(2,partial,'partial',{kind:'thread'}),candidate(3,solved,'resolved')];
    assert.equal(apply(rows,{autoCommitments:false}).threads,4);
    assert.equal(listNpcThreads(graph,a)[0].status,'open');
    assert.equal(listNpcThreads(graph,b)[0].status,'resolved');
    assert.equal(apply(rows).applied,0);
    assert.equal(graph.facts.get('proof3').narrative.key,graph.facts.get('proof2').shortId);
    graph.rollbackFloor(3);
    assert.equal(listNpcThreads(graph,b)[0].status,'partial');
    graph.rollbackFloor(0);
    assert.equal(listNpcThreads(graph,b).length,0);
});

test('不把普通事实、误信、假设和陌生人的猜测升级成伏笔或真相',async()=>{
    const {graph,add,apply,chat}=harness();
    for (const line of ['沈星走入茶馆。','陆离想象窗下有鞋印。','沈星答应帮忙查出鞋印的来历。','沈星没有发现鞋印。']) {
        await add(line);
        assert.equal(apply([candidate(chat.length-1,line,'open')]).applied,0,line);
    }
    await add(clue,[a]);
    assert.equal(apply([candidate(4,clue,'open')]).threads,1);
    for (const line of [solved,'沈星认出鞋印朝北。','鞋印可能属于邮差。','脚印属于邮差。','鞋印不属于邮差。']) {
        await add(line,line===solved?[b]:[a]);
        assert.equal(apply([candidate(chat.length-1,line,'resolved')]).applied,0,line);
    }
    assert.equal(listNpcThreads(graph,a)[0].status,'open');
});
