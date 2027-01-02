from PIL import Image,ImageDraw,ImageFont,ImageFilter
from pathlib import Path
from functools import lru_cache
import math,sys,subprocess
base=Path(__file__).resolve().parent
cuts=[('juno','antenna',24,'3D Build','n8n Werk   /   NASA Juno'),('juno','wide',36,'3D Build','n8n Werk   /   NASA Juno'),
 ('board','pins',24,'Pico W','Electronics   /   STEP'),('board','measure',36,'Measure','Board envelope'),
 ('link','metal',24,'Pin load','Aluminum   /   2.25 kN'),('link','stress',48,'Stress','Plane stress   /   FEM'),('link','bend',60,'Deflection','Magnified   /   FEM'),
 ('sink','sink',24,'Cooling','Fin geometry'),('sink','pulse',60,'Heat pulse','RC demo   /   5 W'),
 ('rf','radio',24,'ESP32','Wireless module'),('rf','pattern',48,'RF field','Ideal dipole   /   Demo'),
 ('slice','slice',36,'Section','Extrusion profile'),('parts','parts',36,'Explode','Header alignment'),
 ('build','step6',36,'Build it','Husky   /   Assembly'),('build','step9',36,'Build it','Husky   /   Assembly'),
 ('drive','try0',36,'Try it','Warehouse drive'),('drive','try1',36,'Try it','Warehouse drive')]
assert sum(c[2] for c in cuts)==624
@lru_cache(None)
def shell(k):return Image.open(base/(k+'-plate.png')).convert('RGB')
@lru_cache(None)
def ft(s,b=1):return ImageFont.truetype('/System/Library/Fonts/HelveticaNeue.ttc',s,index=b)
def label(im,title,tag,i):
    d=ImageDraw.Draw(im);u=min(1,i/8);offset=int(19*(1-u)**3)
    d.rounded_rectangle((340,679,340+int(46*u),684),2,fill='#ff745d')
    d.text((338,728+offset),title,font=ft(58),fill='#f9f9fc',anchor='lm')
    d.text((341,790+offset),tag,font=ft(26,0),fill='#bcbcc4',anchor='lm')
def frame(num):
    if num>=624:
        t=num-624
        im=Image.new('RGB',(1920,1080),'#161619');d=ImageDraw.Draw(im)
        d.text((960,487+int(22*(1-min(t/8,1))**3)),'3D Build',font=ft(166),anchor='mm',fill='#f5f5fa');d.text((960,657),'in n8n Werk',font=ft(58,0),anchor='mm',fill='#ff785f');return im
    n=num
    for s,k,length,title,tag in cuts:
        if n<length:break
        n-=length
    src=base.parent/'studio' if s in ('build','drive') else base
    i=n+ (12 if k in ('slice','parts') else 0)
    im=shell(s).copy();im.paste(Image.open(src/'shots'/f'{k}{i:03}.jpg'),(712,76))
    v=num-next(sum(a[2] for a in cuts[:j]) for j,c in enumerate(cuts) if c[3]==title)
    label(im,title,tag,v)
    # Short editorial inserts, returning to the complete workspace for each tool.
    if (k in ['pulse','bend'] and n>=32) or k in ['try1','slice','pins']:
        u=n/length;scale=1920/1616
        if k=='pulse':x,y=1920,230
        elif k=='bend':x,y=1920,330
        else:x,y=1920,600
        w,h=1920/scale,1080/scale;l=x*(1-1/scale);t=y*(1-1/scale)
        im=im.resize((1920,1080),Image.Resampling.BICUBIC,box=(l,t,min(1920,l+w),min(1080,t+h)))
    return im
if len(sys.argv)==1:
    proof=Image.new('RGB',(1440,1080))
    for i,num in enumerate([8,49,77,111,136,175,214,244,296,329,349,390,437,457,541,590]):proof.paste(frame(num).resize((360,202)),(i%4*360,i//4*202))
    proof.crop((0,0,1440,808)).save(base/'preview.jpg',quality=96)
else:
    p=subprocess.Popen(['ffmpeg','-loglevel','error','-n','-f','rawvideo','-pixel_format','rgb24','-video_size','1920x1080','-framerate','24','-i','-','-i',str(base/'score.wav'),'-t','28','-c:v','libx264','-threads','6','-crf','16','-preset','veryfast','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-af','afade=t=out:st=26.9:d=1.1','-movflags','+faststart',str(base.parent/'3D-Build-Werk-Engineering.mp4')],stdin=subprocess.PIPE)
    for i in range(672):p.stdin.write(frame(i).tobytes())
    p.stdin.close();assert p.wait()==0
