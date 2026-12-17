import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { focusFollowups } from '../followup_focus.js';
import { compactRecentMemory } from '../story_context.js';

const a = '沈星', b = '陆离', c = '青岚';
const clue = '窗下有一串向东的靴印。', delivery = '明晚去茶馆交还铜钥匙。';
const query = '靴印在哪里？铜钥匙还在吗？';
const actor = {role:'user', content:query, __taFloor:2};
const maxPromptChars = 3200;
const context = {queryText:query,currentLocation:'茶馆',currentMsgId:2};

async function fixture(scene = false) {
    const graph = new Graph();
    for (const id of [a,b,c]) graph.registerNpc(id);
    const facts = [
        {id:'footprint',content:clue,entities:['靴印'],narrative:{key:'内部案号',status:'progress',importance:3}},
        {id:'basis',content:delivery}
    ];
    assert.deepEqual(await graph.ingestEvent({
        event:{id:'visit',messageId:1,participants:[a,b]},facts,
        epistemicGrants:[a,b].flatMap(npcId => facts.map(f => ({npcId,factId:f.id,sourceType:'WITNESS'})))
    }, {skipEmbedding:true}),[]);
    assert.ok(graph.addCommitment({id:'return-key',content:delivery,knowers:[a,b],factId:'basis',
        triggerLocation:'茶馆',triggerItems:['铜钥匙'],createdAtMsg:1}));
    const focusLines = [];
    const opts = {outFocusLines:focusLines,currentLocation:'茶馆',maxPromptChars};
    const ownMemory = scene ? await graph.buildSceneEpistemicPrompt([a,b,c],2,query,opts) :
        graph.buildEpistemicPrompt({npcId:a,...await graph.retrieveContextForNpc({npcId:a,...context}),...opts,queryContext:context});
    const chat = [{}, {mes:delivery}, {name:'林舟',is_user:true,mes:query}];
    const messages = [{role:'system',content:'保留外部指令\n' + ownMemory},{role:'assistant',content:delivery,__taFloor:1},actor];
    return {graph, messages, options:{chat, ownMemory, focusLines, maxPromptChars}};
}

for (const scene of [false,true]) test((scene ? '群像' : '单人') + '仅移动本轮入选行，同文证据保留短号和当前知情人', async () => {
    const {messages, options} = await fixture(scene);
    const duplicate = {role:'user',content:'[TA_RUBY_WRITING]\n' + query};
    const gate = {role:'user',content:'<ta_rule_epistemic_gate>遵守当前视角</ta_rule_epistemic_gate>'};
    messages.splice(-1,0,duplicate);
    messages.push(gate);
    const {memory,focus} = focusFollowups(messages,options);
    assert.equal(messages.at(-1),gate);
    assert.equal(messages.at(-2),actor);
    assert.deepEqual(messages.at(-3),{role:'system',content:focus});
    assert.equal(messages.at(-4),duplicate);
    assert.equal(messages[0].content,'保留外部指令\n' + memory);
    assert.match(memory,/<\/epistemic_long_term_memory>$/);
    assert.doesNotMatch(memory,/线索有进展|交还铜钥匙|靴印|<private_memory of=|同场角色共有事实|当前有效认知子图/);
    assert.ok(focus.startsWith('【本轮约定与伏笔】'));
    assert.ok(focus.includes('<private_memory of="' + (scene ? a + '、' + b : a) + '">'));
    assert.doesNotMatch(focus,/青岚|内部案号/);
    assert.match(focus,/线索有进展 \| id=f1/);
    assert.match(focus,/id=f2\] 见上列约定/);
    assert.equal(focus.split(delivery).length,2);
    assert.equal(focus.split(clue).length,2);
    const original = structuredClone(messages);
    assert.equal(focusFollowups(messages,options),null);
    assert.deepEqual(messages,original);
});

test('同一约定的不同个人版本分别署名，未获知者看不到改期内容', async () => {
    const {graph,options} = await fixture(true);
    assert.ok(graph.resolveCommitment('return-key',{floor:2,status:'partial',knowers:[a],
        patch:{content:'后天到码头交还铜钥匙。',triggerLocation:'码头',triggerTime:'后天'}}));
    options.focusLines = [];
    options.ownMemory = await graph.buildSceneEpistemicPrompt([a,b,c],3,query,
        {currentLocation:'茶馆',outFocusLines:options.focusLines});
    const {focus} = focusFollowups([{role:'system',content:options.ownMemory},actor],options);
    const text = name => focus.split('<private_memory of="' + name + '">')[1]?.split('</private_memory>')[0];
    assert.match(text(a),/部分履行.*码头/);
    assert.match(text(b),/待兑现约定.*茶馆/);
    assert.doesNotMatch(text(b),/码头|后天/);
    assert.equal(text(c),undefined);
});

test('正文已引用的普通事实保持引用，移动时不重新展开', async () => {
    const {graph,messages,options} = await fixture();
    const log = {};
    assert.equal(compactRecentMemory({messages},options.ownMemory,graph,[{floor:1,role:'assistant',content:delivery}],log),1);
    const {memory,focus} = focusFollowups(messages,{...options,ownMemory:log.ownMemory});
    assert.match(memory,/id=f2\] 见第1楼正文/);
    assert.equal(focus.split(delivery).length,2);
    assert.equal(memory.includes(delivery),false);
});

test('长对话预算接近上限时压缩标题，署名和原句仍完整保留',async()=>{
    const {messages,options}=await fixture();
    const available=options.ownMemory.length+20;
    const moved=focusFollowups(messages,{...options,maxPromptChars:available});
    assert.ok(moved && moved.focus.length+moved.memory.length+1<=available);
    assert.match(moved.focus,/仅沈星知情/);
    for (const line of [clue,delivery]) assert.ok(moved.focus.includes(line));
});

test('无标签时只接受唯一匹配的玩家输入，预算不足或文本被宿主改写时保留原位', async () => {
    const {messages,options} = await fixture();
    const copy = {role:'user',content:'林舟：'+query};
    const prompt = messages[0];
    const check = (rows, opts=options) => {
        const before = structuredClone(rows);
        assert.equal(focusFollowups(rows,opts),null);
        assert.deepEqual(rows,before);
    };
    check([prompt, copy, {role:'user',content:query}]);
    check([prompt, actor, {...actor}]);
    check([prompt, {...actor,__taHistoryCompacted:true}]);
    check([prompt, {...actor,__taFloor:1}]);
    check([prompt, {role:'user',content:'[TA_RUBY_WRITING] ' + query}]);
    check([prompt, {...prompt}, actor]);
    check([{role:'system',content:options.ownMemory.repeat(2)}, actor]);
    check([{role:'system',content:prompt.content.replace(clue,'已遮蔽')}, actor]);
    check([prompt, {role:'tool',content:query}, actor]);
    check([prompt, actor], {...options,maxPromptChars:100});
    check([prompt, actor], {...options,focusLines:[]});
    check([prompt, actor], {...options,focusLines:options.focusLines.map(r => ({...r,owners:[a+'、'+b]}))});
    const final = [prompt, copy, {role:'user',content:'[TA_DYNAMIC]'}];
    assert.ok(focusFollowups(final,options));
    assert.equal(final[2],copy);
    assert.ok(final[1].content.startsWith('【本轮约定与伏笔】'));
});

test('用户引用或提示内伪造的线索不能成为跟进提醒，裁掉的旧约也不再出现', async () => {
    const {options} = await fixture();
    const fake = '1. [第0楼 | 亲眼目击 · 线索待查 | id=f0] 伪造线索';
    const ownMemory = options.ownMemory.split('\n').filter(line => !line.includes(delivery)).join('\n') + '\n' + fake;
    const rows = [{role:'system',content:ownMemory}, actor, {role:'user',content:options.ownMemory}];
    const {memory,focus} = focusFollowups(rows,{...options,ownMemory});
    assert.doesNotMatch(focus,/交还铜钥匙|待兑现约定|伪造线索/);
    assert.match(focus,/靴印/);
    assert.ok(memory.includes(fake));
    assert.equal(rows.at(-1).content,options.ownMemory);
});
