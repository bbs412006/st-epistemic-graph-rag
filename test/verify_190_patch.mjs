import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { supportedPersonaGrant } from '../backfill.js';
import { applyTurnPatch } from '../turn_patch.js';
import { reviewTurn } from '../turn_review.js';

const key = '沈星交出了钥匙。';
const promise = '陆离答应明天把账本交给林舟。';
const fact = (id, content) => ({ id, content, quote:content });
const actor = (npcId, factId, quote) => ({ npcId, factId, sourceType:'ACTOR', quote });
const gap = (text, kind = 'fact', factId, npcId) => ({ kind, text, factId, npcId });
const change = (factId, quote = promise) => ({
    action:'add', content:'明天把账本交给林舟', quote, factId, knowers:['沈星','陆离'], triggerTime:'明天'
});
const supplement = {
    facts:[fact('a', promise)], grants:[actor('陆离','a',promise)], commitments:[change('a')], present:['陆离']
};
async function setup({ extra = [], segments, participants = ['沈星', '陆离'] } = {}) {
    const graph = new LongTermEpistemicGraph();
    const floor = 2;
    await graph.ingestEvent({
        event:{ id:'selected', messageId:floor, timestamp:'第2天', swipe:1, floorStamp:'a', userStamp:'u', userSwipe:0,
            location:'港口', participants, coveredPairFloors:[1, 2] },
        facts:[{ ...fact('turn_2_1_a',key), segmentIndex:0, state:{entity:'钥匙',field:'去向',value:'交出'} }, ...extra],
        epistemicGrants:[{ ...actor('沈星','turn_2_1_a',key), segmentIndex:0 }]
    }, {segments});
    const event = graph.events.get('selected');
    const patch = (args = {}) => applyTurnPatch(graph, {
        floor, event, prose:key + promise, gaps:[gap(promise)], payload:supplement, supportedPersonaGrant, ...args
    });
    return { graph, event, patch };
}

test('按原句补齐缺失约定，复用原事件和角色视角，重复执行不复制记录', async () => {
    const { graph, patch, event } = await setup();
    const original = structuredClone(graph.facts.get('turn_2_1_a'));
    const receipt = structuredClone(event);
    const result = await patch();
    assert.equal(result.addedFacts,1);
    assert.equal(result.addedGrants,1);
    assert.equal(result.commitmentUpdatedCount,1);
    const second = graph.facts.get(result.grantedPairs[0].factId);
    assert.equal(second.eventId,event.id);
    assert.equal(second.content,promise);
    assert.equal(second.timestamp,event.timestamp);
    assert.deepEqual(graph.listCommitments()[0].knowers,['陆离']);
    assert.equal(graph.knowledgeAt('沈星',second.id),null);
    assert.ok(graph.knowledgeAt('陆离',second.id));
    const again = await patch();
    assert.equal(again.addedFacts + again.addedGrants + again.commitmentUpdatedCount,0);
    assert.equal(graph.facts.size,2);
    assert.deepEqual(graph.facts.get(original.id),original);
    assert.deepEqual(graph.events.get(event.id),receipt);
    assert.equal(graph.commitments.size,1);
});

test('事实已入图时可用原编号、短号或重抽局部编号补授权和约定', async () => {
    for (const mode of ['original','short','local']) {
        const stored = fact('turn_2_2_b',promise);
        const { graph, patch } = await setup({extra:[stored]});
        const local = mode === 'original' ? stored.id : mode === 'short' ? graph.facts.get(stored.id).shortId : 'b';
        const result = await patch({
            gaps:[gap(promise,'grant',stored.id,'陆离'), gap(promise,'commitment',stored.id)],
            payload:{ facts:mode === 'local' ? [fact(local,promise)] : [],
                grants:[actor('陆离',local,promise)], commitments:[change(local)] }
        });
        assert.equal(result.addedFacts,0);
        assert.deepEqual(result.grantedPairs,[{npcId:'陆离',factId:stored.id}]);
        assert.equal(result.commitmentUpdatedCount,1);
        assert.equal(graph.facts.size,2);
    }
});

test('转述补抽只授给实际收听者其听到的版本，反向授权和摘要补写均拒绝', async () => {
    const words = '账本被藏进了旧仓库';
    const quote = '沈星告诉陆离，' + words + '。';
    const {graph, event, patch} = await setup({extra:[fact('message',quote)]});
    assert.ok(graph.grantKnowledge(actor('沈星','message',quote)));
    const review = () => reviewTurn({graph, floor:2, prose:key + quote, event}).gaps;
    const hearing = { npcId:'陆离', sourceType:'HEARSAY', sourceNpc:'沈星',
        distortedContent:words, factId:'message', quote };
    assert.equal(review().length,1);
    for (const grant of [{...hearing, sourceNpc:'陆离'}, {...hearing, distortedContent:'摘要独有的信息'}, hearing]) {
        const result = await patch({prose:key+quote, gaps:review(), payload:{facts:[],grants:[grant]}});
        assert.equal(result.addedGrants,grant === hearing ? 1 : 0);
    }
    assert.equal(graph.knowledgeAt('陆离','message').distortedContent,words);
    assert.deepEqual(review(),[]);
});

test('局部补抽不能写入其他段落的引文，假设、摘要独有和否定语境不能作为证据', async () => {
    const other = '沈星拿到了密信。';
    for (const prose of [key + other, key + '如果' + promise, key + '陆离没有答应明天把账本交给林舟。']) {
        const { graph, patch } = await setup();
        const result = await patch({
            prose, payload:{ ...supplement, facts:[...supplement.facts,fact('extra',other)],
                grants:[...supplement.grants, actor('沈星','extra',other)] }
        });
        assert.equal(result.addedFacts + result.addedGrants + result.commitmentUpdatedCount,0);
        assert.equal(graph.facts.size,1);
    }
});

test('手工编辑、撤销、遗忘、排除名单都不得被后到的增补覆盖', async () => {
    for (const flag of ['edit','revoke','forget','exclude']) {
        const { graph, patch } = await setup();
        await patch();
        const original = [...graph.facts.values()].find(f => f.content === promise);
        if (flag === 'edit') {
            original.authorOriginalContent = promise;
            original.content = '作者调整后的账本去向。';
        }
        if (flag === 'revoke') graph.revokeKnowledge('陆离', original.id);
        if (flag === 'forget') graph.knowledgeEdges.get('陆离').get(original.id).forgotten = true;
        if (flag === 'exclude') graph.excludeNpcRecord({id:'陆离'});
        const result = await patch();
        assert.equal(result.addedFacts + result.addedGrants,0,flag);
        assert.equal(graph.facts.size,2);
        if (flag === 'edit') assert.equal(graph.facts.get(original.id).content,'作者调整后的账本去向。');
        else assert.equal(graph.knowledgeAt('陆离',original.id),null);
    }
});

test('仅对明示当事人授予，接受具名本人行动并拒绝捏造的主角目击', async () => {
    const { graph, patch } = await setup({participants:['沈星']});
    const personal = '林舟答应明晚在渡口交付密信。';
    const player = graph.bindPersona({ name1:'林舟', user_avatar:'lin.png', chat:[{}, {}, {mes:personal}] });
    await patch({
        prose:personal + promise, gaps:[gap(personal),gap(promise)],
        payload:{ facts:[fact('u',personal),fact('a',promise)],
            grants:[actor('陆离','a',promise), actor('沈星','a',promise), actor('林舟','u',personal)],
            present:['陆离','沈星','林舟'],
            personaGrants:[actor('user','u',personal),actor('user','a','林舟看见陆离答应了。')] }
    });
    const own = [...graph.facts.values()].find(f => f.content === personal);
    const other = [...graph.facts.values()].find(f => f.content === promise);
    assert.equal(graph.npcs.has('林舟'),true);
    assert.equal(graph.knowledgeAt(player.id,own.id,2)?.sourceType,'ACTOR');
    assert.equal(graph.knowledgeAt(player.id,other.id,2),null);
    assert.ok(graph.knowledgeAt('陆离',other.id));
    assert.equal(graph.knowledgeAt('沈星',other.id),null);
});

test('约定中将来才接收物品的人不自动成为本次承诺的亲历者或目击者', async () => {
    const { graph, patch } = await setup({participants:['沈星','陆离','林舟']});
    const result = await patch({
        payload:{...supplement, grants:[...supplement.grants, actor('林舟','a',promise),
            {...actor('林舟','a',promise), sourceType:'WITNESS'}],
            commitments:[{...change('a'), knowers:['林舟','陆离']}]
        }
    });
    assert.equal(result.addedGrants,1);
    assert.equal(graph.knowledgeAt('林舟',result.grantedPairs[0].factId),null);
    assert.deepEqual(graph.listCommitments()[0].knowers,['陆离']);
});

test('带有相同物品名的另一件事不允许引用前一条事实错授，模糊编号不猜测', async () => {
    const { graph, patch } = await setup();
    const other = '陆离交出了铜钥匙。';
    const result = await patch({
        prose:key + promise + other, gaps:[gap(promise),gap(other)],
        payload:{ ...supplement, facts:[...supplement.facts, fact('a',other)], grants:[actor('陆离','a',other)] }
    });
    assert.equal(result.addedGrants,0);
    assert.equal(graph.knowledgeAt('陆离','turn_2_1_a'),null);
    assert.equal(graph.commitments.size,0);
});

test('补入前一场景的事实不能改写续写末段在场者，重复场景不猜引用', async () => {
    const { graph, patch, event } = await setup({segments:[
        {sceneIndex:0, participants:['沈星','陆离'], timestamp:'第1天', location:'旧港'},
        {sceneIndex:1, participants:['乔雨'], timestamp:'第2天', location:'新港'}
    ]});
    assert.equal((await patch()).addedFacts,0);
    const [first] = event.segmentIds;
    const result = await patch({segmentTexts:[{eventId:first,text:key+promise},{eventId:event.id,text:'乔雨进门。'}]});
    assert.equal(result.addedFacts,1);
    assert.equal(graph.facts.get(result.grantedPairs[0].factId).eventId,first);
    assert.equal(graph.facts.get(result.grantedPairs[0].factId).segmentIndex,0);
    assert.deepEqual([...graph.messagePresence.get(2)],['乔雨']);
    assert.deepEqual(graph.events.get(event.id).participants,['乔雨']);
});

test('已失效的楼号、回复分支或已取消的请求均拒绝写回', async () => {
    const { graph, patch, event } = await setup();
    for (const args of [{event:{...event,swipe:2}}, {event:{...event,userStamp:'u2'}}, {floor:1}, {canCommit:()=>false}]) {
        assert.equal(await patch(args),null);
    }
    let checks = 0;
    assert.equal(await patch({canCommit:()=>++checks < 2}),null);
    assert.equal(graph.facts.size,1);
});

test('线索可补充到同楼事实，已存在的进展和角色状态不能被补抽结果替换', async () => {
    const { graph, patch } = await setup();
    for (const status of ['open','resolved']) {
        await patch({
            prose:key, gaps:[gap(key)], payload:{
                facts:[{ ...fact('local',key), narrative:{key:'钥匙',status},
                    state:{entity:'钥匙',field:'去向',value:'捏造的去向'}, supersedesFactId:'turn_2_1_a' }]
            }
        });
    }
    const original = graph.facts.get('turn_2_1_a');
    assert.equal(original.narrative.status,'open');
    assert.equal(original.supersedesFactId,null);
    assert.equal(original.state.value,'交出');
    assert.equal(graph.facts.size,1);
});
