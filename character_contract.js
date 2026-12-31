// Haro runtime · Shared instructions and compact, source-aware roster selection.
export const beliefRule = '- 可选 beliefs:[{npcId,factId,targetNpcId,stance,evidence}]。只在正文明确写出本人对他人知情的判断时记录，stance=knows|unaware|pretending|unsure。evidence 原句须含双方姓名和事物。判断可错，禁止据此授权。';

export function characterRules({archive=false,allowBeliefs=true}={}) {
    return [
        archive ? '以下人物变化仅从各自的原始助手正文提取，按来源单列，禁用归档摘要、其他片段和索引前缀作证。' : '',
        '逐场核对每个动作和实际接收者。同一交接共用事实，逐人引用。看到容器不等于目睹藏入或知道内容。自述只证明说过，面具揭晓用独立秘密事实附原句和双方称呼，仅授实际获知者，假名不写进全局 aliases。',
        '人物变化只记一次。身份、职业、势力、伤势等持久变化附 facts[].state={entity,field,value} 和具名原句。物品以物名为 entity，持有人、所有者和存放位置分别更新。',
        '可选 relations:[{from,to,kind,stance,polarity,trust,addressAs,note,evidence,factId}]。kind 据剧情自由概括(可·复合)，polarity 取 intimate|positive|reverent|neutral|ambivalent|estranged|tense|fearful|hostile，addressAs 填特定称呼(1~16字)，均据 evidence 原句，禁脑补泄密，无据省略。',
        allowBeliefs ? beliefRule : '',
    ].filter(Boolean).join('\n');
}

// Never attach a hidden name to a cover identity in the roster itself.
export function characterRoster(graph, text, floor, present, limit) {
    if (!graph?.npcs?.size || !Number.isSafeInteger(limit) || limit < 1) return [];
    if (!Number.isSafeInteger(floor)) floor=0;
    const source=String(text || '').toLowerCase();
    const current=new Set(present || []), recent=new Map();
    for (let i=floor-1; i>=0 && i>=floor-24; i--) {
        for (const id of graph.messagePresence?.get(i) || []) if (!recent.has(id)) recent.set(id,i);
    }
    const blocked=new Set();
    // Later revelations can only suppress a name during historical repair, never add one.
    for (const link of graph.identityLinks?.('',Infinity) || []) {
        for(const name of [link.mask,link.name]) {
            if (name && !source.includes(name.toLowerCase())) blocked.add(name);
        }
    }
    const candidates=[];
    for(const id of graph.npcs.keys()) {
        if (graph.isNpcArchived?.(id) || graph.excludedNpcs?.has(id) || blocked.has(id) ||
            typeof id!=='string' || !id.trim() || id.length>80 || /[<>{}\r\n]/u.test(id)) continue;
        const offset=source.lastIndexOf(id.toLowerCase());
        const protagHit = offset < 0 && graph.isProtagonistId?.(id) && /(?:你(?!们)|\byou\b)/iu.test(source);
        const tier=offset>=0 ? 3 : (current.has(id) || protagHit) ? 2 : recent.has(id) ? 1 : 0;
        candidates.push({id,tier,offset,last:recent.get(id)??-1});
    }
    candidates.sort((a,b)=>b.tier-a.tier || b.offset-a.offset || b.last-a.last);
    const selected=[];
    let remaining=limit*12;
    for (const {id} of candidates) {
        if (id.length>remaining) continue;
        selected.push(id);
        remaining-=id.length;
        if (selected.length>=limit) break;
    }
    return selected;
}
