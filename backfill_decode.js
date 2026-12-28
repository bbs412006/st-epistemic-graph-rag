import { remapRoleReferences } from './perspective_beliefs.js';
import { completeEncounter, profileRows } from './story_roles.js';
import { completePlayerEvidence, secondPersonId } from './grant_review.js';
import { routeSceneFacts } from './fact_policy.js';
// Decode one batch against its supplied evidence without publishing graph changes.
import { includesQuote, findQuoteSpan } from './quote_match.js';
import { hasManualHideMark, isReadableChatRow, missingFoldedOriginal, floorStamp, rowData } from './floor_source.js';
import { extractAssistantStoryText, stripTagBlocks, DEFAULT_ASSISTANT_NOISE_TAGS, readTransAmCalendar, commitmentAnchor } from './story_filter.js';
import { extractJsonPayload } from './model_json.js';
import { GROUP_TERMS, isGenericTitleAlias, normalizeStoryTime } from './graph_primitives.js';
import { rawPartProse, archiveEvidenceLocator, quoteMatches, sourcePersona, npcGrantVerifier, explicitlyUnheard } from './backfill_evidence.js';
import { uniqueChineseGivenName } from './npc_evidence.js';
import { indexedLoreNames } from './lore_profile_sync.js';
import { normalizeNarrative } from './narrative_threads.js';
import { reservedPersonaId } from './persona_identity.js';
import { serviceNotice } from './narrator_memory.js';
import { appendWriteAudit, auditWrite, createWriteAudit, writeSourceLabel } from './write_audit.js';
import { hydrateSentenceAnchors, indexSentences } from './sentence_anchor.js';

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

export function decodeBatch(raw, batch, { hasKnownFact, fallbackStoryTime, presetCalendar = false, chat = null, graph = null, storyFilter = null, approved = null, loreEntries } = {}) {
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
    const loreNames=indexedLoreNames(loreEntries);
    const decoded = targets.map(([s, i, item]) => {
        if (!item || typeof item !== 'object' || !Array.isArray(item.facts)) throw Error('来源格式错误，当前批未保存');
        if (item.grants != null && !Array.isArray(item.grants)) throw Error('来源格式错误，当前批未保存');
        if (item.participants != null && !Array.isArray(item.participants)) throw Error('来源格式错误，当前批未保存');
        item = hydrateSentenceAnchors(item, indexSentences(s.text));
        const rawRow=!s.book && s.refs?.length===1 ? chat?.[s.refs[0][0]] : null;
        // An explicitly approved unclosed-plan candidate is already bound
        // to one stamped floor and swipe by planSources.
        const confirmed=rawRow && approved?.floor===s.refs[0][0] && approved.stamp===floorStamp(rawRow) &&
            approved.swipe===(rawRow.swipe_id??0);
        const whole=rawRow && isReadableChatRow(rawRow)
            ? (confirmed ? approved.text : extractAssistantStoryText(rowData(rawRow).text,storyFilter,s.refs[0][0]).text) : '';
        const rawBody=whole ? rawPartProse(s,rawRow,whole) : '';
        const profiles=rawBody ? profileRows(item.profilePatches)
            .filter(p=>typeof p.quote==='string' && p.quote.trim() && includesQuote(rawBody,p.quote)) : [];
        if (graph && rawBody) {
            item=completePlayerEvidence(graph,item,rawBody,s.refs[0][0],{backfill:true});
            item=completeEncounter(graph,item,rawBody,{backfill:true});
        }
        const initialFacts=item.facts;
        item = routeSceneFacts(item,s.text,{archive:true});
        const audit=createWriteAudit(writeSourceLabel(s)), rejected=[];
        const sourceEnd=Math.max(...s.refs.map(([n])=>n));
        if (item.facts!==initialFacts) {
            const kept=new Set(item.facts);
            for (const f of initialFacts) if (!kept.has(f)) {
                auditWrite(audit,graph,sourceEnd,{factId:f?.id},'事实筛选','已略过',
                    '仅作场景或在场约束，不单独建记忆',false,{local:true});
            }
        }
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
                const reason=!localId ? '事实缺少编号' : ids.has(localId) ? '来源内事实编号重复' :
                    !f.content?.trim() ? '事实内容为空' : !f.quote?.trim() ? '缺少事实引文' : '引文与本次回填来源不符';
                auditWrite(audit,graph,sourceEnd,{factId:localId},'事实核验','未入图',reason,true,{local:true});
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
                ...(f.category ? { category: f.category } : {}),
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
        const personaId = persona?.id || '';
        const sourceFloor = s.refs?.[0]?.[0] ?? null;
        const aliasesHere=new Map();
        if (rawBody) for (const [alias,owner] of loreNames) {
            if (!rawBody.includes(alias) || graph?.findExcludedNpc?.(owner) || graph?.findExcludedNpc?.(alias) ||
                graph?.isContextualAlias?.(alias) || graph?.isContextualAlias?.(owner) ||
                graph?.getAliasOwners?.(alias).some(id=>id!==owner) ||
                (graph?.resolvePersonaId?.(owner,sourceFloor) && owner!==personaId)) continue;
            aliasesHere.set(alias,owner);
        }
        const normalizeRole = name => {
            if (typeof name !== 'string' || !name.trim()) return '';
            const trimmed = name.trim();
            if (secondPersonId(trimmed)) return personaId;
            const pId = graph?.resolvePersonaId?.(trimmed, sourceFloor);
            if (pId) return pId;
            if (reservedPersonaId(graph, trimmed)) return '';
            const npcId = graph?.resolveNpcId?.(trimmed, { floor: sourceFloor });
            if (npcId && graph?.npcs?.has(npcId)) return npcId;
            return aliasesHere.get(trimmed) || trimmed;
        };
        const allBatchPeople = [
            ...(graph?.npcs ? [...graph.npcs.values()].flatMap(n => [n.id, n.name, ...(n.aliases || [])]) : []),
            ...rawParticipants,
            ...(Array.isArray(item.earlierPresent || item.earlierParticipants) ? (item.earlierPresent || item.earlierParticipants) : []),
            ...(Array.isArray(item.trackedNpcs) ? item.trackedNpcs : [])
        ].filter(n => typeof n === 'string' && n.trim());
        const extraAliases = new Map();
        for (const [alias,owner] of aliasesHere) {
            if (!extraAliases.has(owner)) extraAliases.set(owner,[]);
            extraAliases.get(owner).push(alias);
        }
        if (item.aliases && typeof item.aliases === 'object' && !Array.isArray(item.aliases)) {
            const otherPool = new Set(allBatchPeople.map(n => normalizeRole(n).toLowerCase()).filter(Boolean));
            for (const [rawOwner, rawList] of Object.entries(item.aliases)) {
                const owner = normalizeRole(rawOwner);
                if (!owner || reservedPersonaId(graph, owner)) continue;
                const ownerNpc = graph?.npcs?.get(owner);
                const ownerForms = new Set([owner, ownerNpc?.name, rawOwner].filter(Boolean).map(v => String(v).trim().toLowerCase()));
                const ownerInText = [...ownerForms].some(v => quoteMatches(s.text, v));
                const list = Array.isArray(rawList) ? rawList : (typeof rawList === 'string' ? [rawList] : []);
                const safeList = [];
                for (const rawAl of list) {
                    const al = String(rawAl || '').trim();
                    const alLower = al.toLowerCase();
                    if (al.length < 2 || al.length > 40 || ownerForms.has(alLower)) continue;
                    if (reservedPersonaId(graph, al) || GROUP_TERMS.has(alLower) || graph?.isContextualAlias?.(al)) continue;
                    if (!quoteMatches(s.text, al)) continue;
                    if ([...otherPool].some(other => !ownerForms.has(other) && (other === alLower || other.includes(alLower) || alLower.includes(other)))) continue;
                    const sharesChar = [...al].some(ch => /[\p{L}\p{N}]/u.test(ch) && [...ownerForms].some(o => o.includes(ch.toLowerCase())));
                    if (!ownerInText && !sharesChar) continue;
                    safeList.push(al);
                }
                if (safeList.length) extraAliases.set(owner, [...new Set([...(extraAliases.get(owner)||[]),...safeList])]);
            }
        }
        const npcSurfaceForms = (name) => {
            const forms = [name];
            const npc = graph?.npcs?.get(name);
            if (npc) {
                if (npc.name) forms.push(npc.name);
                for (const al of npc.aliases || []) {
                    if (typeof al === 'string' && al.trim() && (!graph?.resolveNpcId || graph.resolveNpcId(al) === name)) {
                        forms.push(al.trim());
                    }
                }
            }
            for (const al of extraAliases.get(name) || []) forms.push(al);
            // Allow matching the primary given-name prefix of separator-joined full names (e.g. "艾莉丝·温莎" -> "艾莉丝")
            // or a unique 2-char Chinese given name (e.g. "林清婉" -> "清婉") when unambiguous.
            const baseName = String(npc?.name || name || '').trim();
            const primary = baseName.split(/[·•・\s]+/)[0];
            if (primary && primary.length >= 2 && primary !== baseName && !graph?.isContextualAlias?.(primary)) {
                forms.push(primary);
            }
            const given = uniqueChineseGivenName(baseName, allBatchPeople, n => graph?.isContextualAlias?.(n));
            if (given) forms.push(given);
            return [...new Set(forms.filter(Boolean))];
        };
        const rawSpeaker = rawRow && isReadableChatRow(rawRow) && typeof rawRow.name === 'string'
            ? normalizeRole(rawRow.name)
            : '';
        const speakerNpc = rawSpeaker && rawSpeaker !== personaId &&
            !/^(?:旁白|assistant|system|narrator)$/iu.test(rawSpeaker) ? rawSpeaker : '';
        const personaProfileText = personaId && graph?.npcs?.get(personaId)?.profile
            ? Object.values(graph.npcs.get(personaId).profile).filter(v => typeof v === 'string').join(' ')
            : '';
        const protagFemaleCue = /(?<![\p{L}其])她(?!们)|少女|女子(?![常衣寝服鞋袍衫裤])|女性|姑娘|师姐|师妹|姐姐|妹妹|小姐|夫人|公主|女王|魔女|妖女|圣女|仙子|女修|长裙/u.test(personaProfileText);
        const protagMaleCue = /(?<![\p{L}其无别])他(?![们人日处方乡辈])|少年|男子(?![常衣寝服鞋袍衫裤])|男性|公子|师兄|师弟|哥哥|弟弟|先生|少爷|皇子|王爷|男修|帮主|老祖宗/u.test(personaProfileText);
        const protagProfileGender = protagFemaleCue && !protagMaleCue ? '她' : (protagMaleCue && !protagFemaleCue ? '他' : '');
        const rawPartNorm = rawParticipants.map(normalizeRole).filter(Boolean);
        const speakerInRawParts = Boolean(
            speakerNpc &&
            !graph?.findExcludedNpc?.(speakerNpc) &&
            !/(?:模拟器|世界|物语|剧本|群像|故事|传记|合集|后宫|篇章|系统|助手|旁白|narrator|scenario|world|simulator)/iu.test(speakerNpc) &&
            !/[《》【】\[\]()（）/|]/u.test(rawRow?.name || '') &&
            (rawPartNorm.includes(speakerNpc) || rawPartNorm.length === 0)
        );
        const matchesSourceRole = (haystack, name, allowFirstPerson = false) => {
            if (quoteMatches(haystack, name)) return true;
            const forms = npcSurfaceForms(name);
            if (forms.some(n => n !== name && quoteMatches(haystack, n))) return true;
            if (persona && name === personaId) {
                const protagNames = [persona.name, ...(persona.aliases || [])].filter(Boolean);
                if (protagNames.some(n => quoteMatches(haystack, n))) return true;
                const nonDialogue = String(haystack || '').replace(/“[^”\n]*(?:”|$)|「[^」\n]*(?:」|$)|『[^』\n]*(?:』|$)|"[^"\n]*(?:"|$)/gmu, ' ');
                // 2nd person ("你" / "you")
                if (/(?:你(?!们)|\byou\b)/iu.test(nonDialogue)) return true;
                // 1st person ("我" / "I"): user messages OR 1st-person protagonist assistant narration
                // (when assistant narration is not a 1st-person NPC card and does not use "你" in narration).
                if (allowFirstPerson && /(?:我(?!们)|\bI\b)/u.test(nonDialogue)) {
                    if (rawRow?.is_user) return true;
                    const bodyAfterHeader = nonDialogue.replace(/^[^：:\n]{1,24}[：:]/u, '');
                    const cardFirstPerson = Boolean(speakerInRawParts && !quoteMatches(bodyAfterHeader, speakerNpc));
                    const firstCount = (bodyAfterHeader.match(/(?:我(?!们)|\bI\b)/gu) || []).length;
                    const secondCount = (bodyAfterHeader.match(/(?:你(?!们)|\byou\b)/giu) || []).length;
                    if (!cardFirstPerson && (secondCount === 0 || (firstCount >= 3 && firstCount >= secondCount * 3))) return true;
                }
                // 1v1 / dialogue-heavy 2nd person ("你" inside spoken dialogue when no other NPC addressed)
                if (allowFirstPerson && /(?:你(?!们)|\byou\b)/iu.test(String(haystack || ''))) {
                    const otherNpcs = allBatchPeople.map(normalizeRole).filter(n => n && n !== personaId && n.length >= 2);
                    const addressedOther = otherNpcs.some(o => new RegExp(`(?:对|向|跟|给|朝|问)${o.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(nonDialogue));
                    if (!addressedOther) return true;
                }
                // 3rd person ("他" / "她") for protagonist in continuous 3rd-person RP floors
                // (e.g., mixed-gender 2-person scene with both 她 & 他, or known protagonist gender,
                // or sole other participant acting directly on 他/她).
                if (allowFirstPerson && /(?:(?<![其无别])他(?![们人日处方乡辈])|(?<![其])她(?!们))/u.test(nonDialogue)) {
                    const hasHe = /(?<![其无别])他(?![们人日处方乡辈])/u.test(nonDialogue);
                    const hasShe = /(?<![其])她(?!们)/u.test(nonDialogue);
                    const namedOthersInFloor = [...new Set(rawParticipants.map(normalizeRole).filter(n => n && n !== personaId && quoteMatches(nonDialogue, n)))];
                    if (protagProfileGender === '他' && hasHe) return true;
                    if (protagProfileGender === '她' && hasShe) return true;
                    if (hasHe && hasShe && namedOthersInFloor.length <= 1) return true;
                    if (namedOthersInFloor.length === 1 && rawParticipants.length <= 2 &&
                        /(?:将|把|对|向|给|跟|朝|冲|替|为|帮|带|扶|抱|压|吻|推|拉|拽|按住|游近|跨坐在|坐在|叫|让|问|告诉|通知|提醒|望着|看着|盯着|不等|剥|脱|解开|抵在)[^。！？!?\n；;，,]{0,8}(?:她|他)(?!们)/u.test(nonDialogue)) {
                        return true;
                    }
                }
            } else if (allowFirstPerson && personaId && name !== personaId && rawParticipants.length <= 2 && graph?.npcs?.has(name)) {
                // Continuous 1v1 floor where an already-established partner is referred to solely by 她/他
                // alongside the protagonist (e.g. bath/dialogue continuation without repeating full name).
                const nonDialogue = String(haystack || '').replace(/“[^”\n]*(?:”|$)|「[^」\n]*(?:」|$)|『[^』\n]*(?:』|$)|"[^"\n]*(?:"|$)/gmu, ' ');
                const hasPron = /(?:(?<![其])她(?!们)|(?<![其无别])他(?![们人日处方乡辈]))/u.test(nonDialogue);
                const otherNamedNpc = [...(graph.npcs.keys())].some(id => id !== name && id !== personaId && quoteMatches(nonDialogue, id));
                if (hasPron && !otherNamedNpc) return true;
            }
            return false;
        };
        const rawEarlier = Array.isArray(item.earlierPresent || item.earlierParticipants)
            ? (item.earlierPresent || item.earlierParticipants)
            : [];
        const participants = [...new Set(rawParticipants.map(normalizeRole).filter(n => n && matchesSourceRole(s.text, n, true)))];
        const earlierParticipants = [...new Set(rawEarlier.map(normalizeRole).filter(n => n && !participants.includes(n) && matchesSourceRole(s.text, n, true)))];
        const legacyPersonaGrants = Array.isArray(item.personaGrants) && personaId
            ? item.personaGrants.filter(g => g && typeof g === 'object').map(g => ({ ...g, npcId: g.npcId || personaId, _fromPersonaGrants: true }))
            : [];
        const allGrants = [...rawGrants, ...legacyPersonaGrants];
        // Pre-include the verified protagonist when omitted from item.participants but claimed
        // in direct ACTOR/WITNESS grants, so npcGrantVerifier sees the full active roster.
        if (personaId && !participants.includes(personaId) && !earlierParticipants.includes(personaId) &&
            allGrants.some(g => normalizeRole(g?.npcId) === personaId && ['ACTOR', 'WITNESS'].includes(g?.sourceType)) &&
            matchesSourceRole(s.text, personaId, true)) {
            participants.push(personaId);
        }
        const rejectedFactIds = new Set();
        const grants = [];
        const grantFacts = new Map(facts.map(f => [f.id, f]));
        const verifyGrant = npcGrantVerifier(s.text, graph, [...participants, ...earlierParticipants], {
            presentRoster: participants,
            speakerNpc,
            extraAliases,
            isUserMessage: Boolean(rawRow?.is_user),
            sceneFacts: facts
        });
        const DEFECT_GRANT_REASONS = new Set([
            '引用的事实未通过核验或编号不存在',
            '未识别获知角色',
            '缺少授权引文',
            '引文格式无效',
            '本段正文没有这句引文',
            '不支持的获知方式',
            '未找到传话者',
            '实际听闻内容缺失或与引文不符',
            '缺少有效推断依据或引用自身',
            '不在经原文核验的参与者名单中',
        ]);
        const rejectedEntries = [];
        let skippedGrants = 0;
        const rejectGrant = (key,grant,reason) => {
            const resolvedFactId = ids.has(key) ? ids.get(key) : '';
            const pair={factId:resolvedFactId || key,npcId:normalizeRole(grant?.npcId) || grant?.npcId,
                sourceType:grant?.sourceType,sourceNpc:grant?.sourceNpc};
            if (resolvedFactId) {
                rejectedFactIds.add(resolvedFactId);
                rejected.push({pair,reason});
            } else auditWrite(audit,graph,sourceEnd,pair,'授权核验','未写入',reason,true,{local:true});
            rejectedEntries.push({factId:resolvedFactId,reason,isDefect:DEFECT_GRANT_REASONS.has(reason)});
            skippedGrants++;
        };
        const REMOTE_COMM_RE = /电话|致电|通话|来电|接听|拨打|拨通|挂断|听筒|那头|语音|短讯|短信|私信|微信|消息|发信|发函|邮件|传音|连线|视频通话/;
        const trackedNormalized = new Set((Array.isArray(item.trackedNpcs) ? item.trackedNpcs : []).map(normalizeRole).filter(Boolean));
        for (const rawGrant of allGrants) {
            const grantFactKey = normalizeLocalFactId(rawGrant?.factId);
            const grantNpc = normalizeRole(rawGrant?.npcId);
            const fact = ids.has(grantFactKey) ? grantFacts.get(ids.get(grantFactKey)) : null;
            const isPublicDirect = Boolean(fact && ['ACTOR', 'WITNESS'].includes(rawGrant?.sourceType) &&
                !fact.isSecret && !fact.subtle && !(Array.isArray(fact.requiresAbilities) && fact.requiresAbilities.length) &&
                !/(?:藏进|藏入|暗藏|内藏|藏好|藏起|藏到|藏在|藏着|藏有|锁进|封入|塞进|塞入|暗格|暗袋|暗中|偷偷|悄悄|独自|私下|背着|瞒着|避开|私密|秘密|密谋|趁人不备|\b(?:hid|hidden|secret|password|concealed)\b)/iu.test(fact.content || ''));
            const rawGrantQuote = typeof rawGrant?.quote === 'string' && rawGrant.quote.trim()
                ? rawGrant.quote
                : (isPublicDirect && typeof fact?.quote === 'string' && fact.quote.trim() ? fact.quote : '');
            if (!ids.has(grantFactKey) || !grantNpc || !rawGrantQuote) {
                rejectGrant(grantFactKey,rawGrant,!ids.has(grantFactKey) ? '引用的事实未通过核验或编号不存在' :
                    !grantNpc ? '未识别获知角色' : '缺少授权引文');
                warnings.push(`source ${i}: skipped grant for ${rawGrant?.npcId || '?'} (unmatched quote or npcId)`);
                continue;
            }
            const grantSourceNpc = rawGrant.sourceNpc ? (normalizeRole(rawGrant.sourceNpc) || rawGrant.sourceNpc) : rawGrant.sourceNpc;
            const g = { ...rawGrant, npcId: grantNpc, sourceNpc: grantSourceNpc, quote: rawGrantQuote };
            let issue = verifyGrant(g, fact);
            // A summary may reproduce the promise but embellish who saw it.
            // Check its claimed witness against the actual row, too.
            if (!issue && s.book && trackedIds.has(grantFactKey)) {
                const proof = evidenceFor(g.quote);
                const basis = tracking.get(grantFactKey);
                const direct = ['ACTOR', 'WITNESS'].includes(g.sourceType);
                issue = !proof || !basis || proof.floor < basis.floor || (direct && proof.floor !== basis.floor)
                    ? '归档原楼无法核实约定或线索的获知依据' : npcGrantVerifier(proof.prose, graph, participants, { presentRoster: participants, extraAliases, sceneFacts: facts })(g, fact);
            }
            if (issue) {
                rejectGrant(grantFactKey,g,issue);
                warnings.push('source ' + i + ': skipped grant for ' + g.npcId + ' (' + issue + ')');
                continue;
            }
            if (!['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED', 'RUMOR_FALSE'].includes(g.sourceType)) {
                rejectGrant(grantFactKey,g,'不支持的获知方式');
                warnings.push(`source ${i}: skipped grant with unsupported sourceType ${g.sourceType}`);
                continue;
            }
            const listenerNames = persona && g.npcId === personaId
                ? [g.npcId, persona.name, ...(persona.aliases || []), '你', '我', ...(protagProfileGender ? [protagProfileGender] : [])]
                : npcSurfaceForms(g.npcId);
            if (['HEARSAY', 'RUMOR_FALSE'].includes(g.sourceType) && (
                !g.sourceNpc ||
                !g.distortedContent?.trim() ||
                explicitlyUnheard(g.quote, listenerNames, g.distortedContent)
            )) {
                rejectGrant(grantFactKey,g,!g.sourceNpc ?
                    '未找到传话者' : !g.distortedContent?.trim() ?
                        '实际听闻内容缺失或与引文不符' : '原文明示角色未听到');
                warnings.push(`source ${i}: skipped ${g.sourceType} grant for ${g.npcId} (missing teller or distortedContent)`);
                continue;
            }
            const inPresence = participants.includes(g.npcId) || earlierParticipants.includes(g.npcId);
            const isRemoteActor = g.sourceType === 'ACTOR' && (g.remote === true || REMOTE_COMM_RE.test(fact?.content || '') || REMOTE_COMM_RE.test(g.quote || ''));
            if (['WITNESS', 'ACTOR'].includes(g.sourceType) && !inPresence && !isRemoteActor) {
                if (g.npcId === personaId && matchesSourceRole(s.text, personaId, true)) {
                    participants.push(personaId);
                } else if (rawParticipants.length > 0 && g.sourceType === 'ACTOR' &&
                    (trackedNormalized.has(g.npcId) || graph?.npcs?.has(g.npcId)) &&
                    matchesSourceRole(s.text, g.npcId, false)) {
                    participants.push(g.npcId);
                } else {
                    rejectGrant(grantFactKey,g,'不在经原文核验的参与者名单中');
                    warnings.push(`source ${i}: skipped ${g.sourceType} grant for ${g.npcId} (not in participants)`);
                    continue;
                }
            }
            const basisFactIds = (Array.isArray(g.basisFactIds) ? g.basisFactIds : []).map(id => {
                const key = normalizeLocalFactId(id);
                if (ids.has(key)) return ids.get(key);
                if (typeof id === 'string' && hasKnownFact?.(g.npcId, id)) return id;
                return undefined;
            });
            if (g.sourceType === 'INFERRED' && (!basisFactIds.length || basisFactIds.some(id => !id || id === ids.get(grantFactKey)))) {
                rejectGrant(grantFactKey,g,'缺少有效推断依据或引用自身');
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
                ...(g.remote === true ? { remote: true } : {}),
                distortedContent: ['HEARSAY', 'RUMOR_FALSE', 'INFERRED'].includes(g.sourceType) ? g.distortedContent : null,
                noticedCue: g.noticedCue && quoteMatches(g.quote, g.noticedCue) ? g.noticedCue : '',
                basisFactIds: basisFactIds.filter(Boolean),
            });
        }
        const aliasSuggestions = [];
        if (item.aliases && typeof item.aliases === 'object' && !Array.isArray(item.aliases)) {
            for (const [npcKey, rawList] of Object.entries(item.aliases)) {
                const cleanNpc = normalizeRole(npcKey);
                if (!cleanNpc) continue;
                const list = Array.isArray(rawList) ? rawList : (typeof rawList === 'string' ? [rawList] : []);
                for (const rawAlias of list) {
                    const cleanAlias = String(rawAlias || '').trim();
                    if (cleanAlias.length >= 2 && cleanAlias.length <= 40 && !reservedPersonaId(graph, cleanAlias) && quoteMatches(s.text, cleanAlias)) {
                        aliasSuggestions.push({ npcId: cleanNpc, alias: cleanAlias });
                    }
                }
            }
        }
        const skippedCount = skippedFacts + skippedGrants;
        const tracked=Array.isArray(item.trackedNpcs) ? new Set(item.trackedNpcs.map(normalizeRole)
            .filter(n=>n && matchesSourceRole(s.text,n,true))) : null;
        // A partial tracking list can otherwise suppress the first verified
        // grant before the lore hook ever sees the new owner.
        if (tracked && rawBody) for (const {npcId,sourceType} of grants) {
            if (!['ACTOR','WITNESS'].includes(sourceType) || npcId.length<2 || isGenericTitleAlias(npcId) ||
                GROUP_TERMS.has(npcId.toLowerCase()) || graph?.findExcludedNpc?.(npcId) ||
                graph?.isContextualAlias?.(npcId) || !matchesSourceRole(rawBody,npcId)) continue;
            if (participants.includes(npcId) || earlierParticipants.includes(npcId)) tracked.add(npcId);
        }
        // Only accept role metadata from a scoped assistant passage.
        // A summary, a user row or an adjacent piece never supplies proof.
        const roles = {};
        if (rawBody) for (const key of ['beliefs','relations']) {
            const rows = remapRoleReferences(item[key],id=>ambiguousIds.has(id) ? null : ids.get(id));
            if (rows.length) roles[key]=rows;
        }
        const commitmentChanges = decodeCommitmentChanges(item, evidenceFor, tracking, ids);
        const grantedFactIds = new Set(grants.map(g => g.factId));
        const attemptedFactIds = new Set(
            allGrants
                .map(g => ids.get(normalizeLocalFactId(g?.factId)))
                .filter(Boolean)
        );
        const structuralFactIds = new Set();
        for (const c of commitmentChanges) if (c?.factId) structuralFactIds.add(c.factId);
        for (const r of [...(roles.relations || []), ...(roles.beliefs || [])]) if (r?.factId) structuralFactIds.add(r.factId);
        for (const g of grants) for (const b of g.basisFactIds || []) if (b) structuralFactIds.add(b);
        for (const f of facts) if (f?.supersedesFactId) structuralFactIds.add(f.supersedesFactId);
        const keepFacts = (!s.book && participants.length > 0 && attemptedFactIds.size > 0)
            ? facts.filter(f => {
                if (!attemptedFactIds.has(f.id) || grantedFactIds.has(f.id)) return true;
                if (f.isSecret || f.isCore || f.subtle || f.requiresAbilities?.length ||
                    f.state || f.narrative || structuralFactIds.has(f.id) || serviceNotice(f)) return true;
                rejectedFactIds.delete(f.id);
                auditWrite(audit, graph, f.messageId ?? sourceEnd, { factId: f.id }, '事实筛选', '未入图',
                    '本场事实无任何角色通过知情核验，未写入矩阵', true, { local: true });
                return false;
            })
            : facts;
        const keptFactIds = new Set(keepFacts.map(f => f.id));
        let blockingSkippedCount = skippedFacts;
        const blockingRejectedFactIds = new Set();
        for (const entry of rejectedEntries) {
            if (!entry.isDefect) continue;
            blockingSkippedCount++;
            if (entry.factId && keptFactIds.has(entry.factId)) blockingRejectedFactIds.add(entry.factId);
        }
        if (grants.length === 0 && skippedGrants > 0) {
            blockingSkippedCount = Math.max(blockingSkippedCount, skippedGrants);
            for (const fid of rejectedFactIds) {
                if (keptFactIds.has(fid)) blockingRejectedFactIds.add(fid);
            }
        }
        return {
            event: {
                id: s.key,
                messageId: Math.max(...s.refs.map(([n]) => n)),
                ...(itemTime ? { timestamp: itemTime } : {}),
                ...(presetCalendar && { presetCalendar: true }),
                participants,
                ...(earlierParticipants.length ? { earlierParticipants } : {}),
                ...(tracked && {trackedNpcs:[...tracked]}),
                backfill: {
                    stamp: s.stamp,
                    ...(rejectedFactIds.size && { rejectedFactIds: [...rejectedFactIds] }),
                    refs: s.refs,
                    book: s.book,
                    ...(!s.book && item.noNewFacts === true && !item.facts.length && !allGrants.length &&
                        [item.commitments].every(list => list === undefined ||
                            (Array.isArray(list) && !list.length)) && { noNewFacts: true }),
                    ...(Array.isArray(s.contributingBatches) && s.contributingBatches.length ? { contributingBatches: [...s.contributingBatches] } : {})
                }
            },
            facts: keepFacts,
            epistemicGrants: grants,
            ...roles,
            ...(profiles.length && {profilePatches:profiles,
                profileOnlyReply:item.noNewFacts!==false && !item.facts.length && !allGrants.length &&
                    !item.commitments?.length && !item.incompleteExtraction && !item.partialDelta}),
            ...(commitmentChanges.length && { commitmentChanges }),
            ...(aliasSuggestions.length ? { aliasSuggestions } : {}),
            skipped: skippedCount,
            skippedCount,
            blockingSkippedCount,
            blockingRejectedFactIds: [...blockingRejectedFactIds],
            writeAudit:audit,
            rejected,
            warnings,
        };
    });
    if (totalAttemptedFacts > 0 && totalValidFacts === 0) {
        const writeAudit=createWriteAudit();
        for (const item of decoded) appendWriteAudit(writeAudit,item.writeAudit);
        throw Object.assign(Error('事实缺少可核对的来源引文，当前批未保存'),{writeAudit});
    }
    return decoded;
}
