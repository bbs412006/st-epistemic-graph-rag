import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { hasFollowupOwner, patchFollowupOwner } from '../transam_followups.js';
import { upgradeHistoryFile } from '../transam_history.js';
import { patchTransAmPreset } from '../tools/transam_bridge_patch.mjs';

const ownerFn = readFileSync(new URL('../transam_followups.js', import.meta.url), 'utf8')
    .match(/^function haroOwnsFollowups\(\) \{[\s\S]*?\n\}/m)[0];
test('归属只看哈啰开关，后台建图、暂忙或没有归档书不启用第二套管理', () => {
    let state;
    const owns = vm.runInNewContext('(' + ownerFn + ')', {readHaroConsoleState: () => state});
    for (state of [null, {}, {v:1, enabled:false}]) assert.equal(owns(),false);
    state = {v:1, enabled:true, inlineBuildEnabled:false, busy:true, status:assert.fail};
    assert.equal(owns(),true);
    state.enabled = false;
    assert.equal(owns(),false);
});

const file = process.env.HARO_SUMMARY_TEST_PRESET || new URL('../../TRANS-AM-v1.5.0.9-haro-dev-1.9.0.json',import.meta.url);
const dist = new URL('../dist/TRANS-AM-v1.5.0.9-haro.json',import.meta.url);
const source = existsSync(file) ? file : existsSync(dist) ? dist : null;
const getScript = obj => obj.extensions.tavern_helper.scripts.find(s => s.content.includes('function readTaBridgeSnapshot()'));
const input = source && JSON.parse(readFileSync(source,'utf8'));
const raw = input && getScript(input).content;
const upgraded = raw && patchFollowupOwner(raw);

if (raw && !hasFollowupOwner(raw)) test('P30 已安装的调度器和四个入口一起升级，定制版不做半套替换', async () => {
    assert.ok(hasFollowupOwner(upgraded));
    assert.ok(upgraded.includes('if (!haroOnly) {\n                    const key'));
    assert.equal(patchFollowupOwner(upgraded),upgraded);
    assert.equal(patchFollowupOwner(raw.replaceAll('\n','\r\n')).replaceAll('\r\n','\n'),upgraded);
    for (const key of ['function createHaroSummaryOrder()', 'function syncUnresolvedItems(',
        'function runSingleSummaryBatch(', 'function injectBigSummary(', 'function mutatePendingLedger(']) {
        const edited = raw.replace(key, key + '/* custom */');
        assert.notEqual(edited,raw);
        assert.equal(patchFollowupOwner(edited),edited);
    }
    const custom = structuredClone(input);
    getScript(custom).content = raw.replace('function parseBigSummary(', 'function parseBigSummary(/* custom */');
    const ui = await upgradeHistoryFile(JSON.stringify(custom));
    assert.equal(ui.followupReady,false);
    assert.match(patchTransAmPreset(custom).report.warning,/P31/);
    const result = getScript(JSON.parse(ui.json)).content;
    assert.ok(result.includes('/* custom */'));
    assert.ok(!result.includes('/* P31-haro-'));
});

if (raw) test('删楼、改楼和切换回复只校验事件，联动过程中不读写旧核销历史', async () => {
    const functions = upgraded.match(/^(?:async )?function (?:readHaroConsoleState|haroOwnsFollowups|bigSummaryPendingEntry|syncUnresolvedItems|reconcileOnMessageMutation)\([^\n]*\) \{[\s\S]*?\n\}/gm);
    assert.equal(functions.length,5);
    const book = [{name:'旧账本',content:'旧记录',extra:{ta:{isPending:true,resolvedHistory:[{item:'找回钥匙',stamp:'已删除'}]}}}];
    const original = structuredClone(book);
    const chat = {chat:[],getCurrentChatId:()=>'A'};
    const haro = {v:1,enabled:true};
    let changeDuringRead = false, writes = 0, checks = 0, scans = 0;
    const env = {
        host:{__haroMemory__:haro}, quickDisposed:false, bigSummaryBusy:false, pendingWriteBusy:false,
        taReconcileInFlight:false, bigSummaryContext:()=>chat, resolveActiveSummaryBookName:()=>({bookName:'A'}),
        isOwnedSummaryBook:()=>true, bigSummaryRows:()=>[], bigSummaryEntries:()=>[], bigSummaryKey:'ta',
        orphanedSummaryFloors:()=>{ checks++; return []; }, drainTaReconcileIfReady(){}, bigSummaryPendingName:'旧账本',
        resolveThFn:name=>name==='getWorldbook' ? async () => {
            if (changeDuringRead) haro.enabled = false;
            return book;
        } : async (_,update)=>{ writes++; book.splice(0,book.length,...update(book)); return book; },
        resolvedPendingItems:()=>{ scans++; return new Set(); },
        extractPendingLines:()=>[], formatPendingEntryContent:items=>items.join('\n')
    };
    vm.runInNewContext(functions.join('\n'),env);
    await env.syncUnresolvedItems('<ta_resolve>找回钥匙</ta_resolve>');
    for (const reason of ['deleted','edited','swiped']) await env.reconcileOnMessageMutation(reason);
    changeDuringRead = true;
    await env.reconcileOnMessageMutation('deleted');
    assert.equal(scans,0);
    assert.equal(checks,4);
    assert.equal(writes,0);
    assert.deepEqual(book,original);
    await env.syncUnresolvedItems('<ta_resolve>找回钥匙</ta_resolve>');
    await env.reconcileOnMessageMutation('deleted');
    assert.equal(scans,1);
    assert.equal(writes,1);
    assert.equal(book[0].content,'找回钥匙');
});
