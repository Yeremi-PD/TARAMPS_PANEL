// iOS / web graceful degradation for missing native plugins
if (typeof window.TarampsMedia === 'undefined') window.TarampsMedia = { getState: async () => null, call: async () => {}, openInApp: async () => {}, playVideoId: async () => {}, searchAndPlay: async () => {}, openApp: async () => {}, openPermissionSettings: async () => {}, prev: async () => {}, next: async () => {}, playPause: async () => {}, switchSession: async () => {} };
if (typeof window.TarampsAudioFx === 'undefined') window.TarampsAudioFx = { setEnabled: async () => {}, setBands: async () => {}, setSubLevel: async () => {} };
if (typeof window.TarampsDeviceVolume === 'undefined') window.TarampsDeviceVolume = { get: async () => null, set: async () => {} };
/* ============================================================================
   dsp-taramps.js — Motor BLE real + Simulador + Cola segura
   Taramps Pro 2.4 BT (com.taramps.pro24bt_audio) — fidelidad segun
   _analisis_bt/REPORTE_ARQUITECTO.md

   Separacion estricta:
     - ESTE archivo = motor de protocolo (no deberias necesitar tocarlo).
     - index.html / estilos.css = diseno editable por el usuario (ver GUIA_IDS_DISEÑO.md).
   ============================================================================ */
'use strict';

/* ---------------------------------------------------------------------------
   CONFIGURACION EDITABLE (disenador: aqui van las etiquetas de filtro)
   Los tipos de filtro 042/043 viajan como enteros exactos; la app original
   no trae etiquetas literales de pendiente en codigo ni en recursos
   (busqueda en _analisis_bt/java_src y apk_decoded/resources: sin resultados),
   por eso las etiquetas son editables aqui:
   --------------------------------------------------------------------------- */
const FILTER_TYPE_LABELS = ['OFF', 'BT -12 dB', 'LR -12 dB', 'BT -18 dB', 'BT -24 dB', 'LR -24 dB'];

/* Curvas de 15 bandas para los presets EQ (0..11) */
const EQ_PRESET_CURVES = {
  0:  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],                             // Flat
  1:  [5, 4.5, 4, 3, 1.5, 0, -0.5, -1, -0.5, 0.5, 1.5, 2.5, 3.5, 4.5, 5],        // Loudness
  2:  [6, 6, 5.5, 4.5, 3, 1.5, 0, 0, 0, 0, 0, 0, 0, 0, 0],                       // Bass Boost
  3:  [1, 2, 3.5, 5, 5.5, 4.5, 3, 1.5, 0, 0, 0, 0, 0, 0, 0],                     // Mid Bass
  4:  [0, 0, 0, 0, 0, 0, 0, 0, 0.5, 1.5, 3, 4.5, 5.5, 6, 6],                     // Treble Boost
  5:  [5.5, 5, 4.5, 3, 1.5, 0.5, 0, 0, 0.5, 1.5, 3, 4, 4.5, 5, 5],               // Powerful
  6:  [5, 4.5, 3.5, 1.5, 0, -1, 0, 1, 2, 3, 4, 4.5, 5, 4.5, 4],                  // Electronic
  7:  [4, 3.5, 2.5, 1, -0.5, -1.5, -1, 0.5, 2, 3.5, 4.5, 5, 4.5, 3.5, 3],        // Rock
  8:  [6, 5.5, 5, 3.5, 1.5, 0, -1, -0.5, 0.5, 1.5, 2, 3, 3.5, 4, 3.5],           // Hip Hop
  9:  [-1, 0, 1.5, 2.5, 3.5, 3, 2, 1, 0.5, 1.5, 2.5, 3, 2.5, 1.5, 1],            // Pop
  10: [-2, -2, -1, 0, 1.5, 3, 4, 4.5, 4, 3, 1.5, 0, -1, -1.5, -2],               // Vocal
  11: [3, 4.5, 6, 6, 5, 3.5, 1.5, 0, 1, 2, 3, 3.5, 3, 2, 1],                     // Pancadao
};

const SERVICE_UUID_SCAN = '00002055-0000-1000-8000-00805f9b34fb'; // filtro de anuncio (q30.java:1420, 8277=0x2055)
const GATT_SERVICE_UUID = '00000000-cc7a-482a-984a-7f2ed5b3e58f'; // j16.a
const TX_UUID = '00001122-8e22-4541-9d4c-21edae82ed19';            // j16.b (app -> DSP)
const RX_UUID = '00001123-8e22-4541-9d4c-21edae82ed19';            // j16.c (DSP -> app)

/* Deteccion de plataforma: app nativa Capacitor (Android/iOS) vs navegador web
   (Bluefy en iPhone, Chrome/Edge, Safari). En navegador window.Capacitor no
   existe o isNativePlatform() es false, y nunca debe lanzarse excepcion. */
function isNativeCapacitorPlatform() {
  try {
    return !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  } catch (_) { return false; }
}
function getCapacitorPlugin(name) {
  try {
    const plugins = (window.Capacitor && window.Capacitor.Plugins) || window.CapacitorPlugins || null;
    return (plugins && plugins[name]) || null;
  } catch (_) { return null; }
}
function getCapacitorBluetoothLePlugin() { return getCapacitorPlugin('BluetoothLe'); }

const EQ15_FREQS = [25, 40, 63, 100, 160, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000, 16000]; // q30.java:575
const EQ7_GROUPS = [[0, 1, 2], [3, 4], [5, 6], [7, 8], [9, 10], [11, 12], [13, 14]];
const EQ7_LABELS = ['50', '125', '315', '750', '2K', '6K', '16K'];
const DEFAULT_PASSWORD = '1234'; // strings.xml:251 (senha_padrao) y default de la app

/* ---------------- Utilidades numericas (clamps del REPORTE 4.4) ---------------- */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundStep = (v, step) => Math.round(v / step) * step;
const fmt1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
const clampMaster = (v) => Math.round(clamp(v, -80.0, 0.0) * 10) / 10;   // 080 q30.java:4825 (rint(v*10)/10)
const clampVolCh = (v) => Math.round(clamp(v, -45.0, 15.0) * 10) / 10;   // 081 q30.java:2318
const clampEqDb = (v) => Math.round(clamp(v, -12.0, 12.0) * 10) / 10;    // 020 (S1/T1 q30.java:576-577)
const clampDelay = (v) => Math.round(clamp(v, 0.0, 275.0) * 2) / 2;      // 050 V0 q30.java:3687-3690 (paso 0.5)
const clampFreq = (v) => Math.round(clamp(Math.trunc(v), 10, 22000)); // 040 q30.java:5764

/* ---------------- Ensamblador de tramas (equivalente a qq3.a / nj4.k) ---------------- */
function normalizeFrame(s) {
  let t = String(s).trim().replace(/\*/g, '#');
  if (t.startsWith('#')) t = t.slice(1);
  if (t.endsWith('#')) t = t.slice(0, -1);
  return '#' + t + '#';
}
function parseFrame(raw) {
  const parts = normalizeFrame(raw).slice(1, -1).split('#').filter((x) => x.length > 0);
  if (!parts.length || !/^\d{3}$/.test(parts[0])) return null;
  return { code: parts[0], segments: parts.slice(1), raw: normalizeFrame(raw) };
}
class FrameAssembler {
  constructor() { this.buf = ''; }
  feed(text) {
    this.buf += text;
    const out = [];
    let guard = 0;
    while (guard++ < 200) {
      if (this.buf.length > 1024) this.buf = '';               // qq3.java:122-124
      const nl = this.buf.search(/[\r\n]/);
      if (nl >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line) { const n = normalizeFrame(line); if (parseFrame(n)) out.push(n); }
        continue;
      }
      const m = this.buf.match(/#\d{3}(?:#[^#]+)+#(?=(?:#\d{3}#)|\s*$)|#\d{3}#(?=(?:#\d{3}#)|\s*$)/);
      if (m) {
        out.push(normalizeFrame(m[0]));
        this.buf = this.buf.slice(m.index + m[0].length);
        continue;
      }
      // Tramas sin '#' inicial: 020#3#4.5 · 231#NOMBRE# · 005#138# (y variantes con '*')
      const m2 = this.buf.match(/^\*?\d{3}(?:[*#][^*#\r\n]+)+[*#]?/);
      if (m2 && this.buf.trim().length >= 7) {
        out.push(normalizeFrame(m2[0]));
        this.buf = this.buf.slice(m2[0].length);
        continue;
      }
      const first = this.buf.search(/[#*\d]/);
      if (first > 0) { this.buf = this.buf.slice(first); continue; }
      break;
    }
    if (this.buf.length > 1024) this.buf = '';
    return out;
  }
}

/* ============================================================================
   TRANSPORTES (adaptadores) — la logica DSP no conoce el transporte.
   Manana, el APK Capacitor solo cambia esta capa:
     new TarampsDSPClient(new CapacitorBleTransport())
   ============================================================================ */
class BleTransport {
  constructor() { this.onRx = null; this.onDrop = null; }
  get name() { return 'base'; }
  get isMock() { return false; }
  async connect() { throw new Error('Transporte base sin implementar'); }
  async disconnect() {}
  async writeText(_text) { throw new Error('Transporte base sin implementar'); }
}

class WebBluetoothTransport extends BleTransport {
  constructor(opts = {}) { super(); this.wideScan = !!opts.wideScan; this.device = null; this.tx = null; this.rx = null; }
  get name() { return 'Web Bluetooth'; }
  async connect() {
    if (!navigator.bluetooth) {
      throw new Error('Web Bluetooth no disponible: en iPhone abre esta pagina en la app Bluefy; en Android/PC usa Chrome/Edge en HTTPS o localhost (http://127.0.0.1 tambien es valido).');
    }
    const opts = this.wideScan
      ? { acceptAllDevices: true, optionalServices: [GATT_SERVICE_UUID] }
      : { filters: [{ services: [SERVICE_UUID_SCAN] }], optionalServices: [GATT_SERVICE_UUID] };
    this.device = await navigator.bluetooth.requestDevice(opts);
    this.device.addEventListener('gattserverdisconnected', () => { this.onDrop && this.onDrop(); });
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(GATT_SERVICE_UUID);
    this.tx = await svc.getCharacteristic(TX_UUID);
    this.rx = await svc.getCharacteristic(RX_UUID);
    await this.rx.startNotifications();
    this.rx.addEventListener('characteristicvaluechanged', (e) => {
      const txt = new TextDecoder('utf-8').decode(e.target.value);
      this.onRx && this.onRx(txt);
    });
  }
  async writeText(text) {
    if (!this.tx) throw new Error('TX no disponible (sin conectar)');
    const data = new TextEncoder().encode(text);
    // Mismo criterio que la app nativa (REPORTE: WRITE_TYPE_DEFAULT si la
    // caracteristica soporta WRITE; si no, WRITE_TYPE_NO_RESPONSE). En Bluefy
    // (Web Bluetooth en iOS) writeValue() puede no existir, por eso se prefieren
    // las primitivas With/WithoutResponse y writeValue() queda como respaldo.
    const props = this.tx.properties || {};
    if (props.write && typeof this.tx.writeValueWithResponse === 'function') {
      await this.tx.writeValueWithResponse(data);
    } else if (props.writeWithoutResponse && typeof this.tx.writeValueWithoutResponse === 'function') {
      await this.tx.writeValueWithoutResponse(data);
    } else if (typeof this.tx.writeValue === 'function') {
      await this.tx.writeValue(data);
    } else {
      throw new Error('TX sin metodo de escritura disponible en este navegador');
    }
  }
  async disconnect() {
    try { if (this.rx) await this.rx.stopNotifications(); } catch (_) {}
    try { if (this.device && this.device.gatt) this.device.gatt.disconnect(); } catch (_) {}
    this.tx = null; this.rx = null;
  }
}

/* Transporte nativo (@capacitor-community/bluetooth-le): SOLO se usa cuando
   Capacitor.isNativePlatform() es true (Android/iOS). Si el plugin no existe,
   connect() falla con mensaje claro; en navegador ni se llega aqui porque
   createBestTransport() usa WebBluetoothTransport. */
class CapacitorBleTransport extends BleTransport {
  constructor(plugin) {
    super();
    this.plugin = plugin || getCapacitorBluetoothLePlugin();
    this._id = null;
    this._notifListener = null;
  }
  get name() { return 'Capacitor BLE'; }
  async connect() {
    if (!this.plugin) throw new Error('Capacitor BLE aun no disponible: instala @capacitor-community/bluetooth-le.');
    await this.plugin.initialize();
    const wideEl = document.getElementById('chk-wide-scan');
    const wide = !!(wideEl && wideEl.checked);
    const opts = wide
      ? { optionalServices: [GATT_SERVICE_UUID] }
      : { services: [SERVICE_UUID_SCAN] };
    const dev = await this.plugin.requestDevice(opts);
    this._id = dev.deviceId;
    await this.plugin.connect({ deviceId: this._id });
    const key = 'notification|' + this._id + '|' + GATT_SERVICE_UUID + '|' + RX_UUID;
    this._notifListener = await this.plugin.addListener(key, (event) => {
      try {
        const dv = event.value;
        const bytes = dv instanceof DataView ? new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength) : new Uint8Array(dv || []);
        this.onRx && this.onRx(new TextDecoder().decode(bytes));
      } catch (_) {}
    });
    await this.plugin.startNotifications({ deviceId: this._id, service: GATT_SERVICE_UUID, characteristic: RX_UUID });
  }
  async writeText(text) {
    if (!this.plugin) throw new Error('Capacitor BLE no disponible');
    const bytes = new TextEncoder().encode(text);
    const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    await this.plugin.write({ deviceId: this._id, service: GATT_SERVICE_UUID, characteristic: TX_UUID, value: hex });
  }
  async disconnect() {
    try { if (this._notifListener) { await this._notifListener.remove(); this._notifListener = null; } } catch (_) {}
    try { if (this.plugin && this._id) await this.plugin.disconnect({ deviceId: this._id }); } catch (_) {}
  }
}

/* ---------------- Mock: Taramps Virtual para pruebas sin hardware ---------------- */
function mockDefaults() {
  return {
    password: '1234', productInfo: 'PRO24BT-FW10', productName: 'PRO 2.4BT',
    master: -10.0,
    channelsVolume: [0.0, -3.0, -3.0, -6.0],
    channelsMute: [false, false, false, false],
    channelsPhase: [0, 0, 0, 0],
    channelsRoteamento: ['A+B', 'A+B', 'A+B', 'A+B'],
    channelsAlinhamento: [0.0, 0.0, 0.0, 0.0],
    channelHpfFrequency: [80, 80, 80, 80], channelLpfFrequency: [4000, 4000, 4000, 4000],
    channelHpfFiltro: [0, 0, 0, 0], channelLpfFiltro: [0, 0, 0, 0],
    channelLimiterAuto: [0, 0, 0, 0], channelLimiterThreshold: [-3.0, -3.0, -3.0, -3.0],
    channelLimiterAttack: [10.0, 10.0, 10.0, 10.0], channelLimiterRelease: [100, 100, 100, 100],
    channelFreqSaida: [1000, 1000, 1000, 1000], channelGanhoSaida: [0.0, 0.0, 0.0, 0.0], channelFatorSaida: [1.0, 1.0, 1.0, 1.0],
    eqEntradaGanho: 0.0, eqEntradaFreq: 1000, eqEntradaFator: 1.0,
    eq15: Array(15).fill(0.0), presetEq: 255,
    geradorGanhoFixo: 0.0, geradorFreqFixa: 1000, geradorOnOff: false,
    freqISweep: 20, freqFSweep: 20000, ganhoSweep: 0.0, velocSweep: 0,
    memoriaNames: ['MEMORIA 1', 'MEMORIA 2', 'MEMORIA 3'],
    audioClassic: false, remoteOut: false,
    voltimetro: 14.0, clipEntrada: false, channelsClip: [false, false, false, false],
  };
}
class MockTransport extends BleTransport {
  constructor() { super(); this.state = mockDefaults(); this._timers = []; this._t0 = Date.now(); }
  get name() { return 'Simulador'; }
  get isMock() { return true; }
  async connect() {
    this.state = mockDefaults();
    this._bassPulse = 0;
    this._timers.push(setInterval(() => this._telemetry(), 350));
    this._timers.push(setInterval(() => this._clipPush(), 900));
  }
  async disconnect() { this._timers.forEach(clearInterval); this._timers = []; }
  _emit(txt) { setTimeout(() => this.onRx && this.onRx(txt), 30 + Math.random() * 50); }
  _telemetry() {
    const s = this.state;
    // Simular alternador encendido (~14.2V) + caída de voltaje cuando golpea el bajo
    const subBoost = clamp((s.channelsVolume[0] + 15) / 30, 0, 1); // 0..1 según perilla SUB
    const lowEq = clamp(((s.eq15[0] + s.eq15[1] + s.eq15[2]) / 3 + 12) / 24, 0, 1);
    const muted = s.channelsMute[0];
    // Pulso rítmico de bajo (~120 BPM aprox + variación orgánica)
    if (Math.random() < 0.45 && !muted) {
      this._bassPulse = 0.5 + Math.random() * 0.5;
    } else {
      this._bassPulse *= 0.45; // recuperación rápida del alternador
    }
    const loadFactor = muted ? 0.05 : (0.25 + subBoost * 0.75) * (0.6 + lowEq * 0.6);
    const drop = this._bassPulse * loadFactor * 1.45; // puede caer hasta ~12.6V en golpes fuertes
    const ripple = (Math.random() - 0.5) * 0.08;
    const v = clamp(14.2 - drop + ripple, 11.4, 14.4);
    s.voltimetro = Math.round(v * 10) / 10;
    this._emit('#005#' + Math.round(v * 10) + '#');
  }
  _clipPush() {
    const s = this.state;
    const heavyBass = this._bassPulse > 0.65 && !s.channelsMute[0] && s.channelsVolume[0] > 3;
    s.channelsClip = [
      heavyBass && Math.random() > 0.35,
      heavyBass && Math.random() > 0.7,
      Math.random() > 0.92,
      Math.random() > 0.92,
    ];
    const mask = s.channelsClip.reduce((a, b, i) => a | (b ? (1 << i) : 0), 0);
    this._emit('#150#' + mask + '#');
    s.clipEntrada = heavyBass && Math.random() > 0.65;
    this._emit('#111#' + (s.clipEntrada ? '1' : '0') + '#');
  }
  async writeText(text) {
    const p = parseFrame(text);
    if (!p) return;
    const s = this.state, seg = p.segments, code = p.code;
    const n = (i) => parseInt(seg[i], 10);
    const f = (i) => parseFloat(seg[i]);
    const tx = (c, segs) => this._emit('#' + c + '#' + segs.join('#') + '#');
    // Lecturas (con '#', o '020#…') -> responder con el estado virtual.
    // Escrituras (con '*', o '020*…') -> aplicar y responder en el switch de abajo.
    const isWrite = text.startsWith('*') || text.includes('*');
    if (!isWrite) {
      const ch = n(0);
      switch (code) {
        case '002': tx('002', [s.productName]); break;
        case '005': tx('005', [String(Math.round(s.voltimetro * 10))]); break;
        case '010': tx('010', [seg[0], (s.channelsRoteamento[ch] || 'A+B').toLowerCase()]); break;
        case '020': tx('020', [seg[0], fmt1(s.eq15[ch])]); break;
        case '030': tx('030', [fmt1(s.eqEntradaGanho)]); break;
        case '031': tx('031', [String(s.eqEntradaFreq)]); break;
        case '032': tx('032', [fmt1(s.eqEntradaFator)]); break;
        case '040': tx('040', [seg[0], String(s.channelHpfFrequency[ch])]); break;
        case '041': tx('041', [seg[0], String(s.channelLpfFrequency[ch])]); break;
        case '042': tx('042', [seg[0], String(s.channelHpfFiltro[ch])]); break;
        case '043': tx('043', [seg[0], String(s.channelLpfFiltro[ch])]); break;
        case '050': tx('050', [seg[0], fmt1(s.channelsAlinhamento[ch])]); break;
        case '060': tx('060', [seg[0], String(s.channelsPhase[ch])]); break;
        case '070': tx('070', [seg[0], String(s.channelLimiterAuto[ch])]); break;
        case '071': tx('071', [seg[0], fmt1(s.channelLimiterThreshold[ch])]); break;
        case '072': tx('072', [seg[0], fmt1(s.channelLimiterAttack[ch])]); break;
        case '073': tx('073', [seg[0], String(s.channelLimiterRelease[ch])]); break;
        case '080': tx('080', [fmt1(s.master)]); break;
        case '081': tx('081', [seg[0], fmt1(s.channelsVolume[ch])]); break;
        case '090': tx('090', [seg[0], String(s.channelFreqSaida[ch])]); break;
        case '091': tx('091', [seg[0], fmt1(s.channelGanhoSaida[ch])]); break;
        case '092': tx('092', [seg[0], fmt1(s.channelFatorSaida[ch])]); break;
        case '100': tx('100', [seg[0], s.channelsMute[ch] ? '1' : '0']); break;
        case '111': tx('111', [s.clipEntrada ? '1' : '0']); break;
        case '150': tx('150', [String(s.channelsClip.reduce((a, b, i) => a | (b ? (1 << i) : 0), 0))]); break;
        case '200': tx('200', [fmt1(s.geradorGanhoFixo)]); break;
        case '201': tx('201', [String(s.geradorFreqFixa)]); break;
        case '202': tx('202', [s.geradorOnOff ? '1' : '0']); break;
        case '210': tx('210', [String(s.freqISweep)]); break;
        case '211': tx('211', [String(s.freqFSweep)]); break;
        case '212': tx('212', [fmt1(s.ganhoSweep)]); break;
        case '213': tx('213', [String(s.velocSweep)]); break;
        case '220': tx('220', [String(s.presetEq)]); break;
        case '231': case '232': case '233': tx(code, [s.memoriaNames[Number(code) - 231]]); break;
        case '251': tx('251', [s.audioClassic ? '1' : '0']); break;
        case '252': tx('252', [s.remoteOut ? '1' : '0']); break;
        default: tx(code, ['0']); break;
      }
      return;
    }
    switch (code) {
      case '000': tx('000', [seg[0] === s.password ? s.productInfo : 'ERRO']); break;
      case '001': if (seg[0] === s.password) { s.password = seg[1]; tx('001', [seg[1]]); } else tx('001', ['ERRO']); break;
      case '002': s.productName = seg[0]; tx('002', [seg[0]]); break;
      case '004': tx('004', ['OK']); break;
      case '010': s.channelsRoteamento[n(0)] = String(seg[1]).toUpperCase().replace('A+B', 'A+B'); tx('010', [seg[0], seg[1]]); break;
      case '020': s.eq15[n(0)] = f(1); tx('020', [seg[0], fmt1(f(1))]); break;
      case '030': s.eqEntradaGanho = f(0); tx('030', ['OK']); break;
      case '031': s.eqEntradaFreq = n(0); tx('031', ['OK']); break;
      case '032': s.eqEntradaFator = f(0); tx('032', ['OK']); break;
      case '040': s.channelHpfFrequency[n(0)] = n(1); tx('040', ['OK']); break;
      case '041': s.channelLpfFrequency[n(0)] = n(1); tx('041', ['OK']); break;
      case '042': s.channelHpfFiltro[n(0)] = n(1); tx('042', ['OK']); break;
      case '043': s.channelLpfFiltro[n(0)] = n(1); tx('043', ['OK']); break;
      case '050': s.channelsAlinhamento[n(0)] = f(1); tx('050', ['OK']); break;
      case '060': s.channelsPhase[n(0)] = n(1); tx('060', ['OK']); break;
      case '070': s.channelLimiterAuto[n(0)] = n(1); tx('070', ['OK']); break;
      case '071': s.channelLimiterThreshold[n(0)] = f(1); tx('071', ['OK']); break;
      case '072': s.channelLimiterAttack[n(0)] = f(1); tx('072', ['OK']); break;
      case '073': s.channelLimiterRelease[n(0)] = n(1); tx('073', ['OK']); break;
      case '080': s.master = f(0); tx('080', ['OK']); break;
      case '081': s.channelsVolume[n(0)] = f(1); tx('081', ['OK']); break;
      case '090': s.channelFreqSaida[n(0)] = n(1); tx('090', ['OK']); break;
      case '091': s.channelGanhoSaida[n(0)] = f(1); tx('091', ['OK']); break;
      case '092': s.channelFatorSaida[n(0)] = f(1); tx('092', ['OK']); break;
      case '100': s.channelsMute[n(0)] = n(1) !== 0; tx('100', ['OK']); break;
      case '200': s.geradorGanhoFixo = f(0); tx('200', ['OK']); break;
      case '201': s.geradorFreqFixa = n(0); tx('201', ['OK']); break;
      case '202': s.geradorOnOff = n(0) !== 0; tx('202', ['OK']); break;
      case '210': s.freqISweep = n(0); tx('210', ['OK']); break;
      case '211': s.freqFSweep = n(0); tx('211', ['OK']); break;
      case '212': s.ganhoSweep = f(0); tx('212', ['OK']); break;
      case '213': s.velocSweep = n(0); tx('213', ['OK']); break;
      case '220': s.presetEq = n(0); tx('220', ['OK']); break;
      case '231': case '232': case '233': {
        const idx = Number(code) - 231; s.memoriaNames[idx] = seg[0]; tx(code, [seg[0]]); break; }
      case '240': tx('240', [seg[0]]); break;
      case '241': tx('241', [seg[0]]); break;
      case '242': this.state = mockDefaults(); tx('242', ['OK']); break;
      case '251': s.audioClassic = n(0) !== 0; tx('251', ['OK']); break;
      case '252': s.remoteOut = n(0) !== 0; tx('252', ['OK']); break;
      // Lecturas (trama con #): responder con el valor del estado virtual
      case '005': tx('005', [String(Math.round(s.voltimetro * 10))]); break;
      case '111': tx('111', [s.clipEntrada ? '1' : '0']); break;
      case '150': tx('150', [String(s.channelsClip.reduce((a, b, i) => a | (b ? (1 << i) : 0), 0))]); break;
      case '230': tx('230', ['OK']); break;
      default:
        // Lectura generica: si trae indice de canal/banda, devolver el valor guardado (mejor esfuerzo)
        if (text.startsWith('#')) {
          const codeMap = { '010': () => [seg[0], s.channelsRoteamento[n(0)] || 'A+B'],
            '040': () => [seg[0], s.channelHpfFrequency[n(0)]], '041': () => [seg[0], s.channelLpfFrequency[n(0)]],
            '042': () => [seg[0], s.channelHpfFiltro[n(0)]], '043': () => [seg[0], s.channelLpfFiltro[n(0)]],
            '050': () => [seg[0], fmt1(s.channelsAlinhamento[n(0)])], '060': () => [seg[0], s.channelsPhase[n(0)]],
            '070': () => [seg[0], s.channelLimiterAuto[n(0)]], '071': () => [seg[0], fmt1(s.channelLimiterThreshold[n(0)])],
            '072': () => [seg[0], fmt1(s.channelLimiterAttack[n(0)])], '073': () => [seg[0], s.channelLimiterRelease[n(0)]],
            '081': () => [seg[0], fmt1(s.channelsVolume[n(0)])], '090': () => [seg[0], s.channelFreqSaida[n(0)]],
            '091': () => [seg[0], fmt1(s.channelGanhoSaida[n(0)])], '092': () => [seg[0], fmt1(s.channelFatorSaida[n(0)])],
            '100': () => [seg[0], s.channelsMute[n(0)] ? '1' : '0'] };
          if (codeMap[code]) tx(code, codeMap[code]());
          else if (code === '080') tx('080', [fmt1(s.master)]);
          else if (code === '220') tx('220', [String(s.presetEq)]);
          else if (code === '251') tx('251', [s.audioClassic ? '1' : '0']);
          else if (code === '252') tx('252', [s.remoteOut ? '1' : '0']);
          else if (['231','232','233'].includes(code)) tx(code, [s.memoriaNames[Number(code)-231]]);
          else tx(code, ['0']);
        } else { tx(code, ['OK']); }
        break;
    }
  }
}

/* ============================================================================
   CLIENTE DSP — protocolo, cola segura, login, sync, keep-alive
   ============================================================================ */
function initialState() {
  const arr4 = () => [null, null, null, null];
  return {
    productInfo: null, productName: null, firmwareVersion: null,
    master: null, channelsVolume: arr4(), channelsMute: arr4(), channelsPhase: arr4(),
    channelsRoteamento: arr4(), channelsAlinhamento: arr4(),
    channelHpfFrequency: arr4(), channelLpfFrequency: arr4(), channelHpfFiltro: arr4(), channelLpfFiltro: arr4(),
    channelLimiterAuto: arr4(), channelLimiterThreshold: arr4(), channelLimiterAttack: arr4(), channelLimiterRelease: arr4(),
    channelFreqSaida: arr4(), channelGanhoSaida: arr4(), channelFatorSaida: arr4(),
    eqEntradaGanho: null, eqEntradaFreq: null, eqEntradaFator: null,
    eq15: Array(15).fill(null), presetEq: null,
    geradorGanhoFixo: null, geradorFreqFixa: null, geradorOnOff: null,
    freqISweep: null, freqFSweep: null, ganhoSweep: null, velocSweep: null,
    memoriaNames: ['', '', ''], audioClassic: null, remoteOut: null,
    voltimetro: null, voltCalibration: 1, clipEntrada: null, channelsClip: [false, false, false, false],
  };
}

class TarampsDSPClient {
  constructor(transport) {
    this.transport = transport;
    this.assembler = new FrameAssembler();
    this.state = initialState();
    this.connected = false;
    this.loggedIn = false;
    this._queue = Promise.resolve();
    this._lastTx = 0;
    this._waiters = [];
    this._debounceTimers = new Map();
    this._keepaliveTimer = null;
    this.onLog = null;         // (dir 'TX'|'RX'|'ERR', texto) => void
    this.onState = null;       // (parsed, state) => void
    this.onStatus = null;      // (texto, claseCss) => void
    transport.onRx = (txt) => this._onRxText(txt);
    transport.onDrop = () => { if (this.connected) this._handleDrop(); };
  }
  _log(dir, text) { try { this.onLog && this.onLog(dir, text); } catch (_) {} }
  _status(txt, cls) { try { this.onStatus && this.onStatus(txt, cls); } catch (_) {} }

  async connect() {
    this._status('Conectando BLE…', 'warn');
    await this.transport.connect();
    this.connected = true;
    this._status('Conectado (' + this.transport.name + '). Login…', 'warn');
    this._startKeepalive();
  }
  async disconnect() {
    this._stopKeepalive();
    this._waiters.forEach((w) => { clearTimeout(w.timer); w.reject(new Error('Desconectado')); });
    this._waiters = [];
    try { await this.transport.disconnect(); } finally {
      this.connected = false; this.loggedIn = false;
      this._status('Desconectado', '');
    }
  }
  _handleDrop() {
    this.connected = false; this.loggedIn = false;
    this._stopKeepalive();
    this._waiters.forEach((w) => { clearTimeout(w.timer); w.reject(new Error('Conexion perdida')); });
    this._waiters = [];
    this._status('Conexion perdida', 'err');
  }

  /* Cola secuencial con mutex + espaciado minimo 35 ms entre escrituras */
  _enqueue(fn) {
    const run = async () => {
      const wait = Math.max(0, 35 - (Date.now() - this._lastTx));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      return fn();
    };
    const p = this._queue.then(run, run);
    this._queue = p.catch(() => {});
    return p;
  }
  async _writeRaw(frame) {
    this._log('TX', frame);
    await this.transport.writeText(frame);
    this._lastTx = Date.now();
  }
  write(frame) { return this._enqueue(() => this._writeRaw(frame)); }

  /* Peticion con espera de respuesta (eco por codigo + segmentos esperados, eq3) */
  async request(frame, expectCode, opts = {}) {
    const timeout = opts.timeout || 5000;
    const expectSegments = opts.expectSegments || null;
    let waiter;
    const promise = new Promise((resolve, reject) => {
      waiter = { code: expectCode, expectSegments, resolve, reject,
        timer: setTimeout(() => {
          this._waiters = this._waiters.filter((w) => w !== waiter);
          reject(new Error('Timeout (' + timeout + ' ms) esperando ' + expectCode));
        }, timeout) };
      this._waiters.push(waiter);
    });
    try { await this.write(frame); }
    catch (e) {
      clearTimeout(waiter.timer);
      this._waiters = this._waiters.filter((w) => w !== waiter);
      throw e;
    }
    return promise;
  }

  debounce(key, delayMs, fn) {
    const prev = this._debounceTimers.get(key);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => { this._debounceTimers.delete(key); fn(); }, delayMs);
    this._debounceTimers.set(key, { timer, fn });
  }
  flushDebounce(key) {
    const e = this._debounceTimers.get(key);
    if (e) { clearTimeout(e.timer); this._debounceTimers.delete(key); try { e.fn(); } catch (_) {} }
  }

  _startKeepalive() {
    this._stopKeepalive();
    if (this.transport.isMock) return; // simulador no lo necesita
    this._keepaliveTimer = setInterval(async () => {
      if (!this.connected || !this.loggedIn) return;
      if (Date.now() - this._lastTx >= 10000) {
        try { await this.request('#150#', '150', { timeout: 3000 }); } catch (_) {}
      }
    }, 1000);
  }
  _stopKeepalive() { if (this._keepaliveTimer) clearInterval(this._keepaliveTimer); this._keepaliveTimer = null; }

  _onRxText(txt) {
    const frames = this.assembler.feed(txt);
    for (const raw of frames) {
      const p = parseFrame(raw);
      if (!p) continue;
      this._log('RX', p.raw);
      this._resolveWaiters(p);
      this._applyParsed(p);
      try { this.onState && this.onState(p, this.state); } catch (_) {}
    }
  }
  _resolveWaiters(p) {
    this._waiters = this._waiters.filter((w) => {
      if (w.code !== p.code) return true;
      if (w.expectSegments) {
        const ok = w.expectSegments.every((s, i) => String(p.segments[i]) === String(s));
        if (!ok) return true;
      }
      clearTimeout(w.timer);
      w.resolve(p);
      return false;
    });
  }
  _applyParsed(p) {
    const s = this.state, seg = p.segments;
    const n = (i) => { const v = parseInt(seg[i], 10); return Number.isNaN(v) ? null : v; };
    const f = (i) => { const v = parseFloat(seg[i]); return Number.isNaN(v) ? null : v; };
    const chOk = (i) => Number.isInteger(i) && i >= 0 && i <= 3;
    switch (p.code) {
      case '000': {
        const joined = seg.join('#');
        if (joined !== 'ERRO') { s.productInfo = joined; s.firmwareVersion = joined.slice(-4); }
        break; }
      case '002': s.productName = seg[0] || ''; break;
      case '005': { const v = f(0); if (v != null) s.voltimetro = (v / 10) * (s.voltCalibration || 1); break; }
      case '010': { const ch = n(0); if (chOk(ch)) {
        const v = String(seg[1] || '').toUpperCase();
        s.channelsRoteamento[ch] = v === 'A' || v === 'B' ? v : 'A+B'; } break; }
      case '020': { const b = n(0); if (b >= 0 && b <= 14 && !Number.isNaN(f(1))) s.eq15[b] = f(1); break; }
      case '030': s.eqEntradaGanho = f(0); break;
      case '031': s.eqEntradaFreq = n(0); break;
      case '032': s.eqEntradaFator = f(0); break;
      case '040': if (chOk(n(0))) s.channelHpfFrequency[n(0)] = n(1); break;
      case '041': if (chOk(n(0))) s.channelLpfFrequency[n(0)] = n(1); break;
      case '042': if (chOk(n(0))) s.channelHpfFiltro[n(0)] = n(1); break;
      case '043': if (chOk(n(0))) s.channelLpfFiltro[n(0)] = n(1); break;
      case '050': if (chOk(n(0))) s.channelsAlinhamento[n(0)] = f(1); break;
      case '060': if (chOk(n(0))) s.channelsPhase[n(0)] = n(1); break;
      case '070': if (chOk(n(0))) s.channelLimiterAuto[n(0)] = n(1); break;
      case '071': if (chOk(n(0))) s.channelLimiterThreshold[n(0)] = f(1); break;
      case '072': if (chOk(n(0))) s.channelLimiterAttack[n(0)] = f(1); break;
      case '073': if (chOk(n(0))) s.channelLimiterRelease[n(0)] = n(1); break;
      case '080': if (seg[0] !== 'OK') s.master = f(0); break;
      case '081': if (chOk(n(0))) s.channelsVolume[n(0)] = f(1); break;
      case '090': if (chOk(n(0))) s.channelFreqSaida[n(0)] = n(1); break;
      case '091': if (chOk(n(0))) s.channelGanhoSaida[n(0)] = f(1); break;
      case '092': if (chOk(n(0))) s.channelFatorSaida[n(0)] = f(1); break;
      case '100': if (chOk(n(0))) s.channelsMute[n(0)] = n(1) !== 0; break;
      case '111': s.clipEntrada = n(0) !== 0; break;
      case '150': { const m = n(0) & 255; s.channelsClip = [0, 1, 2, 3].map((i) => ((m >>> i) & 1) === 1); break; }
      case '200': s.geradorGanhoFixo = f(0); break;
      case '201': s.geradorFreqFixa = n(0); break;
      case '202': s.geradorOnOff = n(0) !== 0; break;
      case '210': s.freqISweep = n(0); break;
      case '211': s.freqFSweep = n(0); break;
      case '212': s.ganhoSweep = f(0); break;
      case '213': s.velocSweep = n(0); break;
      case '220': s.presetEq = n(0); break;
      case '231': s.memoriaNames[0] = seg[0] || ''; break;
      case '232': s.memoriaNames[1] = seg[0] || ''; break;
      case '233': s.memoriaNames[2] = seg[0] || ''; break;
      case '251': s.audioClassic = n(0) !== 0; break;
      case '252': s.remoteOut = n(0) !== 0; break;
      default: break;
    }
  }

  /* ------------- Ritual sagrado: login + sync SOLO LECTURA ------------- */
  async login(pwd) {
    const clean = String(pwd || '').trim().toUpperCase();
    if (!/^[0-9A-Z]{4}$/.test(clean)) throw new Error('Senha invalida. Use 4 caracteres 0-9/A-Z.');
    this._status('Login…', 'warn');
    const resp = await this.request('*000*' + clean + '*', '000', { timeout: 3000 });
    if ((resp.segments[0] || '') === 'ERRO') {
      this.loggedIn = false;
      throw new Error('Senha invalida (ERRO del DSP). No se envio nada mas; corrige la clave y reintenta.');
    }
    this.loggedIn = true;
    this._status('Login OK', 'ok');
    return resp;
  }
  async _read(frame, code, timeout) {
    try { return await this.request(frame, code, { timeout: timeout || 5000 }); }
    catch (e) { this._log('ERR', frame + ' -> ' + e.message); return null; }
  }
  async syncAll() {
    this._status('Sincronizando (solo lectura)…', 'warn');
    await this._read('#252#', '252');
    await this._read('#251#', '251');
    await this._read('#080#', '080');
    for (let ch = 0; ch < 4; ch++) await this._read('#100#' + ch + '#', '100');
    await this._read('#150#', '150');
    await this._read('#111#', '111');
    for (let ch = 0; ch < 4; ch++) await this._read('#081#' + ch + '#', '081');
    for (let b = 0; b < 15; b++) await this._read('020#' + b, '020'); // sin '#' inicial (q30.java:4297)
    await this._read('#220#', '220');
    await this._read('#002#', '002');
    this._status('Sincronizado', 'ok');
  }
  async refreshChannels() {
    for (let ch = 0; ch < 4; ch++) await this._read('#010#' + ch + '#', '010');
    for (let ch = 0; ch < 4; ch++) await this._read('#060#' + ch + '#', '060');
  }
  async refreshCrossover(ch) {
    await this._read('#040#' + ch + '#', '040');
    await this._read('#041#' + ch + '#', '041');
    await this._read('#042#' + ch + '#', '042');
    await this._read('#043#' + ch + '#', '043');
    await this._read('#050#' + ch + '#', '050');
    await this._read('#070#' + ch + '#', '070');
    await this._read('#071#' + ch + '#', '071');
    await this._read('#072#' + ch + '#', '072');
    await this._read('#073#' + ch + '#', '073');
  }
  async refreshEqEntrada() {
    await this._read('#030#', '030');
    await this._read('#031#', '031');
    await this._read('#032#', '032');
  }
  async refreshEqSaida(ch) {
    await this._read('#090#' + ch + '#', '090');
    await this._read('#091#' + ch + '#', '091');
    await this._read('#092#' + ch + '#', '092');
  }
  async refreshMemorias() {
    await this._read('231#', '231');
    await this._read('232#', '232');
    await this._read('233#', '233');
  }

  /* ------------- Escritores (tramas exactas del REPORTE 4.4) ------------- */
  setMaster(v) { v = clampMaster(v); this.state.master = v; return this.write('*080*' + fmt1(v) + '*'); }
  setChannelVolume(ch, v) { v = clampVolCh(v); this.state.channelsVolume[ch] = v; return this.write('*081*' + ch + '*' + fmt1(v) + '*'); }
  setChannelMute(ch, on) { this.state.channelsMute[ch] = !!on; return this.write('*100*' + ch + '*' + (on ? '1' : '0') + '*'); }
  setChannelPhase(ch, deg) { const val = (deg === 180 || deg === '180') ? 180 : 0; this.state.channelsPhase[ch] = val; return this.write('*060*' + ch + '*' + val + '*'); }
  setChannelRouting(ch, route) {
    const lower = String(route).toLowerCase();
    const canon = lower === 'a' ? 'A' : lower === 'b' ? 'B' : 'A+B';
    this.state.channelsRoteamento[ch] = canon;
    return this.write('*010*' + ch + '*' + lower + '*');
  }
  setEq15Band(band, v) {
    v = clampEqDb(v); this.state.eq15[band] = v; this.state.presetEq = 255;
    return this.write('020*' + band + '*' + fmt1(v)); // SIN asteriscos extremos (q30.java:4331)
  }
  setEqEntradaGain(v) { this.state.eqEntradaGanho = v; return this.write('*030*' + fmt1(v) + '*'); }
  setEqEntradaFreq(v) { v = Math.round(v); this.state.eqEntradaFreq = v; return this.write('*031*' + v + '*'); }
  setEqEntradaQ(v) { this.state.eqEntradaFator = v; return this.write('*032*' + fmt1(v) + '*'); }
  setEqSaidaFreq(ch, v) { v = Math.round(v); this.state.channelFreqSaida[ch] = v; return this.write('*090*' + ch + '*' + v + '*'); }
  setEqSaidaGain(ch, v) { this.state.channelGanhoSaida[ch] = v; return this.write('*091*' + ch + '*' + fmt1(v) + '*'); }
  setEqSaidaQ(ch, v) { this.state.channelFatorSaida[ch] = v; return this.write('*092*' + ch + '*' + fmt1(v) + '*'); }
  async setHpfFreq(ch, v) {
    v = clampFreq(v);
    const lpf = this.state.channelLpfFrequency[ch];
    if (lpf != null && v > lpf) { // proteccion HPF > LPF: primero igualar en el punto medio (C(), q30.java:1685-1689)
      const mid = clampFreq(Math.round((v + lpf) / 2));
      await this.setLpfFreq(ch, mid);
    }
    this.state.channelHpfFrequency[ch] = v;
    return this.write('*040*' + ch + '*' + v + '*');
  }
  async setLpfFreq(ch, v) {
    v = clampFreq(v);
    const hpf = this.state.channelHpfFrequency[ch];
    if (hpf != null && v < hpf) {
      const mid = clampFreq(Math.round((v + hpf) / 2));
      await this.setHpfFreq(ch, mid);
    }
    this.state.channelLpfFrequency[ch] = v;
    return this.write('*041*' + ch + '*' + v + '*');
  }
  setHpfFilter(ch, idx) { idx = Math.trunc(idx); this.state.channelHpfFiltro[ch] = idx; return this.write('*042*' + ch + '*' + idx + '*'); }
  setLpfFilter(ch, idx) { idx = Math.trunc(idx); this.state.channelLpfFiltro[ch] = idx; return this.write('*043*' + ch + '*' + idx + '*'); }
  setDelay(ch, v) { v = clampDelay(v); this.state.channelsAlinhamento[ch] = v; return this.write('*050*' + ch + '*' + fmt1(v) + '*'); }
  setLimiterAuto(ch, on) { const v = on ? 1 : 0; this.state.channelLimiterAuto[ch] = v; return this.write('*070*' + ch + '*' + v + '*'); }
  setLimiterThreshold(ch, v) { this.state.channelLimiterThreshold[ch] = v; return this.write('*071*' + ch + '*' + fmt1(v) + '*'); }
  setLimiterAttack(ch, v) { this.state.channelLimiterAttack[ch] = v; return this.write('*072*' + ch + '*' + fmt1(v) + '*'); }
  setLimiterRelease(ch, v) { v = Math.round(v); this.state.channelLimiterRelease[ch] = v; return this.write('*073*' + ch + '*' + v + '*'); }
  setPresetEq(v) { v = Math.trunc(v); this.state.presetEq = v; return this.write('*220*' + v + '*'); }
  setAudioClassic(on) { this.state.audioClassic = !!on; return this.write('*251*' + (on ? '1' : '0') + '*'); }
  setRemoteOut(on) { this.state.remoteOut = !!on; return this.write('*252*' + (on ? '1' : '0') + '*'); }
  setGeradorGain(v) { this.state.geradorGanhoFixo = v; return this.write('*200*' + fmt1(v) + '*'); }
  setGeradorFreq(v) { v = Math.round(v); this.state.geradorFreqFixa = v; return this.write('*201*' + v + '*'); }
  setGeradorOn(on) { this.state.geradorOnOff = !!on; return this.write('*202*' + (on ? '1' : '0') + '*'); }
  setSweepFreqI(v) { v = Math.round(v); this.state.freqISweep = v; return this.write('*210*' + v + '*'); }
  setSweepFreqF(v) { v = Math.round(v); this.state.freqFSweep = v; return this.write('*211*' + v + '*'); }
  setSweepGain(v) { this.state.ganhoSweep = v; return this.write('*212*' + fmt1(v) + '*'); }
  setSweepVelocity(v) { v = Math.round(v); this.state.velocSweep = v; return this.write('*213*' + v + '*'); }
  setMemoriaName(slot, name) {
    const up = String(name || '').trim().toUpperCase();
    this.state.memoriaNames[slot] = up;
    return this.write('*23' + (slot + 1) + '*' + up + '*'); // *231*/*232*/*233*
  }
  setProductName(name) { const v = String(name || '').trim().toUpperCase().slice(0, 12); this.state.productName = v; return this.write('*002*' + v + '*'); }
  async changePassword(cur, neww) {
    cur = String(cur || '').trim().toUpperCase(); neww = String(neww || '').trim().toUpperCase();
    if (!/^[0-9A-Z]{4}$/.test(cur) || !/^[0-9A-Z]{4}$/.test(neww)) throw new Error('Claves de 4 caracteres 0-9/A-Z');
    if (cur === neww) throw new Error('La nueva clave debe ser distinta de la actual');
    return this.write('*001*' + cur + '*' + neww + '*');
  }
  removePassword() { return this.request('*004*', '004', { timeout: 3000 }); }
  async applySnapshot(t) {
    if (!t || typeof t !== 'object') throw new Error('Preset invalido');
    const W = async (p) => { try { await p; } catch (e) { this._log('ERR', e.message); } };
    const A4 = (a) => Array.isArray(a) ? a : [];
    for (let ch = 0; ch < 4; ch++) {
      if (A4(t.channelsRoteamento)[ch] != null) await W(this.setChannelRouting(ch, t.channelsRoteamento[ch]));
      if (A4(t.channelsPhase)[ch] != null) await W(this.setChannelPhase(ch, t.channelsPhase[ch] > 1 ? 180 : t.channelsPhase[ch] * 180));
      if (A4(t.channelHpfFrequency)[ch] != null) await W(this.setHpfFreq(ch, t.channelHpfFrequency[ch]));
      if (A4(t.channelLpfFrequency)[ch] != null) await W(this.setLpfFreq(ch, t.channelLpfFrequency[ch]));
      if (A4(t.channelHpfFiltro)[ch] != null) await W(this.setHpfFilter(ch, t.channelHpfFiltro[ch]));
      if (A4(t.channelLpfFiltro)[ch] != null) await W(this.setLpfFilter(ch, t.channelLpfFiltro[ch]));
      if (A4(t.channelLimiterAuto)[ch] != null) await W(this.setLimiterAuto(ch, t.channelLimiterAuto[ch] === 1));
      if (A4(t.channelLimiterThreshold)[ch] != null) await W(this.setLimiterThreshold(ch, t.channelLimiterThreshold[ch]));
      if (A4(t.channelLimiterAttack)[ch] != null) await W(this.setLimiterAttack(ch, t.channelLimiterAttack[ch]));
      if (A4(t.channelLimiterRelease)[ch] != null) await W(this.setLimiterRelease(ch, t.channelLimiterRelease[ch]));
      if (A4(t.channelFreqSaida)[ch] != null) await W(this.setEqSaidaFreq(ch, t.channelFreqSaida[ch]));
      if (A4(t.channelGanhoSaida)[ch] != null) await W(this.setEqSaidaGain(ch, t.channelGanhoSaida[ch]));
      if (A4(t.channelFatorSaida)[ch] != null) await W(this.setEqSaidaQ(ch, t.channelFatorSaida[ch]));
    }
    if (t.eqEntradaGanho != null) await W(this.setEqEntradaGain(t.eqEntradaGanho));
    if (t.eqEntradaFreq != null) await W(this.setEqEntradaFreq(t.eqEntradaFreq));
    if (t.eqEntradaFator != null) await W(this.setEqEntradaQ(t.eqEntradaFator));
    if (t.presetEq != null && t.presetEq !== 255) await W(this.setPresetEq(t.presetEq));
    else if (Array.isArray(t.eq15)) for (let b = 0; b < 15; b++) if (t.eq15[b] != null) await W(this.setEq15Band(b, t.eq15[b]));
    for (let ch = 0; ch < 4; ch++) {
      if (A4(t.channelsAlinhamento)[ch] != null) await W(this.setDelay(ch, t.channelsAlinhamento[ch]));
      if (A4(t.channelsVolume)[ch] != null) await W(this.setChannelVolume(ch, t.channelsVolume[ch]));
      if (A4(t.channelsMute)[ch] != null) await W(this.setChannelMute(ch, !!t.channelsMute[ch]));
    }
    if (t.master != null) await W(this.setMaster(t.master));
    if (t.geradorGanhoFixo != null) await W(this.setGeradorGain(t.geradorGanhoFixo));
    if (t.geradorFreqFixa != null) await W(this.setGeradorFreq(t.geradorFreqFixa));
    if (t.geradorOnOff != null) await W(this.setGeradorOn(!!t.geradorOnOff));
    if (t.freqISweep != null) await W(this.setSweepFreqI(t.freqISweep));
    if (t.freqFSweep != null) await W(this.setSweepFreqF(t.freqFSweep));
    if (t.ganhoSweep != null) await W(this.setSweepGain(t.ganhoSweep));
    if (t.velocSweep != null) await W(this.setSweepVelocity(t.velocSweep));
    if (t.audioClassic != null) await W(this.setAudioClassic(!!t.audioClassic));
    if (t.remoteOut != null) await W(this.setRemoteOut(!!t.remoteOut));
    if (Array.isArray(t.memoriaNames)) for (let i = 0; i < 3; i++) if (t.memoriaNames[i]) await W(this.setMemoriaName(i, t.memoriaNames[i]));
    if (t.productName) await W(this.setProductName(t.productName));
  }
  async loadMemory(slot) { // slot UI 1..3 -> DSP 0..2 (*240*)
    const r = await this.request('*240*' + slot + '*', '240', { timeout: 3000 });
    return r;
  }
  async saveMemory(slot) { // *241*<slot>* ACK = slot (q30.java:4013-4039)
    const r = await this.request('*241*' + slot + '*', '241', { timeout: 4000 });
    const ack = parseInt(r.segments[0], 10);
    if (ack !== slot && r.segments[0] !== 'OK') throw new Error('ACK 241 inesperado: ' + r.segments.join('#'));
    return r;
  }
  async factoryReset() { return this.request('*242*', '242', { timeout: 6000 }); }
}

/* ---------------- Vibración háptica leve para perillas ---------------- */
let _lastHapticTs = 0;
function hapticTick(ms) {
  const now = Date.now();
  if (now - _lastHapticTs < 38) return;
  _lastHapticTs = now;
  try {
    if (navigator && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms || 8);
    }
  } catch (_) {}
}

/* ---------------- Perilla rotatoria reutilizable (SVG) ---------------- */
let _knobSeq = 0;
function createDspKnob(mount, opts) {
  const { min, max, step = 0.1, value = 0, onChange = null, resetValue = null,
          labelMin = '', labelMax = '', size = 118 } = opts;
  const NS = 'http://www.w3.org/2000/svg';
  const cx = 50, cy = 50, seq = ++_knobSeq;
  const polar = (r, deg) => { const a = deg * Math.PI / 180; return [cx + r * Math.sin(a), cy - r * Math.cos(a)]; };
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100'); svg.setAttribute('class', 'dsp-knob');
  svg.style.width = size + 'px'; svg.style.height = size + 'px';
  svg.innerHTML =
    `<defs><radialGradient id="kg${seq}" cx="38%" cy="32%" r="75%">` +
    `<stop offset="0%" stop-color="#243447"/><stop offset="100%" stop-color="#0f1722"/></radialGradient></defs>`;
  const ticks = [];
  for (let i = 0; i <= 24; i++) {
    const a = -135 + i * (270 / 24), r1 = i % 6 === 0 ? 41 : 44, [x1, y1] = polar(r1, a), [x2, y2] = polar(47.5, a);
    const ln = document.createElementNS(NS, 'line');
    ln.setAttribute('x1', x1.toFixed(1)); ln.setAttribute('y1', y1.toFixed(1));
    ln.setAttribute('x2', x2.toFixed(1)); ln.setAttribute('y2', y2.toFixed(1));
    ln.setAttribute('stroke', '#47627d'); ln.setAttribute('stroke-width', i % 6 === 0 ? '1.8' : '1.2');
    svg.appendChild(ln); ticks.push(ln);
  }
  const [tx1, ty1] = polar(39, -135), [tx2, ty2] = polar(39, 135);
  const track = document.createElementNS(NS, 'path');
  track.setAttribute('d', `M ${tx1.toFixed(1)} ${ty1.toFixed(1)} A 39 39 0 1 1 ${tx2.toFixed(1)} ${ty2.toFixed(1)}`);
  track.setAttribute('fill', 'none'); track.setAttribute('stroke', '#1c3a57'); track.setAttribute('stroke-width', '4');
  track.setAttribute('stroke-linecap', 'round');
  svg.appendChild(track);
  const arc = document.createElementNS(NS, 'path');
  arc.setAttribute('fill', 'none'); arc.setAttribute('stroke', '#38bdf8'); arc.setAttribute('stroke-width', '4');
  arc.setAttribute('stroke-linecap', 'round'); arc.style.filter = 'drop-shadow(0 0 5px rgba(56,189,248,0.45))';
  svg.appendChild(arc);
  const body = document.createElementNS(NS, 'circle');
  body.setAttribute('cx', cx); body.setAttribute('cy', cy); body.setAttribute('r', '31');
  body.setAttribute('fill', `url(#kg${seq})`); body.setAttribute('stroke', '#334e68'); body.setAttribute('stroke-width', '1.6');
  svg.appendChild(body);
  const needleG = document.createElementNS(NS, 'g');
  const needle = document.createElementNS(NS, 'line');
  needle.setAttribute('x1', cx); needle.setAttribute('y1', cy - 7);
  needle.setAttribute('x2', cx); needle.setAttribute('y2', cy - 26);
  needle.setAttribute('stroke', '#eafcff'); needle.setAttribute('stroke-width', '3'); needle.setAttribute('stroke-linecap', 'round');
  needleG.appendChild(needle);
  const cap = document.createElementNS(NS, 'circle');
  cap.setAttribute('cx', cx); cap.setAttribute('cy', cy); cap.setAttribute('r', '4');
  cap.setAttribute('fill', '#38bdf8'); cap.setAttribute('stroke', '#0b1c2c'); cap.setAttribute('stroke-width', '1.2');
  needleG.appendChild(cap); svg.appendChild(needleG);
  const mkText = (txt, x, anchor) => {
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', x); t.setAttribute('y', '96'); t.setAttribute('text-anchor', anchor);
    t.setAttribute('fill', '#8fa8cc'); t.setAttribute('font-size', '8.5'); t.textContent = txt;
    svg.appendChild(t);
  };
  mkText(labelMin, 4, 'start'); mkText(labelMax, 96, 'end');
  mount.appendChild(svg);
  let val = value;
  const isBipolar = min < 0 && max > 0;
  function render() {
    const p = clamp((val - min) / (max - min), 0, 1), ang = -135 + 270 * p;
    if (isBipolar) {
      const p0 = clamp((0 - min) / (max - min), 0, 1), ang0 = -135 + 270 * p0;
      const diff = ang - ang0;
      if (Math.abs(diff) <= 0.5) {
        arc.setAttribute('d', '');
      } else {
        const [x1, y1] = polar(39, ang0), [x2, y2] = polar(39, ang);
        const sweep = diff > 0 ? 1 : 0;
        const large = Math.abs(diff) > 180 ? 1 : 0;
        arc.setAttribute('d', `M ${x1.toFixed(1)} ${y1.toFixed(1)} A 39 39 0 ${large} ${sweep} ${x2.toFixed(1)} ${y2.toFixed(1)}`);
      }
      const lit0 = Math.round(p0 * 24), lit = Math.round(p * 24);
      const lo = Math.min(lit0, lit), hi = Math.max(lit0, lit);
      ticks.forEach((t, i) => t.setAttribute('stroke', (i >= lo && i <= hi) ? '#38bdf8' : '#47627d'));
    } else {
      const [x1, y1] = polar(39, -135), [x2, y2] = polar(39, ang);
      arc.setAttribute('d', p <= 0.001 ? '' : `M ${x1.toFixed(1)} ${y1.toFixed(1)} A 39 39 0 ${ang > 45 ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`);
      const lit = Math.round(p * 24);
      ticks.forEach((t, i) => t.setAttribute('stroke', i <= lit ? '#38bdf8' : '#47627d'));
    }
    needleG.setAttribute('transform', `rotate(${ang.toFixed(1)} ${cx} ${cy})`);
  }
  function setValue(v, silent) {
    const nextVal = Math.round(clamp(v, min, max) / step) * step;
    const changed = Math.abs(nextVal - val) > 1e-6;
    val = nextVal;
    render();
    if (!silent) {
      if (changed) hapticTick(8);
      if (onChange) onChange(val);
    }
  }
  let startY = 0, startVal = 0, dragging = false, activePointerId = null;
  svg.style.touchAction = 'none'; svg.style.cursor = 'ns-resize';
  svg.addEventListener('pointerdown', (e) => {
    if (dragging) return;
    e.preventDefault();
    dragging = true; activePointerId = e.pointerId; startY = e.clientY; startVal = val;
    try { svg.setPointerCapture(e.pointerId); } catch (_) {}
  });
  svg.addEventListener('pointermove', (e) => {
    if (!dragging || e.pointerId !== activePointerId) return;
    e.preventDefault();
    const perPx = e.shiftKey ? step : (max - min) / 200;
    setValue(startVal + (startY - e.clientY) * perPx);
  });
  const endDrag = (e) => {
    if (e && activePointerId != null && e.pointerId !== activePointerId) return;
    dragging = false; activePointerId = null;
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('lostpointercapture', () => { dragging = false; activePointerId = null; });
  svg.addEventListener('touchmove', (e) => { if (dragging && e.cancelable) e.preventDefault(); }, { passive: false });
  svg.addEventListener('wheel', (e) => {
    e.preventDefault();
    const d = (e.deltaY < 0 ? 1 : -1) * (e.shiftKey ? step : step * 5);
    setValue(val + d);
  }, { passive: false });
  if (resetValue !== null) svg.addEventListener('dblclick', () => setValue(resetValue));
  render();
  return { setValue, getValue: () => val, element: svg, get isDragging() { return dragging; } };
}

/* Volumen del SISTEMA (tablet/celular) 0..100 — NO es el Master del DSP (080).
   Android: plugin nativo TarampsVolume (AudioManager). iOS: plugin Swift (MPVolumeView).
   En navegador sin plugin: queda en memoria (solo visual). */
const TarampsDeviceVolume = {
  _mock: null,
  _busy: false,
  _pending: null,
  _lastSent: null,
  _plugin() {
    // En navegador (Bluefy/Chrome/Safari) no hay plugin nativo de volumen:
    // se omite la llamada sin errores y get()/set() quedan en modo visual.
    if (!isNativeCapacitorPlatform()) return null;
    return getCapacitorPlugin('TarampsVolume');
  },
  async get() {
    const p = this._plugin();
    if (p && p.getVolume) { try { const r = await p.getVolume(); if (r && typeof r.volume === 'number') return Math.round(r.volume); } catch (e) {} }
    return this._mock;
  },
  async set(v) {
    v = Math.round(clamp(v, 0, 100));
    this._mock = v;
    if (v === this._lastSent && !this._busy) return true;
    this._pending = v;
    if (this._busy) return true;
    const p = this._plugin();
    if (!p || !p.setVolume) return false;
    this._busy = true;
    try {
      while (this._pending !== null) {
        const nextV = this._pending;
        this._pending = null;
        if (nextV === this._lastSent) continue;
        this._lastSent = nextV;
        await p.setVolume({ volume: nextV });
      }
      return true;
    } catch (e) {
      return false;
    } finally {
      this._busy = false;
    }
  },
};
window.TarampsDeviceVolume = TarampsDeviceVolume;

/* Ecualizador digital de la tablet (Android AudioEffect + Web Audio 15-Band Biquad DSP) */
const TarampsAudioFx = {
  _enabled: true,
  _bands: Array(15).fill(0),
  _subDb: 0,
  _webCtx: null,
  _webFilters: null,
  _webSubFilter: null,
  _webPreamp: null,
  _attachedEls: new WeakSet(),
  _lastDiagLog: '',
  _plugin() {
    try { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TarampsAudioFx) || null; } catch (e) { return null; }
  },
  _ensureWebAudio() {
    const els = [document.getElementById('local-audio-player'), document.getElementById('audio-player')].filter(Boolean);
    if (!els.length) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!this._webCtx) {
      this._webCtx = new AC();
      this._webPreamp = this._webCtx.createGain();
      this._webPreamp.gain.value = 1.0;

      this._webSubFilter = this._webCtx.createBiquadFilter();
      this._webSubFilter.type = 'lowshelf';
      this._webSubFilter.frequency.value = 95;
      this._webSubFilter.gain.value = 0;

      this._webFilters = EQ15_FREQS.map((freq) => {
        const f = this._webCtx.createBiquadFilter();
        f.type = 'peaking';
        f.frequency.value = freq;
        f.Q.value = 1.25;
        f.gain.value = 0;
        return f;
      });

      this._webPreamp.connect(this._webSubFilter);
      let prev = this._webSubFilter;
      this._webFilters.forEach((f) => { prev.connect(f); prev = f; });
      prev.connect(this._webCtx.destination);
    }
    if (this._webCtx.state === 'suspended') {
      this._webCtx.resume().catch(() => {});
    }
    els.forEach((el) => {
      if (!this._attachedEls.has(el)) {
        try {
          const src = this._webCtx.createMediaElementSource(el);
          src.connect(this._webPreamp);
          this._attachedEls.add(el);
        } catch (_) {}
      }
    });
  },
  _syncWebAudio() {
    if (!this._webFilters || !this._webSubFilter || !this._webPreamp) return;
    let maxBoost = 0;
    for (let i = 0; i < 15; i++) {
      const g = this._enabled ? (Number(this._bands[i]) || 0) * 1.25 : 0;
      this._webFilters[i].gain.value = g;
      if (g > maxBoost) maxBoost = g;
    }
    const subG = this._enabled ? (Number(this._subDb) || 0) * 1.15 : 0;
    this._webSubFilter.gain.value = subG;
    if (subG > maxBoost) maxBoost = subG;
    // Pre-atenuación suave automática solo cuando hay mucho boost para evitar distorsión digital
    const headroomDb = maxBoost > 6 ? -(maxBoost - 6) * 0.45 : 0;
    this._webPreamp.gain.value = Math.pow(10, headroomDb / 20);
  },
  async setEnabled(enabled) {
    this._enabled = !!enabled;
    this._ensureWebAudio();
    this._syncWebAudio();
    const p = this._plugin();
    if (p && p.setEnabled) {
      try {
        const r = await p.setEnabled({ enabled: this._enabled });
        if (r && r.diag && r.diag !== this._lastDiagLog) {
          this._lastDiagLog = r.diag;
          const c = document.getElementById('console-log');
          if (c) c.textContent += '[AUDIO-FX] ' + r.diag + ' | sessions=' + (r.sessions || 0) + '\n';
        }
        return r;
      } catch (e) {
        const c = document.getElementById('console-log');
        if (c) c.textContent += '[AUDIO-FX ERR] ' + e.message + '\n';
      }
    }
    return null;
  },
  async setBands(bands15) {
    if (Array.isArray(bands15)) {
      this._bands = bands15.map((v) => (v == null || Number.isNaN(v) ? 0 : Number(v)));
    }
    this._ensureWebAudio();
    this._syncWebAudio();
    const p = this._plugin();
    if (p && p.setBands) {
      try { return await p.setBands({ bands: this._bands }); } catch (_) {}
    }
    return null;
  },
  async setSubLevel(db) {
    this._subDb = Number(db) || 0;
    this._ensureWebAudio();
    this._syncWebAudio();
    const p = this._plugin();
    if (p && p.setSubLevel) {
      try { return await p.setSubLevel({ db: this._subDb }); } catch (_) {}
    }
    return null;
  },
};
window.TarampsAudioFx = TarampsAudioFx;

/* ============================================================================
   UI — enlace con el DOM (ids fijos, ver GUIA_IDS_DISEÑO.md).
   El disenador puede rehacer HTML/CSS libremente mientras conserve los id.
   ============================================================================ */
document.addEventListener('DOMContentLoaded', () => {
  const $ = (id) => document.getElementById(id);
  let client = null;
  let activeXChannel = 0;
  let activeEqOutChannel = 0;
  let eqMode = '7';
  const knobs = {};
  let masterMuted = false, prevMaster = null;
  let deviceVolume = null;

  const btnConnect = $('btn-connect'), btnDisconnect = $('btn-disconnect'), btnLogin = $('btn-login');
  const statusPill = $('status-pill'), statusText = $('status-text');

  let currentConnState = ''; // '' (gris), 'ok' (verde), 'err' (rojo), 'warn'
  let localBtEnabled = true;
  let localRemEnabled = false;

  function applyChipState(el, state) {
    if (!el) return;
    el.classList.remove('state-off', 'state-ok', 'state-err');
    if (state === 'err') el.classList.add('state-err');
    else if (state === 'ok') el.classList.add('state-ok');
    else el.classList.add('state-off');
  }

  function updateHeaderStateChips() {
    const btBtn = $('btn-audio-classic');
    const remBtn = $('btn-remote-out');
    if (remBtn) remBtn.textContent = 'REM'; // siempre dice únicamente REM

    const isConnected = !!(client && client.connected);
    if (currentConnState === 'err') {
      applyChipState(btBtn, 'err');
      applyChipState(remBtn, 'err');
      return;
    }
    // Bluetooth: Gris si no está conectado o BT apagado; Verde si está conectado y BT activo
    const btActive = client && client.state.audioClassic != null ? !!client.state.audioClassic : localBtEnabled;
    applyChipState(btBtn, (isConnected && btActive) ? 'ok' : 'off');

    // REM: Gris si está apagado; Verde cuando REM está activo
    const remActive = client && client.state.remoteOut != null ? !!client.state.remoteOut : localRemEnabled;
    applyChipState(remBtn, remActive ? 'ok' : 'off');
  }

  function setStatus(txt, cls) {
    currentConnState = cls || '';
    if (statusText) statusText.textContent = txt;
    const banner = $('modal-status-banner');
    if (banner) {
      banner.textContent = 'Estado: ' + (txt || 'Sin conectar');
      banner.className = 'modal-status-banner ' + (cls || '');
    }
    updateHeaderStateChips();
  }
  function logLine(dir, text) {
    const el = $('console-log');
    if (!el) return;
    el.textContent += '[' + dir + '] ' + text + '\n';
    el.scrollTop = el.scrollHeight;
  }
  function setLed(id, on) { const el = $(id); if (el) el.classList.toggle('on', !!on); }
  function setToggleBtn(id, on, onTxt, offTxt) {
    const el = $(id); if (!el) return;
    el.classList.toggle('on', !!on);
    el.textContent = on ? onTxt : offTxt;
  }
  /* Pinta el relleno de una barra: --from/--to en % (desde el 0 si es bipolar) */
  function paintRange(el) {
    if (!el) return;
    const min = parseFloat(el.min), max = parseFloat(el.max), val = parseFloat(el.value);
    if ([min, max, val].some(Number.isNaN)) return;
    const span = (max - min) || 1;
    const p = ((val - min) / span) * 100;
    const bipolar = min < 0 && max > 0;
    const zero = bipolar ? ((0 - min) / span) * 100 : 0;
    el.style.setProperty('--p', p.toFixed(2) + '%');
    el.style.setProperty('--zero', zero.toFixed(2) + '%');
    el.style.setProperty('--from', Math.min(zero, p).toFixed(2) + '%');
    el.style.setProperty('--to', Math.max(zero, p).toFixed(2) + '%');
    el.classList.toggle('is-bipolar', bipolar);
  }
  function setSliderVal(id, v) {
    const el = $(id);
    if (!el || v == null || Number.isNaN(v)) return;
    if (document.activeElement === el) { paintRange(el); return; } // no pelear con el dedo del usuario
    el.value = v;
    paintRange(el);
  }
  function setTextVal(id, v) {
    const el = $(id);
    if (!el || v == null || Number.isNaN(v)) return;
    el.textContent = typeof v === 'number' ? fmt1(v) : String(v);
  }
  function setInputVal(id, v) {
    const el = $(id);
    if (!el || v == null || Number.isNaN(v)) return;
    if (document.activeElement !== el) el.value = v;
  }

  /* Barras bonitas: pintar al inicio y en cada movimiento + escala min/0/max */
  document.querySelectorAll('input[type="range"]').forEach((el) => {
    paintRange(el);
    el.addEventListener('input', () => paintRange(el));
    el.addEventListener('change', () => paintRange(el));
    const suelta = !el.classList.contains('fader-v') && !el.classList.contains('hidden')
      && !el.closest('.ctl-row') && !el.closest('.master-row');
    if (suelta) {
      const min = parseFloat(el.min), max = parseFloat(el.max);
      if (!Number.isNaN(min) && !Number.isNaN(max)) {
        const scale = document.createElement('div');
        scale.className = 'range-scale';
        scale.innerHTML = '<span>' + el.min + '</span>'
          + ((min < 0 && max > 0) ? '<span class="zero">0</span>' : '') + '<span>' + el.max + '</span>';
        el.after(scale);
      }
    }
  });

  /* ---------- Render del estado -> OLED y controles ---------- */
  function refreshUI() {
    if (!client) return;
    const s = client.state;
    if ($('oled-product')) $('oled-product').textContent = s.productName || s.productInfo || '—';
    if ($('oled-firmware')) $('oled-firmware').textContent = s.firmwareVersion || '—';
    if ($('oled-volt')) {
      $('oled-volt').textContent = s.voltimetro != null ? s.voltimetro.toFixed(1) + ' V' : '--.- V';
      const thrEl = $('num-volt-threshold');
      const thr = thrEl ? parseFloat(thrEl.value) : NaN;
      $('oled-volt').style.color = (s.voltimetro != null && !Number.isNaN(thr) && s.voltimetro < thr) ? '#ef4444' : '';
    }
    setLed('led-clip-in', s.clipEntrada);
    for (let i = 0; i < 4; i++) setLed('led-clip-' + (i + 1), s.channelsClip[i]);
    if (s.audioClassic != null) localBtEnabled = !!s.audioClassic;
    if (s.remoteOut != null) localRemEnabled = !!s.remoteOut;
    updateHeaderStateChips();
    if ($('oled-audio-classic')) $('oled-audio-classic').textContent = s.audioClassic ? 'ON' : 'OFF';
    if ($('oled-remote')) $('oled-remote').textContent = s.remoteOut ? 'ON' : 'OFF';

    setSliderVal('slider-master', s.master);
    setTextVal('value-master', s.master);
    if ($('btn-master-mute')) $('btn-master-mute').classList.toggle('on', !!masterMuted);
    if ($('btn-sub-mute')) $('btn-sub-mute').classList.toggle('on', !!s.channelsMute[0]);
    if (knobs.masterEq && deviceVolume != null && !knobs.masterEq.isDragging) { knobs.masterEq.setValue(deviceVolume, true); const mvEl = $('value-master-eq'); if (mvEl) mvEl.textContent = String(Math.round(deviceVolume)); }
    if (knobs.subEq && s.channelsVolume[0] != null && !knobs.subEq.isDragging) {
      const subV = clamp(s.channelsVolume[0], -15, 15);
      knobs.subEq.setValue(subV, true);
      const svEl = $('value-sub-eq');
      if (svEl) svEl.textContent = (subV > 0 ? '+' : '') + fmt1(subV);
    }
    for (let ch = 0; ch < 4; ch++) {
      const n = ch + 1;
      setSliderVal('slider-vol-ch' + n, s.channelsVolume[ch]);
      setTextVal('value-vol-ch' + n, s.channelsVolume[ch]);
      setToggleBtn('btn-mute-ch' + n, s.channelsMute[ch], 'MUTE', 'MUTE');
      const ph = $('sel-phase-ch' + n);
      if (ph) { const deg = s.channelsPhase[ch] == null ? null : (s.channelsPhase[ch] > 1 ? 180 : s.channelsPhase[ch] * 180); if (deg != null && document.activeElement !== ph) ph.value = String(deg > 90 ? 180 : 0); }
      const rt = $('sel-routing-ch' + n);
      if (rt && s.channelsRoteamento[ch] && document.activeElement !== rt) rt.value = s.channelsRoteamento[ch].toLowerCase();
    }

    // Nota: applySimAudioFxNow() ya actualiza el EQ en tiempo real al mover controles

    // EQ 15
    for (let b = 0; b < 15; b++) {
      setSliderVal('slider-eq15-b' + b, s.eq15[b]);
      setTextVal('eq15-v' + b, s.eq15[b]);
    }
    const presetSel = $('sel-preset-eq');
    if (presetSel && s.presetEq != null && document.activeElement !== presetSel) presetSel.value = String(s.presetEq);
    // EQ 7 (promedio del grupo; indicador de curva mixta)
    for (let g = 0; g < 7; g++) {
      const vals = EQ7_GROUPS[g].map((b) => s.eq15[b]);
      const known = vals.filter((v) => v != null);
      const avg = known.length ? Math.round((known.reduce((a, v) => a + v, 0) / known.length) * 10) / 10 : null;
      const k7 = knobs['eq7-' + g];
      if (k7 && avg != null && !k7.isDragging) k7.setValue(avg, true);
      const vEl = $('eq7-v' + g);
      if (vEl && !(k7 && k7.isDragging)) vEl.textContent = avg == null ? '0.0' : (avg > 0 ? '+' : '') + fmt1(avg);
      const mix = $('eq7-mix-b' + g);
      if (mix) {
        const mixed = known.length > 1 && (Math.max(...known) - Math.min(...known) > 0.05);
        mix.classList.toggle('hidden', !mixed);
      }
    }
    // EQ entrada / salida
    setSliderVal('slider-eq-in-gain', s.eqEntradaGanho); setTextVal('value-eq-in-gain', s.eqEntradaGanho);
    setInputVal('num-eq-in-freq', s.eqEntradaFreq);
    setSliderVal('slider-eq-in-q', s.eqEntradaFator); setTextVal('value-eq-in-q', s.eqEntradaFator);
    setInputVal('num-eq-out-freq', s.channelFreqSaida[activeEqOutChannel]);
    setSliderVal('slider-eq-out-gain', s.channelGanhoSaida[activeEqOutChannel]); setTextVal('value-eq-out-gain', s.channelGanhoSaida[activeEqOutChannel]);
    setSliderVal('slider-eq-out-q', s.channelFatorSaida[activeEqOutChannel]); setTextVal('value-eq-out-q', s.channelFatorSaida[activeEqOutChannel]);
    // Crossover / delay / limiter (canal activo)
    const ch = activeXChannel;
    setSliderVal('slider-hpf-freq', s.channelHpfFrequency[ch]); setInputVal('num-hpf-freq', s.channelHpfFrequency[ch]);
    setSliderVal('slider-lpf-freq', s.channelLpfFrequency[ch]); setInputVal('num-lpf-freq', s.channelLpfFrequency[ch]);
    setInputVal('sel-hpf-filter', s.channelHpfFiltro[ch]);
    setInputVal('sel-lpf-filter', s.channelLpfFiltro[ch]);
    setSliderVal('slider-delay', s.channelsAlinhamento[ch]); setTextVal('value-delay', s.channelsAlinhamento[ch]);
    if ($('value-delay-cm')) $('value-delay-cm').textContent = s.channelsAlinhamento[ch] != null ? '(' + (s.channelsAlinhamento[ch] * 34.3).toFixed(1) + ' cm aprox.)' : '';
    const la = $('sel-limiter-auto'); if (la && s.channelLimiterAuto[ch] != null && document.activeElement !== la) la.value = String(s.channelLimiterAuto[ch]);
    setSliderVal('slider-limiter-threshold', s.channelLimiterThreshold[ch]); setTextVal('value-limiter-threshold', s.channelLimiterThreshold[ch]);
    setSliderVal('slider-limiter-attack', s.channelLimiterAttack[ch]); setTextVal('value-limiter-attack', s.channelLimiterAttack[ch]);
    setInputVal('num-limiter-release', s.channelLimiterRelease[ch]);
    // Generador / sweep
    setSliderVal('slider-gen-gain', s.geradorGanhoFixo); setTextVal('value-gen-gain', s.geradorGanhoFixo);
    setInputVal('num-gen-freq', s.geradorFreqFixa);
    const gon = $('sw-gen-on'); if (gon && s.geradorOnOff != null && document.activeElement !== gon) gon.checked = !!s.geradorOnOff;
    setInputVal('num-sweep-freq-i', s.freqISweep);
    setInputVal('num-sweep-freq-f', s.freqFSweep);
    setSliderVal('slider-sweep-gain', s.ganhoSweep); setTextVal('value-sweep-gain', s.ganhoSweep);
    setInputVal('num-sweep-velocity', s.velocSweep);
    // Memorias
    for (let i = 0; i < 3; i++) {
      const el = $('mem-name-' + (i + 1));
      if (el) el.textContent = s.memoriaNames[i] || ('MEMORIA ' + (i + 1));
    }
  }

  /* ---------- Poblado de selects de filtro (etiquetas editables) ---------- */
  function fillFilterSelect(id) {
    const sel = $(id); if (!sel) return;
    sel.innerHTML = '';
    FILTER_TYPE_LABELS.forEach((label, i) => {
      const opt = document.createElement('option');
      opt.value = String(i); opt.textContent = label;
      sel.appendChild(opt);
    });
  }
  fillFilterSelect('sel-hpf-filter');
  fillFilterSelect('sel-lpf-filter');

  /* ---------- Página Completa de Configuración y Memorias (ruedita ⚙️) ---------- */
  const btnToggleConn = $('btn-toggle-conn'), connDrawer = $('conn-drawer'), btnCloseConnModal = $('btn-close-conn-modal');
  function closeConnModal() {
    if (connDrawer) connDrawer.classList.add('hidden');
    if (btnToggleConn) btnToggleConn.classList.remove('active');
  }
  if (btnToggleConn && connDrawer) {
    btnToggleConn.addEventListener('click', async () => {
      const isHidden = connDrawer.classList.toggle('hidden');
      btnToggleConn.classList.toggle('active', !isHidden);
      if (!isHidden && client && client.loggedIn) {
        try { await client.refreshMemorias(); refreshUI(); } catch (_) {}
      }
    });
  }
  if (btnCloseConnModal) btnCloseConnModal.addEventListener('click', closeConnModal);

  /* ---------- Menú 3 puntitos (Secciones) + Flechita EQ (sobre 16K) ---------- */
  const btnNavDots = $('btn-nav-dots'), tabsDropdown = $('tabs-dropdown'), sectionPill = $('active-section-pill');
  if (btnNavDots && tabsDropdown) {
    btnNavDots.addEventListener('click', (e) => {
      e.stopPropagation();
      const hidden = tabsDropdown.classList.toggle('hidden');
      btnNavDots.classList.toggle('active', !hidden);
    });
    document.addEventListener('click', (e) => {
      if (!tabsDropdown.classList.contains('hidden') && !tabsDropdown.contains(e.target) && e.target !== btnNavDots) {
        tabsDropdown.classList.add('hidden');
        btnNavDots.classList.remove('active');
      }
    });
  }

  const btnEqOpts = $('btn-eq-options-toggle'), eqOptsDrawer = $('eq-options-drawer');
  if (btnEqOpts && eqOptsDrawer) {
    btnEqOpts.addEventListener('click', () => {
      const open = eqOptsDrawer.classList.toggle('open');
      btnEqOpts.classList.toggle('open', open);
    });
  }

  const TAB_SHORT_NAMES = { eq: 'EQ', principal: 'CANALES', crossover: 'XOVER', delay: 'DELAY', limiter: 'LIMITER', memorias: 'MEMORIAS' };
  const tabRefresh = {
    principal: async () => { if (client && client.loggedIn) await client.refreshChannels(); },
    eq: async () => {},
    crossover: async () => {
      if (client && client.loggedIn) {
        await client.refreshCrossover(activeXChannel);
        await client.refreshEqEntrada();
        await client.refreshEqSaida(activeEqOutChannel);
      }
    },
    delay: async () => { if (client && client.loggedIn) await client.refreshCrossover(activeXChannel); },
    limiter: async () => { if (client && client.loggedIn) await client.refreshCrossover(activeXChannel); },
    memorias: async () => { if (client && client.loggedIn) await client.refreshMemorias(); },
  };
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-section').forEach((sec) => sec.classList.toggle('hidden', sec.id !== 'tab-' + btn.dataset.tab));
      if (sectionPill) sectionPill.textContent = TAB_SHORT_NAMES[btn.dataset.tab] || btn.textContent;
      if (tabsDropdown) tabsDropdown.classList.add('hidden');
      if (btnNavDots) btnNavDots.classList.remove('active');
      requestAnimationFrame(() => { if (typeof drawAllGraphs === 'function') drawAllGraphs(); });
      const fn = tabRefresh[btn.dataset.tab];
      if (fn) { try { await fn(); refreshUI(); if (typeof drawAllGraphs === 'function') drawAllGraphs(); } catch (e) { logLine('ERR', e.message); } }
    });
  });

  /* ---------- Conexion (Fix User Cancelled / TX no disponible + Audio BT siempre ON) ---------- */
  function createBestTransport() {
    const useMock = $('sw-mock') && $('sw-mock').checked;
    if (useMock) return new MockTransport();
    // App nativa Capacitor (Android/iOS): plugin BluetoothLe, sin cambios.
    if (isNativeCapacitorPlatform()) {
      const capBle = getCapacitorBluetoothLePlugin();
      if (capBle) return new CapacitorBleTransport(capBle);
    }
    // Navegador web (Bluefy en iPhone, Chrome/Edge, Safari): respaldo automatico
    // con Web Bluetooth estandar, usando los mismos UUID del Taramps
    // (SERVICE_UUID_SCAN/GATT_SERVICE_UUID/TX_UUID/RX_UUID) y las mismas
    // lecturas por notificaciones y escrituras TX que el transporte nativo.
    return new WebBluetoothTransport({ wideScan: !!($('chk-wide-scan') && $('chk-wide-scan').checked) });
  }
  async function ensureBtAudioOn() {
    if (client && client.loggedIn && client.state.audioClassic !== true) {
      try { await client.setAudioClassic(true); } catch (e) { logLine('ERR', 'Auto BT Audio: ' + e.message); }
    }
  }
  async function doConnect() {
    const transport = createBestTransport();
    client = new TarampsDSPClient(transport);
    client.onLog = logLine;
    client.onStatus = setStatus;
    client.onState = () => refreshUI();
    try {
      await client.connect();
      const pwd = $('input-password') ? $('input-password').value : DEFAULT_PASSWORD;
      await client.login(pwd);
      await client.syncAll();
      await ensureBtAudioOn();
      refreshUI();
      if (btnConnect) btnConnect.classList.add('hidden');
      if (btnDisconnect) btnDisconnect.classList.remove('hidden');
      if (btnLogin) btnLogin.classList.add('hidden');
      setStatus('Conectado (' + transport.name + ')', 'ok');
      // Activar ecualizador digital de la tablet SOLO si estamos en Modo Simulador
      await TarampsAudioFx.setEnabled(!!transport.isMock);
      if (transport.isMock) {
        applySimAudioFxNow();
      }
      closeConnModal();
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      logLine('ERR', msg);
      if (!client || !client.connected) {
        if (btnLogin) btnLogin.classList.add('hidden');
        if (btnConnect) btnConnect.classList.remove('hidden');
        if (btnDisconnect) btnDisconnect.classList.add('hidden');
        if (/cancel/i.test(msg)) setStatus('Seleccion BLE cancelada', 'warn');
        else setStatus('Sin conexion BLE: ' + msg, 'err');
      } else {
        if (btnLogin) btnLogin.classList.remove('hidden');
        setStatus('Clave requerida: ' + msg, 'err');
      }
    }
  }
  if (btnConnect) btnConnect.addEventListener('click', doConnect);
  if (btnDisconnect) btnDisconnect.addEventListener('click', async () => {
    await TarampsAudioFx.setEnabled(false);
    if (client) { await client.disconnect(); }
    if (btnConnect) btnConnect.classList.remove('hidden');
    if (btnDisconnect) btnDisconnect.classList.add('hidden');
    setStatus('Desconectado', '');
  });
  // Al marcar "Modo Simulador", conectar y encender todo al instante automáticamente
  const swMock = $('sw-mock');
  if (swMock) {
    swMock.addEventListener('change', async () => {
      if (swMock.checked) {
        if (client && client.connected) await client.disconnect();
        await doConnect();
      } else {
        await TarampsAudioFx.setEnabled(false);
        if (client && client.transport && client.transport.isMock) {
          await client.disconnect();
          if (btnConnect) btnConnect.classList.remove('hidden');
          if (btnDisconnect) btnDisconnect.classList.add('hidden');
          setStatus('Desconectado', '');
        }
      }
    });
  }
  if (btnLogin) btnLogin.addEventListener('click', async () => {
    if (!client || !client.connected) {
      setStatus('Primero conecta por BLE', 'warn');
      if (btnLogin) btnLogin.classList.add('hidden');
      return;
    }
    try {
      const pwd = $('input-password') ? $('input-password').value : DEFAULT_PASSWORD;
      await client.login(pwd);
      await client.syncAll();
      await ensureBtAudioOn();
      if (btnLogin) btnLogin.classList.add('hidden');
      refreshUI();
    } catch (e) { logLine('ERR', e.message); setStatus('Login: ' + e.message, 'err'); }
  });

  /* ---------- Auxiliar de sliders con debounce ---------- */
  /* La lectura sigue a la barra al instante, con o sin conexion (antes quedaba en "—") */
  function syncSliderReadout(el) {
    if (!el) return;
    const v = parseFloat(el.value);
    if (Number.isNaN(v)) return;
    let outId = null;
    if (el.id.startsWith('slider-eq15-b')) outId = 'eq15-v' + el.id.slice('slider-eq15-b'.length);
    else if (el.id.startsWith('slider-')) outId = 'value-' + el.id.slice('slider-'.length);
    const out = outId ? $(outId) : null;
    if (out) out.textContent = fmt1(v);
    if (el.id === 'slider-delay') {
      const cm = $('value-delay-cm');
      if (cm) cm.textContent = '(' + (v * 34.3).toFixed(1) + ' cm aprox.)';
    }
  }
  function bindSlider(id, fn, debounceMs) {
    const el = $(id); if (!el) return;
    const key = 'slider:' + id;
    el.addEventListener('input', () => {
      syncSliderReadout(el);
      if (!client) return;
      const v = parseFloat(el.value);
      client.debounce(key, debounceMs == null ? 150 : debounceMs, () => { Promise.resolve(fn(v)).catch((e) => logLine('ERR', e.message)); });
    });
    el.addEventListener('change', () => { syncSliderReadout(el); if (client) client.flushDebounce(key); });
  }
  function bindNumber(id, evName, fn) {
    const el = $(id); if (!el) return;
    el.addEventListener(evName || 'change', () => {
      if (!client) return;
      const v = parseFloat(el.value);
      if (!Number.isNaN(v)) Promise.resolve(fn(v)).catch((e) => logLine('ERR', e.message));
    });
  }

  /* ---------- Principal: master (volumen tablet) y sub (nivel RCA centrado) ---------- */
  function syncDeviceVolumeFromTablet() {
    TarampsDeviceVolume.get().then((v) => {
      if (v != null) {
        deviceVolume = v;
        if (knobs.masterEq && !knobs.masterEq.isDragging) knobs.masterEq.setValue(v, true);
        const mvEl = $('value-master-eq'); if (mvEl) mvEl.textContent = String(v);
      }
    }).catch(() => {});
  }
  const masterMount = $('knob-master-eq');
  if (masterMount) knobs.masterEq = createDspKnob(masterMount, {
    min: 0, max: 100, step: 1, value: 50, resetValue: 50, labelMin: '0', labelMax: '100', size: 92,
    onChange: (v) => {
      const vol = Math.round(v);
      deviceVolume = vol;
      const mvEl = $('value-master-eq'); if (mvEl) mvEl.textContent = String(vol);
      TarampsDeviceVolume.set(vol).catch(() => {});
    },
  });
  syncDeviceVolumeFromTablet();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncDeviceVolumeFromTablet(); });
  window.addEventListener('focus', syncDeviceVolumeFromTablet);

  function isRealDspConnected() {
    return !!(client && client.connected && client.transport && !client.transport.isMock);
  }
  function applySimAudioFxNow() {
    // Si hay un DSP Taramps físico conectado por BLE, el DSP real hace el corte y apagamos el EQ de la tablet.
    // En cualquier otro caso (Modo Simulador O sin conectar), ecualizamos SIEMPRE el audio de la tablet.
    if (isRealDspConnected()) {
      if (TarampsAudioFx._enabled) TarampsAudioFx.setEnabled(false);
      return;
    }
    if (!TarampsAudioFx._enabled) {
      TarampsAudioFx.setEnabled(true);
    }
    const bands = [];
    for (let b = 0; b < 15; b++) {
      const sl = $('slider-eq15-b' + b);
      const slVal = sl ? parseFloat(sl.value) : 0;
      const v = (client && client.state.eq15[b] != null) ? client.state.eq15[b] : slVal;
      bands.push(Number.isNaN(v) ? 0 : v);
    }
    TarampsAudioFx.setBands(bands);
    const subVal = knobs.subEq ? knobs.subEq.getValue() : 0;
    const subMuted = client ? !!client.state.channelsMute[0] : !!subMutedLocal;
    TarampsAudioFx.setSubLevel(subMuted ? -15 : subVal);
  }

  const subMount = $('knob-sub-eq');
  if (subMount) knobs.subEq = createDspKnob(subMount, {
    min: -15, max: 15, step: 0.1, value: 0, resetValue: 0, labelMin: '-15', labelMax: '+15', size: 92,
    onChange: (v) => {
      const val = clamp(Math.round(v * 10) / 10, -15, 15);
      const svEl = $('value-sub-eq');
      if (svEl) svEl.textContent = (val > 0 ? '+' : '') + fmt1(val);
      if (client) {
        client.state.channelsVolume[0] = val;
        client.debounce('knob:sub', 120, () => client.setChannelVolume(0, val).catch((e) => logLine('ERR', e.message)));
      }
      applySimAudioFxNow();
    },
  });
  let prevDeviceVol = null;
  let subMutedLocal = false;

  const btnSubMute = $('btn-sub-mute');
  if (btnSubMute) btnSubMute.addEventListener('click', () => {
    subMutedLocal = client ? !client.state.channelsMute[0] : !subMutedLocal;
    btnSubMute.classList.toggle('on', subMutedLocal);
    setToggleBtn('btn-mute-ch1', subMutedLocal, 'MUTE', 'MUTE');
    const subWrap = $('knob-sub-eq');
    if (subWrap) subWrap.classList.toggle('knob-muted', subMutedLocal);
    if (client) {
      client.state.channelsMute[0] = subMutedLocal;
      client.setChannelMute(0, subMutedLocal).catch((e) => logLine('ERR', e.message));
    }
    applySimAudioFxNow();
  });

  const btnMasterMute = $('btn-master-mute');
  if (btnMasterMute) btnMasterMute.addEventListener('click', async () => {
    masterMuted = !masterMuted;
    btnMasterMute.classList.toggle('on', masterMuted);
    const mWrap = $('knob-master-eq');
    if (mWrap) mWrap.classList.toggle('knob-muted', masterMuted);

    // 1) Silenciar / restaurar volumen real de la tablet (0..100)
    if (masterMuted) {
      prevDeviceVol = deviceVolume != null ? deviceVolume : (knobs.masterEq ? knobs.masterEq.getValue() : 50);
      deviceVolume = 0;
      if (knobs.masterEq) knobs.masterEq.setValue(0, true);
      if ($('value-master-eq')) $('value-master-eq').textContent = '0';
      await TarampsDeviceVolume.set(0).catch(() => {});
    } else {
      const restoreVol = (prevDeviceVol != null && prevDeviceVol > 0) ? prevDeviceVol : 50;
      deviceVolume = restoreVol;
      if (knobs.masterEq) knobs.masterEq.setValue(restoreVol, true);
      if ($('value-master-eq')) $('value-master-eq').textContent = String(Math.round(restoreVol));
      await TarampsDeviceVolume.set(restoreVol).catch(() => {});
    }

    // 2) También silenciar / restaurar Master del DSP si está conectado
    if (!client) return;
    try {
      if (masterMuted) { prevMaster = client.state.master; await client.setMaster(-80); }
      else { await client.setMaster(prevMaster == null ? -10 : prevMaster); }
    } catch (e) { logLine('ERR', e.message); }
  });
  bindSlider('slider-master', (v) => client.setMaster(v));
  for (let ch = 0; ch < 4; ch++) {
    const n = ch + 1;
    bindSlider('slider-vol-ch' + n, (v) => client.setChannelVolume(ch, v));
    const muteBtn = $('btn-mute-ch' + n);
    if (muteBtn) muteBtn.addEventListener('click', () => {
      const next = client ? !client.state.channelsMute[ch] : !muteBtn.classList.contains('on');
      setToggleBtn('btn-mute-ch' + n, next, 'MUTE', 'MUTE');
      if (ch === 0 && $('btn-sub-mute')) $('btn-sub-mute').classList.toggle('on', next);
      if (client) client.setChannelMute(ch, next).catch((e) => logLine('ERR', e.message));
    });
    const ph = $('sel-phase-ch' + n);
    if (ph) ph.addEventListener('change', () => { if (client) client.setChannelPhase(ch, ph.value).catch((e) => logLine('ERR', e.message)); });
    const rt = $('sel-routing-ch' + n);
    if (rt) rt.addEventListener('change', () => { if (client) client.setChannelRouting(ch, rt.value).catch((e) => logLine('ERR', e.message)); });
  }
  const btnAudio = $('btn-audio-classic');
  if (btnAudio) btnAudio.addEventListener('click', () => {
    if (!client || !client.connected) {
      // Si está desconectado, abrir directo la página de Configuración para conectar
      if (connDrawer) connDrawer.classList.remove('hidden');
      return;
    }
    localBtEnabled = !localBtEnabled;
    client.state.audioClassic = localBtEnabled;
    updateHeaderStateChips();
    if ($('oled-audio-classic')) $('oled-audio-classic').textContent = localBtEnabled ? 'ON' : 'OFF';
    client.setAudioClassic(localBtEnabled).catch((e) => {
      currentConnState = 'err';
      updateHeaderStateChips();
      logLine('ERR', e.message);
    });
  });
  const btnRemote = $('btn-remote-out');
  if (btnRemote) btnRemote.addEventListener('click', () => {
    localRemEnabled = client && client.state.remoteOut != null ? !client.state.remoteOut : !localRemEnabled;
    if (client) client.state.remoteOut = localRemEnabled;
    updateHeaderStateChips();
    if ($('oled-remote')) $('oled-remote').textContent = localRemEnabled ? 'ON' : 'OFF';
    if (client && client.connected) {
      client.setRemoteOut(localRemEnabled).catch((e) => {
        currentConnState = 'err';
        updateHeaderStateChips();
        logLine('ERR', e.message);
      });
    }
  });

  /* ---------- EQ dual 7 / 15 ---------- */
  function setEqMode(mode) {
    eqMode = mode;
    const p7 = $('eq7-panel'), p15 = $('eq15-panel');
    if (p7) p7.classList.toggle('hidden', mode !== '7');
    if (p15) p15.classList.toggle('hidden', mode !== '15');
    const b7 = $('btn-eq-mode-7'), b15 = $('btn-eq-mode-15');
    if (b7) b7.classList.toggle('active', mode === '7');
    if (b15) b15.classList.toggle('active', mode === '15');
    refreshUI(); // cambiar de vista NO escribe al DSP
  }
  const b7 = $('btn-eq-mode-7'), b15 = $('btn-eq-mode-15');
  if (b7) b7.addEventListener('click', () => setEqMode('7'));
  if (b15) b15.addEventListener('click', () => setEqMode('15'));
  setEqMode('7');

  for (let g = 0; g < 7; g++) {
    const mount = $('eq7-knob-b' + g);
    if (!mount) continue;
    knobs['eq7-' + g] = createDspKnob(mount, {
      min: -12, max: 12, step: 0.1, value: 0, resetValue: 0, labelMin: '-12', labelMax: '+12', size: 72,
      onChange: (v) => {
        const val = clampEqDb(v);
        const pv = $('eq7-v' + g);
        if (pv) pv.textContent = (val > 0 ? '+' : '') + fmt1(val);
        EQ7_GROUPS[g].forEach((b) => {
          const sl = $('slider-eq15-b' + b);
          if (sl) { sl.value = String(val); paintRange(sl); }
          if (client) client.state.eq15[b] = val;
        });
        applySimAudioFxNow();
        if (!client) return;
        client.debounce('eq7:' + g, 120, () => Promise.all(EQ7_GROUPS[g].map((b) => client.setEq15Band(b, val))).catch((e) => logLine('ERR', e.message)));
      },
    });
  }
  for (let b = 0; b < 15; b++) {
    const el15 = $('slider-eq15-b' + b);
    if (el15) {
      el15.addEventListener('input', () => {
        const val = clampEqDb(parseFloat(el15.value) || 0);
        if (client) client.state.eq15[b] = val;
        // Actualizar también la lectura de su grupo en 7 bandas
        for (let g = 0; g < 7; g++) {
          if (EQ7_GROUPS[g].includes(b)) {
            const avg = EQ7_GROUPS[g].reduce((acc, idx) => acc + (parseFloat(($('slider-eq15-b' + idx) || {}).value) || 0), 0) / EQ7_GROUPS[g].length;
            if (knobs['eq7-' + g] && !knobs['eq7-' + g].isDragging) knobs['eq7-' + g].setValue(avg, true);
            const pv = $('eq7-v' + g); if (pv) pv.textContent = (avg > 0 ? '+' : '') + fmt1(avg);
          }
        }
        applySimAudioFxNow();
      });
    }
    bindSlider('slider-eq15-b' + b, (v) => client.setEq15Band(b, v));
  }
  function applyEqPresetUI(presetId) {
    const curve = EQ_PRESET_CURVES[presetId];
    if (!curve) return;
    for (let b = 0; b < 15; b++) {
      const sl = $('slider-eq15-b' + b);
      if (sl) { sl.value = String(curve[b]); paintRange(sl); syncSliderReadout(sl); }
      if (client) client.state.eq15[b] = curve[b];
    }
    for (let g = 0; g < 7; g++) {
      const avg = Math.round((EQ7_GROUPS[g].reduce((a, b) => a + curve[b], 0) / EQ7_GROUPS[g].length) * 10) / 10;
      if (knobs['eq7-' + g]) knobs['eq7-' + g].setValue(avg, true);
      const pv = $('eq7-v' + g); if (pv) pv.textContent = (avg > 0 ? '+' : '') + fmt1(avg);
    }
    applySimAudioFxNow();
    drawAllGraphs();
  }
  const presetSel = $('sel-preset-eq');
  if (presetSel) presetSel.addEventListener('change', async () => {
    const id = parseInt(presetSel.value, 10);
    applyEqPresetUI(id);
    if (!client) return;
    try {
      await client.setPresetEq(id);
      const curve = EQ_PRESET_CURVES[id];
      if (curve && id !== 255) {
        for (let b = 0; b < 15; b++) await client.setEq15Band(b, curve[b]);
      }
    } catch (e) { logLine('ERR', e.message); }
  });

  /* EQ entrada / salida */
  bindSlider('slider-eq-in-gain', (v) => client.setEqEntradaGain(v));
  bindNumber('num-eq-in-freq', 'change', (v) => client.setEqEntradaFreq(v));
  bindSlider('slider-eq-in-q', (v) => client.setEqEntradaQ(v));
  const eqOutSel = $('sel-eq-out-ch');
  if (eqOutSel) eqOutSel.addEventListener('change', async () => {
    activeEqOutChannel = parseInt(eqOutSel.value, 10) || 0;
    if (client && client.loggedIn) await client.refreshEqSaida(activeEqOutChannel);
    refreshUI();
  });
  bindNumber('num-eq-out-freq', 'change', (v) => client.setEqSaidaFreq(activeEqOutChannel, v));
  bindSlider('slider-eq-out-gain', (v) => client.setEqSaidaGain(activeEqOutChannel, v));
  bindSlider('slider-eq-out-q', (v) => client.setEqSaidaQ(activeEqOutChannel, v));

  /* ---------- Estado local por canal (conserva valores al cambiar CH1..CH4 sin DSP) ---------- */
  const localCh = {
    hpf: [80, 80, 80, 80],
    lpf: [4000, 4000, 4000, 4000],
    delay: [0, 0, 0, 0],
    limThr: [-3, -3, -3, -3],
    limAtk: [10, 10, 10, 10],
    limRel: [100, 100, 100, 100],
  };
  function syncChannelControlsFromLocal(ch) {
    const hpf = (client && client.state.channelHpfFrequency[ch] != null) ? client.state.channelHpfFrequency[ch] : localCh.hpf[ch];
    const lpf = (client && client.state.channelLpfFrequency[ch] != null) ? client.state.channelLpfFrequency[ch] : localCh.lpf[ch];
    const del = (client && client.state.channelsAlinhamento[ch] != null) ? client.state.channelsAlinhamento[ch] : localCh.delay[ch];
    const thr = (client && client.state.channelLimiterThreshold[ch] != null) ? client.state.channelLimiterThreshold[ch] : localCh.limThr[ch];
    const atk = (client && client.state.channelLimiterAttack[ch] != null) ? client.state.channelLimiterAttack[ch] : localCh.limAtk[ch];
    const rel = (client && client.state.channelLimiterRelease[ch] != null) ? client.state.channelLimiterRelease[ch] : localCh.limRel[ch];
    if ($('num-hpf-freq')) $('num-hpf-freq').value = hpf;
    if ($('slider-hpf-freq')) { $('slider-hpf-freq').value = String(freqToPos(hpf)); paintRange($('slider-hpf-freq')); }
    if ($('num-lpf-freq')) $('num-lpf-freq').value = lpf;
    if ($('slider-lpf-freq')) { $('slider-lpf-freq').value = String(freqToPos(lpf)); paintRange($('slider-lpf-freq')); }
    if ($('slider-delay')) { $('slider-delay').value = String(del); paintRange($('slider-delay')); syncSliderReadout($('slider-delay')); }
    if ($('num-delay-cm')) $('num-delay-cm').value = Math.round(del * 34.3);
    if ($('slider-limiter-threshold')) { $('slider-limiter-threshold').value = String(thr); paintRange($('slider-limiter-threshold')); syncSliderReadout($('slider-limiter-threshold')); }
    if ($('slider-limiter-attack')) { $('slider-limiter-attack').value = String(atk); paintRange($('slider-limiter-attack')); syncSliderReadout($('slider-limiter-attack')); }
    if ($('num-limiter-release')) $('num-limiter-release').value = rel;
  }

  /* ---------- Crossover / Delay / Limiter ---------- */
  document.querySelectorAll('[data-xch]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      activeXChannel = parseInt(btn.dataset.xch, 10) || 0;
      document.querySelectorAll('[data-xch]').forEach((b) => b.classList.toggle('active', parseInt(b.dataset.xch, 10) === activeXChannel));
      if (client && client.loggedIn) await client.refreshCrossover(activeXChannel);
      refreshUI();
      syncChannelControlsFromLocal(activeXChannel);
      requestAnimationFrame(() => { if (typeof drawAllGraphs === 'function') drawAllGraphs(); });
    });
  });
  /* Escala logaritmica 10 Hz .. 22000 Hz (slider 0..1000) para precision en bajos */
  const LOG_MIN = Math.log10(10), LOG_MAX = Math.log10(22000);
  const posToFreq = (pos) => clampFreq(Math.round(Math.pow(10, LOG_MIN + (clamp(pos, 0, 1000) / 1000) * (LOG_MAX - LOG_MIN))));
  const freqToPos = (hz) => Math.round(((Math.log10(clampFreq(hz)) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 1000);

  function bindFreqPair(sliderId, numId, fn) {
    const s = $(sliderId), nu = $(numId);
    if (s && nu) { s.value = String(freqToPos(parseFloat(nu.value) || 80)); paintRange(s); }
    if (s) s.addEventListener('input', () => {
      const v = posToFreq(parseFloat(s.value));
      paintRange(s);
      if (nu) nu.value = v;
      drawAllGraphs();
      if (!client) return;
      client.debounce('freq:' + sliderId, 180, () => { Promise.resolve(fn(v)).catch((e) => logLine('ERR', e.message)); });
    });
    if (nu) nu.addEventListener('change', () => {
      const v = clampFreq(parseFloat(nu.value));
      nu.value = v;
      if (s) { s.value = String(freqToPos(v)); paintRange(s); }
      drawAllGraphs();
      if (!client) return;
      Promise.resolve(fn(v)).catch((e) => logLine('ERR', e.message));
    });
  }
  bindFreqPair('slider-hpf-freq', 'num-hpf-freq', (v) => client.setHpfFreq(activeXChannel, v));
  bindFreqPair('slider-lpf-freq', 'num-lpf-freq', (v) => client.setLpfFreq(activeXChannel, v));
  const hf = $('sel-hpf-filter');
  if (hf) hf.addEventListener('change', () => { if (client) client.setHpfFilter(activeXChannel, parseInt(hf.value, 10)).catch((e) => logLine('ERR', e.message)); });
  const lf = $('sel-lpf-filter');
  if (lf) lf.addEventListener('change', () => { if (client) client.setLpfFilter(activeXChannel, parseInt(lf.value, 10)).catch((e) => logLine('ERR', e.message)); });
  bindSlider('slider-delay', (v) => client.setDelay(activeXChannel, v));
  const limAuto = $('sel-limiter-auto');
  if (limAuto) limAuto.addEventListener('change', () => { if (client) client.setLimiterAuto(activeXChannel, limAuto.value === '1').catch((e) => logLine('ERR', e.message)); });
  bindSlider('slider-limiter-threshold', (v) => client.setLimiterThreshold(activeXChannel, v));
  bindSlider('slider-limiter-attack', (v) => client.setLimiterAttack(activeXChannel, v));
  bindNumber('num-limiter-release', 'change', (v) => client.setLimiterRelease(activeXChannel, v));

  /* Generador / sweep */
  bindSlider('slider-gen-gain', (v) => client.setGeradorGain(v));
  bindNumber('num-gen-freq', 'change', (v) => client.setGeradorFreq(v));
  const gon = $('sw-gen-on');
  if (gon) gon.addEventListener('change', () => { if (client) client.setGeradorOn(gon.checked).catch((e) => logLine('ERR', e.message)); });
  bindNumber('num-sweep-freq-i', 'change', (v) => client.setSweepFreqI(v));
  bindNumber('num-sweep-freq-f', 'change', (v) => client.setSweepFreqF(v));
  bindSlider('slider-sweep-gain', (v) => client.setSweepGain(v));
  bindNumber('num-sweep-velocity', 'change', (v) => client.setSweepVelocity(v));

  /* ---------- Memorias y consola ---------- */
  for (let slot = 0; slot < 3; slot++) {
    const n = slot + 1;
    const bl = $('btn-mem-load-' + n), bs = $('btn-mem-save-' + n), bn = $('btn-mem-setname-' + n);
    if (bl) bl.addEventListener('click', async () => { if (!client) return; try { await client.loadMemory(slot); logLine('ERR', 'Memoria ' + n + ' cargada'); } catch (e) { logLine('ERR', e.message); } });
    if (bs) bs.addEventListener('click', async () => { if (!client) return; try { await client.saveMemory(slot); logLine('ERR', 'Guardado en memoria ' + n); } catch (e) { logLine('ERR', e.message); } });
    if (bn) bn.addEventListener('click', async () => {
      if (!client) return;
      const inp = $('mem-input-' + n);
      try { await client.setMemoriaName(slot, inp ? inp.value : ''); } catch (e) { logLine('ERR', e.message); }
    });
  }
  const btnFactory = $('btn-factory-reset');
  if (btnFactory) btnFactory.addEventListener('click', async () => {
    if (!client) return;
    if (!window.confirm('¿Reset de fabrica del DSP (codigo 242)? Esto restaura ajustes, nombre, memorias y contrasena.')) return;
    try { await client.factoryReset(); } catch (e) { logLine('ERR', e.message); }
  });
  /* Seguridad / dispositivo / presets del telefono / player */
  const bindClick = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', async () => { try { await fn(); } catch (e) { logLine('ERR', e.message); } }); };
  bindClick('btn-set-product-name', async () => { if (client) await client.setProductName(($('input-product-name') || {}).value || ''); });
  bindClick('btn-change-password', async () => {
    if (!client) return;
    const cur = ($('input-pwd-current') || {}).value || '', nw = ($('input-pwd-new') || {}).value || '', cf = ($('input-pwd-confirm') || {}).value || '';
    if (nw.trim().toUpperCase() !== cf.trim().toUpperCase()) throw new Error('Las claves nuevas no coinciden');
    await client.changePassword(cur, nw);
    logLine('ERR', 'Clave cambiada (001)');
  });
  bindClick('btn-remove-password', async () => { if (client) await client.removePassword(); });
  const voltCal = $('num-volt-cal');
  if (voltCal) voltCal.addEventListener('change', () => { if (client) { const v = parseFloat(voltCal.value); client.state.voltCalibration = !Number.isNaN(v) && v > 0 ? v : 1; } });
  bindClick('btn-preset-export', () => {
    if (!client) return;
    const blob = new Blob([JSON.stringify({ app: 'taramps-dspanel', state: client.state }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'preset_taramps.json'; a.click();
    URL.revokeObjectURL(a.href);
  });
  const presetImport = $('input-preset-import');
  if (presetImport) presetImport.addEventListener('change', async () => {
    if (!client || !presetImport.files || !presetImport.files[0]) return;
    try {
      const data = JSON.parse(await presetImport.files[0].text());
      await client.applySnapshot(data.state || data);
      refreshUI();
    } catch (e) { logLine('ERR', e.message); }
  });
  bindClick('btn-reset-audio', async () => {
    if (!client) return;
    if (!window.confirm('¿Restaurar ajustes de audio a valores por defecto (sin tocar clave/nombre/memorias)?')) return;
    const d = mockDefaults();
    delete d.password; delete d.productInfo; delete d.productName; delete d.memoriaNames;
    delete d.voltimetro; delete d.clipEntrada; delete d.channelsClip;
    await client.applySnapshot(d);
    refreshUI();
  });
  const audioFile = $('input-audio-file'), audioPlayer = $('audio-player');
  if (audioFile && audioPlayer) audioFile.addEventListener('change', () => {
    if (audioFile.files && audioFile.files[0]) { audioPlayer.src = URL.createObjectURL(audioFile.files[0]); audioPlayer.play().catch(() => {}); }
  });
  bindClick('btn-radio-play', () => {
    const url = (($('input-radio-url') || {}).value || '').trim();
    if (audioPlayer && url) { audioPlayer.src = url; audioPlayer.play().catch(() => {}); }
  });

  const btnClear = $('btn-console-clear');
  if (btnClear) btnClear.addEventListener('click', () => { const el = $('console-log'); if (el) el.textContent = ''; });

  /* Guardar en localCh cada vez que el usuario mueve sliders/numeros */
  if ($('slider-delay')) $('slider-delay').addEventListener('input', () => {
    const v = clampDelay(parseFloat($('slider-delay').value) || 0);
    localCh.delay[activeXChannel] = v;
    if ($('num-delay-cm') && document.activeElement !== $('num-delay-cm')) $('num-delay-cm').value = Math.round(v * 34.3);
  });
  if ($('slider-hpf-freq')) $('slider-hpf-freq').addEventListener('input', () => { localCh.hpf[activeXChannel] = posToFreq(parseFloat($('slider-hpf-freq').value)); });
  if ($('num-hpf-freq')) $('num-hpf-freq').addEventListener('change', () => { localCh.hpf[activeXChannel] = clampFreq(parseFloat($('num-hpf-freq').value)); });
  if ($('slider-lpf-freq')) $('slider-lpf-freq').addEventListener('input', () => { localCh.lpf[activeXChannel] = posToFreq(parseFloat($('slider-lpf-freq').value)); });
  if ($('num-lpf-freq')) $('num-lpf-freq').addEventListener('change', () => { localCh.lpf[activeXChannel] = clampFreq(parseFloat($('num-lpf-freq').value)); });
  if ($('slider-limiter-threshold')) $('slider-limiter-threshold').addEventListener('input', () => { localCh.limThr[activeXChannel] = parseFloat($('slider-limiter-threshold').value) || -3; });
  if ($('slider-limiter-attack')) $('slider-limiter-attack').addEventListener('input', () => { localCh.limAtk[activeXChannel] = parseFloat($('slider-limiter-attack').value) || 10; });
  if ($('num-limiter-release')) $('num-limiter-release').addEventListener('change', () => { localCh.limRel[activeXChannel] = parseFloat($('num-limiter-release').value) || 100; });

  /* ---------- Motor de Graficas HD (HiDPI Retina para Tablet) ---------- */
  function setupCanvas(id) {
    const c = $(id);
    if (!c || c.clientWidth === 0 || c.clientHeight === 0) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const w = c.clientWidth, h = c.clientHeight;
    const rw = Math.round(w * dpr), rh = Math.round(h * dpr);
    if (c.width !== rw || c.height !== rh) { c.width = rw; c.height = rh; }
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { c, ctx, w, h };
  }
  function fmtHz(hz) { return hz >= 1000 ? (hz / 1000).toFixed(hz >= 10000 ? 0 : 1) + ' kHz' : hz + ' Hz'; }

  function drawCrossoverGraph() {
    const g = setupCanvas('canvas-xover'); if (!g) return;
    const { ctx, w, h } = g;
    ctx.clearRect(0, 0, w, h);
    const padL = 12, padR = 12, padT = 24, padB = 22;
    const gw = w - padL - padR, gh = h - padT - padB;
    const hpf = clampFreq(parseFloat(($('num-hpf-freq') || {}).value) || localCh.hpf[activeXChannel]);
    const lpf = clampFreq(parseFloat(($('num-lpf-freq') || {}).value) || localCh.lpf[activeXChannel]);
    const fToX = (hz) => padL + ((Math.log10(clampFreq(hz)) - LOG_MIN) / (LOG_MAX - LOG_MIN)) * gw;

    // Rejilla vertical + etiquetas de frecuencia
    ctx.font = '10px monospace'; ctx.textAlign = 'center';
    [[20,'20'],[50,'50'],[100,'100'],[250,'250'],[1000,'1K'],[4000,'4K'],[16000,'16K']].forEach(([hz, lbl]) => {
      const x = fToX(hz);
      ctx.strokeStyle = 'rgba(148,163,184,0.14)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + gh); ctx.stroke();
      ctx.fillStyle = '#64748b'; ctx.fillText(lbl, x, h - 6);
    });
    // Rejilla horizontal
    [0, 0.5, 1].forEach((r) => {
      const y = padT + r * gh;
      ctx.strokeStyle = 'rgba(148,163,184,0.12)';
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + gw, y); ctx.stroke();
    });

    // Curva de respuesta con degradado y glow
    const grad = ctx.createLinearGradient(0, padT, 0, padT + gh);
    grad.addColorStop(0, 'rgba(56,189,248,0.38)');
    grad.addColorStop(1, 'rgba(56,189,248,0.02)');
    ctx.beginPath();
    for (let i = 0; i <= gw; i += 2) {
      const hz = Math.pow(10, LOG_MIN + (i / gw) * (LOG_MAX - LOG_MIN));
      let db = 0;
      if (hz < hpf) db -= 24 * Math.log2(hpf / hz);
      if (hz > lpf) db -= 24 * Math.log2(hz / lpf);
      db = clamp(db, -36, 0);
      const x = padL + i, y = padT + (-db / 36) * gh;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.save();
    ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2.5;
    ctx.shadowColor = 'rgba(56,189,248,0.75)'; ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.restore();
    ctx.lineTo(padL + gw, padT + gh); ctx.lineTo(padL, padT + gh); ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();

    // Lineas verticales y etiquetas exactas de HPF y LPF
    const xHpf = fToX(hpf), xLpf = fToX(lpf);
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(xHpf, padT); ctx.lineTo(xHpf, padT + gh); ctx.stroke();
    ctx.strokeStyle = '#10b981';
    ctx.beginPath(); ctx.moveTo(xLpf, padT); ctx.lineTo(xLpf, padT + gh); ctx.stroke();
    ctx.setLineDash([]);

    // Badges superiores con los numeros exactos
    ctx.font = 'bold 11px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#fbbf24';
    ctx.fillText('HPF: ' + fmtHz(hpf), padL + 4, 15);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#34d399';
    ctx.fillText('LPF: ' + fmtHz(lpf), w - padR - 4, 15);
  }

  function drawDelayGraph() {
    const g = setupCanvas('canvas-delay'); if (!g) return;
    const { ctx, w, h } = g;
    ctx.clearRect(0, 0, w, h);
    const padL = 44, padR = 112, padT = 10, padB = 10;
    const barMaxW = Math.max(40, w - padL - padR);
    const rowH = (h - padT - padB) / 4;

    for (let i = 0; i < 4; i++) {
      const val = (client && client.state.channelsAlinhamento[i] != null)
        ? client.state.channelsAlinhamento[i]
        : localCh.delay[i];
      const cy = padT + i * rowH + rowH / 2;
      const isAct = i === activeXChannel;

      // Etiqueta CH
      ctx.font = isAct ? 'bold 11px monospace' : '11px monospace';
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = isAct ? '#c4b5fd' : '#64748b';
      ctx.fillText('CH' + (i + 1), 10, cy);

      // Pista de fondo
      ctx.fillStyle = '#111b29';
      ctx.beginPath(); ctx.roundRect(padL, cy - 6, barMaxW, 12, 6); ctx.fill();

      // Barra de progreso
      const bw = Math.max(val > 0 ? 8 : 0, (clamp(val, 0, 275) / 275) * barMaxW);
      if (bw > 0) {
        const grd = ctx.createLinearGradient(padL, 0, padL + bw, 0);
        grd.addColorStop(0, isAct ? '#7c3aed' : '#1e3a5f');
        grd.addColorStop(1, isAct ? '#c084fc' : '#38bdf8');
        ctx.fillStyle = grd;
        ctx.beginPath(); ctx.roundRect(padL, cy - 6, bw, 12, 6); ctx.fill();
      }

      // Lectura exacta ms + cm a la derecha
      ctx.textAlign = 'right';
      ctx.fillStyle = isAct ? '#f8fafc' : '#94a3b8';
      ctx.fillText(val.toFixed(1) + 'ms · ' + Math.round(val * 34.3) + 'cm', w - 10, cy);
    }
  }

  function drawLimiterGraph() {
    const g = setupCanvas('canvas-limiter'); if (!g) return;
    const { ctx, w, h } = g;
    ctx.clearRect(0, 0, w, h);
    const padL = 34, padR = 16, padT = 18, padB = 20;
    const gw = w - padL - padR, gh = h - padT - padB;
    const thr = parseFloat(($('slider-limiter-threshold') || {}).value);
    const thrVal = Number.isNaN(thr) ? localCh.limThr[activeXChannel] : thr;
    const normThr = clamp((thrVal + 45) / 60, 0.06, 0.94);
    const kx = padL + normThr * gw, ky = padT + (1 - normThr) * gh;

    // Rejilla suave
    ctx.strokeStyle = 'rgba(148,163,184,0.12)'; ctx.lineWidth = 1;
    [0, 0.25, 0.5, 0.75, 1].forEach((r) => {
      ctx.beginPath(); ctx.moveTo(padL, padT + r * gh); ctx.lineTo(padL + gw, padT + r * gh); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(padL + r * gw, padT); ctx.lineTo(padL + r * gw, padT + gh); ctx.stroke();
    });

    // Linea diagonal 1:1 de referencia
    ctx.setLineDash([4, 4]); ctx.strokeStyle = '#334155';
    ctx.beginPath(); ctx.moveTo(padL, padT + gh); ctx.lineTo(padL + gw, padT); ctx.stroke();
    ctx.setLineDash([]);

    // Zona limitada sombreada
    ctx.fillStyle = 'rgba(244,63,94,0.14)';
    ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(padL + gw, padT); ctx.lineTo(padL + gw, ky); ctx.closePath(); ctx.fill();

    // Curva del Limiter con glow
    ctx.save();
    ctx.strokeStyle = '#f43f5e'; ctx.lineWidth = 2.8;
    ctx.shadowColor = 'rgba(244,63,94,0.75)'; ctx.shadowBlur = 8;
    ctx.beginPath(); ctx.moveTo(padL, padT + gh); ctx.lineTo(kx, ky); ctx.lineTo(padL + gw, ky); ctx.stroke();
    ctx.restore();

    // Punto de Threshold
    ctx.fillStyle = '#fff'; ctx.strokeStyle = '#f43f5e'; ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.arc(kx, ky, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

    // Etiquetas
    ctx.font = 'bold 11px monospace'; ctx.fillStyle = '#fda4af'; ctx.textAlign = 'left';
    ctx.fillText('THR: ' + fmt1(thrVal), padL + 6, 13);
    ctx.font = '10px monospace'; ctx.fillStyle = '#64748b';
    ctx.fillText('IN', w - padR - 14, h - 5);
    ctx.fillText('OUT', 6, padT + 8);
  }

  function drawAllGraphs() { drawCrossoverGraph(); drawDelayGraph(); drawLimiterGraph(); }
  window.addEventListener('resize', drawAllGraphs);
  document.querySelectorAll('input[type="range"], input[type="number"], select').forEach((el) => el.addEventListener('input', drawAllGraphs));

  /* ---------- ATT (-20), Candado (Solo Conduccion), Modo Noche ---------- */
  let attOn = false, attPrevVol = 50;
  const btnAtt = $('btn-att');
  if (btnAtt) btnAtt.addEventListener('click', () => {
    attOn = !attOn;
    btnAtt.classList.toggle('on', attOn);
    if (attOn) { attPrevVol = deviceVolume != null ? deviceVolume : 50; const v = Math.max(0, attPrevVol - 25); if (knobs.masterEq) knobs.masterEq.setValue(v); }
    else { if (knobs.masterEq) knobs.masterEq.setValue(attPrevVol); }
  });
  const btnLock = $('btn-lock-mode');
  if (btnLock) btnLock.addEventListener('click', () => {
    const locked = document.body.classList.toggle('drive-locked');
    btnLock.classList.toggle('on', locked);
    btnLock.textContent = locked ? 'BLOQ' : 'LIBRE';
  });
  const btnNight = $('btn-night-mode');
  if (btnNight) btnNight.addEventListener('click', () => {
    const night = document.body.classList.toggle('night-mode');
    btnNight.classList.toggle('on', night);
  });

  /* ---------- Calculadora inversa Delay (cm -> ms) ---------- */
  const numDelayCm = $('num-delay-cm');
  if (numDelayCm) numDelayCm.addEventListener('change', () => {
    const cm = Math.max(0, parseFloat(numDelayCm.value) || 0);
    const ms = clampDelay(cm / 34.3);
    const sl = $('slider-delay');
    if (sl) { sl.value = String(ms); paintRange(sl); syncSliderReadout(sl); }
    drawDelayGraph();
    if (client) client.setDelay(activeXChannel, ms).catch((e) => logLine('ERR', e.message));
  });

  /* ---------- Botones de ajuste fino (- / +) ---------- */
  document.querySelectorAll('[data-step-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.stepTarget);
      if (!target) return;
      const delta = parseFloat(btn.dataset.stepDelta) || 0;
      target.value = String(Math.round(((parseFloat(target.value) || 0) + delta) * 100) / 100);
      target.dispatchEvent(new Event('change', { bubbles: true }));
      target.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  /* ---------- Link de canales (CH1+CH2 / CH3+CH4) ---------- */
  const chkLink12 = $('chk-link-12'), chkLink34 = $('chk-link-34');
  [0, 1, 2, 3].forEach((ch) => {
    const sl = $('slider-vol-ch' + (ch + 1));
    if (!sl) return;
    sl.addEventListener('input', () => {
      const pair = (ch === 0 && chkLink12 && chkLink12.checked) ? 1 : (ch === 1 && chkLink12 && chkLink12.checked) ? 0
        : (ch === 2 && chkLink34 && chkLink34.checked) ? 3 : (ch === 3 && chkLink34 && chkLink34.checked) ? 2 : -1;
      if (pair >= 0) {
        const pSl = $('slider-vol-ch' + (pair + 1));
        if (pSl) { pSl.value = sl.value; paintRange(pSl); syncSliderReadout(pSl); }
        if (client) client.debounce('linkvol:' + pair, 150, () => client.setChannelVolume(pair, parseFloat(sl.value)).catch(() => {}));
      }
    });
  });

  /* ---------- Presets ilimitados guardados en la tablet (localStorage) ---------- */
  const LOCAL_KEY = 'taramps_tablet_presets_v1';
  function getLocalPresets() { try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || '[]'); } catch (_) { return []; } }
  function renderLocalPresets() {
    const list = $('local-presets-list'); if (!list) return;
    const arr = getLocalPresets();
    list.innerHTML = arr.length ? '' : '<span class="muted-note">Sin presets guardados en la tablet.</span>';
    arr.forEach((p, idx) => {
      const row = document.createElement('div'); row.className = 'local-preset-item';
      row.innerHTML = `<span>${p.name}</span><div class="mem-actions"><button type="button" class="btn btn-primary" data-lp-load="${idx}">Aplicar</button><button type="button" class="btn btn-danger" data-lp-del="${idx}">X</button></div>`;
      list.appendChild(row);
    });
    list.querySelectorAll('[data-lp-load]').forEach((b) => b.addEventListener('click', async () => {
      const p = getLocalPresets()[parseInt(b.dataset.lpLoad, 10)];
      if (p && p.state && client) { await client.applySnapshot(p.state); refreshUI(); drawAllGraphs(); }
    }));
    list.querySelectorAll('[data-lp-del]').forEach((b) => b.addEventListener('click', () => {
      const a = getLocalPresets(); a.splice(parseInt(b.dataset.lpDel, 10), 1);
      localStorage.setItem(LOCAL_KEY, JSON.stringify(a)); renderLocalPresets();
    }));
  }
  const btnSaveLocal = $('btn-save-local-preset');
  if (btnSaveLocal) btnSaveLocal.addEventListener('click', () => {
    const name = (($('input-local-preset-name') || {}).value || '').trim() || ('Preset ' + (getLocalPresets().length + 1));
    const arr = getLocalPresets();
    arr.push({ name, state: client ? JSON.parse(JSON.stringify(client.state)) : mockDefaults() });
    localStorage.setItem(LOCAL_KEY, JSON.stringify(arr));
    if ($('input-local-preset-name')) $('input-local-preset-name').value = '';
    renderLocalPresets();
  });
  renderLocalPresets();

  /* ---------- Wake Lock (pantalla siempre encendida) ---------- */
  if (navigator.wakeLock) { navigator.wakeLock.request('screen').catch(() => {}); }

  /* ---------- Barra Reproductora Nativa (YouTube / YT Music / Spotify) ---------- */
  const TarampsMediaBridge = {
    _plugin() {
      try { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TarampsMedia) || null; } catch (e) { return null; }
    },
    async getState() {
      const p = this._plugin();
      if (!p || !p.getState) return null;
      try { return await p.getState(); } catch (e) { return null; }
    },
    async call(method, args) {
      const p = this._plugin();
      if (p && typeof p[method] === 'function') {
        try { return await p[method](args || {}); } catch (e) { return null; }
      }
      return null;
    },
    async searchSongs(query) {
      // 1) Motor oficial de YouTube vía Plugin Nativo Java (youtubei/v1/search cliente WEB)
      // Entiende título + canal ("el video del amor Thanos"), apodos y errores ortográficos
      let res = await this.call('searchYouTube', { query });
      if (res && Array.isArray(res.items) && res.items.length) return res.items;

      // 2) Respaldo Web API de YouTube (filter=videos para incluir TODOS los canales y videos de YouTube)
      const pipedHosts = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.adminforge.de',
        'https://pipedapi.ducks.party'
      ];
      for (const host of pipedHosts) {
        try {
          const r = await fetch(host + '/search?q=' + encodeURIComponent(query) + '&filter=videos');
          if (r.ok) {
            const data = await r.json();
            const arr = Array.isArray(data && data.items) ? data.items : [];
            const mapped = arr
              .filter((x) => x && x.url && x.url.includes('v='))
              .slice(0, 16)
              .map((x) => {
                const vid = (x.url.split('v=')[1] || '').split('&')[0];
                const thumb = x.thumbnail || ('https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg');
                return {
                  videoId: vid,
                  title: x.title || query,
                  channel: x.uploaderName || 'YouTube',
                  thumb,
                  art: thumb,
                };
              });
            if (mapped.length) return mapped;
          }
        } catch (_) {}
      }
      return [];
    },
    async openInApp(item, target) {
      hapticTick(12);
      const chosenTarget = target || 'yt';
      const vid = (item && item.videoId) ? String(item.videoId).trim() : '';
      const q = (item && (item.searchQuery || ((item.title || '') + ' ' + (item.channel || '')))) ? String(item.searchQuery || ((item.title || '') + ' ' + (item.channel || ''))).trim() : '';
      const p = this._plugin();

      if (p) {
        if (vid && typeof p.playVideoId === 'function') {
          const r = await this.call('playVideoId', { videoId: vid, target: chosenTarget, app: chosenTarget });
          if (r && r.ok) return;
        }
        if (q && typeof p.searchAndPlay === 'function') {
          await this.call('searchAndPlay', { query: q, target: chosenTarget, app: chosenTarget });
          return;
        }
      }

      // Fallback fuera de APK nativo
      const url = chosenTarget === 'ytm'
        ? (vid ? 'https://music.youtube.com/watch?v=' + vid : 'https://music.youtube.com/search?q=' + encodeURIComponent(q))
        : (vid ? 'https://www.youtube.com/watch?v=' + vid : 'https://www.youtube.com/results?search_query=' + encodeURIComponent(q));
      window.location.href = url;
    }
  };

  const SVG_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
  const SVG_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';
  const LOGO_YTM = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#FF0033"/><circle cx="12" cy="12" r="5.3" fill="none" stroke="#fff" stroke-width="1.5"/><polygon points="10.4,9.3 15.1,12 10.4,14.7" fill="#fff"/></svg>';
  const LOGO_YT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#FF0000" d="M21.58 7.19a2.51 2.51 0 0 0-1.77-1.77C18.25 5 12 5 12 5s-6.25 0-7.81.42a2.51 2.51 0 0 0-1.77 1.77C2 8.75 2 12 2 12s0 3.25.42 4.81a2.51 2.51 0 0 0 1.77 1.77C5.75 19 12 19 12 19s6.25 0 7.81-.42a2.51 2.51 0 0 0 1.77-1.77C22 15.25 22 12 22 12s0-3.25-.42-4.81z"/><polygon points="10,15 15.2,12 10,9" fill="#fff"/></svg>';
  const LOGO_USB = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#38bdf8" d="M15 7v4h1v2h-3V5h2l-3-4-3 4h2v8H8v-2.07c.7-.37 1.2-1.08 1.2-1.93 0-1.21-.99-2.2-2.2-2.2S4.8 7.79 4.8 9c0 .85.5 1.56 1.2 1.93V13c0 1.11.89 2 2 2h3v3.05c-.71.37-1.2 1.1-1.2 1.95 0 1.22.99 2.2 2.2 2.2s2.2-.98 2.2-2.2c0-.85-.49-1.58-1.2-1.95V15h3c1.11 0 2-.89 2-2v-2h1V7h-4z"/></svg>';
  const SVG_DOTS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4zm0 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4z"/></svg>';

  function setPlayBtnIcon(isPlaying) {
    const playBtn = $('btn-media-play');
    if (playBtn) {
      playBtn.innerHTML = isPlaying ? SVG_PAUSE : SVG_PLAY;
      playBtn.classList.toggle('is-playing', !!isPlaying);
    }
  }

  let mediaMode = 'ext'; // 'ext' (YouTube/Apps) | 'local' (USB/Tablet)
  let mediaSeeking = false;
  let mediaSeekLockUntil = 0;
  let lastExtQueue = [];
  let ytSearchResults = null; // null = mostrar cola, [] = resultados de búsqueda
  let localTracks = [];
  let localIndex = -1;
  const localAudio = $('local-audio-player');

  function fmtMediaTime(ms) {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  function setMediaMode(mode) {
    mediaMode = mode;
    ytSearchResults = null;
    const bExt = $('btn-mode-ext'), bLoc = $('btn-mode-local');
    const pUsb = $('lbl-pick-usb'), pFil = $('lbl-pick-files');
    const bGo = $('btn-media-search-go'), bClr = $('btn-media-search-clear');
    if (bExt) bExt.classList.toggle('active', mode === 'ext');
    if (bLoc) bLoc.classList.toggle('active', mode === 'local');
    if (pUsb) pUsb.classList.toggle('hidden', mode !== 'local');
    if (pFil) pFil.classList.toggle('hidden', mode !== 'local');
    if (bGo) bGo.classList.toggle('hidden', mode === 'local');
    if (bClr) bClr.classList.add('hidden');
    renderQueueList();
    if (mode === 'local') refreshLocalDock();
    else refreshMediaDock();
  }

  function loadLocalFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|aac|ogg)$/i.test(f.name));
    if (!files.length) return;
    localTracks.forEach((t) => { try { URL.revokeObjectURL(t.url); } catch (_) {} });
    localTracks = files
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f, idx) => ({
        id: String(idx),
        title: f.name.replace(/\.[^/.]+$/, ''),
        artist: (f.webkitRelativePath ? f.webkitRelativePath.split('/')[0] : 'USB / Tablet'),
        url: URL.createObjectURL(f),
      }));
    setMediaMode('local');
    playLocalTrack(0);
  }

  function playLocalTrack(idx) {
    if (!localAudio || !localTracks.length) return;
    localIndex = ((idx % localTracks.length) + localTracks.length) % localTracks.length;
    const tr = localTracks[localIndex];
    localAudio.src = tr.url;
    localAudio.play().catch(() => {});
    refreshLocalDock();
    renderQueueList();
  }

  function refreshLocalDock() {
    if (mediaMode !== 'local') return;
    const titleEl = $('media-title'), artistEl = $('media-artist'), nextUpEl = $('media-next-up');
    const badgeEl = $('media-app-badge'), playBtn = $('btn-media-play');
    const artImg = $('media-art'), artFb = $('media-art-fallback');
    const curEl = $('media-time-cur'), durEl = $('media-time-dur');
    const permBtn = $('btn-media-perm'), switchBtn = $('btn-media-switch');
    if (permBtn) permBtn.classList.add('hidden');
    if (switchBtn) switchBtn.classList.add('hidden');
    const curTr = localTracks[localIndex];
    if (curTr && curTr.art && artImg) {
      artImg.src = curTr.art;
      artImg.classList.remove('hidden');
      if (artFb) artFb.classList.add('hidden');
    } else {
      if (artImg) artImg.classList.add('hidden');
      if (artFb) { artFb.classList.remove('hidden'); artFb.textContent = '♫'; }
      highlightActiveAppIcon('usb');
    }
    if (badgeEl) {
      badgeEl.textContent = (curTr && curTr.videoId) ? 'YT · EQ 15B' : 'USB / LOCAL';
      badgeEl.classList.remove('hidden');
    }

    const tr = localTracks[localIndex];
    if (!tr) {
      if (titleEl) titleEl.textContent = 'Reproductor USB / Tablet';
      if (artistEl) artistEl.textContent = 'Toca ☰ y elige "+ Carpeta USB" o "+ Archivos"';
      if (nextUpEl) nextUpEl.classList.add('hidden');
      setPlayBtnIcon(false);
      return;
    }
    if (titleEl) titleEl.textContent = tr.title;
    if (artistEl) artistEl.textContent = tr.artist + ' (' + (localIndex + 1) + '/' + localTracks.length + ')';
    const nextTr = localTracks[(localIndex + 1) % localTracks.length];
    if (nextUpEl) {
      if (localTracks.length > 1 && nextTr) {
        nextUpEl.textContent = 'Siguiente: ' + nextTr.title;
        nextUpEl.classList.remove('hidden');
      } else {
        nextUpEl.classList.add('hidden');
      }
    }
    if (localAudio) setPlayBtnIcon(!localAudio.paused);
    if (localAudio && !mediaSeeking) {
      const durMs = Math.round((localAudio.duration || 0) * 1000);
      const posMs = Math.round((localAudio.currentTime || 0) * 1000);
      if (durEl) durEl.textContent = fmtMediaTime(durMs);
      if (curEl) curEl.textContent = fmtMediaTime(posMs);
      if (mediaProg) {
        mediaProg.max = String(durMs > 0 ? durMs : 1000);
        mediaProg.value = String(durMs > 0 ? Math.min(posMs, durMs) : 0);
        paintRange(mediaProg);
      }
    }
  }

  function renderQueueList() {
    const listEl = $('media-queue-list');
    if (!listEl) return;
    const q = (($('media-search-input') || {}).value || '').trim().toLowerCase();
    listEl.innerHTML = '';

    // 1. Modo USB / Tablet
    if (mediaMode === 'local') {
      const filtered = localTracks
        .map((t, i) => ({ ...t, idx: i }))
        .filter((t) => !q || t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q));
      if (!filtered.length) {
        listEl.innerHTML = '<div class="media-queue-empty">' + (localTracks.length ? 'Sin resultados para "' + q + '".' : 'Toca "+ Carpeta USB" o "+ Archivos" para cargar música.') + '</div>';
        return;
      }
      filtered.forEach((t) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'queue-item' + (t.idx === localIndex ? ' active' : '');
        row.innerHTML = '<div class="qi-thumb-fb">♫</div><span class="qi-meta"><b class="qi-title"></b><small class="qi-artist"></small></span>';
        row.querySelector('.qi-title').textContent = t.title;
        row.querySelector('.qi-artist').textContent = t.artist;
        row.addEventListener('click', () => playLocalTrack(t.idx));
        listEl.appendChild(row);
      });
      return;
    }

    // 2. Resultados de búsqueda en YouTube (con botón directo "⚡ EQ" para sonar dentro del panel con 15 bandas reales)
    if (Array.isArray(ytSearchResults)) {
      if (!ytSearchResults.length) {
        listEl.innerHTML = '<div class="media-queue-empty">No se encontraron videos. Intenta otro nombre.</div>';
        return;
      }
      const playYoutubeInsidePanelWithEq = async (item) => {
        hapticTick(12);
        if (!item || !item.videoId || !localAudio) {
          await TarampsMediaBridge.openInApp(item, 'yt');
          return;
        }
        if ($('media-title')) $('media-title').textContent = 'Cargando audio EQ: ' + (item.title || '') + '...';
        let streamRes = await TarampsMediaBridge.call('getAudioStream', { videoId: item.videoId });
        let streamUrl = (streamRes && streamRes.url) ? streamRes.url : '';

        // Respaldo JS Piped si no vino del plugin Java
        if (!streamUrl) {
          const hosts = ['https://pipedapi.kavin.rocks', 'https://pipedapi.adminforge.de'];
          for (const h of hosts) {
            try {
              const r = await fetch(h + '/streams/' + item.videoId);
              if (r.ok) {
                const d = await r.json();
                const arr = Array.isArray(d.audioStreams) ? d.audioStreams : [];
                arr.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
                if (arr[0] && arr[0].url) { streamUrl = arr[0].url; break; }
              }
            } catch (_) {}
          }
        }

        if (!streamUrl) {
          // Si YouTube restringe el stream directo de ese video, abrir en la app de YouTube
          await TarampsMediaBridge.openInApp(item, 'yt');
          return;
        }

        // Insertar en el reproductor interno conectado al Web Audio DSP de 15 bandas reales
        TarampsAudioFx._ensureWebAudio();
        applySimAudioFxNow();
        const existingIdx = localTracks.findIndex((t) => t.videoId === item.videoId);
        if (existingIdx >= 0) {
          localTracks[existingIdx].url = streamUrl;
          mediaMode = 'local';
          playLocalTrack(existingIdx);
        } else {
          localTracks.unshift({
            id: 'yt-' + item.videoId,
            videoId: item.videoId,
            title: (streamRes && streamRes.title) || item.title || 'YouTube Audio',
            artist: (streamRes && streamRes.artist) || item.channel || 'YouTube · EQ 15B Activo',
            art: item.thumb || item.art || '',
            url: streamUrl,
          });
          mediaMode = 'local';
          playLocalTrack(0);
        }
        if ($('media-art') && (item.thumb || item.art)) {
          $('media-art').src = item.thumb || item.art;
          $('media-art').classList.remove('hidden');
          if ($('media-art-fallback')) $('media-art-fallback').classList.add('hidden');
        }
        if ($('media-app-badge')) {
          $('media-app-badge').textContent = 'EQ 15B INTERNO';
          $('media-app-badge').classList.remove('hidden');
        }
        const dr = $('media-drawer');
        if (dr) dr.classList.add('hidden');
        const qb = $('btn-media-queue');
        if (qb) qb.classList.remove('active');
      };

      ytSearchResults.forEach((it) => {
        const row = document.createElement('div');
        row.className = 'queue-item queue-search-item';
        const imgUrl = it.thumb || it.art || '';
        row.innerHTML =
          (imgUrl ? '<img class="qi-thumb" alt="" loading="lazy">' : '<div class="qi-thumb-fb">♪</div>') +
          '<span class="qi-meta"><b class="qi-title"></b><small class="qi-artist"></small></span>' +
          '<button type="button" class="qi-more-btn" title="Saltar o Poner a continuación">' + SVG_DOTS + '</button>';
        if (imgUrl) row.querySelector('.qi-thumb').src = imgUrl;
        row.querySelector('.qi-title').textContent = it.title || '';
        row.querySelector('.qi-artist').textContent = it.channel || 'YouTube Music';

        const playNowInYtm = async () => {
          lastDetectedExtTitle = it.title || '';
          forcingUpNextUntil = Date.now() + 3000;
          await TarampsMediaBridge.openInApp(it, 'ytm');
          setTimeout(refreshMediaDock, 900);
        };
        const actions = {
          onPlayNext: () => addToUpNext({ kind: 'ytSearch', title: it.title || 'Canción', artist: it.channel || '', item: it, target: 'ytm' }),
          onPlayNow: playNowInYtm,
        };
        bindLongPressAndDots(row, row.querySelector('.qi-more-btn'), actions);
        row.addEventListener('click', playNowInYtm);
        listEl.appendChild(row);
      });
      return;
    }

    // 3. Cola activa de YouTube Music / Spotify (con miniaturas)
    const filteredExt = (lastExtQueue || []).filter((it) => !q || (it.title || '').toLowerCase().includes(q) || (it.artist || '').toLowerCase().includes(q));
    if (!filteredExt.length) {
      listEl.innerHTML = '<div class="media-queue-empty">Escribe una canción arriba y toca <b>Buscar</b> para ver resultados con miniatura.</div>';
      return;
    }
    filteredExt.forEach((it, idx) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'queue-item' + (it.active ? ' active' : '');
      const thumbHtml = it.art
        ? '<img class="qi-thumb" alt="">'
        : '<div class="qi-thumb-fb">♪</div>';
      row.innerHTML = thumbHtml + '<span class="qi-meta"><b class="qi-title"></b><small class="qi-artist"></small></span>';
      if (it.art) row.querySelector('.qi-thumb').src = it.art;
      row.querySelector('.qi-title').textContent = it.title || ('Pista ' + (idx + 1));
      row.querySelector('.qi-artist').textContent = it.artist || '';
      row.addEventListener('click', async () => {
        await TarampsMediaBridge.call('skipToQueueItem', { id: String(it.id) });
        setTimeout(refreshMediaDock, 400);
      });
      listEl.appendChild(row);
    });
  }

  const mediaProg = $('media-progress');
  if (mediaProg) {
    const startSeek = () => { mediaSeeking = true; };
    const commitSeek = async () => {
      const pos = Math.round(parseFloat(mediaProg.value) || 0);
      mediaSeeking = false;
      mediaSeekLockUntil = Date.now() + 1500; // evita que el polling rebote la barra
      if (mediaMode === 'local' && localAudio) {
        localAudio.currentTime = pos / 1000;
        refreshLocalDock();
      } else {
        await TarampsMediaBridge.call('seekTo', { position: pos });
      }
    };
    mediaProg.addEventListener('pointerdown', startSeek);
    mediaProg.addEventListener('touchstart', startSeek, { passive: true });
    mediaProg.addEventListener('input', () => {
      mediaSeeking = true;
      paintRange(mediaProg);
      const curEl = $('media-time-cur');
      if (curEl) curEl.textContent = fmtMediaTime(parseFloat(mediaProg.value));
    });
    mediaProg.addEventListener('change', commitSeek);
    mediaProg.addEventListener('pointercancel', () => { mediaSeeking = false; });
  }

  if (localAudio) {
    localAudio.addEventListener('timeupdate', refreshLocalDock);
    localAudio.addEventListener('play', refreshLocalDock);
    localAudio.addEventListener('pause', refreshLocalDock);
    localAudio.addEventListener('ended', () => playLocalTrack(localIndex + 1));
  }

  const drawerEl = $('media-drawer');
  if (drawerEl) {
    drawerEl.classList.remove('hidden');
    drawerEl.style.transform = 'none';
  }
  const btnDrawerClose = $('btn-drawer-close');
  if (btnDrawerClose && drawerEl) btnDrawerClose.addEventListener('click', () => {
    drawerEl.classList.add('hidden');
    if (btnQueue) btnQueue.classList.remove('active');
  });
  if ($('btn-mode-ext')) $('btn-mode-ext').addEventListener('click', () => setMediaMode('ext'));
  if ($('btn-mode-local')) $('btn-mode-local').addEventListener('click', () => setMediaMode('local'));
  if ($('input-usb-folder')) $('input-usb-folder').addEventListener('change', (e) => loadLocalFiles(e.target.files));
  if ($('input-usb-files')) $('input-usb-files').addEventListener('change', (e) => loadLocalFiles(e.target.files));
  async function runYoutubeSearch() {
    const q = (($('media-search-input') || {}).value || '').trim();
    if (!q || mediaMode !== 'ext') return;
    const listEl = $('media-queue-list');
    const clrBtn = $('btn-media-search-clear');
    if (listEl) listEl.innerHTML = '<div class="media-queue-empty">Buscando "' + q + '"...</div>';
    if (clrBtn) clrBtn.classList.remove('hidden');
    ytSearchResults = await TarampsMediaBridge.searchSongs(q);
    renderQueueList();
  }
  if ($('media-search-input')) {
    $('media-search-input').addEventListener('input', () => { if (mediaMode === 'local') renderQueueList(); });
    $('media-search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && mediaMode === 'ext') runYoutubeSearch();
    });
  }
  if ($('btn-media-search-go')) $('btn-media-search-go').addEventListener('click', runYoutubeSearch);
  if ($('btn-media-search-clear')) $('btn-media-search-clear').addEventListener('click', () => {
    ytSearchResults = null;
    if ($('media-search-input')) $('media-search-input').value = '';
    $('btn-media-search-clear').classList.add('hidden');
    renderQueueList();
  });

  // Cola 100% fija: sin swipe para cerrar, nunca desaparece al deslizar
  const qDrawer = $('media-drawer');
  if (qDrawer) {
    qDrawer.classList.remove('hidden');
    qDrawer.style.transform = 'none';
  }

  function highlightActiveAppIcon(kind) {
    const ytmBtn = $('btn-open-ytm');
    const ytBtn = $('btn-open-yt');
    if (ytmBtn) ytmBtn.classList.toggle('is-active-source', kind === 'ytm');
    if (ytBtn) ytBtn.classList.toggle('is-active-source', kind === 'yt');
  }

  async function refreshMediaDock() {
    if (mediaMode === 'local') { refreshLocalDock(); return; }
    const st = await TarampsMediaBridge.getState();
    const permBtn = $('btn-media-perm');
    const titleEl = $('media-title');
    const artistEl = $('media-artist');
    const nextUpEl = $('media-next-up');
    const badgeEl = $('media-app-badge');
    const playBtn = $('btn-media-play');
    const switchBtn = $('btn-media-switch');
    const artImg = $('media-art');
    const artFb = $('media-art-fallback');
    const curEl = $('media-time-cur');
    const durEl = $('media-time-dur');

    if (!st) return;

    if (!st.granted) {
      if (permBtn) permBtn.classList.remove('hidden');
      if (titleEl) titleEl.textContent = 'Permiso requerido';
      if (artistEl) artistEl.textContent = 'Toca "Activar" para controlar YT / YT Music';
      if (nextUpEl) nextUpEl.classList.add('hidden');
      return;
    }
    if (permBtn) permBtn.classList.add('hidden');
    if (switchBtn) switchBtn.classList.toggle('hidden', !(st.sessionCount > 1));

    lastExtQueue = Array.isArray(st.queue) ? st.queue : [];
    if (drawerEl && !drawerEl.classList.contains('hidden')) renderQueueList();

    if (!st.active) {
      if (titleEl) titleEl.textContent = 'Sin reproducción';
      if (artistEl) artistEl.textContent = 'Abre YouTube Music o carga USB';
      if (nextUpEl) nextUpEl.classList.add('hidden');
      if (badgeEl) badgeEl.classList.add('hidden');
      setPlayBtnIcon(false);
      if (artImg) artImg.classList.add('hidden');
      if (artFb) artFb.classList.remove('hidden');
      if (mediaProg && !mediaSeeking && Date.now() > mediaSeekLockUntil) { mediaProg.max = '1000'; mediaProg.value = '0'; paintRange(mediaProg); }
      if (curEl) curEl.textContent = '0:00';
      if (durEl) durEl.textContent = '0:00';
      return;
    }

    if (titleEl) titleEl.textContent = st.title || 'Reproduciendo';
    if (artistEl) artistEl.textContent = st.artist || st.app || '';
    if (nextUpEl) {
      if (st.nextTitle) {
        nextUpEl.textContent = 'Siguiente: ' + st.nextTitle;
        nextUpEl.classList.remove('hidden');
      } else {
        nextUpEl.classList.add('hidden');
      }
    }
    if (badgeEl) {
      badgeEl.textContent = st.app || '';
      badgeEl.classList.toggle('hidden', !st.app);
    }
    setPlayBtnIcon(!!st.playing);
    const appLower = String((st.packageName || '') + ' ' + (st.app || '')).toLowerCase();
    if (appLower.includes('music')) highlightActiveAppIcon('ytm');
    else if (appLower.includes('youtube')) highlightActiveAppIcon('yt');
    else highlightActiveAppIcon(null);
    if (artImg && artFb) {
      if (st.art) {
        artImg.src = st.art;
        artImg.classList.remove('hidden');
        artFb.classList.add('hidden');
      } else {
        artImg.classList.add('hidden');
        artFb.classList.remove('hidden');
      }
    }

    const dur = Math.max(0, Number(st.duration) || 0);
    const pos = Math.max(0, Number(st.position) || 0);
    if (durEl) durEl.textContent = fmtMediaTime(dur);
    if (!mediaSeeking && Date.now() > mediaSeekLockUntil) {
      if (curEl) curEl.textContent = fmtMediaTime(pos);
      if (mediaProg) {
        mediaProg.max = String(dur > 0 ? dur : 1000);
        mediaProg.value = String(dur > 0 ? Math.min(pos, dur) : 0);
        paintRange(mediaProg);
      }
    }
  }

  if ($('btn-media-play')) $('btn-media-play').addEventListener('click', async () => {
    if (mediaMode === 'local' && localAudio) {
      if (!localTracks.length) return;
      if (localIndex < 0) playLocalTrack(0);
      else if (localAudio.paused) localAudio.play().catch(() => {});
      else localAudio.pause();
      refreshLocalDock();
      return;
    }
    hapticTick(10);
    await TarampsMediaBridge.call('playPause');
    setTimeout(refreshMediaDock, 250);
  });
  if ($('btn-media-next')) $('btn-media-next').addEventListener('click', async () => {
    if (mediaMode === 'local') { playLocalTrack(localIndex + 1); return; }
    hapticTick(10);
    await TarampsMediaBridge.call('next');
    setTimeout(refreshMediaDock, 350);
  });
  if ($('btn-media-prev')) $('btn-media-prev').addEventListener('click', async () => {
    if (mediaMode === 'local') { playLocalTrack(localIndex - 1); return; }
    hapticTick(10);
    await TarampsMediaBridge.call('prev');
    setTimeout(refreshMediaDock, 350);
  });
  if ($('btn-media-switch')) $('btn-media-switch').addEventListener('click', async () => { hapticTick(10); await TarampsMediaBridge.call('switchSession'); setTimeout(refreshMediaDock, 250); });
  if ($('btn-media-perm')) $('btn-media-perm').addEventListener('click', () => TarampsMediaBridge.call('openPermissionSettings'));
  if ($('btn-open-ytm')) $('btn-open-ytm').addEventListener('click', () => { hapticTick(10); TarampsMediaBridge.call('openApp', { packageName: 'com.google.android.apps.youtube.music' }); });
  if ($('btn-open-yt')) $('btn-open-yt').addEventListener('click', () => { hapticTick(10); TarampsMediaBridge.call('openApp', { packageName: 'com.google.android.youtube' }); });

  refreshMediaDock();
  setInterval(() => { if (!document.hidden) refreshMediaDock(); }, 1500);

  // Desbloquear Web Audio + activar EQ digital de la tablet desde el primer toque
  const unlockAudioOnce = () => {
    TarampsAudioFx._ensureWebAudio();
    applySimAudioFxNow();
  };
  document.addEventListener('pointerdown', unlockAudioOnce, { once: true });
  TarampsAudioFx.setEnabled(true).then(() => applySimAudioFxNow());

  document.querySelectorAll('input[type="range"]').forEach(syncSliderReadout);
  setTimeout(drawAllGraphs, 80);
  setStatus('Sin conectar', '');
  logLine('ERR', 'Motor listo. EQ Digital Tablet activo mientras no conectes DSP BLE.');
});

/* API publica para scripts del disenador (consola del navegador / futuros APK) */
window.TarampsDSP = {
  TarampsDSPClient, WebBluetoothTransport, MockTransport, CapacitorBleTransport,
  FrameAssembler, parseFrame, normalizeFrame, FILTER_TYPE_LABELS,
  EQ15_FREQS, EQ7_GROUPS, EQ7_LABELS, SERVICE_UUID_SCAN, GATT_SERVICE_UUID, TX_UUID, RX_UUID,
  isNativeCapacitorPlatform, getCapacitorPlugin, getCapacitorBluetoothLePlugin,
  clampMaster, clampVolCh, clampEqDb, clampDelay, clampFreq,
};
