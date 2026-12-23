// Decide what merits a memory independently of who may know it. A model's
// low ranking is only a hint. A protected reference is never a throwaway.
import {normalizeFactImportance} from './graph_primitives.js';

export const valueRule='按变化记忆。逐人问：以后忘了这件事，会影响判断、关系、行动或剧情吗？保留新知、决定、约定、状态与物品变化、稳定偏好、重要共同经历和线索。连续动作合为结果，原句作证。抬手、喝水、拆信等过渡动作不单列，表决、下药等有后果时保留。读信得知明天开会，只记读者从信中得知的通知，旁人不知信中内容。重提不重复，变化另记。importance 用 milestone 重大转折、high 关键、normal 有用。纯琐事省略，允许零条。';
const rows=v=>Array.isArray(v)?v:[];
const normalize=x=>typeof x==='string'?x.trim().replace(/[\s。！!.]+$/u,''):'';
const key=x=>String(x??'').trim().replace(/^(?:#|id=)/u,'');
const modes=new Set(['ACTOR','WITNESS']);

export function protectedMemory(f) {
    if (!f || typeof f.content!=='string' || f.manual || f.authorOriginalContent || f.authorRevoked?.length ||
        f.authorTags || f.isSecret || f.isCore || f.core || f.state || f.isEpisode || f.consolidatedInto ||
        f.childFactIds?.length || f.requiresAbilities?.length || f.subtle || f.inferenceTarget || f.isFalseRumor ||
        f.narrative || f.supersedesFactId || f.supersededBy || f.personaAction || f.roleChange || f.sheetProof ||
        f.narratorChoice || f.narratorBackground || f.worldVerified || f.evidenceIssue || f.identityQuote!=null ||
        f.sourceDeleted || f.qualityKeep || f.importance==='core') return true;
    const rank=normalizeFactImportance(f.importance);
    return rank==='high' || rank==='milestone';
}
export function directMemory(g) {
    return !!g && modes.has(g.sourceType) && !g.distortedContent && !g.sourceNpc && !g.basisFactIds?.length &&
        !g.noticedCue && !g.remote && !g.manual && !g.conflictRumor && !g.forgotten && !g.history?.length &&
        !g.learnedTriggers?.length && g.confidence!==0;
}

// Only match complete, ordinary actions. Anything extra (what the gesture
// meant, what was in the glass, etc.) belongs to the semantic extractor.
const move=/^(?:抬(?:了抬|起了?|了(?:一?下)?)?(?:左|右)?手|举(?:了举|起了?|了)?(?:左|右)?手|放下了?(?:左|右)?手|点了?点头|点头|摇了?摇头|眨了?眨眼(?:睛)?|笑了笑|叹了口气|伸了个懒腰|揉了揉眼睛|坐下了?|站起身来?|起身|转过身|整理了?一下衣领)$/u;
const drink=/^(?:(?:端起|拿起|放下)了?(?:手[里中]的)?(?:水杯|茶杯|杯子)|(?:喝|抿|啜)了?(?:几口|一小口|一?口|两口|一点|一杯|半杯)?(?:白开水|温水|水|茶水|茶|咖啡))$/u;
const paper=/^(?:拿起|捡起|拆开|展开|打开|翻开|抽出|取出|看了看|看完|读完|读|看)了?(?:那|这|一)?(?:封|张|份)?(?:信封|信纸|信件|信|通知书|通知单)$/u;
const screen=/^(?:拿起|打开|取出|解锁|放下)了?(?:自己的)?手机$/u;
const light=/^(?:轻轻|微微|缓缓|随手|顺手|低头|又|再次|再度|反复|随后|接着|然后|再|便|略微|慢慢|稍稍|随即|抬手){0,4}/u;
const self=/^(?:我|你|您|他|她|自己|\{\{?user\}?\})/iu;
const highStakes=/暗号|手势|信号|示意|表决|赞成|反对|投票|起誓|宣誓|求婚|结婚|承诺|约定|答应|同意|默认|拒绝|是否|愿意|威胁|要挟|阻止|救命|生死|第一次|首次|再也|从此|习惯|一向|偏好|喜欢|讨厌|过敏|戒掉|故意|伪装|假装|说谎|试探|掩饰|隐瞒|线索|暗示|秘密|异常|奇怪|可疑|突然|病情|受伤|失血|伤口|发抖|颤抖|疼痛|骨折|无力|瘫痪|康复|痊愈|瘀青|血迹|指纹|证据|伏笔/u;
const drinkRisk=/毒|药|昏|晕|呕吐|腹痛|昏迷|下料|加料|动了手脚|致命|最后|仅剩|只剩|断水|缺水|限量|脱水|手术|医生|医嘱|禁食|禁水|严禁|不能喝|不许喝|不准喝|别喝|不可饮|来历不明|解渴救|倒地|窒息|失去意识|失去知觉|掺|迷香|异味|苦味|苦涩|味道异常|不适|灼烧|中招|倒下/u;
const paperRisk=/密封|封蜡|火漆|私拆|拆封|偷看|撕毁|烧毁|销毁|藏匿|藏起|上锁|遗书|情书|赃物|易手|保管|捡到|收到|交给|送给|遗失|丢失|转交|署名|破损|证物/u;
const outcome=/得知|获悉|知道了|读到|看到了?|看见|写着|信中|信上|内容为|通知[他她你我]|收到消息|发现|确认|了解到|得到了消息/u;
// The preceding input can veto a deletion (e.g. a vote or a drugged
// glass). Its text never supplies evidence, nominates owners or goes to
// the quality service.
export function responseAtRisk(previous) {
    const text=previous?.is_user && !previous.is_system && previous.mes;
    return typeof text==='string' && (highStakes.test(text) || drinkRisk.test(text) ||
        paperRisk.test(text) || /[？?]|举手|点头|摇头|喝下|喝掉|暗示|竞价|手势/u.test(text));
}
const conditional=/假如|如果|要是|似乎|可能|准备|打算|要求|命令|拒绝|没有|并未|否认|险些|差点|想象|梦见|回忆|以为|据说|听说|本想|不曾|却|但是|然而|因此|导致|结果|从而|因为/u;

function predicate(value,names) {
    const name=names.find(n=>value.startsWith(n));
    return name?value.slice(name.length):value.replace(self,'');
}
function movement(text,names) {
    let value=normalize(text);
    if (!value || value.length>54) return '';
    value=predicate(value,names);
    const stem=value.replace(light,'');
    if (move.test(stem) || move.test(value)) return 'gesture';
    if (drink.test(stem)) return 'drink';
    if (paper.test(stem)) return 'letter';
    if (screen.test(stem)) return 'phone';
    return '';
}
const cleanNames=names=>[...new Set(names.filter(n=>typeof n==='string' && n.length<50 && n.trim()))].sort((a,b)=>b.length-a.length);


// The source must actually contain the standalone act. Avoid turning a
// misleading short paraphrase into a valid no-new-facts receipt.
export function routineKind(f,prose,owners=[],proofs=[],archive=false) {
    if (!prose || protectedMemory(f)) return '';
    const names=cleanNames(owners);
    const kind=movement(f.content,names);
    if (!kind || (archive && !normalize(f.quote))) return '';
    const quotes=[f.quote,...proofs].filter(Boolean);
    if (quotes.some(q=>typeof q!=='string' || !prose.includes(q.trim()) || q.length>180)) return '';
    const candidates=quotes.length ? quotes : [f.content];
    for (const quote of candidates) {
        let part=normalize(quote);
        if (!part) return '';
        // Numbered evidence often covers several comma-separated actions.
        // Narrow it only to an exact predicate, never a partial sentence
        // such as "喝了水后昏倒". Keep the original evidence on the result.
        const whole=prose.indexOf(part);
        if (whole<0 || prose.lastIndexOf(part)!==whole) return '';
        let at=whole;
        if (movement(part,names)!==kind) {
            const verb=predicate(normalize(f.content),names);
            const matches=part.split(/[，,；;]/u).map(v=>v.trim()).filter(v=>
                movement(v,names)===kind && predicate(v,names)===verb);
            if (matches.length!==1)return '';
            at+=part.indexOf(matches[0]);
            part=matches[0];
        }
        const before=prose.slice(Math.max(0,at-150),at);
        const after=prose.slice(at+part.length,at+part.length+150);
        // Account for a cropped quote with its subject immediately before it.
        const lead=before.split(/[。！？!?；;\n，,]/u).at(-1).trim();
        if (lead && !names.includes(lead) && !/^(?:我|你|您|他|她)$/u.test(lead)) return '';
        if (after && !/^[，,。！!；;\n\s]/u.test(after)) return '';
        const context=before+part+after;
        if (highStakes.test(context) || conditional.test(before.slice(-14)+after.slice(0,16)) ||
            (kind==='gesture' && /[？?]|举手发言|举牌|拍卖|竞价|打断|制止|点头为|摇头为/u.test(context)) ||
            (kind==='drink' && drinkRisk.test(prose)) ||
            ((kind==='letter' || kind==='phone') && paperRisk.test(context))) return '';
    }
    return kind;
}

function references(packet) {
    const keep=new Set();
    const protect=x=>{if (x!=null) keep.add(key(x));};
    for (const row of [...rows(packet.facts),...rows(packet.beliefs),...rows(packet.commitments),...rows(packet.narrative),
        ...rows(packet.relations),...rows(packet.profilePatches),...rows(packet.operations)]) {
        protect(row?.factId);
        protect(row?.supersedesFactId);
        protect(row?.narrative?.key);
        protect(row?.key);
        for (const id of [...rows(row?.basisFactIds),...rows(row?.factIds)]) protect(id);
    }
    for(const grant of [...rows(packet.grants),...rows(packet.personaGrants)]) {
        if (!directMemory(grant)) protect(grant?.factId);
        for (const id of rows(grant?.basisFactIds)) protect(id);
    }
    return keep;
}

export function valueFilter(packet,prose,{archive=false,decisions,previous}={}) {
    const facts=packet?.facts;
    if (!Array.isArray(facts) || !facts.length || !prose || responseAtRisk(previous) || packet.partialDelta || packet.incompleteExtraction ||
        packet.unboundThreads || packet._rejectedFactCount || packet.operations?.length ||
        [packet.grants,packet.personaGrants].some(a=>a!=null&&!Array.isArray(a))) return packet;
    const keep=references(packet),omitted=new Set(),byFact=new Map(),ids=new Set();
    const original=[...rows(packet.grants),...rows(packet.personaGrants)];
    for (const g of original) {
        const id=key(g?.factId);
        if (!byFact.has(id)) byFact.set(id,[]);
        byFact.get(id).push(g);
    }
    for (const f of facts) {
        const id=key(f?.id);
        if (!id || ids.has(id)) keep.add(id);
        ids.add(id);
    }
    const roster=cleanNames([...rows(packet.present),...rows(packet.participants),...rows(packet.earlierPresent),...rows(packet.trackedNpcs)]);
    for (const f of facts) {
        const id=key(f?.id);
        if (keep.has(id))continue;
        const grants=byFact.get(id)||[];
        const owners=cleanNames(grants.map(g=>g.npcId));
        const kind=routineKind(f,prose,[...owners,...roster],grants.map(g=>g.quote),archive);
        if(!kind)continue;
        let into;
        if(kind==='letter'||kind==='phone') {
            // A process step may be significant by itself. Only fold it
            // into a verified outcome with the same readers, never pass the
            // outcome to somebody who saw only the envelope.
            const anchor=normalize(f.quote||f.content);
            const at=prose.indexOf(anchor);
            const next=facts.find(other=>{
                if (!other || other===f || !other.id || !outcome.test(other.content) ||
                    (kind==='letter' ? !/信|通知/u.test(other.content) : !/消息|短信|手机|微信|通知/u.test(other.content)))return false;
                const end=normalize(other.quote || other.content);
                const pos=prose.indexOf(end);
                const people=byFact.get(key(other.id))||[];
                return end && pos>=at && pos-at<=180 && owners.length>0 &&
                    grants.every(g=>g.npcId && people.some(p=>p.npcId===g.npcId && directMemory(p)));
            });
            if (!next) continue;
            into=next.id;
        }
        omitted.add(id);
        decisions?.set(f,{kind,into});
    }
    if (!omitted.size) return packet;
    const filtered={...packet,facts:facts.filter(f=>!omitted.has(key(f?.id)))};
    for (const k of ['grants','personaGrants']) if (packet[k]) filtered[k]=packet[k].filter(g=>!omitted.has(key(g?.factId)));
    if (!filtered.facts.length && !filtered.grants?.length && !filtered.personaGrants?.length && !filtered.commitments?.length) {
        filtered.noNewFacts=true;
        filtered.grants??=[];
    }
    return filtered;
}

export const filterReason=decision=>decision?.into?'连续动作已合并到同一角色获知的结果':
    decision?'琐碎动作已过滤，没有独立信息变化':'仅作场景或在场约束，不单独建记忆';
