// Haro runtime · Smart backfill relation catch-up, lorebook prose relations & local key-fact binding.
import { selectedRoleReader } from './branch_sync.js';
import { floorStamp, isReadableChatRow, missingFoldedOriginal } from './floor_source.js';
import { buildRoute, getSettings } from './runtime_config.js';
import { traceApiCall } from './diagnostics.js';
import { boundedTurnWait, isTimeoutError } from './turn_lifecycle.js';
import { buildBackfillSystemPrompt, generateSummary, STRUCTURED_EXTRACTION_OPTIONS } from './provider_api.js';
import { extractJsonPayload } from './model_json.js';
import { auditWrite } from './write_audit.js';
import { DEFAULT_RELATION_REVIEW_RULES, resolvePromptWithSchema } from './prompt_registry.js';
import { applyNpcRelations, floorRelationStamp, RELATION_REVIEW_VERSION } from './role_turn.js';
import { relationLabels } from './relation_evidence.js';
import { includesQuote } from './quote_match.js';
import { applyLoreRelationsToNpc, matchLoreEntriesForNpc, profileSettingSources } from './lore_profile_sync.js';
import { loadSharedLoreEntries, loreCharNameFor } from './profile_tasks.js';

const REL_REVIEW_QUOTED_RE = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)/gu;

// High-signal relational / emotional / bond / conflict cues used as a deterministic
// zero-API pre-filter so neutral action floors never waste LLM calls.
const REL_REVIEW_PROSE_CUE_RE = /信任|信赖|信服|怀疑|猜忌|戒备|防备|警惕|提防|忌惮|敌视|敌对|敌意|仇恨|仇敌|宿敌|死敌|死对头|竞争对手|政敌|怨恨|憎恨|痛恨|厌恶|讨厌|反感|轻蔑|鄙夷|不屑|嫌弃|杀意|决裂|绝交|断交|背叛|出卖|陷害|挟制|控制|威胁|强迫|软禁|囚禁|监视|羞辱|醋意|吃醋|嫉妒|情敌|暗恋|单恋|白月光|替身|前任|旧爱|契约伴侣|爱慕|爱上|深爱|喜欢|倾心|动心|心动|迷恋|依恋|依赖|偏爱|宠溺|纵容|护短|庇护|心疼|怜惜|关心|牵挂|敬重|尊敬|敬佩|崇拜|仰慕|感激|感谢|感恩|报恩|愧疚|亏欠|冷淡|疏远|疏离|失望|寒心|畏惧|惧怕|害怕|旧账|旧主|师徒|师尊|师父|同窗|同学|室友|邻居|同事|上司|下属|合伙人|雇主|保镖|线人|金主|共犯|交易对象|道侣|恋人|夫妻|未婚[夫妻]|挚友|闺蜜|盟友|同盟|战友|队友|仇人|恩人|搭档|青梅竹马|发小|好感|执念|占有|双修|亲吻|讨饶|求饶|表白|求婚|结盟|联手|反目|和解|原谅|托付|保护|发誓|立约|立下规矩|照顾/u;

const REL_REVIEW_FACT_CUE_RE = /信任|信赖|背叛|决裂|结盟|联手|反目|仇敌|死敌|死对头|竞争对手|政敌|情敌|暗恋|单恋|前任|契约伴侣|爱慕|喜欢|表白|求婚|道侣|师徒|同窗|室友|同事|合伙人|线人|共犯|金主|救命|相救|报恩|旧账|庇护|护短|照顾|威胁|强迫|控制|软禁|囚禁|监视|羞辱|讨饶|妥协|原谅|和解|道歉|醋意|吃醋|嫉妒|戒备|怀疑|试探|承诺|发誓|立约|立下规矩|托付|保护|双修|亲吻|拥抱|纠缠|暧昧|依赖|关心|心疼|冷落|疏远|讨厌|憎恨|厌恶|杀意|救下|出卖|陷害|欺骗|隐瞒|旧主|敌视|敌对|感激|敬重/u;

const REL_REVIEW_LORE_FORBIDDEN_RE = /如果|假如|假设|未解锁|解锁条件|好感度\s*[>=＝≥]|结局分支|未来阶段|黑化路线|阶段[二三四234]/u;

const REL_REVIEW_MAX_KEY_FACTS = 4;

function _relClean(v) {
    return typeof v === 'string' ? v.trim() : '';
}

function _relHasProtagPronoun(prose) {
    const narr = String(prose || '').replace(REL_REVIEW_QUOTED_RE, ' ');
    return /你(?!们)|我(?!们)/u.test(narr);
}

function _relActiveNpcIds(graph) {
    const out = [];
    for (const [id, npc] of graph.npcs) {
        if (!npc?.name || npc.name.length < 2) continue;
        if (graph.isNpcArchived?.(id) || graph.findExcludedNpc?.(id)) continue;
        out.push(id);
    }
    return out;
}

function _relMentionsNpc(graph, npcId, text, floor = null) {
    if (!text) return false;
    const npc = graph.npcs.get(npcId);
    if (!npc) return false;
    const names = [npc.name, ...(graph.getUniqueAliasesForNpc?.(npcId) || [])].filter(n => n && n.length >= 2);
    if (names.some(n => text.includes(n))) return true;
    if (graph.isProtagonistId?.(npcId) && Number.isInteger(floor) && graph.personaIdAtFloor?.(floor) === npcId) {
        return _relHasProtagPronoun(text);
    }
    return false;
}

function _relFactMentionsTarget(graph, fact, visibleText, targetId) {
    if (Array.isArray(fact?.entities)) {
        for (const ent of fact.entities) {
            if (!ent) continue;
            const resolved = graph.resolvePersonaId?.(ent, fact.messageId) || graph.resolveNpcId?.(ent, { floor: fact.messageId });
            if (resolved === targetId) return true;
        }
    }
    const labels = relationLabels(graph, targetId).filter(l => l && l.length >= 2);
    return labels.some(lbl => visibleText.includes(lbl));
}

function _relEdgeFirstFloor(graph, ownerId, targetId) {
    const raw = graph.npcs.get(ownerId)?.relations?.[targetId];
    if (!raw) return 0;
    const revs = Array.isArray(raw.revisions) ? raw.revisions.filter(r => r && !r.remove && Number.isInteger(r.floor)) : [];
    if (!revs.length) return Number.isInteger(raw.updatedAtMsg) && raw.updatedAtMsg >= 0 ? raw.updatedAtMsg : 0;
    return revs.reduce((min, r) => Math.min(min, r.floor), revs[0].floor);
}

function _relHasStoryRevisionAtFloor(graph, ownerId, targetId, floor) {
    const raw = graph.npcs.get(ownerId)?.relations?.[targetId];
    if (!raw || !Array.isArray(raw.revisions)) return false;
    return raw.revisions.some(r => r && r.floor === floor && r.source === 'story' && !r.remove);
}

// Pass 1 (zero API cost): retro-bind authorized high-signal historical facts onto
// existing relation edges' keyFactIds, anchored to each fact's own floor/originEvent
// so swiping, deleting or revoking that fact rolls back the binding cleanly.
export function retroBindRelationKeyFacts(targetGraph, { audit = null } = {}) {
    if (!targetGraph?.npcs?.size || !targetGraph?.facts?.size) return 0;
    let linked = 0;
    const activeIds = _relActiveNpcIds(targetGraph);
    for (const ownerId of activeIds) {
        const activeRels = targetGraph.getNpcRelationsAtFloor?.(ownerId, Infinity, false) || {};
        const targets = Object.keys(activeRels).filter(tid =>
            tid !== ownerId && targetGraph.npcs.has(tid) &&
            !targetGraph.isNpcArchived?.(tid) && !targetGraph.findExcludedNpc?.(tid)
        );
        if (!targets.length) continue;
        const ownerEdges = targetGraph.knowledgeEdges.get(ownerId);
        if (!ownerEdges?.size) continue;
        for (const targetId of targets) {
            const relState = activeRels[targetId];
            const existingKeys = new Set(Array.isArray(relState?.keyFactIds) ? relState.keyFactIds : []);
            if (existingKeys.size >= REL_REVIEW_MAX_KEY_FACTS) continue;
            const edgeFirstFloor = _relEdgeFirstFloor(targetGraph, ownerId, targetId);
            const candidates = [];
            for (const [fid, edge] of ownerEdges) {
                if (existingKeys.has(fid)) continue;
                if (!edge || edge.forgotten || edge.confidence === 0) continue;
                if (!['ACTOR', 'WITNESS', 'HEARSAY'].includes(edge.sourceType)) continue;
                const liveEdge = targetGraph._evidenceAt?.(ownerId, fid, Infinity);
                if (!liveEdge || liveEdge.forgotten || liveEdge.confidence === 0) continue;
                const fact = targetGraph.facts.get(fid);
                if (!fact || fact.sourceDeleted || targetGraph.isFactSourceDeleted?.(fact)) continue;
                if (fact.isEpisode || fact.supersededBy || fact.isFalseRumor || fact.evidenceIssue || fact.authorOriginalContent) continue;
                if (!Number.isInteger(fact.messageId) || fact.messageId < 0) continue;
                const visibleText = _relClean(liveEdge.distortedContent || fact.content);
                if (!visibleText) continue;
                if (!_relFactMentionsTarget(targetGraph, fact, visibleText, targetId)) continue;
                if (fact.category !== 'relation' && !REL_REVIEW_FACT_CUE_RE.test(visibleText)) continue;
                const score = (fact.category === 'relation' ? 4 : 0) +
                    (fact.isCore ? 3 : 0) +
                    (liveEdge.sourceType === 'ACTOR' ? 2 : liveEdge.sourceType === 'WITNESS' ? 1 : 0);
                candidates.push({ fact, visibleText, score });
            }
            if (!candidates.length) continue;
            candidates.sort((a, b) => b.score - a.score || b.fact.messageId - a.fact.messageId);
            const limit = Math.max(0, REL_REVIEW_MAX_KEY_FACTS - existingKeys.size);
            for (const { fact, visibleText } of candidates.slice(0, limit)) {
                const liveEdge = targetGraph._evidenceAt?.(ownerId, fact.id, Infinity);
                const learnedFloor = Number.isInteger(liveEdge?.learnedAtMsg) ? liveEdge.learnedAtMsg : 0;
                const bindFloor = Math.max(fact.messageId, learnedFloor, edgeFirstFloor);
                const res = targetGraph._writeRelation?.(ownerId, targetId, {
                    keyFactIds: [fact.id],
                    evidenceFactId: fact.id
                }, {
                    source: 'story',
                    floor: bindFloor,
                    evidence: visibleText.slice(0, 200),
                    originEvent: fact.eventId || null
                });
                if (res?.changed) {
                    linked++;
                    if (audit) {
                        auditWrite(audit, targetGraph, bindFloor, { factId: fact.id, npcId: `${ownerId}→${targetId}` },
                            '关系关联', '已补挂', '本地回溯关联关键记忆');
                    }
                }
            }
        }
    }
    return linked;
}

export function relationReviewSources(targetGraph, ctx, allowedFloors) {
    const read = selectedRoleReader(ctx.chat);
    const activeIds = _relActiveNpcIds(targetGraph);
    if (activeIds.length < 2) return { candidates: [], stampOnly: [] };
    const candidates = [];
    const stampOnly = [];
    for (const event of targetGraph.events.values()) {
        const floor = event.messageId;
        const row = ctx.chat?.[floor];
        const bf = event.backfill;
        if ((allowedFloors?.size && !allowedFloors.has(floor)) || !isReadableChatRow(row) ||
            missingFoldedOriginal(row) || event.manual || event.npcRepair ||
            event.segmentOf || event.segmentIds?.length || event.sourceDeleted || event.partialDelta ||
            event.incompleteExtraction || bf?.book || bf?.sourceDeleted || bf?.attemptOnly ||
            bf?.confirmedBody || (bf && bf.refs?.length !== 1)) continue;
        const prose = _relClean(read(event));
        if (prose.length < 12) continue;
        const baseRoster = new Set();
        for (const rawId of [...(event.participants || []), ...(event.earlierParticipants || [])]) {
            const resolved = targetGraph.resolvePersonaId?.(rawId, floor) || targetGraph.resolveNpcId?.(rawId, { floor });
            if (resolved && targetGraph.npcs.has(resolved) && !targetGraph.isNpcArchived?.(resolved) && !targetGraph.findExcludedNpc?.(resolved)) {
                baseRoster.add(resolved);
            }
        }
        const protagId = targetGraph.personaIdAtFloor?.(floor);
        if (protagId && targetGraph.npcs.has(protagId) && !targetGraph.isNpcArchived?.(protagId) && !targetGraph.findExcludedNpc?.(protagId)) {
            if (_relMentionsNpc(targetGraph, protagId, prose, floor)) baseRoster.add(protagId);
        }
        const mentioned = new Set(baseRoster);
        for (const id of activeIds) {
            if (mentioned.has(id)) continue;
            if (_relMentionsNpc(targetGraph, id, prose, floor)) mentioned.add(id);
        }
        const roster = [...mentioned];
        if (roster.length < 2) continue;
        const stamp = floorRelationStamp(targetGraph, event, row, prose);
        if (event.relationReviewStamp === stamp) continue;
        if (!REL_REVIEW_PROSE_CUE_RE.test(prose)) {
            stampOnly.push({ event, stamp });
            continue;
        }
        // Only send to LLM if at least one active on-stage character lacks a story relation
        // revision on this floor toward another mentioned character.
        const senders = baseRoster.size ? [...baseRoster] : roster;
        let hasUncoveredPair = false;
        for (const from of senders) {
            for (const to of roster) {
                if (from === to) continue;
                if (!_relHasStoryRevisionAtFloor(targetGraph, from, to, floor)) {
                    hasUncoveredPair = true;
                    break;
                }
            }
            if (hasUncoveredPair) break;
        }
        if (!hasUncoveredPair) {
            stampOnly.push({ event, stamp });
            continue;
        }
        const floorFacts = [];
        const idMap = new Map();
        for (const fid of targetGraph.factsByFloor?.get(floor) || []) {
            const f = targetGraph.facts.get(fid);
            if (!f || f.sourceDeleted || f.isEpisode || f.evidenceIssue || f.authorOriginalContent) continue;
            const refId = f.shortId || f.id;
            idMap.set(refId, f.id);
            idMap.set(f.id, f.id);
            floorFacts.push({ id: refId, content: String(f.content || '').slice(0, 140) });
            if (floorFacts.length >= 12) break;
        }
        candidates.push({
            kind: 'story',
            floor,
            event,
            prose: prose.slice(0, 2600),
            roster,
            rosterNames: roster.map(id => targetGraph.npcs.get(id)?.name || id),
            protagonist: protagId ? (targetGraph.npcs.get(protagId)?.name || protagId) : '',
            stamp,
            floorFacts,
            idMap
        });
    }
    candidates.sort((a, b) => a.floor - b.floor);
    return { candidates, stampOnly };
}

export function loreRelationReviewSources(targetGraph, ctx, entries) {
    if (!Array.isArray(entries) || !entries.length) return { candidates: [], stampOnly: [] };
    const activeIds = _relActiveNpcIds(targetGraph);
    if (activeIds.length < 2) return { candidates: [], stampOnly: [] };
    const userName = _relClean(ctx?.name1);
    const charName = loreCharNameFor(ctx);
    const candidates = [];
    const stampOnly = [];
    for (const ownerId of activeIds) {
        const npc = targetGraph.npcs.get(ownerId);
        if (!npc?.name) continue;
        const match = matchLoreEntriesForNpc(entries, npc.name, npc.aliases || [], {
            matchNames: true, userName, charName
        });
        if (!match?.matched?.length) continue;
        const settings = profileSettingSources(ctx, npc.name, match);
        const loreText = settings.map(s => _relClean(s?.text)).filter(Boolean).join('\n').slice(0, 2000);
        if (loreText.length < 12 || !REL_REVIEW_PROSE_CUE_RE.test(loreText)) continue;
        const mentionedTargets = activeIds.filter(otherId =>
            otherId !== ownerId && _relMentionsNpc(targetGraph, otherId, loreText, null)
        );
        if (!mentionedTargets.length) continue;
        const loreStamp = floorStamp({
            mes: JSON.stringify([RELATION_REVIEW_VERSION, match.hash || floorStamp({ mes: loreText }), ownerId, [...mentionedTargets].sort()])
        });
        if (npc.profile?.loreRelationStamp === loreStamp) continue;
        const existingRels = targetGraph.getNpcRelationsAtFloor?.(ownerId, Infinity, false) || {};
        const missingTargets = mentionedTargets.filter(tid => {
            const cur = existingRels[tid];
            return !cur || (!cur.kind && !cur.stance);
        });
        if (!missingTargets.length) {
            stampOnly.push({ ownerId, loreStamp });
            continue;
        }
        candidates.push({
            kind: 'lore',
            ownerId,
            ownerName: npc.name,
            loreText,
            roster: [ownerId, ...mentionedTargets],
            rosterNames: [ownerId, ...mentionedTargets].map(id => targetGraph.npcs.get(id)?.name || id),
            mentionedTargets,
            loreStamp
        });
    }
    return { candidates, stampOnly };
}

export async function supplementBackfillRelations(targetGraph, ctx, allowedFloors, {
    shared = null,
    watchLore = null,
    signal = null,
    check = () => {},
    setProgress = () => {},
    audit = null
} = {}) {
    const stats = { checked: 0, added: 0, loreAdded: 0, linked: 0, failed: 0, stamped: 0 };
    if (!targetGraph?.npcs?.size || signal?.aborted) return stats;

    // Pass 1: Zero-API local retro-binding of high-signal facts into keyFactIds
    stats.linked = retroBindRelationKeyFacts(targetGraph, { audit });

    const settings = getSettings();
    const storyPlan = relationReviewSources(targetGraph, ctx, allowedFloors);
    for (const { event, stamp } of storyPlan.stampOnly) {
        if (event.relationReviewStamp !== stamp) {
            event.relationReviewStamp = stamp;
            stats.stamped++;
        }
    }

    let lorePlan = { candidates: [], stampOnly: [] };
    if (settings.autoSeedProfileFromLore !== false) {
        const entries = await loadSharedLoreEntries(ctx, { shared, watchLore, signal });
        if (signal?.aborted) return stats;
        check();
        lorePlan = loreRelationReviewSources(targetGraph, ctx, entries);
        for (const { ownerId, loreStamp } of lorePlan.stampOnly) {
            const prof = targetGraph.npcs.get(ownerId)?.profile;
            if (prof && prof.loreRelationStamp !== loreStamp) {
                prof.loreRelationStamp = loreStamp;
                stats.stamped++;
            }
        }
    }

    const allSources = [...lorePlan.candidates, ...storyPlan.candidates];
    stats.checked = allSources.length;
    if (!allSources.length || signal?.aborted) return stats;

    const cfg = { ...settings.summaryApi };
    if (!buildRoute(settings) || cfg.mode === 'disabled') return stats;

    const reviewRules = resolvePromptWithSchema(
        settings.customPrompts,
        'relationReview',
        DEFAULT_RELATION_REVIEW_RULES,
        'relationReview'
    );
    const systemPrompt = buildBackfillSystemPrompt(reviewRules, {
        mode: cfg.mode,
        customSystemPrefix: cfg.customSystemPrefix
    });

    const batches = [];
    let batch = [];
    let size = 0;
    for (const src of allSources) {
        const payloadObj = src.kind === 'lore'
            ? { kind: 'lore', owner: src.ownerName, roster: src.rosterNames, text: src.loreText }
            : {
                kind: 'story',
                floor: src.floor,
                roster: src.rosterNames,
                ...(src.protagonist && { protagonist: src.protagonist }),
                ...(src.floorFacts.length && { facts: src.floorFacts }),
                text: src.prose
            };
        const input = JSON.stringify(payloadObj);
        if (batch.length && (batch.length >= 5 || size + input.length > 7500)) {
            batches.push(batch);
            batch = [];
            size = 0;
        }
        batch.push({ src, input });
        size += input.length;
    }
    if (batch.length) batches.push(batch);

    for (const [index, group] of batches.entries()) {
        if (signal?.aborted) return stats;
        check();
        setProgress('正在补抽遗漏的人物关系 · 第 ' + (index + 1) + ' / ' + batches.length + ' 批');
        const prompt = group.map(({ input }, i) => 'SOURCE ' + i + '\n' + input).join('\n\n');
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const cancel = () => controller?.abort();
        signal?.addEventListener?.('abort', cancel, { once: true });
        let items;
        try {
            items = await traceApiCall('智能补缺 · 关系补抽', ctx, async diagnostics => {
                const raw = await boundedTurnWait(generateSummary(cfg, {
                    ...STRUCTURED_EXTRACTION_OPTIONS,
                    systemPrompt,
                    prompt,
                    signal: controller?.signal || signal,
                    diagnostics,
                    graphBuild: true,
                    requireComplete: true,
                    timeoutMs: 90000
                }, ctx), 90000, signal, cancel);
                diagnostics.responseChars = raw?.length;
                diagnostics.decoding = true;
                const parsed = extractJsonPayload(raw);
                if (!Array.isArray(parsed?.items)) throw Object.assign(Error('缺少关系补抽结果'), { code: 'INVALID_JSON' });
                return parsed.items;
            });
        } catch (err) {
            if (signal?.aborted) return stats;
            check();
            stats.failed++;
            const stop = isTimeoutError(err) || err?.name === 'AbortError' || [401, 403, 429].includes(err?.status);
            if (audit) {
                const why = Number.isInteger(err?.status) ? '接口返回 HTTP ' + err.status
                    : stop ? '关系补抽超时或中止' : '关系补抽请求失败或返回格式错误';
                for (const { src } of group) {
                    const floor = src.kind === 'story' ? src.floor : -1;
                    const npcId = src.kind === 'lore' ? src.ownerId : (src.roster?.[0] || '');
                    auditWrite(audit, targetGraph, floor, { npcId }, '关系补抽', '未补齐', why);
                }
            }
            if (stop) {
                stats.failed += batches.length - index - 1;
                if (audit) {
                    for (const remaining of batches.slice(index + 1)) {
                        for (const { src } of remaining) {
                            const floor = src.kind === 'story' ? src.floor : -1;
                            const npcId = src.kind === 'lore' ? src.ownerId : (src.roster?.[0] || '');
                            auditWrite(audit, targetGraph, floor, { npcId }, '关系补抽', '未核对', '前一批关系补抽中止，未发送此项');
                        }
                    }
                }
                break;
            }
            continue;
        } finally {
            signal?.removeEventListener?.('abort', cancel);
        }
        if (signal?.aborted) return stats;
        check();

        for (const [i, { src }] of group.entries()) {
            const answers = items.filter(x => x && String(x.source) === String(i));
            if (answers.length !== 1 || !Array.isArray(answers[0].relations)) continue;
            const rels = answers[0].relations;

            if (src.kind === 'story') {
                const written = applyNpcRelations(targetGraph, {
                    relations: rels,
                    floor: src.floor,
                    prose: src.prose,
                    contextNpcs: src.roster,
                    originEvent: src.event.id,
                    idMap: src.idMap,
                    audit
                });
                stats.added += written;
                src.event.relationReviewStamp = src.stamp;
                stats.stamped++;
            } else if (src.kind === 'lore') {
                const verifiedLore = [];
                for (const row of rels) {
                    if (!row || typeof row !== 'object') continue;
                    const sender = _relClean(row.from ?? row.npc ?? row.npcId ?? src.ownerName);
                    const targetRaw = _relClean(row.to ?? row.target);
                    const fromId = targetGraph.resolvePersonaId?.(sender, 0) || targetGraph.resolveNpcId?.(sender);
                    const toId = targetGraph.resolvePersonaId?.(targetRaw, 0) || targetGraph.resolveNpcId?.(targetRaw);
                    if (fromId !== src.ownerId || !toId || !src.mentionedTargets.includes(toId)) continue;
                    const evidence = _relClean(row.evidence);
                    if (!evidence || REL_REVIEW_LORE_FORBIDDEN_RE.test(evidence) || !includesQuote(src.loreText, evidence)) {
                        if (audit) {
                            auditWrite(audit, targetGraph, 0, { npcId: `${src.ownerId}→${toId}` },
                                '世界书关系', '未写入', '设定引文未通过核验或含未来阶段条件', true, { local: true });
                        }
                        continue;
                    }
                    verifiedLore.push({
                        target: toId,
                        kind: _relClean(row.kind),
                        stance: _relClean(row.stance),
                        polarity: _relClean(row.polarity),
                        trust: _relClean(row.trust),
                        note: _relClean(row.note)
                    });
                }
                const loreWritten = applyLoreRelationsToNpc(targetGraph, src.ownerId, verifiedLore, { floor: 0 });
                stats.loreAdded += loreWritten;
                if (loreWritten > 0 && audit) {
                    auditWrite(audit, targetGraph, 0, { npcId: src.ownerId },
                        '世界书关系', '已写入', `从设定散文补齐 ${loreWritten} 条初始关系`);
                }
                const prof = targetGraph.npcs.get(src.ownerId)?.profile;
                if (prof) {
                    prof.loreRelationStamp = src.loreStamp;
                    stats.stamped++;
                }
            }
        }
    }

    // After adding new relations on old floors, run one lightweight local keyFactIds pass
    // so newly discovered edges also get anchored to existing high-signal facts.
    if (stats.added > 0 || stats.loreAdded > 0) {
        stats.linked += retroBindRelationKeyFacts(targetGraph, { audit });
    }

    return stats;
}
