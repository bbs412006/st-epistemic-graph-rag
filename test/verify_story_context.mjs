// Run with Node.js 22.12+. Optional second repository: node test/verify_story_context.mjs ../RUBY
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { floorStamp } from '../backfill.js';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { finalizeStoryContext } from '../story_context.js';

const f = JSON.parse(readFileSync(new URL('fixtures/station.json', import.meta.url)));
const graph = new LongTermEpistemicGraph({ enabled: false });
const chat = [f.fact, f.secret, f.recent].map(t => ({name: '旁白', mes: '<ta_zh>' + t + '</ta_zh>'}));
const env = { graph, context: {chat, chatId: 'station'}, activeChat: 'station', access: 'public', enabled: true };
const snapshot = (options = {}) => analysisSnapshot(env, {chatId: 'station', toIndex: 2, writing: true, ...options});
const step = label => console.log('[PASS]', label);
async function add(i, location, text, secret = false) {
    const participants = secret ? f.people.slice(0,1) : f.people;
    const id = 'fact' + i;
    await graph.ingestEvent({
        event: {id: 'evt' + i, messageId: i, participants, location, floorStamp: floorStamp(chat[i])},
        facts: [{id, content: text, isSecret: secret}],
        epistemicGrants: participants.map(npcId => ({npcId, factId: id, sourceType: 'WITNESS'})),
    });
}
await add(0, f.place, f.fact);
await add(1, f.place, f.secret, true);
await add(2, f.place, f.recent);
const promise = graph.addCommitment({content: f.promise, createdAtMsg: 0, knowers: f.people});
graph.addCommitment({content: '秘密约定', createdAtMsg: 1, knowers: f.people.slice(0,1)});
// The bridge supplies only non-character anchors literally present
// in the verified public fact, not unrelated keywords or private labels.
const publicFact = graph.facts.get('fact0');
const originalEntities = publicFact.entities;
publicFact.entities = [...f.people, f.fact.slice(-4,-1), '不可见关键词'];
const row = snapshot().writer.rows.find(r => r.text === f.fact);
assert.deepEqual(row.terms, [f.fact.slice(-4,-1)]);
publicFact.entities = originalEntities;

const { writer, blockedIndices } = snapshot();
const id = text => writer.rows.find(r => r.text === text)?.id;
assert.ok(id(f.fact) && id(f.recent) && id(f.promise));
assert.equal(id(f.secret), undefined);
assert.equal(id('秘密约定'), undefined);
assert.ok(blockedIndices.includes(1));
assert.equal(snapshot({maxChars: 5}).writer.rows.length, 0);
assert.ok(!snapshot({toIndex: 0}).writer.rows.some(r => r.text === f.recent));
assert.equal(snapshot({perspective: 'director'}), null);
step('01 只允许共同证据和公开约定，保护秘密、私约和阅读截止位置');
const substitutions = { $fact: id(f.fact), $recent: id(f.recent), $promise: id(f.promise) };
const reply = JSON.stringify(f.mock, (key,val) => typeof val === 'string' ? substitutions[val] || val : val);
let items = Object.entries(JSON.parse(reply)).filter(([key]) => key !== 'relationship')
    .map(([key, item]) => ({ key, value: item.text, confidence: item.confidence, evidence: item.evidence }));
if (process.argv[2]) {
    const { parseGroundedNotes } = await import(pathToFileURL(resolve(process.argv[2], 'src/writing.js')));
    const { notes, support, rejected } = parseGroundedNotes(reply, writer.rows);
    assert.deepEqual(rejected, ['relationship']);
    assert.equal(support.threads.sources[0], '#1 ' + f.promise);
    items = Object.keys(notes).map(key => ({key, value: notes[key], ...support[key]}));
    assert.throws(() => parseGroundedNotes(JSON.stringify({ threads: f.mock.threads }), writer.rows));
    step('02 RUBY 真实解析器排除低把握判断和伪造的编号');
}
const oldId = graph.facts.get('fact0').shortId, newId = graph.facts.get('fact2').shortId;
const memory = '[HARO CHARACTER KNOWLEDGE]\n<epistemic_long_term_memory>\n' +
    '- [今天 | 沈星、陆离 共知 | id=' + oldId + '] ' + f.fact + '\n' +
    '- [刚才 | 沈星、陆离 共知 | id=' + newId + '] ' + f.recent + '\n' +
    '<private_memory of="沈星">\n- [刚才 | id=f2] ' + f.secret + '\n</private_memory>\n</epistemic_long_term_memory>';
const compact = (text, floor = 0) => ({role: 'assistant', __taFloor: floor,
    __taHistoryCompacted: true, content: '<ta_record>【历史摘要】' + text + '</ta_record>'});
const make = () => ({type: 'normal', messages: [
    {role: 'system', content: '<ta_rule_haro_memory>协议</ta_rule_haro_memory>'},
    {role: 'system', content: memory},
    compact(f.fact),
    {role: 'assistant', __taFloor: 2, content: chat[2].mes},
    {role: 'user', content: f.action},
]});
const plan = {auto: true, pace: 'low', budget: 800, plot: 'soft', items};
const apply = (data, patch = {}) => finalizeStoryContext(data, {...plan,...patch}, memory, graph);
const raw = JSON.stringify(chat);
const version = graph.graphVersion;
const data = make(), log = apply(data);
assert.equal(log.duplicates, 1);
assert.equal(log.references, 1);
assert.match(data.messages[1].content, /见第2楼正文/);
assert.equal(JSON.stringify(data).split(f.fact).length, 2);
assert.equal(JSON.stringify(data).split(f.recent).length, 2);
assert.ok(data.messages[1].content.includes('沈星、陆离 共知'));
assert.ok(data.messages[1].content.includes('<private_memory of="沈星">'));
assert.ok(!JSON.stringify(log).includes(f.secret));
assert.equal(data.messages.at(-1).content, f.action);
assert.equal(data.messages.at(-2).role, 'user');
assert.equal(data.messages.at(-3).role, 'system');
assert.ok(!data.messages.at(-3).content.includes(f.mock.character.text));
assert.ok(log.text.includes(f.mock.character.text) && log.text.includes(f.mock.threads.text));
assert.match(log.rule, /代写范围只按三红授权/);
assert.doesNotMatch(log.text, /检票提示|关系一定/);
step('03 同楼层摘要与近期正文去重，保留知情者、玩家原话、隐私与代写授权');
const twice = JSON.stringify(data);
assert.equal(apply(data), undefined);
assert.equal(JSON.stringify(data), twice);
const normal = apply(make(), {pace: 'medium', guard: true});
assert.match(normal.rule, /三红玩家保护/);
assert.match(apply(make(), {guard: true, semi: true, auto: true}).rule, /三红玩家保护/);
const semi = apply(make(), {semi: true, auto: true});
assert.match(semi.rule, /半抢话.*承诺.*关键选择交还玩家.*未摘录的亲历仍有效/);
assert.doesNotMatch(semi.rule, /代写范围只按三红授权/);
assert.match(normal.text, /检票提示/);
step('04 协同只执行一次，低速拦截推进，保护开关优先于代写');
for (const m of [compact(f.fact, 3),compact(f.fact + '后来又改变了主意。'), {...compact(f.fact), __taHistoryCompacted: false}]) {
    const input = make();
    input.messages[2] = m;
    assert.equal(apply(input).duplicates, 0);
    assert.ok(input.messages.includes(m));
}
const absentMemory = make();
absentMemory.messages.splice(1, 1);
assert.equal(apply(absentMemory).duplicates, 0);
step('05 保留不同楼层、额外结果、未标记正文、未召回的候选摘要');
const world = apply(make(), {outputs: [{key: '角色判断', text: '已有：' + f.mock.character.text}]});
assert.ok(world.text.includes(f.mock.threads.text) && !world.text.includes(f.mock.character.text));
assert.ok(world.reasons.some(x => x.includes('世界书')));
step('06 世界书重复分析让位，独立建议保留');
const stress = make();
stress.messages.splice(3, 0, ...Array.from({length: 60},(_,i) => compact('补充'.repeat(50) + i, 10+i)));
const stats = apply(stress, {historyBudget:1000, context:500});
assert.ok(stats.pruned > 0 && stats.history <= 1000 && stats.saved > 0);
assert.equal(stress.messages.at(-1).content, f.action);
assert.ok(stress.messages.some(m => m.content === chat[2].mes));
assert.equal(apply(make(), {context:20}).text, '');
const narrow = make();
narrow.messages.splice(2, 0, compact('很久以前'.repeat(30), 8));
const narrowBefore = apply(structuredClone(narrow), {items: []});
const narrowReport = apply(narrow, {context: narrowBefore.total - 80, items: []});
assert.equal(narrowReport.pruned, 1, 'react even when nominal history cap is large');
const largeGraph = make();
const protectedFacts = memory + '边界'.repeat(3200);
largeGraph.messages[1].content = protectedFacts;
const over = finalizeStoryContext(largeGraph, plan, protectedFacts, graph);
assert.equal(over.text, '');
assert.ok(largeGraph.messages[1].content.includes('边界'.repeat(3200)));
step('07 长上下文优先裁剪旧摘要和可选建议，保留近期正文');
for (const args of [{type:'quiet'},{type:'impersonate'},{dryRun:true},{type:'other'}]) {
    const x = {...make(), ...args}, before = JSON.stringify(x);
    assert.equal(apply(x), undefined);
    assert.equal(JSON.stringify(x), before);
}
assert.equal(JSON.stringify(chat), raw);
assert.equal(graph.graphVersion, version);
step('08 静默分析、替身、预估和未知请求保持不变，无图谱或聊天写回');
graph.resolveCommitment(promise.id, {floor: 2});
assert.ok(!snapshot().writer.rows.some(r => r.text === f.promise));
graph.facts.get('fact0').supersededBy = 'fact2';
assert.ok(!snapshot().writer.rows.some(r => r.text === f.fact));
step('09 已兑现约定及被新状态覆盖的事实退出可用证据');
assert.ok(writer.isSameScene());
chat.push({ mes: '到达旅馆' });
await add(3, f.nextPlace, '已离开车站。');
assert.ok(!writer.isSameScene());
chat[2].mes = '已编辑';
assert.ok(!snapshot().writer.rows.some(r => r.text === f.recent));
step('10 换场景使旧建议失效，编辑原文撤回对应证据');
if (process.argv[2]) console.log('站台用例通过\n' + log.text);

// Even a legacy suggestion with a real ID must pass the last public-source check.
const citedRow = writer.rows.find(row => row.text === f.fact);
const cited = { key: 'character', confidence: .93, evidence:[citedRow.id],
    sources:['#' + (citedRow.floor + 1) + ' ' + citedRow.text], floors:[citedRow.floor] };
const guarded = value => finalizeStoryContext(make(), {
    items:[{...cited, value}], budget:800, historyBudget:2000
}, memory, graph, writer.rows);
assert.doesNotMatch(guarded('若沈星想起月桂872，或许可看看车票。').text, /月桂/);
assert.match(guarded('沈星或许可以看看车票。').text, /看看车票/);
step('11 最终请求再次核验公开来源与无依据编号');
const torn = { id: 'E1', floor: 2, kind: 'fact', text: '沈星撕碎了海蓝船票。', terms: ['海蓝船票'] };
const checkOutcome = value => finalizeStoryContext(make(), {
    items: [{ ...cited, value, evidence: [torn.id], floors: [2], sources: ['#3 ' + torn.text] }],
    budget: 800, historyBudget: 2000,
}, memory, graph, [torn]);
assert.equal(checkOutcome('沈星可以再次出示完好无损的海蓝船票。').text, '');
assert.match(checkOutcome('沈星可以捡起海蓝船票的碎片。').text, /碎片/);
step('12 旧版客户端引用有效时，也拦下与明确不可逆结果相反的写作建议');
