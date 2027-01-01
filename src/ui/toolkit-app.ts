(() => {
  const mod = (window.n8nWerkMod || window.n8nLoopMod)!;
  const el = (id: string) => document.getElementById(id)!;
  let scope = mod.context || {};
  let busy = false;
  let running = false;
  let canUpdate = false;
  let ready = false;
  let refreshPending = false;

  function controls() {
    document.querySelectorAll('button').forEach(button => {
      button.disabled = button.id === 'cancel' ? !running : busy || running || (button.id === 'update-all' && !canUpdate);
    });
  }

  async function perform(work: () => Promise<void>) {
    if (busy) return;
    busy = true;
    controls();
    el('error').hidden = true;
    try {
      await work();
    } catch (error) {
      el('error').textContent = error instanceof Error ? error.message : String(error);
      el('error').hidden = false;
    } finally {
      busy = false;
      controls();
      if (refreshPending) refresh();
    }
  }

  function row(parent: string, cells: string[], tone = '') {
    const line = document.createElement('div');
    line.className = 'line';
    cells.forEach((text, i) => {
      const cell = document.createElement('span');
      cell.textContent = text;
      if (i === cells.length - 1) cell.className = tone;
      line.append(cell);
    });
    el(parent).append(line);
    return line;
  }

  function task(progress?: {label: string; status: string; log: string}) {
    running = progress?.status === 'running';
    controls();
    el('task').hidden = !progress;
    if (!progress) return;
    el('task-title').textContent = `${progress.label}: ${progress.status}`;
    el('cancel').hidden = !running;
    const log = el('log');
    log.textContent = progress.log;
    log.scrollTop = log.scrollHeight;
  }

  interface Tool {
    name: string; method: string; purpose: string; adapter?: string; installed?: string;
    update: boolean; upgrade: boolean; target?: string; latest?: string; binary: string; note: string; available?: boolean;
    unsupported: boolean; attention: boolean; tracked: boolean; tool?: string; link?: string;
  }
  const search = el('search') as HTMLInputElement;
  const filter = el('filter') as HTMLSelectElement;
  let tools: Tool[] = [];
  let online = false;
  let inventoryError = '';

  function display() {
    const list = el('versions');
    list.replaceChildren();
    const adapters = tools.filter(t => t.adapter);
    const needs = tools.filter(t => t.attention && (!inventoryError || t.available !== undefined));
    const updates = tools.filter(t => t.update).length;
    const count = adapters.filter(t => t.available).length + ' of ' + adapters.length + ' adapters available';
    el('count').textContent = inventoryError ? 'Not probed: ' + inventoryError : count + ' · ' +
      (tools.length - adapters.length) + ' supporting tools' +
      (updates ? ' · ' + updates + (updates === 1 ? ' update' : ' updates') : '') + (needs.length ? ' · ' + needs.length + ' need setup' : '');
    const query = search.value.trim().toLowerCase();
    const shown = tools.filter(t => {
      if (![t.name, t.adapter, t.purpose, t.binary, t.method].join(' ').toLowerCase().includes(query)) return false;
      switch (filter.value) {
        case 'missing': return needs.includes(t);
        case 'unavailable': return t.available === false;
        case 'updates': return t.update;
        case 'adapter': return !!t.adapter;
        case 'extra': return !t.adapter;
        default: return true;
      }
    });
    if (!shown.length) {
      list.textContent = filter.value === 'updates' && !online ? 'Check for updates to compare releases.' : 'No matching tools.';
      return;
    }
    function add(parent: HTMLElement, tag: string, text: string, style = '') {
      const node = document.createElement(tag);
      node.className = style;
      node.textContent = text;
      parent.append(node);
      return node;
    }
    const header = add(list, 'div', '', 'grid werk-caption');
    for (const label of ['Tool / purpose', 'Method', 'Installed', 'Latest', 'Status']) add(header, 'span', label);
    for (const t of shown) {
      const item = add(list, 'details', '');
      if (t.adapter) item.dataset.adapter = t.adapter;
      const summary = add(item, 'summary', '', 'grid');
      const name = add(summary, 'span', t.name, 'tool-name');
      add(name, 'small', t.purpose, 'werk-caption');
      add(summary, 'span', t.method, 'werk-caption');
      add(summary, 'span', t.installed || (t.available === false ? 'Not found' : '—'));
      const update = t.update;
      add(summary, 'span', t.latest || (!t.tracked ? t.link ? 'Manual' : '—' : online ? 'Unknown' : '—'), update ? 'warn' : '');
      const status = t.unsupported ? 'Unsupported' : t.available === undefined ? 'Not checked' :
        !t.available ? 'Needs setup' : update ? 'Update' : 'Available';
      add(summary, 'span', status, 'werk-badge ' + (t.available && !update ? 'werk-badge-good' : t.unsupported ? '' : 'werk-badge-warn'));
      const more = add(item, 'div', '', 'more');
      add(more, 'p', [t.adapter || 'Supporting tool', t.binary, t.target && 'Pinned: ' + t.target].filter(Boolean).join(' · '), 'werk-caption');
      if (t.note && !t.available) add(more, 'p', t.note);
      if (update && t.latest && t.target && t.target !== t.latest) add(more, 'p', 'The newer release is outside the installer pin. Review compatibility before updating manually.', 'werk-caption');
      const actions = add(more, 'div', '', 'actions');
      const upgrade = t.upgrade;
      if (t.tool && !t.unsupported && (t.available === false || upgrade)) {
        const button = add(actions, 'button', (upgrade ? 'Update' : 'Install') + (t.target ? ' ' + t.target : ''), 'werk-btn werk-btn-sm');
        button.onclick = () => run('install_tool', {tool: t.tool});
      }
      if (t.link) {
        const link = add(actions, 'a', update ? 'Review update ↗' : 'Releases ↗', 'werk-caption');
        link.setAttribute('href', t.link);
      }
    }
    controls();
  }
  search.oninput = display;
  filter.onchange = display;

  async function versions(check: boolean) {
    const result = await mod.rpc('setup.inventory', {...scope, online: check});
    tools = result.tools;
    inventoryError = result.error;
    const {automatic, manual} = result.plan;
    canUpdate = !inventoryError && automatic.length > 0;
    const note = el('update-plan');
    note.hidden = !!inventoryError || !(automatic.length || manual.length);
    note.textContent = [automatic.length && 'Update all: ' + automatic.join(', '),
      manual.length && 'Manual review: ' + manual.join(', ')].filter(Boolean).join(' · ');
    online = check || tools.some(t => t.latest);
    display();
  }

  function refresh() {
    refreshPending = busy;
    if (busy) return;
    void perform(async () => {
      el('count').textContent = 'Reading adapter registry…';
      el('health').textContent = 'Checking…';
      ready = false;
      const status = await mod.rpc('setup.status', scope);
      ready = status.ready;
      el('source').textContent = status.usingBundled ? 'Bundled eng-bench' : status.backendPath;
      el('health').textContent = ready ? 'Ready' : 'Needs setup';
      el('health').className = 'werk-badge werk-badge-' + (ready ? 'good' : 'warn');
      el('checks').replaceChildren();
      function check(label: string, ok: boolean, detail?: string) {
        row('checks', [label, detail || (ok ? 'Ready' : 'Missing')], ok ? 'good' : 'warn');
      }
      check('Backend source', status.backendDirExists && status.hostSourceExists);
      check('Local bridge', status.sidecar.status === 'ready', status.sidecar.error || status.sidecar.status);
      check('JS dependencies', status.jsDepsReady);
      check('Python environment', status.pythonVenvReady);
      check('Adapter installer', status.installerExists);
      for (const name of ['pnpm', 'uv', 'python3', 'brew', 'docker']) {
        const tool = status.tools[name];
        check(name, tool.found, tool.version || tool.path);
      }
      const incomplete = !ready || !status.installerExists || ['pnpm', 'uv', 'python3'].some(k => !status.tools[k].found);
      el('summary').textContent = incomplete ? 'Check missing prerequisites' : 'Backend diagnostics';
      if (incomplete) {
        (el('diagnostics') as HTMLDetailsElement).open = true;
        el('health').textContent = 'Needs setup';
        el('health').className = 'werk-badge werk-badge-warn';
      }
      task(status.activeTask);
      await versions(false);
    });
  }

  el('refresh').onclick = refresh;
  el('updates').onclick = () => perform(async () => {
    el('updates').textContent = 'Checking…';
    try { await versions(true); } finally { el('updates').textContent = 'Check for updates'; }
  });
  function run(action: string, options: Record<string, unknown>) {
    return perform(async () => {
      const result = await mod.rpc('setup.run', {...scope, action, ...options});
      if (result.task) task(result.task);
      else if (!result.cancelled) refresh();
    });
  }
  document.querySelectorAll<HTMLButtonElement>('button[data-run]').forEach(button => {
    button.onclick = () => run(button.dataset.run!, {group: button.dataset.group || 'all'});
  });
  el('cancel').onclick = () => perform(() => mod.rpc('setup.cancel', {}));
  mod.onEvent((event, data) => {
    if (event === 'setup') {
      task(data.task);
      if (!running) refresh();
    } else if (event === 'releases-checked' && !running) {
      refresh();
    } else if (event === 'workspace-changed') {
      scope = data;
      refresh();
    }
  });
  refresh();
})();
