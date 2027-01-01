"""Run with KiCad 10 Python from this directory. See REVIEW.md for CLI finishing steps."""
from pathlib import Path
import re, json, csv, uuid, os
import pcbnew as p

lib=Path(os.getenv('KICAD_SHARE','/Applications/KiCad/KiCad.app/Contents/SharedSupport'))
project='usb_interface'
def uid(key): return str(uuid.uuid5(uuid.NAMESPACE_URL, project+'/'+key))
root=uid('sheet')
pro=json.loads((lib/'template/kicad.kicad_pro').read_text())
pro['meta']['filename']=project+'.kicad_pro'
pro['board']['design_settings']['rules']={'min_clearance':0.2,'min_copper_edge_clearance':0.5,'min_track_width':0.2,'min_through_hole_diameter':0.3,'min_via_diameter':0.6,'min_hole_clearance':0.2,'min_silk_clearance':0.1}
pro['net_settings']={'classes':[{'name':'Default','clearance':0.2,'track_width':0.25,'via_diameter':0.6,'via_drill':0.3,'diff_pair_width':0.25,'diff_pair_gap':0.2}], 'meta':{'version':3}}
Path(project+'.kicad_pro').write_text(json.dumps(pro,indent=2)+'\n')
local=Path('Interface.pretty');local.mkdir(exist_ok=True)
mount='MountingHole_2.8mm_M2.5'
(local/(mount+'.kicad_mod')).write_text((lib/'footprints/MountingHole.pretty/MountingHole_2.7mm_M2.5.kicad_mod').read_text().replace('2.7','2.8'))
Path('fp-lib-table').write_text('(fp_lib_table (version 7) (lib (name "Interface")(type "KiCad")(uri "${KIPRJMOD}/Interface.pretty")(options "")(descr "2.8 mm drilled mounting hole and socket edge variants")))\n')
G='GND'; V='VBUS'; M='USB_D-'; D='USB_D+'
parts={}
def part(ref,symbol,value,foot,xy,placement,silk,pins,brand=''):
    parts[ref]=(symbol,value,foot,xy,placement,silk,pins,brand)
# Same copper, stencil and mask dimensions as KiCad. Offset GND pads 20 um
# away from the anchor bores to preserve >0.2 mm nominal drill clearance.
gct='USB_C_Receptacle_GCT_USB4105-xx-A_16P_TopMnt_Horizontal'
stock=(lib/'footprints/Connector_USB.pretty'/(gct+'.kicad_mod')).read_text()
(local/(gct+'_G20.kicad_mod')).write_text(stock.replace('3.2 -3.68)','3.2 -3.70)').replace('"'+gct+'"','"'+gct+'_G20"'))
part('J1','Connector:USB_C_Receptacle_USB2.0_16P','USB4105-GF-A','Interface:'+gct+'_G20',(45.72,76.2),(51.325,15,90),(51,8),{a+str(i):n for a in 'AB' for i,n in [(1,G),(4,V),(5,'CC1' if a=='A' else 'CC2'),(6,D),(7,M),(8,None),(9,V),(12,G)]}|{'SH':G},'GCT')
te='USB_A_TE_292303-7_Horizontal'
stock=(lib/'footprints/Connector_USB.pretty'/(te+'.kicad_mod')).read_text()
# Omit the three silk strokes crossing the PCB edge, retain all mechanical geometry.
stock=re.sub(r'\n\t\(fp_line\n.*?\n\t\)', lambda m:'' if '7.69)' in m[0] and 'F.SilkS' in m[0] else m[0],stock,flags=re.S)
(local/(te+'_Edge.kicad_mod')).write_text(stock.replace('"'+te+'"','"'+te+'_Edge"'))
part('J2','Connector:USB_A','292303-7','Interface:'+te+'_Edge',(203.2,76.2),(7.4,15,-90),(13,5.5),dict(zip(['1','2','3','4','SH'],[V,M,D,G,G])),'TE Connectivity')
part('U1','Power_Protection:USBLC6-2SC6','USBLC6-2SC6','Package_TO_SOT_SMD:SOT-23-6',(152.4,76.2),(39,15,0),(39,11.6),dict(zip('123456',[M,G,D,D,V,M])),'STMicroelectronics')
for i in [1,2]:
    part('R'+str(i),'Device:R','5.1k 1%','Resistor_SMD:R_0603_1608Metric',(78.74+i*17.78,77.47),(44,20 if i==1 else 10, -90 if i==1 else 90),(44,22.6 if i==1 else 7.4),{'1':'CC'+str(i),'2':G},'Yageo')
    part('#FLG0'+str(i),'power:PWR_FLAG','PWR_FLAG','',(114.3+i*17.78,119.38),None,None,{'1':V if i==1 else G})
for i,(x,y) in enumerate([(4,3.5),(51,3.5),(51,26.5),(4,26.5)],1):
    part('H'+str(i),'Mechanical:MountingHole','M2.5','Interface:'+mount,(22.86+17.78*i,119.38),(x,y,0),(8.6 if x==4 else 46.4,y),{})
with open(project+'-bom.csv','w') as f:
    w=csv.writer(f);w.writerow(['Reference','Qty','Manufacturer','MPN','Value','Footprint'])
    for ref,(sym,val,foot,_,_,_,_,brand) in parts.items():
        if brand and ref!='R2': w.writerow(['R1 R2' if ref=='R1' else ref,2 if ref=='R1' else 1,brand,'RC0603FR-075K1L' if ref=='R1' else val,val,foot])

def rawsym(group,name):
    raw=(lib/'symbols'/(group+'.kicad_sym')).read_text()
    return '(symbol "'+name+'"'+raw.split('\n\t(symbol "'+name+'"',1)[1].split('\n\t)\n',1)[0]+'\n\t)'
def embedded(key):
    group,name=key.split(':');s=rawsym(group,name)
    if name=='USBLC6-2SC6':
        base=rawsym(group,'USBLC6-2P6').replace('USBLC6-2P6',name)
        s=base[:base.index('(property')]+s[s.index('(property'):s.index('(embedded_fonts')]+base[base.index('(symbol "USBLC6-2SC6_'):]
    return s.replace('(symbol "'+name+'"','(symbol "'+key+'"',1)
cache={v[0]:embedded(v[0]) for v in parts.values()}
font='(effects (font (size 1.27 1.27)))'
sch=[f'(kicad_sch (version 20260101) (generator "eeschema") (uuid "{root}") (paper "A4") (title_block (title "NESDR | Internal USB 2.0 interface") (rev "A")) (lib_symbols',*cache.values(),')']
for ref,(sym,val,foot,(x,y),pos,silk,pins,brand) in parts.items():
    flag=ref.startswith('#');bom='yes' if brand else 'no';board='no' if flag else 'yes'
    sch.append(f'(symbol (lib_id "{sym}") (at {x} {y} 0) (unit 1) (in_bom {bom})(on_board {board})(dnp no)(uuid "{uid(ref)}")')
    dx,dy={'J1':(0,-24.13),'J2':(0,-12.7),'U1':(16,-10.16),'R':(7.62,-1.27),'H':(0,-6.35),'#':(0,-7.62)}[ref if ref[0] in 'JU' else ref[0]]
    for i,(k,v) in enumerate([('Reference',ref),('Value',val),('Footprint',foot)]):
        hide='(hide yes)' if i==2 or (flag and not i) else ''
        sch.append(f'(property "{k}" "{v}" (at {x+dx:g} {y+dy+2.54*i:g} 0) {hide}{font})')
    for pin in pins:sch.append(f'(pin "{pin}" (uuid "{uid(ref+pin)}"))')
    sch.append(f'(instances (project "{project}" (path "/{root}" (reference "{ref}")(unit 1)))))')
    done=set()
    for block in cache[sym].split('(pin ')[1:]:
        number=re.search('number "(.*?)"',block)[1];net=pins[number]
        u,v,a=map(float,re.search(r'at (.*?)\)',block)[1].split());xx=x+u;yy=y-v
        if (u,v) in done: continue
        done.add((u,v));ident=ref+'-'+number
        if net is None:
            sch.append(f'(no_connect (at {xx:g} {yy:g})(uuid "{uid(ident)}"))');continue
        ang=90 if flag else a
        du,dv={0:(-6.35,0),90:(0,6.35),180:(6.35,0),270:(0,-6.35)}[ang]
        end=f'{xx+du:g} {yy+dv:g}';justify='right' if ang in [0,90] else 'left'
        sch.append(f'(wire (pts (xy {xx:g} {yy:g})(xy {end}))(stroke (width 0)(type default))(uuid "{uid(ident)}"))')
        sch.append(f'(label "{net}" (at {end} {(180+ang)%360:g})(effects (font (size 1.1 1.1))(justify {justify} bottom))(uuid "{uid(ident+"L")}"))')
for i,(x,y,t) in enumerate([(39,32,'USB 2.0    /    HOST CABLE  →  CAPTIVE NESDR'),(39,40,'J1: upstream sink, 5 V only.   J2: internal receiver only — not a general purpose adapter.'),(90,55,'CC pull-downs'),(145,55,'ESD clamp'),(39,141,'Both shells tied to signal ground. No PD, host switching, overcurrent limiter or local power source.')]):
    sch.append(f'(text "{t}" (exclude_from_sim no)(at {x} {y} 0)(effects (font (size {2 if i==0 else 1.35} {2 if i==0 else 1.35}))(justify left))(uuid "{uid(t)}"))')
sch.append('(sheet_instances (path "/" (page "1"))))')
Path(project+'.kicad_sch').write_text('\n'.join(sch)+'\n')
exec(compile(Path('layout.py').read_text(),'layout.py','exec'))
