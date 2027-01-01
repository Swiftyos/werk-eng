export type TryRequest = {model?:string;task?:string;environment?:string;profile?:string};
const motion:[RegExp,string][]=[
  [/\b(fit|clearance|placement|footprint)\b/,'fit'],
  [/\b(sub|submersible|submarine|rov|auv|underwater|uuv)\b/,'sub'],
  [/\b(boat|ship|vessel|usv|sailboat|kayak|catamaran|yacht)\b/,'boat'],
  [/\b(helicopter|heli|rotorcraft)\b/,'helicopter'],
  [/\b(fixed wing|aircraft|plane|airplane|aeroplane|horizontal take ?off|runway)\b/,'plane'],
  [/\b(vtol|uav|drone|quadcopter|quadrotor|multirotor|hexacopter|octocopter|fpv|vertical take ?off)\b/,'uav'],
  [/\b(quadruped|robot dog|robotic dog|four legged)\b/,'quadruped'],
  [/\b(humanoid|biped|bipedal)\b/,'humanoid'],
  [/\b((robotic|robot) arm|manipulator|gripper|scara|cobot)\b/,'arm'],
];
const location:[RegExp,string][]=[
  [/\b(mine|mining|underground|tunnel|subt|subterranean|gazebo mapping)\b/,'mine'],
  [/\b(salt ?water|sea|ocean|marine|harbou?r|offshore)\b/,'ocean'],
  [/\b(lake|fresh ?water|pond|river)\b/,'lake'],
  [/\b(home|house|living room|kitchen|apartment|domestic)\b/,'home'],
  [/\b(garage|vehicle|car|automotive)\b/,'garage'],
  [/\b(workshop|bench|workbench|cnc|printer|pcb|electronics)\b/,'workshop'],
  [/\b(runway|horizontal take ?off)\b/,'runway'],
  [/\b(inspect|inspection|survey)\b/,'inspection'],
  [/\b(warehouse|factory|industrial|logistics)\b/,'industrial'],
  [/\b(field|hobby|recreational|vertical take ?off)\b/,'field'],
  [/\b(outside|outdoors?|park|garden)\b/,'outside'],
];
function match(rules:[RegExp,string][],input='') {
  const words=input.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase().replace(/[^a-z0-9]+/g,' ');
  return rules.find(([re])=>re.test(words))?.[1];
}
export function recommend(req:TryRequest,rotors:number,span:number) {
  const task=match(motion,req.task);
  let profile=motion.some(([,key])=>key===req.profile)||req.profile==='device'?req.profile!:
    task||match(motion,req.model)||(rotors?'uav':'device');
  const explicit=location.some(([,key])=>key===req.environment)?req.environment:undefined;
  const marine=profile==='sub'||profile==='boat';
  const preferred=explicit||match(location,req.task)||match(location,req.model);
  let world=preferred || (marine?'lake':profile==='plane'?'runway':profile==='uav'||profile==='helicopter'?'field':
    profile==='quadruped'?'outside':profile==='humanoid'||span>5?'industrial':profile==='fit'?'garage':'workshop');
  if (world==='lake'||world==='ocean') {
    if (!marine) profile='boat';
  } else if (marine) {
    if (explicit) profile='fit'; else world='lake';
  }
  if (world==='runway' && profile==='uav' && !req.profile) profile='plane';
  if (world==='inspection' && profile==='device' && !explicit && !req.profile) world='industrial';
  return {world,profile};
}
