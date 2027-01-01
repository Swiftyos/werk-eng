import * as THREE from "three";
import { attachProceduralSurface, } from "./surface-shader.js";
const DEFAULT_PRESET = {
    color: "#9aa6b5",
    metalness: 0.12,
    roughness: 0.52,
    surface: { kind: "plain" },
};
// Optical properties only. Never substitute these names for engineering IDs.
const FINISHES = {
    "matte-powder-coat": { color: "#34373b", metalness: 0, roughness: 0.56, clearcoat: 0.12, clearcoatRoughness: 0.49, surface: { kind: "rubber" } },
    "satin-paint": { color: "#a5a8ad", metalness: 0, roughness: 0.38, clearcoat: 0.25, surface: { kind: "plain" } },
    "gloss-paint": { color: "#a5a8ad", metalness: 0, roughness: 0.22, clearcoat: 0.85, clearcoatRoughness: 0.11, surface: { kind: "plain" } },
    "zinc-plated": { color: "#c4c9cf", metalness: 0.95, roughness: 0.32, surface: { kind: "metal", a: 0.6 } },
    "polished-chrome": { color: "#d6d9dc", metalness: 1, roughness: 0.13, surface: { kind: "metal", a: 0.12 } },
    "brushed-metal": { color: "#bfc2c5", metalness: 1, roughness: 0.36, surface: { kind: "metal", a: 1.5 } },
    "black-oxide": { color: "#454649", metalness: 0.78, roughness: 0.42, surface: { kind: "metal", a: 0.7 } },
    "textured-rubber": { color: "#252628", metalness: 0, roughness: 0.83, surface: { kind: "rubber" } },
};
export function visualFinish(value) {
    if (typeof value !== "string") return undefined;
    const key = value.trim().toLowerCase().replace(/[ _]+/g, "-");
    return Object.hasOwn(FINISHES, key) ? key : undefined;
}
export function matchFinish(id, rules) {
    if (!rules) return undefined;
    if (Object.hasOwn(rules, id)) return visualFinish(rules[id]);
    let best = "";
    for (const key of Object.keys(rules)) {
        if (key.endsWith("*") && key.length > best.length && id.startsWith(key.slice(0, -1))) best = key;
    }
    return visualFinish(rules[best]);
}
const MATERIAL_RULES = [
    // Carbon fiber & fiber-reinforced composites
    {
        tokens: [
            "pa6-cf",
            "petg-cf",
            "pa-cf",
            "carbon-fiber",
            "carbon_fiber",
            "carbon fiber",
            "carbontube",
            "cfrp",
        ],
        preset: {
            color: "#252930",
            metalness: 0.14,
            roughness: 0.34,
            clearcoat: 0.78,
            clearcoatRoughness: 0.24,
            ownColor: true,
            surface: { kind: "carbon", a: 2.0 },
        },
    },
    // Electronics / PCB substrates
    {
        tokens: ["fr-4", "fr4", "pcb", "pcba"],
        preset: {
            color: "#1e613b",
            metalness: 0.08,
            roughness: 0.36,
            clearcoat: 0.45,
            clearcoatRoughness: 0.28,
            ownColor: true,
            surface: { kind: "pcb" },
        },
    },
    // Anodized aluminum (preserves custom tint when given)
    {
        tokens: ["anodized"],
        preset: {
            color: "#7f8fa6",
            metalness: 0.78,
            roughness: 0.32,
            clearcoat: 0.25,
            clearcoatRoughness: 0.3,
            surface: { kind: "metal", a: 0.65 },
        },
    },
    // Non-ferrous metals
    {
        tokens: ["copper", "c110"],
        preset: {
            color: "#e6926e",
            metalness: 0.96,
            roughness: 0.25,
            ownColor: true,
            surface: { kind: "metal", a: 0.95 },
        },
    },
    {
        tokens: ["brass", "c360", "bronze"],
        preset: {
            color: "#dab25a",
            metalness: 0.94,
            roughness: 0.24,
            ownColor: true,
            surface: { kind: "metal", a: 0.95 },
        },
    },
    {
        tokens: ["titanium", "ti-6al-4v", "ti64"],
        preset: {
            color: "#96948f",
            metalness: 0.9,
            roughness: 0.31,
            ownColor: true,
            surface: { kind: "metal", a: 0.9 },
        },
    },
    {
        tokens: ["aluminum", "aluminium", "6061", "7075", "5052", "al-"],
        preset: {
            color: "#d4d9e0",
            metalness: 0.92,
            roughness: 0.27,
            ownColor: true,
            surface: { kind: "metal", a: 1.0 },
        },
    },
    // Stainless & alloy steels
    {
        tokens: [
            "stainless",
            "304",
            "316",
            "17-4ph",
            "a2-70",
            "a4-80",
            "a2 ",
            "a4 ",
        ],
        preset: {
            color: "#b7bac0",
            metalness: 0.94,
            roughness: 0.24,
            ownColor: true,
            surface: { kind: "metal", a: 1.0 },
        },
    },
    {
        tokens: ["12.9", "10.9", "class-12-9", "class-10-9", "black-oxide"],
        preset: {
            color: "#383c43",
            metalness: 0.84,
            roughness: 0.36,
            ownColor: true,
            surface: { kind: "metal", a: 0.7 },
        },
    },
    {
        tokens: ["steel", "astm-a36", "astm-a500", "4140", "52100", "s235", "class-8-8"],
        preset: {
            color: "#8c9199",
            metalness: 0.88,
            roughness: 0.34,
            ownColor: true,
            surface: { kind: "metal", a: 1.05 },
        },
    },
    // Clear / optical polymers & glass
    {
        tokens: ["glass", "optical", "acrylic", "pmma"],
        preset: {
            color: "#d8ecf7",
            metalness: 0.02,
            roughness: 0.06,
            clearcoat: 1.0,
            clearcoatRoughness: 0.05,
            transparent: true,
            opacity: 0.42,
            ior: 1.5,
            ownColor: true,
            surface: { kind: "glass" },
        },
    },
    {
        tokens: ["polycarbonate", "bambu-pc"],
        preset: {
            color: "#d4e3f0",
            metalness: 0.02,
            roughness: 0.12,
            clearcoat: 0.9,
            clearcoatRoughness: 0.1,
            transparent: true,
            opacity: 0.52,
            ior: 1.58,
            ownColor: true,
            surface: { kind: "glass" },
        },
    },
    // Elastomers & foams
    {
        tokens: ["silicone", "rubber", "tpu"],
        preset: {
            color: "#2f3136",
            metalness: 0.0,
            roughness: 0.8,
            surface: { kind: "rubber" },
        },
    },
    {
        tokens: ["foam", "epp", "eva"],
        preset: {
            color: "#3d4046",
            metalness: 0.0,
            roughness: 0.86,
            surface: { kind: "foam", a: 0.8 },
        },
    },
    // Engineering & 3D-printed polymers
    {
        tokens: ["acetal", "pom", "delrin"],
        preset: {
            color: "#e6e8e6",
            metalness: 0.0,
            roughness: 0.36,
            clearcoat: 0.18,
            clearcoatRoughness: 0.35,
            surface: { kind: "plain" },
        },
    },
    {
        tokens: ["nylon", "pa66", "pa6", "pa12"],
        preset: {
            color: "#cccac0",
            metalness: 0.0,
            roughness: 0.56,
            surface: { kind: "print" },
        },
    },
    {
        tokens: ["petg"],
        preset: {
            color: "#437aae",
            metalness: 0.0,
            roughness: 0.28,
            clearcoat: 0.35,
            clearcoatRoughness: 0.24,
            surface: { kind: "print" },
        },
    },
    {
        tokens: ["pla"],
        preset: {
            color: "#c7ccd4",
            metalness: 0.0,
            roughness: 0.4,
            clearcoat: 0.15,
            clearcoatRoughness: 0.38,
            surface: { kind: "print" },
        },
    },
    {
        tokens: ["abs"],
        preset: {
            color: "#40454d",
            metalness: 0.0,
            roughness: 0.38,
            clearcoat: 0.22,
            clearcoatRoughness: 0.32,
            surface: { kind: "print" },
        },
    },
    {
        tokens: ["asa"],
        preset: {
            color: "#575f69",
            metalness: 0.0,
            roughness: 0.48,
            surface: { kind: "print" },
        },
    },
    {
        tokens: ["hdpe", "pvc", "pva"],
        preset: {
            color: "#d6d9d4",
            metalness: 0.0,
            roughness: 0.46,
            surface: { kind: "plain" },
        },
    },
    // Wood & organic stock
    {
        tokens: ["walnut"],
        preset: {
            color: "#5c3d29",
            metalness: 0.0,
            roughness: 0.52,
            clearcoat: 0.15,
            clearcoatRoughness: 0.4,
            surface: { kind: "wood", a: 3.2, b: 0.5, c: 0.7 },
        },
    },
    {
        tokens: ["plywood", "ply"],
        preset: {
            color: "#c8a779",
            metalness: 0.0,
            roughness: 0.54,
            surface: { kind: "ply", a: 1.4 },
        },
    },
    {
        tokens: ["mdf", "cork"],
        preset: {
            color: "#a8875b",
            metalness: 0.0,
            roughness: 0.82,
            surface: { kind: "foam", a: 1.4 },
        },
    },
    {
        tokens: ["oak", "birch", "wood", "pine"],
        preset: {
            color: "#b89161",
            metalness: 0.0,
            roughness: 0.54,
            clearcoat: 0.1,
            clearcoatRoughness: 0.42,
            surface: { kind: "wood", a: 2.8, b: 0.38, c: 0.85 },
        },
    },
];
/** Resolve an engineering material name or ID to a calibrated PBR preset. */
export function resolveEngineeringMaterial(materialName) {
    if (!materialName)
        return null;
    const lowered = materialName.trim().toLowerCase();
    if (!lowered)
        return null;
    if (lowered === "pc" || lowered.endsWith("-pc")) {
        return MATERIAL_RULES.find((r) => r.tokens.includes("polycarbonate"))
            .preset;
    }
    if (lowered === "al" || lowered.startsWith("al ")) {
        return MATERIAL_RULES.find((r) => r.tokens.includes("aluminum")).preset;
    }
    for (const rule of MATERIAL_RULES) {
        if (rule.tokens.some((token) => lowered.includes(token))) {
            return rule.preset;
        }
    }
    return null;
}
function hasAuthoredSurface(mat) {
    return mat.transparent || mat.opacity < 1 || mat.vertexColors || mat.isMeshPhysicalMaterial ||
        mat.emissive?.getHex() > 0 || Object.values(mat).some(value => value?.isTexture);
}
/** Check whether a Three.js material is eng_core's generic untextured fallback. */
export function isGenericDefaultMaterial(mat) {
    const first = Array.isArray(mat) ? mat[0] : mat;
    if (!first)
        return true;
    // SolidCraft names its default grey after each component, not the finish.
    if (first instanceof THREE.MeshStandardMaterial && !hasAuthoredSurface(first) &&
        first.color.getHex() === 0xb0bac6 && first.metalness === 0 && first.roughness === 0.5)
        return true;
    if (first.name === "EngineeringDefault")
        return true;
    if (first instanceof THREE.MeshStandardMaterial &&
        !first.map &&
        !first.normalMap &&
        !first.roughnessMap &&
        !first.metalnessMap &&
        (!first.name || first.name === "default")) {
        // Default glTF white/grey material with no authored name or textures.
        const hex = first.color.getHex();
        return hex === 0xffffff || hex === 0x8c8c8c || hex === 0x8ca6bf;
    }
    return false;
}
/** Create a physical Three.js material from an engineering material name and optional color. */
export function createEngineeringMaterial(materialName, colorOverride, overrides, surfaceContext) {
    const preset = resolveEngineeringMaterial(materialName) ?? DEFAULT_PRESET;
    const color = new THREE.Color(colorOverride ?? preset.color);
    const mat = new THREE.MeshPhysicalMaterial({
        name: materialName ?? "EngineeringDefault",
        color,
        metalness: overrides?.metalness ?? preset.metalness,
        roughness: overrides?.roughness ?? preset.roughness,
        clearcoat: preset.clearcoat ?? 0,
        clearcoatRoughness: preset.clearcoatRoughness ?? 0.3,
        transparent: preset.transparent ?? false,
        opacity: preset.opacity ?? 1,
        ior: preset.ior ?? 1.5,
        sheen: preset.sheen ?? 0,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
    });
    return attachProceduralSurface(mat, preset.surface, surfaceContext);
}
/**
 * Upgrade a loaded glTF mesh material using its declared engineering material
 * while preserving explicit authored textures or custom non-default colors.
 */
export function upgradeMeshMaterial(original, materialName, colorOverride, surfaceContext, finish) {
    const coating = FINISHES[visualFinish(finish)];
    const preset = coating ?? resolveEngineeringMaterial(materialName);
    colorOverride ??= coating?.color;
    if (!preset && !colorOverride && !isGenericDefaultMaterial(original)) {
        return original;
    }
    if (Array.isArray(original)) {
        const next = original.map((m) => upgradeSingleMaterial(m, materialName, preset, colorOverride, surfaceContext));
        return next.every((m, i) => m === original[i]) ? original : next;
    }
    return upgradeSingleMaterial(original, materialName, preset, colorOverride, surfaceContext);
}
function upgradeSingleMaterial(mat, materialName, preset, colorOverride, surfaceContext) {
    // Never clobber textured materials.
    if (hasAuthoredSurface(mat) && !mat.userData.engSurfaceKind) {
        return mat;
    }
    const generic = isGenericDefaultMaterial(mat);
    const resolved = preset ?? DEFAULT_PRESET;
    let chosenColor;
    if (colorOverride) {
        chosenColor = new THREE.Color(colorOverride);
    }
    else if (!generic && mat instanceof THREE.MeshStandardMaterial) {
        chosenColor = mat.color.clone();
    }
    else {
        chosenColor = new THREE.Color(resolved.color);
    }
    const upgraded = new THREE.MeshPhysicalMaterial({
        name: materialName ?? (mat.name || "EngineeringMaterial"),
        color: chosenColor,
        metalness: resolved.metalness,
        roughness: resolved.roughness,
        clearcoat: resolved.clearcoat ?? 0,
        clearcoatRoughness: resolved.clearcoatRoughness ?? 0.3,
        transparent: resolved.transparent ?? false,
        opacity: resolved.opacity ?? 1,
        ior: resolved.ior ?? 1.5,
        sheen: resolved.sheen ?? 0,
        side: mat.side,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
    });
    return attachProceduralSurface(upgraded, resolved.surface, surfaceContext);
}
