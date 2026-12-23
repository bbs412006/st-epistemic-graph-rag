import test from 'node:test';
import assert from 'node:assert/strict';
import {bootHarness} from './host_fixture.mjs';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {floorStamp} from '../floor_source.js';
import * as lore from '../lore_profile_sync.js';

const a='陆青',b='秦越',who='林舟';
const lines=['在海事处当值的陆青负责航道巡检。','陆青把一头银灰卷发挽进了帽子。','陆青因伤暂停出海，目前留在港区等候复查。','熟悉陆青的人都知道，陆青待人一向和气。','陆青始终对外隐瞒自己是密信的寄件人。'];
const values=['航道巡检','银灰卷发','留在港区等候复查','待人一向和气','密信的寄件人'];
const fields=['role','appearance','status','publicTraits','privateTraits'];
const body=lines.join('');
const user=()=>({is_user:true,name:who,mes:'用户私语，禁止带入补档。',swipe_id:0});
const ai=t=>({is_user:false,name:'雾港故事',swipe_id:0,
    mes:'<ta_plan>计划噪音</ta_plan><ta_zh>'+t+'</ta_zh><ta_hub>面板噪音</ta_hub><ta_record>摘要噪音</ta_record>'});
const data=(people=[a])=>({participants:people,trackedNpcs:people,facts:[],grants:[],noNewFacts:true});
const read=(g,id=a)=>fields.map(k=>g.getNpcProfile(id)[k]);
const reload=g=>g.deserialize(structuredClone(g.serialize()));
const pick=(person,text)=>person.sources.find(row=>row.text.includes(text))?.source;
const answer=(person)=>lines.map((quote,i)=>({npc:a,source:pick(person,quote),quote,[fields[i]]:values[i]}));
async function scenario({text=body,people=[a],rawData=[data(people)],book=[],mode='profile'}={}){
    const chat=[text].flat().flatMap(t=>[user(),ai(t)]);
    const {ctx,graph:g,idxSandbox:e,wandActions:ui}=await bootHarness({chatId:'profile-review',chat,withBridge:false});
    Object.assign(ctx,{name1:who,name2:'雾港故事',characterId:0,characters:[{name:'雾港故事',data:{character_book:{entries:book}}}],async saveMetadata(){},async saveChat(){}});
    const settings=e.getSettings();
    Object.assign(settings,{includeTags:'ta_zh',enabled:true,autoSeedProfileFromLore:true,autoJudgeRecall:false,
        autoHideCoveredFloors:false,summaryApi:{mode:'profile',profileId:'graph'},
        analysisApi:{mode,profileId:'review',thinkingLevel:'low'},vectorApi:{mode:'disabled'}});
    const requests=[],extractions=[],alignments=[];
    let model=({characters})=>({profilePatches:answer(characters[0])});
    Object.assign(e,lore,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(cfg,req){
            if (req.prompt.startsWith('目标角色：')) {
                alignments.push(req);
                return '{}'; // force fallback to the separate evidence review
            }
            if(req.systemPrompt.includes('HARO_PROFILE_REVIEW')){
                const packet=JSON.parse(req.prompt);
                requests.push({cfg,req,packet});
                return JSON.stringify(await model(packet,req));
            }
            extractions.push(req);
            if(extractions.length>2)throw Error('重复建图');
            return JSON.stringify({items:rawData.map((item,source)=>({source,...item}))});
        }});
    return {ctx,g,e,ui,settings,requests,extractions,alignments,reply(fn){model=fn;},run:()=>ui.start('gap')};
}

test('只有在场和无新增回执也可通过独立分析填入五个编辑字段，空近况不妨碍建档，重开不重复',async()=>{
    const h=await scenario();
    const result=await h.run();
    assert.equal(h.requests.length,1);
    const {cfg,req}=h.requests[0];
    assert.equal(cfg.profileId,'review');
    assert.equal(req.kind,'analysis');
    assert.equal(req.requireComplete,true);
    assert.doesNotMatch(req.prompt,/用户私语|计划噪音|摘要噪音|面板噪音/);
    assert.deepEqual(read(h.g),values);
    assert.equal(h.g.facts.size,0);
    assert.equal(h.g.knowledgeEdges.get(a).size,0);
    assert.equal(h.g.getNpcActivity(a).length,0);
    assert.equal(h.ui.characterStory,undefined);
    assert.equal(result.profileReview.fields,5);
    const changes=h.g.getNpcProfileHistory(a).changes;
    for(const [i,key] of fields.entries())assert.equal(changes.find(r=>r.key===key).quote,lines[i]);
    assert.doesNotMatch(h.g.formatNpcProfileText(a).publicText,/寄件人/);
    reload(h.g);
    await h.run();
    assert.deepEqual(read(h.g),values);
    assert.equal(h.requests.length,1);
    assert.equal(h.extractions.length,1);
    const ev=[...h.g.events.values()].find(r=>r.backfill);
    h.g.retractProfileSources(new Set([ev.id]));
    assert.deepEqual(read(h.g),fields.map(()=>''));
});

test('已核验的旧楼即使待补 0 楼也查档，复用建图配置但沿用分析思考设置，已填及锁空均不覆盖',async()=>{
    const h=await scenario({mode:'inherit'});
    const stamp=floorStamp(h.ctx.chat[1]);
    h.g.registerNpc(a);
    await h.g.ingestEvent({event:{id:'evt_msg_1',messageId:1,participants:[a],floorStamp:stamp,swipe:0,noNewFacts:true,coverageComplete:true,coveredPairFloors:[1]}});
    Object.assign(h.g.events.get('evt_msg_1'),{metadataOnly:true,noNewFacts:true,coveredPairFloors:[]});
    h.g.coveredFloors.set(1,stamp);
    h.g.updateNpcProfile(a,{role:'手改职业',appearance:'旧衣服'},{floor:1,source:'manual'});
    h.g.updateNpcProfile(a,{appearance:''},{floor:1,source:'manual'});
    assert.deepEqual(Array.from((await h.ui.previewBackfill()).plannedFloors),[]);
    await h.run();
    assert.equal(h.extractions.length,0);
    assert.equal(h.requests.length,1);
    const {cfg,req}=h.requests[0];
    assert.equal(cfg.profileId,'graph');assert.equal(cfg.thinkingLevel,'low');assert.equal(req.kind,'summary');
    assert.deepEqual(read(h.g),['手改职业','',...values.slice(2)]);
});

test('多角色合批，按原句与来源编号分开写入，拒绝借人、越过隐藏段、虚构职业或授予新能力',async()=>{
    const text='秦越把一头栗色卷发挽起来。';
    const h=await scenario({text:lines[1]+text,people:[a,b],book:[{keys:[a],comment:a,content:'陆青受雇于港口救援队，平日总是一丝不苟。\n【阶段二】\n未来是港务局长。'}]});
    h.reply(({characters})=>{
        const x=characters.find(c=>c.npc===a),y=characters.find(c=>c.npc===b);
        return {profilePatches:[
            {npc:a,source:pick(x,'港口救援队'),quote:'陆青受雇于港口救援队，平日总是一丝不苟。',role:'港口救援队',publicTraits:'一丝不苟',abilities:['读心']},
            {npc:b,source:pick(y,text),quote:text,appearance:'栗色卷发'},
            {npc:a,source:pick(y,text),quote:text,appearance:'栗色卷发'},
            {npc:b,source:pick(y,text),quote:text,role:'船长'},
            {npc:a,source:pick(x,lines[1]),quote:'未来是港务局长。',status:'港务局长'}
        ]};
    });
    await h.run();
    assert.equal(h.requests.length,1);
    assert.equal(h.requests[0].packet.characters.length,2);
    assert.doesNotMatch(h.requests[0].req.prompt,/局长/);
    assert.deepEqual(read(h.g),['港口救援队','','','一丝不苟','']);
    assert.deepEqual(read(h.g,b),['','栗色卷发','','','']);
    assert.ok(!h.g.npcs.get(a).abilities?.length);
    assert.equal(h.g.facts.size,0);
    reload(h.g);await h.run();
    assert.equal(h.requests.length,1);
});

test('分析失败保留已入库的事实，重试不重复建图，自动补档可关闭',async()=>{
    const signed='陆青签收了蓝色信封。';
    const h=await scenario({text:body+signed,rawData:[{...data(),noNewFacts:false,facts:[{id:'x',content:signed,quote:signed}],
        grants:[{npcId:a,factId:'x',quote:signed,sourceType:'ACTOR'}]}]});
    h.reply(()=>{throw Error('接口不可用')});
    const first=await h.run();
    assert.equal(first.profileReview.failed,1);
    assert.equal(h.g.facts.size,1);
    assert.equal(h.g.getNpcActivity(a).length,1);
    h.settings.autoSeedProfileFromLore=false;
    await h.run();
    assert.equal(h.requests.length,1);
    h.settings.autoSeedProfileFromLore=true;
    h.reply(({characters})=>({profilePatches:answer(characters[0])}));
    await h.run();
    assert.equal(h.extractions.length,1);
    assert.equal(h.requests.length,2);
    assert.deepEqual(read(h.g),values);
});

test('切换候选、接口、正文和停止期间丢弃迟到的补档，不把旧答案写回',async()=>{
    for(const change of ['swipe','route','body','card','book','stop']){
        const h=await scenario();
        h.reply(({characters})=>{
            if(change==='swipe')h.ctx.chat[1].swipe_id++;
            if(change==='route')h.settings.analysisApi.profileId='changed';
            if(change==='body')h.ctx.chat[1].mes+='新内容';
            if(change==='card')h.ctx.characters[0].data.description='已经换卡';
            if(change==='book')h.ctx.characters[0].data.character_book.entries.push({content:'新条目'});
            if(change==='stop')h.ui.stop();
            return {profilePatches:answer(characters[0])};
        });
        try {await h.run();}catch(e){assert.match(e.message,/变化|停止|切换/);}
        assert.equal(h.requests.length,1);
        assert.deepEqual(read(h.g),fields.map(()=>''));
    }
});

test('五名角色分两批串行核对，缩短的引文保留原句，重跑不重复请求',async()=>{
    const people=[a,b,'苏月','何远','周宁'];
    const text=people.map(n=>n+'把一头银灰卷发挽进了帽子。').join('');
    const h=await scenario({people,text});
    let active=0,peak=0;
    h.reply(async({characters})=>{
        active++;
        peak=Math.max(active,peak);
        await new Promise(done=>setTimeout(done,10));
        active--;
        return {profilePatches:characters.map(({npc,sources})=>({npc,source:sources[0].source,
            quote:'一头银灰卷发',appearance:'银灰卷发'}))};
    });
    const result=await h.run();
    assert.deepEqual(h.requests.map(r=>r.packet.characters.length),[4,1]);
    assert.equal(peak,1);
    assert.equal(result.profileReview.fields,5);
    for (const name of people) {
        assert.equal(h.g.getNpcProfile(name).appearance,'银灰卷发');
        assert.ok(h.g.getNpcProfileHistory(name).changes[0].quote.includes(name));
    }
    reload(h.g);await h.run();
    assert.equal(h.requests.length,2);
});

test('无在场名单的旧楼仍可用本人亲历核对，按姓名分段，隐藏章节和未来条目不输入分析',async()=>{
    const text='陆青签收了蓝色信封。';
    const h=await scenario({text,book:[{comment:'港区资料',content:
        '姓名：秦越\n身份：来访使者\n姓名：陆青\n身份：巡逻组成员\n职业：巡检员\n所属势力：北港公会\n# 隐藏身份\n职业：密探\n# 基础设定\n黑色卷发挽在脑后。\n【阶段二】\n白发。'}]});
    const stamp=floorStamp(h.ctx.chat[1]);
    await h.g.ingestEvent({event:{id:'evt_msg_1',messageId:1,participants:[a],floorStamp:stamp,swipe:0,coverageComplete:true,coveredPairFloors:[1]},
        facts:[{id:'envelope',content:text}],epistemicGrants:[{npcId:a,factId:'envelope',sourceType:'ACTOR'}]});
    h.g.events.get('evt_msg_1').participants=[];
    h.g.coveredFloors.set(1,stamp);
    h.reply(({characters:[x]})=>({profilePatches:[{source:pick(x,'卷发'),npc:a,quote:'黑色卷发挽在脑后。',appearance:'黑色卷发'}]}));
    await h.run();
    assert.equal(h.extractions.length,0);
    assert.equal(h.requests.length,1);
    assert.equal(h.alignments.length,1);
    assert.match(h.alignments[0].prompt,/黑色卷发/);
    assert.doesNotMatch(h.alignments[0].prompt,/使者|白发/);
    assert.doesNotMatch(h.requests[0].req.prompt,/使者|密探|白发/);
    const p=h.g.getNpcProfile(a);
    assert.deepEqual([p.identity,p.role,p.affiliation,p.appearance],['巡逻组成员','巡检员','北港公会','黑色卷发']);
    assert.equal(h.g.facts.size,1);
});

test('不合规回包可重试，失败与无资料分开记录，回填不在自动归档和仅世界书模式额外请求',async()=>{
    const h=await scenario();
    h.reply(()=>({items:[]}));
    const result=await h.run();
    assert.equal(result.profileReview.failed,1);
    assert.equal(result.profileReview.empty,1);
    assert.equal(result.profileReview.fields,0);
    await h.ui.start('book');
    await h.ui.start('transam_gaps');
    assert.equal(h.requests.length,1);
    h.reply(({characters})=>({profilePatches:answer(characters[0])}));
    assert.equal((await h.run()).profileReview.fields,5);
    assert.equal(h.extractions.length,1);
});

test('物品区分持有、所有和位置，伤势按部位更新，旧档可手动清空、回滚、导入和恢复',async()=>{
    const h=await scenario({text:['甲','乙','丙','丁','戊']});
    const g=h.g;
    g.registerNpc(a);g.registerNpc(b);
    async function record(at,quote,entity,field,value) {
        const f={id:'raw'+at,content:quote,quote,state:{entity,field,value}};
        await g.ingestEvent({event:{id:'event'+at,messageId:at,participants:[a,b]},facts:[f]});
        g.projectProfileChanges([f],at,quote);
    }
    const card=(at=Infinity)=>g.getStructuredNpcProfile(a,at);
    await record(1,'陆青左臂受伤。',a,'伤势','左臂受伤');
    await record(2,'陆青右腿骨折。',a,'伤势','右腿骨折');
    await record(3,'陆青住院治疗。',a,'处境','住院治疗');
    await record(4,'陆青左臂已经痊愈。',a,'伤势','左臂已经痊愈');
    await record(5,'铜钥匙属于陆青。','铜钥匙','所有者',a);
    await record(6,'陆青接过铜钥匙。',a,'重要物品','铜钥匙');
    await record(7,'陆青把铜钥匙放在木匣里。','铜钥匙','存放位置','木匣');
    assert.deepEqual(card().inventory,[{name:'铜钥匙',held:true,owned:true,location:'木匣'}]);
    assert.deepEqual(card().injuries.map(r=>r.part).sort(),['右腿','左臂']);
    assert.match(card().fields.health,/痊愈/);
    assert.match(card().fields.health,/骨折/);
    assert.doesNotMatch(card().fields.health,/左臂受伤/);
    assert.equal(card().fields.status,'住院治疗');
    assert.equal(card(2).fields.status,'');
    await record(8,'陆青把铜钥匙交给秦越。','铜钥匙','持有人',b);
    assert.deepEqual(card().inventory,[{name:'铜钥匙',held:false,owned:true,location:''}]);
    assert.equal(g.getStructuredNpcProfile(b).fields.items,'铜钥匙');
    assert.equal(card().fields.items,'');
    g.rollbackFloor(8);reload(g);
    assert.equal(card().fields.items,'铜钥匙');
    const view=h.ui.inspectNpcProfileHistory(a);
    const ok=await h.ui.saveNpcProfile(a,{items:'',affiliation:'航务局',identity:'常驻代表',
        __profileEdit:{...view,structured:true,npcId:a,before:{items:'铜钥匙',affiliation:'',identity:''}}});
    assert.ok(ok);
    assert.equal(card().fields.items,'');
    assert.ok(g.getNpcProfile(a).protectedFields.includes('items'));
    const {exportGraphJson,importGraphJson}=await import('../graph_io.js');
    const copy=new Graph();
    await importGraphJson(exportGraphJson(g),copy);
    const saved=copy.getStructuredNpcProfile(a);
    assert.equal(saved.fields.items,'');
    assert.equal(saved.fields.identity,'常驻代表');
    assert.equal(saved.fields.affiliation,'航务局');
    assert.ok(copy.getNpcProfile(a).protectedFields.includes('items'));
    copy.rollbackProfileAtFloor(view.floor);
    assert.equal(copy.getStructuredNpcProfile(a).fields.items,'铜钥匙');
    assert.equal(copy.getStructuredNpcProfile(a).fields.affiliation,'');
});

test('角色资料变化自动更新、手改保护，只取当前值，不在提示里重放年表或物品明细',async()=>{
    const g=new Graph();g.registerNpc(a);
    const apply=(floor,prose)=>g.applyStoryProfiles({floor,roster:[a],prose});
    apply(1,'陆青的公开身份为巡检代表。陆青正式加入北港公会。');
    apply(2,'陆青加入南港公会。');
    assert.equal(g.getNpcProfileAtFloor(a,1).affiliation,'北港公会');
    assert.equal(g.getNpcProfile(a).affiliation,'南港公会');
    g.updateNpcProfile(a,{items:'保密钥匙',health:'右肩扭伤',identity:'北港代表'},{source:'manual',floor:3});
    apply(4,'陆青的公开身份为南港代表。');
    assert.equal(g.getNpcProfile(a).identity,'北港代表');
    const current=g.formatNpcProfileText(a).publicText;
    assert.doesNotMatch(current,/保密钥匙|北港公会|人物年表|口吻/);
    assert.equal(current.split('南港公会').length,2);
    g.rollbackFloor(4);g.rollbackFloor(3);g.rollbackFloor(2);reload(g);
    assert.equal(g.getNpcProfile(a).identity,'巡检代表');
    assert.equal(g.getNpcProfile(a).affiliation,'北港公会');
});

test('同一批次多件物品各有原句，漏填 state 的明确交接也能更新并在撤楼后回滚',async()=>{
    const text=['陆青随身携带铜钥匙。','陆青手持船票。'];
    const h=await scenario({text:text.join('')});
    h.reply(({characters:[x]})=>({profilePatches:text.map((quote,i)=>({
        source:pick(x,quote),npc:a,quote,items:['铜钥匙','船票'][i]}))}));
    await h.run();
    const g=h.g;
    g.registerNpc(b);
    assert.deepEqual(g.getStructuredNpcProfile(a).inventory.map(r=>r.name),['铜钥匙','船票']);
    const move=async(n,content)=>{
        const fact={id:'move'+n,content,quote:content};
        await g.ingestEvent({event:{id:'m'+n,messageId:n,participants:[a,b]},facts:[fact]});
        g.projectProfileChanges([fact],n,content);
        reload(g);
    };
    await move(2,'陆青打算把铜钥匙交给秦越。');
    assert.equal(g.getStructuredNpcProfile(b).fields.items,'');
    await move(3,'陆青把铜钥匙交给秦越。');
    assert.equal(g.getStructuredNpcProfile(b).fields.items,'铜钥匙');
    assert.equal(g.getStructuredNpcProfile(a).fields.items,'船票');
    g.rollbackFloor(3);
    assert.equal(g.getStructuredNpcProfile(a).fields.items,'铜钥匙；船票');
    assert.equal(g.getStructuredNpcProfile(b).fields.items,'');
});

test('历史视图不受未来的清空影响，旧版混合伤势从处境拆出，手工清空后提示词同步',()=>{
    const g=new Graph();g.registerNpc(a);
    g.updateNpcProfile(a,{status:'右手腕扭伤；停职调查'},{floor:1,source:'story'});
    const card=n=>g.getStructuredNpcProfile(a,n);
    assert.equal(card(1).fields.health,'右手腕扭伤');
    assert.equal(card(1).fields.status,'停职调查');
    g.updateNpcProfile(a,{health:''},{floor:2,source:'manual',projected:['health']});
    reload(g);
    assert.equal(card(1).fields.health,'右手腕扭伤');
    assert.equal(card(2).fields.health,'');
    assert.doesNotMatch(g.formatNpcProfileText(a).publicText,/扭伤/);
    assert.match(g.formatNpcProfileText(a).publicText,/停职调查/);
});
