// Stationary no-slip, pull streaming. H points from solid to fluid.
// The shared solver stores populations relative to rest equilibrium.
kernel void wall(device float *f [[buffer(0)]], device const Link *links [[buffer(2)]],
                 device float4 *part [[buffer(4)]], uint3 team [[threadgroup_position_in_grid]],
                 uint me [[thread_index_in_threadgroup]]) {
    threadgroup float3 forces[64], moments[64];
    float3 force = 0, moment = 0;
    for (uint k=0; k<16; k++) {
        uint n = (team.x*64+me)*16+k;
        if (n>=LINKS) break;
        Link l = links[n];
        uint i=l.i, opposite=((i&1u) ? i+1 : i-1)*N;
        float q=l.face.w, outgoing=f[opposite+l.c];
        float incoming;
        if (q<0.5f) {
            // The host guarantees a second fluid site on this branch.
            incoming=mix(f[opposite+2*l.c-l.to], outgoing, 2*q);
        } else {
            incoming=mix(f[i*N+l.c], outgoing, 0.5f/q);
        }
        f[i*N+l.to]=incoming;
        float3 impulse=-(outgoing+incoming)*H[i];
        force+=impulse;
        moment+=cross(l.face.xyz,impulse);
    }
    forces[me]=force;
    moments[me]=moment;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (!me) {
        float3 total=0, torque=0;
        for (uint k=0;k<64;k++) { total+=forces[k]; torque+=moments[k]; }
        part[team.x]=float4(total,0);
        part[MANY+team.x]=float4(torque,0);
    }
}

kernel void loads(device const float4 *part [[buffer(4)]], device float4 *notes [[buffer(5)]],
                  uint3 id [[thread_position_in_grid]]) {
    if (id.x) return;
    float3 force=0, moment=0;
    for (uint i=0;i<MANY;i++) { force+=part[i].xyz; moment+=part[MANY+i].xyz; }
    float count=notes[0].w;
    uint row=1+uint(count)%LOG;
    notes[row]=float4(force,0);
    notes[row+LOG]=float4(moment,0);
    notes[0]=float4(mix(notes[0].xyz,force,RATE),count+1);
}
