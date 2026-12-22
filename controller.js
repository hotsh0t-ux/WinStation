// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
// Watches for the Xbox Guide button and the PlayStation (PS) button while Win Station is hidden.
// The browser Gamepad API stops delivering input to hidden windows and never reports these
// buttons reliably, so a small PowerShell helper does it natively:
//   - Xbox: XInputGetStateEx (undocumented xinput ordinal 100), which exposes the Guide button.
//   - PlayStation: raw HID reports from Sony controllers (DualShock 4 / DualSense), read through
//     hid.dll. Button usage 13 on the Button page is the PS button.
// The helper prints "GUIDE xbox" / "GUIDE ps" lines, plus "S ..." and "D n" status lines.
const { spawn } = require('child_process');

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'

$srcX = @'
using System;
using System.Runtime.InteropServices;

public static class WSPad {
  [StructLayout(LayoutKind.Sequential)]
  struct XSTATE { public uint Packet; public ushort Buttons; public byte LT; public byte RT; public short LX; public short LY; public short RX; public short RY; }

  [DllImport("xinput1_4.dll", EntryPoint = "#100")]
  static extern int GetStateEx(int index, out XSTATE state);

  static bool[] prev = new bool[4];
  public static bool Failed = false;

  public static bool PollGuide() {
    bool hit = false;
    for (int i = 0; i < 4; i++) {
      XSTATE s;
      int r;
      try { r = GetStateEx(i, out s); } catch (Exception) { Failed = true; return false; }
      bool down = r == 0 && (s.Buttons & 0x0400) != 0;
      if (down && !prev[i]) hit = true;
      prev[i] = down;
    }
    return hit;
  }
}
'@

$srcH = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class WSHid {
  [StructLayout(LayoutKind.Sequential)]
  struct RIDL { public IntPtr hDevice; public uint dwType; }

  [StructLayout(LayoutKind.Sequential)]
  struct CAPS {
    public ushort Usage, UsagePage, InLen, OutLen, FeatLen;
    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)] public ushort[] Reserved;
    public ushort Nodes, InBtn, InVal, InIdx, OutBtn, OutVal, OutIdx, FeatBtn, FeatVal, FeatIdx;
  }

  [DllImport("user32.dll", SetLastError = true)]
  static extern uint GetRawInputDeviceList([Out] RIDL[] list, ref uint count, uint size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetRawInputDeviceInfo(IntPtr h, uint cmd, System.Text.StringBuilder data, ref uint size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sec, uint disp, uint flags, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadFile(IntPtr h, byte[] buf, uint n, out uint read, IntPtr ov);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);
  [DllImport("hid.dll")]
  static extern bool HidD_GetPreparsedData(IntPtr h, out IntPtr pp);
  [DllImport("hid.dll")]
  static extern bool HidD_FreePreparsedData(IntPtr pp);
  [DllImport("hid.dll")]
  static extern int HidP_GetCaps(IntPtr pp, out CAPS caps);
  [DllImport("hid.dll")]
  static extern int HidP_GetUsages(int type, ushort page, ushort link, [Out] ushort[] list, ref uint len, IntPtr pp, byte[] report, uint reportLen);

  static HashSet<string> open = new HashSet<string>();
  static HashSet<string> ignore = new HashSet<string>();
  static readonly object gate = new object();
  public static int Presses = 0;
  public static int Devices = 0;

  public static void Scan() {
    uint count = 0;
    uint sz = (uint)Marshal.SizeOf(typeof(RIDL));
    if (GetRawInputDeviceList(null, ref count, sz) != 0 || count == 0) return;
    RIDL[] list = new RIDL[count];
    if (GetRawInputDeviceList(list, ref count, sz) == uint.MaxValue) return;
    foreach (RIDL d in list) {
      if (d.dwType != 2) continue;
      uint n = 0;
      GetRawInputDeviceInfo(d.hDevice, 0x20000007, null, ref n);
      if (n == 0) continue;
      System.Text.StringBuilder sb = new System.Text.StringBuilder((int)n);
      if (GetRawInputDeviceInfo(d.hDevice, 0x20000007, sb, ref n) == uint.MaxValue) continue;
      string path = sb.ToString();
      if (path.IndexOf("VID_054C", StringComparison.OrdinalIgnoreCase) < 0) continue;
      lock (gate) {
        if (open.Contains(path) || ignore.Contains(path)) continue;
        open.Add(path);
      }
      string p = path;
      Thread t = new Thread(delegate() { Run(p); });
      t.IsBackground = true;
      t.Start();
    }
  }

  static void Run(string path) {
    IntPtr h = CreateFile(path, 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (h == new IntPtr(-1)) { lock (gate) { open.Remove(path); } return; }
    IntPtr pp = IntPtr.Zero;
    bool counted = false;
    try {
      if (!HidD_GetPreparsedData(h, out pp)) return;
      CAPS caps;
      if (HidP_GetCaps(pp, out caps) != 0x110000) return;
      bool pad = caps.UsagePage == 1 && (caps.Usage == 4 || caps.Usage == 5);
      if (!pad || caps.InLen == 0) { lock (gate) { ignore.Add(path); } return; }
      Interlocked.Increment(ref Devices);
      counted = true;
      byte[] buf = new byte[caps.InLen];
      ushort[] usages = new ushort[64];
      bool prev = false;
      while (true) {
        uint read;
        if (!ReadFile(h, buf, (uint)buf.Length, out read, IntPtr.Zero)) break;
        if (read == 0) continue;
        uint len = (uint)usages.Length;
        bool ps = false;
        if (HidP_GetUsages(0, 9, 0, usages, ref len, pp, buf, caps.InLen) == 0x110000) {
          for (int i = 0; i < len; i++) { if (usages[i] == 13) { ps = true; break; } }
        }
        if (ps && !prev) Interlocked.Increment(ref Presses);
        prev = ps;
      }
    } catch (Exception) {
    } finally {
      if (counted) Interlocked.Decrement(ref Devices);
      if (pp != IntPtr.Zero) HidD_FreePreparsedData(pp);
      CloseHandle(h);
      lock (gate) { open.Remove(path); }
    }
  }
}
'@

$srcF = @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class WSFocus {
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr h, bool alt);
  [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(int pid);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  static long pending = 0;
  public static long Take() { return Interlocked.Exchange(ref pending, 0); }

  // Reads "FOCUS <hwnd>" lines sent by Win Station on stdin.
  public static void StartReader() {
    Thread t = new Thread(delegate() {
      try {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
          if (line.StartsWith("FOCUS ")) {
            long v;
            if (long.TryParse(line.Substring(6).Trim(), out v)) Interlocked.Exchange(ref pending, v);
          }
        }
      } catch (Exception) { }
    });
    t.IsBackground = true;
    t.Start();
  }

  // Windows only lets the process that last received input take the foreground. A synthetic
  // key tap (F24, which does nothing) plus attaching to the current foreground thread gets us that right.
  public static void Force(long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    AllowSetForegroundWindow(-1);
    keybd_event(0x87, 0, 0, UIntPtr.Zero);
    keybd_event(0x87, 0, 2, UIntPtr.Zero);
    IntPtr fg = GetForegroundWindow();
    uint pid;
    uint fgThread = GetWindowThreadProcessId(fg, out pid);
    uint me = GetCurrentThreadId();
    bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
    BringWindowToTop(h);
    SetForegroundWindow(h);
    if (GetForegroundWindow() != h) SwitchToThisWindow(h, true);
    if (attached) AttachThreadInput(me, fgThread, false);
  }
}
'@

$xOk = $false
$hOk = $false
$fOk = $false
try { Add-Type -TypeDefinition $srcX -Language CSharp; $xOk = $true } catch { }
try { Add-Type -TypeDefinition $srcH -Language CSharp; $hOk = $true } catch { }
try { Add-Type -TypeDefinition $srcF -Language CSharp; [WSFocus]::StartReader(); $fOk = $true } catch { }
[Console]::Out.WriteLine('S xinput ' + $(if ($xOk) { 'ok' } else { 'fail' }))
[Console]::Out.WriteLine('S hid ' + $(if ($hOk) { 'ok' } else { 'fail' }))

$lastP = 0
$lastDev = -1
$tick = 0
while ($true) {
  try {
    if ($fOk) { $f = [WSFocus]::Take(); if ($f -ne 0) { [WSFocus]::Force($f) } }
    if ($xOk) {
      if ([WSPad]::PollGuide()) { [Console]::Out.WriteLine('GUIDE xbox') }
      if ([WSPad]::Failed) { $xOk = $false; [Console]::Out.WriteLine('S xinput fail') }
    }
    if ($hOk) {
      if (($tick % 50) -eq 0) { [WSHid]::Scan() }
      $p = [WSHid]::Presses
      if ($p -ne $lastP) { $lastP = $p; [Console]::Out.WriteLine('GUIDE ps') }
      $d = [WSHid]::Devices
      if ($d -ne $lastDev) { $lastDev = $d; [Console]::Out.WriteLine('D ' + $d) }
    }
  } catch { }
  $tick++
  Start-Sleep -Milliseconds 60
}
`;

let ps = null, cb = null, stopped = true, restartTimer = null, startedAt = 0, fails = 0, lastPress = 0;
const status = { xinput: 'starting', hid: 'starting', devices: 0 };

function launch() {
  status.xinput = 'starting';
  status.hid = 'starting';
  startedAt = Date.now();
  try {
    const enc = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    ps = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { windowsHide: true });
  } catch { ps = null; status.xinput = status.hid = 'fail'; return; }
  const me = ps;
  let buf = '';
  me.stdout.on('data', d => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const raw of lines) {
      const l = raw.trim();
      if (l === 'GUIDE xbox' || l === 'GUIDE ps') {
        const now = Date.now();
        if (now - lastPress > 500) { lastPress = now; if (cb) cb(l.slice(6)); }
      } else if (l.startsWith('S xinput ')) status.xinput = l.slice(9);
      else if (l.startsWith('S hid ')) status.hid = l.slice(6);
      else if (l.startsWith('D ')) status.devices = parseInt(l.slice(2), 10) || 0;
    }
  });
  me.stderr.on('data', () => {});
  const ended = () => {
    if (ps === me) ps = null;
    if (Date.now() - startedAt < 5000) fails++;
    if (!stopped && fails < 3) restartTimer = setTimeout(launch, 3000);
    else if (!stopped) status.xinput = status.hid = 'fail';
  };
  me.on('error', ended);
  me.on('exit', ended);
}

function start(onPress) {
  if (!stopped) return;
  stopped = false;
  fails = 0;
  cb = onPress;
  launch();
}

// Asks the helper to force the Win Station window to the foreground (so it gets keyboard and controller input).
function focusWindow(hwnd) {
  try { if (ps && ps.stdin && ps.stdin.writable) ps.stdin.write('FOCUS ' + hwnd + '\n'); } catch {}
}

function stop() {
  stopped = true;
  clearTimeout(restartTimer);
  try { if (ps) ps.kill(); } catch {}
  ps = null;
  cb = null;
}

module.exports = { start, stop, focusWindow, status: () => ({ ...status }) };
