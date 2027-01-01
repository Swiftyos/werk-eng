import type {BuildPart} from './build-plan.js';

import {pack} from './build-packing.ts';
import {printers, dimensions, fit} from './build-printers.ts';

function button(label: string, click: () => void) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  node.onclick = click;
  return node;
}

function chooser(label: string, choices: string[][], initial: number, changed: (index: number) => void) {
  const row = document.createElement('div');
  row.className = 'bp-choice';
  row.append(label);
  const menu = document.createElement('div');
  menu.className = 'bp-choices';
  menu.popover = 'auto';
  const trigger = button('', () => {});
  trigger.popoverTargetElement = menu;
  function set(index: number) {
    trigger.textContent = choices[index][0];
    trigger.setAttribute('aria-label', label + ': ' + trigger.textContent);
    Array.from(menu.children).forEach((item, i) => item.setAttribute('aria-pressed', String(i === index)));
  }
  choices.forEach(([name, detail], i) => {
    const item = button(name, () => {
      set(i);
      menu.hidePopover();
      trigger.focus();
      changed(i);
    });
    if (detail) {
      const subtitle = document.createElement('span');
      subtitle.textContent = detail;
      item.append(subtitle);
    }
    menu.append(item);
  });
  set(initial);
  row.append(trigger, menu);
  return row;
}

export function printHelp(host: HTMLElement, parts: BuildPart[], mm: number, stage?: import('./build-actions.ts').StageRequest) {
  const dialog = document.createElement('dialog');
  dialog.className = 'bp-print-help';
  dialog.setAttribute('aria-label', 'How to print');
  dialog.innerHTML = `<header>How to print</header><section></section><div class="bp-fit" role="status"></div><ol></ol><footer></footer>`;
  const close = button('×', () => dialog.close());
  close.setAttribute('aria-label', 'Close');
  dialog.querySelector('header')!.append(close);
  let printer = 0, colors = 0;
  const materials = [...new Set(parts.map(p => p.material).filter(Boolean))].join(', ');
  const modes = [['All one color', 'Use a single filament color'], ['One color per plate', 'Separate the pieces by color in your slicer']];
  const list = dialog.querySelector('ol')!;
  function step(title: string, detail: string) {
    const item = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = detail;
    item.append(title, text);
    list.append(item);
  }
  function render() {
    list.replaceChildren();
    const profile = printers[printer];
    const {slicer, bed} = profile;
    const report = dialog.querySelector<HTMLElement>('.bp-fit')!;
    const format = (size: number[]) => size.map(n => Number(n.toFixed(3))).join(' × ') + ' mm';
    report.replaceChildren();
    const heading = document.createElement('strong');
    heading.textContent = bed ? 'Build volume · ' + format(bed) : 'Bed fit unknown · select your printer';
    report.append(heading);
    const detail = (text: string) => {
      const line = document.createElement('span');
      line.textContent = text;
      report.append(line);
    };
    const labels = {fits:'Fits', rotate:'Rotate 90° on the bed', oversize:'Too large as shown', height:'Too tall', unknown:'Check manually'};
    let blocked = false;
    for (const part of parts) {
      const size = dimensions(part, mm);
      const result = fit(size, profile);
      blocked ||= result === 'height' || result === 'oversize';
      detail(part.label + ' · ' + format(size) + ' · ' + labels[result]);
    }
    const multiple = parts.reduce((n,p) => n+p.quantity,0) > 1;
    if (multiple && bed) {
      const layout = pack(parts, mm, profile, Boolean(colors));
      if (!layout) detail('Plan up to 500 pieces at a time.');
      else {
        const {plates,manual} = layout;
        if (plates.length) {
          const title = document.createElement('strong');
          title.className = 'bp-pack-title';
          title.textContent = plates.length === 1 && !manual.length ? 'Print together on one plate' : 'Suggested layout · ' + plates.length + (plates.length === 1 ? ' plate' : ' plates');
          report.append(title);
          for (const [i,plate] of plates.entries()) {
            const row = document.createElement('div');
            row.className = 'bp-pack-row';
            const map = document.createElement('div');
            map.className = 'bp-pack-map';
            map.style.aspectRatio = bed[0] + '/' + bed[1];
            const names = new Map<string,number>();
            for (const piece of plate.pieces) {
              const marker = document.createElement('div');
              const name = piece.part.label + (piece.rotated ? ' (turn 90°)' : '');
              names.set(name,(names.get(name) ?? 0)+1);
              marker.title = name;
              marker.style.cssText = 'left:'+100*piece.x/bed[0]+'%;bottom:'+100*piece.y/bed[1]+'%;width:'+100*piece.w/bed[0]+'%;height:'+100*piece.h/bed[1]+'%';
              map.append(marker);
            }
            const label = document.createElement('div');
            label.textContent = 'Plate ' + (i+1);
            const items = document.createElement('span');
            items.textContent = [...names].map(([name,n]) => n+' × '+name).join(', ');
            label.append(items);
            row.append(map,label);
            report.append(row);
          }
          detail('5 mm between parts · 3 mm edge clearance. Check brims and supports in your slicer.');
          if (colors) detail('Different pieces are kept separate until you confirm their colors.');
        }
        if (manual.length) detail('Check fit and clearance manually: '+manual.map(p=>p.label).join(', '));
      }
    }
    report.dataset.state = blocked ? 'blocked' : 'check';
    step(multiple || colors ? 'Download STL for a shop' : 'Download the 3MF file', multiple || colors ? 'Unzip the files and import them as separate objects. Arrange each plate in your slicer at 100% scale.' : 'Use Download next to How to print. The 3MF contains the shapes, not printer settings.');
    step('Open it in ' + slicer, profile.setup);
    step('Check the sliced preview', (materials ? 'Material: ' + materials + '. ' : '') + 'Verify scale, supports, brim and clearance at 100%.');
    if (blocked) step('Resolve the size issue first', 'Try another orientation, split the model or use a larger printer. Do not scale fitted parts to force a fit.');
    else step('Send it to ' + (bed ? profile.name : 'the printer'), profile.transfer);
  }
  dialog.querySelector('section')!.append(
    chooser('Printer', printers.map(({name}) => [name]), printer, i => { printer = i; render(); }),
    chooser('Colors', modes, colors, i => { colors = i; render(); }),
  );
  render();
  const ask = button('Ask Werk', () => {
    const request = {label: 'Help me print this', request: 'I’ve seen the How to print steps. Ask me where I’m stuck, and help me get the file onto my printer.', row: 'printing', printer: printers[printer].name, fit: dialog.querySelector<HTMLElement>('.bp-fit')!.innerText, colors: modes[colors][0], materials};
    if (stage) {
      ask.disabled = true;
      stage({...request, parts: parts.map(p => p.id)}).then(() => dialog.close()).catch(error => {
        ask.disabled = false;
        dialog.querySelector('footer')!.before(String(error));
      });
      return;
    }
    const preview = document.createElement('dialog');
    preview.className = 'bp-print-help bp-request';
    preview.innerHTML = '<header>Help me print this</header><pre></pre><div role="status"></div><footer></footer>';
    const text = JSON.stringify(request, null, 2);
    preview.querySelector('pre')!.textContent = text;
    const status = preview.querySelector<HTMLElement>('[role=status]')!;
    const submit = button('Copy request', async () => {
      submit.disabled = true;
      try {
        await navigator.clipboard.writeText(text);
        status.textContent = 'Copied';
      } catch (error) { status.textContent = String(error); submit.disabled = false; }
    });
    preview.querySelector('footer')!.append(button('Close', () => preview.close()), submit);
    preview.onclose = () => preview.remove();
    dialog.append(preview);
    preview.showModal();
  });
  dialog.querySelector('footer')!.append(ask, button('Done', () => dialog.close()));
  dialog.onclose = () => dialog.remove();
  host.append(dialog);
  dialog.showModal();
}

