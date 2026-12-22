// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
// Helpers for talking to RTSS (RivaTuner Statistics Server), used by the FPS limiter.
const fs = require('fs');
const path = require('path');

function candidateDirs() {
  const out = [];
  for (const d of 'CDEFGH') {
    out.push(`${d}:\\Program Files (x86)\\RivaTuner Statistics Server`);
    out.push(`${d}:\\Program Files\\RivaTuner Statistics Server`);
  }
  return out;
}

function findRtss() {
  for (const d of candidateDirs()) {
    try { if (fs.existsSync(path.join(d, 'RTSS.exe'))) return d; } catch {}
  }
  return null;
}

// Sets Limit=<n> inside the [Framerate] section of an RTSS profile (creating it if needed).
function patchIni(text, limit) {
  const lines = text ? text.split(/\r?\n/) : [];
  let inSec = false, secIdx = -1, set = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (/^\[.*\]$/.test(t)) {
      if (inSec && !set) { lines.splice(i, 0, `Limit=${limit}`); set = true; break; }
      inSec = t.toLowerCase() === '[framerate]';
      if (inSec) secIdx = i;
    } else if (inSec && /^limit\s*=/i.test(t)) {
      lines[i] = `Limit=${limit}`;
      set = true;
      break;
    }
  }
  if (!set) {
    if (secIdx >= 0) lines.splice(secIdx + 1, 0, `Limit=${limit}`);
    else lines.push('[Framerate]', `Limit=${limit}`);
  }
  return lines.join('\r\n').replace(/\s*$/, '') + '\r\n';
}

// Reads the current Limit value from the [Framerate] section (null when absent).
function readLimit(text) {
  let inSec = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim();
    if (/^\[.*\]$/.test(t)) inSec = t.toLowerCase() === '[framerate]';
    else if (inSec) { const m = t.match(/^limit\s*=\s*(\d+)/i); if (m) return parseInt(m[1], 10); }
  }
  return null;
}

module.exports = { findRtss, patchIni, readLimit };
