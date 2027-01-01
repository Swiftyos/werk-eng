import type {BuildPart, ModelPart} from '../../src/ui/build-plan.d.ts';
import {fail, fields, list, number, optional, text, vec} from './validate.js';

const categories = {
  electronics: 'Electronics', hardware: 'Standard hardware', fabricated: 'Fabricated parts',
  printable: 'Printable parts', purchased: 'Other purchases', unclassified: 'Needs review',
};

function classify(p: BuildPart): BuildPart['category'] {
  if (/\b(print|printed|fdm|sla)\b/i.test(p.process)) return 'printable';
  if (/\b(cnc|laser|machining|machined|fabricate|fabricated|cut|make)\b/i.test(p.process)) return 'fabricated';
  if (/^electronics$/i.test(p.process)) return 'electronics';
  if (/^(standard )?hardware$/i.test(p.process)) return 'hardware';
  if (p.process && !/^(buy|purchase|purchased)$/i.test(p.process)) return 'unclassified';
  const name = (p.id + ' ' + p.label).replaceAll('_', ' ');
  if (/\b(screw|bolt|washer|nut|fastener|bearing|standoff|latch)s?\b/i.test(name)) return 'hardware';
  if (!/\b(mount|housing|cover|bracket|tray|case|holder|shell)\b/i.test(name) &&
      /\b(antenna|usb|pcb|pcba|esc|gps|imu|sensor|motor|servo|battery|camera|beacon|led|receiver|flight controller)s?\b/i.test(name)) return 'electronics';
  return p.process ? 'purchased' : 'unclassified';
}

// Resolve only after actions have assigned any explicit print processes.
export function groupParts(parts: BuildPart[]) {
  for (const p of parts) {
    if (p.category === 'unclassified') p.category = classify(p);
    p.group = p.category === 'unclassified' && p.process ? p.process : categories[p.category];
    p.process ||= p.category === 'printable' ? 'Print' : p.category === 'fabricated' ? 'Fabricate'
      : p.category === 'unclassified' ? 'Needs review' : 'Buy';
  }
  parts.sort((a,b) => Number(b.category === 'printable') - Number(a.category === 'printable') || a.group.localeCompare(b.group));
}

export function inventory(model: ModelPart[], metadata: unknown) {
  list(model, 'model', 1);
  const byId = new Map<string, BuildPart>();
  model.forEach((part, i) => {
    const path = `model[${i}]`;
    const id = text(part.id, `${path}.id`);
    if (id !== part.id || byId.has(id)) fail(path, 'expected unique ID without surrounding whitespace');
    byId.set(id, {id, label: part.label?.trim() || id, process: '', category: 'unclassified', group: '', material: /^mat_|^material[._ ]?\d*$/i.test(part.material ?? '') ? undefined : part.material?.trim() || undefined, quantity: 1,
      center: vec(part.center, `${path}.center`), size: vec(part.size, `${path}.size`, 0), trayOffset: [0, 0, 0]});
  });
  const edited = new Set<string>();
  if (metadata !== undefined) list(metadata, 'parts').forEach((value, i) => {
    const path = `parts[${i}]`;
    const row = fields(value, path, 'id label category process material quantity notes');
    const id = text(row.id, `${path}.id`);
    const part = byId.get(id);
    if (!part) fail(path, `unknown part ${id}`);
    if (edited.has(id)) fail(path, `duplicate part ${id}`);
    edited.add(id);
    if (row.category !== undefined) {
      const category = text(row.category, path + '.category');
      if (!Object.hasOwn(categories, category) || category === 'unclassified')
        fail(path + '.category', 'expected electronics, hardware, fabricated, printable or purchased');
      part.category = category as BuildPart['category'];
    }
    const quantity = row.quantity === undefined ? 1 : number(row.quantity, `${path}.quantity`, 1);
    if (!Number.isSafeInteger(quantity)) fail(`${path}.quantity`, 'expected safe integer');
    Object.assign(part, {quantity, label: optional(row.label, `${path}.label`) ?? part.label,
      process: optional(row.process, `${path}.process`) ?? part.process,
      material: optional(row.material, `${path}.material`) ?? part.material, notes: optional(row.notes, `${path}.notes`)});
  });
  for (const p of byId.values()) {
    if (p.process && !/^(unspecified|other parts)$/i.test(p.process)) continue;
    if (p.category !== 'unclassified') { p.process = ''; continue; }
    if (/\b(PETG|PET-G|PLA|ASA|ABS|TPU)\b/i.test(p.material ?? '')) p.process = 'Filament print';
    else p.process = ''; // An authored print action can still assign the process.
  }
  const parts = [...byId.values()].sort((a, b) => a.process.localeCompare(b.process) ||
    (a.material ?? '').localeCompare(b.material ?? '') || a.label.localeCompare(b.label));
  return parts;
}

// Pack shelves by depth within each group, preserving true relative sizes.
// Keep the inventory order independent of the spatial order.
export function layoutTrays(parts: BuildPart[]) {
  const span = Math.max(1e-6, ...parts.map(p => Math.max(p.size[0], p.size[2])));
  const gap = span * .045;
  const area = parts.reduce((sum, {size: [x,,z]}) => sum + (x + gap) * (z + gap), 0);
  const width = Math.max(span, Math.sqrt(area * 1.6));
  const order = [...parts].sort((a, b) => a.group.localeCompare(b.group) || b.size[2] - a.size[2]);
  let x = 0, z = 0, depth = 0, group = order[0].group;
  for (const p of order) {
    const [w, h, d] = p.size;
    if (group !== p.group || x + w > width) {
      z += depth + (group === p.group ? gap : gap * 3);
      group = p.group;
      x = depth = 0;
    }
    p.trayOffset = [x + w / 2 - p.center[0], h / 2 - p.center[1], z + d / 2 - p.center[2]];
    x += w + gap;
    depth = Math.max(depth, d);
  }
}

export function shopping(parts: BuildPart[], supplies: string[], tools: string[]) {
  return parts.flatMap((p, i) => [
    ...(parts[i-1]?.group === p.group ? [] : i ? ['', p.group] : [p.group]),
    `- ${p.quantity} × ${p.label} [${p.id}] — ${[p.process, p.material, p.notes].filter(Boolean).join(' · ')}`]).concat(
    [ ['Supplies', ...supplies], ['Tools', ...tools] ].flatMap(([title, ...items]) =>
      items.length ? ['', title, ...items.map(item => `- ${item}`)] : [])).join('\n');
}

export function billOfMaterials(parts: BuildPart[]) {
  const rows = [['ID', 'Part', 'Quantity', 'Process', 'Material', 'Notes', 'Category'],
    ...parts.map(p => [p.id, p.label, String(p.quantity), p.process, p.material ?? '', p.notes ?? '', p.category])];
  return rows.map(row => row.map(value => {
    const safe = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return `"${safe.replaceAll('"', '""')}"`;
  }).join(',')).join('\r\n');
}
