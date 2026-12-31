import * as THREE from "three";
export const SURFACE_KIND_ID = {
    plain: 0,
    print: 1,
    metal: 2,
    carbon: 3,
    pcb: 4,
    wood: 5,
    ply: 6,
    rubber: 7,
    foam: 8,
    glass: 9,
};
/** Hash a part ID to a deterministic seed in [0, 1). */
export function hashPartSeed(partId) {
    let h = 2166136261;
    for (let i = 0; i < partId.length; i++) {
        h ^= partId.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 10000) / 10000;
}
const SURFACE_GLSL_HELPERS = /* glsl */ `
uniform int uEngKind;
uniform vec4 uEngParams; // x: baseRoughness, y: a, z: b, w: c
uniform vec3 uEngSize;
uniform float uEngSeed;
varying vec3 vEngPos;
varying vec3 vEngNorm;

uint engPcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}

float engHash3(ivec3 p) {
  uint h = uint(p.x) * 73856093u ^ uint(p.y) * 19349663u ^ uint(p.z) * 83492791u;
  return float(engPcg(h)) * (1.0 / 4294967296.0);
}

float engHash1(float x) {
  return engHash3(ivec3(int(floor(x)), 7, 3));
}

float engNoise3(vec3 p) {
  vec3 f = floor(p);
  ivec3 i = ivec3(f);
  f = p - f;
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(
      mix(engHash3(i), engHash3(i + ivec3(1, 0, 0)), f.x),
      mix(engHash3(i + ivec3(0, 1, 0)), engHash3(i + ivec3(1, 1, 0)), f.x),
      f.y
    ),
    mix(
      mix(engHash3(i + ivec3(0, 0, 1)), engHash3(i + ivec3(1, 0, 1)), f.x),
      mix(engHash3(i + ivec3(0, 1, 1)), engHash3(i + ivec3(1, 1, 1)), f.x),
      f.y
    ),
    f.z
  );
}

float engWave1(float x) {
  float i = floor(x);
  float f = x - i;
  f = f * f * (3.0 - 2.0 * f);
  return mix(engHash1(i), engHash1(i + 1.0), f);
}

// Screen-space antialiasing weight for a pattern with frequency f (cycles/mm).
float engSee(float f, float px) {
  return 1.0 - smoothstep(0.22, 0.7, f * px);
}

// Band-limited 1D line pattern that never shimmers as you zoom.
float engFine(float x, float f, float px, float seed) {
  float safePx = max(px, 0.001);
  float g = log2(max(min(f, 0.42 / safePx), 0.001));
  float k = floor(g);
  float a = exp2(k);
  return mix(engWave1(x * a + seed), engWave1(x * a * 2.0 + seed * 1.7), g - k);
}

float engFbm(vec3 p, float f, float px) {
  float s = 0.0;
  float w = 0.5;
  float t = 0.0;
  for (int i = 0; i < 4; i++) {
    float k = engSee(f, px);
    s += w * (engNoise3(p * f) - 0.5) * k;
    t += w;
    f *= 2.1;
    w *= 0.5;
    p = p.yzx + 3.7;
  }
  return s / max(t, 0.001);
}

vec2 engCellular(vec3 p) {
  ivec3 c = ivec3(floor(p));
  float d1 = 9.0;
  float d2 = 9.0;
  for (int k = -1; k <= 1; k++) {
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        ivec3 q = c + ivec3(i, j, k);
        vec3 o = vec3(q) + vec3(engHash3(q), engHash3(q + 91), engHash3(q - 57)) - p;
        float d = dot(o, o);
        if (d < d1) {
          d2 = d1;
          d1 = d;
        } else {
          d2 = min(d2, d);
        }
      }
    }
  }
  return vec2(sqrt(d1), sqrt(d2) - sqrt(d1));
}

vec3 engPickAxis(vec3 v, int axis) {
  return axis == 0 ? v : axis == 1 ? v.yzx : v.zxy;
}

int engWidestAxis(vec3 s) {
  return s.x >= s.y && s.x >= s.z ? 0 : s.y >= s.z ? 1 : 2;
}

int engSlimmestAxis(vec3 s) {
  return s.x <= s.y && s.x <= s.z ? 0 : s.y <= s.z ? 1 : 2;
}

float engWoodRings(vec3 q, float ringMm, float seed, float px) {
  vec2 c = vec2(cos(seed * 6.2832), sin(seed * 6.2832)) * (24.0 + 70.0 * fract(seed * 7.3));
  vec2 r = q.yz - c;
  r += (vec2(engNoise3(vec3(q.x * 0.004, seed * 9.0, 1.0)), engNoise3(vec3(q.x * 0.004, seed * 9.0, 5.0))) - 0.5) * 26.0;
  r += (vec2(engNoise3(q * vec3(0.012, 0.05, 0.05) + seed), engNoise3(q * vec3(0.012, 0.05, 0.05) + seed + 8.0)) - 0.5) * 5.0;
  float d = length(r) / max(ringMm, 0.5);
  float y = floor(d);
  float wide = 0.75 + 0.5 * engHash1(y + seed * 40.0);
  float f = pow(fract(d), wide);
  float w = px / max(ringMm, 0.5);
  return mix(smoothstep(0.35, 0.9, f) * (1.0 - smoothstep(0.93, 1.0, f)), 0.32, smoothstep(0.35, 1.0, w));
}

void engEvalSurface(
  int kind,
  vec3 baseColor,
  vec4 params,
  vec3 sizeMm,
  float seed,
  vec3 p,
  vec3 n,
  float px,
  out vec3 outColor,
  out float outRough
) {
  outColor = baseColor;
  outRough = params.x;
  float a = params.y;
  float b = params.z;
  float c = params.w;

  if (kind == 1) {
    // 3D-printed FDM polymer: 0.2 mm Z-axis layer lines + diagonal top/bottom raster
    float up = abs(n.z);
    float wall = 1.0 - smoothstep(0.75, 0.97, up);
    float layer = engFine(p.z, 5.0, px, seed * 90.0) - 0.5;
    float raster = engFine(dot(p.xy, vec2(0.7071)), 2.4, px, seed * 30.0) - 0.5;
    outColor *= 1.0 + (layer * 0.085 * wall + raster * 0.045 * (1.0 - wall)) + 0.04 * engFbm(p + seed * 50.0, 0.12, px);
    outRough = clamp(params.x + layer * 0.10 * wall + raster * 0.06 * (1.0 - wall), 0.12, 0.98);
  } else if (kind == 2) {
    // Machined / brushed metal along part's longest dimension
    vec3 q = engPickAxis(p, engWidestAxis(sizeMm));
    float brush = engFine(q.y * 1.3 + q.z * 0.9 + engNoise3(q * 0.02) * 0.5, 9.0, px, seed * 70.0) - 0.5;
    float smear = engFbm(p + seed * 9.0, 0.035, px);
    outRough = clamp(params.x + (brush * 0.09 + smear * 0.12) * a, 0.06, 0.95);
    outColor *= 1.0 + brush * 0.04 * a + smear * 0.045;
  } else if (kind == 3) {
    // 2x2 twill carbon-fiber weave (triplanar)
    vec3 m = abs(n);
    vec2 u = (m.z >= m.x && m.z >= m.y ? p.xy : m.y >= m.x ? p.xz : p.yz) / max(a, 0.5);
    float i = floor(u.x);
    float j = floor(u.y);
    float over = mod(i + j, 4.0) < 2.0 ? 1.0 : 0.0;
    float seen = engSee(1.0 / max(a, 0.5), px * 0.65);
    vec2 f = fract(u) - 0.5;
    float bow = over > 0.5 ? f.x : f.y;
    float thread = engFine(over > 0.5 ? u.x * a : u.y * a, 7.0, px, 3.0) - 0.5;
    vec3 tow = mix(baseColor * 0.42, baseColor * 1.55, over) * (1.0 - 1.8 * bow * bow) * (1.0 + thread * 0.55);
    outColor = mix(baseColor * 0.85, tow, seen);
    outRough = mix(params.x, over > 0.5 ? max(params.x - 0.06, 0.16) : min(params.x + 0.08, 0.6), seen);
  } else if (kind == 4) {
    // FR-4 PCB fiberglass weave beneath glossy solder mask
    vec3 m = abs(n);
    vec2 u = (m.z >= m.x && m.z >= m.y ? p.xy : m.y >= m.x ? p.xz : p.yz) * 2.2;
    vec2 f = fract(u) - 0.5;
    float over = mod(floor(u.x) + floor(u.y), 2.0);
    float seen = engSee(2.2, px * 0.7);
    float rib = 1.0 - 1.6 * (over > 0.5 ? f.x * f.x : f.y * f.y);
    outColor *= mix(1.0, 0.9 + 0.16 * rib, seen) * (1.0 + 0.04 * engFbm(p, 0.1, px));
    outRough = clamp(params.x + 0.05 * (1.0 - rib) * seen, 0.12, 0.8);
  } else if (kind == 5) {
    // 3D solid wood: growth rings, streaks, pores, and darker cut end-grain
    int wAxis = engWidestAxis(sizeMm);
    vec3 q = engPickAxis(p, wAxis) + vec3(seed * 311.0, 0.0, 0.0);
    float late = engWoodRings(q, a, seed, px);
    float across = abs(engPickAxis(n, wAxis).x);
    float streak = engFbm(q * vec3(0.03, 1.0, 1.0), 1.1, px);
    float hair = engFbm(q * vec3(0.02, 1.0, 1.0), 4.0, px);
    float pore = smoothstep(0.66, 0.8, engNoise3(q * vec3(0.22, 5.0, 5.0))) * engSee(4.0, px) * c;
    outColor *= mix(vec3(1.08, 1.06, 1.02), vec3(0.62, 0.5, 0.38), late * b)
      * (1.0 + streak * 0.32 + hair * 0.18)
      * (1.0 - 0.40 * pore)
      * mix(1.0, 0.72, across * 0.8);
    outRough = clamp(params.x + 0.12 * (hair + streak) - 0.06 * late + 0.22 * across + 0.18 * pore, 0.2, 0.98);
  } else if (kind == 6) {
    // Laminated plywood: veneer face grain + alternating edge plies
    int thin = engSlimmestAxis(sizeMm);
    vec3 q = engPickAxis(p, thin);
    vec3 mn = engPickAxis(n, thin);
    vec3 zs = engPickAxis(sizeMm, thin);
    float t = q.x + zs.x * 0.5;
    float plyThick = max(a, 0.8);
    float lay = floor(t / plyThick);
    float odd = mod(lay, 2.0);
    float edge = 1.0 - smoothstep(0.5, 0.8, abs(mn.x));
    vec3 g = zs.y >= zs.z ? q.yzx : q.zyx;
    g.x += seed * 200.0;
    float face = engFbm(g * vec3(0.02, 0.22, 0.22), 1.0, px) * 0.8
      + engFbm(g * vec3(0.012, 1.0, 1.0), 1.6, px) * 0.7;
    float seam = 1.0 - 0.52 * (1.0 - smoothstep(0.0, 0.16, min(fract(t / plyThick), 1.0 - fract(t / plyThick)))) * engSee(1.0 / plyThick, px * 0.5);
    float dots = engFbm(q * vec3(1.0, 3.0, 3.0), 1.4, px);
    outColor *= mix(1.0 + face * 0.28, mix(1.02 + dots * 0.32, 0.68 + dots * 0.45, odd * engSee(0.5 / plyThick, px)) * seam, edge);
    outRough = clamp(mix(params.x + face * 0.1, 0.84, edge), 0.2, 0.98);
  } else if (kind == 7) {
    // Matte elastomer / silicone / rubber
    outColor *= 1.0 + 0.22 * engFbm(p, 0.5, px);
    outRough = clamp(params.x + 0.18 * engFbm(p, 0.22, px), 0.35, 0.98);
  } else if (kind == 8) {
    // Cellular foam / cork / MDF bead speckle
    vec2 cell = engCellular(p * max(a, 0.2));
    float seen = engSee(max(a, 0.2), px * 0.7);
    outColor *= 1.0 - 0.18 * (1.0 - smoothstep(0.0, 0.15, cell.y)) * seen + 0.06 * engFbm(p, 0.12, px);
    outRough = clamp(params.x + 0.12 * (1.0 - smoothstep(0.0, 0.2, cell.y)) * seen, 0.45, 0.99);
  } else if (kind == 0) {
    // Injection-molded / bead-blasted engineering plastic
    outRough = clamp(params.x + 0.08 * engFbm(p, 0.08, px), 0.06, 0.98);
    outColor *= 1.0 + 0.025 * engFbm(p, 0.05, px);
  }
  outColor = clamp(outColor, 0.0, 1.0);
}

float engRelief(int kind, vec4 params, vec3 sizeMm, float seed, vec3 p, vec3 n, float px) {
  float a = params.y;
  if (kind == 1) {
    float wall = 1.0 - smoothstep(0.75, 0.97, abs(n.z));
    float l = engSee(5.0, px);
    return wall * (0.015 * l * abs(sin(p.z * 15.708)) + 0.018 * min(px, 1.0) * (1.0 - l) * engFine(p.z, 5.0, px, seed * 90.0))
      + (1.0 - wall) * 0.007 * engSee(2.4, px) * abs(sin(dot(p.xy, vec2(0.7071)) * 7.48));
  }
  if (kind == 2) {
    vec3 q = engPickAxis(p, engWidestAxis(sizeMm));
    return 0.0045 * a * min(px * 3.0, 1.0) * engFine(q.y * 1.3 + q.z * 0.9 + engNoise3(q * 0.02) * 0.5, 9.0, px, seed * 70.0);
  }
  if (kind == 3) {
    vec3 m = abs(n);
    vec2 u = (m.z >= m.x && m.z >= m.y ? p.xy : m.y >= m.x ? p.xz : p.yz) / max(a, 0.5);
    vec2 f = fract(u) - 0.5;
    float t = mod(floor(u.x) + floor(u.y), 4.0) < 2.0 ? f.x : f.y;
    return -0.11 * a * t * t * engSee(1.0 / max(a, 0.5), px * 0.65);
  }
  if (kind == 4) {
    vec3 m = abs(n);
    vec2 u = (m.z >= m.x && m.z >= m.y ? p.xy : m.y >= m.x ? p.xz : p.yz) * 2.2;
    vec2 f = fract(u) - 0.5;
    float o = mod(floor(u.x) + floor(u.y), 2.0);
    return -0.025 * (o > 0.5 ? f.x * f.x : f.y * f.y) * engSee(2.2, px * 0.7);
  }
  if (kind == 5) {
    vec3 q = engPickAxis(p, engWidestAxis(sizeMm)) + vec3(seed * 311.0, 0.0, 0.0);
    return 0.028 * engFbm(q * vec3(0.03, 1.0, 1.0), 1.6, px)
      - 0.045 * params.w * smoothstep(0.66, 0.8, engNoise3(q * vec3(0.22, 5.0, 5.0))) * engSee(4.0, px);
  }
  if (kind == 6) {
    return 0.02 * engFbm(engPickAxis(p, engWidestAxis(sizeMm)) * vec3(0.03, 1.0, 1.0), 1.6, px);
  }
  if (kind == 7) {
    return 0.05 * engFbm(p, 0.9, px);
  }
  if (kind == 8) {
    return 0.10 / max(a, 0.2) * smoothstep(0.0, 0.25, engCellular(p * max(a, 0.2)).y) * engSee(max(a, 0.2), px * 0.7);
  }
  if (kind == 0) {
    return 0.005 * engFbm(p, 0.7, px);
  }
  return 0.0;
}

vec3 engSurfaceGradWorld(int kind, vec4 params, vec3 sizeMm, float seed, vec3 p, vec3 n, float px) {
  if (kind == 9) return vec3(0.0);
  float e = max(px * 0.6, 0.015);
  float h = engRelief(kind, params, sizeMm, seed, p, n, px);
  vec3 g = vec3(
    engRelief(kind, params, sizeMm, seed, p + vec3(e, 0.0, 0.0), n, px),
    engRelief(kind, params, sizeMm, seed, p + vec3(0.0, e, 0.0), n, px),
    engRelief(kind, params, sizeMm, seed, p + vec3(0.0, 0.0, e), n, px)
  ) - h;
  g /= e;
  g -= n * dot(g, n);
  float mag = length(g);
  if (mag > 0.65) g *= 0.65 / mag;
  return g;
}
`;
const DEFAULT_CTX = {
    worldToMm: 1,
    partSizeMm: [100, 100, 20],
    seed: 0.37,
};
/**
 * Attach a 3D procedural engineering surface shader to a Three.js
 * `MeshPhysicalMaterial` via `onBeforeCompile`. Safe in headless/Node tests.
 */
export function attachProceduralSurface(material, surface, context = DEFAULT_CTX) {
    const kindId = SURFACE_KIND_ID[surface.kind];
    const handles = {
        uEngScale: { value: context.worldToMm },
        uEngSize: {
            value: new THREE.Vector3(Math.max(context.partSizeMm[0], 1), Math.max(context.partSizeMm[1], 1), Math.max(context.partSizeMm[2], 1)),
        },
        uEngSeed: { value: context.seed },
    };
    material.userData.engSurfaceKind = surface.kind;
    material.userData.engSurfaceUniforms = handles;
    material.customProgramCacheKey = () => `eng-surface-${surface.kind}`;
    material.onBeforeCompile = (shader) => {
        shader.uniforms.uEngKind = { value: kindId };
        shader.uniforms.uEngParams = {
            value: new THREE.Vector4(material.roughness, surface.a ?? 1, surface.b ?? 0, surface.c ?? 0),
        };
        shader.uniforms.uEngScale = handles.uEngScale;
        shader.uniforms.uEngSize = handles.uEngSize;
        shader.uniforms.uEngSeed = handles.uEngSeed;
        shader.vertexShader = shader.vertexShader
            .replace("#include <common>", `#include <common>
uniform float uEngScale;
varying vec3 vEngPos;
varying vec3 vEngNorm;`)
            .replace("#include <begin_vertex>", `#include <begin_vertex>
vEngPos = (modelMatrix * vec4(transformed, 1.0)).xyz * uEngScale;
vEngNorm = normalize(mat3(modelMatrix) * objectNormal);`);
        shader.fragmentShader = shader.fragmentShader
            .replace("#include <common>", `#include <common>
${SURFACE_GLSL_HELPERS}`)
            .replace("#include <color_fragment>", `#include <color_fragment>
float engPx = max(length(fwidth(vEngPos)), 0.002);
vec3 engN = normalize(vEngNorm);
vec3 engColor = diffuseColor.rgb;
float engRough = uEngParams.x;
engEvalSurface(uEngKind, diffuseColor.rgb, uEngParams, uEngSize, uEngSeed, vEngPos, engN, engPx, engColor, engRough);
diffuseColor.rgb = engColor;`)
            .replace("#include <roughnessmap_fragment>", `#include <roughnessmap_fragment>
roughnessFactor = engRough;`)
            .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
vec3 engGradW = engSurfaceGradWorld(uEngKind, uEngParams, uEngSize, uEngSeed, vEngPos, engN, engPx);
vec3 engGradV = (viewMatrix * vec4(engGradW, 0.0)).xyz;
normal = normalize(normal - engGradV);`);
    };
    return material;
}
/** Update per-part scale/bounds/seed uniforms on an already-compiled material. */
export function updateSurfaceContext(mat, context) {
    const list = Array.isArray(mat) ? mat : [mat];
    for (const m of list) {
        const handles = m.userData?.engSurfaceUniforms;
        if (!handles)
            continue;
        handles.uEngScale.value = context.worldToMm;
        handles.uEngSize.value.set(Math.max(context.partSizeMm[0], 1), Math.max(context.partSizeMm[1], 1), Math.max(context.partSizeMm[2], 1));
        handles.uEngSeed.value = context.seed;
    }
}
