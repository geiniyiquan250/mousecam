// Verifies timeline trimming, keyframe editing and proxy playback.
import fs from 'node:fs';
import path from 'node:path';

// Pure checks for framing and saving, without connecting to a user's app.
// node tools/verify-edit.mjs --aspect-selftest
if (process.argv[2] === '--aspect-selftest') {
  const { default: assert } = await import('node:assert/strict');
  const { default: vm } = await import('node:vm');
  const source = fs.readFileSync(new URL('../rust/mc-app/ui/app.js', import.meta.url), 'utf8');
  const section = (from, to) => {
    const a = source.indexOf(from), b = source.indexOf(to, a + from.length);
    assert.ok(a >= 0 && b > a, from);
    return source.slice(a, b);
  };
  const writes = [];
  let failSave = false;
  const state = { edit: { aspect: 6, aspect_w: 2.39, aspect_h: 1, width: 1080 },
    trims: [], speeds: [], kfs: [], clip: { dir: 'take-a' } };
  const box = { state, toast: () => {}, setTimeout: () => 1, clearTimeout: () => {},
    invoke: async (cmd, args) => {
      assert.equal(cmd, 'save_edit');
      if (failSave) throw new Error('disk unavailable');
      writes.push({ ...args });
    } };
  vm.createContext(box);
  vm.runInContext(section('const ASPECTS =', '/* ---------------- utils'), box);
  vm.runInContext(section('function editText(', 'function fmtRecTime('), box);
  vm.runInContext(section('let saveEditTimer =', 'function scheduleRebake('), box);
  vm.runInContext(section('function canRestoreEdit(', '// Puts a clip'), box);
  const size = (e) => Array.from(box.outputSize(e));
  for (const [w, h, height] of [[5, 4, 864], [4, 5, 1350], [2.39, 1, 452], [32, 18, 608]]) {
    assert.deepEqual(size({ ...state.edit, aspect_w: w, aspect_h: h }), [1080, height]);
  }
  const old = [608, 1920, 1080, 810, 462, 720];
  old.forEach((h, aspect) => assert.deepEqual(size({ ...state.edit, aspect }), [1080, h]));
  for (const [w, h] of [[0, 1], [-1, 1], [NaN, 1], [1, Infinity], [1e300, 1e-300], [1, 10000]]) {
    assert.throws(() => size({ ...state.edit, aspect_w: w, aspect_h: h }));
  }
  assert.throws(() => size({ ...state.edit, width: 8193 }));
  assert.throws(() => size({ ...state.edit, width: 4098, aspect_w: 1, aspect_h: 1 }));
  assert.match(box.editText(), /aspect_custom 2\.39 1\n/);

  box.scheduleSaveEdit();
  state.clip = { dir: 'take-b' };
  state.edit.aspect_w = 5;
  await box.flushSaveEdit();
  assert.equal(writes[0].dir, 'take-a');
  assert.match(writes[0].text, /aspect_custom 2\.39 1\n/);
  failSave = true;
  box.scheduleSaveEdit();
  await assert.rejects(box.flushSaveEdit());
  failSave = false;
  await box.flushSaveEdit();
  assert.equal(writes[1].dir, 'take-b');
  assert.match(writes[1].text, /aspect_custom 5 1\n/);
  state.recording = true;
  assert.equal(box.canRestoreEdit(JSON.stringify({ edit: { ...state.edit, aspect_w: 2 } })), false);
  assert.equal(box.canRestoreEdit(JSON.stringify({ edit: state.edit })), true);

  // Exercise the actual group handlers with only the DOM methods they use.
  // This tests commits and focus transitions without a browser or screen capture.
  const element = () => ({
    children: [], dataset: {}, isConnected: true, _value: '', textContent: '',
    get value() { return this._value; },
    set value(v) { this._value = String(v); },
    appendChild(el) { this.children.push(el); },
    append(...els) { this.children.push(...els); },
    setAttribute() {}, removeAttribute() {},
    contains(el) { return this === el || this.children.some((child) => child.contains(el)); },
  });
  const timers = [];
  let changes = 0, undos = 0;
  box.document = { createElement: element, activeElement: null };
  box.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  box.pushUndo = () => { undos++; };
  box.onParamChanged = () => { changes++; };
  vm.runInContext(section('function buildAspectFields(', 'function commitAspectDrafts('), box);
  state.recording = false;
  const wrap = element();
  box.buildAspectFields(wrap);
  const group = wrap.children[0], error = wrap.children[1];
  const [w, h] = group.children.map((label) => label.children[0]);
  const key = (value) => group.onkeydown({ key: value, stopPropagation() {}, preventDefault() {} });
  w.value = '5'; h.value = '4'; group.oninput();
  box.document.activeElement = h;
  group.onfocusout(); timers.shift()();
  assert.equal(changes, 0, 'moving between the pair must keep the draft');
  key('Enter');
  assert.equal(changes, 1); assert.equal(undos, 1);
  assert.equal(state.edit.aspect_h, 4);
  w.value = '0'; group.oninput(); key('Enter');
  assert.ok(error.textContent); assert.equal(changes, 1);
  key('Escape'); assert.equal(Number(w.value), 5); assert.equal(error.textContent, '');
  w.value = '2.39'; h.value = '1'; group.oninput();
  box.document.activeElement = null;
  group.onfocusout(); timers.shift()();
  assert.equal(changes, 2); assert.equal(state.edit.aspect_w, 2.39);
  state.recording = true;
  w.value = '3'; group.oninput(); key('Enter');
  assert.equal(changes, 2); assert.equal(Number(w.value), 2.39);

  vm.runInContext(section('async function refreshProxySegments(', '// Marks the baked segments'), box);
  state.recording = false;
  box.outputFps = () => 30;
  box.$ = () => ({ classList: { remove() {} } });
  box.invoke = async () => [{ path: 'old.mp4' }, { path: 'current.mp4' }];
  state.proxyManifest = { edit: box.editText(), fps: 30, paths: ['current.mp4'] };
  await box.refreshProxySegments();
  assert.equal(state.proxySegs.length, 1);
  assert.equal(state.proxySegs[0].path, 'current.mp4');
  state.edit.aspect_w = 5;
  await box.refreshProxySegments();
  assert.equal(state.proxyReady, false, 'a previous aspect must not be replayed');

  const bakes = [];
  box.invoke = (cmd, args) => {
    assert.equal(cmd, 'api_bake');
    return new Promise((resolve) => bakes.push({ args, resolve }));
  };
  vm.runInContext(section('async function rebake(', 'async function fetchStill('), box);
  const oldBake = box.rebake();
  state.edit.aspect_w = 2.39;
  const newBake = box.rebake();
  bakes[1].resolve({ aspect: '2.39:1' });
  assert.equal(await newBake, true);
  bakes[0].resolve({ aspect: '5:1' });
  assert.equal(await oldBake, false);
  assert.equal(state.bake.aspect, '2.39:1', 'late results must not replace the current aspect');
  const otherClipBake = box.rebake();
  state.clip = { dir: 'take-c' };
  bakes[2].resolve({ aspect: 'another clip' });
  assert.equal(await otherClipBake, false);
  assert.equal(state.bake.aspect, '2.39:1');

  let loaded;
  const video = { readyState: 0, addEventListener(event, fn) { if (event === 'loadedmetadata') loaded = fn; } };
  const seg = { path: 'old-aspect.mp4' }, shown = [], removed = [];
  box.loadSegmentInto = () => video;
  box.activeProxyEl = () => ({ pause() {} });
  box.segmentAt = () => seg;
  box.showProxyElement = (which, show) => { shown.push([which, show]); };
  box.localStorage = { removeItem: (key) => removed.push(key) };
  state.proxyActive = 'a';
  state.proxySegs = [seg];
  state.proxyManifest = { edit: box.editText(), fps: 30, paths: [seg.path] };
  vm.runInContext(section('function invalidateProxy(', '// Which baked segment'), box);
  vm.runInContext(section('async function syncProxyTo(', '// How much of the timeline'), box);
  const proxyLoad = box.syncProxyTo(0);
  box.invalidateProxy();
  video.readyState = 1; loaded();
  assert.equal(await proxyLoad, false);
  assert.equal(state.proxySeg, null);
  assert.equal(state.proxyManifest, null);
  assert.deepEqual(removed, ['mc.proxy.v2.take-c']);
  assert.ok(shown.every(([, show]) => !show), 'late metadata must not show an invalidated proxy');
  state.proxySegs = [seg];
  const currentProxyLoad = box.syncProxyTo(0);
  loaded();
  assert.equal(await currentProxyLoad, true);
  assert.equal(state.proxySeg, seg, 'a current proxy still loads');
  console.log('PASS: aspect inputs, bounds, presets, save/retry, recording locks, stale proxy and late async result rejection');
  process.exit(0);
}

const port = process.argv[2] || '9222';
const outDir = process.argv[3] || 'shots';
const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForPage(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const ts = await (await fetch(`${base}/json`)).json();
      const p = ts.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
      if (p?.webSocketDebuggerUrl) return p;
    } catch {}
    await sleep(300);
  }
  throw new Error('CDP target not found');
}

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = () => res();
      this.ws.onerror = () => rej(new Error('ws error'));
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method) this.events.push(m);
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); rej(new Error(`timeout ${method}`)); }
      }, 180000);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  }
  async shot(f) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
  }
  close() { try { this.ws.close(); } catch {} }
}

const results = [];
const check = (name, ok, d = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${d ? '  — ' + d : ''}`);
};

async function drag(cdp, x0, y0, x1, y1) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(90);
  const steps = 6;
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x0 + ((x1 - x0) * i) / steps,
      y: y0 + ((y1 - y0) * i) / steps,
      button: 'left',
      buttons: 1,
    });
    await sleep(60);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x1, y: y1, button: 'left', buttons: 0, clickCount: 1 });
}

async function click(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

const rect = (cdp, id) => cdp.eval(`(() => { const r = document.getElementById('${id}').getBoundingClientRect();
  return JSON.stringify({x:r.left,y:r.top,w:r.width,h:r.height}); })()`).then(JSON.parse);

(async () => {
  fs.mkdirSync(outDir, { recursive: true });
  const page = await waitForPage();
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  for (let i = 0; i < 80; i++) {
    try {
      const t = await cdp.eval(`document.getElementById('frameInfo')?.textContent || ''`);
      if (t && t !== '—') break;
    } catch {}
    await sleep(250);
  }

  // start from defaults so the capture is representative
  await cdp.eval(`document.getElementById('btnReset').click()`);
  await sleep(900);

  // ---------- 1) trim by dragging ----------
  // A trim left by an earlier run puts its grips under the drag起点, and the
  // mousedown then edits that handle instead of starting a new range.
  await cdp.eval(`(() => { window.__mc.trims = []; })()`);
  await sleep(200);
  await cdp.eval(`(() => { const b = document.getElementById('trimToggle');
    if (!b.classList.contains('is-on')) b.click(); })()`);
  await sleep(200);
  const tl = await rect(cdp, 'tlCanvas');
  const ly = tl.y + tl.h * 0.62;
  await drag(cdp, tl.x + tl.w * 0.3, ly, tl.x + tl.w * 0.7, ly);
  await sleep(500);
  const trim = await cdp.eval(`JSON.stringify(window.__mc.trims[0] || null)`);
  const chip = await cdp.eval(`document.getElementById('trimChip').style.display !== 'none'`);
  const t = JSON.parse(trim || 'null');
  check('拖拽创建裁切区间', !!t && t.b - t.a > 0.3, trim);
  check('裁切时长提示可见', chip);
  await cdp.shot(path.join(outDir, '47_trim.png'));

  // ---------- 2) keyframes ----------
  await cdp.eval(`(() => { const b = document.getElementById('kfToggle');
    if (!b.classList.contains('is-on')) b.click(); })()`);
  await sleep(200);
  const vc = await rect(cdp, 'viewCanvas');
  // two points inside the letterboxed image
  await click(cdp, vc.x + vc.w * 0.42, vc.y + vc.h * 0.45);
  await sleep(400);
  await click(cdp, vc.x + vc.w * 0.62, vc.y + vc.h * 0.55);
  await sleep(900);
  const kfs = await cdp.eval(`window.__mc.kfs.length`);
  check('创建跟随关键帧', kfs >= 2, `${kfs} 个`);
  await cdp.shot(path.join(outDir, '48_keyframes.png'));

  // ---------- 3) proxy ----------
  // The proxy is baked in segments around the playhead, so what matters is that
  // a segment exists and the follow view is playing it.
  const savedQuality = await cdp.eval(`document.getElementById('previewQuality').value`);
  const chooseQuality = (value) => cdp.eval(`(async () => {
    const sel = document.getElementById('previewQuality');
    sel.value = ${JSON.stringify(value)};
    await sel.onchange();
  })()`);
  await chooseQuality('0');
  const hadProxy = await cdp.eval(`window.__mc.proxySegs.length > 0`);
  if (!hadProxy) {
    await cdp.eval(`document.getElementById('btnProxy').click()`);
    for (let i = 0; i < 150; i++) {
      if (await cdp.eval(`window.__mc.proxySegs.length > 0`)) break;
      await sleep(1000);
    }
  }
  const segCount = await cdp.eval(`window.__mc.proxySegs.length`);
  const videoOn = await cdp.eval(
    `['cropVideo','cropVideoB'].some(id => document.getElementById(id).classList.contains('is-on'))`
  );
  check('代理分段已就绪', segCount > 0, `${segCount} 段`);
  check('跟拍视口使用视频', videoOn === true);
  await cdp.shot(path.join(outDir, '49_proxy.png'));
  await chooseQuality(savedQuality);

  // ---------- 4) playback advances through the video ----------
  // Start a quarter into the clip: a short clip would otherwise finish before the
  // second sample and both readings would be the last frame.
  await cdp.eval(`(() => { const s = window.__mc; const fps = s.bake ? s.bake.fps : 30;
    const start = Math.floor((s.bake ? s.bake.frames : 60) * 0.25);
    s.frame = start;
    for (const el of [document.getElementById('viewVideo'),
                      document.getElementById('cropVideo'),
                      document.getElementById('cropVideoB')]) {
      try { el.currentTime = start / fps; } catch {}
    } })()`);
  await sleep(350);
  await cdp.eval(`document.getElementById('btnPlay').click()`);
  await sleep(350);
  const f1 = await cdp.eval(`window.__mc.frame`);
  const ct = await cdp.eval(`document.getElementById('viewVideo').currentTime`);
  await sleep(700);
  const f2 = await cdp.eval(`window.__mc.frame`);
  await cdp.eval(`document.getElementById('btnPlay').click()`);
  check('播放推进帧号', f2 > f1, `${f1} -> ${f2}`);
  check('原片视频在播放', ct > 0, `currentTime=${Number(ct).toFixed(2)}s`);

  // ---------- 5) the export dialog offers the formats and drives the export ----------
  await cdp.eval(`document.getElementById('btnExport').click()`);
  await sleep(350);
  const dlg = await cdp.eval(`(() => {
    const m = document.getElementById('exportModal');
    return JSON.stringify({
      open: m && !m.classList.contains('is-hidden'),
      formats: [...document.getElementById('exFormat').options].map(o => o.value),
      hasQuality: !!document.getElementById('exQuality'),
      hasWidth: !!document.getElementById('exWidth'),
      hasFps: !!document.getElementById('exFps'),
    });
  })()`);
  const d = JSON.parse(dlg);
  // A count would go stale every time a format is added; require the ones the
  // dialog must always offer instead.
  const required = ['mp4_h264', 'gif', 'webp'];
  const missing = required.filter((f) => !d.formats.includes(f));
  check('导出弹窗可打开且有选项', d.open && missing.length === 0 && d.hasQuality && d.hasWidth && d.hasFps, dlg);
  await cdp.eval(`document.getElementById('exCancel').click()`);
  await sleep(200);
  check('弹窗可取消', await cdp.eval(`document.getElementById('exportModal').classList.contains('is-hidden')`));

  // ---------- 6) export respects the trim ----------
  const msg = await cdp.eval(`(async () => {
    const r = await window.__TAURI__.core.invoke('export', { dir: window.__mc.clip.dir, edit: (() => {
      const e = window.__mc.edit;
      const lines = ['zoom '+e.zoom,'expand '+e.expand,'threshold '+e.threshold,'smooth '+e.smooth,
                     'resp '+e.resp,'follow '+e.follow,'look '+e.look,'aspect '+e.aspect,
                     'aspect_custom '+e.aspect_w+' '+e.aspect_h,'width '+e.width];
      for (const t of window.__mc.trims) lines.push('trim '+t.a.toFixed(3)+' '+t.b.toFixed(3));
      return lines.join('\\n');
    })(), out: '', format: 'mp4_h264', quality: 18, width: 0, fps: 0 });
    return r;
  })()`);
  // The message is "<path>  (<frames> 帧 / <secs>s / <size>)"; take the seconds
  // and the size from those trailing fields.
  const m = String(msg).match(/\((\d+) 帧 \/ ([\d.]+)s \/ ([^)]+)\)/);
  const exported = m ? parseFloat(m[2]) : -1;
  const expected = t ? t.b - t.a : -1;
  check('导出时长等于裁切长度', Math.abs(exported - expected) < 0.35, `导出 ${exported}s / 裁切 ${expected.toFixed(2)}s`);
  check('导出结果带文件体积', !!m && /\d+(\.\d+)?\s*(KB|MB)/.test(m[3]), m ? m[3] : 'no size field');

  // Leave the editor neutral: trim mode off, and no trim/keyframes pinning the
  // viewport, or the next suite's "changing a parameter moves the viewport"
  // check sees a rect that keyframes have frozen.
  await cdp.eval(`(() => {
    const b = document.getElementById('trimToggle');
    if (b.classList.contains('is-on')) b.click();
    const k = document.getElementById('kfToggle');
    if (k && k.classList.contains('is-on')) k.click();
    window.__mc.trims = [];
    window.__mc.kfs = [];
  })()`);
  await sleep(250);

  const errs = cdp.events.filter((e) => e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error');
  check('无 console 错误', errs.length === 0, `${errs.length}`);

  cdp.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('VERIFY ERROR:', e.message); process.exit(2); });
