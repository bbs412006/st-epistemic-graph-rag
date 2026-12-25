// Haro runtime · Isolate backfill work from the shared writer until publication.
import { getContext } from '../../../extensions.js';
import { embedder, graph } from './runtime_session.js';
import { storeState, floorState } from './runtime_state.js';
import { currentStoryFilter } from './runtime_config.js';
import { personaStamp } from './turn_source.js';
import { enqueueGraphWrite, commitStagedGraph } from './graph_commit.js';
import { LongTermEpistemicGraph } from './long_term_graph_rag.js';
import { floorStamp, hasManualHideMark, rowData, summaryBook } from './floor_source.js';
import { detectTransAmPresence, TRANSAM_BIG_SUMMARY_KEY } from './transam_bridge.js';
import { boundedTurnWait } from './turn_lifecycle.js';
import { recordMemoryOp, silentFailureReason, traceFlow } from './diagnostics.js';

// Hold only immutable strings and primitive metadata during this batch. Repeated
// validation need not rehash every long reply. Persist only standard floor stamps.
function captureBackfillRow(row) {
    const {role,text,mark}=rowData(row);
    return {role,text,name:row.name,swipe:row.swipe_id ?? 0,hidden:!!row.is_hidden,system:!!row.is_system,
        manual:hasManualHideMark(row),batch:mark?.batch,floor:mark?.floor,avatar:row.force_avatar,persona:row.personaId};
}

function sameBackfillRow(row,prior) {
    if (!row || (row.swipe_id ?? 0)!==prior.swipe || row.name!==prior.name ||
        !!row.is_hidden!==prior.hidden || !!row.is_system!==prior.system ||
        row.force_avatar!==prior.avatar || row.personaId!==prior.persona ||
        hasManualHideMark(row)!==prior.manual) return false;
    const {role,text,mark}=rowData(row);
    return role===prior.role && text===prior.text && mark?.batch===prior.batch && mark?.floor===prior.floor;
}

// A host may mutate the returned book object while a write waits for IndexedDB.
// Check its archive entries synchronously. Never fetch a world book in the writer.
function archiveReadVersion(book) {
    return Object.values(book.entries || {}).flatMap(entry=>{
        const meta=entry?.extra?.[TRANSAM_BIG_SUMMARY_KEY];
        if (!meta?.batch && !meta?.stageId) return [];
        return [entry.content,entry.disable,JSON.stringify(meta)];
    });
}

// Each batch owns a read snapshot. Unlike a graph version the persisted revision
// advances *inside* commitStagedGraph. Check it on admission, never on our own save.
export function captureBackfillBatch(ctx, active, {profiles=false}={}) {
    const { chat: rows, chatId } = ctx;
    const { sessionEpoch, activeGraphRevision, published } = storeState;
    const version = graph.graphVersion;
    const persona = personaStamp(ctx);
    const book = summaryBook(ctx);
    const filter = JSON.stringify(currentStoryFilter());
    const keys = rows.map(captureBackfillRow);
    // A card or a returned lore entry may be edited in place while the
    // analysis model is working. Keep references to the original strings
    // for this batch only. No extra requests in the storage transaction.
    const loreChecks=[];
    function watchLore(book) {
        if (!book) return;
        const entries=()=>Object.values((Array.isArray(book)?book:book.entries) || {});
        const original=entries().map(row=>[row?.content,loreHeader(row)]);
        loreChecks.push(()=>{
            const now=entries();
            return now.length===original.length && now.every((row,i)=>
                row?.content===original[i][0] && loreHeader(row)===original[i][1]);
        });
    }
    function loreHeader(row) {
        return JSON.stringify([row?.disable,row?.enabled,row?.name,row?.comment,row?.key,row?.keys,
            row?.keysecondary,row?.secondary_keys,!!row?.extra?.ta_big_summary_v1]);
    }
    function cardSource(c) {
        const card=c?.characters?.[c.characterId], data=card?.data;
        return [c?.characterId,c?.name2,card?.avatar,card?.name,data?.name,
            data?.description || card?.description,data?.personality || card?.personality,
            data?.extensions?.world,card?.extensions?.world,data?.character_book,data?.character_book?.name,
            c?.chatMetadata?.world_info,
            JSON.stringify(c?.world_info?.charLore || c?.extensionSettings?.world_info?.charLore),
            JSON.stringify(c?.world_info?.selected_world_info || c?.extensionSettings?.world_info?.selected_world_info || (Array.isArray(globalThis.selected_world_info) ? globalThis.selected_world_info : []))];
    }
    if (profiles) {
        const source=cardSource(ctx);
        loreChecks.push(()=>cardSource(getContext()).every((v,i)=>v===source[i]));
        watchLore(ctx.characters?.[ctx.characterId]?.data?.character_book);
    }
    let sameBook = () => true;
    function watchBook(loaded) {
        if (!loaded) return;
        const snapshot = archiveReadVersion(loaded);
        sameBook = () => {
            const now = archiveReadVersion(loaded);
            return now.length === snapshot.length && now.every((v,i) => v === snapshot[i]);
        };
    }
    function current() {
        const live = getContext();
        return active() && storeState.sessionEpoch === sessionEpoch && graph.graphVersion === version &&
            live?.chatId === chatId && live.chat === rows && !floorState.floorWrite &&
            summaryBook(live) === book && personaStamp(live) === persona &&
            JSON.stringify(currentStoryFilter()) === filter && !detectTransAmPresence(live, globalThis).busy &&
            rows.length === keys.length && keys.every((key,i) => sameBackfillRow(rows[i],key)) && sameBook() && loreChecks.every(test=>test());
    }
    function check() {
        if (personaStamp(getContext()) !== persona) throw Error('主角身份已变化，请重新回填');
        if (!current() || storeState.activeGraphRevision !== activeGraphRevision || storeState.published !== published)
            throw Error('回填来源或图谱版本已变化，未覆盖已有记录，请重新核对');
    }
    return { chatId, version, current, check, watchBook, watchLore };
}

// Do not hold a write permit while reading the summary book or calling a provider.
// Wait for earlier writes before cloning to avoid observing a half-applied edit.
export async function detachedBackfillGraph(batch) {
    if (storeState.graphWrites.size) await storeState.writeQueue;
    batch.check();
    if (storeState.activeWriteContext) throw Error('图谱写入尚未完成，请重新核对');
    const copy = new LongTermEpistemicGraph(embedder);
    if (copy === graph) throw Error('无法建立独立副本，已停止本批回填');
    const snapshot = typeof structuredClone === 'function'
        ? structuredClone(graph.serialize({binaryEmbeddings:true}))
        : JSON.parse(JSON.stringify(graph.serialize()));
    copy.deserialize(snapshot);
    return copy;
}

export async function saveBackfill(batch, staged) {
    batch.check();
    const data = staged.serialize({binaryEmbeddings:true});
    data._floorStamps = getContext().chat.map(floorStamp);
    const saved = await enqueueGraphWrite(batch.chatId, async () => {
        batch.check();
        const ok = await commitStagedGraph(batch.chatId, data, {
            version:batch.version, valid:batch.current, targetGraph:staged
        });
        if (!ok) return false;
        graph.deserialize(data);
        return true;
    });
    if (!saved) throw Error('回填保存未确认或来源已变化，保留原图，请重新核对');
}

// Only embed accepted, still-live facts and accounts from this batch. Missing
// vectors do not invalidate lexical evidence. Late results can only touch the copy.
export async function prepareBackfillVectors(staged, ids, {chatId, signal, active, canEmbed}) {
    if (!ids.size || !active() || !canEmbed() || !embedder.enabled) return;
    const space = embedder.spaceId;
    const targets = staged.pendingEmbeddingTargets(space, embedder.dimension).filter(t => ids.has(t.id));
    for (let offset=0; offset<targets.length && active() && canEmbed(); offset+=12) {
        const rows = targets.slice(offset,offset+12);
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const cancel = () => controller?.abort();
        signal?.addEventListener('abort',cancel,{once:true});
        try {
            const vectors = await boundedTurnWait(embedder.embedTexts(rows.map(t=>t.text), {
                signal:controller?.signal ?? signal, maintenance:true, strict:true
            }), 20000, signal, cancel);
            if (!active() || !canEmbed() || !vectors?.length) return;
            staged.commitEmbeddingUpdates(staged.embeddingUpdates(rows,vectors,space,embedder.dimension));
        } catch (error) {
            if (signal?.aborted) throw error;
            const http = Number.isSafeInteger(error?.status) ? error.status : undefined;
            traceFlow('vectorMaintenance',-1,{ ...(http ? { http } : {}) },true,chatId);
            recordMemoryOp(chatId, {
                opType: 'api_failed',
                title: '回填向量补齐',
                summary: silentFailureReason(error, 'request', http)
            });
            return;
        } finally {
            signal?.removeEventListener('abort',cancel);
        }
    }
}
