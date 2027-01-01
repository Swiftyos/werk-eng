import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { buildExplodePlan, evaluateExplode } from "./explode.js";
import { fieldColorHex, marginStepFor, NEUTRAL_PART_COLOR, normalizeFieldValue, sampleRampRgb, } from "./field.js";
import { isGenericDefaultMaterial, matchFinish, resolveEngineeringMaterial, upgradeMeshMaterial, visualFinish } from "./materials.js";
import { ensureCleanCadNormals } from "./normals.js";
import { hashPartSeed, updateSurfaceContext, } from "./surface-shader.js";
import { nearestPartHit } from "./picking.js";
import { discoverSceneParts, getPickablePartEntries, mountScenePart, restoreZUpFromGltf, } from "./scene-parts.js";
import { buildAxisSectionPlane, geometryFromShape, sectionCapColor, shapeFromGeometry, sliceShape, } from "./section.js";
import { buildProceduralAssembly } from "./procedural.js";
import { DEFAULT_VIEW_STYLE, } from "./types.js";
const PART_TINT_PALETTE = [
    "#6aa9ff",
    "#7bd389",
    "#f0b254",
    "#d982b5",
    "#6ad1d1",
    "#b594f6",
    "#e6846e",
    "#b6d66b",
];
/**
 * Pure Three.js CAD viewport with studio lighting, orbit controls,
 * exploded view, solid-capped section cutting, part picking,
 * physics/margin overlays, and simulation trajectory playback.
 */
export class CadViewport {
    container;
    renderer;
    scene = new THREE.Scene();
    camera;
    controls;
    modelRoot = new THREE.Group();
    sectionCapRoot = new THREE.Group();
    envRenderTarget = null;
    floorMesh;
    floorUniforms;
    raycaster = new THREE.Raycaster();
    pointerNdc = new THREE.Vector2();
    resizeObserver;
    parts = new Map();
    hiddenParts = new Set();
    callbacks;
    style = { ...DEFAULT_VIEW_STYLE };
    inset = {};
    bounds = { min: [-50, -50, -50], max: [50, 50, 50] };
    worldToMm = 1;
    explodePlan = { movesByPart: {} };
    explodeAmount = 0;
    sectionPlane = null;
    threeClipPlane = null;
    selectedPartId = null;
    hoveredPartId = null;
    activeField = null;
    activeMargins = null;
    rafId = 0;
    dirty = true;
    disposed = false;
    pointerDownAt = null;
    constructor(container, callbacks = {}) {
        this.container = container;
        this.callbacks = callbacks;
        this.renderer = new THREE.WebGLRenderer({
            antialias: true,
            alpha: true,
            preserveDrawingBuffer: true,
        });
        this.renderer.setClearColor(0x000000, 0);
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        this.renderer.localClippingEnabled = true;
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 0.95;
        this.renderer.domElement.style.display = "block";
        this.renderer.domElement.style.width = "100%";
        this.renderer.domElement.style.height = "100%";
        container.appendChild(this.renderer.domElement);
        this.scene.background = null;
        try {
            const pmrem = new THREE.PMREMGenerator(this.renderer);
            const room = new RoomEnvironment();
            this.envRenderTarget = pmrem.fromScene(room, 0.04);
            this.scene.environment = this.envRenderTarget.texture;
            this.scene.environmentIntensity = 0.55;
            room.dispose();
            pmrem.dispose();
        }
        catch {
            // Headless or mocked WebGL environments may not support PMREM generation.
        }
        this.scene.add(this.modelRoot);
        this.scene.add(this.sectionCapRoot);
        this.camera = new THREE.PerspectiveCamera(36, 1, 0.01, 10000);
        this.camera.up.set(0, 0, 1);
        this.camera.position.set(160, -160, 120);
        this.controls = new OrbitControls(this.camera, this.renderer.domElement);
        this.controls.enableDamping = true;
        this.controls.dampingFactor = 0.08;
        this.controls.addEventListener("change", () => {
            this.dirty = true;
            this.callbacks.onCameraChange?.(this.getCameraPose());
        });
        // Balanced studio lighting calibrated for PMREM environment IBL
        const hemi = new THREE.HemisphereLight("#e8eef8", "#23262c", 0.35);
        hemi.position.set(0, 0, 1);
        this.scene.add(hemi);
        const key = new THREE.DirectionalLight("#fffaf2", 1.15);
        key.position.set(180, -140, 240);
        this.scene.add(key);
        const rim = new THREE.DirectionalLight("#9ec5ff", 0.45);
        rim.position.set(-160, 180, 100);
        this.scene.add(rim);
        // Z-up ruled studio floor grid (10 cm minor + 100 cm major lines with radial fade)
        this.floorUniforms = {
            uLine: { value: 0.1 },
            uReach: { value: 260 },
            uHub: { value: new THREE.Vector2(0, 0) },
            uGround: { value: new THREE.Color("#100f11") },
            uMinor: { value: new THREE.Color("#242225") },
            uMajor: { value: new THREE.Color("#393438") },
            uAxis: { value: new THREE.Color("#ea4b71") },
            uPixelRatio: { value: this.renderer.getPixelRatio() },
        };
        const floorMat = new THREE.ShaderMaterial({
            uniforms: this.floorUniforms,
            transparent: true,
            depthWrite: false,
            side: THREE.DoubleSide,
            vertexShader: `
        varying vec3 vWorldPos;
        void main() {
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
            fragmentShader: `
        uniform float uLine;
        uniform float uReach;
        uniform vec2 uHub;
        uniform vec3 uGround;
        uniform vec3 uMinor;
        uniform vec3 uMajor;
        uniform vec3 uAxis;
        uniform float uPixelRatio;
        varying vec3 vWorldPos;

        // Distances in CSS pixels keep each direction crisp at oblique angles.
        vec2 stroke(vec2 distancePx, float width) {
          return 1.0 - smoothstep(vec2(width - 0.5), vec2(width + 0.5), distancePx);
        }

        void main() {
          vec2 p = vWorldPos.xy / uLine;
          vec2 dx = dFdx(p), dy = dFdy(p);
          vec2 px = max(sqrt(dx * dx + dy * dy) * uPixelRatio, vec2(1e-7));
          vec2 minorDist = abs(fract(p + 0.5) - 0.5) / px;
          vec2 majorDist = abs(fract(p * 0.1 + 0.5) - 0.5) * 10.0 / px;
          vec2 axisDist = abs(p) / px;

          // Fade each level independently before its lines become too dense.
          vec2 visible = smoothstep(vec2(4.0), vec2(14.0), 1.0 / px);
          vec2 minorLine = stroke(minorDist, 0.5) * visible;
          vec2 majorLine = stroke(majorDist, 0.55) * smoothstep(vec2(4.0), vec2(14.0), 10.0 / px);
          vec2 ticks = stroke(minorDist, 0.75) * visible * stroke(axisDist.yx, 5.0);
          vec2 axis = max(stroke(axisDist, 0.85), ticks);

          vec3 col = mix(uGround, uMinor, max(minorLine.x, minorLine.y));
          col = mix(col, uMajor, max(majorLine.x, majorLine.y));
          col = mix(col, uAxis, 0.36 * max(axis.x, axis.y));
          float r = length(vWorldPos.xy - uHub) / uReach;
          float alpha = 1.0 - smoothstep(0.36, 1.0, r);
          // From underneath, leave the model visible between the grid strokes.
          if (!gl_FrontFacing) {
            vec2 lines = max(minorLine * 0.16, max(majorLine * 0.28, axis * 0.55));
            alpha *= max(lines.x, lines.y);
          }
          gl_FragColor = vec4(col, alpha);
          #include <colorspace_fragment>
        }
      `,
        });
        this.floorMesh = new THREE.Mesh(new THREE.CircleGeometry(1, 72), floorMat);
        this.floorMesh.renderOrder = -10;
        this.floorMesh.scale.set(260, 260, 1);
        this.scene.add(this.floorMesh);
        this.resizeObserver = new ResizeObserver(() => this.handleResize());
        this.resizeObserver.observe(container);
        this.handleResize();
        const dom = this.renderer.domElement;
        dom.addEventListener("pointermove", this.handlePointerMove);
        dom.addEventListener("pointerdown", this.handlePointerDown);
        dom.addEventListener("pointerup", this.handlePointerUp);
        dom.addEventListener("dblclick", this.handleDoubleClick);
        this.tick();
    }
    /** Update event callbacks without recreating the renderer. */
    setCallbacks(callbacks) {
        this.callbacks = callbacks;
    }
    /** Reserve screen padding (px) for floating side panels and bottom bars. */
    setInset(inset) {
        this.inset = inset;
        this.applyCameraOffset();
        this.dirty = true;
    }
    /** Switch floor grid tone to match light or dark studio themes. */
    setTheme(theme) {
        if (theme === "light") {
            this.floorUniforms.uGround.value.set("#f8f7f8");
            this.floorUniforms.uMinor.value.set("#e3dfe2");
            this.floorUniforms.uMajor.value.set("#cec7cc");
        }
        else {
            this.floorUniforms.uGround.value.set("#100f11");
            this.floorUniforms.uMinor.value.set("#242225");
            this.floorUniforms.uMajor.value.set("#393438");
        }
        this.dirty = true;
    }
    /** Build and mount a domain-agnostic multi-part assembly from geometric primitives. */
    loadProceduralParts(parts) {
        const { group, meta } = buildProceduralAssembly(parts);
        return this.setSceneObject(group, meta);
    }
    /** Load a compiled glTF 2.0 / GLB artifact URL into the viewport. */
    async loadGltf(url, explicitParts, catalog, finishes) {
        const loader = new GLTFLoader();
        const gltf = await loader.loadAsync(url);
        restoreZUpFromGltf(gltf.scene, gltf.asset.extras);
        gltf.scene.userData.nativeMetres = gltf.parser.json.asset.extras?.nativeMetres === true;
        return this.setSceneObject(gltf.scene, explicitParts, catalog, finishes);
    }
    /** Update material appearances for already-mounted parts (e.g. from spine.yaml metadata). */
    applyPartMaterials(overrides) {
        let changed = false;
        for (const override of overrides) {
            const part = this.parts.get(override.id);
            if (!part)
                continue;
            if (!override.material && !override.color)
                continue;
            const nextMaterialName = override.material ?? part.meta.material;
            const surfaceCtx = this.buildSurfaceContext(override.id, part.meta.bounds);
            for (const [mesh, currentOrig] of [...part.originalMaterials.entries()]) {
                const upgraded = upgradeMeshMaterial(currentOrig, nextMaterialName, override.color, surfaceCtx, part.meta.finish);
                if (upgraded !== currentOrig) {
                    const prevList = Array.isArray(currentOrig)
                        ? currentOrig
                        : [currentOrig];
                    for (const m of prevList)
                        m.dispose();
                    part.originalMaterials.set(mesh, upgraded);
                    mesh.material = upgraded;
                    changed = true;
                }
            }
            const firstOrig = part.originalMaterials.values().next().value;
            const nextColor = override.color ??
                (firstOrig
                    ? this.extractMaterialColor(firstOrig, part.meta.color ?? part.tintColor)
                    : part.meta.color);
            part.meta = {
                ...part.meta,
                material: nextMaterialName,
                color: nextColor,
            };
        }
        if (changed) {
            this.applyStyle();
            this.dirty = true;
        }
        return this.getParts();
    }
    /** Mount an existing Three.js Object3D tree as the active assembly. */
    setSceneObject(root, explicitParts, catalog, finishes) {
        this.clearModel();
        const metaById = new Map();
        for (const m of explicitParts ?? [])
            metaById.set(m.id, m);
        const discovered = discoverSceneParts(root);
        // One CAD source can export many named components. Never use the first
        // material of a mixed assembly (or a simulation default) as a blanket finish.
        const sources = (explicitParts ?? []).filter(p => p.kind !== "assembly");
        const inherited = sources.length === 1 && (sources[0].material || sources[0].finish) &&
            !discovered.some(p => p.id === sources[0].id) ? sources[0] : undefined;
        const rootBox = new THREE.Box3().setFromObject(root);
        if (!rootBox.isEmpty()) {
            const sz = rootBox.getSize(new THREE.Vector3());
            const diag = Math.hypot(sz.x, sz.y, sz.z);
            // Compiled glTF scenes are in metres (typically < 5 units); procedural scenes are in mm.
            this.worldToMm = root.userData.nativeMetres || diag > 0 && diag < 5 ? 1000 : 1;
        }
        else {
            this.worldToMm = 1;
        }
        const partMetas = [];
        const explodeInputs = [];
        for (let i = 0; i < discovered.length; i++) {
            const { id } = discovered[i];
            const wrapper = mountScenePart(discovered[i], this.modelRoot);
            const box = new THREE.Box3().setFromObject(wrapper);
            const partBounds = box.isEmpty()
                ? { min: [0, 0, 0], max: [0, 0, 0] }
                : {
                    min: [box.min.x, box.min.y, box.min.z],
                    max: [box.max.x, box.max.y, box.max.z],
                };
            const override = metaById.get(id);
            const discoveredObj = discovered[i].object;
            const nodeUserMaterial = typeof discoveredObj.userData?.material === "string" &&
                discoveredObj.userData.material.length > 0
                ? discoveredObj.userData.material
                : undefined;
            let resolvedMaterialName = override?.material ?? nodeUserMaterial;
            const partFinish = matchFinish(id, finishes) ?? visualFinish(override?.finish) ??
                visualFinish(discoveredObj.userData?.finish);
            let appliedFinish;
            let derivedColor;
            const originalMaterials = new Map();
            const edgeLines = [];
            wrapper.traverse((node) => {
                if (!(node instanceof THREE.Mesh))
                    return;
                const cleanGeo = ensureCleanCadNormals(node.geometry);
                if (cleanGeo !== node.geometry) {
                    node.geometry.dispose();
                    node.geometry = cleanGeo;
                }
                const firstMat = Array.isArray(node.material)
                    ? node.material[0]
                    : node.material;
                const gltfMatName = firstMat?.name && firstMat.name !== "EngineeringDefault"
                    ? firstMat.name
                    : undefined;
                const componentLabel = gltfMatName === node.name || gltfMatName === id;
                const generic = !Array.isArray(node.material) && isGenericDefaultMaterial(firstMat);
                const fallback = !override && !nodeUserMaterial && generic &&
                    (!gltfMatName || componentLabel || gltfMatName === "default") ? inherited : undefined;
                // Component names such as "plate" are not material names (PLA).
                const declared = override?.material ?? nodeUserMaterial ?? fallback?.material;
                const meshMatName = declared ?? (root.userData.nativeMetres || componentLabel ? undefined : gltfMatName);
                resolvedMaterialName ??= meshMatName;
                const label = catalog?.[meshMatName?.toLowerCase()]?.label;
                const engineeringName = label && !resolveEngineeringMaterial(meshMatName) ? label : meshMatName;
                const surfaceCtx = this.buildSurfaceContext(id, partBounds);
                const finish = partFinish ?? visualFinish(node.userData?.finish) ??
                    visualFinish(firstMat?.userData?.finish) ?? visualFinish(fallback?.finish);
                const upgraded = upgradeMeshMaterial(node.material, engineeringName, override?.color ?? fallback?.color, surfaceCtx, finish);
                if (upgraded !== node.material && finish) appliedFinish ??= finish;
                updateSurfaceContext(upgraded, surfaceCtx);
                if (upgraded !== node.material) {
                    const prevList = Array.isArray(node.material)
                        ? node.material
                        : [node.material];
                    for (const m of prevList)
                        m.dispose();
                    node.material = upgraded;
                }
                const matList = Array.isArray(node.material)
                    ? node.material
                    : [node.material];
                for (const m of matList) {
                    m.polygonOffset = true;
                    m.polygonOffsetFactor = 1;
                    m.polygonOffsetUnits = 1;
                }
                originalMaterials.set(node, node.material);
                if (!derivedColor && !isGenericDefaultMaterial(node.material)) {
                    derivedColor = this.extractMaterialColor(node.material, "");
                }
                const edgesGeo = new THREE.EdgesGeometry(node.geometry, 42);
                const edgeMat = new THREE.LineBasicMaterial({
                    color: "#0e1012",
                    transparent: true,
                    opacity: 0.22,
                    depthWrite: false,
                });
                const lines = new THREE.LineSegments(edgesGeo, edgeMat);
                lines.visible = this.style.edges;
                node.add(lines);
                edgeLines.push(lines);
            });
            const tintColor = PART_TINT_PALETTE[i % PART_TINT_PALETTE.length];
            const meta = {
                id,
                name: override?.name ?? id,
                material: resolvedMaterialName,
                finish: appliedFinish,
                color: derivedColor || tintColor,
                parentId: override?.parentId ?? null,
                bounds: partBounds,
            };
            partMetas.push(meta);
            explodeInputs.push({ id, bounds: partBounds });
            this.parts.set(id, {
                meta,
                group: wrapper,
                restPosition: wrapper.position.clone(),
                restQuaternion: wrapper.quaternion.clone(),
                restScale: wrapper.scale.clone(),
                originalMaterials,
                overlayMaterials: new Map(),
                edgeLines,
                tintColor,
            });
        }
        this.recomputeBounds();
        this.explodePlan = buildExplodePlan(explodeInputs);
        this.applyStyle();
        this.fitToView();
        return partMetas;
    }
    getParts() {
        return [...this.parts.values()].map((p) => p.meta);
    }
    getBounds() {
        return this.bounds;
    }
    getCameraPose() {
        return {
            eye: [
                this.camera.position.x,
                this.camera.position.y,
                this.camera.position.z,
            ],
            target: [
                this.controls.target.x,
                this.controls.target.y,
                this.controls.target.z,
            ],
            up: [this.camera.up.x, this.camera.up.y, this.camera.up.z],
        };
    }
    getCameraQuaternion() {
        const q = this.camera.quaternion;
        return [q.x, q.y, q.z, q.w];
    }
    setCameraPose(pose) {
        this.camera.position.set(pose.eye[0], pose.eye[1], pose.eye[2]);
        this.controls.target.set(pose.target[0], pose.target[1], pose.target[2]);
        if (pose.up)
            this.camera.up.set(pose.up[0], pose.up[1], pose.up[2]);
        this.controls.update();
        this.dirty = true;
    }
    /** Point the camera from a direction vector while keeping the assembly framed. */
    lookFrom(direction) {
        const center = this.centerVec();
        const radius = this.boundingRadius();
        const dir = new THREE.Vector3(direction[0], direction[1], direction[2]).normalize();
        const distance = (radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov * 0.5))) *
            1.18;
        this.camera.up.set(0, 0, 1);
        this.controls.target.copy(center);
        this.camera.position.copy(center).addScaledVector(dir, distance);
        this.controls.update();
        this.dirty = true;
    }
    /** Look from a cube direction without changing the Z-up camera convention. */
    turnTo(direction) {
        this.controls.maxPolarAngle =
            direction[2] < 0 || this.camera.position.z < this.controls.target.z
                ? Math.PI
                : Math.PI / 2 - 0.02;
        this.lookFrom(direction);
    }
    /** Frame the entire assembly from the default viewing angle. */
    fitToView() {
        this.lookFrom([1, -1, 0.72]);
    }
    /** Frame the entire assembly while preserving the current viewing angle. */
    fitCurrentView() {
        const direction = this.camera.position.clone().sub(this.controls.target);
        if (direction.lengthSq() < 1e-6) {
            this.fitToView();
            return;
        }
        direction.normalize();
        this.lookFrom([direction.x, direction.y, direction.z]);
    }
    /** Frame a single part cleanly while preserving the current viewing angle. */
    focusPart(partId) {
        const part = this.parts.get(partId);
        if (!part)
            return;
        const box = new THREE.Box3().setFromObject(part.group);
        if (box.isEmpty())
            return;
        const sphere = new THREE.Sphere();
        box.getBoundingSphere(sphere);
        const radius = Math.max(sphere.radius, 1e-3);
        const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
        if (dir.lengthSq() < 1e-6) {
            dir.set(1, -1, 0.72);
        }
        dir.normalize();
        const distance = (radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov * 0.5))) *
            1.35;
        this.controls.target.copy(sphere.center);
        this.camera.position.copy(sphere.center).addScaledVector(dir, distance);
        this.controls.update();
        this.dirty = true;
    }
    /** Capture a data URL thumbnail for saved views or project cards. */
    captureThumbnail(type = "image/jpeg") {
        this.renderNow();
        return this.renderer.domElement.toDataURL(type, 0.78);
    }
    /** Update display style toggles (translucent, partTints, edges, grid). */
    setStyle(partial) {
        this.style = { ...this.style, ...partial };
        this.applyStyle();
        this.dirty = true;
    }
    getStyle() {
        return { ...this.style };
    }
    /** Show or hide an individual part. */
    setPartVisibility(partId, visible) {
        const part = this.parts.get(partId);
        if (!part)
            return;
        if (visible)
            this.hiddenParts.delete(partId);
        else
            this.hiddenParts.add(partId);
        part.group.visible = visible;
        this.dirty = true;
    }
    showAllParts() {
        this.hiddenParts.clear();
        for (const part of this.parts.values())
            part.group.visible = true;
        this.dirty = true;
    }
    getHiddenParts() {
        return [...this.hiddenParts];
    }
    pickPartAtEvent(event) {
        const hit = this.pickAtEvent(event);
        return hit?.partId ?? null;
    }
    exportPartStl(partId) {
        const part = this.parts.get(partId);
        if (!part)
            return null;
        part.group.updateMatrixWorld(true);
        const tris = [];
        const vA = new THREE.Vector3();
        const vB = new THREE.Vector3();
        const vC = new THREE.Vector3();
        const cb = new THREE.Vector3();
        const ab = new THREE.Vector3();
        const scale = this.worldToMm || 1;
        part.group.traverse((obj) => {
            if (!obj.isMesh || !obj.geometry)
                return;
            const geom = obj.geometry;
            const pos = geom.getAttribute('position');
            if (!pos)
                return;
            const index = geom.getIndex();
            const mat = obj.matrixWorld;
            const pushTri = (i0, i1, i2) => {
                vA.fromBufferAttribute(pos, i0).applyMatrix4(mat).multiplyScalar(scale);
                vB.fromBufferAttribute(pos, i1).applyMatrix4(mat).multiplyScalar(scale);
                vC.fromBufferAttribute(pos, i2).applyMatrix4(mat).multiplyScalar(scale);
                cb.subVectors(vC, vB);
                ab.subVectors(vA, vB);
                cb.cross(ab).normalize();
                tris.push(cb.x, cb.y, cb.z, vA.x, vA.y, vA.z, vB.x, vB.y, vB.z, vC.x, vC.y, vC.z);
            };
            if (index) {
                for (let i = 0; i + 2 < index.count; i += 3)
                    pushTri(index.getX(i), index.getX(i + 1), index.getX(i + 2));
            }
            else {
                for (let i = 0; i + 2 < pos.count; i += 3)
                    pushTri(i, i + 1, i + 2);
            }
        });
        const triCount = tris.length / 12;
        const buf = new ArrayBuffer(84 + triCount * 50);
        const view = new DataView(buf);
        const header = `SolidCraft 3D Builds - ${partId}`;
        for (let i = 0; i < Math.min(80, header.length); i++)
            view.setUint8(i, header.charCodeAt(i));
        view.setUint32(80, triCount, true);
        let offset = 84;
        for (let i = 0; i < tris.length; i += 12) {
            for (let k = 0; k < 12; k++) {
                view.setFloat32(offset, tris[i + k], true);
                offset += 4;
            }
            view.setUint16(offset, 0, true);
            offset += 2;
        }
        return buf;
    }
    duplicatePart(partId) {
        const src = this.parts.get(partId);
        if (!src || !src.group.parent)
            return null;
        let n = 2;
        let newId = `${partId}_copy`;
        while (this.parts.has(newId)) {
            newId = `${partId}_copy_${n++}`;
        }
        const clone = src.group.clone(true);
        const dx = Math.max(0.02, ((src.meta.bounds?.max?.[0] ?? 0) - (src.meta.bounds?.min?.[0] ?? 0)) * 0.25);
        clone.position.x += dx;
        const originalMaterials = new Map();
        const edgeLines = [];
        clone.traverse((obj) => {
            if (obj.isMesh) {
                obj.userData = { ...obj.userData, partId: newId };
                if (Array.isArray(obj.material))
                    obj.material = obj.material.map((m) => m.clone());
                else if (obj.material)
                    obj.material = obj.material.clone();
                originalMaterials.set(obj, obj.material);
            }
            else if (obj.isLineSegments) {
                edgeLines.push(obj);
            }
        });
        src.group.parent.add(clone);
        const newMeta = {
            ...src.meta,
            id: newId,
            label: `${src.meta.label || partId} (Copy)`,
        };
        this.parts.set(newId, {
            meta: newMeta,
            group: clone,
            restPosition: clone.position.clone(),
            restQuaternion: clone.quaternion.clone(),
            restScale: clone.scale.clone(),
            originalMaterials,
            overlayMaterials: new Map(),
            edgeLines,
            tintColor: src.tintColor,
        });
        this.recomputeBounds();
        this.applyStyle();
        this.dirty = true;
        return newMeta;
    }
    deletePart(partId) {
        const part = this.parts.get(partId);
        if (!part)
            return false;
        if (part.group.parent)
            part.group.parent.remove(part.group);
        this.parts.delete(partId);
        this.hiddenParts.delete(partId);
        if (this.selectedPartId === partId)
            this.selectedPartId = null;
        this.recomputeBounds();
        this.dirty = true;
        return true;
    }
    /** Set exploded view factor (0 = assembled, 1 = fully exploded). */
    setExplode(amount) {
        this.explodeAmount = Math.min(1, Math.max(0, amount));
        for (const [id, part] of this.parts) {
            const moves = this.explodePlan.movesByPart[id] ?? [];
            const [ox, oy, oz] = evaluateExplode(moves, this.explodeAmount);
            part.group.position.set(part.restPosition.x + ox, part.restPosition.y + oy, part.restPosition.z + oz);
        }
        this.dirty = true;
    }
    /** Enable or clear an axis-aligned section cut with solid Earcut cap faces. */
    setAxisSection(share, config) {
        if (share === null) {
            return this.setSectionPlane(null);
        }
        const built = buildAxisSectionPlane(this.bounds, share, config);
        return this.setSectionPlane({ normal: built.normal, offset: built.offset });
    }
    /** Enable or clear an arbitrary section plane. Returns IDs of intersected parts. */
    setSectionPlane(plane) {
        this.sectionPlane = plane;
        this.clearSectionCaps();
        if (!plane) {
            this.threeClipPlane = null;
            this.applyClippingPlanes([]);
            this.callbacks.onSectionPartsChange?.([]);
            this.dirty = true;
            return [];
        }
        // Three.js clips points where dot(n, p) + constant < 0; we clip dot(n, p) > offset.
        this.threeClipPlane = new THREE.Plane(new THREE.Vector3(-plane.normal[0], -plane.normal[1], -plane.normal[2]), plane.offset);
        this.applyClippingPlanes([this.threeClipPlane]);
        const intersected = [];
        for (const [id, part] of this.parts) {
            if (!part.group.visible)
                continue;
            let hitPart = false;
            part.group.updateMatrixWorld(true);
            part.group.traverse((node) => {
                if (!(node instanceof THREE.Mesh))
                    return;
                const worldGeo = node.geometry.clone();
                worldGeo.applyMatrix4(node.matrixWorld);
                const shape = shapeFromGeometry(worldGeo);
                worldGeo.dispose();
                const result = sliceShape(shape, plane, true);
                if (result.face) {
                    hitPart = true;
                    const capGeo = geometryFromShape(result.face);
                    const capMat = new THREE.MeshStandardMaterial({
                        color: sectionCapColor(part.meta.color ?? part.tintColor),
                        roughness: 0.72,
                        metalness: 0.08,
                        side: THREE.DoubleSide,
                    });
                    this.sectionCapRoot.add(new THREE.Mesh(capGeo, capMat));
                }
                if (result.rim.length > 0) {
                    const rimGeo = new THREE.BufferGeometry();
                    rimGeo.setAttribute("position", new THREE.BufferAttribute(result.rim, 3));
                    const rimMat = new THREE.LineBasicMaterial({ color: "#e8ecef" });
                    this.sectionCapRoot.add(new THREE.LineSegments(rimGeo, rimMat));
                }
            });
            if (hitPart)
                intersected.push(id);
        }
        this.callbacks.onSectionPartsChange?.(intersected);
        this.dirty = true;
        return intersected;
    }
    /** Apply a continuous physics field heatmap overlay (stress, thermal, fluid, rf). */
    setFieldOverlay(overlay) {
        this.activeField = overlay;
        if (overlay)
            this.activeMargins = null;
        this.applyStyle();
        this.dirty = true;
    }
    /** Apply a discrete 4-step requirement margin overlay per part. */
    setMarginOverlay(overlay) {
        this.activeMargins = overlay;
        if (overlay)
            this.activeField = null;
        this.applyStyle();
        this.dirty = true;
    }
    /** Apply a precomputed simulation trajectory frame to matching parts. */
    applyTrajectoryFrame(frame) {
        for (const [id, part] of this.parts) {
            const tr = frame?.transforms[id];
            if (!tr) {
                part.group.position.copy(part.restPosition);
                part.group.quaternion.copy(part.restQuaternion);
                part.group.scale.copy(part.restScale);
                continue;
            }
            if (tr.position) {
                part.group.position.set(tr.position[0], tr.position[1], tr.position[2]);
            }
            if (tr.quaternion) {
                part.group.quaternion.set(tr.quaternion[0], tr.quaternion[1], tr.quaternion[2], tr.quaternion[3]);
            }
            if (tr.scale) {
                part.group.scale.set(tr.scale[0], tr.scale[1], tr.scale[2]);
            }
        }
        this.dirty = true;
    }
    /** Highlight a selected part externally (e.g. from clicking in the right panel). */
    setSelectedPart(partId) {
        this.selectedPartId = partId;
        this.applyStyle();
        this.dirty = true;
    }
    /** Reset style, explode, section cut, hidden parts, overlays, and camera framing. */
    resetAll() {
        this.style = { ...DEFAULT_VIEW_STYLE };
        this.activeField = null;
        this.activeMargins = null;
        this.selectedPartId = null;
        this.showAllParts();
        this.setExplode(0);
        this.setSectionPlane(null);
        this.applyStyle();
        this.fitToView();
    }
    dispose() {
        this.disposed = true;
        cancelAnimationFrame(this.rafId);
        this.resizeObserver.disconnect();
        const dom = this.renderer.domElement;
        dom.removeEventListener("pointermove", this.handlePointerMove);
        dom.removeEventListener("pointerdown", this.handlePointerDown);
        dom.removeEventListener("pointerup", this.handlePointerUp);
        dom.removeEventListener("dblclick", this.handleDoubleClick);
        this.clearModel();
        this.floorMesh.geometry.dispose();
        this.floorMesh.material.dispose();
        if (this.envRenderTarget) {
            this.scene.environment = null;
            this.envRenderTarget.dispose();
            this.envRenderTarget = null;
        }
        this.controls.dispose();
        this.renderer.dispose();
        dom.remove();
    }
    setOverlayMaterial(part, mesh, nextMat) {
        const prev = part.overlayMaterials.get(mesh);
        if (prev && prev !== nextMat) {
            prev.dispose();
        }
        if (nextMat) {
            part.overlayMaterials.set(mesh, nextMat);
            mesh.material = nextMat;
        }
        else {
            part.overlayMaterials.delete(mesh);
        }
    }
    clearModel() {
        this.clearSectionCaps();
        const disposedGeos = new Set();
        const disposedMats = new Set();
        const disposeUniqueMat = (mat) => {
            const list = Array.isArray(mat) ? mat : [mat];
            for (const m of list) {
                if (!disposedMats.has(m)) {
                    disposedMats.add(m);
                    m.dispose();
                }
            }
        };
        for (const part of this.parts.values()) {
            for (const line of part.edgeLines) {
                if (!disposedGeos.has(line.geometry)) {
                    disposedGeos.add(line.geometry);
                    line.geometry.dispose();
                }
                disposeUniqueMat(line.material);
            }
            for (const overlayMat of part.overlayMaterials.values()) {
                disposeUniqueMat(overlayMat);
            }
            part.overlayMaterials.clear();
            for (const [mesh, origMat] of part.originalMaterials) {
                if (!disposedGeos.has(mesh.geometry)) {
                    disposedGeos.add(mesh.geometry);
                    mesh.geometry.dispose();
                }
                disposeUniqueMat(origMat);
            }
            part.originalMaterials.clear();
        }
        this.parts.clear();
        this.hiddenParts.clear();
        this.modelRoot.clear();
    }
    clearSectionCaps() {
        for (const child of this.sectionCapRoot.children) {
            if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
                child.geometry.dispose();
                if (Array.isArray(child.material)) {
                    for (const m of child.material)
                        m.dispose();
                }
                else {
                    child.material.dispose();
                }
            }
        }
        this.sectionCapRoot.clear();
    }
    recomputeBounds() {
        this.modelRoot.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(this.modelRoot);
        if (box.isEmpty()) {
            this.bounds = { min: [-50, -50, -50], max: [50, 50, 50] };
        }
        else {
            this.bounds = {
                min: [box.min.x, box.min.y, box.min.z],
                max: [box.max.x, box.max.y, box.max.z],
            };
        }
        const radius = this.boundingRadius();
        const cx = (this.bounds.min[0] + this.bounds.max[0]) * 0.5;
        const cy = (this.bounds.min[1] + this.bounds.max[1]) * 0.5;
        // Minor lines default to 10 cm (100 mm), major lines 10x minor (100 cm = 1 m)
        const stepMm = this.floorGridStepMm ?? 100;
        const minorStep = stepMm / this.worldToMm;
        const majorStep = minorStep * 10;
        const reach = Math.max(majorStep * 3.5, radius * 8);
        this.floorUniforms.uHub.value.set(cx, cy);
        this.floorUniforms.uReach.value = reach;
        this.floorUniforms.uLine.value = minorStep;
        this.floorMesh.position.set(cx, cy, this.bounds.min[2] - Math.max(0.0005, radius * 0.004));
        this.floorMesh.scale.set(reach, reach, 1);
    }
    /** Set minor floor grid spacing in mm (major is always 10x minor), or null to hide. */
    setFloorGridStepMm(stepMm) {
        if (stepMm === null || stepMm === 0) {
            this.setStyle({ grid: false });
            return;
        }
        this.floorGridStepMm = stepMm;
        this.setStyle({ grid: true });
        this.recomputeBounds();
        this.dirty = true;
    }
    /** Rotate model root between Z-up (default CAD) and Y-up. */
    setUpAxis(axis) {
        this.modelRoot.rotation.x = axis === "Y" ? Math.PI / 2 : 0;
        this.recomputeBounds();
        this.fitCurrentView();
        this.dirty = true;
    }
    /** Apply CAD navigation mouse preset. */
    setControlPreset(preset) {
        if (preset === "onshape" || preset === "solidworks" || preset === "nx") {
            this.controls.mouseButtons = {
                LEFT: THREE.MOUSE.ROTATE,
                MIDDLE: preset === "solidworks" ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN,
                RIGHT: preset === "onshape" ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN,
            };
        }
        else if (preset === "catia") {
            this.controls.mouseButtons = {
                LEFT: THREE.MOUSE.ROTATE,
                MIDDLE: THREE.MOUSE.PAN,
                RIGHT: THREE.MOUSE.ROTATE,
            };
        }
        else {
            this.controls.mouseButtons = {
                LEFT: THREE.MOUSE.ROTATE,
                MIDDLE: THREE.MOUSE.ROTATE,
                RIGHT: THREE.MOUSE.PAN,
            };
        }
    }
    centerVec() {
        return new THREE.Vector3((this.bounds.min[0] + this.bounds.max[0]) * 0.5, (this.bounds.min[1] + this.bounds.max[1]) * 0.5, (this.bounds.min[2] + this.bounds.max[2]) * 0.5);
    }
    boundingRadius() {
        return (Math.hypot(this.bounds.max[0] - this.bounds.min[0], this.bounds.max[1] - this.bounds.min[1], this.bounds.max[2] - this.bounds.min[2]) * 0.5 || 50);
    }
    applyClippingPlanes(planes) {
        this.modelRoot.traverse((node) => {
            if (!(node instanceof THREE.Mesh))
                return;
            const mats = Array.isArray(node.material)
                ? node.material
                : [node.material];
            for (const m of mats) {
                m.clippingPlanes = planes;
                m.needsUpdate = true;
            }
        });
    }
    applyStyle() {
        this.floorMesh.visible = this.style.grid;
        const clipPlanes = this.threeClipPlane ? [this.threeClipPlane] : [];
        for (const [id, part] of this.parts) {
            const isSelected = id === this.selectedPartId;
            const isHovered = id === this.hoveredPartId;
            for (const line of part.edgeLines) {
                line.visible = this.style.edges;
            }
            for (const [mesh, origMat] of part.originalMaterials) {
                if (this.activeField) {
                    this.applyFieldMaterial(part, mesh, id, this.activeField, clipPlanes);
                    continue;
                }
                if (this.activeMargins) {
                    const margin = this.activeMargins.marginByPart[id];
                    const color = margin === undefined
                        ? NEUTRAL_PART_COLOR
                        : marginStepFor(margin).color;
                    this.setOverlayMaterial(part, mesh, new THREE.MeshStandardMaterial({
                        color,
                        roughness: 0.55,
                        metalness: 0.1,
                        polygonOffset: true,
                        polygonOffsetFactor: 1,
                        polygonOffsetUnits: 1,
                        transparent: this.style.translucent,
                        opacity: this.style.translucent ? 0.42 : 1,
                        clippingPlanes: clipPlanes,
                        emissive: isSelected
                            ? new THREE.Color("#2b380c")
                            : new THREE.Color("#000000"),
                    }));
                    continue;
                }
                if (this.style.partTints ||
                    this.style.translucent ||
                    isSelected ||
                    isHovered) {
                    const baseColor = this.style.partTints
                        ? part.tintColor
                        : this.extractMaterialColor(origMat, part.meta.color ?? "#b8bec6");
                    const firstOrig = Array.isArray(origMat) ? origMat[0] : origMat;
                    const origRoughness = firstOrig instanceof THREE.MeshStandardMaterial
                        ? firstOrig.roughness
                        : 0.48;
                    const origMetalness = firstOrig instanceof THREE.MeshStandardMaterial
                        ? firstOrig.metalness
                        : 0.18;
                    const origClearcoat = firstOrig instanceof THREE.MeshPhysicalMaterial
                        ? firstOrig.clearcoat
                        : 0;
                    const origClearcoatRoughness = firstOrig instanceof THREE.MeshPhysicalMaterial
                        ? firstOrig.clearcoatRoughness
                        : 0.3;
                    this.setOverlayMaterial(part, mesh, new THREE.MeshPhysicalMaterial({
                        color: baseColor,
                        roughness: this.style.partTints ? 0.44 : origRoughness,
                        metalness: this.style.partTints ? 0.18 : origMetalness,
                        clearcoat: this.style.partTints ? 0 : origClearcoat,
                        clearcoatRoughness: origClearcoatRoughness,
                        polygonOffset: true,
                        polygonOffsetFactor: 1,
                        polygonOffsetUnits: 1,
                        transparent: this.style.translucent,
                        opacity: this.style.translucent ? 0.38 : 1,
                        depthWrite: !this.style.translucent,
                        clippingPlanes: clipPlanes,
                        emissive: isSelected
                            ? new THREE.Color("#33440d")
                            : isHovered
                                ? new THREE.Color("#1f2612")
                                : new THREE.Color("#000000"),
                    }));
                    continue;
                }
                this.setOverlayMaterial(part, mesh, null);
                mesh.material = origMat;
                const mats = Array.isArray(origMat) ? origMat : [origMat];
                for (const m of mats) {
                    m.clippingPlanes = clipPlanes;
                    // Solid is a CAD visibility mode, not authored glass or glTF alpha.
                    // Transparent mode uses its own overlay above.
                    if (m.transparent || m.opacity !== 1 || !m.depthWrite || m.transmission > 0) {
                        m.transparent = false;
                        m.opacity = 1;
                        m.depthWrite = true;
                        if (m.transmission > 0)
                            m.transmission = 0;
                        m.needsUpdate = true;
                    }
                }
            }
        }
    }
    applyFieldMaterial(part, mesh, partId, overlay, clipPlanes) {
        const pos = mesh.geometry.getAttribute("position");
        if (!pos)
            return;
        mesh.updateMatrixWorld(true);
        const colors = new Float32Array(pos.count * 3);
        const p = new THREE.Vector3();
        const fallback = new THREE.Color(NEUTRAL_PART_COLOR);
        const limitColor = new THREE.Color(fieldColorHex(Infinity, overlay.scale));
        for (let i = 0; i < pos.count; i++) {
            p.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
            const val = overlay.sample(partId, [p.x, p.y, p.z]);
            if (val === null || !Number.isFinite(val)) {
                colors[i * 3] = fallback.r;
                colors[i * 3 + 1] = fallback.g;
                colors[i * 3 + 2] = fallback.b;
            }
            else if (overlay.scale.limit !== undefined &&
                val > overlay.scale.limit) {
                colors[i * 3] = limitColor.r;
                colors[i * 3 + 1] = limitColor.g;
                colors[i * 3 + 2] = limitColor.b;
            }
            else {
                const [r, g, b] = sampleRampRgb(overlay.scale.lens, normalizeFieldValue(val, overlay.scale));
                colors[i * 3] = r;
                colors[i * 3 + 1] = g;
                colors[i * 3 + 2] = b;
            }
        }
        mesh.geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        this.setOverlayMaterial(part, mesh, new THREE.MeshStandardMaterial({
            vertexColors: true,
            roughness: 0.58,
            metalness: 0.05,
            clippingPlanes: clipPlanes,
        }));
    }
    buildSurfaceContext(partId, bounds) {
        const scale = this.worldToMm;
        const sizeMm = bounds
            ? [
                Math.max((bounds.max[0] - bounds.min[0]) * scale, 1),
                Math.max((bounds.max[1] - bounds.min[1]) * scale, 1),
                Math.max((bounds.max[2] - bounds.min[2]) * scale, 1),
            ]
            : [100, 100, 20];
        return {
            worldToMm: scale,
            partSizeMm: sizeMm,
            seed: hashPartSeed(partId),
        };
    }
    extractMaterialColor(mat, fallback) {
        const first = Array.isArray(mat) ? mat[0] : mat;
        if (first && "color" in first && first.color instanceof THREE.Color) {
            return `#${first.color.getHexString()}`;
        }
        return fallback;
    }
    handleResize() {
        const width = Math.max(1, this.container.clientWidth);
        const height = Math.max(1, this.container.clientHeight);
        this.camera.aspect = width / height;
        this.applyCameraOffset();
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(width, height, false);
        this.dirty = true;
    }
    applyCameraOffset() {
        const width = Math.max(1, this.container.clientWidth);
        const height = Math.max(1, this.container.clientHeight);
        const dx = ((this.inset.right ?? 0) - (this.inset.left ?? 0)) * 0.5;
        const dy = ((this.inset.bottom ?? 0) - (this.inset.top ?? 0)) * 0.5;
        if (dx !== 0 || dy !== 0) {
            this.camera.setViewOffset(width, height, dx, dy, width, height);
        }
        else {
            this.camera.clearViewOffset();
        }
    }
    pickAtEvent(event) {
        const rect = this.renderer.domElement.getBoundingClientRect();
        this.pointerNdc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        this.pointerNdc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
        this.raycaster.setFromCamera(this.pointerNdc, this.camera);
        const plane = this.sectionPlane;
        const keep = plane
            ? (pt) => plane.normal[0] * pt.x +
                plane.normal[1] * pt.y +
                plane.normal[2] * pt.z <=
                plane.offset
            : undefined;
        const entries = getPickablePartEntries(this.parts, this.hiddenParts);
        return nearestPartHit(this.raycaster.ray, entries, keep);
    }
    handlePointerMove = (event) => {
        const hit = this.pickAtEvent(event);
        const nextHover = hit?.partId ?? null;
        if (nextHover !== this.hoveredPartId) {
            this.hoveredPartId = nextHover;
            this.applyStyle();
            this.dirty = true;
            this.callbacks.onHoverPart?.(nextHover);
        }
        if (this.activeField && hit) {
            const value = this.activeField.sample(hit.partId, hit.point);
            if (value !== null && Number.isFinite(value)) {
                this.callbacks.onProbe?.({
                    partId: hit.partId,
                    point: hit.point,
                    value,
                    unit: this.activeField.scale.unit,
                });
                return;
            }
        }
        this.callbacks.onProbe?.(null);
    };
    handlePointerDown = (event) => {
        this.pointerDownAt = [event.clientX, event.clientY];
    };
    handlePointerUp = (event) => {
        if (!this.pointerDownAt)
            return;
        const dist = Math.hypot(event.clientX - this.pointerDownAt[0], event.clientY - this.pointerDownAt[1]);
        this.pointerDownAt = null;
        if (dist > 5)
            return; // Dragged camera, not a click.
        const hit = this.pickAtEvent(event);
        if (this.callbacks.pickOverlay?.(this.raycaster.ray, hit?.distance ?? Infinity))
            return;
        this.selectedPartId = hit?.partId ?? null;
        this.applyStyle();
        this.dirty = true;
        this.callbacks.onSelectPart?.(this.selectedPartId);
    };
    handleDoubleClick = (event) => {
        const hit = this.pickAtEvent(event);
        this.callbacks.onDoubleClickPart?.(hit?.partId ?? null);
    };
    renderNow() {
        this.controls.update();
        this.callbacks.beforeRender?.();
        this.renderer.render(this.scene, this.camera);
        this.dirty = false;
    }
    tick = () => {
        if (this.disposed)
            return;
        this.rafId = requestAnimationFrame(this.tick);
        if (this.dirty) {
            this.renderNow();
        }
        else {
            this.controls.update();
        }
    };
}
