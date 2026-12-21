import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {buildDisplayHideRegexScript as display,displayRegexHealth,ensureDisplayHideRegex} from '../display_regex.js';
import {GRAPH_STRIP_RE, GRAPH_BLOCKS_RE, normalizeGraphMarkup} from '../transam_bridge.js';
import {extractAssistantStoryText,visibleGraphMarkup,planSources,previewBackfillFloor,floorStamp,extractQueryFloorText} from '../backfill.js';
import {readTurnDeltas} from '../graph_ingest.js';

const original=/\s*(?:<ta_graph_delta\b[^>]*>[\s\S]*?(?:<\/ta_graph_delta\s*>|$)|<graph_op\b[^>]*>[\s\S]*?(?:<\/graph_op\s*>|$))/gi.toString();
const previous=/\s*<(?:(?:ta|tw(?:[a-z0-9]{2,4})?)_graph_delta(?=[\s/>])[^<>]*?(?:\/>|>[\s\S]*?(?:<\/(?:ta|tw(?:[a-z0-9]{2,4})?)_graph_delta\s*>|$))|graph_op(?=[\s/>])[^<>]*?(?:\/>|>[\s\S]*?(?:<\/graph_op\s*>|$)))/gi.toString();
const compiled=display().findRegex;
const hide=new RegExp(compiled.slice(1,compiled.lastIndexOf('/')),compiled.slice(compiled.lastIndexOf('/')+1));
const filter={includeTags:'<ta_zh>'};
const quote='沈星独自在北街买了一张票。';
const story='<ta_zh>'+quote+'</ta_zh>';
const tail='<ta_zh>下一段。</ta_zh>';
const player={is_user:true,mes:'买票。',name:'林舟'};
const row=mes=>({is_user:false,name:'沈星',mes,swipe_id:0});
const payload=JSON.stringify({present:['沈星'],trackedNpcs:['沈星'],facts:[{id:'a',content:quote,entities:['沈星'],keywords:['唯一标识']}],
    grants:[{npcId:'沈星',factId:'a',sourceType:'ACTOR',quote}]});
const formats=[['<','>'],['<<','>>'],['＜','＞'],['&lt;','&gt;'],['&amp;lt;','&amp;gt;'],['&#60;','&#62;'],['&#x3c;','&#x3e;']];
const tag=(p,content,[l,r])=>l+p+r+content+l+'/'+p+r;

test('旧版规则识别后原位更新，精确副本停用，自定义作用域、表达式和禁用偏好保留',()=>{
    const foreign={extensionSettings:{regex:{custom:true}}};
    assert.equal(ensureDisplayHideRegex(foreign),false);
    assert.equal(displayRegexHealth(foreign).state,'unavailable');
    assert.equal(foreign.extensionSettings.regex.custom,true);
    const current=display();
    const duplicate={...current,id:'copy',findRegex:original};
    const custom={...duplicate,id:'custom',promptOnly:true,markdownOnly:false};
    const renamed={...current,scriptName:'我的图谱过滤',findRegex:previous};
    const ctx={extensionSettings:{regex:[duplicate,custom,renamed]}};
    const before=structuredClone(custom);
    assert.equal(displayRegexHealth(ctx).state,'old');
    assert.equal(ensureDisplayHideRegex(ctx),true);
    assert.equal(ctx.extensionSettings.regex[2].scriptName,renamed.scriptName);
    assert.equal(ctx.extensionSettings.regex[2].findRegex,current.findRegex);
    assert.equal(duplicate.disabled,true);
    assert.deepEqual(custom,before);
    assert.deepEqual(displayRegexHealth(ctx),{state:'ok',active:0,paused:1,conflicts:1});
    assert.equal(ensureDisplayHideRegex(ctx),false);
    const off={...renamed,disabled:true};
    ctx.extensionSettings.regex=[off];
    ensureDisplayHideRegex(ctx);
    assert.equal(displayRegexHealth(ctx).state,'disabled');
    ensureDisplayHideRegex(ctx,{enable:true});
    assert.equal(displayRegexHealth(ctx).state,'ok');
    for(const disabled of [true,false]) {
        const custom={...current,findRegex:'/strict_custom/g',disabled};
        ctx.extensionSettings.regex=[custom];
        assert.equal(ensureDisplayHideRegex(ctx),false);
        assert.equal(displayRegexHealth(ctx).state,'changed');
        assert.equal(ctx.extensionSettings.regex[0],custom);
    }
    ctx.extensionSettings.disabledExtensions=['regex'];
    assert.equal(displayRegexHealth(ctx).state,'off');
});

test('七种标签写法的显示、查询、正文提取、选楼预览与回填一致，用户输入不处理',()=>{
    for (const prefix of ['ta','tw','tw7x','tw0zq1']) for(const pair of formats) {
        const block=tag(prefix+'_graph_delta',payload,pair);
        const op=tag('graph_op','{"type":"TELL"}',pair);
        const text=story+block+op+tail;
        const reply=row(text), stamp=floorStamp(reply);
        assert.equal(text.replace(hide,''),story+tail);
        assert.equal(text.replace(GRAPH_STRIP_RE,''),story+tail);
        assert.equal(text.match(GRAPH_BLOCKS_RE).length,2);
        const extracted=quote+'\n\n下一段。';
        assert.equal(extractAssistantStoryText(text,filter,1).text,extracted);
        assert.equal(previewBackfillFloor(reply,filter,1).text,extracted);
        assert.equal(extractQueryFloorText(reply,filter,1).text,extracted);
        assert.equal(extractQueryFloorText({...player,mes:text},filter,1).text,text);
        const units=planSources({chat:[player,reply]},'',null,false,{storyFilter:filter});
        assert.equal(units.length,1);
        assert.equal(units[0].text,'沈星：'+extracted);
        const delta=readTurnDeltas(visibleGraphMarkup(story+block,filter));
        assert.equal(delta.partial,false);
        assert.equal(delta.parts[0].payload.facts[0].content,quote);
        assert.equal(floorStamp(reply),stamp);
    }
});

test('流式 JSON 被截断后保护下一段，引用中的正文标签不能成为新证据',()=>{
    for(const fragment of ['{"facts":[','{"facts":"截断','未闭合','{"facts":[]}','{"facts":"截断\\']) {
        const text=story+'<ta_graph_delta>'+fragment+tail;
        assert.equal(text.replace(hide,''),story+tail);
        assert.equal(previewBackfillFloor(row(text),filter,1).text,quote+'\n\n下一段。');
        assert.ok(readTurnDeltas(visibleGraphMarkup(text,filter)).partial);
    }
    const json=JSON.stringify({facts:[{id:'a',content:'内部<ta_zh>只在数据块中</ta_zh>以及“原话”与 &lt; 等。'}]});
    const complete=tag('ta_graph_delta',json,formats[3]);
    assert.equal((story+complete+tail).replace(hide,''),story+tail);
    assert.equal(normalizeGraphMarkup(complete),tag('ta_graph_delta',json,formats[0]));
    assert.equal((story+'<tw0zq1_graph_delta/>'+tail).replace(hide,''),story+tail);
    assert.equal((story+'<ta_graph_delta>内容</tw_graph_delta>'+tail).replace(hide,''),story+tail);
    assert.equal((story+'<ta_graph_delta_notes>说明</ta_graph_delta_notes>'+tail).replace(hide,''),
        story+'<ta_graph_delta_notes>说明</ta_graph_delta_notes>'+tail);
});

test('畸变标签的图谱可正常入图，原楼不变，提示正则不影响原文，私密和代码示例不执行',async()=>{
    for(const pair of formats) {
        const block=tag('tw0zq1_graph_delta',payload,pair);
        const raw=story+block;
        const chat=[player,row(raw)];
        const {idxSandbox:e,graph:g,handlers}=await bootHarness({chat});
        Object.assign(e.getSettings(),{...filter,realtimeBuildMode:'inline',autoSeedProfileFromLore:false,autoHideCoveredFloors:false});
        const report={};
        await e.parseAndApplyGraphMarkup(raw,1,g,{report,rawChat:chat,stamp:floorStamp(chat[1])});
        assert.equal(g.facts.size,1);
        assert.equal(g.knowledgeEdges.get('沈星').size,1);
        assert.equal(report.hadDelta,true);
        const apply=handlers.get('chat_completion_settings_ready');
        const data={type:'quiet',messages:[{role:'assistant',content:raw+tail},{role:'user',content:raw}]};
        await apply(data);
        assert.equal(data.messages[0].content,story+tail);
        assert.equal(data.messages[1].content,raw);
        assert.equal(chat[1].mes,raw);
        for(const sample of ['<ta_plan>'+block+'</ta_plan>','<ta_npc_inner>'+block+'</ta_npc_inner>',
            '```json\n'+block+'\n```','<!--'+block+'-->','<ta_plan>[THINK]\n'+block]) {
            assert.equal(readTurnDeltas(visibleGraphMarkup(story+sample,filter)).parts.length,0,sample.slice(0,25));
        }
    }
});

test('动态前缀的续写保持同一坐标，转述只属于紧邻的段落，JSON 内的示例不执行',async()=>{
    const part=(line,n)=>{
        const data={...JSON.parse(payload),present:['沈星','陆离'],trackedNpcs:['沈星','陆离'],
            example:'<graph_op>示例</graph_op> 与 <tw0zq1_zh>字面值</tw0zq1_zh>'};
        data.facts[0].content=data.grants[0].quote=line;
        const op=JSON.stringify({type:'TELL',from:'沈星',to:'陆离',factId:'a',text:line});
        return '<tw0zq1_zh>'+line+'</tw0zq1_zh>'+tag('tw0zq1_graph_delta',JSON.stringify(data),formats[n])+tag('graph_op',op,formats[n]);
    };
    const next='沈星在南街取回了青铜钥匙。';
    const raw=part(quote,0)+part(next,3);
    const cleaned=visibleGraphMarkup(raw,filter);
    const parsed=readTurnDeltas(cleaned);
    assert.equal(parsed.parts.length,2);
    for (const part of parsed.parts) {
        assert.ok(cleaned.startsWith('<graph_op>',part.end));
        assert.match(part.payload.example,/<tw0zq1_zh>字面值/);
    }
    assert.equal(parsed.operations.length,2);
    const chat=[player,row(raw)];
    const {idxSandbox:e,graph:g}=await bootHarness({chat});
    Object.assign(e.getSettings(),{...filter,realtimeBuildMode:'inline',autoSeedProfileFromLore:false,autoHideCoveredFloors:false});
    const report={};
    await e.parseAndApplyGraphMarkup(raw,1,g,{report,rawChat:chat,stamp:floorStamp(chat[1])});
    assert.deepEqual(Array.from(report.tells || [],t=>g.facts.get(t.factId)?.content),[quote,next]);
    assert.equal(chat[1].mes,raw);
});
