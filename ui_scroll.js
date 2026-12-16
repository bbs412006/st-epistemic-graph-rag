// Keep the host's scroll containers, sticky table headers and range inputs in
// place. Only the thumb presentation and its dedicated hit area are custom.
const regions = [
    ['.egm-body', 'body', '页面', 'y'],
    ['.egm-npc-track', 'roles', '角色列表', 'x'],
    ['.egm-matrix-wrap', 'matrix', '知情矩阵', 'xy'],
    ['.egm-choice-pop .egm-choice-menu', 'choices', '选项', 'y'],
    ['.egm-mx-people', 'people', '人物筛选', 'y'],
    ['.egm-backfill-check [data-state="backfillPlan"]', 'backfill', '补缺预览', 'y'],
    ['.egm-role-state-list', 'states', '角色心境', 'y'],
    ['.egm-rc-results', 'results', '关系搜索', 'y'],
    ['.egm-rc-people', 'islands', '游离角色', 'y'],
    ['.egm-rc-pending', 'pending', '待核对角色', 'y']
];
const selector = regions.map(([query]) => query).join(',');
const clamp = (value, max) => Math.max(0, Math.min(value, max));
const mounted = new WeakMap();
let seq = 0;

function paintRange(input) {
    const min = Number(input.min) || 0;
    const max = input.max === '' ? 100 : Number(input.max);
    const value = Number(input.value);
    if (input.matches('[data-rc="slider"],[data-mx="slider"]')) {
        const floor = '第 ' + value + ' 楼';
        if (input.getAttribute('aria-valuetext') !== floor) input.setAttribute('aria-valuetext', floor);
    }
    const ratio = max > min ? clamp((value - min) / (max - min), 1) : 0;
    const pct = (ratio * 100) + '%';
    if (input.style.getPropertyValue('--pct') === pct) return;
    input.style.setProperty('--pct', pct);
    // The native thumb centre travels between half a thumb and width - half a thumb.
    input.style.setProperty('--egm-fill-offset', (8 - 16 * ratio) + 'px');
}

function createRail(view, key, label, axis) {
    const x = axis === 'x';
    const pos = x ? 'scrollLeft' : 'scrollTop';
    const coord = x ? 'clientX' : 'clientY';
    const start = x ? 'left' : 'top';
    const size = x ? 'width' : 'height';
    const host = view.parentElement;
    const doc = view.ownerDocument;
    const rail = doc.createElement('div');
    const thumb = doc.createElement('i');
    rail.className = 'egm-scroll-rail';
    rail.dataset.scrollFor = key;
    rail.tabIndex = 0;
    rail.setAttribute('role', 'scrollbar');
    rail.setAttribute('aria-label', label + (x ? '横向' : '纵向') + '滚动条');
    rail.setAttribute('aria-controls', view.id);
    rail.setAttribute('aria-orientation', x ? 'horizontal' : 'vertical');
    rail.setAttribute('aria-valuemin', '0');
    rail.setAttribute('aria-valuemax', '100');
    thumb.className = 'egm-scroll-thumb';
    rail.append(thumb);
    rail.hidden = true;

    let range = 0, run = 0, len = 0, hold, fade;
    function draw() {
        const ratio = range ? clamp(view[pos] / range, 1) : 0;
        thumb.style.transform = 'translate' + axis.toUpperCase() + '(' + ratio * run + 'px)';
        rail.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
    }
    function measure() {
        const visible = x ? view.clientWidth : view.clientHeight;
        const full = x ? view.scrollWidth : view.scrollHeight;
        range = Math.max(0, full - visible);
        const show = visible > 0 && range > 1 && (key !== 'matrix' || !!view.querySelector('table'));
        const flag = 'egm-overflow-' + axis;
        if (view.classList.contains(flag) !== show) view.classList.toggle(flag, show);
        if (!show) {
            if (!rail.hidden) rail.hidden = true;
            return;
        }
        if (rail.parentElement !== host) host.append(rail);
        if (rail.hidden) rail.hidden = false;
        const inset = key === 'body' ? 10 : 3;
        const track = Math.max(1, visible - 2 * inset);
        len = Math.min(track, Math.max(28, track * visible / full));
        run = track - len;
        rail.style[start] = ((x ? view.offsetLeft : view.offsetTop) + inset) + 'px';
        rail.style[size] = track + 'px';
        if (x) {
            rail.style.top = (view.offsetTop + view.offsetHeight - (key === 'roles' ? 4 : 0)) + 'px';
        } else if (key === 'body') {
            rail.style.right = '0';
        } else {
            rail.style.left = (view.offsetLeft + view.offsetWidth - (key === 'matrix' ? 0 : 16)) + 'px';
        }
        thumb.style[size] = len + 'px';
        draw();
    }
    function scrolled() {
        if (rail.hidden) return;
        draw();
        rail.classList.add('is-moving');
        clearTimeout(fade);
        fade = setTimeout(() => rail.classList.remove('is-moving'), 650);
    }
    function wheel(e) {
        if (rail.hidden || e.ctrlKey) return;
        const amount = x ? e.deltaX || e.deltaY : e.deltaY;
        if (!amount || (amount < 0 && view[pos] <= 0) || (amount > 0 && view[pos] >= range)) return;
        e.preventDefault();
        view[pos] += amount * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? range : 1);
    }
    function release() {
        hold = null;
        rail.classList.remove('is-grabbing');
    }
    rail.addEventListener('pointerdown', e => {
        if (e.button !== 0 || hold) return;
        measure();
        if (rail.hidden || !run) return;
        e.preventDefault();
        // Correct for host pop-up scaling without changing gesture direction.
        const box = rail.getBoundingClientRect();
        const scale = (len + run) / box[size];
        const point = (e[coord] - box[start]) * scale;
        const at = view[pos] * run / range;
        if (point < at || point > at + len) view[pos] = range * clamp((point - len / 2) / run, 1);
        rail.setPointerCapture(e.pointerId);
        hold = {id:e.pointerId, start:e[coord], at:view[pos], scale};
        rail.classList.add('is-grabbing');
        rail.focus({preventScroll:true});
        draw();
    });
    rail.addEventListener('pointermove', e => {
        if (hold?.id !== e.pointerId || !run) return;
        view[pos] = clamp(hold.at + (e[coord] - hold.start) * hold.scale * range / run, range);
        draw();
    });
    rail.addEventListener('lostpointercapture', release);
    rail.addEventListener('pointercancel', release);
    rail.addEventListener('pointerup', release);
    rail.addEventListener('keydown', e => {
        const page = .88 * (x ? view.clientWidth : view.clientHeight);
        const step = {Home:-range, End:range, PageUp:-page, PageDown:page,
            [x ? 'ArrowLeft' : 'ArrowUp']:-32, [x ? 'ArrowRight' : 'ArrowDown']:32}[e.key];
        if (!Number.isFinite(step)) return;
        e.preventDefault();
        e.stopPropagation();
        view[pos] = clamp(view[pos] + step, range);
        draw();
    });
    rail.addEventListener('wheel', wheel, {passive:false});
    if (key === 'roles') view.addEventListener('wheel', wheel, {passive:false});
    view.addEventListener('scroll', scrolled, {passive:true});
    return {
        measure,
        destroy() {
            clearTimeout(fade);
            view.removeEventListener('scroll', scrolled);
            if (key === 'roles') view.removeEventListener('wheel', wheel);
            view.classList.remove('egm-overflow-' + axis);
            rail.remove();
        }
    };
}

export function mountScroll(root) {
    if (mounted.has(root)) return mounted.get(root);
    const win = root?.ownerDocument?.defaultView;
    // Leave embedded hosts without pointer capture and headless DOM fixtures
    // with native scrolling. No event dispatch or graph access is required.
    if (!win?.ResizeObserver || !win.MutationObserver || !root.setPointerCapture) {
        return {refresh(){},destroy(){}};
    }
    let frame = 0, disposed = false;
    const records = new Map();
    const resize = new win.ResizeObserver(refresh);
    function refresh() {
        if (!frame && !disposed) frame = win.requestAnimationFrame(sync);
    }
    function register(view) {
        const [, key, label, axes] = regions.find(([query]) => view.matches(query));
        const parent = view.parentElement;
        const addedId = !view.id;
        if (addedId) view.id = 'egm-scroll-view-' + (++seq);
        const rails = [...axes].map(axis => createRail(view, key, label, axis));
        view.classList.add('egm-scroll-view');
        resize.observe(view);
        records.set(view, {
            parent, rails,
            destroy() {
                for (const rail of rails) rail.destroy();
                resize.unobserve(view);
                view.classList.remove('egm-scroll-view');
                if (addedId) view.removeAttribute('id');
            }
        });
    }
    function sync() {
        frame = 0;
        if (disposed) return;
        for (const [view,record] of records) {
            if (!root.contains(view) || view.parentElement !== record.parent) {
                record.destroy();
                records.delete(view);
            }
        }
        root.querySelectorAll(selector).forEach(view => {
            if (!records.has(view)) register(view);
            for (const rail of records.get(view).rails) rail.measure();
        });
        root.querySelectorAll('input[type="range"]').forEach(paintRange);
    }
    // The panel replaces individual lists independently. Observe the content
    // as well as the viewport so images, fonts and expanding textareas count.
    const mutation = new win.MutationObserver(changes => {
        if (changes.some(r => !r.target.classList?.contains('egm-scroll-rail'))) refresh();
    });
    mutation.observe(root, {subtree:true, childList:true, attributes:true,
        attributeFilter:['hidden','open','min','max','value','data-open','data-ui-layout']});
    root.querySelectorAll('.egm-tabpanel,.egm-bridge-banner').forEach(el => resize.observe(el));
    function update(e) {
        if (e.target.matches?.('input[type="range"]')) paintRange(e.target);
        // Numeric companions update the range's value property during bubbling.
        else if (e.target.matches?.('[data-config-field="topK"],[data-mx="asOf"],[data-rc="floor"]')) refresh();
    }
    root.addEventListener('input', update, true);
    root.addEventListener('change', update, true);
    const controller = {
        refresh,
        destroy() {
            disposed = true;
            if (frame) win.cancelAnimationFrame(frame);
            mutation.disconnect();
            resize.disconnect();
            root.removeEventListener('input', update, true);
            root.removeEventListener('change', update, true);
            for (const record of records.values()) record.destroy();
            records.clear();
            mounted.delete(root);
        }
    };
    mounted.set(root, controller);
    sync();
    return controller;
}
