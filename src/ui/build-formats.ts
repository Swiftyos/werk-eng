import {zipSync, strToU8} from '../../node_modules/fflate/esm/browser.js';
import type {BuildPart} from './build-plan.js';

export type Format = '3mf' | 'stl' | 'zip';

function archive(files: Record<string, Uint8Array>, type: string) {
  return new Blob([new Uint8Array(zipSync(files, {level: 3}))], {type});
}

// Reuse the same millimetre coordinates and winding for all three exports.
// Lay centered pieces flat side by side instead of stacking their origins.
function plate(pieces: Uint8Array[]) {
  const count = pieces.reduce((n, p) => n + (p.length - 84) / 50, 0);
  const bytes = new Uint8Array(84 + count * 50);
  const data = new DataView(bytes.buffer);
  data.setUint32(80, count, true);
  let offset = 84, x = 0;
  for (const piece of pieces) {
    bytes.set(piece.subarray(84), offset);
    const end = offset + piece.length - 84;
    const min = [Infinity,Infinity,Infinity];
    let maxX = -Infinity;
    for (let i = offset; i < end; i += 50) {
      for (let j = i + 12; j < i + 48; j += 12) {
        for (let k = 0; k < 3; k++) min[k] = Math.min(min[k], data.getFloat32(j + k*4, true));
        maxX = Math.max(maxX, data.getFloat32(j, true));
      }
    }
    const delta = [x-min[0], -min[1], -min[2]];
    for (let i = offset; i < end; i += 50) {
      for (let j = i + 12; j < i + 48; j += 4) {
        data.setFloat32(j, data.getFloat32(j,true) + delta[((j-i-12)/4)%3], true);
      }
    }
    x += maxX - min[0] + 5;
    offset = end;
  }
  return data;
}

function threeMF(data: DataView) {
  const vertices = new Map<string, number>();
  const triangles: string[] = [];
  function vertex(i: number) {
    const x = data.getFloat32(i,true), y = data.getFloat32(i+4,true), z = data.getFloat32(i+8,true);
    const key = `<vertex x="${x}" y="${y}" z="${z}"/>`;
    if (!vertices.has(key)) vertices.set(key, vertices.size);
    return vertices.get(key)!;
  }
  for (let i = 96; i < data.byteLength; i += 50) {
    const a = vertex(i), b = vertex(i+12), c = vertex(i+24);
    if (a !== b && b !== c && a !== c) triangles.push(`<triangle v1="${a}" v2="${b}" v3="${c}"/>`);
  }
  const model = `<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
    <resources><object id="1" type="model"><mesh><vertices>${Array.from(vertices.keys()).join('')}</vertices>
    <triangles>${triangles.join('')}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  return archive({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': strToU8(model),
  }, 'model/3mf');
}

export async function exportPieces(parts: BuildPart[], stl: (id: string) => Blob, format: Format) {
  const files: Record<string, Uint8Array> = {};
  for (const [index, part] of parts.entries()) {
    const bytes = new Uint8Array(await stl(part.id).arrayBuffer());
    const name = part.id.replace(/[^a-z0-9_-]/gi,'_');
    if (part.quantity > 500 || Object.keys(files).length + part.quantity > 500) throw new Error('Export up to 500 pieces at a time.');
    for (let i = 1; i <= part.quantity; i++) files[`${index+1}-${name}-${i}.stl`] = bytes;
  }
  if (Object.values(files).reduce((n,f) => n + f.byteLength, 0) > 128 * 1024 * 1024) throw new Error('Export fewer pieces at a time.');
  if (format === 'zip') return archive(files, 'application/zip');
  const data = plate(Object.values(files));
  return format === '3mf' ? threeMF(data) : new Blob([data.buffer as ArrayBuffer], {type:'model/stl'});
}
