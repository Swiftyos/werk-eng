import * as THREE from 'three';
import {forest, ridge} from './try-forest.ts';

// Decorative only. Match try-world's unscaled metre coordinates and keep the
// flight and swim corridors clear; larger additions live beyond the perimeter.
export function exteriors(id: string, group: THREE.Group): void {
  const bounds: Record<string, [number, number, number]> = {
    outside: [32, 44, 0], inspection: [18, 36, 0], field: [80, 120, 0],
    runway: [60, 800, 0], lake: [40, 60, 10.25], ocean: [60, 100, 16.4],
  };
  if (!Object.hasOwn(bounds, id)) return;
  const [w, d, base] = bounds[id];
  const port = id === 'ocean', airport = id === 'runway';
  const dark = 0x26323a, zinc = 0x859399, pearl = 0xdce1da, glass = 0x325266;
  const gold = 0xf4ad24, rust = 0xae4931, timber = 0x715039;
  const signs = [-1, 1];
  let seed = 7301 + d;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  type Batch = [THREE.Matrix4, number][];
  const boxes: Batch = [], pipes: Batch = [], fittings: Batch = [], leaves: Batch = [], cones: Batch = [], lights: Batch = [];
  const up = new THREE.Vector3(0, 1, 0);
  function place(batch: Batch, x: number, y: number, z: number, a: number, b: number, c: number,
    color: number, rotation = new THREE.Quaternion()) {
    batch.push([new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), rotation, new THREE.Vector3(a, b, c)), color]);
  }
  // Centres, except for upright cylinders (bottom y).
  function box(x: number, y: number, z: number, a: number, b: number, c: number, color: number, tilt = 0) {
    place(boxes, x, y, z, a, b, c, color, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), tilt));
  }
  function post(x: number, y: number, z: number, diameter: number, height: number, color: number) {
    place(diameter < .4 ? fittings : pipes, x, y + height / 2, z, diameter, height, diameter, color);
  }
  function tube(x: number, y: number, z: number, dx: number, dy: number, dz: number, diameter: number, color: number) {
    const v = new THREE.Vector3(dx, dy, dz), length = v.length();
    place(diameter < .4 ? fittings : pipes, x + dx / 2, y + dy / 2, z + dz / 2, diameter, length, diameter, color,
      new THREE.Quaternion().setFromUnitVectors(up, v.normalize()));
  }
  function clump(x: number, y: number, z: number, a: number, b: number, c: number, color: number) {
    place(leaves, x, y, z, a, b, c, color, new THREE.Quaternion().setFromEuler(
      new THREE.Euler(random() * .28, random() * 6, random() * .28)));
  }
  const trees: [number, number, number, number][] = [];
  const apron = airport ? 380 : port ? 175 : 110;
  const soil = port || id === 'inspection' ? 0x878884 : 0x788953;
  for (const k of signs) {
    box(k * (w + apron / 2), base - 1, 0, apron, 2, 2 * d, soil);
    box(0, base - 1, k * (d + apron / 2), 2 * (w + apron), 2, apron, soil);
    if (base) box(0, base / 2, k * (d + 1), 2 * w, base, 2, port ? zinc : 0x807961);
  }
  ridge(group, w, d, base, apron * .95);
  for (const k of signs) {
    for (let i = 0; i < (airport ? 620 : 245); i++) {
      const along = i % (airport ? 7 : 3) !== 0;
      const margin = (port ? 45 : airport ? 74 : id === 'inspection' ? 26 : 4) + random() * (airport ? 72 : 24);
      const x = along ? k * (w + margin) : (random() * 2 - 1) * (w + 38);
      const z = along ? (random() * 2 - 1) * (d + 10) : k * (d + margin);
      if (id === 'outside' && Math.abs(x) < 46 && Math.abs(z + 12) < 9) continue;
      const height = (5 + random() * 10) * (airport ? 1.45 : 1);
      trees.push([x, base, z, height]);
      if (i % 3 === 0) trees.push([x + 2, base, z + 1, height * .34]);
    }
  }

  if (id === 'inspection') {
    // Pipe rack in the setback beyond the turnaround. Use an open truss so
    // the distant treeline remains visible from the process yard.
    for (const k of signs) {
      const z = k * 44;
      for (const s of signs) {
        const face = z + s * 1.6;
        for (const x of [-24, -12, 12, 24]) {
          box(x, 4.4, face, .32, 8.8, .32, dark);
          box(x, .5, face, .68, 1, .68, zinc);
        }
        for (const y of [6, 8.4, 9.35]) box(0, y, face, 48, y > 9 ? .065 : .22, .18, y > 9 ? gold : dark);
        for (let i = 0; i < 16; i++) {
          const x = -24 + i * 3;
          tube(x, i % 2 ? 8.4 : 6, face, 3, i % 2 ? -2.4 : 2.4, 0, .14, zinc);
          post(x, 8.4, face, .07, .96, gold);
          if (i % 4 === 0) place(lights, x, 5.84, face, 1.2, .08, .22, 0xffe4a3);
        }
        tube(-25, 7.16, z + s * .65, 50, 0, 0, .98, s > 0 ? rust : pearl);
        for (let i = -24; i <= 24; i += 4) tube(i, 7.16, z + s * .65, .12, 0, 0, 1.09, zinc);
      }
    }
    for (const k of signs) for (const z of [-20, 0, 20]) {
      const stack = k * 30;
      post(stack, 0, z, 4, 23, pearl);
      for (let y = 16; y < 23; y += 3) post(stack, y, z, 4.04, 1, rust);
      post(stack, 23, z, 3.72, .05, dark);
      box(stack, 4, z, 18, 8, 17, zinc);
      box(stack, 7, z, 18.12, .92, 17.12, glass);
      box(stack, 8.14, z, 18.6, .28, 17.6, dark);
      for (let i = -8; i <= 8; i += 2) {
        box(stack - k * 9.09, 4, z + i, .17, 8, .13, pearl);
        for (const s of signs) box(stack + i, 4, z + s * 8.57, .13, 8, .17, pearl);
      }
      for (const s of signs) {
        box(stack - k * 5, 8.95, z + s * 4, 3.8, 1.4, 3, pearl);
        post(stack - k * 5, 9.65, z + s * 4, 2.35, .14, dark);
      }
      place(lights, stack, 23.17, z, .33, .25, .33, 0xff4335);
    }
  }

  if (airport || id === 'field') {
    function hangar(x: number, z: number, k: number, remote: boolean) {
      if (remote) {
        box(x, 3.5, z, 18, 7, 30, 0xbfc9c9);
        box(x, 7.3, z, 19, .6, 31, 0x28686c);
      }
      // Pitched standing-seam roof, ridge vent and stepped infill at the gables.
      for (const s of signs) {
        box(x + s * 4.8, 8.37, z, 9.87, .17, 31.5, 0x536773, -.17 * s);
        for (let i = -15; i <= 15; i += 2) box(x + s * 4.8, 8.47, z + i, 9.8, .055, .071, zinc, -.17 * s);
        for (let i = 0; i < 10; i++) box(x, 7.63 + i * .155, z + s * 14.96, 17.5 - i * 1.78, .16, .12, zinc);
        for (let i = -8; i <= 8; i++) box(x + i, 3.5, z + s * 15.05, .085, 7, .12, zinc);
        box(x, .41, z + s * 15.07, 18, .82, .15, 0x54626a);
        for (let i = -3; i <= 3; i++) box(x + i * 2.25, 5.55, z + s * 15.13, 2.13, 1.25, .09, glass);
      }
      box(x, 9.23, z, .68, .19, 31.6, dark);
      const f = x - k * 9;
      for (const u of [z - 7, z + 7]) {
        box(f - k * .09, 2.82, u, .08, 5.64, 11.28, dark);
        for (let i = -4; i <= 4; i++) {
          box(f - k * .17, 2.8, u + i * 1.22, .09, 5.46, 1.18, i % 2 ? 0x869699 : 0x97a7a8);
          box(f - k * .23, 4.32, u + i * 1.22, .06, .8, 1.08, glass);
        }
        for (const s of signs) {
          box(f - k * .26, 2.95, u + s * 5.6, .32, 5.9, .18, dark);
          box(f - k * .27, .61, u + s * 5.6, .35, 1.21, .21, gold);
        }
        box(f - k * .34, 5.85, u, .72, .21, 11.85, dark);
        place(lights, f - k * .57, 5.72, u, .17, .075, 2.1, 0xffefc7);
      }
      box(f - k * .1, 1.13, z, .21, 2.26, 1.16, 0x29505c);
      box(f - k * .23, 1.57, z, .06, .7, .83, glass);
    }
    for (const k of signs) {
      hangar(k * 43, 32, k, false);
      box(k * 38, -.035, 32, 34, .1, 42, 0x929994);
      for (const z of [25,39]) box(k * 27, .022, z, 12, .012, .14, gold);
      if (airport) {
        for (const z of [-460, -412, -177, -129, 156, 204, 515]) hangar(k * 79, z, k, true);
        for (let z = -720; z <= 720; z += 60) {
          post(k * 62, 0, z, .25, 8.8, zinc);
          box(k * 62, 8.8, z, .4, .56, 2.1, dark);
          place(lights, k * 61.78, 8.8, z, .08, .41, 1.9, pearl);
        }
      } else {
        // Low timber spectator fence beyond the mown strip and tree line.
        for (let i = -40; i <= 40; i++) box(k * 81, .66, i * 3, .14, 1.32, .14, timber);
        for (const y of [.44, 1.04]) box(k * 81, y, 0, .09, .17, 240, 0xb89161);
      }
    }
    if (airport) {
      // Landside service road and concrete hardstands set the hangars into
      // the field. Leave a clear view across the strip to the tower.
      for (const side of signs) {
        box(side * 97, -.04, 0, 8, .12, 1450, 0x494f50);
        for (let i = -720; i < 720; i += 12) box(side * 97, .03, i, .18, .02, 5, pearl);
        for (const station of [-436, -153, 180, 515]) {
          box(side * 76, -.05, station, 34, .14, 88, 0x8b918c);
          for (let i = -3; i <= 3; i++) box(side * 64, .043, station + i * 12, 9, .025, .15, gold);
        }
        for (let i = -600; i <= 600; i += 150) {
          // Paired touchdown-zone markings, clear of centreline dashes.
          if (Math.abs(i) < 300 || Math.abs(i) === 600) continue;
          for (let j = 0; j < 2; j++) box(side * (8 + j * 2), .018, i, 1.25, .018, 23, pearl);
        }
      }
      const x = 73, z = -52;
      box(x + 4, -.04, z, 31, .12, 66, 0x888e89);
      box(x + 6, 3.3, z, 14, 6.6, 48, zinc);
      box(x + 6, 6.7, z, 15, .38, 49, dark);
      for (const side of signs) {
        for (const y of [1.9, 4.95]) {
          box(x - 1.1, y, z + side * 13.5, .2, 1.85, 20, glass);
          box(x - 1.46, y + 1, z + side * 13.5, .94, .12, 20.5, pearl);
        }
        for (let i = 4; i < 24; i += 2) box(x - 1.25, 3.3, z + side * i, .28, 6.6, .13, pearl);
        for (let i = 6; i < 24; i += 6) box(x + 7, 7.55, z + side * i, 4, 1.32, 2, 0xbac1bb);
      }
      box(x, 11, z, 6, 22, 6, pearl);
      box(x - 3, 11, z, .23, 22, 1.5, glass);
      for (const [y, a, b, color] of [[22,11,.9,dark],[24,9,3,glass],[25.7,11,.47,pearl],[26.2,6,.7,zinc]]) {
        box(x, y, z, a, b, a, color);
      }
      for (const k of signs) for (let i = -4; i <= 4; i += 2) {
        box(x + 4.52 * k, 24, z + i, .14, 3.1, .14, pearl);
        box(x + i, 24, z + 4.52 * k, .14, 3.1, .14, pearl);
      }
      post(x, 26, z, .2, 5, zinc);
      box(x, 30, z, 1, 1.1, 5.4, rust);
      place(lights, x, 31, z, .32, .38, .32, 0xff392a);
    }
  }

  if (id === 'outside' || id === 'field' || id === 'lake') {
    for (const k of signs) {
      const park = id === 'outside', lake = id === 'lake';
      const count = park ? 10 : lake ? 15 : 11;
      for (let i = 0; i < count; i++) {
        const x = k * (park ? 22 + i % 4 : lake ? 34 + i % 4 : 64 + (i - 5) % 3);
        const z = park ? i * 8 - 33 : lake ? i * 8 - 56 : (i - 5) * 19;
        for (let j = 0; j < 6; j++) {
          trees.push([x + random() * 3 - 1.5, base, z + random() * 3 - 1.5, .7 + random() * 1.25]);
        }
      }
      if (park) {
        for (let z = -30; z <= 30; z += 12) {
          const x = k * 2.8;
          post(x, 0, z, .34, .3, dark);
          post(x, .3, z, .25, .43, zinc);
          for (const a of signs) for (const b of signs) box(x + a * .23, 3.64, z + b * .23, .04, .5, .04, dark);
          place(cones, x, 4.14, z, .77, .35, .77, dark);
        }
        // Timber picnic pavilion beyond the cross-path.
        const x = k * 39;
        for (const a of signs) {
          for (const b of signs) {
            box(x + a * 3, 1.65, -12 + b * 4, .32, 3.3, .32, timber);
            tube(x + a * 3, 2.2, -12 + b * 4, -a, 1, 0, .18, timber);
          }
          box(x + a * 1.8, 3.86, -12, 3.86, .19, 9.6, 0x805044, -a * .35);
          box(x, 3.2, -12 + a * 4, 7, .27, .29, timber);
        }
        box(x, .075, -12, 7.5, .15, 9.5, 0xc4ab85);
      }
    }
  }

  if (base) for (const k of signs) {
    const bank = w - 10;
    for (let i = 0; i < 7; i++) {
      const x = k * (8 + (i * 7) % 16), z = (i - 3) * d * .25 + k * 4;
      for (let j = 0; j < 16; j++) {
        const u = x + random() * 4 - 2, v = z + random() * 4 - 2;
        clump(u, .15, v, 1.3, .55 + random(), 1.2, j % 2 ? 0x636656 : 0x897f68);
        tube(u, 0, v, .22, .45 + random(), .17, .07, 0x587043);
      }
    }
    for (let i = 0; i < (port ? 6 : 4); i++) for (const s of signs) {
      const x = k * (bank - .5 - 5 * i), z = k * 16 + s * 1.78;
      post(x, base + .42, z, .57, .07, dark);
      for (let j = 0; j < 3; j++) post(x, base + .09 + j * .062, z, .61, .054, 0xc2a677);
    }
    if (!port) {
      for (let i = 0; i < 150; i++) {
        const z = random() * 120 - 60;
        if (Math.abs(z - k * 16) < 3) continue;
        const x = k * (30 + random() * 1.5);
        clump(x, base, z, 1.9, .46 + random() * .55, 1.45, i % 2 ? 0x887c67 : 0x777d61);
        for (let j = 0; j < 3; j++) tube(x, base, z, random() * .57 - .3, .47 + random(), .08, .046, 0x898737);
      }
    } else {
      // Keep both crane rails and the truck aisle clear. Stacks further inland
      // are outside the navigable bounds and use the same instanced batches.
      const palette = [0x83352a, 0xb55736, 0x30535a, 0x2b455c, 0xb9b7a4, 0x526b62];
      for (const row of [63, 67, 86, 89, 92, 95]) {
        for (let z=-91; z<95; z+=13) {
          if (random()<.22 || Math.abs(z)<7) continue;
          const tiers=1+Math.floor(random()*(row<70?2:4));
          for(let j=0;j<tiers;j++) {
            const y=base+j*2.6, x=k*row;
            const coat=palette[Math.floor(random()*palette.length)];
            box(x,y+1.3,z,2.45,2.57,12,coat);
            for(const s of signs) {
              box(x,y+.13,z+s*6,.161,.22,.08,dark);
              box(x-k*1.23,y+1.28,z+s*5.91,.08,2.48,.14,dark);
              box(x+k*s*.66,y+1.32,z+6.025,.055,2.37,.05,zinc);
              box(x+k*s*1.17,y+2.58,z,.12,.044,12,coat);
            }
            for(let t=-5.5;t<=5.5;t+=.55) box(x-k*1.24,y+1.29,z+t,.04,2.3,.12,coat);
          }
        }
      }
      for(let z=-96;z<100;z+=8) {
        box(k*73,base+.031,z,.14,.01,3.6,pearl);
        box(k*82,base+.032,z,3.6,.01,.12,gold);
      }
      for(const z of [-82,-22,39,92]) {
        post(k*81,base,z,.38,19,zinc);
        box(k*81,base+19,z,.42,.22,3.8,dark);
        for(const s of [-1,0,1]) {
          box(k*81,base+19.38,z+s*1.25,.38,.73,1.04,dark);
          place(lights,k*80.8,base+19.38,z+s*1.25,.05,.58,.89,0xffebc1);
        }
      }
      box(k * 51.9, base + .014, 0, .18, .028, 200, gold);
      for (let z = -90; z <= 90; z += 15) {
        for (const y of [.12, 2.39, ...(z % 30 ? [2.61,4.89] : [])]) box(k * 54.7, base + y, z, .13, .13, 11.14, dark);
        post(k * 51, base + .68, z, .87, .12, gold);
      }
    }
  }

  forest(group, trees, id === 'lake' ? .63 : .29);

  function batch(items: Batch, geometry: THREE.BufferGeometry, luminous = false) {
    if (!items.length) return;
    const metal = items === pipes || items === fittings;
    const material = luminous ? new THREE.MeshBasicMaterial() : new THREE.MeshStandardMaterial({
      roughness: metal ? .46 : .87, metalness: metal ? .23 : 0,
    });
    const mesh = new THREE.InstancedMesh(geometry, material, items.length);
    const tint = new THREE.Color();
    items.forEach(([matrix, color], i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, tint.setHex(color));
    });
    mesh.receiveShadow = !luminous;
    group.add(mesh);
  }
  batch(boxes, new THREE.BoxGeometry());
  batch(pipes, new THREE.CylinderGeometry(.5, .5, 1, 20));
  batch(fittings, new THREE.CylinderGeometry(.5, .5, 1, 7));
  batch(leaves, new THREE.IcosahedronGeometry(.5, 1));
  batch(cones, new THREE.ConeGeometry(.5, 1, 8));
  if (lights.length) batch(lights, new THREE.BoxGeometry(), true);
}
