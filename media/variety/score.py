import numpy as np,wave
from pathlib import Path
rng=np.random.default_rng(42)
rate=48000
mix=np.zeros(rate*31)
def tone(at,dur,level,fn,decay=5,attack=.005):
    i=round(at*rate);t=np.arange(round(rate*dur))/rate
    v=fn(t)*level*np.exp(-decay*t/dur)*np.minimum(1,t/attack)*np.minimum(1,(dur-t)/.018)
    mix[i:i+len(v)]+=v[:len(mix[i:i+len(v)])]
def sin(x):return np.sin(2*np.pi*x)
def noise(t):return rng.standard_normal(len(t))
for beat in range(56):
    t=beat/2
    f=[55,55,43.6535,49,55,65.406,43.6535,49,55,65.406,49,43.6535,49,55][beat//4]
    if beat not in (15,31,53,54,55):
        tone(t,.34,.64,lambda t:sin(49*t+2.3*(1-np.exp(-t*43))),5,.002)
        if beat%2:tone(t,.22,.23,lambda t:noise(t)*.53+sin(182*t)*.62)
        tone(t+.078,.37,.37,lambda t:sin(f*t)+.28*sin(2*f*t)+.14*sin(3*f*t),2)
        for off in [.25,.375] if beat%4==3 else [.25]:
            tone(t+off,.094,.087,lambda t:np.diff(noise(t),prepend=0))
    if beat%4 in (0,2):
        for m in [4,6,9]:tone(t,1.45,.073,lambda t:sin(m*f*t)+.42*sin(m*f*1.004*t),3,.07)
    for j in range(2):
        if (beat*2+j)%8 in (0,3,5,6) and beat<54:
            hz=440*2**([0,3,7,10,12,7,3,-2][(beat*2+j+beat//8)%8]/12)
            for lag,vol in [(0,.122),(.375,.046),(.75,.017)]:tone(t+lag+j*.25,.52,vol,lambda t:sin(t*hz+.19*sin(2*t*hz)*np.exp(-t*34))+.2*sin(t*hz*2))
for at in [2.5,5,8,10.5,14,17,20,23,26]:
    tone(at-.36,.36,.095,lambda t:noise(t)*(t/.36)**2,0)
    tone(at,.4,.22,lambda t:sin(82*t+5*(1-np.exp(-t*20))))
for m in [55,110,220,330,440,660]:tone(26,2.44,.15,lambda t:sin(m*t),3)
mix=np.tanh(mix)*.79
with wave.open(str(Path(__file__).with_name('score.wav')),'wb') as w:
    w.setparams((2,2,rate,0,'NONE','NONE'));w.writeframes((np.stack([mix,mix*.96+np.roll(mix,490)*.04],axis=1)*32767).astype('<i2').tobytes())
