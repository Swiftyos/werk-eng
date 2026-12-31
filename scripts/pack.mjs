#!/usr/bin/env node
/**
 * Package the 3D Build mod (including compiled dist/ and bundled eng-bench backend source)
 * as dist/3d-build.werkmod.
 */
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(repoRoot, 'dist');
const outFile = path.join(distDir, '3d-build.werkmod');

fs.mkdirSync(distDir, {recursive: true});
if (fs.existsSync(outFile)) fs.unlinkSync(outFile);

execFileSync(
  'zip',
  [
    '-r',
    '-q',
    outFile,
    '.',
    '-x',
    '.git/*',
    '.n8n-werk/*',
    '.data/*',
    '.types/*',
    'dist/*.werkmod',
    'node_modules/*',
    'backend/node_modules/*',
    'backend/.venv/*',
    'backend/rust/target/*',
    'backend/.turbo/*',
    '*.DS_Store',
  ],
  {cwd: repoRoot, stdio: 'inherit'},
);

const sizeMb = (fs.statSync(outFile).size / (1024 * 1024)).toFixed(2);
console.log(`Created ${outFile} (${sizeMb} MB)`);
