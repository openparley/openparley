// Visitors get the links-only demo. `?dogfood=true` switches this browser to the team's own
// workspace (remembered, so links between pages keep it); `?dogfood=false` switches back.
(() => {
  const key = 'openparley-site:dogfood';
  const flag = new URLSearchParams(location.search).get('dogfood');
  let dogfood = flag === 'true';
  try {
    if (flag === 'true') localStorage.setItem(key, '1');
    else if (flag === 'false') localStorage.removeItem(key);
    else dogfood = localStorage.getItem(key) === '1';
  } catch {}
  const script = document.createElement('script');
  if (dogfood) {
    script.src = 'https://dogfood.openparley.dev/openparley.js';
    script.dataset.project = 'yo-Lp4il1bUc5Kba';
  } else {
    script.src = '/openparley.js';
  }
  document.head.append(script);
})();

// Cookieless visit counts in our own Umami, on the live site only. Not Umami's tracker script: that would run
// another server's code on the pages with our install commands, and by default it sends the part of the
// address after #, which holds the whole conversation in a share link. Only ever send the path.
// What is sent is described in privacy.html; keep them in step.
(() => {
  if (location.hostname !== 'openparley.dev' || navigator.doNotTrack === '1' || navigator.globalPrivacyControl) return;
  try {
    if (localStorage.getItem('openparley-site:dogfood') === '1') return;
  } catch {}
  let referrer = '';
  try {
    const from = new URL(document.referrer);
    referrer = from.origin + from.pathname;
  } catch {}
  const count = (name, data) => {
    const payload = {
      website: '00d97d50-9ce4-4dd2-9575-e47782f09885',
      hostname: location.hostname,
      url: location.pathname,
      title: document.title,
      referrer,
      language: navigator.language,
      screen: `${screen.width}x${screen.height}`,
      name,
      data,
    };
    // keepalive: a click on a link leaves the page. A plain string body avoids a CORS preflight.
    fetch('https://metrics.openparley.dev/api/send', {
      method: 'POST',
      credentials: 'omit',
      keepalive: true,
      body: JSON.stringify({ type: 'event', payload }),
    }).catch(() => {});
  };
  count();
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const copy = event.target.closest('pre > .copy');
    if (copy) return count('Copy code', { code: copy.parentElement.querySelector('code').textContent.trim().slice(0, 60) });
    const link = event.target.closest('a[href^="https://cloud.openparley.dev"], a[href^="cursor:"], a[href^="vscode:"]');
    if (link) count(link.protocol === 'https:' ? 'Open Cloud' : 'Add to editor', { label: link.textContent.trim() });
  });
})();

// The homepage's scroll story starts hidden only when story.js will play it: this runs before the
// first paint, story.js is deferred. Without motion (or if story.js never runs) every beat shows its end state.
(() => {
  const root = document.documentElement;
  if (!root.hasAttribute('data-story') || !('IntersectionObserver' in window)) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  root.classList.add('story');
  addEventListener('load', () => {
    if (root.dataset.story !== 'on') root.classList.remove('story');
  });
})();

// A copy button on every code block (setup commands, the script tag, the AGENTS.md snippet).
document.addEventListener('DOMContentLoaded', () => {
  if (!navigator.clipboard) return;
  for (const pre of document.querySelectorAll('pre')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy';
    button.textContent = 'Copy';
    button.addEventListener('click', () => {
      navigator.clipboard.writeText(pre.querySelector('code')?.textContent ?? '').then(() => {
        button.textContent = 'Copied';
        setTimeout(() => (button.textContent = 'Copy'), 1500);
      });
    });
    pre.append(button);
  }
});
