import {mine,mineHeight} from './try-mine.ts';
import {inspection} from './try-inspection.ts';
import {fixtures} from './try-assets.ts';
import * as THREE from 'three';
import {cranes,moveCrane} from './try-cranes.ts';
import {forest} from './try-forest.ts';
import {fieldTrees} from '../../vendor/aura/landscape.js';
import {interiors} from './try-interiors.ts';
import {exteriors} from './try-exteriors.ts';
import {finishScene,ground} from './try-surfaces.ts';

export const worlds: Record<string, string> = {
  garage: 'Garage', workshop: 'Workshop', home: 'Home', industrial: 'Industrial warehouse',
  outside: 'Outside · park', inspection: 'Inspection drone course', field: 'Hobby flying field',
  runway: 'Horizontal runway', mine: 'Mine · mapping network',
  lake: 'Freshwater lake', ocean: 'Saltwater harbour',
};

// Width, depth (along the initial flight direction), height in metres.
export const sizes: Record<string, [number, number, number]> = {
  garage: [7, 10, 3.4], workshop: [12, 16, 5], home: [10, 14, 3.2], industrial: [32, 54, 12],
  outside: [64, 88, 32], inspection: [36, 72, 24], field: [160, 240, 80],
  runway: [120, 1600, 150], mine: [96, 144, mineHeight],
  lake: [80, 120, 14], ocean: [120, 200, 22],
};

const ink = 0x263445, steel = 0x647789, silver = 0xb8c7cd, white = 0xf5f4ea;
const teal = 0x197c81, red = 0xcc4839, amber = 0xffb72f, wood = 0xc68c56, oak = 0x875637;
const green = 0x437554, grass = 0x86ac64, asphalt = 0x515a63, concrete = 0xadb5b8;

type Surface = 'wood' | 'steel' | 'rock' | 'plaster' | 'fabric' | 'foliage' | 'glass' | 'plastic' | 'concrete';

export function createWorld(id: string, width: number, depth: number, height: number): {
  group: THREE.Group; boxes: THREE.Box3[]; materials: string[]; sky: number; indoor: boolean;
  crane?:{index:number;set:(travel:number,drop:number)=>void};
  loose?: {index:number; mesh:THREE.Group}[];
  park?: [number,number,number][];
} {
  if (!Object.hasOwn(sizes, id)) id = 'garage';
  const [w, d, h] = sizes[id];
  const indoor = ['garage', 'workshop', 'home', 'industrial', 'mine'].includes(id);
  const sky = id === 'mine' ? 0x252c38 : indoor ? 0xd9e2e8 : 0xaad8f4;
  const group = new THREE.Group();
  group.name = worlds[id];
  const boxes: THREE.Box3[] = [];
  const materials: Surface[] = [];
  const loose:{index:number;mesh:THREE.Group}[]=[];
  // Author in default metres. Apply exactly the same stretch to visuals and AABBs.
  const scale = new THREE.Vector3(width / w, height / h, depth / d);
  const stretch = new THREE.Matrix4().makeScale(scale.x, scale.y, scale.z);
  type Batch = [THREE.Matrix4, number][];
  const blocks: Batch = [], metals: Batch = [], lamps: Batch = [], panels: Batch = [];
  const trees:[number,number,number,number][] = [];
  // x,z are centres; y is the bottom. Trim and painted markings have no collider.
  function part(x: number, y: number, z: number, a: number, b: number, c: number, color: number, batch = blocks) {
    const matrix = new THREE.Matrix4().makeScale(a, b, c).setPosition(x, y + b / 2, z);
    batch.push([matrix.premultiply(stretch), color]);
  }
  function solid(surface: Surface, x: number, y: number, z: number, a: number, b: number, c: number, color: number) {
    part(x, y, z, a, b, c, color, surface === 'steel' ? metals : blocks);
    materials.push(surface);
    boxes.push(new THREE.Box3(new THREE.Vector3(x - a / 2, y, z - c / 2).multiply(scale),
      new THREE.Vector3(x + a / 2, y + b, z + c / 2).multiply(scale)));
  }
  function paint(x: number, z: number, a: number, c: number, color: number, y = .003) {
    part(x, y - .002, z, a, .002, c, color);
  }
  // Inward-only planes disappear from the outside, including the trim on the near wall.
  // The simulation owns the perimeter, floor and height limits.
  function wall(side: number, u: number, y: number, a: number, b: number, color: number, inset = 0) {
    const radius = (side % 2 ? w : d) / 2;
    const matrix = new THREE.Matrix4().makeScale(a, b, 1).setPosition(u, y + b / 2, inset - radius);
    matrix.premultiply(new THREE.Matrix4().makeRotationY(side * Math.PI / 2));
    panels.push([matrix.premultiply(stretch), color]);
  }
  function crate(x: number, y: number, z: number, s: number, color = wood) {
    const first=blocks.length, index=boxes.length;
    solid('wood', x, y, z, s, s * .8, s, color);
    for (const k of [-.32, .32]) part(x + s * k, y, z, .07 * s, s * .81, s * 1.01, oak);
    part(x, y + s * .42, z, s * 1.01, s * .14, s * 1.01, white);
    // Rack stock is strapped down; free-standing crates move as one rigid body.
    if (id==='industrial') {
      if(Math.abs(x)===5 && Math.abs(z)<10) {
        blocks.splice(first);
        assets.add('cardboard_box_01',x,y,z,s,s*.8,s,Math.sign(x)*Math.PI/2);
      }
      return;
    }
    const mesh=new THREE.Group();
    boxes[index].getCenter(mesh.position);
    for (const [matrix,tint] of blocks.splice(first)) {
      const piece=new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial({color:tint}));
      matrix.decompose(piece.position,piece.quaternion,piece.scale);
      piece.position.sub(mesh.position);piece.castShadow=piece.receiveShadow=true;mesh.add(piece);
    }
    if(id==='garage' && y>0) {
      // Tie the spare to the box rather than leaving it suspended as cargo moves.
      const wheel=new THREE.Group();wheel.scale.copy(scale);wheel.position.y=(s*.4+.091)*scale.y;
      const tyre=new THREE.Mesh(new THREE.TorusGeometry(.221,.089,14,48),new THREE.MeshStandardMaterial({color:0x191b1d}));
      tyre.rotation.x=Math.PI/2;tyre.castShadow=true;wheel.add(tyre);
      const hub=new THREE.Mesh(new THREE.CylinderGeometry(.166,.166,.14,32),new THREE.MeshStandardMaterial({color:0x777b81,metalness:.6}));
      wheel.add(hub);mesh.add(wheel);
    }
    loose.push({index,mesh}); group.add(mesh);
  }
  function tree(x: number, z: number, s: number, base = 0) {
    if (id==='outside') {
      if (park.length<12 && Math.abs(x)<15) {
        park.push([x*scale.x,-z*scale.z,s*2.3]);
        solid('wood',x,base,z,.18*s,1.4*s,.18*s,oak);blocks.pop();
        solid('foliage',x,base+s,z,1.12*s,1.3*s,1.12*s,green);blocks.pop();
      }
      return;
    }
    solid('wood', x, base, z, .24 * s, 1.45 * s, .24 * s, oak);
    blocks.pop();
    solid('foliage', x, base + s, z, 1.12 * s, 1.3 * s, 1.12 * s, green);
    blocks.pop();
    trees.push([x,base,z,s*2.3]);
  }
  function bench(x: number, z: number, length: number) {
    assets.add('painted_wooden_bench',x,0,z,.77,1.04,length,-Math.sign(x)*Math.PI/2);
    solid('wood',x,0,z,.77,.52,length,wood);blocks.pop();
    solid('wood',x+Math.sign(x)*.31,.52,z,.15,.52,length,wood);blocks.pop();
  }
  const park:[number,number,number][]=[];
  const sides = [-1, 1];
  // Uneven perimeter planting hides the distant terrain seam without
  // adding obstacles inside the usable field or park.
  if (id==='field' || id==='outside') {
    const edge:[number,number,number,number][]=[];
    let seed=51265;
    const random=()=>((seed=Math.imul(seed,1664525)+1013904223>>>0)/4294967296);
    for (let i=0;i<520;i++) {
      const a=2*Math.PI*random(), radius=1.04+.42*random();
      const r=radius/Math.max(Math.abs(Math.sin(a)),Math.abs(Math.cos(a)));
      const x=Math.cos(a)*width*.5*r, z=Math.sin(a)*depth*.5*r;
      const height=(.43+.57*random())*(id==='field'?16:10)*(1+.2*Math.cos(11*a));
      edge.push([x,-.35,z,height]);
    }
    forest(group,edge,.12);
  }
  const detail=new THREE.Group();detail.scale.copy(scale);group.add(detail);
  const assets=fixtures(detail);
  function prop(name:string,m:Surface,x:number,y:number,z:number,a:number,b:number,c:number,yaw=0) {
    assets.add(name,x,y,z,a,b,c,yaw);
    solid(m,x,y,z,a,b,c,ink);
    (m==='steel'?metals:blocks).pop();
  }
  function structure(x:number,y:number,z:number,a:number,b:number,c:number,color:number,m:Surface) {
    solid(m,x,y-b/2,z,a,b,c,color);
  }
  if (id==='field') {
    prop('wooden_picnic_table','wood',-5,0,-3,2,1,1.65);
    prop('portable_generator','steel',-3.1,0,-3,.75,.61,.55);
    // Trunk and crown proxies at the actual Aura tree coordinates.
    for (const [x,y,t] of fieldTrees) {
      const z=-y;
      for (const [r,a,b,material] of [[.18,0,.58,'wood'],[t*.22,.4,1,'foliage']] as const) {
        boxes.push(new THREE.Box3(new THREE.Vector3(x-r,t*a,z-r),new THREE.Vector3(x+r,t*b,z+r)));
        materials.push(material);
      }
    }
    const pad=new THREE.Mesh(new THREE.CircleGeometry(1.28,96),new THREE.MeshStandardMaterial({color:0xcd4e25}));
    const ring=new THREE.Mesh(new THREE.RingGeometry(.93,1.05,96),new THREE.MeshStandardMaterial({color:0xfff6e8}));
    const fabric=new THREE.TextureLoader().load(new URL('../../vendor/try-maps/painted_plaster_wall.jpg',import.meta.url).href);
    fabric.colorSpace=THREE.SRGBColorSpace; pad.material.map=ring.material.map=fabric;
    const stitch=new THREE.Mesh(new THREE.RingGeometry(1.246,1.28,96),new THREE.MeshStandardMaterial({color:0x31343a}));
    stitch.position.z=.002;pad.add(stitch);
    for(let j=0;j<12;j++) {
      const tick=new THREE.Mesh(new THREE.PlaneGeometry(.023,j%3?.082:.16),ring.material);
      const a=j*Math.PI/6;
      tick.rotation.z=a;tick.position.set(-1.15*Math.sin(a),1.15*Math.cos(a),.002);pad.add(tick);
    }
    pad.rotation.x=-Math.PI/2;pad.position.y=.003;ring.position.z=.002;pad.add(ring);pad.receiveShadow=ring.receiveShadow=true;group.add(pad);
    // Low two-row solar rack, with matching glass targets and steel legs.
    for (const z of [-6,-7.7]) for (const x of [-1.7,0,1.7]) {
      const rack=new THREE.Group();rack.position.set(x,1,z);rack.rotation.x=.32;group.add(rack);
      const panel=new THREE.Mesh(new THREE.BoxGeometry(1.68,.05,1.04),new THREE.MeshStandardMaterial({color:0x303a46,metalness:.64,roughness:.32}));
      panel.castShadow=panel.receiveShadow=true;rack.add(panel);
      for(let i=0;i<10;i++) {
        const cell=new THREE.Mesh(new THREE.BoxGeometry(.158,.01,1),new THREE.MeshStandardMaterial({color:0x142344,metalness:.42,roughness:.16}));
        cell.position.set((i-4.5)*.166,.028,0);rack.add(cell);
      }
      boxes.push(new THREE.Box3().setFromObject(rack));materials.push('glass');
      for(const side of [-1,1]) {
        const leg=new THREE.Mesh(new THREE.BoxGeometry(.049,.99,.049),panel.material);
        leg.position.set(x+side*.78,.495,z);leg.castShadow=true;group.add(leg);
        boxes.push(new THREE.Box3().setFromObject(leg));materials.push('steel');
      }
    }
    assets.load();
    return {group,boxes,materials,sky,indoor};
  }
  if (indoor) { if(id!=='mine') interiors(id,detail); } else if(id!=='outside') exteriors(id,detail);
  let crane;
  if(id==='ocean') {
    cranes(detail);
    for (const k of sides) for(const z of [-66,4,73]) for(const s of sides) {
      solid('steel',53*k,16.4,z+9*s,1.8,5.6,5.7,steel);metals.pop();
    }
    const spreader=new THREE.Box3();
    crane={index:boxes.length,set(travel:number,drop:number){
      moveCrane(group,travel,drop);
      const x=47-30*travel,y=36.4-19.5*drop;
      spreader.min.set(x-1.25,y,-2.09).multiply(scale);
      spreader.max.set(x+1.25,y+1.065,10.09).multiply(scale);
    }};
    boxes.push(spreader);materials.push('steel');crane.set(.6,.8);
  }
  ground(id,detail,w,d,h,indoor);
  for(const k of sides) {
    if(id==='lake') for(let j=0;j<74;j++) {
      const z=1.59*(j-37);
      if(Math.abs(z-k*16)<3) continue;
      const r=1.9*(.6+.4*Math.sin(j*43+k));
      assets.add('rock_07',k*30.4,9.7,z,r,r*.76,r*1.53,j*17);
    }
    if(id==='outside'||id==='lake') for(let j=0;j<12;j++) {
      const z=(j-6)*4.8;
      if(Math.abs(z+12)<3||Math.abs(z-k*16)<4) continue;
      const r=.84+.55*Math.sin(j*18+k)**2;
      prop('shrub_01','foliage',k*(id==='lake'?31.6:5.5),id==='lake'?10.23:-.05,z,r,r*.9,r,j);
    }
    if(id==='runway') {
      prop('flood_lights','steel',k*21,0,-9,2.5,1.5,1.5);
      prop('portable_generator','steel',k*21,0,-7,.8,.62,.6);
    }
    if(id==='runway'||id==='outside') for(let j=0;j<480;j++) {
      const runway=id==='runway',z=(j-240)*(runway?.36:.145);
      if(!runway&&Math.abs(z+12)<2.7) continue;
      const s=.12+.13*Math.abs(Math.sin(j*17));
      assets.add('grass_medium_01',k*((runway?19.5:3.34)+Math.sin(j*817)**2*1.8),-.02,z,s*1.6,s,s*1.6,j);
    }
  }
  if (indoor) {
    for (let i = 0; i < 4; i++) {
      const len = i % 2 ? d : w;
      wall(i, 0, 0, len, h, id === 'mine' ? 0x49434a : white);
      wall(i, 0, 0, len, h * .27, id === 'mine' ? 0x363339 : id === 'home' ? 0x779997 : steel, .005);
      wall(i, 0, h * .27, len, .07, id === 'home' ? oak : amber, .01);
      if (id === 'mine') continue;
      for (let u = -len / 2 + 1; u < len / 2; u += 2) {
        wall(i, u, h * .65, 1.62, h * .24, ink, .01);
        for (const sign of sides) wall(i, u + sign * .39, h * .65 + .05, .73, h * .24 - .1, 0xbbe0ec, .015);
      }
    }
  }

  if (id === 'garage' || id === 'workshop') {
    const garage = id === 'garage';
    prop('korean_fire_extinguisher_01','steel',-w/2+.4,0,-d/2+.38,.26,.66,.23);
    if(garage) for(let j=0;j<3;j++) prop('old_tyre','plastic',2.85,j*.21,.47,.68,.21,.68);
    else prop('portable_welding_cart','steel',-4.38,0,-2.14,.8,1.33,1.12);
    const door = garage ? 4.6 : 6;
    wall(0, 0, 0, door + .24, 2.82, ink, .02);
    for (let i = 0; i < 8; i++) wall(0, 0, i * .34, door, .32, silver, .025);
    for (const k of sides) {
      wall(0, k * door / 4, 1.74, door * .38, .24, steel, .032);
      paint(k * 1.35, 0, .065, d - 1, white, .006);
      for (let j = 0; j < 4; j++) paint(k * 1.35, -d / 2 + .7 + j * .24, .08, .12, amber, .009);
    }
    for (const k of sides) {
      const x = k * (w / 2 - .55);
      for (const z of garage ? [k * 2.3] : [-5, 0, 5]) {
        solid('steel', x, 0, z, .81, .88, 2.42, k < 0 ? teal : red);
        solid('wood', x, .88, z, .94, .1, 2.55, wood);
        for (let j = 0; j < 4; j++) {
          part(x - k * .41, .13 + j * .19, z, .025, .025, 2.26, ink);
          part(x - k * .43, .19 + j * .19, z, .04, .04, .65, silver);
        }
        solid('steel', x + k * .41, .98, z, .08, 1.1, 2.45, ink);
        for (let j = 0; j < 9; j++) {
          const t = z - .96 + .24 * j;
          part(x + k * .34, 1.35, t, .06, .28 + (j % 3) * .1, .04, silver);
          part(x + k * .34, 1.21, t, .08, .19, .08, j % 2 ? amber : teal);
        }
        part(x + k * .29, 2, z, .22, .045, 2.28, 0xfff7d2, lamps);
        solid('steel', x, .98, z + .77, .35, .27, .58, steel);metals.pop();
        prop('metal_toolbox','steel',x,.98,z-.7,.31,.25,.54,k*Math.PI/2);
        assets.add('metal_tool_chest',x,.98,z+.77,.35,.27,.58,-k*Math.PI/2);
      }
      if (garage) {
        crate(x, 0, -k * 2, .83);
        crate(x, .664, -k * 2, .68, 0xd3ad7c);
        solid('steel', x, 0, -k * 3.4, .85, 2, 1.2, steel);
        part(x - k * .43, .8, -k * 3.4, .04, .45, .055, silver);
      } else {
        // Freestanding drill presses, with open throat below the head.
        for (const z of [-3, 3]) {
          solid('steel', k * 2.8, 0, z, 1.3, .8, 1.6, ink);
          assets.add('drill_press_01',k*2.8,.84,z,1.24,1.41,.85,-k*Math.PI/2);
          solid('steel',k*3.19,.84,z,.42,1.41,.47,teal);metals.pop();
          solid('steel',k*2.8,1.81,z,1.24,.44,.85,teal);metals.pop();
          part(k * 2.8, .8, z, 1.29, .04, 1.59, amber);
        }
      }
    }
  } else if (id === 'home') {
    prop('modern_arm_chair_01','fabric',2.9,0,-1.59,.97,.87,.98,-Math.PI/2);
    prop('potted_plant_01','foliage',-3.98,0,-1.91,.79,1.42,.79);
    prop('potted_plant_01','foliage',4.55,.52,2.16,.43,.78,.43);
    // Dividing wall with two doors and a low opening beneath the dining table.
    for (const x of [-4, 0, 4]) {
      const span = x ? 2 : 2.8;
      solid('plaster', x, 0, -2.8, span, h, .16, 0x9db7af);
      part(x, 0, -2.8, span, .12, .2, white);
    }
    for (const k of sides) solid('plaster', k * 2.2, 2.26, -2.8, 1.6, h - 2.26, .16, 0x9db7af);
    paint(-1, .6, 4.4, 3.9, 0xa14939, .008);
    paint(-1, .6, 4.1, 3.6, 0xe3a269, .01);
    for (let i = -4; i <= 4; i++) paint(-1 + i * .42, .6, .13, 3.5, 0xc77752, .012);
    assets.add('sofa_02',-3.32,0,.6,1.14,.99,3.65,Math.PI/2);
    solid('fabric',-3.32,0,.6,1.14,.51,3.65,teal);blocks.pop();
    solid('fabric',-3.75,.51,.6,.28,.48,3.65,teal);blocks.pop();
    for (const [x, z, y] of [[-1.62, .6, .4], [2.45, 4.65, .72]]) {
      solid('wood', x, y, z, 1.24, .09, 2, oak);
      for (const a of sides) for (const b of sides) solid('wood', x + a * .5, 0, z + b * .86, .1, y, .1, wood);
    }
    solid('wood', 0, 0, -6.4, 6.4, .91, 1, white);
    solid('rock', 0, .91, -6.4, 6.5, .08, 1.12, ink);
    for (let j = -3; j <= 3; j++) part(j * .88, .72, -5.89, .36, .04, .04, steel);
    solid('steel', 4.15, 0, -6.3, 1.16, 2.2, 1.28, silver);
    solid('wood', 4.6, 0, .5, .68, .52, 3, oak);
    solid('glass', 4.6, .52, .5, .12, 1.28, 2.32, ink);
  } else if (id === 'industrial') {
    prop('industrial_storage_cart','steel',-3,0,-5,.84,1.59,1.24);
    prop('industrial_storage_cart','steel',3,0,-11,.84,1.59,1.24);
    prop('portable_welding_cart','steel',3,0,3,.84,1.35,1.15);
    for (const k of sides) {
      paint(k * 2.6, 0, .12, d, amber, .007);
      for (const row of [5, 12]) for (let z = -21; z <= 21; z += 7) {
        const x = k * row;
        for (const a of sides) for (const b of sides) solid('steel', x + a * 1.32, 0, z + b * 2.5, .17, 8, .17, teal);
        for (let j = 0; j < 4; j++) {
          solid('steel', x, j * 2, z, 2.84, .19, 5.16, 0xe7782a);
          for (const a of sides) if ((z + j + a) % 5) crate(x, j * 2 + .19, z + a * 1.22, 2.14, j % 2 ? wood : 0xd6ad74);
        }
      }
    }
    for (let z = -24; z <= 24; z += 6) paint(0, z, .16, 2, white, .008);
  } else if (id === 'mine') {
    mine(detail,structure,(x,y,z,a,b,c)=>{
      blocks.pop(); // retain the collision core, render a scanned slab instead
      const count=Math.ceil(b/1.6),layer=b/count;
      for(let i=0;i<count;i++) {
        const angle=x*711+z*135+i*2.39;
        assets.add('rock_07',x+.11*Math.sin(angle),y+i*layer-.08,z+.15*Math.cos(angle),a,layer+.24,c,angle);
      }
    });
    prop('portable_generator','steel',-2.67,0,-5,.87,.72,.65);
    prop('industrial_storage_cart','steel',2.61,0,-11,.84,1.53,1.2);
    prop('power_box_01','steel',-2.76,0,-10,.5,1.37,.86);
    prop('portable_welding_cart','steel',-2.7,0,12,.76,1.21,1.1);
  } else if (id === 'outside') {
    for (const k of sides) {
      for (let i = 0; i < 10; i++) {
        const z = i * 8 - 36;
        if (z !== -12) tree(k * (7 + i % 3), z, 2 + (i % 4) * .42);
        tree(k * (22 + i % 4), z + 3, 3.3);
        if (i % 2) bench(k * 3.6, z, 2.5);
      }
      for (let z = -30; z <= 30; z += 12) {
        solid('steel', k * 2.8, 0, z, .16, 3.4, .16, ink);
        solid('glass', k * 2.8, 3.4, z, .47, .48, .47, 0xc9cdd1);
        part(k*2.8,0,z,.33,.44,.33,ink);
        for (const a of sides) for (const b of sides) part(k*2.8+a*.237,3.38,z+b*.237,.035,.53,.035,ink);
        for (const y of [3.36,3.61,3.86]) part(k*2.8,y,z,.51,.04,.51,ink);
        part(k * 2.8, 3.88, z, .52, .09, .52, ink);
      }
    }
  } else if (id === 'inspection') {
    inspection(detail,structure);
    prop('portable_welding_cart','steel',-7.5,0,-.8,.82,1.42,1.15);
    prop('portable_generator','steel',-7.4,0,.58,.81,.64,.62);
    prop('fire_hydrant','steel',7.5,0,-.8,.62,1.18,.56);
    prop('power_box_01','steel',8,0,.55,.62,1.56,1.12);
    for(const k of sides) {
      for(const z of [-24,-12,12,24]) {
        prop('concrete_road_barrier_02','concrete',15*k,0,z,2.42,.92,.67);
        prop('barrel_03','steel',15.4*k,0,z+k*.85,.62,.94,.62);
      }
      prop('flood_lights','steel',k*15.5,0,0,2.5,1.5,1.5);
    }
  } else if (id === 'lake' || id === 'ocean') {
    const harbour = id === 'ocean';
    const level = h * .7, bank = w / 2 - 10, deck = level + (harbour ? 1 : .45);
    // Crossed capillary ripples: perturb normals, not elevation, so the visible
    // interface agrees with the buoyancy plane even in a resized world.
    const water = new THREE.PlaneGeometry(width, depth, 180, 260);
    water.rotateX(-Math.PI / 2);
    const {position, normal} = water.attributes;
    const colors = new Float32Array(position.count * 3);
    const deep = new THREE.Color(harbour ? 0x12608a : 0x226d6c);
    const shallow = new THREE.Color(harbour ? 0x49b9c0 : 0x8fceac);
    const tint = new THREE.Color();
    for (let i = 0; i < position.count; i++) {
      const x = position.getX(i) / scale.x, z = position.getZ(i) / scale.z;
      const swell = Math.sin(.73 * x + 1.52 * z + Math.sin(x));
      const ripple = Math.cos(3.4 * z - .69 * x + Math.cos(z * .27));
      normal.setXYZ(i, .09 * ripple + .04 * swell, 1, .13 * swell - .085 * ripple);
      const edge = THREE.MathUtils.smoothstep(Math.abs(x), bank - 10, bank);
      tint.copy(deep).lerp(shallow, edge).multiplyScalar(1 + .09 * swell + .06 * ripple).toArray(colors, i * 3);
    }
    water.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    water.normalizeNormals();
    const surface = new THREE.Mesh(water, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: .17, transparent: true, opacity: .43,
      depthWrite: false, side: THREE.DoubleSide,
    }));
    surface.name = 'Water surface';
    surface.position.y = height * .7;
    group.add(surface);

    for (const k of sides) {
      // Open centre channel between the quays or wooded banks.
      solid(harbour ? 'concrete' : 'rock', k * (bank + 5), 0, 0, 10, deck, d, harbour ? concrete : 0xb89d72);
      if (harbour) {
        for (let z = -90; z <= 90; z += 15) {
          solid('plastic', k * (bank - .24), level - 1, z, .48, 1.85, 1.2, ink);
          solid('steel', k * (bank + 1), deck, z, .55, .68, .55, amber);
          const count = 1 + Math.abs(z / 15) % 2;
          for (let j = 0; j < count; j++) {
            const x = k * (bank + 6), y = deck + j * 2.5;
            solid('steel', x, y, z, 2.5, 2.5, 11, j ? red : z % 30 ? teal : 0xd78835);
            for (let t = -5; t <= 5; t++) part(x - k * 1.25, y + .1, z + t, .08, 2.3, .12, steel, metals);
          }
        }
      } else {
        part(k * (bank + 6), deck - .02, 0, 8, .03, d, grass);
        for (let i = 0; i < 15; i++) {
          const z = i * 8 - 56;
          tree(k * (bank + 4 + i % 4), z, 1 + .14 * (i % 3), deck);
          if (Math.abs(z - k * 16) > 4) {
            const reach = 1 + (i * 7) % 5;
            solid('rock', k * (bank - reach / 2), 0, z, reach, level - (i % 4) * .4 + .23, 7.9, 0x787d69);
            for (let j = 0; j < 7; j++) part(k * (bank - .5), level - 1.1, z + j * .2, .08, 1.6 + .3 * Math.sin(j), .08, green);
          }
        }
      }
      // Piled finger pier, with open space below the deck for underwater navigation.
      const z = k * 16, span = harbour ? 30 : 16;
      solid(harbour ? 'concrete' : 'wood', k * (bank - span / 2), deck - .32, z, span, .32, 4, harbour ? concrete : wood);
      for (let t = .5; t < span; t++) {
        part(k * (bank - t), deck, z, .035, .012, 4, harbour ? steel : oak);
        if (t % 5 !== .5) continue;
        for (const side of sides) {
          const x = k * (bank - t), pz = z + side * 1.78;
          solid(harbour ? 'steel' : 'wood', x, 0, pz, .48, deck + .42, .48, harbour ? steel : oak);
          part(x, deck + .31, pz, .5, .09, .5, white);
        }
      }
      for (let i = 0; i < 7; i++) {
        const x = k * (8 + (i * 7) % 16), z = (i - 3) * d * .125 + k * 4;
        solid('rock', x, 0, z, 3 + i % 3, 1.2 + i % 4, 4, i % 2 ? 0x595f59 : 0x71796e);
        solid('rock', x + .7, 0, z + 2.7, 2, .85, 1.4, 0x899080);
      }
      // Moored channel markers and submerged anchor blocks.
      solid('concrete', k * 6, 0, -14, 1.6, .7, 1.6, concrete);
      part(k * 6, .7, -14, .055, level - 1.15, .055, ink);
      prop('ocean_buoy','steel',k*6,level-.58,-14,1.24,2.16,1.24);
      prop('lifebuoy','plastic',k*(bank-span+2),deck+.02,k*16,.74,.13,.74);
    }
    if (harbour) {
      // A flooded gantry with a clear central swim-through.
      for (const k of sides) solid('steel', 4 * k, 0, -36, 1, 6, 2, 0x98583c);
      solid('steel', 0, 6, -36, 9, 1, 2, 0xb3724c);
    } else {
      solid('wood', 0, 0, -24, 7, .72, .81, oak);
      solid('wood', -2, .72, -24, .55, 2.3, .6, oak);
    }
  } else {
    const runway = id === 'runway';
    const lane = runway ? 36 : 12, length = runway ? 1500 : 180;


    for (let z = 0; z < length / 2 - 25; z += runway ? 40 : 10) {
      for (const k of z ? sides : [1]) paint(0, z * k, runway ? .65 : .25, runway ? 22 : 5, white, .009);
    }
    for (const k of sides) {
      paint(k * (lane / 2 - .4), 0, .32, length, white, .009);
      for (let z = -length / 2; z <= length / 2; z += runway ? 30 : 18) {
        const x = k * (lane / 2 + 1);
        solid('steel', x, 0, z, .25, .38, .25, ink);
        part(x, .38, z, .28, .16, .28, 0xffec90, lamps);
      }
      if (runway) {
        for (let i = -5; i <= 5; i++) paint(i * 2.8, k * 733, 1.7, 24, white, .009);
        for (const a of sides) paint(a * 9, k * 560, 5, 40, white, .009);
      } else {
        for (let i = -5; i <= 5; i++) tree(k * (64 + i % 3), i * 19, 4 + i % 2);
        for (let i = -2; i <= 2; i++) bench(k * 16, i * 5, 3);
      }
      // Hangars and a striped wind indicator stay well outside the flying lane.
      const x = k * 43;
      solid('steel', x, 0, 32, 18, 7, 30, silver);
      solid('steel', x, 7, 32, 19, .6, 31, teal);
      for (const z of [25, 39]) part(x - k * 9, 0, z, .15, 5.6, 11, ink);
      solid('steel', x, 0, -26, .25, 8, .25, steel);
      for (let j = 0; j < 6; j++) {
        const a = 1 - j * .12;
        solid('fabric', x + k * (.35 + j * .7), 7.9 - a / 2, -26, .7, a, a, j % 2 ? white : red);
      }
    }
  }

  // Batch by shape and shading, not colour, even for the warehouse stock and lane lights.
  function add(batch: Batch, geometry: THREE.BufferGeometry, lit = true) {
    const material = lit ? new THREE.MeshStandardMaterial(batch === metals
      ? {roughness: .35, metalness: .65} : {roughness: .84, metalness: 0}) : new THREE.MeshBasicMaterial();
    const mesh = new THREE.InstancedMesh(geometry, material, batch.length);
    const tint = new THREE.Color();
    batch.forEach(([matrix, color], i) => {
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, tint.setHex(color));
    });
    mesh.receiveShadow = lit;
    if (batch===blocks || batch===metals) mesh.name='Scenery solids';
    group.add(mesh);
  }
  add(blocks, new THREE.BoxGeometry());
  if (metals.length) add(metals, new THREE.BoxGeometry());
  if (panels.length) add(panels, new THREE.PlaneGeometry());
  if (lamps.length) add(lamps, new THREE.BoxGeometry(), false);
  if (trees.length) forest(detail,trees);
  finishScene(id,group,indoor);
  assets.load();
  return {group, boxes, materials, sky, indoor,park,loose,crane};
}
