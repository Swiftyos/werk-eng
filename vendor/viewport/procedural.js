import * as THREE from "three";
import { createEngineeringMaterial } from "./materials.js";
function createGeometry(spec) {
    switch (spec.kind) {
        case "box":
            return new THREE.BoxGeometry(spec.size[0], spec.size[1], spec.size[2]);
        case "cylinder": {
            const geom = new THREE.CylinderGeometry(spec.radius, spec.radius, spec.height, spec.segments ?? 32);
            // Align cylinder axis to Z-up CAD convention
            geom.rotateX(Math.PI / 2);
            return geom;
        }
        case "sphere":
            return new THREE.SphereGeometry(spec.radius, 28, 20);
        case "torus":
            return new THREE.TorusGeometry(spec.radius, spec.tube, 18, 40);
    }
}
/**
 * Construct a Three.js assembly Group and ScenePartMeta list from generic
 * geometric primitives (used when a project has not yet compiled a glTF artifact).
 */
export function buildProceduralAssembly(specs) {
    const group = new THREE.Group();
    group.name = "procedural_assembly";
    const meta = [];
    for (const spec of specs) {
        const geometry = createGeometry(spec.shape);
        const material = createEngineeringMaterial(spec.material, spec.color, {
            metalness: spec.metalness,
            roughness: spec.roughness,
        });
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = spec.id;
        mesh.userData = { partId: spec.id, partName: spec.name };
        if (spec.position) {
            mesh.position.set(spec.position[0], spec.position[1], spec.position[2]);
        }
        if (spec.rotation) {
            mesh.rotation.set(spec.rotation[0], spec.rotation[1], spec.rotation[2]);
        }
        group.add(mesh);
        meta.push({
            id: spec.id,
            name: spec.name,
            material: spec.material,
            color: spec.color,
            parentId: spec.parentId ?? null,
        });
    }
    return { group, meta };
}
