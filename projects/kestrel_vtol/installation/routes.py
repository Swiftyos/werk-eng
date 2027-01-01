# Executed by install.py. Points include ferrule ends; AWG and bend are assumptions.
from math import acos,tan
profiles={n:dict(awg=a,diameter_mm=d,min_bend_radius_mm=r,style='round',source='Provisional envelope, not vendor data') for n,a,d,r in [('main',8,7,28),('drive',12,4.6,16),('logic',24,1.5,6),('rf',28,2,8)]}
ports,connectors,wires,rows={}, {}, [], []
red,black,signal,ret='#EC3345','#121518','#72EC9A','#A7BBCE'
def line(g,src,dst,net,col,kind,path):
    n=f'W{len(wires)+1:02d}_{net}'
    prof=profiles[kind]; r=prof['diameter_mm']/2; bend=prof['min_bend_radius_mm']
    for endpoint,pt in [(src,path[0]),(dst,path[-1])]:
        assert endpoint not in ports
        ports[endpoint]=dict(position_mm=list(pt),net=net)
        ref,pin=endpoint.split('.')
        connectors.setdefault(ref,dict(type='Mock interface',pins=[]))['pins'].append(pin)
    wires.append({'id':n,'from':src,'to':dst,'type':kind,'net':net,'color':col,'route':dict(mode='explicit',via=[list(x) for x in path[1:-1]])})
    pts=[V(*x) for x in path]; start=pts[0]; edges=[]
    for a,c,e in zip(pts,pts[1:],pts[2:]):
        u,v=(c-a).normalized(),(e-c).normalized()
        theta=acos(max(-1,min(u.dot(v),1)))
        if theta<1e-5: continue
        t=bend*tan(theta/2)
        s,h=c-u*t,c+v*t
        assert (s-start).dot(u)>0 and (e-h).dot(v)>0,(n,path,t)
        middle=c+(v-u).normalized()*(bend/math.cos(theta/2)-bend)
        edges.extend([cq.Edge.makeLine(start,s),cq.Edge.makeThreePointArc(s,middle,h)])
        start=h
    edges.append(cq.Edge.makeLine(start,pts[-1]))
    spine=cq.Wire.assembleEdges(edges)
    tangent=(pts[1]-pts[0]).normalized()
    tube=cq.Workplane(cq.Plane(pts[0],normal=tangent)).circle(r).sweep(spine).val()
    put(n,tube,col,g,'fabricated',f'{src} → {dst} · {spine.Length():.1f} mm CL only')
    # Ferrules surround insulation at both ends; keyed blocks shown separately.
    ends=[]
    for endpoint,pt,axis in [(src,pts[0],tangent),(dst,pts[-1],(pts[-2]-pts[-1]).normalized())]:
        depth=min(r+.65,spine.Length()*.45)
        ports[endpoint]["position_mm"]=list((pt+axis*depth).toTuple())
        ends.append(cyl(pt,r+.35,depth,axis).cut(cyl(pt,r,depth,axis)))
    contacts.setdefault(g,[]).extend(ends)
    rows.append([n,src,dst,net,kind,col,prof['awg'],2*r,bend,round(spine.Length(),2)])
contacts={}
for j,(net,col) in enumerate([('POS',red),('NEG',black)]):
    x=8*(2*j-1)
    line('Main leads','BAT.'+net,'ISO.IN'+net,'PACK_'+net,col,'main',[(x,-220,307),(x,-193,307)])
    line('Main leads','ISO.OUT'+net,'BUS.IN'+net,'BUS_'+net,col,'main',[(x,-133,304),(x,-45,304)])
    line('Logic supply','BUS.REG'+net,'BEC.IN'+net,'BUS_'+net,col,'logic',[(-32,-32+j*4,270),(-41-j*4,-32+j*4,270),(-41-j*4,-59,270)])
    line('Logic supply','BEC.OUT'+net,'FC.'+net,['V5','GND'][j],col,'logic',[(-31,-84+j*4,269),(-28,-84+j*4,269)])
for i,(side,kx) in enumerate([('port',-1),('starboard',1)]):
    for j,(station,ky) in enumerate([('front',-1),('rear',1)]):
        m=str(1+2*i+j); y=ky*35; x=kx*b; my=-455 if ky<0 else 475
        module('ESC_'+m+'_'+side+'_'+station,(445*kx,y,380),(70,32,18),navy,'Speed controls')
        batch('Heatsink_'+m,[block((kx*(418+6*z),y,391),(3,28,4),.8) for z in range(10)],alloy,'Speed controls')
        printed('Comb_'+m,comb,(235*kx,y,375),'comb')
        put('Header_'+m,block((406*kx,y,381),(8,23,12),1),gold,'Speed controls')
        for q,(tag,col) in enumerate([('POS',red),('NEG',black)]):
            yy=y+(2*q-1)*6.5
            line('Feed '+m,'BUS.'+m+tag,'ESC'+m+'.'+tag,'BUS_'+tag,col,'drive',[(32*kx,yy,280),(53*kx,yy,280),(53*kx,yy,381),(402*kx,yy,381)])
            yy=y+(2*q-1)*1.3
            xx=kx*(23-6*j-3*q)
            line('Feed '+m,'FC.S'+m+str(q),'ESC'+m+'.S'+str(q),('PWM' if q==0 else 'REF')+m,[signal,ret][q],'logic',[(xx,-69,283),(xx,-69,384),(xx,yy,384),(402*kx,yy,384)])
        for q,col in enumerate([gold,'#488EFF','#C74FE9']):
            tag='UVW'[q]; xx=x+(q-1)*6
            line('Phase '+m,'ESC'+m+'.'+tag,'M'+m+'.'+tag,tag+m,col,'drive',[(kx*480,y-ky*(q-1)*6,380),(xx,y-ky*(q-1)*6,380),(xx,y-ky*(q-1)*6,332),(xx,my,332),(xx,my,358)])
module('ESC_5_cruise',(0,160,300),(44,76,22),navy,'Speed controls')
batch('Heatsink_5',[block((0,130+6*z,313),(38,3,4),.8) for z in range(11)],alloy,'Speed controls')
for j,tag in enumerate(['POS','NEG']):
    x=(2*j-1)*9
    line('Feed 5','BUS.5'+tag,'ESC5.'+tag,'BUS_'+tag,[red,black][j],'drive',[(x,45,280),(x,60,280),(x,107,300),(x,122,300)])
    x=3*(2*j-1)
    line('Feed 5','FC.S5'+str(j),'ESC5.S'+str(j),['PWM5','REF5'][j],[signal,ret][j],'logic',[(x,-64,283),(x,-64,325),(x,70,325),(x,105,305),(x,122,305)])
for q,col in enumerate([gold,'#488EFF','#C74FE9']):
    tag='UVW'[q]; x=(q-1)*7
    line('Phase 5','ESC5.'+tag,'M5.'+tag,tag+'5',col,'drive',[(x,198,300),(x,312,300)])
for j,(tag,col) in enumerate([('V5',red),('GND',black),('TX',signal),('RX','#F7E99B')]):
    mate={'TX':'RX','RX':'TX'}.get(tag,tag)
    for ref in ('RC','GPS','CAM'):
        net=tag if j<2 else ref+'_FC_'+tag
        if ref=='RC':
            path=[(28,-93+j*4,268),(31,-93+j*4,268)]
        elif ref=='GPS':
            x=-23+j*3
            path=[(x,-106,276),(x,-119,276),(x,-119,345),(x,-190,345),(x,-190,357)]
        else:
            x=-5+j*3
            path=[(x,-106,266),(x,-124,266),(x,-124,227),(x,-532,227),(x,-532,217)]
        line('Payload links','FC.'+ref+tag,ref+'.'+mate,net,col,'logic',path)
line('Payload links','RC.RF','ANT.FEED','COAX','#F3EED1','rf',[(43,-101,268),(43,-121,268),(61,-121,268),(61,-109,368),(71,-109,368)])
for group,items in contacts.items():
    batch(group.replace(' ','_')+'_ferrules',items,gold,group)
with (D/'schedule.csv').open('w') as f:
    writer=csv.writer(f); writer.writerow('ID from to net profile hex AWG_assumed OD_mm bend_mm centerline_mm'.split()); writer.writerows(rows)
harness=dict(name='Kestrel mockup',connectors=connectors,wires=wires,physical=dict(cad_model='installation.glb',profiles=profiles,ports=ports,obstacles=obstacles,clearance_mm=.4))
(D/'harness.yaml').write_text(yaml.safe_dump(harness,sort_keys=False))
result=solve_physical(harness)
print('Harness issues:',len(result['issues']),result['issues'][:10])
