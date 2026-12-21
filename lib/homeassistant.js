// Home Assistant over MQTT: each printer becomes a device in Home Assistant,
// found through MQTT discovery, with its status, progress, temperatures and
// current file. Off unless HA_MQTT_URL is set.
//
// State comes from the same printer updates that feed /api/events (server.js
// calls update() and sync() from broadcast()), so the printers aren't asked
// for anything more. Pause, resume and cancel buttons are a separate opt-in
// (HA_MQTT_CONTROLS=true) because they move real hardware.
//
// Topics, with the default base "printer-hub" and prefix "homeassistant":
//   printer-hub/status                 online | offline (retained; offline is the last will)
//   printer-hub/<id>/available         online | offline (retained), whether the printer answers
//   printer-hub/<id>/state             JSON (retained), see stateOf()
//   printer-hub/<id>/command           PAUSE | RESUME | CANCEL (only with controls on)
//   homeassistant/<component>/printer_hub_<id>/<key>/config   discovery (retained)
const os = require('node:os');
const crypto = require('node:crypto');

const MANUFACTURERS = { flashforge: 'FlashForge', anycubic: 'Anycubic', moonraker: 'Klipper (Moonraker)', octoprint: 'OctoPrint', prusalink: 'Prusa', mock: 'Printer Hub' };

// Which statuses each command makes sense in. Anything else is refused
// before the printer is asked.
const COMMANDS = {
  PAUSE: { action: 'pause', when: ['printing', 'heating', 'preparing'] },
  RESUME: { action: 'resume', when: ['paused'] },
  CANCEL: { action: 'cancel', when: ['printing', 'heating', 'preparing', 'pausing', 'paused', 'busy'] },
};

const round1 = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 10) / 10);
const whole = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const topicSafe = (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, '_');

// Reads the settings from the environment. Returns null when it's off.
function configFromEnv(env = process.env) {
  const raw = String(env.HA_MQTT_URL || '').trim();
  if (!raw) return null;
  const url = /^[a-z]+:\/\//i.test(raw) ? raw : `mqtt://${raw}`;
  const strip = (s, fallback) => String(s || fallback).trim().replace(/^\/+|\/+$/g, '') || fallback;
  return {
    url,
    username: env.HA_MQTT_USERNAME || undefined,
    password: env.HA_MQTT_PASSWORD || undefined,
    prefix: strip(env.HA_DISCOVERY_PREFIX, 'homeassistant'),
    base: strip(env.HA_MQTT_TOPIC, 'printer-hub'),
    controls: /^(1|true|yes|on)$/i.test(String(env.HA_MQTT_CONTROLS || '').trim()),
    hubUrl: String(env.HA_HUB_URL || '').trim().replace(/\/+$/, '') || null,
  };
}

// The state message for one printer, from a dashboard printer state.
function stateOf(s, extra = {}) {
  const job = s.job || {};
  const t = s.temps || {};
  return {
    online: !!s.online,
    status: s.status || 'offline',
    error: s.error || null,
    progress: job.file || job.progress ? round1(job.progress ?? 0) : null,
    file: job.file || null,
    remaining: whole(job.remaining),
    elapsed: whole(job.elapsed),
    layer: whole(job.layer),
    total_layers: whole(job.totalLayers),
    nozzle: round1(t.nozzle?.cur),
    nozzle_target: round1(t.nozzle?.target),
    bed: round1(t.bed?.cur),
    bed_target: round1(t.bed?.target),
    chamber: round1(t.chamber?.cur),
    model: s.model || null,
    firmware: s.firmware || null,
    ...extra,
  };
}

// Entities each printer gets. `always` ones are announced from the start;
// the rest once the printer first reports a value for them, so a printer
// without a chamber sensor gets no chamber entity.
const temp = { device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement' };
const ENTITIES = [
  { key: 'online', component: 'binary_sensor', name: 'Online', always: true, own: true, config: { device_class: 'connectivity', value_template: "{{ 'ON' if value_json.online else 'OFF' }}", entity_category: 'diagnostic' } },
  { key: 'status', component: 'sensor', name: 'Status', always: true, own: true, attributes: true, config: { icon: 'mdi:printer-3d', value_template: '{{ value_json.status }}' } },
  { key: 'progress', component: 'sensor', name: 'Progress', always: true, config: { unit_of_measurement: '%', state_class: 'measurement', icon: 'mdi:progress-clock', value_template: '{{ value_json.progress }}' } },
  { key: 'file', component: 'sensor', name: 'Current file', always: true, config: { icon: 'mdi:file-outline', value_template: '{{ value_json.file }}' } },
  { key: 'remaining', component: 'sensor', name: 'Time remaining', always: true, config: { device_class: 'duration', unit_of_measurement: 's', value_template: '{{ value_json.remaining }}' } },
  { key: 'nozzle', component: 'sensor', name: 'Nozzle temperature', always: true, config: { ...temp, value_template: '{{ value_json.nozzle }}' } },
  { key: 'nozzle_target', component: 'sensor', name: 'Nozzle target', always: true, config: { ...temp, value_template: '{{ value_json.nozzle_target }}' } },
  { key: 'bed', component: 'sensor', name: 'Bed temperature', always: true, config: { ...temp, value_template: '{{ value_json.bed }}' } },
  { key: 'bed_target', component: 'sensor', name: 'Bed target', always: true, config: { ...temp, value_template: '{{ value_json.bed_target }}' } },
  { key: 'chamber', component: 'sensor', name: 'Chamber temperature', config: { ...temp, value_template: '{{ value_json.chamber }}' } },
  { key: 'elapsed', component: 'sensor', name: 'Time elapsed', config: { device_class: 'duration', unit_of_measurement: 's', value_template: '{{ value_json.elapsed }}' } },
  { key: 'layer', component: 'sensor', name: 'Layer', config: { icon: 'mdi:layers-outline', state_class: 'measurement', value_template: '{{ value_json.layer }}' } },
  { key: 'total_layers', component: 'sensor', name: 'Total layers', config: { icon: 'mdi:layers-triple-outline', value_template: '{{ value_json.total_layers }}' } },
];
const BUTTONS = [
  { key: 'pause', name: 'Pause', payload: 'PAUSE', icon: 'mdi:pause' },
  { key: 'resume', name: 'Resume', payload: 'RESUME', icon: 'mdi:play' },
  { key: 'cancel', name: 'Cancel', payload: 'CANCEL', icon: 'mdi:stop' },
];

class HomeAssistantBridge {
  // opts: the result of configFromEnv(), plus
  //   connect(url, options) -> MQTT client (defaults to the mqtt package; tests pass a fake)
  //   command(id, action) -> Promise, runs pause/resume/cancel on a printer
  //   extras(id) -> extra fields for a printer's state (e.g. its snapshot URL)
  //   log: console-like
  constructor(opts) {
    this.opts = opts;
    this.log = opts.log || console;
    this.printers = new Map(); // id -> { state, json, announced: Set<key>, device, available }
    this.client = null;
    this.connected = false;
  }

  t(...parts) { return [this.opts.base, ...parts].join('/'); }
  statusTopic() { return this.t('status'); }
  discoveryTopic(id, component, key) { return `${this.opts.prefix}/${component}/printer_hub_${topicSafe(id)}/${key}/config`; }

  start() {
    const connect = this.opts.connect || ((url, o) => require('mqtt').connect(url, o));
    this.client = connect(this.opts.url, {
      username: this.opts.username,
      password: this.opts.password,
      clientId: `printer-hub-${os.hostname().replace(/[^a-zA-Z0-9-]/g, '').slice(0, 20)}-${crypto.randomBytes(3).toString('hex')}`,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
      will: { topic: this.statusTopic(), payload: 'offline', retain: true, qos: 1 },
    });
    this.client.on('connect', () => this.onConnect());
    this.client.on('close', () => { if (this.connected) this.log.warn('Home Assistant: lost the MQTT connection, retrying'); this.connected = false; });
    this.client.on('error', (err) => this.log.warn(`Home Assistant: MQTT ${err.message}`));
    this.client.on('message', (topic, payload, packet) => this.onMessage(topic, payload, packet));
    this.log.log(`Home Assistant: publishing to ${this.safeUrl()}${this.opts.controls ? ' (pause, resume and cancel buttons on)' : ''}`);
  }

  // The broker address for logs, without any password in it.
  safeUrl() {
    try { const u = new URL(this.opts.url); u.username = ''; u.password = ''; return u.toString().replace(/\/$/, ''); } catch { return 'the MQTT broker'; }
  }

  onConnect() {
    const first = !this.everConnected;
    this.connected = true;
    this.everConnected = true;
    if (first) this.log.log('Home Assistant: connected to the MQTT broker');
    else this.log.log('Home Assistant: reconnected to the MQTT broker');
    this.publish(this.statusTopic(), 'online');
    // Home Assistant announces itself when it starts; announce everything again then.
    const subs = [`${this.opts.prefix}/status`];
    if (this.opts.controls) subs.push(this.t('+', 'command'));
    this.client.subscribe(subs, { qos: 0 });
    this.republish();
  }

  // Sends every printer's discovery and state again (after a reconnect or a Home Assistant restart).
  republish() {
    for (const [id, p] of this.printers) {
      p.announced = new Set();
      p.device = null;
      p.json = null;
      p.available = null;
      this.update(p.state, id);
    }
  }

  publish(topic, payload, retain = true) {
    if (!this.connected) return;
    this.client.publish(topic, payload, { retain, qos: 0 });
  }

  device(s) {
    const d = {
      identifiers: [`printer_hub_${s.id}`],
      name: s.name || s.id,
      manufacturer: MANUFACTURERS[s.type] || 'Printer Hub',
      model: s.model || undefined,
      sw_version: s.firmware || undefined,
    };
    if (this.opts.hubUrl) d.configuration_url = this.opts.hubUrl;
    return d;
  }

  entityConfig(s, e, dev) {
    const id = topicSafe(s.id);
    const printerAvail = { topic: this.t(s.id, 'available') };
    const cfg = {
      name: e.name,
      unique_id: `printer_hub_${id}_${e.key}`,
      device: dev,
      state_topic: this.t(s.id, 'state'),
      availability: e.own ? [{ topic: this.statusTopic() }] : [{ topic: this.statusTopic() }, printerAvail],
      availability_mode: 'all',
      ...e.config,
    };
    if (e.attributes) cfg.json_attributes_topic = this.t(s.id, 'state');
    return cfg;
  }

  buttonConfig(s, b, dev) {
    const id = topicSafe(s.id);
    return {
      name: b.name,
      unique_id: `printer_hub_${id}_${b.key}`,
      device: dev,
      command_topic: this.t(s.id, 'command'),
      payload_press: b.payload,
      icon: b.icon,
      availability: [{ topic: this.statusTopic() }, { topic: this.t(s.id, 'available') }],
      availability_mode: 'all',
    };
  }

  // A printer's state changed (the same object the dashboard gets).
  update(s, id = s?.id) {
    if (!s || !id) return;
    let p = this.printers.get(id);
    if (!p) { p = { announced: new Set(), device: null, json: null, available: null }; this.printers.set(id, p); }
    p.state = s;
    if (!this.connected) return;

    const msg = stateOf(s, this.opts.extras ? this.opts.extras(id) || {} : {});
    const dev = this.device(s);
    const devJson = JSON.stringify(dev);
    // A new name, model or firmware means every entity's device info changes.
    if (p.device !== devJson) { p.announced = new Set(); p.device = devJson; }
    for (const e of ENTITIES) {
      if (p.announced.has(e.key) || (!e.always && msg[e.key] == null)) continue;
      this.publish(this.discoveryTopic(id, e.component, e.key), JSON.stringify(this.entityConfig(s, e, dev)));
      p.announced.add(e.key);
    }
    if (this.opts.controls && !p.announced.has('buttons')) {
      for (const b of BUTTONS) this.publish(this.discoveryTopic(id, 'button', b.key), JSON.stringify(this.buttonConfig(s, b, dev)));
      p.announced.add('buttons');
    }

    const available = s.online ? 'online' : 'offline';
    if (p.available !== available) { this.publish(this.t(id, 'available'), available); p.available = available; }
    const json = JSON.stringify(msg);
    if (p.json !== json) { this.publish(this.t(id, 'state'), json); p.json = json; }
  }

  // The full printer list (sent when printers are added or removed): removes
  // printers that are gone from Home Assistant and updates the rest.
  sync(list) {
    const ids = new Set(list.map((s) => s.id));
    for (const id of [...this.printers.keys()]) if (!ids.has(id)) this.remove(id);
    for (const s of list) this.update(s);
  }

  // Clears a removed printer's retained topics, which removes its device from Home Assistant.
  remove(id) {
    this.printers.delete(id);
    for (const e of ENTITIES) this.publish(this.discoveryTopic(id, e.component, e.key), '');
    for (const b of BUTTONS) this.publish(this.discoveryTopic(id, 'button', b.key), '');
    this.publish(this.t(id, 'state'), '');
    this.publish(this.t(id, 'available'), '');
  }

  async onMessage(topic, payload, packet) {
    const text = payload.toString().trim();
    if (topic === `${this.opts.prefix}/status`) {
      if (text === 'online') this.republish();
      return;
    }
    if (!this.opts.controls) return;
    const parts = topic.split('/');
    const base = this.opts.base.split('/');
    if (parts.length !== base.length + 2 || parts.at(-1) !== 'command' || parts.slice(0, base.length).join('/') !== this.opts.base) return;
    // A retained command would run again on every reconnect; never act on one.
    if (packet?.retain) return this.log.warn(`Home Assistant: ignored a retained command on ${topic}`);
    const id = parts[base.length];
    const cmd = COMMANDS[text.toUpperCase()];
    const p = this.printers.get(id);
    if (!cmd || !p) return this.log.warn(`Home Assistant: ignored "${text.slice(0, 20)}" for ${id}`);
    const status = p.state?.status;
    if (!p.state?.online || !cmd.when.includes(status)) {
      return this.log.warn(`Home Assistant: ${cmd.action} ignored for ${p.state?.name || id}: it is ${status || 'unknown'}`);
    }
    this.log.log(`Home Assistant: ${cmd.action} ${p.state.name || id}`);
    try {
      await this.opts.command(id, cmd.action);
    } catch (err) {
      this.log.warn(`Home Assistant: ${cmd.action} ${p.state.name || id} failed: ${err.message}`);
    }
  }

  // Says goodbye cleanly so Home Assistant shows the entities as unavailable at once.
  stop() {
    if (!this.client) return Promise.resolve();
    return new Promise((resolve) => {
      const end = () => this.client.end(false, {}, () => resolve());
      if (this.connected) this.client.publish(this.statusTopic(), 'offline', { retain: true, qos: 0 }, end);
      else end();
      this.connected = false;
    });
  }
}

module.exports = { HomeAssistantBridge, configFromEnv, stateOf, COMMANDS };
