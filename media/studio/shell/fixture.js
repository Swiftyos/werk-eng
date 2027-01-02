// Executed in a new empty incognito document, before the public renderer bundle.
(() => {
  if (window !== window.top) return;
  localStorage.setItem('rokura.panel', 'true');
  localStorage.setItem('rokura.panel.tab', JSON.stringify('mod:3d-build:viewer'));
  localStorage.setItem('rokura.panel.width', '640');
  localStorage.setItem('rokura:theme', 'dark');
  localStorage.setItem('rokura.sidebar.botsOpen', '0');
  const now = Date.now();
  const workspace = {id:'lab', name:'Motion Lab', icon:{glyph:'boxes',color:'orange',background:true},
    sources:[{kind:'folder', path:'/demo/motion-lab', id:'src', name:'motion-lab', problem:null}],
    createdAt:now-864000000, worktrees:[], cloud:null};
  const threads = ['Industrial arm','Motor driver PCB','Gearbox assembly','Bearing study','Encoder mount','Cable routing','Base plate machining','Tool changer','Limit switch bracket','Joint travel envelope','Wrist housing','Drive train layout','Prototype BOM'].map((title,i)=>({
    id:'t'+i, workspaceId:'lab', worktreeId:null, placement:'local', title, createdAt:now-864000000,
    updatedAt:now-[1,14,42,110,245,630,1520,2900,4500,5820,7260,8820,10100][i]*60000, status:'idle', archivedAt:null, unread:false, interrupted:false, failed:false
  }));
  const model = {id:'demo', name:'GPT-5.4', modelId:'gpt-5.4', providerId:'openai', providerName:'OpenAI', source:'catalog', adapter:'openai', contextWindow:256000, contextLimit:null, reasoning:null, effort:null, credentialId:null, price:null, keySource:'env'};
  const events = [];
  function turn(question,reply) {
    const add = event => events.push({sessionId:'t0',seq:events.length+1,at:now-120000+events.length*5000,...event});
    add({type:'turn.started',text:question,attachments:[]});
    add({type:'assistant.delta',text:reply});
    add({type:'turn.finished',status:'completed',usage:{inputTokens:620,outputTokens:130},durationMs:8000});
  }
  turn('Open the industrial arm in 3D Build. I want to inspect the assembly.', 'The assembly is open in **3D Build**. Start at the base and follow the load path through the shoulder, elbow and wrist.');
  turn('What should I look for at the joints?', 'Check the **shoulder and elbow** first. Rotate the view to see both sides of each joint.\n\n- Look for gaps between mating faces.\n- Check that each shaft lines up with its bearing.\n- Follow the cable path past the wrist.\n\nA motion sweep is the next step to check clearance through the full range of travel.');
  const data = {
    onFullscreenChanged(callback){callback(true); return ()=>{};}, getUsage:async()=>({entries:[]}),
    platform:'darwin', capabilities:{local:true}, movingData:false, onAppStateUpdate:null, getAppStateChanges:null, onEventBatch:null,
    getViewState:async()=>({copiedFromWindow:true}),
    getAppState:async()=>({workspaces:[workspace],threads,activeWorkspaceId:'lab',activeThreadId:'t0',activeWorktreeId:null,activePlacement:'local',placements:['local'],local:true,gitJobs:[]}),
    getSession:async()=>({workspaceId:'lab',threadId:'t0',modelLabel:model.name,modelId:model.id,contextWindow:model.contextWindow,events,queued:[],error:null}),
    getSettings:async()=>({models:[model],defaultModelId:model.id,policy:'ask',rules:[],sandbox:true,network:'allow',credentials:[],favoriteModels:[],voiceAvailableProviders:[],worktreeCopy:[],featureFlags:{mods:true},theme:'n8n',iconTheme:'n8n',telemetryEnabled:false,daytona:{}}),
    modsUiList:async()=>({panels:[{modId:'3d-build',id:'viewer',modName:'3D Build',title:'3D Build',icon:'box',mode:'html'}],railPages:[],artifacts:[],commands:[],threadBadges:[],threadMenus:[],workspaceMenus:[],worktreeMenus:[],sourceControlMenus:[],statusPills:[],composerBanners:[]}),
    modsUiRender:async()=>({kind:'html',html:'<!DOCTYPE html><html><head><style>html{background:#15171b}</style></head><body></body></html>'}),
    getTabs:async()=>[], browserTabs:async()=>[], listBots:async()=>({bots:[],groups:[],requests:[]}), takeFactoryReset:async()=>false
  };
  window.n8nWerk = new Proxy(data,{get(obj,key){
    if (Object.hasOwn(obj,key)) return obj[key];
    if (typeof key !== 'string') return undefined;
    if (key.startsWith('on')) return () => () => {};
    // No unknown method can fall through to any live service.
    return () => new Promise(()=>{});
  }});
})();
