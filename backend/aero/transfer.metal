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

// Return the net volume-weighted mass and momentum received by an exterior
// cell across its links to the child box. Subtract the spatially constant
// free stream: its integrated flux over the box is zero at either resolution.
inline float4 exchange(device const float *f, uint outside, uint inside, uint n, uint j) {
    uint opposite=(j&1u) ? j+1 : j-1;
    float incoming=f[j*n+inside]-REST[j];
    float outgoing=f[opposite*n+outside]-REST[opposite];
    return float4((incoming+outgoing)*H[j], incoming-outgoing);
}

// One writer per exterior parent cell. Accumulate two fine steps before
// correcting the predicted parent. Only face and edge crossings contribute.
kernel void reflux(device const float *f [[buffer(0)]], device const uint *shell [[buffer(12)]],
                   device const float *old [[buffer(9)]], device float *pred [[buffer(10)]],
                   constant uint &halfStep [[buffer(11)]], device float4 *scratch [[buffer(13)]],
                   uint idx [[thread_position_in_grid]]) {
    if (idx>=NS) return;
    uint k=shell[idx];
    int3 p=int3(k%CX,(k%CY)/CX,k/CY)-int3(OFFSET)-1;
    int3 dims=int3(NX,NY,NZ);
    float4 delta=halfStep ? scratch[idx] : float4(0);
    for (uint j=1;j<19;j++) {
        int3 d=int3(H[j]);
        int3 b=p-d;
        if (!halfStep && all(b>=0) && all(b<dims/2)) {
            uint from=k-d.x-CX*d.y-CY*d.z;
            delta-=exchange(old,k,from,CN,j);
        }
        for(int t=0;t<8;t++) {
            int3 dest=2*p+int3(t&1,(t>>1)&1,t>>2);
            int3 src=dest-d;
            if (all(src>=0) && all(src<dims)) {
                uint h=dest.x+1+SX*(dest.y+1)+SXY*(dest.z+1);
                uint from=src.x+1+SX*(src.y+1)+SXY*(src.z+1);
                delta+=0.125f*exchange(f,h,from,N,j);
            }
        }
    }
    if (!halfStep) { scratch[idx]=delta; return; }
    for(uint j=0;j<19;j++) pred[k+j*CN]+=W[j]*(delta.w+3.f*dot(H[j],delta.xyz));
}
