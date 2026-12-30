// Read-only straight-line star geometry for the 600 × 420 relationship chart.
// Slots sit on left-right symmetric non-antipodal star ellipses so straight
// chords stay clear of non-endpoint seals and captions without curving.
export const CHART_VIEWBOX = Object.freeze({ width: 600, height: 420, cx: 300, cy: 210 });
export const SOLO_VIEWBOX = '0 120 600 180';
export const FULL_VIEWBOX = '0 0 600 420';

const center = [300, 210];
// Symmetric 5-satellite star (<= 6 visible nodes): balanced prefix order
// (left, right, bottom-left, bottom-right, top) so 2..6 nodes all look intentional.
const stars = [
    center,
    [89, 163],
    [511, 163],
    [170, 333],
    [430, 333],
    [300, 58]
];
// Symmetric 8-satellite star (7..9 visible nodes): non-antipodal angles
// guaranteeing every straight line clears every other seal cleanly.
const crowded = [
    center,
    [106, 112],
    [494, 112],
    [66, 247],
    [534, 247],
    [166, 348],
    [434, 348],
    [238, 50],
    [362, 50]
];
const maxNodes = crowded.length;
const radius = point => point === center ? 22 : 18;
const round = n => Math.round(n * 100) / 100;

export const sealRadius = isCenter => isCenter ? 22 : 18;
export const captionY = (point, isCenter) => isCenter ? 38 : point[1] < 85 ? -30 : 33;

// Large graphs reserve two places for a pair chosen from search results.
export const pageSize = m => m.group.length > maxNodes ? maxNodes - 3 : maxNodes - 1;

// When a page is very dense, show the focused person's real directions
// plus bridges to more distant people. Do not invent the reverse opinion.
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

const pageCache = new WeakMap();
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

    let positions = previous;
    if (previous?.size !== shown.size || ![...shown].every(id => previous.has(id))) {
        const slots = shown.size > stars.length ? crowded : stars;
        positions = new Map([...shown].map((id, i) => [id, slots[i]]));
    }
    let cached = pageCache.get(m);
    if (cached?.positions !== positions) {
        const links = m.links.filter(([a, b]) => shown.has(a) && shown.has(b));
        cached = { positions, links };
        pageCache.set(m, cached);
    }
    const { links } = cached;
    const visible = links.length > 14 ? focusLinks(m, shown, links, selected[0]) : links;
    return { positions, visible, sparse: visible.length < links.length };
}

function pointClear([x, y], nodes, w = 28, h = 11) {
    if (x < 6 + w || x > CHART_VIEWBOX.width - 6 - w || y < 6 + h || y > CHART_VIEWBOX.height - 6 - h) {
        return false;
    }
    for (const n of nodes) {
        const r = radius(n);
        const dx = Math.abs(n[0] - x);
        const dy = Math.abs(n[1] - y);
        // Clear of seal square + breathing room
        if (dx < r + w + 4 && dy < r + h + 4) return false;
        // Clear of character caption
        const capCenterY = n[1] + captionY(n, n === center);
        if (dx < 30 + w && Math.abs(y - capCenterY) < 9 + h) return false;
    }
    return true;
}

function segmentMid(start, end, t) {
    return [
        round(start[0] + (end[0] - start[0]) * t),
        round(start[1] + (end[1] - start[1]) * t)
    ];
}

function labelForSegment(seg, nodes, reverseSeg) {
    const { start, end, nx, ny, both } = seg;
    const fractions = both ? [0.36, 0.42, 0.30, 0.52, 0.62, 0.25] : [0.50, 0.42, 0.58, 0.34, 0.66];
    const shifts = both ? [12, 16, 8, 20, 4, -8] : [0, 8, -8, 14, -14];

    for (const shift of shifts) {
        for (const t of fractions) {
            const base = segmentMid(start, end, t);
            const pt = [round(base[0] + nx * shift), round(base[1] + ny * shift)];
            if (!pointClear(pt, nodes, 32, 11)) continue;
            if (reverseSeg?.title) {
                if (Math.abs(pt[0] - reverseSeg.title[0]) < 78 && Math.abs(pt[1] - reverseSeg.title[1]) < 25) {
                    continue;
                }
            }
            return pt;
        }
    }
    // Second pass with slightly relaxed node padding while still enforcing
    // strict mutual separation between reverse bidirectional tags.
    for (const shift of [14, 18, 10, 22, -12]) {
        for (const t of [0.34, 0.66, 0.28, 0.72, 0.44, 0.56]) {
            const base = segmentMid(start, end, t);
            const pt = [round(base[0] + nx * shift), round(base[1] + ny * shift)];
            if (!pointClear(pt, nodes, 22, 9)) continue;
            if (reverseSeg?.title) {
                if (Math.abs(pt[0] - reverseSeg.title[0]) < 76 && Math.abs(pt[1] - reverseSeg.title[1]) < 24) {
                    continue;
                }
            }
            return pt;
        }
    }
    // Graceful fallback directly on the staggered straight segment so inline
    // relationship tags stay visible even in tight 9-node meshes.
    const fallbackBase = segmentMid(start, end, both ? 0.34 : 0.50);
    const shift = both ? 13 : 0;
    return [
        round(Math.max(40, Math.min(CHART_VIEWBOX.width - 40, fallbackBase[0] + nx * shift))),
        round(Math.max(18, Math.min(CHART_VIEWBOX.height - 18, fallbackBase[1] + ny * shift)))
    ];
}

function straightSegment(from, to, both) {
    const dx = to[0] - from[0];
    const dy = to[1] - from[1];
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    // Right-hand normal separates A->B and B->A symmetrically into parallel tracks.
    const nx = -uy;
    const ny = ux;
    const offset = both ? 6.5 : 0;
    const startPad = radius(from) + 7;
    const endPad = radius(to) + 10;

    const start = [
        round(from[0] + ux * startPad + nx * offset),
        round(from[1] + uy * startPad + ny * offset)
    ];
    const end = [
        round(to[0] - ux * endPad + nx * offset),
        round(to[1] - uy * endPad + ny * offset)
    ];
    return { start, end, ux, uy, nx, ny, both };
}

function finalize(seg) {
    const { start, end, title } = seg;
    return {
        d: `M${start[0]},${start[1]}L${end[0]},${end[1]}`,
        start,
        end,
        title,
        angle: round(Math.atan2(end[1] - start[1], end[0] - start[0]) * 180 / Math.PI)
    };
}

// The cache contains only anonymous SVG geometry, bounded by slot count.
// Reciprocal pairs are solved together, independent of query order.
const pathCache = new Map();
export function route(a, b, both, positions) {
    const n = positions.size;
    const slots = n > stars.length ? crowded : stars;
    const i = slots.indexOf(positions.get(a));
    const j = slots.indexOf(positions.get(b));
    if (i < 0 || j < 0) {
        const from = positions.get(a);
        const to = positions.get(b);
        const seg = straightSegment(from, to, both);
        seg.title = labelForSegment(seg, [...positions.values()], null);
        return finalize(seg);
    }
    const reversed = both && i > j;
    const fromIdx = reversed ? j : i;
    const toIdx = reversed ? i : j;
    const key = n * 1000 + fromIdx * 100 + toIdx * 10 + (both ? 1 : 0);
    let paths = pathCache.get(key);
    if (!paths) {
        const nodes = slots.slice(0, n);
        const p = straightSegment(nodes[fromIdx], nodes[toIdx], both);
        const q = both ? straightSegment(nodes[toIdx], nodes[fromIdx], true) : null;
        p.title = labelForSegment(p, nodes, null);
        if (q) q.title = labelForSegment(q, nodes, p);
        paths = q ? [finalize(p), finalize(q)] : [finalize(p)];
        pathCache.set(key, paths);
    }
    return paths[reversed ? 1 : 0];
}
