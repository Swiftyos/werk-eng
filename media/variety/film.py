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
    if path.name in ['board.json','rf.json','sink.json','juno.glb','curves.json']:path=base/path.name
    if path.name=='field.json':path=base/'fea/field.json'
    if not (path.is_relative_to(ui.parent) or path.parent==base or path==base/"fea/field.json") or not path.is_file():return r.abort()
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
        p.screenshot(path=base/(n+'.png'));im=Image.open(base/(n+'.png'));im.resize((420,349)).save(base/(n+'-sm.png'))
    out=base/'shots';out.mkdir(exist_ok=True)
    def shoot(k,n,action):
        print(k,flush=True)
        for i in range(n):
            p.evaluate('(t)=>{'+action+'}',i/(n-1));p.screenshot(path=out/f'{k}{i:03}.jpg',quality=96,timeout=12000)
    for k in sys.argv[1:]:
        load(k);print(k,flush=True)
        if k=='juno':
            shoot('antenna',24,'orbit(.16+t*.67,.36+t*.3,.43+.38*t,-.066,-.015,.019)')
            shoot('wide',36,'orbit(.44-t*1.2,1.12+.21*t,2.07+.13*t,-.052,-.01,0)')
        if k=='link':
            shoot('metal',24,'orbit(.91-t*.65,.28,1.53+.38*t)')
            p.evaluate('fea()');shoot('stress',48,'orbit(.26-.7*t,.19+.14*t,2.32,.038,0,0)')
            p.evaluate("document.querySelector('[data-field-mode=deflection]').click()")
            shoot('bend',60,'orbit(-.44+1.05*t,.33-.17*t,2.33,.038,0,0)')
        if k=='rf':
            shoot('radio',24,'orbit(.4+.6*t,.84-.4*t,2.07+.32*t)')
            p.evaluate('pattern();vp.floorMesh.visible=false;');shoot('pattern',48,'orbit(-.84+1.6*t,.19+.56*t,9.75,0,0,-.024)')
        if k=='board':
            shoot('pins',24,'orbit(.77-t*.47,.23+.4*t,1.15+t*.65,-.004,0,0)')
            p.evaluate("document.querySelector('[data-tool=measure]').click()")
            shoot('measure',36,'orbit(.3-t*.75,.63+.54*t,1.98)')
            p.evaluate("document.querySelector('[data-tool=measure]').click()")
            shoot('parts',48,'let v=.4*(.5-.5*Math.cos(3.14159*t));bar.demo({openTool:"explode",explode:v});vp.floorMesh.visible=false;orbit(-.74+.78*t,.59-.23*t,2.05+v*.67)')
        if k=='sink':
            shoot('sink',24,'orbit(-.6+t*.96,.58-.24*t,2.11+.14*t)');p.evaluate('heat()')
            shoot('pulse',60,'''orbit(.36+t*.65,.34+.28*t,2.58,.009,0,0);document.querySelectorAll('.solver-report input').forEach(el=>{el.value=Math.round(300*t);el.dispatchEvent(new Event('input'))})''')
            load(k);shoot('slice',48,'bar.demo({openTool:"section",section:{active:true,axis:"z",offset:.96-.68*t,flipped:false}});orbit(-1.02+t*.7,.89,2.39)')
    p.goto('about:blank');b.close()
