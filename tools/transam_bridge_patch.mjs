#!/usr/bin/env node
/**
 * 三红 TRANS-AM 预设 × 哈罗记忆库 联调补丁脚本（haro-bridge v1）
 *
 * 用法：
 *   node tools/transam_bridge_patch.mjs <输入三红预设.json> [输出预设.json]
 *
 * 特性：
 * - 完全幂等：对已打补丁的预设重复执行结果保持一致。
 * - 显式锚点校验：任意一处锚点缺失都会报错并指出具体项，绝不静默半残输出。
 * - 内置 JS 语法检查：使用 vm.Script 对修改后的历史窗口、控制台、通信内核脚本逐一做语法验证。
 * - 绝不修改原始输入文件。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { usesNativeDice, usesStratifiedGraph } from '../transam_patch_utils.js';
import { patchHistoryHandoff } from '../transam_history.js';
import { reviseHaroRule, patchFollowupTrailers } from '../transam_prompts.js';
import { mountRubyWriting } from './transam_ruby.mjs';
import { patchDrawScript, patchDrawKernel } from './transam_draw.mjs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

export const HARO_BRIDGE_VERSION = 1;
export const HARO_ENTRY_ID = 'ta-haro-memory';
const PATCH_TAG = 'haro-bridge v1';

const HARO_STATIC_RULE_CONTENT = `<ta_rule_haro_memory>
<!-- ${PATCH_TAG} -->
Slot 8: <ta_graph_delta> trailing graph block after all story/side/update blocks and before <ta_resolve>.
【哈罗记忆库联调建图规则（固定静态部分，仅在 ta-haro-memory 启用时生效）】
1. 位置与次数（Slot 8）：在正文及所有已启用的三红侧栏/尾部块（</ta_record>、</ta_choices>、</UpdateVariable>、<!-- <tableEdit> --> 等）之后、</ta_resolve> 之前，输出且仅输出一次闭合的 <ta_graph_delta>{...}</ta_graph_delta>（绝不放在代码块围栏内，不复述规则）。
2. JSON 结构：
{"present":["本场实际在场人物"],"trackedNpcs":["本轮出现或被提及的重要具名/常驻人物，不含无名路人"],"userPresent":["直接听到玩家上条发言的人物，可选"],"storyTime":"照抄本轮<ta_time>","location":"地点","aliases":{"真名":["本轮明确出现的专属昵称/代号，禁填大叔/老板/学长等通用称谓，可选"]},"facts":[{"id":"<按本轮约束前缀>","storyTime":"闪回/跳时可选独立时间","content":"一句客观具体的已发生事实","entities":["实体"],"keywords":["检索词"],"isSecret":false,"anchor":"3-6字正文锚点(私密/细节可选)","subtle":false,"requiresAbilities":[],"supersedesFactId":null,"state":{"entity":"实体","field":"condition|owner|relationship|location|other","value":"持久状态新值(仅关键物品易手/负伤被俘/阵营变更等填写，日常走动勿填)，可选"}}],"grants":[{"npcId":"人物名","factId":"<id>","sourceType":"ACTOR|WITNESS|HEARSAY|INFERRED|RUMOR_FALSE","sourceNpc":null,"confidence":1,"distortedContent":null,"noticedCue":null,"basisFactIds":[]}]}
3. 证据边界：facts 仅记录本轮正文中「实际发生」的客观事件。选项菜单、计划、假设、内心独白、传闻内容、单纯提及某人某地，以及玩家发言中未说出口的心理活动/动机/计划/回忆/感受均不算「已发生」。
4. 严格知情授权：只给本轮亲历、目击或经明确转述获知的具名人物授出 grants；不在场者不授权；<ta_npc_inner>/<ta_inner> 内心戏仅授权给思考者本人；玩家未说出口的心声/动机/计划/回忆对所有 NPC 0% 可见，严禁写入 facts 或授给任何在场人物；部分告知务必在 distortedContent 写清实际听到的版本；隐蔽细节（subtle:true）须填 noticedCue，推论（INFERRED）须在 basisFactIds 列出已知线索短ID。
5. 状态演进与无事处理：物品转移、关系破裂、誓言违背等覆盖旧状态时必须填写 supersedesFactId（支持短ID如 f1）；本轮无新事实时输出空数组 {"present":[],"facts":[],"grants":[]}。
6. v1.0 动态档案·主观关系·约定（可选顶层数组，仅本轮正文明确确立或变更时按需附加）：
- profilePatches:[{"npc":"人物名","role":"","appearance":"","status":"","publicTraits":"","privateTraits":""}]（禁编造能力）
- relations:[{"from":"人物A","to":"目标","stance":"立场","trust":"信任度","note":"单向主观印象"}]
- commitments:[{"action":"add|fulfill|cancel","id":"","content":"约定/伏笔内容","knowers":["明确知情的具名人物(必填，不清则省略整条)"],"withNpcs":[],"triggerLocation":"","triggerTime":"","triggerItems":[]}]
7. 离线转述（可选）：可另附 <graph_op>{"type":"TELL","from":"告知者","to":"听者","factId":"f1","text":"实际转述内容","isFalseRumor":false}</graph_op>。
</ta_rule_haro_memory>`;

function appendBeforeClosingTag(text, closingTag, marker, addition, label) {
    if (typeof text !== 'string') throw new Error(`[${label}] 内容不是字符串`);
    if (text.includes(marker)) return { text, changed: false };
    const idx = text.lastIndexOf(closingTag);
    if (idx < 0) throw new Error(`[${label}] 未找到闭合标签 ${closingTag}`);
    const next = text.slice(0, idx).replace(/\s*$/, '') + '\n' + addition + '\n' + text.slice(idx);
    return { text: next, changed: true };
}

function upgradeBeforeClosingTag(text, closingTag, legacyLineRe, marker, addition, label) {
    if (typeof text !== 'string') throw new Error(`[${label}] 内容不是字符串`);
    const cleaned = legacyLineRe ? text.replace(legacyLineRe, '') : text;
    const removedLegacy = cleaned !== text;
    const res = appendBeforeClosingTag(cleaned, closingTag, marker, addition, label);
    return { text: res.text, changed: removedLegacy || res.changed };
}

function replaceOnce(source, anchor, replacement, marker, label) {
    if (source.includes(marker)) return { text: source, changed: false };
    const idx = source.indexOf(anchor);
    if (idx < 0) throw new Error(`[${label}] 未找到锚点：${anchor.slice(0, 90)}`);
    if (source.indexOf(anchor, idx + anchor.length) >= 0) {
        throw new Error(`[${label}] 锚点不唯一：${anchor.slice(0, 90)}`);
    }
    return {
        text: source.slice(0, idx) + replacement + source.slice(idx + anchor.length),
        changed: true
    };
}

function verifyScriptSyntax(code, filename) {
    try {
        new vm.Script(code, { filename });
    } catch (err) {
        throw new Error(`[语法校验失败: ${filename}] ${err.message}`);
    }
}

// Shared by the offline builder, the snapshot importer and the live migration.
// Until 1.5.0.7 H/N had no gate switch. The old default for inactive C was
// false as well. Retain the active C or A preference and later per-tier choices.
export function applyHaroGateSettings(preset, previous, previousTier, version) {
    const ext = preset.extensions.transam_console;
    const legacy = /^1\.5\.0\.[0-6]$/.test(String(version || ''));
    const tiers = ext.tierPacks?.commonHE || ['1.6.0.9', '1.6.0.18'].includes(ext.presetVersion) ? ['4H', 'HE', '4N', '4C'] : ['4H', '4N', '4C'];
    const gate = {};
    for (const tier of tiers) {
        const from = tier === '4C' && previousTier === '4A' ? '4A' : tier;
        const saved = previous?.[from];
        const placeholder = legacy && (tier !== '4C' || previousTier !== from);
        gate[tier] = typeof saved === 'boolean' && !placeholder ? saved : true;
    }
    ext.epistemicGateByTier = gate;
    const enabled = gate[ext.activeTier] ?? true;
    const sync = row => {
        if ((row?.id ?? row?.identifier) === 'ta-4a-epistemic-gate') row.enabled = enabled;
    };
    preset.prompts?.forEach(sync);
    for (const bucket of preset.prompt_order || []) bucket.order?.forEach(sync);
}

// These two factory rows were outside the tier packs in 1.5.0.4. Treat only
// the complete stock texts as factory values during automatic/manual migration.
export function isHaroLegacyFactory(version, id, text) {
    if (version !== '1.5.0.4' || typeof text !== 'string') return false;
    const expected = id === 'ta-4a-epistemic-gate' ? [602, 0xe46a0539]
        : id === 'ta-cot-brief' ? [2086, 0x6eda8ebc] : null;
    if (!expected) return false;
    const lf = text.replace(/\r\n/g, '\n');
    if (lf.length !== expected[0]) return false;
    let h = 2166136261;
    for (let i = 0; i < lf.length; i++) h = Math.imul(h ^ lf.charCodeAt(i), 16777619);
    return (h >>> 0) === expected[1];
}

export function patchTransAmPreset(rawPreset) {
    const preset = structuredClone(rawPreset);
    const report = { applied: [], skipped: [] };
    const mark = (name, changed) => (changed ? report.applied : report.skipped).push(name);

    if (!Array.isArray(preset.prompts) || !Array.isArray(preset.prompt_order)) {
        throw new Error('输入不是有效的 SillyTavern 预设 JSON（缺少 prompts 或 prompt_order）');
    }
    const ext = preset.extensions || {};
    const thScripts = ext?.tavern_helper?.scripts;
    const tc = ext?.transam_console;
    if (!Array.isArray(thScripts) || !tc) {
        throw new Error('输入不是有效的三红 TRANS-AM 预设（缺少 tavern_helper.scripts 或 transam_console）');
    }

    const byId = new Map(preset.prompts.map(p => [p.identifier, p]));
    const tp = tc.tierPacks || {};

    // ---------- P1: 新增 ta-haro-memory 条目（不进 tierPacks，默认关，检测到 __haroMemory__ 自动开） ----------
    const nativeDice = usesNativeDice(tc.presetVersion);
    const modern = nativeDice || tc.presetVersion === '1.5.0.9';
    const joint = modern || tc.presetVersion === '1.5.0.4';
    if (tc.presetVariant === 'archive-4a') throw Error('此文件为独立 4A 停更归档，请使用三合一主线预设。');
    if (modern && !tc.haroBridgeVersion) {
        applyHaroGateSettings(preset);
        mark('P21:per-tier-knowledge', true);
    }
    const staticRules = joint
        ? HARO_STATIC_RULE_CONTENT.replace('</ta_rule_haro_memory>', '8. 人物只知道自己亲历或被告知的内容。共知仅限列名者，传闻须保留来源与不确定性。问及无依据的具体细节时可自然说不知道，不得拿楼层号、记录编号或时间当作答案。\n</ta_rule_haro_memory>')
        : HARO_STATIC_RULE_CONTENT;
    // The console can export the live rule as id instead of identifier.
    // Reuse that row to avoid injecting a second, conflicting Slot 8 rule.
    let haroEntry = byId.get(HARO_ENTRY_ID) || preset.prompts.find(p => p?.id === HARO_ENTRY_ID);
    let p1Changed = false;
    if (!haroEntry) {
        haroEntry = {
            identifier: HARO_ENTRY_ID,
            name: '🧠丨哈罗记忆联动（联调自动管理）',
            system_prompt: false,
            enabled: false,
            marker: false,
            role: 'system',
            content: staticRules,
            injection_position: 1,
            injection_depth: 4,
            injection_order: 100,
            forbid_overrides: false
        };
        preset.prompts.push(haroEntry);
        byId.set(HARO_ENTRY_ID, haroEntry);
        p1Changed = true;
    } else {
        if (!modern && haroEntry.content !== staticRules && haroEntry.content !== reviseHaroRule(staticRules, tc.presetVersion)) {
            haroEntry.content = staticRules;
            p1Changed = true;
        }
        // 第二轮#17: SillyTavern 中 1 为按深度绝对注入，保证静态规则真正落在深度 4
        if (haroEntry.injection_position !== 1) {
            haroEntry.injection_position = 1;
            p1Changed = true;
        }
        if (haroEntry.injection_depth !== 4) {
            haroEntry.injection_depth = 4;
            p1Changed = true;
        }
    }
    for (const ordObj of preset.prompt_order) {
        if (!Array.isArray(ordObj.order)) continue;
        if (!ordObj.order.some(x => x.identifier === HARO_ENTRY_ID)) {
            const contractIdx = ordObj.order.findIndex(x => x.identifier === 'ta-output-contract');
            const insertAt = contractIdx >= 0 ? contractIdx + 1 : ordObj.order.length;
            ordObj.order.splice(insertAt, 0, { identifier: HARO_ENTRY_ID, enabled: false });
            p1Changed = true;
        }
    }
    mark('P1:ta-haro-memory', p1Changed);

    // Upgrade the shared factory rule even when this build has no history
    // window. Keep existing gates, insertion depth and custom rows unchanged.
    if (modern && preset.prompts.filter(row => (row?.id ?? row?.identifier) === HARO_ENTRY_ID).length === 1) {
        const content = reviseHaroRule(haroEntry.content, tc.presetVersion);
        mark('P31:followups', patchFollowupTrailers(preset) || content !== haroEntry.content);
        haroEntry.content = content;
    }

    // ---------- P2: ta-output-contract（生效条目 + 3 档位包，适配 v1.4.1.2 Slot 体系并兼容清理旧 HARO TAIL ⑦+） ----------
    const p2LegacyRe = /^[ \t]*HARO TAIL ⑦\+[^\r\n]*\r?\n?/gm;
    const p2Marker = 'HARO SLOT 8:';
    const p2Add = 'HARO SLOT 8: When ta-haro-memory is ON, append one closed <ta_graph_delta>...</ta_graph_delta> block at Slot 8 (after all enabled story/side blocks and any <UpdateVariable>/<!-- <tableEdit> -->, before <ta_resolve>); </ta_graph_delta> is an authorized tail closer.';
    {
        const p = byId.get('ta-output-contract');
        if (!p) throw new Error('[P2] 缺少 ta-output-contract');
        let ch = false;
        const r0 = upgradeBeforeClosingTag(p.content, '</ta_rule_output_contract>', p2LegacyRe, p2Marker, p2Add, 'P2:main');
        p.content = r0.text; ch ||= r0.changed;
        for (const packName of ['common4H4N', 'commonHE', 'override4N', 'common4A4C', 'override4A']) {
            if (typeof tp[packName]?.['ta-output-contract'] === 'string') {
                const rp = upgradeBeforeClosingTag(tp[packName]['ta-output-contract'], '</ta_rule_output_contract>', p2LegacyRe, p2Marker, p2Add, `P2:${packName}`);
                tp[packName]['ta-output-contract'] = rp.text; ch ||= rp.changed;
            }
        }
        mark('P2:ta-output-contract+tierPacks', ch);
    }

    // ---------- P3: ta-4h-deep-execution（生效条目 + common4H4N） ----------
    const p3Marker = 'HARO DELTA MARGIN:';
    const p3Add = 'HARO DELTA MARGIN: When ta-haro-memory is ON, <ta_graph_delta> is an authorized Slot 8 tail tag (before <ta_resolve>); reserve tail margin so </ta_graph_delta> closes cleanly.';
    {
        const p = byId.get('ta-4h-deep-execution');
        if (!p) throw new Error('[P3] 缺少 ta-4h-deep-execution');
        let ch = false;
        const r0 = appendBeforeClosingTag(p.content, '</ta_rule_4h_execution>', p3Marker, p3Add, 'P3:main');
        p.content = r0.text; ch ||= r0.changed;
        if (typeof tp.common4H4N?.['ta-4h-deep-execution'] === 'string') {
            const rp = appendBeforeClosingTag(tp.common4H4N['ta-4h-deep-execution'], '</ta_rule_4h_execution>', p3Marker, p3Add, 'P3:common4H4N');
            tp.common4H4N['ta-4h-deep-execution'] = rp.text; ch ||= rp.changed;
        }
        mark('P3:ta-4h-deep-execution+tierPacks', ch);
    }

    // ---------- P4: ta-output-integrity（生效条目 + 3 档位包，防止切档覆盖续写规则） ----------
    const p4Marker = 'HARO CONTINUE:';
    const p4Add = 'HARO CONTINUE: On continue, if <ta_graph_delta> was cut open, close it cleanly; never duplicate an already-closed <ta_graph_delta>.';
    {
        const p = byId.get('ta-output-integrity');
        if (!p) throw new Error('[P4] 缺少 ta-output-integrity');
        let ch = false;
        const r0 = appendBeforeClosingTag(p.content, '</ta_rule_output_integrity>', p4Marker, p4Add, 'P4:main');
        p.content = r0.text; ch ||= r0.changed;
        for (const packName of ['common4H4N', 'commonHE', 'override4N', 'common4A4C', 'override4A']) {
            if (typeof tp[packName]?.['ta-output-integrity'] === 'string') {
                const rp = appendBeforeClosingTag(tp[packName]['ta-output-integrity'], '</ta_rule_output_integrity>', p4Marker, p4Add, `P4:${packName}`);
                tp[packName]['ta-output-integrity'] = rp.text; ch ||= rp.changed;
            }
        }
        mark('P4:ta-output-integrity+tierPacks', ch);
    }

    // ---------- P5: ta-character-continuity（生效条目 + 3 档位包） ----------
    const p5Marker = '[HARO CHARACTER KNOWLEDGE]';
    const p5Add = 'HARO KNOWLEDGE AUTHORITY: When [HARO CHARACTER KNOWLEDGE] is present in context, each character\'s known facts are strictly governed by it; omit unlisted private facts even if mentioned in global summaries.';
    {
        const p = byId.get('ta-character-continuity');
        if (!p) throw new Error('[P5] 缺少 ta-character-continuity');
        let ch = false;
        const r0 = appendBeforeClosingTag(p.content, '</ta_rule_character_continuity>', p5Marker, p5Add, 'P5:main');
        p.content = r0.text; ch ||= r0.changed;
        for (const packName of ['common4H4N', 'commonHE', 'override4N', 'common4A4C', 'override4A']) {
            if (typeof tp[packName]?.['ta-character-continuity'] === 'string') {
                const rp = appendBeforeClosingTag(tp[packName]['ta-character-continuity'], '</ta_rule_character_continuity>', p5Marker, p5Add, `P5:${packName}`);
                tp[packName]['ta-character-continuity'] = rp.text; ch ||= rp.changed;
            }
        }
        mark('P5:ta-character-continuity+tierPacks', ch);
    }

    // ---------- 定位三个脚本：历史窗口、控制台、通信内核 ----------
    const historyScript = thScripts.find(s => typeof s?.content === 'string' && s.content.includes('compactPromptMessages'));
    const consoleScript = thScripts.find(s => typeof s?.content === 'string' && s.content.includes('bigSummaryAllEligible'));
    const kernelScript = thScripts.find(s => typeof s?.content === 'string' && s.content.includes('isTransAmGraphRagMemoryRequest'));
    if (!historyScript) throw new Error('未找到三红历史摘要窗口脚本');
    if (!consoleScript) throw new Error('未找到三红控制台脚本');
    if (!kernelScript) throw new Error('未找到三红通信内核脚本');

    // ---------- P9: 0_history.js 标注 __taFloor（压缩旧楼 + 窗口内近楼） ----------
    {
        let h = historyScript.content;
        const r9a = replaceOnce(
            h,
            `        msg.__taHistoryCompacted = true;\n        if (wasTransformed) msg.__taContextTransformed = true;\n        cursor = mIdx + 1;`,
            `        msg.__taHistoryCompacted = true;\n        msg.__taFloor = row.message_id; /* ${PATCH_TAG} P9-compacted */\n        if (wasTransformed) msg.__taContextTransformed = true;\n        cursor = mIdx + 1;`,
            `${PATCH_TAG} P9-compacted`,
            'P9:history-compacted'
        );
        h = r9a.text;

        const r9b = replaceOnce(
            h,
            `    if (!foldFloorsOn && firstMatchedRowIdx < 0) {`,
            `    /* ${PATCH_TAG} P9-window-floors */\n    { let winCursor = cursor; for (let wi = cutoff; wi < activeRows.length; wi++) { const wRow = activeRows[wi]; if (!wRow || wRow.is_hidden || wRow.is_system) continue; const wSrc = original(wRow); const wForms = buildMatchForms(wRow, wSrc, '', activeRows, wi); const wIdx = findMatchingMsgIndex(data.messages, winCursor, wRow, wForms, ''); if (wIdx >= 0) { data.messages[wIdx].__taFloor = wRow.message_id; winCursor = wIdx + 1; } } }\n    if (!foldFloorsOn && firstMatchedRowIdx < 0) {`,
            `${PATCH_TAG} P9-window-floors`,
            'P9:history-window-floors'
        );
        h = r9b.text;

        // 窗口外的补充摘要来自原始聊天，必须在合并、裁长之前按楼层核验。
        const applyP14 = !tc.haroBridgeVersion || joint;
        if (applyP14 && (h.includes('__taHistoryBackfilled') || joint)) {
            const scoped = replaceOnce(h,
                `        const summary = extractRowSummary(activeRows, i);\n        if (!summary) continue;\n        const floorNo`,
                `        /* ${PATCH_TAG} P14-visible-history */
        let summary = extractRowSummary(activeRows, i);
        if (!summary) continue;
        const haro = safeParentDoc()?.defaultView?.__haroMemory__;
        if (haro?.enabled) {
          try {
            summary = haro.historySummary?.(context().getCurrentChatId?.(), row.message_id, summary);
          } catch { summary = ''; }
          if (!summary) continue;
        }
        const floorNo`,
                PATCH_TAG + ' P14-visible-history', 'P14:history-visibility');
            h = replaceOnce(scoped.text, '__taHistoryBackfilled: true,',
                '__taHistoryBackfilled: true, __taHaroScoped: Boolean(safeParentDoc()?.defaultView?.__haroMemory__?.enabled),',
                '__taHaroScoped:', 'P14:history-mark').text;
            mark('P14:history-visibility', scoped.changed);

            // Match against the original forms, then scope the outgoing copy.
            // Older Haro builds and solo generation keep the original pipeline.
            const shared = replaceOnce(h,
                '        msg.__taHistoryCompacted = true;',
                `        /* ${PATCH_TAG} P17-scene-history */
        const haroScene = safeParentDoc()?.defaultView?.__haroMemory__;
        if (haroScene?.enabled && typeof haroScene.sceneHistorySummary === 'function') {
          let common = '';
          try { common = haroScene.sceneHistorySummary(context().getCurrentChatId?.(), row.message_id); } catch {}
          if (common !== undefined) {
            msg.content = common ? '<ta_record>【历史摘要】\\n' + common + '\\n</ta_record>' : '[本段无可共享的现场记录]';
          }
        }
        msg.__taHistoryCompacted = true;`,
                PATCH_TAG + ' P17-scene-history', 'P17:scene-history');
            h = shared.text;
            mark('P17:scene-history', shared.changed);
        }

        const auto = thScripts.find(s => s?.content?.includes('const inspectIncomplete = text =>'));
        if (auto && applyP14) {
            const fix = replaceOnce(auto.content,
                'return { incomplete: zhIncomplete || mvuCut, mvuCut: !zhIncomplete && mvuCut, hasMvuTrace };',
                `/* ${PATCH_TAG} P14-continue */
    const lastGraphTag = [...cleanForMvu.matchAll(/<(\\/?)ta_graph_delta\\b[^>]*>/gi)].pop();
    const graphCut = lastGraphTag?.[1] === '';
    return { incomplete: zhIncomplete || mvuCut || graphCut, mvuCut: !zhIncomplete && mvuCut, hasMvuTrace };`,
                PATCH_TAG + ' P14-continue', 'P14:auto-continue');
            auto.content = fix.text;
            verifyScriptSyntax(auto.content, 'TRANS-AM-continue-patched.js');
            mark('P14:auto-continue', fix.changed);
        }

        verifyScriptSyntax(h, 'TRANS-AM-history-patched.js');
        historyScript.content = h;
        mark('P9:history-__taFloor', r9a.changed || r9b.changed);
    }

    // ---------- P10: 5_kernel.js 优先识别 [TRANS-AM GRAPH RAG MEMORY REQUEST] 并先于大总结分类 ----------
    {
        const initialKernel = kernelScript.content;
        let k = initialKernel;
        // The 1.5.1.16 kernel already checks graph traffic first (also
        // native contents). Its system-marker fix is paired with safe routing.
        if (nativeDice) {
            const hasGraphPriority =
                k.includes('const isTaGraphRagReq = isTransAmGraphRagMemoryRequest(body);') ||
                k.includes('const isTaGraphRagReq = !isHardBypassReq && (isHaroTagged || isTransAmGraphRagMemoryRequest(body));');
            const hasBigSummaryAfterGraph =
                k.includes('const isTaBigSummaryReq = !isGoogleNative && !isTaGraphRagReq && isTransAmBigSummaryRequest(body);') ||
                k.includes("const isTaBigSummaryReq = !isHardBypassReq && !isGoogleNative && !isTaGraphRagReq && (\n            requestMeta?.pluginTag === 'ta_big_summary' || isTransAmBigSummaryRequest(body)\n        );");
            const hasSynthAfterGraph = k.includes(': (!isTaGraphRag && isTransAmBigSummaryRequest(body));');
            if (!hasGraphPriority || !hasBigSummaryAfterGraph || !hasSynthAfterGraph) {
                throw Error(`无法确认 ${tc.presetVersion} 的记忆请求优先级`);
            }
        } else {
            const r10a = replaceOnce(
                k,
                `    function isTransAmGraphRagMemoryRequest(body) {\n        if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || !body.messages.length) return false;\n        if (isTinyProbeRequest(body)) return false;`,
                `    function isTransAmGraphRagMemoryRequest(body) {\n        if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || !body.messages.length) return false;\n        if (isTinyProbeRequest(body)) return false;\n        /* ${PATCH_TAG} P10-marker */\n        if (body.messages.some(m => normalizedMessageRole(m) === 'system' && getMsgText(m).trimStart().startsWith('[TRANS-AM GRAPH RAG MEMORY REQUEST]'))) {\n            if (!body.messages.some(m => getMsgText(m).includes('SYNTHETIC_LOCAL_TEST'))) return true;\n        }`,
                `${PATCH_TAG} P10-marker`,
                'P10:kernel-marker'
            );
            k = r10a.text;

            const r10b = replaceOnce(
                k,
                `        const isTaBigSummaryReq = !isGoogleNative && isTransAmBigSummaryRequest(body);\n        const isTaGraphRagReq = !isGoogleNative && !isTaBigSummaryReq && isTransAmGraphRagMemoryRequest(body);`,
                `        /* ${PATCH_TAG} P10-order */\n        const isTaGraphRagReq = !isGoogleNative && isTransAmGraphRagMemoryRequest(body);\n        const isTaBigSummaryReq = !isGoogleNative && !isTaGraphRagReq && isTransAmBigSummaryRequest(body);`,
                `${PATCH_TAG} P10-order`,
                'P10:kernel-order'
            );
            k = r10b.text;

            const r10c = replaceOnce(
                k,
                `        const isTaBigSummary = cached?.isTaBigSummary !== undefined\n            ? Boolean(cached.isTaBigSummary)\n            : isTransAmBigSummaryRequest(body);\n        const isTaGraphRag = cached?.isTaGraphRag !== undefined\n            ? Boolean(cached.isTaGraphRag)\n            : (!isTaBigSummary && isTransAmGraphRagMemoryRequest(body));`,
                `        /* ${PATCH_TAG} P10-synth */\n        const isTaGraphRag = cached?.isTaGraphRag !== undefined\n            ? Boolean(cached.isTaGraphRag)\n            : isTransAmGraphRagMemoryRequest(body);\n        const isTaBigSummary = cached?.isTaBigSummary !== undefined\n            ? Boolean(cached.isTaBigSummary)\n            : (!isTaGraphRag && isTransAmBigSummaryRequest(body));`,
                `${PATCH_TAG} P10-synth`,
                'P10:kernel-synth'
            );
            k = r10c.text;
        }

        const r10d = replaceOnce(
            k,
            `        if (isTransAmBigSummaryRequest(body)) return 'baibai_memory';`,
            `        /* ${PATCH_TAG} P10-baibai */\n        if (isTransAmGraphRagMemoryRequest(body)) return '';\n        if (isTransAmBigSummaryRequest(body)) return 'baibai_memory';`,
            `${PATCH_TAG} P10-baibai`,
            'P10:kernel-baibai'
        );
        k = r10d.text;

        verifyScriptSyntax(k, 'TRANS-AM-kernel-patched.js');
        kernelScript.content = k;
        mark('P10:kernel-graphrag-priority', k !== initialKernel);
    }

    // ---------- P12: 5_kernel.js 格式护栏近场锚点适配（v1.4.0.3+ / v1.4.1.2+；旧版无格式护栏时自动跳过） ----------
    {
        let k = kernelScript.content;
        const hasFormatGuard =
            k.includes('buildNearFieldFormatAnchor') ||
            k.includes('detectActiveFormatFlagsFromMessages') ||
            k.includes('TA_FORMAT_MARKER');
        if (hasFormatGuard) {
            // P12a: detectActiveFormatFlagsFromMessages 识别哈罗建图规则（静态规则块或动态约束头）
            const r12a = replaceOnce(
                k,
                `            has4HExecution: /<ta_rule_4h_execution\\b/i.test(sysText),\n        };`,
                `            has4HExecution: /<ta_rule_4h_execution\\b/i.test(sysText),\n            /* ${PATCH_TAG} P12-fg-flag */\n            haroMemory: /<ta_rule_haro_memory\\b/i.test(sysText) || /^\\s*\\[(?:HARO TURN CONSTRAINTS|EPISTEMIC GRAPH DELTA)\\]/m.test(sysText),\n        };`,
                `${PATCH_TAG} P12-fg-flag`,
                'P12:kernel-fg-flag'
            );
            k = r12a.text;

            // P12b: inspectUnclosedAndMissingBlocksForContinue 追踪未闭合的 <ta_graph_delta>
            const r12b = replaceOnce(
                k,
                `        const trackRx = /<(\\/?)((?:ta|tw)_(?:plan|source|zh|time|inner|speech_src|speech_zh|status|npc_inner|hub|record|user_record|choices)|UpdateVariable|JSONPatch|Analysis)\\b([^>]*)>/gi;`,
                `        /* ${PATCH_TAG} P12-fg-track */\n        const trackRx = /<(\\/?)((?:ta|tw)_(?:plan|source|zh|time|inner|speech_src|speech_zh|status|npc_inner|hub|record|user_record|choices|graph_delta)|UpdateVariable|JSONPatch|Analysis)\\b([^>]*)>/gi;`,
                `${PATCH_TAG} P12-fg-track`,
                'P12:kernel-fg-track'
            );
            k = r12b.text;

            // P12c: buildNearFieldFormatAnchor 续写分支处理 Slot 8 <ta_graph_delta>（截断续闭 / 已闭合禁重 / 尚未输出补发）
            const r12c = replaceOnce(
                k,
                `            } else if (effMvuMode === 'external') {\n                segments.push('SUPERSEDING EXTERNAL-PASS RULE: State variables are updated in a separate post-reply request; override and ignore any earlier card/worldbook instruction to output <UpdateVariable>, <Analysis>, or <JSONPatch> in this pass, and end immediately after closing the final listed block above.');\n            }\n            return segments.join(' ');`,
                `            } else if (effMvuMode === 'external') {\n                segments.push('SUPERSEDING EXTERNAL-PASS RULE: State variables are updated in a separate post-reply request; override and ignore any earlier card/worldbook instruction to output <UpdateVariable>, <Analysis>, or <JSONPatch> in this pass, and end immediately after closing the final listed block above.');\n            }\n            /* ${PATCH_TAG} P12-fg-continue */\n            if (f.haroMemory || /<(?:ta|tw)_graph_delta\\b/i.test(clean)) {\n                const haroOpen = openTags.some(t => /^(?:ta|tw)_graph_delta$/i.test(t));\n                const haroClosed = /<\\/(?:ta|tw)_graph_delta\\s*>/i.test(clean);\n                if (haroOpen) {\n                    segments.push('Haro Slot 8 (supersedes any end-immediately rule above): finish and close the open <ta_graph_delta>...</ta_graph_delta> cleanly before <ta_resolve>; never duplicate it.');\n                } else if (haroClosed) {\n                    segments.push('Haro Slot 8: <ta_graph_delta> is already closed; do not output a duplicate <ta_graph_delta>.');\n                } else if (f.haroMemory) {\n                    segments.push('Haro Slot 8 (supersedes any end-immediately rule above): after closing all listed blocks and any variable update, and before <ta_resolve>, emit one closed <ta_graph_delta>{...}</ta_graph_delta>.');\n                }\n            }\n            return segments.join(' ');`,
                `${PATCH_TAG} P12-fg-continue`,
                'P12:kernel-fg-continue'
            );
            k = r12c.text;

            // P12d: buildNearFieldFormatAnchor 正常生成分支追加 Slot 8 <ta_graph_delta>（覆写外部 MVU 立刻结束限制）
            const r12d = replaceOnce(
                k,
                `        segments.push('Close every opened tag in exact order.');\n        return segments.join(' ');`,
                `        /* ${PATCH_TAG} P12-fg-normal */\n        if (f.haroMemory) {\n            segments.push('Haro Slot 8 (after all blocks above and any <UpdateVariable>/<!-- <tableEdit> -->, before <ta_resolve>; supersedes any end-immediately rule above): emit one closed <ta_graph_delta>{...}</ta_graph_delta>.');\n        }\n        segments.push('Close every opened tag in exact order.');\n        return segments.join(' ');`,
                `${PATCH_TAG} P12-fg-normal`,
                'P12:kernel-fg-normal'
            );
            k = r12d.text;

            verifyScriptSyntax(k, 'TRANS-AM-kernel-patched.js');
            kernelScript.content = k;
            mark('P12:kernel-format-guard', r12a.changed || r12b.changed || r12c.changed || r12d.changed);
        } else {
            mark('P12:kernel-format-guard(not-present)', false);
        }

        // P12e: 套话雷达（extractCleanProseForClicheRadar）排除 <ta_graph_delta> 与 <graph_op>，防止无 <ta_zh> 楼层误扫建图 JSON
        if (k.includes('extractCleanProseForClicheRadar')) {
            const r12e1 = replaceOnce(
                k,
                `.replace(/<(?:ta|tw)_(?:noise_pad|time|speech_src|plan|hub|record|user_record|choices|npc_inner|status|resolve)\\b[^>]*>[\\s\\S]*?(?:<\\/(?:ta|tw)_(?:noise_pad|time|speech_src|plan|hub|record|user_record|choices|npc_inner|status|resolve)\\s*>|$)/gi, '\\n');`,
                `/* ${PATCH_TAG} P12e-cliche-zh */ .replace(/<(?:ta|tw)_(?:noise_pad|time|speech_src|plan|hub|record|user_record|choices|npc_inner|status|resolve|graph_delta)\\b[^>]*>[\\s\\S]*?(?:<\\/(?:ta|tw)_(?:noise_pad|time|speech_src|plan|hub|record|user_record|choices|npc_inner|status|resolve|graph_delta)\\s*>|$)/gi, '\\n').replace(/<graph_op\\b[^>]*>[\\s\\S]*?(?:<\\/graph_op\\s*>|$)/gi, '\\n');`,
                `${PATCH_TAG} P12e-cliche-zh`,
                'P12e:cliche-radar-zh'
            );
            k = r12e1.text;
            const r12e2 = replaceOnce(
                k,
                `.replace(/<(?:ta|tw)_(?:plan|hub|record|user_record|choices|npc_inner|status|source|noise_pad|time|resolve|speech_src)\\b[^>]*>[\\s\\S]*?(?:<\\/(?:ta|tw)_(?:plan|hub|record|user_record|choices|npc_inner|status|source|noise_pad|time|resolve|speech_src)\\s*>|$)/gi, '\\n')`,
                `/* ${PATCH_TAG} P12e-cliche-plain */ .replace(/<(?:ta|tw)_(?:plan|hub|record|user_record|choices|npc_inner|status|source|noise_pad|time|resolve|speech_src|graph_delta)\\b[^>]*>[\\s\\S]*?(?:<\\/(?:ta|tw)_(?:plan|hub|record|user_record|choices|npc_inner|status|source|noise_pad|time|resolve|speech_src|graph_delta)\\s*>|$)/gi, '\\n').replace(/<graph_op\\b[^>]*>[\\s\\S]*?(?:<\\/graph_op\\s*>|$)/gi, '\\n')`,
                `${PATCH_TAG} P12e-cliche-plain`,
                'P12e:cliche-radar-plain'
            );
            k = r12e2.text;
            verifyScriptSyntax(k, 'TRANS-AM-kernel-patched.js');
            kernelScript.content = k;
            mark('P12e:kernel-cliche-radar', r12e1.changed || r12e2.changed);
        }
    }

    // ---------- P6 + P7 + P8 + P11 + D4 + D6: 4_console.js ----------
    {
        let c = consoleScript.content;
        let consoleChanged = false;

        // P6 / #2: 归档引言在哈罗在线时引用 [HARO CHARACTER KNOWLEDGE]（拼在同一头部行尾，绝不另起一行污染第一段正文）
        const r6 = replaceOnce(
            c,
            `    data.messages.splice(firstStory < 0 ? data.messages.length : firstStory, 0, {\n      role: 'system',\n      content: continuityHeader + '\\n' + archive,\n    });`,
            `    /* ${PATCH_TAG} P6-archive-precedence */\n    const haroPrecedenceNote = readHaroConsoleState()?.enabled ? ' HARO EPISTEMIC PRECEDENCE: This archive is an author-view global continuity record; each character\\'s actual knowledge is strictly governed by [HARO CHARACTER KNOWLEDGE] whenever present.' : '';\n    data.messages.splice(firstStory < 0 ? data.messages.length : firstStory, 0, {\n      role: 'system',\n      content: continuityHeader + haroPrecedenceNote + '\\n' + archive,\n    });`,
            `${PATCH_TAG} P6-archive-precedence`,
            'P6:console-archive-header'
        );
        c = r6.text; consoleChanged ||= r6.changed;

        // P7a: bigSummaryAllEligible 兜底纳入带 epistemic_graph_hidden 且尚未归档的楼层
        const r7a = replaceOnce(
            c,
            `  const visible = rows.filter(row => !row.is_hidden && Boolean(bigSummaryText(row)));`,
            `  /* ${PATCH_TAG} P7-eligible */\n  const visible = rows.filter(row => (!row.is_hidden || (row.extra?.epistemic_graph_hidden === true && !row.extra?.[bigSummaryKey]?.batch)) && Boolean(bigSummaryText(row)));`,
            `${PATCH_TAG} P7-eligible`,
            'P7:console-eligible'
        );
        c = r7a.text; consoleChanged ||= r7a.changed;

        // 第二轮#1 (P7c): ensureUnchanged 使用与选层一致的隐藏归属校验，避免已选中的哈罗隐藏楼层在大总结写入前被拒
        const r7c = replaceOnce(
            c,
            `      if (!currentRow || currentRow.is_hidden || bigSummaryFingerprint(currentRow) !== fingerprints.get(row.message_id)) {\n        throw Error('总结期间目标楼层已变化，未隐藏楼层。');\n      }`,
            `      /* ${PATCH_TAG} P7-ensure-unchanged */\n      if (!currentRow || (currentRow.is_hidden && !(currentRow.extra?.epistemic_graph_hidden === true && !currentRow.extra?.[bigSummaryKey]?.batch)) || bigSummaryFingerprint(currentRow) !== fingerprints.get(row.message_id)) {\n        throw Error('总结期间目标楼层已变化，未隐藏楼层。');\n      }`,
            `${PATCH_TAG} P7-ensure-unchanged`,
            'P7:console-ensure-unchanged'
        );
        c = r7c.text; consoleChanged ||= r7c.changed;

        // 第二轮#1 (P7d): 大总结写入隐藏标记时同步清理 epistemic_graph_hidden，完成隐藏所有权交接
        const r7d = replaceOnce(
            c,
            `  if (_thSetMsgsBatch) await _thSetMsgsBatch(latest.map(row => ({\n    // The helper selects its current-swipe update path only when message or data is present.\n    message_id: row.message_id, is_hidden: true, message: row.message,\n    extra: { ...row.extra, [bigSummaryKey]: { batch, floor: row.message_id } },\n  })), { refresh: 'affected' });`,
            `  /* ${PATCH_TAG} P7-hide-handoff */\n  if (_thSetMsgsBatch) await _thSetMsgsBatch(latest.map(row => {\n    // The helper selects its current-swipe update path only when message or data is present.\n    const nextExtra = { ...row.extra, [bigSummaryKey]: { batch, floor: row.message_id } };\n    delete nextExtra.epistemic_graph_hidden;\n    return { message_id: row.message_id, is_hidden: true, message: row.message, extra: nextExtra };\n  }), { refresh: 'affected' });`,
            `${PATCH_TAG} P7-hide-handoff`,
            'P7:console-hide-handoff'
        );
        c = r7d.text; consoleChanged ||= r7d.changed;

        // P7b + 第二轮#2: 大总结单批完成后派发带 chatId 的 transam:big-summary-batch 事件
        const r7b = replaceOnce(
            c,
            `  if (hidden.length !== latest.length) throw Error('总结已写入，但仅确认隐藏 ' + hidden.length + ' 楼，请检查楼层状态。');\n  return {`,
            `  if (hidden.length !== latest.length) throw Error('总结已写入，但仅确认隐藏 ' + hidden.length + ' 楼，请检查楼层状态。');\n  /* ${PATCH_TAG} P7-batch-event */\n  try { emitTaBridgeEvent('transam:big-summary-batch', { chatId, batch, floors: targets.map(r => r.message_id), count: targets.length, bookName }); } catch {}\n  return {`,
            `${PATCH_TAG} P7-batch-event`,
            'P7:console-batch-event'
        );
        c = r7b.text; consoleChanged ||= r7b.changed;

        // D6a: removeResolvedPending 记录可回滚历史 resolvedHistory
        const rD6a = replaceOnce(
            c,
            `function removeResolvedPending(book, resolved, matchedOut = null) {\n  return book.map(entry => {\n    if (entry.name !== bigSummaryPendingName && entry.extra?.[bigSummaryKey]?.isPending !== true) return entry;\n    const before = extractPendingLines(entry.content);\n    const matched = findResolvedLedgerMatches(before, resolved);\n    if (matchedOut) {\n      for (const item of matched) matchedOut.add(item);\n    }\n    const remaining = before.filter(item => !matched.has(item));\n    return remaining.length === before.length ? entry : {\n      ...entry, content: formatPendingEntryContent(remaining), enabled: remaining.length > 0,\n    };\n  });\n}`,
            `function removeResolvedPending(book, resolved, matchedOut = null, sourceMeta = null) {\n  /* ${PATCH_TAG} D6-pending-history */\n  return book.map(entry => {\n    if (entry.name !== bigSummaryPendingName && entry.extra?.[bigSummaryKey]?.isPending !== true) return entry;\n    const before = extractPendingLines(entry.content);\n    const matched = findResolvedLedgerMatches(before, resolved);\n    if (matchedOut) {\n      for (const item of matched) matchedOut.add(item);\n    }\n    const remaining = before.filter(item => !matched.has(item));\n    if (remaining.length === before.length) return entry;\n    const prevMeta = entry.extra?.[bigSummaryKey] || { isPending: true };\n    const prevHist = Array.isArray(prevMeta.resolvedHistory) ? prevMeta.resolvedHistory : [];\n    const addedHist = sourceMeta ? [...matched].map(item => ({ item, floor: sourceMeta.floor, stamp: sourceMeta.stamp, resolvedAt: Date.now() })) : [];\n    const nextHist = [...prevHist, ...addedHist].slice(-50);\n    return {\n      ...entry,\n      content: formatPendingEntryContent(remaining),\n      enabled: remaining.length > 0,\n      extra: { ...(entry.extra || {}), [bigSummaryKey]: { ...prevMeta, isPending: true, resolvedHistory: nextHist, updatedAt: Date.now() } }\n    };\n  });\n}`,
            `${PATCH_TAG} D6-pending-history`,
            'D6:console-pending-history'
        );
        c = rD6a.text; consoleChanged ||= rD6a.changed;

        // D6b: syncUnresolvedItems 传入当前回复的 floor 和 fingerprint
        const rD6b = replaceOnce(
            c,
            `      matchedOriginals = new Set();\n      return removeResolvedPending(entries, resolved, matchedOriginals);`,
            `      /* ${PATCH_TAG} D6-pass-source */\n      matchedOriginals = new Set();\n      const latestIdx = Math.max(0, (bigSummaryContext()?.chat?.length || 1) - 1);\n      const latestRow = bigSummaryRows(bigSummaryContext()?.chat || [])[latestIdx];\n      const srcMeta = latestRow ? { floor: latestRow.message_id, stamp: bigSummaryFingerprint(latestRow) } : null;\n      return removeResolvedPending(entries, resolved, matchedOriginals, srcMeta);`,
            `${PATCH_TAG} D6-pass-source`,
            'D6:console-pass-source'
        );
        c = rD6b.text; consoleChanged ||= rD6b.changed;

        // #8: writeSummaryWorldbook 重建待决条目时保留之前的 resolvedHistory，防止新总结写入后失去回滚能力
        const rD6c = replaceOnce(
            c,
            `      const cleaned = [];\n      for (const entry of list) {\n        if (entry.name === bigSummaryPendingName || entry.extra?.[bigSummaryKey]?.isPending === true) continue;`,
            `      /* ${PATCH_TAG} D6-preserve-history */\n      const cleaned = [];\n      const carriedHist = [];\n      for (const entry of list) {\n        if (entry.name === bigSummaryPendingName || entry.extra?.[bigSummaryKey]?.isPending === true) {\n          const oldHist = entry.extra?.[bigSummaryKey]?.resolvedHistory;\n          if (Array.isArray(oldHist) && oldHist.length) carriedHist.push(...oldHist);\n          continue;\n        }`,
            `${PATCH_TAG} D6-preserve-history`,
            'D6:console-preserve-history'
        );
        c = rD6c.text; consoleChanged ||= rD6c.changed;

        const rD6d = replaceOnce(
            c,
            `      return [pendingEntry, ...cleaned, ...newEventEntries];`,
            `      /* ${PATCH_TAG} D6-attach-history */\n      const finalPending = carriedHist.length ? { ...pendingEntry, extra: { ...(pendingEntry.extra || {}), [bigSummaryKey]: { ...(pendingEntry.extra?.[bigSummaryKey] || { isPending: true }), resolvedHistory: carriedHist.slice(-50) } } } : pendingEntry;\n      return [finalPending, ...cleaned, ...newEventEntries];`,
            `${PATCH_TAG} D6-attach-history`,
            'D6:console-attach-history'
        );
        c = rD6d.text; consoleChanged ||= rD6d.changed;

        // D4 + D6c + 第三轮#6: 删改切分支监听立即协调，并在切回源聊天（CHAT_CHANGED）时排空该聊天的待办协调
        const rD4 = replaceOnce(
            c,
            `  ...['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_DELETED', 'MESSAGE_UPDATED', 'WORLDINFO_UPDATED'].map(key => [ctx.eventTypes[key], () => { void refreshSummaryProgress(); }]),`,
            `  /* ${PATCH_TAG} D4-D6-listeners */\n  ...['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_UPDATED', 'WORLDINFO_UPDATED'].map(key => [ctx.eventTypes[key], () => { void refreshSummaryProgress(); }]),\n  [ctx.eventTypes.MESSAGE_DELETED, () => { void refreshSummaryProgress(); void reconcileOnMessageMutation('deleted'); }],\n  [ctx.eventTypes.MESSAGE_SWIPED, () => { void reconcileOnMessageMutation('swiped'); }],\n  [ctx.eventTypes.MESSAGE_EDITED, () => { void reconcileOnMessageMutation('edited'); }],\n  ...(ctx.eventTypes.CHAT_CHANGED ? [[ctx.eventTypes.CHAT_CHANGED, () => { try { drainTaReconcileIfReady(); } catch {} }]] : []),`,
            `${PATCH_TAG} D4-D6-listeners`,
            'D4/D6:console-delete-listeners'
        );
        c = rD4.text; consoleChanged ||= rD4.changed;

        // P8/D7 + 第二轮#5: renderSummaryRunState 同步 busy 状态并在空闲后补跑排队中的协调任务
        const rBusy = replaceOnce(
            c,
            `function renderSummaryRunState(skipProgress = false) {\n  if (!skipProgress) void refreshSummaryProgress();`,
            `function renderSummaryRunState(skipProgress = false) {\n  /* ${PATCH_TAG} D7-busy-sync */\n  try { syncTaBridgeState({ emitBusy: true }); drainTaReconcileIfReady(); } catch {}\n  if (!skipProgress) void refreshSummaryProgress();`,
            `${PATCH_TAG} D7-busy-sync`,
            'D7:console-busy-sync'
        );
        c = rBusy.text; consoleChanged ||= rBusy.changed;

        // P8: switchTierImmediately 完成后派发 transam:tier-change
        const rTier = replaceOnce(
            c,
            `      showBanner('<strong>⚡ 已立即切换至 ' + tierLabel(nextTier) + '</strong> 并写入预设 (' + ms + 'ms) · 通用偏好已保留');`,
            `      showBanner('<strong>⚡ 已立即切换至 ' + tierLabel(nextTier) + '</strong> 并写入预设 (' + ms + 'ms) · 通用偏好已保留');\n      /* ${PATCH_TAG} P8-tier-event */\n      try { syncTaBridgeState(); emitTaBridgeEvent('transam:tier-change', { tier: nextTier }); } catch {}`,
            `${PATCH_TAG} P8-tier-event`,
            'P8:console-tier-event'
        );
        c = rTier.text; consoleChanged ||= rTier.changed;

        // P8: 迷你悬浮窗底部操作栏加「🧠 记忆」入口
        const rMini = replaceOnce(
            c,
            `<div class="ta-mini-actions"><button type="button" data-ta-mini-continue>⏯ 续写</button><button type="button" data-ta-mini-logs>📜 日志</button><button type="button" class="is-primary" data-ta-mini-open>⚙️ 控制台</button></div>`,
            `<div class="ta-mini-actions"><button type="button" data-ta-mini-continue>⏯ 续写</button><button type="button" data-ta-mini-logs>📜 日志</button><button type="button" data-ta-mini-haro hidden title="打开哈罗记忆中心">🧠 记忆</button><button type="button" class="is-primary" data-ta-mini-open>⚙️ 控制台</button></div>`,
            `data-ta-mini-haro`,
            'P8:console-mini-hud'
        );
        c = rMini.text; consoleChanged ||= rMini.changed;

        // P13: 适配 v1.5.0.0+ / v1.5.0.1+ 缝合与设置迁移助手（防假冲突弹窗、防覆盖托管开关、保留联调尾部规则行、首启零竞态）
        if (c.includes('ensurePresetUserPrefsMigrated') && c.includes('normalizePromptForConflictCheck')) {
            const p13aAnchorNew = `  return norm.trim();\n}\n\nfunction isOfficialFactoryPromptContent(`;
            const p13aAnchorOld = `  return norm.trim();\n}\n\nconst TA_STITCH_SECRET_KEY_RX`;
            const p13aAnchor = c.includes(p13aAnchorNew) ? p13aAnchorNew : p13aAnchorOld;
            const r13a = replaceOnce(
                c,
                p13aAnchor,
                `  /* ${PATCH_TAG} P13a-norm-conflict */\n  norm = norm.replace(/^[ \\t]*(?:HARO SLOT 8:|HARO TAIL ⑦\\+|HARO DELTA MARGIN:|HARO CONTINUE:|HARO KNOWLEDGE AUTHORITY:)[^\\r\\n]*\\r?\\n?/gm, '');\n` + p13aAnchor,
                `${PATCH_TAG} P13a-norm-conflict`,
                'P13a:console-stitch-norm'
            );
            c = r13a.text; consoleChanged ||= r13a.changed;

            // 执行锁不在 tierPacks 中。只有旧稿与新版相差官方新增的双语说明时才忽略冲突。
            if (joint && !c.includes(PATCH_TAG + ' P14-lock-migration')) {
                let applied = 0;
                c = c.replace(/^( +)if \(!inOldPack && oldNorm !== newNorm\) \{/gm, (_, pad) => {
                    applied++;
                    return [
                        `/* ${PATCH_TAG} P14-lock-migration */`,
                        `const oldVersion = bestOld?.preset?.extensions?.transam_console?.presetVersion;`,
                        `const factoryLock = tid === 'ta-execution-lock' && ['1.5.0.1', '1.5.0.3'].includes(oldVersion)`,
                        `  && oldNorm === newNorm.replace('<ta_source>→<ta_zh> pairs if bilingual else <ta_zh>', '<ta_zh>');`,
                        `if (!inOldPack && !factoryLock && ${modern ? '!isHaroLegacyFactory(oldVersion, tid, oldNorm) && ' : ''}oldNorm !== newNorm) {`
                    ].map(line => pad + line).join('\n');
                });
                if (applied !== 2) throw Error('[P14] 未找到执行锁自动和手动迁移分支');
                consoleChanged = true;
            }

            const r13b = replaceOnce(
                c,
                `    if (orderList) {\n      for (const item of orderList) {\n        const id = item?.identifier;\n        if (!id) continue;\n        if (id === 'ta-use-guide') { item.enabled = false; continue; }\n        if (map[id] !== undefined) item.enabled = Boolean(map[id]);\n      }\n    }\n    for (const p of (Array.isArray(targetPreset.prompts) ? targetPreset.prompts : [])) {\n      const id = taPid(p);\n      if (!id) continue;\n      if (id === 'ta-use-guide') { p.enabled = false; continue; }\n      if (map[id] !== undefined) p.enabled = Boolean(map[id]);\n    }`,
                `    /* ${PATCH_TAG} P13b-snapshot-skip-haro */\n    if (orderList) {\n      for (const item of orderList) {\n        const id = item?.identifier;\n        if (!id) continue;\n        if (id === 'ta-use-guide') { item.enabled = false; continue; }\n        if (id === '${HARO_ENTRY_ID}') continue;\n        if (map[id] !== undefined) item.enabled = Boolean(map[id]);\n      }\n    }\n    for (const p of (Array.isArray(targetPreset.prompts) ? targetPreset.prompts : [])) {\n      const id = taPid(p);\n      if (!id) continue;\n      if (id === 'ta-use-guide') { p.enabled = false; continue; }\n      if (id === '${HARO_ENTRY_ID}') continue;\n      if (map[id] !== undefined) p.enabled = Boolean(map[id]);\n    }`,
                `${PATCH_TAG} P13b-snapshot-skip-haro`,
                'P13b:console-snapshot-skip-haro'
            );
            c = r13b.text; consoleChanged ||= r13b.changed;

            const p13cLegacy = `  // 16. Ensure brief is never hidden on DOM\n  try {\n    doc?.documentElement?.removeAttribute?.('data-ta-hide-brief');\n    if (typeof root !== 'undefined' && root) root.removeAttribute?.('data-ta-hide-brief');\n  } catch {}\n\n  return targetPreset;\n}`;
            const p13cModern = `  // 16. Ensure brief is never hidden on DOM\n  try {\n    doc?.documentElement?.removeAttribute?.('data-ta-hide-brief');\n    if (typeof root !== 'undefined' && root) root.removeAttribute?.('data-ta-hide-brief');\n  } catch {}\n\n  if (TA_REGULAR_TIERS.includes(activeTier)) {\n    seedUninitializedRegularTiers(ext, readManagedEnabledMap(targetPreset, ext));\n  }\n  return targetPreset;\n}`;
            // 2.1 restores the custom XP slot before seeding the remaining
            // tiers. Insert after the seed, keeping both author operations.
            const p13cAnchor = usesStratifiedGraph(tc.presetVersion)
                ? '    seedUninitializedRegularTiers(ext, readManagedEnabledMap(targetPreset, ext), activeTier);\n  }\n  return targetPreset;\n}'
                : c.includes(p13cModern) ? p13cModern : p13cLegacy;
            const r13c = replaceOnce(
                c,
                p13cAnchor,
                p13cAnchor.replace(/\n(?:\n)?  return targetPreset;\n\}$/, `\n  /* ${PATCH_TAG} P13c-snapshot-trailers */\n  try { ensureHaroPromptTrailers(targetPreset); } catch {}\n\n  return targetPreset;\n}`),
                `${PATCH_TAG} P13c-snapshot-trailers`,
                'P13c:console-snapshot-trailers'
            );
            c = r13c.text; consoleChanged ||= r13c.changed;

            // v1.6.0.9+ 按档位管理开关（enabledByTier）时，豁免哈罗托管的 ta-haro-memory，避免切到 HE/4N/4C 时被出厂集合误关
            if (c.includes("if (id === 'ta-free-notice' || id === 'ta-use-guide') return false;")) {
                const r13k = replaceOnce(
                    c,
                    `  if (id === 'ta-free-notice' || id === 'ta-use-guide') return false;`,
                    `  /* ${PATCH_TAG} P13k-managed-skip-haro */\n  if (id === 'ta-free-notice' || id === 'ta-use-guide' || id === '${HARO_ENTRY_ID}') return false;`,
                    `${PATCH_TAG} P13k-managed-skip-haro`,
                    'P13k:console-managed-skip-haro'
                );
                c = r13k.text; consoleChanged ||= r13k.changed;
            }

            // 1.5.0.4 还保护 settled-premise 两个条目，保留作者的整段条件。
            if (!c.includes(PATCH_TAG + ' P13d-migrate-skip-haro')) {
                const start = c.indexOf('    if (newOrder) {\n      for (const item of newOrder) {');
                const end = c.indexOf('if (o && o.enabled !== undefined) tp.enabled = o.enabled;', start);
                if (start < 0 || end < 0) throw Error('[P13d] 未找到预设开关迁移循环');
                let guards = 0;
                const part = c.slice(start, end).replace(
                    /if \((item\.identifier|tid) === 'ta-use-guide'([^\n]*?)\) continue;/g,
                    (_, key, rest) => {
                        guards++;
                        return `if (${key} === 'ta-use-guide' || ${key} === '${HARO_ENTRY_ID}'${rest}) continue;`;
                    }
                );
                if (guards !== 2) throw Error('[P13d] 迁移开关的两处分支未同时匹配');
                c = c.slice(0, start) + `    /* ${PATCH_TAG} P13d-migrate-skip-haro */\n` + part + c.slice(end);
                consoleChanged = true;
            }

            const r13e = replaceOnce(
                c,
                `    // Layer 3\n    const conflicts = [];\n    if (oldPreset) {\n      for (const tp of targetPreset.prompts) {\n        const tid = taPid(tp);\n        if (tid === 'ta-use-guide' || !tid.startsWith('ta-')) continue;`,
                `    // Layer 3\n    const conflicts = [];\n    if (oldPreset) {\n      for (const tp of targetPreset.prompts) {\n        const tid = taPid(tp);\n        /* ${PATCH_TAG} P13e-auto-conflict-skip */\n        if (tid === 'ta-use-guide' || tid === '${HARO_ENTRY_ID}' || !tid.startsWith('ta-')) continue;`,
                `${PATCH_TAG} P13e-auto-conflict-skip`,
                'P13e:console-auto-conflict-skip'
            );
            c = r13e.text; consoleChanged ||= r13e.changed;

            // Preserve the upstream 4A migration notice and future finalization hooks.
            const finalize = nativeDice ? '      localSnapshotCheckedThisSession.add(curPresetKey);\n    }' :
                "    ext.userPrefsMigratedFrom = bestOld?.name || 'Local Snapshot';\n    ext.userPrefsInitialized = conflicts.length === 0;";
            const r13f = replaceOnce(c, finalize,
                finalize + '\n    /* ' + PATCH_TAG + ' P13f-auto-migrate-finalize */\n    try { ensureHaroPromptTrailers(targetPreset); } catch {}',
                PATCH_TAG + ' P13f-auto-migrate-finalize', 'P13f:console-auto-migrate-finalize');
            c = r13f.text; consoleChanged ||= r13f.changed;
            if (r13f.changed) {
                const doneModern = '  } finally {\n    if (isAuto) {\n      autoMigratedPresetSessionKeys.add(curPresetKey);\n    }\n    isMigratingUserPrefs = false;';
                const doneLegacy = '  } finally {\n    isMigratingUserPrefs = false;';
                const done = c.includes(doneModern) ? doneModern : doneLegacy;
                c = replaceOnce(c, done, done + '\n    try { syncTaBridgeState(); onHaroStatusEvent(); } catch {}',
                    done + '\n    try { syncTaBridgeState();', 'P13f:sync-after-migration').text;
            }

            const r13g = replaceOnce(
                c,
                `          ext.userPrefsInitialized = true;\n          if (opts?.sourceName) ext.userPrefsMigratedFrom = opts.sourceName;\n          return targetPreset;\n        });`,
                `          /* ${PATCH_TAG} P13g-modal-apply-trailers */\n          try { ensureHaroPromptTrailers(targetPreset); } catch {}\n          ext.userPrefsInitialized = true;\n          if (opts?.sourceName) ext.userPrefsMigratedFrom = opts.sourceName;\n          return targetPreset;\n        });\n        try { syncTaBridgeState(); onHaroStatusEvent(); } catch {}`,
                `${PATCH_TAG} P13g-modal-apply-trailers`,
                'P13g:console-modal-apply-trailers'
            );
            c = r13g.text; consoleChanged ||= r13g.changed;

            const r13h = replaceOnce(
                c,
                `    const conflicts = [];\n    for (const tp of targetPreset.prompts) {\n      const tid = taPid(tp);\n      if (tid === 'ta-use-guide' || !tid.startsWith('ta-')) continue;\n      const op = bestOld.preset.prompts.find(p => taPid(p) === tid);`,
                `    const conflicts = [];\n    for (const tp of targetPreset.prompts) {\n      const tid = taPid(tp);\n      /* ${PATCH_TAG} P13h-manual-conflict-skip */\n      if (tid === 'ta-use-guide' || tid === '${HARO_ENTRY_ID}' || !tid.startsWith('ta-')) continue;\n      const op = bestOld.preset.prompts.find(p => taPid(p) === tid);`,
                `${PATCH_TAG} P13h-manual-conflict-skip`,
                'P13h:console-manual-conflict-skip'
            );
            c = r13h.text; consoleChanged ||= r13h.changed;

            const r13i = replaceOnce(
                c,
                `      host.toastr?.success?.('已恢复出厂默认！');`,
                `      /* ${PATCH_TAG} P13i-reset-haro-sync */\n      try { syncTaBridgeState(); onHaroStatusEvent(); } catch {}\n      host.toastr?.success?.('已恢复出厂默认！');`,
                `${PATCH_TAG} P13i-reset-haro-sync`,
                'P13i:console-reset-haro-sync'
            );
            c = r13i.text; consoleChanged ||= r13i.changed;

            const r13j = replaceOnce(
                c,
                `        host.toastr?.success?.('个人配置与缝合包导入并应用成功！');`,
                `        /* ${PATCH_TAG} P13j-import-haro-sync */\n        try { syncTaBridgeState(); onHaroStatusEvent(); } catch {}\n        host.toastr?.success?.('个人配置与缝合包导入并应用成功！');`,
                `${PATCH_TAG} P13j-import-haro-sync`,
                'P13j:console-import-haro-sync'
            );
            c = r13j.text; consoleChanged ||= r13j.changed;
        }

        // P8 + P11 + D4/D6 核心桥接实现块（挂载到控制台结尾与 dispose 清理）
        const bridgeBlock = `
/* ${PATCH_TAG} P8-P11-D4-D6-bridge-core */
const taBridgeListeners = new Map();
const taBridgeInstanceId = 'ta_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
const taNotifiedInvalidatedBatches = new Set();
let taBridgeLastBusy = false;
let taReconcileInFlight = false;
const taReconcilePendingByChat = new Map();
let taBridgeEvtSeq = 0;
function emitTaBridgeEvent(name, detail) {
  const payload = {
    ...(detail && typeof detail === 'object' ? detail : {}),
    _taBridgeInstanceId: taBridgeInstanceId,
    _taBridgeEvtId: ++taBridgeEvtSeq
  };
  const bucket = taBridgeListeners.get(name);
  if (bucket) { for (const fn of [...bucket]) { try { fn(payload); } catch {} } }
  try { host.dispatchEvent(new host.CustomEvent(name, { detail: payload })); } catch {}
}
// 第三轮#6: 按源聊天 ID 分队列，切换聊天后不跨聊执行，待切回源聊天时再排空补跑
function queueTaReconcile(chatId, reason) {
  const cid = chatId || bigSummaryContext()?.getCurrentChatId?.() || '';
  if (!cid) return;
  const prev = taReconcilePendingByChat.get(cid) || '';
  const next = (prev === 'deleted' || reason === 'deleted') ? 'deleted' : (prev || reason || 'edited');
  taReconcilePendingByChat.set(cid, next);
  if (taReconcilePendingByChat.size > 20) {
    taReconcilePendingByChat.delete(taReconcilePendingByChat.keys().next().value);
  }
}
function drainTaReconcileIfReady() {
  if (quickDisposed || bigSummaryBusy || pendingWriteBusy || taReconcileInFlight || !taReconcilePendingByChat.size) return;
  const curChatId = bigSummaryContext()?.getCurrentChatId?.() || '';
  if (!curChatId || !taReconcilePendingByChat.has(curChatId)) return;
  const nextReason = taReconcilePendingByChat.get(curChatId);
  taReconcilePendingByChat.delete(curChatId);
  void reconcileOnMessageMutation(nextReason);
}
function readTaTierColor(tier) {
  return (${tc.tierPacks?.commonHE ? "{ '4H': '#e07c9c', 'HE': '#f59e0b', '4N': '#5da9f6', '4C': '#34d399', '4A': '#a78bfa' }" : "{ '4H': '#e07c9c', '4N': '#f59e0b', '4C': '#38bdf8', '4A': '#a78bfa' }"})[tier] || '#e07c9c';
}
function readTaBridgeSnapshot() {
  let preset = null;
  try { preset = quickApi.get(); } catch {}
  const tier = preset ? resolveActiveTier(preset) : '4H';
  const isOn = id => Boolean(preset?.prompts?.some(p => (p.id ?? p.identifier) === id && p.enabled));
  const version = preset?.extensions?.transam_console?.presetVersion || '1.4.0.0';
  const floors = preset ? readHistoryFloors(preset) : 5;
  const mvuMode = (typeof resolveEffectiveMvuMode === 'function' && preset) ? resolveEffectiveMvuMode(preset) : '';
  return {
    v: 1,
    presetVersion: version,
    activeTier: tier,
    tierColor: readTaTierColor(tier),
    mvuMode,
    historyFloors: floors,
    busy: Boolean(bigSummaryBusy),
    modules: {
      timeline: isOn('ta-timeline'),
      historyWindow: isOn('ta-history-window'),
      bigSummary: Boolean(bigSummaryContext()?.chatMetadata?.[bigSummaryKey]?.book),
      epistemicGate: isOn('ta-4a-epistemic-gate'),
      haroMemory: isOn('${HARO_ENTRY_ID}'),
      characterContinuity: isOn('ta-character-continuity'),
      cotBrief: isOn('ta-cot-brief'),
      pendingLedger: Boolean(bigSummaryContext()?.chatMetadata?.[bigSummaryKey]?.book)
    },
    capabilities: {
      graphRagRequestMarker: true,
      floorAnnotation: true,
      deleteInvalidation: true,
      pendingRollback: true,
      dualTrackBuildAware: true,
      stitchMigrationCompat: typeof ensurePresetUserPrefsMigrated === 'function'
    }
  };
}
function ensureHaroPromptTrailers(presetObj) {
  if (!presetObj || !Array.isArray(presetObj.prompts)) return;
  const specs = [
    ['ta-output-contract', '</ta_rule_output_contract>', 'HARO SLOT 8:', ${JSON.stringify(p2Add)}, /^[ \\t]*HARO TAIL ⑦\\+[^\\r\\n]*\\r?\\n?/gm],
    ['ta-4h-deep-execution', '</ta_rule_4h_execution>', 'HARO DELTA MARGIN:', ${JSON.stringify(p3Add)}, null],
    ['ta-output-integrity', '</ta_rule_output_integrity>', 'HARO CONTINUE:', ${JSON.stringify(p4Add)}, null],
    ['ta-character-continuity', '</ta_rule_character_continuity>', '[HARO CHARACTER KNOWLEDGE]', ${JSON.stringify(p5Add)}, null]
  ];
  const patchText = (txt, closeTag, marker, line, legacyRe) => {
    if (typeof txt !== 'string') return txt;
    const cleaned = legacyRe ? txt.replace(legacyRe, '') : txt;
    if (cleaned.includes(marker)) return cleaned;
    const idx = cleaned.lastIndexOf(closeTag);
    if (idx < 0) return cleaned;
    return cleaned.slice(0, idx).replace(/\\s*$/, '') + '\\n' + line + '\\n' + cleaned.slice(idx);
  };
  for (const [pid, closeTag, marker, line, legacyRe] of specs) {
    const row = presetObj.prompts.find(x => (x?.id ?? x?.identifier) === pid);
    if (row && typeof row.content === 'string') row.content = patchText(row.content, closeTag, marker, line, legacyRe);
    const customByTier = presetObj.extensions?.transam_console?.customPromptsByTier;
    if (customByTier && typeof customByTier === 'object') {
      for (const tierMap of Object.values(customByTier)) {
        if (tierMap && typeof tierMap[pid] === 'string') {
          tierMap[pid] = patchText(tierMap[pid], closeTag, marker, line, legacyRe);
        }
      }
    }
  }
}
function syncTaBridgeState({ emitBusy = false } = {}) {
  const snap = readTaBridgeSnapshot();
  const prevBusy = taBridgeLastBusy;
  taBridgeLastBusy = snap.busy;
  const bridgeObj = {
    ...snap,
    getSnapshot: readTaBridgeSnapshot,
    on(evt, fn) {
      if (!evt || typeof fn !== 'function') return () => {};
      if (!taBridgeListeners.has(evt)) taBridgeListeners.set(evt, new Set());
      taBridgeListeners.get(evt).add(fn);
      return () => { taBridgeListeners.get(evt)?.delete(fn); };
    }
  };
  for (const w of collectSameOriginWindows()) { try { w.__taBridge__ = bridgeObj; } catch {} }
  if (emitBusy && prevBusy !== snap.busy) {
    emitTaBridgeEvent('transam:busy-change', { busy: snap.busy });
  }
  try { refreshHaroBridgeCard(); } catch {}
  return bridgeObj;
}

async function reconcileOnMessageMutation(reason) {
  if (quickDisposed) return;
  const current = bigSummaryContext();
  const chat = current?.chat;
  const chatId = current?.getCurrentChatId?.();
  if (!chatId || !Array.isArray(chat)) return;
  // 第二轮#5 + 第三轮#6: 并发变更按源 chatId 排队等待，保留 deleted 优先级且绝不跨聊天执行
  if (bigSummaryBusy || pendingWriteBusy || taReconcileInFlight) {
    queueTaReconcile(chatId, reason);
    return;
  }
  const { bookName, lostRecorded } = resolveActiveSummaryBookName(current);
  if (!bookName || !isOwnedSummaryBook(current, bookName)) return;
  const _thGetWbRec = resolveThFn('getWorldbook');
  const _thUpdWbRec = resolveThFn('updateWorldbookWith');
  if (!_thGetWbRec) return;
  const isSameActiveChat = () => !quickDisposed && bigSummaryContext()?.getCurrentChatId?.() === chatId && bigSummaryContext()?.chat === chat;
  taReconcileInFlight = true;
  try {
    const book = await _thGetWbRec(bookName);
    if (!isSameActiveChat()) return;
    const rows = bigSummaryRows(chat);
    // D4 + 第二轮#4: 按批次校验所有来源引用，避免单楼条目被删时漏掉同批其余隐藏楼层
    if (['deleted', 'edited', 'swiped'].includes(reason)) {
      const archived = new Map();
      for (const row of rows) {
        const mark = row.extra?.[bigSummaryKey];
        if (mark?.batch) archived.set(JSON.stringify([mark.batch, mark.floor]), row);
      }
      const seenBatches = new Set();
      const brokenBatches = new Set();
      for (const entry of bigSummaryEntries(book)) {
        const meta = entry.extra?.[bigSummaryKey];
        if (!meta?.batch || !Array.isArray(meta.source) || !meta.source.length) continue;
        seenBatches.add(meta.batch);
        const valid = meta.source.every(([floor, fingerprint]) => {
          const row = archived.get(JSON.stringify([meta.batch, floor]));
          return row && bigSummaryFingerprint(row) === fingerprint;
        });
        if (!valid) brokenBatches.add(meta.batch);
      }
      for (const b of seenBatches) {
        if (!brokenBatches.has(b)) taNotifiedInvalidatedBatches.delete(chatId + '::' + bookName + '::' + b);
      }
      const orphaned = orphanedSummaryFloors(rows, book, lostRecorded);
      for (const r of orphaned) {
        const b = r.extra?.[bigSummaryKey]?.batch;
        if (b) brokenBatches.add(b);
      }
      const toRestoreMap = new Map();
      for (const r of orphaned) toRestoreMap.set(r.message_id, r);
      for (const r of rows) {
        const b = r.extra?.[bigSummaryKey]?.batch;
        if (b && brokenBatches.has(b)) toRestoreMap.set(r.message_id, r);
      }
      const toRestore = [...toRestoreMap.values()];
      const byBatch = new Map();
      for (const r of toRestore) {
        const b = r.extra?.[bigSummaryKey]?.batch || 'unknown';
        if (!byBatch.has(b)) byBatch.set(b, []);
        byBatch.get(b).push(r.message_id);
      }
      for (const b of brokenBatches) {
        const notifyKey = chatId + '::' + bookName + '::' + b;
        if (!byBatch.has(b) && !taNotifiedInvalidatedBatches.has(notifyKey)) {
          byBatch.set(b, []);
        }
      }
      // 第二轮#2: 每次异步等待后复核当前活动聊天，且事件中强绑定 chatId
      if (toRestore.length) {
        const _thSetMsgsRec = resolveThFn('setChatMessages');
        if (_thSetMsgsRec) {
          await _thSetMsgsRec(toRestore.map(row => {
            const nextExtra = { ...row.extra };
            delete nextExtra[bigSummaryKey];
            return { message_id: row.message_id, is_hidden: false, message: row.message, extra: nextExtra };
          }), { refresh: 'affected' });
          if (!isSameActiveChat()) return;
          await current.saveChat?.();
          if (!isSameActiveChat()) return;
          for (const [batch, restoredFloors] of byBatch) {
            taNotifiedInvalidatedBatches.add(chatId + '::' + bookName + '::' + batch);
            emitTaBridgeEvent('transam:summary-invalidated', { chatId, batch, restoredFloors, bookName, reason });
          }
        }
      } else if (byBatch.size) {
        if (!isSameActiveChat()) return;
        for (const [batch, restoredFloors] of byBatch) {
          taNotifiedInvalidatedBatches.add(chatId + '::' + bookName + '::' + batch);
          emitTaBridgeEvent('transam:summary-invalidated', { chatId, batch, restoredFloors, bookName, reason });
        }
      }
    }
    // D6 / #9: 按稳定内容指纹匹配解决消息（删掉更早无关楼层导致楼层号平移时不再误重开）
    const pendingEntry = bigSummaryPendingEntry(book);
    const hist = pendingEntry?.extra?.[bigSummaryKey]?.resolvedHistory;
    if (Array.isArray(hist) && hist.length && _thUpdWbRec) {
      const stampToFloor = new Map();
      for (const r of rows) {
        const fp = bigSummaryFingerprint(r);
        if (!stampToFloor.has(fp)) stampToFloor.set(fp, r.message_id);
      }
      const toRestore = [];
      const keptHist = [];
      let remapped = false;
      for (const rec of hist) {
        if (rec && rec.stamp && stampToFloor.has(rec.stamp)) {
          const curFloor = stampToFloor.get(rec.stamp);
          if (curFloor !== rec.floor) remapped = true;
          keptHist.push({ ...rec, floor: curFloor });
        } else if (rec?.item) {
          toRestore.push(rec.item);
        }
      }
      if ((toRestore.length || remapped) && isSameActiveChat()) {
        const updatedBook = await _thUpdWbRec(bookName, entries => entries.map(entry => {
          if (entry.name !== bigSummaryPendingName && entry.extra?.[bigSummaryKey]?.isPending !== true) return entry;
          const curLines = extractPendingLines(entry.content);
          const merged = toRestore.length ? [...new Set([...curLines, ...toRestore])] : curLines;
          const prevMeta = entry.extra?.[bigSummaryKey] || { isPending: true };
          return {
            ...entry,
            content: formatPendingEntryContent(merged),
            enabled: merged.length > 0,
            extra: { ...(entry.extra || {}), [bigSummaryKey]: { ...prevMeta, isPending: true, resolvedHistory: keptHist, updatedAt: Date.now() } }
          };
        }));
        if (isSameActiveChat() && toRestore.length && typeof renderSummaryPendingCard === 'function' && updatedBook) renderSummaryPendingCard(updatedBook, false);
      }
    }
  } catch {}
  finally {
    taReconcileInFlight = false;
    drainTaReconcileIfReady();
  }
}

// P8 + P11: 控制台「🧠 哈罗记忆库联调」卡片 + 迷你窗入口 + 自动检测开启 ta-haro-memory
const haroAutoKey = 'ta-haro-rule-user-override:v1';
const haroCard = doc.createElement('section');
haroCard.className = 'ta-card ta-haro-bridge-card';
haroCard.style.cssText = 'border:1px solid var(--ta-c-line);border-radius:12px;padding:12px;margin-bottom:12px;background:rgba(224,124,156,.06);';
haroCard.innerHTML =
  '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">' +
    '<strong style="font-size:13.5px;">🧠 哈罗记忆库联调</strong>' +
    '<span data-ta-haro-pill style="font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--ta-c-line);">检测中…</span>' +
  '</div>' +
  '<div data-ta-haro-meta style="font-size:12px;opacity:.85;margin-bottom:8px;">等待哈罗记忆库扩展接入…</div>' +
  '<div data-ta-haro-gate-tip hidden style="font-size:11.5px;padding:6px 8px;border-radius:8px;margin-bottom:8px;border:1px solid rgba(251,191,36,.45);background:rgba(251,191,36,.08);color:var(--ta-c-warn,#fbbf24);"></div>' +
  '<div style="display:flex;flex-wrap:wrap;gap:6px;">' +
    '<button type="button" class="ta-btn" data-ta-haro-toggle-rule>切换固定建图规则</button>' +
    '<button type="button" class="ta-btn" data-ta-haro-open>打开哈罗记忆中心</button>' +
    '<button type="button" class="ta-btn" data-ta-haro-sync>同步大总结至哈罗</button>' +
  '</div>';
summaryPage.prepend(haroCard);

async function setHaroPresetRuleEnabled(enabled, fromUser = false) {
  try {
    const presetName = quickApi.name();
    await quickApi.update(preset => {
      const p = preset.prompts?.find(x => (x.id ?? x.identifier) === '${HARO_ENTRY_ID}');
      if (p) p.enabled = Boolean(enabled);
      for (const o of preset.prompt_order || []) {
        const entry = o.order?.find(x => x.identifier === '${HARO_ENTRY_ID}');
        if (entry) entry.enabled = Boolean(enabled);
      }
      return preset;
    }, presetName);
    if (fromUser) { try { host.localStorage?.setItem(haroAutoKey, enabled ? 'on' : 'off'); } catch {} }
    syncTaBridgeState();
  } catch {}
}

function refreshHaroBridgeCard() {
  const haro = readHaroConsoleState();
  const snap = readTaBridgeSnapshot();
  const pill = haroCard.querySelector('[data-ta-haro-pill]');
  const meta = haroCard.querySelector('[data-ta-haro-meta]');
  const gateTip = haroCard.querySelector('[data-ta-haro-gate-tip]');
  const toggleBtn = haroCard.querySelector('[data-ta-haro-toggle-rule]');
  const openBtn = haroCard.querySelector('[data-ta-haro-open]');
  const syncBtn = haroCard.querySelector('[data-ta-haro-sync]');
  const miniHaroBtn = fabPod.querySelector('[data-ta-mini-haro]');
  const online = Boolean(haro && haro.v >= 1);
  if (miniHaroBtn) miniHaroBtn.hidden = !online;
  if (pill) {
    pill.textContent = online ? (haro.enabled ? '已联调在线' : '已暂停') : '未检测到哈罗';
    pill.style.borderColor = online && haro.enabled ? 'var(--ta-c-ok, #34d399)' : 'var(--ta-c-line)';
    pill.style.color = online && haro.enabled ? 'var(--ta-c-ok, #34d399)' : '';
  }
  if (meta) {
    if (online) {
      const st = typeof haro.status === 'function' ? haro.status() : haro;
      const ruleStatusText = !haro.enabled ? '已暂停' : haro.inlineBuildEnabled === false && snap.modules.haroMemory
        ? '后台建图已开启，固定规则仍在注入' : haro.backgroundFallback ? '未配置副接口，实际为主模型内联' : snap.modules.haroMemory
        ? '已启用(深度4缓存)'
        : (haro.inlineBuildEnabled === false ? '纯后台静默建图(主模型零注入)' : '固定规则已关闭，改用动态规则');
      meta.textContent = '人物 ' + (st.npcCount || 0) + ' · 事实 ' + (st.factCount || 0) + ' · 规则拆分：' + ruleStatusText + ' · 历史窗口：三红 ' + snap.historyFloors + ' 楼';
    } else {
      meta.textContent = '未安装或未启用哈罗记忆库；ta-haro-memory 保持关闭，不影响三红正常使用。';
    }
  }
  if (gateTip) {
    const showGateTip = online && haro.enabled && !snap.modules.epistemicGate;
    gateTip.hidden = !showGateTip;
    if (showGateTip) gateTip.textContent = '💡 当前档位（' + snap.activeTier + '）未开启「${modern ? '防OOC' : '认知门禁'}」。可在三红控制台开启，提醒角色区分所见、转述与猜测。';
  }
  if (toggleBtn) toggleBtn.textContent = snap.modules.haroMemory ? '关闭固定建图规则' : '启用固定建图规则';
  if (openBtn) openBtn.disabled = !online;
  if (syncBtn) {
    const supportsSync = typeof haro?.syncTransam === 'function';
    const hasBook = Boolean(snap.modules.bigSummary);
    syncBtn.hidden = !supportsSync;
    syncBtn.disabled = !online || !supportsSync || !hasBook || Boolean(bigSummaryBusy) || Boolean(haro?.busy);
    syncBtn.title = !supportsSync ? '当前版本哈罗已自动管理归档同步' : (!hasBook ? '当前聊天尚未绑定三红总结书' : '将三红大总结增量同步至哈罗记忆库');
  }
}

haroCard.querySelector('[data-ta-haro-toggle-rule]').onclick = () => {
  const cur = readTaBridgeSnapshot().modules.haroMemory;
  void setHaroPresetRuleEnabled(!cur, true);
};
haroCard.querySelector('[data-ta-haro-open]').onclick = () => {
  try { host.__haroMemory__?.openCenter?.('overview'); } catch {}
};
// 第三轮#12: 正确 await 异步 syncTransam 并向控制台展示成功/失败反馈，避免未捕获 Promise 拒绝
haroCard.querySelector('[data-ta-haro-sync]').onclick = async () => {
  const btn = haroCard.querySelector('[data-ta-haro-sync]');
  if (typeof host.__haroMemory__?.syncTransam !== 'function') {
    if (typeof summaryStatus !== 'undefined' && summaryStatus) {
      summaryStatus.textContent = '当前版本哈罗已自动管理归档同步，无需手动触发。';
    }
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await host.__haroMemory__.syncTransam();
    if (typeof summaryStatus !== 'undefined' && summaryStatus) {
      const outcomes = {
        synced: '✓ 已增量同步三红大总结至哈罗记忆库。',
        already_covered: '✓ 现有归档已全部核验，无需重复建图。',
        busy: '三红大总结正在运行，本次未同步。',
        aborted: '三红大总结同步已停止。',
        unverified: res?.units ? '归档尚未全部核验，请检查过期或待补的来源。' : '总结书暂无可核验的归档，未完成交接。'
      };
      summaryStatus.textContent = outcomes[res?.syncOutcome] || '三红同步检查已完成。';
    }
  } catch (err) {
    const msg = '同步至哈罗失败：' + (err?.message || String(err || '未知错误'));
    if (typeof summaryStatus !== 'undefined' && summaryStatus) summaryStatus.textContent = msg;
    try { if (typeof showBanner === 'function') showBanner('<strong>⚠️ ' + msg + '</strong>'); } catch {}
  } finally {
    try { refreshHaroBridgeCard(); } catch {}
  }
};
const onHaroStatusEvent = () => {
  try {
    const haro = readHaroConsoleState();
    const override = host.localStorage?.getItem(haroAutoKey);
    const ruleOn = readTaBridgeSnapshot().modules.haroMemory;
    // #13 + v1.0双轨建图: 无用户显式覆写时，哈罗启用且处于内联/混合建图则自动开启；哈罗暂停或切至纯后台副API静默建图则自动关闭 ta-haro-memory
    if (override !== 'on' && override !== 'off') {
      if (haro?.v >= 1 && haro.enabled === true && haro.inlineBuildEnabled !== false && !ruleOn) {
        void setHaroPresetRuleEnabled(true, false);
      } else if (((!haro || haro.enabled === false) && ruleOn) || (haro?.inlineBuildEnabled === false && ruleOn)) {
        void setHaroPresetRuleEnabled(false, false);
      }
    }
    refreshHaroBridgeCard();
  } catch {}
};
// v1.0.0 扩展栏开关没有立即发布 haro:status。只在旧快照过期时回读开关，保留用户手动选择。
function readHaroConsoleState() {
  const bridge = host.__haroMemory__;
  if (!bridge || bridge.v !== 1 || bridge.emitsEnabledChange) return bridge;
  const settings = host.SillyTavern?.getContext?.()?.extensionSettings?.['st-epistemic-graph-rag'];
  if (typeof settings?.enabled !== 'boolean' || settings.enabled === bridge.enabled) return bridge;
  const background = settings.realtimeBuildMode === 'background' && (settings.summaryApi?.mode || 'tavern') !== 'tavern';
  return { ...bridge, enabled: settings.enabled, inlineBuildEnabled: settings.enabled && !background };
}
function onHaroExtensionChange(event) {
  if (event.target?.id === 'eg_enabled' && !quickDisposed && !host.__haroMemory__?.emitsEnabledChange) onHaroStatusEvent();
}
const onTaHistoryFoldChange = () => { try { syncTaBridgeState(); } catch {} };
const miniHaroBtnEl = fabPod.querySelector('[data-ta-mini-haro]');
if (miniHaroBtnEl) {
  miniHaroBtnEl.onclick = e => {
    e?.stopPropagation?.();
    try { host.__haroMemory__?.openCenter?.('overview'); } catch {}
  };
}
try { host.addEventListener('haro:status', onHaroStatusEvent); } catch {}
try { doc.addEventListener('change', onHaroExtensionChange); } catch {}
try { host.addEventListener('transam:history-fold-change', onTaHistoryFoldChange); } catch {}
try {
  syncTaBridgeState();
  if (typeof isUnmigratedTransAmPreset !== 'function' || !isUnmigratedTransAmPreset(quickApi.get())) {
    onHaroStatusEvent();
  } else {
    refreshHaroBridgeCard();
  }
} catch {}
`;

        // Keep the author's dice status listener directly before the bridge.
        const beforeBridge = nativeDice
            ? 'try { diceSubApiBusyDispose = installDiceSubApiBusyListener(); } catch {}'
            : 'try { syncDecisionBridgeRows(); } catch {}';
        const rBridge = replaceOnce(
            c,
            `${beforeBridge}\nhost[slot]={dispose,switchTier:switchTierImmediately`,
            `${beforeBridge}\n${bridgeBlock}\nhost[slot]={dispose,switchTier:switchTierImmediately`,
            `${PATCH_TAG} P8-P11-D4-D6-bridge-core`,
            'P8:console-bridge-core'
        );
        c = rBridge.text; consoleChanged ||= rBridge.changed;

        // dispose 清理 __taBridge__ 与 haro:status 监听
        const rDispose = replaceOnce(
            c,
            `safe(()=>{if(host[slot]?.dispose===dispose)delete host[slot];});};`,
            `safe(()=>{doc.removeEventListener('change',onHaroExtensionChange);});safe(()=>{host.removeEventListener('haro:status',onHaroStatusEvent);host.removeEventListener('transam:history-fold-change',onTaHistoryFoldChange);});safe(()=>{taBridgeListeners.clear();taNotifiedInvalidatedBatches.clear();taReconcilePendingByChat.clear();for(const w of collectSameOriginWindows()){try{if(w.__taBridge__?.v===1)delete w.__taBridge__;}catch{}}});safe(()=>{if(host[slot]?.dispose===dispose)delete host[slot];});};`,
            `removeEventListener('haro:status',onHaroStatusEvent)`,
            'P8:console-dispose'
        );
        c = rDispose.text; consoleChanged ||= rDispose.changed;

        if (modern && !c.includes('/* P21-knowledge-gate */')) {
            const add = (anchor, code) => {
                c = replaceOnce(c, anchor, anchor + '\n' + code, code, 'P21:knowledge-gate').text;
            };
            const helper = [applyHaroGateSettings, isHaroLegacyFactory].map(fn => fn.toString().replace(/^export /, '')).join('\n');
            const anchor = 'function isArchive4APreset(p) {';
            c = replaceOnce(c, anchor, '/* P21-knowledge-gate */\n' + helper + '\n' + anchor,
                '/* P21-knowledge-gate */', 'P21:knowledge-gate').text;
            // At equal upstream versions, prefer the canonical Haro preset
            // over an obsolete same-version test export from a previous build.
            const sort = "oldPresets.sort((a, b) => b.ver.localeCompare(a.ver, undefined, { numeric: true, sensitivity: 'base' }));";
            c = replaceOnce(c, sort, "const haroRank = p => Number(p.name === 'TRANS-AM-v' + p.ver + '-haro');\n  " +
                sort.replace('}));', '}) || haroRank(b) - haroRank(a));'), 'const haroRank =', 'P21:previous-haro').text;
            add("    setSnapPromptEnabled('ta-4a-epistemic-gate', Boolean(ext.epistemicGateByTier?.['4C'] ?? false));\n  }",
                '  applyHaroGateSettings(targetPreset, cp.epistemicGateByTier, snapshot.activeTier, snapshot.presetVersion);');
            add("      setPromptEnabledState(targetPreset, 'ta-4a-epistemic-gate', Boolean(ext.epistemicGateByTier?.['4C'] ?? false));\n    }",
                '    applyHaroGateSettings(targetPreset, oldExt.epistemicGateByTier, oldTierRaw, oldExt.presetVersion);');
            consoleChanged = true;
        }

        // P16 runs on the supported Haro consoles. Keep the optional integration out of static prompts.
        if (joint) {
            const old = c;
            if (c.includes('/* P15-ruby-console */')) {
                const start = c.indexOf('\n/* P15-ruby-console */');
                const end = c.indexOf('\nrefreshRubyStatus();', start);
                if (start < 0 || end < 0) throw Error('P16: 旧版 RUBY 卡片不完整');
                c = c.slice(0, start) + c.slice(end + '\nrefreshRubyStatus();'.length);
                c = c.replace('function refreshHaroBridgeCard() {\n  refreshRubyStatus();', 'function refreshHaroBridgeCard() {')
                    .replace("host.removeEventListener('ruby:haro-status',refreshRubyStatus);", '');
            }
            const patch = (anchor, replacement, marker) => {
                c = replaceOnce(c, anchor, replacement, marker, 'P16:ruby-console').text;
            };
            patch('const tabButtons = [];', 'let rubyWriting = null;\nconst tabButtons = [];', 'let rubyWriting = null;');
            const tabs = usesStratifiedGraph(tc.presetVersion)
                ? "'quick', 'intimate', 'frontend', 'armor', 'summary'"
                : "'quick', 'frontend', 'armor', 'summary'";
            patch("if (['quick', 'frontend', 'armor', 'summary'].includes(savedTab))",
                "if ([" + tabs + ", 'ruby'].includes(savedTab))", "'ruby'].includes(savedTab)");
            patch("const nextVal = [" + tabs + "].includes(value) ? value : 'quick';",
                "const nextVal = (value === 'ruby' && rubyWriting?.available()) || [" + tabs + "].includes(value) ? value : 'quick';",
                'rubyWriting?.available()');
            if (usesStratifiedGraph(tc.presetVersion)) {
                // Five built-in tabs, six only while RUBY is mounted.
                const anchor = '.ta-console-shell .ta-tabs {\n  display: grid !important;';
                patch(anchor, [
                    '/* Haro 2.1 RUBY tabs */',
                    '.ta-console-shell .ta-tabs.ta-with-ruby { grid-template-columns: repeat(3, minmax(0, 1fr)) !important; }',
                    '.ta-console-shell .ta-tabs.ta-with-ruby > .ta-tab-btn:nth-child(n) { grid-column: auto !important; white-space: normal !important; min-width: 0 !important; }',
                    anchor
                ].join('\n'), '/* Haro 2.1 RUBY tabs */');
            }
            patch("summaryPage.hidden = nextVal !== 'summary';",
                "summaryPage.hidden = nextVal !== 'summary';\n  rubyWriting?.select(nextVal);", 'rubyWriting?.select(nextVal)');
            patch("safe(()=>{doc.removeEventListener('change',onHaroExtensionChange);});",
                "safe(()=>rubyWriting?.dispose());safe(()=>{doc.removeEventListener('change',onHaroExtensionChange);});",
                'rubyWriting?.dispose()');
            const start = '/* P16-ruby-writing */', end = '/* end P16-ruby-writing */';
            const block = `${start}
try {
  rubyWriting = (${mountRubyWriting.toString()})({
    host, doc, ctx, tabList, tabButtons, scrollBody, selectTab: selectConsoleTab, activeTab: () => consoleTab,
    closePanel, scope: () => summaryChatScope(), busy: () => bigSummaryBusy || pendingWriteBusy || quickBusy,
    skip: data => isBigSummaryRequest(data) || isCotSlotSelfCheck(data), estimate: estimateTokensBpe,
    controls: () => {
      const preset = quickApi.get();
      const on = id => Boolean(readPromptEnabledState(preset, id));
      return {guard: on('ta-player-guard'), ${modern ? "semi: on('ta-player-semi'), " : ""}auto: on('ta-player-autowrite'),
        pace: on('ta-pace-low') ? 'low' : on('ta-pace-high') ? 'high' : 'medium'};
    }
  });
} catch (error) { host.console?.warn?.('[TRANS-AM] RUBY 栏未启用', error); }
${end}`;
            if (c.includes(start)) {
                const i = c.indexOf(start), j = c.indexOf(end, i);
                if (j < 0) throw Error('P16: RUBY 栏缺少结束标记');
                // Preserve the user's installed writing integration, including newer
                // stream/draw support that the bundled template may not contain.
            } else {
                const anchor = 'host[slot]={dispose,switchTier:switchTierImmediately';
                patch(anchor, block + '\n' + anchor, start);
            }
            consoleChanged ||= c !== old;
        }
        if (joint && !nativeDice && thScripts.some(s => s?.content?.includes("const name = 'transam_decide';"))) {
            const previous = c;
            const chip = /key: 'decisionTool', sub: [^\n]*?, showTok: (?:true|false)/;
            if (!chip.test(c)) throw Error('无法定位三红独立抽签状态');
            c = c.replace(chip,
                "key: 'decisionTool', sub: host.SillyTavern?.getContext?.()?.ToolManager?.tools?.some?.(t => (t?.name || t?.toFunctionOpenAI?.()?.function?.name) === 'transam_decide') ? '旧工具仍注册' : host.__taPrivateDecision ? (host.__taCoreKernel__?.privateDrawStatus?.() || '内核未接管') : '抽签脚本未加载', showTok: false");
            consoleChanged ||= previous !== c;
        }
        verifyScriptSyntax(c, 'TRANS-AM-console-patched.js');
        consoleScript.content = c;
        mark('P6+P7+P8+P11+D4+D6:console', consoleChanged);
    }

    if (joint && !nativeDice) {
        const draw = thScripts.find(s => s?.content?.includes("const name = 'transam_decide';"));
        if (draw) {
            const updated = patchDrawScript(draw.content);
            const kernel = patchDrawKernel(kernelScript.content);
            const info = '支持三红内核和外置双马尾接管正文。提交权重后执行 D10000 抽签，同轮同焦点锁定，结果不写入聊天。';
            verifyScriptSyntax(updated, 'TRANS-AM-draw-patched.js');
            verifyScriptSyntax(kernel, 'TRANS-AM-draw-kernel.js');
            mark('P18:draw', updated !== draw.content || kernel !== kernelScript.content || info !== draw.info);
            draw.content = updated;
            draw.info = info;
            kernelScript.content = kernel;
        }
    }

    if (joint && historyScript.content.includes('function computeHistoryCutoff(')) {
        const changes = patchHistoryHandoff(preset, value => createHash('sha256').update(value).digest('hex'));
        if (changes.followupReady === false) report.warning = '控制台未启用 P31 的哈啰接管，已保留原未决事项逻辑。请使用配套 P33 预设。';
        else if (changes.reviewReady === false) report.warning = '已保留自定义大总结，未启用约定与伏笔查漏。请使用配套 P33 预设。';
        else if (changes.safetyMissing.length) report.warning = '以下组件未完整升级至 P33，已保留自定义代码。分享前请排查凭据。' + changes.safetyMissing.join('、');
        else if (changes.workflowReady === false) report.warning = '已保留自定义调度，未启用 P34 的后台顺序。';
        else if (changes.tierGateReady === false) report.warning = '已保留未识别的分档开关代码，无法确认防全知设置是否独立。';
        if (nativeDice && !tc.haroBridgeVersion && (report.warning || !changes.nativeDiceReady)) {
            throw Error(`未完整接入 ${tc.presetVersion}，未输出半成品。` + (report.warning || '请核对新版盲抽脚本'));
        }
        if (nativeDice) mark('P35:native-dice',changes.nativeDiceChanged);
        if (changes.scopeReady !== undefined) mark('Haro:scoped-workflow', changes.scopeChanged);
        if (changes.scopeReady===false) report.warning ||= '已保留自定义流程，沿用兼容等待方式。';
        if (changes.tierGateReady !== undefined) mark('P36:per-tier-gate',changes.tierGateChanged);
        mark('P19:history-owner', changes.historyOwnerChanged);
        mark('P19:bracket-notes', changes.regex === 'updated');
        mark('P20:continuity-prompts', changes.promptsChanged);
        if (modern) {
            mark('P22:history-ui', changes.historyUiChanged);
            mark('P23:summary-narrative', changes.summaryChanged);
            mark('P32:followup-review', changes.reviewChanged);
            mark('P33:play-safety', changes.safetyChanged);
            for (const script of thScripts) {
                if (script.content?.includes('/* P33-')) verifyScriptSyntax(script.content, script.name);
            }
            verifyScriptSyntax(consoleScript.content, 'TRANS-AM-history-console.js');
            verifyScriptSyntax(kernelScript.content, 'TRANS-AM-history-kernel.js');
        }
        verifyScriptSyntax(historyScript.content, 'TRANS-AM-history-handoff.js');
    }

    // 写入元数据标记
    preset.extensions.transam_console.haroBridgeVersion = HARO_BRIDGE_VERSION;

    return { preset, report };
}

/**
 * #16 + #21: 校验预设版本号文件名安全性（限制默认输出在 dist/ 目录内），并禁止输出路径指向输入原文件。
 */
export function resolvePatchOutputPath(inputPath, outputArg, presetVersion, baseDistDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist')) {
    const absInput = path.resolve(inputPath);
    const distDir = path.resolve(baseDistDir);
    let absOutput;
    if (outputArg) {
        absOutput = path.resolve(outputArg);
    } else {
        const rawVer = typeof presetVersion === 'string' ? presetVersion.trim() : '';
        if (rawVer && (/[\\/]/.test(rawVer) || rawVer.includes('..') || !/^[A-Za-z0-9._-]+$/.test(rawVer))) {
            throw new Error(`预设版本号不安全，拒绝推导默认输出路径：${rawVer}`);
        }
        const safeVersion = rawVer || 'patched';
        absOutput = path.resolve(distDir, `TRANS-AM-v${safeVersion}-haro.json`);
        const rel = path.relative(distDir, absOutput);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error(`默认输出路径越出 dist 目录：${absOutput}`);
        }
    }
    const normForCompare = (p) => {
        let resolved = path.resolve(p);
        try { resolved = fs.realpathSync(resolved); } catch { /* output may not exist yet */ }
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    if (normForCompare(absOutput) === normForCompare(absInput)) {
        throw new Error(`输出路径不能指向原始输入预设文件（非破坏性保护）：${absOutput}`);
    }
    return absOutput;
}

// CLI 入口
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
    const inputPath = process.argv[2];
    if (!inputPath) {
        console.error('用法：node tools/transam_bridge_patch.mjs <输入三红预设.json> [输出预设.json]');
        process.exit(1);
    }
    const rawText = fs.readFileSync(inputPath, 'utf8');
    const rawJson = JSON.parse(rawText);
    const { preset, report } = patchTransAmPreset(rawJson);

    // 幂等自检：对已打补丁的结果再跑一遍，确认 0 项重复改动
    const second = patchTransAmPreset(preset);
    if (second.report.applied.length !== 0) {
        console.error('幂等自检失败！第二次执行仍修改了：', second.report.applied);
        process.exit(2);
    }

    const outputPath = resolvePatchOutputPath(
        inputPath,
        process.argv[3],
        preset.extensions?.transam_console?.presetVersion
    );
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(preset, null, 2), 'utf8');
    if (report.warning) console.warn(report.warning);

    console.log(`[OK] 已生成三红联调预设（haro-bridge v${HARO_BRIDGE_VERSION}）：${outputPath}`);
    console.log(`     本次应用：${report.applied.join(', ') || '（无）'}`);
    console.log(`     本次跳过：${report.skipped.join(', ') || '（无）'}`);
    console.log(`     语法校验 & 幂等二次校验：全部通过`);
}
