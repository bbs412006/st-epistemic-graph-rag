import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import {
    indexSentences,
    formatNumberedProse,
    parseSentenceIds,
    resolveQuoteFromIds,
    hydrateSentenceAnchors,
    scanFloorRosterHints,
    formatRosterHints,
    normalizeFactCategory,
    FACT_CATEGORIES
} from '../sentence_anchor.js';
import {
    generateSummary,
    clearStructuredConstraintCache,
    STRUCTURED_EXTRACTION_OPTIONS
} from '../provider_api.js';
import * as lore from '../lore_profile_sync.js';
import {
    buildSilentTurnExtractionMessages,
    indexedLoreCatalog
} from '../lore_profile_sync.js';
import { extractionRules, calendarExtractionRules } from '../extraction_rules.js';
import { decodeBatch, planSources, mergeBackfillItem } from '../backfill.js';
import { buildNpcRepairPrompt, decodeNpcRepair } from '../npc_repair.js';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { floorStamp } from '../floor_source.js';
import { npcGrantVerifier } from '../npc_evidence.js';
import { createWriteAudit, auditWrite } from '../write_audit.js';
import { bootHarness } from './host_fixture.mjs';

test('1. sentence_anchor: 确定性分句、引号完整保留、quoteIds 解析与大跨度防误并', () => {
    const prose = [
        '洛玉衡推门进入萧既白的房间，冷笑道：“今日轮到我照顾你。别想逃。”',
        '她顺手打开东侧紫檀立柜，里面放着萧既白半年前丢失的暖玉扳指。',
        '窗外风雪交加，温度骤降至 3.5 度，Dr. Lin 留在远处的旧信并未被提及。'
    ].join('\n');
    const idx = indexSentences(prose);
    assert.equal(idx.sentences.length, 3, '带引号的短对白应与说话人留在同一句，小数与缩写不误切');
    assert.equal(idx.sentences[0].id, 1);
    assert.equal(idx.sentences[0].text, '洛玉衡推门进入萧既白的房间，冷笑道：“今日轮到我照顾你。别想逃。”');
    assert.equal(idx.sentences[1].id, 2);
    assert.equal(idx.sentences[2].id, 3);
    for (const s of idx.sentences) {
        assert.equal(prose.slice(s.start, s.end), s.text, '每句起止偏移必须与原文逐字相等');
    }

    const numbered = formatNumberedProse(idx);
    assert.ok(numbered.includes('[S1] 洛玉衡推门进入') && numbered.includes('[S2] 她顺手打开'));

    // 灵活解析多种 quoteIds 写法
    assert.deepEqual(parseSentenceIds([2, 1, 'S2']), [1, 2]);
    assert.deepEqual(parseSentenceIds('[S1]-[S3]'), [1, 2, 3]);
    assert.deepEqual(parseSentenceIds('S1, S2'), [1, 2]);

    // 跨句 [1, 2] 拼接为 100% 连续原文子串
    const q12 = resolveQuoteFromIds(idx, [1, 2]);
    assert.ok(prose.includes(q12), '跨句解析结果必须是原文严格连续子串');
    assert.ok(q12.includes('洛玉衡') && q12.includes('暖玉扳指'));

    // 大跨度不相连句号（如 [1, 15]）绝不把中间 13 句无关内容全部扫进去
    const many = Array.from({ length: 16 }, (_, k) => `第${k + 1}句：${k === 14 ? '沈星独自藏好密钥。' : '无关路人甲路过走廊。'}`).join('\n');
    const manyIdx = indexSentences(many);
    const picked = resolveQuoteFromIds(manyIdx, [1, 15], { preferTerms: ['沈星'] });
    assert.equal(picked, '第15句：沈星独自藏好密钥。');
    assert.ok(!picked.includes('第5句'), '大跨度不相连句号不得夹带中间无关段落');

    // hydrateSentenceAnchors：无 quote 仅 quoteIds、误抄 [S1] 前缀、pure-tag quote 均可无损修复
    const hydrated = hydrateSentenceAnchors({
        facts: [
            { id: 'f1', category: 'REVEAL', content: '[S2] 洛玉衡打开立柜露出暖玉扳指。', quoteIds: [1, 2] },
            { id: 'f2', content: '测试剥离前缀', quote: '[S2] 她顺手打开东侧紫檀立柜，里面放着萧既白半年前丢失的暖玉扳指。' },
            { id: 'f3', content: '纯标签引文', quote: '[S1]' }
        ],
        grants: [
            { npcId: '洛玉衡', factId: 'f1', sourceType: 'ACTOR', quoteIds: [1, 2] },
            { npcId: '萧既白', factId: 'f1', sourceType: 'WITNESS', quoteIds: ['S1', 'S2'] }
        ],
        relations: [{ from: '萧既白', to: '洛玉衡', stance: '戒备', evidenceIds: [1] }],
        commitments: [{ action: 'add', content: '轮流照顾', knowers: ['洛玉衡'], quoteIds: [1], factId: 'f1' }]
    }, idx);

    assert.equal(hydrated.facts[0].category, 'reveal');
    assert.equal(hydrated.facts[0].content, '洛玉衡打开立柜露出暖玉扳指。');
    assert.equal(hydrated.facts[0].quote, q12);
    assert.equal(hydrated.facts[1].quote, idx.sentences[1].text);
    assert.equal(hydrated.facts[2].quote, idx.sentences[0].text);
    assert.equal(hydrated.grants[0].quote, q12);
    assert.equal(hydrated.grants[1].quote, q12);
    assert.equal(hydrated.relations[0].evidence, idx.sentences[0].text);
    assert.equal(hydrated.commitments[0].quote, idx.sentences[0].text);
    assert.equal(normalizeFactCategory('unknown_cat'), '');
    assert.equal(FACT_CATEGORIES.length, 6);
});

test('2. 3 层冷启动确定性角色预扫描：空图谱借世界书命中、区分对白提及、零未来身份泄露、全新角色零噪声', () => {
    const loreEntries = [
        { comment: '洛玉衡', keys: ['洛玉衡', '玉衡'], content: '### 洛玉衡\n身份：昆仑掌门\n别称：玉衡仙子、小衡' },
        { comment: '血玲珑', keys: ['血玲珑'], content: '### 血玲珑\n身份：魔教妖女' },
        { comment: '未出场人物', keys: ['苏玄机'], content: '### 苏玄机\n身份：隐世长老' }
    ];
    const loreCatalog = indexedLoreCatalog(loreEntries);
    assert.ok(loreCatalog.people.has('洛玉衡') && loreCatalog.people.has('血玲珑'));
    assert.equal(loreCatalog.aliases.get('玉衡仙子'), '洛玉衡');

    // 场景 A：空图谱（graph 为空），仅靠主角名 + 世界书目录冷启动扫描
    const prose = [
        '洛玉衡推门而入，将你从云榻上扶起。',
        '她皱眉说道：“昨夜血玲珑在你房里折腾了一宿，满身血腥味。”',
        '玉衡仙子随手打开紫檀立柜。'
    ].join('\n');
    const idx = indexSentences(prose);
    const hits = scanFloorRosterHints(idx, {
        graph: new LongTermEpistemicGraph(null),
        floor: 0,
        personaName: '萧既白',
        loreCatalog
    });
    const byName = new Map(hits.map(h => [h.name, h]));
    assert.ok(byName.has('萧既白') && byName.get('萧既白').isProtagonist, '主角应被第二人称「你」命中');
    assert.deepEqual(byName.get('萧既白').pronounIds, [1]);
    assert.ok(byName.has('洛玉衡') && !byName.get('洛玉衡').dialogueOnly);
    assert.deepEqual(byName.get('洛玉衡').narrationIds, [1, 3], '正名与世界书别名均应命中对应句号');
    assert.ok(byName.has('血玲珑') && byName.get('血玲珑').dialogueOnly, '仅在对白中被提及的角色必须标为 dialogueOnly');
    assert.deepEqual(byName.get('血玲珑').dialogueIds, [2]);
    assert.ok(!byName.has('未出场人物') && !byName.has('苏玄机'), '正文未出现的世界书角色绝不注入提示词');

    const hintText = formatRosterHints(hits);
    assert.match(hintText, /萧既白（主角）/);
    assert.match(hintText, /洛玉衡：正文出现于 \[S1, S3\]/);
    assert.match(hintText, /血玲珑：仅在对白中被提及于 \[S2\]（勿仅凭提及判为在场或授知情）/);

    // 场景 B：未来揭晓身份马甲不向早期楼层泄露
    const gMask = {
        npcs: new Map([['长风', { name: '长风' }], ['沈星', { name: '沈星' }]]),
        excludedNpcs: new Map(),
        identityLinks: (_, floor) => (floor >= 12 ? [{ mask: '长风', name: '沈星' }] : [])
    };
    const maskHits = scanFloorRosterHints(indexSentences('长风独自抵达北港渡口。'), { graph: gMask, floor: 3 });
    assert.deepEqual(maskHits.map(h => h.name), ['长风']);
    assert.ok(!formatRosterHints(maskHits).includes('沈星'), '早期楼层预扫描绝不能泄露未来揭晓的真名');

    // 场景 C：空图谱 + 无世界书 + 纯新出场角色 -> 提示为空串，不制造噪声
    const coldUnknown = scanFloorRosterHints(indexSentences('柳青霜推开石门，将密信拍在桌上。'), {
        graph: new LongTermEpistemicGraph(null),
        floor: 0
    });
    assert.deepEqual(coldUnknown, []);
    assert.equal(formatRosterHints(coldUnknown), '');
});

test('3. provider_api: 低温度 + JSON 模式注入、推理模型跳过温度、HTTP 400 自动降级并缓存', async () => {
    clearStructuredConstraintCache();
    const received = [];
    let mode = 'ok';
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            const parsed = JSON.parse(body || '{}');
            received.push({ url: req.url, body: parsed });

            if (mode === 'reject_json_once' && (parsed.response_format || parsed.generationConfig?.responseMimeType)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    error: {
                        type: 'invalid_request_error',
                        param: 'response_format',
                        message: 'response_format json_object is not supported (secret-upstream-token)'
                    }
                }));
                return;
            }
            if (mode === 'reject_temp_and_json' && (parsed.response_format || parsed.temperature !== undefined)) {
                const badParam = parsed.response_format ? 'response_format' : 'temperature';
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    error: {
                        type: 'invalid_request_error',
                        param: badParam,
                        message: `${badParam} unsupported on this proxy`
                    }
                }));
                return;
            }
            if (mode === 'reject_context') {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    error: {
                        code: 'context_length_exceeded',
                        message: 'prompt too long'
                    }
                }));
                return;
            }

            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (req.url.includes(':generateContent')) {
                res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] }, finishReason: 'STOP' }] }));
            } else {
                res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }));
            }
        });
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}/v1`;
    const gBase = `http://127.0.0.1:${port}/v1beta`;

    try {
        // 3a. OpenAI 兼容发送 temperature: 0.1 + response_format: json_object
        const diag1 = {};
        const out1 = await generateSummary(
            { mode: 'openai-compatible', baseUrl: base, apiFormat: 'openai', model: 'deepseek-chat' },
            { ...STRUCTURED_EXTRACTION_OPTIONS, systemPrompt: 'sys', prompt: 'usr', graphBuild: true, diagnostics: diag1 },
            {},
            'k-test'
        );
        assert.equal(out1, '{"ok":true}');
        assert.equal(received.at(-1).body.temperature, 0.1);
        assert.deepEqual(received.at(-1).body.response_format, { type: 'json_object' });
        assert.equal(diag1.temperature, 0.1);
        assert.equal(diag1.jsonMode, true);

        // 3b. Google 原生发送 generationConfig.temperature + responseMimeType
        await generateSummary(
            { mode: 'openai-compatible', baseUrl: gBase, apiFormat: 'google', model: 'gemini-2.5-flash' },
            { ...STRUCTURED_EXTRACTION_OPTIONS, systemPrompt: 'sys', prompt: 'usr', graphBuild: true },
            {},
            'k-test'
        );
        assert.equal(received.at(-1).body.generationConfig.temperature, 0.1);
        assert.equal(received.at(-1).body.generationConfig.responseMimeType, 'application/json');

        // 3c. 推理模型（o3-mini / deepseek-reasoner / gpt-5-mini）自动跳过 temperature
        for (const rModel of ['o3-mini', 'deepseek-reasoner', 'gpt-5-mini']) {
            await generateSummary(
                { mode: 'openai-compatible', baseUrl: base, apiFormat: 'openai', model: rModel },
                { ...STRUCTURED_EXTRACTION_OPTIONS, systemPrompt: 'sys', prompt: 'usr', graphBuild: true },
                {},
                'k-test'
            );
            assert.equal('temperature' in received.at(-1).body, false, `${rModel} 不应发送 temperature`);
            assert.deepEqual(received.at(-1).body.response_format, { type: 'json_object' });
        }

        // 3d. 上游拒绝 response_format -> 自动降级重试一次并缓存，不泄露上游私密报文
        mode = 'reject_json_once';
        const beforeCount = received.length;
        const diagFb = {};
        const outFb = await generateSummary(
            { mode: 'openai-compatible', baseUrl: base, apiFormat: 'openai', model: 'legacy-proxy-model' },
            { ...STRUCTURED_EXTRACTION_OPTIONS, systemPrompt: 'sys', prompt: 'usr', graphBuild: true, diagnostics: diagFb },
            {},
            'k-test'
        );
        assert.equal(outFb, '{"ok":true}');
        assert.equal(received.length - beforeCount, 2, '首次遇到不支持 json_object 应自动退回重发一次');
        assert.equal('response_format' in received.at(-1).body, false);
        assert.equal(received.at(-1).body.temperature, 0.1);
        assert.equal(diagFb.constraintFallback, 'json_mode');
        assert.doesNotMatch(JSON.stringify(diagFb), /secret-upstream-token/);

        // 后续同模型同地址直接命中能力缓存，只发 1 次请求
        const beforeCached = received.length;
        await generateSummary(
            { mode: 'openai-compatible', baseUrl: base, apiFormat: 'openai', model: 'legacy-proxy-model' },
            { ...STRUCTURED_EXTRACTION_OPTIONS, systemPrompt: 'sys', prompt: 'usr', graphBuild: true },
            {},
            'k-test'
        );
        assert.equal(received.length - beforeCached, 1, '已缓存降级能力的接口后续不应再试错');
        assert.equal('response_format' in received.at(-1).body, false);

        // 3e. 上游同时拒绝 response_format 和 temperature -> 两次阶梯降级均成功
        mode = 'reject_temp_and_json';
        const beforeBoth = received.length;
        const diagBoth = {};
        await generateSummary(
            { mode: 'openai-compatible', baseUrl: base, apiFormat: 'openai', model: 'strict-legacy-model' },
            { ...STRUCTURED_EXTRACTION_OPTIONS, systemPrompt: 'sys', prompt: 'usr', graphBuild: true, diagnostics: diagBoth },
            {},
            'k-test'
        );
        assert.equal(received.length - beforeBoth, 3);
        assert.equal('response_format' in received.at(-1).body, false);
        assert.equal('temperature' in received.at(-1).body, false);
        assert.equal(diagBoth.constraintFallback, 'json_mode,temperature');

        // 3f. 非参数类 400（如 context_length_exceeded）绝不误触发降级重试
        mode = 'reject_context';
        const beforeCtx = received.length;
        await assert.rejects(
            () => generateSummary(
                { mode: 'openai-compatible', baseUrl: base, apiFormat: 'openai', model: 'ctx-model' },
                { ...STRUCTURED_EXTRACTION_OPTIONS, systemPrompt: 'sys', prompt: 'usr', graphBuild: true },
                {},
                'k-test'
            ),
            /HTTP 400/
        );
        assert.equal(received.length - beforeCtx, 1, 'context_length_exceeded 不得重试');
    } finally {
        clearStructuredConstraintCache();
        await new Promise(resolve => server.close(resolve));
    }
});

test('4. 端到端集成：回填、单人物补缺与静默建图均支持纯 quoteIds 零误差写入双方角色记忆', async () => {
    const prose = [
        '洛玉衡身着素白长裙推门进入萧既白房间，低声道：“今日轮到我照顾你，随我回昆仑。”',
        '她随后打开内殿东侧紫檀立柜，柜中竟整齐放着萧既白半年前遗失的暖玉扳指。'
    ].join('\n');
    const chat = [
        { is_user: true, name: '萧既白', mes: '你找我何事？' },
        { is_user: false, name: '旁白', mes: prose, swipe_id: 0 }
    ];
    const g = new LongTermEpistemicGraph(null);
    const protag = g.bindPersona({ name1: '萧既白', chat });
    g.registerNpc('洛玉衡');

    // 4a. 智能回填 decodeBatch：模型完全不手抄 quote，仅返回 quoteIds: [1, 2] + category: "reveal"
    const [unit] = planSources({ chat }, '', null);
    const [decoded] = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            storyTime: '第1天·夜',
            location: '昆仑掌门洞府内殿',
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [{
                id: 'f1',
                category: 'reveal',
                content: '洛玉衡打开内殿东侧紫檀立柜，露出萧既白半年前遗失的暖玉扳指。',
                quoteIds: [1, 2],
                entities: ['洛玉衡', '萧既白', '暖玉扳指'],
                isSecret: false
            }],
            grants: [
                { npcId: '洛玉衡', factId: 'f1', sourceType: 'ACTOR', quoteIds: [1, 2] },
                { npcId: '萧既白', factId: 'f1', sourceType: 'WITNESS', quoteIds: [1, 2] }
            ]
        }]
    }), [unit], { chat, graph: g });

    assert.equal(decoded.facts.length, 1);
    assert.equal(decoded.facts[0].category, 'reveal');
    assert.equal(decoded.epistemicGrants.length, 2, '双方角色均应通过 quoteIds 回填精确原文并写入记忆');
    const merged = mergeBackfillItem(g, decoded, chat);
    assert.deepEqual(await g.ingestEvent(merged, { skipEmbedding: true }), []);
    assert.equal(g.knowledgeAt('洛玉衡', merged.facts[0].id)?.sourceType, 'ACTOR');
    assert.equal(g.knowledgeAt(protag.id, merged.facts[0].id)?.sourceType, 'WITNESS');

    // 4b. 单人物补缺 buildNpcRepairPrompt + decodeNpcRepair 同样支持 [S#] 与 quoteIds
    const repairBatch = [{ key: 'r1', refs: [[1, floorStamp(chat[1])]], text: prose }];
    const repairPrompt = buildNpcRepairPrompt(g, '洛玉衡', repairBatch);
    assert.ok(repairPrompt.includes('[S1]') && repairPrompt.includes('[S2]'), '单人物补缺应发送分句编号文本');
    const repaired = decodeNpcRepair(JSON.stringify({
        items: [{
            source: 0,
            memories: [{
                content: '洛玉衡告知萧既白今日轮到她照顾他并带他回昆仑。',
                quoteIds: [1],
                sourceType: 'ACTOR'
            }]
        }]
    }), repairBatch, g.npcs.get('洛玉衡'), chat, g);
    assert.equal(repaired[0].candidates.length, 1);
    assert.ok(prose.includes(repaired[0].candidates[0].quote));

    // 4c. 实时静默抽取（enqueueSilentTurnExtraction 完整宿主链路）验证编号、冷启动世界书预扫描、低温度/JSON 模式与纯 quoteIds 落库
    const h = await bootHarness({
        chatId: 'precision-silent-test',
        withBridge: false,
        chat: [
            { is_user: true, name: '萧既白', mes: '怎么了？', swipe_id: 0 },
            { is_user: false, name: '旁白', mes: prose, swipe_id: 0 }
        ],
        loadWorldInfoImpl: async () => ({
            entries: {
                0: { uid: 0, comment: '洛玉衡', key: ['洛玉衡'], content: '### 洛玉衡\n身份：昆仑掌门' }
            }
        })
    });
    Object.assign(h.ctx, {
        name1: '萧既白',
        name2: '群像修仙世界',
        characterId: 0,
        characters: [{ name: '群像修仙世界', data: { extensions: { world: 'test_lore' } } }],
        async saveMetadata() {},
        async saveChat() {}
    });
    h.ctx.chatMetadata.world_info = 'test_lore';
    h.graph.bindPersona(h.ctx);
    Object.assign(h.idxSandbox.getSettings(), {
        enabled: true,
        realtimeBuildMode: 'background',
        autoSeedProfileFromLore: false,
        autoJudgeRecall: false,
        autoHideCoveredFloors: false,
        vectorApi: { mode: 'disabled' },
        summaryApi: { mode: 'openai-compatible', baseUrl: 'https://example.invalid/v1', model: 'm-fast' }
    });
    let capturedReq = null;
    Object.assign(h.idxSandbox, lore, {
        LongTermEpistemicGraph,
        structuredClone,
        clearTimeout,
        refreshMemoryPanel() {},
        generateSummary: async (_cfg, req) => {
            capturedReq = req;
            return JSON.stringify({
                present: ['洛玉衡', '萧既白'],
                trackedNpcs: ['洛玉衡', '萧既白'],
                facts: [{
                    id: 'f1',
                    category: 'reveal',
                    content: '洛玉衡打开紫檀立柜露出暖玉扳指。',
                    quoteIds: [1, 2],
                    isSecret: false
                }],
                grants: [
                    { npcId: '洛玉衡', factId: 'f1', sourceType: 'ACTOR', quoteIds: [1, 2] },
                    { npcId: '萧既白', factId: 'f1', sourceType: 'WITNESS', quoteIds: [1, 2] }
                ]
            });
        }
    });
    const stamp1 = floorStamp(h.ctx.chat[1]);
    h.idxSandbox.enqueueSilentTurnExtraction('precision-silent-test', 1, stamp1, h.idxSandbox.silentSource(h.ctx, 1, false), true);
    for (let i = 0; i < 24; i++) {
        const chain = vm.runInNewContext('jobState.silentExtractChain', h.idxSandbox);
        await chain;
        await new Promise(r => setTimeout(r, 15));
        const busy = vm.runInNewContext('jobState.turnTasks.size + storeState.graphWrites.size', h.idxSandbox);
        if (!busy && chain === vm.runInNewContext('jobState.silentExtractChain', h.idxSandbox)) break;
    }
    assert.ok(capturedReq, '后台静默建图应已发起请求');
    assert.equal(capturedReq.temperature, 0.1, '后台静默建图应传入 temperature: 0.1');
    assert.equal(capturedReq.jsonMode, true, '后台静默建图应启用 jsonMode: true');
    assert.ok(capturedReq.prompt.includes('[S1]') && capturedReq.prompt.includes('[S2]'), '后台建图 prompt 应含分句编号');
    assert.ok(capturedReq.prompt.includes('洛玉衡：正文出现于 [S1]'), '即使图谱尚未登记洛玉衡，冷启动预扫描应通过世界书命中并提示句号');
    assert.equal(h.graph.facts.size, 1);
    const fid = [...h.graph.facts.keys()][0];
    assert.equal(h.graph.knowledgeAt('洛玉衡', fid)?.sourceType, 'ACTOR');
    assert.equal(h.graph.knowledgeAt(h.graph.activePersonaId, fid)?.sourceType, 'WITNESS');

    // 4d. 提示词契约：均含 6 类白名单与正反范例
    const silentSys = buildSilentTurnExtractionMessages({ personaName: '萧既白' })[0].content;
    for (const [label, text] of [
        ['silentSys', silentSys],
        ['extractionRules', extractionRules],
        ['calendarExtractionRules', calendarExtractionRules]
    ]) {
        assert.ok(text.includes('quoteIds'), `${label} 应说明 quoteIds`);
        assert.ok(text.includes('decision') && text.includes('reveal') && text.includes('transfer'), `${label} 应含 6 类事件白名单`);
        assert.ok(text.includes('[该记]') && text.includes('[勿拆琐事]'), `${label} 应含正反范例`);
    }
    assert.match(h.idxSandbox.apiDiagnosticLines({ protocol: 'openai', jsonMode: true, temperature: 0.1, model: 'm', elapsed: 20 }), /JSON 模式 · 温度 0\.1/);
});

test('5. 线上实测回归：多角色卡第一人称「我」、嵌套/跨段引号、男子常服防污染、续场跨楼性别与候选编号格式化', async () => {
    // 5a. 多角色/剧情卡（rawRow.name 非「旁白」）下的第一人称主角「我」+ 嵌套「照顾」+ 跨段未闭合引号
    const multiCardProse = [
        '洛玉衡冷笑道：“今日轮到我「照顾」你了。',
        '',
        '“别以为离开昆仑就能躲开，门口早有禁制。”',
        '',
        '她抱着我穿过禁制阵法进入昆仑掌门洞府内殿，将我放到寒玉云榻上。',
        '我自行脱下寝衣，心中暗骂却无力反抗。'
    ].join('\n');
    const multiCardChat = [{ is_user: false, name: '落难老祖宗', mes: multiCardProse, swipe_id: 0 }];
    const gMulti = new LongTermEpistemicGraph(null);
    const protagMulti = gMulti.bindPersona({ name1: '萧既白', chat: multiCardChat });
    gMulti.registerNpc('洛玉衡');
    const [unitMulti] = planSources({ chat: multiCardChat }, '', null);
    const [decMulti] = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡'], // 故意省略主角，验证自动预补齐
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [
                { id: 'a', category: 'location', content: '洛玉衡抱着萧既白穿过禁制阵法进入昆仑掌门洞府内殿，将其放到寒玉云榻上。', quoteIds: [3] },
                { id: 'b', category: 'state', content: '萧既白自行脱下寝衣。', quoteIds: [4] }
            ],
            grants: [
                { npcId: '洛玉衡', factId: 'a', sourceType: 'ACTOR', quoteIds: [3] },
                { npcId: '萧既白', factId: 'a', sourceType: 'WITNESS', quoteIds: [3] },
                { npcId: '萧既白', factId: 'b', sourceType: 'ACTOR', quoteIds: [4] },
                { npcId: '洛玉衡', factId: 'b', sourceType: 'WITNESS', quoteIds: [4] }
            ]
        }]
    }), [unitMulti], { chat: multiCardChat, graph: gMulti });
    assert.equal(decMulti.epistemicGrants.length, 4, '多角色卡下第一人称主角「我」与嵌套/跨段引号后的双方授权应全部写入，且对白中的「离开」不应误判为场景中断');
    assert.ok(decMulti.event.participants.includes(protagMulti.id), '遗漏在 participants 里的已核验主角应预补齐');
    // 预扫描器同样不应把多角色卡名误判为第一人称 NPC
    const multiHints = scanFloorRosterHints(indexSentences(multiCardProse), {
        graph: gMulti, floor: 0, personaName: '萧既白', cardCharName: '落难老祖宗', isUserMessage: false
    });
    const protagMultiHint = multiHints.find(h => h.isProtagonist);
    assert.ok(protagMultiHint && protagMultiHint.pronounIds.length >= 2, '多角色卡下预扫描应识别主角第一人称「我」所在句号');

    // 5b. 复现 #2 f3/f4/f5：洛玉衡打开立柜露出「男子常服」、叙事提及「血玲珑」但未到场、主角全程仅用第三人称「他」、正文含「心中醋意」
    const floor2Prose = [
        '洛玉衡抱着他穿过禁制阵法，进入无剑侍伺候的昆仑掌门洞府内殿，将其放到寒玉云榻上。',
        '洛玉衡解封内殿东侧紫檀木立柜，柜中露出十几套男子常服与寝衣，以及他半年前丢失的暖玉扳指。',
        '洛玉衡心中醋意大发，扯开他的寝衣看到血玲珑留下的暗红印记，随后褪下素白长裙邀他一同入后殿灵泉。'
    ].join('\n');
    const floor2Chat = [{ is_user: false, name: '宗门群芳录', mes: floor2Prose, swipe_id: 0 }];
    const g2 = new LongTermEpistemicGraph(null);
    g2.bindPersona({ name1: '萧既白', chat: floor2Chat });
    g2.registerNpc('洛玉衡', { profile: { identity: '昆仑剑门女掌门', status: '照顾落难的萧既白（他）' } });
    g2.registerNpc('血玲珑', { profile: { identity: '魔教妖女' } });
    const [unit2] = planSources({ chat: floor2Chat }, '', null);
    const [dec2] = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白', '血玲珑'],
            facts: [
                { id: 'f3', category: 'location', content: '洛玉衡抱着萧既白进入昆仑掌门洞府内殿并将其放到寒玉云榻上。', quoteIds: [1] },
                { id: 'f4', category: 'reveal', content: '洛玉衡解封内殿东侧紫檀木立柜，露出十几套男子常服与寝衣及萧既白的暖玉扳指。', quoteIds: [2] },
                { id: 'f5', category: 'relation', content: '洛玉衡扯开萧既白寝衣看到血玲珑留下的印记，随后褪下素白长裙邀他入灵泉。', quoteIds: [3] }
            ],
            grants: [
                { npcId: '洛玉衡', factId: 'f3', sourceType: 'ACTOR', quoteIds: [1] },
                { npcId: '萧既白', factId: 'f3', sourceType: 'WITNESS', quoteIds: [1] },
                { npcId: '洛玉衡', factId: 'f4', sourceType: 'ACTOR', quoteIds: [2] },
                { npcId: '萧既白', factId: 'f4', sourceType: 'WITNESS', quoteIds: [2] },
                { npcId: '洛玉衡', factId: 'f5', sourceType: 'ACTOR', quoteIds: [3] },
                { npcId: '萧既白', factId: 'f5', sourceType: 'WITNESS', quoteIds: [3] },
                // 安全底线：仅在正文被提及「血玲珑留下的印记」绝不可获得现场目击
                { npcId: '血玲珑', factId: 'f5', sourceType: 'WITNESS', quoteIds: [3] }
            ]
        }]
    }), [unit2], { chat: floor2Chat, graph: g2 });
    assert.equal(dec2.epistemicGrants.length, 6, '「男子常服」与「心中醋意」不应污染性别投票或阻断公开同场，f3/f4/f5 双方 6 条授权应全部写入');
    assert.ok(!dec2.epistemicGrants.some(g => g.npcId === '血玲珑'), '安全底线：仅被提及的血玲珑绝不可获授现场记忆');

    // 5c. 复现 #10 f7：续场正文仅有「她」与对白「好玉衡」，且正文出现复合词「其他」，依赖历史非秘密事实解析洛玉衡为「她」
    const floor10Prose = '萧既白指出她是自己养大的，其他闲话一概不提。她冷笑顶回称当年曾被拿灵丹吊着，坚持道：“今日必须叫一声「好玉衡」。”';
    const floor10Chat = [{ is_user: false, name: '宗门群芳录', mes: floor10Prose, swipe_id: 0 }];
    const g10 = new LongTermEpistemicGraph(null);
    g10.bindPersona({ name1: '萧既白', chat: floor10Chat });
    await g10.ingestEvent({
        event: { id: 'e2', messageId: 2, participants: ['洛玉衡', '萧既白'] },
        facts: [{ id: 'hist_f', content: '洛玉衡褪下素白长裙，萧既白乃炸天帮帮主。', isSecret: false }],
        epistemicGrants: [
            { npcId: '洛玉衡', factId: 'hist_f', sourceType: 'ACTOR' },
            { npcId: '萧既白', factId: 'hist_f', sourceType: 'WITNESS' }
        ]
    }, { skipEmbedding: true });
    const [unit10] = planSources({ chat: floor10Chat }, '', null);
    const [dec10] = decodeBatch(JSON.stringify({
        items: [{
            source: 0,
            participants: ['洛玉衡', '萧既白'],
            trackedNpcs: ['洛玉衡', '萧既白'],
            facts: [{
                id: 'f7',
                category: 'conflict',
                content: '萧既白指出洛玉衡是自己养大的；洛玉衡翻旧账并坚持要求他叫一声“好玉衡”。',
                quoteIds: [1, 2]
            }],
            grants: [
                { npcId: '萧既白', factId: 'f7', sourceType: 'ACTOR', quoteIds: [1, 2] },
                { npcId: '洛玉衡', factId: 'f7', sourceType: 'ACTOR', quoteIds: [1, 2] }
            ]
        }]
    }), [unit10], { chat: floor10Chat, graph: g10 });
    assert.equal(dec10.epistemicGrants.length, 2, '续场无全名且正文含「其他」时，应通过历史非秘密事实稳定识别「她」并同时写入双方');

    // 5d. 安全底线验证：纯内心独白「心里想着」与叙事真实「离开」必须仍然拦截；落选回填候选编号格式化为「候选 #N」
    const mindReadVerify = npcGrantVerifier('林舟站在桌旁。苏晴心里想着今晚偷偷辞职。', null, ['林舟', '苏晴']);
    assert.notEqual(
        mindReadVerify({ npcId: '林舟', sourceType: 'WITNESS', quote: '苏晴心里想着今晚偷偷辞职。' }, { content: '苏晴打算今晚辞职。' }),
        '',
        '安全底线：纯内心想法「心里想着」绝不可凭同场授给旁人'
    );
    const leftVerify = npcGrantVerifier('林舟坐在桌边，随后离开了房间。苏晴把蓝信封放到桌上。', null, ['林舟', '苏晴']);
    assert.notEqual(
        leftVerify({ npcId: '林舟', sourceType: 'WITNESS', quote: '苏晴把蓝信封放到桌上。' }, { content: '苏晴把蓝信封放到桌上。' }),
        '',
        '安全底线：叙事中的真实离场必须继续阻断目击'
    );
    const audit = createWriteAudit('原楼 第1段');
    auditWrite(audit, null, 0, { factId: 'eg-backfill:["chat",0]:0/1' }, '事实筛选', '未入图', '本场事实无任何角色通过知情核验，未写入矩阵', true, { local: true });
    auditWrite(audit, null, 0, { factId: 'eg-backfill:["chat",0]:0/1', npcId: '萧既白', sourceType: 'ACTOR' }, '引文核验', '未写入', '引文未包含获知者', true, { local: true });
    assert.equal(audit.rows[0].factId, '候选 #2', '落选回填候选编号应格式化为可读的「候选 #2」');
    assert.equal(audit.rows[1].factId, '候选 #2', '同条落选候选的事实筛选与引文核验应保持一致编号以便分组');
    assert.doesNotMatch(JSON.stringify(audit), /eg-backfill:/, '审计日志不应暴露原始内部存储键 eg-backfill:');
});

