import * as THREE from 'three';

type Tree = [number, number, number, number];

function cutout(name: string) {
  const map = new THREE.TextureLoader().load(new URL(`../../vendor/try-maps/forest${name}.webp`, import.meta.url).href);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

// Each tree shares one mesh per species. Fold the wings back around the
// trunk and stagger their tips; a low dome fills the crown in aerial views.
function canopy(pine: boolean, shrub: boolean) {
  const points: number[] = [], uv: number[] = [], colors: number[] = [], faces: number[] = [];
  function grid(cols: number, rows: number, sample: (u: number, v: number) => number[]) {
    const start = points.length / 3;
    for (let j = 0; j <= rows; j++) for (let i = 0; i <= cols; i++) {
      const [x, y, z, s, t, light] = sample(i / cols, j / rows);
      points.push(x, y, z);
      uv.push(s, t);
      colors.push(light, light, light);
      if (!i || !j) continue;
      const n = start + j * (cols + 1) + i;
      faces.push(n - cols - 2, n - cols - 1, n, n - cols - 2, n, n - 1);
    }
  }
  const foot = shrub ? .42 : 0;
  for (let k = 0; k < 3; k++) {
    const angle = k * Math.PI / 3, a = Math.cos(angle), b = Math.sin(angle);
    grid(2, 3, (u, v) => {
      const x = (u - .5) * [1, .89, .96][k];
      const bend = Math.abs(x) * v * (k === 1 ? -.45 : .38);
      return [a * x - b * bend, v * (1 - k * (pine ? .038 : .083)) - .012,
        b * x + a * bend, k === 1 ? 1 - u : u, foot + v * (1 - foot),
        (.48 + .7 * v) * (1 - k * .09)];
    });
  }
  grid(4, 4, (u, v) => {
    const r = Math.hypot(u - .5, v - .5), span = pine ? .72 : .8;
    return [(u - .5) * span, (pine ? .82 : .91) - r * (pine ? .95 : .59), (v - .5) * span,
      u, (pine ? .09 : .35) + v * (pine ? .91 : .65), 1.16 - .75 * r];
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(faces);
  return geometry;
}

// Soft, depth-tested contact shade. The transparent fringe dies out inside
// the planting footprint, with no extra shadow cameras for distant stands.
function litter(trees: Tree[]) {
  const geometry = new THREE.PlaneGeometry(1, 1, 4, 4);
  const p = geometry.attributes.position, rgba: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const r = Math.hypot(p.getX(i), p.getY(i));
    rgba.push(.032, .044, .014, .56 * Math.max(0, 1 - 2 * r) ** 1.6);
  }
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(rgba, 4));
  geometry.rotateX(-Math.PI / 2);
  const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshBasicMaterial({vertexColors:true,
    transparent:true, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1, polygonOffsetUnits:-1}), trees.length);
  const pose = new THREE.Object3D();
  trees.forEach(([x, y, z, h], i) => {
    pose.position.set(x, Math.max(y, 0) + .008, z);
    pose.scale.set(h * .87, 1, h * .69);
    pose.rotation.y = i * 2.4;
    pose.updateMatrix();
    mesh.setMatrixAt(i, pose.matrix);
  });
  return mesh;
}

export function forest(group: THREE.Group, trees: Tree[], conifers = .22) {
  if (!trees.length) return;
  const species: Tree[][] = [[], [], [], []];
  let seed = 1421 + trees.length;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  // Related species and warmer/cooler patches recur in groves, not rows.
  const grove = (x: number, z: number) => .5 * (Math.sin(x * .16 + z * .07) + Math.cos(z * .19 - x * .06));
  for (const tree of trees) {
    const [x, y, z, h] = tree, patch = grove(x, z);
    const index = h < 2 ? 3 : random() < conifers * (1 + .69 * patch) ? 2 : random() < .5 + patch * .29 ? 0 : 1;
    species[index].push(tree);
    // Only plant beneath existing perimeter canopies, never out into a lane.
    if (h < 4 || random() > .52 + .36 * patch) continue;
    // The park and field ring starts only 4% beyond the path ends.
    // Push its undergrowth outward so those paths stay open.
    const angle = y < 0 ? Math.atan2(z, x) + random() - .5 : random() * Math.PI * 2;
    const offset = Math.min(1.25, h * .11);
    species[3].push([x + offset * Math.cos(angle), Math.max(0, y), z + offset * Math.sin(angle),
      Math.min(2.1, h * (.11 + random() * .18))]);
  }
  group.add(litter(trees));
  const maps: THREE.Texture[] = [];
  for (const [index, stand] of species.entries()) {
    if (!stand.length) continue;
    const shrub = index === 3, pine = index === 2;
    const texture = shrub ? 0 : index;
    const map = maps[texture] ??= cutout(String(texture));
    const material = new THREE.MeshBasicMaterial({map, side: THREE.DoubleSide,
      vertexColors:true, alphaTest: .31, alphaToCoverage: true});
    const mesh = new THREE.InstancedMesh(canopy(pine, shrub), material, stand.length);
    const pose = new THREE.Object3D(), tint = new THREE.Color();
    stand.forEach(([x, y, z, h], i) => {
      // At the lake ends the nearest trees are only four metres inland.
      // Limit the entire bent canopy (radius < .58 width) to the bank.
      const clearance = Math.abs(y - 10.25) < .001 ? Math.max(0, Math.abs(x) - 30, Math.abs(z) - 60) : Infinity;
      const width = Math.min(clearance * 1.7, h * (shrub ? 1.33 : pine ? .48 : .8) * (.82 + random() * .35));
      const warmth = random() * .42 - grove(x, z) * .16;
      tint.setRGB(.79 + warmth, .97 + warmth * .22, 1.11 - warmth * .69)
        .multiplyScalar((shrub ? .69 : .84) + random() * .47);
      pose.position.set(x, y, z);
      pose.scale.set(width, h, width * (.76 + random() * .26));
      pose.rotation.y = random() * Math.PI * 2;
      pose.updateMatrix();
      mesh.setMatrixAt(i, pose.matrix);
      mesh.setColorAt(i, tint);
    });
    mesh.castShadow = trees.length < 100;
    group.add(mesh);
  }
}

// A photographic skyline behind the nearer, parallax-bearing woodland.
// Extend the ring along the runway and distribute UVs by distance, not angle.
export function ridge(group: THREE.Group, w: number, d: number, y: number, radius: number) {
  const path: THREE.Vector3[] = [], lengths = [0];
  for (let i = 0; i <= 256; i++) {
    const t = i * Math.PI / 128, a = Math.cos(t), b = Math.sin(t);
    path.push(new THREE.Vector3(w * Math.tanh(6 * a) + radius * a, y, d * Math.tanh(6 * b) + radius * b));
    if (i) lengths.push(lengths[i-1] + path[i].distanceTo(path[i-1]));
  }
  const circumference = lengths[256], repeats = 2 * Math.max(1, Math.round(circumference / (radius * 16)));
  const height = circumference / repeats * 240 / 4096;
  const geometry = new THREE.PlaneGeometry(1, 1, 256);
  path.forEach(({x, z}, i) => {
    // Periodic relief and uneven mapping break up mirrored peaks. Even
    // repeat counts bring identical edge texels together at the closure.
    const phase = lengths[i] / circumference * Math.PI * 2;
    const relief = 1 + .17 * Math.sin(3 * phase) + .08 * Math.cos(7 * phase);
    const u = lengths[i] / circumference * repeats + .048 * Math.sin(5 * phase);
    for (let row = 0; row <= 1; row++) {
      const j = i + row * path.length;
      geometry.attributes.position.setXYZ(j, x, y + height * relief * (.94 - row), z);
      geometry.attributes.uv.setXY(j, u, 1 - row);
    }
  });
  const map = cutout('-ridge');
  map.wrapS = THREE.MirroredRepeatWrapping;
  group.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({map, fog:false, side: THREE.DoubleSide, alphaTest: .48})));
}
