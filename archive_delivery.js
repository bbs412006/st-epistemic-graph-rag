// Filter converted summaries at final delivery using verified current-branch coverage.
import { outgoingText, replaceOutgoingText } from './outgoing_text.js';
import { summaryBook } from './floor_source.js';
import { buildFloorCoverageIndex } from './floor_coverage.js';
import { bookSources } from './archive_sources.js';
import { HARO_MEMORY_MARKER } from './transam_bridge.js';
import { assessTransamSourceCoverage, inspectTransamArchive } from './archive_coverage.js';
import { words } from './graph_primitives.js';
import { assembleCoexistFromBackdrop, coexistNeedsApiSplit, getValidCoexistBackdrop } from './coexist_backdrop.js';

const COEXIST_STOP_TOKENS = new Set([
    '已经', '自己', '随后', '但是', '因为', '所以', '他们', '她们', '我们', '你们',
    '这里', '那里', '今天', '昨天', '明天', '开始', '继续', '这个', '那个', '没有',
    '不是', '就是', '可以', '知道', '现在', '此时', '于是', '然后', '并且', '以及',
    '或者', '一个', '一起', '之后', '之前', '其中', '关于', '以及', '准备', '进行',
    'the', 'and', 'that', 'this', 'with', 'from', 'they', 'were', 'have', 'been'
]);
const COEXIST_PLACEHOLDER = '[部分私密细节对当前角色不可见]';

const normCoexistText = s => String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，,。！？!?;；：:、'"“”‘’「」『』（）()【】\[\]]+/gu, '');

function collectNpcSurfaceForms(graph) {
    const forms = new Set();
    for (const [id, npc] of graph?.npcs || []) {
        for (const raw of [id, npc?.name, ...(npc?.aliases || [])]) {
            const clean = String(raw || '').trim().toLowerCase();
            if (clean.length >= 2) forms.add(clean);
        }
    }
    return forms;
}

function collectFloorPresentSet(graph, floor) {
    const present = new Set();
    for (const id of graph?.messagePresence?.get(floor) || []) {
        if (id) present.add(id);
    }
    for (const ev of graph?.events?.values() || []) {
        if (!ev || ev.sourceDeleted || ev.npcRepair || ev.backfill?.sourceDeleted || ev.backfill?.book) continue;
        if (ev.messageId !== floor) continue;
        for (const id of [...(ev.participants || []), ...(ev.earlierParticipants || [])]) {
            if (id) present.add(id);
        }
    }
    return present;
}

function buildRestrictedFactProfile(fact, graph, allPersonForms) {
    const directPhrases = [fact.content, fact.authorOriginalContent, fact.anchor]
        .map(normCoexistText)
        .filter(p => p.length >= 6);
    const entityForms = new Set();
    for (const raw of fact.entities || []) {
        const clean = String(raw || '').trim().toLowerCase();
        if (clean.length >= 2) entityForms.add(clean);
        const resolved = graph?.resolveNpcId?.(raw);
        const npc = resolved ? graph?.npcs?.get(resolved) : null;
        if (npc) {
            for (const form of [resolved, npc.name, ...(npc.aliases || [])]) {
                const fc = String(form || '').trim().toLowerCase();
                if (fc.length >= 2) entityForms.add(fc);
            }
        }
    }
    const rawTokens = new Set();
    for (const t of words([fact.content, ...(fact.keywords || []), ...(fact.entities || [])].join(' '))) {
        if (t.length >= 2 && !COEXIST_STOP_TOKENS.has(t)) rawTokens.add(t);
    }
    for (const kw of fact.keywords || []) {
        const clean = String(kw || '').trim().toLowerCase();
        if (clean.length >= 2 && !COEXIST_STOP_TOKENS.has(clean)) rawTokens.add(clean);
    }
    const nonPersonTokens = new Set();
    for (const t of rawTokens) {
        if (!allPersonForms.has(t)) nonPersonTokens.add(t);
    }
    return { directPhrases, entityForms, rawTokens, nonPersonTokens };
}

function sentenceMatchesRestrictedProfile(sentence, profile) {
    const normS = normCoexistText(sentence);
    if (!normS || normS.length < 4) return false;
    if (profile.directPhrases.some(p => normS.includes(p))) return true;
    const lowerS = String(sentence || '').normalize('NFKC').toLowerCase();
    const sentTokens = words(lowerS);
    let matchedNonPerson = 0;
    for (const t of profile.nonPersonTokens) {
        if (sentTokens.has(t) || lowerS.includes(t)) matchedNonPerson++;
    }
    if (matchedNonPerson === 0) return false;
    if (matchedNonPerson >= 2) return true;
    let matchedEntity = 0;
    for (const e of profile.entityForms) {
        if (lowerS.includes(e)) { matchedEntity++; break; }
    }
    if (matchedEntity >= 1 && matchedNonPerson >= 1) return true;
    let overlap = 0;
    for (const t of profile.rawTokens) {
        if (sentTokens.has(t)) overlap++;
    }
    const denom = Math.min(profile.rawTokens.size, Math.max(1, sentTokens.size));
    return overlap >= 2 && (overlap / denom) >= 0.45;
}

function redactCoexistSource(source, graph, { activeId = '', activeNpc = '', sceneAudience = null, useBackdrop = true } = {}) {
    if (!source?.text || !graph) {
        return { text: source?.text || '', changed: false, redactedSentences: 0, redactedParagraph: false, usedBackdrop: false, staleBackdrop: false };
    }
    const floorSet = new Set((source.refs || []).map(([fl]) => fl).filter(fl => Number.isInteger(fl) && fl >= 0));
    if (!floorSet.size) {
        return { text: source.text, changed: false, redactedSentences: 0, redactedParagraph: false, usedBackdrop: false, staleBackdrop: false };
    }
    const audienceIds = Array.isArray(sceneAudience)
        ? [...new Set(sceneAudience.map(n => graph?.resolveNpcId?.(n) || n).filter(Boolean))]
        : [];
    const isScene = !activeId && audienceIds.length > 0;
    if (!activeId && !isScene) {
        return { text: source.text, changed: false, redactedSentences: 0, redactedParagraph: false, usedBackdrop: false, staleBackdrop: false };
    }

    const cached = useBackdrop ? getValidCoexistBackdrop(graph, source) : null;
    const needsSplit = useBackdrop && (!cached || !cached.digestMatches) && coexistNeedsApiSplit(source, graph);

    const knows = (npcId, fid, fact) => {
        const edge = graph.knowledgeEdges?.get(npcId)?.get(fid);
        return Boolean(edge && !edge.forgotten && edge.confidence !== 0 && !fact.authorRevoked?.includes(npcId));
    };
    const blocked = (npcId, fid, fact) => {
        const edge = graph.knowledgeEdges?.get(npcId)?.get(fid);
        return Boolean(edge?.forgotten === true || fact.authorRevoked?.includes(npcId));
    };

    const restricted = [];
    let hasPresenceRecord = false;
    let activePresentAnyFloor = false;
    let activeKnownAnyFloor = false;

    for (const floor of floorSet) {
        const presentSet = collectFloorPresentSet(graph, floor);
        if (presentSet.size > 0) {
            hasPresenceRecord = true;
            if (activeId && presentSet.has(activeId)) activePresentAnyFloor = true;
        }
        for (const fid of graph.factsByFloor?.get(floor) || []) {
            const fact = graph.facts.get(fid);
            if (!fact || fact.sourceDeleted || graph.isFactSourceDeleted?.(fact) || !fact.content?.trim()) continue;
            const isSensitive = Boolean(fact.isSecret || fact.subtle || fact.requiresAbilities?.length || fact.inferenceTarget);
            if (activeId) {
                if (knows(activeId, fid, fact)) {
                    activeKnownAnyFloor = true;
                    continue;
                }
                if (blocked(activeId, fid, fact) || isSensitive) {
                    restricted.push({ fact, hardSecret: true });
                } else if (presentSet.size > 0 && !presentSet.has(activeId) && !fact.worldVerified && !fact.narratorBackground) {
                    restricted.push({ fact, hardSecret: false });
                }
            } else if (isScene) {
                if (audienceIds.every(id => blocked(id, fid, fact))) {
                    restricted.push({ fact, hardSecret: true });
                } else if (isSensitive && !audienceIds.some(id => knows(id, fid, fact))) {
                    restricted.push({ fact, hardSecret: true });
                }
            }
        }
    }

    // Plan C fast path (0ms): assemble from cached macro backdrop + authorized gated clauses,
    // then run local sentence-level scan as a 2nd safety net in case the LLM missed a secret.
    let baseText = source.text;
    let usedBackdrop = false;
    let backdropChanged = false;
    if (cached) {
        const assembled = assembleCoexistFromBackdrop(cached.record, source, graph, { activeId, sceneAudience });
        if (assembled) {
            usedBackdrop = true;
            baseText = assembled.text;
            backdropChanged = baseText !== source.text;
            if (!baseText) {
                return {
                    text: '',
                    changed: true,
                    redactedSentences: 0,
                    redactedParagraph: true,
                    usedBackdrop: true,
                    staleBackdrop: needsSplit
                };
            }
        }
    }

    if (!restricted.length) {
        return {
            text: baseText,
            changed: backdropChanged,
            redactedSentences: 0,
            redactedParagraph: false,
            usedBackdrop,
            staleBackdrop: needsSplit
        };
    }

    // Only apply coarse whole-paragraph absent-secret shield when we do NOT have a fresh
    // API-stripped macro backdrop; a fresh backdrop already removed absent secrets surgically
    // while preserving macro world background.
    const hasFreshBackdrop = Boolean(usedBackdrop && cached?.digestMatches);
    if (!hasFreshBackdrop && activeId && hasPresenceRecord && !activePresentAnyFloor && !activeKnownAnyFloor && restricted.some(r => r.hardSecret)) {
        const floorsSorted = [...floorSet].sort((a, b) => a - b);
        const range = floorsSorted.length > 1 ? `#${floorsSorted[0]}~#${floorsSorted[floorsSorted.length - 1]}` : `#${floorsSorted[0]}`;
        return {
            text: `【本段宏观记录（${range}）：${activeNpc || activeId}全程不在场且涉及未获知隐情，细节已遮蔽】`,
            changed: true,
            redactedSentences: 0,
            redactedParagraph: true,
            usedBackdrop,
            staleBackdrop: needsSplit
        };
    }

    const allPersonForms = collectNpcSurfaceForms(graph);
    const profiles = restricted.map(({ fact }) => buildRestrictedFactProfile(fact, graph, allPersonForms));
    const segments = baseText.match(/[^。！？!?；;\n]+[。！？!?；;\n]*|\n+/gu) || [baseText];
    let redactedSentences = 0;
    const out = [];
    for (const seg of segments) {
        if (!seg.trim()) {
            out.push(seg);
            continue;
        }
        const hit = profiles.some(p => sentenceMatchesRestrictedProfile(seg, p));
        if (hit) {
            redactedSentences++;
            const trailingNewline = /(\r?\n)+$/.exec(seg)?.[0] || '';
            const prev = out.length ? out[out.length - 1] : '';
            if (prev === COEXIST_PLACEHOLDER || prev.endsWith(COEXIST_PLACEHOLDER)) {
                if (trailingNewline) out.push(trailingNewline);
            } else {
                out.push(COEXIST_PLACEHOLDER + trailingNewline);
            }
        } else {
            out.push(seg);
        }
    }
    if (!redactedSentences) {
        return {
            text: baseText,
            changed: backdropChanged,
            redactedSentences: 0,
            redactedParagraph: false,
            usedBackdrop,
            staleBackdrop: needsSplit
        };
    }
    return {
        text: out.join(''),
        changed: true,
        redactedSentences,
        redactedParagraph: false,
        usedBackdrop,
        staleBackdrop: needsSplit
    };
}

export async function filterConvertedArchive(data, ctx, graph, { haroFollowups = false, hideUnresolvedLedger = false, coexistArchive = false, coexistApiRefine = true, strictArchive = false, annotateArchive = false, requireKnowledge = true, activeNpc = '', sceneAudience = null, storyFilter = null } = {}) {
    if (haroFollowups) hideUnresolvedLedger = true;
    const marker = '[TRANS-AM CHAT EVENT ARCHIVE]\n';
    if (!Array.isArray(data?.messages) || ['quiet', 'impersonate'].includes(data.type)) return;
    const archiveMessages = data.messages.filter(m => m?.role === 'system' && outgoingText(m).startsWith(marker));
    if (!archiveMessages.length) return;

    // 第二轮#11: 仅根据 [TRANS-AM CHAT EVENT ARCHIVE]\n 紧邻下一行前缀识别独立待决提醒，避免主归档正文引用该字样被误判
    const isStandalonePendingReminder = m => outgoingText(m).slice(marker.length).startsWith('[ACTIVE PENDING LEDGER');
    const pendingReminderMessages = archiveMessages.filter(isStandalonePendingReminder);
    const bodyMessages = archiveMessages.filter(m => !isStandalonePendingReminder(m));

    // A missing live grant can make an archive look unconverted. Keep the
    // configured policy for unrelated paragraphs, but do not use that fallback
    // to retell an event the active speaker has explicitly forgotten.
    const forgottenFloors = new Set(), forgottenText = new Set();
    const activeId = activeNpc && (graph?.resolveNpcId?.(activeNpc) || activeNpc);
    for (const [id, edge] of graph?.knowledgeEdges?.get(activeId) || []) {
        if (!edge?.forgotten) continue;
        const fact = graph.facts.get(id);
        if (!fact || graph.isFactSourceDeleted?.(fact)) continue;
        forgottenFloors.add(fact.messageId);
        forgottenText.add(fact.content);
        if (fact.authorOriginalContent) forgottenText.add(fact.authorOriginalContent);
        for (const record of edge.history || []) {
            if (record.forgotten) continue;
            forgottenFloors.add(record.learnedAtMsg);
            if (record.distortedContent) forgottenText.add(record.distortedContent);
        }
    }
    const repeatsForgotten = text => {
        for (const passage of forgottenText) if (passage && text.includes(passage)) return true;
        return false;
    };

    let ledgerHidden = 0;
    const toRemove = new Set();
    for (const msg of pendingReminderMessages) {
        if (hideUnresolvedLedger || repeatsForgotten(outgoingText(msg))) {
            toRemove.add(msg);
            ledgerHidden++;
        }
    }

    const name = summaryBook(ctx);
    let book = null;
    if (name && typeof ctx.loadWorldInfo === 'function') {
        const chatId = ctx.chatId;
        try {
            let timer;
            try {
                const load = Promise.resolve(ctx.loadWorldInfo(name));
                load.catch(() => {});
                book = typeof setTimeout === 'function'
                    ? await Promise.race([
                        load,
                        new Promise((_, reject) => {
                            timer = setTimeout(() => reject(Object.assign(Error('读取归档世界书超时'), { code: 'TURN_TIMEOUT' })), 4000);
                        })
                    ])
                    : await load;
            } finally {
                if (timer !== undefined && typeof clearTimeout === 'function') clearTimeout(timer);
            }
            if (book && (!book.entries || typeof book.entries !== 'object' ||
                Object.values(book.entries).some(entry => !entry || typeof entry !== 'object'))) {
                book = null;
            }
        } catch {
            // 请求失败或超时等同于没有可核验的回执，继续执行严格隔离和待决过滤。
            book = null;
        }
        // 切聊或解绑时丢弃读到的数据，仍需完成原请求的过滤。
        if ((ctx.getCurrentChatId?.() || ctx.chatId) !== chatId || summaryBook(ctx) !== name) {
            book = null;
        }
    }

    let removed = 0;
    let realtimeRemoved = 0;
    let withheld = 0;
    let unknownArchive = false;
    let crossChatArchive = false;
    let annotated = 0;
    let coexistKept = 0;
    let coexistBackdropHits = 0;
    let coexistStaleCount = 0;
    let redactedSentences = 0;
    let redactedParagraphs = 0;

    const coverageIndex = buildFloorCoverageIndex(graph, { requireKnowledge });
    const validBookSources = book ? bookSources(name, book, ctx.chat) : [];
    const roleHint = activeNpc ? `当前角色「${activeNpc}」` : '当前发言角色';
    const annotationBanner = `【作者视角背景标注：以下未转换或跨聊天归档属于全局背景记录，${roleHint}未必知情；凡与 ${HARO_MEMORY_MARKER} 冲突或未列入之处，一律以角色已知为准。】`;
    const coexistBanner = activeId
        ? `【协同背景边界：以下为作者视角宏观历史脉络与大背景，已自动遮蔽${roleHint}不可见的秘密细节。凡涉及角色是否知情、秘密、误会与人物状态，一律以 ${HARO_MEMORY_MARKER} 为最高准绳，严禁越权提及未获知内容。】`
        : `【协同背景边界：以下为群像场景的宏观历史脉络与大背景，已自动遮蔽全员未知的秘密细节。各位在场角色的具体知情边界、信息差与隐藏事实，一律以 ${HARO_MEMORY_MARKER} 逐角色标注为准，不知情角色严禁越权提及或暗示。】`;

    for (const message of bodyMessages) {
        const content = outgoingText(message);
        let headerEnd = content.indexOf('\n', marker.length);
        if (headerEnd < 0) {
            if (strictArchive) toRemove.add(message);
            continue;
        }
        // #2 双保险：兼容独立占一行的 HARO EPISTEMIC PRECEDENCE 说明，将其纳入 header 不污染第一段归档正文
        let bodyStart = headerEnd + 1;
        if (content.slice(bodyStart).startsWith('HARO EPISTEMIC PRECEDENCE:')) {
            const nextNl = content.indexOf('\n', bodyStart);
            if (nextNl >= 0) {
                headerEnd = nextNl;
                bodyStart = nextNl + 1;
            }
        }
        const header = content.slice(0, bodyStart);
        const body = content.slice(bodyStart);
        const isCrossChat = header.includes('AUTHORITATIVE CROSS-CHAT CONTINUITY ARCHIVE');
        if (isCrossChat) crossChatArchive = true;

        const ledgerIndex = body.search(/(?:^|\n\s*\n)【当前未决定事项/);
        const ledger = ledgerIndex < 0 ? '' : body.slice(ledgerIndex).trimStart();
        let archive = '\n\n' + (ledgerIndex < 0 ? body : body.slice(0, ledgerIndex)) + '\n\n';
        let changed = false;

        if (book) {
            for (const source of validBookSources) {
                const paragraph = '\n\n' + source.text + '\n\n';
                if (!archive.includes(paragraph)) continue;
                if (coexistArchive && !strictArchive) {
                    const redaction = redactCoexistSource(source, graph, {
                        activeId,
                        activeNpc,
                        sceneAudience,
                        useBackdrop: Boolean(coexistApiRefine)
                    });
                    if (redaction.usedBackdrop) coexistBackdropHits++;
                    if (redaction.staleBackdrop) coexistStaleCount++;
                    if (redaction.changed) {
                        archive = archive.split(paragraph).join(redaction.text ? ('\n\n' + redaction.text + '\n\n') : '\n\n');
                        changed = true;
                        redactedSentences += redaction.redactedSentences;
                        if (redaction.redactedParagraph) redactedParagraphs++;
                        else coexistKept++;
                    } else {
                        coexistKept++;
                    }
                    continue;
                }
                const cov = assessTransamSourceCoverage(source, name, graph, ctx.chat, { requireKnowledge, index: coverageIndex, storyFilter });
                const complete = cov.complete;
                if (complete || strictArchive || source.refs.some(([i]) => forgottenFloors.has(i))) {
                    archive = archive.split(paragraph).join('\n\n');
                    changed = true;
                    if (complete) {
                        removed++;
                        if (cov.status === 'realtime_covered') realtimeRemoved++;
                    } else {
                        withheld++;
                    }
                }
            }
        }

        if (forgottenText.size) {
            archive = archive.split(/\n\n/).filter(paragraph => {
                if (!repeatsForgotten(paragraph)) return true;
                changed = true;
                withheld++;
                return false;
            }).join('\n\n');
        }
        const hasRemainingArchive = archive.trim().length > 0;
        if (hasRemainingArchive) unknownArchive = true;
        if (strictArchive && hasRemainingArchive) {
            archive = '';
            changed = true;
        } else if (coexistArchive && hasRemainingArchive && !archive.includes('【协同背景边界：')) {
            archive = `${coexistBanner}\n\n${archive.trim()}`;
            changed = true;
            annotated++;
        } else if ((annotateArchive || isCrossChat) && hasRemainingArchive && !archive.includes('【作者视角背景标注：')) {
            archive = `${annotationBanner}\n\n${archive.trim()}`;
            changed = true;
            annotated++;
        }

        const effectiveLedger = hideUnresolvedLedger || repeatsForgotten(ledger) ? '' : ledger;
        if (!effectiveLedger && ledger) {
            changed = true;
            ledgerHidden++;
        }
        if (changed) {
            const remainder = [archive.trim(), effectiveLedger].filter(Boolean).join('\n\n');
            if (remainder) replaceOutgoingText(message, header + remainder);
            else toRemove.add(message);
        }
    }

    if (toRemove.size) {
        data.messages = data.messages.filter(m => {
            if (!toRemove.has(m)) return true;
            if (!Array.isArray(m.content)) return false;
            replaceOutgoingText(m, '');
            return m.content.length > 0;
        });
    }

    const base = book ? inspectTransamArchive(ctx, name, book, graph, { haroFollowups, requireKnowledge, storyFilter }) : {
        book: name || '',
        validSources: 0,
        units: 0,
        converted: 0,
        backfillConverted: 0,
        realtimeCovered: 0,
        pending: 0,
        gapFloors: [],
        emptyRealtimeFloors: [],
        stale: 0,
        stalePersonalRepair: 0,
        partial: 0,
        ledger: [],
        openThreads: [],
        possibleOverlap: [],
        note: '作者视角诊断，未注入角色提示。'
    };
    const policy = coexistArchive && !strictArchive ? 'coexist' : (strictArchive ? 'strict' : (annotateArchive ? 'annotated' : 'compatible'));
    return { ...base, removed, realtimeRemoved, withheld, annotated, coexistKept, coexistBackdropHits, coexistStaleCount, redactedSentences, redactedParagraphs, ledgerHidden, unknownArchive, crossChatArchive, policy };
}
