import type {HostModDefinition} from './types/werk.d.ts';
import {registerViewerHost} from './viewer-host.ts';
import {registerToolkitHost} from './toolkit-host.ts';

import {registerEngineeringSkills} from './engineering-skills.ts';

let stopSkills: (() => void) | undefined;
let stopViewer: (() => void) | undefined;
let stopToolkit: (() => Promise<void>) | undefined;

export default {
  async onStart(ctx) {
    stopSkills = registerEngineeringSkills(ctx);
    stopViewer = registerViewerHost(ctx);
    stopToolkit = await registerToolkitHost(ctx);
    ctx.log.info('3D Build mod started');
  },
  async onStop() {
    stopSkills?.();
    stopSkills = undefined;
    stopViewer?.();
    stopViewer = undefined;
    if (stopToolkit) {
      await stopToolkit();
      stopToolkit = undefined;
    }
  },
} satisfies HostModDefinition;
