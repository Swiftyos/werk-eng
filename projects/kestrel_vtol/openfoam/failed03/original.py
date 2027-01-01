"""Project total Cartesian force (N) on wind axes; compare trailing windows."""
from pathlib import Path
from math import sin,cos,radians,isfinite
from statistics import mean
import re

def rows(p):
    for l in Path(p).read_text().splitlines():
        if l and not l.startswith('#'):
            yield list(map(float,l.replace('(',' ').replace(')',' ').split()))

s,c=sin(radians(4)),cos(radians(4))
force=list(rows('postProcessing/loads/0/force.dat'))
flux=list(rows('postProcessing/outflow/0/surfaceFieldValue.dat'))
assert len(force)==len(flux)==120 and all(f[0]==q[0]==i+1 for i,(f,q) in enumerate(zip(force,flux)))
assert all(isfinite(v) for row in force+flux for v in row)
inflow=64*19.951281+96*1.395129
print('inlet m3/s',inflow)
for name,x in [('lift N',[c*f[3]-s*f[2] for f in force]),('drag N',[c*f[2]+s*f[3] for f in force]),('side N',[f[1] for f in force])]:
    a,b=mean(x[-40:-20]),mean(x[-20:]);print(name,a,b,'drift %',100*abs(b-a)/abs(b))
print('peak last 20 imbalance %',100*max(abs(q[1]-inflow) for q in flux[-20:])/inflow)
print('final initial residuals',re.findall('Solving for (.*?), Initial residual = (.*?),',Path('solve.log').read_text().split('\nTime = 120\n')[-1])[-6:])
