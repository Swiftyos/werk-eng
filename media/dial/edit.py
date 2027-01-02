from pathlib import Path
from PIL import Image,ImageDraw,ImageFont
import subprocess,sys,math,functools
base=Path(__file__).resolve().parent
ink='#15151c';coral='#ff573b';paper='#f4f5f9'
@functools.lru_cache(None)
def font(size,bold=True):return ImageFont.truetype('/System/Library/Fonts/HelveticaNeue.ttc',size,index=int(bold))
def frame(name,i):return Image.open(base/'shots'/f'{name}{i:03}.jpg').convert('RGB')
def txt(d,x,y,s,size,c=ink,b=True):d.text((x,y),s,font=font(size,b),fill=c,anchor='lm')
def cross(d,x,y):
    d.line((x-8,y,x+8,y),ink,2);d.line((x,y-8,x,y+8),ink,2)
def card(i,last):
    im=Image.new('RGB',(1280,720),paper);d=ImageDraw.Draw(im)
    if not last:
        src=frame('dial',i+10) if i<24 else frame('drone',i-24)
        if i<24:
            crop=src.crop((297,35,983,720));w=626+2*i;h=int(w*685/686)
        else:
            crop=src.crop((96,35,1184,685));w=686+2*i;h=int(w*650/1088)
            ImageDraw.Draw(crop).rectangle((820,0,1088,88),paper)
            ImageDraw.Draw(crop).rectangle((0,0,185,38),paper)
    else:
        src=frame('exp',59-i);crop=src.crop((350,30,930,690));w=580;h=660
    ImageDraw.Draw(crop).rectangle((crop.width-85,0,crop.width,93),paper)
    if last:ImageDraw.Draw(crop).rectangle((539,0,580,245),paper)
    im.paste(crop.resize((w,h),Image.Resampling.LANCZOS),(916-w//2,360-h//2))
    for x in [614,1220]:
        for y in [64,656]:cross(d,x,y)
    shift=int(36*max(0,1-i/9)**3)
    for j in range(3):
        x=100;y=137-j*(16+shift//2)
        d.polygon([(x-34,y),(x,y-17),(x+34,y),(x,y+17)],fill=coral,outline=paper,width=3)
    txt(d,149,122,'n8n Werk',42)
    txt(d,58-shift,340,'3D Build',124)
    txt(d,68,450,'Design. Analyze. Assemble.' if not last else 'Build it. Try it.',38,ink,False)
    d.rectangle((68,639,68+int(452*min(1,i/20)),646),coral)
    return im
cuts=[('fan',24,0,'Editor','Fan'),('sat',24,6,'Editor','Satellite'),('rover',24,6,'Editor','Rover'),('exp',60,0,'Explode','Rotary dial'),('cut',48,0,'Section','Rotary dial'),('rf',60,0,'RF field','Sample data'),('step3',36,0,'Build it','Control board'),('step5',36,0,'Build it','Index plate'),('step7',36,0,'Build it','Rotary dial'),('drive',72,0,'Try it','Ground rover'),('fly',72,0,'Try it','Quadcopter')]
def render(i):
    if i<48:return card(i,False)
    if i>=540:return card(i-540,True)
    n=i-48
    for j,(name,dur,start,title,sub) in enumerate(cuts):
        if n<dur:break
        n-=dur
    im=frame(name,start+n);d=ImageDraw.Draw(im)
    # Keep the transport and the study panel unobstructed.
    x=29-int(15*max(0,1-n/5)**2);y=76 if title=='Build it' else 585
    if title=='RF field':y=85
    w=int(max(font(38).getlength(title),font(22,False).getlength(sub)))+55
    d.rounded_rectangle((x,y,x+w,y+104),radius=13,fill=ink)
    d.rounded_rectangle((x+12,y+17,x+16,y+87),radius=2,fill=coral)
    txt(d,x+29,y+35,title,38,'white');txt(d,x+30,y+75,sub,22,'#dedee6',False)
    d.rectangle((0,716,round(i*1280/540),719),coral)
    return im
if len(sys.argv)==1:
    sheet=Image.new('RGB',(1280,180*5))
    for j,i in enumerate([0,26,43,64,85,109,143,175,209,258,301,342,376,415,455,487,528,541,574,599]):sheet.paste(render(i).resize((320,180)),(320*(j%4),180*(j//4)))
    sheet.save(base/'proof.jpg',quality=94)
else:
    proc=subprocess.Popen(['ffmpeg','-loglevel','error','-n','-f','rawvideo','-pixel_format','rgb24','-video_size','1280x720','-framerate','24','-i','-','-i',str(base/'score.wav'),'-t','25','-c:v','libx264','-crf','16','-preset','fast','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-af','afade=t=out:st=24:d=1','-movflags','+faststart',str(base.parent/'3D-Build-in-Werk.mp4')],stdin=subprocess.PIPE)
    for i in range(600):proc.stdin.write(render(i).tobytes())
    proc.stdin.close();assert proc.wait()==0
