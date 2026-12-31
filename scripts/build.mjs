#!/usr/bin/env node
/**
 * Compile TypeScript sources in src/ (host + sidecar) and src/ui/ (browser UI)
 * into dist/, and copy static HTML/CSS assets into dist/ui/.
 */
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(repoRoot, 'dist');
const distUiDir = path.join(distDir, 'ui');
const srcUiDir = path.join(repoRoot, 'src', 'ui');
const tscBin = path.join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');

// Clean previous build outputs in dist/ while preserving any .werkmod archives
if (fs.existsSync(distDir)) {
  for (const entry of fs.readdirSync(distDir)) {
    if (entry.endsWith('.werkmod')) continue;
    fs.rmSync(path.join(distDir, entry), {recursive: true, force: true});
  }
}
fs.mkdirSync(distUiDir, {recursive: true});

execFileSync(tscBin, ['-p', 'tsconfig.json'], {cwd: repoRoot, stdio: 'inherit'});
execFileSync(tscBin, ['-p', 'tsconfig.ui.json'], {cwd: repoRoot, stdio: 'inherit'});

for (const asset of ['panel.html', 'viewer.html', 'toolkit.css', 'viewer.css']) {
  fs.copyFileSync(path.join(srcUiDir, asset), path.join(distUiDir, asset));
}

// Keep dist/ui self-contained for mod preview servers (which serve dist/ui as web root)
const vendorSrc = path.join(repoRoot, 'vendor');
const vendorDest = path.join(distUiDir, 'vendor');
if (fs.existsSync(vendorSrc)) {
  fs.cpSync(vendorSrc, vendorDest, {recursive: true, force: true});
}
for (const uiFile of ['viewer.html', 'viewer-app.js', 'viewbar.js', 'viewcube.js', 'viewer.js']) {
  const full = path.join(distUiDir, uiFile);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, 'utf8');
  if (text.includes('../../vendor/')) {
    fs.writeFileSync(full, text.replaceAll('../../vendor/', './vendor/'), 'utf8');
  }
}

console.log('Built host and UI assets into dist/');
