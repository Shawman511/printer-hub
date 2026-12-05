const { EventEmitter } = require('node:events');

// Normalized status values shared by every driver:
// offline | idle | heating | printing | pausing | paused | cancelling | completed | busy | error
class PrinterDriver extends EventEmitter {
  constructor(cfg, opts = {}) {
    super();
    this.cfg = cfg;
    this.pollIntervalMs = opts.pollIntervalMs || 3000;
    this.state = {
      id: cfg.id,
      name: cfg.name || cfg.id,
      type: cfg.type,
      host: cfg.host || null,
      online: false,
      status: 'offline',
      error: null,
      model: null,
      firmware: null,
      job: null, // { file, progress (0-100), layer, totalLayers, elapsed (s), remaining (s), thumb (bool) }
      temps: {}, // { nozzle: {cur, target}, bed: {cur, target}, chamber: {cur, target} }
      light: null, // true | false | null when unsupported
      camera: null, // 'mjpeg' | 'flv' | null
      fans: {}, // { part: pct, aux: pct, chamber: pct } as reported
      speed: null, // { kind: 'percent'|'mode', value, options? } during prints
      slots: null, // multi-color unit: [{ index, color:[r,g,b], type, ready, active? }]
      station: null, // multi-color unit activity: { stage } ("Loading slot 2"), or null
      capabilities: { pause: true, resume: true, cancel: true, light: false, files: true },
      updatedAt: null,
    };
  }

  update(patch) {
    Object.assign(this.state, patch, { updatedAt: Date.now() });
    this.emit('update', this.state);
  }

  setOffline(err) {
    this.update({ online: false, status: 'offline', error: err ? String(err.message || err) : null });
  }

  async start() {}
  async stop() {}

  // Commands; drivers override what they support.
  async pause() { throw new Error('pause not supported'); }
  async resume() { throw new Error('resume not supported'); }
  async cancel() { throw new Error('cancel not supported'); }
  // After a finished print: tell the printer the plate is clear. Printers
  // without such a command are shown as ready by the hub instead (server.js).
  async clear() {}
  async setLight() { throw new Error('light control not supported'); }
  async listFiles() { return []; }
  // { colors: [{index, color, material, slot}], slots: [{index, color, type, ready}], options: [{key, label, default}] }
  async printOptions() { return { colors: [], slots: [], options: [] }; }
  async startPrint() { throw new Error('starting prints not supported'); }
  async upload() { throw new Error('uploading files not supported'); }

  // Manual control. `cmd` is one of:
  //   { action: 'jog', axis: 'x'|'y'|'z', distance }   (mm, relative)
  //   { action: 'home', axes: 'xyz'|'xy'|'z' }
  //   { action: 'temp', heater: 'nozzle'|'bed', target }
  //   { action: 'fan', fan: 'part', pct }
  //   { action: 'speed', value }                        (driver-specific scale)
  //   { action: 'motorsOff' }
  //   { action: 'slot', op: 'load'|'unload'|'cancel', slot }        (slot index from 0)
  //   { action: 'slotConfig', slot, material, color: [r, g, b] }   (what the slot holds)
  // validateControl() enforces the shared safety rules before a driver runs it.
  async control() { throw new Error('manual control not supported'); }

  validateControl(cmd) {
    const limits = this.limits || { nozzle: 300, bed: 110, jog: 100 };
    const busy = ['preparing', 'printing', 'pausing', 'paused', 'heating', 'cancelling', 'busy'].includes(this.state.status);
    if (!this.state.online) throw new Error('Printer is offline');
    switch (cmd.action) {
      case 'jog': {
        if (busy) throw new Error('Can’t move the axes during a print');
        if (!['x', 'y', 'z'].includes(cmd.axis)) throw new Error('axis must be x, y or z');
        const d = Number(cmd.distance);
        if (!Number.isFinite(d) || d === 0 || Math.abs(d) > limits.jog) throw new Error(`distance must be ±0.1–${limits.jog} mm`);
        return { ...cmd, distance: Math.round(d * 10) / 10 };
      }
      case 'home':
        if (busy) throw new Error('Can’t home during a print');
        if (!['xyz', 'xy', 'z'].includes(cmd.axes)) throw new Error('axes must be xyz, xy or z');
        return cmd;
      case 'motorsOff':
        if (busy) throw new Error('Can’t disable motors during a print');
        return cmd;
      case 'temp': {
        if (!['nozzle', 'bed'].includes(cmd.heater)) throw new Error('heater must be nozzle or bed');
        const t = Math.round(Number(cmd.target));
        const max = limits[cmd.heater];
        if (!Number.isFinite(t) || t < 0 || t > max) throw new Error(`${cmd.heater} target must be 0–${max} °C`);
        return { ...cmd, target: t };
      }
      case 'fan': {
        const p = Math.round(Number(cmd.pct));
        if (!Number.isFinite(p) || p < 0 || p > 100) throw new Error('fan must be 0–100%');
        return { ...cmd, fan: cmd.fan || 'part', pct: p };
      }
      case 'speed':
        if (!['printing', 'paused', 'pausing'].includes(this.state.status)) throw new Error('Speed can only be changed during a print');
        return cmd;
      case 'slot':
      case 'slotConfig': {
        if (!this.state.capabilities.control?.slots) throw new Error('This printer has no filament slots to control');
        const slot = (this.state.slots || []).find((s) => s.index === Number(cmd.slot));
        if (!slot) throw new Error('Unknown filament slot');
        if (cmd.action === 'slotConfig') {
          if (busy) throw new Error('Can’t change a slot during a print');
          const material = String(cmd.material || '').trim();
          if (!/^[A-Za-z0-9+\- ]{1,16}$/.test(material)) throw new Error('Material must be 1–16 letters, numbers, + or -');
          const color = Array.isArray(cmd.color) ? cmd.color.map(Number) : [];
          if (color.length !== 3 || color.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) throw new Error('Color must be [r, g, b]');
          return { action: 'slotConfig', slot: slot.index, material, color };
        }
        if (!['load', 'unload', 'cancel'].includes(cmd.op)) throw new Error('op must be load, unload or cancel');
        if (cmd.op !== 'cancel' && busy) throw new Error('Can’t load or unload filament during a print');
        if (cmd.op === 'load' && !slot.ready) throw new Error(`Slot ${slot.index + 1} has no filament`);
        // `active` = this slot's filament is at the nozzle. One slot at a time.
        const loaded = (this.state.slots || []).find((s) => s.active);
        if (cmd.op === 'load' && loaded) throw new Error(`Unload slot ${loaded.index + 1} first`);
        if (cmd.op === 'unload' && loaded?.index !== slot.index) throw new Error(`Slot ${slot.index + 1} isn’t loaded`);
        return { action: 'slot', op: cmd.op, slot: slot.index };
      }
      default:
        throw new Error(`Unknown control action: ${cmd.action}`);
    }
  }

  // Returns { url, headers? } for the upstream camera stream, or null.
  cameraSource() { return null; }
  snapshotSource() { return null; }
  thumbSource() { return null; }
}

// "192.168.1.20", "voron.local:7125" or "http://octopi.local/" -> a base URL
// without a trailing slash, using defaultPort when none is given.
function baseUrl(host, defaultPort) {
  const h = String(host || '').trim().replace(/\/+$/, '');
  if (!h) throw new Error('No printer address set');
  if (/^https?:\/\//i.test(h)) return h;
  return /:\d+$/.test(h) || !defaultPort ? `http://${h}` : `http://${h}:${defaultPort}`;
}

// Fields every printer type shares in the setup form (see each driver's static meta).
const HOST_FIELD = { key: 'host', label: 'Address', type: 'text', required: true, placeholder: '192.168.1.50' };
const CAMERA_FIELD = { key: 'cameraUrl', label: 'Camera stream URL', type: 'text', placeholder: 'Automatic', help: 'An MJPEG stream URL. Leave empty to use the printer’s own camera if it has one.' };

module.exports = { PrinterDriver, baseUrl, HOST_FIELD, CAMERA_FIELD };
