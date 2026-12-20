// Additional handwritten cases without the generated story's character/item names.
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph, compileDictionary, words } from '../long_term_graph_rag.js';
import { DeterministicHashEmbedder } from './recall_eval/story_generator.mjs';
import { createMemoryLogStore } from '../memory_logs.js';
import { containsLabel } from '../recall_paths.js';
import { paraphraseKey } from '../memory_equivalence.js';
import { finalizeStoryContext } from '../story_context.js';

const npcId = '阿棠', other = '老温';
async function add(g, floor, id, facts, people = [npcId]) {
    await g.ingestEvent({
        event: {id, messageId: floor, participants: people},
        facts,
        epistemicGrants: facts.flatMap(f => people.map(person => ({npcId:person, factId:f.id, sourceType:'WITNESS'}))),
    }, {skipEmbedding: !g.embedder?.enabled});
}
const query = (g, queryText, extra = {}) => g.retrieveContextForNpc({npcId, currentMsgId: 2400, queryText, topK:8, ...extra});
const primary = result => result.activeFacts.filter(f => !f.isHopExpanded);
assert.equal(containsLabel('箱号K-175', 'K-17'), false);
assert.equal(containsLabel('箱号K-175和K-17的区别', 'K-17'), true);
assert.ok(!words('箱号K-175', compileDictionary(['K-17'])).has('k-17'));
for (const vectors of [false, true]) {
    const g = new LongTermEpistemicGraph(vectors ? new DeterministicHashEmbedder() : null);
    const single = async (i, id, content, labels, who, field = 'entities') =>
        add(g, i, 'event_' + id, [{id, content, [field]:labels}], who);
    await single(4, 'origin', '阿棠在芦苇渡看见一柄珊瑚伞。', ['芦苇渡','珊瑚伞']);
    await single(7, 'discovery', '芦苇渡的船票背面写着仓库地址。', ['芦苇渡','船票']);
    await single(43, 'song', '绕梁曲的词稿由木匠孟荷代笔。', ['绕梁曲','木匠孟荷']);
    await single(310, 'box', '木匠孟荷租下了朝晖阁。', ['木匠孟荷','朝晖阁']);
    await single(775, 'map', '朝晖阁地砖下面压着一张海图。', ['朝晖阁','海图']);
    await single(809, 'priv', '朝晖阁有一份永不外传的病历。', ['朝晖阁','病历'], [other]);
    await single(922, 'seal', '书信上的松烟印指向蔷薇园。', ['松烟印','蔷薇园'], undefined, 'keywords');
    await single(966, 'vase', '蔷薇园找到一只瓷瓶。', ['蔷薇园','瓷瓶'], undefined, 'keywords');
    await single(2401, 'future', '木匠孟荷终于找到一对银镯。', ['木匠孟荷','银镯']);
    for (let i = 0; i < 120; i++) {
        const place = ['芦苇渡','旧戏园','粮仓','花房'][i % 4];
        await single(2000 + i * 3, 'extra' + i, place + '的客人正在查找第' + i + '批货物。', [place,'客人','货物']);
    }
    const cases = [
        ['当初在芦苇渡看见珊瑚伞之后，我们有什么发现？', ['origin','discovery'], 'episode'],
        ['追溯绕梁曲的来历，后来还牵涉到什么？', ['song','box','map'], 'chain'],
        ['松烟印和哪件东西有关？', ['seal','vase'], 'entity'],
    ];
    for (const [q, required, kind] of cases) {
        const result = await query(g,q), hits = primary(result);
        const prompt = g.buildEpistemicPrompt({npcId, ...result, maxPromptChars:3200});
        assert.equal(result.activeFacts.length, 8);
        assert.ok(!/病历|银镯/.test(prompt + JSON.stringify(result)));
        for (const id of required) {
            assert.ok(hits.some(f => f.factId === id), q + ' / ' + id);
            assert.ok(prompt.includes('id=' + g.facts.get(id).shortId + ']'));
        }
        assert.equal(hits.find(f => f.factId === required.at(-1)).scoreBreakdown.pathKind, kind);
        const log = createMemoryLogStore({storage:null}).appendRecall('test', {items:hits});
        const saved = log.items.find(it => it.factId === required.at(-1)).scoreBreakdown;
        assert.equal(saved.pathKind, kind);
        assert.ok(saved.pathBoost > 0);
        assert.ok(!('pathTerm' in saved) && !('pathOrigin' in saved));
        const off = await query(g, q, {recallOptions:{episodes:false, queryExpansion:false}});
        assert.ok(off.activeFacts.every(f => !f.scoreBreakdown.pathKind && !f.scoreBreakdown.anchorBoost));
    }
    const noisy = '花房的客人和木匠孟荷刚才到过旧戏园、粮仓和芦苇渡。\n' + cases[1][0];
    const noisyResult = await query(g, noisy);
    const focused = primary(noisyResult);
    assert.equal(noisyResult.activeFacts.length, 8);
    assert.deepEqual(focused.filter(f => f.scoreBreakdown.focusedPath).map(f => f.factId).sort(),
        ['box', 'map', 'song']);
    assert.ok(!focused.some(f => ['future', 'priv'].includes(f.factId)));
    const traced = g.buildEpistemicPrompt({npcId, activeFacts:focused});
    assert.match(traced, /【本轮追溯】相关记录依次为/);
    const cut = g.buildEpistemicPrompt({npcId, activeFacts:focused.filter(f => f.factId !== 'map')});
    assert.doesNotMatch(cut, /【本轮追溯】/);
    const minimal = primary(await query(g, noisy, {topK: 2}));
    assert.equal(minimal.length, 2);
    assert.ok(minimal.every(f => !f.scoreBreakdown.focusedPath));
    const noExpand = primary(await query(g, noisy, {recallOptions:{queryExpansion:false}}));
    assert.ok(noExpand.every(f => !f.scoreBreakdown.focusedPath));
    const before = await query(g, cases[1][0], {currentMsgId:309});
    assert.ok(!before.activeFacts.some(f => f.factId === 'box' || f.factId === 'map'));
    console.log('[PASS] 旧事、隔楼关联、关键词导入、知情边界和召回开关', vectors ? '模拟向量' : '词法');
}

const pairs = [
    ['沈星把两张车票收进蓝色书包的外侧口袋。','沈星将两张车票放入了蓝色书包的外侧口袋'],
    ['陆离把仓库钥匙交给了沈星。','沈星从陆离手中接过仓库钥匙'],
    ['陆离把仓库钥匙交给了沈星。','陆离将仓库钥匙递给沈星'],
    ['小梁把借书卡归还给了林茵','小梁将借书卡还给林茵。'],
    ['向南把红信封藏进壁炉','向南将红信封藏入了壁炉'],
    ['江辰从笔袋里拿出了一支铅笔','江辰从笔袋里取出一支铅笔'],
    ['小雪清晨抵达了东门','小雪清晨到达东门'],
    ['乔远告诉林木出发时间','乔远告知了林木出发时间'],
    ['两人约定六点在门口见面','两人约好了六点在门口见面'],
    ['张铎捡起地上的粉笔','张铎拾起了地上的粉笔'],
    ['阿棠打开了储藏室的大门','阿棠开启储藏室的大门'],
    ['小梁关上了画室的南窗','小梁关闭画室的南窗'],
];
const unsafe = [
    [0, '沈星将三张车票放入了蓝色书包的外侧口袋'],
    [0, '沈星将两张车票放入了蓝色书包的内侧口袋'],
    [0, '沈星将两张车票藏进蓝色书包的外侧口袋'],
    [0, '沈星将两张车票放入了蓝色书包的外侧口袋，随后丢了书包。'],
    [1, '沈星将仓库钥匙递给陆离'], [1, '陆离把仓库钥匙交给了沈阳'],
    [1, '陆离没把仓库钥匙递给沈星'], [1, '据说陆离将仓库钥匙交给沈星'],
    [1, '陆离可能把仓库钥匙交给了沈星。'], [1, '陆离把仓库钥匙转交给了沈星。'],
    [1, '陆离把仓库钥匙还给了沈星。'], [1, '陆离把仓库钥匙交给了沈星？'],
    [1, '陆离把仓库钥匙交给了沈星，沈星没有收。'], [1, '陆离又把仓库钥匙交给了沈星'],
    [1, '陆离把仓库钥匙交给了沈星的妹妹'], [1, '沈星从陆离手中接过备用钥匙'],
    [6, '小雪傍晚到达东门'], [6, '小雪清晨离开东门'], [8, '两人约好七点在门口见面'],
    [8, '两人取消了六点在门口见面的约定'], [10, '阿棠关上了储藏室的大门'],
];

// Drive the actual finalizer, with real fact references. Keep recent prose intact.
async function finalize(source, candidate, duplicate, {floor = 3, recent = false, label = '共同目击', secret = false, hearsay = false} = {}) {
    const g = new LongTermEpistemicGraph(null);
    await add(g, 3, 'evt', [{id:'source', content:source, isSecret:secret}]);
    if (hearsay) g.knowledgeEdges.get(npcId).get('source').sourceType = 'HEARSAY';
    const memory = '- [' + label + ' | id=' + g.facts.get('source').shortId + '] ' + source;
    const body = {role:'assistant', __taFloor:floor, __taHistoryCompacted:!recent,
        content:recent ? '<ta_zh>' + candidate + '</ta_zh>' : '<ta_record>【历史摘要】' + candidate + '</ta_record>'};
    const data = {type:'normal', messages:[{role:'system',content:'<ta_rule_haro_memory>规则</ta_rule_haro_memory>'},
        {role:'system',content:memory}, body, {role:'user',content:'继续'}]};
    const log = finalizeStoryContext(data, {items:[],budget:400}, memory, g);
    assert.equal(log.pruned, 0);
    assert.equal(log.duplicates, Number(duplicate && !recent), candidate);
    assert.equal(log.references, Number(duplicate && recent), candidate);
    assert.equal(data.messages.includes(body), recent || !duplicate);
    assert.equal(g.facts.get('source').content, source);
}
for (const [a,b] of pairs) {
    assert.ok(paraphraseKey(a));
    assert.equal(paraphraseKey(a), paraphraseKey(b));
    await finalize(a,b,true);
}
for (const [i,b] of unsafe) await finalize(pairs[i][0],b,false);
for (const config of [{floor:5},{secret:true},{hearsay:true},{label:'听某人转述'},{label:'旧状态'},{label:'推测'}]) {
    await finalize(...pairs[0],false,config);
}
await finalize(...pairs[0], true, {recent:true});
await finalize('小梁关上了南窗','小梁关闭南窗',false); // Retain very short summaries.
console.log('[PASS] 同楼近义摘要', pairs.length, '组，保护不同事实与来源', unsafe.length + 7, '组，正文引用 1 组');

const g = new LongTermEpistemicGraph(null);
const [a,b] = pairs[1];
await add(g,1,'both',[
    {id:'one',content:a},{id:'two',content:b},{id:'reverse',content:'沈星将仓库钥匙交给陆离'},
    {id:'private',content:b,isSecret:true},
].map(f => ({...f,entities:['仓库钥匙','沈星','陆离']})), [npcId,other]);
await add(g,2,'again',[{id:'repeat',content:b}]);
const ask = '仓库钥匙在谁手中？';
const result = await query(g,ask);
const ids = result.activeFacts.map(f => f.factId);
assert.equal(ids.filter(id => ['one','two'].includes(id)).length,1);
for (const id of ['reverse','private','repeat']) assert.ok(ids.includes(id));
assert.equal(g.facts.size,5);
assert.equal((await query(g,ask,{recallOptions:{mmr:false}})).activeFacts.length,5);
g.knowledgeEdges.get(other).delete('two');
assert.equal((await query(g,ask)).activeFacts.length,5);
console.log('[PASS] 主召回与扩展共享去重结果，保留不同楼层、知情人、私密范围与动作方向，未改动原图');
