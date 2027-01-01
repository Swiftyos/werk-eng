import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';
import type {HostModContext} from './types/werk.d.ts';

export function registerBuildRequests(ctx: HostModContext, modelPath: (token: string) => string | undefined) {
  const pending = new Map<string, {threadId: string; model: string; text: string; label: string; id: string}>();
  ctx.rpc.handle('viewer.stageRequest', async payload => {
    const {token, threadId, sourceThreadId, workspaceId, request} = payload as Record<string, unknown>;
    const model = typeof token === 'string' && modelPath(token);
    if (!model || !request || typeof request !== 'object') throw new Error('Reopen the model to attach a request.');
    const {row} = request as {row?: string};
    if (row !== 'shop' && row !== 'printing') throw new Error('Unknown request.');
    const label = row === 'shop' ? 'Find a shop' : 'Help me print this';
    const text = JSON.stringify(request, null, 2);
    if (text.length > 12000) throw new Error('Select a smaller group of parts.');
    const workspace = typeof workspaceId === 'string' ? workspaceId : undefined;
    const threads = ctx.workspace.threads(workspace);
    const target = [threadId, sourceThreadId].find((id): id is string => typeof id === 'string' && threads.some(t => t.id === id && (!workspace || t.workspaceId === workspace)));
    if (!target) {
      if (!workspace) throw new Error('Open the viewer from a workspace chat.');
      await ctx.threads.draft({workspaceId: workspace, prompt: `3D Build · ${model}\n${text}`});
      return 'Draft opened in Chat';
    }
    const key = `build-${row}-${target}`;
    const id = randomUUID();
    pending.set(key, {threadId: target, model, text, label, id});
    ctx.ui.setComposerBanner(key, {threadId: target, text: label, detail: basename(model),
      action: {label: 'Review', rpcMethod: 'viewer.reviewRequest', rpcPayload: {key, id}}});
    await ctx.ui.openThread(target);
    return 'Added to chat';
  });
  ctx.rpc.handle('viewer.reviewRequest', async payload => {
    const {key, id} = payload as {key: string; id: string};
    const item = pending.get(key);
    if (!item || item.id !== id) return;
    const {model, text, label, threadId} = item;
    const confirmed = await ctx.ui.confirm({title: `${basename(model)} · ${label}`,
      message: `What the page sent:\n${text}\n\nModel: ${model}`, confirmLabel: 'Send to chat', cancelLabel: 'Close'});
    if (!confirmed || pending.get(key) !== item) return;
    ctx.bots.deliver(threadId, {text: `3D Build · ${model}\n${text}`});
    pending.delete(key);
    ctx.ui.setComposerBanner(key, null);
  });
}
