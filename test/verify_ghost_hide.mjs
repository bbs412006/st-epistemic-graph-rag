import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
    GHOST_HIDE_META_KEY,
    computeSteppedHideTargets,
    applyGhostHideToFloors,
    restoreGhostHiddenFloors,
    countGhostHiddenFloors,
    findRealtimeCoveredFloors
} from '../ghost_hide.js';
import * as backfill from '../backfill.js';
import {detectTransAmKernel} from '../provider_api.js';
import * as ghostHide from '../ghost_hide.js';
import * as backendSync from '../backend_sync.js';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const { floorStamp, planSources, updateCoverage } = backfill;

function makeMsg(idx, { isUser = idx % 2 === 1, text = `第 ${idx} 楼消息`, isSystem = false, extra = {} } = {}) {
    return {
        is_user: isUser,
        name: isUser ? 'Player' : 'Alice',
        mes: text,
        is_system: isSystem,
        extra: { ...extra }
    };
}

function makeCoveredGraph(rawChat, skipFloors = new Set()) {
    const graph = new LongTermEpistemicGraph();
    for (let i = 0; i < rawChat.length; i++) {
        if (!skipFloors.has(i)) {
            graph.coveredFloors.set(i, floorStamp(rawChat[i]));
        }
    }
    return graph;
}

// 1. floorStamp invariance before & after applyGhostHideToFloors / restoreGhostHiddenFloors
{
    const rawChat = [makeMsg(0, { isUser: false }), makeMsg(1, { isUser: true }), makeMsg(2, { isUser: false })];
    const stampsBefore = rawChat.map(m => floorStamp(m));
    const domCalls = [];
    const applied = applyGhostHideToFloors(rawChat, [0, 1], { updateDom: (i, h) => domCalls.push([i, h]) });
    assert.deepEqual(applied, [0, 1]);
    assert.deepEqual(domCalls, [[0, true], [1, true]]);
    assert.equal(rawChat[0].is_system, true);
    assert.equal(rawChat[0].extra[GHOST_HIDE_META_KEY], true);
    assert.deepEqual(rawChat.map(m => floorStamp(m)), stampsBefore, 'applyGhostHideToFloors must not alter floorStamp');

    const restored = restoreGhostHiddenFloors(rawChat, { updateDom: (i, h) => domCalls.push([i, h]) });
    assert.deepEqual(restored, [0, 1]);
    assert.equal(rawChat[0].is_system, false);
    assert.equal(GHOST_HIDE_META_KEY in rawChat[0].extra, false);
    assert.deepEqual(rawChat.map(m => floorStamp(m)), stampsBefore, 'restoreGhostHiddenFloors must not alter floorStamp');
}

// 2. Full 1..28 floor stepped rhythm (recentWindow=16, stepSize=6)
{
    const rawChat = [];
    const graph = new LongTermEpistemicGraph();
    const visibleCount = () => rawChat.filter(m => !m.is_system).length;

    for (let i = 0; i < 21; i++) {
        const msg = makeMsg(i);
        rawChat.push(msg);
        graph.coveredFloors.set(i, floorStamp(msg));
    }
    assert.equal(visibleCount(), 21);
    assert.deepEqual(computeSteppedHideTargets(rawChat, graph), [], '21 visible floors should hide 0');

    // 22nd visible floor -> hide 6 floors (0..5), leaving 16 visible
    const msg21 = makeMsg(21);
    rawChat.push(msg21);
    graph.coveredFloors.set(21, floorStamp(msg21));
    const targets22 = computeSteppedHideTargets(rawChat, graph);
    assert.deepEqual(targets22, [0, 1, 2, 3, 4, 5]);
    applyGhostHideToFloors(rawChat, targets22);
    assert.equal(visibleCount(), 16);

    // 23..27 total floors (17..21 visible) -> hide 0 new floors to preserve KV prefix cache
    for (let i = 22; i <= 26; i++) {
        const msg = makeMsg(i);
        rawChat.push(msg);
        graph.coveredFloors.set(i, floorStamp(msg));
        assert.deepEqual(computeSteppedHideTargets(rawChat, graph), [], `floor ${i + 1} should not trigger new hide`);
    }
    assert.equal(visibleCount(), 21);

    // 28th total floor (22 visible) -> hide next 6 floors (6..11), leaving 16 visible
    const msg27 = makeMsg(27);
    rawChat.push(msg27);
    graph.coveredFloors.set(27, floorStamp(msg27));
    const targets28 = computeSteppedHideTargets(rawChat, graph);
    assert.deepEqual(targets28, [6, 7, 8, 9, 10, 11]);
    applyGhostHideToFloors(rawChat, targets28);
    assert.equal(visibleCount(), 16);
    assert.deepEqual(countGhostHiddenFloors(rawChat), { pluginHidden: 12, totalHidden: 12 });
}

// 3. Uncovered floor 0 (opening) is never hidden; covered 1..5 are hidden
{
    const rawChat = Array.from({ length: 22 }, (_, i) => makeMsg(i));
    const graph = makeCoveredGraph(rawChat, new Set([0]));
    const targets = computeSteppedHideTargets(rawChat, graph);
    assert.deepEqual(targets, [1, 2, 3, 4, 5]);
    assert.equal(targets.includes(0), false, 'uncovered floor 0 must never be hidden');
}

// 4. Manual /hide and TRANS-AM summary hidden floors are never tagged or restored by plugin
{
    const rawChat = Array.from({ length: 24 }, (_, i) => makeMsg(i));
    rawChat[0].is_system = true; // manual /hide
    rawChat[1].is_system = true;
    rawChat[1].extra.transam_summary_hidden = true; // TRANS-AM summary hide

    const graph = makeCoveredGraph(rawChat);
    const targets = computeSteppedHideTargets(rawChat, graph);
    // visibleIndices starts at 2..23 (22 visible) -> cutoff = 6 -> visibleIndices.slice(0, 6) = [2,3,4,5,6,7]
    assert.deepEqual(targets, [2, 3, 4, 5, 6, 7]);

    // Even if someone passes [0, 1, 2, 3] directly to applyGhostHideToFloors, 0 & 1 are skipped
    const applied = applyGhostHideToFloors(rawChat, [0, 1, 2, 3]);
    assert.deepEqual(applied, [2, 3]);
    assert.equal(rawChat[0].extra[GHOST_HIDE_META_KEY], undefined);
    assert.equal(rawChat[1].extra[GHOST_HIDE_META_KEY], undefined);
    assert.deepEqual(countGhostHiddenFloors(rawChat), { pluginHidden: 2, totalHidden: 4 });

    const restored = restoreGhostHiddenFloors(rawChat);
    assert.deepEqual(restored, [2, 3]);
    assert.equal(rawChat[0].is_system, true, 'manual /hide must remain hidden');
    assert.equal(rawChat[1].is_system, true, 'TRANS-AM summary hide must remain hidden');
    assert.deepEqual(countGhostHiddenFloors(rawChat), { pluginHidden: 0, totalHidden: 2 });
}

// 5. findRealtimeCoveredFloors pairs consecutive visible user floors + aiFloor, stopping at AI/system
{
    const rawChat = [
        makeMsg(0, { isUser: false }),
        makeMsg(1, { isUser: true }),
        makeMsg(2, { isUser: true, isSystem: true }), // hidden system floor
        makeMsg(3, { isUser: true }),
        makeMsg(4, { isUser: true }),
        makeMsg(5, { isUser: false })
    ];
    assert.deepEqual(findRealtimeCoveredFloors(rawChat, 5), [3, 4, 5]);

    const rawChat2 = [
        makeMsg(0, { isUser: true }),
        makeMsg(1, { isUser: true }),
        makeMsg(2, { isUser: true }),
        makeMsg(3, { isUser: true }),
        makeMsg(4, { isUser: false })
    ];
    assert.deepEqual(findRealtimeCoveredFloors(rawChat2, 4, 3), [1, 2, 3, 4]);
    assert.deepEqual(findRealtimeCoveredFloors(rawChat2, 0), [0]);
}

// 6. long_term_graph_rag.js coveredPairFloors lifecycle (serialize, rollback, swipe, delete, truncate)
{
    const rawChat = [
        makeMsg(0, { isUser: false }),
        makeMsg(1, { isUser: true }),
        makeMsg(2, { isUser: false }),
        makeMsg(3, { isUser: true }),
        makeMsg(4, { isUser: false })
    ];
    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent({
        event: {
            id: 'ev_2',
            messageId: 2,
            participants: ['Alice'],
            summary: '第一轮',
            floorStamp: floorStamp(rawChat[2]),
            coveredPairFloors: [1, 2]
        },
        facts: [{ id: 'f_2_1', content: 'Alice 喝了茶', entities: ['Alice'] }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_2_1', sourceType: 'DIRECT_OBSERVATION' }]
    });
    graph.coveredFloors.set(1, floorStamp(rawChat[1]));
    graph.coveredFloors.set(2, floorStamp(rawChat[2]));

    await graph.ingestEvent({
        event: {
            id: 'ev_4',
            messageId: 4,
            participants: ['Alice'],
            summary: '第二轮',
            floorStamp: floorStamp(rawChat[4]),
            coveredPairFloors: [3, 4]
        },
        facts: [{ id: 'f_4_1', content: 'Alice 离开房间', entities: ['Alice'] }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_4_1', sourceType: 'DIRECT_OBSERVATION' }]
    });
    graph.coveredFloors.set(3, floorStamp(rawChat[3]));
    graph.coveredFloors.set(4, floorStamp(rawChat[4]));

    // Serialize/deserialize preserves coveredPairFloors
    const cloned = new LongTermEpistemicGraph();
    cloned.deserialize(JSON.parse(JSON.stringify(graph.serialize())));
    assert.deepEqual(cloned.events.get('ev_2').coveredPairFloors, [1, 2]);

    // switchSwipeBranch to uncached branch clears paired coveredFloors; switching back restores them
    assert.equal(cloned.switchSwipeBranch(2, 0, 1), false);
    assert.equal(cloned.coveredFloors.has(1), false);
    assert.equal(cloned.coveredFloors.has(2), false);
    assert.equal(cloned.coveredFloors.has(3), true);
    assert.equal(cloned.coveredFloors.has(4), true);

    assert.equal(cloned.switchSwipeBranch(2, 1, 0), true);
    assert.equal(cloned.coveredFloors.has(1), true);
    assert.equal(cloned.coveredFloors.has(2), true);

    // rollbackFloor removes both AI floor and paired user floor
    cloned.rollbackFloor(2);
    assert.equal(cloned.coveredFloors.has(1), false);
    assert.equal(cloned.coveredFloors.has(2), false);
    assert.equal(cloned.coveredFloors.has(3), true);
    assert.equal(cloned.coveredFloors.has(4), true);

    // shiftFloorsAfterDelete(0) shifts ev_4.coveredPairFloors [3,4] -> [2,3]
    cloned.shiftFloorsAfterDelete(0);
    assert.deepEqual(cloned.events.get('ev_4').coveredPairFloors, [2, 3]);
    assert.equal(cloned.coveredFloors.has(2), true);
    assert.equal(cloned.coveredFloors.has(3), true);

    // truncateFromFloor(3) removes ev_4 and clears its paired floor 2 as well
    cloned.truncateFromFloor(3);
    assert.equal(cloned.events.has('ev_4'), false);
    assert.equal(cloned.coveredFloors.has(2), false);
    assert.equal(cloned.coveredFloors.has(3), false);
}

// 7. sourceFloors accurately maps visible chat indices to rawChat indices after ghost-hide
{
    const rawChat = Array.from({ length: 10 }, (_, i) => makeMsg(i));
    applyGhostHideToFloors(rawChat, [0, 1, 2, 3]);
    const visibleChat = rawChat.filter(m => !m.is_system).map(m => ({ ...m }));
    const graph = new LongTermEpistemicGraph();
    const mapped = graph.sourceFloors(visibleChat, rawChat);
    assert.deepEqual(mapped, [4, 5, 6, 7, 8, 9]);
}

// 8. planSources('gap') retains plugin-hidden floors (no obsolete wipe) while still skipping manual /hide
{
    const rawChat = [
        makeMsg(0, { isUser: false, text: '手动隐藏的开场白', isSystem: true }),
        makeMsg(1, { isUser: true, text: '插件隐藏的用户楼层' }),
        makeMsg(2, { isUser: false, text: '插件隐藏的 AI 楼层' }),
        makeMsg(3, { isUser: true, text: '可见的近期用户楼层' })
    ];
    applyGhostHideToFloors(rawChat, [1, 2]);
    const sources = planSources({ chatId: 'gap-test', chat: rawChat }, '', '', false);
    const sourceKeys = sources.map(s => s.key);
    assert.equal(sourceKeys.includes('eg-backfill:["chat",0]:0'), false, 'manual /hide floor must still be skipped');
    assert.equal(sourceKeys.includes('eg-backfill:["chat",1]:0'), false, 'plugin hiding does not make user input a target');
    assert.equal(sourceKeys.includes('eg-backfill:["chat",2]:0'), true, 'plugin-hidden floor 2 must remain in planSources');
    assert.equal(sourceKeys.includes('eg-backfill:["chat",3]:0'), false);
}

// 9. updateCoverage preserves realtime <ta_graph_delta> coveredFloors & coveredPairFloors
{
    const rawChat = [
        makeMsg(0, { isUser: false }),
        makeMsg(1, { isUser: true }),
        makeMsg(2, { isUser: false }),
        makeMsg(3, { isUser: true }),
        makeMsg(4, { isUser: false })
    ];
    const graph = new LongTermEpistemicGraph();
    await graph.ingestEvent({
        event: {
            id: 'ev_rt_4',
            messageId: 4,
            participants: ['Alice'],
            summary: '实时回合',
            floorStamp: floorStamp(rawChat[4]),
            coveredPairFloors: [3, 4]
        },
        facts: [{ id: 'fact_rt_4', content: 'Alice opened the door.' }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'fact_rt_4', sourceType: 'ACTOR' }]
    });
    graph.coveredFloors.set(3, floorStamp(rawChat[3]));
    graph.coveredFloors.set(4, floorStamp(rawChat[4]));

    const sources = planSources({ chatId: 'cov-test', chat: rawChat }, '', '', false);
    updateCoverage(graph, sources);
    assert.equal(graph.coveredFloors.get(3), floorStamp(rawChat[3]), 'realtime paired user floor 3 must survive updateCoverage');
    assert.equal(graph.coveredFloors.get(4), floorStamp(rawChat[4]), 'realtime AI floor 4 must survive updateCoverage');
    graph.facts.clear();
    updateCoverage(graph, sources, { chat: rawChat });
    assert.equal(graph.coveredFloors.size, 0, 'presence alone cannot justify hiding either paired floor');
}

// 10. Integration: parseAndApplyGraphMarkup, epistemicGraphInterceptor order, and restoreUncoveredGhostFloors
{
    const projectRoot = new URL('../', import.meta.url);
    let source = runtimeSource();
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const prompts = new Map();
    const handlers = new Map();
    const settings = {
        'st-epistemic-graph-rag': {
            enabled: true,
            speakerMode: 'follow',
            recentWindowSize: 16,
            topK: 8,
            maskAbsentHistory: false,
            autoHideCoveredFloors: true,
            steppedWindow: true
        }
    };
    const rawChat = Array.from({ length: 22 }, (_, i) => makeMsg(i, {
        isUser: i % 2 === 1,
        text: i % 2 === 1 ? `用户发言 ${i}` : `Alice 回应 ${i}`
    }));
    const context = {
        chatId: 'ghost-int-chat',
        name2: 'Alice',
        characters: [{ name: 'Alice' }],
        chat: rawChat,
        saveChat: async () => {}
    };
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    let readyPromise;
    function jquery(arg) {
        if (typeof arg === 'function') {
            readyPromise = Promise.resolve().then(arg);
            return;
        }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
    }
    const sandbox = {
        ...backfill,
    detectTransAmKernel,
        ...ghostHide,
        ...backendSync,
        mountMemoryWand: () => true,
        refreshMemoryPanel: () => {},
        openMemoryCenter: () => true,
        ensureDisplayHideRegex: () => false,
        generateSummary: async () => '',
        normalizeProviderConfig: (_k, v) => v,
        setSessionApiKey: () => {},
        testProviderApi: async () => ({ ok: true }),
        fetchProviderModels: async () => ({ format: 'openai', models: [], ids: [] }),
        importGraphJson: async () => ({}),
        exportGraphJson: () => '{}',
        console, URL, Map, Set, JSON, Math, Number, Array, String, Boolean, Promise, RegExp, Object, Error,
        setTimeout: () => 0,
        clearTimeout: () => {},
        toastr: undefined,
        document: { getElementById: () => null, querySelector: () => null },
        jQuery: jquery,
        extension_settings: settings,
        eventSource: { on: (event, handler) => handlers.set(event, handler) },
        event_types: {
            CHAT_CHANGED: 'chat_changed',
            MESSAGE_RECEIVED: 'message_received',
            MESSAGE_EDITED: 'message_edited',
            MESSAGE_SWIPED: 'message_swiped',
            MESSAGE_DELETED: 'message_deleted'
        },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: (key, value) => prompts.set(key, value),
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph() { return null; }
            async saveGraph() {}
            async deleteGraph() {}
        },
        EmbeddingService,
        LongTermEpistemicGraph: class extends LongTermEpistemicGraph {
            constructor() { return graphInstance; }
        }
    };
    vm.createContext(sandbox);
    Object.assign(sandbox,runtimeModules);
    vm.runInContext(source, sandbox);
    await readyPromise;

    // 10a. Empty facts can record presence but cannot justify automatic hiding.
    rawChat[2].mes = '日常水楼 <ta_graph_delta>{"location":"客厅","present":["Alice"],"summary":"闲聊","facts":[]}</ta_graph_delta>';
    const okEmpty = await sandbox.parseAndApplyGraphMarkup(rawChat[2].mes, 2, graphInstance, { stamp: floorStamp(rawChat[2]), rawChat });
    assert.equal(okEmpty, true);
    assert.ok(graphInstance.messagePresence.get(2)?.has('Alice'));
    assert.equal(graphInstance.coveredFloors.has(1), false);
    assert.equal(graphInstance.coveredFloors.has(2), false);

    rawChat[4].mes = '没有标签的回复';
    const noTag = await sandbox.parseAndApplyGraphMarkup(rawChat[4].mes, 4, graphInstance, { stamp: floorStamp(rawChat[4]), rawChat });
    assert.equal(noTag, false);
    assert.equal(graphInstance.coveredFloors.has(4), false);

    rawChat[6].mes = '损坏标签 <ta_graph_delta>{bad json</ta_graph_delta>';
    const badTag = await sandbox.parseAndApplyGraphMarkup(rawChat[6].mes, 6, graphInstance, { stamp: floorStamp(rawChat[6]), rawChat });
    assert.equal(badTag, false);
    assert.equal(graphInstance.coveredFloors.has(6), false);

    // 10b. Cover 0..5, run epistemicGraphInterceptor: precomputedFloors runs BEFORE applyGhostHideToFloors, chat.splice aligns
    for (let i = 0; i < 6; i++) graphInstance.coveredFloors.set(i, floorStamp(rawChat[i]));
    rawChat[6].mes = 'Alice 回应 6';
    const outgoingChat = rawChat.map(m => ({ ...m, extra: { ...m.extra } }));
    await sandbox.epistemicGraphInterceptor(outgoingChat, 8000, () => {}, 'normal');
    assert.deepEqual(rawChat.slice(0, 6).map(m => m.extra[GHOST_HIDE_META_KEY]), [true, true, true, true, true, true]);
    assert.equal(outgoingChat.length, 16, 'outgoingChat must splice out the exact 6 covered floors');
    assert.equal(outgoingChat[0].mes, rawChat[6].mes);

    // 10c. restoreUncoveredGhostFloors restores when content changes (fingerprint mismatch) even if coveredFloors still has key
    rawChat[2].mes = '被手动篡改后的内容';
    const restored = await sandbox.restoreUncoveredGhostFloors(context, [2]);
    assert.deepEqual(restored, [2]);
    assert.equal(rawChat[2].is_system, false);
    assert.equal(GHOST_HIDE_META_KEY in rawChat[2].extra, false);
}

console.log('verify_ghost_hide: ok');
