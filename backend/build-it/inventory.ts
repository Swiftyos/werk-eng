import type {BuildPart, ModelPart} from '../../src/ui/build-plan.d.ts';
import {fail, fields, list, number, optional, text, vec} from './validate.js';

export function inventory(model: ModelPart[], metadata: unknown) {
  list(model, 'model', 1);
  const byId = new Map<string, BuildPart>();
  model.forEach((part, i) => {
    const path = `model[${i}]`;
    const id = text(part.id, `${path}.id`);
    if (id !== part.id || byId.has(id)) fail(path, 'expected unique ID without surrounding whitespace');
    byId.set(id, {id, label: part.label?.trim() || id, process: '', material: /^mat_|^material[._ ]?\d*$/i.test(part.material ?? '') ? undefined : part.material?.trim() || undefined, quantity: 1,
      center: vec(part.center, `${path}.center`), size: vec(part.size, `${path}.size`, 0), trayOffset: [0, 0, 0]});
  });
  const edited = new Set<string>();
  if (metadata !== undefined) list(metadata, 'parts').forEach((value, i) => {
    const path = `parts[${i}]`;
    const row = fields(value, path, 'id label process material quantity notes');
    const id = text(row.id, `${path}.id`);
    const part = byId.get(id);
    if (!part) fail(path, `unknown part ${id}`);
    if (edited.has(id)) fail(path, `duplicate part ${id}`);
    edited.add(id);
    const quantity = row.quantity === undefined ? 1 : number(row.quantity, `${path}.quantity`, 1);
    if (!Number.isSafeInteger(quantity)) fail(`${path}.quantity`, 'expected safe integer');
    Object.assign(part, {quantity, label: optional(row.label, `${path}.label`) ?? part.label,
      process: optional(row.process, `${path}.process`) ?? part.process,
      material: optional(row.material, `${path}.material`) ?? part.material, notes: optional(row.notes, `${path}.notes`)});
  });
  for (const p of byId.values()) {
    if (p.process && !/^(unspecified|other parts)$/i.test(p.process)) continue;
    if (/\b(PETG|PET-G|PLA|ASA|ABS|TPU)\b/i.test(p.material ?? '')) p.process = 'Filament print';
    else if (/^(Antenna|USB)$/.test(p.id)) p.process = 'Electronics';
    else p.process = ''; // An authored print action can still assign the process.
  }
  const parts = [...byId.values()].sort((a, b) => a.process.localeCompare(b.process) ||
    (a.material ?? '').localeCompare(b.material ?? '') || a.label.localeCompare(b.label));
  return parts;
}

// Pack shelves by depth within each process, preserving true relative sizes.
// Keep the inventory order independent of the spatial order.
export function layoutTrays(parts: BuildPart[]) {
  const span = Math.max(1e-6, ...parts.map(p => Math.max(p.size[0], p.size[2])));
  const gap = span * .045;
  const area = parts.reduce((sum, {size: [x,,z]}) => sum + (x + gap) * (z + gap), 0);
  const width = Math.max(span, Math.sqrt(area * 1.6));
  const order = [...parts].sort((a, b) => a.process.localeCompare(b.process) || b.size[2] - a.size[2]);
  let x = 0, z = 0, depth = 0, process = order[0].process;
  for (const p of order) {
    const [w, h, d] = p.size;
    if (process !== p.process || x + w > width) {
      z += depth + (process === p.process ? gap : gap * 3);
      process = p.process;
      x = depth = 0;
    }
    p.trayOffset = [x + w / 2 - p.center[0], h / 2 - p.center[1], z + d / 2 - p.center[2]];
    x += w + gap;
    depth = Math.max(depth, d);
  }
}

export function shopping(parts: BuildPart[], supplies: string[], tools: string[]) {
  return ['Parts', ...parts.map(p => `- ${p.quantity} × ${p.label} [${p.id}] — ${[p.process, p.material, p.notes].filter(Boolean).join(' · ')}`),
    ...[ ['Supplies', ...supplies], ['Tools', ...tools] ].flatMap(([title, ...items]) =>
      items.length ? ['', title, ...items.map(item => `- ${item}`)] : [])].join('\n');
}

export function billOfMaterials(parts: BuildPart[]) {
  const rows = [['ID', 'Part', 'Quantity', 'Process', 'Material', 'Notes'],
    ...parts.map(p => [p.id, p.label, String(p.quantity), p.process, p.material ?? '', p.notes ?? ''])];
  return rows.map(row => row.map(value => {
    const safe = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return `"${safe.replaceAll('"', '""')}"`;
  }).join(',')).join('\r\n');
}
