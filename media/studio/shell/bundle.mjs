// Build only the renderer page. Do not run Electron, read .env, or load project plugins/configs.
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
const here = fileURLToPath(new URL('.', import.meta.url));
const desktop = resolve(here, '../../../../werk/apps/desktop');
const require = createRequire(resolve(desktop, 'package.json'));
const {build} = await import(require.resolve('vite'));
const {default: tailwind} = await import(require.resolve('@tailwindcss/vite'));
const root = resolve(desktop, 'src/renderer');
await build({
  configFile: false, envFile: false, publicDir:false, root, cacheDir:resolve(here,'.cache'),
  css: { postcss: { plugins: [] } },
  define: { __APP_VERSION__: JSON.stringify('1.0.0'), __RELEASE_BUILD__: 'true' },
  resolve: { alias: { '@': resolve(root, 'src'), '@tiptap/extension-code-block':resolve(desktop,'../../node_modules/.pnpm/node_modules/@tiptap/extension-code-block/dist/index.js') } }, esbuild: { jsx:'automatic' },
  plugins: [tailwind()],
  build: { outDir:resolve(here,'.bundle'), emptyOutDir:false, target:'esnext', reportCompressedSize:false, chunkSizeWarningLimit:20000 },
  logLevel:'error'
});
