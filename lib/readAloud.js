// Read aloud: what to say for each item of a page outline, and how keyboard
// jumps move through it. Pure functions (the outline itself comes from
// lib/page/interact.js running in the page).

export const READ_FILTERS = {
  all: () => true,
  headings: (it) => it.kind === 'heading',
  links: (it) => it.kind === 'link',
  buttons: (it) => it.kind === 'button',
  fields: (it) => it.kind === 'field',
  landmarks: (it) => it.kind === 'landmark',
};

// Single-letter jumps, as in screen readers (Shift goes backwards).
export const JUMP_KEYS = { h: 'heading', l: 'link', b: 'button', f: 'field', d: 'landmark' };

const LANDMARK_WORDS = {
  main: 'main content', navigation: 'navigation', complementary: 'sidebar', banner: 'page header',
  contentinfo: 'page footer', search: 'search', form: 'form', region: 'region',
};

/** The sentence spoken for an item. */
export function speechFor(it) {
  if (!it) return '';
  switch (it.kind) {
    case 'heading': return `Heading level ${it.level || 2}. ${it.text}`;
    case 'landmark': return `${LANDMARK_WORDS[it.role] || it.role} landmark${it.text ? `, ${it.text}` : ''}`;
    case 'link': return `Link. ${it.text}`;
    case 'button': return `Button. ${it.text}`;
    case 'field': return `${it.text}, ${it.role}${it.state ? `, ${it.state}` : ''}`;
    case 'image': return `Image. ${it.text}`;
    default: return it.text || '';
  }
}

/** Short label shown in the list next to the text. */
export function tagFor(it) {
  if (it.kind === 'heading') return `H${it.level || 2}`;
  if (it.kind === 'landmark') return 'region';
  if (it.kind === 'field') return 'field';
  if (it.kind === 'image') return 'img';
  return it.kind;
}

export function filterItems(items, filter = 'all') {
  const fn = READ_FILTERS[filter] || READ_FILTERS.all;
  return (items || []).filter(fn);
}

/**
 * Position (in `list`) of the next/previous item of `kind` after `from`,
 * or -1. With kind null, simply the neighbour.
 */
export function jump(list, from, kind = null, dir = 1) {
  for (let i = from + dir; i >= 0 && i < list.length; i += dir) {
    if (!kind || list[i].kind === kind) return i;
  }
  return -1;
}

export function outlineSummary(outline) {
  const items = outline.items || [];
  const count = (k) => items.filter((it) => it.kind === k).length;
  const parts = [];
  const h = count('heading'); const l = count('link'); const f = count('field');
  if (h) parts.push(`${h} heading${h === 1 ? '' : 's'}`);
  if (l) parts.push(`${l} link${l === 1 ? '' : 's'}`);
  if (f) parts.push(`${f} field${f === 1 ? '' : 's'}`);
  return `${outline.title || 'Untitled page'}. ${parts.length ? parts.join(', ') : 'No headings, links or fields'}.`;
}
