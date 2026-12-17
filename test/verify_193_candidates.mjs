import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {applyCommitmentChanges} from '../commitment_extraction.js';
import {applyFollowupEvidence} from '../followup_evidence.js';
import {listNpcThreads} from '../narrative_threads.js';
import {patchSafeCandidates} from '../transam_safe_candidates.js';

const first = '沈星答应明晚在茶楼归还铜钥匙。';
const actual = '沈星把铜钥匙交还给林舟。';
const actor = '沈星', witness = '林舟', other = '沈遥';
const makeGraph = () => {
    const g = new Graph();
    for (const name of [actor,witness,other]) g.registerNpc(name);
    return g;
};

test('实时建图不把旁观别人交还、异物或泛称“已履约”当成本人还物', () => {
    for (const triggerItems of [['铜钥匙'], [], ['钥匙']]) {
        const g=makeGraph();
        function apply(floor, quote, action) {
            return applyCommitmentChanges(g,[{
                id:'key', action, quote, knowers:[actor], triggerItems, content:'明晚在茶楼归还铜钥匙'
            }],{floor,prose:quote,resolvePerson:n=>n});
        }
        assert.equal(apply(0,first,'add'),1);
        for (const line of ['沈星看见沈遥归还银钥匙。','沈星看见沈遥履行约定，归还银钥匙。',
            '沈星目睹沈遥归还铜钥匙。','沈星看见沈遥归还铜钥匙。','沈星交给林舟的是铜钥匙的照片。']) {
            assert.equal(apply(1,line,'fulfill'),0,line);
            assert.equal(g.commitments.get('key').status,'open');
        }
        assert.equal(apply(1,'沈星归还了铜钥匙。','fulfill'),1);
        assert.equal(g.commitments.get('key').status,'fulfilled');
    }
});

async function seeded(lines) {
    const graph=makeGraph();
    for (const [floor, content] of lines.entries()) {
        const id='item'+floor;
        await graph.ingestEvent({
            event:{id:'scene'+floor,messageId:floor,participants:[actor,witness,other]},
            facts:[{id,content}],
            epistemicGrants:[actor,witness].map(npcId=>({npcId,factId:id,sourceType:'WITNESS'}))
        },{skipEmbedding:true});
    }
    return {graph, apply:items=>applyFollowupEvidence({graph,items,proseAt:floor=>lines[floor]})};
}

const row = (floor,quote,action,kind='promise')=>({floor,quote,action,kind});
test('大总结不得把到场、见面、传闻、否定、未来行为和错误交接当作履约',async()=>{
    for (const line of ['沈遥把铜钥匙交还给林舟。','沈星把银钥匙交还给林舟。','林舟把铜钥匙交还给沈星。',
        '沈星拿着铜钥匙如约来到茶楼。','沈星在茶楼见到了林舟，手里握着铜钥匙。','沈星把铜钥匙的照片交给林舟。',
        '沈星从未归还铜钥匙。','沈星会归还铜钥匙。','沈星拒不归还铜钥匙。','沈星并未将铜钥匙归还给林舟。',
        '陆离转述沈星归还铜钥匙。','沈星明早归还铜钥匙。','沈星否认归还铜钥匙。','沈星梦见自己把铜钥匙交还给林舟。']) {
        const {graph,apply} = await seeded([first,line,actual]);
        assert.equal(apply([row(0,first,'add'),row(1,line,'fulfill')]).applied,1,line);
        assert.equal(graph.listCommitments()[0].status,'open',line);
        assert.equal(apply([row(2,actual,'fulfill')]).applied,1);
        assert.equal(graph.listCommitments()[0].status,'fulfilled');
        graph.rollbackFloor(2);
        assert.equal(graph.listCommitments()[0].status,'open');
    }
});

test('指定收件人的交付不能用转交第三人或反向交接结案',async()=>{
    const promise='沈星答应将铜钥匙交还给林舟。';
    const lines=[promise,'沈星把铜钥匙交还给沈遥。','林舟把铜钥匙交还给沈星。',actual];
    const {apply,graph}=await seeded(lines);
    assert.equal(apply([row(0,promise,'add')]).applied,1);
    for (const i of [1,2,3]) assert.equal(apply([row(i,lines[i],'fulfill')]).applied,i===3?1:0,lines[i]);
    assert.equal(graph.listCommitments()[0].status,'fulfilled');
});

test('只交还两件约定物品中的一件，仍能记录部分履行',async()=>{
    const promise='沈星答应归还铜钥匙和铜锁。', partial='沈星只归还了铜钥匙，铜锁还剩一件。';
    const g=makeGraph();
    for (const [floor,quote,action] of [[0,promise,'add'],[1,partial,'partial']]) {
        assert.equal(applyCommitmentChanges(g,[{id:'both',content:'归还铜钥匙和铜锁',action,
            quote,knowers:[actor],triggerItems:['铜钥匙','铜锁']}],{floor,prose:quote,resolvePerson:n=>n}),1);
    }
    assert.equal(g.commitments.get('both').status,'partial');
    const {apply,graph}=await seeded([promise,partial]);
    assert.equal(apply([row(0,promise,'add'),row(1,partial,'partial')]).applied,2);
    assert.equal(graph.listCommitments()[0].status,'partial');
});

test('否定和预想无法揭谜，不同颜色的鞋印也不混同',async()=>{
    const shoe='窗下有陌生的鞋印。', answer='鞋印属于码头的邮差。';
    for (const phrase of ['鞋印并不属于码头的邮差。','许棠无法查明鞋印的主人。','许棠明日查明鞋印的来历。',
        '鞋印属于码头的邮差吗？','许棠否认鞋印属于码头的邮差。','红鞋印属于快递员。']) {
        const black=phrase.startsWith('红');
        const original=black?'窗下有一枚陌生的黑鞋印。':shoe;
        const truth=black?'黑鞋印属于码头的邮差。':answer;
        const {apply,graph}=await seeded([original,phrase,truth]);
        assert.equal(apply([row(0,original,'open','thread'),row(1,phrase,'resolved','thread')]).applied,1,phrase);
        assert.equal(listNpcThreads(graph,actor)[0].status,'open');
        assert.equal(apply([row(2,truth,'resolved','thread')]).applied,1);
        assert.equal(listNpcThreads(graph,actor)[0].status,'resolved');
    }
});

// Run the P32 helper through the same standalone migration as a file update.
const p32 = readFileSync(new URL('../transam_followup_review.js',import.meta.url),'utf8')
    .match(/^function createHaroFollowupReview\([^\n]*\) \{[\s\S]*?\n\}/m)[0];
const previous = '/* P32-haro-review */\n'+p32;
const updated = patchSafeCandidates(previous);
test('P32 已安装的候选收集器可独立升级，定制代码和重复导入不变',()=>{
    assert.match(updated,/P33-haro-safe-candidates/);
    assert.equal(patchSafeCandidates(updated),updated);
    assert.equal(patchSafeCandidates(previous.replaceAll('\n','\r\n')),updated.replaceAll('\n','\r\n'));
    const edited=previous.replace('items.has(key)','customDecision(key)');
    assert.equal(patchSafeCandidates(edited),edited);
    assert.equal(patchSafeCandidates(p32),p32);
});

async function forwarded(actions) {
    const chat=[{message_id:0,role:'assistant',message:first,is_hidden:true,extra:{ta:{batch:'B'}}}];
    const current={chat,getCurrentChatId:()=>'C',chatMetadata:{ta:{book:'book',ownerChatId:'C'}}};
    let received;
    const env={bigSummaryKey:'ta',quickDisposed:false,bigSummaryAbort:false,AbortController,
        haroOwnsFollowups:()=>true,summaryChatScope:()=>1,bigSummaryContext:()=>current,
        resolveThFn:()=>()=>chat,bigSummaryFingerprint:r=>r.message,
        host:{setTimeout,clearTimeout,__haroMemory__:{applyFollowupReview:r=>{received=r.items;return true;}}}};
    const create=vm.runInNewContext(updated+'\ncreateHaroFollowupReview',env);
    const review=create({chat,scope:1},'C',[{floor:0,text:first,role:'assistant'}],chat,new Map([[0,first]]));
    const proposals=actions.map(action=>({...row(0,first,action),id:'fake',knowers:[other],content:'无依据'}));
    review.collect(proposals,new Set([0]));
    review.collect(proposals,new Set([0]));
    assert.ok(await review.commit('book','B',[0]));
    return structuredClone(received);
}

test('同句错误取消与正确新增无论先后只传一处引文，核验后只记录一次',async()=>{
    for(const actions of [['cancel','add'],['add','cancel'],['add','add'],Array(12).fill('add')]){
        const input=await forwarded(actions);
        assert.equal(input.length,1);
        assert.equal(JSON.stringify(input).split(first).length,2);
        assert.doesNotMatch(JSON.stringify(input),/fake|knowers|无依据/);
        const {apply,graph}=await seeded([first]);
        assert.equal(apply(input).applied,1,JSON.stringify(actions));
        assert.equal(apply(input).applied,0);
        assert.equal(graph.commitments.size,1);
        assert.equal(graph.listCommitments()[0].status,'open');
    }
});

test('等价提案只记一条，互相冲突的可行提案无法靠顺序抢占',async()=>{
    for (const order of [[0,1],[1,0]]) {
        const run = async variants => {
            const {apply,graph}=await seeded([first]);
            const proposed = order.map(i=>({...row(0,first,'add'),...variants[i]}));
            apply(proposed);
            return graph.listCommitments().length;
        };
        assert.equal(await run([{}, {triggerTime:'明晚'}]),1);
        assert.equal(await run([{triggerItems:['铜钥匙']},{triggerItems:['钥匙']}]),0);
    }
});
