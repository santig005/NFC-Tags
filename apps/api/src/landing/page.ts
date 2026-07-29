/**
 * The web landing's HTML.
 *
 * Phase 1 has no app: a sticker is written with a plain URL, the phone shows a
 * browser prompt, and this page is what opens. It is deliberately one file with
 * no build step, no framework and no external request — it loads over whatever
 * connection a phone has in a bedroom, and a page that needs a CDN to tell you
 * you drank a glass of water is a page that fails at night.
 *
 * The server never interpolates habit data into the markup. Everything the
 * engine returns is rendered by the script through `textContent`, so a habit
 * called `<script>` is text and not a bug.
 */

export type LandingState =
  /** No session cookie: the visitor is not (yet) anyone. */
  | { kind: 'anonymous' }
  /** Signed in, but this sticker means nothing to this account yet. */
  | { kind: 'unbound'; tagId: string }
  /** Signed in and bound: the page logs on load. */
  | { kind: 'ready'; tagId: string }
  /** The pairing link worked. */
  | { kind: 'paired' };

const STYLES = `
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9;
    --card: #ffffff;
    --ink: #14171a;
    --muted: #5b6570;
    --line: #e3e6ea;
    --accent: #2f6fed;
    --good: #1a7f5a;
    --warn: #9a6b00;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #101316;
      --card: #191d21;
      --ink: #f0f2f4;
      --muted: #9aa4ae;
      --line: #2a3037;
      --accent: #6ea0ff;
      --good: #4ecb95;
      --warn: #e0b046;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: var(--bg);
    color: var(--ink);
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    -webkit-text-size-adjust: 100%;
  }
  main {
    width: 100%;
    max-width: 26rem;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 28px 24px;
    text-align: center;
  }
  .icon { font-size: 44px; line-height: 1; margin-bottom: 8px; }
  h1 { margin: 0 0 4px; font-size: 1.35rem; font-weight: 650; }
  .message { margin: 12px 0 0; font-size: 1.05rem; }
  .muted { color: var(--muted); font-size: 0.92rem; }
  .streak { margin-top: 10px; font-size: 0.95rem; color: var(--muted); }
  .bar {
    margin-top: 18px; height: 8px; border-radius: 999px;
    background: var(--line); overflow: hidden;
  }
  .bar > span {
    display: block; height: 100%; width: 0%;
    background: var(--accent); border-radius: 999px;
    transition: width 420ms ease-out;
  }
  .unlocked { margin: 18px 0 0; padding: 0; list-style: none; }
  .unlocked li {
    border-top: 1px solid var(--line); padding: 10px 0 0; margin-top: 10px;
    text-align: left;
  }
  .unlocked strong { display: block; font-size: 0.95rem; }
  .unlocked span { color: var(--muted); font-size: 0.88rem; }
  .ok { color: var(--good); }
  .warn { color: var(--warn); }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.88rem; background: var(--bg);
    border: 1px solid var(--line); border-radius: 6px; padding: 1px 5px;
  }
  button {
    margin-top: 18px; width: 100%; padding: 12px 16px;
    font: inherit; font-weight: 600; color: #fff; background: var(--accent);
    border: 0; border-radius: 12px; cursor: pointer;
  }
  button[hidden] { display: none; }
  .spinner {
    width: 26px; height: 26px; margin: 6px auto 0;
    border: 3px solid var(--line); border-top-color: var(--accent);
    border-radius: 50%; animation: spin 700ms linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .spinner { animation-duration: 2s; }
    .bar > span { transition: none; }
  }
`;

/** The client half. Kept small enough to read in one sitting. */
const SCRIPT = `
(function () {
  var el = function (id) { return document.getElementById(id); };
  var retry = el('retry');

  function show(cls, title, message) {
    el('spinner').hidden = true;
    el('title').textContent = title;
    el('message').textContent = message;
    el('message').className = 'message ' + (cls || '');
  }

  function render(data) {
    if (data.habit && data.habit.icon) el('icon').textContent = data.habit.icon;

    var heading = data.habit ? data.habit.name : 'Tag';
    if (data.status === 'applied') show('ok', heading, data.message);
    else if (data.status === 'duplicate') show('muted', heading, 'Already logged a moment ago.');
    else show('warn', heading, data.message);

    var progress = data.progress;
    if (progress && progress.target) {
      var pct = Math.max(0, Math.min(100, (progress.done / progress.target) * 100));
      el('bar').hidden = false;
      // Next frame, so the width actually animates from zero.
      requestAnimationFrame(function () { el('fill').style.width = pct + '%'; });
    }

    if (typeof data.streak_days === 'number' && data.streak_days > 0) {
      el('streak').textContent =
        data.streak_days + (data.streak_days === 1 ? ' day streak' : ' days in a row');
    }

    (data.unlocked || []).forEach(function (item) {
      var li = document.createElement('li');
      var strong = document.createElement('strong');
      var span = document.createElement('span');
      strong.textContent = item.title;
      span.textContent = item.detail;
      li.appendChild(strong);
      li.appendChild(span);
      el('unlocked').appendChild(li);
    });
  }

  function log() {
    retry.hidden = true;
    // A fresh key per attempt. Retrying a failed request reuses it, so a reply
    // that was lost on the way back cannot become a second glass of water.
    var key = 'web-' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());

    function attempt() {
      return fetch(location.pathname.replace(/\\/$/, '') + '/log', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ client_event_id: key })
      });
    }

    attempt()
      .then(function (response) { return response.json(); })
      .then(render)
      .catch(function () {
        show('warn', 'Not logged', 'No connection. Nothing was recorded.');
        retry.hidden = false;
      });
  }

  retry.addEventListener('click', log);
  log();
})();
`;

export function renderLanding(state: LandingState): string {
  switch (state.kind) {
    case 'anonymous':
      return page(
        'Whose tag is this?',
        `<div class="icon">🏷️</div>
         <h1>Whose tag is this?</h1>
         <p class="muted">This sticker logs a habit, but this browser is not
         signed in to an account yet, so there is nothing to log it to.</p>
         <p class="muted">Open your pairing link once on this phone and the tag
         will work from then on.</p>`,
      );

    case 'unbound':
      return page(
        'Tag not assigned',
        `<div class="icon">🔗</div>
         <h1>Not assigned yet</h1>
         <p class="muted">This sticker is not linked to any of your habits, so a
         tap has nothing to record.</p>
         <p class="muted">Assign it from the app, or with
         <code>POST /v1/tags/${escapeHtml(state.tagId)}/bind</code> and a habit
         key. Tapping it again afterwards will just work.</p>`,
      );

    case 'paired':
      return page(
        'Paired',
        `<div class="icon">✅</div>
         <h1>This phone is paired</h1>
         <p class="muted">Tapping any of your stickers will log straight away
         from now on. You can close this page.</p>`,
      );

    case 'ready':
      return page(
        'Logging…',
        `<div class="icon" id="icon">📲</div>
         <h1 id="title">Logging…</h1>
         <div class="spinner" id="spinner"></div>
         <p class="message" id="message"></p>
         <div class="bar" id="bar" hidden><span id="fill"></span></div>
         <p class="streak" id="streak"></p>
         <ul class="unlocked" id="unlocked"></ul>
         <button id="retry" hidden>Try again</button>`,
        SCRIPT,
      );
  }
}

function page(title: string, body: string, script?: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>${body}</main>
${script ? `<script>${script}</script>` : ''}
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  );
}
