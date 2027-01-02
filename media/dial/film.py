from playwright.sync_api import sync_playwright
from pathlib import Path
import mimetypes,sys
base=Path(__file__).resolve().parent
ui=base.parents[1]/'dist/ui'
def serve(r):
    url=r.request.url
    if not url.startswith('https://demo.invalid/'):return r.abort()
    path=(ui/url.split('invalid/')[1]).resolve()
    if path.parent==ui/"guide": path=ui.parent/"build-it"/path.name
    if not path.is_relative_to(ui.parent) or not path.is_file():return r.abort()
    data=path.read_bytes()
    if path.name=='viewer-app.js': data=data.split('/* ── Boot'.encode())[0]+(base/'demo.js').read_bytes()
    if path.name=='viewbar.js':data=data.replace(b'        openContextMenu,',b'        demo:(v)=>{Object.assign(s,v);applySection();viewport.setExplode(s.explode);render()},openContextMenu,')
    if path.name=='build-player.js':data=data.replace(b'    showParts(false);',b'    showParts(false);window.tr=transport;')
    if path.name=='try-mode.js': data=data.replace(b'frame = requestAnimationFrame(animate);',b'window.drive=()=>animate(last+1000/24);window.cam={camera,controls};')
    r.fulfill(body=data,content_type=mimetypes.guess_type(path)[0] or 'application/octet-stream')
with sync_playwright() as pw:
    b=pw.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking','--enable-unsafe-swiftshader'])
    p=b.new_page(color_scheme='dark',viewport={'width':1280,'height':720},service_workers='block')
    p.route('**/*',serve);p.add_init_script('window.n8nWerkMod={context:{},rpc:async()=>({})}')
    p.on('pageerror',lambda e: print(e.stack,flush=True));p.on('console',lambda m: print(m.text[:150]) if m.type=='error' else None)
    from PIL import Image
    def load(k):
        p.goto('about:blank');p.goto('https://demo.invalid/viewer.html#'+k);p.wait_for_function('!!window.vp',timeout=7000)
    def snap(n):
        p.screenshot(path=base/(n+'.png'));im=Image.open(base/(n+'.png'));im.resize((640,360)).save(base/(n+'-sm.png'))
    out=base/'shots';out.mkdir(exist_ok=True)
    def shoot(k,n,action):
        print(k,flush=True)
        for i in range(n):
            p.evaluate('(t)=>{'+action+'}',i/(n-1));p.screenshot(path=out/f'{k}{i:03}.jpg',quality=96,timeout=12000)
    for k in sys.argv[1:]:
        load({"drive":"rover","fly":"drone"}.get(k,k));p.evaluate('''window.orbit=(a,e,d,z=0)=>vp.setCameraPose({eye:[d*Math.sin(a)*Math.cos(e),-d*Math.cos(a)*Math.cos(e),z+d*Math.sin(e)],target:[0,0,z]})''')
        if k=='dial':
            shoot('dial',36,'orbit(-1+t*1.65,1.25-.7*t,148+50*t,4)')
            shoot('exp',60,'let v=.95*(.5-.5*Math.cos(Math.PI*t));bar.demo({openTool:"explode",explode:v});vp.floorMesh.visible=false;orbit(.65+t,.55-.37*t,198+280*v,4)')
            shoot('cut',48,'bar.demo({explode:0,openTool:"section",section:{active:true,axis:"x",offset:.95-.62*t,flipped:false}});vp.floorMesh.visible=false;orbit(.93+t*.85,.42,184,4)')
        if k=='sat':shoot(k,36,'orbit(-.65+1.15*t,.52+.4*t,333-63*t)')
        if k=='fan':shoot(k,24,'orbit(-1+t*2,.55+.94*t,220+29*t)')
        if k=='rover':shoot(k,36,'orbit(-1.2+t*1.6,.28+.43*t,920+200*t,70)')
        if k=='drone':shoot(k,36,'orbit(-.85+t*1.9,1.25-.87*t,1050-154*t)')
        if k=='rf':
            p.evaluate('rf();document.querySelector("#rf-tog-anim").click()');shoot(k,60,'orbit(-1.35+2.55*t,.16+.48*t,305,57)')
        if k=='build':
            p.evaluate('mode("build")');p.wait_for_function('!!window.tr');p.evaluate('tr.go(3,.9)');p.wait_for_timeout(1300)
            for j in [3,5,7]:shoot('step'+str(j),36,f'tr.go({j},.05+t*.94);vp.camera.zoom=.76;vp.camera.updateProjectionMatrix();vp.dirty=true')
        if k in ['drive','fly']:
            p.evaluate('mode("try")');p.wait_for_function('!!window.drive',timeout=12000);p.evaluate('drive()');p.wait_for_timeout(550)
            p.keyboard.down('w' if k=='drive' else 'r')
            shoot(k,72,'''let {camera,controls}=cam,a=t<.5?.4-t*1.45:2.4-t*1.2;
            camera.position.set(Math.sin(a),t<.5?.32:.23,Math.cos(a)).multiplyScalar(t<.5?1.08:.85).add(controls.target);drive()''')
            p.keyboard.up('w' if k=='drive' else 'r');p.evaluate('mode("editor")')
    p.goto('about:blank');b.close()
