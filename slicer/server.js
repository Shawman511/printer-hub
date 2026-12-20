// Slicer service: wraps the OrcaSlicer CLI behind a small HTTP API for the hub.
// Input and output files live on the shared /data volume, so only paths and
// settings cross the wire.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { ProfileStore } = require('./profiles');
const { applyOptions } = require('./options');
const { usedColors, projectFilamentPresets } = require('./colors');
const { addThumbnails } = require('./thumbnail');
const { importPresets, removePreset } = require('./imports');

const PORT = Number(process.env.PORT) || 8080;
const ORCA_BIN = process.env.ORCA_BIN || '/opt/orca/AppRun';
const STEP2STL_BIN = process.env.STEP2STL_BIN || '/opt/step2stl/step2stl';
const PROFILES_DIR = process.env.PROFILES_DIR || '/opt/orca/resources/profiles';
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const ORCA_HOME = process.env.ORCA_HOME || '/tmp/orca-home';
const TIMEOUT_MS = Number(process.env.SLICE_TIMEOUT_MS) || 20 * 60 * 1000;
const MODEL_EXT = /\.(stl|obj|3mf|step|stp|amf)$/i;
// Orca's curr_bed_type values and their GUI labels.
const BED_TYPES = [
  { value: 'Textured PEI Plate', label: 'Textured PEI Plate' },
  { value: 'High Temp Plate', label: 'Smooth PEI / High Temp Plate' },
  { value: 'Cool Plate', label: 'Smooth Cool Plate' },
  { value: 'Textured Cool Plate', label: 'Textured Cool Plate' },
  { value: 'Engineering Plate', label: 'Engineering Plate' },
  { value: 'Supertack Plate', label: 'Cool Plate (SuperTack)' },
];

// Presets imported in Settings → Slicer profiles live on the data volume, so they survive updates.
const USER_PROFILES_DIR = path.join(DATA_DIR, 'slicer-profiles');
const store = new ProfileStore(PROFILES_DIR, USER_PROFILES_DIR);
const version = (() => {
  try { return fs.readFileSync(path.join(path.dirname(PROFILES_DIR), '..', 'VERSION'), 'utf8').trim(); } catch { return process.env.ORCA_VERSION || 'unknown'; }
})();

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
  });
}

function insideData(p) {
  const abs = path.resolve(p);
  if (!abs.startsWith(DATA_DIR + path.sep)) throw new Error('Input must be on the shared data volume');
  return abs;
}

function rgbFromHex(hex) {
  const m = /^#?([0-9a-f]{6})/i.exec(String(hex || ''));
  if (!m) return [128, 128, 128];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// Reads the stats Orca writes into the G-code header/footer.
function gcodeStats(file) {
  const fd = fs.openSync(file, 'r');
  const size = fs.fstatSync(fd).size;
  const read = (pos, len) => { const b = Buffer.alloc(Math.min(len, size)); fs.readSync(fd, b, 0, b.length, pos); return b.toString('latin1'); };
  const text = read(0, 64 * 1024) + '\n' + read(Math.max(0, size - 256 * 1024), 256 * 1024);
  fs.closeSync(fd);
  const pick = (re) => (text.match(re) || [])[1]?.trim() || null;
  return {
    grams: Number(pick(/; total filament used \[g\] = ([\d.]+)/)) || null,
    time: pick(/; estimated printing time \(normal mode\) = (.+)/),
    layers: Number(pick(/; total layer(?:s count| number)\s*[:=]\s*(\d+)/)) || null,
    material: pick(/; filament_type = (.+)/),
    color: pick(/; filament_colour = (.+)/),
    gramsPerFilament: pick(/; filament used \[g\] = (.+)/),
    layerHeight: Number(pick(/; layer_height = ([\d.]+)/)) || null,
    bedType: pick(/; curr_bed_type = (.+)/),
    bedTemp: Number(pick(/; first_layer_bed_temperature = (\d+)/)) || 0,
    nozzleTemp: Number(pick(/; first_layer_temperature = (\d+)/)) || 0,
  };
}

// Anycubic Slicer Next writes a "; paint_info" line that the Kobra X reads to
// report a file's colors; Orca doesn't, so add an equivalent one.
function injectPaintInfo(file, stats) {
  const info = usedColors(stats).map((c) => ({
    paint_index: c.index,
    paint_color: rgbFromHex(c.color),
    material_type: c.material,
    filament_used: c.grams,
  }));
  const line = `; paint_info = ${JSON.stringify(info)}\n`;
  const data = fs.readFileSync(file);
  const marker = data.indexOf('; HEADER_BLOCK_END');
  const at = marker >= 0 ? marker : 0;
  fs.writeFileSync(file, Buffer.concat([data.subarray(0, at), Buffer.from(line), data.subarray(at)]));
}

function run(bin, args, cwd) {
  return new Promise((resolve, reject) => {
    // Orca unpacks projects into its temp folder, so give each run its own: this
    // user can always write there, and it goes away with the slice.
    const tmp = path.join(cwd, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const env = { ...process.env, HOME: ORCA_HOME, XDG_CONFIG_HOME: path.join(ORCA_HOME, '.config'), TMPDIR: tmp, TMP: tmp, TEMP: tmp };
    const child = spawn(bin, args, { cwd, env });
    let out = '';
    const keep = (c) => { out += c; if (out.length > 200000) out = out.slice(-100000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, out }); });
  });
}

// One slice at a time: Orca is CPU and memory hungry.
let queue = Promise.resolve();
let busy = 0;

// The models to put on the plate, each with its copies: req.inputs, or the
// older single req.input + req.copies.
function plateModels(req) {
  const list = Array.isArray(req.inputs) && req.inputs.length ? req.inputs : [{ input: req.input, copies: req.copies }];
  if (list.length > 16) throw new Error('At most 16 different models fit in one slice.');
  const models = list.map((m) => {
    const input = insideData(m.input);
    if (!fs.existsSync(input)) throw new Error('Model file not found');
    if (!MODEL_EXT.test(input)) throw new Error('Unsupported model type');
    return { input, copies: Math.max(1, Math.min(64, Math.round(Number(m.copies) || 1))) };
  });
  const total = models.reduce((n, m) => n + m.copies, 0);
  if (total > 64) throw new Error(`That's ${total} objects. At most 64 fit on one plate.`);
  return { models, total };
}

async function slice(req) {
  const { models, total } = plateModels(req);
  const { vendor, machine } = req;
  if (!vendor || !machine) throw new Error('vendor and machine are required');

  const id = crypto.randomUUID();
  const dir = path.join(DATA_DIR, 'slices', id);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const machineCfg = store.resolve(vendor, 'machine', machine);
    const processCfg = store.resolve(vendor, 'process', req.process);
    const filamentCfg = store.resolve(vendor, 'filament', req.filament);
    applyOptions(processCfg, req.options);
    // Without an explicit plate the CLI uses Cool Plate and its (low) bed temps.
    const bedType = BED_TYPES.some((b) => b.value === req.bedType) ? req.bedType : store.defaultBedType(vendor, machine, req.filament);
    processCfg.curr_bed_type = bedType;
    machineCfg.curr_bed_type = bedType;
    const write = (name, cfg) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(cfg)); return p; };
    const m = write('machine.json', machineCfg);
    const p = write('process.json', processCfg);
    // A project keeps its own filaments and colors; anything else uses the one picked.
    const filaments = req.projectFilaments?.length
      ? projectFilamentPresets(req.projectFilaments, store.compatible(vendor, 'filament', machine), req.filament).map((p, i) => {
        const cfg = store.resolve(vendor, 'filament', p.preset);
        if (p.color) cfg.filament_colour = [p.color];
        return write(`filament_${i}.json`, cfg);
      })
      : [write('filament.json', filamentCfg)];

    if (req.options?.vase && total > 1) throw new Error(models.length > 1 ? 'Vase mode prints one model at a time. Slice the other models separately.' : 'Vase mode prints one model at a time. Set copies to 1.');
    if (req.projectFilaments?.length && total > 1) throw new Error(models.length > 1 ? "A project file prints the plate as it was saved, so it can't share a plate. Slice it on its own." : 'A project file prints the plate as it was saved. Set copies to 1, or add the copies in your slicer.');

    // Orca reads STEP only in its GUI, not the CLI, so mesh it to STL first.
    const converted = [];
    for (const [i, m] of models.entries()) {
      m.file = m.input;
      if (!/\.(step|stp)$/i.test(m.input)) continue;
      m.file = path.join(dir, `${i}_${path.basename(m.input).replace(/\.(step|stp)$/i, '.stl')}`);
      const conv = await run(STEP2STL_BIN, [m.input, m.file], dir);
      if (conv.code !== 0 || !fs.existsSync(m.file)) {
        // Prefer step2stl's own message over OpenCASCADE's (coloured) parser output.
        const lines = conv.out.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
        const why = (lines.filter((l) => l.startsWith('STEP error:')).pop() || lines.pop() || '').replace(/^STEP error:\s*/, '');
        const which = models.length > 1 ? ` ${path.basename(m.input)}` : '';
        throw new Error(`Couldn't convert the STEP file${which}: ${why || conv.signal || `exit ${conv.code}`}`);
      }
      converted.push(m.file);
    }

    // --repetitions is rejected by Orca 2.4.2's CLI; listing each model once per
    // copy and arranging gives the same result, and mixes models on one plate.
    const args = [
      '--datadir', path.join(ORCA_HOME, 'data'),
      '--slice', '0',
      '--arrange', '1',
      ...(req.orient ? ['--orient', '1'] : []),
      '--load-settings', `${m};${p}`,
      '--load-filaments', filaments.join(';'),
      '--outputdir', dir,
      ...models.flatMap((m) => Array(m.copies).fill(m.file)),
    ];
    const t0 = Date.now();
    const { code, signal, out } = await run(ORCA_BIN, args, dir);
    for (const file of converted) fs.rmSync(file, { force: true });
    const gcode = fs.readdirSync(dir).filter((n) => n.endsWith('.gcode')).sort()[0];
    if (!gcode) {
      // The reply carries only a summary; the full reason goes to the log.
      console.warn(`Slice ${id} failed (${signal || `exit ${code}`}). OrcaSlicer said:\n${out.split('\n').slice(-40).join('\n')}`);
      const reason = out.split('\n').map((l) => l.trim()).filter((l) => /error|invalid|not in range|fail|outside|collid|empty|unknown file|can not be parsed/i.test(l)).slice(-4).join(' · ');
      const hint = req.options?.vase ? ' Vase mode needs a model that is one solid part.' : '';
      throw new Error(`Slicing failed (${signal || `exit ${code}`})${reason ? `: ${reason}` : ''}.${hint}`);
    }
    const file = path.join(dir, gcode);
    const stats = gcodeStats(file);
    if (req.paintInfo) injectPaintInfo(file, stats);
    // Preview images for the printer's screen, in the sizes its profile asks for.
    let thumbnail = false;
    try { thumbnail = !!addThumbnails(file, machineCfg); } catch (err) { console.warn(`Thumbnail skipped: ${err.message}`); }
    return { id, output: file, seconds: Math.round((Date.now() - t0) / 1000), copies: total, models: models.length, stats: { ...stats, colors: usedColors(stats) }, thumbnail };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/health') return json(res, 200, { ok: true, version, busy, step: fs.existsSync(STEP2STL_BIN) });
    if (url.pathname === '/machines') return json(res, 200, store.machines());
    if (url.pathname === '/profiles') {
      const vendor = url.searchParams.get('vendor');
      const machine = url.searchParams.get('machine');
      store.resolve(vendor, 'machine', machine); // throws if unknown
      const processes = store.compatible(vendor, 'process', machine);
      const filaments = store.compatible(vendor, 'filament', machine);
      const filament = filaments.find((n) => /^Generic PLA\b/.test(n))
        || filaments.find((n) => /\bPLA\b/.test(n) && !/silk|matte|glow|high speed|hs|\+|cf|galaxy|metal|sparkle|luminous|color change/i.test(n))
        || filaments[0] || null;
      return json(res, 200, {
        machine,
        processes,
        filaments,
        imported: [...processes, ...filaments].filter((n) => store.isImported(vendor, processes.includes(n) ? 'process' : 'filament', n)),
        bedTypes: BED_TYPES,
        defaults: {
          bedType: store.defaultBedType(vendor, machine, filament),
          process: processes.find((n) => /^0\.20mm Standard/.test(n)) || processes[0] || null,
          filament,
        },
      });
    }
    if (url.pathname === '/profiles/imported') {
      const vendor = url.searchParams.get('vendor');
      const machine = url.searchParams.get('machine');
      store.resolve(vendor, 'machine', machine);
      const fits = { process: store.compatible(vendor, 'process', machine), filament: store.compatible(vendor, 'filament', machine) };
      return json(res, 200, store.importedList(vendor).filter((p) => fits[p.kind].includes(p.name)));
    }
    if (url.pathname === '/profiles/import' && req.method === 'POST') {
      const body = await readJson(req);
      const file = insideData(body.input);
      return json(res, 200, importPresets(store, USER_PROFILES_DIR, { vendor: body.vendor, machine: body.machine, file, originalName: body.name }));
    }
    if (url.pathname === '/profiles/remove' && req.method === 'POST') {
      const body = await readJson(req);
      removePreset(store, USER_PROFILES_DIR, body);
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/slice' && req.method === 'POST') {
      const body = await readJson(req);
      busy++;
      const job = queue.then(() => slice(body));
      queue = job.catch(() => {});
      try { return json(res, 200, await job); } finally { busy--; }
    }
    if (url.pathname === '/cleanup' && req.method === 'POST') {
      const { id } = await readJson(req);
      if (!/^[0-9a-f-]{36}$/.test(id || '')) throw new Error('bad id');
      fs.rmSync(path.join(DATA_DIR, 'slices', id), { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }
    json(res, 404, { error: 'Not found' });
  } catch (err) {
    json(res, 400, { error: err.message });
  }
});

fs.mkdirSync(path.join(ORCA_HOME, 'data'), { recursive: true });
if (require.main === module) {
  server.listen(PORT, () => console.log(`Slicer service (OrcaSlicer ${version}) on :${PORT}`));
}

module.exports = { slice, store };
