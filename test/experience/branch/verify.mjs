import fs from 'node:fs';
import assert from 'node:assert/strict';
for (const file of ['walk.jsonl','exact.jsonl']) {
  const rows = fs.readFileSync(new URL(file, import.meta.url),'utf8').trim().split('\n').map(v=>JSON.parse(v));
  const cases = new Map(rows.map(d=>[d.label.split(' ')[0],d]));
  const view = id => cases.get(id);
  const sent = (id,token)=>view(id).sentTokens.includes(token);
  const holds = (id,token)=>view(id).facts.some(([,s])=>s.includes(token));
  assert.equal(rows.length,32);
  const key='蓝钥匙藏进西塔',code='白桦七号',red='红钥匙交给药师',black='黑钥匙沉入井底';
  assert.ok(holds('P0',code));
  for(const id of ['P1','P2','P3','D1','D2']){
    assert.ok(!sent(id,code) && !holds(id,code),id);
    assert.ok(!view(id).memory.some(s=>s.includes(code)),id);
    assert.ok(!view(id).history.some(s=>s.includes(code)),id);
  }
  for(const mode of ['append','second','replace']) {
    const id='W-'+mode;
    assert.ok(view(id).verified.includes(1),id);
    assert.ok(view(id).selected[1].includes(code) && view(id).selected[1].includes(key));
    assert.ok(sent(id,code) && sent(id,key),id);
    assert.ok(holds(id,code) && holds(id,key),id);
    assert.equal(view('C-'+mode).requests,mode==='append'?1:0);
    assert.equal(view('C-'+mode).facts.length,2);
  }
  assert.ok(!sent('E1',key) && sent('E1',red) && holds('E1',red));
  assert.ok(sent('E2',black) && !sent('E2',key));
  assert.ok(sent('R1',black) && !sent('R1',red) && holds('R1',black));
  assert.ok(!sent('R2',key) && sent('R2',red) && sent('R2',black));
  assert.deepEqual(view('R2').facts,[[2,'沈星把红钥匙交给药师。']]);
  for(const [id,value] of [['S1',red],['S2',key],['S3',black],['S4',red],['S5',red],['Q1',key],['Q2',red],['Q3',key],['Q5',red],['Q6',key]]){
    assert.deepEqual(view(id).sentTokens,[value],id);
    assert.ok(holds(id,value),id);
  }
  for(const id of ['M1','M2','M3']) assert.ok(!sent(id,red) && sent(id,key) && sent(id,black));
  for(const id of ['Q3','Q4','Q6']) assert.deepEqual([view(id).requests,view(id).facts.length,view(id).queued,view(id).failed],[2,1,0,0],id);
  assert.ok(!holds('Q4',key)&&holds('Q4','颜料'));
  assert.equal(view('G1').facts.length,0);
  assert.equal(view('G2').facts.length,0,'没有已登记的中断请求时，读档不自动将历史正文发到新渠道');
  for (const row of rows) assert.equal(row.failed,0,row.label);
  console.log(file, rows.length, '个分支和连续游玩检查点符合修复目标。');
}
