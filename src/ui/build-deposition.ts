import * as THREE from 'three';
import {makePrinter} from './build-printer.ts';
import {releaseProps} from './build-props.ts';
import type {BuildTrack} from './build-plan.js';

const V = THREE.Vector3;
type Segment = {a: THREE.Vector3; b: THREE.Vector3; end: number};

// Intersect actual triangles in bed coordinates. Chain touching edges so the
// nozzle follows perimeters instead of hopping in mesh triangle order.
export function contour(meshes: THREE.BufferGeometry[], y: number) {
  const edges = new Map<string, number[]>();
  const segments: Segment[] = [];
  const key = (p: THREE.Vector3) => `${Math.round(p.x * 1e5)},${Math.round(p.z * 1e5)}`;
  const triangle = [new V(), new V(), new V()];
  for (const geometry of meshes) {
    const pos = geometry.getAttribute('position'), idx = geometry.index;
    for (let i = 0; i + 2 < (idx?.count ?? pos.count); i += 3) {
      for (let j = 0; j < 3; j++) triangle[j].fromBufferAttribute(pos, idx ? idx.getX(i+j) : i+j);
      let first: THREE.Vector3 | undefined;
      for (let j = 0; j < 3; j++) {
        const a = triangle[j], b = triangle[(j+1)%3];
        if ((a.y > y) === (b.y > y)) continue;
        const point = a.clone().lerp(b, (y - a.y) / (b.y - a.y));
        if (!first) { first = point; continue; }
        if (first.distanceToSquared(point) < 1e-14) continue;
        for (const k of [key(first), key(point)]) {
          const list = edges.get(k) ?? [];
          list.push(segments.length);
          edges.set(k, list);
        }
        segments.push({a: first, b: point, end: 0});
      }
    }
  }
  const ordered: Segment[] = [];
  let length = 0;
  for (const seed of segments) {
    let edge: Segment | undefined = seed;
    while (edge && !edge.end) {
      length += edge.a.distanceTo(edge.b);
      edge.end = length;
      ordered.push(edge);
      const k = key(edge.b);
      const next = edges.get(k)?.find(i => !segments[i].end);
      edge = next === undefined ? undefined : segments[next];
      if (edge && key(edge.b) === k) [edge.a, edge.b] = [edge.b, edge.a];
    }
  }
  return {ordered, length};
}

// A visual cross-section study only, never a slicer or machine toolpath.
type DeskPrinter = {home: THREE.Vector3; mm: number; move(offset: THREE.Vector3): void; restore(): void};
export function deposition(parent: THREE.Group, source: THREE.Group, size: THREE.Vector3, job: NonNullable<BuildTrack['print']>, dock?: DeskPrinter) {
  const printer = dock ? undefined : makePrinter();
  const stage = new THREE.Group();
  // Keep the CAD scale for jobs that fit. Oversize previews are illustrative only.
  const scale = dock ? Math.min(1, 256*dock.mm/Math.max(size.x,size.z), 150*dock.mm/size.y) : 1;
  stage.scale.setScalar(job.bed*scale);
  parent.add(stage);
  if (printer) stage.add(printer.root);
  const height = size.y / job.bed;
  const plane = new THREE.Plane(new V(0,-1,0));
  const materials = new Set<THREE.Material>();
  function clipped(original: THREE.Material) {
    const copy = original.clone();
    copy.side = THREE.DoubleSide;
    copy.clippingPlanes = [plane];
    materials.add(copy);
    return copy;
  }
  const part = new THREE.Group();
  stage.add(part);
  const geometry: THREE.BufferGeometry[] = [];
  source.updateMatrixWorld(true);
  const worldToBed = new THREE.Matrix4().makeScale(1/job.bed, 1/job.bed, 1/job.bed)
    .multiply(new THREE.Matrix4().makeTranslation(-source.position.x, size.y / 2 - source.position.y, -source.position.z));
  source.traverse(node => {
    if (!(node instanceof THREE.Mesh)) return;
    const g = node.geometry.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(worldToBed, node.matrixWorld));
    geometry.push(g);
    const material = Array.isArray(node.material) ? node.material.map(clipped) : clipped(node.material);
    part.add(new THREE.Mesh(g, material));
  });
  source.visible = false;
  const bead = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({color: 0xffedbc, side: THREE.DoubleSide}));
  stage.add(bead);
  let previousSegment = -1;
  let slice = -1, path: ReturnType<typeof contour>;
  const tip = new V(), offset = new V();
  function trace(level: number) {
    slice = level;
    previousSegment = -1;
    const y = (level + .5) * height / job.layers;
    path = contour(geometry, y);
    const vertices: number[] = [];
    for (const {a,b} of path.ordered) {
      const side = new V().subVectors(b,a).cross(new V(0,1,0)).setLength(.003);
      for (const [p, sign] of [[a,-1],[a,1],[b,1],[b,1],[b,-1],[a,-1]] as const) {
        vertices.push(p.x + side.x*sign,y,p.z + side.z*sign);
      }
    }
    bead.geometry.dispose();
    bead.geometry = new THREE.BufferGeometry();
    bead.geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices,3));
  }
  function frame(t: number) {
    // Slow down the first perimeter; leave time to see the completed part.
    const progress = Math.min(1,t / .94);
    const layers = progress < .16 ? progress / .16 : 1 + (progress-.16)/.84*(job.layers-1);
    const level = Math.min(job.layers-1, Math.floor(layers));
    if (level !== slice) trace(level);
    const printed = t >= .94 ? size.y * 1.01 : size.y * level / job.layers;
    part.visible = level > 0;
    const distance = path.length * (layers-level);
    const i = path.ordered.findIndex(seg => seg.end >= distance);
    const seg = path.ordered[i];
    bead.visible = !!seg && t < .94;
    if (seg) {
      const start = path.ordered[i-1]?.end ?? 0;
      tip.lerpVectors(seg.a,seg.b,(distance-start)/(seg.end-start));
      // Trim the last bead to the tip, including after a backwards seek.
      const positions = bead.geometry.getAttribute('position');
      function trim(index: number, end: THREE.Vector3) {
        const edge = path.ordered[index];
        const side = new V().subVectors(edge.b,edge.a).cross(new V(0,1,0)).setLength(.003);
        for (const j of [2,3,4]) {
          const sign = j === 4 ? -1 : 1;
          positions.setXYZ(index*6+j,end.x+side.x*sign,end.y,end.z+side.z*sign);
        }
      }
      if (previousSegment !== i && previousSegment >= 0) trim(previousSegment,path.ordered[previousSegment].b);
      trim(i,tip);
      previousSegment = i;
      positions.needsUpdate = true;
      bead.geometry.setDrawRange(0, 6 * (i+1));
    } else tip.set(0,(level+.5)*height/job.layers,0);
    if (!dock && t >= .94) tip.lerp(new V(.43,Math.min(.62,height+.14),-.39),(t-.94)/.06);
    if (dock) {
      offset.copy(tip).multiplyScalar(stage.scale.x);
      if (t >= .94) offset.lerp(new V(95*dock.mm,size.y*scale+14*dock.mm,-90*dock.mm),(t-.94)/.06);
      stage.position.copy(dock.home);
      stage.position.y -= offset.y;
      dock.move(offset);
    } else printer!.move(tip.x,tip.y,tip.z);
    // Three.js evaluates clipping planes in world coordinates, not bed coordinates.
    plane.constant = stage.position.y + printed*scale;
  }
  return {frame, scale, dispose() {
    dock?.restore();
    stage.removeFromParent();
    // Cloned CAD materials still share textures with the original assembly.
    part.removeFromParent();
    for (const g of geometry) g.dispose();
    for (const material of materials) material.dispose();
    releaseProps(stage);
  }};
}
