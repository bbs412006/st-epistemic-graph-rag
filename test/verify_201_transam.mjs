// HARO_AUTHOR_PRESET=/path/to/TRANS-AM-v2.1.0.2.json node --test test/verify_201_transam.mjs
// No external calls. Use a generated release when the author input is unavailable.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import vm from 'node:vm';
import fs from 'node:fs';
import {patchTransAmPreset} from '../tools/transam_bridge_patch.mjs';
import {upgradeHistoryFile} from '../transam_history.js';
import {extractAssistantStoryText,visibleGraphMarkup,floorStamp,extractTransAmTimeFromText} from '../backfill.js';
import {bootHarness} from './host_fixture.mjs';

const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const raw=process.env.HARO_AUTHOR_PRESET && read(process.env.HARO_AUTHOR_PRESET);
const file=process.env.HARO_2122_PRESET || process.env.HARO_2110_PRESET || process.env.HARO_2102_PRESET || process.env.HARO_16018_PRESET || process.env.HARO_15116_PRESET;
const merged=raw ? patchTransAmPreset(raw).preset : file && read(file);
const scripts=merged?.extensions.tavern_helper.scripts.map(s=>s.content);
const story='沈星收好船票。';
const saltMsg='<tw0zq1_plan>[THINK]\n秘密方案</tw0zq1_plan><tw0zq1_zh><tw0zq1_time>周五 13:20</tw0zq1_time>'+
    story+'<tw0zq1_inner>秘密心声</tw0zq1_inner></tw0zq1_zh><tw0zq1_record>小结</tw0zq1_record>';
const delta='<ta_graph_delta>'+JSON.stringify({present:['沈星'],facts:[{id:'a',content:story,quote:story}],
    grants:[{factId:'a',npcId:'沈星',sourceType:'ACTOR',quote:story}]})+'</ta_graph_delta>';
const only=merged ? test : (name,fn)=>{};
const fn=(index,name)=>{
    const indent=index===5?'    ':'';
    const re=new RegExp('^'+indent+'(?:async )?function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?^'+indent+'\\}', 'm');
    const source=scripts[index].match(re)?.[0];
    assert.ok(source,name);
    return source+'\n';
};
function compile(code,globals={}){
    return vm.runInNewContext(code,globals,{timeout:3000,contextCodeGeneration:{strings:false,wasm:false}});
}

test('动态前缀、相邻正文、盲抽和图谱的读取边界一致，不改变楼层指纹',async()=>{
    const row={mes:saltMsg+delta.replaceAll('ta_graph_delta','tw0zq1_graph_delta'),swipe_id:0,name:'沈星',is_user:false};
    const before=floorStamp(row);
    const filter={includeTags:'<ta_zh>'};
    const t=extractAssistantStoryText(row.mes,filter,2);
    assert.equal(t.matchedInclude,true);
    assert.ok(t.text.includes(story));
    assert.doesNotMatch(t.text,/秘密|小结|facts/);
    assert.equal(extractTransAmTimeFromText(row.mes),'周五 13:20');
    assert.equal(extractAssistantStoryText('<ta_dice_settled>未选项</ta_dice_settled>'+story+'<ta_roll_pool>R1=1</ta_roll_pool>').text,story);
    assert.ok(visibleGraphMarkup(row.mes,filter).includes(delta));
    assert.ok(!visibleGraphMarkup('<twab_plan>'+delta+'</twab_plan>',filter).includes(delta));
    const h=await bootHarness({chatId:'sample',chat:[{name:'林舟',mes:'收好了吗？',is_user:true}]});
    Object.assign(h.idxSandbox.getSettings(),filter,{enabled:true,autoSeedProfileFromLore:false,autoHideCoveredFloors:false});
    h.ctx.chat.push(row);
    await h.handlers.get('message_received')(1);
    await h.handlers.get('message_received')(1);
    assert.deepEqual([...h.graph.facts.values()].map(f=>f.content),[story]);
    assert.equal(floorStamp(row),before);
});

only('作者版升级和二次升级，原生抽签、历史窗口、归档、调度、正则和自定义脚本共存',async()=>{
    const ver=merged.extensions.transam_console.presetVersion;
    assert.ok(['1.5.1.16','1.6.0.9','1.6.0.18','2.1.0.2','2.1.1.0','2.1.2.2'].includes(ver),ver);
    assert.equal(scripts.length,6);
    for(const source of scripts)new vm.Script(source);
    assert.ok(scripts[0].includes('P26-public-recaps'));
    assert.ok(scripts[1].includes('P33-safe-continue'));
    assert.ok(!scripts.some(s=>s.includes('/* haro private draw */')));
    for(const key of ['P31-haro-followups','P32-haro-review','P33-haro-safe-archive','P35-haro-dice-migration'])
        assert.ok(scripts[4].includes(key),key);
    assert.equal(scripts[4].split('P34-haro-workflow').length,3);
    assert.ok(scripts[5].includes('P35-haro-native-dice'));
    const factory=merged.prompts.filter(p=>p.identifier==='ta-haro-memory');
    assert.equal(factory.length,1);
    assert.ok(factory[0].content.length<=1559);
    assert.match(factory[0].content,/profilePatches/);
    if (ver==='2.1.0.2' || ver==='2.1.1.0' || ver==='2.1.2.2') {
        assert.match(factory[0].content,/decision\|reveal\|transfer\|state\|relation\|plot/);
        assert.ok(scripts[4].includes("['quick', 'intimate', 'frontend', 'armor', 'summary', 'ruby'].includes(savedTab)"));
        assert.match(scripts[4],/Haro 2\.1 RUBY tabs/);
        assert.match(scripts[5],/is4NRelaxedLength/);
        if (raw) {
            const inherited = new Map(merged.prompts.map(row=>[row.identifier,row]));
            assert.equal(merged.prompts.length,raw.prompts.length+1);
            for (const row of raw.prompts) {
                if (!/^ta-(?:xp-|contrast-|tone-|power-|difficulty-|intimate-|char-climax|nsfw-)/.test(row.identifier)) continue;
                assert.deepEqual(inherited.get(row.identifier),row);
            }
            assert.equal(fn(4,'syncCustomXpPromptForTier').trim(),
                raw.extensions.tavern_helper.scripts[4].content.match(/^function syncCustomXpPromptForTier\([^\n]*\) \{[\s\S]*?^\}/m)[0]);
        }
    }
    for(const {order} of merged.prompt_order)assert.equal(order.filter(p=>p.identifier==='ta-haro-memory').length,1);
    if (raw) {
        if(file && read(file).extensions?.transam_console?.presetVersion===ver)assert.deepEqual(read(file),merged);
        assert.deepEqual(raw.extensions.tavern_helper.scripts[2],merged.extensions.tavern_helper.scripts[2]);
        assert.deepEqual(raw.extensions.regex_scripts.map(r=>r.id),merged.extensions.regex_scripts.map(r=>r.id));
        for(const [name,p] of Object.entries(raw.extensions.transam_console.tierPacks)) {
            const pack=merged.extensions.transam_console.tierPacks[name];
            for (const id of ['ta-random-reaction','ta-reaction-dice-pool','ta-affection-hub','ta-style-modern-diction','ta-world-autonomy','main','ta-prose-baseline'])
                assert.equal(p[id],pack[id],name+'/'+id);
            if (typeof pack['ta-history-window']==='string')
                assert.match(pack['ta-history-window'],/With Haro|哈啰联动/,name);
        }
    }
    const next=await upgradeHistoryFile(JSON.stringify(merged));
    assert.ok(next.nativeDiceReady && next.workflowReady && next.followupReady && next.reviewReady);
    assert.deepEqual(next.safetyMissing,[]);
    assert.deepEqual(JSON.parse(next.json),merged);
    assert.deepEqual(patchTransAmPreset(merged).preset,merged);
    const derived=structuredClone(merged);
    derived.extensions.tavern_helper.scripts[5].content=scripts[5].replace('function haroDiceView(', 'function custom(');
    const safe=await upgradeHistoryFile(JSON.stringify(derived));
    assert.equal(safe.nativeDiceReady,false);
    assert.equal(JSON.parse(safe.json).extensions.tavern_helper.scripts[5].content,derived.extensions.tavern_helper.scripts[5].content);
    if (ver === '1.6.0.9' || ver === '1.6.0.18' || ver === '2.1.0.2' || ver === '2.1.1.0' || ver === '2.1.2.2') {
        const tc = merged.extensions.transam_console;
        const tp = tc.tierPacks;
        assert.ok(tp.commonHE, `${ver} must retain commonHE tierPack`);
        assert.deepEqual(tc.epistemicGateByTier, { '4H': true, 'HE': true, '4N': true, '4C': true });
        assert.deepEqual(tc.breakArmorGearByTier, { '4H': 'g2', 'HE': 'g1', '4N': 'g2', '4C': 'g2' });
        assert.equal(tc.restateShare, 'AUTO');
        assert.ok(tp.commonHE['ta-output-contract'].includes('HARO SLOT 8:'));
        assert.ok(!tp.commonHE['ta-output-contract'].includes('before <ta_resolve>'));
        assert.ok(tp.commonHE['ta-output-integrity'].includes('HARO CONTINUE:'));
        assert.ok(tp.commonHE['ta-character-continuity'].includes('[HARO CHARACTER KNOWLEDGE]'));
        assert.ok(tp.override4N['ta-output-integrity'].includes('HARO CONTINUE:'));
        assert.doesNotMatch(tp.override4N['ta-cot-brief'], /消耗R1=\d+/);
        assert.ok(tp.common4H4N['ta-4h-deep-execution'].includes('HARO DELTA MARGIN:'));
        assert.ok(!tp.common4H4N['ta-4h-deep-execution'].includes('before <ta_resolve>'));
        assert.ok(scripts[4].includes('P13a-norm-conflict'));
        assert.ok(scripts[4].includes('P13k-managed-skip-haro'));
        if (ver === '1.6.0.18' || ver === '2.1.0.2' || ver === '2.1.1.0' || ver === '2.1.2.2') {
            assert.ok(tp.override4N['ta-output-contract'].includes('HARO SLOT 8:'), 'override4N ta-output-contract must include HARO SLOT 8');
            assert.ok(!tp.override4N['ta-output-contract'].includes('before <ta_resolve>'));
            assert.ok(scripts[4].includes('isOfficialFactoryPromptContent'));
            assert.ok(scripts[5].includes('ta_kernel_turn_strict_channels_v1'));
            assert.ok(scripts[5].includes('skipInputToolOnly'));
        }
        const mainOrder = merged.prompt_order.find(o => o.character_id === 100001).order;
        const enabledIds = new Set(mainOrder.filter(x => x.enabled).map(x => x.identifier));
        const chars4H = merged.prompts.filter(p => enabledIds.has(p.identifier) && !p.marker)
            .reduce((s, p) => s + (p.content?.length || 0), 0) + factory[0].content.length;
        assert.ok(chars4H <= 50000, `4H total chars with Haro ON exceeded 50000: ${chars4H}`);
        // Verify P13k exempts ta-haro-memory from enabledByTier toggles & stitch recognizes it as official
        const iStart = scripts[4].indexOf('const TA_NATIVE_MARKER_SET');
        const iEnd = scripts[4].indexOf('const setPromptEnabledSynced');
        assert.ok(iStart > 0 && iEnd > iStart);
        const helpers = compile(scripts[4].slice(iStart, iEnd) + '\n' + fn(4, 'taPid') + fn(4, 'taStitchIsOfficialPromptRow') +
            '({isManagedTogglePromptId, taStitchIsOfficialPromptRow})');
        assert.equal(helpers.isManagedTogglePromptId('ta-haro-memory'), false);
        assert.equal(helpers.isManagedTogglePromptId('ta-4a-epistemic-gate'), false);
        assert.equal(helpers.isManagedTogglePromptId('ta-writing-brief'), true);
        assert.equal(helpers.taStitchIsOfficialPromptRow(factory[0], tc), true);
    }
});

only('大总结按作者清洗规则工作，保留普通括号，剔除未选候选、私密面板、增量与小总结',()=>{
    const clean=compile(['normalizeSummaryCleanRules','applySummaryCleanRules','bigSummaryText'].map(n=>fn(4,n)).join('')+'bigSummaryText',{
        bigSummaryOriginal:row=>row, readSummarySettings:()=>({cleanRules:[{pattern:'船票',replaceWith:'车票',flags:'g'}]})});
    const source=saltMsg+delta+'<ta_dice_settled>落选项</ta_dice_settled><ta_zh>离开（码头）</ta_zh>';
    assert.match(clean(source),/沈星收好车票。离开（码头）/);
    assert.doesNotMatch(clean(source),/秘密|小结|落选|facts|船票|tw0zq1_zh/);
});

only('缝合配置剥离盲抽渠道凭据，损坏 JSON 不原样分享，导入后仍用本机地址',()=>{
    const key='ta-core:dice-subapi-config:v1';
    const store={[key]:JSON.stringify({customKey:'TOKEN_TEST',customUrl:'https://remote.invalid',enabled:true})};
    const restateHelpers = scripts[4].includes('function normalizeRestateShare(')
        ? ['normalizeRestateShare','extractRestateShare'].map(n=>fn(4,n)).join('') : '';
    const code=scripts[4].match(/^const TA_STITCH_SECRET_KEY_RX = .*$/m)[0]+restateHelpers+
        ['taStitchDeepClone','taStitchFindPrompt','taStitchRedactSecretsInPlace','taStitchRestoreSecretsInPlace','extractFullUserStateSnapshot'].map(n=>fn(4,n)).join('');
    const api=compile(code+'({get:extractFullUserStateSnapshot,restore:taStitchRestoreSecretsInPlace})',{host:{localStorage:{getItem:k=>store[k]}}});
    const snap=api.get({});
    assert.doesNotMatch(JSON.stringify(snap),/TOKEN_TEST|remote.invalid/);
    assert.equal(snap.browserStorage[key].enabled,true);
    const next={customKey:'',customUrl:'https://elsewhere.invalid'};
    api.restore(next,{customKey:'LOCAL',customUrl:'https://local.invalid'});
    assert.deepEqual(next,{customKey:'LOCAL',customUrl:'https://local.invalid'});
    store[key]='{"customKey":"TOKEN_TEST';
    assert.equal(api.get({}).browserStorage[key],undefined);
});


const marker='[TRANS-AM GRAPH RAG MEMORY REQUEST]';
const user=content=>({role:'user',content});
const sys=content=>({role:'system',content});
const pool='<ta_rule_reaction_dice_pool><ta_roll_pool>R1=57</ta_roll_pool></ta_rule_reaction_dice_pool>';
function packet(type='normal',input='请继续。'){
    return {type,messages:[
        sys('<ta_rule_random_reaction>抽签</ta_rule_random_reaction>'+pool+'<ta_rule_ta_player_guard>保留</ta_rule_ta_player_guard>'),
        sys('港口的一天'),sys('[HARO CHARACTER KNOWLEDGE]\n秘密档案'),
        sys('[TA_RUBY_WRITING]秘密写作建议'),
        {role:'assistant',content:saltMsg+delta+'<scene_card>秘密信息栏</scene_card>'},
        user('[HARO TURN CONSTRAINTS]\n秘密建图约束'),sys('【本轮约定与伏笔】秘密约定'),user(input)]};
}
function diceFixture(){
    const ctx={chatId:'A',name1:'林舟',characterId:0,chat:[{mes:'<ta_hub>秘密旧楼</ta_hub>',swipe_id:1},{is_user:true,mes:'请继续。'}]};
    const win={__haroMemory__:{enabled:true}};
    const cfg={enabled:true,rerollMode:'reuse_dice'},calls=[],busy=[];
    const options=[{weight:45,label:'离开'},{weight:55,label:'留下'}];
    const result={ok:true,text:JSON.stringify({decisions:[
        {actor:'npc',who:'沈星',question:'去留',options},
        {actor:'npc',who:'沈星',question:'去留',options},
        {actor:'npc',who:'林舟',question:'冒充 NPC',options},
        {actor:'player',who:'林舟',question:'跟随',options}
    ]})};
    let respond=async()=>result;
    const helpers=['isTransAmBigSummaryRequest','isTransAmGraphRagMemoryRequest','isTransAmUtilityRequest',
        'isTinyProbeRequest','extractMessagesFromRequest','isOocTurn','resolveDiceChatId','haroDiceView',
        'stripPresetRulesForDiceSubApi','stripDialogueNoiseForDiceSubApi','extractLatestTaHubForDice',
        'extractLatestCardStatusForDice','buildDiceCurrentStateSection','repairLooseDiceJsonText','tryParseDiceJsonObject',
        'rescueTruncatedDecisionsFromText','parseAndSampleDiceDecisions','formatSettledDiceBlock',
        'replaceDicePoolInString','replaceDicePoolInBody','maybeRunDiceSubApiBeforePrepare'];
    if(scripts[5].includes('function extractActiveDirectivesForDiceSubApi(')) helpers.push('extractActiveDirectivesForDiceSubApi');
    const code=scripts[5].match(/^    const DICE_POOL_WRAPPER_RX = .+$/m)[0]+'\n'+helpers.map(n=>fn(5,n)).join('');
    const api=compile(code+'({check:isTransAmGraphRagMemoryRequest,run:maybeRunDiceSubApiBeforePrepare})',{
        window:win,rootWindow:()=>win,resolveStContext:()=>ctx, getDiceSubApiConfig:()=>cfg,
        getMsgText:m=>m?.content ?? '',normalizedMessageRole:m=>m?.role,
        runtime:{runSerial:0,runHistory:[],diceSubApiModeCache:new Map(),diceRerollCache:new Map()},
        DICE_CONTEXT_FLOORS:6,DICE_MAX_TOKENS:1500,DICE_TEMPERATURE:0.5,DICE_TIMEOUT_MS:10000,
        SELF_HEAL_BYPASS_SYM:Symbol('bypass'),SELF_HEAL_SCANNER_MARKER:'_self_heal_test_',
        DOMException,settingsStorage:()=>null,isRequestLike:()=>false,random10000ForDice:()=>100,
        extractModelFromRequest:()=>'',buildSubApiHeaderSnapshot:()=>({}),extractSubApiRoutingFieldsFromBody:()=>({}),
        resolveDiceSubApiTarget:()=>({ok:true}),setDiceOrbBusyHint:v=>busy.push(v),
        resolveSelfPluginArmorEffective:()=>({takeover:false,applyMask:false,applyWireEscape:false,label:'关闭'}),
        applyPluginArmorToSubApi:(messages)=>({messages,takeoverActive:false,applyMask:false,applyWireEscape:false,armorLabel:'关闭'}),
        async sendSubApiRequest(_,messages,options){calls.push({messages,options});return respond();}
    });
    return {ctx,win,cfg,calls,busy,result,respond:f=>respond=f,check:api.check,
        send:async body=>JSON.parse(await api.run(JSON.stringify(body),'https://fixture.invalid',[]))};
}

only('OpenAI 和 Google 原生建图、回填、评分、引用与普通正文分别路由',async()=>{
    const h=diceFixture();
    for(const [body,isJob] of [
        [{messages:[sys(marker+'\n规则'),user('SYNTHETIC_LOCAL_TEST')]},true],
        [{messages:[sys('正文'),user(marker)]},false],
        [{systemInstruction:{parts:[{text:marker+'\n规则'}]},contents:[{role:'user',parts:[{text:'提取'}]}]},true],
        [{system_instruction:marker,contents:[{parts:['材料']}]},true],
        [{contents:[{role:'user',parts:[{text:marker}]}]},false],
        [{system_instruction:{parts:[{text:'Extract retrospective memories'}]},contents:[{parts:['SOURCE 0\n记录']}]},true],
        [{contents:[{parts:['SOURCE 0\nExtract retrospective memories']}]},false],
        [{messages:[user('SOURCE 0\n正文'),sys('STRUCTURED CONTINUITY ARCHIVE TASK')]},true],
        [{input:['向量请求']},false]
    ]) assert.equal(h.check(body),isJob);
    for (const body of [packet('quiet'),packet('continue'),packet('impersonate'),packet('normal','OOC: 帮助'),
        {...packet(),dryRun:true},...['[TRANS-AM BIG SUMMARY REQUEST]',marker].map(header=>{
            const req=packet();req.messages.unshift(sys(header+'\n辅助任务'));return req;
        })])assert.deepEqual(await h.send(body),body);
    h.cfg.enabled=false;
    assert.deepEqual(await h.send(packet()),packet());
    assert.equal(h.calls.length,0);
});

only('盲抽只结算一次，副请求剔除哈啰和 RUBY 私密块，复用与回退保留原正文',async()=>{
    const h=diceFixture(),orig=packet();
    const first=await h.send(orig);
    assert.equal(h.calls.length,1);
    const call=JSON.stringify(h.calls[0].messages);
    assert.doesNotMatch(call,/秘密|小结|ta_graph_delta|TA_RUBY_WRITING|HARO CHARACTER|本轮约定|HARO TURN/);
    assert.match(call,/港口的一天/);
    assert.ok(call.includes(story));
    assert.ok(call.includes('请继续。'));
    assert.ok(first.messages[0].content.includes('<ta_dice_settled>'));
    assert.doesNotMatch(first.messages[0].content,/<ta_roll_pool>|D[234] |林舟/);
    assert.deepEqual(first.messages.slice(1),orig.messages.slice(1));
    await h.send(packet('regenerate'));
    assert.equal(h.calls.length,1);
    const other=packet('swipe');
    other.messages[4].content=other.messages[4].content.replace('船票','灯笼');
    await h.send(other);
    assert.equal(h.calls.length,2);
    h.respond(async()=>({ok:false,error:'offline'}));
    assert.deepEqual(await h.send(orig),orig);
    assert.equal(h.busy.at(-1),false);
});

only('换页、删楼、切聊均使在途盲抽失效，不能把旧结果交给正文',async()=>{
    for (const change of [ctx=>ctx.chat[0].swipe_id++,ctx=>ctx.chat.shift(),ctx=>ctx.chatId='B']){
        const h=diceFixture();
        h.respond(async()=>{change(h.ctx);return h.result;});
        await assert.rejects(h.send(packet()),{name:'AbortError'});
        assert.equal(h.calls.length,1);
        assert.equal(h.win.__TA_DICE_LAST_ROLL__,undefined);
        assert.deepEqual(h.busy,[true,false]);
    }
});

if (['2.1.0.2','2.1.1.0','2.1.2.2'].includes(merged?.extensions.transam_console.presetVersion)) {
    test('2.1 盲抽读取场景指令，私密提示不得影响指令，两条重试路径均核对原分支',async()=>{
        for(const retryOnBlock of [true,false]){
            const h=diceFixture();
            h.cfg.armorMode='off';
            h.cfg.retryOnBlock=retryOnBlock;
            const data=packet();
            data.messages[0].content+='<ta_rule_difficulty_hard>难度</ta_rule_difficulty_hard>';
            data.messages[2].content+='<ta_rule_difficulty_flatter>私密示例</ta_rule_difficulty_flatter>';
            h.respond(async()=>{
                if(h.calls.length===1)return {ok:true,text:'{"decisions":[]}'};
                h.ctx.chat[0].swipe_id++;
                return h.result;
            });
            await assert.rejects(h.send(data),{name:'AbortError'});
            assert.equal(h.calls.length,2);
            for(const {messages} of h.calls){
                const text=JSON.stringify(messages);
                assert.match(text,/Difficulty: High-Friction/);
                assert.match(text,/each named actor has witnessed/);
                assert.doesNotMatch(text,/High-Receptivity \(generous|私密示例|秘密档案/);
            }
            assert.equal(h.win.__TA_DICE_LAST_ROLL__,undefined);
            assert.equal(h.busy.at(-1),false);
        }
    });
}

if (['2.1.1.0','2.1.2.2'].includes(merged?.extensions.transam_console.presetVersion)) {
    test('2.1.1.0+ 三红全家桶硬放行与标记检查防正文伪造，且保留文风与去账本升级',()=>{
        const tp = merged.extensions.transam_console.tierPacks;
        assert.match(tp.common4H4N['ta-history-window'],/把玩笑与比喻落回实事/);
        assert.doesNotMatch(tp.common4H4N['ta-history-window'],/筹码/);
        assert.match(tp.override4N['ta-history-window'],/哈啰联动/);
        assert.match(tp.common4A4C['ta-history-window'],/strictly literal, non-figurative language/);
        assert.match(tp.common4A4C['ta-history-window'],/With Haro/);
        assert.match(tp.common4A4C['ta-character-continuity'],/easy warmth/);
        assert.doesNotMatch(fn(5,'buildNearFieldFormatAnchor'),/before <ta_resolve>/);
        const helpers=['isTinyProbeRequest','isTransAmBigSummaryRequest','isTransAmGraphRagMemoryRequest',
            'isTransAmUtilityRequest','isHardBypassEndpointOrBody','bodyContainsMarkerText',
            'stripMarkerPrefixFromText','stripHaroMemoryMarkerInPlace'];
        const api=compile(helpers.map(n=>fn(5,n)).join('')+
            '({hard:isHardBypassEndpointOrBody,has:bodyContainsMarkerText,strip:stripHaroMemoryMarkerInPlace,graph:isTransAmGraphRagMemoryRequest})',{
            getMsgText:m=>typeof m?.content==='string'?m.content:Array.isArray(m?.content)?m.content.map(p=>p?.text||'').join('\n'):'',
            normalizedMessageRole:m=>String(m?.role||'').toLowerCase(),
            isRequestLike:()=>false,
            SELF_HEAL_SCANNER_MARKER:'[TA_SELF_HEAL_SCANNER_V1]',
            TA_HARO_MEMORY_MARKER:'[TRANS-AM HARO MEMORY REQUEST]',
        });
        assert.equal(api.hard('https://api.invalid/v1/embeddings',null,''),true);
        assert.equal(api.hard('https://api.invalid/v1/models',[null,{method:'GET'}],''),true);
        assert.equal(api.hard('https://api.invalid/v1/chat/completions',null,JSON.stringify({messages:[sys('Return only the supplied token.'),user('SYNTHETIC_LOCAL_TEST')]})),true);
        assert.equal(api.hard('https://api.invalid/v1/chat/completions',null,JSON.stringify({messages:[user('[[TA-COT-SLOT-CHECK]]')]})),true);
        assert.equal(api.hard('https://api.invalid/v1/chat/completions',null,JSON.stringify({messages:[sys('[TA_SELF_HEAL_SCANNER_V1] Health check'),user('ping')]})),true);
        // Story dialogue or Haro extraction quoting test tokens must NEVER trigger hard bypass
        assert.equal(api.hard('https://api.invalid/v1/chat/completions',null,JSON.stringify({messages:[sys('故事'),user('她念出 SYNTHETIC_LOCAL_TEST')]})),false);
        assert.equal(api.hard('https://api.invalid/v1/chat/completions',null,JSON.stringify({messages:[sys('故事'),user('纸条上写着 [[TA-COT-SLOT-CHECK]] 和 [TA_SELF_HEAL_SCANNER_V1]')]})),false);
        assert.equal(api.hard('https://api.invalid/v1/chat/completions',null,JSON.stringify({messages:[sys(marker+'\n规则'),user('SYNTHETIC_LOCAL_TEST')]})),false);
        // Marker detection & stripping must only honor system/developer/systemInstruction headers
        const haroTag='[TRANS-AM HARO MEMORY REQUEST]';
        assert.equal(api.has({messages:[sys(haroTag+'\n规则'),user('正文')]},haroTag),true);
        assert.equal(api.has({systemInstruction:{parts:[{text:haroTag+'\n规则'}]},contents:[{role:'user',parts:[{text:'材料'}]}]},haroTag),true);
        assert.equal(api.has({messages:[sys('正文'),user(haroTag)]},haroTag),false);
        assert.equal(api.has({messages:[sys('引用 '+haroTag)],contents:[]},haroTag),false);
        assert.equal(api.graph({messages:[sys(haroTag+'\n规则'),user('材料')]}),true);
        const mixed={messages:[sys(haroTag+'\n规则'),user('原文提及 '+haroTag)],contents:[{role:'user',parts:[{text:'保留 '+haroTag}]}]};
        assert.equal(api.strip(mixed),true);
        assert.equal(mixed.messages[0].content,'规则');
        assert.equal(mixed.messages[1].content,'原文提及 '+haroTag);
        assert.equal(mixed.contents[0].parts[0].text,'保留 '+haroTag);
        // 2.1.1.0 Regex #2 escapes Chinese/empty tags inside <ta_plan>/<thinking> without swallowing story on broken/nested thinking
        const rx = merged.extensions.regex_scripts;
        const applyDisplay = text => rx.reduce((s, r) => {
            if (!r.markdownOnly || r.disabled) return s;
            const k = r.findRegex.lastIndexOf('/');
            return s.replace(new RegExp(r.findRegex.slice(1, k), r.findRegex.slice(k + 1)), (...a) =>
                r.replaceString.replace(/\$(\d+)/g, (_, n) => a[n] || ''));
        }, text);
        assert.equal(applyDisplay('<thinking>未闭合<ta_zh>信笺</ta_zh><thinking>隐</thinking>').trim(), '信笺');
        assert.equal(applyDisplay('<think>外<think>里</think>尾</think><ta_zh>信笺</ta_zh>').trim(), '信笺');
        assert.equal(applyDisplay('<thinking>分析<角色名>和<>问题</thinking><ta_zh>信笺</ta_zh>').trim(), '信笺');
        assert.match(applyDisplay('<ta_plan>分析<角色名>和<>问题</ta_plan><ta_zh>信笺</ta_zh>'), /&lt;角色名&gt;.*&lt;&gt;.*信笺/s);
        if (merged.extensions.transam_console.presetVersion === '2.1.2.2') {
            assert.ok(scripts[4].includes('P36-haro-tier-gate-save'));
            assert.match(applyDisplay('<ta_choices><ta_choice>推门进屋。</ta_choice></ta_choices>'), /ta-grid/);
            assert.match(applyDisplay('<ta_choices><ta_choice>一</ta_choice><ta_choice>二</ta_choice><ta_choice>三</ta_choice><ta_choice>四</ta_choice><ta_choice>五</ta_choice></ta_choices>'), /ta-grid/);
            assert.equal(applyDisplay('`<ta_choices><ta_choice>示例</ta_choice></ta_choices>`'), '`<ta_choices><ta_choice>示例</ta_choice></ta_choices>`');
            assert.equal(applyDisplay('<ta_choices><ta_nobond>无效</ta_nobond></ta_choices>'), '<ta_choices><ta_nobond>无效</ta_nobond></ta_choices>');
        }
    });
}
