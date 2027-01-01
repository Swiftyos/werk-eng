(() => {
  'use strict';

  const mod = window.n8nWerkMod || window.n8nLoopMod;
  const context = mod?.context || {};
  const TABS = ['overview', 'spine', 'requirements', 'runs', 'artifacts', 'adapters', 'workshop', 'library', 'hardware', 'jobs'];
  const WRITE_METHODS = new Set([
    'eng_create_project', 'eng_build', 'eng_run', 'eng_update_node', 'eng_write_source',
    'eng_evaluate_workshop', 'eng_generate_traveler', 'eng_ingest_traveler_readings',
    'eng_execute_hardware', 'eng_cad_mcp_call_tool',
  ]);
  const REFRESH_METHODS = new Set([
    'eng_build', 'eng_run', 'eng_update_node', 'eng_write_source',
    'eng_evaluate_workshop', 'eng_generate_traveler', 'eng_ingest_traveler_readings',
    'eng_execute_hardware', 'eng_cad_mcp_call_tool',
  ]);
  const TEXT_EXTENSIONS = new Set(['txt', 'md', 'json', 'yaml', 'yml', 'py', 'xml', 'csv', 'log', 'step', 'stp', 'usda']);
  const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);

  interface ToolkitState {
    activeTab: string;
    workspaceId: string;
    workspace: any;
    workspaces: any[];
    bootstrap: any;
    bootstrapError: string;
    projects: any[];
    workshops: string[];
    selectedProject: string | null;
    sidecar: {status: string; error?: string; [key: string]: any};
    jobs: any[];
    inspection: any;
    inspectionLoading: boolean;
    inspectionError: string;
    validation: any;
    selectedNodeId: string | null;
    expandedNodes: Set<string>;
    selectedRunId: string | null;
    selectedRun: any;
    runLoading: boolean;
    runError: string;
    adapters: any;
    adapterProbes: any;
    hardwareDrivers: any;
    cadTools: any;
    source: any;
    sourceLoading: boolean;
    sourceError: string;
    selectedArtifact: any;
    workshopPath: string;
    drafts: Record<string, any>;
    lastResults: Record<string, any>;
    lastErrors: Record<string, any>;
    resultOrder: string[];
    globalError: string;
    jobMeta: Map<string, any>;
    completedJobs: Set<string>;
    pendingActions: Set<string>;
    pollTimer: number | null;
    polling: boolean;
    viewerController: {dispose(): void} | null;
    viewerContainer: HTMLElement | null;
    viewerRequest: number;
    setup: any;
    setupLoading: boolean;
  }

  const state: ToolkitState = {
    activeTab: 'overview',
    workspaceId: context.workspaceId || '',
    workspace: null,
    workspaces: [],
    bootstrap: null,
    bootstrapError: '',
    projects: [],
    workshops: [],
    selectedProject: null,
    sidecar: {status: 'starting'},
    jobs: [],
    inspection: null,
    inspectionLoading: false,
    inspectionError: '',
    validation: null,
    selectedNodeId: null,
    expandedNodes: new Set<string>(),
    selectedRunId: null,
    selectedRun: null,
    runLoading: false,
    runError: '',
    adapters: null,
    adapterProbes: null,
    hardwareDrivers: null,
    cadTools: null,
    source: null,
    sourceLoading: false,
    sourceError: '',
    selectedArtifact: null,
    workshopPath: '',
    drafts: Object.create(null),
    lastResults: Object.create(null),
    lastErrors: Object.create(null),
    resultOrder: [],
    globalError: '',
    jobMeta: new Map<string, any>(),
    completedJobs: new Set<string>(),
    pendingActions: new Set<string>(),
    pollTimer: null,
    polling: false,
    viewerController: null,
    viewerContainer: null,
    viewerRequest: 0,
    setup: null,
    setupLoading: false,
  };

  const $ = (id: string): any => document.getElementById(id);
  const esc = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] ?? char);
  const icon = (name: string, className = ''): string => `<werk-icon name="${esc(name)}"${className ? ` class="${esc(className)}"` : ''} aria-hidden="true"></werk-icon>`;
  const json = (value: unknown, space = 2): string => JSON.stringify(value ?? null, null, space);
  const asArray = (value: unknown): any[] => Array.isArray(value) ? value : [];
  const asObject = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {};
  const baseName = (path: unknown): string => String(path || '').split('/').pop() || String(path || '');
  const extension = (path: unknown): string => baseName(path).split('.').pop()?.toLowerCase() || '';
  const titleize = (value: unknown): string => String(value ?? 'unknown').replace(/[_-]+/g, ' ').replace(/\b\w/g, char => char.toUpperCase());

  function errorMessage(error: unknown): string {
    if (!error) return 'Unknown error';
    if (typeof error === 'string') return error;
    const rec = error as Record<string, unknown>;
    return String(rec.message || rec.error || rec.detail || json(error));
  }

  function formatDate(value: unknown): string {
    if (!value) return '—';
    const date = new Date(String(value));
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function formatBytes(value: unknown): string {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KiB', 'MiB', 'GiB'];
    let size = bytes / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
    return `${size.toFixed(size >= 10 ? 1 : 2)} ${units[index]}`;
  }

  function quantity(value: unknown): string {
    if (value === null || value === undefined) return '—';
    if (typeof value !== 'object') return String(value);
    const rec = value as Record<string, unknown>;
    if ('value' in rec) return `${rec.value}${rec.unit ? ` ${rec.unit}` : ''}`;
    return json(value, 0);
  }

  function statusBadge(status: unknown, label = ''): string {
    const normalized = String(status || 'unverified').toLowerCase().replace(/\s+/g, '-');
    const safe = normalized.replace(/[^a-z0-9-]/g, '');
    return `<span class="status-badge status-${esc(safe)}">${esc(label || titleize(normalized))}</span>`;
  }

  function runBadges(run: any): string {
    if (!run) return '';
    return `${statusBadge(run.status || 'unknown')}${statusBadge(run.verification_status || 'unverified', `Verification: ${titleize(run.verification_status || 'unverified')}`)}${run.stale ? statusBadge('stale') : ''}`;
  }

  function emptyState(iconName: string, title: string, message: string, action = ''): string {
    return `<section class="state-panel">${icon(iconName)}<h3>${esc(title)}</h3><p>${esc(message)}</p>${action}</section>`;
  }

  function loadingState(label = 'Loading engineering data…'): string {
    return `<section class="state-panel" aria-busy="true"><span class="spinner"></span><h3>${esc(label)}</h3><p>The page remains available while the local bridge works.</p><div class="skeleton" style="width:min(420px, 80%)"></div><div class="skeleton" style="width:min(300px, 65%)"></div></section>`;
  }

  function errorState(message: string, retryAction = 'inspect'): string {
    return `<section class="state-panel error">${icon('circle-alert')}<h3>Engineering request failed</h3><p class="break-all">${esc(message)}</p><button type="button" class="werk-btn" data-action="${esc(retryAction)}">${icon('refresh-cw')}Try again</button></section>`;
  }

  function notice(tone: string, title: string, message: string, iconName = 'info'): string {
    return `<div class="notice notice-${esc(tone)}">${icon(iconName)}<div><strong>${esc(title)}</strong>${message ? `<div>${esc(message)}</div>` : ''}</div></div>`;
  }

  function pageHeader(title: string, description: string, actions = ''): string {
    return `<div class="page-header"><div><h2>${esc(title)}</h2><p>${esc(description)}</p></div>${actions ? `<div class="header-actions">${actions}</div>` : ''}</div>`;
  }

  function rawDetails(value: unknown, label = 'Raw JSON', open = false): string {
    return `<details${open ? ' open' : ''}><summary>${esc(label)}</summary><pre class="raw-json">${esc(json(value))}</pre></details>`;
  }

  function resultBlock(methods: string[], title = 'Latest result'): string {
    for (let index = state.resultOrder.length - 1; index >= 0; index -= 1) {
      const method = state.resultOrder[index];
      if (methods.includes(method) && state.lastResults[method] !== undefined) {
        return `<section class="card stack-sm"><div class="card-heading"><div><h3>${esc(title)}</h3><p class="mono small">${esc(method)}</p></div>${statusBadge('succeeded', 'Job finished')}</div>${rawDetails(state.lastResults[method], 'Result JSON', true)}</section>`;
      }
    }
    return '';
  }

  function toast(message: string, tone = ''): string | void {
    const region = $('toast-region');
    if (!region) return;
    const node = document.createElement('div');
    node.className = `toast ${tone}`.trim();
    node.innerHTML = `${icon(tone === 'error' ? 'circle-alert' : tone === 'success' ? 'circle-check' : 'info')}<span>${esc(message)}</span>`;
    region.appendChild(node);
    window.setTimeout(() => node.remove(), tone === 'error' ? 7000 : 4200);
  }

  async function rpc(method: string, payload: Record<string, any> = {}): Promise<any> {
    if (!mod?.rpc) throw new Error('The Werk mod bridge is unavailable. Reload the host integration and try again.');
    const activeWorkspaceId = state.workspaceId || context.workspaceId || '';
    const activeWorkspacePath = state.workspace?.dirs?.[0] || (activeWorkspaceId === context.workspaceId ? context.workspacePath : '') || '';
    return mod.rpc(method, {
      ...payload,
      ...(method === 'open.viewer' && context.threadId ? {sourceThreadId: context.threadId} : {}),
      ...(activeWorkspaceId ? {workspaceId: activeWorkspaceId} : {}),
      ...(activeWorkspacePath ? {workspacePath: activeWorkspacePath} : {}),
    });
  }

  function captureDrafts() {
    const root = $('tab-content');
    if (!root) return;
    root.querySelectorAll('input[id], textarea[id], select[id]').forEach((field: any) => {
      state.drafts[field.id] = field.type === 'checkbox' ? field.checked : field.value;
    });
  }

  function restoreDrafts() {
    Object.entries(state.drafts).forEach(([id, value]) => {
      const field = $(id);
      if (!field) return;
      if (field.type === 'checkbox') field.checked = Boolean(value);
      else field.value = value;
    });
  }

  function setGlobalError(message: string): void {
    state.globalError = message || '';
    renderGlobalNotice();
  }

  function renderGlobalNotice() {
    const root = $('global-notice');
    if (!root) return;
    root.innerHTML = state.globalError
      ? `<div class="notice notice-error">${icon('circle-alert')}<div><strong>Request could not be completed</strong><div class="break-all">${esc(state.globalError)}</div></div><button type="button" class="werk-btn werk-btn-ghost" data-action="dismiss-notice" aria-label="Dismiss error">${icon('x')}</button></div>`
      : '';
  }

  function renderHeader() {
    const wsName = state.workspace?.name || '';
    const wsPath = state.workspace?.dirs?.[0] || context.workspacePath || '';
    $('workspace-label').textContent = wsName
      ? (wsPath ? `${wsName} · ${wsPath}` : wsName)
      : (wsPath || context.workspaceId || 'Local engineering workbench');
    $('workspace-label').title = (state.workspace?.dirs || [wsPath]).filter(Boolean).join('\n');

    const wsPicker = $('workspace-picker');
    const wsSelect = $('workspace-select');
    if (wsPicker && wsSelect) {
      const workspaces = asArray(state.workspaces);
      if (workspaces.length > 0) {
        wsPicker.hidden = false;
        wsSelect.innerHTML = workspaces
          .map(ws => `<option value="${esc(ws.id)}">${esc(ws.name)}</option>`)
          .join('');
        wsSelect.value = state.workspaceId || state.workspace?.id || workspaces[0]?.id || '';
        wsSelect.disabled = !mod;
      } else {
        wsPicker.hidden = true;
      }
    }

    const sidecar = state.sidecar || {status: 'starting'};
    const status = state.bootstrapError ? 'error' : sidecar.status || 'starting';
    const label = status === 'ready' ? 'Bridge ready' : status === 'error' ? 'Bridge error' : 'Bridge starting';
    $('connection-status').innerHTML = `<span class="connection-dot ${esc(status)}"></span><span>${esc(label)}</span>`;
    $('connection-status').title = sidecar.error || state.bootstrapError || 'Local eng-bench sidecar status';

    const select = $('project-select');
    const projectPicker = select?.closest('.project-picker') as HTMLElement | null;
    const projects = [...state.projects];
    if (state.selectedProject && !projects.some(project => project.path === state.selectedProject)) {
      projects.unshift({path: state.selectedProject, name: baseName(state.selectedProject)});
    }
    const singleRootProject = projects.length === 1 && projects[0]?.relativePath === '.';
    if (projectPicker) {
      // 1 Werk Workspace = 1 Project: hide redundant sub-project dropdown when workspace has 0 or 1 root project
      projectPicker.hidden = projects.length === 0 || singleRootProject;
    }
    const pickerLabel = $('project-picker-label');
    if (pickerLabel) {
      pickerLabel.textContent = projects.length > 1 ? `Sub-project (${projects.length})` : 'Project';
    }
    select.innerHTML = projects.length
      ? projects.map(project => {
          const suffix = project.relativePath && project.relativePath !== '.' && project.relativePath !== project.name
            ? ` (${project.relativePath})`
            : '';
          return `<option value="${esc(project.path)}">${esc((project.name || baseName(project.path)) + suffix)}</option>`;
        }).join('')
      : '<option value="">No projects in workspace</option>';
    select.value = state.selectedProject || '';
    select.disabled = !mod || Boolean(state.bootstrapError) || projects.length === 0;
    $('refresh-button').disabled = !mod;
    renderNav();
  }

  function renderNav() {
    document.querySelectorAll<HTMLElement>('[data-tab]').forEach(button => {
      const active = button.dataset.tab === state.activeTab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-current', active ? 'page' : 'false');
    });
  }

  function runningJobs() {
    return state.jobs.filter(job => job.status === 'running');
  }

  function updateJobIndicators() {
    const running = runningJobs();
    const sidecar = state.sidecar || {};
    $('sidecar-detail').textContent = state.bootstrapError
      ? state.bootstrapError
      : sidecar.error || `${sidecar.status === 'ready' ? 'Local bridge ready' : 'Local bridge starting'} · ${state.selectedProject || 'no project selected'}`;
    $('sidecar-detail').title = $('sidecar-detail').textContent;
    $('job-summary').textContent = running.length
      ? `${running.length} running · ${state.jobs.length} total`
      : `${state.jobs.length} background job${state.jobs.length === 1 ? '' : 's'}`;
    $('job-progress').innerHTML = running.map(job => `<div class="job-progress-item"><span class="spinner"></span><span class="mono">${esc(job.method)}</span><span>${esc(baseName(job.projectPath || job.project_path || state.selectedProject))}</span></div>`).join('');
    const badge = $('jobs-nav-badge');
    badge.hidden = running.length === 0;
    badge.textContent = String(running.length);
    const setupBadge = $('setup-nav-badge');
    if (setupBadge) {
      const setupRunning = state.setup?.activeTask?.status === 'running';
      const needsSetup = Boolean(state.setup && !state.setup.ready);
      setupBadge.hidden = !setupRunning && !needsSetup;
      setupBadge.textContent = setupRunning ? '…' : '!';
    }
  }

  function disposeViewer() {
    state.viewerRequest += 1;
    if (state.viewerController) {
      try { state.viewerController.dispose(); } catch (_) { /* no-op */ }
    }
    state.viewerController = null;
    state.viewerContainer = null;
  }

  function render() {
    renderHeader();
    renderGlobalNotice();
    renderTab();
    updateJobIndicators();
  }

  function renderTab() {
    const root = $('tab-content');
    if (!root) return;
    captureDrafts();
    disposeViewer();
    const renderers = {
      overview: renderOverview,
      spine: renderSpine,
      requirements: renderRequirements,
      runs: renderRuns,
      artifacts: renderArtifacts,
      adapters: renderAdapters,
      workshop: renderWorkshop,
      library: renderLibrary,
      hardware: renderHardware,
      jobs: renderJobs,
      settings: renderSettings,
    };
    root.innerHTML = ((renderers as Record<string, () => string>)[state.activeTab] || renderOverview)();
    restoreDrafts();
    renderNav();
    if (state.activeTab === 'artifacts') {
      const artifact = state.selectedArtifact;
      if (artifact?.dataUrl && artifact.kind === 'image') {
        const image = $('artifact-image');
        if (image) image.src = artifact.dataUrl;
      }
      if (artifact?.kind === '3d' && !artifact.loading && !artifact.error && !artifact.externalResources?.length && !artifact.unsupportedExtension) {
        mountArtifactViewer();
      }
    }
  }

  function projectEmpty() {
    const wsName = state.workspace?.name || 'this workspace';
    const wsRoot = state.workspace?.dirs?.[0] || state.bootstrap?.workspacePath || '';
    if (!wsRoot) {
      return emptyState(
        'folder-open',
        `No engineering project in ${wsName}`,
        'Open or create a Werk workspace with a folder to initialize an engineering project.',
        '<button type="button" class="werk-btn" data-action="refresh-all">Refresh</button>',
      );
    }
    return `<section class="card stack-sm" style="max-width:560px;margin:24px auto">
      <div class="card-heading">
        <div>
          <h3>Initialize ${esc(wsName)} as an engineering project</h3>
          <p>Each Werk workspace can be its own product. Initializing adds an engineering store at the workspace root.</p>
        </div>
        ${icon('box')}
      </div>
      <div class="mono small muted break-all">${esc(wsRoot)}</div>
      <form id="init-workspace-form" class="stack-sm">
        <label class="field">
          <span>Project name</span>
          <input id="init-workspace-name" class="werk-input" value="${esc(wsName)}" required />
        </label>
        <label class="field">
          <span>Description (optional)</span>
          <input id="init-workspace-description" class="werk-input" placeholder="Short description of this product" />
        </label>
        <div class="form-actions">
          <button type="submit" class="werk-btn werk-btn-primary">${icon('plus')}Initialize workspace project</button>
          <button type="button" class="werk-btn werk-btn-ghost" data-action="refresh-all">${icon('refresh-cw')}Refresh</button>
        </div>
      </form>
    </section>`;
  }

  function workspaceProjectsCard() {
    const projects = asArray(state.projects);
    if (projects.length <= 1) return '';
    const wsName = state.workspace?.name || 'Workspace';
    return `<section class="card" style="margin-bottom:14px">
      <div class="card-heading">
        <div>
          <h3>Projects in ${esc(wsName)}</h3>
          <p>${projects.length} engineering projects discovered in this workspace.</p>
        </div>
        ${icon('folders')}
      </div>
      <div class="workspace-projects-grid">
        ${projects.map(project => {
          const active = project.path === state.selectedProject;
          const modelsLabel = project.modelCount ? `${project.modelCount} 3D model${project.modelCount === 1 ? '' : 's'}` : 'No 3D models';
          return `<div class="project-card ${active ? 'selected' : ''}">
            <div class="project-card-head">
              <strong class="project-card-name">${esc(project.name || baseName(project.path))}</strong>
              ${active ? statusBadge('verified', 'Active') : statusBadge('neutral', modelsLabel)}
            </div>
            <div class="mono small muted break-all">${esc(project.relativePath || project.path)}</div>
            ${project.description ? `<p class="small muted project-card-desc">${esc(project.description)}</p>` : ''}
            <div class="inline-actions" style="margin-top:8px">
              <button type="button" class="werk-btn ${active ? 'werk-btn-ghost' : 'werk-btn-primary'}" data-action="select-project-card" data-path="${esc(project.path)}" ${active ? 'disabled' : ''}>${active ? 'Selected' : 'Select'}</button>
              <button type="button" class="werk-btn werk-btn-ghost" data-action="open-project-viewer" data-path="${esc(project.path)}">${icon('box')}3D Build</button>
            </div>
          </div>`;
        }).join('')}
      </div>
    </section>`;
  }

  function inspectionGate() {
    if (!state.selectedProject) return projectEmpty();
    if (state.inspectionLoading && !state.inspection) return loadingState('Inspecting project…');
    if (state.inspectionError && !state.inspection) return errorState(state.inspectionError, 'inspect');
    if (!state.inspection) return emptyState('scan-search', 'Inspection has not run', 'Inspect the selected project to load its spine, verification state, runs, and artifacts.', `<button type="button" class="werk-btn werk-btn-primary" data-action="inspect">${icon('scan-search')}Inspect project</button>`);
    return '';
  }

  function walkNodes(
    root: any,
    depth = 0,
    parentId: string | null = null,
    output: Array<{node: any; depth: number; parentId: string | null}> = [],
  ): Array<{node: any; depth: number; parentId: string | null}> {
    if (!root) return output;
    output.push({node: root, depth, parentId});
    asArray(root.children).forEach(child => walkNodes(child, depth + 1, root.id, output));
    return output;
  }

  function flattenRequirements(inspection = state.inspection): Array<{node: any; requirement: any}> {
    const rows: Array<{node: any; requirement: any}> = [];
    walkNodes(inspection?.spine?.root).forEach(({node}) => {
      asArray(node.requirements).forEach(requirement => rows.push({node, requirement}));
    });
    return rows;
  }

  function initializeInspection() {
    const nodes = walkNodes(state.inspection?.spine?.root);
    if (!nodes.some(({node}) => node.id === state.selectedNodeId)) {
      state.selectedNodeId = nodes[0]?.node.id || null;
    }
    if (state.expandedNodes.size === 0) nodes.forEach(({node}) => state.expandedNodes.add(node.id));
    const runs = asArray(state.inspection?.runs);
    if (state.selectedRunId && !runs.some(run => run.run_id === state.selectedRunId)) {
      state.selectedRunId = null;
      state.selectedRun = null;
    }
  }

  function createProjectCard() {
    const root = state.bootstrap?.projectRoots?.[0] || '';
    return `<details class="card" style="margin-bottom:14px"><summary class="card-heading" style="cursor:pointer"><div><h3>Create a new engineering project</h3><p>Create a spine under an allowed root. Werk will ask you to confirm the exact input before anything is written.</p></div>${icon('folder-plus')}</summary>
      <form id="create-project-form" class="stack-sm" style="margin-top:14px">
        <label class="field"><span>Absolute project path</span><input id="create-project-path" class="werk-input mono" value="${esc(root ? root + '/new-project' : '')}" required /></label>
        <div class="grid-2"><label class="field"><span>Project name</span><input id="create-project-name" class="werk-input" required /></label><label class="field"><span>Description (optional)</span><input id="create-project-description" class="werk-input" /></label></div>
        <div class="form-actions"><button type="submit" class="werk-btn werk-btn-primary">${icon('folder-plus')}Create project</button></div>
      </form></details>`;
  }

  function renderOverview() {
    const createCard = createProjectCard();
    const projectsCard = workspaceProjectsCard();
    const gate = inspectionGate();
    if (gate) return projectsCard + createCard + gate;
    const inspection = state.inspection;
    const project = asObject(inspection.project);
    const validation = asObject(inspection.validation);
    const requirements = flattenRequirements();
    const runs = asArray(inspection.runs);
    const nodes = walkNodes(inspection.spine?.root);
    const counts = requirements.reduce<Record<string, number>>((accumulator, {requirement}) => {
      const status = requirement.verification?.status || 'unverified';
      accumulator[status] = (accumulator[status] || 0) + 1;
      return accumulator;
    }, {});
    const actions = `
      <button type="button" class="werk-btn" data-action="inspect">${icon('scan-search')}Inspect</button>
      <button type="button" class="werk-btn" data-action="validate">${icon('list-checks')}Validate</button>
      <button type="button" class="werk-btn werk-btn-primary" data-action="build">${icon('hammer')}Build</button>
      <button type="button" class="werk-btn" data-action="geometry-check">${icon('ruler')}Geometry check</button>
      <button type="button" class="werk-btn" data-action="chief-engineer">${icon('message-square-text')}Ask Chief Engineer</button>`;
    const issueList = asArray(validation.issues);
    return `
      ${projectsCard}
      ${createCard}
      ${pageHeader(project.name || baseName(state.selectedProject), project.description || 'No project description declared.', actions)}
      <div class="stack-sm" style="margin-bottom:14px">
        <div class="inline-actions">${statusBadge(validation.valid ? 'valid' : 'invalid', validation.valid ? 'Spine valid' : 'Spine invalid')}${inspection.stale ? statusBadge('stale', 'Latest evidence stale') : (inspection.latest_build || inspection.latest_solver) ? statusBadge('neutral', 'Latest evidence current') : statusBadge('unverified', 'No latest evidence')}<span class="mono small muted break-all">${esc(state.selectedProject)}</span></div>
        ${state.inspectionLoading ? `<div class="inline-actions small muted"><span class="spinner"></span>Refreshing inspection…</div>` : ''}
      </div>
      ${notice('info', 'Evidence is not the same as job completion', 'Unverified is the default. Pass and fail require evidence; stale and error remain visible. A finished background job does not prove a requirement passed.', 'shield-check')}
      <div class="metrics-grid">
        ${metricCard(nodes.length || validation.node_count || 0, 'Nodes', 'git-fork')}
        ${metricCard(requirements.length, 'Requirements', 'list-checks')}
        ${metricCard(runs.length, 'Immutable runs', 'history')}
        ${metricCard(asArray(inspection.artifacts).length, 'Latest artifacts', 'package-open')}
      </div>
      <div class="grid-4" style="margin-bottom:16px">
        ${['unverified', 'pass', 'fail', 'stale', 'error'].map(status => `<div class="metric-card"><span class="metric-value">${counts[status] || 0}</span><div class="metric-label">${statusBadge(status)}</div></div>`).join('')}
      </div>
      <div class="grid-2">
        ${latestRunCard('Latest build', inspection.latest_build)}
        ${latestRunCard('Latest solver / measurement', inspection.latest_solver)}
      </div>
      <section class="card" style="margin-top:14px">
        <div class="card-heading"><div><h3>Validation</h3><p>${esc(validation.spine_sha256 || 'No spine hash available')}</p></div>${statusBadge(validation.valid ? 'valid' : 'invalid')}</div>
        ${issueList.length ? `<div class="table-wrap"><table><thead><tr><th>Severity</th><th>Path</th><th>Issue</th></tr></thead><tbody>${issueList.map(issue => `<tr><td>${statusBadge(issue.severity || 'error')}</td><td class="mono break-all">${esc(issue.path)}</td><td>${esc(issue.message)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-inline">No validation issues reported.</div>'}
      </section>
      <div style="margin-top:14px">${resultBlock(['eng_validate', 'eng_build', 'eng_run'], 'Latest engineering result')}</div>`;
  }

  function metricCard(value: unknown, label: string, iconName: string): string {
    return `<div class="metric-card"><span class="metric-value">${esc(value)}</span><div class="metric-label">${icon(iconName)}${esc(label)}</div></div>`;
  }

  function latestRunCard(title: string, run: any): string {
    return `<section class="card"><div class="card-heading"><div><h3>${esc(title)}</h3><p>${esc(run?.adapter || run?.run_type || 'No run recorded')}</p></div>${run ? runBadges(run) : statusBadge('unverified', 'No evidence')}</div>${run ? `<dl class="detail-list"><dt>Run</dt><dd class="mono break-all">${esc(run.run_id)}</dd><dt>Created</dt><dd>${esc(formatDate(run.created_at))}</dd></dl><div class="form-actions"><button type="button" class="werk-btn werk-btn-ghost" data-action="view-run" data-run-id="${esc(run.run_id)}">Open run ${icon('arrow-right')}</button></div>` : '<div class="empty-inline">No run has been recorded. Its verification remains unverified.</div>'}</section>`;
  }

  function renderNodeTree(node: any, depth = 0): string {
    if (!node) return '';
    const children = asArray(node.children);
    const expanded = state.expandedNodes.has(node.id);
    const selected = state.selectedNodeId === node.id;
    return `<div class="tree-row ${selected ? 'selected' : ''}" style="--depth:${depth}">
      <button type="button" class="tree-toggle ${children.length ? '' : 'placeholder'}" data-action="toggle-node" data-node-id="${esc(node.id)}" aria-label="${expanded ? 'Collapse' : 'Expand'} ${esc(node.id)}" tabindex="${children.length ? '0' : '-1'}">${icon(expanded ? 'chevron-down' : 'chevron-right')}</button>
      <button type="button" class="tree-select" data-action="select-node" data-node-id="${esc(node.id)}"><span class="node-id">${esc(node.id)}</span><span class="node-kind">${esc(node.kind)}</span></button>
    </div>${expanded ? children.map(child => renderNodeTree(child, depth + 1)).join('') : ''}`;
  }

  function selectedNode() {
    return walkNodes(state.inspection?.spine?.root).find(({node}) => node.id === state.selectedNodeId)?.node || null;
  }

  function renderSpine() {
    const gate = inspectionGate();
    if (gate) return gate;
    const node = selectedNode();
    const sourcePath = state.drafts['source-path'] ?? node?.source?.script ?? 'scripts/';
    const cadTools = state.cadTools;
    return `
      ${pageHeader('Spine', 'Select a recursive node, inspect its declared contract, apply a JSON merge patch, or edit project-owned source with hash checks.', `<button type="button" class="werk-btn" data-action="inspect">${icon('refresh-cw')}Reinspect</button>`)}
      <div class="split-view">
        <section class="card"><div class="card-heading"><div><h3>Recursive tree</h3><p>${walkNodes(state.inspection.spine?.root).length} nodes</p></div></div><div class="tree">${renderNodeTree(state.inspection.spine?.root)}</div></section>
        <div class="stack">
          <section class="card">
            ${node ? `<div class="card-heading"><div><h3 class="mono">${esc(node.id)}</h3><p>${esc(node.description || 'No node description')}</p></div><div class="inline-actions">${statusBadge(node.kind)}${statusBadge(node.verification?.status || 'unverified')}</div></div>
            <dl class="detail-list"><dt>Kind</dt><dd>${esc(node.kind)}</dd><dt>Active variant</dt><dd>${esc(node.active_variant || '—')}</dd><dt>Children</dt><dd>${asArray(node.children).length}</dd></dl>
            <div class="section-heading"><h3>Parameters</h3></div>${rawDetails(node.parameters || {}, 'Parameter JSON', true)}
            <div class="section-heading"><h3>Source</h3></div>${node.source ? rawDetails(node.source, 'Generative source', true) : '<div class="empty-inline">No generative source declared on this node.</div>'}
            <div class="section-heading"><h3>Requirements</h3></div>${renderNodeRequirements(node)}` : '<div class="empty-inline">Select a node to see its details.</div>'}
          </section>
          <section class="card">
            <div class="card-heading"><div><h3>Node patch</h3><p>Saved as exact {project_path, node_id, patch}; null values follow JSON merge-patch semantics.</p></div>${icon('file-pen-line')}</div>
            <form id="node-patch-form" class="stack-sm">
              <label class="field"><span>JSON merge patch for ${esc(node?.id || 'selected node')}</span><textarea id="node-patch" class="werk-textarea code-editor" spellcheck="false" required>{}</textarea></label>
              <div class="form-actions"><button type="submit" class="werk-btn werk-btn-primary" ${node ? '' : 'disabled'}>${icon('save')}Save node patch</button></div>
            </form>
          </section>
        </div>
      </div>
      <section class="card" style="margin-top:14px">
        <div class="card-heading"><div><h3>Project source editor</h3><p>Read through file.read, then write through eng_write_source with the expected SHA-256. New files can be written without a hash.</p></div>${icon('file-code-2')}</div>
        ${state.sourceError ? notice('error', 'Source read failed', state.sourceError, 'circle-alert') : ''}
        <form id="source-form" class="stack-sm">
          <div class="form-grid">
            <label class="field span-2"><span>Project-relative Python source path</span><input id="source-path" class="werk-input mono" value="${esc(sourcePath)}" placeholder="scripts/build_part.py" required /></label>
          </div>
          <div class="inline-actions"><button type="button" class="werk-btn" data-action="load-source" ${state.sourceLoading ? 'disabled' : ''}>${state.sourceLoading ? '<span class="spinner"></span>' : icon('folder-open')}Read source</button>${state.source ? `<span class="small muted mono break-all">SHA-256 ${esc(state.source.sha256)} · ${formatBytes(state.source.size)}</span>` : '<span class="small muted">Read a file before editing it, or enter a new scripts/ path.</span>'}</div>
          <label class="field"><span>UTF-8 source content</span><textarea id="source-content" class="werk-textarea code-editor tall" spellcheck="false" placeholder="Read an existing source file or write a new project-owned script.">${esc(state.source?.text || '')}</textarea></label>
          <div class="form-actions"><button type="submit" class="werk-btn werk-btn-primary">${icon('save')}Write source with confirmation</button></div>
        </form>
      </section>
      <section class="card" style="margin-top:14px">
        <div class="card-heading"><div><h3>Direct CAD tools</h3><p>Tools are scoped to this project. Calls are write-capable and require native Werk confirmation.</p></div><button type="button" class="werk-btn" data-action="list-cad">${icon('refresh-cw')}List CAD tools</button></div>
        ${cadTools === null ? '<div class="empty-inline">CAD tools have not been listed. Availability is unknown until the project-scoped session responds.</div>' : renderCadTools(cadTools)}
        <form id="cad-call-form" class="stack-sm" style="margin-top:14px">
          <div class="form-grid">
            <label class="field"><span>Tool name</span><input id="cad-tool-name" class="werk-input mono" list="cad-tool-options" placeholder="tool_name" required /><datalist id="cad-tool-options">${asArray(cadTools?.tools || cadTools).map(tool => `<option value="${esc(tool.name || tool.tool_name || tool)}"></option>`).join('')}</datalist></label>
            <label class="field span-2"><span>JSON arguments</span><textarea id="cad-arguments" class="werk-textarea code-editor" spellcheck="false">{}</textarea></label>
          </div>
          <div class="form-actions"><button type="submit" class="werk-btn werk-btn-primary">${icon('terminal')}Call CAD tool</button></div>
        </form>
        ${resultBlock(['eng_cad_mcp_list_tools', 'eng_cad_mcp_call_tool', 'eng_update_node', 'eng_write_source'], 'Latest spine / CAD result')}
      </section>`;
  }

  function renderNodeRequirements(node: any): string {
    const requirements = asArray(node.requirements);
    if (!requirements.length) return '<div class="empty-inline">No requirements declared on this node.</div>';
    return `<div class="stack-sm">${requirements.map(requirement => `<div class="list-row"><div class="list-row-main"><div class="list-row-title mono">${esc(requirement.id)}</div><div class="small muted">${esc(requirement.description)}</div><div class="small muted">${esc(requirement.adapter || 'geometry_check')} · ${esc(requirement.metric || 'manual verification')} · target ${esc(quantity(requirement.target))}</div></div>${statusBadge(requirement.verification?.status || 'unverified')}</div>`).join('')}</div>`;
  }

  function renderCadTools(tools: any): string {
    const list = asArray(tools?.tools || tools);
    if (!list.length) return '<div class="empty-inline">The CAD session returned no tools. This does not prove that CAD is unavailable; check the bridge and session error.</div>';
    return `<div class="table-wrap"><table><thead><tr><th>Tool</th><th>Description / schema</th></tr></thead><tbody>${list.map(tool => `<tr><td class="mono">${esc(tool.name || tool.tool_name || tool)}</td><td><div>${esc(tool.description || 'No description supplied')}</div>${tool.inputSchema || tool.input_schema ? rawDetails(tool.inputSchema || tool.input_schema, 'Input schema') : ''}</td></tr>`).join('')}</tbody></table></div>`;
  }

  function requirementResultFor(requirement: any, nodeId: string): any {
    const results = asArray(state.selectedRun?.requirement_results);
    return results.find(result => result.requirement_id === requirement.id && (!result.node_id || result.node_id === nodeId));
  }

  function renderRequirements() {
    const gate = inspectionGate();
    if (gate) return gate;
    const rows = flattenRequirements();
    const runs = asArray(state.inspection.runs);
    const runOptions = runs.map(run => `<option value="${esc(run.run_id)}" ${run.run_id === state.selectedRunId ? 'selected' : ''}>${esc(run.run_id)} · ${esc(run.adapter || run.run_type)}</option>`).join('');
    const counts = rows.reduce<Record<string, number>>((accumulator, {requirement}) => {
      const status = requirement.verification?.status || 'unverified';
      accumulator[status] = (accumulator[status] || 0) + 1;
      return accumulator;
    }, {});
    return `
      ${pageHeader('Requirements', 'Recursive declarations with their own node IDs, targets, verification provenance, and optional selected-run results.', `<button type="button" class="werk-btn" data-action="inspect">${icon('refresh-cw')}Refresh</button>`)}
      <div class="inline-actions" style="margin-bottom:14px">${['unverified', 'pass', 'fail', 'stale', 'error'].map(status => `<span class="inline-actions">${statusBadge(status)}<strong>${counts[status] || 0}</strong></span>`).join('')}</div>
      <section class="card" style="margin-bottom:14px">
        <div class="form-grid">
          <label class="field"><span>Selected run for result overlay</span><select id="requirements-run-select" class="werk-select" data-action="select-requirements-run"><option value="">Declared verification only</option>${runOptions}</select></label>
          <div class="help-text">Changing the run reads its immutable run.json. Declared verification and run results are shown separately; neither is inferred from job completion.</div>
        </div>
        ${state.runLoading ? '<div class="inline-actions small muted" style="margin-top:10px"><span class="spinner"></span>Loading selected run…</div>' : ''}
        ${state.runError ? notice('error', 'Run could not be loaded', state.runError, 'circle-alert') : ''}
      </section>
      ${rows.length ? `<section class="card"><div class="table-wrap"><table><thead><tr><th>Node / requirement</th><th>Target</th><th>Adapter / metric</th><th>Declared</th><th>Selected run</th><th>Evidence</th></tr></thead><tbody>${rows.map(({node, requirement}) => {
        const result = requirementResultFor(requirement, node.id);
        const verification = requirement.verification || {};
        return `<tr><td><div class="mono break-all">${esc(node.id)} / ${esc(requirement.id)}</div><div class="small muted">${esc(requirement.description)}</div>${result?.message ? `<div class="small break-all">${esc(result.message)}</div>` : ''}${result?.actual !== undefined ? `<div class="small muted">Actual: ${esc(quantity(result.actual))}</div>` : ''}</td><td>${esc(quantity(requirement.target))}${requirement.tolerance ? `<div class="small muted">± ${esc(quantity(requirement.tolerance))}</div>` : ''}<div class="small muted">${esc(requirement.operator || '==')}</div></td><td><div class="mono break-all">${esc(requirement.adapter || 'geometry_check')}</div><div class="small muted break-all">${esc(requirement.metric || 'manual')}</div></td><td>${statusBadge(verification.status || 'unverified')}<div class="small muted">${esc(verification.last_run_id || '')}</div></td><td>${result ? statusBadge(result.status || 'error') : '<span class="subtle">Not in selected run</span>'}</td><td class="small break-all">${esc([...asArray(verification.evidence), ...asArray(result?.evidence)].join(', ') || '—')}</td></tr>`;
      }).join('')}</tbody></table></div></section>` : emptyState('list-checks', 'No requirements declared', 'Add requirements to nodes in spine.yaml. They will remain unverified until evidence is attached.')}
      ${state.selectedRun ? `<div style="margin-top:14px">${rawDetails(state.selectedRun.requirement_results || [], 'Selected-run requirement results', true)}</div>` : ''}`;
  }

  function renderRuns() {
    const gate = inspectionGate();
    if (gate) return gate;
    const runs = asArray(state.inspection.runs);
    const run = state.selectedRun;
    return `
      ${pageHeader('Runs', 'Immutable build, solver, measurement, and hardware provenance. Failed and stale runs remain visible.', `<button type="button" class="werk-btn" data-action="inspect">${icon('refresh-cw')}Refresh runs</button>`)}
      ${runs.length ? `<div class="split-view wide-left"><section class="card"><div class="card-heading"><div><h3>Run history</h3><p>${runs.length} records</p></div></div><div class="stack-sm">${runs.map(summary => `<button type="button" class="job-card clickable-row ${summary.run_id === state.selectedRunId ? 'selected' : ''}" data-action="select-run" data-run-id="${esc(summary.run_id)}" style="text-align:left;width:100%"><div class="job-heading"><span class="job-title break-all">${esc(summary.run_id)}</span><span class="spinner" ${summary.run_id === state.selectedRunId && state.runLoading ? '' : 'hidden'}></span></div><div class="small muted">${esc(summary.adapter || summary.run_type || 'unknown')} · ${esc(formatDate(summary.created_at))}</div><div class="inline-actions" style="margin-top:8px">${runBadges(summary)}</div>${summary.error ? `<div class="small break-all" style="margin-top:6px">${esc(summary.error)}</div>` : ''}</button>`).join('')}</div></section><section class="card">${renderRunDetail(run)}</section></div>` : emptyState('history', 'No runs recorded', 'Build or run an adapter to create immutable provenance. No verification is implied.')}`;
  }

  function renderRunDetail(run: any): string {
    if (state.runLoading && !run) return loadingState('Reading immutable run…');
    if (state.runError && !run) return errorState(state.runError, 'retry-run');
    if (!run) return emptyState('file-search', 'Select a run', 'Choose a run from the history to read its hashes, command, metrics, artifacts, and requirement results.');
    const metrics = asObject(run.metrics);
    const results = asArray(run.requirement_results);
    return `<div class="stack">
      <div class="card-heading"><div><h3 class="mono break-all">${esc(run.run_id)}</h3><p>${esc(run.adapter)} · ${esc(run.run_type)}</p></div><div class="inline-actions">${runBadges(run)}</div></div>
      ${run.error ? notice('error', 'Run error', run.error, 'circle-alert') : ''}
      ${run.stale ? notice('warning', 'Stale evidence', 'The current spine or a declared generative source hash differs from this run. Do not treat it as current verification.', 'clock-alert') : ''}
      <dl class="detail-list"><dt>Created</dt><dd>${esc(formatDate(run.created_at))}</dd><dt>Finished</dt><dd>${esc(formatDate(run.finished_at))}</dd><dt>Spine SHA-256</dt><dd class="mono break-all">${esc(run.spine_sha256 || '—')}</dd><dt>Workshop SHA-256</dt><dd class="mono break-all">${esc(run.workshop_sha256 || '—')}</dd></dl>
      <div><h4>Command</h4><pre class="compact">${esc(asArray(run.command).join(' ') || 'No command recorded')}</pre></div>
      <div><h4>Source hashes</h4>${rawDetails(run.source_hashes || {}, 'Source hash JSON')}</div>
      <div><h4>Metrics</h4>${Object.keys(metrics).length ? `<div class="table-wrap"><table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody>${Object.entries(metrics).map(([name, value]) => `<tr><td class="mono break-all">${esc(name)}</td><td>${esc(quantity(value))}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-inline">No metrics recorded.</div>'}</div>
      <div class="grid-2"><div><h4>Inputs</h4>${renderArtifactRows(asArray(run.inputs), 'input')}</div><div><h4>Outputs</h4>${renderArtifactRows(asArray(run.outputs), 'output')}</div></div>
      <div><h4>Requirement results</h4>${results.length ? `<div class="table-wrap"><table><thead><tr><th>Node / requirement</th><th>Status</th><th>Actual / target</th><th>Message</th></tr></thead><tbody>${results.map(result => `<tr><td class="mono break-all">${esc(result.node_id)} / ${esc(result.requirement_id)}</td><td>${statusBadge(result.status)}</td><td>${esc(quantity(result.actual))} / ${esc(quantity(result.target))}</td><td>${esc(result.message)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-inline">No requirement results in this run.</div>'}</div>
      ${rawDetails(run, 'Raw run.json', false)}
    </div>`;
  }

  function normalizeArtifact(artifact: any): Record<string, any> {
    if (typeof artifact === 'string') return {path: artifact, sha256: '', media_type: '', role: ''};
    return {...artifact, path: artifact.path || artifact.artifact_path || ''};
  }

  function renderArtifactRows(artifacts: any, role = ''): string {
    const rows = asArray(artifacts).map(normalizeArtifact).filter(artifact => artifact.path);
    if (!rows.length) return '<div class="empty-inline">No artifact paths recorded.</div>';
    const is3dExt = (p: string) => ['sc', 'gltf', 'glb', 'step', 'stp'].includes(extension(p));
    return `<div class="artifact-list">${rows.map(artifact => `<div class="artifact-row">${icon(is3dExt(artifact.path) ? 'box' : 'file')}<span class="artifact-path" title="${esc(artifact.path)}">${esc(artifact.path)}</span><div class="artifact-actions">${is3dExt(artifact.path) ? `<button type="button" class="werk-btn werk-btn-ghost" data-action="open-viewer-artifact" data-path="${esc(artifact.path)}" title="Open in 3D Build viewer">${icon('box')}3D Build</button>` : ''}<button type="button" class="werk-btn werk-btn-ghost" data-action="preview-artifact" data-path="${esc(artifact.path)}" data-sha="${esc(artifact.sha256 || '')}" data-media="${esc(artifact.media_type || '')}">Preview</button><button type="button" class="werk-btn werk-btn-ghost" data-action="download-artifact" data-path="${esc(artifact.path)}" data-sha="${esc(artifact.sha256 || '')}" data-media="${esc(artifact.media_type || '')}" aria-label="Download ${esc(baseName(artifact.path))}">${icon('download')}</button></div></div>`).join('')}</div>`;
  }

  function renderArtifacts() {
    const gate = inspectionGate();
    if (gate) return gate;
    const runArtifacts = [...asArray(state.selectedRun?.inputs), ...asArray(state.selectedRun?.outputs)];
    const latest = asArray(state.inspection.artifacts);
    const artifact = state.selectedArtifact;
    const runPicker = `<select id="artifact-run-select" class="werk-select" data-action="select-artifact-run"><option value="">Latest inspection artifacts</option>${asArray(state.inspection.runs).map(run => `<option value="${esc(run.run_id)}" ${run.run_id === state.selectedRunId ? 'selected' : ''}>${esc(run.run_id)}</option>`).join('')}</select>`;
    return `
      ${pageHeader('Artifacts', 'Read project-relative files with expected hashes where available. Preview local content or download a data URL; no external asset requests are made.', runPicker)}
      <div class="split-view wide-left">
        <div class="stack">
          <section class="card"><div class="card-heading"><div><h3>Selected-run inputs / outputs</h3><p>${esc(state.selectedRunId || 'Select a run to load its artifact manifest')}</p></div><button type="button" class="werk-btn werk-btn-ghost" data-action="retry-run">${icon('refresh-cw')}Read run</button></div>${state.selectedRun ? renderArtifactRows(runArtifacts) : '<div class="empty-inline">No selected-run manifest loaded.</div>'}</section>
          <section class="card"><div class="card-heading"><div><h3>Inspection artifacts</h3><p>Files under artifacts/latest</p></div></div>${renderArtifactRows(latest, 'latest')}</section>
        </div>
        <section class="card artifact-preview">${renderArtifactPreview(artifact)}</section>
      </div>`;
  }

  function renderArtifactPreview(artifact: any): string {
    if (!artifact) return emptyState('package-open', 'Select an artifact', 'Preview text and images, inspect embedded glTF/GLB, or download the original bytes.');
    if (artifact.loading) return loadingState(`Reading ${baseName(artifact.path)}…`);
    if (artifact.error) return `<div class="stack">${errorState(artifact.error, 'retry-artifact')}<button type="button" class="werk-btn" data-action="download-artifact" data-path="${esc(artifact.path)}" data-sha="${esc(artifact.sha256 || '')}" data-media="${esc(artifact.mediaType || '')}">${icon('download')}Download instead</button></div>`;
    const heading = `<div class="card-heading"><div><h3 class="break-all">${esc(baseName(artifact.path))}</h3><p class="mono break-all">${esc(artifact.path)}</p></div><button type="button" class="werk-btn" data-action="download-artifact" data-path="${esc(artifact.path)}" data-sha="${esc(artifact.sha256 || '')}" data-media="${esc(artifact.mediaType || '')}">${icon('download')}Download</button></div><dl class="detail-list" style="margin-bottom:12px"><dt>Media type</dt><dd>${esc(artifact.mediaType || 'unknown')}</dd><dt>Size</dt><dd>${formatBytes(artifact.size)}</dd><dt>SHA-256</dt><dd class="mono break-all">${esc(artifact.sha256 || '—')}</dd></dl>`;
    if (artifact.externalResources?.length || artifact.unsupportedExtension) {
      return `${heading}${notice('warning', 'Interactive 3D preview unavailable', `${artifact.unsupportedExtension || ''} External glTF resources and external decoders are unsupported in this sandbox. Download the artifact or provide a self-contained GLB with embedded buffers and images.`, 'package-x')}<pre class="compact">${esc((artifact.externalResources || []).join('\n'))}</pre>`;
    }
    if (artifact.kind === 'image') return `${heading}<img id="artifact-image" class="artifact-image" alt="${esc(baseName(artifact.path))}" />`;
    if (artifact.kind === '3d') return `${heading}${notice('info', 'Embedded glTF / GLB preview', 'Drag to orbit, scroll to zoom, and right-drag to pan. External resources are not loaded.', 'box')}<div id="artifact-viewer" class="viewer-container"></div>`;
    if (artifact.kind === 'text') return `${heading}<pre class="raw-json" style="max-height:560px">${esc((artifact.text || '').slice(0, 200000))}${(artifact.text || '').length > 200000 ? '\n\nPreview truncated at 200,000 characters. Download for the complete file.' : ''}</pre>`;
    return `${heading}${notice('info', 'Download-only artifact', 'This media type has no safe inline preview here. STEP and USDA can be inspected as text when returned as text; binary USD and other formats can be downloaded.', 'file-down')}<button type="button" class="werk-btn werk-btn-primary" data-action="download-artifact" data-path="${esc(artifact.path)}" data-sha="${esc(artifact.sha256 || '')}" data-media="${esc(artifact.mediaType || '')}">${icon('download')}Download ${esc(baseName(artifact.path))}</button>`;
  }

  function adapterName(adapter: any): string {
    return typeof adapter === 'string' ? adapter : adapter.adapter || adapter.name || adapter.id || 'unknown';
  }

  function renderAdapters() {
    if (!state.selectedProject) return projectEmpty();
    const listed = state.adapters === null ? [] : asArray(state.adapters?.adapters || state.adapters);
    const probes = state.adapterProbes === null ? [] : asArray(state.adapterProbes?.adapters || state.adapterProbes);
    const probeMap = new Map(probes.map(probe => [adapterName(probe), probe]));
    const names = [...new Set([...listed.map(adapterName), ...probes.map(adapterName)])].sort();
    const actions = `<button type="button" class="werk-btn" data-action="list-adapters">${icon('refresh-cw')}Refresh list</button><button type="button" class="werk-btn werk-btn-primary" data-action="probe-adapters">${icon('radar')}Probe adapters</button>`;
    return `
      ${pageHeader('Adapters', 'Registry membership, probed availability, backend details, and generic solver execution.', actions)}
      ${notice('warning', 'Probing does not prove production readiness', 'Availability only reports the selected backend probe. Validate external solvers with known-answer tests and run evidence. Rust boundary facades and unprobed capabilities must not be described as implemented.', 'triangle-alert')}
      <section class="card">
        <div class="inline-actions" style="margin-bottom:12px"><label class="field"><span>Probe backend</span><select id="probe-backend" class="werk-select"><option value="auto">auto</option><option value="native">native</option><option value="docker">docker</option></select></label><span class="small muted">${state.adapterProbes === null ? 'Capabilities are not probed.' : 'Showing latest probe results.'}</span></div>
        ${state.adapters === null && state.adapterProbes === null ? loadingState('Loading adapter registry…') : names.length ? `<div class="table-wrap"><table><thead><tr><th>Adapter</th><th>Availability</th><th>Backend / version</th><th>Reason</th><th>Install hint / dependency</th></tr></thead><tbody>${names.map(name => {
          const probe = probeMap.get(name);
          const available = probe ? Boolean(probe.available) : null;
          return `<tr><td><span class="mono">${esc(name)}</span><div class="small muted">${esc(probe?.domain || '')}</div></td><td>${probe ? statusBadge(available ? 'available' : 'unavailable') : statusBadge('not-probed', 'Not probed')}</td><td>${esc(probe?.backend || '—')}<div class="small muted">${esc(probe?.version || '')}</div></td><td class="break-all">${esc(probe?.unavailable_reason || (probe ? 'No unavailable reason reported.' : 'Run a probe for this backend; registration alone says nothing about availability.'))}</td><td class="break-all"><div>${esc(probe?.binary_or_package || '')}</div><div class="small muted">${esc(probe?.install_hint || '')}</div></td></tr>`;
        }).join('')}</tbody></table></div>` : '<div class="empty-inline">No adapters returned. Check the selected project and local bridge.</div>'}
      </section>
      <section class="card" style="margin-top:14px">
        <div class="card-heading"><div><h3>Generic adapter run</h3><p>Runs through eng_run with immutable provenance and requirement routing.</p></div>${icon('play')}</div>
        <form id="adapter-run-form" class="stack-sm">
          <div class="form-grid">
            <label class="field"><span>Adapter</span><input id="run-adapter" class="werk-input mono" list="adapter-options" value="geometry_check" required /><datalist id="adapter-options">${names.map(name => `<option value="${esc(name)}"></option>`).join('')}</datalist></label>
            <label class="field"><span>Backend</span><select id="run-backend" class="werk-select"><option value="auto">auto</option><option value="native">native</option><option value="docker">docker</option></select></label>
            <label class="field span-2"><span>Optional workshop path</span><input id="run-workshop-path" class="werk-input mono" list="workshop-path-options" placeholder="Leave empty unless the adapter requires a workshop" /></label>
            <label class="field span-2"><span>Parameters JSON</span><textarea id="run-parameters" class="werk-textarea code-editor" spellcheck="false">{}</textarea></label>
            <label class="checkbox-field span-2"><input id="run-force-build" type="checkbox" />Force build before running</label>
          </div>
          <div class="form-actions"><button type="submit" class="werk-btn werk-btn-primary">${icon('play')}Start adapter job</button></div>
        </form>
      </section>
      <div style="margin-top:14px">${resultBlock(['eng_list_adapters', 'eng_probe_adapters', 'eng_run'], 'Latest adapter result')}</div>
      ${workshopDatalist()}`;
  }

  function workshopDatalist() {
    return `<datalist id="workshop-path-options">${state.workshops.map(path => `<option value="${esc(path)}"></option>`).join('')}</datalist>`;
  }

  function currentWorkshopPath() {
    return $('workshop-path')?.value.trim() || $('hardware-workshop-path')?.value.trim() || state.workshopPath || state.workshops[0] || '';
  }

  function renderWorkshop() {
    if (!state.selectedProject) return projectEmpty();
    const path = state.drafts['workshop-path'] ?? state.workshopPath ?? state.workshops[0] ?? '';
    return `
      ${pageHeader('Workshop', 'Validate portable capability profiles, evaluate fabrication and verification plans, and ingest Tier B measurement travelers.', `<button type="button" class="werk-btn" data-action="refresh-all">${icon('refresh-cw')}Refresh workshops</button>`)}
      ${notice('info', 'Portable profiles are separate from product spines', 'Equipment and vendors are described by numeric capabilities. Evaluation does not reserve machines, contact vendors, or actuate hardware.', 'factory')}
      <section class="card">
        <div class="form-grid">
          <label class="field span-2"><span>Workshop YAML path</span><input id="workshop-path" class="werk-input mono" list="workshop-path-options" value="${esc(path)}" placeholder="/absolute/path/to/workshop.yaml" required /></label>
          <label class="field"><span>Optional traveler node IDs</span><input id="traveler-node-ids" class="werk-input mono" placeholder="node_a, node_b" /></label>
          <label class="checkbox-field"><input id="workshop-build" type="checkbox" />Build before workshop evaluation</label>
        </div>
        <div class="form-actions"><button type="button" class="werk-btn" data-action="workshop-validate">${icon('list-checks')}Validate workshop</button><button type="button" class="werk-btn werk-btn-primary" data-action="workshop-evaluate">${icon('calculator')}Evaluate workshop</button><button type="button" class="werk-btn" data-action="workshop-traveler">${icon('clipboard-list')}Generate traveler</button></div>
      </section>
      <section class="card" style="margin-top:14px">
        <div class="card-heading"><div><h3>Ingest traveler readings</h3><p>Readings require valid step_id values. Ingestion can update node and requirement verification provenance in spine.yaml.</p></div>${icon('ruler')}</div>
        <form id="traveler-readings-form" class="stack-sm">
          <div class="form-grid">
            <label class="field"><span>Traveler ID / run ID</span><input id="traveler-id" class="werk-input mono" placeholder="traveler run id" required /></label>
            <label class="checkbox-field"><input id="traveler-update-spine" type="checkbox" checked />Update spine verification</label>
            <label class="field span-2"><span>Readings JSON array</span><textarea id="traveler-readings" class="werk-textarea code-editor tall" spellcheck="false">${esc(json([{step_id: 'replace-with-step-id', value: {value: 0, unit: 'mm'}, passed_manual_check: null, skipped: false, notes: ''}]) )}</textarea></label>
          </div>
          <div class="help-text">Quantity shape: {"value": 12.4, "unit": "mm"}. Use passed_manual_check for manual steps, or skipped with notes. measured_at is optional.</div>
          <div class="form-actions"><button type="submit" class="werk-btn werk-btn-primary">${icon('clipboard-check')}Ingest readings with confirmation</button></div>
        </form>
      </section>
      <div style="margin-top:14px">${resultBlock(['eng_validate_workshop', 'eng_evaluate_workshop', 'eng_generate_traveler', 'eng_ingest_traveler_readings'], 'Latest workshop result')}</div>
      ${workshopDatalist()}`;
  }

  const LIBRARY_TEMPLATES = {
    materials: {
      local: {label: 'Local repo catalog (offline)', value: {catalog: 'repo', source: 'local', fields: ['material_id', 'formula_pretty', 'density', 'bulk_modulus'], timeout_seconds: 20}},
      cache: {label: 'Permanent MP cache (offline)', value: {catalog: 'repo', source: 'materials_project_cache', fields: ['material_id', 'formula_pretty', 'density', 'bulk_modulus'], timeout_seconds: 20}},
      live: {label: 'Explicit live Materials Project lookup', value: {catalog: 'repo', source: 'materials_project', fields: ['material_id', 'formula_pretty', 'density', 'bulk_modulus', 'shear_modulus'], timeout_seconds: 20}},
      auto: {label: 'Auto: catalog, cache, then live', value: {catalog: 'repo', source: 'auto', fields: ['material_id', 'formula_pretty', 'density', 'bulk_modulus'], timeout_seconds: 20}},
    },
    standard_parts: {
      search_public: {label: 'Search public FreeCAD library', value: {action: 'search', provider: 'freecad_library', query: 'bearing', limit: 10, format: 'step', parts_dir: 'parts'}},
      search_local: {label: 'Search project local cache (offline)', value: {action: 'search', provider: 'local_cache', query: 'bearing', limit: 10, format: 'step', parts_dir: 'parts'}},
      import: {label: 'Import a specific part', value: {action: 'import', provider: 'freecad_library', part_id: 'REPLACE_WITH_PART_ID', format: 'step', parts_dir: 'parts', generate_loader: false, refresh: false}},
      resolve: {label: 'Resolve spine parts offline', value: {action: 'resolve', provider: 'auto', format: 'step', parts_dir: 'parts', allow_network: false, refresh: false}},
    },
  };

  function libraryCard(adapter: string, title: string, description: string, note: string): string {
    const templates = (LIBRARY_TEMPLATES as Record<string, Record<string, {label: string; value: any}>>)[adapter];
    const firstKey = Object.keys(templates)[0];
    const templateValue = state.drafts[`${adapter}-parameters`] || json(templates[firstKey].value);
    return `<section class="card stack-sm">
      <div class="card-heading"><div><h3>${esc(title)}</h3><p>${esc(description)}</p></div>${statusBadge('not-probed', 'Run to check')}</div>
      ${notice('info', 'Credentials stay out of the UI', note, 'key-round')}
      <form id="${esc(adapter)}-form" class="stack-sm" data-library-adapter="${esc(adapter)}">
        <label class="field"><span>Template</span><select id="${esc(adapter)}-template" class="werk-select" data-library-template="${esc(adapter)}">${Object.entries(templates).map(([key, template]) => `<option value="${esc(key)}">${esc(template.label)}</option>`).join('')}</select></label>
        <label class="field"><span>eng_run parameters JSON</span><textarea id="${esc(adapter)}-parameters" class="werk-textarea code-editor tall" spellcheck="false">${esc(templateValue)}</textarea></label>
        <div class="form-actions"><button type="submit" class="werk-btn werk-btn-primary">${icon('play')}Run ${esc(adapter)}</button></div>
      </form>
    </section>`;
  }

  function renderLibrary() {
    if (!state.selectedProject) return projectEmpty();
    return `
      ${pageHeader('Library', 'Project-scoped material lookups and standard-part search, import, or offline resolution using validated parameter shapes.')}
      ${notice('warning', 'Reference data is not a design allowable', 'Review sources, property notes, licenses, and manufacturer caveats. Live lookup and import may use the network only when explicitly requested. Never paste API keys, tokens, or cookies into parameters.', 'library-big')}
      <div class="grid-2">
        ${libraryCard('materials', 'Materials', 'Looks up materials assigned to node parameters.material; the adapter has no separate action field.', 'Local and cache sources are offline. Live Materials Project access uses MATERIALS_PROJECT_API_KEY from the host environment, never run parameters.')}
        ${libraryCard('standard_parts', 'Standard parts', 'Actions: search, import, resolve. Formats: step, iges, stl, obj, gltf, glb, zip.', 'Providers use host-configured credentials when present. provider=local_cache and resolve with allow_network=false work offline; public FreeCAD library needs no login.')}
      </div>
      <div style="margin-top:14px">${resultBlock(['eng_run'], 'Latest library run')}</div>`;
  }

  function renderHardware() {
    if (!state.selectedProject) return projectEmpty();
    const drivers = state.hardwareDrivers === null ? [] : asArray(state.hardwareDrivers?.drivers || state.hardwareDrivers);
    const path = state.drafts['hardware-workshop-path'] ?? state.workshopPath ?? state.workshops[0] ?? '';
    return `
      ${pageHeader('Hardware', 'Registered Tier A drivers and explicitly approved equipment operations.', `<button type="button" class="werk-btn" data-action="list-hardware">${icon('refresh-cw')}Refresh drivers</button>`)}
      ${notice('error', 'Tier A actuation can energize, heat, move, or start equipment', 'Every actuating operation must declare actuates_hardware, requires_human_approval, and explicit safety_limits. Drivers fail closed unless limits pass and explicit human approval is provided. This form sends actor and reason to engineering.start, never an approval parameter; Werk confirmation is required.', 'shield-alert')}
      <section class="card">
        <div class="card-heading"><div><h3>Driver registry</h3><p>Registration is not evidence that a device is connected or safe to operate.</p></div></div>
        ${state.hardwareDrivers === null ? loadingState('Loading hardware drivers…') : drivers.length ? `<div class="table-wrap"><table><thead><tr><th>Driver</th><th>Details</th></tr></thead><tbody>${drivers.map(driver => `<tr><td class="mono">${esc(driver.name || driver.id || driver.driver || driver)}</td><td>${rawDetails(driver, 'Driver capabilities and operations')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty-inline">No hardware drivers returned. No device availability is implied.</div>'}
      </section>
      <section class="card" style="margin-top:14px">
        <div class="card-heading"><div><h3>Execute equipment operation</h3><p>Read-back and actuation both create an auditable run. Actuation additionally requires safety and human approval.</p></div>${icon('cpu')}</div>
        <form id="hardware-form" class="stack-sm">
          <div class="form-grid">
            <label class="field span-2"><span>Workshop YAML path</span><input id="hardware-workshop-path" class="werk-input mono" list="workshop-path-options" value="${esc(path)}" required /></label>
            <label class="field"><span>Equipment ID</span><input id="hardware-equipment-id" class="werk-input mono" placeholder="instrument or equipment id" required /></label>
            <label class="field"><span>Operation</span><input id="hardware-operation" class="werk-input mono" placeholder="read_measurement" required /></label>
            <label class="field span-2"><span>Parameters JSON</span><textarea id="hardware-parameters" class="werk-textarea code-editor" spellcheck="false">{}</textarea></label>
            <label class="field"><span>Approver actor</span><input id="hardware-actor" class="werk-input" autocomplete="off" placeholder="Your name or operator ID" required /></label>
            <label class="field"><span>Reason</span><input id="hardware-reason" class="werk-input" autocomplete="off" placeholder="Why this operation is needed" required /></label>
          </div>
          <div class="form-actions"><button type="submit" class="werk-btn werk-btn-danger">${icon('shield-alert')}Request hardware execution</button></div>
        </form>
      </section>
      <div style="margin-top:14px">${resultBlock(['eng_list_hardware_drivers', 'eng_execute_hardware'], 'Latest hardware result')}</div>
      ${workshopDatalist()}`;
  }

  function renderSettings() {
    const setup = state.setup;
    if (!setup) {
      return `${pageHeader('Settings & Setup', 'Configure the bundled eng-bench backend, install JS/Python dependencies, and install engineering adapters.', `<button type="button" class="werk-btn" data-action="setup-refresh">${icon('refresh-cw')}Check status</button>`)}${loadingState('Checking backend and adapter environment…')}`;
    }
    const task = setup.activeTask;
    const isRunning = task?.status === 'running';
    const checkRow = (label: string, ok: boolean, detail: string, optional = false): string => `
      <div class="setup-check-row">
        <div class="setup-check-top">
          <span class="setup-check-label">${esc(label)}</span>
          ${statusBadge(ok ? 'verified' : optional ? 'unverified' : 'failed', ok ? 'Ready' : optional ? 'Optional' : 'Missing')}
        </div>
        ${detail ? `<span class="setup-check-detail mono">${esc(detail)}</span>` : ''}
      </div>`;
    const tools = setup.tools || {};
    const bridgeReady = setup.sidecar?.status === 'ready';
    const headerActions = `
      <button type="button" class="werk-btn" data-action="setup-refresh" ${state.setupLoading ? 'disabled' : ''}>${icon('refresh-cw')}Recheck</button>
      <button type="button" class="werk-btn" data-action="setup-restart-bridge" ${isRunning ? 'disabled' : ''}>${icon('rotate-cw')}Restart bridge</button>
      <button type="button" class="werk-btn werk-btn-primary" data-action="setup-run" data-setup-action="full_setup" ${isRunning ? 'disabled' : ''}>${icon('rocket')}Run Full Setup</button>`;

    return `
      ${pageHeader('Settings & Setup', 'Set up the bundled eng-bench backend and install pinned engineering adapters directly from n8n Werk.', headerActions)}
      ${!setup.ready ? notice('warning', 'Backend setup incomplete', setup.sidecar?.error || 'Install backend dependencies below and restart the bridge to enable engineering runs and verification.', 'wrench') : notice('info', 'Engineering backend ready', 'The local loopback bridge is connected and ready for projects, builds, and adapter runs.', 'check-circle-2')}
      <div class="setup-grid">
        <section class="card">
          <div class="card-heading">
            <div>
              <h3>Environment & prerequisites</h3>
              <p>Checked live against ${esc(setup.backendPath)}</p>
            </div>
            ${statusBadge(setup.ready ? 'verified' : 'unverified', setup.ready ? 'Ready' : 'Needs setup')}
          </div>
          <div class="setup-checks">
            ${checkRow('Backend source', setup.backendDirExists && setup.hostSourceExists, setup.usingBundled ? 'Bundled backend/' : setup.backendPath)}
            ${checkRow('Loopback bridge', bridgeReady, bridgeReady ? 'Connected' : setup.sidecar?.error || setup.sidecar?.status || 'Not running')}
            ${checkRow('JS sidecar deps (tsx)', setup.jsDepsReady, setup.jsDepsReady ? 'node_modules/tsx present' : 'Run pnpm install')}
            ${checkRow('Python environment (.venv)', setup.pythonVenvReady, setup.pythonVenvReady ? '.venv present' : 'Run uv sync --all-packages')}
            ${checkRow('pnpm', Boolean(tools.pnpm?.found), tools.pnpm?.version || tools.pnpm?.path || 'Install pnpm (Node 22+)')}
            ${checkRow('uv', Boolean(tools.uv?.found), tools.uv?.version || tools.uv?.path || 'Install uv (Astral)')}
            ${checkRow('python3', Boolean(tools.python3?.found), tools.python3?.version || tools.python3?.path || 'Python 3.11+ required')}
            ${checkRow('docker', Boolean(tools.docker?.found), tools.docker?.version || 'Optional (for containerized solvers)', true)}
            ${checkRow('brew', Boolean(tools.brew?.found), tools.brew?.version || 'Optional (for native macOS tools)', true)}
          </div>
        </section>

        <div class="stack">
          <section class="card">
            <div class="card-heading">
              <div>
                <h3>Backend setup</h3>
                <p>Install the Node sidecar and Python engineering core inside the bundled backend.</p>
              </div>
              ${icon('server')}
            </div>
            <div class="inline-actions" style="flex-wrap:wrap;gap:8px">
              <button type="button" class="werk-btn werk-btn-primary" data-action="setup-run" data-setup-action="full_setup" ${isRunning ? 'disabled' : ''}>${icon('rocket')}Full setup (JS + Python + All Adapters)</button>
              <button type="button" class="werk-btn" data-action="setup-run" data-setup-action="install_js" ${isRunning ? 'disabled' : ''}>${icon('package')}Install JS deps (pnpm)</button>
              <button type="button" class="werk-btn" data-action="setup-run" data-setup-action="sync_python" ${isRunning ? 'disabled' : ''}>${icon('terminal')}Sync Python (uv)</button>
              <button type="button" class="werk-btn" data-action="setup-run" data-setup-action="sync_python_extras" ${isRunning ? 'disabled' : ''}>${icon('sparkles')}Sync Python extras (meshing/rf/mdo)</button>
            </div>
          </section>

          <section class="card">
            <div class="card-heading">
              <div>
                <h3>Adapter installer</h3>
                <p>Install pinned prebuilt DFM tools and engineering solvers via <code>scripts/install_engineering_tools.py</code>.</p>
              </div>
              ${icon('blocks')}
            </div>
            <div class="inline-actions" style="flex-wrap:wrap;gap:8px">
              <button type="button" class="werk-btn werk-btn-primary" data-action="setup-run" data-setup-action="install_adapters" data-setup-group="all" ${isRunning || !setup.installerExists ? 'disabled' : ''}>${icon('download')}Install all adapters</button>
              <button type="button" class="werk-btn" data-action="setup-run" data-setup-action="install_adapters" data-setup-group="dfm" ${isRunning || !setup.installerExists ? 'disabled' : ''}>${icon('wrench')}Install DFM tools</button>
              <button type="button" class="werk-btn" data-action="setup-run" data-setup-action="install_adapters" data-setup-group="solvers" ${isRunning || !setup.installerExists ? 'disabled' : ''}>${icon('cpu')}Install solvers</button>
              <button type="button" class="werk-btn werk-btn-ghost" data-action="setup-run" data-setup-action="install_adapters_dry_run" data-setup-group="all" ${isRunning || !setup.installerExists ? 'disabled' : ''}>${icon('eye')}Dry-run plan</button>
              <button type="button" class="werk-btn werk-btn-ghost" data-action="probe-adapters" ${!bridgeReady ? 'disabled' : ''}>${icon('radar')}Probe all 22 adapters</button>
            </div>
          </section>
        </div>
      </div>

      ${task ? `
        <section class="card">
          <div class="card-heading">
            <div>
              <h3>${esc(task.label)}</h3>
              <p>${esc(task.status === 'running' ? 'Running…' : task.status === 'succeeded' ? 'Completed successfully' : task.error || 'Failed')} · Started ${esc(formatDate(task.startedAt))}</p>
            </div>
            <div class="inline-actions">
              ${statusBadge(task.status === 'succeeded' ? 'verified' : task.status === 'running' ? 'unverified' : 'failed', task.status)}
              ${isRunning ? `<button type="button" class="werk-btn werk-btn-danger" data-action="setup-cancel">${icon('square')}Cancel</button>` : ''}
            </div>
          </div>
          <pre id="setup-log-output" class="raw-json setup-log">${esc(task.log || '')}</pre>
        </section>
      ` : ''}

      <section class="card">
        <div class="card-heading">
          <div>
            <h3>Paths & project roots</h3>
            <p>Leave blank to use the bundled backend and automatically allow bundled examples plus your active workspace.</p>
          </div>
          ${icon('folder-cog')}
        </div>
        <div class="form-grid">
          <label class="field span-2">
            <span>Backend path override (optional)</span>
            <input id="setup-backend-path" class="werk-input mono" type="text" spellcheck="false" value="${esc(setup.usingBundled ? '' : setup.backendPath)}" placeholder="${esc(setup.bundledBackendPath)} (bundled default)" />
          </label>
          <label class="field span-2">
            <span>Allowed project roots (one absolute directory per line)</span>
            <textarea id="setup-project-roots" class="werk-textarea mono" rows="3" spellcheck="false" placeholder="Leave blank for bundled examples + active workspace">${esc(setup.rawProjectRoots || '')}</textarea>
          </label>
        </div>
        <div class="form-actions" style="margin-top:12px">
          <button type="button" class="werk-btn werk-btn-primary" data-action="setup-save-config" ${isRunning ? 'disabled' : ''}>${icon('save')}Save & restart bridge</button>
          <button type="button" class="werk-btn werk-btn-ghost" data-action="setup-reset-config" ${isRunning ? 'disabled' : ''}>Reset to bundled defaults</button>
        </div>
      </section>`;
  }

  function renderJobs() {
    const jobs = [...state.jobs].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const running = runningJobs().length;
    return `
      ${pageHeader('Jobs', 'Background engineering requests, results, and errors. Polling runs about once per second while work is active.', `<button type="button" class="werk-btn" data-action="refresh-jobs">${icon('refresh-cw')}Refresh</button><button type="button" class="werk-btn" data-action="clear-jobs">${icon('eraser')}Clear finished</button>`)}
      ${running ? notice('info', `${running} job${running === 1 ? '' : 's'} running`, 'You can navigate and edit drafts while polling continues. Duplicate submissions and concurrent writes are blocked.', 'loader-circle') : ''}
      ${jobs.length ? `<div class="stack">${jobs.map(job => `<article class="job-card ${job.status === 'running' ? 'running' : ''}"><div class="job-heading"><div><div class="job-title break-all">${esc(job.method)}</div><div class="small muted mono break-all">${esc(job.id)} · ${esc(job.projectPath || '')}</div></div><div class="inline-actions">${job.status === 'running' ? '<span class="spinner"></span>' : ''}${statusBadge(job.status)}</div></div><dl class="detail-list" style="margin-top:10px"><dt>Created</dt><dd>${esc(formatDate(job.createdAt))}</dd><dt>Finished</dt><dd>${esc(formatDate(job.finishedAt))}</dd></dl>${job.error ? notice('error', 'Job error', job.error, 'circle-alert') : ''}${job.result !== undefined ? rawDetails(job.result, 'Result JSON') : ''}</article>`).join('')}</div>` : emptyState('loader-circle', 'No background jobs', 'Inspect, validate, build, run an adapter, or execute another engineering action to create a job.')}`;
  }

  function unwrapResult(result: any): any {
    if (result && typeof result === 'object' && 'result' in result && Object.keys(result).every(key => ['result', 'ok'].includes(key))) return result.result;
    return result ?? {};
  }

  function jobKey(method: string, params: Record<string, any>): string {
    return `${method}:${params.project_path || state.selectedProject || ''}:${JSON.stringify(params)}`;
  }

  async function startEngineering(
    method: string,
    params: Record<string, any> = {},
    options: {actor?: string; reason?: string; clearDrafts?: string[]; [key: string]: any} = {},
  ): Promise<any> {
    const key = jobKey(method, params);
    const duplicate = state.jobs.find(job => job.status === 'running' && job.method === method && (job.projectPath || job.project_path) === (params.project_path || state.selectedProject));
    if (state.pendingActions.has(key) || duplicate) {
      toast('That engineering request is already running.');
      return duplicate || null;
    }
    if (WRITE_METHODS.has(method) && state.jobs.some(job => job.status === 'running' && WRITE_METHODS.has(job.method))) {
      toast('Wait for the current write job to finish before starting another write.', 'error');
      return null;
    }
    state.pendingActions.add(key);
    updateJobIndicators();
    try {
      const payload: Record<string, any> = {method, params};
      if (options.actor) payload.actor = options.actor;
      if (options.reason) payload.reason = options.reason;
      const response = await rpc('engineering.start', payload);
      if (response?.cancelled) {
        toast('The request was cancelled at Werk confirmation.');
        return null;
      }
      const job = response?.job || (response?.jobId ? {id: response.jobId, method, projectPath: params.project_path || state.selectedProject, status: 'running', createdAt: new Date().toISOString()} : null);
      if (!job?.id) throw new Error('engineering.start returned no job ID.');
      job.method = job.method || method;
      job.projectPath = job.projectPath || params.project_path || state.selectedProject;
      const index = state.jobs.findIndex(item => item.id === job.id);
      if (index >= 0) state.jobs[index] = {...state.jobs[index], ...job};
      else state.jobs.push(job);
      state.jobMeta.set(job.id, {method, key, params, ...options});
      if (job.status === 'running') ensurePolling();
      else void finishJob({...job});
      updateJobIndicators();
      if (state.activeTab === 'jobs') renderTab();
      return job;
    } catch (error) {
      const message = errorMessage(error);
      state.lastErrors[method] = message;
      if (method === 'eng_inspect') {
        state.inspectionLoading = false;
        state.inspectionError = message;
      }
      if (method === 'eng_get_run') {
        state.runLoading = false;
        state.runError = message;
      }
      setGlobalError(message);
      toast(message, 'error');
      renderTab();
      return null;
    } finally {
      state.pendingActions.delete(key);
      updateJobIndicators();
    }
  }

  function ensurePolling() {
    if (state.pollTimer || !runningJobs().length) return;
    state.pollTimer = window.setInterval(pollJobs, 1000);
  }

  async function pollJobs() {
    if (state.polling) return;
    state.polling = true;
    try {
      const response = await rpc('jobs.list', {});
      const previous = new Map(state.jobs.map(job => [job.id, job]));
      state.jobs = asArray(response?.jobs);
      state.jobs.forEach(job => {
        const before = previous.get(job.id);
        if (before?.status === 'running' && job.status !== 'running') void finishJob(job);
      });
      updateJobIndicators();
      if (state.activeTab === 'jobs') renderTab();
    } catch (error) {
      if (!state.globalError) setGlobalError(`Job polling failed: ${errorMessage(error)}`);
    } finally {
      state.polling = false;
      if (!runningJobs().length && state.pollTimer) {
        window.clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
    }
  }

  async function finishJob(job: any): Promise<void> {
    if (state.completedJobs.has(job.id)) return;
    state.completedJobs.add(job.id);
    const meta = state.jobMeta.get(job.id) || {method: job.method};
    const method = meta.method || job.method;
    if (job.status !== 'succeeded') {
      const message = job.error || `Job ${job.id} finished with status ${job.status}.`;
      state.lastErrors[method] = message;
      if (method === 'eng_inspect') {
        state.inspectionLoading = false;
        state.inspectionError = message;
      }
      if (method === 'eng_get_run') {
        state.runLoading = false;
        state.runError = message;
      }
      toast(`${method}: ${message}`, 'error');
      render();
      return;
    }

    const result = unwrapResult(job.result);
    state.lastResults[method] = result;
    state.resultOrder = state.resultOrder.filter(item => item !== method);
    state.resultOrder.push(method);
    delete state.lastErrors[method];
    (meta.clearDrafts || []).forEach((id: string) => {
      delete state.drafts[id];
      const field = $(id);
      if (field) field.value = id === 'node-patch' ? '{}' : '';
    });

    switch (method) {
      case 'eng_inspect':
        state.inspection = result;
        state.inspectionLoading = false;
        state.inspectionError = '';
        state.validation = result.validation || state.validation;
        initializeInspection();
        break;
      case 'eng_validate':
        state.validation = result;
        if (state.inspection) state.inspection = {...state.inspection, validation: result};
        break;
      case 'eng_get_run':
        state.selectedRun = result;
        state.runLoading = false;
        state.runError = '';
        break;
      case 'eng_list_adapters':
        state.adapters = result;
        break;
      case 'eng_probe_adapters':
        state.adapterProbes = result;
        break;
      case 'eng_list_hardware_drivers':
        state.hardwareDrivers = result;
        break;
      case 'eng_cad_mcp_list_tools':
        state.cadTools = result;
        break;
      case 'eng_write_source':
        if (state.source?.path === meta.sourcePath) {
          state.source.text = meta.sourceContent ?? state.source.text;
          state.source.sha256 = result.sha256 || result.expected_sha256 || state.source.sha256;
        }
        break;
      default:
        break;
    }

    if (method === 'eng_create_project' && result?.project_path) {
      const response = await rpc('projects.refresh', {});
      state.projects = asArray(response?.projects);
      state.workshops = asArray(response?.workshops);
      toast('Project created. Opening its initial inspection.', 'success');
      await selectProject(result.project_path);
      return;
    }

    if (method !== 'eng_inspect') toast(`${method} job finished. Review the result and evidence; completion is not a verification pass.`);
    if (REFRESH_METHODS.has(method) && state.selectedProject) {
      render();
      await inspectProject(true);
    } else {
      render();
    }
  }

  async function inspectProject(background = false) {
    if (!state.selectedProject) return null;
    if (!background || !state.inspection) {
      state.inspectionLoading = true;
      state.inspectionError = '';
      render();
    }
    const job = await startEngineering('eng_inspect', {project_path: state.selectedProject});
    if (!job) {
      state.inspectionLoading = false;
      render();
    }
    return job;
  }

  async function selectProject(path: string): Promise<void> {
    disposeViewer();
    if (!path) {
      state.selectedProject = null;
      state.inspection = null;
      state.selectedRun = null;
      state.selectedArtifact = null;
      render();
      return;
    }
    try {
      const response = await rpc('project.select', {path});
      state.selectedProject = response?.selectedProject || response?.project?.path || path;
      state.drafts = Object.create(null);
      state.lastResults = Object.create(null);
      state.lastErrors = Object.create(null);
      state.resultOrder = [];
      state.inspection = null;
      state.inspectionError = '';
      state.selectedNodeId = null;
      state.expandedNodes.clear();
      state.selectedRunId = null;
      state.selectedRun = null;
      state.selectedArtifact = null;
      state.adapters = null;
      state.adapterProbes = null;
      state.hardwareDrivers = null;
      state.cadTools = null;
      state.source = null;
      state.validation = null;
      setGlobalError('');
      render();
      await inspectProject();
    } catch (error) {
      setGlobalError(errorMessage(error));
      toast(errorMessage(error), 'error');
      renderHeader();
    }
  }

  async function refreshAll() {
    try {
      const response = await rpc('projects.refresh', {});
      state.projects = asArray(response?.projects);
      state.workshops = asArray(response?.workshops);
      setGlobalError('');
      renderHeader();
      await refreshJobs(false);
      if (state.selectedProject) await inspectProject(true);
      else render();
      toast('Projects, inspection, and jobs refreshed.', 'success');
    } catch (error) {
      setGlobalError(errorMessage(error));
      toast(errorMessage(error), 'error');
    }
  }

  async function refreshJobs(renderAfter = true) {
    const response = await rpc('jobs.list', {});
    const previous = new Map(state.jobs.map(job => [job.id, job]));
    state.jobs = asArray(response?.jobs);
    state.jobs.forEach(job => {
      if (previous.get(job.id)?.status === 'running' && job.status !== 'running') void finishJob(job);
    });
    if (runningJobs().length) ensurePolling();
    else if (state.pollTimer) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    updateJobIndicators();
    if (renderAfter) render();
  }

  async function selectRun(runId: string): Promise<void> {
    if (!state.selectedProject) return;
    if (!runId) {
      state.selectedRunId = null;
      state.selectedRun = null;
      state.runError = '';
      state.runLoading = false;
      render();
      return;
    }
    state.selectedRunId = runId;
    state.selectedRun = null;
    state.runError = '';
    state.runLoading = true;
    render();
    const job = await startEngineering('eng_get_run', {project_path: state.selectedProject, run_id: runId});
    if (!job) {
      state.runLoading = false;
      render();
    }
  }

  function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64 || '');
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  }

  async function readProjectFile(path: string, sha256 = ''): Promise<any> {
    if (!state.selectedProject) throw new Error('Select a project first.');
    const payload: Record<string, any> = {projectPath: state.selectedProject, path};
    if (sha256) payload.sha256 = sha256;
    const response = await rpc('file.read', payload);
    if (!response?.contentBase64) throw new Error('file.read returned no contentBase64.');
    const bytes = base64ToBytes(response.contentBase64);
    return {
      ...response,
      path,
      bytes,
      size: response.size ?? bytes.length,
      mediaType: response.mediaType || response.media_type || '',
      sha256: response.sha256 || sha256,
      dataUrl: `data:${response.mediaType || response.media_type || 'application/octet-stream'};base64,${response.contentBase64}`,
    };
  }

  function artifactKind(file: any): string {
    const ext = extension(file.path);
    const media = String(file.mediaType || '').toLowerCase();
    if (ext === 'gltf' || ext === 'glb' || media.includes('gltf')) return '3d';
    if (media.startsWith('image/') && IMAGE_EXTENSIONS.has(ext)) return 'image';
    if (IMAGE_EXTENSIONS.has(ext) && !media) return 'image';
    if (media.startsWith('text/') || TEXT_EXTENSIONS.has(ext) || media.includes('json') || media.includes('yaml') || media.includes('xml')) return 'text';
    return 'download';
  }

  function gltfJson(bytes: Uint8Array, path: string): Record<string, any> {
    if (extension(path) === 'gltf') return JSON.parse(new TextDecoder().decode(bytes));
    if (bytes.length < 20) throw new Error('GLB header is incomplete.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const jsonLength = view.getUint32(12, true);
    const chunkType = view.getUint32(16, true);
    if (chunkType !== 0x4e4f534a) throw new Error('GLB first chunk is not JSON.');
    const start = 20;
    const end = start + jsonLength;
    if (end > bytes.length) throw new Error('GLB JSON chunk is incomplete.');
    return JSON.parse(new TextDecoder().decode(bytes.slice(start, end)));
  }

  function inspectGltfResources(bytes: Uint8Array, path: string): string[] {
    const documentValue = gltfJson(bytes, path);
    const external: string[] = [];
    ['buffers', 'images'].forEach(key => asArray(documentValue[key]).forEach((resource, index) => {
      if (resource.uri && !String(resource.uri).startsWith('data:')) external.push(`${key}[${index}]: ${resource.uri}`);
    }));
    const required = asArray(documentValue.extensionsRequired);
    if (required.includes('KHR_draco_mesh_compression')) external.push('extensionsRequired: KHR_draco_mesh_compression (external decoder unsupported)');
    return external;
  }

  async function previewArtifact(path: string, sha256 = '', mediaType = ''): Promise<void> {
    disposeViewer();
    state.selectedArtifact = {path, sha256, mediaType, loading: true, error: ''};
    render();
    try {
      const file = await readProjectFile(path, sha256);
      const kind = artifactKind(file);
      const text = kind === 'text' || extension(path) === 'gltf' ? new TextDecoder().decode(file.bytes) : '';
      const externalResources = kind === '3d' ? inspectGltfResources(file.bytes, path) : [];
      state.selectedArtifact = {...file, kind, text, externalResources, loading: false, error: ''};
    } catch (error) {
      state.selectedArtifact = {path, sha256, mediaType, loading: false, error: errorMessage(error)};
    }
    render();
  }

  async function downloadArtifact(path: string, sha256 = '', mediaType = ''): Promise<void> {
    try {
      let file;
      if (state.selectedArtifact?.path === path && state.selectedArtifact.dataUrl) file = state.selectedArtifact;
      else {
        toast(`Reading ${baseName(path)} for download…`);
        file = await readProjectFile(path, sha256);
      }
      const link = document.createElement('a');
      link.href = file.dataUrl || `data:${mediaType || 'application/octet-stream'};base64,${file.contentBase64}`;
      link.download = baseName(path);
      document.body.appendChild(link);
      link.click();
      link.remove();
      toast(`Download prepared for ${baseName(path)}.`, 'success');
    } catch (error) {
      toast(errorMessage(error), 'error');
      setGlobalError(errorMessage(error));
    }
  }

  async function mountArtifactViewer() {
    const artifact = state.selectedArtifact;
    const container = $('artifact-viewer');
    if (!artifact || !container || state.viewerContainer === container) return;
    const request = ++state.viewerRequest;
    state.viewerContainer = container;
    container.innerHTML = `<div class="viewer-overlay"><div><span class="spinner"></span><div style="margin-top:8px">Loading local Three.js viewer…</div></div></div>`;
    try {
      const viewer = await import('./viewer.js');
      if (request !== state.viewerRequest || !$('artifact-viewer')) return;
      const controller = await viewer.mountViewer(container, artifact.bytes, {fileName: artifact.path});
      if (request !== state.viewerRequest) { controller.dispose(); return; }
      state.viewerController = controller;
    } catch (error) {
      if (request !== state.viewerRequest) return;
      state.viewerContainer = null;
      container.innerHTML = `<div class="viewer-overlay" style="pointer-events:auto"><div>${icon('package-x')}<div style="margin:8px 0">3D preview could not start: ${esc(errorMessage(error))}</div><div class="small">The artifact is still available as a download.</div><button type="button" class="werk-btn" data-action="download-artifact" data-path="${esc(artifact.path)}" data-sha="${esc(artifact.sha256 || '')}" data-media="${esc(artifact.mediaType || '')}">${icon('download')}Download artifact</button></div></div>`;
    }
  }

  async function loadSource() {
    const path = $('source-path')?.value.trim();
    if (!path) { toast('Enter a project-relative source path.', 'error'); return; }
    state.sourceLoading = true;
    state.sourceError = '';
    renderTab();
    try {
      const file = await readProjectFile(path);
      const text = new TextDecoder().decode(file.bytes);
      state.source = {...file, text};
      state.drafts['source-path'] = path;
      state.drafts['source-content'] = text;
      if ($('source-path')) $('source-path').value = path;
      if ($('source-content')) $('source-content').value = text;
    } catch (error) {
      state.sourceError = errorMessage(error);
    } finally {
      state.sourceLoading = false;
      renderTab();
    }
  }

  async function askChiefEngineer() {
    if (!state.selectedProject) { toast('Select a project first.', 'error'); return; }
    const inspection = state.inspection;
    const node = selectedNode();
    const prompt = [
      'Help me review this Engineering Toolkit project and choose the next evidence-based engineering step.',
      '',
      `Project: ${inspection?.project?.name || baseName(state.selectedProject)}`,
      `Path: ${state.selectedProject}`,
      `Workspace: ${context.workspacePath || context.workspaceId || ''}`,
      `Current UI section: ${state.activeTab}`,
      `Validation: ${inspection?.validation?.valid === undefined ? 'not inspected' : inspection.validation.valid ? 'valid' : 'invalid'}`,
      `Latest evidence stale: ${inspection?.stale === undefined ? 'unknown' : inspection.stale}`,
      `Selected node: ${node?.id || 'none'} (${node?.kind || 'unknown'})`,
      `Latest build: ${inspection?.latest_build?.run_id || 'none'} (${inspection?.latest_build?.verification_status || 'unverified'})`,
      `Latest solver: ${inspection?.latest_solver?.run_id || 'none'} (${inspection?.latest_solver?.verification_status || 'unverified'})`,
      `Runs: ${asArray(inspection?.runs).length}; requirements: ${flattenRequirements().length}; artifacts: ${asArray(inspection?.artifacts).length}`,
      '',
      'Preserve unverified/pass/fail/stale/error semantics. Do not claim unprobed adapters or planned capabilities are ready. Inspect the project before proposing changes.',
    ].join('\n');
    try {
      await rpc('agent.draft', {prompt});
      toast('Chief Engineer draft opened. Review and send it in Werk.', 'success');
    } catch (error) {
      toast(errorMessage(error), 'error');
      setGlobalError(errorMessage(error));
    }
  }

  function parseJsonField(id: string, label: string, expectation = 'object'): any {
    const field = $(id);
    if (!field) throw new Error(`Missing form field: ${id}`);
    let value;
    try { value = JSON.parse(field.value || (expectation === 'array' ? '[]' : '{}')); }
    catch (error) { throw new Error(`${label} is not valid JSON: ${errorMessage(error)}`); }
    if (expectation === 'array' && !Array.isArray(value)) throw new Error(`${label} must be a JSON array.`);
    if (expectation === 'object' && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error(`${label} must be a JSON object.`);
    return value;
  }

  function selectedProjectPath() {
    if (!state.selectedProject) throw new Error('Select an engineering project first.');
    return state.selectedProject;
  }

  async function handleSubmit(event: Event): Promise<void> {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    event.preventDefault();
    try {
      if (form.id === 'init-workspace-form') {
        const wsRoot = state.workspace?.dirs?.[0] || state.bootstrap?.workspacePath || '';
        const name = ($('init-workspace-name')?.value || '').trim();
        const description = ($('init-workspace-description')?.value || '').trim();
        if (!wsRoot || !name) throw new Error('Workspace directory and project name are required.');
        const response = await rpc('project.initWorkspace', {
          path: wsRoot,
          name,
          description: description || undefined,
        });
        if (response?.cancelled) return;
        state.projects = asArray(response?.projects);
        state.workshops = asArray(response?.workshops);
        state.selectedProject = response?.selectedProject || wsRoot;
        state.inspection = null;
        state.inspectionError = '';
        toast('Workspace initialized as an engineering project.', 'success');
        render();
        await inspectProject(true);
      } else if (form.id === 'create-project-form') {
        const projectPath = $('create-project-path').value.trim();
        const name = $('create-project-name').value.trim();
        const description = $('create-project-description').value.trim();
        if (!projectPath || !name) throw new Error('Project path and name are required.');
        await startEngineering('eng_create_project', {project_path: projectPath, name, description: description || null});
      } else if (form.id === 'node-patch-form') {
        const projectPath = selectedProjectPath();
        const node = selectedNode();
        if (!node) throw new Error('Select a spine node first.');
        const patch = parseJsonField('node-patch', 'Node patch');
        await startEngineering('eng_update_node', {project_path: projectPath, node_id: node.id, patch}, {clearDrafts: ['node-patch']});
      } else if (form.id === 'source-form') {
        const projectPath = selectedProjectPath();
        const path = $('source-path').value.trim();
        const content = $('source-content').value;
        if (!path) throw new Error('Source path is required.');
        const expected = state.source?.path === path ? state.source.sha256 : null;
        await startEngineering('eng_write_source', {project_path: projectPath, path, content, expected_sha256: expected}, {sourcePath: path, sourceContent: content});
      } else if (form.id === 'cad-call-form') {
        const projectPath = selectedProjectPath();
        const toolName = $('cad-tool-name').value.trim();
        const args = parseJsonField('cad-arguments', 'CAD arguments');
        if (!toolName) throw new Error('CAD tool name is required.');
        await startEngineering('eng_cad_mcp_call_tool', {project_path: projectPath, tool_name: toolName, arguments: args});
      } else if (form.id === 'adapter-run-form') {
        const projectPath = selectedProjectPath();
        const workshopPath = $('run-workshop-path').value.trim();
        const params: Record<string, any> = {project_path: projectPath, adapter: $('run-adapter').value.trim(), backend: $('run-backend').value, parameters: parseJsonField('run-parameters', 'Adapter parameters'), force_build: $('run-force-build').checked};
        if (workshopPath) params.workshop_path = workshopPath;
        await startEngineering('eng_run', params);
      } else if (form.dataset.libraryAdapter) {
        const adapter = form.dataset.libraryAdapter;
        const projectPath = selectedProjectPath();
        const parameters = parseJsonField(`${adapter}-parameters`, 'Library parameters');
        await startEngineering('eng_run', {project_path: projectPath, adapter, backend: 'auto', parameters, force_build: false});
      } else if (form.id === 'traveler-readings-form') {
        const projectPath = selectedProjectPath();
        const workshopPath = currentWorkshopPath();
        const params: Record<string, any> = {project_path: projectPath, traveler_id: $('traveler-id').value.trim(), readings: parseJsonField('traveler-readings', 'Readings', 'array'), update_spine: $('traveler-update-spine').checked};
        if (workshopPath) params.workshop_path = workshopPath;
        await startEngineering('eng_ingest_traveler_readings', params);
      } else if (form.id === 'hardware-form') {
        const projectPath = selectedProjectPath();
        const actor = $('hardware-actor').value.trim();
        const reason = $('hardware-reason').value.trim();
        if (!actor || !reason) throw new Error('Approver actor and reason are required.');
        const params = {
          project_path: projectPath,
          workshop_path: $('hardware-workshop-path').value.trim(),
          equipment_id: $('hardware-equipment-id').value.trim(),
          operation: $('hardware-operation').value.trim(),
          parameters: parseJsonField('hardware-parameters', 'Hardware parameters'),
        };
        await startEngineering('eng_execute_hardware', params, {actor, reason});
      }
    } catch (error) {
      setGlobalError(errorMessage(error));
      toast(errorMessage(error), 'error');
    }
  }

  async function handleAction(button: HTMLElement): Promise<void> {
    const action = button.dataset.action;
    try {
      switch (action) {
        case 'refresh-all': await refreshAll(); break;
        case 'open-viewer':
          await rpc('open.viewer', state.selectedProject ? {path: state.selectedProject} : {});
          break;
        case 'select-project-card':
          if (button.dataset.path) await selectProject(button.dataset.path);
          break;
        case 'open-project-viewer':
          if (button.dataset.path) await rpc('open.viewer', {path: button.dataset.path});
          break;
        case 'open-viewer-artifact': {
          const rel = button.dataset.path || '';
          const fullPath = rel && state.selectedProject && !rel.startsWith('/') ? `${state.selectedProject}/${rel}` : rel;
          await rpc('open.viewer', {filePath: fullPath});
          break;
        }
        case 'setup-refresh':
          await refreshSetupStatus();
          break;
        case 'setup-restart-bridge':
          await rpc('setup.run', {action: 'restart_bridge'});
          await refreshSetupStatus();
          toast('Engineering bridge restarted.', 'success');
          break;
        case 'setup-run': {
          const setupAction = button.dataset.setupAction;
          const group = button.dataset.setupGroup || 'all';
          const res = await rpc('setup.run', {action: setupAction, group});
          if (res?.cancelled) break;
          if (res?.task && state.setup) {
            state.setup.activeTask = res.task;
            render();
          } else {
            await refreshSetupStatus();
          }
          break;
        }
        case 'setup-cancel':
          await rpc('setup.cancel', {});
          toast('Cancelling setup task…', 'info');
          break;
        case 'setup-save-config': {
          const engbenchPath = ($('setup-backend-path')?.value || '').trim();
          const projectRoots = ($('setup-project-roots')?.value || '').trim();
          state.setup = await rpc('setup.saveConfig', {engbenchPath, projectRoots, restart: true});
          state.sidecar = state.setup?.sidecar || state.sidecar;
          render();
          toast('Settings saved.', 'success');
          break;
        }
        case 'setup-reset-config': {
          state.setup = await rpc('setup.saveConfig', {engbenchPath: '', projectRoots: '', restart: true});
          state.sidecar = state.setup?.sidecar || state.sidecar;
          render();
          toast('Reset to bundled backend defaults.', 'success');
          break;
        }
        case 'retry-bootstrap': await bootstrap(); break;
        case 'dismiss-notice': setGlobalError(''); break;
        case 'inspect': await inspectProject(); break;
        case 'validate': await startEngineering('eng_validate', {project_path: selectedProjectPath()}); break;
        case 'build': await startEngineering('eng_build', {project_path: selectedProjectPath()}); break;
        case 'geometry-check': await startEngineering('eng_run', {project_path: selectedProjectPath(), adapter: 'geometry_check', backend: 'auto', parameters: {}, force_build: false}); break;
        case 'chief-engineer': await askChiefEngineer(); break;
        case 'select-node':
          state.selectedNodeId = button.dataset.nodeId || null;
          delete state.drafts['node-patch'];
          renderTab();
          break;
        case 'toggle-node': {
          const id = button.dataset.nodeId || '';
          if (id) {
            if (state.expandedNodes.has(id)) state.expandedNodes.delete(id); else state.expandedNodes.add(id);
          }
          renderTab();
          break;
        }
        case 'load-source': await loadSource(); break;
        case 'list-cad': await startEngineering('eng_cad_mcp_list_tools', {project_path: selectedProjectPath()}); break;
        case 'select-run': await selectRun(button.dataset.runId || ''); break;
        case 'view-run':
          state.activeTab = 'runs';
          await selectRun(button.dataset.runId || '');
          break;
        case 'retry-run': if (state.selectedRunId) await selectRun(state.selectedRunId); break;
        case 'preview-artifact':
          if (state.activeTab !== 'artifacts') state.activeTab = 'artifacts';
          await previewArtifact(button.dataset.path || '', button.dataset.sha || '', button.dataset.media || '');
          break;
        case 'retry-artifact': if (state.selectedArtifact) await previewArtifact(state.selectedArtifact.path, state.selectedArtifact.sha256, state.selectedArtifact.mediaType); break;
        case 'download-artifact': await downloadArtifact(button.dataset.path || '', button.dataset.sha || '', button.dataset.media || ''); break;
        case 'list-adapters': await startEngineering('eng_list_adapters', {project_path: selectedProjectPath()}); break;
        case 'probe-adapters': await startEngineering('eng_probe_adapters', {project_path: selectedProjectPath(), backend: $('probe-backend')?.value || 'auto'}); break;
        case 'workshop-validate': {
          const path = currentWorkshopPath();
          if (!path) throw new Error('Workshop path is required.');
          state.workshopPath = path;
          await startEngineering('eng_validate_workshop', {workshop_path: path});
          break;
        }
        case 'workshop-evaluate': {
          const path = currentWorkshopPath();
          if (!path) throw new Error('Workshop path is required.');
          state.workshopPath = path;
          await startEngineering('eng_evaluate_workshop', {project_path: selectedProjectPath(), workshop_path: path, build: $('workshop-build')?.checked || false});
          break;
        }
        case 'workshop-traveler': {
          const path = currentWorkshopPath();
          if (!path) throw new Error('Workshop path is required.');
          state.workshopPath = path;
          const nodeIds = ($('traveler-node-ids')?.value || '').split(',').map((value: string) => value.trim()).filter(Boolean);
          const params: Record<string, any> = {project_path: selectedProjectPath(), workshop_path: path};
          if (nodeIds.length) params.node_ids = nodeIds;
          await startEngineering('eng_generate_traveler', params);
          break;
        }
        case 'list-hardware': await startEngineering('eng_list_hardware_drivers', {project_path: selectedProjectPath()}); break;
        case 'refresh-jobs': await refreshJobs(); break;
        case 'clear-jobs': {
          const response = await rpc('jobs.clear', {});
          state.jobs = asArray(response?.jobs);
          render();
          toast('Finished jobs cleared.', 'success');
          break;
        }
        default: break;
      }
    } catch (error) {
      setGlobalError(errorMessage(error));
      toast(errorMessage(error), 'error');
    }
  }

  async function switchWorkspace(nextWorkspaceId: string): Promise<void> {
    if (!nextWorkspaceId || nextWorkspaceId === state.workspaceId) return;
    disposeViewer();
    state.workspaceId = nextWorkspaceId;
    state.selectedProject = null;
    state.projects = [];
    state.workshops = [];
    state.inspection = null;
    state.inspectionError = '';
    state.validation = null;
    state.selectedNodeId = null;
    state.expandedNodes.clear();
    state.selectedRunId = null;
    state.selectedRun = null;
    state.selectedArtifact = null;
    state.adapters = null;
    state.adapterProbes = null;
    state.hardwareDrivers = null;
    state.cadTools = null;
    state.source = null;
    await bootstrap();
  }

  async function handleChange(event: Event): Promise<void> {
    const target = event.target as any;
    if (target.id === 'workspace-select') { await switchWorkspace(target.value); return; }
    if (target.id === 'project-select') { await selectProject(target.value); return; }
    if (target.id === 'requirements-run-select') { await selectRun(target.value); return; }
    if (target.id === 'artifact-run-select') {
      if (target.value) await selectRun(target.value);
      else { state.selectedRun = null; state.selectedRunId = null; render(); }
      return;
    }
    if (target.dataset.libraryTemplate) {
      const adapter = target.dataset.libraryTemplate;
      const template = (LIBRARY_TEMPLATES as Record<string, Record<string, {label: string; value: any}>>)[adapter]?.[target.value];
      if (template) {
        state.drafts[`${adapter}-parameters`] = json(template.value);
        const field = $(`${adapter}-parameters`);
        if (field) field.value = json(template.value);
      }
    }
  }

  function bindEvents() {
    document.addEventListener('click', event => {
      const target = event.target as HTMLElement | null;
      const tab = target?.closest<HTMLElement>('[data-tab]');
      if (tab && tab.dataset.tab) {
        state.activeTab = tab.dataset.tab;
        render();
        $('main-content').scrollTop = 0;
        if (['overview', 'spine', 'requirements', 'runs', 'artifacts'].includes(state.activeTab) && state.selectedProject && !state.inspection && !state.inspectionLoading) void inspectProject();
        if (state.activeTab === 'adapters' && state.adapters === null && state.selectedProject) void startEngineering('eng_list_adapters', {project_path: state.selectedProject});
        if (state.activeTab === 'hardware' && state.hardwareDrivers === null && state.selectedProject) void startEngineering('eng_list_hardware_drivers', {project_path: state.selectedProject});
        return;
      }
      const button = target?.closest<HTMLElement>('[data-action]');
      if (button && !(button as HTMLButtonElement).disabled && button.tagName !== 'SELECT') void handleAction(button);
    });
    document.addEventListener('submit', event => void handleSubmit(event));
    document.addEventListener('change', event => void handleChange(event));
  }

  async function refreshSetupStatus() {
    state.setupLoading = true;
    render();
    try {
      state.setup = await rpc('setup.status', {});
      if (state.setup?.sidecar) state.sidecar = state.setup.sidecar;
    } finally {
      state.setupLoading = false;
      render();
    }
  }

  async function bootstrap() {
    state.bootstrapError = '';
    setGlobalError('');
    render();
    try {
      const response = await rpc('bootstrap', {});
      state.bootstrap = response;
      state.workspace = response?.workspace || null;
      state.workspaces = asArray(response?.workspaces);
      if (response?.workspaceId) state.workspaceId = response.workspaceId;
      state.projects = asArray(response?.projects);
      state.workshops = asArray(response?.workshops);
      state.selectedProject = response?.selectedProject || null;
      state.sidecar = response?.sidecar || {status: 'starting'};
      state.setup = response?.setup || null;
      state.jobs = asArray(response?.jobs);
      state.workshopPath = state.workshops[0] || '';
      if (state.sidecar.status !== 'ready' && state.activeTab === 'overview') {
        state.activeTab = 'settings';
      }
      render();
      ensurePolling();
      if (state.selectedProject && state.sidecar.status === 'ready') await inspectProject();
    } catch (error) {
      state.bootstrapError = errorMessage(error);
      state.sidecar = {status: 'error', error: state.bootstrapError};
      render();
      const root = $('tab-content');
      root.innerHTML = errorState(state.bootstrapError, 'retry-bootstrap');
    }
  }

  function init() {
    bindEvents();
    render();
    if (!mod) {
      state.bootstrapError = 'window.n8nWerkMod was not injected. The host integration must be loaded before this page can connect.';
      renderHeader();
      $('tab-content').innerHTML = errorState(state.bootstrapError, 'retry-bootstrap');
      return;
    }
    mod.onEvent?.((eventName, data) => {
      if (eventName === 'setup' && data && typeof data === 'object') {
        if (data.sidecar) state.sidecar = data.sidecar;
        if (state.setup && data.task) state.setup.activeTask = data.task;
        if (state.activeTab === 'settings') {
          const logEl = $('setup-log-output');
          if (logEl && data.task?.status === 'running') {
            logEl.textContent = data.task.log || '';
            logEl.scrollTop = logEl.scrollHeight;
            updateJobIndicators();
            return;
          }
          if (data.task && data.task.status !== 'running') {
            void refreshSetupStatus();
            return;
          }
        }
        render();
      } else if (eventName === 'workspace-changed' && data && typeof data === 'object') {
        if (typeof data.workspaceId === 'string' && data.workspaceId && data.workspaceId !== state.workspaceId) {
          void switchWorkspace(data.workspaceId);
        }
      } else if (eventName === 'project-selected' && data && typeof data === 'object') {
        if (data.workspaceId === state.workspaceId && typeof data.projectPath === 'string' && data.projectPath !== state.selectedProject) {
          void selectProject(data.projectPath);
        }
      } else if (eventName === 'updated' && data && typeof data === 'object') {
        if (data.sidecar) state.sidecar = data.sidecar;
        if (Array.isArray(data.jobs)) {
          state.jobs = state.workspaceId
            ? data.jobs.filter((job: any) => !job.workspaceId || job.workspaceId === state.workspaceId)
            : data.jobs;
        }
        updateJobIndicators();
      }
    });
    void bootstrap();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, {once: true});
  else init();
})();

export {};
