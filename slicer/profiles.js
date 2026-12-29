// Reads OrcaSlicer's bundled vendor profiles and resolves their "inherits"
// chains into complete, standalone presets the CLI can load directly.
const fs = require('node:fs');
const path = require('node:path');

class ProfileStore {
  // userDir holds imported presets, laid out like Orca's: <vendor>/<kind>/*.json.
  constructor(profilesDir, userDir = null) {
    this.dir = profilesDir;
    this.userDir = userDir;
    this.byVendor = new Map(); // vendor -> { machine: Map, process: Map, filament: Map }
  }

  // Forgets what was read, after presets are imported or removed.
  reload() {
    this.byVendor.clear();
    this.machineList = null;
  }

  vendor(name) {
    if (this.byVendor.has(name)) return this.byVendor.get(name);
    const sets = { machine: new Map(), process: new Map(), filament: new Map() };
    for (const kind of Object.keys(sets)) {
      const dir = path.join(this.dir, name, kind);
      if (!fs.existsSync(dir)) continue;
      for (const f of walk(dir)) {
        try {
          const json = JSON.parse(fs.readFileSync(f, 'utf8'));
          if (json.name) sets[kind].set(json.name, json);
        } catch { /* skip unreadable */ }
      }
      // Imported presets, which never replace a stock one of the same name.
      const mine = this.userDir && path.join(this.userDir, name, kind);
      if (mine && fs.existsSync(mine)) {
        for (const f of walk(mine)) {
          try {
            const json = JSON.parse(fs.readFileSync(f, 'utf8'));
            if (json.name && !sets[kind].has(json.name)) sets[kind].set(json.name, { ...json, _user: true });
          } catch { /* skip unreadable */ }
        }
      }
    }
    // Generic parents (fdm_filament_pla etc.) live in the OrcaFilamentLibrary / BBL bundles too.
    this.byVendor.set(name, sets);
    return sets;
  }

  lookup(vendor, kind, name) {
    for (const v of [vendor, 'OrcaFilamentLibrary']) {
      const hit = this.vendor(v)[kind].get(name);
      if (hit) return hit;
    }
    return null;
  }

  // Merges parent -> child, dropping bookkeeping keys the CLI doesn't need.
  resolve(vendor, kind, name, seen = new Set()) {
    if (seen.has(name)) throw new Error(`Inheritance loop at ${name}`);
    seen.add(name);
    const own = this.lookup(vendor, kind, name);
    if (!own) throw new Error(`Orca ${kind} profile not found: ${name}`);
    const parent = own.inherits ? this.resolve(vendor, kind, own.inherits, seen) : {};
    const merged = { ...parent, ...own };
    delete merged.inherits;
    for (const key of Object.keys(merged)) if (key.startsWith('_')) delete merged[key];
    merged.name = own.name;
    // "system" makes the CLI use this name for compatible_printers checks;
    // a "User" preset would be looked up by its (now removed) inherits.
    merged.from = 'system';
    merged.instantiation = 'true';
    if (kind === 'machine') fixMachine(merged);
    return merged;
  }

  // A preset's name from the name or ID another slicer saved it under (Anycubic
  // Slicer Next calls Orca's "0.20mm Standard @Anycubic Kobra X" by its ID,
  // "0.20mm Standard @Anycubic Kobra X 0.4 nozzle"). Null if this vendor has none.
  findName(vendor, kind, id) {
    if (this.lookup(vendor, kind, id)) return this.lookup(vendor, kind, id).name;
    const idKey = { process: 'print_settings_id', filament: 'filament_settings_id', machine: 'printer_settings_id' }[kind];
    for (const v of [vendor, 'OrcaFilamentLibrary']) {
      for (const [name, json] of this.vendor(v)[kind]) {
        if (json.instantiation === 'true' && [].concat(json[idKey] ?? [], json.renamed_from ?? []).includes(id)) return name;
      }
    }
    return null;
  }

  isStock(vendor, kind, name) {
    const hit = this.lookup(vendor, kind, name);
    return !!hit && !hit._user;
  }

  isImported(vendor, kind, name) {
    return !!this.vendor(vendor)[kind].get(name)?._user;
  }

  // Imported presets of a vendor: [{ kind, name, inherits, source, at, machine }].
  importedList(vendor) {
    const out = [];
    for (const kind of ['process', 'filament']) {
      for (const [name, json] of this.vendor(vendor)[kind]) {
        if (json._user) out.push({ kind, name, inherits: json.inherits || null, ...(json._imported || {}) });
      }
    }
    return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  // The stock preset a printer starts with: 0.20mm Standard, or PLA (or the
  // given filament type) for filaments.
  defaultFor(vendor, kind, machineName, filamentType = null) {
    const names = this.compatible(vendor, kind, machineName).filter((n) => !this.isImported(vendor, kind, n));
    if (kind === 'process') return names.find((n) => /^0\.20mm Standard/.test(n)) || names[0] || null;
    const type = String(filamentType || 'PLA');
    const typeOf = (n) => { try { return [].concat(this.resolve(vendor, 'filament', n).filament_type ?? [])[0]; } catch { return null; } };
    const ofType = names.filter((n) => typeOf(n) === type);
    return ofType.find((n) => /^Generic\b/.test(n)) || ofType.find((n) => !/silk|matte|glow|high speed|\+|cf/i.test(n)) || ofType[0] || names[0] || null;
  }

  // The plate type the GUI would pick: the printer model's default_bed_type.
  // The CLI otherwise defaults to Cool Plate, whose filament bed temps are low
  // (e.g. 35 °C for Anycubic PLA), so beds barely heat.
  // Printers that name no default (e.g. Prusa) get the plate the filament has
  // temperatures for, so Orca doesn't fall back to its built-in 45 °C.
  defaultBedType(vendor, machineName, filamentName) {
    const machine = this.resolve(vendor, 'machine', machineName);
    const modelName = machine.printer_model;
    const dir = path.join(this.dir, vendor, 'machine');
    if (modelName && fs.existsSync(dir)) {
      for (const f of walk(dir)) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          if (j.type === 'machine_model' && j.name === modelName && j.default_bed_type) return j.default_bed_type;
        } catch { /* skip */ }
      }
    }
    if (machine.default_bed_type) return machine.default_bed_type;
    let fil = {};
    try { if (filamentName) fil = this.resolve(vendor, 'filament', filamentName); } catch { /* unknown filament */ }
    const has = (key) => Number([].concat(fil[key] ?? [])[0]) > 0;
    if (!has('textured_plate_temp') && has('hot_plate_temp')) return 'High Temp Plate';
    return 'Textured PEI Plate';
  }

  // Every printer preset a user can pick, grouped by vendor:
  // [{ vendor, machines: [name, ...] }]. Read once, it's ~1000 files.
  machines() {
    if (this.machineList) return this.machineList;
    const out = [];
    for (const vendor of fs.readdirSync(this.dir)) {
      const dir = path.join(this.dir, vendor, 'machine');
      if (vendor === 'OrcaFilamentLibrary' || !fs.existsSync(dir)) continue;
      const names = [];
      for (const f of walk(dir)) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          if (j.type === 'machine' && j.instantiation === 'true' && j.name) names.push(j.name);
        } catch { /* skip unreadable */ }
      }
      if (names.length) out.push({ vendor, machines: names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) });
    }
    this.machineList = out.sort((a, b) => a.vendor.localeCompare(b.vendor));
    return this.machineList;
  }

  // Presets that list `machineName` in compatible_printers (or inherit a list that does).
  compatible(vendor, kind, machineName) {
    const own = this.matching(vendor, kind, machineName, false);
    if (own.length || kind !== 'filament') return own;
    // Vendors without filaments of their own (Voron, Custom, ...) use Orca's
    // shared library, whose presets have no printer list: they fit any printer.
    return this.matching('OrcaFilamentLibrary', kind, machineName, true);
  }

  matching(vendor, kind, machineName, unlistedFitsAll) {
    const out = [];
    for (const [name, json] of this.vendor(vendor)[kind]) {
      if (json.instantiation !== 'true') continue;
      let compat;
      try { compat = this.resolve(vendor, kind, name).compatible_printers; } catch { continue; }
      const listed = Array.isArray(compat) && compat.length > 0;
      if (listed ? compat.includes(machineName) : unlistedFitsAll) out.push(name);
    }
    return out.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }
}

// The GUI tolerates some out-of-range values in vendor profiles that the CLI
// validates strictly. E.g. the Kobra X profile sets cut retraction to 0 while
// the feature is off; the CLI wants 10..18 regardless.
function fixMachine(m) {
  const off = (v) => v == null || v === '0' || (Array.isArray(v) && v.every((x) => x === '0'));
  if (off(m.enable_long_retraction_when_cut) && Array.isArray(m.retraction_distances_when_cut)) {
    m.retraction_distances_when_cut = m.retraction_distances_when_cut.map((v) => (Number(v) >= 10 && Number(v) <= 18 ? v : '18'));
  }
}

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.name.endsWith('.json')) yield p;
  }
}

module.exports = { ProfileStore };
