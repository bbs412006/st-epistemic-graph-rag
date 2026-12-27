// Global commitment history and independent per-witness progress.
import { escapeXmlCloseTags, sanitizeProfileText } from './graph_primitives.js';
import { appendCommitment, commitmentAt, normalizeCommitment, pendingCommitment, rebaseCommitment } from './commitment_history.js';
import { collectCommitmentVisibleFacts, evaluateCommitmentCausality } from './commitment_causal.js';
import { matchProactiveCommitments } from './epistemic_feedback.js';
import { recognizedPresent } from './recall_character.js';


// ==================== v1.0 Phase 2A：承诺与伏笔主动唤醒账本 ====================
export function addCommitment(graph, {
    id = '',
    content = '',
    knowers = [],
    withNpcs = [],
    triggerLocation = '',
    triggerTime = '',
    triggerItems = [],
    prerequisites = [],
    dependsOnIds = [],
    linkedFactIds = [],
    createdAtMsg = 0,
    factId = null,
    condition = '', createdStoryTime, quote = '', source = 'manual', actorId = null,
    allowOverwrite = false
} = {}) {
    const cleanContent = sanitizeProfileText(content, 180);
    if (!cleanContent) return null;
    const floorNum = createdAtMsg !== null && createdAtMsg !== undefined && createdAtMsg !== '' && Number.isInteger(Number(createdAtMsg)) && Number(createdAtMsg) >= 0
        ? Number(createdAtMsg)
        : 0;
    // Being a party to a commitment is not evidence of knowing it.
    const resolvedKnowers = [...new Set(
        (Array.isArray(knowers) ? knowers : []).map(n => graph._relationOwner(n, floorNum, true)).filter(Boolean)
    )];
    if (!actorId || actorId!==graph.personaIdAtFloor(floorNum) || !quote ||
        graph.facts.get(factId)?.messageId!==floorNum) actorId=null;
    if (!resolvedKnowers.length && !actorId) return null;
    const resolvedWith = [...new Set(
        (Array.isArray(withNpcs) ? withNpcs : []).map(n => graph.resolveRelationTarget(n, floorNum)).filter(Boolean)
    )];
    const requestedId = typeof id === 'string' ? id.trim() : '';
    let cmtId = requestedId;
    let externalRef = '';
    if (!cmtId || (!allowOverwrite && graph.commitments.has(cmtId))) {
        if (requestedId) externalRef = requestedId;
        do {
            graph.commitmentSeq = (graph.commitmentSeq || 0) + 1;
            cmtId = `cmt_${floorNum}_${graph.commitmentSeq}_${Math.random().toString(36).slice(2, 5)}`;
        } while (graph.commitments.has(cmtId));
    }
    const cleanPrereqs = (Array.isArray(prerequisites) ? prerequisites : [])
        .map(x => sanitizeProfileText(x, 80))
        .filter(Boolean)
        .slice(0, 6);
    const cleanDeps = (Array.isArray(dependsOnIds) ? dependsOnIds : [])
        .map(x => String(x || '').trim())
        .filter(Boolean)
        .slice(0, 4);
    const cleanLinked = (Array.isArray(linkedFactIds) ? linkedFactIds : [])
        .map(x => String(x || '').trim())
        .filter(Boolean)
        .slice(0, 8);
    const record = {
        id: cmtId,
        ...(externalRef ? { externalRef } : {}),
        content: cleanContent,
        knowers: resolvedKnowers,
        withNpcs: resolvedWith,
        triggerLocation: sanitizeProfileText(triggerLocation, 48),
        triggerTime: sanitizeProfileText(triggerTime, 48),
        triggerItems: (Array.isArray(triggerItems) ? triggerItems : [])
            .map(x => sanitizeProfileText(x, 32))
            .filter(Boolean)
            .slice(0, 6),
        ...(cleanPrereqs.length ? { prerequisites: cleanPrereqs } : {}),
        ...(cleanDeps.length ? { dependsOnIds: cleanDeps } : {}),
        ...(cleanLinked.length ? { linkedFactIds: cleanLinked } : {}),
        status: 'open',
        createdAtMsg: floorNum,
        resolvedAtMsg: null,
        factId: factId ? String(factId) : null
    };
    const saved = normalizeCommitment({...record,condition,quote,source,actorId,
        createdStoryTime:createdStoryTime ?? graph.calendarAt(floorNum,false)});
    if (!saved) return null;
    graph.commitments.set(cmtId,saved);
    graph.graphVersion++;
    return commitmentAt(saved);
}

export function resolveCommitment(graph, commitmentId, {status = 'fulfilled', floor = null, knowers = null,
    patch = {}, quote = '', factId = null, source = 'manual', actorId = null, inform = false, keepStatus = false} = {}) {
    const c = graph.commitments.get(commitmentId);
    if (!c) return false;
    const at = Number.isInteger(floor) ? floor : c.updatedAtMsg;
    const audience = Array.isArray(knowers)
        ? [...new Set(knowers.map(n=>graph._relationOwner(n,at)).filter(Boolean))]
        : commitmentAt(c,at)?.knowers;
    if (!actorId || actorId!==graph.personaIdAtFloor(at) || !quote ||
        graph.facts.get(factId)?.messageId!==at) actorId=null;
    if (!audience?.length && !actorId) return false;
    // A manual edit to one character's version cannot reveal another's changes.
    const base = source === 'manual' && Array.isArray(knowers)
        ? graph.listCommitments({npcId:audience[0],atFloor:at}).find(item=>item.id===c.id)
        : commitmentAt(c,at);
    if (!base) return false;
    const next = {...base, floor:at, status, knowers:audience, source, quote, factId, actorId, inform, keepStatus};
    for (const field of ['content','triggerTime','triggerLocation','condition','triggerItems','createdStoryTime','prerequisites','dependsOnIds','linkedFactIds']) {
        if (patch?.[field] !== undefined) next[field] = patch[field];
    }
    if (Array.isArray(patch?.withNpcs)) {
        next.withNpcs = patch.withNpcs.map(n=>graph.resolveRelationTarget(n,at)).filter(Boolean);
    }
    next.changed = Object.keys(patch || {}).filter(k=>patch[k] !== undefined);
    const updated = appendCommitment(c,next);
    if (!updated) return false;
    graph.commitments.set(c.id,updated);
    graph.graphVersion++;
    return true;
}

// The author-facing chronicle and the live reminders must agree about
// which progress an individual actually learned at each floor.
export function visibleCommitmentAt(graph, c, owner, atFloor) {
    const allowed = v => {
        if (!v.factId) return true;
        const fact = graph.facts.get(v.factId);
        if (!fact || graph.isFactSourceDeleted(fact) || fact.messageId > atFloor) return false;
        if (!owner) return true;
        if (fact.authorRevoked?.includes(owner)) return false;
        const evidence = graph.knowledgeEdges.get(owner);
        if (!evidence?.has(v.factId)) return v.source === 'manual' || v.source === 'legacy';
        const edge = graph._evidenceAt(owner,v.factId,atFloor,null,null,evidence);
        if (!edge || edge.confidence===0 || edge.conflictRumor || edge.forgotten) return false;
        if (v.inform && edge.sourceType === 'HEARSAY') {
            const atReceipt = graph._evidenceAt(owner,v.factId,v.floor,null,null,evidence);
            return atReceipt?.sourceType === 'HEARSAY' && atReceipt.sourceNpc === edge.sourceNpc &&
                edge.distortedContent && atReceipt.distortedContent === edge.distortedContent &&
                v.quote.includes(edge.distortedContent);
        }
        return !edge.distortedContent && ['ACTOR','WITNESS'].includes(edge.sourceType);
    };
    return commitmentAt(c,atFloor,owner,allowed);
}

export function listCommitments(graph, {status = 'all', npcId = '', atFloor = Infinity} = {}) {
    const owner = npcId ? graph._relationOwner(npcId) : '';
    if (npcId && !owner) return [];
    const rows = [];
    for (const c of graph.commitments.values()) {
        if (owner && !c.knowers.includes(owner)) continue;
        const row = visibleCommitmentAt(graph,c,owner,atFloor);
        if (row && (status === 'all' || row.status === status)) rows.push(row);
    }
    return rows.sort((a,b)=>b.updatedAtMsg-a.updatedAtMsg || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function getProactiveCommitmentsForNpc(graph, npcId, context = {}) {
    const resolved = graph.npcs.has(npcId) ? npcId : graph.resolveNpcId(npcId);
    if (!graph.npcs.has(resolved) || !graph.commitments.size || context.autoCommitments === false) return [];
    const atFloor = context.currentMsgId ?? Infinity;
    const pending = graph.listCommitments({npcId:resolved,atFloor}).filter(c=>pendingCommitment(c.status));
    if (!pending.length) return [];
    const persona = graph.activePersonaId ? graph.npcs.get(graph.activePersonaId) : null;
    const availableFacts = [];
    // Conditions use the role's own active evidence, never all world facts.
    if (pending.some(c=>c.condition)) {
        for (const fid of graph.knowledgeEdges.get(resolved)?.keys() || []) {
            const edge = graph._evidenceAt(resolved,fid,atFloor);
            if (!edge || edge.distortedContent || edge.conflictRumor || !['ACTOR','WITNESS'].includes(edge.sourceType)) continue;
            const fact = graph.facts.get(fid);
            if (fact && !graph._isSupersededForViewer(fact,resolved,atFloor)) availableFacts.push(fact.content);
        }
    }
    const visibleRows = collectCommitmentVisibleFacts(graph, resolved, atFloor);
    const causalById = new Map();
    for (const c of pending) {
        const evalRes = evaluateCommitmentCausality(graph, c, resolved, atFloor, { visibleRows });
        if (evalRes.readyByCausality || evalRes.progressChain.length || evalRes.metPrerequisites.length || evalRes.unmetPrerequisites.length) {
            causalById.set(c.id, evalRes);
        }
    }
    const results = matchProactiveCommitments(pending, {
        resolvedNpc: resolved,
        activePersonaId: persona?.id,
        personaNames: persona ? [persona.name,...(persona.aliases || [])].filter(Boolean) : [],
        currentMsgId: atFloor,
        queryText: context.queryText || '',
        presentNpcs: recognizedPresent(graph,resolved,atFloor,context),
        currentLocation: context.currentLocation || '',
        currentStoryTime: context.currentStoryTime ?? graph.calendarAt(atFloor,false),
        availableFacts, causalById, maxResults:pending.length
    });
    const cooldown = context.commitmentCooldown ?? 5;
    return results.filter(({commitment:c,signal}) => {
        if (!cooldown || !signal || signal.split('+').includes('ask')) return true;
        const seen = graph.commitments.get(c.id).reminders || [];
        return !seen.some(r=>r.npcId === resolved && r.floor > c.updatedAtMsg && r.floor <= atFloor &&
            (signal === 'late' || atFloor - r.floor < cooldown) && signal.split('+').every(s=>r.signal.split('+').includes(s)));
    }).slice(0,Math.min(2,context.maxResults ?? 2));
}

export function _isSupersededForViewer(graph, fact, npc, atFloor) {
    const seen = new Set();
    for (let next = fact.supersededBy; next && !seen.has(next); next = graph.facts.get(next)?.supersededBy) {
        seen.add(next);
        if (graph._evidenceAt(npc,next,atFloor)) return true;
    }
    return false;
}

export function _commitmentHint(graph, npcId, {commitment:c,reasons,signal,causal}, group=false) {
    const status = {progress:'进行中',partial:'部分履行'}[c.status] || '待兑现约定';
    const trigger = reasons[0] || '待核实';
    const id = /^[a-zA-Z0-9_:.~-]{1,96}$/.test(c.id) ? ' id=' + c.id : '';
    const anchor = c.createdStoryTime && /今天|今日|今晚|今早|明[天日早晚夜晨]|次日|翌日|后天|[日天](?:以|之)?后/.test(c.triggerTime || c.content)
        ? c.createdStoryTime + '原约「' + c.content + '」' : c.content;
    const detail = [c.triggerTime,c.triggerLocation,c.condition].filter(s=>s && !c.content.includes(s));
    if (causal?.summary) {
        detail.push(causal.summary);
        detail.push('可依当下情境自然决定是否提及，勿为履约强行扭转剧情');
    }
    const line = (group ? '- ' : '') + '【' + status + id + ' · ' + trigger + '】' +
        anchor + (detail.length ? '（' + detail.join('，') + '）' : '');
    return {npcId,id:c.id,signal,line:escapeXmlCloseTags(graph._safeRelationText(line)),
        content:c.content,reasons,...(causal ? { causal } : {})};
}

export function recordCommitmentReminders(graph, floor, sent) {
    if (!Number.isInteger(floor) || floor < 0 || !Array.isArray(sent)) return false;
    let changed = false;
    for (const {id,npcId,signal} of sent) {
        const c = graph.commitments.get(id);
        if (!signal || !c?.knowers.includes(npcId) || floor < c.createdAtMsg ||
            c.reminders.some(r=>r.npcId===npcId && r.floor===floor && r.signal===signal)) continue;
        c.reminders.push({npcId,signal,floor});
        changed = true;
    }
    if (changed) graph.graphVersion++;
    return changed;
}

export function removeCommitmentEvidence(graph, predicate, shift, dropReminder = ()=>false) {
    let changed = false;
    for (const [id,c] of graph.commitments) {
        if (!shift && !c.history.some(predicate) && !c.reminders.some(dropReminder)) continue;
        const next = rebaseCommitment(c,predicate,shift,dropReminder);
        if (next) graph.commitments.set(id,next);
        else graph.commitments.delete(id);
        changed = true;
    }
    if (changed) graph.graphVersion++;
}
