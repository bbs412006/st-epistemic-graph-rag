// Scene-level grammatical pronoun & gender resolution extracted from npc_evidence.js (L3 Subject layer).
// Pure module operating strictly on observable narrative cues & non-secret graph facts.

import { cleanProseText } from './text_norm.js';

const OTHER_BODY_PHRASE_RE = /(?:(?:他|她|其|对方)的?|(?:露出|放着|挂着|存着|收着|供着|藏着|摆着|挠|捏住?|含吮|舔吻?|摸|握住?|按压?|推开|涂抹|揉扯|解开|扯开)[^,.!?\n;"]{0,8})(?:长裙|裙摆|素裙|襦裙|发钗|酥胸|胸乳|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|男子常服|男装|女装|喉结|胡茬|柱身|阳物|男根)/gu;
const OBJ_BEFORE_PRON_RE = /(?:带|替|为|帮|将|把|对着?|向着?|给|跟|陪|抱|压着?|吻|推|拉|拽|按住?|逼|叫|让|问|告诉|照顾|服侍|绑|抵在?|剥|玩弄|磨蹭|套弄|挑逗|涂抹|夹着?|磨伤|推开|要求|邀)$/u;
const FACT_BODY_PHRASE_RE = /(?:(?:他|她|其|对方)的?|(?:露出|放着|挂着|存着|收着|供着|藏着|摆着|挠|捏住?|含吮|舔吻?|摸|握住?|按压?|推开|涂抹|揉扯|解开|扯开)[^,.!?\n;"]{0,8})(?:长裙|裙摆|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|男子常服|男装|女装|喉结|胡茬|柱身|阳物|男根)/gu;

export function createScenePronounResolver({
    narrativeBody,
    graph,
    activeRosterRaw,
    knownRoster,
    opts,
    namesFor,
    canonicalKeyFor,
    hasNarrSecondPerson,
    protagUsesFirstPerson,
    protagTokens,
    femaleCueRe,
    maleCueRe,
    objectPronVerbRe,
    sheRe,
    heRe,
    oppositePronoun,
    clean = cleanProseText,
}) {
    let scenePronounCache = null;

    const getScenePronounState = () => {
        if (scenePronounCache) return scenePronounCache;
        const votes = new Map();
        const objectPron = new Map();
        const vote = (key, pron, weight = 1) => {
            if (!key || (pron !== '她' && pron !== '他')) return;
            const entry = votes.get(key) || { f: 0, m: 0 };
            if (pron === '她') entry.f += weight;
            else entry.m += weight;
            votes.set(key, entry);
        };
        const recordObj = (key, pron) => {
            if (!key || (pron !== '她' && pron !== '他')) return;
            if (!objectPron.has(key)) objectPron.set(key, new Set());
            objectPron.get(key).add(pron);
        };

        const activeKeys = [];
        const activeKeySet = new Set();
        const keyToNames = new Map();
        const registerPerson = (raw, isActive) => {
            const key = canonicalKeyFor(raw);
            if (!key || protagTokens.has(key)) return;
            if (isActive && !activeKeySet.has(key)) {
                activeKeySet.add(key);
                activeKeys.push(key);
            }
            if (!keyToNames.has(key)) keyToNames.set(key, namesFor(raw));
        };
        for (const r of activeRosterRaw || []) registerPerson(r, true);
        for (const r of knownRoster || []) registerPerson(r, false);

        if (graph?.npcs?.size) {
            for (const [id, npc] of graph.npcs) {
                const key = clean(id);
                if (!key) continue;
                const forms = namesFor(id, npc);
                if (activeKeySet.has(key) || forms.some(n => narrativeBody.includes(n))) {
                    registerPerson(id, false);
                }
            }
            const stripOtherNpcClauses = (text, selfKey) => {
                const otherTokens = [];
                for (const [k, fs] of keyToNames) {
                    if (k === selfKey) continue;
                    for (const f of fs) if (f && f.length >= 2) otherTokens.push(f);
                }
                if (!otherTokens.length) return text;
                return String(text || '').split(/[，,。；;！？!\n]+/u)
                    .filter(clause => !otherTokens.some(o => clean(clause).includes(o)))
                    .join(' ');
            };
            for (const [id, npc] of graph.npcs) {
                const key = clean(id);
                if (!key) continue;
                const profile = npc?.profile || {};
                const selfProfileText = stripOtherNpcClauses(
                    [profile.identity, profile.role, profile.appearance]
                        .filter(v => typeof v === 'string' && v.trim()).join('，'),
                    key
                );
                let votedFromProfile = false;
                if (selfProfileText) {
                    const hasF = femaleCueRe.test(selfProfileText);
                    const hasM = maleCueRe.test(selfProfileText);
                    if (hasF && !hasM) { vote(key, '她', 3); votedFromProfile = true; }
                    else if (hasM && !hasF) { vote(key, '他', 3); votedFromProfile = true; }
                }
                if (!votedFromProfile) {
                    const extProfileText = stripOtherNpcClauses(
                        [profile.publicTraits, profile.privateTraits, profile.status]
                            .filter(v => typeof v === 'string' && v.trim()).join('，'),
                        key
                    );
                    if (extProfileText) {
                        const hasF = femaleCueRe.test(extProfileText);
                        const hasM = maleCueRe.test(extProfileText);
                        if (hasF && !hasM) vote(key, '她', 2);
                        else if (hasM && !hasF) vote(key, '他', 2);
                    }
                }
            }
        }

        const sents = narrativeBody.split(/[.!?\n;]+/u).map(s => s.trim()).filter(Boolean);
        let prevSoloKey = '';
        let prevHadObjPron = false;
        for (const sent of sents) {
            const presentInSent = [];
            for (const [key, forms] of keyToNames) {
                if (forms.some(n => n && sent.includes(n))) presentInSent.push(key);
            }
            const activeInSent = presentInSent.filter(k => activeKeySet.has(k));
            const soloKey = presentInSent.length === 1
                ? presentInSent[0]
                : (activeInSent.length === 1 ? activeInSent[0] : '');
            if (soloKey) {
                const key = soloKey;
                const forms = keyToNames.get(key) || [];
                const hitPos = Math.min(...forms.map(n => sent.indexOf(n)).filter(i => i >= 0));
                const rawTail = hitPos >= 0 ? sent.slice(hitPos) : sent;
                const otherSentForms = presentInSent
                    .filter(k => k !== key)
                    .flatMap(k => keyToNames.get(k) || [])
                    .filter(n => n && n.length >= 2);
                const tail = otherSentForms.length
                    ? rawTail.split(',').filter(cl => !otherSentForms.some(o => cl.includes(o))).join(',')
                    : rawTail;
                const objHits = [...tail.matchAll(objectPronVerbRe)];
                for (const om of objHits) recordObj(key, om[1]);
                const subjMatch = tail.match(/,(?:随后|随即|缓缓|轻轻|低声|轻声|又|却|也|便|仍)?(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u)
                    || tail.match(/(?:说|称|道|自称|说明|觉得|认为|以为|知道|记得|想|决定|发现|坚持|表示)[^,.!?\n;"]{0,14}(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u);
                if (subjMatch) vote(key, subjMatch[1], 2);
                const cleanTail = tail.replace(OTHER_BODY_PHRASE_RE, ' ');
                const hasFBody = /长裙|裙摆|素裙|襦裙|发钗|酥胸|胸乳|束胸|阴蒂/u.test(cleanTail);
                const hasMBody = /喉结|胡茬|柱身|阳物|男根/u.test(cleanTail);
                if (hasFBody && !hasMBody) vote(key, '她', 2);
                else if (hasMBody && !hasFBody) vote(key, '他', 2);
                prevSoloKey = presentInSent.length === 1 ? key : '';
                prevHadObjPron = objHits.length > 0;
            } else if (presentInSent.length === 0 && prevSoloKey && !prevHadObjPron) {
                const startPron = sent.match(/^(?:随后|随即|接着|于是|然后)?(她|他)(?![们人日处方乡辈])/u);
                if (startPron) vote(prevSoloKey, startPron[1], 1);
                prevSoloKey = '';
                prevHadObjPron = false;
            } else {
                prevSoloKey = '';
                prevHadObjPron = false;
            }
        }

        const voteFromFactContent = (rawContent, targetKeys = null) => {
            const fc = clean(rawContent);
            if (!fc) return;
            for (const [key, forms] of keyToNames) {
                if (targetKeys && !targetKeys.has(key)) continue;
                const hitPositions = [];
                for (const n of forms) {
                    if (!n) continue;
                    for (let idx = fc.indexOf(n); idx >= 0 && hitPositions.length < 3; idx = fc.indexOf(n, idx + n.length)) {
                        hitPositions.push(idx);
                    }
                }
                if (!hitPositions.length) continue;
                hitPositions.sort((a, b) => a - b);
                for (const hitPos of hitPositions) {
                    const tail = fc.slice(hitPos);
                    const nextOtherPos = [...keyToNames.entries()]
                        .filter(([k]) => k !== key)
                        .flatMap(([, fs]) => fs.map(fn => tail.indexOf(fn, 1)).filter(i => i > 0))
                        .reduce((m, i) => Math.min(m, i), tail.length);
                    const ownSpan = tail.slice(0, Math.min(nextOtherPos, 32));
                    const ownBodySpan = ownSpan.replace(OTHER_BODY_PHRASE_RE, ' ');
                    const hasF = /长裙|裙摆|素裙|襦裙|发钗|酥胸|胸乳|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|妖女|圣女|仙子|女修/u.test(ownBodySpan);
                    const hasM = /喉结|胡茬|柱身|阳物|男根|帮主|老祖宗|男修/u.test(ownBodySpan);
                    if (hasF && !hasM) vote(key, '她', 2);
                    else if (hasM && !hasF) vote(key, '他', 2);
                    const selfPron = ownSpan.match(/^[^,.!?\n;"]{0,16}(?:说|称|道|自称|说明|表示|认为|以为|要求|坚持)[^,.!?\n;"]{0,16}?(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u);
                    if (selfPron && !OBJ_BEFORE_PRON_RE.test(selfPron[0].slice(0, -1))) vote(key, selfPron[1], 1);
                }
            }
        };

        if (Array.isArray(opts?.sceneFacts) && opts.sceneFacts.length) {
            for (const sf of opts.sceneFacts) voteFromFactContent(sf?.content);
        }
        const unvotedActive = new Set(activeKeys.filter(k => !votes.has(k)));
        if (unvotedActive.size && graph?.facts?.size) {
            let scanned = 0;
            const allFacts = [...graph.facts.values()];
            for (let idx = allFacts.length - 1; idx >= 0 && scanned < 24 && unvotedActive.size; idx--) {
                const gf = allFacts[idx];
                if (!gf || gf.isSecret || gf.sourceDeleted || !gf.content) continue;
                voteFromFactContent(gf.content, unvotedActive);
                scanned++;
                for (const k of [...unvotedActive]) {
                    const v = votes.get(k);
                    if (v && (v.f >= 2 || v.m >= 2)) unvotedActive.delete(k);
                }
            }
        }

        const resolved = new Map();
        for (const [key, v] of votes) {
            if (v.f > 0 && (v.m === 0 || v.f >= v.m * 3)) resolved.set(key, '她');
            else if (v.m > 0 && (v.f === 0 || v.m >= v.f * 3)) resolved.set(key, '他');
        }
        const hasF = sheRe.test(narrativeBody);
        const hasM = heRe.test(narrativeBody);
        if (activeKeys.length >= 2) {
            const unresolvedKeys = activeKeys.filter(k => !resolved.has(k));
            if (unresolvedKeys.length === 1) {
                const resolvedGenders = new Set(activeKeys.filter(k => resolved.has(k)).map(k => resolved.get(k)));
                if (resolvedGenders.size === 1) {
                    const knownG = [...resolvedGenders][0];
                    const opp = oppositePronoun(knownG);
                    if ((opp === '他' && hasM) || (opp === '她' && hasF)) resolved.set(unresolvedKeys[0], opp);
                }
            }
        }
        if (activeKeys.length === 2) {
            const [kA, kB] = activeKeys;
            const gA = resolved.get(kA) || '';
            const gB = resolved.get(kB) || '';
            if (!gA && !gB) {
                const objA = objectPron.get(kA);
                const objB = objectPron.get(kB);
                if (objA?.size === 1 && !objB?.size) {
                    const pB = [...objA][0];
                    resolved.set(kB, pB);
                    const pA = oppositePronoun(pB);
                    if ((pA === '她' && hasF) || (pA === '他' && hasM)) resolved.set(kA, pA);
                } else if (objB?.size === 1 && !objA?.size) {
                    const pA = [...objB][0];
                    resolved.set(kA, pA);
                    const pB = oppositePronoun(pA);
                    if ((pB === '她' && hasF) || (pB === '他' && hasM)) resolved.set(kB, pB);
                } else if ((hasF !== hasM) && (hasNarrSecondPerson || protagUsesFirstPerson)) {
                    const idA = graph?.resolveNpcId?.(kA) || kA;
                    const idB = graph?.resolveNpcId?.(kB) || kB;
                    const aIsProtag = Boolean(idA && graph?.isProtagonistId?.(idA));
                    const bIsProtag = Boolean(idB && graph?.isProtagonistId?.(idB));
                    const otherUnrosteredNamed = [...keyToNames.entries()].some(([k, fs]) =>
                        k !== kA && k !== kB && fs.some(n => n && narrativeBody.includes(n)));
                    if (!otherUnrosteredNamed && (aIsProtag !== bIsProtag)) {
                        resolved.set(aIsProtag ? kB : kA, hasF ? '她' : '他');
                    }
                }
            }
        }
        scenePronounCache = { resolved, activeKeys, keyToNames };
        return scenePronounCache;
    };

    const genderFor = (rawNpc, ownerId, names, fact = null) => {
        const state = getScenePronounState();
        const key = clean(ownerId) || canonicalKeyFor(rawNpc);
        const cached = state.resolved.get(key) || '';
        if (cached) return cached;
        const fc = clean(fact?.content);
        if (fc && names?.length) {
            for (const n of names) {
                const at = fc.indexOf(n);
                if (at < 0) continue;
                const tail = fc.slice(at + n.length);
                const m = tail.match(/^[^,.!?\n;"]{0,14}(?:说|称|道|自称|说明|表示|认为|以为|要求|坚持)[^,.!?\n;"]{0,16}?(她|(?<![其无别])他(?![们人日处方乡辈]))(?!们)/u);
                if (m && !OBJ_BEFORE_PRON_RE.test(m[0].slice(0, -1))) return m[1];
                const shortSpan = tail.slice(0, 18).replace(FACT_BODY_PHRASE_RE, ' ');
                if (/长裙|裙摆|束胸|阴蒂|乳头|乳尖|春水|穴口|花穴|女修/u.test(shortSpan)) return '她';
                if (/喉结|胡茬|柱身|阳物|男根|男修/u.test(shortSpan)) return '他';
            }
        }
        return '';
    };

    const uniquePronounFor = (rawNpc, ownerId, names, fact = null) => {
        const g = genderFor(rawNpc, ownerId, names, fact);
        if (!g) return '';
        const state = getScenePronounState();
        const selfKey = clean(ownerId) || canonicalKeyFor(rawNpc);
        if (!state.activeKeys.includes(selfKey)) return '';
        const opp = oppositePronoun(g);
        for (const otherKey of state.activeKeys) {
            if (otherKey === selfKey) continue;
            const otherG = state.resolved.get(otherKey) || '';
            if (otherG === g) return '';
            if (otherG === opp) continue;
            const otherId = graph?.resolveNpcId?.(otherKey) || otherKey;
            const otherIsProtag = Boolean(otherId && graph?.isProtagonistId?.(otherId));
            if (otherIsProtag && (hasNarrSecondPerson || protagUsesFirstPerson)) continue;
            return '';
        }
        return g;
    };

    return { getScenePronounState, genderFor, uniquePronounFor };
}
