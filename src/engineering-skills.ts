import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import type {HostModContext} from './types/werk.d.ts';

// Only expose regular skill files. Never resolve a model-supplied path on disk.
function indexFiles(dir: string, prefix = '', files = new Map<string, string>()) {
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__') continue;
    const key = prefix + entry.name;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) indexFiles(file, key + '/', files);
    else if (entry.isFile() && /\.(md|csv|py|json)$/.test(key)) files.set(key, file);
  }
  return files;
}

export function registerEngineeringSkills(ctx: HostModContext) {
  const root = path.join(ctx.folderPath, '.agents', 'skills');
  const files = indexFiles(root);
  const names = [...files.keys()].filter(key => /^[a-z0-9-]+\/SKILL.md$/.test(key))
    .map(key => key.split('/')[0]).sort();
  if (!names.includes('engineering-start')) throw new Error('Missing bundled engineering-start skill');

  ctx.rpc.handle('skills.load', payload => {
    const {name, file = 'SKILL.md'} = (payload ?? {}) as Record<string, unknown>;
    if (name === undefined) return {skills: names};
    if (typeof name !== 'string' || !names.includes(name) || typeof file !== 'string') throw new Error('Invalid skill or file');
    const source = files.get(`${name}/${file}`);
    if (!source) throw new Error('Unknown skill file');
    const folder = path.join(root, name);
    const resources = [...files.keys()].filter(key => key.startsWith(name + '/') && key !== `${name}/SKILL.md`)
      .map(key => key.slice(name.length + 1));
    return {name, folder, file, content: readFileSync(source, 'utf8'), resources};
  });
  return ctx.extendThreadPrompt(() =>
    'When starting or resuming a physical engineering project, load engineering-start first. For skills absent from the workspace use werk_mods({action:"rpc",id:"3d-build",method:"skills.load",payload:{name:"engineering-start"}}). Substitute any engineering skill name, add file for a resource, or use {} as payload to list names. Use the returned folder for bundled scripts, not for project outputs.');
}
