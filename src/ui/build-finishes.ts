import * as THREE from 'three';

// Round the edges of the display props only. Keep the six original UV islands.
export function bevel(w: number, h: number, d: number, radius: number) {
  const r = Math.min(radius, w * 0.48, h * 0.48, d * 0.48);
  if (r < 0.6) return new THREE.BoxGeometry(w, h, d);
  const geo = new THREE.BoxGeometry(w, h, d, 5, 5, 5);
  const {position, normal} = geo.attributes;
  const p = new THREE.Vector3(),
    n = new THREE.Vector3();
  const size = new THREE.Vector3(w, h, d).multiplyScalar(0.5);
  for (let i = 0; i < position.count; i++) {
    p.fromBufferAttribute(position, i);
    for (const axis of ['x', 'y', 'z'] as const) {
      const t = p[axis] / size[axis];
      n[axis] = Math.sign(t) * Math.max(0, (Math.abs(t) - 0.2) / 0.8);
      p[axis] = Math.sign(t) * (size[axis] - r);
    }
    // Project the bevel back to the same plane as its face so texture density
    // remains continuous over the large flat section and the curved edges.
    const u = normal.getX(i) ? (-Math.sign(normal.getX(i)) * p.z) / d : p.x / w;
    const v = normal.getY(i) ? (-Math.sign(normal.getY(i)) * p.z) / d : p.y / h;
    n.normalize();
    p.addScaledVector(n, r);
    geo.attributes.uv.setXY(i, 0.5 + u, 0.5 + v);
    normal.setXYZ(i, n.x, n.y, n.z);
    position.setXYZ(i, p.x, p.y, p.z);
  }
  return geo;
}

// Start with a neutral surface while the locally bundled photograph decodes.
export function surface(
  scan: 'plywood' | 'garage_floor' | 'painted_plaster_wall',
  redraw: () => void,
  paint?: (ctx: CanvasRenderingContext2D) => void,
) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1024;
  const c = canvas.getContext('2d')!;
  c.fillStyle = scan === 'plywood' ? '#986c45' : '#888886';
  c.fillRect(0, 0, 1024, 1024);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  const img = new Image();
  img.onload = () => {
    c.drawImage(img, 0, 0, 1024, 1024);
    paint?.(c);
    map.needsUpdate = true;
    redraw();
  };
  img.src = './workshop/' + scan + '.jpg';
  map.addEventListener('dispose', () => {
    img.onload = null;
  });
  return new THREE.MeshStandardMaterial({
    map,
    roughness: scan === 'plywood' ? 0.52 : 0.89,
    bumpMap: map,
    bumpScale: 0.00018,
  });
}

// Give the workshop a single dominant window light. The CAD editor uses Z up;
// its own lights and renderer settings are restored on leaving the workshop.
export function workshopLight(renderer: THREE.WebGLRenderer, scene: THREE.Scene, parent: THREE.Group) {
  const old = scene.children.filter((node) => node instanceof THREE.Light && node.visible);
  const shadows = renderer.shadowMap;
  const saved = {enabled: shadows.enabled, type: shadows.type, environment: scene.environmentIntensity};
  const key = new THREE.DirectionalLight(0xffedd7, 3.4);
  const fill = new THREE.HemisphereLight(0xcfe2ff, 0xc69b70, 0.47);
  const rim = new THREE.DirectionalLight(0xd9edff, 0.65);
  rim.position.set(3, 2, -2);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 3.5;
  key.shadow.bias = -0.00015;
  parent.add(key, key.target, fill, rim);
  function set(center: THREE.Vector3 | null, extent = 1) {
    key.visible = fill.visible = rim.visible = !!center;
    for (const node of old) node.visible = !center;
    shadows.enabled = center ? true : saved.enabled;
    shadows.type = center ? THREE.PCFShadowMap : saved.type;
    scene.environmentIntensity = center ? 0.32 : saved.environment;
    if (!center) return;
    key.target.position.copy(center);
    key.position.copy(center).addScaledVector(new THREE.Vector3(-1.15, 1.95, 0.84), extent);
    const camera = key.shadow.camera;
    Object.assign(camera, {
      left: -extent,
      right: extent,
      top: extent,
      bottom: -extent,
      near: 0.01 * extent,
      far: 5 * extent,
    });
    camera.updateProjectionMatrix();
    key.shadow.normalBias = 0.0007 * extent;
  }
  return {
    set,
    dispose() {
      set(null);
      key.shadow.dispose();
    },
  };
}
