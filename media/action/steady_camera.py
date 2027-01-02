"""Fixed distances for the no-zoom cut. Preserve the viewer actions and UI."""
import re

poses={
    'plane':'orbit(-1.02+.89*t,.49-.17*t,1.69)',
    'stream':'orbit(.84-.54*t,.59+.12*t,2.16,0,-.03,0)',
    'loss':'orbit(.75-.44*t,.55+.12*t,.306,.17334,-.215,.005)',
    'steel':'orbit(-.83+.57*t,.26-.18*t,2.29)',
    'load':'orbit(1.41-.47*t,.14+.19*t,2.22,-.203,-.01,-.018)',
    'flex':'orbit(.94-.26*t,.33+.045*t,2.22,-.203,-.01,-.018)',
    'usb':'orbit(1.05-.59*t,.35+.32*t,1.84,.04,0,0)',
    'lobe':'orbit(.76-1.21*t,.25+.44*t,2.46,-.205,0,0)',
    'desk':'aim(0,.077,-.078,-.28+.46*t,.52,4.56)',
    'drawer':'aim(-.679,-.127,.382,-.31,.26,1.01)',
    'seat':'aim(0,.005,0,-.45+.61*t,.42+.08*t,.14)',
    'hubs':'aim(-.09,.078,-.12,1.06-.50*t,.53-.09*t,3.63)',
    'rail':'aim(0,.15,0,-.81+.34*t,.51+.08*t,2.57)',
}

def lock_lens(name,script):
    if name=='trace':return 'void 0'  # Keep the whole patch layout in view.
    shot,count=re.subn(r'\b(?:aim|orbit)\(.*?\)(?=;|$)',poses[name],script)
    if count!=1:raise ValueError(f'Expected one camera pose for {name}')
    return shot
