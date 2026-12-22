import test from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';

const mask='黑衣人', name='沈星', witness='陆离', other='唐宁';
const shared = prompt => prompt.replace(/<private_memory\b[^>]*>[\s\S]*?<\/private_memory>/gu,'');
const owned = (prompt,id) => prompt.split('<private_memory of="'+id+'">')[1]?.split('</private_memory>')[0] || '';
function story(){
    const g=new Graph();
    for(const id of [mask,name,witness,other]) g.registerNpc(id);
    return g;
}
async function add(g,floor,id,content,people,extra={}){
    await g.ingestEvent({event:{id:'e'+floor,messageId:floor,participants:people},
        facts:[{id,content,quote:content,entities:people,...extra}],
        epistemicGrants:people.map(npcId=>({npcId,factId:id,sourceType:'ACTOR',learnedAtMsg:floor}))});
}
function recall(g,npcId,turnText,presentNpcs,currentMsgId=100,topK=2){
    return g.retrieveContextForNpc({npcId,currentMsgId,queryText:turnText,topK,
        queryContext:{presentNpcs,queryText:turnText,turnText,currentMsgId}});
}
test('伪装角色与旁观者同场，身份和处境不能通过公共档案传给第三人',async()=>{
    const g=story();
    g.updateNpcProfile(mask,{role:'北港医生',appearance:'黑色兜帽',status:'受困于密令'},{source:'manual'});
    g.updateNpcProfile(witness,{role:'站长',privateTraits:'恐高'},{source:'manual'});
    const prompt=await g.buildSceneEpistemicPrompt([mask,witness,other],4,'看看门口的黑衣人。');
    assert.doesNotMatch(shared(prompt),/北港医生|受困于密令|站长|恐高/);
    assert.doesNotMatch(owned(prompt,other),/北港医生|受困于密令|站长|恐高/);
    assert.doesNotMatch(prompt,/北港医生|受困于密令/);
    assert.match(owned(prompt,witness),/站长/);
    assert.match(owned(prompt,witness),/恐高/);
    assert.match(prompt,/黑色兜帽/);
});
test('揭晓在本人可见后才关联旧称，撤回后不保留缓存、关系印象或提示暗示',async()=>{
    const g=story();
    const history='黑衣人曾把折好的纸船递给陆离。';
    await add(g,1,'boat',history,[witness,mask,other]);
    for(let n=2;n<=12;n++) await add(g,n,'u'+n,'陆离和唐宁检查了第'+n+'号舱的船灯。',[witness,other]);
    await add(g,15,'mask','黑衣人摘下面具，原来是沈星。',[witness,mask],{isSecret:true,entities:[mask,name]});
    g.updateNpcRelation(witness,mask,{stance:'警惕'},{floor:1,source:'manual'});
    const query='沈星和我以前发生过什么？';
    const prior=await recall(g,witness,query,[witness,name],14);
    assert.ok(!prior.activeFacts.some(f=>f.scoreBreakdown.identityBoost));
    const after=await recall(g,witness,query,[witness,name]);
    assert.ok(after.activeFacts.some(f=>f.factId==='boat' && f.scoreBreakdown.identityBoost));
    assert.ok(after.activeFacts.length<=2);
    const prompt=await g.buildSceneEpistemicPrompt([witness,other],18,query,{topK:3});
    assert.match(owned(prompt,witness),/黑衣人.*沈星/);
    assert.doesNotMatch(shared(prompt),/原来是沈星|黑衣人.*警惕/);
    assert.doesNotMatch(owned(prompt,other),/原来是沈星|黑衣人.*警惕/);
    assert.ok(!g.knowledgeAt(other,'mask'));
    g.rollbackFloor(15);
    const reverted=await recall(g,witness,query,[witness,name]);
    assert.ok(!reverted.activeFacts.some(f=>f.scoreBreakdown.identityBoost));
    const body=g.buildEpistemicPrompt({npcId:witness,...after,queryContext:{currentMsgId:18,queryText:query}});
    assert.doesNotMatch(body,/原来是沈星|黑衣人.*沈星/);
});
test('重逢优先最近一次双方有证据的共同经历，排除近来仅被提到的同名事件',async()=>{
    const g=story();
    await add(g,1,'first','沈星和陆离第一次在石桥边碰面。',[witness,name]);
    await add(g,7,'last','沈星把蓝色信封交给陆离。',[witness,name]);
    await add(g,8,'mention','陆离向唐宁提到了沈星。',[witness,other]);
    for(let n=9;n<21;n++)await add(g,n,'unrelated'+n,'陆离在第'+n+'号仓库里看见了沈星的照片。',[witness]);
    const turn='好久不见，沈星。还记得我们上次见面吗？';
    const result=await recall(g,witness,turn,[name,witness],70,1);
    assert.deepEqual(result.activeFacts.map(x=>x.factId),['last']);
    assert.ok(result.activeFacts[0].scoreBreakdown.reunionBoost);
    const no=await recall(g,witness,'展厅里有哪几张沈星的照片？',[name,witness],70,1);
    assert.ok(!no.activeFacts.some(f=>f.scoreBreakdown.reunionBoost));
    g.revokeKnowledge(witness,'last');
    const revoked=await recall(g,witness,turn,[name,witness],70,1);
    assert.deepEqual(revoked.activeFacts.map(x=>x.factId),['first']);
    const absent=await recall(g,other,turn,[name,other]);
    assert.ok(!absent.activeFacts.some(f=>f.scoreBreakdown.reunionBoost));
});
test('小预算优先完整证据，角色资料不截成半句，群像总长受限',async()=>{
    const g=story();
    const cast=[witness,name,other],text='沈星把蓝色信封交给陆离。';
    await add(g,1,'ticket',text,cast);
    for(const n of cast)g.updateNpcProfile(n,{role:'北港医生',appearance:'乌黑的长发'.repeat(25),privateTraits:'前半句'.repeat(41)+'其实不能用药'},{source:'manual'});
    for(const budget of [420,580,1024,1700,3200]){
        const r=await recall(g,witness,'蓝色信封',cast,3);
        const solo=g.buildEpistemicPrompt({npcId:witness,...r,maxPromptChars:budget,compactRules:true,queryContext:{currentMsgId:3,queryText:'蓝色信封'}});
        const scene=await g.buildSceneEpistemicPrompt(cast,3,'蓝色信封',{maxPromptChars:budget,compactRules:true});
        for(const content of [solo,scene]){
            assert.ok(content.length<=budget);
            assert.match(content,/蓝色信封/);
            assert.doesNotMatch(content,/前半句…|长发…/);
            if(content.includes('前半句'))assert.match(content,/其实不能用药/);
        }
    }
});
test('年表和口吻已移除，单人与群像都不再注入重复用语与原始台词',async()=>{
    const g=story();
    for (let n=1;n<=3;n++) await g.ingestEvent({event:{id:'v'+n,messageId:n,participants:[name],floorStamp:'v'+n}});
    const readVoiceSource=e=>'沈星说：“在下要去第'+e.messageId+'号船坞办秘密差事。”';
    const prompt=id=>g.buildEpistemicPrompt({npcId:id,queryContext:{currentMsgId:5},readVoiceSource});
    assert.doesNotMatch(prompt(name),/在下|本人用语/);
    assert.doesNotMatch(prompt(other),/在下/);
    const scene=await g.buildSceneEpistemicPrompt([name,other],5,'码头',{readVoiceSource});
    assert.doesNotMatch(owned(scene,name),/在下|本人用语/);
    assert.doesNotMatch(scene,/秘密差事/);
    assert.doesNotMatch(shared(scene),/在下/);
    assert.doesNotMatch(owned(scene,other),/在下/);
    g.rollbackFloor(3);
    assert.doesNotMatch(prompt(name),/在下/);
});
test('转述按来源回忆，近名与同称冲突不把旧事自动归给其中一人',async()=>{
    const g=story();
    await add(g,1,'boat','黑衣人把纸船递给陆离。',[witness,mask,other]);
    await add(g,8,'reveal','黑衣人就是沈星。',[witness,mask],{isSecret:true,entities:[mask,name]});
    g.registerNpc('沈星岚');
    assert.equal(g.grantKnowledge({npcId:other,sourceType:'HEARSAY',factId:'reveal',sourceNpc:witness,
        learnedAtMsg:12,distortedContent:'黑衣人就是沈星。'}),true);
    const rumor=await recall(g,other,'谁告诉你黑衣人是沈星？',[other,name],12);
    const heard=rumor.activeFacts.find(f=>f.factId==='reveal');
    assert.equal(heard?.sourceType,'HEARSAY');
    assert.ok(heard.scoreBreakdown.sourceBoost);
    assert.ok(!rumor.activeFacts.some(f=>f.scoreBreakdown.identityBoost));
    const account=g.buildEpistemicPrompt({npcId:other,...rumor,queryContext:{currentMsgId:12}});
    assert.match(account,/听【陆离】转述/);
    assert.doesNotMatch(account,/误以为/);
    const similar=await recall(g,witness,'沈星岚的事说来听听。',[witness,'沈星岚'],12);
    assert.ok(!similar.activeFacts.some(f=>f.scoreBreakdown.identityBoost));
    await add(g,15,'other','黑衣人就是唐宁。',[witness,mask],{entities:[mask,other]});
    const conflict=await recall(g,witness,'沈星的事说来听听。',[witness,name],15,5);
    assert.ok(!conflict.activeFacts.some(f=>f.scoreBreakdown.identityBoost));
});
test('失去原句支撑的身份事实不能通过旧授权、旧召回结果或档案重入',async()=>{
    const g=story();
    await add(g,8,'reveal','黑衣人就是沈星。',[witness,mask],{isSecret:true,entities:[mask,name]});
    const query='黑衣人是谁？';
    const cached=await recall(g,witness,query,[witness,mask]);
    assert.equal(cached.activeFacts[0]?.factId,'reveal');
    g.updateNpcProfile(mask,{appearance:'黑色兜帽，其实就是沈星。'},{source:'manual'});
    g.facts.get('reveal').identityQuote=false;
    g.graphVersion++;
    const stale=g.buildEpistemicPrompt({npcId:witness,...cached,queryContext:{currentMsgId:12}});
    assert.doesNotMatch(stale,/沈星/);
    const fresh=await recall(g,witness,query,[witness,mask]);
    assert.equal(fresh.activeFacts.length,0);
    assert.doesNotMatch(await g.buildSceneEpistemicPrompt([witness,mask,other],15,query),/沈星/);
});
test('新入场的角色只从与当前主角共同经历过的场景衔接',async()=>{
    const g=story();
    g.bindPersona({name1:'林舟',user_avatar:'zhou.png'});
    await add(g,1,'parcel','陆离把纸船交给林舟。',[witness]);
    await add(g,2,'other','陆离把纸船交给唐宁。',[witness,other]);
    const r=await recall(g,witness,'好久不见，还记得我们上次分别时的事吗？',[witness],15);
    assert.deepEqual(r.activeFacts.filter(f=>f.scoreBreakdown.reunionBoost).map(f=>f.factId),['parcel']);
});
test('重逢只唤醒亲见身份者自己的旧称约定，提到、缺席、转述和撤楼均不触发',async()=>{
    const g=story();
    g.addCommitment({id:'book',content:'下次见面归还旧书。',knowers:[witness,other],withNpcs:[mask],condition:'下次见面',createdAtMsg:1});
    await add(g,8,'reveal','黑衣人就是沈星。',[witness,mask],{isSecret:true,entities:[mask,name]});
    g.grantKnowledge({npcId:other,sourceType:'HEARSAY',factId:'reveal',sourceNpc:witness,learnedAtMsg:12,distortedContent:'黑衣人就是沈星。'});
    const cast=[witness,other,name];
    const reminders=(npc,queryText='好久不见。',presentNpcs=cast)=>g.getProactiveCommitmentsForNpc(npc,
        {currentMsgId:14,queryText,presentNpcs}).map(x=>x.commitment.id);
    assert.deepEqual(reminders(witness),['book']);
    assert.deepEqual(reminders(other),[]);
    assert.deepEqual(reminders(witness,'沈星已经离开。'),[]);
    assert.deepEqual(reminders(witness,'提到了沈星。',[witness]),[]);
    const scene=await g.buildSceneEpistemicPrompt(cast,14,'好久不见。');
    assert.match(owned(scene,witness),/归还旧书/);
    assert.doesNotMatch(owned(scene,other)+shared(scene),/归还旧书/);
    g.rollbackFloor(8);
    assert.deepEqual(reminders(witness),[]);
    assert.ok(!g.knowledgeAt(other,'reveal'));
});
