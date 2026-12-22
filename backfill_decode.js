import { remapRoleReferences } from './perspective_beliefs.js';
import { completeEncounter, profileRows } from './story_roles.js';
import { routeSceneFacts } from './fact_policy.js';
// Decode one batch against its supplied evidence without publishing graph changes.
import { includesQuote, findQuoteSpan } from './quote_match.js';
import { hasManualHideMark, missingFoldedOriginal, floorStamp, rowData } from './floor_source.js';
import { extractAssistantStoryText, stripTagBlocks, DEFAULT_ASSISTANT_NOISE_TAGS, readTransAmCalendar, commitmentAnchor } from './story_filter.js';
import { extractJsonPayload } from './model_json.js';
import { normalizeStoryTime } from './graph_primitives.js';
import { rawPartProse, archiveEvidenceLocator, quoteMatches, sourcePersona, npcGrantVerifier, explicitlyUnheard } from './backfill_evidence.js';
import { normalizeNarrative } from './narrative_threads.js';

function parseItemSourceIndex(item) {
    const rawIdx = item?.source ?? item?.sourceIndex ?? item?.index;
    if (typeof rawIdx === 'number' && Number.isInteger(rawIdx)) return rawIdx;
    if (typeof rawIdx === 'string') {
        const s = rawIdx.trim();
        if (/^\d+$/.test(s)) return Number(s);
        const labeled = s.match(/^(?:source|src|item|chunk|floor|来源|楼层)[\s_:#-]*(\d+)$/i);
        if (labeled) return Number(labeled[1]);
    }
    return null;
}

function normalizeLocalFactId(raw) {
    if (typeof raw === 'string') return raw.trim();
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    return '';
}

function trackingEvidenceLocator(source, chat, locate) {
    const rows = new Map();
    return input => {
        const quote = typeof input === 'string' && input.trim();
        if (!quote || quote.length < 4 || quote.length > 1200 || !includesQuote(source.text, quote)) return null;
        const floor = source.refs.length === 1 ? source.refs[0][0] : locate(quote);
        if (!Number.isInteger(floor)) return null;
        if (!rows.has(floor)) {
            const row = chat?.[floor];
            if (!row || hasManualHideMark(row) || missingFoldedOriginal(row) ||
                (source.swipe != null && source.swipe !== (row.swipe_id ?? 0)) ||
                !source.refs.some(([i, stamp]) => i === floor && stamp === floorStamp(row))) return null;
            const raw = rowData(row).text;
            const prose = stripTagBlocks(raw, DEFAULT_ASSISTANT_NOISE_TAGS).replace(/<!--[\s\S]*?(?:-->|$)/g, '');
            rows.set(floor, {floor, prose, raw});
        }
        const hit = rows.get(floor);
        return includesQuote(hit.prose, quote) ? hit : null;
    };
}

function decodeCommitmentChanges(item, evidenceFor, evidenceById, ids) {
    if (!Array.isArray(item.commitments)) return [];
    const out = [];
    for (const c of item.commitments) {
        const localFactId = normalizeLocalFactId(c?.factId);
        const basis = evidenceById.get(localFactId);
        if (!basis || !Array.isArray(c.knowers)) continue;
        const proof = evidenceFor(c.quote);
        if (!proof || proof.floor !== basis.floor ||
            !(includesQuote(c.quote, basis.quote) || includesQuote(basis.quote, c.quote.trim()))) continue;
        // An anchor from the latest conversation must not date an old promise.
        const storyTime = readTransAmCalendar(proof.raw, item.storyTime || item.timestamp || item.time) || commitmentAnchor(proof.raw);
        out.push({ floor:proof.floor, prose:proof.prose, storyTime,
            change:{...c, factId:ids.get(localFactId), quote:c.quote.trim()} });
    }
    const posOf = x => findQuoteSpan(x.prose, x.change.quote)?.start ?? 0;
    return out.sort((a,b) => a.floor - b.floor || posOf(a) - posOf(b));
}

export function decodeBatch(raw, batch, { hasKnownFact, fallbackStoryTime, presetCalendar = false, chat = null, graph = null, storyFilter = null, approved = null } = {}) {
    let json = extractJsonPayload(raw);
    if (Array.isArray(json)) {
        json = { items: json };
    }
    if (!Array.isArray(json?.items) && json && typeof json === 'object') {
        const alt = ['results', 'result', 'events', 'data'].find(k => Array.isArray(json[k]));
        if (alt) json = { items: json[alt] };
    }
    if (!Array.isArray(json?.items) && batch.length === 1 && json && typeof json === 'object' &&
        (Array.isArray(json.facts) || Array.isArray(json.grants) || Array.isArray(json.participants))) {
        json = { items: [json] };
    }
    if (!Array.isArray(json?.items) || json.items.length === 0) throw Error('补记忆结果缺少来源，当前批未保存');

    const indexedItems = new Map();
    let hasExplicitIndex = false;
    for (const item of json.items) {
        const idx = parseItemSourceIndex(item);
        if (idx !== null) {
            hasExplicitIndex = true;
            if (idx >= 0 && idx < batch.length && !indexedItems.has(idx)) {
                indexedItems.set(idx, item);
            }
        }
    }

    const targets = [];
    if (hasExplicitIndex) {
        for (let i = 0; i < batch.length; i++) {
            if (indexedItems.has(i)) targets.push([batch[i], i, indexedItems.get(i)]);
        }
        if (targets.length === 0) throw Error('补记忆结果缺少来源，当前批未保存');
    } else {
        if (json.items.length !== batch.length) throw Error('补记忆结果缺少来源，当前批未保存');
        for (let i = 0; i < batch.length; i++) {
            targets.push([batch[i], i, json.items[i]]);
        }
    }

    let totalAttemptedFacts = 0;
    let totalValidFacts = 0;
    const decoded = targets.map(([s, i, item]) => {
        if (!item || typeof item !== 'object' || !Array.isArray(item.facts)) throw Error('来源格式错误，当前批未保存');
        if (item.grants != null && !Array.isArray(item.grants)) throw Error('来源格式错误，当前批未保存');
        if (item.participants != null && !Array.isArray(item.participants)) throw Error('来源格式错误，当前批未保存');
        const rawRow=!s.book && s.refs?.length===1 ? chat?.[s.refs[0][0]] : null;
        // An explicitly approved unclosed-plan candidate is already bound
        // to one stamped floor and swipe by planSources.
        const confirmed=rawRow && approved?.floor===s.refs[0][0] && approved.stamp===floorStamp(rawRow) &&
            approved.swipe===(rawRow.swipe_id??0);
        const whole=rawRow && !rawRow.is_user && !rawRow.is_system
            ? (confirmed ? approved.text : extractAssistantStoryText(rowData(rawRow).text,storyFilter,s.refs[0][0]).text) : '';
        const rawBody=whole ? rawPartProse(s,rawRow,whole) : '';
        const profiles=rawBody ? profileRows(item.profilePatches)
            .filter(p=>typeof p.quote==='string' && p.quote.trim() && includesQuote(rawBody,p.quote)) : [];
        if (graph && rawBody) item=completeEncounter(graph,item,rawBody,{backfill:true});
        item = routeSceneFacts(item,s.text,{archive:true});
        // Some compatible extractors reuse the inline "present" field. An
        // explicit archive roster (even []) wins. Both paths still require
        // a named participant and independently verified grant evidence.
        const rawParticipants = Array.isArray(item.participants) ? item.participants
            : (item.participants === undefined && Array.isArray(item.present) ? item.present : []);
        const rawGrants = Array.isArray(item.grants) ? item.grants : [];
        const supplied = item.storyTime || item.timestamp || item.time;
        const [floor, stamp] = presetCalendar && !s.book && s.refs?.length === 1 ? s.refs[0] : [];
        const row = chat?.[floor];
        const itemTime = presetCalendar
            ? (row && !row.is_user && floorStamp(row) === stamp
                ? readTransAmCalendar(rowData(row).text, supplied)
                : readTransAmCalendar(s.text, supplied))
            : normalizeStoryTime(supplied) || normalizeStoryTime(fallbackStoryTime);
        const ids = new Map(), ambiguousIds = new Set();
        const locate = archiveEvidenceLocator(s, chat);
        const evidenceFor = trackingEvidenceLocator(s, chat, locate);
        const tracking = new Map();
        const trackedIds = new Set((Array.isArray(item.commitments) ? item.commitments : []).map(c => normalizeLocalFactId(c?.factId)).filter(Boolean));
        const factFloors = new Map();
        const facts = [];
        const warnings = [];
        let skippedFacts = 0;
        for (const f of item.facts) {
            totalAttemptedFacts++;
            const localId = normalizeLocalFactId(f?.id);
            if (ids.has(localId)) ambiguousIds.add(localId);
            if (!localId || ids.has(localId) || !f.content?.trim() || !f.quote?.trim() || !quoteMatches(s.text, f.quote)) {
                skippedFacts++;
                warnings.push(`source ${i}: skipped fact ${localId || '(unnamed)'} (missing or unmatched quote)`);
                continue;
            }
            const orderBase = (Number.isInteger(s.partIndex) ? s.partIndex : 0) * 1000;
            const id = s.key + '/' + ids.size;
            const orderIndex = orderBase + ids.size;
            const factTime = normalizeStoryTime(f.storyTime || f.timestamp || f.time, presetCalendar) || itemTime;
            ids.set(localId, id);
            const factFloor = locate(f.content) ?? locate(f.quote);
            const narrative = normalizeNarrative(f.narrative);
            if (narrative) trackedIds.add(localId);
            if (trackedIds.has(localId)) {
                const proof = evidenceFor(f.quote);
                if (proof && proof.floor === (factFloor ?? Math.max(...s.refs.map(([n]) => n)))) {
                    tracking.set(localId, {floor:proof.floor, quote:f.quote.trim()});
                }
            }
            if (factFloor !== undefined) factFloors.set(localId, factFloor);
            totalValidFacts++;
            facts.push({
                id,
                orderIndex,
                ...(factFloor !== undefined && { messageId: factFloor }),
                ...(factTime ? { timestamp: factTime } : {}),
                content: f.content,
                ...(narrative && tracking.has(localId) && { narrative }),
                ...(f.state && { state: f.state }),
                ...(f.quote && { quote:f.quote }),
                keywords: f.keywords,
                entities: f.entities,
                ...(Array.isArray(f.focalEntities) && f.focalEntities.length ? { focalEntities: f.focalEntities } : {}),
                ...(Array.isArray(f.secondaryEntities) && f.secondaryEntities.length ? { secondaryEntities: f.secondaryEntities } : {}),
                ...(f.importance !== undefined && f.importance !== null && f.importance !== 'core' ? { importance: f.importance } : {}),
                subtle: f.subtle,
                requiresAbilities: f.requiresAbilities,
                isSecret: Boolean(f.isSecret),
                ...((f.isCore || f.core || f.importance === 'core') ? { isCore: true } : {}),
                anchor: typeof f.anchor === 'string' ? f.anchor.trim() : '',
            });
        }
        const persona = sourcePersona(graph, s);
        const isPlayer = name => Boolean(graph?.personas?.size && graph.resolvePersonaId(name, s.refs[0][0]));
        const participants = rawParticipants.filter(n => typeof n === 'string' && n.trim() && !isPlayer(n) && quoteMatches(s.text, n));
        const rejectedFactIds = new Set();
        const grants = [];
        const grantFacts = new Map(facts.map(f => [f.id, f]));
        const verifyGrant = npcGrantVerifier(s.text, graph, participants);
        let skippedGrants = 0;
        const rejectGrant = key => {
            if (ids.has(key)) rejectedFactIds.add(ids.get(key));
            skippedGrants++;
        };
        for (const g of rawGrants) {
            if (isPlayer(g?.npcId)) continue;
            const grantFactKey = normalizeLocalFactId(g?.factId);
            if (!ids.has(grantFactKey) || typeof g?.npcId !== 'string' || !g.npcId.trim() ||
                typeof g.quote !== 'string' || !g.quote.trim() ||
                (!['ACTOR', 'WITNESS'].includes(g.sourceType) && !quoteMatches(g.quote, g.npcId))) {
                rejectGrant(grantFactKey);
                warnings.push(`source ${i}: skipped grant for ${g?.npcId || '?'} (unmatched quote or npcId)`);
                continue;
            }
            const fact = grantFacts.get(ids.get(grantFactKey));
            let issue = verifyGrant(g, fact);
            // A summary may reproduce the promise but embellish who saw it.
            // Check its claimed witness against the actual row, too.
            if (!issue && s.book && trackedIds.has(grantFactKey)) {
                const proof = evidenceFor(g.quote);
                const basis = tracking.get(grantFactKey);
                const direct = ['ACTOR', 'WITNESS'].includes(g.sourceType);
                issue = !proof || !basis || proof.floor < basis.floor || (direct && proof.floor !== basis.floor)
                    ? '归档原楼无法核实约定或线索的获知依据' : npcGrantVerifier(proof.prose, graph)(g, fact);
            }
            if (issue) {
                rejectGrant(grantFactKey);
                warnings.push('source ' + i + ': skipped grant for ' + g.npcId + ' (' + issue + ')');
                continue;
            }
            if (!['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED', 'RUMOR_FALSE'].includes(g.sourceType)) {
                rejectGrant(grantFactKey);
                warnings.push(`source ${i}: skipped grant with unsupported sourceType ${g.sourceType}`);
                continue;
            }
            if (['HEARSAY', 'RUMOR_FALSE'].includes(g.sourceType) && (
                !g.sourceNpc || !quoteMatches(g.quote, g.sourceNpc) ||
                !g.distortedContent?.trim() || !quoteMatches(g.quote, g.distortedContent) ||
                explicitlyUnheard(g.quote, [g.npcId], g.distortedContent)
            )) {
                rejectGrant(grantFactKey);
                warnings.push(`source ${i}: skipped ${g.sourceType} grant for ${g.npcId} (missing teller or distortedContent)`);
                continue;
            }
            if (['WITNESS', 'ACTOR'].includes(g.sourceType) && !participants.includes(g.npcId)) {
                rejectGrant(grantFactKey);
                warnings.push(`source ${i}: skipped ${g.sourceType} grant for ${g.npcId} (not in participants)`);
                continue;
            }
            const basisFactIds = (Array.isArray(g.basisFactIds) ? g.basisFactIds : []).map(id => {
                const key = normalizeLocalFactId(id);
                if (ids.has(key)) return ids.get(key);
                if (typeof id === 'string' && hasKnownFact?.(g.npcId, id)) return id;
                return undefined;
            });
            if (g.sourceType === 'INFERRED' && (!basisFactIds.length || basisFactIds.some(id => !id || id === ids.get(grantFactKey)))) {
                rejectGrant(grantFactKey);
                warnings.push('source ' + i + ': skipped inference for ' + g.npcId + ' (missing or invalid basis)');
                continue;
            }
            const learnedAtMsg = locate(g.quote);
            grants.push({
                npcId: g.npcId,
                factId: ids.get(grantFactKey),
                ...(learnedAtMsg >= factFloors.get(grantFactKey) && { learnedAtMsg }),
                sourceType: g.sourceType,
                sourceNpc: g.sourceNpc,
                distortedContent: ['HEARSAY', 'RUMOR_FALSE', 'INFERRED'].includes(g.sourceType) ? g.distortedContent : null,
                noticedCue: g.noticedCue && quoteMatches(g.quote, g.noticedCue) ? g.noticedCue : '',
                basisFactIds: basisFactIds.filter(Boolean),
            });
        }
        const aliasSuggestions = [];
        if (item.aliases && typeof item.aliases === 'object' && !Array.isArray(item.aliases)) {
            for (const [npcKey, rawList] of Object.entries(item.aliases)) {
                const cleanNpc = String(npcKey || '').trim();
                if (!cleanNpc || isPlayer(cleanNpc)) continue;
                const list = Array.isArray(rawList) ? rawList : (typeof rawList === 'string' ? [rawList] : []);
                for (const rawAlias of list) {
                    const cleanAlias = String(rawAlias || '').trim();
                    if (cleanAlias.length >= 2 && cleanAlias.length <= 40 && !isPlayer(cleanAlias) && quoteMatches(s.text, cleanAlias)) {
                        aliasSuggestions.push({ npcId: cleanNpc, alias: cleanAlias });
                    }
                }
            }
        }
        const skippedCount = skippedFacts + skippedGrants;
        // Only accept role metadata from a scoped assistant passage.
        // A summary, a user row or an adjacent piece never supplies proof.
        const roles = {};
        if (rawBody) for (const key of ['roleStates','beliefs','relations']) {
            const rows = remapRoleReferences(item[key],id=>ambiguousIds.has(id) ? null : ids.get(id));
            if (rows.length) roles[key]=rows;
        }
        const commitmentChanges = decodeCommitmentChanges(item, evidenceFor, tracking, ids);
        return {
            event: {
                id: s.key,
                messageId: Math.max(...s.refs.map(([n]) => n)),
                ...(itemTime ? { timestamp: itemTime } : {}),
                ...(presetCalendar && { presetCalendar: true }),
                participants,
                ...(Array.isArray(item.trackedNpcs) && {trackedNpcs:item.trackedNpcs.filter(n=>typeof n==='string'&&n.trim()&&!isPlayer(n)&&quoteMatches(s.text,n))}),
                backfill: {
                    stamp: s.stamp,
                    ...(rejectedFactIds.size && { rejectedFactIds: [...rejectedFactIds] }),
                    refs: s.refs,
                    book: s.book,
                    ...(!s.book && item.noNewFacts === true && !item.facts.length && !rawGrants.length &&
                        [item.commitments].every(list => list === undefined ||
                            (Array.isArray(list) && !list.length)) && { noNewFacts: true }),
                    ...(Array.isArray(s.contributingBatches) && s.contributingBatches.length ? { contributingBatches: [...s.contributingBatches] } : {})
                }
            },
            facts,
            epistemicGrants: grants,
            ...roles,
            ...(profiles.length && {profilePatches:profiles,
                profileOnlyReply:item.noNewFacts!==false && !item.facts.length && !rawGrants.length &&
                    !item.commitments?.length && !item.incompleteExtraction && !item.partialDelta}),
            ...(commitmentChanges.length && { commitmentChanges }),
            ...(aliasSuggestions.length ? { aliasSuggestions } : {}),
            skipped: skippedCount,
            skippedCount,
            warnings,
        };
    });
    if (totalAttemptedFacts > 0 && totalValidFacts === 0) throw Error('事实缺少可核对的来源引文，当前批未保存');
    return decoded;
}
