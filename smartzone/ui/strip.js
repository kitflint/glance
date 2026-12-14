// The Option C Sessions strip (GML-S04, contract section 12, Glance review part 3.3). One browser module, used by
// Glance and by `smartzone --ui`. Every node is built with textContent, never innerHTML; bar widths are set through the
// CSS object model, so the page's CSP (style-src 'self') stays as it is. The state is always a word, never colour
// alone. It polls every two seconds while its document is visible and stops while hidden; the minutes count down on
// the page. GML-S17: an optional pop-out window (Document Picture-in-Picture) and optional desktop notices, off
// unless the person turned them on in user.json and then allowed them with a click.

const stateClass = (word) => 'state-' + String(word).toLowerCase().replace(/[^a-z]+/g, '-');

/** Minutes left from an exact expiry, worked out on the page (no request each minute). */
export function liveCache(cache, now) {
  if (!cache?.expiresAt) return cache?.line ?? 'Cache: not reported';
  const left = Date.parse(cache.expiresAt) - now;
  if (!(left > 0)) return 'Cold';
  const minutes = Math.ceil(left / 60000);
  return `${minutes > cache.coolingMinutes ? 'Warm' : 'Cooling'}: ${minutes} min left`;
}

/** The notice for a tile, or undefined: leaving soon, or Hand over / Overdue (GML-S17, decision D8). */
export function noticeFor(s) {
  if (s.ended || s.quiet) return undefined;
  if (s.popup?.kind === 'leaving') return { key: `${s.id}.leaving.${s.cache.expiresAt ?? ''}`, title: 'SmartZone', body: `${s.project}: leaving soon. Hand over now for about 1× a normal message.` };
  if (s.state === 'Hand over' || s.state === 'Overdue') return { key: `${s.id}.${s.state}`, title: 'SmartZone', body: `${s.project}: ${s.state}. Time to hand over.` };
  return undefined;
}

/**
 * Mounts the strip in `root`. `load()` resolves to { ok, sessions, notices } or { ok: false, message }; `ask(id)`
 * resolves to { ok, message }. `storage` keeps the Hide choice and dismissed pop-ups for this tab. `doc` is the
 * document the strip lives in (the pop-out window has its own); `compact` is the pop-out's smaller layout.
 */
/**
 * Sets up the pop-out window's own document: the strip's stylesheet, a title, and the `sessions-window` class that
 * gives it its own light and dark colours, since the board page's stylesheet is not there (GML-U06 Fable return).
 * Returns the section the compact strip is mounted in.
 */
export function preparePopOutDocument(doc, baseHref) {
  doc.documentElement.classList.add('sessions-window');
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('/sessions-strip.css', baseHref).href;
  doc.head.append(link);
  doc.title = 'SmartZone sessions';
  const box = doc.createElement('section');
  box.className = 'sessions';
  doc.body.append(box);
  return box;
}

export function mountStrip(root, { load, ask, storage = window.sessionStorage, intervalMs = 2000, now = () => Date.now(), doc = root.ownerDocument ?? document, compact = false, popOut = true }) {
  const win = doc.defaultView ?? window;
  const el = (tag, className, text) => {
    const e = doc.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const hiddenKey = 'kitflint.smartzone.strip.hidden';
  const read = (key) => { try { return storage.getItem(key); } catch { return null; } };
  const write = (key, value) => { try { storage.setItem(key, value); } catch { /* storage unavailable */ } };
  let last = { ok: true, sessions: [] };
  let built; // R170 C9: the signature of the tiles as last built; they are rebuilt only when it changes
  let timer;
  let stopped = false;
  const opened = new Set(); // cold pop-ups whose "Start fresh" text is showing
  const answers = new Map(); // pop-up answers from the host, by session id
  const pending = new Set(); // sessions whose handover request is still running (R170 C10); survives the re-render
  const noticed = new Set(); // notices already shown in this tab
  let child; // the pop-out's own strip

  root.replaceChildren();
  root.hidden = false;
  root.classList.toggle('compact', compact);
  const head = el('div', 'sessions-head');
  const title = el('h2', 'sessions-title', 'Sessions');
  title.id = 'sessions-title';
  const summary = el('p', 'sessions-summary');
  summary.setAttribute('aria-live', 'polite');
  const toggle = el('button', 'sessions-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-controls', 'session-tiles');
  const noticeButton = el('button', 'sessions-notices', 'Turn on desktop notices');
  noticeButton.type = 'button';
  noticeButton.hidden = true;
  head.append(title, summary, noticeButton);
  const canPopOut = popOut && !compact && 'documentPictureInPicture' in win;
  if (canPopOut) {
    const pop = el('button', 'sessions-popout', 'Pop out');
    pop.type = 'button';
    pop.addEventListener('click', () => { void openPopOut(); });
    head.append(pop);
  }
  if (!compact) head.append(toggle);
  const list = el('ul', 'session-tiles');
  list.id = 'session-tiles';
  root.setAttribute('aria-labelledby', 'sessions-title');
  root.append(head, list);

  const folded = () => !compact && read(hiddenKey) === '1';
  toggle.addEventListener('click', () => { write(hiddenKey, folded() ? '0' : '1'); render(); });

  const notifications = () => (typeof win.Notification === 'function' ? win.Notification : undefined);
  noticeButton.addEventListener('click', async () => {
    const N = notifications();
    if (!N) return;
    try { await N.requestPermission(); } catch { /* the browser refused to ask */ }
    render();
  });

  async function openPopOut() {
    if (child) { win.documentPictureInPicture.window?.focus(); return; }
    let pip;
    try { pip = await win.documentPictureInPicture.requestWindow({ width: 380, height: 260 }); } catch { return; }
    const box = preparePopOutDocument(pip.document, win.location.href);
    child = mountStrip(box, { load, ask, storage, intervalMs, now, doc: pip.document, compact: true, popOut: false });
    pip.addEventListener('pagehide', () => { child?.stop(); child = undefined; });
  }

  function summaryText(sessions) {
    if (!last.ok) return last.message;
    if (!sessions.length) return 'No AI sessions running. Start one and it appears here.';
    const attention = sessions.filter((s) => s.popup || s.state === 'Hand over' || s.state === 'Overdue').length;
    return `${sessions.length} session${sessions.length === 1 ? '' : 's'}${attention ? ` · ${attention} need${attention === 1 ? 's' : ''} attention` : ''}`;
  }

  /** Desktop notices: only with notices on in user.json and the browser's permission given from a click. */
  function notify(sessions) {
    const N = notifications();
    const on = last.ok && last.notices === true && !!N && !compact;
    noticeButton.hidden = !on || N.permission !== 'default';
    if (!on || N.permission !== 'granted') return;
    for (const s of sessions) {
      const n = noticeFor(s);
      if (!n || noticed.has(n.key) || read(`kitflint.smartzone.noticed.${n.key}`) === '1') continue;
      noticed.add(n.key);
      write(`kitflint.smartzone.noticed.${n.key}`, '1');
      try { new N(n.title, { body: n.body, tag: n.key }); } catch { /* notices unavailable */ }
    }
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
        const save = action('Save cheap handover now', async () => {
          if (pending.has(s.id)) return;
          pending.add(s.id);
          let r;
          try { r = await ask(s.id); } catch { r = { ok: false, message: 'Glance could not reach the local host.' }; }
          finally { pending.delete(s.id); }
          answers.set(s.id, r.message);
          render();
        });
        save.disabled = pending.has(s.id);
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
    card.setAttribute('aria-label', `${s.project}${s.thisBoard ? ', this board' : ''}, ${s.state}, ${s.size}, ${cacheText}${s.guardText ? `, ${s.guardText}` : ''}${s.quiet ? ', quiet' : ''}${s.ended ? ', ended' : ''}`);
    card.append(el('h3', 'session-name', s.project));
    if (s.thisBoard) card.append(el('p', 'session-board', 'This board'));
    card.append(el('p', 'session-tool', `${s.tool} · ${s.model}`), el('p', 'session-state', s.state));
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
    if (stopped) return;
    const sessions = last.ok ? last.sessions : [];
    const isFolded = folded();
    toggle.textContent = isFolded ? 'Show' : 'Hide';
    toggle.setAttribute('aria-expanded', String(!isFolded));
    summary.textContent = summaryText(sessions);
    root.classList.toggle('folded', isFolded);
    list.hidden = isFolded || !sessions.length;
    const active = doc.activeElement;
    const focused = active?.closest?.('.session-tile')?.dataset.sessionId;
    const focusedButton = active?.tagName === 'BUTTON' ? active.textContent : undefined;
    const t = now();
    const signature = JSON.stringify(sessions.map((s) => [s, liveCache(s.cache, t), s.popup ? read(dismissKey(s)) === '1' : null,
      opened.has(s.id), answers.get(s.id) ?? null, pending.has(s.id)]));
    if (signature !== built) {
      built = signature;
      list.replaceChildren(...sessions.map((s) => tile(s, t)));
      if (focused) {
        const again = list.querySelector(`[data-session-id="${win.CSS.escape(focused)}"]`);
        const target = focusedButton ? [...(again?.querySelectorAll('button') ?? [])].find((b) => b.textContent === focusedButton) : undefined;
        (target ?? again?.querySelector('.session-card'))?.focus();
      }
    }
    notify(sessions);
  }

  async function refresh() {
    try { last = await load(); } catch { last = { ok: false, message: 'Sessions are unavailable right now.' }; }
    render();
  }

  function schedule() {
    clearInterval(timer);
    timer = undefined;
    if (!stopped && doc.visibilityState === 'visible') timer = setInterval(refresh, intervalMs);
  }
  const onVisibility = () => { schedule(); if (doc.visibilityState === 'visible') void refresh(); };
  doc.addEventListener('visibilitychange', onVisibility);
  render();
  void refresh();
  schedule();
  return {
    refresh,
    stop: () => { stopped = true; clearInterval(timer); timer = undefined; doc.removeEventListener('visibilitychange', onVisibility);
      if (child) { child.stop(); child = undefined; try { win.documentPictureInPicture?.window?.close(); } catch { /* the pop-out is already gone */ } }
    },
  };
}
