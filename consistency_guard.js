// Zero-cost local post-reply consistency guard & silent next-turn calibration.
// Strict invariants:
// 1. Zero LLM / embedding API calls, <3ms execution on clean prose.
// 2. High-precision detectors with explicit plot-twist / flashback exemptions.
// 3. NEVER repeat secret content or secret keywords in calibration prompts (anti-leak iron rule).

import { characterContinuityState } from './character_sheet.js';
import { splitBalancedSentences, words } from './graph_primitives.js';
import { isEdgeLeakQuarantined } from './recall_feedback.js';

const COLOR_BUCKETS = [
    { group: 'silver_white', label: '银/白', re: /(?:银白|雪白|霜白|纯白|苍白|银|白|雪|霜)/u },
    { group: 'gray', label: '灰', re: /(?:银灰|灰白|烟灰|浅灰|深灰|炭灰|灰)/u },
    { group: 'black', label: '黑/乌', re: /(?:漆黑|乌黑|墨黑|玄黑|黑|乌|墨|玄)/u },
    { group: 'gold', label: '金/黄', re: /(?:淡金|浅金|暗金|金黄|灿金|琥珀|亚麻|金|黄)/u },
    { group: 'pink', label: '粉', re: /(?:樱粉|桃粉|浅粉|粉红|粉)/u },
    { group: 'orange', label: '橙/橘', re: /(?:橙红|橘红|橙|橘)/u },
    { group: 'red', label: '红/绯', re: /(?:酒红|暗红|绯红|朱红|赤红|火红|猩红|绛|绯|赤|红)/u },
    { group: 'blue', label: '蓝/靛', re: /(?:冰蓝|深蓝|浅蓝|蔚蓝|天蓝|海蓝|靛蓝|靛|蓝)/u },
    { group: 'green', label: '绿/碧', re: /(?:墨绿|翠绿|浅绿|深绿|碧绿|翠|碧|绿)/u },
    { group: 'purple', label: '紫', re: /(?:淡紫|深紫|暗紫|紫罗兰|薰衣草|紫)/u },
    { group: 'brown', label: '棕/褐', re: /(?:深棕|浅棕|茶褐|栗褐|咖啡|茶色|棕|褐|栗)/u }
];

// Close shades that authors often interchange in narrative prose.
const COMPATIBLE_COLOR_PAIRS = new Set([
    'gray|silver_white',
    'silver_white|gray',
    'brown|gold',
    'gold|brown',
    'orange|red',
    'red|orange',
    'pink|red',
    'red|pink'
]);

const HAIR_COLOR_RE = /(银白|雪白|霜白|纯白|银灰|灰白|烟灰|漆黑|乌黑|墨黑|淡金|浅金|暗金|金黄|亚麻|酒红|暗红|绯红|朱红|赤红|冰蓝|深蓝|浅蓝|蔚蓝|墨绿|翠绿|浅绿|碧绿|淡紫|深紫|暗紫|深棕|浅棕|茶褐|樱粉|桃粉|粉红|橙红|橘红|[银白灰黑乌墨玄金黄红赤绯蓝靛绿翠碧紫棕褐栗粉橙橘])(?:色的?)?(?:长发|短发|卷发|直发|碎发|发丝|发梢|发尾|鬓发|头发|马尾|发辫|刘海|秀发|发)/gu;
const EYE_COLOR_RE = /(银白|雪白|银灰|灰白|烟灰|漆黑|乌黑|墨黑|淡金|浅金|暗金|金黄|琥珀|酒红|暗红|绯红|朱红|赤红|冰蓝|深蓝|浅蓝|蔚蓝|墨绿|翠绿|浅绿|碧绿|淡紫|深紫|暗紫|深棕|浅棕|茶褐|樱粉|桃粉|粉红|橙红|橘红|[银白灰黑乌墨金黄红赤绯蓝靛绿翠碧紫棕褐栗粉橙橘])(?:色的?)?(?:双瞳|眼瞳|瞳孔|眼眸|双眸|眸子|眼珠|虹膜|瞳|眸|眼)/gu;
const HAIR_EXEMPT_RE = /染(?:了|成|过|发|红|黑|白|金|蓝)?|血染|沾染|假发|漂白|褪色|美瞳|隐形眼镜|瞳片|变色|曾经|从前|当年|以前|小时候|年少|仿佛|似乎|像是|宛如|灯光下|烛光下|月光下|阳光下|逆光|阴影里|光影|映成|映得|白了头|一夜白头|苍老|易容|伪装|化妆|遮住|看不清/u;

const ITEM_USE_RE = /(?:掏出|拿出|摸出|取出|递出|递给|举起|亮出|挥舞|拔出|抽出|翻出|出示|展示|打开了?|解开了?|插进|插入|紧握着?|攥着|握着|手里拿着|手中拿着|腰间解下|从(?:怀里|怀中|袖中|袖里|口袋|衣袋|包里|腰间|身上)(?:掏|拿|摸|取)出)/u;
const ITEM_RETRIEVE_OR_MISSING_RE = /(?:找回|捡回|拿回|夺回|抢回|要回|重新拿到|重新获得|归还|还给|交还|送回|失而复得|买回|找到|拾起|捡起|递回|塞回|假装|回忆|当年|曾经|以前|丢了|弄丢|遗失|不见了|没了|早已不在|不在身上|找不到|翻遍|空空如也|扑了个空|早就给|已经给|交给了|借给了|托付给|想起那|提到那)/u;

const DEATH_STATE_RE = /(?:已死亡|已身亡|已故|去世|身亡|战死|丧命|阵亡|殒命|气绝|毙命|死于|已经死了|早已死去|死亡)/u;
const NOT_DEAD_RE = /(?:假死|未死|没死|差点死|濒死|起死回生|复活|生还|并未死|死里逃生|假装死亡)/u;
const DEAD_ACTOR_ACTION_RE = /(?:说道?|问道?|笑道?|喊道?|叫道?|叹道?|唤道?|开口|回答|低声|轻声|冷声|推门|走进|走来|走近|站起身|起身|抬手|伸手|握住|看向|望向|转身|微笑|点头|摇头|拍了拍|拦住|走上前|坐在|站着|说道|说|问|答)/u;
const DEAD_EXEMPT_RE = /(?:回忆|想起|记忆中|记忆里|当年|生前|从前|昔日|曾经|梦中|梦里|噩梦|幻觉|幻影|幻象|幽灵|鬼魂|亡魂|遗言|遗书|遗物|遗像|照片|画像|留影|录音|录像|碑文|墓前|墓碑|仿佛听见|仿佛看见|恍惚间|像极了|如果.{0,8}还在|若.{0,8}还活着|死前|临终|临死)/u;

const DIRECT_QUOTE_RE = /[“「『"]([^”」』"\r\n]{4,220})[”」』"]/gu;
const SPEECH_INTRO_RE = /(?:说道?|问道?|笑道?|喊道?|叫道?|叹道?|唤道?|开口|回答|回应|低声|轻声|冷声|冷笑|沉声|脱口|喃喃|插话|嘀咕|提醒|质问|追问|反问|道|说|问)/u;

const SECRET_STOPWORDS = new Set([
    '秘密', '事情', '真相', '其实', '知道', '发现', '告诉', '这里', '那里', '今天', '明天', '昨天',
    '时候', '地方', '自己', '什么', '怎么', '已经', '没有', '可以', '因为', '所以', '但是', '不过',
    '那个', '这个', '东西', '一样', '一直', '起来', '下来', '出来', '进去', '回来', '过去', '可能',
    '应该', '必须', '还是', '或者', '突然', '终于', '原来', '现在', '以前', '以后', '之后', '之前',
    '期间', '问题', '办法', '消息', '关系', '身份', '决定', '计划', '房间', '里面', '外面', '有人',
    '大家', '我们', '你们', '他们', '她们', '一个人', '一件事', '为什么', '怎么会', '不要', '不能',
    '不是', '不会', '真的', '确实', '难道', '如果', '虽然', '只是', '居然', '竟然', '一直', '从来',
    '刚才', '刚刚', '正在', '马上', '立刻', '非常', '十分', '特别', '有些', '一点', '一下', '所有',
    '任何', '别人', '其他人', '对方', '身边', '面前', '背后', '手中', '手里', '心中', '心里'
]);

function classifyColor(token) {
    if (!token) return null;
    for (const bucket of COLOR_BUCKETS) {
        if (bucket.re.test(token)) return bucket;
    }
    return null;
}

function colorsConflict(baseGroups, proseGroup) {
    if (!baseGroups.size || !proseGroup) return false;
    if (baseGroups.has(proseGroup)) return false;
    for (const bg of baseGroups) {
        if (COMPATIBLE_COLOR_PAIRS.has(`${bg}|${proseGroup}`)) return false;
    }
    return true;
}

function extractColorTraits(text, kind) {
    const out = [];
    if (!text) return out;
    const re = kind === 'hair' ? new RegExp(HAIR_COLOR_RE.source, 'gu') : new RegExp(EYE_COLOR_RE.source, 'gu');
    for (const m of String(text).matchAll(re)) {
        const bucket = classifyColor(m[1]);
        if (bucket) out.push({ group: bucket.group, label: bucket.label, matched: m[0] });
    }
    return out;
}

function npcLabels(graph, npcId) {
    const npc = graph?.npcs?.get(npcId);
    const out = [];
    const seen = new Set();
    const push = raw => {
        const s = typeof raw === 'string' ? raw.trim() : '';
        if (!s || /^@user:/i.test(s) || s.length < 2 || seen.has(s)) return;
        seen.add(s);
        out.push(s);
    };
    push(npc?.name);
    push(npcId);
    for (const a of Array.isArray(npc?.aliases) ? npc.aliases : []) push(a);
    return out.sort((a, b) => b.length - a.length);
}

function sentenceMentionsLabels(sent, labels, allOtherLongerLabels = []) {
    for (const lbl of labels) {
        let idx = sent.indexOf(lbl);
        while (idx >= 0) {
            const shadowed = allOtherLongerLabels.some(other => {
                if (other.length <= lbl.length || !other.includes(lbl)) return false;
                const off = other.indexOf(lbl);
                return idx >= off && sent.slice(idx - off, idx - off + other.length) === other;
            });
            if (!shadowed) return { label: lbl, index: idx };
            idx = sent.indexOf(lbl, idx + lbl.length);
        }
    }
    return null;
}

function splitItemText(raw) {
    if (!raw || typeof raw !== 'string') return [];
    return raw
        .split(/[、，,;；\n/]+/u)
        .map(s => s.replace(/[（(][^）)]*[）)]/gu, '').replace(/^(?:持有|随身携带|携带|拥有|一把|一枚|一块|一张|一本|一件|一根|一条|一支|一个)/u, '').trim())
        .filter(s => s.length >= 2 && s.length <= 16 && !/^(?:无|暂无|无物品|空|未知|若干|一些|物品|道具|随身物品)$/u.test(s));
}

function collectLostItems(graph, npcId, baselineFloor, currentFloor, committedChanges = null) {
    const baseline = characterContinuityState(graph, npcId, baselineFloor);
    const current = characterContinuityState(graph, npcId, currentFloor);
    const baseProfile = graph.getNpcProfileAtFloor?.(npcId, baselineFloor) || {};
    const curProfile = graph.getNpcProfileAtFloor?.(npcId, currentFloor) || {};

    const npc = graph.npcs?.get(npcId);
    const everHeld = new Set();
    let latestBaseItemsFloor = -1;
    let latestCurItemsFloor = -1;
    for (const rev of npc?.profile?.revisions || []) {
        if (!rev) continue;
        if (rev.floor <= baselineFloor) {
            if (typeof rev.prev?.items === 'string') {
                for (const it of splitItemText(rev.prev.items)) everHeld.add(it);
            }
            if (typeof rev.next?.items === 'string') {
                for (const it of splitItemText(rev.next.items)) everHeld.add(it);
                if (rev.floor > latestBaseItemsFloor) latestBaseItemsFloor = rev.floor;
            }
        }
        if (rev.floor <= currentFloor && typeof rev.next?.items === 'string' && rev.floor > latestCurItemsFloor) {
            latestCurItemsFloor = rev.floor;
        }
    }

    const baseProfileItems = new Set(splitItemText(baseProfile.items));
    const curProfileItems = new Set(splitItemText(curProfile.items));

    const currentlyHeld = new Set(baseProfileItems);
    for (const it of baseline.dynamic?.heldItems || []) {
        if (!it?.name || !it.held) continue;
        if (latestBaseItemsFloor >= 0 && Number.isInteger(it.floor) && it.floor < latestBaseItemsFloor && !baseProfileItems.has(it.name)) {
            continue;
        }
        currentlyHeld.add(it.name);
    }

    const heldAfterCurrent = new Set(curProfileItems);
    for (const it of current.dynamic?.heldItems || []) {
        if (!it?.name || !it.held) continue;
        if (latestCurItemsFloor >= 0 && Number.isInteger(it.floor) && it.floor < latestCurItemsFloor && !curProfileItems.has(it.name)) {
            continue;
        }
        heldAfterCurrent.add(it.name);
    }
    for (const it of committedChanges?.retrievedItems || []) heldAfterCurrent.add(it);

    for (const fact of graph.facts?.values() || []) {
        if (!fact || graph.isFactSourceDeleted?.(fact) || fact.messageId > baselineFloor) continue;
        const rc = fact.roleChange;
        if (rc?.item && (rc.holder === npcId || rc.releasedBy === npcId || rc.id === npcId || rc.owner === npcId)) {
            everHeld.add(String(rc.item).trim());
        }
        if (fact.state?.field === 'holder' && fact.state?.entity) {
            const val = graph.resolveNpcId?.(fact.state.value) || fact.state.value;
            if (val === npcId) everHeld.add(String(fact.state.entity).trim());
        }
    }

    const lost = [];
    for (const item of everHeld) {
        if (!item || item.length < 2 || item.length > 16) continue;
        if (currentlyHeld.has(item) || heldAfterCurrent.has(item)) continue;
        lost.push(item);
    }
    return lost;
}

function buildNpcNameTokenSet(graph) {
    const names = new Set();
    for (const [id, npc] of graph?.npcs || []) {
        for (const raw of [id, npc?.name, ...(Array.isArray(npc?.aliases) ? npc.aliases : [])]) {
            const s = typeof raw === 'string' ? raw.trim() : '';
            if (!s || /^@user:/i.test(s)) continue;
            names.add(s.toLowerCase());
            if (/^[\p{Script=Han}]{2,4}$/u.test(s)) {
                names.add(s.slice(-2).toLowerCase());
            }
        }
    }
    return names;
}

function extractDistinctiveTokens(fact, nameTokens) {
    const rawCands = [];
    for (const e of Array.isArray(fact.entities) ? fact.entities : []) {
        if (typeof e === 'string' && e.trim().length >= 2) rawCands.push(e.trim());
    }
    for (const k of Array.isArray(fact.keywords) ? fact.keywords : []) {
        if (typeof k === 'string' && k.trim().length >= 2) rawCands.push(k.trim());
    }
    const content = String(fact.content || '');
    for (const tok of words(content)) {
        if (tok.length >= 2) rawCands.push(tok);
    }
    // Also keep explicit 2-5 char Han phrases inside quotes or proper compounds.
    for (const m of content.matchAll(/[「“『"]([^」”』"]{2,10})[」”』"]/gu)) {
        rawCands.push(m[1].trim());
    }
    const filtered = [];
    const seen = new Set();
    for (const raw of rawCands) {
        const s = String(raw || '').trim();
        const low = s.toLowerCase();
        if (s.length < 2 || s.length > 16) continue;
        if (seen.has(low) || SECRET_STOPWORDS.has(s) || nameTokens.has(low)) continue;
        if (/^\d+$/.test(s)) continue;
        seen.add(low);
        filtered.push(s);
    }
    // Prefer longer, more distinctive tokens first.
    return filtered.sort((a, b) => b.length - a.length);
}

function extractAttributedQuotes(prose, graph, candidateIds, { isSceneMode = false, activeNpc = '' } = {}) {
    const out = [];
    const labelMap = new Map();
    const allLabels = [];
    for (const id of candidateIds) {
        const lbls = npcLabels(graph, id);
        labelMap.set(id, lbls);
        for (const l of lbls) allLabels.push(l);
    }
    const sentences = splitBalancedSentences(prose);
    for (const rawSent of sentences) {
        const sent = rawSent.trim();
        if (!sent) continue;
        const quotes = [...sent.matchAll(new RegExp(DIRECT_QUOTE_RE.source, 'gu'))];
        if (!quotes.length) continue;

        for (const qm of quotes) {
            const quoteText = String(qm[1] || '').trim();
            if (quoteText.length < 4) continue;
            const before = sent.slice(0, qm.index);
            const after = sent.slice(qm.index + qm[0].length);
            let speakerId = '';
            let bestPos = -1;

            // Check explicit attribution immediately before quote.
            for (const [id, lbls] of labelMap) {
                const hit = sentenceMentionsLabels(before, lbls, allLabels);
                if (hit && hit.index >= bestPos) {
                    const tail = before.slice(hit.index + hit.label.length);
                    if (tail.length <= 28 && (SPEECH_INTRO_RE.test(tail) || /[：:，,]\s*$/u.test(before))) {
                        bestPos = hit.index;
                        speakerId = id;
                    }
                }
            }
            // Check post-quote attribution ("...", 沈星说道).
            if (!speakerId && after) {
                let earliest = Infinity;
                for (const [id, lbls] of labelMap) {
                    const hit = sentenceMentionsLabels(after, lbls, allLabels);
                    if (hit && hit.index <= 14 && hit.index < earliest && SPEECH_INTRO_RE.test(after.slice(hit.index))) {
                        earliest = hit.index;
                        speakerId = id;
                    }
                }
            }
            // Single-speaker fallback when no other NPC is named as speaker in the sentence.
            if (!speakerId && !isSceneMode && activeNpc && labelMap.has(activeNpc)) {
                const anyOtherMentioned = [...labelMap.entries()].some(([id, lbls]) =>
                    id !== activeNpc && Boolean(sentenceMentionsLabels(before + ' ' + after, lbls, allLabels))
                );
                if (!anyOtherMentioned) speakerId = activeNpc;
            }
            if (speakerId) {
                out.push({ speakerId, quoteText, sentence: sent });
            }
        }
    }
    return out;
}

/**
 * Pure local zero-cost post-reply consistency guard.
 * Checks 4 high-precision invariants against baseline floor (floor - 1):
 * 1. trait_conflict: mutually exclusive hair/eye color vs stable appearance
 * 2. item_conflict: using a previously held item that was later lost/transferred
 * 3. presence_conflict: deceased NPC speaking/acting in present scene
 * 4. secret_leak: unauthorized NPC direct speech hitting >=2 distinctive secret tokens
 */
export function checkReplyConsistency(graph, {
    floor,
    prose = '',
    activeNpc = '',
    sceneNpcs = [],
    presentNpcs = [],
    isSceneMode = false,
    committedChanges = null,
    recentPublicText = ''
} = {}) {
    const startMs = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    const findings = [];
    if (!graph || !prose || typeof prose !== 'string' || !Number.isInteger(floor) || floor < 1) {
        return { floor: Number.isInteger(floor) ? floor : -1, findings, elapsedMs: 0 };
    }
    const baselineFloor = floor - 1;
    const sentences = splitBalancedSentences(prose);
    if (!sentences.length) return { floor, findings, elapsedMs: 0 };

    const activeResolved = activeNpc ? (graph.npcs?.has(activeNpc) ? activeNpc : graph.resolveNpcId?.(activeNpc) || '') : '';
    const candidateSet = new Set();
    for (const id of [...(Array.isArray(sceneNpcs) ? sceneNpcs : []), ...(Array.isArray(presentNpcs) ? presentNpcs : []), activeResolved]) {
        const res = id ? (graph.npcs?.has(id) ? id : graph.resolveNpcId?.(id)) : '';
        if (res && graph.npcs?.has(res) && !graph.findExcludedNpc?.(res) && !graph.isNpcArchived?.(res)) {
            candidateSet.add(res);
        }
    }
    for (const [id] of graph.npcs || []) {
        if (graph.findExcludedNpc?.(id) || graph.isNpcArchived?.(id)) continue;
        const lbls = npcLabels(graph, id);
        if (lbls.some(l => prose.includes(l))) candidateSet.add(id);
    }

    const allLabels = [];
    const labelsByNpc = new Map();
    for (const [id] of graph.npcs || []) {
        const lbls = npcLabels(graph, id);
        labelsByNpc.set(id, lbls);
        for (const l of lbls) allLabels.push(l);
    }

    const updatedAppearanceSet = new Set(committedChanges?.updatedAppearanceNpcs || []);
    const seenIds = new Set();
    const addFinding = (f) => {
        if (!f || !f.id || seenIds.has(f.id)) return;
        seenIds.add(f.id);
        findings.push(f);
    };

    // 1. Stable appearance (hair / eye color) hard conflicts
    for (const npcId of candidateSet) {
        const npc = graph.npcs.get(npcId);
        const npcName = npc?.name || npcId;
        if (updatedAppearanceSet.has(npcId)) continue;
        const hadAppearanceRevOnFloor = Array.isArray(npc?.profile?.revisions) &&
            npc.profile.revisions.some(r => r && r.floor === floor && r.next && Object.hasOwn(r.next, 'appearance'));
        if (hadAppearanceRevOnFloor) continue;

        const baseline = characterContinuityState(graph, npcId, baselineFloor);
        const baseApp = baseline.stable?.appearance?.value || '';
        if (!baseApp) continue;

        const baseHair = extractColorTraits(baseApp, 'hair');
        const baseEye = extractColorTraits(baseApp, 'eye');
        if (!baseHair.length && !baseEye.length) continue;

        const baseHairGroups = new Set(baseHair.map(x => x.group));
        const baseEyeGroups = new Set(baseEye.map(x => x.group));
        const lbls = labelsByNpc.get(npcId) || [];

        for (const rawSent of sentences) {
            const sent = rawSent.trim();
            if (!sent || HAIR_EXEMPT_RE.test(sent)) continue;
            if (!sentenceMentionsLabels(sent, lbls, allLabels)) continue;

            if (baseHairGroups.size) {
                for (const found of extractColorTraits(sent, 'hair')) {
                    if (colorsConflict(baseHairGroups, found.group)) {
                        const baseDesc = baseHair.map(x => x.matched).join('/');
                        addFinding({
                            id: `trait_conflict:${npcId}:hair`,
                            kind: 'trait_conflict',
                            severity: 'medium',
                            npcId,
                            npcName,
                            isProtagonist: Boolean(graph.isProtagonistId?.(npcId)),
                            floor,
                            summary: `${npcName}固有发色为「${baseDesc}」，本楼描写出现「${found.matched}」`,
                            calibrationHint: `【状态校准】${npcName}固有外貌为「${baseDesc}」，上轮误写为「${found.matched}」，后续请自然保持原貌。`,
                            excerpt: sent.slice(0, 80),
                            detail: { trait: 'hair', expected: baseDesc, found: found.matched }
                        });
                        break;
                    }
                }
            }
            if (baseEyeGroups.size) {
                for (const found of extractColorTraits(sent, 'eye')) {
                    if (colorsConflict(baseEyeGroups, found.group)) {
                        const baseDesc = baseEye.map(x => x.matched).join('/');
                        addFinding({
                            id: `trait_conflict:${npcId}:eye`,
                            kind: 'trait_conflict',
                            severity: 'medium',
                            npcId,
                            npcName,
                            isProtagonist: Boolean(graph.isProtagonistId?.(npcId)),
                            floor,
                            summary: `${npcName}固有瞳色为「${baseDesc}」，本楼描写出现「${found.matched}」`,
                            calibrationHint: `【状态校准】${npcName}固有外貌为「${baseDesc}」，上轮误写为「${found.matched}」，后续请自然保持原貌。`,
                            excerpt: sent.slice(0, 80),
                            detail: { trait: 'eye', expected: baseDesc, found: found.matched }
                        });
                        break;
                    }
                }
            }
        }
    }

    // 2. Lost / transferred item used out of thin air
    for (const npcId of candidateSet) {
        const lostItems = collectLostItems(graph, npcId, baselineFloor, floor, committedChanges);
        if (!lostItems.length) continue;
        const npc = graph.npcs.get(npcId);
        const npcName = npc?.name || npcId;
        const isProtag = Boolean(graph.isProtagonistId?.(npcId));
        const lbls = labelsByNpc.get(npcId) || [];

        for (const itemName of lostItems) {
            if (!prose.includes(itemName)) continue;
            // Exempt if anywhere in this turn's prose the item is explicitly retrieved/returned/noted missing.
            const itemSentences = sentences.filter(s => s.includes(itemName));
            if (itemSentences.some(s => ITEM_RETRIEVE_OR_MISSING_RE.test(s))) continue;

            for (const rawSent of itemSentences) {
                const sent = rawSent.trim();
                if (!ITEM_USE_RE.test(sent)) continue;
                const actorMatched = Boolean(sentenceMentionsLabels(sent, lbls, allLabels)) ||
                    (isProtag && /(?:^|[，,。；\s])(?:你|我)/u.test(sent));
                if (!actorMatched) continue;
                addFinding({
                    id: `item_conflict:${npcId}:${itemName}`,
                    kind: 'item_conflict',
                    severity: 'medium',
                    npcId,
                    npcName,
                    isProtagonist: isProtag,
                    floor,
                    summary: `${npcName}此前已失去「${itemName}」，本楼却直接使用该物品`,
                    calibrationHint: `【状态校准】${npcName}此前已不再持有「${itemName}」，上轮误写为直接使用，后续请自然圆回或按未持有续写。`,
                    excerpt: sent.slice(0, 80),
                    detail: { item: itemName }
                });
                break;
            }
        }
    }

    // 3. Deceased character appearing & acting in present tense
    for (const [npcId, npc] of graph.npcs || []) {
        if (graph.findExcludedNpc?.(npcId)) continue;
        const lbls = labelsByNpc.get(npcId) || [];
        if (!lbls.length || !lbls.some(l => prose.includes(l))) continue;

        const baseline = characterContinuityState(graph, npcId, baselineFloor);
        const stateText = [baseline.dynamic?.health?.value, baseline.dynamic?.status?.value].filter(Boolean).join('；');
        if (!stateText || !DEATH_STATE_RE.test(stateText) || NOT_DEAD_RE.test(stateText)) continue;

        const current = characterContinuityState(graph, npcId, floor);
        const curStateText = [current.dynamic?.health?.value, current.dynamic?.status?.value].filter(Boolean).join('；');
        if (NOT_DEAD_RE.test(curStateText)) continue;

        const npcName = npc?.name || npcId;
        for (const rawSent of sentences) {
            const sent = rawSent.trim();
            if (!sent || DEAD_EXEMPT_RE.test(sent)) continue;
            const hit = sentenceMentionsLabels(sent, lbls, allLabels);
            if (!hit) continue;
            const after = sent.slice(hit.index + hit.label.length, hit.index + hit.label.length + 24);
            const hasDirectAction = DEAD_ACTOR_ACTION_RE.test(after) ||
                /^[，,：:\s]{0,6}[“「『"]/u.test(after);
            if (!hasDirectAction) continue;
            addFinding({
                id: `presence_conflict:${npcId}`,
                kind: 'presence_conflict',
                severity: 'high',
                npcId,
                npcName,
                floor,
                summary: `${npcName}档案已记身故，本楼却以当前在场人物身份发言/行动`,
                calibrationHint: `【状态校准】${npcName}此前已身故，上轮误写为现身，后续请按回忆、幻觉或误认自然修正。`,
                excerpt: sent.slice(0, 80),
                detail: { baselineState: stateText.slice(0, 40) }
            });
            break;
        }
    }

    // 4. High-risk secret direct-speech leak by an unauthorized NPC
    const secretFacts = [];
    for (const fact of graph.facts?.values() || []) {
        if (!fact || !fact.isSecret || graph.isFactSourceDeleted?.(fact)) continue;
        if (!Number.isInteger(fact.messageId) || fact.messageId >= floor) continue;
        secretFacts.push(fact);
    }
    if (secretFacts.length) {
        const nonProtagCandidates = [...candidateSet].filter(id => !graph.isProtagonistId?.(id));
        const quotes = extractAttributedQuotes(prose, graph, nonProtagCandidates, {
            isSceneMode,
            activeNpc: activeResolved
        });
        if (quotes.length) {
            const nameTokens = buildNpcNameTokenSet(graph);
            const publicPromptLow = String(recentPublicText || '').toLowerCase();
            const knownPublicTextByNpc = new Map();
            const getKnownPublicText = (nid) => {
                if (knownPublicTextByNpc.has(nid)) return knownPublicTextByNpc.get(nid);
                const edges = graph.knowledgeEdges?.get(nid);
                const chunks = [];
                if (edges) {
                    for (const [fid, edge] of edges) {
                        if (!edge || edge.forgotten || edge.confidence === 0 || isEdgeLeakQuarantined(edge)) continue;
                        const f = graph.facts?.get(fid);
                        if (!f || f.isSecret || graph.isFactSourceDeleted?.(f) || f.messageId > baselineFloor) continue;
                        chunks.push(f.content || '');
                    }
                }
                const joined = chunks.join('\n').toLowerCase();
                knownPublicTextByNpc.set(nid, joined);
                return joined;
            };

            const tokensByFact = new Map();
            for (const q of quotes) {
                const { speakerId, quoteText } = q;
                const quoteLow = quoteText.toLowerCase();
                const npcName = graph.npcs.get(speakerId)?.name || speakerId;
                const knownPublic = getKnownPublicText(speakerId);

                for (const fact of secretFacts) {
                    // Check if speaker has ANY valid edge (including HEARSAY / INFERRED / RUMOR) at <= floor.
                    const edge = typeof graph._evidenceAt === 'function'
                        ? graph._evidenceAt(speakerId, fact.id, floor)
                        : graph.knowledgeEdges?.get(speakerId)?.get(fact.id);
                    if (edge && !edge.forgotten && edge.confidence !== 0 && !isEdgeLeakQuarantined(edge)) continue;

                    let tokens = tokensByFact.get(fact.id);
                    if (!tokens) {
                        tokens = extractDistinctiveTokens(fact, nameTokens);
                        tokensByFact.set(fact.id, tokens);
                    }
                    if (tokens.length < 2) continue;

                    const matched = [];
                    for (const tok of tokens) {
                        const low = tok.toLowerCase();
                        if (!quoteLow.includes(low)) continue;
                        if (knownPublic.includes(low)) continue;
                        if (publicPromptLow && publicPromptLow.includes(low)) continue;
                        if (matched.some(prev => prev.toLowerCase().includes(low) || low.includes(prev.toLowerCase()))) continue;
                        matched.push(tok);
                        if (matched.length >= 2) break;
                    }
                    if (matched.length >= 2) {
                        addFinding({
                            id: `secret_leak:${speakerId}:${fact.id}`,
                            kind: 'secret_leak',
                            severity: 'high',
                            npcId: speakerId,
                            npcName,
                            floor,
                            summary: `${npcName}在台词中疑触及未获知的隐秘事实 ${fact.shortId || fact.id}`,
                            // IRON RULE: calibrationHint for secret_leak MUST NEVER contain secret content or secret tokens!
                            calibrationHint: `【视角校准】${npcName}对未亲历的隐秘事项不知情，若上轮口误请自然圆回试探、猜测或转移话题。`,
                            excerpt: quoteText.slice(0, 80),
                            detail: { factId: fact.id, shortId: fact.shortId || fact.id, hitCount: matched.length }
                        });
                    }
                }
            }
        }
    }

    const endMs = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    return { floor, findings, elapsedMs: Math.max(0, Math.round((endMs - startMs) * 100) / 100) };
}

/**
 * Perspective-safe silent calibration builder for next-turn prompt injection.
 * Re-sanitizes secret_leak lines defensively so secret content can NEVER leak into prompts.
 */
export function buildGuardCalibrationLines(findings = [], {
    npcId = '',
    isSceneMode = false,
    sceneNpcs = [],
    maxLines = 2,
    maxChars = 100
} = {}) {
    if (!Array.isArray(findings) || !findings.length) {
        return { lines: [], text: '', usedIds: [] };
    }
    const sceneSet = new Set((Array.isArray(sceneNpcs) ? sceneNpcs : []).filter(Boolean));
    const sorted = [...findings].sort((a, b) => {
        const rank = f => (f.kind === 'secret_leak' ? 0 : f.kind === 'presence_conflict' ? 1 : 2);
        return rank(a) - rank(b);
    });

    const lines = [];
    const usedIds = [];
    let totalChars = 0;

    for (const f of sorted) {
        if (!f || lines.length >= maxLines) break;
        if (f.kind === 'secret_leak') {
            const allowed = isSceneMode ? sceneSet.has(f.npcId) : Boolean(npcId && f.npcId === npcId);
            if (!allowed) continue;
        } else if (f.kind !== 'presence_conflict') {
            const allowed = isSceneMode
                ? (!sceneSet.size || sceneSet.has(f.npcId) || Boolean(f.isProtagonist))
                : (!npcId || !f.npcId || f.npcId === npcId || Boolean(f.isProtagonist));
            if (!allowed) continue;
        }

        // Defensive regeneration for secret_leak guarantees ZERO secret content/keywords ever enter prompt.
        const rawLine = f.kind === 'secret_leak'
            ? `【视角校准】${f.npcName || f.npcId || '该角色'}对未亲历的隐秘事项不知情，若上轮口误请自然圆回试探、猜测或转移话题。`
            : String(f.calibrationHint || '').trim();
        if (!rawLine) continue;
        const nextLen = totalChars + (lines.length ? 1 : 0) + rawLine.length;
        if (lines.length > 0 && nextLen > maxChars) continue;
        lines.push(rawLine);
        usedIds.push(f.id);
        totalChars = nextLen;
    }

    return { lines, text: lines.join('\n'), usedIds };
}

export function storeGuardRecord(guardState, chatId, record) {
    if (!guardState || !chatId || !record || !Array.isArray(record.findings)) return null;
    const dismissed = guardState.dismissedKeys?.get(chatId);
    const activeFindings = dismissed?.size
        ? record.findings.filter(f => f && !dismissed.has(f.id) && !dismissed.has(`${record.floor}:${f.id}`))
        : record.findings.filter(Boolean);
    if (!activeFindings.length) return null;

    if (!guardState.findingsByChat.has(chatId)) guardState.findingsByChat.set(chatId, []);
    const list = guardState.findingsByChat.get(chatId);
    const idx = list.findIndex(r => r.floor === record.floor);
    const entry = {
        id: record.id || `guard_${record.floor}_${Date.now()}`,
        floor: record.floor,
        stamp: record.stamp || '',
        swipe: record.swipe ?? 0,
        ...(record.logId ? { logId: record.logId } : {}),
        findings: activeFindings,
        createdAt: record.createdAt || Date.now(),
        consumed: false,
        dismissed: false
    };
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    while (list.length > 20) list.shift();
    return entry;
}

export function invalidateGuardRecords(guardState, chatId, { floor = null, minFloor = null, all = false } = {}) {
    if (!guardState || !chatId) return 0;
    let removed = 0;
    if (guardState.armedRegenHint && guardState.armedRegenHint.chatId === chatId) {
        const af = guardState.armedRegenHint.floor;
        if (all || (Number.isInteger(floor) && af === floor) || (Number.isInteger(minFloor) && af >= minFloor)) {
            guardState.armedRegenHint = null;
        }
    }
    const dismissedSet = guardState.dismissedKeys?.get(chatId);
    if (dismissedSet?.size) {
        if (all) {
            guardState.dismissedKeys.delete(chatId);
        } else {
            for (const key of [...dismissedSet]) {
                const colon = key.indexOf(':');
                const kFloor = colon > 0 ? Number(key.slice(0, colon)) : NaN;
                if (!Number.isInteger(kFloor)) continue;
                if ((Number.isInteger(floor) && kFloor === floor) || (Number.isInteger(minFloor) && kFloor >= minFloor)) {
                    dismissedSet.delete(key);
                }
            }
            if (!dismissedSet.size) guardState.dismissedKeys.delete(chatId);
        }
    }
    const list = guardState.findingsByChat?.get(chatId);
    if (!Array.isArray(list) || !list.length) return 0;
    if (all) {
        removed = list.length;
        guardState.findingsByChat.delete(chatId);
        return removed;
    }
    const kept = list.filter(rec => {
        if (Number.isInteger(floor) && rec.floor === floor) { removed++; return false; }
        if (Number.isInteger(minFloor) && rec.floor >= minFloor) { removed++; return false; }
        return true;
    });
    if (kept.length) guardState.findingsByChat.set(chatId, kept);
    else guardState.findingsByChat.delete(chatId);
    return removed;
}

export function collectPendingGuardCalibration(guardState, {
    chatId = '',
    rawChat = [],
    targetFloor = 0,
    isSceneMode = false,
    resolvedNpc = '',
    sceneNpcs = [],
    isRegen = false,
    floorStampFn = null
} = {}) {
    if (!guardState || !chatId) return { text: '', lines: [], source: '', floor: null, usedIds: [] };

    // 1. Explicit user-armed regenerate calibration takes priority and is one-shot.
    const armed = guardState.armedRegenHint;
    if (armed && armed.chatId === chatId && (isRegen || armed.floor === targetFloor)) {
        guardState.armedRegenHint = null;
        if (armed.findings?.length) {
            const built = buildGuardCalibrationLines(armed.findings, {
                npcId: resolvedNpc,
                isSceneMode,
                sceneNpcs
            });
            return { text: built.text, lines: built.lines, source: 'regen', floor: armed.floor, usedIds: built.usedIds };
        }
        return { text: armed.text || '', lines: armed.lines || [], source: 'regen', floor: armed.floor, usedIds: [] };
    }

    // 2. Automatic one-shot silent calibration for unconsumed findings within last 2 floors.
    const list = guardState.findingsByChat?.get(chatId);
    if (!Array.isArray(list) || !list.length) return { text: '', lines: [], source: '', floor: null, usedIds: [] };

    for (let i = list.length - 1; i >= 0; i--) {
        const rec = list[i];
        if (!rec || rec.consumed || rec.dismissed) continue;
        if (rec.floor >= targetFloor || targetFloor - rec.floor > 2) continue;
        const liveRow = Array.isArray(rawChat) ? rawChat[rec.floor] : null;
        if (!liveRow || liveRow.is_system) continue;
        if (rec.stamp && typeof floorStampFn === 'function' && floorStampFn(liveRow) !== rec.stamp) {
            rec.dismissed = true;
            continue;
        }
        if ((liveRow.swipe_id ?? 0) !== (rec.swipe ?? 0)) {
            rec.dismissed = true;
            continue;
        }
        const built = buildGuardCalibrationLines(rec.findings, {
            npcId: resolvedNpc,
            isSceneMode,
            sceneNpcs
        });
        if (!built.text) continue;
        rec.consumed = true;
        return { text: built.text, lines: built.lines, source: 'auto', floor: rec.floor, usedIds: built.usedIds };
    }

    return { text: '', lines: [], source: '', floor: null, usedIds: [] };
}

export function dismissGuardFinding(guardState, chatId, { floor = null, recordId = '' } = {}) {
    if (!guardState || !chatId) return false;
    const list = guardState.findingsByChat?.get(chatId) || [];
    let matched = false;
    let dismissedSet = guardState.dismissedKeys?.get(chatId);
    if (!dismissedSet && guardState.dismissedKeys) {
        dismissedSet = new Set();
        guardState.dismissedKeys.set(chatId, dismissedSet);
    }
    for (const rec of list) {
        if (!rec) continue;
        if ((recordId && rec.id === recordId) || (Number.isInteger(floor) && rec.floor === floor)) {
            rec.dismissed = true;
            rec.consumed = true;
            matched = true;
            if (dismissedSet) {
                for (const f of rec.findings || []) {
                    if (f?.id) dismissedSet.add(f.id);
                }
            }
        }
    }
    if (guardState.armedRegenHint?.chatId === chatId &&
        ((recordId && guardState.armedRegenHint.recordId === recordId) ||
         (Number.isInteger(floor) && guardState.armedRegenHint.floor === floor))) {
        guardState.armedRegenHint = null;
        matched = true;
    }
    return matched;
}

export function armGuardRegeneration(guardState, chatId, { floor = null, recordId = '', findings = null } = {}) {
    if (!guardState || !chatId) return { ok: false, text: '', floor: null };
    const list = guardState.findingsByChat?.get(chatId) || [];
    const rec = list.find(r => (recordId && r.id === recordId) || (Number.isInteger(floor) && r.floor === floor));
    const rawFindings = rec?.findings?.length ? rec.findings : (Array.isArray(findings) ? findings : []);
    const srcFindings = rawFindings.map(f => {
        if (!f || typeof f !== 'object') return null;
        if (typeof f.calibrationHint === 'string' && f.calibrationHint.trim()) return f;
        const safeHint = f.kind === 'secret_leak'
            ? `【视角校准】${f.npcName || f.npcId || '该角色'}对未亲历的隐秘事项不知情，若上轮口误请自然圆回试探、猜测或转移话题。`
            : `【状态校准】${f.summary || '请按既有角色状态保持连续性。'}`;
        return { ...f, calibrationHint: safeHint };
    }).filter(Boolean);
    if (!srcFindings.length) return { ok: false, text: '', floor: null };
    // Build generic preview text (actual next-turn injection still runs perspective-safe buildGuardCalibrationLines)
    const built = buildGuardCalibrationLines(srcFindings, { isSceneMode: true, sceneNpcs: srcFindings.map(f => f.npcId).filter(Boolean) });
    if (!built.text) return { ok: false, text: '', floor: null };
    const targetFloor = rec?.floor ?? floor;
    guardState.armedRegenHint = {
        chatId,
        floor: targetFloor,
        recordId: rec?.id || recordId || '',
        findings: srcFindings.map(f => ({ ...f })),
        lines: built.lines,
        text: built.text,
        createdAt: Date.now()
    };
    return { ok: true, text: built.text, floor: targetFloor };
}
