import type {HostModDefinition} from '../.types/werk.d.ts';
import {registerViewerHost} from './viewer-host.ts';
import {registerToolkitHost} from './toolkit-host.ts';

let stopViewer: (() => void) | undefined;
let stopToolkit: (() => Promise<void>) | undefined;

export default {
  async onStart(ctx) {
    stopViewer = registerViewerHost(ctx);
    stopToolkit = await registerToolkitHost(ctx);
    ctx.log.info('3D Build mod started');
  },
  async onStop() {
    stopViewer?.();
    stopViewer = undefined;
    if (stopToolkit) {
      await stopToolkit();
      stopToolkit = undefined;
    }
  },
} satisfies HostModDefinition;
