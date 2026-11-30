// SerialBench UI. Plain JavaScript, no build step.
//
// Data flow:
//   Rust reader thread --(raw bytes, batched ~16ms)--> onData --> records[]
//   records[] --> renderer (Text or Hex) --> #term DOM, at most once per frame
// Every received byte is kept in `records` (up to MAX_RAW bytes), so switching
// views or toggling timestamps re-renders the same data.
'use strict';

const T = window.__TAURI__;
const { invoke, Channel } = T.core;
const dialog = T.dialog;
const appWindow = T.window.getCurrentWindow();

// ---------------------------------------------------------------- settings --

const DEFAULTS = {
  port: '', customPort: '', baud: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none',
  dtr: true, rts: true, autoReconnect: true,
  view: 'text', encoding: 'utf8', newline: 'auto', hideAnsi: true, showControl: false,
  backspace: true, timestamps: false, echo: true, charMode: false,
  maxLines: 20000, fontSize: 13,
  sendMode: 'text', eol: 'lf',
  chunkSize: 256, chunkDelay: 0, lineDelay: 0, confirmDrop: true,
};
const S = loadSettings();

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('serialbench.settings') || '{}') };
  } catch { return { ...DEFAULTS }; }
}
function saveSettings() {
  try { localStorage.setItem('serialbench.settings', JSON.stringify(S)); } catch { /* ignore */ }
}

// -------------------------------------------------------------- DOM refs --

const $ = (id) => document.getElementById(id);
const el = {
  port: $('port'), customPort: $('custom-port'), refresh: $('refresh'), baud: $('baud'), frame: $('frame'),
  connect: $('connect'), connState: $('conn-state'),
  dtr: $('dtr'), rts: $('rts'), brk: $('break'),
  leds: { cts: $('led-cts'), dsr: $('led-dsr'), cd: $('led-cd'), ri: $('led-ri') },
  settingsBtn: $('settings-btn'), settings: $('settings'),
  tsBtn: $('ts-btn'), echoBtn: $('echo-btn'), charBtn: $('char-btn'),
  captureBtn: $('capture-btn'), saveBtn: $('save-btn'), clearBtn: $('clear-btn'),
  term: $('term'), jump: $('jump'), dropHint: $('drop-hint'),
  sendPanel: $('send-panel'), sendName: $('send-name'), sendProgress: $('send-progress'),
  sendStats: $('send-stats'), sendCancel: $('send-cancel'),
  input: $('input'), eol: $('eol'), send: $('send'), sendFile: $('sendfile'),
  stPort: $('st-port'), stCapture: $('st-capture'), stMsg: $('st-msg'),
  stRx: $('st-rx'), stTx: $('st-tx'), resetCounts: $('reset-counts'),
};

// ---------------------------------------------------------------- state --

const state = {
  connected: false,
  connecting: false,
  portPath: '',
  reconnecting: false,
  reconnectTimer: null,
  sending: false,
  capturing: '',
  dtr: S.dtr,
  rts: S.rts,
  rx: 0,
  tx: 0,
  ports: [],
};

// ------------------------------------------------------------ helpers --

const enc = new TextEncoder();
const fmtInt = (n) => n.toLocaleString();
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
function fmtTime(t) {
  const d = new Date(t);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}
const basename = (p) => p.split(/[\\/]/).pop();
const EOLS = { none: '', lf: '\n', cr: '\r', crlf: '\r\n' };
const errText = (e) => (typeof e === 'string' ? e : e?.message || String(e));

let msgTimer = null;
function flash(msg) {
  el.stMsg.textContent = msg;
  clearTimeout(msgTimer);
  msgTimer = setTimeout(() => (el.stMsg.textContent = ''), 4000);
}

/** Parses "48 65 6C", "0x48,0x65", "48656C", "$48 $65" into bytes. */
function parseHex(text) {
  const cleaned = text.replace(/0x|\$|\\x/gi, ' ').trim();
  if (!cleaned) return new Uint8Array(0);
  const out = [];
  for (const tok of cleaned.split(/[\s,;:]+/)) {
    if (!tok) continue;
    if (!/^[0-9a-f]+$/i.test(tok)) throw new Error(`"${tok}" is not hex`);
    const t = tok.length % 2 ? '0' + tok : tok;
    for (let i = 0; i < t.length; i += 2) out.push(parseInt(t.slice(i, i + 2), 16));
  }
  return new Uint8Array(out);
}

// ======================================================== data records ==

const MAX_RAW = 4 * 1024 * 1024; // bytes kept for re-rendering
let records = [];   // {dir:'rx'|'tx'|'note', t, bytes?, text?, level?}
let rawBytes = 0;
let queue = [];     // records not yet rendered
let queuedBytes = 0;

function addRecord(rec) {
  records.push(rec);
  const n = rec.bytes ? rec.bytes.length : 0;
  rawBytes += n;
  if (rawBytes > MAX_RAW) {
    let drop = 0, freed = 0;
    while (rawBytes - freed > MAX_RAW * 0.8 && drop < records.length - 1) {
      freed += records[drop].bytes ? records[drop].bytes.length : 0;
      drop++;
    }
    records = records.slice(drop);
    rawBytes -= freed;
  }
  queue.push(rec);
  queuedBytes += n;
  scheduleRender();
}

function notice(text, level = 'info') {
  addRecord({ dir: 'note', t: Date.now(), text, level });
}

// ============================================================ renderers ==

function makeSpan(cls, text) {
  const s = document.createElement('span');
  if (cls) s.className = cls;
  s.textContent = text;
  return s;
}

/** Text view: decodes bytes, handles CR/LF, BS, ANSI stripping, control chars. */
class TextRenderer {
  constructor(term) { this.term = term; this.reset(); }

  reset() {
    this.term.textContent = '';
    this.line = null;
    this.span = null; this.spanCls = null; this.buf = '';
    this.dec = { rx: new TextDecoder('utf-8'), tx: new TextDecoder('utf-8') };
    this.lastCR = { rx: false, tx: false };
    this.esc = { rx: 0, tx: 0 };
  }

  flushBuf() {
    if (this.buf) { this.span.textContent += this.buf; this.buf = ''; }
  }

  newLine(t) {
    this.flushBuf();
    const d = document.createElement('div');
    d.className = 'line';
    if (S.timestamps) d.append(makeSpan('ts', `[${fmtTime(t)}] `));
    this.term.append(d);
    this.line = d; this.span = null; this.spanCls = null;
  }

  put(text, cls, t) {
    if (!this.line) this.newLine(t);
    if (!this.span || this.spanCls !== cls) {
      this.flushBuf();
      this.span = makeSpan(cls, '');
      this.spanCls = cls;
      this.line.append(this.span);
    }
    this.buf += text;
  }

  endLine(t) {
    if (!this.line) this.newLine(t);
    this.flushBuf();
    this.line = null; this.span = null;
  }

  backspace() {
    if (!this.line) return;
    if (this.buf) { this.buf = this.buf.slice(0, -1); return; }
    const spans = this.line.querySelectorAll('span:not(.ts)');
    for (let i = spans.length - 1; i >= 0; i--) {
      const s = spans[i];
      if (s.textContent) { s.textContent = s.textContent.slice(0, -1); return; }
    }
  }

  append(rec) {
    if (rec.dir === 'note') {
      this.closeLineForNotice();
      const d = document.createElement('div');
      d.className = 'notice' + (rec.level === 'error' ? ' error' : '');
      d.textContent = (S.timestamps ? `[${fmtTime(rec.t)}] ` : '') + rec.text;
      this.term.append(d);
      return;
    }
    const dir = rec.dir, t = rec.t;
    const base = dir === 'tx' ? 'tx' : '';
    const ctl = base ? 'tx ctl' : 'ctl';
    const bad = base ? 'tx bad' : 'bad';

    let str;
    if (S.encoding === 'utf8') {
      str = this.dec[dir].decode(rec.bytes, { stream: true });
    } else {
      str = '';
      for (const b of rec.bytes) str += String.fromCharCode(b);
    }

    for (const ch of str) {
      const cp = ch.codePointAt(0);

      // --- ANSI escape sequence stripping (ESC [ ... final) ---
      if (this.esc[dir] === 1) { this.esc[dir] = ch === '[' ? 2 : ch === ']' ? 3 : 0; continue; }
      if (this.esc[dir] === 2) { if (cp >= 0x40 && cp <= 0x7e) this.esc[dir] = 0; continue; }
      if (this.esc[dir] === 3) { if (cp === 0x07 || cp === 0x1b) this.esc[dir] = cp === 0x1b ? 1 : 0; continue; }
      if (cp === 0x1b && S.hideAnsi) { this.esc[dir] = 1; continue; }

      const wasCR = this.lastCR[dir];
      this.lastCR[dir] = false;

      if (cp === 0x0d) {          // CR
        if (S.showControl) this.put('␍', ctl, t);
        if (S.newline === 'auto') { this.endLine(t); this.lastCR[dir] = true; }
        else if (S.newline === 'cr') this.endLine(t);
      } else if (cp === 0x0a) {   // LF
        if (S.showControl) this.put('␊', ctl, t);
        if (S.newline === 'lf' || (S.newline === 'auto' && !wasCR)) this.endLine(t);
      } else if (cp === 0x09) {
        this.put('\t', base, t);
      } else if (cp === 0x08 && S.backspace && !S.showControl) {
        this.backspace();
      } else if (cp < 0x20) {
        this.put(String.fromCharCode(0x2400 + cp), ctl, t);
      } else if (cp === 0x7f) {
        this.put('␡', ctl, t);
      } else if (cp === 0xfffd) {
        this.put('�', bad, t);
      } else if (S.encoding === 'ascii' && cp >= 0x80) {
        this.put(`<${cp.toString(16).toUpperCase().padStart(2, '0')}>`, bad, t);
      } else {
        this.put(ch, base, t);
      }
    }
  }

  /** Notices go on their own line; a partial line continues below the notice. */
  closeLineForNotice() {
    if (!this.line) return;
    this.flushBuf();
    const hasText = [...this.line.childNodes].some((n) => !n.classList?.contains('ts') && n.textContent);
    if (!hasText) this.line.remove();
    this.line = null; this.span = null;
  }

  finish() { this.flushBuf(); }
}

/** Hex view: 16 bytes per line with offset and ASCII column. */
class HexRenderer {
  constructor(term) { this.term = term; this.reset(); }
  reset() {
    this.term.textContent = '';
    this.cur = null;
    this.dirty = new Set();
    this.offset = { rx: 0, tx: 0 };
  }
  startLine(rec) {
    const div = document.createElement('div');
    div.className = 'hexline' + (rec.dir === 'tx' ? ' tx' : '');
    this.term.append(div);
    this.cur = { div, dir: rec.dir, t: rec.t, off: this.offset[rec.dir], bytes: [] };
  }
  append(rec) {
    if (rec.dir === 'note') {
      this.cur = null;
      const d = document.createElement('div');
      d.className = 'notice' + (rec.level === 'error' ? ' error' : '');
      d.textContent = (S.timestamps ? `[${fmtTime(rec.t)}] ` : '') + rec.text;
      this.term.append(d);
      return;
    }
    const b = rec.bytes;
    for (let i = 0; i < b.length;) {
      if (!this.cur || this.cur.dir !== rec.dir || this.cur.bytes.length >= 16) this.startLine(rec);
      const take = Math.min(16 - this.cur.bytes.length, b.length - i);
      for (let k = 0; k < take; k++) this.cur.bytes.push(b[i + k]);
      i += take;
      this.offset[rec.dir] += take;
      this.dirty.add(this.cur);
    }
  }
  finish() {
    for (const ln of this.dirty) {
      const hex = ln.bytes.map((x) => x.toString(16).toUpperCase().padStart(2, '0'));
      const hexStr = (hex.slice(0, 8).join(' ') + '  ' + hex.slice(8).join(' ')).padEnd(49);
      const asc = ln.bytes.map((x) => (x >= 0x20 && x < 0x7f ? String.fromCharCode(x) : '.')).join('');
      ln.div.textContent = '';
      if (S.timestamps) ln.div.append(makeSpan('ts', `[${fmtTime(ln.t)}] `));
      ln.div.append(
        makeSpan('dir', ln.dir === 'tx' ? 'TX ' : 'RX '),
        makeSpan('off', ln.off.toString(16).toUpperCase().padStart(8, '0') + '  '),
        makeSpan('hex', hexStr),
        makeSpan('asc', ' |' + asc + '|'),
      );
    }
    this.dirty.clear();
  }
}

let renderer = S.view === 'hex' ? new HexRenderer(el.term) : new TextRenderer(el.term);
let follow = true;          // auto-scroll to bottom while true
let renderPending = false;

function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  // rAF is smooth; the timeout keeps things moving if the window is hidden.
  const id = setTimeout(renderNow, 100);
  requestAnimationFrame(() => { clearTimeout(id); renderNow(); });
}

function renderNow() {
  if (!renderPending) return;
  renderPending = false;
  if (queuedBytes > 1024 * 1024) {
    // Huge backlog (e.g. window was minimized): just redraw the tail.
    rerenderAll();
  } else {
    for (const rec of queue) renderer.append(rec);
    renderer.finish();
  }
  queue = []; queuedBytes = 0;
  trimLines();
  if (follow) el.term.scrollTop = el.term.scrollHeight;
  el.stRx.textContent = fmtInt(state.rx);
  el.stTx.textContent = fmtInt(state.tx);
}

function trimLines() {
  const extra = el.term.childElementCount - S.maxLines;
  if (extra > 0) {
    for (let i = 0; i < extra; i++) el.term.firstElementChild.remove();
  }
}

/** Redraws from stored records (after changing view/encoding/etc.). */
function rerenderAll() {
  renderer = S.view === 'hex' ? new HexRenderer(el.term) : new TextRenderer(el.term);
  // Only the most recent ~1 MB is drawn; older lines would be trimmed anyway.
  let start = records.length, bytes = 0;
  while (start > 0 && bytes < 1024 * 1024) {
    start--;
    bytes += records[start].bytes ? records[start].bytes.length : 0;
  }
  for (let i = start; i < records.length; i++) renderer.append(records[i]);
  renderer.finish();
  queue = []; queuedBytes = 0;
  trimLines();
  if (follow) el.term.scrollTop = el.term.scrollHeight;
}

function clearTerminal() {
  records = []; rawBytes = 0; queue = []; queuedBytes = 0;
  renderer.reset();
  follow = true; el.jump.hidden = true;
}

el.term.addEventListener('scroll', () => {
  const atBottom = el.term.scrollHeight - el.term.scrollTop - el.term.clientHeight < 4;
  follow = atBottom;
  el.jump.hidden = atBottom;
});
el.jump.addEventListener('click', () => {
  follow = true; el.jump.hidden = true;
  el.term.scrollTop = el.term.scrollHeight;
});

// ================================================================ ports ==

const CUSTOM = '__custom__';

function portLabel(p) {
  let label = p.name;
  const desc = p.product || p.manufacturer;
  if (desc) label += ` — ${desc}`;
  if (p.vid != null) {
    const h = (n) => n.toString(16).toUpperCase().padStart(4, '0');
    label += ` (${h(p.vid)}:${h(p.pid)})`;
  } else if (p.kind === 'bluetooth') label += ' — Bluetooth';
  return label;
}

async function refreshPorts({ quiet = false } = {}) {
  let ports;
  try {
    ports = await invoke('list_ports');
  } catch (e) {
    if (!quiet) flash(`Could not list ports: ${errText(e)}`);
    return [];
  }
  const before = new Set(state.ports.map((p) => p.name));
  const newOnes = ports.filter((p) => !before.has(p.name));
  state.ports = ports;

  const current = el.port.value || S.port;
  if (current === CUSTOM) {
    // Keep the "Other" entry selected; just refresh the list around it.
    el.port.textContent = '';
    for (const p of ports) el.port.append(new Option(portLabel(p), p.name));
    el.port.append(new Option('Other (type a path)…', CUSTOM));
    el.port.value = CUSTOM;
    return ports;
  }
  el.port.textContent = '';
  if (!ports.length) {
    const o = new Option('No serial ports found — plug in a device', '');
    el.port.append(o);
  }
  for (const p of ports) el.port.append(new Option(portLabel(p), p.name));
  if (current && !ports.some((p) => p.name === current)) {
    el.port.append(new Option(`${current} (not present)`, current));
  }
  // Pick: the previous choice, else a newly plugged-in USB device, else the first USB port.
  let pick = current;
  const newUsb = newOnes.find((p) => p.kind === 'usb');
  if (quiet && newUsb && before.size && !state.connected) pick = newUsb.name;
  if (!pick && ports.length) pick = (ports.find((p) => p.kind === 'usb') || ports[0]).name;
  el.port.append(new Option('Other (type a path)…', CUSTOM));
  if (pick) el.port.value = pick;
  el.customPort.hidden = el.port.value !== CUSTOM;
  if (quiet && newUsb && before.size) flash(`New port: ${newUsb.name}`);
  return ports;
}

// Watch for devices being plugged in while disconnected.
setInterval(() => {
  if (!state.connected && !state.connecting && !document.hidden) refreshPorts({ quiet: true });
}, 2000);

// =========================================================== connection ==

function portConfig() {
  return {
    path: el.port.value === CUSTOM ? el.customPort.value.trim() : el.port.value,
    baud: parseInt(el.baud.value, 10),
    dataBits: Number(S.dataBits),
    parity: S.parity,
    stopBits: Number(S.stopBits),
    flow: S.flow,
    dtr: state.dtr,
    rts: state.rts,
  };
}

function frameText() {
  return `${S.dataBits}${S.parity[0].toUpperCase()}${S.stopBits}` + (S.flow !== 'none' ? ` ${S.flow === 'hardware' ? 'RTS/CTS' : 'XON/XOFF'}` : '');
}

async function connect({ isReconnect = false } = {}) {
  const cfg = portConfig();
  if (!cfg.path) { flash('Choose a port first'); return false; }
  if (!(cfg.baud > 0)) { flash('Enter a valid baud rate'); el.baud.focus(); return false; }

  state.connecting = true;
  updateUi();
  const onData = new Channel();
  onData.onmessage = (msg) => {
    const bytes = msg instanceof ArrayBuffer ? new Uint8Array(msg)
      : ArrayBuffer.isView(msg) ? new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength)
      : Uint8Array.from(msg);
    state.rx += bytes.length;
    addRecord({ dir: 'rx', t: Date.now(), bytes });
  };
  const onStatus = new Channel();
  onStatus.onmessage = (ev) => { if (ev.type === 'lost') connectionLost(ev.message); };

  try {
    const info = await invoke('open_port', { config: cfg, onData, onStatus });
    state.connected = true;
    state.portPath = cfg.path;
    S.port = el.port.value; S.baud = cfg.baud; saveSettings();
    notice(`${isReconnect ? 'Reconnected to' : 'Connected to'} ${cfg.path} at ${cfg.baud} baud, ${frameText()}`);
    for (const w of info.warnings) notice(w, w.includes('virtual port') ? 'info' : 'error');
    startSignalPolling();
    return true;
  } catch (e) {
    if (!isReconnect) notice(errText(e), 'error');
    return false;
  } finally {
    state.connecting = false;
    updateUi();
  }
}

async function disconnect({ userInitiated = true } = {}) {
  stopReconnect();
  stopSignalPolling();
  const wasConnected = state.connected;
  state.connected = false;
  state.sending = false;
  el.sendPanel.hidden = true;
  try { await invoke('close_port'); } catch { /* already closed */ }
  if (wasConnected && userInitiated) notice(`Disconnected from ${state.portPath}`);
  updateUi();
}

async function connectionLost(message) {
  if (!state.connected) return;
  const path = state.portPath;
  await disconnect({ userInitiated: false });
  notice(`Lost connection to ${path}: ${message}`, 'error');
  if (S.autoReconnect) startReconnect(path);
}

function startReconnect(path) {
  state.reconnecting = true;
  notice(`Waiting for ${path} to come back… (click Disconnect to stop)`);
  updateUi();
  const attempt = async () => {
    if (!state.reconnecting) return;
    const ports = await refreshPorts({ quiet: true });
    // Typed-in paths (virtual ports, etc.) may never appear in the list, so
    // for those just try to open them.
    const typed = el.port.value === CUSTOM;
    if (typed || ports.some((p) => p.name === path)) {
      if (!typed) el.port.value = path;
      // Give the OS a moment to finish setting the device up.
      await new Promise((r) => setTimeout(r, 300));
      if (state.reconnecting && await connect({ isReconnect: true })) {
        state.reconnecting = false;
        updateUi();
        return;
      }
    }
    if (state.reconnecting) state.reconnectTimer = setTimeout(attempt, 1000);
  };
  state.reconnectTimer = setTimeout(attempt, 500);
}

function stopReconnect() {
  state.reconnecting = false;
  clearTimeout(state.reconnectTimer);
}

el.connect.addEventListener('click', () => {
  if (state.connected || state.reconnecting) disconnect();
  else connect();
});
el.refresh.addEventListener('click', () => refreshPorts());
el.port.addEventListener('change', () => {
  S.port = el.port.value; saveSettings();
  el.customPort.hidden = el.port.value !== CUSTOM;
  if (!el.customPort.hidden) el.customPort.focus();
});
el.customPort.addEventListener('change', () => { S.customPort = el.customPort.value.trim(); saveSettings(); });
el.customPort.addEventListener('keydown', (e) => { if (e.key === 'Enter') connect(); });
el.baud.addEventListener('change', async () => {
  const b = parseInt(el.baud.value, 10);
  if (b > 0) { S.baud = b; saveSettings(); }
  // Changing the baud rate while connected reconnects with the new rate.
  if (state.connected && b > 0) { await disconnect({ userInitiated: false }); await connect(); }
});
el.baud.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.baud.blur(); });

// ---- control lines ----
async function setLine(which, on) {
  state[which] = on;
  if (state.connected) {
    try { await invoke(which === 'dtr' ? 'set_dtr' : 'set_rts', { on }); }
    catch (e) { flash(errText(e)); }
  }
  updateUi();
}
el.dtr.addEventListener('click', () => setLine('dtr', !state.dtr));
el.rts.addEventListener('click', () => setLine('rts', !state.rts));
el.brk.addEventListener('click', async () => {
  try { await invoke('send_break', { millis: 250 }); flash('Break sent'); }
  catch (e) { flash(errText(e)); }
});

let signalTimer = null;
function startSignalPolling() {
  stopSignalPolling();
  const poll = async () => {
    if (!state.connected) return;
    try {
      const s = await invoke('get_signals');
      if (s) for (const k of ['cts', 'dsr', 'cd', 'ri']) {
        el.leds[k].classList.toggle('on', s[k] === true);
        el.leds[k].classList.toggle('na', s[k] == null);
      }
    } catch { /* port closing */ }
    signalTimer = setTimeout(poll, 250);
  };
  poll();
}
function stopSignalPolling() {
  clearTimeout(signalTimer);
  for (const k in el.leds) el.leds[k].classList.remove('on', 'na');
}

// =============================================================== sending ==

// All writes go through one promise chain so bytes always leave in order.
let writeChain = Promise.resolve();
function writeBytes(bytes, { echo = S.echo } = {}) {
  if (!state.connected) { flash('Not connected'); return Promise.resolve(false); }
  if (!bytes.length) return Promise.resolve(true);
  const p = writeChain.then(async () => {
    try {
      await invoke('write_data', { data: Array.from(bytes) });
      state.tx += bytes.length;
      if (echo) addRecord({ dir: 'tx', t: Date.now(), bytes });
      else scheduleRender(); // refresh counters
      return true;
    } catch (e) {
      notice(errText(e), 'error');
      return false;
    }
  });
  writeChain = p;
  return p;
}

const history = [];
let histPos = -1;

async function sendInput() {
  const text = el.input.value;
  let bytes;
  if (S.sendMode === 'hex') {
    try { bytes = parseHex(text); }
    catch (e) {
      el.input.classList.add('error');
      flash(`Hex error: ${e.message}`);
      return;
    }
  } else {
    bytes = enc.encode(text + EOLS[S.eol]);
  }
  if (!state.connected) { flash('Not connected — click Connect first'); return; }
  if (text && history[history.length - 1] !== text) history.push(text);
  if (history.length > 200) history.shift();
  histPos = -1;
  el.input.value = '';
  await writeBytes(bytes);
}

el.send.addEventListener('click', () => { sendInput(); el.input.focus(); });
el.input.addEventListener('input', () => el.input.classList.remove('error'));
el.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); sendInput(); }
  else if (e.key === 'ArrowUp' && history.length) {
    e.preventDefault();
    histPos = histPos < 0 ? history.length - 1 : Math.max(0, histPos - 1);
    el.input.value = history[histPos];
  } else if (e.key === 'ArrowDown' && histPos >= 0) {
    e.preventDefault();
    histPos++;
    if (histPos >= history.length) { histPos = -1; el.input.value = ''; }
    else el.input.value = history[histPos];
  }
});
el.eol.addEventListener('change', () => { S.eol = el.eol.value; saveSettings(); });

// ---- "Type in terminal" (character mode) ----
const isMac = navigator.platform.toUpperCase().includes('MAC') || navigator.userAgent.includes('Mac');

function keyToBytes(e) {
  if (e.metaKey) return null;                // leave ⌘ shortcuts alone on macOS
  const k = e.key;
  if (e.ctrlKey && !e.altKey) {
    if (k.length === 1) {
      const c = k.toUpperCase().charCodeAt(0);
      if (c >= 0x40 && c <= 0x5f) return [c - 0x40];   // Ctrl+A..Z, [ \ ] ^ _
      if (k === ' ' || k === '@') return [0];
    }
    return null;
  }
  const ESC = 0x1b;
  switch (k) {
    case 'Enter': return Array.from(enc.encode(EOLS[S.eol] || '\r'));
    case 'Backspace': return [0x08];
    case 'Tab': return [0x09];
    case 'Escape': return [ESC];
    case 'Delete': return [0x7f];
    case 'ArrowUp': return [ESC, 0x5b, 0x41];
    case 'ArrowDown': return [ESC, 0x5b, 0x42];
    case 'ArrowRight': return [ESC, 0x5b, 0x43];
    case 'ArrowLeft': return [ESC, 0x5b, 0x44];
    case 'Home': return [ESC, 0x5b, 0x48];
    case 'End': return [ESC, 0x5b, 0x46];
  }
  if ([...k].length === 1) return Array.from(enc.encode(k));
  return null;
}

el.term.addEventListener('keydown', (e) => {
  if (!S.charMode) return;
  const hasSelection = String(window.getSelection() || '').length > 0;
  // Ctrl+C with text selected copies (Windows/Linux); Ctrl+Shift+C always copies.
  if (!isMac && e.ctrlKey && (e.key === 'c' || e.key === 'C') && (hasSelection || e.shiftKey)) return;
  if (!isMac && e.ctrlKey && (e.key === 'v' || e.key === 'V')) return; // let paste event fire
  const bytes = keyToBytes(e);
  if (bytes) {
    e.preventDefault();
    writeBytes(new Uint8Array(bytes), { echo: false });
  }
});
document.addEventListener('paste', (e) => {
  if (!S.charMode || document.activeElement !== el.term) return;
  const text = e.clipboardData?.getData('text');
  if (text) { e.preventDefault(); writeBytes(enc.encode(text), { echo: false }); }
});

// ============================================================ file send ==

async function sendFile(path) {
  if (!state.connected) { flash('Connect to a port before sending a file'); return; }
  if (state.sending) { flash('A file is already being sent'); return; }
  const name = basename(path);
  const started = performance.now();
  const onProgress = new Channel();
  let total = 0;

  const show = (sent) => {
    el.sendProgress.max = Math.max(total, 1);
    el.sendProgress.value = sent;
    const secs = (performance.now() - started) / 1000;
    const rate = secs > 0.2 ? sent / secs : 0;
    const eta = rate > 0 ? Math.ceil((total - sent) / rate) : null;
    el.sendStats.textContent = `${fmtBytes(sent)} / ${fmtBytes(total)}` +
      (rate ? ` · ${fmtBytes(Math.round(rate))}/s` : '') + (eta != null && sent < total ? ` · ${eta}s left` : '');
  };

  onProgress.onmessage = (m) => {
    if (m.type === 'progress') { show(m.sent); return; }
    state.tx += m.sent;
    state.sending = false;
    el.sendPanel.hidden = true;
    if (m.type === 'done') {
      notice(`Sent ${name}: ${fmtInt(m.sent)} bytes in ${(m.millis / 1000).toFixed(2)} s`);
    } else if (m.type === 'cancelled') {
      notice(`Cancelled sending ${name} after ${fmtInt(m.sent)} of ${fmtInt(m.total)} bytes`, 'error');
    } else {
      notice(`Sending ${name} failed after ${fmtInt(m.sent)} bytes: ${m.message}`, 'error');
    }
    updateUi();
  };

  try {
    state.sending = true;
    el.sendName.textContent = name;
    el.sendPanel.hidden = false;
    updateUi();
    // Wait for any typed data still in flight so ordering is preserved.
    await writeChain;
    total = await invoke('send_file', {
      path,
      chunkSize: Number(S.chunkSize) || 256,
      chunkDelayMs: Number(S.chunkDelay) || 0,
      lineDelayMs: Number(S.lineDelay) || 0,
      onProgress,
    });
    if (state.sending) show(0);
  } catch (e) {
    state.sending = false;
    el.sendPanel.hidden = true;
    notice(errText(e), 'error');
    updateUi();
  }
}

el.sendFile.addEventListener('click', async () => {
  if (!state.connected) { flash('Connect to a port before sending a file'); return; }
  const path = await dialog.open({ multiple: false, directory: false, title: 'Send file (raw bytes)' });
  if (path) sendFile(path);
});
el.sendCancel.addEventListener('click', () => invoke('cancel_send').catch(() => {}));

// Drag and drop a file onto the window to send it.
T.webview.getCurrentWebview().onDragDropEvent(async (event) => {
  const p = event.payload;
  if (p.type === 'enter' || p.type === 'over') {
    el.dropHint.hidden = false;
    el.dropHint.textContent = state.connected ? 'Drop a file to send it' : 'Connect to a port first';
  } else if (p.type === 'leave') {
    el.dropHint.hidden = true;
  } else if (p.type === 'drop') {
    el.dropHint.hidden = true;
    const path = p.paths?.[0];
    if (!path) return;
    if (!state.connected) { flash('Connect to a port before sending a file'); return; }
    if (S.confirmDrop) {
      const ok = await dialog.ask(`Send the raw bytes of "${basename(path)}" to ${state.portPath}?`, {
        title: 'Send file', kind: 'info', okLabel: 'Send', cancelLabel: 'Cancel',
      });
      if (!ok) return;
    }
    sendFile(path);
  }
});

// ===================================================== capture / save ==

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

el.captureBtn.addEventListener('click', async () => {
  if (state.capturing) {
    try { await invoke('stop_capture'); } catch (e) { flash(errText(e)); }
    notice(`Stopped recording to ${basename(state.capturing)}`);
    state.capturing = '';
  } else {
    const path = await dialog.save({ title: 'Record received data to…', defaultPath: `capture-${stamp()}.txt` });
    if (!path) return;
    try {
      await invoke('start_capture', { path, append: false });
      state.capturing = path;
      notice(`Recording all received bytes to ${path}`);
    } catch (e) { notice(errText(e), 'error'); }
  }
  updateUi();
});

el.saveBtn.addEventListener('click', async () => {
  renderNow();
  const path = await dialog.save({ title: 'Save terminal text', defaultPath: `terminal-${stamp()}.txt` });
  if (!path) return;
  const text = [...el.term.children].map((n) => n.textContent).join('\n') + '\n';
  try { await invoke('save_text', { path, text }); flash(`Saved ${basename(path)}`); }
  catch (e) { notice(errText(e), 'error'); }
});

el.clearBtn.addEventListener('click', clearTerminal);
el.resetCounts.addEventListener('click', () => { state.rx = 0; state.tx = 0; renderNow(); el.stRx.textContent = '0'; el.stTx.textContent = '0'; });

// ========================================================= view toggles ==

document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
  S.view = b.dataset.view; saveSettings(); rerenderAll(); updateUi();
}));
document.querySelectorAll('[data-sendmode]').forEach((b) => b.addEventListener('click', () => {
  S.sendMode = b.dataset.sendmode; saveSettings(); updateUi(); el.input.focus();
}));
el.tsBtn.addEventListener('click', () => { S.timestamps = !S.timestamps; saveSettings(); rerenderAll(); updateUi(); });
el.echoBtn.addEventListener('click', () => { S.echo = !S.echo; saveSettings(); updateUi(); });
el.charBtn.addEventListener('click', () => {
  S.charMode = !S.charMode; saveSettings(); updateUi();
  if (S.charMode) el.term.focus();
});

// ============================================================= settings ==

const form = el.settings.querySelector('form');
function fillSettingsForm() {
  for (const input of form.elements) {
    if (!input.name || !(input.name in S)) continue;
    if (input.type === 'checkbox') input.checked = !!S[input.name];
    else input.value = S[input.name];
  }
}
function readSettingsForm() {
  const before = JSON.stringify([S.encoding, S.newline, S.hideAnsi, S.showControl, S.backspace]);
  const portBefore = JSON.stringify([S.dataBits, S.parity, S.stopBits, S.flow]);
  for (const input of form.elements) {
    if (!input.name || !(input.name in S)) continue;
    if (input.type === 'checkbox') S[input.name] = input.checked;
    else if (input.type === 'number' || typeof DEFAULTS[input.name] === 'number') {
      const v = Number(input.value);
      S[input.name] = Number.isFinite(v) && input.value !== '' ? v : DEFAULTS[input.name];
    } else S[input.name] = input.value;
  }
  S.maxLines = Math.min(200000, Math.max(500, S.maxLines));
  S.fontSize = Math.min(32, Math.max(8, S.fontSize));
  saveSettings();
  return {
    displayChanged: before !== JSON.stringify([S.encoding, S.newline, S.hideAnsi, S.showControl, S.backspace]),
    portChanged: portBefore !== JSON.stringify([S.dataBits, S.parity, S.stopBits, S.flow]),
  };
}

el.settingsBtn.addEventListener('click', () => { fillSettingsForm(); el.settings.showModal(); });
$('settings-reset').addEventListener('click', () => {
  const keep = { port: S.port, baud: S.baud };
  Object.assign(S, DEFAULTS, keep);
  fillSettingsForm();
});
el.settings.addEventListener('close', async () => {
  const { displayChanged, portChanged } = readSettingsForm();
  applyFont();
  if (displayChanged) rerenderAll();
  if (portChanged && state.connected) {
    notice('Port settings changed — reconnecting');
    await disconnect({ userInitiated: false });
    await connect();
  }
  updateUi();
});

function applyFont() {
  document.documentElement.style.setProperty('--term-size', `${S.fontSize}px`);
}

// ============================================================ shortcuts ==

document.addEventListener('keydown', (e) => {
  const mod = isMac ? e.metaKey : (e.ctrlKey && e.shiftKey) || (e.ctrlKey && !S.charMode);
  if (!mod) return;
  const k = e.key.toLowerCase();
  if (k === 'k') { e.preventDefault(); clearTerminal(); }
  else if (k === '=' || k === '+') { e.preventDefault(); S.fontSize = Math.min(32, S.fontSize + 1); applyFont(); saveSettings(); }
  else if (k === '-') { e.preventDefault(); S.fontSize = Math.max(8, S.fontSize - 1); applyFont(); saveSettings(); }
  else if (k === 'n') { e.preventDefault(); invoke('new_window').catch((err) => flash(errText(err))); }
});

// ================================================================ UI sync ==

function updateUi() {
  const c = state.connected;
  el.connect.textContent = state.connecting ? 'Connecting…' : (c || state.reconnecting) ? 'Disconnect' : 'Connect';
  el.connect.classList.toggle('connected', c || state.reconnecting);
  el.connect.disabled = state.connecting;
  el.port.disabled = c || state.connecting || state.reconnecting;
  el.customPort.disabled = el.port.disabled;

  el.connState.textContent = c ? 'Connected' : state.reconnecting ? 'Waiting for device…' : 'Disconnected';
  el.connState.className = 'pill' + (c ? ' ok' : state.reconnecting ? ' warn' : '');

  el.frame.textContent = frameText();
  el.dtr.classList.toggle('on', state.dtr);
  el.rts.classList.toggle('on', state.rts);
  el.rts.disabled = S.flow === 'hardware';
  el.brk.disabled = !c;

  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === S.view));
  document.querySelectorAll('[data-sendmode]').forEach((b) => b.classList.toggle('on', b.dataset.sendmode === S.sendMode));
  el.tsBtn.classList.toggle('on', S.timestamps);
  el.echoBtn.classList.toggle('on', S.echo);
  el.charBtn.classList.toggle('on', S.charMode);
  el.term.classList.toggle('char-mode', S.charMode);

  el.eol.value = S.eol;
  el.eol.disabled = S.sendMode === 'hex';
  el.input.placeholder = S.sendMode === 'hex'
    ? 'Hex bytes, e.g. 48 65 6C 6C 6F 0D 0A — press Enter to send'
    : S.charMode ? 'Type a line here, or click the terminal and type directly…' : 'Type a message and press Enter…';
  el.send.disabled = !c;
  el.sendFile.disabled = !c || state.sending;

  el.captureBtn.classList.toggle('on', !!state.capturing);
  el.captureBtn.textContent = state.capturing ? '■ Stop recording' : '● Record';
  el.stCapture.hidden = !state.capturing;
  el.stCapture.textContent = state.capturing ? `● REC ${basename(state.capturing)}` : '';

  el.stPort.textContent = c ? `${state.portPath} · ${el.baud.value} · ${frameText()}` : 'Not connected';
  const title = c ? `SerialBench — ${basename(state.portPath)} @ ${el.baud.value}` : 'SerialBench';
  if (document.title !== title) { document.title = title; appWindow.setTitle(title).catch(() => {}); }
}

// ================================================================= init ==

(async function init() {
  el.baud.value = S.baud;
  el.eol.value = S.eol;
  el.customPort.value = S.customPort || '';
  applyFont();
  updateUi();
  await refreshPorts();
  if (S.port && [...el.port.options].some((o) => o.value === S.port)) el.port.value = S.port;
  el.customPort.hidden = el.port.value !== CUSTOM;
  notice('Welcome to SerialBench. Choose a port and baud rate, then click Connect.');
  el.input.focus();
})();

// Expose a few internals for debugging from the devtools console.
window.serialbench = { S, state, records: () => records, rerenderAll };
