import type {NativeDocument} from '../native-types.ts';

type DocumentInfo = NativeDocument & {revision: string; cacheHit: boolean};
type Feature = NativeDocument['features'][number];
type Edit = {id: string; key?: string; value: string | number | boolean};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

export function createNativePanel(selectPart: (id: string | null) => void) {
  const panel = document.getElementById('native-panel')!;
  const toggle = document.getElementById('native-toggle')!;
  const list = document.getElementById('native-history')!;
  const detail = document.getElementById('native-detail')!;
  const status = document.getElementById('native-status')!;
  const step = document.getElementById('native-step') as HTMLButtonElement;
  let doc: DocumentInfo | undefined;
  let current: Feature | undefined;
  let busy = false;
  let save: (edit?: Edit) => Promise<string>;

  function show(open: boolean) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.classList.toggle('is-active', open);
  }
  toggle.onclick = () => show(!!panel.hidden);

  async function write(edit?: Edit) {
    if (busy || !doc) return;
    const source = doc;
    busy = step.disabled = true;
    detail.inert = list.inert = true;
    status.textContent = edit ? 'Rebuilding copy…' : 'Exporting saved document…';
    try {
      const path = await save(edit);
      if (source === doc) status.textContent = `Saved ${path}`;
    } catch (err) {
      if (source === doc) status.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      if (source === doc) busy = step.disabled = detail.inert = list.inert = false;
    }
  }
  step.onclick = () => void write();

  function inspect(feature?: Feature, body?: string | null) {
    current = feature;
    for (const row of list.querySelectorAll('button')) {
      const active = row.dataset.featureId === feature?.id;
      row.setAttribute('aria-pressed', String(active));
      if (active) row.scrollIntoView({block: 'nearest'});
    }
    detail.replaceChildren();
    if (!feature || !doc) return;
    const {id, parameters} = feature;
    detail.append(element('strong', feature.name || id), element('small', `${feature.type} · ${id}`));
    for (const bodyId of feature.bodyIds) {
      const meta = doc.bodies.find(b => b.id === bodyId);
      const link = element('button', [meta?.name || bodyId, meta?.finish].filter(Boolean).join(' · '));
      link.dataset.bodyId = bodyId;
      link.disabled = !meta;
      link.title = meta ? `Select body ${bodyId}` : 'Body not present in this build';
      link.setAttribute('aria-pressed', String(bodyId === body));
      link.onclick = () => { selectPart(bodyId); inspect(feature, bodyId); };
      detail.append(link);
    }
    const form = element('form');
    const changes = new Map<string, Edit>();
    const submit = element('button', 'Save edited copy');
    submit.id = 'native-save';
    submit.disabled = true;
    const hint = element('small');
    const canEdit = (p: Feature['parameters'][number]) =>
      p.editable && parameters.filter(other => other.key === p.key).length === 1;
    const editable = feature.canSuppress || parameters.some(canEdit);
    const help = editable ? 'Change one setting per copy. The original stays unchanged.' : 'Read-only feature. No supported edits.';
    hint.textContent = help;
    function field(key: string | undefined, value: Edit['value'], enabled: boolean, unit?: string) {
      const label = element('label');
      label.append(element('span', key ?? 'Suppressed'));
      const input = element('input');
      input.type = typeof value === 'boolean' ? 'checkbox' : typeof value === 'number' ? 'number' : 'text';
      if (typeof value === 'number') input.step = 'any';
      if (typeof value === 'string') input.maxLength = 512;
      if (typeof value !== 'boolean') input.required = true;
      if (typeof value === 'boolean') input.checked = value;
      else input.value = String(value);
      input.disabled = !enabled;
      if (key === undefined) input.id = 'native-suppress';
      else input.dataset.parameter = key;
      input.oninput = () => {
        const next = typeof value === 'boolean' ? input.checked : typeof value === 'number' ? input.valueAsNumber : input.value;
        const index = key === undefined ? 's' : `p:${key}`;
        if (next === value) changes.delete(index);
        else changes.set(index, key === undefined ? {id, value: next} : {id, key, value: next});
        submit.disabled = changes.size !== 1 || !form.checkValidity();
        hint.textContent = changes.size > 1 ? 'Reset all but one change before saving.' : help;
      };
      label.append(input, element('small', [unit, enabled ? '' : 'Read-only'].filter(Boolean).join(' · ')));
      form.append(label);
    }
    if (feature.canSuppress || feature.suppressed) field(undefined, feature.suppressed, feature.canSuppress);
    for (const p of parameters) field(p.key, p.value, canEdit(p), p.unit);
    form.append(hint);
    if (editable) form.append(submit);
    form.onsubmit = ev => {
      ev.preventDefault();
      const [edit] = changes.values();
      if (!submit.disabled && edit && !Number.isNaN(edit.value)) void write(edit);
    };
    detail.append(form);
  }

  function selectBody(id: string | null) {
    if (!doc || busy) return;
    const match = id && current?.bodyIds.includes(id) ? current : doc.features.find(f => id && f.type !== 'parameter' && !f.suppressed && f.bodyIds.includes(id));
    if (match !== current) inspect(match, id);
    else for (const link of detail.querySelectorAll<HTMLButtonElement>('[data-body-id]')) {
      link.setAttribute('aria-pressed', String(link.dataset.bodyId === id));
    }
  }

  return {
    selectBody,
    reset() {
      doc = undefined;
      current = undefined;
      busy = step.disabled = detail.inert = list.inert = false;
      status.textContent = '';
      list.replaceChildren();
      detail.replaceChildren();
      toggle.hidden = true;
      show(false);
    },
    mount(info: DocumentInfo, path: string, onSave: typeof save, featureId?: string, message = '') {
      doc = info;
      save = onSave;
      toggle.hidden = false;
      show(true);
      status.textContent = message;
      const name = document.getElementById('native-name')!;
      name.textContent = path.split('/').pop() || path;
      name.title = path;
      const meta = document.getElementById('native-meta')!;
      meta.textContent = `SolidCraft · ${info.units} · ${info.cacheHit ? 'Cached' : 'Built'} · ${info.revision.slice(0, 8)}`;
      meta.title = `SolidCraft ${info.version} · Revision ${info.revision}`;
      const warnings = document.getElementById('native-warnings')!;
      warnings.replaceChildren(element('summary', `Warnings (${info.warnings.length})`), ...info.warnings.map(w => element('p', w)));
      warnings.hidden = !info.warnings.length;
      document.getElementById('native-count')!.textContent = `History (${info.features.length}) · Bodies (${info.bodies.length})`;
      for (const f of info.features) {
        const row = element('button');
        row.dataset.featureId = f.id;
        row.title = f.id;
        row.append(element('span', f.name || f.id), element('small', f.suppressed ? 'Suppressed' : f.type));
        row.onclick = () => {
          const body = f.bodyIds.find(id => info.bodies.some(b => b.id === id)) ?? null;
          selectPart(body);
          inspect(f, body);
        };
        list.append(row);
      }
      const restored = info.features.find(f => f.id === featureId);
      if (restored) list.querySelectorAll('button')[info.features.indexOf(restored)].click();
      else inspect(info.features[0]);
      if (!info.features.length) detail.textContent = 'Read-only document. No feature history available.';
    },
  };
}
