import * as T from 'three';
import {grip, type HandTool, type toolLibrary} from './build-hand-tools.ts';
import type {makeBench} from './build-bench.ts';

// Only intercept a drag that starts on a drawer or a visible assembly surface.
// Empty space stays available to OrbitControls.
export function handling(
  canvas: HTMLCanvasElement,
  camera: T.PerspectiveCamera,
  props: T.Group,
  library: ReturnType<typeof toolLibrary>,
  mm: number,
  redraw: () => void,
  bench: () => ReturnType<typeof makeBench> | undefined,
  targets: () => T.Group[],
  select: (index: number) => void,
  take: (name: HandTool) => void,
) {
  const models = new Map<HandTool, T.Group>();
  const ray = new T.Raycaster();
  const line = new T.Mesh(
    new T.CylinderGeometry(1, 1, 1, 12),
    new T.MeshBasicMaterial({color: 0xffbc36, depthTest: false}),
  );
  line.renderOrder = 10;
  line.visible = false;
  props.add(line);
  let mode: HandTool | undefined;
  let output: (message: string) => void = () => {};
  let pause = () => {};
  let drag: {id: number; move: (e: PointerEvent) => void; finish: (cancel: boolean) => void} | undefined;
  function stop(cancel = true) {
    const active = drag;
    drag = undefined;
    if (!active) return;
    if (canvas.hasPointerCapture(active.id)) canvas.releasePointerCapture(active.id);
    active.finish(cancel);
  }
  function clear() {
    stop();
    for (const model of models.values()) model.visible = false;
    line.visible = false;
    redraw();
  }
  function choose(name: HandTool | undefined, report: (s: string) => void, onPause: () => void) {
    clear();
    mode = name;
    output = report;
    pause = onPause;
    if (name && name !== 'measuring_tape_01' && !models.has(name)) {
      const g = new T.Group();
      g.visible = false;
      props.add(g);
      models.set(name, g);
      library.attach(g, name);
    }
  }
  function point(e: PointerEvent) {
    const r = canvas.getBoundingClientRect();
    return new T.Vector2((2 * (e.clientX - r.left)) / r.width - 1, 1 - (2 * (e.clientY - r.top)) / r.height);
  }
  function surface(e: PointerEvent) {
    ray.setFromCamera(point(e), camera);
    return ray.intersectObjects(targets(), true)[0];
  }
  function down(e: PointerEvent) {
    if (drag || e.button !== 0 || !e.isPrimary) return;
    const desk = bench();
    if (desk) {
      const hit = desk.hit(camera, point(e));
      if (hit?.handTool) {
        e.stopImmediatePropagation();
        take(hit.handTool);
        return;
      }
      if (hit?.drawer === undefined) return;
      const index = hit.drawer,
        initial = desk.drawerPosition(index);
      const rect = canvas.getBoundingClientRect();
      const project = (z: number) => desk.root.localToWorld(new T.Vector3(-708, -190, z)).project(camera);
      const direction = project(579).sub(project(449));
      const axis = new T.Vector2((direction.x * rect.width) / 2, (-direction.y * rect.height) / 2);
      if (axis.length() < 8) axis.set(0, 32);
      const travel = Math.max(18, axis.length());
      axis.normalize();
      let delta = 0;
      drag = {
        id: e.pointerId,
        move(event) {
          delta = new T.Vector2(event.clientX - e.clientX, event.clientY - e.clientY).dot(axis);
          desk.slideDrawer(index, initial + delta / travel);
        },
        finish(cancel) {
          if (cancel) {
            desk.slideDrawer(index, initial);
            return;
          }
          const open = Math.abs(delta) < 4 ? !initial : delta > 0;
          select(open ? index : -1);
        },
      };
    } else if (mode) {
      const hit = surface(e);
      if (!hit?.face) return;
      pause();
      const start = hit.point;
      const name = mode;
      if (name === 'measuring_tape_01') {
        line.visible = false;
        output('Drag to a second surface point.');
        drag = {
          id: e.pointerId,
          move(event) {
            const end = surface(event)?.point;
            if (!end) return;
            const d = end.clone().sub(start),
              length = d.length();
            line.visible = length > 0;
            line.position.lerpVectors(start, end, 0.5);
            const radius = camera.position.distanceTo(start) * 0.0015;
            line.scale.set(radius, length, radius);
            line.quaternion.setFromUnitVectors(new T.Vector3(0, 1, 0), d.normalize());
            output((length / mm).toFixed(2) + ' mm · straight-line distance');
            redraw();
          },
          finish(cancel) {
            if (cancel) line.visible = false;
          },
        };
      } else {
        const g = models.get(name)!;
        const n = hit.face.normal.clone().applyNormalMatrix(new T.Matrix3().getNormalMatrix(hit.object.matrixWorld));
        if (n.dot(ray.ray.direction) > 0) n.negate();
        const q = new T.Quaternion().setFromUnitVectors(new T.Vector3(0, 1, 0), n);
        g.position.copy(start);
        g.quaternion.copy(q);
        g.visible = true;
        // Keep the contact point fixed while fitting the grip inside the current camera view.
        let length = Math.min((name === 'pliers' ? 180 : 210) * mm, camera.position.distanceTo(start) * 0.36);
        const tip = new T.Vector3();
        for (let i = 0; i < 10; i++) {
          tip.copy(start).addScaledVector(n, length).project(camera);
          if (Math.max(Math.abs(tip.x), Math.abs(tip.y)) < 0.9) break;
          length *= 0.8;
        }
        g.scale.setScalar(length);
        const pinch = name === 'pliers';
        if (pinch) grip(g, 1);
        drag = {
          id: e.pointerId,
          move(event) {
            const dx = event.clientX - e.clientX;
            if (pinch) grip(g, 1 - Math.min(1, Math.abs(dx) / 55));
            else g.quaternion.copy(q).multiply(new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), dx * 0.05));
            redraw();
          },
          finish(cancel) {
            if (pinch) grip(g, 0);
            if (cancel) g.visible = false;
            redraw();
          },
        };
        redraw();
      }
    }
    if (drag) {
      e.stopImmediatePropagation();
      canvas.setPointerCapture(e.pointerId);
    }
  }
  function move(e: PointerEvent) {
    if (drag?.id === e.pointerId) {
      e.stopImmediatePropagation();
      drag.move(e);
    }
  }
  function end(e: PointerEvent) {
    if (drag?.id === e.pointerId) {
      e.stopImmediatePropagation();
      stop(e.type !== 'pointerup');
    }
  }
  const abort = new AbortController();
  const opts = {capture: true, signal: abort.signal};
  canvas.addEventListener('pointerdown', down, opts);
  canvas.addEventListener('pointermove', move, opts);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const)
    canvas.addEventListener(type, end, opts);
  return {
    choose,
    clear,
    dispose() {
      abort.abort();
      clear();
    },
  };
}
