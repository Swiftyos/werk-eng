import assert from 'node:assert/strict';
import test from 'node:test';
import {recommend} from '../../src/ui/try-choice.ts';

for (const [model,task,world,profile] of [
  ['Kestrel_VTOL','','field','uav'],['Kestrel_VTOL','inspect an industrial site','inspection','uav'],
  ['Kestrel_VTOL','horizontal takeoff','runway','plane'],['drone','mine inspection','mine','uav'],
  ['quadrotor','check fit in my garage','garage','fit'],['roboticArm','','workshop','arm'],
  ['robot dog','','outside','quadruped'],['ROV','offshore pipeline inspection','ocean','sub'],
  ['boat','freshwater','lake','boat'],['humanoid','walk in house','home','humanoid'],
  ['airplane','','runway','plane'],['board','','workshop','device']
]) test(`${model} ${task} → ${world}`,()=>assert.deepEqual(recommend({model,task},0,1),{world,profile}));

test('agent override, invalid keys and geometry fallback',()=>{
  assert.deepEqual(recommend({model:'drone',environment:'industrial',profile:'fit'},4,2),{world:'industrial',profile:'fit'});
  assert.deepEqual(recommend({environment:'constructor',profile:'oops'},5,2),{world:'field',profile:'uav'});
  assert.equal(recommend({environment:'inspection'},0,1).world,'inspection');
  assert.equal(recommend({},0,7).world,'industrial');
});
