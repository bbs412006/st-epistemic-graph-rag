import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { patchArchiveOwner } from '../transam_archive_owner.js';

const code = readFileSync(new URL('../transam_archive_owner.js', import.meta.url), 'utf8');
const helper = code.match(/^function haroHandoverBody\([^\n]*\) \{[\s\S]*?\n\}/m)[0];
const publicItems = '陆离答应明日归还旧书。\n门前留下尚未查明的靴印。';

test('交接包只接受本聊天的同步公开文本，旧版或暂时读不到时不回退三红清单', () => {
    const host = {};
    const append = vm.runInNewContext('(' + helper + ')', { host });
    const preview = () => append('正文', 'A');
    assert.match(preview(), /暂无公开记录/);
    for (const value of [null, {secret:'仅本人可见'}, Promise.resolve('迟到的记录')]) {
        host.__haroMemory__ = {publicFollowups:() => value};
        assert.match(preview(), /暂无公开记录/);
    }
    host.__haroMemory__.publicFollowups = () => { throw new Error('切聊'); };
    assert.match(preview(), /暂无公开记录/);
    host.__haroMemory__.publicFollowups = id => id === 'A' ? publicItems : '错误聊天';
    assert.equal(preview(), '正文\n\n## 4. 哈啰公开约定与伏笔\n\n' + publicItems);
});

test('脚本残缺或人工改写时不拼装部分接管逻辑', () => {
    const custom = 'async function injectBigSummary(data) {\n  return data;\n}';
    assert.equal(patchArchiveOwner(custom), custom);
});

// Test the P30 migration or the already installed P31 readers and helper.
const file = process.env.HARO_ARCHIVE_SOURCE || [
    new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.0.json', import.meta.url),
    new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url)
].find(existsSync);
if (file) {
    const preset = JSON.parse(readFileSync(file,'utf8'));
    const consoleScript = preset.extensions.tavern_helper.scripts.find(s => s.content.includes('function injectBigSummary(data)')).content;
    const readers = /^(?:async )?function (?:injectBigSummary|generateHandoverPreviewText|excludeNativeSummaryEntries|haroHandoverBody)\([^\n]*\) \{[\s\S]*?\n\}/gm;
    const original = consoleScript.match(readers).join('\n');
    const updated = patchArchiveOwner(original);
    assert.ok(updated.includes('/* P31-haro-archive-owner */') && updated.includes(helper));

    test('P30 归档升级幂等，支持 CRLF，任意一个读取点改动时整组保留', () => {
        new vm.Script(patchArchiveOwner(consoleScript));
        assert.equal(patchArchiveOwner(updated), updated);
        assert.equal(patchArchiveOwner(original.replaceAll('\n','\r\n')), updated.replaceAll('\n','\r\n'));
        for (const fn of original.match(readers)) {
            const custom = original.replace(fn, () => fn.replace('{','{/* custom */'));
            assert.equal(patchArchiveOwner(custom), custom);
        }
    });

    function fixture({ linked = true, own = true, external = false, provider = false } = {}) {
        const key = 'ta_big_summary_v1';
        const event = text => ({ enabled:true, content:text + '\n未决事项：旧行待办', extra:{[key]:{batch:'1'}} });
        const ledger = { name:'📌 未决定事项（解决即删）', enabled:true, content:'旧账本中陈岚的秘密', extra:{[key]:{isPending:true}} };
        const books = { A:[event('当前归档'), ledger], B:[event('跨聊天归档'), ledger] };
        const state = { linked, chatId:'A', reads:0, writes:[], prompts:[], publicReads:[], books };
        const ctx = { getCurrentChatId:() => state.chatId, chat:[{name:'沈星', message_id:0, mes:'河上的船离开了。'}] };
        const events = book => book.filter(row => row.extra?.[key]?.batch);
        const env = {
            host:{__haroMemory__:{publicFollowups:id => { state.publicReads.push(id); return publicItems; }}},
            haroOwnsFollowups:() => state.linked, bigSummaryContext:() => ctx, summaryChatScope:c => c.getCurrentChatId(),
            ensureSummaryBranchIsolation:async () => {}, quickDisposed:false, isOwnedSummaryBook:() => own,
            resolveActiveSummaryBookName:() => ({bookName:'A'}), bigSummaryRequestMark:'[TRANS-AM BIG SUMMARY REQUEST]',
            bigSummaryMemoryMark:'[TRANS-AM CHAT EVENT ARCHIVE]', readHaroConsoleState:() => ({enabled:state.linked}),
            resolveThFn:name => name === 'getWorldbook' ? async id => books[id] : provider && name === 'generateRaw',
            bigSummaryPendingEntry:book => { state.reads++; return book.find(e => e.extra?.[key]?.isPending); },
            extractPendingLines:text => [text], bigSummaryRows:chat => chat,
            collectExternalSummaryCandidateBooks:() => external ? ['B'] : [],
            stageMeta:e => e.extra?.[key] || {}, validSummaryEntries:events,
            stageArchiveParts:(_,rows) => rows.map(row => row.content),
            stripLegacyOpenLine:text => text.replace(/\n未决事项：[^\n]*/g,''),
            collectCrossChatArchiveParts:book => events(book).map(e => e.content),
            bigSummaryKey:key, bigSummaryPendingName:ledger.name, quickFailure:assert.fail,
            bigSummaryBusy:false, pendingWriteBusy:false, haroSummaryOrder:{locked:() => false},
            renderSummaryRunState() {}, bigSummaryText:r => r.mes, bigSummaryKeepFloors:() => 5,
            isStoryRow:() => true, summaryStatus:{}, summaryGoogleKernelReady:() => false,
            HANDOVER_PREAMBLE:'交接', handoverBookNameFor:() => '交接包',
            async summaryGenerateRawOrKernel(_gen,_api,_holder,request) {
                state.prompts.push(request.ordered_prompts[0].content);
                return '## 1. 当前现场\n渡口\n## 2. 人物\n沈星\n## 3. 归档\n船离开了。\n## 4. 旧伏笔\n模型编造的待办';
            },
            async writeHandoverWorldbook(book, content) { state.writes.push({book,content}); }
        };
        vm.runInNewContext(updated, env);
        state.env = env;
        state.write = async () => {
            const data = {type:'normal', messages:[{role:'user',content:'继续'}]};
            await env.injectBigSummary(data);
            return data.messages.map(m => m.content).join('\n');
        };
        return state;
    }

    test('联动时保留当前、跨聊天和混合归档，旧账本与销账指令不注入', async () => {
        for (const own of [false,true]) for (const external of [false,true]) {
            const h = fixture({own,external});
            const before = JSON.stringify(h.books);
            const out = await h.write();
            assert.match(out,/当前归档/);
            assert.equal(out.includes('跨聊天归档'),external);
            assert.equal(out.includes('AUTHORITATIVE HISTORICAL CONTINUITY'),own);
            assert.equal(out.includes('AUTHORITATIVE CROSS-CHAT CONTINUITY'),!own || external);
            assert.doesNotMatch(out,/ta_resolve|PENDING LEDGER|未决定事项|旧账本|旧行待办|靴印/);
            assert.equal(h.reads,0);
            assert.equal(h.publicReads.length,0);
            assert.equal(JSON.stringify(h.books),before);
        }
    });

    test('只有原账本时不注入空归档，解除联动立即恢复默认流程',async () => {
        const h = fixture();
        h.books.A.shift();
        assert.equal(await h.write(),'继续');
        h.linked = false;
        assert.match(await h.write(),/旧账本[\s\S]*ACTIVE PENDING LEDGER[\s\S]*ta_resolve/);
        h.linked = true;
        assert.equal(await h.write(),'继续');
        assert.equal(h.reads,1);
    });

    test('原生世界书入口不传递旧名称账本，解除联动保留自定义世界书条目',() => {
        for (const linked of [false,true]) {
            const h = fixture({linked});
            const globalLore = [{name:'其他设定'},...h.books.A,{comment:h.env.bigSummaryPendingName}];
            h.env.excludeNativeSummaryEntries({globalLore});
            assert.equal(globalLore.length,linked ? 1 : 2);
            assert.equal(globalLore[0].name,'其他设定');
            assert.equal(h.env.interceptedSummaryCache.entriesByBook.size,0);
        }
    });

    test('仅剔除已挂载旧交接包的未决段，保留自定义章节和哈啰公开段，不改写世界书原件', () => {
        const h = fixture();
        const draft = {comment:'🧭 新对话交接总览', content:'交接\n\n## 3. 历史\n旧事件\n## 4. 仍生效的未决伏笔与约定\n旧账本\n## 5. 后记\n手写内容'};
        const other = {...draft, comment:'其他世界书'};
        const current = {...draft, content:'交接\n\n## 4. 哈啰公开约定与伏笔\n' + publicItems};
        for (const linked of [true,false]) {
            h.linked = linked;
            const chatLore = [draft,other,current];
            h.env.excludeNativeSummaryEntries({chatLore});
            assert.equal(chatLore[0].content,linked ? '交接\n\n## 3. 历史\n旧事件\n## 5. 后记\n手写内容' : draft.content);
            assert.match(draft.content,/旧账本/);
            assert.equal(chatLore[1],other);
            assert.equal(chatLore[2],current);
        }
    });

    test('现有交接请求不增加调用，第四节只由哈啰的公开结果生成，无模型时同样有效',async () => {
        for (const provider of [true,false]) {
            const h = fixture({provider});
            const body = await h.env.generateHandoverPreviewText();
            assert.equal(h.prompts.length, Number(provider));
            assert.equal(h.reads,0);
            assert.deepEqual(h.publicReads,['A']);
            assert.doesNotMatch(h.prompts.join(''),/旧账本|旧行待办|未决事项|靴印/);
            assert.doesNotMatch(body,/旧账本|旧行待办|模型编造/);
            assert.equal(body.split('## 4.').length,2);
            assert.ok(body.endsWith(publicItems));
            assert.deepEqual(h.writes,[{book:'交接包',content:body}]);
            assert.equal(h.env.bigSummaryBusy,false);
        }
        const off = fixture({linked:false});
        assert.match(await off.env.generateHandoverPreviewText(),/旧账本中陈岚的秘密/);
        assert.equal(off.publicReads.length,0);
    });

    test('生成交接包时切聊、切换联动或换楼，丢弃过期响应，不写回新分支',async () => {
        for (const mutate of [
            h => { h.linked = false; },
            h => { h.chatId = 'B'; },
            h => { h.env.bigSummaryContext().chat[0].mes = '编辑过的故事'; },
            h => { h.env.bigSummaryContext().chat[0].swipe_id = 1; },
            h => { h.env.bigSummaryContext().chat.pop(); },
        ]) {
            const h = fixture({provider:true});
            h.env.summaryGenerateRawOrKernel = async () => { mutate(h); return '旧结果'; };
            await assert.rejects(h.env.generateHandoverPreviewText(),/已改变/);
            assert.equal(h.writes.length,0);
            assert.equal(h.env.bigSummaryBusy,false);
        }
    });
}
