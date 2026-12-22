// Win Station, Copyright (c) 2026 Khaled.
// Licensed under the GNU General Public License v3.0 (GPL-3.0-only). See the LICENSE file.
const $ = id => document.getElementById(id);
const pct = v => (v == null ? 'N/A' : Math.round(v) + '%');
const deg = v => (v == null ? 'N/A' : Math.round(v) + '°C');
const gb = v => (v == null ? '?' : v.toFixed(1));

// The overlay window is loaded with ?pos=top-left etc. so the box hugs the right screen corner.
const pos = new URLSearchParams(location.search).get('pos') || 'top-left';
document.body.classList.toggle('r', pos.endsWith('right'));
document.body.classList.toggle('b', pos.startsWith('bottom'));

function put(id, text, hot) {
  const e = $(id);
  e.textContent = text;
  e.classList.toggle('hot', !!hot);
}

// Tells you why a reading is missing, so you know what to start or fix.
function hints(s) {
  const h = [];
  switch (s.rtssState) {
    case 0: h.push('FPS: RTSS is not running. Start RTSS (RivaTuner Statistics Server).'); break;
    case 1: h.push('FPS: RTSS is running but no game is hooked yet. Start a game (or check RTSS is allowed to hook it).'); break;
    case 3: h.push('FPS: RTSS is running as administrator. Run Win Station as administrator too.'); break;
    case 4: h.push('FPS: RTSS data could not be read. Try updating RTSS.'); break;
  }
  if (s.cpuTemp == null) {
    if (s.lhm === 1) h.push('CPU temp: run LibreHardwareMonitor as administrator.');
    else if (s.lhm === 0) h.push('CPU temp: start LibreHardwareMonitor.');
  }
  return h;
}

api.onStats(s => {
  $('fps').textContent = s.fps ? Math.round(s.fps) : '--';
  put('cpu', `${pct(s.cpu)}  ${deg(s.cpuTemp)}`, s.cpu > 90 || s.cpuTemp > 90);
  put('gpu', `${pct(s.gpu)}  ${deg(s.gpuTemp)}`, s.gpu > 98 || s.gpuTemp > 85);
  put('ram', `${gb(s.ramUsed)} / ${gb(s.ramTotal)} GB`, s.ramTotal && s.ramUsed / s.ramTotal > 0.92);
  put('vram', s.vramUsed == null ? 'N/A' : `${gb(s.vramUsed)} / ${gb(s.vramTotal)} GB`, s.vramTotal && s.vramUsed / s.vramTotal > 0.95);
  $('hint').textContent = hints(s).join('\n');
});
