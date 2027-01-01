// The momentum exchange force unit is proportional to cell area.
kernel void boundaryForce(device float4 *coarse [[buffer(12)]], device const float4 *fine [[buffer(13)]],
                          uint i [[thread_position_in_grid]]) {
    if (!i) coarse[0]=float4(fine[0].xyz*0.25f,0.f);
}

// Cell-centred 2:1 acoustic scaling. Both grids store deviations from rest.
inline float interp(device const float *q, float3 a) {
    float b = mix(mix(q[0],q[1],a.x), mix(q[CX],q[CX+1],a.x), a.y);
    q += CY;
    float c = mix(mix(q[0],q[1],a.x), mix(q[CX],q[CX+1],a.x), a.y);
    return mix(b,c,a.z);
}

kernel void prolong(device float *f [[buffer(0)]], device const uint *halo [[buffer(8)]],
                    device const float *old [[buffer(9)]], device const float *pred [[buffer(10)]],
                    constant uint &halfStep [[buffer(11)]], uint i [[thread_position_in_grid]]) {
    if (i>=NG) return;
    uint h=halo[i];
    float3 p=float3(OFFSET)+0.25f+0.5f*float3(h%SX,(h%SXY)/SX,h/SXY);
    uint3 b=uint3(p);
    uint k=b.x+CX*b.y+CY*b.z;
    float3 a=fract(p);
    float q[19], r=0;
    float3 u=0;
    for(uint j=0;j<19;j++) {
        uint index=k+j*CN;
        float v=interp(old+index,a);
        if (halfStep) v=0.5f*(v+interp(pred+index,a));
        q[j]=v; r+=v; u+=v*H[j];
    }
    // Halve the non-equilibrium stress at half the spacing. Preserve density and momentum.
    for(uint j=0;j<19;j++) {
        float cu=dot(H[j],u);
        float eq=W[j]*(r-1.5f*dot(u,u)+3.f*cu+4.5f*cu*cu);
        f[h+j*N]=0.5f*(q[j]+eq);
    }
}

// Replace covered parent cells with volume averages, never summing forces from both levels.
kernel void inject(device const float *f [[buffer(0)]], device float *parent [[buffer(10)]],
                   uint3 id [[thread_position_in_grid]]) {
    if (id.x>=NX/2) return;
    uint3 p=OFFSET+id+1u;
    uint k=p.x+CX*p.y+CY*p.z;
    uint3 b=2*id+1u;
    uint h=b.x+SX*b.y+SXY*b.z;
    for(uint j=0;j<19;j++) {
        device const float *q=f+h+j*N;
        parent[k+j*CN]=0.125f*(q[0]+q[1]+q[SX]+q[SX+1]+q[SXY]+q[SXY+1]+q[SXY+SX]+q[SXY+SX+1]);
    }
}
