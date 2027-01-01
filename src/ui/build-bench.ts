import {toolLibrary} from './build-hand-tools.ts';
import {bevel, surface} from './build-finishes.ts';
import * as THREE from 'three';
import type {BuildPlan, Workshop} from './build-plan.js';
import {makeTool, releaseProps} from './build-props.ts';

// Bench coordinates are millimetres. The equipment envelopes are display models,
// not clearance drawings or printer profiles.
export const matSize = 640,
  matCenter = 100;
export const trayX = 270,
  trayZ = 80;
export function makeBench(profile: Workshop, plan: BuildPlan, redraw: () => void, library=toolLibrary(redraw)) {
  const root = new THREE.Group(),
    picks = new THREE.Group();
  root.add(picks);
  const alloy = 0x999b9c;
  const charcoal = 0x242627,
    black = 0x101112,
    ivory = 0xe3e4df,
    steel = 0xc3c8ca,
    orange = 0xcb481d;
  const colors = [orange, 0x39c4ae, 0x639ddd, 0xd594e6, 0xead057, 0xdf7561];
  function box(x: number, y: number, z: number, w: number, h: number, d: number, color: number, parent = root) {
    const mesh = new THREE.Mesh(
      bevel(w, h, d, Math.max(w, h, d) > 100 ? 5 : 1.9),
      new THREE.MeshStandardMaterial({
        color,
        metalness: color === steel ? 0.94 : color === alloy ? 0.62 : 0.12,
        roughness: color === steel ? 0.26 : 0.46,
      }),
    );
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  }
  function panel(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    paint: (c: CanvasRenderingContext2D) => void,
    parent = root,
    lit = false,
  ) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(w * 2);
    canvas.height = Math.ceil(h * 2);
    const ctx = canvas.getContext('2d')!;
    ctx.scale(2, 2);
    paint(ctx);
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 4;
    const face = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      lit
        ? new THREE.MeshStandardMaterial({map, roughness: 0.9})
        : new THREE.MeshBasicMaterial({map, toneMapped: false}),
    );
    face.position.set(x, y, z);
    parent.add(face);
    return face;
  }
  function label(text: string, x: number, y: number, z: number, w: number, h: number, parent = root) {
    panel(
      x,
      y,
      z,
      w,
      h,
      (c) => {
        c.fillStyle = '#19242c';
        c.fillRect(0, 0, w, h);
        c.font = `600 ${h * 0.68}px system-ui`;
        c.textAlign = 'center';
        c.fillStyle = '#f0f5ef';
        c.fillText(text, w / 2, h * 0.74, w - 8);
      },
      parent,
    );
  }
  const wood = surface('plywood', redraw, (c) => {
    c.scale(1024 / 2000, 1024 / 850);
    c.globalCompositeOperation = 'screen';
    c.fillStyle = '#573817';
    c.fillRect(0, 0, 2000, 850);
    c.globalCompositeOperation = 'source-over';
    c.shadowBlur = 38;
    c.shadowColor = 'rgba(27,12,4,.92)';
    c.fillStyle = '#39261b';
    for (const [x, y, w, h] of [
      [54, 48, 379, 390],
      [61, 546, 373, 248],
      [1740, 85, 82, 166],
      [1470, 192, 252, 65],
      [1570, 453, 375, 208],
      [1570, 686, 375, 108],
      [689, 169, 622, 622],
    ])
      c.fillRect(x, y, w, h);
  });
  const top = new THREE.Mesh(bevel(2000, 42, 850, 5), wood);
  // Wrap the exposed edge in a narrow strip of grain, without the baked
  // contact shadows painted onto the horizontal work surface.
  const {uv, normal} = top.geometry.attributes;
  for (let i = 0; i < uv.count; i++) if (normal.getY(i) < 0.5) uv.setY(i, 0.006 + uv.getY(i) * 0.02);
  top.position.set(0, -22, 45);
  top.castShadow = top.receiveShadow = true;
  root.add(top);
  box(0, -79, 192, 1890, 69, 35, 0x272725);
  for (const x of [-925, 925]) {
    for (const z of [-300, 390]) box(x, -396, z, 60, 708, 60, charcoal);
    box(x, -638, 45, 41, 45, 690, charcoal);
  }
  box(0, -638, -300, 1850, 44, 45, charcoal);
  // Powder-coated perforated backing, folded shelf and under-shelf LED diffuser.
  box(0, 268, -385, 2000, 610, 23, black);
  const board = panel(0, 258, -372, 1970, 552, (c) => {
    const g = c.createLinearGradient(0, 0, 0, 552);
    g.addColorStop(0, '#afa798');
    g.addColorStop(0.13, '#575550');
    g.addColorStop(0.7, '#252622');
    g.addColorStop(1, '#151515');
    c.fillStyle = g;
    c.fillRect(0, 0, 1970, 552);
    for (let y = 10; y < 552; y += 22)
      for (let x = 10; x < 1970; x += 22) {
        c.fillStyle = '#83817a';
        c.fillRect(x, y, 5, 10);
        c.fillStyle = '#181817';
        c.fillRect(x, y, 5, 9);
      }
  });
  board.receiveShadow = true;
  box(0, 554, -307, 2020, 21, 186, charcoal);
  box(0, 539, -243, 1950, 11, 20, steel);
  const strip = box(0, 532, -236, 1938, 6, 12, ivory);
  strip.material.emissive.setHex(0xffe1bc).multiplyScalar(3);
  const task = new THREE.PointLight(0xffe8c6, 1, 0, 2);
  task.position.set(24, 504, -200);
  root.add(task);
  for (const x of [-986, 986]) box(x, 269, -356, 24, 562, 38, charcoal);
  // Keep test gear above the instruments and leave the mat clear.
  function fixture(x: number, y: number, z: number) {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    root.add(g);
    return g;
  }
  function metalPart(g: THREE.Group, geo: THREE.BufferGeometry, x: number, y: number, z: number, color: number) {
    const metal = color === steel || color === alloy;
    const m = new THREE.Mesh(
      geo,
      new THREE.MeshStandardMaterial({color, metalness: metal ? 0.82 : 0.05, roughness: metal ? 0.31 : 0.58}),
    );
    m.position.set(x, y, z);
    m.castShadow = m.receiveShadow = true;
    g.add(m);
    return m;
  }
  function disc(g: THREE.Group, x: number, y: number, z: number, r: number, h: number, color: number) {
    return metalPart(g, new THREE.CylinderGeometry(r, r, h, 32), x, y, z, color).rotateX(Math.PI / 2);
  }
  function forging(g: THREE.Group, points: number[][], z: number, depth: number, color = steel) {
    const outline = new THREE.Shape(points.map(([x, y]) => new THREE.Vector2(x, y)));
    return metalPart(
      g,
      new THREE.ExtrudeGeometry(outline, {depth, bevelThickness: 0.55, bevelSize: 0.55, bevelSegments: 2}),
      0,
      0,
      z,
      color,
    );
  }
  const oxide = 0x992d21;
  box(155, 418, -362, 842, 28, 15, 0x383b39);
  box(-102, 418, -333, 294, 8, 54, alloy);
  box(-102, 414, -305, 294, 16, 3, charcoal);
  for(let i=0;i<5;i++){
    const g=fixture(-218+i*58, i%2?288:302,-330);
    g.scale.setScalar(i%2?223:195);
    library.attach(g,i%2?'flathead_screwdriver':'screwdriver');
  }
  for(const sign of [-1,1])box(306+sign*16,405,-341,7,8,54,steel);
  const pliers=fixture(306,460,-332);
  pliers.rotation.z=Math.PI;
  pliers.scale.setScalar(180);
  library.attach(pliers,'pliers');
  const meter = fixture(157, 373, -336);
  box(0, 0, 0, 89, 184, 42, oxide, meter);
  box(0, 0, 19, 78, 169, 10, charcoal, meter);
  panel(
    0,
    0,
    24.2,
    73,
    158,
    (c) => {
      c.fillStyle = '#242526';
      c.fillRect(0, 0, 73, 158);
      c.fillStyle = '#e4e2dc';
      c.font = 'bold 5px sans-serif';
      c.fillText('UNI-T     UT890D+', 6, 8);
      c.fillStyle = '#a4af98';
      c.fillRect(5, 13, 63, 30);
      c.fillStyle = '#273426';
      c.font = '20px monospace';
      c.fillText('0.000', 7, 36);
      c.fillStyle = '#dedace';
      c.font = '4px monospace';
      c.textAlign = 'center';
      ['OFF', 'V~', 'V', 'Ω', 'Hz', 'µA', 'mA', 'A'].forEach((v, i) => {
        const a = (i - 3.5) * 0.58;
        c.fillText(v, 36 + 29 * Math.sin(a), 95 - 29 * Math.cos(a));
      });
      c.fillText('10A    mA    COM    VΩ', 36, 151);
    },
    meter,
  );
  disc(meter, 0, -14, 26, 23, 5, black);
  disc(meter, 0, -14, 30, 19, 5, 0x393a38);
  box(0, -14, 34, 10, 39, 9, charcoal, meter).rotation.z = 0.65;
  for (let i = 0; i < 4; i++) {
    const x = i * 17 - 25.5;
    box(x, 27, 26, 12, 6, 4, i === 0 ? 0xc18c27 : alloy, meter);
    disc(meter, x, -58, 25, 6, 3, i === 2 ? black : oxide);
    disc(meter, x, -58, 27, 3.6, 1, black);
  }
  function cable(points: number[][], radius: number, color = black) {
    const path = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
    const tube = new THREE.Mesh(
      new THREE.TubeGeometry(path, 48, radius, 9, false),
      new THREE.MeshStandardMaterial({color, roughness: 0.44}),
    );
    tube.castShadow = true;
    root.add(tube);
    return tube;
  }
  for (let i = 0; i < 3; i++) {
    const x = 490 + i * 26;
    box(x, 442, -350, 8, 10, 48, steel);
    cable(
      [
        [x - 38, 263, -332 - i * 8],
        [x - 42, 385, -333 - i * 8],
        [x, 449, -333 - i * 8],
        [x + 48, 385, -333 - i * 8],
        [x + 26, 253, -332 - i * 8],
        [x + 4, 199, -332 - i * 8],
      ],
      4,
      i === 1 ? 0x993525 : black,
    );
  }
  // Normalize the whole visual envelope, including feet and controls, in mm.
  // Manufacturer order is W × D × H; the viewer is Y-up.
  let start = root.children.length;
  function equipment(name: string, x: number, z: number, width: number, depth: number, height: number) {
    const unit = new THREE.Group();
    unit.name = name;
    unit.add(...root.children.slice(start));
    const bounds = new THREE.Box3().setFromObject(unit, true);
    const size = bounds.getSize(new THREE.Vector3());
    unit.scale.set(width / size.x, height / size.y, depth / size.z);
    const center = bounds.getCenter(new THREE.Vector3());
    center.y = bounds.min.y;
    unit.position.set(x, 0, z).sub(center.multiply(unit.scale));
    root.add(unit);
    start = root.children.length;
    return unit;
  }
  // Enclosed printer, rails, suspended toolhead and plate.
  box(-510, 196, -266, 322, 392, 34, alloy);
  for (const x of [-662, -358]) box(x, 196, -117, 18, 392, 322, alloy);
  box(-510, 17, -116, 321, 34, 321, alloy);
  box(-510, 370, 30, 320, 46, 38, alloy);
  for (const x of [-657, -363]) box(x, 191, 42, 25, 319, 18, alloy);
  for (const x of [-651, -369]) box(x, 194, -32, 6, 321, 7, steel);
  const carriage = fixture(0,0,0);
  const platform = box(-510, 111, -106, 247, 18, 247, black,carriage);
  const plate = box(-510, 121, -106, 247, 3, 247, 0x91754a,carriage);
  const rail = box(-510, 296, -54, 280, 13, 15, steel);
  const head = fixture(0,0,0);
  box(-531, 268, -41, 57, 75, 53, ivory, head);
  box(-531, 224, -37, 23, 15, 24, black, head);
  metalPart(head,new THREE.CylinderGeometry(6,1,9,16),-531,212,-37,0xc99753);
  head.add(dial(-531, 266, -11, 21, charcoal));
  for(let j=0;j<6;j++)box(-531,254+j*5,-2,25,2,2,black,head);
  const loom = cable(
    [
      [-531, 304, -43],
      [-500, 361, -87],
      [-391, 328, -171],
      [-409, 278, -242],
    ],
    5,
  );
  const pane = box(-510, 188, 53, 272, 312, 4, 0x121315);
  pane.material.transparent = true;
  pane.material.opacity = 0.76;
  pane.material.roughness = 0.12;
  pane.material.metalness = 0.46;
  pane.material.depthWrite = false;
  pane.castShadow = false;
  const lid = box(-510, 391, -112, 314, 5, 313, black);
  lid.material.roughness = 0.12;
  lid.material.transparent = true;
  lid.material.opacity = 0.7;
  lid.castShadow = false;
  box(-376, 195, 64, 37, 12, 16, ivory);
  for (const y of [77, 289]) box(-645, y, 58, 19, 41, 11, black);
  panel(-410, 381, 50, 65, 15, (c) => {
    c.fillStyle = '#97999a';
    c.fillRect(0, 0, 65, 15);
    c.fillStyle = '#323435';
    c.font = 'bold 12px sans-serif';
    c.fillText('P2S', 30, 12);
  });
  box(-612, 381, 58, 103, 63, 13, black).rotation.x = -0.18;
  panel(-612, 381, 65, 94, 55, (c) => {
    c.fillStyle = '#11191b';
    c.fillRect(0, 0, 94, 55);
    c.fillStyle = '#cdd9cf';
    c.font = '8px monospace';
    c.fillText('Ready', 6, 12);
    for (let i = 0; i < 3; i++) {
      c.fillStyle = i ? '#313b3a' : '#278765';
      c.fillRect(5 + 25 * i, 18, 21, 24);
      c.fillStyle = '#eee';
      c.fillRect(13 + 25 * i, 26, 6, 6);
    }
  }).rotation.x = -0.18;
  // https://store.bblcdn.eu/s8/default/2228551672c643a9a971b10e9ed10fbe/P2S_spec.pdf
  const printer=equipment(profile.printer, -750, -137, 392, 406, 478);
  // Undo the case's per-axis normalization so the active surface is 256 mm square.
  const ps=printer.scale;
  for(const mesh of [plate,platform])mesh.scale.set(256/(ps.x*247),1,256/(ps.z*247));
  const nozzleY=207.5;
  const bedCenter=printer.position.clone().add(new THREE.Vector3(-510,nozzleY,-106).multiply(ps));
  function dock(){
    const home=root.localToWorld(bedCenter.clone());
    const mm=root.scale.x;
    pane.material.opacity=.08;
    loom.visible=false;
    return {
      home,mm,
      // XY travel is horizontal. The P2S lowers its bed as the layers build up.
      move(offset:THREE.Vector3){
        head.position.set(21+offset.x/(ps.x*mm),0,-69+offset.z/(ps.z*mm));
        rail.position.z=-54+head.position.z;
        carriage.position.y=nozzleY-122.5-offset.y/(ps.y*mm);
      },
      restore(){
        pane.material.opacity=.76;
        loom.visible=true;
        head.position.set(0,0,0);
        rail.position.z=-54;
        carriage.position.y=0;
      },
    };
  }
  // Bench instruments along the back edge.
  box(312, 93, -144, 300, 186, 66, ivory);
  box(275, 97, -110, 190, 130, 4, black);
  for (let i = 0; i < 26; i++) box(191 + i * 9, 186, -150, 4, 1, 32, 0xb9b9b7);
  panel(275, 97, -107, 182, 122, (c) => {
    c.fillStyle = '#10212d';
    c.fillRect(0, 0, 182, 122);
    c.fillStyle = '#2a3b48';
    for (let i = 0; i < 182; i += 15) {
      c.fillRect(i, 0, 1, 122);
      c.fillRect(0, i, 182, 1);
    }
    c.fillStyle = '#141719';
    c.fillRect(0, 0, 182, 12);
    c.fillRect(0, 110, 182, 12);
    c.fillStyle = '#61a1d1';
    c.font = 'bold 7px sans-serif';
    c.fillText('RIGOL    CH1   500mV     10us/div      AUTO', 3, 9);
    c.font = '6px monospace';
    c.fillText('  1      2       3      4      1.25 GSa/s', 3, 119);
    for (let i = 0; i < 182; i++) {
      c.fillStyle = '#ffdb53';
      c.fillRect(i, 38 + 20 * Math.sin(i / 5), 1, 1.5);
      c.fillStyle = '#53deea';
      c.fillRect(i, 82 + 12 * Math.sin(i / 3), 1, 1.5);
    }
  });
  for (const [x, y, r] of [
    [388, 49, 10],
    [430, 49, 10],
    [384, 137, 6],
    [384, 158, 6],
    [402, 107, 7],
    [430, 107, 7],
    [450, 89, 7],
  ]) {
    dial(x, y, -106, r + 1, steel);
    dial(x, y, -103, r, ivory);
  }
  for (let i = 0; i < 15; i++) {
    const x = i < 6 ? 402 + 20 * (i % 3) : 384 + 22 * (i % 3),
      y = i < 6 ? 157 - 17 * Math.floor(i / 3) : 92 - 12 * Math.floor((i - 6) / 3);
    box(x, y, -109, 16, 8, 6, 0x858681);
    box(x, y, -105, 14, 6, 3, i === 2 ? 0xa3cfa2 : ivory);
  }
  function dial(x: number, y: number, z: number, r: number, color: number) {
    const knob = new THREE.Mesh(
      new THREE.CylinderGeometry(r, r, 16, 32),
      new THREE.MeshStandardMaterial({color, metalness: color === steel ? 0.89 : 0.22, roughness: 0.32}),
    );
    knob.rotation.x = Math.PI / 2;
    knob.position.set(x, y, z);
    knob.castShadow = true;
    root.add(knob);
    return knob;
  }
  for (let i = 0; i < 4; i++) dial(309 + i * 38, 18, -106, 9, colors[i]);
  panel(259, 172, -110, 165, 14, (c) => {
    c.fillStyle = '#e7e7e4';
    c.fillRect(0, 0, 165, 14);
    c.font = 'bold 10px sans-serif';
    c.fillStyle = '#174484';
    c.fillText('RIGOL', 0, 11);
    c.fillStyle = '#1c2024';
    c.fillText('DHO804', 36, 11);
    c.font = '6px sans-serif';
    c.fillText('70 MHz    12 BIT   1.25 GSa/s', 84, 10);
  });
  for (let i = 0; i < 4; i++) {
    dial(309 + i * 38, 18, -101, 6, steel);
    dial(309 + i * 38, 18, -99, 3, black);
  }
  box(180, 19, -110, 11, 17, 5, 0x4b6652);
  box(197, 19, -110, 5, 12, 4, black);
  for (let i = 0; i < 19; i++) box(213 + 4 * i, 18, -110, 1.8, 13, 2, 0x9f9f99);
  // RIGOL DHO800 data sheet, Mechanical Characteristics.
  equipment('RIGOL DHO804', 595, -156, 265.35, 77.38, 161.75);
  box(547, 118, -215, 154, 236, 208, 0xbac2c5);
  box(547, 118, -109, 144, 226, 6, charcoal);
  panel(547, 178, -105, 122, 79, (c) => {
    c.fillStyle = '#11191c';
    c.fillRect(0, 0, 122, 79);
    c.font = 'bold 28px monospace';
    c.fillStyle = '#65efd6';
    c.fillText('00.00 V', 2, 31);
    c.fillStyle = '#ffba59';
    c.fillText('0.000 A', 2, 65);
  });
  dial(577, 94, -103, 26, steel);
  box(513, 95, -103, 33, 17, 12, 0x41b391);
  for (let i = 0; i < 3; i++) dial(502 + 44 * i, 34, -99, 12, [0xe04b42, 0x188967, black][i]);
  for (let i = 0; i < 9; i++) box(547, 237, -288 + i * 11, 100, 2, 4, charcoal);
  for (const x of [500, 535]) box(x, 66, -104, 22, 10, 6, black);
  for (let i = 0; i < 3; i++) dial(502 + i * 44, 34, -95, 6, black);
  label('JESVERTY', 542, 126, -105, 78, 11);
  // Provisional only: related SPS-3010C envelope. Do not use shipping dimensions.
  equipment('Jesverty SPS-3010M (estimated)', 817, -214, 91, 180, 157);
  cable(
    [
      [309, 16, -117],
      [309, 6, -54],
      [278, 6, -37],
      [402, 5, -57],
      [562, 4, -72],
      [645, 9, -104],
      [660, 8, -245],
    ].map(([x, y, z]) => [x + 280, y, z]),
    2.6,
  );
  // A steel slide and opposed inside/outside jaws, lying flat on the left pad.
  box(-752, 4, 290, 388, 8, 265, 0x303333);
  const liner = panel(
    -752,
    8.1,
    290,
    378,
    255,
    (c) => {
      c.fillStyle = '#282a29';
      c.fillRect(0, 0, 378, 255);
      for (let y = 0; y < 255; y += 2) {
        c.fillStyle = y % 4 ? '#303231' : '#363837';
        c.fillRect(0, y, 378, 0.6);
      }
      c.strokeStyle = '#161716';
      c.strokeRect(4, 4, 370, 247);
    },
    root,
    true,
  );
  liner.rotation.x = -Math.PI / 2;
  liner.receiveShadow = true;
  const slide = fixture(-898, 13, 227);
  slide.rotation.x = -Math.PI / 2;
  slide.rotation.z = -0.065;
  box(116, 0, 0, 233, 16, 5, steel, slide);
  panel(
    114,
    0,
    2.6,
    224,
    14,
    (c) => {
      c.fillStyle = '#bdbdb7';
      c.fillRect(0, 0, 224, 14);
      c.fillStyle = '#191917';
      c.font = '4px sans-serif';
      c.fillText('0–150 mm    0.01 mm', 171, 10);
      c.translate(7, 0);
      for (let i = 0; i <= 150; i++) {
        c.fillRect(i, 0, 0.28, i % 5 ? 3 : 6);
        if (i % 10 === 0) c.fillText(String(i), i, 12);
      }
    },
    slide,
  );
  for (const [x, d] of [
    [9, -1],
    [49, 1],
  ]) {
    forging(
      slide,
      [
        [0, -44],
        [d * 4, -41],
        [d * 12, -15],
        [d * 12, 12],
        [d * 4, 25],
        [0, 26],
      ].map(([u, v]) => [x + u, v]),
      -4,
      7,
    );
  }
  box(68, 0, 7, 55, 26, 11, black, slide);
  panel(
    68,
    1,
    12.6,
    46,
    20,
    (c) => {
      c.fillStyle = '#282929';
      c.fillRect(0, 0, 46, 20);
      c.fillStyle = '#a3b095';
      c.fillRect(1, 1, 36, 12);
      c.fillStyle = '#1d201e';
      c.font = '10px monospace';
      c.fillText('40.00', 5, 11);
      c.fillStyle = '#ecce69';
      c.fillRect(3, 15, 7, 4);
      c.fillStyle = '#eee';
      c.font = '4px sans-serif';
      c.fillText('ZERO    mm/in', 13, 19);
    },
    slide,
  );
  disc(slide, 83, -13, 4, 6, 5, alloy);
  const snips=fixture(-750,18,330);
  snips.rotation.x=-Math.PI/2;snips.rotation.z=-1.38;snips.scale.setScalar(166);
  library.attach(snips,'pliers');
  const tape=fixture(-592,8,216);tape.rotation.y=Math.PI;
  library.attach(tape,'measuring_tape_01');
  for (const side of [-1, 1])
    forging(
      slide,
      [
        [111, -119],
        [122, -122],
        [241, -122 + side * 6],
        [247, -121 + side * 6],
        [159, -118 + side * 4],
      ].map(([x, y]) => [x - 85, y]),
      -4,
      2,
      alloy,
    );
  const cues = new Set(plan.steps.flatMap((step) => step.tracks.map((t) => t.tool).filter((t) => !!t)));
  if (plan.tools.some((t) => /driver|hex key/i.test(t))) cues.add('driver');
  if (plan.tools.some((t) => /glue|adhesive/i.test(t))) cues.add('glue');
  if (plan.tools.some((t) => /probe|meter/i.test(t))) cues.add('probe');
  if (plan.tools.some((t) => /cut|knife/i.test(t))) cues.add('cutter');
  let slot = 0;
  for (const kind of cues) {
    if (kind === 'nozzle' || kind === 'driver') continue;
    const tool = makeTool(kind);
    tool.rotation.z = -Math.PI / 2;
    tool.scale.setScalar(120);
    tool.position.set(
      -931 + (slot % 2) * 190,
      kind === 'cutter' ? 23 : kind === 'glue' ? 18 : 13,
      90 + Math.floor(slot / 2) * 43,
    );
    slot++;
    root.add(tool);
  }
  // Two distinct trays: scaled project previews and staged workshop kits.
  const trayStart = root.children.length;
  box(488, 8, 96, 390, 16, 220, charcoal);
  for (let j = 0; j < 8; j++) box(344 + (j % 4) * 96, 17, 42 + Math.floor(j / 4) * 99, 90, 3, 93, 0x353536);
  box(488, 6, 282, 390, 12, 126, charcoal);
  label('PROJECT', 488, 10, 207, 117, 18);
  label('PICKS', 488, 8, 346, 85, 16);
  for (const x of [296, 680]) {
    box(x, 19, 96, 5, 16, 218, black);
    box(x, 13, 282, 5, 14, 126, black);
  }
  for (const z of [-10, 96, 202]) box(488, 19, z, 383, 14, 4, black);
  for (const x of [392, 488, 584]) box(x, 19, 96, 4, 14, 210, black);
  const trays = fixture(trayX, 0, trayZ);
  trays.add(...root.children.slice(trayStart, -1), picks);
  // Suspended under the left wing, with a clear central knee space.
  const cabinet = fixture(-708, -190, 449);
  box(0, 0, -107, 330, 292, 214, black, cabinet);
  const drawers = profile.drawers.map(({name}, i) => {
    const group = new THREE.Group();
    cabinet.add(group);
    group.position.set(-79 + (i % 2) * 158, 91 - Math.floor(i / 2) * 91, 0);
    box(0, 0, 0, 151, 84, 12, 0x424446, group);
    box(0, -32, -79, 146, 7, 151, steel, group);
    for (const x of [-70, 70]) box(x, -4, -79, 6, 56, 151, steel, group);
    for (let j = 0; j < 6; j++) {
      const x = -41 + (j % 3) * 41,
        z = -44 - Math.floor(j / 3) * 57;
      if (i === 0) {
        const bolt = new THREE.Mesh(
          new THREE.CylinderGeometry(4, 4, 34, 10),
          new THREE.MeshStandardMaterial({color: steel, metalness: 0.85, roughness: 0.25}),
        );
        bolt.position.set(x, -23, z);
        bolt.rotation.x = Math.PI / 2;
        group.add(bolt);
        box(x, -21, z + 15, 15, 14, 7, steel, group);
      } else {
        box(x, -22, z, 30, 10, 39, i === 1 ? 0x1b574a : charcoal, group);
        box(x, -13, z, 18, 9, 17, i === 1 ? steel : colors[i], group);
      }
    }
    const handle = box(0, -24, 11, 74, 9, 15, steel, group);
    label(name, 0, 10, 7, 115, 27, group);
    group.traverse((child) => (child.userData.drawer = i));
    return {group, handle};
  });
  function update(open: number, selected: number[]) {
    drawers.forEach(({group, handle}, i) => {
      group.position.z = i === open ? 130 : 0;
      handle.material.emissive.setHex(i === open ? 0x613a1d : 0);
    });
    releaseProps(picks);
    selected.forEach((i, j) => {
      const x = 322 + (j % 8) * 47,
        z = 244 + Math.floor(j / 8) * 37;
      box(x, 16, z, 38, 8, 33, colors[i], picks);
      if (i === 0) {
        for (let k = -1; k <= 1; k++) {
          box(x + 10 * k, 24, z, 4, 4, 22, steel, picks);
          box(x + 10 * k, 24, z + 8, 8, 8, 6, ivory, picks);
        }
      } else {
        box(x, 23, z, 32, 5, 26, i === 1 ? 0x13664e : charcoal, picks);
        box(x, 28, z, 15, 6, 12, steel, picks);
      }
    });
  }
  function hit(camera: THREE.Camera, point: THREE.Vector2) {
    const ray = new THREE.Raycaster();
    ray.setFromCamera(point, camera);
    return ray.intersectObject(root, true)[0]?.object.userData;
  }
  function close() {
    for (const {group, handle} of drawers) {
      group.position.z = 0;
      handle.material.emissive.setHex(0);
    }
  }
  function light(scale: number) {
    task.intensity = 98000 * scale * scale;
    task.distance = 1030 * scale;
  }
  function slideDrawer(i:number,fraction:number){
    drawers[i].group.position.z=130*THREE.MathUtils.clamp(fraction,0,1);
    redraw();
  }
  return {root, update, hit, close, light, dock, slideDrawer, drawerPosition:(i:number)=>drawers[i].group.position.z/130};
}

// The room is anchored at the assembly footprint, in scene units.
export function makeRoom(span: number, mm: number, redraw: () => void, benchOnly = false) {
  const root = new THREE.Group();
  const edge = Math.max(span * 1.7 + 2100 * mm, 4400 * mm);
  const height = Math.max(3100 * mm, span * 1.4);
  const back = benchOnly ? -680 * mm : -span * 0.78 - 1100 * mm;
  function block(x: number, y: number, z: number, w: number, h: number, d: number, color: number) {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(w, h, d),
      new THREE.MeshStandardMaterial({color, roughness: 0.57, metalness: 0.24}),
    );
    mesh.position.set(x, y, z);
    mesh.receiveShadow = true;
    root.add(mesh);
    return mesh;
  }
  const concrete = surface('garage_floor', redraw, (c) => {
    c.fillStyle = 'rgba(57,65,72,.52)';
    c.fillRect(0, 0, 1024, 1024);
    c.fillStyle = 'rgba(16,16,14,.44)';
    c.fillRect(0, 0, 2, 1024);
    c.fillRect(0, 0, 1024, 2);
  });
  concrete.map!.wrapS = concrete.map!.wrapT = THREE.RepeatWrapping;
  concrete.map!.repeat.set(5, 5);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(2 * edge, 2 * edge), concrete);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  root.add(floor);
  if (!benchOnly) {
    const width = span * 1.32;
    for (const sign of [-1, 1]) {
      block(0, 0.1 * mm, (sign * width) / 2, width, 0.2 * mm, 22 * mm, 0xb58a3f);
      block((sign * width) / 2, 0.1 * mm, 0, 22 * mm, 0.2 * mm, width, 0xb58a3f);
    }
  }
  const plaster = surface('painted_plaster_wall', redraw, (c) => {
    const shade = c.createLinearGradient(0, 0, 0, 1024);
    shade.addColorStop(0, 'rgba(32,34,33,.24)');
    shade.addColorStop(0.48, 'rgba(31,35,36,.08)');
    shade.addColorStop(0.95, 'rgba(32,37,42,.40)');
    shade.addColorStop(1, 'rgba(26,30,34,.9)');
    c.fillStyle = shade;
    c.fillRect(0, 0, 1024, 1024);
  });
  for (const side of [false, true]) {
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(edge * 2, height), plaster);
    wall.position.set(side ? -edge : 0, height / 2, side ? 0 : back);
    wall.rotation.y = side ? Math.PI / 2 : 0;
    wall.receiveShadow = true;
    root.add(wall);
  }
  block(0, 55 * mm, back + 10 * mm, edge * 2, 110 * mm, 20 * mm, 0x31302d);
  for (const h of [1430, 1460]) block(0, h * mm, back + 16 * mm, edge * 2, 14 * mm, 16 * mm, 0x706f67);
  for (let i = -4; i <= 4; i++) block(i * 900 * mm, 1445 * mm, back + 27 * mm, 24 * mm, 70 * mm, 9 * mm, 0x44484a);
  for (const sign of [-1, 1]) {
    const x = sign * (benchOnly ? 1520 * mm : edge * 0.63);
    block(x, 1850 * mm, back + 27 * mm, 1350 * mm, 1670 * mm, 40 * mm, 0x282929);
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++) {
        const glass = block(
          x + (i - 1) * 440 * mm,
          (1850 + (j - 1) * 545) * mm,
          back + 54 * mm,
          420 * mm,
          523 * mm,
          17 * mm,
          0x85959a,
        );
        glass.material.emissive.setHex(0xdbeeff).multiplyScalar(0.6 + j * 0.6);
      }
    block(x, 921 * mm, back + 72 * mm, 1970 * mm, 40 * mm, 160 * mm, 0x6a6965);
  }
  return root;
}
