// Generation evidence is independent of UI log retention.
import { floorStamp, rowData, isReadableChatRow } from './floor_source.js';

export function pairedPlayer(prev, { allowArchived = false } = {}) {
    return prev?.is_user && isReadableChatRow(prev, { allowArchived, allowUser: true })
        ? { userStamp: floorStamp(prev), userSwipe: prev.swipe_id ?? 0 }
        : { userStamp: null, userSwipe: null };
}

export function matchesTurn(event, source) {
    return event && source && event.floorStamp === source.stamp && event.swipe === source.swipe &&
        event.userStamp === source.userStamp && event.userSwipe === source.userSwipe;
}

// Cache the filtered fingerprint per host message. A long chat should not
// allocate another full transcript every time a pending job revalidates.
const storyKeys=new WeakMap();
const NON_STORY_META_RE = /<(ta_record|ta_plan|ta_hub|ta_choices|ta_meta|ta_graph_delta|haro_graph_delta|eg_graph_delta)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
function sourceKey(row) {
    if (!row) return '';
    const {role,text}=rowData(row);
    const key=JSON.stringify([role,row.name,row.swipe_id??0,row.force_avatar,row.personaId]);
    const cached=storyKeys.get(row);
    if (cached && cached.text===text && cached.key===key) return cached.stamp;
    let story = String(text || '');
    if (role === 'assistant') {
        story = /<ta_zh\b/i.test(story)
            ? story.replace(/(<\/ta_zh\s*>)([\s\S]*)/i, (_, end, suffix) => end + suffix.replace(NON_STORY_META_RE, ''))
            : story.replace(NON_STORY_META_RE, '');
    }
    const stamp=floorStamp({name:key,mes:story});
    storyKeys.set(row,{text,key,stamp});
    return stamp;
}
export function judgePrefix(ctx,floor) {
    const rows=ctx.chat.slice(0,floor).map(sourceKey);
    return floorStamp({mes:JSON.stringify([ctx.name1,ctx.user_avatar||ctx.userAvatar,ctx.personaId,rows])});
}

export function realtimeEventAt(targetGraph, floor, eventId = '') {
    const matches = ev => ev?.messageId === floor && !ev.backfill && !ev.npcRepair && !ev.segmentOf;
    const event = targetGraph.events.get(eventId || 'evt_msg_' + floor);
    if (matches(event)) return event;
    if (targetGraph.coveredFloors.has(floor) || targetGraph.messagePresence?.has(floor)) {
        for (const ev of targetGraph.events.values()) if (matches(ev) && ev.deltaStamp) return ev;
    }
    return null;
}
