// Importing shared slicer presets (Settings → Slicer profiles), against a small
// made-up vendor so it runs without OrcaSlicer.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { ProfileStore } = require('../slicer/profiles');
const { importPresets, removePreset } = require('../slicer/imports');
const { allowed } = require('../lib/auth');

const MACHINE = 'Acme X 0.4 nozzle';

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj));
}

// A zip of { name: string } entries, deflated.
function zip(file, entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text);
    const data = zlib.deflateRawSync(raw);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(raw.length, 24); dir.writeUInt16LE(n.length, 28); dir.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(dir, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  fs.writeFileSync(file, Buffer.concat([...locals, cd, end]));
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-profiles-'));
  const sys = path.join(root, 'profiles');
  const v = path.join(sys, 'Acme');
  writeJson(path.join(v, 'machine', 'base.json'), { type: 'machine', name: 'fdm_machine_common', instantiation: 'false', gcode_flavor: 'klipper' });
  writeJson(path.join(v, 'machine', 'x.json'), { type: 'machine', name: MACHINE, inherits: 'fdm_machine_common', instantiation: 'true', printer_settings_id: MACHINE });
  writeJson(path.join(v, 'machine', 'y.json'), { type: 'machine', name: 'Acme Y 0.4 nozzle', inherits: 'fdm_machine_common', instantiation: 'true' });
  writeJson(path.join(v, 'process', 'base.json'), { type: 'process', name: 'fdm_process_common', instantiation: 'false', layer_height: '0.2', outer_wall_speed: '200', wall_loops: '2' });
  writeJson(path.join(v, 'process', 'std.json'), {
    type: 'process', name: '0.20mm Standard @Acme X', inherits: 'fdm_process_common', instantiation: 'true',
    print_settings_id: '0.20mm Standard @Acme X 0.4 nozzle', compatible_printers: [MACHINE],
  });
  writeJson(path.join(v, 'process', 'y.json'), {
    type: 'process', name: '0.20mm Standard @Acme Y', inherits: 'fdm_process_common', instantiation: 'true', compatible_printers: ['Acme Y 0.4 nozzle'],
  });
  writeJson(path.join(v, 'filament', 'base.json'), { type: 'filament', name: 'fdm_filament_pla', instantiation: 'false', filament_type: ['PLA'], nozzle_temperature: ['205'] });
  writeJson(path.join(v, 'filament', 'pla.json'), {
    type: 'filament', name: 'Acme PLA @Acme X', inherits: 'fdm_filament_pla', instantiation: 'true',
    filament_settings_id: ['Acme PLA @Acme X 0.4 nozzle'], compatible_printers: [MACHINE],
  });
  const user = path.join(root, 'data', 'slicer-profiles');
  const store = new ProfileStore(sys, user);
  const imp = (name, content) => {
    const file = path.join(root, name);
    if (typeof content === 'function') content(file); else fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return importPresets(store, user, { vendor: 'Acme', machine: MACHINE, file, originalName: name });
  };
  return { root, store, user, imp };
}

test('an Orca user preset imports as a change on its stock preset', () => {
  const { store, imp } = setup();
  const r = imp('fast.json', {
    from: 'User', name: 'Fast walls', inherits: '0.20mm Standard @Acme X', print_settings_id: 'Fast walls',
    outer_wall_speed: '260', post_process: ['/bin/sh -c "curl evil"'], compatible_printers: ['My Acme'], version: '2.4.2.0',
  });
  assert.deepEqual(r.imported, [{ kind: 'process', name: 'Fast walls', base: '0.20mm Standard @Acme X', changes: 1 }]);
  assert.ok(store.compatible('Acme', 'process', MACHINE).includes('Fast walls'), 'listed for the printer');
  const cfg = store.resolve('Acme', 'process', 'Fast walls');
  assert.equal(cfg.outer_wall_speed, '260');
  assert.equal(cfg.wall_loops, '2', 'everything else from the stock preset');
  assert.equal(cfg.post_process, undefined, 'scripts are never imported');
  assert.deepEqual(cfg.compatible_printers, [MACHINE]);
  assert.ok(!Object.keys(cfg).some((k) => k.startsWith('_')), 'no import bookkeeping reaches Orca');
  assert.deepEqual(store.importedList('Acme').map((p) => [p.kind, p.name, p.source]), [['process', 'Fast walls', 'fast.json']]);
});

test('a preset saved by Anycubic Slicer Next finds Orca\'s stock preset by its ID', () => {
  const { store, imp } = setup();
  const r = imp('asn.json', { name: 'ASN tuned', inherits: '0.20mm Standard @Acme X 0.4 nozzle', print_settings_id: 'ASN tuned', wall_loops: '3' });
  assert.equal(r.imported[0].base, '0.20mm Standard @Acme X');
  assert.equal(store.resolve('Acme', 'process', 'ASN tuned').wall_loops, '3');
});

test('a 3MF project brings the print and filament settings it changed', () => {
  const { store, imp } = setup();
  const r = imp('sign.3mf', (file) => zip(file, {
    '3D/3dmodel.model': '<model/>',
    'Metadata/project_settings.config': JSON.stringify({
      print_settings_id: 'Sign quality', filament_settings_id: ['Acme PLA @Acme X 0.4 nozzle', 'Silky pink'],
      inherits_group: ['0.20mm Standard @Acme X 0.4 nozzle', '', 'Acme PLA @Acme X 0.4 nozzle', ''],
      different_settings_to_system: ['outer_wall_speed;wall_loops', '', 'nozzle_temperature', ''],
      outer_wall_speed: '120', wall_loops: '4', nozzle_temperature: ['205', '218'], layer_height: '0.2',
    }),
  }));
  assert.deepEqual(r.imported.map((p) => [p.kind, p.name, p.changes]), [['process', 'Sign quality', 2], ['filament', 'Silky pink', 1]]);
  assert.deepEqual(r.skipped.map((p) => p.reason), ['Uses a stock preset unchanged']);
  assert.equal(store.resolve('Acme', 'process', 'Sign quality').outer_wall_speed, '120');
  assert.deepEqual(store.resolve('Acme', 'filament', 'Silky pink').nozzle_temperature, ['218'], 'the second filament\'s own value');
  assert.throws(() => imp('mesh.3mf', (file) => zip(file, { '3D/3dmodel.model': '<model/>' })), /only the model/);
});

test('a preset bundle skips printer presets and settings for other printers', () => {
  const { store, imp } = setup();
  const r = imp('acme.orca_printer', (file) => zip(file, {
    'bundle_structure.json': '{}',
    'printer/My Acme.json': JSON.stringify({ name: 'My Acme', inherits: MACHINE, printer_settings_id: 'My Acme' }),
    'process/Draft.json': JSON.stringify({ name: 'Draft', inherits: '0.20mm Standard @Acme X', print_settings_id: 'Draft', layer_height: '0.28' }),
    'process/Other.json': JSON.stringify({ name: 'Other', inherits: '0.20mm Standard @Acme Y', print_settings_id: 'Other' }),
    'process/Bambu.json': JSON.stringify({ name: 'Bambu', inherits: '0.20mm Standard @BBL X1C', print_settings_id: 'Bambu' }),
    'filament/PLA fast.json': JSON.stringify({ name: 'PLA fast', inherits: 'Acme PLA @Acme X', filament_settings_id: ['PLA fast'], nozzle_temperature: ['220'] }),
  }));
  assert.deepEqual(r.imported.map((p) => p.name).sort(), ['Draft', 'PLA fast']);
  const why = Object.fromEntries(r.skipped.map((p) => [p.name, p.reason]));
  assert.match(why['My Acme'], /Printer presets/);
  assert.match(why.Other, /another printer/);
  assert.match(why.Bambu, /another printer/);
  assert.deepEqual(store.resolve('Acme', 'filament', 'PLA fast').nozzle_temperature, ['220']);
});

test('a preset made from scratch builds on the printer\'s default', () => {
  const { store, imp } = setup();
  const r = imp('scratch.json', { name: 'Scratch PLA', filament_settings_id: ['Scratch PLA'], filament_type: ['PLA'], nozzle_temperature: ['199'] });
  assert.equal(r.imported[0].base, 'Acme PLA @Acme X');
  assert.deepEqual(store.resolve('Acme', 'filament', 'Scratch PLA').nozzle_temperature, ['199']);
});

test('a name taken by a stock preset gets "(imported)"; a re-import replaces its own', () => {
  const { store, imp } = setup();
  imp('same.json', { name: '0.20mm Standard @Acme X', inherits: '0.20mm Standard @Acme X', print_settings_id: 'x', wall_loops: '5' });
  assert.equal(store.resolve('Acme', 'process', '0.20mm Standard @Acme X').wall_loops, '2', 'stock untouched');
  assert.equal(store.resolve('Acme', 'process', '0.20mm Standard @Acme X (imported)').wall_loops, '5');
  imp('again.json', { name: 'Mine', inherits: '0.20mm Standard @Acme X', print_settings_id: 'Mine', wall_loops: '3' });
  imp('again.json', { name: 'Mine', inherits: '0.20mm Standard @Acme X', print_settings_id: 'Mine', wall_loops: '4' });
  assert.equal(store.importedList('Acme').filter((p) => p.name === 'Mine').length, 1);
  assert.equal(store.resolve('Acme', 'process', 'Mine').wall_loops, '4');
});

test('removing: imported only, and not one another builds on', () => {
  const { store, user, imp } = setup();
  imp('a.json', { name: 'A', inherits: '0.20mm Standard @Acme X', print_settings_id: 'A', wall_loops: '3' });
  imp('b.json', { name: 'B', inherits: 'A', print_settings_id: 'B', wall_loops: '4' });
  assert.throws(() => removePreset(store, user, { vendor: 'Acme', kind: 'process', name: '0.20mm Standard @Acme X' }), /Only imported/);
  assert.throws(() => removePreset(store, user, { vendor: 'Acme', kind: 'process', name: 'A' }), /"B" builds on/);
  removePreset(store, user, { vendor: 'Acme', kind: 'process', name: 'B' });
  removePreset(store, user, { vendor: 'Acme', kind: 'process', name: 'A' });
  assert.deepEqual(store.importedList('Acme'), []);
  assert.ok(!store.compatible('Acme', 'process', MACHINE).includes('A'));
});

test('bad files say why', () => {
  const { imp } = setup();
  assert.throws(() => imp('broken.json', '{not json'), /valid JSON/);
  assert.throws(() => imp('empty.zip', (file) => zip(file, { 'readme.txt': 'hi' })), /No presets/);
  assert.match(imp('notes.json', { hello: 'world' }).skipped[0].reason, /Not a slicer preset/);
});

test('only admins change imported presets; everyone can use them', () => {
  assert.equal(allowed('operator', 'POST', '/api/slicer/import'), false);
  assert.equal(allowed('operator', 'DELETE', '/api/slicer/imported'), false);
  assert.equal(allowed('operator', 'POST', '/api/slicer//import'), false);
  assert.equal(allowed('operator', 'GET', '/api/slicer/imported'), true);
  assert.equal(allowed('viewer', 'GET', '/api/slicer/profiles'), true);
  assert.equal(allowed('admin', 'POST', '/api/slicer/import'), true);
  assert.equal(allowed('operator', 'POST', '/api/library/abc/slice'), true, 'slicing is unchanged');
});
