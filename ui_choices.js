import { icon } from './ui_art.js';

// Keep all option values and existing form handlers on their original selects.
// The only data copied to the custom surface is presentation metadata.
const controllers = new WeakMap();
let sequence = 0;
const fieldName = s => {
    const d = s.dataset;
    return d.configField || d.wb || d.mx || d.pg || d.field || d.addFact || d.relField ||
        d.cmtField || d.roleState || d.beliefField || d.grantField || s.id || s.name || '';
};
const titleOf = s => {
    const title = s.getAttribute('aria-label');
    if (title) return title;
    const label = s.labels?.[0];
    const text = [...(label?.childNodes || [])].find(n =>
        n.nodeType === 3 && n.textContent.trim() || n.tagName === 'SPAN');
    return text?.textContent.trim() || s.title || '选择选项';
};
const available = o => !o.hidden && !o.closest('optgroup[hidden]');
const disabled = o => o.disabled || !!o.closest('optgroup[disabled]');
const groupOf = o => o.closest('optgroup')?.label || '';
const sortIcons = {frequent:'history', rare:'sort', newest:'clock', oldest:'clock'};

function positionMenu({root, trigger, layer, pop, list, sheet, rich}) {
    if (!layer.open) return;
    const win = root.ownerDocument.defaultView;
    const viewport = win.visualViewport;
    const top = viewport?.offsetTop || 0, left = viewport?.offsetLeft || 0;
    const right = left + (viewport?.width || win.innerWidth);
    const bottom = top + (viewport?.height || win.innerHeight);
    const panel = root.id === 'eg-memory-panel' ? root.getBoundingClientRect() : {top,left,right,bottom};
    const x0 = Math.max(left, panel.left), y0 = Math.max(top, panel.top);
    const x1 = Math.min(right, panel.right), y1 = Math.min(bottom, panel.bottom);
    const anchor = trigger.getBoundingClientRect();
    const shell = layer.getBoundingClientRect();
    const width = Math.max(0, x1-x0);
    const phone = width <= 540;
    const inset = sheet && phone ? 0 : 10;
    const desired = sheet ? 480 : rich ? 340 : Math.max(anchor.width,188);
    const size = Math.max(0, Math.min(width-inset*2, desired));
    const x = sheet ? x0 + (width-size)/2
        : Math.max(x0+inset, Math.min(x1-inset-size, anchor.right-size));
    pop.classList.toggle('is-bottom',sheet && phone);
    pop.style.width = size+'px';
    pop.style.left = (x-shell.left)+'px';
    const h = Math.max(0, y1-y0-2*inset);
    const below = y1-anchor.bottom-inset-7, above = anchor.top-y0-inset-7;
    const flip = !sheet && below < Math.min(list.scrollHeight+12,h) && above>below;
    const availableSpace = sheet ? Math.min(540,h*.9) : Math.max(120,flip ? above : below);
    pop.style.maxHeight = Math.min(h,availableSpace)+'px';
    const height = pop.offsetHeight;
    const overflow = list.scrollHeight > list.clientHeight+1;
    const start = sheet ? y0+(y1-y0-height)*(phone?1:.5)
        : flip ? anchor.top-height-7 : anchor.bottom+7;
    const y = Math.max(y0+inset,Math.min(start,y1-height-inset));
    pop.style.top = (y-shell.top)+'px';
    pop.style.transformOrigin = flip ? 'bottom right' : 'top right';
    list.classList.toggle('has-overflow', overflow);
}

function createMenu(root, select, trigger, close) {
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    const id = 'egm-list-'+(++sequence);
    const nodes = [...select.options].filter(available);
    const sheet = nodes.length > 6 || !!select.querySelector('optgroup') || select.dataset.field === 'fetchedModel';
    const rich = nodes.some(o=>o.dataset.description);
    const title = titleOf(select);
    const layer = doc.createElement('dialog');
    layer.className = 'egm-choice-layer';
    layer.setAttribute('aria-label', title);
    // Only static SVG from the icon registry is inserted as HTML. Character
    // names, model IDs, option descriptions and user-defined labels are text.
    layer.innerHTML = `<div class="egm-choice-pop">
        ${sheet ? `<div class="egm-choice-head"><strong></strong>
            <button type="button" class="egm-choice-close" aria-label="关闭">${icon('close')}</button></div>
            <label class="egm-choice-filter">${icon('search')}<input class="egm-choice-search" autocomplete="off" role="combobox"
            aria-autocomplete="list" aria-expanded="true" aria-controls="${id}"></label>` : ''}
        <div class="egm-choice-menu" id="${id}" role="listbox" tabindex="0" autofocus></div>
    </div>`;
    const pop = layer.firstElementChild;
    const list = layer.querySelector('.egm-choice-menu');
    const search = layer.querySelector('.egm-choice-search');
    list.setAttribute('aria-label',title);
    if (search) {
        layer.querySelector('strong').textContent = title;
        search.placeholder = '搜索'+title.replace(/^(选择|筛选)/,'');
        search.setAttribute('aria-label',search.placeholder);
    }
    const place = () => positionMenu({root,trigger,layer,pop,list,sheet,rich});
    let placement = 0;
    function schedulePlacement() {
        if (!placement) placement = win.requestAnimationFrame(() => {
            placement = 0;
            place();
        });
    }
    let active = null, filtered = [];
    const focusOption = el => {
        active?.classList.remove('is-focused');
        active = el || null;
        for (const field of [list,search]) {
            if (active) field?.setAttribute('aria-activedescendant', active.id);
            else field?.removeAttribute('aria-activedescendant');
        }
        if (!active) return;
        active.classList.add('is-focused');
        const view = list.getBoundingClientRect(), item = active.getBoundingClientRect();
        if (item.bottom>view.bottom) list.scrollTop += item.bottom-view.bottom;
        if (item.top<view.top) list.scrollTop -= view.top-item.top;
    };
    // Cache rows only for this open menu. Re-filtering an API model list
    // should not parse hundreds of identical buttons and checkmarks again.
    const template = doc.createElement('button');
    template.type = 'button';
    template.tabIndex = -1;
    template.setAttribute('role','option');
    template.innerHTML = '<span></span>'+icon('ok');
    const isSort = select.classList.contains('egm-memory-sort');
    const items = nodes.map((option,i) => {
        const group = groupOf(option);
        const desc = option.dataset.description || '';
        const text = search ? [option.label,group,desc].join(' ').toLowerCase() : '';
        const row = template.cloneNode(true);
        row.id = id+'-'+i;
        row.dataset.index = String(i);
        row.dataset.value = option.value;
        row.disabled = disabled(option);
        row.setAttribute('aria-selected',String(option.selected));
        if (group) row.setAttribute('aria-label',group+' · '+option.label);
        const body = row.firstElementChild;
        body.textContent = option.label;
        if (desc) {
            const note = doc.createElement('small');
            note.textContent = desc;
            body.append(note);
        }
        const symbol = option.dataset.icon || (isSort ? sortIcons[option.value] : '');
        if (symbol) row.insertAdjacentHTML('afterbegin',icon(symbol));
        return {row,group,text};
    });
    function render() {
        const q = search?.value.trim().toLowerCase();
        // Do not move the search field under the user's finger or IME while
        // filtering a long list to a handful of matches.
        if (search) pop.style.height = q ? (pop.style.height || pop.offsetHeight+'px') : '';
        list.replaceChildren();
        const fragment = doc.createDocumentFragment();
        filtered = [];
        let previous = '';
        for (const {row,group,text} of items) {
            if (q && !text.includes(q)) continue;
            if (group && group !== previous) {
                const heading = doc.createElement('div');
                heading.className = 'egm-choice-group';
                heading.textContent = group;
                fragment.append(heading);
            }
            previous = group;
            fragment.append(row);
            if (!row.disabled) filtered.push(row);
        }
        if (!fragment.childElementCount) {
            const empty = doc.createElement('div');
            empty.className = 'egm-choice-empty';
            empty.textContent = '没有匹配的选项';
            fragment.append(empty);
        }
        list.append(fragment);
        if (q) list.classList.toggle('has-overflow', list.scrollHeight > list.clientHeight+1);
        else place();
        focusOption(filtered.find(b=>b.getAttribute('aria-selected')==='true') || filtered[0]);
    }
    function choose(el) {
        if (!el || el.disabled || !layer.open || !layer.isConnected) return;
        const option = nodes[Number(el.dataset.index)];
        // A background graph refresh can replace the targets while the user
        // is looking at the previous list. Never rebind by index or label.
        if (!root.contains(select) || !select.contains(option) || option.value !== el.dataset.value ||
            select.matches(':disabled') || disabled(option) || !available(option)) return close(false);
        const changed = !option.selected;
        close();
        if (changed) {
            option.selected = true;
            select.dispatchEvent(new win.Event('input', {bubbles:true}));
            select.dispatchEvent(new win.Event('change', {bubbles:true}));
        }
    }
    function onKey(e) {
        if (e.isComposing || e.defaultPrevented) return;
        if (e.key !== 'Escape' && e.key !== 'Tab' && e.target.closest('.egm-scroll-rail')) return;
        const key = e.key, n = filtered.length;
        const current = filtered.indexOf(active);
        const editing = e.target === search;
        if (key === 'Escape') close();
        else if (key === 'Enter' || key === ' ' && !editing) {
            if (e.target.classList.contains('egm-choice-close')) close();
            else choose(active);
        } else if (key==='ArrowUp' || key==='ArrowDown') {
            if (n) focusOption(filtered[(current+(key==='ArrowDown'?1:-1)+n)%n]);
        } else if (!editing && (key==='Home'||key==='End')) {
            focusOption(key==='Home'?filtered[0]:filtered.at(-1));
        } else if (key==='Tab') {
            if (sheet) {
                const fields = [search,list,layer.querySelector('.egm-scroll-rail:not([hidden])'),
                    layer.querySelector('.egm-choice-close')].filter(Boolean);
                const step = e.shiftKey ? fields.length-1 : 1;
                fields[(fields.indexOf(e.target)+step)%fields.length].focus({preventScroll:true});
            } else close();
        } else return;
        e.preventDefault();
        e.stopPropagation();
    }
    search?.addEventListener('input',render);
    layer.addEventListener('click',e=>{
        e.stopPropagation();
        if (e.target===layer || e.target.closest('.egm-choice-close')) close();
        else choose(e.target.closest('[role="option"]'));
    });
    layer.addEventListener('cancel',e=>{e.preventDefault();e.stopPropagation();close()});
    layer.addEventListener('close',()=>{if (layer.isConnected && !layer.open) close(false)});
    layer.addEventListener('keydown',onKey);
    root.append(layer);
    trigger.setAttribute('aria-expanded','true');
    trigger.setAttribute('aria-controls',id);
    if (layer.showModal) layer.showModal();
    else layer.open = true;
    render();
    list.focus({preventScroll:true});
    win.addEventListener('resize',schedulePlacement);
    win.visualViewport?.addEventListener('resize',schedulePlacement);
    win.visualViewport?.addEventListener('scroll',schedulePlacement);
    return {
        select, trigger, layer, selected:select.selectedOptions[0],
        dispose(){
            if (placement) win.cancelAnimationFrame(placement);
            win.removeEventListener('resize',schedulePlacement);
            win.visualViewport?.removeEventListener('resize',schedulePlacement);
            win.visualViewport?.removeEventListener('scroll',schedulePlacement);
            trigger.setAttribute('aria-expanded','false');
            trigger.removeAttribute('aria-controls');
            layer.close?.();
            layer.remove();
        }
    };
}

export function mountChoices(root) {
    if (controllers.has(root)) return controllers.get(root);
    const win = root?.ownerDocument?.defaultView;
    if (!win?.MutationObserver) return {refresh(){},close(){},destroy(){}};
    let current;
    const controls = new Map();
    function close(focus=true) {
        const menu = current;
        if (!menu) return;
        current = null;
        menu.dispose();
        if (focus && root.contains(menu.trigger)) menu.trigger.focus({preventScroll:true});
    }
    function sync(select) {
        const control = controls.get(select);
        if (!control) return;
        const {button:b,value} = control;
        const selected = select.selectedOptions[0];
        control.selected = selected;
        const text = selected?.label || '请选择';
        if (value.textContent!==text) value.textContent = text;
        const name = titleOf(select)+' · '+text;
        if (b.getAttribute('aria-label')!==name) b.setAttribute('aria-label',name);
        if (b.title!==(select.title||name)) b.title = select.title || name;
        const blocked = select.matches(':disabled') || !select.options.length;
        if (b.disabled!==blocked) b.disabled = blocked;
        if (b.hidden!==select.hidden) b.hidden = select.hidden;
        if (current?.select===select && (blocked || selected!==current.selected || !b.getClientRects().length)) close(false);
    }
    function add(select) {
        const b = root.ownerDocument.createElement('button');
        b.type = 'button';
        b.className = 'egm-choice-trigger';
        for (const token of select.classList) if (token.startsWith('egm-')) b.classList.add(token);
        b.dataset.choice = fieldName(select);
        b.setAttribute('aria-haspopup','listbox');
        b.setAttribute('aria-expanded','false');
        const symbol = select.dataset.wb==='memorySort'?'sort':'';
        b.innerHTML = icon(symbol)+'<span data-choice-label></span>'+icon('down');
        const open = e=>{
            e.preventDefault();
            e.stopPropagation();
            if (current?.select===select) return close();
            close(false);
            sync(select);
            if (!b.disabled && b.getClientRects().length) current = createMenu(root,select,b,close);
        };
        const focus = () => { sync(select);b.focus({preventScroll:true}); };
        const update = () => sync(select);
        b.addEventListener('click',open);
        b.addEventListener('keydown',e=>{if (['ArrowDown','ArrowUp'].includes(e.key)) open(e)});
        select.addEventListener('focus',focus);
        select.addEventListener('click',open);
        select.addEventListener('change',update);
        select.addEventListener('input',update);
        const previous = ['tabindex','aria-hidden'].map(attr=>[attr,select.getAttribute(attr)]);
        select.tabIndex = -1;
        select.setAttribute('aria-hidden','true');
        select.classList.add('egm-choice-source');
        select.after(b);
        controls.set(select, {button:b,value:b.querySelector('[data-choice-label]'),remove(){
            if (current?.select===select) close(false);
            select.classList.remove('egm-choice-source');
            select.removeEventListener('focus',focus);
            select.removeEventListener('click',open);
            select.removeEventListener('change',update);
            select.removeEventListener('input',update);
            for (const [attr,value] of previous) {
                if (value===null) select.removeAttribute(attr);
                else select.setAttribute(attr,value);
            }
            b.remove();
            controls.delete(select);
        }});
    }
    // Once mounted, discover selects only inside inserted content. A tab
    // switch, another field's validation or a rail moving is not a reason
    // to walk every memory card and every option again.
    function reconcile(records, all=false) {
        let removed = false;
        const changed = new Set();
        for (const {target:node,addedNodes,removedNodes,attributeName,oldValue} of records) {
            const target = node.nodeType===3 ? node.parentElement : node;
            if (!target || target.namespaceURI==='http://www.w3.org/2000/svg' ||
                attributeName && target.getAttribute(attributeName)===oldValue) continue;
            if (target.closest('.egm-choice-layer,.egm-choice-trigger,.egm-scroll-rail')) continue;
            const source = target.closest('select');
            if (source) {
                changed.add(source);
                if (current?.select===source) close(false);
                continue;
            }
            if (attributeName) {
                if (!all && (attributeName==='open' || attributeName==='hidden' || attributeName==='data-open' ||
                    attributeName==='disabled' && target.tagName==='FIELDSET')) {
                    for (const s of controls.keys()) if (target.contains(s)) changed.add(s);
                }
                continue;
            }
            if (!all) {
                const label = target.closest('label')?.control;
                if (label?.tagName==='SELECT') changed.add(label);
            }
            if (!removed) for (const n of removedNodes) {
                if (n.nodeType===1) { removed=true; break; }
            }
            for (const n of addedNodes) {
                if (n.nodeType!==1) continue;
                if (n.tagName==='SELECT') changed.add(n);
                else if (n.firstElementChild && !n.matches('svg,.egm-choice-trigger,.egm-choice-layer,.egm-scroll-rail'))
                    for (const s of n.querySelectorAll('select')) changed.add(s);
            }
        }
        // A draft restore or matrix reset can set .value silently while
        // painting other fields. Check the old option's selected flag
        // without re-reading the label and all metadata of every control.
        if (removed || !all) for (const [s,control] of controls) {
            if (removed && !root.contains(s)) control.remove();
            else if (removed && s.nextElementSibling!==control.button) {
                if (current?.select===s) close(false);
                s.after(control.button);
                changed.add(s);
            } else if (!all && (control.selected ? !control.selected.selected : s.selectedIndex>=0)) {
                changed.add(s);
            }
        }
        for (const s of changed) {
            if (!root.contains(s)) continue;
            if (s.multiple) controls.get(s)?.remove();
            else if (!controls.has(s)) add(s);
            if (!all) sync(s);
        }
        if (all) for (const s of controls.keys()) sync(s);
    }
    const observer = new win.MutationObserver(records=>reconcile(records));
    // Property-only .value updates do not dispatch an event. The public
    // refresh remains synchronous, including additions in this same task.
    function refresh() { reconcile(observer.takeRecords(),true); }
    const controller = {refresh,close,destroy(){
        observer.disconnect();
        close(false);
        for (const ctl of controls.values()) ctl.remove();
        controllers.delete(root);
    }};
    controllers.set(root,controller);
    for (const s of root.querySelectorAll('select:not([multiple])')) {
        add(s);
        sync(s);
    }
    observer.observe(root,{subtree:true,childList:true,attributes:true,characterData:true,attributeOldValue:true,
        attributeFilter:['hidden','open','data-open','disabled','selected','value','label','multiple','data-description','data-icon','aria-label','title']});
    return controller;
}
