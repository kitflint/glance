// The Option C Sessions strip (GML-S04, contract section 12, Glance review part 3.3). One browser module, used by
// Glance and by `smartzone --ui`. Every node is built with textContent, never innerHTML; bar widths are set through the
// CSS object model, so the page's CSP (style-src 'self') stays as it is. The state is always a word, never colour
// alone. It polls every two seconds while the tab is visible and stops while hidden; the minutes count down on the page.

const el = (tag, className, text) => {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
};
const stateClass = (word) => 'state-' + String(word).toLowerCase().replace(/[^a-z]+/g, '-');

/** Minutes left from an exact expiry, worked out on the page (no request each minute). */
export function liveCache(cache, now) {
  if (!cache?.expiresAt) return cache?.line ?? 'Cache: not reported';
  const left = Date.parse(cache.expiresAt) - now;
  if (!(left > 0)) return 'Cold';
  const minutes = Math.ceil(left / 60000);
  return `${minutes > cache.coolingMinutes ? 'Warm' : 'Cooling'}: ${minutes} min left`;
}

/**
 * Mounts the strip in `root`. `load()` resolves to { ok, sessions } or { ok: false, message }; `ask(id)` resolves to
 * { ok, message }. `storage` keeps the Hide choice and dismissed pop-ups for this tab.
 */
export function mountStrip(root, { load, ask, storage = window.sessionStorage, intervalMs = 2000, now = () => Date.now() }) {
  const hiddenKey = 'kitflint.smartzone.strip.hidden';
  const read = (key) => { try { return storage.getItem(key); } catch { return null; } };
  const write = (key, value) => { try { storage.setItem(key, value); } catch { /* storage unavailable */ } };
  let last = { ok: true, sessions: [] };
  let timer;
  const opened = new Set(); // cold pop-ups whose "Start fresh" text is showing
  const answers = new Map(); // pop-up answers from the host, by session id

  root.replaceChildren();
  root.hidden = false;
  const head = el('div', 'sessions-head');
  const title = el('h2', 'sessions-title', 'Sessions');
  title.id = 'sessions-title';
  const summary = el('p', 'sessions-summary');
  summary.setAttribute('aria-live', 'polite');
  const toggle = el('button', 'sessions-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', 'session-tiles');
  head.append(title, summary, toggle);
  const list = el('ul', 'session-tiles');
  list.id = 'session-tiles';
  root.setAttribute('aria-labelledby', 'sessions-title');
  root.append(head, list);

  const folded = () => read(hiddenKey) === '1';
  toggle.addEventListener('click', () => { write(hiddenKey, folded() ? '0' : '1'); render(); });

  function summaryText(sessions) {
    if (!last.ok) return last.message;
    if (!sessions.length) return 'No AI sessions running. Start one and it appears here.';
    const attention = sessions.filter((s) => s.popup || s.state === 'Hand over' || s.state === 'Overdue').length;
    return `${sessions.length} session${sessions.length === 1 ? '' : 's'}${attention ? ` · ${attention} need${attention === 1 ? 's' : ''} attention` : ''}`;
  }

  const dismissKey = (s) => `kitflint.smartzone.dismissed.${s.id}.${s.popup.kind}.${s.cache.expiresAt ?? 'cold'}`;

  function popup(s) {
    const box = el('div', `session-popup popup-${s.popup.kind}`);
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', s.popup.kind === 'leaving' ? `Leaving soon: ${s.project}` : `Cold session: ${s.project}`);
    box.append(el('p', 'session-popup-text', s.popup.text));
    if (s.popup.note) box.append(el('p', 'session-popup-note', s.popup.note));
    const answer = el('p', 'session-popup-answer');
    answer.setAttribute('aria-live', 'polite');
    if (answers.has(s.id)) answer.textContent = answers.get(s.id);
    const actions = el('div', 'session-popup-actions');
    const action = (label, fn) => { const b = el('button', 'session-popup-button', label); b.type = 'button'; b.addEventListener('click', fn); actions.append(b); return b; };
    if (s.popup.kind === 'leaving') {
      if (s.popup.canAsk) {
        action('Save cheap handover now', async () => {
          let r;
          try { r = await ask(s.id); } catch { r = { ok: false, message: 'Glance could not reach the local host.' }; }
          answers.set(s.id, r.message);
          render();
        });
      }
      action('Keep working', () => { write(dismissKey(s), '1'); render(); });
    } else {
      if (opened.has(s.id)) box.append(el('p', 'session-popup-fresh', s.popup.fresh));
      action('Start fresh from handover', () => { opened.add(s.id); render(); });
      action('Continue anyway', () => { write(dismissKey(s), '1'); render(); });
    }
    box.append(actions, answer);
    return box;
  }

  function tile(s, t) {
    const item = el('li', `session-tile ${stateClass(s.state)}${s.popup ? ` attention-${s.popup.kind}` : ''}${s.quiet ? ' quiet' : ''}${s.ended ? ' ended' : ''}`);
    item.dataset.sessionId = s.id;
    const card = el('article', 'session-card');
    card.tabIndex = 0;
    const cacheText = liveCache(s.cache, t);
    card.setAttribute('aria-label', `${s.project}, ${s.state}, ${s.size}, ${cacheText}${s.guardText ? `, ${s.guardText}` : ''}${s.quiet ? ', quiet' : ''}${s.ended ? ', ended' : ''}`);
    card.append(el('h3', 'session-name', s.project), el('p', 'session-tool', `${s.tool} · ${s.model}`), el('p', 'session-state', s.state));
    const barBox = el('div', 'session-bar');
    if (s.fill !== null) {
      const fill = el('span', 'session-fill');
      fill.style.width = `${Math.round(Math.min(1, s.fill) * 100)}%`;
      barBox.append(fill);
      if (s.mark) {
        const mark = el('span', 'session-mark');
        mark.style.left = `${Math.round(s.mark.at * 100)}%`;
        mark.title = s.mark.label;
        barBox.append(mark);
      }
    }
    barBox.setAttribute('aria-hidden', 'true');
    card.append(barBox);
    if (s.mark) card.append(el('p', 'session-mark-label', `Mark: ${s.mark.label}`));
    card.append(el('p', 'session-cache', cacheText), el('p', 'session-size', s.size));
    if (s.guardText) card.append(el('p', 'session-guard', s.guardText[0].toUpperCase() + s.guardText.slice(1)));
    if (s.ended) card.append(el('p', 'session-life', 'Ended'));
    else if (s.quiet) card.append(el('p', 'session-life', 'Quiet'));
    item.append(card);
    if (s.popup && read(dismissKey(s)) !== '1') item.append(popup(s));
    return item;
  }

  function render() {
    const sessions = last.ok ? last.sessions : [];
    const isFolded = folded();
    toggle.textContent = isFolded ? 'Show' : 'Hide';
    toggle.setAttribute('aria-expanded', String(!isFolded));
    summary.textContent = summaryText(sessions);
    root.classList.toggle('folded', isFolded);
    list.hidden = isFolded || !sessions.length;
    const active = document.activeElement;
    const focused = active?.closest?.('.session-tile')?.dataset.sessionId;
    const focusedButton = active?.tagName === 'BUTTON' ? active.textContent : undefined;
    const t = now();
    list.replaceChildren(...sessions.map((s) => tile(s, t)));
    if (focused) {
      const again = list.querySelector(`[data-session-id="${CSS.escape(focused)}"]`);
      const target = focusedButton ? [...(again?.querySelectorAll('button') ?? [])].find((b) => b.textContent === focusedButton) : undefined;
      (target ?? again?.querySelector('.session-card'))?.focus();
    }
  }

  async function refresh() {
    try { last = await load(); } catch { last = { ok: false, message: 'Sessions are unavailable right now.' }; }
    render();
  }

  function schedule() {
    clearInterval(timer);
    timer = undefined;
    if (document.visibilityState === 'visible') timer = setInterval(refresh, intervalMs);
  }
  document.addEventListener('visibilitychange', () => { schedule(); if (document.visibilityState === 'visible') void refresh(); });
  render();
  void refresh();
  schedule();
  return { refresh, stop: () => { clearInterval(timer); timer = undefined; } };
}
