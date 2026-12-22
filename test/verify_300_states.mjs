import assert from 'node:assert/strict';
import test from 'node:test';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';

const a='沈星', b='陆离';
const question='沈星怀疑有人调包了船票。', other='沈星想知道老张为何失踪。';
const goal='沈星决定找回蓝信封。';
const item=(kind,content,npcId=a)=>({kind,content,npcId});
const make=()=>{
    const g=new Graph();
    for(const id of [a,b])g.registerNpc(id);
    return g;
};
async function add(g, floor, items, prose=items.map(p=>p.content).join('')) {
    const id='scene'+floor;
    await g.ingestEvent({event:{id,messageId:floor,participants:[a,b]},facts:[],epistemicGrants:[]});
    return g.recordStoryStates(items,id,0,prose);
}
async function know(g, floor, content, who=a, sourceType='ACTOR') {
    const id='fact'+floor;
    await g.ingestEvent({event:{id:'outcome'+floor,messageId:floor,participants:[a,b]},
        facts:[{id,content}],epistemicGrants:[{npcId:who,factId:id,sourceType,learnedAtMsg:floor}]});
    return id;
}
const lines=(g,queryText,currentMsgId=2,npcId=a)=>g.roleStateLines(npcId,{queryText,currentMsgId});
const copy=g=>{const h=new Graph();h.deserialize(JSON.parse(JSON.stringify(g.serialize())));return h;};

test('D1 同楼两条疑问均保留且能分别按话题唤起，重放不重复，最多发送两条',async()=>{
    const g=make(), items=[item('question',question),item('question',other)];
    assert.equal(await add(g,1,items),2);
    assert.equal(g.recordStoryStates(items,'scene1',0,question+other),0);
    assert.equal(g.roleStatesAt(a,2).length,2);
    assert.match(lines(g,'船票被调包').join(''),/船票/);
    assert.doesNotMatch(lines(g,'船票被调包').join(''),/老张/);
    assert.match(lines(g,'老张失踪',230).join(''),/老张/);
    assert.deepEqual(lines(g,'船票',2,b),[]);
    await add(g,3,[item('question','沈星怀疑蓝信封是假的。')]);
    assert.equal(lines(g,'老张失踪、船票被调包、蓝信封',4).length,2);
    const h=copy(g);
    assert.equal(h.roleStatesAt(a,4).length,3);
    assert.equal(h.importRoleStates(g.roleStates),0);
    assert.equal(h.facts.size,0);
    assert.equal(h.knowledgeEdges.get(a).size,0);
});

test('只按本人明确查明的议题结案，撤销知情或改分支时可重新开案',async()=>{
    const g=make();
    const get=(t=99)=>g.roleStatesAt(a,t).find(x=>x.content===question);
    await add(g,1,[item('question',question),item('question',other)]);
    await know(g,3,'陆离查明船票被调包了。',b);
    await know(g,5,'沈星还没有查明船票被调包的事。');
    await know(g,7,'沈星查明了车票被调包的事。');
    assert.equal(get().status,'active');
    const id=await know(g,9,'沈星查明船票确实被调包了。');
    assert.equal(get(8).status,'active');
    assert.equal(get().status,'resolved');
    assert.equal(get().resolvedAt,9);
    assert.equal(get().resolutionFactId,id);
    assert.equal(g.roleStatesAt(a,10).find(x=>x.content===other).status,'active');
    assert.deepEqual(lines(g,'船票',10),[]);
    assert.ok(g.revokeKnowledge(a,id));
    assert.equal(get().status,'active');
    await know(g,11,'沈星确认船票被调包了。');
    assert.equal(get().status,'resolved');
    g.rollbackFloor(11);
    assert.equal(get().status,'active');
});

test('长期目标只按明确且匹配的个人结果结案，短情绪继续衰减',async()=>{
    const g=make();
    await add(g,1,[item('goal',goal),item('emotion','沈星感到有些害怕。')]);
    await know(g,5,'沈星打算找回蓝信封。');
    await know(g,7,'陆离找回了蓝信封。',a,'WITNESS');
    await know(g,9,'沈星找回了蓝信封的照片。');
    const pick=(kind,floor=301)=>g.roleStatesAt(a,floor).find(x=>x.kind===kind);
    assert.equal(pick('emotion',7).status,'expired');
    assert.equal(pick('goal').status,'active');
    assert.match(lines(g,'蓝信封',301).join(''),/找回蓝信封/);
    await know(g,305,'沈星终于找回了蓝信封。');
    assert.equal(pick('goal',305).status,'resolved');
    g.switchSwipeBranch(305,0,1);
    assert.equal(pick('goal',306).status,'active');
    g.switchSwipeBranch(305,1,0);
    assert.equal(pick('goal',306).status,'resolved');
    await add(g,307,[item('goal',goal)]);
    assert.equal(pick('goal',307).status,'active');
    await know(g,309,'沈星放弃了找回蓝信封。');
    assert.equal(pick('goal',309).status,'resolved');
});

test('同一段内的具名动作和唯一代词可用，拒绝跨段、多人、否定、转述及真相旁白',async()=>{
    const g=make();
    const q='沈星咬了咬牙，决定找回蓝信封。', pronoun='她怀疑陆离想带走船票。';
    assert.equal(await add(g,1,[item('goal',q),item('question',pronoun)],q+'沈星停住脚步。'+pronoun),2);
    assert.match(lines(g,'船票').join(''),/怀疑陆离想带走船票/);
    const more='沈星望向窗外。她想知道老张为何失踪。';
    assert.equal(await add(g,2,[item('question',more)]),1);
    for (const prose of [
        '沈星走到陆离旁边。'+pronoun,'沈星转身。\n\n'+pronoun,
        '陆离望向沈星。'+pronoun,'沈星转身。另一人走近。'+pronoun,
        '“沈星走到码头。”'+pronoun,'沈星说：“'+pronoun+'”',
        '沈星心想，倘若明天有空，她决定找回蓝信封。','沈星拒绝了请求，决定找回蓝信封。',
        '沈星咬了咬牙，陆离决定找回蓝信封。','沈星想知道老张为何失踪，其实是陆离带走了他。',
        '沈星原以为船票还在手中。','沈星误以为船票还在手中。','沈星怀疑船票被调包，却不知道真正的主人已失踪。'
    ]) {
        const items=[item('question',pronoun),item('question',prose),item('goal',prose)];
        assert.equal(await add(g,4,items,prose),0,prose);
    }
    assert.equal(g.knowledgeEdges.get(a).size,0);
});

test('同类多个事项可分别手动结束，拒绝过时选择，同楼删改与导入不会串项',async()=>{
    const g=make();
    const changes=[item('question',question),item('question',other)];
    await add(g,1,changes);
    const row=g.roleStatesAt(a,2).find(x=>x.content===other);
    assert.ok(row.topicKey);
    assert.equal(g.updateRoleState(a,{action:'resolve',kind:'question'},{floor:3}),false);
    assert.equal(g.updateRoleState(a,{action:'resolve',kind:'question',topicKey:'stale'},{floor:3}),false);
    assert.ok(g.updateRoleState(a,{action:'resolve',kind:'question',topicKey:row.topicKey},{floor:3}));
    const h=copy(g);
    assert.equal(h.roleStatesAt(a,3).find(x=>x.content===other).status,'resolved');
    assert.equal(h.roleStatesAt(a,3).find(x=>x.content===question).status,'active');
    h.rollbackFloor(3);
    assert.equal(h.roleStatesAt(a,3).filter(x=>x.status==='active').length,2);
    h.switchSwipeBranch(1,0,1);
    assert.equal(h.roleStatesAt(a,3).length,0);
    h.switchSwipeBranch(1,1,0);
    assert.equal(h.roleStatesAt(a,3).length,2);
    for(const content of ['弄清红色车票的来源','找到码头丢失的钥匙']) {
        assert.ok(h.updateRoleState(a,{kind:'goal',content,separate:true,ttl:4},{floor:4}));
    }
    assert.equal(h.roleStatesAt(a,7).filter(x=>x.kind==='goal'&&x.status==='active').length,2);
    assert.equal(h.roleStatesAt(a,8).filter(x=>x.kind==='goal'&&x.status==='expired').length,2);
});

test('亲眼核实同一容器的内容才结束本人的猜想，不把误判标签或事实答案倒给其他人',async()=>{
    const g=make();
    const guess='沈星以为蓝信封里装的是船票。';
    await add(g,1,[item('question',guess)]);
    assert.deepEqual(lines(g,'蓝信封',3).length,1);
    assert.doesNotMatch(lines(g,'蓝信封',3).join(''),/误以为|错误|真相|钥匙/);
    await know(g,3,'陆离发现蓝信封里装的是钥匙。',b);
    await know(g,4,'沈星确认蓝信封就在桌上。');
    await know(g,5,'沈星确认绿信封里装的是钥匙。');
    assert.match(lines(g,'蓝信封',6).join(''),/船票/);
    const id=await know(g,8,'沈星亲眼看见蓝信封里装的是钥匙。',a,'WITNESS');
    assert.equal(g.roleStatesAt(a,9)[0].resolutionFactId,id);
    assert.equal(lines(g,'蓝信封',9).length,0);
    assert.equal(lines(g,'蓝信封',9,b).length,0);
    assert.equal(g.forgetKnowledge(a,id,10),true);
    assert.match(lines(g,'蓝信封',10).join(''),/船票/);
    assert.equal(lines(g,'蓝信封',9).length,0);
});

test('手改期限与旧存档中的结束记录保留，不重启已结算的旧议题',async()=>{
    const g=make();
    await add(g,1,[item('goal',goal)]);
    g.roleStates.push({kind:'goal',content:goal,npcId:a,source:'manual',segment:0,floor:3,ttl:0,resolved:true});
    const h=copy(g);
    assert.equal(h.roleStatesAt(a,4).length,1);
    assert.equal(h.roleStatesAt(a,4)[0].status,'resolved');
    assert.deepEqual(lines(h,'蓝信封',80),[]);
    assert.ok(h.updateRoleState(a,{kind:'question',content:'想知道顾问何时到场',separate:true,ttl:0},{floor:5}));
    const first=h.roleStatesAt(a,5)[0];
    assert.ok(h.updateRoleState(a,{kind:'question',topicKey:first.topicKey,action:'resolve'},{floor:5}));
    assert.equal(h.roleStatesAt(a,6).filter(x=>x.kind==='question'&&x.status==='active').length,0);
    assert.ok(h.updateRoleState(a,{kind:'question',content:'想知道顾问何时到场',separate:true,ttl:0},{floor:7}));
    assert.equal(h.updateRoleState(a,{kind:'question',topicKey:first.topicKey,action:'resolve'},{floor:8}),false);
    assert.equal(h.roleStatesAt(a,9)[0].status,'active');
});

test('跨段唯一代词也不采信，重复引文或意图归属不明时不记',async()=>{
    const g=make(), patch=item('question','她想知道老张为何失踪。');
    assert.equal(await add(g,1,[patch],'沈星停下脚步。\n\n'+patch.content),0);
    assert.equal(await add(g,2,[patch],'沈星停下脚步。'+patch.content+'陆离走出。'+patch.content),0);
    assert.equal(await add(g,3,[patch],'沈星望着一个陌生人。'+patch.content),0);
    assert.equal(await add(g,4,[item('question','沈星怀疑陆离有事瞒着她。')]),1);
    assert.deepEqual(lines(g,'我想知道一件事',160),[]);
});

test('同类多项先结案再重开，历史仍保留旧结算楼及事实依据',async()=>{
    const g=make(), goalRow=item('goal',goal);
    await add(g,1,[goalRow]);
    const id=await know(g,2,'沈星找回蓝信封。');
    await add(g,3,[goalRow]);
    const [row]=g.roleStatesAt(a,5,true);
    assert.equal(row.status,'active');
    assert.equal(row.history[0].status,'resolved');
    assert.equal(row.history[0].resolutionFactId,id);
    assert.equal(row.history[0].resolvedAt,2);
});

test('同一问题改变判断时旧想法转为历史，别的独立问题仍在，人工记录不被自动核销',async()=>{
    const g=make();
    const first='沈星以为蓝信封里装的是船票。', later='沈星猜想蓝信封里装的是相片。';
    await add(g,1,[item('question',first),item('question',other)]);
    await add(g,3,[item('question',later)]);
    const rows=g.roleStatesAt(a,4,true);
    assert.equal(rows.length,2);
    assert.equal(rows[0].content,later);
    assert.equal(rows[0].history[0].content,first);
    assert.doesNotMatch(lines(g,'蓝信封',4).join(''),/船票/);
    g.rollbackFloor(3);
    assert.match(lines(g,'蓝信封',4).join(''),/船票/);
    assert.ok(g.updateRoleState(a,{kind:'question',content:first,separate:true,ttl:0},{floor:5}));
    await know(g,6,'沈星确认蓝信封里装的是钥匙。');
    assert.match(lines(g,'蓝信封',7).join(''),/船票/);
    assert.equal(await add(g,8,[item('question',later)]),0);
});

test('拒绝“她”“我”指代其他角色的误归属，同名、断句及问题语气保守处理',async()=>{
    const g=make();
    const row=item('question','她怀疑蓝色船票被调包。');
    assert.equal(await add(g,1,[row],'沈星的同事来了。'+row.content),0);
    g.registerNpc('沈星辰');
    assert.equal(await add(g,2,[row],'沈星辰走过来。'+row.content),0);
    const hyp='沈星决定找回蓝信封？';
    assert.equal(await add(g,3,[item('goal',hyp)]),0);
    const wrong='沈星打算放弃寻找失物吗？';
    assert.equal(await add(g,4,[item('goal',wrong)]),0);
});

test('情绪基调只汇总本人不同楼层近期一致情绪，覆盖、过期、撤楼后重新投影',async()=>{
    const {characterDisposition}=await import('../role_states.js');
    const g=make(), mood=(floor=Infinity,id=a)=>characterDisposition(g,id,floor).find(r=>r.label==='情绪基调');
    const first='沈星感到紧张。',second='沈星心里有些不安。';
    await add(g,1,[item('emotion',first),item('emotion',second)]);
    assert.equal(mood(),undefined);
    await add(g,3,[item('emotion','沈星感到十分焦虑。')]);
    assert.equal(mood(2),undefined);
    assert.equal(mood(3,b),undefined);
    assert.equal(mood().floor,3);
    assert.match(mood().value,/焦虑/);
    assert.match(mood().value,/不安/);
    assert.equal(mood(7),undefined);
    await add(g,5,[item('emotion','沈星感到欣喜。')]);
    assert.equal(mood(),undefined);
    g.rollbackFloor(5);
    assert.ok(mood());
    assert.equal(g.updateRoleState(a,{action:'resolve',kind:'emotion'},{floor:5}),true);
    assert.equal(mood(),undefined);
    g.rollbackFloor(5);
    g.rollbackFloor(3);
    assert.equal(mood(),undefined);
});

test('原则只接受具名明确宣言，直接自述保留语气，不从个别行为推断，不进模型提示',async()=>{
    const {characterDisposition}=await import('../role_states.js');
    const g=make(), card=(id=a,floor=Infinity)=>characterDisposition(g,id,floor);
    const plain='沈星的底线是绝不伤害孩子。', quote='沈星说：“我绝不背叛同伴。”';
    assert.equal(await add(g,1,[item('principle',plain)]),1);
    assert.equal(await add(g,3,[item('principle',quote)]),1);
    const h=copy(g);
    assert.equal(characterDisposition(h,a,700).length,2);
    assert.equal(card(b).length,0);
    assert.equal(card(a,2)[0].quote,plain);
    assert.equal(card()[0].quote,quote);
    assert.match(card()[0].value,/自述/);
    assert.equal(card()[1].label,'原则');
    assert.deepEqual(lines(g,'同伴、孩子、底线',4),[]);
    assert.equal(g.facts.size,0);
    assert.equal(g.knowledgeEdges.get(a).size,0);
    for(const prose of ['沈星绝不会背叛同伴吗？','陆离说：“沈星绝不背叛同伴。”','沈星被迫说：“我绝不背叛同伴。”',
        '沈星说：“我想也许我绝不背叛同伴。”','沈星假装绝不会背叛同伴。','沈星抱起了孩子。',
        '沈星说：“我绝不背叛同伴。陆离心里另有打算。”','沈星绝不会想到钥匙在柜里。','沈星绝不会知道钥匙在哪里。']) {
        assert.equal(await add(g,5,[item('principle',prose)]),0,prose);
    }
    g.rollbackFloor(3);
    assert.equal(card().length,1);
    g.updateRoleState(a,{kind:'principle',content:'不得向平民开枪。',separate:true},{floor:5});
    assert.equal(card().length,2);
    assert.equal(card()[0].quote,'');
});

test('本人明确否定原有判断才能结束疑惑，“没有查明”不触发',async()=>{
    const g=make();
    await add(g,1,[item('question',question)]);
    await know(g,3,'沈星没有查明船票是否被调包。');
    assert.match(lines(g,'船票',3).join(''),/怀疑/);
    await know(g,5,'沈星查明船票并没有被调包。');
    assert.equal(lines(g,'船票',5).length,0);
});

test('同人不同目标分别跟进，隐瞒事项只按本人的披露结束，手工项独立',async()=>{
    const g=make();
    const hide='沈星隐瞒了蓝信封的去向。';
    await add(g,1,[item('concealment',hide),item('goal','沈星决定找回蓝信封。'),item('goal','沈星决定找回黑信封。')]);
    await know(g,3,'陆离公布了蓝信封的去向。',b);
    await know(g,5,'沈星找回了蓝信封。');
    const status=t=>g.roleStatesAt(a,10).find(x=>x.content.includes(t)).status;
    assert.equal(status('隐瞒'),'active');
    assert.equal(status('找回蓝'),'resolved');
    assert.equal(status('找回黑'),'active');
    await know(g,7,'沈星公开了蓝信封的去向。');
    assert.equal(status('隐瞒'),'resolved');
    await add(g,8,[item('emotion','沈星感到焦虑。')]);
    assert.equal(g.updateRoleState(a,{kind:'emotion',content:'暗暗担心病情',separate:true},{floor:9}),true);
    const auto=g.roleStatesAt(a,10).find(x=>x.content.includes('焦虑'));
    assert.ok(g.updateRoleState(a,{kind:'emotion',action:'resolve',topicKey:auto.topicKey},{floor:10}));
    assert.equal(status('焦虑'),'resolved');
    assert.equal(status('担心病情'),'active');
});

test('主角处于代词回溯的上下文时不能串入配角内心，单独的唯一主语可跨行',async()=>{
    const g=make(), obs=item('question','她怀疑船票被调包。');
    g.bindPersona({name1:'林舟',user_avatar:'avatar.png',chat:[{name:'林舟',is_user:true,mes:'出发'}]});
    assert.equal(await add(g,1,[obs],'沈星盯着林舟。'+obs.content),0);
    assert.equal(await add(g,2,[obs],'沈星握紧拳头。\n'+obs.content),1);
});

test('直接情绪谓词也适用，不把“觉得别人生气”聚合成本人感受',async()=>{
    const g=make();
    assert.equal(await add(g,1,[item('emotion','沈星很生气。')]),1);
    assert.equal(await add(g,3,[item('emotion','沈星感到愤怒。')]),1);
    const {characterDisposition}=await import('../role_states.js');
    assert.match(characterDisposition(g,a)[0].value,/生气/);
    assert.equal(await add(g,5,[item('emotion','沈星觉得陆离很生气。')]),1);
    assert.equal(characterDisposition(g,a).length,0);
});
