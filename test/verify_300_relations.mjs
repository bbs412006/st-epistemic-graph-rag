import test from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {exportGraphJson,importGraphJson} from '../graph_io.js';
import {floorStamp} from '../floor_source.js';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {applyNpcRelations} from '../role_turn.js';

const a='沈星', b='陆离', c='唐宁', prose='沈星信任陆离。';
const relation=(stance='信任',evidence=prose,props={})=>({from:a,to:b,stance,evidence,...props});
const graph=()=>{const g=new Graph();for(const n of [a,b,c])g.registerNpc(n);return g;};
const saved=g=>{const h=new Graph();h.deserialize(JSON.parse(JSON.stringify(g.serialize())));return h;};
const apply=(g,text,row,patch={})=>applyNpcRelations(g,{prose:text,relations:[row],contextNpcs:[a,b],floor:1,...patch});
const read=(g,floor=Infinity)=>g.getNpcRelationsAtFloor(a,floor)[b];
const line=(text,relations,present=[a,b])=>'<ta_zh>'+text+'</ta_zh><ta_graph_delta>'+JSON.stringify({present,trackedNpcs:[a,b,c],facts:[],grants:[],noNewFacts:true,relations})+'</ta_graph_delta>';

async function host(){
    const chat=[{is_user:true,name:'林舟',mes:'我信任沈星。',swipe_id:0},{name:'雾港',is_user:false,mes:'',swipe_id:0}];
    const {graph:g,ctx,idxSandbox:env}=await bootHarness({chat});
    Object.assign(ctx,{name1:'林舟',async saveMetadata(){}});
    Object.assign(env.getSettings(),{realtimeBuildMode:'inline',includeTags:'ta_zh',autoSeedProfileFromLore:false});
    return {g,async ingest(mes){
        chat[1].mes=mes;
        const report={};
        await env.parseAndApplyGraphMarkup(mes,1,g,{rawChat:chat,stamp:floorStamp(chat[1]),report});
        return report;
    }};
}

test('旧格式只从唯一明确的本人态度句救回正确字段，同一证据不复写',()=>{
    const g=graph();
    const legacy={from:a,to:b,stance:'信任',trust:'很高',note:'知道钥匙藏在书架上'};
    assert.equal(apply(g,prose,legacy),1);
    assert.equal(apply(g,prose,legacy),0);
    assert.deepEqual(read(g),{stance:'信任',trust:'',note:'',updatedAtMsg:1});
    assert.equal(g.npcs.get(a).relations[b].revisions[0].evidence,prose);
    assert.equal(apply(g,prose+prose,legacy,{floor:2}),0);
    assert.equal(apply(g,'沈星把蓝色信封交给陆离。',{...legacy,stance:'敌视'}),0);
    assert.equal(apply(g,'沈星对陆离的信任度很高。',relation('警觉','沈星对陆离的信任度很高。',{trust:'很高'}),{floor:2}),1);
    assert.deepEqual(read(g),{stance:'信任',trust:'很高',note:'',updatedAtMsg:2});
});

test('实名当面表态只记录本人的自述，听到不算同意，伪装和转述不予采信',()=>{
    const g=graph();
    const said='沈星当面对陆离说：“我信任你。”';
    const story=said+'陆离听到了沈星的话，没有表态。';
    const row={from:a,to:b,stance:'信任',trust:'很高',note:'知道钥匙藏在书架上'};
    assert.equal(apply(g,story,row),1);
    assert.deepEqual(read(g),{stance:'自述·信任',trust:'',note:'',updatedAtMsg:1});
    assert.equal(g.npcs.get(a).relations[b].revisions[0].evidence,said);
    assert.equal(apply(g,story,{...row,from:b,to:a}),0);
    assert.equal(apply(graph(),story,{...row,evidence:said}),1);
    assert.equal(apply(graph(),story,{...row,evidence:story}),1);
    for(const s of [said+'但其实是在骗他。','唐宁转述，'+said,'唐宁说：“'+said+'”',
        '沈星当面对陆离说：“我不信任你。”','沈星当面对唐宁说：“我信任你。”',
        '沈星对陆离说：“她信任你。”','沈星当面对陆离说：“我信任你？”']){
        assert.equal(apply(graph(),s,row),0,s);
    }
});

test('明确信任可写，否定、转述、调换方向、分句拼接及第三人的秘密均不可冒充证据',()=>{
    for(const s of ['如果沈星信任陆离。','沈星信任陆离吗？','沈星并不信任陆离。','唐宁以为沈星信任陆离。',
        '唐宁说：“沈星信任陆离。”','唐宁说：“是吗？沈星信任陆离。”','陆离信任沈星。','沈星假装信任陆离。',
        '沈星相信唐宁，陆离信任沈星。','唐宁听说，沈星信任陆离。','沈星信任陆离是假的。','沈星信任陆离的哥哥。','唐宁说，沈星信任陆离。','据唐宁推断，沈星信任陆离。']){
        assert.equal(apply(graph(),s,relation('信任',s)),0,s);
        assert.equal(apply(graph(),s,relation('信任','沈星信任陆离')),0,s);
    }
    const g=graph();
    assert.equal(apply(g,prose,relation(),{contextNpcs:[b,c]}),0);
    assert.equal(apply(g,prose,relation('信任','沈星敬重陆离。')),0);
    assert.equal(apply(g,'沈星不再信任陆离。',relation('不再信任','沈星不再信任陆离。')),1);
    const q='沈星对陆离心存戒备，陆离偷偷藏起了钥匙。';
    assert.equal(apply(g,q,relation('戒备',q,{note:'陆离偷偷藏起了钥匙'}),{floor:2}),1);
    assert.equal(read(g).stance,'戒备');
    assert.equal(read(g).note,'');
    assert.doesNotMatch(JSON.stringify(g.getPromptRelationsAtFloor(a)),/钥匙/);
    assert.equal(g.npcs.get(a).relations[b].revisions.at(-1).evidence,'沈星对陆离心存戒备');
    const both='沈星信任陆离，沈星对陆离的信任度很高。';
    assert.equal(apply(g,both,relation('信任',both,{trust:'很高'}),{floor:3}),1);
    assert.deepEqual(read(g),{stance:'信任',trust:'很高',note:'',updatedAtMsg:3});
});

test('自动关系依赖本人已获知的事实，撤知情、候选切换、读档与回填撤销按依据重放',async()=>{
    const g=graph();
    await g.ingestEvent({event:{id:'ev',messageId:1,participants:[a,b]},facts:[{id:'f-basis',content:prose}],epistemicGrants:[]});
    const row=relation('信任',prose,{factId:'local'});
    const opts={idMap:new Map([['local','f-basis']]),originEvent:'ev'};
    assert.equal(apply(g,prose,row,opts),0);
    g.grantKnowledge({npcId:a,factId:'f-basis',sourceType:'ACTOR',learnedAtMsg:1});
    assert.equal(apply(g,prose,row,opts),1);
    g.updateNpcRelation(a,b,{trust:'慎重'},{source:'manual',floor:1});
    const h=saved(g);
    assert.equal(read(h).stance,'信任');
    h.switchSwipeBranch(1,0,1);
    assert.equal(read(h),undefined);
    assert.ok(h.switchSwipeBranch(1,1,0));
    assert.equal(read(h).trust,'慎重');
    assert.equal(read(h).stance,'信任');
    h.revokeKnowledge(a,'f-basis');
    assert.equal(read(h).stance,'');
    assert.equal(read(h).trust,'慎重');
    g.retractProfileSources(new Set(['ev']));
    assert.deepEqual(read(g),{stance:'',trust:'慎重',note:'',updatedAtMsg:1});
});

test('一楼多段证据分别保存，撤掉其中一段保留其他段与作者手改',()=>{
    const g=graph();
    for (const id of ['a','b'])g.events.set(id,{id,messageId:1,participants:[a,b],backfill:{refs:[[1,'stamp']]}});
    assert.equal(apply(g,prose,relation(),{originEvent:'a'}),1);
    const q='沈星对陆离保持警惕。';
    assert.equal(apply(g,q,relation('警惕',q),{originEvent:'b'}),1);
    const h=saved(g);
    assert.equal(read(h).stance,'警惕');
    h.retractProfileSources(new Set(['b']));
    assert.equal(read(h).stance,'信任');
    h.updateNpcRelation(a,b,{stance:'亲友'},{floor:1,source:'manual'});
    assert.equal(apply(h,q,relation('警惕',q),{originEvent:'a'}),0);
    h.retractProfileSources(new Set(['a']));
    assert.equal(read(h).stance,'亲友');
});

test('内联及续写的关系不可借相邻段、计划、小总结作为依据，原句改写时撤回',async()=>{
    const {g,ingest}=await host();
    const bad={from:a,to:b,stance:'敌视',note:'认定陆离是叛徒'};
    await ingest(line('沈星把蓝色信封交给陆离。',[bad]));
    assert.equal(read(g),undefined);
    assert.doesNotMatch(g.buildEpistemicPrompt({npcId:a,queryText:b}),/叛徒|敌视/);
    assert.doesNotMatch(await g.buildSceneEpistemicPrompt([a,b],2,b),/叛徒|敌视/);
    await ingest('<ta_plan>'+prose+'</ta_plan>'+line('沈星系好鞋带。',[relation()])+'<ta_record>'+prose+'</ta_record>');
    assert.equal(read(g),undefined);
    await ingest(line('沈星系好鞋带。',[relation()])+line(prose,[]));
    assert.equal(read(g),undefined);
    await ingest(line(prose,[relation()]));
    assert.equal(read(g).stance,'信任');
    await ingest(line('沈星并不信任陆离。',[relation()]));
    assert.equal(read(g),undefined);
});


test('旧档自动印象须在选中分支原句中逐字段复核，缺原文或混合片段时不注入，不修改作者原档',async()=>{
    const g=graph(), note='掌握了暗门密码';
    const ev={id:'evt_msg_1',messageId:1,deltaStamp:'legacy',participants:[a,b]};
    g.events.set(ev.id,ev);
    g.updateNpcRelation(a,b,{stance:'信任',trust:'很高',note},{floor:1});
    const snapshot=structuredClone(g.npcs.get(a).relations[b]);
    assert.equal(read(g).note,note);
    assert.equal(g.getPromptRelationsAtFloor(a,2)[b],undefined);
    assert.equal(g.getPromptRelationsAtFloor(a,2,()=>'陆离信任沈星。')[b],undefined);
    const readVoiceSource=event=>event===ev?prose:'';
    assert.deepEqual(g.getPromptRelationsAtFloor(a,2,readVoiceSource)[b],
        {stance:'信任',trust:'',note:'',updatedAtMsg:1});
    for(const prompt of [g.buildEpistemicPrompt({npcId:a,readVoiceSource,queryText:b}),
        await g.buildSceneEpistemicPrompt([a,b],2,b,{readVoiceSource,presentNpcs:[a,b]})]){
        assert.match(prompt,/信任/);
        assert.doesNotMatch(prompt,/密码|很高/);
    }
    ev.segmentIds=['s'];
    assert.equal(g.getPromptRelationsAtFloor(a,2,readVoiceSource)[b],undefined);
    assert.deepEqual(g.npcs.get(a).relations[b],snapshot);
});

test('跨库导入重号事实和事件时重写依据，重复导入不重复年表',async()=>{
    const g=graph(), target=graph();
    await g.ingestEvent({event:{id:'ev',messageId:1,participants:[a,b]},facts:[{id:'proof',content:prose}],
        epistemicGrants:[{npcId:a,factId:'proof',sourceType:'ACTOR'}]});
    assert.equal(apply(g,prose,relation('信任',prose,{factId:'proof'}),{originEvent:'ev'}),1);
    await target.ingestEvent({event:{id:'ev',messageId:0,participants:[c]},facts:[{id:'proof',content:'唐宁擦桌子。'}],
        epistemicGrants:[{npcId:c,factId:'proof',sourceType:'ACTOR'}]});
    const data=exportGraphJson(g);
    for(let i=0;i<2;i++){
        assert.deepEqual((await importGraphJson(data,target)).warnings,[]);
        assert.equal(read(target).stance,'信任');
        const rows=target.npcs.get(a).relations[b].revisions;
        assert.equal(rows.length,1);
        assert.equal(rows[0].evidence,prose);
        assert.notEqual(rows[0].originEvent,'ev');
        const fact=target.facts.get(rows[0].next.evidenceFactId);
        assert.equal(fact.content,prose);
        assert.equal(fact.eventId,rows[0].originEvent);
    }
});

test('旧指纹同楼重复通知不重建旧事实，正文改写后必须失效',async()=>{
    const {g,ingest}=await host();
    const mes=line(prose,[relation()]);
    const payload=JSON.parse(mes.split('<ta_graph_delta>')[1].split('</ta_graph_delta>')[0]);
    await ingest(mes);
    const event=g.events.get('evt_msg_1');
    const player=g.personaIdAtFloor(1);
    const legacy=floorStamp({name:'0',mes:JSON.stringify([payload,[],...(player?[player,event.userStamp]:[]),
        {reviewFilter:event.reviewFilter,silent:false,stamp:event.floorStamp}])});
    assert.notEqual(event.deltaStamp,legacy);
    event.deltaStamp=legacy;
    await ingest(mes);
    assert.equal(g.events.get(event.id),event);
    await ingest(line('沈星怀疑陆离。',[relation()]));
    assert.equal(read(g),undefined);
});


test('错误因果引用不能通过同楼其他已知事实，未指定时可随同句知情证据撤回',async()=>{
    const g=graph();
    await g.ingestEvent({event:{id:'ev',messageId:1,participants:[a,b]},
        facts:[{id:'proof',content:prose},{id:'else',content:'沈星擦桌子。'}],
        epistemicGrants:['proof','else'].map(factId=>({npcId:a,factId,sourceType:'ACTOR'}))});
    assert.equal(apply(g,prose,relation('信任',prose,{factId:'else'}),{originEvent:'ev'}),0);
    assert.equal(apply(g,prose,relation(),{originEvent:'ev'}),1);
    assert.equal(g.npcs.get(a).relations[b].revisions[0].next.evidenceFactId,'proof');
    g.revokeKnowledge(a,'proof');
    assert.equal(read(g),undefined);
    assert.equal(apply(g,prose,relation(),{originEvent:'ev'}),0);
});

test('已登记的面具按原名独立形成印象，不能凭真名建反向印象',()=>{
    const g=graph(), mask='黑衣人', q='沈星警惕黑衣人。';
    g.registerNpc(mask);
    assert.equal(apply(g,q,relation('警惕',q,{to:mask})),1);
    assert.equal(g.getPromptRelationsAtFloor(a)[mask].stance,'警惕');
    g.registerNpc('Amy');
    const named='沈星信任Amy。';
    assert.equal(apply(g,named,relation('信任',named,{to:'Amy'})),1);
    assert.equal(apply(g,q,relation('警惕',q)),0);
    assert.equal(read(g),undefined);
});

test('续写各场景局部编号重启，关系变化跟随实际场景，后因撤销回到前次态度',async()=>{
    const {g,ingest}=await host();
    const segment=(color,location,stance)=>{
        const evidence=a+stance+b+'。', content=a+'把'+color+'色信封交给'+b+'。';
        const data={location,present:[a,b],trackedNpcs:[a,b],facts:[{id:'k',content}],
            grants:[{npcId:a,factId:'k',sourceType:'ACTOR',quote:content}],
            relations:[relation(stance,evidence,{factId:'k'})]};
        return '<ta_zh>'+content+evidence+'</ta_zh><ta_graph_delta>'+JSON.stringify(data)+'</ta_graph_delta>';
    };
    await ingest(segment('蓝','北港','信任')+segment('绿','南港','怀疑'));
    const changes=g.npcs.get(a).relations[b].revisions;
    assert.equal(changes.length,2);
    for(const [i,r] of changes.entries()){
        const f=g.facts.get(r.next.evidenceFactId);
        assert.equal(f.eventId,r.originEvent);
        assert.equal(g.events.get(f.eventId).location,i?'南港':'北港');
    }
    assert.equal(read(g).stance,'怀疑');
    g.revokeKnowledge(a,changes[1].next.evidenceFactId);
    assert.equal(read(g).stance,'信任');
});

test('遗忘或撤销旧知情后不带出关系，再次明确表态仍能独立建立；变更态度不沿用过期自动备注',async()=>{
    const g=graph();
    await g.ingestEvent({event:{id:'ev',messageId:1,participants:[a,b]},facts:[{id:'proof',content:prose}],
        epistemicGrants:[{npcId:a,factId:'proof',sourceType:'ACTOR'}]});
    const row=relation('信任',prose,{note:prose});
    assert.equal(apply(g,prose,row,{originEvent:'ev'}),1);
    assert.ok(g.forgetKnowledge(a,'proof',2));
    assert.equal(read(g,1).stance,'信任');
    assert.equal(read(g,2),undefined);
    g.revokeKnowledge(a,'proof');
    assert.equal(apply(g,prose,row,{floor:3}),1);
    assert.equal(read(g).note,prose);
    const changed='沈星怀疑陆离。';
    assert.equal(apply(g,changed,relation('怀疑',changed),{floor:4}),1);
    assert.equal(read(g,4).note,'');
    g.updateNpcRelation(a,b,{note:'作者保留'},{floor:5,source:'manual'});
    assert.equal(apply(g,prose,relation(),{floor:6}),1);
    assert.equal(read(g).note,'作者保留');
    assert.equal(read(g,3).note,prose);
});
