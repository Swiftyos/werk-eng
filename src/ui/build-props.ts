import * as THREE from 'three';
import type {BuildTrack} from './build-plan.js';

type Tool = NonNullable<BuildTrack['tool']>;
const ink = 0x243343, steel = 0xc4d1da, amber = 0xffac38, mint = 0x55dfbd;

// Only for props: the CAD meshes borrow their geometry from the viewport.
export function releaseProps(group: THREE.Group) {
  group.traverse(node => {
    if (!(node instanceof THREE.Mesh || node instanceof THREE.Sprite)) return;
    if (node instanceof THREE.Mesh) node.geometry.dispose();
    for (const key of ['map','normalMap','roughnessMap','metalnessMap','aoMap']) node.material[key]?.dispose();
    node.material.dispose();
  });
  group.clear();
}

function solid(parent: THREE.Group, geometry: THREE.BufferGeometry, color: number, y: number) {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({
    color, roughness: 0.45, metalness: color === steel ? 0.72 : 0.08,
  }));
  mesh.position.y = y;
  parent.add(mesh);
  return mesh;
}

// Local origin is the contact point, +Y runs up the tool's spindle.
export function makeTool(kind: Tool) {
  const body = new THREE.Group();
  const barrel = (bottom: number, top: number, r: number, color: number, end = r, sides = 24) =>
    solid(body, new THREE.CylinderGeometry(end, r, top - bottom, sides), color, (top + bottom) / 2);
  switch (kind) {
    case 'driver':
      barrel(0, .41, .022, steel, .03, 6);
      barrel(.39, .5, .078, ink);
      barrel(.5, .94, .092, amber, .106, 12);
      barrel(.94, 1, .105, ink);
      for (let i = 0; i < 6; i++) {
        const a = i * Math.PI / 3;
        const grip = barrel(.55, .9, .017, ink, .017, 8);
        grip.position.x = .091 * Math.sin(a);
        grip.position.z = .091 * Math.cos(a);
      }
      break;
    case 'glue':
      barrel(0, .25, .012, amber, .06);
      barrel(.24, .33, .08, ink);
      barrel(.33, .43, .08, 0xe1f2ee, .15);
      barrel(.43, .92, .15, 0xe1f2ee);
      barrel(.52, .8, .152, mint);
      barrel(.92, .98, .15, 0xe1f2ee, .11);
      break;
    case 'nozzle':
      barrel(0, .13, .017, amber, .1, 6);
      solid(body, new THREE.BoxGeometry(.35, .22, .3), steel, .24);
      barrel(.35, .88, .105, ink);
      for (let i = 0; i < 6; i++) barrel(.42 + i * .07, .45 + i * .07, .175, steel);
      barrel(.88, 1, .037, mint);
      break;
    case 'cutter':
      barrel(0, .34, .034, steel, .034, 5);
      barrel(.32, .48, .08, ink, .13, 8);
      barrel(.48, .62, .13, steel, .185);
      barrel(.62, .97, .185, ink);
      barrel(.78, .85, .188, amber);
      barrel(.97, 1, .185, steel);
      break;
    case 'probe':
      barrel(0, .24, .005, steel, .02);
      barrel(.24, .49, .028, 0xed604c, .065);
      barrel(.47, .51, .112, 0xed604c);
      barrel(.51, .91, .069, ink);
      barrel(.91, .99, .069, 0xed604c, .038);
      break;
  }
  return body;
}

function texture(width: number, height: number, draw: (ctx: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  draw(ctx);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

export function workMat() {
  const map = texture(1024, 1024, ctx => {
    ctx.fillStyle = '#192f36';
    ctx.fillRect(0, 0, 1024, 1024);
    for (let i = 1; i < 40; i++) {
      ctx.fillStyle = i % 5 ? '#233d43' : '#365459';
      const p = Math.round(i * 25.6);
      ctx.fillRect(p, 14, 1, 996);
      ctx.fillRect(14, p, 996, 1);
    }
    ctx.strokeStyle = '#578481';
    ctx.lineWidth = 2;
    ctx.strokeRect(14, 14, 996, 996);
  });
  const mat = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial({map, roughness:.87}));
  mat.receiveShadow=true;
  mat.rotation.x = -Math.PI / 2;
  return mat;
}

export function addTray(group: THREE.Group, box: THREE.Box3, unit: number) {
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const width = size.x + unit * .05, depth = size.z + unit * .05;
  const tray = solid(group, new THREE.BoxGeometry(width, unit * .012, depth), 0xbfc4c4, box.min.y - unit * .008);
  tray.position.x = center.x;
  tray.position.z = center.z;
  const lip = solid(group, new THREE.BoxGeometry(width, unit * .012, unit * .009), 0xa9b0b1, box.min.y);
  lip.position.x = center.x;
  lip.position.z = center.z + depth / 2;
  return lip.position.clone();
}
