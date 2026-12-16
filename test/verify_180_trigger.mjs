import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { commitmentTimeStage as stage } from '../commitment_time.js';
import { matchProactiveCommitments } from '../epistemic_feedback.js';

const meet = {
    id:'meeting', status:'open', createdAtMsg:10, createdStoryTime:'10月14日 12:20',
    content:'沈星答应明晚在老茶馆交还铜钥匙', knowers:['沈星'], withNpcs:['陆离'],
    triggerLocation:'老茶馆', triggerItems:['铜钥匙'], triggerTime:'明晚'
};
const query = (ctx, ...rows) => matchProactiveCommitments(
    new Map((rows.length ? rows : [meet]).map(c => [c.id, c])),
    { resolvedNpc:'沈星', currentMsgId:24, ...ctx }
);
const signal = (ctx, ...rows) => query(ctx, ...rows).map(m => m.signal);

test('日期与时段从立约时的剧情时间起算，跨月、跨年、闰日与日序互不串用', () => {
    for (const [when, origin, now, expected] of [
        ['明晚', '10月14日', '10月14日 19:00', ''],
        ['明晚', '10月14日', '10月15号 19:00', 'due'],
        ['1月1日', '12月30日', '12月31日 19:00', ''],
        ['1月1日', '12月30日', '1月1日 19:00', 'due'],
        ['明天上午', '十月十四日', '10月15日 10:00', 'due'],
        ['明早', '12月31日 晚上', '1月1号 08:00', 'due'],
        ['三天后', '2026/12/29 周二 21:30', '2027/01/01 周五 10:30', 'due'],
        ['两日后', '2024年2月28日', '2024年3月1日 12:00', 'due'],
        ['次日', '2026-02-28', '2026-03-01', 'due'],
        ['三天后', '第十二天·上午', '第十五日 14:00', 'due'],
        ['后天', 'Day 12', '第15天·上午', 'late'],
        ['明晚', '第1天', '10月15日 20:00', ''],
        ['明晚', '', '第2日 19:29', ''],
        ['明晚', '星纪三年 霜月初八 21:40', '星纪三年 霜月初九 21:40', ''],
        ['明晚', '第1楼', '第180楼', ''],
        ['明晚', '第2天', '第3天', ''],
        ['2026年2月29日', '', '2026年3月1日', ''],
        ['第3天·子时', '', '第3天·子时', 'due'],
        ['第3天·子时', '', '第3天·下午', ''],
        ['下次见面', '', '10月15日 20:00', ''],
    ]) assert.equal(stage(when, origin, now), expected, [when, origin, now].join(' / '));
});

test('时钟支持半点、下午和全角数字，临近、到期和经过时间仅改变提示原因', () => {
    for (const [when, now, expected] of [
        ['明晚八点半', '第3天 16:00', ''],
        ['明晚八点半', '第3天 20:00', 'near'],
        ['明天下午三点半', '第3天 15:30', 'due'],
        ['明天２０：００', '第3天 21:00', 'late'],
        ['明天晚上八点', '第3天·晚上', ''],
        ['第3天 00:10', '第2天 23:50', 'near'],
        ['明天晚上八点', '第3天 20:12', 'due'],
        ['明天下午', '第3天 19:00', 'late'],
    ]) assert.equal(stage(when, '第2天 09:00', now), expected, when + ' / ' + now);
    const late = query({currentStoryTime:'10月16日 10:00'});
    assert.equal(late[0].signal,'late');
    assert.match(late[0].reasons[0], /待核实/);
    assert.equal(meet.status,'open');
});

test('真实到场、当轮追问、时段和物品可唤醒，提及地点、计划和否定不会冒充到场', () => {
    assert.deepEqual(signal({queryText:'去散步吗？', currentMsgId:11}), []);
    assert.deepEqual(signal({queryText:'还记得那本书吗？', currentMsgId:11}), []);
    assert.deepEqual(signal({queryText:'昨晚顾远抵达了老茶馆。'}), []);
    assert.deepEqual(signal({queryText:'陆离已经离开。', presentNpcs:['沈星','陆离']}), []);
    assert.deepEqual(signal({queryText:'今天不要去老茶馆。', currentLocation:'客栈'}), []);
    assert.deepEqual(signal({queryText:'我昨天去过老茶馆。'}), []);
    assert.deepEqual(signal({queryText:'如果明天林舟遇到陆离再说。'}), []);
    assert.deepEqual(signal({queryText:'不要告诉陆离，他还在外地。'}), []);
    assert.deepEqual(signal({queryText:'我走进了老茶馆。'}), ['loc']);
    assert.deepEqual(signal({queryText:'我刚到老茶馆。'}), ['loc']);
    assert.deepEqual(signal({queryText:'我提到老茶馆。'}), []);
    assert.deepEqual(signal({queryText:'我想问约定的报酬呢？',currentMsgId:11}), []);
    assert.deepEqual(signal({queryText:'还记得之前的约定吗？',currentMsgId:80}), ['ask']);
    assert.deepEqual(signal({currentStoryTime:'10月15日 19:00', currentMsgId:150}), ['due']);
    assert.deepEqual(signal({queryText:'我拿起铜钥匙。'}), ['item']);
    assert.deepEqual(signal({queryText:'陆离来访。'}), ['who']);
    assert.deepEqual(signal({queryText:'还记得跟陆离的约定吗？'}), ['ask']);
    assert.deepEqual(signal({queryText:'我捡起铜钥匙。\n去散步吗？'}), []);
    const scene = {currentStoryTime:'10月15日 19:00', currentLocation:'老茶馆二楼', presentNpcs:['沈星','陆离']};
    assert.deepEqual(signal(scene), ['due+loc+who']);
    assert.deepEqual(signal({...scene,currentMsgId:25}), ['due+loc+who']);
    assert.deepEqual(signal({...scene,currentMsgId:9}), []);
    assert.deepEqual(signal({...scene,resolvedNpc:'陆离'}), []);
    for (const status of ['fulfilled','cancelled','breached']) assert.deepEqual(signal(scene,{...meet,status}), []);
});

test('前置条件只能由本人有效证据支持，不能靠许诺或追问自行成立', () => {
    const promise = {...meet, condition:'等找到铜钥匙后'};
    const ctx = {currentLocation:'老茶馆', queryText:'今天会找到铜钥匙。'};
    assert.deepEqual(signal(ctx,promise), []);
    for (const fact of ['沈星并没有找到铜钥匙。','如果沈星找到铜钥匙就出发。','沈星承诺找到铜钥匙。']) {
        assert.deepEqual(signal({...ctx, availableFacts:[fact]},promise), []);
    }
    assert.deepEqual(signal({availableFacts:['沈星昨晚已经找到了铜钥匙。']},promise), ['condition']);
    const heal = {...meet, condition:'等沈星伤好后', status:'partial'};
    assert.deepEqual(signal({availableFacts:['沈星的伤口已经痊愈。']},heal), ['condition']);
    assert.deepEqual(signal({availableFacts:['沈星的伤好转了一点。']},heal), []);
    const meeting = {...meet, condition:'下次见面', status:'progress'};
    assert.deepEqual(signal({currentLocation:'老茶馆'},meeting), []);
    assert.deepEqual(signal({presentNpcs:['沈星','陆离']},meeting), ['who']);
});

test('仅在明确追问时回看一条近期承诺，默认不超过两条，保持稳定得分顺序', () => {
    const rows = [meet,{...meet,id:'second',createdAtMsg:12},{...meet,id:'third',createdAtMsg:13}];
    const selection = ctx => query(ctx,...rows).map(row => row.commitment.id);
    assert.deepEqual(selection({queryText:'我们说好的呢？'}), ['third']);
    assert.deepEqual(selection({currentLocation:'老茶馆'}), ['third','second']);
    assert.deepEqual(selection({currentLocation:'老茶馆',maxResults:0}), []);
});

test('每人独立冷却，到期越过临近提醒，未获知履约者仍可追问，删掉履约楼恢复', () => {
    const graph = new LongTermEpistemicGraph();
    graph.registerNpc('沈星');
    graph.registerNpc('陆离');
    graph.addCommitment({id:'meet',content:'沈星和陆离明晚八点半会面。',knowers:['沈星','陆离'],
        triggerTime:'明晚八点半',createdAtMsg:10,createdStoryTime:'10月14日 12:00'});
    const probe = (time,floor,npc='沈星') => graph.getProactiveCommitmentsForNpc(npc,
        {currentMsgId:floor,currentStoryTime:'10月15日 '+time}).map(x=>x.signal);
    assert.deepEqual(probe('20:00',15), ['near']);
    graph.recordCommitmentReminders(16,[{id:'meet',npcId:'沈星',signal:'near'}]);
    assert.deepEqual(probe('20:05',17), []);
    assert.deepEqual(probe('20:05',17,'陆离'), ['near']);
    assert.deepEqual(probe('20:30',18), ['due']);
    graph.resolveCommitment('meet',{floor:19,status:'fulfilled',knowers:['沈星']});
    assert.deepEqual(probe('21:05',20), []);
    assert.deepEqual(probe('21:05',20,'陆离'), ['late']);
    graph.rollbackFloor(19);
    assert.deepEqual(probe('21:05',20), ['late']);
});
