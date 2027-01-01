import {printHelp} from './build-print-help.ts';
import {download} from './build-export.ts';
import type {BuildPart, BuildPlan} from './build-plan.js';

export type StageRequest = (request: Record<string, unknown>) => Promise<string>;
export type SendChange = (index: number, message: string) => Promise<string>;

function action(label: string, run: () => void, cls = 'bp-action') {
  const node = document.createElement('button');
  node.className = cls;
  node.type = 'button';
  node.textContent = label;
  node.onclick = run;
  return node;
}

export function buildActions(host: HTMLElement, plan: BuildPlan, stl: (id: string) => Blob, mmPerUnit: number, send?: SendChange, stage?: StageRequest) {
  function sheet(name: string) {
    const dialog = document.createElement('dialog');
    dialog.className = 'bp-dialog';
    const heading = document.createElement('strong');
    heading.textContent = name;
    dialog.append(heading, action('Close', () => dialog.close(), 'bp-dismiss'));
    dialog.onclose = () => dialog.remove();
    host.append(dialog);
    dialog.showModal();
    return dialog;
  }
  function list(title: string, content: string) {
    const dialog = sheet(title);
    const text = document.createElement('textarea');
    text.value = content;
    text.readOnly = true;
    dialog.append(text);
    text.select();
  }
  const menus = document.createElement('div');
  function fileMenu(parts: BuildPart[]) {
    const trigger = action('Download', () => {});
    trigger.classList.add('bp-download');
    const menu = document.createElement('div');
    menu.className = 'bp-format-menu';
    menu.popover = 'auto';
    trigger.popoverTargetElement = menu;
    menus.append(menu);
    function option(name: string, detail: string, format?: import('./build-formats.ts').Format) {
      const row = action(name, async () => {
        if (!format) return;
        menu.hidePopover();
        trigger.disabled = true;
        try {
          const {exportPieces} = await import('./build-formats.ts');
          const result = await exportPieces(parts, stl, format);
          const stem = parts.length === 1 ? parts[0].id.replace(/[^a-z0-9_-]/gi,'_') : 'parts';
          if (trigger.isConnected) download(result, stem + '.' + format);
        } catch (error) {
          if (trigger.isConnected) sheet('Export failed').append(String(error));
        } finally { trigger.disabled = false; }
      }, 'bp-button');
      row.disabled = !format;
      const description = document.createElement('span');
      description.textContent = detail;
      row.append(description);
      menu.append(row);
    }
    option('3MF', 'Best for most printers, in one color', '3mf');
    option('STL', 'No colors or settings', 'stl');
    option('STL for a shop', 'A file for each piece', 'zip');
    option('STEP', 'Requires a CAD source for each piece');
    return trigger;
  }
  function change(i: number) {
    const dialog = sheet('Change step ' + (i + 1));
    const input = document.createElement('textarea');
    input.placeholder = 'What should change?';
    input.maxLength = 3200;
    const status = document.createElement('p');
    status.setAttribute('role','status');
    const submit = action(send ? 'Send to chat' : 'Prepare change request', async () => {
      if (!input.value.trim()) return input.focus();
      if (!send) {
        dialog.close();
        return list('Copy this request to chat', `Build it, step ${i+1} (${plan.steps[i].title}): ${input.value}`);
      }
      submit.disabled = true;
      try { status.textContent = await send(i,input.value.trim()); }
      catch (error) { status.textContent = String(error); submit.disabled = false; }
    });
    dialog.append(input, submit, status);
    input.focus();
  }
  function shop(parts: BuildPart[]) {
    const button = action('Find a shop', async () => {
      const name = [...new Set(parts.map(p => p.group))].join(', ');
      const request = {label: 'Find a shop',
        request: 'Check the latest files, then link me to shops that deliver here and can ' +
          (parts.every(p => p.category === 'printable' || p.category === 'fabricated') ? 'make' : 'supply') + ' the parts under “' + name + '”.',
        row: 'shop', madeBy: name, name, parts: parts.map(p => p.id)};
      if (!stage) return list('Find a shop', JSON.stringify(request, null, 2));
      button.disabled = true;
      try { button.textContent = await stage(request); }
      catch (error) { sheet('Could not add to chat').append(String(error)); }
      finally { button.disabled = false; }
    }, 'bp-link bp-shop');
    return button;
  }
  function how(parts: BuildPart[], pause: () => void) {
    return action('How to print', () => {
      pause();
      printHelp(host, parts, mmPerUnit, stage);
    }, 'bp-link bp-how');
  }
  return {menus, fileMenu, shop, how, change, list, action};
}
