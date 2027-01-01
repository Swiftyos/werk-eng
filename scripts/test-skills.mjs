import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {registerEngineeringSkills} from '../dist/engineering-skills.js';

test('3D Build exposes its engineering router, specialists and support files', async () => {
  let load, prompt;
  registerEngineeringSkills({
    folderPath: fileURLToPath(new URL('../', import.meta.url)),
    rpc: {handle: (method, fn) => { assert.equal(method, 'skills.load'); load = async input => fn(input); }},
    extendThreadPrompt: fn => { prompt = fn(); },
  });
  assert.match(prompt, /engineering-start/);
  assert.ok(prompt.includes('skills.load'));
  const {skills} = await load({});
  assert.deepEqual(skills.filter(name => /^(engineering|robot)-/.test(name)), [
    'engineering-render', 'engineering-start', 'engineering-video', 'engineering-web-gif',
  ]);
  for (const name of skills) {
    const {content, resources} = await load({name});
    assert.ok(content.includes(`name: ${name}\n`), name);
    for (const file of resources) assert.ok((await load({name, file})).content.length);
  }
  const router = await load({name: 'engineering-start'});
  for (const [, name] of router.content.matchAll(/`([a-z][a-z-]+)`/g)) {
    if (!['init', 'check'].includes(name)) assert.ok(skills.includes(name), name);
  }
  await assert.rejects(load({name: 'engineering-start', file: '../../../mod.json'}));
  await assert.rejects(load({name: '../other'}));
});
