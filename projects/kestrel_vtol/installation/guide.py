steps=[]
for p in parts:
    if p['category']=='printable':
        steps.append(dict(section='Make the '+p['label'],title='Print '+p['label'],instruction='Flat base down. Gauge the coupon before repeating. No flight use.',actions=[dict(type='print',part=p['id'])]))
def step(section,g,text):
    ids=groups[g]
    wires=[n for n in ids if n.startswith('W') and n[1].isdigit()]
    step=dict(section=section,title=g,instruction=text)
    if wires:
        step['show']=list(n for n in ids if n not in wires)
        step['actions']=[dict(type='route',part=n,tool=False) for n in wires]
    else:
        step['actions']=[dict(type='insert',part=n,**{'from':[0,.05,0]}) for n in ids]
    steps.append(step)
step('Bench layout','Fit carrier','Place on a jig; check the four Ø3.6 holes. Do not assume the tray fits through the hatch.')
step('Bench layout','Protected feed','Locate distributor and separate main fuse / disconnect mockup. Leave open.')
step('Bench layout','Avionics','Align the controller arrow toward the camera. Regulator port, receiver starboard.')
step('Bench layout','Navigation','Position patch skyward. Reserve vertical space for both arms and the center feed.')
step('Bench layout','Drive and payload','Use motor and camera datums from exterior. No propellers or live sources.')
step('Bench layout','Speed controls','Align finned envelopes 1–4 in the wings and 5 ahead of the cruise drive.')
step('Bench layout','Place combs','Gauge the wide outer power lanes and the center signal lane. Retention TBD.')
step('Low voltage','Logic supply','Trace the regulator input pair to BUS. Identify the 5 V and ground contacts to FC.')
step('Low voltage','Payload links','Trace V5, ground and crossed serial pairs. Check coax and reserve gimbal slack.')
for i,station in enumerate(['port front','port rear','starboard front','starboard rear','cruise'],1):
    step(station.title(),'Feed '+str(i),'Identify the fused pair and separate PWM and reference at ESC '+str(i)+'. Check schedule.csv.')
    step(station.title(),'Phase '+str(i),'Trace U, V and W to the '+station+' motor. Check channels and chafe points.')
step('Isolation','Dummy pack','Use only an inert dimensional dummy. Verify webbing access and extraction.')
step('Isolation','Main leads','Compare polarity marks and shroud orientation. Simulated mating only; leave real battery absent.')
steps.append(dict(section='Isolation',title='Hold for review',instruction='Check schedule end to end against vendor drawings. Validate retention and isolation before any powered testing.',warning='Not a flight or energization procedure.'))
guide=dict(version=1,parts=parts,tools=['Calipers','Continuity tester'],supplies=['Inert dummy modules','Wire labels'],prep=[dict(title='Isolate',instruction='Use a non-powered mockup. Remove propellers and exclude live packs.')],steps=steps)
(D/'installation.glb.build.json').write_text(json.dumps(guide,indent=2))
