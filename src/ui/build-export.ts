import * as THREE from 'three';

export function partSTL(pivot: THREE.Group, mmPerUnit: number): Blob {
  if (!Number.isFinite(mmPerUnit) || mmPerUnit <= 0) throw new RangeError('Invalid millimetre scale');
  const meshes: {geometry: THREE.BufferGeometry; matrix: THREE.Matrix4; count: number}[] = [];
  let triangles = 0;
  function collect(node: THREE.Object3D, parent: THREE.Matrix4) {
    const matrix = node.matrixAutoUpdate
      ? new THREE.Matrix4().compose(node.position, node.quaternion, node.scale)
      : node.matrix.clone();
    matrix.premultiply(parent);
    if (node instanceof THREE.Mesh) {
      const geometry: THREE.BufferGeometry = node.geometry;
      const count = Math.floor((geometry.index ?? geometry.getAttribute('position')).count / 3);
      meshes.push({geometry, matrix, count});
      triangles += count;
    }
    for (const child of node.children) collect(child, matrix);
  }
  // Undo build-scene's CAD-to-guide rotation, retaining the model's centering
  // offset but none of the animated pivot or its ancestors' transforms.
  const cad = new THREE.Matrix4().makeRotationX(Math.PI / 2).scale(new THREE.Vector3().setScalar(mmPerUnit));
  for (const child of pivot.children) collect(child, cad);
  if (!triangles) throw new Error('Part has no triangles');

  const buffer = new ArrayBuffer(84 + 50 * triangles);
  const data = new DataView(buffer);
  data.setUint32(80, triangles, true);
  let offset = 84;
  function write(v: THREE.Vector3) {
    data.setFloat32(offset, v.x, true);
    data.setFloat32(offset + 4, v.y, true);
    data.setFloat32(offset + 8, v.z, true);
    offset += 12;
  }
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), normal = new THREE.Vector3();
  for (const {geometry, matrix, count} of meshes) {
    const position = geometry.getAttribute('position'), index = geometry.index;
    const mirrored = matrix.determinant() < 0;
    function vertex(v: THREE.Vector3, i: number) {
      v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix);
    }
    for (let i = 0; i < count * 3; i += 3) {
      vertex(a, i);
      vertex(b, i + (mirrored ? 2 : 1));
      vertex(c, i + (mirrored ? 1 : 2));
      THREE.Triangle.getNormal(a, b, c, normal);
      write(normal);
      write(a);
      write(b);
      write(c);
      offset += 2; // zero attribute bytes
    }
  }
  return new Blob([buffer], {type: 'model/stl'});
}

export function download(blob: Blob, filename: string): void {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  }
}
