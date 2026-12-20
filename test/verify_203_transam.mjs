import {patchScopedWorkflow} from '../transam_scoped.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph} from '../long_term_graph_rag.js';
import {analysisSnapshot} from '../analysis_snapshot.js';
import {restoreTransAmLabels} from '../transam_bridge.js';
import {DISPLAY_HIDE_FIND_REGEX} from '../display_regex.js';
import {extractAssistantStoryText, extractQueryFloorText, previewBackfillFloor, planSources,
    readTransAmCalendar, floorStamp, replyStatus} from '../backfill.js';
import {patchTierGate,upgradeHistoryFile} from '../transam_history.js';
import {patchTransAmPreset} from '../tools/transam_bridge_patch.mjs';
import {reviseHaroRule} from '../transam_prompts.js';

const prefixes = ['ta', 'tw', 'tw7x', 'twe3g', 'tw0zq1'];
const assistant = mes => ({name:'旁白',mes,is_user:false,swipe_id:0});
const player = {is_user:true,name:'林舟',mes:'去渡口。'};
const content = '北港即日起全面停航。';
const secret = '漏出的秘密';
const payload = text => JSON.stringify({
    present:['沈星'], trackedNpcs:['沈星'], grants:[],
    facts:[{id:'port',content:text,quote:text,entities:['北港']}]
});
function example(prefix, graphPrefix = prefix) {
    const tag = (id, text, p = prefix) => '<'+p+'_'+id+'>'+text+'</'+p+'_'+id+'>';
    return tag('plan','[THINK]\n'+tag('zh',secret)+tag('graph_delta',payload(secret),graphPrefix))+
        tag('zh', content+tag('npc_inner',secret)) + tag('record',secret) +
        tag('graph_delta',payload(content),graphPrefix);
}

test('正文筛选、回填、楼层预览和召回使用同一份正文，排除计划示例并保留原消息指纹',()=>{
    for (const prefix of prefixes) {
        const raw = example(prefix);
        const row = assistant(raw);
        const stamp = floorStamp(row);
        for (const includeTags of ['<ta_zh>', 'tw_zh', '<'+prefix+'_zh>', 'ta_zh,tw_zh']) {
            const filter = {includeTags};
            const preview = previewBackfillFloor(row,filter,2);
            assert.equal(preview.raw,raw);
            assert.equal(preview.text,content,prefix+' / '+includeTags);
            assert.equal(extractQueryFloorText(row,filter,2).text,content);
            const sources=planSources({chat:[player,row]},'',null,false,{rawFirst:true,storyFilter:filter});
            assert.deepEqual(sources.map(s=>s.text),['旁白：'+content]);
            const folded={...row,mes:'已折叠',extra:{transam_history_window:{compact:'已折叠',original:raw}}};
            assert.equal(previewBackfillFloor(folded,filter,2).text,content);
            assert.equal(extractQueryFloorText({...player,mes:raw},filter,2).text,raw);
        }
        assert.equal(row.mes,raw);
        assert.equal(floorStamp(row),stamp);
        assert.equal(readTransAmCalendar('<'+prefix+'_time>周五 13:20</'+prefix+'_time>'), '周五 13:20');
        assert.equal(extractAssistantStoryText(raw,{excludeTags:'tw_zh'},2).text,'');
        assert.equal(extractAssistantStoryText('`<'+prefix+'_zh>示例</'+prefix+'_zh>`'+raw,{includeTags:'ta_zh'},2).text,content);
    }
    const unknown = '<tw_plugin>x</tw_plugin><tw1_zh>y</tw1_zh><tw12345_zh>z</tw12345_zh>';
    assert.equal(restoreTransAmLabels(unknown),unknown);
    assert.equal(extractAssistantStoryText(unknown,{includeTags:'ta_zh'},2).status,'include_miss');
});

test('旧正则里的字面标签能继续匹配，保留命名捕获、排除规则和用户原设置',()=>{
    const rule = Object.freeze({
        includeRegex: '/<tw_zh\\b[^>]*>(?<tw_zh>[\\s\\S]*?)<\\/tw_zh>/gi',
        excludeRegex: '<tw_speech_src>[\\s\\S]*?</tw_speech_src>'
    });
    for (const prefix of prefixes) {
        const text = '<tw_zh lang="zh">雨停了。<tw_speech_src>旧译文</tw_speech_src></tw_zh>'.replaceAll('tw_',prefix+'_');
        const result = extractAssistantStoryText(text,rule,2);
        assert.equal(result.text,'雨停了。',prefix);
        assert.equal(result.segmentCount,1);
    }
    assert.equal(extractAssistantStoryText('<tw_demo>其他</tw_demo>',{includeRegex:'<tw_demo>(.*)</tw_demo>'},2).text,'其他');
});

test('显示与多段历史清洗隐藏完整和中断的增量，保留图片、用户原话和续写目标', async()=>{
    const end = DISPLAY_HIDE_FIND_REGEX.lastIndexOf('/');
    const hidden = new RegExp(DISPLAY_HIDE_FIND_REGEX.slice(1,end), DISPLAY_HIDE_FIND_REGEX.slice(end+1));
    const {handlers} = await bootHarness({chat:[player,assistant('你好')]});
    const apply = handlers.get('chat_completion_settings_ready');
    for (const prefix of prefixes) {
        const head = '<'+prefix+'_graph_delta a="1">';
        const graph = head+secret+'</'+prefix+'_graph_delta>';
        const text = '正文\n'+graph+'后文<graph_op>操作</graph_op>';
        assert.equal(text.replace(hidden,''),'正文后文');
        assert.equal(('正文'+head+'{"facts":[').replace(hidden,''),'正文');
        assert.equal(('正文<'+prefix+'_graph_delta/>后文').replace(hidden,''),'正文后文');
        const image = {type:'image_url',image_url:{url:'fixture'}};
        const data={type:'quiet',messages:[
            {role:'assistant',content:[{type:'text',text:text.slice(0,10)},image,{type:'text',text:text.slice(10)}]},
            {role:'user',content:text}]};
        await apply(data);
        assert.equal(data.messages[0].content.map(p=>p.text || '').join(''),'正文后文');
        assert.ok(data.messages[0].content.includes(image));
        assert.equal(data.messages[1].content,text);
        const cont={type:'continue',messages:[{role:'assistant',content:text},{role:'assistant',content:'正文'+head+'{'}]};
        await apply(cont);
        assert.doesNotMatch(cont.messages[0].content,/graph_delta|graph_op/);
        assert.match(cont.messages[1].content,/graph_delta/);
    }
    const unrelated = '<tw_custom>1</tw_custom><tw_graph_delta_notes>2</tw_graph_delta_notes>';
    assert.equal(unrelated.replace(hidden,''),unrelated);
});

test('混合标签入图、续写判断与删楼重建只处理当前分支，一楼只保留一条事实',async()=>{
    const h = await bootHarness({chatId:'aliases',chat:[assistant('开场'),player]});
    Object.assign(h.idxSandbox.getSettings(),{enabled:true,includeTags:'<ta_zh>',realtimeBuildMode:'inline',
        autoSeedProfileFromLore:false,autoHideCoveredFloors:false});
    for (const prefix of prefixes) {
        for(const graphPrefix of new Set(['ta',prefix])) {
            const row = assistant(example(prefix,graphPrefix));
            const rawChat = [...h.ctx.chat,row];
            const g = new LongTermEpistemicGraph();
            const stamp = floorStamp(row);
            const apply = () => h.idxSandbox.parseAndApplyGraphMarkup(row.mes,2,g,{rawChat,stamp});
            await apply(); await apply();
            assert.deepEqual([...g.facts.values()].map(f=>f.content),[content]);
            assert.ok(g.listNarratorCandidates()[0].automatic);
            assert.equal(g.buildNarratorBlock('北港',2,900).includes(secret),false);
            assert.equal(g.hasFactHolderAtFloor([...g.facts.keys()][0]),false);
            assert.equal(floorStamp(row),stamp);
        }
    }
    const row = assistant(example('tw04ab','tw'));
    h.ctx.chat.push(row);
    const rebuild = ()=>h.idxSandbox.reconcileFloors(h.ctx,true,2,{exact:false,deleted:[],firstDiffIdx:2});
    await rebuild();
    assert.deepEqual([...h.graph.facts.values()].map(f=>f.content),[content]);
    const event=[...h.graph.events.values()].find(ev=>ev.messageId===2);
    const append = {...row,mes:row.mes+'<tw_zh>续段</tw_zh>'};
    assert.equal(h.idxSandbox.staleRevision(event,append,{...event,stamp:floorStamp(append)},append.mes),false);
    h.ctx.chat[2] = assistant('<tw_zh>改选了另一条路线。</tw_zh>');
    await rebuild();
    assert.equal(h.graph.facts.size,0);
});

test('未核验图谱不作为公开分析原文，未能解码的增量仍提示提取不完整',()=>{
    for(const prefix of prefixes) {
        const chat = [player, assistant('<'+prefix+'_zh>正文</'+prefix+'_zh><'+prefix+'_graph_delta>{"facts":')];
        const context={chatId:'unverified',chat};
        const snap=analysisSnapshot({graph:new LongTermEpistemicGraph(),context,activeChat:context.chatId,enabled:true,busy:false,access:'public'},
            {chatId:context.chatId,toIndex:1});
        assert.deepEqual(snap.blockedIndices.sort(),[0,1]);
        assert.equal(replyStatus({chat,floors:new Set(),noFacts:new Set(),empty:new Set()},1),'partial');
    }
});

test('四个档位的联动约束、无固定规则的回退和纯后台模式不重复注入',async()=>{
    const h=await bootHarness({chat:[assistant('序幕'),player]});
    const prompts=new Map();
    const env=h.idxSandbox;
    env.setExtensionPrompt=(key,v)=>prompts.set(key,v);
    for (const tier of ['4H','HE','4N','4C']) for (const [mode,on] of [['hybrid',true],['inline',true],['inline',false],['background',false]]) {
        h.taBridgeObj.activeTier=tier;
        h.taBridgeObj.presetVersion='1.6.0.18';
        h.taBridgeObj.modules.haroMemory=on;
        Object.assign(env.getSettings(),{enabled:true,includeTags:'ta_zh',realtimeBuildMode:mode,
            autoSeedProfileFromLore:false,summaryApi:{mode:'profile',profileId:'test'}});
        await env.epistemicGraphInterceptor(structuredClone(h.ctx.chat),8192,()=>assert.fail('unexpected abort'),'normal');
        const build=prompts.get('epistemic_graph_rag_build')||'';
        if(mode==='background') assert.equal(build,'');
        else if(on) {
            assert.match(build,/HARO TURN CONSTRAINTS/);
            assert.match(build,/纯景物.*重复动作.*facts\[\]\.content.*完整原句.*勿虚构/);
            assert.doesNotMatch(build,/<ta_graph_delta>[^]*<\/ta_graph_delta>/);
        } else assert.match(build,/complete original sentence verbatim into facts\[\]\.content/);
    }
});


const oldGate = [
    'const isManagedTogglePromptId = id => {',
    "  if (!id || typeof id !== 'string') return false;",
    '  if (TA_NATIVE_MARKER_SET.has(id)) return false;',
    "  if (id.startsWith('ta-group-')) return false;",
    '  /* haro-bridge v1 P13k-managed-skip-haro */',
    "  if (id === 'ta-free-notice' || id === 'ta-use-guide' || id === 'ta-haro-memory') return false;",
    '  return true;',
    '};'
].join('\n');

test('分档修复只修改唯一的已知开关函数，保持换行、业务开关和用户定制',()=>{
    for (const source of [oldGate,oldGate.replaceAll('\n','\r\n')]) {
        const {source:next,ready}=patchTierGate(source);
        assert.ok(ready && next.includes('P36-haro-tier-gate'));
        const managed = vm.runInNewContext(next+'\nisManagedTogglePromptId',{TA_NATIVE_MARKER_SET:new Set(['main'])});
        assert.ok(managed('ta-writing-brief'));
        for(const id of ['main','ta-haro-memory','ta-4a-epistemic-gate','ta-use-guide'])assert.equal(managed(id),false);
        assert.deepEqual(patchTierGate(next),{source:next,ready:true});
        if (source.includes('\r\n')) assert.ok(!next.replaceAll('\r\n','').includes('\n'));
        for(const custom of ['',source+'\n'+source,source.replace('ta-use-guide','my-use-guide')])
            assert.deepEqual(patchTierGate(custom),{source:custom,ready:false});
    }
});

const originalFile=process.env.HARO_16018_SOURCE;
if (originalFile) test('原版 1.6.0.18-haro 只更新分档开关、联动等待与固定规则，面板与生成工具一致，二次执行零变化',async()=>{
    const raw=readFileSync(originalFile,'utf8').replace(/^\uFEFF/,'');
    const original=JSON.parse(raw);
    assert.equal(original.extensions.transam_console.presetVersion,'1.6.0.18');
    const migrated=await upgradeHistoryFile(raw);
    assert.equal(migrated.tierGateReady,true);
    assert.equal(migrated.tierGateChanged,true);
    assert.equal(migrated.promptsChanged,true);
    assert.deepEqual(migrated.safetyMissing,[]);
    const expected=structuredClone(original);
    const consoleRow=expected.extensions.tavern_helper.scripts[4];
    consoleRow.content=patchScopedWorkflow(patchTierGate(consoleRow.content).source);
    assert.equal(migrated.scopeReady,true);
    assert.equal(migrated.scopeChanged,true);
    assert.match(consoleRow.content,/Haro scoped archive v1/);
    assert.match(consoleRow.content,/Haro scoped analysis v1/);
    const getRule=p=>p.prompts.find(r=>r.identifier==='ta-haro-memory');
    const rule=getRule(expected);
    const old=rule.content;
    rule.content=reviseHaroRule(old,'1.6.0.18');
    assert.match(rule.content,/纯景物.*重复动作.*持续公共变化.*完整原句.*content/);
    assert.match(rule.content,/勿虚构知情人/);
    assert.ok(rule.content.length<=1559);
    assert.equal(reviseHaroRule(old,'1.5.1.16'),old);
    const compare=p=>assert.ok(JSON.stringify(p)===JSON.stringify(expected),'有超出两个目标字段的变化');
    compare(JSON.parse(migrated.json));
    const built=patchTransAmPreset(original);
    compare(built.preset);
    assert.ok(!built.report.warning);
    if(process.env.HARO_16018_PRESET) compare(JSON.parse(readFileSync(process.env.HARO_16018_PRESET,'utf8')));
    for(const script of built.preset.extensions.tavern_helper.scripts) new vm.Script(script.content);
    const again=await upgradeHistoryFile(migrated.json);
    assert.ok(again.tierGateReady&&!again.tierGateChanged&&!again.promptsChanged&&!again.historyChanged);
    assert.ok(again.json===migrated.json);
    assert.deepEqual(patchTransAmPreset(built.preset).report.applied,[]);
    const customWriter=structuredClone(original);
    const controller=customWriter.extensions.tavern_helper.scripts[4];
    controller.content=controller.content.replace('function graphBusy() {','function graphBusy() { /* customized */');
    const kept=await upgradeHistoryFile(JSON.stringify(customWriter));
    assert.equal(kept.scopeReady,false);
    assert.equal(kept.scopeChanged,false);
    const after=JSON.parse(kept.json).extensions.tavern_helper.scripts[4].content;
    assert.match(after,/customized/);
    assert.doesNotMatch(after,/Haro scoped (archive|analysis) v1/);
    const custom=structuredClone(original);
    custom.extensions.tavern_helper.scripts[4].content=custom.extensions.tavern_helper.scripts[4].content.replace(oldGate,oldGate.replace('ta-free-notice','author-notice'));
    getRule(custom).content=old.replace('原文事实短句','自定事实短句');
    const safe=await upgradeHistoryFile(JSON.stringify(custom));
    assert.equal(safe.tierGateReady,false);
    assert.ok(JSON.stringify(custom)===JSON.stringify(JSON.parse(safe.json)),'定制版必须原样保留');
});
