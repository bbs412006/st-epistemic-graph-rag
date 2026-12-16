import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { compactRecentMemory, finalizeStoryContext } from '../story_context.js';

const graph = new LongTermEpistemicGraph(null);
const text = '陆离将青花瓷茶杯递给了坐在窗前的沈星。';
await graph.ingestEvent({
    event: { id: 'station', messageId: 3, participants: ['陆离', '沈星'] },
    facts: [{ id: 'transfer', content: text }],
    epistemicGrants: [{ npcId: '陆离', factId: 'transfer', sourceType: 'ACTOR' }]
});
const fact = graph.facts.get('transfer');
const edge = graph.knowledgeEdges.get('陆离').get(fact.id);
const line = '1. [昨天 | 亲身经历 [关联记忆] | id=' + fact.shortId + '] ' + text;
const wrap = body => '<ta_zh><ta_time>昨天</ta_time>钟响了。' + body + '屋外有风。</ta_zh>';
const row = {role:'assistant', floor:3, content:wrap(text)};
const player = {role:'user',content:'茶杯呢？'};
const old = {role:'assistant',__taFloor:0,__taHistoryCompacted:true,content:'<ta_record>【历史摘要】' + text + '</ta_record>'};
const rule = {role:'system',content:'<ta_rule_core>写作</ta_rule_core>'};
function request(memory = line) {
    return {type:'normal', messages:[
        rule, old, {role:'system',name:'haro',content:'边界\n' + memory + '\n约定'},
        {role:'assistant',__taFloor:3,content:row.content}, player
    ]};
}
for (const type of ['normal', 'continue', 'regenerate', 'swipe']) {
    const data = request();
    data.type = type;
    const original = data.messages[2];
    assert.equal(compactRecentMemory(data, line, graph, [row]), 1);
    assert.deepEqual(data.messages[2], {...original,content:original.content.replace(text,'见第3楼正文')});
    assert.ok(original.content.includes(text));
    assert.equal(data.messages[1],old);
    assert.equal(data.messages[3].content,row.content);
    assert.equal(data.messages[4],player);
    assert.equal(compactRecentMemory(data, line, graph, [row]), 0);
}
const reversed = wrap('坐在窗前的沈星从陆离手中接过了青花瓷茶杯。');
const alternate = request();
alternate.messages[3].content = reversed;
assert.equal(compactRecentMemory(alternate, line, graph, [{...row,content:reversed}]), 1);
const check = (data = request(), rows = [row], memory = line) => {
    const before = structuredClone(data);
    assert.equal(compactRecentMemory(data, memory, graph, rows), 0);
    assert.deepEqual(data,before);
};
for (const patch of [{type:'quiet'},{type:'impersonate'},{dryRun:true}]) check({...request(),...patch});
for (const extra of [{role:'tool',content:'ok'}, {role:'system',content:line},
    {role:'system',content:'[TRANS-AM BIG SUMMARY REQUEST]'}]) {
    const data = request();
    data.messages.push(extra);
    check(data);
}
for (const patch of [{__taFloor:1}, {__taFloor:undefined}, {__taHistoryBackfilled:true},
    {__taHistoryCompacted:true}, {role:'user'}, {content:'<ta_record>'+text+'</ta_record>'}]) {
    const data = request();
    Object.assign(data.messages[3],patch);
    check(data);
}
for (const body of ['沈星问：“'+text+'是真的吗？”', '梦中才有的事是\n'+text,
    '陆离没有将青花瓷茶杯递给坐在窗前的沈星。', '沈星将青花瓷茶杯递给了坐在窗前的陆离。']) {
    const data = request();
    data.messages[3].content = wrap(body);
    check(data,[{...row,content:wrap(body)}]);
}
const privateMemory = '<private_memory of="陆离">\n'+line+'\n</private_memory>';
check(request(privateMemory),[row],privateMemory);
check(request(line+'\n'+line));
for (const rows of [[],[{...row,floor:9}],[{...row,content:wrap('另一候选。')}]]) {
    check(request(),rows);
    assert.equal(finalizeStoryContext(request(),{items:[],budget:400},line,graph,[],rows).references,0);
}
for (const [target,key,value] of [
    [edge,'sourceType','HEARSAY'], [edge,'learnedAtMsg',9], [edge,'distortedContent',text],
    [edge,'conflictRumor',{}], [fact,'isSecret',true], [fact,'supersededBy','later'], [fact,'subtle',true]
]) {
    const before = target[key];
    target[key] = value;
    check();
    target[key] = before;
}
assert.equal(fact.content,text);
console.log('[PASS] 近期正文只缩短同楼的直接记忆，保护转述、受限视角、延迟知情和其他候选');
