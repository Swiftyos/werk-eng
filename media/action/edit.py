"""30 seconds at 24 fps. All time offsets are on the captured frame clock."""
from functools import lru_cache
from pathlib import Path
import math, json, subprocess, sys
from PIL import Image, ImageDraw, ImageFont
base=Path(__file__).resolve().parent
W,H=1920,1080
fps=24
accent='#ff785c'
ink='#17171a'
white='#f7f7fb'
# chat, insert, edited length, source length, headline, detail
cuts=[
 ('air','plane',48,48,'3D Build','n8n Werk   /   Kestrel VTOL'),
 ('air','stream',48,60,'Airflow','20 m/s   /   Fixed blades'),
 ('air','loss',36,36,'Drive heat','Kestrel   /   10 W loss'),
 ('rack','steel',24,36,'Power rack','Frame   /   92 parts'),
 ('rack','load',36,36,'Stress','Spotter   /   Static model'),
 ('rack','flex',24,24,'Deflection','Magnified   /   One side'),
 ('sat','usb',24,24,'SAT RX','USB-C receiver'),
 ('sat','trace',12,12,'Circuit','Patch antenna'),
 ('sat','lobe',48,48,'RF field','openEMS   /   1.694 GHz'),
 ('bench','desk',36,36,'Build it','Pico W   /   Workbench'),
 ('bench','drawer',24,24,'Build it','Pick the headers'),
 ('bench','seat',36,36,'Build it','Seat the board'),
 ('build','hubs',36,48,'Build it','Husky   /   Align wheels'),
 ('build','rail',24,24,'Build it','Husky   /   Seat the rail'),
 ('drive','drive',108,108,'Try it','Husky   /   Drive test'),
 ('lift','lift',108,108,'Try it','Kestrel   /   Simulated lift')]
assert sum(c[2] for c in cuts)==672
start={};length={};pos=0
for name,k,n,*_ in cuts:
    if name not in start:start[name]=pos
    pos+=n;length[name]=pos-start[name]
takes={'drive':'aisle','seat':'pins'}
logs={s:json.loads((base/(takes.get(s,s)+'-trace.json')).read_text()) for s in ['drive','lift']}
@lru_cache(None)
def ft(px,b=1):return ImageFont.truetype('/System/Library/Fonts/HelveticaNeue.ttc',px,index=b)
@lru_cache(None)
def plate(s):
    f=Image.open(base/(s+'-plate.png')).convert('RGB')
    return f,json.loads((base/(s+'-chat.json')).read_text())
def clamp(t):return min(1,max(t,0))
def ease(t):
    t=clamp(t);return t*t*(3-2*t)
def lerp(a,b,t):return a+(b-a)*t

def conversation(s,frame):
    src,rects=plate(s);im=src.copy();d=ImageDraw.Draw(im);bg=src.getpixel((326,140))
    # Reveal the actual rendered messages and tool sections, not re-typeset replicas.
    first=frame-start[s];q=rects[3][1];answer=rects[5][1]
    beats={'air':[2,11,32,52,62],'rack':[0,3,12,21,27],'sat':[0,6,19,29,39],
           'bench':[0,6,23,32,43],'build':[0,3,13,21,28],
           'drive':[-10,-7,-5,1,93],'lift':[-10,-7,-5,1,86]}[s]
    regions=[(rects[0][1]+rects[0][3]+14,rects[2][1]-6),(rects[2][1]-6,q-19),
             (q-19,q+rects[3][3]+15),(q+rects[3][3]+15,answer-6),(answer-6,666)]
    for (y0,y1),at in zip(regions,beats):
        if first<at:
            d.rectangle((315,int(y0),697,int(y1)),fill=bg)
        elif first<at+6:
            v=ease((first-at+1)/6);box=(315,int(y0),697,int(y1));patch=src.crop(box)
            im.paste(Image.blend(Image.new('RGB',patch.size,bg),patch,v),box)
    return im

def heading(im,title,sub,n,tag):
    d=ImageDraw.Draw(im);v=ease((n+1)/8)
    dy=round(138*(ease((n-7)/7)-ease((n-26)/8))) if title=='3D Build' else 0
    d.rounded_rectangle((340,694-dy,340+round(36+40*v),699-dy),3,fill=accent)
    d.text((337,747-dy+round((1-v)*11)),title,font=ft(min(57,round(57*339/max(1,ft(57).getlength(title))))),fill=white,anchor='lm')
    d.text((340,804-dy),sub,font=ft(23,0),fill='#dcdce0',anchor='lm')
    if tag:d.text((340,851-dy),tag,font=ft(15),fill='#c3c3c8',anchor='lm')

def pointer(im,x,y,t):
    d=ImageDraw.Draw(im,'RGBA')
    if -1<=t<=8:
        r=7+3*(t+1);d.ellipse((x-r,y-r,x+r,y+r),outline=(255,125,92,round(239*(8-t)/9)),width=3)
    m=.82 if 0<=t<=2 else 1
    p=[(x+round(a*m),y+round(b*m)) for a,b in [(0,0),(1,22),(7,16),(12,26),(16,24),(11,14),(20,14)]]
    d.polygon(p,fill='white');d.line(p+[p[0]],fill=ink,width=2,joint='curve')

def controls(im,key,i):
    a=logs[key][i];fly=key=='lift';button='R' if fly else 'W';down=button.lower() in a['keys'];release=57 if fly else 86
    x,y,w,h=a['button'];x+=712;y+=76;d=ImageDraw.Draw(im,'RGBA')
    if down:
        d.rounded_rectangle((x-1,y-1,x+w+1,y+h+1),6,fill=(255,110,72,58),outline=accent,width=2)
    if i<12:msg='Ready'
    elif down:msg='Climb' if fly else 'Drive forward'
    elif fly:msg='Hover' if i>84 else 'Release'
    else:msg='Stopped' if i>92 else 'Release'
    # Editorial keystroke overlay, separate from the pad. The numbers come directly from Try it.
    val=a['hud'].split('　')[0 if fly else 1].split(' ',1)[1]
    X,Y=(1088 if fly else 1024),843
    width=448 if fly else 576
    d.rounded_rectangle((X,Y,X+width,Y+75),18,fill=(18,18,22,230),outline=(255,255,255,72),width=1)
    d.rounded_rectangle((X+13,Y+11,X+70,Y+64),10,fill=accent if down else '#414144',outline=accent if down else '#85858a',width=2)
    d.text((X+42,Y+37),button,font=ft(30),anchor='mm',fill=ink if down else white)
    d.text((X+88,Y+36),msg,font=ft(25),anchor='lm',fill=white)
    if not fly:
        d.text((X+391,Y+36),f"{abs(a['z']):.2f} m",font=ft(26),anchor='rm',fill='#ededf0')
        d.line((X+410,Y+21,X+410,Y+54),fill='#69696b',width=2)
    d.text((X+width-23,Y+36),val,font=ft(29),anchor='rm',fill=accent if down else white)

def camera(im,keys,n):
    # Each key is (frame, source width, left, top). Clamp at the original desktop edges.
    a=keys[0]
    for b in keys[1:]:
        if n<=b[0]:
            t=ease((n-a[0])/(b[0]-a[0]));w,l,y=[lerp(x,z,t) for x,z in zip(a[1:],b[1:])];break
        a=b
    else:w,l,y=a[1:]
    if w>=1919.9:return im
    h=w*9/16;l=max(0,min(l,W-w));y=max(0,min(y,H-h))
    return im.resize((W,H),Image.Resampling.BICUBIC,box=(l,y,min(W,l+w),min(H,y+h)))

def view(k,n):
    full=(1920,0,0)
    if k=='plane':return [(0,*full),(7,1850,40,0),(14,1240,295,48),(26,1280,295,42),(34,*full),(39,*full),(47,1020,712,25)]
    if k=='stream':return [(0,1020,712,25),(3,1040,712,25),(12,1620,295,46),(24,1620,295,50),(34,946,974,321),(47,875,1045,352)]
    if k=='loss':return [(0,1200,712,81),(10,1190,722,87),(19,905,1015,170),(29,875,1045,228),(35,*full)]
    if k=='steel':return [(0,*full),(12,*full),(23,1200,712,22)]
    if k=='load':return [(0,1200,712,22),(9,1650,270,24),(19,1630,285,40),(29,932,988,288),(35,906,1014,300)]
    if k=='flex':return [(0,906,1014,300),(8,897,1023,301),(16,1180,720,206),(23,1150,747,216)]
    if k=='usb':return [(0,*full),(13,1810,85,20),(23,1630,284,44)]
    if k=='trace':return [(0,1200,712,52),(11,1160,732,62)]
    if k=='lobe':return [(0,*full),(14,*full),(24,1618,301,152),(34,956,963,534),(47,894,1025,570)]
    if k=='desk':return [(0,*full),(11,*full),(24,1200,712,110),(35,1200,712,132)]
    if k=='drawer':return [(0,1200,712,107),(15,1180,730,150),(23,1115,797,186)]
    if k=='seat':return [(0,1200,712,204),(13,1200,712,211),(24,1740,180,95),(35,*full)]
    if k=='hubs':return [(0,*full),(10,*full),(24,1200,712,221),(35,1200,712,234)]
    if k=='rail':return [(0,1200,712,160),(13,1200,712,166),(23,*full)]
    if k=='drive':return [(0,*full),(4,*full),(12,1200,712,399),(93,1200,712,399),(102,*full),(107,*full)]
    if k=='lift':return [(0,*full),(8,*full),(19,1200,712,399),(80,1200,712,399),(96,*full),(107,*full)]

def caption(im,k,title,sub,n,tag):
    # Fixed text rail in the unused space below the simulated chat, never over a control.
    heat=('0 W    /    35.00 °C','5 W    /    60.93 °C','10 W    /    86.86 °C')
    detail={'stream':'20 m/s    /    4° incidence','loss':heat[min(2,int(n*3.85/35))],
            'load':'Peak stress    6.9 MPa','flex':'Peak    0.059 mm',
            'lobe':'1.694 GHz    /    2.37 dBi'}
    note={'stream':'FIXED BLADES   /   SIMULATION','loss':'BELL TOP   /   SIMULATION',
          'load':'ONE SIDE   /   NOT A LOAD RATING','flex':'MAGNIFIED   /   NOT A LOAD RATING',
          'trace':'PCB LAYOUT','lobe':'SIMULATED PEAK GAIN'}
    d=ImageDraw.Draw(im)
    d.rounded_rectangle((340,694,416,699),3,fill=accent)
    d.text((337,747),title,font=ft(56),fill=white,anchor='lm')
    label=detail.get(k,sub)
    font=ft(26) if k in detail else ft(23,0)
    assert font.getlength(label)<348 and ft(56).getlength(title)<345
    d.text((340,806),label,font=font,fill=accent if k in detail else '#dcdce0',anchor='lm')
    d.text((340,854),note.get(k,tag),font=ft(15),fill='#c3c3c8',anchor='lm')

def frame(i,steady=False,native=False):
    steady=steady or native
    if i>=672:
        n=i-672;im=Image.new('RGB',(W,H),'#17171b');d=ImageDraw.Draw(im)
        u=ease(n/9);x=960; y=486+round((1-u)*38)
        d.rounded_rectangle((x-60,y-139,x-53+round(112*u),y-131),4,fill=accent)
        d.text((x,y),'3D Build',font=ft(164),anchor='mm',fill=white)
        d.text((x,649+round(22*(1-ease((n-4)/10)))),'in n8n Werk',font=ft(60),anchor='mm',fill=accent)
        return im
    n=i
    for s,k,count,raw,title,sub in cuts:
        if n<count:break
        n-=count
    j=round(n*(raw-1)/(count-1));im=conversation(s,i)
    shot=takes.get(k,k)
    folder=base/'shots'
    if native and k in logs:
        folder=folder/'native'
    elif steady and k not in logs:
        folder=folder/'steady';shot=k
    with Image.open(folder/f'{shot}{j:03}.jpg') as insert:
        assert insert.size==(1200,996)
        im.paste(insert,(712,76))
    tag={'air':'SIMULATION   /   CONCEPT','rack':'SIMULATION   /   NOT A LOAD RATING','sat':'SIMULATION   /   SAVED RF STUDY','drive':'KEYBOARD INPUT   /   DEMO','lift':'CONTROL DEMO   /   NOT FLIGHT DATA'}.get(s,'')
    if steady:caption(im,k,title,sub,n,tag)
    else:heading(im,title,sub,n,tag)
    if k in logs and not native:controls(im,k,n)
    for at,x,y in [(48,1113,105),(96,1010,104),(156,1208,104),(192,1813,728),(240,1019,105),(252,1097,105),(353,1854,499)]:
        t=i-at
        if -7<=t<=7:pointer(im,x+round(62*ease(-t/7)),y+round(64*ease(-t/7)),t)
    return im if steady else camera(im,view(k,n),n)

if __name__=='__main__':
    native='--native' in sys.argv
    steady='--steady' in sys.argv or native
    name='Native' if native else 'Steady' if steady else 'Workbench'
    if 'export' not in sys.argv:
        frames=[6,21,49,68,90,104,122,146,171,199,223,244,267,290,309,330,352,373,411,439,466,480,512,561,575,596,639,695]
        sheet=Image.new('RGB',(4*416,7*234))
        for i,n in enumerate(frames):sheet.paste(frame(n,steady,native).resize((416,234)),(i%4*416,i//4*234))
        sheet.save(base/('native-proof.jpg' if native else 'steady-proof.jpg' if steady else 'proof.jpg'),quality=96)
    else:
        path=base.parent/f'3D-Build-Werk-{name}.mp4'
        assert not path.exists()
        cmd=['ffmpeg','-loglevel','error','-n','-f','rawvideo','-pixel_format','rgb24','-video_size','1920x1080','-framerate','24','-i','-','-i',str(base/'score.wav'),'-t','30','-c:v','libx264','-threads','6','-crf','15','-preset','veryfast','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-af','afade=t=out:st=28.9:d=1.1','-movflags','+faststart',str(path)]
        p=subprocess.Popen(cmd,stdin=subprocess.PIPE)
        for i in range(720):p.stdin.write(frame(i,steady,native).tobytes())
        p.stdin.close();assert p.wait()==0
