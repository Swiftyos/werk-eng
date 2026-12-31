import * as THREE from "three";
/**
 * Threshold below which a vertex normal is considered severely misaligned with
 * its triangle's geometric face normal (~31.8°). Clean B-Rep exports (e.g.
 * SolidCraft GLB) stay well above 0.99; over-smoothed STL/mesh exports drop
 * far below this at sharp edges and flat-to-fillet transitions.
 */
const BAD_NORMAL_DOT_THRESHOLD = 0.85;
/**
 * Check whether a loaded mesh geometry is missing normals or has over-smoothed
 * / corrupted vertex normals that cause pillow shading on CAD faces.
 */
export function needsCadNormalRepair(geometry) {
    const posAttr = geometry.getAttribute("position");
    if (!posAttr || posAttr.count < 3)
        return false;
    const normAttr = geometry.getAttribute("normal");
    if (!normAttr || normAttr.count !== posAttr.count)
        return true;
    const index = geometry.getIndex();
    const triCount = index
        ? Math.floor(index.count / 3)
        : Math.floor(posAttr.count / 3);
    if (triCount === 0)
        return false;
    let badCount = 0;
    let validCount = 0;
    // Scan all triangles for small/medium meshes, or stride evenly for huge ones.
    const step = triCount > 60000 ? Math.ceil(triCount / 30000) : 1;
    for (let t = 0; t < triCount; t += step) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        const ax = posAttr.getX(i0);
        const ay = posAttr.getY(i0);
        const az = posAttr.getZ(i0);
        const bx = posAttr.getX(i1);
        const by = posAttr.getY(i1);
        const bz = posAttr.getZ(i1);
        const cx = posAttr.getX(i2);
        const cy = posAttr.getY(i2);
        const cz = posAttr.getZ(i2);
        const e1x = bx - ax;
        const e1y = by - ay;
        const e1z = bz - az;
        const e2x = cx - ax;
        const e2y = cy - ay;
        const e2z = cz - az;
        const fnx = e1y * e2z - e1z * e2y;
        const fny = e1z * e2x - e1x * e2z;
        const fnz = e1x * e2y - e1y * e2x;
        const fnLen = Math.hypot(fnx, fny, fnz);
        if (fnLen <= 1e-18)
            continue;
        const invLen = 1 / fnLen;
        const ux = fnx * invLen;
        const uy = fny * invLen;
        const uz = fnz * invLen;
        validCount++;
        const verts = [i0, i1, i2];
        let triBad = false;
        for (let k = 0; k < 3; k++) {
            const vi = verts[k];
            const nx = normAttr.getX(vi);
            const ny = normAttr.getY(vi);
            const nz = normAttr.getZ(vi);
            const nLen = Math.hypot(nx, ny, nz);
            if (nLen <= 1e-8) {
                triBad = true;
                break;
            }
            const dot = (ux * nx + uy * ny + uz * nz) / nLen;
            if (dot < BAD_NORMAL_DOT_THRESHOLD) {
                triBad = true;
                break;
            }
        }
        if (triBad)
            badCount++;
    }
    if (validCount === 0)
        return false;
    // Trigger repair if at least 2% of sampled triangles (or >= 4 triangles on a
    // small mesh) have severely tilted vertex normals.
    return badCount >= 4 && badCount / validCount >= 0.02;
}
function angleBetween(ax, ay, az, bx, by, bz) {
    const la = Math.hypot(ax, ay, az);
    const lb = Math.hypot(bx, by, bz);
    if (la <= 1e-18 || lb <= 1e-18)
        return 0;
    const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by + az * bz) / (la * lb)));
    return Math.acos(cos);
}
/**
 * Recompute crisp CAD vertex normals using a sharp crease angle and
 * area-squared × interior-angle weighting so large flat faces stay dead-flat
 * next to narrow fillets while curved cylinders and blends stay smooth.
 */
export function repairCadNormals(geometry, creaseAngleDeg = 26) {
    const posAttr = geometry.getAttribute("position");
    if (!posAttr || posAttr.count < 3)
        return geometry;
    const uvAttr = geometry.getAttribute("uv");
    const index = geometry.getIndex();
    const triCount = index
        ? Math.floor(index.count / 3)
        : Math.floor(posAttr.count / 3);
    if (triCount === 0)
        return geometry;
    // Compute bounding-box diagonal for position welding tolerance.
    geometry.computeBoundingBox();
    const bb = geometry.boundingBox;
    const diag = bb
        ? Math.hypot(bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z)
        : 1;
    const weldEps = Math.max(diag * 1e-5, 1e-7);
    const invEps = 1 / weldEps;
    // Weld vertices by quantized position so non-indexed STL meshes smooth across
    // curved facets while still splitting sharp creases below.
    const weldMap = new Map();
    const vertToWeld = new Int32Array(posAttr.count);
    let weldCount = 0;
    for (let i = 0; i < posAttr.count; i++) {
        const qx = Math.round(posAttr.getX(i) * invEps);
        const qy = Math.round(posAttr.getY(i) * invEps);
        const qz = Math.round(posAttr.getZ(i) * invEps);
        const key = `${qx},${qy},${qz}`;
        let w = weldMap.get(key);
        if (w === undefined) {
            w = weldCount++;
            weldMap.set(key, w);
        }
        vertToWeld[i] = w;
    }
    // Per-triangle face normals and per-welded-vertex incident face lists.
    const faceNormals = new Float64Array(triCount * 3);
    const incidentFaces = Array.from({ length: weldCount }, () => []);
    const incidentWeights = Array.from({ length: weldCount }, () => []);
    for (let t = 0; t < triCount; t++) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        const ax = posAttr.getX(i0);
        const ay = posAttr.getY(i0);
        const az = posAttr.getZ(i0);
        const bx = posAttr.getX(i1);
        const by = posAttr.getY(i1);
        const bz = posAttr.getZ(i1);
        const cx = posAttr.getX(i2);
        const cy = posAttr.getY(i2);
        const cz = posAttr.getZ(i2);
        const abx = bx - ax;
        const aby = by - ay;
        const abz = bz - az;
        const acx = cx - ax;
        const acy = cy - ay;
        const acz = cz - az;
        const fnx = aby * acz - abz * acy;
        const fny = abz * acx - abx * acz;
        const fnz = abx * acy - aby * acx;
        const area2 = Math.hypot(fnx, fny, fnz);
        if (area2 > 1e-18) {
            faceNormals[t * 3] = fnx / area2;
            faceNormals[t * 3 + 1] = fny / area2;
            faceNormals[t * 3 + 2] = fnz / area2;
        }
        const a0 = angleBetween(abx, aby, abz, acx, acy, acz);
        const a1 = angleBetween(cx - bx, cy - by, cz - bz, -abx, -aby, -abz);
        const a2 = angleBetween(-acx, -acy, -acz, bx - cx, by - cy, bz - cz);
        // Area-squared weighting keeps large planar CAD faces dead-flat even when
        // meeting narrow tangent fillet strips.
        const areaWeight = area2 > 1e-12 ? area2 * area2 : 1e-24;
        const verts = [i0, i1, i2];
        const angles = [a0, a1, a2];
        for (let k = 0; k < 3; k++) {
            const w = vertToWeld[verts[k]];
            incidentFaces[w].push(t);
            incidentWeights[w].push(angles[k] * areaWeight);
        }
    }
    const creaseCos = Math.cos((creaseAngleDeg * Math.PI) / 180);
    const outPositions = [];
    const outNormals = [];
    const outUvs = [];
    const outIndices = [];
    const outVertexMap = new Map();
    for (let t = 0; t < triCount; t++) {
        const refX = faceNormals[t * 3];
        const refY = faceNormals[t * 3 + 1];
        const refZ = faceNormals[t * 3 + 2];
        for (let k = 0; k < 3; k++) {
            const vi = index ? index.getX(t * 3 + k) : t * 3 + k;
            const w = vertToWeld[vi];
            const faces = incidentFaces[w];
            const weights = incidentWeights[w];
            let nx = 0;
            let ny = 0;
            let nz = 0;
            for (let j = 0; j < faces.length; j++) {
                const of = faces[j];
                const ox = faceNormals[of * 3];
                const oy = faceNormals[of * 3 + 1];
                const oz = faceNormals[of * 3 + 2];
                if (refX * ox + refY * oy + refZ * oz < creaseCos)
                    continue;
                const wt = weights[j];
                nx += ox * wt;
                ny += oy * wt;
                nz += oz * wt;
            }
            const nLen = Math.hypot(nx, ny, nz);
            if (nLen > 1e-18) {
                nx /= nLen;
                ny /= nLen;
                nz /= nLen;
            }
            else if (Math.hypot(refX, refY, refZ) > 1e-18) {
                nx = refX;
                ny = refY;
                nz = refZ;
            }
            else {
                nx = 0;
                ny = 0;
                nz = 1;
            }
            const nKey = `${w}|${Math.round(nx * 10000)},${Math.round(ny * 10000)},${Math.round(nz * 10000)}${uvAttr
                ? `|${Math.round(uvAttr.getX(vi) * 10000)},${Math.round(uvAttr.getY(vi) * 10000)}`
                : ""}`;
            let outIdx = outVertexMap.get(nKey);
            if (outIdx === undefined) {
                outIdx = outPositions.length / 3;
                outVertexMap.set(nKey, outIdx);
                outPositions.push(posAttr.getX(vi), posAttr.getY(vi), posAttr.getZ(vi));
                outNormals.push(nx, ny, nz);
                if (uvAttr) {
                    outUvs.push(uvAttr.getX(vi), uvAttr.getY(vi));
                }
            }
            outIndices.push(outIdx);
        }
    }
    const repaired = new THREE.BufferGeometry();
    repaired.setAttribute("position", new THREE.Float32BufferAttribute(outPositions, 3));
    repaired.setAttribute("normal", new THREE.Float32BufferAttribute(outNormals, 3));
    if (uvAttr && outUvs.length > 0) {
        repaired.setAttribute("uv", new THREE.Float32BufferAttribute(outUvs, 2));
    }
    repaired.setIndex(outIndices);
    repaired.computeBoundingBox();
    repaired.computeBoundingSphere();
    return repaired;
}
/**
 * Repair over-smoothed or missing normals on a CAD mesh while leaving exact
 * B-Rep normals untouched.
 */
export function ensureCleanCadNormals(geometry) {
    if (!needsCadNormalRepair(geometry))
        return geometry;
    return repairCadNormals(geometry);
}
