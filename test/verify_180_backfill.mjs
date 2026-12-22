import assert from 'node:assert/strict';
import test from 'node:test';
import {
    applyBackfillCommitments, applyBackfillPersonaGrants, backfillTrackingHint, calendarExtractionRules,
    decodeBatch, extractionRules, floorStamp, mergeBackfillItem, planSources
} from '../backfill.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { listNpcThreads } from '../narrative_threads.js';
import { bootHarness } from './host_fixture.mjs';

const agreement = '沈星和陆离约定明晚在渡口交付密信。';
const delivery = '沈星如约在渡口交付密信。';
const letter = '在渡口交付密信';
const id = 'c-letter';
const row = mes => ({name:'旁白', mes});
const entry = (quote, action = 'add', knowers = ['沈星']) => ({
    participants:knowers,
    facts:[{id:'a', content:quote, quote, entities:['渡口','密信']}],
    grants:knowers.map(npcId => ({npcId, factId:'a', quote, sourceType:'ACTOR'})),
    commitments:[{id, factId:'a', content:letter, action, quote, knowers, triggerLocation:'渡口',
        triggerItems:['密信'], ...(action === 'add' && {triggerTime:'明晚'})}]
});

function setup(...texts) {
    const chat = texts.map(row);
    const graph = new LongTermEpistemicGraph();
    const sources = planSources({chat}, '', null);
    const book = {key:'eg-backfill:["book","book","batch",0]:0', stamp:'test',
        text:texts.join('\n'), refs:chat.map((r,i)=>[i,floorStamp(r)]), book:'book', contributingBatches:['batch']};
    function decode(raw, source = sources[0]) {
        return decodeBatch(JSON.stringify(raw), [source], {chat, graph, presetCalendar:true})[0];
    }
    async function fill(raw, source) {
        const item = decode(raw, source);
        item.event.backfill.usable = true;
        const merged = mergeBackfillItem(graph, item, chat);
        await graph.ingestEvent(merged);
        applyBackfillPersonaGrants(graph, merged);
        const applied = applyBackfillCommitments(graph, merged);
        graph.rebuildDerivedIndexes();
        return applied;
    }
    return {chat, graph, sources, book, decode, fill};
}

test('约定复用同楼事实，按真实订约时间和每个人获知的进展提醒，撤销履约楼恢复旧版本', async () => {
    const {graph, sources, fill} = setup(agreement + '<ta_time>10月14日 11:30</ta_time>', delivery);
    const first = entry(agreement,'add',['沈星','陆离']);
    assert.equal(await fill(first), 1);
    assert.equal(await fill(first), 0);
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.commitments.size, 1);
    const before = graph.listCommitments({npcId:'沈星'})[0];
    assert.equal(before.createdStoryTime, '10月14日 11:30');
    assert.equal(before.factId, [...graph.facts.keys()][0]);
    assert.equal(backfillTrackingHint(graph, sources), '');
    const hint = backfillTrackingHint(graph, [sources[1]]);
    assert.match(hint, /c-letter/);
    assert.doesNotMatch(hint, /明晚|陆离|fulfilled/);
    assert.equal(await fill(entry(delivery,'fulfill'), sources[1]), 1);
    assert.equal(graph.listCommitments({npcId:'沈星'})[0].status, 'fulfilled');
    assert.equal(graph.listCommitments({npcId:'陆离'})[0].status, 'open');
    graph.invalidateChangedSources(1, 'edited');
    assert.equal(graph.listCommitments({npcId:'沈星'})[0].status, 'open');
    assert.equal(graph.commitments.get(id).history.length, 1);
    graph.invalidateChangedSources(0, 'edited');
    assert.equal(graph.commitments.size, 0);
});

test('归档只认同一楼的原句和直接知情证据，伪造摘要、未授权和跨楼拼接无效', async () => {
    const {graph, chat, book, fill, decode} = setup(agreement,'陆离在岸边散步。');
    const raw = entry(agreement);
    raw.commitments[0].knowers.push('陆离');
    graph.registerNpc('陆离');
    assert.equal(await fill(raw, book), 1);
    assert.equal(graph.commitments.get(id).createdAtMsg, 0);
    assert.deepEqual(graph.commitments.get(id).knowers, ['沈星']);
    const onlySummary = entry(delivery,'fulfill');
    assert.equal(decode(onlySummary,{...book,text:delivery}).commitmentChanges, undefined);
    const crossed = entry(agreement);
    crossed.commitments[0].quote = agreement + '\n' + chat[1].mes;
    assert.equal(decode(crossed,book).commitmentChanges, undefined);
    assert.equal(decode(raw,{...book, refs:[[0,'wrong'],book.refs[1]]}).commitmentChanges, undefined);
    graph.markTransamBatchInvalidated('batch');
    assert.equal(graph.commitments.size, 0);
    const repeated = setup(agreement, agreement);
    assert.equal(repeated.decode(raw, repeated.book).commitmentChanges, undefined);
    const hidden = setup('[ta_record]' + agreement + '[/ta_record]');
    assert.equal(hidden.decode(raw, hidden.book).commitmentChanges, undefined);
});

test('原文和归档共享事实编号，已存在的手动撤销不会被重新授权', async () => {
    const {graph, chat, book, fill} = setup(agreement);
    await graph.ingestEvent({event:{id:'live', participants:['沈星','陆离'], messageId:0, floorStamp:floorStamp(chat[0])},
        facts:[{id:'turn_live',content:agreement}],
        epistemicGrants:[{npcId:'沈星',sourceType:'ACTOR',factId:'turn_live'}]});
    graph.facts.get('turn_live').authorRevoked = ['陆离'];
    assert.equal(await fill(entry(agreement,'add',['沈星','陆离']), book), 1);
    assert.equal(graph.facts.size, 1);
    assert.equal(graph.commitments.get(id).factId, 'turn_live');
    assert.deepEqual(graph.commitments.get(id).knowers,['沈星']);
    graph.markTransamBatchInvalidated('batch');
    assert.equal(graph.listCommitments({npcId:'沈星'}).length, 1);
});

test('四种伏笔进展沿用线索键，归档中的改写不能关闭真实原文的线索', async () => {
    for (const rules of [extractionRules, calendarExtractionRules]) {
        assert.match(rules, /open\|progress\|partial\|resolved/);
        assert.match(rules, /add\|progress\|partial\|reschedule\|fulfill\|cancel\|breach\|inform/);
    }
    const steps = ['沈星发现窗下脚印。','沈星量出了脚印的长度。','沈星确认是靴子的脚印。','沈星查清脚印属于送信人。'];
    const {graph, sources, book, fill, decode} = setup(...steps);
    const clue = (quote,status) => {
        const {facts, participants, grants} = entry(quote);
        facts[0].narrative = {key:'脚印', status, importance:2};
        return {facts, participants, grants};
    };
    for (const [i,status] of ['open','progress','partial','resolved'].entries()) {
        await fill(clue(steps[i],status), sources[i]);
        assert.equal(listNpcThreads(graph,'沈星')[0].status,status);
    }
    graph.invalidateChangedSources(3,'edited');
    assert.equal(listNpcThreads(graph,'沈星')[0].status,'partial');
    const fake = '沈星查清脚印属于小偷。';
    assert.equal(decode(clue(fake,'resolved'),{...book,text:fake}).facts[0].narrative, undefined);
});

test('归档保留了真实约定却擅自增加一个目击者时，矩阵和约定均不授知情', async () => {
    const literal = '沈星答应明晚在渡口交付密信。';
    const {graph, book, fill} = setup(literal, '陆离在外地。');
    const fake = '陆离看见沈星答应明晚在渡口交付密信。';
    const item = entry(literal);
    item.participants.push('陆离');
    item.grants.push({npcId:'陆离',factId:'a',sourceType:'WITNESS',quote:fake});
    item.commitments[0].knowers.push('陆离');
    assert.equal(await fill(item,{...book,text:literal+fake}), 1);
    assert.deepEqual(graph.listCommitments()[0].knowers,['沈星']);
    assert.equal(graph.knowledgeAt('陆离',graph.commitments.get(id).factId),null);
});

test('主角需有原楼本人证据，具名亲历后可正常获知约定，未获知时不越权', async () => {
    const quote = '林舟答应明晚在渡口交付密信。';
    const {chat,graph,fill} = setup(quote);
    const person = graph.bindPersona({name1:'林舟',user_avatar:'lin.png',chat});
    const item = entry(quote,'add',[]);
    item.participants = ['林舟'];
    item.grants = [{npcId:'林舟',factId:'a',sourceType:'ACTOR',quote}];
    item.commitments[0].knowers = ['user'];
    assert.equal(await fill(item), 1);
    const row=graph.listCommitments()[0];
    assert.equal(row.actorId,person.id);
    assert.equal(row.id,id);
    assert.deepEqual(row.knowers,[person.id]);
    assert.equal(graph.listCommitments({npcId:person.id}).length,1);
    assert.equal(graph.npcs.has(person.id),true);
});

test('重试可以补齐原文旧事实的线索标记，但不能重写原有线索进展',async () => {
    const quote = '沈星发现窗下脚印。';
    const {graph,fill} = setup(quote);
    const {facts,participants,grants} = entry(quote);
    const item = {facts,participants,grants};
    await fill(item);
    for (const status of ['open','resolved']) {
        facts[0].narrative = {key:'脚印',status};
        await fill(item);
        assert.equal(graph.facts.size,1);
        assert.equal(listNpcThreads(graph,'沈星')[0].status,'open');
    }
});

test('智能补缺在原有批次内创建和履约，重跑不重复请求，改写来源时清退旧结果', async () => {
    const {ctx, idxSandbox, graph} = await bootHarness({chat:[row(agreement), row(delivery)], withBridge:false});
    Object.assign(ctx, {saveMetadata:async()=>{},saveChat:async()=>{}});
    let calls = 0;
    Object.assign(idxSandbox, {LongTermEpistemicGraph, structuredClone, refreshMemoryPanel:()=>{},
        generateSummary:async (_, {prompt}) => {
            calls++;
            if (!prompt.includes(delivery)) return JSON.stringify({facts:[],participants:[],grants:[]});
            return JSON.stringify({items:[{source:0,...entry(agreement)},{source:1,...entry(delivery,'fulfill')}]});
        }});
    assert.equal((await idxSandbox.startBackfill('gap')).completed, 2);
    assert.equal(graph.listCommitments()[0].status,'fulfilled');
    await idxSandbox.startBackfill('gap');
    assert.equal(calls,1);
    ctx.chat[1].mes = '外面下雨了。';
    await idxSandbox.startBackfill('gap');
    assert.equal(calls,2);
    assert.equal(graph.commitments.get(id).history.length,1);
    assert.equal(graph.listCommitments()[0].status,'open');
});
