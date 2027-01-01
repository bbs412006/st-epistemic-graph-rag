import test from 'node:test';
import assert from 'node:assert/strict';

import {
    DEFAULT_CHRONICLE_SETTINGS,
    MAX_CHRONICLE_RECALL_COUNT,
    DEFAULT_CHRONICLE_PROMPT_RULES,
    normalizeFloorChronicle,
    buildCombinedChronicleInstruction,
    buildStandaloneChronicleMessages,
    selectFloorChroniclesForRecall,
    applyChronicleRerankSelection,
    clearChronicleRecallCache
} from '../floor_chronicles.js';
import {
    DEFAULT_FLOOR_CHRONICLE_RULES,
    PROMPT_DEFINITIONS
} from '../prompt_registry.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';

function makeChronicle(floor, {
    storyTime = '',
    location = '',
    overview = '',
    publicText = '',
    privateSegments = [],
    source = 'combined'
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
        updatedAt: 1700000000000 + floor * 1000
    });
}

function makeMockGraph({
    npcs = [],
    facts = [],
    events = [],
    grants = [],
    commitments = [],
    chronicles = [],
    messagePresence = [],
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
        commitments: new Map(),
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
    for (const [fl, list] of messagePresence) {
        graph.messagePresence.set(fl, list);
    }
    for (const g of grants) {
        const npcId = graph.resolveNpcId(g.npcId);
        if (!graph.knowledgeEdges.has(npcId)) graph.knowledgeEdges.set(npcId, new Map());
        graph.knowledgeEdges.get(npcId).set(g.factId, {
            factId: g.factId,
            sourceType: g.sourceType || 'WITNESS',
            learnedAtMsg: g.learnedAtMsg ?? 0,
            confidence: g.confidence ?? 1.0,
            forgotten: Boolean(g.forgotten),
            distortedContent: g.distortedContent || ''
        });
    }
    for (const c of commitments) {
        graph.commitments.set(c.id, {
            status: 'open',
            knowers: [],
            withNpcs: [],
            triggerItems: [],
            ...c
        });
    }
    for (const ch of chronicles) {
        graph.floorSummaries.set(ch.floor, ch);
    }
    return graph;
}

// ==================== 1. Slim & De-Fluff Prompt Rules ====================

test('1. Slim & de-fluff prompt rules remove forced 500-char floor, apply adaptive tiers & hardCap, and sync prompt_registry.js', () => {
    assert.equal(MAX_CHRONICLE_RECALL_COUNT, 30);
    assert.equal(DEFAULT_CHRONICLE_SETTINGS.recallMaxCount, 10);
    assert.equal(DEFAULT_CHRONICLE_SETTINGS.targetMinChars, 350);
    assert.equal(DEFAULT_CHRONICLE_SETTINGS.recentBridgeCount, 1);
    assert.equal(DEFAULT_CHRONICLE_SETTINGS.llmRerank, false);

    const forbiddenPaddingRe = /不低于\s*500\s*字|不少于\s*500\s*字|500–800\s*字/;
    assert.doesNotMatch(DEFAULT_CHRONICLE_PROMPT_RULES, forbiddenPaddingRe);
    assert.doesNotMatch(DEFAULT_FLOOR_CHRONICLE_RULES, forbiddenPaddingRe);

    for (const rules of [DEFAULT_CHRONICLE_PROMPT_RULES, DEFAULT_FLOOR_CHRONICLE_RULES]) {
        assert.match(rules, /80–180\s*字/);
        assert.match(rules, /180–\{\{targetMinChars\}\}\s*字/);
        assert.match(rules, /去修辞/);
        assert.match(rules, /去环境氛围渲染/);
        assert.match(rules, /去外貌神态描写/);
        assert.match(rules, /去心理揣测/);
        assert.match(rules, /开放收尾/);
        assert.match(rules, /最后一个实发动作即止/);
        assert.match(rules, /严禁总结升华或过度解读/);
        assert.match(rules, /故事历法/);
        assert.match(rules, /物品归属/);
        assert.match(rules, /身体状态/);
        assert.match(rules, /玩家/);
        assert.match(rules, /overview/);
        assert.match(rules, /---public---/);
        assert.match(rules, /---private \| participants:/);
    }

    const def = PROMPT_DEFINITIONS.find(d => d.key === 'floorChronicle');
    assert.ok(def);
    assert.deepEqual([...def.placeholders], ['{{targetMinChars}}']);
    assert.equal(def.defaultTemplate, DEFAULT_FLOOR_CHRONICLE_RULES);
    assert.match(def.description, /开放收尾/);

    // Default combined & standalone builders (350 -> hardCap 455)
    const combinedDefault = buildCombinedChronicleInstruction();
    assert.doesNotMatch(combinedDefault, forbiddenPaddingRe);
    assert.ok(combinedDefault.includes('180–350 字'));
    assert.ok(combinedDefault.includes('不超过 455 字'));

    const standaloneDefault = buildStandaloneChronicleMessages({ floor: 5, prose: '两人交接了账本。' });
    assert.doesNotMatch(standaloneDefault.systemPrompt, forbiddenPaddingRe);
    assert.ok(standaloneDefault.systemPrompt.includes('180–350 字'));
    assert.ok(standaloneDefault.systemPrompt.includes('不超过 455 字'));

    // Clamping low (50 -> 150, hardCap = max(250, 195) = 250) and high (2000 -> 1000, hardCap = min(1200, 1300) = 1200)
    const lowClamp = buildCombinedChronicleInstruction('', { targetMinChars: 50 });
    assert.ok(lowClamp.includes('150 字'), 'clamps targetMinChars lower bound to 150');
    assert.ok(lowClamp.includes('不超过 250 字'), 'computes hardCap = 250 for 150');
    assert.ok(!lowClamp.includes('180–150'), 'never renders inverted 180–150 range');

    const highClamp = buildCombinedChronicleInstruction('', { targetMinChars: 2000 });
    assert.ok(highClamp.includes('180–1000 字'), 'clamps targetMinChars upper bound to 1000');
    assert.ok(highClamp.includes('不超过 1200 字'), 'clamps hardCap to 1200');

    // Custom targetChars = 600 -> hardCap = 780 even when DEFAULT_FLOOR_CHRONICLE_RULES is passed as customRules
    const custom600 = buildCombinedChronicleInstruction(DEFAULT_FLOOR_CHRONICLE_RULES, { targetMinChars: 600 });
    assert.ok(custom600.includes('180–600 字'));
    assert.ok(custom600.includes('不超过 780 字'));
    assert.ok(!custom600.includes('不超过 455 字'));
});

// ==================== 2. Query Weight Bug Fix + Paragraph-IDF + locationHint ====================

test('2. extractWeightedQuery fix: querySegments prevents 0.85 overwrite, paragraph-IDF favors later unique paragraphs, locationHint respects chitchat', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 14; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `例行记录第${i}回`,
            location: '南城街口',
            publicText: `第${i}楼日常巡街记事，商贩照常出摊，无异常线索发生。`
        }));
    }
    // Floor 3 matches ONLY currentText ("青铜罗盘" / "暗巷夺回")
    chronicles[2] = makeChronicle(3, {
        overview: '城东暗巷夺回青铜罗盘',
        location: '城东暗巷',
        publicText: '午夜追入城东暗巷尽头，从黑衣贼人手里夺回了失窃的青铜罗盘。'
    });
    // Floor 6 matches ONLY recentTexts early paragraph ("白玉印章" / "典当行")
    chronicles[5] = makeChronicle(6, {
        overview: '典当行赎回白玉印章',
        location: '城西典当行',
        publicText: '上午在城西典当行赎回了遗失多年的白玉印章，并登记了收据。'
    });
    // Floor 9 matches ONLY recentTexts later paragraph ("翡翠星盘" / "观星台")
    chronicles[8] = makeChronicle(9, {
        overview: '观星台破译翡翠星盘',
        location: '观星台',
        publicText: '深夜登上观星台顶层，借月光破译了翡翠星盘背面的坐标密文。'
    });
    // Floor 11 is at location entity "旧钟表店"
    chronicles[10] = makeChronicle(11, {
        overview: '旧钟表店检修齿轮',
        location: '旧钟表店',
        publicText: '下午来到旧钟表店修补摆钟发条，顺便询问了近期的陌生访客。'
    });

    const graph = makeMockGraph({
        facts: [
            { id: 'f_loc11', floor: 11, content: '在旧钟表店检修齿轮', entities: ['旧钟表店'] }
        ],
        chronicles
    });

    const currentText = '暗巷夺回青铜罗盘的经过';
    const recentParagraphs = [
        '早些时候顺口提了城西典当行赎回白玉印章的事情。',
        '后来重点排查了深夜观星台破译翡翠星盘坐标密文的线索。'
    ].join('\n\n');

    // Pass BOTH concatenated queryText AND querySegments (the exact pattern that triggered the 0.85 bug!)
    const res = selectFloorChroniclesForRecall(graph, {
        queryText: `${recentParagraphs}\n${currentText}`,
        querySegments: { currentText, recentTexts: [recentParagraphs] },
        maxCount: 4,
        recentBridgeCount: 0
    });

    const byFloor = new Map(res.candidates.map(c => [c.floor, c]));
    const scCurrent = byFloor.get(3)?.score || 0;
    const scRecentLate = byFloor.get(9)?.score || 0;
    const scRecentEarly = byFloor.get(6)?.score || 0;

    assert.ok(scCurrent > scRecentLate * 1.4, `currentText floor (#3=${scCurrent}) must decisively beat recentTexts floor (#9=${scRecentLate}) without 0.85 overwrite`);
    assert.ok(scRecentLate > scRecentEarly, `later recent paragraph (#9=${scRecentLate}) must outscore earlier paragraph (#6=${scRecentEarly})`);
    assert.equal(res.meta.coreferenceBoosted, false);

    // locationHint boosts 旧钟表店 on non-chitchat query, but NOT on pure chitchat!
    const withLoc = selectFloorChroniclesForRecall(graph, {
        queryText: '查问陌生访客线索',
        locationHint: '旧钟表店',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const withoutLoc = selectFloorChroniclesForRecall(graph, {
        queryText: '查问陌生访客线索',
        locationHint: '',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const sc11With = withLoc.candidates.find(c => c.floor === 11)?.breakdown.entityScore || 0;
    const sc11Without = withoutLoc.candidates.find(c => c.floor === 11)?.breakdown.entityScore || 0;
    assert.ok(sc11With > sc11Without, `non-chitchat locationHint must add entityScore (${sc11With} > ${sc11Without})`);

    const chitchatLoc = selectFloorChroniclesForRecall(graph, {
        queryText: '哈哈好的谢谢晚安',
        locationHint: '旧钟表店',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.equal(chitchatLoc.candidates.find(c => c.floor === 11)?.breakdown.entityScore || 0, 0, 'locationHint suppressed on chitchat');
});

// ==================== 3. Coreference / Follow-Up Boost ====================

test('3. Chinese coreference cues boost recentTexts turn weights (0.78/0.48 vs 0.45/0.25) when currentEntities is empty', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 15; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `普通值班第${i}回`,
            location: '北门岗亭',
            publicText: `第${i}楼日常值班交接，未发生特殊情况。`
        }));
    }
    chronicles[4] = makeChronicle(5, {
        overview: '沈砚书地下拍卖行失窃琥珀印',
        location: '地下拍卖行',
        publicText: '沈砚书在地下拍卖行发现琥珀印被掉包，当场封锁出口展开排查。'
    });
    chronicles[7] = makeChronicle(8, {
        overview: '老码头盐船查验暗舱',
        location: '老码头',
        publicText: '巡检队登上老码头盐船核查货单，发现暗舱藏有走私银锭。'
    });

    const graph = makeMockGraph({
        npcs: [{ id: '沈砚书', name: '沈砚书' }],
        facts: [
            { id: 'f_5', floor: 5, content: '沈砚书排查琥珀印失窃案', entities: ['沈砚书', '琥珀印'] }
        ],
        chronicles
    });

    const recentTurns = [
        '早先我们盘查过老码头盐船暗舱的走私银锭。',
        '刚才沈砚书提到地下拍卖行的琥珀印被掉包了。'
    ];

    const corefRes = selectFloorChroniclesForRecall(graph, {
        querySegments: { currentText: '那件事后来查出来怎么样了？有下落吗？', recentTexts: recentTurns },
        maxCount: 4,
        recentBridgeCount: 0
    });
    const normalRes = selectFloorChroniclesForRecall(graph, {
        querySegments: { currentText: '今天换条路线去西市逛逛吧', recentTexts: recentTurns },
        maxCount: 4,
        recentBridgeCount: 0
    });

    assert.equal(corefRes.meta.coreferenceBoosted, true);
    assert.equal(normalRes.meta.coreferenceBoosted, false);
    assert.ok(corefRes.expandedFloors.has(5), 'coreference follow-up recalls referenced recent floor #5');

    const sc5Coref = corefRes.candidates.find(c => c.floor === 5)?.score || 0;
    const sc5Normal = normalRes.candidates.find(c => c.floor === 5)?.score || 0;
    const sc8Coref = corefRes.candidates.find(c => c.floor === 8)?.score || 0;
    const sc8Normal = normalRes.candidates.find(c => c.floor === 8)?.score || 0;
    assert.ok(sc5Coref > sc5Normal, `latest recent turn boosted by coreference (${sc5Coref} > ${sc5Normal})`);
    assert.ok(sc8Coref > sc8Normal, `previous recent turn boosted by coreference (${sc8Coref} > ${sc8Normal})`);
    assert.ok(sc5Coref > sc8Coref, `latest recent turn (0.78) outscores previous recent turn (0.48)`);

    // If currentText explicitly mentions an entity, coreferenceBoosted stays false
    const withCurrentEnt = selectFloorChroniclesForRecall(graph, {
        querySegments: { currentText: '沈砚书那件事后来怎么样了？', recentTexts: recentTurns },
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.equal(withCurrentEnt.meta.coreferenceBoosted, false);
});

// ==================== 4. Focal vs Prose-Mention Entity Strength + Entity/BM25 Orthogonality ====================

test('4. Focal entity strength (1.0) outscores prose-only mention (0.45) and entity/BM25 stay orthogonal', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 14; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `日常记录第${i}幕`,
            location: '市集',
            publicText: `第${i}楼集市采买果蔬与布匹，无任何特殊事件。`
        }));
    }
    const sharedProse = '在城南书局翻查古籍名录时提到了顾言与旧案卷宗的关联，随后各自离去。';
    // Floor 4: 顾言 is a FOCAL participant (in event.participants -> strength 1.0)
    chronicles[3] = makeChronicle(4, {
        overview: '书局核查古籍名录',
        location: '城南书局',
        publicText: sharedProse
    });
    // Floor 5: identical prose, 顾言 ONLY mentioned in prose text (NOT participant/fact/presence -> strength 0.45)
    chronicles[4] = makeChronicle(5, {
        overview: '书局核查古籍名录',
        location: '城南书局',
        publicText: sharedProse
    });
    // Floor 10: mundane floor repeating high-freq 林知夏 ONLY (zero non-entity event terms)
    for (let fl = 1; fl <= 12; fl++) {
        if (fl !== 4 && fl !== 5) {
            chronicles[fl - 1] = makeChronicle(fl, {
                overview: `林知夏日常第${fl}幕`,
                location: '院落',
                publicText: `林知夏在院中修剪枝叶，林知夏泡茶歇息，林知夏看云发呆。`
            });
        }
    }

    const graph = makeMockGraph({
        npcs: [
            { id: '顾言', name: '顾言' },
            { id: '林知夏', name: '林知夏' }
        ],
        events: [
            { id: 'ev_4', floor: 4, participants: ['顾言'] }
        ],
        chronicles
    });

    const focalRes = selectFloorChroniclesForRecall(graph, {
        queryText: '顾言在书局核查古籍名录的事',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const c4 = focalRes.candidates.find(c => c.floor === 4);
    const c5 = focalRes.candidates.find(c => c.floor === 5);
    assert.ok(c4 && c5);
    assert.ok(c4.breakdown.entityScore > c5.breakdown.entityScore, `focal strength 1.0 (#4=${c4.breakdown.entityScore}) > prose mention 0.45 (#5=${c5.breakdown.entityScore})`);
    assert.ok(c4.score > c5.score, 'focal floor ranks higher despite being slightly older than mention-only floor #5');

    // Orthogonality check: query has high-freq entity "林知夏" + event term "古籍名录"
    // Mundane floor #1 repeating "林知夏" 3 times must get bm25Score === 0 because entity spans are masked from BM25!
    const orthoRes = selectFloorChroniclesForRecall(graph, {
        queryText: '林知夏翻查古籍名录',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const mundane1 = orthoRes.candidates.find(c => c.floor === 1);
    assert.ok(mundane1);
    assert.equal(mundane1.breakdown.bm25Score, 0, 'entity spans masked from BM25 -> mundane name-only floor has bm25Score === 0');
    assert.equal(mundane1.breakdown.d4Capped, true);
    assert.ok(mundane1.score <= 0.28);

    // Entity-only query fallback: querying ONLY an entity ("顾言") still works cleanly!
    const entOnlyRes = selectFloorChroniclesForRecall(graph, {
        queryText: '顾言',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(entOnlyRes.expandedFloors.has(4), 'entity-only query still recalls focal floor #4');
});

// ==================== 5. Corpus-Level Rare CJK Morpheme Fallback ====================

test('5. Rare CJK morpheme fallback catches zero-word-overlap Chinese compounds while gating 1-char noise & chitchat', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 20; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `城防巡视第${i}轮`,
            location: '南门城墙',
            publicText: `第${i}楼卫兵巡视城墙与城门通道，登记往来商队车马，一切平稳正常。`
        }));
    }
    // Floor 6: uses "解毒", "药膏", "瓷瓶" — ZERO exact wordSegmenter token overlap with query "毒药瓶"!
    chronicles[5] = makeChronicle(6, {
        overview: '后堂炼制解毒药膏',
        location: '医馆配药房',
        publicText: '老大夫连夜熬制解毒药膏，分装进青釉瓷瓶后锁入柜底。'
    });
    // Floor 12: contains ONLY 1 rare char ('瓷') and zero other lexical/entity/graph overlap -> MUST BE GATED OUT!
    chronicles[11] = makeChronicle(12, {
        overview: '茶室换新茶具',
        location: '南门城墙',
        publicText: '侍女搬来一套素白瓷盏，随后照例清扫庭院廊下。'
    });
    // Floor 15: contains 1 rare char ('毒') PLUS matching entity 沈墨 -> passes 1-hit + entity gate!
    chronicles[14] = makeChronicle(15, {
        overview: '沈墨查验旧伤',
        location: '医馆前厅',
        publicText: '沈墨撩起袖口让大夫查看手臂残留的寒毒淤痕。'
    });

    const graph = makeMockGraph({
        npcs: [{ id: '沈墨', name: '沈墨' }],
        events: [{ id: 'ev_15', floor: 15, participants: ['沈墨'] }],
        chronicles
    });

    // Pure morpheme query ("瓷器毒药"): zero exact word matches; 3 rare chars ('瓷','毒','药') hit floor 6, while floor 12 hits ONLY 1 rare char ('瓷')!
    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '那件瓷器毒药放在哪了',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const c6 = res.candidates.find(c => c.floor === 6);
    const c12 = res.candidates.find(c => c.floor === 12);
    assert.ok(c6, 'floor #6 recalled via rare CJK morpheme fallback');
    assert.ok(c6.breakdown.rareCharBoost > 0, `floor #6 receives rareCharBoost (${c6.breakdown.rareCharBoost})`);
    assert.ok(c6.breakdown.rareCharBoost <= 2.6, 'rareCharBoost bounded <= 2.6');
    assert.ok(res.expandedFloors.has(6));
    assert.ok(res.meta.rareCharHits >= 1);
    assert.equal(c12?.breakdown?.rareCharBoost || 0, 0, 'lone rare char on floor #12 with zero other signal is strictly gated out');
    assert.ok(!res.expandedFloors.has(12));

    // Single rare char + entity anchor passes the gate!
    const anchorRes = selectFloorChroniclesForRecall(graph, {
        queryText: '沈墨的毒药',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const c15 = anchorRes.candidates.find(c => c.floor === 15);
    assert.ok(c15 && c15.breakdown.rareCharBoost > 0, '1 rare char + entityScore > 0 passes gate on floor #15');

    // Chitchat disables rare char fallback completely
    const chitRes = selectFloorChroniclesForRecall(graph, {
        queryText: '哈哈好的谢谢晚安',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.equal(chitRes.meta.rareCharHits, 0);
});

// ==================== 6. Positive PMI 2–3 Char CJK Collocation Boost ====================

test('6. Corpus-level Positive PMI discovers recurring 2-3 char CJK collocations and lifts cohesive phrases over scattered distractors', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 22; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `城内巡逻第${i}回`,
            location: '长街',
            publicText: `第${i}楼日常坊间巡逻与商铺走访记录，无特别事件。`
        }));
    }
    // Recurring OOV 3-char CJK collocation "噬魂铃" on floors 4 and 11 (df = 2, high positive PMI!)
    chronicles[3] = makeChronicle(4, {
        overview: '古墓石室初见噬魂铃',
        location: '荒山石室',
        publicText: '一行人在荒山石室祭坛上发现一枚刻满符文的噬魂铃，摇动时发出低沉嗡鸣。'
    });
    chronicles[10] = makeChronicle(11, {
        overview: '黑市追查噬魂铃买家',
        location: '黑市暗巷',
        publicText: '打探得知有人在黑市暗巷高价求购噬魂铃，疑似与前朝秘术有关。'
    });
    // Floor 16: distractor where characters 噬, 魂, 铃 appear scattered in unrelated words (NOT contiguous collocation!)
    chronicles[15] = makeChronicle(16, {
        overview: '客栈杂谈怪梦',
        location: '城北客栈',
        publicText: '酒客说起野兽噬咬家畜的旧闻，又叹夜半失魂落魄，门外风铃随风乱响。'
    });

    const graph = makeMockGraph({ chronicles });
    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '关于噬魂铃的线索',
        maxCount: 3,
        recentBridgeCount: 0
    });

    const c4 = res.candidates.find(c => c.floor === 4);
    const c11 = res.candidates.find(c => c.floor === 11);
    const c16 = res.candidates.find(c => c.floor === 16);
    assert.ok(c4 && c11);
    assert.ok(res.expandedFloors.has(4) && res.expandedFloors.has(11), 'both floors with recurring PMI collocation recalled');
    assert.ok(c4.score > (c16?.score || 0), `intact PMI collocation (#4=${c4.score}) outscores scattered-char distractor (#16=${c16?.score || 0})`);
    assert.ok(c11.score > (c16?.score || 0), `intact PMI collocation (#11=${c11.score}) outscores scattered-char distractor (#16=${c16?.score || 0})`);
});

// ==================== 7. BM25F Specificity Amplification + High-DF Dampening + Background Saturation ====================

test('7. Long noisy query amplifies direct high-rarity cue and dampens high-DF boilerplate floors', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 20; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `商会例会清点货单账目第${i}次`,
            location: '商会大厅',
            publicText: `众人围坐商会大厅核对货单、清点账目、盘点库存、安排搬运、讨论商路运费与明日行程。`
        }));
    }
    // Floor 7 carries ONE ultra-rare cue ("琥珀秘钥") without repeating boilerplate
    chronicles[6] = makeChronicle(7, {
        overview: '暗室发现琥珀秘钥',
        location: '地下藏宝室',
        publicText: '打开石砖夹层后取出尘封的琥珀秘钥，钥匙柄刻着旧徽记。'
    });

    const graph = makeMockGraph({ chronicles });
    // Long query (>= 8 terms) stuffed with high-DF boilerplate + one rare current-turn cue "琥珀秘钥"
    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '咱们在商会大厅核对货单清点账目盘点库存安排搬运讨论运费和行程时，顺便查一下琥珀秘钥在哪',
        maxCount: 3,
        recentBridgeCount: 0
    });

    assert.ok(res.expandedFloors.has(7), 'rare direct cue floor #7 must be recalled even inside boilerplate-heavy long query');
    const c7 = res.candidates.find(c => c.floor === 7);
    const topMundane = res.candidates.find(c => c.floor !== 7);
    assert.ok(c7.score > (topMundane?.score || 0), `specificity-amplified floor #7 (${c7.score}) beats boilerplate floor (${topMundane?.score})`);
});

// ==================== 8. Conditional Open-Hook Prior (D6) & Epistemic Safety ====================

test('8. Conditional open-hook prior boosts only query-relevant active commitments, merges hookBoostByFloor via Math.max, and isolates secret commitments', async () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 14; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `普通记事第${i}回`,
            location: '长街',
            publicText: `第${i}楼平稳度过，众人各司其职。`
        }));
    }
    chronicles[2] = makeChronicle(3, {
        overview: '茶楼立约',
        location: '城南茶楼',
        publicText: '林知夏与顾言在城南茶楼约定三日后在北港灯塔核对沉船密档。'
    });
    chronicles[5] = makeChronicle(6, {
        overview: '药铺取药',
        location: '济世堂',
        publicText: '林知夏去济世堂取了一副润喉茶包并付清铜钱。',
        privateSegments: [
            { participants: ['林知夏'], factIds: ['f_sec_cmt'], text: '林知夏秘密立誓午夜潜入税关档案室烧毁赤鸦花名册。' }
        ]
    });
    chronicles[8] = makeChronicle(9, {
        overview: '旧约已兑现',
        location: '书院',
        publicText: '林知夏按约定把借来的地方志归还给了书院先生。'
    });

    const graph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏' },
            { id: '顾言', name: '顾言' },
            { id: '沈墨', name: '沈墨' }
        ],
        facts: [
            { id: 'f_pub_cmt', floor: 3, content: '约定三日后在北港灯塔核对沉船密档', entities: ['林知夏', '顾言', '北港灯塔'], isSecret: false },
            { id: 'f_sec_cmt', floor: 6, content: '午夜潜入税关档案室烧毁赤鸦花名册', entities: ['林知夏', '赤鸦花名册'], isSecret: true },
            { id: 'f_done_cmt', floor: 9, content: '归还借来的地方志', entities: ['林知夏', '地方志'], isSecret: false }
        ],
        grants: [
            { npcId: '林知夏', factId: 'f_pub_cmt', sourceType: 'ACTOR', learnedAtMsg: 3 },
            { npcId: '顾言', factId: 'f_pub_cmt', sourceType: 'WITNESS', learnedAtMsg: 3 },
            { npcId: '林知夏', factId: 'f_sec_cmt', sourceType: 'ACTOR', learnedAtMsg: 6 }
        ],
        commitments: [
            {
                id: 'cmt_open',
                content: '三日后在北港灯塔核对沉船密档',
                knowers: ['林知夏', '顾言'],
                withNpcs: ['顾言'],
                triggerLocation: '北港灯塔',
                triggerItems: ['沉船密档'],
                status: 'open',
                createdAtMsg: 3,
                factId: 'f_pub_cmt'
            },
            {
                id: 'cmt_secret',
                content: '午夜潜入税关档案室烧毁赤鸦花名册',
                knowers: ['林知夏'],
                withNpcs: [],
                triggerLocation: '税关档案室',
                triggerItems: ['赤鸦花名册'],
                status: 'open',
                createdAtMsg: 6,
                factId: 'f_sec_cmt'
            },
            {
                id: 'cmt_fulfilled',
                content: '归还地方志给书院先生',
                knowers: ['林知夏'],
                status: 'fulfilled',
                createdAtMsg: 9,
                factId: 'f_done_cmt'
            }
        ],
        chronicles
    });

    // 1. Unrelated query -> ZERO unconditional hook boost!
    const unrelated = selectFloorChroniclesForRecall(graph, {
        queryText: '今晚吃阳春面还是小笼包',
        activeId: '林知夏',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.equal(unrelated.meta.hookBoostedCount, 0, 'unrelated query never triggers unconditional hook boost');

    // 2. Relevant query -> active open commitment boosts floor #3; fulfilled commitment on floor #9 gets 0!
    const relevant = selectFloorChroniclesForRecall(graph, {
        queryText: '北港灯塔的沉船密档与地方志进展',
        activeId: '林知夏',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const c3 = relevant.candidates.find(c => c.floor === 3);
    const c9 = relevant.candidates.find(c => c.floor === 9);
    assert.ok(c3 && c3.breakdown.hookBoost > 0 && c3.breakdown.hookBoost <= 0.25, `relevant open commitment boosts #3 (${c3?.breakdown?.hookBoost})`);
    assert.equal(c9?.breakdown?.hookBoost || 0, 0, 'fulfilled commitment must NOT receive hook boost');
    assert.ok(relevant.meta.hookBoostedCount >= 1);

    // 3. Caller-supplied hookBoostByFloor merges via Math.max and clamps [0, 0.25]
    const mergedHook = selectFloorChroniclesForRecall(graph, {
        queryText: '北港灯塔的沉船密档',
        activeId: '林知夏',
        hookBoostByFloor: new Map([[3, 0.99], [10, 0.18]]),
        maxCount: 5,
        recentBridgeCount: 0
    });
    assert.equal(mergedHook.candidates.find(c => c.floor === 3)?.breakdown.hookBoost, 0.25, 'hookBoost clamped at 0.25');
    assert.equal(mergedHook.candidates.find(c => c.floor === 10)?.breakdown.hookBoost, 0.18, 'caller hook applied to floor #10');

    // 4. Secret commitment epistemic isolation: 林知夏 gets boost, unauthorized 沈墨 gets 0!
    const secretInsider = selectFloorChroniclesForRecall(graph, {
        queryText: '税关档案室的赤鸦花名册',
        activeId: '林知夏',
        maxCount: 4,
        recentBridgeCount: 0
    });
    const secretOutsider = selectFloorChroniclesForRecall(graph, {
        queryText: '税关档案室的赤鸦花名册',
        activeId: '沈墨',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(secretInsider.candidates.find(c => c.floor === 6)?.breakdown.hookBoost > 0, 'authorized viewer receives secret commitment hook boost');
    assert.equal(secretOutsider.candidates.find(c => c.floor === 6)?.breakdown.hookBoost || 0, 0, 'unauthorized viewer NEVER receives secret commitment boost');
    assert.equal(secretOutsider.meta.hookBoostedCount, 0);

    // 5. Real LongTermEpistemicGraph commitment visibility integration
    const realGraph = new LongTermEpistemicGraph(null);
    realGraph.registerNpc('林知夏');
    realGraph.registerNpc('沈墨');
    for (let fl = 1; fl <= 12; fl++) {
        realGraph.setFloorSummary(fl, makeChronicle(fl, {
            overview: `日常第${fl}幕`,
            publicText: `第${fl}楼普通日常记录。`
        }));
    }
    await realGraph.ingestEvent({
        event: { id: 'ev_real_4', messageId: 4, participants: ['林知夏'] },
        facts: [{ id: 'f_real_sec', content: '林知夏藏起银狐密匙并约定子时交付', entities: ['林知夏', '银狐密匙'], isSecret: true }],
        epistemicGrants: [{ npcId: '林知夏', factId: 'f_real_sec', sourceType: 'ACTOR', learnedAtMsg: 4 }]
    }, { skipEmbedding: true });
    realGraph.addCommitment({
        id: 'cmt_real_sec',
        content: '子时交付银狐密匙',
        knowers: ['林知夏'],
        triggerItems: ['银狐密匙'],
        createdAtMsg: 4,
        factId: 'f_real_sec'
    });
    realGraph.setFloorSummary(4, makeChronicle(4, {
        overview: '城西茶叙',
        publicText: '众人在城西喝茶闲谈。',
        privateSegments: [{ participants: ['林知夏'], factIds: ['f_real_sec'], text: '林知夏私下收起银狐密匙准备子时交付。' }]
    }));

    const realInsider = selectFloorChroniclesForRecall(realGraph, {
        queryText: '子时交付银狐密匙',
        activeId: '林知夏',
        cutoff: 20,
        maxCount: 4,
        recentBridgeCount: 0
    });
    const realOutsider = selectFloorChroniclesForRecall(realGraph, {
        queryText: '子时交付银狐密匙',
        activeId: '沈墨',
        cutoff: 20,
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(realInsider.candidates.find(c => c.floor === 4)?.breakdown.hookBoost > 0);
    assert.equal(realOutsider.meta.hookBoostedCount, 0);
    assert.ok(!realOutsider.expandedFloors.has(4));
});

// ==================== 9. D4 Coordination Bonus + Name-Only Cap + Resonance + S3b ARC ====================

test('9. D4 coordination bonus (+0.15 cap), D4 name-only ceiling (0.28), multi-channel resonance (1.12x), and S3b active-only rare ARC (df/N <= 0.12)', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 20; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `林知夏与顾言日常第${i}回`,
            location: '宅院',
            publicText: `林知夏与顾言在院中喝茶聊家常，无特殊案件。`
        }));
    }
    // Floor 5: matches 2 focal query entities (林知夏, 顾言) + strong event words ("暗巷", "夺回", "铁匣") -> coordBonus + resonance!
    chronicles[4] = makeChronicle(5, {
        overview: '暗巷夺回黑铁匣',
        location: '城东暗巷',
        publicText: '林知夏与顾言联手追入城东暗巷，从劫匪手中夺回刻字黑铁匣。'
    });
    // Floor 7: matches ONLY 1 entity (林知夏) + same event words -> NO coordBonus!
    chronicles[6] = makeChronicle(7, {
        overview: '暗巷发现黑铁匣',
        location: '城东暗巷',
        publicText: '林知夏独自追入城东暗巷，从劫匪手中夺回刻字黑铁匣。'
    });
    // Floors 8 & 16: share rare entity "玄月玉佩" (df = 2 / 20 = 0.10 <= 0.12)
    chronicles[7] = makeChronicle(8, {
        overview: '拍卖行查获玄月玉佩',
        location: '黑市拍卖行',
        publicText: '黑市拍卖行突发停电，珍品玄月玉佩当场失窃，留下断链。'
    });
    chronicles[15] = makeChronicle(16, {
        overview: '旧档库查验典当记录',
        location: '南城当铺',
        publicText: '掌柜翻出泛黄典当存根，登记了一枚前朝遗失古玉的抵押信息。'
    });

    const graph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏' },
            { id: '顾言', name: '顾言' }
        ],
        events: [
            { id: 'ev_5', floor: 5, participants: ['林知夏', '顾言'] },
            { id: 'ev_7', floor: 7, participants: ['林知夏'] }
        ],
        facts: [
            { id: 'f_5', floor: 5, content: '林知夏与顾言夺回黑铁匣', entities: ['林知夏', '顾言'] },
            { id: 'f_7', floor: 7, content: '林知夏夺回黑铁匣', entities: ['林知夏'] },
            { id: 'f_8', floor: 8, content: '拍卖行玄月玉佩失窃', entities: ['玄月玉佩'] },
            { id: 'f_16', floor: 16, content: '当铺存根记录玄月玉佩', entities: ['玄月玉佩'] }
        ],
        chronicles
    });

    const coordRes = selectFloorChroniclesForRecall(graph, {
        queryText: '林知夏和顾言在暗巷夺回黑铁匣',
        maxCount: 5,
        recentBridgeCount: 0
    });
    const c5 = coordRes.candidates.find(c => c.floor === 5);
    const c7 = coordRes.candidates.find(c => c.floor === 7);
    const c1 = coordRes.candidates.find(c => c.floor === 1);

    assert.ok(c5 && c7 && c1);
    assert.ok(c5.breakdown.coordBonus > 0 && c5.breakdown.coordBonus <= 0.15, `2-entity event floor #5 gets D4 coordBonus (${c5.breakdown.coordBonus})`);
    assert.equal(c7.breakdown.coordBonus, 0, '1-entity floor #7 gets 0 coordBonus');
    assert.equal(c5.breakdown.resonanceApplied, true, 'multi-channel resonance triggered when bm25 & entity both >= 0.22');
    assert.ok(c5.score > c7.score, '2-entity coordinated floor outscores 1-entity floor');
    assert.equal(c1.breakdown.coordBonus, 0, 'mundane 2-high-freq-entity floor without event content gets 0 coordBonus');
    assert.equal(c1.breakdown.d4Capped, true, 'mundane high-freq name-only floor hits D4 ceiling');
    assert.ok(c1.score <= 0.28, `D4 ceiling enforced <= 0.28 (got ${c1.score})`);
    assert.equal(c1.breakdown.resonanceApplied, false);

    // S3b ARC: direct current-turn rare entity (wq = 1.0 >= 0.8) triggers +0.12 on sibling #16
    const arcDirect = selectFloorChroniclesForRecall(graph, {
        querySegments: { currentText: '黑市拍卖行失窃的玄月玉佩去哪了', recentTexts: [] },
        maxCount: 5,
        recentBridgeCount: 0
    });
    assert.equal(arcDirect.candidates.find(c => c.floor === 16)?.breakdown.arcBoost, 0.12, 'direct active rare entity triggers S3b ARC +0.12');

    // S3b ARC: rare entity ONLY in recentTexts (wq <= 0.78 < 0.8) must NOT trigger S3b ARC!
    const arcRecentOnly = selectFloorChroniclesForRecall(graph, {
        querySegments: {
            currentText: '那件事后来怎么样了？',
            recentTexts: ['之前在黑市拍卖行失窃的玄月玉佩']
        },
        maxCount: 5,
        recentBridgeCount: 0
    });
    assert.equal(arcRecentOnly.candidates.find(c => c.floor === 16)?.breakdown.arcBoost || 0, 0, 'recent-only rare entity (wq < 0.8) does NOT trigger S3b ARC');
});

// ==================== 10. Recent Continuity Bridge + shortlist + meta ====================

test('10. Recent continuity bridge pins newest floors, populates bridgeFloors/meta, and builds non-bridge shortlist', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 16; i++) {
        chronicles.push(makeChronicle(i, {
            storyTime: `第${i}天`,
            location: `地点${i}`,
            overview: `第${i}回调查`,
            publicText: `第${i}楼记事：林知夏记录了城中商路与街巷线索第${i}条。`
        }));
    }
    chronicles[2] = makeChronicle(3, {
        storyTime: '第3天',
        location: '观星台',
        overview: '观星台发现青铜星盘',
        publicText: '林知夏在观星台地砖下找到刻字青铜星盘，并拓印了星图。'
    });
    chronicles[6] = makeChronicle(7, {
        storyTime: '第7天',
        location: '藏书阁',
        overview: '藏书阁比对青铜星盘星图',
        publicText: '林知夏在藏书阁查阅古籍比对青铜星盘星图坐标。'
    });
    chronicles[8] = makeChronicle(9, {
        storyTime: '第9天',
        location: '城南商行',
        overview: '商行核查海运商路线索',
        publicText: '林知夏向城南商行掌柜套问了北境商路线索与旧货船清单。'
    });

    const graph = makeMockGraph({
        npcs: [{ id: '林知夏', name: '林知夏' }],
        facts: [
            { id: 'f_3', floor: 3, content: '发现青铜星盘', entities: ['林知夏', '青铜星盘'] },
            { id: 'f_7', floor: 7, content: '比对青铜星盘星图', entities: ['林知夏', '青铜星盘'] }
        ],
        chronicles
    });

    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '青铜星盘星图坐标与海运货船商路线索',
        maxCount: 5,
        recentBridgeCount: 2,
        shortlistLimit: 12
    });

    assert.equal(res.belowThreshold, false);
    assert.deepEqual([...res.bridgeFloors].sort((a, b) => a - b), [15, 16]);
    assert.equal(res.meta.bridgeCount, 2);
    assert.equal(res.selected.find(s => s.floor === 15)?.reason, 'recent_bridge');
    assert.equal(res.selected.find(s => s.floor === 16)?.reason, 'recent_bridge');
    assert.ok(res.expandedFloors.has(3) && res.expandedFloors.has(7), 'top relevant floors selected alongside bridge pins');
    assert.equal(res.selected.length, 5);

    // Shortlist checks: non-bridge only, can exceed maxCount, includes all required contract fields!
    assert.ok(res.shortlist.length > 5 && res.shortlist.length <= 12, `shortlist (${res.shortlist.length}) holds > maxCount non-bridge items up to shortlistLimit`);
    assert.ok(res.shortlist.every(item => !res.bridgeFloors.has(item.floor)), 'shortlist excludes pinned bridge floors');
    const sample = res.shortlist.find(item => item.floor === 3);
    assert.ok(sample);
    for (const key of [
        'floor', 'codeIndex', 'storyTime', 'location', 'overview', 'text',
        'entities', 'localScore', 'plotShareScore', 'reason', 'breakdown',
        'visibleSegments', 'hiddenPrivateCount', 'factIdsCovered'
    ]) {
        assert.ok(Object.hasOwn(sample, key), `shortlist item must expose ${key}`);
    }
    assert.ok(Array.isArray(sample.entities) && sample.entities.includes('青铜星盘'));
    assert.ok(!sample.entities.some(e => e.startsWith('npc:') || e.startsWith('ent:')), 'shortlist entities are readable names, not raw internal keys');

    // maxCount = 1 leaves 0 bridge slots so the single slot goes to top relevance
    const max1Res = selectFloorChroniclesForRecall(graph, {
        queryText: '青铜星盘星图坐标',
        maxCount: 1,
        recentBridgeCount: 2
    });
    assert.equal(max1Res.bridgeFloors.size, 0);
    assert.equal(max1Res.meta.bridgeCount, 0);
    assert.ok(max1Res.expandedFloors.has(3) || max1Res.expandedFloors.has(7));

    // belowThreshold === true -> shortlist is empty & bridgeFloors is empty
    const belowRes = selectFloorChroniclesForRecall(graph, {
        queryText: '青铜星盘',
        maxCount: 20,
        recentBridgeCount: 2
    });
    assert.equal(belowRes.belowThreshold, true);
    assert.deepEqual(belowRes.shortlist, []);
    assert.equal(belowRes.bridgeFloors.size, 0);
});

// ==================== 11. applyChronicleRerankSelection ====================

test('11. applyChronicleRerankSelection preserves bridges, calibrates 0.72/0.28, applies threshold/MMR/budget, and safely falls back', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 15; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `城内巡查第${i}回`,
            location: `地点${i}`,
            publicText: `第${i}楼记事：林知夏记录街坊口供与日常商铺账目第${i}条。`
        }));
    }
    // Floor 2 & 3: near-duplicate surface match
    const dup = '林知夏在码头仓库清点货箱并核对船期记录与押运商名录。';
    chronicles[1] = makeChronicle(2, { overview: '码头仓库清点货箱', location: '南港码头', publicText: dup });
    chronicles[2] = makeChronicle(3, { overview: '码头仓库清点货箱', location: '南港码头', publicText: dup + '随后封存。' });
    // Floor 6: indirect clue ranked lower locally, rescued by LLM score = 3.0!
    chronicles[5] = makeChronicle(6, {
        overview: '茶楼听见暗语交易',
        location: '东城茶楼',
        publicText: '林知夏听见邻桌商贩低声提及“候鸟南飞三更交货”，与码头船期暗合。'
    });
    // Floor 9: low LLM score (0.4 < 1.2) -> filtered out!
    chronicles[8] = makeChronicle(9, {
        overview: '码头集市买茶',
        location: '南港码头',
        publicText: '林知夏顺路在码头集市买了两包绿茶与油纸伞。'
    });

    const graph = makeMockGraph({
        npcs: [{ id: '林知夏', name: '林知夏' }],
        facts: [
            { id: 'f_6', floor: 6, content: '听见候鸟南飞暗语', entities: ['林知夏'] }
        ],
        chronicles
    });

    const local = selectFloorChroniclesForRecall(graph, {
        queryText: '码头船期货箱与秘密交货',
        maxCount: 4,
        recentBridgeCount: 1,
        shortlistLimit: 20
    });
    assert.ok(local.bridgeFloors.has(15));
    assert.ok(local.shortlist.some(s => s.floor === 6));

    // Rerank gives floor 6 = 3.0, floor 3 = 2.0, floor 2 = 2.0 (near-dup of 3!), floor 9 = 0.4 (filtered!)
    const scoresByFloor = new Map([
        [6, 3.0],
        [3, 2.0],
        [2, 2.0],
        [9, 0.4]
    ]);
    const reranked = applyChronicleRerankSelection(local, {
        ok: true,
        scoresByFloor,
        cached: true,
        submittedCount: local.shortlist.length
    }, { maxCount: 3, maxChars: 16000, minRerankScore: 1.2 });

    assert.equal(reranked.rerank.used, true);
    assert.equal(reranked.rerank.cached, true);
    assert.equal(reranked.rerank.submittedCount, local.shortlist.length);
    assert.equal(reranked.rerank.keptCount, 2);
    assert.ok(reranked.bridgeFloors.has(15), 'bridge pin #15 preserved first');
    assert.ok(reranked.expandedFloors.has(15));
    assert.ok(reranked.expandedFloors.has(6), 'LLM-rescued floor #6 selected');
    assert.ok(reranked.expandedFloors.has(3), 'floor #3 selected');
    assert.ok(!reranked.expandedFloors.has(9), 'below-threshold floor #9 (0.4 < 1.2) filtered out');
    assert.deepEqual(reranked.selected.map(s => s.floor), [3, 6, 15], 'selected sorted chronologically');
    assert.ok(reranked.coveredFactIds.has('f_6'), 'coveredFactIds rebuilt from reranked selection');

    const item6 = reranked.selected.find(s => s.floor === 6);
    const local6 = local.shortlist.find(s => s.floor === 6).localScore;
    const expectedCal6 = Math.round((0.72 * 1.0 + 0.28 * local6) * 10000) / 10000;
    assert.equal(item6.reason, 'llm_rerank');
    assert.ok(Math.abs(item6.breakdown.calibratedScore - expectedCal6) < 0.001, `calibrated = 0.72*(3/3)+0.28*local (${item6.breakdown.calibratedScore} vs ${expectedCal6})`);

    // Safe fallback: if rerank scores everything 0.2 while local has strong hits (>= 0.35), fall back to strong local non-bridge!
    const allZero = new Map(local.shortlist.map(s => [s.floor, 0.2]));
    const fallbackRes = applyChronicleRerankSelection(local, {
        ok: true,
        scoresByFloor: allZero,
        cached: false,
        submittedCount: local.shortlist.length
    }, { maxCount: 4, minRerankScore: 1.2 });
    assert.equal(fallbackRes.rerank.used, true);
    assert.equal(fallbackRes.rerank.keptCount, 0);
    assert.ok(fallbackRes.expandedFloors.has(15), 'bridge still preserved on fallback');
    assert.ok(fallbackRes.selected.length > 1, 'falls back to strong local non-bridge hits instead of empty collapse');

    // Rerank error / unavailable -> returns local result untouched with rerank.used === false
    const errRes = applyChronicleRerankSelection(local, { ok: false, fallback: true, reason: 'timeout' }, { maxCount: 4 });
    assert.equal(errRes.rerank.used, false);
    assert.deepEqual(errRes.selected.map(s => s.floor), local.selected.map(s => s.floor));
});

// ==================== 12. End-to-End Epistemic Isolation Zero-Leak Check ====================

test('12. Epistemic isolation: private segments, rare CJK chars, PMI collocations, entities, shortlist, and commitments NEVER leak to unauthorized viewers', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 18; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `港口日常第${i}幕`,
            location: '南港码头',
            publicText: `第${i}楼日常码头装卸货物，工人们按班次核对普通木箱。`
        }));
    }
    // Two mixed floors sharing a secret recurring 3-char PMI collocation ("血煞令") and rare chars ('煞','玺') ONLY inside private segments!
    chronicles[3] = makeChronicle(4, {
        overview: '南港茶歇',
        location: '南港码头',
        publicText: '林知夏与沈墨在码头茶棚歇脚，聊了几句潮汐变化。',
        privateSegments: [
            { participants: ['林知夏'], factIds: ['f_sec_4'], text: '林知夏暗中从暗格取出血煞令与前朝玉玺残片。' }
        ]
    });
    chronicles[9] = makeChronicle(10, {
        overview: '北仓巡查',
        location: '北仓',
        publicText: '林知夏与沈墨在北仓外清点麻绳与桐油桶。',
        privateSegments: [
            { participants: ['林知夏'], factIds: ['f_sec_10'], text: '林知夏密会线人核对血煞令与玉玺暗记。' }
        ]
    });

    const graph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏' },
            { id: '沈墨', name: '沈墨' }
        ],
        facts: [
            { id: 'f_sec_4', floor: 4, content: '林知夏取出血煞令与玉玺残片', entities: ['血煞令', '玉玺残片'], isSecret: true },
            { id: 'f_sec_10', floor: 10, content: '林知夏核对血煞令暗记', entities: ['血煞令'], isSecret: true }
        ],
        grants: [
            { npcId: '林知夏', factId: 'f_sec_4', sourceType: 'ACTOR', learnedAtMsg: 4 },
            { npcId: '林知夏', factId: 'f_sec_10', sourceType: 'ACTOR', learnedAtMsg: 10 },
            // 沈墨 ONLY has a false rumor on f_sec_4 -> MUST NOT unlock true secret entity or segment!
            { npcId: '沈墨', factId: 'f_sec_4', sourceType: 'RUMOR_FALSE', learnedAtMsg: 5, distortedContent: '听说林知夏捡了块普通铜片' }
        ],
        commitments: [
            {
                id: 'cmt_sec_10',
                content: '把血煞令与玉玺残片交到暗桩手里',
                knowers: ['林知夏'],
                triggerItems: ['血煞令'],
                status: 'open',
                createdAtMsg: 10,
                factId: 'f_sec_10'
            }
        ],
        chronicles
    });

    // Unauthorized viewer 沈墨 queries the exact secret PMI collocation + rare CJK chars + secret entity + secret commitment!
    const outsider = selectFloorChroniclesForRecall(graph, {
        queryText: '血煞令与玉玺残片暗记',
        activeId: '沈墨',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(!outsider.expandedFloors.has(4), 'floor #4 must not leak via secret PMI/rareChar/entity/rumor');
    assert.ok(!outsider.expandedFloors.has(10), 'floor #10 must not leak via secret PMI/commitment');
    assert.equal(outsider.meta.rareCharHits, 0, 'rare chars from hidden private segments never enter unauthorized index');
    assert.equal(outsider.meta.hookBoostedCount, 0, 'secret commitment never boosts unauthorized viewer');
    for (const item of [...outsider.selected, ...outsider.shortlist]) {
        assert.ok(!item.text.includes('血煞令') && !item.text.includes('玉玺'));
        assert.ok(!(item.entities || []).includes('血煞令') && !(item.entities || []).includes('玉玺残片'));
    }

    // Authorized viewer 林知夏 recalls BOTH floors cleanly with private segments & visible entities!
    const insider = selectFloorChroniclesForRecall(graph, {
        queryText: '血煞令与玉玺残片暗记',
        activeId: '林知夏',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(insider.expandedFloors.has(4) && insider.expandedFloors.has(10));
    assert.ok(insider.selected.find(s => s.floor === 4).text.includes('血煞令'));
    assert.ok(insider.shortlist.find(s => s.floor === 4).entities.includes('血煞令'));
    assert.ok(insider.meta.hookBoostedCount >= 1);
});

// ==================== 13. Regression: authorRevoked Entity Isolation ====================

test('13. Regression: authorRevoked non-secret facts never leak entities into catalog, floorSeedEntities, shortlist, or recall', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    for (let i = 1; i <= 12; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `港口例行第${i}回`,
            location: '南港码头',
            publicText: `第${i}楼码头搬运木箱与日常记录，未见特殊器物。`
        }));
    }
    // Floor 4 chronicle text does NOT mention "赤金虎符"; only the non-secret graph fact has entities: ['赤金虎符'] with authorRevoked: ['沈墨']!
    chronicles[3] = makeChronicle(4, {
        overview: '南港栈房点货',
        location: '南港栈房',
        publicText: '林知夏在栈房角落盘点封箱货单并签字放行。'
    });

    const graph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏' },
            { id: '沈墨', name: '沈墨' }
        ],
        facts: [
            {
                id: 'f_revoked_pub',
                floor: 4,
                content: '林知夏在栈房盘点赤金虎符',
                entities: ['赤金虎符'],
                isSecret: false,
                authorRevoked: ['沈墨']
            }
        ],
        chronicles
    });

    // Revoked viewer 沈墨 MUST NOT see 赤金虎符 in entity catalog, shortlist.entities, or recall floor #4
    const revokedRes = selectFloorChroniclesForRecall(graph, {
        queryText: '赤金虎符',
        activeId: '沈墨',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(!revokedRes.expandedFloors.has(4), 'authorRevoked fact entity must not recall floor #4 for 沈墨');
    assert.equal(revokedRes.candidates.find(c => c.floor === 4)?.score || 0, 0, 'floor #4 must score 0 for revoked viewer');
    for (const item of [...revokedRes.selected, ...revokedRes.shortlist]) {
        assert.ok(!(item.entities || []).includes('赤金虎符'), 'revoked entity never leaks into shortlist.entities');
    }

    // Scene mode where BOTH viewers are revoked -> still blocked!
    const allRevokedGraph = makeMockGraph({
        npcs: [
            { id: '林知夏', name: '林知夏' },
            { id: '沈墨', name: '沈墨' }
        ],
        facts: [
            {
                id: 'f_revoked_both',
                floor: 4,
                content: '林知夏在栈房盘点赤金虎符',
                entities: ['赤金虎符'],
                isSecret: false,
                authorRevoked: ['沈墨', '林知夏']
            }
        ],
        chronicles
    });
    const sceneBothRevoked = selectFloorChroniclesForRecall(allRevokedGraph, {
        queryText: '赤金虎符',
        isSceneMode: true,
        sceneAudience: ['沈墨', '林知夏'],
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(!sceneBothRevoked.expandedFloors.has(4));

    // Unrevoked viewer 林知夏 still sees the non-secret fact entity cleanly!
    const allowedRes = selectFloorChroniclesForRecall(graph, {
        queryText: '赤金虎符',
        activeId: '林知夏',
        maxCount: 4,
        recentBridgeCount: 0
    });
    assert.ok(allowedRes.expandedFloors.has(4), 'non-revoked viewer 林知夏 still recalls floor #4 via non-secret entity');
    assert.ok(allowedRes.shortlist.find(s => s.floor === 4)?.entities.includes('赤金虎符'));
});

// ==================== 14. Regression: backfillPool Selection Invariants ====================

test('14. Regression: backfillPool never re-inserts MMR-decayed (< minScore) duplicates or D4-capped floors', () => {
    clearChronicleRecallCache();
    const chronicles = [];
    const dupProse = '林知夏在城南铁匠铺仔细查验玄铁断剑上的古篆铭文，确认断剑属于北境遗物并向铁匠打听锻造工艺。';
    // 7 near-duplicate floors (floors 1..7) + 6 mundane unrelated floors (8..13)
    for (let i = 1; i <= 7; i++) {
        chronicles.push(makeChronicle(i, {
            overview: '铁匠铺查验玄铁断剑铭文',
            location: '城南铁匠铺',
            publicText: `${dupProse}（记录第${i}次核验）`
        }));
    }
    for (let i = 8; i <= 13; i++) {
        chronicles.push(makeChronicle(i, {
            overview: `林知夏院中喝茶第${i}回`,
            location: '书房院落',
            publicText: `林知夏在院子里修剪花草并泡茶歇息，没有发生任何案件或冲突。`
        }));
    }

    const graph = makeMockGraph({
        npcs: [{ id: '林知夏', name: '林知夏' }],
        chronicles
    });

    const minScore = 0.14;
    const res = selectFloorChroniclesForRecall(graph, {
        queryText: '林知夏查验玄铁断剑铭文',
        maxCount: 8,
        minScore,
        recentBridgeCount: 0
    });

    assert.ok(res.selected.length > 0 && res.selected.length < 8, 'MMR decay stops selection before filling all 8 slots with decayed duplicates');
    for (const item of res.selected) {
        assert.ok(
            item.score >= minScore,
            `selected non-bridge floor #${item.floor} must satisfy score (${item.score}) >= minScore (${minScore})`
        );
    }
    // Verify decayed duplicate(s) exist below minScore in candidates and were NOT resurrected by backfillPool
    const decayedRejected = res.candidates.filter(c => c.breakdown.mmrDecayed && c.effectiveScore < minScore);
    assert.ok(decayedRejected.length > 0, 'at least one near-duplicate decayed below minScore');
    for (const rej of decayedRejected) {
        assert.equal(rej.selected, false, `MMR-decayed floor #${rej.floor} (${rej.effectiveScore} < ${minScore}) must not be resurrected by backfillPool`);
        assert.ok(!res.expandedFloors.has(rej.floor));
    }

    // D4-capped floors must never be backfilled when minScore is above D4 cap (0.28)
    const highMinRes = selectFloorChroniclesForRecall(graph, {
        queryText: '林知夏查验玄铁断剑铭文',
        maxCount: 8,
        minScore: 0.29,
        recentBridgeCount: 0
    });
    for (const item of highMinRes.selected) {
        assert.equal(item.breakdown.d4Capped, false, 'D4-capped floor never selected above D4 ceiling');
        assert.ok(item.score >= 0.29, `selected floor #${item.floor} satisfies high minScore 0.29 (got ${item.score})`);
    }
});

