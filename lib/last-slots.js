// The slot each color last printed from, per printer, so the print dialog
// starts on the same slots as last time instead of guessing by color.
const fs = require('node:fs');
const path = require('node:path');

class LastSlots {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'last-slots.json');
    try { this.byPrinter = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.byPrinter = {}; }
  }

  // mapping: { colorIndex: slot } as sent with a print that started.
  remember(printerId, mapping) {
    const slots = Object.fromEntries(Object.entries(mapping || {})
      .filter(([k, v]) => /^\d+$/.test(k) && typeof v === 'number' && Number.isInteger(v) && v >= 0));
    if (!Object.keys(slots).length) return;
    this.byPrinter[printerId] = slots;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.byPrinter, null, 1));
    fs.renameSync(tmp, this.file);
  }
}

// Each color defaults to the slot it used last time, if that slot is still
// loaded; otherwise the driver's own pick (closest color) stays.
function applyLastSlots(opts, last) {
  if (!opts?.colors?.length || !last) return opts;
  const ready = new Set((opts.slots || []).filter((s) => s.ready).map((s) => s.index));
  return {
    ...opts,
    colors: opts.colors.map((c) => {
      const slot = last[c.index];
      return slot != null && ready.has(slot) ? { ...c, slot } : c;
    }),
  };
}

module.exports = { LastSlots, applyLastSlots };
