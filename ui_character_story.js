// Read-only, author-facing drill-down. Keep the large projections out of the
// character picker, the regular memory list and inactive panel refreshes.
import { icon } from './ui_art.js';
import { findQuoteSpan } from './quote_match.js';

const views = {
    timeline: ['年表','核实的亲历、目击、听闻和人物变化会出现在这里。'],
    sheet: ['档案','尚无能核实的分项资料。'],
    identities: ['身份','尚无登场、化名或身份揭晓记录。'],
    voice: ['口吻','本人在不同楼层反复使用的称呼和表达会出现在这里。'],
};
const pageSize = 10;
const esc = value => String(value ?? '').replace(/[&<>"']/g,
    ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[ch]);

export function storySource({floor, quote, value, setting}) {
    if (setting) return '<small class="egm-story-setting">角色设定'+
        (Number.isSafeInteger(floor) ? ' · #'+floor+' 起' : '')+'</small>';
    const linked = Number.isSafeInteger(floor) && floor >= 0;
    if (!linked && !quote) return '';
    return `<div class="egm-story-origin">
        ${linked ? `<button type="button" class="egm-story-link" data-action="storySource" data-floor="${floor}"
            aria-expanded="false" aria-label="查看第 ${floor} 楼正文">#${floor} ${icon('book')}</button>` : ''}
        ${quote ? `<span data-story-quote ${quote === value ? 'hidden' : ''}>${esc(quote)}</span>` : ''}
        <div class="egm-story-context" hidden></div>
    </div>`;
}

// Never fall back to raw text, candidate prose or model metadata. If an
// old quote no longer matches this branch, do not highlight a different line.
function showSource(button, actions) {
    const origin = button.closest('.egm-story-origin');
    const box = origin.querySelector('.egm-story-context');
    const open = box.hidden;
    box.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    box.textContent = '';
    if (!open) return;
    const floor = Number(button.dataset.floor);
    const preview = actions.previewFloor?.(floor);
    const text = preview?.ok && preview.role === 'assistant' &&
        preview.text?.replace(/<\/?[\p{L}_][^<>]*>/gu,'\n').trim();
    const quote = origin.querySelector('[data-story-quote]')?.textContent || '';
    if (!text) {
        box.textContent = '当前分支没有可预览的助手正文。';
        return;
    }
    // Older facts may only have a paraphrase. Highlight it only when the
    // full wording occurs in the source, otherwise start at the floor opening.
    const value = origin.closest('li')?.querySelector('.egm-story-value')?.textContent;
    const span = findQuoteSpan(text, quote || value);
    if (quote && !span) {
        box.textContent = '当前楼的正文中未找到这句引文。';
        return;
    }
    const start = Math.max(0, (span?.start || 0) - 130);
    const end = (span?.end || 120) + 130;
    const title = document.createElement('strong');
    const part = start > 0 || end < text.length ? '正文节选' : '正文';
    title.textContent = '第 ' + floor + ' 楼 · ' + part + (!span ? '（未存引文）' : '');
    box.append(title);
    if (span) {
        const mark = document.createElement('mark');
        mark.textContent = span.matched;
        box.append((start ? '…' : '') + text.slice(start, span.start), mark);
    }
    box.append(text.slice(span?.end || 0, end) + (end < text.length ? '…' : ''));
    box.scrollIntoView({block:'nearest'});
}

export function createCharacterStory(panel, actions) {
    const drawer = panel.querySelector('[data-wb="characterStory"]');
    if (!drawer) return null;
    const toggle = drawer.querySelector('[data-action="toggleCharacterStory"]');
    const body = drawer.querySelector('.egm-story-body');
    const tabs = [...drawer.querySelectorAll('[data-story-view]')];
    const list = drawer.querySelector('ol');
    const pager = drawer.querySelector('.egm-story-pager');
    const count = drawer.querySelector('.egm-story-count');
    const empty = drawer.querySelector('.egm-story-empty');
    let owner, stamp, npc, data, view = 'timeline', page = 0;
    const signature = inspector => JSON.stringify([inspector.chatId, inspector.graphVersion, inspector.roleFloor, inspector.persona?.id]);

    function render() {
        data ??= actions.characterStory(npc) || {};
        const rows = Array.isArray(data[view]) ? data[view] : [];
        const pages = Math.ceil(rows.length / pageSize);
        page = Math.min(page, Math.max(0, pages - 1));
        const start = page * pageSize;
        for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.storyView === view));
        list.innerHTML = rows.slice(start, start + pageSize).map(row =>
            `<li><div class="egm-story-label">${esc(row.label)}</div><div class="egm-story-value">${esc(row.value)}</div>${storySource(row)}</li>`
        ).join('');
        list.start = start + 1;
        list.hidden = !rows.length;
        empty.textContent = rows.length ? '' : views[view][1];
        empty.hidden = Boolean(rows.length);
        count.textContent = views[view][0] + ' · ' + rows.length + ' 条';
        pager.hidden = pages < 2;
        pager.querySelector('span').textContent = (page + 1) + ' / ' + pages;
        pager.querySelector('[data-action="storyPrev"]').disabled = page === 0;
        pager.querySelector('[data-action="storyNext"]').disabled = page + 1 >= pages;
    }

    function close() {
        body.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
        list.textContent = count.textContent = empty.textContent = '';
        page = 0;
        view = 'timeline';
        data = null;
    }

    function sync(inspector, selected) {
        const next = JSON.stringify([inspector.chatId, selected, inspector.persona?.id]);
        drawer.hidden = !selected || !actions.characterStory;
        if (owner !== next || (drawer.hidden && !body.hidden)) close();
        npc = selected;
        owner = next;
        const revision = signature(inspector);
        if (stamp !== revision) {
            data = null;
            stamp = revision;
            if (!body.hidden) render();
        }
    }

    function handle(action, button, inspector) {
        if (stamp !== signature(inspector)) return false;
        if (action === 'storySource') showSource(button, actions);
        else if (action === 'toggleCharacterStory') {
            if (!body.hidden) close();
            else {
                render();
                body.hidden = false;
                toggle.setAttribute('aria-expanded','true');
            }
        } else if (action === 'storyView') {
            const next = button.dataset.storyView;
            if (!Object.hasOwn(views, next) || view === next) return true;
            view = next;
            page = 0;
            render();
        } else if (action === 'storyNext' || action === 'storyPrev') {
            page = Math.max(0, page + (action === 'storyNext' ? 1 : -1));
            render();
            count.focus({preventScroll:true});
            drawer.scrollIntoView({block:'start'});
        }
        return true;
    }
    return {sync, handle, close};
}
