/**
 * Evaluate cumulative offset for a part at `open` in [0, 1].
 * All moves finish together at `open = 1` so inner parts never overtake outer shells.
 */
export function evaluateExplode(moves, open) {
    let ox = 0;
    let oy = 0;
    let oz = 0;
    for (const move of moves) {
        const span = Math.max(1e-6, 1 - move.from);
        const t = Math.min(1, Math.max(0, (open - move.from) / span));
        if (t > 0) {
            ox += move.by[0] * t;
            oy += move.by[1] * t;
            oz += move.by[2] * t;
        }
    }
    return [ox, oy, oz];
}
function centerOf(box) {
    return [
        (box.min[0] + box.max[0]) * 0.5,
        (box.min[1] + box.max[1]) * 0.5,
        (box.min[2] + box.max[2]) * 0.5,
    ];
}
function sizeOf(box) {
    return [
        Math.max(0, box.max[0] - box.min[0]),
        Math.max(0, box.max[1] - box.min[1]),
        Math.max(0, box.max[2] - box.min[2]),
    ];
}
/**
 * Compute sequenced exploded-view vectors from part bounding boxes.
 * Outer parts start moving first (`from` closer to 0) and travel farther,
 * while central core parts stay anchored or start later (`from` up to 0.4).
 */
export function buildExplodePlan(parts, scale = 0.65) {
    if (parts.length <= 1) {
        const single = {};
        for (const part of parts)
            single[part.id] = [];
        return { movesByPart: single };
    }
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const part of parts) {
        minX = Math.min(minX, part.bounds.min[0]);
        minY = Math.min(minY, part.bounds.min[1]);
        minZ = Math.min(minZ, part.bounds.min[2]);
        maxX = Math.max(maxX, part.bounds.max[0]);
        maxY = Math.max(maxY, part.bounds.max[1]);
        maxZ = Math.max(maxZ, part.bounds.max[2]);
    }
    const assemblyDiag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1;
    let totalWeight = 0;
    let weightedX = 0;
    let weightedY = 0;
    let weightedZ = 0;
    const metrics = parts.map((part) => {
        const center = centerOf(part.bounds);
        const size = sizeOf(part.bounds);
        const volume = Math.max(1e-6, size[0] * size[1] * size[2]);
        totalWeight += volume;
        weightedX += center[0] * volume;
        weightedY += center[1] * volume;
        weightedZ += center[2] * volume;
        return { part, center, volume };
    });
    const assemblyCenter = [
        weightedX / totalWeight,
        weightedY / totalWeight,
        weightedZ / totalWeight,
    ];
    const ranked = metrics.map(({ part, center, volume }) => {
        const dx = center[0] - assemblyCenter[0];
        const dy = center[1] - assemblyCenter[1];
        const dz = center[2] - assemblyCenter[2];
        const dist = Math.hypot(dx, dy, dz);
        return { part, dx, dy, dz, dist, volume };
    });
    // Largest / most central part stays anchored as the reference core.
    let anchorId = ranked[0].part.id;
    let bestScore = -Infinity;
    for (const item of ranked) {
        const centrality = 1 - item.dist / assemblyDiag;
        const score = centrality * 2 + Math.cbrt(item.volume) / assemblyDiag;
        if (score > bestScore) {
            bestScore = score;
            anchorId = item.part.id;
        }
    }
    const maxDist = Math.max(...ranked.map((r) => r.dist), 1e-6);
    const movesByPart = {};
    for (let i = 0; i < ranked.length; i++) {
        const item = ranked[i];
        if (item.part.id === anchorId) {
            movesByPart[item.part.id] = [];
            continue;
        }
        let dirX = item.dx;
        let dirY = item.dy;
        let dirZ = item.dz;
        const len = Math.hypot(dirX, dirY, dirZ);
        if (len < 1e-6) {
            // Deterministic radial fallback if part center coincides with assembly center.
            const angle = (i / ranked.length) * Math.PI * 2;
            dirX = Math.cos(angle);
            dirY = Math.sin(angle);
            dirZ = 0.35;
        }
        else {
            dirX /= len;
            dirY /= len;
            dirZ /= len;
        }
        const normDist = item.dist / maxDist;
        const travel = assemblyDiag * scale * (0.32 + 0.68 * normDist);
        // Outer parts start at 0, inner parts wait up to 0.4 so outer parts clear first.
        const from = Number((0.4 * (1 - normDist)).toFixed(3));
        movesByPart[item.part.id] = [
            {
                by: [dirX * travel, dirY * travel, dirZ * travel],
                from,
            },
        ];
    }
    return { movesByPart };
}
