const DB_NAME = 'ST_EpistemicGraphRAG_DB';
const DB_VERSION = 1;
const STORE_NAME = 'chat_graphs';

// Do not abandon a pending write with Promise.race. A successful abort
// rolls back both the graph and alias. If commit has started, its actual
// complete/abort event remains authoritative.
function guardedTransaction(db, mode, reject) {
    const tx = db.transaction(STORE_NAME, mode);
    if (typeof tx.addEventListener !== 'function') return tx;
    const timer = setTimeout(() => {
        try { tx.abort(); }
        catch { return; }
        reject(Object.assign(Error('本机图谱存储超时，事务已撤回'), {code:'GRAPH_STORAGE_TIMEOUT'}));
    }, 30000);
    timer?.unref?.();
    const clear = () => clearTimeout(timer);
    tx.addEventListener('complete', clear, {once:true});
    tx.addEventListener('abort', clear, {once:true});
    return tx;
}

// A conflict pair is scoped to its original chat and UID, separate from the
// normal graph, its alias, and the first-upgrade snapshot.
function pairPrefix(chatId,uid) {
    return 'haro:pair:'+JSON.stringify(chatId)+':'+(uid ? JSON.stringify(uid)+':' : '');
}
function pairRange(prefix) {
    return IDBKeyRange.bound(prefix,prefix+'\uffff');
}
function deltaPrefix(uid) {
    return 'haro:delta:'+JSON.stringify(String(uid))+':';
}
function deltaRange(uid) {
    const p = deltaPrefix(uid);
    return IDBKeyRange.bound(p, p + '\uffff');
}

export class GraphStorage {
    constructor() {
        this.db = null;
        this.memoryFallback = new Map();
        this.observed = new Map();
        this.memoryOnly = false;
    }

    async init() {
        if (this.db) return this.db;
        if (typeof indexedDB === 'undefined') {
            this.memoryOnly = true;
            return null;
        }
        if (this.opening) return this.opening;
        this.opening = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            let expired = false;
            const stop = error => {
                expired = true;
                clearTimeout(timer);
                reject(error);
            };
            const timer = setTimeout(() => stop(Object.assign(Error('本机图谱打开超时，请检查设备存储后重试'),
                {code:'GRAPH_STORAGE_TIMEOUT'})), 15000);
            timer?.unref?.();
            req.onblocked = () => stop(Object.assign(Error('图谱升级被其他窗口占用，请关闭旧窗口后重试'),
                {code:'GRAPH_STORAGE_BLOCKED'}));
            req.onupgradeneeded = (e) => {
                if (expired) { e.target.transaction?.abort(); return; }
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'chatId' });
                }
            };
            req.onsuccess = (e) => {
                const db = e.target.result;
                if (expired) { db.close(); return; }
                clearTimeout(timer);
                const release = () => { if (this.db === db) this.db = null; };
                db.onversionchange = () => { release(); db.close(); };
                db.onclose = release;
                this.memoryOnly = false;
                this.db = db;
                resolve(db);
            };
            req.onerror = e => stop(e.target.error);
        }).finally(() => { this.opening = null; });
        return this.opening;
    }

    async saveGraph(chatId, serializedData) {
        if (!chatId) return false;
        const db = await this.init();
        if (!db) {
            // Match IndexedDB's copy-on-write semantics. The live graph may
            // still mutate an NPC's relations after this snapshot returns.
            this.memoryFallback.set(chatId, structuredClone({ chatId, updatedAt: Date.now(), ...serializedData }));
            return true;
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readwrite', reject);
            tx.objectStore(STORE_NAME).put({
                chatId,
                updatedAt: Date.now(),
                ...serializedData
            });
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务已中止'));
        });
    }

    // Compare the last *read* revision in the same transaction as the put.
    // Two tabs may both compute N+1. A comparison of the incoming revisions
    // alone cannot distinguish two distinct snapshots of that same revision.
    sourceRevision(record) {
        if (!record) return '';
        return JSON.stringify([record.ownerChatId,record.updatedAt,record.graph?._syncMeta?.revision,record.writeId]);
    }

    async loadGraph(chatId) {
        if (!chatId) return null;
        const db = await this.init();
        if (!db) {
            const record=this.memoryFallback.get(chatId) || null;
            if (chatId.startsWith('uid:')) this.observed.set(chatId,this.sourceRevision(record));
            return structuredClone(record);
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readonly', reject);
            tx.onabort = () => reject(tx.error || new Error('图谱读取中断'));
            const req = tx.objectStore(STORE_NAME).get(chatId);
            req.onsuccess = () => {
                if (chatId.startsWith('uid:')) this.observed.set(chatId,this.sourceRevision(req.result));
                resolve(req.result || null);
            };
            req.onerror = (e) => reject(e.target.error);
        });
    }

    async saveGraphWithUid(chatId, uid, graphData, {guard=false,patch,backup,valid}={}) {
        if (!chatId || !uid) return false;
        if ((patch || backup) && !guard) throw Error('写入需要修订检查');
        const now = Date.now();
        const uidRec = { chatId: 'uid:' + uid, ownerChatId: chatId, updatedAt: now, graph: graphData };
        const aliasRec = { chatId: 'alias:' + chatId, targetUid: uid, updatedAt: now };
        uidRec.writeId=now.toString(36)+Math.random().toString(36).slice(2);
        const key=uidRec.chatId;
        const expected=this.observed.get(key) || '';
        const conflict=()=>Object.assign(Error('本机另一个窗口已写入此聊天'),{code:'GRAPH_CONFLICT'});
        const pair = backup && {chatId:pairPrefix(chatId,uid)+String(backup.revision).padStart(16,'0'),
            ownerChatId:chatId,uid,backup};
        const prepare=record=>{
            if (valid && !valid()) return false;
            if (guard && this.sourceRevision(record)!==expected) throw conflict();
            if ((patch || pair) && (!record?.graph || record.ownerChatId!==chatId)) throw conflict();
            if (patch) {
                uidRec.graph=patch(record.graph);
                if (!uidRec.graph) return false;
            }
            return true;
        };
        const db = await this.init();
        if (!db) {
            if (!prepare(this.memoryFallback.get(key))) return false;
            if (pair && this.memoryFallback.has(pair.chatId)) throw conflict();
            const next=structuredClone(uidRec);
            if (pair) this.memoryFallback.set(pair.chatId,structuredClone(pair));
            this.memoryFallback.set(uidRec.chatId,next);
            this.observed.set(key,this.sourceRevision(uidRec));
            if (!patch) this.memoryFallback.set(aliasRec.chatId, aliasRec);
            return true;
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readwrite', reject);
            const store = tx.objectStore(STORE_NAME);
            let written=false;
            let cancelled=false;
            const put=record=>{
                try {
                    if (!prepare(record)) return;
                    // One transaction: no graph change if either original
                    // cannot be retained. Never overwrite an existing pair.
                    if (pair) store.add(pair);
                    const writtenGraph=store.put(uidRec);
                    if (!patch) store.put(aliasRec);
                    // A switch or cancellation while IndexedDB was preparing
                    // the record can still abort before the commit boundary.
                    if (valid) writtenGraph.onsuccess=()=>{
                        if (!valid()) {
                            cancelled=true;
                            try { tx.abort(); } catch { /* already closed */ }
                        }
                    };
                    written=true;
                } catch (err) {
                    // A quota error or external abort can already have closed it.
                    try { tx.abort(); } catch { /* already inactive */ }
                    reject(err);
                }
            };
            if (!guard) put();
            else {
                const probe=store.get(key);
                probe.onsuccess=()=>put(probe.result);
            }
            tx.oncomplete=()=>{
                if (written) this.observed.set(key,this.sourceRevision(uidRec));
                resolve(written);
            };
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => {
                if (cancelled && !tx.error) { resolve(false); return; }
                reject(tx.error || new Error('IndexedDB 事务已中止'));
            };
        });
    }

    async loadGraphByMeta(chatId, { uid = null, mainChatId = null } = {}) {
        if (!chatId) return null;

        if (uid) {
            const rec = await this.loadGraph('uid:' + uid);
            if (rec?.graph) {
                if (mainChatId && rec.ownerChatId && rec.ownerChatId !== chatId) {
                    // Renaming an existing bookmark keeps main_chat pointing at
                    // its parent. Require the old alias and reject a destination
                    // which already has its own independent local graph.
                    let renamedFrom = null;
                    if (rec.ownerChatId !== mainChatId) {
                        const oldAlias = await this.loadGraph('alias:' + rec.ownerChatId);
                        const destination = await this.loadGraph('alias:' + chatId);
                        if (oldAlias?.targetUid === uid && (!destination || destination.targetUid === uid))
                            renamedFrom = rec.ownerChatId;
                    }
                    return {
                        graph: rec.graph,
                        uid: null,
                        ...(renamedFrom && {renamedFrom}),
                        branchedFromUid: uid,
                        branchedFromChatId: rec.ownerChatId,
                        needsBranchClone: true
                    };
                }
                return {
                    graph: rec.graph,
                    uid,
                    renamedFrom: rec.ownerChatId && rec.ownerChatId !== chatId ? rec.ownerChatId : null
                };
            }
        }

        if (mainChatId) {
            let parentGraph = null;
            const parentAlias = await this.loadGraph('alias:' + mainChatId);
            if (parentAlias?.targetUid) {
                const parentUidRec = await this.loadGraph('uid:' + parentAlias.targetUid);
                parentGraph = parentUidRec?.graph || null;
            }
            if (!parentGraph) {
                const parentLegacy = await this.loadGraph(mainChatId);
                if (parentLegacy) {
                    parentGraph = parentLegacy.graph ?? parentLegacy;
                }
            }
            if (parentGraph) {
                return {
                    graph: parentGraph,
                    uid: null,
                    branchedFromUid: parentAlias?.targetUid || null,
                    branchedFromChatId: mainChatId,
                    needsBranchClone: true
                };
            }
        }

        const aliasRec = await this.loadGraph('alias:' + chatId);
        if (aliasRec?.targetUid) {
            const uidRec = await this.loadGraph('uid:' + aliasRec.targetUid);
            if (uidRec?.graph) {
                return {
                    graph: uidRec.graph,
                    uid: aliasRec.targetUid,
                    renamedFrom: uidRec.ownerChatId && uidRec.ownerChatId !== chatId ? uidRec.ownerChatId : null
                };
            }
        }

        const legacyRec = await this.loadGraph(chatId);
        if (legacyRec) {
            return {
                graph: legacyRec.graph ?? legacyRec,
                uid: null,
                legacyKey: true
            };
        }

        return null;
    }

    // One copy per migration per local chat. Never follows the live UID alias
    // to another chat, never uploaded to the host's synchronised metadata.
    async upgradeCopy(chatId, graph = null, {remove=false,read=false,version=210}={}) {
        if (!chatId) return null;
        const key=(version===300?'haro:upgrade:300:':'haro:upgrade:210:')+chatId;
        const db=await this.init();
        const record={chatId:key,ownerChatId:chatId,graph};
        if (!db) {
            if (remove) return this.memoryFallback.delete(key);
            if (graph && !this.memoryFallback.has(key)) this.memoryFallback.set(key,structuredClone(record));
            return read ? structuredClone(this.memoryFallback.get(key)?.graph) : this.memoryFallback.has(key);
        }
        return new Promise((resolve,reject)=>{
            const tx=guardedTransaction(db, remove || graph ? 'readwrite' : 'readonly', reject);
            const store=tx.objectStore(STORE_NAME);
            let result=false;
            if (remove) store.delete(key);
            else {
                const req=read?store.get(key):store.getKey(key);
                req.onsuccess=()=>{
                    if (!req.result && graph) store.add(record);
                    result=read?req.result?.graph:Boolean(req.result||graph);
                };
            }
            tx.oncomplete=()=>resolve(result);
            tx.onabort=()=>reject(tx.error||Error('升级副本写入失败'));
            tx.onerror=()=>reject(tx.error||Error('升级副本不可用'));
        });
    }

    // With no revision, read only keys. Opening a chat never loads a second
    // copy of all of its historical vectors.
    async recoveryPairs(chatId,uid,{revision,remove=false}={}) {
        if (!chatId || !uid) return [];
        const prefix=pairPrefix(chatId,uid);
        const db=await this.init();
        const key=revision==null ? null : prefix+String(revision).padStart(16,'0');
        const revisions=keys=>keys.map(k=>Number(k.slice(prefix.length))).filter(Number.isSafeInteger).reverse();
        if (!db) {
            if (key) return structuredClone(this.memoryFallback.get(key)?.backup);
            const keys=[...this.memoryFallback.keys()].filter(k=>k.startsWith(prefix)).sort();
            if (remove) for (const k of keys) this.memoryFallback.delete(k);
            return revisions(keys);
        }
        return new Promise((resolve,reject)=>{
            const tx=guardedTransaction(db,remove?'readwrite':'readonly',reject);
            const store=tx.objectStore(STORE_NAME);
            const req=remove ? store.delete(pairRange(prefix)) : key ? store.get(key) : store.getAllKeys(pairRange(prefix));
            tx.oncomplete=()=>resolve(remove ? [] : key ? req.result?.backup : revisions(req.result));
            tx.onabort=()=>reject(tx.error || Error('读取冲突副本失败'));
            tx.onerror=()=>reject(tx.error || Error('冲突副本不可用'));
        });
    }

    // Incremental delta journal stored under `haro:delta:<uid>:<seq>` inside the
    // existing chat_graphs object store (zero DB_VERSION upgrade / onblocked risk).
    async appendGraphDelta(chatId, uid, deltaRecord, { compactAfter = 12 } = {}) {
        if (!chatId || !uid || !deltaRecord || typeof deltaRecord !== 'object') {
            return { ok: false, seq: 0, pendingCount: 0, needsCompaction: false };
        }
        const prefix = deltaPrefix(uid);
        const now = Date.now();
        const db = await this.init();
        if (!db) {
            const existingKeys = [...this.memoryFallback.keys()].filter(k => k.startsWith(prefix)).sort();
            const lastSeq = existingKeys.length ? Number(existingKeys.at(-1).slice(prefix.length)) || 0 : 0;
            const seq = lastSeq + 1;
            const key = prefix + String(seq).padStart(16, '0');
            this.memoryFallback.set(key, structuredClone({
                chatId: key,
                ownerChatId: chatId,
                uid,
                seq,
                updatedAt: now,
                delta: deltaRecord,
            }));
            const pendingCount = existingKeys.length + 1;
            return { ok: true, seq, pendingCount, needsCompaction: pendingCount >= compactAfter };
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readwrite', reject);
            const store = tx.objectStore(STORE_NAME);
            let out = { ok: false, seq: 0, pendingCount: 0, needsCompaction: false };
            const keysReq = store.getAllKeys(deltaRange(uid));
            keysReq.onsuccess = () => {
                const keys = Array.isArray(keysReq.result) ? keysReq.result.slice().sort() : [];
                const lastSeq = keys.length ? Number(String(keys.at(-1)).slice(prefix.length)) || 0 : 0;
                const seq = lastSeq + 1;
                const key = prefix + String(seq).padStart(16, '0');
                store.put({
                    chatId: key,
                    ownerChatId: chatId,
                    uid,
                    seq,
                    updatedAt: now,
                    delta: deltaRecord,
                });
                const pendingCount = keys.length + 1;
                out = { ok: true, seq, pendingCount, needsCompaction: pendingCount >= compactAfter };
            };
            tx.oncomplete = () => resolve(out);
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('增量帧写入已中止'));
        });
    }

    async readGraphDeltas(uid) {
        if (!uid) return [];
        const prefix = deltaPrefix(uid);
        const db = await this.init();
        if (!db) {
            const keys = [...this.memoryFallback.keys()].filter(k => k.startsWith(prefix)).sort();
            return keys.map(k => structuredClone(this.memoryFallback.get(k))).filter(Boolean);
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readonly', reject);
            const req = tx.objectStore(STORE_NAME).getAll(deltaRange(uid));
            tx.oncomplete = () => {
                const rows = Array.isArray(req.result) ? req.result : [];
                rows.sort((a, b) => (a.seq || 0) - (b.seq || 0));
                resolve(rows);
            };
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('读取增量帧失败'));
        });
    }

    async compactGraphDeltas(chatId, uid, fullGraphData, { guard = false, valid } = {}) {
        if (!chatId || !uid || !fullGraphData) return false;
        const ok = await this.saveGraphWithUid(chatId, uid, fullGraphData, { guard, valid });
        if (!ok) return false;
        const prefix = deltaPrefix(uid);
        const db = await this.init();
        if (!db) {
            for (const key of [...this.memoryFallback.keys()]) {
                if (key.startsWith(prefix)) this.memoryFallback.delete(key);
            }
            return true;
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readwrite', reject);
            tx.objectStore(STORE_NAME).delete(deltaRange(uid));
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('增量帧压实清理失败'));
        });
    }

    async deleteGraph(chatId) {
        if (!chatId) return false;
        const db = await this.init();
        if (!db) {
            const aliasRec = this.memoryFallback.get('alias:' + chatId);
            if (aliasRec?.targetUid) {
                const uidRec = this.memoryFallback.get('uid:' + aliasRec.targetUid);
                if (uidRec?.ownerChatId === chatId) {
                    this.memoryFallback.delete('uid:' + aliasRec.targetUid);
                    const dPrefix = deltaPrefix(aliasRec.targetUid);
                    for (const key of [...this.memoryFallback.keys()]) {
                        if (key.startsWith(dPrefix)) this.memoryFallback.delete(key);
                    }
                }
            }
            this.memoryFallback.delete('haro:upgrade:210:'+chatId);
            this.memoryFallback.delete('haro:upgrade:300:'+chatId);
            for (const key of this.memoryFallback.keys()) if (key.startsWith(pairPrefix(chatId))) this.memoryFallback.delete(key);
            const delAlias = this.memoryFallback.delete('alias:' + chatId);
            const delBare = this.memoryFallback.delete(chatId);
            return delAlias || delBare;
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readwrite', reject);
            const store = tx.objectStore(STORE_NAME);
            const aliasKey = 'alias:' + chatId;
            const aliasReq = store.get(aliasKey);
            aliasReq.onsuccess = () => {
                const aliasRec = aliasReq.result;
                if (aliasRec?.targetUid) {
                    const uidKey = 'uid:' + aliasRec.targetUid;
                    const uidReq = store.get(uidKey);
                    uidReq.onsuccess = () => {
                        if (uidReq.result?.ownerChatId === chatId) {
                            store.delete(uidKey);
                            store.delete(deltaRange(aliasRec.targetUid));
                        }
                    };
                }
                store.delete(pairRange(pairPrefix(chatId)));
                store.delete('haro:upgrade:210:'+chatId);
                store.delete('haro:upgrade:300:'+chatId);
                store.delete(aliasKey);
                store.delete(chatId);
            };
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务已中止'));
        });
    }

    async listSavedChatsSummary() {
        const summarizeRecords = (records) => {
            const chats = [];
            let aliasCount = 0;
            let deltaCount = 0;
            let pairCount = 0;
            let upgradeCopyCount = 0;
            for (const rec of records) {
                const key = String(rec?.chatId || '');
                if (!key) continue;
                if (key.startsWith('alias:')) { aliasCount++; continue; }
                if (key.startsWith('haro:delta:')) { deltaCount++; continue; }
                if (key.startsWith('haro:pair:')) { pairCount++; continue; }
                if (key.startsWith('haro:upgrade:')) { upgradeCopyCount++; continue; }
                const g = rec.graph && typeof rec.graph === 'object' ? rec.graph : rec;
                const isUidRec = key.startsWith('uid:');
                const countOf = v => Array.isArray(v) ? v.length : (Number.isFinite(Number(v?.length)) ? Number(v.length) : 0);
                chats.push({
                    storageKey: key,
                    chatId: isUidRec ? (rec.ownerChatId || key.slice(4)) : key,
                    uid: isUidRec ? key.slice(4) : String(g?._syncMeta?.uid || ''),
                    updatedAt: Number(rec.updatedAt || g?._syncMeta?.updatedAt) || 0,
                    revision: Number(g?._syncMeta?.revision) || 0,
                    npcCount: countOf(g?.npcs),
                    factCount: countOf(g?.facts),
                    eventCount: countOf(g?.events),
                    backdropCount: countOf(g?.coexistBackdrops),
                    commitmentCount: countOf(g?.commitments)
                });
            }
            chats.sort((a, b) => b.updatedAt - a.updatedAt || a.chatId.localeCompare(b.chatId, 'zh'));
            return {
                mode: this.memoryOnly ? 'session' : 'indexeddb',
                chatCount: chats.length,
                aliasCount,
                deltaCount,
                pairCount,
                upgradeCopyCount,
                chats: chats.slice(0, 80)
            };
        };
        const db = await this.init();
        if (!db) {
            return summarizeRecords([...this.memoryFallback.values()]);
        }
        return new Promise((resolve, reject) => {
            const tx = guardedTransaction(db, 'readonly', reject);
            const store = tx.objectStore(STORE_NAME);
            const records = [];
            const req = typeof store.openCursor === 'function' ? store.openCursor() : store.getAll();
            if (typeof store.openCursor === 'function') {
                req.onsuccess = (e) => {
                    const cursor = e.target.result;
                    if (!cursor) return;
                    const rec = cursor.value;
                    if (rec && typeof rec === 'object') {
                        const key = String(rec.chatId || cursor.key || '');
                        if (key.startsWith('alias:') || key.startsWith('haro:delta:') || key.startsWith('haro:pair:') || key.startsWith('haro:upgrade:')) {
                            records.push({ chatId: key });
                        } else {
                            const g = rec.graph && typeof rec.graph === 'object' ? rec.graph : rec;
                            records.push({
                                chatId: key,
                                ownerChatId: rec.ownerChatId,
                                updatedAt: rec.updatedAt,
                                graph: {
                                    _syncMeta: g?._syncMeta,
                                    npcs: { length: Array.isArray(g?.npcs) ? g.npcs.length : 0 },
                                    facts: { length: Array.isArray(g?.facts) ? g.facts.length : 0 },
                                    events: { length: Array.isArray(g?.events) ? g.events.length : 0 },
                                    coexistBackdrops: { length: Array.isArray(g?.coexistBackdrops) ? g.coexistBackdrops.length : 0 },
                                    commitments: { length: Array.isArray(g?.commitments) ? g.commitments.length : 0 }
                                }
                            });
                        }
                    }
                    cursor.continue();
                };
            } else {
                req.onsuccess = () => {
                    if (Array.isArray(req.result)) records.push(...req.result);
                };
            }
            tx.oncomplete = () => resolve(summarizeRecords(records));
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('读取本机存档清单已中止'));
        });
    }
}
