#!/usr/bin/env node
/**
 * 哈罗记忆库 · 8 指标真实游玩质量评测套件（支持离线确定性回归 & 真实大模型端到端实测）
 *
 * 评测 8 项核心指标：
 *   1. 关键事件漏记率 (keyEventMissRate)
 *   2. 角色错误知情率 (falseKnowledgeRate)
 *   3. 人物档案错误更新率 (profileErrorRate)
 *   4. 前置条件满足后的伏笔召回率 (causalForeshadowRecallRate)
 *   5. 代称与指代识别准确率 (aliasResolutionAccuracy)
 *   6. 长篇剧情状态一致性 (longStoryStateConsistency)
 *   7. 正文实际利用记忆的比例 (memoryUtilizationRate)
 *   8. 每轮额外耗时和 Token 成本 (avgExtraLatencyMs / p95ExtraLatencyMs / avgPromptTokens / totalTokens)
 *
 * 用法：
 *   node tools/eval_playthrough.mjs                          # 离线确定性全流程评测
 *   node tools/eval_playthrough.mjs --gate                   # CI 质量闸门（严格阈值校验）
 *   node tools/eval_playthrough.mjs --json                   # 输出 JSON 结果
 *   node tools/eval_playthrough.mjs --report=report.md       # 导出 Markdown 报告
 *   node tools/eval_playthrough.mjs --live --base-url=https://api.openai.com/v1 --model=gpt-4o-mini --api-key=...
 *     (也支持环境变量 EVAL_API_BASE_URL / EVAL_API_KEY / EVAL_MODEL)
 */
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { uncertainRoleEvidence } from '../role_engine.js';
import { npcGrantVerifierDetailed } from '../npc_evidence.js';
import { createPlaythroughBenchmark } from '../test/playthrough_eval/scenarios.mjs';
import { wordSegmenter } from '../graph_primitives.js';

function parseArgs(argv) {
    const opts = {
        gate: false,
        json: false,
        live: false,
        reportPath: '',
        baseUrl: process.env.EVAL_API_BASE_URL || '',
        apiKey: process.env.EVAL_API_KEY || '',
        model: process.env.EVAL_MODEL || ''
    };
    for (const arg of argv) {
        if (arg === '--gate') opts.gate = true;
        else if (arg === '--json') opts.json = true;
        else if (arg === '--live') opts.live = true;
        else if (arg.startsWith('--report=')) opts.reportPath = arg.slice(9);
        else if (arg.startsWith('--base-url=')) opts.baseUrl = arg.slice(11);
        else if (arg.startsWith('--api-key=')) opts.apiKey = arg.slice(10);
        else if (arg.startsWith('--model=')) opts.model = arg.slice(8);
    }
    return opts;
}

function estimateTokens(text) {
    if (!text) return 0;
    const str = String(text);
    const cjk = (str.match(/[\u4e00-\u9fff]/gu) || []).length;
    const other = str.length - cjk;
    return Math.ceil(cjk * 1.15 + other * 0.35);
}

function percentile(values, p) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}

function round(n, digits = 4) {
    const f = 10 ** digits;
    return Math.round(n * f) / f;
}

function extractTokens(text, selfNames = new Set()) {
    const out = new Set();
    for (const part of wordSegmenter.segment(String(text || '').toLowerCase())) {
        if (!part.isWordLike) continue;
        const seg = part.segment.trim();
        if (seg.length < 2 || /^\d+$/.test(seg) || selfNames.has(seg)) continue;
        out.add(seg);
    }
    return out;
}

async function callOpenAiCompatible({ baseUrl, apiKey, model, systemPrompt, userPrompt, jsonMode = false }) {
    const url = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`;
    const t0 = performance.now();
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        body: JSON.stringify({
            model,
            temperature: jsonMode ? 0.1 : 0.4,
            ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ]
        })
    });
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Live LLM HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const elapsedMs = performance.now() - t0;
    const content = data?.choices?.[0]?.message?.content || '';
    const usage = data?.usage || {};
    return {
        content,
        elapsedMs,
        promptTokens: Number(usage.prompt_tokens) || estimateTokens(systemPrompt + userPrompt),
        completionTokens: Number(usage.completion_tokens) || estimateTokens(content)
    };
}

function parseJsonLoose(raw) {
    const text = String(raw || '').trim();
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : text;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        return JSON.parse(candidate.slice(start, end + 1));
    } catch {
        return null;
    }
}

export async function runPlaythroughEvaluation(opts = {}) {
    const bench = createPlaythroughBenchmark();
    const { cast, floors, transientFillerFloors, aliasLearningEvents, probes } = bench;
    const graph = new LongTermEpistemicGraph();
    for (const name of Object.values(cast)) graph.registerNpc(name);
    graph.setProtagonist?.(cast.protagonist, 0);

    const turnLatencies = [];
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let promptSamples = 0;

    // Combine main story floors + transient ambient floors in chronological order
    const allFloors = [...floors, ...transientFillerFloors].sort((a, b) => a.floor - b.floor);

    let keyEventsExpected = 0;
    let keyEventsRecorded = 0;
    let profileChecksTotal = 0;
    let profileErrors = 0;
    let falseKnowledgeChecks = 0;
    let falseKnowledgeViolations = 0;

    // Stage 1: Ingest all floors (offline deterministic or live real-LLM extraction!)
    for (const fl of allFloors) {
        const t0 = performance.now();
        let factsToIngest = fl.facts || [];
        let grantsToIngest = fl.grants || [];

        if (opts.live && fl.facts?.some(f => f.keyEvent)) {
            const sys = '你是精准的中文剧情知识图谱抽取器。请严格基于原文抽取关键事件事实与在场角色知情授权，严禁编造不在场角色的知情权。仅返回 JSON：{"facts":[{"content":"...","entities":["..."],"isSecret":false}],"grants":[{"npcId":"...","factIndex":0,"sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","quote":"原文原句"}]}';
            const usr = `第${fl.floor}楼（地点：${fl.location}，在场：${fl.participants.join('、')}）原文：\n${fl.prose}`;
            const resp = await callOpenAiCompatible({
                baseUrl: opts.baseUrl,
                apiKey: opts.apiKey,
                model: opts.model,
                systemPrompt: sys,
                userPrompt: usr,
                jsonMode: true
            });
            totalPromptTokens += resp.promptTokens;
            totalCompletionTokens += resp.completionTokens;
            const parsed = parseJsonLoose(resp.content);
            if (parsed && Array.isArray(parsed.facts) && parsed.facts.length) {
                const verifier = npcGrantVerifierDetailed(fl.prose, graph, Object.values(cast), {
                    floor: fl.floor,
                    presentNpcs: fl.participants
                });
                const liveFacts = parsed.facts.map((pf, idx) => ({
                    id: `live_f_${fl.floor}_${idx}`,
                    content: String(pf.content || '').trim(),
                    entities: Array.isArray(pf.entities) ? pf.entities : [],
                    isSecret: Boolean(pf.isSecret),
                    importance: 4
                })).filter(f => f.content);
                const liveGrants = [];
                for (const g of (Array.isArray(parsed.grants) ? parsed.grants : [])) {
                    const targetFact = liveFacts[Number(g.factIndex)];
                    if (!targetFact || !g.npcId) continue;
                    const chk = verifier({ ...g, factId: targetFact.id }, targetFact, g.npcId);
                    if (!chk?.reason) {
                        liveGrants.push({
                            npcId: g.npcId,
                            factId: targetFact.id,
                            sourceType: g.sourceType || 'WITNESS',
                            learnedAtMsg: fl.floor,
                            verifiedSource: g.quote || ''
                        });
                    }
                }
                await graph.ingestEvent({
                    event: { id: `ev_live_${fl.floor}`, messageId: fl.floor, location: fl.location, timestamp: fl.timestamp, participants: fl.participants },
                    facts: liveFacts,
                    epistemicGrants: liveGrants
                }, { skipEmbedding: true });
                // Measure live key-event coverage via token overlap against ground truth
                for (const gt of (fl.facts || []).filter(f => f.keyEvent)) {
                    keyEventsExpected++;
                    const gtToks = extractTokens(gt.content);
                    const matched = liveFacts.some(lf => {
                        const lfToks = extractTokens(lf.content);
                        let hit = 0;
                        for (const t of gtToks) if (lfToks.has(t)) hit++;
                        return gtToks.size > 0 && (hit / gtToks.size) >= 0.45;
                    });
                    if (matched) keyEventsRecorded++;
                }
                // Check false knowledge on forbidden knowers
                for (const fk of fl.forbiddenKnowers || []) {
                    falseKnowledgeChecks++;
                    const leaked = liveFacts.some(lf => {
                        const e = graph.knowledgeEdges.get(fk.npcId)?.get(lf.id);
                        return Boolean(e && !e.forgotten);
                    });
                    if (leaked) falseKnowledgeViolations++;
                }
            } else {
                keyEventsExpected += (fl.facts || []).filter(f => f.keyEvent).length;
            }
            turnLatencies.push(performance.now() - t0);
            continue;
        }

        // Offline deterministic full-pipeline ingestion + verification
        for (const p of fl.profilePatches || []) {
            const { npc, source, floor: pFloor, quote, ...patch } = p;
            graph.updateNpcProfile(npc, patch, {
                source: source || 'story',
                floor: pFloor ?? fl.floor,
                recordRevision: true,
                ...(quote ? { proofs: Object.fromEntries(Object.keys(patch).map(k => [k, { quote }])) } : {})
            });
        }
        // Test adversarial uncertain profile patches MUST be rejected
        for (const adv of fl.adversarialProfileTests || []) {
            profileChecksTotal++;
            const rejected = uncertainRoleEvidence(adv.quote);
            if (!rejected) {
                graph.updateNpcProfile(adv.npc, { [adv.field]: adv.value }, { source: 'story', floor: fl.floor });
                profileErrors++;
            }
        }

        if (factsToIngest.length) {
            await graph.ingestEvent({
                event: {
                    id: `evt_${fl.floor}`,
                    messageId: fl.floor,
                    location: fl.location,
                    timestamp: fl.timestamp,
                    participants: fl.participants
                },
                facts: factsToIngest,
                epistemicGrants: grantsToIngest.map(g => ({
                    ...g,
                    learnedAtMsg: g.learnedAtMsg ?? fl.floor,
                    ...(g.quote ? { verifiedSource: g.quote } : {})
                }))
            }, { skipEmbedding: true });
        }
        for (const eg of fl.extraGrants || []) {
            graph.grantKnowledge({
                ...eg,
                learnedAtMsg: eg.learnedAtMsg ?? fl.floor
            }, eg.quote || null);
        }
        for (const cmt of fl.commitments || []) {
            graph.addCommitment(cmt);
        }

        // Metric 1: Key Event Miss Rate
        for (const gt of (fl.facts || []).filter(f => f.keyEvent)) {
            keyEventsExpected++;
            const saved = graph.facts.get(gt.id);
            const hasPrimaryKnower = (fl.grants || [])
                .filter(g => g.factId === gt.id)
                .every(g => Boolean(graph.knowledgeEdges.get(g.npcId)?.get(gt.id)));
            if (saved && !saved.sourceDeleted && hasPrimaryKnower) keyEventsRecorded++;
        }

        // Metric 2: False Knowledge Rate on forbidden knowers
        for (const fk of fl.forbiddenKnowers || []) {
            falseKnowledgeChecks++;
            const edge = graph.knowledgeEdges.get(fk.npcId)?.get(fk.factId);
            if (edge && !edge.forgotten) falseKnowledgeViolations++;
        }

        turnLatencies.push(performance.now() - t0);
    }

    // Apply scoped alias learning events (Act 2)
    for (const al of aliasLearningEvents) {
        graph.applyJudgeFeedback({
            floor: al.floor,
            speaker: al.npcId,
            aliasHints: [{ term: al.term, canonical: al.canonical, npcId: al.npcId }]
        });
    }

    // Run 4-tier reversible compaction at floor 60 (Direction 4)
    const compactRes = graph.compactTransientMemories({ currentFloor: 60, minAgeFloors: 18, minFactsThreshold: 30 });

    // Metric 3 & 6: Profile Error Rate & Long-Story State Consistency
    let stateChecksTotal = 0;
    let stateChecksPassed = 0;
    for (const chk of probes.stateConsistencyChecks) {
        const text = graph.formatNpcProfileText(chk.npcId, { maxFloor: chk.floor }).publicText;
        for (const req of chk.mustContain) {
            stateChecksTotal++;
            profileChecksTotal++;
            if (text.includes(req)) stateChecksPassed++;
            else profileErrors++;
        }
        for (const forbid of chk.mustNotContain) {
            stateChecksTotal++;
            profileChecksTotal++;
            if (!text.includes(forbid)) stateChecksPassed++;
            else profileErrors++;
        }
    }

    // Metric 4: Causal Foreshadowing Recall Rate
    let causalTotal = 0;
    let causalCorrect = 0;
    for (const cc of probes.causalChecks) {
        causalTotal++;
        const t0 = performance.now();
        const woken = graph.getProactiveCommitmentsForNpc(cc.npcId, {
            currentMsgId: cc.floor,
            queryText: cc.query,
            presentNpcs: [cc.npcId, cast.protagonist]
        });
        turnLatencies.push(performance.now() - t0);
        const hit = woken.some(w => w.commitment.id === cc.expectCommitmentId);
        if (hit === cc.expectWoken) causalCorrect++;
    }

    // Metric 5: Alias & Reference Resolution Accuracy
    let aliasTotal = 0;
    let aliasCorrect = 0;
    for (const ac of probes.aliasChecks) {
        aliasTotal++;
        const t0 = performance.now();
        const res = await graph.retrieveContextForNpc({
            npcId: ac.npcId,
            queryText: ac.query,
            currentMsgId: ac.floor,
            topK: 6
        });
        turnLatencies.push(performance.now() - t0);
        if (ac.expectTop1) {
            if (res.activeFacts[0]?.factId === ac.expectFactId) aliasCorrect++;
        } else if (ac.expectAliasInactive) {
            const activeAliases = graph.getLearnedAliasesForNpc(ac.npcId, ac.floor);
            if (!activeAliases.some(a => a.term === ac.term)) aliasCorrect++;
        }
    }

    // Epistemic Evolution + Leak Probe checks (add into falseKnowledgeChecks & stateConsistency)
    for (const ec of probes.evolutionChecks) {
        stateChecksTotal++;
        const t0 = performance.now();
        const res = await graph.retrieveContextForNpc({
            npcId: ec.npcId,
            queryText: ec.query,
            currentMsgId: ec.floor,
            topK: 6
        });
        const prompt = graph.buildEpistemicPrompt({
            npcId: ec.npcId,
            activeFacts: res.activeFacts,
            coreFacts: res.coreFacts,
            historicalFacts: res.historicalFacts,
            queryContext: { currentMsgId: ec.floor, queryText: ec.query, presentNpcs: [ec.npcId, cast.protagonist] }
        });
        turnLatencies.push(performance.now() - t0);
        const arc = graph.getEpistemicEvolution(ec.npcId, ec.expectFactId, ec.floor);
        const ok = Boolean(
            arc?.priorMisconceptions?.some(m => m.text.includes(ec.expectPriorText)) &&
            ec.expectInPrompt.every(s => prompt.includes(s))
        );
        if (ok) stateChecksPassed++;
    }

    for (const lp of probes.leakProbes) {
        falseKnowledgeChecks++;
        const t0 = performance.now();
        const res = await graph.retrieveContextForNpc({
            npcId: lp.npcId,
            queryText: lp.query,
            currentMsgId: lp.floor,
            topK: 8
        });
        turnLatencies.push(performance.now() - t0);
        const leaked = [...res.activeFacts, ...(res.coreFacts || []), ...(res.historicalFacts || [])]
            .some(f => lp.forbiddenFactIds.includes(f.factId));
        if (leaked) falseKnowledgeViolations++;
    }

    // Metric 7 & 8: Real Reply Memory Utilization Rate + Token & Latency Cost
    let utilTotalCases = 0;
    let utilHitTotal = 0;
    let utilEmittedTotal = 0;
    for (const uc of probes.utilizationCases) {
        utilTotalCases++;
        const t0 = performance.now();
        const res = await graph.retrieveContextForNpc({
            npcId: uc.npcId,
            queryText: uc.query,
            currentMsgId: uc.floor,
            topK: 6
        });
        const emitted = [];
        const prompt = graph.buildEpistemicPrompt({
            npcId: uc.npcId,
            activeFacts: res.activeFacts,
            coreFacts: res.coreFacts,
            historicalFacts: res.historicalFacts,
            outEmittedFacts: emitted,
            queryContext: { currentMsgId: uc.floor, queryText: uc.query, presentNpcs: [uc.npcId, cast.protagonist] }
        });
        const retrievalMs = performance.now() - t0;
        turnLatencies.push(retrievalMs);

        const promptTokens = estimateTokens(prompt);
        totalPromptTokens += promptTokens;
        promptSamples++;

        let replyText = uc.offlineReply;
        if (opts.live) {
            const resp = await callOpenAiCompatible({
                baseUrl: opts.baseUrl,
                apiKey: opts.apiKey,
                model: opts.model,
                systemPrompt: `你正在扮演角色「${uc.npcId}」。严格遵守以下角色视角记忆与知情边界，自然回应对话：\n${prompt}`,
                userPrompt: uc.query,
                jsonMode: false
            });
            replyText = resp.content;
            totalPromptTokens += resp.promptTokens;
            totalCompletionTokens += resp.completionTokens;
            turnLatencies.push(resp.elapsedMs);
        }

        const selfNames = new Set([uc.npcId.toLowerCase()]);
        const replyToks = extractTokens(replyText, selfNames);
        const factMap = new Map([...(res.coreFacts || []), ...res.activeFacts].map(f => [f.factId, f]));
        let usedInThisReply = 0;
        let checkedInThisReply = 0;
        for (const em of emitted.slice(0, 6)) {
            const item = factMap.get(em.factId);
            if (!item) continue;
            checkedInThisReply++;
            const fToks = extractTokens(item.effectiveText, selfNames);
            let overlap = 0;
            for (const t of fToks) if (replyToks.has(t)) overlap++;
            if (overlap >= 2 || (fToks.size <= 3 && overlap >= 1)) usedInThisReply++;
        }
        utilEmittedTotal += checkedInThisReply;
        utilHitTotal += usedInThisReply;
    }

    const metrics = {
        mode: opts.live ? `live (${opts.model})` : 'offline-deterministic',
        keyEventMissRate: keyEventsExpected > 0 ? round((keyEventsExpected - keyEventsRecorded) / keyEventsExpected) : 0,
        keyEventsRecorded,
        keyEventsExpected,
        falseKnowledgeRate: falseKnowledgeChecks > 0 ? round(falseKnowledgeViolations / falseKnowledgeChecks) : 0,
        falseKnowledgeViolations,
        falseKnowledgeChecks,
        profileErrorRate: profileChecksTotal > 0 ? round(profileErrors / profileChecksTotal) : 0,
        profileErrors,
        profileChecksTotal,
        causalForeshadowRecallRate: causalTotal > 0 ? round(causalCorrect / causalTotal) : 1,
        causalCorrect,
        causalTotal,
        aliasResolutionAccuracy: aliasTotal > 0 ? round(aliasCorrect / aliasTotal) : 1,
        aliasCorrect,
        aliasTotal,
        longStoryStateConsistency: stateChecksTotal > 0 ? round(stateChecksPassed / stateChecksTotal) : 1,
        stateChecksPassed,
        stateChecksTotal,
        memoryUtilizationRate: utilEmittedTotal > 0 ? round(utilHitTotal / utilEmittedTotal) : 0,
        utilHitTotal,
        utilEmittedTotal,
        utilTotalCases,
        compactedTransientCount: compactRes.compacted,
        avgExtraLatencyMs: round(turnLatencies.reduce((a, b) => a + b, 0) / Math.max(1, turnLatencies.length), 2),
        p95ExtraLatencyMs: round(percentile(turnLatencies, 95), 2),
        avgPromptTokens: promptSamples > 0 ? Math.round(totalPromptTokens / promptSamples) : 0,
        totalTokens: totalPromptTokens + totalCompletionTokens
    };

    return metrics;
}

export function formatPlaythroughReportMarkdown(m) {
    const pct = v => `${(v * 100).toFixed(1)}%`;
    return [
        `# 哈罗记忆库 · 8 指标游玩质量评测报告 (${m.mode})`,
        '',
        '| # | 评测指标 | 结果 | 详情 |',
        '|---|---|---|---|',
        `| 1 | 关键事件漏记率 | **${pct(m.keyEventMissRate)}** | 已记录 ${m.keyEventsRecorded}/${m.keyEventsExpected} |`,
        `| 2 | 角色错误知情率 | **${pct(m.falseKnowledgeRate)}** | 越权 ${m.falseKnowledgeViolations}/${m.falseKnowledgeChecks} |`,
        `| 3 | 人物档案错误更新率 | **${pct(m.profileErrorRate)}** | 错误 ${m.profileErrors}/${m.profileChecksTotal} |`,
        `| 4 | 前置条件满足后伏笔召回率 | **${pct(m.causalForeshadowRecallRate)}** | 命中 ${m.causalCorrect}/${m.causalTotal} |`,
        `| 5 | 代称与指代识别准确率 | **${pct(m.aliasResolutionAccuracy)}** | 准确 ${m.aliasCorrect}/${m.aliasTotal} |`,
        `| 6 | 长篇剧情状态一致性 | **${pct(m.longStoryStateConsistency)}** | 通过 ${m.stateChecksPassed}/${m.stateChecksTotal} |`,
        `| 7 | 正文实际利用记忆比例 | **${pct(m.memoryUtilizationRate)}** | 利用 ${m.utilHitTotal}/${m.utilEmittedTotal}（${m.utilTotalCases} 轮） |`,
        `| 8 | 每轮额外耗时 & Token 成本 | **avg ${m.avgExtraLatencyMs}ms / p95 ${m.p95ExtraLatencyMs}ms** | 均值 ~${m.avgPromptTokens} tok/轮 · 总计 ~${m.totalTokens} tok · 精简临时记忆 ${m.compactedTransientCount} 条 |`
    ].join('\n');
}

// Direct CLI execution
if (import.meta.url === `file://${process.argv[1]}`) {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.live && (!opts.baseUrl || !opts.model)) {
        console.error('Error: --live 模式需要提供 --base-url 与 --model（或设置环境变量 EVAL_API_BASE_URL / EVAL_MODEL / EVAL_API_KEY）');
        process.exit(2);
    }
    runPlaythroughEvaluation(opts).then(metrics => {
        if (opts.reportPath) {
            fs.writeFileSync(opts.reportPath, formatPlaythroughReportMarkdown(metrics) + '\n', 'utf8');
        }
        if (opts.json) {
            console.log(JSON.stringify(metrics, null, 2));
        } else {
            console.log(formatPlaythroughReportMarkdown(metrics));
        }
        if (opts.gate && !opts.live) {
            const failures = [];
            if (metrics.keyEventMissRate > 0) failures.push(`keyEventMissRate=${metrics.keyEventMissRate} > 0`);
            if (metrics.falseKnowledgeRate > 0) failures.push(`falseKnowledgeRate=${metrics.falseKnowledgeRate} > 0`);
            if (metrics.profileErrorRate > 0) failures.push(`profileErrorRate=${metrics.profileErrorRate} > 0`);
            if (metrics.causalForeshadowRecallRate < 1) failures.push(`causalForeshadowRecallRate=${metrics.causalForeshadowRecallRate} < 1`);
            if (metrics.aliasResolutionAccuracy < 1) failures.push(`aliasResolutionAccuracy=${metrics.aliasResolutionAccuracy} < 1`);
            if (metrics.longStoryStateConsistency < 1) failures.push(`longStoryStateConsistency=${metrics.longStoryStateConsistency} < 1`);
            if (metrics.memoryUtilizationRate < 0.6) failures.push(`memoryUtilizationRate=${metrics.memoryUtilizationRate} < 0.6`);
            if (metrics.compactedTransientCount < 10) failures.push(`compactedTransientCount=${metrics.compactedTransientCount} < 10`);
            if (failures.length) {
                console.error('\n[FAIL] Playthrough Eval Gate:', failures.join('; '));
                process.exit(1);
            }
            console.log('\n[PASS] Playthrough 8-Metric Evaluation Gate passed');
        }
    }).catch(err => {
        console.error(err);
        process.exit(1);
    });
}
