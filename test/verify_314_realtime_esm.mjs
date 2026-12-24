// Native ESM regression tests for realtime auto-graph ingestion and error reporting.
// Uses test/esm_host_loader.mjs instead of VM concatenation so missing ES module
// imports (like promptState in graph_extraction.js) fail immediately.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { setImmediate as flush } from 'node:timers/promises';

register('./esm_host_loader.mjs', import.meta.url);

// Minimal globals required by index.js / host_events.js / memory_panel.js in Node ESM.
let readyPromise = Promise.resolve();
globalThis.jQuery = arg => {
    if (typeof arg === 'function') {
        readyPromise = Promise.resolve().then(arg);
        return;
    }
    return {
        length: 0,
        on() { return this; },
        val() { return this; },
        text() { return this; },
        prop() { return false; },
        attr() { return this; }
    };
};
globalThis.document ||= {
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {}
};
globalThis.window ||= globalThis;

const stub = await import('./esm_host_stub.mjs');
stub.extension_settings['st-epistemic-graph-rag'] = {
    enabled: true,
    realtimeBuildMode: 'inline',
    autoSeedProfileFromLore: false,
    autoHideCoveredFloors: false,
    showHaroFab: false,
    summaryApi: { mode: 'tavern' },
    vectorApi: { mode: 'disabled' }
};

const { graph, parseAndApplyGraphMarkup } = await import('../index.js');
const { buildState, promptState, storeState } = await import('../runtime_state.js');
const { storage } = await import('../runtime_session.js');

await readyPromise;

function makeDeltaReply(prose, delta) {
    return {
        is_user: false,
        name: '沈星',
        swipe_id: 0,
        extra: {},
        mes: `${prose}<ta_graph_delta>${JSON.stringify(delta)}</ta_graph_delta>`
    };
}

async function setupChat(chatId, rows) {
    const ctx = {
        chatId,
        name1: '林舟',
        name2: '沈星',
        chat: rows,
        chatMetadata: {},
        characters: [{ name: '沈星' }],
        async saveMetadata() {},
        async saveChat() {}
    };
    stub.__setHostContext(ctx);
    for (const fn of stub.eventSource._handlers.get(stub.event_types.CHAT_CHANGED) || []) {
        await fn();
    }
    return ctx;
}

async function fireMessageReceived(index, type = 'normal') {
    for (const fn of stub.eventSource._handlers.get(stub.event_types.MESSAGE_RECEIVED) || []) {
        await fn(index, type);
    }
    await flush();
    await storeState.writeQueue;
    await flush();
}

test('3.1.4 Native ESM: 内联 <ta_graph_delta> 自动建图在真实 ES 模块作用域下正常落库并消费 promptState.promptedConsolidation', async () => {
    const ctx = await setupChat('esm-realtime-ok', [
        { is_user: true, name: '林舟', mes: '把信封收好。', extra: {} }
    ]);
    const prose = '沈星当场签收了那封蓝漆信封。';
    const delta = {
        present: ['沈星', '林舟'],
        trackedNpcs: ['沈星'],
        facts: [{ id: 'f1', content: prose, quote: prose }],
        grants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: prose }]
    };
    ctx.chat.push(makeDeltaReply(prose, delta));

    await fireMessageReceived(1, 'normal');

    assert.equal(graph.facts.size, 1, '内联自动建图应成功写入 1 条事实');
    assert.equal(buildState.failedSilentJobs.size, 0, '正常内联建图不应产生失败记录或误报本地写入未完成');
    assert.equal(storeState.unsavedGraph, '', '正常保存后不应标记 unsavedGraph');

    // 再验证带 promptState.promptedConsolidation 的内联大事件折叠消费
    for (let i = 2; i <= 5; i++) {
        await graph.ingestEvent({
            event: { id: `evt_ep_${i}`, messageId: i, participants: ['沈星'], location: '渡口' },
            facts: [{ id: `ep_${i}`, content: `沈星在渡口核对第${i}箱货单。`, entities: ['沈星', '渡口'] }],
            epistemicGrants: [{ npcId: '沈星', factId: `ep_${i}`, sourceType: 'ACTOR', learnedAtMsg: i }]
        }, { skipEmbedding: true });
    }
    const sig = graph.computeFactKnowersSignature('ep_2');
    const childShortIds = ['ep_2', 'ep_3', 'ep_4', 'ep_5'].map(id => graph.facts.get(id).shortId);
    promptState.promptedConsolidation = {
        chatId: 'esm-realtime-ok',
        key: `${sig}::渡口`,
        knowersSig: sig,
        childFactIds: ['ep_2', 'ep_3', 'ep_4', 'ep_5'],
        knowers: ['沈星'],
        floor: 6
    };
    ctx.chat.push(
        { is_user: true, name: '林舟', mes: '货单都清完了吗？', extra: {} },
        { is_user: true, name: '林舟', mes: '继续。', extra: {} },
        { is_user: true, name: '林舟', mes: '继续。', extra: {} },
        { is_user: true, name: '林舟', mes: '继续。', extra: {} }
    );
    const report = {};
    const foldMsg = makeDeltaReply('沈星合上账册。', {
        present: ['沈星'],
        facts: [],
        grants: [],
        noNewFacts: true,
        consolidations: [{
            childIds: childShortIds,
            summary: '沈星在渡口逐箱核对了全部货单。',
            location: '渡口',
            timeRange: '第1天·夜'
        }]
    });
    ctx.chat[6] = foldMsg;
    const ok = await parseAndApplyGraphMarkup(foldMsg.mes, 6, graph, { rawChat: ctx.chat, report });
    assert.equal(ok, true);
    assert.equal(report.consolidatedEpisodes, 1, '应通过 promptState.promptedConsolidation 消费折叠任务');
    assert.equal(promptState.promptedConsolidation, null, '消费后应清空 promptState.promptedConsolidation');
});

test('3.1.4 Native ESM: 存储失败报告 saveFailed，而保存前写入异常不再误报为本地写入未完成', async () => {
    const origSaveUid = storage.saveGraphWithUid.bind(storage);
    const origSave = storage.saveGraph.bind(storage);
    const origConsoleError = console.error;
    const loggedErrors = [];
    console.error = (...args) => loggedErrors.push(args);
    try {
        // 1) 真实存储异常 -> 应标记 stage=save (code=saveFailed, 本地写入未完成)
        const ctx1 = await setupChat('esm-save-fail', [
            { is_user: true, name: '林舟', mes: '继续。', extra: {} }
        ]);
        storage.saveGraphWithUid = async () => { throw new Error('QuotaExceededError'); };
        storage.saveGraph = async () => { throw new Error('QuotaExceededError'); };
        const prose = '沈星锁上了仓库铁门。';
        ctx1.chat.push(makeDeltaReply(prose, {
            present: ['沈星'],
            facts: [{ id: 'f1', content: prose, quote: prose }],
            grants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: prose }]
        }));
        await fireMessageReceived(1, 'normal');
        const saveFail = buildState.failedSilentJobs.get('esm-save-fail:1');
        assert.ok(saveFail, '存储失败应记录失败项');
        assert.equal(saveFail.code, 'saveFailed');
        assert.equal(saveFail.reason, '本地写入未完成');

        // 2) 保存前异常 -> 应记录非 saveFailed（实时建图写入异常），不误导为优先重试本地保存
        storage.saveGraphWithUid = origSaveUid;
        storage.saveGraph = origSave;
        const ctx2 = await setupChat('esm-write-fail', [
            { is_user: true, name: '林舟', mes: '继续。', extra: {} }
        ]);
        const origIngest = buildState.ingestReply;
        buildState.ingestReply = async () => { throw new TypeError('simulated pre-save bug'); };
        try {
            ctx2.chat.push(makeDeltaReply(prose, {
                present: ['沈星'],
                facts: [{ id: 'f1', content: prose, quote: prose }],
                grants: [{ npcId: '沈星', factId: 'f1', sourceType: 'ACTOR', quote: prose }]
            }));
            await fireMessageReceived(1, 'normal');
            const writeFail = buildState.failedSilentJobs.get('esm-write-fail:1');
            assert.ok(writeFail, '保存前异常也应记录失败项');
            assert.equal(writeFail.code, 'failed', '保存前异常不应归类为 saveFailed');
            assert.equal(writeFail.reason, '实时建图写入异常');
            assert.ok(loggedErrors.some(args => String(args[1] || '').includes('实时建图处理异常')), '异常应输出到控制台以便排障');
        } finally {
            buildState.ingestReply = origIngest;
        }
    } finally {
        storage.saveGraphWithUid = origSaveUid;
        storage.saveGraph = origSave;
        console.error = origConsoleError;
    }
});
