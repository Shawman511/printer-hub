// Camera links for Home Assistant (lib/camera.js and /api/ha/camera in server.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { MjpegRelay, cameraTokenFromEnv, tokenMatches, redactToken, needsTranscode, splitJpegs, BOUNDARY } = require('../lib/camera');
const { fakeBroker } = require('./fake-mqtt');

const TOKEN = 'cam-token-0123456789abcdef';
const quiet = { log() {}, warn() {} };
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const until = async (pred, ms = 3000, what = 'condition') => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error(`timed out waiting for ${what}`);
};
const jpeg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`frame-${n}`), Buffer.from([0xff, 0x00, 0xff, 0xd9])]);

// Reads a multipart MJPEG response until `count` JPEG parts have arrived.
function readParts(url, count, ms = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let buf = Buffer.alloc(0);
      const frames = [];
      const timer = setTimeout(() => { req.destroy(); reject(new Error(`only ${frames.length} frames (status ${res.statusCode})`)); }, ms);
      res.on('data', (c) => {
        const out = splitJpegs(Buffer.concat([buf, c]));
        buf = Buffer.from(out.rest);
        frames.push(...out.frames.map((f) => Buffer.from(f)));
        if (frames.length >= count) { clearTimeout(timer); req.destroy(); resolve({ res, frames }); }
      });
    });
    req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
  });
}

// ---- Settings and helpers -------------------------------------------------------

test('camera token: off unless set, refused when short or odd', () => {
  assert.equal(cameraTokenFromEnv({}, quiet), null);
  assert.equal(cameraTokenFromEnv({ HA_CAMERA_TOKEN: 'short' }, quiet), null);
  assert.equal(cameraTokenFromEnv({ HA_CAMERA_TOKEN: 'has spaces in it, so no' }, quiet), null);
  assert.equal(cameraTokenFromEnv({ HA_CAMERA_TOKEN: ` ${TOKEN} ` }, quiet), TOKEN);
  assert.ok(tokenMatches(TOKEN, TOKEN));
  assert.ok(!tokenMatches(`${TOKEN}x`, TOKEN));
  assert.ok(!tokenMatches(null, TOKEN));
  assert.ok(!tokenMatches(TOKEN, null));
  assert.equal(redactToken(`/api/ha/camera/x/stream?token=${TOKEN}&a=1`), '/api/ha/camera/x/stream?token=…&a=1');
});

test('FLV and RTSP cameras are converted; MJPEG is passed through', () => {
  assert.ok(needsTranscode({ url: 'http://10.0.0.5:18088/flv' }, {}));
  assert.ok(needsTranscode({ url: 'rtsp://cam/live' }, {}));
  assert.ok(needsTranscode({ url: 'http://x/anything' }, { camera: 'flv' }));
  assert.ok(!needsTranscode({ url: 'http://10.0.0.6:8080/?action=stream' }, { camera: 'mjpeg' }));
  assert.ok(!needsTranscode(null, {}));
});

test('JPEGs are split out of a byte stream, across chunk boundaries', () => {
  const all = Buffer.concat([Buffer.from('junk'), jpeg(1), jpeg(2), jpeg(3)]);
  let rest = Buffer.alloc(0);
  const got = [];
  for (let i = 0; i < all.length; i += 7) {
    const out = splitJpegs(Buffer.concat([rest, all.subarray(i, i + 7)]));
    rest = Buffer.from(out.rest);
    got.push(...out.frames.map((f) => Buffer.from(f).toString('latin1')));
  }
  assert.deepEqual(got, [jpeg(1), jpeg(2), jpeg(3)].map((b) => b.toString('latin1')));
});

// ---- The relay, with a fake FFmpeg ------------------------------------------------

function fakeFfmpeg() {
  const runs = [];
  const spawnFn = (bin, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { if (child.killed) return; child.killed = true; setImmediate(() => child.emit('close', null)); };
    let n = 0;
    child.timer = setInterval(() => { if (!child.killed) child.stdout.write(jpeg(++n)); }, 30);
    child.on('close', () => clearInterval(child.timer));
    runs.push({ bin, args, child });
    return child;
  };
  return { runs, spawn: spawnFn };
}

async function relayServer(relay, getSource) {
  const server = http.createServer((req, res) => relay.serve('kobra', getSource, req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

test('one FFmpeg per printer, shared by every viewer, stopped when they leave', async () => {
  const ff = fakeFfmpeg();
  const relay = new MjpegRelay({ spawn: ff.spawn, idleMs: 50, restartMs: 50, log: quiet });
  let asked = 0;
  const srv = await relayServer(relay, () => { asked++; return { url: 'http://10.0.0.5:18088/flv' }; });
  try {
    const [a, b] = await Promise.all([readParts(srv.url, 3), readParts(srv.url, 3)]);
    assert.equal(ff.runs.length, 1, 'viewers share one FFmpeg');
    assert.equal(a.res.headers['content-type'], `multipart/x-mixed-replace; boundary=${BOUNDARY}`);
    assert.ok(a.frames[0].toString('latin1').startsWith('\xff\xd8'));
    assert.ok(b.frames.length >= 3);
    assert.ok(ff.runs[0].args.includes('http://10.0.0.5:18088/flv'));
    assert.deepEqual(ff.runs[0].args.slice(-7), ['-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1']);
    assert.ok(relay.latest('kobra'), 'keeps the newest frame for snapshots');
    await until(() => ff.runs[0].child.killed, 2000, 'FFmpeg stopped after the viewers left');

    // FFmpeg dying while someone watches: started again, asking the printer for its source again.
    const watching = readParts(srv.url, 6, 5000);
    await until(() => ff.runs.length === 2, 2000, 'second run');
    ff.runs[1].child.kill();
    await watching;
    assert.equal(ff.runs.length, 3, 'restarted');
    assert.ok(asked >= 3);
  } finally {
    relay.stopAll();
    await srv.close();
  }
});

test('a camera takes a limited number of viewers', async () => {
  const ff = fakeFfmpeg();
  const relay = new MjpegRelay({ spawn: ff.spawn, maxClients: 1, log: quiet });
  const srv = await relayServer(relay, () => ({ url: 'rtsp://cam/live' }));
  try {
    const first = http.get(srv.url);
    first.on('error', () => {});
    await until(() => ff.runs.length === 1);
    const second = await new Promise((resolve) => http.get(srv.url, (res) => { res.resume(); resolve(res.statusCode); }));
    assert.equal(second, 503);
    assert.ok(ff.runs[0].args.includes('-rtsp_transport'));
    first.destroy();
  } finally {
    relay.stopAll();
    await srv.close();
  }
});

// ---- The relay with the real FFmpeg (when installed; it is in CI and the image) ---

const hasFfmpeg = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-version']).status === 0;
test('FFmpeg turns an FLV stream into MJPEG', { skip: !hasFfmpeg && 'FFmpeg not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cam-'));
  const flv = path.join(dir, 'cam.flv');
  const made = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '4', '-c:v', 'flv1', '-f', 'flv', flv]);
  assert.equal(made.status, 0, String(made.stderr));
  const camera = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/x-flv' }); fs.createReadStream(flv).pipe(res); });
  await new Promise((r) => camera.listen(0, '127.0.0.1', r));
  const relay = new MjpegRelay({ log: quiet });
  const srv = await relayServer(relay, () => ({ url: `http://127.0.0.1:${camera.address().port}/flv` }));
  try {
    const { frames } = await readParts(srv.url, 3, 20000);
    for (const f of frames) assert.ok(f.length > 500 && f[0] === 0xff && f[1] === 0xd8);
  } finally {
    relay.stopAll();
    await srv.close();
    camera.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- In the hub ------------------------------------------------------------------

async function startHub(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-camtok-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ pollIntervalMs: 200, printers: [{ id: 'sim', name: 'Sim', type: 'mock' }] }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--config', path.join(dir, 'config.json')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'data'), SLICER_URL: '', HA_MQTT_URL: '', HA_CAMERA_TOKEN: '', ...env },
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  await until(() => log.includes('Printer Hub running'), 10000, 'hub start');
  const base = `http://127.0.0.1:${port}`;
  const status = (p, opts = {}) => fetch(base + p, opts).then(async (r) => { await r.body?.cancel(); return r.status; });
  return {
    base, status, log: () => log,
    stop: async () => { child.kill(); await new Promise((r) => child.once('exit', r)); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('camera links are off without HA_CAMERA_TOKEN', async () => {
  const hub = await startHub({});
  try {
    assert.equal(await hub.status(`/api/ha/camera/sim/stream?token=${TOKEN}`), 404);
  } finally { await hub.stop(); }
});

test('the camera token opens the camera links and nothing else', async () => {
  const broker = await fakeBroker();
  const hub = await startHub({ HA_CAMERA_TOKEN: TOKEN, HA_MQTT_URL: broker.url, HA_HUB_URL: 'http://10.0.0.170:3311/' });
  try {
    const t = `token=${TOKEN}`;
    await until(async () => (await hub.status(`/api/ha/camera/sim/snapshot?${t}`)) === 200, 8000, 'printer online');

    const snap = await fetch(`${hub.base}/api/ha/camera/sim/snapshot?${t}`);
    assert.match(snap.headers.get('content-type'), /^image\//);
    assert.ok((await snap.arrayBuffer()).byteLength > 100);

    const ac = new AbortController();
    const stream = await fetch(`${hub.base}/api/ha/camera/sim/stream?${t}`, { signal: ac.signal });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /^multipart\/x-mixed-replace/);
    ac.abort();

    assert.equal(await hub.status('/api/ha/camera/sim/stream'), 401);
    assert.equal(await hub.status('/api/ha/camera/sim/stream?token=wrong-token-0123456789'), 401);
    assert.equal(await hub.status(`/api/ha/camera/nope/stream?${t}`), 404);
    assert.equal(await hub.status(`/api/ha/camera/sim/files?${t}`), 404);
    assert.equal(await hub.status(`/api/ha/camera/sim/stream/x?${t}`), 404);
    assert.equal(await hub.status(`/api/ha/camera/sim/stream?${t}`, { method: 'POST' }), 405);

    // Viewer-only: the token isn't a sign-in anywhere else.
    for (const p of ['/api/printers', '/api/printers/sim/camera', '/api/printers/sim/snapshot', '/api/events', '/api/jobs']) {
      assert.equal(await hub.status(`${p}?${t}`), 401, p);
    }
    for (const a of ['pause', 'resume', 'cancel', 'light', 'control', 'print']) {
      assert.equal(await hub.status(`/api/printers/sim/${a}?${t}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` }, body: '{}' }), 401, a);
    }
    const me = await fetch(`${hub.base}/api/auth/me?${t}`).then((r) => r.json());
    assert.ok(!me.user, 'not signed in');

    // Home Assistant gets the links in the printer's state.
    await until(() => broker.get('printer-hub/sim/state') && JSON.parse(broker.get('printer-hub/sim/state')).stream_url, 5000, 'links in MQTT');
    const state = broker.json('printer-hub/sim/state');
    assert.equal(state.stream_url, `http://10.0.0.170:3311/api/ha/camera/sim/stream?token=${TOKEN}`);
    assert.equal(state.snapshot_url, `http://10.0.0.170:3311/api/ha/camera/sim/snapshot?token=${TOKEN}`);
    assert.ok(!hub.log().includes(TOKEN), 'the token stays out of the log');
  } finally {
    await hub.stop();
    await broker.close();
  }
});
