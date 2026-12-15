import assert from 'node:assert/strict';
import { LongTermEpistemicGraph } from '../long_term_graph_rag.js';
import { floorStamp } from '../backfill.js';
import { analysisSnapshot } from '../analysis_snapshot.js';

const graph = new LongTermEpistemicGraph({ enabled: false });
const chat = ['共同见证', '密信', '听说', '换页', '未来'].map(mes => ({ name: '甲', mes }));
const context = { chat, chatId: '这段聊天' };
const env = { graph, context, activeChat: context.chatId, enabled: true, speaker: '乙', access: 'public' };
const read = (patch = {}) => analysisSnapshot(env, { chatId: context.chatId, toIndex: 3, ...patch });
const npc = { perspective: 'npc', npcId: '乙' };
const director = { perspective: 'director' };
for (let i = 0; i < chat.length; i++) {
    const participants = i === 1 ? ['甲'] : ['甲', '乙'];
    const id = 'fact' + i;
    await graph.ingestEvent({
        event: { id: 'event' + i, messageId: i, floorStamp: floorStamp(chat[i]), participants },
        facts: [{ id, content: '证据' + i, isSecret: i === 1 }],
        epistemicGrants: participants.map(npcId => ({ npcId, factId: id, sourceType: 'ACTOR' })),
    });
}
graph.knowledgeEdges.get('乙').set('fact1', { sourceType: 'HEARSAY', learnedAtMsg: 2, distortedContent: '她听到的版本' });
graph.updateNpcRelation('乙', '甲', { stance: '信任' }, { floor: 0 });
graph.updateNpcRelation('乙', '甲', { stance: '怀疑' }, { floor: 4 });
graph.addCommitment({ content: '见面', knowers: ['乙'], createdAtMsg: 2 });
graph.addCommitment({ content: '藏好', knowers: ['甲'], createdAtMsg: 1 });
const version = graph.graphVersion;
assert.equal(read({ chatId: '其他聊天' }), null);
assert.equal(read({ toIndex: 5 }), null);
assert.equal(read({ fromIndex: 4 }), null);
assert.equal(read(npc), null);
assert.equal(read(director), null);
assert.match(read().text, /证据0/);
assert.doesNotMatch(read().text, /证据[14]|听到|信任|藏好/);
assert.deepEqual(read().blockedIndices, [1]);
env.access = 'npc';
assert.equal(read({ ...npc, npcId: '甲' }), null);
assert.doesNotMatch(read({ ...npc, toIndex: 1 }).text, /她听到|证据1|见面/);
assert.match(read(npc).text, /转述.*她听到的版本/);
assert.match(read(npc).text, /信任/);
assert.match(read(npc).text, /见面/);
assert.doesNotMatch(read(npc).text, /证据1|怀疑|藏好|证据4/);
assert.doesNotMatch(read({ ...npc, fromIndex: 3 }).text, /听到|信任|见面/);
assert.ok(read({ ...npc, maxChars: 20 }).text.length <= 20);
assert.ok(read({ ...npc, maxChars: 20 }).truncated);
env.access = 'director';
assert.match(read(director).text, /证据1/);
assert.doesNotMatch(read(director).text, /证据4|怀疑/);
chat[3].extra = { transam_history_window: { compact: '缩写', original: chat[3].mes } };
chat[3].mes = '缩写';
assert.match(read().text, /证据3/);
chat[3].is_system = true;
assert.doesNotMatch(read(director).text, /证据3/);
chat[3].extra.transam_summary_hidden = true;
assert.match(read(director).text, /证据3/);
chat[3].mes = '已换页';
assert.doesNotMatch(read(director).text, /证据3/);
graph.events.get('event0').backfill = { refs: [[0, floorStamp(chat[0])]], sourceDeleted: true };
assert.doesNotMatch(read(director).text, /证据0/);
assert.equal(graph.graphVersion, version);
chat.push({ is_user: true, mes: '问题' }, { mes: '<ta_graph_delta>等待建图</ta_graph_delta>' });
assert.ok([5, 6].every(i => read({ toIndex: 6 }).blockedIndices.includes(i)));
env.busy = true;
assert.equal(read(), null);
env.busy = false;
env.access = 'public';
// One shared event plus an inner thought. Only the verified fact goes to
// the writer, and the raw message and loose reminders stay quarantined.
chat.push({ name: '旁白', mes: '两人都看到了纸屑。<ta_inner>未说出口</ta_inner>' });
const mixed = chat.length - 1;
await graph.ingestEvent({
    event: {id: 'mixed', messageId: mixed, participants: ['甲','乙'], floorStamp: floorStamp(chat[mixed])},
    facts: [{id: 'shown', content: '两人都看到了纸屑。'}, {id: 'hidden', isSecret: true, content: '未说出口'}],
    epistemicGrants: [
        {npcId:'甲',factId:'shown',sourceType:'ACTOR'},
        {npcId:'乙',factId:'shown',sourceType:'WITNESS'},
        {npcId:'甲',factId:'hidden',sourceType:'ACTOR'},
    ],
});
graph.addCommitment({createdAtMsg:mixed, knowers:['甲','乙'], content:'无独立来源的提醒'});
const write = () => read({ fromIndex: mixed, toIndex: mixed, writing: true });
assert.deepEqual(write().blockedIndices, [mixed]);
assert.deepEqual(write().writer.rows.map(r => r.text), ['两人都看到了纸屑。']);
assert.doesNotMatch(JSON.stringify(write()), /未说出口|无独立来源/);
graph.knowledgeEdges.get('乙').get('shown').sourceType = 'HEARSAY';
assert.deepEqual(write().writer.rows, []);
graph.knowledgeEdges.get('乙').get('shown').sourceType = 'WITNESS';
chat[mixed].mes = '更换了正文';
assert.deepEqual(write().writer.rows, []);
env.access = 'off';
assert.equal(read(), null);
console.log('[PASS] Haro analysis snapshots · role, cutoff, permissions, stamps, edit, archive, budget');
