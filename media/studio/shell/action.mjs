import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {writeFile} from 'node:fs/promises';
const here=fileURLToPath(new URL('.',import.meta.url));
const {chromium}=createRequire(resolve(here,'../../../../werk/apps/desktop/package.json'))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND']});
const plates={
  "air": [
    "Kestrel • Flow & heat",
    "Where does the airflow change at 20 m/s?",
    "Trace flow over 115 parts",
    "I compared the **pressure map** with the streamlines at 4°. The blades are fixed, so the plot excludes prop wash.",
    "What if each drive loses 10 W?",
    "Compare 5 W and 10 W",
    "The bell top rises from **61 °C to 87 °C** in this model. The wing stays at 35 °C."
  ],
  "rack": [
    "Power rack • Spotters",
    "Will this rack fit under a 2.3 m ceiling?",
    "Measure the assembled rack",
    "The assembled height is **2,160.5 mm**. Ceiling clearance is **139.5 mm**.",
    "Where does it flex under 200 kg?",
    "Inspect the spotter load case",
    "The side frame takes half the load. Peak deflection is **0.059 mm** at the spotter. Not a load rating."
  ],
  "sat": [
    "SAT RX • USB-C",
    "Check the antenna pattern at 1.694 GHz.",
    "Match the RF field run",
    "The saved field has **1,813 samples**. Peak gain is **2.37 dBi**.",
    "Does the link close?",
    "Check the receiver link budget",
    "No. The simulated margin is **−15.35 dB**. Check cable loss and antenna alignment next."
  ],
  "bench": [
    "Pico W • Assembly",
    "Make me a guide for fitting the headers.",
    "Match PCB and pin rows",
    "I split the build into **three steps**. Start with the two headers, then lower the board onto them.",
    "Check the spacing before I solder.",
    "Measure row spacing",
    "The two rows are **17.78 mm apart**. Check that both are seated flush before soldering."
  ],
  "build": [
    "Husky • Wheel fit",
    "Make an assembly sequence for the rover.",
    "Locate four wheel centers",
    "I grouped the **four wheels** into one step so you can compare both sides.",
    "Show me the axle alignment.",
    "Check each wheel approach",
    "Each hub moves along its axle. The **top rail** goes on next."
  ],
  "drive": [
    "Husky • Drive test",
    "The rover moves sideways. Align it with the aisle.",
    "Check the forward axis",
    "I set the CAD heading to **90°**. The front bumper now points down the aisle.",
    "Drive straight, then stop.",
    "Track speed and heading",
    "The rover covered **1.23 m** with no change in heading. Speed returned to **0.0 m/s**."
  ],
  "lift": [
    "Kestrel • Lift test",
    "Separate the lift rotors from the cruise prop.",
    "Identify all five rotor axes",
    "The four vertical rotors handle lift. The rear propeller faces aft.",
    "Try a vertical climb, then release.",
    "Track height in Try it",
    "The simulated climb levels off near **5.4 m**. This uses assumed parameters, not flight data."
  ]
};
const fixture=await (await import('node:fs/promises')).readFile(resolve(here,'fixture.js'),'utf8');
try {for(const [name,[label,q,tool,a,q2,tool2,a2]] of Object.entries(plates)) {
  if(process.argv[2] && name!==process.argv[2]) continue;
  const context=await browser.newContext({viewport:{width:1920,height:1080},colorScheme:'dark',serviceWorkers:'block',deviceScaleFactor:1});
  const origin='https://studio.invalid';
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin || !/^\/(?:assets\/[a-zA-Z0-9_.-]+)?$/.test(url.pathname)) return route.abort();
    const path=resolve(here,'.bundle',url.pathname.slice(1)||'index.html');
    await route.fulfill({path}).catch(()=>route.abort());
  });
  await context.routeWebSocket('**/*',socket=>socket.close());
  await context.addInitScript({content:fixture.replace('durationMs:8000','durationMs:events.length<6?12000:6000').replace('function turn(question,reply)', 'function turn(question,title,reply)').replace("    add({type:'assistant.delta',text:reply});", `    const callId='demo'+events.length;
    add({type:'tool.started',tool:'run_script',input:{title},callId});
    add({type:'tool.finished',ok:true,callId,output:'',summary:title});
    add({type:'assistant.delta',text:reply});`).replace('Industrial arm',label).replace('Bearing study','Spacecraft bus').replace('Encoder mount','Thermal response').replace('Prototype BOM','Board outline').replace('Motor driver PCB','Robot workcell').replace(/  turn\('Open the industrial[\s\S]*?  const data =/, '  turn(...'+JSON.stringify([q,tool,a])+');turn(...'+JSON.stringify([q2,tool2,a2])+');\n  const data =')});
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',msg=>{if(msg.type()==='error')console.log(msg.text().slice(0,520))});
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const panel = page.locator('iframe[title="3D Build"]');
  await panel.waitFor({timeout:5000});
  // Capture-only override: the desktop resize handle normally stops at 640 CSS px.
  await panel.evaluate(frame=>frame.closest('aside').style.setProperty('width','1201px','important'));
  await page.getByText(q,{exact:false}).first().waitFor();
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))));
  await page.evaluate(()=>document.fonts.ready);
  const rect=await panel.boundingBox();
  const text=await page.locator('body').innerText();
  for(const phrase of [label,q,q2]) {
    if(!text.includes(phrase)) throw new Error('Missing visible text: '+phrase);
  }
  if(errors.length || !rect || rect.width<1100 || rect.height<750) throw new Error(JSON.stringify({errors,rect}));
  for (const row of await page.getByText(/^Worked for/).all()) await row.click();
  await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).map(a=>a.finished.catch(()=>{}))));
  for (const row of await page.getByText(/^Completed 1 step/).all()) await row.click();
  await page.mouse.move(0,0);
  await page.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.effect?.getTiming().iterations===1).map(a=>a.finished.catch(()=>{}))));
  const boxes=await page.evaluate(values=>values.map(s=>{
    const e=Array.from(document.querySelectorAll('body *')).filter(e=>e.textContent.includes(s)&&e.getBoundingClientRect().width>0).pop();
    if(!e)return null; const {x,y,width,height}=e.getBoundingClientRect();return [x,y,width,height];
  }),[q,tool,a.split('**')[0].trim()||'The',q2,tool2,a2.split('**')[0].trim()]);
  await writeFile(resolve(here,'../../action/'+name+'-chat.json'),JSON.stringify(boxes));
  const plate=await page.screenshot({animations:'disabled',caret:'hide'});
  // A white pass in just the demo iframe measures the native anti-aliased corner coverage.
  const iframe=await (await panel.elementHandle()).contentFrame();
  await iframe.evaluate(()=>{document.documentElement.style.background='#fff'});
  const white=await page.screenshot({animations:'disabled',caret:'hide',clip:rect});
  const canvasPage=await context.newPage();
  const overlay=await canvasPage.evaluate(async ({plate,white,rect})=>{
    const {x,y,width,height}=rect;
    const canvas=document.createElement('canvas');
    canvas.width=1920;canvas.height=1080;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    async function draw(s,x,y){const img=new Image();img.src='data:image/png;base64,'+s;await img.decode();ctx.drawImage(img,x,y)}
    await draw(plate,0,0);
    const patch=ctx.getImageData(x,y,width,height);
    await draw(white,x,y);
    const bright=ctx.getImageData(x,y,width,height).data;
    const base=[21,23,27];
    const px=patch.data;
    let covered=0;
    for(let i=0;i<px.length;i+=4){
      const a=Math.max(0,Math.min(1,1-(bright[i]-px[i])/(255-base[0])));
      if(a>0) covered++;
      for(let k=0;k<3;k++) px[i+k]=a?(px[i+k]-(1-a)*base[k])/a:0;
      px[i+3]=Math.round(a*255);
    }
    if(covered>150) throw new Error('Unexpected obstruction in panel: '+covered+' pixels');
    ctx.putImageData(patch,x,y);
    return canvas.toDataURL().split(',')[1];
  },{plate:plate.toString('base64'),white:white.toString('base64'),rect});
  await Promise.all([
    writeFile(resolve(here,'../../action/'+name+'-full.png'),plate),
    writeFile(resolve(here,'../../action/'+name+'-plate.png'),Buffer.from(overlay,'base64')),
    writeFile(resolve(here,'../../action/'+name+'-rect.json'),JSON.stringify(rect,null,2)+'\n')
  ]);
  console.log('Verified demo chat and 3D Build insert:',rect);
await context.close();}} finally { await browser.close(); }
