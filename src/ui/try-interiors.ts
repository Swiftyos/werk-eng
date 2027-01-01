import {mineLining} from './try-props.ts';
import * as THREE from 'three';
import {indoorLight} from './try-indoor-light.ts';

const ink = 0x252d33, rubber = 0x191d20, steel = 0x677785, chrome = 0xc1cbd0;
const cream = 0xf6edda, orange = 0xf5a624, red = 0xc33d2c, brass = 0xc28b4e;
const sides = [-1, 1], pi = Math.PI;
type Point = [number, number, number];
type Shape = 'timber' | 'pegboard' | 'box' | 'pipe' | 'shade' | 'ball' | 'stone' | 'cloth' | 'alloy' | 'ring' | 'light';

// Decorative layers only: keep the travel lanes and openings in try-world clear.
// All primitive coordinates are centres, in the unscaled room's local metres.
export function interiors(id: string, group: THREE.Group): void {
  let seed = 439;
  const {foot,shade,glow,finish} = indoorLight(group);
  const random = () => (seed = Math.imul(1664525,seed)+1013904223 >>> 0)/4294967296;
  const batches = new Map<Shape, [THREE.Matrix4, number][]>();
  function put(shape: Shape, p: Point, size: Point, color: number, rotation = new THREE.Quaternion()) {
    if (!batches.has(shape)) batches.set(shape, []);
    batches.get(shape)!.push([new THREE.Matrix4().compose(new THREE.Vector3(...p), rotation, new THREE.Vector3(...size)), color]);
  }
  function box(x: number, y: number, z: number, a: number, b: number, c: number, color: number, tilt = 0) {
    put('box', [x,y,z], [a,b,c], color, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0,0,1), tilt));
  }
  const up = new THREE.Vector3(0,1,0);
  function pipe(a: Point, b: Point, r: number, color: number) {
    const delta = new THREE.Vector3(...b).sub(new THREE.Vector3(...a));
    put('pipe', [(a[0]+b[0])/2, (a[1]+b[1])/2, (a[2]+b[2])/2], [r,delta.length(),r], color,
      new THREE.Quaternion().setFromUnitVectors(up, delta.normalize()));
  }
  function ring(p: Point, r: number, color: number, axis: 'x' | 'y' | 'z') {
    put('ring', p, [r,r,r], color, new THREE.Quaternion().setFromEuler(new THREE.Euler(axis === 'y' ? pi/2 : 0, axis === 'x' ? pi/2 : 0, 0)));
  }

  // Reuse the same atlas tile for repeated labels, and submit all decals in one draw.
  const tiles = new Map<string, number>(), positions: number[] = [], uv: number[] = [];
  let ctx: CanvasRenderingContext2D | null = null;
  function sign(x: number, y: number, z: number, width: number, heading: string, caption: string, bg = '#20394a', yaw = 0) {
    if (typeof document === 'undefined') return;
    if (!ctx) {
      const canvas = document.createElement('canvas');
      canvas.width = 1024; canvas.height = 1024;
      ctx = canvas.getContext('2d');
      if (!ctx) return;
    }
    const key = `${heading}/${caption}/${bg}`;
    const n = tiles.get(key) ?? tiles.size;
    const u = n % 4 * 256, v = Math.floor(n / 4) * 128;
    if (!tiles.has(key)) {
      tiles.set(key, n);
      ctx.save(); ctx.translate(u, v);
      ctx.fillStyle = bg; ctx.fillRect(0,0,256,128);
      ctx.strokeStyle = ctx.fillStyle = '#fffdf2'; ctx.lineWidth = 3; ctx.strokeRect(9,9,238,110);
      ctx.font = '900 53px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(heading,128,67,208);
      ctx.font = 'bold 25px sans-serif'; ctx.fillText(caption,128,102,210);
      ctx.restore();
    }
    for (const [a,b] of [[-1,-1],[1,-1],[1,1],[-1,-1],[1,1],[-1,1]]) {
      positions.push(x + a*width*.5*Math.cos(yaw), y + b*width*.25, z - a*width*.5*Math.sin(yaw));
      uv.push((u+128+a*125)/1024, 1-(v+64-b*61)/1024);
    }
  }

  if (id === 'garage' || id === 'workshop') {
    const small = id === 'garage', end = small ? -5 : -8, halfDoor = small ? 2.3 : 3;
    const top = small ? 3.25 : 4.8;
    const width = small ? 7 : 12;
    for (const k of sides) {
      shade(0,0,k*end,width,.06,.44);
      shade(k*width/2,0,0,.06,-2*end,.44);
    }
    sign(0,1.29,end+.076,1.14,small ? 'BAY 01' : 'FAB 02','KEEP CLEAR','#ab3826');
    pipe([-halfDoor-.2,2.87,end+.14],[halfDoor+.2,2.87,end+.14],.065,steel);
    for (const k of sides) {
      const x = k*(small ? 2.95 : 5.45), track = k*(halfDoor+.05);
      pipe([track,.03,end+.1],[track,2.88,end+.1],.037,chrome);
      pipe([track,2.87,end+.14],[track,2.87,end+2.9],.034,steel);
      pipe([track,2.87,end+2.85],[track,top,end+2.85],.024,steel);
      for (let i=0;i<8;i++) {
        const y = .17+i*.34;
        box(track-k*.12,y,end+.044,.16,.09,.031,steel);
        pipe([track-k*.15,y,end+.05],[track-k*.15,y,end+.078],.022,chrome);
      }
      for (let i=0;i<12;i++) ring([k*(.42+i*.074),2.87,end+.14],.083,ink,'x');
      // Pressed steel sectional door, insulated lites and riveted centre hinges.
      for (let j=0;j<8;j++) {
        const y = .16+j*.34;
        for (let n=0;n<2;n++) {
          const u = k*halfDoor*(.255+.455*n), w = halfDoor*.395;
          const glass = j===5;
          put('alloy',[u,y,end+.041],[w,.235,.017],glass ? ink : 0x98a2a8);
          box(u,y,end+.052,w-.05,.18,.011,glass ? 0x628495 : 0xbcc5c9);
          put('alloy',[u,y+.084,end+.061],[w-.05,.014,.01],glass ? 0xa2c7d4 : 0xd9dede);
        }
        const u = k*halfDoor*.485;
        put('alloy',[u,y+.169,end+.05],[.099,.154,.038],steel);
        pipe([u-.064,y+.169,end+.084],[u+.064,y+.169,end+.084],.023,chrome);
        for (const a of sides) pipe([u,y+.169+a*.047,end+.064],[u,y+.169+a*.047,end+.082],.013,ink);
      }
      // Wall-hung extinguisher with pressure gauge, lever and hose.
      if (k<0) {
        const u = -halfDoor-.63, z = end+.19;
        box(u,.99,end+.057,.23,.61,.1,ink);
        pipe([u,.59,z],[u,1.19,z],.114,red);
        put('ball',[u,1.18,z],[.114,.091,.114],red);
        pipe([u,1.24,z],[u,1.36,z],.036,brass);
        box(u+.077,1.34,z,.208,.023,.042,rubber);
        box(u+.077,1.38,z,.204,.017,.042,red,.19);
        pipe([u,1.3,z],[u,1.3,z+.083],.043,steel);
        pipe([u,1.3,z+.083],[u,1.3,z+.087],.035,cream);
        pipe([u,1.31,z],[u-.16,1.26,z],.018,rubber);
        pipe([u-.16,1.26,z],[u-.136,.86,z],.018,rubber);
        put('shade',[u-.136,.83,z],[.039,.114,.039],rubber);
        pipe([u,.86,z],[u,1.07,z],.115,cream);
        sign(u,.97,z+.116,.155,'ABC','POWDER','#aa281d');
        sign(u,1.74,end+.034,.42,'FIRE','EXTINGUISHER','#b32c22');
      }
      const line = x+k*.4;
      pipe([line,top,end],[line,top,-end],.06,red);
      for (let z=end+1;z<-end;z+=2) {
        pipe([line,top,z-.04],[line,top,z+.04],.084,steel);
        pipe([line,top,z],[line,top-.21,z],.022,brass);
        put('shade',[line,top-.22,z],[.064,.065,.064],brass);
        const lx = x-k*1.18;
        box(lx,top,z,.29,.08,1.55,steel);
        for (const a of sides) {
          pipe([lx,top+.04,z+a*.56],[lx,small ? 3.4 : 5,z+a*.56],.013,ink);
          box(lx,top-.032,z+a*.74,.265,.086,.048,ink);
        }
        for (const t of [-.46,0,.46]) glow(lx,top-.072,z+t,.52,0xffefc7,.19);
        glow(lx,.001,z,1.56,0xffe4bc,.055,1.85);
        for (const a of sides) put('light',[lx+a*.064,top-.047,z],[.084,.035,1.43],0xfff6dc);
      }
      for (const z of small ? [k*2.3] : [-5,0,5]) {
        foot(x,z,.81,2.42,.53);
        put('pegboard',[x+k*.365,1.492,z],[.009,.968,2.376],0x576068);
        for (const a of sides) box(x+k*.345,1.49,z+a*1.203,.046,1.02,.022,steel);
        foot(x,z+.77,.35,.46,.13,.98);
        shade(x,.98,z,.16,.44,.13);
        shade(x+k*.37,.98,z,.03,2.43,.16);
        // Folded task-light hood and the warm wash beneath the diffuser.
        box(x+k*.269,2.065,z,.247,.036,2.34,steel);
        for (const a of sides) box(x+k*.27,2.025,z+a*1.16,.24,.079,.032,ink);
        for (const t of [-.76,0,.76]) glow(x+k*.16,1.983,z+t,.51,0xffdaa0,.22);
        glow(x,.982,z,.48,0xffcf86,.18,1.26);
        // Open-ended spanners, sockets and rolled leads mounted on the tool backboard.
        for (let j=0;j<9;j++) {
          const t = z-.96+j*.24, y = 1.64+j%3*.1;
          ring([x+k*.34,y,t],.054,chrome,'x');
          pipe([x+k*.34,1.21,t],[x+k*.34,1.4,t],.051,j%2 ? orange : 0x369794);
        }
        for (let i=0;i<3;i++) ring([x+k*(.32-i*.027),1.67,z-1.1],.117,red,'x');
        // Vary the contents of each bench: sockets on a rail or a bench vise.
        if ((z<0)===(k<0)) {
          box(x,.994,z,.134,.028,.56,rubber);
          for (let i=0;i<7;i++) {
            const t = z-.23+i*.075, r = .019+i*.003, h = 1.05+i*.006;
            pipe([x,1,t],[x,h,t],r,chrome);
            pipe([x,h,t],[x,h+.002,t],r*.75,ink);
          }
        } else {
          pipe([x,.98,z],[x,1.035,z],.146,steel);
          box(x,1.086,z,.177,.124,.375,0x315671);
          for (const a of sides) {
            box(x,1.17,z+a*.112,.19,.126,.083,0x315671);
            put('alloy',[x,1.225,z+a*.112],[.2,.041,.087],chrome);
          }
          pipe([x,1.09,z-.24],[x,1.09,z-.18],.036,chrome);
          pipe([x-.136,1.09,z-.227],[x+.075,1.09,z-.227],.011,steel);
        }
        // Labelled aerosol cans with rolled rims, caps and nozzles.
        for (let i=0;i<4;i++) {
          const t = z-.96+i*.135, y = 1.15+i%3*.025;
          shade(x,.98,t,.068,.068,.062,.63);
          pipe([x,.98,t],[x,y,t],.051,[red,steel,orange,ink][i]);
          pipe([x,1.03,t],[x,1.078,t],.052,cream);
          put('shade',[x,y+.013,t],[.051,.026,.051],chrome);
          pipe([x,y+.025,t],[x,y+.044,t],.014,red);
        }
        sign(x-k*.41,.49,z-.82,.35,'TOOLS','METRIC','#20394a',-k*pi/2);
      }
      if (small) {
        const z = -k*3.4;
        foot(x,z,.85,1.2,.44);
        for (const a of sides) for (let j=0;j<7;j++) box(x-k*.432,1.64+j*.034,z+a*.28,.023,.017,.37,ink);
        sign(x-k*.44,1.36,z,.47,'PPE','EYE PROTECTION','#285588',-k*pi/2);
      } else for (const z of [-3,3]) {
        foot(k*2.8,z,1.3,1.6,.71);
        box(k*2.14,.52,z,.022,.275,.84,steel);
        for (let j=0;j<3;j++) {
          const t=z+(j-1)*.245;
          pipe([k*2.133,.52,t],[k*2.11,.52,t],.094,j===2 ? orange : ink);
          pipe([k*2.11,.52,t],[k*2.068,.52,t],.061,[0x318e65,cream,red][j]);
        }
        sign(k*2.8,.49,z+.807,.65,'PRESS',`P - 0${(k+1)+(z<0 ? 1 : 2)}`);
      }
    }
  } else if (id === 'home') {
    foot(0,-6.4,6.4,1,.49);
    foot(4.15,-6.3,1.16,1.28,.58);
    foot(4.6,.5,.68,3,.46);
    foot(-3.32,.6,1.14,3.65,.59,.016);
    for (const x of [-4,0,4]) foot(x,-2.8,x ? 2 : 2.8,.2,.41);
    for (const [x,z,y] of [[-1.62,.6,.018],[2.45,4.65,0]]) {
      shade(x,y,z,1.12,1.86,.56,.38);
      for (const a of sides) for (const b of sides) foot(x+a*.5,z+b*.86,.1,.1,.18,y);
    }
    foot(-1.63,1.11,.39,.295,.092,.49);
    // Brass gallery lamp over the framed print, anchored on the partition.
    for (const a of sides) pipe([a*.39,2.32,-2.72],[a*.39,2.32,-2.42],.017,brass);
    pipe([-.54,2.32,-2.42],[.54,2.32,-2.42],.054,brass);
    put('light',[0,2.266,-2.42],[.98,.014,.045],0xffe6ad);
    glow(0,2.24,-2.42,.57,0xffce83,.26);
    const gallery = new THREE.PointLight(0xffc586,.92,1.86);
    gallery.position.set(0,2.21,-2.33); group.add(gallery);
    for (const k of sides) {
      for (const a of sides) {
        box(k*2.2,2.31,-2.8+a*.098,1.8,.1,.06,cream);
        for (const b of sides) box(k*2.2+b*.85,1.13,-2.8+a*.098,.1,2.26,.06,cream);
      }
      for (let i=0;i<3;i++) {
        const x = 2.45, z = 4.65+(i-1)*.59;
        if (i === 1) continue;
        const u = x+.338*k;
        shade(u,.81,z,.19,.19,.134);
        shade(u-.18*k,.81,z+.14,.055,.055,.055);
        pipe([u,.81,z],[u,.823,z],.163,0xb58a5f);
        pipe([u,.823,z],[u,.841,z],.131,cream);
        ring([u,.84,z],.106,0x60827b,'y');
        pipe([u-.18*k,.81,z+.14],[u-.18*k,.94,z+.14],.043,0x96b6b8);
        pipe([u,.822,z-.17],[u+.113*k,.822,z-.17],.008,chrome);
        put('ball',[u-.027*k,.822,z-.17],[.034,.009,.019],chrome);
      }
      for (let z=-6;z<=6;z+=2) {
        if (z === -2 || (k === 1 && z === -6)) continue;
        pipe([k*4.91,2.94,z-.94],[k*4.91,2.94,z+.94],.021,brass);
        for (const a of sides) for (let j=0;j<4;j++) {
          const t = z+a*(.62+j*.085);
          pipe([k*(4.91-j%2*.036),1.75,t],[k*(4.91-j%2*.036),2.93,t],.057,j%2 ? cream : 0xe2d3bd);
        }
      }
    }
    // Kilim border and knotted fringe, following the existing rug edges.
    for (const k of sides) {
      box(-1,.014,.6+k*1.807,4.13,.003,.033,cream);
      box(-1+k*2.041,.014,.6,.033,.003,3.61,cream);
      for (let i=0;i<72;i++) {
        const x=-3.13+i*.06;
        box(x,.006,.6+k*1.99,.019,.006,.101+random()*.05,0xe1ccaa);
        if (i%2) put('box',[x,.016,.6+k*1.704],[.079,.003,.079],i%4===1 ? 0x704332 : 0xf2d2a4,
          new THREE.Quaternion().setFromAxisAngle(up,pi/4));
      }
    }
    // Recessed console doors and black glass inset inside the TV bezel.
    put('alloy',[4.536,1.16,.5],[.012,1.202,2.247],0x202830);
    put('light',[4.531,.54,1.513],[.009,.009,.016],0xff4b39);
    for (let i=0;i<4;i++) {
      const z = -.62+i*.747;
      put('timber',[4.25,.289,z],[.025,.399,.726],0xb27b51);
      for (let j=0;j<14;j++) box(4.231,.289,z-.325+j*.05,.018,.365,.019,0x74442e);
      pipe([4.208,.374,z-.086],[4.208,.374,z+.086],.009,brass);
      for (const a of sides) pipe([4.208,.374,z+a*.076],[4.24,.374,z+a*.076],.008,brass);
    }
    // Framed sunset on the central partition, layered hills cropped by the mat.
    box(0,1.54,-2.69,1.92,1.26,.068,0x654536);
    box(0,1.54,-2.651,1.86,1.2,.018,cream);
    box(0,1.54,-2.637,1.66,1,.014,0xe8b686);
    pipe([.29,1.71,-2.63],[.29,1.71,-2.617],.224,0xc45336);
    put('ball',[-.32,1.31,-2.614],[.502,.26,.016],0x467477);
    put('ball',[.22,1.26,-2.59],[.597,.211,.016],0x1f4648);
    box(0,1.159,-2.568,1.66,.236,.014,0x1f4648);
    // Potted greenery on both tables and on the kitchen counter.
    for (const [x,y,z] of [[-1.63,.49,.19],[2.45,.81,4.65],[-2.78,.99,-6.45]]) {
      shade(x,y,z,.11,.11,.115,.72);
      put('shade',[x,y+.1,z],[.127,.2,.127],0xb65a3e,new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1,0,0),pi));
      ring([x,y+.192,z],.122,0xd78b63,'y');
      for (let i=0;i<11;i++) {
        const a = i*2.4, r = .18-i*.014;
        const leaf = new THREE.Vector3(Math.sin(a)*r,.06+i*.014,Math.cos(a)*r);
        put('ball',[x+leaf.x*.74,y+.19+leaf.y*.74,z+leaf.z*.74],[.05,.158,.026],
          [0x325343,0x588461,0x879b51][i%3],new THREE.Quaternion().setFromUnitVectors(up,leaf.normalize()));
      }
    }
    for (let i=0;i<3;i++) {
      box(-1.63,.51+i*.044,1.11,.39,.044,.295,[ink,cream,0xb95f37][i]);
      box(-1.627,.51+i*.044,1.116,.386,.034,.29,0xe6dcca);
    }
    for (let j=-3;j<=3;j++) box(j*.88,.45,-5.898,.853,.842,.015,0xe2d8c3);
    // Staggered glazed splashback and inset shaker cabinet panels.
    for (let j=0;j<7;j++) {
      for (let i=-14;i<14;i++) {
        put('alloy',[(i+(j%2)*.5)*.222,1.052+j*.118,-6.969],[.217,.112,.027],
          [0xb4c8bf,0xc4d4c8,0xd7e0d1,0xa1b9b4][Math.floor(random()*4)]);
      }
    }
    for (let j=-3;j<=3;j++) for (const a of sides) {
      box(j*.88+a*.384,.451,-5.88,.079,.842,.026,cream);
      box(j*.88,.451+a*.376,-5.88,.689,.09,.026,cream);
    }
    box(0,1,-6.38,1,.02,.63,chrome);
    box(0,1.012,-6.38,.92,.01,.55,steel);
    pipe([0,.99,-6.79],[0,1.36,-6.79],.029,chrome);
    pipe([0,1.36,-6.79],[0,1.36,-6.44],.029,chrome);
    pipe([0,1.36,-6.44],[0,1.285,-6.44],.034,chrome);
    box(1.92,1.006,-6.31,1.2,.032,.78,rubber);
    for (const a of sides) for (const b of sides) ring([1.92+a*.28,1.025,-6.31+b*.187],.135,steel,'y');
    box(4.15,.7,-5.65,1.15,.024,.025,ink);
    pipe([3.73,.96,-5.61],[3.73,1.84,-5.61],.028,ink);
    for (const y of [.96,1.84]) pipe([3.73,y,-5.66],[3.73,y,-5.61],.026,ink);
    for (let j=-1;j<=1;j++) {
      const z = 4.65+j*.59;
      pipe([2.45,2.93,z],[2.45,3.2,z],.011,ink);
      put('shade',[2.45,2.82,z],[.212,.245,.212],brass);
      glow(2.45,2.68,z,.64,0xffce85,.46);
      glow(2.45,.812,z,.615,0xffdd93,.12,.55);
      put('light',[2.45,2.695,z],[.24,.013,.24],0xffe3ad);
    }
  } else if (id === 'industrial') {
    for (const k of sides) {
      for (const row of [5,12]) {
        const x = k*row;
        for (let z=-21;z<=21;z+=7) {
          foot(x,z,2.84,5.16,1.21);
          for (const a of sides) {
            const t = z+a*2.5;
            for (let i=0;i<4;i++) {
              const s = i%2 ? -1 : 1;
              pipe([x+s*1.32,i*2+.22,t],[x-s*1.32,i*2+1.96,t],.055,steel);
            }
            for (const b of sides) {
              const u = x+1.32*b;
              foot(u,t,.28,.28,.4);
              box(u,.49,t,.28,.98,.28,orange);
              for (const y of [.28,.68]) box(u,y,t,.29,.13,.29,ink);
            }
          }
          const code = (k<0 ? row===5 ? 'B' : 'A' : row===5 ? 'C' : 'D')+'0'+(4+z/7);
          box(x,7.26,z+2.62,2.32,1.16,.074,ink);
          sign(x,7.26,z+2.665,2.28,code,'PALLET BAY');
          for (let i=0;i<4;i++) for (const a of sides) if ((z+i+a)%5) {
            const y = i*2+.19, t = z+a*1.22;
            shade(x,y,t,2.14,2.14,.325,.63);
            // Banding, side planks and shipping stickers face both aisles.
            const tape = random()<.42 ? 0x335f55 : 0x4c4841;
            for (const b of sides) {
              const u=x+b*1.076;
              for (const h of [.37,.66,1.27]) box(u,y+h,t,.009,.013,2.1,0x754729);
              for (const c of sides) put('alloy',[u+b*.009,y+.86,t+c*.783],[.013,1.72,.047],tape);
              box(u+b*.009,y+.47,t+.365,.012,.246,.453,0xe9e2cc);
              box(u+b*.018,y+.51,t+.365,.009,.031,.374,ink);
              for (let j=0;j<7;j++) box(u+b*.018,y+.426,t+.224+j*.047,.009,.078,.008+random()*.024,ink);
            }
            for (const b of sides) put('alloy',[x,y+1.716,t+b*.783],[2.159,.012,.047],tape);
            sign(x-k*1.092,y+1.36,t,.64,'↑  ↑','THIS WAY UP','#78552e',-k*pi/2);
            for (const b of sides) put('timber',[x,y+.15,t+b*.8],[2.17,.145,.17],0xa76b43);
          }
        }
      }
      const duct = k*8.5;
      pipe([duct,11.23,-27],[duct,11.23,27],.48,chrome);
      pipe([k*3,10.53,-27],[k*3,10.53,27],.108,red);
      // Keep high bays between trusses; only two hero fixtures need dynamic
      // lighting on moving objects. The repeated fixtures share the spill pass.
      const highBay = new THREE.PointLight(0xffedd2,116,16);
      highBay.position.set(k*1.65,10.46,k*10); group.add(highBay);
      for (let z=-22;z<=22;z+=4) {
        ring([duct,11.23,z],.475,steel,'z');
        pipe([k*3,10.53,z],[k*3,10.1,z],.048,brass);
        put('shade',[k*3,10.08,z],[.135,.09,.135],brass);
        pipe([k*1.65,12,z],[k*1.65,11.21,z],.028,ink);
        put('shade',[k*1.65,11,z],[.49,.43,.49],steel);
        put('light',[k*1.65,10.78,z],[.57,.033,.57],0xfff8dc);
        glow(k*1.65,10.74,z,1.84,0xffe5b3,.54);
        glow(k*1.65,.002,z,3.45,0xffebcb,.119,4.53);
      }
      for (let z=-24;z<=24;z+=8) {
        box(k*8,11.86,z,16,.24,.22,ink);
        for (let i=0;i<8;i++) pipe([k*i*1.99,11.77-i%2*.82,z],[k*(i+1)*1.99,10.95+i%2*.82,z],.067,steel);
        box(k*8,10.95,z,16,.12,.16,ink);
      }
    }
    box(0,3,-26.92,6.6,6,.1,ink);
    for (let j=0;j<17;j++) box(0,.17+j*.34,-26.84,6.17,.311,.093,steel);
    sign(0,6.99,-26.84,3.18,'DOCK 04','DISPATCH','#116458');
  } else if (id === 'mine') {
    mineLining(group,random);
    // Crushed stone between sleepers and loose scree at the foot of the wall.
    const gravel = [0x817770,0x524d48,0x695848,0x383737,0x95887d];
    for (let i=0;i<4900;i++) {
      const edge = i<900, side = i%2 ? 1 : -1;
      const x = side*(edge ? 3.98+random()*1.35 : random()*1.63), z = (random()-.5)*(edge ? 55 : 55.76);
      if (!edge && (Math.abs(x-side*.69)<.09 || Math.abs(z-Math.floor(z)-.5)<.154)) continue;
      const r = edge ? .08+random()**2*.29 : .023+random()**2*.064;
      put('stone',[x,r*.09,z],[r,.62*r,r*(.64+random()*.64)],gravel[i%5],
        new THREE.Quaternion().setFromEuler(new THREE.Euler(random(),random()*pi,random())));
    }
    for (let z=-27.5;z<28;z++) {
      put('timber',[0,.012,z],[2.18,.024,.235],random()<.45 ? 0x684737 : 0x89593a);
      shade(0,0,z,2.18,.235,.125,.65);
    }
    for (const k of sides) {
      const x = k*3.8;
      shade(k*.69,0,0,.11,56,.128,.68);
      shade(k*4.36,0,0,.82,56,1.12,.72);
      for (const [y,r,color] of [[2.4,.125,0x9e5031],[2.79,.078,steel]]) {
        pipe([k*3.55,y,-28],[k*3.55,y,28],r,color);
      }
      for (let i=0;i<14;i++) {
        const z = -26+i*4;
        // Timber knee braces, bolted end plates and clamps.
        box(k*3.14,4.18,z,.19,1.51,.21,0x795035,k*pi/4);
        for (const a of sides) {
          box(k*3.8,1.12,z+a*.2,.35,.048,.019,ink);
          for (const y of [1.04,1.19]) pipe([x,y,z+a*.18],[x,y,z+a*.226],.039,steel);
        }
        box(x,.22,z,.392,.44,.43,ink);
        foot(x,z,.392,.43,.61);
        glow(k*3.438,3.76,z,.87,0xffac4c,.71);
        glow(k*2.95,.002,z,1.98,0xff9e41,.14,2.5);
        for (const y of [2.4,2.79]) pipe([k*3.55,y,z-.064],[k*3.55,y,z+.064],y===2.4 ? .153 : .104,chrome);
        box(x,4.63,z,.41,.72,.46,steel);
        for (const y of [4.42,4.82]) pipe([x,y,z-.25],[x,y,z+.25],.062,ink);
        for (const a of sides) box(k*3.58,3.76+a*.16,z,.231,.05,.4,ink);
        for (let j=-1;j<=1;j++) pipe([k*3.46,3.6,z+j*.121],[k*3.46,3.92,z+j*.121],.012,ink);
        if (i%3===1 && k===-1) sign(-2.3,4.91,z+.22,.8,'L − 2','STATION '+(i+1),'#9f4325');
        if (i===13) continue;
        const cable = (j: number): Point => [k*3.54,4.55-.34*Math.sin(j*pi/8),z+j*.5];
        for (let j=0;j<8;j++) pipe(cable(j),cable(j+1),.038,rubber);
      }
      box(k*.69,.044,0,.045,.069,56,0x86573c);
      put('alloy',[k*.69,.089,0],[.102,.032,56],chrome);
      // Rail-web fishplates with paired bolts, clear of the running heads.
      for (let z=-24;z<=24;z+=8) {
        box(k*.69,.044,z,.086,.047,.52,0x493d36);
        for (const a of sides) pipe([k*.638,.044,z+a*.142],[k*.742,.044,z+a*.142],.018,steel);
      }
      for (let z=-27.5;z<28;z++) {
        box(k*.69,.017,z,.32,.022,.185,ink);
        for (const a of sides) pipe([k*.69+a*.116,.026,z],[k*.69+a*.116,.066,z],.032,steel);
      }
    }
    box(0,2.58,-27.98,2.99,1.54,.036,ink);
    for (const k of sides) for (const a of sides) {
      pipe([k*1.389,2.58+a*.66,-27.96],[k*1.389,2.58+a*.66,-27.925],.037,chrome);
    }
    sign(0,2.58,-27.95,2.9,'DANGER','END OF TRACK','#af351e');
  }

  finish();
  const geometry = {
    timber: () => new THREE.BoxGeometry(), pegboard: () => new THREE.BoxGeometry(),
    box: () => new THREE.BoxGeometry(), light: () => new THREE.BoxGeometry(),
    pipe: () => new THREE.CylinderGeometry(1,1,1,12), shade: () => new THREE.CylinderGeometry(.42,1,1,20),
    ball: () => new THREE.SphereGeometry(1,16,10), stone: () => new THREE.IcosahedronGeometry(1),
    cloth: () => new THREE.SphereGeometry(1,20,14), alloy: () => new THREE.BoxGeometry(),
    ring: () => new THREE.TorusGeometry(1,.145,6,20),
  };
  for (const [shape, batch] of batches) {
    const metal = shape === 'alloy' || shape === 'pipe' || shape === 'ring' || shape === 'shade';
    const material = shape === 'light' ? new THREE.MeshBasicMaterial() :
      new THREE.MeshStandardMaterial({roughness: metal ? .4 : .81, metalness: metal ? .43 : 0});
    if (shape === 'pegboard' || shape === 'timber') {
      const perforated = shape === 'pegboard';
      const size = perforated ? 32 : 256;
      const pixels = new Uint8Array(size*size*4);
      for (let i=0;i<size*size;i++) {
        const u = i%size, v = Math.floor(i/size);
        const radius = Math.hypot(u-15.5,v-15.5);
        const fibre = v+1.8*Math.sin(u*.039+v*.061)+.63*Math.cos(u*.067-v*.17);
        const value = perforated ? (radius<3.5 ? 12 : radius<5 ? 155+5*v : 233+21*random()) :
          195+17*Math.cos(fibre*.39)+26*Math.sin(fibre*2.18)+30*(random()-.5);
        pixels.set([value,value,value,255],i*4);
      }
      const map = new THREE.DataTexture(pixels,size,size);
      map.wrapS = map.wrapT = THREE.RepeatWrapping;
      if (perforated) map.repeat.set(54,22);
      map.generateMipmaps = true; map.anisotropy = 4;
      map.magFilter = THREE.LinearFilter; map.minFilter = THREE.LinearMipmapLinearFilter;
      map.needsUpdate = true; material.map = map;
    }
    if (shape === 'box' || shape === 'pipe' || shape === 'alloy') {
      // Fine pitting with abrasion at panel edges and along cylinder rims.
      const pixels = new Uint8Array(64*64*4);
      for (let i=0;i<4096;i++) {
        const u=i%64, v=i>>6;
        const edge = Math.min(v,63-v,shape==='pipe' ? 32 : Math.min(u,63-u));
        const intensity = (id==='mine' ? .34 : .16)*random();
        const value = 255*(1-intensity*(edge<2 ? 1.75 : 1));
        pixels.set([value,value,value,255],i*4);
      }
      const grain = new THREE.DataTexture(pixels,64,64);
      grain.generateMipmaps = true; grain.magFilter = THREE.LinearFilter;
      grain.minFilter = THREE.LinearMipmapLinearFilter; grain.needsUpdate = true;
      material.map = grain;
      if (material instanceof THREE.MeshStandardMaterial) {
        // Reuse the height samples for a subtle stippled finish and panel lips.
        const normals = new Uint8Array(pixels.length);
        for (let i=0;i<4096;i++) {
          const slope = (step:number) => (pixels[4*((i-step)&4095)]-pixels[4*((i+step)&4095)])*.42;
          normals.set([128+slope(1),128+slope(64),255,255],i*4);
        }
        const normal = new THREE.DataTexture(normals,64,64);
        normal.generateMipmaps = true; normal.magFilter = THREE.LinearFilter;
        normal.minFilter = THREE.LinearMipmapLinearFilter; normal.needsUpdate = true;
        material.normalMap = normal; material.normalScale.setScalar(.48);
      }
    }
    if (material instanceof THREE.MeshStandardMaterial && shape === 'alloy') {
      material.roughness = .27; material.metalness = .67;
    }
    if (shape === 'cloth' && material instanceof THREE.MeshStandardMaterial) {
      // Alternating warp and weft; repeat around each cushion.
      const pixels = new Uint8Array(16*16*4);
      for (let i=0;i<256;i++) {
        const v = ((i>>1)^(i>>5))&1 ? 218 : 255;
        pixels.set([v,v,v,255],i*4);
      }
      const weave = new THREE.DataTexture(pixels,16,16);
      weave.wrapS = weave.wrapT = THREE.RepeatWrapping;
      weave.repeat.set(28,14); weave.generateMipmaps = true;
      weave.minFilter = THREE.LinearMipmapLinearFilter; weave.needsUpdate = true;
      material.map = weave; material.roughness = .96;
    }
    const mesh = new THREE.InstancedMesh(geometry[shape](), material, batch.length);
    const tint = new THREE.Color();
    batch.forEach(([matrix,color], i) => {
      mesh.setMatrixAt(i,matrix);
      mesh.setColorAt(i,tint.setHex(color));
    });
    mesh.name = 'Room detail · '+shape;
    mesh.receiveShadow = shape !== 'light';
    group.add(mesh);
  }
  if (ctx) {
    const map = new THREE.CanvasTexture((ctx as CanvasRenderingContext2D).canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    const decals = new THREE.BufferGeometry();
    decals.setAttribute('position', new THREE.Float32BufferAttribute(positions,3));
    decals.setAttribute('uv', new THREE.Float32BufferAttribute(uv,2));
    const mesh = new THREE.Mesh(decals,new THREE.MeshBasicMaterial({map}));
    mesh.name = 'Room signage';
    group.add(mesh);
  }
}
