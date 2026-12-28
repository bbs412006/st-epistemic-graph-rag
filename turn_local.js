import { groundedTurn } from './turn_proofs.js';
import { npcGrantVerifier } from './npc_evidence.js';
import { knowledgeStatus } from './knowledge_view.js';
import { listNpcThreads, normalizeNarrative } from './narrative_threads.js';
import { containsLabel } from './recall_paths.js';
import { effectiveProfileProjection } from './character_sheet.js';
import { isDisguise } from './character_identity.js';

const list = value => Array.isArray(value) ? value : [];
const text = value => typeof value === 'string' ? value.trim() : '';
const key = value => Number.isFinite(value) ? String(value) : text(value);
const direct = type => type === 'ACTOR' || type === 'WITNESS';

// Never move a valid reference. Only a unique literal passage in this scene
// may repair an unresolved ID. Normal evidence and permission checks still run
// when the result is ingested, including the stronger tests for persona grants.
export function repairTurnReferences(payload, prose, graph, priorIds = null) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !text(prose)) return payload;
    const facts = list(payload.facts);
    const locals = new Map();
    for (const fact of facts) {
        const id = key(fact?.id);
        if (id) locals.set(id, locals.has(id) ? null : fact);
    }
    const known = id => locals.has(id) || priorIds?.has(id) || graph?.facts?.has(id) ||
        (/^f\d+$/.test(id) && graph?.resolveFactRef?.(id));
    const person = (raw, quote) => {
        const name = text(raw);
        if (!name || graph?.npcs?.has(name) || graph?.findExcludedNpc?.(name)) return raw;
        const id = graph?.resolveNpcId?.(name);
        if (!id || name === id || !graph.npcs?.has(id) || graph.isContextualAlias?.(name) ||
            graph.findExcludedNpc?.(id)) return raw;
        const isProtag = Boolean(graph.isProtagonistId?.(id));
        const matchesQuote = [name, id, graph.npcs.get(id).name].some(n => containsLabel(quote, text(n))) ||
            (isProtag && /你(?!们)|\byou\b/iu.test(quote));
        return matchesQuote ? id : raw;
    };
    const uniqueQuote = row => {
        const q = text(row?.quote);
        if (q.length < 4 || q.length > 1200 || /[<>\r\n?？]/.test(q) || /[。.!！；;]/.test(q.slice(0,-1))) return '';
        const at = prose.indexOf(q);
        if (at < 0 || prose.indexOf(q, at + 1) >= 0) return '';
        const before = prose.slice(Math.max(0,at-48),at).split(/[。.!！?？；;\n]/).at(-1);
        if (/如果|倘若|假如|假设|并非|梦见|想象|假装|差点/.test(before + q)) return '';
        return q;
    };
    const target = quote => {
        let hit = null;
        for (const f of facts) {
            const content = text(f?.content).replace(/[。.!！]$/u, '');
            if (content.length < 4 || !quote.includes(content)) continue;
            if (hit || !locals.get(key(f.id))) return null;
            hit = f;
        }
        return hit;
    };
    let result = payload;
    function update(field, fn) {
        if (!Array.isArray(payload[field])) return;
        const rows = payload[field].map(fn);
        if (rows.some((row, i) => row !== payload[field][i])) result = { ...result, [field]: rows };
    }
    for (const field of ['present','participants','trackedNpcs']) update(field, name => person(name, prose));
    const verify = npcGrantVerifier(prose, graph);
    function supported(item, fact, quote) {
        const npc = text(item.npcId);
        if (!npc || graph?.findExcludedNpc?.(npc) || graph?.isContextualAlias?.(npc) ||
            verify(item, fact)) return false;
        if (!direct(item.sourceType)) return ['HEARSAY','RUMOR_FALSE','INFERRED'].includes(item.sourceType);
        const names = [npc,graph?.npcs?.get(npc)?.name,...(graph?.getUniqueAliasesForNpc?.(npc) || [])];
        if (graph?.isProtagonistId?.(npc) && !names.includes('你')) names.push('你');
        // Finding a name elsewhere in the sentence does not prove receipt.
        return names.some(name => {
            if (!name || !quote.startsWith(name) || (name === '你' && quote.startsWith('你们'))) return false;
            const action = quote.slice(name.length).trimStart();
            if (item.sourceType === 'ACTOR') {
                return !/^[，,、；;：:]/u.test(action) &&
                    (fact.content.includes(name) || (name === '你' && fact.content.includes(graph?.npcs?.get(npc)?.name || npc)) ||
                        action.startsWith(text(fact.content).replace(/[。.!！]$/u,'')));
            }
            return /^(?:亲眼|亲耳|清楚地|当场|也|终于|恰好)*(?:看见|看到|看清|目睹|听到|听见|听清|察觉|发现|认出|读到|saw\b|heard\b)/iu.test(action);
        });
    }
    for (const field of ['grants','commitments']) {
        update(field, row => {
            const quote = uniqueQuote(row);
            if (!quote) return row;
            let item = row;
            if (field === 'grants') {
                const npcId = person(row.npcId, quote);
                const sourceNpc = person(row.sourceNpc, quote);
                if (npcId !== row.npcId) item = { ...item, npcId };
                if (sourceNpc !== row.sourceNpc) item = { ...item, sourceNpc };
            }
            if (field === 'commitments') {
                for (const k of ['knowers','withNpcs']) {
                    const people = list(row[k]).map(name => person(name, quote));
                    if (people.some((name,i) => name !== row[k][i])) item = { ...item, [k]: people };
                }
            }
            const ref = key(row.factId);
            const bare = ref.replace(/^(?:#|id=)/,'');
            if (known(ref) || (ref !== bare && !locals.has(bare) && known(bare)) ||
                /^(?:turn_|fact_turn_|eg-backfill:)/.test(bare)) return item;
            const fact = target(quote);
            if (!fact || fact.authorRevoked?.length || fact.authorOriginalContent) return item;
            if (field === 'grants' && !supported(item, fact, quote)) return item;
            return { ...item, factId: fact.id };
        });
        if (field === 'commitments') continue;

        // A premise can only lose a formatting wrapper. Never guess it from
        // similarity to the inference or from someone else's observations.
        const repaired = list(result[field]);
        update(field, (_, i) => {
            const item = repaired[i];
            if (item?.sourceType !== 'INFERRED' || !Array.isArray(item.basisFactIds) || !uniqueQuote(item)) return item;
            const ids = item.basisFactIds.map(raw => {
                const ref = key(raw);
                const id = ref.replace(/^(?:#|id=)/, '');
                const fact = locals.get(id);
                if (ref === id || !fact || known(ref) || priorIds?.has(id) || id === key(item.factId)) return raw;
                const proven = repaired.some(g => key(g?.factId) === id && direct(g.sourceType) &&
                    g.npcId === item.npcId && uniqueQuote(g) && prose.indexOf(text(g.quote)) < prose.indexOf(text(item.quote)) &&
                    (supported(g, fact, text(g.quote))));
                return proven ? fact.id : raw;
            });
            return ids.some((id,j) => id !== item.basisFactIds[j]) ? { ...item, basisFactIds: ids } : item;
        });
    }
    return bindThreadHints(groundedTurn(result,prose,graph),prose,graph);
}

// Some providers return detached narrative rows. Only bind an unambiguous,
// evidenced local fact. A short ID must point at an earlier known clue.
function bindThreadHints(payload,prose,graph) {
    const hints=list(payload.narrative);
    if (!hints.length) return payload;
    const facts=list(payload.facts), bindings=new Map();
    const verify=npcGrantVerifier(prose,graph,list(payload.present));
    for (const hint of hints.slice(0,32)) {
        const n=normalizeNarrative(hint);
        if (!n || text(hint.key).length>120 || n.key.length<2 || /[<>{}\n]|^(?:turn_|commit_|fact_)/iu.test(n.key)) continue;
        const local=key(hint.factId);
        if (local && facts.filter(f=>key(f?.id)===local).length!==1) continue;
        const short=/^f\d+$/u.test(n.key);
        const previous=short && graph?.resolveFactRef?.(n.key);
        if (short && (!previous?.narrative || previous.narrative.status==='resolved' ||
            n.status==='open' || previous.sourceDeleted)) continue;
        if (!short && (!prose.includes(n.key) || n.status!=='open')) continue;
        const matches=facts.filter(f=>{
            if (!f?.id || !text(f.content) || (local && key(f.id)!==local)) return false;
            return short ? [n.key,previous.id].includes(f.supersedesFactId) || !!local :
                f.content.includes(n.key) && prose.includes(f.content);
        });
        if (matches.length!==1 || matches[0].narrative) continue;
        const fact=matches[0];
        const topic=short ? previous.narrative.key : n.key;
        if (!topic || !fact.content.includes(topic)) continue;
        const supported=list(payload.grants).some(g=>g && key(g.factId)===key(fact.id) &&
            direct(g.sourceType) && text(g.quote).includes(topic) && prose.includes(g.quote) &&
            (n.status!=='resolved' || !/未解|未能|尚未|仍未|没有|没能|猜测|疑似|或许|可能|如果|[？?]/u.test(g.quote)) &&
            list(payload.present || payload.participants).includes(g.npcId) &&
            !verify(g,fact) && (!short || graph.knowledgeAt(g.npcId,previous.id)));
        if (!supported) continue;
        bindings.set(fact,bindings.has(fact)?null:n);
    }
    const placed=facts.filter(f=>bindings.get(f)).length;
    return {...payload, facts:facts.map(f=>bindings.get(f)?{...f,narrative:bindings.get(f)}:f),
        unboundThreads:hints.length-placed};
}

const generic = new Set(['之前','这里','那里','现在','什么','这个','那个','怎么','事情','东西','对方','刚才',
    '今天','明天','昨天','我们','你们','他们','大家','时候','还是','没有','知道','看到','答应','约定',
    '履行','交给','还给','归还','线索','已经','原来','发现','准备','计划','一起','自己']);
const safe = value => text(value).replace(/[<>{}\u0000-\u001f\u007f\u2028\u2029]/gu, ' ').trim();

// Search indexes, the last few floors and the already retrieved fact IDs.
// Do not re-run semantic retrieval, and never use author-only knowledge as a
// shortcut for the model that is also writing the story.
export function turnContinuityHint(graph, {
    floor, prose, activeNpc, isSceneMode = false, contextNpcs = [], factIds = [], autoCommitments = true, outRows, promiseFacts
} = {}) {
    if (!graph?.npcs?.size || !text(prose) || !Number.isSafeInteger(floor) || floor < 1) return '';
    const atFloor = floor - 1;
    const audience = isSceneMode ? Array.from(contextNpcs || []) : [activeNpc];
    const owners = [...new Set(audience.map(name => graph.resolveNpcId?.(name) ?? name))];
    if (!owners.length || owners.some(id => !graph.npcs.has(id) || graph.findExcludedNpc?.(id))) return '';
    const focus = prose.toLowerCase();
    const names = new Set();
    const rows = [];
    const add = (score, at, data, factId, stamp) => {
        const line = JSON.stringify(data.map(safe));
        if (line.length <= 140) rows.push({ score, at, line, category:data[0], data, factId, stamp });
    };
    for (const id of owners) {
        const npc = graph.npcs.get(id);
        const aliases = graph.getUniqueAliasesForNpc?.(id) || [];
        for (const name of [id, npc.name, ...aliases]) names.add(text(name).toLowerCase());
        if (isSceneMode) continue;
        const used = aliases.filter(a => containsLabel(focus, a.toLowerCase()));
        const name = npc.name || id;
        const role = graph.getNpcProfileAtFloor?.(id, atFloor)?.role;
        if (used.length || (role && containsLabel(focus, name.toLowerCase()))) {
            add(4, atFloor, ['人物',name,role,...used.slice(0,2)]);
        }
    }
    const hit = raw => {
        const term = text(raw).toLowerCase();
        return term.length >= 2 && !generic.has(term) && !names.has(term) && !/^\d+$/.test(term) &&
            containsLabel(focus, term);
    };
    const related = value => {
        for (const [word] of text(value).toLowerCase().matchAll(/[\p{L}\p{N}]{2,}/gu)) {
            if (hit(word)) return true;
            if (/\p{Script=Han}/u.test(word)) {
                for (let i = 0; i + 1 < word.length; i++) if (hit(word.slice(i, i + 2))) return true;
            }
        }
        return false;
    };
    if (autoCommitments && graph.commitments?.size && graph.listCommitments) {
        const openFor = id => graph.listCommitments({ npcId:id, atFloor })
            .filter(c => ['open','progress','partial'].includes(c.status));
        const shared = owners.slice(1).map(id => new Map(openFor(id).map(c => [c.id,c])));
        for (const c of openFor(owners[0])) {
            if (!shared.every(map => {
                const other = map.get(c.id);
                return other && ['status','content','triggerTime','triggerLocation','condition','updatedAtMsg']
                    .every(k => other[k] === c[k]);
            })) continue;
            const basis = shared.every(map => map.get(c.id).factId === c.factId) ? c.factId : null;
            const fact = promiseFacts && basis && graph.facts?.get(basis);
            if (fact && fact.messageId === c.updatedAtMsg && fact.content === c.content) promiseFacts.add(basis);
            if (![...list(c.triggerItems),c.triggerLocation].some(hit) && !related(c.content)) continue;
            add(6, c.updatedAtMsg, ['未结约定',c.id,c.content,c.triggerTime,c.triggerLocation], basis);
        }
    }

    const candidates = new Set(Array.from(factIds || []).slice(0, 48));
    const include = ids => {
        if (ids && ids.size <= 128) for (const id of ids) candidates.add(id);
    };
    for (let n = atFloor; n >= Math.max(0, floor - 12); n--) include(graph.factsByFloor?.get(n));
    for (const [label, ids] of graph.entities || []) if (hit(label)) include(ids);
    for (const [label, ids] of graph.factsByStateKey || []) if (hit(label.split('::')[0])) include(ids);
    let openThreads;
    for (const id of candidates) {
        const fact = graph.facts?.get(id);
        const origin = graph.events?.get(fact?.eventId);
        if (!fact || !origin || !/^f\d+$/.test(fact.shortId) || fact.messageId > atFloor ||
            fact.sourceDeleted || origin.sourceDeleted || graph.isFactSourceDeleted?.(fact) ||
            fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget) continue;
        if (!owners.every(owner => {
            const edge = graph.knowledgeAt?.(owner, id, atFloor);
            if (!edge || !direct(edge.sourceType) || edge.distortedContent || edge.conflictRumor ||
                edge.forgotten || edge.confidence <= 0 || fact.authorRevoked?.includes(owner)) return false;
            return !fact.supersededBy || (graph._evidenceAt && knowledgeStatus(graph,owner,fact,edge,atFloor) === 'active');
        })) continue;

        // Never expose private thread keys, hidden state values or other
        // metadata which may not occur in the holder's version of the text.
        const content = text(fact.content);
        const labels = [fact.state?.entity, ...list(fact.entities), ...list(fact.keywords)];
        const exact = labels.some(t => hit(t) && containsLabel(content.toLowerCase(), text(t).toLowerCase()));
        if (!exact && !related(content)) continue;
        if (fact.narrative) {
            if (!graph.knowledgeEdges || !graph.knowledgeAt) continue;
            openThreads ??= owners.map(owner => new Set(listNpcThreads(graph,owner,atFloor)
                .filter(row => row.status !== 'resolved').map(row => row.factId)));
            if (!openThreads.every(set => set.has(id))) continue;
            add(5, fact.messageId, ['未结线索',fact.shortId,content], id);
        } else {
            add((fact.state ? 4 : 1) + Number(exact), fact.messageId,
                [fact.state ? '已知状态' : '旧事实',fact.shortId,content], id,
                !fact.state && !origin.npcRepair && !origin.backfill && !fact.authorOriginalContent ? origin.floorStamp : null);
        }
    }
    if (!rows.length) return '';
    let hint = '建图前情，仅供对照，勿重记或据此授权。只按本轮原句更新，变化明确才填 supersedesFactId。约定和线索沿用原编号。';
    const used = new Set(), perCategory = new Map(), promises = new Map();
    for (const row of rows.sort((a,b) => b.score - a.score || b.at - a.at)) {
        const {category, data, factId, at, stamp} = row;
        let {line} = row;
        const prior = factId && promises.get(factId);
        // Keep both usable IDs in the build hint. Only alias the same
        // verified event on the same floor, never a later verbatim renewal.
        if (category !== '未结约定' && prior && prior.at === at && prior.data[2] === data[2]) {
            const alias = JSON.stringify([category, data[1], '同约定' + safe(prior.data[1])]);
            if (alias.length <= 140 && hint.length + alias.length < 480) line = alias;
        }
        const count = perCategory.get(category) || 0;
        if (count >= 2 || used.has(line) || hint.length + line.length >= 480) continue;
        hint += '\n' + line;
        if (category === '未结约定' && factId) promises.set(factId,row);
        if (category !== '人物' && safe(data[2]) === data[2]) outRows?.push({
            kind:category === '未结约定' ? 'promise' : category === '未结线索' ? 'thread' : 'fact',
            line, owners, id:data[1], body:data[2], factId, floor:at, stamp
        });
        perCategory.set(category,count+1);
        used.add(line);
        if (used.size === 6) break;
    }
    return hint;
}

// Compact dynamic-state anchor (~20-45 chars/person, max 4 characters) so the
// extractor recognizes incremental updates (outfit swap, healed injury,
// resignation, consumed item, relocation) without extra API calls or leaking
// privateTraits. Inventory items are included ONLY in post-turn extractors.
export function buildDynamicStateAnchors(graph, {
    floor, prose = '', candidateIds = [], includeItems = false, maxCharacters = 4
} = {}) {
    if (!graph?.npcs?.size || !Number.isSafeInteger(floor) || floor < 1) return '';
    const atFloor = floor - 1;
    const focus = text(prose).toLowerCase();
    const seen = new Set();
    const ordered = [];
    const consider = raw => {
        const id = graph.resolveNpcId?.(raw) || raw;
        if (!id || seen.has(id) || !graph.npcs.has(id) || graph.findExcludedNpc?.(id) ||
            graph.isNpcArchived?.(id) || isDisguise(id)) return;
        seen.add(id);
        ordered.push(id);
    };
    for (const raw of list(candidateIds)) consider(raw);
    if (focus) {
        for (const [id, npc] of graph.npcs) {
            if (ordered.length >= maxCharacters * 2) break;
            if (seen.has(id) || graph.findExcludedNpc?.(id) || graph.isNpcArchived?.(id) || isDisguise(id)) continue;
            const labels = [npc.name || id, ...(graph.getUniqueAliasesForNpc?.(id) || [])].filter(Boolean);
            if (labels.some(l => l.length >= 2 && containsLabel(focus, l.toLowerCase()))) consider(id);
        }
    }
    const lines = [];
    for (const id of ordered) {
        if (lines.length >= maxCharacters) break;
        const proj = effectiveProfileProjection(graph, id, atFloor);
        const parts = [];
        if (proj.outfit) parts.push('穿戴=' + proj.outfit.slice(0, 18));
        if (proj.office) parts.push('职务=' + proj.office.slice(0, 16));
        if (proj.health) parts.push('伤势=' + proj.health.slice(0, 18));
        if (proj.status) parts.push('处境=' + proj.status.slice(0, 14));
        if (includeItems) {
            const held = (proj.continuity?.dynamic?.heldItems || []).filter(it => it.held).map(it => it.name).slice(0, 3);
            if (held.length) parts.push('持有=' + held.join('、').slice(0, 20));
        }
        if (!parts.length) continue;
        const name = graph.npcs.get(id)?.name || id;
        lines.push(`- ${name}：${parts.join('｜')}`);
    }
    if (!lines.length) return '';
    return `在场/相关角色上楼现状（仅用于对照识别换装/痊愈/卸任/物品消耗等增量变更，勿当作本轮新事实重复写入）：\n${lines.join('\n')}`;
}
