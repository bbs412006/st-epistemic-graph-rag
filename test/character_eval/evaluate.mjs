import assert from 'node:assert/strict';
import { bootHarness } from '../host_fixture.mjs';
import { floorStamp } from '../../floor_source.js';
import { LongTermEpistemicGraph as Graph } from '../../long_term_graph_rag.js';
import { characterStory, crew, reply } from './story.mjs';

export async function host(chat,mode='inline') {
    const h=await bootHarness({chat,withBridge:false,chatId:'character-eval'});
    const {idxSandbox:env,ctx}=h;
    Object.assign(ctx,{name1:'林舟',name2:'港务局档案',characterId:0,characters:[{name:'港务局档案',data:{}}],
        async saveChat(){},async saveMetadata(){}});
    Object.assign(env.getSettings(),{
        includeTags:'ta_zh',realtimeBuildMode:mode,autoSeedProfileFromLore:false,
        autoJudgeRecall:false,autoHideCoveredFloors:false,vectorApi:{mode:'disabled'},
        summaryApi:{mode:'profile',profileId:'fixture'},analysisApi:{mode:'tavern'}
    });
    Object.assign(env,{structuredClone,refreshMemoryPanel(){},clearTimeout,generateSummary:assert.fail});
    return {env,ctx,g:h.graph,ui:h.wandActions,handlers:h.handlers};
}

export async function ingest(h,message) {
    const {env,ctx,g}=h, rawChat=ctx.chat;
    const floor=rawChat.push(message)-1;
    assert.ok(await env.parseAndApplyGraphMarkup(message.mes,floor,g,{rawChat,stamp:floorStamp(message)}),
        '解析失败 #'+floor);
    return floor;
}

export function reload(g) {
    const clone=new Graph();
    clone.deserialize(JSON.parse(JSON.stringify(g.serialize())));
    return clone;
}

const canonical = line => line.replace(/。$/u,'');
const sampleRate = (n,outOf) => outOf? Number((n/outOf).toFixed(5)) : 0;
function metric() {
    let tp=0,fp=0,fn=0;
    return {
        check(actual,expected) {
            if(expected && actual===expected) tp++;
            else {
                if(actual) fp++;
                if(expected) fn++;
            }
            return actual===expected;
        },
        score() { return {tp,fp,fn,precision:sampleRate(tp,tp+fp),recall:sampleRate(tp,tp+fn)}; }
    };
}

export async function evaluate() {
    const chat=[reply('晨雾笼罩了港区。')];
    const h=await host(chat),g=h.g;
    const profiles=metric(),edges=metric(),events=metric(),relations=metric(),beliefs=metric();
    const probes=[], errors=new Map();
    const note=(kind,details)=>{ if(!errors.has(kind)) errors.set(kind,details); };
    let turns=0, stale=0, duplicates=0, repeat=0;
    for(const {user,message,truth,chapter} of characterStory()){
        turns++;
        chat.push(user);
        const floor=await ingest(h,message);
        const rows=Array.from(g.factsByFloor.get(floor)||[],id=>g.facts.get(id));
        const facts=new Map(rows.map(row=>[canonical(row.content),row]));
        duplicates+=rows.length-facts.size;
        for(const {content,owners} of truth.facts) {
            const key=canonical(content);
            const row=facts.get(key);
            if(!events.check(row?.id?'ok':'','ok'))note('漏事件',{floor,content});
            const expected=new Map(owners);
            for (const npc of crew) {
                const actual=row&&g.knowledgeAt(npc,row.id,floor)?.sourceType||'';
                const required=expected.get(npc)||'';
                if (!edges.check(actual,required))note(actual?'错授':'漏授',{floor,npc,content,actual,required});
            }
            facts.delete(key);
        }
        // A fact reported twice or with entirely new content cannot count as a correct recovery.
        for(const row of facts.values()){
            events.check('extra','');
            note('多余事件',{floor,content:row.content});
        }
        for(const [npc,key,value] of truth.profiles) {
            // Older builds stored injuries in status. Compare the same
            // story and expected values through their original API there.
            const field=key==='health' && !g.getStructuredNpcProfile ? 'status' : key;
            const actual=g.getNpcProfile(npc)[field];
            if(!profiles.check(actual,value))note('档案 '+field,{floor,npc,actual,value});
        }
        if(truth.preserved) {
            const [npc,key,value]=truth.preserved;
            if(g.getNpcProfile(npc)[key]!==value)stale++;
        }
        for (const [subject,target,expected] of truth.relations) {
            const actual=g.getNpcRelationsAtFloor(subject,floor)[target]?.stance||'';
            if(!relations.check(actual,expected))note('关系',{floor,subject,target,actual,expected});
        }
        if (truth.mind) {
            const {a,c,goal}=truth.mind;
            const target=g.beliefObservations.find(b=>b.npcId===a&&b.targetNpcId===c&&b.observedAtMsg===floor);
            if(!beliefs.check(target?.factId===rows[0]?.id?target?.stance:'','unaware'))note('判断',{floor,a});
            if(!beliefs.check(g.roleStatesAt(a,floor).find(s=>s.kind==='goal')?.content||'',goal))note('目标',{floor,a});
        }
        if (truth.private) probes.push({...truth.private,floor});
        if (turns%crew.length===0){
            const before=g.facts.size;
            await h.env.parseAndApplyGraphMarkup(message.mes,floor,g,{rawChat:chat,stamp:floorStamp(message)});
            assert.equal(g.facts.size,before,'重复到达产生额外事实，阶段 '+chapter);
            repeat++;
        }
    }
    // Check old testimony after later chapters and a serialization round trip.
    const saved=reload(g);
    let ownerHits=0,leaks=0;
    for (const {a,b,c,secret,envelope,floor} of probes){
        const queryText='那份'+envelope+'呢？',currentMsgId=chat.length;
        const prompt = async npcId=>{
            const req={npcId,queryText,currentMsgId,queryContext:{queryText,currentMsgId,presentNpcs:[npcId]}};
            const result=await saved.retrieveContextForNpc(req);
            return saved.buildEpistemicPrompt({...req,...result});
        };
        if((await prompt(a)).includes(secret))ownerHits++;
        const single=await prompt(b), group=await saved.buildSceneEpistemicPrompt([b,c],currentMsgId,queryText);
        if(single.includes(secret)||group.includes(secret)) {
            leaks++;
            note('秘密泄露',{floor,b,single:single.includes(secret),group:group.includes(secret)});
        }
    }
    const report={
        floors:chat.length,turns,roles:saved.npcs.size,repeat,probes:probes.length,ownerHits,leaks,duplicates,stale,
        events:events.score(),edges:edges.score(),profiles:profiles.score(),relations:relations.score(),mind:beliefs.score()
    };
    return {report,examples:Object.fromEntries(errors)};
}
