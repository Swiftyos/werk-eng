import * as T from 'three';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';

export type XYZ = [number, number, number];
interface Issue {wire?: string; code: string; message: string; point?: XYZ}
export interface Wire {
  id: string; from: string; to: string; net: string; color: string; awg: number;
  points: XYZ[]; diameter_mm: number; length_mm: number; cut_mm: number;
  style?: string; bundle?: string; covering?: string; issues: Issue[];
  route?: {via?: (XYZ | string)[]; mode?: string; slack_pct?: number};
}
export interface Physical {
  ports: Record<string, {position_mm: XYZ; direction?: XYZ}>;
  features: Record<string, {position_mm: XYZ; direction?: XYZ; bore_mm?: number}>;
  obstacles: {id: string; min: XYZ; max: XYZ}[];
  routes: Wire[]; issues: Issue[]; steps: {wire: string; text: string}[]; unchecked: string[];
}
export interface Options {
  selected: string; isolate: boolean; xray: boolean; labels: boolean; color: string; detail: string;
}
export function wireColor(w: Wire, mode: string) {
  if (mode === 'Checks') return w.issues?.length ? '#ff7354' : '#2dd4bc';
  if (mode === 'Net' || mode === 'Bundle') {
    const key = (mode === 'Net' ? w.net : w.bundle) || w.id;
    let hash = 37;
    for (const c of String(key)) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
    return `hsl(${(hash * 137) % 360}, 84%, 63%)`;
  }
  const name = String(w.color || '').toLowerCase();
  if (name === 'black' || name === '#000000') return '#303743';
  return /^(#[a-f\d]{3}(?:[a-f\d]{3})?|[a-z]+)$/.test(name) && CSS.supports('color', name) ? name : '#adc3d8';
}
const vec = (p: XYZ) => new T.Vector3(...p);
const y = new T.Vector3(0, 1, 0);

export function createWiringScene(host: HTMLElement, pick: (kind: string, id: string) => void) {
  const renderer = new T.WebGLRenderer({alpha: true, antialias: true});
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const canvas = renderer.domElement;
  host.append(canvas);
  const camera = new T.PerspectiveCamera(36, 1, .01, 100000);
  camera.up.set(0, 0, 1);
  const orbit = new OrbitControls(camera, canvas);
  const scene = new T.Scene(), model = new T.Group();
  const sun = new T.DirectionalLight(0xfff4dd, 2.1);
  sun.position.set(3, -4, 7);
  const rim = new T.DirectionalLight(0xb2daff, 1.8);
  rim.position.set(-4, 3, 1);
  scene.add(model, sun, rim, new T.HemisphereLight(0xffffff, 0x919bb4, 1.65));
  const labels: {el: HTMLElement; at: T.Vector3}[] = [];
  const bounds = new T.Box3();
  let size = 1, first = true;
  const animate: ((fraction: number) => void)[] = [];
  const targets: T.Object3D[] = [];
  function draw() {
    renderer.render(scene, camera);
    const boxes: number[][] = [];
    for (const {el, at} of labels) {
      const p = at.clone().project(camera);
      el.hidden = Math.abs(p.z) > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1;
      el.style.left = `${50 + p.x * 50}%`;
      if (el.hidden) continue;
      const top = (1-p.y)*host.clientHeight/2 - 9 - el.offsetHeight;
      const left = (1+p.x)*host.clientWidth/2 - el.offsetWidth/2;
      const right = left + el.offsetWidth;
      let offset = 0;
      while (offset < 100 && boxes.some(([a,b,c]) => right+2 > a && left-2 < b && Math.abs(top-offset-c) < 21)) offset += 22;
      el.hidden = top-offset < 0 || offset >= 100;
      if (!el.hidden) boxes.push([left,right,top-offset]);
      el.style.top = 'calc(' + (50 - p.y * 50) + '% - ' + offset + 'px)';
    }
  }
  function fit(top = false) {
    const dist = size * 1.4 / Math.min(.98, camera.aspect / 1.34);
    orbit.target.copy(bounds.getCenter(new T.Vector3()));
    const axis = top ? new T.Vector3(0, -.0001, 1) : new T.Vector3(.36, -1, .94);
    camera.position.copy(orbit.target).addScaledVector(axis.normalize(), dist);
    orbit.update();
    draw();
  }
  function resize() {
    const width = host.clientWidth, height = host.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (first && !bounds.isEmpty()) { first = false; fit(); } else draw();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  orbit.addEventListener('change', draw);
  const ray = new T.Raycaster();
  let start = new T.Vector2();
  canvas.onpointerdown = e => { start.set(e.clientX, e.clientY); };
  canvas.onclick = e => {
    if (start.distanceTo(new T.Vector2(e.clientX, e.clientY)) > 5) return;
    const rect = canvas.getBoundingClientRect();
    ray.setFromCamera(new T.Vector2((e.clientX - rect.left) * 2 / rect.width - 1, 1 - (e.clientY - rect.top) * 2 / rect.height), camera);
    const hit = ray.intersectObjects(targets.filter(t => t.visible), false)[0]?.object;
    if (hit) pick(hit.userData.kind, hit.userData.id);
  };
  function clear() {
    releaseHarness(model);
    labels.forEach(({el}) => el.remove());
    labels.length = targets.length = animate.length = 0;
  }
  function label(text: string, at: T.Vector3) {
    const el = document.createElement('span');
    el.textContent = text;
    host.append(el);
    labels.push({el, at});
  }
  const {mesh} = harnessPrimitives(model, targets);
  function build(p: Physical, opts: Options, step: number) {
    clear();
    bounds.makeEmpty();
    for (const item of [...Object.values(p.ports), ...Object.values(p.features)]) bounds.expandByPoint(vec(item.position_mm));
    for (const w of p.routes) for (const pt of w.points || []) bounds.expandByPoint(vec(pt));
    for (const b of p.obstacles) bounds.expandByPoint(vec(b.min)).expandByPoint(vec(b.max));
    if (bounds.isEmpty()) bounds.expandByPoint(new T.Vector3());
    size = Math.max(10, bounds.getSize(new T.Vector3()).length());
    camera.near = size / 10000; camera.far = size * 100;
    orbit.minDistance = size / 200; orbit.maxDistance = size * 30;
    ray.params.Line.threshold = size * .006;
    const grid = new T.GridHelper(size * 3, 60, 0x49647b, 0x354453);
    grid.rotation.x = Math.PI / 2;
    grid.position.copy(bounds.getCenter(new T.Vector3()));
    grid.position.z = bounds.min.z - size * .04;
    grid.material.transparent = true; grid.material.opacity = .34;
    model.add(grid);
    for (const box of p.obstacles) {
      const lo = vec(box.min), hi = vec(box.max), d = hi.clone().sub(lo);
      const body = mesh(new T.BoxGeometry(d.x, d.y, d.z), '#61748a', lo.lerp(hi, .5), opts.xray ? .11 : 1);
      const edges = new T.LineSegments(new T.EdgesGeometry(body.geometry), new T.LineBasicMaterial({color: 0x829ab3, transparent: true, opacity: .36}));
      body.add(edges);
      if (opts.labels && !opts.isolate && !p.routes.some(w => w.id === opts.selected)) label(box.id, body.position);
    }
    drawHarness(model, p, opts, targets, size, step, animate, label);
    resize();
  }
  function focus(point: XYZ) {
    const axis = camera.position.clone().sub(orbit.target).normalize();
    orbit.target.copy(vec(point));
    camera.position.copy(orbit.target).addScaledVector(axis, size * .42);
    orbit.update();
    draw();
  }
  return {build, fit, focus, progress(t: number) { animate.forEach(fn => fn(t)); draw(); }, dispose() {
    observer.disconnect(); orbit.removeEventListener('change', draw); orbit.dispose(); clear();
    renderer.dispose(); renderer.forceContextLoss(); canvas.remove();
  }};
}

// Both viewports share the exact same millimetre geometry. No camera, grid or proxy solids here.
export function releaseHarness(model: T.Group) {
  model.traverse(obj => {
    if (obj instanceof T.Mesh || obj instanceof T.Line) {
      obj.geometry.dispose();
      for (const m of [obj.material].flat()) m.dispose();
    }
  });
  model.clear();
}

function harnessPrimitives(model: T.Group, targets: T.Object3D[]) {
  function mesh(geometry: T.BufferGeometry, color: string, at: T.Vector3, alpha = 1, metalness = .12) {
    const obj = new T.Mesh(geometry, new T.MeshStandardMaterial({color, roughness: .42, metalness,
      transparent: alpha < 1, opacity: alpha, depthWrite: alpha === 1}));
    obj.position.copy(at);
    model.add(obj);
    return obj;
  }
  function target(obj: T.Object3D, kind: string, id: string) {
    obj.userData = {kind, id};
    targets.push(obj);
  }
  return {mesh, target};
}

export function drawHarness(model: T.Group, p: Physical, opts: Options, targets: T.Object3D[],
  size: number, step = -1, animate: ((fraction: number) => void)[] = [],
  label: (text: string, at: T.Vector3) => void = () => {}) {
  const {mesh, target} = harnessPrimitives(model, targets);
  const focal = p.routes.find(w => w.id === opts.selected);
  for (const [kind, entries] of [['port', p.ports], ['clip', p.features]] as const) {
    for (const [id, item] of Object.entries(entries)) {
      const at = vec(item.position_mm), port = kind === 'port';
      const hot = focal && [focal.from, focal.to].includes(id);
      const r = Math.min(2, Math.max(.4, size * .008));
      const bore = p.features[id]?.bore_mm;
      const shape = port ? new T.CylinderGeometry(r, r, 1.3 * r, 12)
        : new T.TorusGeometry(bore ? bore / 2 + r * .35 : r * 1.6, r * .35, 8, 24);
      const obj = mesh(shape, hot ? '#fff1a0' : port ? '#efb260' : '#6ee1dc', at, 1, .4);
      const direction = item.direction;
      if (!port && direction) obj.quaternion.setFromUnitVectors(new T.Vector3(0,0,1), vec(direction).normalize());
      if (port && direction) obj.quaternion.setFromUnitVectors(y, vec(direction).normalize());
      target(obj, kind, id);
      if (opts.labels && (hot || !port || (!focal && !opts.isolate && Object.keys(p.ports).length <= 8))) label(id, at);
    }
  }
  const installed = new Set(p.steps.slice(0, step + 1).map(s => s.wire));
  const bundles = new Map<string, {wire: Wire; points: T.Vector3[]}[]>();
  for (const w of p.routes) {
    const active = w.id === opts.selected;
    if (!w.points || w.points.length < 2 || (step >= 0 ? !installed.has(w.id) : opts.isolate && !active)) continue;
    const current = step >= 0 && p.steps[step].wire === w.id;
    const alpha = step < 0 && focal && !active ? .36 : 1;
    const color = wireColor(w, opts.color);
    const path = new T.CatmullRomCurve3(w.points.map(vec));
    const length = path.getLength();
    if (!length) continue;
    const r = Math.max(.01, w.diameter_mm / 2 || .5);
    const segments = Math.min(1800, Math.max(32, w.points.length * 4, Math.ceil(length / r)));
    const detailed = opts.detail === 'Detail';
    function reveal(obj: T.Mesh | T.Line, count: number, stride: number) {
      target(obj, 'wire', w.id);
      if (current) animate.push(t => obj.geometry.setDrawRange(0, Math.floor(t * count) * stride));
    }
    function tube(curve: T.Curve<T.Vector3>, radius: number, tint: string, opacity = alpha, sides = detailed ? 14 : 8) {
      const obj = mesh(new T.TubeGeometry(curve, segments, radius, sides, false), tint, new T.Vector3(), opacity);
      reveal(obj, segments, sides * 6);
    }
    if (opts.detail === 'Paths') {
      const line = new T.Line(new T.BufferGeometry().setFromPoints(path.getPoints(segments)),
        new T.LineBasicMaterial({color, opacity: alpha, transparent: alpha < 1}));
      model.add(line);
      reveal(line, segments + 1, 1);
    } else {
      const twist = /twist/i.test(w.style || '');
      if (detailed && (twist || /ribbon/i.test(w.style || ''))) {
        const frames = path.computeFrenetFrames(segments, false);
        const count = twist ? 2 : 5;
        for (let k = 0; k < count; k++) {
          const centers = path.getSpacedPoints(segments).map((pt, i) => {
            const a = Math.PI * k + i / segments * length / (r * 9) * Math.PI;
            return pt.addScaledVector(frames.normals[i], twist ? Math.cos(a) * r * .5 : (k - 2) * r * .4)
              .addScaledVector(frames.binormals[i], twist ? Math.sin(a) * r * .5 : 0);
          });
          tube(new T.CatmullRomCurve3(centers), r / count, k === 1 && twist ? '#dde4ea' : color, alpha, 8);
        }
      } else tube(path, r, color);
      if (w.bundle && w.covering !== 'none' && !opts.isolate) {
        const members = bundles.get(w.bundle) || [];
        members.push({wire: w, points: path.getSpacedPoints(80)});
        bundles.set(w.bundle, members);
      } else if (w.covering && w.covering !== 'none') {
        const sleeve = new T.CatmullRomCurve3(path.getSpacedPoints(50).slice(5, 46));
        tube(sleeve, r * 1.32, '#99b3c8', alpha * (opts.xray ? .24 : .78));
      }
      if (detailed) for (const end of [0, 1]) {
        const axis = path.getTangentAt(end).multiplyScalar(end ? -1 : 1);
        for (const [offset, radius, height, tint] of [[1, 1.16, 2, '#eab778'], [2.7, 1.38, 1.4, '#465669']] as const) {
          const collar = mesh(new T.CylinderGeometry(r * radius, r * radius, r * height, 16), tint,
            path.getPointAt(end).addScaledVector(axis, offset * r), alpha, .48);
          collar.quaternion.setFromUnitVectors(y, axis);
          if (current && end) animate.push(t => { collar.visible = t >= .99; });
        }
      }
    }
  }
  // Only cover common spans. Diverging branches must remain visible at both ends.
  for (const [id, members] of bundles) {
    if (members.length < 2 || !members.some(m => m.wire.covering)) continue;
    const anchor = members[0];
    const diameter = Math.max(...members.map(m => m.wire.diameter_mm || 1));
    const tolerance = diameter * Math.sqrt(members.length) * 1.7;
    const owner = members.find(m => m.wire.id === opts.selected) || anchor;
    let centers: T.Vector3[] = [], radius = 0;
    function flush() {
      if (centers.length >= 3) {
        const path = new T.CatmullRomCurve3(centers);
        const sleeve = mesh(new T.TubeGeometry(path, centers.length * 2, radius + diameter * .16, 16),
          '#8ca9ba', new T.Vector3(), opts.xray ? .32 : .94);
        target(sleeve, 'wire', owner.wire.id);
        if (opts.labels && owner.wire.id === opts.selected) label(id, path.getPointAt(.5));
        if (step >= 0 && members.some(m => m.wire.id === p.steps[step].wire)) {
          animate.push(t => { sleeve.visible = t === 1; });
        }
      }
      centers = []; radius = 0;
    }
    for (const pt of anchor.points.slice(5, -5)) {
      const nearest = members.map(m => m.points.reduce((a,b) => a.distanceToSquared(pt) < b.distanceToSquared(pt) ? a : b));
      if (nearest.some(q => q.distanceTo(pt) > tolerance)) { flush(); continue; }
      const center = nearest.reduce((sum, q) => sum.add(q), new T.Vector3()).divideScalar(nearest.length);
      centers.push(center);
      nearest.forEach((q,i) => { radius = Math.max(radius, center.distanceTo(q) + (members[i].wire.diameter_mm || 1) / 2); });
    }
    flush();
  }
  for (const issue of p.issues) {
    if (!issue.point || step >= 0 || (opts.isolate && issue.wire !== opts.selected)) continue;
    const dot = mesh(new T.OctahedronGeometry(size * .012), '#ff6035', vec(issue.point));
    dot.material.emissive.set('#ce2600');
    if (issue.wire) target(dot, 'wire', issue.wire);
  }
}
