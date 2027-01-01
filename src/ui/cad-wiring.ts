import * as T from 'three';
import type {CadViewport} from '../../vendor/viewport/viewport.js';
import {drawHarness, releaseHarness, type Physical, type Options, type XYZ} from './wiring-scene.ts';

export interface WiringFrame {
  model: string;
  boardCenter?: [number, number];
}

// Keep this a sibling of modelRoot: no extra CAD parts, bounds, exports or section caps.
export function createCadWiring(view: CadViewport) {
  const layer = new T.Group();
  layer.name = 'Physical harness';
  const geometry = new T.Group();
  layer.add(geometry);
  const targets: T.Object3D[] = [];
  const picker = new T.Raycaster();
  const bar = document.createElement('div');
  bar.className = 'cad-wiring';
  bar.hidden = true;
  bar.innerHTML = `<button type="button" aria-pressed="true" title="Show or hide wiring">Wires</button>
    <select aria-label="Highlight a wire"></select>
    <button type="button" aria-pressed="false" title="Show only the selected wire">Solo</button>
    <span></span>`;
  view.container.after(bar);
  const [toggle, solo] = bar.querySelectorAll('button');
  const select = bar.querySelector('select')!;
  const info = bar.querySelector('span')!;
  const opts: Options = {selected: '', isolate: false, xray: false, labels: false, detail: 'Detail', color: 'Insulation'};
  let physical: Physical | undefined;
  let enabled = true, editor = true, snapshot = false;
  let clip: T.Plane | null | undefined;
  let frame: WiringFrame | undefined;
  let offset: XYZ | undefined;

  function sync() {
    if (!physical) return;
    const assembled = view.explodeAmount === 0;
    layer.visible = editor && enabled && assembled && view.modelRoot.visible;
    bar.hidden = !editor;
    if (toggle.disabled !== !assembled) {
      toggle.disabled = !assembled;
      toggle.textContent = assembled ? 'Wires' : 'Wires · reassemble to show';
    }
    select.hidden = solo.hidden = info.hidden = !enabled || !assembled;
    if (!layer.visible) return;
    layer.quaternion.copy(view.modelRoot.quaternion);
    layer.scale.setScalar(1 / view.worldToMm);
    if (clip !== view.threeClipPlane) {
      clip = view.threeClipPlane;
      const planes = clip ? [clip] : [];
      geometry.traverse(node => {
        if (node instanceof T.Mesh || node instanceof T.Line) {
          node.material.clippingPlanes = planes;
          node.material.needsUpdate = true;
        }
      });
    }
  }
  function release() {
    releaseHarness(geometry);
    targets.length = 0;
    clip = undefined;
  }
  function refresh() {
    if (!physical) return;
    release();
    const wire = physical.routes.find(w => w.id === opts.selected);
    if (!wire) { opts.isolate = false; opts.selected = ''; }
    select.value = opts.selected;
    toggle.setAttribute('aria-pressed', String(enabled));
    solo.setAttribute('aria-pressed', String(opts.isolate));
    solo.disabled = !wire;
    const issueCount = wire ? wire.issues.length : physical.issues.length;
    info.textContent = [snapshot ? 'Saved run' : '', wire ? `${wire.from} → ${wire.to} · ${wire.length_mm.toFixed(1)} mm` : '',
      issueCount ? `${issueCount} issues` : ''].filter(Boolean).join(' · ');
    info.title = info.textContent;
    if (enabled) {
      const bounds = view.getBounds();
      const size = new T.Vector3(...bounds.max).distanceTo(new T.Vector3(...bounds.min)) * view.worldToMm;
      // The wiring editor also shows unused ports; don't obscure unrelated CAD details here.
      const used = new Set(physical.routes.filter(w => !opts.isolate || w.id === opts.selected).flatMap(w => [w.from, w.to]));
      const ports = Object.fromEntries(Object.entries(physical.ports).filter(([id]) => used.has(id)));
      drawHarness(geometry, {...physical, ports}, opts, targets, Math.min(400, size));
    }
    sync();
    view.dirty = true;
  }
  toggle.onclick = () => { enabled = !enabled; refresh(); };
  solo.onclick = () => { opts.isolate = !opts.isolate; refresh(); };
  select.onchange = () => { opts.selected = select.value; refresh(); };
  bar.onkeydown = e => e.stopPropagation();

  function reset(next?: WiringFrame) {
    release();
    layer.removeFromParent();
    physical = undefined;
    frame = next;
    offset = undefined;
    opts.selected = '';
    opts.isolate = false;
    bar.hidden = true;
    view.dirty = true;
  }
  function show(data: Physical, document?: unknown) {
    if (!frame || !data?.ports || !data.features || !Array.isArray(data.routes) || !data.routes.length) return;
    const spec = (document as {physical?: {cad_model?: string; imports?: {pcb?: string; offset_mm?: XYZ}[]}})?.physical;
    if (spec?.cad_model && spec.cad_model !== frame.model) {
      reset(frame);
      return;
    }
    // The board renderer centers the outline and reverses KiCad Y. Only infer
    // this mapping when this exact board supplied the harness pad coordinates.
    if (frame.boardCenter) {
      const source = spec?.imports?.find(entry => entry.pcb === frame?.model);
      if (!source && !spec?.cad_model) return;
      offset = source ? source.offset_mm || [0, 0, 0] : undefined;
    }
    geometry.scale.set(1, offset ? -1 : 1, 1);
    if (offset && frame.boardCenter) geometry.position.set(-frame.boardCenter[0]-offset[0], frame.boardCenter[1]+offset[1], -offset[2]);
    else geometry.position.set(0, 0, 0);
    if (!physical || snapshot !== !spec) enabled = !!spec;
    toggle.title = spec ? 'Show or hide wiring' : 'Saved run only: verify model alignment before use';
    snapshot = !spec;
    physical = data;
    if (!layer.parent) view.scene.add(layer);
    select.replaceChildren(new Option(`All ${data.routes.length} wires`, ''));
    for (const wire of data.routes) select.add(new Option([wire.id, wire.net].filter(Boolean).join(' · '), wire.id));
    refresh();
  }
  function pick(ray: T.Ray, distance: number) {
    if (!physical || !layer.visible) return false;
    picker.ray.copy(ray);
    picker.far = view.style.translucent ? Infinity : distance;
    const hit = picker.intersectObjects(targets, false).find(item =>
      item.object.userData.kind === 'wire' && (!clip || clip.distanceToPoint(item.point) >= 0));
    if (!hit) return false;
    const id = hit.object.userData.id;
    opts.selected = id === opts.selected ? '' : id;
    refresh();
    return true;
  }
  return {reset, show, sync, pick, editor(active: boolean) { editor = active; sync(); view.dirty = true; }};
}
