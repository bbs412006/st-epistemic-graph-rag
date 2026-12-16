// Geometry in the relationship view's 326 × 284 SVG coordinate system.
const width = 326, height = 284;
const maxNodes = 9;
const round = n => Math.round(n * 100) / 100;

// Large graphs need room for both endpoints of a search result, even when
// neither one belongs to the current page.
export const pageSize = m => m.group.length > maxNodes ? maxNodes - 3 : maxNodes - 1;

// Keep the first character at twelve o'clock. Place neighbours together to
// avoid long chords through the middle. A selection change never reorders
// an existing set of people.
function arrange(ids, adjacent) {
    const n = ids.length;
    if (n < 4) return;
    function cost() {
        let total = 0;
        for (let i = 0; i < n; i++) {
            const neighbours = adjacent.get(ids[i]);
            for (let j = i + 1; j < n; j++) {
                if (neighbours.has(ids[j])) total += Math.min(j - i, n - (j - i)) ** 2;
            }
        }
        return total;
    }
    const swap = (i, j) => { [ids[i], ids[j]] = [ids[j], ids[i]]; };
    let best = cost();
    // At most eight nodes. Each accepted swap strictly shortens the score.
    for (;;) {
        let move;
        for (let i = 1; i < n - 1; i++) {
            for (let j = i + 1; j < n; j++) {
                swap(i, j);
                const score = cost();
                swap(i, j);
                if (score < best) {
                    best = score;
                    move = [i, j];
                }
            }
        }
        if (!move) return;
        swap(...move);
    }
}

// Thin only dense views. Include every edge incident to the focus, then
// retain the bridges to further people. Filtering the original directed
// records also keeps reciprocal arrows together without inventing a reverse.
function focusLinks(m, shown, links, focus) {
    const parent = new Map();
    for (const root of [focus, ...shown]) {
        if (!shown.has(root) || parent.has(root)) continue;
        parent.set(root, null);
        const queue = [root];
        for (const a of queue) {
            for (const b of m.adjacent.get(a)) {
                if (!shown.has(b) || parent.has(b)) continue;
                parent.set(b, a);
                queue.push(b);
            }
        }
    }
    return links.filter(([a, b]) => parent.get(a) === b || parent.get(b) === a);
}

export function layout(m, selected, page, previous) {
    const count = pageSize(m);
    const first = 1 + page * count;
    const shown = new Set([m.center, ...m.group.slice(first, first + count)]);
    for (const id of selected) if (m.linked.has(id)) shown.add(id);
    for (const id of shown) {
        if (shown.size >= maxNodes) break;
        const bridge = m.parent.get(id);
        if (bridge) shown.add(bridge);
    }
    const n = shown.size - 1;
    // An odd number of outer nodes leaves the bottom vertex empty.
    const orbit = n === 3 ? { cx: 163, cy: 158, rx: 132, ry: 115 }
        : { cx: 163, cy: n === 5 ? 152 : n === 7 ? 147 : 142, rx: 128, ry: 108 };
    let positions = previous;
    if (previous?.size !== shown.size || ![...shown].every(id => previous.has(id))) {
        const { cx, cy, rx, ry } = orbit;
        const ids = m.group.filter(id => id !== m.center && shown.has(id));
        arrange(ids, m.adjacent);
        positions = new Map([[m.center, [cx, cy]]]);
        ids.forEach((id, i) => {
            const angle = i * Math.PI * 2 / n;
            positions.set(id, [round(cx - rx * Math.sin(angle)), round(cy - ry * Math.cos(angle))]);
        });
    }
    const links = m.links.filter(([a, b]) => shown.has(a) && shown.has(b));
    const visible = links.length > 14 ? focusLinks(m, shown, links, selected[0]) : links;
    return { positions, visible, sparse: visible.length < links.length, orbit };
}

// Stop each shaft 4.5 units outside a 23.5-unit node. The arrow tip follows
// the end tangent, so every shaft points directly at its destination.
const stop = 28;
export function route(a, b, both, positions) {
    const from = positions.get(a), to = positions.get(b);
    const [x, y] = from, [u, v] = to;
    const length = Math.hypot(u - x, v - y);
    const nx = (y - v) / length, ny = (u - x) / length;
    const obstacles = [...positions.values()].filter(p => p !== from && p !== to);

    // Use the same signed bend in both directions for a reciprocal pair.
    // Each arrow then travels along its own side. Near a third node one of
    // the arcs can flatten while its counterpart stays curved.
    const preferred = length * .14;
    const bends = both ? [preferred, preferred / 2, preferred / 4, preferred / 8, 1] : [0];
    for (let i = 8; i <= 128; i += 8) {
        bends.push(i);
        if (!both) bends.push(-i);
    }
    let best, clearance = -Infinity;
    for (const bend of bends) {
        const cx = (x + u) / 2 + nx * bend, cy = (y + v) / 2 + ny * bend;
        const trim = stop / Math.hypot(length / 2, bend);
        const start = [x + trim * (cx - x), y + trim * (cy - y)];
        const end = [u + trim * (cx - u), v + trim * (cy - v)];
        const gap = pathClearance(start, end, cx, cy, obstacles);
        if (gap <= clearance) continue;
        clearance = gap;
        const d = 'M' + start.map(round) + (bend ? 'Q' + [round(cx), round(cy)] + ' ' : 'L') + end.map(round);
        best = { d, end: end.map(round), angle: Math.atan2(v - cy, u - cx) * 180 / Math.PI };
        if (gap >= 7) break;
    }
    return best;
}

function pathClearance([x, y], [u, v], cx, cy, obstacles) {
    let gap = Infinity;
    for (let i = 0; i <= 24; i++) {
        const t = i / 24, s = 1 - t;
        const px = s*s*x + 2*t*s*cx + t*t*u;
        const py = s*s*y + 2*t*s*cy + t*t*v;
        gap = Math.min(gap, px, py, width - px, height - py);
        for (const [ox, oy] of obstacles) {
            gap = Math.min(gap, Math.sqrt((px - ox) ** 2 + (py - oy) ** 2) - 23.5);
        }
    }
    return gap;
}
