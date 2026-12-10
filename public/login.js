// Shared by /org/login.html and /admin/login.html. The page sets data-role on <form>.
(async () => {
  const form = document.getElementById('login');
  const role = form.dataset.role;
  const home = role === 'admin' ? '/admin/' : '/org/';
  const msg = form.querySelector('.msg');

  const me = await getMe();
  if (me && me.role === role) { location.replace(safeNext(home)); return; }

  form.addEventListener('input', () => { msg.textContent = ''; });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const email = form.email.value.trim();
    const password = form.password.value;
    if (!email) return showMsg(msg, 'Enter your email');
    if (!password) return showMsg(msg, 'Enter your password');
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      await api('/auth/login', { method: 'POST', body: { email, password, role } });
      location.href = safeNext(home);
    } catch (err) {
      showMsg(msg, err.message);
      btn.disabled = false;
    }
  });
})();
