// Haro runtime · Admission and recovery markers for this tab's task queue.
// Markers are diagnostics, never permission to issue a second paid call.
// No prompt, model name, source quote, identity, endpoint or credential is stored.
const kinds = new Set(['graph','profiles','quality','judge','chapter','vector','backfill','repair','reindex']);
const maxAge = 86400000;
function journalKey(chatId) {
    return 'haro:inflight:1:' + encodeURIComponent(chatId);
}
function writeMarkers(chatId, tasks) {
    try {
        const key = journalKey(chatId);
        const items = [];
        for (const token of tasks) {
            if (token.chatId !== chatId || !kinds.has(token.phase) || !token.started) continue;
            items.push({ phase:token.phase, floor:token.floor, started:token.started });
        }
        if (items.length) globalThis.sessionStorage?.setItem(key,JSON.stringify(items.slice(-16)));
        else globalThis.sessionStorage?.removeItem(key);
    } catch { /* The graph has separate durable source and recovery receipts. */ }
}

export function interruptedTasks(chatId) {
    try {
        const key = journalKey(chatId);
        const previous = JSON.parse(globalThis.sessionStorage?.getItem(key) || '[]');
        globalThis.sessionStorage?.removeItem(key);
        return Array.isArray(previous) ? previous.slice(-16).filter(t => kinds.has(t?.phase) &&
            Number.isSafeInteger(t.floor) && Number.isFinite(t.started) &&
            t.started <= Date.now() && Date.now() - t.started < maxAge)
            .map(({phase, floor}) => ({phase, floor})) : [];
    } catch { return []; }
}

export function createTaskRegistry() {
    const tasks = new Set();
    let sequence = 0;
    const start = token => {
        if (!tasks.has(token) || token.started) return false;
        token.started = Date.now();
        if (kinds.has(token.phase)) writeMarkers(token.chatId,tasks);
        return true;
    };
    const finish = token => {
        if (!tasks.delete(token)) return false;
        if (token.started && kinds.has(token.phase)) writeMarkers(token.chatId,tasks);
        return true;
    };
    function register(chatId,phase,{floor=-1, owner=null}={}) {
        const token = { id:++sequence, chatId, phase, floor:Number.isInteger(floor)?floor:-1, owner, started:0 };
        tasks.add(token);
        return token;
    }
    function cancel() {
        for (const token of [...tasks]) {
            if (token.owner) {
                token.owner.stop=true;
                token.owner.controller?.abort();
            }
            finish(token);
        }
    }
    function snapshot(chatId) {
        const rows=[];
        for (const t of tasks) if (t.chatId===chatId) rows.push({
            id:t.id, phase:t.phase, floor:t.floor, status:t.started?'running':'queued',
            elapsed:t.started ? Math.max(0,Date.now()-t.started) : 0
        });
        return rows;
    }
    return {tasks,register,start,finish,cancel,snapshot};
}
