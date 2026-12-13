// Applies the saved light/dark theme before the first paint. Extension pages
// can't run inline scripts, so this is a tiny classic script in <head>.
(() => {
  let theme = null;
  try { theme = localStorage.getItem('stelee:theme'); } catch { /* storage unavailable */ }
  if (theme !== 'light' && theme !== 'dark') theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
})();
