import * as THREE from 'three';
import {GLTFLoader, type GLTF} from 'three/addons/loaders/GLTFLoader.js';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';

export interface MountViewerOptions {
  fileName?: string;
}

export interface MountedViewer {
  dispose(): void;
}

function themeColor(variable: string, fallback: THREE.Color | null = null): THREE.Color | null {
  const value = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
  if (!value) return fallback;
  const color = new THREE.Color();
  try {
    color.setStyle(value);
    return color;
  } catch (_) {
    return fallback;
  }
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function disposeObject(root: THREE.Object3D | null): void {
  if (!root) return;
  root.traverse((object: THREE.Object3D) => {
    const mesh = object as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    if (!mesh.material) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    materials.forEach((material: THREE.Material) => {
      Object.values(material).forEach((value: unknown) => {
        if (value && typeof value === 'object' && 'isTexture' in value && (value as THREE.Texture).isTexture) {
          (value as THREE.Texture).dispose();
        }
      });
      material.dispose();
    });
  });
}

/**
 * Mount a self-contained glTF/GLB in a local, theme-aware orbit viewer.
 * The caller rejects external buffer/image URIs before calling this function.
 */
export async function mountViewer(
  container: HTMLElement,
  bytes: Uint8Array,
  {fileName = 'artifact.glb'}: MountViewerOptions = {},
): Promise<MountedViewer> {
  if (!(bytes instanceof Uint8Array)) throw new Error('Viewer expected a Uint8Array from file.read.');
  if (!container) throw new Error('Viewer container is missing.');

  const floorColor = themeColor('--color-floor', themeColor('--color-canvas'));
  const inkColor = themeColor('--color-ink');
  const primaryColor = themeColor('--color-primary', inkColor);
  const onPrimaryColor = themeColor('--color-on-primary', inkColor);
  const gridMainColor = themeColor('--color-hairline-strong', inkColor);
  const gridSoftColor = themeColor('--color-hairline-soft', primaryColor);

  const scene = new THREE.Scene();
  if (floorColor) scene.background = floorColor.clone();
  const camera = new THREE.PerspectiveCamera(42, 1, 0.001, 10000);
  const renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.domElement.setAttribute('aria-label', `Interactive 3D preview of ${fileName}`);
  renderer.domElement.setAttribute('role', 'img');
  container.replaceChildren(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.screenSpacePanning = true;

  const hemisphere = new THREE.HemisphereLight(primaryColor || undefined, floorColor || undefined, 1.35);
  const ambient = new THREE.AmbientLight(onPrimaryColor || undefined, 0.75);
  const key = new THREE.DirectionalLight(onPrimaryColor || undefined, 2.1);
  const fill = new THREE.DirectionalLight(primaryColor || undefined, 0.85);
  key.position.set(4, 7, 5);
  fill.position.set(-5, 2, -4);
  scene.add(hemisphere, ambient, key, fill);

  let model: THREE.Group | null = null;
  let grid: THREE.GridHelper | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let frameId = 0;
  let disposed = false;

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frameId);
    resizeObserver?.disconnect();
    controls.dispose();
    disposeObject(model);
    if (grid) {
      grid.geometry.dispose();
      const materials = Array.isArray(grid.material) ? grid.material : [grid.material];
      materials.forEach(material => material.dispose());
    }
    if (model) scene.remove(model);
    if (grid) scene.remove(grid);
    scene.remove(hemisphere, ambient, key, fill);
    renderer.dispose();
    renderer.domElement.remove();
  }

  try {
    const loader = new GLTFLoader();
    const gltf = await new Promise<GLTF>((resolve, reject) => {
      const onError = (error: unknown) =>
        reject(error instanceof Error ? error : new Error(String((error as {message?: unknown} | null)?.message || error)));
      if (fileName.toLowerCase().endsWith('.gltf')) {
        loader.parse(new TextDecoder().decode(bytes), '', resolve, onError);
      } else {
        loader.parse(exactArrayBuffer(bytes), '', resolve, onError);
      }
    });
    if (disposed) {
      disposeObject(gltf.scene);
      return {dispose() {}};
    }

    model = gltf.scene;
    scene.add(model);
    const bounds = new THREE.Box3().setFromObject(model);
    if (bounds.isEmpty()) throw new Error('The glTF contains no bounded mesh geometry.');
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    const maxDimension = Math.max(size.x, size.y, size.z, 0.001);

    grid = new THREE.GridHelper(
      maxDimension * 4,
      40,
      gridMainColor || undefined,
      gridSoftColor || undefined,
    );
    grid.position.y = bounds.min.y - maxDimension * 0.002;
    const gridMaterials = Array.isArray(grid.material) ? grid.material : [grid.material];
    gridMaterials.forEach(mat => {
      mat.transparent = true;
      mat.opacity = 0.55;
    });
    scene.add(grid);

    camera.near = Math.max(maxDimension / 10000, 0.000001);
    camera.far = Math.max(maxDimension * 1000, 1000);
    camera.position.set(
      center.x + maxDimension * 1.35,
      center.y + maxDimension * 0.85,
      center.z + maxDimension * 1.55,
    );
    camera.lookAt(center);
    camera.updateProjectionMatrix();
    controls.target.copy(center);
    controls.minDistance = maxDimension * 0.03;
    controls.maxDistance = maxDimension * 30;
    controls.update();

    key.position.set(center.x + maxDimension * 3, center.y + maxDimension * 5, center.z + maxDimension * 4);
    fill.position.set(center.x - maxDimension * 4, center.y + maxDimension * 2, center.z - maxDimension * 3);

    function resize() {
      const width = Math.max(container.clientWidth, 1);
      const height = Math.max(container.clientHeight, 1);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    }

    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);
    resize();

    function animate() {
      if (disposed) return;
      controls.update();
      renderer.render(scene, camera);
      frameId = requestAnimationFrame(animate);
    }
    animate();
    return {dispose};
  } catch (error) {
    dispose();
    throw error;
  }
}
