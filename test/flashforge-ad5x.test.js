// FlashForge AD5X: material station, multi-color starts and slot commands.
// The replies are shaped like a real AD5X's (firmware 3.1.8-1.1.1), trimmed.
const test = require('node:test');
const assert = require('node:assert');
const { FlashForgeDriver } = require('../drivers/flashforge');
const { checkFile } = require('../lib/compat');

const slot = (slotId, materialName, materialColor, hasFilament = true) => ({ slotId, materialName, materialColor, hasFilament });

function ad5xDetail(extra = {}) {
  return {
    name: 'AD5X', pid: 38, firmwareVersion: '3.1.8-1.1.1', status: 'ready', errorCode: '',
    hasMatlStation: true, lightStatus: 'open', rightTemp: 25, rightTargetTemp: 0, platTemp: 23, platTargetTemp: 0,
    indepMatlInfo: { materialColor: '', materialName: '?', stateAction: 0, stateStep: 0 },
    matlStationInfo: {
      currentLoadSlot: 0, currentSlot: 0, slotCnt: 4, stateAction: 0, stateStep: 0,
      slotInfos: [slot(1, 'PLA', '#161616'), slot(2, 'PETG', '#7C4B00'), slot(3, 'PLA', '#F72224'), slot(4, '', '', false)],
    },
    ...extra,
  };
}

const gcodeList = {
  code: 0,
  gcodeList: ['sign.3mf', 'cube.gcode'],
  gcodeListDetail: [
    { gcodeFileName: 'sign.3mf', useMatlStation: true, gcodeToolCnt: 2, gcodeToolDatas: [
      { toolId: 0, materialName: 'PLA', materialColor: '#FF0000', filamentWeight: 12.5, slotId: 0 },
      { toolId: 1, materialName: 'PLA', materialColor: '#000000', filamentWeight: 3.25, slotId: 0 },
    ] },
    { gcodeFileName: 'cube.gcode', useMatlStation: false, gcodeToolCnt: 0, gcodeToolDatas: [] },
  ],
};

// A driver whose HTTP calls go to a stub; returns the driver and what it sent.
async function stubbed(detail = ad5xDetail()) {
  const d = new FlashForgeDriver({ id: 'ad5x', name: 'AD5X', host: '127.0.0.1', serialNumber: 'SN1', checkCode: 'abc' });
  const sent = [];
  d.replies = { '/detail': () => ({ code: 0, detail: detail }), '/gcodeList': () => gcodeList };
  d.post = async (path, body = {}) => {
    sent.push({ path, body });
    const reply = d.replies[path];
    return reply ? reply() : { code: 0 };
  };
  await d.pollHttp();
  sent.length = 0;
  return { d, sent };
}

test('AD5X: status shows the material station’s slots', async () => {
  const { d } = await stubbed();
  assert.equal(d.state.model, 'AD5X');
  assert.equal(d.state.firmware, '3.1.8-1.1.1');
  assert.deepEqual(d.state.slots, [
    { index: 0, color: [22, 22, 22], type: 'PLA', ready: true, active: false },
    { index: 1, color: [124, 75, 0], type: 'PETG', ready: true, active: false },
    { index: 2, color: [247, 34, 36], type: 'PLA', ready: true, active: false },
    { index: 3, color: [0, 0, 0], type: '', ready: false, active: false },
  ]);
  assert.deepEqual(d.state.capabilities.control.slots, { load: true, unload: true, config: true });
  assert.deepEqual(d.state.station, { stage: null });
});

test('AD5X: a load in progress is shown', async () => {
  const detail = ad5xDetail({ status: 'busy' });
  Object.assign(detail.matlStationInfo, { stateAction: 1, stateStep: 2, currentLoadSlot: 2, currentSlot: 2 });
  const { d } = await stubbed(detail);
  assert.deepEqual(d.state.station, { stage: 'Loading slot 2' });
});

// As a real AD5X reported it after a load and after an unload: currentSlot
// stays on the last slot used, so only hasRightFilament + currentLoadSlot count.
test('AD5X: the loaded slot is the one at the nozzle, not the last one used', async () => {
  const loaded = ad5xDetail({ hasRightFilament: true });
  Object.assign(loaded.matlStationInfo, { currentLoadSlot: 3, currentSlot: 3, stateStep: 6 });
  let { d } = await stubbed(loaded);
  assert.deepEqual(d.state.slots.map((s) => s.active), [false, false, true, false]);

  const unloaded = ad5xDetail({ hasRightFilament: false });
  Object.assign(unloaded.matlStationInfo, { currentLoadSlot: 0, currentSlot: 3, stateStep: 6 });
  ({ d } = await stubbed(unloaded));
  assert.deepEqual(d.state.slots.map((s) => s.active), [false, false, false, false]);
});

test('Adventurer 5M: no material station, no slot controls', async () => {
  const { d } = await stubbed({ name: 'Adventurer 5M Pro', status: 'ready', lightStatus: 'open' });
  assert.equal(d.state.slots, null);
  assert.equal(d.state.capabilities.control.slots, undefined);
  await assert.rejects(d.control({ action: 'slot', op: 'load', slot: 0 }), /no filament slots/);
});

test('AD5X: print options suggest a slot of the same material and closest color', async () => {
  const { d } = await stubbed();
  const opts = await d.printOptions('sign.3mf');
  assert.deepEqual(opts.colors, [
    { index: 0, color: [255, 0, 0], material: 'PLA', grams: 12.5, slot: 2 }, // red PLA
    { index: 1, color: [0, 0, 0], material: 'PLA', grams: 3.25, slot: 0 }, // black PLA, not the brown PETG
  ]);
  assert.equal(opts.slots.length, 4);
  assert.deepEqual((await d.printOptions('cube.gcode')).colors, []); // sliced without the station
  await assert.rejects(d.printOptions('old.3mf'), /10 most recent files/);
});

test('AD5X: starting a print sends the chosen slots', async () => {
  const { d, sent } = await stubbed();
  await d.startPrint('sign.3mf', { mapping: { 0: 2, 1: 0 }, autoLevel: true });
  const start = sent.find((s) => s.path === '/printGcode');
  assert.deepEqual(start.body, {
    fileName: 'sign.3mf',
    levelingBeforePrint: true,
    flowCalibration: false,
    firstLayerInspection: false,
    timeLapseVideo: false,
    useMatlStation: true,
    gcodeToolCnt: 2,
    materialMappings: [
      { toolId: 0, slotId: 3, materialName: 'PLA', toolMaterialColor: '#FF0000', slotMaterialColor: '#F72224' },
      { toolId: 1, slotId: 1, materialName: 'PLA', toolMaterialColor: '#000000', slotMaterialColor: '#161616' },
    ],
  });

  sent.length = 0;
  await assert.rejects(d.startPrint('sign.3mf', { mapping: { 0: 3, 1: 0 } }), /Slot 4 has no filament/);
  assert.equal(sent.some((s) => s.path === '/printGcode'), false);

  await d.startPrint('cube.gcode', {}); // single spool: no station
  const plain = sent.find((s) => s.path === '/printGcode');
  assert.equal(plain.body.useMatlStation, false);
  assert.deepEqual(plain.body.materialMappings, []);
});

test('Adventurer 5M: starting a print is unchanged', async () => {
  const { d, sent } = await stubbed({ name: 'Adventurer 5M', status: 'ready' });
  await d.startPrint('cube.gcode', { autoLevel: false });
  assert.deepEqual(sent, [{ path: '/printGcode', body: { fileName: 'cube.gcode', levelingBeforePrint: false } }]);
});

function loadedDetail(slotId) {
  const detail = ad5xDetail({ hasRightFilament: true });
  Object.assign(detail.matlStationInfo, { currentLoadSlot: slotId, currentSlot: slotId });
  return detail;
}

test('AD5X: slot load, unload, stop and material commands', async () => {
  const { d, sent } = await stubbed();
  await d.control({ action: 'slot', op: 'load', slot: 1 });
  await d.control({ action: 'slot', op: 'cancel', slot: 1 });
  await d.control({ action: 'slotConfig', slot: 3, material: 'PETG', color: [0, 128, 255] });
  const loaded = await stubbed(loadedDetail(2));
  await loaded.d.control({ action: 'slot', op: 'unload', slot: 1 });
  assert.deepEqual([...sent, ...loaded.sent].map((s) => s.body.payload), [
    { cmd: 'ms_cmd', args: { slot: 2, action: 0 } },
    { cmd: 'ms_cmd', args: { slot: 2, action: 2 } },
    { cmd: 'msConfig_cmd', args: { slot: 4, mt: 'PETG', rgb: '#0080FF' } }, // with the #, as the printer stores colors
    { cmd: 'ms_cmd', args: { slot: 2, action: 1 } },
  ]);
});

test('AD5X: one slot at a time: unload before loading another', async () => {
  const { d, sent } = await stubbed(loadedDetail(3));
  await assert.rejects(d.control({ action: 'slot', op: 'load', slot: 0 }), /Unload slot 3 first/);
  await assert.rejects(d.control({ action: 'slot', op: 'unload', slot: 0 }), /Slot 1 isn’t loaded/);
  const empty = await stubbed();
  await assert.rejects(empty.d.control({ action: 'slot', op: 'unload', slot: 0 }), /Slot 1 isn’t loaded/);
  assert.deepEqual([...sent, ...empty.sent], []);
});

test('AD5X: slot commands are refused when they could do harm', async () => {
  const { d, sent } = await stubbed();
  await assert.rejects(d.control({ action: 'slot', op: 'load', slot: 3 }), /Slot 4 has no filament/);
  await assert.rejects(d.control({ action: 'slot', op: 'load', slot: 7 }), /Unknown filament slot/);
  await assert.rejects(d.control({ action: 'slot', op: 'purge', slot: 0 }), /op must be/);
  await assert.rejects(d.control({ action: 'slotConfig', slot: 0, material: 'PLA"; x', color: [1, 2, 3] }), /Material must be/);
  await assert.rejects(d.control({ action: 'slotConfig', slot: 0, material: 'PLA', color: [1, 2, 300] }), /Color must be/);
  d.update({ status: 'printing' });
  await assert.rejects(d.control({ action: 'slot', op: 'unload', slot: 0 }), /during a print/);
  await assert.rejects(d.control({ action: 'slotConfig', slot: 0, material: 'PLA', color: [1, 2, 3] }), /during a print/);
  assert.deepEqual(sent, []);
  await d.control({ action: 'slot', op: 'cancel', slot: 0 }); // stopping is always allowed
  assert.equal(sent.length, 1);
});

test('AD5X: print speed goes up to 500%', async () => {
  const { d, sent } = await stubbed(ad5xDetail({ status: 'printing', printFileName: 'sign.3mf', printSpeedAdjust: 100 }));
  assert.equal(d.state.speed.max, 500);
  await d.control({ action: 'speed', value: 900 });
  assert.equal(sent[0].body.payload.args.speed, 500);
});

// ---- Sending .gcode to the AD5X as .gcode.3mf -----------------------------------

const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { gcodeTo3mf } = require('../lib/gcode3mf');

// Reads a zip's entries from its central directory: { name: Buffer }.
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'zip end record');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString();
    const localNameLen = buf.readUInt16LE(offset + 26);
    const localExtra = buf.readUInt16LE(offset + 28);
    const body = buf.subarray(offset + 30 + localNameLen + localExtra, offset + 30 + localNameLen + localExtra + size);
    const data = method === 8 ? zlib.inflateRawSync(body) : body;
    assert.equal(zlib.crc32(data), crc, `crc of ${name}`);
    out[name] = data;
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

// Shaped like OrcaSlicer 2.4 output for the AD5X: estimate and thumbnail at the
// top, filament summary and config at the end. Filament 2 isn't used.
const PNG = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n'), crypto.randomBytes(40)]);
const ORCA_GCODE = Buffer.from([
  '; HEADER_BLOCK_START',
  '; generated by OrcaSlicer 2.4.2 on 2026-12-05 at 10:00:00',
  '; estimated printing time (normal mode) = 1h 4m 28s',
  '; HEADER_BLOCK_END',
  '; THUMBNAIL_BLOCK_START',
  '; thumbnail begin 16x16 12',
  `; ${crypto.randomBytes(9).toString('base64')}`,
  '; thumbnail end',
  `; thumbnail begin 140x110 ${PNG.toString('base64').length}`,
  `; ${PNG.toString('base64')}`,
  '; thumbnail end',
  '; THUMBNAIL_BLOCK_END',
  'G28', 'T0', 'G1 X10 Y10 Z0.2 E1', 'T2', 'G1 X20 Y20 E1',
  '; filament used [mm] = 8120.50, 0.00, 52.10',
  '; filament used [g] = 24.39, 0.00, 0.16',
  '; CONFIG_BLOCK_START',
  '; filament_colour = #F2754E;#000000;#ffffff',
  '; filament_type = PLA;PETG;PLA',
  '; nozzle_diameter = 0.4,0.4,0.4,0.4',
  '; printer_model = Flashforge AD5X',
  '; CONFIG_BLOCK_END',
  '',
].join('\n'));

test('AD5X: G-code is wrapped as a .gcode.3mf the way OrcaSlicer sends it', () => {
  const { data, info } = gcodeTo3mf(ORCA_GCODE);
  const files = unzip(data);
  assert.deepEqual(Object.keys(files).sort(), [
    '3D/3dmodel.model', 'Metadata/model_settings.config', 'Metadata/plate_1.gcode', 'Metadata/plate_1.gcode.md5',
    'Metadata/plate_1.png', 'Metadata/slice_info.config', '[Content_Types].xml', '_rels/.rels',
  ]);
  assert.ok(files['Metadata/plate_1.gcode'].equals(ORCA_GCODE));
  assert.equal(files['Metadata/plate_1.gcode.md5'].toString(), crypto.createHash('md5').update(ORCA_GCODE).digest('hex').toUpperCase());
  assert.ok(files['Metadata/plate_1.png'].equals(PNG)); // the largest preview
  assert.match(files['Metadata/model_settings.config'].toString(), /<metadata key="gcode_file" value="Metadata\/plate_1.gcode"\/>/);

  const slice = files['Metadata/slice_info.config'].toString();
  assert.match(slice, /<metadata key="index" value="1"\/>/);
  assert.match(slice, /<metadata key="prediction" value="3868"\/>/); // 1h 4m 28s
  assert.match(slice, /<metadata key="weight" value="24.55"\/>/);
  // Only the filaments used, numbered as in the slicer, with their own colors.
  const filaments = [...slice.matchAll(/<filament id="(\d+)" tray_info_idx="" type="([^"]+)" color="([^"]+)" used_m="([^"]+)" used_g="([^"]+)"/g)].map((m) => m.slice(1));
  assert.deepEqual(filaments, [['1', 'PLA', '#F2754E', '8.12', '24.39'], ['3', 'PLA', '#FFFFFF', '0.05', '0.16']]);
  assert.equal(info.seconds, 3868);
});

test('AD5X: G-code without slicer details still gets one filament', () => {
  const files = unzip(gcodeTo3mf(Buffer.from('G28\nG1 X1\n')).data);
  assert.equal(files['Metadata/plate_1.png'], undefined);
  assert.match(files['Metadata/slice_info.config'].toString(), /<filament id="1" tray_info_idx="" type="PLA" color="#FFFFFF"/);
});

// A fake AD5X HTTP API: stores uploads unless told to drop them, lists what it kept.
async function fakeAd5xApi({ keep = true } = {}) {
  const got = { uploads: [], files: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/uploadGcode') {
        const name = /filename="([^"]+)"/.exec(body.toString('latin1'))[1];
        const start = body.indexOf('\r\n\r\n', body.indexOf('filename=')) + 4;
        const data = body.subarray(start, body.lastIndexOf('\r\n--'));
        got.uploads.push({ name, headers: req.headers, data });
        if (keep) got.files.unshift(name);
        return res.end(JSON.stringify({ code: 0, message: 'Success' })); // even when it drops the file
      }
      if (req.url === '/gcodeList') {
        return res.end(JSON.stringify({ code: 0, gcodeList: got.files, gcodeListDetail: got.files.map((f) => ({ gcodeFileName: f, useMatlStation: true, gcodeToolCnt: 1, gcodeToolDatas: [{ toolId: 0, materialName: 'PLA', materialColor: '#F2754E', filamentWeight: 24.39, slotId: 0 }] })) }));
      }
      if (req.url === '/detail') return res.end(JSON.stringify({ code: 0, detail: ad5xDetail() }));
      res.end(JSON.stringify({ code: 0 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const d = new FlashForgeDriver({ id: 'ad5x', name: 'AD5X', host: '127.0.0.1', serialNumber: 'SN1', checkCode: 'abc' });
  d.httpPort = server.address().port;
  await d.pollHttp();
  return { d, got, close: () => server.close() };
}

test('AD5X: a .gcode is sent as .gcode.3mf, checked, and printed by that name', async () => {
  const { d, got, close } = await fakeAd5xApi();
  try {
    assert.equal(d.ad5x, true);
    await d.upload('ESQUINA [v2]_ad5x.gcode', ORCA_GCODE);
    const up = got.uploads[0];
    assert.equal(up.name, 'ESQUINA _v2__ad5x.gcode.3mf'); // brackets aren't allowed in names
    assert.equal(up.headers.filesize, String(up.data.length));
    assert.equal(up.headers.printnow, 'false');
    assert.equal(up.headers.firstlayerinspection, 'false');
    assert.ok(unzip(up.data)['Metadata/plate_1.gcode'].equals(ORCA_GCODE));

    // The hub still calls it by the library's name.
    const opts = await d.printOptions('ESQUINA [v2]_ad5x.gcode');
    assert.equal(opts.file, 'ESQUINA _v2__ad5x.gcode.3mf');
    assert.equal(opts.colors[0].material, 'PLA');
    const sent = [];
    const post = d.post.bind(d);
    d.post = async (path, body) => { if (path === '/printGcode') sent.push(body); return post(path, body); };
    await d.startPrint('ESQUINA [v2]_ad5x.gcode', {});
    assert.equal(sent[0].fileName, 'ESQUINA _v2__ad5x.gcode.3mf');
    assert.equal(sent[0].useMatlStation, true);
  } finally {
    close();
  }
});

test('AD5X: an upload the printer says yes to but doesn’t keep is an error', async () => {
  const { d, close } = await fakeAd5xApi({ keep: false });
  try {
    await assert.rejects(d.confirmUpload('cube.gcode.3mf', { tries: 2, delayMs: 10 }), /accepted cube.gcode.3mf but doesn't list it/);
  } finally {
    close();
  }
});

test('Adventurer 5M: .gcode is still sent as is', async () => {
  const { d, got, close } = await fakeAd5xApi();
  try {
    d.setAd5x(false);
    await d.upload('cube.gcode', Buffer.from('G28\n'));
    assert.equal(got.uploads[0].name, 'cube.gcode');
    assert.equal(got.uploads[0].data.toString(), 'G28\n');
  } finally {
    close();
  }
});

test('Files sliced for the AD5X and the Adventurer 5M aren’t mixed up', () => {
  const cfg = { id: 'ff', type: 'flashforge' };
  const fiveM = { name: 'a.gcode', printerModel: 'Flashforge Adventurer 5M Pro' };
  const ad5x = { name: 'b.3mf', printerModel: 'Flashforge AD5X' };
  assert.equal(checkFile(fiveM, cfg, 'AD5X', 'AD5X').ok, false);
  assert.equal(checkFile(ad5x, cfg, 'AD5X', 'AD5X').ok, true);
  assert.equal(checkFile(ad5x, cfg, '5M', 'Adventurer 5M Pro').ok, false);
  assert.equal(checkFile(fiveM, cfg, '5M', 'Adventurer 5M Pro').ok, true);
  assert.equal(checkFile(fiveM, { ...cfg, modelMatch: 'adventurer' }, 'AD5X', 'AD5X').ok, true); // the printer's own setting wins
});
