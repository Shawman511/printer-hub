// After a finished print, the next start needs a "bed is clear" yes, and the
// hub clears the printer's finished-print notice before starting.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startHub(printer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-bed-'));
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

test('a printer with a finished print starts only once the bed is said to be clear', async () => {
  // Already printing and fast, so it finishes within a tick or two.
  const hub = await startHub({ id: 'sim', name: 'Sim', type: 'mock', startPrinting: true, speed: 500 });
  try {
    const state = async () => (await hub.call('/api/printers', { cookie: hub.admin })).data.find((p) => p.id === 'sim');
    await until(async () => (await state())?.status === 'completed');

    const refused = await hub.call('/api/printers/sim/print', { body: { file: 'calibration_cube.gcode' }, cookie: hub.admin });
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /bed is clear/);
    assert.equal((await state()).status, 'completed', 'nothing started');

    const no = await hub.call('/api/printers/sim/print', { body: { file: 'calibration_cube.gcode', bedClear: false }, cookie: hub.admin });
    assert.equal(no.status, 400, 'an unticked box is a no');

    const ok = await hub.call('/api/printers/sim/print', { body: { file: 'calibration_cube.gcode', bedClear: true }, cookie: hub.admin });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const s = await until(async () => { const v = await state(); return ['preparing', 'heating', 'printing'].includes(v.status) && v; });
    assert.equal(s.job.file, 'calibration_cube.gcode');
  } finally { hub.stop(); }
});

test('an idle printer needs no bed-clear answer', async () => {
  const hub = await startHub({ id: 'sim', name: 'Sim', type: 'mock' });
  try {
    await until(async () => (await hub.call('/api/printers', { cookie: hub.admin })).data.find((p) => p.id === 'sim')?.online);
    const ok = await hub.call('/api/printers/sim/print', { body: { file: 'benchy.gcode' }, cookie: hub.admin });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  } finally { hub.stop(); }
});
