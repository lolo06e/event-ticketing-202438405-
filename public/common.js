// Shared helpers for every page: API calls, formatting, login checks, and the 3-line menu.

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Request failed');
    err.status = res.status;
    throw err;
  }
  return data;
}

function fmtDate(iso) {
  return new Date(iso).toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const params = new URLSearchParams(location.search);

// Only allow redirects back into this site.
function safeNext(fallback) {
  const n = params.get('next');
  return n && n.startsWith('/') && !n.startsWith('//') ? n : fallback;
}

let mePromise;
function getMe() {
  mePromise = mePromise || api('/auth/me').then(r => r.account).catch(() => null);
  return mePromise;
}

// Pages for organizers/admins call this first: not logged in → go to the login page, then come back.
async function requireAccount(role) {
  const me = await getMe();
  if (!me || me.role !== role) {
    const login = role === 'admin' ? '/admin/login.html' : '/org/login.html';
    location.replace(`${login}?next=${encodeURIComponent(location.pathname + location.search)}`);
    return new Promise(() => {}); // stop the page's code here while the browser navigates away
  }
  return me;
}

function showMsg(el, text, kind = 'err') {
  el.textContent = text;
  el.className = 'msg ' + kind;
}

// Tickets opened on this device are remembered here so people can find them again.
function savedTickets() {
  try { return JSON.parse(localStorage.getItem('myTickets') || '[]'); } catch { return []; }
}
function rememberTicket(t) {
  try {
    const list = savedTickets().filter(x => x.token !== t.token);
    list.unshift({ token: t.token, title: t.title, starts_at: t.starts_at, org_name: t.org_name });
    localStorage.setItem('myTickets', JSON.stringify(list.slice(0, 30)));
  } catch {}
}

// ---------- Header with the 3-line menu ----------
(function buildHeader() {
  const links = [
    ['/', 'Events'],
    ['/my-tickets.html', 'My tickets'],
    ['/org/scan.html', 'Scanner'],
    ['/org/', 'Organizer'],
    ['/admin/', 'Admin login'],
  ];
  const here = location.pathname.replace(/index\.html$/, '');
  document.body.insertAdjacentHTML('afterbegin', `
    <header class="top">
      <a class="brand" href="/">Event Tickets</a>
      <button class="menu-btn" type="button" aria-label="Open menu" aria-expanded="false" aria-controls="menu">
        <span></span><span></span><span></span>
      </button>
      <nav class="menu" id="menu" hidden>
        ${links.map(([href, label]) => `<a href="${href}"${here === href ? ' aria-current="page"' : ''}>${label}</a>`).join('')}
        <div id="menuAccount"></div>
      </nav>
    </header>`);

  const btn = document.querySelector('.menu-btn');
  const menu = document.getElementById('menu');
  const setOpen = open => { menu.hidden = !open; btn.setAttribute('aria-expanded', String(open)); };
  btn.addEventListener('click', e => { e.stopPropagation(); setOpen(menu.hidden); });
  document.addEventListener('click', e => { if (!menu.contains(e.target)) setOpen(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') setOpen(false); });

  getMe().then(me => {
    if (!me) return;
    document.getElementById('menuAccount').innerHTML = `
      <hr><div class="who">Signed in as ${esc(me.name)}${me.role === 'admin' ? ' (admin)' : ''}</div>
      ${me.role === 'admin' ? '<a href="/admin/system.html">System status</a>' : ''}
      <a href="/password.html">Change password</a>
      <button class="link" type="button" id="logoutBtn">Log out</button>`;
    document.getElementById('logoutBtn').onclick = async () => {
      await api('/auth/logout', { method: 'POST' }).catch(() => {});
      location.href = '/';
    };
  });

  // Footer: which app container served this page. Refresh and it changes, because the
  // load balancer sends each request to the next container.
  document.body.insertAdjacentHTML('beforeend', '<footer class="served" id="servedBy"></footer>');
  fetch('/api/instance').then(r => r.json()).then(({ id }) => {
    document.getElementById('servedBy').textContent = `Served by app container ${id}`;
  }).catch(() => {});
})();
