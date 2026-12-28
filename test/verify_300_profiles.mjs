import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { bootHarness } from './host_fixture.mjs';
import * as repair from '../npc_repair.js';

const a='沈星', b='陆离';
function graph() {
    const g=new Graph();
    g.registerNpc(a); g.registerNpc(b);
    return g;
}
const apply=(g,prose,patches=[],floor=2)=>g.applyStoryProfiles({floor,prose,roster:[a,b],patches});
const history=(g,id=a)=>g.getNpcProfileHistory(id).changes;
const reload=g=>{const h=new Graph();h.deserialize(JSON.parse(JSON.stringify(g.serialize())));return h;};
const claim=(quote,value='北港医生')=>({npc:a,role:value,quote});

test('C1 前置描述、时间状语和同句两名主体各自绑定原句，错误角色字段不得串写',()=>{
    for(const prose of ['穿着白大褂的沈星是北港医生。','门边的沈星是北港医生。','翌日，沈星是北港医生。']) {
        const g=graph();
        apply(g,prose,[claim(prose)]);
        assert.equal(g.getNpcProfile(a).role,'北港医生',prose);
        assert.equal(history(g).find(row=>row.key==='role').quote,prose);
    }
    const g=graph();
    const prose='沈星是北港医生，陆离是北港船长。';
    apply(g,prose,[claim(prose,'北港船长'),{npc:b,quote:prose,role:'北港医生'}]);
    assert.equal(g.getNpcProfile(a).role,'北港医生');
    assert.equal(g.getNpcProfile(b).role,'北港船长');
    assert.doesNotMatch(history(g)[0].quote,/陆离/);
    assert.equal(g.facts.size,0);
    assert.equal(g.knowledgeEdges.get(b).size,0);
});

test('连续明确的代词描述可用于人物档案，但不能跨场、越过其他人或从对白抄转',()=>{
    const g=graph();
    const prose='沈星推门进来。她有一头银发。';
    apply(g,prose,[{npc:a,quote:prose,appearance:'银发'}]);
    assert.match(g.getNpcProfile(a).appearance,/银发/);
    assert.match(history(g)[0].quote,/沈星.*她有一头银发/u);
    assert.equal(g.getNpcProfile(b).appearance,'');
    for(const text of ['沈星见到陆离。她有一头银发。','沈星推门进来。\n\n她有一头银发。',
        '沈星招呼了一位陌生人。她有一头银发。','沈星说：“她有一头银发。”','沈星走了。另一位医生进来。她有一头银发。']) {
        const h=graph();
        apply(h,text,[{npc:a,quote:text,appearance:'银发'}]);
        assert.equal(h.getNpcProfile(a).appearance,'',text);
    }
});

test('否定、错指、伪装、自述与受保护事实不能因前置状语或分句放宽而改写职业',()=>{
    for(const text of ['如果明天，沈星是北港医生。','传闻，沈星是北港医生。','陆离说，沈星是北港医生。',
        '陆离告诉沈星，他是北港医生。','陆离误以为穿着白大褂的沈星是北港医生。','沈星的姐姐是北港医生。',
        '沈星自称是北港医生。','沈星说：“我是北港医生。”','陆离说：“昨天。沈星是北港医生。”',
        '门边的沈星不是北港医生。','沈星是北港医生，这只是谣言。','其实，沈星是北港医生，但他一直隐瞒身份。']) {
        const g=graph();
        apply(g,text,[claim(text),claim('沈星是北港医生')]);
        assert.equal(g.getNpcProfile(a).role,'',text);
    }
    const g=graph(), prose='穿着白大褂的沈星是北港医生。';
    g.updateNpcProfile(a,{role:'旧值'},{source:'manual',floor:0});
    g.updateNpcProfile(a,{role:''},{source:'manual',floor:2});
    apply(g,prose,[claim(prose)],2);
    assert.equal(g.getNpcProfile(a).role,'');
    apply(g,prose,[claim(prose)],3);
    assert.equal(g.getNpcProfile(a).role,'北港医生');
});

test('逐字段原句只在历史可见，支持保存、换页、撤楼、同楼多次变化和全局手改',()=>{
    let g=graph();
    const one='沈星是北港医生。', two='沈星性格沉稳。',three='沈星正式升任急诊科主任。';
    apply(g,one+two,[],1);
    apply(g,three,[],3);
    g=reload(g);
    assert.deepEqual(history(g).filter(r=>r.key==='role').map(r=>r.quote),[three,one]);
    assert.equal(history(g).find(r=>r.key==='publicTraits').quote,two);
    assert.ok(!g.formatNpcProfileText(a).publicText.includes(three));
    assert.ok(!JSON.stringify(g.getNpcProfile(a)).includes(three));
    g.switchSwipeBranch(3,0,1);
    assert.equal(g.getNpcProfile(a).role,'北港医生');
    g=reload(g);
    g.switchSwipeBranch(3,1,0);
    assert.equal(history(g).find(r=>r.key==='role').quote,three);
    g.rollbackFloor(3);
    assert.equal(history(g).find(r=>r.key==='role').quote,one);
    g.updateNpcProfile(a,{role:'新职业'},{source:'manual',recordRevision:false});
    assert.ok(!JSON.stringify(g.getNpcProfileHistory(a)).includes(one));
    assert.ok(!JSON.stringify(g.npcs.get(a).profile).includes(one));
    const h=graph();
    apply(h,one+three,[claim(three,'急诊科主任'),claim(one)]);
    assert.deepEqual(history(h).filter(r=>r.key==='role').map(r=>r.quote),[three,one]);
    assert.equal(h.getNpcProfile(a).role,'急诊科主任');
});

const player=()=>({is_user:true,name:'林舟',mes:'继续。',swipe_id:0});
const ai=text=>({is_user:false,name:'旁白',mes:'<ta_zh>'+text+'</ta_zh>',swipe_id:0});
async function runRepair(bodies,init=()=>{}) {
    const chat=bodies.flatMap(t=>[player(),ai(t)]);
    const h=await bootHarness({chat,chatId:'profile-repair',withBridge:false});
    const {ctx,graph:g,idxSandbox:env,wandActions:ui}=h;
    Object.assign(ctx,{name1:'林舟',characterId:0,name2:'旁白',characters:[{name:'旁白',data:{}}],async saveMetadata(){},async saveChat(){}});
    Object.assign(env.getSettings(),{enabled:true,includeTags:'ta_zh',realtimeBuildMode:'inline',
        autoSeedProfileFromLore:false,autoJudgeRecall:false,autoHideCoveredFloors:false,
        summaryApi:{mode:'profile',profileId:'test'},analysisApi:{mode:'tavern'},vectorApi:{mode:'disabled'}});
    g.registerNpc(a);g.registerNpc(b);init(g);
    const requests=[];
    Object.assign(env,repair,{LongTermEpistemicGraph:Graph,structuredClone,clearTimeout,refreshMemoryPanel(){},
        async generateSummary(_cfg,req){
            const {sources}=JSON.parse(req.prompt.slice(req.prompt.indexOf('{')));
            requests.push(sources.length);
            return JSON.stringify({items:sources.map(({source,text})=>{
                const quote=['沈星是北港医生。','沈星正式升任急诊科主任。'].find(q=>text.includes(q));
                return {source,memories:[],profilePatches:quote?[claim(quote,quote.includes('升任')?'急诊科主任':'北港医生')]:[]};
            })});
        }});
    const result=await ui.repairNpc(a,'smart');
    return {g,result,requests};
}

test('C2 单人补缺按任务开始时的空项决定范围，跨批升职有效，撤去晋升来源恢复旧职位',async()=>{
    const docs=['沈星是北港医生。','沈星走进码头。','沈星正式升任急诊科主任。'];
    const {g,requests}=await runRepair(docs);
    assert.equal(requests.length,2);
    assert.equal(g.getNpcProfile(a).role,'急诊科主任');
    assert.equal(g.getNpcProfileAtFloor(a,1).role,'北港医生');
    assert.equal(g.facts.size,0);
    const event=[...g.events.values()].find(e=>e.messageId===5&&e.npcRepair);
    assert.ok(event);
    g.retractProfileSources(new Set([event.id]));
    assert.equal(g.getNpcProfile(a).role,'北港医生');
    const fixed=await runRepair(docs,g=>g.updateNpcProfile(a,{role:'船长'},{source:'story',floor:0}));
    assert.equal(fixed.g.getNpcProfile(a).role,'船长');
});

test('C3 单人补缺在长楼第二片识别完整原句，切点截掉假设前缀时不得把假设当事实',async()=>{
    const claimText='沈星是北港医生。';
    const {g}=await runRepair(['沈星在码头。'+'海风吹过。'.repeat(1320)+claimText]);
    assert.equal(g.getNpcProfile(a).role,'北港医生');
    assert.equal(history(g)[0].quote,claimText);
    const prefix='如果';
    const {g:h}=await runRepair(['潮'.repeat(6000-'旁白：'.length-prefix.length)+prefix+claimText]);
    assert.equal(h.getNpcProfile(a).role,'');
});

test('代词不能跨多人或未知受话者，姓名位置放宽后也不采纳假定与关系人的职业',()=>{
    for(const line of ['沈星问了白芷。她留着银发。','沈星扶起白芷。她留着银发。',
        '陆离和沈星进来，她留着银发。','陆离进来，沈星也进来，她留着银发。']){
        const g=graph();
        apply(g,line,[{npc:a,quote:line,appearance:'银发'}]);
        assert.equal(g.getNpcProfile(a).appearance,'',line);
    }
    for(const line of ['沈星是北港医生的姐姐。','只要条件成立，沈星是北港医生。','陆离下令，沈星担任北港医生。']){
        const g=graph();
        apply(g,line,[claim(line)]);
        assert.equal(g.getNpcProfile(a).role,'',line);
    }
});

test('旧档自动核对按楼还原原空字段的变化，第二次核对不重写，手改不覆盖',async()=>{
    const g=graph();
    g.updateNpcProfile(a,{appearance:'手工外貌'},{floor:0,source:'manual'});
    const lines={1:'沈星是北港医生，留着黑色短发。',3:'翌日，沈星正式升任急诊科主任。'};
    for(const floor of [3,1]){
        await g.ingestEvent({event:{id:'e'+floor,messageId:floor,participants:[a],floorStamp:'s'+floor},facts:[],epistemicGrants:[]});
    }
    const read=e=>lines[e.messageId];
    g.repairStoryRoles(read);
    assert.equal(g.getNpcProfileAtFloor(a,1).role,'北港医生');
    assert.equal(g.getNpcProfile(a).role,'急诊科主任');
    assert.equal(g.getNpcProfile(a).appearance,'手工外貌');
    assert.equal(g.repairStoryRoles(read).profiles,0);
    g.rollbackFloor(3);
    assert.equal(g.getNpcProfile(a).role,'北港医生');
});

test('原句关联真实事实编号，未验证的引用不能写入档案证明',async()=>{
    const g=graph(),q='沈星是北港医生。';
    await g.ingestEvent({event:{id:'e2',messageId:2,participants:[a]},facts:[{id:'f_real',content:q}],epistemicGrants:[]});
    apply(g,q,[{...claim(q),factId:'f_untrusted'}]);
    const row=history(reload(g))[0];
    assert.equal(row.factId,'f_real');
    assert.equal(row.quote,q);
    assert.equal(g.knowledgeEdges.get(a).size,0);
});

test('伪装名不能借自动档案在公开栏显示身份或职业',()=>{
    const g=graph(),name='青衣客',prose='青衣客是北港医生。';
    g.registerNpc(name);
    g.applyStoryProfiles({floor:1,prose,roster:[name],patches:[{npc:name,role:'北港医生',status:'北港医生',quote:prose}]});
    assert.equal(g.getNpcProfile(name).role,'');
    assert.equal(g.getNpcProfile(name).status,'');
});

test('描写外貌时只采纳明确身体特征，发言权、发票不算发色',()=>{
    for(const text of ['沈星有发言权。','沈星有一张发票。','沈星有一辆发电车。']) {
        const g=graph();
        apply(g,text);
        assert.equal(g.getNpcProfile(a).appearance,'',text);
    }
});

test('本地能从姓名前和同句描述提取穿戴，随后换装以新原句为准',()=>{
    const g=graph(),q='穿着白大褂的沈星是北港医生。',q2='翌日，沈星已经换上白衬衫。';
    apply(g,q,[],1);
    assert.equal(g.getNpcProfile(a).appearance,'白大褂');
    assert.equal(g.getNpcProfile(a).role,'北港医生');
    apply(g,q2,[],2);
    assert.equal(g.getNpcProfile(a).appearance,'白衬衫');
    assert.deepEqual(history(g).filter(r=>r.key==='appearance').map(r=>r.quote),[q2,q]);
    apply(g,'沈星准备换上绿色长裙。',[],3);
    assert.equal(g.getNpcProfile(a).appearance,'白衬衫');
});

test('同楼重审补缺再次传入两次职位更新，历史不应重复或覆盖最终值',()=>{
    const q='沈星是北港医生。沈星正式升任急诊科主任。';
    let g=graph();
    apply(g,q);
    g=reload(g);
    assert.deepEqual(apply(g,q),[]);
    assert.equal(g.getNpcProfile(a).role,'急诊科主任');
    assert.equal(history(g).filter(r=>r.key==='role').length,2);
    const h=graph(),twice=q+'沈星是北港医生。';
    apply(h,twice);
    assert.equal(h.getNpcProfile(a).role,'北港医生');
    assert.equal(history(h).filter(r=>r.key==='role').length,3);
    assert.deepEqual(apply(h,twice),[]);
});
