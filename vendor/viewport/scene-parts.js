import * as THREE from "three";
/** Undo Z-up to glTF Y-up conversion (eng_core or SolidCraft) for the Z-up viewport. */
export function restoreZUpFromGltf(root, assetExtras) {
    if (typeof assetExtras === "object" &&
        assetExtras !== null &&
        assetExtras.upAxisBeforeConversion === "Z") {
        const conversion = root.getObjectByName("EngineeringToolkit_ZupToYup");
        if (conversion) {
            conversion.rotateX(Math.PI / 2);
            root.updateMatrixWorld(true);
            return true;
        }
    }
    // SolidCraft GLB exports wrap Z-up CAD scenes in a single root node with -90deg X rotation.
    if (root.children.length === 1) {
        const single = root.children[0];
        const q = single.quaternion;
        const s = Math.SQRT1_2;
        if (Math.abs(Math.abs(q.x) - s) < 1e-3 &&
            Math.abs(q.y) < 1e-3 &&
            Math.abs(q.z) < 1e-3 &&
            Math.abs(Math.abs(q.w) - s) < 1e-3 &&
            q.x * q.w < 0) {
            single.rotateX(Math.PI / 2);
            root.updateMatrixWorld(true);
            return true;
        }
    }
    return false;
}
function taggedPartId(object) {
    const nodeId = object.userData.nodeId;
    if (typeof nodeId === "string" && nodeId.length > 0)
        return nodeId;
    const partId = object.userData.partId;
    if (typeof partId === "string" && partId.length > 0)
        return partId;
    return null;
}
/**
 * Find the renderable leaf parts in a scene without losing their spine IDs.
 * Tagged assembly ancestors are excluded when they contain tagged descendants.
 * Untagged glTF scenes retain the original top-level-child fallback.
 */
export function discoverSceneParts(root) {
    root.updateMatrixWorld(true);
    const tagged = [];
    const visit = (object) => {
        let hasTaggedDescendant = false;
        for (const child of object.children) {
            if (visit(child))
                hasTaggedDescendant = true;
        }
        const id = taggedPartId(object);
        if (id && !hasTaggedDescendant)
            tagged.push({ id, object });
        return Boolean(id) || hasTaggedDescendant;
    };
    visit(root);
    let container = root;
    while (tagged.length === 0 &&
        container.children.length === 1 &&
        !container.children[0].isMesh &&
        container.children[0].children.length > 0) {
        container = container.children[0];
    }
    const seenIds = new Set();
    const uniqueId = (base) => {
        if (!seenIds.has(base)) {
            seenIds.add(base);
            return base;
        }
        let n = 2;
        while (seenIds.has(`${base}_${n}`)) n += 1;
        const next = `${base}_${n}`;
        seenIds.add(next);
        return next;
    };
    const discovered = tagged.length > 0
        ? tagged
        : (container.children.length > 0 ? container.children : [container]).map((object, index) => ({
            id: uniqueId(object.name || `part_${index + 1}`),
            object,
        }));
    return discovered.map(({ id, object }) => ({
        id,
        object,
        worldMatrix: object.matrixWorld.clone(),
    }));
}
/** Mount one discovered part at its original world transform. */
export function mountScenePart(part, modelRoot) {
    modelRoot.updateWorldMatrix(true, false);
    const wrapper = new THREE.Group();
    wrapper.name = part.id;
    const localMatrix = new THREE.Matrix4()
        .copy(modelRoot.matrixWorld)
        .invert()
        .multiply(part.worldMatrix);
    localMatrix.decompose(wrapper.position, wrapper.quaternion, wrapper.scale);
    modelRoot.add(wrapper);
    wrapper.add(part.object);
    part.object.position.set(0, 0, 0);
    part.object.quaternion.identity();
    part.object.scale.set(1, 1, 1);
    part.object.updateMatrix();
    wrapper.updateMatrixWorld(true);
    return wrapper;
}
/** Build picking entries without hidden or explicitly invisible parts. */
export function getPickablePartEntries(parts, hiddenParts) {
    const entries = [];
    for (const [id, part] of parts) {
        if (hiddenParts.has(id) || !part.group.visible)
            continue;
        entries.push([id, part.group]);
    }
    return entries;
}
