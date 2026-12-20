const DB_NAME = 'ST_EpistemicGraphRAG_DB';
const DB_VERSION = 1;
const STORE_NAME = 'chat_graphs';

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
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'chatId' });
                }
            };
            req.onsuccess = (e) => {
                this.db = e.target.result;
                resolve(this.db);
            };
            req.onerror = (e) => reject(e.target.error);
        });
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
            const tx = db.transaction(STORE_NAME, 'readwrite');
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
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(chatId);
            req.onsuccess = () => {
                if (chatId.startsWith('uid:')) this.observed.set(chatId,this.sourceRevision(req.result));
                resolve(req.result || null);
            };
            req.onerror = (e) => reject(e.target.error);
        });
    }

    async saveGraphWithUid(chatId, uid, graphData, {guard=false}={}) {
        if (!chatId || !uid) return false;
        const now = Date.now();
        const uidRec = { chatId: 'uid:' + uid, ownerChatId: chatId, updatedAt: now, graph: graphData };
        const aliasRec = { chatId: 'alias:' + chatId, targetUid: uid, updatedAt: now };
        uidRec.writeId=now.toString(36)+Math.random().toString(36).slice(2);
        const key=uidRec.chatId;
        const expected=this.observed.get(key) || '';
        const conflict=()=>Object.assign(Error('本机另一个窗口已写入此聊天'),{code:'GRAPH_CONFLICT'});
        const db = await this.init();
        if (!db) {
            if (guard && this.sourceRevision(this.memoryFallback.get(key))!==expected) throw conflict();
            this.memoryFallback.set(uidRec.chatId, structuredClone(uidRec));
            this.observed.set(key,this.sourceRevision(uidRec));
            this.memoryFallback.set(aliasRec.chatId, aliasRec);
            return true;
        }
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const put=()=>{store.put(uidRec);store.put(aliasRec);};
            if (!guard) put();
            else {
                const probe=store.get(key);
                probe.onsuccess=()=>{
                    if (this.sourceRevision(probe.result)!==expected) {
                        reject(conflict());
                        tx.abort();
                    } else put();
                };
            }
            tx.oncomplete = () => {
                this.observed.set(key,this.sourceRevision(uidRec));
                resolve(true);
            };
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务已中止'));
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

    // Single pre-upgrade copy per local chat. Never follows the live UID alias
    // to another chat, never uploaded to the host's synchronised metadata.
    async upgradeCopy(chatId, graph = null, {remove=false,read=false}={}) {
        if (!chatId) return null;
        const key='haro:upgrade:210:'+chatId;
        const db=await this.init();
        const record={chatId:key,ownerChatId:chatId,graph};
        if (!db) {
            if (remove) return this.memoryFallback.delete(key);
            if (graph && !this.memoryFallback.has(key)) this.memoryFallback.set(key,structuredClone(record));
            return read ? structuredClone(this.memoryFallback.get(key)?.graph) : this.memoryFallback.has(key);
        }
        return new Promise((resolve,reject)=>{
            const tx=db.transaction(STORE_NAME,remove||graph?'readwrite':'readonly');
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

    async deleteGraph(chatId) {
        if (!chatId) return false;
        const db = await this.init();
        if (!db) {
            const aliasRec = this.memoryFallback.get('alias:' + chatId);
            if (aliasRec?.targetUid) {
                const uidRec = this.memoryFallback.get('uid:' + aliasRec.targetUid);
                if (uidRec?.ownerChatId === chatId) {
                    this.memoryFallback.delete('uid:' + aliasRec.targetUid);
                }
            }
            this.memoryFallback.delete('haro:upgrade:210:'+chatId);
            const delAlias = this.memoryFallback.delete('alias:' + chatId);
            const delBare = this.memoryFallback.delete(chatId);
            return delAlias || delBare;
        }
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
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
                        }
                    };
                }
                store.delete('haro:upgrade:210:'+chatId);
                store.delete(aliasKey);
                store.delete(chatId);
            };
            tx.oncomplete = () => resolve(true);
            tx.onerror = (e) => reject(e.target.error);
            tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务已中止'));
        });
    }
}
