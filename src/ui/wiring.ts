import {createWiringScene, wireColor, type Physical, type Options, type XYZ} from './wiring-scene.ts';

export interface WiringReply {revision?: string; changed?: boolean; physical: Physical; document: unknown; error?: string}
type Edit = (action: string, patch: Record<string, unknown>) => Promise<Physical>;
const escape = (text: unknown) => String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const mm = (n: number) => Number.isFinite(n) ? `${n.toFixed(1)} mm` : '—';
const choices = (items: string[], value = '') => items.map(item => `<option${item === value ? ' selected' : ''}>${escape(item)}</option>`).join('');
function input(name: string, label: string, value: unknown, numeric = false, min = .01) {
  return `<label>${label}<input name="${name}" value="${escape(value)}" required ${numeric ? `type="number" step="any" min="${min}"` : ''}></label>`;
}
function xyz(s: string): XYZ {
  const parts = s.split(',').map(n => n.trim());
  if (parts.length !== 3 || parts.some(v => !v || !Number.isFinite(Number(v)))) throw new Error('Enter three coordinates in mm: x, y, z.');
  return parts.map(Number) as XYZ;
}

export function mountWiring(snapshot: HTMLElement, initial: Physical, edit: Edit) {
  const root = document.createElement('div');
  root.className = 'wr';
  snapshot.before(root);
  snapshot.hidden = true;
  root.innerHTML = `
    <div class="wr-bar">
      <button data-toggle="sheet" aria-pressed="false">Electrical report</button>
      <div class="wr-controls">
        <select aria-label="Detail level" name="detail">${choices(['Paths', 'Tubes', 'Detail'], 'Detail')}</select>
        <select aria-label="Color by" name="color">${choices(['Insulation', 'Net', 'Bundle', 'Checks'])}</select>
        <button data-toggle="xray">X-ray</button><button data-toggle="labels">Labels</button>
        <button data-toggle="isolate">Isolate</button><button data-act="fit">Fit</button><button data-act="top">Top</button>
      </div>
    </div>
    <div class="wr-grid">
      <div class="wr-left">
        <div class="wr-scene"></div>
        <div class="wr-install">
          <div class="wr-row"><button data-act="prev" aria-label="Previous step">‹</button><button data-act="play">Install</button><button data-act="next" aria-label="Next step">›</button>
          <input type="range" min="0" value="0" aria-label="Installation step"><button data-act="reset">All</button></div>
          <div class="wr-instruction"></div>
        </div>
      </div>
      <aside>
        <div class="wr-overview"></div>
        <div class="wr-list"></div>
        <div class="wr-tools"><button data-mode="update">Route</button><button data-mode="connect">Connect</button><button data-mode="bundle">Bundle</button><button data-mode="add_clip">Clip</button></div>
        <div class="wr-editor"></div>
        <div class="wr-notice" role="status"></div>
        <div class="wr-checks"></div>
      </aside>
    </div>`;
  const $ = <E extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<E>(selector)!;
  let p = initial, mode = 'update', busy = false, disposed = false;
  const opts: Options = {selected: '', isolate: false, xray: true, labels: true, detail: 'Detail', color: 'Insulation'};
  let step = -1, frame = 0, progress = 1, nextPort = 'from';
  const slider = $<HTMLInputElement>('[type=range]');
  const sceneHost = $('.wr-scene');
  let scene: ReturnType<typeof createWiringScene> | undefined;
  try { scene = createWiringScene(sceneHost, pick); }
  catch { sceneHost.textContent = 'WebGL unavailable. Use the route list to inspect and edit the harness.'; }
  function current() { return p.routes.find(w => w.id === opts.selected); }
  function build() {
    scene?.build(p, opts, step);
    if (step >= 0) scene?.progress(progress);
    for (const key of ['xray', 'isolate', 'labels'] as const) {
      const button = $<HTMLButtonElement>(`[data-toggle=${key}]`);
      button.setAttribute('aria-pressed', String(opts[key]));
      button.disabled = key === 'isolate' && (!current() || step >= 0);
    }
  }
  function list() {
    $('.wr-overview').textContent = `${p.routes.length} wires  ·  ${Object.keys(p.ports).length} ports  ·  ${Object.keys(p.features).length} guides`;
    $('.wr-list').innerHTML = p.routes.map((w, i) => `
      <button data-index="${i}" aria-pressed="${opts.selected === w.id}">
        <i style="background:${wireColor(w, opts.color)}"></i>
        <span><b>${escape(w.id)}</b> ${escape(w.net)}<small>${escape(w.from)} → ${escape(w.to)}</small></span>
        <span>${w.issues?.length ? '⚠ ' : ''}${mm(w.length_mm)}</span>
      </button>`).join('') || 'No wires. Connect two ports to begin.';
  }
  function editor() {
    const w = current();
    for (const button of root.querySelectorAll<HTMLElement>('[data-mode]')) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    const names = Object.keys(p.ports);
    const summary = w ? `<div class="wr-summary"><b>${escape(w.id)}</b> · ${escape(w.awg)} AWG · Ø ${mm(w.diameter_mm)}<br>Cut ${mm(w.cut_mm)} · ${escape(w.style || 'single')} ${escape(w.bundle)} ${escape(w.covering)}</div>` : '';
    let fields = '', submit = 'Save route';
    if (mode === 'update' && !w) {
      $('.wr-editor').innerHTML = 'Select a wire to edit, or click two ports to start a connection.';
      return;
    }
    if (mode === 'connect') {
      nextPort = 'from';
      submit = 'Connect ports';
      fields = `<small>Pick two ports in 3D or select below.</small>${input('id', 'Wire ID', '')}
        <div class="wr-pair"><label>From<select name="from">${choices(names)}</select></label><label>To<select name="to">${choices(names, names[1])}</select></label></div>
        <div class="wr-pair">${input('color', 'Color', 'red')}${input('awg', 'AWG', 22, true, 0)}${input('diameter_mm', 'Ø mm', 1.6, true)}${input('min_bend_radius_mm', 'Min bend mm', 8, true)}</div>`;
    } else if (mode === 'add_clip') {
      submit = 'Place clip';
      fields = input('id', 'Clip ID', '') + input('position_mm', 'Position · x, y, z (mm)', '');
    } else {
      const bundle = mode === 'bundle';
      if (bundle) {
        submit = 'Save bundle';
        fields = input('id', 'Bundle ID', w?.bundle) + `<fieldset><legend>Members</legend>${p.routes.map(r => `<label><input type="checkbox" name="wires" value="${escape(r.id)}" ${r === w || (w?.bundle && w.bundle === r.bundle) ? 'checked' : ''}>${escape(r.id)}</label>`).join('')}</fieldset>` + input('covering', 'Covering', w?.covering || 'braid');
      } else fields = summary + input('color', 'Insulation color', w?.color);
      const route = bundle && !w?.bundle ? undefined : w?.route;
      fields += `<div class="wr-pair"><label>Routing<select name="mode">${choices(['auto', 'guided', 'explicit'], route?.mode)}</select></label>${input('slack_pct', 'Slack %', route?.slack_pct ?? 0, true, 0)}</div>
        <label>Via · guides or x,y,z (separate with ;)<input name="via" value="${escape(route?.via?.join('; '))}" placeholder="clip1; 30,20,5"></label>
        <div class="wr-row">${Object.keys(p.features).map(id => `<button type="button" data-guide="${escape(id)}">+ ${escape(id)}</button>`).join('')}</div>`;
    }
    $('.wr-editor').innerHTML = `<form>${fields}<div class="wr-row"><button type="submit">${submit}</button>${mode === 'update' ? '<button type="button" data-act="repair" title="Write a repaired route">Repair</button>' : ''}</div><small>Writes electronics/harness.yaml</small></form>`;
  }
  function checks() {
    $('.wr-checks').innerHTML = `<b>Routing checks · ${p.issues.length} issues</b>` + p.issues.map((item, i) =>
      `<button data-issue="${i}"><b>${escape(item.wire)} ${escape(item.code)}</b><br>${escape(item.message)}</button>`).join('') +
      (p.unchecked.length ? `<small>Not checked: ${escape(p.unchecked.join(', '))}</small>` : '');
  }
  function notice(text = '', error = false) {
    $('.wr-notice').textContent = text;
    $('.wr-notice').classList.toggle('wr-error', error);
  }
  function transport() {
    slider.max = String(p.steps.length); slider.value = String(step + 1);
    const s = p.steps[step];
    $('.wr-instruction').textContent = s ? `${step + 1}/${p.steps.length} · ${s.wire} — ${s.text}` : 'Drag to orbit · Right-drag to pan · Scroll to zoom · Pick a wire or port';
    $('[data-act=play]').textContent = frame ? 'Pause' : step < 0 ? 'Install' : 'Play';
    for (const el of root.querySelectorAll<HTMLButtonElement>('.wr-install button')) el.disabled = !p.steps.length;
    slider.disabled = !p.steps.length;
  }
  function pause() { cancelAnimationFrame(frame); frame = 0; transport(); }
  function seek(index: number, t = 1) {
    step = Math.max(-1, Math.min(index, p.steps.length - 1));
    progress = t;
    transport(); build();
  }
  function play() {
    if (frame) return pause();
    if (step < 0 || progress === 1) seek(step + 1 >= p.steps.length ? 0 : step + 1, 0);
    let last = performance.now();
    function tick(now: number) {
      progress = Math.min(1, progress + (now - last) / 2000);
      last = now;
      scene?.progress(progress);
      if (progress === 1) {
        if (step + 1 >= p.steps.length) return pause();
        seek(step + 1, 0);
      }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    transport();
  }
  function refresh() { list(); editor(); checks(); transport(); build(); }
  function pick(kind: string, id: string) {
    if (busy) return;
    pause(); step = -1; notice();
    if (kind === 'wire') {
      if (mode === 'bundle' && $('form')) {
        const member = [...root.querySelectorAll<HTMLInputElement>('[name=wires]')].find(el => el.value === id);
        if (member) member.checked = !member.checked;
      } else {
        opts.selected = id; mode = 'update';
        editor(); list();
        $('.wr-list [aria-pressed=true]')?.scrollIntoView({block: 'nearest'});
      }
    } else if (kind === 'port') {
      if (mode !== 'connect') { mode = 'connect'; editor(); }
      $<HTMLSelectElement>(`[name=${nextPort}]`).value = id;
      nextPort = nextPort === 'from' ? 'to' : 'from';
      notice(nextPort === 'to' ? 'Pick the destination port.' : 'Review the connection and enter a wire ID.');
    } else {
      const via = $<HTMLInputElement>('[name=via]');
      if (!via) notice(`Select a wire or bundle to route via ${id}.`);
      else {
        via.value = [via.value.trim(), id].filter(Boolean).join('; ');
        const select = $<HTMLSelectElement>('[name=mode]');
        if (select.value === 'auto') select.value = 'guided';
      }
    }
    transport(); build();
  }
  async function save(action: string) {
    if (busy) return;
    try {
      const values = new FormData($<HTMLFormElement>('form'));
      const get = (key: string) => String(values.get(key) ?? '').trim();
      const id = get('id') || (['repair', 'update'].includes(action) ? opts.selected : '');
      if (!id) throw new Error('Enter an ID.');
      const patch: Record<string, unknown> = {id};
      if (action === 'connect') {
        if (!get('from') || !get('to') || get('from') === get('to')) throw new Error('Choose two different ports.');
        if (!Number.isInteger(Number(get('awg'))) || Number(get('awg')) > 60) throw new Error('Choose a whole AWG from 0 to 60.');
        Object.assign(patch, {from: get('from'), to: get('to'), color: get('color'), awg: Number(get('awg')),
          diameter_mm: Number(get('diameter_mm')), min_bend_radius_mm: Number(get('min_bend_radius_mm'))});
      } else if (action === 'add_clip') patch.position_mm = xyz(get('position_mm'));
      else if (action === 'bundle' || action === 'update') {
        const via = get('via').split(';').map(v => v.trim()).filter(Boolean).map(v => v.includes(',') ? xyz(v) : v);
        patch.route = {mode: get('mode'), via, slack_pct: Number(get('slack_pct'))};
        if (action === 'bundle') {
          const wires = values.getAll('wires');
          if (wires.length < 2) throw new Error('Select at least two wires.');
          Object.assign(patch, {wires, covering: get('covering')});
        } else patch.color = get('color');
      }
      busy = true; $('aside').inert = true; notice('Saving…');
      const updated = await edit(action, patch);
      if (disposed) return;
      pause(); p = updated; step = -1;
      if (action === 'connect') opts.selected = id;
      if (!current()) { opts.selected = ''; opts.isolate = false; }
      mode = 'update'; refresh();
      notice(`Saved ${id}. Electrical report reflects the last study run.`);
    } catch (e) { if (!disposed) notice(e instanceof Error ? e.message : String(e), true); }
    finally { busy = false; $('aside').inert = false; }
  }
  root.onsubmit = e => { e.preventDefault(); void save(mode); };
  root.onkeydown = e => e.stopPropagation();
  slider.oninput = () => { const index = slider.valueAsNumber - 1; pause(); seek(index); };
  for (const key of ['detail', 'color'] as const) {
    const select = $<HTMLSelectElement>(`.wr-bar [name=${key}]`);
    select.onchange = () => { opts[key] = select.value; list(); build(); };
  }
  root.onclick = e => {
    const button = (e.target as Element).closest('button');
    if (!button) return;
    const d = button.dataset;
    if (d.toggle === 'sheet') {
      pause(); snapshot.hidden = !snapshot.hidden;
      root.classList.toggle('wr-sheet', !snapshot.hidden);
      button.textContent = snapshot.hidden ? 'Electrical report' : '← 3D wiring';
      button.setAttribute('aria-pressed', String(!snapshot.hidden));
    } else if (d.toggle === 'xray' || d.toggle === 'labels' || d.toggle === 'isolate') {
      opts[d.toggle] = !opts[d.toggle]; build();
    } else if (d.index) pick('wire', p.routes[Number(d.index)].id);
    else if (d.guide) pick('clip', d.guide);
    else if (d.issue) {
      const issue = p.issues[Number(d.issue)];
      if (issue.wire) { mode = 'update'; pick('wire', issue.wire); }
      if (issue.point) scene?.focus(issue.point);
      notice(issue.message, true);
    } else if (d.mode) { mode = d.mode; notice(); editor(); }
    else if (d.act === 'repair') void save('repair');
    else if (d.act === 'fit' || d.act === 'top') scene?.fit(d.act === 'top');
    else if (d.act === 'play') play();
    else if (d.act) { pause(); seek(d.act === 'reset' ? -1 : step + (d.act === 'prev' ? -1 : 1)); }
  };
  refresh();
  return () => { disposed = true; cancelAnimationFrame(frame); scene?.dispose(); root.remove(); snapshot.hidden = false; };
}
