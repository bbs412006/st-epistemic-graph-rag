// Declarative TRANS-AM preset compatibility manifest and non-silent patch health inspector.
// Pure leaf module built on top of transam_patch_utils.js.

import {
    getPatchDiagnostics,
    isModernPreset,
    usesNativeDice,
    usesScopedWorkflow,
    usesTierSwitches,
} from './transam_patch_utils.js';

export const SUPPORTED_PRESET_VERSIONS = Object.freeze([
    '1.5.0.9',
    '1.5.1.16',
    '1.6.0.9',
    '1.6.0.18',
    '2.1.0.2',
]);

export const BRIDGE_HOOK_ROADMAP = Object.freeze([
    Object.freeze({ hook: 'classifyRequest', replaces: 'transam_safe_kernel (15 fingerprints)', priority: 'high' }),
    Object.freeze({ hook: 'transformResponse', replaces: 'transam_safe_regex (26 fingerprints)', priority: 'high' }),
    Object.freeze({ hook: 'historyOwner', replaces: 'transam_history_repair / transam_archive_owner', priority: 'medium' }),
    Object.freeze({ hook: 'promptSlot', replaces: 'transam_prompts (35 fingerprints)', priority: 'medium' }),
]);

export function describePresetCapabilities(version) {
    const v = String(version || '').trim();
    return {
        version: v,
        supported: SUPPORTED_PRESET_VERSIONS.includes(v),
        modern: isModernPreset(v),
        nativeDice: usesNativeDice(v),
        tierSwitches: usesTierSwitches(v),
        scopedWorkflow: usesScopedWorkflow(v),
    };
}

export function inspectPresetPatchHealth(preset, { recentDiagnostics = getPatchDiagnostics() } = {}) {
    const tc = preset?.extensions?.transam_console || {};
    const version = String(tc.presetVersion || '').trim();
    const capabilities = describePresetCapabilities(version);
    const scripts = Array.isArray(preset?.extensions?.tavern_helper?.scripts) ? preset.extensions.tavern_helper.scripts : [];
    const joined = scripts.map(s => String(s?.content || '')).join('\n');
    const markers = {
        haroBridge: Number(tc.haroBridgeVersion) >= 1,
        eventSummary: joined.includes('/* P31-haro-event-summary */'),
        archiveOwner: joined.includes('/* P31-haro-archive-owner */'),
        playSafety: joined.includes('/* P33-haro-console-routing */') || joined.includes('/* P34-haro-workflow */'),
    };
    const mismatches = Array.isArray(recentDiagnostics) ? recentDiagnostics : [];
    const warnings = [];
    if (version && !capabilities.supported) {
        warnings.push(`未在已验证白名单中的三红版本：${version}（已支持：${SUPPORTED_PRESET_VERSIONS.join(', ')}）`);
    }
    if (mismatches.length) {
        const names = [...new Set(mismatches.map(m => `${m.group ? `${m.group}:` : ''}${m.name}(${m.status})`))];
        warnings.push(`检测到 ${mismatches.length} 处三红源码指纹失配：${names.slice(0, 6).join('、')}`);
    }
    return {
        version,
        capabilities,
        markers,
        mismatches,
        healthy: capabilities.supported && mismatches.length === 0,
        warnings,
    };
}
