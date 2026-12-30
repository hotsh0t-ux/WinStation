// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
// Play time for games started through another launcher (Steam, Epic), where we never see the game's process.
// While such a game is running, a PowerShell helper prints RUN or IDLE every few seconds. It looks for:
//   - Steam: the "running" values Steam keeps in the registry.
//   - Any launcher: a process whose exe is inside the game's folder.
const path = require('path');
const { spawn } = require('child_process');

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class WSProc {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref uint size);
  // Limited access is enough here, so this also works for games running as administrator.
  public static string PathOf(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      StringBuilder sb = new StringBuilder(2048);
      uint n = 2048;
      return QueryFullProcessImageName(h, 0, sb, ref n) ? sb.ToString() : "";
    } finally { CloseHandle(h); }
  }
}
'@

$dir = $env:WS_GAME_DIR
$appid = $env:WS_GAME_APPID

function Test-Running {
  if ($appid) {
    $steam = 'HKCU:\Software\Valve\Steam'
    if ([string](Get-ItemProperty $steam).RunningAppID -eq $appid) { return $true }
    if ((Get-ItemProperty "$steam\Apps\$appid").Running -eq 1) { return $true }
  }
  if ($dir) {
    foreach ($p in [Diagnostics.Process]::GetProcesses()) {
      if ($p.ProcessName -match 'crash|helper|updater|cefsub|webview') { continue }
      if ([WSProc]::PathOf($p.Id).StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    }
  }
  return $false
}

while ($true) {
  $line = if (Test-Running) { 'RUN' } else { 'IDLE' }
  try { [Console]::Out.WriteLine($line) } catch { exit } # Win Station is gone
  Start-Sleep -Seconds 5
}
`;

const START_TIMEOUT = 15 * 60 * 1000; // the launcher may update the game first
const IDLE_LIMIT = 4;                 // quiet checks in a row before the game counts as closed
const MAX_GAP = 30 * 1000;            // longer gaps mean the PC was asleep
const SAVE_EVERY = 60 * 1000;

const sessions = new Map();

// Turns RUN / IDLE lines into play time. Returns false once the session is over.
function createCounter(onTime, startedAt) {
  let last = null, idle = 0, ms = 0;
  const flush = () => {
    const s = Math.floor(ms / 1000);
    if (s > 0) { ms -= s * 1000; onTime(s); }
  };
  return {
    flush,
    line(l, now) {
      if (l === 'RUN') {
        if (last !== null) ms += Math.min(MAX_GAP, Math.max(0, now - last));
        last = now;
        idle = 0;
        if (ms >= SAVE_EVERY) flush();
        return true;
      }
      if (l !== 'IDLE') return true;
      if (last === null) return now - startedAt < START_TIMEOUT;
      return ++idle < IDLE_LIMIT;
    },
  };
}

// game: { id, dir, appid }. onTime(seconds) is called about once a minute, onEnd() when the game closes.
function track(game, onTime, onEnd) {
  if (sessions.has(game.id) || (!game.dir && !game.appid)) return;
  const dir = game.dir ? path.resolve(game.dir).replace(/\\+$/, '') + '\\' : '';
  const counter = createCounter(onTime, Date.now());
  let ps;
  try {
    const enc = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    ps = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, WS_GAME_DIR: dir, WS_GAME_APPID: game.appid || '' },
    });
  } catch { return; }
  let over = false, buf = '';
  const end = () => {
    if (over) return;
    over = true;
    sessions.delete(game.id);
    counter.flush();
    try { ps.kill(); } catch {}
    if (onEnd) onEnd();
  };
  sessions.set(game.id, end);
  ps.stdout.on('data', d => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const l of lines) if (!over && !counter.line(l.trim(), Date.now())) end();
  });
  ps.on('error', end);
  ps.on('exit', end);
}

function stopAll() { for (const end of [...sessions.values()]) end(); }

module.exports = { track, stopAll, createCounter };
