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
// Vendored source excludes dist/. Package the matching CommonJS glue and WASM together.
const occtDir = path.join(distDir, 'occt');
fs.mkdirSync(occtDir);
fs.writeFileSync(path.join(occtDir, 'package.json'), '{"type":"commonjs"}');
for (const file of ['occt-import-js.js', 'occt-import-js.wasm']) {
  fs.copyFileSync(path.join(repoRoot, 'node_modules/occt-import-js/dist', file), path.join(occtDir, file));
}

execFileSync(tscBin, ['-p', 'tsconfig.build-it.json'], {cwd: repoRoot, stdio: 'inherit'});
execFileSync(tscBin, ['-p', 'tsconfig.json'], {cwd: repoRoot, stdio: 'inherit'});
execFileSync(tscBin, ['-p', 'tsconfig.ui.json'], {cwd: repoRoot, stdio: 'inherit'});

for (const asset of ['panel.html', 'viewer.html', 'toolkit.css', 'viewer.css', 'try-panel.css', 'build-player.css', 'build-transport.css']) {
  const raw = fs.readFileSync(path.join(srcUiDir, asset), 'utf8');
  fs.writeFileSync(
    path.join(distUiDir, asset),
    raw.replaceAll('../../vendor/', './vendor/'),
    'utf8',
  );
}

// Lazy-loaded archive writer for Build it downloads.
const archiveDir = path.join(repoRoot, 'node_modules/fflate');
fs.copyFileSync(path.join(archiveDir, 'esm/browser.js'), path.join(distUiDir, 'build-zip.js'));
fs.copyFileSync(path.join(archiveDir, 'LICENSE'), path.join(distUiDir, 'build-zip.LICENSE'));
const formats = path.join(distUiDir, 'build-formats.js');
fs.writeFileSync(formats, fs.readFileSync(formats, 'utf8').replace('../../node_modules/fflate/esm/browser.js', './build-zip.js'));

fs.cpSync(path.join(srcUiDir, 'workshop'), path.join(distUiDir, 'workshop'), {recursive: true});

// Keep the rigid-body solver local to Try it, including its MIT notice.
const cannon = path.join(repoRoot, 'node_modules/cannon-es');
fs.copyFileSync(path.join(cannon, 'dist/cannon-es.js'), path.join(distUiDir, 'try-cannon.js'));
fs.copyFileSync(path.join(cannon, 'LICENSE'), path.join(distUiDir, 'try-cannon.LICENSE'));
const physics = path.join(distUiDir, 'try-physics.js');
fs.writeFileSync(physics, fs.readFileSync(physics, 'utf8').replace("'cannon-es'", "'./try-cannon.js'"));

// Rewrite relative vendor imports in compiled UI modules so dist/ui/ is self-contained
for (const entry of fs.readdirSync(distUiDir)) {
  if (!entry.endsWith('.js')) continue;
  const filePath = path.join(distUiDir, entry);
  const content = fs.readFileSync(filePath, 'utf8');
  if (content.includes('../../vendor/')) {
    fs.writeFileSync(filePath, content.replaceAll('../../vendor/', './vendor/'), 'utf8');
  }
}

// Copy vendor/ into dist/ui/vendor/ so Werk HTML slot staging serves all 3D assets
const vendorSrc = path.join(repoRoot, 'vendor');
if (fs.existsSync(vendorSrc)) {
  fs.cpSync(vendorSrc, path.join(distUiDir, 'vendor'), {recursive: true, force: true});
}

// Keep dist/ui self-contained for mod preview servers (which serve dist/ui as web root)
console.log('Built host and UI assets into dist/');
