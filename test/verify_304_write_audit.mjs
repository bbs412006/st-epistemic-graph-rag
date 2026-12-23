import test from 'node:test';
import assert from 'node:assert/strict';
import {LongTermEpistemicGraph as Graph} from '../long_term_graph_rag.js';
import {createMemoryLogStore,buildRecallReplayExport,filterLogEntries} from '../memory_logs.js';
import {auditWrite,createWriteAudit,appendWriteAudit,grantDecisionLogger} from '../write_audit.js';
import {applyNpcRepair,decodeNpcRepair} from '../npc_repair.js';
import {mergeBackfillItem} from '../backfill_merge.js';
import {npcGrantVerifier} from '../npc_evidence.js';

const a='沈星',b='苏晴';
const example={id:'letter',content:'沈星签收了蓝色信封。'};
const pair={factId:example.id,npcId:a,sourceType:'ACTOR'};
const event=()=>({id:'notice',messageId:2,participants:[a,b]});

test('写入日志记录最终裁决，同批传话者稍后获得知识不产生误报，记录器不改变图谱',async()=>{
    const logged=new Graph(),plain=new Graph(),audit=createWriteAudit('实时建图');
    for(const g of [logged,plain]){
        const refused=await g.ingestEvent({event:event(),facts:[{...example,isSecret:true},{id:'locked',content:'暗格在窗下。',requiresAbilities:['感知']}],
            epistemicGrants:[{factId:example.id,npcId:b,sourceType:'HEARSAY',sourceNpc:a},pair,
                {factId:'locked',npcId:b,sourceType:'WITNESS',noticedCue:'暗纹'},
                {factId:'unknown',npcId:a,sourceType:'ACTOR'}]},
            {onGrantDecision:g===logged?grantDecisionLogger(audit,g,2):undefined});
        assert.equal(refused.length,2);
    }
    assert.deepEqual([...logged.knowledgeEdges],[...plain.knowledgeEdges]);
    assert.equal(logged.graphVersion,plain.graphVersion);
    assert.equal(audit.rows.length,4);
    assert.equal(audit.rows[0].result,'已写入');
    assert.equal(audit.rows[0].via,a);
    assert.equal(audit.rows[0].character,b);
    assert.match(audit.rows[2].reason,/不具备所需能力/);
    assert.match(audit.rows[3].reason,/事实不存在/);
    assert.doesNotMatch(JSON.stringify(logged.serialize()),/writeAudit|事发时不具备/);
});

test('单人物补缺逐条说明已有记忆、无效引文与首次补授，不存放未通过的内容',async()=>{
    const g=new Graph(),audit=createWriteAudit();
    await g.ingestEvent({event:event(),facts:[example],epistemicGrants:[]});
    const source={key:'raw',stamp:'qa',refs:[[2,'qa']],text:example.content};
    const raw=JSON.stringify({items:[{source:0,memories:[
        {content:example.content,quote:example.content,sourceType:'ACTOR'},
        {content:'不应泄露的内容',quote:'引文根本不存在',sourceType:'ACTOR'}]}]});
    const decoded=decodeNpcRepair(raw,[source],g.npcs.get(a),null,g,null,audit);
    for(let i=0;i<2;i++) await applyNpcRepair(g,a,decoded,undefined,audit);
    assert.deepEqual(audit.rows.map(r=>r.result),['未写入','已补齐','已保留']);
    assert.equal(audit.rows[1].shortId,audit.rows[2].shortId);
    assert.doesNotMatch(JSON.stringify(audit),/不应泄露|引文根本不存在/);
});

test('回填合并保留人工记忆和撤权，拒绝原因与原编号对应',async()=>{
    for (const revoke of [false,true]) {
        const g=new Graph();
        const backfill={refs:[[2,'qa']],stamp:'qa',swipe:0};
        await g.ingestEvent({event:{...event(),backfill},facts:[example],epistemicGrants:[pair]});
        if (revoke) g.revokeKnowledge(a,example.id);
        else g.knowledgeEdges.get(a).get(example.id).manual=true;
        const skipped=[],remap=new Map();
        const item={event:{...event(),backfill:{...backfill}},facts:[{...example,id:'fresh'}],
            epistemicGrants:[{...pair,factId:'fresh'}]};
        const result=mergeBackfillItem(g,item,null,example.content,{remap,onSkip:(p,r,keep)=>skipped.push([p,r,keep])});
        assert.equal(result.epistemicGrants.length,0);
        assert.equal(remap.get(skipped[0][0].factId),example.id);
        assert.match(skipped[0][1],revoke?/人工撤权/:/人工授权/);
        assert.equal(!!skipped[0][2],!revoke);
    }
});

test('日志落盘后可按角色、f 编号、原楼和原因检索，低容量优先保留问题，导出与评分隔离',()=>{
    const cache=new Map();
    let limit=Infinity;
    const storage={getItem:k=>cache.get(k),setItem(k,v){if(v.length>limit)throw Error('quota');cache.set(k,v);},removeItem:k=>cache.delete(k)};
    const store=createMemoryLogStore({storage});
    store.appendOp('old',{title:'旧日志',stats:{completed:5}});
    const audit=createWriteAudit('原楼');
    for(let n=0;n<320;n++) auditWrite(audit,null,n,{npcId:b,factId:'item'+n},'授权核验','已写入','可用',false);
    auditWrite(audit,null,2,pair,'引文核验','未写入','授予被拒绝');
    const last=audit.rows.at(-1);
    Object.assign(last,{shortId:'f65',quote:'私密原句',excerpt:'sk-123456 https://example.invalid/private',other:'连接参数'});
    store.appendOp('private',{opType:'backfill',stats:{writeAudit:audit}});
    last.character='修改外部引用';
    const again=createMemoryLogStore({storage});
    const rows=again.getLogs('private');
    assert.equal(again.getLogs('old')[0].stats.completed,5);
    assert.equal(rows[0].stats.writeAudit.rows.length,240);
    assert.equal(rows[0].stats.writeAudit.omitted,81);
    for (const q of [a,'#2','f65','F65','授予被拒绝','亲身经历']) assert.equal(filterLogEntries(rows,{filter:'op',query:q}).length,1,q);
    assert.equal(filterLogEntries(rows,{query:'f6'}).length,0);
    assert.equal(buildRecallReplayExport('private',rows).logs.length,1);
    assert.equal(buildRecallReplayExport('private',rows,{onlyRated:true}).logs.length,0);
    assert.doesNotMatch(JSON.stringify(rows),/私密原句|连接参数|修改外部引用|123456|example.invalid/);
    limit=4000;
    store.appendOp('quota',{opType:'backfill',stats:{writeAudit:audit}});
    const reduced=createMemoryLogStore({storage}).getLogs('quota')[0].stats.writeAudit;
    assert.equal(reduced.rows.length,12);
    assert.equal(reduced.omitted,309);
    assert.ok(reduced.rows.some(r=>r.reason==='授予被拒绝'));
});

test('未提交的回填不能显示已写入或已补齐，保留原批次和已拒绝原因',()=>{
    const committed=createWriteAudit(),batch=createWriteAudit();
    auditWrite(committed,null,1,pair,'授权核验','已写入','可用',false);
    auditWrite(batch,null,2,pair,'授权核验','已写入','可用',false);
    auditWrite(batch,null,2,pair,'旧档补缺','已补齐','可用',false);
    auditWrite(batch,null,2,pair,'授权核验','未写入','撤权');
    appendWriteAudit(committed,batch,'来源改变');
    assert.deepEqual(committed.rows.map(r=>r.result),['已写入','未保存','未保存','未写入']);
    assert.equal(committed.rows[1].reason,'来源改变');
    assert.equal(committed.rows[3].reason,'撤权');
});

test('在场证据不足、听觉受阻与场景中断能分别定位',()=>{
    const quote='沈星站在台上宣布：“明天下午两点在市政厅开会。”';
    const fact={content:'沈星宣布明天下午两点在市政厅开会。'};
    for(const [before,reason] of [['',/事发前/],['苏晴坐在第一排，戴着降噪耳机，什么都听不见。',/感知受阻/],
        ['苏晴坐在第一排，随后离开了会场。',/中断/]]) {
        const verify=npcGrantVerifier(before+quote,null,[a,b]);
        assert.match(verify({npcId:b,sourceType:'WITNESS',quote},fact),reason);
    }
});
