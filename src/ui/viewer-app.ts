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
  modebar: document.getElementById('modebar') as HTMLElement | null,
  studyTabs: document.getElementById('study-tabs') as HTMLElement | null,
  studyAddBtn: document.getElementById('study-add-btn') as HTMLButtonElement | null,
  modelPill: document.getElementById('model-pill') as HTMLButtonElement | null,
  revPill: document.getElementById('rev-pill') as HTMLButtonElement | null,
  shareBtn: document.getElementById('share-btn') as HTMLButtonElement | null,
  modebarPopover: document.getElementById('modebar-popover') as HTMLElement | null,
  modeToast: document.getElementById('mode-toast') as HTMLElement | null,
  modeView: document.getElementById('mode-view') as HTMLElement | null,
  elecToggleBtn: document.getElementById('elec-toggle-btn') as HTMLButtonElement | null,
  elecBadge: document.getElementById('elec-badge') as HTMLElement | null,
  elecDrawer: document.getElementById('elec-drawer') as HTMLElement | null,
  elecCloseBtn: document.getElementById('elec-close-btn') as HTMLButtonElement | null,
  elecTabs: document.getElementById('elec-tabs') as HTMLElement | null,
  elecBody: document.getElementById('elec-body') as HTMLElement | null,
};

interface StudyMeta {
  id: string;
  adapter: string;
  label: string;
  status: string;
  verificationStatus: string;
  createdAt: string;
  metrics: Record<string, unknown>;
}

interface RevisionMeta {
  id: string;
  message: string;
  author: string;
  createdAt: string;
}

let activeMode: 'editor' | 'try' | 'build' | string = 'editor';
let projectRevisionCount = 1;
let projectRevisions: RevisionMeta[] = [];
let projectStudies: StudyMeta[] = [];


let activeElectronics: Record<string, any> | null = null;
let activeElecTab: 'pcb' | 'diag' | 'wiring' | 'rf' = 'pcb';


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
  const isKicad = /\.kicad_pcb$/i.test(model.gltfPath || '');
  showLoading(
    `Loading ${model.label}…`,
    isKicad ? 'Building 3D KiCad PCB & components…' : isStep ? 'Tessellating STEP geometry…' : 'Preparing 3D geometry',
    6,
  );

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
    projectRevisionCount = typeof prep.revisionCount === 'number' ? prep.revisionCount : 1;
    projectRevisions = Array.isArray(prep.revisions) ? prep.revisions : [];
    projectStudies = Array.isArray(prep.studies) ? prep.studies : [];
    renderModeBar();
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
    updateElectronicsDrawer(prep.electronics || null, isKicad);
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
      showError(`No .kicad_pcb, .gltf, .glb, or .step/.stp models were found in ${scopeLabel}.`);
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

// Auto-reload the active 3D model (or discover newly built CAD/PCB models) when an agent rebuilds or runs analysis
mod.onEvent?.((eventName: string, payload: unknown) => {
  if (eventName !== 'viewer.reload') return;
  const info = payload && typeof payload === 'object' ? (payload as {path?: string; projectPath?: string}) : {};
  const changed = typeof info.path === 'string' ? info.path : '';
  const proj = typeof info.projectPath === 'string' ? info.projectPath : '';
  const activePath = state.activeModel?.gltfPath || '';
  if (!activePath) {
    void discoverAndLoad(proj || changed || state.rootPath || undefined);
    return;
  }
  if (
    !changed ||
    activePath === changed ||
    activePath.startsWith(changed + '/') ||
    (proj && (activePath.startsWith(proj + '/') || state.rootPath === proj))
  ) {
    void loadModel(state.activeModel!);
  }
});

/* ── Mode Top Bar (Editor · Try it · Build it · Studies · vN · Share) ── */
let modeToastTimer: number | null = null;

function showModeToast(message: string, anchor?: HTMLElement) {
  if (!el.modeToast) return;
  el.modeToast.textContent = message;
  el.modeToast.hidden = false;
  if (anchor) {
    const rect = anchor.getBoundingClientRect();
    const toastWidth = el.modeToast.offsetWidth;
    const left = Math.max(10, Math.min(rect.left, window.innerWidth - toastWidth - 10));
    el.modeToast.style.left = `${left}px`;
    el.modeToast.style.top = `${Math.round(rect.bottom + 6)}px`;
  }
  if (modeToastTimer !== null) {
    window.clearTimeout(modeToastTimer);
  }
  modeToastTimer = window.setTimeout(() => {
    if (el.modeToast) el.modeToast.hidden = true;
    modeToastTimer = null;
  }, 2200);
}

function closeModePopover() {
  if (el.modebarPopover) {
    el.modebarPopover.hidden = true;
    el.modebarPopover.replaceChildren();
  }
}

function renderModeView() {
  if (!el.modeView) return;
  if (activeMode === 'editor') {
    el.modeView.hidden = true;
    el.modeView.replaceChildren();
    return;
  }
  el.modeView.hidden = false;
  el.modeView.replaceChildren();

  if (activeMode === 'try') {
    const joints: Array<{id: string; name: string; value: number; unit: string}> =
      Array.isArray((state.spine as any)?.joints) ? (state.spine as any).joints : [];
    el.modeView.innerHTML = `
      <div class="sc-mv-head">
        <span class="sc-mv-title">Try it</span>
        <span class="sc-mv-badge">Interactive</span>
      </div>
      <div class="sc-mv-section">
        <div class="sc-mv-section-title">Quick inspection</div>
        <div class="sc-mv-row">
          <span class="sc-mv-label">Explode assembly</span>
          <input type="range" min="0" max="100" value="0" class="sc-mv-slider" id="mv-explode-slider" />
        </div>
        <div class="sc-mv-row">
          <span class="sc-mv-label">X-Ray transparency</span>
          <input type="checkbox" id="mv-xray-toggle" />
        </div>
      </div>
      <div class="sc-mv-section">
        <div class="sc-mv-section-title">Joints (${joints.length})</div>
        ${joints.length
          ? joints.map(j => `<div class="sc-mv-row"><span class="sc-mv-label">${j.name}</span><span class="sc-mv-val">${j.value} ${j.unit || '°'}</span></div>`).join('')
          : '<div class="sc-mv-row"><span class="sc-mv-label">No articulated joints defined</span></div>'}
      </div>
    `;
    const slider = el.modeView.querySelector<HTMLInputElement>('#mv-explode-slider');
    slider?.addEventListener('input', () => viewport?.setExplode(Number(slider.value) / 100));
    const xray = el.modeView.querySelector<HTMLInputElement>('#mv-xray-toggle');
    xray?.addEventListener('change', () => viewport?.setStyle({translucent: xray.checked}));
    return;
  }

  if (activeMode === 'build') {
    const printable = state.parts.filter(p => !/esp32|motor|encoder|jack|bearing|fastener/i.test(p.id));
    const hardware = state.parts.filter(p => /esp32|motor|encoder|jack|bearing|fastener/i.test(p.id));
    el.modeView.innerHTML = `
      <div class="sc-mv-head">
        <span class="sc-mv-title">Build it</span>
        <span class="sc-mv-badge">${state.parts.length} parts</span>
      </div>
      <div class="sc-mv-section">
        <div class="sc-mv-section-title">3D-Printable Parts (${printable.length})</div>
        ${printable.map(p => `<div class="sc-mv-row"><span class="sc-mv-label">${p.id.replace(/1$/, '').replace(/_/g, ' ')}</span><span class="sc-mv-val">PETG</span></div>`).join('')}
      </div>
      <div class="sc-mv-section">
        <div class="sc-mv-section-title">Off-the-Shelf Hardware & Fasteners (${hardware.length})</div>
        ${hardware.map(p => `<div class="sc-mv-row"><span class="sc-mv-label">${p.id.replace(/1$/, '').replace(/_/g, ' ')}</span><span class="sc-mv-val">BOM</span></div>`).join('')}
      </div>
    `;
    return;
  }

  // Study tab view
  const study = projectStudies.find(st => st.id === activeMode);
  if (study) {
    const badgeClass = study.verificationStatus === 'pass' ? 'is-pass' : study.verificationStatus === 'fail' ? 'is-fail' : '';
    const metricEntries = Object.entries(study.metrics || {}).slice(0, 12);
    el.modeView.innerHTML = `
      <div class="sc-mv-head">
        <span class="sc-mv-title">${study.label}</span>
        <span class="sc-mv-badge ${badgeClass}">${study.verificationStatus || study.status}</span>
      </div>
      <div class="sc-mv-section">
        <div class="sc-mv-section-title">Metrics</div>
        ${metricEntries.length
          ? metricEntries.map(([k, v]) => {
              const val = v && typeof v === 'object' && 'value' in (v as any)
                ? `${(v as any).value} ${(v as any).unit || ''}`.trim()
                : String(v);
              return `<div class="sc-mv-row"><span class="sc-mv-label">${k.replace(/_/g, ' ')}</span><span class="sc-mv-val">${val}</span></div>`;
            }).join('')
          : '<div class="sc-mv-row"><span class="sc-mv-label">No metrics recorded</span></div>'}
      </div>
    `;
  }
}

function renderModeBar() {
  if (el.modelPill) {
    if (state.models.length > 1 && state.activeModel) {
      const isPcb = /\.kicad_pcb$/i.test(state.activeModel.gltfPath || '');
      el.modelPill.hidden = false;
      el.modelPill.textContent = isPcb
        ? `PCB: ${state.activeModel.label}`
        : state.activeModel.label;
      el.modelPill.title = `Switch model (${state.models.length} available)`;
    } else {
      el.modelPill.hidden = true;
    }
  }
  if (el.revPill) {
    el.revPill.textContent = `v${projectRevisionCount}`;
  }
  el.modebar?.querySelectorAll<HTMLButtonElement>('.sc-mode-btn').forEach(btn => {
    const isDisabled = btn.classList.contains('is-disabled') || btn.getAttribute('aria-disabled') === 'true';
    btn.classList.toggle('is-active', !isDisabled && btn.dataset.mode === activeMode);
  });
  if (el.studyTabs) {
    el.studyTabs.replaceChildren();
    for (const st of projectStudies) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sc-study-tab${activeMode === st.id ? ' is-active' : ''}`;
      const dotTone = st.verificationStatus === 'pass' ? 'is-pass' : st.verificationStatus === 'fail' ? 'is-fail' : 'is-warn';
      btn.innerHTML = `<span>${st.label}</span><span class="sc-study-dot ${dotTone}"></span>`;
      btn.addEventListener('click', () => {
        activeMode = activeMode === st.id ? 'editor' : st.id;
        closeModePopover();
        renderModeBar();
        renderModeView();
      });
      el.studyTabs.appendChild(btn);
    }
  }
}

el.modebar?.querySelectorAll<HTMLButtonElement>('.sc-mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.classList.contains('is-disabled') || btn.getAttribute('aria-disabled') === 'true') {
      closeModePopover();
      showModeToast('Not implemented yet', btn);
      return;
    }
    activeMode = (btn.dataset.mode as 'editor' | 'try' | 'build') || 'editor';
    closeModePopover();
    renderModeBar();
    renderModeView();
  });
});

el.modelPill?.addEventListener('click', ev => {
  ev.stopPropagation();
  if (!el.modebarPopover) return;
  if (!el.modebarPopover.hidden && el.modebarPopover.dataset.kind === 'models') {
    closeModePopover();
    return;
  }
  el.modebarPopover.dataset.kind = 'models';
  el.modebarPopover.hidden = false;
  el.modebarPopover.innerHTML = `<div class="sc-pop-title">Models & PCBs (${state.models.length})</div>${
    state.models
      .map(m => {
        const badge = /\.kicad_pcb$/i.test(m.gltfPath)
          ? 'PCB'
          : /\.(step|stp)$/i.test(m.gltfPath)
            ? 'STEP'
            : 'GLB';
        const active = state.activeModel?.id === m.id ? ' style="color:#fff;font-weight:600"' : '';
        return `<button type="button" class="sc-pop-item" data-model-id="${escHtml(m.id)}"${active}><span>${escHtml(m.label)}</span><span class="sc-pop-sub">${badge}</span></button>`;
      })
      .join('')
  }`;
  el.modebarPopover.querySelectorAll<HTMLButtonElement>('[data-model-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = state.models.find(m => m.id === btn.dataset.modelId);
      closeModePopover();
      if (target) {
        el.modelSelect.value = target.id;
        void loadModel(target);
      }
    });
  });
});

el.revPill?.addEventListener('click', ev => {
  ev.stopPropagation();
  if (!el.modebarPopover) return;
  if (!el.modebarPopover.hidden && el.modebarPopover.dataset.kind === 'revs') {
    closeModePopover();
    return;
  }
  el.modebarPopover.dataset.kind = 'revs';
  el.modebarPopover.hidden = false;
  el.modebarPopover.innerHTML = `<div class="sc-pop-title">Revisions (SQLite)</div>${
    projectRevisions.length
      ? projectRevisions.map((r, i) => `<div class="sc-pop-item"><span>${r.message}</span><span class="sc-pop-sub">v${projectRevisions.length - i}</span></div>`).join('')
      : '<div class="sc-pop-item"><span class="sc-pop-sub">No revisions yet</span></div>'
  }`;
});

el.shareBtn?.addEventListener('click', ev => {
  ev.stopPropagation();
  if (!el.modebarPopover) return;
  if (!el.modebarPopover.hidden && el.modebarPopover.dataset.kind === 'share') {
    closeModePopover();
    return;
  }
  el.modebarPopover.dataset.kind = 'share';
  el.modebarPopover.hidden = false;
  el.modebarPopover.innerHTML = `
    <div class="sc-pop-title">Share & Export</div>
    <button type="button" class="sc-pop-item" id="pop-copy-path"><span>Copy model path</span><span class="sc-pop-sub">GLB</span></button>
    <button type="button" class="sc-pop-item" id="pop-open-wb"><span>Open Engineering Workbench</span><span class="sc-pop-sub">→</span></button>
  `;
  el.modebarPopover.querySelector('#pop-copy-path')?.addEventListener('click', () => {
    if (state.activeModel?.gltfPath) navigator.clipboard?.writeText(state.activeModel.gltfPath).catch(() => {});
    closeModePopover();
  });
  el.modebarPopover.querySelector('#pop-open-wb')?.addEventListener('click', () => {
    mod.rpc('open.engineering', {}).catch(() => {});
    closeModePopover();
  });
});

el.studyAddBtn?.addEventListener('click', ev => {
  ev.stopPropagation();
  if (!el.modebarPopover) return;
  if (!el.modebarPopover.hidden && el.modebarPopover.dataset.kind === 'add') {
    closeModePopover();
    return;
  }
  el.modebarPopover.dataset.kind = 'add';
  el.modebarPopover.hidden = false;
  el.modebarPopover.innerHTML = `
    <div class="sc-pop-title">Add Study / View</div>
    <button type="button" class="sc-pop-item" data-new-study="geometry_check"><span>Interference check</span><span class="sc-pop-sub">B-Rep</span></button>
    <button type="button" class="sc-pop-item" data-new-study="fdm_dfm"><span>FDM print DFM</span><span class="sc-pop-sub">PrusaSlicer</span></button>
    <button type="button" class="sc-pop-item" data-new-study="structural_analysis"><span>Structural FEA</span><span class="sc-pop-sub">CalculiX</span></button>
    <button type="button" class="sc-pop-item" data-new-study="pcb_design"><span>KiCad ERC / DRC</span><span class="sc-pop-sub">KiCad</span></button>
    <button type="button" class="sc-pop-item" data-new-study="wiring_harness"><span>Wiring harness</span><span class="sc-pop-sub">Ampacity</span></button>
    <button type="button" class="sc-pop-item" data-new-study="circuit_sim"><span>SPICE circuit sim</span><span class="sc-pop-sub">ngspice</span></button>
    <button type="button" class="sc-pop-item" data-new-study="rf_network"><span>RF network</span><span class="sc-pop-sub">S-param</span></button>
  `;
  el.modebarPopover.querySelectorAll<HTMLButtonElement>('[data-new-study]').forEach(b => {
    b.addEventListener('click', () => {
      mod.rpc('open.engineering', {}).catch(() => {});
      closeModePopover();
    });
  });
});

document.addEventListener('click', ev => {
  if (el.modebarPopover && !el.modebarPopover.hidden && !el.modebarPopover.contains(ev.target as Node)) {
    closeModePopover();
  }
});

/* ── Electronics & Wiring Inspector ── */
function escHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function focusPartByRef(ref: string): void {
  const prefix = ref.toLowerCase();
  const match = state.parts.find(p => {
    const nm = (p.name || p.id || '').toLowerCase();
    return nm === prefix || nm.startsWith(prefix + '_');
  });
  if (match) {
    state.selectedPartId = match.id;
    viewport.setSelectedPart(match.id);
    viewport.focusPart(match.id);
  }
}

function renderElectronicsTab(): void {
  if (!el.elecBody || !activeElectronics) return;
  const data = activeElectronics;
  const parts: string[] = [];

  if (activeElecTab === 'pcb') {
    const pcb = data.pcb;
    if (!pcb) {
      parts.push('<div class="sc-elec-empty">No KiCad PCB metadata found. Open a .kicad_pcb file to inspect components, stackup, and rules.</div>');
    } else {
      parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">Board & Stackup</div><div class="sc-elec-pills">');
      parts.push(`<span class="sc-elec-pill">${pcb.outlineMm.width.toFixed(1)} × ${pcb.outlineMm.height.toFixed(1)} × ${pcb.thicknessMm} mm</span>`);
      parts.push(`<span class="sc-elec-pill">${pcb.copperLayers.length} layers (${escHtml(pcb.copperLayers.join(' / '))})</span>`);
      parts.push(`<span class="sc-elec-pill">${pcb.nets.length} nets</span>`);
      if (pcb.keepoutCount) parts.push(`<span class="sc-elec-pill is-warn">${pcb.keepoutCount} keep-out</span>`);
      parts.push('</div></div>');

      if (pcb.druRules && pcb.druRules.length) {
        parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">Design Rules (.kicad_dru)</div><div class="sc-elec-pills">');
        for (const r of pcb.druRules) parts.push(`<span class="sc-elec-pill">${escHtml(r)}</span>`);
        parts.push('</div></div>');
      }

      parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">Components (click row to focus in 3D)</div>');
      parts.push('<table class="sc-elec-table"><thead><tr><th>Ref</th><th>Value</th><th>Layer</th><th>Pos (mm)</th></tr></thead><tbody>');
      for (const fp of pcb.footprints || []) {
        parts.push(`<tr data-ref="${escHtml(fp.ref)}"><td><strong>${escHtml(fp.ref)}</strong></td><td>${escHtml(fp.value || fp.footprint)}</td><td>${escHtml(fp.layer)}</td><td>${fp.x}, ${fp.y}</td></tr>`);
      }
      parts.push('</tbody></table></div>');
    }
  } else if (activeElecTab === 'diag') {
    const diag = data.diagnostics;
    if (!diag) {
      parts.push('<div class="sc-elec-empty">No ERC/DRC runs found in runs/. Run pcb_design or pcb_dfm to populate diagnostics.</div>');
    } else {
      parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">ERC / DRC Summary</div><div class="sc-elec-pills">');
      parts.push(`<span class="sc-elec-pill ${diag.ercErrors ? 'is-err' : 'is-ok'}">ERC Errors: ${diag.ercErrors}</span>`);
      parts.push(`<span class="sc-elec-pill ${diag.drcErrors ? 'is-err' : 'is-ok'}">DRC Errors: ${diag.drcErrors}</span>`);
      parts.push(`<span class="sc-elec-pill ${diag.unconnected ? 'is-warn' : 'is-ok'}">Unconnected: ${diag.unconnected}</span>`);
      parts.push(`<span class="sc-elec-pill">Total: ${diag.total}</span>`);
      parts.push('</div></div>');

      parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">Actionable Violations</div>');
      for (const item of (diag.items || []).slice(0, 30)) {
        const sevCls = item.severity === 'error' ? 'is-err' : 'is-warn';
        const firstIt = item.items?.[0];
        const refMatch = firstIt?.description?.match(/\bof\s+([A-Z]+[0-9]+)\b/);
        const refAttr = refMatch ? ` data-ref="${escHtml(refMatch[1])}"` : '';
        const metaBits: string[] = [item.source.toUpperCase(), item.type];
        if (firstIt?.net) metaBits.push(`net:${firstIt.net}`);
        if (firstIt?.layer) metaBits.push(firstIt.layer);
        if (firstIt?.pos_mm) metaBits.push(`(${firstIt.pos_mm.x}, ${firstIt.pos_mm.y}) mm`);
        parts.push(`<div class="sc-elec-diag-item ${sevCls}"${refAttr}><div><strong>${escHtml(item.description || item.type)}</strong></div><div class="sc-elec-diag-meta">${escHtml(metaBits.join(' · '))}</div></div>`);
      }
      parts.push('</div>');
    }
  } else if (activeElecTab === 'wiring') {
    const w = data.wiring;
    if (!w) {
      parts.push('<div class="sc-elec-empty">No wiring harness runs found. Run wiring_harness to generate harness.svg and wiring.csv.</div>');
    } else {
      parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">Harness Status</div><div class="sc-elec-pills">');
      parts.push(`<span class="sc-elec-pill ${w.errors ? 'is-err' : 'is-ok'}">${w.errors ? w.errors + ' Errors' : '0 Errors (PASS)'}</span>`);
      parts.push(`<span class="sc-elec-pill">${w.wireCount} wires · ${w.connectorCount} connectors</span>`);
      parts.push(`<span class="sc-elec-pill">Max V-drop: ${w.maxVoltageDropPct.toFixed(2)}%</span>`);
      parts.push('</div></div>');
      if (w.svg) {
        parts.push(`<div class="sc-elec-section"><div class="sc-elec-section-title">Harness Diagram</div><div class="sc-elec-svg-box">${w.svg}</div></div>`);
      }
      parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">Wire Table</div>');
      parts.push('<table class="sc-elec-table"><thead><tr><th>ID</th><th>From → To</th><th>AWG</th><th>V-Drop</th></tr></thead><tbody>');
      for (const wire of w.wires || []) {
        parts.push(`<tr><td>${escHtml(wire.id)}</td><td>${escHtml(wire.from_pin)} → ${escHtml(wire.to_pin)}</td><td>${wire.awg}</td><td>${Number(wire.voltage_drop_pct || 0).toFixed(2)}%</td></tr>`);
      }
      parts.push('</tbody></table></div>');
    }
    if (data.traveler?.steps?.length) {
      parts.push(`<div class="sc-elec-section"><div class="sc-elec-section-title">Bench Traveler (${data.traveler.steps.length} checks)</div>`);
      for (const st of data.traveler.steps.slice(0, 12)) {
        parts.push(`<div class="sc-elec-diag-item"><div><strong>${escHtml(st.step_id)} · ${escHtml(st.requirement_id)}</strong></div><div class="sc-elec-diag-meta">${escHtml(st.instrument_label)} — ${escHtml(st.description)}</div></div>`);
      }
      parts.push('</div>');
    }
  } else if (activeElecTab === 'rf') {
    const renderMetricsGrid = (title: string, metrics: Record<string, {value: number; unit: string}>) => {
      parts.push(`<div class="sc-elec-section"><div class="sc-elec-section-title">${escHtml(title)}</div><div class="sc-elec-stat-grid">`);
      for (const [k, v] of Object.entries(metrics)) {
        const val = typeof v?.value === 'number' ? v.value.toFixed(2) : String(v);
        const unit = v?.unit && v.unit !== 'dimensionless' ? ' ' + v.unit : '';
        parts.push(`<div class="sc-elec-stat"><div class="sc-elec-stat-label">${escHtml(k.replace(/_/g, ' '))}</div><div class="sc-elec-stat-val">${escHtml(val + unit)}</div></div>`);
      }
      parts.push('</div></div>');
    };
    if (data.rf) renderMetricsGrid('RF Link Budget & Cascade', data.rf);
    if (data.antenna) renderMetricsGrid('Antenna Analysis (NEC2)', data.antenna);
    if (data.spice?.measurements && Object.keys(data.spice.measurements).length) {
      parts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">SPICE Measurements</div><div class="sc-elec-stat-grid">');
      for (const [k, v] of Object.entries(data.spice.measurements)) {
        parts.push(`<div class="sc-elec-stat"><div class="sc-elec-stat-label">${escHtml(k)}</div><div class="sc-elec-stat-val">${Number(v).toPrecision(4)}</div></div>`);
      }
      parts.push('</div></div>');
    }
    if (!data.rf && !data.antenna && !data.spice) {
      parts.push('<div class="sc-elec-empty">No RF, SPICE, or Antenna runs found in runs/.</div>');
    }
  }

  el.elecBody.innerHTML = parts.join('');
  el.elecBody.querySelectorAll<HTMLElement>('[data-ref]').forEach(node => {
    node.addEventListener('click', () => {
      const ref = node.dataset.ref;
      if (ref) focusPartByRef(ref);
    });
  });
}

function updateElectronicsDrawer(electronics: Record<string, any> | null, autoOpen: boolean): void {
  activeElectronics = electronics;
  if (!el.elecToggleBtn || !el.elecDrawer) return;
  if (!electronics) {
    el.elecToggleBtn.hidden = true;
    el.elecDrawer.hidden = true;
    return;
  }
  el.elecToggleBtn.hidden = false;
  if (el.elecBadge) {
    const errCount =
      (electronics.diagnostics?.ercErrors || 0) +
      (electronics.diagnostics?.drcErrors || 0) +
      (electronics.wiring?.errors || 0);
    el.elecBadge.hidden = false;
    el.elecBadge.className = 'sc-elec-badge ' + (errCount > 0 ? 'is-err' : '');
    el.elecBadge.textContent = errCount > 0 ? String(errCount) : 'OK';
  }
  if (autoOpen) el.elecDrawer.hidden = false;
  el.elecToggleBtn.classList.toggle('is-active', !el.elecDrawer.hidden);
  renderElectronicsTab();
}

el.elecToggleBtn?.addEventListener('click', () => {
  if (!el.elecDrawer) return;
  el.elecDrawer.hidden = !el.elecDrawer.hidden;
  el.elecToggleBtn?.classList.toggle('is-active', !el.elecDrawer.hidden);
  if (!el.elecDrawer.hidden) renderElectronicsTab();
});

el.elecCloseBtn?.addEventListener('click', () => {
  if (el.elecDrawer) el.elecDrawer.hidden = true;
  el.elecToggleBtn?.classList.remove('is-active');
});

el.elecTabs?.querySelectorAll<HTMLButtonElement>('.sc-elec-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab as 'pcb' | 'diag' | 'wiring' | 'rf' | undefined;
    if (!tab) return;
    activeElecTab = tab;
    el.elecTabs?.querySelectorAll('.sc-elec-tab').forEach(b => b.classList.toggle('is-active', b === btn));
    renderElectronicsTab();
  });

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
