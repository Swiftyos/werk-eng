import numpy as np,wave
from pathlib import Path
rng=np.random.default_rng(42)
rate=48000
mix=np.zeros(rate*30)
def tone(at,dur,level,fn,decay=5,attack=.005):
    i=round(at*rate);t=np.arange(round(rate*dur))/rate
    v=fn(t)*level*np.exp(-decay*t/dur)*np.minimum(1,t/attack)*np.minimum(1,(dur-t)/.018)
    mix[i:i+len(v)]+=v[:len(mix[i:i+len(v)])]
def sin(x):return np.sin(2*np.pi*x)
def noise(t):return rng.standard_normal(len(t))
for beat in range(60):
    t=beat/2
    f=[55,55,43.6535,49,55,65.406,43.6535,49,55,65.406,49,43.6535,49,55,55][beat//4]
    if beat not in (15,31,37,55,56,57,58,59):
        tone(t,.34,.64,lambda t:sin(49*t+2.3*(1-np.exp(-t*43))),5,.002)
        if beat%2:tone(t,.22,.23,lambda t:noise(t)*.53+sin(182*t)*.62)
        tone(t+.078,.37,.37,lambda t:sin(f*t)+.28*sin(2*f*t)+.14*sin(3*f*t),2)
        for off in [.25,.375] if beat%4==3 else [.25]:
            tone(t+off,.094,.087,lambda t:np.diff(noise(t),prepend=0))
    if beat%4 in (0,2):
        for m in [4,6,9]:tone(t,1.45,.073,lambda t:sin(m*f*t)+.42*sin(m*f*1.004*t),3,.07)
    for j in range(2):
        if (beat*2+j)%8 in (0,3,5,6) and beat<56:
            hz=440*2**([0,3,7,10,12,7,3,-2][(beat*2+j+beat//8)%8]/12)
            for lag,vol in [(0,.122),(.375,.046),(.75,.017)]:tone(t+lag+j*.25,.52,vol,lambda t:sin(t*hz+.19*sin(2*t*hz)*np.exp(-t*34))+.2*sin(t*hz*2))
for at in [2,4,5.5,6.5,8,9,10.5,12.5,14,15,16.5,18,19,23.5,28]:
    tone(at-.36,.36,.095,lambda t:noise(t)*(t/.36)**2,0)
    tone(at,.4,.22,lambda t:sin(82*t+5*(1-np.exp(-t*20))))
for m in [55,110,220,330,440,660]:tone(28,2.44,.15,lambda t:sin(m*t),3)
# Sync taps, drawer slide, seated parts and the two holds to the same frame clock as the edit.
for at in [2,4,6.5,8,10,10.5,14.68,19.5,19+86/24,24,23.5+57/24]:
    tone(at,.076,.13,lambda t:noise(t)+sin(1140*t),9,.0006)
    tone(at+.018,.058,.14,lambda t:sin(870*t)+.22*sin(2600*t),5,.0005)
for at in [12.5,15,16.5,19,23.5]:
    tone(at-.23,.35,.042,lambda t:np.convolve(noise(t),np.ones(18)/4.2,'same')*np.sin(t*np.pi/.35)**2,.6)
for at in [14.62,16.18,17.78,18.82]:
    tone(at,.24,.31,lambda t:sin(174*t+1.6*(1-np.exp(-t*71)))+.12*noise(t),7,.001)
    tone(at+.035,.135,.096,lambda t:sin(950*t)+sin(1470*t),7,.0007)
# Understated electric traction and rotor harmonics under each control move.
tone(19.50,3.36,.038,lambda t:np.minimum(1,(3.36-t)*5)*(sin(165*t-5*(1-np.exp(-t*14)))+.4*sin(330*t)),.4,.18)
tone(23.99,4,.041,lambda t:(sin(90*t-12*(1-np.exp(-t*5)))+.45*sin(181*t-21*(1-np.exp(-t*5)))+.21*noise(t))*(1+.12*sin(23*t)),.52,.32)
mix=np.tanh(mix)*.77
with wave.open(str(Path(__file__).with_name('score.wav')),'wb') as w:
    w.setparams((2,2,rate,0,'NONE','NONE'));w.writeframes((np.stack([mix,mix*.96+np.roll(mix,490)*.04],axis=1)*32767).astype('<i2').tobytes())
