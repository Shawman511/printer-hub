// The print dialog starts each color on the slot it used last time.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { LastSlots, applyLastSlots } = require('../lib/last-slots');

const opts = {
  slots: [
    { index: 0, color: [255, 255, 255], type: 'PLA', ready: true },
    { index: 1, color: [239, 96, 163], type: 'PLA Matte', ready: true },
    { index: 2, color: [255, 120, 60], type: 'PLA', ready: false },
    { index: 3, color: [158, 166, 180], type: 'PLA', ready: true },
  ],
  colors: [{ index: 0, color: [255, 120, 60], material: 'PLA', grams: 3, slot: 1 }],
  options: [],
};

test('each color starts on the slot it used last time', () => {
  assert.equal(applyLastSlots(opts, { 0: 3 }).colors[0].slot, 3);
});

test('the closest-color pick stays when nothing is remembered or the slot is empty', () => {
  assert.equal(applyLastSlots(opts, undefined).colors[0].slot, 1);
  assert.equal(applyLastSlots(opts, { 0: 2 }).colors[0].slot, 1, 'slot 2 is not loaded');
  assert.equal(applyLastSlots(opts, { 0: 9 }).colors[0].slot, 1, 'no such slot');
  assert.equal(applyLastSlots(opts, { 1: 3 }).colors[0].slot, 1, 'another color');
});

test('the last slots are kept per printer across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-slots-'));
  try {
    const a = new LastSlots(dir);
    a.remember('kobra', { 0: 3, 1: 0 });
    a.remember('kobra', {}); // a print without colors keeps what was there
    a.remember('ad5m', { 0: 'x', bad: 1 });
    const b = new LastSlots(dir);
    assert.deepEqual(b.byPrinter, { kobra: { 0: 3, 1: 0 } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startHub(printer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-last-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ pollIntervalMs: 200, printers: [printer] }));
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--config', path.join(dir, 'config.json')], {
    env: { ...process.env, PORT: String(port), DATA_DIR: path.join(dir, 'data'), SLICER_URL: '' },
  });
  let log = '';
  child.stderr.on('data', (d) => { log += d; });
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`hub didn't start:\n${log}`)), 10000);
    child.stdout.on('data', (d) => { log += d; const m = /setup code (\S+)/.exec(log); if (m) { clearTimeout(timer); resolve(m[1]); } });
  });
  const base = `http://127.0.0.1:${port}`;
  const call = async (p, { body, cookie = '' } = {}) => {
    const res = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { Origin: base, ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    return { status: res.status, data: await res.json().catch(() => ({})), cookie: set ? set.split(';')[0] : null };
  };
  const admin = (await call('/api/auth/setup', { body: { code, username: 'admin', password: 'admin-password-1' } })).cookie;
  return { call, admin, stop: () => { child.kill(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  throw new Error('timed out');
}

test('the hub remembers the slots of a print that started', async () => {
  const hub = await startHub({ id: 'sim', name: 'Sim', type: 'mock', multiColor: true });
  try {
    await until(async () => (await hub.call('/api/printers', { cookie: hub.admin })).data.find((p) => p.id === 'sim')?.online);
    const slot = async () => (await hub.call('/api/printers/sim/print-options?file=cube.gcode', { cookie: hub.admin })).data.colors[0].slot;
    assert.equal(await slot(), 0, 'closest color before any print');
    const ok = await hub.call('/api/printers/sim/print', { body: { file: 'cube.gcode', mapping: { 0: 3 } }, cookie: hub.admin });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(await slot(), 3);
  } finally { hub.stop(); }
});
