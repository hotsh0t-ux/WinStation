// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
// Hardware sensors for the Win Station performance overlay.
// - CPU usage and RAM come from Node's os module.
// - GPU usage / temperature / VRAM come from nvidia-smi when it exists (NVIDIA),
//   otherwise from Windows performance counters (any GPU, no temperature).
// - CPU temperature (and GPU temperature on non-NVIDIA cards) is read from
//   LibreHardwareMonitor / OpenHardwareMonitor if one of them is running.
// - FPS is read from RTSS (RivaTuner Statistics Server) shared memory.
const os = require('os');
const { spawn } = require('child_process');

// One long-lived PowerShell process prints a CSV line every cycle:
// gpuUtil,vramUsedMB,vramTotalMB,cpuTemp,gpuTemp,rtssState,fps,lhmState
// rtssState: 0 not running, 1 running but no game hooked, 2 FPS ok, 3 access denied, 4 unreadable
// lhmState: 0 no HardwareMonitor data, 1 running but no CPU temperature (needs admin), 2 ok
const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Core
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class WSFg {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static uint Pid() { uint p; GetWindowThreadProcessId(GetForegroundWindow(), out p); return p; }
}
'@

$max = 0
$k = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11cd-bfc1-08002be10318}\0*'
foreach ($x in $k) {
  $v = $x.'HardwareInformation.qwMemorySize'
  if (($v -is [long]) -or ($v -is [uint64])) { if ($v -gt $max) { $max = $v } }
}
$total = [math]::Round($max / 1MB)

function Get-RtssFps {
  $ErrorActionPreference = 'Stop'
  $mmf = $null
  try {
    $mmf = [System.IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting('RTSSSharedMemoryV2', [System.IO.MemoryMappedFiles.MemoryMappedFileRights]::Read)
  } catch {
    if ($_.Exception.ToString() -match 'Unauthorized') { return @(3, 0) }
    return @(0, 0)
  }
  try {
    $v = $mmf.CreateViewAccessor(0, 0, [System.IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read)
    $sig = $v.ReadUInt32(0)
    if ($sig -ne 0x52545353 -and $sig -ne 0x53535452) { return @(4, 0) }
    $esz = $v.ReadUInt32(8)
    $off = $v.ReadUInt32(12)
    $cnt = $v.ReadUInt32(16)
    $fg = [WSFg]::Pid()
    $now = [int64](([int64][Environment]::TickCount) -band 0xFFFFFFFFL)
    $best = 0
    $bestAge = [int64]::MaxValue
    $fgFps = 0
    for ($i = 0; $i -lt $cnt; $i++) {
      $b = $off + $i * $esz
      $p2 = $v.ReadUInt32($b)
      if ($p2 -eq 0) { continue }
      $t0 = [int64]$v.ReadUInt32($b + 268)
      $t1 = [int64]$v.ReadUInt32($b + 272)
      $fr = [int64]$v.ReadUInt32($b + 276)
      $age = (($now - $t1) + 4294967296) % 4294967296
      if ($age -gt 3000 -or $fr -le 0 -or $t1 -le $t0) { continue }
      $fps = 1000.0 * $fr / ($t1 - $t0)
      if ($p2 -eq $fg) { $fgFps = $fps }
      if ($age -lt $bestAge) { $bestAge = $age; $best = $fps }
    }
    if ($fgFps -gt 0) { return @(2, [math]::Round($fgFps)) }
    if ($best -gt 0) { return @(2, [math]::Round($best)) }
    return @(1, 0)
  } catch { return @(4, 0) }
  finally { if ($mmf) { $mmf.Dispose() } }
}

$nv = [bool](Get-Command nvidia-smi -ErrorAction SilentlyContinue)

while ($true) {
  $u = 0
  $m = 0
  if (-not $nv) {
    $e = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object { $_.Name -like '*engtype_3D*' })
    $u = ($e | Measure-Object UtilizationPercentage -Sum).Sum
    $m = (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Measure-Object DedicatedUsage -Sum).Sum
  }

  $cpuT = ''
  $gpuT = ''
  $lhm = 0
  foreach ($ns in 'root\LibreHardwareMonitor', 'root\OpenHardwareMonitor') {
    $all = @(Get-CimInstance -Namespace $ns -ClassName Sensor)
    if ($all.Count -gt 0) {
      $lhm = 1
      $s = @($all | Where-Object { $_.SensorType -eq 'Temperature' })
      $c = @($s | Where-Object { $_.Identifier -match 'cpu' })
      $p = $c | Where-Object { $_.Name -match 'Package|Tctl|Tdie|Average' } | Select-Object -First 1
      if (-not $p) { $p = $c | Select-Object -First 1 }
      if ($p) { $cpuT = [math]::Round($p.Value); $lhm = 2 }
      $g = $s | Where-Object { $_.Identifier -match 'gpu' } | Select-Object -First 1
      if ($g) { $gpuT = [math]::Round($g.Value) }
      break
    }
  }

  $r = Get-RtssFps
  [Console]::Out.WriteLine(('{0},{1},{2},{3},{4},{5},{6},{7}' -f [math]::Min(100, [int]$u), [math]::Round($m / 1MB), $total, $cpuT, $gpuT, $r[0], $r[1], $lhm))
  Start-Sleep -Milliseconds 1000
}
`;

let timer = null, ps = null, smi = null, onStats = null, prevCpu = null;
let psData = {}, smiData = {};

const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };

function cpuSample() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    for (const k in c.times) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

function startPs() {
  try {
    const enc = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    ps = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { windowsHide: true });
  } catch { ps = null; return; }
  let buf = '';
  ps.stdout.on('data', d => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    const last = lines.filter(Boolean).pop();
    if (!last) return;
    const p = last.trim().split(',');
    if (p.length >= 8) {
      psData = { gpu: num(p[0]), vramUsed: num(p[1]), vramTotal: num(p[2]), cpuTemp: num(p[3]), gpuTemp: num(p[4]), rtssState: num(p[5]), fps: num(p[6]), lhm: num(p[7]) };
    }
  });
  ps.stderr.on('data', () => {});
  ps.on('error', () => { ps = null; });
  ps.on('exit', () => { ps = null; });
}

function startSmi() {
  try {
    smi = spawn('nvidia-smi', ['--query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total', '--format=csv,noheader,nounits', '-l', '1'], { windowsHide: true });
  } catch { smi = null; return; }
  smi.stdout.on('data', d => {
    const line = d.toString().split(/\r?\n/).find(l => l.trim());
    if (!line) return;
    const p = line.split(',').map(num);
    if (p.length >= 4 && p[0] !== null) smiData = { gpu: p[0], gpuTemp: p[1], vramUsed: p[2], vramTotal: p[3] };
  });
  smi.stderr.on('data', () => {});
  smi.on('error', () => { smi = null; });
  smi.on('exit', () => { smi = null; });
}

function tick() {
  const c = cpuSample();
  let cpu = null;
  if (prevCpu) {
    const dt = c.total - prevCpu.total, di = c.idle - prevCpu.idle;
    if (dt > 0) cpu = Math.round(100 * (1 - di / dt));
  }
  prevCpu = c;
  const ramTotal = os.totalmem();
  const ramUsed = ramTotal - os.freemem();
  const vu = smiData.vramUsed ?? psData.vramUsed ?? null;
  const vt = (smiData.vramTotal ?? psData.vramTotal) || null;
  const out = {
    cpu,
    cpuTemp: psData.cpuTemp ?? null,
    gpu: smiData.gpu ?? psData.gpu ?? null,
    gpuTemp: smiData.gpuTemp ?? psData.gpuTemp ?? null,
    ramUsed: ramUsed / 2 ** 30,
    ramTotal: ramTotal / 2 ** 30,
    vramUsed: vu === null ? null : vu / 1024,
    vramTotal: vt === null ? null : vt / 1024,
    fps: psData.rtssState === 2 ? psData.fps : null,
    rtssState: psData.rtssState ?? null,
    lhm: psData.lhm ?? null,
  };
  if (onStats) onStats(out);
}

function start(cb) {
  if (timer) return;
  onStats = cb;
  prevCpu = null; psData = {}; smiData = {};
  startPs();
  startSmi();
  timer = setInterval(tick, 1000);
  tick();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  try { if (ps) ps.kill(); } catch {}
  try { if (smi) smi.kill(); } catch {}
  ps = null; smi = null; onStats = null;
}

module.exports = { start, stop };
