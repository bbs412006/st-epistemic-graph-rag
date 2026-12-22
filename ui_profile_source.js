// Expand one verified profile source on demand.
import { icon } from './ui_art.js';
import { findQuoteSpan } from './quote_match.js';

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
export function showSource(button, actions) {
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
