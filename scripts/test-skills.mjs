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
  assert.ok(skills.length >= 50);
  for (const name of skills) {
    const {content, resources} = await load({name});
    assert.ok(content.includes(`name: ${name}\n`), name);
    for (const file of resources) assert.ok((await load({name, file})).content.length);
  }
  for (const name of ['robot-process', 'engineering-process']) {
    assert.ok((await load({name})).resources.includes('templates/progress.csv'));
  }
  await assert.rejects(load({name: 'engineering-start', file: '../../../mod.json'}));
  await assert.rejects(load({name: '../other'}));
});
