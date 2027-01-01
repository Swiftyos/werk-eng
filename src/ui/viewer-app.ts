import * as THREE from 'three';
import {renderSolverStudy, bindSolverPlots} from './solver-plots.ts';
import {openField} from './solver-field.ts';
import {openTry} from './try-mode.ts';
import {createCadWiring} from './cad-wiring.ts';
import {mountWiring, type WiringReply} from './wiring.ts';
import {CadViewport, type ViewportPart} from '../../vendor/viewport/viewport.js';
import {createBuildMode} from './build-mode.ts';
import {createReviewTools} from './review-tools.ts';
import {createViewBar} from './viewbar.ts';
import {createNativePanel} from './native-panel.ts';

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
  materialCatalog?: Record<string, {label: string}>;
  finishes?: Record<string, string>;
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
  projectPill: document.getElementById('project-pill') as HTMLButtonElement | null,
  projectPillSep: document.getElementById('project-pill-sep') as HTMLElement | null,
  modelPill: document.getElementById('model-pill') as HTMLButtonElement | null,
  revPill: document.getElementById('rev-pill') as HTMLButtonElement | null,
  shareBtn: document.getElementById('share-btn') as HTMLButtonElement | null,
  modebarPopover: document.getElementById('modebar-popover') as HTMLElement | null,
  modeToast: document.getElementById('mode-toast') as HTMLElement | null,
  modeView: document.getElementById('mode-view') as HTMLElement | null,
  simModeBtn: document.getElementById('sim-mode-btn') as HTMLButtonElement | null,
  simCountBadge: document.getElementById('sim-count-badge') as HTMLElement | null,
  simOverlay: document.getElementById('sim-overlay') as HTMLElement | null,
  simCallouts: document.getElementById('sim-callouts') as HTMLElement | null,
  simLeaders: document.getElementById('sim-leaders') as SVGSVGElement | null,
  simPills: document.getElementById('sim-pills') as HTMLElement | null,
  simHudWrap: document.getElementById('sim-hud-wrap') as HTMLElement | null,
  simResultsToggle: document.getElementById('sim-results-toggle') as HTMLButtonElement | null,
  simResultsCard: document.getElementById('sim-results-card') as HTMLElement | null,
  simSfTitle: document.getElementById('sim-sf-title') as HTMLElement | null,
  simSfSub: document.getElementById('sim-sf-sub') as HTMLElement | null,
  simStatusBadge: document.getElementById('sim-status-badge') as HTMLElement | null,
  simReqLabel: document.getElementById('sim-req-label') as HTMLElement | null,
  simPeakLabel: document.getElementById('sim-peak-label') as HTMLElement | null,
  simLimitLabel: document.getElementById('sim-limit-label') as HTMLElement | null,
  simMarginBracket: document.getElementById('sim-margin-bracket') as HTMLElement | null,
  simMarginMarker: document.getElementById('sim-margin-marker') as HTMLElement | null,
  simStrengthPct: document.getElementById('sim-strength-pct') as HTMLElement | null,
  simScaleMid: document.getElementById('sim-scale-mid') as HTMLElement | null,
  simScaleMax: document.getElementById('sim-scale-max') as HTMLElement | null,
  simFindWeakBtn: document.getElementById('sim-find-weak-btn') as HTMLButtonElement | null,
  simBendToggle: document.getElementById('sim-bend-toggle') as HTMLInputElement | null,
  simMultRow: document.getElementById('sim-mult-row') as HTMLElement | null,
  simSummaryLine: document.getElementById('sim-summary-line') as HTMLElement | null,
  simDetailsGrid: document.getElementById('sim-details-grid') as HTMLElement | null,
  simEmpty: document.getElementById('sim-empty') as HTMLElement | null,
};

interface StudyMeta {
  id: string;
  adapter: string;
  label: string;
  status: string;
  verificationStatus: string;
  stale?: boolean;
  createdAt: string;
  metrics: Record<string, unknown>;
}

interface RevisionMeta {
  id: string;
  message: string;
  author: string;
  createdAt: string;
}

let activeMode: 'editor' | 'simulation' | 'try' | 'build' | string = 'editor';
let projectRevisionCount = 1;
let headRevisionId: string | undefined;
let selectedRevision: string | undefined;
let currentGeometry = false;
let projectRevisions: RevisionMeta[] = [];
let projectStudies: StudyMeta[] = [];


let activeElectronics: Record<string, any> | null = null;
let liveWiring: {projectPath: string; reply: WiringReply; seq: number} | undefined;
let pendingWiringSave: Promise<WiringReply> | undefined;

async function inspectWiring(projectPath: string, seq: number) {
  try {
    await pendingWiringSave?.catch(() => undefined);
    if (seq !== state.loadSeq) return;
    const reply = await mod.rpc<WiringReply>('wiringEdit', {workspaceId: state.workspaceId, projectPath, action: 'inspect'});
    // The solver also returns a physical result for purely electrical documents.
    const source = (reply.document as {physical?: unknown} | null)?.physical;
    if (!source || typeof source !== 'object' || Array.isArray(source) || !reply.physical || reply.error) return;
    if (seq !== state.loadSeq) return;
    liveWiring = {projectPath, reply, seq};
    cadWiring?.show(reply.physical, reply.document);
    renderModeBar();
    if (getVisibleStudyTabs().some(t => t.id === activeMode && t.adapter === 'wiring_harness')) renderModeView();
  } catch (error) {
    if (seq === state.loadSeq) console.warn('Cannot inspect electronics/harness.yaml', error);
  }
}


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
  return part.label || (part.name || part.id || 'Part').replace(/_/g, ' ');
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
  const scaleMm = viewport.worldToMm || (Math.max(dx, dy, dz) < 5 ? 1000 : 1);
  const units = viewbar?.getUnits?.() || 'metric';
  const dimsText =
    units === 'imperial'
      ? `${((dx * scaleMm) / MM_PER_IN).toFixed(2)} × ${((dy * scaleMm) / MM_PER_IN).toFixed(2)} × ${((dz * scaleMm) / MM_PER_IN).toFixed(2)} in`
      : `${Math.round(dx * scaleMm)} × ${Math.round(dy * scaleMm)} × ${Math.round(dz * scaleMm)} mm`;
  const count = state.parts.length;
  const noun = isNative() ? (count === 1 ? 'body' : 'bodies') : (count === 1 ? 'part' : 'parts');
  el.hudDims.textContent = `${count} ${noun} · ${dimsText}`;
  el.hudMeta.hidden = false;
}

let viewbar: ReturnType<typeof createViewBar> | null = null;
const nativePanel = createNativePanel(partId => {
  state.selectedPartId = partId;
  viewport.setSelectedPart(partId);
  viewbar?.render();
});

function isNative(model = state.activeModel) {
  return /\.sc$/i.test(model?.gltfPath || '');
}

let cadWiring: ReturnType<typeof createCadWiring> | undefined;
const viewport = new CadViewport(el.viewportHost, {
  beforeRender: () => cadWiring?.sync(),
  pickOverlay: (ray, distance) => cadWiring?.pick(ray, distance) ?? false,
  onSelectPart: (partId: string | null) => {
    nativePanel.selectBody(partId);
    state.selectedPartId = partId;
    viewbar?.render();
  },
  onDoubleClickPart: (partId: string | null) => {
    if (partId && isNative()) viewport.focusPart(partId);
  },
  onHoverPart: (partId: string | null) => {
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

cadWiring = createCadWiring(viewport);
let reviewThreadId: string | undefined;
const review = createReviewTools(viewport, id => {
  const part = state.parts.find(p => p.id === id);
  return part ? formatPartLabel(part) : id;
}, sendViewerMessage);

async function sendViewerMessage(payload: {text: string; references: string}) {
  const result = await mod.rpc('viewer.sendComment', {
    ...payload,
    threadId: mod.context?.threadId,
    draftChat: !mod.context?.threadId || mod.context.threadId.startsWith('new:'),
    sourceThreadId: mod.context?.params?.sourceThreadId,
    fallbackThreadId: reviewThreadId,
    // The model may belong to a different workspace from the window hosting the chat.
    workspaceId: mod.context?.workspaceId || mod.context?.projectId || state.workspaceId,
  });
  if (result?.drafted) return {status: result.status, sent: false};
  if (!result?.queued) throw new Error(result?.error || 'Werk could not accept this comment.');
  reviewThreadId = result.threadId;
  return {status: result.status, sent: true};
}

const buildMode = createBuildMode(viewport, mod);
let buildToken = '';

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
    partCommentAction: review.partCommentAction,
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
      native: isNative(),
      parts: state.parts,
      spine: state.spine,
      selectedPartId: state.selectedPartId,
      hiddenParts: state.hiddenParts,
      suppressedParts: state.suppressedParts,
    }),
    onSelectPart: (partId: string | null) => {
      nativePanel.selectBody(partId);
      state.selectedPartId = partId;
      viewport.setSelectedPart(partId);
    },
    onFocusPart: (partId: string) => {
      nativePanel.selectBody(partId);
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
    const hit = viewport.pickAtEvent(ev);
    if (hit) {
      const hitId = hit.partId;
      ev.preventDefault();
      nativePanel.selectBody(hitId);
      state.selectedPartId = hitId;
      viewport.setSelectedPart(hitId);
      viewbar?.openContextMenu(hitId, ev.clientX, ev.clientY, hit.point);
    }
  });
}

let activeBlobUrl: string | null = null;
let lastObservedGlbMtimeMs: number | null = null;
let lastObservedSimSignature: string | null = null;
let lastPolledProjectPath = '';
let lastPolledGltfPath = '';
let livePollInFlight = false;
let livePollTimer: number | null = null;

interface LoadModelOptions {
  revisionId?: string;
  preserveCamera?: boolean;
  silent?: boolean;
  toastMessage?: string;
  featureId?: string;
}

async function loadModel(model: DiscoveredModel, options?: LoadModelOptions): Promise<void> {
  if (options?.silent && selectedRevision) return;
  const seq = ++state.loadSeq;
  if (currentGeometry && el.modeToast) el.modeToast.hidden = true;
  closeField?.();
  closeField = undefined;
  selectedRevision = options?.revisionId;
  currentGeometry = false;
  cadWiring?.reset();
  liveWiring = undefined;
  activeElectronics = null;
  closeWiring?.();
  closeWiring = undefined;
  buildMode.close();
  buildToken = '';
  const preserveCamera = Boolean(options?.preserveCamera);
  const native = isNative(model);
  const silent = Boolean(options?.silent) && !native;
  const leavingNative = isNative() && !native;
  nativePanel.reset();
  if (native) {
    closeModePopover();
    if (activeMode === 'simulation') exitSimulationMode();
    activeMode = 'editor';
    ++simLoadSeq;
    activeSimField = null;
    activeSimRunId = null;
    simRuns = [];
    renderModeView();
  }
  if (model.gltfPath !== lastPolledGltfPath) {
    lastPolledGltfPath = model.gltfPath || '';
    lastObservedGlbMtimeMs = null;
  }
  review.reset();
  state.activeModel = model;
  if (native || leavingNative) renderModeBar();
  if (leavingNative) void refreshSimulationList();
  state.selectedPartId = null;
  state.hiddenParts.clear();
  state.suppressedParts.clear();
  el.hudHover.hidden = true;

  const isStep = /\.(step|stp)$/i.test(model.gltfPath || '');
  const isKicad = /\.kicad_pcb$/i.test(model.gltfPath || '');
  if (!silent) {
    showLoading(
      `Loading ${model.label}…`,
      native ? 'Rebuilding SolidCraft history…' : isKicad ? 'Building 3D KiCad PCB & components…' : isStep ? 'Tessellating STEP geometry…' : 'Preparing 3D geometry',
      6,
    );
  }

  try {
    const prep = await mod.rpc('solidcraft.prepare', {
      gltfPath: model.gltfPath,
      spinePath: model.spinePath,
      rootPath: state.rootPath,
      modelId: model.id,
      revisionId: options?.revisionId,
      workspaceId: state.workspaceId || undefined,
    });
    if (seq !== state.loadSeq) return;
    if (typeof prep.mtimeMs === 'number') {
      lastObservedGlbMtimeMs = prep.mtimeMs;
    }

    if (native && !prep.native) throw new Error('Missing SolidCraft document metadata.');
    state.spine = prep.spine || {parts: {}};
    projectRevisionCount = typeof prep.revisionCount === 'number' ? prep.revisionCount : 1;
    currentGeometry = Boolean(prep.currentGeometry);
    projectRevisions = Array.isArray(prep.revisions) ? prep.revisions : [];
    headRevisionId = prep.headRevisionId ?? projectRevisions[0]?.id;
    projectStudies = Array.isArray(prep.studies) ? prep.studies : [];
    renderModeBar();
    el.projectTitle.textContent = state.spine.projectName || '3D Build';

    const totalBytes = prep.byteLength;
    const chunkSize = 4 * 1024 * 1024;
    const combined = new Uint8Array(totalBytes);
    let offset = 0;

    while (offset < totalBytes) {
      if (seq !== state.loadSeq) return;
      if (!silent) {
        const pct = 10 + Math.round((offset / Math.max(1, totalBytes)) * 70);
        showLoading(
          `Loading ${model.label}…`,
          `Streaming ${formatBytes(offset)} / ${formatBytes(totalBytes)}`,
          pct,
        );
      }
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

    if (!silent) {
      showLoading(`Loading ${model.label}…`, 'Parsing 3D scene…', 86);
    }
    if (activeBlobUrl) URL.revokeObjectURL(activeBlobUrl);
    const blob = new Blob([combined], {type: prep.mimeType || 'model/gltf-binary'});
    activeBlobUrl = URL.createObjectURL(blob);

    const savedCam = preserveCamera ? viewport.getCameraPose() : null;
    const declarations = Object.entries(state.spine.parts ?? {}).map(([id, meta]) => ({...meta, id}));
    await viewport.loadGltf(activeBlobUrl, declarations, state.spine.materialCatalog, state.spine.finishes);
    if (seq !== state.loadSeq) return;

    state.parts = viewport.getParts();
    buildToken = prep.token;
    review.load(model.gltfPath, model.spinePath, prep.mtimeMs);
    if (native) {
      const info: Parameters<typeof nativePanel.mount>[0] = prep.native;
      const labels = new Map(info.bodies.map(body => [body.id, body.name]));
      for (const part of state.parts) part.label = labels.get(part.id) || part.id;
      nativePanel.mount(info, model.gltfPath, async edit => {
        const {path} = await mod.rpc<{path: string}>('solidcraft.saveCopy', {
          gltfPath: model.gltfPath,
          revision: info.revision,
          ...(edit ? {edit} : {step: true}),
        });
        if (edit && seq === state.loadSeq) {
          const copy = {...model, id: path, gltfPath: path, label: path.split('/').pop() || path};
          state.models.push(copy);
          el.modelSelect.add(new Option(copy.label, copy.id));
          el.modelSelect.value = copy.id;
          await loadModel(copy, {preserveCamera: true, featureId: edit.id});
        }
        return path;
      }, options?.featureId, options?.featureId ? 'Edited copy saved. Prior simulations are stale.' : '');
    }
    updateHudDims();
    viewbar?.onModelLoaded();
    if (savedCam) viewport.setCameraPose(savedCam);
    activeElectronics = prep.electronics || null;
    cadWiring?.reset(prep.wiringFrame);
    if (!prep.wiringProjectPath && activeElectronics?.wiring?.physical) {
      cadWiring?.show(activeElectronics.wiring.physical);
    }
    if (prep.wiringProjectPath) void inspectWiring(prep.wiringProjectPath, seq);
    activeCircuitSubView = 'pcb';
    renderModeBar();
    renderModeView();
    if (activeMode === 'simulation') {
      applyCadGhosting(true);
      if (activeSimField) {
        buildSimulationScene(activeSimField);
      }
    }
    if (!silent) {
      hideLoading();
    }
    if (currentGeometry) {
      showModeToast('No saved model for this revision. Showing its part data on current geometry.');
    } else if (options?.toastMessage) {
      showModeToast(options.toastMessage);
    }
  } catch (err) {
    if (seq !== state.loadSeq) return;
    if (!silent) {
      showError(err instanceof Error ? err.message : String(err));
    }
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
  if (el.projectPill) {
    if (state.projects.length > 0) {
      const active = state.projects.find(p => p.path === state.selectedProjectPath) || state.projects[0];
      el.projectPill.hidden = false;
      if (el.projectPillSep) el.projectPillSep.hidden = false;
      const countBadge = state.projects.length > 1
        ? `<span class="sc-project-pill-count">${state.projects.length}</span>`
        : '';
      const chevron = state.projects.length > 1
        ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>'
        : '';
      el.projectPill.innerHTML = `<span>${escHtml(active?.name || 'Project')}</span>${countBadge}${chevron}`;
      el.projectPill.title = state.projects.length > 1
        ? `Active project: ${active?.name || ''} (click to switch between ${state.projects.length} projects)`
        : `Active project: ${active?.name || ''}`;
    } else {
      el.projectPill.hidden = true;
      if (el.projectPillSep) el.projectPillSep.hidden = true;
    }
  }
}

async function discoverAndLoad(options?: string | DiscoverOptions): Promise<void> {
  const seq = ++state.loadSeq;
  const opts = typeof options === 'string' ? {path: options} : (options || {});
  showLoading('Scanning 3D builds…', opts.path || opts.projectPath || 'Resolving workspace', 4);
  try {
    const res = await mod.rpc('solidcraft.discover', {
      path: opts.path || undefined,
      projectPath: opts.projectPath || undefined,
      workspaceId: state.workspaceId || undefined,
      workspacePath: state.workspacePath || undefined,
    });
    if (seq !== state.loadSeq) return;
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
      void refreshSimulationList();
      const scopeLabel = activeProj?.name
        ? `project "${activeProj.name}" (${res.rootPath})`
        : state.workspace?.name
          ? `workspace "${state.workspace.name}" (${res.rootPath || 'no directory'})`
          : (res.rootPath || 'the active workspace');
      showError(`No .sc, .kicad_pcb, .gltf, .glb, or .step/.stp models were found in ${scopeLabel}.`);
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
    void refreshSimulationList();
  } catch (err) {
    if (seq === state.loadSeq) showError(err instanceof Error ? err.message : String(err));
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
    void loadModel(state.activeModel!, {
      preserveCamera: true,
      silent: true,
      toastMessage: 'Model updated',
    });
    void refreshSimulationList({preferNewerForActiveCase: true});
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
  } else {
    el.modeToast.style.left = '';
    el.modeToast.style.top = '';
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
    el.modebarPopover.classList.remove('is-left');
    el.modebarPopover.replaceChildren();
  }
}

function simulationAction(root: Element, reason: string, adapter: string, label: string, runId?: string) {
  root.querySelector('.sc-sim-request')?.remove();
  if (!reason) return;
  const row = document.createElement('div');
  row.className = 'sc-sim-request';
  const note = document.createElement('span');
  note.textContent = reason;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'werk-btn werk-btn-primary werk-btn-sm';
  button.textContent = 'Ask Werk to run simulation';
  button.addEventListener('click', async () => {
    button.disabled = true;
    const model = state.activeModel?.gltfPath;
    const context = {project: getActiveProjectPath(), model, revision: selectedRevision || headRevisionId,
      adapter, label, runId, reason};
    try {
      const result = await sendViewerMessage({
        text: 'Use the existing settings, save the results in 3D Build and flag any blockers.',
        references: JSON.stringify({kind: 'simulation', model, references: [{id: adapter, ...context}]}),
      });
      button.textContent = result.sent ? 'Request sent' : 'Draft opened';
      showModeToast(result.status);
    } catch (error) {
      button.disabled = false;
      showModeToast(error instanceof Error ? error.message : 'Could not request simulation');
    }
  });
  row.append(note, button);
  const header = root.querySelector(':scope > .sc-mv-head');
  if (header) header.after(row);
  else if (root.classList.contains('sc-sim-empty-card')) root.append(row);
  else root.prepend(row);
}

function studyIssue(study: StudyMeta): string {
  if (study.stale || study.status === 'stale' || study.verificationStatus === 'stale') return 'Results out of date';
  if (['running', 'queued', 'pending'].includes(study.status)) return '';
  if (['failed', 'error', 'missing', 'cancelled'].includes(study.status)) return 'No completed run';
  if (study.adapter === 'electromagnetics') return activeElectronics?.farfield ? '' : 'No field data';
  if (study.adapter === 'circuit_sim' && activeElectronics?.spice) return '';
  return Object.keys(study.metrics || {}).length ? '' : 'No saved results';
}

let closeTry: (() => void) | undefined;
let closeField: (() => void) | undefined;
let closeWiring: (() => void) | undefined;
function renderModeView() {
  closeField?.();
  closeField = undefined;
  closeTry?.();
  closeTry = undefined;
  cadWiring?.editor(activeMode === 'editor');
  closeWiring?.();
  closeWiring = undefined;
  if (activeMode !== 'build') buildMode.close();
  review.visible(activeMode === 'editor');
  if (!el.modeView) return;
  if (activeMode === 'editor' || activeMode === 'simulation') {
    exitRf3dMode();
    el.modeView.hidden = true;
    el.modeView.classList.remove('is-fullstage');
    el.modeView.replaceChildren();
    el.viewbar.hidden = false;
    return;
  }
  el.modeView.hidden = false;
  if (activeMode === 'build') {
    exitRf3dMode();
    el.viewbar.hidden = true;
    el.modeView.classList.remove('is-fullstage');
    buildMode.open(el.modeView, buildToken, new Map(state.parts.map(p => [p.id, formatPartLabel(p)])));
    return;
  }
  el.modeView.replaceChildren();

  if (activeMode === 'try') {
    exitRf3dMode();
    el.modeView.classList.remove('is-fullstage');
    el.viewbar.hidden = true;
    try {
      if (!viewport) throw new Error('Load a model to start Try it.');
      const args=mod?.context?.params;
      closeTry = openTry(el.modeView, viewport, {
        model:[state.activeModel?.label,state.spine?.projectName].filter(Boolean).join(' '),
        task:typeof args?.tryTask==='string'?args.tryTask:undefined,
        environment:typeof args?.tryEnvironment==='string'?args.tryEnvironment:undefined,
        profile:typeof args?.tryProfile==='string'?args.tryProfile:undefined,
      });
    } catch (error) {
      el.modeView.textContent = error instanceof Error ? error.message : 'Could not open simulation.';
    }
    return;
  }

  // Study / Simulation / Wiring / Electronics tab view
  const allTabs = getVisibleStudyTabs();
  const study = allTabs.find(st => st.id === activeMode);
  if (!study) {
    el.modeView.hidden = true;
    el.modeView.classList.remove('is-fullstage');
    el.viewbar.hidden = false;
    return;
  }

  const isRf3d = study.adapter === 'rf_network' || study.adapter === 'electromagnetics' || study.adapter === 'antenna_analysis';
  if (isRf3d) {
    el.modeView.hidden = true;
    el.modeView.classList.remove('is-fullstage');
    el.viewbar.hidden = false;
    enterRf3dMode(study);
    return;
  }
  exitRf3dMode();

  if (study.adapter === 'solver_plot' && !study.stale) {
    el.modeView.classList.remove('is-fullstage');
    closeField = openField(el.modeView, viewport, study.metrics.result, study.createdAt, escHtml, () => {
      activeMode = 'editor';
      renderModeBar();
      renderModeView();
    }, async values=>{
      const token = buildToken, seq = state.loadSeq;
      let run = await mod.rpc('viewer.solverRun',{token,id:study.id,date:study.createdAt,values});
      while (run.pending) {
        await new Promise(resolve=>setTimeout(resolve,800));
        if (seq!==state.loadSeq) return;
        run = await mod.rpc('viewer.solverRun',{token,poll:run.id});
      }
      if (run.error) throw Error(run.error);
      if (token!==buildToken || seq!==state.loadSeq) return;
      projectStudies = [...projectStudies.filter(s=>s.adapter!=='solver_plot'),...run.studies];
      renderModeBar();
      if (el.modeView?.classList.contains('field-mode')) renderModeView();
    });
    if (closeField) { el.viewbar.hidden = true; return; }
  }
  const isCircuit = study.adapter === 'circuit_view';
  el.modeView.classList.add('is-fullstage');
  el.viewbar.hidden = true;

  const badgeClass = study.verificationStatus === 'pass' ? 'is-pass' : study.verificationStatus === 'fail' ? 'is-fail' : '';
  const badgeText = study.badgeLabel || study.verificationStatus || study.status || 'ready';
  const bodyHtml = study.adapter === 'solver_plot'
    ? renderSolverStudy(study.metrics.result, study.createdAt, !!study.stale, escHtml)
    : renderStudyBodyHtml(study);

  el.modeView.innerHTML = `
    <div class="sc-mv-head">
      <span class="sc-mv-title">${escHtml(study.label)}</span>
      <div style="display:flex;align-items:center;gap:6px">
        <span class="sc-mv-badge ${badgeClass}">${escHtml(badgeText)}</span>
        <button type="button" class="sc-mv-close" id="mv-close-btn" title="Close">×</button>
      </div>
    </div>
    ${bodyHtml}
  `;
  if (study.adapter === 'solver_plot') {
    el.modeView.scrollTop = 0;
    bindSolverPlots(el.modeView, study.metrics.result);
  }

  el.modeView.querySelector('#mv-close-btn')?.addEventListener('click', () => {
    activeMode = 'editor';
    renderModeBar();
    renderModeView();
  });
  const harness = el.modeView.querySelector<HTMLElement>('.sc-harness');
  const live = liveWiring;
  const physical = live?.reply.physical ?? activeElectronics?.wiring?.physical;
  if (study.adapter === 'wiring_harness' && harness && physical?.ports && physical.features &&
      [physical.routes, physical.obstacles, physical.steps, physical.issues, physical.unchecked].every(Array.isArray)) {
    closeWiring = mountWiring(harness, physical, async (action, patch) => {
      if (!live || live !== liveWiring || live.seq !== state.loadSeq) throw new Error('Read-only wiring snapshot.');
      if (pendingWiringSave) throw new Error('A wiring change is still saving.');
      const {projectPath} = live;
      // Never submit a form against a deleted, replaced or externally edited source.
      const save = async () => {
        const latest = await mod.rpc<WiringReply>('wiringEdit', {workspaceId: state.workspaceId, projectPath, action: 'inspect'});
        if (latest.error || JSON.stringify(latest.document) !== JSON.stringify(live.reply.document) ||
            live.seq !== state.loadSeq || !harness.isConnected) {
          throw new Error('Harness changed. Reload the model before editing.');
        }
        return mod.rpc<WiringReply>('wiringEdit', {workspaceId: state.workspaceId, projectPath, action, patch, expectedRevision: live.reply.revision});
      };
      try {
        pendingWiringSave = save();
        const result = await pendingWiringSave;
        if (!result?.physical || result.error) throw new Error(result?.error || 'No physical routing returned.');
        if (live === liveWiring && live.seq === state.loadSeq) {
          live.reply = result;
          cadWiring?.show(result.physical, result.document);
          if (action === 'repair' && !result.changed) throw new Error('No improvement found. The route was not changed.');
          // A tab reopened during the write mounted the previous document.
          if (!harness.isConnected && activeMode === study.id) renderModeView();
        }
        return result.physical;
      } finally {
        pendingWiringSave = undefined;
      }
    });
    if (!live) {
      el.modeView.querySelectorAll<HTMLElement>('.wr-tools, .wr-editor').forEach(node => node.style.display = 'none');
    }
  }
  if (isCircuit) {
    wireCircuitViewport(el.modeView);
    const spice = projectStudies.find(st => st.adapter === 'circuit_sim');
    const results = el.modeView.querySelector('.sc-spice-results');
    if (results && spice) simulationAction(results, studyIssue(spice), spice.adapter, spice.label, spice.id);
  } else if (study.adapter !== 'wiring_harness' && study.adapter !== 'solver_plot') {
    simulationAction(el.modeView, studyIssue(study), study.adapter, study.label, study.id);
  }
  el.modeView.querySelectorAll<HTMLElement>('[data-ref]').forEach(node => {
    node.addEventListener('click', () => {
      const ref = node.dataset.ref;
      if (ref) {
        activeMode = 'editor';
        renderModeBar();
        renderModeView();
        focusPartByRef(ref);
      }
    });
  });
}

function renderModeBar() {
  const native = isNative();
  el.modebar?.classList.toggle('is-native', native);
  if (el.studyAddBtn) el.studyAddBtn.hidden = native;
  if (el.revPill) el.revPill.hidden = native;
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
    const index = projectRevisions.findIndex(r => r.id === (selectedRevision ?? headRevisionId));
    el.revPill.textContent = `v${projectRevisionCount - Math.max(0, index)}${currentGeometry ? ' · current geometry' : ''}`;
    el.revPill.title = currentGeometry ? 'Historical part data on current geometry' : 'Switch revision';
  }
  el.modebar?.querySelectorAll<HTMLButtonElement>('.sc-mode-btn[data-mode]').forEach(btn => {
    const isDisabled = btn.classList.contains('is-disabled') || btn.getAttribute('aria-disabled') === 'true';
    btn.classList.toggle('is-active', !isDisabled && btn.dataset.mode === activeMode);
  });
  if (el.studyTabs) {
    el.studyTabs.replaceChildren();
    if (native && !liveWiring) return;

    // Curate at most 3 key FEA simulation tabs for the top bar:
    // deduplicate by caseKey || normalized(caseLabel) (keeping newest per key),
    // preferring featured !== false while keeping non-featured / historical runs in the '+' popover.
    const hasOptimized = simRuns.some(r => /optimized/i.test(r.caseLabel || ''));
    const seenSimKeys = new Set<string>();
    const primarySimRuns: SimulationRunSummary[] = [];
    const fallbackSimRuns: SimulationRunSummary[] = [];
    for (const run of simRuns) {
      const key = getSimCaseKey(run);
      if (seenSimKeys.has(key)) continue;
      seenSimKeys.add(key);
      if (run.featured === false) {
        fallbackSimRuns.push(run);
        continue;
      }
      const rawLabel = (run.caseLabel || run.runId).trim();
      const isDiagnostic = /convergence|refined|\btest\b/i.test(rawLabel);
      const isSupersededBaseline = hasOptimized && /\bbaseline\b/i.test(rawLabel);
      if (!isDiagnostic && !isSupersededBaseline) {
        primarySimRuns.push(run);
      } else {
        fallbackSimRuns.push(run);
      }
    }
    const visibleSimRuns = (primarySimRuns.length > 0 ? primarySimRuns : fallbackSimRuns).slice(0, 3);
    if (
      activeMode === 'simulation' &&
      activeSimRunId &&
      !visibleSimRuns.some(r => r.runId === activeSimRunId)
    ) {
      const activeRun = simRuns.find(r => r.runId === activeSimRunId);
      if (activeRun) visibleSimRuns.push(activeRun);
    }

    const formatSimTabLabel = (label: string): string =>
      label
        .replace(/\s*\([^)]*\/side\)/gi, '')
        .replace(/^Optimized\s+/i, '')
        .trim() || label;

    for (const run of visibleSimRuns) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = activeMode === 'simulation' && activeSimRunId === run.runId;
      btn.className = `sc-study-tab${isSelected ? ' is-active' : ''}`;
      const dotTone = run.stale ? 'is-warn' : run.passedMargin === true ? 'is-pass' : run.passedMargin === false ? 'is-fail' : 'is-warn';
      const sfTip = typeof run.safetyFactor === 'number' ? ` · SF ${run.safetyFactor.toFixed(2)}` : '';
      btn.title = `${run.caseLabel}${sfTip} (${run.runId})`;
      btn.innerHTML = `<span>${escHtml(formatSimTabLabel(run.caseLabel))}</span><span class="sc-study-dot ${dotTone}"></span>`;
      btn.addEventListener('click', () => {
        if (activeMode === 'simulation' && activeSimRunId === run.runId) {
          activeMode = 'editor';
          exitSimulationMode();
          closeModePopover();
          renderModeBar();
          renderModeView();
          return;
        }
        const wasSim = activeMode === 'simulation';
        activeMode = 'simulation';
        closeModePopover();
        renderModeView();
        if (wasSim) {
          void selectSimulationRun(run.runId);
        } else {
          void enterSimulationMode(run.runId);
        }
      });
      el.studyTabs.appendChild(btn);
    }

    // Render non-FEA study tabs (or fallback Structural FEA tab when no fea-field.json runs exist yet)
    for (const st of getVisibleStudyTabs()) {
      const isStructural = st.adapter === 'structural_analysis' || /\bfea\b|structural/i.test(st.label);
      if (isStructural && visibleSimRuns.length > 0) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sc-study-tab${activeMode === st.id ? ' is-active' : ''}`;
      btn.dataset.studyId = st.id;
      const dotTone = st.verificationStatus === 'pass' ? 'is-pass' : st.verificationStatus === 'fail' ? 'is-fail' : 'is-warn';
      btn.innerHTML = `<span>${escHtml(st.label)}</span><span class="sc-study-dot ${dotTone}"></span>`;
      btn.addEventListener('click', () => {
        const prevMode = activeMode;
        if (isStructural) {
          activeMode = 'simulation';
          closeModePopover();
          renderModeBar();
          renderModeView();
          void enterSimulationMode(st.id);
          return;
        }
        activeMode = activeMode === st.id ? 'editor' : st.id;
        if (prevMode === 'simulation') exitSimulationMode();
        closeModePopover();
        renderModeBar();
        renderModeView();
      });
      el.studyTabs.appendChild(btn);
    }
  }
}

el.modebar?.querySelectorAll<HTMLButtonElement>('.sc-mode-btn[data-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.classList.contains('is-disabled') || btn.getAttribute('aria-disabled') === 'true') {
      closeModePopover();
      showModeToast('Not implemented yet', btn);
      return;
    }
    const nextMode = (btn.dataset.mode as 'editor' | 'simulation' | 'try' | 'build') || 'editor';
    const prevMode = activeMode;
    if (nextMode === prevMode) return;
    activeMode = nextMode;
    closeModePopover();
    if (prevMode === 'simulation' && nextMode !== 'simulation') {
      exitSimulationMode();
    }
    renderModeBar();
    renderModeView();
    if (nextMode === 'simulation') {
      void enterSimulationMode();
    }
  });
});

el.projectPill?.addEventListener('click', ev => {
  ev.stopPropagation();
  if (!el.modebarPopover || state.projects.length === 0) return;
  if (!el.modebarPopover.hidden && el.modebarPopover.dataset.kind === 'projects') {
    closeModePopover();
    return;
  }
  el.modebarPopover.dataset.kind = 'projects';
  el.modebarPopover.classList.add('is-left');
  el.modebarPopover.hidden = false;
  el.modebarPopover.innerHTML = `<div class="sc-pop-title">Workspace Projects (${state.projects.length})</div>${
    state.projects
      .map(p => {
        const isActive = p.path === state.selectedProjectPath;
        const style = isActive ? ' style="color:#fff;font-weight:600"' : '';
        const sub = isActive ? 'Active ✓' : (p.modelCount ? `${p.modelCount} model${p.modelCount === 1 ? '' : 's'}` : 'Project');
        return `<button type="button" class="sc-pop-item" data-project-path="${escHtml(p.path)}"${style}><span>${escHtml(p.name)}</span><span class="sc-pop-sub">${escHtml(sub)}</span></button>`;
      })
      .join('')
  }`;
  el.modebarPopover.querySelectorAll<HTMLButtonElement>('[data-project-path]').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextPath = btn.dataset.projectPath;
      closeModePopover();
      if (!nextPath || nextPath === state.selectedProjectPath) return;
      exitRf3dMode();
      exitSimulationMode();
      void mod.rpc('project.select', {workspaceId: state.workspaceId || undefined, path: nextPath}).catch(() => {});
      void discoverAndLoad({projectPath: nextPath});
    });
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
        const badge = isNative(m) ? 'SC' : /\.kicad_pcb$/i.test(m.gltfPath)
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
  el.modebarPopover.innerHTML = `<div class="sc-pop-title">Revisions</div>${
    projectRevisions.length
      ? projectRevisions.map((r, i) => {
          const active = (selectedRevision ?? headRevisionId) === r.id;
          return `<button type="button" class="sc-pop-item" data-revision="${i}" aria-pressed="${active}"><span>${escHtml(r.message || 'Untitled revision')}</span><span class="sc-pop-sub">${active ? '✓ ' : ''}v${projectRevisionCount - i}</span></button>`;
        }).join('')
      : '<div class="sc-pop-item"><span class="sc-pop-sub">No revisions yet</span></div>'
  }`;
  el.modebarPopover.querySelectorAll<HTMLButtonElement>('[data-revision]').forEach((btn, i) => {
    const revisionId = projectRevisions[i].id === headRevisionId ? undefined : projectRevisions[i].id;
    btn.addEventListener('click', () => {
      closeModePopover();
      if (state.activeModel && revisionId !== selectedRevision) {
        void loadModel(state.activeModel, {revisionId, preserveCamera: true});
      }
    });
  });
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
    <button type="button" class="sc-pop-item" id="pop-copy-path"><span>Copy model path</span><span class="sc-pop-sub">${isNative() ? 'SC' : 'GLB'}</span></button>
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
  const allSimItems = simRuns.slice(0, 30);
  const seenPopKeys = new Set<string>();
  const simSectionHtml = allSimItems.length
    ? `<div class="sc-pop-title">All FEA Runs (${simRuns.length})</div>` +
      allSimItems
        .map(r => {
          const key = getSimCaseKey(r);
          const isHistorical = seenPopKeys.has(key);
          seenPopKeys.add(key);
          const sf = typeof r.safetyFactor === 'number' ? `SF ${r.safetyFactor.toFixed(1)}` : r.analysisType;
          const tag = r.featured === false ? ' · hidden' : isHistorical ? ' · prev' : '';
          return `<button type="button" class="sc-pop-item" data-open-sim="${escHtml(r.runId)}" title="${escHtml(r.runId)}"><span>${escHtml(r.caseLabel)}</span><span class="sc-pop-sub">${escHtml(sf + tag)}</span></button>`;
        })
        .join('')
    : '';
  el.modebarPopover.innerHTML = `
    ${simSectionHtml}
    <div class="sc-pop-title">Add Study / View</div>
    <button type="button" class="sc-pop-item" data-new-study="geometry_check"><span>Interference check</span><span class="sc-pop-sub">B-Rep</span></button>
    <button type="button" class="sc-pop-item" data-new-study="fdm_dfm"><span>FDM print DFM</span><span class="sc-pop-sub">PrusaSlicer</span></button>
    <button type="button" class="sc-pop-item" data-new-study="structural_analysis"><span>Structural FEA</span><span class="sc-pop-sub">CalculiX</span></button>
    <button type="button" class="sc-pop-item" data-new-study="wiring_harness"><span>Wiring harness</span><span class="sc-pop-sub">Ampacity</span></button>
    <button type="button" class="sc-pop-item" data-new-study="circuit_sim"><span>SPICE circuit sim</span><span class="sc-pop-sub">ngspice</span></button>
    <button type="button" class="sc-pop-item" data-new-study="rf_network"><span>RF network</span><span class="sc-pop-sub">S-param</span></button>
  `;
  el.modebarPopover.querySelectorAll<HTMLButtonElement>('[data-open-sim]').forEach(b => {
    b.addEventListener('click', () => {
      const rid = b.dataset.openSim;
      closeModePopover();
      if (!rid) return;
      const wasSim = activeMode === 'simulation';
      activeMode = 'simulation';
      renderModeView();
      if (wasSim) {
        void selectSimulationRun(rid);
      } else {
        void enterSimulationMode(rid);
      }
    });
  });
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

interface StudyTabEntry extends StudyMeta {
  badgeLabel?: string;
}

let activeCircuitSubView: 'pcb' | 'schematic' | 'spice' = 'pcb';

function getVisibleStudyTabs(): StudyTabEntry[] {
  const tabs: StudyTabEntry[] = [];
  const seenAdapters = new Set<string>();
  const data = activeElectronics;
  const wiring = data?.wiring;
  const wiringStatus = liveWiring ? 'live' : wiring?.errors > 0 ? 'fail' : 'snapshot';
  const wiringBadge = liveWiring ? 'Live · electronics/harness.yaml' : !wiring ? 'Last run' :
    wiring?.errors > 0 ? `Last run · ${wiring.errors} errors` : 'Last run · read only';

  if (data?.circuit?.pcbSvg || data?.circuit?.schematicSvg || data?.spice) {
    tabs.push({
      id: 'elec:circuit',
      adapter: 'circuit_view',
      label: 'Circuit',
      status: 'succeeded',
      verificationStatus: 'pass',
      badgeLabel: data.pcb ? `${data.pcb.footprints?.length || 0} parts · ${data.pcb.nets?.length || 0} nets` : data.spice ? 'SPICE' : '2D',
      createdAt: '',
      metrics: {},
    });
  }

  for (const st of projectStudies) {
    // KiCad ERC/DRC belongs to agent self-correction, not user-facing tabs
    if (st.adapter === 'circuit_sim' && tabs.some(tab => tab.adapter === 'circuit_view')) continue;
    if (st.adapter === 'pcb_design' || st.adapter === 'pcb_dfm') continue;
    // Merge rf_network + electromagnetics into one unified RF / EM Field tab when both exist
    if (st.adapter === 'rf_network' && projectStudies.some(x => x.adapter === 'electromagnetics')) continue;
    seenAdapters.add(st.adapter);
    let verificationStatus = st.verificationStatus;
    let badgeLabel: string | undefined = st.adapter === 'solver_plot' ? 'Simulation only' : undefined;
    let label = st.label;
    if (st.adapter === 'wiring_harness') {
      verificationStatus = wiringStatus;
      badgeLabel = wiringBadge;
    } else if (st.adapter === 'electromagnetics' || st.adapter === 'rf_network') {
      label = data?.farfield ? 'RF field' : st.label;
      verificationStatus = st.status === 'succeeded' ? 'pass' : verificationStatus;
      badgeLabel = st.status === 'succeeded' ? 'PASS' : undefined;
    }
    const issue = st.adapter === 'wiring_harness' ? '' : studyIssue(st);
    if (issue) {
      verificationStatus = 'unverified';
      badgeLabel = 'Review';
    }
    tabs.push({...st, label, verificationStatus, badgeLabel});
  }

  if ((wiring || liveWiring) && !seenAdapters.has('wiring_harness')) {
    tabs.push({
      id: 'elec:wiring',
      adapter: 'wiring_harness',
      label: 'Wiring harness',
      status: liveWiring ? 'live' : 'succeeded',
      verificationStatus: wiringStatus,
      badgeLabel: wiringBadge,
      createdAt: '',
      metrics: {},
    });
  }
  if (data?.rf && !seenAdapters.has('rf_network') && !seenAdapters.has('electromagnetics')) {
    tabs.push({
      id: 'elec:rf',
      adapter: 'rf_network',
      label: 'RF network',
      status: 'succeeded',
      verificationStatus: 'pass',
      badgeLabel: 'PASS',
      createdAt: '',
      metrics: data.rf,
    });
  }
  if (data?.antenna && !seenAdapters.has('antenna_analysis')) {
    tabs.push({
      id: 'elec:antenna',
      adapter: 'antenna_analysis',
      label: 'Antenna sim',
      status: 'succeeded',
      verificationStatus: 'pass',
      badgeLabel: 'PASS',
      createdAt: '',
      metrics: data.antenna,
    });
  }
  return tabs;
}

function renderMetricsGridHtml(title: string, metrics: Record<string, any>): string {
  const entries = Object.entries(metrics || {});
  if (!entries.length) return '';
  const cards = entries.map(([k, v]) => {
    const rawVal = v && typeof v === 'object' && 'value' in v ? v.value : v;
    const val = typeof rawVal === 'number' ? rawVal.toFixed(2) : String(rawVal);
    const unit = v && typeof v === 'object' && v.unit && v.unit !== 'dimensionless' ? ' ' + v.unit : '';
    return `<div class="sc-rf-hero-card"><div class="sc-rf-hero-label">${escHtml(k.replace(/_/g, ' '))}</div><div class="sc-rf-hero-val">${escHtml(val + unit)}</div></div>`;
  });
  return `<div class="sc-elec-section"><div class="sc-elec-section-title">${escHtml(title)}</div><div class="sc-rf-hero-grid">${cards.join('')}</div></div>`;
}

function renderPcbSummaryHtml(pcb: Record<string, any>): string {
  const parts: string[] = [];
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
  return parts.join('');
}

function renderStudyBodyHtml(study: StudyTabEntry): string {
  const data = activeElectronics;
  const parts: string[] = [];

  if (study.adapter === 'circuit_view' && data) {
    const c = data.circuit || {};
    const simulation = projectStudies.find(st => st.adapter === 'circuit_sim');
    const views = [
      {id: 'pcb', label: 'PCB layout', available: c.pcbSvg},
      {id: 'schematic', label: 'Schematic', available: c.schematicSvg},
      {id: 'spice', label: 'SPICE', available: data.spice || simulation},
    ] as const;
    const available = views.filter(view => view.available);
    const current = available.find(view => view.id === activeCircuitSubView) || available[0];
    if (!current) return '';
    activeCircuitSubView = current.id;
    const switcher = `<div class="sc-circuit-seg" role="group" aria-label="Circuit view">${available.map(view =>
      `<button type="button" class="sc-circuit-seg-btn ${view === current ? 'is-active' : ''}" aria-pressed="${view === current}" data-circuit-view="${view.id}">${view.label}</button>`
    ).join('')}</div>`;
    if (current.id === 'spice') {
      const result = simulation || {...study, adapter: 'circuit_sim'};
      return `<div class="sc-circuit-toolbar">${switcher}
        <span class="sc-study-note">ngspice · ${escHtml(simulation?.status || 'Saved results')}</span></div>
        <div class="sc-spice-results">${renderStudyBodyHtml(result)}</div>`;
    }
    const showSch = current.id === 'schematic';
    const svgHtml = current.available;
    const pcb = data.pcb;
    const pills: string[] = [];
    if (pcb) {
      pills.push(`<span class="sc-elec-pill">${pcb.outlineMm.width.toFixed(0)} × ${pcb.outlineMm.height.toFixed(0)} mm</span>`);
      pills.push(`<span class="sc-elec-pill">${pcb.copperLayers.length} layers</span>`);
      pills.push(`<span class="sc-elec-pill">${pcb.nets.length} nets</span>`);
    }
    return `
      <div class="sc-circuit-toolbar">
        ${switcher}
        <div class="sc-elec-pills">${pills.join('')}</div>
        <div class="sc-circuit-zoom">
          <button type="button" class="sc-circuit-zoom-btn" data-cz="out">−</button>
          <span id="circuit-zoom-label" style="font-size:11.5px;color:#aeb5bf;min-width:42px;text-align:center">100%</span>
          <button type="button" class="sc-circuit-zoom-btn" data-cz="in">+</button>
          <button type="button" class="sc-circuit-zoom-btn" data-cz="fit">Fit</button>
        </div>
      </div>
      <div class="sc-circuit-canvas ${showSch ? 'is-schematic' : ''}" id="circuit-canvas">
        <div class="sc-circuit-stage" id="circuit-stage">${svgHtml}</div>
      </div>
    `;
  }

  if (study.adapter === 'wiring_harness' && liveWiring && !data?.wiring) {
    return '<div class="sc-harness"><div class="sc-elec-empty">No saved electrical report. Run the wiring harness study to check the current design.</div></div>';
  }
  if (study.adapter === 'wiring_harness' && data?.wiring) {
    const w = data.wiring;
    const fmt = (value: unknown, unit: string) => typeof value === 'number' ? value + unit : '—';
    const rows = (w.wires || []).map((wire: any) => {
      const color = String(wire.color || '').toLowerCase();
      const stroke = /^[a-z]+$/.test(color) && CSS.supports('color', color) ? color : 'var(--sc-text-muted)';
      const drop = typeof wire.voltage_drop_pct === 'number' ? wire.voltage_drop_pct.toFixed(3) + '%' : '—';
      const specs = [
        ['Color', color], ['Length', fmt(wire.length_m, ' m')], ['Voltage', fmt(wire.voltage_v, ' V')],
        ['Current', fmt(wire.current_a, ' A')], ['Ampacity', fmt(wire.ampacity_a, ' A')],
        ['Resistance', fmt(wire.resistance_ohm, ' Ω')], ['Drop', fmt(wire.voltage_drop_v, ' V')],
      ];
      return `<details class="sc-wire">
        <summary>
          <span class="sc-wire-id">${escHtml(wire.id)}</span>
          <span class="sc-wire-route"><span>${escHtml(wire.from_pin)}</span>
            <strong style="--wire:${stroke}">${escHtml(wire.label || color || 'Wire')}</strong>
            <span>${escHtml(wire.to_pin)}</span></span>
          <span>${escHtml(wire.awg ?? '—')} AWG</span><span>${drop}</span>
          <span class="sc-mv-badge ${wire.status === 'pass' ? 'is-pass' : wire.status === 'fail' ? 'is-fail' : ''}">${escHtml(wire.status || 'Unknown')}</span>
        </summary>
        <dl>${specs.map(([name, value]) => `<div><dt>${name}</dt><dd>${escHtml(value || '—')}</dd></div>`).join('')}</dl>
      </details>`;
    }).join('');
    const steps = data.traveler?.steps || [];
    return `<div class="sc-harness">
      <div class="sc-elec-section-title">Last saved wiring study · not a live electrical check</div>
      <div class="sc-harness-summary">
        <span><b>${escHtml(w.wireCount ?? w.wires?.length ?? 0)}</b> wires</span><span><b>${escHtml(w.connectorCount ?? 0)}</b> connectors</span>
        <span><b>${typeof w.maxVoltageDropPct === 'number' ? w.maxVoltageDropPct.toFixed(3) : '—'}%</b> max voltage drop</span>
      </div>
      <div class="sc-wire-head"><span>ID</span><span>From · Signal · To</span><span>Gauge</span><span>V-drop</span><span>Status</span></div>
      ${rows || '<div class="sc-elec-empty">No wires recorded.</div>'}
      ${w.svg ? `<details class="sc-wire-extra"><summary>Source diagram</summary><div class="sc-fullstage-svg"><img alt="Harness source diagram" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(String(w.svg))}"></div></details>` : ''}
      ${steps.length ? `<details class="sc-wire-extra"><summary>Bench checks (${steps.length})</summary>${steps.map((st: any) =>
        `<div class="sc-elec-diag-item"><strong>${escHtml(st.step_id)} · ${escHtml(st.requirement_id)}</strong><div class="sc-elec-diag-meta">${escHtml(st.instrument_label)} · ${escHtml(st.description)}</div></div>`
      ).join('')}</details>` : ''}
    </div>`;
  }

  if (study.adapter === 'pcb_design') {
    const diag = data?.diagnostics;
    const leftParts: string[] = [];
    if (diag) {
      leftParts.push('<div class="sc-elec-pills">');
      leftParts.push(`<span class="sc-elec-pill ${diag.ercErrors ? 'is-err' : 'is-ok'}">ERC Errors: ${diag.ercErrors}</span>`);
      leftParts.push(`<span class="sc-elec-pill ${diag.drcErrors ? 'is-err' : 'is-ok'}">DRC Errors: ${diag.drcErrors}</span>`);
      leftParts.push(`<span class="sc-elec-pill ${diag.unconnected ? 'is-warn' : 'is-ok'}">Unconnected: ${diag.unconnected}</span>`);
      leftParts.push(`<span class="sc-elec-pill">Total: ${diag.total}</span>`);
      leftParts.push('</div>');
      if ((diag.items || []).length > 0) {
        leftParts.push('<div class="sc-elec-section"><div class="sc-elec-section-title">Actionable Violations (click to focus in 3D)</div>');
        for (const item of (diag.items || []).slice(0, 30)) {
          const sevCls = item.severity === 'error' ? 'is-err' : 'is-warn';
          const firstIt = item.items?.[0];
          const refMatch = firstIt?.description?.match(/\bof\s+([A-Z]+[0-9]+)\b/);
          const refAttr = refMatch ? ` data-ref="${escHtml(refMatch[1])}"` : '';
          const metaBits: string[] = [item.source.toUpperCase(), item.type];
          if (firstIt?.net) metaBits.push(`net:${firstIt.net}`);
          if (firstIt?.layer) metaBits.push(firstIt.layer);
          if (firstIt?.pos_mm) metaBits.push(`(${firstIt.pos_mm.x}, ${firstIt.pos_mm.y}) mm`);
          leftParts.push(`<div class="sc-elec-diag-item ${sevCls}"${refAttr}><div><strong>${escHtml(item.description || item.type)}</strong></div><div class="sc-elec-diag-meta">${escHtml(metaBits.join(' · '))}</div></div>`);
        }
        leftParts.push('</div>');
      }
    }
    const rightHtml = data?.pcb ? renderPcbSummaryHtml(data.pcb) : '';
    if (leftParts.length && rightHtml) {
      return `<div class="sc-fullstage-grid"><div class="sc-fullstage-col">${leftParts.join('')}</div><div class="sc-fullstage-col">${rightHtml}</div></div>`;
    }
    if (leftParts.length || rightHtml) return leftParts.join('') + rightHtml;
  }

  if (study.adapter === 'pcb_bom' && data?.pcb) {
    return renderPcbSummaryHtml(data.pcb);
  }

  if (study.adapter === 'rf_network') {
    const rfMetrics = data?.rf || study.metrics;
    if (rfMetrics && Object.keys(rfMetrics).length) {
      return renderMetricsGridHtml('RF Link Budget & Receiver Cascade', rfMetrics);
    }
  }

  if (study.adapter === 'antenna_analysis') {
    const antMetrics = data?.antenna || study.metrics;
    if (antMetrics && Object.keys(antMetrics).length) {
      return renderMetricsGridHtml('Antenna Analysis (NEC2)', antMetrics);
    }
  }

  if (study.adapter === 'circuit_sim') {
    const sp = data?.spice;
    const meas = (sp?.measurements || {}) as Record<string, number>;
    const op = (sp?.operatingPoint || {}) as Record<string, number>;
    const sections: string[] = [];

    const hasRfMeas = typeof meas.vout_1694m === 'number' && typeof meas.vlna_1694m === 'number';
    if (hasRfMeas) {
      const toDb = (v: number) => 20 * Math.log10(Math.max(Math.abs(v), 1e-12));
      const netGainDb = toDb(meas.vout_1694m);
      const lnaGainDb = toDb(meas.vlna_1694m);
      const sawIlDb = lnaGainDb - netGainDb;
      const fPeakGhz = typeof meas.f_peak_hz === 'number' ? meas.f_peak_hz / 1e9 : null;
      const rej900Db = typeof meas.vout_900m === 'number' ? netGainDb - toDb(meas.vout_900m) : null;
      const rej2400Db = typeof meas.vout_2400m === 'number' ? netGainDb - toDb(meas.vout_2400m) : null;
      const cards = [
        {label: 'Passband Peak', val: fPeakGhz === null ? '—' : `${fPeakGhz.toFixed(4)} GHz`},
        {label: 'Net Frontend Gain', val: `${netGainDb.toFixed(2)} dB`},
        {label: 'LNA Stage Gain (U1)', val: `${lnaGainDb.toFixed(2)} dB`},
        {label: 'SAW Filter IL (FL1)', val: `${sawIlDb.toFixed(2)} dB`},
        ...(rej900Db !== null ? [{label: '900 MHz Rejection', val: `${rej900Db.toFixed(1)} dB`}] : []),
        ...(rej2400Db !== null ? [{label: '2.4 GHz Rejection', val: `${rej2400Db.toFixed(1)} dB`}] : []),
      ];
      const samples = [['900 MHz', meas.vout_900m], ['1.694 GHz', meas.vout_1694m], ['2.4 GHz', meas.vout_2400m]] as const;
      const points = samples.filter(([, v]) => Number.isFinite(v)).map(([freq, v]) => ({freq, db: toDb(v)}));
      const min = Math.min(0, ...points.map(p => p.db));
      const range = Math.max(0, ...points.map(p => p.db)) - min || 1;
      sections.push(`<div class="sc-mv-section">
        <div class="sc-mv-section-title">RF front end · AC analysis</div>
        <div class="sc-mv-metrics">${cards.map(c => `<div class="sc-mv-metric"><div class="sc-mv-metric-label">${escHtml(c.label)}</div><div class="sc-mv-metric-val">${escHtml(c.val)}</div></div>`).join('')}</div>
        <div class="sc-mv-section-title">Output gain · simulated samples</div>
        ${points.map(({freq, db}) => `<div class="sc-sample"><span>${freq}</span><div style="--zero:${-min / range * 100}%"><i style="margin-left:${(Math.min(0, db) - min) / range * 100}%;width:${Math.abs(db) / range * 100}%"></i></div><span>${db.toFixed(2)} dB</span></div>`).join('')}
      </div>`);
    } else if (Object.keys(meas).length) {
      sections.push(renderMetricsGridHtml('SPICE AC / Transient Measurements', meas));
    }

    if (Object.keys(op).length) {
      const dcCards: Array<{label: string; val: string}> = [];
      for (const [k, v] of Object.entries(op)) {
        if (k.includes('#branch')) {
          const ma = Math.abs(v) * 1000;
          if (ma < 0.1) continue;
          const label = k.startsWith('e_ldo') ? '3.3V Rail Draw (I_LDO)' : k.replace('#branch', ' current');
          dcCards.push({label, val: `${ma.toFixed(1)} mA`});
        } else {
          dcCards.push({label: k.toUpperCase(), val: `${v.toFixed(3)} V`});
        }
      }
      if (typeof op['e_ldo#branch'] === 'number' && typeof op['vbus_5v'] === 'number') {
        const pW = Math.abs(op['e_ldo#branch']) * op['vbus_5v'];
        dcCards.push({label: 'Estimated LDO input power', val: `${pW.toFixed(2)} W`});
      }
      sections.push(`<div class="sc-mv-section">
        <div class="sc-mv-section-title">DC operating point</div>
        <div class="sc-mv-metrics">${dcCards.map(c => `<div class="sc-mv-metric"><div class="sc-mv-metric-label">${escHtml(c.label)}</div><div class="sc-mv-metric-val">${escHtml(c.val)}</div></div>`).join('')}</div>
      </div>`);
    }

    if (sections.length) return sections.join('');
  }

  const metricEntries = Object.entries(study.metrics || {}).slice(0, 12);
  return `<div class="sc-mv-section"><div class="sc-mv-section-title">Metrics</div>${
    metricEntries.length
      ? metricEntries.map(([k, v]) => {
          const val = v && typeof v === 'object' && 'value' in (v as any)
            ? `${(v as any).value} ${(v as any).unit || ''}`.trim()
            : String(v);
          return `<div class="sc-mv-row"><span class="sc-mv-label">${escHtml(k.replace(/_/g, ' '))}</span><span class="sc-mv-val">${escHtml(val)}</span></div>`;
        }).join('')
      : '<div class="sc-mv-row"><span class="sc-mv-label">No metrics recorded</span></div>'
  }</div>`;
}

function wireCircuitViewport(root: HTMLElement): void {
  root.querySelectorAll<HTMLButtonElement>('[data-circuit-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.circuitView as 'pcb' | 'schematic' | 'spice' | undefined;
      if (next && next !== activeCircuitSubView) {
        activeCircuitSubView = next;
        renderModeView();
      }
    });
  });

  const canvas = root.querySelector<HTMLElement>('#circuit-canvas');
  const stage = root.querySelector<HTMLElement>('#circuit-stage');
  const label = root.querySelector<HTMLElement>('#circuit-zoom-label');
  if (!canvas || !stage) return;

  let scale = 1;
  let tx = 0;
  let ty = 0;
  const apply = () => {
    stage.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    if (label) label.textContent = `${Math.round(scale * 100)}%`;
  };

  root.querySelectorAll<HTMLButtonElement>('[data-cz]').forEach(btn => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.cz;
      if (act === 'in') scale = Math.min(8, scale * 1.25);
      else if (act === 'out') scale = Math.max(0.35, scale / 1.25);
      else {
        scale = 1;
        tx = 0;
        ty = 0;
      }
      apply();
    });
  });

  canvas.addEventListener('wheel', ev => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
    scale = Math.max(0.35, Math.min(8, scale * factor));
    apply();
  }, {passive: false});

  let dragging = false;
  let sx = 0;
  let sy = 0;
  canvas.addEventListener('pointerdown', ev => {
    if (ev.button !== 0) return;
    dragging = true;
    sx = ev.clientX - tx;
    sy = ev.clientY - ty;
    canvas.setPointerCapture(ev.pointerId);
  });
  canvas.addEventListener('pointermove', ev => {
    if (!dragging) return;
    tx = ev.clientX - sx;
    ty = ev.clientY - sy;
    apply();
  });
  canvas.addEventListener('pointerup', () => {
    dragging = false;
  });
}

/* ── 3D RF Radiation Pattern & Field Overlay ── */
let rfGroup: THREE.Group | null = null;
let rfWaveRings: Array<{mesh: THREE.Mesh; phase: number}> = [];
let rfAnimRaf: number | null = null;
let rfHudEl: HTMLElement | null = null;
let rfShowLobe = true;
let rfShowWaves = true;
let rfAnimate = true;

let restoreRfLayout: (() => void) | null = null;

function exitRf3dMode(): void {
  restoreRfLayout?.();
  restoreRfLayout = null;
  if (rfAnimRaf !== null) {
    cancelAnimationFrame(rfAnimRaf);
    rfAnimRaf = null;
  }
  rfWaveRings = [];
  if (rfGroup) {
    const vp = getInternalViewport();
    vp.scene.remove(rfGroup);
    disposeThreeGroup(rfGroup);
    rfGroup = null;
    vp.dirty = true;
  }
  if (rfHudEl) {
    rfHudEl.hidden = true;
  }
}

function findAntennaWorldAnchor(): {origin: THREE.Vector3; radius: number} {
  const vp = getInternalViewport();
  const antBox = new THREE.Box3();
  let foundAnt = false;
  vp.modelRoot.updateMatrixWorld(true);
  vp.modelRoot.traverse(obj => {
    if (obj instanceof THREE.Mesh && /ant|patch|radiat/i.test(obj.name || obj.parent?.name || '')) {
      antBox.expandByObject(obj);
      foundAnt = true;
    }
  });
  const modelBox = new THREE.Box3().setFromObject(vp.modelRoot);
  const refBox = foundAnt && !antBox.isEmpty() ? antBox : modelBox;
  const center = refBox.getCenter(new THREE.Vector3());
  const size = refBox.getSize(new THREE.Vector3());
  const modelSize = modelBox.getSize(new THREE.Vector3());
  const maxSpan = Math.max(size.x, size.y, size.z, modelSize.x * 0.45, 0.04);
  // Anchor on top surface of the antenna/radome (+Y in Three.js world space)
  // Viewport is Z-up: anchor right on the top face (+Z) of the patch antenna
  const topZ = foundAnt ? antBox.max.z : modelBox.max.z;
  return {
    origin: new THREE.Vector3(center.x, center.y, topZ),
    radius: maxSpan * 1.65,
  };
}

interface SimulatedFarField {
  solver: string;
  frequency_ghz: number;
  peak_gain_dbi: number;
  directivity_dbi: number;
  s11_min_db: number;
  vswr_min: number;
  radiation_efficiency: number;
  theta_deg: number[];
  phi_deg: number[];
  gain_dbi: number[][];
}

const rfPlaneColors = [0xfef08a, 0x38bdf8];

function buildRfLobeFromSimulation(ff: SimulatedFarField, radius: number): THREE.Group {
  const group = new THREE.Group();
  const nTheta = ff.theta_deg.length;
  const nPhi = ff.phi_deg.length;
  if (nTheta < 2 || nPhi < 2) return group;

  // Find simulated peak dB so we plot exact relative pattern across a 24 dB IEEE dynamic range
  let maxDb = -Infinity;
  for (let i = 0; i < nTheta; i++) {
    const row = ff.gain_dbi[i] || [];
    for (let j = 0; j < nPhi; j++) {
      if (typeof row[j] === 'number' && row[j] > maxDb) maxDb = row[j];
    }
  }
  if (!Number.isFinite(maxDb)) return group;
  group.userData.peakDb = maxDb;
  const dynRangeDb = 24;

  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < nTheta; i++) {
    const theta = (ff.theta_deg[i] * Math.PI) / 180;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    const row = ff.gain_dbi[i] || [];
    for (let j = 0; j < nPhi; j++) {
      const phi = (ff.phi_deg[j] * Math.PI) / 180;
      const relDb = (typeof row[j] === 'number' ? row[j] : maxDb - dynRangeDb) - maxDb;
      const norm = Math.max(0, Math.min(1, (relDb + dynRangeDb) / dynRangeDb));
      const r = radius * norm;
      const x = r * sinT * Math.cos(phi);
      const y = r * sinT * Math.sin(phi);
      const z = r * cosT;
      positions.push(x, y, z);
      const [cr, cg, cb] = sampleStressRainbow(norm);
      colors.push(cr, cg, cb);
    }
  }

  for (let i = 0; i < nTheta - 1; i++) {
    for (let j = 0; j < nPhi - 1; j++) {
      const a = i * nPhi + j;
      const b = a + nPhi;
      indices.push(a, b, a + 1);
      indices.push(b, b + 1, a + 1);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const solidMat = new THREE.MeshPhysicalMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.48,
    roughness: 0.25,
    metalness: 0.05,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const solidMesh = new THREE.Mesh(geo, solidMat);
  solidMesh.name = 'rf_lobe_solid';
  group.add(solidMesh);

  const wireMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    wireframe: true,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
  });
  const wireMesh = new THREE.Mesh(geo, wireMat);
  wireMesh.name = 'rf_lobe_wire';
  group.add(wireMesh);

  // Principal-plane cuts directly from the simulated openEMS phi columns
  const addSimulatedCut = (targetPhiDeg: number, hexColor: number) => {
    let bestJ = 0;
    let bestDiff = Infinity;
    for (let j = 0; j < nPhi; j++) {
      const d = Math.abs(ff.phi_deg[j] - targetPhiDeg);
      if (d < bestDiff) {
        bestDiff = d;
        bestJ = j;
      }
    }
    const phi = (ff.phi_deg[bestJ] * Math.PI) / 180;
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < nTheta; i++) {
      const theta = (ff.theta_deg[i] * Math.PI) / 180;
      const relDb = (ff.gain_dbi[i]?.[bestJ] ?? maxDb - dynRangeDb) - maxDb;
      const norm = Math.max(0, Math.min(1, (relDb + dynRangeDb) / dynRangeDb));
      const r = radius * norm * 1.006;
      pts.push(new THREE.Vector3(r * Math.sin(theta) * Math.cos(phi), r * Math.sin(theta) * Math.sin(phi), r * Math.cos(theta)));
    }
    const cGeo = new THREE.BufferGeometry().setFromPoints(pts);
    const cMat = new THREE.LineBasicMaterial({color: hexColor, transparent: true, opacity: 0.92});
    group.add(new THREE.Line(cGeo, cMat));
  };
  addSimulatedCut(0, rfPlaneColors[0]);   // E-plane cut (yellow)
  addSimulatedCut(90, rfPlaneColors[1]);  // H-plane cut (cyan)

  return group;
}

function enterRf3dMode(study: StudyTabEntry): void {
  exitRf3dMode();
  const vp = getInternalViewport();
  const {origin, radius} = findAntennaWorldAnchor();

  rfGroup = new THREE.Group();
  rfGroup.name = 'rf_field_overlay';
  rfGroup.position.copy(origin);

  const ff = activeElectronics?.farfield as SimulatedFarField | undefined;
  const lobe = ff ? buildRfLobeFromSimulation(ff, radius) : null;
  if (lobe) {
    lobe.visible = rfShowLobe;
    rfGroup.add(lobe);
  }

  // Propagating concentric E-field wavefront rings rising along boresight (+Z skyward)
  rfWaveRings = [];
  const waveCount = ff ? 5 : 0;
  for (let i = 0; i < waveCount; i++) {
    const ringGeo = new THREE.TorusGeometry(radius * 0.36, Math.max(radius * 0.009, 0.0006), 10, 48);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.visible = rfShowWaves;
    rfGroup.add(ringMesh);
    rfWaveRings.push({mesh: ringMesh, phase: i / waveCount});
  }

  vp.scene.add(rfGroup);
  vp.dirty = true;

  // RF inspector
  if (!rfHudEl) {
    rfHudEl = document.createElement('div');
    rfHudEl.className = 'sc-rf-hud';
    rfHudEl.id = 'rf-hud';
    document.getElementById('stage')?.appendChild(rfHudEl);
  }
  const metrics = activeElectronics?.rf || study.metrics || {};
  const fmt = (key: string, fallback: string) => {
    const entry = (metrics as Record<string, any>)[key];
    if (entry == null) return fallback;
    const val = typeof entry === 'object' && 'value' in entry ? entry.value : entry;
    const unit = typeof entry === 'object' && entry.unit && entry.unit !== 'dimensionless' ? ' ' + entry.unit : '';
    return typeof val === 'number' ? `${val.toFixed(2)}${unit}` : String(val);
  };
  const hud = rfHudEl;
  const peak = lobe?.userData.peakDb;
  const readings = [
    ...(ff ? [['Directivity', ff.directivity_dbi.toFixed(2) + ' dBi'], ['S11 minimum', ff.s11_min_db.toFixed(1) + ' dB'], ['VSWR minimum', ff.vswr_min.toFixed(2)]] : []),
    ['Received power', fmt('received_power', '—')], ['Cascade gain', fmt('cascade_gain', '—')],
    ['Noise figure', fmt('cascade_noise_figure', '—')],
  ];
  const margin = metrics.link_margin?.value ?? metrics.link_margin;
  const scale = STRESS_RAMP.map(([t, r, g, b]) =>
    new THREE.Color(r, g, b).getStyle() + ' ' + t * 100 + '%').join(',');
  hud.hidden = false;
  hud.innerHTML = `
    <div class="sc-mv-head">
      <strong>RF field</strong>
      ${ff ? `<span>${ff.frequency_ghz.toFixed(3)} GHz</span>` : ''}
      <button type="button" class="sc-mv-close" id="rf-hud-fold" aria-expanded="true" aria-controls="rf-body" aria-label="Collapse RF panel">−</button>
      <button type="button" class="sc-mv-close" id="rf-hud-close" aria-label="Close RF field">×</button>
    </div>
    <div id="rf-body">
      ${ff && Number.isFinite(peak) ? `
        <div class="sc-rf-caption">${escHtml(ff.solver)}</div>
        <div class="sc-rf-key"><span>Gain (dBi)</span>${rfPlaneColors.map((color, i) => `<span style="--plane-color:${new THREE.Color(color).getStyle()}">${i ? 'H' : 'E'}-plane</span>`).join('')}</div>
        <div class="sc-rf-colorbar" style="background:linear-gradient(90deg, ${scale})"></div>
        <div class="sc-rf-cbar-ticks">${[24, 18, 12, 6, 0].map(drop => `<span>${(peak - drop).toFixed(1)}</span>`).join('')}</div>
        <div class="sc-rf-toggles" role="group" aria-label="Field display">
          <button type="button" id="rf-tog-lobe" aria-pressed="${rfShowLobe}">3D lobe</button>
          <button type="button" id="rf-tog-waves" aria-pressed="${rfShowWaves}" title="Illustrative wavefronts">Waves</button>
          <button type="button" id="rf-tog-anim"></button>
        </div>` : '<p>Run openEMS to display the 3D far field.</p>'}
      ${typeof margin === 'number' ? `<div class="sc-rf-margin">Link margin <strong class="sc-mv-badge ${margin >= 3 ? 'is-pass' : 'is-fail'}">${margin > 0 ? '+' : ''}${margin.toFixed(2)} dB</strong></div>` : ''}
      <dl>${readings.map(([label, value]) => `<div><dt>${label}</dt><dd>${escHtml(value)}</dd></div>`).join('')}</dl>
    </div>`;

  // Reserve space without changing the editor's orbit target or camera distance.
  const originalZoom = vp.camera.zoom;
  const originalInset = vp.inset;
  const body = hud.querySelector<HTMLElement>('#rf-body')!;
  simulationAction(body, studyIssue(study), study.adapter, study.label, study.id);
  const fold = hud.querySelector<HTMLButtonElement>('#rf-hud-fold')!;
  const stage = hud.parentElement!;
  const layout = () => {
    const wide = stage.clientWidth >= 850;
    const expanded = !body.hidden;
    const right = wide && expanded ? hud.offsetWidth + 20 : 0;
    const bottom = !wide && expanded ? hud.offsetHeight : 0;
    vp.camera.zoom = originalZoom * Math.min(0.72, 1 - right / Math.max(1, stage.clientWidth),
      Math.max(0.3, 0.72 - bottom / Math.max(1, stage.clientHeight)));
    vp.setInset({right, top: stage.clientHeight * 0.21, bottom});
    vp.camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(layout);
  observer.observe(stage);
  observer.observe(hud);
  layout();
  restoreRfLayout = () => {
    observer.disconnect();
    vp.camera.zoom = originalZoom;
    vp.setInset(originalInset);
    vp.camera.updateProjectionMatrix();
  };
  fold.onclick = () => {
    body.hidden = !body.hidden;
    fold.textContent = body.hidden ? '+' : '−';
    fold.setAttribute('aria-expanded', String(!body.hidden));
    fold.setAttribute('aria-label', body.hidden ? 'Expand RF panel' : 'Collapse RF panel');
    layout();
  };
  rfHudEl.querySelector('#rf-hud-close')?.addEventListener('click', () => {
    activeMode = 'editor';
    renderModeBar();
    renderModeView();
  });
  const lobeButton = hud.querySelector<HTMLButtonElement>('#rf-tog-lobe');
  const wavesButton = hud.querySelector<HTMLButtonElement>('#rf-tog-waves');
  const playback = hud.querySelector<HTMLButtonElement>('#rf-tog-anim');
  if (lobeButton && wavesButton && playback) {
    const updatePlayback = () => {
      playback.disabled = !rfShowWaves;
      playback.textContent = rfAnimate && rfShowWaves ? 'Pause' : 'Play';
      playback.title = rfShowWaves ? playback.textContent + ' wave animation' : 'Enable Waves to animate';
    };
    updatePlayback();
    lobeButton.onclick = () => {
      rfShowLobe = !rfShowLobe;
      lobeButton.setAttribute('aria-pressed', String(rfShowLobe));
      if (lobe) lobe.visible = rfShowLobe;
      vp.dirty = true;
    };
    wavesButton.onclick = () => {
      rfShowWaves = !rfShowWaves;
      wavesButton.setAttribute('aria-pressed', String(rfShowWaves));
      for (const r of rfWaveRings) r.mesh.visible = rfShowWaves;
      updatePlayback();
      vp.dirty = true;
    };
    playback.onclick = () => {
      rfAnimate = !rfAnimate;
      updatePlayback();
    };
  }

  if (!rfWaveRings.length) return;
  let firstFrame = true;
  // Animate propagating wavefronts smoothly
  let lastTs = performance.now();
  const tick = (now: number) => {
    if (!rfGroup) return;
    const dt = Math.min(0.05, (now - lastTs) / 1000);
    lastTs = now;
    if (rfAnimate && rfShowWaves || firstFrame) {
      firstFrame = false;
      for (const w of rfWaveRings) {
        w.phase = (w.phase + dt * 0.42) % 1;
        const p = w.phase;
        w.mesh.position.z = p * radius * 1.35;
        const s = 0.25 + p * 1.35;
        w.mesh.scale.set(s, s, s);
        const mat = w.mesh.material as THREE.MeshBasicMaterial;
        mat.opacity = Math.sin(p * Math.PI) * 0.65;
        const [cr, cg, cb] = sampleStressRainbow(1 - p * 0.85);
        mat.color.setRGB(cr, cg, cb);
      }
      vp.dirty = true;
    }
    rfAnimRaf = requestAnimationFrame(tick);
  };
  rfAnimRaf = requestAnimationFrame(tick);
}

/* ── Simulation Mode (CalculiX FEA 3D Visualization) ── */
interface SimulationRunSummary {
  runId: string;
  caseLabel: string;
  caseKey?: string;
  featured?: boolean;
  analysisType: 'static' | 'buckling';
  safetyFactor: number | null;
  requiredSafetyFactor: number | null;
  passedMargin: boolean | null;
  peakStressMpa: number | null;
  maxDisplacementMm: number | null;
  createdAt: string;
  fieldPath: string;
  stale?: boolean;
}

function normalizeSimCaseLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

function getSimCaseKey(run: SimulationRunSummary): string {
  if (typeof run.caseKey === 'string' && run.caseKey.trim()) {
    return run.caseKey.trim().toLowerCase();
  }
  return normalizeSimCaseLabel(run.caseLabel || run.runId);
}

interface FeaLoadAnnotation {
  node_set?: string;
  label?: string;
  position_mm: [number, number, number];
  force_n?: [number, number, number];
  magnitude_n?: number;
  mass_kg?: number;
  direction?: [number, number, number];
  surface_node_indices?: number[];
}

interface FeaConstraintAnnotation {
  node_set?: string;
  label?: string;
  position_mm: [number, number, number];
  dofs?: number[];
  node_count?: number;
  surface_node_indices?: number[];
}

interface FeaPeakAnnotation {
  label?: string;
  position_mm: [number, number, number];
  von_mises_mpa?: number;
  safety_factor?: number;
}

interface FeaSummary {
  case_label?: string;
  analysis_type?: 'static' | 'buckling';
  material_name?: string;
  yield_strength_mpa?: number;
  peak_stress_mpa?: number;
  p99_stress_mpa?: number;
  safety_factor?: number;
  safety_factor_p99?: number;
  required_safety_factor?: number;
  passed_margin?: boolean;
  strength_used_pct?: number;
  max_displacement_mm?: number;
  peak_stress_location_mm?: [number, number, number];
  max_displacement_location_mm?: [number, number, number];
  applied_force_n?: [number, number, number];
  reaction_force_n?: [number, number, number];
  equilibrium_error_pct?: number;
  node_count?: number;
  solid_element_count?: number;
  mesh_bbox_mm?: {x?: [number, number]; y?: [number, number]; z?: [number, number]};
}

interface FeaFieldData {
  schema_version?: number;
  case_label?: string;
  summary?: FeaSummary;
  mesh?: {
    vertices_mm?: number[];
    triangles?: number[];
    surface_node_count?: number;
    surface_triangle_count?: number;
    total_node_count?: number;
    solid_element_count?: number;
  };
  fields?: {
    displacements_mm?: number[];
    von_mises_mpa?: number[];
  };
  annotations?: {
    loads?: FeaLoadAnnotation[];
    constraints?: FeaConstraintAnnotation[];
    peak?: FeaPeakAnnotation;
    top_hotspots?: Array<{
      node_id?: number;
      location_mm?: [number, number, number];
      von_mises_mpa?: number;
      safety_factor?: number;
    }>;
  };
}

interface InternalViewport {
  inset: {top?: number; bottom?: number; left?: number; right?: number};
  setInset(inset: InternalViewport['inset']): void;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: {
    target: THREE.Vector3;
    update(): void;
  };
  renderer: THREE.WebGLRenderer;
  modelRoot: THREE.Group;
  worldToMm: number;
  dirty: boolean;
  parts: Map<string, unknown>;
}

interface SimCalloutItem {
  id: string;
  kind: 'clamp' | 'load' | 'peak';
  label: string;
  anchorWorld: THREE.Vector3;
  pillEl: HTMLButtonElement;
}

const STRESS_RAMP: Array<[number, number, number, number]> = [
  [0.0, 0x25 / 255, 0x63 / 255, 0xeb / 255],
  [0.22, 0x06 / 255, 0xb6 / 255, 0xd4 / 255],
  [0.45, 0x22 / 255, 0xc5 / 255, 0x5e / 255],
  [0.68, 0xea / 255, 0xb3 / 255, 0x08 / 255],
  [0.85, 0xf9 / 255, 0x73 / 255, 0x16 / 255],
  [1.0, 0xef / 255, 0x44 / 255, 0x44 / 255],
];

function sampleStressRainbow(tRaw: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, Number.isFinite(tRaw) ? tRaw : 0));
  for (let i = 0; i < STRESS_RAMP.length - 1; i++) {
    const a = STRESS_RAMP[i];
    const b = STRESS_RAMP[i + 1];
    if (t >= a[0] && t <= b[0]) {
      const f = b[0] > a[0] ? (t - a[0]) / (b[0] - a[0]) : 0;
      return [
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
        a[3] + (b[3] - a[3]) * f,
      ];
    }
  }
  const last = STRESS_RAMP[STRESS_RAMP.length - 1];
  return [last[1], last[2], last[3]];
}

function getInternalViewport(): InternalViewport {
  return viewport as unknown as InternalViewport;
}

function getActiveProjectPath(): string {
  return state.selectedProjectPath || state.rootPath || '';
}

function getMmToWorldScale(): number {
  const vp = getInternalViewport();
  if (vp.parts && vp.parts.size > 0) {
    return 1 / (vp.worldToMm || 1);
  }
  return 0.001;
}

let simRuns: SimulationRunSummary[] = [];
let simListProjectPath = '';
let activeSimRunId: string | null = null;
let activeSimField: FeaFieldData | null = null;
let simLoadSeq = 0;

let simGroup: THREE.Group | null = null;
let simFeaGeometry: THREE.BufferGeometry | null = null;
let simBasePositions: Float32Array | null = null;
let simDispWorld: Float32Array | null = null;
let simClampSyncGeoms: Array<{geom: THREE.BufferGeometry; nodeIndices: Uint32Array}> = [];
let simMeshCenterWorld = new THREE.Vector3();
let simMeshRadiusWorld = 0.5;
let simAutoMult = 20;

let simBendingEnabled = true;
let simBendingMult: 'auto' | number = 'auto';
let simFieldMode: 'stress' | 'deflection' = 'stress';
let simUnitSystem: 'metric' | 'imperial' = 'metric';
let simWeakSpotlight = false;
let simResultsOpen = true;
let simSavedTranslucent: boolean | null = null;
let simSavedTheme: 'dark' | 'light' | null = null;
let simHasFramedCamera = false;
let simCalloutItems: SimCalloutItem[] = [];
let simCalloutRaf: number | null = null;
let simLastCalloutSig = '';
let simCameraAnimRaf: number | null = null;

function disposeThreeGroup(group: THREE.Group): void {
  const disposedGeos = new Set<THREE.BufferGeometry>();
  const disposedMats = new Set<THREE.Material>();
  group.traverse(obj => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.LineSegments || obj instanceof THREE.Points) {
      if (obj.geometry && !disposedGeos.has(obj.geometry)) {
        disposedGeos.add(obj.geometry);
        obj.geometry.dispose();
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m && !disposedMats.has(m)) {
          disposedMats.add(m);
          m.dispose();
        }
      }
    }
  });
  group.clear();
}

function clearSimulationThreeScene(): void {
  const vp = getInternalViewport();
  if (simGroup) {
    vp.scene.remove(simGroup);
    disposeThreeGroup(simGroup);
    simGroup = null;
  }
  simFeaGeometry = null;
  simBasePositions = null;
  simDispWorld = null;
  simClampSyncGeoms = [];
  clearSimCallouts();
  vp.dirty = true;
}

function clearSimCallouts(): void {
  simCalloutItems = [];
  simLastCalloutSig = '';
  if (el.simPills) el.simPills.replaceChildren();
  if (el.simLeaders) el.simLeaders.replaceChildren();
}

function stopSimLoops(): void {
  if (simCalloutRaf !== null) {
    cancelAnimationFrame(simCalloutRaf);
    simCalloutRaf = null;
  }
  if (simCameraAnimRaf !== null) {
    cancelAnimationFrame(simCameraAnimRaf);
    simCameraAnimRaf = null;
  }
}

function applyCadGhosting(enable: boolean): void {
  if (enable) {
    if (simSavedTranslucent === null) {
      simSavedTranslucent = Boolean(viewport.style?.translucent);
    }
    viewport.setStyle({translucent: true});
  } else if (simSavedTranslucent !== null) {
    const prev = simSavedTranslucent;
    simSavedTranslucent = null;
    viewport.setStyle({translucent: prev});
  }
}

function getEffectiveBendMultiplier(): number {
  if (!simBendingEnabled) return 0;
  return simBendingMult === 'auto' ? simAutoMult : simBendingMult;
}

function applySimulationDeformation(): void {
  if (!simFeaGeometry || !simBasePositions || !simDispWorld) return;
  const posAttr = simFeaGeometry.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!posAttr) return;
  const arr = posAttr.array as Float32Array;
  const mult = getEffectiveBendMultiplier();
  for (let i = 0; i < simBasePositions.length; i++) {
    arr[i] = simBasePositions[i] + simDispWorld[i] * mult;
  }
  posAttr.needsUpdate = true;
  simFeaGeometry.computeVertexNormals();

  for (const item of simClampSyncGeoms) {
    const cPos = item.geom.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!cPos) continue;
    const cArr = cPos.array as Float32Array;
    const indices = item.nodeIndices;
    for (let k = 0; k < indices.length; k++) {
      const ni = indices[k] * 3;
      cArr[k * 3] = arr[ni];
      cArr[k * 3 + 1] = arr[ni + 1];
      cArr[k * 3 + 2] = arr[ni + 2];
    }
    cPos.needsUpdate = true;
  }

  getInternalViewport().dirty = true;
}

function createForceArrowMesh(
  tipWorld: THREE.Vector3,
  dirVec: THREE.Vector3,
  arrowLength: number,
): THREE.Group {
  const dir = dirVec.clone();
  if (dir.lengthSq() < 1e-12) dir.set(0, 0, -1);
  dir.normalize();

  const headLen = arrowLength * 0.3;
  const shaftLen = Math.max(arrowLength - headLen, arrowLength * 0.2);
  const shaftRadius = Math.max(arrowLength * 0.042, 0.002);
  const headRadius = Math.max(arrowLength * 0.115, 0.005);

  const mat = new THREE.MeshStandardMaterial({
    color: 0xc855d8,
    emissive: 0x6b21a8,
    emissiveIntensity: 0.38,
    roughness: 0.34,
    metalness: 0.14,
  });

  const group = new THREE.Group();

  const shaftGeo = new THREE.CylinderGeometry(shaftRadius, shaftRadius, shaftLen, 14);
  const shaftMesh = new THREE.Mesh(shaftGeo, mat);
  shaftMesh.position.y = shaftLen * 0.5;
  group.add(shaftMesh);

  const headGeo = new THREE.ConeGeometry(headRadius, headLen, 16);
  const headMesh = new THREE.Mesh(headGeo, mat);
  headMesh.position.y = shaftLen + headLen * 0.5;
  group.add(headMesh);

  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  group.quaternion.copy(q);
  group.position.copy(tipWorld).addScaledVector(dir, -arrowLength);
  return group;
}

function buildSimulationScene(field: FeaFieldData): void {
  clearSimulationThreeScene();
  const vp = getInternalViewport();
  const scale = getMmToWorldScale();

  const vertsMm = field.mesh?.vertices_mm;
  const tris = field.mesh?.triangles;
  if (!Array.isArray(vertsMm) || vertsMm.length < 9 || !Array.isArray(tris) || tris.length < 3) {
    return;
  }

  const nodeCount = Math.floor(vertsMm.length / 3);
  const basePos = new Float32Array(nodeCount * 3);
  const livePos = new Float32Array(nodeCount * 3);
  const dispWorld = new Float32Array(nodeCount * 3);
  const colors = new Float32Array(nodeCount * 3);

  const dispMm = field.fields?.displacements_mm || [];
  const vmArr = field.fields?.von_mises_mpa || [];

  let peakVm = typeof field.summary?.peak_stress_mpa === 'number' && field.summary.peak_stress_mpa > 0
    ? field.summary.peak_stress_mpa
    : 0;
  if (peakVm <= 0) {
    for (let i = 0; i < vmArr.length; i++) {
      if (vmArr[i] > peakVm) peakVm = vmArr[i];
    }
  }
  const vmDenom = Math.max(peakVm, 1e-3);

  const box = new THREE.Box3();
  const tmpV = new THREE.Vector3();
  let maxDispMm = typeof field.summary?.max_displacement_mm === 'number' ? field.summary.max_displacement_mm : 0;

  for (let i = 0; i < nodeCount; i++) {
    const i3 = i * 3;
    const x = (vertsMm[i3] || 0) * scale;
    const y = (vertsMm[i3 + 1] || 0) * scale;
    const z = (vertsMm[i3 + 2] || 0) * scale;
    basePos[i3] = x;
    basePos[i3 + 1] = y;
    basePos[i3 + 2] = z;
    livePos[i3] = x;
    livePos[i3 + 1] = y;
    livePos[i3 + 2] = z;
    tmpV.set(x, y, z);
    box.expandByPoint(tmpV);

    const dxMm = dispMm[i3] || 0;
    const dyMm = dispMm[i3 + 1] || 0;
    const dzMm = dispMm[i3 + 2] || 0;
    dispWorld[i3] = dxMm * scale;
    dispWorld[i3 + 1] = dyMm * scale;
    dispWorld[i3 + 2] = dzMm * scale;
    const magMm = Math.hypot(dxMm, dyMm, dzMm);
    if (magMm > maxDispMm) maxDispMm = magMm;

    const normVal =
      simFieldMode === 'deflection'
        ? (maxDispMm > 1e-9 ? magMm / maxDispMm : 0)
        : (vmArr[i] || 0) / vmDenom;
    const [r, g, b] = sampleStressRainbow(normVal);
    colors[i3] = r;
    colors[i3 + 1] = g;
    colors[i3 + 2] = b;
  }

  const sphere = new THREE.Sphere();
  box.getBoundingSphere(sphere);
  simMeshCenterWorld.copy(sphere.center);
  simMeshRadiusWorld = Math.max(sphere.radius, 0.05);

  const diagMm = (simMeshRadiusWorld * 2) / scale;
  simAutoMult = maxDispMm > 1e-6
    ? Math.max(1, Math.min(500, Math.round((diagMm * 0.06) / maxDispMm)))
    : 1;

  const group = new THREE.Group();
  group.name = 'fea-simulation-group';
  group.rotation.x = vp.modelRoot.rotation.x;

  // 1) FEA Surface Mesh with per-vertex rainbow von Mises stress colors
  const feaGeo = new THREE.BufferGeometry();
  feaGeo.setAttribute('position', new THREE.BufferAttribute(livePos, 3));
  feaGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const indexArr = nodeCount > 65535 ? new Uint32Array(tris) : new Uint16Array(tris);
  feaGeo.setIndex(new THREE.BufferAttribute(indexArr, 1));
  feaGeo.computeVertexNormals();

  const feaMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.5,
    metalness: 0.06,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const feaMesh = new THREE.Mesh(feaGeo, feaMat);
  feaMesh.renderOrder = 2;
  group.add(feaMesh);

  simFeaGeometry = feaGeo;
  simBasePositions = basePos;
  simDispWorld = dispWorld;

  // 2) Clamped Surface Highlight (white wireframe + subtle face tint)
  const constraints = field.annotations?.constraints || [];
  for (const c of constraints) {
    const idxList = Array.isArray(c.surface_node_indices) ? c.surface_node_indices : [];
    if (idxList.length === 0) continue;
    const nodeSet = new Set<number>(idxList);

    const triMatches: number[] = [];
    for (let t = 0; t < tris.length; t += 3) {
      const a = tris[t];
      const b = tris[t + 1];
      const d = tris[t + 2];
      const hits = (nodeSet.has(a) ? 1 : 0) + (nodeSet.has(b) ? 1 : 0) + (nodeSet.has(d) ? 1 : 0);
      if (hits >= 2) triMatches.push(a, b, d);
    }
    if (triMatches.length === 0) {
      for (let t = 0; t < tris.length; t += 3) {
        const a = tris[t];
        const b = tris[t + 1];
        const d = tris[t + 2];
        if (nodeSet.has(a) || nodeSet.has(b) || nodeSet.has(d)) triMatches.push(a, b, d);
      }
    }

    if (triMatches.length > 0) {
      const edgeIndices: number[] = [];
      for (let t = 0; t < triMatches.length; t += 3) {
        const a = triMatches[t];
        const b = triMatches[t + 1];
        const d = triMatches[t + 2];
        edgeIndices.push(a, b, b, d, d, a);
      }
      const linePositions = new Float32Array(edgeIndices.length * 3);
      const lineNodes = new Uint32Array(edgeIndices);
      for (let k = 0; k < lineNodes.length; k++) {
        const ni = lineNodes[k] * 3;
        linePositions[k * 3] = livePos[ni];
        linePositions[k * 3 + 1] = livePos[ni + 1];
        linePositions[k * 3 + 2] = livePos[ni + 2];
      }
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
      const lineMat = new THREE.LineBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.9,
      });
      const lines = new THREE.LineSegments(lineGeo, lineMat);
      lines.renderOrder = 4;
      group.add(lines);
      simClampSyncGeoms.push({geom: lineGeo, nodeIndices: lineNodes});

      const facePositions = new Float32Array(triMatches.length * 3);
      const faceNodes = new Uint32Array(triMatches);
      for (let k = 0; k < faceNodes.length; k++) {
        const ni = faceNodes[k] * 3;
        facePositions[k * 3] = livePos[ni];
        facePositions[k * 3 + 1] = livePos[ni + 1];
        facePositions[k * 3 + 2] = livePos[ni + 2];
      }
      const faceGeo = new THREE.BufferGeometry();
      faceGeo.setAttribute('position', new THREE.BufferAttribute(facePositions, 3));
      const faceMat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.22,
        side: THREE.DoubleSide,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      const faceMesh = new THREE.Mesh(faceGeo, faceMat);
      faceMesh.renderOrder = 3;
      group.add(faceMesh);
      simClampSyncGeoms.push({geom: faceGeo, nodeIndices: faceNodes});
    }
  }

  // 3) 3D Purple Force Arrows
  const loads = field.annotations?.loads || [];
  const arrowLen = THREE.MathUtils.clamp(simMeshRadiusWorld * 0.28, simMeshRadiusWorld * 0.14, simMeshRadiusWorld * 0.45);
  for (const load of loads) {
    if (!Array.isArray(load.position_mm) || load.position_mm.length < 3) continue;
    const tip = new THREE.Vector3(
      load.position_mm[0] * scale,
      load.position_mm[1] * scale,
      load.position_mm[2] * scale,
    );
    const dirArr = Array.isArray(load.direction) && load.direction.length >= 3
      ? load.direction
      : Array.isArray(load.force_n) && load.force_n.length >= 3
        ? load.force_n
        : [0, 0, -1];
    const arrow = createForceArrowMesh(tip, new THREE.Vector3(dirArr[0], dirArr[1], dirArr[2]), arrowLen);
    arrow.renderOrder = 5;
    group.add(arrow);
  }

  simGroup = group;
  vp.scene.add(group);

  if (simBendingEnabled) {
    applySimulationDeformation();
  }

  if (!simHasFramedCamera || !vp.parts || vp.parts.size === 0) {
    simHasFramedCamera = true;
    const dir = new THREE.Vector3(1, -1, 0.65).normalize();
    const dist = (simMeshRadiusWorld / Math.sin(THREE.MathUtils.degToRad(vp.camera.fov * 0.5))) * 1.25;
    vp.camera.up.set(0, 0, 1);
    vp.controls.target.copy(simMeshCenterWorld);
    vp.camera.position.copy(simMeshCenterWorld).addScaledVector(dir, dist);
    vp.controls.update();
  }

  buildSimCallouts(field, scale);
  startSimCalloutLoop();
  vp.dirty = true;
}

function buildSimCallouts(field: FeaFieldData, scale: number): void {
  clearSimCallouts();
  if (!el.simPills) return;

  const vp = getInternalViewport();
  const rotX = vp.modelRoot.rotation.x;
  const toWorld = (posMm: [number, number, number]): THREE.Vector3 => {
    const v = new THREE.Vector3(posMm[0] * scale, posMm[1] * scale, posMm[2] * scale);
    if (rotX !== 0) v.applyAxisAngle(new THREE.Vector3(1, 0, 0), rotX);
    return v;
  };

  const addPill = (id: string, kind: 'clamp' | 'load' | 'peak', label: string, anchorWorld: THREE.Vector3) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sc-sim-pill sc-sim-pill--' + kind;
    if (kind === 'peak') {
      btn.innerHTML = '<span class="sc-sim-pill-dot"></span><span>' + escHtml(label) + '</span>';
      btn.title = 'Focus camera on peak stress location';
      btn.addEventListener('click', () => focusWeakPoint());
    } else if (kind === 'load') {
      btn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14"/><path d="m19 12-7 7-7-7"/></svg><span>' + escHtml(label) + '</span>';
      btn.title = 'Focus camera on applied load';
      btn.addEventListener('click', () => animateCameraToPoint(anchorWorld, simMeshRadiusWorld * 0.7));
    } else {
      btn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16"/><path d="M6 16h12"/><path d="M9 12h6"/></svg><span>' + escHtml(label) + '</span>';
      btn.title = 'Focus camera on fixed constraint';
      btn.addEventListener('click', () => animateCameraToPoint(anchorWorld, simMeshRadiusWorld * 0.7));
    }
    el.simPills!.appendChild(btn);
    simCalloutItems.push({id, kind, label, anchorWorld, pillEl: btn});
  };

  const constraints = field.annotations?.constraints || [];
  constraints.forEach((c, idx) => {
    if (!Array.isArray(c.position_mm) || c.position_mm.length < 3) return;
    const label = c.label || c.node_set || ('Fixed ' + (idx + 1));
    addPill('clamp-' + idx, 'clamp', label, toWorld(c.position_mm));
  });

  const loads = field.annotations?.loads || [];
  loads.forEach((ld, idx) => {
    if (!Array.isArray(ld.position_mm) || ld.position_mm.length < 3) return;
    const fallbackLabel =
      typeof ld.mass_kg === 'number'
        ? ld.mass_kg.toFixed(0) + ' kg'
        : typeof ld.magnitude_n === 'number'
          ? ld.magnitude_n.toFixed(0) + ' N'
          : ld.node_set || ('Load ' + (idx + 1));
    addPill('load-' + idx, 'load', ld.label || fallbackLabel, toWorld(ld.position_mm));
  });

  const s = field.summary || {};
  if (simFieldMode === 'deflection') {
    const dispPos =
      Array.isArray(s.max_displacement_location_mm) && s.max_displacement_location_mm.length >= 3
        ? s.max_displacement_location_mm
        : field.annotations?.peak?.position_mm || null;
    if (dispPos) {
      const dispMmVal = typeof s.max_displacement_mm === 'number' ? s.max_displacement_mm : 0;
      const dispStr =
        simUnitSystem === 'imperial'
          ? (dispMmVal / 25.4).toFixed(4) + ' in'
          : dispMmVal.toFixed(3) + ' mm';
      addPill('peak-0', 'peak', 'Peak ' + dispStr, toWorld(dispPos));
    }
  } else {
    const peak = field.annotations?.peak;
    const peakPos =
      (peak && Array.isArray(peak.position_mm) && peak.position_mm.length >= 3 ? peak.position_mm : null) ||
      (Array.isArray(s.peak_stress_location_mm) && s.peak_stress_location_mm.length >= 3
        ? s.peak_stress_location_mm
        : null);
    if (peakPos) {
      const yieldMpaVal = typeof s.yield_strength_mpa === 'number' && s.yield_strength_mpa > 0 ? s.yield_strength_mpa : 250;
      const peakMpa = peak?.von_mises_mpa ?? s.peak_stress_mpa;
      const pct =
        typeof s.strength_used_pct === 'number'
          ? s.strength_used_pct
          : typeof peakMpa === 'number'
            ? (peakMpa / yieldMpaVal) * 100
            : null;
      const label =
        pct !== null
          ? 'Peak ' + pct.toFixed(2) + '% of strength'
          : peak?.label || 'Peak stress';
      addPill('peak-0', 'peak', label, toWorld(peakPos));
    }
  }

  simLastCalloutSig = '';
  updateSimCallouts(true);
}

function updateSimCallouts(force = false): void {
  if (activeMode !== 'simulation' || !el.simCallouts || !el.simLeaders || simCalloutItems.length === 0) return;
  const vp = getInternalViewport();
  const rect = el.viewportHost.getBoundingClientRect();
  const w = rect.width;
  const h = rect.height;
  if (w < 10 || h < 10) return;

  const cam = vp.camera;
  const sig = [
    w.toFixed(0),
    h.toFixed(0),
    cam.position.x.toFixed(4),
    cam.position.y.toFixed(4),
    cam.position.z.toFixed(4),
    vp.controls.target.x.toFixed(4),
    vp.controls.target.y.toFixed(4),
    vp.controls.target.z.toFixed(4),
    simResultsOpen ? 1 : 0,
  ].join(',');
  if (!force && sig === simLastCalloutSig) return;
  simLastCalloutSig = sig;

  const centerProj = simMeshCenterWorld.clone().project(cam);
  const centerX = (centerProj.x * 0.5 + 0.5) * w;
  const centerY = (-centerProj.y * 0.5 + 0.5) * h;

  const rightMargin = simResultsOpen ? 352 : 24;
  const minX = 14;
  const maxX = Math.max(minX + 80, w - rightMargin);
  const minY = 56;
  const maxY = Math.max(minY + 40, h - 46);

  interface PlacedCallout {
    item: SimCalloutItem;
    ax: number;
    ay: number;
    px: number;
    py: number;
    pw: number;
    ph: number;
  }

  const placed: PlacedCallout[] = [];
  const proj = new THREE.Vector3();

  for (const item of simCalloutItems) {
    proj.copy(item.anchorWorld).project(cam);
    if (proj.z > 1 || proj.z < -1) {
      item.pillEl.style.display = 'none';
      continue;
    }
    item.pillEl.style.display = '';
    const ax = (proj.x * 0.5 + 0.5) * w;
    const ay = (-proj.y * 0.5 + 0.5) * h;
    const pw = item.pillEl.offsetWidth || 110;
    const ph = item.pillEl.offsetHeight || 26;

    let dx = ax - centerX;
    let dy = ay - centerY;
    const dLen = Math.hypot(dx, dy);
    if (dLen < 8) {
      dx = item.kind === 'peak' ? -1 : 1;
      dy = item.kind === 'load' ? -0.7 : 0.4;
    } else {
      dx /= dLen;
      dy /= dLen;
    }
    const offsetDist = 46;
    let px = ax + dx * offsetDist - pw * 0.5;
    let py = ay + dy * offsetDist - ph * 0.5;
    px = Math.max(minX, Math.min(maxX - pw, px));
    py = Math.max(minY, Math.min(maxY - ph, py));

    placed.push({item, ax, ay, px, py, pw, ph});
  }

  placed.sort((a, b) => a.py - b.py);
  for (let i = 1; i < placed.length; i++) {
    const prev = placed[i - 1];
    const cur = placed[i];
    const overlapX = cur.px < prev.px + prev.pw + 8 && cur.px + cur.pw + 8 > prev.px;
    if (overlapX && cur.py < prev.py + prev.ph + 6) {
      cur.py = Math.min(maxY - cur.ph, prev.py + prev.ph + 6);
    }
  }

  const svgParts: string[] = [];
  for (const p of placed) {
    p.item.pillEl.style.transform = 'translate3d(' + Math.round(p.px) + 'px, ' + Math.round(p.py) + 'px, 0)';
    const cx = Math.max(p.px, Math.min(p.px + p.pw, p.ax));
    const cy = Math.max(p.py, Math.min(p.py + p.ph, p.ay));
    const stroke =
      p.item.kind === 'load'
        ? 'rgba(216, 112, 232, 0.85)'
        : p.item.kind === 'peak'
          ? 'rgba(249, 115, 22, 0.85)'
          : 'rgba(255, 255, 255, 0.78)';
    const dotFill =
      p.item.kind === 'load'
        ? '#e879f9'
        : p.item.kind === 'peak'
          ? '#ef4444'
          : '#ffffff';
    if (p.item.kind === 'peak' && simWeakSpotlight) {
      svgParts.push(
        '<circle cx="' + p.ax.toFixed(1) + '" cy="' + p.ay.toFixed(1) + '" r="22" fill="none" stroke="rgba(0,0,0,0.65)" stroke-width="5"/>',
        '<circle cx="' + p.ax.toFixed(1) + '" cy="' + p.ay.toFixed(1) + '" r="22" fill="none" stroke="#ffffff" stroke-width="2.2"/>',
      );
    }
    svgParts.push(
      '<line x1="' + p.ax.toFixed(1) + '" y1="' + p.ay.toFixed(1) + '" x2="' + cx.toFixed(1) + '" y2="' + cy.toFixed(1) + '" stroke="' + stroke + '" stroke-width="1.4" stroke-linecap="round"/>',
      '<circle cx="' + p.ax.toFixed(1) + '" cy="' + p.ay.toFixed(1) + '" r="3.4" fill="' + dotFill + '" stroke="rgba(0,0,0,0.55)" stroke-width="1"/>',
    );
  }
  el.simLeaders.innerHTML = svgParts.join('');
}

function startSimCalloutLoop(): void {
  if (simCalloutRaf !== null) cancelAnimationFrame(simCalloutRaf);
  const loop = () => {
    if (activeMode !== 'simulation') {
      simCalloutRaf = null;
      return;
    }
    updateSimCallouts(false);
    simCalloutRaf = requestAnimationFrame(loop);
  };
  simCalloutRaf = requestAnimationFrame(loop);
}

function animateCameraToPoint(targetWorld: THREE.Vector3, desiredDistance: number): void {
  if (simCameraAnimRaf !== null) {
    cancelAnimationFrame(simCameraAnimRaf);
    simCameraAnimRaf = null;
  }
  const vp = getInternalViewport();
  const startTarget = vp.controls.target.clone();
  const startPos = vp.camera.position.clone();
  const dir = startPos.clone().sub(startTarget);
  if (dir.lengthSq() < 1e-8) dir.set(1, -1, 0.7);
  dir.normalize();
  const endPos = targetWorld.clone().addScaledVector(dir, Math.max(desiredDistance, 0.04));

  const startTime = performance.now();
  const durationMs = 420;
  const step = (now: number) => {
    const t = Math.min(1, (now - startTime) / durationMs);
    const ease = 1 - Math.pow(1 - t, 3);
    vp.controls.target.lerpVectors(startTarget, targetWorld, ease);
    vp.camera.position.lerpVectors(startPos, endPos, ease);
    vp.controls.update();
    vp.dirty = true;
    if (t < 1) {
      simCameraAnimRaf = requestAnimationFrame(step);
    } else {
      simCameraAnimRaf = null;
    }
  };
  simCameraAnimRaf = requestAnimationFrame(step);
}

function focusWeakPoint(): void {
  if (!activeSimField) return;
  const locMm =
    activeSimField.summary?.peak_stress_location_mm ||
    activeSimField.annotations?.peak?.position_mm;
  if (!Array.isArray(locMm) || locMm.length < 3) return;
  const scale = getMmToWorldScale();
  const vp = getInternalViewport();
  const pt = new THREE.Vector3(locMm[0] * scale, locMm[1] * scale, locMm[2] * scale);
  if (vp.modelRoot.rotation.x !== 0) {
    pt.applyAxisAngle(new THREE.Vector3(1, 0, 0), vp.modelRoot.rotation.x);
  }
  animateCameraToPoint(pt, simMeshRadiusWorld * 0.55);
}

function renderSimulationHud(field: FeaFieldData, runId: string): void {
  const s = field.summary || {};
  const isBuckling = s.analysis_type === 'buckling';
  const sf = typeof s.safety_factor === 'number' && Number.isFinite(s.safety_factor) ? s.safety_factor : null;
  const reqSf = typeof s.required_safety_factor === 'number' && Number.isFinite(s.required_safety_factor) ? s.required_safety_factor : null;
  const yieldMpa = typeof s.yield_strength_mpa === 'number' && Number.isFinite(s.yield_strength_mpa) ? s.yield_strength_mpa : null;
  const peakMpa = typeof s.peak_stress_mpa === 'number' && Number.isFinite(s.peak_stress_mpa) ? s.peak_stress_mpa : null;
  const usedPct =
    typeof s.strength_used_pct === 'number' && Number.isFinite(s.strength_used_pct)
      ? s.strength_used_pct
      : yieldMpa && peakMpa !== null && yieldMpa > 0
        ? (peakMpa / yieldMpa) * 100
        : null;

  const loadsList = field.annotations?.loads || [];
  const totalAppliedKg = loadsList.reduce((acc, l) => acc + (typeof l.mass_kg === 'number' ? l.mass_kg : 0), 0);
  const kgFactor = simUnitSystem === 'imperial' ? 2.20462 : 1;
  const massUnit = simUnitSystem === 'imperial' ? 'lb' : 'kg';
  const fmtMass = (kg: number) => {
    const v = kg * kgFactor;
    return (v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1)) + ' ' + massUnit;
  };
  const fmtDisp = (mm: number) =>
    simUnitSystem === 'imperial' ? (mm / 25.4).toFixed(4) + ' in' : mm.toFixed(3) + ' mm';

  if (el.simSfTitle) {
    const prefix = isBuckling ? 'Buckling factor' : 'Safety factor';
    el.simSfTitle.textContent =
      sf !== null ? prefix + ' ' + (sf >= 10 ? sf.toFixed(0) : sf.toFixed(1)) : prefix + ' —';
  }
  if (el.simSfSub) {
    el.simSfSub.textContent = isBuckling ? 'Would buckle before it breaks' : 'Breaking load ÷ applied load';
  }
  const stale = simRuns.find(run => run.runId === runId)?.stale;
  const headEl = document.getElementById('sim-card-head');
  if (headEl) {
    headEl.classList.toggle('is-pass', !stale && s.passed_margin === true);
    headEl.classList.toggle('is-fail', s.passed_margin === false);
  }
  if (el.simStatusBadge) {
    el.simStatusBadge.classList.remove('is-pass', 'is-fail');
    if (stale) {
      el.simStatusBadge.textContent = 'Out of date';
    } else if (s.passed_margin === true) {
      el.simStatusBadge.textContent = 'Estimated pass';
      el.simStatusBadge.classList.add('is-pass');
    } else if (s.passed_margin === false) {
      el.simStatusBadge.textContent = 'Fails margin';
      el.simStatusBadge.classList.add('is-fail');
    } else {
      el.simStatusBadge.textContent = 'Review';
    }
  }
  if (el.simReqLabel) {
    el.simReqLabel.textContent = reqSf !== null ? 'Required ' + reqSf.toFixed(1) : 'Required —';
  }
  const peakKicker = document.getElementById('sim-peak-kicker');
  const limitKicker = document.getElementById('sim-limit-kicker');
  const breakingKg = totalAppliedKg > 0 && sf !== null ? totalAppliedKg * sf : null;
  if (totalAppliedKg > 0 && breakingKg !== null) {
    if (peakKicker) peakKicker.textContent = 'Applied load';
    if (limitKicker) limitKicker.textContent = isBuckling ? 'Buckling load' : 'Breaking load';
    if (el.simPeakLabel) el.simPeakLabel.textContent = fmtMass(totalAppliedKg);
    if (el.simLimitLabel) el.simLimitLabel.textContent = fmtMass(breakingKg);
  } else {
    if (peakKicker) peakKicker.textContent = 'Peak stress';
    if (limitKicker) limitKicker.textContent = 'Material limit';
    if (el.simPeakLabel) el.simPeakLabel.textContent = peakMpa !== null ? peakMpa.toFixed(1) + ' MPa' : '— MPa';
    if (el.simLimitLabel) el.simLimitLabel.textContent = yieldMpa !== null ? yieldMpa.toFixed(0) + ' MPa' : '— MPa';
  }

  const markerPct = usedPct !== null ? Math.max(6, Math.min(96, usedPct)) : 6;
  const marginStartPct =
    reqSf !== null && reqSf > 1
      ? Math.max(markerPct, Math.min(92, 100 / reqSf))
      : Math.max(markerPct, 50);
  const fillEl = document.getElementById('sim-margin-fill');
  if (fillEl) {
    fillEl.style.width = markerPct.toFixed(1) + '%';
  }
  if (el.simMarginMarker) {
    el.simMarginMarker.style.left = markerPct.toFixed(1) + '%';
  }
  const marginCaption = document.getElementById('sim-margin-caption');
  if (el.simMarginBracket) {
    if (marginStartPct < 94) {
      el.simMarginBracket.hidden = false;
      el.simMarginBracket.style.left = marginStartPct.toFixed(1) + '%';
      if (marginCaption) marginCaption.hidden = false;
    } else {
      el.simMarginBracket.hidden = true;
      if (marginCaption) marginCaption.hidden = true;
    }
  }

  const scaleTitle = document.getElementById('sim-scale-title');
  const maxDispMmVal = typeof s.max_displacement_mm === 'number' ? s.max_displacement_mm : 0;
  if (simFieldMode === 'deflection') {
    if (scaleTitle) scaleTitle.textContent = 'Deflection';
    const dMax = simUnitSystem === 'imperial' ? maxDispMmVal / 25.4 : maxDispMmVal;
    const dUnit = simUnitSystem === 'imperial' ? ' in' : ' mm';
    if (el.simScaleMid) el.simScaleMid.textContent = (dMax * 0.5).toFixed(3);
    if (el.simScaleMax) el.simScaleMax.textContent = dMax.toFixed(3) + dUnit;
  } else {
    if (scaleTitle) scaleTitle.textContent = 'Strength used';
    if (el.simStrengthPct) el.simStrengthPct.textContent = usedPct !== null ? usedPct.toFixed(2) + '%' : '—%';
    if (el.simScaleMid) el.simScaleMid.textContent = usedPct !== null ? (usedPct * 0.5).toFixed(2) : '50';
    if (el.simScaleMax) el.simScaleMax.textContent = usedPct !== null ? usedPct.toFixed(2) + '%' : '100%';
  }
  const multPill = document.getElementById('sim-mult-pill');
  if (multPill) {
    const eff = simBendingMult === 'auto' ? simAutoMult : simBendingMult;
    multPill.textContent = '×' + eff;
    multPill.hidden = !simBendingEnabled;
  }
  document.querySelectorAll<HTMLButtonElement>('.sc-sim-field-tab').forEach(tab => {
    const isAct = tab.dataset.fieldMode === simFieldMode;
    tab.classList.toggle('is-active', isAct);
    tab.setAttribute('aria-selected', String(isAct));
  });

  if (el.simSummaryLine) {
    const matName = s.material_name || 'Structural material';
    const clampCount = field.annotations?.constraints?.length || 0;
    const heldText = clampCount > 0 ? `Held at ${clampCount} ${clampCount === 1 ? 'place' : 'places'}.` : 'Constrained at base.';
    const nodeCount = s.node_count ?? field.mesh?.total_node_count ?? field.mesh?.surface_node_count ?? 0;
    el.simSummaryLine.innerHTML = `<div>Covers only this part. ${escHtml(heldText)}</div><div>${escHtml(matName)}${nodeCount > 0 ? ` · ${nodeCount.toLocaleString()} nodes` : ''}</div>`;
  }

  if (el.simDetailsGrid) {
    const maxWithMarginKg = breakingKg !== null && reqSf && reqSf > 0 ? breakingKg / reqSf : null;
    const peakLoc = s.peak_stress_location_mm;
    const weakLabel =
      Array.isArray(peakLoc) && peakLoc.length >= 3
        ? peakLoc[2] > 1200
          ? 'Squat hook junction'
          : peakLoc[2] > 700
            ? 'Spotter bar span'
            : 'Base upright'
        : 'Peak node';
    const rows: Array<[string, string, boolean?]> = [
      ['Units', simUnitSystem === 'imperial' ? 'Imperial ▾' : 'Metric ▾', true],
      ['Applied load', totalAppliedKg > 0 ? fmtMass(totalAppliedKg) : '—'],
      ['Max load with margin', maxWithMarginKg !== null ? fmtMass(maxWithMarginKg) : '—'],
      ['Deflection', typeof s.max_displacement_mm === 'number' ? fmtDisp(s.max_displacement_mm) : '—'],
      ['Peak stress', peakMpa !== null ? peakMpa.toFixed(1) + ' MPa' : '—'],
      ['Weakest point', weakLabel],
    ];
    el.simDetailsGrid.innerHTML = rows
      .map(([k, v, clickable]) =>
        clickable
          ? '<div class="sc-sim-kv-row"><span class="sc-sim-kv-key">' + escHtml(k) + '</span><button type="button" class="sc-sim-kv-btn" id="sim-units-toggle">' + escHtml(v) + '</button></div>'
          : '<div class="sc-sim-kv-row"><span class="sc-sim-kv-key">' + escHtml(k) + '</span><span class="sc-sim-kv-val">' + escHtml(v) + '</span></div>',
      )
      .join('');
    document.getElementById('sim-units-toggle')?.addEventListener('click', () => {
      simUnitSystem = simUnitSystem === 'metric' ? 'imperial' : 'metric';
      if (activeSimField && activeSimRunId) {
        renderSimulationHud(activeSimField, activeSimRunId);
        buildSimCallouts(activeSimField, getMmToWorldScale());
      }
    });
  }
}

function updateSimBadge(): void {
  if (!el.simCountBadge) return;
  if (simRuns.length > 0) {
    el.simCountBadge.textContent = String(simRuns.length);
    el.simCountBadge.hidden = false;
  } else {
    el.simCountBadge.hidden = true;
  }
}

async function refreshSimulationList(options?: {preferNewerForActiveCase?: boolean}): Promise<void> {
  const projectPath = getActiveProjectPath();
  if (isNative()) return;
  const prevActiveRun = activeSimRunId ? simRuns.find(r => r.runId === activeSimRunId) : undefined;
  const prevActiveCaseKey = prevActiveRun ? getSimCaseKey(prevActiveRun) : null;
  if (!projectPath) {
    simRuns = [];
    simListProjectPath = '';
    updateSimBadge();
    if (activeMode === 'simulation') {
      renderModeBar();
      showSimulationEmpty(true);
    }
    return;
  }
  try {
    const res = await mod.rpc<{projectPath: string; simulations: SimulationRunSummary[]}>('viewer.listSimulations', {
      projectPath,
    });
    if (isNative() || projectPath !== getActiveProjectPath()) return;
    simListProjectPath = res?.projectPath || projectPath;
    simRuns = Array.isArray(res?.simulations) ? res.simulations : [];
    updateSimBadge();
    renderModeBar();
    if (activeMode === 'simulation') {
      renderModeBar();
      if (simRuns.length === 0) {
        activeSimRunId = null;
        activeSimField = null;
        clearSimulationThreeScene();
        showSimulationEmpty(true);
      } else {
        showSimulationEmpty(false);
        const newestForCase =
          options?.preferNewerForActiveCase && prevActiveCaseKey
            ? simRuns.find(r => getSimCaseKey(r) === prevActiveCaseKey)
            : undefined;
        const stillExists = simRuns.some(r => r.runId === activeSimRunId);
        const targetId =
          newestForCase?.runId || (stillExists && activeSimRunId ? activeSimRunId : simRuns[0].runId);
        await selectSimulationRun(targetId);
      }
    }
  } catch {
    simRuns = [];
    updateSimBadge();
    if (activeMode === 'simulation') {
      renderModeBar();
      showSimulationEmpty(true);
    }
  }
}

function showSimulationEmpty(isEmpty: boolean): void {
  const run = simRuns.find(r => r.runId === activeSimRunId);
  if (el.simEmpty) {
    el.simEmpty.hidden = !isEmpty;
    const card = el.simEmpty.querySelector('.sc-sim-empty-card');
    if (isEmpty && card) {
      const study = projectStudies.find(st => st.adapter === 'structural_analysis');
      card.querySelector('.sc-sim-empty-title')!.textContent = run ? 'FEA result unavailable' : 'No FEA results available';
      simulationAction(card, run?.caseLabel || 'Structural FEA', 'structural_analysis', run?.caseLabel || 'Structural FEA', run?.runId || study?.id);
    }
  }
  if (!isEmpty && el.simHudWrap && run) {
    simulationAction(el.simHudWrap, run.stale ? 'Results out of date' : '', 'structural_analysis', run.caseLabel, run.runId);
  }
  if (el.simHudWrap) el.simHudWrap.hidden = isEmpty;
  if (el.simCallouts) el.simCallouts.hidden = isEmpty;
}

async function selectSimulationRun(runId: string): Promise<void> {
  const projectPath = simListProjectPath || getActiveProjectPath();
  if (!projectPath || !runId) return;
  const seq = ++simLoadSeq;
  activeSimRunId = runId;
  renderModeBar();
  try {
    const field = await mod.rpc<FeaFieldData>('viewer.loadSimulationField', {
      projectPath,
      runId,
    });
    if (seq !== simLoadSeq || activeMode !== 'simulation') return;
    activeSimField = field;
    el.errorOverlay.hidden = true;
    showSimulationEmpty(false);
    renderSimulationHud(field, runId);
    buildSimulationScene(field);
  } catch (err) {
    if (seq !== simLoadSeq || activeMode !== 'simulation') return;
    activeSimField = null;
    clearSimulationThreeScene();
    showSimulationEmpty(true);
    showModeToast(err instanceof Error ? err.message : 'Could not load simulation field');
  }
}

async function enterSimulationMode(preferredRunId?: string): Promise<void> {
  if (isNative()) return;
  if (preferredRunId) {
    activeSimRunId = preferredRunId;
  }
  simHasFramedCamera = false;
  const shell = document.querySelector('.sc-shell');
  shell?.classList.add('is-sim-mode');
  if (simSavedTheme === null) {
    simSavedTheme = document.documentElement.dataset.colorMode === 'light' ? 'light' : 'dark';
  }
  viewport.setTheme('dark');
  if (el.simBendToggle) {
    el.simBendToggle.checked = simBendingEnabled;
  }
  if (el.simOverlay) el.simOverlay.hidden = false;
  if (el.modeView) el.modeView.hidden = true;
  const vbar = el.viewbar?.querySelector('.v-bar');
  if (vbar && el.simResultsToggle && el.simResultsToggle.parentElement !== vbar) {
    el.simResultsToggle.classList.add('is-docked');
    vbar.appendChild(el.simResultsToggle);
  }
  applyCadGhosting(true);
  await refreshSimulationList();
}

function exitSimulationMode(): void {
  simLoadSeq++;
  simHasFramedCamera = false;
  stopSimLoops();
  clearSimulationThreeScene();
  applyCadGhosting(false);
  document.querySelector('.sc-shell')?.classList.remove('is-sim-mode');
  if (el.simResultsToggle && el.simHudWrap && el.simResultsToggle.parentElement !== el.simHudWrap) {
    el.simResultsToggle.classList.remove('is-docked');
    el.simHudWrap.prepend(el.simResultsToggle);
  }
  if (simSavedTheme !== null) {
    viewport.setTheme(simSavedTheme);
    simSavedTheme = null;
  }
  if (el.simOverlay) el.simOverlay.hidden = true;
}

el.simResultsToggle?.addEventListener('click', () => {
  simResultsOpen = !simResultsOpen;
  if (el.simResultsCard) el.simResultsCard.hidden = !simResultsOpen;
  el.simResultsToggle?.classList.toggle('is-open', simResultsOpen);
  el.simResultsToggle?.setAttribute('aria-expanded', String(simResultsOpen));
  updateSimCallouts(true);
});

el.simFindWeakBtn?.addEventListener('click', () => {
  simWeakSpotlight = !simWeakSpotlight;
  el.simFindWeakBtn?.classList.toggle('is-active', simWeakSpotlight);
  focusWeakPoint();
  updateSimCallouts(true);
});

document.querySelectorAll<HTMLButtonElement>('.sc-sim-field-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    const mode = tab.dataset.fieldMode === 'deflection' ? 'deflection' : 'stress';
    if (mode === simFieldMode) return;
    simFieldMode = mode;
    if (activeSimField && activeSimRunId) {
      renderSimulationHud(activeSimField, activeSimRunId);
      buildSimulationScene(activeSimField);
    }
  });
});

document.getElementById('sim-explain-btn')?.addEventListener('click', () => {
  const s = activeSimField?.summary;
  const label = activeSimField?.case_label || activeSimRunId || 'this FEA simulation';
  const sf = typeof s?.safety_factor === 'number' ? s.safety_factor.toFixed(1) : '—';
  const peak = typeof s?.peak_stress_mpa === 'number' ? s.peak_stress_mpa.toFixed(1) : '—';
  const lim = typeof s?.yield_strength_mpa === 'number' ? s.yield_strength_mpa.toFixed(0) : '—';
  const text = `Explain the "${label}" FEA result (Safety factor ${sf}, peak von Mises stress ${peak} MPa vs ${lim} MPa material limit) and whether any design changes are needed.`;
  mod.rpc('agent.draft', {text}).catch(() => {});
  showModeToast('Drafted explanation prompt in chat');
});

const SIM_MULT_STEPS: Array<'auto' | number> = ['auto', 1, 5, 20, 50, 100];
document.getElementById('sim-mult-pill')?.addEventListener('click', () => {
  const idx = SIM_MULT_STEPS.indexOf(simBendingMult);
  simBendingMult = SIM_MULT_STEPS[(idx + 1) % SIM_MULT_STEPS.length];
  const pill = document.getElementById('sim-mult-pill');
  if (pill) {
    const eff = simBendingMult === 'auto' ? simAutoMult : simBendingMult;
    pill.textContent = '×' + eff;
  }
  if (simBendingEnabled) {
    applySimulationDeformation();
  }
});

el.simBendToggle?.addEventListener('change', () => {
  simBendingEnabled = Boolean(el.simBendToggle?.checked);
  const pill = document.getElementById('sim-mult-pill');
  if (pill) pill.hidden = !simBendingEnabled;
  if (el.simMultRow) el.simMultRow.hidden = !simBendingEnabled;
  applySimulationDeformation();
});

el.simMultRow?.querySelectorAll<HTMLButtonElement>('.sc-sim-mult-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const raw = btn.dataset.mult;
    simBendingMult = raw === 'auto' ? 'auto' : Number(raw) || 1;
    el.simMultRow?.querySelectorAll('.sc-sim-mult-btn').forEach(b => b.classList.toggle('is-active', b === btn));
    applySimulationDeformation();
  });
});

async function pollForLiveUpdates(): Promise<void> {
  if (document.hidden || livePollInFlight) return;
  const projectPath = getActiveProjectPath();
  const gltfPath = state.activeModel?.gltfPath || '';
  if (!projectPath && !gltfPath) return;

  if (projectPath !== lastPolledProjectPath) {
    lastPolledProjectPath = projectPath;
    lastObservedSimSignature = null;
  }
  if (gltfPath !== lastPolledGltfPath) {
    lastPolledGltfPath = gltfPath;
    lastObservedGlbMtimeMs = null;
  }

  livePollInFlight = true;
  try {
    const res = await mod.rpc<{
      glbMtimeMs: number | null;
      simSignature: string;
      simCount: number;
    }>('viewer.checkUpdates', {
      projectPath: projectPath || undefined,
      gltfPath: gltfPath || undefined,
    });
    if (!res || gltfPath !== (state.activeModel?.gltfPath || '')) return;

    const nextMtime = typeof res.glbMtimeMs === 'number' ? res.glbMtimeMs : null;
    if (nextMtime !== null) {
      if (lastObservedGlbMtimeMs === null) {
        lastObservedGlbMtimeMs = nextMtime;
      } else if (nextMtime !== lastObservedGlbMtimeMs) {
        lastObservedGlbMtimeMs = nextMtime;
        if (state.activeModel) {
          void loadModel(state.activeModel, {
            preserveCamera: true,
            silent: true,
            toastMessage: 'Model updated',
          });
        } else {
          void discoverAndLoad(projectPath || undefined);
        }
      }
    }

    const nextSig = typeof res.simSignature === 'string' ? res.simSignature : '';
    if (lastObservedSimSignature === null) {
      lastObservedSimSignature = nextSig;
    } else if (nextSig !== lastObservedSimSignature) {
      lastObservedSimSignature = nextSig;
      void refreshSimulationList({preferNewerForActiveCase: true});
    }
  } catch {
    // ignore transient poll failures
  } finally {
    livePollInFlight = false;
  }
}

function startLiveUpdatePoller(): void {
  if (livePollTimer !== null) return;
  livePollTimer = window.setInterval(() => {
    if (!document.hidden) {
      void pollForLiveUpdates();
    }
  }, 2500);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void pollForLiveUpdates();
    }
  });
}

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
  if (mod.context?.params?.mode==='try' && state.parts.length && !isNative()) {
    activeMode='try';renderModeBar();renderModeView();
  }
  startLiveUpdatePoller();
})();
