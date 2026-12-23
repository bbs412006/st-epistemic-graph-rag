// Short excerpts are often fragments of dialogue or an action with the
// subject omitted. On manual smart backfill only, let the extractor point
// to the supporting sentences. All text, names, ids and grant types come
// from our original source and decision, never from the review response.
import { findQuoteSpan } from './quote_match.js';

const direct=new Set(['ACTOR','WITNESS']);
const missingSubject=/^(?:引文未包含获知者|同场引文未覆盖该事实的内容)/u;
const unsafe=/如果|假如|假设|以为|想起|回忆|梦见|假装|似乎|希望|打算|想要|准备|听说|据说|提到|邀请|要求|命令|未曾|没有|没能|并未|不是|不能|不肯|无法|看不|听不|睡着|熟睡|昏迷|不知|不在|缺席|离场|离席|离开|走远|退场|转场|那头|另一边|与此同时|次日|翌日|第二天|偷偷|私下|独自|隐瞒|秘密|暗中|藏进|藏起|瞒着|背着|其实|心想|心里|内心|猜测|不禁想|否认|尚未|拒绝|未能|没(?!收)|差点|险些|计划|将会|可能|[?？]/u;
const perceived=/^(?:亲眼|亲耳|当场|清楚地?|刚好|也|终于|这才|随即)*(?:看见|目睹|看到|认出|听清|听见|听到|读到|看清|发现|察觉|注意到)/u;
const action=/^(?:正|又|已|已经|亲手|当场|亲自|随后|随即|低头|抬头|伸手|轻轻|缓缓|转身|笑着|弯腰|顺手)*(?:把|将(?!要|会)|接|拿|收|递|交|签|取|捡|推|拉|握|抱|按|写|读|翻|举|开|关|抽|抬|合|转|点头|点了点头|摇头|放|走|停|看|坐|站|靠|端|说|道|问|答|回|低声|轻声|开口|喊|提醒|告诉|通知|宣布|出示|展示|拆|换|穿|戴|付|买|解|挽|伸|侧身|取回|完成|加入|获得|掏|弯腰|俯身|捧|迎|扶|指|敲)/u;
const continued=/^(?:随即|随后|紧接着|接着|然后|继而|又|顺手|便|转身|低头|抬手|伸手|旋即|再|说罢|说完|两人|二人|双方|一同|一起)/u;
const dialogue=/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu;
const bare=s=>s.replace(dialogue,m=>' '.repeat(m.length));
const clean=s=>s.replace(/\{\{\s*user\s*\}\}|\{\s*user\s*\}|您(?!们)/giu,'你').replace(/[\s*~_]/gu,'');

// A re-read must still be about this particular fact. Names, a shared
// pronoun or a generic verb by themselves cannot establish that link.
function related(entry) {
    const strip=s=>{
        let value=clean(s);
        for (const n of [...entry.names,...entry.others]) value=value.replaceAll(n,' ');
        return value.replace(/(?:拿出|已经|亲手|接着|随后|然后|一起|出示|看见|听见|看到|听到|打开|递给|交给|宣布|说了|签收|拿起|放下)/gu,' ');
    };
    const subject=strip(entry.fact.content);
    const passage=strip(entry.anchor.matched);
    return [...subject.matchAll(/(?=([\p{L}\p{N}]{2}))/gu)].some(m=>passage.includes(m[1]));
}

function numbered(prose) {
    const lines=[];
    const masked=bare(prose);
    for (const m of masked.matchAll(/[^。！？!?\n；;]+[。！？!?；;]?/gu)) {
        const raw=prose.slice(m.index,m.index+m[0].length);
        const trimmed=raw.trim();
        if (!trimmed) continue;
        const start=m.index+raw.indexOf(trimmed);
        lines.push({start,end:start+trimmed.length,text:trimmed});
    }
    return lines;
}
function anchorAt(body,quote) {
    const span=findQuoteSpan(body,quote);
    if (!span || span.matched.trim().length<3 || body.lastIndexOf(span.matched)!==span.start) return null;
    return span;
}

// A model cannot prepend an unrelated name, or append a later arrival, to
// manufacture evidence. Require the subject's role at the original action.
function supportsRole(prose,lines,start,end,entry) {
    const {pair,anchor,names,others}=entry;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<1 || end>lines.length ||
        end<start || end-start>2) return '';
    const first=lines[start-1],last=lines[end-1];
    if (anchor.start<first.start || anchor.end>last.end || anchor.start>=last.end ||
        (end>start && anchor.end<=last.start)) return '';
    const quote=prose.slice(first.start,last.end);
    if (quote.length>650 || /[<>]|\n\s*\n/u.test(quote) || prose.indexOf(quote)!==first.start ||
        prose.lastIndexOf(quote)!==first.start || unsafe.test(quote)) return '';
    const before=clean(bare(prose.slice(first.start,anchor.start)));
    const line=clean(bare(last.text));
    const lead=clean(bare(first.text)).replace(/^(?:随后|不久后|然后|当时|接着|紧接着|就在这时)[，,]/u,'');
    const subject=names.find(name=>lead.startsWith(name) && !lead.startsWith(name+'们'));
    if (!subject || !related(entry)) return '';
    const tail=lead.slice(subject.length);
    if (pair.sourceType==='WITNESS') {
        if (start!==end || !perceived.test(tail) || !before.includes(subject) && !line.startsWith(subject)) return '';
    } else {
        if (!action.test(tail) && !/^在[^，。！？]{1,15}(?:停下|签|坐|站|拿|写|翻|看|等)/u.test(tail)) return '';
        // An adjoining name is not evidence of a shared action. Require
        // an unbroken chain for this actor alone, including the last line.
        if (others.some(n=>before.includes(n) || line.startsWith(n)) ||
            /[他她]|对方|两人|双方|二人|众人|大家|另一人|旁人|另一位|有人|听见|看到|看见|听到|发现|目睹/u.test(before)) return '';
        if (start!==end) {
            const parts=lines.slice(start,end).map(s=>clean(bare(s.text)));
            if (!parts.every(part=>continued.test(part) && action.test(part.replace(continued,'')
                .replace(/^[，,]/u,'').replace(/^(?:在|从)[^，,。！？]{1,14}?(?:上|里|前|中|边|旁)/u,'')))) return '';
        }
        if (/^(?:看见|看到|听见|听到|发现|目睹)/u.test(tail)) return '';
    }
    return quote;
}

// The plan lives in a WeakMap for one extraction. Never persist source
// paragraphs, untrusted answers or raw grant objects on an event/receipt.
export function prepareProofReview({decoded,prose,graph,personaId,forms,verify,issues,mode}) {
    if (!prose || !issues.length) return null;
    const {event,facts,epistemicGrants}=decoded;
    const floor=event.messageId;
    const lines=numbered(prose), entries=[], narration=clean(bare(prose));
    const roster=new Set([...event.participants,...(event.earlierParticipants || []),...(event.trackedNpcs || []),personaId].filter(Boolean));
    const labels=id=>[...new Set([...forms(id),...(id===personaId?(mode==='first'?['我']:['你']):[])])].filter(Boolean);
    for (const {rejected,quote,warningIndex} of issues) {
        const {pair,reason}=rejected;
        const fact=facts.find(f=>f.id===pair.factId);
        if (!missingSubject.test(reason) || !direct.has(pair.sourceType) || !pair.npcId || !fact ||
            fact.isSecret || fact.subtle || fact.requiresAbilities?.length || unsafe.test(fact.content) ||
            graph.findExcludedNpc?.(pair.npcId) || graph.isNpcArchived?.(pair.npcId) ||
            (pair.npcId!==personaId && !event.participants.includes(pair.npcId)) ||
            epistemicGrants.some(g=>g.factId===fact.id && g.npcId===pair.npcId)) continue;
        const anchor=anchorAt(prose,quote);
        const basis=anchorAt(prose,fact.quote);
        if (!anchor || !basis || (anchor.end<=basis.start || basis.end<=anchor.start)) continue;
        const line=lines.findIndex(l=>l.start<=anchor.start && l.end>=anchor.end);
        if (line<0) continue;
        const names=labels(pair.npcId);
        const others=[...roster].filter(n=>n!==pair.npcId).flatMap(labels).filter(n=>!names.includes(n) && !names.some(s=>s.includes(n)));
        if (!names.some(name=>narration.includes(name))) continue;
        entries.push({pair,fact,anchor,names,others,line:line+1,rejected,warningIndex});
    }
    if (!entries.length) return null;
    const request={floor,narrationPov:mode||undefined,protagonist:graph.npcs.get(personaId)?.name,
        lines:lines.map((s,i)=>[i+1,s.text]),
        candidates:entries.map(({pair,fact,line},i)=>({candidate:i+1,character:graph.npcs.get(pair.npcId)?.name || pair.npcId,
            sourceType:pair.sourceType,content:fact.content,eventLine:line}))};
    return {request,apply(answers,failure='') {
        const done=new Set(),removed=new Set();
        for (const [index,entry] of entries.entries()) {
            const {pair,fact,rejected,warningIndex}=entry;
            const selected=Array.isArray(answers)?answers.filter(a=>a?.candidate===index+1):[];
            const proposal=selected.length===1 ? selected[0] : null;
            const quote=proposal && supportsRole(prose,lines,proposal.from,proposal.to,entry);
            const issue=failure || (!proposal?'建图接口未给出唯一的有效引文范围':!quote?'补核原句缺少连续的行动或直接感知证据':
                verify({...pair,quote},fact));
            rejected.reviewIssue=issue || '';
            if (issue) continue;
            done.add(rejected);
            removed.add(warningIndex);
            if (!event.participants.includes(pair.npcId) && !event.earlierParticipants?.includes(pair.npcId)) event.participants.push(pair.npcId);
            if (event.trackedNpcs && !event.trackedNpcs.includes(pair.npcId)) event.trackedNpcs.push(pair.npcId);
            if (!epistemicGrants.some(g=>g.factId===fact.id && g.npcId===pair.npcId)) {
                epistemicGrants.push({npcId:pair.npcId,factId:fact.id,sourceType:pair.sourceType});
            }
        }
        if (!done.size) return;
        decoded.rechecked=decoded.rejected.filter(r=>done.has(r));
        decoded.rejected=decoded.rejected.filter(r=>!done.has(r));
        decoded.skipped-=done.size;
        decoded.skippedCount-=done.size;
        decoded.warnings=decoded.warnings.filter((_,i)=>!removed.has(i));
        const outstanding=[...new Set(decoded.rejected.map(r=>r.pair.factId))];
        if (outstanding.length) event.backfill.rejectedFactIds=outstanding;
        else delete event.backfill.rejectedFactIds;
    }};
}
