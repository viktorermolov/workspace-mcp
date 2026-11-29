// Run before the stylesheet and app so a saved theme is reflected in the first paint.
(() => {
  let theme = 'dark';
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'auto' || saved === 'light' || saved === 'dark') theme = saved;
  } catch {
    // Storage can be disabled. The default remains dark.
  }
  if (theme === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
})();
