// The public abilities array is a compatibility projection. Undated and old
// saves stay as the baseline; a book update depends on its actual branch.
const names = values => [...new Set((Array.isArray(values)?values:[])
    .filter(v=>typeof v==='string' && v.trim()).map(v=>v.trim()))];

export function abilityRevision(row) {
    if (row.source!=='lorebook' || !Array.isArray(row.abilityOps)) return {};
    const ops=row.abilityOps.filter(op=>Array.isArray(op) && typeof op[0]==='string' &&
        op[0].trim() && typeof op[1]==='boolean').map(([n,state])=>[n.trim(),state]);
    return ops.length ? {abilityOps:ops} : {};
}

function fromBook(profile, floor) {
    const active=new Set();
    for (const r of profile.revisions || []) {
        if (r.floor>floor || !r.abilityOps) continue;
        for(const [name,on] of abilityRevision(r).abilityOps || []) {
            if (on) active.add(name);
            else active.delete(name);
        }
    }
    return active;
}

export function availableSkills(npc,floor=Infinity) {
    const p=npc?.profile;
    if (!Array.isArray(p?.abilityBase)) return npc?.abilities || [];
    const active=fromBook(p,floor);
    for(const n of names(p.blockedAbilities)) active.delete(n);
    return [...new Set([...names(p.abilityBase),...active])];
}

export function refreshSkills(npc) {
    if (npc?.profile?.abilityBase) npc.abilities=availableSkills(npc);
}

export function editSkills(npc,values) {
    const p=npc.profile;
    if (p?.abilityBase) {
        const blocked=new Set(names(p.blockedAbilities));
        const base=new Set(names(p.abilityBase));
        // The alias editor also submits the current list of abilities.
        // Unchanged derived skills must not silently turn into manual ones.
        for(const name of npc.abilities||[]) if (!values.includes(name)) {
            base.delete(name);
            blocked.add(name);
        }
        for(const name of values) if (!npc.abilities?.includes(name)) {
            base.add(name);
            blocked.delete(name);
        }
        p.abilityBase=[...base];
        p.blockedAbilities=[...blocked];
    }
    npc.abilities=values;
}

export function skillChanges(npc, source, options) {
    const {addAbilities, floor, allowAbilities, replaceAbilities, recordRevision=true}=options;
    const p=npc.profile;
    if (source==='manual' && addAbilities?.length) {
        editSkills(npc,names([...(npc.abilities||[]),...names(addAbilities)]));
        return [];
    }
    if (source!=='lorebook' || !allowAbilities) return [];
    const restored=abilityRevision({source,abilityOps:options.abilityOps}).abilityOps;
    if (!restored && !Array.isArray(addAbilities)) return [];
    const next=new Set(names(addAbilities));
    if (!Number.isInteger(floor) || floor<0 || !recordRevision) {
        editSkills(npc,names([...(npc.abilities||[]),...next]));
        return [];
    }
    const prior=fromBook(p,floor);
    const ops=restored || [...next].filter(name=>!prior.has(name)).map(name=>[name,true]);
    if(!restored && replaceAbilities) for(const n of prior) if (!next.has(n)) ops.push([n,false]);
    if(ops.length && !p.abilityBase) p.abilityBase=names(npc.abilities);
    return ops;
}
