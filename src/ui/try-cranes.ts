import * as THREE from 'three';

const deck = 16.4;
const trolleyName = 'STS · east 04';

// Coordinates are metres before the world's stretch. Only the east centre
// crane is live; the five parked rigs share the fixed steelwork batches.
export function moveCrane(group: THREE.Group, travel: number, drop: number): void {
  const trolley = group.getObjectByName(trolleyName);
  if (!trolley) return;
  const clamp = (v: number) => THREE.MathUtils.clamp(v, 0, 1);
  trolley.position.set(47 - 30 * clamp(travel), deck, 4);
  const y = 20 - 19.5 * clamp(drop);
  trolley.getObjectByName('spreader')!.position.y = y;
  const falls = trolley.getObjectByName('falls')!;
  falls.position.y = y + 1;
  falls.scale.y = 24 - y;
}

type Batch = [THREE.Matrix4, number][];
const up = new THREE.Vector3(0, 1, 0);
const V = THREE.Vector3;
const dark = 0x26323a, iron = 0x526269, zinc = 0x96a5a5, chalk = 0xe3e0cb;
const yellow = 0xf4b52c, oxide = 0x873e2a, red = 0xb6432b, orange = 0xd65932;
const signs = [-1, 1];

export function cranes(group: THREE.Group): void {
  const steel: Batch = [], round: Batch = [], car: Batch = [], cables: Batch = [], lift: Batch = [];
  const trolley = new THREE.Group();
  trolley.name = trolleyName;
  group.add(trolley);
  let side = 1, station = 0, base = deck, target = steel;
  function box(x: number, y: number, z: number, w: number, h: number, d: number, color: number) {
    target.push([new THREE.Matrix4().makeScale(w, h, d).setPosition(side * x, base + y, station + z), color]);
  }
  function beam(x: number, y: number, z: number, X: number, Y: number, Z: number,
    width: number, color: number, cylinder = false, depth = width) {
    const dir = new V(side * (X - x), Y - y, Z - z);
    const center = new V(side * x, base + y, station + z).addScaledVector(dir, .5);
    const scale = new V(width, dir.length(), depth);
    const q = new THREE.Quaternion().setFromUnitVectors(up, dir.normalize());
    (cylinder ? round : target).push([new THREE.Matrix4().compose(center, q, scale), color]);
  }
  function bogie(x: number, z: number) {
    for (const s of signs) {
      const pivot = z + s * 1.35;
      for (const a of signs) {
        const axle = pivot + a * .54;
        beam(x - .4, .56, axle, x + .4, .56, axle, .86, dark, true);
        beam(x - .51, .56, axle, x + .51, .56, axle, .38, zinc, true);
      }
      box(x, 1.04, pivot, 1.02, .5, 2.24, oxide);
      box(x, 1.34, pivot, 1.17, .14, 2.32, yellow);
      box(x, .84, z + s * 2.65, .86, .68, .35, dark);
      beam(x, 1.43, pivot, x, 2, z, .49, red, false, .87);
    }
    box(x, 2, z, 1.45, .54, 2.92, orange);
    box(x, 2.32, z, 1.58, .13, 1.82, oxide);
  }
  function stairs() {
    // Switchback flights on the landward face, with alternating landings.
    for (let i = 0; i < 8; i++) {
      const s = i % 2 ? -1 : 1, x = 79 + s * .62, y = i * 3.25;
      box(79, y + 3.18, 2.7 * s, 2.7, .14, 1.4, iron);
      for (let j = 1; j <= 17; j++) box(x, y + j * 3.25 / 17, s * (4 * j / 17 - 2), 1.14, .085, .27, zinc);
      for (const a of signs) {
        const edge = x + a * .54;
        beam(edge, y, -2 * s, edge, y + 3.25, 2 * s, .15, iron);
        beam(edge, y + 1, -2 * s, edge, y + 4.25, 2 * s, .075, yellow);
        for (let j = 0; j < 3; j++) box(edge, y + .5 + j * 1.625, s * (2 * j - 2), .07, 1, .07, yellow);
      }
    }
    for (const s of signs) for (const a of signs) box(79 + a * 1.28, 13, 3.32 * s, .21, 26, .21, red);
  }
  function frame(paint: number) {
    for (const x of [53, 77]) {
      for (const s of signs) {
        bogie(x, s * 9);
        const head = x === 53 ? 55 : 74;
        beam(x, 2.35, 9 * s, head, 26, 2.5 * s, 1.17, paint);
        beam(x, 10, 7 * s, head, 23, -1.65 * s, .47, red);
        beam(x, 2.35, 9 * s, x + (x === 53 ? 6 : -6), 10, 7 * s, .65, red);
        box(x, 2.66, 9 * s, 1.41, .55, 1.38, red);
      }
      box(x + (x === 53 ? .7 : -1), 10, 0, 1.15, 1.32, 15, paint);
    }
    stairs();
    for (const s of signs) {
      box(65, 10, 7 * s, 24.5, 1.05, .91, paint);
      beam(54, 10, 7 * s, 74, 26, 2.5 * s, .52, red);
      beam(76, 10, 7 * s, 55, 26, 2.5 * s, .52, red);
      const z = s * 2.5;
      // Twin Warren girders, lower trolley runways and outboard gallery.
      box(53, 26, z, 80, .65, .61, paint);
      box(53, 25.66, z, 80, .12, .76, oxide);
      box(53, 30, z, 80, .43, .52, red);
      box(53, 26.4, z * 1.24, 80, .12, 1.13, iron);
      for (const y of [26.96, 27.5]) box(53, y, s * 3.64, 80, .07, .07, yellow);
      for (let i = 0; i <= 20; i++) {
        const x = 13 + 4 * i;
        box(x, 26.95, s * 3.64, .075, 1.1, .075, yellow);
        box(x, 28, z, .21, 4, .21, paint);
        box(x, 26.1, z, .68, .81, .68, i % 3 ? red : oxide);
        if (i < 20) beam(x, i % 2 ? 30 : 26, z, x + 4, i % 2 ? 26 : 30, z, .29, i % 3 ? orange : paint);
        if (s > 0) {
          box(x, 30, 0, .24, .25, 5, paint);
          if (i < 20) beam(x, 30, i % 2 ? z : -z, x + 4, 30, i % 2 ? -z : z, .17, red);
        }
      }
      beam(55, 30, z, 58, 47, z, .94, paint);
      beam(74, 30, z, 58, 47, z, .78, red);
      beam(56.5, 38.5, z, 66, 38.5, z, .38, paint);
      for (const end of [15, 33, 88]) {
        for (const offset of [-.18, .18]) beam(58, 47, z + offset, end, 30, z + offset, .125, dark, true);
        box(end, 30.3, z, 1.27, .86, .74, oxide);
      }
      box(58, 47, z, 1.6, 1.25, 1, red);
      box(58, 47.8, z, .29, .46, .29, 0xff4216);
      box(13, 28, z, .56, 4.4, .61, chalk);
      box(13, 29, z, .61, .86, .66, red);
      box(13, 25.5, z, .44, .42, .44, 0xffedb1);
    }
    box(58, 47, 0, 1, .77, 5, paint);
    // Ribbed winding house and stacked ballast slabs.
    box(81, 32, 0, 10, 3.8, 6, chalk);
    box(81, 34, 0, 10.45, .26, 6.36, iron);
    for (const s of signs) {
      box(81, 30.55, s * 3, 10, .6, .11, red);
      for (let i = 0; i < 14; i++) box(76.3 + .71 * i, 32.36, 3 * s, .09, 2.94, .16, zinc);
      for (let i = 0; i < 6; i++) box(82, 31.65 + i * .23, 3.11 * s, 4.3, .14, .16, iron);
    }
    for (let i = 0; i < 5; i++) box(90.5, 25.3 - i * .49, 0, 4.64, .45, 5.66, i % 2 ? iron : zinc);
  }
  function rig(x: number, y: number, live: boolean) {
    if (live) {
      side = 1; station = base = x = y = 0;
      target = car;
    }
    box(x, 25.28, 0, 4.4, .58, 5.7, iron);
    for (const s of signs) {
      box(x, 24.96, s * 2.48, 4.6, .43, .49, yellow);
      for (const a of signs) box(x + s * 1.54, 25.6, a * 2.5, .68, .38, .8, dark);
    }
    box(x, 25, 3.69, 2.86, .32, 2.74, chalk);
    box(x, 23.82, 3.69, 2.54, 2.08, 2.33, 0x245366);
    box(x, 22.69, 3.69, 2.76, .44, 2.52, yellow);
    for (const s of signs) {
      for (const a of signs) box(x + s * 1.25, 23.87, 3.69 + a * 1.15, .14, 2.03, .14, chalk);
      box(x, 23.87, 3.69 + s * 1.17, .09, 2, .09, dark);
    }
    if (live) target = cables;
    const length = live ? 1 : 24 - y;
    for (const s of signs) for (const a of signs) for (const b of signs) {
      box(x + s * .86 + b * .105, (live ? 0 : y + 1) + length / 2, a * 2.14, .058, length, .058, dark);
    }
    if (live) target = lift;
    box(x, y + .68, 0, 2, .48, 4.66, iron);
    for (const s of signs) {
      box(x + s * .87, y + .39, 0, .46, .59, 12, yellow);
      box(x, y + .35, s * 5.86, 2.5, .62, .46, yellow);
      box(x, y + .88, s * 2.14, 2.12, .37, .52, yellow);
      for (const a of signs) {
        box(x + a * 1.1, y + .13, s * 5.86, .3, .26, .44, dark);
        for (let i = 0; i < 3; i++) box(x + a * .87, y + .4, s * (4.3 + .48 * i), .48, .6, .22, dark);
      }
    }
    target = steel;
  }
  for (const k of signs) {
    side = k; station = 0;
    for (const x of [53, 77]) box(x, .065, 0, .28, .13, 199, iron);
    for (const z of [-66, 4, 73]) {
      station = z;
      frame(z === 4 ? orange : k > 0 ? 0xc75133 : 0xb85237);
      if (k !== 1 || z !== 4) rig(z === 4 ? 35 : z * k > 0 ? 24 : 43, z === 4 ? 12 : 16, false);
    }
  }
  rig(0, 0, true);
  function batch(parent: THREE.Group, name: string, items: Batch) {
    const geometry = items === round ? new THREE.CylinderGeometry(.5, .5, 1, 12) : new THREE.BoxGeometry();
    const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshStandardMaterial({metalness: .24, roughness: .68}), items.length);
    mesh.name = name;
    const tint = new THREE.Color();
    items.forEach(([matrix, color], i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, tint.setHex(color));
    });
    mesh.receiveShadow = true;
    parent.add(mesh);
  }
  batch(group, 'Quay · steelwork', steel);
  batch(group, 'Quay · stays and wheels', round);
  batch(trolley, 'carriage', car);
  batch(trolley, 'falls', cables);
  batch(trolley, 'spreader', lift);
  moveCrane(group, .6, .8);
}
