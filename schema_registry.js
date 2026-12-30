// Single source of truth for structured extraction schemas across all pipelines
// (inline, inlineLight, silent, backfill, transam, grantReview, npcRepair, loreProfile).
// Pure leaf module with zero runtime dependencies.

export const FACT_CATEGORIES = Object.freeze(['decision', 'reveal', 'transfer', 'state', 'relation', 'plot']);
export const FACT_IMPORTANCE_LEVELS = Object.freeze(['milestone', 'high', 'normal', 'low']);
export const GRANT_SOURCE_TYPES = Object.freeze(['ACTOR', 'WITNESS', 'HEARSAY', 'INFERRED', 'RUMOR_FALSE']);
export const COMMITMENT_ACTIONS = Object.freeze(['add', 'progress', 'partial', 'reschedule', 'fulfill', 'cancel', 'breach', 'inform']);
export const RELATION_POLARITIES = Object.freeze(['positive', 'neutral', 'tense', 'hostile']);
export const BELIEF_STANCES = Object.freeze(['knows', 'unaware', 'pretending', 'unsure', 'clear']);

export const EXTRACTION_PIPELINES = Object.freeze([
    'inline',
    'inlineLight',
    'silent',
    'backfill',
    'transam',
    'grantReview',
    'relationReview',
    'npcRepair',
    'loreProfile',
]);

export const EXTRACTION_SCHEMA_FIELDS = Object.freeze({
    fact: Object.freeze([
        Object.freeze({ key: 'id', type: 'string', required: true, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'npcRepair'], example: 'a' }),
        Object.freeze({ key: 'category', type: 'enum', enum: FACT_CATEGORIES, required: false, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'npcRepair'], example: 'decision|reveal|transfer|state|relation|plot' }),
        Object.freeze({ key: 'storyTime', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill'], example: '' }),
        Object.freeze({ key: 'content', type: 'string', required: true, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'npcRepair'], example: '事实短句' }),
        Object.freeze({ key: 'quote', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'npcRepair'], example: '正文逐字原句' }),
        Object.freeze({ key: 'quoteIds', type: 'string[]', required: false, pipelines: ['silent', 'backfill', 'npcRepair'], example: ['s1'] }),
        Object.freeze({ key: 'entities', type: 'string[]', required: false, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'npcRepair'], example: [] }),
        Object.freeze({ key: 'keywords', type: 'string[]', required: false, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'npcRepair'], example: [] }),
        Object.freeze({ key: 'focalEntities', type: 'string[]', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: [] }),
        Object.freeze({ key: 'secondaryEntities', type: 'string[]', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: [] }),
        Object.freeze({ key: 'importance', type: 'enum', enum: FACT_IMPORTANCE_LEVELS, required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: 'normal' }),
        Object.freeze({ key: 'isSecret', type: 'boolean', required: false, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'npcRepair'], example: false }),
        Object.freeze({ key: 'subtle', type: 'boolean', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: false }),
        Object.freeze({ key: 'core', type: 'boolean', required: false, pipelines: ['inline', 'silent', 'backfill'], example: false }),
        Object.freeze({ key: 'supersedesFactId', type: 'string|null', required: false, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam'], example: null }),
        Object.freeze({ key: 'requiresAbilities', type: 'string[]', required: false, pipelines: ['inline', 'silent', 'backfill'], example: [] }),
        Object.freeze({ key: 'narrative', type: 'object', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: { key: '', status: 'open', importance: 1 } }),
        Object.freeze({ key: 'state', type: 'object', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: { entity: '', field: '', value: '' } }),
    ]),
    grant: Object.freeze([
        Object.freeze({ key: 'npcId', type: 'string', required: true, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'grantReview', 'npcRepair'], example: '真名' }),
        Object.freeze({ key: 'factId', type: 'string', required: true, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'grantReview', 'npcRepair'], example: 'a' }),
        Object.freeze({ key: 'sourceType', type: 'enum', enum: GRANT_SOURCE_TYPES, required: true, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'grantReview', 'npcRepair'], example: 'ACTOR' }),
        Object.freeze({ key: 'quote', type: 'string', required: true, pipelines: ['inline', 'inlineLight', 'silent', 'backfill', 'transam', 'grantReview', 'npcRepair'], example: '正文逐字原句' }),
        Object.freeze({ key: 'quoteIds', type: 'string[]', required: false, pipelines: ['silent', 'backfill', 'grantReview', 'npcRepair'], example: ['s1'] }),
        Object.freeze({ key: 'sourceNpc', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'grantReview', 'npcRepair'], example: '' }),
        Object.freeze({ key: 'distortedContent', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'grantReview', 'npcRepair'], example: '' }),
        Object.freeze({ key: 'noticedCue', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'grantReview'], example: '' }),
        Object.freeze({ key: 'basisFactIds', type: 'string[]', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: [] }),
    ]),
    profilePatch: Object.freeze([
        Object.freeze({ key: 'npc', type: 'string', required: true, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '真名' }),
        Object.freeze({ key: 'role', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'selfTitle', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'loreProfile'], example: '' }),
        Object.freeze({ key: 'appearance', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'status', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'publicTraits', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'privateTraits', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'quote', type: 'string', required: true, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '正文逐字原句' }),
    ]),
    relation: Object.freeze([
        Object.freeze({ key: 'from', type: 'string', required: true, pipelines: ['inline', 'silent', 'backfill', 'transam', 'relationReview'], example: 'A' }),
        Object.freeze({ key: 'to', type: 'string', required: true, pipelines: ['inline', 'silent', 'backfill', 'transam', 'relationReview'], example: 'B' }),
        Object.freeze({ key: 'kind', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'loreProfile', 'relationReview'], example: '' }),
        Object.freeze({ key: 'stance', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'loreProfile', 'relationReview'], example: '' }),
        Object.freeze({ key: 'polarity', type: 'enum', enum: RELATION_POLARITIES, required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'loreProfile', 'relationReview'], example: RELATION_POLARITIES.join('|') }),
        Object.freeze({ key: 'trust', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'relationReview'], example: '' }),
        Object.freeze({ key: 'addressAs', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'loreProfile', 'relationReview'], example: '' }),
        Object.freeze({ key: 'note', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'loreProfile', 'relationReview'], example: '' }),
        Object.freeze({ key: 'evidence', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'relationReview'], example: '' }),
        Object.freeze({ key: 'factId', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam', 'relationReview'], example: 'a' }),
    ]),
    commitment: Object.freeze([
        Object.freeze({ key: 'action', type: 'enum', enum: COMMITMENT_ACTIONS, required: true, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: 'add' }),
        Object.freeze({ key: 'id', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'content', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'knowers', type: 'string[]', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: [] }),
        Object.freeze({ key: 'withNpcs', type: 'string[]', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: [] }),
        Object.freeze({ key: 'triggerLocation', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'triggerTime', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'triggerItems', type: 'string[]', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: [] }),
        Object.freeze({ key: 'condition', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'quote', type: 'string', required: true, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: '' }),
        Object.freeze({ key: 'factId', type: 'string', required: false, pipelines: ['inline', 'silent', 'backfill', 'transam'], example: 'a' }),
    ]),
    belief: Object.freeze([
        Object.freeze({ key: 'npcId', type: 'string', required: true, pipelines: ['inline', 'silent'], example: 'A' }),
        Object.freeze({ key: 'targetNpcId', type: 'string', required: true, pipelines: ['inline', 'silent'], example: 'B' }),
        Object.freeze({ key: 'factId', type: 'string', required: true, pipelines: ['inline', 'silent'], example: 'a' }),
        Object.freeze({ key: 'stance', type: 'enum', enum: BELIEF_STANCES, required: true, pipelines: ['inline', 'silent'], example: 'knows' }),
        Object.freeze({ key: 'evidence', type: 'string', required: true, pipelines: ['inline', 'silent'], example: '原文证据句' }),
    ]),
});

export function fieldsForPipeline(section, pipeline) {
    const defs = EXTRACTION_SCHEMA_FIELDS[section];
    if (!Array.isArray(defs)) return [];
    return defs.filter(d => d.pipelines.includes(pipeline));
}

export function renderPipelineSchema(pipeline, { allowBeliefs = false, includeQuoteIds = false, compact = false } = {}) {
    if (pipeline === 'loreProfile') {
        return '{"identity":"","role":"","affiliation":"","selfTitle":"","appearance":"","status":"","publicTraits":"","privateTraits":"","aliases":[],"abilities":[],"relations":[]}';
    }
    if (pipeline === 'grantReview') {
        return includeQuoteIds
            ? '{"items":[{"source":0,"grants":[{"factId":"原编号","npcId":"角色名","sourceType":"ACTOR","quoteIds":["s1"],"quote":"原句"}]}]}'
            : '{"items":[{"source":0,"grants":[{"factId":"原编号","npcId":"角色名","sourceType":"ACTOR","quote":"原句"}]}]}';
    }
    if (pipeline === 'relationReview') {
        return `{"items":[{"source":0,"relations":[{"from":"A","to":"B","kind":"","stance":"","polarity":"${RELATION_POLARITIES.join('|')}","trust":"","addressAs":"","note":"","evidence":"原文完整句","factId":""}]}]}`;
    }
    const factSample = {
        id: 'a',
        category: FACT_CATEGORIES.join('|'),
        content: '事实短句',
        ...(includeQuoteIds ? { quoteIds: ['s1'] } : {}),
        ...(!compact ? { quote: '正文逐字原句' } : {}),
        entities: [],
        keywords: [],
        isSecret: false,
        supersedesFactId: null,
    };
    const grantSample = {
        npcId: '真名',
        factId: 'a',
        sourceType: GRANT_SOURCE_TYPES.join('|'),
        ...(includeQuoteIds ? { quoteIds: ['s1'] } : {}),
        quote: '正文逐字原句',
    };
    const item = {
        ...(pipeline === 'backfill' ? { source: 0, participants: [] } : { present: [], earlierPresent: [], userPresent: [] }),
        trackedNpcs: [],
        storyTime: '',
        location: '',
        aliases: {},
        facts: [factSample],
        grants: [grantSample],
    };
    if (!compact && pipeline !== 'inlineLight') {
        item.profilePatches = [{ npc: '真名', identity: '', affiliation: '', role: '', selfTitle: '', appearance: '', status: '', publicTraits: '', privateTraits: '', quote: '原句' }];
        item.relations = [{ from: 'A', to: 'B', kind: '', stance: '', polarity: RELATION_POLARITIES.join('|'), trust: '', addressAs: '', note: '', evidence: '', factId: 'a' }];
        item.commitments = [{ action: COMMITMENT_ACTIONS.join('|'), id: '', content: '', knowers: [], withNpcs: [], quote: '', factId: 'a' }];
        if (allowBeliefs && (pipeline === 'inline' || pipeline === 'silent')) {
            item.beliefs = [{ npcId: 'A', targetNpcId: 'B', factId: 'a', stance: BELIEF_STANCES.join('|'), evidence: '原句' }];
        }
    }
    return JSON.stringify(pipeline === 'backfill' ? { items: [item] } : item);
}

/**
 * Safeguard custom user prompts: if a custom prompt omits the JSON output contract
 * entirely (no "facts" or "grants" structural marker), append the canonical schema
 * contract so upgrades never silently drop required fields.
 */
export function ensurePromptHasSchemaContract(promptText, pipeline, options = {}) {
    const text = String(promptText || '').trim();
    if (!text) return text;
    if (pipeline === 'grantReview') {
        return /"grants"/.test(text) ? text : `${text}\n严格输出 JSON：${renderPipelineSchema('grantReview', options)}`;
    }
    if (pipeline === 'relationReview') {
        return /"relations"/.test(text) ? text : `${text}\n严格输出 JSON：${renderPipelineSchema('relationReview', options)}`;
    }
    if (pipeline === 'loreProfile') {
        return /"publicTraits"/.test(text) ? text : `${text}\n严格输出 JSON：${renderPipelineSchema('loreProfile', options)}`;
    }
    if (/"facts"/.test(text) && /"grants"/.test(text)) return text;
    return `${text}\n严格输出 JSON：${renderPipelineSchema(pipeline, options)}`;
}

export function auditSchemaConsistency() {
    const issues = [];
    for (const [section, defs] of Object.entries(EXTRACTION_SCHEMA_FIELDS)) {
        const seen = new Set();
        for (const d of defs) {
            if (seen.has(d.key)) issues.push(`duplicate field ${section}.${d.key}`);
            seen.add(d.key);
            for (const p of d.pipelines) {
                if (!EXTRACTION_PIPELINES.includes(p)) issues.push(`unknown pipeline ${p} on ${section}.${d.key}`);
            }
        }
    }
    // Check core shared fields are present in all primary extraction pipelines
    for (const p of ['inline', 'silent', 'backfill']) {
        const fKeys = new Set(fieldsForPipeline('fact', p).map(d => d.key));
        for (const req of ['id', 'category', 'content', 'entities', 'keywords', 'isSecret', 'supersedesFactId', 'importance', 'focalEntities', 'secondaryEntities']) {
            if (!fKeys.has(req)) issues.push(`pipeline ${p} missing fact.${req}`);
        }
        const gKeys = new Set(fieldsForPipeline('grant', p).map(d => d.key));
        for (const req of ['npcId', 'factId', 'sourceType', 'quote', 'sourceNpc', 'distortedContent', 'noticedCue', 'basisFactIds']) {
            if (!gKeys.has(req)) issues.push(`pipeline ${p} missing grant.${req}`);
        }
    }
    return { ok: issues.length === 0, issues };
}
