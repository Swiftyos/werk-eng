import {open} from 'node:fs/promises';
import {constants} from 'node:fs';
import type {ModelPart} from '../../src/ui/build-plan.d.ts';
import {compileGuide} from './index.js';

// Never accept a path from the iframe. Resolve the sidecar from a prepared model.
export async function loadGuide(modelPath: string, parts: ModelPart[]) {
  const file = await open(`${modelPath}.build.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
  if (!file) return compileGuide(parts);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 2 ** 20) throw new Error('Expected a .build.json file up to 1 MiB.');
    return compileGuide(parts, JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
}
