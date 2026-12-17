import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import { patchSummaryOwner } from '../transam_summary_owner.js';
import { upgradeRubyWriting } from '../transam_ruby.js';

const marker = '/* P31-haro-event-summary */';
const selectedPreset = process.env.HARO_SUMMARY_TEST_PRESET || process.argv[2];
const file = selectedPreset || new URL('../dist/TRANS-AM-v1.5.0.9-haro.json', import.meta.url);
const scripts = existsSync(file) ? JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/, '')).extensions.tavern_helper.scripts : [];
const original = scripts.find(row => row.content?.includes('function runSingleSummaryBatch('))?.content;
if (selectedPreset) assert.ok(original, '找不到指定预设或三红大总结脚本');
const source = original && patchSummaryOwner(upgradeRubyWriting(original));

test('未识别的总结实现保持原样，避免只替换读写协议的一半', () => {
    for (const raw of ['', 'function parseBigSummary(reply, rows) {\n  return myParser(reply, rows);\n}']) {
        assert.equal(patchSummaryOwner(raw), raw);
    }
    if (!original) return;
    assert.ok(source.includes(marker));
    assert.equal(patchSummaryOwner(source), source);
    if (original.includes(marker)) return;
    const before = upgradeRubyWriting(original);
    const changed = before.replace('const eventList = payload?.events', 'const eventList = payload?.things');
    assert.notEqual(before, changed);
    assert.equal(patchSummaryOwner(changed), changed);
    assert.equal(patchSummaryOwner(before.replace(/\r?\n/g,'\r\n')).replace(/\r\n/g,'\n'), source.replace(/\r\n/g,'\n'));
});

// The local preset is optional. Exercise just its archive functions with
// synthetic host APIs, no worldbook access, network or preset installation.
function harness({linked = true, emptyBook = false, recover = false, flip = ''} = {}) {
    const key = 'ta_big_summary_v1';
    const chat = ['沈星抵达。<ta_resolve>旧清理指令</ta_resolve>', '陆离进门。'].map((message,i) =>
        ({ message_id:i, role:'assistant', name:'旁白', message, extra:{} }));
    const current = { chat, mainApi:'openai', getCurrentChatId:() => 'A', chatMetadata:{ [key]:{ book:'book' } },
        saveMetadata:async () => {}, saveChat:async () => {} };
    const history = [{floor:7,text:'旧移除痕迹'}];
    const old = { name:'未决定事项', enabled:true, content:'旧账本私有内容',
        extra:{[key]:{isPending:true, resolvedHistory: history}} };
    const legacy = { name:'旧事件', enabled:true, content:'旧记录\n未决事项：旧事项', extra:{[key]:{batch:'old'}} };
    const baseline = emptyBook ? [] : [old,legacy];
    let book = structuredClone(baseline);
    const prompts = [], ledgerReads = [];
    function usage(name, result) {
        return (...args) => { ledgerReads.push(name); return result(...args); };
    }
    const services = {
        getWorldbook: async () => book,
        getChatMessages: () => chat,
        setChatMessages: async rows => { for (const r of rows) Object.assign(chat[r.message_id],r); },
        updateWorldbookWith: async (name, updater) => {
            if (flip === 'write') linked = !linked;
            book = updater(book);
        },
    };
    const env = {
        bigSummaryKey:key, bigSummaryPendingName:old.name, bigSummaryRequestMark:'ARCHIVE',
        summaryStatus:{}, MAX_SUMMARY_CONTINUATIONS:2, quickDisposed:false, root:{hidden:false},
        host:{crypto:globalThis.crypto}, ctx:{eventSource:{on(){},removeListener(){}}},
        haroSummaryOrder:{locked:() => false}, haroOwnsFollowups:() => linked,
        summaryChatScope:() => 'A', bigSummaryContext:() => current,
        resolveThFn:name => services[name] || (() => {}), resolveActiveSummaryBookName:() => ({bookName:'book'}),
        ensureSummaryBranchIsolation:async () => {}, restoreOrphanedSummaryFloors:async () => 0,
        syncChatWorldbookBinding(){}, settleSummaryHostGeneratingState(){}, renderSummaryRunState(){},
        bigSummaryBusy:false, pendingWriteBusy:false, bigSummaryAbort:false, bigSummaryKeepFloors:() => 0,
        bigSummaryRows:() => chat, bigSummaryAllEligible:() => chat, isStoryRow:() => true,
        normalizeSummaryField:v => String(v || '').trim(), bigSummaryFingerprint:r => 'fp-' + r.message_id,
        matchesFold:() => false, stripSummaryThinkingAndPreamble:v => v,
        tryParseJsonWithRepair:JSON.parse, recoverSummaryEvents:() => [], summaryLooksTruncatedJson:() => true,
        isSummaryAbortError:() => false, emitTaBridgeEvent(){},
        bigSummaryPendingEntry:usage('read', rows => rows.find(e => e.name === old.name)),
        extractPendingLines:usage('lines', line => [line]),
        extractLegacyPendingFromEvents:usage('fallback', () => []),
        resolvedPendingItems:usage('resolve', () => []),
        formatPendingEntryContent:usage('format', items => items.join('\n')),
        mergeSummaryOpenItems:usage('merge', (...lists) => lists.flat()),
        recoverSummaryOpenItems:usage('salvage', () => []),
        async summaryGenerateRawOrKernel(_api,_cfg,_abort,{ordered_prompts}) {
            prompts.push(ordered_prompts.map(p => p.content).join('\n'));
            if (flip === 'response' || (flip === 'recovery' && prompts.length === 2)) linked = !linked;
            if (recover && prompts.length === 1) return '{"events":[';
            const rows = JSON.parse(ordered_prompts[1].content).floors;
            return JSON.stringify({
                events:[{from:rows[0].floor, to:rows.at(-1).floor, title:'到场', facts:'沈星与陆离先后到场。', open:'额外事件钩子'}],
                open_items: linked ? {malformed:'不应影响事件完整性'} : ['后续事项']
            });
        },
    };
    const helpers = ['assertSummaryChat','assertSummaryBatchWritable','bigSummaryEntries','stripLegacyOpenLine',
        'bigSummaryOriginal','bigSummaryText','summaryUncoveredFloors','summaryEventFingerprint','mergeSummaryEvents',
        'recoverSummaryCoverage','parseBigSummary','writeSummaryWorldbook','runSingleSummaryBatch','runBigSummary'];
    const selected = helpers.map(name => {
        const match = source.match(new RegExp('^(?:async )?function ' + name + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n\\}', 'gm'));
        assert.equal(match?.length, 1, name);
        return match[0];
    });
    vm.runInNewContext(selected.join('\n'), env, {timeout:1000});
    return { env, prompts, chat, ledgerReads, baseline, getBook:() => book, run:() => env.runBigSummary(2,null,{singleBatch:true}) };
}

if (source) {
    for (const recover of [false,true]) test('联动只归档剧情，保留原账本且不复写旧事件，补救=' + recover, async () => {
        const h = harness({recover});
        await h.run();
        assert.equal(h.prompts.length, recover ? 3 : 1);
        for (const prompt of h.prompts) {
            assert.match(prompt, /"events"/);
            assert.doesNotMatch(prompt, /旧账本私有内容|旧清理指令|open_items|unresolved|ledger|未决定事项/);
        }
        assert.deepEqual(h.ledgerReads, []);
        const book = h.getBook();
        assert.deepEqual(Array.from(book.slice(0,2)),h.baseline);
        assert.equal(book.length,2+(recover ? 2 : 1));
        for (const row of book.slice(2)) {
            assert.doesNotMatch(row.content,/额外事件钩子|不应影响事件/);
            assert.ok(!row.extra.ta_big_summary_v1.partial);
        }
        assert.ok(h.chat.every(r => r.is_hidden));
        assert.match(h.env.summaryStatus.textContent,/已归档 2 楼/);
        assert.doesNotMatch(h.env.summaryStatus.textContent,/未决定事项/);
    });
    test('空书首次归档不生成空账本，单独运行三红仍可读写原账本', async () => {
        const first = harness({emptyBook:true});
        await first.run();
        assert.deepEqual(first.ledgerReads, []);
        assert.equal(first.getBook().length,1);
        const h = harness({linked:false});
        await h.run();
        assert.match(h.prompts[0],/open_items/);
        assert.match(h.prompts[0],/旧账本私有内容/);
        assert.ok(h.ledgerReads.includes('resolve'));
        const pending = h.getBook()[0];
        assert.equal(pending.content,'后续事项');
        assert.deepEqual(Array.from(pending.extra.ta_big_summary_v1.resolvedHistory), h.baseline[0].extra.ta_big_summary_v1.resolvedHistory);
        assert.match(h.env.summaryStatus.textContent,/未决定事项 1 条/);
    });
    test('联动不读取旧字段，关闭联动后恢复逐事件 open 回退', () => {
        const linked = harness();
        const example = {from:0,to:1,title:'到场',facts:'沈星与陆离先后到场。'};
        linked.env.tryParseJsonWithRepair = () => ({
            events:[{...example,get open() { assert.fail('读取了过时的事件钩子'); }}],
            get open_items() { assert.fail('读取了过时的账本'); },
        });
        const parsed = linked.env.parseBigSummary('{}',linked.chat,['旧事项']);
        assert.deepEqual(Object.keys(parsed).sort(), ['events','partial']);
        assert.equal(parsed.partial,false);
        const standalone = harness({linked:false});
        const raw = JSON.stringify({events:[{...example,open:'新事项'}]});
        const fallback = standalone.env.parseBigSummary(raw,standalone.chat,['旧事项']);
        assert.equal(fallback.openItems[0],'旧事项');
        assert.match(fallback.openItems[1],/新事项/);
    });
    test('模型返回前或世界书提交前切换管理方，中止该批并保留原文', async () => {
        for (const linked of [true,false]) for (const flip of ['response','recovery','write']) {
            const h = harness({linked,flip,recover:flip === 'recovery'});
            await assert.rejects(h.run(), /管理方式已切换/);
            assert.deepEqual(h.getBook(),h.baseline);
            assert.ok(h.chat.every(r => !r.is_hidden));
            assert.equal(h.env.bigSummaryBusy,false);
        }
    });
}
