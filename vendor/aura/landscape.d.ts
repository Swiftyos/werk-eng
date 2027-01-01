import type * as THREE from 'three';

export const fieldTrees:[number,number,number][];

/** Z-up, metres. Render directly to sRGB; see landscape.js for the matching sun. */
export function landscape(scene: THREE.Scene, camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, park?: [number,number,number][], paths?: [number,number]): {
  /** Elapsed simulation seconds and wind speed in m/s. */
  update(seconds: number, wind: number): void;
  dispose(): void;
};
