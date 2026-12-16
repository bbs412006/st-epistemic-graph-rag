// Read-only geometry for the 360 × 300 relationship star chart. Slots are
// assigned in registry/BFS order. No character name or ID selects artwork.
const center = [180, 148];
const stars = [center, [48,138], [301,84], [109,242], [145,52], [278,241]];
const crowded = [center, [42,143], [306,65], [110,241], [140,52], [253,241],
    [316,152], [50,57], [222,55]];
const maxNodes = crowded.length;
const radius = point => point === center ? 23 : 16.5;
const round = n => Math.round(n * 100) / 100;

export const captionY = (point, isCenter) => isCenter ? 43 : point[1] < 78 ? -27 : 36.5;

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
        positions = new Map([...shown].map((id,i) => [id,slots[i]]));
    }
    let cached = pageCache.get(m);
    if (cached?.positions !== positions) {
        const links = m.links.filter(([a,b]) => shown.has(a) && shown.has(b));
        cached = {positions, links};
        pageCache.set(m,cached);
    }
    const {links} = cached;
    const visible = links.length > 14 ? focusLinks(m, shown, links, selected[0]) : links;
    return { positions, visible, sparse: visible.length < links.length };
}

// Art-directed curves and stance labels for the five principal satellites.
// Controls are keyed by slot indices, independent of the data in the chart.
const anchors = {
    10: [[115,178],[112,183]], 1: [[114,104],[113,103]],
    20: [[221,95],[228,86]], 4: [[182,96],[198,95]],
    14: [[91,78],[79,78]], 30: [[123,189],[114,204]],
    35: [[199,263],[195,270]], 42: [[223,49],[229,41]]
};

function trim(p, c) {
    const ratio = (radius(p)+6) / Math.hypot(c[0]-p[0], c[1]-p[1]);
    return [round(p[0]+(c[0]-p[0])*ratio), round(p[1]+(c[1]-p[1])*ratio)];
}

function curve(from, to, control) {
    return {start: trim(from,control), end: trim(to,control), control};
}

function sample({start,control,end}, t) {
    const s=1-t;
    return [s*s*start[0] + 2*t*s*control[0] + t*t*end[0], s*s*start[1] + 2*t*s*control[1] + t*t*end[1]];
}

// Leave room for the names as well as the medals. Include both endpoints:
// a nearly vertical link must bend around its own label.
function clear([x,y], nodes, w=0, h=0) {
    if (x < 4+w || x > 356-w || y < 4+h || y > 296-h) return false;
    for (const n of nodes) {
        const dx=Math.abs(n[0]-x), dy=Math.abs(n[1]-y);
        if (dx>=w+31) continue;
        if (Math.abs(n[1]+captionY(n,n===center)-5-y) < h+12) return false;
        const ox=Math.max(0,dx-w), oy=Math.max(0,dy-h);
        if (ox*ox+oy*oy < (radius(n)+4)**2) return false;
    }
    return true;
}

function overlaps(path,[x,y]) {
    for (let i=0; i<=32; i++) {
        const [u,v]=sample(path,i/32);
        if (Math.abs(u-x)<20 && Math.abs(v-y)<11) return true;
    }
    return false;
}

// Keep attitude tags off arrows and nameplates. A tight pair can fall back
// to the two full stance labels in the detail card.
function labelFor({start,control,end}, nodes, reverse) {
    const path={start,control,end};
    const [u,v]=end, [x,y]=start;
    const side = Math.sign((u-x)*(control[1]-y) - (v-y)*(control[0]-x)) || 1;
    for (const t of [.5,.33,.67,.18,.82]) {
        const mid=sample(path,t);
        const angle=Math.atan2((1-t)*(control[1]-y)+t*(v-control[1]),
                               (1-t)*(control[0]-x)+t*(u-control[0]));
        const nx=-Math.sin(angle)*side, ny=Math.cos(angle)*side;
        const pad=18*Math.abs(nx)+9*Math.abs(ny)+3;
        for (const d of [pad,-pad,pad+8,-pad-8]) {
            const point=[round(mid[0]+nx*d),round(mid[1]+ny*d)];
            if (!clear(point,nodes,18,9)) continue;
            if (reverse?.title && Math.abs(point[0]-reverse.title[0])<38 && Math.abs(point[1]-reverse.title[1])<20) continue;
            if (!overlaps(path,point) && !(reverse && overlaps(reverse,point))) return point;
        }
    }
    return null;
}

// Keep two directions in the same relative order at both ends. Unlike a
// fixed mirror this permits both arrows to pass on one side of an obstacle.
function separated(p,q) {
    const [x,y]=p.start,[u,v]=p.end,[i,j]=q.start,[k,l]=q.end;
    return Math.hypot(x-i,y-j)>7 && Math.hypot(u-k,v-l)>7 &&
        ((x-i)*(v-y)-(y-j)*(u-x))*((u-k)*(v-y)-(v-l)*(u-x))>0;
}

// Sample the endpoints and midpoint first to discard obstructed candidates
// early. The 33 samples cover the entire segment including the arrow tip.
const checks = [0,1,.5];
for (let n=4;n<=32;n*=2) for (let i=1;i<n;i+=2) checks.push(i/n);

function plan(nodes,i,j,both) {
    const from=nodes[i], to=nodes[j];
    const fixed=nodes.length<=stars.length && anchors[i*10+j];
    const back=anchors[j*10+i];
    if (fixed && (!both || back)) {
        const p=curve(from,to,fixed[0]);
        if (!overlaps(p,fixed[1])) p.title=fixed[1];
        if (!both) return [p];
        const q=curve(to,from,back[0]);
        q.title=back[1];
        return [p,q];
    }
    const dx=to[0]-from[0], dy=to[1]-from[1], len=Math.hypot(dx,dy);
    const turns=both ? [len*.18,12,22] : [len*.09];
    for (let bend=6;bend<=280;bend+=7) turns.push(bend);
    const valid=[];
    for (const magnitude of turns) {
        for (const t of [.5,.27,.73,.14,.86,.04,.96]) {
            if ((len*t)**2+magnitude**2 < (radius(from)+7)**2 ||
                (len*(1-t))**2+magnitude**2 < (radius(to)+7)**2) continue;
            for (const bend of [magnitude,-magnitude]) {
                const c=[round(from[0]+dx*t-dy*bend/len), round(from[1]+dy*t+dx*bend/len)];
                const p=curve(from,to,c);
                if (!checks.every(t=>clear(sample(p,t),nodes))) continue;
                if (!both) return [p];
                const match=valid.find(q=>separated(p,q));
                if (match) return [match,curve(to,from,c)];
                valid.push(p);
            }
        }
    }
    throw Error('Invalid relationship chart slots');
}

function draw({start,control,end,title}) {
    return {
        d:'M'+start+'Q'+control+' '+end, end, title,
        angle:Math.atan2(end[1]-control[1],end[0]-control[0])*180/Math.PI,
    };
}

// The cache contains only anonymous SVG geometry, bounded by slot count.
// Reciprocal pairs are solved together, independent of query order.
const pathCache = new Map();
export function route(a,b,both,positions) {
    const n=positions.size;
    const slots=n>stars.length ? crowded : stars;
    const i=slots.indexOf(positions.get(a)), j=slots.indexOf(positions.get(b));
    const reversed=both && i>j;
    const from=reversed ? j : i, to=reversed ? i : j;
    const key=n*1000+from*100+to*10+(both?1:0);
    let paths=pathCache.get(key);
    if (!paths) {
        const nodes=slots.slice(0,n);
        const [p,q]=plan(nodes,from,to,both);
        p.title??=labelFor(p,nodes,q);
        if (q) q.title??=labelFor(q,nodes,p);
        paths=q ? [draw(p),draw(q)] : [draw(p)];
        pathCache.set(key,paths);
    }
    return paths[reversed?1:0];
}
