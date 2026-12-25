// Filter converted summaries at final delivery using verified current-branch coverage.
import { outgoingText, replaceOutgoingText } from './outgoing_text.js';
import { summaryBook } from './floor_source.js';
import { buildFloorCoverageIndex } from './floor_coverage.js';
import { bookSources } from './archive_sources.js';
import { HARO_MEMORY_MARKER } from './transam_bridge.js';
import { assessTransamSourceCoverage, inspectTransamArchive } from './archive_coverage.js';

export async function filterConvertedArchive(data, ctx, graph, { haroFollowups = false, hideUnresolvedLedger = false, strictArchive = false, annotateArchive = false, requireKnowledge = true, activeNpc = '', storyFilter = null } = {}) {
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

    const coverageIndex = buildFloorCoverageIndex(graph, { requireKnowledge });
    const validBookSources = book ? bookSources(name, book, ctx.chat) : [];
    const roleHint = activeNpc ? `当前角色「${activeNpc}」` : '当前发言角色';
    const annotationBanner = `【作者视角背景标注：以下未转换或跨聊天归档属于全局背景记录，${roleHint}未必知情；凡与 ${HARO_MEMORY_MARKER} 冲突或未列入之处，一律以角色已知为准。】`;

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
                const cov = assessTransamSourceCoverage(source, name, graph, ctx.chat, { requireKnowledge, index: coverageIndex, storyFilter });
                const complete = cov.complete;
                const paragraph = '\n\n' + source.text + '\n\n';
                if ((complete || strictArchive || source.refs.some(([i]) => forgottenFloors.has(i))) && archive.includes(paragraph)) {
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
    const policy = strictArchive ? 'strict' : (annotateArchive ? 'annotated' : 'compatible');
    return { ...base, removed, realtimeRemoved, withheld, annotated, ledgerHidden, unknownArchive, crossChatArchive, policy };
}
