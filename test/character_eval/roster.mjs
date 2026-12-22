import assert from 'node:assert/strict';
import vm from 'node:vm';
import { setImmediate as tick } from 'node:timers/promises';
import * as lore from '../../lore_profile_sync.js';
import { host, ingest } from './evaluate.mjs';
import { crew, characterStory, ask, reply } from './story.mjs';

// Inspect just the roster line. The user query and the source already include
// the NPC, so a substring search of the full prompt would be a false positive.
export async function rosterProbe(mode) {
    const chat=[];
    const h=await host(chat,mode), {env,g,handlers,ui}=h;
    for(const turn of characterStory()){
        if(turn.chapter)break;
        chat.push(turn.user);
        await ingest(h,turn.message);
    }
    const target=crew.at(-1);
    assert.equal([...g.npcs.values()].filter(n=>!n.isProtagonist).length,crew.length);
    assert.equal([...g.npcs.keys()].at(-1),target);
    chat.push(ask(target));
    Object.assign(env.getSettings(),{speakerMode:'manual',activeSpeaker:target});
    const line=target+'签署了巡查协议。';
    const answer={present:[target],userPresent:[],trackedNpcs:[target],
        facts:[{id:'x',quote:line,content:line}],
        grants:[{npcId:target,factId:'x',quote:line,sourceType:'ACTOR'}]};
    const prompts=[];
    if(mode==='inline') {
        env.setExtensionPrompt=(key,value)=>{if (key==='epistemic_graph_rag_build' && value)prompts.push(value);};
        await env.epistemicGraphInterceptor(structuredClone(chat),8192,assert.fail,'normal');
    } else {
        Object.assign(env,lore,{async generateSummary(_cfg,req){
            prompts.push(req.prompt);
            return JSON.stringify(mode==='gap'?{items:[{source:0,participants:[target],...answer}]}:answer);
        }});
        const floor=chat.push(reply(line))-1;
        if(mode==='gap') await ui.start('gap');
        else {
            await handlers.get('message_received')(floor,'normal');
            await handlers.get('generation_ended')();
            for(let i=0;i<12;i++) {
                const queue=vm.runInNewContext('jobState.silentExtractChain',env);
                await queue;
                await tick();
                if(queue===vm.runInNewContext('jobState.silentExtractChain',env))break;
            }
        }
    }
    assert.equal(prompts.length,1,mode+' 简单签署只应构造一次请求');
    const list=prompts[0].split('\n').find(s=>/Known NPCs already|Known memory owners|已登记角色名|已有角色名/.test(s));
    assert.ok(list,mode+' 缺少名单');
    return {mode,size:crew.filter(n=>list.includes(n)).length,has60th:list.includes(target)};
}
