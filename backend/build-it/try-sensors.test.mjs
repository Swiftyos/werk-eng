import test from 'node:test';
import assert from 'node:assert/strict';
import {sense, surfaces} from '../../src/ui/try-sensors.ts';

const input = {
  surface:surfaces.wood, range:1, cosine:1, ambient:20, temperature:60,
  lux:100*Math.PI, depth:0, salt:false, visibility:Infinity,
  rfDistance:1, rfWater:0, rfLoss:0, mhz:2400,
};
const read = changes => sense({...input,...changes});
const near = (a,b,tolerance=1e-8) => assert.ok(Number.isFinite(a) && Math.abs(a-b)<tolerance, `${a} ≈ ${b}`);

test('thermal endpoints and visible direct radiance at the visibility limit', () => {
  near(read({surface:{...input.surface,emissivity:1}}).thermal,60);
  near(read({surface:{...input.surface,emissivity:0}}).thermal,20);
  assert.ok(read({surface:surfaces.steel}).thermal < read().thermal);
  near(read().luminance,35);
  near(read({visibility:1}).luminance,0.7);
  near(read({lux:0}).luminance,0);
});

test('air echo round trip and two-way spreading', () => {
  near(read().pressureKpa,101.325);
  near(read().speed,343.2,0.1);
  near(read({range:17.16}).echoMs,100,0.05);
  near(read({range:2}).echoDb-read().echoDb,-12.0412,0.001);
  near(read({cosine:0.5}).echoDb-read().echoDb,-3.0103,0.001);
});

test('10 m water column changes sound speed, acoustic coupling and absolute pressure', () => {
  const fresh = read({depth:10}), sea = read({depth:10,salt:true});
  assert.equal(sea.thermal,null);
  near(fresh.pressureKpa,199.3915);
  near(sea.pressureKpa,201.8431625);
  near(fresh.speed,1481.78);
  near(sea.speed,1521.68);
  assert.ok(fresh.echoDb < read().echoDb);
});

test('2.4 GHz free space, additional obstacles and submerged path are independent of target range', () => {
  near(read().rssi,-40.052,0.001);
  near(read({range:20,rfDistance:10,rfLoss:4}).rssi,-64.052,0.001);
  const fresh = read({rfWater:0.1}).rssi;
  assert.ok(fresh < read().rssi && read({rfWater:0.1,salt:true}).rssi < fresh);
  near(read({rfWater:0.2}).rssi-read().rssi,2*(fresh-read().rssi));
  assert.equal(read({mhz:0}).rssi,null);
});

test('zero path and grazing incidence give finite readings across presets', () => {
  for (const surface of Object.values(surfaces)) {
    const sample = read({surface,range:0,visibility:0,cosine:0,rfDistance:0});
    assert.ok(Object.values(sample).every(Number.isFinite));
    near(sample.rssi,0);
    near(sample.echoMs,0);
  }
});
