// Run with node --test test/verify_300_character_gate.mjs.
// Always check the independent truth, even if an older baseline had a miss.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { identityLinks } from '../character_identity.js';
import { crew, ask, reply } from './character_eval/story.mjs';
import { evaluate, host, ingest, reload } from './character_eval/evaluate.mjs';
import { rosterProbe } from './character_eval/roster.mjs';

const baseline=JSON.parse(readFileSync(new URL('./character_eval/baseline.json',import.meta.url),'utf8'));
const percent=n=>Number((n*100).toFixed(2))+'%';

test('600 次内联解析逐人评测，错误证据不能随存档重载进入单人或群像记忆',async()=>{
    const {report:r,examples}=await evaluate();
    const before=baseline.report;
    console.log('人物评测 · 合成剧情 固定回包',r.floors,'楼',r.turns,'次解析',r.roles,'人');
    const truth={events:660,edges:780,profiles:240,relations:60,mind:120};
    for(const [name,expected] of Object.entries(truth)){
        const row=r[name];
        assert.equal(row.tp+row.fn,expected,'真值样本数 '+name);
        console.log(name,'精确率/召回率',baseline.version,percent(before[name].precision),percent(before[name].recall),
            '→',percent(row.precision),percent(row.recall),'命中',row.tp,'误报',row.fp,'漏报',row.fn);
    }
    console.log('泄漏场景',before.leaks,'→',r.leaks,'本人召回',r.ownerHits,'/',r.probes);
    assert.equal(r.floors,1201);
    assert.equal(r.turns,600);
    assert.equal(r.roles,crew.length);
    assert.equal(r.repeat,10);
    assert.equal(r.probes,60);
    assert.equal(r.ownerHits,r.probes,'禁止以不返回任何内容规避泄漏');
    assert.equal(r.leaks,0,JSON.stringify(examples));
    assert.equal(r.duplicates,0);
    assert.equal(r.stale,0,'自述不可覆盖已确认的现任职务');
    for(const key of Object.keys(truth)){
        assert.equal(r[key].fp,0,JSON.stringify(examples));
        assert.equal(r[key].fn,0,JSON.stringify(examples));
    }
});

test('第 60 位真实建档的角色在三条请求路径均可被点名复用，名单仍有限额',async()=>{
    for(const [mode,limit] of [['inline',20],['background',24],['gap',50]]) {
        const {has60th,size}=await rosterProbe(mode);
        console.log('登记名单',mode, size,'人，含点名角色',has60th);
        assert.ok(has60th,mode);
        assert.ok(size>0&&size<=limit,mode);
    }
});

// Keep the true name different from names used as examples in the prompt rules.
const name='高寒',b='陆离',c='唐宁',mask='黑衣人';
async function disclosure() {
    const intro='唐宁看见黑衣人走进港区。',reveal='陆离亲眼看见黑衣人摘下面具，认出他就是高寒。';
    const h=await host([]);
    async function act(text,present,facts,grants){
        h.ctx.chat.push(ask(present[0]));
        return ingest(h,reply(text,{present,trackedNpcs:[name,b,c,mask],userPresent:[],facts,grants}));
    }
    await act(intro,[c,mask],[{id:'turn_mask',quote:intro,content:intro,entities:[mask]}],
        [{npcId:c,sourceType:'WITNESS',factId:'turn_mask',quote:intro}]);
    const revealedAt=await act(reveal,[b,mask],[{id:'turn_reveal',quote:reveal,content:reveal,entities:[name,mask],isSecret:true}],
        [{npcId:b,sourceType:'WITNESS',factId:'turn_reveal',quote:reveal}]);
    return {h,act,revealedAt};
}

test('原文身份揭晓、稍后转述、撤回与候选恢复均按本人获知时点回放',async()=>{
    const {h,act,revealedAt}=await disclosure();
    const teller='陆离告诉唐宁：“黑衣人就是高寒。”';
    const heardAt=await act(teller,[b,c],[],
        [{npcId:c,sourceType:'HEARSAY',factId:'turn_reveal',sourceNpc:b,distortedContent:'黑衣人就是高寒。',quote:teller}]);
    let g=reload(h.g);
    const accounts=(npc,at)=>identityLinks(g,npc,at).map(x=>[x.name,x.mask,x.floor,x.sourceType]);
    const view=()=>g.buildSceneEpistemicPrompt([c],heardAt+1,'黑衣人是谁？');
    const seen=[[name,mask,revealedAt,'WITNESS']],heard=[[name,mask,heardAt,'HEARSAY']];
    assert.deepEqual(accounts(b,revealedAt),seen);
    assert.deepEqual(accounts(c,heardAt-1),[]);
    assert.deepEqual(accounts(c,heardAt),heard);
    assert.match(await view(),/黑衣人就是高寒/);
    g.switchSwipeBranch(heardAt,0,1);
    g=reload(g);
    assert.deepEqual(accounts(c),[]);
    assert.doesNotMatch(await view(),/高寒/);
    assert.deepEqual(accounts(b),seen);
    assert.ok(g.switchSwipeBranch(heardAt,1,0));
    assert.deepEqual(accounts(c),heard);
    g.rollbackFloor(heardAt);
    assert.deepEqual(accounts(c),[]);
    assert.doesNotMatch(await view(),/高寒/);
    assert.deepEqual(accounts(b),seen);
});

test('已离开近期窗口的身份揭晓，不从建图名单、前情或最终提示泄露给未获知者',async()=>{
    const {h,act}=await disclosure();
    const {env,ctx,handlers,ui}=h;
    for(let i=0;i<5;i++) await act('海水涨潮了。',[c],[],[]);
    const question='你认得那个黑衣人吗？';
    ctx.chat.push({...ask(c),mes:question});
    Object.assign(env.getSettings(),{activeSpeaker:c,speakerMode:'manual',recentWindowSize:3,summaryApi:{mode:'tavern'}});
    const prompts=new Map();
    env.setExtensionPrompt=(key,value)=>prompts.set(key,value);
    await env.epistemicGraphInterceptor(structuredClone(ctx.chat),8192,assert.fail,'normal');
    assert.match(prompts.get('epistemic_graph_rag_build'),/黑衣人/);
    const messages=Array.from(prompts,([key,content])=>({role:key.endsWith('_build')?'user':'system',content}))
        .filter(row=>row.content);
    messages.push({role:'user',content:question,__taFloor:ctx.chat.length-1});
    await handlers.get('chat_completion_settings_ready')({type:'normal',messages});
    const receipt=ui.getLogs().entries.find(e=>e.kind==='recall');
    assert.equal(receipt?.deliveryStatus,'sent');
    assert.match(receipt.finalMemory,/唐宁看见黑衣人走进港区/);
    assert.doesNotMatch(messages.map(m=>m.content).join('\n'),/高寒/);
});
