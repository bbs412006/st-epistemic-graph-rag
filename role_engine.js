// A profile describes the story at a point in time. It never grants knowledge.
// Generated changes live on their source fact, so edits, deletion and branch
// restoration have the same lifetime as the evidence that established them.
const fields = new Map(Object.entries({
    职业:'role',职务:'role',职位:'role',office:'role',occupation:'role',role:'role',身份:'identity',identity:'identity',
    势力:'affiliation',所属势力:'affiliation',阵营:'affiliation',affiliation:'affiliation',
    外貌:'appearance',外观:'appearance',穿戴:'appearance',服饰:'appearance',衣着:'appearance',outfit:'appearance',appearance:'appearance',能力:'ability',能力变化:'ability',ability:'ability',
    身体状态:'health',伤势:'health',健康:'health',health:'health',处境:'status',当前处境:'status',状态:'status',
    情绪:'status',当下情绪:'status',心情:'status',心境:'status',mood:'status',emotion:'status',
    当前所在:'status',当前所在地:'status',所在地点:'status',行踪:'status',whereabouts:'status',
    condition:'status',status:'status',关键物品:'items',重要物品:'items',items:'items',
    保管人:'holder',当前持有人:'holder',持有人:'holder',持有者:'holder',holder:'holder',所有权:'owner',所有者:'owner',物主:'owner',owner:'owner',
    位置:'location',所在位置:'location',所在地:'location',存放位置:'location',存放地点:'location',location:'location'
}));
const labels = {identity:'身份',role:'职业与职务',affiliation:'所属势力',appearance:'外貌',
    health:'伤势与健康',status:'当前处境',ability:'明确能力',items:'重要物品'};
const INJURY_PARTS_SRC = '(?:左|右)?(?:手臂|大臂|小臂|肩膀|大腿|小腿|手腕|手掌|脚踝|肋骨|锁骨|后背|腹部|腰部|胸口|额头|头部|颈部|脖颈|踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|胸|背|腹|腰|头|颈|伤口|伤势)';
const INJURY_STATES_SRC = '(痊愈|康复|愈合|消肿|结痂|退烧|解毒|骨折|扭伤|受伤|脱臼|中刀|中枪|中箭|划伤|割伤|刺伤|擦伤|挫伤|拉伤|烧伤|烫伤|重伤|轻伤|负伤|出血|流血|中毒|发烧|高烧|缠着绷带|包扎|缝合|好转|恢复中)';
const physical = new RegExp(`(${INJURY_PARTS_SRC})(?:的)?(?:骨折|伤口|伤势|毒伤|外伤|内伤)?(?:现已|已经|终于|完全|彻底|已|正在|仍在|都)*${INJURY_STATES_SRC}`, 'u');
const systemicHealthRe = /^(?:现已|已经|终于|完全|彻底|已|正在|突然)?(中毒|解毒|发烧|高烧|退烧|内伤|重伤|轻伤|负伤|痊愈|康复)(?:了)?$/u;
const uncertain=/如果|要是|假如|也许|可能|仿佛|似乎|据说|听说|打算|计划|明天|希望|记得|回忆|当年|曾经|梦见|假装|冒充|假冒|误称|误叫|错认|误认|误以为|谎称|自称|声称|尝试|试图|试着|想要|准备|即将|将要|还没|并未|否认|没有|并非|未能|尚未|不曾|没能|[？?“”「」<>]/u;
// Use the same uncertainty guard for the two projections and explicit patches.
export function uncertainRoleEvidence(value) {
    return typeof value!=='string' || !value.trim() || uncertain.test(value);
}
const objectFields=new Set(['holder','owner','location']);
const generic=/^(?:玩家|主角|user|\{\s*user\s*\}|\{\{\s*user\s*\}\})$/i;
const clean=v=>typeof v==='string'?v.trim():'';
const kind=s=>fields.get(clean(s?.field).toLowerCase());
function injury(s) {
    const value=clean(s?.value), field=clean(s?.field);
    const direct=value.match(physical);
    if (direct) return direct;
    if (new RegExp(`^(?:已|已经|现已|完全|彻底|正在)?${INJURY_STATES_SRC}$`, 'u').test(value)) {
        // Match the body part only when the complete field is a health label.
        const match=(field+value).match(physical);
        if (match?.[0]===field+value) return match;
    }
    if (kind(s)==='health') {
        const sys=value.match(systemicHealthRe);
        if (sys) {
            const detail=/中毒|解毒/.test(sys[1]) ? '毒伤' : /发烧|高烧|退烧/.test(sys[1]) ? '发热' : '全身';
            return [sys[0], detail, sys[1], true];
        }
    }
    return null;
}
const slot=s=>injury(s)?'health':kind(s);
const names=(g,id)=>{
    const npc=g.npcs.get(id);
    if (!npc) return [];
    return [...new Set([npc.name,npc.id,...(npc.aliases||[])].filter(Boolean))];
};
function subject(g,value,floor) {
    const id=g.resolvePersonaId?.(value,floor);
    if (id && id===g.personaIdAtFloor?.(floor)) return id;
    return null;
}
export function stateKey(g,s,floor) {
    const entity=clean(s?.entity), field=clean(s?.field).toLowerCase();
    if (!entity || !field) return '';
    const id=subject(g,entity,floor);
    if (!id && generic.test(entity) && g.activePersonaId) return '';
    const who=id || g.resolveNpcId(entity,{floor}) || entity;
    const part=injury(s)?.[1]?.replace('脚踝','踝');
    if ((part || slot(s)==='health' || /伤势|骨折|痊愈|扭伤|康复|中毒|发烧/.test(field+s.value)) && /未|没有|并非|尚未|可能|疑似|似乎|假装|并不|据说|听说|猜测/.test(s.value)) return '';
    const key=part?'health:'+part:sheetSlot(slot(s)||field,clean(s.value),'',field);
    // A single "inventory" field must never retire unrelated possessions.
    if (key==='items'||key==='ability') return JSON.stringify([who,key,clean(s.value)]);
    return who.toLowerCase()+'::'+key;
}

export function personaFact(g,f) {
    if (!g.activePersonaId || !f) return false;
    const at=f.messageId;
    return Boolean(f.roleChange || f.personaAction || [f.state?.entity,...(f.entities||[])].some(n=>n &&
        (generic.test(n)||subject(g,n,at))));
}

// Only trim an explicit time lead-in. Do not discard a prior speaker, a
// condition, an order or a second subject to make an otherwise invalid quote fit.
const timeLead=/^(?:(?:当日|当天|当晚|翌日|次日|隔天|清晨|午后|下午|傍晚|晚上|夜里|深夜|凌晨|此时|这时|过了一会儿?|稍后|随后|不久后|片刻后|第?[一二三四五六七八九十百两\d]+[天日周年月](?:后)?)(?:清晨|上午|早上|一早|中午|下午|傍晚|晚上)?[，,]\s*)/u;
export const roleClause = quote => clean(quote).replace(timeLead,'');
const office=/接任|卸任|辞去|辞任|就任|出任|担任|现任|兼任|升任|调任|改任|转任|被任命为|被提拔为/u;
const outfit=/穿着|身穿|戴着|披着|换上|换回|脱下|摘下|卸下|外套|西装|西服|长袍|衬衫|衬衣|制服|衣裙|手套|帽子|礼帽|礼服|靴子|大褂|眼镜|墨镜|毛衣|短裙|长裙|长裤|衣裳|裙子|长衫|旗袍|披风|斗篷|披肩|风衣|大衣|夹克|卫衣|牛仔裤|短裤|洋装|寝衣|睡衣|道袍|劲装|铠甲|盔甲|甲胄|襦裙|汉服|校服|便服|常服|黑衣|白衣|红衣|工装|围巾|耳环|发簪|面纱|面具|马甲|运动服|家居服|病号服|连衣裙/u;
const moodKey=/^(?:情绪|当下情绪|心情|心境|mood|emotion)$/iu;
const moodPhrase=/(?:情绪低落|心情低落|心情愉悦|心情复杂|怒不可遏|勃然大怒|愤怒|震怒|悲痛|悲伤|焦虑|不安|紧张|戒备|警惕|警觉|防备|松了口气|如释重负|欣喜|欢喜|喜悦|愉悦|愧疚|羞恼|心事重重|心神不宁|惊魂未定|失魂落魄|疲惫不堪|疲惫|冷漠|冷静|镇定|平静|烦躁|委屈|欣慰|慌乱|沮丧|郁闷|得意|嫉妒|吃醋|迟疑|茫然|震惊|惊愕|沉重|恼火|轻松|释然|伤心|难过|开心|高兴|激动|紧张不安|心烦意乱)/u;
const nonMoodStatus=/受伤|骨折|扭伤|痊愈|愈合|康复|被囚|关押|通缉|失踪|昏迷|中毒|解毒|发烧|潜伏|流亡|在逃|停职|被捕|软禁|重伤|闭关|住院/u;
const whereaboutsKey=/^(?:当前所在|当前所在地|所在地|所在位置|所在地点|行踪|去向|whereabouts)$/iu;
const travelWhereaboutsRe=/^(?:已经|已|正式|连夜|独自|随后|悄悄)?(?:动身前往|启程前往|出发前往|出发去|离开[\p{L}\d·]{1,16}(?:前往|去了|去往|赶往)|赶往|前往|押往|被押往|押送至|被流放至|移居|迁往|驻扎在|驻留于|退守至|返回)(?:了)?([\p{L}\d·]{2,20})[。！.]?$/u;
export function sheetSlot(field,value,quote='',key='') {
    if (field==='role') return /^(职务|职位|office)$/iu.test(key) || office.test(quote) || /(?:主任|馆长|主管|局长|所长|会长|船长|站长|队长|店长|校长|院长|总裁|负责人|顾问|理事|副官|管事|长老|宗主|掌门|殿主)$/u.test(value) ? 'office':'role';
    if (field==='appearance') return /^(穿戴|服饰|衣着|outfit)$/iu.test(key) || outfit.test(value) ||
        ['穿着','身穿','戴着','披着','换上','换回','脱下','摘下','卸下'].some(v=>quote.includes(v+value)) ? 'outfit':'appearance';
    if (field==='status') {
        if (whereaboutsKey.test(key)) return 'whereabouts';
        if (moodKey.test(key) || (typeof value === 'string' && moodPhrase.test(value) && !nonMoodStatus.test(value))) return 'mood';
    }
    return field;
}
function namedRoleEnd(tail) {
    return tail.match(/^(?:正式|已经|已)?(?:辞去|卸任|辞任|不再担任|不再从事)(?:了)?([\p{L}\p{N}·]{2,26}?)(?:一职|的职务|职务|岗位)?[。！.]?$/u)?.[1]
        || tail.match(/^(?:正式|已经|已)?(?:退隐|离开)(?:了)?([\p{L}\p{N}·]{2,26}?)(?:一职|的职务|职务|岗位)[。！.]?$/u)?.[1];
}
function namedAffiliationEnd(tail) {
    return tail.match(/^(?:正式|已经|已)?(?:脱离|退出|叛出|被逐出)(?:了)?([\p{L}\p{N}·]{2,26}?)(?:组织|势力|阵营)?[。！.]?$/u)?.[1];
}
function removedOutfitItem(tail) {
    const m = tail.match(/^(?:已经|已|轻轻|缓缓|随手|干脆)?(?:脱下|脱掉|摘下|摘掉|卸下)(?:了)?(?:身上的|头上的|脸上的|那件|那副|那条)?([\p{L}\p{N}]{1,20}(?:外套|西装|西服|长袍|衬衫|衬衣|制服|手套|帽子|礼帽|礼服|靴子|大褂|眼镜|墨镜|毛衣|风衣|大衣|夹克|卫衣|披风|斗篷|披肩|围巾|耳环|发簪|面纱|面具|马甲|盔甲|铠甲|甲胄|睡衣))[。！.]?$/u);
    return m ? m[1] : '';
}

// This predicate is deliberately stricter than identification for display.
// Never allow a claimed model field or an unverified summary to update a card.
export function characterChange(g,f,floor,prose,raw,npcId='') {
    const id=npcId||g.personaIdAtFloor?.(floor);
    if (!f || f.sourceDeleted || f.isFalseRumor || f.inferenceTarget || f.subtle ||
        f.authorOriginalContent || g._isUnnumberedFlashback(f) || g.isFactSourceDeleted(f)) return;
    const quote=clean(raw?.quote) || (prose.includes(f.content)?f.content:clean(f.anchor));
    if (!quote || quote.length>240 || /[。！？\n].+/u.test(quote)) return;
    const at=prose.indexOf(quote);
    if (at<0 || prose.indexOf(quote,at+1)>=0) return;
    const q=roleClause(quote);
    const before=prose.slice(0,at).split(/[。！？\n]/u).at(-1).replace(/^[”’」』"'）)]+\s*/u,'');
    const rest=/[。！？\n]$/u.test(quote)?'':prose.slice(at+quote.length).split(/[。！\n]/u)[0];
    const sentence=before+quote+rest;
    if (uncertainRoleEvidence(sentence) ||
        /猜测|传闻|建议|请求|命令|下令|假扮|委托|据传|险些|差点|拒绝|未曾|不肯|禁止|当初|昔日|多年前|[「『"<>]/u.test(sentence) ||
        /(?:不|未|没)(?:曾|再|有|会|能)?(?:痊愈|康复|愈合|骨折|扭伤|受伤|脱臼|中毒|解毒|发烧|退烧)/u.test(q)) return;
    const s=f.state, injuryLine=q.match(physical);
    const isProtag=Boolean(id && g.isProtagonistId?.(id));
    const self=npcId ? (isProtag ? [...names(g,id),'你'] : [g.npcs.get(npcId)?.name]) : [...names(g,id),'你'];
    const owners=self.filter(n=>n && q.startsWith(n) && !q.startsWith(n+'们'));
    let field=slot(s), value=clean(s?.value), detail='';
    if (field==='location' && s && (g.npcs.has(clean(s.entity)) || subject(g,s.entity,floor))) {
        field='status';
    }
    if (objectFields.has(field) || field==='items') {
        if (/告诉|以为|听到|提及|要求|询问|怀疑|猜想|(?:两|二|三|多|几|另一|第二)(?:把|个|枚|本|件|张|串|只|份)|(?:未|不|没)(?:把|将|交|递|还|归|属于|持有|拥有|转让|放|存|赠)/u.test(sentence)) return;
    }
    if (objectFields.has(field)) {
        const item=clean(s.entity);
        if (!item || g.npcs.has(item) || !q.includes(item) || !value) return;
        const resolvedVal=subject(g,value,floor) || g.resolveNpcId(value,{floor});
        const person=g.npcs.has(resolvedVal) ? resolvedVal : null;
        const valLabels=person ? (g.isProtagonistId?.(person) ? [...names(g,person),'你'] : names(g,person)) : [value];
        if (!valLabels.some(n=>q.includes(n))) return;
        // Seeing both parties' names in a transfer does not identify the
        // recipient. An ambiguous item or a contradictory target cannot
        // change the inventory, even if the model supplied a state value.
        if (prose.split(/[。！？\n]/u).some(line=>line.includes(item) && /同名|一模一样|两把|另一把|第二把/u.test(line))) return;
        if (field==='holder') {
            const recipients=valLabels;
            const transfer=/(?:交还给?|交给|递给|还给|归还给?|借给|转交给?|递到|交到)([^，。！\n]+)/u.exec(q);
            if (transfer && !transfer[1].startsWith(item)) {
                if (!recipients.some(n=>transfer[1].startsWith(n) && /^(?:的?(?:手里|手中|掌心))?$/u.test(transfer[1].slice(n.length)))) return;
            } else if (!recipients.some(n=>q.startsWith(n) && /持有|接过|拿到|保管|带走|取走|收下|收到|领回|拾起|捡起|捡到|买下/u.test(q.slice(n.length)))) return;
        }
        if (field==='owner') {
            const holders=valLabels;
            if (!holders.some(n=>['属于','赠予','转让给','归属','物主是','所有者是'].some(v=>q.includes(v+n)) ||
                q.includes(n+'所有') || q.includes(n+'是'+item+'的物主') || q.includes(n+'拥有'+item))) return;
        }
        if (field==='location' && !/(放|存|藏|置|收进|交还|归还)/u.test(q)) return;
        return {item,field,value:person||value,quote,at};
    }
    if (!id || !owners.length) return;
    if (s) {
        const stateOwner=subject(g,s.entity,floor) || g.resolveNpcId(s.entity,{floor});
        if (stateOwner!==id) return;
    }
    const primaryClause = q.split(/[，,；;]/u)[0].trim();
    const tail=primaryClause.slice(owners[0].length).trim();
    const endedRole=namedRoleEnd(tail);
    if (endedRole && (!field || field==='role')) return {id,field:'role',detail:'office',value:endedRole,ended:true,quote,at};
    const endedAff=namedAffiliationEnd(tail);
    if (endedAff && (!field || field==='affiliation')) return {id,field:'affiliation',detail:'',value:endedAff,ended:true,quote,at};
    const takenOff=removedOutfitItem(tail);
    if (takenOff && (!field || field==='appearance')) return {id,field:'appearance',detail:'outfit',value:takenOff,removed:true,quote,at};
    if (/^的(?:上司|同事|朋友|同伴|家人|兄弟|姐妹|父亲|母亲)/u.test(tail)) return;
    const sysHealth = !injuryLine && field==='health' ? injury(s) : null;
    if (injuryLine && owners.some(n=>[n,n+'的'].includes(q.slice(0,injuryLine.index)))) {
        field='health';
        detail=injuryLine[1];
        const healed=/痊愈|康复|愈合|退烧|解毒|消肿/.test(injuryLine[2]);
        value=detail+(healed && !injuryLine[2].startsWith('已')?'已':'')+injuryLine[2];
    } else if (sysHealth && q.includes(sysHealth[2])) {
        field='health';
        detail=sysHealth[1];
        const healed=/痊愈|康复|愈合|退烧|解毒/.test(sysHealth[2]);
        value=(healed && !sysHealth[2].startsWith('已')?'已':'')+sysHealth[2];
    } else {
        if (!s) {
            // Conservative fallback for pre-2.1 facts with no structured state.
            const officeM=tail.match(/^(?:已经|已)?(?:正式)?(?:接任|担任|兼任|就任|被任命为|升任|调任|改任)(?:了)?([\p{L}\p{N}·]{2,26})[。！.]?$/u);
            const joined=tail.match(/^(?:已经|已)?(?:正式)?(?:加入|加盟)(?:了)?([\p{L}\p{N}·]{2,26})[。！.]?$/u);
            const travel=!officeM && !joined && travelWhereaboutsRe.exec(tail);
            if (officeM || joined) { field=officeM?'role':'affiliation'; value=(officeM||joined)[1]; }
            else if (travel && !/屋里|房间|门边|窗边|桌前|沙发|床边|楼上|楼下|走廊|门外|院子/u.test(travel[1])) {
                field='status'; detail='whereabouts'; value=travel[1];
            }
        }
        if (injuryLine || !field || !value || value.length>120 || !primaryClause.includes(value)) return;
        if (!owners.some(n=>primaryClause.indexOf(value)>=n.length) || /(?:说|问|告诉|认为|以为|喊|称为|提到|听到|看见|看到|发现|不再|并不|帮|要求|让|请|为.+治疗)/u.test(primaryClause)) return;
        if ((field==='role'||field==='identity') &&
            /(?:不是|不担任|未当选|未接任|拒绝|辞去|卸任|不再|无意|无缘|竞选|误当|提名|候选|考虑|申请|争取|参加|拜访|接见|遇到|遇见|找到|负责任命)/u.test(primaryClause)) return;
        if (field==='role' && !/^(?:(?:已经|正式|现已|目前|现任|已|现|刚刚|终于)){0,3}(?:的职业是|的职务是|职位是|就任|出任|担任|兼任|接任|成为|升任|调任|改任|转任|是|任职|任教|负责|被聘为|受聘为|被提拔为|被任命为|当选)/u.test(tail)) return;
        if (field==='identity' && !/^(?:已|已经|现|目前|正式){0,2}(?:的身份是|身份为|是|成为|身为)/u.test(tail)) return;
        if (field==='affiliation' && !/^(?:已|已经|正式|现|目前){0,2}(?:加入|归属|隶属于?|属于|效力于|投靠|加盟|转投|改投)/u.test(tail)) return;
        if (field==='appearance' && !/^(?:已|已经|现|目前|正|现在){0,2}(?:的外貌是|的穿着是|的发色是|身穿|留着|留有|长着|有着|拥有|穿着|穿上|戴着|戴上|披着|换上|换了|换回|身着|满头)/u.test(tail)) return;
        if (field==='ability' && !/^(?:(?:正式|已经|已|终于|成功|熟练)){0,3}(?:学会|掌握|获得|习得|觉醒|取得|展示|展现|使用|施展)/u.test(tail)) return;
        if (field==='items') {
            if (/^(?:已|已经|亲手|一口|彻底|直接)?(?:归还|交回|交还|丢失|失去|遗失|交出|上交|喝下|服下|吞下|吃掉|用完|用尽|耗尽|烧毁|烧掉|焚毁|撕毁|撕碎|毁掉|砸碎|打碎|损坏|扔掉|丢弃|抛弃|遗落|被夺走|被抢走|被没收|被缴获)(?:了)?/u.test(tail)) {
                return {item:value,field:'holder',value:'',releasedBy:id,quote,at};
            }
            if (!/^(?:已|已经|亲手|正式)?(?:取得|获得|拿到|收到|接过|持有|保管|领取|收下|拾起|捡起|捡到|取走|领回|买下|购得|带走)/u.test(tail)) return;
        }
        if (field==='items'||field==='ability') detail=value;
        if (field==='role'||field==='appearance'||field==='status') detail=detail || sheetSlot(field,value,quote,s?.field);
    }
    if (!Object.hasOwn(labels,field)) return;
    return {id,field,detail,value,quote,at};
}

export function profileEdits(raw) {
    return (Array.isArray(raw)?raw:[]).filter(x=>Object.hasOwn(labels,x?.key) && Number.isSafeInteger(x.floor) &&
        x.floor>=0 && (x.value===null || typeof x.value==='string')).map(({floor,key,value})=>
        ({floor,key,value:value===null?null:value.trim().slice(0,500)}));
}

export function asItemHolder(change) {
    return change?.field==='items'
        ? {...change,field:'holder',item:change.value,value:change.id,detail:''}
        : change;
}

// Rebuild only links supported by a stable subject and an unambiguous chronology.
// Old state records keep their original content and identifiers.
export function repairStateLinks(g,{healthOnly=false}={}) {
    const groups=new Map();
    for (const f of g.facts.values()) {
        if (healthOnly && (!injury(f.state) || !g.npcs.has(f.state?.entity) ||
            !f.content?.includes(injury(f.state)[1]))) continue;
        if (!f.state || !(subject(g,f.state.entity,f.messageId) || injury(f.state)) || f.manual || f.authorOriginalContent ||
            g._isFactSourceDeleted(f) || g._isUnnumberedFlashback(f)) continue;
        const key=stateKey(g,f.state,f.messageId);
        if (!key) continue;
        const prev=g.facts.get(f.supersedesFactId);
        if (prev?.state && !prev.manual && !prev.authorOriginalContent && subject(g,prev.state.entity,prev.messageId) &&
            key!==stateKey(g,prev.state,prev.messageId)) {
            if (prev.supersededBy===f.id) prev.supersededBy=null;
            f.supersedesFactId=null;
        }
        if (!groups.has(key)) groups.set(key,[]);
        groups.get(key).push(f);
    }
    for (const list of groups.values()) {
        if (list.length<2 || new Set(list.map(f=>f.messageId)).size!==list.length) continue;
        list.sort((a,b)=>g._compareStateChronology(a,b));
        for (let i=1;i<list.length;i++) {
            const before=list[i-1],after=list[i];
            if (!after.supersedesFactId && !before.supersededBy && g._compareStateChronology(after,before)>0 &&
                !after.inferenceTarget && !before.inferenceTarget && !after.isFalseRumor && !before.isFalseRumor) {
                before.supersededBy=after.id;
                after.supersedesFactId=before.id;
            }
        }
    }
}
