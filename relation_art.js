// Fixed line art for the constellation. Each chart owns one SVG backdrop.
// Never substitute chat names or style values into the illustration.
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

let artwork;
function buildSky() {
    let seed = 1872;
    const roll = () => ((seed=Math.imul(16807,seed)>>>0)%100000)/100000;
    // Group pinpoints and compass graduations into paths rather than mounting
    // several hundred individual SVG objects on the phone.
    const stars = ['', '', '', ''], ticks = ['', '', ''];
    for (let i=0;i<198;i++) {
        const x = Math.floor(roll()*360), y = Math.floor(roll()*300);
        const r = (.23+roll()*.6).toFixed(2);
        stars[Math.floor(roll()*4)] += `M${x} ${y}h${r}`;
    }
    for (let i=0;i<144;i++) {
        const angle = i*2.5;
        if ((angle>48&&angle<77)||(angle>126&&angle<151)||(angle>195&&angle<234)||(angle>253&&angle<292)||(angle>325&&angle<351)) continue;
        const level = i%12===0 ? 2 : i%3===0 ? 1 : 0;
        const point = r => [(r*Math.sin(angle*Math.PI/180)).toFixed(2),(-r*Math.cos(angle*Math.PI/180)).toFixed(2)];
        ticks[level] += `M${point(139)}L${point(139-[1.2,3,6][level])}`;
    }
    const glints = [[21,49,.77],[109,23,.72],[277,19,.53],[335,132,.78],[69,218,.89],[205,260,.76],[248,181,.7],[158,221,.57],[323,212,.75],[27,274,.55],[207,69,.57],[239,33,.52],[87,46,.44],[45,90,.53],[136,125,.55],[305,282,.57]];
    const spark = 'M0 -4Q.45 -.6 3.4 0Q.45 .55 0 4Q-.45 .55 -3.4 0Q-.45 -.55 0 -4';
    return `<defs>
        <radialGradient id="_sky_glint"><stop stop-color="currentColor" stop-opacity=".23"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></radialGradient>
        ${marks.map(k=>`<radialGradient id="_sky_wash${k}" data-star="${k}"><stop stop-color="currentColor" stop-opacity=".54"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></radialGradient>`).join('')}
      </defs>
      <g aria-hidden="true" pointer-events="none" class="egm-rc-stars">
        <g stroke="currentColor" stroke-linecap="round">${stars.map((d,i)=>`<path opacity="${.12+.13*i}" stroke-width=".83" d="${d}"/>`).join('')}</g>
        <g fill="currentColor">${glints.map(([x,y,r],i)=>`<g transform="translate(${x} ${y}) scale(${r})" class="egm-rc-glint" style="animation-delay:-${i*.61}s"><circle r="6" fill="url(#_sky_glint)"/><path d="${spark}"/></g>`).join('')}</g>
        <g fill="none" transform="translate(180 148)" stroke="currentColor" class="egm-rc-orbits">
          <circle r="68" opacity=".13" stroke-width=".65"/><circle r="88" stroke-width=".7" opacity=".23" stroke-dasharray="1.25 4.6"/>
          <circle r="128" stroke-width=".7" opacity=".17"/><circle r="135" stroke-width=".52" stroke-dasharray="66 7 72 56 48 80" opacity=".3"/>
          ${ticks.map((d,i)=>`<path d="${d}" stroke-width=".74" opacity="${i===2?.56:.3}"/>`).join('')}
          <path d="M-181 -4Q-36 -45 181 16M-166 85Q-68 -76 99 -151" stroke-width=".6" opacity=".09"/>
          <g class="egm-rc-drift"><circle r="1.7" cy="-88" fill="currentColor" stroke="none"/><circle r="3.7" cy="-88" opacity=".28" stroke-width=".54"/></g>
        </g>
      </g>`;
}

export function backdrop(uid) {
    artwork ??= buildSky();
    return artwork.replaceAll('_sky_', uid+'-');
}
