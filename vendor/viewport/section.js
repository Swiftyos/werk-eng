import * as THREE from "three";
import { Earcut } from "three/src/extras/Earcut.js";
const EMPTY_SHAPE = {
    positions: new Float32Array(0),
    triangles: new Uint32Array(0),
};
const EMPTY_RIM = new Float32Array(0);
const PLANE_EPSILON = 0.0137;
function cross3(a, b) {
    return [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
}
function unit3(v) {
    const len = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / len, v[1] / len, v[2] / len];
}
/**
 * Extract a welded indexed triangle soup from a Three.js BufferGeometry.
 * Welding merges duplicate hard-normal crease vertices so section loops close cleanly.
 */
export function shapeFromGeometry(geometry) {
    const posAttr = geometry.getAttribute("position");
    if (!posAttr)
        return EMPTY_SHAPE;
    const welded = new Map();
    const remap = new Uint32Array(posAttr.count);
    const uniquePositions = [];
    for (let i = 0; i < posAttr.count; i++) {
        const x = posAttr.getX(i);
        const y = posAttr.getY(i);
        const z = posAttr.getZ(i);
        const key = `${Math.round(x * 1e5)}_${Math.round(y * 1e5)}_${Math.round(z * 1e5)}`;
        let idx = welded.get(key);
        if (idx === undefined) {
            idx = uniquePositions.length / 3;
            uniquePositions.push(x, y, z);
            welded.set(key, idx);
        }
        remap[i] = idx;
    }
    const index = geometry.getIndex();
    const triCount = index ? index.count : posAttr.count;
    const triangles = new Uint32Array(triCount);
    for (let i = 0; i < triCount; i++) {
        triangles[i] = remap[index ? index.getX(i) : i];
    }
    return {
        positions: Float32Array.from(uniquePositions),
        triangles,
    };
}
/** Convert an indexed shape back into a Three.js BufferGeometry with normals. */
export function geometryFromShape(shape) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(shape.positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(shape.triangles, 1));
    geometry.computeVertexNormals();
    return geometry;
}
/**
 * Slice a closed triangle mesh with a flat plane, returning the kept half,
 * Earcut-triangulated solid cap face, and outline rim segments.
 */
export function sliceShape(shape, plane, capOnly = false) {
    const { positions: p, triangles: t } = shape;
    const { normal: n, offset: d } = plane;
    const vertexCount = Math.floor(p.length / 3);
    const clipped = new Uint8Array(vertexCount);
    let clippedCount = 0;
    for (let i = 0; i < vertexCount; i++) {
        if (n[0] * p[i * 3] + n[1] * p[i * 3 + 1] + n[2] * p[i * 3 + 2] > d) {
            clipped[i] = 1;
            clippedCount++;
        }
    }
    if (clippedCount === 0) {
        return { rest: shape, face: null, rim: EMPTY_RIM, depth: 0 };
    }
    if (clippedCount === vertexCount) {
        return { rest: EMPTY_SHAPE, face: null, rim: EMPTY_RIM, depth: 0 };
    }
    const edgePoints = new Map();
    const cutPoints = [];
    const intersectEdge = (a, b) => {
        const i = Math.min(a, b);
        const j = Math.max(a, b);
        const key = i * vertexCount + j;
        const existing = edgePoints.get(key);
        if (existing !== undefined)
            return existing;
        const ix = i * 3;
        const jx = j * 3;
        const u = n[0] * p[ix] + n[1] * p[ix + 1] + n[2] * p[ix + 2] - d;
        const v = n[0] * p[jx] + n[1] * p[jx + 1] + n[2] * p[jx + 2] - d;
        const k = u / (u - v || 1);
        const idx = cutPoints.length / 3;
        cutPoints.push(p[ix] + (p[jx] - p[ix]) * k, p[ix + 1] + (p[jx + 1] - p[ix + 1]) * k, p[ix + 2] + (p[jx + 2] - p[ix + 2]) * k);
        edgePoints.set(key, idx);
        return idx;
    };
    const nextInLoop = [];
    const keptTriangles = [];
    for (let i = 0; i < t.length; i += 3) {
        const a = t[i];
        const b = t[i + 1];
        const c = t[i + 2];
        const count = clipped[a] + clipped[b] + clipped[c];
        if (count === 3)
            continue;
        if (count === 0) {
            if (!capOnly)
                keptTriangles.push(a, b, c);
            continue;
        }
        const [x, y, z] = clipped[a] !== clipped[b] && clipped[a] !== clipped[c]
            ? [a, b, c]
            : clipped[b] !== clipped[a] && clipped[b] !== clipped[c]
                ? [b, c, a]
                : [c, a, b];
        const q = intersectEdge(x, y);
        const r = intersectEdge(z, x);
        if (clipped[x]) {
            nextInLoop[q] = r;
            if (!capOnly) {
                keptTriangles.push(vertexCount + q, y, z, vertexCount + q, z, vertexCount + r);
            }
        }
        else {
            nextInLoop[r] = q;
            if (!capOnly) {
                keptTriangles.push(x, vertexCount + q, vertexCount + r);
            }
        }
    }
    const rest = capOnly
        ? shape
        : {
            positions: Float32Array.from({ length: p.length + cutPoints.length }, (_, i) => (i < p.length ? p[i] : cutPoints[i - p.length])),
            triangles: Uint32Array.from(keptTriangles),
        };
    const cutVertexCount = cutPoints.length / 3;
    const uAxis = unit3(cross3(Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], n));
    const vAxis = cross3(n, uAxis);
    const flat = new Float64Array(cutVertexCount * 2);
    for (let i = 0; i < cutVertexCount; i++) {
        const o = i * 3;
        flat[i * 2] =
            cutPoints[o] * uAxis[0] +
                cutPoints[o + 1] * uAxis[1] +
                cutPoints[o + 2] * uAxis[2];
        flat[i * 2 + 1] =
            cutPoints[o] * vAxis[0] +
                cutPoints[o + 1] * vAxis[1] +
                cutPoints[o + 2] * vAxis[2];
    }
    const visited = new Uint8Array(cutVertexCount);
    const loops = [];
    const rim = [];
    for (let i = 0; i < cutVertexCount; i++) {
        if (visited[i])
            continue;
        const indices = [];
        let current = i;
        while (current !== undefined && !visited[current]) {
            visited[current] = 1;
            indices.push(current);
            current = nextInLoop[current];
        }
        if (current !== i || indices.length < 3)
            continue;
        let area = 0;
        const box = [1e18, 1e18, -1e18, -1e18];
        for (let k = 0; k < indices.length; k++) {
            const a = indices[k];
            const b = indices[(k + 1) % indices.length];
            const x = flat[a * 2];
            const y = flat[a * 2 + 1];
            area += x * flat[b * 2 + 1] - flat[b * 2] * y;
            box[0] = Math.min(box[0], x);
            box[1] = Math.min(box[1], y);
            box[2] = Math.max(box[2], x);
            box[3] = Math.max(box[3], y);
            rim.push(cutPoints[a * 3], cutPoints[a * 3 + 1], cutPoints[a * 3 + 2], cutPoints[b * 3], cutPoints[b * 3 + 1], cutPoints[b * 3 + 2]);
        }
        if (Math.abs(area) > 1e-9) {
            loops.push({ indices, area: area / 2, box });
        }
    }
    const pointInLoop = (x, y, loop) => {
        if (x < loop.box[0] ||
            y < loop.box[1] ||
            x > loop.box[2] ||
            y > loop.box[3]) {
            return false;
        }
        let inside = false;
        for (let i = 0, j = loop.indices.length - 1; i < loop.indices.length; j = i++) {
            const a = loop.indices[i] * 2;
            const b = loop.indices[j] * 2;
            const intersects = flat[a + 1] > y !== flat[b + 1] > y &&
                x <
                    ((flat[b] - flat[a]) * (y - flat[a + 1])) /
                        (flat[b + 1] - flat[a + 1]) +
                        flat[a];
            if (intersects)
                inside = !inside;
        }
        return inside;
    };
    const outers = loops
        .filter((loop) => loop.area > 0)
        .map((loop) => ({ loop, holes: [] }));
    let depth = outers.length > 0 ? 1 : 0;
    for (const hole of loops) {
        if (hole.area >= 0)
            continue;
        const x = flat[hole.indices[0] * 2];
        const y = flat[hole.indices[0] * 2 + 1];
        let best;
        for (const candidate of outers) {
            if (candidate.loop.area > -hole.area &&
                (!best || candidate.loop.area < best.loop.area) &&
                pointInLoop(x, y, candidate.loop)) {
                best = candidate;
            }
        }
        if (best) {
            best.holes.push(hole);
            depth = Math.max(depth, 2);
        }
    }
    for (const { loop } of outers) {
        if (depth < 3 &&
            outers.some((other) => other.holes.some((hole) => -hole.area > loop.area &&
                pointInLoop(flat[loop.indices[0] * 2], flat[loop.indices[0] * 2 + 1], hole)))) {
            depth = 3;
        }
    }
    const faceTriangles = [];
    for (const { loop, holes } of outers) {
        const merged = [...loop.indices];
        const holeStarts = [];
        for (const hole of holes) {
            holeStarts.push(merged.length);
            merged.push(...hole.indices);
        }
        const xy = merged.flatMap((idx) => [flat[idx * 2], flat[idx * 2 + 1]]);
        const triangulated = Earcut.triangulate(xy, holeStarts, 2);
        for (const idx of triangulated) {
            faceTriangles.push(merged[idx]);
        }
    }
    for (let i = 0; i < faceTriangles.length; i += 3) {
        const a = faceTriangles[i] * 2;
        const b = faceTriangles[i + 1] * 2;
        const c = faceTriangles[i + 2] * 2;
        const signed = (flat[b] - flat[a]) * (flat[c + 1] - flat[a + 1]) -
            (flat[c] - flat[a]) * (flat[b + 1] - flat[a + 1]);
        if (signed < 0) {
            [faceTriangles[i + 1], faceTriangles[i + 2]] = [
                faceTriangles[i + 2],
                faceTriangles[i + 1],
            ];
        }
    }
    return {
        rest,
        face: faceTriangles.length > 0
            ? {
                positions: Float32Array.from(cutPoints),
                triangles: Uint32Array.from(faceTriangles),
            }
            : null,
        rim: Float32Array.from(rim),
        depth,
    };
}
/** Build a section plane across an assembly bounding box at normalized `share` (0..1). */
export function buildAxisSectionPlane(bounds, share = 0.5, config) {
    const clamped = Math.min(1, Math.max(0, share));
    if (config) {
        const { axis, flip } = config;
        const sign = flip ? -1 : 1;
        const normal = [0, 0, 0];
        normal[axis] = sign;
        const span = bounds.max[axis] - bounds.min[axis];
        const position = sign > 0
            ? bounds.max[axis] - span * clamped
            : bounds.min[axis] + span * clamped;
        const lookFrom = [0.42, -0.6, 0.45];
        lookFrom[axis] = sign;
        // Keep the anti-coplanarity bias small even for models in metres.
        const bias = Math.min(PLANE_EPSILON, span * 1e-5);
        return { normal, offset: sign * (position - bias), lookFrom };
    }
    const lengthX = bounds.max[0] - bounds.min[0];
    const widthY = bounds.max[1] - bounds.min[1];
    if (widthY > lengthX * 1.15) {
        return {
            normal: [1, 0, 0],
            offset: bounds.max[0] - lengthX * clamped - PLANE_EPSILON,
            lookFrom: [1, -0.42, 0.34],
        };
    }
    return {
        normal: [0, -1, 0],
        offset: -(bounds.min[1] + widthY * clamped) - PLANE_EPSILON,
        lookFrom: [0.42, -1, 0.34],
    };
}
/** Compute a darker (or lighter for black) cap color from a hex string. */
export function sectionCapColor(hexColor) {
    const color = new THREE.Color(hexColor);
    const luminance = color.r * 0.3 + color.g * 0.6 + color.b * 0.1;
    const factor = luminance < 0.24;
    const next = new THREE.Color(factor ? color.r * 0.6 + 0.17 : color.r * 0.76, factor ? color.g * 0.6 + 0.17 : color.g * 0.76, factor ? color.b * 0.6 + 0.17 : color.b * 0.76);
    return `#${next.getHexString()}`;
}
