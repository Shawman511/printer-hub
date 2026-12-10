// Imports slicer presets people share (Orca user presets, Orca preset bundles,
// and the print settings saved in a .3mf project) as presets of one printer.
// Each imported preset builds on a stock preset of that printer, so it holds only
// what it changes and always slices with a complete set of settings.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const KINDS = ['process', 'filament'];
const MAX_FILE = 64 * 1024 * 1024;
const MAX_ENTRY = 8 * 1024 * 1024;
const NAME_MAX = 120;
// Settings an imported preset may not carry. post_process runs programs on the
// slicer's machine; the rest are the preset's identity, which the import sets.
const DROP = new Set([
  'post_process', 'inherits', 'name', 'from', 'instantiation', 'setting_id', 'base_id', 'filament_id',
  'compatible_printers', 'compatible_printers_condition', 'compatible_prints', 'compatible_prints_condition',
  'is_custom_defined', 'version', 'type', 'print_settings_id', 'filament_settings_id', 'printer_settings_id',
  'inherits_group', 'different_settings_to_system', 'renamed_from', 'user_id', 'updated_time',
]);

// Every file in a zip, by name (only small ones; presets are a few KB).
function readZip(file) {
  const buf = fs.readFileSync(file);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('Not a zip file');
  const entries = new Map();
  let p = buf.readUInt32LE(end + 16);
  const count = buf.readUInt16LE(end + 10);
  for (let i = 0; i < count && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(p + 10);
    const packed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const offset = buf.readUInt32LE(p + 42);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (packed > MAX_ENTRY || name.endsWith('/')) continue;
    const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    const data = buf.subarray(start, start + packed);
    entries.set(name, method === 8 ? zlib.inflateRawSync(data) : data);
  }
  return entries;
}

// process / filament / machine, from Orca's own markers.
function kindOf(j) {
  if (['process', 'filament', 'machine'].includes(j.type)) return j.type;
  if (j.print_settings_id != null) return 'process';
  if (j.filament_settings_id != null) return 'filament';
  if (j.printer_settings_id != null) return 'machine';
  return null;
}

const one = (v) => (Array.isArray(v) ? v[0] : v);

// One preset as {kind, name, base, settings} from an Orca preset JSON.
function fromPresetJson(j, label) {
  const kind = kindOf(j);
  const name = String(j.name || one(j.print_settings_id) || one(j.filament_settings_id) || label || '').trim();
  return { kind, name, base: j.inherits ? String(j.inherits) : null, settings: j };
}

// The process and filament presets a slicer project was saved with: each one's
// stock preset plus the settings the project changed from it.
function fromProject(cfg, label) {
  const out = [];
  const groups = Array.isArray(cfg.inherits_group) ? cfg.inherits_group : [];
  const diffs = Array.isArray(cfg.different_settings_to_system) ? cfg.different_settings_to_system : [];
  const keys = (i) => String(diffs[i] || '').split(';').map((k) => k.trim()).filter(Boolean);
  const proc = String(cfg.print_settings_id || '');
  if (proc) {
    const changed = keys(0);
    const settings = Object.fromEntries(changed.filter((k) => k in cfg).map((k) => [k, cfg[k]]));
    out.push({ kind: 'process', name: groups[0] ? proc : `${proc} (${label})`, base: groups[0] || proc, settings, unchanged: !changed.length });
  }
  const fils = Array.isArray(cfg.filament_settings_id) ? cfg.filament_settings_id : [];
  fils.forEach((fil, i) => {
    const changed = keys(1 + i);
    const settings = Object.fromEntries(changed.filter((k) => k in cfg).map((k) => [k, Array.isArray(cfg[k]) ? [cfg[k][i] ?? cfg[k][0]] : cfg[k]]));
    const base = groups[1 + i] || fil;
    out.push({ kind: 'filament', name: groups[1 + i] ? fil : `${fil} (${label})`, base, settings, unchanged: !changed.length });
  });
  return out;
}

// Everything importable in one uploaded file.
function readPresets(file, originalName) {
  if (fs.statSync(file).size > MAX_FILE) throw new Error('That file is too big to be a preset');
  const label = path.basename(originalName || file).replace(/\.[^.]+$/, '');
  const ext = path.extname(originalName || file).toLowerCase();
  const parse = (buf, what) => {
    try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error(`${what} isn't valid JSON`); }
  };
  if (ext === '.json') {
    const j = parse(fs.readFileSync(file), 'The file');
    return (Array.isArray(j) ? j : [j]).map((p) => fromPresetJson(p, label));
  }
  const zip = readZip(file);
  if (ext === '.3mf' || zip.has('Metadata/project_settings.config')) {
    const raw = zip.get('Metadata/project_settings.config');
    if (!raw) throw new Error('This 3MF has no slicer settings in it, only the model');
    return fromProject(parse(raw, 'The project settings'), label);
  }
  // Orca preset bundles (.orca_printer, .orca_filament) and plain zips of presets.
  const out = [];
  for (const [name, buf] of zip) {
    if (!name.endsWith('.json') || path.basename(name) === 'bundle_structure.json') continue;
    out.push(fromPresetJson(parse(buf, name), path.basename(name, '.json')));
  }
  if (!out.length) throw new Error('No presets found in that file');
  return out;
}

const cleanName = (s) => String(s).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
const fileFor = (name) => `${crypto.createHash('sha1').update(name).digest('hex').slice(0, 16)}.json`;

function validSettings(settings) {
  const out = {};
  for (const [k, v] of Object.entries(settings || {})) {
    if (DROP.has(k) || k.startsWith('_') || !/^[a-z0-9_]+$/i.test(k)) continue;
    const ok = typeof v === 'string' || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
    if (ok) out[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

// Imports a file's presets for one printer. Returns what was added and what wasn't, and why.
function importPresets(store, userDir, { vendor, machine, file, originalName }) {
  store.resolve(vendor, 'machine', machine); // throws for an unknown printer
  const imported = [];
  const skipped = [];
  for (const p of readPresets(file, originalName)) {
    const label = p.name || '(unnamed)';
    if (p.kind === 'machine') { skipped.push({ name: label, reason: 'Printer presets aren\'t imported, only print and filament settings' }); continue; }
    if (!KINDS.includes(p.kind)) { skipped.push({ name: label, reason: 'Not a slicer preset' }); continue; }
    if (p.unchanged) { skipped.push({ name: label, kind: p.kind, reason: 'Uses a stock preset unchanged' }); continue; }
    const settings = validSettings(p.settings);
    // Builds on the stock preset it was made from; one made from scratch builds on this printer's default.
    let base = p.base && store.findName(vendor, p.kind, p.base);
    if (p.base && !base) {
      skipped.push({ name: label, kind: p.kind, reason: `Made for another printer (based on "${p.base}")` });
      continue;
    }
    if (!base) base = store.defaultFor(vendor, p.kind, machine, settings.filament_type ? one(settings.filament_type) : null);
    if (!base) { skipped.push({ name: label, kind: p.kind, reason: 'No stock preset of this printer to build on' }); continue; }
    if (!store.compatible(vendor, p.kind, machine).includes(base)) {
      skipped.push({ name: label, kind: p.kind, reason: `Made for another printer (based on "${base}")` });
      continue;
    }
    let name = cleanName(label) || cleanName(`${base} (imported)`);
    if (store.isStock(vendor, p.kind, name)) name = cleanName(`${name} (imported)`);
    const preset = {
      type: p.kind,
      name,
      inherits: base,
      instantiation: 'true',
      ...settings,
      ...(p.kind === 'process' ? { print_settings_id: name } : { filament_settings_id: [name] }),
      _imported: { source: cleanName(originalName || path.basename(file)), at: new Date().toISOString(), machine },
    };
    const dir = path.join(userDir, vendor, p.kind);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fileFor(name)), JSON.stringify(preset, null, 2));
    imported.push({ kind: p.kind, name, base, changes: Object.keys(settings).length });
  }
  store.reload();
  const seen = new Set();
  const notes = skipped.filter((p) => !seen.has(`${p.name}|${p.reason}`) && seen.add(`${p.name}|${p.reason}`));
  return { imported, skipped: notes };
}

function removePreset(store, userDir, { vendor, kind, name }) {
  if (!KINDS.includes(kind)) throw new Error('Unknown preset kind');
  if (!store.isImported(vendor, kind, name)) throw new Error('Only imported presets can be removed');
  const used = KINDS.flatMap((k) => store.importedList(vendor).filter((p) => p.kind === k && p.inherits === name));
  if (used.length) throw new Error(`"${used[0].name}" builds on this preset. Remove it first.`);
  fs.rmSync(path.join(userDir, vendor, kind, fileFor(name)), { force: true });
  store.reload();
}

module.exports = { importPresets, removePreset, readPresets, readZip };
