/**
 * Read-only projection of the active chat's directed relationships.
 * The host owns edits and history. This module holds only the selection,
 * layout and filter state for the lifetime of the chart's container.
 */
import { icon } from './ui_art.js';
import { marks, glyph, medal, backdrop } from './relation_art.js';
import { captionY, layout, pageSize, route } from './relation_geometry.js';
import { inferRelationPolarity, relationPolarityLabel } from './relation_history.js';

const charts = new WeakMap();
let chartId = 0;
const SVG = 'http://www.w3.org/2000/svg';
const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const button = (action, content, label, attrs = '') =>
    `<button type="button" data-rc="${action}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${content}</button>`;
const pairAttrs = (a, b) => `data-from="${esc(a)}" data-to="${esc(b)}"`;
const personAttrs = id => `data-id="${esc(id)}"`;
const edgePolarity = r => (r && (r.polarity || inferRelationPolarity(r))) || 'neutral';
const SOURCE_LABELS = Object.freeze({ lorebook: '世界书', story: '剧情', manual: '手动' });

function model(data) {
    const dataCenter = String(data.centerId ?? '');
    const people = new Map();
    for (const person of data.people || []) {
        const id = String(person.id ?? '');
        if (id && (person.kind !== 'persona' || id === dataCenter)) {
            const selfTitle = typeof person.selfTitle === 'string' ? person.selfTitle.trim() : '';
            people.set(id, {
                id,
                name: String(person.name || id),
                pending: person.kind === 'unresolved',
                ...(selfTitle ? { selfTitle } : {})
            });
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
    const buildTree = (rootCenter) => {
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
        const group = visit(rootCenter);
        const islands = [];
        for (const [id,person] of people) {
            if (!seen.has(id) && !person.pending) islands.push(visit(id));
        }
        return { group, parent, islands };
    };
    let center = dataCenter;
    let promoted = false;
    let { group, parent, islands } = buildTree(center);
    // Smart promotion: when the protagonist currently has 0 edges but NPCs
    // have an active relation cluster, promote the largest NPC cluster to the
    // main constellation plot instead of leaving it nearly empty.
    if (group.length <= 1 && islands.some(g => g.length >= 2)) {
        const bestIsland = [...islands]
            .filter(g => g.length >= 2)
            .sort((a, b) => b.length - a.length)[0];
        if (bestIsland?.length >= 2) {
            const hub = [...bestIsland].sort((a, b) =>
                (adjacent.get(b)?.size || 0) - (adjacent.get(a)?.size || 0) ||
                (rank.get(a) - rank.get(b))
            )[0];
            center = hub;
            promoted = true;
            ({ group, parent, islands } = buildTree(center));
        }
    }
    const linked = new Set(group);
    const edge = (a,b) => edges.get(a)?.get(b);
    const name = id => people.get(id)?.name || '';
    const captions = chartCaptions(group, name);
    return { dataCenter, center, promoted, people, adjacent, parent, edge, name, captions, group, linked, islands, pending, links };
}

// Keep the full spelling in the accessible title, lookup and inspector.
// Only the short caption below a medallion has a fixed width.
const segments = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
function shortName(name, max=4) {
    let value='', previous='', width=0;
    for (const part of segments ? segments.segment(name) : name) {
        const ch=part.segment ?? part;
        width += /^[a-z0-9 .'-]$/i.test(ch) ? .62 : 1;
        if (width>max) return previous+'…';
        previous=value;
        value+=ch;
    }
    return value;
}

// Resolve shared prefixes once per graph so names stay stable across pages.
// Prefer a recognisable suffix (巡查员00 → 巡…00). If the ending also
// matches, show the distinguishing part inside the name instead.
function chartCaptions(group, name) {
    const captions = new Map(), groups = new Map();
    for (const id of group) {
        const label = shortName(name(id));
        captions.set(id, label);
        if (!label.endsWith('…')) continue;
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(id);
    }
    for (const ids of groups.values()) {
        if (ids.length < 2) continue;
        const parts = ids.map(id => segments ? Array.from(segments.segment(name(id)), p => p.segment) : [...name(id)]);
        let labels = parts.map(chars => chars[0] + '…' + chars.slice(-2).join(''));
        if (new Set(labels).size < ids.length) labels = parts.map(chars => '…' + chars.slice(-3).join(''));
        const byEnding = new Map();
        labels.forEach((label, i) => {
            if (!byEnding.has(label)) byEnding.set(label, []);
            byEnding.get(label).push(i);
        });
        for (const same of byEnding.values()) {
            if (same.length < 2) continue;
            const start = parts[same[0]].findIndex((ch, i) => same.some(j => parts[j][i] !== ch));
            if (start >= 0) for (const i of same) {
                if (start + 2 < parts[i].length) labels[i] = '…' + parts[i].slice(start, start + 2).join('') + '…';
            }
        }
        ids.forEach((id, i) => captions.set(id, labels[i]));
    }
    return captions;
}

function node(uid, m, id, point, mark, selected, indirect) {
    const center = id===m.center, r=center?23:16.5, y=captionY(point,center);
    const name=m.name(id), label=esc(name+(indirect?'，间接关系':''));
    const caption=m.captions.get(id);
    return `<g class="egm-rc-node${center?' is-center':''}${selected?' is-lit':''}${indirect?' is-indirect':''}"
            data-star="${mark}" data-rc="person" ${personAttrs(id)} role="button" aria-pressed="${selected}" aria-label="${label}" tabindex="0">
        <title>${label}</title>
        <circle r="${r+7}" fill="transparent"/><rect x="-25" y="${y-15}" width="50" height="20" fill="transparent"/>
        <g class="egm-rc-plate" pointer-events="none">
            <circle class="egm-rc-aura" r="${r*2.45}" fill="url(#${uid}-wash${mark})"/>
            <circle r="${r}" class="egm-rc-disc"/>
            <circle r="${r}" class="egm-rc-rim" fill="currentColor" stroke="currentColor"/>
            <g class="egm-rc-rotor">
                <circle r="${r+4}" fill="none" stroke="currentColor" stroke-width=".8" stroke-dasharray="17 7 4 9 30 15 3 8 1 6" opacity=".72"/>
                <circle cx="${r+4}" r="1.6" fill="currentColor"/><circle cx="-${r+4}" r="1.25" fill="currentColor"/>
            </g>
            <g transform="scale(${center?1.29:.94}) translate(-12 -12)">${glyph(mark)}</g>
        </g>
        <text class="egm-rc-name${caption.length>3?' is-long':''}" y="${y}">${esc(caption)}</text>
    </g>`;
}

function arc(a, b, coords, mark, label, polarity = 'neutral') {
    const { d, end, angle } = coords;
    return `<g class="egm-rc-arc" data-star="${mark}" data-polarity="${esc(polarity)}" data-rc="edge" ${pairAttrs(a,b)} role="button" tabindex="0" aria-label="${esc(label)}">
        <title>${esc(label)}</title>
        <path class="egm-rc-hit" d="${d}" stroke="transparent" stroke-width="14" fill="none"/>
        <path class="egm-rc-wire" d="${d}" pathLength="1"/>
        <path class="egm-rc-tip" transform="translate(${end}) rotate(${angle})" d="M-6.3 -3.3 0 0 -6.3 3.3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>
    </g>`;
}

// Prefer stance on canvas callouts; when stance is absent, fall back to
// interpersonal addressAs (prefixed with 称 when <=3 chars) so address-only
// links still surface on the constellation plot.
function edgeCalloutLabel(r) {
    if (!r) return '';
    if (r.stance) return r.stance;
    if (r.addressAs) {
        const addr = String(r.addressAs).trim();
        const chars = Array.from(addr);
        if (chars.length >= 1 && chars.length <= 3) return `称${addr}`;
        if (chars.length === 4) return addr;
        if (chars.length > 4) return `${chars.slice(0, 3).join('')}…`;
    }
    return r.kind || '';
}

// The arrow is always visible. Animate a separate, short glint only on
// selected directions and leave the original hit path and focus intact.
function highlight(el, coords, stance, outgoing) {
    const { d, title }=coords;
    const layers=[[5,.105,.14],[2.4,.072,.5],[1.6,.028,1]];
    const len = stance ? Array.from(stance).length : 0;
    const boxW = len <= 2 ? 36 : len === 3 ? 48 : 60;
    const text=stance && title && len>=1 && len<=4 ? `<g transform="translate(${title})">
        <rect x="${-boxW/2}" y="-9" width="${boxW}" height="18" rx="5.5"/>
        <text class="egm-rc-callout" y="4.15">${esc(stance)}</text></g>`:'';
    const light=el.ownerDocument.createElementNS(SVG,'g');
    light.setAttribute('class','egm-rc-highlight');
    light.style.setProperty('--egm-start-time',outgoing?'-.58s':'-1.9s');
    light.innerHTML=layers.map(([w,l,o],i)=>`<path class="egm-rc-glide" d="${d}" pathLength="1" stroke-width="${w}" stroke="${i===2?'var(--rc-gleam)':'currentColor'}" opacity="${o}" stroke-dasharray="${l} 1.2"/>`).join('')+text;
    el.append(light);
}

function record(m, a, b, editable, mark) {
    const r=m.edge(a,b), pair=`${m.name(a)} → ${m.name(b)}`;
    const canEdit=editable && !(a===m.dataCenter && a==='玩家') && !m.people.get(a).pending && (r || !m.people.get(b).pending);
    const edit=canEdit ? button('edit',icon(r?'edit':'plus'),(r?'编辑':'添加')+pair,pairAttrs(a,b)):'';
    const srcTag=r?.source==='lorebook' ? SOURCE_LABELS.lorebook : '';
    const floorPart=Number.isInteger(r?.updatedAtMsg) ? `第 ${r.updatedAtMsg} 楼` : '';
    const floor=[srcTag,floorPart].filter(Boolean).join(' · ');
    const caption=`<span class="egm-rc-direction"><b>${esc(m.name(a))}</b> ${icon('forward')} <b>${esc(m.name(b))}</b></span>`;
    const pol=r ? edgePolarity(r) : '';
    const polText=pol && pol!=='neutral' ? relationPolarityLabel(pol) : '';
    const polBadge=polText ? `<span class="egm-rc-pol" data-polarity="${esc(pol)}">${esc(polText)}</span>` : '';
    const kindBadge=r?.kind ? `<span class="egm-rc-kind" data-polarity="${esc(pol)}">${esc(r.kind)}</span>` : '';
    const addrBadge=r?.addressAs ? `<span class="egm-rc-addr">称「${esc(r.addressAs)}」</span>` : '';
    const state=r
        ? (r.stance || (!r.kind && !r.addressAs) ? `<span class="egm-rc-stance">${esc(r.stance||'未填态度')}</span>` : '')
        : '<small>暂无记录</small>';
    return `<div class="egm-rc-record" data-star="${mark}"${pol ? ` data-polarity="${esc(pol)}"` : ''} ${pairAttrs(a,b)}>
      <div class="egm-rc-row">${medal(mark)}${caption}${kindBadge}${polBadge}${addrBadge}${state}<small class="egm-rc-floor">${esc(floor)}</small>${edit}</div>
      ${r?`<p>${r.trust?`<span>信任${esc(r.trust)}</span>`:''}${esc(r.note || '')}</p>`:''}
    </div>`;
}

function islandList(m, selected, symbols) {
    const one = id => button('person', medal(symbols.get(id))+esc(m.name(id)),m.name(id),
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
                const [from,to] = m.edge(a,b) ? [a,b] : [b,a];
                const arrow = m.edge(to,from) ? '⇄' : '→';
                const pair = `${m.name(from)} ${arrow} ${m.name(to)}`;
                rows.push(`<div class="egm-rc-pair">${one(from)}${button('edge',arrow==='→'?icon('forward'):arrow,pair,pairAttrs(from,to))}${one(to)}</div>`);
            }
        }
        items.push(`<div class="egm-rc-group">${rows.join('')}</div>`);
    }
    const pending=m.pending.map(([a,b])=> {
        const label=`${m.name(a)} → ${m.name(b)}`;
        return button('edge',esc(label),label,pairAttrs(a,b));
    });
    return `${items.length ? '<span class="egm-rc-free-title">游离人物</span>':''}
        <div class="egm-rc-people">${items.join('')}</div>
        ${pending.length ? `<div class="egm-subhead">待核对</div><div class="egm-rc-pending">${pending.join('')}</div>`:''}`;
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

const shell = uid => `
    <div class="egm-rc-bar">
        <div class="egm-rc-summary">${icon('constellation')}<span class="egm-rc-count"></span></div>
        ${button('search',icon('search'),'查找人物或关系')}
        ${button('motion','','切换动效')}
        ${button('history','','按楼层回看')}
    </div>
    <div class="egm-rc-filter" hidden>
        <label class="egm-lookup">${icon('search')}<input type="search" class="text_pole" data-rc="query" placeholder="查找人物或关系" aria-label="查找人物或关系"></label>
        <div class="egm-rc-results"></div>
    </div>
    <div class="egm-rc-history" hidden>
        <label>回看第 <input class="text_pole" type="number" min="0" step="1" inputmode="numeric" data-rc="floor" aria-label="回看楼层"> 楼</label>
        <input type="range" min="0" step="1" data-rc="slider" aria-label="调整回看楼层">
        ${button('latest','最新','回到当前楼层')}
    </div>
    <div class="egm-rc-grid">
        <div class="egm-rc-network">
            <div class="egm-rc-plot">
                <svg viewBox="0 0 360 300" role="group" aria-label="单向关系图。箭头从持有看法的人指向对方。">
                    ${backdrop(uid)}
                    <g class="egm-rc-wires"></g><g class="egm-rc-nodes"></g>
                </svg>
            </div>
            <div class="egm-rc-pager"></div>
            <div class="egm-rc-islands"></div>
        </div>
        <div class="egm-rc-side" aria-live="polite"></div>
    </div>`;

class Chart {
    constructor(root) {
        this.root=root;
        this.doc=root.ownerDocument;
        this.el=this.doc.createElement('div');
        this.el.className='egm-rc';
        this.uid='egm-sky-'+(++chartId);
        this.marks=new Map();
        this.nodes=new Map();
        this.edges=new Map();
        this.moreOpen=false;
        this.el.innerHTML=shell(this.uid);
        root.replaceChildren(this.el);
        // Suspend the sky when the tab is hidden or the plot has scrolled
        // out of the popup. No per-frame JS loop and no offscreen glow work.
        const Observer=this.doc.defaultView?.IntersectionObserver;
        if (Observer) {
            this.observer=new Observer(([entry])=>this.el.classList.toggle('is-away',!entry.isIntersecting));
            this.observer.observe(this.q('plot'));
        }
        this.visibility=()=>this.el.classList.toggle('is-background',this.doc.hidden);
        this.doc.addEventListener('visibilitychange',this.visibility);
        this.visibility();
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
        this.page=0;
        this.selection=[];
        this.searchOffset=0;
    }
    q(cls) {return this.el.querySelector('.egm-rc-'+cls)}
    control(action) {return this.el.querySelector(`[data-rc="${action}"]`)}
    destroy() {
        this.observer?.disconnect();
        this.doc.removeEventListener('visibilitychange',this.visibility);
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
        // Always use the latest host callbacks, even when nothing visual
        // changed. The callback closures own the current revision stamp.
        this.actions=actions;
        const viewKey=JSON.stringify([data.maxFloor,data.asOf,data.people,data.relations]);
        if (!data.focusId && this.viewKey===viewKey) return;
        this.viewKey=viewKey;
        this.m=model(data);
        this.chatId=data.chatId;
        this.max=Math.max(0,Math.trunc(Number(data.maxFloor)||0));
        this.asOf=data.asOf==null ? null : Math.min(this.max,Math.max(0,Math.trunc(data.asOf)||0));
        const m=this.m;
        this.el.hidden=!m.people.has(m.center);
        if (this.el.hidden) return;
        this.marks.set(m.center,marks[0]);
        // Keep recurring identities stable as the history slider moves.
        for (const id of [...m.group,...m.people.keys()]) if (!this.marks.has(id)) {
            this.marks.set(id,marks[1+(this.marks.size-1)%(marks.length-1)]);
        }
        const focus=data.focusId!=null ? String(data.focusId) : null;
        if (focus && m.people.has(focus) && !m.people.get(focus).pending) this.pick(focus);
        else if (this.selection.length!==2 || this.selection.some(id=>!m.people.has(id)) ||
            (this.selection.some(id=>m.people.get(id).pending) && !m.edge(...this.selection))) {
            const direct=m.group.slice(1).find(id=>m.edge(id,m.center)&&m.edge(m.center,id)) || m.group[1];
            if (direct || m.islands.length) this.pick(direct || m.center);
            else this.selection=m.pending[0] || [];
        }
        this.paint();
    }
    pick(id) {
        const m=this.m;
        if (!m.people.has(id)) return;
        let other;
        if (id===m.center) {
            // Do not pair the protagonist with an arbitrary disconnected
            // character before the author has chosen anyone.
            other=this.selection.find(v=>m.adjacent.get(id).has(v)) || m.group[1];
        } else {
            const adjacent=m.adjacent.get(id);
            other=adjacent.has(m.center) ? m.center : m.parent.get(id) || adjacent.values().next().value || m.center;
        }
        this.moreOpen=false;
        this.selection=other ? [id,other] : [];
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
            case 'more':
                this.moreOpen=!this.moreOpen;
                this.showDetails();
                this.control('more')?.focus({preventScroll:true});
                return;
            case 'add':
                if (this.asOf===null && m.people.has(id) && !m.people.get(id).pending) this.actions.onEdit?.(id,'');
                return;
            case 'edit':
                if (this.asOf===null && !m.people.get(from)?.pending && (!m.people.get(to)?.pending||m.edge(from,to))) this.actions.onEdit?.(from,to);
                return;
            case 'profile':
                if (this.asOf===null) this.actions.onProfile?.(id);
                return;
            case 'filterMatrix':
                if (from && to) this.actions.onFilterMatrix?.(from, to, this.asOf);
                return;
            case 'compare':
            case 'edge':
            case 'choose':
                if (rc==='choose') {
                    box.hidden=true;
                    this.pick(from===m.center ? to : from);
                }
                this.moreOpen=false;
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
        if (rc==='locate' || rc==='choose') {
            const match = [...this.el.querySelectorAll('[data-rc="person"]')].find(n => n.dataset.id===(id || from));
            (match || this.control('search')).focus?.({preventScroll:true});
        }
    }
    updateBar() {
        const m=this.m;
        const direct=m.adjacent.get(m.center).size;
        const count=m.promoted
            ? `核心 ${m.name(m.center)} · 直接 ${direct} · 间接 ${m.group.length-direct-1}`
            : `直接 ${direct}  ·  间接 ${m.group.length-direct-1}`;
        if (this.q('count').textContent!==count) this.q('count').textContent=count;
        const history=this.control('history');
        const value=String(this.asOf);
        if (history.dataset.floor!==value) {
            history.dataset.floor=value;
            history.innerHTML=icon('history')+(this.asOf===null?'当前':`第 ${this.asOf} 楼`)+icon('down');
        }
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
        const [a=m.center,b]=this.selection;
        const name=esc(m.name(a)), unlocked=this.asOf===null;
        const personA=m.people.get(a);
        const selfTitleBadge=personA?.selfTitle
            ? `<span class="egm-rc-self-title" title="${esc(m.name(a))}的自我称谓">自称「${esc(personA.selfTitle)}」</span>`
            : '';
        const known=!personA.pending && !(a===m.dataCenter && a==='玩家');
        const profile=unlocked && known && this.actions.onProfile
            ? button('profile',name+'的档案'+icon('right'),m.name(a)+'的档案',personAttrs(a)):'';
        const editable=unlocked && typeof this.actions.onEdit==='function';
        const allowNew=editable && known && [...m.people.keys()].some(id=>id!==a && !m.people.get(id).pending && !m.edge(a,id));
        const add=allowNew ? button('add',icon('plus')+'新增','新增'+m.name(a)+'的单向关系',personAttrs(a)) : '';
        const focusMeta = unlocked
            ? (profile || selfTitleBadge ? `<span class="egm-rc-focus-meta">${profile}${selfTitleBadge}</span>` : '')
            : `<span class="egm-rc-focus-meta">${selfTitleBadge ? `<span class="egm-rc-focus-name">${name}</span>${selfTitleBadge}` : ''}<small>回看 · 只读</small></span>`;
        const heading = `<div class="egm-rc-heading"><div class="egm-subhead">${icon('chain')}单向关系</div>${focusMeta}</div>`;
        if (!b) {
            const hint = allowNew ? '还没有相连的关系。点「新增」记录第一条看法。' : '暂时没有关系记录。';
            return heading+`<div class="egm-rc-empty">${hint}</div>${add}`;
        }
        const other = [...m.adjacent.get(a)].filter(id=>id!==b);
        const row=(from,to)=>record(m,from,to,editable,this.marks.get(from));
        const pair = [row(a,b)];
        if (!m.people.get(a).pending && !m.people.get(b).pending && (m.edge(b,a) || editable)) pair.push(row(b,a));
        const compare = !this.selection.includes(m.center) && !m.people.get(a).pending && !m.adjacent.get(a).has(m.center)
            ? button('compare','与'+esc(m.name(m.center))+'的关系'+icon('right'),'查看与'+m.name(m.center)+'的关系',pairAttrs(a,m.center)):'';
        const more = other.length ? button('more','其他关系 · '+other.length+icon('down'),'查看'+m.name(a)+'的其他关系',
            `class="egm-rc-more" aria-expanded="${this.moreOpen}"`) : '';
        const actions = more || add || compare ? `<div class="egm-rc-actions">${more}${compare}${add}</div>` : '';

        // Pair memory linkage & epistemic info-gap summary card
        let linkage = '';
        if (!m.people.get(a)?.pending && !m.people.get(b)?.pending &&
            !(a===m.dataCenter && a==='玩家') && !(b===m.dataCenter && b==='玩家') &&
            typeof this.actions.onInspectPair === 'function') {
            const info = this.actions.onInspectPair(a, b, this.asOf);
            if (info) {
                const gap = info.infoGap || {};
                const hasAnyData = (info.keyFacts?.length || 0) > 0 || (info.sharedTotal || 0) > 0 ||
                    (gap.aOnlyCount || 0) > 0 || (gap.bOnlyCount || 0) > 0 ||
                    (info.addressHistory?.length || 0) > 0;
                const jumpBtn = typeof this.actions.onFilterMatrix === 'function'
                    ? button('filterMatrix', '在记忆矩阵中查看两人记忆', `在记忆矩阵中筛选 ${info.nameA} 与 ${info.nameB} 的记忆`, `class="egm-rc-filter-btn" ${pairAttrs(a, b)}`)
                    : '';
                if (hasAnyData || jumpBtn) {
                    const fmtFact = (f) => `<div class="egm-rc-mem-item"><span class="egm-rc-mem-id">${esc(f.shortId || f.factId)}${Number.isInteger(f.messageId) ? `·#${f.messageId}` : ''}</span>${f.isSecret ? '🔒 ' : ''}${esc(String(f.content || '').slice(0, 80))}</div>`;
                    const pills = [
                        `<span class="egm-rc-gap-pill">共知 ${info.sharedTotal || 0} 条</span>`,
                        `<span class="egm-rc-gap-pill${gap.aOnlySecretCount ? ' is-secret' : ''}">${esc(info.nameA)} 独知 ${gap.aOnlyCount || 0} 条${gap.aOnlySecretCount ? `（${gap.aOnlySecretCount}秘密）` : ''}</span>`,
                        `<span class="egm-rc-gap-pill${gap.bOnlySecretCount ? ' is-secret' : ''}">${esc(info.nameB)} 独知 ${gap.bOnlyCount || 0} 条${gap.bOnlySecretCount ? `（${gap.bOnlySecretCount}秘密）` : ''}</span>`
                    ].join('');
                    const addrSection = info.addressHistory?.length
                        ? `<div class="egm-rc-mem-group"><div class="egm-rc-mem-label">互称演变</div>${info.addressHistory.map(row => {
                            const trail = row.steps.map(st => `${Number.isInteger(st.floor) ? `#${st.floor} ` : ''}称「${esc(st.addressAs)}」`).join(' → ');
                            return `<div class="egm-rc-mem-item"><span class="egm-rc-mem-id">${esc(row.fromName)}→${esc(row.toName)}</span>${trail}</div>`;
                        }).join('')}</div>`
                        : '';
                    const keySection = info.keyFacts?.length
                        ? `<div class="egm-rc-mem-group"><div class="egm-rc-mem-label">关系关键依据</div>${info.keyFacts.slice(0, 3).map(fmtFact).join('')}</div>`
                        : '';
                    const sharedSection = info.sharedFacts?.length
                        ? `<div class="egm-rc-mem-group"><div class="egm-rc-mem-label">近期共知记忆</div>${info.sharedFacts.slice(0, 2).map(fmtFact).join('')}</div>`
                        : '';
                    const gapSamples = [];
                    if (gap.aOnlySamples?.length) {
                        const s = gap.aOnlySamples[0];
                        gapSamples.push(`<div class="egm-rc-mem-item"><span class="egm-rc-mem-id">仅${esc(info.nameA)}知</span>${s.isSecret ? '🔒 ' : ''}${esc(String(s.content || '').slice(0, 72))}</div>`);
                    }
                    if (gap.bOnlySamples?.length) {
                        const s = gap.bOnlySamples[0];
                        gapSamples.push(`<div class="egm-rc-mem-item"><span class="egm-rc-mem-id">仅${esc(info.nameB)}知</span>${s.isSecret ? '🔒 ' : ''}${esc(String(s.content || '').slice(0, 72))}</div>`);
                    }
                    const gapSection = gapSamples.length
                        ? `<div class="egm-rc-mem-group"><div class="egm-rc-mem-label">信息差速览</div>${gapSamples.join('')}</div>`
                        : '';
                    linkage = `<div class="egm-rc-linkage" ${pairAttrs(a, b)}>
                        <div class="egm-rc-linkage-head"><span class="egm-rc-linkage-title">记忆联动与信息差</span>${jumpBtn}</div>
                        <div class="egm-rc-gap-bar">${pills}</div>
                        ${addrSection}${keySection}${sharedSection}${gapSection}
                    </div>`;
                }
            }
        }

        // Defer building the rest of the roster until explicitly expanded.
        let extra='';
        if (this.moreOpen && other.length) {
            const rows=[];
            for (const id of other) {
                if (m.edge(a,id)) rows.push(row(a,id));
                if (m.edge(id,a)) rows.push(row(id,a));
            }
            extra=`<div class="egm-rc-list">${rows.join('')}</div>`;
        }
        return heading+`<div class="egm-rc-list">${pair.join('')}</div>`+actions+linkage+extra;
    }

    showDetails() {
        const detail=this.detail();
        if (detail===this.lastDetail) return;
        this.lastDetail=detail;
        const side=this.q('side');
        side.innerHTML=detail;
        this.animate(side,[{opacity:.5,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],190);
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
            const el=person.querySelector('.egm-rc-rim,.egm-rc-medal') || person;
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
            tile.style.left=to.x-box.left-22+'px';
            tile.style.top=to.y-box.top-22+'px';
            this.el.append(tile);
            const anim=this.animate(tile,[
                {opacity:.95,transform:`translate(${from.x-to.x}px,${from.y-to.y}px) scale(${from.width/44})`},
                {opacity:.9,offset:.58},
                {opacity:0,transform:`translate(0,0) scale(${to.width/44})`}
            ],360);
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
        // The palette is finite, but each visible slot has a distinct
        // emblem. Reserve existing slots before assigning newcomers.
        if (positions!==this.positions) {
            const available=new Set(marks);
            for (const id of positions.keys()) if (this.positions.has(id)) available.delete(this.marks.get(id));
            for (const id of positions.keys()) {
                if (this.positions.has(id)) continue;
                if (!available.has(this.marks.get(id))) this.marks.set(id,available.values().next().value);
                available.delete(this.marks.get(id));
            }
        }
        const changed=new Set();
        for (const id of this.positions.keys()) if (!positions.has(id)) changed.add(id);
        if (this.positions.size) for (const id of positions.keys()) if (!this.positions.has(id)) changed.add(id);
        const before=this.sample(changed);
        const pager=this.q('pager');
        const pagerHtml=pages>1
            ? button('prev','‹','上一组',this.page?'':'disabled') + `<small>主图 ${this.page+1} / ${pages} · 搜索可查全部关系</small>` + button('next','›','下一组',this.page+1<pages?'':'disabled')
            : sparse?'<small>已聚焦相关连线 · 搜索可查全部关系</small>':'';
        if (this.lastPager!==pagerHtml) {
            this.lastPager=pagerHtml;
            pager.innerHTML=pagerHtml;
        }
        const plot=this.q('plot'), solo=positions.size===1;
        if (solo!==this.solo) {
            plot.firstElementChild.setAttribute('viewBox',solo?'0 87 360 130':'0 0 360 300');
            this.solo=solo;
        }
        this.q('plot').classList.toggle('is-muted',!this.selection.every(id=>m.linked.has(id)));
        this.renderMap(positions,visible);
        this.positions=positions;
        if (this.islandModel!==m) {
            const offset=this.q('people')?.scrollTop || 0;
            this.q('islands').innerHTML=islandList(m,this.selection,this.marks);
            this.q('islands').hidden=!m.islands.length && !m.pending.length;
            if (offset) this.q('people').scrollTop=offset;
            this.islandModel=m;
        } else {
            for (const person of this.q('people').querySelectorAll('[data-rc=person]')) {
                const active=String(this.selection.includes(person.dataset.id));
                if (person.getAttribute('aria-pressed')!==active) person.setAttribute('aria-pressed',active);
            }
        }
        this.showDetails();
        this.migrate(before);
    }
    renderMap(positions, visible) {
        const m=this.m, selected=this.selection;
        const nodes=this.q('nodes'), wires=this.q('wires');
        const newNodes=new Map(), newEdges=new Map(), foreground=[];
        const fragment=this.doc.createElementNS(SVG,'g');
        for (const [id,point] of positions) {
            const active=selected.includes(id) || (!selected.length && id===m.center);
            const indirect=id!==m.center && !m.adjacent.get(m.center).has(id);
            const previous=this.positions.get(id);
            let el=this.nodes.get(id);
            if (!el || el.dataset.label!==m.name(id) || el.dataset.caption!==m.captions.get(id) ||
                el.classList.contains('is-indirect')!==indirect) {
                el?.remove();
                fragment.innerHTML=node(this.uid,m,id,point,this.marks.get(id),active,indirect);
                el=fragment.firstElementChild;
                el.dataset.label=m.name(id);
                el.dataset.caption=m.captions.get(id);
                nodes.append(el);
                this.animate(el.querySelector('.egm-rc-plate'),[
                    {opacity:.45,transform:'scale(.88)'},{opacity:1,transform:'scale(1)'}
                ],220,newNodes.size*16);
            } else if (active!==el.classList.contains('is-lit')) {
                if (active) this.animate(el.querySelector('.egm-rc-plate'),[
                    {transform:'scale(.94)'},{transform:'scale(1.07)',offset:.56},{transform:'scale(1)'}
                ],320);
                el.classList.toggle('is-lit',active);
                el.setAttribute('aria-pressed',String(active));
            }
            if (point!==previous || !el.hasAttribute('transform')) {
                el.setAttribute('transform',`translate(${point.join(' ')})`);
                el.querySelector('.egm-rc-name').setAttribute('y',captionY(point,id===m.center));
                el.querySelector('rect').setAttribute('y',captionY(point,id===m.center)-15);
            }
            newNodes.set(id,el);
        }
        for(const [id,el] of this.nodes) if (!newNodes.has(id)) el.remove();
        this.nodes=newNodes;

        for (const [a,b] of visible) {
            const key=JSON.stringify([a,b]);
            const previous=this.edges.get(key);
            const both=!!m.edge(b,a);
            const coords=previous && both===previous.both && positions===this.positions
                ? previous.coords : route(a,b,both,positions);
            const lit=selected.includes(a) && selected.includes(b);
            const edgeObj=m.edge(a,b);
            const callout=edgeCalloutLabel(edgeObj);
            const pol=edgePolarity(edgeObj);
            const addrPart=edgeObj.addressAs ? `称「${edgeObj.addressAs}」` : '';
            const desc=[addrPart, edgeObj.kind, edgeObj.stance].filter((v,i,arr)=>v && arr.indexOf(v)===i).join(' · ');
            const label=m.name(a)+' 对 '+m.name(b)+(desc?' · '+desc:'');
            let el=previous?.el;
            if (!previous || previous.coords!==coords || previous.label!==label || previous.pol!==pol) {
                el?.remove();
                fragment.innerHTML=arc(a,b,coords,this.marks.get(a),label,pol);
                el=fragment.firstElementChild;
                wires.append(el);
            }
            const wasLit=el.classList.contains('is-lit');
            if (lit!==wasLit || (lit && previous && previous.callout!==callout)) {
                el.classList.toggle('is-lit',lit);
                el.querySelector('.egm-rc-highlight')?.remove();
                if (lit) highlight(el,coords,callout,selected[0]===a);
            }
            if (lit) foreground.push(el);
            newEdges.set(key,{el,coords,both,label,pol,callout});
        }
        for (const [key,edge] of this.edges) if (!newEdges.has(key)) edge.el.remove();
        // Keep labels above crossing paths without moving an active
        // keyboard target or restarting its running animation.
        for (const el of foreground) {
            const next=el.nextElementSibling;
            if (!next || (foreground.includes(next) && !next.nextElementSibling)) continue;
            if (wires.moveBefore) wires.moveBefore(el,null);
            else if (this.doc.activeElement!==el) wires.append(el);
        }
        this.edges=newEdges;
    }
}

export function renderRelationChart(root, data, actions={}) {
    if (!root || !data) return;
    let chart=charts.get(root);
    if (chart && (chart.chatId!==data.chatId || chart.m.dataCenter!==String(data.centerId??'') || chart.el.parentElement!==root)) {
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
