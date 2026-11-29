(() => {
  'use strict';

  const SIZE = 9;
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const el = (tag, props = {}, ...kids) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...kids);
    return node;
  };

  // Browser storage can be unavailable (private mode), so it is always optional.
  const load = (area, key, fallback) => {
    try { return JSON.parse(window[area].getItem(key)) ?? fallback; } catch { return fallback; }
  };
  const save = (area, key, value) => {
    try { window[area].setItem(key, JSON.stringify(value)); } catch { /* optional */ }
  };

  let group;                    // undefined = not loaded yet, null = not set up
  let me = null;                // private details of the person being viewed
  let current = null;           // index of the person being viewed
  let session = load('sessionStorage', 'santa-session', { groupId: null, tokens: {} });
  let organizerPassword = '';
  let revealed = false;
  let revealedKey = '';
  let latest = 0;               // newest request whose answer has been applied
  let counter = 0;
  const drawn = {};             // last rendered content, to avoid needless redraws

  // ---------- server ----------
  async function api(action, data = {}) {
    const seq = ++counter;
    const viewing = current;
    let res, body;
    try {
      res = await fetch('/api/santa', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, ...data }),
        signal: AbortSignal.timeout(15000),
      });
      body = await res.json();
    } catch {
      const missing = res && res.status === 404;
      throw Object.assign(new Error(missing
        ? 'The shared storage service is not running on this site. Redeploy using the steps in README.md.'
        : "Can't reach Santa's workshop. Check your connection and try again."), { code: 'network' });
    }
    if (!res.ok) throw Object.assign(new Error(body.message || 'Something went wrong.'), { code: body.error });
    $('#offline').hidden = true;
    // A new session token is always kept, even if a newer answer got here first.
    if (body.token && viewing !== null && body.group?.id === session.groupId) {
      session.tokens[viewing] = body.token;
      save('sessionStorage', 'santa-session', session);
    }
    // Ignore older page data that arrives after newer data has been shown.
    if (seq > latest) {
      latest = seq;
      apply(body, viewing, data.token);
    } else if (action !== 'sync') {
      refresh();
    }
    return body;
  }

  function apply(body, viewing, sentToken) {
    const before = group && group.id;
    group = body.group;
    const id = group ? group.id : null;
    if (session.groupId !== id) {
      session = { groupId: id, tokens: {} };
      organizerPassword = '';
      me = null;
      if (before) { current = null; history.replaceState(null, '', location.pathname); closeOrganizer(); }
    }
    save('sessionStorage', 'santa-session', session);
    if (body.me && body.me.index === current) me = body.me;
    else if (!body.me && viewing === current && sentToken && sentToken === session.tokens[current]) {
      // The server no longer accepts this session (PIN changed or reset).
      delete session.tokens[current];
      save('sessionStorage', 'santa-session', session);
      me = null;
    }
    render();
  }

  const credentials = () => ({ groupId: group.id, index: current, token: session.tokens[current] });

  async function refresh() {
    try {
      await api('sync', current !== null && session.tokens[current] ? { index: current, token: session.tokens[current] } : {});
    } catch (err) {
      $('#offline').textContent = err.message;
      $('#offline').hidden = false;
      if (group === undefined) $('#loadingView').hidden = true;
    }
  }

  // Poll while the page is visible; slow down when nobody has touched it for a while.
  let lastTouch = Date.now();
  let lastPoll = 0;
  ['pointerdown', 'keydown'].forEach((e) => addEventListener(e, () => (lastTouch = Date.now())));
  setInterval(() => {
    const wait = Date.now() - lastTouch > 5 * 60000 ? 60000 : 6000;
    if (!document.hidden && Date.now() - lastPoll >= wait) { lastPoll = Date.now(); refresh(); }
  }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  addEventListener('online', refresh);

  // ---------- helpers ----------
  let toastTimer;
  function toast(message) {
    const t = $('#toast');
    t.textContent = message;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
  }

  function showError(form, message) {
    const box = $('.error', form);
    if (!box) return toast(message);
    box.textContent = message;
    box.hidden = !message;
  }

  // Runs a form or button action once at a time and shows any problem next to it.
  async function run(form, task) {
    if (form.dataset.busy) return;
    form.dataset.busy = '1';
    const buttons = form.matches('button') ? [form] : $$('button', form);
    buttons.forEach((b) => (b.disabled = true));
    showError(form, '');
    try {
      await task();
    } catch (err) {
      showError(form, err.message);
      if (['changed', 'exists', 'session', 'pin-needed'].includes(err.code)) refresh();
    } finally {
      delete form.dataset.busy;
      buttons.forEach((b) => (b.disabled = false));
    }
  }
  const onSubmit = (id, task) =>
    $(id).addEventListener('submit', (e) => {
      e.preventDefault();
      run(e.target, () => task(e.target.elements, e.target));
    });

  const changed = (key, value) => {
    const s = JSON.stringify(value);
    if (drawn[key] === s) return false;
    drawn[key] = s;
    return true;
  };

  const plural = (n) => (n === 1 ? '1 wish' : `${n} wishes`);
  const initials = (name) => {
    const parts = name.trim().split(/\s+/);
    const chars = parts.length > 1 ? [Array.from(parts[0])[0], Array.from(parts.at(-1))[0]] : Array.from(parts[0]).slice(0, 2);
    return chars.join('');
  };
  const safeUrl = (raw) => {
    if (!raw) return '';
    try {
      const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  };

  // ---------- rendering ----------
  function render() {
    if (group === undefined) return;
    $('#loadingView').hidden = true;
    $('#setupView').hidden = group !== null;
    if (current !== null && (!group || !group.members[current])) current = null;
    $('#groupView').hidden = !group || current !== null;
    $('#personView').hidden = !group || current === null;

    const meta = $('#metaTags');
    meta.hidden = !group || (!group.budget && !group.date);
    if (group && changed('meta', [group.budget, group.date])) {
      meta.replaceChildren(...[group.budget && `Budget ${group.budget}`, group.date && `Exchange ${group.date}`]
        .filter(Boolean).map((t) => el('li', { textContent: t })));
    }
    if (!group) return;
    renderPeople();
    if (current !== null) renderPerson();
  }

  const BALLS = [['#c8102e'], ['#1d8a5a'], ['#f2c14e', '#3a2700'], ['#2a6fb0'], ['#8e1f4f'], ['#e8eef0', '#9d0c23'], ['#e2662c'], ['#5c3f99'], ['#0f8f95']];

  function renderPeople() {
    if (!changed('people', [group.id, group.members])) return;
    const focused = document.activeElement?.dataset?.person;
    $('#people').replaceChildren(...group.members.map((m, i) => {
      const ball = el('span', { className: 'ball', textContent: initials(m.name) });
      ball.style.setProperty('--c', BALLS[i][0]);
      if (BALLS[i][1]) ball.style.setProperty('--fg', BALLS[i][1]);
      const button = el('button', { type: 'button', className: 'bauble', onclick: () => openPerson(i) },
        ball,
        el('strong', { textContent: m.name }),
        el('small', { textContent: plural(m.wishes) + (m.hasPin ? ', PIN' : '') }));
      button.dataset.person = i;
      return el('li', {}, button);
    }));
    if (focused !== undefined) $(`[data-person="${focused}"]`)?.focus();
  }

  function renderPerson() {
    const person = group.members[current];
    $('#personName').textContent = person.name;
    const open = Boolean(me && me.index === current);
    $('#unlocked').hidden = !open;
    $('#lockBtn').hidden = !(open && me.hasPin);
    $('#unlockForm').hidden = open || !person.hasPin;
    // Without a PIN, offer to set one before showing anything.
    $('#setPinForm').hidden = open || person.hasPin || Boolean(session.tokens[current]);
    if (!open) {
      // Locked: wrap the present again and take private details out of the page.
      revealed = false;
      delete drawn.match;
      delete drawn.mine;
      $('#matchName').textContent = '';
      $('#matchHeading').textContent = '';
      $('#matchWishes').replaceChildren();
      $('#myWishes').replaceChildren();
      return;
    }

    // If the match changes (redraw), wrap the present again.
    const key = `${group.id}:${group.draw}:${current}`;
    if (revealedKey !== key) {
      if (revealedKey.startsWith(`${group.id}:`) && revealedKey.endsWith(`:${current}`)) toast('Names were redrawn. Unwrap your new match.');
      revealedKey = key;
      revealed = false;
    }
    $('#present').hidden = revealed;
    $('#matchCard').hidden = !revealed;
    $('#removePinBtn').hidden = !me.hasPin;

    // Match details only go into the page once unwrapped.
    $('#matchName').textContent = revealed ? me.match.name : '';
    $('#matchHeading').textContent = revealed ? `${me.match.name}'s wishlist` : '';
    if (changed('match', revealed ? me.match : null)) {
      renderWishes($('#matchWishes'), revealed ? me.match.wishes : [], false,
        revealed ? `${me.match.name} hasn't added any wishes yet. They'll appear here as soon as they do.` : '');
    }
    if (changed('mine', [current, me.wishes])) {
      renderWishes($('#myWishes'), me.wishes, true, 'Your list is empty. Add a gift idea above.');
    }
  }

  function renderWishes(list, wishes, mine, emptyText) {
    if (!wishes.length) {
      list.replaceChildren(...(emptyText ? [el('li', { className: 'empty', textContent: emptyText })] : []));
      return;
    }
    list.replaceChildren(...wishes.map((w) => {
      const body = el('div', {}, el('strong', { textContent: w.t }));
      if (w.pr) body.append(el('span', { className: 'price', textContent: w.pr }));
      if (w.nt) body.append(el('p', { className: 'hint', textContent: w.nt }));
      const href = safeUrl(w.u);
      if (href) body.append(el('p', {}, el('a', { href, target: '_blank', rel: 'noopener noreferrer', textContent: 'View link' })));
      else if (w.u) body.append(el('p', { className: 'hint', textContent: w.u }));
      const item = el('li', {}, body);
      if (mine) {
        const remove = el('button', { type: 'button', className: 'link', textContent: 'Remove' });
        remove.setAttribute('aria-label', `Remove ${w.t}`);
        remove.onclick = () => run(remove, async () => {
          await api('removeWish', { ...credentials(), wishId: w.id });
          toast('Wish removed');
        });
        item.append(remove);
      }
      return item;
    }));
  }

  // ---------- navigation ----------
  function openPerson(i) { location.hash = `p${i}`; }
  const goHome = () => { history.pushState(null, '', location.pathname); route(); };

  function route() {
    const match = /^#p([0-8])$/.exec(location.hash);
    const next = match ? Number(match[1]) : null;
    if (next !== current) {
      current = next;
      me = null;
      revealed = false;
      revealedKey = '';
      delete drawn.mine;
      delete drawn.match;
      $$('#personView form').forEach((f) => { f.reset(); showError(f, ''); });
      $('#personView details').open = false;
      $('#matchName').textContent = '';
      $('#matchHeading').textContent = '';
      $('#matchWishes').replaceChildren();
      $('#myWishes').replaceChildren();
      scrollTo(0, 0);
      if (current !== null && session.tokens[current]) refresh();
    }
    render();
  }
  addEventListener('hashchange', route);
  addEventListener('popstate', route);
  $('#backBtn').onclick = goHome;
  $('#lockBtn').onclick = () => {
    delete session.tokens[current];
    save('sessionStorage', 'santa-session', session);
    me = null;
    goHome();
    toast('Page locked');
  };

  // ---------- person actions ----------
  const login = (extra = {}) => api('login', { groupId: group.id, index: current, ...extra });
  const requirePin = (value) => {
    if (!/^\d{4}$/.test(value)) throw new Error('Enter exactly 4 digits.');
    return value;
  };

  onSubmit('#setPinForm', async (f, form) => {
    await login({ newPin: requirePin(f.pin.value) });
    form.reset();
    toast('PIN saved');
  });
  $('#skipPinBtn').onclick = () => run($('#setPinForm'), () => login());
  onSubmit('#unlockForm', async (f, form) => {
    await login({ pin: requirePin(f.pin.value) });
    form.reset();
  });

  $('#present').onclick = () => {
    const present = $('#present');
    if (present.classList.contains('opening')) return;
    present.classList.add('opening');
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const key = revealedKey;
    setTimeout(() => {
      present.classList.remove('opening');
      if (key !== revealedKey) return;
      revealed = true;
      render();
      if (!calm) burst();
    }, calm ? 0 : 450);
  };
  $('#hideMatch').onclick = () => { revealed = false; render(); };

  let wishId = null;            // reused on retry so a wish is never added twice
  onSubmit('#wishForm', async (f, form) => {
    const wish = { t: f.t.value.trim(), pr: f.pr.value.trim(), nt: f.nt.value.trim(), u: f.u.value.trim() };
    if (!wish.t) throw new Error('Give your wish a name.');
    wishId ||= Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    await api('addWish', { ...credentials(), wish: { ...wish, id: wishId } });
    wishId = null;
    form.reset();
    toast('Added to your wishlist');
  });

  onSubmit('#pinForm', async (f, form) => {
    await api('setPin', { ...credentials(), newPin: requirePin(f.pin.value) });
    form.reset();
    toast('PIN saved');
  });
  $('#removePinBtn').onclick = () => run($('#pinForm'), async () => {
    await api('setPin', { ...credentials(), newPin: '' });
    toast('PIN removed');
  });

  // ---------- setup ----------
  $$('.names').forEach((box) => {
    for (let i = 0; i < SIZE; i++) {
      const input = el('input', { name: `name${i}`, maxLength: 32, placeholder: `Participant ${i + 1}`, autocomplete: 'off' });
      input.setAttribute('aria-label', `Participant ${i + 1} name`);
      box.append(input);
    }
  });
  const readNames = (f) => {
    const names = Array.from({ length: SIZE }, (_, i) => f[`name${i}`].value.trim());
    const empty = names.findIndex((n) => !n);
    if (empty >= 0) { f[`name${empty}`].focus(); throw new Error(`Participant ${empty + 1} is empty.`); }
    if (new Set(names.map((n) => n.toLowerCase())).size !== SIZE) throw new Error('Each name must be different.');
    return names;
  };
  const countNames = () =>
    ($('#filled').textContent = `${$$('#setupForm .names input').filter((i) => i.value.trim()).length} of ${SIZE}`);
  $('#setupForm').addEventListener('input', countNames);
  $('#sampleBtn').onclick = () => {
    ['Alex', 'Sam', 'Jordan', 'Taylor', 'Casey', 'Morgan', 'Riley', 'Jamie', 'Quinn']
      .forEach((n, i) => ($('#setupForm').elements[`name${i}`].value = n));
    countNames();
  };

  // A link from the previous version (#g=...) can be carried over.
  function readOldLink() {
    try {
      const match = /^#g=([\w-]+)$/.exec(location.hash);
      if (!match) return null;
      const bytes = Uint8Array.from(atob(match[1].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const old = JSON.parse(new TextDecoder().decode(bytes));
      return old.m?.length === SIZE && old.a?.length === SIZE ? old : null;
    } catch { return null; }
  }
  const oldLink = readOldLink();
  if (oldLink) {
    const f = $('#setupForm').elements;
    f.budget.value = oldLink.b || '';
    f.date.value = oldLink.d || '';
    oldLink.m.forEach((m, i) => (f[`name${i}`].value = m.n || ''));
    $('#importBox').hidden = false;
    countNames();
  }

  onSubmit('#setupForm', async (f, form) => {
    const names = readNames(f);
    const password = f.password.value;
    if (password.length < 6) throw new Error('Choose an organiser password of at least 6 characters.');
    const imported = oldLink && $('#keepImport').checked ? { a: oldLink.a, members: oldLink.m } : undefined;
    await api('create', { names, password, budget: f.budget.value, date: f.date.value, imported });
    form.reset();
    history.replaceState(null, '', location.pathname);
    toast('Names drawn. Share the site link with your group.');
    scrollTo(0, 0);
  });

  // ---------- organiser ----------
  function fillOrganizer() {
    const f = $('#editForm').elements;
    f.budget.value = group.budget;
    f.date.value = group.date;
    group.members.forEach((m, i) => (f[`name${i}`].value = m.name));
    $('#resetPinForm').elements.index.replaceChildren(
      ...group.members.map((m, i) => el('option', { value: i, textContent: m.name })));
  }
  function closeOrganizer() {
    organizerPassword = '';
    $('#organizerPanel').hidden = true;
    $('#organizerTools').hidden = true;
    $('#organizerLogin').hidden = false;
    $('#organizerLogin').reset();
    $('#organizerBtn').hidden = false;
    $$('#organizerPanel .error').forEach((e) => (e.hidden = true));
  }
  $('#organizerBtn').onclick = () => {
    $('#organizerBtn').hidden = true;
    $('#organizerPanel').hidden = false;
    $('#organizerPanel').scrollIntoView({ block: 'start' });
  };
  $('#closeOrganizer').onclick = closeOrganizer;
  const admin = (action, extra = {}) => api(action, { groupId: group.id, password: organizerPassword, ...extra });

  onSubmit('#organizerLogin', async (f, form) => {
    const password = f.password.value;
    await api('checkOrganizer', { groupId: group.id, password });
    organizerPassword = password;
    fillOrganizer();
    form.hidden = true;
    form.reset();
    $('#organizerTools').hidden = false;
  });
  onSubmit('#editForm', async (f) => {
    await admin('saveDetails', { names: readNames(f), budget: f.budget.value, date: f.date.value });
    fillOrganizer();
    toast('Details saved for everyone');
  });
  onSubmit('#resetPinForm', async (f) => {
    const index = Number(f.index.value);
    await admin('resetPin', { index });
    toast(`PIN reset for ${group.members[index].name}`);
  });

  // Destructive buttons need a second tap.
  function confirmTwice(button, task) {
    const label = button.textContent;
    let timer;
    const disarm = () => { button.classList.remove('armed'); button.textContent = label; };
    button.onclick = () => {
      clearTimeout(timer);
      if (!button.classList.contains('armed')) {
        button.classList.add('armed');
        button.textContent = button.dataset.confirm;
        timer = setTimeout(disarm, 4000);
        return;
      }
      disarm();
      run(button, task);
    };
  }
  confirmTwice($('#redrawBtn'), async () => {
    await admin('redraw');
    toast('New names drawn. Everyone should check their match.');
  });
  confirmTwice($('#deleteBtn'), async () => {
    await admin('deleteGroup');
    closeOrganizer();
    toast('Exchange erased');
  });

  $('#shareBtn').onclick = async () => {
    const url = location.origin + location.pathname;
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied. Paste it in your group chat.');
    } catch {
      prompt('Copy this link:', url);
    }
  };

  // ---------- festive extras ----------
  function countdown() {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let xmas = new Date(now.getFullYear(), 11, 25);
    if (today > xmas) xmas = new Date(now.getFullYear() + 1, 11, 25);
    const days = Math.round((xmas - today) / 86400000);
    $('#countdown').textContent = days === 0 ? 'Merry Christmas!' : `${days} ${days === 1 ? 'sleep' : 'sleeps'} until Christmas`;
  }
  countdown();
  setInterval(countdown, 60000);

  const colours = ['#ff4d4d', '#ffd24a', '#45e08a', '#55b8ff'];
  $('#lights').append(...Array.from({ length: 48 }, (_, i) => {
    const bulb = el('span');
    bulb.style.setProperty('--c', colours[i % 4]);
    bulb.style.setProperty('--d', `${(i % 4) * 0.6}s`);
    return bulb;
  }));

  const canvas = $('#snow');
  const ctx = canvas.getContext('2d');
  const flake = (anywhere) => ({
    x: Math.random() * innerWidth,
    y: anywhere ? Math.random() * innerHeight : -10,
    r: 1 + Math.random() * 2.6,
    v: 0.25 + Math.random() * 0.8,
    p: Math.random() * 6.28,
  });
  const flakes = Array.from({ length: Math.min(110, Math.round(innerWidth / 8)) }, () => flake(true));
  let confetti = [];
  let snowing = load('localStorage', 'santa-snow', !matchMedia('(prefers-reduced-motion: reduce)').matches);
  let frame = 0;

  function resize() {
    const d = Math.min(devicePixelRatio || 1, 2);
    canvas.width = innerWidth * d;
    canvas.height = innerHeight * d;
    ctx.setTransform(d, 0, 0, d, 0, 0);
  }
  function tick() {
    frame = 0;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    if (snowing) {
      ctx.fillStyle = 'rgba(255,255,255,.75)';
      flakes.forEach((f, i) => {
        f.y += f.v;
        f.p += 0.01;
        f.x += Math.sin(f.p) * 0.35;
        if (f.y > innerHeight + 5) flakes[i] = flake(false);
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, 6.28);
        ctx.fill();
      });
    }
    confetti = confetti.filter((c) => c.life-- > 0);
    confetti.forEach((c) => {
      c.vy += 0.15;
      c.x += c.vx;
      c.y += c.vy;
      ctx.fillStyle = c.colour;
      ctx.fillRect(c.x, c.y, 6, 9);
    });
    if (snowing || confetti.length) frame = requestAnimationFrame(tick);
    else ctx.clearRect(0, 0, innerWidth, innerHeight);
  }
  const start = () => { if (!frame) frame = requestAnimationFrame(tick); };
  function burst() {
    for (let i = 0; i < 90; i++) {
      confetti.push({ x: innerWidth / 2, y: innerHeight * 0.4, vx: (Math.random() - 0.5) * 11, vy: -Math.random() * 9, colour: colours[i % 4], life: 90 });
    }
    start();
  }
  const labelSnow = () => ($('#snowBtn').textContent = snowing ? 'Stop the snow' : 'Let it snow');
  $('#snowBtn').onclick = () => { snowing = !snowing; save('localStorage', 'santa-snow', snowing); labelSnow(); start(); };
  addEventListener('resize', resize);
  resize();
  labelSnow();
  start();

  route();
  refresh();
})();
