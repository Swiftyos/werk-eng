from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse
import mimetypes, json, sys
from PIL import Image
base=Path(__file__).resolve().parent
repo=base.parents[1]
ui=repo/'dist/ui'
assets={k+'.glb':repo/'projects'/k/'artifacts/latest'/(k+'.glb') for k in ['power_rack','kestrel_vtol']}
assets['power_rack.finishes.json']=repo/'projects/power_rack/power_rack.finishes.json'
assets['sat_rx_enclosure.glb']=repo/'projects/sat_rx_usbc/artifacts/latest/sat_rx_enclosure.glb'
for data in ['wind.json','loads.json','receiver.json']:assets[data]=base/data
assets['board.json']=base.parent/'variety/board.json'
assets['rover.glb']=base.parent/'studio/rover.glb'
for name in ('workshop.json','board.glb.build.json','rover.glb.build.json'):
    assets[name]=base/name

def serve(route):
    u=urlparse(route.request.url)
    if u.netloc!='demo.invalid' or u.scheme!='https':return route.abort()
    rel=u.path.lstrip('/')
    if rel in assets: path=assets[rel]
    else:
        path=(ui/rel).resolve()
        if path.parent==ui/'guide':path=ui.parent/'build-it'/path.name
        if not path.is_relative_to(ui.parent):return route.abort()
    if not path.is_file():
        if rel!='favicon.ico':print('not found',rel,flush=True)
        return route.abort()
    data=path.read_bytes()
    if path.name=='viewer.html':data=data.replace(b'<html lang="en">',b'<html lang="en" data-color-mode="dark">')
    if path.name=='viewer-app.js':data=data.split('/* ── Boot'.encode())[0]+(base/'demo.js').read_bytes()
    if path.name=='build-player.js':data=data.replace(b'    showParts(false);',b'    showParts(false);window.tr=transport;window.deskTab=benchTab;window.stepTab=stepsTab;')
    if path.name=='build-scene.js':data=data.replace(b'desk = makeBench(',b'desk = window.desk = makeBench(')
    if path.name=='try-mode.js':data=data.replace(b'frame = requestAnimationFrame(animate);',b'window.drive=()=>animate(last+1000/24); window.cam={camera,controls,body,keys,tripod:()=>{quay=true},read:()=>({...p,time,contact,gap,floor:box.min.y,camera:camera.position.toArray(),rotors:motors.count,env:env(),mode:profile()}),get};')
    route.fulfill(body=data,content_type=mimetypes.guess_type(path)[0] or 'application/octet-stream')

with sync_playwright() as pw:
    b=pw.chromium.launch(channel='chrome',headless=True,args=['--disable-background-networking','--disable-sync','--host-resolver-rules=MAP * ~NOTFOUND','--enable-unsafe-swiftshader'])
    p=b.new_page(color_scheme='dark',viewport={'width':1200,'height':996},service_workers='block',reduced_motion='reduce')
    p.route('**/*',serve);p.route_web_socket('**/*',lambda ws: ws.close());p.add_init_script('window.n8nWerkMod={context:{},rpc:async()=>({})}')
    p.on('pageerror',lambda e: print(e.stack,flush=True));p.on('console',lambda m: print(m.text[:175],flush=True) if m.type=='error' else None)
    steady='--steady' in sys.argv
    out=base/'shots'
    native='--native' in sys.argv
    if steady:out=out/'steady'
    if native:out=out/'native'
    out.mkdir(parents=True,exist_ok=True)
    ev=p.evaluate
    def load(k):
        p.goto('about:blank');p.goto('https://demo.invalid/viewer.html'+('?roll' if any(t in sys.argv for t in ('roll','tripod','aisle')) and k=='rover' else '')+'#'+k)
        if k in ('kestrel_vtol','sat_rx_enclosure','power_rack'):
            p.set_input_files('#offline-demo',assets[k+'.glb'],timeout=30000)
        p.wait_for_function('!!window.vp',timeout=150000)
        print(k,ev('dims'),flush=True)
    def snap(n):
        if steady:return
        ev('new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(()=>res(true))))')
        p.screenshot(path=base/(n+'.png'));im=Image.open(base/(n+'.png'));im.resize((540,448)).save(base/(n+'-sm.png'))
    def build(probe=False):
        ev('mode("build",'+json.dumps(probe)+')');p.wait_for_function('!!window.tr && !!window.desk',timeout=34000)
        if probe:
            (base/(ev('location.hash.slice(1)')+'-parts.json')).write_text(json.dumps(ev('partsInput'),indent=2))
        else:assert not ev('plan.generated')
    def start_try(k):
        ev('mode("try")');p.wait_for_function('!!window.drive',timeout=38000)
        if k=='rover':ev('cam.get("heading").value=90;cam.get("heading").onchange()')
        ev('cam.get("keys").click();drive()')
        print(ev('[cam.read(),cam.controls.target,cam.camera.position,cam.get("pos").textContent]'),flush=True)
    def seq(name,count,script):
        if steady:
            from steady_camera import lock_lens
            script=lock_lens(name,script)
        print(name,count,flush=True)
        for i in range(count):
            ev('({i,t})=>{'+script+'}',dict(i=i,t=i/(count-1)))
            save(name,i)
    def save(name,i):
        ev('new Promise(r=>requestAnimationFrame(()=>r(true)))')
        p.screenshot(path=out/f'{name}{i:03}.jpg',quality=97,timeout=40000)
    def film(k):
        if k=='air':
            load('kestrel_vtol')
            seq('nose',18,'orbit(-.98+.53*t,.42+.22*t,1.05+.43*t,0,-.09+.09*t,0)')
            seq('wing',42,'orbit(.87-.72*t,.79-.47*t,1.58+.12*t)')
        if k=='rack':
            load('power_rack')
            seq('iron',18,'orbit(-.79+.32*t,.23-.19*t,1.48+.4*t)')
            ev("document.querySelector('[data-tool=measure]').click()")
            seq('rack',42,'orbit(-.47+.85*t,.04+.17*t,2.22+.15*t)')
        if k in ('bench','pins'):
            load('board');build();ev('deskTab.click();desk.slideDrawer(0,0)')
            if k=='bench':seq('desk',36,'aim(0,.077,-.078,-.31+.55*t,.49+.055*t,4.79-.82*t)')
            if k=='bench':seq('drawer',24,'desk.slideDrawer(0,Math.min(1,t*1.45));aim(-.679,-.127,.382,-.46+.3*t,.19+.1*t,1.23-.36*t);if(i===17)Array.from(document.querySelectorAll(".bp-workshop .bp-pick")).find(n=>n.textContent.includes("Pin headers")).click()')
            ev('stepTab.click();tr.go(1,0)')
            seq('seat' if k=='bench' else 'pins',36,'tr.go(1,Math.min(1,t*1.24));aim(0,.008-.008*t,0,-.52+.79*t,.32+.25*t,.106+.052*t)')
        if k=='build':
            load('rover');build();ev('tr.go(1,0)')
            seq('hubs',48,'tr.go(1,Math.min(1,t*1.19));aim(-.09,.05,-.12,1.06-.57*t,.58-.23*t,3.66-1.44*t)')
            seq('rail',24,'tr.go(2,Math.min(1,t*1.19));aim(0,.11,0,-.81+.36*t,.46+.18*t,2.23-.23*t)')
        if k in ['drive','lift','roll','tripod','aisle']:
            fly=k=='lift';model='kestrel_vtol' if fly else 'rover';load(model);start_try(model)
            # Use native keys and an orbit viewpoint that follows position without changing azimuth.
            ev('''(fly)=>{const {controls,camera,body}=cam;
                camera.position.copy(controls.target);let offset=fly?[3.05,1.48,4.03]:[1.34,.52,1.22];
                offset.forEach((x,j)=>camera.position.setComponent(j,camera.position.getComponent(j)+x));controls.update();
                if(!fly){let group=body.children[0].children[0];const front=group.getObjectByName('front_bumper_link');const rear=group.getObjectByName('rear_bumper_link');
                  body.updateMatrixWorld(true);
                  const vertex=(m)=>{let a=[];m.traverse(o=>{if(o.isMesh){let pos=o.geometry.attributes.position;for(let i=0;i<pos.count;i++)a.push(controls.target.clone().fromBufferAttribute(pos,i).applyMatrix4(o.matrixWorld).z)}});return Math.min(...a)};
                  if(!(vertex(front)<vertex(rear)-.7))throw Error('check forward axis');
                }
            }''',fly)
            if k in ('tripod','aisle'):
                # Lock the native stationary camera to the centre of the run. The keyboard drives the body.
                ev('''()=>{const {controls,camera}=cam;cam.tripod();controls.target.z=-.62;
                    camera.position.copy(controls.target).add({x:2.17,y:.605,z:-.64});controls.update()}''')
            if k=='aisle':
                # Interpolate native rotation knobs rather than rounding tread angle to whole degrees.
                ev('''()=>{cam.get('rotate').step='any';window.rollingRadius=.35552312433719635/2}''')
            key='r' if fly else 'w';trace=[]
            for i in range(108):
                if i==12:p.keyboard.down(key)
                if i==(57 if fly else 86):p.keyboard.up(key)
                sample=ev('''(fly)=>{
                    const {get,keys,read}=cam;
                    if(!fly){
                        const s=get('part');const angle=(-read().z/(window.rollingRadius||.17775)*180/Math.PI+180)%360-180;
                        for(let i=0;i<s.options.length;i++)if(s.options[i].text.includes('wheel')){
                           s.selectedIndex=i;s.onchange();get('axis').value='Y';get('rotate').value=angle;get('rotate').oninput();
                        }
                    }
                    drive();const btn=document.querySelector('[data-drive='+(fly?'r':'w')+']'),r=btn.getBoundingClientRect();
                    return {...read(),keys:[...keys],lit:[...document.querySelectorAll('[data-drive].is-active')].map(b=>b.dataset.drive),hud:get('pos').textContent,button:[r.x,r.y,r.width,r.height]};
                }''',fly)
                if native:
                    expected=[key] if 12<=i<(57 if fly else 86) else []
                    assert sample['lit']==sample['keys']==expected, (i,sample)
                trace.append(sample);save(k,i)
                if i in [0,28,70,107]:print(i,sample,flush=True)
            ((out if native else base)/(k+'-trace.json')).write_text(json.dumps(trace,indent=1))
    def solver(k):
        load(dict(wind='kestrel_vtol',loads='power_rack',receiver='sat_rx_enclosure')[k]);ev('orbit(.58,.45,2.15)')
        tabs=p.locator('.sc-study-tab');print(tabs.all_text_contents(),flush=True)
        if k=='wind':
            seq('plane',48,'orbit(-1.08+.95*t,.52-.26*t,1.05+.64*(1-(1-t)**3),0,-.09*(1-t),0)')
            tabs.filter(has_text='Aerodynamics').first.click();p.wait_for_selector('.field-action');snap('flow');
            print(ev('[vp.camera.position,vp.controls.target,document.querySelector(".field-action").textContent]'),flush=True)
            seq('stream',60,'''let x=document.querySelector('.field-dock input');x.value=Math.round(x.max*t);x.dispatchEvent(new Event('input'));orbit(.87-.69*t,.57+.17*t,2.24-.17*t,0,-.03,0)''')
            tabs.filter(has_text='Heat').first.click();p.wait_for_selector('.field-action');ev("document.querySelector('.field-action').click()");snap('heat')
            print(ev('[vp.camera.position,vp.controls.target]'),flush=True)
            seq('loss',36,'''let x=document.querySelector('.field-dock input');x.value=Math.min(2,Math.floor(t*3.85));x.dispatchEvent(new Event('input'));orbit(.76-.55*t,.53+.13*t,.302-.051*t,.17334,-.215,.005)''')
        elif k=='loads':
            seq('steel',36,'orbit(-.83+.61*t,.29-.21*t,2.13+.21*t)')
            snap('steel');tabs.filter(has_text='Spotter').first.click();p.wait_for_function('readyFEA()');snap('stress');print(ev('[vp.camera.position,vp.controls.target]'),flush=True)
            seq('load',36,'orbit(1.38-.44*t,.11+.22*t,2.17-.18*t,-.203,-.01,-.018)')
            ev("document.querySelector('[data-field-mode=deflection]').click()");snap('bend')
            seq('flex',24,'orbit(.94+.31*t,.33-.14*t,1.91-.55*t,-.203,-.01,-.077)')
        elif k=='receiver':
            seq('usb',24,'orbit(1.06-.63*t,.25+.48*t,1.17+.63*t,.25*(1-t),0,0)')
            snap('usb');tabs.filter(has_text='Circuit').first.click();snap('circuit')
            seq('trace',12,"if(i==3||i==7)document.querySelector('[data-cz=in]').click()")
            tabs.filter(has_text='RF field').first.click();snap('radio');print(ev('rfInfo()'),flush=True)
            seq('lobe',48,"if(i===0)document.querySelector('#rf-tog-waves').click();orbit(.77-1.32*t,.21+.57*t,2.51-.14*t,-.205,0,0)")
    for cmd in sys.argv[1:]:
        if cmd in ('--steady','--native'):continue
        if cmd in ('wind','loads','receiver'):solver(cmd)
        else:film(cmd)
    p.goto('about:blank');b.close()
