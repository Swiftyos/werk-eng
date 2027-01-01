// Run after npm run build. No live messages or threads are created.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {registerViewerHost, resolveReviewRef} from '../dist/viewer-host.js';

function setup() {
  const handlers = {};
  const threads = ['active', 'launcher', 'unrelated'].map(id => ({id, title: id, updatedAt: 1, workspaceId: 'ws'}));
  const calls = [];
  const stores = new Map();
  const ctx = {
    storage: {forWorkspace(ws) {
      if (!stores.has(ws)) stores.set(ws, new Map());
      return stores.get(ws);
    }},
    log: {info() {}},
    rpc: {handle(key, fn) { handlers[key] = fn; }},
    workspace: {threads: () => threads},
    threads: {async create({workspaceId}) {
      const thread = {id: 'new', workspaceId};
      threads.push(thread);
      calls.push(['create', workspaceId]);
      return thread;
    }},
    ui: {async pick() { return 'new-chat'; }, registerArtifact() {}, registerCommand() {}, async openThread(id) { calls.push(['open', id]); }},
    bots: {deliver(id, {text}) { calls.push(['send', id, text]); return 'receipt'; }},
  };
  registerViewerHost(ctx);
  const send = payload => handlers['viewer.sendComment']({workspaceId: 'ws', text: 'Check this', references: JSON.stringify(model), ...payload});
  const resolve = (id, workspaceId = 'ws') => resolveReviewRef(ctx, workspaceId, id);
  return {send, calls, ctx, resolve};
}

const lid = {id: 'radome_lid', part: 'radome lid', worldMm: [3, 4, 28]};
const model = {path: '/private/model.glb', references: [lid]};
const refId = createHash('sha256').update(JSON.stringify(model)).digest('hex').slice(0, 12);
const message = '@Werk Check this\n\n@radome_lid  ·  3D ref ' + refId;

test('compact mentions preserve exact measurements and isolate snapshots by workspace', async () => {
  const {send, calls, resolve} = setup();
  const data = {...model, references: [lid, {measurement: 'Distance · 2.50 mm', from: lid, to: {part: 'base enclosure', id: 'base'}}]};
  await send({threadId: 'active', references: JSON.stringify(data)});
  const prompt = calls[0][2];
  assert.match(prompt, /^@Werk Check this\n\n@radome_lid  @base_enclosure  Distance · 2.50 mm  ·  3D ref [a-f0-9]{12}$/);
  const id = prompt.slice(-12);
  assert.deepEqual(resolve(id), data);
  assert.ok(resolve(id, 'other').error);
  assert.ok(resolve('invalid').error);
  assert.equal((await send({threadId: 'active', references: '{}'})).queued, false);
  assert.equal(calls.length, 1);
});
test('viewer chat wins, otherwise use its launching tab', async () => {
  const {send, calls} = setup();
  await send({threadId: 'active', sourceThreadId: 'launcher'});
  await send({threadId: 'missing', sourceThreadId: 'launcher'});
  assert.deepEqual(calls, [['send', 'active', message], ['send', 'launcher', message]]);
});

test('standalone viewer uses the chosen chat and remembers it for subsequent comments', async () => {
  const {send, calls, ctx} = setup();
  let prompts = 0;
  ctx.ui.pick = async ({options}) => {
    prompts++;
    assert.ok(options.some(t => t.value === 'launcher'));
    return 'launcher';
  };
  ctx.bots.deliver = (id, {text}) => { calls.push(['send', id, text]); return null; };
  const result = await send({});
  assert.equal(result.status, 'Sent to launcher');
  assert.equal(result.queued, true);
  await send({fallbackThreadId: result.threadId});
  assert.equal(prompts, 1);
  assert.deepEqual(calls, [['send', 'launcher', message], ['send', 'launcher', message]]);
});

test('blank Chat gets the complete first prompt without picking, creating or sending', async () => {
  for (const threadId of [undefined, 'new:ws:local']) {
    const {send, ctx, calls, resolve} = setup();
    ctx.threads.draft = async data => calls.push(['draft', data]);
    const result = await send({threadId, draftChat: true});
    assert.equal(result.drafted, true);
    assert.deepEqual(resolve(refId), model);
    assert.equal(result.queued, false);
    assert.deepEqual(calls, [['draft', {workspaceId: 'ws', prompt: message}]]);
  }
});

test('known launcher still delivers and draft failure never creates a thread', async () => {
  const {send, ctx, calls} = setup();
  ctx.threads.draft = async () => { throw Error('draft unavailable'); };
  await send({draftChat: true, sourceThreadId: 'launcher'});
  assert.equal((await send({draftChat: true})).error, 'draft unavailable');
  assert.deepEqual(calls, [['send', 'launcher', message]]);
});

test('cancel does not create or send anything', async () => {
  const {send, ctx, calls} = setup();
  ctx.ui.pick = async () => null;
  assert.equal((await send({})).queued, false);
  assert.deepEqual(calls, []);
});

test('explicit new chat opens once and can be reused', async () => {
  const {send, calls} = setup();
  const first = await send({});
  assert.equal(first.queued, true);
  await send({fallbackThreadId: first.threadId});
  assert.deepEqual(calls, [['create', 'ws'], ['send', 'new', message], ['open', 'new'], ['send', 'new', message]]);
});

test('workspace mismatch creates a separate chat; navigation failure does not resend', async () => {
  const {send, calls, ctx} = setup();
  ctx.ui.openThread = async () => { throw Error('unavailable'); };
  assert.equal((await send({workspaceId: 'other', threadId: 'active'})).queued, true);
  assert.deepEqual(calls, [['create', 'other'], ['send', 'new', message]]);
});

test('invalid input and delivery failures return ordinary results, not mod crashes', async () => {
  const {send, calls, ctx} = setup();
  assert.equal((await send({text: ''})).queued, false);
  assert.deepEqual(calls, []);
  ctx.bots.deliver = () => { throw Error('busy'); };
  for (let i = 0; i < 3; i++) assert.equal((await send({threadId: 'active'})).error, 'busy');
  ctx.bots.deliver = () => null;
  assert.equal((await send({threadId: 'active'})).status, 'Sent to active');
});
