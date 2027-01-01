import * as THREE from 'three';
import {mergeGeometries} from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const black = 0x11151b, carbon = 0x292e35, slate = 0x444c56, silver = 0xc7d1da;
const orange = 0xff781e, red = 0xe03a29, brass = 0xf5ae46;
const half = Math.PI / 2;

// Bake the small hardware into one mesh per finish per independently moving frame.
class Frame extends THREE.Group {
  private batches = new Map<boolean, THREE.BufferGeometry[]>();

  part(g: THREE.BufferGeometry, color: number, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) {
    const geo = g.index ? g.toNonIndexed() : g;
    if (geo !== g) g.dispose();
    geo.rotateX(rx).rotateY(ry).rotateZ(rz).translate(x, y, z);
    const count = geo.getAttribute('position').count;
    const tint = new THREE.Color(color), colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) tint.toArray(colors, i * 3);
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const metal = color === silver || color === brass;
    if (!this.batches.has(metal)) this.batches.set(metal, []);
    this.batches.get(metal)!.push(geo);
  }

  box(c: number, x: number, y: number, z: number, w: number, h: number, d: number, rx = 0, rz = 0) {
    this.part(new THREE.BoxGeometry(w, h, d), c, x, y, z, rx, 0, rz);
  }

  drum(c: number, x: number, y: number, z: number, r: number, length: number, axis = 'y', sides = 24) {
    this.part(new THREE.CylinderGeometry(r, r, length, sides), c, x, y, z,
      axis === 'z' ? half : 0, 0, axis === 'x' ? half : 0);
  }

  screw(x: number, y: number, z: number, r = .008) {
    this.drum(silver, x, y, z, r, .004, 'z', 12);
    this.drum(black, x, y, z + .002, r * .48, .002, 'z', 6);
  }

  finish() {
    for (const [metal, parts] of this.batches) {
      const geometry = mergeGeometries(parts);
      parts.forEach(g => g.dispose());
      this.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
        vertexColors: true, roughness: metal ? .29 : .52, metalness: metal ? .69 : .13,
      })));
    }
    this.batches.clear();
  }
}

function panel(width: number, height: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext('2d')!);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

function plate(base: Frame) {
  const map = panel(1024, 1024, ctx => {
    const pixels = ctx.createImageData(1024, 1024);
    let seed = 134;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const v = 171 + (seed >>> 27);
      pixels.data[i] = v;
      pixels.data[i + 1] = v - 24;
      pixels.data[i + 2] = v - 69;
      pixels.data[i + 3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    ctx.strokeStyle = '#ffffff55';
    ctx.strokeRect(22, 22, 980, 966);
    ctx.fillStyle = '#f6f7ef';
    ctx.font = 'bold 12px monospace';
    ctx.textAlign = 'center';
    for (let i = 0; i <= 100; i++) {
      const x = 22 + i * 9.8;
      ctx.fillRect(x, 1024, i % 5 ? 1.4 : 2.4, i % 5 ? -8 : -15);
      if (!(i % 10)) ctx.fillText(String(i), x, 1005);
    }
    ctx.textAlign = 'left';
    ctx.fillText('▲  HOT SURFACE', 36, 46);
  });
  base.box(silver, 0, -.025, 0, 1, .014, 1);
  base.box(carbon, 0, -.0095, 0, 1, .017, 1);
  const top = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial({map, roughness: .82}));
  top.rotation.x = -half;
  base.add(top);
  for (const s of [-1, 1]) for (const t of [-1, 1]) {
    base.drum(black, s * .43, -.054, t * .43, .04, .044);
    base.box(black, s * .504, -.014, t * .443, .014, .043, .064);
    base.box(slate, s * .49, .004, t * .443, .044, .008, .064);
    for (const dz of [-.019, .019]) base.box(silver, s * .504, -.014, t * .443 + dz, .018, .047, .004);
  }
}

function consolePanel(base: Frame) {
  const map = panel(512, 260, ctx => {
    ctx.fillStyle = '#101c29';
    ctx.fillRect(0, 0, 512, 260);
    ctx.fillStyle = '#53e4d6';
    ctx.font = 'bold 27px sans-serif';
    ctx.fillText('●   PRINTING', 26, 45);
    ctx.fillStyle = '#dae8f3';
    ctx.fillText('FDM', 420, 45);
    ctx.font = '22px monospace';
    ctx.fillText('MODE', 27, 105);
    ctx.fillText('VIEW', 284, 105);
    ctx.font = 'bold 59px sans-serif';
    ctx.fillText('DEMO', 24, 172);
    ctx.fillText('3D', 280, 172);
    for (let i = 0; i < 23; i++) {
      ctx.fillStyle = i < 16 ? '#ff8034' : '#354459';
      ctx.fillRect(27 + 20 * i, 211, 16, 14);
    }
  });
  const tilt = -.75;
  base.box(black, .345, -.15, .566, .28, .12, .106);
  base.box(slate, .345, -.119, .613, .307, .175, .048, tilt);
  base.box(black, .345, -.101, .632, .295, .163, .009, tilt);
  const lcd = new THREE.Mesh(new THREE.PlaneGeometry(.264, .134), new THREE.MeshBasicMaterial({map, toneMapped: false}));
  lcd.position.set(.345, -.096, .637);
  lcd.rotation.x = tilt;
  base.add(lcd);
}

function chassis(base: Frame) {
  const outline = new THREE.Shape();
  outline.moveTo(-.57, -.55);
  for (const [x, y] of [[.57,-.55],[.635,-.485],[.635,.606],[.59,.651],[-.59,.651],[-.635,.606],[-.635,-.485]]) outline.lineTo(x, y);
  outline.closePath();
  base.part(new THREE.ExtrudeGeometry(outline, {depth: .136, bevelThickness: .009, bevelSize: .009, bevelSegments: 2}), 0xe9e6df, 0, -.219, 0, -half);
  base.box(black, 0, -.231, -.04, 1.18, .023, 1.097);
  for (const s of [-1, 1]) {
    for (const t of [-1, 1]) {
      base.drum(black, s * .523, -.265, t * .453, .065, .052);
      base.drum(slate, s * .523, -.25, t * .453, .067, .009);
      base.screw(s * .54, -.15 + t * .046, .56);
    }
    base.drum(silver, s * .31, -.056, 0, .012, 1.034, 'z');
    for (let i = 0; i < 22; i++) base.box(black, s * .644, -.151, .424 - i * .026, .003, .072, .014);
  }
  for (let i = 0; i < 19; i++) base.box(black, -.456 + .025 * i, -.151, .56, .012, .081, .004, 0, -.25);
  base.box(black, .085, -.151, .56, .076, .021, .005);
  base.box(orange, .085, -.151, .564, .057, .007, .005);
  plate(base);
  consolePanel(base);
}

function gantry(base: Frame, axis: Frame) {
  for (const s of [-1, 1]) {
    const x = .588 * s;
    base.box(carbon, x, .457, -.58, .083, 1.068, .094);
    base.box(black, x, .45, -.531, .052, 1.036, .008);
    base.box(silver, x, .45, -.524, .022, 1.033, .009);
    base.box(black, x + s * .042, .45, -.58, .002, 1.02, .023);
    base.drum(silver, x - s * .057, .45, -.582, .01, 1.03);
    base.box(slate, x, -.02, -.565, .104, .105, .135);
    base.box(carbon, x, .971, -.58, .104, .098, .113);
    for (let i = 0; i < 10; i++) base.screw(x, .074 + i * .09, -.519, .005);
    axis.box(slate, x, .169, -.486, .098, .141, .074);
    for (const t of [-1, 1]) axis.screw(x, .169 + t * .052, -.448);
  }
  base.box(carbon, 0, .982, -.581, 1.16, .063, .076);
  base.box(black, 0, .983, -.542, 1.08, .015, .003);
  axis.box(carbon, 0, .169, -.436, 1.225, .072, .039);
  axis.box(black, 0, .169, -.415, 1.21, .018, .006);
  for (const y of [.145, .193]) axis.drum(silver, 0, y, -.41, .009, 1.19, 'x');
}

function spool(frame: Frame) {
  const x = -.887, y = .797;
  frame.box(slate, -.738, y, -.727, .375, .055, .052);
  frame.drum(black, x, y, -.607, .049, .276, 'z');
  frame.drum(carbon, x, y, -.679, .256, .021, 'z', 64);
  frame.drum(orange, x, y, -.591, .228, .157, 'z', 64);
  for (let i = 0; i < 15; i++) {
    frame.part(new THREE.TorusGeometry(.085 + i * .01, .0057, 6, 64), i % 3 ? orange : 0xff9638, x, y, -.51);
    frame.part(new THREE.TorusGeometry(.228, .005, 6, 64), orange, x, y, -.519 - i * .01);
  }
  frame.part(new THREE.TorusGeometry(.244, .014, 10, 64), carbon, x, y, -.495);
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3;
    frame.box(carbon, x + .15 * Math.cos(a), y + .15 * Math.sin(a), -.492, .193, .027, .018, 0, a);
  }
  frame.drum(carbon, x, y, -.49, .079, .028, 'z');
  frame.drum(silver, x, y, -.469, .047, .018, 'z');
  frame.drum(black, x, y, -.453, .033, .021, 'z', 8);
  frame.screw(x, y, -.441, .018);
}

function extruder(head: Frame) {
  // CylinderGeometry is centred: the narrow bottom face is precisely at y=0.
  head.part(new THREE.CylinderGeometry(.018, .002, .025, 16), brass, 0, .0125, 0);
  head.drum(brass, 0, .031, 0, .022, .014, 'y', 6);
  head.box(slate, 0, .054, 0, .064, .032, .053);
  head.drum(black, 0, .087, 0, .024, .037);
  for (let i = 0; i < 4; i++) head.drum(silver, 0, .073 + i * .009, 0, .036, .005);
  head.box(carbon, 0, .173, -.018, .146, .142, .099);
  head.box(red, 0, .174, .029, .154, .148, .059);
  head.box(black, 0, .174, .06, .124, .124, .012);
  head.drum(slate, 0, .174, .067, .056, .006, 'z', 40);
  head.drum(black, 0, .174, .071, .051, .006, 'z', 40);
  for (let i = 0; i < 9; i++) {
    const a = i * Math.PI * 2 / 9;
    head.box(slate, .031 * Math.cos(a), .174 + .031 * Math.sin(a), .075, .034, .011, .004, 0, a - .46);
  }
  head.drum(carbon, 0, .174, .079, .021, .011, 'z');
  head.drum(silver, 0, .174, .086, .009, .004, 'z');
  for (const s of [-1, 1]) {
    for (const t of [-1, 1]) head.screw(s * .054, .174 + t * .054, .067, .006);
    for (let i = 0; i < 5; i++) head.box(black, s * .073, .144 + .015 * i, -.034, .003, .007, .046);
  }
  head.drum(silver, 0, .254, 0, .019, .019, 'y', 6);
  head.drum(black, 0, .268, 0, .014, .012);
  head.drum(black, .046, .251, -.04, .016, .022);
}

// A cubic arch in the vertical plane between its ends. Reuse the tube's index,
// position and normal buffers for the whole print, including layer changes.
function hose(root: THREE.Group, color: number, radius: number) {
  const steps = 32, sides = 8;
  const geo = new THREE.PlaneGeometry(1, 1, sides, steps);
  const position = geo.getAttribute('position'), normal = geo.getAttribute('normal');
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({color, roughness: .42}));
  mesh.frustumCulled = false;
  root.add(mesh);
  const curve = new THREE.CubicBezierCurve3();
  const point = new THREE.Vector3(), tangent = new THREE.Vector3(), side = new THREE.Vector3();
  const across = new THREE.Vector3(), n = new THREE.Vector3();
  return (x: number, y: number, z: number, endX: number, endY: number, endZ: number, lift: number) => {
    const peak = Math.max(y, endY) + lift;
    curve.v0.set(x, y, z);
    curve.v1.set(x, peak, z);
    curve.v2.set(endX, peak, endZ);
    curve.v3.set(endX, endY, endZ);
    side.set(endZ - z, 0, x - endX).normalize();
    for (let i = 0; i <= steps; i++) {
      curve.getPoint(i / steps, point);
      curve.getTangent(i / steps, tangent);
      across.crossVectors(side, tangent);
      for (let j = 0; j <= sides; j++) {
        const index = i * (sides + 1) + j, angle = Math.PI * 2 * j / sides;
        n.copy(side).multiplyScalar(Math.cos(angle)).addScaledVector(across, Math.sin(angle));
        normal.setXYZ(index, n.x, n.y, n.z);
        position.setXYZ(index, point.x + radius * n.x, point.y + radius * n.y, point.z + radius * n.z);
      }
    }
    position.needsUpdate = normal.needsUpdate = true;
  };
}

export function makePrinter() {
  const root = new THREE.Group();
  const base = new Frame(), tower = new Frame(), axis = new Frame(), slide = new Frame(), head = new Frame();
  chassis(base);
  base.box(carbon, 0, -.151, -.738, 1.272, .144, .212);
  tower.position.z = -.23;
  gantry(tower, axis);
  spool(tower);
  slide.box(slate, 0, .169, -.603, .14, .113, .065);
  // The depth slide extends forward from the lifted X beam; the bed stays fixed.
  const reach = new Frame();
  reach.box(carbon, 0, .169, .5, .085, .064, 1);
  for (const s of [-1, 1]) reach.drum(silver, s * .034, .202, .5, .006, 1, 'z', 12);
  reach.position.z = -.578;
  slide.add(reach);
  extruder(head);
  for (const f of [base, tower, axis, slide, reach, head]) f.finish();
  root.add(base, tower, slide, head);
  tower.add(axis);
  const feed = hose(root, orange, .0075), cable = hose(root, black, .012);
  function move(x: number, y: number, z: number) {
    axis.position.y = y;
    slide.position.set(x, y, 0);
    reach.scale.z = z + .541;
    head.position.set(x, y, z);
    feed(-.887, 1.023, -.797, x, y + .273, z, .27);
    cable(.588, y + .234, -.716, x + .046, y + .262, z - .04, .257);
  }
  move(0, 0, 0);
  return {root, move};
}
