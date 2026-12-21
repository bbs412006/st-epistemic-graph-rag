// Conservative repairs for a single, verified passage. These are proposals:
// regular grant verification, branch checks and author vetoes still apply.
const list = v => Array.isArray(v) ? v : [];
const clean = v => typeof v === 'string' ? v.trim() : '';
const unsafe = f => f.isSecret || f.subtle || f.requiresAbilities?.length || f.inferenceTarget ||
    f.authorRevoked?.length || f.authorOriginalContent || f.manual || f.evidenceIssue;
const end = /[。！!.\n]/u;
function sentence(prose, quote) {
    if (!quote || quote.length > 320 || /[？?“”「」『』"<>\n]/u.test(quote)) return false;
    const pos = prose.indexOf(quote);
    if (pos < 0 || prose.indexOf(quote,pos+1) !== -1) return false;
    const before = prose.slice(0,pos).trimEnd();
    if (before && !end.test(before.at(-1)) && !prose.slice(0,pos).endsWith('\n')) return false;
    if (!end.test(quote.at(-1)) && prose[pos+quote.length] && !end.test(prose[pos+quote.length])) return false;
    const line=before.split('\n').at(-1);
    return !/[“「『]/u.test(line.split(/[”」』]/u).at(-1)) && line.split('"').length%2===1;
}
function active(graph, id, roster) {
    return typeof id==='string' && id.length >= 2 && roster.includes(id) && graph.npcs.has(id) && !graph.archivedNpcs.has(id) &&
        !graph.findExcludedNpc(id) && !graph.isPersonaReference(id) && !graph.isContextualAlias(id) &&
        graph.resolveNpcId(id) === id;
}

// A possessive by itself proves nothing. Require a literal, completed change
// to the owner's body and a matching structured value, not a profile label.
const physical = /^的?((?:左|右)?(?:手腕|手臂|小臂|肩膀|大腿|小腿|手掌|脚踝|踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|伤口))(?:的)?(?:骨折|伤口|伤势)?(?:现已|已经|终于|完全|彻底|已)*(痊愈|康复|愈合|骨折|扭伤|受伤|脱臼)了?[。！!.]?$/u;
export function ownChange(text, id) {
    return typeof text === 'string' && text.startsWith(id) && physical.exec(text.slice(id.length));
}

export function verifiedBodyChange(graph,f,prose,roster) {
    const who=clean(f.state?.entity);
    if (!who || unsafe(f) || !clean(f.content).startsWith(who) || !active(graph,who,roster)) return '';
    const quote=clean(f.quote ?? f.content);
    const first=quote.match(/^[^。！？!\n]+[。！!]?/u)?.[0] || '';
    const body=first.replace(/[。！!]$/u,'');
    const state=ownChange(first,who);
    const value=ownChange(who+clean(f.state.value),who);
    if (!state || !value || state[1]!==value[1] || state[2]!==value[2] ||
        !clean(f.content).startsWith(body) || !sentence(prose,quote)) return '';
    // Never grant a compound assertion about somebody else's mind.
    const tail=quote.slice(first.length);
    const rest=clean(f.content).slice(body.length).replace(/^[。，,；;]\s*/u,'');
    if (rest!==tail || (tail && (tail.includes(who) ||
        !/^[\p{L}·、]{2,36}不知情[。！!]?$/u.test(tail)))) return '';
    if (/昏迷|失去意识|麻醉|不省人事|熟睡|睡着|并不知|毫不知|浑然不觉|尚未察觉|梦中|假装|据说|如果|假如/u.test(prose) ||
        prose.includes(who+'不知') || prose.includes(who+'自己不知道') ||
        /(?:本人|自己)(?:还|仍|却|并|尚|全然)*(?:未察觉|不知|没发现|没察觉|未发现)/u.test(prose)) return '';
    return first;
}

export function groundedTurn(payload, prose, graph) {
    if (!graph?.npcs || !Array.isArray(payload.facts) || !payload.facts.length ||
        (payload.grants != null && !Array.isArray(payload.grants))) return payload;
    const roster = list(payload.present ?? payload.participants);
    const grants = [...list(payload.grants)];
    const ids = new Map();
    for (const f of payload.facts) ids.set(f?.id, (ids.get(f?.id) || 0) + 1);
    let changed = false;
    const acceptances=[];
    const commitments=[...list(payload.commitments)];
    const facts = payload.facts.map(f => {
        if (!f?.id || ids.get(f.id)!==1 || unsafe(f) || !clean(f.content)) return f;
        const matching = grants.filter(g => g?.factId === f.id);
        const first=verifiedBodyChange(graph,f,prose,roster);
        if (first) {
            const who=clean(f.state.entity);
            if (!matching.length) {
                changed=true;
                grants.push({npcId:who,factId:f.id,sourceType:'ACTOR',quote:first});
            }
            if (first!==f.content && matching.every(g=>g.npcId===who && g.sourceType==='ACTOR' &&
                g.quote===first && !g.distortedContent)) {
                changed=true;
                return {...f,content:first,quote:first,entities:[who],anchor:first};
            }
            return f;
        }
        const proposal = list(payload.commitments).find(c=>c?.factId===f.id &&
            (!c.action || c.action==='add') && clean(c.quote)===clean(f.content));
        if (!proposal || !sentence(prose,f.content) || (f.quote && f.quote!==f.content)) return f;
        // The addressee must be explicit. A future beneficiary need not have
        // heard anything. Do not reinterpret a relay, a lie or a guess.
        const parties = [...new Set(list(proposal.knowers).filter(n=>typeof n==='string' && active(graph,n,roster)))];
        const senders = parties.filter(n=>f.content.startsWith(n));
        if (senders.length!==1 || parties.length!==2 || /假装|假如|如果|谎|骗|转述|听说|未曾|并未|没有|似乎|回忆/u.test(f.content)) return f;
        const from=senders[0], to=parties.find(n=>n!==from);
        const tail = f.content.slice(from.length);
        const prefix = ['向'+to,'对'+to,'当着'+to+'的面向她','当着'+to+'的面向他','当着'+to+'的面'].find(p=>tail.startsWith(p));
        if (!prefix || !/^(?:郑重)?(?:承诺|许诺|保证)[^。！？]{3,100}[。！]?$/u.test(tail.slice(prefix.length))) return f;
        const following=prose.slice(prose.indexOf(f.content)+f.content.length).trimStart();
        const reply=following.match(/^[^。！？\n]{4,64}[。！]/u)?.[0];
        if (reply?.startsWith(to) && reply.endsWith(from+reply.at(-1)) &&
            /^(?:听完|听后|听罢)?(?:当面|当即|随即)(?:答应|应允)了?$/u.test(reply.slice(to.length,-from.length-1)) &&
            sentence(prose,reply)) {
            acceptances.push({reply,from,to});
            commitments[commitments.indexOf(proposal)]={...proposal,quote:prose.slice(prose.indexOf(f.content),prose.indexOf(reply)+reply.length)};
            changed=true;
        }
        if (!matching.some(g=>g.npcId===from)) {
            grants.push({npcId:from,factId:f.id,sourceType:'ACTOR',quote:f.content});
            changed=true;
        }
        for (const g of matching) {
            if (g.npcId!==to || g.sourceNpc!==from || g.sourceType!=='ACTOR' || g.quote!==f.content ||
                g.distortedContent!==to+'亲耳听到'+from+tail.slice(prefix.length)) continue;
            const {distortedContent,sourceNpc,...direct}=g;
            grants[grants.indexOf(g)]=direct;
            changed=true;
        }
        return f;
    });
    for (const {reply,from,to} of acceptances) {
        const echo=reply.replace(/听完|听后|听罢/u, verb=>verb+from+'的承诺，');
        const candidates=facts.filter(f=>f && !unsafe(f) && f.id && ids.get(f.id)===1 &&
            (f.content===reply || f.content===echo) && (!f.quote || f.quote===reply) &&
            !grants.some(g=>g?.factId===f.id));
        if (candidates.length!==1 || !sentence(prose,reply)) continue;
        const f=candidates[0];
        facts[facts.indexOf(f)]={...f,content:reply,quote:reply};
        grants.push({npcId:to,factId:f.id,sourceType:'ACTOR',quote:reply});
        changed=true;
    }
    return changed ? {...payload,facts,grants,...(commitments.length && {commitments})} : payload;
}

// When the old hiding place was only prose, the state index cannot find
// it. Match one prior direct action by the same actor on this branch.
export function previousStorage(graph, fact, grants, prose) {
    const item=clean(fact.state?.entity);
    if (!item || !prose || item.length<2 || item.length>32 || !/^(?:藏匿地点|藏匿位置|藏处|存放地点|存放位置|位置)$/u.test(fact.state.field) ||
        fact.supersedesFactId || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget ||
        !sentence(prose,fact.content) || /假装|梦|曾经|回忆|以为|听说|并未|没有|打算|计划|如果|可能/u.test(fact.content)) return;
    const owners=grants.filter(g=>g.factId===fact.id && g.sourceType==='ACTOR' && !g.distortedContent && g.quote===fact.content);
    if (owners.length!==1) return;
    const actor=owners[0].npcId;
    if (!active(graph,actor,[actor]) || !fact.content.startsWith(actor)) return;
    const move=/^(?:独自|亲手|亲自)?从([^。！？,，]{2,36}?)(?:取出|拿出|取回)了?([^。！？,，]{2,32})[，,](?:又|随后)?(?:改藏|转移|改放)(?:在|到|进|至)([^。！？,，]{2,48})[。！]?$/u.exec(fact.content.slice(actor.length));
    if (!move || move[2]!==item || !clean(fact.state.value) || !move[3].replaceAll('的','').includes(clean(fact.state.value).replaceAll('的',''))) return;
    let match;
    const candidates=graph.entities.get(item);
    if (!candidates?.size || candidates.size>128 || graph._isUnnumberedFlashback(fact)) return;
    for (const id of candidates) {
        const old=graph.facts.get(id);
        if (!old || old.messageId>=fact.messageId || old.supersededBy || graph.isFactSourceDeleted(old) ||
            old.state || old.manual || old.authorOriginalContent || old.authorRevoked?.length || old.evidenceIssue ||
            old.isSecret!==!!fact.isSecret || old.subtle || old.requiresAbilities?.length || old.inferenceTarget ||
            !old.content.startsWith(actor) || graph._compareStateChronology(fact,old)<=0) continue;
        const edge=graph.knowledgeAt(actor,id,fact.messageId-1);
        if (edge?.sourceType!=='ACTOR' || edge.distortedContent || edge.forgotten || edge.confidence===0) continue;
        const stored=/^(?:独自|亲自|亲手)?(?:把|将)(.{2,32}?)(?:藏进|藏到|藏入|藏在|放进|放到|放在)([^。，,！？]{2,56})[。！]?$/u.exec(old.content.slice(actor.length));
        if (!stored || stored[1]!==item || !(stored[2]===move[1] || stored[2].endsWith('的'+move[1]))) continue;
        if (match) return;
        match=id;
    }
    return match;
}
