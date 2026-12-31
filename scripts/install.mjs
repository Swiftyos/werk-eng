#!/usr/bin/env node
/**
 * Install the 3D Build mod into n8n Werk's user mods folder.
 *
 * Copies mod files (including compiled dist/ output) into <userModsDir>/3d-build.
 * Preserves any existing backend/node_modules, backend/.venv, and .data state
 * in the installed mod folder on reinstall.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function userModsDir() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'n8n Werk', 'mods');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'n8n Werk', 'mods');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'n8n Werk', 'mods');
}

const modsDir = userModsDir();
const target = path.join(modsDir, '3d-build');
fs.mkdirSync(modsDir, {recursive: true});

const lstat = fs.lstatSync(target, {throwIfNoEntry: false});
if (lstat?.isSymbolicLink()) {
  fs.rmSync(target, {force: true});
}

// Remove legacy root-level source files from earlier pre-src/ installs
for (const legacy of [
  'host.ts',
  'toolkit-host.ts',
  'viewer-host.ts',
  'workspace-projects.ts',
  'sidecar.mjs',
  'panel.html',
  'viewer.html',
  'toolkit.css',
  'viewer.css',
  'toolkit-app.js',
  'viewer-app.js',
  'viewer.js',
  'viewbar.js',
  'viewcube.js',
]) {
  fs.rmSync(path.join(target, legacy), {force: true});
}

const ignoreTop = new Set([
  '.git',
  '.n8n-werk',
  '.data',
  '.types',
  'node_modules',
  '.DS_Store',
]);

fs.cpSync(repoRoot, target, {
  recursive: true,
  force: true,
  filter: src => {
    const rel = path.relative(repoRoot, src);
    if (!rel) return true;
    const parts = rel.split(path.sep);
    if (ignoreTop.has(parts[0])) return false;
    if (rel.endsWith('.werkmod')) return false;
    if (parts.includes('node_modules') || (parts[0] === 'backend' && (parts[1] === '.venv' || parts[1] === '.turbo'))) {
      return false;
    }
    if (parts[0] === 'backend' && parts[1] === 'rust' && parts[2] === 'target') {
      return false;
    }
    return true;
  },
});

console.log(`Installed 3D Build mod to ${target}`);
console.log('Reload mods in n8n Werk (Settings -> Mods -> Reload) and open 3D Build -> Settings to set up the backend and adapters.');
