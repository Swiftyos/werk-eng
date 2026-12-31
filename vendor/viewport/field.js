import * as THREE from "three";
export const NEUTRAL_PART_COLOR = "#3a3c40";
export const LIMIT_EXCEEDED_COLOR = "#ff3b1f";
function parseStops(entries) {
    return entries.map(([t, hex]) => [
        t,
        parseInt(hex.slice(1, 3), 16) / 255,
        parseInt(hex.slice(3, 5), 16) / 255,
        parseInt(hex.slice(5, 7), 16) / 255,
    ]);
}
const MAGNITUDE_RAMP = parseStops([
    [0, "#35508c"],
    [0.25, "#2a7f9e"],
    [0.5, "#35a884"],
    [0.75, "#93cf50"],
    [1, "#f7ec6e"],
]);
const THERMAL_RAMP = parseStops([
    [0, "#4a3f8f"],
    [0.25, "#8a3f9e"],
    [0.5, "#d0507e"],
    [0.75, "#f58b4c"],
    [1, "#fbe38a"],
]);
const DIVERGING_RAMP = parseStops([
    [-1, "#1745cc"],
    [-0.5, "#5ca6f2"],
    [0, "#e0e3e0"],
    [0.5, "#faa34d"],
    [1, "#d12b1a"],
]);
const RAMPS = {
    stress: MAGNITUDE_RAMP,
    rf: MAGNITUDE_RAMP,
    thermal: THERMAL_RAMP,
    fluid: DIVERGING_RAMP,
};
/** Four-step requirement margin palette (orange/red reserved for failures). */
export const MARGIN_STEPS = [
    { under: 0, color: "#ff6b3d", label: "Falls short" },
    { under: 0.25, color: "#e5b84b", label: "Close to limit" },
    { under: 1, color: "#58b88a", label: "Comfortable" },
    { under: Infinity, color: "#3d8fd6", label: "Plenty to spare" },
];
export function sampleRampRgb(lens, normalized) {
    const stops = RAMPS[lens];
    const minT = stops[0][0];
    const maxT = stops[stops.length - 1][0];
    const clamped = Math.min(maxT, Math.max(minT, normalized));
    for (let i = 0; i < stops.length - 1; i++) {
        const a = stops[i];
        const b = stops[i + 1];
        if (clamped <= b[0]) {
            const f = (clamped - a[0]) / (b[0] - a[0] || 1);
            return [
                a[1] + (b[1] - a[1]) * f,
                a[2] + (b[2] - a[2]) * f,
                a[3] + (b[3] - a[3]) * f,
            ];
        }
    }
    const last = stops[stops.length - 1];
    return [last[1], last[2], last[3]];
}
export function normalizeFieldValue(value, scale) {
    if (scale.lens === "fluid") {
        const maxAbs = Math.max(Math.abs(scale.min), Math.abs(scale.max), 1e-9);
        return Math.max(-1, Math.min(1, value / maxAbs));
    }
    if (scale.logarithmic && scale.min > 0 && scale.max > scale.min) {
        const lo = Math.log10(scale.min);
        const hi = Math.log10(scale.max);
        const v = Math.log10(Math.max(scale.min, value));
        return Math.max(0, Math.min(1, (v - lo) / (hi - lo || 1)));
    }
    return Math.max(0, Math.min(1, (value - scale.min) / (scale.max - scale.min || 1)));
}
/** Sample a hex color for a scalar field value. */
export function fieldColorHex(value, scale) {
    if (scale.limit !== undefined && value > scale.limit) {
        return LIMIT_EXCEEDED_COLOR;
    }
    const [r, g, b] = sampleRampRgb(scale.lens, normalizeFieldValue(value, scale));
    return `#${new THREE.Color(r, g, b).getHexString()}`;
}
/** Map a numeric margin to its discrete step color and label. */
export function marginStepFor(margin) {
    for (const step of MARGIN_STEPS) {
        if (margin < step.under)
            return step;
    }
    return MARGIN_STEPS[MARGIN_STEPS.length - 1];
}
/** Build a CSS linear-gradient string for a field scale legend. */
export function fieldLegendGradient(lens) {
    const stops = RAMPS[lens];
    const minT = stops[0][0];
    const maxT = stops[stops.length - 1][0];
    const parts = stops.map(([t, r, g, b]) => {
        const pct = Math.round(((t - minT) / (maxT - minT || 1)) * 100);
        return `#${new THREE.Color(r, g, b).getHexString()} ${pct}%`;
    });
    return `linear-gradient(90deg, ${parts.join(", ")})`;
}
