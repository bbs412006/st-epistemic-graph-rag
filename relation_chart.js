/**
 * Read-only projection of the active chat's directed relationships.
 * The host owns edits and history. This module holds only the selection,
 * layout, viewport zoom/pan, and filter state for the lifetime of the container.
 */
import { icon } from './ui_art.js';
import { marks, medal, backdrop, backdropDefs, extractSurname } from './relation_art.js';
import { NEBULA_BACKDROP_URL, STARFIELD_DUST_URL } from './nebula_assets.js';
import { CHART_VIEWBOX, FULL_VIEWBOX, SOLO_VIEWBOX, captionY, layout, pageSize, route, sealRadius } from './relation_geometry.js';
import { RELATION_POLARITIES, inferRelationPolarity, relationPolarityLabel } from './relation_history.js';

const charts = new WeakMap();
let chartId = 0;
const SVG = 'http://www.w3.org/2000/svg';
const MIN_ZOOM = 0.55;
const MAX_ZOOM = 2.8;
const PAN_DRAG_PX = 3;
const ISLAND_INITIAL_LIMIT = 24;
const WHEEL_COMMIT_MS = 140;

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
            const selfTitleVariants = Array.isArray(person.selfTitleVariants)
                ? person.selfTitleVariants.map(v => String(v || '').trim()).filter(v => v && v !== selfTitle)
                : [];
            people.set(id, {
                id,
                name: String(person.name || id),
                pending: person.kind === 'unresolved',
                ...(selfTitle ? { selfTitle } : {}),
                ...(selfTitleVariants.length ? { selfTitleVariants } : {})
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
// Only the short caption below a seal has a fixed width.
const segments = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;
function shortName(name, max=4) {
    let value='', previous='', width=0;
    for (const part of segments ? segments.segment(name) : name) {
        const ch=part.segment ?? part;
        width += /^[a-z0-9 .·'/-]$/i.test(ch) ? .62 : 1;
        if (width>max) return previous+'…';
        previous=value;
        value+=ch;
    }
    return value;
}

function measureLabelWidth(text) {
    let units = 0;
    for (const part of segments ? segments.segment(text) : text) {
        const ch = part.segment ?? part;
        units += /^[a-z0-9 .·'/-]$/i.test(ch) ? 0.62 : 1;
    }
    return Math.max(40, Math.round(units * 13 + 16));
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

// Inline text on straight lines prioritizes relationship kind (never addressAs),
// falling back to stance and then non-neutral polarity short label.
function edgeInlineLabel(r, polarity) {
    if (!r) return '';
    const kind = String(r.kind || '').trim();
    if (kind) return shortName(kind, 5);
    const stance = String(r.stance || '').trim();
    if (stance) return shortName(stance, 5);
    if (polarity && polarity !== 'neutral') return relationPolarityLabel(polarity, { short: true });
    return '';
}

function node(uid, m, id, point, mark, selected, indirect) {
    const center = id === m.center;
    const r = sealRadius(center);
    const size = r * 2;
    const rx = center ? 9 : 7.5;
    const y = captionY(point, center);
    const name = m.name(id);
    const label = esc(name + (indirect ? '，间接关系' : ''));
    const caption = m.captions.get(id);
    const surname = extractSurname(name);
    const compound = Array.from(surname).length > 1;
    return `<g class="egm-rc-node${center ? ' is-center' : ''}${selected ? ' is-lit' : ''}${indirect ? ' is-indirect' : ''}"
            data-star="${mark}" data-rc="person" ${personAttrs(id)} role="button" aria-pressed="${selected}" aria-label="${label}" tabindex="0">
        <title>${label}</title>
        <rect class="egm-rc-hit-seal" x="${-r - 6}" y="${-r - 6}" width="${size + 12}" height="${size + 12}" rx="${rx + 3}" fill="transparent"/>
        <rect class="egm-rc-hit-cap" x="-38" y="${y - 12}" width="76" height="24" fill="transparent"/>
        <g class="egm-rc-plate" pointer-events="none">
            <circle class="egm-rc-aura" r="${r * 2.15}" fill="url(#${uid}-wash${mark})"/>
            <rect class="egm-rc-seal-outer" x="${-r - 4}" y="${-r - 4}" width="${size + 8}" height="${size + 8}" rx="${rx + 3}"/>
            <rect class="egm-rc-disc" x="${-r}" y="${-r}" width="${size}" height="${size}" rx="${rx}"/>
            <rect class="egm-rc-rim" x="${-r}" y="${-r}" width="${size}" height="${size}" rx="${rx}"/>
            <rect class="egm-rc-seal-inner" x="${-r + 3.5}" y="${-r + 3.5}" width="${size - 7}" height="${size - 7}" rx="${Math.max(3.5, rx - 3)}"/>
            <text class="egm-rc-surname${compound ? ' is-compound' : ''}" y="1">${esc(surname)}</text>
        </g>
        <text class="egm-rc-name${caption.length > 3 ? ' is-long' : ''}" y="${y}">${esc(caption)}</text>
    </g>`;
}

function arc(gradId, a, b, coords, mark, label, polarity = 'neutral', inlineText = '') {
    const { d, start, end, title, angle } = coords;
    const tag = inlineText && title
        ? (() => {
            const w = measureLabelWidth(inlineText);
            return `<g class="egm-rc-tag" transform="translate(${title[0]},${title[1]})">
                <rect class="egm-rc-tag-bg" x="${-w / 2}" y="-10.5" width="${w}" height="21" rx="4"/>
                <rect class="egm-rc-tag-bar" x="${-w / 2}" y="-10.5" width="3" height="21" rx="1.5"/>
                <text class="egm-rc-callout" x="1.5" y="0.5">${esc(inlineText)}</text>
            </g>`;
        })()
        : '';
    return `<g class="egm-rc-arc" data-star="${mark}" data-polarity="${esc(polarity)}" data-rc="edge" ${pairAttrs(a,b)} role="button" tabindex="0" aria-label="${esc(label)}">
        <title>${esc(label)}</title>
        <defs>
            <linearGradient id="${esc(gradId)}" gradientUnits="userSpaceOnUse" x1="${start[0]}" y1="${start[1]}" x2="${end[0]}" y2="${end[1]}">
                <stop offset="0%" stop-color="currentColor" stop-opacity=".38"/>
                <stop offset="58%" stop-color="currentColor" stop-opacity=".9"/>
                <stop offset="100%" stop-color="currentColor" stop-opacity="1"/>
            </linearGradient>
        </defs>
        <path class="egm-rc-hit" d="${d}" stroke="transparent" stroke-width="15" fill="none"/>
        <path class="egm-rc-wire" d="${d}" pathLength="1" stroke="url(#${esc(gradId)})"/>
        <path class="egm-rc-tip" transform="translate(${end[0]},${end[1]}) rotate(${angle})" d="M2 0L-7.8 -4L-5.3 0L-7.8 4Z"/>
        ${tag}
    </g>`;
}

// Render a 100% GPU-composited straight-line light pulse in the HTML overlay layer
// (avoids per-frame CPU SVG stroke-dashoffset repaints and layout invalidation).
function beamHtml(coords, pol, outgoing, vbY, vbH) {
    const { start, end, angle } = coords;
    const len = Math.hypot(end[0] - start[0], end[1] - start[1]);
    if (len < 12) return '';
    const leftPct = (start[0] / CHART_VIEWBOX.width) * 100;
    const topPct = ((start[1] - vbY) / vbH) * 100;
    const widthPct = (len / CHART_VIEWBOX.width) * 100;
    const delay = outgoing ? '-.58s' : '-1.9s';
    return `<span class="egm-rc-beam" data-polarity="${esc(pol)}" style="left:${leftPct.toFixed(3)}%;top:${topPct.toFixed(3)}%;width:${widthPct.toFixed(3)}%;transform:translate3d(0,-50%,0) rotate(${angle}deg)"><i class="egm-rc-glide" style="--egm-start-time:${delay}"></i></span>`;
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
    const addrBadge=r?.addressAs ? `<span class="egm-rc-addr" title="最近常用称呼">称「${esc(r.addressAs)}」</span>` : '';
    const addrVarBadges=Array.isArray(r?.addressVariants) && r.addressVariants.length
        ? r.addressVariants.map(v => `<span class="egm-rc-variant-tag" title="近期偶用称呼">偶用「${esc(v)}」</span>`).join('')
        : '';
    const state=r
        ? (r.stance || (!r.kind && !r.addressAs) ? `<span class="egm-rc-stance">${esc(r.stance||'未填态度')}</span>` : '')
        : '<small>暂无记录</small>';
    return `<div class="egm-rc-record" data-star="${mark}"${pol ? ` data-polarity="${esc(pol)}"` : ''} ${pairAttrs(a,b)}>
      <div class="egm-rc-row">${medal(mark)}${caption}${kindBadge}${polBadge}${addrBadge}${addrVarBadges}${state}<small class="egm-rc-floor">${esc(floor)}</small>${edit}</div>
      ${r?`<p>${r.trust?`<span>信任${esc(r.trust)}</span>`:''}${esc(r.note || '')}</p>`:''}
    </div>`;
}

function islandList(m, selected, symbols, expanded = false) {
    const one = id => button('person', medal(symbols.get(id))+esc(m.name(id)),m.name(id),
        `${personAttrs(id)} aria-pressed="${selected.includes(id)}"`);
    const items=[];
    for (const ids of m.islands) {
        if (ids.length===1) {
            items.push({ ids, html: one(ids[0]) });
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
        items.push({ ids, html: `<div class="egm-rc-group">${rows.join('')}</div>` });
    }
    let visibleHtml;
    if (items.length <= ISLAND_INITIAL_LIMIT) {
        visibleHtml = items.map(it => it.html).join('');
    } else if (expanded) {
        visibleHtml = items.map(it => it.html).join('') +
            button('collapse-islands', '收起游离人物', '收起超出预览数量的游离人物', 'class="egm-rc-islands-more"');
    } else {
        const picked = [];
        const pickedIdx = new Set();
        for (let i = 0; i < items.length && picked.length < ISLAND_INITIAL_LIMIT; i++) {
            picked.push(items[i].html);
            pickedIdx.add(i);
        }
        if (selected.length) {
            for (let i = ISLAND_INITIAL_LIMIT; i < items.length; i++) {
                if (items[i].ids.some(id => selected.includes(id))) {
                    picked.push(items[i].html);
                    pickedIdx.add(i);
                }
            }
        }
        const remaining = items.length - pickedIdx.size;
        visibleHtml = picked.join('') +
            (remaining > 0 ? button('expand-islands', `展开其余 ${remaining} 项`, `展开其余 ${remaining} 组游离人物`, 'class="egm-rc-islands-more"') : '');
    }
    const pending=m.pending.map(([a,b])=> {
        const label=`${m.name(a)} → ${m.name(b)}`;
        return button('edge',esc(label),label,pairAttrs(a,b));
    });
    return `${items.length ? '<span class="egm-rc-free-title">游离人物</span>':''}
        <div class="egm-rc-people">${visibleHtml}</div>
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

function legendChipsHtml() {
    return RELATION_POLARITIES.map(pol => {
        const short = relationPolarityLabel(pol, { short: true });
        const full = relationPolarityLabel(pol);
        return button(
            'polarity-filter',
            `<span class="egm-rc-pol-dot" aria-hidden="true"></span><span>${esc(short)}</span>`,
            `筛选「${full}」关系连线`,
            `class="egm-rc-legend-chip" data-polarity="${esc(pol)}" aria-pressed="false"`
        );
    }).join('');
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
                <div class="egm-rc-sky" aria-hidden="true">
                    <div class="egm-rc-sky-cam">
                        <div class="egm-rc-sky-breathe">
                            <img class="egm-rc-nebula-img" src="${NEBULA_BACKDROP_URL}" alt="" decoding="async" draggable="false">
                        </div>
                        <img class="egm-rc-sky-dust" src="${STARFIELD_DUST_URL}" alt="" decoding="async" draggable="false">
                    </div>
                    <div class="egm-rc-sky-vignette"></div>
                </div>
                <div class="egm-rc-stage">
                    <svg viewBox="${FULL_VIEWBOX}" role="group" aria-label="单向关系图。箭头从持有看法的人指向对方。">
                        ${backdropDefs(uid)}
                        <g class="egm-rc-viewport">
                            ${backdrop(uid)}
                            <g class="egm-rc-wires"></g>
                            <g class="egm-rc-nodes"></g>
                        </g>
                    </svg>
                    <div class="egm-rc-fx" aria-hidden="true">
                        <div class="egm-rc-fx-viewport">
                            <span class="egm-rc-aura-fx"></span>
                            <span class="egm-rc-drift"><i class="egm-rc-drift-dot"></i></span>
                            <div class="egm-rc-beams"></div>
                        </div>
                    </div>
                </div>
            </div>
            <div class="egm-rc-canvas-bar">
                <div class="egm-rc-legend-head">
                    ${button('legend', `<span class="egm-rc-swatch-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>图例</span>${icon('down')}`, '展开或收起关系色彩图例', 'class="egm-rc-legend-toggle" aria-expanded="false"')}
                    <span class="egm-rc-active-pol" hidden></span>
                </div>
                <div class="egm-rc-zoom" role="group" aria-label="关系图缩放控制">
                    ${button('zoom-out', '−', '缩小关系图', 'class="egm-rc-zoom-btn"')}
                    ${button('zoom-reset', '100%', '重置为 100% 缩放', 'class="egm-rc-zoom-readout"')}
                    ${button('zoom-in', '+', '放大关系图', 'class="egm-rc-zoom-btn"')}
                    ${button('zoom-fit', '回中', '居中并复位画布', 'class="egm-rc-zoom-fit"')}
                </div>
            </div>
            <div class="egm-rc-legend-panel" hidden>
                ${legendChipsHtml()}
                ${button('polarity-clear', '全部', '清除关系色彩筛选', 'class="egm-rc-legend-clear" hidden')}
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
        this.legendOpen=false;
        this.islandsExpanded=false;
        this.polarityFilter=null;
        this.edgeSeq=0;
        this.zoom={ x: 0, y: 0, k: 1 };
        this.committedZoom={ x: 0, y: 0, k: 1 };
        this.skyFocus={ x: 0, y: 0, rot: 0 };
        this.stageFlipAnim=null;
        this.gestureMetrics=null;
        this.previewActive=false;
        this.panRaf=0;
        this.wheelCommitTimer=0;
        this.suppressClickTimer=0;
        this.lastZoomUi=null;
        this.dragListenersAttached=false;
        this.suppressClick=false;
        this.lastPeople=null;
        this.lastRelations=null;
        this.lastMaxFloor=null;
        this.lastAsOf=undefined;
        this.lastCenterId=null;
        this.pairCache=null;
        this.lastIslandSelectionKey='';
        this.lastBeamsKey='';
        this.el.innerHTML=shell(this.uid);
        root.replaceChildren(this.el);
        const plot = this.q('plot');
        const legendPanel = this.q('legend-panel');
        this.els = {
            plot,
            skyCam: this.q('sky-cam'),
            stage: this.q('stage'),
            svg: plot.querySelector('svg'),
            viewport: this.q('viewport'),
            fxViewport: this.q('fx-viewport'),
            beams: this.q('beams'),
            wires: this.q('wires'),
            nodes: this.q('nodes'),
            count: this.q('count'),
            filter: this.q('filter'),
            results: this.q('results'),
            history: this.q('history'),
            pager: this.q('pager'),
            islands: this.q('islands'),
            side: this.q('side'),
            legendPanel,
            activePol: this.q('active-pol'),
            zoomReset: this.control('zoom-reset'),
            zoomOut: this.control('zoom-out'),
            zoomIn: this.control('zoom-in'),
            zoomFit: this.control('zoom-fit'),
            legendToggle: this.control('legend'),
            polarityClear: this.control('polarity-clear'),
            polarityChips: legendPanel ? [...legendPanel.querySelectorAll('[data-rc="polarity-filter"]')] : [],
            motionBtn: this.control('motion'),
            historyBtn: this.control('history'),
            searchBtn: this.control('search'),
            latestBtn: this.control('latest'),
            floorInput: this.control('floor'),
            sliderInput: this.control('slider'),
            queryInput: this.control('query')
        };
        this.svg = this.els.svg;
        this.stage = this.els.stage;
        this.viewport = this.els.viewport;
        this.bindViewportInteractions();
        // Suspend the sky when the tab is hidden or the plot has scrolled
        // out of the popup. No per-frame JS loop and no offscreen glow work.
        const Observer=this.doc.defaultView?.IntersectionObserver;
        if (Observer) {
            this.observer=new Observer(([entry])=>this.el.classList.toggle('is-away',!entry.isIntersecting));
            this.observer.observe(this.els.plot);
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
            if (e.target.dataset.rc==='slider') this.els.floorInput.value=e.target.value;
            if (e.target.dataset.rc==='query') this.search(0);
        });
        this.setMotion(!this.motion?.matches);
        this.positions=new Map();
        this.page=0;
        this.selection=[];
        this.searchOffset=0;
        this.applyZoom();
    }
    q(cls) {return this.el.querySelector('.egm-rc-'+cls)}
    control(action) {return this.el.querySelector(`[data-rc="${action}"]`)}
    cancelStageFlip() {
        if (this.stageFlipAnim) {
            this.stageFlipAnim.cancel();
            this.stageFlipAnim = null;
        }
    }
    updateSkyCam() {
        const cam = this.els.skyCam;
        if (!cam) return;
        if (!this.moving) {
            if (this.lastSkyTransform) {
                this.lastSkyTransform = '';
                cam.style.transform = '';
            }
            return;
        }
        const { x, y, k } = this.zoom;
        const shiftX = x + (k - 1) * CHART_VIEWBOX.cx;
        const shiftY = y + (k - 1) * CHART_VIEWBOX.cy;
        const focus = this.skyFocus || { x: 0, y: 0, rot: 0 };
        const rect = this.els.plot?.getBoundingClientRect?.();
        const maxTx = rect?.width ? Math.min(44, Math.max(12, rect.width * 0.075)) : 32;
        const maxTy = rect?.height ? Math.min(32, Math.max(10, rect.height * 0.075)) : 24;
        const tx = Math.max(-maxTx, Math.min(maxTx, shiftX * 0.22 + focus.x));
        const ty = Math.max(-maxTy, Math.min(maxTy, shiftY * 0.22 + focus.y));
        const scale = Math.max(1.0, Math.min(1.62, 1 + (k - 1) * 0.36));
        const rot = (k - 1) * 18 + tx * 0.08 + focus.rot;
        const next = `translate3d(${tx.toFixed(2)}px,${ty.toFixed(2)}px,0) scale3d(${scale.toFixed(4)},${scale.toFixed(4)},1) rotate(${rot.toFixed(2)}deg)`;
        if (this.lastSkyTransform !== next) {
            this.lastSkyTransform = next;
            cam.style.transform = next;
        }
    }
    measureSvgMetrics() {
        const rect = this.svg.getBoundingClientRect();
        const vb = this.svg.viewBox?.baseVal;
        const vbX = vb?.x || 0;
        const vbY = vb?.y || 0;
        const vbW = vb?.width || CHART_VIEWBOX.width;
        const vbH = vb?.height || CHART_VIEWBOX.height;
        const scale = Math.min(rect.width / vbW, rect.height / vbH) || 1;
        const offsetX = (rect.width - vbW * scale) / 2;
        const offsetY = (rect.height - vbH * scale) / 2;
        return { left: rect.left, top: rect.top, vbX, vbY, scale, offsetX, offsetY };
    }
    clientToSvg(clientX, clientY, metrics = this.gestureMetrics || this.measureSvgMetrics()) {
        return {
            x: metrics.vbX + (clientX - metrics.left - metrics.offsetX) / metrics.scale,
            y: metrics.vbY + (clientY - metrics.top - metrics.offsetY) / metrics.scale
        };
    }
    syncZoomControls() {
        const { x, y, k } = this.zoom;
        const isDefault = Math.abs(k - 1) < 0.005 && Math.abs(x) < 0.5 && Math.abs(y) < 0.5;
        const pct = Math.round(k * 100);
        const outDisabled = k <= MIN_ZOOM + 0.01;
        const inDisabled = k >= MAX_ZOOM - 0.01;
        const prev = this.lastZoomUi;
        if (prev && prev.isDefault === isDefault && prev.pct === pct &&
            prev.outDisabled === outDisabled && prev.inDisabled === inDisabled) {
            return isDefault;
        }
        this.lastZoomUi = { isDefault, pct, outDisabled, inDisabled };
        this.els.plot.classList.toggle('is-zoomed', !isDefault);
        if (this.els.zoomReset) this.els.zoomReset.textContent = `${pct}%`;
        if (this.els.zoomOut) this.els.zoomOut.disabled = outDisabled;
        if (this.els.zoomIn) this.els.zoomIn.disabled = inDisabled;
        if (this.els.zoomFit) this.els.zoomFit.disabled = isDefault;
        return isDefault;
    }
    flushPreview() {
        this.panRaf = 0;
        if (!this.previewActive || !this.gestureMetrics) return;
        const m = this.gestureMetrics;
        const { x, y, k } = this.zoom;
        const { x: bx, y: by, k: bk } = this.committedZoom;
        const r = k / (bk || 1);
        const tx = (1 - r) * (m.offsetX - m.vbX * m.scale) + (x - r * bx) * m.scale;
        const ty = (1 - r) * (m.offsetY - m.vbY * m.scale) + (y - r * by) * m.scale;
        this.stage.style.transform = Math.abs(r - 1) < 1e-5
            ? `translate3d(${tx.toFixed(2)}px,${ty.toFixed(2)}px,0)`
            : `translate3d(${tx.toFixed(2)}px,${ty.toFixed(2)}px,0) scale(${r.toFixed(5)})`;
        this.updateSkyCam();
        this.syncZoomControls();
    }
    schedulePreview() {
        this.cancelStageFlip();
        if (!this.previewActive) {
            this.previewActive = true;
            this.els.plot.classList.add('is-panning');
            this.svg.classList.add('is-panning');
        }
        if (!this.panRaf) {
            const raf = this.doc.defaultView?.requestAnimationFrame;
            if (raf) this.panRaf = raf(() => this.flushPreview());
            else this.flushPreview();
        }
    }
    commitZoom({ animate = false } = {}) {
        this.cancelStageFlip();
        if (this.panRaf) {
            this.doc.defaultView?.cancelAnimationFrame?.(this.panRaf);
            this.panRaf = 0;
        }
        if (this.wheelCommitTimer) {
            clearTimeout(this.wheelCommitTimer);
            this.wheelCommitTimer = 0;
        }
        const prev = this.committedZoom;
        const { x, y, k } = this.zoom;
        const changed = Math.abs(k - prev.k) > 0.001 || Math.abs(x - prev.x) > 0.5 || Math.abs(y - prev.y) > 0.5;
        const metrics = animate && this.moving && changed && !this.previewActive
            ? this.measureSvgMetrics()
            : null;
        const isDefault = this.syncZoomControls();
        if (isDefault) {
            this.viewport.removeAttribute('transform');
            if (this.els.fxViewport) this.els.fxViewport.style.transform = '';
            this.committedZoom = { x: 0, y: 0, k: 1 };
        } else {
            this.viewport.setAttribute('transform', `translate(${x.toFixed(2)},${y.toFixed(2)}) scale(${k.toFixed(4)})`);
            if (this.els.fxViewport) {
                const vbY = this.solo ? 120 : 0;
                const vbH = this.solo ? 180 : 420;
                const txPct = (x / CHART_VIEWBOX.width) * 100;
                const tyPct = ((y + (k - 1) * vbY) / vbH) * 100;
                this.els.fxViewport.style.transform = `translate3d(${txPct.toFixed(4)}%,${tyPct.toFixed(4)}%,0) scale(${k.toFixed(5)})`;
            }
            this.committedZoom = { x, y, k };
        }
        if (this.previewActive || this.stage.style.transform) {
            this.stage.style.transform = '';
            this.previewActive = false;
            this.els.plot.classList.remove('is-panning');
            this.svg.classList.remove('is-panning');
        }
        this.gestureMetrics = null;
        this.updateSkyCam();
        // Smooth GPU FLIP zoom/reset animation for discrete button & dblclick actions
        // while keeping SVG viewport attributes synchronously updated for instant accuracy.
        if (metrics && this.stage?.animate) {
            const next = this.committedZoom;
            const invR = prev.k / (next.k || 1);
            const invTx = (1 - invR) * (metrics.offsetX - metrics.vbX * metrics.scale) + (prev.x - invR * next.x) * metrics.scale;
            const invTy = (1 - invR) * (metrics.offsetY - metrics.vbY * metrics.scale) + (prev.y - invR * next.y) * metrics.scale;
            const fromTf = Math.abs(invR - 1) < 1e-5
                ? `translate3d(${invTx.toFixed(2)}px,${invTy.toFixed(2)}px,0)`
                : `translate3d(${invTx.toFixed(2)}px,${invTy.toFixed(2)}px,0) scale(${invR.toFixed(5)})`;
            const anim = this.stage.animate(
                [{ transform: fromTf }, { transform: 'translate3d(0px,0px,0) scale(1)' }],
                { duration: 290, easing: 'cubic-bezier(.16,1,.3,1)' }
            );
            this.stageFlipAnim = anim;
            anim.onfinish = anim.oncancel = () => {
                if (this.stageFlipAnim === anim) this.stageFlipAnim = null;
            };
        }
    }
    applyZoom() {
        this.commitZoom();
    }
    zoomAt(factor, cx = CHART_VIEWBOX.cx, cy = CHART_VIEWBOX.cy, preview = false, animate = false) {
        const nextK = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, this.zoom.k * factor));
        const ratio = nextK / this.zoom.k;
        this.zoom.x = cx - (cx - this.zoom.x) * ratio;
        this.zoom.y = cy - (cy - this.zoom.y) * ratio;
        this.zoom.k = nextK;
        if (preview) this.schedulePreview();
        else this.commitZoom({ animate });
    }
    resetZoom({ animate = false } = {}) {
        this.zoom.x = 0;
        this.zoom.y = 0;
        this.zoom.k = 1;
        this.commitZoom({ animate });
    }
    bindViewportInteractions() {
        const win = this.doc.defaultView;
        const plot = this.els.plot;
        const pointers = new Map();
        let panOrigin = null;
        let pinchState = null;
        let dragged = false;

        const resetPointers = () => {
            for (const pid of [...pointers.keys()]) {
                try {
                    if (plot.hasPointerCapture?.(pid)) plot.releasePointerCapture(pid);
                } catch {}
            }
            pointers.clear();
            detachDragListeners();
            panOrigin = null;
            pinchState = null;
            dragged = false;
            if (this.previewActive) this.commitZoom();
            else this.gestureMetrics = null;
        };
        this.onWindowBlur = resetPointers;

        const attachDragListeners = () => {
            if (this.dragListenersAttached || !win) return;
            this.dragListenersAttached = true;
            win.addEventListener('pointermove', this.onPointerMove);
            win.addEventListener('pointerup', this.onPointerUp);
            win.addEventListener('pointercancel', this.onPointerUp);
            win.addEventListener('blur', this.onWindowBlur);
        };
        const detachDragListeners = () => {
            if (!this.dragListenersAttached || !win) return;
            this.dragListenersAttached = false;
            win.removeEventListener('pointermove', this.onPointerMove);
            win.removeEventListener('pointerup', this.onPointerUp);
            win.removeEventListener('pointercancel', this.onPointerUp);
            win.removeEventListener('blur', this.onWindowBlur);
        };
        this.detachDragListeners = detachDragListeners;

        this.onWheel = (e) => {
            e.preventDefault();
            this.cancelStageFlip();
            if (!this.gestureMetrics) {
                if (this.previewActive) this.commitZoom();
                this.gestureMetrics = this.measureSvgMetrics();
            }
            const pt = this.clientToSvg(e.clientX, e.clientY, this.gestureMetrics);
            let factor;
            if (e.deltaMode === 0 && Math.abs(e.deltaY) > 0 && Math.abs(e.deltaY) < 40) {
                factor = Math.max(1 / 1.14, Math.min(1.14, Math.exp(-e.deltaY * 0.004)));
            } else {
                factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
            }
            this.zoomAt(factor, pt.x, pt.y, true);
            if (this.wheelCommitTimer) clearTimeout(this.wheelCommitTimer);
            this.wheelCommitTimer = setTimeout(() => {
                this.wheelCommitTimer = 0;
                if (pointers.size === 0) this.commitZoom();
            }, WHEEL_COMMIT_MS);
        };
        this.onPointerDown = (e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            if (pointers.size >= 2) return;
            if (pointers.size === 0) {
                this.cancelStageFlip();
                if (this.previewActive) this.commitZoom();
                this.gestureMetrics = this.measureSvgMetrics();
                attachDragListeners();
            }
            pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (pointers.size === 1) {
                dragged = false;
                const pt = this.clientToSvg(e.clientX, e.clientY, this.gestureMetrics);
                panOrigin = {
                    clientX: e.clientX,
                    clientY: e.clientY,
                    svgX: pt.x,
                    svgY: pt.y,
                    vx: this.zoom.x,
                    vy: this.zoom.y
                };
            } else if (pointers.size === 2) {
                panOrigin = null;
                dragged = true;
                for (const pid of pointers.keys()) {
                    try { plot.setPointerCapture?.(pid); } catch {}
                }
                const pts = [...pointers.values()];
                const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
                const mid = this.clientToSvg((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2, this.gestureMetrics);
                pinchState = { dist, startK: this.zoom.k, startX: this.zoom.x, startY: this.zoom.y, mid };
                this.schedulePreview();
            }
        };
        this.onPointerMove = (e) => {
            if (!pointers.has(e.pointerId) || !this.gestureMetrics) return;
            pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
            if (pointers.size === 1 && panOrigin) {
                if (!dragged) {
                    const movePx = Math.hypot(e.clientX - panOrigin.clientX, e.clientY - panOrigin.clientY);
                    if (movePx <= PAN_DRAG_PX) return;
                    dragged = true;
                    if (movePx < 16) {
                        const anchor = this.clientToSvg(e.clientX, e.clientY, this.gestureMetrics);
                        panOrigin = {
                            clientX: e.clientX,
                            clientY: e.clientY,
                            svgX: anchor.x,
                            svgY: anchor.y,
                            vx: this.zoom.x,
                            vy: this.zoom.y
                        };
                    }
                    try { plot.setPointerCapture?.(e.pointerId); } catch {}
                }
                const pt = this.clientToSvg(e.clientX, e.clientY, this.gestureMetrics);
                this.zoom.x = panOrigin.vx + (pt.x - panOrigin.svgX);
                this.zoom.y = panOrigin.vy + (pt.y - panOrigin.svgY);
                this.schedulePreview();
            } else if (pointers.size === 2 && pinchState) {
                const pts = [...pointers.values()];
                const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) || 1;
                const nextK = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinchState.startK * (dist / pinchState.dist)));
                const ratio = nextK / pinchState.startK;
                const curMid = this.clientToSvg((pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2, this.gestureMetrics);
                this.zoom.k = nextK;
                this.zoom.x = curMid.x - (pinchState.mid.x - pinchState.startX) * ratio;
                this.zoom.y = curMid.y - (pinchState.mid.y - pinchState.startY) * ratio;
                this.schedulePreview();
            }
        };
        this.onPointerUp = (e) => {
            if (!pointers.has(e.pointerId)) return;
            pointers.delete(e.pointerId);
            try {
                if (plot.hasPointerCapture?.(e.pointerId)) plot.releasePointerCapture(e.pointerId);
            } catch {}
            if (pointers.size < 2) {
                const wasPinching = Boolean(pinchState);
                pinchState = null;
                if (wasPinching && pointers.size === 1 && this.gestureMetrics) {
                    const [rem] = pointers.values();
                    const pt = this.clientToSvg(rem.x, rem.y, this.gestureMetrics);
                    panOrigin = {
                        clientX: rem.x,
                        clientY: rem.y,
                        svgX: pt.x,
                        svgY: pt.y,
                        vx: this.zoom.x,
                        vy: this.zoom.y
                    };
                }
            }
            if (pointers.size === 0) {
                detachDragListeners();
                if (dragged) {
                    this.suppressClick = true;
                    if (this.suppressClickTimer) clearTimeout(this.suppressClickTimer);
                    this.suppressClickTimer = setTimeout(() => {
                        this.suppressClickTimer = 0;
                        this.suppressClick = false;
                    }, 60);
                    this.commitZoom();
                } else {
                    this.gestureMetrics = null;
                }
                panOrigin = null;
                pinchState = null;
                dragged = false;
            }
        };
        this.onLostPointerCapture = (e) => {
            if (pointers.has(e.pointerId)) this.onPointerUp(e);
        };
        this.onDblClick = (e) => {
            if (e.target.closest?.('[data-rc]')) return;
            e.preventDefault();
            this.resetZoom({ animate: true });
        };

        plot.addEventListener('wheel', this.onWheel, { passive: false });
        plot.addEventListener('pointerdown', this.onPointerDown);
        plot.addEventListener('lostpointercapture', this.onLostPointerCapture);
        plot.addEventListener('dblclick', this.onDblClick);
    }
    destroy() {
        this.cancelStageFlip();
        if (this.panRaf) {
            this.doc.defaultView?.cancelAnimationFrame?.(this.panRaf);
            this.panRaf = 0;
        }
        if (this.wheelCommitTimer) {
            clearTimeout(this.wheelCommitTimer);
            this.wheelCommitTimer = 0;
        }
        if (this.suppressClickTimer) {
            clearTimeout(this.suppressClickTimer);
            this.suppressClickTimer = 0;
        }
        this.els.plot?.removeEventListener('wheel', this.onWheel);
        this.els.plot?.removeEventListener('pointerdown', this.onPointerDown);
        this.els.plot?.removeEventListener('lostpointercapture', this.onLostPointerCapture);
        this.els.plot?.removeEventListener('dblclick', this.onDblClick);
        this.detachDragListeners?.();
        this.observer?.disconnect();
        this.doc.removeEventListener('visibilitychange',this.visibility);
        this.motion?.removeEventListener?.('change',this.onMotion);
        this.el.remove();
    }
    setMotion(enabled) {
        this.moving=enabled;
        this.el.classList.toggle('egm-rc-still',!enabled);
        const btn=this.els.motionBtn;
        btn.innerHTML=icon(enabled?'pause':'play');
        btn.title=enabled?'关闭动效':'开启动效';
        btn.setAttribute('aria-label',btn.title);
        btn.setAttribute('aria-pressed',String(enabled));
        if (!enabled) {
            this.cancelStageFlip();
            for (const anim of this.el.getAnimations?.({subtree:true}) || []) {
                if (anim.effect?.getTiming?.().iterations!==Infinity) anim.finish();
            }
        }
        this.updateSkyCam();
    }
    updateLegendUI() {
        const key = `${this.legendOpen ? 1 : 0}|${this.polarityFilter || ''}`;
        if (this.lastLegendUiKey !== key) {
            this.lastLegendUiKey = key;
            const panel = this.els.legendPanel;
            const toggle = this.els.legendToggle;
            const activeWrap = this.els.activePol;
            const clearBtn = this.els.polarityClear;
            if (panel) panel.hidden = !this.legendOpen;
            if (toggle) toggle.setAttribute('aria-expanded', String(this.legendOpen));
            for (const chip of this.els.polarityChips) {
                const active = this.polarityFilter === chip.dataset.polarity;
                chip.setAttribute('aria-pressed', String(active));
            }
            if (clearBtn) clearBtn.hidden = !this.polarityFilter;
            if (activeWrap) {
                if (this.polarityFilter) {
                    const label = relationPolarityLabel(this.polarityFilter, { short: true });
                    activeWrap.hidden = false;
                    activeWrap.dataset.polarity = this.polarityFilter;
                    activeWrap.innerHTML = `<span class="egm-rc-pol-dot" aria-hidden="true"></span><span>${esc(label)}</span>${button('polarity-clear', '×', '清除关系色彩筛选', 'class="egm-rc-active-clear"')}`;
                } else {
                    activeWrap.hidden = true;
                    activeWrap.removeAttribute('data-polarity');
                    if (activeWrap.innerHTML) activeWrap.innerHTML = '';
                }
            }
        }
        this.applyPolarityFilter();
    }
    applyPolarityFilter() {
        const pol = this.polarityFilter;
        if (!pol && !this.hadPolFilter) return;
        this.hadPolFilter = Boolean(pol);
        this.els.plot.classList.toggle('has-pol-filter', Boolean(pol));
        const activeNodes = new Set();
        for (const edge of this.edges.values()) {
            const match = !pol || edge.pol === pol;
            edge.el.classList.toggle('is-pol-match', Boolean(pol) && match);
            edge.el.classList.toggle('is-pol-dim', Boolean(pol) && !match);
            if (pol && match) {
                activeNodes.add(edge.el.dataset.from);
                activeNodes.add(edge.el.dataset.to);
            }
        }
        for (const [id, nodeEl] of this.nodes) {
            nodeEl.classList.toggle('is-pol-dim', Boolean(pol) && !activeNodes.has(id));
        }
        if (this.els.beams) {
            for (const beam of this.els.beams.children) {
                beam.classList.toggle('is-pol-dim', Boolean(pol) && beam.dataset.polarity !== pol);
            }
        }
    }
    update(data, actions) {
        // Always use the latest host callbacks, even when nothing visual
        // changed. The callback closures own the current revision stamp.
        this.actions=actions;
        if (!data.focusId &&
            this.lastPeople===data.people &&
            this.lastRelations===data.relations &&
            this.lastMaxFloor===data.maxFloor &&
            this.lastAsOf===data.asOf &&
            this.lastCenterId===data.centerId) {
            return;
        }
        const viewKey=JSON.stringify([data.maxFloor,data.asOf,data.people,data.relations]);
        if (!data.focusId && this.viewKey===viewKey) {
            this.lastPeople=data.people;
            this.lastRelations=data.relations;
            this.lastMaxFloor=data.maxFloor;
            this.lastAsOf=data.asOf;
            this.lastCenterId=data.centerId;
            return;
        }
        this.viewKey=viewKey;
        this.lastPeople=data.people;
        this.lastRelations=data.relations;
        this.lastMaxFloor=data.maxFloor;
        this.lastAsOf=data.asOf;
        this.lastCenterId=data.centerId;
        this.pairCache=null;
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
        this.els.results.innerHTML=findResults(this.m,this.els.queryInput.value,offset);
        this.els.results.scrollTop=0;
    }
    command(e) {
        if (this.suppressClick && e.target.closest?.('.egm-rc-plot')) {
            this.suppressClick = false;
            return;
        }
        const item=e.target.closest?.('[data-rc]');
        if (!item || !this.el.contains(item)) return;
        const {rc,id,from,to,polarity}=item.dataset;
        const m=this.m;
        const box=this.els.filter;
        switch (rc) {
            case 'zoom-in': return this.zoomAt(1.22, CHART_VIEWBOX.cx, CHART_VIEWBOX.cy, false, true);
            case 'zoom-out': return this.zoomAt(1 / 1.22, CHART_VIEWBOX.cx, CHART_VIEWBOX.cy, false, true);
            case 'zoom-reset':
            case 'zoom-fit': return this.resetZoom({ animate: true });
            case 'expand-islands':
                this.islandsExpanded = true;
                this.renderIslands(true);
                return;
            case 'collapse-islands':
                this.islandsExpanded = false;
                this.renderIslands(true);
                return;
            case 'legend':
                this.legendOpen = !this.legendOpen;
                return this.updateLegendUI();
            case 'polarity-filter':
                this.polarityFilter = this.polarityFilter === polarity ? null : (polarity || null);
                return this.updateLegendUI();
            case 'polarity-clear':
                this.polarityFilter = null;
                return this.updateLegendUI();
            case 'motion': return this.setMotion(!this.moving);
            case 'history':
                this.els.history.hidden=!this.els.history.hidden;
                return this.updateBar();
            case 'latest': return this.actions.onFloor?.(null);
            case 'search':
                box.hidden=!box.hidden;
                if (!box.hidden) {this.search(0);this.els.queryInput.focus();}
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
            (match || this.els.searchBtn).focus?.({preventScroll:true});
        }
    }
    updateBar() {
        const m=this.m;
        const direct=m.adjacent.get(m.center).size;
        const count=m.promoted
            ? `核心 ${m.name(m.center)} · 直接 ${direct} · 间接 ${m.group.length-direct-1}`
            : `直接 ${direct}  ·  间接 ${m.group.length-direct-1}`;
        if (this.els.count.textContent!==count) this.els.count.textContent=count;
        const history=this.els.historyBtn;
        const value=String(this.asOf);
        if (history.dataset.floor!==value) {
            history.dataset.floor=value;
            history.innerHTML=icon('history')+(this.asOf===null?'当前':`第 ${this.asOf} 楼`)+icon('down');
        }
        history.setAttribute('aria-expanded',String(!this.els.history.hidden));
        this.els.searchBtn.setAttribute('aria-expanded',String(!this.els.filter.hidden));
        const val = this.asOf ?? this.max;
        this.els.floorInput.max = this.max;
        this.els.floorInput.value = val;
        this.els.sliderInput.max = this.max;
        this.els.sliderInput.value = val;
        this.els.latestBtn.disabled=this.asOf===null;
    }
    detail() {
        const m=this.m;
        const [a=m.center,b]=this.selection;
        const name=esc(m.name(a)), unlocked=this.asOf===null;
        const personA=m.people.get(a);
        const selfTitleVarBadges=Array.isArray(personA?.selfTitleVariants) && personA.selfTitleVariants.length
            ? personA.selfTitleVariants.map(v => `<span class="egm-rc-variant-tag" title="${esc(m.name(a))}的近期偶用自称">偶用「${esc(v)}」</span>`).join('')
            : '';
        const selfTitleBadge=personA?.selfTitle
            ? `<span class="egm-rc-self-title" title="${esc(m.name(a))}的最近常用自称${personA.selfTitleVariants?.length ? `（偶用：${esc(personA.selfTitleVariants.join('、'))}）` : ''}">自称「${esc(personA.selfTitle)}」</span>${selfTitleVarBadges}`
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
            const pairKey = `${a}\0${b}\0${this.asOf ?? ''}`;
            let info;
            if (this.pairCache?.key === pairKey) {
                info = this.pairCache.info;
            } else {
                info = this.actions.onInspectPair(a, b, this.asOf);
                this.pairCache = { key: pairKey, info };
            }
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
                            const varPart = Array.isArray(row.variants) && row.variants.length
                                ? ` · 偶用「${row.variants.map(v => esc(v)).join('」「')}」`
                                : '';
                            return `<div class="egm-rc-mem-item"><span class="egm-rc-mem-id">${esc(row.fromName)}→${esc(row.toName)}</span>${trail || (row.primary ? `常用「${esc(row.primary)}」` : '')}${varPart}</div>`;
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
        const side=this.els.side;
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
    renderIslands(force = false) {
        const m = this.m;
        const selKey = this.selection.join('\0');
        const box = this.els.islands;
        const needsFull = force || this.islandModel !== m || this.islandExpandedState !== this.islandsExpanded ||
            (!this.islandsExpanded && m.islands.length > ISLAND_INITIAL_LIMIT &&
                selKey !== this.lastIslandSelectionKey &&
                this.selection.some(id => !m.linked.has(id) &&
                    ![...(box.querySelectorAll('[data-rc="person"]'))].some(el => el.dataset.id === id)));
        if (needsFull) {
            const peopleEl = box.querySelector('.egm-rc-people');
            const offset = peopleEl?.scrollTop || 0;
            box.innerHTML = islandList(m, this.selection, this.marks, this.islandsExpanded);
            box.hidden = !m.islands.length && !m.pending.length;
            if (offset) {
                const nextPeople = box.querySelector('.egm-rc-people');
                if (nextPeople) nextPeople.scrollTop = offset;
            }
            this.islandModel = m;
            this.islandExpandedState = this.islandsExpanded;
            this.lastIslandSelectionKey = selKey;
            return;
        }
        if (selKey === this.lastIslandSelectionKey) return;
        this.lastIslandSelectionKey = selKey;
        const peopleEl = box.querySelector('.egm-rc-people');
        if (!peopleEl) return;
        for (const person of peopleEl.querySelectorAll('[data-rc=person]')) {
            const active = String(this.selection.includes(person.dataset.id));
            if (person.getAttribute('aria-pressed') !== active) person.setAttribute('aria-pressed', active);
        }
    }
    paint() {
        const m=this.m;
        this.updateBar();
        if (!this.els.filter.hidden) this.search(0);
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
        const pager=this.els.pager;
        const pagerHtml=pages>1
            ? button('prev','‹','上一组',this.page?'':'disabled') + `<small>主图 ${this.page+1} / ${pages} · 搜索可查全部关系</small>` + button('next','›','下一组',this.page+1<pages?'':'disabled')
            : sparse?'<small>已聚焦相关连线 · 搜索可查全部关系</small>':'';
        if (this.lastPager!==pagerHtml) {
            this.lastPager=pagerHtml;
            pager.innerHTML=pagerHtml;
        }
        const plot=this.els.plot, solo=positions.size===1;
        if (solo!==this.solo) {
            this.svg.setAttribute('viewBox', solo ? SOLO_VIEWBOX : FULL_VIEWBOX);
            plot.classList.toggle('is-solo', solo);
            this.solo=solo;
            this.lastBeamsKey='';
            this.resetZoom();
        }
        plot.classList.toggle('is-muted',!this.selection.every(id=>m.linked.has(id)));
        this.renderMap(positions,visible);
        this.positions=positions;
        const focusId = this.selection.find(id => id !== m.center && positions.has(id)) || this.selection[0];
        const focusPt = focusId ? positions.get(focusId) : null;
        if (focusPt) {
            const dx = (CHART_VIEWBOX.cx - focusPt[0]) / CHART_VIEWBOX.cx;
            const dy = (CHART_VIEWBOX.cy - focusPt[1]) / CHART_VIEWBOX.cy;
            this.skyFocus = { x: dx * 12, y: dy * 9, rot: dx * 3.8 };
        } else {
            this.skyFocus = { x: 0, y: 0, rot: 0 };
        }
        this.updateSkyCam();
        this.renderIslands(false);
        this.updateLegendUI();
        this.showDetails();
        this.migrate(before);
    }
    renderMap(positions, visible) {
        const m=this.m, selected=this.selection;
        const nodes=this.els.nodes, wires=this.els.wires;
        const newNodes=new Map(), newEdges=new Map(), foreground=[], litBeams=[];
        const fragment=this.doc.createElementNS(SVG,'g');

        const pendingNodes=[];
        for (const [id,point] of positions) {
            const active=selected.includes(id) || (!selected.length && id===m.center);
            const indirect=id!==m.center && !m.adjacent.get(m.center).has(id);
            const previous=this.positions.get(id);
            const el=this.nodes.get(id);
            const nameStr=m.name(id);
            const captionStr=m.captions.get(id);
            if (!el || el.dataset.label!==nameStr || el.dataset.caption!==captionStr ||
                el.classList.contains('is-indirect')!==indirect || el.classList.contains('is-center')!==(id===m.center)) {
                el?.remove();
                pendingNodes.push({
                    id, point, nameStr, captionStr,
                    html: node(this.uid,m,id,point,this.marks.get(id),active,indirect)
                });
                newNodes.set(id, null);
            } else {
                if (active!==el.classList.contains('is-lit')) {
                    el.classList.toggle('is-lit',active);
                    el.setAttribute('aria-pressed',String(active));
                }
                if (point!==previous || !el.hasAttribute('transform')) {
                    const capY = captionY(point, id === m.center);
                    el.setAttribute('transform', `translate(${point.join(' ')})`);
                    el.querySelector('.egm-rc-name')?.setAttribute('y', capY);
                    el.querySelector('.egm-rc-hit-cap')?.setAttribute('y', capY - 12);
                }
                newNodes.set(id, el);
            }
        }
        if (pendingNodes.length) {
            fragment.innerHTML = pendingNodes.map(item => item.html).join('');
            const nodeBatch = this.doc.createDocumentFragment();
            const parsed = [...fragment.children];
            for (let i = 0; i < pendingNodes.length; i++) {
                const item = pendingNodes[i];
                const el = parsed[i];
                if (!el) continue;
                el.dataset.label = item.nameStr;
                el.dataset.caption = item.captionStr;
                el.setAttribute('transform', `translate(${item.point.join(' ')})`);
                nodeBatch.append(el);
                newNodes.set(item.id, el);
            }
            nodes.append(nodeBatch);
        }
        for (const [id,el] of this.nodes) if (!newNodes.has(id)) el.remove();
        this.nodes=newNodes;

        const pendingEdges=[];
        for (const [a,b] of visible) {
            const key=JSON.stringify([a,b]);
            const previous=this.edges.get(key);
            const both=!!m.edge(b,a);
            const coords=previous && both===previous.both && positions===this.positions
                ? previous.coords : route(a,b,both,positions);
            const lit=selected.includes(a) && selected.includes(b);
            const edgeObj=m.edge(a,b);
            const pol=edgePolarity(edgeObj);
            const inlineText=edgeInlineLabel(edgeObj, pol);
            const addrVarText=Array.isArray(edgeObj.addressVariants) && edgeObj.addressVariants.length
                ? `（偶用「${edgeObj.addressVariants.join('」「')}」）`
                : '';
            const addrPart=edgeObj.addressAs ? `称「${edgeObj.addressAs}」${addrVarText}` : '';
            const desc=[addrPart, edgeObj.kind, edgeObj.stance].filter((v,i,arr)=>v && arr.indexOf(v)===i).join(' · ');
            const label=m.name(a)+' 对 '+m.name(b)+(desc?' · '+desc:'');
            const el=previous?.el;
            if (lit) litBeams.push({ coords, pol, outgoing: selected[0] === a });
            if (!previous || previous.coords!==coords || previous.label!==label || previous.pol!==pol || previous.inlineText!==inlineText) {
                el?.remove();
                const gradId = `${this.uid}-eg-${++this.edgeSeq}`;
                pendingEdges.push({
                    key, a, b, coords, both, label, pol, inlineText, lit,
                    html: arc(gradId,a,b,coords,this.marks.get(a),label,pol,inlineText)
                });
                newEdges.set(key, null);
            } else {
                const wasLit=el.classList.contains('is-lit');
                if (lit!==wasLit) el.classList.toggle('is-lit',lit);
                if (lit) foreground.push(el);
                newEdges.set(key,{el,coords,both,label,pol,inlineText});
            }
        }
        if (pendingEdges.length) {
            fragment.innerHTML = pendingEdges.map(item => item.html).join('');
            const edgeBatch = this.doc.createDocumentFragment();
            const parsed = [...fragment.children];
            for (let i = 0; i < pendingEdges.length; i++) {
                const item = pendingEdges[i];
                const el = parsed[i];
                if (!el) continue;
                if (item.lit) {
                    el.classList.add('is-lit');
                    foreground.push(el);
                }
                edgeBatch.append(el);
                newEdges.set(item.key, {
                    el, coords: item.coords, both: item.both,
                    label: item.label, pol: item.pol, inlineText: item.inlineText
                });
            }
            wires.append(edgeBatch);
        }
        for (const [key,edge] of this.edges) if (!newEdges.has(key)) edge.el.remove();
        // Keep focused edges and tags above crossing paths without moving an
        // active keyboard target or restarting its running animation.
        for (const el of foreground) {
            const next=el.nextElementSibling;
            if (!next || (foreground.includes(next) && !next.nextElementSibling)) continue;
            if (wires.moveBefore) wires.moveBefore(el,null);
            else if (this.doc.activeElement!==el) wires.append(el);
        }
        this.edges=newEdges;
        if (this.els.beams) {
            const vbY = this.solo ? 120 : 0;
            const vbH = this.solo ? 180 : 420;
            const beamsKey = `${vbY}|${vbH}|` + litBeams.map(b => `${b.coords.d}:${b.pol}:${b.outgoing ? 1 : 0}`).join(';');
            if (beamsKey !== this.lastBeamsKey) {
                this.lastBeamsKey = beamsKey;
                this.els.beams.innerHTML = litBeams.map(b => beamHtml(b.coords, b.pol, b.outgoing, vbY, vbH)).join('');
            }
        }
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
