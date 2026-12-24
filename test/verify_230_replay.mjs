import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import * as lore from '../lore_profile_sync.js';
import { bootHarness } from './host_fixture.mjs';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { analysisSnapshot } from '../analysis_snapshot.js';
import { exportGraphJson, importGraphJson } from '../graph_io.js';
import { floorStamp, assessFloorsRealtimeCoverage } from '../backfill.js';
import { computeSteppedHideTargets } from '../ghost_hide.js';
import { listNpcThreads } from '../narrative_threads.js';
import { scopedGraphRule, reviseHaroRule } from '../transam_prompts.js';
import { buildRecallJudgePrompt } from '../recall_judge.js';

// Fictional controlled scenario and original, uncorrected model outputs
// from the 2.1.0 QA run. No remote provider, chat export or preset required.
const turns = JSON.parse(readFileSync(new URL('./fixtures/qa-210.json',import.meta.url)));
const people = ['林澈','苏晴','顾河'];
const user = '沈岚';
const rule = scopedGraphRule();
const filter = {includeTags:'ta_zh'};
const factsAt = (g, floor) => [...g.facts.values()].filter(f=>f.messageId===floor);
const prompt = async (g,npcId,currentMsgId) => {
    const queryText='铜钥匙 藏在哪里？ 蓝色花盆 废井 铁盒 紫鹭731';
    const result=await g.retrieveContextForNpc({npcId,currentMsgId,queryText});
    return g.buildEpistemicPrompt({npcId,...result,maxPromptChars:3200,queryText});
};

async function replay({hybrid=false,correctQuote=false,answers=null}={}) {
    const chat=[], calls=[], received=new Map();
    const {ctx,idxSandbox:env,graph:g,handlers,wandActions:ui,taBridgeObj:bridge}=await bootHarness({chatId:'qa-lantern',chat});
    const prompts=new Map();
    const cfg={mode:'openai-compatible',apiFormat:'openai',model:'qa',baseUrl:'https://invalid.example/v1',maxOutputTokens:4096};
    Object.assign(ctx,{name1:user,user_avatar:'player.png',name2:'林澈',characterId:0,characters:[{name:'林澈'}],
        powerUserSettings:{persona_description:'档案馆实习生'},async saveMetadata(){},async saveChat(){}});
    Object.assign(bridge,{presetVersion:'1.6.0.18',activeTier:'4H'});
    Object.assign(env.getSettings(),{...filter,enabled:true,speakerMode:'manual',autoSeedProfileFromLore:false,autoCommitments:true,
        autoJudgeRecall:false,summaryApi:cfg,analysisApi:cfg,autoHideCoveredFloors:false,
        vectorApi:{mode:'disabled'},recentWindowSize:4,topK:8});
    let turn;
    Object.assign(env,lore,{LongTermEpistemicGraph:Graph,analysisSnapshot,structuredClone,clearTimeout,refreshMemoryPanel(){},
        setExtensionPrompt:(key,v)=>prompts.set(key,v),
        async generateSummary(_cfg,req) {
            calls.push(turn.id);
            if (turn.mode==='background') return turn.answer;
            if (turn.id==='T09' && correctQuote) {
                assert.match(req.prompt,/turn_17_顾河_2/);
                return JSON.stringify({present:['顾河'],grants:[1,2].map(i=>({
                    factId:'turn_17_顾河_'+i,npcId:'顾河',sourceType:i===1?'ACTOR':'WITNESS',quote:turn.story
                }))});
            }
            return '{"noNewFacts":true,"facts":[],"grants":[]}';
        }});
    for (const name of people) g.registerNpc(name);
    const drain=async()=>{
        for(let j=0;j<12;j++){
            const chain=vm.runInNewContext('jobState.silentExtractChain',env);
            await chain;
            await tick();
            if(chain===vm.runInNewContext('jobState.silentExtractChain',env)) return;
        }
        assert.fail('建图队列未收敛');
    };
    for (const [i,row] of turns.entries()) {
        turn=answers ? {...row,answer:answers[row.id]} : row;
        const {speaker,input,story,topic,tag,id}=turn;
        bridge.activeTier=row.tier;
        const mode=hybrid && row.mode==='inline'?'hybrid':row.mode;
        Object.assign(env.getSettings(),{activeSpeaker:speaker,realtimeBuildMode:mode});
        const p=chat.push({is_user:true,name:user,force_avatar:'player.png',swipe_id:0,mes:input,extra:{}})-1;
        const floor=p+1;
        prompts.clear();
        await env.epistemicGraphInterceptor(structuredClone(chat),16384,()=>assert.fail('首发遭拦截'),'normal');
        const memory=prompts.get('epistemic_graph_rag')||'';
        const messages=[{role:'system',content:rule},...Array.from(prompts,([key,content])=>({
            key,role:key.endsWith('_build')?'user':'system',content
        })).filter(m=>m.content),{role:'user',content:input,__taFloor:p}];
        await handlers.get('chat_completion_settings_ready')({type:'normal',messages});
        const ts=i<9?'第1天·夜晚':'第2天·正午';
        const markup=mode==='background'?'':turn.answer;
        if (markup) assert.match(prompts.get('epistemic_graph_rag_build'),/HARO TURN CONSTRAINTS/);
        const mes=(`<ta_zh><ta_time>${ts}</ta_time>${story}</ta_zh><ta_record>第${i+1}轮：${topic}</ta_record>`+markup)
            .replace(/<(\/?)ta_/g,'<$1'+tag+'_');
        chat.push({is_user:false,swipe_id:0,name:speaker,mes,extra:{}});
        const stamp=floorStamp(chat[floor]);
        await handlers.get('message_received')(floor,'normal');
        await handlers.get('generation_ended')();
        await drain();
        assert.equal(floorStamp(chat[floor]),stamp,id);
        const log=ui.getLogs().entries.find(e=>e.kind==='recall');
        assert.equal(log.floor,floor);
        received.set(id,{memory,log});
        for(const name of people.slice(1)) assert.doesNotMatch(await prompt(g,name,floor+1),/铁盒|蓝色花盆|紫鹭731/,id);
        if(id==='T04') assert.equal(g.listCommitments().at(0).status,'open');
        if(id==='T08') assert.equal(listNpcThreads(g,'顾河').find(t=>t.key==='七号柜').status,'open');
        if(id==='T10') assert.equal(g.listCommitments().at(0).status,'fulfilled');
        if(id==='T06') assert.equal(g.getNpcProfile('林澈').health,'右臂骨折');
    }
    return {env,chat,g,ui,calls,received,handlers,drain,ctx};
}

test('P36 逐字获知与事实内伏笔规则只升级原厂内容',()=>{
    const sha = s => createHash('sha256').update(s).digest('hex');
    assert.equal(sha(rule),'b86c91ae7d2dc72b50d91d77fdb3b670196896a830151e705c356710c12a7702');
    if (process.env.HARO_16018_PRESET) {
        const file=readFileSync(process.env.HARO_16018_PRESET);
        assert.equal(sha(file),'82d7e898edcc404b617fe3571a85b3b072bc05cc0b1712985a6befa119c4cdef');
        assert.equal(JSON.parse(file).prompts.find(r=>r.identifier==='ta-haro-memory').content,rule);
    }
    assert.ok(rule.length<=1559);
    assert.match(rule,/facts.*"narrative":\{"key"/);
    assert.match(rule,/逐字原句/);
    assert.equal(reviseHaroRule(rule,'1.6.0.18'),rule);
    assert.equal(reviseHaroRule(rule+'手改','1.6.0.18'),rule+'手改');
});

test('18 轮原回包回放，核对独自行动、误信、换藏、伤势、约定、主角和删楼',async()=>{
    const {env,chat,g,ui,calls,received,handlers,drain,ctx}=await replay();
    assert.deepEqual(calls,['T16','T17','T18']);
    for(const [floor,npc,index] of [[3,'苏晴',0],[7,'苏晴',1],[29,'林澈',0],[31,'苏晴',0]]) {
        const fact=factsAt(g,floor)[index];
        if (floor===3) {
            assert.equal(factsAt(g,3).length,1);
            assert.match(fact.content,/红色船票/);
            assert.equal(fact.shortId,'f4');
        }
        assert.equal(g.knowledgeAt(npc,fact.id)?.sourceType,'ACTOR',floor);
        assert.equal(g.floorEvidence(floor).gap,false);
    }
    const rumor=g.knowledgeAt('顾河',factsAt(g,9)[0].id);
    assert.equal(rumor.sourceType,'RUMOR_FALSE');
    assert.equal(rumor.distortedContent,'铜钥匙在废井里。');
    assert.match(await prompt(g,'顾河',36),/废井/);
    const current=await prompt(g,'林澈',36);
    assert.match(current,/铁盒/);
    assert.doesNotMatch(current,/id=f1\]/);
    assert.equal(g.getNpcProfile('林澈').health,'右臂已痊愈');
    assert.equal(g.facts.get(factsAt(g,11)[0].id).supersededBy,factsAt(g,21)[0].id);
    assert.equal(g.knowledgeAt('苏晴',factsAt(g,21)[0].id),null);
    assert.equal(g.getStructuredNpcProfile(g.activePersonaId).fields.role,'渡口主管');
    for(const p of g.personas.values()) assert.equal(p.knowledge.size,0);
    assert.equal(g.getNpcRelations('苏晴')[0].target,'顾河');
    assert.equal(g.getNpcRelations('顾河').length,0);
    assert.equal(listNpcThreads(g,'顾河').find(t=>t.key==='七号柜').status,'open');
    assert.equal(g.floorEvidence(17).gap,true);
    assert.deepEqual(Array.from((await ui.previewBackfill()).partialFloors),[17]);
    const bridge=env.window.__haroMemory__;
    assert.equal(bridge.canArchiveBatch(ctx.chatId,[16,17]),false);
    assert.equal(bridge.readiness({chatId:ctx.chatId,purpose:'archive',floors:[16,17]}).canRun,false);
    assert.equal(assessFloorsRealtimeCoverage([17],chat,g,{requireKnowledge:true,storyFilter:filter}).covered,false);
    const hide=computeSteppedHideTargets(chat,g,{recentWindow:4,steppedWindow:true,stepSize:6});
    assert.ok(!hide.includes(17) && hide.includes(29));
    assert.match(received.get('T10').memory,/待兑现约定/);
    assert.match(buildRecallJudgePrompt(received.get('T10').log),/VERIFIED_FOLLOWUPS\][\s\S]*待兑现约定/);
    assert.doesNotMatch(received.get('T15').memory,/待兑现约定/);
    const restored=new Graph();
    await importGraphJson(exportGraphJson(g,{includeEmbeddings:false}),restored);
    assert.equal(restored.facts.size,g.facts.size);
    for (const npc of people) for(const f of g.facts.values()) {
        const a=g.knowledgeAt(npc,f.id), b=restored.knowledgeAt(npc,f.id);
        assert.equal(a?.sourceType,b?.sourceType);
        assert.equal(a?.distortedContent,b?.distortedContent);
    }
    chat.splice(28);
    await handlers.get('message_deleted')(28);
    await drain();
    assert.ok([...g.facts.values()].every(f=>f.messageId<28));
    assert.ok(g.knowledgeAt('林澈',factsAt(g,1)[0].id));
    assert.doesNotMatch(await prompt(g,'林澈',28),/铁盒/);
});

test('混合模式只补确有缺口的原楼，接受新的逐字引文后才揭晓同一线索',async()=>{
    const {g,calls,ui}=await replay({hybrid:true,correctQuote:true});
    assert.deepEqual(calls,['T09','T16','T17','T18']);
    const clue=listNpcThreads(g,'顾河').find(t=>t.key==='七号柜');
    assert.equal(clue.key,'七号柜');
    assert.equal(clue.status,'resolved');
    assert.equal(clue.floor,17);
    assert.equal(listNpcThreads(g,'苏晴').length,0);
    assert.equal((await ui.previewBackfill()).partialFloors.length,0);
});

// Same fictional story, independently generated 2.4 responses. Keep the
// malformed IDs, old location, missing grant and literal wording intact.
for (const hybrid of [false,true]) test('2.4 真实回包 · 18 轮知情、账本、停航、换藏及回退 · '+(hybrid?'混合':'内联'),async()=>{
    const answers=JSON.parse(readFileSync(new URL('./fixtures/qa-240-responses.json',import.meta.url)));
    const {chat,g,calls,received,handlers,drain}=await replay({hybrid,answers});
    // T14 gives only the listener a grant. Hybrid now checks the missing
    // speaker once. The empty patch must not fabricate her knowledge.
    assert.deepEqual(calls,hybrid?['T14','T16','T17','T18']:['T16','T17','T18']);
    assert.equal(g.knowledgeAt('苏晴','turn_27_u82cf_u6674_1'),null);
    assert.ok(g.knowledgeAt('顾河','turn_27_u82cf_u6674_1'));
    assert.deepEqual(g.listCommitments().map(c=>[c.id,c.status]),[['c1','fulfilled']]);
    assert.match(received.get('T10').memory,/待兑现约定/);
    assert.doesNotMatch(received.get('T15').memory,/待兑现约定/);
    const question=buildRecallJudgePrompt(received.get('T10').log);
    assert.match(question,/Current Query: 白色账本的约定怎么样了/);
    assert.doesNotMatch(question,/七号柜的纸条是谁留下的/);
    const [wound]=factsAt(g,11), [healed]=factsAt(g,21);
    assert.equal(wound.supersededBy,healed.id);
    assert.equal(g.floorEvidence(21).gap,false);
    assert.equal(g.facts.size,20);
    assert.deepEqual(g.listNarratorCandidates().map(r=>[r.messageId,r.enabled]),[[23,true],[9,false]]);
    assert.equal(g.knowledgeAt('林澈',healed.id)?.sourceType,'ACTOR');
    assert.ok(!healed.content.includes('不知情'));
    assert.equal(g.knowledgeAt('苏晴',healed.id),null);
    assert.ok(g.knowledgeAt('苏晴',wound.id));
    const [world]=factsAt(g,23);
    assert.equal(world.worldVerified,true);
    assert.equal(g.hasFactHolderAtFloor(world.id),false);
    assert.match(g.buildNarratorBlock('北港还能坐船吗？',24,800),/北港即日起全面停航/);
    const [old]=factsAt(g,1), [moved]=factsAt(g,29);
    assert.equal(old.supersededBy,moved.id);
    const final=received.get('T18').log.finalMemory;
    assert.match(final,/痊愈/);
    assert.match(final,/旁白背景[^\n]*北港即日起全面停航/);
    assert.match(final,/铁盒/);
    for (const f of [wound,old]) assert.ok(!final.includes('id='+f.shortId+']'));
    for (const f of [healed,moved]) assert.ok(final.includes('id='+f.shortId+']'));
    const copy=new Graph();
    copy.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    assert.equal(copy.facts.get(old.id).supersededBy,moved.id);
    assert.ok(!copy.knowledgeAt('顾河',moved.id));
    chat.splice(28);
    await handlers.get('message_deleted')(28);
    await drain();
    assert.ok(!g.facts.get(old.id).supersededBy);
    assert.match(await prompt(g,'林澈',28),/蓝色花盆/);
    assert.doesNotMatch(await prompt(g,'林澈',28),/铁盒/);
});
