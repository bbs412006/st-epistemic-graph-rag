// Author-only projection. The same fact may move an item, establish an
// occupation or show a skill. None of these rows creates a grant or an ability.
import { isDisguise } from './character_identity.js';
import { characterChange, roleClause, sheetSlot, asItemHolder } from './role_engine.js';

const labels = {
    identity:'身份', selfTitle:'自我称谓', role:'职业', office:'职务', affiliation:'所属势力',
    appearance:'外貌', outfit:'穿戴', whereabouts:'当前所在地', mood:'当下情绪',
    health:'伤势与健康', status:'当前处境',
    owner:'所有物品', holder:'持有物品', location:'存放位置', ability:'能力表现',
    publicTraits:'公开性格', privateTraits:'内在底细',
};
const hidden = /暗中|秘密|隐瞒|瞒着|伪装|真实身份|私下|偷偷|未公开|不知情|心想|不为人知|私密|隐藏/u;
const blocked = (graph, f) => !f || f.manual || f.authorRevoked?.length || f.authorOriginalContent ||
    f.sourceDeleted || f.isSecret || f.subtle || f.inferenceTarget || f.evidenceIssue || f.isFalseRumor ||
    f.requiresAbilities?.length || graph.isFactSourceDeleted(f) || graph.events.get(f.eventId)?.backfill?.book;

// An older fact may lack a state tag. Only reconstruct a literal named
// handoff; never count a request or a reference to someone else's item.
const ITEM_NOUN_SUFFIX_RE = /(?:钥匙|钥匙扣|房卡|门禁卡|黑卡|银行卡|支票|信封|信件|密信|介绍信|邀请函|文书|文件|手稿|契约|契书|卖身契|地契|房契|印章|账簿|账本|证件|工作证|警官证|学生证|通行证|令牌|徽章|勋章|校徽|戒指|扳指|项链|吊坠|挂坠|玉镯|手镯|耳环|发簪|信物|手表|怀表|手机|终端|对讲机|录音笔|录像带|U盘|芯片|书本|古籍|卷轴|笔记本|日记本|船票|车票|卡片|照片|相片|地图|海图|罗盘|药瓶|解药|毒药|药剂|药丸|丹药|药方|背包|行李|锦囊|荷包|护照|铜牌|匕首|长剑|佩剑|长刀|短刀|手枪|短枪|步枪|暗器|弓箭|玉佩|折扇|打火机|手电筒)$/u;
function itemState(graph,line) {
    const recipient=who=>graph.npcs.get(who)?.name===who && !graph.findExcludedNpc(who) && !isDisguise(who);
    const held=/^([\p{L}·]{2,16}?)(?:亲手|已经|已|一口|彻底|直接)?(?:拿到|接过|取得|领回|持有|保管|取走|拾起|捡起|捡到|买下|购得|收下|归还|交还|交出|上交|丢失|遗失|喝下|服下|吞下|吃掉|用完|用尽|耗尽|烧毁|烧掉|焚毁|撕毁|撕碎|砸碎|打碎|扔掉|丢弃|遗落|被夺走|被抢走|被没收)(?:了)?([\p{L}\d·]{2,24})[。！.]?$/u.exec(line);
    const transfer=/^([\p{L}·]{2,16}?)(?:把|将)([\p{L}\d·]{2,24}?)(?:交给|还给|借给|递给|交还给|转交给)([\p{L}·]{2,16})[。！.]?$/u.exec(line);
    if (!held && !transfer) return;
    const [,actor,item,to]=held||transfer;
    if (!recipient(actor) || (to && !recipient(to)) || graph.npcs.has(item) ||
        !ITEM_NOUN_SUFFIX_RE.test(item)) return;
    return to ? {entity:item,field:'持有人',value:to} : {entity:actor,field:'重要物品',value:item};
}

// Revalidate imported quotes too. Store only a short, single-source passage;
// never persist unverified model metadata or an entire neighbouring exchange.
export function sheetEvidence(graph, f, quote, prose) {
    if (blocked(graph,f) || f.identityQuote || typeof quote!=='string' || !quote || quote.length>180 ||
        hidden.test(quote) || /[<>“”「」『』"\n；;]/u.test(quote)) return;
    const endOnly=!f.state && /(?:辞去|卸任|辞任|不再担任|不再从事|脱离|退出|叛出|被逐出)/u.test(quote);
    const plainRole=!f.state && /(?:接任|担任|兼任|就任|被任命为|升任|调任|改任|正式加入|加盟|脱下|脱掉|摘下|摘掉|卸下|动身前往|启程前往|出发前往|出发去|赶往|押往|被押往|押送至|移居|迁往|驻扎在|驻留于|退守至)/u.test(quote);
    const line=roleClause(quote);
    if (!f.state && !endOnly && !plainRole) {
        const state=itemState(graph,line);
        if (!state) return;
        f={...f,state};
    }
    const name=(endOnly || plainRole)
        ? ([...graph.npcs.values()].find(n=>line.startsWith(n.name))?.name ||
            (/^你(?!们)/u.test(line) ? (graph.npcs.get(graph.personaIdAtFloor?.(f.messageId) || graph.activePersonaId)?.name || '') : ''))
        : f.state.entity;
    if (!name) return;
    const npcId=graph.resolvePersonaId?.(name,f.messageId) || (graph.npcs.has(name)?name:graph.resolveNpcId(name));
    const npc=graph.npcs.get(npcId);
    const isProtagAlias=npc && graph.isProtagonistId?.(npcId) && graph.resolvePersonaId?.(name,f.messageId)===npcId;
    if (npc && ((npc.name!==name && !isProtagAlias) || graph.findExcludedNpc(npcId))) return;
    const isProtagSecondPerson=npc && graph.isProtagonistId?.(npcId) && /^你(?!们)/u.test(line);
    if (npc && !isProtagSecondPerson && (!line.startsWith(npc.name) || /[：:]/u.test(line))) return;
    if (npc && isProtagSecondPerson && /[：:]/u.test(line)) return;
    const change=characterChange(graph,f,f.messageId,prose,{quote},npc?npcId:'');
    if (endOnly && !change?.ended) return;
    if (isDisguise(name) && ['identity','role','affiliation'].includes(change?.field)) return;
    return change;
}

export const injuryPart = value => value.match(/^((?:左|右)?(?:手腕|手臂|大臂|小臂|肩膀|大腿|小腿|手掌|脚踝|肋骨|锁骨|后背|腹部|腰部|胸口|额头|头部|颈部|脖颈|踝|臂|肩|腿|膝|手|脚|腕|肘|眼|耳|胸|背|腹|腰|头|颈|伤口|伤势)).*(?:受伤|扭伤|骨折|脱臼|中刀|中枪|中箭|划伤|割伤|刺伤|擦伤|挫伤|拉伤|烧伤|烫伤|重伤|轻伤|负伤|出血|流血|中毒|解毒|发烧|高烧|退烧|痊愈|愈合|康复|消肿|结痂|缠着绷带|包扎|缝合|好转|恢复中)/u)?.[1]
    || (/(?:中毒|解毒)/u.test(value) ? '毒伤' : /(?:发烧|高烧|退烧)/u.test(value) ? '发热' : '');
const families={role:['role','office'],appearance:['appearance','outfit'],status:['status','mood','whereabouts'],items:['holder']};
const fieldFor=kind=>Object.keys(families).find(k=>families[k].includes(kind))||kind;

const MOOD_MAX_FLOOR_AGE = 8;
const MOOD_MAX_DAY_GAP = 2;
const RECOVERED_HEALTH_GRACE_FLOORS = 6;
const RECOVERED_HEALTH_RE = /(?:已)?(?:痊愈|康复|愈合|退烧|解毒|消肿)/u;
const NEGATED_HEALTH_RE = /未|没|尚|仍|不曾/u;
const PROMOTE_OFFICE_RE = /升任|调任|转任|改任|晋升为|提拔为|改派为/u;
const SWITCH_ROLE_RE = /转行|改行|改当|不再做/u;
const SWITCH_AFFILIATION_RE = /脱离|退出|叛出|改投|转投|被逐出/u;
const PURE_ACCESSORY_RE = /^(?:一副|一对|一条|一只|一顶|那副|那条)?[\p{L}\d]{0,12}(眼镜|墨镜|耳环|发簪|帽子|礼帽|手套|围巾|面纱|面具|披肩)$/u;
const OUTERWEAR_RE = /^(?:一件|那件)?[\p{L}\d]{0,12}(披风|斗篷|外套|大衣|风衣|夹克)$/u;
const ADD_OUTERWEAR_QUOTE_RE = /披上|披着|套上|加了件/u;
const FULL_OUTFIT_SWAP_RE = /换上|换回|换了|一身|一套|连衣裙|长裙|短裙|制服|西装|西服|长袍|旗袍|汉服|铠甲|盔甲|便服|常服|睡衣|衬衫|衬衣|黑衣|白衣/u;

const CN_DIGIT = { 零:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 };
function parseCnOrArabicInt(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) return Number(s);
    let total = 0, current = 0;
    for (const ch of s) {
        if (ch === '百') { total += (current || 1) * 100; current = 0; }
        else if (ch === '十') { total += (current || 1) * 10; current = 0; }
        else if (Object.hasOwn(CN_DIGIT, ch)) { current = CN_DIGIT[ch]; }
        else return null;
    }
    return total + current;
}

function extractStoryDayIndex(ts) {
    const s = String(ts || '').trim();
    if (!s) return null;
    const rel = s.match(/第\s*([一二三四五六七八九十百两\d]+)\s*[天日]/u) || s.match(/\bDay\s*(\d+)\b/i);
    if (rel) return parseCnOrArabicInt(rel[1]);
    const iso = s.match(/(\d{4})\s*[-/年]\s*(\d{1,2})\s*[-/月]\s*(\d{1,2})/);
    if (iso) {
        const ms = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
        return Number.isFinite(ms) ? Math.floor(ms / 86400000) : null;
    }
    return null;
}

function isRecoveredHealthValue(val) {
    const s = String(val || '').trim();
    return Boolean(s && RECOVERED_HEALTH_RE.test(s) && !NEGATED_HEALTH_RE.test(s));
}

function appearanceDimKey(val) {
    const s = String(val || '').trim();
    const hasHair = /(?:长发|短发|卷发|直发|碎发|秀发|黑发|银发|金发|白发|红发|棕发|马尾|辫子?|寸头|光头|刘海|头发|发丝|发色)/u.test(s);
    const hasEyes = /(?:眼眸|双眼|眼睛|瞳孔|灰瞳|蓝瞳|黑瞳|红瞳|金瞳|绿瞳|异瞳|眸色|瞳色|眸)/u.test(s);
    if (hasHair && hasEyes) return 'hair+eyes';
    if (hasHair) return 'hair';
    if (hasEyes) return 'eyes';
    if (/(?:疤痕|伤疤|浅疤|淡疤|刀疤|疤|泪痣|雀斑|纹身|刺青|印记|胎记)/u.test(s)) return 'mark:' + s;
    if (/(?:身高|高挑|瘦削|魁梧|纤细|修长|矮小|微胖|体型|身材)/u.test(s)) return 'build';
    return 'trait:' + s;
}

function normVal(v) {
    return String(v || '').replace(/[\s，,、；;。！!]+/gu, '').toLowerCase();
}

function mergeIncrementalSlot(slots, field, entry, { maxItems = 4, replaceAll = false, transitions = null } = {}) {
    const existingKeys = [];
    for (const [k, v] of slots) {
        if (v.field === field) existingKeys.push([k, v]);
    }
    if (replaceAll) {
        const prevJoined = existingKeys.map(([, v]) => v.value).join('；');
        for (const [k] of existingKeys) slots.delete(k);
        const key = `${field}/${entry.value}`;
        const nextEntry = { ...entry, previousValue: prevJoined && prevJoined !== entry.value ? prevJoined : '' };
        slots.set(key, nextEntry);
        if (transitions && Object.hasOwn(labels, field)) {
            transitions.push({
                field,
                label: labels[field],
                previousValue: nextEntry.previousValue,
                value: entry.value,
                floor: entry.floor ?? null,
                storyTime: entry.storyTime || '',
                source: entry.source || (entry.setting ? 'lorebook' : 'story'),
                quote: entry.quote || ''
            });
        }
        return;
    }

    const incomingNorm = normVal(entry.value);
    for (const [k, prev] of existingKeys) {
        const prevNorm = normVal(prev.value);
        if (!incomingNorm || !prevNorm) continue;
        if (prevNorm === incomingNorm) {
            if (!prev.quote && entry.quote) slots.set(k, { ...prev, ...entry, previousValue: prev.previousValue || '' });
            return;
        }
        // More specific phrase upgrades shorter substring (e.g. 医生 -> 北港医生)
        if (incomingNorm.includes(prevNorm) && entry.value.length > prev.value.length) {
            slots.delete(k);
            const nextKey = `${field}/${entry.value}`;
            const upgraded = { ...entry, previousValue: prev.value };
            slots.set(nextKey, upgraded);
            if (transitions && Object.hasOwn(labels, field)) {
                transitions.push({
                    field,
                    label: labels[field],
                    previousValue: prev.value,
                    value: entry.value,
                    floor: entry.floor ?? null,
                    storyTime: entry.storyTime || '',
                    source: entry.source || (entry.setting ? 'lorebook' : 'story'),
                    quote: entry.quote || ''
                });
            }
            return;
        }
        // Shorter generic phrase already covered by existing more specific entry
        if (prevNorm.includes(incomingNorm) && prev.value.length >= entry.value.length) {
            return;
        }
    }

    // Enforce bounded list size (evict oldest when full)
    if (existingKeys.length >= maxItems) {
        const oldest = existingKeys.reduce((a, b) => ((a[1].floor ?? -1) <= (b[1].floor ?? -1) ? a : b));
        slots.delete(oldest[0]);
    }
    const key = `${field}/${entry.value}`;
    slots.set(key, { ...entry, previousValue: '' });
    if (transitions && Object.hasOwn(labels, field)) {
        transitions.push({
            field,
            label: labels[field],
            previousValue: '',
            value: entry.value,
            floor: entry.floor ?? null,
            storyTime: entry.storyTime || '',
            source: entry.source || (entry.setting ? 'lorebook' : 'story'),
            quote: entry.quote || ''
        });
    }
}

function mergeAppearanceSlot(slots, entry, { transitions = null } = {}) {
    const dim = appearanceDimKey(entry.value);
    const incomingNorm = normVal(entry.value);
    const existingKeys = [];
    for (const [k, v] of slots) {
        if (v.field === 'appearance') existingKeys.push([k, v]);
    }
    // Check dedupe or same-dimension replacement
    for (const [k, prev] of existingKeys) {
        const prevDim = appearanceDimKey(prev.value);
        const prevNorm = normVal(prev.value);
        if (prevNorm === incomingNorm) {
            if (!prev.quote && entry.quote) slots.set(k, { ...prev, ...entry });
            return;
        }
        if (prevNorm.includes(incomingNorm) && prev.value.length >= entry.value.length) return;
        const sameSingleDim = (dim === prevDim && (dim === 'hair' || dim === 'eyes' || dim === 'build' || dim === 'hair+eyes'));
        const supersedesSub = incomingNorm.includes(prevNorm) && entry.value.length > prev.value.length;
        if (sameSingleDim || supersedesSub) {
            slots.delete(k);
            const nextKey = `appearance/${dim}`;
            const updated = { ...entry, previousValue: prev.value };
            slots.set(nextKey, updated);
            if (transitions) {
                transitions.push({
                    field: 'appearance',
                    label: labels.appearance,
                    previousValue: prev.value,
                    value: entry.value,
                    floor: entry.floor ?? null,
                    storyTime: entry.storyTime || '',
                    source: entry.source || (entry.setting ? 'lorebook' : 'story'),
                    quote: entry.quote || ''
                });
            }
            return;
        }
    }
    if (existingKeys.length >= 4) {
        const oldest = existingKeys.reduce((a, b) => ((a[1].floor ?? -1) <= (b[1].floor ?? -1) ? a : b));
        slots.delete(oldest[0]);
    }
    slots.set(`appearance/${dim}`, { ...entry, previousValue: '' });
    if (transitions) {
        transitions.push({
            field: 'appearance',
            label: labels.appearance,
            previousValue: '',
            value: entry.value,
            floor: entry.floor ?? null,
            storyTime: entry.storyTime || '',
            source: entry.source || (entry.setting ? 'lorebook' : 'story'),
            quote: entry.quote || ''
        });
    }
}

function mergeOutfitSlot(slots, entry, { transitions = null } = {}) {
    const val = String(entry.value || '').trim();
    const quote = String(entry.quote || '');
    const accMatch = PURE_ACCESSORY_RE.exec(val);
    const outerMatch = !accMatch && OUTERWEAR_RE.exec(val);
    const isAddOuter = Boolean(outerMatch && ADD_OUTERWEAR_QUOTE_RE.test(quote) && !FULL_OUTFIT_SWAP_RE.test(quote));

    let slotKey = 'outfit/main';
    if (accMatch) {
        slotKey = 'outfit/acc:' + accMatch[1];
    } else if (isAddOuter) {
        slotKey = 'outfit/outer';
    } else {
        // Full outfit swap clears previous main + outerwear (accessories can stay unless overwritten)
        const prevMain = slots.get('outfit/main');
        const prevOuter = slots.get('outfit/outer');
        const prevVal = [prevMain?.value, prevOuter?.value].filter(Boolean).join('、');
        slots.delete('outfit/main');
        slots.delete('outfit/outer');
        if (prevMain?.value === val && (prevMain.quote || !entry.quote)) {
            slots.set('outfit/main', prevMain);
            return;
        }
        const updated = { ...entry, previousValue: prevVal && prevVal !== val ? prevVal : '' };
        slots.set('outfit/main', updated);
        if (transitions) {
            transitions.push({
                field: 'outfit',
                label: labels.outfit,
                previousValue: updated.previousValue,
                value: val,
                floor: entry.floor ?? null,
                storyTime: entry.storyTime || '',
                source: entry.source || (entry.setting ? 'lorebook' : 'story'),
                quote
            });
        }
        return;
    }

    const prev = slots.get(slotKey);
    if (prev?.value === val && (prev.quote || !entry.quote)) return;
    const updated = { ...entry, previousValue: prev && prev.value !== val ? prev.value : '' };
    slots.set(slotKey, updated);
    if (transitions) {
        transitions.push({
            field: 'outfit',
            label: labels.outfit,
            previousValue: updated.previousValue,
            value: val,
            floor: entry.floor ?? null,
            storyTime: entry.storyTime || '',
            source: entry.source || (entry.setting ? 'lorebook' : 'story'),
            quote
        });
    }
}

// The old editor has one appearance field. If a single named introduction
// contains both kinds of detail, retain the other literal clause as well.
function otherLook(r,name) {
    const quote=roleClause(r.quote);
    if (!name || !quote.startsWith(name) || r.source!=='story' || !r.value || hidden.test(quote) ||
        /[。！？].+|[他她你我“”]|似乎|原来|曾经|打算|没有|假如|如果/u.test(quote)) return;
    const current=sheetSlot('appearance',r.value,quote);
    const clauses=quote.slice(name.length).replace(/[。！]$/u,'').split(/[，,]/u);
    for (const clause of clauses) {
        const m=clause.match(/^(?:留着|有着|长着|穿着|戴着|身穿|披着)([\p{L}\d]{1,20}(?:发|辫子|眼睛|眼眸|疤痕|纹身|外套|制服|长袍|西装|长裙|眼镜|大褂|衬衫|风衣|大衣|披风|斗篷|便服|礼服))$/u);
        if (!m) continue;
        const field=sheetSlot('appearance',m[1],clause);
        if (field!==current) return {field,value:m[1],floor:r.floor,quote:r.quote};
    }
}

function splitAppearanceParts(rawValue, quote, stateField) {
    const cleanVal = String(rawValue || '').trim();
    if (!cleanVal) return [];
    const clauses = cleanVal.split(/[；;，,]/u).map(s => s.trim()).filter(Boolean);
    if (clauses.length <= 1) {
        return [{ field: sheetSlot('appearance', cleanVal, quote, stateField), value: cleanVal }];
    }
    const look = [];
    const worn = [];
    for (const clause of clauses) {
        const slot = sheetSlot('appearance', clause, quote, stateField);
        if (slot === 'outfit') worn.push(clause);
        else look.push(clause);
    }
    if (look.length && worn.length) {
        return [
            { field: 'appearance', value: look.join('，') },
            { field: 'outfit', value: worn.join('，') }
        ];
    }
    return [{ field: worn.length ? 'outfit' : 'appearance', value: cleanVal }];
}

// A profile revision may contain several body parts in one legacy field.
// Replay source changes rather than treating the latest combined value as
// fresh evidence for an older injury or for the person's stable appearance.
function profileRows(graph,id,limit,{includePrivate=false}={}) {
    const history=graph.getNpcProfileHistory(id).changes;
    const out=[];
    for (const r of history.reverse()) {
        if (r.floor>limit) continue;
        if (!includePrivate && r.key==='privateTraits') continue;
        const quote=r.quote||'';
        const source=r.factId&&graph.facts.get(r.factId);
        if (r.factId && blocked(graph,source)) continue;
        if (source?.sheetProof && (r.key==='role' || r.key==='status')) {
            // The compact editor folds identity into role and health into
            // status. Their dedicated rows below already carry that evidence.
            const claim=sheetEvidence(graph,source,quote,quote);
            if (claim?.ended || claim?.field==='identity' || (claim?.field==='health' && !claim.detail)) continue;
        }
        if (r.source==='manual'||!r.value) out.push({reset:r.key,floor:r.floor,source:r.source});
        if (!r.value) continue;
        if (r.key==='appearance') {
            const detail=otherLook(r,graph.npcs.get(id).name);
            if (detail) out.push(detail);
            for (const entry of splitAppearanceParts(r.value, quote, source?.state?.field)) {
                out.push({ field: entry.field, value: entry.value, detail: '', floor: r.floor, source: r.source, timestamp: source?.timestamp, quote });
            }
            continue;
        }
        const parts=r.key==='items' ? r.value.split(/[；;、]/u) :
            ['status','health','role','identity','affiliation','publicTraits','privateTraits'].includes(r.key)
                ? r.value.split(/[；;]/u) : [r.value];
        for (const piece of parts) {
            const value=piece.trim();
            if (!value) continue;
            if (r.key==='items') {
                out.push({field:'holder',item:value,value:id,floor:r.floor,source:r.source,quote});
                continue;
            }
            const part=(r.key==='health' || (r.key==='status' && r.source!=='manual')) && injuryPart(value);
            const field=part?'health':sheetSlot(r.key,value,quote,source?.state?.field);
            out.push({field,value,detail:part||'',floor:r.floor,source:r.source,timestamp:source?.timestamp,quote:part && !quote.includes(part)?'':quote});
        }
    }
    return out;
}

const rowOrderRank = r => r.reset ? 2 : r.source === 'manual' ? 3 : r.source === 'lorebook' ? 0 : 1;

function replayCharacterRows(graph, rawRows, { recordTransitions = false } = {}) {
    rawRows.sort((a, b) => (graph._compareStoryTimes?.(a, b) || 0) || ((a.floor ?? -1) - (b.floor ?? -1)) || (rowOrderRank(a) - rowOrderRank(b)));
    const slots = new Map();
    const transitions = recordTransitions ? [] : null;
    for (const r of rawRows) {
        if (r.reset) {
            for (const [k, prev] of slots) if (fieldFor(prev.field) === r.reset) slots.delete(k);
            continue;
        }
        const storyTime = typeof graph.normalizeStoryTime === 'function' ? graph.normalizeStoryTime(r.timestamp) : (r.timestamp || '');
        if (r.ended) {
            if (r.field === 'affiliation') {
                for (const [k, p] of slots) {
                    if (p.field === 'affiliation' && p.value === r.value) {
                        if (transitions) {
                            transitions.push({
                                field: 'affiliation', label: labels.affiliation, previousValue: p.value, value: '已脱离',
                                floor: r.floor ?? null, storyTime, source: r.source || 'story', quote: r.quote || ''
                            });
                        }
                        slots.delete(k);
                    }
                }
            } else {
                for (const [k, p] of slots) {
                    if (['role', 'office'].includes(p.field) && p.value === r.value) {
                        if (transitions) {
                            transitions.push({
                                field: p.field, label: labels[p.field] || p.field, previousValue: p.value, value: '已卸任',
                                floor: r.floor ?? null, storyTime, source: r.source || 'story', quote: r.quote || ''
                            });
                        }
                        slots.delete(k);
                    }
                }
            }
            continue;
        }
        if (r.removed && r.field === 'outfit') {
            for (const [k, p] of slots) {
                if (p.field !== 'outfit') continue;
                if (p.value === r.value || p.value.includes(r.value)) {
                    const remaining = p.value.split(/[、，,]/u).map(s => s.trim()).filter(s => s && !s.includes(r.value)).join('、');
                    if (remaining) slots.set(k, { ...p, value: remaining, floor: r.floor ?? p.floor });
                    else slots.delete(k);
                    if (transitions) {
                        transitions.push({
                            field: 'outfit', label: labels.outfit, previousValue: p.value, value: remaining || `脱下${r.value}`,
                            floor: r.floor ?? null, storyTime, source: r.source || 'story', quote: r.quote || ''
                        });
                    }
                }
            }
            continue;
        }

        const entry = { ...r, storyTime };
        if (!r.item) {
            if (r.field === 'role') {
                mergeIncrementalSlot(slots, 'role', entry, {
                    maxItems: 4,
                    replaceAll: r.source !== 'manual' && SWITCH_ROLE_RE.test(r.quote || ''),
                    transitions
                });
                continue;
            }
            if (r.field === 'office') {
                mergeIncrementalSlot(slots, 'office', entry, {
                    maxItems: 3,
                    replaceAll: r.source !== 'manual' && PROMOTE_OFFICE_RE.test(r.quote || ''),
                    transitions
                });
                continue;
            }
            if (r.field === 'identity') {
                mergeIncrementalSlot(slots, 'identity', entry, { maxItems: 3, transitions });
                continue;
            }
            if (r.field === 'affiliation') {
                mergeIncrementalSlot(slots, 'affiliation', entry, {
                    maxItems: 4,
                    replaceAll: r.source !== 'manual' && SWITCH_AFFILIATION_RE.test(r.quote || ''),
                    transitions
                });
                continue;
            }
            if (r.field === 'appearance') {
                mergeAppearanceSlot(slots, entry, { transitions });
                continue;
            }
            if (r.field === 'outfit') {
                mergeOutfitSlot(slots, entry, { transitions });
                continue;
            }
            if (r.field === 'publicTraits' || r.field === 'privateTraits') {
                mergeIncrementalSlot(slots, r.field, entry, { maxItems: 4, transitions });
                continue;
            }
        }

        const detailKey = r.field === 'health'
            ? (r.detail || injuryPart(r.value) || '')
            : (r.field === 'ability' ? r.detail : '');
        const key = r.field + '/' + (r.item || detailKey);
        const prev = slots.get(key);
        if (r.releasedBy && prev?.value !== r.releasedBy) continue;
        if (r.item && r.field === 'holder' && prev?.value !== r.value) slots.delete('location/' + r.item);
        if (prev?.value === r.value && (prev.quote || !r.quote)) continue;
        const stored = {
            ...entry,
            previousValue: prev && prev.value && prev.value !== r.value ? prev.value : ''
        };
        slots.set(key, stored);
        if (transitions && !r.item && Object.hasOwn(labels, r.field)) {
            transitions.push({
                field: r.field,
                label: labels[r.field],
                previousValue: stored.previousValue,
                value: r.value,
                floor: r.floor ?? null,
                storyTime,
                source: r.source || (r.setting ? 'lorebook' : 'story'),
                quote: r.quote || ''
            });
        }
    }
    return { slots, transitions: transitions || [] };
}

export function characterSheet(graph,id,floor=Infinity) {
    if (!graph.npcs.has(id) || graph.findExcludedNpc(id)) return [];
    const rows=profileRows(graph,id,floor,{includePrivate:false});
    for (const f of graph.facts.values()) {
        if (f.messageId>floor) continue;
        const itemOnPersona=f.roleChange?.field==='items' && !blocked(graph,f);
        // Older saves retain a verified transfer on the Persona projection.
        // Check the quote again before showing it on the recipient's sheet.
        const proof=f.sheetProof || (f.roleChange?.item && f.roleChange.quote);
        if (!itemOnPersona && !proof) continue;
        const c=asItemHolder(itemOnPersona?f.roleChange:sheetEvidence(graph,f,proof,proof));
        if (!c || (!c.item && c.id!==id)) continue;
        rows.push({...c,field:(c.field==='role'||c.field==='appearance'||(c.field==='status'&&c.detail))?c.detail:c.field,floor:f.messageId,timestamp:f.timestamp,source:'story'});
    }
    const { slots } = replayCharacterRows(graph, rows, { recordTransitions: false });
    const out=[];
    for (const row of slots.values()) {
        const {field,item,floor:rowFloor,quote}=row;
        if (!Object.hasOwn(labels,field) || field==='privateTraits') continue;
        let value=row.value;
        if (item) {
            if (field==='location') {
                if (!['owner','holder'].some(k=>slots.get(k+'/'+item)?.value===id)) continue;
                value=item+' · '+value;
            } else {
                if (value!==id) continue;
                value=item;
            }
        }
        out.push({field,label:labels[field],value,floor:rowFloor,quote,
            ...(item && {item,...(field==='location' && {location:row.value})}),
            ...(field==='health' && {part:row.detail || ''}),
            ...(row.source==='lorebook' && !quote && {setting:true})});
    }
    return out;
}

// A typed, reversible view of one character, computed only for the editor.
// Keep transfers in the fact ledger. A second inventory snapshot would go
// stale on a handoff or a swipe. Legacy composite fields remain readable.
export function characterProfile(graph,id,floor=Infinity) {
    const base=graph.getNpcProfileAtFloor(id,floor);
    const rows=characterSheet(graph,id,floor);
    const byKind=kind=>rows.filter(r=>r.field===kind);
    const items=new Map();
    for (const r of rows) {
        if (!r.item) continue;
        const item=items.get(r.item) || {name:r.item,held:false,owned:false,location:''};
        if (r.field==='holder') item.held=true;
        if (r.field==='owner') item.owned=true;
        if (r.field==='location') item.location=r.location;
        items.set(item.name,item);
    }
    const injuries=byKind('health').map(({part,value,floor:rowFloor,quote})=>({part,value,floor:rowFloor,quote}));
    const fields=Object.fromEntries(['identity','selfTitle','role','affiliation','appearance','status','health','items',
        'publicTraits','privateTraits'].map(key=>[key,base[key]]));
    const origins={};
    for (const key of ['identity','affiliation','health','items']) {
        const sources=byKind(key==='items'?'holder':key);
        fields[key]=sources.map(r=>r.value).join('；');
        const latest=sources.sort((a,b)=>(b.floor??-1)-(a.floor??-1))[0];
        if (latest) origins[key]={floor:latest.floor,source:latest.setting?'lorebook':'story'};
    }
    const selfTitleRows=byKind('selfTitle');
    if (selfTitleRows.length) {
        const latest=selfTitleRows.sort((a,b)=>(b.floor??-1)-(a.floor??-1))[0];
        if (latest) {
            fields.selfTitle=latest.value;
            origins.selfTitle={floor:latest.floor,source:latest.setting?'lorebook':'story'};
        }
    }
    // Classify only proven legacy values, never split free-form author edits.
    if (base.status) {
        fields.status=base.status.split(/[；;]/u).filter(v=>!injuryPart(v) &&
            !injuries.some(r=>r.value===v)).join('；');
    }
    const roleRows=[...byKind('role'),...byKind('office')];
    if (roleRows.length) {
        fields.role=roleRows.map(r=>r.value).join('；');
    } else if (base.role && !byKind('role').length && !byKind('office').length) {
        fields.role='';
    }
    if (fields.role && fields.role===fields.identity) fields.role='';
    const appRows=[...byKind('appearance'),...byKind('outfit')];
    if (appRows.length) {
        fields.appearance=appRows.map(r=>r.value).join('；');
    }
    const traitRows=byKind('publicTraits');
    if (traitRows.length) {
        fields.publicTraits=traitRows.map(r=>r.value).join('；');
    }
    const shown=new Set([fields.role??base.role,fields.appearance??base.appearance,fields.publicTraits??base.publicTraits,fields.status??base.status,
        fields.identity,fields.affiliation,fields.selfTitle??base.selfTitle, ...byKind('status').map(r=>r.value)]);
    const details=rows.filter(r=>!['identity','selfTitle','affiliation','health','holder','status'].includes(r.field) &&
        (r.item || !shown.has(r.value)));
    return {fields,origins,injuries,inventory:[...items.values()],details};
}

function latestPresentSceneLocation(graph, id, maxFloor = Infinity) {
    if (!graph?.events?.size || !id) return null;
    let best = null;
    for (const ev of graph.events.values()) {
        if (!ev || graph.isEventSourceDeleted?.(ev)) continue;
        const floor = Number.isInteger(ev.messageId) ? ev.messageId : -1;
        if (floor < 0 || floor > maxFloor) continue;
        const loc = typeof ev.location === 'string' ? ev.location.trim() : '';
        if (!loc || loc.length < 2 || loc.length > 48) continue;
        const present = (Array.isArray(ev.participants) && ev.participants.includes(id)) ||
            Boolean(graph.messagePresence?.get(floor)?.has(id));
        if (!present) continue;
        // Skip secret-only events where the character had no non-secret visibility, avoiding metadata leaks.
        const evFacts = [...(graph.facts?.values() || [])].filter(f => f.eventId === ev.id && !graph.isFactSourceDeleted?.(f));
        if (evFacts.length && evFacts.every(f => f.isSecret)) continue;
        const storyTime = typeof graph.normalizeStoryTime === 'function' ? graph.normalizeStoryTime(ev.timestamp) : (ev.timestamp || '');
        const cand = { value: loc, floor, storyTime, timestamp: ev.timestamp || '', source: 'scene', quote: '' };
        if (!best || (graph._compareStoryTimes?.(cand, best) || 0) > 0 || (cand.floor > best.floor)) {
            best = cand;
        }
    }
    return best;
}

function latestGraphContext(graph, maxFloor, rawRows) {
    let refFloor = Number.isFinite(maxFloor) ? maxFloor : -1;
    let latestDay = null;
    let latestEventFloor = -1;
    for (const ev of graph.events?.values() || []) {
        if (!ev || graph.isEventSourceDeleted?.(ev)) continue;
        const fl = Number.isInteger(ev.messageId) ? ev.messageId : -1;
        if (fl < 0 || fl > maxFloor) continue;
        if (!Number.isFinite(maxFloor) && fl > refFloor) refFloor = fl;
        const day = extractStoryDayIndex(ev.timestamp);
        if (day !== null && fl >= latestEventFloor) {
            latestEventFloor = fl;
            latestDay = day;
        }
    }
    if (!Number.isFinite(maxFloor)) {
        for (const fl of graph.coveredFloors?.keys?.() || []) {
            if (Number.isInteger(fl) && fl > refFloor) refFloor = fl;
        }
        for (const r of rawRows) {
            if (Number.isInteger(r.floor) && r.floor > refFloor) refFloor = r.floor;
        }
    }
    return { refFloor: refFloor >= 0 ? refFloor : 0, latestDay };
}

function storyDayAtFloor(graph, floor) {
    if (!Number.isInteger(floor) || !graph?.events?.size) return null;
    for (const ev of graph.events.values()) {
        if (ev && !graph.isEventSourceDeleted?.(ev) && ev.messageId === floor) {
            const d = extractStoryDayIndex(ev.timestamp);
            if (d !== null) return d;
        }
    }
    return null;
}

// Unified Role State & Continuity Engine: strictly separates stable traits from
// dynamic state with full provenance (floor, storyTime, quote, source, previousValue).
export function characterContinuityState(graph, id, maxFloor = Infinity) {
    const resolved = graph.npcs?.has(id) ? id : (typeof graph.resolveNpcId === 'function' ? graph.resolveNpcId(id) : id);
    const targetId = resolved || id;
    const base = Number.isFinite(maxFloor) ? graph.getNpcProfileAtFloor(targetId, maxFloor) : graph.getNpcProfile(targetId);
    const npcObj = targetId ? graph.npcs?.get(targetId) : null;
    const validNpc = Boolean(targetId && npcObj && !graph.findExcludedNpc?.(targetId));

    const rawRows = validNpc ? profileRows(graph, targetId, maxFloor, { includePrivate: true }) : [];
    if (validNpc) {
        for (const f of graph.facts.values()) {
            if (f.messageId > maxFloor) continue;
            const itemOnPersona = f.roleChange?.field === 'items' && !blocked(graph, f);
            const proof = f.sheetProof || (f.roleChange?.item && f.roleChange.quote);
            if (!itemOnPersona && !proof) continue;
            const c = asItemHolder(itemOnPersona ? f.roleChange : sheetEvidence(graph, f, proof, proof));
            if (!c || (!c.item && c.id !== targetId)) continue;
            rawRows.push({
                ...c,
                field: (c.field === 'role' || c.field === 'appearance' || (c.field === 'status' && c.detail)) ? c.detail : c.field,
                floor: f.messageId,
                timestamp: f.timestamp,
                source: 'story'
            });
        }
    }
    const { slots, transitions } = replayCharacterRows(graph, rawRows, { recordTransitions: true });
    const { refFloor, latestDay } = latestGraphContext(graph, maxFloor, rawRows);

    const byKind = kind => [...slots.values()].filter(r => r.field === kind);
    const makeSlot = (field, fallbackVal = '', { filter = null, joiner = '；' } = {}) => {
        const rawList = byKind(field);
        const list = filter ? rawList.filter(filter) : rawList;
        if (!list.length) {
            return fallbackVal
                ? { value: fallbackVal, floor: base.updatedAtMsg, storyTime: '', source: base.source || '', quote: '', previousValue: '' }
                : null;
        }
        const latest = list.reduce((a, b) => ((b.floor ?? -1) >= (a.floor ?? -1) ? b : a));
        return {
            value: list.map(r => r.value).join(joiner),
            floor: latest.floor ?? null,
            storyTime: latest.storyTime || '',
            source: latest.source || '',
            quote: latest.quote || '',
            previousValue: latest.previousValue || ''
        };
    };

    const identitySlot = makeSlot('identity', base.identity);
    const rawSelfTitleSlot = makeSlot('selfTitle', base.selfTitle);
    const selfTitleVariants = Array.isArray(base.selfTitleVariants)
        ? base.selfTitleVariants.filter(v => v && v !== rawSelfTitleSlot?.value)
        : [];
    const selfTitleSlot = rawSelfTitleSlot
        ? {
            ...rawSelfTitleSlot,
            ...(selfTitleVariants.length ? { variants: selfTitleVariants } : {}),
            ...(base.selfTitleUsage ? { usage: base.selfTitleUsage } : {})
        }
        : null;
    const affiliationSlot = makeSlot('affiliation', base.affiliation);
    let roleSlot = makeSlot('role', '');
    let officeSlot = makeSlot('office', '');
    if (!roleSlot && !officeSlot && base.role) {
        roleSlot = { value: base.role, floor: base.updatedAtMsg, storyTime: '', source: base.source || '', quote: '', previousValue: '' };
    }
    if (roleSlot && identitySlot && roleSlot.value === identitySlot.value) roleSlot = null;
    if (officeSlot && ((identitySlot && officeSlot.value === identitySlot.value) || (roleSlot && officeSlot.value === roleSlot.value))) {
        officeSlot = null;
    }

    let appearanceSlot = makeSlot('appearance', '');
    const outfitSlot = makeSlot('outfit', '', { joiner: '、' });
    if (!appearanceSlot && !outfitSlot && base.appearance) {
        appearanceSlot = { value: base.appearance, floor: base.updatedAtMsg, storyTime: '', source: base.source || '', quote: '', previousValue: '' };
    }

    const explicitLocSlot = makeSlot('whereabouts', '');
    const sceneLoc = validNpc ? latestPresentSceneLocation(graph, targetId, maxFloor) : null;
    let locationSlot = null;
    if (explicitLocSlot && (!sceneLoc || (explicitLocSlot.floor ?? -1) >= sceneLoc.floor)) {
        locationSlot = { ...explicitLocSlot, locationSource: 'explicit' };
    } else if (sceneLoc) {
        locationSlot = {
            ...sceneLoc,
            previousValue: explicitLocSlot && explicitLocSlot.value !== sceneLoc.value ? explicitLocSlot.value : '',
            locationSource: 'scene'
        };
    }

    // Lifecycle decay for transient mood: retire when > 8 floors old or >= 2 story days have elapsed without refresh.
    const rawMoodSlot = makeSlot('mood', '');
    let moodSlot = rawMoodSlot;
    if (rawMoodSlot && Number.isInteger(rawMoodSlot.floor)) {
        const floorAge = refFloor - rawMoodSlot.floor;
        const moodDay = extractStoryDayIndex(rawMoodSlot.storyTime) ?? storyDayAtFloor(graph, rawMoodSlot.floor);
        const dayGap = (latestDay !== null && moodDay !== null) ? (latestDay - moodDay) : null;
        if (floorAge > MOOD_MAX_FLOOR_AGE || (dayGap !== null && dayGap >= MOOD_MAX_DAY_GAP)) {
            moodSlot = null;
        }
    }

    // Lifecycle decay for recovered injuries: keep a short transition window (6 floors), then retire from active health.
    const activeHealthFilter = r => {
        if (!isRecoveredHealthValue(r.value)) return true;
        if (!Number.isInteger(r.floor)) return true;
        return (refFloor - r.floor) <= RECOVERED_HEALTH_GRACE_FLOORS;
    };
    const activeHealthRows = byKind('health').filter(activeHealthFilter);
    const hasAnyHealthSlot = byKind('health').length > 0;
    const healthSlot = makeSlot('health', hasAnyHealthSlot ? '' : base.health, { filter: activeHealthFilter });
    const injuries = activeHealthRows.map(r => ({
        part: r.detail || injuryPart(r.value) || '',
        value: r.value,
        floor: r.floor ?? null,
        storyTime: r.storyTime || '',
        quote: r.quote || '',
        previousValue: r.previousValue || ''
    }));
    const healthVal = healthSlot?.value || '';
    const healthParts = new Set(healthVal.split(/[；;]/u).map(injuryPart).filter(Boolean));
    const allHealthParts = new Set(byKind('health').map(r => r.detail || injuryPart(r.value)).filter(Boolean));
    const rawStatusSlot = makeSlot('status', base.status);
    const cleanStatusVal = (rawStatusSlot?.value || '').split(/[；;]/u).filter(v => {
        const part = injuryPart(v);
        return v &&
            !(healthVal && healthVal.includes(v)) &&
            !(part && (healthParts.has(part) || allHealthParts.has(part))) &&
            !(rawMoodSlot?.value && rawMoodSlot.value === v) &&
            !(locationSlot?.value && locationSlot.value === v);
    }).join('；');
    const statusSlot = cleanStatusVal ? { ...rawStatusSlot, value: cleanStatusVal } : null;

    const publicTraitsSlot = makeSlot('publicTraits', base.publicTraits);
    const privateTraitsSlot = makeSlot('privateTraits', base.privateTraits);

    const abilityChanges = byKind('ability').map(r => ({
        value: r.value,
        floor: r.floor ?? null,
        storyTime: r.storyTime || '',
        source: r.source || 'story',
        quote: r.quote || ''
    }));

    const itemMap = new Map();
    for (const r of slots.values()) {
        if (!r.item) continue;
        if (r.field === 'location') {
            if (!['owner', 'holder'].some(k => slots.get(k + '/' + r.item)?.value === targetId)) continue;
        } else if (r.value !== targetId) {
            continue;
        }
        const entry = itemMap.get(r.item) || { name: r.item, held: false, owned: false, location: '', floor: r.floor ?? null, quote: r.quote || '' };
        if (r.field === 'holder') entry.held = true;
        if (r.field === 'owner') entry.owned = true;
        if (r.field === 'location') entry.location = r.value;
        if ((r.floor ?? -1) >= (entry.floor ?? -1)) {
            entry.floor = r.floor ?? entry.floor;
            if (r.quote) entry.quote = r.quote;
        }
        itemMap.set(r.item, entry);
    }

    const relMap = validNpc && typeof graph.getNpcRelationsAtFloor === 'function'
        ? graph.getNpcRelationsAtFloor(targetId, maxFloor, false) || {}
        : {};
    const relations = Object.entries(relMap)
        .filter(([t, r]) => t && !t.startsWith('@user:') && r && (r.kind || r.stance || r.trust || r.note || r.addressAs))
        .map(([target, r]) => ({
            target,
            kind: r.kind || '',
            stance: r.stance || '',
            trust: r.trust || '',
            addressAs: r.addressAs || '',
            ...(Array.isArray(r.addressVariants) && r.addressVariants.length ? { addressVariants: [...r.addressVariants] } : {}),
            polarity: r.polarity || 'neutral',
            note: r.note || '',
            floor: Number.isInteger(r.updatedAtMsg) ? r.updatedAtMsg : null
        }))
        .sort((a, b) => (b.floor ?? -1) - (a.floor ?? -1));

    return {
        npcId: targetId || '',
        asOfFloor: Number.isFinite(maxFloor) ? maxFloor : null,
        stable: {
            identity: identitySlot,
            selfTitle: selfTitleSlot,
            appearance: appearanceSlot,
            role: roleSlot,
            affiliation: affiliationSlot,
            publicTraits: publicTraitsSlot,
            privateTraits: privateTraitsSlot,
            baseAbilities: Array.isArray(npcObj?.abilities) ? [...npcObj.abilities] : []
        },
        dynamic: {
            location: locationSlot,
            outfit: outfitSlot,
            mood: moodSlot,
            office: officeSlot,
            status: statusSlot,
            health: healthSlot,
            injuries,
            abilityChanges,
            heldItems: [...itemMap.values()],
            relations
        },
        transitions: transitions.slice(-24),
        protectedFields: [],
        manualFields: base.manualFields || []
    };
}

// Single source of truth shared between UI profile projection and LLM prompt
// injection. Preserves stable traits (appearance, role) alongside current
// dynamic state (outfit, office, mood, location, per-part injuries, status)
// at any floor, while never projecting inventory items into prompt profiles.
export function effectiveProfileProjection(graph, id, maxFloor = Infinity) {
    const state = characterContinuityState(graph, id, maxFloor);
    return {
        identity: state.stable.identity?.value || '',
        selfTitle: state.stable.selfTitle?.value || '',
        selfTitleVariants: Array.isArray(state.stable.selfTitle?.variants) ? [...state.stable.selfTitle.variants] : [],
        affiliation: state.stable.affiliation?.value || '',
        role: state.stable.role?.value || '',
        office: state.dynamic.office?.value || '',
        appearance: state.stable.appearance?.value || '',
        outfit: state.dynamic.outfit?.value || '',
        location: state.dynamic.location?.value || '',
        locationSource: state.dynamic.location?.locationSource || '',
        mood: state.dynamic.mood?.value || '',
        health: state.dynamic.health?.value || '',
        status: state.dynamic.status?.value || '',
        abilityChanges: state.dynamic.abilityChanges.map(a => a.value),
        publicTraits: state.stable.publicTraits?.value || '',
        privateTraits: state.stable.privateTraits?.value || '',
        protectedFields: [],
        manualFields: state.manualFields || [],
        continuity: state
    };
}
