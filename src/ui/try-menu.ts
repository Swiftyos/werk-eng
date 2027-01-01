// Keep the selects as the model's source of truth. Only the open menu needs rows.
export function tryMenus(host:HTMLElement, camera:string, chevron:string, check:string) {
  const list=document.createElement('div');
  list.className='try-list';
  list.id='try-options';
  list.popover='manual';
  list.setAttribute('role','listbox');
  host.append(list);
  const controls=Array.from(host.querySelectorAll('select'),select=>{
    const name=select.getAttribute('aria-label') || select.closest('label')!.firstChild!.textContent!.trim();
    select.hidden=true;
    const button=document.createElement('button');
    button.type='button';
    button.className='try-picker';
    button.setAttribute('role','combobox');
    button.setAttribute('aria-label',name);
    button.setAttribute('aria-controls',list.id);
    button.setAttribute('aria-expanded','false');
    button.innerHTML=(select.id==='try-view'?camera:'')+'<span></span>'+chevron;
    select.after(button);
    const label=select.closest('label');
    if (label) {
      button.id=select.id+'-picker';
      label.htmlFor=button.id;
      label.before(select);
    }
    return {select,button,name,text:button.querySelector('span')!};
  });
  type Control=typeof controls[number];
  let open:Control|undefined, index=0, prefix='', typedAt=0, anchor='';
  function close() {
    if (!open) return;
    open.button.setAttribute('aria-expanded','false');
    open.button.removeAttribute('aria-activedescendant');
    open=undefined;
    list.hidePopover();
    list.replaceChildren();
  }
  function position() {
    if (!open) return;
    const r=open.button.getBoundingClientRect();
    const key=[r.left,r.top,r.width,r.height,innerWidth,innerHeight].join(':');
    if (key===anchor) return;
    anchor=key;
    const clip=open.button.closest('.try-scroll')?.getBoundingClientRect();
    if (!r.width || (clip && (r.bottom<=clip.top || r.top>=clip.bottom))) return close();
    const width=Math.min(innerWidth-16,Math.max(r.width,open.select.id==='try-part'?300:206));
    const above=r.top-14, below=innerHeight-r.bottom-14;
    list.style.width=width+'px';
    list.style.left=Math.max(8,Math.min(r.right-width,innerWidth-width-8))+'px';
    const up=below<Math.min(380,list.scrollHeight+2) && above>below;
    list.style.maxHeight=Math.max(0,Math.min(380,up?above:below))+'px';
    list.style.top=Math.max(8,up?r.top-6-list.offsetHeight:r.bottom+6)+'px';
    highlight(index);
  }
  function highlight(i:number) {
    if (!open) return;
    list.children[index]?.classList.remove('is-current');
    index=i;
    const row=list.children[i] as HTMLElement;
    row.classList.add('is-current');
    open.button.setAttribute('aria-activedescendant',row.id);
    // Only scroll the popup, never the inspector or the page behind it.
    if (row.offsetTop<list.scrollTop+5) list.scrollTop=row.offsetTop-5;
    else if (row.offsetTop+row.offsetHeight>list.scrollTop+list.clientHeight-5)
      list.scrollTop=row.offsetTop+row.offsetHeight-list.clientHeight+5;
  }
  function show(c:Control) {
    close();
    open=c; index=Math.max(0,c.select.selectedIndex); prefix=anchor='';
    c.button.focus({preventScroll:true});
    c.button.setAttribute('aria-expanded','true');
    list.setAttribute('aria-label',c.name);
    list.replaceChildren(...Array.from(c.select.options,(option,i)=>{
      const row=document.createElement('div');
      row.id='try-option-'+i;
      row.setAttribute('role','option');
      row.setAttribute('aria-selected',String(option.selected));
      row.textContent=option.label;
      if (option.selected) row.insertAdjacentHTML('beforeend',check);
      row.onclick=()=>choose(i);
      return row;
    }));
    list.showPopover();
    position();
  }
  function choose(i:number) {
    if (!open) return;
    const {select,button}=open;
    close();
    button.focus({preventScroll:true});
    if (select.selectedIndex===i) return;
    select.selectedIndex=i;
    for (const type of ['input','change']) select.dispatchEvent(new Event(type,{bubbles:true}));
    sync();
  }
  function sync() {
    for (const c of controls) {
      const value=c.select.options[c.select.selectedIndex]?.label || '—';
      if (c.text.textContent!==value) {
        c.text.textContent=value;
        c.button.title=c.name+': '+value;
        if (open===c) close();
      }
      const disabled=c.select.disabled || !c.select.length;
      if (disabled!==c.button.disabled) c.button.disabled=disabled;
    }
    if (open) position();
  }
  const events=new AbortController(), {signal}=events;
  for (const c of controls) {
    c.button.addEventListener('click',()=>open===c?close():show(c),{signal});
    c.button.addEventListener('keydown',e=>{
      if (['ArrowUp','ArrowDown','Home','End'].includes(e.key)) {
        e.preventDefault(); show(c);
        if (e.key==='Home' || e.key==='End') highlight(e.key==='Home'?0:list.childElementCount-1);
      }
    },{signal});
  }
  // Capture before the drive shortcuts so typeahead cannot move the model.
  window.addEventListener('keydown',e=>{
    if (!open || e.ctrlKey || e.metaKey) return;
    if (e.key==='Tab') return close();
    e.stopImmediatePropagation();
    e.preventDefault();
    const n=list.childElementCount;
    switch (e.key) {
      case 'Escape': return close();
      case 'Enter': case ' ': return choose(index);
      case 'Home': return highlight(0);
      case 'End': return highlight(n-1);
      case 'ArrowDown': return highlight(Math.min(index+1,n-1));
      case 'ArrowUp': return highlight(Math.max(index-1,0));
    }
    if (e.key.length!==1) return;
    prefix=(e.timeStamp-typedAt<650?prefix:'')+e.key.toLowerCase();
    typedAt=e.timeStamp;
    for (let i=0;i<n;i++) {
      const j=(index+i+Number(prefix.length===1))%n;
      if (list.children[j].textContent?.toLowerCase().startsWith(prefix)) return highlight(j);
    }
  },{capture:true,signal});
  list.onmousedown=e=>e.preventDefault();
  function outside(e:Event) {
    const target=e.target as Node;
    if (open && !open.button.contains(target) && !list.contains(target)) close();
  }
  document.addEventListener('pointerdown',outside,{signal,capture:true});
  document.addEventListener('focusin',outside,{signal,capture:true});
  window.addEventListener('blur',close,{signal});
  sync();
  return {sync,dispose(){events.abort();close();list.remove();}};
}
