// Bind TRANS-AM entries and multi-stage summaries to their original selected rows.
import { TRANSAM_BIG_SUMMARY_KEY as META } from './transam_bridge.js';
import { rowData, hasManualHideMark, floorStamp, sourceHash } from './floor_source.js';

export function bookSources(bookName, book, chat) {
    const entries = Object.values(book?.entries || {});
    const strip = s => s.replace(/\n未决事项：[^\n]*/g, '').trim();
    const rows = Array.isArray(chat) ? chat : [];
    const archivedByOrigin = new Map();
    for (let curIdx = 0; curIdx < rows.length; curIdx++) {
        const row = rows[curIdx];
        if (!row) continue;
        const mark = rowData(row).mark;
        if (mark?.batch && Number.isInteger(mark.floor)) {
            archivedByOrigin.set(JSON.stringify([mark.batch, mark.floor]), { curIdx, row });
        }
    }
    const valid = [];
    for (const e of entries) {
        const m = e.extra?.[META];
        if (!m?.batch || m.isPending || m.stageId || (e.disable && !m.closedByStage) ||
            !Array.isArray(m.source) || !m.source.length || typeof e.content !== 'string') continue;
        const mappedRefs = [];
        let hasHidden = false;
        let allMatched = true;
        for (const pair of m.source) {
            if (!Array.isArray(pair)) { allMatched = false; break; }
            const [origFloor, stamp] = pair;
            if (!Number.isInteger(origFloor)) { allMatched = false; break; }
            const hit = archivedByOrigin.get(JSON.stringify([m.batch, origFloor]));
            if (!hit || hasManualHideMark(hit.row) || floorStamp(hit.row) !== stamp) { allMatched = false; break; }
            if (hit.row.is_system || hit.row.is_hidden) hasHidden = true;
            mappedRefs.push([hit.curIdx, stamp]);
        }
        if (!allMatched || !hasHidden) continue;
        valid.push({
            key: JSON.stringify(['book', bookName, m.batch, m.index]),
            text: strip(e.content),
            refs: mappedRefs,
            stableRefs: m.source,
            contributingBatches: [m.batch],
            disabled: e.disable,
            m
        });
    }
    valid.sort((a,b) => a.refs[0][0] - b.refs[0][0] || a.m.index - b.m.index);
    const stages = entries.filter(e => e.extra?.[META]?.stageId);
    let result = valid;
    for (const stage of stages) {
        const sm = stage.extra?.[META];
        if (stage.disable && stage.content?.trim()) {
            const covered = result.filter(s => s.m?.closedByStage === sm.stageId);
            // 第二轮#6: 按三红原始楼层号和条目序号排序计算阶段签名，避免删早期楼层后新批次复用低楼层号导致哈希顺序漂移
            const coveredByOrigin = [...covered].sort((a, b) =>
                ((a.stableRefs?.[0]?.[0] ?? a.refs[0][0]) - (b.stableRefs?.[0]?.[0] ?? b.refs[0][0])) ||
                ((a.m?.index ?? 0) - (b.m?.index ?? 0))
            );
            let h = 2166136261;
            for (const s of coveredByOrigin) h = sourceHash(JSON.stringify([s.m.batch, s.m.index, s.stableRefs || s.refs, s.text]), h);
            if (coveredByOrigin.length && sm.signature === coveredByOrigin.length + ':' + h.toString(16) &&
                coveredByOrigin.every(s => s.disabled)) {
                const refs = [...new Map(covered.flatMap(s => s.refs))];
                const stableRefs = [...new Map(coveredByOrigin.flatMap(s => s.stableRefs || s.refs))];
                const contributingBatches = [...new Set(coveredByOrigin.map(s => s.m?.batch).filter(Boolean))];
                const coveredSet = new Set(covered);
                result = [...result.filter(s => !coveredSet.has(s)), { key: JSON.stringify(['stage', bookName, sm.stageId]), refs, stableRefs, contributingBatches, text: stage.content }];
            }
        }
    }
    return result.sort((a, b) => a.refs[0][0] - b.refs[0][0]);
}
