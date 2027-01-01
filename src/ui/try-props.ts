import * as THREE from 'three';

// The stepped collision blocks remain behind a continuous blast-cut face.
// Sample both sides of each step so that no straight block edge pokes through.
export function mineLining(group: THREE.Group, random: () => number) {
  const xyz: number[] = [], uv: number[] = [], rgb: number[] = [], indices: number[] = [];
  const rows = 36, cols = 280;
  for (const side of [-1,1]) {
    function face(z: number, y: number) {
      const i = THREE.MathUtils.clamp(Math.floor((z+28)/4),0,13);
      const j = THREE.MathUtils.clamp(Math.floor(y/2),0,2);
      return 5.8 - ((i*13+j*7+side)%9)*.22;
    }
    for (let j=0;j<=rows;j++) for (let i=0;i<=cols;i++) {
      const z = i/5-28 + (i && i<cols ? (random()-.5)*.134 : 0);
      const y = j/6 + (j && j<rows ? (random()-.5)*.11 : 0);
      const band = Math.sin(y*8.4+z*1.2+Math.sin(z*1.3));
      const fracture = Math.sin(z*3.2-y*1.4+side)*Math.cos(y*3+z);
      let r = 6;
      for (const dz of [-.29,.29]) for (const dy of [-.24,.24]) r = Math.min(r,face(z+dz,y+dy));
      const relief = .22+.07*band+.1*fracture+.15*random();
      r = Math.max(3.98,r-relief-Math.max(0,.67-y)*.66);
      // Overhang above the timber cap, connecting to the existing stone ceiling.
      if (y>5.16) r *= 1-((y-5.16)/.84)**2;
      const p = xyz.length/3;
      xyz.push(side*r,y,z);
      uv.push((side*z+.13*y)/3.3,(y-.63*Math.min(0,r-4)+.1*Math.sin(z))/3.3);
      // Warm bounce around the caged lamps, broken up by the timber posts
      // and by deep pockets in the rock. Bake into the existing vertex colours.
      const dz = z - (Math.floor((z+28)/4)*4-26);
      const bounce = Math.exp(-1.32*dz*dz-1.64*(y-3.76)**2-.76*(r-4)**2);
      const post = .57*Math.exp(-19*dz*dz);
      const shade = (.48+.81*relief+.14*random()) * Math.min(1,.32+y) * (1-post);
      rgb.push(shade*(1.08+.15*band+2*bounce),shade*(1+.86*bounce),shade*(.94-.11*band+.18*bounce));
      if (j && i) {
        const a=p-cols-2,b=a+1,c=p-1;
        if (side>0) indices.push(a,b,c,c,b,p);
        else indices.push(a,c,b,c,p,b);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position',new THREE.Float32BufferAttribute(xyz,3));
  geometry.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2));
  geometry.setAttribute('color',new THREE.Float32BufferAttribute(rgb,3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const material = new THREE.MeshStandardMaterial({vertexColors:true,roughness:.94});
  if (typeof document !== 'undefined') {
    // Existing CC0 Poly Haven maps (vendor/try-maps/CREDITS.md).
    const loader = new THREE.TextureLoader();
    material.map = loader.load(new URL('../../vendor/try-maps/rock_wall_02.jpg',import.meta.url).href);
    material.map.colorSpace = THREE.SRGBColorSpace;
    material.normalMap = loader.load(new URL('../../vendor/try-maps/rock_wall_02_n.jpg',import.meta.url).href);
    for (const map of [material.map,material.normalMap]) {
      map.wrapS = map.wrapT = THREE.RepeatWrapping;
      map.anisotropy = 4;
    }
    material.color.setScalar(1.65);
  } else material.color.setHex(0x756e69);
  const mesh = new THREE.Mesh(geometry,material);
  mesh.name = 'Mine · blasted rock';
  mesh.receiveShadow = true;
  group.add(mesh);
}
