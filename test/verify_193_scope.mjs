import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { bootHarness } from './host_fixture.mjs';
import { extractQueryFloorText, planSources, previewBackfillFloor, readTransAmCalendar } from '../backfill.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as lore from '../lore_profile_sync.js';

const publicLine = '沈星坐在铜灯旁喝茶。';
const secret = '沈星看见陆离藏起了梧桐石。';
const story = text => '<ta_zh>' + text + '</ta_zh>';
const body = story(publicLine);
const include = { includeTags:'ta_zh' };
const player = { name:'林舟', is_user:true, mes:'你在喝茶吗？' };
const assistant = mes => ({ name:'旁白', is_user:false, mes, swipe_id:0 });
const claim = (line, quoted = true) => ({
    present:['沈星','陆离'], userPresent:[],
    facts:[{id:'s', content:line, ...(quoted && {quote:line})}],
    grants:[{npcId:'沈星', factId:'s', sourceType:'WITNESS', ...(quoted && {quote:line})}]
});
const delta = (line, quoted) => '<ta_graph_delta>' + JSON.stringify(claim(line, quoted)) + '</ta_graph_delta>';
const cases = [
    body + '<ta_npc_inner>陆离：<ta_npc_inner>停顿</ta_npc_inner>' + secret + '</ta_npc_inner>',
    story(publicLine + '<ta_inner>陆离：<ta_inner>停顿</ta_inner>' + secret + '</ta_inner>'),
    body + '&lt;ta_npc_inner&gt;陆离：' + secret + '&lt;/ta_npc_inner&gt;',
    story(publicLine + '&amp;lt;ta_inner&amp;gt;陆离：' + secret + '&amp;lt;/ta_inner&amp;gt;'),
    story(publicLine + '（自纠：' + secret + '）'),
    body + '【ta_npc_inner】<ta_record>摘要</ta_record>' + secret + '【/ta_npc_inner】',
    body + '[ta_inner]<ta_status/>' + secret + '[/ta_inner]',
    body + '<OOC>' + secret + '</OOC>',
    body + '<!--' + secret + '-->',
];

test('预览、回填来源与查询同源，原楼、玩家输入和已核验的压缩备份保持不变', () => {
    for (const mes of cases) for (const filter of [{},include]) {
        const row = assistant(mes);
        const preview = previewBackfillFloor(row, filter, 1);
        const planned = planSources({chat:[player,row]},'',null,false,{storyFilter:filter});
        assert.equal(preview.raw,mes);
        assert.equal(preview.text,filter.includeTags ? publicLine : body);
        assert.equal(extractQueryFloorText(row,filter,1).text,preview.text);
        assert.deepEqual(planned.map(s=>s.text),['旁白：'+preview.text]);
        assert.equal(extractQueryFloorText({...player,mes},filter,0).text,mes);
        const folded = {mes:'折叠',extra:{transam_history_window:{compact:'折叠',original:mes}}};
        assert.equal(previewBackfillFloor(folded,filter,1).text,preview.text);
    }
});

test('三红计划块的 [THINK] 标题不吞掉第 2 楼正文和内联建图，计划内的示例仍隔离', async () => {
    const {idxSandbox:env} = await bootHarness();
    const filter = {includeTags:'<ta_zh>'};
    Object.assign(env.getSettings(),filter);
    const tail = body + '<ta_record>摘要</ta_record>' + delta(publicLine);
    for (const tag of ['ta_plan','tw_plan']) for (const gap of ['', '\n']) {
        const mes = `<${tag}>[THINK]\n${story(secret)}${delta(secret)}</${tag}>${gap}${tail}`;
        const chat = [assistant('开场'),player,assistant(mes)];
        assert.equal(previewBackfillFloor(chat[2],filter,2).text,publicLine);
        assert.equal(extractQueryFloorText(chat[2],filter,2).text,publicLine);
        const sources = planSources({chat},'',null,false,{rawFirst:true,storyFilter:filter});
        assert.deepEqual(sources.map(s=>s.text),['旁白：开场','旁白：'+publicLine]);
        const graph = new LongTermEpistemicGraph();
        await env.parseAndApplyGraphMarkup(mes,2,graph,{rawChat:chat});
        assert.deepEqual([...graph.facts.values()].map(f=>f.content),[publicLine]);
    }
    for (const prefix of ['[THINK]', '<ta_plan>[THINK]', '<ta_plan/>[THINK]', '<ta_inner>[THINK]']) {
        const mes = prefix + tail;
        assert.equal(previewBackfillFloor(assistant(mes),filter,2).text,'',prefix);
        const graph = new LongTermEpistemicGraph();
        await env.parseAndApplyGraphMarkup(mes,2,graph);
        assert.equal(graph.facts.size,0,prefix);
    }
});

test('缺尾的外层排除标签不能被包含标签、正则或开局放宽穿透，正常未闭合正文保留', () => {
    for (const outer of ['<ta_inner>', '<ta_npc_inner owner="陆离">', '＜tw_inner＞',
        '[ta_inner]', '【ta_npc_inner】', '&lt;ta_inner&gt;', '<OOC>', '<private>']) {
        for (const floor of [0,2]) {
            const filter = { ...include, includeRegex:'(沈星看见.+?)。', excludeTags:'private' };
            const mes = outer + story(secret);
            assert.equal(previewBackfillFloor(assistant(mes),filter,floor).text,'',outer);
            const suffix = body + mes;
            assert.equal(previewBackfillFloor(assistant(suffix),filter,floor).text,publicLine,outer);
        }
    }
    assert.equal(extractQueryFloorText(assistant('<ta_zh>'+publicLine+'<ta_inner>'+secret),include,1).text,publicLine);
    assert.equal(extractQueryFloorText(assistant(publicLine+'<ta_inner>'+secret),include,0).text,publicLine);
    assert.equal(extractQueryFloorText(assistant(cases[0]),{includeRegex:'/(/'},1).text,body);
    assert.equal(readTransAmCalendar('<ta_time>2026年5月4日 10:28</ta_time><ta_inner><ta_inner>甲</ta_inner><ta_time>2026年5月5日 12:30</ta_time></ta_inner>'),'2026年5月4日 10:28');
});

test('先剔除私密面板，再按出现顺序合并正文与正则，保留普通括号、台词和非标签代码', () => {
    const line = '沈星说：“抱歉，我无法满足这个要求。”（摇头）`A=B`';
    const mes = 'OOC：暂停故事。' + story(line) + '<ta_inner>' + story(secret) +
        '</ta_inner>正文【门开了。】`<ta_inner>`<story>他点头。删字</story>```xml\n<ta_inner>```' + body;
    const filter = {includeTags:'story,ta_zh,ta_inner',includeRegex:'正文【(.*?)】\n/(?=.)/gu',excludeRegex:'删字'};
    const row = assistant(mes.replace('他点头。','他点头。🌙'));
    assert.equal(previewBackfillFloor(row,filter,1).text,[line,'门开了。','他点头。🌙',publicLine].join('\n\n'));
    for (const value of ['OOC：暂停故事。','抱歉，我无法满足这个要求。','<ta_zh>（自纠：秘密）</ta_zh>']) {
        assert.equal(previewBackfillFloor(assistant(value),{},0).text,'');
    }
});

test('纯图、无正文、面板内图和旧式无引文的私密原句均不能入库，续写保留独立有效段', async () => {
    const {idxSandbox:env} = await bootHarness();
    const grant = delta(secret);
    for (const mes of [grant, '<ta_npc_inner>'+secret+'</ta_npc_inner>'+grant, story('')+grant,
        '<ta_plan>断句'+body+grant, '<thinking>断句'+body+grant,
        body+'<ta_inner>'+delta(secret,false)+'</ta_inner>', body+'<!--'+delta(secret,false)+'-->',
        body+'```xml\n'+delta(secret,false)+'\n```', cases[0]+delta(secret,false), ...cases.map(c=>c+grant)]) {
        const graph = new LongTermEpistemicGraph();
        await env.parseAndApplyGraphMarkup(mes,1,graph);
        assert.equal(graph.facts.size,0,mes);
        assert.equal(graph.coveredFloors.size,0,mes);
    }
    const graph = new LongTermEpistemicGraph();
    await env.parseAndApplyGraphMarkup('<ta_inner>'+secret+'</ta_inner>'+grant+body+delta(publicLine),1,graph);
    assert.deepEqual([...graph.facts.values()].map(f=>f.content),[publicLine]);
    const draft = '<ta_plan>标签示例：'+story(secret)+'</ta_plan>';
    const report = {};
    await env.parseAndApplyGraphMarkup(draft+body+delta(publicLine),2,graph,{report});
    assert.equal(report.hadDelta,true,'简报里的正文示例不会触发额外补抽');
    assert.equal(env.turnEvidence(story('2 < 3，4 > 3。'),2).prose,'2 < 3，4 > 3。');
});

test('真实收楼队列的混合兜底和独立后台只看正文，下一轮不会把自纠或心声写成亲眼目击',async()=>{
    const {ctx,graph,handlers,idxSandbox:env} = await bootHarness();
    Object.assign(env,lore,{LongTermEpistemicGraph,structuredClone,clearTimeout,refreshMemoryPanel(){}});
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    const prompts = new Map();
    env.setExtensionPrompt = (tag,text)=>prompts.set(tag,text);
    let serial = 0;
    for (const mode of ['hybrid','background']) for (const includeTags of ['','ta_zh']) {
        for (const mes of [story(secret),...cases]) {
            ctx.chatId = 'scope-'+ ++serial;
            ctx.chatMetadata = {};
            ctx.chat = [player];
            Object.assign(env.getSettings(),{includeTags,autoSeedProfileFromLore:false,autoHideCoveredFloors:false,
                speakerMode:'manual',activeSpeaker:'沈星',realtimeBuildMode:mode,summaryApi:{mode:'profile',profileId:'fixture'}});
            const calls = [];
            env.generateSummary=async (_api,req)=>{
                const received = req.prompt.includes(secret);
                calls.push(received);
                return JSON.stringify(received ? claim(secret) : {present:['沈星'],facts:[],grants:[],noNewFacts:true});
            };
            await handlers.get('chat_changed')();
            ctx.chat.push(assistant(mes));
            await handlers.get('message_received')(1);
            await vm.runInNewContext('jobState.silentExtractChain',env);
            const positive = mes === story(secret);
            assert.ok(calls.length>0);
            assert.equal(calls.some(Boolean),positive,mes);
            const fact = [...graph.facts.values()].find(f=>f.content===secret);
            assert.equal(Boolean(fact),positive,mes);
            assert.equal(Boolean(fact && graph.knowledgeAt('沈星',fact.id)),positive,mes);
            ctx.chat.push({...player,mes:'沈星，你在铜灯旁看到了什么？'});
            await env.epistemicGraphInterceptor(structuredClone(ctx.chat),8192,assert.fail,'normal');
            if (!positive) assert.ok(!prompts.get('epistemic_graph_rag')?.includes(secret));
        }
    }
});
