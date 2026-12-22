// Shared by the live writer, the background extractor and verified raw backfill.
// Profiles describe people. Only independently verified events grant knowledge.
import { npcGrantVerifier } from './npc_evidence.js';
import { PROFILE_FIELDS, isGenericTitleAlias } from './graph_primitives.js';
import { uncertainRoleEvidence } from './role_engine.js';
import { findQuoteSpan, includesQuote } from './quote_match.js';

const text=v=>typeof v==='string'?v.trim():'';
const rows=v=>Array.isArray(v)?v:[];
const clean=s=>text(s).replace(/[。！!.]$/u,'');
const generic=/^(?:主角|玩家|user|assistant|system|旁白|你|我|他|她|他们|她们|路人[甲乙丙丁]?|围观群众|守卫|群众|其他人|众人|围观者|陌生人|服务员|NPC\d*)$/iu;
const doubtful=/[<>“”「」『』"'?？]|猜测|假设|想象|假装|谎称|冒充|传闻|声称|自称|未曾|昔日|以前|当初|设想|准备|似乎|疑似|传言|原本|曾任|如果|假如|不再|不是|并不|未能|尚未|没能|没有|否认|他人称|据传|可能|差点|险些|打算|计划|明天|想要|将要|即将|误以为|听说|据说/u;
const hidden=/暗中|隐藏|秘密|偷偷|私下|悄悄|无人知|不知情|瞒着|内心|暗恋|真实身份|心想|隐瞒|隐秘|暗藏|藏有|装有|内藏|暗号|带毒|下毒|伪造|私密|未公开|不为人知/u;
const action=/^(?:亲手|亲自|当场|正式|已经|刚刚)?(?:在[\p{L}\d]{2,10})?(?:收下|接过|取走|带走|领到|归还|拿到|领走|收到|交出|交还|拿走|签署|签下|买下|捡到|保管|收起|接任|就任|升任|当选|加入|签收|取得|丢失|获得|辞去|解开|修好|完成|找回|打开|拆开|取回|取出)(?:了)?[\p{L}\d·]{2,40}$/u;
const transfer=/^(?:亲手|当场|亲自)?(?:把|将)([\p{L}\d·]{2,22}?)(?:交给|交还给|递给|归还给|还给|送给)了?([\p{L}·]{2,18})$/u;
const saw=/^(?:亲眼(?:看见|看到|目睹)|亲耳(?:听到|听见)|亲手读完|亲眼读到)[\p{L}\d·]{2,50}$/u;
const uncertain=s=>uncertainRoleEvidence(s)||doubtful.test(s);
const validName=(graph,name)=>name.length>=2 && name.length<=40 && !generic.test(name) &&
    !isGenericTitleAlias(name) && !/[<>\[\]{}，。！？\n]/u.test(name) &&
    !graph?.isPersonaReference?.(name) && !graph?.findExcludedNpc?.(name) && !graph?.archivedNpcs?.has(name) &&
    !graph?.isContextualAlias?.(name);

export function profileRows(input) {
    if (Array.isArray(input)) return input.filter(p=>p && typeof p==='object');
    if (!input || typeof input!=='object') return [];
    if (typeof (input.npc ?? input.npcId ?? input.name)==='string') return [input];
    return Object.entries(input).filter(([,p])=>p && typeof p==='object').map(([npc,p])=>({...p,npc}));
}
const owner=row=>text(row.npc || row.npcId || row.name);

// Split outside dialogue, including a quoted sentence that spans multiple
// full stops. A substring inside a denial or a quoted anecdote is not proof.
function sentences(body) {
    const prose=body.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu,
        q=>/[。！？」][”」』"]$/u.test(q)?'…\n':'…');
    return prose.split(/[。！!\n]/u).map(clean).filter(s=>s && s.length<=240 && !uncertain(s));
}

function accounts(line,roster) {
    if (line.length>100 || /[，,、;；：:…]|不|没|未|若|回忆|声称|命令|请求|让|委托|试图|拒绝|被|他人|曾经|其实|谎|想起|提议|答应|承诺|约定|希望|故意骗/u.test(line) ||
        hidden.test(line)) return [];
    const names=roster.filter(n=>line.startsWith(n));
    if (names.length!==1) return [];
    const who=names[0], tail=line.slice(who.length);
    const give=transfer.exec(tail);
    if (give && who!==give[2] && roster.includes(give[2]) && !roster.some(n=>give[1].includes(n)))
        return [who,give[2]].map(npcId=>({npcId,sourceType:'ACTOR'}));
    if (saw.test(tail)) return [{npcId:who,sourceType:'WITNESS'}];
    if (roster.some(n=>tail.includes(n)) || /然后|随后|才知道|却|告诉|发现|看见|得知|听说|因为|以后|之后|前往|取消|假|意图|请|别人|有人|自己以为/u.test(tail)) return [];
    return action.test(tail) ? [{npcId:who,sourceType:'ACTOR'}] : [];
}

// Supply only literal, named actions missing from a structurally valid
// response. A partial, summary, rejected or explicitly private claim stays
// under the ordinary evidence/review rules. Never add a second fact when
// the model already supplied any facts for this scene.
export function completeEncounter(graph,payload,prose,{backfill=false,cardTitle=''}={}) {
    if (!prose || !Array.isArray(payload?.facts) || (payload.grants!=null && !Array.isArray(payload.grants)) ||
        payload.incompleteExtraction || payload.partialDelta || payload._rejectedFactCount || payload.unboundThreads) return payload;
    const present=rows(backfill ? payload.participants ?? payload.present : payload.present ?? payload.participants);
    // A model sometimes returns present:[] while clearly naming the actor
    // in the actual sentence. Recover only those with direct proof, never
    // all names in trackedNpcs or a neighbouring segment.
    const omitted=!present.length && !(backfill && Array.isArray(payload.participants));
    const candidates=omitted ? [...rows(payload.trackedNpcs),...rows(payload.grants)
        .filter(g=>g?.sourceType==='ACTOR').map(g=>g.npcId)] : present;
    const roster=[...new Set(candidates.map(text).filter(n=>n!==cardTitle && validName(graph,n)))];
    if (!roster.length) return payload;
    const lines=sentences(prose);
    const known=new Set(), repeated=new Set();
    for(const s of lines) {
        if (known.has(s)) repeated.add(s);
        known.add(s);
    }
    const facts=[...payload.facts], grants=[...rows(payload.grants)];
    const track=new Set(rows(payload.trackedNpcs));
    const proven=new Set();
    const evidence=new Map();
    const key=s=>clean(s).replace(/(接过|收下|交给|交还给|递给|收到|取走|拿走|签收|签署|接任|升任|买下|取回|领到)了/gu,'$1');
    const add=(line,who,quote)=>{
        const id=key(line);
        if (!evidence.has(id)) evidence.set(id,[]);
        evidence.get(id).push({...who,quote});
    };
    for(const s of known) {
        if (repeated.has(s)) continue;
        const roles=accounts(s,roster);
        for (const person of roles) {
            add(s,person,s);
            if (person.sourceType!=='WITNESS') continue;
            const observed=s.slice(person.npcId.length).match(/^亲眼(?:看见|看到|目睹)(.{4,64})$/u)?.[1];
            if (observed && !hidden.test(observed) && !/觉得|以为|动机|内心|实际上|原来|并非|听说|似乎|可能|企图/u.test(observed))
                add(observed,person,s);
        }
    }
    const canCreate=!facts.length && !grants.length && payload.noNewFacts===true && prose.length<=1200 &&
        !payload.commitments?.length && !payload.personaGrants?.length && !payload.beliefs?.length &&
        !hidden.test(prose) && !/[密暗谎]|私人物品|盲区|不可见/u.test(prose);
    if (canCreate) {
        for(const line of known) {
            if (repeated.has(line)) continue;
            const people=accounts(line,roster);
            if (!people.length || people.some(p=>p.sourceType!=='ACTOR')) continue;
            if (facts.length>=4) break;
            // A missing state change or transfer is durable. A casual act
            // such as opening a window does not warrant a synthetic fact.
            if (!/接任|就任|升任|当选|签署|签下|签收|交还给|递给|交给|归还给|接过|收下|找回|领到|取得|取回|丢失/u.test(line)) continue;
            facts.push({id:'local_'+facts.length,content:line,quote:line,entities:people.map(p=>p.npcId)});
        }
    }
    for(const f of facts) {
        if (!f?.id || f.isSecret || f.subtle || f.requiresAbilities?.length || f.inferenceTarget || f.isFalseRumor ||
            f.authorRevoked?.length || f.authorOriginalContent || f.manual || f.evidenceIssue ||
            f.narratorChoice || f.narratorBackground || f.sourceDeleted) continue;
        const s=clean(f.content), people=evidence.get(key(s));
        if (!people || (f.quote && !people.some(p=>p.quote===clean(f.quote))) ||
            facts.filter(x=>x?.id===f.id).length!==1) continue;
        const prior=grants.filter(g=>g && String(g.factId)===String(f.id));
        if (prior.some(g=>!['ACTOR','WITNESS'].includes(g.sourceType) || g.distortedContent || g.sourceNpc)) continue;
        for (const {npcId,sourceType,quote} of people) {
            if (people.filter(p=>p.npcId===npcId).length!==1) continue;
            const existing=prior.find(g=>g.npcId===npcId);
            if (existing && (existing.sourceType!==sourceType || clean(existing.quote)!==quote)) continue;
            if (Array.isArray(payload.trackedNpcs)) track.add(npcId);
            if (omitted && sourceType==='ACTOR' && !/离场|离开|不在场|没在场|回忆|追忆|几年前|早在|曾经|先前/u.test(prose))
                proven.add(npcId);
            if (!existing) grants.push({npcId,sourceType,factId:f.id,quote});
        }
    }
    if (Array.isArray(payload.trackedNpcs)) {
        // A partial model roster can otherwise swallow an explicitly
        // granted new owner. The normal grant verifier still has the veto.
        for (const g of grants) {
            if (roster.includes(g?.npcId) && ['ACTOR','WITNESS'].includes(g.sourceType) &&
                text(g.quote).startsWith(g.npcId) && known.has(clean(g.quote)) && !repeated.has(clean(g.quote)) &&
                facts.some(f=>f?.id===g.factId && !f?.evidenceIssue)) track.add(g.npcId);
        }
        for (const n of roster) if (lines.some(s=>s.startsWith(n) && Object.keys(descriptors(s.slice(n.length))).length))
            track.add(n);
    }
    const tracked=track.size>new Set(rows(payload.trackedNpcs)).size;
    if (!tracked && !proven.size && grants.length===rows(payload.grants).length) return payload;
    if (omitted) {
        for (let i=grants.length-1;i>=rows(payload.grants).length;i--) if (!proven.has(grants[i].npcId)) grants.splice(i,1);
        if (!proven.size) return payload;
    }
    return {...payload,facts,grants,...(tracked && {trackedNpcs:[...track]}),
        ...(proven.size && {present:[...proven]}),
        ...(facts.length>payload.facts.length && {noNewFacts:false})};
}

function descriptors(tail) {
    const patch={};
    if (/[他她你我]|有人|同伴|旁人|告知|想起|亲眼|亲耳|看着|看见|听到|面前|遇见|却|还以为|说过|后者|前者|旁边/u.test(tail)) return patch;
    for (const clause of tail.split(/[，,]/u)) {
        if (hidden.test(clause) || /不|没|未|被称|据|说|告诉|要求|自认|以为|以前|申请|曾|辞去|声称|假|打算|准备|认为/u.test(clause)) continue;
        const job=clause.match(/^(?:已经|现已|目前|现|正式|已)?(?:正式)?(?:担任|就任|接任|升任|成为|出任|受聘为|被任命为|的职业是|的身份是|是)(?:了|一名|一位|个)?([\p{L}\d·]{2,26})$/u);
        if (job && (!/^(?:是|成为)/u.test(clause) || /(?:师|医生|医师|护士|警察|捕快|探员|侦探|队长|主管|学生|学徒|助理|职员|店员|船员|研究员|管理员|科员|专员|公务员|职工|队医|负责人|馆长|船长|站长|经理|掌柜|老板|店主|店长|主任|教授|队员|会长|公主|保镖|骑士|侍卫|记者|秘书|律师|馆员|官|军人|商人|作家|人类)$/u.test(job[1])))
            patch.role=job[1];
        const looks=clause.match(/^(?:留着|留有|长着|有着|拥有|身穿|穿着|戴着|披着|的外貌是)([^，,。！？]{2,36})$/u);
        if (looks && /发|眼|瞳|疤|痣|胡须|纹身|衣|裙|制服|外套|西装|长袍|眼镜|帽子/u.test(looks[1])) patch.appearance=looks[1];
        const traits=clause.match(/^(?:性格|的性格是|为人)([\p{L}]{2,12})$/u);
        if (traits) patch.publicTraits=traits[1];
        const state=clause.match(/^(?:目前|现已|已经|已|正在)?(住院治疗|停职调查|停职休养|重伤昏迷|昏迷不醒|被捕入狱|获释出狱|失去意识|处于昏迷状态|正在休养|休养中)$/u);
        if (state) patch.status=state[1];
    }
    return patch;
}

// Read only the current source. Never put a whole story sentence into a
// public profile slot, or turn a profile into evidence for a grant.
export function applyStoryProfiles(graph,{floor,prose,roster=[],patches=[],originEvent=null,onlyEmpty=false,skip=()=>false}) {
    if (!prose || !Number.isInteger(floor)) return [];
    const proposals=profileRows(patches);
    const names=new Map();
    for(const name of new Set([...roster,...proposals.map(owner)])) {
        if (typeof name!=='string' || skip(name) || !validName(graph,name)) continue;
        const id=graph.resolveNpcId(name,{contextNpcs:roster});
        if (!id || !validName(graph,id)) continue;
        if (!graph.npcs.has(id)) {
            // An explicitly named, evidenced introduction can arrive without
            // the model's tracking list. Validate fields before registering.
            if (!onlyEmpty && proposals.some(row=>owner(row)===name && text(row.quote).startsWith(name) &&
                includesQuote(prose,text(row.quote)) && !uncertain(row.quote))) names.set(name,id);
            continue;
        }
        for (const label of [name,graph.npcs.get(id).name]) {
            if (label && graph.resolveNpcId(label)===id && validName(graph,label)) names.set(label,id);
        }
    }
    if (!names.size) return [];
    const lines=sentences(prose);
    // A plain sentence can still be a protected fact. Neither the local
    // descriptor pass nor another field of the model patch can publish it.
    const restricted=proposals.map(p=>text(p.privateTraits)).filter(Boolean);
    for (const fid of graph.factsByFloor.get(floor)||[]) {
        const fact=graph.facts.get(fid);
        if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted(fact)) continue;
        if (fact.isSecret || fact.inferenceTarget || fact.subtle || fact.requiresAbilities?.length ||
            fact.isFalseRumor || fact.authorRevoked?.length || fact.authorOriginalContent) {
            restricted.push(...[fact.content,fact.authorOriginalContent,fact.anchor,fact.state?.value].map(clean).filter(Boolean));
        }
    }
    const changes=new Map(), results=[];
    const put=(id,patch)=>{
        for(const k of Object.keys(patch)) {
            const value=patch[k];
            if (k!=='privateTraits' && (hidden.test(value) ||
                restricted.some(t=>t.includes(value) || (t.length>=2 && value.includes(t))))) delete patch[k];
        }
        if (Object.keys(patch).length) changes.set(id,{...changes.get(id),...patch});
    };
    const ambiguous=(s,id)=>[...names].some(([name,other])=>id!==other && s.includes(name));
    for (const s of lines) {
        for (const [name,id] of names) {
            if (!s.startsWith(name) || ambiguous(s,id) || /[：:…]/u.test(s)) continue;
            const tail=s.slice(name.length);
            if (/^[，,的]/u.test(tail) && !/^的(?:职业|外貌|身份|性格)是/u.test(tail)) continue;
            put(id,descriptors(tail));
        }
    }
    for (const row of proposals) {
        const name=owner(row),id=names.get(name),q=text(row.quote);
        if (!id || (!q && (originEvent || row.quote!=null)) || q.length>300 || (q && uncertain(q))) continue;
        const span=q ? findQuoteSpan(prose,q) : null;
        if (q && (!span || prose.indexOf(span.matched,span.start+1)!==-1 || !includesQuote(span.matched,name))) continue;
        // An older inline producer may omit quote. Require a unique named
        // source sentence that contains the actual value in that case.
        const matches=lines.filter(s=>s.startsWith(name) && (span ? includesQuote(s,clean(span.matched)) :
            PROFILE_FIELDS.some(k=>text(row[k]) && s.includes(text(row[k])))));
        if (matches.length!==1) continue;
        const line=matches[0];
        if (ambiguous(line,id) || /并非|不再|不曾|不是|还没|并未|转述|误以为|声称|冒充|扮演|听到|看见|以为|碰到|碰见|遇见|转告|从未|他人|误认|错认|得知|表示|要求|帮助|拜访/u.test(line)) continue;
        const fields={};
        for(const key of PROFILE_FIELDS) {
            const v=text(row[key]);
            if (!v || v.length>140 || !includesQuote(span?.matched || line,v) || v===name ||
                /[<>\n]|^(?:未知|不详|暂无|无|未提及|null|undefined)$/iu.test(v)) continue;
            if (key!=='privateTraits' && (hidden.test(line) || /[他她你我]|他人|心里|不为人知|绝口不提|保密|隐秘|窃取/u.test(line.slice(name.length)))) continue;
            if (key==='role' && !/身份|头衔|职业|任职|担任|接任|出任|就任|任命|升任|受聘|负责|主管|成为|是|现任|任教|当选|工作/u.test(line)) continue;
            fields[key]=v;
        }
        put(id,fields);
    }
    for (const [npc,patch] of changes) {
        if (onlyEmpty) {
            const p=graph.getNpcProfile(npc);
            for (const k of Object.keys(patch)) if (p[k] || p.protectedFields.includes(k)) delete patch[k];
            if (!Object.keys(patch).length) continue;
        }
        const out=graph.updateNpcProfile(npc,patch,{floor,source:'story',originEvent,onlyEmpty,allowAbilities:false});
        if (out?.changed) results.push({npc,...patch});
    }
    return results;
}

// Re-read only receipts proven to belong to the selected story. Keep the
// original fact and never promote a summary or a user turn into NPC history.
export function repairStoryRoles(graph, read, floor=null) {
    let profiles=0, grants=0;
    const wanted=new Set();
    for (const id of graph.npcs.keys()) {
        const p=graph.getNpcProfile(id);
        if (['role','appearance','publicTraits','status'].some(k=>!p[k] && !p.protectedFields.includes(k))) wanted.add(id);
    }
    const events=[...graph.events.values()].filter(e=>e && (floor==null || floor===e.messageId) &&
        e.participants?.length && !e.sourceDeleted && !e.npcRepair && !e.manual && !e.backfill?.book &&
        !e.backfill?.sourceDeleted && !e.backfill?.attemptOnly && !e.backfill?.confirmedBody && !e.segmentOf &&
        !e.segmentIds?.length && !Number.isInteger(e.segmentIndex) && !e.partialDelta && !e.incompleteExtraction &&
        !e.refusedGrantCount && !e.reviewPending && (e.floorStamp || e.backfill?.refs?.length===1));
    events.sort((a,b)=>b.messageId-a.messageId);
    for (const e of events) {
        const roster=e.participants.filter(id=>graph.npcs.has(id) && validName(graph,id) &&
            (!e.trackedNpcs?.length || e.trackedNpcs.includes(id)));
        if (!roster.length) continue;
        const facts=[];
        for (const id of graph.factsByFloor.get(e.messageId)||[]) {
            const f=graph.facts.get(id);
            if (!f || f.eventId!==e.id || f.supersededBy || graph.isFactSourceDeleted(f) ||
                e.rejectedPairs?.some(p=>p.factId===id) || e.backfill?.rejectedFactIds?.includes(id) ||
                roster.every(n=>graph.knowledgeEdges.get(n)?.has(id))) continue;
            facts.push(f);
        }
        const needProfile=roster.some(n=>wanted.has(n));
        if (!facts.length && !needProfile) continue;
        const prose=read(e);
        if (!prose) continue;
        if (needProfile && /职业|身份|接任|就任|担任|升任|成为|出任|受聘|被任命|是|留着|留有|长着|有着|拥有|身穿|穿着|戴着|披着|外貌|性格|为人|住院|停职|昏迷|入狱|出狱|失去意识|休养/u.test(prose)) {
            profiles+=applyStoryProfiles(graph,{floor:e.messageId,prose,roster,onlyEmpty:true,
                originEvent:e.backfill?e.id:null}).length;
        }
        if (!facts.length) continue;
        const patch=completeEncounter(graph,{present:roster,facts,grants:[]},prose);
        if (!patch.grants.length) continue;
        const verify=npcGrantVerifier(prose,graph,roster);
        for (const claim of patch.grants) {
            const f=graph.facts.get(claim.factId);
            if (!f || graph.knowledgeEdges.get(claim.npcId)?.has(f.id) || f.authorRevoked?.length || verify(claim,f)) continue;
            if (graph.grantKnowledge({...claim,learnedAtMsg:e.messageId,sceneId:e.id})) grants++;
        }
    }
    return {profiles,grants};
}
