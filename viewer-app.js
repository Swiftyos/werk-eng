import {CadViewport} from './vendor/viewport/viewport.js';
import {createViewBar} from './viewbar.js';

const mod = window.n8nWerkMod;
const MM_PER_IN = 25.4;

const el = {
  projectTitle: document.getElementById('project-title'),
  pathForm: document.getElementById('path-form'),
  pathInput: document.getElementById('path-input'),
  modelSelect: document.getElementById('model-select'),
  viewportHost: document.getElementById('viewport-host'),
  sectionDragOverlay: document.getElementById('section-drag-overlay'),
  settingsBackdrop: document.getElementById('settings-backdrop'),
  hudMeta: document.getElementById('hud-meta'),
  hudDims: document.getElementById('hud-dims'),
  hudHover: document.getElementById('hud-hover'),
  loadingOverlay: document.getElementById('loading-overlay'),
  loadingTitle: document.getElementById('loading-title'),
  loadingProgress: document.getElementById('loading-progress'),
  loadingSub: document.getElementById('loading-sub'),
  errorOverlay: document.getElementById('error-overlay'),
  errorMsg: document.getElementById('error-msg'),
  retryBtn: document.getElementById('retry-btn'),
  viewbar: document.getElementById('viewbar'),
  keptCube: document.getElementById('kept-cube'),
};

const state = {
  rootPath: '',
  models: [],
  activeModel: null,
  spine: {parts: {}},
  parts: [],
  selectedPartId: null,
  hoveredPartId: null,
  hiddenParts: new Set(),
  suppressedParts: new Set(),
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

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function formatPartLabel(part) {
  return (part.name || part.id || 'Part').replace(/_/g, ' ');
}

function base64ToUint8Array(base64) {
  const bin = atob(base64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function showLoading(title, sub, pct = 0) {
  el.errorOverlay.hidden = true;
  el.loadingOverlay.hidden = false;
  el.loadingTitle.textContent = title;
  el.loadingSub.textContent = sub;
  el.loadingProgress.style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

function hideLoading() {
  el.loadingOverlay.hidden = true;
}

function showError(msg) {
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

let viewbar = null;
const viewport = new CadViewport(el.viewportHost, {
  onSelect: partId => {
    state.selectedPartId = partId;
    viewbar?.render();
  },
  onHover: partId => {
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

let lastTheme = null;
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

function togglePartVisibility(partId) {
  const isHidden = state.hiddenParts.has(partId);
  if (isHidden) state.hiddenParts.delete(partId);
  else state.hiddenParts.add(partId);
  viewport.setPartVisibility(partId, isHidden);
}

function isolatePart(partId) {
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

function initViewBar(initialPrefs) {
  viewbar = createViewBar({
    viewport,
    container: el.viewbar,
    keptCubeEl: el.keptCube,
    dragOverlayEl: el.sectionDragOverlay,
    settingsBackdropEl: el.settingsBackdrop,
    initialPrefs,
    onSavePrefs: prefs => {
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
    onSelectPart: partId => {
      state.selectedPartId = partId;
      viewport.setSelectedPart(partId);
    },
    onFocusPart: partId => {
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
    onExportPart: partId => {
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
    onRenamePart: (partId, nextName) => {
      const part = state.parts.find(p => p.id === partId);
      if (part) part.label = nextName;
    },
    onDuplicatePart: partId => {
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
    onSuppressPart: partId => {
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
    onDeletePart: partId => {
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
  let rDownPos = null;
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
      viewBar.openContextMenu(hitId, ev.clientX, ev.clientY);
    }
  });
}

let activeBlobUrl = null;

async function loadModel(model) {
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

    const parts = await viewport.loadGltf(activeBlobUrl);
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
    showError(err?.message || String(err));
  }
}

async function discoverAndLoad(explicitPath) {
  showLoading('Scanning 3D builds…', explicitPath || 'Resolving path', 4);
  try {
    const res = await mod.rpc('solidcraft.discover', {
      path: explicitPath || undefined,
      workspacePath: mod.context?.workspacePath || undefined,
    });
    state.rootPath = res.rootPath;
    state.models = res.models || [];
    el.pathInput.value = res.rootPath || '';

    el.modelSelect.replaceChildren();
    if (state.models.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No 3D models found';
      el.modelSelect.appendChild(opt);
      showError(`No .gltf, .glb, or .step/.stp models were found in ${res.rootPath}.`);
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
    showError(err?.message || String(err));
  }
}

/* ── Event wiring ── */
el.pathForm.addEventListener('submit', ev => {
  ev.preventDefault();
  const next = el.pathInput.value.trim();
  if (next) discoverAndLoad(next);
});

el.modelSelect.addEventListener('change', () => {
  const m = state.models.find(x => x.id === el.modelSelect.value);
  if (m) loadModel(m);
});

el.retryBtn.addEventListener('click', () => {
  if (state.activeModel) loadModel(state.activeModel);
  else discoverAndLoad(el.pathInput.value.trim() || undefined);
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
