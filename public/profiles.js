// Settings → Slicer profiles: print and filament presets imported per printer.
// Uses api(), toast() and cards from app.js.
const Profiles = (() => {
  const $ = (id) => document.getElementById(id);
  const enc = encodeURIComponent;
  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    e.append(...kids);
    return e;
  };
  const when = (t) => (t ? new Date(t).toLocaleDateString([], { dateStyle: 'medium' }) : '');
  let wired = false;

  // Shared profiles worth knowing about, by printer type. Linked, not copied:
  // each stays under its author's own terms.
  const COMMUNITY = {
    flashforge: [
      { title: 'Adventurer 5M Pro Orca profile', by: 'Viking3DK, on Printables', url: 'https://www.printables.com/model/998738-flashforge-adventurer-5m-pro-orca-profile-new-04mm', about: 'Tuned PLA for 0.4 and 0.6 mm nozzles; PETG, ASA and TPU in progress.' },
      { title: 'Orca filament profiles', by: 'Eolas Prints', url: 'https://eolasprints.com/en-us/blogs/3d-filament-print-profiles/orca-flashforge-flash-studio-filament-profiles-eolas-prints', about: '18 presets for Eolas PLA, PETG, ABS, ASA and TPU.' },
    ],
    anycubic: [
      { title: 'Anycubic Kobra LAN (OrcaSlicer add-on)', by: 'OrcaSlicer cloud', url: 'https://cloud.orcaslicer.com/p/530b0570abc7', about: 'Anycubic Slicer Next\'s own qualities and filaments for the Kobra X. Install it in OrcaSlicer, then use Export Preset Bundle to bring them here.' },
    ],
  };
  const OWN = 'Your own: in OrcaSlicer, File → Export → Export Preset Bundle, or import a .3mf project you printed well.';

  function links(printerId) {
    const type = cards.get(printerId)?.state.type;
    const box = $('sp-links');
    const rows = (COMMUNITY[type] || []).map((l) => el('li', {},
      el('div', { className: 'ps-info' },
        el('a', { href: l.url, target: '_blank', rel: 'noopener noreferrer', textContent: l.title }),
        el('span', { className: 'ps-where', textContent: `${l.by} · ${l.about}` }))));
    if (!rows.length) rows.push(el('li', { className: 'ps-empty', textContent: 'No shared profiles listed for this printer yet.' }));
    rows.push(el('li', { className: 'ps-empty', textContent: OWN }));
    box.replaceChildren(...rows);
  }

  function printerChoices(slicer) {
    return [...cards.values()].map((c) => c.state).filter((p) => slicer.printers.includes(p.id));
  }

  async function render() {
    if (document.body.dataset.role !== 'admin') return;
    const sel = $('sp-printer');
    const note = $('sp-unavailable');
    const form = $('sp-import');
    let slicer;
    try { slicer = await api('/api/slicer'); } catch (err) { toast(err.message, true); return; }
    const printers = slicer.available ? printerChoices(slicer) : [];
    note.hidden = printers.length > 0;
    note.textContent = !slicer.available ? 'The slicer service isn\'t running, so profiles can\'t be imported right now.' : 'None of your printers can slice in the hub yet.';
    form.hidden = !printers.length;
    sel.disabled = !printers.length;
    const keep = sel.value;
    sel.replaceChildren(...printers.map((p) => new Option(p.name, p.id)));
    if (printers.some((p) => p.id === keep)) sel.value = keep;
    if (!wired) wire();
    await list();
  }

  async function list() {
    const printerId = $('sp-printer').value;
    const boxes = { process: $('sp-process'), filament: $('sp-filament') };
    links(printerId);
    if (!printerId) { Object.values(boxes).forEach((b) => b.replaceChildren()); return; }
    let presets;
    try { presets = await api(`/api/slicer/imported?printerId=${enc(printerId)}`); } catch (err) { toast(err.message, true); return; }
    for (const [kind, box] of Object.entries(boxes)) {
      const mine = presets.filter((p) => p.kind === kind);
      box.replaceChildren(...(mine.length ? mine.map((p) => item(printerId, p)) : [el('li', { className: 'ps-empty', textContent: 'None imported yet. The stock presets are always there.' })]));
    }
  }

  function item(printerId, p) {
    const info = el('div', { className: 'ps-info' },
      el('strong', { textContent: p.name }),
      el('span', { className: 'ps-where', textContent: [`Based on ${p.inherits}`, p.source && `from ${p.source}`, when(p.at)].filter(Boolean).join(' · ') }));
    const del = el('button', { className: 'btn small ghost', type: 'button', textContent: 'Remove' });
    del.onclick = async () => {
      if (!confirm(`Remove "${p.name}"? Files already sliced with it stay as they are.`)) return;
      try {
        await api(`/api/slicer/imported?printerId=${enc(printerId)}`, { method: 'DELETE', body: { kind: p.kind, name: p.name } });
        list();
      } catch (err) { toast(err.message, true); }
    };
    return el('li', {}, info, del);
  }

  function showResult(r) {
    const box = document.querySelector('#sp-import .sp-result');
    const KIND = { process: 'Print settings', filament: 'Filament' };
    const rows = [
      ...r.imported.map((p) => el('li', { className: 'ok' }, el('strong', { textContent: p.name }), ` · ${KIND[p.kind]}, ${p.changes} ${p.changes === 1 ? 'change' : 'changes'} from ${p.base}`)),
      ...r.skipped.map((p) => el('li', { className: 'err' }, el('strong', { textContent: p.name }), ` · not imported: ${p.reason}`)),
    ];
    box.replaceChildren(
      el('p', { textContent: r.imported.length ? `Imported ${r.imported.length} ${r.imported.length === 1 ? 'preset' : 'presets'}.` : 'Nothing was imported.' }),
      el('ul', {}, ...rows));
    box.className = `sp-result ${r.imported.length ? 'ok' : 'err'}`;
    box.hidden = false;
  }

  function wire() {
    wired = true;
    $('sp-printer').onchange = () => { document.querySelector('#sp-import .sp-result').hidden = true; list(); };
    $('sp-import').onsubmit = async (e) => {
      e.preventDefault();
      const form = e.target;
      const file = form.file.files[0];
      const printerId = $('sp-printer').value;
      if (!file || !printerId) return;
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      btn.textContent = 'Importing…';
      try {
        const res = await fetch(`/api/slicer/import?printerId=${enc(printerId)}&name=${enc(file.name)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) Account.toLogin();
        if (!res.ok) throw new Error(data.error || `Import failed (${res.status})`);
        showResult(data);
        form.reset();
        list();
      } catch (err) {
        showResult({ imported: [], skipped: [{ name: file.name, reason: err.message }] });
      } finally {
        btn.disabled = false;
        btn.textContent = 'Import';
      }
    };
  }

  return { render };
})();
