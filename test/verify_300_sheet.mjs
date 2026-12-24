import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { characterSheet } from '../character_sheet.js';

const npc='沈星', user='林舟';
function story() {
    const g=new Graph();
    g.registerNpc(npc);
    const {id}=g.bindPersona({name1:user,user_avatar:'owner.png',chat:[{name:user,is_user:true,mes:'走吧。'}]});
    const read=key=>{
        const s=g.getStructuredNpcProfile(id);
        if (key==='items') return (s.inventory||[]).flatMap(it=>[it.held&&`${it.name}（持有）`,it.owned&&`${it.name}（所有）`].filter(Boolean)).join('；');
        return s.fields?.[key] ?? g.getNpcProfile(id)[key] ?? '';
    };
    const put=async(floor,quote,entity,field,value,extra={})=>{
        const row={id:'s'+floor,content:quote,quote,entities:[entity],...(field&&{state:{entity,field,value}}),...extra};
        await g.ingestEvent({event:{id:'e'+floor,messageId:floor,participants:[npc]},facts:[row],epistemicGrants:[]},{skipEmbedding:true});
        g.projectProfileChanges([row],floor,quote);
        return g.facts.get(row.id);
    };
    const sheet=(limit=Infinity)=>characterSheet(g,npc,limit);
    const field=(label,limit)=>sheet(limit).filter(r=>r.label===label).map(r=>r.value).join('；');
    return {g,id,put,read,sheet,field};
}

test('C4 主角在时间前缀后接任，辞任解绑本职，手改及撤楼有效',async()=>{
    const {g,id,put,read}=story();
    await put(1,'翌日，林舟正式接任渡口主管。','user','职业','渡口主管');
    assert.equal(read('role'),'渡口主管');
    await put(2,'林舟辞去巡检一职。','user','职务','巡检');
    assert.equal(read('role'),'渡口主管');
    await put(3,'林舟辞去渡口主管一职。','user','职业','渡口主管');
    assert.equal(read('role'),'');
    assert.ok(g.getNpcProfileHistory(id).changes.some(r=>r.floor===3&&r.quote==='林舟辞去渡口主管一职。'));
    g.rollbackFloor(3);
    assert.equal(read('role'),'渡口主管');
    g.updateNpcProfile(id,{role:'自定'},{floor:3,source:'manual',recordRevision:true});
    await put(4,'林舟卸任渡口主管。','user','职务','渡口主管');
    assert.equal(read('role'),'自定');
    g.updateNpcProfile(id,{},{floor:5,source:'manual',unlockFields:['role'],recordRevision:false});
    assert.equal(read('role'),'');
    assert.equal(g.knowledgeEdges.get(id)?.size || 0,0);
});

test('计划、转述、命令、否定与他人任免不可改主角职务',async()=>{
    const {put,read}=story();
    const lines=['如果明天，林舟正式接任渡口主管。','沈星下令，林舟接任渡口主管。','据说，林舟接任渡口主管。','林舟请沈星接任渡口主管。','“林舟接任渡口主管。”','翌日，林舟拒绝接任渡口主管。','翌日，林舟的上司接任渡口主管。'];
    for(const [i,q] of lines.entries()) {
        await put(i+1,q,'user','职业','渡口主管');
        assert.equal(read('role'),'',q);
    }
});

test('物主、持有人和位置分开，重要物品与持有人两种写法能交接，撤楼重载可恢复',async()=>{
    const {g,put,read,field}=story();
    await put(1,'林舟拿到铜钥匙。','user','重要物品','铜钥匙');
    await put(2,'林舟接过银钥匙。','user','重要物品','银钥匙');
    await put(3,'林舟把铜钥匙交给沈星。','铜钥匙','持有人',npc);
    assert.doesNotMatch(read('items'),/铜钥匙/);
    assert.match(read('items'),/银钥匙/);
    assert.match(field('持有物品'),/铜钥匙/);
    await put(4,'铜钥匙属于林舟。','铜钥匙','物主','user');
    assert.match(read('items'),/铜钥匙（所有）/);
    await put(5,'沈星把铜钥匙放进书柜。','铜钥匙','存放位置','书柜');
    assert.match(field('存放位置'),/铜钥匙.*书柜/);
    await put(6,'沈星把铜钥匙归还给林舟。','铜钥匙','持有人','user');
    assert.equal(field('持有物品'),'');
    assert.match(read('items'),/铜钥匙（持有）/);
    g.deserialize(structuredClone(g.serialize()));
    assert.match(field('持有物品',3),/铜钥匙/);
    g.rollbackFloor(6);
    assert.match(field('持有物品'),/铜钥匙/);
    g.rollbackFloor(5);g.rollbackFloor(4);g.rollbackFloor(3);
    assert.match(read('items'),/铜钥匙/);
});

test('NPC 职业与任职、稳定外貌与穿戴分别保存，显式能力不授权，修订保留原句',async()=>{
    const {g,put,sheet,field}=story();
    await put(1,'沈星是北港医生。',npc,'职业','北港医生');
    await put(2,'沈星正式接任急诊科主任。',npc,'职务','急诊科主任');
    await put(3,'沈星留着黑色短发。',npc,'外貌','黑色短发');
    await put(4,'沈星穿着蓝色外套。',npc,'外貌','蓝色外套');
    await put(5,'沈星正式加入北港公会。',npc,'势力','北港公会');
    await put(6,'沈星学会了唇语。',npc,'能力','唇语');
    assert.equal(field('职业'),'北港医生');
    assert.equal(field('职务'),'急诊科主任');
    assert.equal(field('外貌'),'黑色短发');
    assert.equal(field('穿戴'),'蓝色外套');
    assert.equal(field('所属势力'),'北港公会');
    assert.equal(field('能力表现'),'唇语');
    assert.ok(!g.npcs.get(npc).abilities?.includes('唇语'));
    assert.equal(g.knowledgeEdges.get(npc).size,0);
    assert.ok(sheet().some(r=>r.value==='北港公会'&&r.floor===5&&r.quote==='沈星正式加入北港公会。'));
    assert.equal(field('职务',1),'');
    await put(7,'沈星辞去急诊科主任一职。',npc,'职务','急诊科主任');
    assert.equal(field('职务'),'');
    assert.equal(field('职业'),'北港医生');
    assert.equal(g.getNpcProfile(npc).role,'北港医生');
    g.rollbackFloor(7);
    assert.equal(field('职务'),'急诊科主任');
    g.updateNpcProfile(npc,{appearance:null,role:'手改职业'},{source:'manual',floor:8});
    assert.equal(field('职业'),'手改职业');
    assert.equal(field('职务'),'');
    assert.equal(field('外貌'),'');
    assert.equal(field('穿戴'),'');
});

test('多处伤势与处境分别生效，假设／未证实／隐秘的属性不进入扩展档案',async()=>{
    const {g,put,field,sheet}=story();
    await put(1,'沈星左臂受伤。',npc,'伤势','左臂受伤');
    await put(2,'沈星右腿骨折。',npc,'伤势','右腿骨折');
    await put(3,'沈星住院治疗。',npc,'处境','住院治疗');
    await put(4,'沈星左臂已经痊愈。',npc,'伤势','左臂已经痊愈');
    assert.match(field('伤势与健康'),/右腿骨折/);
    assert.match(field('伤势与健康'),/左臂.*痊愈/);
    assert.doesNotMatch(field('伤势与健康'),/左臂受伤/);
    assert.equal(field('当前处境'),'住院治疗');
    await put(5,'沈星打算加入北港。',npc,'势力','北港');
    await put(6,'沈星学会了隐身术。',npc,'能力','隐身术',{isSecret:true});
    await put(7,'沈星猜测林舟学会了唇语。',npc,'能力','唇语');
    await put(8,'沈星没有学会溜冰。',npc,'能力','溜冰');
    assert.equal(field('能力表现'),'');
    assert.equal(field('所属势力'),'');
    const before=sheet();
    g.deserialize(structuredClone(g.serialize()));
    assert.deepEqual(sheet(),before);
});

test('未绑定主角时仍可展示 NPC 的物品与能力，明文备份重建证据，不接收伪造能力',async()=>{
    const {exportGraphJson,importGraphJson}=await import('../graph_io.js');
    const g=new Graph();g.registerNpc(npc);
    const record=async (floor,quote,entity,field,value)=>{
        const f={id:'fact'+floor,content:quote,state:{entity,field,value}};
        await g.ingestEvent({event:{id:'e'+floor,messageId:floor,participants:[npc]},facts:[f],epistemicGrants:[]});
        g.projectProfileChanges([f],floor,quote);
    };
    await record(1,'沈星拿到银钥匙。',npc,'重要物品','银钥匙');
    await record(2,'沈星学会了唇语。',npc,'能力','唇语');
    await record(3,'沈星接任北港站长。',npc,'职务','北港站长');
    const copy=new Graph();
    const file=exportGraphJson(g);
    await importGraphJson(file,copy);
    assert.deepEqual(characterSheet(copy,npc),characterSheet(g,npc));
    assert.ok(!copy.npcs.get(npc).abilities?.includes('唇语'));
    copy.rollbackFloor(2);
    assert.doesNotMatch(JSON.stringify(characterSheet(copy,npc)),/唇语/);
    const tampered=typeof file==='string'?JSON.parse(file):file;
    tampered.events.find(e=>e.messageId===2).facts[0].sheetProof='沈星没有学会唇语。';
    const other=new Graph();await importGraphJson(tampered,other);
    assert.doesNotMatch(JSON.stringify(characterSheet(other,npc)),/唇语/);
});

test('跨楼重新分配物品，否定/另一件/错误的归属与穿戴不污染角色信息',async()=>{
    const {put,read,field}=story();
    await put(1,'沈星接过银钥匙。','银钥匙','持有人',npc);
    assert.match(field('持有物品'),/银钥匙/);
    await put(2,'林舟拿到银钥匙。','user','重要物品','银钥匙');
    assert.equal(field('持有物品'),'');
    await put(3,'沈星拿到另一把银钥匙。',npc,'重要物品','银钥匙');
    assert.match(read('items'),/银钥匙/);
    assert.equal(field('持有物品'),'');
    await put(4,'林舟未把银钥匙交给沈星。','银钥匙','持有人',npc);
    assert.match(read('items'),/银钥匙/);
    await put(5,'林舟亲眼目睹银钥匙属于沈星。','银钥匙','所有者','user');
    assert.doesNotMatch(read('items'),/所有/);
    await put(6,'沈星为林舟挑选了蓝色外套。',npc,'穿戴','蓝色外套');
    assert.equal(field('穿戴'),'');
    await put(7,'林舟归还了银钥匙。','user','重要物品','银钥匙');
    assert.equal(read('items'),'');
});

test('明确人名的非结构化辞任可结束职务。在两个先后到达的开场与新楼之间保持正确状态',async()=>{
    const {put,g,field}=story();
    await put(3,'沈星接任急诊科主任。',npc,'职务','急诊科主任');
    await put(1,'沈星是北港医生。',npc,'职业','北港医生');
    await put(5,'沈星辞去急诊科主任一职。',npc);
    assert.equal(field('职务'),'');
    assert.equal(g.getNpcProfile(npc).role,'北港医生');
    assert.equal(field('职务',3),'急诊科主任');
    g.rollbackFloor(5);
    assert.equal(field('职务'),'急诊科主任');
});

test('已伪装人物的身份不得从档案投影进入群像公开信息',async()=>{
    const {g,put}=story();
    g.registerNpc('黑衣人');
    await put(1,'黑衣人是北港医生。','黑衣人','职业','北港医生');
    assert.equal(g.getNpcProfile('黑衣人').role,'');
    assert.doesNotMatch(JSON.stringify(characterSheet(g,'黑衣人')),/北港医生/);
});

test('同一句写出的头发和穿戴分开回看，换装不覆盖稳定特征，切回原分支恢复衣着',()=>{
    const {g,field}=story();
    const first='沈星是北港医生，留着黑色短发，穿着蓝色外套。';
    const next='翌日，沈星已经换上白衬衫。';
    g.applyStoryProfiles({roster:[npc],prose:first,floor:1});
    g.applyStoryProfiles({roster:[npc],prose:next,floor:2});
    assert.equal(field('穿戴'),'白衬衫');
    assert.equal(field('外貌'),'黑色短发');
    assert.equal(field('穿戴',1),'蓝色外套');
    g.rollbackFloor(2);
    assert.equal(field('穿戴'),'蓝色外套');
    assert.equal(field('外貌'),'黑色短发');
});

test('职务与职业、外貌与衣着的事实索引互不覆盖',async()=>{
    const {put}=story();
    const job=await put(1,'沈星是北港医生。',npc,'职业','北港医生');
    await put(2,'沈星正式接任急诊科主任。',npc,'职务','急诊科主任');
    const hair=await put(3,'沈星留着黑色短发。',npc,'外貌','黑色短发');
    const coat=await put(4,'沈星穿着蓝色外套。',npc,'外貌','蓝色外套');
    const shirt=await put(5,'沈星换上白衬衫。',npc,'穿戴','白衬衫');
    assert.ok(!job.supersededBy);
    assert.ok(!hair.supersededBy);
    assert.equal(coat.supersededBy,shirt.id);
});

test('身份与非部位健康只显示一次，不能把代办和转交对象的亲属当本人',async()=>{
    const {put,field}=story();
    await put(1,'沈星陪同巡检到场。',npc,'身份','巡检');
    assert.equal(field('身份'),'');
    await put(2,'沈星是特派调查员。',npc,'身份','特派调查员');
    assert.equal(field('身份'),'特派调查员');
    assert.equal(field('职业'),'');
    await put(3,'沈星高烧不退。',npc,'健康','高烧不退');
    assert.equal(field('伤势与健康'),'高烧不退');
    assert.equal(field('当前处境'),'');
    await put(4,'林舟把铜钥匙交给沈星的朋友。','铜钥匙','持有人',npc);
    assert.equal(field('持有物品'),'');
});

test('2.x 旧档仅保留 roleChange 的物品重新核验，可在面板查看，无需重建',async()=>{
    const {g,put,field}=story();
    const f=await put(1,'林舟把铜钥匙交给沈星。','铜钥匙','持有人',npc);
    f.roleChange={item:'铜钥匙',field:'holder',value:npc,quote:'林舟把铜钥匙交给沈星。',at:0};
    delete f.sheetProof;
    g.deserialize(structuredClone(g.serialize()));
    assert.equal(field('持有物品'),'铜钥匙');
    g.facts.get(f.id).roleChange.quote='林舟没把铜钥匙交给沈星。';
    assert.equal(field('持有物品'),'');
});
