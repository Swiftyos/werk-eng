#import <Foundation/Foundation.h>
#import <Metal/Metal.h>

// Mirrors gpu.rs Grid. The first seven jobs and buffers follow engbench-gpu/chip.rs.
typedef struct {
    const char *source;
    size_t sizes[8], groups[12][3];
    const void *halo, *shell, *kicks;
    size_t counts[3];
    const void *links, *spots;
    float start[4];
} Grid;

typedef struct {
    const Grid *grid;
    id<MTLComputePipelineState> kernel[12];
    id<MTLBuffer> b[8], halo, shell, scratch;
} Level;

static bool setup(Level *level, const Grid *g, id<MTLDevice> device) {
    level->grid = g;
    size_t total=0;
    for (int i=0;i<7;i++) total += g->sizes[i];
    if (total > device.recommendedMaxWorkingSetSize) return false;
    NSError *error = nil;
    MTLCompileOptions *options = [MTLCompileOptions new];
    if (@available(macOS 15, *)) options.mathMode = MTLMathModeSafe;
    id<MTLLibrary> lib = [device newLibraryWithSource:@(g->source) options:options error:&error];
    if (!lib) { NSLog(@"%@", error); return false; }
    NSArray *names = @[@"fill", @"wall", @"loads", @"blow", @"collide", @"clear", @"look", @"drive", @"feedback", @"prolong", @"inject", @"reflux"];
    for (int i=0; i<(g->counts[0]?12:9); i++) {
        level->kernel[i] = [device newComputePipelineStateWithFunction:[lib newFunctionWithName:names[i]] error:&error];
        if (!level->kernel[i]) { NSLog(@"%@", error); return false; }
    }
    for (int i=0; i<7; i++) {
        level->b[i] = [device newBufferWithLength:MAX(16,g->sizes[i]) options:MTLResourceStorageModeShared];
        if (!level->b[i]) return false;
    }

    if (g->counts[2]) {
        level->b[7]=[device newBufferWithBytes:g->kicks length:16*g->counts[2] options:MTLResourceStorageModeShared];
        if (!level->b[7]) return false;
    }
    if (g->counts[0]) {
        level->halo=[device newBufferWithBytes:g->halo length:4*g->counts[0] options:MTLResourceStorageModeShared];
        level->shell=[device newBufferWithBytes:g->shell length:4*g->counts[1] options:MTLResourceStorageModeShared];
        level->scratch=[device newBufferWithLength:16*g->counts[1] options:MTLResourceStorageModeShared];
        if (!level->halo || !level->shell || !level->scratch) return false;
    }
    if (g->sizes[2]) memcpy(level->b[2].contents,g->links,g->sizes[2]);
    memcpy(level->b[3].contents,g->spots,g->sizes[3]);
    memcpy(level->b[5].contents,g->start,16);
    return true;
}

typedef id<MTLComputeCommandEncoder> Encoder;
static void bindLevel(Encoder e, Level *l) {
    [e setBuffers:l->b offsets:(NSUInteger[7]){0} withRange:NSMakeRange(0,7)];
}
static void run(Encoder e, Level *l, int i) {
    const size_t *n = l->grid->groups[i];
    if (!n[0]) return;
    [e setComputePipelineState:l->kernel[i]];
    [e dispatchThreadgroups:MTLSizeMake(n[0],n[1],n[2]) threadsPerThreadgroup:MTLSizeMake(64,1,1)];
}


// Index zero is the finest level. Only this level owns wall and disk loads.
static void step(Encoder e, Level *levels, int i, size_t tick, bool hover) {
    Level *l=levels+i;
    bindLevel(e,l);
    if (!i) {
        uint count=l->grid->counts[2];
        if (count) {
            [e setBuffer:l->b[7] offset:0 atIndex:7];
            [e setBytes:&count length:4 atIndex:14];
            run(e,l,7);
        }
        run(e,l,1); run(e,l,2);
    }
    if (!hover && !l->grid->counts[0] && tick%16==0 && levels->grid->groups[1][0]) {
        if (i) {
            float scale=1.f/(1<<(2*i));
            [e setBuffer:levels->b[5] offset:0 atIndex:15];
            [e setBytes:&scale length:4 atIndex:16];
            run(e,l,8);
        }
        run(e,l,3);
    }
    run(e,l,4);
    id<MTLBuffer> tmp=l->b[0]; l->b[0]=l->b[1]; l->b[1]=tmp;
    if (!i) return;
    Level *fine=l-1;
    for (uint halfStep=0;halfStep<2;halfStep++) {
        bindLevel(e,fine);
        [e setBuffer:fine->halo offset:0 atIndex:8];
        [e setBuffer:l->b[1] offset:0 atIndex:9];
        [e setBuffer:l->b[0] offset:0 atIndex:10];
        [e setBytes:&halfStep length:4 atIndex:11];
        [e setBuffer:fine->shell offset:0 atIndex:12];
        [e setBuffer:fine->scratch offset:0 atIndex:13];
        run(e,fine,9); run(e,fine,11);
        step(e,levels,i-1,2*tick+halfStep,hover);
    }
    bindLevel(e,fine);
    if (i==1) run(e,fine,5);
    [e setBuffer:l->b[0] offset:0 atIndex:10];
    run(e,fine,10);
}

bool execute(const Grid *grid, size_t n, size_t steps, size_t capacity, float *log, char *seen, bool hover) {
    @autoreleasepool {
        id<MTLDevice> device=MTLCreateSystemDefaultDevice();
        Level levels[4]={0};
        if (!device || !n || n>4) return false;
        size_t total=0, ratio=1<<(n-1);
        for (int j=0;j<n;j++) {
            const Grid *g=grid+j;
            for(int k=0;k<7;k++) total+=g->sizes[k];
            total+=4*g->counts[0]+20*g->counts[1]+16*g->counts[2];
        }
        fprintf(stderr,"Metal GPU: %s; %zu levels; %zu buffer bytes\n",device.name.UTF8String,n,total);
        if (total>device.recommendedMaxWorkingSetSize) return false;
        for (int j=0;j<n;j++) if (!setup(levels+j,grid+j,device)) return false;
        id<MTLCommandQueue> queue=[device newCommandQueue];
        for (size_t base=0;base<steps;base+=32) @autoreleasepool {
            id<MTLCommandBuffer> command=[queue commandBuffer];
            Encoder e=[command computeCommandEncoder];
            if (!base) for(int j=0;j<n;j++) {bindLevel(e,levels+j);run(e,levels+j,0);}
            size_t end=MIN(steps,base+32);
            for(size_t t=base;t<end;t+=ratio) step(e,levels,n-1,t/ratio,hover);
            if(end==steps) for(int j=0;j<n;j++) {
                bindLevel(e,levels+j);
                if (!j) run(e,levels,5);
                run(e,levels+j,6);
            }
            [e endEncoding]; [command commit]; [command waitUntilCompleted];
            if (command.status != MTLCommandBufferStatusCompleted) { NSLog(@"%@",command.error); return false; }
            float *notes = levels->b[5].contents;
            if (notes[3]!=end) return false;
            for (size_t t=base; t<end; t++) {
                float *row = notes+4*(1+t%capacity);
                memcpy(log+6*t,row,12);
                memcpy(log+6*t+3,row+4*capacity,12);
            }
        }
        for(int j=0;j<n;j++) {
            memcpy(seen,levels[j].b[6].contents,grid[j].sizes[6]);
            seen+=grid[j].sizes[6];
        }
        return true;
    }
}
