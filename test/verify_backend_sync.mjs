import { runtimeSource } from './experience/runtime_source.mjs';
import * as runtimeModules from './runtime_modules.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
    BACKEND_BACKUP_KEY,
    BACKEND_BACKUP_SCHEMA,
    buildBackendBackupEnvelope,
    reattachLocalEmbeddings,
    resolveBestGraphSnapshot
} from '../backend_sync.js';
import * as backendSync from '../backend_sync.js';
import * as backfill from '../backfill.js';
import * as ghostHide from '../ghost_hide.js';
import { EmbeddingService } from '../embedding_service.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

const stamps = ['19:ac83d02e', '20:63e30571'];
const backedUp = backendSync.stripEmbeddingsFromSerialized({ _floorStamps: stamps });
assert.deepEqual(backedUp._floorStamps, stamps);
assert.notEqual(backedUp._floorStamps, stamps);

// 1. graph.serialize({ includeEmbeddings: false }) strips all embeddings across facts, edges, and swipeBranches
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: {
            id: 'ev_1',
            messageId: 2,
            participants: ['Alice', 'Bob'],
            summary: '秘密会面',
            coveredPairFloors: [1, 2]
        },
        facts: [
            {
                id: 'f_1',
                content: 'Alice 把钥匙放进了铁盒。',
                entities: ['Alice', '钥匙'],
                embedding: new Float32Array([0.1, 0.2, 0.3]),
                embeddingSpace: 'space-v1'
            }
        ],
        epistemicGrants: [
            { npcId: 'Alice', factId: 'f_1', sourceType: 'ACTOR', learnedAtMsg: 2 },
            {
                npcId: 'Bob',
                factId: 'f_1',
                sourceType: 'HEARSAY',
                learnedAtMsg: 2,
                distortedContent: 'Bob 听说 Alice 收起了什么东西。'
            }
        ]
    });
    const bobEdge = g.knowledgeEdges.get('Bob').get('f_1');
    bobEdge.distortedEmbedding = new Float32Array([0.4, 0.5, 0.6]);
    bobEdge.distortedEmbeddingSpace = 'space-v1';
    g.coveredFloors.set(1, 'stamp-1');
    g.coveredFloors.set(2, 'stamp-2');
    g.switchSwipeBranch(2, 0, 1);
    g.switchSwipeBranch(2, 1, 0);

    const stripped = g.serialize({ includeEmbeddings: false });
    const jsonText = JSON.stringify(stripped);
    assert.equal(jsonText.includes('0.1'), false, 'fact embedding must be stripped');
    assert.equal(jsonText.includes('0.4'), false, 'distortedEmbedding must be stripped');
    assert.equal(jsonText.includes('embeddingSpace'), false, 'embeddingSpace must be stripped');
    assert.equal(jsonText.includes('distortedEmbeddingSpace'), false, 'distortedEmbeddingSpace must be stripped');
    assert.equal(stripped.facts[0][1].content, 'Alice 把钥匙放进了铁盒。');
    assert.equal(stripped.coveredFloors.length, 2);
}

// 2. buildBackendBackupEnvelope normal & too_large protection
{
    const g = new LongTermEpistemicGraph();
    await g.ingestEvent({
        event: { id: 'ev_1', messageId: 1, participants: ['Alice'], summary: 'test' },
        facts: [{ id: 'f_1', content: '一段用于测试体积上限的文本内容。', entities: ['Alice'], embedding: new Float32Array([1, 2, 3]) }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_1', sourceType: 'ACTOR', learnedAtMsg: 1 }]
    });
    const ser = g.serialize({ binaryEmbeddings: true });
    const okRes = buildBackendBackupEnvelope(ser, { uid: 'u1', revision: 3, updatedAt: 1000 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.envelope.schema, BACKEND_BACKUP_SCHEMA);
    assert.equal(okRes.envelope.uid, 'u1');
    assert.equal(okRes.envelope.revision, 3);
    assert.equal('embedding' in okRes.envelope.graph.facts[0][1], false);

    const tooLargeRes = buildBackendBackupEnvelope(ser, { uid: 'u1', revision: 3, updatedAt: 1000, maxBytes: 20 });
    assert.equal(tooLargeRes.ok, false);
    assert.equal(tooLargeRes.reason, 'too_large');
}

// 3. reattachLocalEmbeddings reattaches exact matches only
{
    const local = {
        facts: [
            ['f1', { id: 'f1', content: '内容未变', embedding: new Float32Array([0.9, 0.1]), embeddingSpace: 'sp1' }],
            ['f2', { id: 'f2', content: '旧内容', embedding: new Float32Array([0.5, 0.5]), embeddingSpace: 'sp1' }]
        ],
        knowledgeEdges: [
            ['Bob', [['f1', { distortedContent: '传闻未变', distortedEmbedding: new Float32Array([0.2, 0.8]), distortedEmbeddingSpace: 'sp1' }]]]
        ]
    };
    const target = {
        facts: [
            ['f1', { id: 'f1', content: '内容未变' }],
            ['f2', { id: 'f2', content: '已被修改的新内容' }]
        ],
        knowledgeEdges: [
            ['Bob', [['f1', { distortedContent: '传闻未变' }]]]
        ]
    };
    const merged = reattachLocalEmbeddings(target, local);
    assert.equal(merged.facts[0][1].embedding instanceof Float32Array, true);
    assert.equal(merged.facts[0][1].embeddingSpace, 'sp1');
    assert.equal(merged.facts[1][1].embedding, undefined, 'changed content must NOT reuse stale embedding');
    assert.equal(merged.knowledgeEdges[0][1][0][1].distortedEmbedding instanceof Float32Array, true);
}

// 4. resolveBestGraphSnapshot all 6 multi-device scenarios
{
    const baseGraph = { facts: [['f1', { id: 'f1', content: 'c1' }]], events: [], npcs: [] };
    const localWithVec = {
        facts: [['f1', { id: 'f1', content: 'c1', embedding: new Float32Array([0.3, 0.7]), embeddingSpace: 'sp1' }]],
        events: [],
        npcs: [],
        _syncMeta: { uid: 'u1', revision: 2, updatedAt: 200 }
    };
    const backendEnv = (rev, ts, graphData = baseGraph) => ({
        schema: 1,
        uid: 'u1',
        revision: rev,
        updatedAt: ts,
        graph: graphData
    });

    // 4.1 both missing
    assert.equal(resolveBestGraphSnapshot(null, null).source, 'none');

    // 4.2 backend only (new device / cleared browser)
    const r2 = resolveBestGraphSnapshot(null, backendEnv(4, 400));
    assert.equal(r2.source, 'backend');
    assert.equal(r2.needLocalSave, true);
    assert.equal(r2.needBackendSave, false);

    // 4.3 local only (legacy v0.8.1 upgrade)
    const r3 = resolveBestGraphSnapshot({ graph: { facts: [['f1', { id: 'f1', content: 'legacy' }]] } }, null);
    assert.equal(r3.source, 'local');
    assert.equal(r3.needLocalSave, false);
    assert.equal(r3.needBackendSave, true);

    // 4.4 backend newer (including cleared graph on another device + reattach on non-cleared)
    const r4a = resolveBestGraphSnapshot({ graph: localWithVec }, backendEnv(3, 300));
    assert.equal(r4a.source, 'backend');
    assert.equal(r4a.needLocalSave, true);
    assert.equal(r4a.data.facts[0][1].embedding instanceof Float32Array, true, 'must reattach local embedding when backend wins');

    const emptyGraph = { facts: [], events: [], npcs: [] };
    const r4b = resolveBestGraphSnapshot({ graph: localWithVec }, backendEnv(5, 500, emptyGraph));
    assert.equal(r4b.source, 'backend');
    assert.equal(r4b.data.facts.length, 0, 'cleared backend graph must not resurrect local stale facts');

    // 4.5 local newer (last backend save failed -> self-heal)
    const r5 = resolveBestGraphSnapshot({ graph: localWithVec }, backendEnv(1, 100));
    assert.equal(r5.source, 'local');
    assert.equal(r5.needBackendSave, true);
    assert.equal(r5.needLocalSave, false);

    // 4.6 equal revision & updatedAt -> prefer local binary vectors
    const r6 = resolveBestGraphSnapshot({ graph: localWithVec }, backendEnv(2, 200));
    assert.equal(r6.source, 'local');
    assert.equal(r6.needLocalSave, false);
    assert.equal(r6.needBackendSave, false);
}

// 5. Integration test with index.js in vm sandbox
{
    const projectRoot = new URL('../', import.meta.url);
    let source = runtimeSource();
    source = source.replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/\bexport\s+(?=(?:async\s+)?function|const|let|class)/g, '');

    const dbRecords = new Map();
    let saveMetadataCalls = 0;
    const context = {
        chatId: 'sync-chat-1',
        name2: 'Alice',
        characters: [{ name: 'Alice' }],
        chat: [{ is_user: false, name: 'Alice', mes: '开场白' }],
        chatMetadata: {},
        saveMetadata: async () => { saveMetadataCalls++; },
        saveMetadataDebounced: () => { saveMetadataCalls++; },
        saveChat: async () => {}
    };
    const graphInstance = new LongTermEpistemicGraph(new EmbeddingService({ enableRemoteVector: false }));
    let readyPromise;
    let capturedActions;
    function jquery(arg) {
        if (typeof arg === 'function') {
            readyPromise = Promise.resolve().then(arg);
            return;
        }
        return { length: 0, on() { return this; }, val() { return this; }, text() { return this; }, prop() { return false; }, attr() { return this; }, insertAdjacentHTML() {} };
    }
    const sandbox = {
        ...backfill,
        ...ghostHide,
        ...backendSync,
        mountMemoryWand: (actions) => { capturedActions = actions; return true; },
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
        extension_settings: { 'st-epistemic-graph-rag': { enabled: true, speakerMode: 'follow' } },
        eventSource: { on: () => {} },
        event_types: { CHAT_CHANGED: 'chat_changed', MESSAGE_RECEIVED: 'message_received' },
        extension_prompt_types: { IN_CHAT: 1 },
        setExtensionPrompt: () => {},
        saveSettings: async () => {},
        saveSettingsDebounced: () => {},
        getContext: () => context,
        GraphStorage: class {
            async loadGraph(key) { return dbRecords.get(key) || null; }
            async saveGraph(key, val) { dbRecords.set(key, val); return true; }
            async saveGraphWithUid(chatId, uid, graphData) {
                dbRecords.set('uid:' + uid, { chatId: 'uid:' + uid, ownerChatId: chatId, updatedAt: Date.now(), graph: graphData });
                dbRecords.set('alias:' + chatId, { chatId: 'alias:' + chatId, targetUid: uid, updatedAt: Date.now() });
                return true;
            }
            async loadGraphByMeta(chatId, { uid = null } = {}) {
                if (uid && dbRecords.has('uid:' + uid)) return { graph: dbRecords.get('uid:' + uid).graph, uid };
                return null;
            }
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

    // 5a. persistCurrentGraph syncs lightweight backup into chatMetadata and calls saveMetadata
    await graphInstance.ingestEvent({
        event: { id: 'ev_1', messageId: 0, participants: ['Alice'], summary: '第一幕' },
        facts: [{ id: 'f_1', content: 'Alice 拿到银钥匙。', entities: ['Alice', '银钥匙'], embedding: new Float32Array([0.1, 0.2]), embeddingSpace: 'sp1' }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_1', sourceType: 'ACTOR', learnedAtMsg: 0 }]
    });
    await sandbox.persistCurrentGraph('sync-chat-1');
    const env1 = context.chatMetadata[BACKEND_BACKUP_KEY];
    assert.equal(env1?.schema, 1);
    assert.equal(env1?.revision, 1);
    assert.equal(saveMetadataCalls, 1);
    assert.equal('embedding' in env1.graph.facts[0][1], false);

    // 5b. syncBackend: false does NOT bump revision or call saveMetadata
    await sandbox.persistCurrentGraph('sync-chat-1', { syncBackend: false });
    assert.equal(context.chatMetadata[BACKEND_BACKUP_KEY].revision, 1);
    assert.equal(saveMetadataCalls, 1);

    // 5c. Simulate new device (clear IndexedDB, keep chatMetadata) -> syncCurrentChatGraph restores from backend!
    dbRecords.clear();
    graphInstance.deserialize({});
    await sandbox.syncCurrentChatGraph();
    assert.equal(graphInstance.facts.size, 1);
    assert.equal(graphInstance.facts.get('f_1').content, 'Alice 拿到银钥匙。');
    assert.equal(dbRecords.has('uid:' + context.chatMetadata.epistemic_graph_uid), true, 'must backfill local IndexedDB on new device');

    // 5d. clearGraph bumps revision and writes empty graph to backend
    await capturedActions.clearGraph();
    assert.equal(context.chatMetadata[BACKEND_BACKUP_KEY].revision, 2);
    assert.equal(context.chatMetadata[BACKEND_BACKUP_KEY].graph.facts.length, 0);

    // 5e. Cross-await chat switch race in persistSerializedData must NOT pollute new chat B
    let chatBMeta = { epistemic_graph_uid: 'uid-b' };
    let activeCtx = {
        chatId: 'chat-a',
        chatMetadata: { epistemic_graph_uid: 'uid-a' },
        saveMetadata: async () => { saveMetadataCalls++; },
        saveMetadataDebounced: () => { saveMetadataCalls++; }
    };
    const origGetContext = sandbox.getContext;
    sandbox.getContext = () => activeCtx;
    const origSaveUid = sandbox.GraphStorage.prototype.saveGraphWithUid;
    let resolveSlowSave;
    // Inject slow save via replacing storage method on instance? Not needed if we intercept dbRecords via GraphStorage
    // Let's test directly by switching activeCtx during an async saveMetadata/IndexedDB step:
    const saveCallsBeforeRace = saveMetadataCalls;
    const slowStorageCtx = {
        chatId: 'chat-a',
        chatMetadata: { epistemic_graph_uid: 'uid-a' },
        saveMetadata: async () => { saveMetadataCalls++; },
        saveMetadataDebounced: () => { saveMetadataCalls++; }
    };
    // Monkeypatch GraphStorage.saveGraphWithUid via prototype? The instance was created before, so let's wrap `storage` in sandbox?
    // `storage` is const in vm; instead we can verify via a fresh vm or wrap saveGraphWithUid on prototype? No, storage is `new GraphStorage()`, so prototype method is called!
    const protoSave = sandbox.GraphStorage.prototype.saveGraphWithUid;
    sandbox.GraphStorage.prototype.saveGraphWithUid = async function (...args) {
        const res = await protoSave.apply(this, args);
        // Simulate user switching to chat-b while IndexedDB write was in flight!
        activeCtx = {
            chatId: 'chat-b',
            chatMetadata: chatBMeta,
            saveMetadata: async () => { saveMetadataCalls++; },
            saveMetadataDebounced: () => { saveMetadataCalls++; }
        };
        return res;
    };
    await sandbox.persistSerializedData('chat-a', { facts: [], events: [], npcs: [] });
    sandbox.GraphStorage.prototype.saveGraphWithUid = protoSave;
    assert.equal(chatBMeta[BACKEND_BACKUP_KEY], undefined, 'chat-b chatMetadata must NOT be polluted');
    assert.equal(saveMetadataCalls, saveCallsBeforeRace, 'saveMetadata must NOT be called after switching to chat-b');

    // 5f. New device (empty IndexedDB) opening a branch chat (main_chat set, parent ownerChatId != branch chatId)
    dbRecords.clear();
    const parentGraph = new LongTermEpistemicGraph();
    await parentGraph.ingestEvent({
        event: { id: 'ev_0', messageId: 0, participants: ['Alice'], summary: '第0楼' },
        facts: [{ id: 'f_0', content: '保留的分支前事实', entities: ['Alice'] }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_0', sourceType: 'ACTOR', learnedAtMsg: 0 }]
    });
    await parentGraph.ingestEvent({
        event: { id: 'ev_3', messageId: 3, participants: ['Alice'], summary: '父聊天第3楼' },
        facts: [{ id: 'f_3', content: '父聊天未来楼层事实', entities: ['Alice'] }],
        epistemicGrants: [{ npcId: 'Alice', factId: 'f_3', sourceType: 'ACTOR', learnedAtMsg: 3 }]
    });
    const parentEnvelope = buildBackendBackupEnvelope(parentGraph.serialize({ binaryEmbeddings: true }), {
        uid: 'parent-uid-1',
        ownerChatId: 'parent-chat',
        revision: 5,
        updatedAt: 5000
    }).envelope;
    const branchCtx = {
        chatId: 'branch-chat-1',
        name2: 'Alice',
        characters: [{ name: 'Alice' }],
        chat: [{ is_user: false, name: 'Alice', mes: '第0楼' }, { is_user: true, name: 'User', mes: '分支第1楼' }],
        chatMetadata: {
            main_chat: 'parent-chat',
            epistemic_graph_uid: 'parent-uid-1',
            [BACKEND_BACKUP_KEY]: parentEnvelope
        },
        saveMetadata: async () => { saveMetadataCalls++; },
        saveMetadataDebounced: () => { saveMetadataCalls++; },
        saveChat: async () => {}
    };
    sandbox.getContext = () => branchCtx;
    await sandbox.syncCurrentChatGraph();
    assert.notEqual(branchCtx.chatMetadata.epistemic_graph_uid, 'parent-uid-1', 'branch must mint a new isolated UID');
    assert.equal(branchCtx.chatMetadata[BACKEND_BACKUP_KEY].ownerChatId, 'branch-chat-1');
    assert.equal(graphInstance.facts.has('f_0'), true, 'in-range fact must be kept');
    assert.equal(graphInstance.facts.has('f_3'), false, 'out-of-range parent fact must be truncated');
    sandbox.getContext = origGetContext;
}

console.log('verify_backend_sync: ok');
