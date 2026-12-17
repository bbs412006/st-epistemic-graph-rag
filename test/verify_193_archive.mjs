import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { patchSafeArchive } from '../transam_safe_archive.js';

const key = 'ta_big_summary_v1';
const marker = '/* P33-haro-safe-archive */';
const read = file => readFileSync(file,'utf8').replace(/^\uFEFF/,'');
const moduleText = read(new URL('../transam_safe_archive.js',import.meta.url));
const file = process.env.HARO_REVIEW_TEST_PRESET || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.2.json',import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json',import.meta.url),
].find(existsSync);
const raw = file && JSON.parse(read(file)).extensions.tavern_helper.scripts
    .find(s=>s.content.includes('function runSingleSummaryBatch(')).content;
const source = raw && patchSafeArchive(raw);

test('旧归档正文、楼号、事件次序和源指纹须分别通过校验，仅明确的部分归档可缺楼',()=>{
    const batch = 'b';
    const check = vm.runInNewContext('(' + moduleText.match(/^function checkedBatch\([^\n]*\) \{[\s\S]*?\n\}/m)[0] + ')',{
        bigSummaryKey:key,batch,fingerprints:new Map([[0,'A'],[2,'B']]),stripLegacyOpenLine:value=>value.trim()
    });
    const base = {enabled:true,content:'事件｜收到钥匙（#0–#2）\n时间：无\n地点：楼下\n经过与结果：沈星收到钥匙。\n人物知情范围：沈星\n后续影响：无',
        extra:{[key]:{batch,index:0,total:1,source:[[0,'A'],[2,'B']]}}};
    assert.ok(check([base]));
    for (const content of ['', '   ', '仅有标题',base.content.replace('沈星收到钥匙。',' '),base.content.replace('#2','#1')])
        assert.throws(()=>check([{...base,content}]),/未隐藏/);
    for (const change of [{source:[[0,'A']]},{source:[[0,'A'],[2,'C']]},{source:[[0,'A'],null]},
        {source:[[0,'A'],[0,'A'],[2,'B']]},{index:1},{total:2},{batch:'c'}])
        assert.throws(()=>check([{...base,extra:{[key]:{...base.extra[key],...change}}}]),/未隐藏/);
    const partial = {...base,content:base.content.replace('#2','#0'),extra:{[key]:{...base.extra[key],source:[[0,'A']]}}};
    assert.throws(()=>check([partial]),/未隐藏/);
    partial.extra[key].partial = true;
    assert.ok(check([partial]));
});

test('P32 归档补丁按组升级，保留定制，重复升级与换行无差异',()=>{
    const custom='/* P32-haro-review */\nfunction resolveActiveSummaryBookName() {\n return null;\n}';
    assert.equal(patchSafeArchive(custom),custom);
    if (!file) return;
    assert.ok(source.includes(marker));
    new vm.Script(source);
    assert.ok(patchSafeArchive(source)===source);
    if (raw.includes(marker)) return;
    assert.ok(patchSafeArchive(raw.replaceAll('\n','\r\n'))===source.replaceAll('\n','\r\n'));
    for (const fn of ['resolveActiveSummaryBookName','runSingleSummaryBatch','runBigSummary','writeSummaryWorldbook','orphanedSummaryFloors']) {
        const edited=raw.replace('function '+fn+'(','function '+fn+'(/* custom */');
        assert.ok(edited!==raw && patchSafeArchive(edited)===edited,fn);
    }
});

// Reuse the P32 VM harness and replace its mock book binding and recovery
// with the preset's real functions. Never run the console or its UI.
const fixtureCode = read(new URL('./verify_192_summary.mjs',import.meta.url)).match(/^function fixture\([^\n]*\) \{[\s\S]*?\n\}/m)[0];
const external='手动绑定的普通设定集';
function archive({split=false}={}) {
    const quotes=['沈星答应明晚在茶楼归还铜钥匙。','茶楼外下雨。'];
    const fixture = vm.runInNewContext('('+fixtureCode+')',{source,quotes,vm,key,AbortController,crypto:globalThis.crypto,setTimeout,clearTimeout});
    const h=fixture({answer:event=>({
        events:split?[{...event,to:0},{...event,from:1}]:[event],
        haro_review:[{kind:'promise',action:'add',floor:0,quote:quotes[0]}],
    })});
    const {env}=h, meta=env.bigSummaryContext().chatMetadata;
    const books = new Map([['B',[]],[external,[{name:'角色卡',enabled:true,content:'人设'}]]]);
    const options={}, old=env.resolveThFn;
    const services={
        getWorldbookNames:()=>[...books.keys()],
        getWorldbook:async name=>structuredClone(books.get(name)||[]),
        createWorldbook:async name=>{books.set(name,[]);return true;},
        updateWorldbookWith:async(name,update)=>{
            options.beforeUpdate?.();
            const saved=structuredClone(update(await services.getWorldbook(name)));
            options.damage?.(saved);
            books.set(name,saved);
        },
        setChatMessages:async rows=>{
            if (options.failHide) throw Error('隐藏未执行');
            return old('setChatMessages')(options.partialHide?rows.slice(0,1):rows);
        },
    };
    env.resolveThFn=name=>services[name]||old(name);
    Object.assign(env,{branchIsolationPromise:null,branchIsolationChat:null,branchIsolationChatId:null});
    const names=['bigSummaryAllEligible','isStoryRow','restoreOrphanedSummaryFloors','orphanedSummaryFloors',
        'ensureSummaryBranchIsolation','syncChatWorldbookBinding','resolveActiveSummaryBookName'];
    const code=names.map(name=>source.match(new RegExp('^(?:async )?function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}','m'))[0]);
    vm.runInNewContext(code.join('\n'),env,{timeout:1000});
    return {...h,options,meta,books,hidden:()=>h.chat.filter(row=>row.is_hidden).length};
}

if (source) {
    test('首次总结、丢书、分支、主动解绑均创建专属书，普通设定及其绑定原样保留',async()=>{
        for (const mode of ['first','missing','branch','unbound']) {
            const h=archive();
            const original=structuredClone(h.books.get(external));
            h.meta.world_info=external;
            if (mode==='first') delete h.meta[key];
            if (mode==='missing') h.meta[key].book='已删除';
            if (mode==='branch') h.meta[key].ownerChatId='主线';
            if (mode==='unbound') delete h.meta[key].book;
            await h.run();
            assert.equal(h.meta.world_info,external);
            assert.deepEqual(h.books.get(external),original);
            assert.equal(h.books.get('B').length,0);
            assert.equal(h.meta[key].ownerChatId,'A');
            assert.equal(h.books.get(h.meta[key].book).length,1);
            assert.deepEqual([h.hidden(),h.requests.length,h.reviews.length],[2,1,1]);
        }
    });

    test('摘要返回或世界书更新时失去绑定不能提交，也不隐藏任何原文',async()=>{
        for (const step of ['generate','update']) {
            const h=archive();
            if (step==='generate') {
                const generate=h.env.summaryGenerateRawOrKernel;
                h.env.summaryGenerateRawOrKernel=(...args)=>{h.meta[key].book=external;return generate(...args);};
            } else h.options.beforeUpdate=()=>{h.meta[key].ownerChatId='其他聊天';};
            await assert.rejects(h.run(),/总结世界书/);
            assert.deepEqual([h.hidden(),h.books.get('B').length,h.books.get(external).length,h.reviews.length],[0,0,1,0]);
        }
    });

    test('空事件回读失败或重试前被清空、丢失来源、改文时，全批保留可见',async()=>{
        for (const mode of ['readbackEmpty','body','refs','edited']) {
            const h=archive();
            if (mode==='readbackEmpty') h.options.damage=rows=>{rows[0].content='';};
            else h.options.failHide=true;
            await assert.rejects(h.run());
            const entry=h.books.get('B')[0];
            h.options.damage=null;
            h.options.failHide=false;
            if (mode==='body') entry.content=' ';
            if (mode==='refs') entry.extra[key].source.pop();
            if (mode==='edited') entry.content=entry.content.replace('事件经过','替换内容');
            await assert.rejects(h.run(),/未隐藏/);
            assert.deepEqual([h.hidden(),h.requests.length,h.reviews.length],[0,1,0]);
        }
    });

    test('隐藏失败和多事件部分隐藏可复用归档，恢复复核一次，不在世界书保存候选',async()=>{
        for (const split of [false,true]) {
            const h=archive({split});
            h.options[split?'partialHide':'failHide']=true;
            await assert.rejects(h.run(),/隐藏/);
            assert.deepEqual([h.hidden(),h.reviews.length],[split?1:0,0]);
            h.options.failHide=h.options.partialHide=false;
            const original=structuredClone(h.books.get('B'));
            await h.run();
            assert.deepEqual([h.hidden(),h.requests.length,h.reviews.length],[2,1,1]);
            assert.deepEqual(h.books.get('B'),original);
            assert.doesNotMatch(JSON.stringify(original),/haro_review|归还铜钥匙/);
        }
    });

    test('重载后失去待复核候选，只通过原大总结请求核对，复用完整事件且不重复写书',async()=>{
        const h=archive();
        h.options.failHide=true;
        await assert.rejects(h.run(),/隐藏/);
        const fresh=archive();
        fresh.books.set('B',structuredClone(h.books.get('B')));
        fresh.options.beforeUpdate=()=>assert.fail('不能再次写入同批事件');
        await fresh.run();
        assert.deepEqual([fresh.hidden(),fresh.requests.length,fresh.reviews.length],[2,1,1]);
        assert.deepEqual(fresh.books.get('B'),h.books.get('B'));
    });
}
