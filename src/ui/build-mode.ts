import type {CadViewport} from '../../vendor/viewport/viewport.js';
import type {WerkModBridge} from './types.d.ts';
import type {BuildPlan} from './build-plan.d.ts';
import {createBuildScene} from './build-scene.ts';
import {mountBuildPlayer} from './build-player.ts';

export function createBuildMode(view: CadViewport, mod: WerkModBridge) {
  let session: {token: string; dispose(): void} | undefined;

  function close() {
    session?.dispose();
    session = undefined;
  }

  async function open(host: HTMLElement, token: string, labels: Map<string, string>) {
    if (session?.token === token) return;
    close();
    host.classList.add('is-building');
    const status = document.createElement('div');
    status.className = 'bp-panel bp-message';
    status.setAttribute('role', 'status');
    status.textContent = 'Preparing assembly guide…';
    host.replaceChildren(status);
    let scene: ReturnType<typeof createBuildScene> | undefined;
    let unmount: (() => void) | undefined;
    const current = {token, dispose() {
      unmount?.();
      scene?.dispose();
      host.replaceChildren();
      host.classList.remove('is-building');
    }};
    session = current;
    if (!token) return;
    try {
      scene = createBuildScene(view, labels);
      if (!scene.parts.length) throw new Error('No individually addressable parts in this model.');
      const plan = await mod.rpc<BuildPlan>('viewer.buildGuide', {token, parts: scene.parts});
      if (session !== current) return;
      unmount = mountBuildPlayer(host, plan, scene, mod.context ? async (i, message) => {
        const step = plan.steps[i];
        const ids = step.focus.length ? step.focus : step.visible;
        const result = await mod.rpc('viewer.sendComment', {
          text: 'Build it, step ' + (i + 1) + ' (' + step.title + '): ' + message,
          references: JSON.stringify({step: i + 1, references: (ids.length ? ids.slice(0, 12) : ['Assembly']).map(id => ({id}))}),
          threadId: mod.context?.threadId, workspaceId: mod.context?.workspaceId,
          sourceThreadId: mod.context?.params?.sourceThreadId, draftChat: true,
        });
        if (!result.queued && !result.drafted) throw new Error(result.error || 'Could not send change request.');
        return result.status || 'Sent to chat';
      } : undefined, mod.context ? request => mod.rpc<string>('viewer.stageRequest', {
        token, request, threadId: mod.context?.threadId, workspaceId: mod.context?.workspaceId,
        sourceThreadId: mod.context?.params?.sourceThreadId,
      }) : undefined);
    } catch (error) {
      if (session !== current) return;
      scene?.dispose();
      status.textContent = `Cannot load assembly guide. ${error instanceof Error ? error.message : String(error)}`;
      host.replaceChildren(status);
    }
  }
  return {open, close};
}
