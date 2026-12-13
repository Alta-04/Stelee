// CDP parameters shared by the service worker and the dev/test scripts, so
// fixtures are captured in exactly the same shape the extension sees.

export const COMPUTED_STYLES = ['display', 'visibility', 'opacity', 'cursor', 'overflow-y', 'position'];

export const CAPTURE_SNAPSHOT_PARAMS = {
  computedStyles: COMPUTED_STYLES,
  includePaintOrder: false,
  includeDOMRects: true,
};

export const VIEWPORT_EXPRESSION =
  'JSON.stringify({dpr: window.devicePixelRatio||1, sx: window.scrollX||0, sy: window.scrollY||0, vw: window.innerWidth, vh: window.innerHeight})';
