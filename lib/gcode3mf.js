// Wraps plain G-code in a ".gcode.3mf", the sliced-plate file OrcaSlicer sends
// to FlashForge printers (its "use_3mf" option, on for the Adventurer 5M family
// and the AD5X). The AD5X answers a plain .gcode upload with success but often
// never keeps the file; a .gcode.3mf shows up in seconds, and its
// slice_info.config is where the printer reads the file's colors for the
// material station. The layout follows Orca's exporter (bbs_3mf.cpp), trimmed
// to what a single sliced plate needs.
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

// ---- Reading the G-code ------------------------------------------------------

// Orca writes its estimate near the top and the filament summary and config at
// the end, so both ends are read.
function gcodeInfo(gcode) {
  const edge = 2 * 1024 * 1024;
  const text = gcode.length <= 2 * edge
    ? gcode.toString('latin1')
    : `${gcode.subarray(0, edge).toString('latin1')}\n${gcode.subarray(gcode.length - edge).toString('latin1')}`;
  const pick = (re) => (text.match(re) || [])[1]?.trim() || '';
  const list = (s) => s.split(/[;,]/).map((x) => x.trim());

  const colors = list(pick(/^;\s*filament_colou?r\s*=\s*(.+)$/m));
  const types = list(pick(/^;\s*filament_type\s*=\s*(.+)$/m));
  const grams = list(pick(/^;\s*filament used \[g\]\s*=\s*(.+)$/m)).map(Number);
  const mm = list(pick(/^;\s*filament used \[mm\]\s*=\s*(.+)$/m)).map(Number);
  const count = Math.max(colors.filter(Boolean).length, types.filter(Boolean).length, grams.filter((g) => g > 0).length, 1);
  let filaments = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    type: types[i] || types[0] || 'PLA',
    color: /^#[0-9a-f]{6}/i.test(colors[i] || '') ? colors[i].slice(0, 7).toUpperCase() : '#FFFFFF',
    usedG: grams[i] || 0,
    usedM: (mm[i] || 0) / 1000,
  }));
  // Only the filaments the plate uses, as Orca lists them; all of them if the
  // file has no breakdown.
  const used = filaments.filter((f) => f.usedG > 0 || f.usedM > 0);
  if (used.length) filaments = used;
  else filaments = filaments.slice(0, 1);

  return {
    filaments,
    seconds: parseDuration(pick(/^;\s*estimated printing time[^=\n]*=\s*(.+)$/m)),
    weight: filaments.reduce((sum, f) => sum + f.usedG, 0),
    nozzle: Number(list(pick(/^;\s*nozzle_diameter\s*=\s*(.+)$/m))[0]) || 0.4,
    thumbnail: largestPng(text),
  };
}

// "1h 4m 28s", "2d 3h", "45s" -> seconds.
function parseDuration(s) {
  let total = 0;
  for (const [, n, unit] of String(s).matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/g)) total += Number(n) * { d: 86400, h: 3600, m: 60, s: 1 }[unit];
  return Math.round(total);
}

function largestPng(text) {
  let best = null;
  for (const m of text.matchAll(/^; thumbnail begin (\d+)x(\d+) \d+\r?\n([\s\S]*?)^; thumbnail end/gm)) {
    const area = Number(m[1]) * Number(m[2]);
    if (!best || area > best.area) best = { area, b64: m[3] };
  }
  if (!best) return null;
  const png = Buffer.from(best.b64.replace(/^;\s?/gm, '').replace(/\s+/g, ''), 'base64');
  return png.subarray(1, 4).toString() === 'PNG' ? png : null;
}

// ---- The 3MF's files ----------------------------------------------------------

function sliceInfo(info) {
  const meta = (key, value) => `    <metadata key="${key}" value="${xml(value)}"/>\n`;
  const filaments = info.filaments.map((f) => `    <filament id="${f.id}" tray_info_idx="" type="${xml(f.type)}" color="${f.color}" used_m="${f.usedM.toFixed(2)}" used_g="${f.usedG.toFixed(2)}" used_for_object="true" used_for_support="false"/>\n`).join('');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n'
    + '  <header>\n'
    + '    <header_item key="X-BBL-Client-Type" value="slicer"/>\n'
    + '    <header_item key="X-BBL-Client-Version" value="02.04.00.70"/>\n'
    + '  </header>\n'
    + '  <plate>\n'
    + meta('index', 1)
    + meta('printer_model_id', '')
    + meta('nozzle_diameters', info.nozzle)
    + meta('timelapse_type', 0)
    + meta('prediction', info.seconds)
    + meta('weight', info.weight.toFixed(2))
    + meta('outside', 'false')
    + meta('support_used', 'false')
    + meta('label_object_enabled', 'false')
    + filaments
    + '  </plate>\n</config>\n';
}

function modelSettings(hasThumb) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n  <plate>\n'
    + '    <metadata key="plater_id" value="1"/>\n'
    + '    <metadata key="plater_name" value=""/>\n'
    + '    <metadata key="locked" value="false"/>\n'
    + '    <metadata key="gcode_file" value="Metadata/plate_1.gcode"/>\n'
    + (hasThumb ? '    <metadata key="thumbnail_file" value="Metadata/plate_1.png"/>\n' : '')
    + '  </plate>\n</config>\n';
}

const CONTENT_TYPES = '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
  + ' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
  + ' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n'
  + ' <Default Extension="png" ContentType="image/png"/>\n'
  + ' <Default Extension="gcode" ContentType="text/x.gcode"/>\n'
  + '</Types>\n';

function rels(hasThumb) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n'
    + ' <Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n'
    + (hasThumb ? ' <Relationship Target="/Metadata/plate_1.png" Id="rel-2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail"/>\n' : '')
    + '</Relationships>\n';
}

// No meshes: the plate is already sliced, and the printer runs the G-code.
const MODEL = '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">\n'
  + ' <metadata name="Application">OrcaSlicer</metadata>\n'
  + ' <metadata name="BambuStudio:3mfVersion">1</metadata>\n'
  + ' <resources/>\n <build/>\n</model>\n';

// ---- Zip ---------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  if (zlib.crc32) return zlib.crc32(buf);
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// A plain zip (deflate, no zip64: sliced files stay well under 4 GB).
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data);
    const stored = deflated.length >= data.length;
    const body = stored ? data : deflated;
    const crc = crc32(data);
    const fields = (sig, extra) => {
      const h = Buffer.alloc(extra ? 46 : 30);
      h.writeUInt32LE(sig, 0);
      let o = 4;
      if (extra) { h.writeUInt16LE(20, o); o += 2; } // version made by
      h.writeUInt16LE(20, o); o += 2; // version needed
      h.writeUInt16LE(0x0800, o); o += 2; // UTF-8 names
      h.writeUInt16LE(stored ? 0 : 8, o); o += 2;
      h.writeUInt16LE(0, o); o += 2; // time
      h.writeUInt16LE(0x21, o); o += 2; // date: 1980-01-01
      h.writeUInt32LE(crc, o); o += 4;
      h.writeUInt32LE(body.length, o); o += 4;
      h.writeUInt32LE(data.length, o); o += 4;
      h.writeUInt16LE(nameBuf.length, o); o += 2;
      h.writeUInt16LE(0, o); o += 2; // extra length
      if (extra) {
        h.writeUInt16LE(0, o); o += 2; // comment
        h.writeUInt16LE(0, o); o += 2; // disk
        h.writeUInt16LE(0, o); o += 2; // internal attrs
        h.writeUInt32LE(0, o); o += 4; // external attrs
        h.writeUInt32LE(offset, o);
      }
      return h;
    };
    const local = Buffer.concat([fields(0x04034b50, false), nameBuf, body]);
    central.push(Buffer.concat([fields(0x02014b50, true), nameBuf]));
    locals.push(local);
    offset += local.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

// Plain G-code in, a .gcode.3mf out (as a Buffer), plus what was read from it.
function gcodeTo3mf(gcode) {
  const info = gcodeInfo(gcode);
  const md5 = crypto.createHash('md5').update(gcode).digest('hex').toUpperCase();
  const hasThumb = !!info.thumbnail;
  const files = [
    { name: '[Content_Types].xml', data: Buffer.from(CONTENT_TYPES) },
    { name: '_rels/.rels', data: Buffer.from(rels(hasThumb)) },
    { name: '3D/3dmodel.model', data: Buffer.from(MODEL) },
    { name: 'Metadata/plate_1.gcode', data: gcode },
    { name: 'Metadata/plate_1.gcode.md5', data: Buffer.from(md5) },
    { name: 'Metadata/model_settings.config', data: Buffer.from(modelSettings(hasThumb)) },
    { name: 'Metadata/slice_info.config', data: Buffer.from(sliceInfo(info)) },
    ...(hasThumb ? [{ name: 'Metadata/plate_1.png', data: info.thumbnail }] : []),
  ];
  return { data: zip(files), info };
}

// The name a .gcode file gets on the printer once wrapped, as Orca names it.
const wrappedName = (name) => `${name}.3mf`;

module.exports = { gcodeTo3mf, gcodeInfo, wrappedName, crc32 };
