// Run before the stylesheet and app so a saved theme is reflected in the first paint.
// Without a saved choice the theme follows the system (Settings > Appearance > System).
(() => {
  let theme = 'auto';
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'auto' || saved === 'light' || saved === 'dark') theme = saved;
  } catch {
    // Storage can be disabled. The theme then follows the system.
  }
  if (theme === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
})();
