// Shared by the live writer, the background extractor and verified raw backfill.
// Profiles describe people. Only independently verified events grant knowledge.
import { handoverRefused, literalAction } from './encounter_action.js';
import { npcGrantVerifier } from './npc_evidence.js';
import { PROFILE_FIELDS, isGenericTitleAlias } from './graph_primitives.js';
import { uncertainRoleEvidence } from './role_engine.js';
import { findQuoteSpan, includesQuote } from './quote_match.js';
import { reviewTurn } from './turn_review.js';
import { restorePlayerKnowledge } from './grant_review.js';
import { stripEndPunct } from './text_norm.js';
import { EXPLICIT_RENAME_CUE_RE, normalizeSelfTitle } from './relation_evidence.js';

const text=v=>typeof v==='string'?v.trim():'';
const rows=v=>Array.isArray(v)?v:[];
const clean=s=>stripEndPunct(text(s), { all: false });
const generic=/^(?:主角|玩家|user|assistant|system|旁白|你|我|他|她|他们|她们|路人[甲乙丙丁]?|围观群众|守卫|群众|其他人|众人|围观者|陌生人|服务员|NPC\d*)$/iu;
const doubtful=/[<>“”「」『』"'?？]|猜测|假设|想象|假装|谎称|冒充|传闻|声称|自称|未曾|昔日|以前|当初|设想|准备|似乎|疑似|传言|原本|曾任|如果|假如|不再|不是|并不|未能|尚未|没能|没有|否认|他人称|据传|可能|差点|险些|打算|计划|明天|想要|将要|即将|误以为|听说|据说/u;
const hidden=/暗中|隐藏|秘密|偷偷|私下|悄悄|无人知|不知情|瞒着|内心|暗恋|真实身份|心想|隐瞒|隐秘|暗藏|藏有|装有|内藏|暗号|带毒|下毒|伪造|私密|未公开|不为人知/u;
const action=/^(?:亲手|亲自|当场|正式|已经|刚刚)?(?:在[\p{L}\d]{2,10})?(?:收下|接过|取走|带走|领到|归还|拿到|领走|收到|交出|交还|拿走|签署|签下|买下|捡到|保管|收起|接任|就任|升任|当选|加入|签收|取得|丢失|获得|辞去|解开|修好|完成|找回|打开|拆开|取回|取出)(?:了)?[\p{L}\d·]{2,40}$/u;
const saw=/^(?:亲眼(?:看见|看到|目睹)|亲耳(?:听到|听见)|亲手读完|亲眼读到)[\p{L}\d·]{2,50}$/u;
const uncertain=s=>uncertainRoleEvidence(s)||doubtful.test(s);
const validName=(graph,name)=>name.length>=2 && name.length<=40 && !generic.test(name) &&
    !isGenericTitleAlias(name) && !/[<>\[\]{}，。！？\n]/u.test(name) &&
    !graph?.findExcludedNpc?.(name) && !graph?.archivedNpcs?.has(name) &&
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

function accounts(line,roster,event) {
    if (line.length>100 || /[，,、;；：:…]|不|没|未|若|回忆|声称|命令|请求|让|委托|试图|拒绝|被|他人|曾经|其实|谎|想起|提议|答应|承诺|约定|希望|故意骗/u.test(line) ||
        hidden.test(line)) return [];
    const names=roster.filter(n=>line.startsWith(n));
    if (names.length!==1) return [];
    const who=names[0], tail=line.slice(who.length);
    if (event?.to) return [event.from,event.to].map(npcId=>({npcId,sourceType:'ACTOR'}));
    if (saw.test(tail)) return [{npcId:who,sourceType:'WITNESS'}];
    if (roster.some(n=>tail.includes(n)) || /然后|随后|才知道|却|告诉|发现|看见|得知|听说|因为|以后|之后|前往|取消|假|意图|请|别人|有人|自己以为/u.test(tail)) return [];
    return action.test(tail) ? [{npcId:who,sourceType:'ACTOR'}] : [];
}

// Supply only literal, named actions missing from a structurally valid
// response. A partial, summary, rejected or explicitly private claim stays
// under the ordinary evidence/review rules. Check each completed action
// independently, even when another event on the same floor was returned.
export function completeEncounter(graph,payload,prose,{backfill=false,cardTitle='',allowCreate=true}={}) {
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
    const explicit=new Map();
    const actionFor=s=>{
        if (!explicit.has(s)) explicit.set(s,literalAction(s,roster));
        return explicit.get(s);
    };
    const lines=sentences(prose).flatMap(s=>{
        // Split only independently affirmative, named actions. “递给…，
        // 但没有接” cannot become a completed exchange this way.
        const clauses=s.split(/[，,；;]/u).map(clean);
        return clauses.length>1 && clauses.every(actionFor) ? clauses : [s];
    });
    const key=s=>actionFor(clean(s))?.key ||
        clean(s).replace(/(接过|收下|交给|交还给|递给|收到|取走|拿走|签收|签署|接任|升任|买下|取回|领到)了/gu,'$1');
    const anchors=payload.facts.map(f=>clean(f?.quote || f?.content));
    const known=new Set(), repeated=new Set(), seen=new Set();
    for(const [i,s] of lines.entries()) {
        const k=key(s);
        // “甲递到乙手中。乙从甲手中接过。” confirms the same object
        // moving in the same direction. Retain the model's own anchor.
        const prior=lines[i-1], hand=actionFor(s);
        if (prior && hand?.to && s.startsWith(hand.to) && prior.startsWith(hand.from) &&
            actionFor(prior)?.key===k) {
            const end=prose.indexOf(prior)+prior.length, at=prose.indexOf(s);
            if (end<=at && /^[。！，,；;!\s]*$/u.test(prose.slice(end,at))) {
                if (anchors.includes(s)) { known.delete(prior); known.add(s); }
                continue;
            }
        }
        if (seen.has(k)) repeated.add(k);
        seen.add(k);
        known.add(s);
    }
    const facts=[...payload.facts], grants=[...rows(payload.grants)];
    const track=new Set(rows(payload.trackedNpcs));
    const proven=new Set();
    const evidence=new Map();
    const add=(line,who,quote)=>{
        const id=key(line);
        if (!evidence.has(id)) evidence.set(id,[]);
        evidence.get(id).push({...who,quote});
    };
    for(const s of known) {
        if (repeated.has(key(s))) continue;
        const event=actionFor(s);
        if (event?.to && handoverRefused(prose,s,event.to)) continue;
        const roles=accounts(s,roster,event);
        for (const person of roles) {
            add(s,person,s);
            if (person.sourceType!=='WITNESS') continue;
            const observed=s.slice(person.npcId.length).match(/^亲眼(?:看见|看到|目睹)(.{4,64})$/u)?.[1];
            if (observed && !hidden.test(observed) && !/觉得|以为|动机|内心|实际上|原来|并非|听说|似乎|可能|企图/u.test(observed))
                add(observed,person,s);
        }
    }
    // A missing action can be reconstructed only from its own complete
    // source. Do not improvise when a model paraphrase has no unique quote,
    // or when the original scene leaves the outcome in doubt.
    const canCreate=allowCreate && (facts.length ? facts.every((f,i)=>f?.id && text(f.content) && anchors[i] &&
        !f.authorRevoked?.length && !f.authorOriginalContent && !f.manual && !f.sourceDeleted && !f.evidenceIssue &&
        prose.includes(anchors[i])) : !grants.length && payload.noNewFacts===true) &&
        !hidden.test(prose) && !/[密暗谎]|私人物品|盲区|不可见/u.test(prose);
    if (canCreate) {
        // A dangling reference in any stream must never gain an unintended
        // target just because the generated local ID happened to match it.
        const reserved=new Set(facts.flatMap(f=>[f.id,f.supersedesFactId]).map(String));
        for (const r of [...grants,...rows(payload.personaGrants),...rows(payload.commitments),...rows(payload.beliefs),
            ...rows(payload.relations)]) {
            for (const ref of [r?.factId,...rows(r?.basisFactIds)]) reserved.add(String(ref));
        }
        const positions=anchors.map(s=>prose.indexOf(s));
        const ordered=positions.every((p,i)=>!i || p>=positions[i-1]);
        const ids=new Set(facts.map(f=>key(f.content)));
        let next=facts.length;
        for(const line of known) {
            if (facts.length>=payload.facts.length+4) break;
            const event=actionFor(line);
            if (!event || repeated.has(event.key) || ids.has(event.key) || !evidence.has(event.key)) continue;
            const people=accounts(line,roster,event);
            if (!people.length || people.some(p=>p.sourceType!=='ACTOR')) continue;
            const at=prose.indexOf(line);
            if (at<0 || prose.indexOf(line,at+1)>=0 || anchors.some(s=>s===line ||
                (!actionFor(s) && (s.includes(line) || line.includes(s))))) continue;
            // “递到唐宁手中。唐宁接过了信封。” is a single exchange.
            if (!event.to && /^(接过|收下)$/.test(event.verb) && facts.some((f,i)=>{
                const give=actionFor(clean(f.content));
                const end=positions[i]+clean(f.quote || f.content).length;
                return give?.to===event.from && give.item===event.item && end<=at &&
                    /^[。！，,；;!\s]*$/u.test(prose.slice(end,at));
            })) continue;
            let id;
            do { id='local_'+next++; } while (reserved.has(id) || graph?.facts?.has(id));
            const literal=line+(/^[。！!]$/u.test(prose[at+line.length]) ? prose[at+line.length] : '');
            const nextIndex=ordered ? positions.findIndex(p=>p>at) : -1;
            const index=nextIndex<0 ? facts.length : nextIndex;
            facts.splice(index,0,{id,content:literal,quote:literal,entities:people.map(p=>p.npcId)});
            positions.splice(index,0,at);
            ids.add(event.key);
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
                text(g.quote).startsWith(g.npcId) && known.has(clean(g.quote)) && !repeated.has(key(g.quote)) &&
                facts.some(f=>f?.id===g.factId && !f?.evidenceIssue)) track.add(g.npcId);
        }
        if (roster.some(n=>!track.has(n))) {
            for (const s of profileStatements(prose,new Map(roster.map(n=>[n,n])))) {
                if (!s.hidden && Object.keys(descriptors(s.parts.join('，'))).length) track.add(s.name);
            }
        }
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

// Only the subject's own, explicit attributes can survive surrounding
// actions. A relative's occupation or a borrowed item's description cannot.
const jobEnding=/(?:师|医生|医师|护士|警察|捕快|探员|侦探|队长|主管|学生|学徒|助理|职员|店员|船员|研究员|管理员|科员|专员|公务员|职工|队医|负责人|馆长|船长|站长|经理|掌柜|老板|店主|店长|主任|教授|队员|会长|公主|保镖|骑士|侍卫|记者|秘书|律师|馆员|官|军人|商人|作家|人类|编辑|护士长|院长|局长|校长|总裁|总监|导演|演员|教练|老板娘|艺人|顾问|理事|讲师|导师|匠|铁匠|船匠|木匠|药师|炼药师|猎人|杀手|雇佣兵|佣兵|剑客|刺客|术士|法师|修士|长老|掌门|宗主|掌柜|管家|幕僚|参谋|副官|大夫|神医|厨师|裁缝|画师|乐师|舞者|歌手|模特|主播|黑客|程序员|工程师|科学家|教授|学者|考古学家|特工|间谍|卧底|教官|裁判|法医|检察官|法官|外交官|议员|执事|神父|修女|祭司)$/u;
const assignment=/^在[\p{L}\d·]{2,22}(?:担任|兼任|出任|任职为|任)([\p{L}\d·]{2,22})$/u;
const visibleLook=/^的(?:一头|一双|一对|那头|那双|那件|一件)?((?:(?:乌黑|漆黑|黑色|银色|金色|红色|棕色|栗色|深棕色|浅棕色|柔顺|秀丽|柔软|浓密|蓬松|微卷|柔亮|乌黑的|乌黑亮丽的|黑色的|深邃的|漂亮的|天生|齐耳|齐肩|过腰)){0,3}(?:长发|短发|长卷发|卷发|碎发|秀发|黑发|银发|金发|白发|长辫|马尾辫?|眼眸|双眼|眼睛|瞳孔|灰瞳|蓝瞳|黑瞳|红瞳|金瞳|异瞳|雀斑|泪痣|疤痕|伤疤|浅疤|淡疤))(?=扎|束|垂|披|挽|散|被|随|贴|落|在|映|闪|泛|微|半|轻|已|迎|拢|$)/u;
const wearing=/^(?:身上|头上|肩上|身上正)?(?:穿着|穿了|穿上了?|身穿|身着|戴着|戴上了?|披着|披上了?|身披|换上了?|换回了?)((?:一件|一身|一条|一套|那件|一副|一顶)?[\p{L}\d]{0,23}?(?:制服|长裙|短裙|外套|西装|西服|长袍|白大褂|大褂|衬衫|衬衣|风衣|大衣|夹克|毛衣|长裤|卫衣|眼镜|墨镜|连衣裙|旗袍|便服|常服|黑衣|白衣|红衣|礼服|披风|斗篷|披肩|围巾|工装|盔甲|铠甲|甲胄|睡衣|寝衣|汉服|长衫|校服|马甲|耳环|发簪|面纱|面具|手套|帽子|礼帽))(?=走|站|坐|来到|站在|推门|出现在|从|快步|缓缓|正|$)/u;
const clauseInteractionReject = /[他她你我]|有人|同伴|旁人|告知|想起|亲眼|亲耳|看着|看见|听到|面前|遇见|却|还以为|说过|后者|前者|旁边/u;
function descriptors(tail) {
    const patch={};
    for (const rawClause of tail.split(/[，,]/u)) {
        const clause = rawClause.trim();
        if (!clause || clauseInteractionReject.test(clause)) continue;
        if (hidden.test(clause) || /不|没|未|被称|据|说|告诉|要求|自认|以为|以前|申请|曾|辞去|声称|假|打算|准备|认为/u.test(clause)) continue;
        const group=clause.match(/^(?:已经|现已|目前|现|正式|已)?(?:正式)?(?:加入了?|隶属于?|效力于|加盟|投靠|转投|改投)([\p{L}\d·]{2,26})$/u);
        if (group && !/任务|行动|讨论|对话|训练|会议|战斗|队伍中|行列|行程|游戏|阵营的/u.test(group[1]) &&
            /(?:局|队|团|院|门|宗|派|会|部|社|盟|堂|阁|帮|寨|派系|阵营|组织|势力|公司|集团|商会|分校|学校|大学|商行|王国|公国|帝国|教廷|警署|议会|协会|公会|机构)$/u.test(group[1])) patch.affiliation=group[1];
        const identity=clause.match(/^(?:的)?(?:社会身份|公开身份|身份)(?:是|为)([\p{L}\d·]{2,26})$/u);
        if (identity) {patch.identity=identity[1];continue;}
        const assigned=assignment.exec(clause);
        if (assigned && jobEnding.test(assigned[1]) && !/让|请|取代|代替|以前|曾|要求|的(?:父|母|女儿|儿子|哥哥|朋友|姐姐)/u.test(clause))
            patch.role=assigned[1];
        const job=clause.match(/^(?:已经|现已|目前|现|正式|已|后来|如今)?(?:正式)?(?:现任|担任|兼任|就任|接任|升任|调任|改任|转任|成为|出任|受聘为|被任命为|的职业是|的身份是|是)(?:了|一名|一位|个)?([\p{L}\d·]{2,26})$/u);
        if (job && (!/^(?:是|成为)/u.test(clause) || jobEnding.test(job[1]))) patch.role=job[1];
        const seen=visibleLook.exec(clause) || wearing.exec(clause);
        if (seen && !/别人的|朋友的|借来|手中|挂在|替人|手里/u.test(seen[1])) patch.appearance=seen[1];
        const looks=clause.match(/^(?:现已|已经|刚刚|刚|已|正|身上)?(?:留着|留有|长着|有着|有|拥有|身穿|身着|穿着|戴着|戴上了?|披着|披上了?|身披|换上了?|换回了?|穿上了?|的外貌是|多了一道|眉尾多了|脸上多了)([^，,。！？]{2,36})$/u);
        if (looks && /(?:发|发丝|辫子?|马尾|眼睛?|眼眸|瞳孔?|瞳|疤痕?|浅疤|淡疤|刀疤|痣|胡须|纹身|衣服?|衬衫|衬衣|裙子?|长裙|短裙|制服|外套|风衣|大衣|西装|西服|长袍|眼镜|墨镜|帽子?|礼帽|白大褂|大褂|便服|常服|黑衣|白衣|礼服|披风|斗篷|披肩|围巾|工装|盔甲|铠甲|睡衣|汉服|校服|手套|面纱|面具)$/u.test(looks[1]))
            patch.appearance=looks[1];
        const traits=clause.match(/^(?:性格|的性格是|为人)([\p{L}]{2,12})$/u);
        if (traits) patch.publicTraits=traits[1];
        const state=clause.match(/^(?:目前|现已|已经|已|正在|当下|此刻)?(住院治疗|停职调查|停职休养|重伤昏迷|昏迷不醒|被捕入狱|获释出狱|失去意识|处于昏迷状态|正在休养|休养中|被软禁|被关押|被囚禁|被通缉|潜伏中|流亡中|在逃|闭关中|神色疲惫|神情紧张|神色戒备|心情低落|情绪低落|情绪激动|焦虑不安|心事重重|松了口气|如释重负|疲惫不堪)$/u);
        if (state) patch.status=state[1];
    }
    return patch;
}

// A clause must identify its own subject. Scope uncertainty and reported
// speech to the original sentence before splitting, so that removing a
// prefix can never turn “如果，沈星是医生” into a positive observation.
const profilePrefix=/^(?:(?:翌日|次日|当天|当日|今早|今天|当晚|此时|此刻|这时|现在|目前|如今|刚刚|随后|当场|清晨|傍晚|午后|夜里|入夜后|片刻后|临走前|进门时|这一天|不久后|多年后|[一二三四五六七八九十两\d]+(?:天|年|月|日|小时)后)|(?:穿着|身穿|戴着|留着|身披|站在|坐在|走在|躺在|靠在|身处)[\p{L}\d]{1,20}的|(?:门|窗|床|柜台|吧台|码头|船|桌|走廊|办公室|病房|人群|街角|墙)(?:边|口|旁|前|后|里|中|边上|旁边|尽头|角落|那头)?的)$/u;
// Framing/epistemic words that poison the whole sentence regardless of clause.
const sentenceNotProfile=/转述|扮演|以为|转告|从未|他人|误认|错认|得知|表示|要求|谣言|流言|听闻|传言|谎话|谎言|据称|消息称|告诉|告知|认为|否认|(?<!小)说|声称|猜|假扮|伪装|装作|自述|自认|自我介绍|并非|不曾|还没|并未|往日|梦里|曾是|曾经|本来|差点|若是|倘若|只要|要么|除非|下令|命令|务必|务须|[：:…]/u;
// Interaction verbs that only disqualify the specific clause they appear in (e.g. "沈星换上黑风衣，看着林舟" keeps clause 1).
const clauseNotProfile=/听到|看见|看着|碰到|碰见|遇见|帮助|拜访/u;
const linkedSubject=/^(?:他|她)(?!们|的(?:朋友|同事|同学|姐姐|哥哥|弟弟|妹妹|母亲|父亲))/u;
const ownDescriptor=/^(?:目前|现已|现在|已经|正式|已|现|正|正在|刚刚|后来|如今)?(?:身上穿着|头上戴着|肩上披着|担任|兼任|升任|调任|改任|转任|接任|就任|成为|出任|受聘|被任命|是|负责|任职|现任|当选|任教|加入|加盟|隶属|效力于|投靠|的(?:身份|公开身份|社会身份|职业|外貌|性格)是|为人|性格|有着?|长着|留着|留有|穿着|身穿|身着|戴着|戴上|身披|披着|披上|换上|换回|穿上|处于|住院|停职|重伤|昏迷|被捕|获释|失去意识|休养|被软禁|被关押|被囚禁|被通缉|潜伏|流亡|在逃|闭关|神色|神情|心情|情绪|焦虑|心事|疲惫|松了口气|如释重负|眉尾|脸上)/u;

// A mention, or an action directed at someone else, does not establish
// who “她” refers to. Do not assume an unregistered character is absent.
const soloAction=/^(?:刚刚|轻轻|缓缓|慢慢|随后|独自|终于|也)?(?:推开了?门|推门(?:进来|进去|而入|走进来)?|走进来|走了进来|停下脚步|站起身|抬起头|点了点头|笑了笑|咬了咬牙|(?:站|坐|靠|躺)在(?:窗边|门边|门口|椅子上|沙发上|床边|桌前|柜台后))$/u;
const clearAntecedent=group=>group && !group.hidden && group.parts.every(t=>
    soloAction.test(t) || (ownDescriptor.test(t) &&
        !/[和与跟对向给]|有人|别人|旁人|朋友|同事|来人|两人|要找|让|离开|叫住|陌生|的(?:女|儿|亲|同)/u.test(t)));
const rolePredicate=/^(?:已经|目前|现已|现|已|正式|刚刚|后来|如今)?(?:正式)?(?:的(?:身份|职业|职务|头衔)是|任职|担任|兼任|接任|出任|就任|被任命|升任|调任|改任|转任|受聘|负责|成为|是|现任|任教|当选)/u;
const relativePossessiveRe=/的(?:姐姐|妹妹|母亲|父亲|女儿|哥哥|弟弟|儿子|同事|朋友|家属|丈夫|妻子|上司|下属|老板|师父)/u;

function inFieldClause(key,value,tail) {
    if (!includesQuote(tail,value)) return false;
    // Transfers and injury changes need a dedicated state and its evidence.
    if (key==='health'||key==='items') return false;
    if (relativePossessiveRe.test(tail)) return false;
    if (key==='identity') {
        if (descriptors(tail).identity===value) return true;
        return /^(?:已|已经|现|目前|正式|原本|实则)?(?:的(?:身份|公开身份|社会身份)(?:是|为)|身为|是|成为)/u.test(tail) &&
            !/不是|并非|假扮|伪装|自称|声称/u.test(tail);
    }
    if (key==='affiliation') {
        if (descriptors(tail).affiliation===value) return true;
        return /^(?:已|已经|现|目前|正式)?(?:加入|加盟|隶属于?|归属|效力于|投靠|转投|改投|任职于|供职于|出自|来自|出身)/u.test(tail) &&
            !/不是|并非|打算|准备|申请|拒绝|脱离|退出/u.test(tail);
    }
    if (key!=='role') return true;
    if (assignment.exec(tail)?.[1]===value && jobEnding.test(value) && descriptors(tail).role===value) return true;
    // “沈星是北港医生的姐姐” does not establish her own profession.
    return rolePredicate.test(tail) && (tail.endsWith(value) || tail.endsWith(value+'一职') || tail.includes(value));
}

// Group only contiguous phrases with the same explicit subject. An
// unambiguous immediately preceding named sentence may anchor one pronoun.
// The proof always comes from the original text with its real punctuation.
const TRAILING_SPEECH_RE = /[，,][^，,。！？\n]{0,28}?(?:说道?|问道?|答道?|开口道?|笑道?|叹道?|低声道?|轻声道?|冷声道?|缓声道?|沉声道?|喃喃道?|回答|开口|回应)[：:,，]?\s*…+$/u;
function profileStatements(prose, names) {
    const masked=prose.replace(/“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)/gu,
        q=>'…'.repeat(q.length-1)+(/[。！？][”」』"]$/u.test(q)?'\n':'…'));
    const out=[];
    let previous=null;
    const labels=[...names.keys()];
    const hasLabel=(hay,n)=>n==='你' ? /你(?!们)/u.test(hay) : hay.includes(n);
    const labelPos=(hay,n)=>n==='你' ? hay.search(/你(?!们)/u) : hay.indexOf(n);
    for (const m of masked.matchAll(/[^。！？!?\n\r]+[。！？!?]?/gu)) {
        const rawLine = m[0].trim();
        const line = rawLine.replace(TRAILING_SPEECH_RE, '');
        const start=m.index+m[0].indexOf(line);
        const preceding=previous && start-previous.start<=260 &&
            !/\n\s*\n/u.test(prose.slice(previous.end,start)) ? previous : null;
        previous=null;
        if (!line || line.length>240 || uncertain(line) || sentenceNotProfile.test(line)) continue;
        const subjectNames=labels.filter(n=>hasLabel(line,n));
        if (!subjectNames.length && !preceding) continue;
        const singleOwner=new Set(subjectNames.map(n=>names.get(n))).size===1;
        let group=null;
        const parts=[...line.matchAll(/[^，,；;。！!]+/gu)];
        for (const part of parts) {
            const clause=part[0].trim();
            if (!clause) continue;
            if (clauseNotProfile.test(clause)) {
                group=null;
                continue;
            }
            const matches=subjectNames.filter(n=>hasLabel(clause,n));
            const pos=start+part.index+part[0].indexOf(clause);
            if (matches.length===1) {
                const name=matches[0],at=labelPos(clause,name);
                const prefix=clause.slice(0,at).trim(),tail=clause.slice(at+name.length).trim();
                group=null;
                if ((prefix && !profilePrefix.test(prefix)) || !tail ||
                    (/^的/u.test(tail) && !/^的(?:职业|外貌|身份|公开身份|社会身份|性格)(?:是|为)/u.test(tail) && !visibleLook.test(tail)) ||
                    /[他她你我]|命令|他人|同伴|另一位|陌生人|招呼|吩咐|听见|目睹|假设/u.test(tail)) continue;
                // Include “翌日，” and similar context when there is no other
                // named subject. Never borrow another person's adjacent fields.
                group={id:names.get(name),name,start:singleOwner && parts[0]!==part &&
                    profilePrefix.test(parts[0][0].trim()) ? start : pos, parts:[],hidden:hidden.test(line)};
                if (/^(?:穿着|身穿|戴着|留着|身披)/u.test(prefix)) group.parts.push(prefix.slice(0,-1));
                out.push(group);
            } else if (matches.length>1) {
                group=null;
                continue;
            } else if (!group && part===parts[0] && preceding && linkedSubject.test(clause) &&
                ownDescriptor.test(clause.slice(1)) && !subjectNames.length) {
                group={id:preceding.id,name:preceding.name,start:preceding.start,parts:[],hidden:false,pronoun:true};
                out.push(group);
            } else if (!group || !ownDescriptor.test(clause.replace(linkedSubject,'')) ||
                (linkedSubject.test(clause) && (!singleOwner || !clearAntecedent(group)))) {
                group=null;
                continue;
            }
            const tail=matches.length ? clause.slice(labelPos(clause,group.name)+group.name.length).trim() :
                clause.replace(linkedSubject,'');
            const end=pos+clause.length;
            group.end=end+Number(/[。！!]/u.test(prose[end]||''));
            group.parts.push(tail);
            group.quote=prose.slice(group.start,group.end);
        }
        if (group && !group.pronoun && singleOwner && group.end===start+line.length && clearAntecedent(group)) {
            previous=group;
        }
    }
    return out;
}

// Read only the current source. Never put a whole story sentence into a
// public profile slot, or turn a profile into evidence for a grant.
export function applyStoryProfiles(graph,{floor,prose,roster=[],patches=[],originEvent=null,
    onlyEmpty=false,initialProfiles=null,skip=()=>false,excludeSpans=null,rejectedFactIds=null,onNewNpc=null,onSeedNpc=null}) {
    if (!prose || !Number.isInteger(floor)) return [];
    const proposals=profileRows(patches);
    const names=new Map();
    const protagonistId=graph.personaIdAtFloor?.(floor) || graph.activePersonaId || '';
    for(const rawName of new Set([...roster,...proposals.map(owner)])) {
        if (typeof rawName!=='string' || skip(rawName)) continue;
        const id=graph.resolveNpcId(rawName,{contextNpcs:roster});
        if (!id || !validName(graph,id)) continue;
        const name=validName(graph,rawName) ? rawName : (graph.npcs.get(id)?.name || id);
        if (!graph.npcs.has(id)) {
            // A model may omit the roster when providing only a profile.
            if (!onlyEmpty && (roster.includes(rawName) || proposals.some(row=>owner(row)===rawName && text(row.quote).includes(name) &&
                includesQuote(prose,text(row.quote)) && !uncertain(row.quote)))) names.set(name,id);
            continue;
        }
        for (const label of [name,graph.npcs.get(id).name]) {
            if (label && graph.resolveNpcId(label)===id && validName(graph,label)) names.set(label,id);
        }
    }
    if (protagonistId && [...names.values()].includes(protagonistId)) {
        names.set('你',protagonistId);
    }
    if (!names.size) return [];
    const hasSelfTitleProposal = proposals.some(p => text(p?.selfTitle));
    const statements=profileStatements(prose,names).filter(s=>
        !excludeSpans?.some(span=>s.start<span.end && s.end>span.start));
    if (!statements.length && !hasSelfTitleProposal) return [];
    // Even literal, named evidence can be secret. A private claim in one
    // field may never become another field's public text.
    const restricted=proposals.map(p=>text(p.privateTraits)).filter(Boolean);
    const evidence=new Map();
    for (const fid of graph.factsByFloor.get(floor)||[]) {
        const fact=graph.facts.get(fid);
        if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted(fact)) continue;
        if (fact.isSecret || fact.inferenceTarget || fact.subtle || fact.requiresAbilities?.length ||
            fact.isFalseRumor || fact.evidenceIssue || rejectedFactIds?.has(fid) || fact.authorRevoked?.length || fact.authorOriginalContent) {
            restricted.push(...[fact.content,fact.authorOriginalContent,fact.anchor,fact.quote,fact.state?.value].map(clean).filter(Boolean));
        } else if (fact.content && !fact.manual) {
            const quote=clean(fact.quote || fact.content);
            // A proposed ID alone is never evidence. Link only a unique
            // local fact whose own literal supports this particular field.
            evidence.set(quote,evidence.has(quote)?null:fact);
        }
    }
    for (const s of statements) s.fields=descriptors(s.parts.join('，'));
    const selfTitleRejectRe = /开玩笑|戏称|嘲讽|讥讽|反讽|挖苦|假装|佯装|演戏|装作|学着|模仿|扮演|冒充|假扮|如果|假如|倘若|要是|或许|也许|未必|不再|拒绝|不曾|从未|并非|不是|否认|听说|据说|据传|传言|传闻|转述|以为|猜测|梦见|想象|从前|曾经|原本|以前|[?？]/u;
    const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const selfTitleEntries = [];
    for (const row of proposals) {
        const rawOwner=owner(row);
        const id=names.get(rawOwner) || graph.resolveNpcId(rawOwner,{contextNpcs:roster});
        const name=graph.npcs.get(id)?.name || rawOwner;
        const q=text(row.quote);
        if (!id || ![...names.values()].includes(id) || (!q && (originEvent || row.quote!=null)) || q.length>300) continue;
        const span=q ? findQuoteSpan(prose,q) : null;
        const quoteNamesOwner=span && (includesQuote(span.matched,name) || includesQuote(span.matched,rawOwner) ||
            (graph.isProtagonistId?.(id) && /你(?!们)/u.test(span.matched)));
        if (q && (!span || prose.indexOf(span.matched,span.start+1)!==-1 || !quoteNamesOwner)) continue;

        // Dedicated verification path for profilePatches[].selfTitle (allows owner's own dialogue or explicit X自称「Y」 narration).
        if (text(row.selfTitle) && span && !excludeSpans?.some(ex => span.start < ex.end && span.end > ex.start)) {
            const normSelf = normalizeSelfTitle(row.selfTitle, { maxLen: 16 });
            if (normSelf && normSelf !== name && includesQuote(span.matched, normSelf) && !selfTitleRejectRe.test(span.matched)) {
                const escapedSelf = escRe(normSelf);
                const strippedInner = span.matched.replace(/‘[^’]*(?:’|$)|『[^』]*(?:』|$)|'[^']*(?:'|$)/gu, ' ');
                const explicitSelfNarration = new RegExp(`(?:以[「“『"]?${escapedSelf}[」”』"]?自称|自称(?:为|作)?[「“『"]${escapedSelf}[」”』"]|(?:自我称谓|第一人称自称|第一人称)(?:是|为)?[：:]?[「“『"]?${escapedSelf}[」”』"]?)`, 'u').test(span.matched) && !/自称是/u.test(span.matched);
                const ownerDialogueHasSelf = /[“「『"]([^”」』"]*)[”」』"]/u.test(strippedInner) &&
                    new RegExp(`[“「『"][^”」』"]*${escapedSelf}[^”」』"]*[”」』"]`, 'u').test(strippedInner);
                if (explicitSelfNarration || ownerDialogueHasSelf) {
                    selfTitleEntries.push({
                        id,
                        term: normSelf,
                        quote: span.matched,
                        explicit: explicitSelfNarration,
                        rename: explicitSelfNarration && EXPLICIT_RENAME_CUE_RE.test(span.matched)
                    });
                }
            }
        }

        if (q && uncertain(q)) continue;
        for(const key of PROFILE_FIELDS) {
            if (key === 'selfTitle') continue;
            const value=text(row[key]);
            if (!value || value.length>140 || value===name || (span && !includesQuote(span.matched,value)) ||
                /[<>\n]|^(?:未知|不详|暂无|无|未提及|null|undefined)$/iu.test(value)) continue;
            const matches=statements.filter(s=>s.id===id &&
                (!span || (span.end>s.start && span.start<s.end)) &&
                s.parts.some(tail=>inFieldClause(key,value,tail)));
            if (matches.length!==1) continue;
            const s=matches[0];
            const matchedTail = s.parts.find(tail => inFieldClause(key, value, tail)) || '';
            if (key!=='privateTraits' && /[他她你我]|他人|心里|不为人知|绝口不提|保密|隐秘|窃取/u.test(matchedTail)) continue;
            s.fields[key]=value;
        }
    }
    const results=[];
    // Freeze scope once. Replaying evidence for a previously blank slot
    // must still record later changes and allow their independent removal.
    const baselines=onlyEmpty ? initialProfiles || new Map() : null;
    // A second pass can replay multiple changes from the same floor. Only
    // match already committed proofs, preserving A → B → A in a new source.
    const processed=new Map();
    for (const {id,fields,quote,hidden:privateLine} of statements) {
        if (!Object.keys(fields).length) continue;
        if (!processed.has(id)) {
            const prior=rows(graph.npcs.get(id)?.profile?.revisions).filter(r=>
                r.floor===floor && r.source==='story' && (r.originEvent??null)===originEvent);
            const seen=new Map();
            for (const r of prior) for (const [k,proof] of Object.entries(r.proofs || {})) {
                const token=JSON.stringify([k,r.next?.[k],proof.quote]);
                seen.set(token,(seen.get(token)||0)+1);
            }
            processed.set(id,seen);
        }
        const seen=processed.get(id);
        if (baselines && !baselines.has(id)) {
            if (initialProfiles) continue;
            baselines.set(id,graph.getNpcProfile(id));
        }
        const baseline=baselines?.get(id);
        const proofs={},fact=evidence.get(clean(quote));
        for (const key of Object.keys(fields)) {
            const value=fields[key];
            if ((baseline && (baseline[key] || (baseline.manualFloors?.[key] ?? -Infinity) >= floor)) ||
                (key!=='privateTraits' && (privateLine || hidden.test(value) ||
                restricted.some(t=>t.includes(value) || (t.length>=2 && value.includes(t)))))) {
                delete fields[key];
                continue;
            }
            if (seen.size) {
                const token=JSON.stringify([key,value,quote]);
                if (seen.get(token)>0) {
                    seen.set(token,seen.get(token)-1);
                    delete fields[key];
                    continue;
                }
            }
            proofs[key]={quote,...(fact?.content.includes(value) && {factId:fact.id})};
        }
        if (!Object.keys(fields).length) continue;
        if (!graph.npcs.has(id)) {
            const ensured = graph.ensureNpc(id, id, [], { origin: 'auto' });
            if (ensured && (onSeedNpc || onNewNpc)) (onSeedNpc || onNewNpc)(ensured);
        } else if (onSeedNpc) {
            onSeedNpc(id);
        }
        const out=graph.updateNpcProfile(id,fields,{floor,source:'story',originEvent,proofs,allowAbilities:false});
        if (out?.changed) results.push({npc:id,...fields});
    }
    for (const entry of selfTitleEntries) {
        const { id, term, quote, explicit, rename } = entry;
        if (baselines && !baselines.has(id)) {
            if (initialProfiles) continue;
            baselines.set(id, graph.getNpcProfile(id));
        }
        const baseline = baselines?.get(id);
        if ((baseline && (baseline.selfTitle || (baseline.manualFloors?.selfTitle ?? -Infinity) >= floor)) ||
            hidden.test(term) ||
            restricted.some(t => t.includes(term) || (t.length >= 2 && term.includes(t)))) {
            continue;
        }
        if (!graph.npcs.has(id)) {
            const ensured = graph.ensureNpc(id, id, [], { origin: 'auto' });
            if (ensured && (onSeedNpc || onNewNpc)) (onSeedNpc || onNewNpc)(ensured);
        } else if (onSeedNpc) {
            onSeedNpc(id);
        }
        const out = typeof graph.recordSelfTitleUsage === 'function'
            ? graph.recordSelfTitleUsage(id, term, { floor, source: 'story', explicit, rename, originEvent, evidence: quote })
            : graph.updateNpcProfile(id, { selfTitle: term }, { floor, source: 'story', originEvent, proofs: { selfTitle: { quote } }, allowAbilities: false });
        if (out?.primaryChanged || (!out?.usage && out?.changed)) results.push({ npc: id, selfTitle: out.primary || term });
    }
    return results;
}

// A v2 receipt may have certified the whole reply after seeing just its
// first signature. Reopen only a single, settled source where every saved
// action has a literal counterpart. Never write a new fact on chat load.
function legacyActionGap(graph,event,roster,prose) {
    if (event.noNewFacts || event.metadataOnly || event.reviewAttempted || event.rejectedPairs?.length ||
        event.backfill?.noNewFacts || event.backfill?.sharedFactIds?.length ||
        (event.backfill ? (!event.backfill.archiveComplete || prose.length>5900) : !event.coverageComplete) ||
        !/签署|签收|签下|递给|交给|递到|交到/u.test(prose)) return false;
    const facts=[];
    for (const id of graph.factsByFloor.get(event.messageId)||[]) {
        const f=graph.facts.get(id);
        if (!f || f.eventId!==event.id || f.manual || f.authorOriginalContent || f.authorRevoked?.length ||
            f.supersededBy || f.isSecret || f.subtle || f.narratorChoice || f.narratorBackground ||
            f.evidenceIssue || f.sourceDeleted || !literalAction(f.content,roster) ||
            !graph.hasFactHolderAtFloor(id)) return false;
        for (const name of roster) {
            const edge=graph.knowledgeEdges.get(name)?.get(id);
            if (edge?.manual || edge?.forgotten) return false;
        }
        facts.push(f);
    }
    if (!facts.length) return false;
    const result=completeEncounter(graph,{present:roster,facts,grants:[]},prose);
    return result.facts.length>facts.length && result.facts.some(f=>!graph.facts.has(f.id) &&
        /签署|签收|签下|递给|交给|递到|交到/u.test(f.content));
}

// Re-read only receipts proven to belong to the selected story. Keep the
// original fact and never promote a summary or a user turn into NPC history.
export function repairStoryRoles(graph, read, floor=null, removedClaim, onRepair) {
    let profiles=0, grants=0, pending=0;
    const legacy=graph._checkLegacyEncounters && floor==null;
    if (floor==null) graph._checkLegacyEncounters=false;
    const wanted=new Map();
    for (const id of graph.npcs.keys()) {
        const p=graph.getNpcProfile(id);
        if (['role','appearance','publicTraits','status','identity','affiliation'].some(k=>!p[k] && !(p.manualFields?.includes(k)))) wanted.set(id,p);
    }
    const events=[...graph.events.values()].filter(e=>e && (floor==null || floor===e.messageId) &&
        (e.participants?.length || graph.personaIdAtFloor?.(e.messageId)) && !e.sourceDeleted && !e.npcRepair && !e.manual && !e.backfill?.book &&
        !e.backfill?.sourceDeleted && !e.backfill?.attemptOnly && !e.backfill?.confirmedBody && !e.segmentOf &&
        !e.segmentIds?.length && !Number.isInteger(e.segmentIndex) && !e.partialDelta && !e.incompleteExtraction &&
        (e.floorStamp || e.backfill?.refs?.length===1));
    events.sort((a,b)=>a.messageId-b.messageId);
    for (const e of events) {
        const unsettled=Boolean(e.refusedGrantCount || e.reviewPending);
        const roster=rows(e.participants).filter(id=>graph.npcs.has(id) && validName(graph,id) &&
            (!e.trackedNpcs?.length || e.trackedNpcs.includes(id)));
        const player=graph.personaIdAtFloor?.(e.messageId);
        if (player) {
            const candidates=[...(graph.factsByFloor.get(e.messageId)||[])].map(id=>graph.facts.get(id))
                .filter(f=>f?.eventId===e.id && !graph.knowledgeEdges.get(player)?.has(f.id));
            if (candidates.length) grants+=restorePlayerKnowledge(graph,e,read(e),candidates,onRepair);
        }
        if (!roster.length) continue;
        const facts=[];
        if (!unsettled) {
            for (const id of graph.factsByFloor.get(e.messageId)||[]) {
                const f=graph.facts.get(id);
                if (!f || f.eventId!==e.id || f.supersededBy || graph.isFactSourceDeleted(f) ||
                    e.rejectedPairs?.some(p=>p.factId===id) || e.backfill?.rejectedFactIds?.includes(id) ||
                    roster.every(n=>graph.knowledgeEdges.get(n)?.has(id))) continue;
                facts.push(f);
            }
        }
        const needProfile=roster.some(n=>wanted.has(n));
        if (!facts.length && !needProfile && (!legacy || unsettled)) continue;
        const prose=read(e);
        if (!prose) continue;
        if (legacy && !unsettled && legacyActionGap(graph,e,roster,prose) && !removedClaim?.(e)) {
            e.reviewPending=true;
            if (e.backfill) e.backfill.archiveComplete=false;
            else {
                e.coverageComplete=false;
                for (const i of e.coveredPairFloors||[]) graph.coveredFloors.delete(i);
                e.coveredPairFloors=[];
            }
            graph.coveredFloors.delete(e.messageId);
            pending++;
        }
        const canProfile=needProfile && !(e.refusedGrantCount && !e.rejectedPairs?.length && !e.backfill?.rejectedFactIds?.length);
        if (canProfile && /职业|身份|加入|加盟|隶属|投靠|效力于|接任|就任|担任|升任|成为|出任|受聘|被任命|是|留着|留有|长着|有|身穿|穿着|戴着|身披|披着|换上|穿上|外貌|性格|为人|现任|长发|短发|眼眸|疤痕|住院|停职|昏迷|入狱|出狱|失去意识|休养/u.test(prose)) {
            const excludeSpans=e.reviewPending ? reviewTurn({graph,event:e,floor:e.messageId,prose,
                autoCommitments:false,rawBackfill:Boolean(e.backfill)}).gaps
                .filter(g=>Number.isInteger(g.start) && g.text)
                .map(g=>({start:g.start,end:g.start+g.text.length})) : null;
            const rejectedFactIds=new Set([
                ...(e.rejectedPairs||[]).map(p=>p?.factId),
                ...(e.backfill?.rejectedFactIds||[])
            ].filter(Boolean));
            profiles+=applyStoryProfiles(graph,{floor:e.messageId,prose,roster,onlyEmpty:true,initialProfiles:wanted,
                originEvent:e.backfill?e.id:null,excludeSpans,rejectedFactIds:rejectedFactIds.size?rejectedFactIds:null}).length;
        }
        if (unsettled || !facts.length) continue;
        const patch=completeEncounter(graph,{present:roster,facts,grants:[]},prose,{allowCreate:false});
        if (!patch.grants.length) continue;
        const verify=npcGrantVerifier(prose,graph,roster);
        for (const claim of patch.grants) {
            const f=graph.facts.get(claim.factId);
            if (!f || graph.knowledgeEdges.get(claim.npcId)?.has(f.id) || f.authorRevoked?.length || verify(claim,f)) continue;
            if (graph.grantKnowledge({...claim,learnedAtMsg:e.messageId,sceneId:e.id})) {
                grants++;
                onRepair?.({...claim,learnedAtMsg:e.messageId});
            }
        }
    }
    if (pending) graph.graphVersion++;
    return {profiles,grants,...(pending && {pending})};
}
