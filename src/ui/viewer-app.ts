import {CadViewport, type ViewportPart} from '../../vendor/viewport/viewport.js';
import {createViewBar} from './viewbar.ts';

interface ViewerWorkspaceInfo {
  id?: string;
  name?: string;
  dirs?: string[];
}

interface ViewerProjectInfo {
  path: string;
  name: string;
  modelCount?: number;
}

interface DiscoveredModel {
  id: string;
  label: string;
  gltfPath: string;
  spinePath: string | null;
  sizeBytes: number;
}

interface SpinePartMeta {
  material?: string;
  color?: string;
  [key: string]: unknown;
}

interface SpineData {
  projectName?: string;
  parts: Record<string, SpinePartMeta>;
}

interface ViewerPart extends ViewportPart {
  label?: string;
}

interface DiscoverOptions {
  path?: string;
  projectPath?: string;
}

interface ViewerState {
  workspaceId: string;
  workspacePath: string;
  workspace: ViewerWorkspaceInfo | null;
  projects: ViewerProjectInfo[];
  selectedProjectPath: string | null;
  rootPath: string;
  models: DiscoveredModel[];
  activeModel: DiscoveredModel | null;
  spine: SpineData;
  parts: ViewerPart[];
  selectedPartId: string | null;
  hoveredPartId: string | null;
  hiddenParts: Set<string>;
  suppressedParts: Set<string>;
  loadSeq: number;
}

const mod = window.n8nWerkMod!;
const MM_PER_IN = 25.4;

const el = {
  projectTitle: document.getElementById('project-title') as HTMLElement,
  workspaceBadge: document.getElementById('workspace-badge') as HTMLElement | null,
  projectWrap: document.getElementById('project-wrap') as HTMLElement | null,
  projectSelect: document.getElementById('project-select') as HTMLSelectElement | null,
  pathForm: document.getElementById('path-form') as HTMLFormElement,
  pathInput: document.getElementById('path-input') as HTMLInputElement,
  modelSelect: document.getElementById('model-select') as HTMLSelectElement,
  viewportHost: document.getElementById('viewport-host') as HTMLElement,
  sectionDragOverlay: document.getElementById('section-drag-overlay') as HTMLElement,
  settingsBackdrop: document.getElementById('settings-backdrop') as HTMLElement,
  hudMeta: document.getElementById('hud-meta') as HTMLElement,
  hudDims: document.getElementById('hud-dims') as HTMLElement,
  hudHover: document.getElementById('hud-hover') as HTMLElement,
  loadingOverlay: document.getElementById('loading-overlay') as HTMLElement,
  loadingTitle: document.getElementById('loading-title') as HTMLElement,
  loadingProgress: document.getElementById('loading-progress') as HTMLElement,
  loadingSub: document.getElementById('loading-sub') as HTMLElement,
  errorOverlay: document.getElementById('error-overlay') as HTMLElement,
  errorMsg: document.getElementById('error-msg') as HTMLElement,
  retryBtn: document.getElementById('retry-btn') as HTMLButtonElement,
  viewbar: document.getElementById('viewbar') as HTMLElement,
  keptCube: document.getElementById('kept-cube') as HTMLElement,
};

const state: ViewerState = {
  workspaceId: (typeof mod?.context?.params?.workspaceId === 'string' && mod.context.params.workspaceId.trim()) || mod?.context?.workspaceId || '',
  workspacePath: (typeof mod?.context?.params?.workspacePath === 'string' && mod.context.params.workspacePath.trim()) || mod?.context?.workspacePath || '',
  workspace: null,
  projects: [],
  selectedProjectPath: null,
  rootPath: '',
  models: [],
  activeModel: null,
  spine: {parts: {}},
  parts: [],
  selectedPartId: null,
  hoveredPartId: null,
  hiddenParts: new Set<string>(),
  suppressedParts: new Set<string>(),
  loadSeq: 0,
};

function detectTheme() {
  const mode = document.documentElement.dataset.colorMode;
  if (mode === 'light' || mode === 'dark') return mode;
  const probe = document.createElement('span');
  probe.style.color = 'var(--color-canvas)';
  probe.style.display = 'none';
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).color;
  probe.remove();
  const m = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (m) {
    const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
    return lum < 0.5 ? 'dark' : 'light';
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function formatPartLabel(part: ViewerPart): string {
  return (part.name || part.id || 'Part').replace(/_/g, ' ');
}

function base64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function showLoading(title: string, sub: string, pct = 0): void {
  el.errorOverlay.hidden = true;
  el.loadingOverlay.hidden = false;
  el.loadingTitle.textContent = title;
  el.loadingSub.textContent = sub;
  el.loadingProgress.style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

function hideLoading() {
  el.loadingOverlay.hidden = true;
}

function showError(msg: unknown): void {
  el.loadingOverlay.hidden = true;
  el.errorOverlay.hidden = false;
  el.errorMsg.textContent = String(msg || 'Unknown error');
}

function updateHudDims() {
  if (!state.parts.length) {
    el.hudMeta.hidden = true;
    return;
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const p of state.parts) {
    if (!p.bounds) continue;
    minX = Math.min(minX, p.bounds.min[0]);
    minY = Math.min(minY, p.bounds.min[1]);
    minZ = Math.min(minZ, p.bounds.min[2]);
    maxX = Math.max(maxX, p.bounds.max[0]);
    maxY = Math.max(maxY, p.bounds.max[1]);
    maxZ = Math.max(maxZ, p.bounds.max[2]);
  }
  const dx = Math.max(0, maxX - minX);
  const dy = Math.max(0, maxY - minY);
  const dz = Math.max(0, maxZ - minZ);
  const scaleMm = Math.max(dx, dy, dz) < 5 ? 1000 : 1;
  const units = viewbar?.getUnits?.() || 'metric';
  const dimsText =
    units === 'imperial'
      ? `${((dx * scaleMm) / MM_PER_IN).toFixed(2)} × ${((dy * scaleMm) / MM_PER_IN).toFixed(2)} × ${((dz * scaleMm) / MM_PER_IN).toFixed(2)} in`
      : `${Math.round(dx * scaleMm)} × ${Math.round(dy * scaleMm)} × ${Math.round(dz * scaleMm)} mm`;
  el.hudDims.textContent = `${state.parts.length} parts · ${dimsText}`;
  el.hudMeta.hidden = false;
}

let viewbar: ReturnType<typeof createViewBar> | null = null;
const viewport = new CadViewport(el.viewportHost, {
  onSelect: (partId: string | null) => {
    state.selectedPartId = partId;
    viewbar?.render();
  },
  onHover: (partId: string | null) => {
    state.hoveredPartId = partId;
    if (partId) {
      const p = state.parts.find(x => x.id === partId);
      el.hudHover.textContent = p ? formatPartLabel(p) : partId;
      el.hudHover.hidden = false;
    } else {
      el.hudHover.hidden = true;
    }
  },
});

let lastTheme: 'light' | 'dark' | null = null;
function syncTheme() {
  const next = detectTheme();
  if (document.documentElement.dataset.colorMode !== next) {
    document.documentElement.dataset.colorMode = next;
  }
  if (next !== lastTheme) {
    lastTheme = next;
    viewport.setTheme(next);
  }
}
syncTheme();
new MutationObserver(() => syncTheme()).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['data-color-mode', 'style', 'class'],
});
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => syncTheme());

function togglePartVisibility(partId: string): void {
  const isHidden = state.hiddenParts.has(partId);
  if (isHidden) state.hiddenParts.delete(partId);
  else state.hiddenParts.add(partId);
  viewport.setPartVisibility(partId, isHidden);
}

function isolatePart(partId: string): void {
  state.hiddenParts.clear();
  state.suppressedParts.clear();
  for (const p of state.parts) {
    const visible = p.id === partId;
    if (!visible) state.hiddenParts.add(p.id);
    viewport.setPartVisibility(p.id, visible);
  }
  state.selectedPartId = partId;
  viewport.setSelectedPart(partId);
}

function showAllParts() {
  for (const id of state.hiddenParts) {
    viewport.setPartVisibility(id, true);
  }
  state.hiddenParts.clear();
  state.suppressedParts.clear();
}

function initViewBar(initialPrefs: Record<string, unknown>): void {
  viewbar = createViewBar({
    viewport,
    container: el.viewbar,
    keptCubeEl: el.keptCube,
    dragOverlayEl: el.sectionDragOverlay,
    settingsBackdropEl: el.settingsBackdrop,
    initialPrefs,
    onSavePrefs: (prefs: Record<string, unknown>) => {
      mod.rpc('solidcraft.savePrefs', prefs).catch(() => {});
    },
    onUnitsChange: () => {
      updateHudDims();
    },
    getPartsData: () => ({
      parts: state.parts,
      spine: state.spine,
      selectedPartId: state.selectedPartId,
      hiddenParts: state.hiddenParts,
      suppressedParts: state.suppressedParts,
    }),
    onSelectPart: (partId: string | null) => {
      state.selectedPartId = partId;
      viewport.setSelectedPart(partId);
    },
    onFocusPart: (partId: string) => {
      state.selectedPartId = partId;
      viewport.setSelectedPart(partId);
      viewport.focusPart(partId);
    },
    onTogglePartVisibility: togglePartVisibility,
    onIsolatePart: isolatePart,
    onShowAllParts: () => {
      state.suppressedParts.clear();
      showAllParts();
    },
    onExportPart: (partId: string) => {
      const buf = viewport.exportPartStl?.(partId);
      if (!buf) return;
      const part = state.parts.find(p => p.id === partId);
      const safeName = (part?.label || partId).replace(/[^a-zA-Z0-9._-]+/g, '_');
      const blob = new Blob([buf], {type: 'application/octet-stream'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeName}.stl`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
    onRenamePart: (partId: string, nextName: string) => {
      const part = state.parts.find(p => p.id === partId);
      if (part) part.label = nextName;
    },
    onDuplicatePart: (partId: string) => {
      const newMeta = viewport.duplicatePart?.(partId);
      if (!newMeta) return;
      const srcSpine = state.spine?.parts?.[partId];
      if (srcSpine) {
        if (!state.spine.parts) state.spine.parts = {};
        state.spine.parts[newMeta.id] = {...srcSpine};
      }
      state.parts = viewport.getParts();
      state.selectedPartId = newMeta.id;
      viewport.setSelectedPart(newMeta.id);
      updateHudDims();
    },
    onSuppressPart: (partId: string) => {
      if (state.suppressedParts.has(partId)) {
        state.suppressedParts.delete(partId);
        state.hiddenParts.delete(partId);
        viewport.setPartVisibility(partId, true);
      } else {
        state.suppressedParts.add(partId);
        state.hiddenParts.add(partId);
        viewport.setPartVisibility(partId, false);
      }
    },
    onDeletePart: (partId: string) => {
      if (viewport.deletePart?.(partId)) {
        state.hiddenParts.delete(partId);
        state.suppressedParts.delete(partId);
        if (state.selectedPartId === partId) state.selectedPartId = null;
        state.parts = viewport.getParts();
        updateHudDims();
      }
    },
  });

  // Also allow quick right-click on any 3D part in the viewport canvas
  let rDownPos: {x: number; y: number} | null = null;
  el.viewportHost.addEventListener('pointerdown', ev => {
    if (ev.button === 2) rDownPos = {x: ev.clientX, y: ev.clientY};
  });
  el.viewportHost.addEventListener('contextmenu', ev => {
    if (!rDownPos) return;
    const dist = Math.hypot(ev.clientX - rDownPos.x, ev.clientY - rDownPos.y);
    rDownPos = null;
    if (dist > 5) return; // was a right-drag pan
    const hitId = viewport.pickPartAtEvent?.(ev);
    if (hitId) {
      ev.preventDefault();
      state.selectedPartId = hitId;
      viewport.setSelectedPart(hitId);
      viewbar?.openContextMenu(hitId, ev.clientX, ev.clientY);
    }
  });
}

let activeBlobUrl: string | null = null;

async function loadModel(model: DiscoveredModel): Promise<void> {
  const seq = ++state.loadSeq;
  state.activeModel = model;
  state.selectedPartId = null;
  state.hiddenParts.clear();
  state.suppressedParts.clear();
  el.hudHover.hidden = true;

  const isStep = /\.(step|stp)$/i.test(model.gltfPath || '');
  showLoading(`Loading ${model.label}…`, isStep ? 'Tessellating STEP geometry…' : 'Preparing 3D geometry', 6);

  try {
    const prep = await mod.rpc('solidcraft.prepare', {
      gltfPath: model.gltfPath,
      spinePath: model.spinePath,
      rootPath: state.rootPath,
      modelId: model.id,
      workspaceId: state.workspaceId || undefined,
    });
    if (seq !== state.loadSeq) return;

    state.spine = prep.spine || {parts: {}};
    el.projectTitle.textContent = state.spine.projectName || '3D Build';

    const totalBytes = prep.byteLength;
    const chunkSize = 4 * 1024 * 1024;
    const combined = new Uint8Array(totalBytes);
    let offset = 0;

    while (offset < totalBytes) {
      if (seq !== state.loadSeq) return;
      const pct = 10 + Math.round((offset / Math.max(1, totalBytes)) * 70);
      showLoading(
        `Loading ${model.label}…`,
        `Streaming ${formatBytes(offset)} / ${formatBytes(totalBytes)}`,
        pct,
      );
      const chunk = await mod.rpc('solidcraft.readChunk', {
        token: prep.token,
        offset,
        length: chunkSize,
      });
      if (seq !== state.loadSeq) return;
      const bytes = base64ToUint8Array(chunk.base64);
      combined.set(bytes, offset);
      offset += bytes.length;
      if (chunk.done || bytes.length === 0) break;
    }

    showLoading(`Loading ${model.label}…`, 'Parsing 3D scene…', 86);
    if (activeBlobUrl) URL.revokeObjectURL(activeBlobUrl);
    const blob = new Blob([combined], {type: prep.mimeType || 'model/gltf-binary'});
    activeBlobUrl = URL.createObjectURL(blob);

    await viewport.loadGltf(activeBlobUrl);
    if (seq !== state.loadSeq) return;

    if (state.spine?.parts) {
      const overrides = [];
      for (const [partId, meta] of Object.entries(state.spine.parts)) {
        if (meta && (meta.material || meta.color)) {
          overrides.push({
            id: partId,
            material: meta.material,
            color: meta.color,
          });
        }
      }
      if (overrides.length > 0) {
        viewport.applyPartMaterials(overrides);
      }
    }

    state.parts = viewport.getParts();
    updateHudDims();
    viewbar?.onModelLoaded();
    hideLoading();
  } catch (err) {
    if (seq !== state.loadSeq) return;
    showError(err instanceof Error ? err.message : String(err));
  }
}

function renderWorkspaceProjects() {
  if (el.workspaceBadge) {
    const wsName = state.workspace?.name || '';
    el.workspaceBadge.textContent = wsName;
    el.workspaceBadge.title = (state.workspace?.dirs || []).join('\n');
    el.workspaceBadge.hidden = !wsName;
  }
  if (el.projectWrap && el.projectSelect) {
    el.projectSelect.replaceChildren();
    if (state.projects.length > 0) {
      el.projectWrap.hidden = false;
      for (const proj of state.projects) {
        const opt = document.createElement('option');
        opt.value = proj.path;
        const suffix = proj.modelCount ? ` (${proj.modelCount})` : '';
        opt.textContent = `${proj.name}${suffix}`;
        el.projectSelect.appendChild(opt);
      }
      el.projectSelect.value = state.selectedProjectPath || state.projects[0]?.path || '';
    } else {
      el.projectWrap.hidden = true;
    }
  }
}

async function discoverAndLoad(options?: string | DiscoverOptions): Promise<void> {
  const opts = typeof options === 'string' ? {path: options} : (options || {});
  showLoading('Scanning 3D builds…', opts.path || opts.projectPath || 'Resolving workspace', 4);
  try {
    const res = await mod.rpc('solidcraft.discover', {
      path: opts.path || undefined,
      projectPath: opts.projectPath || undefined,
      workspaceId: state.workspaceId || undefined,
      workspacePath: state.workspacePath || undefined,
    });
    state.workspace = res.workspace || null;
    if (res.workspace?.id) state.workspaceId = res.workspace.id;
    state.projects = Array.isArray(res.projects) ? res.projects : [];
    state.selectedProjectPath = res.selectedProjectPath || null;
    state.rootPath = res.rootPath;
    state.models = res.models || [];
    el.pathInput.value = res.rootPath || '';
    renderWorkspaceProjects();

    const activeProj = state.projects.find(p => p.path === state.selectedProjectPath);
    if (activeProj?.name) {
      el.projectTitle.textContent = activeProj.name;
    }

    el.modelSelect.replaceChildren();
    if (state.models.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No 3D models found';
      el.modelSelect.appendChild(opt);
      const scopeLabel = activeProj?.name
        ? `project "${activeProj.name}" (${res.rootPath})`
        : state.workspace?.name
          ? `workspace "${state.workspace.name}" (${res.rootPath || 'no directory'})`
          : (res.rootPath || 'the active workspace');
      showError(`No .gltf, .glb, or .step/.stp models were found in ${scopeLabel}.`);
      return;
    }

    for (const m of state.models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = `${m.label} (${formatBytes(m.sizeBytes)})`;
      el.modelSelect.appendChild(opt);
    }

    const preferred =
      state.models.find(m => m.id === res.selectedModelId) || state.models[0];
    el.modelSelect.value = preferred.id;
    await loadModel(preferred);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

/* ── Event wiring ── */
el.pathForm.addEventListener('submit', ev => {
  ev.preventDefault();
  const next = el.pathInput.value.trim();
  if (next) discoverAndLoad(next);
});

el.projectSelect?.addEventListener('change', () => {
  const nextProject = el.projectSelect?.value;
  if (nextProject) discoverAndLoad({projectPath: nextProject});
});

el.modelSelect.addEventListener('change', () => {
  const m = state.models.find(x => x.id === el.modelSelect.value);
  if (m) loadModel(m);
});

el.retryBtn.addEventListener('click', () => {
  if (state.activeModel) loadModel(state.activeModel);
  else discoverAndLoad(el.pathInput.value.trim() || undefined);
});

// Auto-reload the active 3D model when an agent rebuilds or exports a preview
mod.onEvent?.((eventName: string, payload: unknown) => {
  if (eventName !== 'viewer.reload') return;
  const info = payload && typeof payload === 'object' ? (payload as {path?: string; projectPath?: string}) : {};
  const activePath = state.activeModel?.gltfPath || '';
  if (!activePath) return;
  const changed = typeof info.path === 'string' ? info.path : '';
  const proj = typeof info.projectPath === 'string' ? info.projectPath : '';
  if (
    !changed ||
    activePath === changed ||
    activePath.startsWith(changed + '/') ||
    (proj && activePath.startsWith(proj + '/'))
  ) {
    void loadModel(state.activeModel!);
  }
});

/* ── Boot ── */
(async () => {
  let prefs = {};
  try {
    prefs = (await mod.rpc('solidcraft.getPrefs')) || {};
  } catch {
    prefs = {};
  }
  initViewBar(prefs);

  const rawParamPath =
    (typeof mod.context?.params?.filePath === 'string' && mod.context.params.filePath.trim()) ||
    (typeof mod.context?.params?.path === 'string' && mod.context.params.path.trim()) ||
    '';
  const paramPath = rawParamPath || undefined;
  await discoverAndLoad(paramPath);
})();
