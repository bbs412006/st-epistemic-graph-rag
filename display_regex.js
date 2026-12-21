import { GRAPH_STRIP_RE } from './transam_bridge.js';

export const DISPLAY_HIDE_REGEX_ID = 'epistemic-graph-rag-hide-tags-v1';
export const DISPLAY_HIDE_SCRIPT_NAME = '哈罗记忆库 (Epistemic GraphRAG)：隐藏 <ta_graph_delta> / <graph_op>';
export const DISPLAY_HIDE_FIND_REGEX = GRAPH_STRIP_RE.toString();

export function buildDisplayHideRegexScript() {
    return {
        id: DISPLAY_HIDE_REGEX_ID,
        scriptName: DISPLAY_HIDE_SCRIPT_NAME,
        findRegex: DISPLAY_HIDE_FIND_REGEX,
        replaceString: '',
        trimStrings: [],
        placement: [2],
        disabled: false,
        markdownOnly: true,
        promptOnly: false,
        runOnEdit: true,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null
    };
}

function samePlacement(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

// Only exact stock copies in the original AI/display scope are duplicates.
// An unrelated user regex mentioning a graph tag is diagnostic only.
const original = /\s*(?:<ta_graph_delta\b[^>]*>[\s\S]*?(?:<\/ta_graph_delta\s*>|$)|<graph_op\b[^>]*>[\s\S]*?(?:<\/graph_op\s*>|$))/gi;
const previous = /\s*<(?:(?:ta|tw(?:[a-z0-9]{2,4})?)_graph_delta(?=[\s/>])[^<>]*?(?:\/>|>[\s\S]*?(?:<\/(?:ta|tw(?:[a-z0-9]{2,4})?)_graph_delta\s*>|$))|graph_op(?=[\s/>])[^<>]*?(?:\/>|>[\s\S]*?(?:<\/graph_op\s*>|$)))/gi;
const stock = new Set([DISPLAY_HIDE_FIND_REGEX,original.toString(),previous.toString()]);
function displayScope(rule) {
    return rule?.markdownOnly===true && rule.promptOnly===false && rule.replaceString==='' &&
        samePlacement(rule.placement,[2]) && !rule.trimStrings?.length && rule.minDepth==null &&
        rule.maxDepth==null && !rule.substituteRegex && rule.runOnEdit===true;
}
function stockCopy(rule) {
    return stock.has(rule?.findRegex) && displayScope(rule);
}

export function displayRegexHealth(ctx) {
    const ext=ctx?.extensionSettings;
    if (!ext || typeof ext!=='object' || (ext.regex!=null && !Array.isArray(ext.regex))) return {state:'unavailable'};
    const rules=Array.isArray(ext.regex) ? ext.regex : [];
    const managed=rules.find(r=>r?.id===DISPLAY_HIDE_REGEX_ID);
    const state=ext.disabledExtensions?.includes?.('regex')?'off':!managed?'missing':
        !stockCopy(managed)?'changed':managed.disabled?'disabled':
        managed.findRegex===DISPLAY_HIDE_FIND_REGEX?'ok':'old';
    let active=0, paused=0, conflicts=0;
    for (const rule of rules) {
        if (!rule || rule===managed) continue;
        if (stockCopy(rule)) {
            if (rule.disabled) paused++; else active++;
        } else if (!rule.disabled && rule.placement?.includes?.(2) &&
            /graph_delta|graph_op/i.test(rule.findRegex || '')) conflicts++;
    }
    return {state,active,paused,conflicts};
}

export function ensureDisplayHideRegex(ctx, {enable=false}={}) {
    const ext = ctx?.extensionSettings;
    if (!ext || typeof ext!=='object' || (ext.regex!=null && !Array.isArray(ext.regex))) return false;
    if (!Array.isArray(ext.regex)) ext.regex = [];
    const desired = buildDisplayHideRegexScript();
    const i = ext.regex.findIndex(item => item?.id === DISPLAY_HIDE_REGEX_ID);
    let changed=false;
    let managed=ext.regex[i];
    if (i<0) {
        ext.regex.push(managed=desired);
        changed=true;
    } else if (stockCopy(managed)) {
        // A custom expression or custom scope is owned by the user, even
        // when disabled or when it still carries a former managed ID.
        if (managed.findRegex!==desired.findRegex || (enable && managed.disabled)) {
            const name=managed.scriptName;
            const customName=name && name!==DISPLAY_HIDE_SCRIPT_NAME && name!=='Epistemic GraphRAG：隐藏 <ta_graph_delta> / <graph_op>';
            ext.regex[i]=managed={...managed,...desired,...(customName && {scriptName:name}),disabled:enable ? false : !!managed.disabled};
            changed=true;
        }
    }
    if (!managed.disabled && managed.findRegex===desired.findRegex && displayScope(managed)) {
        for (const row of ext.regex) {
            if (row!==managed && !row?.disabled && stockCopy(row)) {
                row.disabled=true;
                changed=true;
            }
        }
    }
    if (changed) ctx.saveSettingsDebounced?.();
    return changed;
}
