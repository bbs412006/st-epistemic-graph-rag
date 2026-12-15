import assert from 'node:assert/strict';
import fs from 'node:fs';

function read(id, stopped=false) {
    const data = JSON.parse(fs.readFileSync(id+'.json','utf8'));
    assert.equal(data.final.length===0, stopped, id);
    return data;
}
const includes = (data,token) => data.final.some(row=>String(row.content).includes(token));
const old=read('test-known');
assert.equal(old.config.activeSpeaker,'陆离');
assert.ok(old.before.some(m=>m.__taHistoryCompacted && m.content.includes('翠鸟901')),'必须让秘密进入压缩摘要，不能跳过触发条件');
for(const id of ['known','known-masked','inner','inner-no-record','malformed','private-older','user','blank']){
    const sample=read('test-'+id);
    assert.equal(sample.config.activeSpeaker,'陆离');
    assert.doesNotMatch(JSON.stringify(sample.final),/翠鸟901/);
    assert.ok(includes(sample,'紫檀盒'),'保留近期动作');
}
for(const id of ['old-no-facts','old-no-facts-scene','old-multi-inner-manual','old-multi-inner-scene']){
    assert.doesNotMatch(JSON.stringify(read(id).final), /翠鸟901|蜡烛994|鹭鸶622/);
}
for(const id of ['whisper-1','whisper-0','whisper-2']){
    assert.doesNotMatch(JSON.stringify(read(id).final), /孔雀713/,'无事实的旧玩家摘要不得复述隐私');
}
console.log('未授予角色的摘要心声和旧玩家私语没有出现在请求中，保留了近期正文。');

const during=read('switch-during',true), after=read('switch-after');
for (const sample of [during,after]) assert.equal(sample.config.activeSpeaker,'陆离');
assert.ok(includes(read('owner'),'青龙281') && !includes(after,'青龙281'));
assert.ok(JSON.stringify(during.before).includes('青龙281'),'最初的请求必须含旧视角');
assert.equal(during.stops,1);
assert.equal(after.stops,1);
assert.equal(read('group-switch',true).stops,2);
assert.ok(includes(read('hear-沈星'),'青龙281'));
for (const name of ['陆离','乔雨']) {
    const response=read('hear-'+name);
    assert.ok(includes(response,'蓝布314')&&!includes(response,'青龙281'));
}
console.log('拦截后切换发言人时，手动选人和群聊均停掉旧请求，下次按新角色生成。转述者只获知转述版本。');

const rule='本轮接续：从当前分支';
for(const id of ['group-none','group-default','group-content']){
    const sample=read(id);
    const prior=sample.final.findLast(row=>row.role==='assistant');
    assert.equal(prior.__taFloor,10,id);
    assert.ok(prior.content.includes('紫檀盒'));
    assert.equal(sample.final.at(-2).__taFloor,11);
    assert.ok(sample.final.at(-1).content.includes(rule));
    assert.equal(sample.final.filter(row=>String(row.content).includes(rule)).length,1);
}
console.log('带人物名前缀的群聊保留最新楼号和玩家输入，接续规则只在末尾出现一次。');

for(const label of ['dangling','mixed','inner','inner-entity','inner-split','nested','old-plan','alt']){
    for(const kind of ['cont','now','old']){
        const row=read(kind+'-'+label);
        assert.ok(includes(row,'信笺'));
        assert.doesNotMatch(JSON.stringify(row.final), /纸鸢01[789]|风铃992/,kind+'-'+label);
    }
}
console.log('普通生成、继续和旧历史均清除嵌套、截断或混合人物的心声，仍保留公开正文。');
