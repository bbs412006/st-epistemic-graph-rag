import {valueFilter} from './fact_value.js';
// Scene constraints can affect evidence without becoming a second event.
// Match the whole statement, never the negative clause of a larger event.
const absence = /^([\p{L}·、]{2,32}?)(?:当时|此时|早就|早已|已经|已)?(?:都|均|还|仍)?(?:离场|离开|不在场|在外地|不在现场)(?:了)?(?:[，,](?:也?没人告诉|无人告知)(?:他|她|对方)们?)?$/u;
const ignorance = /^([\p{L}·、]{2,28}?)(?:对此事?|当时|仍然|至今)?(?:都|均|仍|尚|还|毫|并)?(?:不知情|一无所知|没有[看听]到(?:这(?:一切|句话)|那句话|[\p{L}·]{2,20}说的[这那]句话)?|未曾在场)$/u;
const denial = /^([\p{L}·]{2,8}?)(?:摇头|摇了摇头)?(?:说|回答|答道)[：:]?“我(?:不清楚|不知道)[\p{L}]{0,25}(?:在哪里|在哪儿|在哪|是谁|何处)[。.]?”$/u;
const scenery = /^(?:窗外|窗边|街上|路边|夜空|天边|海面|远处|河面|湖面|水面|山间|岸边)?(?:微风|晚风|灯光|月光|阳光|夜色|小雨|雨丝|落日|浪花|海浪|树影|余晖|白云|夕阳|薄雾|星光|风声|雨声|潮水|雾气|霓虹|几滴小雨)(?:轻轻|缓缓|静静|微微|渐渐)?(?:吹过|拂过|映在|洒在|落在|吹拂|飘过|闪烁|摇曳|闪动|泛起|摇动|亮起|升起|拍打|散去|渐深|笼罩)(?:了)?(?:水面上?|河面上?|海面上?|湖面上?|窗台上?|窗外|窗前|树梢|街道|街角|屋顶|路面|礁石|岸边|港口|码头|天空|四周|远山|大地|夜空|微光|涟漪|波纹|树叶|一阵|几下)?$/u;
const repeatedGesture = /^([\p{L}·]{2,8}?)(?:又|再次|再度|反复)(?:轻轻|微微)?(?:摇了摇头|笑了笑|眨了眨眼|点了点头|叹了口气)$/u;
const text = value => typeof value==='string' ? value.trim().replace(/[。.!！]$/u,'') : '';
const list = xs => Array.isArray(xs) ? xs : [];
const protectedRow = f => f.isSecret || f.isCore || f.core || f.manual || f.authorOriginalContent ||
    f.authorRevoked?.length || f.subtle || f.requiresAbilities?.length || f.inferenceTarget ||
    f.narrative || f.supersedesFactId || f.supersededBy || f.evidenceIssue || f.narratorChoice ||
    f.narratorBackground || f.worldVerified || f.personaAction || f.roleChange ||
    ['core','high','milestone'].includes(f.importance);

const landscape = /^(?:窗边|窗外|天边|海面|河面|水面|湖面|天空|山间)(?:轻轻|缓缓|渐渐)?(?:飘过|泛起|升起|落下)(?:几滴|几朵|层层|一阵|一片)?(?:小雨|雨丝|白云|微光|涟漪|波纹|薄雾)$/u;
function subjects(match, fact) {
    if (!match) return false;
    const ids=list(fact.entities);
    return match[1].split(/[和与、及]/u).every(name=>name && (ids.length ? ids.includes(name) :
        /^(?:他|她|大家|众人|[\p{L}·]{2,4})$/u.test(name) && !/拿|带|举|偷|跑|跟|走|挟|救|被|逃|要求|拒绝|让|说|称|却|但|着|的/u.test(name)));
}

export function sceneOnly(fact) {
    if (!fact || protectedRow(fact)) return false;
    const s=text(fact.content);
    if (!s || s.length>90 || /假如|如果|似乎|可能|谎|欺骗|佯装|假装|隐瞒|故意|突然|从此|永远|永不|永久|再也|彻底|被迫|负伤|离家|擅自|决定|逃跑|诀别|告别|宣告|答应|拒绝|辞职|要求|承诺|伤心|无奈|驱逐|不能|无法|不愿|确认|发现|证实|约定|移交|告诉了|袭击|失踪|去世|死亡|发生|导致|原来/u.test(s)) return false;
    const absent=absence.exec(s);
    if (subjects(absent,fact)) return !fact.state || (absent[1].split(/[和与、及]/u).includes(fact.state.entity) && /^(?:位置|所在|所在地|location)$/u.test(fact.state.field) &&
        /^(?:已经|已)?(?:离场|离开|不在场|在外地|外地|不在现场)$/u.test(fact.state.value));
    if (fact.state) return false;
    return subjects(ignorance.exec(s),fact) || subjects(denial.exec(s),fact) || subjects(repeatedGesture.exec(s),fact) ||
        s.split(/[，,]/u).every(part=>scenery.test(part) || landscape.test(part));
}

export function routeSceneFacts(payload,prose,{archive=false,decisions,source=prose,previous}={}) {
    payload=valueFilter(payload,source,{archive,decisions,previous});
    const facts=payload?.facts;
    if (!Array.isArray(facts) || !facts.length || typeof prose!=='string' || !prose ||
        payload.partialDelta || payload.incompleteExtraction || payload._rejectedFactCount || payload.unboundThreads) return payload;
    // Most replies have no candidates. Avoid rescanning the entire body or
    // collecting cross-references on the normal path.
    if (!facts.some(sceneOnly)) return payload;
    const refs=new Set();
    for (const row of [...list(payload.grants),...list(payload.personaGrants),...list(payload.beliefs),
        ...list(payload.commitments),...list(payload.narrative),...facts]) {
        for (const ref of [row?.factId,row?.supersedesFactId,row?.key,...list(row?.basisFactIds)]) {
            if (ref!=null) refs.add(String(ref).trim().replace(/^(?:#|id=)/,''));
        }
    }
    // Some summaries expand "X did not hear." into "X did not hear
    // what Y said." Only accept the same standalone negative in the body.
    const body=archive ? prose.replace(/^[^\s：:]{1,24}[：:](?![“「『])/u,'') : prose;
    const sentences=new Set(Array.from(body.matchAll(/[^。！!?\n？]+(?:[。！!?\n？][”」』]?)?/gu),m=>text(m[0])));
    const supported=f=>{
        const content=text(f.content);
        if (sentences.has(content)) return true;
        const prefix=ignorance.exec(content)?.[1];
        return prefix && ['没有听到','没有看到'].some(verb=>content.startsWith(prefix+verb) && sentences.has(prefix+verb));
    };
    const left=new Set();
    const deception=/谎|假装|佯装|装作|隐瞒|欺骗|故意骗/u.test(prose);
    const decision=/答应|拒绝|同意|约定|接受|请求|承诺|表决|暗号|信号|确认|同不同意|[？?]/u.test(prose);
    const keep=facts.filter(f=>{
        const id=String(f?.id ?? '').trim();
        if (!id || refs.has(id) || !sceneOnly(f) || !supported(f) ||
            (deception && denial.test(text(f.content))) || (archive && !f.quote) || (f.quote && !prose.includes(f.quote))) return true;
        if (decision && repeatedGesture.test(text(f.content))) return true;
        const absent=absence.exec(text(f.content));
        if (absent) {
            if (/回来|返回|折返|回到|又出现|重新进/u.test(prose)) return true;
            const ids=list(payload.present ?? payload.participants);
            for (const npc of ids) {
                if (absent[1].split(/[和与、及]/u).includes(npc) && !list(payload.grants).some(g=>g?.npcId===npc))
                    left.add(npc);
            }
        }
        return false;
    });
    if (keep.length===facts.length) return payload;
    const result={...payload,facts:keep};
    if (left.size) for (const field of ['present','participants']) {
        if (Array.isArray(payload[field])) result[field]=payload[field].filter(n=>!left.has(n));
    }
    if (!keep.length && !list(payload.grants).length && !list(payload.commitments).length &&
        !payload._rejectedFactCount && !payload.unboundThreads) result.noNewFacts=true;
    return result;
}
