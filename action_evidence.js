import { stripEndPunct } from './text_norm.js';
// Only a complete, literal solo action can restore a missing ACTOR. No
// inference from entity tags, a roster, an ambiguous alias or a paraphrase.
const uncertain = /[<>「」『』“”"'？?：:；;、]|如果|哪怕|假[设如装]|要是|以为|据说|听说|可能|推测|似乎|也许|梦|想象|打算|计划|准备|试图|明天|将要|并非|未|没|不|否认|差点|声称|让|要求|曾经|回忆|旁观|目击|目睹|看到|看见|观察|发现|听到|得知|报道|说过|看着|看别人|请求|命令|委托|谎称|别人|有人|同伴|怀疑|仿佛|希望|记得|想起|转述|被|若|请|想要|企图|险些|嘱咐/u;
const solo = /^(?:夜里|夜间|清晨|中午|下午|傍晚|晚上)?(?:独自一人|独自|亲手|亲自)(?:(?:上到|走到|来到|到达|抵达|进入)[^，,。！？\n]{1,24}[，,])?(?:(?:在|到|去|从)[^，,。！？\n]{1,28}?)?(?:(?:把|将)[^，,。！？\n]{1,24}?)?(?:买了|买下|购买了|寄出|寄走|取出|取回|取走|拿出|放入|放进|放回|藏进|藏入|藏在|藏到|藏好|锁进|存入|收起|装进|掀开|打开|归还|交付|签署)[^，,。！？\n]{1,64}(?:[，,](?:改藏|藏|放|塞|收入|锁|装|取出|从[^，,。！？\n]{1,12}取回|(?:随后|再|又)?(?:扣回|关上|合上|盖好|盖回|掩上)|(?:以|用)[^，,。！？\n]{1,6}擦(?:过|去|掉|净))[^，,。！？\n]{1,40}){0,3}$/u;
const clean = s => stripEndPunct(String(s || ''), { all: true, nfkc: true });
export function soloAction(graph, fact, name, prose) {
    if (typeof name!=='string' || name.length<2 || !fact?.content || !prose || fact.manual ||
        fact.authorRevoked?.length || fact.authorOriginalContent || fact.narratorChoice || fact.narratorBackground ||
        fact.subtle || fact.inferenceTarget || fact.requiresAbilities?.length || fact.isFalseRumor ||
        graph.findExcludedNpc(name) || graph.archivedNpcs.has(name) ||
        graph.resolveNpcId(name)!==name || graph.isContextualAlias(name)) return false;
    const text=clean(fact.content);
    if (!text.startsWith(name) || text.length>120 || uncertain.test(text) ||
        !solo.test(text.slice(name.length))) return false;
    // A second subject or an instruction embedded in a quotation cannot
    // establish this person's action. Do not join sentence fragments.
    const tail=text.slice(name.length);
    if (/[他她你我]|然后|却|但是|而是|其实|强迫|替身|或者/.test(tail)) return false;
    for (const n of graph.npcs.values()) {
        if ([n.name,...(n.aliases||[])].some(label=>label?.length>=2 &&
            (tail.includes(label) || (n.id!==name && text.startsWith(label))))) return false;
    }
    const lines=String(prose).replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu,q=>/[。！？][”」』"]$/u.test(q)?'…\n':'…')
        .split(/[。！!；;\n]/u);
    return lines.filter(line=>clean(line)===text).length===1;
}

// The statement is the fact, the listener knows just its quoted false
// version. Require both a named direction and explicit reception.
export function explicitLie(grant, fact, participants, prose) {
    if (!fact || grant.sourceType!=='HEARSAY' || !grant.quote || !grant.distortedContent ||
        !participants.includes(grant.npcId) || !participants.includes(grant.sourceNpc) ||
        grant.sourceNpc===grant.npcId || fact.subtle || fact.requiresAbilities?.length ||
        !prose.includes(grant.quote) || !grant.quote.startsWith(fact.content)) return false;
    const {sourceNpc:from,npcId:to,distortedContent:heard}=grant;
    if (typeof heard!=='string' || /[“”「」\n<>]/u.test(heard)) return false;
    const statement=from+'故意骗'+to+'说：“'+heard+'”';
    if (statement!==fact.content || String(prose).split(statement).length!==2) return false;
    const before=prose.slice(0,prose.indexOf(statement)).trimEnd();
    if (before && !/[。！？\n]$/.test(before) && !prose.slice(0,prose.indexOf(statement)).endsWith('\n')) return false;
    const reaction=grant.quote.slice(statement.length);
    return reaction.startsWith(to) && /^(?:只|确实|亲耳)?听到(?:了)?[^，,。！？\n]{0,12}[，,](?:便|并|就)?信以为真[。！]?$/u.test(reaction.slice(to.length));
}

// A separately extracted acceptance can lack its speaker even though the
// same floor already established both parties and their exact exchange.
export function acceptedPromise(graph, fact, participants, prose) {
    if (fact.isSecret || !prose.includes(fact.content) || prose.split(fact.content).length !== 2) return '';
    const senders=participants.filter(id=>fact.content.startsWith(id));
    if (senders.length!==1) return '';
    const sender=senders[0];
    for (const listener of participants) {
        if (sender===listener || !graph.npcs.has(sender) || !graph.npcs.has(listener) ||
            graph.archivedNpcs.has(sender) || graph.findExcludedNpc(sender)) continue;
        const tail=fact.content.slice(sender.length);
        if (!fact.content.startsWith(sender) || !/^(?:听完|听后)?当面(?:答应|应允)了/u.test(tail) ||
            tail.replace(/^(?:听完|听后)?当面(?:答应|应允)了/u,'').replace(/[。！]$/u,'')!==listener) continue;
        const witness=graph.knowledgeAt(listener,fact.id,fact.messageId);
        if (witness?.sourceType!=='WITNESS' || witness.distortedContent) continue;
        for (const c of graph.commitments.values()) {
            const row=c.history?.[0];
            if (row?.floor===fact.messageId && row.quote?.endsWith(fact.content) && prose.includes(row.quote) &&
                row.knowers.includes(sender) && row.knowers.includes(listener)) return sender;
        }
    }
    return '';
}
