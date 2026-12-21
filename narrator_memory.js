// Attribution is a view of live facts. Never copy text into a second memory
// store: a rollback, new witness or revoked grant must take effect immediately.
export const attributionKey = text => String(text || '').normalize('NFKC').trim().replace(/[\s。.!！]+$/u, '');
const key = attributionKey;
const region = /(?:全(?:市|城|国|境|区|镇|岛|省|县|港)|各地|市区|城区|地区|王国|边境|城门|港口|码头|航线|矿山|矿区|隧道|铁[轨路]|公路|大桥|桥梁|桥面|车站|车道|机场|渡口|海峡|道路|街区|校区|园区|河道|北岸|南岸|街道|主城|城墙|要塞|城邦|议会|政府|军队|王室|皇室|联盟|商会|法院|市政厅|水库|电网|村庄|城镇|[东西南北]门|[东西南北]港)/u;
const impact = /(?:封(?:闭|锁|城|港|路|禁)|禁行|禁令|宵禁|戒严|断交|坍塌|倒塌|中断|停(?:运|航|电|水|课|业)|改道|毁坏|损毁|裂缝|被毁|断裂|撤离|通车|复航|解封|重新开放|恢复(?:通行|供应|供电|供水|运营|通航)|迁至|迁往|沦陷|陷落|易主|宣战|停战|生效|废止|解除|颁布|沦为|被占领|成立|解散|改名|战争爆发|洪水|地震|余震|决堤|瘟疫)/u;
const ongoing = /(?:即日起|自.{1,10}起|未来.{1,6}[天周月年]|持续|直至|长期|永久|全面|无限期|直到|改为|从此|不再|为期|正式|复航|解封|重新开放|恢复(?:供水|供电|通行|通航|运营)|解除宵禁)/u;
const privateOrUncertain = /(?:反悔|并不|并无|未曾|并没有|无意|不曾|也许|想象|有人说|消息称|据传|相传|谣言|听闻|声称|传言|暗示|传出|要求|考虑|如果|主张|希望|似乎|未必|或许|秘密|暗中|偷偷|私下|隐瞒|悄悄|不知情|不知晓|无人知|没有人知道|未公开|据说|听说|谣传|可能|猜测|假如|假设|即将|将于|预计|有望|拟于|暂未|尚无|未能|否认|未恢复|未解除|未复航|未解封|打算|准备|计划|尚未|并未|并非|没有|不会|取消了原定|传闻|梦见|“|”|「|」|[?？])/u;
const personal = /(?:^|[，。])(?:你|我|他|她|对方)(?:亲手|亲眼|将|把|看|听|决定|拿|收|藏|发现|答应|承诺|得知|记得|想起|告诉)/u;

// Compare only the same facility and service. The answer is computed at
// the requested floor, so a swipe, rollback or historical view needs no
// counter-record and no rewrite of the old fact.
const changes = [
    ['航运','停航|复航|恢复通航'],
    ['通行','封闭|封锁|封港|禁行|通车|恢复通行|重新开放|解封'],
    ['运营','停运|恢复运营'],['供电','停电|恢复供电'],['供水','停水|恢复供水'],
    ['宵禁','实施宵禁|实行宵禁|解除宵禁']
];
const services=new Map(changes.flatMap(([kind,values])=>values.split('|').map(value=>[value,kind])));
const noticePattern = new RegExp('^([\\p{L}\\d]{2,30}?)(?:(?:即日起|从此|已经|正式|全面|长期|永久|无限期|暂时|今日起|现已|开始|已)){0,4}('+
    [...services.keys()].join('|')+')$','u');
function service(text) {
    const match=noticePattern.exec(text);
    if (!match || !region.test(match[1])) return '';
    return match[1]+'|'+services.get(match[2]);
}

// A clue may also describe a public change. Only the literal public clause
// can reach the narrator. The thread's key and private evidence stay scoped.
function publicNotice(fact) {
    const t=key(fact.content);
    return !fact.isSecret && !fact.manual && !fact.authorOriginalContent && !fact.evidenceIssue &&
        !fact.authorRevoked?.length && !fact.subtle && !fact.inferenceTarget && !fact.requiresAbilities?.length &&
        !privateOrUncertain.test(t) && region.test(t) && ongoing.test(t) &&
        (!!service(t) || /^[\p{L}\d]{2,24}(?:即日起|从此|正式|长期|永久|全面|无限期)(?:全面|正式|停止|恢复)?(?:停航|停运|封闭|封锁|封港|禁行|通车|通航|停电|停水|停课|停业|恢复通航|恢复通行)$/u.test(t));
}

export function serviceNotice(fact) {
    return publicNotice(fact) && service(key(fact.content));
}

function classify(fact, event, named) {
    if (fact.authorRevoked?.length) return ['review', '已手动撤知情，不自动补授'];
    if (fact.evidenceIssue || event?.rejectedPairs?.some(p => p.factId === fact.id)) return ['review', '获知证据未通过核验'];
    if (fact.isSecret || fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length) {
        return ['review', fact.isSecret ? '秘密，须单独确认' : '有观察或推断条件'];
    }
    const text = fact.content || '';
    if (/(?:微风|晚风|阳光|月光|街灯|雨丝|景色|树影|灯光|夕阳|白云)/u.test(text) && !impact.test(text) &&
        !/(?:交给|收下|发现|约定|拿走|藏起|确认|透露|得知|告诉)/u.test(text)) return ['ordinary', '临时景物描写'];
    if (named || personal.test(text)) return ['review', '涉及具体人物，缺少获知依据'];
    if (region.test(text) && impact.test(text) && !privateOrUncertain.test(text)) {
        return ['world', '地区、设施或公共规则发生变化'];
    }
    if (impact.test(text) && ongoing.test(text) && !privateOrUncertain.test(text)) {
        return ['world', '存在持续影响的变化'];
    }
    return ['ordinary', '未找到持续影响或明确获知者'];
}

export function narratorChoice(fact) {
    // Old versions saved false on every fact. A literal true on a non-secret
    // is the only recoverable legacy opt-in. Reconfirm old secrets once.
    if (fact?.narratorChoice === 'off') return 'off';
    if (fact?.narratorChoice === 'pending' && fact.isSecret) return 'pending';
    if (fact?.narratorBackground !== true) return '';
    if (fact.narratorChoice === 'secret' && fact.isSecret) return 'secret';
    if (fact.isSecret) return 'pending';
    return fact.narratorChoice === 'auto' ? 'auto' : 'on';
}

export function narratorFields(fact) {
    const choice = narratorChoice(fact);
    return {
        narratorBackground: ['on','secret','auto'].includes(choice),
        ...(choice && { narratorChoice: choice }),
        ...(fact?.worldVerified === true && { worldVerified: true }),
        ...(fact?.evidenceIssue === true && { evidenceIssue: true })
    };
}

export function attributionRows(graph, floor = Infinity, { enabledOnly = false, localFloor = null } = {}) {
    const held = new Set(), covered = new Set(), coveredText = new Set();
    const localIds = localFloor !== null ? graph.factsByFloor.get(localFloor) : null;
    if (localFloor !== null && !localIds?.size) return [];
    const collect = edges => {
        if (localIds) {
            for (const id of localIds) if (edges?.has(id)) held.add(id);
            return;
        }
        for (const [id, edge] of edges || []) if (!(edge.learnedAtMsg > floor)) held.add(id);
    };
    for (const edges of graph.knowledgeEdges.values()) collect(edges);
    for (const persona of graph.personas.values()) collect(persona.knowledge);
    for (const c of graph.commitments.values()) {
        if (c.createdAtMsg > floor) continue;
        if (c.factId) covered.add(c.factId);
        if (c.content) coveredText.add(key(c.content));
    }
    const rows = new Map(), restricted = new Set(), latest = new Map();
    const names = new Set([...graph.npcs.keys(), ...[...graph.personas.values()].map(p => p.name)]);
    for (const npc of graph.npcs.values()) {
        if (npc.name) names.add(npc.name);
        for (const alias of npc.aliases || []) names.add(alias);
    }
    const labels = [...names].filter(n => typeof n === 'string' && n.length >= 2 && !/^persona:/u.test(n));
    const facts = localIds ? Array.from(localIds, id => graph.facts.get(id)).filter(Boolean) : graph.facts.values();
    for (const fact of facts) {
        if (fact.messageId > floor || fact.sourceDeleted || graph.isFactSourceDeleted(fact) ||
            graph.isSupersededAtFloor(fact, floor)) continue;
        const event = graph.events.get(fact.eventId);
        if (event?.sourceDeleted) continue;
        if (!localIds && fact.worldVerified) {
            const group=serviceNotice(fact);
            const prev=latest.get(group);
            if (group && (!prev || fact.messageId>prev.messageId || (fact.messageId===prev.messageId &&
                (fact.orderIndex??0)>(prev.orderIndex??0)))) latest.set(group,fact);
        }
        if (held.has(fact.id) || covered.has(fact.id) || (fact.narrative && !publicNotice(fact)) || graph.isPersonaFact?.(fact)) {
            coveredText.add(key(fact.content));
            continue;
        }
        // An unmarked duplicate must not turn another row's secret into a
        // public fact, even if only the duplicate carries an enabled flag.
        if (fact.isSecret) restricted.add(key(fact.content));
        if (enabledOnly && !fact.narratorBackground) continue;
        const text = key(fact.content);
        if (!text || coveredText.has(text)) continue;
        const named = fact.entities?.some(e => names.has(e)) || labels.some(name => text.includes(name));
        if (fact.narrative && named) continue;
        let [kind, reason] = classify(fact, event, named);
        const choice = narratorChoice(fact);
        const auto = choice === 'auto' && fact.worldVerified === true && kind === 'world' && ongoing.test(text) && region.test(text) && !fact.authorOriginalContent;
        const enabled = auto || choice === 'on' || choice === 'secret';
        if (enabledOnly && !enabled) continue;
        if (enabled) {
            kind = 'world';
            reason = auto ? '原楼已核实的持续公共变化' : '手动启用，仅供旁白参考';
        } else if (choice === 'pending') reason = '旧档秘密背景，重新确认后可用';
        else if (kind === 'world' && choice === 'off') reason = '已手动停用';
        const previous = rows.get(text);
        if (previous && (previous.isSecret !== Boolean(fact.isSecret) ? previous.isSecret :
            (previous.enabled !== enabled ? previous.enabled : previous.messageId > fact.messageId))) continue;
        rows.set(text, {
            id: fact.id, shortId: fact.shortId || fact.id, messageId: fact.messageId,
            orderIndex: fact.orderIndex ?? 0, timestamp: fact.timestamp || '',
            content: fact.content, isSecret: Boolean(fact.isSecret), kind, reason, enabled,
            automatic:auto, manualOff:choice==='off', canActivate: !fact.manual && !fact.authorOriginalContent && kind === 'world' && !choice && ongoing.test(text) && region.test(text)
        });
    }
    for (const text of coveredText) rows.delete(text);
    for (const [text,row] of rows) {
        if (!row.automatic) continue;
        const current=latest.get(service(text));
        if (current && current.id !== row.id) {
            if (enabledOnly) rows.delete(text);
            else Object.assign(row,{enabled:false,automatic:false,reason:'已被后续公共状态替代'});
        }
    }
    return [...rows].filter(([text, row]) => !restricted.has(text) || row.isSecret).map(([, row]) => row);
}

// Never infer a witness from a roster or an entity tag. A repair needs a whole,
// verbatim affirmative sentence with a unique, already registered actor.
export function literalActor(graph, fact, event, sentences) {
    if (fact.isSecret || fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length ||
        fact.evidenceIssue || fact.authorRevoked?.length || event.rejectedPairs?.some(p => p.factId === fact.id) ||
        fact.manual || fact.authorOriginalContent || fact.narratorChoice || fact.narratorBackground ||
        event.npcRepair || event.backfill?.book || Number.isInteger(event.segmentIndex)) return '';
    const text = key(fact.content);
    if (!sentences.has(text) || privateOrUncertain.test(text) || /[，,：:、]|据称|故意谎称|可能|并没|试图|以为|声称|其实没|并不|不曾|假装|并没有|否认|只是想/u.test(text)) return '';
    const actors = (event.participants || []).filter(id => {
        if (!graph.npcs.has(id) || graph.archivedNpcs.has(id) || graph.isPersonaReference(id)) return false;
        const name = graph.npcs.get(id).name;
        if (!name || name.length < 2 || !text.startsWith(name) || graph.resolveNpcId(name) !== id) return false;
        if (event.trackedNpcs?.length && !event.trackedNpcs.includes(id)) return false;
        return /^(?:亲手|亲自)?(?:签署了|签下了|交出了|取走了|收到了|打开了|锁上了|藏起了|买下了|写下了|交还了|归还了|拿走了|捡起了|带走了|收起了|关闭了|修好了|拆开了).{2,80}$/u.test(text.slice(name.length));
    });
    return actors.length === 1 ? actors[0] : '';
}

export function literalSentences(prose) {
    // Exclude dialogue, questions, conditional clauses and line fragments.
    return new Set(String(prose || '').replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, '…')
        .split(/[。！!；;\n]/u).map(key).filter(Boolean));
}
