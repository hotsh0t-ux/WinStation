// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
// Safe reading and writing of library.json: a crash while saving can no longer wipe the library.
const fs = require('fs');

function parse(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Not a library file');
  return data;
}

// Returns the saved data, or {} when there is none. A damaged file is kept aside and the backup is used.
function read(file) {
  const bak = file + '.bak';
  try {
    const data = parse(file);
    try { fs.copyFileSync(file, bak); } catch {}
    return data;
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error('Could not read', file, e.message);
      try { fs.copyFileSync(file, `${file}.damaged-${Date.now()}`); } catch {}
    }
  }
  try { return parse(bak); } catch { return {}; }
}

// Writes to a temporary file, then swaps it in, so the real file is always complete.
function write(file, data) {
  const tmp = file + '.tmp';
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeFileSync(fd, JSON.stringify(data, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, file); return true; } catch (e) { if (attempt >= 4) throw e; } // e.g. briefly locked by antivirus
    }
  } catch (e) {
    console.error('Could not save', file, e.message);
    return false;
  }
}

module.exports = { read, write };
