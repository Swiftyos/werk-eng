from PIL import Image,ImageDraw,ImageFont,ImageFilter
from pathlib import Path
from functools import lru_cache
import math,sys,subprocess
base=Path(__file__).resolve().parent
cuts=[('arm','intro',48,'3D Build','n8n Werk'),('arm','measure',48,'Measure','Panda  /  01'),('iiwa','joint',24,'Section','iiwa  /  02'),('iiwa','cut',48,'Section','iiwa  /  02'),('dog','dog',36,'Explode','Laikago  /  03'),('dog','expand',60,'Explode','Laikago  /  03'),('build','rover',36,'Build it','Husky  /  04'),*[('build','step'+j,36,'Build it','Husky  /  04') for j in '679'],*[('drive','try'+j,36,'Try it','Husky  /  04') for j in '012']]
@lru_cache(None)
def shell(k):return Image.open(base/'shell'/(k+'-plate.png')).convert('RGB')
@lru_cache(None)
def ft(s,b=1):return ImageFont.truetype('/System/Library/Fonts/HelveticaNeue.ttc',s,index=b)
def label(im,title,tag,i):
    d=ImageDraw.Draw(im);u=min(1,i/8);offset=int(19*(1-u)**3)
    d.rounded_rectangle((340,679,340+int(46*u),684),2,fill='#ff745d')
    d.text((338,728+offset),title,font=ft(66),fill='#f9f9fc',anchor='lm')
    d.text((341,790+offset),tag,font=ft(26,0),fill='#bcbcc4',anchor='lm')
def frame(num):
    if num>=516:
        t=num-516
        im=Image.new('RGB',(1920,1080),'#161619');d=ImageDraw.Draw(im)
        d.text((960,487+int(22*(1-min(t/8,1))**3)),'3D Build',font=ft(166),anchor='mm',fill='#f5f5fa');d.text((960,657),'in n8n Werk',font=ft(58,0),anchor='mm',fill='#ff785f');return im
    n=num
    for s,k,length,title,tag in cuts:
        if n<length:break
        n-=length
    im=shell(s).copy();im.paste(Image.open(base/'shots'/f'{k}{n:03}.jpg'),(712,76))
    v=num-next(sum(a[2] for a in cuts[:j]) for j,c in enumerate(cuts) if c[3]==title)
    label(im,title,tag,v)
    # Short editorial inserts, returning to the complete workspace for each tool.
    if (k=='measure' and n>=24) or (k=='cut' and n>=24) or k in ('step7','try1') or (k=='expand' and n>=36):
        u=n/length;scale=1920/1616
        if k=='measure':x,y=1920,659
        elif k=='cut':x,y=1920,280
        else:x,y=1920,600
        w,h=1920/scale,1080/scale;l=x*(1-1/scale);t=y*(1-1/scale)
        im=im.resize((1920,1080),Image.Resampling.BICUBIC,box=(l,t,min(1920,l+w),min(1080,t+h)))
    return im
if len(sys.argv)==1:
    proof=Image.new('RGB',(1440,1080))
    for i,num in enumerate([15,67,87,110,130,158,194,222,255,283,319,351,395,427,467,503]):proof.paste(frame(num).resize((360,202)),(i%4*360,i//4*202))
    proof.crop((0,0,1440,808)).save(base/'preview.jpg',quality=96)
else:
    p=subprocess.Popen(['ffmpeg','-loglevel','error','-n','-f','rawvideo','-pixel_format','rgb24','-video_size','1920x1080','-framerate','24','-i','-','-i',str(base.parent/'dial/score.wav'),'-t','24','-c:v','libx264','-threads','6','-crf','16','-preset','veryfast','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-af','afade=t=out:st=22.9:d=1.1','-movflags','+faststart',str(base.parent/'3D-Build-Werk-Studio.mp4')],stdin=subprocess.PIPE)
    for i in range(576):p.stdin.write(frame(i).tobytes())
    p.stdin.close();assert p.wait()==0
