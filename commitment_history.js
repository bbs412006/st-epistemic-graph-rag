// A row is a complete observed version. The ledger head is for the author;
// a character must never fall back to it when a later update was private.
const states = new Set(['open','progress','partial','fulfilled','cancelled','breached']);
export const pendingCommitment = status => ['open','progress','partial'].includes(status);
const termFields = ['content','withNpcs','triggerTime','triggerLocation','triggerItems','condition','createdStoryTime','prerequisites','dependsOnIds','linkedFactIds'];
const validFloor = n => Number.isSafeInteger(n) && n >= 0;
const text = (s, n) => typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0,n) : '';
const ids = a => [...new Set((Array.isArray(a) ? a : []).filter(v => typeof v === 'string' && v.trim()))];

function readVersion(v) {
    if (!validFloor(v?.floor) || !states.has(v.status) || !text(v.content,180)) return null;
    const prerequisites = ids(v.prerequisites).map(s => text(s, 80)).filter(Boolean).slice(0, 6);
    const dependsOnIds = ids(v.dependsOnIds).map(s => text(s, 120)).filter(Boolean).slice(0, 4);
    const linkedFactIds = ids(v.linkedFactIds).map(s => text(s, 300)).filter(Boolean).slice(0, 8);
    return {
        floor:v.floor, status:v.status, content:text(v.content,180),
        ...(text(v.actorId,120) && v.factId && text(v.quote,1200) && {actorId:text(v.actorId,120)}),
        knowers:ids(v.knowers), withNpcs:ids(v.withNpcs),
        condition:text(v.condition,120), triggerTime:text(v.triggerTime,48),
        triggerLocation:text(v.triggerLocation,48), createdStoryTime:text(v.createdStoryTime,100),
        triggerItems:ids(v.triggerItems).map(s => text(s,32)).slice(0,6),
        ...(prerequisites.length ? { prerequisites } : {}),
        ...(dependsOnIds.length ? { dependsOnIds } : {}),
        ...(linkedFactIds.length ? { linkedFactIds } : {}),
        factId:text(v.factId,300) || null, quote:text(v.quote,1200),
        source: ['backfill','realtime','manual'].includes(v.source) ? v.source : 'legacy',
        ...(Array.isArray(v.changed) && {changed:termFields.filter(key=>v.changed.includes(key))}),
        ...(v.keepStatus === true && {keepStatus:true}),
        ...(v.inform === true ? {inform:true} : {})
    };
}

// Only carry fields explicitly revised on this floor. An otherwise unrelated
// progress report must never import another person's private change of venue.
// Replaying the same edits after a deletion also removes the superseded terms.
function applyTerms(previous, v) {
    if (!v.changed) return v;
    if (!previous) return null;
    const next = {...v};
    if (v.keepStatus) next.status = previous.status;
    for (const k of termFields) {
        if (!v.changed.includes(k)) {
            if (previous[k] !== undefined) next[k] = previous[k];
            else delete next[k];
        }
    }
    if (!v.changed.includes('content')) {
        for (const k of ['triggerTime','triggerLocation','condition']) {
            if (v.changed.includes(k) && previous[k] && next[k] && previous[k] !== next[k]) {
                next.content = next.content.replaceAll(previous[k],()=>next[k]);
            }
        }
    }
    return next;
}

function projected(c, v, knowers) {
    const {floor, changed, ...data} = v;
    return {
        id:c.id, ...(c.externalRef ? {externalRef:c.externalRef} : {}),
        ...data, knowers, withNpcs:[...data.withNpcs], triggerItems:[...data.triggerItems],
        ...(Array.isArray(data.prerequisites) && data.prerequisites.length ? { prerequisites: [...data.prerequisites] } : {}),
        ...(Array.isArray(data.dependsOnIds) && data.dependsOnIds.length ? { dependsOnIds: [...data.dependsOnIds] } : {}),
        ...(Array.isArray(data.linkedFactIds) && data.linkedFactIds.length ? { linkedFactIds: [...data.linkedFactIds] } : {}),
        createdAtMsg:c.createdAtMsg, updatedAtMsg:floor,
        resolvedAtMsg:pendingCommitment(v.status) ? null : floor
    };
}

export function normalizeCommitment(c) {
    if (!c || !text(c.id,300) || !validFloor(c.createdAtMsg)) return null;
    let versions = c.history;
    if (!Array.isArray(versions) || !versions.length) {
        const split = validFloor(c.resolvedAtMsg) && c.resolvedAtMsg >= c.createdAtMsg && !pendingCommitment(c.status);
        versions = [{...c,floor:c.createdAtMsg,status:split ? 'open' : (c.status || 'open')}];
        if (split) versions.push({...c,floor:c.resolvedAtMsg});
    }
    const history = versions.map(readVersion).filter(Boolean).sort((a,b)=>a.floor-b.floor);
    if (history[0]?.changed) return null;
    for (let i=1;i<history.length;i++) history[i] = applyTerms(history[i-1],history[i]);
    const knowers = ids(history.flatMap(v=>v.knowers));
    if (!history.length || (!knowers.length && !history[0].actorId) || history[0].floor !== c.createdAtMsg) return null;
    const reminders = (Array.isArray(c.reminders) ? c.reminders : [])
        .filter(r=>validFloor(r?.floor) && r.floor >= c.createdAtMsg && knowers.includes(r.npcId) && text(r.signal,120))
        .map(({npcId,floor,signal}) => ({npcId,floor,signal:text(signal,120)}));
    return {...projected(c,history.at(-1),knowers), history, reminders};
}

export function commitmentAt(c, atFloor=Infinity, npcId='', allowed=null) {
    if (!c?.history?.length) c = normalizeCommitment(c);
    if (!c || c.createdAtMsg > atFloor) return null;
    const viewers = new Set();
    let latest;
    for (const v of c.history) {
        if (v.floor > atFloor) break;
        if ((npcId && !v.knowers.includes(npcId)) || (allowed && !allowed(v))) continue;
        latest = applyTerms(latest,v);
        if (!latest) continue;
        for (const id of v.knowers) viewers.add(id);
    }
    return latest ? projected(c,latest,[...viewers]) : null;
}

export function appendCommitment(c, update) {
    const v = readVersion(update);
    if (!v || v.floor < c.createdAtMsg) return null;
    return normalizeCommitment({...c,history:[...c.history,v]});
}

// Never promote a later resolution to a new promise if the original disappeared.
export function rebaseCommitment(c, remove, shift = n=>n, dropReminder = ()=>false) {
    if (remove(c.history[0])) return null;
    const history = [];
    let lostBasis = false;
    for (const v of c.history) {
        if (remove(v)) {
            if (!v.inform) lostBasis = true;
            continue;
        }
        if (v.inform && lostBasis) continue;
        lostBasis = false;
        history.push({...v,floor:shift(v.floor)});
    }
    const reminders = c.reminders.filter(r=>!dropReminder(r)).map(r=>({...r,floor:shift(r.floor)}));
    return normalizeCommitment({...c,createdAtMsg:shift(c.createdAtMsg),history,reminders});
}

export function remapCommitmentPeople(c, fn) {
    for (const v of [c,...(c.history || [])]) {
        if (v.actorId) v.actorId=fn(v.actorId);
        for (const field of ['knowers','withNpcs']) v[field] = ids((v[field] || []).map(fn));
    }
    if (c.reminders) c.reminders = c.reminders.flatMap(r=>{
        const npcId = fn(r.npcId);
        return npcId ? [{...r,npcId}] : [];
    });
    return c;
}

export function remapCommitmentBranch(snap, fn) {
    if (snap.commitmentsCreated) snap.commitmentsCreated = snap.commitmentsCreated
        .map(c=>remapCommitmentPeople(c,fn)).filter(c=>c.knowers.length || c.history?.[0]?.actorId);
    for (const row of snap.commitmentsResolved || []) if (row.version) remapCommitmentPeople(row.version,fn);
    if (snap.commitmentReminders) snap.commitmentReminders = snap.commitmentReminders
        .map(r=>({...r,npcId:fn(r.npcId)})).filter(r=>r.npcId);
}

export function snapshotCommitments(ledger, floor) {
    const created = [], changed = [], reminders = [];
    for (const c of ledger.values()) {
        if (c.createdAtMsg === floor) {
            created.push(normalizeCommitment({...c,history:c.history.filter(v=>v.floor===floor),reminders:[]}));
        } else {
            for (const version of c.history) if (version.floor === floor) {
                changed.push({id:c.id,status:version.status,floor,version:readVersion(version)});
            }
        }
        for (const r of c.reminders) if (r.floor === floor) reminders.push({id:c.id,...r});
    }
    return {
        ...(created.length ? {commitmentsCreated:created.filter(Boolean)} : {}),
        ...(changed.length ? {commitmentsResolved:changed} : {}),
        ...(reminders.length ? {commitmentReminders:reminders} : {})
    };
}
