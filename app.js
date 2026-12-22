// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
/* Win Station renderer: PS5-style navigation with keyboard, mouse and gamepad */
const $ = (s, r = document) => r.querySelector(s);
const el = (t, c, h) => { const e = document.createElement(t); if (c) e.className = c; if (h != null) e.innerHTML = h; return e; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hue = s => { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; };
const initials = s => s.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const focusables = r => [...r.querySelectorAll('[data-focus]')];
const fmtTime = s => s < 60 ? 'Under a minute' : s < 3600 ? Math.round(s / 60) + ' min' : (s / 3600).toFixed(1) + ' h';
const VIEWS = ['library', 'store', 'downloads', 'settings'];

// ---- greeting (the name is asked on first launch and can be changed in Settings; edit the lines here) ----
const MESSAGE_INTERVAL_MS = 5 * 60 * 1000; // a new line every 5 minutes
const MESSAGES = [
  'What are we playing today?',
  'Ready for another round?',
  'Your next adventure is one click away.',
  'Pick up where you left off.',
  'Time to level up.',
  'Good games are waiting for you.',
  'Feeling lucky? Try something new tonight.',
  'The backlog will not clear itself.',
  'One more game, then bed. Probably.',
  "Let's make some memories.",
  'Grab a snack, it is game time.',
  'Who is ready to win?',
  'Your library missed you.',
  'Press start whenever you are.',
];

// ---- performance overlay / FPS limiter settings ----
const POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const POS_LABEL = { 'top-left': 'Top left', 'top-right': 'Top right', 'bottom-left': 'Bottom left', 'bottom-right': 'Bottom right' };
const FPS_STEPS = [0, 30, 60, 90, 120, 144, 165, 240];
const SHORTCUTS = ['Control+Alt+W', 'Control+Shift+Space', 'Control+Alt+Home', 'Control+Shift+F9', 'Control+Alt+F12'];
const keyLabel = s => String(s).replace('Control', 'Ctrl');
let settings = { overlay: false, overlayPos: 'top-left', fpsLimit: 0, startup: true, shortcut: 'Control+Alt+W', padSummon: true, hideOnLaunch: true };

let gameBarOn = null;
async function refreshGameBar() {
  try {
    const v = await api.gameBar();
    if (v !== gameBarOn) {
      gameBarOn = v;
      if (view === 'settings' && !overlayOpen) { renderSettings(); refocus(); }
    }
  } catch {}
}

async function refreshPadNote() {
  const el = $('#padNote');
  if (!el) return;
  try {
    const s = await api.controllerStatus();
    const x = s.xinput === 'ok' ? 'Xbox button ready' : s.xinput === 'fail' ? 'Xbox button unavailable' : 'Xbox button starting…';
    const h = s.hid === 'ok' ? `PlayStation button ready (${s.devices} controller${s.devices === 1 ? '' : 's'} found)` : s.hid === 'fail' ? 'PlayStation button unavailable' : 'PlayStation button starting…';
    el.textContent = `Controller buttons: ${x} • ${h}. If the Xbox Game Bar or Steam also reacts to the button, turn that off (see the README).`;
  } catch {}
}

// ---- pop-up animation ----
let enterT;
function playEnter() {
  window.focus();
  const b = document.body;
  b.classList.remove('leave', 'enter');
  void b.offsetWidth; // restart the CSS animations
  b.classList.add('enter');
  clearTimeout(enterT);
  enterT = setTimeout(() => b.classList.remove('enter'), 1500);
}

let view = 'library';
let library = { games: [], folders: [] };
let store = null, results = null, lastQuery = '';
let overlayOpen = false, rows = [], pos = { r: 0, c: 0 }, saved = null;
let bgUrl = '', bgSide = 'A';

// ---------- small UI helpers ----------
let toastT;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3200);
}
function tickClock() { $('#clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }

let msgIdx = 0;
function updateGreetingName() {
  const n = settings && settings.userName;
  $('#greetName').textContent = n ? `Hello, ${n}` : 'Hello there';
}
function startGreeting() {
  updateGreetingName();
  $('#greetMsg').textContent = MESSAGES[msgIdx];
  setInterval(() => {
    msgIdx = (msgIdx + 1) % MESSAGES.length;
    const m = $('#greetMsg');
    m.classList.add('swap');
    setTimeout(() => { m.textContent = MESSAGES[msgIdx]; m.classList.remove('swap'); }, 400);
  }, MESSAGE_INTERVAL_MS);
}

function setBg(urls) {
  urls = [].concat(urls).filter(Boolean);
  const key = urls[0] || '';
  if (!key || key === bgUrl) return;
  bgUrl = key;
  (function tryNext(i) {
    if (i >= urls.length) return;
    const im = new Image();
    im.onload = () => {
      if (bgUrl !== key) return;
      const next = bgSide === 'A' ? 'B' : 'A';
      $('#bg' + next).style.backgroundImage = `url("${urls[i]}")`;
      $('#bg' + next).classList.add('on');
      $('#bg' + bgSide).classList.remove('on');
      bgSide = next;
    };
    im.onerror = () => tryNext(i + 1);
    im.src = urls[i];
  })(0);
}

// ---- input device detection and button glyphs ----
let device = 'kb'; // 'kb' (keyboard + mouse) | 'xbox' | 'ps'
const GLYPHS = {
  kb:   { select: ['Enter'], back: ['Esc'], options: ['O'], search: ['/'], tabs: ['Q', 'E'], fullscreen: ['F11'], overlay: ['Ctrl', 'Shift', 'F10'] },
  xbox: { select: ['A'], back: ['B'], options: ['Y'], search: ['Y'], tabs: ['LB', 'RB'] },
  ps:   { select: ['✕'], back: ['○'], options: ['△'], search: ['△'], tabs: ['L1', 'R1'] },
};
const HINTS = {
  library: [['select', 'Play'], ['options', 'Options'], ['tabs', 'Switch tab'], ['back', 'Hide'], ['fullscreen', 'Fullscreen'], ['overlay', 'Overlay']],
  store: [['select', 'Details'], ['search', 'Search'], ['back', 'Back'], ['tabs', 'Switch tab']],
  downloads: [['select', 'Select'], ['back', 'Back'], ['tabs', 'Switch tab']],
  settings: [['select', 'Select'], ['back', 'Back'], ['tabs', 'Switch tab']],
};
const OVERLAY_HINTS = [['select', 'Select'], ['back', 'Close']];

function glyph(action) {
  const keys = GLYPHS[device][action];
  if (!keys) return '';
  if (device === 'kb') return keys.map(k => `<kbd>${esc(k)}</kbd>`).join('');
  return keys.map(k => `<i class="pad ${device} g-${action}${action === 'tabs' ? ' pill' : ''}">${esc(k)}</i>`).join('');
}
function renderHints() {
  const list = overlayOpen ? OVERLAY_HINTS : HINTS[view];
  $('#hints').innerHTML = list.filter(([act]) => GLYPHS[device][act])
    .map(([act, label]) => `<span>${glyph(act)}<em>${esc(label)}</em></span>`).join('');
}
function setDevice(d) { if (d !== device) { device = d; renderHints(); } }
function padKind(id) {
  const s = String(id).toLowerCase();
  return (s.includes('054c') || /dualsense|dualshock|wireless controller|playstation|ps4|ps5/.test(s)) ? 'ps' : 'xbox';
}

// ---------- focus engine ----------
function collectRows() {
  if (overlayOpen) rows = [...$('#overlay').querySelectorAll('.row')];
  else rows = [$('#topnav'), ...document.querySelectorAll('#view-' + view + ' .row')].filter(r => r.querySelector('[data-focus]'));
}
function current() { const r = rows[pos.r]; return r ? focusables(r)[pos.c] : null; }

function setFocus(r, c) {
  collectRows();
  if (!rows.length) return;
  r = Math.max(0, Math.min(r, rows.length - 1));
  const f = focusables(rows[r]);
  if (!f.length) return;
  c = Math.max(0, Math.min(c, f.length - 1));
  document.querySelectorAll('.focused').forEach(e => e.classList.remove('focused'));
  const e = f[c];
  e.classList.add('focused');
  pos = { r, c };
  if (e.tagName === 'INPUT') e.focus();
  else if (document.activeElement && document.activeElement.tagName === 'INPUT') document.activeElement.blur();
  e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
  onFocus(e);
}
const refocus = () => setFocus(pos.r, pos.c);

function move(dx, dy) {
  collectRows();
  if (!rows.length) return;
  if (dx) setFocus(pos.r, pos.c + dx);
  if (dy) {
    const nr = Math.max(0, Math.min(pos.r + dy, rows.length - 1));
    if (nr === pos.r) return;
    let c = pos.c;
    if (!overlayOpen && nr === 0) c = VIEWS.indexOf(view);
    else if (!overlayOpen && pos.r === 0) c = 0;
    setFocus(nr, c);
  }
}

function onFocus(e) {
  if (overlayOpen) return;
  if (e.dataset.view) return;
  const d = e._data;
  if (!d) return;
  if (e.dataset.kind === 'game') showInfo(d);
  else if (e.dataset.kind === 'store') setBg([d.art]);
}

// ---------- views ----------
function switchView(v) {
  view = v;
  for (const name of VIEWS) $('#view-' + name).hidden = name !== v;
  document.querySelectorAll('#topnav button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  renderHints();
  if (v === 'library') renderLibrary();
  if (v === 'store') loadStore();
  if (v === 'downloads') loadDownloads();
  if (v === 'settings') renderSettings();
  collectRows();
  setFocus((v === 'store' || v === 'downloads') && rows.length > 2 ? 2 : 1, 0);
}
function cycleView(d) { switchView(VIEWS[(VIEWS.indexOf(view) + d + VIEWS.length) % VIEWS.length]); }

// ---------- library ----------
function gameTile(g) {
  const t = el('button', 'tile');
  t.setAttribute('data-focus', '');
  t.dataset.kind = 'game';
  t.innerHTML = `<div class="cover" style="--h:${hue(g.name)}"><span class="ini">${esc(initials(g.name))}</span>${g.art ? `<img loading="lazy" src="${esc(g.art)}" alt="">` : ''}</div><div class="cap">${esc(g.name)}</div>`;
  const img = t.querySelector('img');
  if (img) img.onerror = () => { if (g.artAlt && img.src !== g.artAlt) img.src = g.artAlt; else img.remove(); };
  t.onclick = () => launch(g);
  t._data = g;
  return t;
}
function renderLibrary() {
  const row = $('#libRow');
  row.innerHTML = '';
  library.games.forEach((g, i) => { const t = gameTile(g); t.style.setProperty('--i', Math.min(i, 10)); row.append(t); });
  const has = library.games.length > 0;
  $('#libEmpty').hidden = has;
  $('#libEmpty').textContent = 'No games found yet. Open Settings to add a game folder, or install games through Steam, Epic or GOG.';
  $('#libInfo').hidden = !has;
}
function showInfo(g) {
  $('#giTitle').textContent = g.name;
  $('#giMeta').textContent = [g.source, g.seconds ? fmtTime(g.seconds) + ' played' : '', g.last ? 'Last played ' + new Date(g.last).toLocaleDateString() : '', g.fpsOn ? (g.fpsVal ? 'FPS limit ' + g.fpsVal : 'No FPS limit') : '']
    .filter(Boolean).join('   •   ');
  setBg([g.hero, g.artAlt, g.art]);
}
async function launch(g) {
  const ok = await api.launch(g.id);
  toast(ok ? `Launching ${g.name}…` : `Couldn't launch ${g.name}`);
}
const fpsText = n => (n == null ? 'not set' : n ? n + ' FPS' : 'no limit');

// Dropdown-style list of presets plus a custom number box.
function pickFps(title, cur, onPick) {
  const presets = [0, 30, 60, 75, 90, 120, 144, 165, 240];
  const list = presets.map(n => ({ label: `${n === cur ? '✓  ' : ''}${n ? n + ' FPS' : 'No limit'}`, run: () => onPick(n) }));
  if (cur && !presets.includes(cur)) list.push({ label: `✓  ${cur} FPS (custom)`, run: () => {} });
  list.push({ label: '✎  Custom number…', run: () => customFpsFor(title, cur, onPick) });
  list.push({ label: 'Close', run: () => {} });
  openOverlay(title, 'Uses RTSS. Applied each time you launch this game from Win Station.', null, list);
}
function customFpsFor(title, cur, onPick) {
  const apply = v => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 10 || n > 1000) { toast('Enter a number from 10 to 1000.'); return; }
    onPick(n);
  };
  openOverlay(title, 'Type a number from 10 to 1000, then press Enter.', null, [
    { label: 'Apply', run: () => apply($('#ovInput') ? $('#ovInput').value : '') },
    { label: 'Cancel', run: () => {} },
  ], { min: 10, max: 1000, value: cur || '', placeholder: 'For example 100', submit: apply });
}
async function saveGameFps(g, patch, msg) {
  await api.setGameFps(g.id, patch);
  library = await api.library();
  renderLibrary(); refocus();
  toast(msg);
}
function profilePicker(g) {
  pickFps(`${g.name}: profile FPS`, g.fpsVal, n => saveGameFps(g, { fps: n, on: true }, `${g.name}: saved profile ${fpsText(n)}`));
}
function fpsModePicker(g) {
  const global = settings.fpsLimit ? settings.fpsLimit + ' FPS' : 'no limit';
  openOverlay(`${g.name}: FPS limit mode`, 'Applied each time you launch this game from Win Station.', null, [
    { label: `${g.fpsOn ? '' : '✓  '}Global limiter (${global})`, run: () => saveGameFps(g, { on: false }, `${g.name}: using the global limiter`) },
    { label: `${g.fpsOn ? '✓  ' : ''}Saved profile (${fpsText(g.fpsVal)})`, run: () => (g.fpsVal == null ? profilePicker(g) : saveGameFps(g, { on: true }, `${g.name}: using its saved profile`)) },
    { label: 'Close', run: () => {} },
  ]);
}

function gameOptions(g) {
  const b = [{ label: '▶  Play', run: () => launch(g) }];
  b.push({ label: `⏱  FPS limit mode: ${g.fpsOn ? 'Saved profile' : 'Global limiter'}`, run: () => fpsModePicker(g) });
  b.push({ label: `✎  Profile FPS: ${fpsText(g.fpsVal)}`, run: () => profilePicker(g) });
  if (g.dir || g.exe) b.push({ label: 'Show in folder', run: () => api.showFolder(g.id) });
  b.push({
    label: 'Remove from library', run: async () => {
      await api.hide(g.id);
      library = await api.library();
      renderLibrary();
      setFocus(1, Math.min(pos.c, library.games.length - 1));
    },
  });
  b.push({ label: 'Close', run: () => {} });
  openOverlay(g.name, [g.source, g.seconds ? fmtTime(g.seconds) + ' played' : ''].filter(Boolean).join(' • '), g.artAlt || g.art, b);
}

// ---------- store ----------
function storeTile(i) {
  const t = el('button', 'tile wide');
  t.setAttribute('data-focus', '');
  t.dataset.kind = 'store';
  t.innerHTML = `<div class="cover" style="--h:${hue(i.name)}"><span class="ini">${esc(initials(i.name))}</span>${i.art ? `<img loading="lazy" src="${esc(i.art)}" alt="">` : ''}${i.discount ? `<span class="badge">-${i.discount}%</span>` : ''}</div><div class="cap always"><b>${esc(i.name)}</b><span>${esc(i.source)}${i.price ? ' • ' + esc(i.price) : ''}</span></div>`;
  const img = t.querySelector('img');
  if (img) img.onerror = () => img.remove();
  t.onclick = () => storeOptions(i);
  t._data = i;
  return t;
}
async function loadStore() {
  if (store) { renderStore(); return; }
  $('#storeStatus').textContent = 'Loading…';
  renderStore();
  try { store = await api.storeFeatured(); } catch { store = { error: true }; }
  $('#storeStatus').textContent = '';
  renderStore();
  if (view === 'store' && !overlayOpen && document.activeElement !== $('#q')) setFocus(pos.r <= 1 ? 2 : pos.r, pos.c);
}
function renderStore() {
  const wrap = $('#storeSections');
  wrap.innerHTML = '';
  if (!store && !results) { wrap.append(el('div', 'msg', 'Loading the store…')); return; }
  const sections = results
    ? [[`Results for “${lastQuery}”`, results]]
    : [['Free on Epic Games right now', store.free], ['Specials', store.specials], ['Top sellers', store.top], ['New releases', store.fresh], ['Coming soon', store.soon]];
  let any = false;
  for (const [title, items] of sections) {
    if (!items || !items.length) continue;
    any = true;
    const row = el('div', 'row tiles');
    items.forEach(i => row.append(storeTile(i)));
    wrap.append(el('h3', null, esc(title)), row);
  }
  if (!any) wrap.append(el('div', 'msg', results ? 'No results found.' : (store?.error ? 'Couldn’t reach the store. Check your internet connection.' : 'Nothing to show right now.')));
}
async function doSearch() {
  const q = $('#q').value.trim();
  lastQuery = q;
  if (!q) { results = null; renderStore(); return; }
  $('#storeStatus').textContent = 'Searching…';
  try { results = await api.storeSearch(q); } catch { results = []; toast('Search failed. Check your connection.'); }
  $('#storeStatus').textContent = '';
  renderStore();
  collectRows();
  setFocus(rows.length > 2 ? 2 : 1, 0);
}
function storeOptions(i) {
  const b = [];
  if (i.source === 'Steam') {
    b.push({ label: 'Open in Steam', run: () => api.open('steam://store/' + i.appid) });
    b.push({ label: 'Install with Steam (if owned or free)', run: () => api.open('steam://install/' + i.appid) });
    b.push({ label: 'Open store page in browser', run: () => api.open('https://store.steampowered.com/app/' + i.appid) });
  } else {
    b.push({ label: 'Open in Epic Games Store', run: () => api.open(i.url) });
  }
  b.push({ label: 'Close', run: () => {} });
  openOverlay(i.name, [i.source, i.price].filter(Boolean).join(' • '), i.art, b);
}

// ---------- downloads ----------
let dls = [], dlDirPath = '', dlSig = '';
const dlPrev = {};
const fmtBytes = n => {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(4, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
};
const fmtEta = s => (s < 60 ? Math.ceil(s) + ' s' : s < 3600 ? Math.ceil(s / 60) + ' min' : (s / 3600).toFixed(1) + ' h');
function inputEnter(t) {
  if (t.id === 'ovInput') submitOverlayInput();
  else if (t.id === 'dlUrl') addDownload();
  else doSearch();
}
function dlLine(d) {
  const pct = d.total ? Math.min(100, Math.floor(d.received * 100 / d.total)) : 0;
  switch (d.status) {
    case 'queued': return 'Starting…';
    case 'downloading': {
      const eta = d.speed && d.total ? ' • ' + fmtEta((d.total - d.received) / d.speed) + ' left' : '';
      return `${fmtBytes(d.received)}${d.total ? ' / ' + fmtBytes(d.total) + ' (' + pct + '%)' : ''} • ${fmtBytes(d.speed)}/s${eta}`;
    }
    case 'paused': return `Paused • ${fmtBytes(d.received)}${d.total ? ' / ' + fmtBytes(d.total) : ''}`;
    case 'done': return `Downloaded • ${fmtBytes(d.received)}`;
    case 'extracting': return 'Extracting…';
    case 'extracted': return 'Extracted to ' + d.extractedTo;
    default: return d.error || 'Failed';
  }
}
const dlPct = d => (['done', 'extracting', 'extracted'].includes(d.status) ? 100 : d.total ? Math.min(100, d.received * 100 / d.total) : 0);

function confirmRun(d) {
  openOverlay(`Run ${d.name}?`, 'Only run programs you trust. Windows may ask for permission.', null, [
    { label: 'Run it', run: async () => { const err = await api.dlRun(d.id); if (err) toast(err); } },
    { label: 'Cancel', run: () => {} },
  ]);
}
function renderDownloads(force) {
  const list = $('#dlList');
  if (!list) return;
  $('#dlDirNote').textContent = 'Saving to: ' + dlDirPath;
  const sig = dls.map(d => d.id + ':' + d.status).join('|');
  if (!force && sig === dlSig) { // same items and states: only refresh the progress text and bars
    for (const d of dls) {
      const root = document.querySelector(`[data-dl="${d.id}"]`);
      if (!root) continue;
      root.querySelector('.dlstat').textContent = dlLine(d);
      root.querySelector('.dlbar i').style.width = dlPct(d) + '%';
    }
    return;
  }
  dlSig = sig;
  list.innerHTML = '';
  if (!dls.length) { list.append(el('div', 'msg', 'No downloads yet. Paste a link above.')); return; }
  for (const d of dls) {
    const item = el('div', 'dlitem');
    item.dataset.dl = d.id;
    item.append(el('div', 'dlhead', `<b>${esc(d.name)}</b>`), el('div', 'dlstat', esc(dlLine(d))), el('div', 'dlbar', `<i style="width:${dlPct(d)}%"></i>`));
    const btns = [];
    const B = (label, fn) => { const b = el('button', 'btn small', esc(label)); b.setAttribute('data-focus', ''); b.onclick = fn; btns.push(b); };
    const remove = del => () => api.dlRemove(d.id, del);
    if (d.status === 'downloading') { B('Pause', () => api.dlPause(d.id)); B('Cancel', remove(true)); }
    else if (d.status === 'paused') { B('Resume', () => api.dlResume(d.id)); B('Cancel', remove(true)); }
    else if (d.status === 'error') { B('Retry', () => api.dlResume(d.id)); B('Remove', remove(true)); }
    else if (d.status === 'done') {
      B('Open folder', () => api.dlOpen(d.id));
      if (d.archive) B('Extract', async () => { const r = await api.dlExtract(d.id); if (!r.ok) toast(r.error); });
      if (/\.(exe|msi)$/i.test(d.name)) B('Run installer…', () => confirmRun(d));
      B('Remove from list', remove(false));
    } else if (d.status === 'extracted') {
      B('Open folder', () => api.dlOpen(d.id, 'extracted'));
      B('Add to library', async () => {
        const r = await api.dlAddToLibrary(d.id);
        if (r) { library = r; renderLibrary(); toast(`Library updated: ${library.games.length} games`); }
      });
      B('Delete archive', () => api.dlDeleteFile(d.id));
      B('Remove from list', remove(false));
    }
    if (btns.length) { const row = el('div', 'row list dlbtns'); btns.forEach(b => row.append(b)); item.append(row); }
    list.append(item);
  }
  if (view === 'downloads' && !overlayOpen && document.activeElement.tagName !== 'INPUT') refocus();
}
function onDownloadsUpdate(list) {
  for (const d of list) {
    const was = dlPrev[d.id];
    if (was && was !== d.status) {
      if (d.status === 'done') toast(`Downloaded ${d.name}`);
      else if (d.status === 'extracted') toast(`Extracted ${d.name}`);
      else if (d.status === 'error' && was === 'downloading') toast(`Download failed: ${d.name}`);
    }
    dlPrev[d.id] = d.status;
  }
  dls = list;
  if (view === 'downloads') renderDownloads();
}
async function loadDownloads() {
  try {
    const r = await api.dlList();
    dls = r.items; dlDirPath = r.dir;
    dls.forEach(d => { dlPrev[d.id] = d.status; });
  } catch {}
  renderDownloads(true);
}
async function addDownload() {
  const inp = $('#dlUrl');
  const url = inp.value.trim();
  if (!url) { toast('Paste a download link first.'); return; }
  const r = await api.dlAdd(url);
  if (r.ok) { inp.value = ''; toast('Download started.'); } else toast(r.error);
}
function initDownloads() {
  $('#dlAdd').onclick = addDownload;
  $('#dlDir').onclick = async () => { dlDirPath = await api.dlChooseDir(); renderDownloads(true); toast('New downloads will be saved there.'); };
  api.onDownloads(onDownloadsUpdate);
  loadDownloads();
}

// ---------- settings ----------
function renderSettings() {
  const w = $('#settingsList');
  w.innerHTML = '';
  refreshPadNote();
  refreshGameBar();
  $('#sysNote').textContent = 'The FPS meter and FPS limiter use RTSS (RivaTuner Statistics Server), which must be installed and running. CPU temperature needs LibreHardwareMonitor running in the background.';
  const mk = (label, fn) => {
    const r = el('div', 'row list');
    const b = el('button', 'btn wideBtn', esc(label));
    b.setAttribute('data-focus', '');
    b.onclick = fn;
    r.append(b); w.append(r);
  };
  const updated = (msg) => { renderLibrary(); renderSettings(); refocus(); if (msg) toast(msg); };
  mk('＋  Add a game folder…', async () => { const r = await api.addFolder(); if (r) { library = r; updated(`Library updated: ${library.games.length} games`); } });
  mk('＋  Add a single game (.exe)…', async () => { const r = await api.addExe(); if (r) { library = r; updated(`Library updated: ${library.games.length} games`); } });
  mk('⟳  Rescan library', async () => { toast('Scanning…'); library = await api.scan(); updated(`Found ${library.games.length} games`); });
  const upd = async patch => {
    const r = await api.setSettings(patch);
    settings = r.settings;
    renderSettings(); refocus();
    if (r.result && !r.result.ok) toast(r.result.error);
    else if ('fpsLimit' in patch) toast(patch.fpsLimit ? `FPS limit set to ${patch.fpsLimit}. Restart the game to apply it.` : 'FPS limit turned off. Restart the game to apply it.');
  };
  mk(`👤  Your name: ${settings.userName || 'not set'}`, () => askName(false));
  mk(`📊  Performance overlay: ${settings.overlay ? 'On' : 'Off'}  (Ctrl+Shift+F10)`, () => upd({ overlay: !settings.overlay }));
  mk(`⌖  Overlay position: ${POS_LABEL[settings.overlayPos]}`, () => upd({ overlayPos: POSITIONS[(POSITIONS.indexOf(settings.overlayPos) + 1) % POSITIONS.length] }));
  const applyFps = v => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < 10 || n > 1000) { toast('Enter a number from 10 to 1000.'); return; }
    upd({ fpsLimit: n });
  };
  const customFps = () => openOverlay('Custom FPS limit', 'Type a number from 10 to 1000, then press Enter.', null, [
    { label: 'Apply', run: () => applyFps($('#ovInput') ? $('#ovInput').value : '') },
    { label: 'Cancel', run: () => {} },
  ], { min: 10, max: 1000, value: settings.fpsLimit || '', placeholder: 'For example 100', submit: applyFps });
  const fpsPicker = () => {
    const cur = settings.fpsLimit;
    const presets = [0, 30, 60, 75, 90, 120, 144, 165, 240];
    const list = presets.map(n => ({ label: `${n === cur ? '✓  ' : ''}${n ? n + ' FPS' : 'Off (no limit)'}`, run: () => upd({ fpsLimit: n }) }));
    if (cur && !presets.includes(cur)) list.push({ label: `✓  ${cur} FPS (custom)`, run: () => {} });
    list.push({ label: '✎  Custom number…', run: customFps });
    list.push({ label: 'Close', run: () => {} });
    openOverlay('FPS limit', 'Uses RTSS. Restart the game after changing it.', null, list);
  };
  mk(`⏱  FPS limit (RTSS): ${settings.fpsLimit ? settings.fpsLimit + ' FPS' : 'Off'}`, fpsPicker);
  mk('🔓  Allow FPS limit changes without admin prompts…', async () => {
    const r = await api.unlockRtss();
    toast(r.ok ? 'Done. FPS limits now change without a prompt.' : r.error);
  });
  mk(`🚀  Start with Windows: ${settings.startup ? 'On' : 'Off'}`, () => upd({ startup: !settings.startup }));
  mk(`⌨  Open Win Station shortcut: ${keyLabel(settings.shortcut)}`, () => upd({ shortcut: SHORTCUTS[(SHORTCUTS.indexOf(settings.shortcut) + 1) % SHORTCUTS.length] }));
  mk(`🎮  Controller button opens Win Station: ${settings.padSummon ? 'On' : 'Off'}`, () => upd({ padSummon: !settings.padSummon }));
  mk(`🎮  Xbox button also opens Windows Game Bar: ${gameBarOn === null ? '…' : gameBarOn ? 'On' : 'Off'}`, async () => {
    gameBarOn = await api.setGameBar(!gameBarOn);
    renderSettings(); refocus();
    toast(gameBarOn ? 'The Xbox button opens Game Bar again.' : 'The Xbox button no longer opens Game Bar, so Win Station keeps the focus.');
  });
  mk(`▶  Hide after launching a game: ${settings.hideOnLaunch ? 'On' : 'Off'}`, () => upd({ hideOnLaunch: !settings.hideOnLaunch }));
  mk('▾  Hide to tray', () => api.hideWindow());
  mk('⛶  Toggle fullscreen (F11)', () => api.fullscreen());
  mk('⏻  Quit Win Station', () => api.quit());
  library.folders.forEach(f => {
    const r = el('div', 'row list');
    const lab = el('div', 'folder', '📁  ' + esc(f));
    const b = el('button', 'btn small', 'Remove');
    b.setAttribute('data-focus', '');
    b.onclick = async () => { library = await api.removeFolder(f); updated('Folder removed'); };
    r.append(lab, b); w.append(r);
  });
}

// ---------- your name ----------
async function saveName(v) {
  const name = String(v || '').trim();
  if (!name) { toast('Type a name first.'); return; }
  const r = await api.setSettings({ userName: name, nameAsked: true });
  settings = r.settings;
  updateGreetingName();
  if (view === 'settings') { renderSettings(); }
  toast(`Nice to meet you, ${settings.userName}!`);
}
function askName(first) {
  openOverlay(first ? 'Welcome to Win Station' : 'Change your name',
    first ? 'What should we call you? Type your name and press Enter. You can change it later in Settings. (No keyboard? Press Win + Ctrl + O for the on-screen keyboard.)'
          : 'Type the name Win Station should greet you with, then press Enter.',
    null, [
      { label: 'Save', run: () => saveName($('#ovInput') ? $('#ovInput').value : '') },
      { label: first ? 'Skip for now' : 'Cancel', run: () => {} },
    ], { type: 'text', maxLength: 30, value: first ? '' : (settings.userName || ''), placeholder: 'Your name', submit: saveName });
}
// Asked once, the first time Win Station is actually on screen (not when it starts hidden at sign-in).
function maybeAskName() {
  if (settings.nameAsked || settings.userName || overlayOpen) return;
  api.setSettings({ nameAsked: true }).then(r => { settings = r.settings; });
  settings.nameAsked = true;
  askName(true);
}

// ---------- overlay ----------
let ovSubmit = null;
function submitOverlayInput() {
  const f = ovSubmit;
  const inp = $('#ovInput');
  const v = inp ? inp.value : '';
  if (f) { closeOverlay(); f(v); }
}
function openOverlay(title, sub, img, buttons, input) {
  ovSubmit = input ? input.submit : null;
  saved = { ...pos };
  const o = $('#overlay');
  o.innerHTML = '';
  const card = el('div', 'card');
  if (img) card.append(el('div', 'pic', `<img src="${esc(img)}" alt="" onerror="this.remove()">`));
  card.append(el('h2', null, esc(title)));
  if (sub) card.append(el('p', null, esc(sub)));
  if (input) {
    const irow = el('div', 'row');
    const inp = el('input', 'fpsin');
    inp.id = 'ovInput';
    inp.type = input.type || 'number';
    if (inp.type === 'number') { inp.min = input.min; inp.max = input.max; }
    else { inp.maxLength = input.maxLength || 30; inp.autocomplete = 'off'; inp.spellcheck = false; inp.style.width = '100%'; }
    inp.value = input.value ?? '';
    inp.placeholder = input.placeholder || '';
    inp.setAttribute('data-focus', '');
    irow.append(inp);
    card.append(irow);
  }
  buttons.forEach(b => {
    const row = el('div', 'row');
    const x = el('button', 'btn', esc(b.label));
    x.setAttribute('data-focus', '');
    x.onclick = () => { closeOverlay(); b.run(); };
    row.append(x); card.append(row);
  });
  o.append(card);
  overlayOpen = true;
  o.hidden = false;
  renderHints();
  setFocus(0, 0);
}
function closeOverlay() {
  if (!overlayOpen) return;
  overlayOpen = false;
  $('#overlay').hidden = true;
  renderHints();
  setFocus(saved ? saved.r : 1, saved ? saved.c : 0);
}

// ---------- input ----------
function back(canHide) {
  if (overlayOpen) closeOverlay();
  else if (view !== 'library') switchView('library');
  else if (canHide) api.hideWindow();
}
function press(a) {
  const e = current();
  switch (a) {
    case 'enter':
      if (!e) break;
      if (e.tagName === 'INPUT') inputEnter(e);
      else if (e.dataset.view) switchView(e.dataset.view);
      else e.click();
      break;
    case 'back': back(true); break;
    case 'backNoHide': back(false); break;
    case 'options':
      if (!overlayOpen && view === 'library' && e && e.dataset.kind === 'game') gameOptions(e._data);
      break;
    case 'search':
      if (overlayOpen) break;
      if (view !== 'store') switchView('store');
      setFocus(1, 0);
      break;
    case 'prev': if (!overlayOpen) cycleView(-1); break;
    case 'next': if (!overlayOpen) cycleView(1); break;
  }
}

addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT') {
    if (e.key === 'Enter') { inputEnter(e.target); e.preventDefault(); }
    else if (e.key === 'ArrowDown') { move(0, 1); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { move(0, -1); e.preventDefault(); }
    else if (e.key === 'Escape') { back(); if (view === 'store') { $('#q').blur(); } e.preventDefault(); }
    return;
  }
  const map = {
    ArrowLeft: () => move(-1, 0), ArrowRight: () => move(1, 0), ArrowUp: () => move(0, -1), ArrowDown: () => move(0, 1),
    Enter: () => press('enter'), ' ': () => press('enter'), Escape: () => press('back'), Backspace: () => press('backNoHide'),
    o: () => press('options'), O: () => press('options'), '/': () => press('search'),
    q: () => press('prev'), Q: () => press('prev'), PageUp: () => press('prev'),
    e: () => press('next'), E: () => press('next'), PageDown: () => press('next'),
  };
  if (map[e.key]) { e.preventDefault(); map[e.key](); }
});

// Keyboard or mouse use switches the on-screen glyphs back to keyboard keys
addEventListener('keydown', () => setDevice('kb'), true);
addEventListener('mousedown', () => setDevice('kb'), true);
addEventListener('mousemove', e => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 3) setDevice('kb'); }, true);

// Mouse: clicking the top tabs
document.querySelectorAll('#topnav button').forEach(b => { b.onclick = () => switchView(b.dataset.view); });

// Gamepad (Xbox / DualSense / most controllers with standard mapping)
const padPrev = {};
let heldSince = 0, lastMove = 0;
function pollPad() {
  const pads = [...(navigator.getGamepads ? navigator.getGamepads() : [])].filter(x => x && x.connected);
  const active = x => x.buttons.some(btn => btn.pressed) || Math.abs(x.axes[0]) > 0.5 || Math.abs(x.axes[1]) > 0.5;
  const p = pads.find(active) || pads[0];
  if (p && active(p)) setDevice(padKind(p.id));
  if (p) {
    const b = i => !!(p.buttons[i] && p.buttons[i].pressed);
    const edge = (i, fn) => { const d = b(i); if (d && !padPrev[i]) fn(); padPrev[i] = d; };
    edge(0, () => press('enter'));
    edge(1, () => press('back'));
    edge(3, () => { view === 'library' ? press('options') : press('search'); });
    edge(9, () => press('options'));
    edge(4, () => press('prev'));
    edge(5, () => press('next'));
    let dx = 0, dy = 0;
    if (b(14) || p.axes[0] < -0.6) dx = -1;
    if (b(15) || p.axes[0] > 0.6) dx = 1;
    if (b(12) || p.axes[1] < -0.6) dy = -1;
    if (b(13) || p.axes[1] > 0.6) dy = 1;
    const now = performance.now();
    if (dx || dy) {
      if (!heldSince) { heldSince = now; lastMove = now; move(dx, dy); }
      else if (now - heldSince > 400 && now - lastMove > 120) { lastMove = now; move(dx, dy); }
    } else heldSince = 0;
  }
  requestAnimationFrame(pollPad);
}

// ---------- start ----------
async function init() {
  tickClock();
  setInterval(tickClock, 1000);
  api.onLibraryUpdated(d => {
    library = d;
    renderLibrary();
    if (view === 'settings') renderSettings();
    if (!overlayOpen && (view === 'library' || view === 'settings')) refocus();
  });
  try { settings = await api.settings(); } catch {}
  startGreeting();
  if (new URLSearchParams(location.search).get('hidden')) document.body.classList.add('leave');
  else { playEnter(); setTimeout(maybeAskName, 900); }
  api.onEnter(() => { playEnter(); setTimeout(maybeAskName, 900); });
  api.onLeave(() => { clearTimeout(enterT); document.body.classList.remove('enter'); document.body.classList.add('leave'); });
  initDownloads();
  api.onSettingsUpdated(d => {
    settings = d.settings;
    updateGreetingName();
    if (view === 'settings' && !overlayOpen) { renderSettings(); refocus(); }
    if (d.result && !d.result.ok) toast(d.result.error);
    else if (d.message) toast(d.message);
  });
  switchView('library');
  library = await api.library();
  renderLibrary();
  if (view === 'library' && pos.r <= 1) setFocus(1, 0);
  pollPad();
}
init();
