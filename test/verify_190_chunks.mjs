import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeTurnResponses, splitTurnSources } from '../turn_chunks.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { buildSilentTurnExtractionMessages } from '../lore_profile_sync.js';

const a = '沈星', b = '陆离';
const key = '沈星把钥匙收进口袋。', ledger = '陆离答应明晚交出账本。';
const quiet = { facts: [], grants: [] };
const fact = (content, id = 'f1') => ({ id, content, quote: content });
const grant = (npcId, quote, factId = 'f1') => ({ npcId, quote, factId, sourceType: 'ACTOR' });
const first = { present:[a], userPresent:[a], facts:[fact(key)], grants:[grant(a,key)] };
const second = { present:[b], userPresent:[b], facts:[fact(ledger)], grants:[grant(b,ledger)],
    commitments:[{ action:'add', content:'明晚交出账本', knowers:[b], quote:ledger, factId:'f1' }] };
const piece = (assistantStart, assistantText, payload) => ({ assistantStart, assistantText, payload });
const merged = (one, two) => mergeTurnResponses([piece(0, key, one), piece(key.length,ledger,two)]);

function reconstruct(parts, field, input, limit) {
    let restored = '';
    for (const part of parts) {
        const source = part[field + 'Text'], start = part[field + 'Start'];
        if (!source) continue;
        assert.ok(source.length <= limit);
        assert.equal(source, input.slice(start,start+source.length));
        assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(source));
        assert.ok(start <= restored.length, '不得丢失片段之间的字');
        restored += source.slice(restored.length - start);
    }
    assert.equal(restored, input);
}

test('普通回合仅发送一次，保留原始正文、用户话语及旧版响应字段', () => {
    const assistantText = key.padEnd(4200, '。'), userText = '你好。'.padEnd(1400,'字');
    const parts = splitTurnSources({ assistantText,userText });
    assert.equal(parts.length, 1);
    assert.equal(parts[0].assistantText, assistantText);
    assert.equal(parts[0].userText, userText);
    assert.deepEqual(mergeTurnResponses([{ ...parts[0], payload:first }]), first);
    assert.deepEqual(splitTurnSources({userText}), []);
});

test('长用户与长正文全量线性分片，真实提示含尾句，保留代理对与换行', () => {
    const assistantText = '风'.repeat(4199) + '🌙' + '海浪轻拍甲板。\r\n'.repeat(1190) + ledger;
    const userText = '嗯'.repeat(1399) + '🌗' + '看得见吗？'.repeat(520) + '收尾';
    const parts = splitTurnSources({assistantText,userText});
    assert.equal(parts.filter(p => p.userText && p.assistantText).length,1);
    assert.ok(parts.length < 8);
    reconstruct(parts,'assistant',assistantText,4200);
    reconstruct(parts,'user',userText,1400);
    for (const [i,part] of parts.entries()) {
        assert.equal(part.partIndex, i);
        assert.equal(part.partCount, parts.length);
        const prompt = buildSilentTurnExtractionMessages(part)[1].content;
        assert.ok(prompt.includes(part.assistantText) && prompt.includes(part.userText));
    }
    assert.ok(parts.at(-1).assistantText.endsWith(ledger));
});

test('优先按场景切开，普通段落保留少量衔接，绝不复制完整前片', () => {
    const start = '秋雨。'.repeat(1100) + '\n';
    const scene = splitTurnSources({assistantText:start + '---\n' + '清晨。'.repeat(600)});
    assert.equal(scene[0].assistantText, start);
    assert.ok(scene[1].assistantText.startsWith('---'));
    const normal = splitTurnSources({assistantText:start + '骤雨。'.repeat(600)});
    assert.equal(normal[0].assistantText, start);
    assert.ok(normal[1].assistantStart < start.length);
    assert.ok(normal[1].assistantStart >= start.length - 175);
});

test('只补局部正文，合并重叠缺口，定位失败绝不以整楼或小总结兜底', () => {
    const assistantText = '无关起首。' + '雨。'.repeat(650) + key + ledger + '风。'.repeat(650) + ledger + '晴。'.repeat(650) + '无关结尾。';
    const userText = '私人想法';
    const gaps = [{ text:ledger,start:assistantText.lastIndexOf(ledger) }, {text:key}, {text:key}];
    const plan = splitTurnSources({assistantText,userText,gaps});
    assert.equal(plan.length, 2);
    assert.ok(plan[0].assistantText.includes(key));
    assert.ok(plan[1].assistantStart > assistantText.indexOf(ledger));
    assert.ok(plan[1].assistantText.includes(ledger));
    for (const p of plan) {
        assert.ok(p.targeted && !p.userText && p.assistantText.length < 300);
        assert.doesNotMatch(p.assistantText, /无关/);
    }
    const missing = [{ text:'只在摘要里。' }, { text:key, start:0 }];
    assert.deepEqual(splitTurnSources({assistantText,gaps:missing}), []);
    const mixed = splitTurnSources({assistantText,gaps:[...missing,{text:key}]});
    assert.ok(mergeTurnResponses(mixed.map(p => ({...p,payload:first}))).incompleteExtraction);
});

test('不同片的 f1 分别重编号，保留引用、角色、伏笔和长楼先后，晚到者不能听到用户发言', async () => {
    const note = '沈星把钥匙挂回墙上。';
    const old = { ...first, storyTime:'第1天·早上', trackedNpcs:[a],
        profilePatches:{[a]:{appearance:'蓝衣'}}, aliases:{[a]:['阿星']} };
    const clue = { key:'旧账本', status:'open', importance:2 };
    const next = { ...second, storyTime:'第1天·晚上', present:[a,b],
        facts:[{...fact(ledger),narrative:clue},{...fact(note,2),supersedesFactId:'f1'}],
        grants:[grant(b,ledger),grant(a,note,2)],
        personaGrants:[{sourceType:'INFERRED',factId:2,basisFactIds:['f1'],quote:note}],
        profilePatches:[{npc:b,status:'到场'}],aliases:{[a]:'小星'},relations:[{from:b,to:a,stance:'感谢'}] };
    const parts = [piece(0,key,old),piece(key.length,ledger + note,next)].map((p,i) => ({...p,partIndex:i,partCount:2}));
    const snapshot = JSON.stringify(parts);
    const result = mergeTurnResponses([...parts].reverse());
    assert.equal(JSON.stringify(parts), snapshot);
    assert.ok(!result.incompleteExtraction);
    const [before, promise, after] = result.facts;
    assert.notEqual(before.id, promise.id);
    assert.deepEqual(result.facts.map(f => f.orderIndex),[0,1,2]);
    assert.deepEqual(result.facts.map(f => f.storyTime), [old.storyTime,next.storyTime,next.storyTime]);
    assert.deepEqual(result.grants.map(g => g.factId),[before.id,promise.id,after.id]);
    assert.equal(after.supersedesFactId,promise.id);
    assert.equal(result.personaGrants[0].factId,after.id);
    assert.deepEqual(result.personaGrants[0].basisFactIds,[promise.id]);
    assert.equal(result.commitments[0].factId,promise.id);
    assert.deepEqual(promise.narrative,clue);
    assert.deepEqual(result.present,[a,b]);
    assert.deepEqual(result.trackedNpcs,[a,b]);
    assert.deepEqual(result.userPresent,[a]);
    assert.deepEqual(result.aliases[a],['阿星','小星']);
    assert.deepEqual(result.relations,next.relations);
    assert.equal(result.profilePatches.length,2);
    const graph = new LongTermEpistemicGraph();
    assert.deepEqual(await graph.ingestEvent({
        event:{id:'test',messageId:1,participants:result.present},
        facts:result.facts,epistemicGrants:result.grants
    }), []);
    assert.ok(graph.knowledgeAt(a,before.id));
    assert.ok(graph.knowledgeAt(b,promise.id));
    assert.ok(!graph.knowledgeAt(a,promise.id));
    assert.ok(!graph.knowledgeAt(b,before.id));
});

test('重叠句只保留一条事实和一条约定，后片额外目击者保留，独立场景与隐私区分', () => {
    const observed = '沈星看见陆离答应明晚交出账本。';
    const clue = { key:'旧账本',status:'open',importance:1 };
    const extended = { ...second,present:[b,a],facts:[{...fact(ledger),narrative:clue,requiresAbilities:[]}],
        grants:[...second.grants,{...grant(a,observed),sourceType:'WITNESS'}] };
    const original = piece(0,key + ledger,second);
    const another = payload => piece(key.length,ledger + observed,payload);
    const result = mergeTurnResponses([original,another(extended)]);
    assert.equal(result.facts.length,1);
    assert.deepEqual(result.facts[0].narrative,clue);
    assert.equal(result.grants.length,2);
    assert.equal(result.commitments.length,1);
    assert.ok(!result.incompleteExtraction);
    for (const other of [
        another({...second,location:'阁楼'}),
        another({...second,storyTime:'次日'}),
        another({...second,facts:[{...fact(ledger),isSecret:true}]}),
        piece(key.length + ledger.length,ledger,second)
    ]) assert.equal(mergeTurnResponses([original,other]).facts.length,2);
});

test('损坏中段不丢首尾，缺片、空壳、歧义和跨段授权不得伪报完整', () => {
    const firstPart = {...piece(0,key,first),partIndex:0,partCount:3};
    const endPart = {...piece(100,ledger,second),partIndex:2,partCount:3};
    for (const middle of [[],[null],[piece(25,'风吹。',{})],[piece(25,'风吹。',{...quiet,present:[null]})]]) {
        const result = mergeTurnResponses([firstPart,...middle,endPart]);
        assert.equal(result.incompleteExtraction,true);
        assert.deepEqual(result.facts.map(f => f.content),[key,ledger]);
    }
    for (const bad of [
        { ...second,grants:[grant(a,key)] },
        { ...second,grants:[grant(b,ledger,'x')] },
        { ...second,present:[] },
        { ...second,facts:[fact(key)] },
        { ...second,facts:[fact(ledger),fact(ledger)] },
        { ...second,grants:[{...grant(b,ledger),basisFactIds:['x']}] }
    ]) {
        const partial = merged(first,bad);
        assert.ok(partial.incompleteExtraction);
        assert.deepEqual(partial.grants.map(g => g.npcId),[a]);
    }
    assert.ok(merged(quiet,quiet).noNewFacts);
    assert.equal(merged(quiet,{}).noNewFacts,false);
    const lost = mergeTurnResponses([{...endPart,partCount:2,partIndex:1}]);
    assert.ok(lost.incompleteExtraction);
    assert.deepEqual(lost.userPresent, [], '后续场景不能因首片丢失变成玩家发言的听众');
});

test('变化后回到原态时保留真实先后变化，不与重叠片中的重复状态混为一谈', () => {
    const result = mergeTurnResponses(['信任','警惕','警惕','信任'].map((stance,i) =>
        piece(i*30,stance,{...quiet,relations:[{from:a,to:b,stance}]})));
    assert.deepEqual(result.relations.map(r => r.stance), ['信任','警惕','信任']);
});

test('外部引用只接受显式候选，不串到另一片的同名短号或用户心理', () => {
    const external = {...second, facts:[],commitments:[]};
    assert.deepEqual(merged(first,external).grants.map(g => g.npcId),[a]);
    const result = mergeTurnResponses([piece(0,key,first),piece(key.length,ledger,external)], {knownFactIds:['f1']});
    assert.deepEqual(result.grants.map(g => g.factId),[result.facts[0].id,'f1']);
    const leaked = mergeTurnResponses([{assistantText:'',userText:key,payload:first},piece(0,ledger,second)]);
    assert.ok(leaked.incompleteExtraction);
    assert.deepEqual(leaked.facts.map(f => f.content),[ledger]);
    assert.deepEqual(leaked.grants.map(g => g.npcId),[b]);
});

test('多处局部补授可仅返回旧事实编号与本段原句，在场关系由原有场景核验', () => {
    const base = [{ targeted:true, ...piece(0,key,{ grants:[grant(a,key,'old-a')] }) },
        { targeted:true, ...piece(1234,ledger,{ grants:[grant(b,ledger,'old-b')] }) }];
    const known = { knownFactIds:['old-a','old-b'] };
    const result = mergeTurnResponses(base,known);
    assert.ok(!result.incompleteExtraction);
    assert.deepEqual(result.grants.map(g => g.factId), known.knownFactIds);
    assert.deepEqual(result.present,[]);
    assert.deepEqual(result.facts,[]);
    assert.equal(mergeTurnResponses(base).grants.length,0);
    const other = { ...base[1], payload:{grants:[grant(a,key,'old-a')]} };
    assert.equal(mergeTurnResponses([base[0],other],known).incompleteExtraction,true);
});
