// Home Assistant MQTT discovery (lib/homeassistant.js), against a small
// in-process MQTT broker built on mqtt-packet (installed with mqtt).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const mqttPacket = require('mqtt-packet');
const { HomeAssistantBridge, configFromEnv, stateOf } = require('../lib/homeassistant');

// ---- A broker just big enough for these tests --------------------------------

const matches = (filter, topic) => {
  const f = filter.split('/'), t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
};

function fakeBroker() {
  const retained = new Map();
  const published = []; // every PUBLISH from a client: { topic, payload, retain }
  const connects = [];
  const sessions = new Set();
  const deliver = (topic, payload, retain) => {
    for (const s of sessions) if (s.subs.some((f) => matches(f, topic))) s.send({ cmd: 'publish', topic, payload, retain, qos: 0 });
  };
  const store = (topic, payload) => (payload.length ? retained.set(topic, payload) : retained.delete(topic));
  const server = net.createServer((sock) => {
    const parser = mqttPacket.parser({ protocolVersion: 4 });
    const s = { subs: [], will: null, send: (p) => sock.write(mqttPacket.generate(p)), clean: false, sock };
    parser.on('packet', (p) => {
      switch (p.cmd) {
        case 'connect':
          connects.push(p);
          s.will = p.will;
          sessions.add(s);
          return s.send({ cmd: 'connack', returnCode: 0, sessionPresent: false });
        case 'publish':
          published.push({ topic: p.topic, payload: p.payload.toString(), retain: p.retain });
          if (p.retain) store(p.topic, p.payload);
          if (p.qos === 1) s.send({ cmd: 'puback', messageId: p.messageId });
          return deliver(p.topic, p.payload, false);
        case 'subscribe':
          s.subs.push(...p.subscriptions.map((x) => x.topic));
          s.send({ cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map(() => 0) });
          for (const [topic, payload] of retained) if (p.subscriptions.some((x) => matches(x.topic, topic))) s.send({ cmd: 'publish', topic, payload, retain: true, qos: 0 });
          return undefined;
        case 'pingreq': return s.send({ cmd: 'pingresp' });
        case 'disconnect': s.clean = true; return sock.end();
        default: return undefined;
      }
    });
    sock.on('data', (d) => parser.parse(d));
    sock.on('error', () => {});
    sock.on('close', () => {
      sessions.delete(s);
      if (!s.clean && s.will) {
        published.push({ topic: s.will.topic, payload: s.will.payload.toString(), retain: s.will.retain, will: true });
        if (s.will.retain) store(s.will.topic, s.will.payload);
        deliver(s.will.topic, s.will.payload, false);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `mqtt://127.0.0.1:${server.address().port}`,
    retained, published, connects, sessions,
    // Sends a message to subscribed clients as another client would.
    inject: (topic, payload, { retain = false } = {}) => { if (retain) store(topic, Buffer.from(payload)); for (const x of sessions) if (x.subs.some((f) => matches(f, topic))) x.send({ cmd: 'publish', topic, payload, retain, qos: 0 }); },
    get: (topic) => { const v = retained.get(topic); return v === undefined ? undefined : v.toString(); },
    json: (topic) => JSON.parse(retained.get(topic).toString()),
    dropClients: () => { for (const x of sessions) x.sock.destroy(); },
    close: () => new Promise((r) => { for (const x of sessions) x.sock.destroy(); server.close(() => r()); }),
  })));
}

const until = async (pred, ms = 3000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`timed out waiting for ${what}`);
};
const quiet = { log() {}, warn() {} };
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const printing = {
  id: 'ad5m', name: 'Adventurer 5M', type: 'flashforge', online: true, status: 'printing', error: null,
  model: 'Adventurer 5M Pro', firmware: '3.1.3',
  job: { file: 'benchy.gcode', progress: 42.37, layer: 50, totalLayers: 120, elapsed: 600, remaining: 1800.4 },
  temps: { nozzle: { cur: 219.84, target: 220 }, bed: { cur: 59.96, target: 60 } },
};

async function withBridge(opts, fn) {
  const broker = await fakeBroker();
  const commands = [];
  const logs = [];
  const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m) };
  const bridge = new HomeAssistantBridge({
    ...configFromEnv({ HA_MQTT_URL: broker.url }), ...opts, log,
    command: async (id, action) => { commands.push(`${id}:${action}`); },
  });
  bridge.start();
  try {
    await until(() => bridge.connected, 3000, 'connect');
    await fn({ bridge, broker, commands, logs });
  } finally {
    await bridge.stop();
    await broker.close();
  }
}

// ---- Settings ----------------------------------------------------------------

test('Home Assistant is off unless HA_MQTT_URL is set', () => {
  assert.equal(configFromEnv({}), null);
  assert.equal(configFromEnv({ HA_MQTT_URL: '  ' }), null);
  const c = configFromEnv({ HA_MQTT_URL: '192.168.1.10:1883', HA_MQTT_USERNAME: 'hub', HA_MQTT_PASSWORD: 'pw' });
  assert.equal(c.url, 'mqtt://192.168.1.10:1883');
  assert.equal(c.prefix, 'homeassistant');
  assert.equal(c.base, 'printer-hub');
  assert.equal(c.controls, false, 'controls stay off by default');
  assert.equal(c.username, 'hub');
  assert.equal(configFromEnv({ HA_MQTT_URL: 'mqtts://b:8883' }).url, 'mqtts://b:8883');
  assert.equal(configFromEnv({ HA_MQTT_URL: 'x', HA_DISCOVERY_PREFIX: '/ha/', HA_MQTT_TOPIC: 'hub2' }).prefix, 'ha');
  assert.equal(configFromEnv({ HA_MQTT_URL: 'x', HA_MQTT_TOPIC: 'hub2' }).base, 'hub2');
  assert.equal(configFromEnv({ HA_MQTT_URL: 'x', HA_MQTT_CONTROLS: 'true' }).controls, true);
  assert.equal(configFromEnv({ HA_MQTT_URL: 'x', HA_MQTT_CONTROLS: 'no' }).controls, false);
});

test('state message rounds values and leaves unknowns empty', () => {
  const m = stateOf(printing);
  assert.equal(m.progress, 42.4);
  assert.equal(m.nozzle, 219.8);
  assert.equal(m.remaining, 1800);
  assert.equal(m.chamber, null);
  const idle = stateOf({ id: 'x', online: true, status: 'idle', job: null, temps: {} });
  assert.equal(idle.progress, null);
  assert.equal(idle.file, null);
  assert.equal(stateOf({ id: 'x', status: 'offline' }).online, false);
});

// ---- Publishing --------------------------------------------------------------

test('announces each printer as a device, with a last will and retained state', async () => {
  await withBridge({}, async ({ bridge, broker }) => {
    const will = broker.connects[0].will;
    assert.equal(will.topic, 'printer-hub/status');
    assert.equal(will.payload.toString(), 'offline');
    assert.ok(will.retain);
    assert.equal(broker.get('printer-hub/status'), 'online');

    bridge.update(printing);
    await until(() => broker.get('printer-hub/ad5m/state'), 2000, 'state');
    const state = broker.json('printer-hub/ad5m/state');
    assert.equal(state.status, 'printing');
    assert.equal(state.progress, 42.4);
    assert.equal(state.file, 'benchy.gcode');
    assert.equal(state.bed_target, 60);
    assert.equal(broker.get('printer-hub/ad5m/available'), 'online');

    const online = broker.json('homeassistant/binary_sensor/printer_hub_ad5m/online/config');
    assert.equal(online.device_class, 'connectivity');
    assert.equal(online.state_topic, 'printer-hub/ad5m/state');
    assert.deepEqual(online.availability, [{ topic: 'printer-hub/status' }], 'online stays available when the printer is off');
    assert.deepEqual(online.device.identifiers, ['printer_hub_ad5m']);
    assert.equal(online.device.name, 'Adventurer 5M');
    assert.equal(online.device.manufacturer, 'FlashForge');
    assert.equal(online.device.model, 'Adventurer 5M Pro');

    for (const key of ['status', 'progress', 'file', 'remaining', 'nozzle', 'nozzle_target', 'bed', 'bed_target', 'layer', 'total_layers', 'elapsed']) {
      const c = broker.json(`homeassistant/sensor/printer_hub_ad5m/${key}/config`);
      assert.equal(c.unique_id, `printer_hub_ad5m_${key}`);
      assert.match(c.value_template, new RegExp(`value_json\\.${key}\\b`));
    }
    const progress = broker.json('homeassistant/sensor/printer_hub_ad5m/progress/config');
    assert.equal(progress.unit_of_measurement, '%');
    assert.deepEqual(progress.availability.map((a) => a.topic), ['printer-hub/status', 'printer-hub/ad5m/available']);
    assert.equal(broker.json('homeassistant/sensor/printer_hub_ad5m/nozzle/config').device_class, 'temperature');
    assert.equal(broker.json('homeassistant/sensor/printer_hub_ad5m/remaining/config').device_class, 'duration');
    assert.equal(broker.get('homeassistant/sensor/printer_hub_ad5m/chamber/config'), undefined, 'no chamber entity for a printer without one');
    assert.equal(broker.get('homeassistant/button/printer_hub_ad5m/pause/config'), undefined, 'no buttons unless controls are on');
    for (const [topic] of broker.retained) assert.ok(!/\/(config)$/.test(topic) || JSON.parse(broker.get(topic)).name, topic);
  });
});

test('publishes only when something changed, and marks offline printers', async () => {
  await withBridge({}, async ({ bridge, broker }) => {
    bridge.update(printing);
    await until(() => broker.get('printer-hub/ad5m/state'));
    const count = () => broker.published.filter((p) => p.topic === 'printer-hub/ad5m/state').length;
    const configs = () => broker.published.filter((p) => p.topic.endsWith('/config')).length;
    const before = configs();
    bridge.update({ ...printing, updatedAt: Date.now() });
    bridge.update({ ...printing, temps: { ...printing.temps, nozzle: { cur: 219.81, target: 220 } } }); // rounds the same
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(count(), 1);
    assert.equal(configs(), before, 'discovery is sent once');

    bridge.update({ ...printing, job: { ...printing.job, progress: 43 } });
    await until(() => count() === 2);
    assert.equal(broker.json('printer-hub/ad5m/state').progress, 43);

    bridge.update({ ...printing, online: false, status: 'offline', job: null, temps: {} });
    await until(() => broker.get('printer-hub/ad5m/available') === 'offline');
    assert.equal(broker.json('printer-hub/ad5m/state').online, false);
  });
});

test('a renamed printer is announced again; a removed one is cleared', async () => {
  await withBridge({}, async ({ bridge, broker }) => {
    bridge.sync([printing, { ...printing, id: 'kobra', name: 'Kobra X', type: 'anycubic' }]);
    await until(() => broker.get('homeassistant/sensor/printer_hub_kobra/status/config'));
    bridge.update({ ...printing, name: 'Garage 5M' });
    await until(() => broker.json('homeassistant/sensor/printer_hub_ad5m/status/config').device.name === 'Garage 5M');

    bridge.sync([printing]);
    await until(() => broker.get('homeassistant/sensor/printer_hub_kobra/status/config') === undefined, 2000, 'removal');
    assert.equal(broker.get('printer-hub/kobra/state'), undefined);
    assert.equal(broker.get('homeassistant/binary_sensor/printer_hub_kobra/online/config'), undefined);
    assert.ok(broker.get('printer-hub/ad5m/state'));
  });
});

test('announces again when Home Assistant restarts or the broker reconnects', async () => {
  await withBridge({}, async ({ bridge, broker }) => {
    bridge.update(printing);
    await until(() => broker.get('printer-hub/ad5m/state'));
    const configs = () => broker.published.filter((p) => p.topic === 'homeassistant/sensor/printer_hub_ad5m/status/config').length;
    broker.inject('homeassistant/status', 'online');
    await until(() => configs() === 2, 2000, 'republish after HA restart');

    // The broker drops the hub: its last will says offline, and it comes back online.
    broker.dropClients();
    await until(() => broker.published.some((p) => p.will), 2000, 'last will');
    await until(() => configs() === 3 && broker.get('printer-hub/status') === 'online', 8000, 'reconnect');
  });
});

test('ignores commands unless controls are turned on', async () => {
  await withBridge({}, async ({ bridge, broker, commands }) => {
    bridge.update(printing);
    await until(() => broker.get('printer-hub/ad5m/state'));
    assert.ok(![...broker.sessions][0].subs.some((s) => s.includes('command')), 'doesn’t subscribe to commands');
    broker.inject('printer-hub/ad5m/command', 'PAUSE');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(commands, []);
  });
});

test('with controls on: buttons, and commands only when they make sense', async () => {
  await withBridge({ controls: true }, async ({ bridge, broker, commands, logs }) => {
    bridge.update(printing);
    await until(() => broker.get('homeassistant/button/printer_hub_ad5m/cancel/config'));
    const pause = broker.json('homeassistant/button/printer_hub_ad5m/pause/config');
    assert.equal(pause.command_topic, 'printer-hub/ad5m/command');
    assert.equal(pause.payload_press, 'PAUSE');
    assert.ok(broker.get('homeassistant/button/printer_hub_ad5m/resume/config'));

    broker.inject('printer-hub/ad5m/command', 'PAUSE');
    await until(() => commands.length === 1);
    assert.deepEqual(commands, ['ad5m:pause']);

    broker.inject('printer-hub/ad5m/command', 'RESUME'); // not paused
    broker.inject('printer-hub/ad5m/command', 'HOME'); // not a command
    broker.inject('printer-hub/nope/command', 'CANCEL'); // unknown printer
    await until(() => logs.filter((l) => /ignored/.test(l)).length === 3);
    assert.deepEqual(commands, ['ad5m:pause']);

    // A retained command must never run, or it would fire on every reconnect.
    broker.inject('printer-hub/ad5m/command', 'CANCEL', { retain: true });
    await until(() => logs.some((l) => /retained/.test(l)));
    assert.deepEqual(commands, ['ad5m:pause']);

    bridge.update({ ...printing, status: 'paused' });
    broker.inject('printer-hub/ad5m/command', 'resume');
    await until(() => commands.length === 2);
    assert.deepEqual(commands, ['ad5m:pause', 'ad5m:resume']);

    bridge.update({ ...printing, online: false, status: 'offline' });
    broker.inject('printer-hub/ad5m/command', 'CANCEL');
    await until(() => logs.some((l) => /cancel ignored/.test(l)));
    assert.equal(commands.length, 2);
  });
});

test('stopping says offline straight away', async () => {
  const broker = await fakeBroker();
  const bridge = new HomeAssistantBridge({ ...configFromEnv({ HA_MQTT_URL: broker.url }), log: quiet });
  bridge.start();
  await until(() => bridge.connected);
  await bridge.stop();
  assert.equal(broker.get('printer-hub/status'), 'offline');
  await broker.close();
});

// ---- In the hub --------------------------------------------------------------

test('the hub publishes its printers to Home Assistant when HA_MQTT_URL is set', async () => {
  const broker = await fakeBroker();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-ha-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ pollIntervalMs: 200, printers: [{ id: 'sim', name: 'Sim', type: 'mock', startPrinting: true }] }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--config', path.join(dir, 'config.json')], {
    env: { ...process.env, PORT: String(await freePort()), DATA_DIR: path.join(dir, 'data'), SLICER_URL: '', HA_MQTT_URL: broker.url, HA_MQTT_USERNAME: 'hub', HA_MQTT_PASSWORD: 'secret-pw' },
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  try {
    await until(() => broker.get('printer-hub/sim/state'), 10000, `state from the hub\n${log}`);
    assert.equal(broker.connects[0].username, 'hub');
    assert.ok(!log.includes('secret-pw'), 'the password stays out of the log');
    await until(() => broker.json('printer-hub/sim/state').status === 'printing', 5000, 'printing');
    assert.ok(broker.json('printer-hub/sim/state').progress > 0);
    const status = broker.json('homeassistant/sensor/printer_hub_sim/status/config');
    assert.equal(status.device.name, 'Sim');
    assert.equal(broker.get('homeassistant/button/printer_hub_sim/pause/config'), undefined);
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    await broker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
