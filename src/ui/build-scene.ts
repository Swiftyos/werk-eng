import {handling} from './build-handling.ts';
import {toolLibrary, type HandTool} from './build-hand-tools.ts';
import {workshopLight} from './build-finishes.ts';
import {makeBench, makeRoom, matSize, matCenter, trayX, trayZ} from './build-bench.ts';
import {trayLabels} from './build-tray-labels.ts';
import {partSTL} from './build-export.ts';
import {deposition} from './build-deposition.ts';
import {partThumbnail} from './build-thumbnail.ts';
import * as THREE from 'three';
import type {CadViewport} from '../../vendor/viewport/viewport.js';
import type {BuildPlan, BuildStep, BuildTrack, ModelPart, Vec} from './build-plan.js';
import {addTray, makeTool, releaseProps, workMat} from './build-props.ts';

const V = THREE.Vector3;
const up = new V(0, 1, 0);
type Tool = NonNullable<BuildTrack['tool']>;
type Source = {
  group: THREE.Group; restPosition: THREE.Vector3; restQuaternion: THREE.Quaternion;
  restScale: THREE.Vector3; meta: {name?: string; material?: string};
  originalMaterials: Map<THREE.Mesh, THREE.Material | THREE.Material[]>;
};

function sample(path: Vec[], t: number, out: THREE.Vector3) {
  const f = t * (path.length - 1), i = Math.floor(f);
  const a = path[i], b = path[i + 1] ?? a, u = f - i;
  return out.set(a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1]), a[2] + u * (b[2] - a[2]));
}

export function createBuildScene(view: CadViewport, labels: Map<string, string>) {
  const camera: THREE.PerspectiveCamera = view.camera;
  const controls = view.controls;
  const layer = new THREE.Group(), props = new THREE.Group(), bins = new THREE.Group();
  const mat = workMat();
  const defaultLight=new THREE.DirectionalLight(0xfff6eb,1.3);
  props.add(mat,bins,defaultLight);
  layer.add(props);
  const materials = new Map<THREE.Material, THREE.Material>();
  function clean(source: THREE.Material) {
    let copy = materials.get(source);
    if (!copy) {
      copy = source.clone();
      copy.clippingPlanes = null;
      materials.set(source, copy);
    }
    return copy;
  }

  // Borrow only geometry/textures. Leave CAD poses, visibility, highlights, overlays
  // and section cuts untouched, even when entering from an exploded view.
  const parts: ModelPart[] = [];
  const assembly = new THREE.Box3();
  function stage(id: string, source: Source) {
    const pivot = new THREE.Group(), model = new THREE.Group();
    const wrapper = new THREE.Matrix4().compose(source.restPosition, source.restQuaternion, source.restScale);
    if (source.group.parent) wrapper.premultiply(source.group.parent.matrixWorld);
    // Viewer CAD is Z-up. Convert once to the guide's right-handed Y-up frame.
    wrapper.premultiply(new THREE.Matrix4().makeRotationX(-Math.PI / 2));
    for (const [mesh, original] of source.originalMaterials) {
      const base = Array.isArray(original) ? original.map(clean) : clean(original);
      const copy = mesh.clone(false);
      copy.castShadow=copy.receiveShadow=true;
      copy.material = base;
      copy.matrixAutoUpdate = false;
      copy.matrix.identity();
      for (let node: THREE.Object3D | null = mesh; node && node !== source.group; node = node.parent) {
        copy.matrix.premultiply(node.matrix);
      }
      copy.matrix.premultiply(wrapper);
      model.add(copy);
    }
    const box = new THREE.Box3().setFromObject(model);
    const center = box.getCenter(new V()), size = box.getSize(new V());
    assembly.union(box);
    parts.push({id, material: source.meta.material, label: labels.get(id) ?? source.meta.name, center: center.toArray(), size: size.toArray()});
    model.position.copy(center).negate();
    pivot.position.copy(center);
    pivot.add(model);
    layer.add(pivot);
    return {pivot, center, box, size};
  }
  view.modelRoot.updateMatrixWorld(true);
  const staged = new Map<string, ReturnType<typeof stage>>();
  for (const [id, source] of view.parts) staged.set(id, stage(id, source as unknown as Source));
  const span = assembly.getSize(new V()).length() || 1;
  const focus = new THREE.Box3();
  const tools = new Map<Tool, THREE.Group[]>();
  let current: BuildStep | undefined;
  let active = false, disposed = false;
  const hidden: THREE.Object3D[] = [view.modelRoot, view.sectionCapRoot].filter(node => node.visible);
  const floorParent = view.floorMesh.parent;
  const saved = {
    eye: camera.position.clone(), up: camera.up.clone(), target: controls.target.clone(),
    near: camera.near, far: camera.far, inset: view.inset, polar: controls.maxPolarAngle,
    quat: controls._quat.clone(), inverse: controls._quatInverse.clone(),
  };
  const canvas: HTMLCanvasElement = view.renderer.domElement;
  const picking = Object.entries({pointerdown: view.handlePointerDown, pointerup: view.handlePointerUp,
    pointermove: view.handlePointerMove, dblclick: view.handleDoubleClick});

  let tags: ReturnType<typeof trayLabels> | undefined;
  function clearTags() {
    if (!tags) return;
    controls.removeEventListener('change', tags.update);
    tags.dispose();
    tags = undefined;
  }
  let printing: ReturnType<typeof deposition> | undefined;
  const small = span * view.worldToMm <= 500;
  const mm = 1 / view.worldToMm;
  const previews = new THREE.Group(); // Borrowed CAD, never dispose with props.
  let room: THREE.Group | undefined, backdrop: THREE.Group | undefined;
  let lights:ReturnType<typeof workshopLight> | undefined;
  function redraw() { if (!disposed) view.dirty=true; }
  function lightWorkshop(){
    if (!desk?.root.visible) return;
    defaultLight.visible=false;
    desk.light(mm);
    if (backdrop) {
      backdrop.visible=true;
      backdrop.position.copy(desk.root.position);
      backdrop.position.y-=750*mm;
    }
    lights?.set(room?.position??desk.root.position,room?span*1.1+1500*mm:1110*mm);
  }
  let flight = 0;
  function stopFlight() { cancelAnimationFrame(flight); }
  let desk: ReturnType<typeof makeBench> | undefined;
  let inspectPart: ((id:string)=>void) | undefined;
  let openDrawer: ((index:number)=>void) | undefined;
  const library=toolLibrary(redraw);
  let onTake:((name:HandTool)=>void)|undefined;
  const hands=handling(canvas,camera,props,library,mm,redraw,
    ()=>desk?.root.visible && !current ? desk : undefined,
    ()=>current && !printing ? Array.from(staged.values()).filter(p=>p.pivot.visible).map(p=>p.pivot) : [],
    i=>openDrawer?.(i),name=>onTake?.(name));
  const down = new THREE.Vector2();
  function startPick(e:PointerEvent) { stopFlight(); down.set(e.clientX,e.clientY); }
  function endPick(e:PointerEvent) {
    if (!desk?.root.visible || e.button !== 0 || Math.hypot(e.clientX-down.x,e.clientY-down.y)>4) return;
    const rect = canvas.getBoundingClientRect();
    if (current) return;
    const hit = desk.hit(camera,new THREE.Vector2(2*(e.clientX-rect.left)/rect.width-1,1-2*(e.clientY-rect.top)/rect.height));

    if (hit?.previewId) inspectPart?.(hit.previewId);
  }
  function prepare(ids: Set<string>) {
    stopFlight();
    hands.clear();
    if (desk) desk.root.visible = false;
    if (room) room.visible = false;
    if (backdrop) backdrop.visible=false;
    defaultLight.visible=true;
    lights?.set(null);
    clearTags();
    printing?.dispose();
    printing = undefined;
    mat.visible = true;
    if (!active) {
      active = true;
      // applyStyle can re-enable the Z-up editor grid during a Y-up build.
      // Detach it instead of changing visibility or the user's grid preference.
      view.floorMesh.removeFromParent();
      view.scene.add(layer);
      for (const node of hidden) node.visible = false;
      for (const [name, fn] of picking) canvas.removeEventListener(name, fn);
      view.setInset({});
      camera.up.copy(up);
      // Vendored OrbitControls caches the original CAD Z-up basis at construction.
      controls._quat.identity();
      controls._quatInverse.identity();
      controls.maxPolarAngle = Math.PI;
    }
    focus.makeEmpty();
    releaseProps(bins);
    for (const pool of tools.values()) for (const tool of pool) tool.visible = false;
    for (const [id, p] of staged) {
      p.pivot.visible = ids.has(id);
      p.pivot.position.copy(p.center);
      p.pivot.quaternion.identity();
    }
  }

  function surface(bounds: THREE.Box3, pad: number) {
    const size = bounds.getSize(new V());
    bounds.getCenter(mat.position);
    mat.position.y = bounds.min.y - pad * .025;
    mat.scale.setScalar(Math.max(size.x, size.z) + pad * .7);
  }

  function flushOrbit() {
    // A reset or exit can happen during a damped pan. Consume its pending
    // deltas before setting the new camera, not after restoring the old one.
    const damping = controls.enableDamping;
    controls.enableDamping = false;
    controls.update();
    controls.enableDamping = damping;
  }

  // Frame the whole swept path once. Playback never overwrites a user's orbit.
  function reset() {
    if (!active || disposed) return;
    stopFlight();
    if (focus.isEmpty()) focus.copy(assembly);
    const center = focus.getCenter(new V()), half = focus.getSize(new V()).multiplyScalar(.5);
    const overview = desk?.root.visible && !current;
    const dir = overview ? (small ? new V(.105,.53,1) : new V(.63,.58,1)).normalize() : printing ? (desk ? new V(.085,.31,1) : new V(.56,.87,1)).normalize() : current ? new V(.68, .62, 1).normalize() : new V(.08, 1.5, 1).normalize();
    const right = new V().crossVectors(up, dir).normalize(), vertical = new V().crossVectors(dir, right);
    const tan = Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV() / 2));
    const aspect = view.container.clientWidth / (view.container.clientHeight || 1) || camera.aspect;
    let distance = printing ? 0 : span * .06;
    for (let i = 0; i < 8; i++) {
      const pt = new V(i & 1 ? half.x : -half.x, i & 2 ? half.y : -half.y, i & 4 ? half.z : -half.z);
      const extent = Math.max(Math.abs(pt.dot(right)) / aspect, Math.abs(pt.dot(vertical)));
      distance = Math.max(distance, pt.dot(dir) + extent * (overview ? 1.04 : printing ? 1.02 : 1.22) / tan);
    }
    flushOrbit();
    // Preserve depth resolution between PCB copper, solder mask and silk.
    camera.near = distance / 48;
    camera.far = Math.max(distance, span) * 12;
    camera.updateProjectionMatrix();
    camera.position.copy(center).addScaledVector(dir, distance);
    controls.target.copy(center);
    controls.update();
    view.dirty = true;
  }

  function begin(step: BuildStep, progress: number) {
    const wasPrinting = !!printing;
    const eye = camera.position.clone(), aim = controls.target.clone();
    function frameStation() {
      reset();
      if (!desk || wasPrinting === !!printing || progress > .001 || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      const to = controls.target.clone(), end = camera.position.clone();
      const start = performance.now();
      function move(now: number) {
        const t = THREE.MathUtils.clamp((now-start)/950,0,1);
        const u = t*t*(3-2*t);
        controls.target.lerpVectors(aim,to,u);
        camera.position.lerpVectors(eye,end,u);
        // Pull back past the front of the printer before moving across the bench.
        camera.position.z += 4*u*(1-u)*380*mm;
        camera.position.y += 4*u*(1-u)*130*mm;
        controls.update();
        redraw();
        if (t<1) flight=requestAnimationFrame(move);
      }
      move(start);
    }
    // Close drawers when the work surface is in use.
    desk?.close();
    const visible = new Set(step.visible);
    prepare(visible);
    current = step;
    const track = step.tracks[0];
    if (track?.print) {
      const target = staged.get(track.id)!;
      mat.visible = !!desk && !room;
      if (desk) {
        desk.root.visible=true;
        if (room) room.visible=true;
        lightWorkshop();
      }
      const dock=desk?.dock();
      printing = deposition(layer, target.pivot, target.size, track.print, dock);
      if (dock) {
        const depth=Math.max(74*mm,target.size.y*printing.scale+24*mm);
        focus.set(new V(-172*mm,-depth,-130*mm),new V(172*mm,128*mm,130*mm));
        focus.translate(dock.home);
      } else {
        const bed=track.print.bed;
        const height=Math.max(.32*bed,target.size.y+.16*bed);
        focus.set(new V(-.48*bed,-.15*bed,-.32*bed),new V(.48*bed,height,.32*bed));
      }
      frameStation();
      const print = printing;
      return [(t: number) => print.frame(THREE.MathUtils.clamp((t - track.start) / (track.end - track.start),0,1))];
    }
    const targets = new Set(step.focus.length ? step.focus : step.visible);
    const bounds = new THREE.Box3();
    for (const [id, p] of staged) {
      if (!visible.has(id)) continue;
      bounds.union(p.box);
      if (targets.has(id)) focus.union(p.box);
    }
    const counts = new Map<Tool, number>();
    const moves: Array<(t: number) => void> = [];
    for (const track of step.tracks) {
      const p = staged.get(track.id);
      if (!p?.pivot.visible) continue;
      const axis = new V(...track.axis).normalize();
      const angle = THREE.MathUtils.degToRad(track.degrees);
      const envelope = angle ? new THREE.Box3().setFromCenterAndSize(p.center, new V().setScalar(p.size.length())) : p.box;
      const sweep = new THREE.Box3();
      for (const offset of track.offsets) sweep.union(envelope.clone().translate(new V(...offset)));
      const kind = track.tool;
      const path = track.toolPath ?? [[0, p.size.y / 2, 0]];
      let tool: THREE.Group | undefined;
      if (kind) {
        const pool = tools.get(kind) ?? [];
        tools.set(kind, pool);
        const index = counts.get(kind) ?? 0;
        counts.set(kind, index + 1);
        if (!pool[index]) {
          const fallback=makeTool(kind);
          pool[index]=new THREE.Group();
          pool[index].add(fallback);
          if(kind==='driver')library.attach(pool[index],'screwdriver',fallback);
          props.add(pool[index]);
        }
        tool = pool[index];
        const scale = THREE.MathUtils.clamp(p.size.length() * .65, span * .19, span * .32);
        tool.scale.setScalar(scale);
        for (const point of path) {
          const tip = new V(...point).add(p.center);
          sweep.expandByPoint(tip);
          sweep.expandByPoint(tip.addScaledVector(up, scale));
        }
      }
      bounds.union(sweep);
      if (targets.has(track.id)) focus.union(sweep);
      moves.push(t => {
        const u = THREE.MathUtils.clamp((t - track.start) / (track.end - track.start), 0, 1);
        const live = t >= track.start && t < track.end;
        sample(track.offsets, u, p.pivot.position).add(p.center);
        p.pivot.quaternion.setFromAxisAngle(axis, angle * (1 - u));
        if (!tool) return;
        tool.visible = live;
        if (!live) return;
        sample(path, u, tool.position).add(p.center);
        tool.rotation.y = kind === 'driver' ? (angle || Math.PI * 4) * (1 - u) : kind === 'cutter' ? 36 * u : 0;
      });
    }
    if (bounds.isEmpty()) bounds.copy(assembly);
    if (focus.isEmpty()) focus.copy(bounds);
    if (desk && room) {
      room.visible = desk.root.visible = true;
      mat.visible = false;
      room.position.y = Math.min(assembly.min.y,bounds.min.y) - span*.001;
      desk.root.position.y = room.position.y + 750*mm;
    } else {
      if (!desk) surface(bounds, span);
      else {
        assembly.getCenter(mat.position);
        mat.position.y=Math.min(assembly.min.y,bounds.min.y)-mm;
        mat.scale.setScalar(matSize*mm);
        desk.root.visible = true;
        desk.root.scale.setScalar(mm);
        desk.root.position.copy(mat.position);
        desk.root.position.z -= matCenter*desk.root.scale.x;
      }
    }
    lightWorkshop();
    frameStation();
    return moves;
  }

  let moves: Array<(t: number) => void> = [];
  function frame(step: BuildStep, t: number) {
    if (disposed) return;
    if (step !== current) moves = begin(step,t);
    else hands.clear();
    for (const move of moves) move(t);
    view.dirty = true;
  }

  function bench(plan:BuildPlan, drawer:number, picked:number[], page:number, open:(index:number)=>void, inspect:(id:string)=>void,take:(name:HandTool)=>void) {
    if (disposed || !plan.workshop) return;
    if (!desk) {
      desk = makeBench(plan.workshop,plan,redraw,library);
      lights=workshopLight(view.renderer,view.scene,props);
      if (small) {
        backdrop=makeRoom(span,mm,redraw,true);
        props.add(backdrop);
      }
      desk.root.add(previews);
      if (!small) {
        room = makeRoom(span,mm,redraw);
        props.add(room);
        const benchMat = workMat();
        benchMat.scale.setScalar(matSize);
        benchMat.position.z = matCenter;
        desk.root.add(benchMat);
      }
      canvas.addEventListener('wheel',stopFlight);
      props.add(desk.root);
      canvas.addEventListener('pointerdown',startPick);
      canvas.addEventListener('pointerup',endPick);
      desk.root.visible = false;
    }
    openDrawer = open;
    onTake=take;
    inspectPart = inspect;
    if (!desk.root.visible || current) {
      current = undefined;
      prepare(new Set(staged.keys()));
      const scale = mm;
      assembly.getCenter(mat.position);
      mat.position.y = assembly.min.y - scale * 2;
      mat.scale.setScalar(matSize * scale);
      desk.root.scale.setScalar(scale);
      desk.root.position.copy(mat.position).add(new V(0,0,-matCenter*scale));
      desk.root.visible = true;
      if (room) {
        room.visible = true;
        mat.visible = false;
        room.position.copy(mat.position);
        room.position.y = assembly.min.y - span*.001;
        desk.root.scale.setScalar(mm);
        desk.root.position.copy(room.position).add(new V(-span*.5,750*mm,-span*.68-490*mm));
      }
      lightWorkshop();
      focus.setFromObject(desk.root).union(assembly);
      if(small) focus.min.y = desk.root.position.y-320*mm;
      reset();
      if (room && !matchMedia('(prefers-reduced-motion: reduce)').matches) flyFromDesk(desk.root);
    }
    previews.clear();
    plan.parts.slice(page*8,page*8+8).forEach(({id},j) => {
      const source = staged.get(id)!;
      const copy = source.pivot.clone();
      copy.traverse(node=>node.userData.previewId=id);
      // Fit large components in their cells; cap magnification of tiny fasteners.
      const scale = Math.min(2/mm,59/Math.max(1e-9,...source.size.toArray()));
      copy.scale.setScalar(scale);
      copy.position.set(trayX+344+j%4*96,20+source.size.y*scale/2,trayZ+42+Math.floor(j/4)*99);
      previews.add(copy);
    });
    desk.update(drawer,picked);
    view.dirty = true;
  }

  function flyFromDesk(root:THREE.Group) {
    const start = performance.now();
    const from = root.position.clone().addScaledVector(up,145*mm);
    const to = controls.target.clone();
    const end = new THREE.Spherical().setFromVector3(camera.position.clone().sub(to));
    const radius = 870*mm / (Math.tan(THREE.MathUtils.degToRad(camera.getEffectiveFOV()/2))*Math.min(1,camera.aspect));
    const near = camera.near;
    function tick(now:number) {
      const t = THREE.MathUtils.clamp((now-start)/1500,0,1);
      const u = t*t*(3-2*t);
      controls.target.lerpVectors(from,to,u);
      camera.position.setFromSphericalCoords(radius+(end.radius-radius)*u,1.13+(end.phi-1.13)*u,end.theta*u).add(controls.target);
      camera.near = Math.min(near,camera.position.distanceTo(controls.target)/48);
      camera.updateProjectionMatrix();
      controls.update();
      view.dirty = true;
      if (t<1) flight = requestAnimationFrame(tick);
    }
    tick(start);
  }

  function trays(plan: BuildPlan, selectedId?: string) {
    if (disposed) return;
    current = undefined;
    prepare(new Set(plan.parts.map(p => p.id)));
    const unit = Math.max(1e-6, ...plan.parts.map(p => Math.max(p.size[0], p.size[2])));
    const all = new THREE.Box3();
    const trays = new Map<string, THREE.Box3>();
    for (const part of plan.parts) {
      const p = staged.get(part.id);
      if (!p) continue;
      const delta = new V(...part.trayOffset), selected = part.id === selectedId;
      p.pivot.position.add(delta);
      // Preserve the authored board surfaces when inspecting selected parts.
      const box = p.box.clone().translate(delta);
      const tray = trays.get(part.group) ?? new THREE.Box3();
      trays.set(part.group, tray.union(box));
      if (selected) focus.union(box.clone().expandByScalar(p.size.length() * .07));
    }
    const anchors = new Map<string, THREE.Vector3>();
    for (const [name, box] of trays) {
      anchors.set(name, addTray(bins, box, unit));
      all.union(box.expandByVector(new V(.17, .09, .04).multiplyScalar(unit)));
    }
    if (focus.isEmpty()) focus.copy(all);
    mat.visible = false;
    reset();
    if (!selectedId) {
      tags = trayLabels(view.container, camera, anchors);
      controls.addEventListener('change', tags.update);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopFlight();
    hands.dispose();
    library.dispose();
    previews.removeFromParent();
    canvas.removeEventListener('wheel',stopFlight);
    thumbnails.abort();
    canvas.removeEventListener('pointerdown',startPick);
    canvas.removeEventListener('pointerup',endPick);
    clearTags();
    printing?.dispose();
    layer.removeFromParent();
    lights?.dispose();
    releaseProps(props);
    for (const material of materials.values()) material.dispose();
    if (!active) return;
    floorParent?.add(view.floorMesh);
    for (const node of hidden) node.visible = true;
    for (const [name, fn] of picking) canvas.addEventListener(name, fn);
    flushOrbit();
    controls._quat.copy(saved.quat);
    controls._quatInverse.copy(saved.inverse);
    controls.maxPolarAngle = saved.polar;
    camera.near = saved.near;
    camera.far = saved.far;
    camera.up.copy(saved.up);
    camera.position.copy(saved.eye);
    controls.target.copy(saved.target);
    view.setInset(saved.inset);
    camera.updateProjectionMatrix();
    controls.update();
    view.dirty = true;
  }
  const thumbnails = new AbortController();
  function thumbnail(id: string) {
    const p = staged.get(id)!;
    return partThumbnail(view.renderer, p.pivot, p.size, thumbnails.signal);
  }
  return {parts, frame, trays, bench, chooseTool:hands.choose, small, reset, dispose, thumbnail, mmPerUnit: view.worldToMm,
    stl: (id: string) => partSTL(staged.get(id)!.pivot, view.worldToMm),
  };
}
