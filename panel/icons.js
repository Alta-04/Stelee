// Small square-cornered line icons (24×24, stroke = currentColor).
// In HTML, write <i data-icon="name"></i>; hydrateIcons() swaps in the SVG.

const PATHS = {
  mic: '<rect x="9" y="3" width="6" height="11"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8"/>',
  play: '<path d="M7 4.5l12 7.5-12 7.5z"/>',
  stop: '<rect x="6" y="6" width="12" height="12"/>',
  bookmark: '<path d="M6 3h12v18l-6-4.5L6 21z"/>',
  sliders: '<path d="M3 6h11M18 6h3M3 12h4M11 12h10M3 18h13M20 18h1"/><rect x="14" y="4" width="4" height="4"/><rect x="7" y="10" width="4" height="4"/><rect x="16" y="16" width="4" height="4"/>',
  chip: '<rect x="6" y="6" width="12" height="12"/><rect x="9.5" y="9.5" width="5" height="5"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  sun: '<rect x="8" y="8" width="8" height="8"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9L7 7M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
  copy: '<rect x="8" y="8" width="12" height="12"/><path d="M16 8V4H4v12h4"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M4 20h16"/>',
  search: '<rect x="4" y="4" width="12" height="12"/><path d="M16 16l5 5"/>',
  wrap: '<path d="M3 6h18M3 12h14a3 3 0 0 1 0 6h-5M14 15.5L11.5 18l2.5 2.5M3 18h5"/>',
  check: '<path d="M4 12.5l5 5L20 6.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  alert: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 17.5v.5"/>',
  lock: '<rect x="4" y="10" width="16" height="11"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><rect x="9.5" y="9.5" width="5" height="5"/>',
  pointer: '<path d="M5 3l14 7-6 2-2 6z"/><path d="M13 12l6 6"/>',
  keyboard: '<rect x="2" y="6" width="20" height="12"/><path d="M6 10h1M10 10h1M14 10h1M18 10h0M7 14h10"/>',
  list: '<path d="M9 6h12M9 12h12M9 18h12"/><rect x="3" y="5" width="2" height="2"/><rect x="3" y="11" width="2" height="2"/><rect x="3" y="17" width="2" height="2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/>',
  tab: '<path d="M3 21V7h7l2 3h9v11z"/><path d="M3 7V3h8"/>',
  scroll: '<path d="M12 3v18M7 8l5-5 5 5M7 16l5 5 5-5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>',
  back: '<path d="M20 12H4M10 6l-6 6 6 6"/>',
  forward: '<path d="M4 12h16M14 6l6 6-6 6"/>',
  doc: '<path d="M5 2h10l4 4v16H5z"/><path d="M14 2v5h5M8 12h8M8 16h8"/>',
  code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16"/>',
  table: '<rect x="3" y="4" width="18" height="16"/><path d="M3 10h18M3 15h18M9 4v16"/>',
  message: '<path d="M3 4h18v13H8l-5 4z"/>',
  flag: '<path d="M5 21V3M5 4h13l-3 4.5 3 4.5H5"/>',
  video: '<rect x="2" y="5" width="14" height="14"/><path d="M16 10l6-4v12l-6-4z"/>',
  scan: '<path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5M7 12h10"/>',
  sparkle: '<path d="M12 3v6M12 15v6M3 12h6M15 12h6"/><rect x="10" y="10" width="4" height="4"/>',
  trash: '<path d="M3 6h18M8 6V3h8v3M6 6l1 15h10l1-15"/>',
  redo: '<path d="M20 5v6h-6"/><path d="M20 11A8 8 0 1 0 18 17"/>',
  pencil: '<path d="M4 20h4L20 8l-4-4L4 16z"/><path d="M14 6l4 4"/>',
  bell: '<path d="M6 17V10a6 6 0 0 1 12 0v7l2 2H4z"/><path d="M10 21h4"/>',
  shield: '<path d="M12 2l8 3v7c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V5z"/>',
  person: '<rect x="8" y="3" width="8" height="8"/><path d="M4 21v-3a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v3"/>',
  dot: '<rect x="9" y="9" width="6" height="6"/>',
};

const NS = 'http://www.w3.org/2000/svg';

/** Returns an <svg> element for the named icon (decorative: aria-hidden). */
export function icon(name, size = 16) {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'square');
  svg.setAttribute('stroke-linejoin', 'miter');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('ico');
  // Static, trusted markup from the table above (never page or model data).
  svg.innerHTML = PATHS[name] || PATHS.dot;
  return svg;
}

/** Replaces every <i data-icon="…"> under root with its SVG. */
export function hydrateIcons(root = document) {
  for (const i of root.querySelectorAll('i[data-icon]')) i.replaceWith(icon(i.dataset.icon, Number(i.dataset.size) || 16));
}

/** Swaps the icon inside a button, keeping its text. */
export function setIcon(button, name) {
  const old = button.querySelector('svg.ico');
  const next = icon(name, old ? Number(old.getAttribute('width')) : 16);
  if (old) old.replaceWith(next); else button.prepend(next);
}

export const ACTION_ICONS = {
  goto: 'globe', open_link: 'globe', click: 'pointer', hover: 'pointer', type: 'keyboard', press_key: 'keyboard',
  select_option: 'list', scroll: 'scroll', seek_video: 'video', read_page: 'doc', wait: 'clock', new_tab: 'tab',
  switch_tab: 'tab', look: 'eye', save_data: 'table', ask_user: 'message', go_back: 'back', go_forward: 'forward',
  run_script: 'code', done: 'flag', page_dialog: 'message',
};
