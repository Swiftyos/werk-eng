import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import test from 'node:test';

// Use the same Three.js instance as the viewer's browser import map.
registerHooks({resolve(name, context, next) {
  if (name === 'three') name = new URL('../vendor/three/build/three.module.js', import.meta.url).href;
  return next(name, context);
}});
const THREE = await import('three');
const {matchFinish, upgradeMeshMaterial} = await import('../vendor/viewport/materials.js');

test('exact ID wins over longest matching prefix and model default', () => {
  const rules = {'*': 'satin-paint', 'cap_*': 'brushed-metal', 'cap_end_*': 'black-oxide', cap_end_1: 'zinc-plated'};
  assert.equal(matchFinish('cap_end_1', rules), 'zinc-plated');
  assert.equal(matchFinish('cap_end_2', rules), 'black-oxide');
  assert.equal(matchFinish('cap_top', rules), 'brushed-metal');
  assert.equal(matchFinish('body', rules), 'satin-paint');
  assert.equal(matchFinish('body'), undefined);
});

test('coating changes optics, not engineering identity; unknown finish falls back to substrate', () => {
  const source = new THREE.MeshStandardMaterial();
  const coat = upgradeMeshMaterial(source, 'aluminum', '#aa1100', undefined, 'matte-powder-coat');
  const bare = upgradeMeshMaterial(source, 'aluminum', undefined, undefined, 'unknown');
  assert.equal(coat.name, 'aluminum');
  assert.equal(coat.color.getHexString(), 'aa1100');
  assert.equal(coat.metalness, 0);
  assert.ok(bare.metalness > 0.8);
  assert.ok(coat.roughness > bare.roughness);
});

test('authored textures and transparent materials survive a finish rule', () => {
  const originals = [new THREE.MeshStandardMaterial({normalMap: new THREE.Texture()}), new THREE.MeshStandardMaterial({transparent: true})];
  assert.equal(upgradeMeshMaterial(originals, 'steel', undefined, undefined, 'gloss-paint'), originals);
});
