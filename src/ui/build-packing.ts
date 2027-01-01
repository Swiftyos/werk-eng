import type {BuildPart} from './build-plan.js';
import {dimensions, fit, printers} from './build-printers.ts';

type Profile = typeof printers[number];
type Rect = {x: number; y: number; w: number; h: number};
type Piece = Rect & {part: BuildPart; rotated: boolean};
type Plate = {key: string; pieces: Piece[]; spaces: Rect[]};
const gap = 5, edge = 3;

// Split free rectangles around each occupied footprint. The two remaining
// options overlap, so every subsequent placement must trim both of them.
function reserve(plate: Plate, box: Rect) {
  const right = box.x + box.w + gap, top = box.y + box.h + gap;
  plate.spaces = plate.spaces.flatMap(r => {
    const end = r.x + r.w, back = r.y + r.h;
    if (r.x >= right || r.y >= top || end <= box.x - gap || back <= box.y - gap) return [r];
    const free = [];
    if (right < end) free.push({...r, x:right, w:end-right});
    if (top < back) free.push({...r, y:top, h:back-top});
    if (box.x-gap > r.x) free.push({...r, w:box.x-gap-r.x});
    if (box.y-gap > r.y) free.push({...r, h:box.y-gap-r.y});
    return free;
  });
  plate.spaces = plate.spaces.filter((a,i,all) => !all.some((b,j) =>
    (i > j || a.w < b.w || a.h < b.h) && a.x >= b.x && a.y >= b.y &&
    a.x+a.w <= b.x+b.w && a.y+a.h <= b.y+b.h));
}

function place(plate: Plate, part: BuildPart, width: number, depth: number) {
  let best: Piece | undefined, score = Infinity;
  for (const {x,y,w,h} of plate.spaces) {
    for (const rotated of [false,true]) {
      const [a,b] = rotated ? [depth,width] : [width,depth];
      if (a > w || b > h) continue;
      const slack = Math.min(w-a,h-b);
      if (slack < score) {
        best = {part,x,y,w:a,h:b,rotated};
        score = slack;
      }
    }
  }
  if (!best) return false;
  plate.pieces.push(best);
  reserve(plate,best);
  return true;
}

// Suggested layouts only, not a slicer or a claim of optimal packing.
export function pack(parts: BuildPart[], mm: number, profile: Profile, separateColors: boolean) {
  const plates: Plate[] = [], manual: BuildPart[] = [];
  if (!profile.bed || parts.reduce((n,p) => n+p.quantity,0) > 500) return null;
  const [width,depth] = profile.bed;
  const jobs = parts.map(part => ({part,size:dimensions(part,mm)}));
  jobs.sort((a,b) => b.size[0]*b.size[1] - a.size[0]*a.size[1]);
  for (const {part,size} of jobs) {
    const material = part.material?.trim().toLowerCase();
    // No separate color metadata: only repeated copies are guaranteed alike.
    const key = separateColors || !material ? 'part:'+part.id : 'material:'+material;
    if (!['fits','rotate'].includes(fit(size,profile))) { manual.push(part); continue; }
    for (let i=0; i<part.quantity; i++) {
      if (plates.some(p => p.key === key && place(p,part,size[0],size[1]))) continue;
      const plate: Plate = {key,pieces:[],spaces:[{x:edge,y:edge,w:width-2*edge,h:depth-2*edge}]};
      if (profile.corner) reserve(plate,{x:0,y:0,w:profile.corner[0],h:profile.corner[1]});
      if (!place(plate,part,size[0],size[1])) { manual.push(part); break; }
      plates.push(plate);
    }
  }
  return {plates,manual};
}
