import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
    CHRONICLE_SCHEMA_VERSION,
    CHRONICLE_OPEN_TAG,
    CHRONICLE_CLOSE_TAG,
    DEFAULT_CHRONICLE_SETTINGS,
    MAX_CHRONICLE_RECALL_COUNT,
    MIN_CHRONICLE_RECALL_COUNT,
    MIN_KEEP_RECENT_RAW_FLOORS,
    MAX_KEEP_RECENT_RAW_FLOORS,
    DEFAULT_CHRONICLE_PROMPT_RULES,
    formatChronicleCodeIndex,
    chroniclePlainText,
    normalizeFloorChronicle,
    buildCombinedChronicleInstruction,
    buildStandaloneChronicleMessages,
    parseChronicleOutput,
    filterChronicleForPerspective,
    selectFloorChroniclesForRecall,
    formatChronicleInjectionBlock,
    exportPublicChroniclesForWorldbook,
    clearChronicleRecallCache
} from '../floor_chronicles.js';
import { extractJsonPayload } from '../model_json.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

function makeChronicle(floor, {
    storyTime = '',
    location = '',
    overview = '',
    publicText = '',
    privateSegments = [],
    source = 'combined',
    sourceStamp = '',
    swipeId = 0,
    manualEdited = false,
    updatedAt = 1700000000000 + floor * 1000
} = {}) {
    const segments = [];
    if (publicText) {
        segments.push({ visibility: 'public', participants: [], factIds: [], text: publicText });
    }
    for (const priv of privateSegments) {
        segments.push({
            visibility: 'private',
            participants: priv.participants || [],
            factIds: priv.factIds || [],
            text: priv.text
        });
    }
    return normalizeFloorChronicle({
        floor,
        storyTime,
        location,
        overview,
        segments,
        source,
        sourceStamp,
        swipeId,
        manualEdited,
        updatedAt
    });
}

function makeMockGraph({
    npcs = [],
    facts = [],
    events = [],
    grants = [],
    chronicles = [],
    graphVersion = 1
} = {}) {
    const graph = {
        graphVersion,
        npcs: new Map(),
        entities: new Map(),
        facts: new Map(),
        factsByFloor: new Map(),
        events: new Map(),
        messagePresence: new Map(),
        knowledgeEdges: new Map(),
        floorSummaries: new Map(),
        resolveNpcId(name) {
            const clean = String(name || '').trim();
            if (!clean) return '';
            if (this.npcs.has(clean)) return clean;
            const lower = clean.toLowerCase();
            for (const [id, npc] of this.npcs) {
                if (id.toLowerCase() === lower || String(npc.name || '').toLowerCase() === lower) return id;
                if (Array.isArray(npc.aliases) && npc.aliases.some(a => String(a).toLowerCase() === lower)) return id;
            }
            return clean;
        },
        resolveFactRef(ref) {
            const s = String(ref || '').trim();
            if (this.facts.has(s)) return this.facts.get(s);
            for (const f of this.facts.values()) {
                if (f.shortId === s) return f;
            }
            return null;
        },
        _evidenceAt(npcId, factId, cutoff = Infinity) {
            const fact = this.facts.get(factId);
            if (!fact || fact.sourceDeleted || fact.authorRevoked?.includes(npcId)) return null;
            const edge = this.knowledgeEdges.get(npcId)?.get(factId);
            if (!edge) return null;
            if (edge.forgotten || edge.confidence === 0) return null;
            if (Number.isFinite(cutoff) && Number.isFinite(edge.learnedAtMsg) && edge.learnedAtMsg > cutoff) return null;
            return edge;
        }
    };

    for (const npc of npcs) {
        graph.npcs.set(npc.id, {
            id: npc.id,
            name: npc.name || npc.id,
            aliases: npc.aliases || []
        });
    }
    for (const f of facts) {
        const fact = {
            id: f.id,
            shortId: f.shortId || f.id,
            messageId: f.floor ?? f.messageId ?? 0,
            content: f.content || '',
            entities: f.entities || [],
            isSecret: Boolean(f.isSecret),
            subtle: Boolean(f.subtle),
            requiresAbilities: f.requiresAbilities || [],
            authorRevoked: f.authorRevoked || []
        };
        graph.facts.set(fact.id, fact);
        if (!graph.factsByFloor.has(fact.messageId)) graph.factsByFloor.set(fact.messageId, new Set());
        graph.factsByFloor.get(fact.messageId).add(fact.id);
        for (const ent of fact.entities) {
            if (!graph.entities.has(ent)) graph.entities.set(ent, new Set());
            graph.entities.get(ent).add(fact.id);
        }
    }
    for (const ev of events) {
        graph.events.set(ev.id || `ev_${ev.floor}`, {
            id: ev.id || `ev_${ev.floor}`,
            messageId: ev.floor,
            participants: ev.participants || []
        });
    }
    for (const g of grants) {
        const npcId = graph.resolveNpcId(g.npcId);
        if (!graph.knowledgeEdges.has(npcId)) graph.knowledgeEdges.set(npcId, new Map());
        graph.knowledgeEdges.get(npcId).set(g.factId, {
            factId: g.factId,
            sourceType: g.sourceType || 'WITNESS',
            learnedAtMsg: g.learnedAtMsg ?? 0,
            confidence: g.confidence ?? 1.0,
            forgotten: Boolean(g.forgotten)
        });
    }
    for (const ch of chronicles) {
        graph.floorSummaries.set(ch.floor, ch);
    }
    return graph;
}

// ==================== 1. Constants & Schema ====================

test('constants and DEFAULT_CHRONICLE_SETTINGS match Haro v4.0 contract', () => {
    assert.equal(CHRONICLE_SCHEMA_VERSION, 1);
    assert.equal(CHRONICLE_OPEN_TAG, '<haro_chronicle>');
    assert.equal(CHRONICLE_CLOSE_TAG, '</haro_chronicle>');
    assert.equal(MAX_CHRONICLE_RECALL_COUNT, 30);
    assert.equal(MIN_CHRONICLE_RECALL_COUNT, 1);
    assert.equal(MIN_KEEP_RECENT_RAW_FLOORS, 2);
    assert.equal(MAX_KEEP_RECENT_RAW_FLOORS, 50);

    assert.ok(Object.isFrozen(DEFAULT_CHRONICLE_SETTINGS));
    assert.deepEqual(DEFAULT_CHRONICLE_SETTINGS, {
        enabled: true,
        writeMode: 'combined',
        keepRecentRawFloors: 5,
        recallMaxCount: 10,
        recallMaxChars: 16000,
        targetMinChars: 350,
        recentBridgeCount: 1,
        llmRerank: false,
        autoRetryMissing: true
    });

    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /故事历法/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /物品归属/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /身体状态/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /谁看见什么/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /玩家/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /80–180 字/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /180–\{\{targetMinChars\}\} 字/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /严禁为凑字数脑补心理/);
    assert.match(DEFAULT_CHRONICLE_PROMPT_RULES, /开放收尾/);
    assert.doesNotMatch(DEFAULT_CHRONICLE_PROMPT_RULES, /不低于\s*500\s*字|500–800\s*字/);
    assert.ok(DEFAULT_CHRONICLE_PROMPT_RULES.includes(CHRONICLE_OPEN_TAG));
    assert.ok(DEFAULT_CHRONICLE_PROMPT_RULES.includes(CHRONICLE_CLOSE_TAG));
    assert.ok(DEFAULT_CHRONICLE_PROMPT_RULES.includes('---public---'));
    assert.ok(DEFAULT_CHRONICLE_PROMPT_RULES.includes('---private | participants:'));
});

// ==================== 2. CodeIndex, PlainText & Normalization ====================

test('formatChronicleCodeIndex, normalizeFloorChronicle and chroniclePlainText', () => {
    assert.equal(formatChronicleCodeIndex(0), 'H0000');
    assert.equal(formatChronicleCodeIndex(7), 'H0007');
    assert.equal(formatChronicleCodeIndex(42), 'H0042');
    assert.equal(formatChronicleCodeIndex(1234), 'H1234');
    assert.equal(formatChronicleCodeIndex(10500), 'H10500');
    assert.equal(formatChronicleCodeIndex(-3), 'H0000');

    assert.equal(normalizeFloorChronicle(null), null);
    assert.equal(normalizeFloorChronicle('not-an-object'), null);

    const rec = normalizeFloorChronicle({
        segments: [
            { visibility: 'public', text: '10月14日下午，林知夏在城南书局与掌柜核对古籍清单。随后二人约定次日再访。' },
            { visibility: 'private', participants: ['林知夏', '顾言', '林知夏'], factIds: ['f12', 'f13', 'f12'], text: '林知夏趁机将密信塞入袖口暗袋。' }
        ],
        manualEdited: true
    }, { floor: 12, storyTime: '10月14日 14:00—14:20', location: '城南书局', sourceStamp: '100:abcd', swipeId: 2, source: 'relay' });

    assert.equal(rec.floor, 12);
    assert.equal(rec.codeIndex, 'H0012');
    assert.equal(rec.sourceStamp, '100:abcd');
    assert.equal(rec.swipeId, 2);
    assert.equal(rec.storyTime, '10月14日 14:00—14:20');
    assert.equal(rec.location, '城南书局');
    assert.equal(rec.manualEdited, true);
    assert.equal(rec.source, 'relay');
    assert.equal(rec.segments.length, 2);
    assert.equal(rec.segments[0].id, 'seg_1');
    assert.equal(rec.segments[1].id, 'seg_2');
    assert.deepEqual(rec.segments[1].participants, ['林知夏', '顾言']);
    assert.deepEqual(rec.segments[1].factIds, ['f12', 'f13']);
    assert.equal(rec.totalChars, rec.segments[0].text.length + rec.segments[1].text.length);
    assert.ok(rec.overview.length > 0 && rec.overview.length <= 30, `auto overview should be <=30 chars, got ${rec.overview.length}: ${rec.overview}`);

    const fullPlain = chroniclePlainText(rec, { includePrivate: true });
    const pubPlain = chroniclePlainText(rec, { includePrivate: false });
    assert.ok(fullPlain.includes('核对古籍清单'));
    assert.ok(fullPlain.includes('密信塞入袖口暗袋'));
    assert.ok(pubPlain.includes('核对古籍清单'));
    assert.ok(!pubPlain.includes('密信塞入袖口暗袋'));
});

// ==================== 3. Prompt Builders ====================

test('buildCombinedChronicleInstruction and buildStandaloneChronicleMessages', () => {
    const combinedDefault = buildCombinedChronicleInstruction();
    assert.ok(combinedDefault.includes(CHRONICLE_OPEN_TAG));
    assert.ok(combinedDefault.includes(CHRONICLE_CLOSE_TAG));
    assert.ok(combinedDefault.includes('180–350 字'));
    assert.ok(combinedDefault.includes('不超过 455 字'));
    assert.ok(!/不低于\s*500\s*字|500–800\s*字/.test(combinedDefault));

    const combinedCustom = buildCombinedChronicleInstruction('自定义极简风格，着重人物神态与道具流向。', { targetMinChars: 650 });
    assert.ok(combinedCustom.includes('自定义极简风格'));
    assert.ok(combinedCustom.includes('650'));
    assert.ok(combinedCustom.includes(CHRONICLE_OPEN_TAG), 'auto-appends XML protocol if custom rules omitted it');

    const standalone = buildStandaloneChronicleMessages({
        floor: 9,
        prose: '暮色沉沉，林知夏推开旧钟表店的木门，与顾言交接了铜钥匙。',
        userText: '我把铜钥匙放上柜台，问他昨晚是否见过黑衣人。',
        storyTime: '10月16日 18:10—18:30',
        location: '旧钟表店',
        participants: ['林知夏', '顾言'],
        facts: [
            { id: 'fact_1', shortId: 'f21', content: '林知夏在旧钟表店交接铜钥匙', isSecret: false },
            { id: 'fact_2', shortId: 'f22', content: '顾言私下将暗门地图夹入账本', isSecret: true }
        ],
        targetMinChars: 550
    });
    assert.equal(typeof standalone.systemPrompt, 'string');
    assert.equal(typeof standalone.prompt, 'string');
    assert.ok(standalone.systemPrompt.includes(CHRONICLE_OPEN_TAG));
    assert.ok(standalone.systemPrompt.includes('550'));
    assert.ok(standalone.prompt.includes('#9 (H0009)'));
    assert.ok(standalone.prompt.includes('10月16日 18:10—18:30'));
    assert.ok(standalone.prompt.includes('旧钟表店'));
    assert.ok(standalone.prompt.includes('林知夏、顾言'));
    assert.ok(standalone.prompt.includes('[f21] (公开)'));
    assert.ok(standalone.prompt.includes('[f22] (私密/受控)'));
    assert.ok(standalone.prompt.includes('PREVIOUS_USER_INPUT'));
    assert.ok(standalone.prompt.includes('我把铜钥匙放上柜台'));
    assert.ok(standalone.prompt.includes('旧钟表店的木门'));
});

// ==================== 4. parseChronicleOutput ====================

test('parseChronicleOutput separates graph JSON and multi-segment chronicle cleanly', () => {
    const raw = [
        '```json',
        '{"present":["林知夏","顾言"],"storyTime":"10月14日 14:00","location":"城南书局","facts":[{"id":"f12","content":"林知夏藏起密信","isSecret":true}],"grants":[]}',
        '```',
        '<haro_chronicle>',
        'overview: 城南书局核对账目与暗藏密信',
        '---public---',
        '10月14日14:00至14:20，林知夏与顾言在城南书局大堂翻阅旧账本，讨论货款去向并约定明日午后复核。',
        '---private | participants: 林知夏、顾言 | facts：f12，f13---',
        '趁掌柜去后院沏茶，林知夏迅速将密封蜡笺塞进顾言衣袖，低声嘱咐切勿声张。',
        '</haro_chronicle>'
    ].join('\n');

    const res = parseChronicleOutput(raw, {
        floor: 4,
        storyTime: '10月14日 14:00—14:20',
        location: '城南书局',
        sourceStamp: 'stamp_4',
        swipeId: 1
    });

    assert.equal(res.hasTag, true);
    assert.equal(res.truncated, false);
    assert.equal(res.warning, '');
    const parsedGraph = extractJsonPayload(res.graphText);
    assert.deepEqual(parsedGraph.present, ['林知夏', '顾言']);
    assert.equal(parsedGraph.facts[0].id, 'f12');

    assert.ok(res.chronicle);
    assert.equal(res.chronicle.floor, 4);
    assert.equal(res.chronicle.codeIndex, 'H0004');
    assert.equal(res.chronicle.overview, '城南书局核对账目与暗藏密信');
    assert.equal(res.chronicle.segments.length, 2);
    assert.equal(res.chronicle.segments[0].visibility, 'public');
    assert.equal(res.chronicle.segments[1].visibility, 'private');
    assert.deepEqual(res.chronicle.segments[1].participants, ['林知夏', '顾言']);
    assert.deepEqual(res.chronicle.segments[1].factIds, ['f12', 'f13']);
});

test('parseChronicleOutput protects graph JSON 100% on truncated <haro_chronicle> tail', () => {
    const jsonPart = '{"present":["林知夏"],"facts":[{"id":"f1","content":"林知夏抵达码头"}],"grants":[]}';
    const longBody = '10月15日清晨六点，林知夏独自来到旧码头三号仓库外，向守门老伯打听昨晚货船停靠时间，并记下了船号与搬运工的口头答复。随后她沿着石阶走到江边查看系缆桩上的新鲜摩擦痕迹';
    const truncatedLong = `${jsonPart}\n<haro_chronicle>\noverview: 清晨赴旧码头查访货船\n---public---\n${longBody}</haro_chr`;

    const resLong = parseChronicleOutput(truncatedLong, { floor: 7 });
    assert.equal(resLong.hasTag, true);
    assert.equal(resLong.truncated, true);
    assert.ok(resLong.warning.includes('truncated'));
    assert.deepEqual(JSON.parse(resLong.graphText), JSON.parse(jsonPart));
    assert.ok(resLong.chronicle, 'substantive truncated body (>=40 chars) should be recovered');
    assert.equal(resLong.chronicle.segments.length, 1);
    assert.ok(!resLong.chronicle.segments[0].text.includes('</haro_chr'), 'partial closing tag fragment stripped');

    const truncatedShort = `${jsonPart}\n<haro_chronicle>\noverview: 截断\n---public---\n太短了只有十几个字`;
    const resShort = parseChronicleOutput(truncatedShort, { floor: 8 });
    assert.equal(resShort.hasTag, true);
    assert.equal(resShort.truncated, true);
    assert.equal(resShort.chronicle, null, 'unusable short truncated chronicle (<40 chars) returns null');
    assert.deepEqual(JSON.parse(resShort.graphText), JSON.parse(jsonPart), 'graph JSON remains 100% intact even when chronicle is null');
});

test('parseChronicleOutput handles missing headers, JSON fallback, thinking tags, and malformed inputs', () => {
    // 1. Missing ---public--- header and omitted overview -> auto-derived <=30 chars
    const bareBody = '<haro_chronicle>\n深夜雨势渐大，二人躲入破庙生火烤衣，并清点了随身携带的干粮与火折子。天亮后打算绕行山道。\n</haro_chronicle>';
    const r1 = parseChronicleOutput(bareBody, { floor: 2 });
    assert.equal(r1.hasTag, true);
    assert.equal(r1.truncated, false);
    assert.equal(r1.chronicle.segments.length, 1);
    assert.equal(r1.chronicle.segments[0].visibility, 'public');
    assert.ok(r1.chronicle.overview.length > 0 && r1.chronicle.overview.length <= 30);

    // 2. JSON fallback inside <haro_chronicle>
    const jsonInside = '{"facts":[]}\n<haro_chronicle>\n{"overview":"酒馆密谈","public":"两人在一楼点酒寒暄。","private":[{"participants":["Alice Smith","Bob Jones"],"facts":["f9"],"text":"两人在包厢低声交换接头暗号。"}]}\n</haro_chronicle>';
    const r2 = parseChronicleOutput(jsonInside, { floor: 3 });
    assert.equal(r2.hasTag, true);
    assert.equal(r2.chronicle.overview, '酒馆密谈');
    assert.equal(r2.chronicle.segments.length, 2);
    assert.deepEqual(r2.chronicle.segments[1].participants, ['Alice Smith', 'Bob Jones']);
    assert.deepEqual(r2.chronicle.segments[1].factIds, ['f9']);

    // 3. Thinking block mentioning <haro_chronicle> should not hijack real block
    const withThink = '<think>我需要输出 <haro_chronicle> 格式的纪要</think>\n{"facts":[]}\n<haro_chronicle>\noverview: 正文真实纪要\n---public---\n这是思考块之后的真实纪要正文内容，完整记录了本楼全部互动与结果。\n</haro_chronicle>';
    const r3 = parseChronicleOutput(withThink, { floor: 5 });
    assert.equal(r3.hasTag, true);
    assert.equal(r3.truncated, false);
    assert.equal(r3.chronicle.overview, '正文真实纪要');
    assert.ok(extractJsonPayload(r3.graphText));

    // 4. Missing tag
    const rNoTag = parseChronicleOutput('{"present":["林知夏"],"facts":[]}');
    assert.equal(rNoTag.hasTag, false);
    assert.equal(rNoTag.chronicle, null);
    assert.equal(rNoTag.graphText, '{"present":["林知夏"],"facts":[]}');

    // 5. Malformed inputs never crash
    for (const bad of [null, undefined, 123, {}, '<haro_chronicle></haro_chronicle>', '<haro_chronicle>   </haro_chronicle>']) {
        const res = parseChronicleOutput(bad, { floor: 1 });
        assert.equal(typeof res.graphText, 'string');
        assert.equal(res.chronicle, null);
    }
});

// ==================== 5. filterChronicleForPerspective (Zero-Spoiler) ====================

test('filterChronicleForPerspective enforces zero-spoiler isolation across single, scene, alias, cutoff, and forgotten edges', () => {
    const graph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏', aliases: ['小夏'] },
            { id: '顾言', name: '顾言', aliases: ['阿言'] },
            { id: '沈墨', name: '沈墨', aliases: [] }
        ],
        facts: [
            { id: 'fact_pub', shortId: 'f10', floor: 5, content: '众人在前厅用茶', isSecret: false },
            { id: 'fact_sec', shortId: 'f11', floor: 5, content: '林知夏暗中藏起蓝玉印', isSecret: true }
        ],
        grants: [
            { npcId: '林知夏', factId: 'fact_sec', sourceType: 'ACTOR', learnedAtMsg: 5, confidence: 1.0 },
            // 顾言 learns fact_sec later at floor 9
            { npcId: '顾言', factId: 'fact_sec', sourceType: 'HEARSAY', learnedAtMsg: 9, confidence: 0.9 }
        ]
    });

    const record = makeChronicle(5, {
        overview: '前厅茶叙',
        publicText: '众人在前厅喝茶闲谈，气氛平和。',
        privateSegments: [
            { participants: ['小夏'], factIds: ['f11'], text: '林知夏趁机把蓝玉印塞进暗格。' }
        ]
    });

    // Unrestricted: sees both
    const allView = filterChronicleForPerspective(record, graph);
    assert.equal(allView.visibleSegments.length, 2);
    assert.equal(allView.hiddenPrivateCount, 0);
    assert.ok(allView.text.includes('蓝玉印'));

    // Participant (via alias resolution 小夏 -> 林知夏): sees both
    const summerView = filterChronicleForPerspective(record, graph, { activeId: '林知夏', cutoff: 6 });
    assert.equal(summerView.visibleSegments.length, 2);
    assert.equal(summerView.hiddenPrivateCount, 0);
    assert.ok(summerView.text.includes('蓝玉印'));
    assert.ok(summerView.factIdsCovered.includes('fact_sec'));
    assert.ok(summerView.factIdsCovered.includes('fact_pub'));

    // Outsider 沈墨: public ONLY, zero spoiler
    const outsiderView = filterChronicleForPerspective(record, graph, { activeId: '沈墨', cutoff: 20 });
    assert.equal(outsiderView.visibleSegments.length, 1);
    assert.equal(outsiderView.hiddenPrivateCount, 1);
    assert.ok(outsiderView.text.includes('前厅喝茶'));
    assert.ok(!outsiderView.text.includes('蓝玉印'));
    assert.ok(!outsiderView.factIdsCovered.includes('fact_sec'));

    // 顾言 BEFORE floor 9 (cutoff=7): does NOT know f11 yet -> hidden!
    const guBefore = filterChronicleForPerspective(record, graph, { activeId: '顾言', cutoff: 7 });
    assert.equal(guBefore.hiddenPrivateCount, 1);
    assert.ok(!guBefore.text.includes('蓝玉印'));

    // 顾言 AT/AFTER floor 9 (cutoff=10): epistemic grant unlocks private segment!
    const guAfter = filterChronicleForPerspective(record, graph, { activeId: '顾言', cutoff: 10 });
    assert.equal(guAfter.hiddenPrivateCount, 0);
    assert.ok(guAfter.text.includes('蓝玉印'));

    // Scene mode: audience [沈墨, 顾言] at cutoff=10 -> allowed because 顾言 knows
    const sceneKnown = filterChronicleForPerspective(record, graph, {
        isSceneMode: true,
        sceneAudience: ['沈墨', '顾言'],
        cutoff: 10
    });
    assert.equal(sceneKnown.hiddenPrivateCount, 0);
    assert.ok(sceneKnown.text.includes('蓝玉印'));

    // Scene mode: audience [沈墨, 顾言] at cutoff=7 -> hidden because neither knows yet
    const sceneUnknown = filterChronicleForPerspective(record, graph, {
        isSceneMode: true,
        sceneAudience: ['沈墨', '顾言'],
        cutoff: 7
    });
    assert.equal(sceneUnknown.hiddenPrivateCount, 1);
    assert.ok(!sceneUnknown.text.includes('蓝玉印'));

    // Forgotten edge revokes access even for original participant!
    graph.knowledgeEdges.get('林知夏').set('fact_sec', {
        factId: 'fact_sec',
        sourceType: 'ACTOR',
        learnedAtMsg: 5,
        confidence: 0,
        forgotten: true
    });
    const summerForgot = filterChronicleForPerspective(record, graph, { activeId: '林知夏', cutoff: 12 });
    assert.equal(summerForgot.hiddenPrivateCount, 1);
    assert.ok(!summerForgot.text.includes('蓝玉印'));

    // All-private floor MUST NOT leak overview to unauthorized viewer
    const allPrivateRecord = makeChronicle(6, {
        overview: '林知夏密室销毁真遗嘱',
        privateSegments: [
            { participants: ['林知夏'], factIds: ['f11'], text: '林知夏在密室中亲手烧毁了真遗嘱。' }
        ]
    });
    const outsiderAllPriv = filterChronicleForPerspective(allPrivateRecord, graph, { activeId: '沈墨', cutoff: 20 });
    assert.equal(outsiderAllPriv.text, '');
    assert.equal(outsiderAllPriv.overview, '');
    assert.equal(outsiderAllPriv.visibleSegments.length, 0);
    assert.equal(outsiderAllPriv.hiddenPrivateCount, 1);
    assert.deepEqual(outsiderAllPriv.factIdsCovered, []);
});

test('filterChronicleForPerspective integrates seamlessly with real LongTermEpistemicGraph._evidenceAt', async () => {
    const graph = new LongTermEpistemicGraph(null);
    await graph.ingestEvent({
        event: {
            id: 'ev_3',
            messageId: 3,
            participants: ['林知夏', '沈墨']
        },
        facts: [
            { id: 'f_pub_3', content: '林知夏与沈墨在茶楼商谈', isSecret: false },
            { id: 'f_sec_3', content: '林知夏私下记下金库密码', isSecret: true }
        ],
        epistemicGrants: [
            { npcId: '林知夏', factId: 'f_sec_3', sourceType: 'ACTOR', learnedAtMsg: 3 }
        ]
    });

    const rec = makeChronicle(3, {
        overview: '茶楼会谈',
        publicText: '林知夏与沈墨在茶楼二层雅座商谈铺面租约。',
        privateSegments: [
            { participants: ['林知夏'], factIds: ['f_sec_3'], text: '林知夏趁机将金库密码背了下来。' }
        ]
    });

    assert.equal(filterChronicleForPerspective(rec, graph, { activeId: '林知夏', cutoff: 10 }).hiddenPrivateCount, 0);
    assert.equal(filterChronicleForPerspective(rec, graph, { activeId: '沈墨', cutoff: 10 }).hiddenPrivateCount, 1);

    // After telling 沈墨 at floor 8
    graph.grantKnowledge({ npcId: '沈墨', factId: 'f_sec_3', sourceType: 'HEARSAY', sourceNpc: '林知夏', learnedAtMsg: 8 });
    assert.equal(filterChronicleForPerspective(rec, graph, { activeId: '沈墨', cutoff: 7 }).hiddenPrivateCount, 1);
    assert.equal(filterChronicleForPerspective(rec, graph, { activeId: '沈墨', cutoff: 8 }).hiddenPrivateCount, 0);

    // After forgetting at floor 9
    graph.forgetKnowledge('沈墨', 'f_sec_3', 9);
    assert.equal(filterChronicleForPerspective(rec, graph, { activeId: '沈墨', cutoff: 10 }).hiddenPrivateCount, 1);
});

// ==================== 6. selectFloorChroniclesForRecall ====================

test('selectFloorChroniclesForRecall: direct pass-through (below_threshold_all), cutoff, visibleFullFloors, and whole-item maxChars', () => {
    clearChronicleRecallCache();
    const chronicles = [
        makeChronicle(1, { overview: '一楼开场', publicText: '第一楼剧情记录内容完整呈现，无任何删节。' }),
        makeChronicle(2, { overview: '二楼书局', publicText: '第二楼剧情记录内容完整呈现，无任何删节。' }),
        makeChronicle(3, { overview: '三楼码头', publicText: '第三楼剧情记录内容完整呈现，无任何删节。' }),
        makeChronicle(4, { overview: '四楼近窗', publicText: '第四楼在可见原楼中，应被跳过。' }),
        makeChronicle(6, { overview: '六楼未来', publicText: '第六楼超出 cutoff，应被跳过。' })
    ];
    const graph = makeMockGraph({ chronicles });

    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '随便聊聊',
        visibleFullFloors: new Set([4]),
        cutoff: 5,
        maxCount: 6,
        maxChars: 5000
    });

    assert.equal(res.belowThreshold, true);
    assert.equal(res.totalEligible, 3);
    assert.deepEqual(res.selected.map(s => s.floor), [1, 2, 3]);
    assert.ok(res.selected.every(s => s.reason === 'below_threshold_all'));
    assert.deepEqual([...res.expandedFloors], [1, 2, 3]);

    // Tight maxChars must drop whole items, never slice mid-sentence!
    const singleLen = chronicles[2].segments[0].text.length;
    const tightRes = selectFloorChroniclesForRecall(graph, {
        visibleFullFloors: new Set([4]),
        cutoff: 5,
        maxCount: 6,
        maxChars: singleLen * 2 + 5
    });
    assert.equal(tightRes.selected.length, 2);
    assert.deepEqual(tightRes.selected.map(s => s.floor), [2, 3], 'keeps newest whole items within tight maxChars, sorted chronologically');
    for (const item of tightRes.selected) {
        const orig = graph.floorSummaries.get(item.floor).segments[0].text;
        assert.equal(item.text, orig, 'never slices chronicle mid-sentence');
    }
});

test('selectFloorChroniclesForRecall: BM25F field weights (overview > location > text), alias entity overlap, recency prior, & graphRecallScore expansion', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 12; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `日常第${i}幕茶馆闲谈`,
            location: '普通街道',
            publicText: `第${i}楼日常琐事记录，大家聊了些无关紧要的天气和饮食，没有任何特殊线索出现。`
        }));
    }
    // Floor 2: matches query term "钟楼" ONLY in text
    chronicles[1] = makeChronicle(2, {
        overview: '雨夜归途',
        location: '城西长街',
        publicText: '晚间走过远处旧钟楼的台阶时顺手扶了路人一把，随后各自散去回家休息。'
    });
    // Floor 5: matches query term "钟楼" in location
    chronicles[4] = makeChronicle(5, {
        overview: '雨夜归途',
        location: '钟楼',
        publicText: '晚间走过远处石阶时顺手扶了路人一把，随后各自散去回家休息。'
    });
    // Floor 8: matches query term "钟楼" in overview
    chronicles[7] = makeChronicle(8, {
        overview: '钟楼密约',
        location: '城西长街',
        publicText: '晚间走过远处石阶时顺手扶了路人一把，随后各自散去回家休息。'
    });
    // Floor 10: ZERO lexical match with "钟楼", but strong graphRecallScore via factScoreByFloor
    chronicles[9] = makeChronicle(10, {
        overview: '高塔顶层敲钟仪式',
        location: '尖顶塔楼',
        publicText: '午夜钟声响起时，守夜人打开了石室机关，取出尘封多年的羊皮卷轴。'
    });
    // Floor 3 & Floor 11: identical content mentioning canonical NPC 陆九渊 to verify alias matching + mild recency prior
    chronicles[2] = makeChronicle(3, {
        overview: '陆九渊旧巷会晤',
        location: '青石巷',
        publicText: '陆九渊留下了一枚刻字铜牌后匆匆离去。'
    });
    chronicles[10] = makeChronicle(11, {
        overview: '陆九渊旧巷会晤',
        location: '青石巷',
        publicText: '陆九渊留下了一枚刻字铜牌后匆匆离去。'
    });

    const graph = makeMockGraph({
        npcs: [{ id: '陆九渊', name: '陆九渊', aliases: ['九叔'] }],
        chronicles
    });
    const factScoreByFloor = new Map([[10, 0.85]]);

    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '钟楼',
        maxCount: 4,
        recentBridgeCount: 0,
        factScoreByFloor
    });

    assert.equal(res.belowThreshold, false);
    assert.deepEqual(res.selected.map(s => s.floor), [2, 5, 8, 10], 'selected sorted chronologically ascending');

    const byFloor = new Map(res.selected.map(s => [s.floor, s]));
    assert.ok(byFloor.get(8).breakdown.bm25Score > byFloor.get(5).breakdown.bm25Score, 'overview weight (2.2) beats location weight (1.5)');
    assert.ok(byFloor.get(5).breakdown.bm25Score > byFloor.get(2).breakdown.bm25Score, 'location weight (1.5) beats body text weight (1.0)');
    assert.equal(byFloor.get(10).reason, 'graph_fact_expansion');
    assert.ok(byFloor.get(10).score >= 0.75, 'Small-to-Big graphRecallScore lifts semantic floor with zero lexical overlap');

    // Alias query "九叔" resolves via graph.npcs to canonical "陆九渊" without duplicated recall_tags; newer floor 11 gets higher recencyMult
    const aliasRes = selectFloorChroniclesForRecall(graph, {
        queryText: '九叔留下的东西',
        maxCount: 2,
        recentBridgeCount: 0
    });
    assert.deepEqual(aliasRes.selected.map(s => s.floor), [3, 11]);
    const c3 = aliasRes.candidates.find(c => c.floor === 3);
    const c11 = aliasRes.candidates.find(c => c.floor === 11);
    assert.ok(c11.breakdown.recencyMult > c3.breakdown.recencyMult, 'mild recency prior gently favors newer floor');
    assert.ok(c3.breakdown.recencyMult >= 0.88 && c11.breakdown.recencyMult <= 1.0);
});

test('selectFloorChroniclesForRecall: D4 Name-Only Coincidence Ceiling caps high-freq name-only hits at <= 0.28', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    // 16 floors, 14 of them mention high-frequency protagonist 林知夏 (df/N = 14/16 = 0.875 > 0.25)
    for (let i = 1; i <= 16; i++) {
        chronicles.push(makeChronicle(i, {
            overview: i <= 14 ? `林知夏日常闲聊第${i}回` : `路人甲乙集市巡游第${i}回`,
            location: i <= 14 ? '林知夏书房' : '北门集市',
            publicText: i <= 14
                ? `林知夏今天在院子里修剪花草，林知夏泡了一壶清茶，林知夏翻看诗集，没有发生任何案件或冲突。`
                : `集市上商贩叫卖声此起彼伏，行人来去匆匆，一切如常。`
        }));
    }
    // Floor 9: real event match with 青铜罗盘 & 暗巷
    chronicles[8] = makeChronicle(9, {
        overview: '林知夏暗巷夺回青铜罗盘',
        location: '城东暗巷',
        publicText: '林知夏追至城东暗巷尽头，从黑衣贼人手中夺回失窃的青铜罗盘，并发现罗盘底座刻有陌生徽记。'
    });

    const graph = makeMockGraph({
        npcs: [{ id: '林知夏', name: '林知夏', aliases: ['小夏'] }],
        facts: [
            { id: 'f_compass', floor: 9, content: '林知夏在暗巷夺回青铜罗盘', entities: ['林知夏', '青铜罗盘'] }
        ],
        chronicles
    });

    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '林知夏在暗巷里夺回青铜罗盘的事',
        maxCount: 3
    });

    const candByFloor = new Map(res.candidates.map(c => [c.floor, c]));
    const mundane = candByFloor.get(1);
    const eventHit = candByFloor.get(9);

    assert.ok(eventHit, 'real event floor must be in candidates');
    assert.ok(res.expandedFloors.has(9), 'real event floor must be selected');
    assert.ok(mundane, 'high-freq name-only floor appears in candidates');
    assert.equal(mundane.breakdown.d4Capped, true, 'D4 flag triggered on high-freq name-only coincidence');
    assert.ok(mundane.score <= 0.28, `D4 must cap score <= 0.28, got ${mundane.score}`);
    assert.ok(eventHit.score > 0.50, `real event floor should score strongly, got ${eventHit.score}`);
});

test('selectFloorChroniclesForRecall: ARC Rare-Entity Continuation Boost (+0.12) boosts sibling floor once', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    // N = 20 floors so df = 2 gives df/N = 0.10 <= 0.15 (rare entity!)
    for (let i = 1; i <= 20; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `城内巡查记录第${i}幕`,
            location: '巡防营',
            publicText: `第${i}楼卫兵例行换班与点卯记录，城门出入平稳无异常事件发生。`
        }));
    }
    // Floor 4: Seed floor carrying TWO rare entities (星辰怀表 & 紫檀匣) + strong BM25 match on 拍卖会/失窃
    chronicles[3] = makeChronicle(4, {
        overview: '黑市拍卖会星辰怀表失窃案',
        location: '地下拍卖行',
        publicText: '地下黑市拍卖会中途骤然熄灯，装在紫檀匣中的星辰怀表在众目睽睽之下不翼而飞，现场留下半截断绳。'
    });
    // Floor 14: Sibling floor sharing BOTH rare entities via graph facts ONLY (no direct BM25 overlap -> preArcScore < 0.35!)
    chronicles[13] = makeChronicle(14, {
        overview: '老当铺旧档核查',
        location: '南城当铺',
        publicText: '掌柜翻出三年前的泛黄典当存根，登记了一件编号零七的珍贵质押物件与赎回期限。'
    });

    const graph = makeMockGraph({
        facts: [
            { id: 'f_arc_1', floor: 4, content: '黑市拍卖会星辰怀表失窃', entities: ['星辰怀表', '紫檀匣'] },
            { id: 'f_arc_2', floor: 14, content: '当铺账本记录旧物典当史', entities: ['星辰怀表', '紫檀匣'] }
        ],
        chronicles
    });

    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '黑市拍卖会失窃的星辰怀表与紫檀匣来历',
        maxCount: 5
    });

    const cand4 = res.candidates.find(c => c.floor === 4);
    const cand14 = res.candidates.find(c => c.floor === 14);
    assert.ok(cand4 && cand4.score >= 0.35, `seed floor 4 should score >= 0.35, got ${cand4?.score}`);
    assert.equal(cand4.breakdown.arcBoost, 0, 'sole seed floor does not boost itself');
    assert.ok(cand14, 'sibling floor 14 should be scored');
    assert.equal(cand14.breakdown.arcBoost, 0.12, 'sibling floor sharing rare entities receives +0.12 ARC boost ONCE');
    assert.ok(res.expandedFloors.has(4) && res.expandedFloors.has(14), 'both seed and sibling floors recalled');
});

test('selectFloorChroniclesForRecall: MMR Soft Dedup (0.78x on jaccard >= 0.55) promotes diverse chronicles', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 10; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `平凡记录第${i}段`,
            location: '无事街',
            publicText: `第${i}楼没有任何相关线索，只是普通的过场描写。`
        }));
    }
    // Floor 3 and Floor 4: near-identical chronicles (jaccard >> 0.55)
    const dupText = '林知夏与顾言在城南铁匠铺仔细检查了玄铁断剑上的铭文，确认断剑属于十年前北境守军遗物，并向铁匠打听了锻造工艺。';
    chronicles[2] = makeChronicle(3, {
        overview: '铁匠铺查验玄铁断剑铭文',
        location: '城南铁匠铺',
        publicText: dupText
    });
    chronicles[3] = makeChronicle(4, {
        overview: '铁匠铺查验玄铁断剑铭文',
        location: '城南铁匠铺',
        publicText: dupText + '二人约定明日再来。'
    });
    // Floor 7: distinct chronicle with strong relevance (just slightly below Floor 3 pre-MMR, well above 0.78 * Floor 3!)
    chronicles[6] = makeChronicle(7, {
        overview: '藏书阁核对玄铁断剑铭文与军械档案',
        location: '皇家藏书阁',
        publicText: '林知夏在皇家藏书阁翻阅北境军械档案，比对玄铁断剑铭文与失踪将领名录，揭开十年前北境遗物失落的真相。'
    });

    const graph = makeMockGraph({ chronicles });
    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '铁匠铺查验玄铁断剑铭文与北境遗物军械档案',
        maxCount: 2,
        recentBridgeCount: 0
    });

    assert.equal(res.selected.length, 2);
    const cand3 = res.candidates.find(c => c.floor === 3);
    assert.equal(cand3.breakdown.mmrDecayed, true, 'near-duplicate floor 3 receives MMR soft decay');
    assert.ok(Math.abs(cand3.effectiveScore - cand3.score * 0.78) < 0.001, 'effectiveScore decayed by exact 0.78x');
    assert.deepEqual(res.selected.map(s => s.floor), [4, 7], 'diverse floor 7 selected ahead of decayed duplicate floor 3, sorted chronologically');
});

test('selectFloorChroniclesForRecall: zero-spoiler side-channel check & maxCount clamping [1, 30]', () => {
    clearChronicleRecallCache();
    const scenes = [
        '城南古书铺修补宋版残卷并发现夹层批注',
        '北门马市甄选西域骏马并谈妥押运草料价格',
        '东湖画舫听琴辨音并截获传递水路的密笺',
        '西山古寺清理碑林青苔并抄录前朝遗刻',
        '南港码头清点丝绸与茶叶木箱完成例行交接',
        '旧钟表店检修西洋摆钟并核对齿轮编号',
        '城西药庐熬制寒毒解药并记录药材配比',
        '官道驿站更换快马并打听北疆军报动向',
        '城东铁匠铺淬炼玄铁短刃并试斩精钢盾牌',
        '酒楼雅间宴请盐商并套问漕运关卡暗税',
        '典当行赎回祖传翡翠扳指并追查抵押人',
        '织造坊验收云锦贡品并排查染料掺假案',
        '城隍庙夜市观灯猜谜并偶遇失散旧友',
        '画院临摹山河舆图并补全缺失的河道标记',
        '演武场切磋长枪招式并指点新兵步法站位',
        '船坞修补漏水龙骨并采购桐油与麻绳材料',
        '钱庄兑换银票并核验大额汇兑密押印章',
        '茶园采摘明前新茶并商议秋收收购契约',
        '戏园后台探班名角并打听府尹家宴宾客',
        '刑部档案库调阅十年前悬案卷宗与证词',
        '城北粮仓巡查防潮通风并清点陈米库存',
        '玉雕作坊雕刻寿礼摆件并检查玉石裂纹',
        '河畔渡口搭救落水船童并询问上游水情',
        '学堂旁听策论辩难并结识寒门举子林生',
        '花圃嫁接稀有寒梅并赠送盆景与邻里',
        '石桥修缮栏杆石狮并验收工部拨款账目',
        '镖局点验押镖车队并规划绕行山匪路线',
        '染坊晾晒靛青布匹并解决污水排渠纠纷',
        '炭行囤积过冬银霜炭并平抑坊间炭价',
        '观星台校准浑天仪并记录冬至星象异动',
        '城南瓷窑烧制青花瓷瓶并检视釉面成色',
        '西市香料铺盘点西域沉香并核对海关路引',
        '府衙鼓楼检修更鼓木架并安排值夜轮班',
        '城东水车坊疏通渠口淤泥并测量灌溉水位',
        '北郊猎场校准牛角长弓并统计秋狝箭靶'
    ];
    const chronicles = scenes.map((desc, idx) => makeChronicle(idx + 1, {
        overview: desc.slice(0, 14),
        location: `地点${idx + 1}`,
        publicText: `第${idx + 1}楼详细经过：${desc}，在场众人核实细节后各自散去。`
    }));
    chronicles[4] = makeChronicle(5, {
        overview: '港口普通交接',
        location: '南港码头',
        publicText: '工人们按时清点了丝绸与茶叶木箱。',
        privateSegments: [
            { participants: ['林知夏'], factIds: ['f_hidden'], text: '林知夏在密舱发现了走私军火暗账与幕后黑手代号赤鸦。' }
        ]
    });

    const graph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏' },
            { id: '沈墨', name: '沈墨' }
        ],
        facts: [
            { id: 'f_hidden', floor: 5, content: '林知夏发现幕后黑手代号赤鸦', entities: ['赤鸦'], isSecret: true }
        ],
        grants: [
            { npcId: '林知夏', factId: 'f_hidden', sourceType: 'ACTOR', learnedAtMsg: 5 }
        ],
        chronicles
    });

    // Unauthorized viewer 沈墨 querying the secret entity "赤鸦" must NOT match floor 5!
    const outsiderRes = selectFloorChroniclesForRecall(graph, {
        queryText: '赤鸦走私军火暗账',
        activeId: '沈墨',
        maxCount: 3
    });
    assert.ok(!outsiderRes.expandedFloors.has(5), 'secret segment and secret fact entity never leak into recall for unauthorized viewer');

    // Authorized viewer 林知夏 querying "赤鸦" DOES recall floor 5 with private text!
    const insiderRes = selectFloorChroniclesForRecall(graph, {
        queryText: '赤鸦走私军火暗账',
        activeId: '林知夏',
        maxCount: 3
    });
    assert.ok(insiderRes.expandedFloors.has(5));
    assert.ok(insiderRes.selected.find(s => s.floor === 5).text.includes('赤鸦'));

    // Clamp maxCount to [1, 30] across 35 distinct eligible floors scored via factScoreByFloor
    const allScores = new Map();
    for (let fl = 1; fl <= 35; fl++) allScores.set(fl, 0.75);
    const clampedHigh = selectFloorChroniclesForRecall(graph, {
        queryText: '回顾全案线索',
        factScoreByFloor: allScores,
        maxCount: 99,
        maxChars: 100000
    });
    assert.equal(clampedHigh.belowThreshold, false);
    assert.equal(clampedHigh.selected.length, 30);
    const clampedLow = selectFloorChroniclesForRecall(graph, {
        queryText: '回顾全案线索',
        factScoreByFloor: allScores,
        maxCount: -5
    });
    assert.equal(clampedLow.selected.length, 1);
});

test('selectFloorChroniclesForRecall: 1,200-floor corpus scores in < 10ms with bounded LRU cache', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    const locs = ['城南书局', '北门集市', '东湖画舫', '西山古寺', '南港码头', '旧钟表店'];
    for (let i = 1; i <= 1200; i++) {
        const loc = locs[i % locs.length];
        chronicles.push(makeChronicle(i, {
            storyTime: `第${Math.ceil(i / 5)}日`,
            location: loc,
            overview: `第${i}回在${loc}推进主线调查`,
            publicText: `第${i}楼剧情详述：林知夏与顾言在${loc}核对线索、整理物证并询问目击商贩，记录下各方供词、物品去向与后续碰头约定。`.repeat(5)
        }));
    }
    chronicles[419] = makeChronicle(420, {
        storyTime: '第84日 深夜',
        location: '观星台遗迹',
        overview: '观星台破译翡翠星盘密文',
        publicText: '深夜暴雨中，林知夏登上观星台遗迹顶部，利用铜镜折射月光破译了翡翠星盘背面镌刻的古篆密文，揭开了地宫入口坐标。'.repeat(4)
    });

    const graph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏' },
            { id: '顾言', name: '顾言' }
        ],
        facts: [
            { id: 'f_420', floor: 420, content: '破译翡翠星盘古篆密文', entities: ['林知夏', '翡翠星盘'] }
        ],
        chronicles,
        graphVersion: 100
    });

    // Warm up corpus cache
    const warm = selectFloorChroniclesForRecall(graph, {
        queryText: '观星台翡翠星盘地宫坐标',
        maxCount: 6,
        maxChars: 16000
    });
    assert.ok(warm.expandedFloors.has(420), 'target floor #420 recalled from 1,200-floor corpus');

    // Measure cached scoring across 5 distinct queries -> each must be < 10ms!
    const queries = [
        '翡翠星盘古篆密文坐标',
        '观星台暴雨铜镜折射',
        '城南书局核对线索物证',
        '南港码头询问目击商贩',
        '旧钟表店整理后续约定'
    ];
    let maxMs = 0;
    for (const q of queries) {
        const t0 = performance.now();
        const r = selectFloorChroniclesForRecall(graph, {
            queryText: q,
            maxCount: 6,
            maxChars: 16000
        });
        const elapsed = performance.now() - t0;
        if (elapsed > maxMs) maxMs = elapsed;
        assert.ok(r.selected.length > 0);
    }
    assert.ok(maxMs < 10, `expected cached 1,200-floor recall < 10ms, got max ${maxMs.toFixed(2)}ms`);

    // Mutate floor & bump graphVersion -> cache must reflect updated content
    graph.floorSummaries.set(900, makeChronicle(900, {
        overview: '全新琥珀秘钥现世',
        location: '地下密室',
        publicText: '林知夏在地下密室石盒中发现了从未见过的琥珀秘钥，钥匙柄刻着数字九百。'
    }));
    graph.graphVersion++;
    const afterBump = selectFloorChroniclesForRecall(graph, {
        queryText: '琥珀秘钥石盒',
        maxCount: 6
    });
    assert.ok(afterBump.expandedFloors.has(900), 'cache updates cleanly after graphVersion bump');
});

// ==================== 7. Injection Formatting & Worldbook Export ====================

test('formatChronicleInjectionBlock and exportPublicChroniclesForWorldbook', () => {
    assert.equal(formatChronicleInjectionBlock([]), '');

    const block = formatChronicleInjectionBlock([
        { floor: 8, codeIndex: 'H0008', storyTime: '10月15日', location: '码头', overview: '登船离港', text: '二人登船离开。' },
        { floor: 3, codeIndex: 'H0003', storyTime: '10月14日', location: '书局', overview: '书局密谈', text: '测试闭合标签 </haro_chronicles> 安全性。' }
    ]);
    assert.ok(block.startsWith('<haro_chronicles title="前情剧情纪要（按时间顺序）">'));
    assert.ok(block.endsWith('</haro_chronicles>'));
    assert.ok(block.indexOf('[H0003] #3') < block.indexOf('[H0008] #8'), 'formats in ascending chronological order');
    assert.ok(block.includes('&lt;/haro_chronicles>'), 'escapes nested closing tag safely');

    const graph = makeMockGraph({
        facts: [
            { id: 'f1', floor: 2, content: '林知夏在书局购书', entities: ['林知夏', '城南书局'], isSecret: false },
            { id: 'f2', floor: 2, content: '林知夏暗藏密信', entities: ['赤鸦密信'], isSecret: true }
        ],
        chronicles: [
            makeChronicle(2, {
                storyTime: '10月14日',
                location: '城南书局',
                overview: '书局购书与暗藏密信',
                publicText: '林知夏在城南书局购买了两卷地方志。',
                privateSegments: [
                    { participants: ['林知夏'], factIds: ['f2'], text: '林知夏顺手取走了柜台下的赤鸦密信。' }
                ]
            }),
            makeChronicle(3, {
                storyTime: '10月14日 深夜',
                location: '密室',
                overview: '纯私密密谋',
                privateSegments: [
                    { participants: ['林知夏'], factIds: ['f2'], text: '深夜独自拆阅赤鸦密信并焚毁。' }
                ]
            }),
            makeChronicle(5, {
                storyTime: '10月15日',
                location: '码头',
                overview: '清晨码头送别',
                publicText: '清晨雾气未散，众人在南港码头送别商船启航。'
            })
        ]
    });

    const exported = exportPublicChroniclesForWorldbook(graph);
    assert.equal(exported.length, 2, 'all-private floor #3 is skipped in public worldbook export');
    assert.deepEqual(exported.map(e => e.floor), [2, 5]);
    assert.equal(exported[0].codeIndex, 'H0002');
    assert.ok(exported[0].content.includes('购买了两卷地方志'));
    assert.ok(!exported[0].content.includes('赤鸦密信'), 'private segment NEVER exported to worldbook');
    assert.ok(!exported[0].comment.includes('暗藏密信'), 'mixed floor comment derives safe public overview');
    assert.ok(exported[0].key.includes('H0002'));
    assert.ok(exported[0].key.includes('城南书局'));
    assert.ok(!exported[0].key.includes('赤鸦密信'), 'secret fact entity NEVER exported as worldbook key');
});
