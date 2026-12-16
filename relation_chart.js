/**
 * Read-only projection of the active chat's directed relationships.
 * The host owns edits and history. This module holds only the selection,
 * layout and filter state for the lifetime of the chart's container.
 */
const charts = new WeakMap();
let chartId = 0;
const SVG = 'http://www.w3.org/2000/svg';
const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const button = (action, content, label, attrs = '') =>
    `<button type="button" data-rc="${action}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${content}</button>`;
const pairAttrs = (a, b) => `data-from="${esc(a)}" data-to="${esc(b)}"`;
const personAttrs = id => `data-id="${esc(id)}"`;
function shorten(name, max) {
    const chars = Array.from(name);
    return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : name;
}

const slots = [[180,146],[45,136],[299,88],[117,254],[142,47],[275,251],[319,177],[39,233],[226,41]];
// Leave two positions open for a selected person and their bridge on larger maps.
const pageSize = m => m.group.length > slots.length ? slots.length - 3 : slots.length - 1;
const dist = (p,q) => Math.hypot(p[0]-q[0],p[1]-q[1]);
const toward = (p,q,r) => p.map((a,k) => a + (q[k]-a) * r / dist(p,q));
const quad = (a,b,c,t) => a.map((v,k) => (1-t)**2*v + 2*(1-t)*t*b[k] + t*t*c[k]);
const radius = slot => slot === 0 ? 24 : 17;
const caption = slot => slot === 0 ? 46 : slot === 4 || slot === 8 ? -25 : 35;

function model(data) {
    const center = String(data.centerId ?? '');
    const people = new Map();
    for (const person of data.people || []) {
        const id = String(person.id ?? '');
        if (id && (person.kind !== 'persona' || id === center)) {
            people.set(id, { id, name: String(person.name || id), pending: person.kind === 'unresolved' });
        }
    }
    const edges = new Map();
    const adjacent = new Map();
    for (const id of people.keys()) {
        edges.set(id, new Map());
        adjacent.set(id, new Set());
    }
    // An inbound opinion also makes a person directly connected. Never
    // synthesize an opposite opinion from this undirected layout index.
    const pending = [], links = [];
    for (const edge of data.relations || []) {
        const a = String(edge.from), b = String(edge.to);
        if (a === b || !people.has(a) || !people.has(b)) continue;
        const entry = { ...edge, from: a, to: b };
        if (!edges.get(a).has(b)) {
            if (people.get(a).pending || people.get(b).pending) pending.push([a,b]);
            else {
                adjacent.get(a).add(b);
                adjacent.get(b).add(a);
                links.push([a,b]);
            }
        }
        edges.get(a).set(b, entry);
    }
    // Use registry order for siblings, independent of who supplied an edge.
    const rank = new Map([...people.keys()].map((id,index) => [id,index]));
    for (const [id, ids] of adjacent) {
        if (ids.size > 1) adjacent.set(id, new Set([...ids].sort((a,b) => rank.get(a) - rank.get(b))));
    }
    const seen = new Set();
    const parent = new Map();
    function visit(start) {
        if (!adjacent.has(start)) return [];
        const list = [start];
        seen.add(start);
        for (const id of list) {
            for (const next of adjacent.get(id)) {
                if (seen.has(next)) continue;
                seen.add(next);
                parent.set(next,id);
                list.push(next);
            }
        }
        return list;
    }
    const group = visit(center);
    const linked = new Set(group);
    const islands = [];
    for (const [id,person] of people) {
        if (!seen.has(id) && !person.pending) islands.push(visit(id));
    }
    const edge = (a,b) => edges.get(a)?.get(b);
    const name = id => people.get(id)?.name || '';
    return { center, people, adjacent, parent, edge, name, group, linked, islands, pending, links };
}

// Keep the visible fan small on a phone. Search and paging operate on the
// whole connected component, never on a new graph induced by a partial page.
function layout(m, selected, page, previous) {
    const ids = m.group.slice(1);
    const count = pageSize(m);
    const pageIds = ids.slice(page * count, (page+1) * count);
    const shown = new Set([m.center, ...pageIds]);
    for (const id of selected) if (m.linked.has(id)) shown.add(id);
    for (const id of shown) {
        const bridge = m.parent.get(id);
        if (bridge && shown.size < slots.length) shown.add(bridge);
    }
    const placing = [m.center, ...ids.filter(id => shown.has(id))];
    const taken = new Set([0]);
    const positions = new Map([[m.center, 0]]);
    for (const id of placing.slice(1)) {
        const slot = previous?.get(id);
        if (slot && !taken.has(slot)) {
            positions.set(id, slot);
            taken.add(slot);
        }
    }
    const direct = m.adjacent.get(m.center);
    const order = direct.size === 1 ? [1,4,7,3,2,5,6,8] : [1,2,3,4,5,6,7,8];
    for (const id of placing.slice(1)) {
        if (positions.has(id)) continue;
        const free = order.filter(slot => !taken.has(slot));
        const parent = positions.get(m.parent.get(id));
        if (parent) {
            const cost = candidate => dist(slots[candidate],slots[parent]) -
                1.7*Math.min(...[...taken].map(other => dist(slots[candidate],slots[other])));
            free.sort((a,b) => cost(a)-cost(b));
        }
        positions.set(id, free[0]);
        taken.add(free[0]);
    }
    const pairs = m.links.filter(([a,b]) => shown.has(a) && shown.has(b));
    // Limit crossed ribbons in densely connected scenes. All directed
    // pairs are still selectable in the searchable relation list.
    const visible = pairs.length <= 14 ? pairs : pairs.filter(([a,b]) =>
        (selected.includes(a) && selected.includes(b)) || m.parent.get(a) === b ||
        (m.parent.get(b) === a && !m.edge(b,a)));
    return { positions, visible, sparse: visible.length < pairs.length };
}

const emblems = {
    u:['#76e7e1','<path d="M2 15.5h20l-3 4H5z" fill="currentColor" fill-opacity=".24"/><path d="M12.5 2.4L5 13h7.5zM15 5.4l4.7 7.6H15zM3 21.8q3-1.7 6 0 3-1.7 6 0 3-1.7 6 0"/>'],
    s:['#fed29c','<path d="M11.3 2.5c.7 6.8 1.7 8.1 8.2 9-6.5.9-7.5 2.2-8.2 9.2-.9-7-2-8.3-8.5-9.2 6.5-.9 7.6-2.2 8.5-9z" fill="currentColor" fill-opacity=".2"/><path d="M19 2v5M16.5 4.5h5M19.8 17.4v3.7M18 19.2h3.6"/>'],
    t:['#c4b6ff','<path d="M3 10 16 2l5 12-12 2zM16 2 9 16M3 10l18 4M9 16c-4.6 1.3.7 5.1-6 6"/><path d="M16 2 3 10l8.7 1.9z" fill="currentColor" fill-opacity=".25"/>'],
    l:['#98c5ff','<circle cx="12" cy="13.5" r="8"/><path d="M10 2h4m-2 0v3.5m7.4 1.9 1.3-1.6m-12.8 8H12l2.6-5.3"/><circle cx="12" cy="13.8" r=".9" fill="currentColor"/>'],
    q:['#f2afcc','<path d="M2 12.5a10.1 10.1 0 0 1 20 0c-1.9-1.1-3.4-1.3-5 0-2-1.3-3.3-1.3-5 0-1.8-1.3-3.1-1.3-5 0-1.6-1.3-3.3-1.1-5 0Z" fill="currentColor" fill-opacity=".13"/><path d="M7 12.5c0-3.8 1.3-7.3 5-8.6 3.7 1.3 5 4.8 5 8.6M12 2v2m0 8.5v6.3c0 3.6-5 3.6-5 0"/>'],
    c:['#a5d9ff',[0,60,120,180,240,300].map(k=>'<path d="M12 12V2m-3 2 3 3 3-3" transform="rotate('+k+' 12 12)"/>').join('')],
    y:['#acdba7','<path d="M5 18C1 8 9 4 21 3c-1 8-4 18-14 16M3 22 17 7M8 16l1-5m2 2 5-1"/>'],
    b:['#decaff','<rect x="2.7" y="5.1" width="18.6" height="14" rx="2"/><path d="M3.4 6.6 12 13l8.6-6.4M3.8 18.2l6.1-6.5m10.3 6.5-6.1-6.5"/>'],
    m:['#f7be98','<path d="M2 22 15 9M6 18C3 7 14 3 21 3c0 5-2 8-4 10l-5 .5 3 2c-3 2.5-5 3.1-9 2.5Z"/>']
};
const icons = {
    search:'<circle cx="10.2" cy="10.2" r="7"/><path d="M15 15l6 6"/>',
    history:'<path d="M4 9a9 9 0 1 1 1 9M4 4v5h5M12 7v6l4 2"/>',
    chart:'<path d="m5 16 6-10 8 11M6 18h12"/><g fill="#162137"><circle cx="12" cy="5" r="3"/><circle cx="5" cy="18" r="3"/><circle cx="19" cy="18" r="3"/></g>',
    pause:'<circle cx="12" cy="12" r="9"/><path d="M9.6 8.8v6.4m4.8-6.4v6.4" stroke-width="2"/>',
    play:'<circle cx="12" cy="12" r="9"/><path d="m10 8 6 4-6 4z" fill="currentColor" stroke-width=".6"/>',
    more:'<path d="m9 5 7 7-7 7"/>',
    edit:'<path d="m4 16-1 5 5-1L21 7l-4-4zm10-10 4 4M13 21h8"/>',
    arrow:'<path d="M2 12h20m-5-5 5 5-5 5"/>'
};


const glyphs = ['u','s','l','q','t','c','y','b','m'];
function glyph(id) {
    return `<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${icons[id] || emblems[id]?.[1] || ''}</g>`;
}
function icon(id) {
    return `<svg aria-hidden="true" class="egm-rc-icon" viewBox="0 0 24 24">${glyph(id)}</svg>`;
}
function medal(mark) {
    return `<span class="egm-rc-medal" style="--hue:${emblems[mark][0]}">${icon(mark)}</span>`;
}
const star = 'M0 -4Q0 0 3.6 0Q0 0 0 4Q0 0 -3.6 0Q0 0 0 -4';
function backdrop(uid) {
    // Seeded once per chart so the sky does not jump between selections.
    let seed = 814;
    const random = () => ((seed = Math.imul(16807,seed) >>> 0) % 10000) / 10000;
    const sky = [];
    for (let i=0; i<118; i++) {
        const x=Math.floor(random()*360), y=Math.floor(random()*302), r=.28 + random()*.7;
        if (slots.some(pos=>dist([x,y],pos)<25)) continue;
        const glint = i % 9 === 0;
        const shape = glint
            ? `<path class="egm-rc-spark" d="${star}" style="animation-delay:-${i%8}s"/>`
            : `<circle r="${r}"/>`;
        sky.push(`<g transform="translate(${x} ${y})" opacity="${glint ? .68 : random()*.5+.11}">${shape}</g>`);
    }
    const ticks = [];
    for (let i=0; i<120; i++) {
        const angle = i*3;
        if ((angle>57 && angle<90) || (angle>154 && angle<211) || (angle>233 && angle<282) || (angle>309 && angle<342)) continue;
        ticks.push(`<path transform="rotate(${angle})" d="M0 -139v${i%10===0 ? 6 : i%5===0 ? 4 : 1.8}" opacity="${i%5===0 ? .64 : .33}"/>`);
    }
    const fog = glyphs.map(mark => {
        const hue = emblems[mark][0];
        return `<radialGradient id="${uid}-${mark}"><stop stop-color="${hue}"/><stop offset=".45" stop-color="${hue}" stop-opacity=".44"/><stop offset="1" stop-color="${hue}" stop-opacity="0"/></radialGradient>`;
    });
    return `<defs>${fog.join('')}</defs>
        <g aria-hidden="true" pointer-events="none">
            <g fill="#b2d5ff">${sky.join('')}</g>
            <g transform="translate(180 146)">
                <g class="egm-rc-orbits" fill="none" stroke="#90b7f4">
                    <circle r="73" stroke-width=".61" opacity=".14"/>
                    <circle r="93" stroke-dasharray="1 5" opacity=".25"/>
                    <circle r="128" stroke-width=".68" opacity=".175"/>
                    <circle r="144" stroke-width=".7" stroke-dasharray="98 144 48 141" opacity=".23"/>
                    <g opacity=".66" stroke-width=".8">${ticks.join('')}</g>
                    <path d="M-179 -13Q0 -41 179 13M-164 79Q-105 -35 76 -151" stroke-width=".65" opacity=".085"/>
                </g>
                <g fill="#b0d7ff" opacity=".62"><circle cx="-113" cy="60" r="1.2"/><circle cx="77" cy="102" r="1.2"/>
                    <path d="${star}" transform="translate(-92 -89)"/><path d="${star}" transform="translate(113 -60)"/>
                </g>
            </g>
        </g>`;
}

function node(uid, id, name, slot, mark, selected, indirect) {
    const [x,y] = slots[slot], r=radius(slot), pro=slot===0;
    const tail = pro && name.endsWith('（user）');
    const text = shorten(tail ? name.slice(0,-6) : name, pro ? 4 : 5);
    const label = esc(text) + (tail ? '<tspan>（user）</tspan>' : '');
    const desc = esc(name + (indirect ? '，间接关系' : ''));
    return `<g transform="translate(${x} ${y})" class="egm-rc-node${pro?' is-center':''}${selected?' is-lit':''}${indirect?' is-indirect':''}"
            data-rc="person" ${personAttrs(id)} role="button" aria-label="${desc}" tabindex="0" style="color:${emblems[mark][0]}">
        <title>${desc}</title>
        <g class="egm-rc-plate">
            <circle r="${r+8}" fill="transparent"/>
            <rect x="-27" y="${caption(slot)-15}" width="54" height="19" fill="transparent"/>
            <g class="egm-rc-zoom" pointer-events="none">
                <g class="egm-rc-aura"><circle class="${pro?'egm-rc-breath':''}" r="${r*2.2}" fill="url(#${uid}-${mark})"/></g>
                <circle r="${r}" fill="#101c31"/>
                <circle r="${r}" fill="currentColor" fill-opacity="${pro ? .12 : .062}"/>
                <circle class="egm-rc-rim" fill="none" r="${r}" stroke="currentColor" stroke-width="${pro?1.15:.95}"/>
                <g class="egm-rc-ring">
                    <circle fill="none" r="${r+4}" stroke="currentColor" stroke-dasharray="18 9 31 15 2 4 1 13" stroke-width=".72" opacity=".61"/>
                    <circle cx="${r+4}" r="1.45" fill="currentColor"/>
                    <circle cx="${-r-4}" r="1.1" fill="currentColor"/>
                </g>
                <g transform="scale(${pro?1.25:.93}) translate(-12 -12)">${glyph(mark)}</g>
            </g>
            <text class="egm-rc-name" dx="${pro?5:0}" y="${caption(slot)}">${label}</text>
        </g>
    </g>`;
}

// Score quadratic arcs against the visible medallions and nameplates. With
// opposite opinions each arc bends consistently to its own right.
function route(a,b,both,positions) {
    const A=slots[a], B=slots[b], length=dist(A,B), nx=(A[1]-B[1])/length, ny=(B[0]-A[0])/length;
    const turns=(!both && a===3 && b===0) ? [-14] : both ? [26,36,51,78,103] : [13,-13,33,-33,63,-63,95,-95,128,-128];
    let best;
    for (const bend of turns) {
        const middle=[(A[0]+B[0])/2+nx*bend,(A[1]+B[1])/2+ny*bend];
        const start=toward(A,middle,radius(a)+5), end=toward(B,middle,radius(b)+6);
        let score=Math.abs(bend)/18;
        for (let n=0;n<=16;n++) {
            const p=quad(start,middle,end,n/16);
            if (p[0]<5 || p[0]>355 || p[1]<5 || p[1]>297) score+=12;
            for (const i of positions.values()) {
                const pos=slots[i];
                if (a!==i && b!==i && dist(pos,p)<radius(i)+7) score+=15;
                if (Math.abs(p[0]-pos[0])<(i===0?34:16) && Math.abs(p[1]-pos[1]-caption(i)+5)<9) score+=3;
            }
        }
        const sign=Math.sign(bend), p=quad(start,middle,end,.5);
        const title=[p[0]+nx*15*sign,p[1]+ny*15*sign];
        if (title[0]<18 || title[0]>342 || title[1]<9 || title[1]>294) score+=20;
        for (const i of positions.values()) {
            const pos=slots[i];
            if (dist(pos,title)<radius(i)+11) score+=4;
            if (Math.abs(title[0]-pos[0])<(i===0?47:30) && Math.abs(title[1]-pos[1]-caption(i)+5)<16) score+=11;
        }
        if (!best || score<best.score) best={ score, start, middle, end, title };
        if (score<1) break;
    }
    const {start,middle,end,title}=best;
    const angle=Math.atan2(end[1]-middle[1], end[0]-middle[0])*180/Math.PI;
    return {d:`M${start}Q${middle} ${end}`, end, angle, title};
}

function arc(m, a, b, selected, mark, coords) {
    const { d, end, angle, title } = coords;
    const active=selected.includes(a) && selected.includes(b);
    const stance=String(m.edge(a,b)?.stance || '');
    const label=esc(m.name(a)+' 对 '+m.name(b)+(stance ? ' · '+stance : ''));
    const lights = active ? [[5,.087,.14],[2.6,.057,.58],[1.65,.024,1]].map(([width,len,opacity],i)=>
        `<g opacity="${opacity}"><path d="${d}" class="egm-rc-glide" pathLength="1" stroke-dasharray="${len} 1.2" stroke-width="${width}" stroke="${i===2?'#fff':'currentColor'}"/></g>`).join('') : '';
    const titleX=Math.max(30,Math.min(330,title[0])), titleY=Math.max(10,Math.min(292,title[1]));
    const text=active && stance && Array.from(stance).length<=4
        ? `<g transform="translate(${titleX} ${titleY})"><rect x="-22" y="-10" width="44" height="20" fill="transparent"/><text y="4.2" class="egm-rc-callout">${esc(stance)}</text></g>` : '';
    return `<g class="egm-rc-arc${active?' is-lit':''}" data-rc="edge" ${pairAttrs(a,b)} role="button" tabindex="0" aria-label="${label}" style="color:${emblems[mark][0]}">
        <title>${label}</title>
        <path fill="none" stroke="transparent" d="${d}" stroke-width="16"/>
        <path class="egm-rc-wire" d="${d}" pathLength="1"/>
        <g class="egm-rc-tip" transform="translate(${end})rotate(${angle})">
            <path d="M-6 -3 0 0 -6 3" fill="none" stroke="currentColor" stroke-width="1.42" stroke-linejoin="round" stroke-linecap="round"/>
        </g>
        <g pointer-events="none" style="--start:${a===selected[0]?'0s':'.48s'}">${lights}</g>${text}
    </g>`;
}


function record(m, a, b, mark, editable) {
    const r=m.edge(a,b), pair=`${m.name(a)} → ${m.name(b)}`;
    const canEdit=editable && !(a===m.center && a==='玩家') && !m.people.get(a).pending && (r || !m.people.get(b).pending);
    const edit=canEdit ? button('edit',r ? icon('edit')+'编辑' : '＋ 添加',(r?'编辑':'添加')+pair,pairAttrs(a,b)) : '';
    const details=r
        ? `<div class="egm-rc-fields"><b>${esc(r.stance || '未填态度')}</b><i></i><span>信任 ${esc(r.trust || '未填')}</span>${Number.isInteger(r.updatedAtMsg)?`<small>第 ${r.updatedAtMsg} 楼</small>`:''}</div>${r.note?`<p>${esc(r.note)}</p>`:''}`
        : '<small>暂无这一方向的记录</small>';
    return `<div class="egm-rc-record" ${pairAttrs(a,b)} style="--hue:${emblems[mark][0]}">
        <div class="egm-rc-direction">${medal(mark)}<b>${esc(m.name(a))}</b>${icon('arrow')}<b>${esc(m.name(b))}</b>${edit}</div>
        ${details}
    </div>`;
}

function islandList(m, selected, marks) {
    const one = id => button('person',medal(marks.get(id))+esc(m.name(id)),m.name(id),
        `${personAttrs(id)} aria-pressed="${selected.includes(id)}"`);
    const items=[];
    for (const ids of m.islands) {
        if (ids.length===1) {
            items.push(one(ids[0]));
            continue;
        }
        const rows=[];
        const seen=new Set();
        for (const a of ids) {
            seen.add(a);
            for (const b of m.adjacent.get(a)) {
                if (seen.has(b)) continue;
                const arrow=m.edge(a,b) ? m.edge(b,a) ? '⇄' : '→' : '←';
                const pair=`${m.name(a)} ${arrow} ${m.name(b)}`;
                rows.push(`<div class="egm-rc-pair">${one(a)}${button('edge',arrow,pair,pairAttrs(a,b))}${one(b)}</div>`);
            }
        }
        items.push(`<div class="egm-rc-group">${rows.join('')}</div>`);
    }
    const pending=m.pending.map(([a,b])=> {
        const label=`${m.name(a)} → ${m.name(b)}`;
        return button('edge',esc(label),label,pairAttrs(a,b));
    });
    return `<div class="egm-rc-hrow"><strong>游离人物</strong><small>与主角尚未连通</small></div>
        <div class="egm-rc-people">${items.join('') || '<small>暂无</small>'}</div>
        ${pending.length ? `<div class="egm-rc-pending"><strong>待核对</strong>${pending.join('')}</div>`:''}`;
}

function findResults(m, query, offset) {
    const needle=query.trim().toLocaleLowerCase();
    const hits=[...m.people.keys()].filter(id=>!m.people.get(id).pending && (!needle || m.name(id).toLocaleLowerCase().includes(needle)));
    const match=new Set(hits);
    const pairs=m.links.filter(([a,b])=>match.has(a)||match.has(b));
    const total=hits.length+pairs.length;
    const items=[];
    for (let i=offset;i<Math.min(total,offset+20);i++) {
        if (i<hits.length) {
            const id=hits[i];
            items.push(button('locate',esc(m.name(id)),m.name(id),personAttrs(id)));
        } else {
            const [a,b]=pairs[i-hits.length];
            const label=`${m.name(a)} → ${m.name(b)}`;
            items.push(button('choose',esc(label),label,pairAttrs(a,b)));
        }
    }
    return `${items.join('') || '<small>没有匹配的人物</small>'}
        ${offset>0 ? button('prev-results','上一页','上一页'):''}
        ${offset+20<total ? button('next-results','下一页','下一页'):''}`;
}

const shell = `
    <div class="egm-rc-bar">
        <div class="egm-rc-count"></div>
        ${button('search',icon('search'),'查找人物或关系')}
        ${button('motion','','切换动效')}
        ${button('history','','按楼层回看')}
    </div>
    <div class="egm-rc-filter" hidden>
        <input type="search" data-rc="query" placeholder="查找人物或关系" aria-label="查找人物或关系">
        <div class="egm-rc-results"></div>
    </div>
    <div class="egm-rc-history" hidden>
        <label>第 <input type="number" min="0" step="1" inputmode="numeric" data-rc="floor" aria-label="回看楼层"> 楼</label>
        <input type="range" min="0" step="1" data-rc="slider" aria-label="调整回看楼层">
        ${button('latest','当前','回到当前楼层')}
    </div>
    <div class="egm-rc-grid">
        <div class="egm-rc-network">
            <div class="egm-rc-plot"></div>
            <div class="egm-rc-pager"></div>
        </div>
        <div class="egm-rc-islands"></div>
        <div class="egm-rc-side" aria-live="polite"></div>
    </div>`;


class Chart {
    constructor(root) {
        this.root=root;
        this.uid='egm-rc-'+(++chartId);
        this.doc=root.ownerDocument;
        this.el=this.doc.createElement('div');
        this.el.className='egm-rc';
        this.el.innerHTML=shell;
        root.replaceChildren(this.el);
        this.motion=this.doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
        this.onMotion = e => this.setMotion(!e.matches);
        this.motion?.addEventListener?.('change',this.onMotion);
        this.el.addEventListener('click',e=>this.command(e));
        this.el.addEventListener('keydown',e=>{
            if (e.target.matches?.('g[data-rc]') && (e.key==='Enter' || e.key===' ')) {
                e.preventDefault();
                this.command(e);
            }
            if (e.target.dataset.rc==='floor' && e.key==='Enter') {
                e.preventDefault();
                e.target.blur();
            }
        });
        this.el.addEventListener('change',e=>{
            if (!['floor','slider'].includes(e.target.dataset.rc)) return;
            const requested=e.target.valueAsNumber;
            if (Number.isSafeInteger(requested) && requested>=0 && requested<=this.max) this.actions.onFloor?.(requested);
            else this.updateBar();
        });
        this.el.addEventListener('input',e=>{
            if (e.target.dataset.rc==='slider') this.control('floor').value=e.target.value;
            if (e.target.dataset.rc==='query') this.search(0);
        });
        this.setMotion(!this.motion?.matches);
        this.positions=new Map();
        this.marks=new Map();
        this.page=0;
        this.selection=[];
        this.searchOffset=0;
    }
    q(cls) {return this.el.querySelector('.egm-rc-'+cls)}
    control(action) {return this.el.querySelector(`[data-rc="${action}"]`)}
    destroy() {
        this.motion?.removeEventListener?.('change',this.onMotion);
        this.el.remove();
    }
    setMotion(enabled) {
        this.moving=enabled;
        this.el.classList.toggle('egm-rc-still',!enabled);
        const btn=this.control('motion');
        btn.innerHTML=icon(enabled?'pause':'play');
        btn.title=enabled?'关闭动效':'开启动效';
        btn.setAttribute('aria-label',btn.title);
        btn.setAttribute('aria-pressed',String(enabled));
        if (!enabled) {
            for (const anim of this.el.getAnimations?.({subtree:true}) || []) {
                if (anim.effect?.getTiming?.().iterations!==Infinity) anim.finish();
            }
        }
    }
    update(data, actions) {
        this.m=model(data);
        this.chatId=data.chatId;
        this.actions=actions;
        this.max=Math.max(0,Math.trunc(Number(data.maxFloor)||0));
        this.asOf=data.asOf==null ? null : Math.min(this.max,Math.max(0,Math.trunc(data.asOf)||0));
        const m=this.m;
        this.el.hidden=!m.people.has(m.center);
        if (this.el.hidden) return;
        this.marks.set(m.center,glyphs[0]);
        for (const id of [...m.group,...m.people.keys()]) {
            if (!this.marks.has(id)) this.marks.set(id,glyphs[1+(this.marks.size-1)%(glyphs.length-1)]);
        }
        const focus=data.focusId!=null ? String(data.focusId) : null;
        if (focus && m.people.has(focus) && !m.people.get(focus).pending) this.pick(focus);
        else if (this.selection.length!==2 || this.selection.some(id=>!m.people.has(id)) ||
            (this.selection.some(id=>m.people.get(id).pending) && !m.edge(...this.selection))) {
            const direct=m.group.slice(1).find(id=>m.edge(id,m.center)&&m.edge(m.center,id)) || m.group[1];
            const first=direct || m.islands[0]?.[0];
            if (first) this.pick(first);
            else this.selection=m.pending[0] || [];
        }
        this.paint();
    }
    pick(id) {
        const m=this.m;
        if (!m.people.has(id)) return;
        let other;
        if (id===m.center) {
            other=this.selection.find(v=>v!==id && m.people.has(v) && !m.people.get(v).pending) || m.group[1] || m.islands[0]?.[0];
        } else {
            const adjacent=m.adjacent.get(id);
            other=adjacent.has(m.center) ? m.center : m.parent.get(id) || adjacent.values().next().value || m.center;
        }
        if (other) this.selection=[id,other];
        if (m.linked.has(id) && id!==m.center) this.page=Math.floor((m.group.indexOf(id)-1)/pageSize(m));
    }
    search(offset) {
        this.searchOffset=offset;
        this.q('results').innerHTML=findResults(this.m,this.control('query').value,offset);
        this.q('results').scrollTop=0;
    }
    command(e) {
        const item=e.target.closest?.('[data-rc]');
        if (!item || !this.el.contains(item)) return;
        const {rc,id,from,to}=item.dataset;
        const m=this.m;
        const box=this.q('filter');
        switch (rc) {
            case 'motion': return this.setMotion(!this.moving);
            case 'history':
                this.q('history').hidden=!this.q('history').hidden;
                return this.updateBar();
            case 'latest': return this.actions.onFloor?.(null);
            case 'search':
                box.hidden=!box.hidden;
                if (!box.hidden) {this.search(0);this.control('query').focus();}
                return this.updateBar();
            case 'prev-results': return this.search(Math.max(0,this.searchOffset-20));
            case 'next-results': return this.search(this.searchOffset+20);
            case 'next':
            case 'prev': {
                this.page+=rc==='next'?1:-1;
                const first=m.group[this.page*pageSize(m)+1];
                if (first) this.pick(first);
                break;
            }
            case 'edit':
                if (this.asOf===null && !m.people.get(from)?.pending && (!m.people.get(to)?.pending||m.edge(from,to))) this.actions.onEdit?.(from,to);
                return;
            case 'profile':
                if (this.asOf===null) this.actions.onProfile?.(id);
                return;
            case 'edge':
            case 'choose':
                if (rc==='choose') {
                    box.hidden=true;
                    this.pick(from===m.center ? to : from);
                }
                this.selection=[from,to];
                break;
            case 'locate':
            case 'person':
                if (rc==='locate') box.hidden=true;
                this.pick(id);
                break;
            default: return;
        }
        this.paint();
    }
    updateBar() {
        const m=this.m;
        const direct=m.adjacent.get(m.center).size;
        this.q('count').textContent=`直接 ${direct} · 间接 ${m.group.length-direct-1}`;
        const history=this.control('history');
        history.innerHTML=icon('history')+(this.asOf===null?'当前':`第 ${this.asOf} 楼`);
        history.setAttribute('aria-expanded',String(!this.q('history').hidden));
        this.control('search').setAttribute('aria-expanded',String(!this.q('filter').hidden));
        for (const rc of ['floor','slider']) {
            this.control(rc).max=this.max;
            this.control(rc).value=this.asOf??this.max;
        }
        this.control('latest').disabled=this.asOf===null;
    }
    detail() {
        const m=this.m;
        const [a,b]=this.selection;
        const id=a||m.center;
        const profile=this.asOf===null && !m.people.get(id).pending && !(id===m.center && id==='玩家')
            ? button('profile',esc(m.name(id))+'的档案'+icon('more'),m.name(id)+'的档案',personAttrs(id)):'';
        const head=`<div class="egm-rc-hrow"><strong>${this.asOf===null?'单向关系':'关系回看 · 只读'}</strong>${profile}</div>`;
        if (!a || !b) return head+'<small>尚无其他人物。添加角色后，可点选人物查看关系。</small>';
        const canEdit=this.asOf===null && typeof this.actions.onEdit==='function';
        const link=!this.selection.includes(m.center) && !m.people.get(a).pending
            ? button('edge',`查看${esc(m.name(a))}与主角的关系`,'查看与主角的关系',pairAttrs(a,m.center)):'';
        return head + record(m,a,b,this.marks.get(a),canEdit) +
            (m.people.get(a).pending || m.people.get(b).pending ? '' : record(m,b,a,this.marks.get(b),canEdit)) + link;
    }

    animate(el, keyframes, duration, delay=0) {
        if (this.moving && el?.animate) return el.animate(keyframes,{duration,delay,fill:'backwards',easing:'cubic-bezier(.19,.76,.29,1)'});
    }
    // Only read screen coordinates for people entering/leaving the network.
    // Ordinary selection changes should not force layout of every detached node.
    sample(changed) {
        const result=new Map();
        if (!this.moving || !changed.size) return result;
        for (const person of this.el.querySelectorAll('[data-rc=person]')) {
            const id=person.dataset.id;
            if (!changed.has(id) || result.has(id)) continue;
            const el=person.querySelector('.egm-rc-rim,.egm-rc-medal');
            if (!el) continue;
            const {x,y,width,height}=el.getBoundingClientRect();
            if (width) result.set(id,{x:x+width/2,y:y+height/2,width,chart:person.matches('g')});
        }
        return result;
    }
    migrate(before) {
        if (!this.moving || !before.size) return;
        const box=this.el.getBoundingClientRect();
        for (const [id,to] of this.sample(before)) {
            const from=before.get(id);
            if (!from || from.chart===to.chart) continue;
            const tile=this.doc.createElement('div');
            tile.innerHTML=medal(this.marks.get(id));
            tile.className='egm-rc-flight';
            tile.style.left=to.x-box.left-10.5+'px';
            tile.style.top=to.y-box.top-10.5+'px';
            this.el.append(tile);
            const anim=this.animate(tile,[
                {opacity:.95,transform:`translate(${from.x-to.x}px,${from.y-to.y}px) scale(${from.width/21})`},
                {opacity:.9,offset:.58},
                {opacity:0,transform:`translate(0,0) scale(${to.width/21})`}
            ],520);
            if (anim) anim.onfinish=anim.oncancel=()=>tile.remove();
            else tile.remove();
        }
    }
    paint() {
        const m=this.m;
        this.updateBar();
        if (!this.q('filter').hidden) this.search(0);
        const pages=Math.ceil((m.group.length-1)/pageSize(m));
        this.page=Math.min(this.page, Math.max(0,pages-1));
        const {positions, visible, sparse}=layout(m,this.selection,this.page,this.positions);
        const changed=new Set();
        for (const id of this.positions.keys()) if (!positions.has(id)) changed.add(id);
        if (this.positions.size) for (const id of positions.keys()) if (!this.positions.has(id)) changed.add(id);
        const before=this.sample(changed);
        this.positions=positions;
        const pager=this.q('pager');
        pager.innerHTML=pages>1
            ? button('prev','‹','上一组',this.page?'':'disabled') + `<small>主图 ${this.page+1} / ${pages} · 搜索可查全部关系</small>` + button('next','›','下一组',this.page+1<pages?'':'disabled')
            : sparse?'<small>已聚焦相关连线 · 搜索可查全部关系</small>':'';
        const scene=this.q('plot'), initial=!scene.firstChild;
        if (initial) {
            scene.innerHTML=`<svg viewBox="0 0 360 302" role="group" aria-label="单向关系图。箭头从持有看法的人指向对方。">${backdrop(this.uid)}<g class="egm-rc-wires"></g><g class="egm-rc-nodes"></g></svg>`;
            this.animate(this.q('orbits'),[{opacity:0,transform:'rotate(-10deg) scale(.91)'},{opacity:1,transform:'rotate(0) scale(1)'}],990);
        }
        scene.classList.toggle('is-muted',!this.selection.every(id=>m.linked.has(id)));
        this.renderMap(initial,positions,visible);
        if (this.islandModel!==m) {
            const offset=this.q('people')?.scrollTop || 0;
            this.q('islands').innerHTML=islandList(m,this.selection,this.marks);
            this.q('people').scrollTop=offset;
            this.islandModel=m;
        } else {
            for (const person of this.q('people').querySelectorAll('[data-rc=person]')) {
                const active=String(this.selection.includes(person.dataset.id));
                if (person.getAttribute('aria-pressed')!==active) person.setAttribute('aria-pressed',active);
            }
        }
        const detail=this.detail();
        if (detail!==this.lastDetail) {
            this.lastDetail=detail;
            this.q('side').innerHTML=detail;
            this.el.querySelectorAll('.egm-rc-record').forEach((el,i)=>this.animate(el,[{opacity:0,transform:'translateY(5px)'},{opacity:1,transform:'translateY(0)'}],245,30+i*42));
        }
        this.migrate(before);
    }
    renderMap(initial, positions, visible) {
        const m=this.m, selection=this.selection;
        const nodes=this.q('nodes'), wires=this.q('wires');
        const existingNodes=new Map([...nodes.children].map(el=>[el.dataset.id,el]));
        const existingEdges=new Map([...wires.children].map(el=>[JSON.stringify([el.dataset.from,el.dataset.to]),el]));
        const fragment=this.doc.createElementNS(SVG,'g');
        let i=0;
        for (const [id,slot] of positions) {
            const active=selection.includes(id), indirect=id!==m.center&&!m.adjacent.get(m.center).has(id);
            const old=existingNodes.get(id);
            existingNodes.delete(id);
            const mark=this.marks.get(id);
            if (old && old.dataset.slot===String(slot) && old.querySelector('title').textContent===m.name(id)+(indirect?'，间接关系':'')) {
                if (active && !old.classList.contains('is-lit')) {
                    this.animate(old.querySelector('.egm-rc-plate'),[{transform:'scale(1)'},{transform:'scale(1.115)',offset:.45},{transform:'scale(1)'}],435);
                }
                old.classList.toggle('is-lit',active);
            } else {
                old?.remove();
                fragment.innerHTML=node(this.uid,id,m.name(id),slot,mark,active,indirect);
                const el=fragment.firstElementChild;
                el.dataset.slot=String(slot);
                nodes.append(el);
                this.animate(el.querySelector('.egm-rc-plate'),[
                    {opacity:0,transform:'scale(.64)'},{opacity:1,transform:'scale(1.065)',offset:.68},{opacity:1,transform:'scale(1)'}
                ],460,initial ? slot===0?0:85+i*55 : 190);
            }
            i++;
        }
        for (const el of existingNodes.values()) el.remove();
        i=0;
        for (const [a,b] of visible) {
            const key=JSON.stringify([a,b]);
            const old=existingEdges.get(key);
            existingEdges.delete(key);
            const coords=route(positions.get(a),positions.get(b),!!m.edge(b,a),positions);
            const lit=selection.includes(a)&&selection.includes(b);
            if (old && old.querySelector('.egm-rc-wire').getAttribute('d')===coords.d &&
                lit===old.classList.contains('is-lit') && old.getAttribute('aria-label')===`${m.name(a)} 对 ${m.name(b)}${m.edge(a,b).stance?' · '+m.edge(a,b).stance:''}`) continue;
            old?.remove();
            fragment.innerHTML=arc(m,a,b,selection,this.marks.get(a),coords);
            const el=fragment.firstElementChild;
            wires.append(el);
            if (lit||!old) {
                const delay=initial?155+i*48:0;
                this.animate(el.querySelector('.egm-rc-wire'),[
                    {strokeDasharray:'1 1',strokeDashoffset:'1'},{strokeDasharray:'1 1',strokeDashoffset:'0'}
                ],510,delay);
                this.animate(el.querySelector('.egm-rc-tip'),[{opacity:0},{}],200,delay+290);
                this.animate(el.querySelector('.egm-rc-callout'),[{opacity:0,transform:'translateY(3px)'},{opacity:1,transform:'translateY(0)'}],310,delay+145);
            }
            i++;
        }
        for (const el of existingEdges.values()) {
            const wire=el.querySelector('.egm-rc-wire');
            el.remove();
            if (this.moving) {
                wires.parentElement.insertBefore(wire,wires);
                const anim=this.animate(wire,[{strokeDasharray:'1 1',strokeDashoffset:'0',opacity:.8},{strokeDasharray:'1 1',strokeDashoffset:'1',opacity:0}],280);
                if (anim) anim.onfinish=anim.oncancel=()=>wire.remove();
                else wire.remove();
            }
        }
    }
}

export function renderRelationChart(root, data, actions={}) {
    if (!root || !data) return;
    let chart=charts.get(root);
    if (chart && (chart.chatId!==data.chatId || chart.m.center!==String(data.centerId??'') || chart.el.parentElement!==root)) {
        destroyRelationChart(root);
        chart=null;
    }
    if (!chart) {
        chart=new Chart(root);
        charts.set(root,chart);
    }
    chart.update(data,actions);
    return () => {if (charts.get(root)===chart) destroyRelationChart(root)};
}
export function destroyRelationChart(root) {
    charts.get(root)?.destroy();
    charts.delete(root);
}
