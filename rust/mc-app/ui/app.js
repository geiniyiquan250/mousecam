/* ============================================================
   MouseCam — editor front-end
   ============================================================ */
/* Transport shim: the same UI runs inside Tauri (IPC) or in a plain browser
   against the local demo server. Only this block differs. */
const T = window.__TAURI__;
const IS_TAURI = !!(T && T.core);

async function httpInvoke(cmd, args) {
  const r = await fetch('/api/' + cmd, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
  });
  const j = await r.json();
  if (!j.ok) throw j.error;
  return j.data;
}

// Frontend failures are invisible unless someone has DevTools open, so they go
// into the same log file as the Rust side.
function logUi(level, msg) {
  try {
    if (IS_TAURI) {
      T.core.invoke('log_event', { level, msg: String(msg) }).catch(() => {});
    }
  } catch (_) { /* logging must never throw */ }
}

window.addEventListener('error', (e) => {
  logUi('error', `JS 异常: ${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`);
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e && e.reason;
  logUi('error', `未处理的 Promise 拒绝: ${(r && (r.stack || r.message)) || r}`);
});
const _consoleError = console.error.bind(console);
console.error = (...a) => {
  _consoleError(...a);
  logUi('error', a.map((x) => (x && x.stack) || String(x)).join(' '));
};

// Commands that are expected to fail now and then (the preview poller runs
// before the engine is ready) would otherwise flood the log at 8 lines/second.
// media_path fails for every clip that has no proxy yet, which is normal.
// preview_frame used to be silenced because it fails at 8 Hz while the engine
// warms up; the Rust logger collapses identical consecutive lines, so it is safe
// to surface now - and a preview that stops producing frames must not be silent.
const QUIET_CALLS = new Set(['record_status', 'hud_get', 'hud_get_config', 'media_path', 'still', 'heartbeat']);

function traced(fn) {
  return async (cmd, args) => {
    try {
      return await fn(cmd, args);
    } catch (e) {
      if (!QUIET_CALLS.has(cmd)) logUi('error', `调用 ${cmd} 失败: ${e}`);
      throw e;
    }
  };
}

const invoke = traced(IS_TAURI ? T.core.invoke.bind(T.core) : httpInvoke);
const getWin = () => (IS_TAURI ? T.window.getCurrentWindow() : null);
const mediaUrl = IS_TAURI
  ? (p) => T.core.convertFileSrc(p)
  : (p) => '/media?p=' + encodeURIComponent(p);

const $ = (id) => document.getElementById(id);

/* ---------------- state ---------------- */
const state = {
  clips: [],
  clip: null,
  track: [],
  bake: null,          // { frames, fps, duration, mon, path, ticks }
  frame: 0,
  playing: false,
  zoom: 0,
  tlPan: null,          // left edge in seconds once the user pans by hand
  dragHint: null,       // {t} while a trim handle is being dragged
  clicks: [],           // times of left-button presses, for snapping
  undoStack: [],
  redoStack: [],
  edit: {
    zoom: 1.0,
    expand: 1.2,
    threshold: 3400,
    smooth: 66,
    resp: 35,
    follow: 1.0,
    look: 60,
    dz: 7,
    cs: 60,
    clk: 1,
    aspect: 0,
    aspect_w: 16,
    aspect_h: 9,
    width: 1080,
  },
  stillInFlight: false,
  stillPending: false,
  dirty: false,
  trims: [],            // [{a, b}, ...] kept ranges; empty = whole clip
  speeds: [],           // [{a, b, speed}, ...] speed regions, source seconds
  speedSel: -1,         // index of the region whose slider is showing
  // Only one region may have its edges unlocked at a time. Dragging a boundary
  // used to hit whichever happened to be nearest, which made adjacent regions
  // impossible to adjust without disturbing the other.
  speedEdit: -1,
  kfs: [],              // [{t, x, y}] manual follow points
  kfMode: false,
  trimMode: false,
  speedMode: false,
  loop: false,
  monitor: 0,
  lastToggle: 0,
  hotkeys: null,
  hw: false,
  recFps: 30,           // 30 or 60; the capture rate, fixed for the whole take
  nvenc: null,
  appSettings: null,
  recording: false,
  recDir: '',
  recTimer: 0,
  proxyPath: '',
  proxyBusy: false,
  proxyReady: false,
  proxyStale: false,
  useVideo: false,
  previewHeight: 480,
  // Baked proxy segments, in output seconds: [{start, duration, path}]. The
  // proxy is built around the playhead rather than end to end, so only part of
  // a long take is normally ready.
  proxySegs: [],
  proxyManifest: null,
  proxySeg: null,       // the segment the active element is playing
  proxyActive: 'a',     // which <video> is showing: 'a' or 'b'
  proxyBaking: null,    // {from, to} while a segment is being rendered
  // Baked stills, keyed by output second. A still costs one ffmpeg decode
  // (~250 ms); replaying the same stretch would otherwise pay that again for
  // every frame. Dropped whenever the edit changes.
  stillCache: new Map(),
  stillCacheBytes: 0,
  stillCacheKey: '',
};

const DEFAULTS = { ...state.edit };

// Camera parameters are a preference, not a per-project setting: retyping nine
// values every launch is the thing that makes a tool tiring to use.
const PARAMS_KEY = 'mc.params';
const SAVED_PARAMS = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(PARAMS_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
})();

function loadSavedParams() {
  const e = SAVED_PARAMS.edit;
  if (e && typeof e === 'object') {
    for (const k of Object.keys(DEFAULTS)) {
      if (typeof e[k] === 'number' && Number.isFinite(e[k])) state.edit[k] = e[k];
    }
  }
  try {
    outputSize(state.edit);
  } catch (e) {
    for (const k of ['aspect', 'aspect_w', 'aspect_h', 'width']) state.edit[k] = DEFAULTS[k];
    toast('已忽略无效的画面比例记忆：' + e.message, 4000);
  }
}

function saveParams() {
  try {
    localStorage.setItem(PARAMS_KEY, JSON.stringify({ edit: state.edit, hud: hudCfg }));
  } catch {}
}

const ASPECTS = [
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['1:1', 1],
  ['4:3', 4 / 3],
  ['21:9', 21 / 9],
  ['3:2', 3 / 2],
];
const CUSTOM_ASPECT = ASPECTS.length;

function outputSize(e, width = e.width) {
  if (!Number.isInteger(e.aspect) || e.aspect < 0 || e.aspect > CUSTOM_ASPECT) {
    throw new Error('未知画面比例');
  }
  let h;
  if (e.aspect === CUSTOM_ASPECT) {
    if (![e.aspect_w, e.aspect_h].every((v) => Number.isFinite(v) && v > 0)) {
      throw new Error('比例的宽和高必须是正数');
    }
    const ratio = e.aspect_w / e.aspect_h;
    if (!Number.isFinite(ratio) || !Number.isFinite(Math.fround(ratio)) || Math.fround(ratio) <= 0) {
      throw new Error('自定义比例超出支持范围');
    }
    h = Math.round(width / ratio);
  } else {
    h = Math.round(Math.fround(Math.fround(width) / Math.fround(ASPECTS[e.aspect][1])));
  }
  if (!Number.isInteger(width) || width < 16 || width > 8192 || !Number.isFinite(h) || h < 16 || h > 8192) {
    throw new Error('输出宽高须在 16～8192 像素之间，请调整宽度或比例');
  }
  const w = width & ~1;
  h &= ~1;
  if (w * h > 16777216) throw new Error('输出总像素不能超过 16,777,216，请减小宽度或调整比例');
  return [w, h];
}

/* ---------------- utils ---------------- */
function tc(t) {
  if (!isFinite(t)) t = 0;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

function toast(msg, ms = 1800) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function editText() {
  const e = state.edit;
  const lines = [
    `zoom ${e.zoom}`,
    `expand ${e.expand}`,
    `threshold ${e.threshold}`,
    `smooth ${e.smooth}`,
    `resp ${e.resp}`,
    `follow ${e.follow}`,
    `look ${e.look}`,
    `dz ${e.dz}`,
    `cs ${e.cs}`,
    `clk ${e.clk ? 1 : 0}`,
    `aspect ${e.aspect}`,
    `aspect_custom ${e.aspect_w} ${e.aspect_h}`,
    `width ${e.width}`,
  ];
  for (const t of state.trims) lines.push(`trim ${t.a.toFixed(3)} ${t.b.toFixed(3)}`);
  for (const v of state.speeds) lines.push(`speed ${v.a.toFixed(3)} ${v.b.toFixed(3)} ${v.speed.toFixed(3)}`);
  for (const k of state.kfs) lines.push(`kf ${k.t.toFixed(3)} ${Math.round(k.x)} ${Math.round(k.y)}`);
  return lines.join('\n');
}

function fmtRecTime(sec) {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`;
}

function setRecording(on) {
  state.recording = on;
  syncAspectControls();
  $('clipSel').disabled = on || !!state.clipLoading;
  const orb = $('recOrb');
  orb.classList.toggle('is-recording', on);
  $('recTime').classList.toggle('is-recording-time', on);
  $('recHint').textContent = on
    ? '正在录制 — 点击方形按钮停止'
    : `主显示器 · ${state.recFps} fps · 同时生成原片 / 跟拍 / 轨迹`;
  $('recState').textContent = on ? '录制中' : '待机';
  // The badge lives in the tab bar, so it stays visible on the edit tab:
  // recording is a global state, not a property of one page.
  const badge = $('recBadge');
  if (badge) {
    badge.classList.toggle('is-hidden', !on);
    if (!on) $('recBadgeTime').textContent = '00:00';
  }
  const sel = $('recMonitor');
  if (sel) sel.disabled = on;
  // The rate is fixed for the whole take, so it cannot change mid-recording.
  const fpsSel = $('recFps');
  if (fpsSel) fpsSel.disabled = on;
  paintRecHint();
  if (on) {
    state.recTimer = setInterval(async () => {
      try {
        const st = await invoke('record_status');
        if (st && st.recording) {
          $('recTime').textContent = fmtRecTime(st.elapsed);
          const bt = $('recBadgeTime');
          if (bt) bt.textContent = fmtRecTime(st.elapsed);
        }
      } catch {}
    }, 200);
  } else {
    clearInterval(state.recTimer);
  }
  const ht = $('hudToggle');
  if (ht) {
    ht.classList.toggle('is-disabled', on);
    ht.title = on ? '录制期间取景框自动隐藏' : '在屏幕上显示跟拍取景框（不会被录进去）';
  }
}

// Desktop duplication ignores WDA_EXCLUDEFROMCAPTURE, so a visible frame lands
// inside master.mp4 and camera.mp4. Hiding it for the duration of a recording is
// the only reliable way to keep the border out of the picture.
let hudSuspendedForRecording = false;
let hudSuspendHintShown = false;

async function suspendHudForRecording() {
  const btn = $('hudToggle');
  if (!btn || !btn.classList.contains('is-on')) return;
  hudSuspendedForRecording = true;
  btn.classList.remove('is-on');
  try { await invoke('hud_set', { enabled: false }); } catch {}
  if (!hudSuspendHintShown) {
    hudSuspendHintShown = true;
    toast('录制期间已隐藏取景框（否则会录进画面）', 2600);
  }
  // let the overlay process hide before the first frame is grabbed
  await new Promise((r) => setTimeout(r, 140));
}

async function restoreHudAfterRecording() {
  if (!hudSuspendedForRecording) return;
  hudSuspendedForRecording = false;
  const btn = $('hudToggle');
  if (btn) btn.classList.add('is-on');
  try { await invoke('hud_set', { enabled: true }); } catch {}
}

async function toggleRecord() {
  if (state.proxyBusy || state.clipLoading) return;
  state.lastToggle = Date.now();
  if (!state.recording) {
    if (!commitAspectDrafts()) return;
    try {
      await restoreHudAfterRecording();
      $('recWarn').textContent = '';
      await suspendHudForRecording();
      const dir = await invoke('record_start', {
        edit: editText(),
        monitor: state.monitor,
        hw: state.hw,
        audioSystem: $('recAudioSys') ? $('recAudioSys').checked : false,
        audioMic: $('recAudioMic') ? $('recAudioMic').checked : false,
        fps: state.recFps,
      });
      state.recDir = dir;
      $('recTime').textContent = '00:00.0';
      setRecording(true);
    } catch (e) {
      $('recWarn').textContent = '启动失败: ' + e;
    }
  } else {
    try {
      $('recHint').textContent = '正在写入文件…';
      const msg = await invoke('record_stop');
      setRecording(false);
      await restoreHudAfterRecording();
      state.proxyPath = '';
      await loadClips();
      if (state.recDir) {
        const c = state.clips.find((x) => x.dir === state.recDir);
        if (c) await selectClip(c.dir);
      }
      toast('录制完成 ' + msg, 3200);
      // Check the take before leaving: a frozen opening or a drifting audio
      // track is invisible until someone watches it, and by then it is too late
      // to simply record again.
      probeJustRecorded();
      document.querySelector('.tab[data-tab="edit"]').click();
    } catch (e) {
      setRecording(false);
      $('recWarn').textContent = '停止失败: ' + e;
    }
  }
}

// Runs the health report on the take that just finished and surfaces anything
// that would make it look wrong. Silent when the take is clean.
async function probeJustRecorded() {
  const dir = state.recDir;
  if (!dir) return;
  try {
    const report = await invoke('probe_clip', { dir });
    if (report && !report.good && report.issues && report.issues.length) {
      const line = report.issues.join('；');
      $('recWarn').textContent = '这段素材有问题：' + line;
      toast('录制完成，但' + line, 6000);
      logUi('warn', `体检: ${line} (${dir})`);
    } else if (report) {
      logUi('info', `体检通过: ${report.frames} 帧 / 补帧 ${report.duplicates}`);
    }
  } catch (e) {
    logUi('error', `体检失败: ${e}`);
  }
}

$('recOrb').onclick = toggleRecord;

// The global hotkey toggles recording inside the Rust side, so the page has to
// notice and catch up - otherwise it keeps showing 待机 while recording runs.
async function syncRecordingState() {
  if (!IS_TAURI) return;
  if (Date.now() - (state.lastToggle || 0) < 1500) return; // the button is driving
  let st;
  try {
    st = await invoke('record_status');
  } catch {
    return;
  }
  const on = !!(st && st.recording);
  if (on === state.recording) return;

  if (on) {
    state.recDir = st.dir || '';
    $('recTime').textContent = '00:00.0';
    setRecording(true);
    toast('已通过快捷键开始录制', 2000);
  } else {
    setRecording(false);
    await loadClips();
    if (state.recDir) {
      const c = state.clips.find((x) => x.dir === state.recDir);
      if (c) await selectClip(c.dir);
    }
    toast('录制已结束', 2400);
  }
}

setInterval(syncRecordingState, 800);

// The viewport cannot be larger than the screen, so on a small monitor the zoom
// slider stops doing anything. Say so instead of letting the take surprise you.
let fitTimer = 0;
function updateFitHint() {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(async () => {
    const el = $('recFitWarn');
    if (!el || !IS_TAURI) return;
    try {
      const fit = await invoke('viewport_fit', { edit: editText(), monitor: state.monitor });
      if (fit && fit.limited) {
        el.classList.remove('is-hidden');
        el.textContent = `缩放受限 ${fit.effective_zoom.toFixed(2)}×`;
        el.title = `屏幕 ${fit.monitor[2]}×${fit.monitor[3]} 放不下 ${Math.round(
          fit.requested[0]
        )}×${Math.round(fit.requested[1])} 的视口，实际为 ${Math.round(fit.actual[0])}×${Math.round(
          fit.actual[1]
        )}`;
      } else {
        el.classList.add('is-hidden');
      }
    } catch {}
  }, 120);
}

$('recHw').onchange = () => {
  state.hw = $('recHw').checked;
};

// Audio switches save themselves: they are a capture preference, not part of the
// clip, so there is nothing to re-bake when they change.
async function saveAudioPrefs() {
  const st = state.appSettings;
  if (!st) return;
  try {
    await invoke('set_app_settings', {
      capturesDir: st.configured || '',
      hw: !!st.hw,
      hud: !!st.hud,
      verbose: !!st.verbose,
      audioSystem: $('recAudioSys') ? $('recAudioSys').checked : false,
      audioMic: $('recAudioMic') ? $('recAudioMic').checked : false,
    });
    st.audioSys = $('recAudioSys') ? $('recAudioSys').checked : false;
    st.audioMic = $('recAudioMic') ? $('recAudioMic').checked : false;
  } catch (e) {
    logUi('error', `保存音频开关失败: ${e}`);
    toast('音频开关未能保存');
  }
}

// The capture rate survives a restart: it belongs to the machine, not to one
// take, and a 60 fps habit should not have to be re-chosen every launch.
try {
  state.recFps = Number(localStorage.getItem('mc.recFps')) === 60 ? 60 : 30;
} catch {}
{
  const fpsSel = $('recFps');
  if (fpsSel) {
    fpsSel.value = String(state.recFps);
    fpsSel.onchange = () => {
      state.recFps = Number(fpsSel.value) === 60 ? 60 : 30;
      try { localStorage.setItem('mc.recFps', String(state.recFps)); } catch {}
      paintRecHint();
    };
  }
}

for (const id of ['recAudioSys', 'recAudioMic']) {
  const box = $(id);
  if (box) box.onchange = saveAudioPrefs;
}

$('recMonitor').onchange = async (ev) => {
  state.monitor = Number(ev.target.value) || 0;
  paintRecHint();
  updateFitHint();
  await restartPreview();
};

const hudCfg = {
  thickness: 2,
  label: true,
  brackets: true,
  ...(SAVED_PARAMS.hud && typeof SAVED_PARAMS.hud === 'object' ? SAVED_PARAMS.hud : {}),
};

function pushHudConfig() {
  saveParams();
  if (!IS_TAURI) return;
  invoke('hud_set_config', {
    thickness: hudCfg.thickness,
    label: hudCfg.label,
    brackets: hudCfg.brackets,
  }).catch(() => {});
}

$('hudWidth').oninput = () => {
  hudCfg.thickness = Number($('hudWidth').value);
  $('hudWidthVal').textContent = hudCfg.thickness;
  pushHudConfig();
};
$('hudLabel').onchange = () => {
  hudCfg.label = $('hudLabel').checked;
  pushHudConfig();
};

  // reflect whatever was restored, otherwise the row lies about the frame width
  $('hudWidth').value = hudCfg.thickness;
  $('hudWidthVal').textContent = hudCfg.thickness;
  $('hudLabel').checked = !!hudCfg.label;
  if ($('hudBrackets')) $('hudBrackets').checked = !!hudCfg.brackets;
$('hudBrackets').onchange = () => {
  hudCfg.brackets = $('hudBrackets').checked;
  pushHudConfig();
};

$('hudToggle').onclick = async () => {
  // turning it back on mid-recording would write the border into the file
  if (state.recording) {
    toast('录制期间取景框会自动隐藏，停止后可重新打开', 2200);
    return;
  }
  const on = !$('hudToggle').classList.contains('is-on');
  $('hudToggle').classList.toggle('is-on', on);
  try {
    await invoke('hud_set', { enabled: on });
    state.hudOn = on;
    toast(on ? '取景框已开启' : '取景框已关闭', 1400);
  } catch (e) {
    toast('切换失败: ' + e);
  }
};

$('recReset').onclick = resetParams;

function fitInside(cw, ch, iw, ih) {
  let w = cw, h = w * (ih / iw);
  if (h > ch) { h = ch; w = h * (iw / ih); }
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

function sizeCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const parent = cv.parentElement;
  // clientWidth/Height = padding box; the canvas is absolutely positioned to
  // fill exactly that, and its CSS size is never touched (writing style.width
  // here used to feed a growth loop back into the parent).
  const pw = Math.floor(parent.clientWidth);
  const ph = Math.floor(parent.clientHeight);
  if (pw < 2 || ph < 2) {
    // The tab is hidden (display:none). Keep the existing backing store rather
    // than resizing it to 1x1, which used to leave a stretched single pixel.
    const ctx = cv.getContext('2d');
    if (!ctx) return { ctx, w: 1, h: 1 };
    ctx.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
    return { ctx, w: cv.width / (window.devicePixelRatio || 1), h: cv.height / (window.devicePixelRatio || 1) };
  }
  const w = Math.max(1, pw);
  const h = Math.max(1, ph);
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);
  if (cv.width !== bw || cv.height !== bh) {
    cv.width = bw;
    cv.height = bh;
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/* ---------------- window controls ---------------- */
if (IS_TAURI) {
  $('wbMin').onclick = () => getWin().minimize();
  $('wbMax').onclick = () => getWin().toggleMaximize();

  $('wbClose').onclick = () => getWin().close();
} else {
  // browser demo: no native chrome to drive
  document.querySelector('.winbtns').style.visibility = 'hidden';
  document.body.classList.add('is-web');
}

/* ---------------- app settings ---------------- */
async function loadAppSettings() {
  try {
    const [effective, configured, hw, hud, verbose, audioSys, audioMic] = await invoke('app_settings');
    state.appSettings = { effective, configured, hw, hud, verbose, audioSys, audioMic };
    const sysBox = $('recAudioSys');
    const micBox = $('recAudioMic');
    if (sysBox) sysBox.checked = !!audioSys;
    if (micBox) micBox.checked = !!audioMic;
  } catch (e) {
    // Never swallow this silently: a failed read here decides the output folder
    // and the default encode mode for the whole session.
    logUi('error', `读取设置失败: ${e}`);
    state.appSettings = null;
  }
  return state.appSettings;
}

function paintSettingsDialog() {
  const a = state.appSettings || {};
  $('setCaptures').value = a.configured || '';
  $('setCaptures').placeholder = a.effective || '默认位置';
  // When the configured folder cannot be written the engine falls back to
  // one that can; saying so here answers "why did my recordings go elsewhere".
  const configured = (a.configured || '').trim();
  const effective = (a.effective || '').trim();
  if (effective && configured && configured !== effective) {
    $('setCapturesHint').textContent = `该文件夹不可写（常见于安全软件拦截），实际使用：${effective}`;
    $('setCapturesHint').classList.add('is-warn');
  } else {
    $('setCapturesHint').textContent = `当前生效：${effective || '（未知）'}`;
    $('setCapturesHint').classList.remove('is-warn');
  }
  $('setHw').checked = !!a.hw;
  $('setHud').checked = !!a.hud;
  if ($('setVerbose')) $('setVerbose').checked = !!a.verbose;
  $('setAbout').textContent = `MouseCam ${state.version || ''} · 编辑页的素材列表来自上面的文件夹`;
}

$('wbSettings').onclick = async () => {
  await loadAppSettings();
  paintSettingsDialog();
  $('settingsModal').classList.remove('is-hidden');
};

$('setCancel').onclick = () => $('settingsModal').classList.add('is-hidden');
$('settingsModal').addEventListener('mousedown', (e) => {
  if (e.target === $('settingsModal')) $('settingsModal').classList.add('is-hidden');
});

if ($('setOpenLog')) {
  $('setOpenLog').onclick = async () => {
    try {
      await invoke('open_log');
    } catch (e) {
      toast('无法打开日志: ' + e, 3000);
    }
  };
}

$('setOpen').onclick = async () => {
  const p = $('setCaptures').value.trim() || (state.appSettings && state.appSettings.effective) || '';
  if (!p) return;
  try {
    await invoke('open_folder', { dir: p });
  } catch (e) {
    toast('无法打开文件夹: ' + e, 3000);
  }
};

$('setDefault').onclick = () => {
  $('setCaptures').value = '';
  $('setCaptures').placeholder = '默认位置';
};

$('setSave').onclick = async () => {
  const dir = $('setCaptures').value.trim();
  const hw = $('setHw').checked;
  const hud = $('setHud').checked;
  const verbose = $('setVerbose') ? $('setVerbose').checked : false;
  try {
    await invoke('set_app_settings', {
      capturesDir: dir,
      hw,
      hud,
      verbose,
      audioSystem: $('recAudioSys') ? $('recAudioSys').checked : false,
      audioMic: $('recAudioMic') ? $('recAudioMic').checked : false,
    });
    await loadAppSettings();
    // apply immediately where it is cheap to do so
    state.hw = !!hw && !!state.nvenc;
    const box = $('recHw');
    if (box) box.checked = state.hw;
    $('hudToggle').classList.toggle('is-on', !!hud);
    await invoke('hud_set', { enabled: !!hud });
    $('settingsModal').classList.add('is-hidden');
    await loadClips();
    toast('设置已保存', 2200);
  } catch (e) {
    toast('保存失败: ' + e, 4000);
  }
};

/* ---------------- tabs ---------------- */
const tabsEl = document.querySelector('.tabs');
const glider = document.querySelector('.tab-glider');

function moveGlider(btn) {
  glider.style.width = btn.offsetWidth + 'px';
  glider.style.transform = `translateX(${btn.offsetLeft - 3}px)`;
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.onclick = () => {
    if (!commitAspectDrafts()) return;
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    moveGlider(btn);
    const rec = btn.dataset.tab === 'record';
    $('stageEdit').classList.toggle('is-hidden', rec);
    $('stageRecord').classList.toggle('is-hidden', !rec);
    if (rec) enterRecordTab();
    else leaveRecordTab();
  };
});

/* ---------------- params ---------------- */
const PARAMS = [
  { key: 'zoom', label: '视口缩放', min: 0.5, max: 3, step: 0.01, fmt: (v) => v.toFixed(2) + '×' },
  { key: 'width', label: '宽度', type: 'select', options: [[854, '854'], [1080, '1080'], [1280, '1280'], [1440, '1440'], [1920, '1920']] },
  { key: 'aspect', label: '画面比例', type: 'select', options: [...ASPECTS.map((a, i) => [i, a[0]]), [CUSTOM_ASPECT, '自定义']] },
  { key: 'expand', label: '快移放大', min: 1, max: 3, step: 0.05, fmt: (v) => v.toFixed(2) + '×' },
  { key: 'threshold', label: '触发阈值', min: 200, max: 6000, step: 50, fmt: (v) => Math.round(v) + ' px/s' },
  { key: 'smooth', label: '平滑系数', min: 0, max: 100, step: 1, fmt: (v) => Math.round(v) },
  { key: 'resp', label: '速度响应', min: 0, max: 100, step: 1, fmt: (v) => Math.round(v) },
  { key: 'follow', label: '跟随速度', min: 0.4, max: 6, step: 0.1, fmt: (v) => v.toFixed(1) + ' Hz' },
  { key: 'look', label: '前瞻量', min: 0, max: 300, step: 5, fmt: (v) => Math.round(v) + ' ms' },
  { key: 'dz', label: '稳定死区', min: 0, max: 15, step: 1, fmt: (v) => Math.round(v) + '%' },
  { key: 'cs', label: '光标平滑', min: 0, max: 250, step: 5, fmt: (v) => Math.round(v) + ' ms' },
  { key: 'clk', label: '点击强调', type: 'check' },
];

function buildAspectFields(wrap) {
  const group = document.createElement('div');
  group.className = 'aspect-custom';
  const inputs = ['aspect_w', 'aspect_h'].map((key, i) => {
    const label = document.createElement('label');
    label.textContent = i === 0 ? '宽' : '高';
    const input = document.createElement('input');
    input.type = 'number';
    input.step = 'any';
    input.min = '0';
    input.required = true;
    input.dataset.aspectPart = key;
    input.setAttribute('aria-label', i === 0 ? '自定义比例宽' : '自定义比例高');
    label.appendChild(input);
    group.appendChild(label);
    return input;
  });
  const error = document.createElement('span');
  error.className = 'aspect-error';
  error.setAttribute('role', 'alert');
  const reset = () => {
    inputs.forEach((el) => {
      el.value = state.edit[el.dataset.aspectPart];
      el.removeAttribute('aria-invalid');
    });
    delete group.dataset.dirty;
    error.textContent = '';
  };
  group.commit = () => {
    if (!group.isConnected || !group.dataset.dirty) return true;
    if (state.edit.aspect !== CUSTOM_ASPECT || state.recording || state.clipLoading) {
      reset();
      return true;
    }
    const next = { ...state.edit };
    inputs.forEach((el) => { next[el.dataset.aspectPart] = el.value.trim() ? Number(el.value) : NaN; });
    try {
      outputSize(next);
    } catch (e) {
      error.textContent = e.message;
      inputs.forEach((el) => el.setAttribute('aria-invalid', 'true'));
      return false;
    }
    const changed = next.aspect_w !== state.edit.aspect_w || next.aspect_h !== state.edit.aspect_h;
    if (changed) {
      pushUndo();
      Object.assign(state.edit, next);
    }
    reset();
    if (changed) onParamChanged();
    return true;
  };
  group.oninput = () => { group.dataset.dirty = '1'; error.textContent = ''; };
  group.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); group.commit(); }
    if (e.key === 'Escape') { e.preventDefault(); reset(); }
  };
  group.onfocusout = () => setTimeout(() => {
    if (!group.contains(document.activeElement)) group.commit();
  }, 0);
  group.reset = reset;
  reset();
  wrap.append(group, error);
  const size = document.createElement('span');
  size.className = 'aspect-size';
  wrap.appendChild(size);
}

function commitAspectDrafts() {
  return [...document.querySelectorAll('.aspect-custom')].every((group) => group.commit());
}

function syncAspectControls() {
  const locked = state.recording || !!state.clipLoading;
  for (const id of ['paramsGrid', 'recParamsGrid']) {
    const grid = $(id);
    grid.inert = !!state.clipLoading;
    for (const key of ['width', 'aspect']) {
      const sel = grid.querySelector(`[data-param="${key}"] select`);
      if (sel) { sel.value = state.edit[key]; sel.disabled = locked; }
    }
    const group = grid.querySelector('.aspect-custom');
    if (group) {
      group.classList.toggle('is-hidden', state.edit.aspect !== CUSTOM_ASPECT);
      if (!group.dataset.dirty || state.edit.aspect !== CUSTOM_ASPECT || locked) group.reset();
      group.querySelectorAll('input').forEach((el) => { el.disabled = locked; });
    }
    const size = grid.querySelector('.aspect-size');
    if (size) {
      try { size.textContent = '输出 ' + outputSize(state.edit).join(' × ') + (state.recording ? ' · 录制中尺寸固定' : ' px'); }
      catch (e) { size.textContent = e.message; }
    }
  }
  for (const id of ['btnReset', 'recReset']) $(id).disabled = locked;
}

function resetParams() {
  if (state.recording || state.clipLoading) return;
  pushUndo();
  state.edit = { ...DEFAULTS };
  buildParams('paramsGrid');
  buildParams('recParamsGrid');
  onParamChanged();
}

function buildParams(target) {
  const grid = $(target || 'paramsGrid');
  grid.innerHTML = '';
  for (const p of PARAMS) {
    const row = document.createElement('div');
    row.className = 'row';
    row.dataset.param = p.key;
    const lab = document.createElement('span');
    lab.className = 'row-label';
    lab.textContent = p.label;
    row.appendChild(lab);

    if (p.type === 'check') {
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'row-check';
      cb.checked = !!state.edit[p.key];
      cb.onchange = () => {
        pushUndo();
        state.edit[p.key] = cb.checked ? 1 : 0;
        onParamChanged();
      };
      row.appendChild(cb);
      grid.appendChild(row);
      continue;
    }

    if (p.type === 'select') {
      const sel = document.createElement('select');
      for (const [v, t] of p.options) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = t;
        sel.appendChild(o);
      }
      if (p.key === 'width' && !p.options.some(([v]) => v === state.edit.width)) {
        const current = document.createElement('option');
        current.value = state.edit.width;
        current.textContent = String(state.edit.width);
        sel.appendChild(current);
      }
      sel.value = state.edit[p.key];
      sel.onchange = () => {
        if (state.recording || state.clipLoading) { syncAspectControls(); return; }
        const next = { ...state.edit, [p.key]: Number(sel.value) };
        try { outputSize(next); }
        catch (e) { sel.value = state.edit[p.key]; toast(e.message, 4000); return; }
        pushUndo();
        Object.assign(state.edit, next);
        onParamChanged();
      };
      const wrap = document.createElement('div');
      wrap.style.gridColumn = 'span 2';
      wrap.appendChild(sel);
      if (p.key === 'aspect') {
        row.classList.add('row-aspect');
        buildAspectFields(wrap);
      }
      row.appendChild(wrap);
    } else {
      const inp = document.createElement('input');
      inp.type = 'range';
      inp.min = p.min;
      inp.max = p.max;
      inp.step = p.step;
      inp.value = state.edit[p.key];
      const val = document.createElement('span');
      val.className = 'row-val';
      const paint = () => {
        const pct = ((inp.value - p.min) / (p.max - p.min)) * 100;
        inp.style.setProperty('--pct', pct + '%');
        val.textContent = p.fmt(Number(inp.value));
      };
      paint();
      // one undo step per drag, captured before the value moves
      inp.onpointerdown = () => pushUndo();
      inp.oninput = () => {
        state.edit[p.key] = Number(inp.value);
        paint();
        onParamChanged();
      };

      // Double-click the number to type an exact value. The slider cannot be
      // precise enough by hand, and the parameter ranges are wide (0.5-3.0 zoom,
      // 200-6000 px/s), so typing is the only practical way to hit a value.
      val.title = '双击输入数值';
      val.ondblclick = () => {
        if (val.dataset.editing) return;
        val.dataset.editing = '1';
        const before = Number(inp.value);
        const ed = document.createElement('input');
        ed.type = 'text';
        ed.className = 'row-val-edit';
        ed.value = String(Number(before.toFixed(6)));
        ed.inputMode = 'decimal';
        val.textContent = '';
        val.appendChild(ed);
        ed.focus();
        ed.select();

        let done = false;
        const finish = (commit) => {
          if (done) return;
          done = true;
          delete val.dataset.editing;
          // Detach first: replacing the node can fire blur, which would
          // otherwise re-enter here and commit twice.
          ed.onblur = null;
          val.textContent = '';
          if (commit) {
            const raw = ed.value.replace(',', '.').replace(/[^0-9.\-]/g, '');
            const n = parseFloat(raw);
            if (Number.isFinite(n)) {
              inp.value = String(Math.min(p.max, Math.max(p.min, n)));
              state.edit[p.key] = Number(inp.value);
              onParamChanged();
            }
          }
          paint();
        };
        ed.onkeydown = (e) => {
          // The window-wide handler watches for F9/F10; typing "3" must not
          // start a recording, and Escape must not clear the selection.
          e.stopPropagation();
          if (e.key === 'Enter') {
            e.preventDefault();
            finish(true);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            finish(false);
          }
        };
        ed.onblur = () => finish(true);
      };
      row.appendChild(inp);
      row.appendChild(val);
    }
    grid.appendChild(row);
  }
  syncAspectControls();
}

// ---------- undo / redo ----------
// A snapshot of everything an edit can touch. Strings keep it trivial to
// compare and impossible to get subtly wrong in the way per-action inverses are.
function editState() {
  return JSON.stringify({ trims: state.trims, speeds: state.speeds, kfs: state.kfs, edit: state.edit });
}

function pushUndo() {
  const snap = editState();
  if (state.undoStack.length && state.undoStack[state.undoStack.length - 1] === snap) return;
  state.undoStack.push(snap);
  if (state.undoStack.length > 80) state.undoStack.shift();
  state.redoStack.length = 0;
}

function applyEditState(json) {
  const o = JSON.parse(json);
  state.trims = o.trims || [];
  state.speeds = o.speeds || [];
  state.speedSel = -1;
  state.speedEdit = -1;
  syncSpeedControls();
  state.kfs = o.kfs || [];
  Object.assign(state.edit, o.edit || {});
  buildParams('paramsGrid');
  buildParams('recParamsGrid');
  drawTimeline();
  drawLeft();
  onParamChanged();
}

function undo() {
  if (!state.undoStack.length) {
    toast('没有可撤销的操作');
    return;
  }
  if (!canRestoreEdit(state.undoStack[state.undoStack.length - 1])) return;
  state.redoStack.push(editState());
  applyEditState(state.undoStack.pop());
}

function redo() {
  if (!state.redoStack.length) return;
  if (!canRestoreEdit(state.redoStack[state.redoStack.length - 1])) return;
  state.undoStack.push(editState());
  applyEditState(state.redoStack.pop());
}

function canRestoreEdit(json) {
  if (state.clipLoading) return false;
  const edit = JSON.parse(json).edit || {};
  if (state.recording && ['aspect', 'aspect_w', 'aspect_h', 'width'].some((k) => edit[k] !== state.edit[k])) {
    toast('录制期间不能改变画面尺寸');
    return false;
  }
  return true;
}

// Puts a clip's stored edit back into the UI. Values come out of the engine
// already resolved (mcl > meta), so the sliders show what the take really used.
function applyLoadedEdit(st) {
  Object.assign(state.edit, {
    zoom: st.zoom,
    expand: st.expand,
    threshold: st.threshold,
    smooth: st.smooth,
    resp: st.resp,
    follow: st.follow,
    look: st.look,
    aspect: st.aspect,
    aspect_w: st.aspect_w ?? DEFAULTS.aspect_w,
    aspect_h: st.aspect_h ?? DEFAULTS.aspect_h,
    width: st.width,
    dz: st.dz,
    cs: st.cs,
    clk: st.clk,
  });
  state.trims = (st.trims || []).map(([a, b]) => ({ a, b }));
  state.speeds = (st.speeds || []).map(([a, b, speed]) => ({ a, b, speed }));
  state.speedSel = -1;
  state.speedEdit = -1;
  syncSpeedControls();
  state.kfs = (st.kfs || []).map(([t, x, y]) => ({ t, x, y }));
  buildParams('paramsGrid');
  buildParams('recParamsGrid');
  saveParams();
  invoke('preview_set_params', { edit: editText() }).catch((e) => toast('参数同步失败：' + e, 4000));
}

// ---------- 3. 写回去（防抖，避免拖动时每帧写盘） ----------
let saveEditTimer = 0;
let pendingEdit = null;
let saveEditWork = Promise.resolve();
function scheduleSaveEdit() {
  if (!state.clip || state.clipLoading) return;
  clearTimeout(saveEditTimer);
  pendingEdit = { dir: state.clip.dir, text: editText() };
  saveEditTimer = setTimeout(() => {
    flushSaveEdit().catch((e) => toast('保存编辑失败：' + e, 4000));
  }, 500);
}

function flushSaveEdit() {
  clearTimeout(saveEditTimer);
  const edit = pendingEdit;
  if (edit) {
    // Serialize writes to edit.mcl.tmp, and retain a failed save for retry.
    saveEditWork = saveEditWork.catch(() => {}).then(async () => {
      await invoke('save_edit', edit);
      if (pendingEdit === edit) pendingEdit = null;
    });
  }
  return saveEditWork;
}

function scheduleRebake() {
  invalidateProxy();
  clearTimeout(rebakeTimer);
  rebakeTimer = setTimeout(async () => {
    if (!await rebake()) return;
    $('btnProxy').classList.add('is-on');
    drawLeft();
    scheduleStill();
  }, 60);
}

let rebakeTimer = 0;
function onParamChanged() {
  syncAspectControls();
  saveParams();
  scheduleSaveEdit();
  updateFitHint();
  invalidateProxy();
  clearTimeout(rebakeTimer);
  rebakeTimer = setTimeout(async () => {
    if (!await rebake()) return;
    $('btnProxy').classList.add('is-on');
    drawLeft();
    scheduleStill();
  }, 45);
  invoke('preview_set_params', { edit: editText() }).catch((e) => toast('参数同步失败：' + e, 4000));
}

$('clipSel').onchange = (e) => selectClip(e.target.value);

$('kfToggle').onclick = () => {
  state.kfMode = !state.kfMode;
  $('kfToggle').classList.toggle('is-on', state.kfMode);
  $('viewCanvas').style.cursor = state.kfMode ? 'crosshair' : '';
  if (!state.kfMode) return;
  toast(state.kfs.length < 2 ? '在画面上拖动：至少 2 个跟随点才会生效' : '拖动绿点可调整跟随位置', 2600);
};

function paintLoopToggle() {
  const b = $('loopToggle');
  b.classList.toggle('is-on', state.loop);
  b.textContent = state.loop ? '✓ 自动回放' : '自动回放';
}

$('loopToggle').onclick = () => {
  state.loop = !state.loop;
  paintLoopToggle();
  pushHudConfig();
  toast(state.loop ? '播放到尾帧会自动回到首帧' : '自动回放已关闭', 1500);
};

$('trimToggle').onclick = () => {
  state.trimMode = !state.trimMode;
  $('trimToggle').classList.toggle('is-on', state.trimMode);
  // dragging the timeline can only mean one thing at a time
  if (state.trimMode && state.speedMode) {
    state.speedMode = false;
    $('speedToggle').classList.remove('is-on');
  }
  document.getElementById('tlCanvas').style.cursor =
    state.trimMode || state.speedMode ? 'crosshair' : '';
  if (state.trimMode) {
    toast('拖动框选要保留的区间；可多段，双击某段删除', 3000);
  }
  drawTimeline();
};

$('btnTrimClear').onclick = () => {
  pushUndo();
  state.trims = [];
  scheduleSaveEdit();
  drawTimeline();
  drawLeft();
};

$('speedToggle').onclick = () => {
  state.speedMode = !state.speedMode;
  $('speedToggle').classList.toggle('is-on', state.speedMode);
  // the two modes own the same drag gesture, so only one can be armed
  if (state.speedMode && state.trimMode) {
    state.trimMode = false;
    $('trimToggle').classList.remove('is-on');
  }
  const cv = document.getElementById('tlCanvas');
  cv.style.cursor = state.speedMode ? 'crosshair' : state.trimMode ? 'crosshair' : '';
  if (state.speedMode) {
    toast('拖动框选变速区间，再用速度下拉调整；双击某段删除', 3400);
  }
  drawTimeline();
};

$('speedPick').onchange = (e) => setSpeed(Number(e.target.value));

$('btnSpeedClear').onclick = () => {
  if (!state.speeds.length) return;
  pushUndo();
  state.speeds = [];
  state.speedSel = -1;
  state.speedEdit = -1;
  syncSpeedControls();
  scheduleSaveEdit();
  drawTimeline();
  drawLeft();
};

$('btnReset').onclick = resetParams;

$('btnExport').onclick = () => {
  if (!state.clip || !commitAspectDrafts()) return;
  $('exportModal').classList.remove('is-hidden');
  $('exHint').textContent = `输出到 ${state.clip.dir}\\export.*`;
  syncExportOptions();
};

let exportJobId = null;
const exportFields = ['exFormat', 'exWebpMode', 'exSizeLimit', 'exPriority', 'exQuality', 'exWidth', 'exFps'];

function syncExportOptions() {
  const webp = $('exFormat').value === 'webp';
  const limited = webp && $('exWebpMode').value === 'limit';
  $('exWebpModeRow').hidden = !webp;
  $('exSizeRow').hidden = $('exSizeHint').hidden = !limited;
  $('exPriorityRow').hidden = $('exPriorityHint').hidden = !limited;
  $('exPriorityHint').textContent = $('exPriority').querySelector(':checked').dataset.hint;
  $('exQualityRow').hidden = limited;
  $('exError').hidden = true;
  $('exSizeLimit').removeAttribute('aria-invalid');
  return limited;
}

function webpLimitBytes(text) {
  const parts = /^(\d*)(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!parts) return null;
  const bytes = Number(parts[1] + (parts[2] || '').padEnd(6, '0'));
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

$('exFormat').onchange = $('exWebpMode').onchange = $('exPriority').onchange = syncExportOptions;
$('exSizeLimit').oninput = syncExportOptions;

$('exQuality').oninput = () => {
  $('exQualityVal').textContent = $('exQuality').value;
};

$('exCancel').onclick = () => {
  if (!exportJobId) $('exportModal').classList.add('is-hidden');
};

$('exportModal').addEventListener('mousedown', (e) => {
  if (e.target === $('exportModal')) $('exCancel').onclick();
});

$('exStop').onclick = () => {
  const jobId = exportJobId;
  if (!jobId) return;
  $('exStop').disabled = true;
  $('exStop').textContent = '正在取消…';
  invoke('export_cancel', { jobId }).catch(() => {
    if (jobId !== exportJobId) return;
    $('exStop').textContent = '停止导出';
    $('exStop').disabled = false;
  });
};

$('exGo').onclick = async () => {
  if (!state.clip || exportJobId) return;
  try { outputSize(state.edit, Number($('exWidth').value) || state.edit.width); }
  catch (e) { toast(e.message, 4000); return; }
  const limited = syncExportOptions();
  const limit = limited ? webpLimitBytes($('exSizeLimit').value) : null;
  if (limited && limit === null) {
    $('exError').textContent = '请输入大于 0 的有效体积，最多 6 位小数。';
    $('exError').hidden = false;
    $('exSizeLimit').setAttribute('aria-invalid', 'true');
    $('exSizeLimit').focus();
    return;
  }
  const jobId = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  exportJobId = jobId;
  const btn = $('exGo');
  const stopBtn = $('exStop');
  const openedAt = Date.now();
  btn.disabled = true;
  btn.textContent = '导出中…';
  for (const id of [...exportFields, 'exCancel']) $(id).disabled = true;
  stopBtn.disabled = true;
  stopBtn.classList.remove('is-hidden');
  $('exProgress').classList.remove('is-hidden');
  $('exBarFill').style.width = '0%';
  $('exPercent').textContent = '0%';
  $('exFrames').textContent = '';
  $('btnExport').disabled = true;
  $('btnExport').textContent = '导出中…';

  const poll = setInterval(async () => {
    try {
      const p = await invoke('export_progress');
      if (!p?.active || p.job_id !== jobId || exportJobId !== jobId) return;
      if (stopBtn.textContent === '停止导出') stopBtn.disabled = false;
      const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
      $('exBarFill').style.width = pct + '%';
      $('exPercent').textContent = p.total && p.done >= p.total ? '正在完成编码…' : pct + '%';
      $('exFrames').textContent = limited && p.attempt
        ? `第 ${p.attempt} 次试编（最多 ${p.max_attempts} 次）`
        : p.total ? `${p.done} / ${p.total} 帧` : '';
    } catch {}
  }, 250);

  try {
    const r = await invoke('export', {
      dir: state.clip.dir,
      edit: editText(),
      out: '',
      format: $('exFormat').value,
      quality: Number($('exQuality').value),
      width: Number($('exWidth').value),
      fps: Number($('exFps').value),
      maxBytes: limit,
      webpPriority: limited ? $('exPriority').querySelector(':checked').value : null,
      jobId,
    });
    $('exportModal').classList.add('is-hidden');
    toast('已导出 ' + r, limited ? 6500 : 4200);
    state.exportFormat = $('exFormat').value;
  } catch (e) {
    const msg = String(e);
    if (msg.includes('取消')) toast('已取消导出');
    else {
      $('exError').textContent = msg;
      $('exError').hidden = false;
    }
  } finally {
    clearInterval(poll);
    exportJobId = null;
    for (const id of [...exportFields, 'exCancel']) $(id).disabled = false;
    stopBtn.textContent = '停止导出';
    stopBtn.classList.add('is-hidden');
    $('exProgress').classList.add('is-hidden');
    // keep the button readable for at least a moment on fast exports
    const wait = Math.max(0, 350 - (Date.now() - openedAt));
    setTimeout(() => {
      btn.disabled = false;
      btn.textContent = '开始导出';
      $('btnExport').disabled = false;
      $('btnExport').textContent = '导出';
    }, wait);
  }
};

/* ---------------- data ---------------- */
function fillClipSelect() {
  const sel = $('clipSel');
  sel.innerHTML = '';
  for (const c of state.clips) {
    const o = document.createElement('option');
    o.value = c.dir;
    o.textContent = `${c.name}  ·  ${tc(c.duration)}`;
    sel.appendChild(o);
  }
  if (state.clip) sel.value = state.clip.dir;
}

async function selectClip(dir) {
  const c = state.clips.find((x) => x.dir === dir);
  if (!c || state.clipLoading || state.recording || !commitAspectDrafts()) {
    $('clipSel').value = state.clip ? state.clip.dir : '';
    return false;
  }
  state.clipLoading = true;
  $('clipSel').disabled = true;
  syncAspectControls();
  let track, st;
  try {
    await flushSaveEdit();
    [track, st] = await Promise.all([
      invoke('track_points', { dir: c.dir }),
      invoke('load_edit', { dir: c.dir }),
    ]);
    outputSize({ ...DEFAULTS, ...st });
  } catch (e) {
    toast('读取素材参数失败：' + e, 5000);
    $('clipSel').value = state.clip ? state.clip.dir : '';
    return false;
  } finally {
    state.clipLoading = false;
    $('clipSel').disabled = state.recording;
    syncAspectControls();
  }
  clearTimeout(rebakeTimer);
  if (state.playing) stopPlayback();
  ++mediaRequest;
  const master = $('viewVideo');
  master.onloadeddata = master.onloadedmetadata = master.onseeked = master.onerror = null;
  master.removeAttribute('src');
  master.load();
  master.classList.remove('is-on');
  state.useVideo = false;
  state.bake = null;
  state.proxySegs = [];
  state.proxySeg = null;
  for (const el of [$('cropVideo'), $('cropVideoB')]) el.pause();
  state.clip = c;
  $('clipSel').value = c.dir;
  state.frame = 0;
  state.viewImg = null;
  state.cropImg = null;
  clearStillCache();
  $('monInfo').textContent = `${c.mon_w}×${c.mon_h} · ${c.fps}fps`;
  $('tcTotal').textContent = tc(c.duration);
  state.track = track;
  // press moments, for snapping cuts onto them
  {
    const clicks = [];
    let down = false;
    for (const q of state.track) {
      const now = (Math.floor(q[3] || 0) & 1) === 1;
      if (now && !down) clicks.push(q[0]);
      down = now;
    }
    state.clicks = clicks;
  }
  state.tlPan = null;
  state.proxyReady = false;
  state.proxyStale = false;
  try { state.proxyManifest = JSON.parse(localStorage.getItem('mc.proxy.v2.' + c.dir) || 'null'); }
  catch { state.proxyManifest = null; }
  // The take carries its own edit (`edit.mcl`), which is also what mc-render
  // reads; meta.json is the fallback for a clip that was never edited.
  state.trims = [];
  state.speeds = [];
  state.speedSel = -1;
  state.speedEdit = -1;
  syncSpeedControls();
  state.kfs = [];
  applyLoadedEdit(st);
  state.undoStack.length = 0;
  state.redoStack.length = 0;
  $('cropVideo').classList.remove('is-on');
  $('cropVideoB').classList.remove('is-on');
  await rebake();
  if (state.clip !== c) return false;
  setupMedia().catch(e => toast('载入预览失败：' + e, 4000));
  drawTimeline();
  drawLeft();
  drawRight();
  scheduleStill();
  return true;
}

async function loadClips() {
  state.clips = await invoke('list_clips');
  if (!state.clips.length) {
    $('viewEmpty').textContent = '没有找到录制素材';
    $('clipSel').style.display = 'none';
    const empty = $('editEmpty');
    if (empty) empty.classList.remove('is-hidden');
    return false;
  }
  const empty = $('editEmpty');
  if (empty) empty.classList.add('is-hidden');
  fillClipSelect();
  $('clipSel').style.display = '';
  $('viewEmpty').style.display = 'none';
  $('cropEmpty').style.display = 'none';
  return selectClip(state.clips[0].dir);
}

async function rebake() {
  if (!state.clip) return false;
  const dir = state.clip.dir, edit = editText();
  try {
    const bake = await invoke('api_bake', { dir, edit });
    if (state.clip?.dir !== dir || editText() !== edit) return false;
    state.bake = bake;
    return true;
  } catch (e) {
    if (state.clip?.dir === dir && editText() === edit) toast('参数烘焙失败: ' + e);
    return false;
  }
}

async function fetchStill(kind, maxW, frame = state.frame) {
  return invoke('still', {
    dir: state.clip.dir,
    edit: editText(),
    frame,
    maxW,
    kind,
  });
}

// `t` is a SOURCE second. The master sits on that clock; the proxy is a baked
// timeline in OUTPUT seconds, so it needs the matching output position - passing
// the source second to both is what made a sped-up proxy show the wrong frame.
function seekVideos(t) {
  const v = $('viewVideo');
  // seeked picks up the newest playhead when the current seek completes.
  if (!v.seeking && v.readyState >= 1 && Math.abs(v.currentTime - t) > 0.5 / outputFps()) {
    try { v.currentTime = t; } catch {}
  }
  // The proxy is a set of segments, so a seek may need a different file rather
  // than just a new position. syncProxyTo picks it and swaps if required.
  if (!state.previewHeight && state.proxySegs.length) queueProxySync(srcToOut(t));
}

// Seeking fires far faster than a segment can be loaded, so requests are
// coalesced: only the newest position matters.
let proxySyncTimer = 0;
function queueProxySync(outSec) {
  state.proxyWantOut = outSec;
  if (proxySyncTimer) return;
  proxySyncTimer = setTimeout(() => {
    proxySyncTimer = 0;
    const want = state.proxyWantOut;
    syncProxyTo(want).catch(() => {});
  }, 60);
}

// Anything that changes what a still would look like invalidates the cache.
function stillCacheKey() {
  return [
    state.clip ? state.clip.dir : '',
    editText(),
    state.bake ? `${state.bake.frames}:${state.bake.fps}` : '',
  ].join('\n');
}

// Anything already decoding belongs to the old clip/edit, so it must not be
// filed into the new cache when it lands.
let stillGen = 0;

function clearStillCache() {
  state.stillCache.clear();
  state.stillCacheBytes = 0;
  state.stillCacheKey = '';
  stillGen++;
}

// The cache holds renders of SOURCE frames. `still(dir, edit, frame)` is a pure
// function of the frame number, so that is the only key that cannot collide -
// keying on the output clock would map several source frames onto one bucket
// inside a speed region and hand back the wrong picture.
function stillFrame() {
  const last = (state.bake ? state.bake.frames : 1) - 1;
  return Math.max(0, Math.min(state.frame, last));
}

// A still is two decoded bitmaps, so the budget has to be in bytes: 400 entries
// of 900 px would have been well over a gigabyte.
const STILL_CACHE_BYTES = 96 << 20;

function stillBytes(img) {
  return (img.naturalWidth || 900) * (img.naturalHeight || 500) * 4;
}

function rememberStill(frame, entry) {
  while (state.stillCacheBytes + entry.bytes > STILL_CACHE_BYTES && state.stillCache.size) {
    const oldest = state.stillCache.keys().next().value;
    const drop = state.stillCache.get(oldest);
    state.stillCache.delete(oldest);
    state.stillCacheBytes -= drop ? drop.bytes || 0 : 0;
    if (state.stillCacheBytes < 0) state.stillCacheBytes = 0;
  }
  state.stillCache.set(frame, entry);
  state.stillCacheBytes += entry.bytes;
}

function scheduleStill() {
  const fps = state.bake ? state.bake.fps : 30;

  // The master video has to follow the playhead even without a proxy, otherwise
  // clicking the timeline only moves the trace and the right pane. Never seek
  // while playing: the video IS the clock then, and seeking from state.frame
  // would drag it back every time this runs.
  if (state.useVideo && !state.playing) seekVideos(state.frame / fps);
  if (state.useVideo && state.bake) {
    state.stillPending = false;
    drawLeft();
    drawRight();
    return;
  }

  const key = stillCacheKey();
  if (key !== state.stillCacheKey) {
    clearStillCache();
    state.stillCacheKey = key;
  }

  // A frame already baked for this edit draws straight from memory, and a hit
  // moves it to the back of the map so it is the last thing evicted.
  const hit = state.stillCache.get(stillFrame());
  if (hit) {
    state.stillCache.delete(stillFrame());
    state.stillCache.set(stillFrame(), hit);
    state.viewImg = hit.view;
    state.cropImg = hit.crop;
    drawLeft();
    drawRight();
    return;
  }

  state.stillPending = true;
  // A new position outranks the speculative fill: drop whatever it was baking.
  prefetchToken++;
  if (state.stillInFlight) return;
  state.stillInFlight = true;
  runStillQueue();
}

// Bakes the still for one source frame. The frame is a parameter on purpose: a
// prefetcher that rendered `state.frame` would file the current picture under
// every neighbour key it touched.
const stillInflight = new Map();

async function bakeStill(frame) {
  const cached = state.stillCache.get(frame);
  if (cached) return cached;
  const running = stillInflight.get(frame);
  if (running) return running;

  const gen = stillGen;
  const job = (async () => {
    const [view, crop] = await Promise.all([
      fetchStill('view', 900, frame),
      fetchStill('crop', 620, frame),
    ]);
    const [vi, ci] = await Promise.all([loadImg(view), loadImg(crop)]);
    const entry = { view: vi, crop: ci, bytes: stillBytes(vi) + stillBytes(ci) };
    // The clip or the edit changed while this was decoding: keep the images for
    // whoever is waiting, but do not put them in the new cache.
    if (gen === stillGen) rememberStill(frame, entry);
    return entry;
  })().finally(() => stillInflight.delete(frame));

  stillInflight.set(frame, job);
  return job;
}

// Dragging the playhead asks for many frames in a row. Decoding them one at a
// time never keeps up, so after the visible one lands we idle-fill the frames
// either side of it: the next drag over the same stretch is then instant.
//
// The fill yields the moment the user moves the playhead again, so it can never
// starve what the eye is waiting for.
const PREFETCH_SPAN = 6;
let prefetchToken = 0;

async function prefetchAround(frame) {
  const token = ++prefetchToken;
  const lastFrame = (state.bake ? state.bake.frames : 1) - 1;
  for (let d = 1; d <= PREFETCH_SPAN; d++) {
    for (const dir of [d, -d]) {
      const f = frame + dir;
      if (f < 0 || f > lastFrame) continue;
      if (token !== prefetchToken || state.playing || state.stillPending || !state.clip) return;
      // Recording is a global hotkey away; decoding 12 extra stills behind it
      // competes with capture for CPU and disk.
      if (state.recording || state.useVideo || document.hidden) return;
      if (state.stillCache.has(f)) continue;
      try {
        await bakeStill(f);
      } catch {
        /* a prefetch that fails is not worth reporting */
      }
    }
  }
}

async function runStillQueue() {
  try {
    while (state.stillPending && state.clip) {
      state.stillPending = false;
      const f = stillFrame();
      const cached = state.stillCache.get(f);
      if (cached) {
        state.viewImg = cached.view;
        state.cropImg = cached.crop;
        drawLeft();
        drawRight();
        continue;
      }
      try {
        const entry = await bakeStill(f);
        if (Math.abs(f - state.frame) < 2) {
          state.viewImg = entry.view;
          state.cropImg = entry.crop;
        }
        drawLeft();
        drawRight();
        // Fill the neighbourhood in the background. Awaiting it here would hold
        // the queue for seconds, so a drag during the fill would find the pane
        // frozen on a stale frame.
        if (!state.stillPending) prefetchAround(f);
      } catch (e) {
        /* seek/decode race — ignore */
      }
    }
  } finally {
    state.stillInFlight = false;
    // A request that arrived while the queue was winding down would otherwise
    // leave the pane blank until the next scrub.
    if (state.stillPending && state.clip) {
      state.stillInFlight = true;
      // Not awaited: the caller is this function's own finally block, and a
      // thrown error there would surface as an unhandled rejection.
      queueMicrotask(runStillQueue);
    }
  }
}

function loadImg(src) {
  return new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = src;
  });
}

/* ---------------- left viewport ---------------- */
// Older masters contain no pointer. Reconstruct an arrow from the recorded
// trace, using the same keyframe interval and interpolation as edit::cursor_at.
function drawReplayCursor(ctx, box, source, growth = 1, edited = false) {
  if (state.clip?.pointer_in_master) return;
  const t = state.frame / (state.bake ? state.bake.fps : 30);
  const kfs = state.kfs;
  const track = edited && kfs.length >= 2 && t >= kfs[0].t && t <= kfs[kfs.length - 1].t
    ? kfs.map(k => [k.t, k.x, k.y]) : state.track;
  if (!track.length) return;
  let lo = 0, hi = track.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (track[mid][0] <= t) lo = mid; else hi = mid;
  }
  const a = track[lo], b = track[hi];
  const f = b[0] > a[0] ? Math.max(0, Math.min(1, (t - a[0]) / (b[0] - a[0]))) : 0;
  const x = a[1] + (b[1] - a[1]) * f;
  const y = a[2] + (b[2] - a[2]) * f;
  const scale = box.w / source[2];
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();
  ctx.translate(box.x + (x - source[0]) * scale, box.y + (y - source[1]) * box.h / source[3]);
  ctx.scale(scale * growth, scale * growth);
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(0, 22);
  ctx.lineTo(6, 16);
  ctx.lineTo(10, 25);
  ctx.lineTo(14, 23);
  ctx.lineTo(10, 14);
  ctx.lineTo(19, 14);
  ctx.closePath();
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function viewMapping() {
  const cv = $('viewCanvas');
  const r = cv.parentElement.getBoundingClientRect();
  const w = Math.max(1, Math.floor(r.width));
  const h = Math.max(1, Math.floor(r.height));
  const mon = state.bake ? state.bake.mon : [0, 0, 1920, 1080];
  const box = fitInside(w, h, mon[2], mon[3]);
  return { w, h, mon, box, sx: box.w / mon[2], sy: box.h / mon[3] };
}

function drawLeft() {
  const cv = $('viewCanvas');
  const { ctx, w, h } = sizeCanvas(cv);
  ctx.clearRect(0, 0, w, h);

  const m = viewMapping();
  const { mon, box } = m;

  if (!state.useVideo) {
    ctx.fillStyle = '#05070a';
    ctx.fillRect(box.x, box.y, box.w, box.h);
  }

  if (state.viewImg && !state.useVideo) ctx.drawImage(state.viewImg, box.x, box.y, box.w, box.h);

  const dur = state.clip ? state.clip.duration : 1;

  // ---- cursor trace
  if (state.track.length) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.h);
    ctx.clip();

    const head = state.frame / Math.max(1, state.bake ? state.bake.frames - 1 : 1);

    ctx.strokeStyle = 'rgba(120,150,200,.24)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const stride = Math.max(1, Math.ceil(state.track.length / Math.max(512, w * 2)));
    for (let i = 0; i < state.track.length; i += stride) {
      const t = state.track[i];
      const x = box.x + (t[1] - mon[0]) * m.sx;
      const y = box.y + (t[2] - mon[1]) * m.sy;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(79,140,255,.85)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < state.track.length; i += stride) {
      const t = state.track[i];
      if (t[0] > head * dur) break;
      const x = box.x + (t[1] - mon[0]) * m.sx;
      const y = box.y + (t[2] - mon[1]) * m.sy;
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  // ---- current viewport
  if (state.bake && state.bake.path[state.frame]) {
    const p = state.bake.path[state.frame];
    const vw = p[2], vh = p[3];
    const rx = box.x + (p[0] - vw / 2 - mon[0]) * m.sx;
    const ry = box.y + (p[1] - vh / 2 - mon[1]) * m.sy;
    const rw = vw * m.sx, rh = vh * m.sy;

    ctx.save();
    ctx.fillStyle = 'rgba(5,8,12,.40)';
    ctx.beginPath();
    ctx.rect(box.x, box.y, box.w, box.h);
    ctx.rect(rx, ry, rw, rh);
    ctx.fill('evenodd');
    ctx.restore();

    ctx.strokeStyle = 'rgba(79,140,255,.95)';
    ctx.lineWidth = 1.4;
    ctx.strokeRect(rx + .5, ry + .5, rw - 1, rh - 1);

    ctx.strokeStyle = '#4f8cff';
    ctx.lineWidth = 2;
    const k = Math.min(12, rw * .18, rh * .18);
    ctx.beginPath();
    ctx.moveTo(rx, ry + k); ctx.lineTo(rx, ry); ctx.lineTo(rx + k, ry);
    ctx.moveTo(rx + rw - k, ry); ctx.lineTo(rx + rw, ry); ctx.lineTo(rx + rw, ry + k);
    ctx.moveTo(rx + rw, ry + rh - k); ctx.lineTo(rx + rw, ry + rh); ctx.lineTo(rx + rw - k, ry + rh);
    ctx.moveTo(rx + k, ry + rh); ctx.lineTo(rx, ry + rh); ctx.lineTo(rx, ry + rh - k);
    ctx.stroke();

    $('frameInfo').textContent = `帧 ${state.frame} / ${state.bake.frames - 1}`;
    $('cropInfo').textContent = `${Math.round(p[2])}×${Math.round(p[3])}`;
    const base = state.edit.width / state.edit.zoom;
    const grow = p[2] / base;
    $('expandInfo').textContent = grow > 1.02 ? `×${grow.toFixed(2)} 快移扩展` : '标准';
  }

  drawReplayCursor(ctx, box, mon);

  // ---- manual keyframes
  if (state.kfs.length) {
    const ct = state.frame / (state.bake ? state.bake.fps : 30);
    for (const kf of state.kfs) {
      const x = box.x + (kf.x - mon[0]) * m.sx;
      const y = box.y + (kf.y - mon[1]) * m.sy;
      const active = Math.abs(kf.t - ct) < 0.5 / (state.bake ? state.bake.fps : 30);
      ctx.beginPath();
      ctx.arc(x, y, active ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fillStyle = active ? '#2ee6a8' : 'rgba(46,230,168,.35)';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = active ? '#0a0c10' : 'rgba(10,12,16,.7)';
      ctx.stroke();
      if (active) {
        ctx.beginPath();
        ctx.arc(x, y, 10, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(46,230,168,.55)';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }
  }
}

// ---- keyframe editing on the left viewport
let kfDrag = null;

function viewPointToScreen(ev) {
  const cv = $('viewCanvas');
  const r = cv.getBoundingClientRect();
  const m = viewMapping();
  const px = ev.clientX - r.left;
  const py = ev.clientY - r.top;
  if (px < m.box.x || px > m.box.x + m.box.w || py < m.box.y || py > m.box.y + m.box.h) return null;
  return {
    x: m.mon[0] + (px - m.box.x) / m.sx,
    y: m.mon[1] + (py - m.box.y) / m.sy,
    px, py, m,
  };
}

$('viewCanvas').addEventListener('mousedown', (ev) => {
  if (!state.kfMode || !state.bake) return;
  const p = viewPointToScreen(ev);
  if (!p) return;
  const fps = state.bake.fps;
  const t = state.frame / fps;

  // grab the nearest existing keyframe within 14 px
  let best = null, bestD = 14;
  for (let i = 0; i < state.kfs.length; i++) {
    const kf = state.kfs[i];
    const kx = p.m.box.x + (kf.x - p.m.mon[0]) * p.m.sx;
    const ky = p.m.box.y + (kf.y - p.m.mon[1]) * p.m.sy;
    const d = Math.hypot(kx - p.px, ky - p.py);
    if (d < bestD) { bestD = d; best = i; }
  }
  if (best === null) {
    pushUndo();
    state.kfs.push({ t, x: p.x, y: p.y });
    best = state.kfs.length - 1;
  }
  state.kfs.sort((a, b) => a.t - b.t);
  best = state.kfs.findIndex((k) => Math.abs(k.t - t) < 1e-6);
  kfDrag = best >= 0 ? best : null;
  drawLeft();
  scheduleRebake();
  ev.preventDefault();
});

window.addEventListener('mousemove', (ev) => {
  if (kfDrag === null) return;
  const p = viewPointToScreen(ev);
  if (!p) return;
  state.kfs[kfDrag].x = p.x;
  state.kfs[kfDrag].y = p.y;
  drawLeft();
});

window.addEventListener('mouseup', () => {
  if (kfDrag === null) return;
  kfDrag = null;
  scheduleRebake();
});

/* ---------------- right viewport ---------------- */
// Cut the current camera rect out of the playing master video. Drawing a frame
// that is already decoded is free, so the follow view keeps up with playback -
// the still path costs ~270 ms per frame and always trails behind.
function drawCropFromVideo() {
  const v = $('viewVideo');
  if (!state.useVideo || v.readyState < 2 || !v.videoWidth) return false;
  const bake = state.bake;
  if (!bake || !bake.path || !bake.mon) return false;
  const p = bake.path[state.frame];
  if (!p) return false;

  const mon = bake.mon; // [x, y, w, h] in screen pixels
  // p = [cx, cy, w, h] with the centre, matching render.rs (cx - w * 0.5).
  const kx = v.videoWidth / mon[2];
  const ky = v.videoHeight / mon[3];
  let sw = p[2] * kx;
  let sh = p[3] * ky;
  let sx = (p[0] - mon[0]) * kx - sw / 2;
  let sy = (p[1] - mon[1]) * ky - sh / 2;
  sx = Math.max(0, Math.min(v.videoWidth - 2, sx));
  sy = Math.max(0, Math.min(v.videoHeight - 2, sy));
  sw = Math.max(2, Math.min(v.videoWidth - sx, sw));
  sh = Math.max(2, Math.min(v.videoHeight - sy, sh));

  const cv = $('cropCanvas');
  const { ctx, w, h } = sizeCanvas(cv);
  ctx.clearRect(0, 0, w, h);
  const box = fitInside(w, h, sw, sh);
  ctx.drawImage(v, sx, sy, sw, sh, box.x, box.y, box.w, box.h);
  const source = [mon[0] + sx / kx, mon[1] + sy / ky, sw / kx, sh / ky];
  const rest = state.edit.width / Math.max(0.1, Math.min(8, state.edit.zoom));
  const growth = Math.max(1, Math.min(4, source[2] / rest));
  drawReplayCursor(ctx, box, source, growth, true);
  ctx.strokeStyle = 'rgba(255,255,255,.06)';
  ctx.lineWidth = 1;
  ctx.strokeRect(box.x + .5, box.y + .5, box.w - 1, box.h - 1);
  return true;
}

function drawRight() {
  const cv = $('cropCanvas');
  const { ctx, w, h } = sizeCanvas(cv);
  ctx.clearRect(0, 0, w, h);
  // the proxy video already shows the cropped result
  if (playingWithProxy()) return;
  if (drawCropFromVideo()) return;
  if (!state.cropImg) return;
  const iw = state.cropImg.naturalWidth, ih = state.cropImg.naturalHeight;
  const box = fitInside(w, h, iw, ih);
  ctx.fillStyle = '#05070a';
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.drawImage(state.cropImg, box.x, box.y, box.w, box.h);
  ctx.strokeStyle = 'rgba(255,255,255,.06)';
  ctx.lineWidth = 1;
  ctx.strokeRect(box.x + .5, box.y + .5, box.w - 1, box.h - 1);
}

/* ---------------- media (video preview) ---------------- */
let mediaRequest = 0;
const qualitySelect = $('previewQuality');
try {
  const saved = localStorage.getItem('mc.previewHeight');
  if (['0', '480', '720'].includes(saved)) state.previewHeight = Number(saved);
} catch {}
qualitySelect.value = String(state.previewHeight);
qualitySelect.onchange = () => {
  state.previewHeight = Number(qualitySelect.value);
  try { localStorage.setItem('mc.previewHeight', qualitySelect.value); } catch {}
  return setupMedia();
};

async function setupMedia() {
  if (!state.clip) return;
  const id = ++mediaRequest, dir = state.clip.dir, height = state.previewHeight;
  const current = () => id === mediaRequest && state.clip?.dir === dir;
  const v = $('viewVideo'), status = $('qualityStatus');
  $('btnProxy').classList.toggle('is-hidden', !!height);
  status.textContent = height ? '准备中…' : '';
  state.proxySegs = [];
  state.proxySeg = null;
  state.proxyReady = false;
  for (const el of [$('cropVideo'), $('cropVideoB')]) { el.pause(); el.classList.remove('is-on'); }
  const attach = (path, fallback = false) => {
    if (!current()) return;
    const url = mediaUrl(path);
    v.crossOrigin = 'anonymous';
    const ready = () => {
      if (state.clip?.dir !== dir || v.getAttribute('src') !== url) return;
      v.classList.add('is-on');
      state.useVideo = true;
      if (state.playing) startPlayback();
      else seekVideos(state.frame / outputFps());
      drawLeft(); drawRight();
    };
    v.onloadedmetadata = ready;
    v.onseeked = v.onloadeddata = () => {
      if (state.clip?.dir !== dir || state.playing) return;
      seekVideos(state.frame / outputFps());
      drawLeft(); drawRight();
    };
    v.onerror = async () => {
      if (!current()) return;
      state.useVideo = false;
      v.classList.remove('is-on');
      if (height && !fallback) {
        status.textContent = '使用原片';
        try { attach(await invoke('media_path', { dir, which: 'master' }), true); return; } catch {}
      }
      if (state.playing) startPlayback(); else scheduleStill();
    };
    if (v.getAttribute('src') !== url) {
      v.src = url;
    } else if (v.readyState >= 1) ready();
  };
  // Keep the master playable while a full-length, edit-independent copy is built.
  let prepared = false;
  if (height && !v.getAttribute('src')) {
    invoke('media_path', { dir, which: 'master' }).then(path => {
      if (!prepared) attach(path, true);
    }).catch(() => {});
  }
  try {
    const path = await invoke('source_preview', { dir, height });
    if (!current()) return;
    prepared = true;
    status.textContent = '';
    attach(path);
  } catch (e) {
    if (!current()) return;
    status.textContent = '使用原片';
    toast('预览准备失败：' + e, 4000);
    try { attach(await invoke('media_path', { dir, which: 'master' }), true); } catch {}
  }
  if (height || !current()) return;
  await refreshProxySegments();
  if (state.proxySegs.length) {
    await syncProxyTo(srcToOut(state.frame / outputFps()));
    drawRight();
  }
}

function proxyVideoEl(which) {
  return which === 'b' ? $('cropVideoB') : $('cropVideo');
}

function activeProxyEl() {
  return proxyVideoEl(state.proxyActive);
}

function idleProxyEl() {
  return proxyVideoEl(state.proxyActive === 'a' ? 'b' : 'a');
}

function outputFps() {
  return state.bake ? state.bake.fps : 30;
}

// Re-reads the baked segments. Cheap: it only stats files, and the durations
// come back from the backend in one call.
async function refreshProxySegments() {
  if (!state.clip || state.previewHeight) return;
  const dir = state.clip.dir, edit = editText(), fps = outputFps();
  try {
    const segs = await invoke('proxy_segment_list', {
      dir,
      fps,
    });
    if (state.previewHeight || state.clip?.dir !== dir || editText() !== edit) return;
    const m = state.proxyManifest;
    state.proxySegs = m?.edit === edit && m.fps === fps && Array.isArray(m.paths) && Array.isArray(segs)
      ? segs.filter((s) => m.paths.includes(s.path)) : [];
  } catch {
    if (state.clip?.dir !== dir || editText() !== edit) return;
    state.proxySegs = [];
  }
  state.proxyReady = state.proxySegs.length > 0;
  if (!state.proxyReady) {
    $('cropVideo').classList.remove('is-on');
    $('cropVideoB').classList.remove('is-on');
    state.proxySeg = null;
  }
}

// Marks the baked segments unusable. They were rendered from an older edit, so
// they must stop being played and must not be counted as covering anything.
function invalidateProxy() {
  state.proxyStale = true;
  state.proxyManifest = null;
  if (state.clip) {
    try { localStorage.removeItem('mc.proxy.v2.' + state.clip.dir); } catch {}
  }
  state.proxySegs = [];
  state.proxySeg = null;
  state.proxyReady = false;
  for (const id of ['cropVideo', 'cropVideoB']) $(id)?.pause?.();
  showProxyElement('a', false);
  showProxyElement('b', false);
}

// Which baked segment covers an output second, if any.
function segmentAt(outSec) {
  let hit = null;
  for (const s of state.proxySegs) {
    if (s.start <= outSec + 1e-6) {
      if (!hit || s.start > hit.start) hit = s;
    }
  }
  if (!hit) return null;
  if (hit.duration > 0 && outSec > hit.start + hit.duration) return null;
  return hit;
}

// Points the named element at a segment and seeks it to an output second.
function loadSegmentInto(which, seg, outSec) {
  const el = proxyVideoEl(which);
  const url = mediaUrl(seg.path);
  const bust = url.startsWith('/media') ? '&v=' : '?v=';
  el.src = url + bust + Date.now();
  el.onloadedmetadata = () => {
    el.currentTime = Math.max(0, Math.min(seg.duration || 1e9, outSec - seg.start));
  };
  return el;
}

function showProxyElement(which, show) {
  proxyVideoEl(which).classList.toggle('is-on', show);
}

/**
 * Makes the right pane show the segment covering `outSec`, swapping elements so
 * the change is a visibility flip rather than a load.
 */
async function syncProxyTo(outSec) {
  if (state.previewHeight) return false;
  const seg = segmentAt(outSec);
  if (!seg) {
    // Nothing baked here: drop back to the still, and start baking around the
    // playhead if nothing is already in flight.
    state.proxySeg = null;
    state.proxyReady = false;
    showProxyElement(state.proxyActive, false);
    showProxyElement(state.proxyActive === 'a' ? 'b' : 'a', false);
    state.loadingSegment = null;
    activeProxyEl().pause();
    if (state.playing && state.proxySegs.length) maybeBakeAround(outSec);
    return false;
  }
  state.proxyReady = true;
  if (state.proxySeg && state.proxySeg.path === seg.path) {
    // Same segment: just follow the clock.
    const el = activeProxyEl();
    const local = outSec - seg.start;
    if (el.readyState >= 1 && !el.seeking && Math.abs(el.currentTime - local) > (state.playing ? 0.2 : 0.5 / outputFps())) {
      try { el.currentTime = local; } catch {}
    }
    return true;
  }
  // Different segment: load it into the idle element, then flip.
  if (state.loadingSegment === seg) return false;
  state.loadingSegment = seg;
  const dir = state.clip?.dir, edit = editText();
  const target = state.proxyActive === 'a' ? 'b' : 'a';
  const el = loadSegmentInto(target, seg, outSec);
  await new Promise((res) => {
    if (el.readyState >= 1) return res();
    const done = () => res();
    el.addEventListener('loadedmetadata', done, { once: true });
    el.addEventListener('error', done, { once: true });
    setTimeout(done, 1500);
  });
  if (state.loadingSegment !== seg) return false;
  state.loadingSegment = null;
  if (state.previewHeight || state.clip?.dir !== dir || editText() !== edit || !state.proxySegs.includes(seg)
      || el.readyState < 1 || el.error) return false;
  activeProxyEl().pause();
  showProxyElement(target, true);
  showProxyElement(state.proxyActive, false);
  state.proxyActive = target;
  state.proxySeg = seg;
  if (state.playing) el.play().catch(() => {});
  return true;
}

// How much of the timeline a single bake covers, either side of where it
// starts. A long take takes minutes end to end, and only the stretch around
// the playhead is being watched.
const PROXY_WINDOW_SEC = 30;

function proxyTotalOutput() {
  const d = speedDuration();
  return d > 0 ? d : state.clip ? state.clip.duration : 0;
}

// Bake around an output second when that second itself is not covered. Asking
// for a whole window first would rebuild stretches that already exist, which on
// a long take is minutes of work for nothing.
async function maybeBakeAround(outSec) {
  if (!state.clip || state.proxyBusy || state.proxyStale) return;
  const total = proxyTotalOutput();
  if (total <= 0) return;
  if (segmentAt(outSec)) return;
  // Start from the playhead so the wait is for the picture being looked at,
  // and run forward from there.
  const { from, to } = gridRange(outSec, total);
  await bakeSegment(from, to);
}

// Segment edges sit on a fixed grid so a bake always produces the same pieces.
// Baking from wherever the playhead happened to be left fragments that partly
// covered each other and made "which piece covers this second" ambiguous.
function gridRange(outSec, total) {
  const i = Math.max(0, Math.floor(outSec / PROXY_WINDOW_SEC));
  const from = i * PROXY_WINDOW_SEC;
  return { from, to: Math.min(total, from + PROXY_WINDOW_SEC) };
}

async function bakeSegment(fromSec, toSec) {
  if (!state.clip) return;
  if (state.proxyBusy) {
    // A second bake has to be told rather than silently dropped, or the button
    // looks dead while the first one runs.
    toast('已有预览正在生成，请稍候', 2200);
    return;
  }
  if (toSec - fromSec < 0.5) return;
  const dir = state.clip.dir, edit = editText(), fps = outputFps();
  const manifest = state.proxyManifest;
  state.proxyBusy = true;
  state.proxyBaking = { from: fromSec, to: toSec };
  const btn = $('btnProxy');
  const bar = $('proxyProgress');
  const fill = $('proxyBar');
  const pctEl = $('proxyPercent');
  btn.disabled = true;
  btn.textContent = '生成中…';
  bar.classList.remove('is-hidden');
  pctEl.classList.remove('is-hidden');
  fill.style.width = '0%';
  pctEl.textContent = '0%';

  const poll = setInterval(async () => {
    try {
      const p = await invoke('export_progress');
      if (!p || !p.active || p.kind !== 'proxy') return;
      const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
      fill.style.width = pct + '%';
      pctEl.textContent = p.total ? `${pct}%` : '准备中…';
    } catch {}
  }, 250);

  try {
    const result = await invoke('render_proxy_segment', {
      dir,
      edit,
      height: 480,
      fromSec,
      toSec,
    });
    // Persist which files belong to this edit; old segments can still exist
    // on disk after a parameter change or a restart.
    const paths = manifest?.edit === edit && manifest.fps === fps && Array.isArray(manifest.paths)
      ? manifest.paths : [];
    const next = { edit, fps, paths: [...new Set([...paths, String(result).split('|')[0]])] };
    try { localStorage.setItem('mc.proxy.v2.' + dir, JSON.stringify(next)); } catch {}
    if (state.previewHeight || state.clip?.dir !== dir || editText() !== edit) return;
    state.proxyManifest = next;
    // The segments just written match the edit as it stands, so the stale flag
    // from an earlier parameter change no longer applies to them.
    state.proxyStale = false;
    $('btnProxy').classList.remove('is-on');
    await refreshProxySegments();
    // Land on something that exists. If the playhead's own stretch has no
    // segment - it moved during the bake, or the edit shifted - falling back to
    // the nearest one beats showing nothing after a multi-second wait.
    const out = srcToOut(state.frame / outputFps());
    if (!state.playing && !segmentAt(out) && state.proxySegs.length) {
      let best = state.proxySegs[0];
      for (const s of state.proxySegs) {
        if (Math.abs(s.start - out) < Math.abs(best.start - out)) best = s;
      }
      state.frame = Math.round(outToSrc(best.start) * outputFps());
      playOutT = best.start;
      playOutAtStart = best.start;
      drawTimeline();
      drawLeft();
    }
    await syncProxyTo(srcToOut(state.frame / outputFps()));
  } catch (e) {
    toast('生成失败: ' + e, 3000);
  } finally {
    clearInterval(poll);
    bar.classList.add('is-hidden');
    pctEl.classList.add('is-hidden');
    state.proxyBusy = false;
    state.proxyBaking = null;
    btn.disabled = false;
    btn.textContent = '生成预览';
  }
}

async function generateProxy() {
  // The button bakes the window around the playhead. On its own that is all the
  // proxy is for: the stretch being watched, not the whole take.
  if (!state.clip || state.proxyBusy) return;
  const out = srcToOut(state.frame / outputFps());
  const total = proxyTotalOutput();
  const { from, to } = gridRange(out, total);
  await bakeSegment(from, to);
  if (state.proxySegs.length) toast(`已烘焙 ${(to - from).toFixed(0)}s 预览`, 1800);
}

/* ---------------- timeline ---------------- */
const TL = { dragging: false, pad: 14 };

function tlGeom() {
  const cv = $('tlCanvas');
  const { ctx, w, h } = sizeCanvas(cv);
  const dur = state.clip ? state.clip.duration : 1;
  // zoom 0 = whole clip; 1 = 2x; 2 = 4x. The window follows the playhead so
  // zooming in keeps the current frame visible instead of snapping to the start.
  const span = Math.max(0.5, dur / Math.pow(2, state.zoom || 0));
  const fps = state.bake ? state.bake.fps : 30;
  const playT = state.frame / fps;
  const start = dur - span <= 0
    ? 0
    : state.tlPan !== null
      ? Math.min(Math.max(0, state.tlPan), dur - span)
      : Math.min(Math.max(0, playT - span / 2), dur - span);
  return { ctx, w, h, dur, span, start, x0: TL.pad, x1: w - TL.pad };
}

function timeToX(g, t) {
  return g.x0 + ((t - g.start) / g.span) * (g.x1 - g.x0);
}
function xToTime(g, x) {
  const t = g.start + ((x - g.x0) / (g.x1 - g.x0)) * g.span;
  return Math.max(0, Math.min(g.dur, t));
}

const TRIM_HIT = 10;

// Pixel edges for every kept range, in the same order as `state.trims`.
function trimEdges(g) {
  return state.trims.map((t) => ({ a: timeToX(g, t.a), b: timeToX(g, t.b) }));
}

// Keeps the ranges ordered, inside the clip and free of overlaps, so the
// engine sees a sane list however the pointer was dragged.
function normalizeTrims() {
  const dur = state.clip ? state.clip.duration : Infinity;
  const fps = state.bake ? state.bake.fps : 30;
  const minGap = 3 / fps;
  const list = state.trims
    .map((t) => ({ a: Math.max(0, Math.min(t.a, t.b)), b: Math.min(dur, Math.max(t.a, t.b)) }))
    .filter((t) => t.b - t.a >= minGap)
    .sort((x, y) => x.a - y.a);
  const merged = [];
  for (const t of list) {
    const last = merged[merged.length - 1];
    if (last && t.a <= last.b + 1e-6) {
      last.b = Math.max(last.b, t.b);
    } else {
      merged.push({ a: t.a, b: t.b });
    }
  }
  state.trims = merged;
}

// Total kept seconds.
function trimTotal() {
  return state.trims.reduce((sum, t) => sum + Math.max(0, t.b - t.a), 0);
}

/* ---------------- speed regions ---------------- */
const SPEED_MIN = 0.25;
const SPEED_MAX = 4;

// Pixel edges for every speed region, in the same order as `state.speeds`.
function speedEdges(g) {
  return state.speeds.map((v) => ({ a: timeToX(g, v.a), b: timeToX(g, v.b) }));
}

// Where the little minus badge sits for a region, or null when the box is too
// narrow to hold one without covering the label.
const SPEED_DEL_R = 6;
const SPEED_DEL_INSET = 11;
function speedDeleteSpot(g, i, laneY) {
  const e = speedEdges(g)[i];
  if (!e) return null;
  // Needs room for both badges, since the lock sits at the other end.
  if (e.b - e.a < SPEED_DEL_INSET * 2 + SPEED_DEL_R + 3) return null;
  return { x: e.a + SPEED_DEL_INSET, y: laneY + SPEED_DEL_INSET };
}

// The edit lock, at the region's top-right corner. It has to exist even on a
// narrow box - that is where adjusting a fiddly region begins - so it wins the
// space and the minus badge is the one that steps aside.
function speedEditSpot(g, i, laneY) {
  const e = speedEdges(g)[i];
  if (!e) return null;
  if (e.b - e.a < SPEED_DEL_R * 2 + 6) return null;
  return { x: e.b - SPEED_DEL_INSET, y: laneY + SPEED_DEL_INSET };
}

function deleteSpeedRegion(i) {
  if (i < 0 || i >= state.speeds.length) return;
  pushUndo();
  state.speeds.splice(i, 1);
  if (state.speedEdit === i) state.speedEdit = -1;
  else if (state.speedEdit > i) state.speedEdit--;
  if (state.speedSel === i) state.speedSel = -1;
  else if (state.speedSel > i) state.speedSel--;
  normalizeSpeeds();
  syncSpeedControls();
  drawTimeline();
  drawLeft();
  markTrimDirty();
}

// Sorted, inside the clip and free of overlaps, so the engine sees a sane list.
// The newer region keeps its span and takes over from where the older one ends.
function normalizeSpeeds() {
  const dur = state.clip ? state.clip.duration : Infinity;
  const fps = state.bake ? state.bake.fps : 30;
  const minGap = 3 / fps;
  // Overlaps are kept: regions stack instead of truncating, so a span can be
  // sped up again without redrawing everything around it.
  const list = state.speeds
    .map((v) => ({
      a: Math.max(0, Math.min(v.a, v.b)),
      b: Math.min(dur, Math.max(v.a, v.b)),
      speed: Math.max(SPEED_MIN, Math.min(SPEED_MAX, Number(v.speed) || 1)),
    }))
    .filter((v) => v.b - v.a >= minGap)
    .sort((x, y) => x.a - y.a);
  // Sorting can move a region to another index, and filtering can drop one, so
  // a lock held by index would end up on a different region. Release it rather
  // than silently unlock the wrong one.
  if (list.length !== state.speeds.length) {
    state.speedEdit = -1;
    state.speedSel = -1;
  } else if (state.speedEdit >= 0) {
    const locked = state.speeds[state.speedEdit];
    const moved = list.findIndex(
      (r) => r.a === locked.a && r.b === locked.b && r.speed === locked.speed
    );
    state.speedEdit = moved;
    state.speedSel = moved;
  }
  state.speeds = list;
  if (state.speedSel >= list.length) state.speedSel = list.length - 1;
}

function speedTotal() {
  return state.speeds.reduce((sum, v) => sum + Math.max(0, v.b - v.a), 0);
}

// Playback speed at a source second. Regions stack: every one covering `t`
// multiplies in, clamped to what the frame map can express. Mirrors
// edit::speed_at.
const SPEED_EFFECTIVE_MIN = 0.1;
const SPEED_EFFECTIVE_MAX = 8;
function speedRate(t) {
  let v = 1;
  for (const r of state.speeds) if (t >= r.a && t < r.b) v *= r.speed;
  return Math.max(SPEED_EFFECTIVE_MIN, Math.min(SPEED_EFFECTIVE_MAX, v));
}

// Kept ranges in source seconds, in play order.
function keptSegs() {
  const dur = state.clip ? state.clip.duration : 0;
  return state.trims.length
    ? state.trims.map((t) => ({ a: t.a, b: t.b }))
    : [{ a: 0, b: dur }];
}

// Every stretch of the timeline with one constant speed, as
// {o: output start, a, b: source span, speed}. Both the preview clock and the
// duration estimate walk this, so they cannot drift apart.
// Playback asks for the piece layout several times a frame (the clock, the
// duration, the timeline chip), and every call rebuilt it from the regions.
// With regions stacked the cut list grows quickly, so remember the result and
// only rebuild when the edit itself changes.
let pieceCache = { key: '', pieces: [] };

function piecesKey() {
  return [
    state.clip ? state.clip.dir : '',
    state.bake ? state.bake.frames : 0,
    state.trims.map((t) => `${t.a.toFixed(4)}:${t.b.toFixed(4)}`).join(','),
    state.speeds.map((s) => `${s.a.toFixed(4)}:${s.b.toFixed(4)}:${s.speed}`).join(','),
  ].join('|');
}

function timelinePieces() {
  const key = piecesKey();
  if (pieceCache.key === key) return pieceCache.pieces;
  const pieces = buildPieces();
  pieceCache = { key, pieces };
  return pieces;
}

function buildPieces() {
  const fps = state.bake ? state.bake.fps : 30;
  const pieces = [];
  let o = 0;
  for (const s of keptSegs()) {
    if (s.b <= s.a) continue;
    const cuts = [s.a];
    for (const v of state.speeds) {
      if (v.a > s.a && v.a < s.b) cuts.push(v.a);
      if (v.b > s.a && v.b < s.b) cuts.push(v.b);
    }
    cuts.push(s.b);
    cuts.sort((x, y) => x - y);
    for (let i = 0; i < cuts.length - 1; i++) {
      const x = cuts[i], y = cuts[i + 1];
      if (y - x < 1 / fps) continue;
      const speed = speedRate((x + y) / 2);
      pieces.push({ o, a: x, b: y, speed });
      o += (y - x) / speed;
    }
  }
  return pieces;
}

// Mirrors edit::source_time_at: where an output second lands on the source.
function speedDuration() {
  const p = timelinePieces();
  return p.length ? p[p.length - 1].o + (p[p.length - 1].b - p[p.length - 1].a) / p[p.length - 1].speed : 0;
}

// Output second -> source second, and back. These are what make the preview
// play at the speed the export will use.
function outToSrc(outT) {
  const p = timelinePieces();
  if (!p.length) return outT;
  for (const q of p) {
    const len = (q.b - q.a) / q.speed;
    if (outT < q.o + len || q === p[p.length - 1]) {
      return Math.min(q.b, Math.max(q.a, q.a + Math.max(0, outT - q.o) * q.speed));
    }
  }
  return p[p.length - 1].b;
}

// Source second -> output second. Used when the clock is the raw video's own
// currentTime (no proxy to bake the speed into).
function srcToOut(srcT) {
  const p = timelinePieces();
  if (!p.length) return srcT;
  for (const q of p) {
    if (srcT < q.b || q === p[p.length - 1]) {
      return q.o + Math.max(0, Math.min(srcT, q.b) - q.a) / q.speed;
    }
  }
  const q = p[p.length - 1];
  return q.o + (q.b - q.a) / q.speed;
}

// The baked proxy already carries trims and speeds; the raw master does not.
function playingWithProxy() {
  return !state.previewHeight && state.proxyReady && !state.proxyStale && !!state.proxySeg;
}


// Shows or hides the per-region speed picker and the summary chip.
function syncSpeedControls() {
  const chip = $('speedChip');
  const pick = $('speedPick');
  const clear = $('btnSpeedClear');
  const any = state.speeds.length > 0;
  if (chip) {
    chip.style.display = any ? '' : 'none';
    if (any) {
      const n = state.speeds.length;
      chip.textContent = `变速 ${n} 段 · 成片 ${tc(speedDuration())}`;
    }
  }
  if (clear) clear.style.display = any ? '' : 'none';
  if (pick) {
    const sel = state.speeds[state.speedSel];
    pick.style.display = sel ? '' : 'none';
    if (sel) {
      pick.value = String(sel.speed);
      // The picker edits one region; the span may play faster because other
      // regions lie on top of it, so say what the stack actually resolves to.
      const eff = speedRate((sel.a + sel.b) / 2);
      pick.title = Math.abs(eff - sel.speed) < 1e-6
        ? '选中区间的播放倍速'
        : `本段 ${sel.speed}×，叠加后实际 ${eff}×`;
    }
  }
}

// Applies a speed to the selected region (or to the one under the playhead).
function setSpeed(v) {
  const i = state.speedSel >= 0 ? state.speedSel : speedUnderPlayhead();
  if (i < 0) return;
  pushUndo();
  state.speeds[i].speed = Math.max(SPEED_MIN, Math.min(SPEED_MAX, v));
  state.speedSel = i;
  const r = state.speeds[i];
  const eff = speedRate((r.a + r.b) / 2);
  if (Math.abs(eff - r.speed) > 1e-6) {
    toast(`本段 ${r.speed}×，叠加后实际 ${eff}×`, 2600);
  }
  syncSpeedControls();
  drawTimeline();
  drawLeft();
  markTrimDirty();
}

function speedUnderPlayhead() {
  const fps = state.bake ? state.bake.fps : 30;
  const t = state.frame / fps;
  return state.speeds.findIndex((v) => t >= v.a && t <= v.b);
}

function drawTimeline() {
  const g = tlGeom();
  const { ctx, w, h } = g;
  ctx.clearRect(0, 0, w, h);

  const laneY = 26;
  const laneH = h - laneY - 6;

  // ---- ruler
  ctx.strokeStyle = '#1a212c';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(g.x0, laneY - 0.5);
  ctx.lineTo(g.x1, laneY - 0.5);
  ctx.stroke();

  const step = niceStep(g.span, w / 90);
  ctx.fillStyle = '#5d6878';
  ctx.font = '10px "Segoe UI", system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (let t = Math.floor(g.start / step) * step; t <= g.start + g.span + 1e-6; t += step) {
    if (t < g.start - 1e-6) continue;
    const x = Math.round(timeToX(g, t)) + .5;
    ctx.strokeStyle = '#232b38';
    ctx.beginPath();
    ctx.moveTo(x, laneY - 6);
    ctx.lineTo(x, laneY - 1);
    ctx.stroke();
    ctx.fillText(tc(t).replace(/^00:/, ''), x + 4, 12);
  }

  // ---- lane
  const grad = ctx.createLinearGradient(0, laneY, 0, laneY + laneH);
  grad.addColorStop(0, '#151b25');
  grad.addColorStop(1, '#11161e');
  ctx.fillStyle = grad;
  roundRect(ctx, g.x0, laneY, g.x1 - g.x0, laneH, 6);
  ctx.fill();
  ctx.strokeStyle = '#232c3a';
  ctx.stroke();

  // ---- sampling density histogram
  if (state.track.length > 1) {
    const bins = Math.max(24, Math.min(600, Math.floor(g.x1 - g.x0)));
    const { counts, peak } = histBins(g, bins);
    ctx.save();
    ctx.beginPath();
    roundRect(ctx, g.x0, laneY, g.x1 - g.x0, laneH, 6);
    ctx.clip();
    const bw = (g.x1 - g.x0) / bins;
    for (let i = 0; i < bins; i++) {
      if (!counts[i]) continue;
      const hgt = Math.max(1, (counts[i] / peak) * (laneH - 8));
      ctx.fillStyle = 'rgba(79,140,255,.22)';
      ctx.fillRect(g.x0 + i * bw, laneY + laneH - 3 - hgt, Math.max(bw, 1), hgt);
    }
    ctx.restore();
  }

  // ---- keyframe ticks
  if (state.kfs.length) {
    ctx.fillStyle = 'rgba(46,230,168,.85)';
    for (const kf of state.kfs) {
      const x = timeToX(g, kf.t);
      ctx.fillRect(x - 1, laneY + 2, 2, 7);
    }
  }

  // ---- trim regions
  const edges = trimEdges(g);
  if (edges.length) {
    ctx.save();
    // everything is dimmed, then each kept range is lit back up
    ctx.fillStyle = 'rgba(5,7,10,.55)';
    ctx.fillRect(g.x0, laneY, g.x1 - g.x0, laneH);
    ctx.fillStyle = 'rgba(46,230,168,.10)';
    for (const e of edges) {
      ctx.fillRect(e.a, laneY, Math.max(1, e.b - e.a), laneH);
    }
    ctx.restore();

    ctx.strokeStyle = 'rgba(46,230,168,.9)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (const e of edges) {
      ctx.moveTo(e.a, laneY - 2); ctx.lineTo(e.a, laneY + laneH + 2);
      ctx.moveTo(e.b, laneY - 2); ctx.lineTo(e.b, laneY + laneH + 2);
    }
    ctx.stroke();

    // Grips are only draggable in 裁切 mode, so they are drawn dim otherwise:
    // a full-strength handle that ignores the pointer reads as broken.
    const live = state.trimMode;
    for (const x of edges.flatMap((e) => [e.a, e.b])) {
      ctx.fillStyle = live ? '#2ee6a8' : 'rgba(46,230,168,.32)';
      roundRect(ctx, x - 3.5, laneY + laneH / 2 - 9, 7, 18, 3);
      ctx.fill();
    }
  }

  // ---- speed regions (drawn above the trim tint, below the playhead)
  //
  // Two passes. The first draws the boxes and labels, the second the badges on
  // top: a region nested inside another used to have its badges painted over by
  // the newer box, leaving its lock unreachable.
  const se = speedEdges(g);
  if (se.length) {
    ctx.save();
    for (let i = 0; i < se.length; i++) {
      const speed = state.speeds[i].speed;
      const fast = speed >= 1;
      const heat = Math.min(1, Math.abs(Math.log2(speed)) / 2);
      const w = Math.max(1, se[i].b - se[i].a);
      const sel = i === state.speedSel;
      const unlocked = state.speedEdit === i;
      const hue = fast ? '255,176,79' : '120,180,255';
      // A region drawn on top of an earlier one only contributes its outline:
      // filling again would hide the one underneath, and with it its label.
      const covered = state.speeds.slice(0, i).some(
        (r) => r.a < state.speeds[i].b && r.b > state.speeds[i].a
      );
      if (!covered) {
        ctx.fillStyle = `rgba(${hue},${0.10 + 0.16 * heat})`;
        ctx.fillRect(se[i].a, laneY, w, laneH);
      }

      if (sel) {
        // a soft halo so the selected region reads at a glance
        ctx.strokeStyle = `rgba(${hue},.30)`;
        ctx.lineWidth = 6;
        ctx.strokeRect(se[i].a - 1, laneY + .5, w + 2, laneH - 1);
      }
      // A locked region's outline is dashed: its edges will not answer a drag,
      // and only the unlocked one gets drawable end caps.
      ctx.setLineDash(unlocked === false && i !== state.speedEdit ? [4, 3] : []);
      ctx.strokeStyle = `rgba(${hue},${sel ? 1 : 0.7})`;
      ctx.lineWidth = sel ? 2 : 1.4;
      ctx.strokeRect(se[i].a + .5, laneY + .5, w - 1, laneH - 1);
      ctx.setLineDash([]);

      if (state.speedEdit === i) {
        // end caps, only while this region is the unlocked one
        for (const x of [se[i].a, se[i].b]) {
          ctx.beginPath();
          ctx.arc(x, laneY + laneH / 2, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${hue},1)`;
          ctx.fill();
          ctx.strokeStyle = '#0a0d12';
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
      }

      // Show the factor that will actually play here. Where regions stack that
      // is their product, so a 2× drawn over a 2× stretch reads 4×, not 2×.
      const del = speedDeleteSpot(g, i, laneY);
      const labelShift = del ? SPEED_DEL_R * 2 + 2 : 0;
      if (se[i].b - se[i].a > 34 + labelShift) {
        const eff = speedRate((state.speeds[i].a + state.speeds[i].b) / 2);
        const label = Math.abs(eff - speed) < 1e-6 ? `${speed}×` : `${speed}× → ${eff}×`;
        ctx.font = '10px "Segoe UI", system-ui, sans-serif';
        ctx.fillStyle = fast ? 'rgba(255,205,150,.95)' : 'rgba(185,215,255,.95)';
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'center';
        ctx.fillText(label, (se[i].a + se[i].b + labelShift) / 2, laneY + laneH - 10);
        ctx.textAlign = 'start';
      }
    }

    // second pass: the badges, above every box. They only exist while 变速 is
    // armed - outside it a stray click must not be able to erase a region.
    for (let i = 0; i < se.length && state.speedMode; i++) {
      const sel = i === state.speedSel;
      const unlocked = state.speedEdit === i;
      const hue = state.speeds[i].speed >= 1 ? '255,176,79' : '120,180,255';

      const tog = speedEditSpot(g, i, laneY);
      if (tog) {
        ctx.beginPath();
        ctx.arc(tog.x, tog.y, SPEED_DEL_R, 0, Math.PI * 2);
        ctx.fillStyle = unlocked ? 'rgba(46,230,168,.95)' : 'rgba(12,16,22,.82)';
        ctx.fill();
        ctx.strokeStyle = unlocked ? 'rgba(12,16,22,.55)' : 'rgba(150,170,200,.85)';
        ctx.lineWidth = 1.2;
        ctx.stroke();
        const ink = unlocked ? '#0a0d12' : 'rgba(190,205,230,1)';
        ctx.strokeStyle = ink;
        ctx.fillStyle = ink;
        ctx.lineWidth = 1.5;
        if (unlocked) {
          // open padlock: the shackle is lifted off the body
          ctx.beginPath();
          ctx.arc(tog.x - 1.2, tog.y - 2.4, 1.8, Math.PI, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(tog.x - 3.0, tog.y - 2.4);
          ctx.lineTo(tog.x - 3.0, tog.y + 0.4);
          ctx.stroke();
        } else {
          // closed padlock
          ctx.beginPath();
          ctx.arc(tog.x, tog.y - 1.6, 1.7, Math.PI, Math.PI * 2);
          ctx.stroke();
        }
        ctx.fillRect(tog.x - 3.0, tog.y + 0.4, 6, 3.4);
      }

      const del = speedDeleteSpot(g, i, laneY);
      if (del) {
        ctx.beginPath();
        ctx.arc(del.x, del.y, SPEED_DEL_R, 0, Math.PI * 2);
        ctx.fillStyle = sel ? `rgba(${hue},.95)` : 'rgba(12,16,22,.82)';
        ctx.fill();
        ctx.strokeStyle = sel ? 'rgba(12,16,22,.55)' : `rgba(${hue},.85)`;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        ctx.strokeStyle = sel ? '#0a0d12' : `rgba(${hue},1)`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(del.x - 2.6, del.y);
        ctx.lineTo(del.x + 2.6, del.y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // ---- playhead
  const px = timeToX(g, state.frame / (state.bake ? state.bake.fps : 30));
  ctx.strokeStyle = '#4f8cff';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(px, laneY - 8);
  ctx.lineTo(px, laneY + laneH);
  ctx.stroke();
  ctx.fillStyle = '#4f8cff';
  roundRect(ctx, px - 4.5, laneY - 10, 9, 9, 3);
  ctx.fill();

  // while a trim handle is dragged, name the frame it is parked on
  if (state.dragHint) {
    const txt = tc(state.dragHint.t);
    const hx = timeToX(g, state.dragHint.t);
    ctx.font = '11px "Segoe UI", system-ui, sans-serif';
    const tw = ctx.measureText(txt).width + 12;
    let bx = hx - tw / 2;
    bx = Math.max(2, Math.min(bx, w - tw - 2));
    ctx.fillStyle = 'rgba(79,140,255,.95)';
    roundRect(ctx, bx, 1, tw, 17, 4);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, bx + tw / 2, 9.5);
    ctx.textAlign = 'start';
  }

  $('tcNow').textContent = tc(state.frame / (state.bake ? state.bake.fps : 30));
  const tin = $('trimIn');
  const tout = $('trimOut');
  if (tin && tout) {
    const first = state.trims[0];
    const on = !!first;
    tin.style.opacity = on ? '' : '0.35';
    tout.style.opacity = on ? '' : '0.35';
    tin.textContent = tc(on ? first.a : 0);
    tout.textContent = tc(on ? first.b : (state.clip ? state.clip.duration : 0));
  }
  const tcEl = $('trimChip');
  if (tcEl) {
    if (state.trims.length) {
      tcEl.style.display = '';
      const n = state.trims.length;
      tcEl.textContent = `保留 ${tc(trimTotal())}` + (n > 1 ? ` · ${n} 段` : '');
    } else {
      tcEl.style.display = 'none';
    }
  }
  syncSpeedControls();
}

// Binning the whole track on every redraw is O(n) - with a long recording
// (250 Hz track) that is a few ms per frame at 144 Hz. The result only depends
// on the track and the visible window, so remember it.
let histCache = { track: null, start: 0, span: 0, bins: 0, counts: null, peak: 1 };

function histBins(g, bins) {
  if (
    histCache.track === state.track &&
    histCache.start === g.start &&
    histCache.span === g.span &&
    histCache.bins === bins &&
    histCache.counts
  ) {
    return histCache;
  }
  const counts = new Float32Array(bins);
  for (const t of state.track) {
    const b = Math.floor(((t[0] - g.start) / g.span) * bins);
    if (b >= 0 && b < bins) counts[b]++;
  }
  let peak = 1;
  for (let i = 0; i < bins; i++) if (counts[i] > peak) peak = counts[i];
  histCache = { track: state.track, start: g.start, span: g.span, bins, counts, peak };
  return histCache;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function niceStep(dur, target) {
  const raw = dur / Math.max(1, target);
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / pow;
  const mult = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return Math.max(0.1, mult * pow);
}

function seekTo(x) {
  seekToTime(xToTime(tlGeom(), x));
}

/// Move the playhead to a time and refresh everything that shows it.
function seekToTime(t, opts) {
  if (state.playing) stopPlayback();
  const fps = state.bake ? state.bake.fps : 30;
  const last = (state.bake ? state.bake.frames : 1) - 1;
  state.frame = Math.max(0, Math.min(last, Math.round(t * fps)));
  if (state.useVideo && opts?.noStill && !opts.keepVideos) {
    seekVideos(state.frame / fps);
  }
  drawTimeline();
  if (opts?.noStill) { drawLeft(); drawRight(); }
  else scheduleStill();
}

/// Round a time to the nearest frame, or to a click when one is close enough.
///
/// A recording's "start of the interesting part" is usually a press, so snapping
/// there means the cut lands exactly on the click instead of a few pixels off.
function snapTime(t) {
  const fps = state.bake ? state.bake.fps : 30;
  const g = tlGeom();
  const pxPerSec = (g.x1 - g.x0) / Math.max(g.span, 1e-6);
  const tol = 9 / pxPerSec;
  // A press wins over a frame boundary even when the boundary is a pixel
  // closer: the point of the snap is to land the cut on the click.
  let best = null;
  let bestD = tol;
  for (const c of state.clicks) {
    const d = Math.abs(t - c);
    if (d <= bestD) {
      best = c;
      bestD = d;
    }
  }
  if (best !== null) return best;
  return Math.round(t * fps) / fps;
}

// ---- mouse: drag trim handles, otherwise scrub
const tlCanvas = $('tlCanvas');
let tlDrag = null;
let tlDragAnchor = 0;
let scrubRaf = 0, scrubX = 0;

let panAnchorX = 0;
let panStart = 0;

tlCanvas.addEventListener('mousedown', (ev) => {
  const r = tlCanvas.getBoundingClientRect();
  const x = ev.clientX - r.left;
  const g = tlGeom();

  // middle button drags the window sideways, so a long clip can be inspected
  // at a zoom level where one pixel is one frame
  if (ev.button === 1) {
    ev.preventDefault();
    tlDrag = { kind: 'pan' };
    panAnchorX = x;
    panStart = g.start;
    return;
  }

  // The minus badge only exists while 变速 is armed: outside it the regions are
  // a read-only record of the edit, and a stray click must not erase one.
  if (state.speedMode) {
    const y = ev.clientY - r.top;
    const laneY = 26;
    for (let i = 0; i < state.speeds.length; i++) {
      const del = speedDeleteSpot(g, i, laneY);
      if (!del) continue;
      if (Math.hypot(x - del.x, y - del.y) <= SPEED_DEL_R + 2) {
        deleteSpeedRegion(i);
        return;
      }
    }
  }
  // Trim handles only respond in 裁切 mode: a stray drag on the timeline used to
  // move a kept range after the mode was switched off.
  if (state.trimMode) {
    const edges = trimEdges(g);
    for (let i = 0; i < edges.length; i++) {
      if (Math.abs(x - edges[i].a) <= TRIM_HIT) {
        pushUndo();
        tlDrag = { kind: 'edge', i, which: 'a' };
        return;
      }
      if (Math.abs(x - edges[i].b) <= TRIM_HIT) {
        pushUndo();
        tlDrag = { kind: 'edge', i, which: 'b' };
        return;
      }
    }
  }
  // The edit toggle belongs to 变速 mode as well: unlocking outside it would
  // leave a region whose edges cannot actually be dragged.
  if (state.speedMode) {
    const y = ev.clientY - r.top;
    const laneY = 26;
    for (let i = 0; i < state.speeds.length; i++) {
      const tog = speedEditSpot(g, i, laneY);
      if (!tog) continue;
      if (Math.hypot(x - tog.x, y - tog.y) <= SPEED_DEL_R + 2) {
        // one at a time: opening another closes the previous
        state.speedEdit = state.speedEdit === i ? -1 : i;
        state.speedSel = state.speedEdit;
        syncSpeedControls();
        drawTimeline();
        if (state.speedEdit >= 0) {
          toast('已解锁该区间的边界，拖动两端调整；再次点击锁定', 2400);
        }
        return;
      }
    }
  }
  if (state.speedMode) {
    // Only the unlocked region answers a boundary grab. Without this the
    // pointer hit whichever edge was nearest, so touching A moved B.
    const se = speedEdges(g);
    if (state.speedEdit >= 0 && se[state.speedEdit]) {
      const e = se[state.speedEdit];
      const nearA = Math.abs(x - e.a) <= TRIM_HIT * 1.6;
      const nearB = Math.abs(x - e.b) <= TRIM_HIT * 1.6;
      if (nearA || nearB) {
        pushUndo();
        tlDrag = { kind: 'speedEdge', i: state.speedEdit, which: nearA ? 'a' : 'b' };
        tlDragAnchor = xToTime(g, x);
        drawTimeline();
        return;
      }
    }
    // A press that turns into a drag lays a new region; a press that never
    // moves just selects the one under the pointer, so its factor can be read
    // and changed without accidentally stacking an empty region on top.
    const hit = se.findIndex((e) => x >= e.a - 4 && x <= e.b + 4);
    tlDrag = {
      kind: 'speedPress',
      i: hit,
      anchorX: x,
      anchorT: snapTime(xToTime(g, x)),
    };
    return;
  }
  if (state.trimMode) {
    pushUndo();
    const t = snapTime(xToTime(g, x));
    state.trims.push({ a: t, b: t });
    tlDrag = { kind: 'new', i: state.trims.length - 1 };
    tlDragAnchor = t;
    drawTimeline();
    return;
  }
  // clicking a speed region selects it, so its factor can be changed without
  // entering 变速 mode
  {
    const se = speedEdges(g);
    for (let i = 0; i < se.length; i++) {
      if (x >= se[i].a && x <= se[i].b) {
        state.speedSel = i;
        syncSpeedControls();
        drawTimeline();
        break;
      }
    }
  }
  tlDrag = { kind: 'seek' };
  seekTo(x);
});

// wheel zooms around the pointer, which is the only place you want to keep still
tlCanvas.addEventListener('wheel', (ev) => {
  if (!state.clip) return;
  ev.preventDefault();
  const r = tlCanvas.getBoundingClientRect();
  const g = tlGeom();
  const x = ev.clientX - r.left;
  const under = xToTime(g, x);
  const frac = (under - g.start) / Math.max(g.span, 1e-6);
  state.zoom = Math.max(-4, Math.min(7, (state.zoom || 0) + (ev.deltaY < 0 ? 0.5 : -0.5)));
  const span2 = Math.max(0.35, g.dur / Math.pow(2, state.zoom));
  state.tlPan = Math.max(0, Math.min(under - frac * span2, Math.max(0, g.dur - span2)));
  drawTimeline();
  drawLeft();
}, { passive: false });

tlCanvas.addEventListener('dblclick', (ev) => {
  const r = tlCanvas.getBoundingClientRect();
  const t = xToTime(tlGeom(), ev.clientX - r.left);
  // Speed regions are removed only by their own minus badge. A double-click
  // there was too easy to trigger by accident while scrubbing.
  // Removing a kept range is an edit to the trim, so it too belongs to 裁切 mode.
  if (!state.trimMode) return;
  const i = state.trims.findIndex((x) => t >= x.a && t <= x.b);
  if (i < 0) return;
  pushUndo();
  state.trims.splice(i, 1);
  normalizeTrims();
  drawTimeline();
  drawLeft();
  markTrimDirty();
});

window.addEventListener('mousemove', (ev) => {
  if (!tlDrag) return;
  const r = tlCanvas.getBoundingClientRect();
  const x = ev.clientX - r.left;
  if (tlDrag.kind === 'seek') {
    scrubX = x;
    if (!scrubRaf) scrubRaf = requestAnimationFrame(() => { scrubRaf = 0; seekTo(scrubX); });
    return;
  }
  if (tlDrag.kind === 'pan') {
    const g = tlGeom();
    const perPx = g.span / Math.max(1, g.x1 - g.x0);
    const start = panStart - (x - panAnchorX) * perPx;
    state.tlPan = Math.max(0, Math.min(start, Math.max(0, g.dur - g.span)));
    drawTimeline();
    return;
  }

  const g = tlGeom();
  const t = xToTime(g, x);
  const fps = state.bake ? state.bake.fps : 30;
  const minGap = 3 / fps;

  if (tlDrag.kind === 'new') {
    const range = state.trims[tlDrag.i];
    if (!range) return;
    const ta = snapTime(tlDragAnchor);
    const tb = snapTime(t);
    range.a = Math.min(ta, tb);
    range.b = Math.max(ta, tb);
    state.dragHint = { t: tb };
    seekToTime(tb, { noStill: true });
    drawTimeline();
    drawLeft();
    return;
  }

  // A pending press becomes a new region only once the pointer has actually
  // travelled; below the threshold it is still a click on whatever it was over.
  if (tlDrag.kind === 'speedPress') {
    if (Math.abs(x - tlDrag.anchorX) < 3) return;   // still a click so far
    pushUndo();
    const t0 = tlDrag.anchorT;
    state.speeds.push({ a: t0, b: t0, speed: 2 });
    state.speedSel = state.speeds.length - 1;
    tlDrag = { kind: 'speedNew', i: state.speeds.length - 1 };
    tlDragAnchor = t0;
  }
  if (tlDrag.kind === 'speedNew' || tlDrag.kind === 'speedEdge') {
    const region = state.speeds[tlDrag.i];
    if (!region) return;
    const snapped = snapTime(t);
    if (tlDrag.kind === 'speedNew') {
      const ta = snapTime(tlDragAnchor);
      region.a = Math.min(ta, snapped);
      region.b = Math.max(ta, snapped);
    } else if (tlDrag.which === 'a') {
      region.a = Math.min(Math.max(0, snapped), region.b - minGap);
    } else {
      region.b = Math.max(Math.min(g.dur, snapped), region.a + minGap);
    }
    state.dragHint = { t: snapped };
    drawTimeline();
    drawLeft();
    return;
  }

  const range = state.trims[tlDrag.i];
  if (!range) return;
  const snapped = snapTime(t);
  if (tlDrag.which === 'a') {
    range.a = Math.min(Math.max(0, snapped), range.b - minGap);
  } else {
    range.b = Math.max(Math.min(g.dur, snapped), range.a + minGap);
  }
  // the frame under the handle is the one being chosen, so show it
  state.dragHint = { t: tlDrag.which === 'a' ? range.a : range.b };
  seekToTime(state.dragHint.t, { noStill: true });
  drawTimeline();
  drawLeft();
});

window.addEventListener('mouseup', () => {
  if (scrubRaf) { cancelAnimationFrame(scrubRaf); scrubRaf = 0; seekTo(scrubX); }
  if (tlDrag && tlDrag.kind === 'new') {
    // a click without a drag should not leave a zero-length range behind
    const fps = state.bake ? state.bake.fps : 30;
    const range = state.trims[tlDrag.i];
    if (range && range.b - range.a < 3 / fps) state.trims.splice(tlDrag.i, 1);
    normalizeTrims();
    drawTimeline();
    drawLeft();
    markTrimDirty();
  } else if (tlDrag && tlDrag.kind === 'edge') {
    normalizeTrims();
    drawTimeline();
    drawLeft();
    markTrimDirty();
  } else if (tlDrag && tlDrag.kind === 'speedPress') {
    // Never moved: this was a click, so select the region it landed on, or
    // move the playhead when it landed on empty lane.
    if (tlDrag.i >= 0) {
      state.speedSel = tlDrag.i;
      syncSpeedControls();
      drawTimeline();
    } else {
      seekToTime(tlDrag.anchorT);
    }
  } else if (tlDrag && tlDrag.kind === 'speedNew') {
    const fps = state.bake ? state.bake.fps : 30;
    const region = state.speeds[tlDrag.i];
    if (region && region.b - region.a < 3 / fps) state.speeds.splice(tlDrag.i, 1);
    normalizeSpeeds();
    syncSpeedControls();
    drawTimeline();
    drawLeft();
    markTrimDirty();
  } else if (tlDrag && tlDrag.kind === 'speedEdge') {
    // Stays unlocked: adjusting a region is usually several drags, and locking
    // after each one made the user hunt for the badge again every time.
    normalizeSpeeds();
    syncSpeedControls();
    drawTimeline();
    drawLeft();
    markTrimDirty();
  }
  if (state.dragHint) {
    state.dragHint = null;
    drawTimeline();
  }
  tlDrag = null;
});

let trimTimer = 0;
function markTrimDirty() {
  scheduleSaveEdit();
  // Trims AND speed regions change what the baked proxy should show, so it has
  // to be rebuilt; otherwise the right viewport keeps playing the old timeline.
  invalidateProxy();
  const pb = $('btnProxy');
  if (pb) pb.classList.add('is-on');
  clearTimeout(trimTimer);
  trimTimer = setTimeout(() => {
    const dur = state.clip ? state.clip.duration : 0;
    const full = state.trims.length === 1
      && state.trims[0].a <= 0.001
      && state.trims[0].b >= dur - 0.02;
    if (full) {
      state.trims = [];   // the whole clip kept == no trim
      drawTimeline();
    }
  }, 50);
}

document.querySelectorAll('#tlZoom button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('#tlZoom button').forEach((x) => x.classList.remove('is-active'));
    b.classList.add('is-active');
    state.zoom = Number(b.dataset.z);
    drawTimeline();
  };
});

/* ---------------- playback ---------------- */
// The playhead and the timeline are both on the SOURCE clock: `state.frame` is a
// source frame and the ruler shows source seconds. Speed regions change how fast
// we walk that clock, not where the playhead sits. So playback advances a virtual
// output clock and maps it back onto source time every tick.
let playTimer = 0;
let playOutT = 0;
let playOutStart = 0;
let playOutAtStart = 0;

// The `speed` of the piece an output second falls in, 1 outside every region.
function pieceAt(outT) {
  const p = timelinePieces();
  if (!p.length) return null;
  for (const q of p) {
    if (outT < q.o + (q.b - q.a) / q.speed) return q;
  }
  return p[p.length - 1];
}

// Chromium accepts playbackRate up to 16 and throws beyond it, but the bound
// is not part of any spec, so it is probed once against the element rather than
// hard-coded - clamping below what the engine allows was what made a stacked
// 8x region drift and re-seek on every frame.
let rateCeiling = 0;

function maxPlaybackRate(el) {
  if (rateCeiling) return rateCeiling;
  const probe = el || document.createElement('video');
  const saved = probe.playbackRate;
  let lo = 1;
  let hi = 32;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    try {
      probe.playbackRate = mid;
      lo = mid;
    } catch {
      hi = mid - 1;
    }
  }
  try { probe.playbackRate = saved; } catch {}
  rateCeiling = Math.max(1, lo);
  return rateCeiling;
}

let playRaf = 0;
let lastTickTime = 0;

function setMasterRate(v, speed) {
  const rate = Math.min(maxPlaybackRate(v), Math.max(0.25, speed));
  if (v.playbackRate !== rate) v.playbackRate = rate;
  return rate;
}

function playVideos(on) {
  const v = $('viewVideo');
  if (!on) {
    for (const el of [v, $('cropVideo'), $('cropVideoB')]) el.pause();
    return;
  }
  playOutAtStart = playOutT = srcToOut(state.frame / outputFps());
  lastTickTime = playOutStart = performance.now();
  if (!state.useVideo) return;
  const src = outToSrc(playOutT);
  if (Math.abs(v.currentTime - src) > 0.5 / outputFps()) v.currentTime = src;
  setMasterRate(v, pieceAt(playOutT)?.speed || 1);
  v.play().catch(e => {
    if (e.name !== 'AbortError' && state.playing) { stopPlayback(); toast('播放失败：' + e.message); }
  });
  if (playingWithProxy()) {
    const el = activeProxyEl();
    el.currentTime = Math.max(0, playOutT - state.proxySeg.start);
    el.play().catch(() => {});
  }
}

function tickVideo() {
  if (!state.playing) return;
  const v = $('viewVideo'), now = performance.now();
  const elapsed = (now - lastTickTime) / 1000;
  lastTickTime = now;
  if (v.readyState >= 2 && !v.seeking) {
    const piece = pieceAt(playOutT);
    const speed = piece?.speed || 1;
    const rate = setMasterRate(v, speed);
    // Both panes follow decoded source time, including buffering. Only rates
    // outside the media element's range need a clock with occasional seeks.
    if (rate === speed) {
      playOutT = srcToOut(v.currentTime);
    } else {
      playOutT += elapsed;
    }
    const source = outToSrc(playOutT);
    const next = pieceAt(playOutT);
    if ((next !== piece && Math.abs(v.currentTime - source) > 0.5 / outputFps()) ||
        (rate !== speed && Math.abs(v.currentTime - source) > 0.1)) {
      v.currentTime = source;
    }
    if (next !== piece) setMasterRate(v, next?.speed || 1);
    const frame = Math.max(0, Math.min(state.bake.frames - 1, Math.round(source * outputFps())));
    if (!state.previewHeight && state.proxySegs.length) queueProxySync(playOutT);
    if (frame !== state.frame) {
      state.frame = frame;
      drawTimeline(); drawLeft(); drawRight();
    }
    if (playOutT >= speedDuration() - 0.001) {
      onPlaybackEnd();
      if (!state.playing) return;
    }
  }
  playRaf = requestAnimationFrame(tickVideo);
}

function stopPlayback() {
  state.playing = false;
  cancelAnimationFrame(playRaf);
  $('icoPlay').style.display = '';
  $('icoPause').style.display = 'none';
  clearInterval(playTimer);
  playVideos(false);
  // Leave the preview parked on the frame under the playhead, so resuming or
  // scrubbing does not jump back to wherever the master happened to stop.
  const fps = state.bake ? state.bake.fps : 30;
  if (state.useVideo) seekVideos(state.frame / fps);
}

function startPlayback() {
  if (!state.clip || !state.bake) return;
  cancelAnimationFrame(playRaf);
  state.playing = true;
  $('icoPlay').style.display = 'none';
  $('icoPause').style.display = '';
  clearInterval(playTimer);
  playVideos(true);

  if (state.useVideo) {
    tickVideo();
    return;
  }
  // fallback: no video available, drive stills on a timer - on the output clock,
  // so speed regions still change the pace of the preview
  const fps = state.bake ? state.bake.fps : 30;
  const last = (state.bake ? state.bake.frames : 1) - 1;
  playTimer = setInterval(() => {
    playOutT = playOutAtStart + (performance.now() - playOutStart) / 1000;
    const piece = pieceAt(playOutT);
    const srcT = piece ? piece.a + Math.max(0, playOutT - piece.o) * piece.speed : playOutT;
    const end = speedDuration() || (state.clip ? state.clip.duration : 0);
    if (playOutT >= end - 1e-3) {
      state.frame = last;
      drawTimeline();
      drawLeft();
      scheduleStill();
      onPlaybackEnd();
      return;
    }
    state.frame = Math.max(0, Math.min(last, Math.round(srcT * fps)));
    drawTimeline();
    drawLeft();
    scheduleStill();
  }, 90);
}

// The element's ended event can arrive just after the timeline wrapped.
let lastRestart = 0;

// Rewind to the first frame without leaving the playing state.
function replayFromStart() {
  lastRestart = performance.now();
  const src0 = outToSrc(0);
  state.frame = Math.round(src0 * (state.bake ? state.bake.fps : 30));
  playOutAtStart = 0;
  playOutT = 0;
  playOutStart = performance.now();
  if (state.useVideo) {
    playVideos(true);
    if (state.proxySegs.length) queueProxySync(0);
  }
  drawTimeline();
  drawLeft();
  if (!state.useVideo) scheduleStill();
}

function onPlaybackEnd() {
  if (!state.playing) return;
  if (performance.now() - lastRestart < 250) return;
  if (state.loop) {
    replayFromStart();
    if (!state.useVideo) startPlayback(); // the still timer needs a fresh origin
  } else {
    stopPlayback();
  }
}

$('viewVideo').addEventListener('ended', onPlaybackEnd);

function togglePlay() {
  if (state.playing) {
    stopPlayback();
    return;
  }
  // pressing play while parked on the last frame replays from the head,
  // otherwise it would "play" and stop again in the same instant
  const last = (state.bake ? state.bake.frames : 1) - 1;
  if (state.frame >= last) {
    state.frame = 0;
    for (const el of [$('viewVideo'), activeProxyEl()]) {
      if (el.classList.contains('is-on')) { try { el.currentTime = 0; } catch {} }
    }
    drawTimeline();
    drawLeft();
  }
  startPlayback();
}

$('btnPlay').onclick = togglePlay;

// Space toggles playback, the way every other editor does it. Typing fields keep
// their spaces: the inline number editor and the search box are inputs, and the
// record tab has its own shortcuts.
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' && e.key !== ' ') return;
  if (e.repeat) return;
  const t = e.target;
  const tag = t && t.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) {
    return;
  }
  const rec = document.getElementById('stageRecord');
  if (rec && !rec.classList.contains('is-hidden')) return;
  e.preventDefault(); // a focused button must not also click itself
  togglePlay();
});

// Frame stepping and undo, the two things a timeline is unusable without.
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const tag = t && t.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
  const rec = document.getElementById('stageRecord');
  if (rec && !rec.classList.contains('is-hidden')) return;

  // Escape closes an open region edit, the same as clicking the lock again.
  if (e.key === 'Escape' && state.speedEdit >= 0) {
    state.speedEdit = -1;
    syncSpeedControls();
    drawTimeline();
    return;
  }

  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
    return;
  }
  if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    redo();
    return;
  }

  const fps = state.bake ? state.bake.fps : 30;
  const last = (state.bake ? state.bake.frames : 1) - 1;
  const jump = (n) => {
    state.frame = Math.max(0, Math.min(last, n));
    if (state.useVideo && !state.playing) seekVideos(state.frame / fps);
    drawTimeline();
    drawLeft();
    scheduleStill();
  };

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const step = (e.shiftKey ? 10 : 1) * (e.key === 'ArrowLeft' ? -1 : 1);
    jump(state.frame + step);
  } else if (e.key === 'Home') {
    e.preventDefault();
    jump(0);
  } else if (e.key === 'End') {
    e.preventDefault();
    jump(last);
  }
});

// ---------- editable time codes ----------
// Both the playhead readout and the trim points take typed values: dragging is
// for finding a moment, typing is for landing on an exact frame.
function editTimeInline(el, seconds, commit) {
  if (el.dataset.editing) return;
  el.dataset.editing = '1';
  const prev = el.textContent;
  const ed = document.createElement('input');
  ed.type = 'text';
  ed.className = 'row-val-edit';
  ed.value = secToTc(seconds);
  el.textContent = '';
  el.appendChild(ed);
  ed.focus();
  ed.select();
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    el.dataset.editing = '';
    const v = parseTc(ed.value);
    // setting textContent already drops the input; removing it again throws and
    // would skip the commit entirely
    el.textContent = prev;
    if (ok && v !== null) commit(v);
  };
  ed.onkeydown = (ev) => {
    if (ev.key === 'Enter') finish(true);
    else if (ev.key === 'Escape') finish(false);
    ev.stopPropagation();
  };
  ed.onblur = () => finish(true);
}

// accepts 12.5, 00:12.5, 1:02.35 or 01:02:03.4
function parseTc(text) {
  const t = (text || '').trim();
  if (!t) return null;
  const parts = t.split(':').map((x) => x.trim());
  if (parts.some((x) => x === '' || isNaN(Number(x)))) return null;
  const nums = parts.map(Number);
  if (nums.length === 1) return nums[0];
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
  return null;
}

function secToTc(sec) {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

$('tcNow').ondblclick = () => {
  const fps = state.bake ? state.bake.fps : 30;
  editTimeInline($('tcNow'), state.frame / fps, (v) => seekToTime(v));
};

for (const [id, which] of [['trimIn', 'a'], ['trimOut', 'b']]) {
  $(id).ondblclick = () => {
    const first = state.trims[0];
    if (!first) {
      toast('先框选一段要保留的区间');
      return;
    }
    editTimeInline($(id), first[which], (v) => {
      pushUndo();
      const fps = state.bake ? state.bake.fps : 30;
      const dur = state.clip ? state.clip.duration : v;
      const target = state.trims[0];
      if (!target) return;
      if (which === 'a') target.a = Math.max(0, Math.min(v, target.b - 3 / fps));
      else target.b = Math.min(dur, Math.max(v, target.a + 3 / fps));
      normalizeTrims();
      drawTimeline();
      drawLeft();
      markTrimDirty();
      const after = state.trims[0] || target;
      seekToTime(which === 'a' ? after.a : after.b);
    });
  };
}

$('btnProxy').onclick = generateProxy;

$('emptyGoRecord').onclick = () => {
  document.querySelector('.tab[data-tab="record"]').click();
};

$('recBadge').onclick = () => {
  document.querySelector('.tab[data-tab="record"]').click();
};

/* ---------------- resize ---------------- */
let rzTimer = 0;
/* ---------------- draggable splits ---------------- */
// The viewports, the timeline and the params area are laid out by CSS variables,
// so dragging a handle is just a variable write. Sizes persist across runs, which
// matters because the useful split depends on the monitor.
const SPLIT_KEY = 'mc.split';

function applySplits(saved) {
  const stage = $('stageEdit');
  const vps = document.querySelector('.viewports');
  if (!stage || !vps) return;
  const rec = $('stageRecord');
  if (rec && saved.recParams) rec.style.setProperty('--rec-params-h', saved.recParams + 'px');
  if (saved.tl) stage.style.setProperty('--tl-h', saved.tl + 'px');
  if (saved.params) stage.style.setProperty('--params-h', saved.params + 'px');
  if (saved.vp) vps.style.setProperty('--vp-left', saved.vp + '%');
}

function relayout() {
  drawLeft();
  drawRight();
  drawTimeline();
}

function initSplits() {
  const stage = $('stageEdit');
  const vps = document.querySelector('.viewports');
  const timeline = document.querySelector('.timeline');
  const params = document.querySelector('.params');
  if (!stage || !vps || !timeline || !params) return;

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SPLIT_KEY) || '{}'); } catch {}
  applySplits(saved);

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // two viewports: share the row width
  let vpStart = 0, vpW = 1;
  $('splitVp')?.addEventListener('pointerdown', (e) => {
    vpW = vps.getBoundingClientRect().width - 14 || 1;
    vpStart = e.clientX;
    const left = vps.querySelector('.vp').getBoundingClientRect().width;
    const pct0 = (left / vpW) * 100;
    const onMove = (ev) => {
      const pct = clamp(pct0 + ((ev.clientX - vpStart) / vpW) * 100, 22, 78);
      vps.style.setProperty('--vp-left', pct + '%');
    };
    const move = (ev) => onMove(ev);
    const up = () => {
      $('splitVp').removeEventListener('pointermove', move);
      $('splitVp').removeEventListener('pointerup', up);
      saved.vp = parseFloat(vps.style.getPropertyValue('--vp-left')) || 50;
      localStorage.setItem(SPLIT_KEY, JSON.stringify(saved));
    };
    $('splitVp').addEventListener('pointermove', move);
    $('splitVp').addEventListener('pointerup', up);
  });

  // stage rows: dragging the upper handle grows the viewports by shrinking the
  // timeline, the lower one shrinks the params area
  let rowStart = 0, tl0 = 0, params0 = 0, stageH = 0;
  const rowDrag = (id, kind) => {
    const h = $(id);
    if (!h) return;
    h.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { h.setPointerCapture(e.pointerId); } catch {}
      h.classList.add('dragging');
      document.body.classList.add('split-drag', 'rows');
      rowStart = e.clientY;
      tl0 = timeline.getBoundingClientRect().height;
      params0 = params.getBoundingClientRect().height;
      stageH = stage.getBoundingClientRect().height;
      const move = (ev) => {
        const dy = ev.clientY - rowStart;
        if (kind === 'tl') {
          const v = clamp(tl0 - dy, 56, Math.max(56, stageH - params0 - 160));
          stage.style.setProperty('--tl-h', Math.round(v) + 'px');
        } else {
          const v = clamp(params0 - dy, 84, Math.max(84, stageH - tl0 - 160));
          stage.style.setProperty('--params-h', Math.round(v) + 'px');
        }
        relayout();
      };
      const up = () => {
        h.removeEventListener('pointermove', move);
        h.removeEventListener('pointerup', up);
        h.removeEventListener('pointercancel', up);
        h.classList.remove('dragging');
        document.body.classList.remove('split-drag', 'rows');
        saved.tl = parseInt(stage.style.getPropertyValue('--tl-h')) || undefined;
        saved.params = parseInt(stage.style.getPropertyValue('--params-h')) || undefined;
        localStorage.setItem(SPLIT_KEY, JSON.stringify(saved));
        relayout();
      };
      h.addEventListener('pointermove', move);
      h.addEventListener('pointerup', up);
      h.addEventListener('pointercancel', up);
    });
  };
  rowDrag('splitStageA', 'tl');
  rowDrag('splitStageB', 'params');

  // recorder page: preview / control bar / params, the params panel is resizable
  const recStage = $('stageRecord');
  const recParams = recStage && recStage.querySelector('.params');
  const recHandle = $('splitRecParams');
  if (recStage && recParams && recHandle) {
    recHandle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      try { recHandle.setPointerCapture(e.pointerId); } catch {}
      recHandle.classList.add('dragging');
      document.body.classList.add('split-drag', 'rows');
      const startY = e.clientY;
      const h0 = recParams.getBoundingClientRect().height;
      const stageH = recStage.getBoundingClientRect().height;
      const move = (ev) => {
        const v = clamp(h0 - (ev.clientY - startY), 90, Math.max(90, stageH - 170));
        recStage.style.setProperty('--rec-params-h', Math.round(v) + 'px');
      };
      const up = () => {
        recHandle.removeEventListener('pointermove', move);
        recHandle.removeEventListener('pointerup', up);
        recHandle.classList.remove('dragging');
        document.body.classList.remove('split-drag', 'rows');
        saved.recParams = parseInt(recStage.style.getPropertyValue('--rec-params-h')) || undefined;
        localStorage.setItem(SPLIT_KEY, JSON.stringify(saved));
      };
      recHandle.addEventListener('pointermove', move);
      recHandle.addEventListener('pointerup', up);
    });
  }
}

initSplits();

window.addEventListener('resize', () => {
  clearTimeout(rzTimer);
  rzTimer = setTimeout(() => {
    const active = document.querySelector('.tab.is-active');
    if (active) moveGlider(active);
    drawLeft();
    drawRight();
    drawTimeline();
  }, 60);
});

window.__mc = state;   // debug/automation handle

/* ---------------- recorder preview ---------------- */
let recPreviewTimer = 0;

async function tickRecPreview() {
  if (!state.recPreviewOn) return;
  try {
    // A data URL: writing the JPEG to a file and serving it over the asset
    // protocol was measured at 23.6 ms vs 24.6 ms, so it saves no time, and the
    // browser caches the small set of filenames so the picture stops updating.
    const url = await invoke('preview_frame');
    const img = $('recPreview');
    if (url && img.src !== url) {
      img.src = url;
      if (img.complete && img.naturalWidth) {
        $('recCropInfo').textContent = `${img.naturalWidth}×${img.naturalHeight}`;
      } else {
        img.onload = () => {
          $('recCropInfo').textContent = `${img.naturalWidth}×${img.naturalHeight}`;
        };
      }
    }
    $('recEmpty').style.display = 'none';
  } catch {}
  // While recording the preview shares the main thread with the capture and
  // encoder plumbing; 5 fps is still enough to aim the camera and costs half.
  if (state.recPreviewOn) {
    recPreviewTimer = setTimeout(tickRecPreview, state.recording ? 200 : 110);
  }
}

let monitorsLoaded = false;

function paintRecHint() {
  if (state.recording) {
    $('recHint').textContent = '正在录制 — 点击方形按钮或按快捷键停止';
    return;
  }
  const m = (state.monitors || [])[state.monitor];
  const hk = state.hotkeys && (state.hotkeys[0] || state.hotkeys[1])
    ? ` · ${state.hotkeys[1] ? 'F9' : 'Ctrl+Alt+R'} 开始/停止`
    : '';
  $('recHint').textContent = (m
    ? `${m.label} · ${state.recFps} fps · 同时生成原片 / 跟拍 / 轨迹`
    : `主显示器 · ${state.recFps} fps · 同时生成原片 / 跟拍 / 轨迹`) + hk;
}

async function loadMonitors() {
  try {
    const list = await invoke('list_monitors');
    state.monitors = list || [];
    const sel = $('recMonitor');
    sel.innerHTML = state.monitors
      .map((m) => `<option value="${m.index}">${m.label}</option>`)
      .join('');
    if (state.monitor >= state.monitors.length) state.monitor = 0;
    sel.value = String(state.monitor);
    monitorsLoaded = true;
  } catch (e) {
    $('recWarn').textContent = '获取显示器列表失败: ' + e;
  }
}

async function restartPreview() {
  if (state.recording) return;
  try {
    await invoke('preview_stop');
    await invoke('preview_start', { edit: editText(), monitor: state.monitor });
  } catch (e) {
    $('recWarn').textContent = '预览启动失败: ' + e;
  }
}

async function enterRecordTab() {
  state.recPreviewOn = true;
  try {
    const on = await invoke('hud_get');
    $('hudToggle').classList.toggle('is-on', !!on);
  } catch {}
  $('recEmpty').style.display = '';
  $('recState').textContent = state.recording ? '录制中' : '待机';
  try {
    if (!monitorsLoaded) await loadMonitors();
    try {
      state.hotkeys = await invoke('hotkey_status');
    } catch {}
    if (state.nvenc === null) {
      try {
        state.nvenc = await invoke('nvenc_available');
      } catch {
        state.nvenc = false;
      }
      const box = $('recHw');
      // The saved preference decides this, not the probe: NVENC being available
      // does not mean the user wants it. It only has to be forced off when the
      // hardware cannot do it at all.
      const want = state.appSettings ? !!state.appSettings.hw : true;
      state.hw = !!state.nvenc && want;
      box.checked = state.hw;
      box.disabled = !state.nvenc;
      box.closest('.hw-chk').classList.toggle('is-off', !state.nvenc);
      if (!state.nvenc) box.closest('.hw-chk').title = '此机器未检测到可用的 NVENC';
    }
    paintRecHint();
    if (!state.recording) {
      await invoke('preview_start', { edit: editText(), monitor: state.monitor });
    }
  } catch (e) {
    $('recWarn').textContent = '预览启动失败: ' + e;
  }
  clearTimeout(recPreviewTimer);
  tickRecPreview();
}

function leaveRecordTab() {
  state.recPreviewOn = false;
  clearTimeout(recPreviewTimer);
  if (!state.recording) invoke('preview_stop').catch(() => {});
  // The frame only describes what the recorder page is previewing, so it has no
  // meaning on the editor. Leaving it on would leave a border floating over an
  // unrelated screen.
  if ($('hudToggle').classList.contains('is-on')) {
    $('hudToggle').classList.remove('is-on');
    state.hudOn = false;
    invoke('hud_set', { enabled: false }).catch(() => {});
  }
}

/* ---------------- boot ---------------- */
(async function boot() {
  loadSavedParams();
  buildParams('paramsGrid');
  buildParams('recParamsGrid');
  paintLoopToggle();
  const active = document.querySelector('.tab.is-active');
  requestAnimationFrame(() => moveGlider(active));

  await invoke('preview_set_params', { edit: editText() })
    .catch((e) => toast('参数同步失败：' + e, 4000));

  const ok = await loadClips();
  if (!ok) return;

  // preload neighbours so scrubbing feels instant
  setTimeout(() => scheduleStill(), 250);
})();

/* ---- boot: tell the watchdog the UI thread is alive ---- */
// Webview timers only run while the UI thread is pumping; a gap in these beats
// is what the Rust watchdog reports as a stall.
if (IS_TAURI) {
  setInterval(() => {
    invoke('heartbeat').catch(() => {});
  }, 2000);
}

/* ---- boot: load the saved settings before the first paint ---- */
  loadAppSettings().then((a) => {
    if (!a) {
      // one retry: the very first call can land before the IPC bridge is ready
      setTimeout(() => loadAppSettings(), 700);
      return;
    }
    state.hw = !!a.hw;
    $('hudToggle').classList.toggle('is-on', !!a.hud);
    invoke('hud_set', { enabled: !!a.hud }).catch(() => {});
  });
