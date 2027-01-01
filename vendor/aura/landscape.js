// Flying field from AuraLab's bench/machine/place.ts, without interactive props.
// Z up, metres, camera far >= 4000. Use a single sun with direction toward
// (.42, -.86, .66), linear RGB (1, .92, .77), intensity 7.44214 and no fog.
import * as THREE from 'three';
import { Scenery, shared, ambient, SKIES, breathe, dome, film } from './field.js';

// Render directly to the sRGB canvas instead of requiring Aura's Darkroom
// framebuffer chain. Keep haze in linear light and develop only once, last.
const develop = `
#ifndef TONE_MAPPING
#include <tonemapping_pars_fragment>
#endif
${film}
vec3 fieldColor(vec3 c) {
  c = film(max(c, vec3(0.)));
  float l = dot(c, vec3(.2126, .7152, .0722));
  return max(vec3(0.), mix(vec3(l), c, 1.16));
}
`;
const output = `
gl_FragColor.rgb = fieldColor(gl_FragColor.rgb);
#include <colorspace_fragment>
`;

// The original blades read the screen-space shadow pass. Here use the
// caller's directional shadow map, including shadows from the CAD model.
function grassShadows(m) {
  m.lights = true;
  Object.assign(m.uniforms, THREE.UniformsUtils.clone(THREE.UniformsLib.lights));
  m.vertexShader = '#include <shadowmap_pars_vertex>\n' + m.vertexShader.replace(/}\s*$/, `
#if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
  vDirectionalShadowCoord[0] = directionalShadowMatrix[0] * vec4(vAt, 1.);
#endif
}`);
  m.fragmentShader = `#include <common>
#include <packing>
#include <shadowmap_pars_fragment>
` + m.fragmentShader.replace('vec3 c = vHue', `float sun = vLit;
#if defined(USE_SHADOWMAP) && NUM_DIR_LIGHT_SHADOWS > 0
  DirectionalLightShadow s = directionalLightShadows[0];
  sun *= getShadow(directionalShadowMap[0], s.shadowMapSize, s.shadowIntensity, s.shadowBias, s.shadowRadius, vDirectionalShadowCoord[0]);
#endif
  vec3 c = vHue`).replace('* vLit *', '* sun *');
}

function display(m) {
  m.toneMapped = false;
  if (m.isShaderMaterial) {
    if (m.uniforms.uTile) grassShadows(m);
    m.fragmentShader = develop + m.fragmentShader.replace(/}\s*$/, output + '}');
  } else {
    const original = m.onBeforeCompile;
    m.onBeforeCompile = function(shader, renderer) {
      original.call(this, shader, renderer);
      // Keep leaf self-shading and the baked tree shadows alongside real ones.
      shader.fragmentShader = develop + shader.fragmentShader
        .replace('#include <lights_fragment_begin>', THREE.ShaderChunk.lights_fragment_begin
          .replace('getDirectionalLightInfo( directionalLight, directLight );', '$&\n directLight.color *= lit;'))
        .replace('#include <colorspace_fragment>', '')
        .replace('gl_FragColor.rgb = hazed(gl_FragColor.rgb, wAt);', '$&' + output);
    };
  }
}

// Shared by the geometry, collision envelopes and range sensor.
export const fieldTrees=[[30,26,8],[38,14,6.5],[-30,34,7.5],[42,-34,9],[-46,-22,8],
  [-18,31,7.4],[9,37,7.2],[-6,54,6],[21,52,8],[-34,60,9],[3,69,6.6],[27,76,8.7]];
export function landscape(scene, camera, renderer, park, paths) {
  const all = shared();
  const sky = SKIES.day;
  const { key, sh } = ambient(sky);
  breathe(all, sky, key);
  all.uSh.value.forEach((v, i) => v.fromArray(sh, i * 3));

  // Bake the original sky for specular reflections (also available to CAD).
  const previous = scene.environment;
  const bake = dome(all);
  bake.material.uniforms.uBake.value = 1;
  const generator = new THREE.PMREMGenerator(renderer);
  const room = generator.fromScene(new THREE.Scene().add(bake), 0, .1, 100);
  generator.dispose();
  bake.geometry.dispose();
  bake.material.dispose();
  scene.environment = room.texture;

  const place = { id: 'field', sky: 'day', ground: 'grass', size: [400, 400], wind: [-1.5, 1, 0], things: [] };
  const land = new Scenery(all, place, { much: .52 });
  land.sky.visible=false;
  // The chart also drives the near grass and flower scatter. Keep paths and
  // the physical take-off mat clear, not just the colour under the blades.
  land.draw('source-over',ctx=>{
    ctx.fillStyle='#000';
    if (paths) {
      const [x,z]=paths;
      ctx.fillRect(-3*x,-44*z,6*x,88*z);ctx.fillRect(-32*x,9.5*z,64*x,5*z);
    } else {ctx.beginPath();ctx.arc(0,0,1.4,0,Math.PI*2);ctx.fill();}
  });
  const trees = park ?? fieldTrees;
  trees.forEach(([x, y, tall], i) => {
    const tree = land.takes({ as: 'tree', id: `tree-${i + 1}`, tall, at: [x, y, 0], bits: [] });
    land.group.add(tree.group);
  });
  land.settled();
  const materials = new Set();
  const wood = new Set();
  land.group.traverse(o => {
    if (!o.isMesh) return;
    materials.add(o.material);
    // Scenery caches and reuses tree geometries, not owned by its dispose().
    if (o.isInstancedMesh || o.parent.parent?.isLOD) wood.add(o.geometry);
  });
  materials.forEach(display);
  scene.add(land.group);

  let last = 0;
  const look = new THREE.Vector3(), size = new THREE.Vector2();
  function update(seconds, wind) {
    all.uWind.value.set(-1.5, 1).setLength(.6 * wind);
    camera.getWorldDirection(look);
    const ahead = Math.min(25, Math.max(1, camera.position.z / Math.max(.05, -look.z)));
    look.multiplyScalar(ahead).add(camera.position).setZ(0);
    land.update({ t: seconds, cam: camera, look, dots: Math.max(1, renderer.getDrawingBufferSize(size).y),
      shadow: 10, foot: [0, 0, 0, 0], real: THREE.MathUtils.clamp(seconds - last, 0, .1) });
    last = seconds;
  }
  update(0, Math.hypot(1.5, 1));
  return { update, dispose() {
    land.dispose();
    wood.forEach(g => g.dispose());
    all.tNoise.value.dispose();
    if (scene.environment === room.texture) scene.environment = previous;
    room.dispose();
  } };
}
