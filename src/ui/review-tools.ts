import * as THREE from 'three';
import type {CadViewport} from '../../vendor/viewport/viewport.js';

type Mode = 'select' | 'edges' | 'points' | 'comment';
type Anchor = {id: string; local: THREE.Vector3};
type Dimension = {kind: string; a: Anchor; b: Anchor};
type Reference = Anchor | Dimension;
type Note = {refs: Reference[]; text: string; sent: boolean};
const V = THREE.Vector3;

export function createReviewTools(
  view: CadViewport,
  label: (id: string) => string,
  send: (message: {text: string; references: string}) => Promise<{status: string; sent: boolean}>,
) {
  const host = view.container;
  const canvas: HTMLCanvasElement = view.renderer.domElement;
  const layer = document.createElement('div');
  layer.className = 'review';
  layer.hidden = true;
  const icon = (path: string) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
  layer.innerHTML = `
    <svg class="rv-lines" width="100%" height="100%"></svg><div class="rv-tags"></div>
    <div class="rv-pins"></div>
    <form class="rv-card" hidden>
      <header><span></span><button type="button" title="Close comment">${icon('M6 6l12 12M18 6L6 18')}</button></header>
      <div class="rv-entry"><span>@Werk</span><textarea rows="2" maxlength="4000" aria-label="Comment" placeholder="Describe a change…"></textarea></div>
      <footer><label><input type="checkbox" checked>Send to Werk</label>
        <button type="button" title="Reference another part or dimension" class="rv-add">${icon('M12 4v16M4 12h16')}</button>
        <button type="submit" title="Send comment">${icon('M12 20V4m-7 7 7-7 7 7')}</button>
      </footer><small role="status"></small>
    </form>
    <div class="rv-dock"><div class="rv-hint" role="status"></div><div class="rv-bar" role="toolbar" aria-label="3D review">
      <button data-tool="select" title="Select (Esc)">${icon('M3 3l17 6-8 3-3 8z')}</button>
      <button data-tool="measure" title="Measure">${icon('M3 15 15 3l6 6L9 21zM12 6l3 3M9 9l2 2m-5 1 3 3')}</button>
      <div class="rv-switch" hidden><button data-tool="edges">Edges</button><button data-tool="points">Points</button></div>
      <button data-tool="clear" title="Clear measurements" hidden>${icon('M5 5l14 14M5 19 19 5')}</button>
      <i></i><button data-tool="fit" title="Fit model to view">${icon('M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6M8 8h8v8H8z')}</button>
      <button data-tool="comment" title="Pin a comment">${icon('M11 19H8l-5 2 1-5a8 8 0 1 1 15-6M21 19l1 3-4-1a5 5 0 1 1 3-2z')}Change</button>
    </div></div>`;
  host.append(layer);
  const get = <T extends HTMLElement = HTMLElement>(s: string) => layer.querySelector<T>(s)!;
  const lines = layer.querySelector('svg')!;
  const tags = get('.rv-tags');
  const card = get<HTMLFormElement>('form');
  const input = get<HTMLTextAreaElement>('textarea');
  const check = get<HTMLInputElement>('input');
  const submit = get<HTMLButtonElement>('[type=submit]');
  const hint = get('.rv-hint');
  const tool = (name: string) => get<HTMLButtonElement>(`[data-tool="${name}"]`);
  let mode: Mode = 'select';
  let lastMeasure: Mode = 'edges';
  let model: {path: string; spine: string | null; mtimeMs?: number} | null = null;
  let enabled = true;
  let start: Anchor | null = null;
  let hover: Anchor | null = null;
  let dimensions: Dimension[] = [];
  let notes: Note[] = [];
  let draft: Note | null = null;
  let editing: Note | null = null;
  let adding = false;
  let dirty = true;
  let lastFrame = '';
  let boundsKey = '';
  let boxDimensions: Dimension[] = [];
  const group = (id: string) => view.parts.get(id)?.group as THREE.Group | undefined;
  const anchor = (id: string, p: THREE.Vector3): Anchor => ({id, local: group(id)?.worldToLocal(p.clone()) ?? p.clone()});
  const world = (a: Anchor) => group(a.id)?.localToWorld(a.local.clone()) ?? a.local.clone();
  const valid = (a: Anchor) => !a.id || (group(a.id)?.visible === true && !view.hiddenParts.has(a.id));
  const distance = (d: Dimension) => `${(world(d.a).distanceTo(world(d.b)) * view.worldToMm).toFixed(2)} mm`;
  const title = (r: Reference) => 'kind' in r ? `${r.kind} · ${distance(r)}` : label(r.id);
  const point = (a: Anchor) => ({id: a.id, part: a.id ? label(a.id) : 'Visible assembly',
    worldMm: world(a).toArray().map(n => +(n * view.worldToMm).toFixed(4)), local: a.local.toArray()});
  const describe = (r: Reference) => 'kind' in r ? {measurement: title(r), from: point(r.a), to: point(r.b)} : point(r);
  const project = (p: THREE.Vector3) => {
    const {x, y, z} = p.project(view.camera);
    return {x: (1 + x) * host.clientWidth / 2, y: (1 - y) * host.clientHeight / 2, z};
  };
  const center = (r: Reference) => 'kind' in r ? world(r.a).lerp(world(r.b), .5) : world(r);

  function update() {
    dirty = true;
    layer.hidden = !enabled || !model;
    const measuring = mode === 'edges' || mode === 'points';
    canvas.style.cursor = !layer.hidden && mode !== 'select' ? 'crosshair' : '';
    get('.rv-switch').hidden = !measuring;
    tool('clear').hidden = !start && !dimensions.length;
    for (const b of layer.querySelectorAll<HTMLButtonElement>('[data-tool]')) {
      b.setAttribute('aria-pressed', String(b.dataset.tool === mode || (b.dataset.tool === 'measure' && measuring)));
    }
    hint.textContent = adding ? 'Pick another part or dimension' : draft ? '' : mode === 'points' ?
      (start ? 'Pick the second point' : 'Pick two surface points') : mode === 'edges' ?
      (dimensions.some(d => d.kind === 'Edge') ? 'Click another sharp edge' : 'Visible bounds · Click near an edge to measure it') : mode === 'comment' ? 'Pick a part or dimension to comment' : '';
    card.hidden = !draft || adding;
    if (draft) {
      const caption = draft.refs.map(title).join(' + ');
      get('header span').textContent = get('header span').title = caption;
    }
    get('.rv-entry span').hidden = !check.checked;
    submit.title = check.checked ? 'Send comment to Werk' : 'Pin in this view only';
    submit.disabled = !input.value.trim() || input.readOnly;
  }

  function setMode(next: Mode) {
    if (input.readOnly) return;
    if (draft && input.value.trim()) {
      hint.textContent = 'Send, pin or close your comment first';
      return;
    }
    draft = editing = null;
    adding = false;
    start = hover = null;
    if (next === 'edges' || next === 'points') lastMeasure = next;
    mode = next;
    update();
  }
  function comment(ref: Reference, note?: Note) {
    if (input.readOnly) return;
    if (draft && adding) {
      draft.refs.push(ref);
    } else {
      if (draft && input.value.trim()) return;
      draft = note ? {...note, refs: [...note.refs]} : {refs: [ref], text: '', sent: false};
      editing = note ?? null;
      input.value = draft.text;
      check.checked = !note || note.sent;
      get('small').textContent = note?.sent ? 'Already sent to Werk' : '';
    }
    adding = false;
    mode = 'comment';
    start = hover = null;
    update();
    input.focus();
  }
  function close() {
    if (input.readOnly) return;
    draft = null;
    input.value = '';
    setMode('select');
  }
  get('header button').onclick = close;
  get('.rv-add').onclick = () => { if (!input.readOnly) { adding = true; update(); } };
  check.onchange = update;
  input.oninput = update;
  card.onkeydown = e => {
    if (e.key === 'Escape') return;
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      card.requestSubmit();
    }
  };
  card.onsubmit = async e => {
    e.preventDefault();
    if (!draft || submit.disabled || !model) return;
    const note = draft;
    const text = input.value.trim();
    let sent = false;
    let confirmation = 'Pinned in this view';
    const status = get('small');
    if (check.checked) {
      input.readOnly = check.disabled = submit.disabled = true;
      status.textContent = 'Sending…';
      try {
        const result = await send({text, references: JSON.stringify({...model, explode: view.explodeAmount,
          mmPerUnit: view.worldToMm, references: note.refs.map(describe)})});
        confirmation = result.status;
        sent = result.sent;
      } catch (error) {
        if (note === draft) status.textContent = error instanceof Error ? error.message : String(error);
        return;
      } finally {
        if (note === draft) { input.readOnly = check.disabled = false; update(); }
      }
    }
    if (note !== draft) return;
    Object.assign(note, {text, sent});
    if (editing) notes[notes.indexOf(editing)] = note;
    else notes.push(note);
    close();
    hint.textContent = confirmation;
    const message = hint.textContent;
    setTimeout(() => { if (hint.textContent === message) hint.textContent = ''; }, 2400);
  };
  tool('select').onclick = () => setMode('select');
  tool('measure').onclick = () => setMode(mode === 'edges' || mode === 'points' ? 'select' : lastMeasure);
  tool('edges').onclick = () => setMode('edges');
  tool('points').onclick = () => setMode('points');
  tool('clear').onclick = () => { dimensions = []; start = hover = null; update(); };
  tool('fit').onclick = () => view.fitCurrentView();
  tool('comment').onclick = () => setMode(mode === 'comment' ? 'select' : 'comment');
  window.addEventListener('keydown', e => {
    if (layer.hidden || e.key !== 'Escape' || mode === 'select') return;
    if (adding) { adding = false; update(); input.focus(); }
    else if (draft) close();
    else setMode(start ? 'points' : 'select');
  });

  // Reuse the viewport's sharp-edge geometry, not triangle diagonals.
  function edgeAt(hit: Anchor) {
    const p = world(hit);
    const camera: THREE.PerspectiveCamera = view.camera;
    const depth = -p.clone().applyMatrix4(camera.matrixWorldInverse).z;
    let best = (24 * depth / (host.clientHeight * camera.projectionMatrix.elements[5])) ** 2;
    let edge: Dimension | null = null;
    const segment = new THREE.Line3();
    const closest = new V();
    for (const line of view.parts.get(hit.id)?.edgeLines as THREE.LineSegments[] ?? []) {
      const pos = line.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i += 2) {
        segment.start.fromBufferAttribute(pos, i).applyMatrix4(line.matrixWorld);
        segment.end.fromBufferAttribute(pos, i + 1).applyMatrix4(line.matrixWorld);
        const d = segment.closestPointToPoint(p, true, closest).distanceToSquared(p);
        if (d < best) {
          best = d;
          edge = {kind: 'Edge', a: anchor(hit.id, segment.start), b: anchor(hit.id, segment.end)};
        }
      }
    }
    return edge;
  }
  function pick(e: PointerEvent) {
    const hit = view.pickAtEvent(e);
    return hit ? anchor(hit.partId, new V().fromArray(hit.point)) : null;
  }
  let down: PointerEvent | null = null;
  canvas.addEventListener('pointerdown', e => {
    if (layer.hidden || mode === 'select') return;
    // Leave OrbitControls active for drags, without changing the selected part.
    view.pointerDownAt = null;
    down = e.button === 0 ? e : null;
  });
  canvas.addEventListener('pointermove', e => {
    if (!layer.hidden && start && !e.buttons) { hover = pick(e); dirty = true; }
  });
  canvas.addEventListener('pointerleave', () => { hover = null; dirty = true; });
  canvas.addEventListener('pointercancel', () => { down = null; });
  canvas.addEventListener('pointerup', e => {
    const from = down;
    down = null;
    if (!from || layer.hidden || mode === 'select' || from.pointerId !== e.pointerId ||
        Math.hypot(e.clientX - from.clientX, e.clientY - from.clientY) > 5) return;
    const hit = pick(e);
    if (!hit) return;
    if (mode === 'comment') return comment(hit);
    if (mode === 'edges') {
      const edge = edgeAt(hit);
      if (!edge) { hint.textContent = 'Click closer to a sharp edge'; return; }
      dimensions.push(edge);
    } else if (!start) start = hit;
    else {
      dimensions.push({kind: 'Point distance', a: start, b: hit});
      start = hover = null;
    }
    update();
  });

  function bounds() {
    const key = JSON.stringify([view.parts.size, view.explodeAmount, ...view.hiddenParts]);
    if (key === boundsKey) return boxDimensions;
    const box = new THREE.Box3();
    for (const [id] of view.parts) {
      const part = group(id);
      if (part?.visible && !view.hiddenParts.has(id)) box.expandByObject(part, true);
    }
    boundsKey = key;
    if (box.isEmpty()) return boxDimensions = [];
    const corner = new V(box.max.x, box.min.y, box.min.z);
    return boxDimensions = (['x', 'y', 'z'] as const).map(axis => {
      const end = corner.clone();
      end[axis] = axis === 'x' ? box.min.x : box.max[axis];
      return {kind: `Bounds ${axis.toUpperCase()}`, a: anchor('', corner), b: anchor('', end)};
    });
  }
  function draw() {
    tags.replaceChildren();
    let svg = '';
    const dot = (p: ReturnType<typeof project>) => `<circle cx="${p.x}" cy="${p.y}" r="9"/><circle cx="${p.x}" cy="${p.y}" r="4"/>`;
    const shown = dimensions.slice();
    if (mode === 'edges' && !dimensions.some(d => d.kind === 'Edge')) shown.push(...bounds());
    if (start && hover) shown.push({kind: 'Point distance', a: start, b: hover});
    else if (start) svg += dot(project(world(start)));
    for (const d of shown) {
      if (!valid(d.a) || !valid(d.b)) continue;
      const a = project(world(d.a)), b = project(world(d.b));
      if (Math.abs(a.z) > 1 || Math.abs(b.z) > 1) continue;
      const path = `M${a.x} ${a.y}L${b.x} ${b.y}`;
      svg += `<path d="${path}"/><path d="${path}"/>${dot(a)}${dot(b)}`;
      const tag = document.createElement('button');
      tag.textContent = distance(d);
      tag.title = `${title(d)} · Add comment`;
      tag.style.left = `${(a.x + b.x) / 2}px`;
      tag.style.top = `${(a.y + b.y) / 2}px`;
      if (start) tag.style.pointerEvents = 'none';
      tag.onclick = () => comment(d);
      tags.append(tag);
    }
    lines.innerHTML = svg;
    const pins = get('.rv-pins');
    pins.replaceChildren();
    for (const note of draft ? [...notes.filter(n => n !== editing), draft] : notes) {
      const ref = note.refs[0];
      const p = project(center(ref));
      const pin = document.createElement('button');
      pin.textContent = 'W';
      pin.title = note.text || title(ref);
      pin.hidden = Math.abs(p.z) > 1 || !('kind' in ref ? valid(ref.a) && valid(ref.b) : valid(ref));
      pin.style.left = `${p.x}px`;
      pin.style.top = `${p.y}px`;
      pin.onclick = () => comment(ref, note);
      pins.append(pin);
      if (draft !== note || card.hidden) continue;
      const x = p.x + 36 + card.offsetWidth < host.clientWidth ? p.x + 36 : p.x - card.offsetWidth - 8;
      card.style.left = `${Math.max(8, Math.min(x, host.clientWidth - card.offsetWidth - 8))}px`;
      card.style.top = `${Math.max(8, Math.min(p.y - 28, host.clientHeight - card.offsetHeight - 68))}px`;
    }
  }
  function frame() {
    requestAnimationFrame(frame);
    if (layer.hidden || (!dirty && mode === 'select' && !notes.length && !dimensions.length)) return;
    const key = [host.clientWidth, host.clientHeight, view.explodeAmount, view.parts.size, ...view.hiddenParts,
      ...view.camera.matrixWorld.elements, ...view.camera.projectionMatrix.elements].join(':');
    if (!dirty && key === lastFrame) return;
    lastFrame = key;
    dirty = false;
    draw();
  }
  frame();
  return {
    partCommentAction(id: string, point?: number[]) {
      const part = group(id);
      if (layer.hidden || !part?.visible || view.hiddenParts.has(id)) return;
      // The Parts list has no surface hit, so use the part's center there.
      const ref = anchor(id, point ? new V().fromArray(point) : new THREE.Box3().setFromObject(part).getCenter(new V()));
      return () => comment(ref);
    },
    visible(value: boolean) { enabled = value; update(); },
    reset() {
      model = null;
      boundsKey = '';
      notes = [];
      dimensions = [];
      input.readOnly = check.disabled = false;
      close();
    },
    load(path: string, spine: string | null, mtimeMs?: number) {
      model = {path, spine, mtimeMs};
      update();
    },
  };
}
