// Which printer a print file was sliced for. G-code sliced for one printer can
// crash or ruin a print on another (different bed size, start G-code, nozzle
// offsets), so the hub refuses mismatched sends and starts.

// Slicer "printer_model" patterns per printer type; a printer can override
// with "modelMatch" (a regex string) in config. FlashForge covers two families
// whose G-code isn't interchangeable: the Adventurer 5M series and the AD5X,
// told apart by the model the printer reports once connected.
const AD5X = /\bad5x\b/i;
const DEFAULT_MATCH = {
  flashforge: (model) => (AD5X.test(model || '') ? AD5X : /^(?!.*\bad5x\b).*(flashforge|adventurer\s*5m|\bad5m\b)/i),
  anycubic: () => /kobra\s*x\b/i,
};

// `model` is what the printer reports about itself (state.model), if known.
function matcherFor(cfg, model) {
  if (cfg.modelMatch) return new RegExp(cfg.modelMatch, 'i');
  return DEFAULT_MATCH[cfg.type]?.(model) || null;
}

// Returns { ok, reason, model } for printing `item` (a library entry, or just
// { printerModel }) on the printer with config `cfg`, which reports itself as `printerModel`.
function checkFile(item, cfg, printerName, printerModel) {
  if (item.slicedFor) {
    return item.slicedFor === cfg.id
      ? { ok: true, model: item.printerModel || null }
      : { ok: false, model: item.printerModel || null, reason: `was sliced by the hub for another printer, not ${printerName}` };
  }
  const model = item.printerModel;
  if (!model) return { ok: true, unknown: true, model: null };
  const re = matcherFor(cfg, printerModel);
  if (!re) return { ok: true, unknown: true, model };
  return re.test(model)
    ? { ok: true, model }
    : { ok: false, model, reason: `was sliced for ${model}, not ${printerName}` };
}

module.exports = { checkFile, matcherFor };
