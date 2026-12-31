import * as THREE from "three";
const TRIANGLES_PER_LOT = 32;
const lotCache = new WeakMap();
function getLots(geometry) {
    const cached = lotCache.get(geometry);
    if (cached)
        return cached;
    const posAttr = geometry.getAttribute("position");
    const positions = posAttr.array;
    const indices = geometry.getIndex()?.array ?? null;
    const triangleCount = Math.floor((indices ? indices.length : positions.length / 3) / 3);
    const lotCount = Math.ceil(triangleCount / TRIANGLES_PER_LOT);
    const boxes = new Float32Array((lotCount + 1) * 6);
    for (let i = 0; i < boxes.length; i++) {
        boxes[i] = i % 6 < 3 ? Infinity : -Infinity;
    }
    for (let c = 0; c < triangleCount * 3; c++) {
        const v = (indices ? indices[c] : c) * 3;
        const offset = (Math.floor(c / (TRIANGLES_PER_LOT * 3)) + 1) * 6;
        for (let k = 0; k < 3; k++) {
            const value = positions[v + k];
            if (value < boxes[offset + k])
                boxes[offset + k] = value;
            if (value > boxes[offset + k + 3])
                boxes[offset + k + 3] = value;
        }
    }
    for (let offset = 6; offset < boxes.length; offset += 6) {
        for (let k = 0; k < 3; k++) {
            if (boxes[offset + k] < boxes[k])
                boxes[k] = boxes[offset + k];
            if (boxes[offset + k + 3] > boxes[k + 3]) {
                boxes[k + 3] = boxes[offset + k + 3];
            }
        }
    }
    const out = { boxes, positions, indices, triangleCount };
    lotCache.set(geometry, out);
    return out;
}
function intersectBox(boxes, offset, origin, direction, slack) {
    let tMin = 0;
    let tMax = Infinity;
    for (let k = 0; k < 3; k++) {
        const lo = boxes[offset + k] - slack - origin[k];
        const hi = boxes[offset + k + 3] + slack - origin[k];
        const d = direction[k];
        if (d === 0) {
            if (lo > 0 || hi < 0)
                return Infinity;
            continue;
        }
        const p = lo / d;
        const q = hi / d;
        if (p < q) {
            if (p > tMin)
                tMin = p;
            if (q < tMax)
                tMax = q;
        }
        else {
            if (q > tMin)
                tMin = q;
            if (p < tMax)
                tMax = p;
        }
        if (tMin > tMax)
            return Infinity;
    }
    return tMin;
}
const invMatrix = new THREE.Matrix4();
const sphereCenter = new THREE.Vector3();
const hitWorld = new THREE.Vector3();
/**
 * Fast batched-box raycast against named part groups.
 * Optional `keepPoint` filters out points clipped by an active section plane.
 */
export function nearestPartHit(ray, parts, keepPoint, maxDistance = Infinity) {
    const { origin: O, direction: D } = ray;
    const candidates = [];
    let order = 0;
    for (const [partId, group] of parts) {
        if (!group.visible)
            continue;
        group.traverse((obj) => {
            if (!(obj instanceof THREE.Mesh) || !obj.visible || !obj.material)
                return;
            const geometry = obj.geometry;
            if (!geometry.getAttribute("position"))
                return;
            if (!geometry.boundingSphere)
                geometry.computeBoundingSphere();
            const sphere = geometry.boundingSphere;
            if (!sphere)
                return;
            const e = obj.matrixWorld.elements;
            const maxScale = Math.sqrt(Math.max(e[0] * e[0] + e[1] * e[1] + e[2] * e[2], e[4] * e[4] + e[5] * e[5] + e[6] * e[6], e[8] * e[8] + e[9] * e[9] + e[10] * e[10]));
            const radius = sphere.radius * maxScale * 1.0001;
            sphereCenter.copy(sphere.center).applyMatrix4(obj.matrixWorld).sub(O);
            const along = sphereCenter.dot(D);
            if (along < -radius ||
                along - radius > maxDistance ||
                sphereCenter.lengthSq() - along * along > radius * radius) {
                return;
            }
            const m = invMatrix.copy(obj.matrixWorld).invert().elements;
            const origin = [
                m[0] * O.x + m[4] * O.y + m[8] * O.z + m[12],
                m[1] * O.x + m[5] * O.y + m[9] * O.z + m[13],
                m[2] * O.x + m[6] * O.y + m[10] * O.z + m[14],
            ];
            const direction = [
                m[0] * D.x + m[4] * D.y + m[8] * D.z,
                m[1] * D.x + m[5] * D.y + m[9] * D.z,
                m[2] * D.x + m[6] * D.y + m[10] * D.z,
            ];
            const lots = getLots(geometry);
            const slack = sphere.radius * 1e-6 + 1e-9;
            const from = intersectBox(lots.boxes, 0, origin, direction, slack);
            if (from < maxDistance) {
                candidates.push({
                    partId,
                    mesh: obj,
                    lots,
                    origin,
                    direction,
                    from,
                    slack,
                    order: order++,
                });
            }
        });
    }
    candidates.sort((a, b) => a.from - b.from);
    let best = null;
    let bestDist = maxDistance;
    for (const c of candidates) {
        if (c.from > bestDist)
            break;
        const { boxes, positions, indices, triangleCount } = c.lots;
        const [ox, oy, oz] = c.origin;
        const [dx, dy, dz] = c.direction;
        const material = Array.isArray(c.mesh.material)
            ? c.mesh.material[0]
            : c.mesh.material;
        const side = material ? material.side : THREE.FrontSide;
        for (let lot = 0, at = 6; at < boxes.length; lot++, at += 6) {
            if (intersectBox(boxes, at, c.origin, c.direction, c.slack) > bestDist) {
                continue;
            }
            const start = lot * TRIANGLES_PER_LOT;
            const end = Math.min(triangleCount, start + TRIANGLES_PER_LOT);
            for (let t = start; t < end; t++) {
                const A = (indices ? indices[t * 3] : t * 3) * 3;
                const B = (indices ? indices[t * 3 + 1] : t * 3 + 1) * 3;
                const C = (indices ? indices[t * 3 + 2] : t * 3 + 2) * 3;
                const ax = positions[A];
                const ay = positions[A + 1];
                const az = positions[A + 2];
                const ux = positions[B] - ax;
                const uy = positions[B + 1] - ay;
                const uz = positions[B + 2] - az;
                const vx = positions[C] - ax;
                const vy = positions[C + 1] - ay;
                const vz = positions[C + 2] - az;
                const nx = uy * vz - uz * vy;
                const ny = uz * vx - ux * vz;
                const nz = ux * vy - uy * vx;
                let w = dx * nx + dy * ny + dz * nz;
                let sign = -1;
                if (w === 0 ||
                    (side === THREE.FrontSide && w > 0) ||
                    (side === THREE.BackSide && w < 0)) {
                    continue;
                }
                if (w > 0)
                    sign = 1;
                else
                    w = -w;
                const qx = ox - ax;
                const qy = oy - ay;
                const qz = oz - az;
                const p = sign *
                    (dx * (qy * vz - qz * vy) +
                        dy * (qz * vx - qx * vz) +
                        dz * (qx * vy - qy * vx));
                if (p < 0)
                    continue;
                const q = sign *
                    (dx * (uy * qz - uz * qy) +
                        dy * (uz * qx - ux * qz) +
                        dz * (ux * qy - uy * qx));
                if (q < 0 || p + q > w)
                    continue;
                const dist = (-sign * (qx * nx + qy * ny + qz * nz)) / w;
                if (dist < 0 ||
                    dist > bestDist ||
                    (dist === bestDist && (!best || best.order <= c.order))) {
                    continue;
                }
                if (keepPoint && !keepPoint(ray.at(dist, hitWorld)))
                    continue;
                bestDist = dist;
                best = c;
            }
        }
    }
    if (!best)
        return null;
    ray.at(bestDist, hitWorld);
    return {
        partId: best.partId,
        distance: bestDist,
        point: [hitWorld.x, hitWorld.y, hitWorld.z],
    };
}
