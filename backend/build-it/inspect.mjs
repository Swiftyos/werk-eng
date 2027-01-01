// Offline authoring helper. Use the viewer's loader and ID rules without a GPU.
import {registerHooks} from 'node:module';
import {readFile} from 'node:fs/promises';
import {loadGuide} from '../../dist/build-it/load.js';
import {compileGuide} from '../../dist/build-it/index.js';

registerHooks({resolve(name, context, next) {
  if (name === 'three') name = new URL('../../vendor/three/build/three.module.js', import.meta.url).href;
  return next(name, context);
}});
const THREE = await import('three');
const {GLTFLoader} = await import('../../vendor/three/examples/jsm/loaders/GLTFLoader.js');
const {discoverSceneParts, restoreZUpFromGltf} = await import('../../vendor/viewport/scene-parts.js');
const [model, source] = process.argv.slice(2);
if (!model?.endsWith('.glb')) throw new Error('Usage: node backend/build-it/inspect.mjs model.glb [guide.json | --parts]');
const bytes = await readFile(model);
const gltf = await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), '');
restoreZUpFromGltf(gltf.scene, gltf.asset.extras);
const frame = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
const parts = discoverSceneParts(gltf.scene).map(({id, object}) => {
  const box = new THREE.Box3().setFromObject(object).applyMatrix4(frame);
  return {id, center: box.getCenter(new THREE.Vector3()).toArray(), size: box.getSize(new THREE.Vector3()).toArray()};
});
const output = source === '--parts' ? parts : source ? compileGuide(parts, JSON.parse(await readFile(source, 'utf8'))) : await loadGuide(model, parts);
console.log(JSON.stringify(output));
