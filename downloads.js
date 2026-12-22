// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
//
// A small, general-purpose download manager: give it a direct http(s) link and it saves the file,
// with progress, pause / resume (HTTP Range) and extraction of common archive types.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);

const UA = 'Mozilla/5.0 WinStation';
const CONNECTIONS = 8;            // parallel connections per file, like a download accelerator
const MIN_SEGMENTED = 4 * 1024 * 1024; // smaller files are fetched in one piece
const ARCHIVE = /\.(zip|7z|rar|tar|tar\.gz|tgz|tar\.xz|txz|tar\.bz2)$/i;

const cleanName = s => String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 150) || 'download';

function nameFromHeaders(cd) {
  if (!cd) return null;
  let m = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i.exec(cd);
  if (m) { try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch {} }
  m = /filename\s*=\s*"([^"]+)"/i.exec(cd) || /filename\s*=\s*([^;]+)/i.exec(cd);
  return m ? m[1].trim() : null;
}
function nameFromUrl(u) {
  try {
    const last = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() || '');
    return last || null;
  } catch { return null; }
}
function uniqueName(dir, name) {
  const taken = n => fs.existsSync(path.join(dir, n)) || fs.existsSync(path.join(dir, n + '.part'));
  if (!taken(name)) return name;
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) { const n = `${base} (${i})${ext}`; if (!taken(n)) return n; }
  return `${base}-${Date.now()}${ext}`;
}

class DownloadManager extends EventEmitter {
  constructor({ getDir, persist, items }) {
    super();
    this.getDir = getDir;
    this.persist = persist || (() => {});
    this.active = new Map();
    this.timer = null;
    this.ticks = 0;
    // Anything that was running when the app closed comes back paused, ready to resume.
    this.items = (items || []).map(i => ({
      ...i, speed: 0,
      status: i.status === 'extracting' ? 'done' : (i.status === 'downloading' || i.status === 'queued') ? 'paused' : i.status,
    }));
  }

  find(id) { return this.items.find(i => i.id === id); }
  pub(i) {
    return { id: i.id, url: i.url, name: i.name, dir: i.dir, status: i.status, received: i.received || 0, total: i.total || 0,
      error: i.error || null, speed: i.speed || 0, extractedTo: i.extractedTo || null, archive: ARCHIVE.test(i.name || '') };
  }
  list() { return this.items.map(i => this.pub(i)); }
  changed(save = true) {
    this.emit('update', this.list());
    if (save) this.persist(this.items.map(i => ({ id: i.id, url: i.url, name: i.name, partName: i.partName, dir: i.dir,
      status: i.status, received: i.received, total: i.total, error: i.error, extractedTo: i.extractedTo,
      segs: i.segs, noSeg: i.noSeg })));
  }
  filePath(id) { const i = this.find(id); return i && i.status !== 'queued' ? path.join(i.dir, i.name) : null; }
  extractedPath(id) { const i = this.find(id); return i && i.extractedTo ? i.extractedTo : null; }

  add(url) {
    let u;
    try { u = new URL(String(url).trim()); } catch { throw new Error('That is not a valid link.'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https links are supported.');
    const item = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), url: u.href,
      name: cleanName(nameFromUrl(u.href) || 'download'), dir: this.getDir(),
      status: 'queued', received: 0, total: 0, error: null, speed: 0,
    };
    this.items.unshift(item);
    this.changed();
    this.start(item.id);
    return this.pub(item);
  }

  async start(id) {
    const item = this.find(id);
    if (!item || this.active.has(id) || !['queued', 'paused', 'error'].includes(item.status)) return;
    const ac = new AbortController();
    this.active.set(id, ac);
    item.status = 'downloading';
    item.error = null;
    item.speed = 0;
    item._pause = false;
    item._last = undefined;
    this.ensureTimer();
    this.changed();
    try {
      if (!fs.existsSync(item.dir)) fs.mkdirSync(item.dir, { recursive: true });
      await this.fetchTo(item, ac);
      item.status = 'done';
    } catch (e) {
      if (item.segs) item.received = item.segs.reduce((n, s) => n + (s.p - s.s), 0);
      else if (item.partName) { try { item.received = fs.statSync(path.join(item.dir, item.partName)).size; } catch {} }
      if (item._removed) { /* handled below */ }
      else if (item._gone) {
        item.status = 'error'; item.error = 'The partial file was deleted. Press Retry to start again.';
        item.segs = null; item.partName = null; item.received = 0; item._gone = false;
      }
      else if (item._pause) item.status = 'paused';
      else { item.status = 'error'; item.error = e && e.message ? e.message : String(e); }
    } finally {
      item.speed = 0;
      this.active.delete(id);
      this.ensureTimer();
      if (item._removed && item._delPart && item.partName) { try { fs.unlinkSync(path.join(item.dir, item.partName)); } catch {} }
    }
    if (!item._removed) this.changed();
  }

  async fetchTo(item, ac) {
    let part = item.partName ? path.join(item.dir, item.partName) : null;
    if (item.segs && part && fs.existsSync(part)) return this.fetchSegs(item, ac, null, part);
    if (item.segs) { item.segs = null; item.partName = null; part = null; }
    let existing = part && fs.existsSync(part) ? fs.statSync(part).size : 0;
    let res;
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = { 'User-Agent': UA };
      if (existing > 0) headers.Range = `bytes=${existing}-`;
      else if (!item.noSeg) headers.Range = 'bytes=0-'; // a 206 answer tells us the server can split the file
      res = await fetch(item.url, { headers, signal: ac.signal, redirect: 'follow' });
      if (res.status === 416 && existing > 0) { // our partial file no longer matches: start over
        try { fs.unlinkSync(part); } catch {}
        existing = 0; item.partName = null; part = null;
        continue;
      }
      break;
    }
    if (!res.ok) throw new Error(`The server answered ${res.status}${res.statusText ? ' ' + res.statusText : ''}.`);
    if (res.status !== 206 && existing > 0) { // server ignored the Range header: restart from zero
      try { fs.unlinkSync(part); } catch {}
      existing = 0;
    }
    if (!item.partName) {
      const raw = nameFromHeaders(res.headers.get('content-disposition')) || nameFromUrl(res.url) || item.name;
      item.name = uniqueName(item.dir, cleanName(raw));
      item.partName = item.name + '.part';
    }
    part = path.join(item.dir, item.partName);

    let total = 0;
    const cr = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '');
    if (res.status === 206 && cr) total = parseInt(cr[1], 10);
    else {
      const cl = parseInt(res.headers.get('content-length') || '0', 10);
      total = cl > 0 ? cl + existing : 0;
    }
    item.total = total;
    item.received = existing;
    if (existing === 0 && res.status === 206 && total >= MIN_SEGMENTED && !item.noSeg) return this.fetchSegs(item, ac, res, part);

    const out = fs.createWriteStream(part, { flags: existing > 0 ? 'a' : 'w' });
    const src = Readable.fromWeb(res.body);
    await new Promise((resolve, reject) => {
      src.on('data', c => { item.received += c.length; });
      src.on('error', e => { src.unpipe(out); out.end(); out.once('close', () => reject(e)); });
      out.on('error', e => { src.destroy(); reject(e); });
      out.on('finish', resolve);
      src.pipe(out);
    });
    if (total && item.received !== total) throw new Error('The download ended early. Press Retry to continue.');
    fs.renameSync(part, path.join(item.dir, item.name));
    item.partName = null;
  }

  // Downloads one file over several connections at once, each filling its own slice of the file.
  async fetchSegs(item, ac, firstRes, part) {
    const total = item.total;
    let fh;
    if (!item.segs) {
      const size = Math.ceil(total / CONNECTIONS);
      item.segs = [];
      for (let s = 0; s < total; s += size) item.segs.push({ s, e: Math.min(total, s + size) - 1, p: s });
      fh = await fs.promises.open(part, 'w');
      // On Windows, mark the file sparse first so disk space is only used as data arrives.
      if (process.platform === 'win32') { try { await execFileP('fsutil', ['sparse', 'setflag', part], { windowsHide: true }); } catch {} }
      await fh.truncate(total);
    } else {
      fh = await fs.promises.open(part, 'r+');
    }
    item.received = item.segs.reduce((n, g) => n + (g.p - g.s), 0);
    this.changed();
    const inner = new AbortController();
    const onAbort = () => inner.abort();
    ac.signal.addEventListener('abort', onAbort);
    const noRanges = new Error('NOSEG');
    const runSeg = async (seg, res) => {
      for (let attempt = 0; attempt < 4 && seg.p <= seg.e; attempt++) {
        try {
          if (!res) {
            res = await fetch(item.url, { headers: { 'User-Agent': UA, Range: `bytes=${seg.p}-${seg.e}` }, signal: inner.signal, redirect: 'follow' });
            if (res.status !== 206) { if (attempt === 0 && res.status < 500) throw noRanges; throw new Error(`The server answered ${res.status}.`); }
          }
          const reader = res.body.getReader();
          while (seg.p <= seg.e) {
            const { done, value } = await reader.read();
            if (done) break;
            const n = Math.min(value.length, seg.e - seg.p + 1);
            await fh.write(value, 0, n, seg.p);
            seg.p += n; item.received += n;
          }
          try { await reader.cancel(); } catch {}
        } catch (e) {
          if (e === noRanges || inner.signal.aborted) throw e;
          await new Promise(r => setTimeout(r, 800 * (attempt + 1)));
        }
        res = null;
      }
      if (seg.p <= seg.e) throw new Error('The connection kept dropping. Press Retry to continue.');
    };
    try {
      const jobs = item.segs.map((g, i) => runSeg(g, i === 0 && firstRes && g.p === g.s ? firstRes : null).catch(e => { inner.abort(); throw e; }));
      const results = await Promise.allSettled(jobs);
      const bad = results.find(r => r.status === 'rejected');
      if (bad) throw bad.reason;
    } catch (e) {
      await fh.close().catch(() => {});
      ac.signal.removeEventListener('abort', onAbort);
      if (e === noRanges && !ac.signal.aborted) { // the server does not really allow ranges: start over in one piece
        try { fs.unlinkSync(part); } catch {}
        item.segs = null; item.noSeg = true; item.partName = null; item.received = 0;
        return this.fetchTo(item, ac);
      }
      if (ac.signal.aborted) throw new Error('aborted');
      throw e;
    }
    await fh.close();
    ac.signal.removeEventListener('abort', onAbort);
    fs.renameSync(part, path.join(item.dir, item.name));
    item.segs = null;
    item.partName = null;
  }

  ensureTimer() {
    if (this.active.size && !this.timer) {
      this.timer = setInterval(() => this.tick(), 500);
      if (this.timer.unref) this.timer.unref();
    } else if (!this.active.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
  tick() {
    for (const [id, ac] of this.active) {
      const i = this.find(id);
      if (!i) continue;
      // If the partial file was deleted while downloading, stop so Windows can release the disk space.
      if (i.partName && !i._gone && !fs.existsSync(path.join(i.dir, i.partName))) { i._gone = true; ac.abort(); }
      const prev = i._last === undefined ? i.received : i._last;
      i.speed = Math.max(0, (i.received - prev) * 2);
      i._last = i.received;
    }
    this.emit('update', this.list());
    if (++this.ticks % 10 === 0 && this.active.size) this.changed(); // save progress every few seconds
  }

  pause(id) {
    const item = this.find(id);
    const ac = this.active.get(id);
    if (item && ac) { item._pause = true; ac.abort(); }
  }
  resume(id) { return this.start(id); }

  // Takes the entry off the list. With del = true a half-finished download's partial file is deleted too.
  remove(id, del) {
    const item = this.find(id);
    if (!item) return;
    item._removed = true;
    item._delPart = !!del;
    this.items = this.items.filter(i => i !== item);
    const ac = this.active.get(id);
    if (ac) ac.abort();
    else if (del && item.partName) { try { fs.unlinkSync(path.join(item.dir, item.partName)); } catch {} }
    this.changed();
  }
  // Removes the entry and deletes the downloaded file itself (for example an archive after extracting it).
  deleteFile(id) {
    const item = this.find(id);
    if (!item) return;
    try { fs.unlinkSync(path.join(item.dir, item.name)); } catch {}
    this.remove(id, true);
  }

  async extract(id) {
    const item = this.find(id);
    if (!item || item.status !== 'done') throw new Error('The file is not ready yet.');
    if (!ARCHIVE.test(item.name)) throw new Error('This file is not an archive Win Station can extract.');
    const file = path.join(item.dir, item.name);
    const base = cleanName(item.name.replace(ARCHIVE, ''));
    let dest = path.join(item.dir, base);
    for (let n = 1; fs.existsSync(dest); n++) dest = path.join(item.dir, `${base} (${n})`);
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
    item.status = 'extracting';
    this.changed();
    try {
      await execFileP('tar', ['-xf', file, '-C', dest], { windowsHide: true, maxBuffer: 1 << 24 });
      item.status = 'extracted';
      item.extractedTo = dest;
    } catch {
      item.status = 'done';
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch {}
      this.changed();
      throw new Error('Could not extract it. Open it with 7-Zip or WinRAR instead.');
    }
    this.changed();
  }
}

module.exports = { DownloadManager, cleanName, nameFromHeaders, ARCHIVE };
