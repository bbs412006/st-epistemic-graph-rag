// A link is a dated view of a revelation, not a global alias or a grant.
// Keep the evidence on the originating fact so a swipe never has to recreate
// the observer's knowledge independently of its original scene.
import { isGenericTitleAlias } from './graph_primitives.js';

const disguised = /^(?:[黑白红灰紫蓝青金银绿棕黄]衣(?:人|客|男子|女子|少年|少女)|(?:戴|穿)?(?:斗篷|面具|兜帽|黑袍|白袍|蒙面)(?:的)?(?:人|客|男子|女子|少年|少女|刺客|剑客|旅人)|神秘(?:人|客|男子|女子)|无名氏|anonymous|masked (?:man|woman|stranger))$/iu;
export const isDisguise = name => typeof name === 'string' && disguised.test(name.trim());
const nameLike = s => typeof s === 'string' && /^[\p{L}·][\p{L}·\d_-]{1,31}$/u.test(s);
const uncertain = /如果|要是|假如|是否|或许|据说|听说|可能|仿佛|怀疑|想象|以为|猜测|怀着|推测|猜想|梦见|假扮|假装|化名|冒充|声称|谎称|自称|否认|没能|并未|没有|并非|看错|误认|认错|误会|好像|似乎|差点|传言|谣言|宣称|暗示|听见|听到|提及|告诉|据称|觉得|[<>“”「」『』"'?？：:]/u;
const cue = /就是|真实身份|原来是|竟是|正是|真名|面具|面罩|面纱|斗篷|兜帽/u;
const relation = /^(?:(?:摘下|揭下|揭开|掀开|取下|脱下|卸下)(?:了)?(?:脸上(?:的)?|自己(?:的)?|那张)?(?:面具|面罩|面纱|斗篷|兜帽)(?:后|之后)?[，,]?)?(?:(?:认出|认出了|发现|确认)(?:他|她|对方)?)?(?:的)?(?:真实身份|真名)?(?:竟然就是|原来就是|原来是|竟然是|竟是|正是|就是|是|叫)([\p{L}·\d_-]{2,32})$/u;
const trim = s => s.trim().replace(/[。！!.]+$/u,'');
const direct = type => type === 'ACTOR' || type === 'WITNESS';

function reveal(graph, fact, line) {
    if (typeof line !== 'string' || line.length > 220 || !cue.test(line) || uncertain.test(line)) return null;
    const sentence = trim(line);
    if (/[。！\n]/u.test(sentence) || /没看|未看|未能|无法|不能|不敢|没认|以为|想象|错把|不是|绝非|没见|不曾|并不|不确定|没想到/u.test(sentence)) return null;
    // Only a complete, named assertion can establish equivalence. Requiring
    // the name at the end excludes statements about a relative or property.
    const people = new Set((Array.isArray(fact.entities) ? fact.entities : []).filter(nameLike));
    const event = graph.events.get(fact.eventId);
    for (const id of event?.participants || []) if (nameLike(id)) people.add(id);
    const maskInText = sentence.match(/(?:^|看见|看到|目睹|发现|认出|确认)([\p{L}·]{2,12}?)(?=摘下|揭下|揭开|取下|掀开|脱下|卸下|就是|的真实身份|的真名)/u)?.[1];
    if (isDisguise(maskInText)) people.add(maskInText);
    for (const mask of people) {
        const at = sentence.indexOf(mask);
        if (at < 0 || (at && !/(?:亲眼)?(?:看见|看到|目睹|发现|认出|确认)(?:了)?$/u.test(sentence.slice(0,at)))) continue;
        const rest = sentence.slice(at+mask.length);
        const name = relation.exec(rest)?.[1];
        if (!nameLike(name) || name === mask || isDisguise(name) || isGenericTitleAlias(name)) continue;
        if (!people.has(name) && !graph.npcs.has(name)) continue;
        if (!isDisguise(mask) && !/真实身份|真名|面具|面罩|面纱|兜帽/u.test(rest)) continue;
        return { mask, name };
    }
    return null;
}

// Restrict the writer to a literal sentence of this segment. Never promote
// a model claim nested inside a conditional, dialogue or different source.
export function identityProof(graph, fact, prose) {
    if (!cue.test(fact.content)) return null;
    const pair = reveal(graph, fact, fact.content);
    if (!pair) return null;
    if (typeof prose !== 'string') return fact.content;
    const needle = trim(fact.content);
    // A bare equation can be a lossless summary of the actual unmasking.
    // Anything more (including a named witness) needs a literal match.
    const canonical = needle === pair.mask + '就是' + pair.name;
    const lines = prose.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu,'“”')
        .split(/[。！!\n]/u);
    const matches = lines.filter(line => {
        if (!canonical && !line.trim().endsWith(needle)) return false;
        const seen = reveal(graph, fact, line.trim());
        return seen?.mask === pair.mask && seen.name === pair.name;
    });
    return matches.length === 1 ? matches[0].trim() : false;
}

// The model may have omitted isSecret. An unrelated attendee must not
// learn someone's identity even if the model labelled them an ACTOR.
export function canObserveIdentity(graph,grant,eventId) {
    if (!direct(grant.sourceType || 'WITNESS')) return true;
    const fact = graph.resolveFactRef(grant.factId);
    if (!fact?.identityQuote || (fact.eventId !== eventId && graph.events.get(fact.eventId)?.segmentOf !== eventId)) return true;
    const pair = reveal(graph,fact,fact.identityQuote);
    if (!pair) return false;
    const contextNpcs = graph.events.get(fact.eventId)?.participants;
    const resolve = id => graph.resolveNpcId(id,{contextNpcs});
    const id = resolve(grant.npcId);
    if (id === resolve(pair.mask) || id === resolve(pair.name)) return true;
    const lead = fact.identityQuote.slice(0,fact.identityQuote.indexOf(pair.mask));
    const seen = lead.match(/^([\p{L}·\d_-]{2,32}?)(?:亲眼)?(?:看见|看到|目睹|发现|认出|确认)(?:了)?$/u);
    return !!seen && resolve(seen[1]) === id;
}

const linkCache = new WeakMap();
function candidates(graph) {
    const cached = linkCache.get(graph);
    if (cached?.version === graph.graphVersion && cached.facts === graph.facts) return cached.rows;
    const rows = [];
    for (const fact of graph.facts.values()) {
        if (fact.identityQuote === false || fact.authorOriginalContent || !cue.test(fact.content)) continue;
        const pair = reveal(graph, fact, fact.content);
        if (pair) rows.push({...pair,fact});
    }
    linkCache.set(graph, {version:graph.graphVersion, facts:graph.facts, rows});
    return rows;
}

function identityEvidence(graph,viewer,fact,mask,name,floor) {
    const edge = graph._evidenceAt(viewer,fact.id,floor);
    if (!edge || edge.forgotten || edge.confidence === 0 ||
        (!direct(edge.sourceType) && edge.sourceType !== 'HEARSAY')) return null;
    // An omitted subject or an altered report proves no identity link.
    if (edge.sourceType === 'HEARSAY' && (!edge.sourceNpc || (!edge.distortedContent && !edge.verifiedSource))) return null;
    if (edge.sourceType === 'HEARSAY' || edge.distortedContent) {
        const text = edge.distortedContent || fact.content;
        const seen = reveal(graph,fact,text.replace(/^(?:听说|据说)/u,''));
        if (seen?.mask !== mask || seen.name !== name) return null;
    }
    return edge;
}

export function identityLinks(graph, observer = '', floor = Infinity, who = '') {
    const viewer = observer && graph.resolveNpcId(observer);
    if (observer && (!graph.npcs.has(viewer) || graph.archivedNpcs?.has(viewer))) return [];
    const rows = [];
    for (const { mask, name, fact } of candidates(graph)) {
        if (who && mask !== who && name !== who) continue;
        const event = graph.events.get(fact.eventId);
        if (!event || event.backfill?.book || event.npcRepair?.sourceKind === 'summary' ||
            fact.messageId > floor || fact.evidenceIssue || fact.isFalseRumor || fact.inferenceTarget ||
            fact.authorOriginalContent || graph.isFactSourceDeleted(fact) ||
            graph.findExcludedNpc(mask) || graph.findExcludedNpc(name)) continue;
        if (viewer && (graph.archivedNpcs?.has(mask) || graph.archivedNpcs?.has(name))) continue;
        const edge = viewer ? identityEvidence(graph,viewer,fact,mask,name,floor) : null;
        if (viewer && !edge) continue;
        const quote = edge?.distortedContent || fact.content;
        rows.push({mask,name,sourceType:edge?.sourceType || 'AUTHOR',floor:edge?.learnedAtMsg ?? fact.messageId,
            factId:fact.id,quote});
    }
    return rows.sort((a,b) => a.floor-b.floor);
}

// An editor may change just the dialogue, leaving the embedded JSON intact.
// Keep the old delta fingerprint compatible and revisit only relevant edits.
export function hasIdentityEvidence(graph,event,payload,prose) {
    return Boolean(event.identityNotes?.length || event.segmentIds?.some(id=>graph.events.get(id)?.identityNotes?.length) ||
        Object.keys(payload.aliases || {}).length || /我叫|我的名字是|我名叫|在下名叫|我是|自称|人称/u.test(prose) ||
        (Array.isArray(payload.facts) && payload.facts.some(f=>cue.test(f?.content))));
}

export function identityNotes(prose, participants) {
    if (typeof prose !== 'string' || !prose || !participants?.length) return [];
    const rows = [];
    for (const match of prose.matchAll(/(?:^|[。！？\n”」])\s*([\p{L}·]{2,24}?)(?:说|回答|自我介绍|开口|道|说道|自称|答道|介绍自己)(?:道)?[：:,，]?[“「"]?(?:我叫|我的名字是|我名叫|在下名叫|我是|人称|我的代号是)([\p{L}·]{2,16})(?=[，。！!”」"\n]|$)/gu)) {
        const [,speaker,value] = match;
        if (!participants.includes(speaker) || !nameLike(value) || /^不|^没|^说|^来|^想/u.test(value)) continue;
        rows.push({speaker,value,quote:match[0].replace(/^[。！？\n”」]/u,'').trim()});
    }
    for (const match of prose.matchAll(/(?:^|[。！？\n”」])\s*([\p{L}·]{2,24}?)自称(?:是|叫|名叫|为)?([\p{L}·]{2,16})(?=[，。！!”」"\n]|$)/gu)) {
        const [,speaker,value] = match;
        if (participants.includes(speaker) && !/^我|^不|^没/u.test(value))
            rows.push({speaker,value,quote:match[0].replace(/^[。！？\n”」]/u,'').trim()});
    }
    return rows;
}

// A receipt without world facts can still be the speaker's introduction.
// Require a literal first-person statement or an exact, named field claim
// before filling a missing tracking list. Never infer a grant from it.
export function recordIntroductions(graph,event,prose,item) {
    if (!prose || !event || event.backfill?.book) return;
    const notes=identityNotes(prose,event.participants);
    if (notes.length) event.identityNotes=notes;
    for (const id of event.participants || []) {
        if (!nameLike(id) || graph.isPersonaReference(id) || graph.isContextualAlias(id) || graph.findExcludedNpc(id)) continue;
        if (item.event.trackedNpcs?.length && !item.event.trackedNpcs.includes(id)) continue;
        if (notes.some(note=>note.speaker===id) ||
            item.roleStates?.some?.(r=>r?.npcId===id && typeof r.content==='string' && r.content.startsWith(id) && prose.includes(r.content)) ||
            item.profilePatches?.some?.(r=>(r?.npc || r?.npcId || r?.name)===id && typeof r.quote==='string' && r.quote.includes(id) && prose.includes(r.quote))) {
            graph.ensureNpc(id);
        }
    }
}

export function identityTimeline(graph,id,floor = Infinity,read = null) {
    const rows = [];
    let first;
    for (const ev of graph.events.values()) {
        if (ev.messageId > floor || !ev.participants?.includes(id) || ev.npcRepair || ev.backfill?.book ||
            graph.isEventSourceDeleted(ev)) continue;
        if (!first || ev.messageId < first.messageId) first = ev;
        for (const note of Array.isArray(ev.identityNotes) ? ev.identityNotes : []) {
            if (note?.speaker === id && nameLike(note.value) && typeof note.quote==='string' && note.quote.includes(note.value)) rows.push({label:'自述',value:note.value,floor:ev.messageId,quote:note.quote});
        }
    }
    if (first) {
        const f = [...(graph.factsByFloor.get(first.messageId)||[])].map(fid=>graph.facts.get(fid))
            .find(f=>f?.eventId === first.id && f.content.includes(id) && !f.sourceDeleted);
        const prose=read?.(first) || '';
        const line=prose.split(/[。！？\n]/u).find(s=>s.includes(id) && s.length<=160);
        rows.push({label:'首次登场',floor:first.messageId,value:id,quote:line?.trim() || f?.identityQuote || f?.anchor || '',...(f && {factId:f.id})});
    }
    for (const link of identityLinks(graph,'',floor,id)) {
        const fact=graph.facts.get(link.factId);
        const seen=[], heard=[];
        for (const [viewer,edges] of graph.knowledgeEdges) {
            if (!edges.has(link.factId) || !graph.npcs.has(viewer)) continue;
            const edge=identityEvidence(graph,viewer,fact,link.mask,link.name,floor);
            if (edge) (direct(edge.sourceType) ? seen : heard).push(viewer);
        }
        const value=[link.mask+' → '+link.name];
        if (seen.length) value.push('亲历 '+seen.join('、'));
        if (heard.length) value.push('听转述 '+heard.join('、'));
        rows.push({label:'身份揭晓',value:value.join(' · '),floor:link.floor,quote:fact.identityQuote || link.quote,factId:link.factId});
    }
    return rows.sort((a,b)=>a.floor-b.floor);
}
