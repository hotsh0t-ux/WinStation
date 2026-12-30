// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, screen, globalShortcut, Tray, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);
const sensors = require('./sensors');
const rtss = require('./rtss');
const controller = require('./controller');
const storage = require('./storage');
const playtime = require('./playtime');
const { DownloadManager } = require('./downloads');
let downloads = null;

app.setName('Win Station');
app.setPath('userData', path.join(app.getPath('appData'), 'Win Station'));

let win, dbPath, cache = null;
let tray = null, quitting = false, hideTimer = null, lastScan = 0, registeredShortcut = null;
let db = { folders: [], manual: [], hidden: [], stats: {}, artCache: {}, settings: {}, fpsProfiles: {}, downloads: [] };

// ---------- persistence ----------
function loadDb() {
  db = { ...db, ...storage.read(dbPath) };
}
function saveDb() {
  storage.write(dbPath, db);
}

// ---------- helpers ----------
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const steamArt = id => {
  const b = `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}`;
  return { art: `${b}/library_600x900.jpg`, artAlt: `${b}/header.jpg`, hero: `${b}/library_hero.jpg` };
};
async function reg(args) {
  try {
    const { stdout } = await execFileP('reg', args, { windowsHide: true, maxBuffer: 1 << 24 });
    return stdout;
  } catch { return ''; }
}
async function jget(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 WinStation' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// ---------- Steam ----------
const SKIP_STEAM = new Set(['228980', '1070560', '1391110', '1493710', '2180100']);

async function steamRoot() {
  const out = await reg(['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']);
  const m = out.match(/SteamPath\s+REG_SZ\s+(.+)/);
  const p = m ? m[1].trim() : 'C:\\Program Files (x86)\\Steam';
  return fs.existsSync(p) ? path.normalize(p) : null;
}
function steamLibraries(root) {
  const libs = new Set([root]);
  try {
    const txt = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    for (const m of txt.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(path.normalize(m[1].replace(/\\\\/g, '\\')));
  } catch {}
  return [...libs];
}
async function scanSteam() {
  const root = await steamRoot();
  if (!root) return [];
  const out = [];
  for (const lib of steamLibraries(root)) {
    const dir = path.join(lib, 'steamapps');
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!/^appmanifest_\d+\.acf$/.test(f)) continue;
      try {
        const t = fs.readFileSync(path.join(dir, f), 'utf8');
        const id = t.match(/"appid"\s+"(\d+)"/)?.[1];
        const name = t.match(/"name"\s+"([^"]+)"/)?.[1];
        const installdir = t.match(/"installdir"\s+"([^"]+)"/)?.[1];
        const state = parseInt(t.match(/"StateFlags"\s+"(\d+)"/)?.[1] || '0', 10);
        if (!id || !name || SKIP_STEAM.has(id)) continue;
        if (/Proton|Steam Linux Runtime|Steamworks Common/i.test(name)) continue;
        if (!(state & 4)) continue; // fully installed only
        out.push({
          id: 'steam:' + id, source: 'Steam', name, appid: id,
          uri: `steam://rungameid/${id}`,
          dir: installdir ? path.join(dir, 'common', installdir) : null,
        });
      } catch {}
    }
  }
  return out;
}

// ---------- Epic ----------
async function scanEpic() {
  const dir = 'C:\\ProgramData\\Epic\\EpicGamesLauncher\\Data\\Manifests';
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.item')); } catch { return []; }
  const out = [];
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (j.bIsIncompleteInstall || !j.DisplayName || !j.InstallLocation) continue;
      if (j.AppCategories && !j.AppCategories.includes('games')) continue;
      out.push({
        id: 'epic:' + j.AppName, source: 'Epic', name: j.DisplayName, dir: j.InstallLocation,
        uri: `com.epicgames.launcher://apps/${j.CatalogNamespace}%3A${j.CatalogItemId}%3A${j.AppName}?action=launch&silent=true`,
      });
    } catch {}
  }
  return out;
}

// ---------- GOG ----------
async function scanGog() {
  const out = await reg(['query', 'HKLM\\SOFTWARE\\WOW6432Node\\GOG.com\\Games', '/s']);
  if (!out) return [];
  const games = [];
  for (const block of out.split(/\r?\n(?=HKEY_)/)) {
    const name = block.match(/gameName\s+REG_SZ\s+(.+)/)?.[1]?.trim();
    const exe = block.match(/\n\s+exe\s+REG_SZ\s+(.+)/)?.[1]?.trim();
    const dir = block.match(/\n\s+path\s+REG_SZ\s+(.+)/)?.[1]?.trim();
    const gid = block.match(/gameID\s+REG_SZ\s+(.+)/)?.[1]?.trim() || norm(name || '');
    if (name && exe) games.push({ id: 'gog:' + gid, source: 'GOG', name, exe, cwd: dir || path.dirname(exe), dir: dir || path.dirname(exe) });
  }
  return games;
}

// ---------- custom folders ----------
const BAD_EXE = /(unins|uninst|crash|redist|vcredist|dxsetup|dxwebsetup|setup|install|helper|updater|reporter|cefsub|webview|notification|dotnet|ndp)/i;
const SKIP_DIR = /^(_?commonredist|redist|redistributables?|directx|__installer|installer|_?support|engine|crashreport.*|mono.*|.*_data|\$.*)$/i;

function findExe(dir, depth = 0) {
  let best = null, entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && /\.exe$/i.test(e.name) && !BAD_EXE.test(e.name)) {
      try {
        const size = fs.statSync(p).size;
        if (size > 300000 && (!best || size > best.size)) best = { p, size };
      } catch {}
    } else if (e.isDirectory() && depth < 3 && !SKIP_DIR.test(e.name)) {
      const sub = findExe(p, depth + 1);
      if (sub && (!best || sub.size > best.size)) best = sub;
    }
  }
  return best;
}
function scanFolders() {
  const out = [];
  for (const root of db.folders) {
    let subs = [];
    try { subs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { continue; }
    for (const d of subs) {
      if (SKIP_DIR.test(d.name) || /^(steamapps|\$recycle\.bin|system volume information)$/i.test(d.name)) continue;
      const dir = path.join(root, d.name);
      const hit = findExe(dir);
      if (hit) out.push({
        id: 'dir:' + dir.toLowerCase(), source: 'Local',
        name: d.name.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim(),
        exe: hit.p, cwd: path.dirname(hit.p), dir,
      });
    }
  }
  return out;
}
function manualGames() {
  return db.manual.filter(m => fs.existsSync(m.exe)).map(m => ({
    id: m.id, source: 'Local', name: m.name, exe: m.exe, cwd: path.dirname(m.exe), dir: path.dirname(m.exe),
  }));
}

// ---------- library ----------
async function scanAll() {
  const [steam, epic, gog] = await Promise.all([scanSteam(), scanEpic(), scanGog()]);
  const seen = new Set(), all = [];
  for (const g of [...steam, ...epic, ...gog, ...scanFolders(), ...manualGames()]) {
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    all.push(g);
  }
  lastScan = Date.now();
  return all;
}
function buildLibrary() {
  const hidden = new Set(db.hidden);
  const games = (cache || []).filter(g => !hidden.has(g.id)).map(g => {
    const s = db.stats[g.id] || {};
    let a = {};
    if (g.appid) a = steamArt(g.appid);
    else {
      const id = db.artCache[g.name.toLowerCase()];
      if (id) a = steamArt(id);
    }
    const fp = (db.fpsProfiles || {})[g.id] || {};
    const fpsVal = Number.isInteger(fp.fps) ? fp.fps : null;
    return { ...g, ...a, last: s.last || 0, seconds: s.seconds || 0, fpsVal, fpsOn: !!fp.on && fpsVal !== null };
  });
  games.sort((a, b) => (b.last - a.last) || a.name.localeCompare(b.name));
  return { games, folders: db.folders };
}
async function steamLookup(name) {
  try {
    const j = await jget(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(name)}&l=english&cc=us`);
    const n = norm(name);
    const hit = (j.items || []).find(i => norm(i.name) === n);
    db.artCache[name.toLowerCase()] = hit ? hit.id : null;
  } catch {}
}
async function enrichArt() {
  const todo = (cache || []).filter(g => !g.appid && !(g.name.toLowerCase() in db.artCache));
  let i = 0;
  const worker = async () => { while (i < todo.length) await steamLookup(todo[i++].name); };
  await Promise.all([worker(), worker(), worker()]);
  if (!todo.length) return;
  saveDb();
  if (win && !win.isDestroyed()) win.webContents.send('library:updated', buildLibrary());
}

ipcMain.handle('library:get', async () => {
  if (!cache) { cache = await scanAll(); enrichArt(); }
  return buildLibrary();
});
ipcMain.handle('library:scan', async () => {
  cache = await scanAll(); enrichArt();
  return buildLibrary();
});
ipcMain.handle('library:launch', async (_e, id) => {
  const g = (cache || []).find(x => x.id === id);
  if (!g) return false;
  const s = (db.stats[id] ||= { last: 0, seconds: 0 });
  s.last = Date.now();
  saveDb();
  await applyGameFps(g);
  if (g.uri) {
    await shell.openExternal(g.uri);
    playtime.track(g, sec => { s.seconds += sec; saveDb(); }, () => {
      if (win && !win.isDestroyed()) win.webContents.send('library:updated', buildLibrary());
    });
    afterLaunch();
    return true;
  }
  if (!g.exe || !fs.existsSync(g.exe)) return false;
  const t0 = Date.now();
  try {
    const c = spawn(g.exe, [], { cwd: g.cwd || path.dirname(g.exe), detached: true, stdio: 'ignore' });
    c.on('error', () => shell.openPath(g.exe)); // e.g. games that need admin rights
    c.on('exit', () => {
      s.seconds += Math.round((Date.now() - t0) / 1000);
      saveDb();
      if (win && !win.isDestroyed()) win.webContents.send('library:updated', buildLibrary());
    });
    c.unref();
  } catch { shell.openPath(g.exe); }
  afterLaunch();
  return true;
});
ipcMain.handle('library:addFolder', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Choose a folder that contains your games' });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = path.normalize(r.filePaths[0]);
  if (!db.folders.includes(p)) db.folders.push(p);
  saveDb();
  cache = await scanAll(); enrichArt();
  return buildLibrary();
});
ipcMain.handle('library:removeFolder', async (_e, p) => {
  db.folders = db.folders.filter(f => f !== p);
  saveDb();
  cache = await scanAll();
  return buildLibrary();
});
ipcMain.handle('library:addExe', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Programs', extensions: ['exe'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const exe = path.normalize(r.filePaths[0]);
  const id = 'man:' + exe.toLowerCase();
  if (!db.manual.some(m => m.id === id)) db.manual.push({ id, name: path.basename(exe, path.extname(exe)), exe });
  db.hidden = db.hidden.filter(h => h !== id);
  saveDb();
  cache = await scanAll(); enrichArt();
  return buildLibrary();
});
ipcMain.handle('library:hide', async (_e, id) => {
  if (!db.hidden.includes(id)) db.hidden.push(id);
  db.manual = db.manual.filter(m => m.id !== id);
  saveDb();
  return true;
});
ipcMain.handle('library:showFolder', async (_e, id) => {
  const g = (cache || []).find(x => x.id === id);
  if (!g) return;
  if (g.dir && fs.existsSync(g.dir)) shell.openPath(g.dir);
  else if (g.exe) shell.showItemInFolder(g.exe);
});

// ---------- store (official storefronts only) ----------
const cc = () => (app.getLocaleCountryCode() || 'US').toLowerCase();
const money = (v, cur) => {
  try { return (v / 100).toLocaleString(app.getLocale() || 'en-US', { style: 'currency', currency: cur || 'USD' }); }
  catch { return String(v / 100); }
};
const hdr = id => `https://cdn.cloudflare.steamstatic.com/steam/apps/${id}/header.jpg`;

function mapSteamItem(i) {
  const free = i.final_price === 0;
  return {
    source: 'Steam', appid: String(i.id), name: i.name, art: i.header_image || hdr(i.id),
    price: free ? 'Free' : (i.final_price != null ? money(i.final_price, i.currency) : (i.release_date || 'Coming soon')),
    discount: i.discount_percent || 0,
  };
}
async function epicFree() {
  const j = await jget('https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions?locale=en-US&country=US&allowCountries=US');
  const els = j?.data?.Catalog?.searchStore?.elements || [];
  // The list also holds games that are only discounted. discountPercentage is what is left to pay, so 0 means free.
  const now = Date.now();
  const isFree = o => o.discountSetting?.discountPercentage === 0 &&
    !(Date.parse(o.startDate) > now) && !(Date.parse(o.endDate) <= now);
  return els
    .filter(e => (e.promotions?.promotionalOffers || []).some(p => (p.promotionalOffers || []).some(isFree)))
    .map(e => {
      const img = (e.keyImages || []).find(k => ['OfferImageWide', 'DieselStoreFrontWide', 'Thumbnail'].includes(k.type))?.url;
      const slug = e.productSlug || e.urlSlug || e.catalogNs?.mappings?.[0]?.pageSlug;
      return {
        source: 'Epic', name: e.title, art: img, price: 'Free now',
        url: slug ? `https://store.epicgames.com/en-US/p/${String(slug).replace(/\/home$/, '')}` : 'https://store.epicgames.com/en-US/free-games',
      };
    });
}
ipcMain.handle('store:featured', async () => {
  const [steam, epic] = await Promise.allSettled([
    jget(`https://store.steampowered.com/api/featuredcategories?cc=${cc()}&l=english`),
    epicFree(),
  ]);
  const items = k => steam.status === 'fulfilled' ? (steam.value?.[k]?.items || []).map(mapSteamItem) : [];
  const res = {
    free: epic.status === 'fulfilled' ? epic.value : [],
    specials: items('specials'), top: items('top_sellers'), fresh: items('new_releases'), soon: items('coming_soon'),
  };
  res.error = steam.status === 'rejected' && epic.status === 'rejected';
  return res;
});
ipcMain.handle('store:search', async (_e, q) => {
  const j = await jget(`https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=${cc()}`);
  return (j.items || []).map(i => ({
    source: 'Steam', appid: String(i.id), name: i.name, art: hdr(i.id),
    price: i.price ? (i.price.final === 0 ? 'Free' : money(i.price.final, i.price.currency)) : 'See store page',
    discount: i.price && i.price.initial > i.price.final ? Math.round(100 - (i.price.final / i.price.initial) * 100) : 0,
  }));
});
ipcMain.handle('open', async (_e, url) => {
  const ok = /^steam:\/\/(store|install)\/\d+$/.test(url) ||
    /^https:\/\/(store\.steampowered\.com|store\.epicgames\.com|www\.gog\.com)\//.test(url);
  if (ok) await shell.openExternal(url);
});
ipcMain.handle('fullscreen', () => { win.setFullScreen(!win.isFullScreen()); });
ipcMain.handle('quit', () => app.quit());

// ---------- settings, performance overlay, FPS limiter ----------
const DEFAULT_SETTINGS = { overlay: false, overlayPos: 'top-left', fpsLimit: 0, startup: true, shortcut: 'Control+Alt+W', padSummon: true, hideOnLaunch: true, downloadDir: '', userName: '', nameAsked: false };
const FPS_STEPS = [0, 30, 60, 90, 120, 144, 165, 240];
const POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const getSettings = () => ({ ...DEFAULT_SETTINGS, ...(db.settings || {}) });

let overlayWin = null;
let overlayPosShown = null;
const overlayAlive = () => overlayWin && !overlayWin.isDestroyed();

function overlayBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const w = 280, h = 240, margin = 12;
  const pos = getSettings().overlayPos;
  return {
    x: pos.endsWith('right') ? wa.x + wa.width - w - margin : wa.x + margin,
    y: pos.startsWith('bottom') ? wa.y + wa.height - h - margin : wa.y + margin,
    width: w, height: h,
  };
}
function showOverlay() {
  if (overlayAlive()) return;
  overlayWin = new BrowserWindow({
    ...overlayBounds(),
    transparent: true, frame: false, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, alwaysOnTop: true, hasShadow: false, show: false, title: 'Win Station Overlay',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, backgroundThrottling: false },
  });
  overlayWin.setAlwaysOnTop(true, 'screen-saver');
  overlayWin.setIgnoreMouseEvents(true);
  overlayPosShown = getSettings().overlayPos;
  overlayWin.loadFile('overlay.html', { query: { pos: overlayPosShown } });
  overlayWin.once('ready-to-show', () => { if (overlayAlive()) overlayWin.showInactive(); });
  const w = overlayWin;
  w.on('closed', () => { if (overlayWin === w) { overlayWin = null; sensors.stop(); } });
  sensors.start(s => { if (overlayAlive()) overlayWin.webContents.send('stats', s); });
}
function hideOverlay() {
  sensors.stop();
  if (overlayAlive()) overlayWin.close();
  overlayWin = null;
}

// The limit is written into RTSS's global profile, so RTSS must be installed.
async function applyFpsLimit(n) {
  const dir = rtss.findRtss();
  if (!dir) return { ok: false, error: 'RTSS not found. Install RivaTuner Statistics Server (it comes with MSI Afterburner).' };
  const file = path.join(dir, 'Profiles', 'Global');
  let text = '';
  try { text = fs.readFileSync(file, 'latin1'); } catch {}
  if ((rtss.readLimit(text) ?? 0) === n) return { ok: true }; // already set, no write or admin prompt needed
  const next = rtss.patchIni(text, n);
  try {
    fs.writeFileSync(file, next, 'latin1');
    return { ok: true };
  } catch (e) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(e.code)) return { ok: false, error: 'Could not write the RTSS profile: ' + e.message };
  }
  // Program Files is protected: copy the file in with a one-time administrator prompt.
  const tmp = path.join(app.getPath('temp'), 'winstation-rtss-global.txt');
  try {
    fs.writeFileSync(tmp, next, 'latin1');
    const q = s => String(s).replace(/'/g, "''");
    const args = `/c copy /y "${q(tmp)}" "${q(file)}"`;
    await execFileP('powershell.exe', ['-NoProfile', '-Command',
      `Start-Process -FilePath cmd.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '${args}'`], { windowsHide: true });
  } catch {
    return { ok: false, error: 'Administrator permission was declined, so the FPS limit was not changed.' };
  }
  try {
    if (fs.readFileSync(file, 'latin1').includes(`Limit=${n}`)) return { ok: true };
  } catch {}
  return { ok: false, error: 'The FPS limit could not be written to RTSS.' };
}

async function setSettings(patch) {
  const cur = getSettings();
  const next = { ...cur };
  let result = { ok: true };
  if (typeof patch.overlay === 'boolean') next.overlay = patch.overlay;
  if (POSITIONS.includes(patch.overlayPos)) next.overlayPos = patch.overlayPos;
  if (typeof patch.hideOnLaunch === 'boolean') next.hideOnLaunch = patch.hideOnLaunch;
  if (typeof patch.userName === 'string') next.userName = patch.userName.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 30);
  if (typeof patch.nameAsked === 'boolean') next.nameAsked = patch.nameAsked;
  if (typeof patch.padSummon === 'boolean') next.padSummon = patch.padSummon;
  if (typeof patch.startup === 'boolean') {
    if (app.isPackaged) next.startup = patch.startup;
    else result = { ok: false, error: 'Start with Windows only works in the built WinStation.exe, not with npm start.' };
  }
  if (Number.isInteger(patch.fpsLimit) && (patch.fpsLimit === 0 || (patch.fpsLimit >= 10 && patch.fpsLimit <= 1000)) && patch.fpsLimit !== cur.fpsLimit) {
    result = await applyFpsLimit(patch.fpsLimit);
    if (result.ok) { next.fpsLimit = patch.fpsLimit; db.rtssLimit = patch.fpsLimit || null; }
  }
  if (SHORTCUTS.includes(patch.shortcut) && patch.shortcut !== cur.shortcut) {
    db.settings = { ...next, shortcut: patch.shortcut };
    if (registerSummon()) next.shortcut = patch.shortcut;
    else {
      db.settings = next;
      registerSummon();
      result = { ok: false, error: `${niceKey(patch.shortcut)} is already used by another app.` };
    }
  }
  db.settings = next;
  saveDb();
  if ('startup' in patch) applyStartup(next.startup);
  if ('padSummon' in patch) startController();
  if (next.overlay) {
    if (overlayAlive() && overlayPosShown !== next.overlayPos) hideOverlay();
    showOverlay();
    if (overlayAlive()) overlayWin.setBounds(overlayBounds());
  } else hideOverlay();
  buildTrayMenu();
  return { settings: next, result };
}

// Per-game FPS: a game is either on the global limiter or on its own saved profile (on = true).
// Right before launch, the chosen value is written to RTSS. With no limit chosen, RTSS is left alone,
// except to clear a limit Win Station itself set for an earlier game.
async function applyGameFps(g) {
  const fp = (db.fpsProfiles || {})[g.id];
  const wanted = fp && fp.on && Number.isInteger(fp.fps) ? fp.fps : (getSettings().fpsLimit || null);
  const current = rtss.currentLimit();
  let ours = db.rtssLimit; // the limit Win Station last wrote
  if (ours === undefined) { // saved by an older version: a limit matching a game profile was ours
    ours = Object.values(db.fpsProfiles || {}).some(p => p.fps && p.fps === current) ? current : null;
  }
  const target = rtss.limitForLaunch(wanted, current, ours);
  const r = target === null ? { ok: true } : await applyFpsLimit(target);
  if (r.ok) db.rtssLimit = target || null;
  else {
    db.rtssLimit = ours;
    notifyUi({ settings: getSettings(), result: r });
  }
  saveDb();
}
ipcMain.handle('library:setFps', (_e, id, patch) => {
  if (!db.fpsProfiles) db.fpsProfiles = {};
  const valid = n => Number.isInteger(n) && (n === 0 || (n >= 10 && n <= 1000));
  const next = { on: false, fps: null, ...(db.fpsProfiles[id] || {}) };
  if (patch && typeof patch.on === 'boolean') next.on = patch.on;
  if (patch && 'fps' in patch) { if (!valid(patch.fps)) return false; next.fps = patch.fps; }
  if (next.on && !valid(next.fps)) next.on = false; // a profile needs a value first
  db.fpsProfiles[id] = next;
  saveDb();
  return true;
});
// One-time admin prompt that lets Win Station edit RTSS profiles later without asking each time.
ipcMain.handle('rtss:unlock', async () => {
  const dir = rtss.findRtss();
  if (!dir) return { ok: false, error: 'RTSS not found. Install RivaTuner Statistics Server first.' };
  const prof = path.join(dir, 'Profiles');
  const q = s => String(s).replace(/'/g, "''");
  const args = `/c icacls "${q(prof)}" /grant *S-1-5-32-545:(OI)(CI)M /T`;
  try {
    await execFileP('powershell.exe', ['-NoProfile', '-Command',
      `Start-Process -FilePath cmd.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '${args}'`], { windowsHide: true });
  } catch { return { ok: false, error: 'Administrator permission was declined.' }; }
  try {
    const f = path.join(prof, 'Global');
    if (fs.existsSync(f)) fs.writeFileSync(f, fs.readFileSync(f, 'latin1'), 'latin1');
    else { const t = path.join(prof, '.winstation-test'); fs.writeFileSync(t, 'x'); fs.unlinkSync(t); }
    return { ok: true };
  } catch { return { ok: false, error: 'The permission change did not work.' }; }
});

ipcMain.handle('settings:get', () => getSettings());
ipcMain.handle('settings:set', (_e, patch) => setSettings(patch || {}));

// ---------- tray, summon and start with Windows ----------
const SHORTCUTS = ['Control+Alt+W', 'Control+Shift+Space', 'Control+Alt+Home', 'Control+Shift+F9', 'Control+Alt+F12'];
const niceKey = s => String(s).replace('Control', 'Ctrl');
const startHidden = process.argv.includes('--hidden');
const notifyUi = (r, message) => { if (win && !win.isDestroyed()) win.webContents.send('settings:updated', { ...r, message }); };

function applyStartup(on) {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({
      openAtLogin: !!on,
      path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, // the real exe, not the temp unpack folder
      args: ['--hidden'],
    });
  } catch {}
}

function registerSummon() {
  if (registeredShortcut) { try { globalShortcut.unregister(registeredShortcut); } catch {} registeredShortcut = null; }
  const acc = getSettings().shortcut;
  try { if (globalShortcut.register(acc, toggleWindow)) { registeredShortcut = acc; return true; } } catch {}
  return false;
}

function grabFocus() {
  try {
    const hb = win.getNativeWindowHandle();
    controller.focusWindow(hb.length >= 8 ? Number(hb.readBigUInt64LE(0)) : hb.readUInt32LE(0));
  } catch {}
  win.focus();
  win.webContents.focus();
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  clearTimeout(hideTimer);
  const wasHidden = !win.isVisible();
  if (win.isMinimized()) win.restore();
  win.setAlwaysOnTop(true, 'screen-saver'); // lets it come in front of a running game
  win.show();
  win.focus();
  win.moveTop();
  // A controller press gives this process no foreground rights, so the window would show but ignore
  // input until clicked. The helper forces it to the foreground, then we re-focus the page itself.
  grabFocus();
  // Retry a few times: the Xbox Game Bar (or another app) can grab focus a moment after the button press.
  for (const ms of [250, 600, 1100]) {
    setTimeout(() => { if (win && !win.isDestroyed() && win.isVisible() && !win.isFocused()) grabFocus(); }, ms);
  }
  if (wasHidden) { win.webContents.send('ui:enter'); refreshIfStale(); }
  setTimeout(() => { if (win && !win.isDestroyed()) win.setAlwaysOnTop(false); }, 700);
}
function hideWindow() {
  if (!win || win.isDestroyed() || !win.isVisible()) return;
  win.webContents.send('ui:leave');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { if (win && !win.isDestroyed()) win.hide(); }, 260);
}
function toggleWindow() {
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) hideWindow();
  else showWindow();
}
function afterLaunch() {
  if (getSettings().hideOnLaunch) setTimeout(hideWindow, 1200);
}
async function refreshIfStale() {
  if (Date.now() - lastScan < 120000) return; // pick up newly installed games when reopened
  try {
    cache = await scanAll();
    enrichArt();
    if (win && !win.isDestroyed()) win.webContents.send('library:updated', buildLibrary());
  } catch {}
}

function buildTrayMenu() {
  if (!tray) return;
  const s = getSettings();
  tray.setToolTip(`Win Station (${niceKey(s.shortcut)} to open)`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Win Station', click: showWindow },
    { type: 'separator' },
    { label: 'Performance overlay', type: 'checkbox', checked: s.overlay, click: mi => setSettings({ overlay: mi.checked }).then(r => notifyUi(r)) },
    { label: 'Start with Windows', type: 'checkbox', checked: s.startup, click: mi => setSettings({ startup: mi.checked }).then(r => notifyUi(r)) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}
function createTray() {
  let img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
  if (!img.isEmpty()) img = img.resize({ width: 32, height: 32, quality: 'best' });
  tray = new Tray(img);
  tray.on('click', toggleWindow);
  buildTrayMenu();
}
function startController() {
  controller.stop();
  if (getSettings().padSummon) controller.start(() => toggleWindow());
}

// By default Windows opens the Xbox Game Bar when the Xbox button is pressed, which steals focus from Win Station.
async function gameBarGet() {
  const out = await reg(['query', 'HKCU\\Software\\Microsoft\\GameBar', '/v', 'UseNexusForGameBarEnabled']);
  const mm = out.match(/UseNexusForGameBarEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i);
  return mm ? parseInt(mm[1], 16) !== 0 : true; // missing value means it is on
}
async function gameBarSet(on) {
  await reg(['add', 'HKCU\\Software\\Microsoft\\GameBar', '/v', 'UseNexusForGameBarEnabled', '/t', 'REG_DWORD', '/d', on ? '1' : '0', '/f']);
  return gameBarGet();
}
ipcMain.handle('gamebar:get', () => gameBarGet());
ipcMain.handle('gamebar:set', (_e, on) => gameBarSet(!!on));
// ---------- downloads ----------
const dlDir = () => getSettings().downloadDir || path.join(app.getPath('downloads'), 'Win Station Downloads');
ipcMain.handle('dl:list', () => ({ items: downloads.list(), dir: dlDir() }));
ipcMain.handle('dl:add', (_e, url) => {
  try { downloads.add(url); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('dl:pause', (_e, id) => { downloads.pause(id); });
ipcMain.handle('dl:resume', (_e, id) => { downloads.resume(id); });
ipcMain.handle('dl:remove', (_e, id, del) => { downloads.remove(id, !!del); });
ipcMain.handle('dl:deleteFile', (_e, id) => { downloads.deleteFile(id); });
ipcMain.handle('dl:extract', async (_e, id) => {
  try { await downloads.extract(id); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('dl:open', (_e, id, which) => {
  if (which === 'extracted') { const p = downloads.extractedPath(id); if (p) shell.openPath(p); }
  else { const p = downloads.filePath(id); if (p) shell.showItemInFolder(p); }
});
ipcMain.handle('dl:run', async (_e, id) => {
  const p = downloads.filePath(id);
  if (p && /\.(exe|msi)$/i.test(p) && fs.existsSync(p)) return shell.openPath(p); // empty string means it started
  return 'That is not a program file.';
});
ipcMain.handle('dl:chooseDir', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose where downloads are saved' });
  if (!r.canceled && r.filePaths[0]) {
    db.settings = { ...(db.settings || {}), downloadDir: path.normalize(r.filePaths[0]) };
    saveDb();
  }
  return dlDir();
});
// Adds the download folder to the library, so each game folder inside it shows up as a game.
ipcMain.handle('dl:addToLibrary', async (_e, id) => {
  const it = downloads.items.find(i => i.id === id);
  if (!it) return null;
  if (!db.folders.includes(it.dir)) db.folders.push(it.dir);
  saveDb();
  cache = await scanAll();
  enrichArt();
  return buildLibrary();
});

ipcMain.handle('window:hide', () => hideWindow());
ipcMain.handle('controller:status', () => controller.status());

// ---------- window ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', () => showWindow());
app.on('before-quit', () => { quitting = true; });

app.whenReady().then(() => {
  if (!gotLock) return;
  const dir = app.getPath('userData');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  dbPath = path.join(dir, 'library.json');
  // Carry over the library from the earlier "Playdeck" version, if there is one.
  if (!fs.existsSync(dbPath)) {
    const old = path.join(app.getPath('appData'), 'Playdeck', 'library.json');
    try { if (fs.existsSync(old)) fs.copyFileSync(old, dbPath); } catch {}
  }
  loadDb();
  downloads = new DownloadManager({
    getDir: dlDir,
    items: db.downloads,
    persist: items => { db.downloads = items; saveDb(); },
  });
  downloads.on('update', list => { if (win && !win.isDestroyed()) win.webContents.send('dl:update', list); });
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1600, height: 900, fullscreen: true, show: false, backgroundColor: '#06080f', autoHideMenuBar: true, title: 'Win Station',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, backgroundThrottling: false },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('before-input-event', (e, input) => {
    if (input.key === 'F11' && input.type === 'keyDown') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
  });
  // Closing the window (Alt+F4, X) sends it to the tray. Quit from the tray menu or Settings.
  win.on('close', e => { if (!quitting) { e.preventDefault(); hideWindow(); } });
  win.on('closed', () => app.quit());
  win.once('ready-to-show', () => { if (!startHidden) { win.show(); win.focus(); } });
  win.loadFile('index.html', { query: { hidden: startHidden ? '1' : '' } });

  if (getSettings().overlay) showOverlay();
  globalShortcut.register('CommandOrControl+Shift+F10', async () => {
    const r = await setSettings({ overlay: !getSettings().overlay });
    notifyUi(r, `Performance overlay ${r.settings.overlay ? 'on' : 'off'}`);
  });
  if (!registerSummon()) {
    win.webContents.once('did-finish-load', () => notifyUi({
      settings: getSettings(),
      result: { ok: false, error: `${niceKey(getSettings().shortcut)} is already used by another app. Pick another shortcut in Settings.` },
    }));
  }
  createTray();
  applyStartup(getSettings().startup);
  startController();
});
app.on('will-quit', () => { globalShortcut.unregisterAll(); sensors.stop(); controller.stop(); playtime.stopAll(); });
app.on('window-all-closed', () => app.quit());
