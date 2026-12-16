// Static line icons and the original harbor illustration from the panel design.
// Only known icon names can contribute to markup.
const icons = {
  sun:'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0',
  moon:'M21 13A9 9 0 1 1 11 3a8 8 0 0 0 10 10z',
  close:'m6 6 12 12M6 18 18 6',plus:'M4 12h16M12 4v16',minus:'M4 12h16',down:'m6 9 6 6 6-6',right:'m9 6 6 6-6 6',left:'m15 6-6 6 6 6',ok:'m4.5 12 5 5 10-11',
  history:'M3 10a9 9 0 1 1 1 7M3 4v6h6M12 7v5l3 2',search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  edit:'M15 5l4 4M4 20l5-1L21 7a2 2 0 0 0 0-3l-1-1a2 2 0 0 0-3 0L5 15zM13 20h8',
  grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  trash:'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7',
  eye:'M2 12q10-15 20 0-10 15-20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  hide:'M3 3l18 18M10 5q7-1 12 7l-3 4M6 6l-4 6q6 10 15 6M10 10q-2 4 4 4',
  message:'M21 13a5 5 0 0 1-5 5H9l-5 3 1-5A7 7 0 0 1 3 12a9 8 0 1 1 18 1M8 9h8M8 13h5',
  lock:'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2Zm1 0V7a5 5 0 0 1 10 0v3M12 14v3',
  seal:'M12 3l8 4v5q0 6-8 10-8-4-8-10V7zM8 12l3 3 5-6',
  star:'M10 3q1 9 9 10-8 1-9 9-1-8-9-9 8-1 9-10ZM19 2v6m-3-3h6',
  warning:'M12 3 2 20h20zM12 9v5m0 3v.3',rumor:'M3 9V5h18v13H8l-5 3V9M10 9q0-2 2-2c3 0 3 3 1 4l-1 1m0 3v.1',
  book:'M12 6q-5-4-10-1v14q5-3 10 1 5-4 10-1V5q-5-3-10 1v14',
  pin:'m4 20 6-6M8 5l11 11M7 9l8-6 6 6-6 8-1 4-11-11z',
  mark:'M6 21V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4z',
  palette:'M12 3a9 9 0 1 0 0 18c3 0 3-2 2-4s0-3 3-3q5 0 4-4a9 9 0 0 0-9-7zM7 11h.2M10 7.5h.2m4 0h.2M17 10h.2',
  adjust:'M4 7h9m5 0h2M4 17h2m5 0h9M18 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M11 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  map:'M3 5l6-2 6 2 6-2v16l-6 2-6-2-6 2zM9 3v16M15 5v16',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 6v6l4 2',
  profile:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 6 0 0 1 16 0',
  back:'M3 10h11a6 6 0 0 1 0 12H9M3 10l6-6m-6 6 6 6',
  globe:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M3 12h18M12 3q-9 9 0 18 9-9 0-18',
  stack:'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',sort:'M3 5h13M3 11h9M3 17h5M18 9v12m-3-3 3 3 3-3',
  chain:'M10 14a5 5 0 0 1 0-7l3-3a5 5 0 1 1 7 7l-3 3M14 10a5 5 0 0 1 0 7l-3 3a5 5 0 1 1-7-7l3-3',
  compass:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M16 8l-2.5 5.5L8 16l2.5-5.5Z',
  constellation:'M6 14l5-8m2 0 5 8M7.5 17h9M12 2a2.5 2.5 0 1 1 0 5 2.5 2.5 0 1 1 0-5M5 14a3 3 0 1 1 0 6 3 3 0 1 1 0-6M19 14a3 3 0 1 1 0 6 3 3 0 1 1 0-6',
  forward:'M3 12h18M16 7l5 5-5 5',
  pause:'M7 5v14M17 5v14',
  copy:'M8 9h12v12H8zM4 15V3h11', play:'M7 4l12 8L7 20z',stop:'M5 5h14v14H5z'
};

export function icon(key) {
    if (!Object.hasOwn(icons,key)) return '';
    return `<svg class="egm-ico" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="${icons[key]}"/></svg>`;
}

export const harbor = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 88" preserveAspectRatio="none" fill="none" aria-hidden="true" focusable="false">
  <defs>
    <linearGradient id="egm-harbor-beam">
      <stop stop-color="currentColor" stop-opacity="0"/>
      <stop offset=".7" stop-color="currentColor" stop-opacity=".105"/>
      <stop offset="1" stop-color="currentColor" stop-opacity=".56"/>
    </linearGradient>
    <linearGradient id="egm-harbor-mist" x1="0" y1="0" x2="0" y2="1">
      <stop stop-color="currentColor" stop-opacity=".21"/>
      <stop offset="1" stop-color="currentColor" stop-opacity=".012"/>
    </linearGradient>
    <linearGradient id="egm-harbor-cape" x1=".12" y1=".18" x2=".87" y2=".63">
      <stop stop-color="currentColor" stop-opacity=".3"/>
      <stop offset="1" stop-color="currentColor" stop-opacity=".007"/>
    </linearGradient>
    <linearGradient id="egm-harbor-tide" x1=".2" y1=".1" x2=".5" y2=".95">
      <stop stop-color="currentColor" stop-opacity=".38"/>
      <stop offset="1" stop-color="currentColor" stop-opacity=".025"/>
    </linearGradient>
    <radialGradient id="egm-harbor-shine">
      <stop stop-color="currentColor" stop-opacity=".56"/>
      <stop offset=".3" stop-color="currentColor" stop-opacity=".17"/>
      <stop offset="1" stop-color="currentColor" stop-opacity="0"/>
    </radialGradient>
    <path id="egm-harbor-pine" d="M0 0l-1 3 .6-.2-1.3 2.6 1-.3-1.7 2.7 2-.6-.1 1.9h1L.4 7.2l2 .6L.7 5.1l.9.3L.4 2.8l.6.2Z"/>
    <path id="egm-harbor-star" d="M0-2.6Q.2-.2 1.9 0 .2.2 0 2.6-.2.2-1.9 0-.2-.2 0-2.6Z"/>
  </defs>
  <g fill="currentColor">
    <circle cx="216" cy="21" r="21" fill="url(#egm-harbor-shine)" opacity=".37"/>
    <path class="harbor-moon" transform="translate(29,-1)" d="M218.2 13.6a7.8 7.8 0 1 0 5.3 10.1 7.15 7.15 0 0 1-5.3-10.1Z" opacity=".9"/>
    <use href="#egm-harbor-star" x="183" y="30" opacity=".61"/>
    <use href="#egm-harbor-star" transform="translate(240 12) scale(.62)" opacity=".7"/>
    <use href="#egm-harbor-star" transform="translate(296 20) scale(.85)" opacity=".75"/>
    <g opacity=".45">
      <circle cx="171" cy="22" r=".57"/><circle cx="197" cy="15" r=".75"/>
      <circle cx="206" cy="32" r=".46"/><circle cx="191" cy="37" r=".56"/>
      <circle cx="229" cy="19" r=".55"/><circle cx="252" cy="15" r=".5"/>
      <circle cx="280" cy="9" r=".59"/><circle cx="284" cy="27" r=".64"/>
      <circle cx="310" cy="14" r=".5"/><circle cx="306" cy="30" r=".64"/>
    </g>
    <path d="M145 63l22-6 7-4 6-1 8-6 4 1 5-3 11 7 4-1 5 3 16 7 5 3Z
      M204 63l16-6 13-7 6 1 7-5 6-2 5-4 6 5-2 13-25 5Z
      M270 56l8-7 4 1 7-6 4-1 7-5 8 6 6 2 7 7 15 5-5 4Z" fill="url(#egm-harbor-mist)"/>
    <path d="M142 65l22-7 6-3 7 1 7-4 8 3 4-1 10 5 5 1 6 3-29 1Z
      M220 64l10-6 7-2 4-3 5-1 10-5-2 8-6 7Z
      M277 57l7-4 8-1 6-4 6 1 6-4 8 7 12 3 8 3Z" fill="url(#egm-harbor-mist)"/>
    <path d="M221 69l13-4 4-3 7-.4 5-4 7-.6 3-2h14l5 1.5 5-.5 5 3 8-2.5 5 1.1 6-3 7 .4 9 2 9-1 13 3 12-.5 14 6 9 1.5-33 1-12 3Z" fill="url(#egm-harbor-cape)"/>
    <g opacity=".31">
      <use href="#egm-harbor-pine" transform="translate(249 54) scale(.5)"/>
      <use href="#egm-harbor-pine" transform="translate(254 50) scale(.82)"/>
      <use href="#egm-harbor-pine" transform="translate(257 52) scale(.52)"/>
      <use href="#egm-harbor-pine" transform="translate(286 52) scale(.63)"/>
      <use href="#egm-harbor-pine" transform="translate(290 49) scale(1.07)"/>
      <use href="#egm-harbor-pine" transform="translate(293 52) scale(.66)"/>
      <use href="#egm-harbor-pine" transform="translate(302 49) scale(.92)"/>
      <use href="#egm-harbor-pine" transform="translate(306 46) scale(1.05)"/>
      <use href="#egm-harbor-pine" transform="translate(310 49) scale(.68)"/>
      <use href="#egm-harbor-pine" transform="translate(314 50) scale(.54)"/>
    </g>
    <circle cx="266" cy="25" r="13.6" fill="url(#egm-harbor-shine)"/>
    <path d="M264 24.1 201 35.2l1 8.3 62-17.8Z" fill="url(#egm-harbor-beam)"/>
    <path d="m262.5 30-2.8 25.5 12.6-.5-2.8-25Z" opacity=".14"/>
    <path fill-rule="evenodd" d="m262.5 30-2.8 25.3 6.9-.2-.4-25.1Z
      M263.2 34h1.7v2.8h-1.7ZM262.5 41h1.9v2.8h-1.9ZM262.4 55v-4a1.3 1.3 0 0 1 2.6 0v4Z" opacity=".85"/>
    <path d="M261.5 22.5h9l-4.5-3.4ZM260.3 29.4h11.4l-2.5 2h-6.4Z"/>
    <circle cx="266" cy="25" r="1.78"/>
    <path d="M273.6 51.5 277 48.4h4.7l3.6 3.1H280l-3-2.2ZM274.2 52l2.8-2.1 2.6 2.2v3.6h-2v-2.9h-1.5v2.6h-1.9Z" opacity=".65"/>
    <path d="M195.7 63.6h11l-2.4 1.6h-6.5Zm5-11.7v10.6h-5.3q3.7-4.4 5.3-10.6Z" opacity=".72"/>
    <path d="m201.9 55.5 3.1 6.8h-3.1Z" opacity=".4"/>
  </g>
  <g stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width=".76">
    <path d="M266 19.6v-2.7M263 23v4.8m6-4.8v4.8m-8.4 1.9v-2.1h10.8v2.1M262.4 31l-2.8 24m10-24 2.9 24m-14.3.4 15.4-.4M201 51.9v12" opacity=".9"/>
    <path d="M267.6 32.4l1.9 21m1.3-4.1-2.9.4m2.5-4.7-3 .5m2.5-5.1-2.9.4m2.2-5.2-2.1.3M280 52v3.5m4.4-3.5v3.4m-2.4-2.8v1" opacity=".5"/>
    <path d="M170 40h19m-6-2.3h14m-4 2.3h6M225 26h10m-2.4-1.8h8M287 34h15m-5-1.9h13m-5 1.9h4" opacity=".17"/>
    <path d="M232 39q3 .15 4.1 2.2 1.3-2.7 4-3.1m.1-3.1q1.9.2 2.8 1.4 1.3-1.9 3-2.1m-21.9 9.4q1.4.1 2 1 1-1.3 2.4-1.5" opacity=".68"/>
    <path d="M146 64h40m-26-2h30m14-1h31m-27 2h20m-77 5h14m12-1h19m-35 4h8m10.1 1h9M192 69h10m-1-2h9M311 64h34m-21 2h23m-9 4h16" opacity=".23"/>
    <path d="m222 69 12-4 4-3 7-.4 5-4 7-.6 3-2m-26 11 5-1.2 3-2m-4 4 6.5-2.5m-2.5 2 6-2 5-4.5 6-1m-12 7 6.2-2.4 4-3m-3 4.7 7.1-5m-1.4 4.2 6.1-5.4m-1.5 5.8 4-4m-1.2 5.8 5-5.1m-2.5 6 5.1-5.2m-.4 4.9 4.3-4.2m-.6 4.1 2.7-2.5M220 69h31m4.2 0H281m4 0h16" opacity=".33"/>
    <path d="M212 62h8m-5 1.8h4m-8 1.7h11m-12 1.8h7m1.6 0h3m-18 2h10m3 .1h5.5m-11 2.1h8m-14 1.8h12m-13 2h5m3.6 0h11m-14 2.3h9m-10 2h3m3 0h4M202 82h14m1.5 1.4h8M233 72h8m-11 2h4m12-2h7m0 4h6m1-5h9m-4 2h10m-18 1h7m7 2h7m-16 .6h5m-6 1.9h12m-16 2.1h8m1.6.2h5M274 83h13m-5-10.6h10m-1.5 3h8m8-4.5h14m-20 4.8h10m-17 3h8m-128-2.7h10m5-2h6m-12 5h8" stroke="url(#egm-harbor-tide)"/>
    <path d="M189 66h5m3 .7h6.6m-7.5 2h2.7m3 0h2.7m-7 2h4m-1 2h3" opacity=".33"/>
  </g>
</svg>`;

// Detect a light host by its rendered text; explicitly selected skins always win.
export function syncHostTone(root) {
    if (root.dataset.uiTheme !== 'auto') return;
    const view = root.ownerDocument?.defaultView;
    if (!view) return;
    const color = view.getComputedStyle(root.ownerDocument.body).color.match(/[\d.]+/g);
    if (!color || color.length < 3) return;
    const [r,g,b] = color.map(Number);
    const light = String(.2126*r + .7152*g + .0722*b < 128);
    if (root.dataset.hostLight !== light) root.dataset.hostLight = light;
}
