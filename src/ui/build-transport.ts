import type { BuildStep } from './build-plan.js';

const paths = {
  prev: 'M15 4l-8 8 8 8', next: 'M9 4l8 8-8 8',
  play: 'M6 4v16l13-8z', pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  muted: 'M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5',
  sound: 'M3 9h4l5-4v14l-5-4H3zM16 9q3 3 0 6m3-9q5 6 0 12',
  change: 'M5 4h10q3 0 3 3v5q0 3-3 3H9l-5 3v-3q-2 0-2-3V7q0-3 3-3zM11 18h5l4 3v-3q2 0 2-3v-5',
};

function icon(name: keyof typeof paths) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}

export function createTransport(steps: BuildStep[], frame: (i: number, t: number) => void, change: (i: number) => void) {
  const element = document.createElement('div');
  element.className = 'bp-controls';
  element.hidden = true;
  element.innerHTML = `
    <div class="bp-heading">
      <button type="button" class="bp-button bp-prev" aria-label="Previous step">${icon('prev')}</button>
      <div class="bp-label" aria-live="polite"><span></span><div class="bp-step-title"><strong></strong>
        <button type="button" class="bp-caution" aria-label="Step warning" aria-describedby="bp-warning-text" hidden>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path fill="#ffd34d" stroke="#654600" d="M10.3 4a2 2 0 0 1 3.4 0l8.1 14a2 2 0 0 1-1.7 3H3.9a2 2 0 0 1-1.7-3z"/><path stroke="#432e00" stroke-width="2.2" stroke-linecap="round" d="M12 9v5m0 3v.1"/></svg>
        </button>
        <div class="bp-warning" id="bp-warning-text" role="tooltip" hidden></div>
      </div></div>
      <button type="button" class="bp-button bp-next" aria-label="Next step">${icon('next')}</button>
    </div>
    <div class="bp-transport">
      <button type="button" class="bp-button bp-play" aria-keyshortcuts="R A"></button>
      <div class="bp-timeline">
        <div class="bp-wave" aria-hidden="true"></div>
        <div class="bp-wave bp-played" aria-hidden="true"></div>
        <input class="bp-slider" type="range" min="0" step="any" aria-label="Guide progress">
      </div>
      <button type="button" class="bp-button bp-volume"></button>
      <button type="button" class="bp-button bp-change">${icon('change')}Change</button>
    </div>`;
  const get = (selector: string) => element.querySelector<HTMLElement>(selector)!;
  const button = (name: string) => element.querySelector<HTMLButtonElement>('.bp-' + name)!;
  const prev = button('prev'), next = button('next'), play = button('play'), volume = button('volume');
  const slider = element.querySelector('input')!;
  const wave = get('.bp-wave'), played = get('.bp-played');
  const warning = get('.bp-warning'), position = get('.bp-label span'), title = get('.bp-label strong');
  const caution = button('caution');
  let hideTimer = 0;
  function showWarning() {
    clearTimeout(hideTimer);
    warning.hidden = caution.hidden;
  }
  function hideWarning() {
    clearTimeout(hideTimer);
    warning.hidden = true;
  }
  function leaveWarning() {
    if (!caution.matches(':focus')) hideTimer = window.setTimeout(hideWarning, 180);
  }
  caution.onmouseenter = warning.onmouseenter = showWarning;
  caution.onmouseleave = warning.onmouseleave = leaveWarning;
  caution.onfocus = showWarning;
  caution.onclick = () => { caution.focus(); showWarning(); };
  caution.onblur = hideWarning;
  const durations = steps.map(step => Math.max(0.01, step.duration || 1));
  const times = [0];
  for (const duration of durations) times.push(times[times.length - 1] + duration);
  const total = times[steps.length];
  slider.max = String(total);
  slider.value = '0';
  slider.setAttribute('aria-valuetext', 'Assembled product');
  played.style.setProperty('--played', '0%');
  position.textContent = steps.length + (steps.length === 1 ? ' step' : ' steps');
  title.textContent = 'Assembled product';
  prev.disabled = next.disabled = button('change').disabled = true;

  // Merge adjacent intervals only when they cannot fit a 2px capsule and 2px gap.
  const observer = new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (!width || !total) return;
    const bars = document.createDocumentFragment();
    let left = 0;
    for (const end of times.slice(1)) {
      const right = end / total * width;
      if (end !== total && (right - left < 4 || width - right < 4)) continue;
      const bar = document.createElement('i');
      // Subdivide long steps into short capsules, keeping step boundaries distinct.
      const widthPx = right - left;
      const divisions = Math.ceil(widthPx / 16);
      bar.style.setProperty('--spacing', (widthPx / divisions) + 'px');
      bar.style.width = `${(right - left) / width * 100}%`;
      bars.append(bar);
      left = right;
    }
    played.replaceChildren(bars.cloneNode(true));
    wave.replaceChildren(bars);
  });
  observer.observe(wave);

  // Hold the final pose outside the motion timeline so seeking stays exact.
  let holdMs = 0;
  let index = -1, progress = 0, last = 0, raf = 0;
  let playing = false, auto = true, disposed = false, muted = true;
  const speech = typeof SpeechSynthesisUtterance !== 'undefined' ? window.speechSynthesis : undefined;
  let utterance: SpeechSynthesisUtterance | undefined;
  function silence() {
    if (!utterance) return;
    utterance = undefined;
    speech?.cancel();
  }
  function showVolume() {
    volume.innerHTML = icon(muted ? 'muted' : 'sound');
    volume.setAttribute('aria-label', volume.title = volume.disabled ? 'Narration unavailable' : muted ? 'Unmute narration' : 'Mute narration');
  }
  function narrate() {
    silence();
    if (!speech || muted || index < 0) return;
    const step = steps[index];
    const line = new SpeechSynthesisUtterance([step.warning, step.instruction || step.title].filter(Boolean).join('. '));
    utterance = line;
    line.onend = () => { if (utterance === line) utterance = undefined; };
    line.onerror = () => {
      if (utterance !== line) return;
      utterance = undefined;
      muted = true;
      showVolume();
    };
    speech.speak(line);
  }
  volume.disabled = !speech;
  volume.onclick = () => { muted = !muted; showVolume(); narrate(); };
  showVolume();

  function render(t: number) {
    progress = Math.min(1, Math.max(0, t));
    const seconds = times[index] + durations[index] * progress;
    slider.valueAsNumber = seconds;
    slider.setAttribute('aria-valuetext', `${position.textContent}, ${Math.round(progress * 100)}%`);
    played.style.setProperty('--played', `${seconds / total * 100}%`);
    frame(index, progress);
  }
  function go(i: number, t = 0) {
    if (disposed || !steps[i]) return;
    element.hidden = false;
    holdMs = 0;
    index = i;
    position.textContent = `Step ${i + 1} of ${steps.length}`;
    title.title = title.textContent = steps[i].title;
    hideWarning();
    warning.textContent = steps[i].warning || '';
    caution.hidden = !steps[i].warning;
    button('change').disabled = false;
    prev.disabled = i === 0;
    next.disabled = i === steps.length - 1;
    last = performance.now();
    if (playing) narrate(); else silence();
    render(t);
  }
  function showPlay() {
    const label = playing ? 'Pause' : 'Play';
    play.setAttribute('aria-label', label);
    play.title = `${label} · R: Replay step · A: Auto-advance (${auto ? 'on' : 'off'})`;
    play.innerHTML = icon(playing ? 'pause' : 'play');
  }
  function pause() {
    cancelAnimationFrame(raf);
    playing = false;
    silence();
    showPlay();
  }
  function tick(now: number) {
    if (!playing || disposed) return;
    const delta = Math.max(0, now - last) / 1000;
    last = now;
    if (holdMs > 0) {
      holdMs = Math.max(0, holdMs - delta * 1000);
      if (!auto) pause();
      else if (!holdMs) go(index + 1);
    } else {
      render(progress + delta / durations[index]);
      if (progress === 1) {
        if (auto && index + 1 < steps.length) holdMs = 1000;
        else pause();
      }
    }
    if (playing) raf = requestAnimationFrame(tick);
  }
  function start(replay = false) {
    if (disposed || !steps.length) return;
    if (index < 0) go(0);
    cancelAnimationFrame(raf);
    if (replay) holdMs = 0;
    if (replay || (progress === 1 && !holdMs)) render(0);
    playing = true;
    showPlay();
    if (!holdMs) narrate();
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }
  showPlay();
  play.onclick = () => playing ? pause() : start();
  prev.onclick = () => go(index - 1);
  next.onclick = () => go(index + 1);
  button('change').onclick = () => { pause(); change(index); };
  slider.oninput = () => {
    pause();
    const seconds = slider.valueAsNumber;
    const end = times.findIndex(time => time > seconds);
    const i = end < 0 ? steps.length - 1 : end - 1;
    go(i, (seconds - times[i]) / durations[i]);
  };
  element.onkeydown = event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    const key = event.key.toLowerCase();
    if (key === 'escape' && !warning.hidden) hideWarning();
    else if (key === 'r') start(true);
    else if (key === 'a') { auto = !auto; showPlay(); }
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  function dispose() {
    disposed = true;
    pause();
    hideWarning();
    observer.disconnect();
    element.remove();
  }
  return { element, go, start, pause, dispose };
}
