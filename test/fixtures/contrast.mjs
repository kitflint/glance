// GML-U06: a WCAG 2.1 AA text-contrast check that runs inside the page. For every visible element with its own text, it
// compares the text colour with the background behind it (ancestor background colours blended over the canvas, and
// element opacity applied to both). Disabled controls are exempt, as WCAG allows. Large text (24 px, or 18.66 px bold)
// needs 3:1; other text needs 4.5:1. Background images are not used by Glance and are not read.

/** Runs in the browser. `scopeSelector` limits the check (for example to the open dialog). */
export function contrastFailures(scopeSelector) {
  const parse = (value) => {
    const m = value.match(/rgba?\(([^)]+)\)/);
    if (!m) return [0, 0, 0, 0];
    const parts = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
  };
  const over = (top, bottom) => {
    const a = top[3] + bottom[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [0, 1, 2].map((i) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / a).concat(a);
  };
  const lum = ([r, g, b]) => {
    const c = [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const canvas = (() => {
    const html = parse(getComputedStyle(document.documentElement).backgroundColor);
    const body = parse(getComputedStyle(document.body).backgroundColor);
    return over(body, over(html, [255, 255, 255, 1]));
  })();
  const backgroundOf = (element) => {
    const layers = [];
    for (let e = element; e && e.nodeType === 1; e = e.parentElement) {
      const style = getComputedStyle(e);
      layers.push(parse(style.backgroundColor));
      if (e.tagName === 'DIALOG' && e.open) break; // a modal dialog sits on the top layer, above the page
    }
    let bg = canvas;
    for (const layer of layers.reverse()) bg = over(layer, bg);
    return bg;
  };
  const opacityOf = (element) => {
    let o = 1;
    for (let e = element; e && e.nodeType === 1; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
    return o;
  };
  const scope = scopeSelector ? document.querySelector(scopeSelector) : document.body;
  const failures = [];
  for (const element of [scope, ...scope.querySelectorAll('*')]) {
    if (['SCRIPT', 'STYLE', 'OPTION', 'TITLE'].includes(element.tagName)) continue;
    const own = [...element.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
    const isField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) && (element.value || element.tagName === 'SELECT');
    if (!own && !isField) continue;
    if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    if (element.closest(':disabled, [aria-disabled="true"]')) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    const style = getComputedStyle(element);
    const bg = backgroundOf(element);
    const opacity = opacityOf(element);
    const fg = over([...parse(style.color).slice(0, 3), parse(style.color)[3] * opacity], bg);
    const size = parseFloat(style.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    const needed = large ? 3 : 4.5;
    const value = ratio(fg, bg);
    if (value + 1e-6 < needed) {
      failures.push({
        element: element.tagName.toLowerCase() + (element.id ? '#' + element.id : '') + (element.className && typeof element.className === 'string' ? '.' + element.className.trim().split(/\s+/).join('.') : ''),
        text: (own || element.value || '').slice(0, 40), ratio: Math.round(value * 100) / 100, needed,
        fg: style.color, bg: 'rgb(' + bg.slice(0, 3).map(Math.round).join(', ') + ')',
      });
    }
  }
  return failures;
}
