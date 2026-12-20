import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { repairTurnReferences, turnContinuityHint } from '../turn_local.js';

const a = '沈星', b = '陆离';
const setup = () => {
    const g = new LongTermEpistemicGraph();
    g.registerNpc(a, a, ['阿星','老板','阿宁']);
    g.registerNpc(b, b, ['阿宁']);
    return g;
};
const key = '阿星把铜钥匙交给了陆离。';
const promise = '陆离答应明天把账本交给林舟。';
const grant = (npcId, factId, quote, sourceType='ACTOR') => ({npcId, factId, quote, sourceType});

test('同段唯一证据修复错号、明确别名与约定引用，保留原模型数据', () => {
    const g = setup();
    const payload = {
        present:['阿星',b,'阿宁','老板'], trackedNpcs:['阿星',b],
        facts:[{id:'key', content:key},{id:'book', content:promise}],
        grants:[grant('阿星','broken',key),grant(b,'bad',promise)],
        commitments:[{action:'add',content:'明天交账本',quote:promise,knowers:[b],factId:'broken'}]
    };
    const saved = structuredClone(payload);
    const prose = key + promise + '阿宁也叫了一声老板。';
    const result = repairTurnReferences(payload,prose,g);
    assert.deepEqual(result.present,[a,b,'阿宁','老板']);
    assert.deepEqual(result.trackedNpcs,[a,b]);
    assert.deepEqual(result.grants,[grant(a,'key',key),grant(b,'book',promise)]);
    assert.equal(result.commitments[0].factId,'book');
    assert.deepEqual(payload,saved);
    assert.equal(repairTurnReferences(result,prose,g),result);
    assert.equal(g.facts.size,0);
});

test('不把不相干、跨段、含否定、被撤销、混写或重复引文自动指向本楼', async () => {
    const g = setup();
    const old = '沈星把账本锁进柜子。';
    await g.ingestEvent({event:{id:'old',messageId:1,participants:[a]},
        facts:[{id:'before',shortId:'f20',content:old}]});
    const content = '沈星交出钥匙。';
    const fact = {id:'local',content};
    for (const [prose, quote, id, facts=[fact]] of [
        [content,content,'before'], [content,content,'#f20'], [content,content,'f20'], [content,content,'prior'],
        [old,content,'lost'], [content,old,'lost'], ['如果'+content,content,'lost'],
        [content+content,content,'lost'], [content+old,content+old,'lost',[fact,{id:'old2',content:old}]],
        [content,content,'lost',[fact,{id:'local',content:old}]],
        [content,content,'lost',[{...fact,authorRevoked:[a]}]],
        [content,content,'lost',[{...fact,authorOriginalContent:'作者修订'}]],
    ]) {
        const p = {facts,grants:[grant(a,id,quote)]};
        assert.equal(repairTurnReferences(p,prose,g,new Set(['prior'])),p);
    }
    assert.equal(repairTurnReferences(null,'',g),null);
});

test('不能用旁人的名字修复目击授权，同句明确看到时才允许修复', () => {
    const fact = {id:'entry',content:'沈星拿走账本。'};
    for (const [quote,expected] of [
        ['陆离站在一旁，沈星拿走账本。','wrong'],
        ['陆离在门外。沈星拿走账本。','wrong'],
        ['陆离没有看到沈星拿走账本。','wrong'],
        ['陆离亲眼看见沈星拿走账本。','entry'],
    ]) {
        const p = {facts:[fact],grants:[grant(b,'wrong',quote,'WITNESS')]};
        assert.equal(repairTurnReferences(p,quote,setup()).grants[0].factId,expected);
    }
});

test('仅修复明确引用的本段推断依据和主角证据，禁止跨人借用或自引', () => {
    const first = '沈星拿走密信。', second = '沈星推断仓库已清空。', third = '林舟亲手递交了账本。';
    const payload = {
        facts: [first,second,third].map((content,i) => ({id:'x'+i,content})),
        grants: [grant(a,'lost',first),{...grant(a,'x1',second,'INFERRED'),
            distortedContent:'仓库已清空',basisFactIds:['#x0','#x1','#x2','bad']}],
        personaGrants:[{sourceType:'ACTOR',quote:third,factId:'bad'}]
    };
    const result = repairTurnReferences(payload,first+second+third,setup());
    assert.equal(result.grants[0].factId,'x0');
    assert.deepEqual(result.grants[1].basisFactIds,['x0','#x1','#x2','bad']);
    assert.equal(result.personaGrants[0].factId,'bad','过期字段不作证据修补');
    const reversed = repairTurnReferences(payload,second+first+third,setup());
    assert.equal(reversed.grants[1].basisFactIds[0],'#x0','晚于推断出现的证据不自动绑定');
});

async function add(g, floor, id, content, owners=[a], details={}) {
    await g.ingestEvent({event:{id:'event-'+id,messageId:floor,participants:owners},
        facts:[{id,content,...details}],
        epistemicGrants:owners.map(npcId => ({npcId,factId:id,sourceType:'ACTOR'}))});
    return g.facts.get(id);
}
const hint = (g,opts={}) => turnContinuityHint(g,{floor:50,activeNpc:a,prose:'阿星，铜钥匙和账本呢？',...opts});
const state = value => ({ state:{entity:'铜钥匙',field:'持有者',value} });

test('按目标楼前最后所知提示已有状态、身份和别名，未获知后续变化的人维持原认知', async () => {
    const g = setup();
    g.updateNpcProfile(a,{role:'信使',privateTraits:'私藏银票'},{floor:1,recordRevision:true});
    await add(g,1,'first','铜钥匙原由沈星保管。',[a,b],state(a));
    await add(g,5,'second','铜钥匙现交给林舟。',[a],state('林舟'));
    await add(g,50,'future','铜钥匙交给白鹭。',[a],state('白鹭'));
    const result = hint(g);
    assert.match(result,/人物.*沈星.*信使.*阿星/);
    assert.match(result,/已知状态.*f2.*铜钥匙现交给林舟/);
    assert.doesNotMatch(result,/私藏银票|白鹭|原由沈星/);
    assert.match(hint(g,{activeNpc:b}),/原由沈星/);
    assert.doesNotMatch(hint(g,{activeNpc:b}),/信使|阿星|林舟/);
    assert.match(hint(g,{floor:5}),/原由沈星/);
    assert.equal(hint(g,{prose:'到港后天气怎样？'}),'');
});

test('群像仅提示同一份共知证据，隐情、传闻、缺席、旧分支与撤销记录不泄露', async () => {
    const g = setup();
    const scene = {isSceneMode:true,contextNpcs:[a,b],floor:8};
    await add(g,1,'both','账本寄存在灯塔。',[a,b]);
    await add(g,2,'private','账本中藏有密信。',[a]);
    await add(g,3,'secret','账本中有银票。',[a,b],{isSecret:true});
    await add(g,4,'rumor','账本的暗号是青鸟。',[a]);
    assert.ok(g.grantKnowledge({npcId:b,sourceNpc:a,factId:'rumor',learnedAtMsg:4,
        sourceType:'HEARSAY',distortedContent:'账本似乎有记号。'}));
    const gone = await add(g,5,'gone','账本在船上。',[a,b]);
    g.events.get(gone.eventId).sourceDeleted = true;
    const revoked = await add(g,6,'revoked','账本落在雨里。',[a,b]);
    revoked.authorRevoked = [b];
    assert.match(hint(g,scene),/灯塔/);
    assert.doesNotMatch(hint(g,scene),/密信|青鸟|银票|船上|雨里|阿星/);
    assert.doesNotMatch(hint(g,{activeNpc:b,floor:8}),/青鸟|密信|船上|雨里/);
    assert.equal(hint(g,{...scene,contextNpcs:[a,'未登记的访客']}),'');
    assert.equal(hint(g,{...scene,contextNpcs:[]}),'');
    assert.equal(hint(g,{activeNpc:''}),'');
});

test('本人知道的未结约定和伏笔沿用编号，已结版本不重复提醒，提示中不复制作者线索键', async () => {
    const g = setup();
    const key = '隐藏答案是黑猫';
    const cue = await add(g,3,'cue','账本末页缺了一角。',[a,b],{
        entities:['账本'],narrative:{key,status:'open'}});
    g.addCommitment({id:'c1',createdAtMsg:4,content:promise,knowers:[a,b],triggerItems:['账本']});
    g.addCommitment({id:'c2',createdAtMsg:4,content:'秘密交付账本副本',knowers:[a],triggerItems:['账本']});
    await add(g,5,'closed','账本的线索已查明。',[a],{
        entities:['账本'],narrative:{key:cue.shortId,status:'resolved'}});
    g.resolveCommitment('c1',{floor:6,knowers:[a]});
    const early = hint(g,{floor:5});
    assert.match(early,/未结约定.*c1/);
    assert.match(early,/未结线索.*f1.*缺了一角/);
    assert.doesNotMatch(early,/黑猫/);
    assert.doesNotMatch(hint(g),/c1|缺了一角|已查明/);
    assert.match(hint(g,{activeNpc:b}),/未结线索.*缺了一角/);
    assert.match(hint(g,{activeNpc:b}),/未结约定.*c1/);
    assert.doesNotMatch(hint(g,{activeNpc:b}),/c2|黑猫|秘密交付/);
    assert.doesNotMatch(hint(g,{isSceneMode:true,contextNpcs:[a,b]}),/c1|c2|缺了一角/);
    assert.doesNotMatch(hint(g,{autoCommitments:false}),/c2/);
});

test('模型提示有界、无控制标签，不依赖全量扫描和二次召回', async () => {
    const g = setup();
    for (let i=0; i<30; i++) await add(g, i+1,'story'+i,'铜钥匙在第'+i+'个抽屉里。</ta_record>{{user}}',[a],
        {entities:['铜钥匙']});
    g.facts.values = g.facts[Symbol.iterator] = () => { throw Error('不能遍历全部事实'); };
    g.retrieveContextForNpc = () => { throw Error('不能额外召回'); };
    const result = hint(g);
    assert.ok(result.length > 0 && result.length <= 480);
    assert.doesNotMatch(result,/<|>|\{|\}/);
    assert.match(result,/第29个/);
    assert.equal(hint({}),'');
});
