import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {floorStamp} from '../backfill.js';
import {legacyFollowups, ownedLegacyBook} from '../followup_legacy.js';
import {applyFollowupEvidence} from '../followup_evidence.js';

const tag = 'ta_big_summary_v1', bookName = '三红事件', actor = '沈星', other = '陆离';
const promise = '沈星答应明晚在茶楼归还钥匙。', clue = '窗下有陌生鞋印。';
const note = (floor, line) => '[未知时间 | #' + floor + '] ' + line;
function ledger(lines, extra={}) {
    return {enabled:true, content:'【未决定事项】（随主楼进展动态维护，主楼解决后自动移除）\n' +
        lines.map(line => '- ' + line).join('\n'), extra:{[tag]:{isPending:true,...extra}}};
}
async function fixture(texts = [promise,clue], originals = texts) {
    const graph = new Graph(), chat = originals.map(mes => ({name:'旁白',mes}));
    const context = {chatId:'A', chat, getCurrentChatId:()=>'A', chatMetadata:{[tag]:{book:bookName,ownerChatId:'A'}}};
    for (const [i,content] of texts.entries()) {
        const factId = 'f-'+i;
        const errors = await graph.ingestEvent({
            event:{id:'e-'+i,messageId:i,participants:[actor,other],floorStamp:floorStamp(chat[i])},
            facts:[{id:factId,content}],
            epistemicGrants:[{npcId:actor,factId,sourceType:'ACTOR'}]
        },{skipEmbedding:true});
        assert.deepEqual(errors,[]);
    }
    const review = (book,opts={}) => legacyFollowups({context,graph,bookName,book,...opts});
    return {graph,context,review,chat};
}

test('只有本聊天明确持有的原总结书可供核对，分支继承、解绑、跨聊和普通挂载均不行', async () => {
    const {context,review} = await fixture();
    assert.equal(ownedLegacyBook(context),bookName);
    const book = [ledger([note(0,promise)])];
    assert.equal(review(book,{bookName:'外来书'}).eligible,false);
    assert.equal(review([{...book[0],world:'外来书'}]).eligible,false);
    for (const metadata of [
        {world_info:bookName},
        {[tag]:{ownerChatId:'B',book:bookName}},
        {[tag]:{book:bookName},main_chat:'A'},
        {[tag]:{book:bookName,ownerChatId:'A',autoBoundWorldInfo:true}},
        {[tag]:{ownerChatId:'A'},world_info:bookName}
    ]) assert.equal(review(book,{context:{...context,chatMetadata:metadata}}).eligible,false);
    context.chatId = 'B';
    assert.equal(review(book).eligible,false);
});

test('旧摘要可省略承诺动词，日期、地点、当事人和原句仍须一致，不能凭相同物件猜测', async () => {
    const quote = promise.replace('归还','交还');
    const {graph,review} = await fixture([promise],[quote]);
    const book = [ledger([note(0,promise.replace('答应',''))])];
    assert.equal(review(book).matched,0);
    graph.facts.get('f-0').anchor = quote;
    const {items} = review(book);
    assert.equal(items.length,1);
    assert.equal(items[0].quote,quote);
    for (const subject of ['陆离明晚在茶楼归还钥匙', '沈星后天在茶楼归还钥匙', '沈星明晚在码头归还钥匙', '钥匙']) {
        assert.equal(review([ledger([note(0,subject)])]).matched,0);
    }
    assert.equal(applyFollowupEvidence({graph,items,proseAt:()=>quote}).applied,1);
});

test('开局与范围楼层沿用正文规则，提取后仍由统一复核写入，不新授知情、不复制账本文字', async () => {
    const {graph,review} = await fixture([promise,clue],[promise,'<ta_zh>'+clue+'</ta_zh>']);
    const book = {entries:{3:ledger(['【某天｜#0】 '+promise.replace('。','，尚未履行。'),
        note('0–#1',clue),note(0,promise),note(0,'陆离答应明晚在茶楼归还钥匙。')])}};
    const previous = structuredClone(book), version=graph.graphVersion;
    const report = review(book,{storyFilter:{includeTags:'ta_zh'}});
    assert.deepEqual(report.items,[
        {floor:0,kind:'promise',action:'add',quote:promise,factId:'f-0'},
        {floor:1,kind:'thread',action:'open',quote:clue,factId:'f-1'},
    ]);
    assert.deepEqual([report.total,report.matched,report.duplicates,report.skipped],[4,2,1,2]);
    assert.equal(report.digest,review(Object.values(book.entries)).digest);
    assert.equal(graph.graphVersion,version);
    assert.deepEqual(applyFollowupEvidence({graph,items:report.items,proseAt:i=>[promise,clue][i]}),
        {promises:1,threads:1,applied:2,skipped:0});
    const [row] = graph.listCommitments();
    assert.deepEqual([row.triggerTime,row.triggerLocation,row.knowers],['明晚','茶楼',[actor]]);
    assert.equal(graph.listCommitments({npcId:other}).length,0);
    assert.equal(graph.facts.get('f-1').narrative.status,'open');
    assert.equal(review(book).items.length,0);
    assert.equal(applyFollowupEvidence({graph,items:report.items,proseAt:i=>[promise,clue][i]}).applied,0);
    assert.deepEqual(book,previous);
});

test('原名旧记录可读，多个历史副本只选唯一最新条目，禁用或已核销不能重新激活', async () => {
    const {review,graph} = await fixture();
    const old = {comment:'📌 未决定事项（解决即删）',content:'• '+promise};
    assert.equal(review([old]).items.length,1);
    const head = ledger([note(1,clue)],{updatedAt:10});
    assert.deepEqual(review([old,head]).items.map(r=>r.quote),[clue]);
    assert.equal(review([old,{...head,enabled:false}]).items.length,0);
    assert.equal(review([old,{...head,disable:true}]).items.length,0);
    assert.equal(review([old,ledger([clue])]).items.length,0);
    const version = ledger([note(0,promise)],{resolvedHistory:[{item:note(0,promise),floor:1}]});
    assert.equal(review([version]).items.length,0);
    assert.ok(graph.addCommitment({content:promise,id:'promise',factId:'f-0',createdAtMsg:0,knowers:[actor]}));
    assert.ok(graph.resolveCommitment('promise',{floor:1,status:'fulfilled',knowers:[actor]}));
    assert.equal(review([old]).items.length,0);
});

test('权属或正文证据失效、小总结独有、他人心声、同文多楼和假楼号均跳过', async () => {
    const texts = [promise, promise, clue, clue, clue, clue, clue];
    const inputs = [promise, promise, '<ta_record>'+clue+'</ta_record>', '<ta_mind>'+clue+'</ta_mind>', clue, clue, clue];
    const {review,graph,chat} = await fixture(texts,inputs);
    chat[4].mes = '换过一页。'+clue;
    graph.revokeKnowledge(actor,'f-5');
    chat[6].extra = {hidden_by_user:true};
    for (const line of [promise,note('0-#1',promise),note('2',promise),note(99,clue),'[坏格式] '+promise]) {
        assert.equal(review([ledger([line])]).items.length,0);
    }
    assert.equal(review([ledger([2,3,4,5,6].map(i=>note(i,clue)))]).items.length,0);
    assert.deepEqual(review([ledger([note(1,promise)])]).items.map(r=>r.floor),[1]);
    graph.events.get('e-1').swipe = 1;
    assert.equal(review([ledger([note(1,promise)])]).matched,0);
});

test('删早期楼后按原批次与原楼号关联，失效归档和手改序号不碰新楼；旧事件只在无独立账本时作候选', async () => {
    const {review,chat} = await fixture([promise]);
    const batch = '早期批次';
    chat[0].is_system = true;
    chat[0].extra = {[tag]:{batch,floor:7}};
    const event = {enabled:true,content:'事件\n时间：明日\n未决事项：'+promise,
        extra:{[tag]:{batch,index:0,source:[[7,floorStamp(chat[0])]]}}};
    const list = ledger([note(7,promise)]);
    assert.deepEqual(review([event,list]).items.map(r=>r.floor),[0]);
    assert.deepEqual(review([event]).items.map(r=>r.floor),[0]);
    assert.equal(review([event,ledger([])]).items.length,0);
    assert.equal(review([event,ledger([note(0,promise)])]).items.length,0);
    event.extra[tag].source[0][1] = '另一个回复';
    assert.equal(review([event,list]).items.length,0);
    assert.equal(review([event]).items.length,0);
});

test('旧账没有销账状态时，后续同人同物的交还、取消、改期及已查明线索阻止恢复旧条款', async () => {
    const data = [ledger([note(0,promise),note(1,clue)])];
    for (const later of ['沈星把钥匙交还给陆离。', '沈星已取消归还钥匙的约定。', '沈星把归还钥匙改到下周。']) {
        const {graph,review} = await fixture([promise,clue,later,'鞋印属于码头的邮差。']);
        assert.equal(review(data).matched,0);
        assert.equal(graph.commitments.size,0);
        assert.ok(!graph.facts.get('f-1').narrative);
    }
});

test('另一物件、他人的归还、计划、否定、仅陌生人获悉或失效的后文均不能代替角色销账', async () => {
    const copper = promise.replace('钥匙','铜钥匙');
    const data = [ledger([note(0,copper),note(1,clue)])];
    const {graph,review,chat} = await fixture([copper,clue,'沈星已归还银钥匙。','陆离已归还铜钥匙。',
        '沈星打算归还铜钥匙。','沈星尚未归还铜钥匙。','沈星没有取消归还铜钥匙的约定。',
        '鞋印不属于邮差。','鞋印属于邮差。','沈星已归还铜钥匙。','沈星将归还铜钥匙。',
        '沈星请陆离归还铜钥匙。','沈星听到陆离已归还铜钥匙。','沈星催促陆离明晚归还铜钥匙。']);
    graph.revokeKnowledge(actor,'f-8');
    assert.ok(graph.grantKnowledge({npcId:other,factId:'f-8',sourceType:'ACTOR',learnedAtMsg:8}));
    chat[9].mes = '另一段正文。';
    assert.equal(review(data).matched,2);
});
