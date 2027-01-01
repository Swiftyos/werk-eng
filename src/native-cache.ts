import {createHash, randomUUID} from 'node:crypto';
import {linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, parse} from 'node:path';
import {engineVersion, runNative} from './native-engine.ts';
import type {NativeDocument} from './native-types.ts';

type Edit = NonNullable<Parameters<typeof runNative>[1]>;
type Built = {document: NativeDocument; buffer: Buffer};

function snapshot(file: string) {
  const stat = lstatSync(file);
  if (!/\.sc$/i.test(file) || !stat.isFile() || stat.size > 128 * 1024 * 1024) {
    throw new Error('Select a regular SolidCraft .sc file up to 128 MiB');
  }
  const bytes = readFileSync(file);
  const revision = createHash('sha256').update(engineVersion()).update(bytes).digest('hex');
  return {bytes, revision};
}

async function staged<T>(bytes: Buffer, action: (dir: string) => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), 'werk-sc-'));
  try {
    writeFileSync(join(dir, 'input.sc'), bytes, {mode: 0o600});
    return await action(dir);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

// Keep derivatives private to this mod lifetime. Never discover or trust a sibling GLB.
export function nativeCache() {
  const builds = new Map<string, Promise<Built>>();
  const remember = (revision: string, build: Promise<Built>) => {
    builds.delete(revision);
    builds.set(revision, build);
    if (builds.size > 3) builds.delete(builds.keys().next().value!);
  };
  return {
    async prepare(file: string) {
      const {bytes, revision} = snapshot(file);
      const hit = builds.get(revision);
      const build = hit ?? staged(bytes, async dir => {
        const document = await runNative(dir);
        return {document, buffer: readFileSync(join(dir, 'model.glb'))};
      });
      remember(revision, build);
      try {
        const {document, buffer} = await build;
        if (snapshot(file).revision !== revision) throw new Error('Source changed while loading. Reload the model.');
        return {native: {...structuredClone(document), revision, cacheHit: !!hit}, buffer};
      } catch (err) {
        if (builds.get(revision) === build) builds.delete(revision);
        throw err;
      }
    },
    async save(file: string, revision: string, edit?: Edit, step = false) {
      const source = snapshot(file);
      if (source.revision !== revision) throw new Error('Source changed. Reload before saving.');
      if (Boolean(edit) === step || typeof step !== 'boolean') throw new Error('Request one edit or STEP export');
      // Werk RPCs expire at 30 seconds. A late engine reply must not publish a file.
      const deadline = Date.now() + 25_000;
      return staged(source.bytes, async dir => {
        const document = await runNative(dir, edit, step);
        const saved = join(dir, step ? 'model.step' : 'output.sc');
        const bytes = readFileSync(saved);
        if (step && !bytes.toString('ascii', 0, 32).includes('ISO-10303-21')) throw new Error('Invalid STEP export');
        const stem = `${parse(file).name}-${randomUUID().slice(0, 8)}`;
        const path = join(dirname(file), `${stem}.${step ? 'step' : 'sc'}`);
        // Publish complete files only, with no clobber even on collision or concurrent edits.
        const temp = join(dirname(file), `.${randomUUID()}.tmp`);
        writeFileSync(temp, bytes, {flag: 'wx', mode: 0o600});
        try {
          if (snapshot(file).revision !== revision) throw new Error('Source changed during rebuild. Reload before saving.');
          if (!step) remember(snapshot(saved).revision, Promise.resolve({document, buffer: readFileSync(join(dir, 'model.glb'))}));
          if (Date.now() > deadline) throw new Error('Rebuild exceeded the save window. No file published.');
          linkSync(temp, path);
        } finally {
          rmSync(temp, {force: true});
        }
        return {path};
      });
    },
  };
}
