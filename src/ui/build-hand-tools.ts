import * as T from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {releaseProps} from './build-props.ts';

export const handTools = {
  screwdriver: 'Driver',
  flathead_screwdriver: 'Flathead',
  pliers: 'Pliers',
  measuring_tape_01: 'Tape',
};
export type HandTool = keyof typeof handTools;

// One load per asset per viewer. Clones borrow the same geometries and PBR maps.
export function toolLibrary(redraw: () => void) {
  const templates = new Map<HandTool, Promise<T.Group>>();
  let disposed = false;
  function load(name: HandTool) {
    const url = './workshop/' + name + '.glb';
    return new GLTFLoader().loadAsync(url).then(({scene}) => {
      scene.traverse((node) => {
        node.userData.handTool = name;
        if (node instanceof T.Mesh) node.castShadow = node.receiveShadow = true;
      });
      // Source units are metres. Put the working end at zero and the grip along +Y.
      if (name === 'pliers') scene.rotation.z = Math.PI;
      else if (name !== 'measuring_tape_01') scene.rotation.x = Math.PI;
      const bounds = new T.Box3().setFromObject(scene, true);
      const model = new T.Group();
      model.add(scene);
      if (name !== 'measuring_tape_01') {
        scene.position.y = -bounds.min.y;
        model.scale.setScalar(1 / (bounds.max.y - bounds.min.y));
      } else model.scale.setScalar(1000);
      if (disposed) releaseProps(model);
      return model;
    });
  }
  function attach(parent: T.Group, name: HandTool, fallback?: T.Group) {
    if (!templates.has(name)) templates.set(name, load(name));
    templates
      .get(name)!
      .then((model) => {
        if (disposed) return;
        if (fallback) {
          fallback.removeFromParent();
          releaseProps(fallback);
        }
        parent.add(model.clone());
        redraw();
      })
      .catch((error) => console.warn('Workshop model unavailable:', name, error));
  }
  return {
    attach,
    dispose() {
      disposed = true;
      templates.clear();
    },
  };
}

export function grip(tool: T.Group, open: number) {
  const a = tool.getObjectByName('pliers_a'),
    b = tool.getObjectByName('pliers_b');
  if (a && b) {
    a.rotation.z = -open * 0.11;
    b.rotation.z = open * 0.11;
  }
}
