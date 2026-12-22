// A topic can end only from the owner's own dated, verified account. Compute
// the end while projecting the requested branch. No extra graph writes,
// copied answers or permanent "resolved" flags have to survive withdrawals.
const proofVerb = /^(?:查明|查清|确认|证实|弄清楚|弄清|查出|发现|揭开|弄懂|亲眼看见|亲眼看到|看穿|识破)(?:了)?/u;
const achieved = /^(找回|寻回|拿回|取回|找到|寻到|追回|领回|交还|归还|送还|完成|查明|查清|解决|揭开|救出|救回|修好|修复|集齐|取得|获得|送达|找齐|抵达|解开|寻获|带回|夺回)(?:了)?/u;
const abandon = /^(?:放弃|取消|停止)(?:了)?/u;
const disclose = /^(?:主动|亲口|亲自)?(?:公开|公布|坦白|承认|披露|透露)(?:了)?/u;
const uncertain = /[<>“”「」『』"'，,、：:；;？?\n]|如果|假如|似乎|也许|可能|或许|曾经|传闻|记得|回忆|过去|假装|佯装|打算|打听|想要|没|尚未|仍未|并未|即将|将要|听说|据说|声称|谎称|假称|误以为|以为|猜测|差点|其实|仿佛|梦见|尝试|不知|不确定|但|却|希望|准备|计划|是否|尚不|还不|依然不/u;
const strip = s => s.replace(/[。！!.]$/u, '').trim();

// Compare the entire action and its object. E.g. finding a photograph of an
// envelope cannot settle a search for the envelope. Keep polarity on results.
function actionKey(text) {
    const action = text.match(achieved);
    if (!action || text.length - action[0].length < 2) return '';
    return action[1] + text.slice(action[0].length);
}

export function questionKey(text) {
    // The verified contents can contradict a prior guess. Merely
    // noticing the container does not answer what it contains.
    const contents=text.match(/^([\p{L}\d·]{2,18})(?:里面|里|中)(?:装的是|只有|是)(?:什么|[\p{L}\d·]{1,24})$/u);
    if (contents) return '内容/'+contents[1];
    return text.replace(/(?:的事|一事)$/u, '')
        .replace(/(?:确实|果然|的确)/u, '')
        .replace(/了$/u, '')
        .replace(/^有人(调包|偷换|偷走|掉包|篡改|伪造|调换|损坏)(?:了)?(.{2,30})$/u, '$2被$1')
        .replace(/^(.{2,12})(?:为何|为什么)(.{2,12})$/u, '$1$2的原因');
}

function proofKeys(phrase) {
    const keys=[];
    const answer=phrase.match(proofVerb);
    if (answer) {
        const subject=questionKey(phrase.slice(answer[0].length));
        if (subject.length>=2) keys.push('question:'+subject);
    }
    const action=actionKey(phrase);
    if (action) keys.push('task:'+action);
    const stopped=phrase.match(abandon);
    if (stopped) keys.push('task:'+phrase.slice(stopped[0].length).replace(/(?:的计划|的打算|的目标)$/u,''));
    const revealed=phrase.match(disclose);
    if (revealed) keys.push('concealment:'+phrase.slice(revealed[0].length));
    return keys;
}

export function outcomeKey(kind, aim) {
    if (aim.length < 2 || uncertain.test(aim)) return '';
    if (kind === 'question') return 'question:'+questionKey(aim);
    if (kind === 'concealment') return 'concealment:'+aim;
    if (kind === 'goal' || kind === 'motivation') return 'task:'+(actionKey(aim)||aim);
    return '';
}

export function settleTopics(graph,npcId,floor,items) {
    if (!items.length) return;
    const owner=graph.npcs.get(npcId);
    const names=[...new Set([npcId,owner?.name,...(owner?.aliases || [])])].filter(n =>
        n?.length>=2 && graph.resolveNpcId(n)===npcId && !graph.isPersonaReference?.(n));
    if (!names.length) return;
    const pending=new Map();
    let first=floor;
    for (const item of items) {
        const {key,state}=item;
        if (!key) continue;
        if (!pending.has(key)) pending.set(key,[]);
        pending.get(key).push(item);
        first=Math.min(first,state.floor);
    }
    if (!pending.size) return;
    for (const id of graph.knowledgeEdges.get(npcId)?.keys() || []) {
        const fact=graph.facts.get(id);
        if (!fact || typeof fact.content!=='string' || fact.messageId<first || fact.messageId>floor || fact.sourceDeleted ||
            fact.isFalseRumor || fact.inferenceTarget || fact.evidenceIssue || fact.authorOriginalContent ||
            graph.events.get(fact.eventId)?.backfill?.book || graph._hasExplicitFlashbackTag(fact) ||
            graph._isUnnumberedFlashback(fact)) continue;
        const content=strip(fact.content);
        const who=names.filter(n=>content.startsWith(n));
        if (who.length!==1) continue;
        const phrase=content.slice(who[0].length).trim().replace(/^(?:终于|已经|亲手|亲自|正式|当场|成功|最终|现已){1,3}/u,'');
        // A verified negative finding can settle a suspicion. A failure
        // to find the answer cannot. Match the negation only after proof.
        const confirmed=phrase.replace(/^(查明|查清|确认|证实)(了?)([\p{L}\d·]{2,22}?)(?:并没有|并未|没有|未)(被(?:调包|偷换|偷走|掉包|篡改|伪造|调换|损坏))了?$/u,'$1$2$3$4');
        if (uncertain.test(confirmed)) continue;
        for (const key of proofKeys(confirmed)) {
            if (!pending.has(key)) continue;
            const edge=graph._evidenceAt(npcId,id,floor);
            const firsthand=edge?.sourceType==='ACTOR' ||
                (edge?.sourceType==='WITNESS' && /^亲眼(?:看见|看到)/u.test(phrase));
            if (!firsthand || edge.forgotten || edge.confidence===0 || edge.distortedContent ||
                edge.learnedAtMsg!==fact.messageId) continue;
            for (const {state,until} of pending.get(key)) {
                if (edge.learnedAtMsg >= until || edge.learnedAtMsg < state.floor || (edge.learnedAtMsg===state.floor &&
                    !(fact.segmentIndex>state.segment)) || edge.learnedAtMsg >= (state.resolvedAt??Infinity)) continue;
                state.resolvedAt=edge.learnedAtMsg;
                state.resolutionFactId=id;
                state.status='resolved';
            }
        }
    }
}
