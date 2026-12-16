import assert from 'node:assert/strict';
import test from 'node:test';
import { LongTermEpistemicGraph as Graph } from '../long_term_graph_rag.js';
import { reviewTurn } from '../turn_review.js';

const key = '沈星交出了钥匙。';
const promise = '陆离答应明天把账本交给林舟。';
const ledger = '陆离收好了账本。';
const floor = 8, participants = ['沈星', '陆离', '陈岚'];

async function setup(rows = []) {
    const graph = new Graph();
    graph.registerNpc('沈星', '沈星', ['星姐']);
    const event = { id: 'main', participants, messageId: floor, floorStamp: 'here', swipe: 0 };
    const facts = rows.map(([content, , extra], i) => ({ id: 'a' + i, content, ...extra }));
    const epistemicGrants = rows.flatMap(([, ids], i) =>
        (ids || []).map(npcId => ({ factId: facts[i].id, npcId, sourceType: 'ACTOR' })));
    await graph.ingestEvent({ event, facts, epistemicGrants });
    const scan = (prose, raw = '', options = {}) => {
        const { gaps } = reviewTurn({ graph, event: graph.events.get('main'), floor, prose, raw, ...options });
        for (const gap of gaps) assert.equal(prose.slice(gap.start, gap.start + gap.text.length), gap.text);
        return gaps;
    };
    return { graph, scan };
}

test('逐句检查末尾的漏记，已有事实、氛围、无新增回合不触发复查', async () => {
    const { graph, scan } = await setup([[key, ['沈星']]]);
    const before = graph.graphVersion;
    const text = '🚤 船靠岸了。\n' + key + '无言。'.repeat(1400) + promise;
    assert.deepEqual(scan(text), [{ kind: 'fact', text: promise, start: text.indexOf(promise), sceneId: 'main' }]);
    const long = scan(key + '雨'.repeat(12000) + promise);
    assert.equal(long.length, 1);
    assert.ok(long[0].text.endsWith(promise) && long[0].text.length <= 1200);
    assert.deepEqual(scan(key + '  陆离望着窗外。'), []);
    assert.deepEqual(scan('沈星点了点头。'), []);
    assert.equal(graph.graphVersion, before);
    assert.equal(graph.commitments.size, 0);
    assert.equal(graph.facts.size, 1);
});

test('小总结只辅助定位正文里证据较弱的变化，摘要专有内容不能产生补抽文本', async () => {
    const { scan } = await setup([[key, ['沈星']]]);
    const prose = key + ledger;
    assert.deepEqual(scan(prose), []);
    for (const tag of ['ta_record', 'tw_record']) {
        const raw = '<' + tag + '>账本已归陆离。摘要独有的暗号是海风。陆离还交出了银票。</' + tag + '>';
        const gaps = scan(prose, raw);
        assert.deepEqual(gaps.map(g => g.text), [ledger]);
        assert.doesNotMatch(JSON.stringify(gaps), /海风|银票/);
        assert.deepEqual(scan(key, raw), []);
        assert.deepEqual(scan(prose, '<' + tag + '>陆离交出了银票。</' + tag + '>'), []);
        assert.deepEqual(scan('陆离在渡口收好了账本。', '<' + tag + '>陆离在渡口吹风。</' + tag + '>'), []);
        assert.deepEqual(scan(prose, '<thinking>' + raw + '</thinking>'), []);
        assert.deepEqual(scan(prose, '<' + tag + '><ta_user_record>我收好账本。</ta_user_record></' + tag + '>'), []);
    }
});

test('逐条核对已记录的事实，只定位明确行动的当事人，修复后不再命中', async () => {
    const { graph, scan } = await setup([[key, ['沈星']], [ledger]]);
    const expected = [{ kind:'grant', text:ledger, start:key.length, factId:'a1', sceneId:'main', npcId:'陆离' }];
    assert.deepEqual(scan(key + ledger), expected);
    assert.deepEqual(scan(key + ledger, '', { report: { refusedGrantObjects: [{ npcId:'陆离', factId:'bad' }] } }), expected);
    graph.grantKnowledge({ npcId:'陆离', factId:'a1', sourceType:'ACTOR', learnedAtMsg: floor });
    assert.deepEqual(scan(key + ledger), []);
    graph.revokeKnowledge('陆离', 'a1');
    assert.deepEqual(scan(key + ledger), [], '人工撤销不能被自动补回');
});

test('改期、履行与新约定需核对本次变更记录，不能被一条普通事实代替', async () => {
    for (const line of [promise, '陆离将约定改到后天。', '陆离如约交还了账本。', '陆离取消了这次约会。']) {
        const { graph, scan } = await setup([[line, ['陆离']]]);
        assert.deepEqual(scan(line).map(g => [g.kind, g.factId]), [['commitment', 'a0']]);
        assert.deepEqual(scan(line, '', { autoCommitments:false }), []);
        const prior = graph.addCommitment({ knowers:['陆离'], content:'交还账本', createdAtMsg:floor - 1 });
        assert.deepEqual(scan(line).map(g => g.kind), ['commitment']);
        graph.resolveCommitment(prior.id, { floor, status:'fulfilled', quote:line, factId:'a0', knowers:['陆离'] });
        assert.deepEqual(scan(line), []);
    }
});

test('转述只检查有收听依据的角色，在场者和旁观者不会被统一补授', async () => {
    const message = '沈星告诉陆离，账本被藏进了旧仓库。';
    const { scan } = await setup([[message, ['沈星']]]);
    assert.deepEqual(scan(message).map(g => [g.kind,g.npcId]), [['grant', '陆离']]);
    assert.deepEqual(scan('沈星告诉陆离，账本被藏进了旧仓库，但陆离没有听见。'), []);
    assert.deepEqual(scan('陈岚在场。' + message).map(g => g.npcId), ['陆离']);
});

test('传递内容里提到的第三人不当作亲历者，转述别人的承诺不直接登记', async () => {
    const line = '沈星告诉陆离，陈岚答应明天交出钥匙。';
    const { scan } = await setup([[line, ['沈星']]]);
    assert.deepEqual(scan(line).map(g => [g.kind,g.npcId]), [['grant','陆离']]);
});

test('物品变动命中旧约定时复查履约，没有相关约定则不补', async () => {
    const { graph, scan } = await setup([[key, ['沈星']]]);
    for (const triggerItems of [['铜币'],['钥匙']]) {
        graph.addCommitment({ content:'答应交出' + triggerItems[0], knowers:['沈星'], triggerItems, createdAtMsg:1 });
        assert.deepEqual(scan(key).map(g => g.kind), triggerItems[0] === '钥匙' ? ['commitment'] : []);
    }
});

test('同一物件的双向交付、同句并列多个动作仍分别核验', async () => {
    const first = '沈星把钥匙交给了陆离。', second = '陆离把钥匙交给了沈星。';
    const { scan } = await setup([[first, ['沈星','陆离']]]);
    assert.deepEqual(scan(first + second).map(g => g.text), [second]);
    assert.deepEqual(scan(first.slice(0,-1) + '，' + promise).map(g => g.text), [promise]);
    const later = await setup([[ledger, ['陆离']]]);
    assert.deepEqual(later.scan(ledger + promise).map(g => [g.kind,g.text]), [['fact', promise]]);
});

test('别名复用角色 ID，禁止借旧场景授权，交叉检查不修改存档', async () => {
    const line = '星姐交出了钥匙。';
    const { graph, scan } = await setup([[ledger, ['陆离']]]);
    const first = { id:'segment0', messageId:floor, segmentOf:'main', segmentIndex:0,
        participants:['沈星'], floorStamp:'here', swipe:0 };
    await graph.ingestEvent({ event:first, facts:[{ id:'earlier', content:line }] });
    graph.facts.get('earlier').segmentIndex = 0;
    graph.events.get('main').segmentIds = [first.id];
    const before = JSON.stringify(graph.serialize());
    assert.deepEqual(scan(line + ledger), [{ kind:'grant', text:line, start:0, factId:'earlier', sceneId:first.id, segmentIndex:0, npcId:'沈星' }]);
    assert.equal(JSON.stringify(graph.serialize()), before);
    graph.events.get(first.id).swipe++;
    assert.deepEqual(scan(line + ledger).map(g => g.kind), ['fact']);
});

test('有依据的状态、关系、传递、线索变化可独立触发，保留同楼同类不同物件', async () => {
    const { scan } = await setup([[key, ['沈星']]]);
    for (const line of ['沈星交出了铜币。', '陆离右手骨折。', '陈岚被任命为队长。', '沈星和陆离彻底决裂。',
        '陆离转告陈岚，仓库已上锁。', '陈岚查明了火灾的真相。', '陆离发现了新的线索。']) {
        assert.deepEqual(scan(key + line).map(g => g.text), [line]);
    }
});

test('假设、否定、提议、私密信息和普通角色状态不误报', async () => {
    const { scan } = await setup([[key, [], { isSecret:true }], [ledger, [], { requiresAbilities:['读心'] }]]);
    const summary = '<ta_record>' + key + promise + ledger + '</ta_record>';
    for (const line of [key, ledger, '陆离没有答应明天交账本。', '假如陆离交出账本呢？', '沈星计划交付账本。',
        '陈岚心想，还是交出账本吧。', '没人知道沈星交出了账本。', '陆离提议交还密信。', '沈星回忆起交付密信的那天。',
        '沈星想起明天的约定。', '沈星的承诺让陈岚十分失望。', '沈星只是提到交付密信的约定。',
        '陆离，请把账本交给林舟。', '陆离决定把钥匙交给沈星。', '沈星要求陈岚归还密信。',
        '<ta_npc_inner>' + promise + '</ta_npc_inner>', '<ta_choices>' + promise + '</ta_choices>',
        '<tw_record>' + promise + '</tw_record>', '<!--' + promise + '-->', '陈岚只是站在一旁。']) {
        assert.deepEqual(scan(line, summary), [], line);
    }
});
