/**
 * Read-only projection of the active chat's directed relationships.
 * The host owns edits and history. This module holds only the selection,
 * layout and filter state for the lifetime of the chart's container.
 */
import { icon } from './ui_art.js';
import { layout, pageSize, route } from './relation_geometry.js';

const charts = new WeakMap();
const SVG = 'http://www.w3.org/2000/svg';
const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const button = (action, content, label, attrs = '') =>
    `<button type="button" data-rc="${action}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${content}</button>`;
const pairAttrs = (a, b) => `data-from="${esc(a)}" data-to="${esc(b)}"`;
const personAttrs = id => `data-id="${esc(id)}"`;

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

// Keep each glyph cluster together in two short lines. Full names are always
// available in the title, accessibility tree, selected heading and lookup.
const segments = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
function nodeLabel(name) {
    const chars = segments ? Array.from(segments.segment(name), part => part.segment) : Array.from(name);
    const width = ch => /^[a-z0-9 .'-]$/i.test(ch) ? .62 : 1;
    const units = list => list.reduce((sum,ch) => sum + width(ch), 0);
    const lines = [[]];
    for (const ch of chars) {
        if (units(lines.at(-1)) + width(ch) > 3.1) {
            if (lines.length === 2) {
                while (units(lines[1]) > 2.05) lines[1].pop();
                lines[1].push('…');
                break;
            }
            lines.push([]);
        }
        lines.at(-1).push(ch);
    }
    if (lines.length === 2 && chars.length === 4) lines[1].unshift(lines[0].pop());
    return lines.map((line,i) => {
        const y = lines.length === 1 ? 0 : i ? 6.8 : -6.8;
        return `<tspan x="0" y="${y}">${esc(line.join(''))}</tspan>`;
    }).join('');
}

function node(m, id, selected, indirect) {
    const name = m.name(id);
    const label = esc(name + (indirect ? '，间接关系' : ''));
    return `<g class="egm-rc-node${id===m.center?' is-center':''}${selected?' is-lit':''}${indirect?' is-indirect':''}"
            data-rc="person" ${personAttrs(id)} role="button" aria-pressed="${selected}" aria-label="${label}" tabindex="0">
        <title>${label}</title>
        <g class="egm-rc-plate">
            <circle r="27" fill="transparent"/>
            <circle r="25.5" class="egm-rc-halo"/>
            <circle r="23.5" class="egm-rc-rim"/>
            <text class="egm-rc-name">${nodeLabel(name)}</text>
        </g>
    </g>`;
}

function arc(m, a, b, lit, coords) {
    const { d, end, angle } = coords;
    const stance = m.edge(a,b).stance;
    const label = esc(m.name(a)+' 对 '+m.name(b)+(stance ? ' · '+stance : ''));
    return `<g class="egm-rc-arc${lit?' is-lit':''}" data-rc="edge" ${pairAttrs(a,b)} role="button" tabindex="0" aria-label="${label}">
        <title>${label}</title>
        <path class="egm-rc-hit" d="${d}" stroke="transparent" stroke-width="16" fill="none"/>
        <path class="egm-rc-wire" d="${d}" pathLength="1"/>
        <path class="egm-rc-tip" transform="translate(${end}) rotate(${angle})" d="M-8 -4 0 0 -8 4Z"/>
    </g>`;
}

// Never infer trust or a reciprocal stance. Blank directions are only
// suggestions for a new entry and never become edges in the graph.
function record(m, a, b, editable) {
    const r = m.edge(a,b), pair = `${m.name(a)} → ${m.name(b)}`;
    const canEdit = editable && !(a===m.center && a==='玩家') && !m.people.get(a).pending && (r || !m.people.get(b).pending);
    const edit = canEdit ? button('edit',icon(r?'edit':'plus'),(r?'编辑':'添加')+pair,pairAttrs(a,b)) : '';
    const direction = `<span class="egm-rc-direction">${esc(pair)}</span>`;
    const row = r ? `<details>
        <summary>${direction}<span class="egm-rc-stance">${esc(r.stance || '未填态度')}</span>${icon('down')}</summary>
        <div class="egm-rc-info">
          <div class="egm-rc-fields"><span>信任 · ${esc(r.trust || '未填')}</span>${Number.isInteger(r.updatedAtMsg)?`<span>第 ${r.updatedAtMsg} 楼</span>`:''}</div>
          ${r.note?`<p>${esc(r.note)}</p>`:''}
        </div>
      </details>` : `<div class="egm-rc-blank">${direction}<small>暂无记录</small></div>`;
    return `<div class="egm-rc-record" ${pairAttrs(a,b)}>${row}${edit}</div>`;
}

function islandList(m, selected) {
    const one = id => button('person', esc(m.name(id)),m.name(id),
        `${personAttrs(id)} aria-pressed="${id===selected}"`);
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
                rows.push(`<div class="egm-rc-pair">${one(from)}${button('edge',arrow,pair,pairAttrs(from,to))}${one(to)}</div>`);
            }
        }
        items.push(`<div class="egm-rc-group">${rows.join('')}</div>`);
    }
    const pending=m.pending.map(([a,b])=> {
        const label=`${m.name(a)} → ${m.name(b)}`;
        return button('edge',esc(label),label,pairAttrs(a,b));
    });
    return `${items.length ? '<div class="egm-subhead">游离人物</div>':''}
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

const shell = `
    <div class="egm-rc-bar">
        <div class="egm-subhead">${icon('chain')}单向关系</div>
        <small class="egm-rc-count"></small>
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
                <svg viewBox="0 0 326 284" role="group" aria-label="单向关系图。箭头从持有看法的人指向对方。">
                    <ellipse class="egm-rc-orbit" fill="none" stroke-dasharray="2 5" aria-hidden="true"/>
                    <g class="egm-rc-wires"></g><g class="egm-rc-nodes"></g>
                </svg>
            </div>
            <div class="egm-rc-pager"></div>
        </div>
        <div class="egm-rc-side" aria-live="polite"></div>
        <div class="egm-rc-islands"></div>
    </div>`;

class Chart {
    constructor(root) {
        this.root=root;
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
            case 'add':
                if (this.asOf===null && m.people.has(id) && !m.people.get(id).pending) this.actions.onEdit?.(id,'');
                return;
            case 'edit':
                if (this.asOf===null && !m.people.get(from)?.pending && (!m.people.get(to)?.pending||m.edge(from,to))) this.actions.onEdit?.(from,to);
                return;
            case 'profile':
                if (this.asOf===null) this.actions.onProfile?.(id);
                return;
            case 'compare':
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
        if (rc==='edge' || rc==='choose') {
            // The chosen direction comes first, even if the other person
            // holds an independent opinion in the opposite direction.
            const detail=this.q('record')?.querySelector('details');
            if (detail) detail.open=true;
        }
        if (rc==='locate' || rc==='choose') {
            const match = [...this.el.querySelectorAll('[data-rc="person"]')].find(n => n.dataset.id===(id || from));
            (match || this.control('search')).focus?.({preventScroll:true});
        }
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
        const [a=m.center,b]=this.selection;
        const name=esc(m.name(a));
        const unlocked=this.asOf===null;
        const known=!m.people.get(a).pending && !(a===m.center && a==='玩家');
        const profile=unlocked && known && this.actions.onProfile
            ? button('profile','档案'+icon('right'),m.name(a)+'的档案',personAttrs(a)):'';
        const editable=unlocked && typeof this.actions.onEdit==='function';
        const allowNew=editable && known && [...m.people.keys()].some(id=>id!==a && !m.people.get(id).pending && !m.edge(a,id));
        const add=allowNew ? button('add',icon('plus')+'新增','新增'+m.name(a)+'的单向关系',personAttrs(a)) : '';
        const status=unlocked ? '' : '<small>回看 · 只读</small>';
        const heading = `<div class="egm-rc-heading"><div class="egm-subhead"><strong>${name}的看法</strong></div>${status}${profile}${add}</div>`;
        if (!b) {
            const hint = allowNew ? '还没有相连的关系。点「新增」记录第一条看法。' : '暂时没有关系记录。';
            return heading+'<div class="egm-rc-empty">'+hint+'</div>';
        }
        const others=[...m.adjacent.get(a)].filter(id=>id!==b);
        // Pin the selected pair above the other links. Other relationships
        // remain reachable even when the main graph is split over pages.
        const rows = outgoing => {
            const ids = [b,...others].filter(id => outgoing ? m.edge(a,id) : m.edge(id,a));
            if (editable && known && !m.people.get(b).pending && !ids.includes(b)) ids.push(b);
            if (!ids.length) return '';
            const row = id => outgoing ? record(m,a,id,editable) : record(m,id,a,editable);
            const extra = ids.length>5 ? `<details class="egm-rc-rest"><summary>还有 ${ids.length-5} 条${icon('down')}</summary>${ids.slice(5).map(row).join('')}</details>` : '';
            return `<div class="egm-rc-list">${ids.slice(0,5).map(row).join('')}${extra}</div>`;
        };
        const outgoing = rows(true);
        const incoming = rows(false);
        const compare = !this.selection.includes(m.center) && !m.people.get(a).pending && !m.adjacent.get(a).has(m.center)
            ? button('compare','与'+esc(m.name(m.center))+'的关系'+icon('right'),'查看与'+m.name(m.center)+'的关系',pairAttrs(a,m.center)):'';
        return heading + (outgoing || '<div class="egm-rc-empty">暂无这一方向的记录</div>') +
            (incoming ? `<div class="egm-subhead"><strong>他人对${name}的看法</strong></div>${incoming}` : '') + compare;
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
            const el=person.querySelector('.egm-rc-rim') || person;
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
            tile.textContent=this.m.name(id);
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
        const {positions, visible, sparse, orbit}=layout(m,this.selection,this.page,this.positions);
        const changed=new Set();
        for (const id of this.positions.keys()) if (!positions.has(id)) changed.add(id);
        if (this.positions.size) for (const id of positions.keys()) if (!this.positions.has(id)) changed.add(id);
        const before=this.sample(changed);
        const pager=this.q('pager');
        pager.innerHTML=pages>1
            ? button('prev','‹','上一组',this.page?'':'disabled') + `<small>主图 ${this.page+1} / ${pages} · 搜索可查全部关系</small>` + button('next','›','下一组',this.page+1<pages?'':'disabled')
            : sparse?'<small>已聚焦相关连线 · 搜索可查全部关系</small>':'';
        const ellipse=this.q('orbit');
        // Leave space for the roster and Add action before the first link.
        const solo=positions.size===1;
        ellipse.ownerSVGElement.setAttribute('viewBox',solo?'0 94 326 96':'0 0 326 284');
        for (const [key,value] of Object.entries(orbit)) ellipse.setAttribute(key,String(value));
        ellipse.toggleAttribute('hidden',solo);
        this.q('plot').classList.toggle('is-muted',!this.selection.every(id=>m.linked.has(id)));
        this.renderMap(positions,visible);
        this.positions=positions;
        if (this.islandModel!==m) {
            const offset=this.q('people')?.scrollTop || 0;
            this.q('islands').innerHTML=islandList(m,this.selection[0]);
            this.q('islands').hidden=!m.islands.length && !m.pending.length;
            this.q('people').scrollTop=offset;
            this.islandModel=m;
        } else {
            for (const person of this.q('people').querySelectorAll('[data-rc=person]')) {
                const active=String(this.selection[0]===person.dataset.id);
                if (person.getAttribute('aria-pressed')!==active) person.setAttribute('aria-pressed',active);
            }
        }
        const detail=this.detail();
        if (detail!==this.lastDetail) {
            this.lastDetail=detail;
            this.q('side').innerHTML=detail;
            this.animate(this.q('side'),[{opacity:.4,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],180);
        }
        this.migrate(before);
    }
    renderMap(positions, visible) {
        const m=this.m;
        const focus=this.selection[0] || m.center;
        const nodes=this.q('nodes'), wires=this.q('wires');
        const existingNodes=new Map([...nodes.children].map(el=>[el.dataset.id,el]));
        const existingEdges=new Map([...wires.children].map(el=>[JSON.stringify([el.dataset.from,el.dataset.to]),el]));
        const fragment=this.doc.createElementNS(SVG,'g');
        let i=0;
        for (const [id,point] of positions) {
            const active=focus===id, indirect=id!==m.center&&!m.adjacent.get(m.center).has(id);
            let el=existingNodes.get(id);
            existingNodes.delete(id);
            const previous=this.positions.get(id);
            if (!el || el.querySelector('title').textContent!==m.name(id)+(indirect?'，间接关系':'')) {
                el?.remove();
                fragment.innerHTML=node(m,id,active,indirect);
                el=fragment.firstElementChild;
                nodes.append(el);
                this.animate(el.querySelector('.egm-rc-plate'),[
                    {opacity:0,transform:'scale(.86)'},{opacity:1,transform:'scale(1)'}
                ],220,i*24);
            } else {
                if (previous && (point[0]!==previous[0] || point[1]!==previous[1])) {
                    this.animate(el.querySelector('.egm-rc-plate'),[
                        {transform:`translate(${previous[0]-point[0]}px,${previous[1]-point[1]}px)`},
                        {transform:'translate(0,0)'}
                    ],260);
                } else if (active && !el.classList.contains('is-lit')) {
                    this.animate(el.querySelector('.egm-rc-plate'),[{transform:'scale(.96)'},{transform:'scale(1.045)',offset:.55},{transform:'scale(1)'}],260);
                }
                el.classList.toggle('is-lit',active);
                el.setAttribute('aria-pressed',String(active));
            }
            el.setAttribute('transform',`translate(${point.join(' ')})`);
            i++;
        }
        for (const el of existingNodes.values()) el.remove();

        for (const [a,b] of visible) {
            const key=JSON.stringify([a,b]);
            let el=existingEdges.get(key);
            existingEdges.delete(key);
            const coords=route(a,b,!!m.edge(b,a),positions);
            const lit=focus===a || focus===b;
            const stance=m.edge(a,b).stance;
            const label=m.name(a)+' 对 '+m.name(b)+(stance ? ' · '+stance : '');
            if (el && el.querySelector('.egm-rc-wire').getAttribute('d')===coords.d && el.getAttribute('aria-label')===label) {
                el.classList.toggle('is-lit',lit);
                continue;
            }
            el?.remove();
            fragment.innerHTML=arc(m,a,b,lit,coords);
            el=fragment.firstElementChild;
            wires.append(el);
            this.animate(el.querySelector('.egm-rc-wire'),[
                {strokeDasharray:'1 1',strokeDashoffset:'1'},{strokeDasharray:'1 1',strokeDashoffset:'0'}
            ],290,45);
            this.animate(el.querySelector('.egm-rc-tip'),[{opacity:0},{opacity:1}],120,210);
        }
        for (const el of existingEdges.values()) el.remove();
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
