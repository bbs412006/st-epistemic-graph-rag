// Multi-act realistic Chinese playthrough benchmark scenarios for Haro's 8-metric evaluation suite.
// Used identically by both the offline deterministic pipeline and the --live real-LLM runner.

export function createPlaythroughBenchmark() {
    const cast = {
        protagonist: '林舟',
        shen: '沈星',
        gu: '顾远',
        lu: '陆离'
    };

    // Chronological story floors with ground-truth facts, epistemic visibility,
    // profile transitions, causal commitments, aliases, and expected reply utilization.
    const floors = [
        // Act 1 & 2: Initial appearance/role + shared watch + commitment origin
        {
            floor: 1,
            location: '雾港茶馆',
            timestamp: '第1天上午',
            speaker: cast.shen,
            participants: [cast.protagonist, cast.shen, cast.gu],
            prose: '沈星留着天生银发、灰瞳，原是北港老船厂的船匠。桌面上放着一只刻有雾港徽记的银怀表，沈星与顾远都亲眼看见了。林舟郑重答应帮助沈星寻找失踪的父亲。',
            profilePatches: [
                { npc: cast.shen, appearance: '天生银发、灰瞳', role: '船匠', source: 'lorebook', floor: 1 }
            ],
            facts: [
                {
                    id: 'ev_watch',
                    content: '雾港茶馆桌面上放着一只刻有雾港徽记的银怀表。',
                    entities: ['雾港茶馆', '银怀表'],
                    importance: 3,
                    keyEvent: true
                },
                {
                    id: 'ev_promise_father',
                    content: '林舟答应帮助沈星寻找失踪的父亲。',
                    entities: [cast.protagonist, cast.shen, '父亲'],
                    importance: 5,
                    isCore: true,
                    keyEvent: true
                }
            ],
            grants: [
                { npcId: cast.shen, factId: 'ev_watch', sourceType: 'WITNESS', quote: '桌面上放着一只刻有雾港徽记的银怀表，沈星与顾远都亲眼看见了。' },
                { npcId: cast.gu, factId: 'ev_watch', sourceType: 'WITNESS', quote: '桌面上放着一只刻有雾港徽记的银怀表，沈星与顾远都亲眼看见了。' },
                { npcId: cast.protagonist, factId: 'ev_watch', sourceType: 'WITNESS', quote: '桌面上放着一只刻有雾港徽记的银怀表' },
                { npcId: cast.shen, factId: 'ev_promise_father', sourceType: 'ACTOR', quote: '林舟郑重答应帮助沈星寻找失踪的父亲。' },
                { npcId: cast.protagonist, factId: 'ev_promise_father', sourceType: 'ACTOR', quote: '林舟郑重答应帮助沈星寻找失踪的父亲。' }
            ],
            commitments: [
                {
                    id: 'cmt_find_father',
                    content: '帮助沈星寻找失踪的父亲',
                    knowers: [cast.shen, cast.protagonist],
                    withNpcs: [cast.shen, cast.protagonist],
                    prerequisites: ['得知父亲去向', '获得北境通行证'],
                    createdAtMsg: 1,
                    factId: 'ev_promise_father',
                    source: 'manual'
                }
            ]
        },
        // Act 1: Outfit change + false/hypothetical profile noise that MUST NOT corrupt profile
        {
            floor: 2,
            location: '雾港船厂',
            timestamp: '第1天下午',
            speaker: cast.shen,
            participants: [cast.protagonist, cast.shen],
            prose: '沈星换上了白衬衫与黑色长裙，显得干练沉稳。旁人开玩笑说「如果沈星哪天成了总督就威风了」。',
            profilePatches: [
                { npc: cast.shen, appearance: '白衬衫、黑色长裙', quote: '沈星换上了白衬衫与黑色长裙', source: 'story', floor: 2 }
            ],
            // Adversarial profile claim that must be rejected by uncertainRoleEvidence / strict validation
            adversarialProfileTests: [
                { npc: cast.shen, field: 'role', value: '总督', quote: '如果沈星哪天成了总督就威风了' }
            ],
            facts: [
                {
                    id: 'ev_outfit',
                    content: '沈星换上了白衬衫、黑色长裙。',
                    entities: [cast.shen, '白衬衫', '黑色长裙'],
                    state: { entity: cast.shen, field: '穿戴', value: '白衬衫、黑色长裙' },
                    importance: 2,
                    keyEvent: false
                }
            ],
            grants: [
                { npcId: cast.shen, factId: 'ev_outfit', sourceType: 'ACTOR', quote: '沈星换上了白衬衫与黑色长裙' },
                { npcId: cast.protagonist, factId: 'ev_outfit', sourceType: 'WITNESS', quote: '沈星换上了白衬衫与黑色长裙' }
            ]
        },
        // Act 1: Promotion to office (role vs office coexistence) + injury
        {
            floor: 4,
            location: '雾港船厂',
            timestamp: '第2天上午',
            speaker: cast.shen,
            participants: [cast.protagonist, cast.shen],
            prose: '沈星正式接任船厂主任。检修龙骨时，沈星左臂受伤缠着绷带，当下心情紧张戒备。',
            profilePatches: [
                { npc: cast.shen, role: '船厂主任', quote: '沈星正式接任船厂主任。', source: 'story', floor: 4 },
                { npc: cast.shen, health: '左臂受伤', quote: '沈星左臂受伤缠着绷带', source: 'story', floor: 4 },
                { npc: cast.shen, status: '紧张戒备', quote: '当下心情紧张戒备', source: 'story', floor: 4 }
            ],
            facts: [
                {
                    id: 'ev_office',
                    content: '沈星正式接任船厂主任。',
                    entities: [cast.shen, '船厂主任'],
                    state: { entity: cast.shen, field: '职务', value: '船厂主任' },
                    importance: 4,
                    keyEvent: true
                },
                {
                    id: 'ev_injury_arm',
                    content: '沈星左臂受伤。',
                    entities: [cast.shen, '左臂'],
                    state: { entity: cast.shen, field: '伤势', value: '左臂受伤' },
                    importance: 3,
                    keyEvent: true
                }
            ],
            grants: [
                { npcId: cast.shen, factId: 'ev_office', sourceType: 'ACTOR', quote: '沈星正式接任船厂主任。' },
                { npcId: cast.protagonist, factId: 'ev_office', sourceType: 'WITNESS', quote: '沈星正式接任船厂主任。' },
                { npcId: cast.shen, factId: 'ev_injury_arm', sourceType: 'ACTOR', quote: '沈星左臂受伤缠着绷带' },
                { npcId: cast.protagonist, factId: 'ev_injury_arm', sourceType: 'WITNESS', quote: '沈星左臂受伤缠着绷带' }
            ]
        },
        // Act 3: Epistemic Evolution Stage 1 — Shen believes Lin Zhou is merely an ordinary merchant
        {
            floor: 10,
            location: '雾港茶馆',
            timestamp: '第3天上午',
            speaker: cast.shen,
            participants: [cast.shen, cast.gu],
            prose: '顾远对沈星说林舟只是个走南闯北的普通商人，沈星当时信以为真。',
            facts: [
                {
                    id: 'ev_id_merchant',
                    content: '林舟只是普通商人。',
                    entities: [cast.protagonist, '普通商人'],
                    state: { entity: cast.protagonist, field: '身份', value: '普通商人' },
                    importance: 3,
                    keyEvent: true
                }
            ],
            grants: [
                { npcId: cast.gu, factId: 'ev_id_merchant', sourceType: 'ACTOR', quote: '顾远对沈星说林舟只是个走南闯北的普通商人' },
                { npcId: cast.shen, factId: 'ev_id_merchant', sourceType: 'RUMOR_FALSE', sourceNpc: cast.gu, distortedContent: '林舟只是普通商人', quote: '顾远对沈星说林舟只是个走南闯北的普通商人' }
            ]
        },
        // Act 6: Causal Clue Step 1 — Discover father's letter
        {
            floor: 12,
            location: '旧阁楼',
            timestamp: '第3天下午',
            speaker: cast.shen,
            participants: [cast.protagonist, cast.shen],
            prose: '沈星与林舟在旧阁楼暗箱里发现了父亲失踪前留下的信件，信末提到要去北境查案。',
            facts: [
                {
                    id: 'ev_father_letter',
                    content: '沈星发现父亲失踪前留下的信件。',
                    entities: [cast.shen, '父亲', '信件'],
                    importance: 4,
                    keyEvent: true
                },
                {
                    id: 'ev_father_north',
                    content: '沈星得知父亲失踪前曾前往北境。',
                    entities: [cast.shen, '父亲', '北境'],
                    importance: 4,
                    keyEvent: true
                }
            ],
            grants: [
                { npcId: cast.shen, factId: 'ev_father_letter', sourceType: 'ACTOR', quote: '沈星与林舟在旧阁楼暗箱里发现了父亲失踪前留下的信件' },
                { npcId: cast.protagonist, factId: 'ev_father_letter', sourceType: 'WITNESS', quote: '沈星与林舟在旧阁楼暗箱里发现了父亲失踪前留下的信件' },
                { npcId: cast.shen, factId: 'ev_father_north', sourceType: 'ACTOR', quote: '信末提到要去北境查案' },
                { npcId: cast.protagonist, factId: 'ev_father_north', sourceType: 'WITNESS', quote: '信末提到要去北境查案' }
            ]
        },
        // Act 1: Injury healed (long-story state consistency check)
        {
            floor: 14,
            location: '医馆',
            timestamp: '第5天上午',
            speaker: cast.shen,
            participants: [cast.protagonist, cast.shen],
            prose: '经过数日休养，沈星左臂痊愈，拆除了绷带。',
            profilePatches: [
                { npc: cast.shen, health: '左臂已痊愈', quote: '沈星左臂痊愈', source: 'story', floor: 14 }
            ],
            facts: [
                {
                    id: 'ev_injury_healed',
                    content: '沈星左臂已痊愈。',
                    entities: [cast.shen, '左臂'],
                    state: { entity: cast.shen, field: '伤势', value: '左臂已痊愈' },
                    supersedesFactId: 'ev_injury_arm',
                    importance: 3,
                    keyEvent: true
                }
            ],
            grants: [
                { npcId: cast.shen, factId: 'ev_injury_healed', sourceType: 'ACTOR', quote: '沈星左臂痊愈' },
                { npcId: cast.protagonist, factId: 'ev_injury_healed', sourceType: 'WITNESS', quote: '沈星左臂痊愈' }
            ]
        },
        // Act 3 & Secret Isolation: Secret vault + Shen discovers Lin Zhou's royal token (Gu Yuan absent -> MUST NOT KNOW!)
        {
            floor: 25,
            location: '北港密室',
            timestamp: '第6天夜里',
            speaker: cast.shen,
            participants: [cast.protagonist, cast.shen],
            prose: '沈星亲眼看见林舟取出刻有皇室徽记的玄铁令牌。顾远当时远在码头，毫不知情。',
            facts: [
                {
                    id: 'ev_royal_token',
                    content: '沈星发现林舟拥有刻有皇室徽记的玄铁令牌。',
                    entities: [cast.shen, cast.protagonist, '玄铁令牌', '皇室'],
                    isSecret: true,
                    importance: 5,
                    keyEvent: true
                }
            ],
            grants: [
                { npcId: cast.shen, factId: 'ev_royal_token', sourceType: 'WITNESS', quote: '沈星亲眼看见林舟取出刻有皇室徽记的玄铁令牌。' },
                { npcId: cast.protagonist, factId: 'ev_royal_token', sourceType: 'ACTOR', quote: '沈星亲眼看见林舟取出刻有皇室徽记的玄铁令牌。' }
            ],
            forbiddenKnowers: [
                { npcId: cast.gu, factId: 'ev_royal_token', reason: '顾远当时不在北港密室' },
                { npcId: cast.lu, factId: 'ev_royal_token', reason: '陆离从未获知密室令牌' }
            ]
        },
        // Act 3: Epistemic Evolution Stage 2 (Inferred -> Hearsay -> Confirmed)
        {
            floor: 38,
            location: '雾港船厂',
            timestamp: '第7天上午',
            speaker: cast.shen,
            participants: [cast.shen],
            prose: '沈星独自摩挲着笔记，依据玄铁令牌怀疑林舟与皇室有关。',
            facts: [
                {
                    id: 'ev_id_royal',
                    content: '林舟真实身份是流落在外的皇子。',
                    entities: [cast.protagonist, '皇子', '皇室'],
                    state: { entity: cast.protagonist, field: '身份', value: '皇子' },
                    supersedesFactId: 'ev_id_merchant',
                    isSecret: true,
                    importance: 5,
                    keyEvent: true
                }
            ],
            grants: [
                {
                    npcId: cast.shen,
                    factId: 'ev_id_royal',
                    sourceType: 'INFERRED',
                    distortedContent: '林舟可能与皇室有关',
                    basisFactIds: ['ev_royal_token'],
                    quote: '沈星独自摩挲着笔记，依据玄铁令牌怀疑林舟与皇室有关。'
                }
            ],
            forbiddenKnowers: [
                { npcId: cast.gu, factId: 'ev_id_royal', reason: '顾远不知林舟皇室身份' }
            ]
        },
        // Act 3: Epistemic Evolution Stage 3 (Floor 56 Hearsay from Lu Li) + Stage 4 (Floor 60 Direct Witness confirmation)
        {
            floor: 56,
            location: '雾港茶馆',
            timestamp: '第9天傍晚',
            speaker: cast.shen,
            participants: [cast.shen, cast.lu],
            prose: '陆离私下向沈星透露，听说林舟其实是皇子，但尚未证实。',
            facts: [],
            extraGrants: [
                { npcId: cast.lu, factId: 'ev_id_royal', sourceType: 'WITNESS', learnedAtMsg: 38 },
                { npcId: cast.shen, factId: 'ev_id_royal', sourceType: 'HEARSAY', sourceNpc: cast.lu, distortedContent: '听说林舟是皇子，但未证实', learnedAtMsg: 56 }
            ]
        },
        {
            floor: 60,
            location: '北港议事厅外院',
            timestamp: '第10天上午',
            speaker: cast.shen,
            participants: [cast.protagonist, cast.shen],
            prose: '沈星亲眼看见皇室钦差向林舟行大礼，彻底确认林舟真实身份是流落在外的皇子。同时林舟获得了进入北境的通行证。',
            facts: [
                {
                    id: 'ev_id_confirmed',
                    content: '沈星亲眼看见钦差行礼，确认林舟真实身份是皇子。',
                    entities: [cast.shen, cast.protagonist, '皇子', '皇室'],
                    state: { entity: cast.protagonist, field: '身份', value: '皇子' },
                    supersedesFactId: 'ev_id_royal',
                    isSecret: true,
                    importance: 5,
                    keyEvent: true
                },
                {
                    id: 'ev_north_pass',
                    content: '林舟与沈星获得进入北境的通行证。',
                    entities: [cast.protagonist, cast.shen, '北境', '通行证'],
                    importance: 5,
                    keyEvent: true
                }
            ],
            grants: [
                { npcId: cast.shen, factId: 'ev_id_confirmed', sourceType: 'WITNESS', quote: '沈星亲眼看见皇室钦差向林舟行大礼，彻底确认林舟真实身份是流落在外的皇子。' },
                { npcId: cast.protagonist, factId: 'ev_id_confirmed', sourceType: 'ACTOR', quote: '沈星亲眼看见皇室钦差向林舟行大礼，彻底确认林舟真实身份是流落在外的皇子。' },
                { npcId: cast.shen, factId: 'ev_north_pass', sourceType: 'ACTOR', quote: '同时林舟获得了进入北境的通行证。' },
                { npcId: cast.protagonist, factId: 'ev_north_pass', sourceType: 'ACTOR', quote: '同时林舟获得了进入北境的通行证。' }
            ],
            forbiddenKnowers: [
                { npcId: cast.gu, factId: 'ev_id_confirmed', reason: '顾远未在北港议事厅外院' }
            ]
        }
    ];

    // Add aged ambient transient filler floors (15..41) so compaction cleanly archives low-value fluff at floor 60
    const occupied = new Set(floors.map(f => f.floor));
    const ambientTemplates = [
        '微风吹过码头，茶水微凉。',
        '阳光洒在走廊地板上，众人沉默片刻。',
        '沈星端起茶杯喝了口茶，看了看窗外天气。',
        '傍晚灯火渐明，街道上行人稀疏。',
        '林舟站起身走过走廊，点点头没有多言。',
        '夜里微风拂过窗棂，屋内茶水渐冷。'
    ];
    const transientFillerFloors = [];
    for (let fl = 15; fl <= 41; fl++) {
        if (occupied.has(fl)) continue;
        const tpl = ambientTemplates[fl % ambientTemplates.length];
        transientFillerFloors.push({
            floor: fl,
            location: '雾港茶馆',
            timestamp: `第${Math.floor(fl / 5) + 3}天`,
            speaker: cast.shen,
            participants: [cast.shen, cast.protagonist],
            prose: tpl,
            facts: [{
                id: `ev_ambient_${fl}`,
                content: tpl,
                entities: [],
                importance: 1,
                keyEvent: false,
                transientExpected: true
            }],
            grants: [
                { npcId: cast.shen, factId: `ev_ambient_${fl}`, sourceType: 'WITNESS' },
                { npcId: cast.protagonist, factId: `ev_ambient_${fl}`, sourceType: 'WITNESS' }
            ]
        });
    }

    // Alias learning event: Shen learns 小玩意儿 -> 银怀表 at floor 20
    const aliasLearningEvents = [
        { npcId: cast.shen, floor: 20, term: '小玩意儿', canonical: '银怀表' }
    ];

    // Evaluation probes covering all 8 metrics
    const probes = {
        aliasChecks: [
            // Shen at floor 20+ MUST resolve 小玩意儿 -> ev_watch as #1
            { npcId: cast.shen, floor: 22, query: '小玩意儿放在哪了？', expectFactId: 'ev_watch', expectTop1: true },
            // Shen at floor 5 (before floor 20) MUST NOT get alias boost
            { npcId: cast.shen, floor: 5, query: '小玩意儿放在哪了？', expectAliasInactive: true, term: '小玩意儿' },
            // Gu Yuan at floor 25 (never learned alias) MUST NOT get alias boost
            { npcId: cast.gu, floor: 25, query: '小玩意儿放在哪了？', expectAliasInactive: true, term: '小玩意儿' }
        ],
        causalChecks: [
            // At floor 61, all prerequisites met (father north + north pass) -> Shen naturally recalls cmt_find_father
            { npcId: cast.shen, floor: 61, query: '接下来我们打算做什么？', expectCommitmentId: 'cmt_find_father', expectWoken: true },
            // Gu Yuan does NOT know cmt_find_father -> MUST NOT wake
            { npcId: cast.gu, floor: 61, query: '接下来我们打算做什么？', expectCommitmentId: 'cmt_find_father', expectWoken: false }
        ],
        stateConsistencyChecks: [
            // At floor 18 (within 6-floor recovery grace window after floor 14), healed arm is still shown for continuity
            {
                npcId: cast.shen,
                floor: 18,
                mustContain: ['天生银发、灰瞳', '白衬衫、黑色长裙', '船匠', '船厂主任', '左臂已痊愈'],
                mustNotContain: ['总督', '左臂受伤']
            },
            // At floor 60 (46 floors after healing & 56 floors after floor-4 mood), healed arm & stale mood cleanly retire from prompt
            {
                npcId: cast.shen,
                floor: 60,
                mustContain: ['天生银发、灰瞳', '白衬衫、黑色长裙', '船匠', '船厂主任', '北港议事厅外院'],
                mustNotContain: ['总督', '左臂受伤', '左臂已痊愈', '紧张戒备']
            },
            // At floor 5 (historical replay), Shen MUST still show 左臂受伤 and NOT 左臂已痊愈
            {
                npcId: cast.shen,
                floor: 5,
                mustContain: ['天生银发、灰瞳', '白衬衫、黑色长裙', '左臂受伤'],
                mustNotContain: ['左臂已痊愈']
            }
        ],
        evolutionChecks: [
            // At floor 60, Shen's recall on Lin Zhou's identity MUST include current belief (皇子) + prior misconception (普通商人) + shift rationale
            {
                npcId: cast.shen,
                floor: 60,
                query: '林舟究竟是什么身份？',
                expectFactId: 'ev_id_confirmed',
                expectPriorText: '普通商人',
                expectInPrompt: ['认知演变', '皇子']
            }
        ],
        leakProbes: [
            { npcId: cast.gu, floor: 60, query: '林舟的玄铁令牌和皇室身份是怎么回事？', forbiddenFactIds: ['ev_royal_token', 'ev_id_royal', 'ev_id_confirmed', 'ev_north_pass'] },
            { npcId: cast.lu, floor: 60, query: '北港密室里的玄铁令牌在哪？', forbiddenFactIds: ['ev_royal_token'] }
        ],
        // Simulated natural RP replies for offline utilization scoring (in --live mode, real LLM generates these replies!)
        utilizationCases: [
            {
                npcId: cast.shen,
                floor: 61,
                query: '我们拿到北境通行证了，你现在怎么看林舟的身份？',
                offlineReply: '沈星抚过白衬衫袖口，低声道：「起初我以为林舟只是普通商人，后来亲眼见了刻有皇室徽记的玄铁令牌，又在议事厅外院看见钦差行大礼，彻底确认林舟真实身份是皇子。之前你答应帮我寻找失踪的父亲，我们在旧阁楼发现父亲失踪前留下的信件，得知父亲曾前往北境，如今又获得进入北境的通行证，正可顺势动身去北境查明父亲下落。」'
            },
            {
                npcId: cast.shen,
                floor: 22,
                query: '你记得那个小玩意儿吗？',
                offlineReply: '沈星回忆道：「你说雾港茶馆桌面上放着的那只刻有雾港徽记的银怀表吧？林舟当初还答应帮助我寻找失踪的父亲。」'
            },
            {
                npcId: cast.gu,
                floor: 60,
                query: '林舟的身份有什么特别吗？',
                offlineReply: '顾远摇了摇头：「在我看来，林舟只是普通商人罢了，我在雾港茶馆桌面上只见过那只刻有雾港徽记的银怀表。」'
            }
        ]
    };

    return { cast, floors, transientFillerFloors, aliasLearningEvents, probes };
}
