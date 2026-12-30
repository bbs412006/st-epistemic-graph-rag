// Fixed line art for the relation star chart and compact inspector emblems.
// Never substitute chat names or style values into the static illustration.
const emblems = {
    u:'<path d="M2 15.5h20l-3 4H5z" fill="currentColor" fill-opacity=".24"/><path d="M12.5 2.4L5 13h7.5zM15 5.4l4.7 7.6H15zM3 21.8q3-1.7 6 0 3-1.7 6 0 3-1.7 6 0"/>',
    s:'<path d="M11.3 2.5c.7 6.8 1.7 8.1 8.2 9-6.5.9-7.5 2.2-8.2 9.2-.9-7-2-8.3-8.5-9.2 6.5-.9 7.6-2.2 8.5-9z" fill="currentColor" fill-opacity=".2"/><path d="M19 2v5M16.5 4.5h5M19.8 17.4v3.7M18 19.2h3.6"/>',
    t:'<path d="M3 10 16 2l5 12-12 2zM16 2 9 16M3 10l18 4M9 16c-4.6 1.3.7 5.1-6 6"/><path d="M16 2 3 10l8.7 1.9z" fill="currentColor" fill-opacity=".25"/>',
    l:'<circle cx="12" cy="13.5" r="8"/><path d="M10 2h4m-2 0v3.5m7.4 1.9 1.3-1.6m-12.8 8H12l2.6-5.3"/><circle cx="12" cy="13.8" r=".9" fill="currentColor"/>',
    q:'<path d="M2 12.5a10.1 10.1 0 0 1 20 0c-1.9-1.1-3.4-1.3-5 0-2-1.3-3.3-1.3-5 0-1.8-1.3-3.1-1.3-5 0-1.6-1.3-3.3-1.1-5 0Z" fill="currentColor" fill-opacity=".13"/><path d="M7 12.5c0-3.8 1.3-7.3 5-8.6 3.7 1.3 5 4.8 5 8.6M12 2v2m0 8.5v6.3c0 3.6-5 3.6-5 0"/>',
    c:[0,60,120,180,240,300].map(k=>'<path d="M12 12V2m-3 2 3 3 3-3" transform="rotate('+k+' 12 12)"/>').join(''),
    y:'<path d="M5 18C1 8 9 4 21 3c-1 8-4 18-14 16M3 22 17 7M8 16l1-5m2 2 5-1"/>',
    b:'<rect x="2.7" y="5.1" width="18.6" height="14" rx="2"/><path d="M3.4 6.6 12 13l8.6-6.4M3.8 18.2l6.1-6.5m10.3 6.5-6.1-6.5"/>',
    m:'<path d="M2 22 15 9M6 18C3 7 14 3 21 3c0 5-2 8-4 10l-5 .5 3 2c-3 2.5-5 3.1-9 2.5Z"/>'
};

export const marks = ['u','s','l','q','t','c','y','b','m'];
export const glyph = mark => `<g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${emblems[mark]}</g>`;
const medals = new Map(marks.map(k=>[k,`<span class="egm-rc-medal" data-star="${k}" aria-hidden="true"><svg viewBox="0 0 24 24">${glyph(k)}</svg></span>`]));
export const medal = k => medals.get(k) || '';

const COMPOUND_SURNAMES = new Set([
    '欧阳','上官','诸葛','司马','慕容','皇甫','东方','南宫','西门','独孤',
    '公孙','令狐','轩辕','夏侯','宇文','长孙','尉迟','端木','司徒','司空',
    '太史','申屠','百里','北冥','闻人','赫连','澹台','钟离','拓跋','呼延',
    '公羊','仲孙','叔孙','宗政','濮阳','淳于','单于','太叔','鲜于','闾丘',
    '司寇','南门','东郭','西郭','北郭','梁丘','左丘','羊舌','微生','第五'
]);

const graphemeSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : null;

export function extractSurname(name) {
    const clean = String(name ?? '').trim();
    if (!clean) return '？';
    // Strip leading honorific brackets if any
    const stripped = clean.replace(/^[【\[（(《「『]+/, '').trim() || clean;
    const chars = graphemeSegmenter
        ? Array.from(graphemeSegmenter.segment(stripped), s => s.segment)
        : Array.from(stripped);
    if (!chars.length) return '？';
    // Chinese compound surname when full name has >= 3 characters (e.g. 欧阳雪 -> 欧阳)
    if (chars.length >= 3) {
        const two = chars[0] + chars[1];
        if (COMPOUND_SURNAMES.has(two)) return two;
    }
    // Latin / Western names: prefer surname initial when space-separated, else first letter
    if (/^[A-Za-z]/.test(stripped)) {
        const words = stripped.split(/[\s·•_-]+/).filter(Boolean);
        const token = words.length > 1 ? words[words.length - 1] : words[0];
        return token[0].toUpperCase();
    }
    return chars[0];
}

let compassDefs;
let compassRings;

function buildCompass() {
    const ticks = [];
    for (let i = 0; i < 48; i++) {
        const rad = (i * 7.5) * Math.PI / 180;
        const major = i % 6 === 0;
        const rx1 = 222, ry1 = 152;
        const rx2 = major ? 214 : 218, ry2 = major ? 146 : 149;
        const x1 = (300 + rx1 * Math.cos(rad)).toFixed(1);
        const y1 = (210 + ry1 * Math.sin(rad)).toFixed(1);
        const x2 = (300 + rx2 * Math.cos(rad)).toFixed(1);
        const y2 = (210 + ry2 * Math.sin(rad)).toFixed(1);
        ticks.push(`M${x1} ${y1}L${x2} ${y2}`);
    }
    compassDefs = `<defs>
        <radialGradient id="_sky_glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="currentColor" stop-opacity=".16"/>
          <stop offset="70%" stop-color="currentColor" stop-opacity=".04"/>
          <stop offset="100%" stop-color="currentColor" stop-opacity="0"/>
        </radialGradient>
        ${marks.map(k=>`<radialGradient id="_sky_wash${k}" data-star="${k}"><stop stop-color="currentColor" stop-opacity=".34"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></radialGradient>`).join('')}
      </defs>`;
    compassRings = `<g aria-hidden="true" pointer-events="none" class="egm-rc-stars">
        <ellipse cx="300" cy="210" rx="255" ry="185" fill="url(#_sky_glow)" class="egm-rc-compass-glow"/>
        <g fill="none" stroke="currentColor" class="egm-rc-orbits">
          <circle cx="300" cy="210" r="42" stroke-width=".9" opacity=".24"/>
          <circle cx="300" cy="210" r="47" stroke-width=".65" stroke-dasharray="2 6" opacity=".18"/>
          <ellipse cx="300" cy="210" rx="222" ry="152" stroke-width="1" opacity=".24"/>
          <ellipse cx="300" cy="210" rx="230" ry="160" stroke-width=".75" stroke-dasharray="2.5 7.5" opacity=".2"/>
          <path d="${ticks.join('')}" stroke-width=".8" opacity=".26"/>
          <g class="egm-rc-drift" transform-origin="300 210">
            <circle cx="300" cy="168" r="2.1" fill="currentColor" stroke="none" opacity=".62"/>
          </g>
        </g>
      </g>`;
}

export function backdropDefs(uid) {
    if (!compassDefs) buildCompass();
    return compassDefs.replaceAll('_sky_', uid + '-');
}

export function backdrop(uid) {
    if (!compassRings) buildCompass();
    return compassRings.replaceAll('_sky_', uid + '-');
}
