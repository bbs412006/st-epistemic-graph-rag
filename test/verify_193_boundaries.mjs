import { test } from 'node:test';
import assert from 'node:assert/strict';
import { supportedPersonaGrant, floorStamp } from '../backfill.js';
import { commitmentTimeStage } from '../commitment_time.js';
import { bootHarness } from './host_fixture.mjs';

test('明确向主角本人承诺可作直接获知证据，传言、否定、未送达与截句均不可', () => {
    const owner = { name:'林舟', aliases:['阿舟'] };
    const accepts = (quote, prose = quote, fact = quote) =>
        supportedPersonaGrant(owner, {quote, sourceType:'WITNESS'}, prose, {content:fact});
    const word = '沈星答应林舟明晚八点在茶楼归还铜钥匙。';
    for (const line of [word, '沈星向阿舟承诺明天会回来。', '沈星亲口答应了林舟交还地图。']) {
        assert.ok(accepts(line),line);
    }
    for (const text of ['听说'+word,'据说'+word,'如果'+word,'陆离告诉林舟，'+word,
        '“'+word+'”','<ta_inner>'+word+'</ta_inner>','沈星没有答应林舟交还铜钥匙。',
        '沈星答应林舟的妹妹明晚交还铜钥匙。','沈星答应林舟明晚交还铜钥匙，但林舟并没有听见。',
        '沈星写信答应林舟交还钥匙，信还未寄出。']) {
        assert.equal(accepts(text),false,text);
        assert.equal(accepts(word,text),false,text);
    }
    assert.equal(accepts(word,word,word+'她还藏着第二把。'),false);
    assert.equal(accepts(word.slice(0,-1),word.slice(0,-1)+'？'),false);
});

test('约定按剧情时间连续计算，跨午夜或跨年仍保留完整到期窗口', () => {
    for (const [now,expected] of [['2025-12-31 22:44',''],['2025-12-31 22:45','near'],
        ['2025-12-31 23:45','due'],['2026-01-01 00:00','due'],['2026-01-01 00:14','due'],
        ['2026-01-01 00:15','late'],['2026-01-02','late']]) {
        assert.equal(commitmentTimeStage('明晚23:45','2025-12-30 09:00',now),expected,now);
    }
    assert.equal(commitmentTimeStage('第8天 23:55','第7天','第9天 00:10'),'due');
    assert.equal(commitmentTimeStage('明晚','第7天','第9天 00:10'),'late');
});

test('未开启预设正则时保留两段思考之间的正文和行内示例，但不释放私密面板', async () => {
    const {idxSandbox:env}=await bootHarness();
    const story='<ta_zh>林舟提灯走进茶馆。</ta_zh>';
    const mixed='<thinking>断句'+story+'<thinking>另一段</thinking>';
    const sample='<ta_zh>示例 \x60<thinking>保留</thinking>\x60。</ta_zh>';
    for(const filter of [s=>env.narrativeText({mes:s}),s=>env.recentWriterText(s,true)]) {
        assert.equal(filter(mixed),story);
        assert.match(filter(sample),/保留/);
        assert.equal(filter('<ta_inner>'+mixed+'</ta_inner>'),'');
        assert.equal(filter('<thinking>'+story+'</thinking>'),'');
    }
});

test('旧设置和面板均将候选数量限制为 1 至 24 的整数', async () => {
    const {idxSandbox:env, wandActions} = await bootHarness();
    for (const [raw, expected] of [[0,8],[-1,1],[2.7,3],[99,24],['16',16],['abc',8]]) {
        env.getSettings().topK = raw;
        assert.equal(env.getSettings().topK,expected);
        await wandActions.saveConfig({topK:raw});
        assert.equal(env.getSettings().topK,expected);
    }
});

test('重生成与换页仅按保留的正文划分隐藏范围，不用待替换尾楼推动阶梯', async () => {
    const {ctx,graph,idxSandbox:env}=await bootHarness({chat:[],withBridge:false});
    ctx.saveChat=async()=>{};
    env.refreshMemoryPanel=()=>{};
    env.isMemoryCenterOpen=()=>false;
    const settings=env.getSettings();
    Object.assign(settings,{speakerMode:'manual',activeSpeaker:'沈星',realtimeBuildMode:'inline',
        nativeChronicle:{enabled:false},autoHideCoveredFloors:true,recentWindowSize:5,maskAbsentHistory:false});
    for (const steppedWindow of [true,false]) for (const type of ['regenerate','swipe']) {
        settings.steppedWindow=steppedWindow;
        ctx.chat=Array.from({length:11},(_,i)=>({name:i%2?'林舟':'沈星',is_user:Boolean(i%2),
            mes:'渡口第'+i+'楼。',swipe_id:0,extra:{}}));
        graph.deserialize({});
        graph.registerNpc('沈星');
        ctx.chat.forEach((row,i)=>graph.coveredFloors.set(i,floorStamp(row)));
        await env.releaseRecentGhosts(type,{},false);
        const copy=structuredClone(ctx.chat);
        await env.epistemicGraphInterceptor(copy,8192,assert.fail,type);
        assert.equal(copy.length,steppedWindow?10:5);
        assert.deepEqual(ctx.chat.flatMap((m,i)=>m.extra.epistemic_graph_hidden?[i]:[]),steppedWindow?[]:[0,1,2,3,4]);
    }
});
