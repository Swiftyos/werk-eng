import * as T from 'three';
import {RoomEnvironment} from 'three/examples/jsm/environments/RoomEnvironment.js';
import {OrbitControls} from 'three/examples/jsm/controls/OrbitControls.js';
import type {CadViewport} from '../../vendor/viewport/viewport.js';
import {initial,step,imu} from './try-motion.ts';
import {sizes,createWorld} from './try-world.ts';
import {sense} from './try-sensors.ts';
import {trace} from './try-trace.ts';
import {recommend,type TryRequest} from './try-choice.ts';
import {physics,grip} from './try-physics.ts';
import {flight,flightState} from './try-flight.ts';
import {cargoControls} from './try-cargo.ts';
import {contactShading} from './try-shading.ts';
import {updateWater,waterMirror} from './try-water.ts';
import {survey} from './try-survey.ts';
import {panel} from './try-panel.ts';
import {landscape} from '../../vendor/aura/landscape.js';
import {prepareModel} from './try-model.ts';

function dispose(group:T.Object3D) {
  group.traverse(node=>{
    if (node instanceof T.InstancedMesh) node.dispose();
    if (node instanceof T.Mesh || node instanceof T.Line) {
      node.geometry.dispose();
      for (const mat of [node.material].flat()) {mat.map?.dispose();mat.normalMap?.dispose();mat.roughnessMap?.dispose();mat.metalnessMap?.dispose();mat.aoMap?.dispose();mat.dispose();}
    }
  });
  group.removeFromParent();
}

function driveControls(stage:HTMLElement,signal:AbortSignal) {
  const buttons=new Map<string,HTMLButtonElement>();
  const keys=new Set<string>();
  // A keyboard key and multiple pointers can hold the same control independently.
  const held=new Map<string|number,string>();
  function sync() {
    keys.clear();
    for (const key of held.values()) keys.add(key);
    for (const [key,btn] of buttons) btn.classList.toggle('is-active',keys.has(key));
  }
  function clear() {held.clear();sync();}
  function release(id:string|number) {if (held.delete(id)) sync();}
  stage.querySelectorAll<HTMLButtonElement>('[data-drive]').forEach(btn=>{
    const key=btn.dataset.drive!;
    buttons.set(key,btn);
    btn.onpointerdown=e=>{
      btn.setPointerCapture(e.pointerId);
      held.set(e.pointerId,key);sync();
    };
    btn.onpointerup=btn.onpointercancel=btn.onlostpointercapture=e=>release(e.pointerId);
  });
  window.addEventListener('keydown',e=>{
    if (e.ctrlKey||e.metaKey||e.altKey||e.target instanceof HTMLInputElement||e.target instanceof HTMLSelectElement||
        e.target instanceof HTMLTextAreaElement||(e.target instanceof HTMLElement && e.target.isContentEditable)) return;
    const key=e.key.toLowerCase();
    if (!buttons.has(key)) return;
    e.preventDefault();e.stopPropagation();
    if (!held.has(key)) {held.set(key,key);sync();}
  },{signal,capture:true});
  window.addEventListener('keyup',e=>release(e.key.toLowerCase()),{signal,capture:true});
  window.addEventListener('blur',clear,{signal});
  return {keys,clear};
}

export function openTry(host:HTMLElement, viewport:CadViewport, request:TryRequest={}) {
  const ui = panel(host);
  const route=survey(host.querySelector<HTMLCanvasElement>('#try-map')!,ui.get('score'));
  const {get,num,set,props,temps,stage} = ui;
  const {body,envelope,size,reset:resetModel,motors,joints} = prepareModel(viewport,ui);
  const renderer = new T.WebGLRenderer({antialias:true});
  const shading=contactShading(renderer);
  const reflection=waterMirror(renderer);
  renderer.toneMapping=T.ACESFilmicToneMapping;
  renderer.toneMappingExposure=.83;
  renderer.setPixelRatio(Math.min(2,devicePixelRatio));
  stage.prepend(renderer.domElement);
  host.classList.add('try-mode');
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(55,1,.001,6000);
  // Keep controls, pose, sensors and collision bounds in metres, Y up.
  // Only the render camera and the stage rotate into Aura's Z-up frame.
  const space=new T.Group(), eye=new T.PerspectiveCamera();
  scene.add(space);
  const upright=new T.Quaternion().setFromAxisAngle(new T.Vector3(1,0,0),Math.PI/2);
  let meadow:ReturnType<typeof landscape>|undefined;
  const panorama=new T.TextureLoader().load(new URL('../../vendor/try-maps/sky.jpg',import.meta.url).href);
  panorama.mapping=T.EquirectangularReflectionMapping;panorama.colorSpace=T.SRGBColorSpace;
  const alps=new T.TextureLoader().load(new URL('../../vendor/try-maps/alps.jpg',import.meta.url).href);
  alps.mapping=T.EquirectangularReflectionMapping; alps.colorSpace=T.SRGBColorSpace;
  const studio=new RoomEnvironment();
  const pmrem=new T.PMREMGenerator(renderer);
  const lightMap=pmrem.fromScene(studio);
  scene.environment=lightMap.texture;
  studio.dispose(); pmrem.dispose();
  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFSoftShadowMap;
  body.traverse(node=>{if(node instanceof T.Mesh) node.castShadow=true;});
  const controls = new OrbitControls(camera,renderer.domElement);
  controls.enablePan=false;
  const sun = new T.DirectionalLight(0xfff3df,2), fill = new T.HemisphereLight(0xe3f1ff,0xaaa197,1.6);
  sun.castShadow=true;
  sun.shadow.mapSize.set(2048,2048);
  sun.shadow.normalBias=.004;
  sun.shadow.bias=-.0004;
  space.add(sun.target);
  const line = new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(),new T.Vector3()]),new T.LineBasicMaterial({color:0x02e9d3}));
  line.frustumCulled=false;
  const box = new T.Box3(), bounds = new T.Box3(), outline = new T.Box3Helper(box,0xffa135);
  const headlamp=new T.SpotLight(0xeaf4ff,0,24,.88,.72);
  space.add(body,sun,fill,line,outline,headlamp,headlamp.target);
  const resize = new ResizeObserver(()=>{
    const w=stage.clientWidth,h=stage.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w,h,false); camera.aspect=w/h; camera.updateProjectionMatrix();
  });
  resize.observe(stage);
  let world:ReturnType<typeof createWorld>, level=0, draft=0, p=initial();
  let inertial=imu(p,p,0), running=true, contact=false, gap=0, time=0;
  const events=new AbortController();
  const {keys,clear:clearKeys}=driveControls(stage,events.signal);
  const profile=()=>get('profile').value, env=()=>get('world').value;
  const marine=()=>['boat','sub'].includes(profile());
  const wet=()=>['ocean','lake'].includes(env());
  const onboard=()=>get('view').value==='Onboard';
  const dt=1/120;
  const flying=()=>['plane','helicopter','uav'].includes(profile());
  const kestrel=motors.count===5 && /kestrel/i.test(request.model||'');
  const aero=flightState();
  let rigid:ReturnType<typeof physics>, cargo:ReturnType<typeof cargoControls>;
  let lastProfile='', quay=false;
  const total=()=>num('mass')+num('payload');
  function defaults(){
    const plane=profile()==='plane';
    const span=Math.max(.05,size.x);
    set('span',kestrel?2.894*num('scale'):span);
    set('area',kestrel?.791509*num('scale')**2:Math.max(.001,span*size.z*.3));
    set('thrust',plane?24:90);set('drag',plane?.052:.3);
    set('lag',kestrel?45:150);
    get('assumptions').textContent=(kestrel?'Kestrel wing geometry from CAD. ':'')+'Mass, propulsion and friction are assumptions. Enter measured values before comparing results.';
  }
  function place() {
    body.rotation.set(p.pitch,p.yaw,p.roll,'YXZ');
    body.position.set(p.x,p.y,p.z);
    body.updateMatrix();
    box.copy(envelope).applyMatrix4(body.matrix);
    if (box.min.y<0 && envelope.min.y>=-1e-7) {
      body.position.y-=box.min.y;
      box.translate(new T.Vector3(0,-box.min.y,0));
    }
    gap=Math.min(bounds.max.x-box.max.x,box.min.x-bounds.min.x,bounds.max.z-box.max.z,
      box.min.z-bounds.min.z,bounds.max.y-box.max.y);
    if (box.min.y<0) gap=box.min.y;
    for (const b of world.boxes) {
      const x=Math.max(b.min.x-box.max.x,box.min.x-b.max.x,0);
      const y=Math.max(b.min.y-box.max.y,box.min.y-b.max.y,0);
      const z=Math.max(b.min.z-box.max.z,box.min.z-b.max.z,0);
      gap=Math.min(gap,Math.sqrt(x*x+y*y+z*z));
    }
    return gap<=0;
  }
  function resetCamera() {
    quay=false;
    camera.clearViewOffset();
    box.getCenter(controls.target);
    const overview=get('view').value==='Overview';
    const span=overview ? Math.max(bounds.max.x,bounds.max.z)*1.9 : Math.max(.25,size.length()*1.5);
    camera.position.copy(controls.target).addScaledVector(new T.Vector3(.49,overview?1.5:.46,.82),span);
    if (!overview) {
      const views:Record<string,number[]>={field:[.16,.52,1.56],outside:[.18,.37,1.15],home:[-.19,.41,.77],workshop:[.15,.4,.88],
        lake:[.45,.25,.97],ocean:[-.48,.23,1],runway:[.29,.26,1.04],mine:[.26,.19,.71],inspection:[.24,.17,1.02],industrial:[.31,.32,1]};
      if(views[env()]) camera.position.copy(controls.target).addScaledVector(new T.Vector3().fromArray(views[env()]),span);
    }
    controls.maxPolarAngle=Math.PI*.495;
    controls.enabled=!onboard(); controls.update();
  }
  function reset() {
    route.reset();
    resetModel(); clearKeys(); time=0;
    const radius=Math.max(env()==='ocean'?98:env()==='lake'?46:5,size.length()*2.6);
    Object.assign(sun.shadow.camera,{left:-radius,right:radius,bottom:-radius,top:radius,near:.01,far:radius*6});
    sun.shadow.camera.updateProjectionMatrix();
    p=initial(); inertial=imu(p,p,0);Object.assign(aero,flightState());
    if(lastProfile!==profile()){defaults();lastProfile=profile();}
    get('air').hidden=!flying();
    get('drive').closest('label')!.hidden=flying()||profile()==='fit';
    if (env()==='home') p.x=.91*num('width')/10;
    draft=size.y*num('draft')/100;
    if (marine()) p.y=Math.max(0,level-draft);
    contact=place(); resetCamera();
    get('help').textContent=profile()==='plane'?'Hold W + R to accelerate and take off. S brakes.':
      ['helicopter','uav'].includes(profile())?'Hold R to lift off. F descends.':
      profile()==='sub'?'F dives, R surfaces. Release to float up.':
      profile()==='boat'?'W/S for thrust, A/D to steer.':
      ['arm','device'].includes(profile())?'Position the base or open Move a part for manual hinges.':
      'W/S move, A/D turn, Q/E strafe.';
  }
  function build() {
    meadow?.dispose(); meadow=undefined;
    if (world) dispose(world.group);
    const w=num('width'),d=num('depth'),h=num('height');
    world=createWorld(env(),w,d,h); space.add(world.group);
    const field=env()==='field'||env()==='outside';
    space.rotation.x=field?Math.PI/2:0;
    sun.color.setRGB(1,.92,.77);
    scene.environment=world.indoor?lightMap.texture:panorama;
    if (field) meadow=env()==='outside'?landscape(scene,eye,renderer,world.park,[w/64,d/88]):landscape(scene,eye,renderer);
    bounds.min.set(-w/2,0,-d/2); bounds.max.set(w/2,h,d/2);
    level=wet()? h*.7 : 0;
    get('survey').hidden=!['mine','inspection'].includes(env());
    get('legend').textContent=env()==='mine'?'White: 18 m scan. Teal: path. Known pose, not SLAM. Climb at junction 02 and follow cyan lights east to 03.':'Visit each numbered target at the indicated centre height. Teal marks visited targets. This does not certify clearance.';
    get('water').hidden=!wet();
    rigid=physics(bounds,level,env()==='ocean');
    cargo=cargoControls(ui,world,rigid,bounds,level,()=>box);
    get('crane').hidden=!world.crane;
    set('travel',60);set('drop',80);
    reset();
  }
  function changeWorld() {
    if (wet() && !marine()) get('profile').value='boat';
    if (!wet() && marine()) get('profile').value='fit';
    set('friction',grip[env()]);
    sizes[env()].forEach((n,i)=>set(['width','depth','height'][i],n));
    set('lux',env()==='mine'?40:wet()?1000:['home','garage','industrial','workshop'].includes(env())?400:10000);
    set('visibility',wet()?env()==='lake'?8:22:env()==='mine'?59:env()==='runway'?4200:500);
    build();
  }
  const choice=recommend(request,motors.count,Math.max(size.x,size.y,size.z));
  function suggested() {
    get('world').value=choice.world;
    get('profile').value=choice.profile;
    set('draft',choice.profile==='sub'?90:40);
    changeWorld();ui.sync();
  }
  get('auto').onclick=suggested;
  get('home').onclick=resetCamera;
  get('orbit').onclick=()=>{
    controls.autoRotate=!controls.autoRotate;
    get('orbit').setAttribute('aria-pressed',String(controls.autoRotate));
  };
  get('profile').onchange=()=>{
    set('draft',profile()==='sub'?90:40);
    const next=marine()&&!wet()?'lake':profile()==='plane'?'runway':
      ['helicopter','uav'].includes(profile()) && ((world.indoor&&env()!=='mine')||wet())?'inspection':
      wet()&&!marine()?'garage':null;
    if (next) {get('world').value=next; changeWorld();} else reset();
  };
  get('world').onchange=changeWorld;
  for (const id of ['width','depth','height','scale','draft','heading']) get(id).onchange=()=>{set(id,num(id));build();};
  get('view').onchange=resetCamera;
  get('reset').onclick=build;
  get('quay').onclick=()=>{
    get('view').value='Orbit';resetCamera();quay=true;
    camera.position.set(-2,level+8,37);controls.target.set(38,level+15,4);controls.update();
  };
  get('run').onclick=()=>{running=!running;clearKeys();get('run').textContent=running?'Pause':'Resume';};
  suggested();
  host.querySelectorAll('select').forEach(el=>el.addEventListener('change',()=>el.blur()));
  const axis=(a:string,b:string)=>Number(keys.has(a))-Number(keys.has(b));
  function tick() {
    const prev={...p},mass=total(),friction=num('friction');
    joints(dt);
    const input={forward:axis('w','s'),turn:axis('a','d'),side:axis('e','q'),lift:axis('r','f')};
    if(cargo.control(input,dt)) input.forward=input.turn=input.side=input.lift=0;
    if(flying()) {
      flight(p,aero,profile(),input,dt,num('wind'),{mass,friction,thrust:num('thrust'),area:num('area'),span:num('span'),
        drag:num('drag'),density:num('density'),lag:num('lag')*.001});
    } else {
      step(p,profile(),input,dt,num('wind'),Math.max(0,level-draft),num('current'));
      if(profile()!=='fit') {
        // Limit horizontal drive by available force and, on land, traction.
        const dv=Math.hypot(p.vx-prev.vx,p.vz-prev.vz);
        const gain=Math.min(1,dt*Math.min(num('drive')/mass,marine()?Infinity:friction*9.80665)/Math.max(1e-9,dv));
        p.vx=prev.vx+(p.vx-prev.vx)*gain;p.vz=prev.vz+(p.vz-prev.vz)*gain;
        p.x=prev.x+p.vx*dt;p.z=prev.z+p.vz*dt;
      }
    }
    place();
    contact=rigid.resolve(p,box,mass,friction,dt);
    if(flying()) aero.airspeed=Math.hypot(p.vx-num('wind'),p.vy,p.vz);
    cargo.sync();place();
    inertial=imu(prev,p,dt); time+=dt;
  }
  const fmt=(v:number,n=2)=>v.toFixed(n);
  const vec=(v:number[])=>v.map(x=>fmt(x,1)).join(' / ');
  const ray=new T.Ray();
  function readSensors() {
    const hit=trace(world,env(),bounds,level,ray,k=>props[k].rfLoss);
    const {range,key,depth}=hit;
    const readings=sense({...hit,range:key?range:0,surface:props[key]??props.concrete,ambient:num('ambient'),temperature:temps[key]??22,
      salt:env()==='ocean',visibility:num('visibility'),lux:num('lux'),mhz:num('mhz')});
    const end=ray.at(Math.min(range,50),new T.Vector3());
    const attr=line.geometry.attributes.position;
    attr.setXYZ(0,...ray.origin.toArray()); attr.setXYZ(1,...end.toArray()); attr.needsUpdate=true;
    get('fit').textContent=`${size.toArray().map(v=>fmt(v,3)).join(' × ')} m · ${gap<=0?'Overlap or boundary contact':fmt(gap,3)+' m gap (excl. floor)'}`;
    get('status').textContent=gap<=0?'Check fit':contact?'Contact':running?'Live':'Paused';
    get('pos').textContent=`${wet()?'Depth '+fmt(depth):'Height '+fmt(p.y)} m　Speed ${fmt(Math.hypot(p.vx,p.vy,p.vz),1)} m/s`;
    const weight=total()*9.80665;
    get('forces').textContent='Weight '+fmt(weight,1)+' N'+(flying()?' · thrust '+fmt(aero.thrust,1)+' N · airspeed '+fmt(aero.airspeed,1)+' m/s · '+(aero.stalled?'STALL':profile()!=='plane'&&num('thrust')<=weight?'Insufficient thrust to hover':'T/W '+fmt(num('thrust')/weight)):'');
    const rows=[['Target',key||'No return'],['Range',key?fmt(range)+' m':'—'],
      ['Thermal',key && readings.thermal!==null?fmt(readings.thermal,1)+' °C':'—'],
      ['Luminance',key?fmt(readings.luminance)+' cd/m²':'—'],
      [depth?'Sonar':'Echo',key?fmt(readings.echoMs)+' ms · '+fmt(readings.echoDb,1)+' dB':'—'],
      ['Sound speed',fmt(readings.speed,1)+' m/s'],['RF power',fmt(readings.rssi!,1)+' dBm'],
      ['Pressure',fmt(readings.pressureKpa)+' kPa'],['IMU · m/s²',vec(inertial.accel)],['Gyro · rad/s',vec(inertial.gyro)]];
    get('data').innerHTML=rows.map(([label,value])=>`<div>${label}<b>${value}</b></div>`).join('');
  }
  let frame=0,last=performance.now(),acc=0,nextRead=0;
  function animate(now:number) {
    if (running) {
      acc+=Math.max(0,Math.min(.1,(now-last)/1000));
      while (acc>=dt) {tick();acc-=dt;}
    } else place();
    motors.update(running?Math.max(0,Math.min(.1,(now-last)/1000)):0,profile(),Math.hypot(p.vx,p.vz),p.y,axis('r','f'),axis('w','s'));
    ui.sync();
    last=now;
    box.getCenter(ray.origin);
    const tilt=T.MathUtils.degToRad(num('angle'));
    ray.direction.set(0,Math.sin(tilt),-Math.cos(tilt)).applyQuaternion(body.quaternion);
    headlamp.intensity=env()==='mine'?120:0;
    headlamp.position.copy(ray.origin);headlamp.position.y+=.52;
    headlamp.target.position.copy(headlamp.position).addScaledVector(ray.direction,5);
    if (now>=nextRead) {
      readSensors();nextRead=now+100;
      if(!get('survey').hidden) route.update(env()==='mine',ray.origin,p.yaw,world.boxes,bounds);
    }
    outline.visible=!onboard() && (profile()==='fit'||gap<=0);
    body.visible=!onboard(); line.visible=body.visible && !host.classList.contains('try-fold');
    if (onboard()) {
      camera.position.copy(ray.origin);camera.quaternion.copy(body.quaternion);camera.rotateX(tilt);
    } else if(quay) controls.update();
    else {
      camera.position.add(ray.origin).sub(controls.target); controls.target.copy(ray.origin);controls.update();
    }
    sun.target.position.copy(quay?controls.target:ray.origin);
    sun.position.set(world.indoor ? -.48 : .42,world.indoor ? 1.45 : .66,.86).normalize().multiplyScalar(sun.shadow.camera.right*2.5).add(sun.target.position);
    const under=level>camera.position.y;
    const sky=under?0x155566:world.sky;
    scene.background=under || world.indoor ? new T.Color(sky) : meadow?alps:panorama;
    scene.backgroundRotation.set(meadow?Math.PI/2:0,meadow?Math.PI/2:0,0,'YXZ');
    const surface=world.group.getObjectByName('Water surface');
    if(surface instanceof T.Mesh) updateWater(surface,time,num('wind'),env()==='ocean',panorama,box.max.y>=level && box.min.y<=level?p:undefined);
    scene.backgroundIntensity=meadow ? .66 : .88;
    scene.fog=new T.FogExp2(sky,Math.sqrt(-Math.log(.02))/(wet()&&!under?600:num('visibility')));
    sun.intensity=Math.min(2.4,Math.sqrt(num('lux')/125)); fill.intensity=sun.intensity*(world.indoor ? .23 : .52);
    scene.environmentIntensity=sun.intensity*(world.indoor ? .15 : .35);
    eye.copy(camera);
    const orbit=get('view').value==='Orbit';
    if (!world.indoor && !meadow && orbit) eye.setViewOffset(1000,1000,0,-82,1000,1000);
    eye.near=Math.min(.05,Math.max(.001,size.length()*.012));
    if (env()==='mine') {fill.intensity=.45;scene.environmentIntensity=.18;}
    if (env()==='mine' && orbit) {
      eye.setViewOffset(1000,1000,0,-190,1000,1000);
      const sight=new T.Ray(ray.origin,eye.position.clone().sub(ray.origin).normalize());
      const hit=new T.Vector3();
      let distance=eye.position.distanceTo(ray.origin);
      for(const obstacle of world.boxes) if(sight.intersectBox(obstacle,hit)) distance=Math.min(distance,Math.max(.1,hit.distanceTo(ray.origin)-.48));
      sight.at(distance,eye.position);
    }
    if (env()==='workshop' && orbit) {
      // Lift the orbit over the press heads near the four diagonal sightlines.
      // Keep the control camera unchanged so the user's angle returns in the aisle.
      const dx=Math.abs(eye.position.x-ray.origin.x), dz=Math.abs(eye.position.z-ray.origin.z);
      const diagonal=Math.min(dx,dz)/Math.max(.001,dx,dz);
      const rise=T.MathUtils.smoothstep(diagonal,.24,.71);
      const clearance=Math.min(num('height')*.87,ray.origin.y+1.12*Math.hypot(dx,dz));
      eye.position.y+=rise*Math.max(0,clearance-eye.position.y);
      eye.lookAt(ray.origin);
    }
    if (meadow) {
      eye.position.applyQuaternion(upright); eye.quaternion.premultiply(upright);
      if (orbit) eye.setViewOffset(1000,1000,0,-145,1000,1000);
      scene.fog=null;
      sun.intensity=7.44214*Math.min(1,Math.sqrt(num('lux')/10000));
      fill.intensity=.38; scene.environmentIntensity=.6;
    }
    if (!host.classList.contains('try-fold') && stage.clientWidth>740 && !onboard()) {
      const top=eye.view?.enabled?eye.view.offsetY:0;
      eye.setViewOffset(1000,1000,168000/stage.clientWidth,top,1000,1000);
    }
    eye.aspect=camera.aspect;
    eye.updateProjectionMatrix();eye.updateMatrixWorld();
    meadow?.update(time,num('wind'));
    if (surface instanceof T.Mesh && !under) reflection.render(scene,eye,surface);
    if (meadow || wet()) renderer.render(scene,eye);
    else shading.render(scene,eye);
    frame=requestAnimationFrame(animate);
  }
  frame=requestAnimationFrame(animate);
  return ()=>{
    cancelAnimationFrame(frame);events.abort();resize.disconnect();controls.dispose();
    alps.dispose();panorama.dispose();ui.dispose();motors.dispose();meadow?.dispose();host.classList.remove('try-driving');
    dispose(world.group);dispose(line);dispose(outline);sun.shadow.dispose();shading.dispose();reflection.dispose();lightMap.dispose();renderer.dispose();renderer.forceContextLoss();
    host.classList.remove('try-mode','try-fold');
  };
}
