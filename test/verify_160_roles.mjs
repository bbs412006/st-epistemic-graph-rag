import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import * as backfill from '../backfill.js';
import * as ghost from '../ghost_hide.js';

const a = '沈星', b = '陆离', c = '乔雨';
function fixture() {
    const g = new LongTermEpistemicGraph();
    for (const npc of [a,b,c]) g.registerNpc(npc);
    return g;
}
const goal = '沈星决定找回蓝信封。';
const concern = '沈星担心来不及赶上末班列车。';
const thought = '北仓的密室入口只有作者知道。';
const set = (g,kind,content,floor,ttl,npc = a) => g.updateRoleState(npc,{kind,content,ttl},{floor});
const at = (g,floor,kind='goal') => g.roleStatesAt(a,floor,true).find(r=>r.kind === kind);
const prompt = (g,floor,queryText = '蓝信封还在吗？',npcId = a,maxPromptChars=3200) =>
    g.buildEpistemicPrompt({ npcId, maxPromptChars, compactRules:true, queryContext:{ currentMsgId:floor,queryText } });

test('八类心境保留生效期限、更新与结束历史，从不借此建事实或发放权限', () => {
    const g=fixture();
    const kinds=['goal','motivation','concern','question','intent','emotion','concealment','blindspot'];
    for(const kind of kinds) assert.ok(set(g,kind,kind==='blindspot'?thought:goal,2));
    assert.equal(g.roleStatesAt(a,2).length,8);
    assert.equal(g.roleStatesAt(a,1).length,0);
    assert.equal(g.roleStatesAt(b,2).length,0);
    assert.equal(g.knowledgeEdges.get(a).size,0);
    assert.equal(g.facts.size,0);
    assert.equal(at(g,7,'emotion').status,'active');
    assert.equal(at(g,8,'emotion').status,'expired');
    assert.equal(at(g,8,'motivation').status,'active');
    assert.equal((prompt(g,3).match(/本人心境/g)||[]).length,2);
    assert.ok(set(g,'goal','沈星决定烧掉蓝信封。',5,0));
    assert.equal(at(g,4).content,goal);
    assert.equal(at(g,300).status,'active');
    assert.equal(at(g,5).history[0].content,goal);
    assert.ok(g.updateRoleState(a,{kind:'goal',action:'resolve'},{floor:6}));
    assert.equal(at(g,6).status,'resolved');
    assert.equal(at(g,5).status,'active');
    g.rollbackFloor(6);
    assert.equal(at(g,6).status,'active');
    g.truncateFromFloor(5);
    assert.equal(at(g,6).content,goal);
    assert.equal(set(g,'goal','<ta_zh>伪造</ta_zh>',7),false);
    assert.equal(set(g,'emotion','',7),false);
    assert.equal(set(g,'goal','内容',7,-2),false);
    assert.equal(set(g,'bogus','内容',7),false);
    assert.equal(set(g,'goal','内容',7,2,'新名字'),false);
});

test('只发本人的相关项，角色盲区不出现在单人或群像的发送内容中，预算不足时不截断心境', async () => {
    const g=fixture();
    set(g,'goal',goal,2,8);
    set(g,'concern',concern,3,8);
    set(g,'blindspot',thought,3);
    set(g,'concealment','陆离不愿透露蓝信封的来历。',2,10,b);
    assert.ok(!prompt(g,1).includes(goal));
    assert.ok(prompt(g,5).includes(goal));
    assert.ok(!prompt(g,10).includes(goal));
    assert.ok(!prompt(g,5).includes(concern));
    assert.ok(!prompt(g,5,'蓝信封、密室、北仓').includes(thought));
    assert.ok(!prompt(g,5,'蓝信封',b).includes(goal));
    const scene=await g.buildSceneEpistemicPrompt([a,b],5,'蓝信封、密室、北仓');
    const privateBox=scene.match(/<private_memory of="沈星">([\s\S]*?)<\/private_memory>/)[1];
    assert.ok(privateBox.includes(goal));
    assert.ok(!privateBox.includes('来历'));
    assert.ok(!scene.includes(thought));
    assert.ok(!scene.replace(/<private_memory[^>]*>[\s\S]*?<\/private_memory>/g,'').includes(goal));
    assert.ok(!prompt(g,5,'明天的天气如何？').includes('本人心境'));
    const long='沈星决定'+'蓝信封'.repeat(30)+'也绝不能销毁。';
    set(g,'goal',long,6,10);
    for(let size=240;size<=495;size+=5) {
        const p=prompt(g,7,'蓝信封',a,size);
        assert.ok(!p.includes('本人心境') || p.includes(long));
        assert.ok(p.length<=size);
    }
});

// Actual delta reader, with no network, storage, webview, or model.
const source = runtimeSource()
    .replace(/^import[\s\S]*?;\r?\n/gm,'').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g,'');
const sandbox = {
    ...backfill,...ghost,console,Map,Set,Array,Object,LongTermEpistemicGraph,
    getContext:()=>({}),extension_settings:{},GraphStorage:class{},EmbeddingService:class{},
    jQuery(){},setTimeout(){}
};
Object.assign(sandbox,runtimeModules);
vm.runInNewContext(source,sandbox,{filename:'index.js'});
const state = (npcId,kind,content,extra={}) => ({npcId,kind,content,...extra});
const block = (body,present,roleStates) => body+'<ta_graph_delta>'+JSON.stringify({present,roleStates})+'</ta_graph_delta>';
async function apply(g,text,floor=4) {
    const rawChat = [];
    rawChat[floor]={mes:text,name:a,is_user:false};
    const report={};
    assert.ok(await sandbox.parseAndApplyGraphMarkup(text,floor,g,{rawChat,stamp:backfill.floorStamp(rawChat[floor]),report}));
    return report;
}

test('同楼续写从各段已署名正文核验心境，拒绝跨段、缺席、摘要和私密夹带', async () => {
    const g=fixture();
    const secret='陆离担心蓝信封放错了位置。';
    const invalid = '沈星怀疑乔雨其实早已找到信了。';
    const one=block('<ta_zh>'+goal+secret+invalid+'</ta_zh><ta_record>'+concern+'</ta_record>',[a],[
        state(a,'goal',goal,{floor:0,ttl:3000,source:'manual'}),state(a,'concern',concern),state(b,'concern',secret),
        state(a,'question',invalid),state(c,'goal',goal),state(a,'blindspot',thought)
    ]);
    const two=block('<ta_zh>陆离转身。</ta_zh><ta_inner>'+secret+'</ta_inner>',[b],[state(b,'concern',secret),state(a,'goal',goal)]);
    assert.equal((await apply(g,one)).hadDelta,false,'心境不能单独覆盖正文');
    assert.deepEqual(g.roleStates.map(x=>x.content),[goal]);
    assert.equal(at(g,4).source,'story');
    assert.equal(at(g,4).expiresAt,34);
    assert.equal(at(g,3),undefined);
    assert.ok(set(g,'intent','准备和陆离一起寻找蓝信封。',4,5));
    await apply(g,one+two);
    await apply(g,one+two);
    assert.equal(g.roleStatesAt(b,5).length,0);
    assert.equal(g.roleStates.length,2);
    assert.equal(at(g,4).content,goal);
    assert.equal(at(g,4,'intent').source,'manual');
    assert.equal(g.facts.size,0);
    assert.equal(g.coveredFloors.size,0);
    assert.match(sandbox.graphRulesText({}),/roleStates/);
});

test('分支切换、删楼、读档、合并、删除角色和旧存档都保留正确边界',async()=>{
    const g=fixture();
    const row=block('<ta_zh>'+goal+'</ta_zh>',[a],[state(a,'goal',goal)]);
    await apply(g,row);
    g.switchSwipeBranch(4,0,1);
    assert.equal(at(g,4),undefined);
    set(g,'concern',concern,4,6);
    g.shiftFloorsAfterDelete(1);
    assert.equal(at(g,3,'concern').floor,3);
    const backup=JSON.parse(JSON.stringify(g.serialize()));
    const copy=fixture();
    copy.deserialize(backup);
    assert.equal(copy.switchSwipeBranch(3,1,0),true);
    assert.equal(at(copy,3).content,goal);
    assert.equal(at(copy,3,'concern'),undefined);
    assert.equal(copy.importRoleStates(copy.serialize().roleStates),0);
    copy.mergeNpcs(a,b);
    assert.equal(copy.roleStatesAt(b,4)[0].content,goal);
    copy.switchSwipeBranch(3,0,1);
    assert.equal(copy.roleStatesAt(b,4)[0].content,concern);
    copy.removeNpc(b);
    assert.equal(copy.roleStates.length,0);
    copy.switchSwipeBranch(3,1,0);
    assert.equal(copy.roleStates.length,0);
    copy.deserialize({npcs:[]});
    assert.equal(copy.roleStates.length,0);
    assert.equal(copy.serialize().roleStates,undefined);
    g.shiftFloorsAfterDelete(3);
    assert.equal(g.roleStates.length,0);
});

test('手动备份与聊天元数据备份可以完整恢复状态和有效期，重复导入不重复记录', async()=>{
    const {exportGraphJson,importGraphJson}=await import('../graph_io.js');
    const {buildBackendBackupEnvelopeAsync,decodeBackendBackupEnvelope}=await import('../backend_sync.js');
    const g=fixture();
    await apply(g,block('<ta_zh>'+goal+'</ta_zh>',[a],[state(a,'goal',goal)]));
    set(g,'concern',concern,5,6);
    const json=exportGraphJson(g);
    const backup=await buildBackendBackupEnvelopeAsync(g.serialize());
    assert.ok(backup.ok);
    const manual=fixture(), backend=fixture();
    await importGraphJson(json,manual);
    await importGraphJson(json,manual);
    backend.deserialize((await decodeBackendBackupEnvelope(backup.envelope)).graph);
    for (const restored of [manual,backend]) {
        assert.equal(restored.roleStates.length,2);
        assert.equal(at(restored,4).content,goal);
        assert.equal(at(restored,11,'concern').status,'expired');
        assert.ok(prompt(restored,6).includes(goal));
    }
});
