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
    if path.name in ['arm.glb','rover.glb','dog.glb','iiwa.glb','car.glb']:path=base/path.name
    if not (path.is_relative_to(ui.parent) or path.parent==base) or not path.is_file():return r.abort()
    data=path.read_bytes()
    if path.name=='viewer.html':data=data.replace(b'<html lang="en">',b'<html lang="en" data-color-mode="dark">')
    if path.name=='viewer-app.js': data=data.split('/* ── Boot'.encode())[0]+(base/'demo.js').read_bytes()
    if path.name=='viewbar.js':data=data.replace(b'        openContextMenu,',b'        demo:(v)=>{Object.assign(s,v);applySection();viewport.setExplode(s.explode);render()},openContextMenu,')
    if path.name=='build-player.js':data=data.replace(b'    showParts(false);',b'    showParts(false);window.tr=transport;')
    if path.name=='try-mode.js': data=data.replace(b'frame = requestAnimationFrame(animate);',b'window.drive=()=>animate(last+1000/24);window.cam={camera,controls};')
    r.fulfill(body=data,content_type=mimetypes.guess_type(path)[0] or 'application/octet-stream')
with sync_playwright() as pw:
    b=pw.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking','--enable-unsafe-swiftshader'])
    p=b.new_page(color_scheme='dark',viewport={'width':1200,'height':996},service_workers='block')
    p.route('**/*',serve);p.add_init_script('window.n8nWerkMod={context:{},rpc:async()=>({})}')
    p.on('pageerror',lambda e: print(e.stack,flush=True));p.on('console',lambda m: print(m.text[:150]) if m.type=='error' else None)
    from PIL import Image
    def load(k):
        p.goto('about:blank');p.goto('https://demo.invalid/viewer.html#'+k);p.wait_for_function('!!window.vp',timeout=24000)
    def snap(n):
        p.screenshot(path=base/(n+'.png'));im=Image.open(base/(n+'.png'));im.resize((640,360)).save(base/(n+'-sm.png'))
    out=base/'shots';out.mkdir(exist_ok=True)
    def shoot(k,n,action):
        print(k,flush=True)
        for i in range(n):
            p.evaluate('(t)=>{'+action+'}',i/(n-1));p.screenshot(path=out/f'{k}{i:03}.jpg',quality=96,timeout=12000)
    for k in sys.argv[1:]:
        load('rover' if k in ['build','drive'] else k)
        if k=='arm':
            shoot('intro',48,'orbit(1.06-t*.83,.48-.23*t,2.15-.15*t)')
            p.evaluate("document.querySelector('[data-tool=measure]').click()")
            shoot('measure',48,'orbit(.23-t*.77,.25+.16*t,2.19+.17*t)')
        if k=='iiwa':
            shoot('joint',24,'orbit(-.58+t*.94,.21+.05*t,1.88+.36*t)')
            shoot('cut',48,'bar.demo({openTool:"section",section:{active:true,axis:"y",offset:.07+.36*t,flipped:true}});orbit(.36+t*.55,.26+.1*t,2.28,-.01,0,.061)')
        if k=='dog':
            shoot('dog',36,'orbit(-1.98+t*.84,.29+.16*t,1.92-.17*t)')
            shoot('expand',60,'let v=.64*(.5-.5*Math.cos(t*3.14159));bar.demo({openTool:"explode",explode:v});vp.floorMesh.visible=false;orbit(-1.14+t*.43,.45-.1*t,1.75+1.6*v)')
        if k=='rover':
            shoot('rover',36,'orbit(1.29-t*.91,.45+.27*t,2.16-.2*t)')
        if k=='build':
            p.evaluate('mode("build")');p.wait_for_function('!!window.tr',timeout=10000);p.evaluate('tr.go(6,.45)');p.wait_for_timeout(1200)
            for i,a in [(6,.32),(7,1.08),(9,-.52)]:
                p.evaluate(f'bench({i},.1,{a},2.36,.13)');p.wait_for_timeout(400)
                shoot('step'+str(i),36,f'bench({i},.07+.925*t,{a}+.21*t,2.36-.16*t,.13)')
        if k=='drive':
            p.evaluate('mode("try")');p.wait_for_function('!!window.drive',timeout=18000);p.evaluate('drive()');p.wait_for_timeout(500);p.keyboard.down('w')
            for i,a in enumerate([.53,-1.05,2.75]):
                if i==1:p.keyboard.down('d')
                if i==2:p.keyboard.up('d')
                shoot('try'+str(i),36,f'''let {{camera,controls}}=cam,a={a}+(t-.5)*.72;
                camera.position.set(Math.sin(a),{[.33,.21,.42][i]},Math.cos(a)).multiplyScalar({[1.83,1.46,1.8][i]}-.16*t).add(controls.target);drive()''')
            p.keyboard.up('w')
    p.goto('about:blank');b.close()
