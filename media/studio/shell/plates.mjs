import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {writeFile} from 'node:fs/promises';
const here=fileURLToPath(new URL('.',import.meta.url));
const {chromium}=createRequire(resolve(here,'../../../../werk/apps/desktop/package.json'))('playwright-core');
const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND']});
const plates={
 arm:['Panda • Gripper inspection','Open the Panda in 3D Build.','The assembly is open. The hand and both fingers are separate parts.','Show me its overall dimensions.','Use **Measure** to see the width, depth and height of the current pose.'],
 iiwa:['iiwa • Joint section','Can we cut through the arm?','Open **Section** in 3D Build and choose the Y axis.','I want to see how the links meet.','Drag the plane through the elbow. The colored faces show where it cuts through each mesh.'],
 dog:['Laikago • Leg assembly','Separate the legs from the chassis.','Use **Explode** in 3D Build to spread the links apart.','What am I looking at?','Each leg has three parts in this model:\n\n- Hip motor\n- Upper leg\n- Lower leg'],
 build:['Husky • Assembly guide','Walk me through the rover assembly.','Open **Build it** to see the placement sequence.','Can I pause at the top plate?','Yes. Select the top plate in **Steps** and drag the playhead to inspect its position.'],
 drive:['Husky • Warehouse run','Put the rover in a warehouse.','The warehouse is open in **Try it**.','How do I drive it?','Use **W** and **S** to drive and **A** and **D** to steer. Drag to orbit while it moves.']};
const fixture=await (await import('node:fs/promises')).readFile(resolve(here,'fixture.js'),'utf8');
try {for(const [name,[label,q,a,q2,a2]] of Object.entries(plates)) {
  const context=await browser.newContext({viewport:{width:1920,height:1080},colorScheme:'dark',serviceWorkers:'block',deviceScaleFactor:1});
  const origin='https://studio.invalid';
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin || !/^\/(?:assets\/[a-zA-Z0-9_.-]+)?$/.test(url.pathname)) return route.abort();
    const path=resolve(here,'.bundle',url.pathname.slice(1)||'index.html');
    await route.fulfill({path}).catch(()=>route.abort());
  });
  await context.routeWebSocket('**/*',socket=>socket.close());
  await context.addInitScript({content:fixture.replace('Industrial arm',label).replace('Motor driver PCB','Robot workcell').replace(/  turn\('Open the industrial[\s\S]*?  const data =/, '  turn(...'+JSON.stringify([q,a])+');turn(...'+JSON.stringify([q2,a2])+');\n  const data =')});
  const page=await context.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',msg=>{if(msg.type()==='error')console.log(msg.text().slice(0,520))});
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const panel = page.locator('iframe[title="3D Build"]');
  await panel.waitFor({timeout:5000});
  // Capture-only override: the desktop resize handle normally stops at 640 CSS px.
  await panel.evaluate(frame=>frame.closest('aside').style.setProperty('width','1201px','important'));
  await page.waitForTimeout(600);
  await page.evaluate(()=>document.fonts.ready);
  const rect=await panel.boundingBox();
  const text=await page.locator('body').innerText();
  for(const phrase of [label,q,q2]) {
    if(!text.includes(phrase)) throw new Error('Missing visible text: '+phrase);
  }
  if(errors.length || !rect || rect.width<1100 || rect.height<750) throw new Error(JSON.stringify({errors,rect}));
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
    writeFile(resolve(here,name+'-full.png'),plate),
    writeFile(resolve(here,name+'-plate.png'),Buffer.from(overlay,'base64')),
    writeFile(resolve(here,name+'-rect.json'),JSON.stringify(rect,null,2)+'\n')
  ]);
  console.log('Verified demo chat and 3D Build insert:',rect);
await context.close();}} finally { await browser.close(); }
