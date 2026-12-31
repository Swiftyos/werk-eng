import * as THREE from "three";
/** Undo eng_core's tagged Z-up to glTF Y-up conversion for the Z-up viewport. */
export function restoreZUpFromGltf(root, assetExtras) {
    if (typeof assetExtras !== "object" ||
        assetExtras === null ||
        assetExtras.upAxisBeforeConversion !== "Z") {
        return false;
    }
    const conversion = root.getObjectByName("EngineeringToolkit_ZupToYup");
    if (!conversion)
        return false;
    conversion.rotateX(Math.PI / 2);
    root.updateMatrixWorld(true);
    return true;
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
    const discovered = tagged.length > 0
        ? tagged
        : (root.children.length > 0 ? root.children : [root]).map((object, index) => ({
            id: object.name || `part_${index + 1}`,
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
